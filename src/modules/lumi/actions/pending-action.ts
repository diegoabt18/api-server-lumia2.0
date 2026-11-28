import { createHash } from 'node:crypto'
import { ObjectId, type Collection, type Db } from 'mongodb'

/**
 * Aprobaciones de Lumi (Lumi 2.0, Fase 4.1, `lumi-approvals`). Lumi nunca ejecuta una operación
 * sensible en el mismo turno en que la interpreta: describe exactamente qué hará, guarda la acción y
 * solo la ejecuta cuando el usuario la aprueba. Reglas:
 *  - La aprobación está ligada a la acción y a un hash de sus parámetros (`paramsHash`): se aprueba
 *    exactamente lo que se mostró; si el registro no coincide con su hash, no se ejecuta.
 *  - Un solo uso: pasar de `pending` a `approved`/`rejected` es atómico; una segunda respuesta no
 *    encuentra nada.
 *  - Caduca sola (`expiresAt`); una nueva del mismo tipo sustituye a la anterior (`superseded`).
 *  - Queda registro (auditoría): quién la resolvió, por qué vía, cuándo, resultado e id de ejecución.
 *    Los registros se borran solos a los `APPROVAL_RETENTION_MS`.
 */

export const PENDING_ACTION_TTL_MS = 10 * 60_000
export const APPROVAL_RETENTION_MS = 90 * 24 * 60 * 60_000

/**
 * `create_automation`: automatización que Lumi propone por su cuenta (Fase 4.3); no existe hasta aprobarla.
 * `goal_plan`: pasos que la IA propone para un objetivo (Fase 6.1); no se añaden hasta aprobarlos.
 */
export type PendingActionKind = 'delete_routine' | 'desktop_action' | 'create_automation' | 'goal_plan'

/** Aprobaciones que no nacen en un turno del chat (no se enlazan a una conversación). */
export const NON_CHAT_APPROVAL_KINDS: readonly PendingActionKind[] = ['create_automation', 'goal_plan']

/** Estado guardado. `expired` no se guarda: es una pendiente cuyo `expiresAt` ya pasó. */
export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'superseded'
export type ApprovalView = ApprovalStatus | 'expired'
/** Por dónde se respondió: texto del chat, botón de una tarjeta, o la API de aprobaciones. */
export type ApprovalVia = 'chat' | 'button' | 'api'
export type ApprovalDecision = 'approved' | 'rejected'

export interface ApprovalOutcome {
  /** `done`: la operación se intentó y respondió (el texto dice si se pudo); `error`: falló sin respuesta. */
  status: 'done' | 'error'
  /** Respuesta mostrada al usuario, acotada. */
  text: string
  /** Ejecución en el equipo (`lumi_desktop_executions`), si la hubo. */
  executionId?: string
}

export interface PendingAction {
  id: string
  userId: string
  kind: PendingActionKind
  /** Identificadores que la confirmación ejecutará. Nunca texto libre del usuario. */
  payload: Record<string, string>
  /** Descripción mostrada al pedir la confirmación. */
  summary: string
  /** sha256 de (tipo, parámetros) en forma canónica. */
  paramsHash: string
  createdAt: Date
  expiresAt: Date
}

export interface ApprovalRecord extends PendingAction {
  status: ApprovalView
  resolvedAt: Date | null
  /** Usuario que respondió (hoy siempre el dueño: solo él puede resolver sus aprobaciones). */
  resolvedBy: string | null
  via: ApprovalVia | null
  outcome: ApprovalOutcome | null
  /** Conversación en la que se pidió (null si la propuso Lumi o aún no se guardó el turno). */
  conversationId: string | null
}

export interface ResolveOptions {
  via?: ApprovalVia
  /** Con id: solo esa acción (un botón de una tarjeta antigua no resuelve otra más reciente). */
  id?: string
  decision?: ApprovalDecision
}

export interface PendingActionStore {
  /** Guarda la acción y sustituye cualquier otra pendiente del mismo tipo para ese usuario. */
  put(action: Omit<PendingAction, 'id' | 'paramsHash'>): Promise<PendingAction>
  /**
   * Resuelve (por defecto, aprueba) la acción vigente del usuario de ese tipo y la devuelve. Solo una
   * respuesta puede resolverla. null si no hay ninguna vigente o su hash no coincide.
   */
  take(userId: string, kind: PendingActionKind, now: Date, id?: string, options?: ResolveOptions): Promise<PendingAction | null>
  /** Rechaza las acciones pendientes del usuario. Devuelve cuántas había vigentes. */
  discard(userId: string, now: Date, via?: ApprovalVia): Promise<number>
  /** ¿Tiene el usuario alguna acción vigente? */
  hasPending(userId: string, now: Date): Promise<boolean>
  /** Una aprobación del usuario (cualquier estado), o null. */
  get(userId: string, id: string, now: Date): Promise<ApprovalRecord | null>
  /** Aprobaciones del usuario, las más recientes primero. */
  list(userId: string, now: Date, options?: { pendingOnly?: boolean; limit?: number }): Promise<ApprovalRecord[]>
  /** Guarda el resultado de una acción ya aprobada (una sola vez). */
  settle(id: string, outcome: ApprovalOutcome): Promise<void>
  /** ¿Hubo alguna de ese tipo desde `since`, en cualquier estado? (no repetir propuestas rechazadas). */
  hadRecent(userId: string, kind: PendingActionKind, since: Date): Promise<boolean>
  /**
   * Enlaza con su conversación las aprobaciones del usuario creadas desde `since` que aún no la
   * tienen (el turno se guarda después de crear la aprobación). Devuelve cuántas enlazó.
   */
  attachConversation(userId: string, conversationId: string, since: Date): Promise<number>
}

/** Forma canónica (claves ordenadas) para que el mismo contenido dé siempre el mismo hash. */
export function approvalHash(kind: PendingActionKind, payload: Record<string, string>): string {
  const entries = Object.keys(payload)
    .sort()
    .map((k) => [k, payload[k]])
  return createHash('sha256').update(JSON.stringify([kind, entries])).digest('hex')
}

export const OUTCOME_TEXT_MAX = 500

const TAMPERED: ApprovalOutcome = { status: 'error', text: 'Los parámetros no coinciden con lo aprobado; no se ejecutó.' }

function boundedOutcome(outcome: ApprovalOutcome): ApprovalOutcome {
  return {
    status: outcome.status,
    text: outcome.text.slice(0, OUTCOME_TEXT_MAX),
    ...(outcome.executionId ? { executionId: outcome.executionId.slice(0, 64) } : {}),
  }
}

function view(record: Omit<ApprovalRecord, 'status'> & { status: ApprovalStatus }, now: Date): ApprovalRecord {
  return { ...record, status: record.status === 'pending' && record.expiresAt <= now ? 'expired' : record.status }
}

type StoredApproval = Omit<ApprovalRecord, 'status'> & { status: ApprovalStatus }

/** Implementación en memoria (pruebas y desarrollo sin Mongo). Mismas reglas que la de Mongo. */
export class MemoryPendingActions implements PendingActionStore {
  private readonly items: StoredApproval[] = []

  async put(action: Omit<PendingAction, 'id' | 'paramsHash'>): Promise<PendingAction> {
    for (const item of this.items) {
      if (item.userId === action.userId && item.kind === action.kind && item.status === 'pending') {
        item.status = 'superseded'
      }
    }
    const saved: StoredApproval = {
      ...action,
      payload: { ...action.payload },
      id: new ObjectId().toHexString(),
      paramsHash: approvalHash(action.kind, action.payload),
      status: 'pending',
      resolvedAt: null,
      resolvedBy: null,
      via: null,
      outcome: null,
      conversationId: null,
    }
    this.items.push(saved)
    return toAction(saved)
  }

  async take(
    userId: string,
    kind: PendingActionKind,
    now: Date,
    id?: string,
    options: ResolveOptions = {},
  ): Promise<PendingAction | null> {
    const item = this.items.find(
      (i) =>
        i.userId === userId &&
        i.kind === kind &&
        i.status === 'pending' &&
        i.expiresAt > now &&
        (id === undefined || i.id === id),
    )
    if (!item) return null
    const intact = approvalHash(item.kind, item.payload) === item.paramsHash
    item.status = intact ? (options.decision ?? 'approved') : 'rejected'
    item.resolvedAt = now
    item.resolvedBy = userId
    item.via = options.via ?? (id === undefined ? 'chat' : 'button')
    if (!intact) item.outcome = TAMPERED
    return intact ? toAction(item) : null
  }

  async discard(userId: string, now: Date, via: ApprovalVia = 'chat'): Promise<number> {
    let count = 0
    for (const item of this.items) {
      if (item.userId !== userId || item.status !== 'pending' || item.expiresAt <= now) continue
      item.status = 'rejected'
      item.resolvedAt = now
      item.resolvedBy = userId
      item.via = via
      count += 1
    }
    return count
  }

  async hasPending(userId: string, now: Date): Promise<boolean> {
    return this.items.some((i) => i.userId === userId && i.status === 'pending' && i.expiresAt > now)
  }

  async get(userId: string, id: string, now: Date): Promise<ApprovalRecord | null> {
    const item = this.items.find((i) => i.userId === userId && i.id === id)
    return item ? view({ ...item }, now) : null
  }

  async list(userId: string, now: Date, options: { pendingOnly?: boolean; limit?: number } = {}): Promise<ApprovalRecord[]> {
    return this.items
      .filter((i) => i.userId === userId)
      .map((i) => view({ ...i }, now))
      .filter((i) => !options.pendingOnly || i.status === 'pending')
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, options.limit ?? 50)
  }

  async settle(id: string, outcome: ApprovalOutcome): Promise<void> {
    const item = this.items.find((i) => i.id === id)
    if (item && item.status === 'approved' && item.outcome === null) item.outcome = boundedOutcome(outcome)
  }

  async hadRecent(userId: string, kind: PendingActionKind, since: Date): Promise<boolean> {
    return this.items.some((i) => i.userId === userId && i.kind === kind && i.createdAt >= since)
  }

  async attachConversation(userId: string, conversationId: string, since: Date): Promise<number> {
    let count = 0
    for (const item of this.items) {
      if (item.userId !== userId || item.conversationId !== null || item.createdAt < since) continue
      if (NON_CHAT_APPROVAL_KINDS.includes(item.kind)) continue // no nacen en un turno del chat
      item.conversationId = conversationId
      count += 1
    }
    return count
  }
}

function toAction(item: StoredApproval): PendingAction {
  return {
    id: item.id,
    userId: item.userId,
    kind: item.kind,
    payload: { ...item.payload },
    summary: item.summary,
    paramsHash: item.paramsHash,
    createdAt: item.createdAt,
    expiresAt: item.expiresAt,
  }
}

interface ApprovalDocument {
  _id: ObjectId
  userId: string
  kind: PendingActionKind
  payload: Record<string, string>
  summary: string
  paramsHash: string
  status: ApprovalStatus
  createdAt: Date
  expiresAt: Date
  resolvedAt: Date | null
  resolvedBy: string | null
  via: ApprovalVia | null
  outcome: ApprovalOutcome | null
  conversationId?: string | null
  /** Fin de la retención (índice TTL). */
  purgeAt: Date
}

function fromDocument(doc: ApprovalDocument, now: Date): ApprovalRecord {
  return view(
    {
      id: doc._id.toHexString(),
      userId: doc.userId,
      kind: doc.kind,
      payload: doc.payload,
      summary: doc.summary,
      paramsHash: doc.paramsHash,
      status: doc.status,
      createdAt: doc.createdAt,
      expiresAt: doc.expiresAt,
      resolvedAt: doc.resolvedAt,
      resolvedBy: doc.resolvedBy,
      via: doc.via,
      outcome: doc.outcome,
      conversationId: doc.conversationId ?? null,
    },
    now,
  )
}

/**
 * Persistencia en `identity_db.lumi_approvals` (sustituye a `lumi_pending_actions`, que ya no se usa
 * y se vacía sola por su índice TTL). Una sola pendiente por (usuario, tipo) con un índice único
 * parcial; los registros resueltos se conservan hasta `purgeAt`.
 */
export class MongoPendingActions implements PendingActionStore {
  private readonly collection: Collection<ApprovalDocument>

  constructor(db: Db) {
    this.collection = db.collection<ApprovalDocument>('lumi_approvals')
  }

  async ensureIndexes(): Promise<void> {
    await this.collection.createIndex({ purgeAt: 1 }, { expireAfterSeconds: 0, name: 'lumi_approvals_retention' })
    await this.collection.createIndex(
      { userId: 1, kind: 1 },
      { unique: true, partialFilterExpression: { status: 'pending' }, name: 'lumi_approvals_one_pending' },
    )
    await this.collection.createIndex({ userId: 1, createdAt: -1 }, { name: 'lumi_approvals_user_recent' })
  }

  async put(action: Omit<PendingAction, 'id' | 'paramsHash'>): Promise<PendingAction> {
    const paramsHash = approvalHash(action.kind, action.payload)
    const doc: Omit<ApprovalDocument, '_id'> = {
      ...action,
      paramsHash,
      status: 'pending',
      resolvedAt: null,
      resolvedBy: null,
      via: null,
      outcome: null,
      conversationId: null,
      purgeAt: new Date(action.createdAt.getTime() + APPROVAL_RETENTION_MS),
    }
    // La nueva sustituye a la anterior. Con dos a la vez, el índice único deja entrar a una: se reintenta.
    for (let attempt = 0; ; attempt += 1) {
      await this.collection.updateMany(
        { userId: action.userId, kind: action.kind, status: 'pending' },
        { $set: { status: 'superseded' } },
      )
      try {
        const _id = new ObjectId()
        await this.collection.insertOne({ ...doc, _id })
        return { ...action, id: _id.toHexString(), paramsHash }
      } catch (err) {
        if ((err as { code?: number }).code !== 11000 || attempt >= 2) throw err
      }
    }
  }

  async take(
    userId: string,
    kind: PendingActionKind,
    now: Date,
    id?: string,
    options: ResolveOptions = {},
  ): Promise<PendingAction | null> {
    if (id !== undefined && !ObjectId.isValid(id)) return null
    const doc = await this.collection.findOneAndUpdate(
      {
        userId,
        kind,
        status: 'pending',
        expiresAt: { $gt: now },
        ...(id !== undefined ? { _id: new ObjectId(id) } : {}),
      },
      {
        $set: {
          status: options.decision ?? 'approved',
          resolvedAt: now,
          resolvedBy: userId,
          via: options.via ?? (id === undefined ? 'chat' : 'button'),
        },
      },
      { returnDocument: 'after' },
    )
    if (!doc) return null
    if (approvalHash(doc.kind, doc.payload) !== doc.paramsHash) {
      // El registro no es lo que se aprobó: no se ejecuta y queda constancia.
      await this.collection.updateOne({ _id: doc._id }, { $set: { status: 'rejected', outcome: TAMPERED } })
      return null
    }
    return {
      id: doc._id.toHexString(),
      userId: doc.userId,
      kind: doc.kind,
      payload: doc.payload,
      summary: doc.summary,
      paramsHash: doc.paramsHash,
      createdAt: doc.createdAt,
      expiresAt: doc.expiresAt,
    }
  }

  async discard(userId: string, now: Date, via: ApprovalVia = 'chat'): Promise<number> {
    const result = await this.collection.updateMany(
      { userId, status: 'pending', expiresAt: { $gt: now } },
      { $set: { status: 'rejected', resolvedAt: now, resolvedBy: userId, via } },
    )
    return result.modifiedCount
  }

  async hasPending(userId: string, now: Date): Promise<boolean> {
    return (await this.collection.countDocuments({ userId, status: 'pending', expiresAt: { $gt: now } }, { limit: 1 })) > 0
  }

  async get(userId: string, id: string, now: Date): Promise<ApprovalRecord | null> {
    if (!ObjectId.isValid(id)) return null
    const doc = await this.collection.findOne({ _id: new ObjectId(id), userId })
    return doc ? fromDocument(doc, now) : null
  }

  async list(userId: string, now: Date, options: { pendingOnly?: boolean; limit?: number } = {}): Promise<ApprovalRecord[]> {
    const docs = await this.collection
      .find({ userId, ...(options.pendingOnly ? { status: 'pending', expiresAt: { $gt: now } } : {}) })
      .sort({ createdAt: -1 })
      .limit(options.limit ?? 50)
      .toArray()
    return docs.map((d) => fromDocument(d, now))
  }

  async settle(id: string, outcome: ApprovalOutcome): Promise<void> {
    if (!ObjectId.isValid(id)) return
    await this.collection.updateOne(
      { _id: new ObjectId(id), status: 'approved', outcome: null },
      { $set: { outcome: boundedOutcome(outcome) } },
    )
  }

  async hadRecent(userId: string, kind: PendingActionKind, since: Date): Promise<boolean> {
    return (await this.collection.countDocuments({ userId, kind, createdAt: { $gte: since } }, { limit: 1 })) > 0
  }

  async attachConversation(userId: string, conversationId: string, since: Date): Promise<number> {
    const result = await this.collection.updateMany(
      // Las propuestas de Lumi no nacen en un turno del chat.
      { userId, conversationId: null, createdAt: { $gte: since }, kind: { $nin: [...NON_CHAT_APPROVAL_KINDS] } },
      { $set: { conversationId } },
    )
    return result.modifiedCount
  }
}
