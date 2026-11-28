import { randomBytes } from 'node:crypto'
import { ObjectId, type Collection, type Db } from 'mongodb'
import { z } from 'zod'

/**
 * Objetivos de Lumi (Lumi 2.0, Fase 6.1, `lumi_goals`). Un objetivo es lo que el administrador
 * quiere conseguir («subir el ticket medio antes de diciembre») con sus pasos (tareas derivadas):
 *  - Cada paso puede llevar un recordatorio, que es una tarea normal del gestor de tareas (mismo
 *    límite, scheduler y avisos). Completar o quitar el paso cierra su recordatorio.
 *  - Seguimiento: cada cambio deja un evento (historial acotado) y `lastProgressAt`.
 *  - Evaluación: al vencer la fecha, el Server evalúa una vez (pasos hechos / total) y avisa. El
 *    estado final (logrado, abandonado o nueva fecha) lo decide el administrador; con todos los pasos
 *    hechos el objetivo pasa solo a logrado.
 *  - La IA puede proponer pasos, pero solo se añaden si el administrador aprueba la propuesta
 *    (aprobación `goal_plan`, la misma de la Fase 4.1).
 * Concurrencia: el documento se reemplaza entero solo si `rev` no cambió (escritura optimista).
 */

export const GOAL_STATUSES = ['active', 'achieved', 'abandoned'] as const
export type GoalStatus = (typeof GOAL_STATUSES)[number]

export const GOAL_ACTIVE_LIMIT = 20
export const GOAL_STEPS_MAX = 12
export const GOAL_EVENTS_MAX = 50
export const GOAL_TITLE_MAX = 120
export const GOAL_DESCRIPTION_MAX = 1000
export const GOAL_EVENT_TEXT_MAX = 200

export interface GoalStep {
  id: string
  title: string
  done: boolean
  doneAt: Date | null
  /** Recordatorio del paso (`lumi_tasks`), si lo tiene. */
  taskId: string | null
  remindAt: Date | null
  /** Quién lo propuso: el administrador o Lumi (plan aprobado). */
  origin: 'admin' | 'lumi'
}

export type GoalEventType =
  | 'created'
  | 'updated'
  | 'step_added'
  | 'step_done'
  | 'step_reopened'
  | 'step_removed'
  | 'plan_applied'
  | 'evaluated'
  | 'reminded'
  | 'status'

export interface GoalEvent {
  at: Date
  type: GoalEventType
  text: string
}

export interface GoalEvaluation {
  at: Date
  /** Fecha evaluada (si cambia la fecha, se vuelve a evaluar al vencer la nueva). */
  dueDate: string
  done: number
  total: number
  result: 'achieved' | 'missed'
}

export interface LumiGoal {
  id: string
  userId: string
  title: string
  description: string | null
  /** Fecha límite local AAAA-MM-DD (zona de Lumi), opcional. */
  dueDate: string | null
  status: GoalStatus
  steps: GoalStep[]
  events: GoalEvent[]
  evaluation: GoalEvaluation | null
  lastProgressAt: Date
  /** Último aviso de «sin avances» (como mucho uno por semana). */
  lastNudgeAt: Date | null
  rev: number
  createdAt: Date
  updatedAt: Date
}

const dateKey = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha inválida (AAAA-MM-DD)')
  .refine((v) => !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v), 'Fecha inválida')

const title = z.string().trim().min(3).max(GOAL_TITLE_MAX)

export const goalCreateSchema = z
  .object({
    title,
    description: z.string().trim().max(GOAL_DESCRIPTION_MAX).optional(),
    dueDate: dateKey.optional(),
  })
  .strict()

export const goalUpdateSchema = z
  .object({
    title: title.optional(),
    description: z.string().trim().max(GOAL_DESCRIPTION_MAX).nullable().optional(),
    dueDate: dateKey.nullable().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Nada que actualizar')

export const goalStatusSchema = z.object({ status: z.enum(GOAL_STATUSES) }).strict()

export const goalStepCreateSchema = z
  .object({
    title,
    /** Recordatorio del paso (una vez). */
    remindAt: z.string().datetime({ offset: true }).optional(),
  })
  .strict()

export const goalStepUpdateSchema = z
  .object({ done: z.boolean().optional(), title: title.optional() })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Nada que actualizar')

export type GoalCreateInput = z.infer<typeof goalCreateSchema>
export type GoalUpdateInput = z.infer<typeof goalUpdateSchema>

export function newStepId(): string {
  return randomBytes(4).toString('hex')
}

export function goalProgress(goal: Pick<LumiGoal, 'steps'>): { done: number; total: number; percent: number } {
  const total = goal.steps.length
  const done = goal.steps.filter((s) => s.done).length
  return { done, total, percent: total ? Math.round((done / total) * 100) : 0 }
}

/** Añade un evento al historial (los más recientes, acotados). */
export function withEvent(goal: LumiGoal, type: GoalEventType, text: string, at: Date): GoalEvent[] {
  return [...goal.events, { at, type, text: text.slice(0, GOAL_EVENT_TEXT_MAX) }].slice(-GOAL_EVENTS_MAX)
}

export class GoalLimitError extends Error {
  constructor() {
    super(`Límite de ${GOAL_ACTIVE_LIMIT} objetivos activos alcanzado`)
  }
}

export type NewGoal = Omit<LumiGoal, 'id' | 'rev' | 'updatedAt'>

export interface GoalStore {
  /** Crea el objetivo. GoalLimitError si el usuario ya tiene el máximo de activos. */
  create(goal: NewGoal): Promise<LumiGoal>
  get(userId: string, id: string): Promise<LumiGoal | null>
  list(userId: string, options?: { activeOnly?: boolean }): Promise<LumiGoal[]>
  /** Reemplaza el objetivo solo si su `rev` sigue siendo `goal.rev`. Devuelve el guardado o null. */
  replace(goal: LumiGoal, now: Date): Promise<LumiGoal | null>
  /** Objetivos activos de todos los usuarios (revisión periódica). */
  listActive(limit: number): Promise<LumiGoal[]>
}

const copy = (g: LumiGoal): LumiGoal => ({
  ...g,
  steps: g.steps.map((s) => ({ ...s })),
  events: g.events.map((e) => ({ ...e })),
  evaluation: g.evaluation ? { ...g.evaluation } : null,
})

export class MemoryGoalStore implements GoalStore {
  private readonly items = new Map<string, LumiGoal>()

  async create(goal: NewGoal) {
    const active = [...this.items.values()].filter((g) => g.userId === goal.userId && g.status === 'active').length
    if (active >= GOAL_ACTIVE_LIMIT) throw new GoalLimitError()
    const saved: LumiGoal = { ...goal, id: new ObjectId().toHexString(), rev: 1, updatedAt: goal.createdAt }
    this.items.set(saved.id, copy(saved))
    return copy(saved)
  }

  async get(userId: string, id: string) {
    const g = this.items.get(id)
    return g && g.userId === userId ? copy(g) : null
  }

  async list(userId: string, options: { activeOnly?: boolean } = {}) {
    return [...this.items.values()]
      .filter((g) => g.userId === userId && (!options.activeOnly || g.status === 'active'))
      .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
      .map(copy)
  }

  async replace(goal: LumiGoal, now: Date) {
    const current = this.items.get(goal.id)
    if (!current || current.userId !== goal.userId || current.rev !== goal.rev) return null
    const saved = { ...copy(goal), rev: goal.rev + 1, updatedAt: now }
    this.items.set(goal.id, saved)
    return copy(saved)
  }

  async listActive(limit: number) {
    return [...this.items.values()].filter((g) => g.status === 'active').slice(0, limit).map(copy)
  }
}

interface GoalDocument extends Omit<LumiGoal, 'id'> {
  _id: ObjectId
}

const fromDoc = ({ _id, ...rest }: GoalDocument): LumiGoal => ({ ...rest, id: _id.toHexString() })

/** `identity_db.lumi_goals`. */
export class MongoGoalStore implements GoalStore {
  private readonly collection: Collection<GoalDocument>

  constructor(db: Db) {
    this.collection = db.collection<GoalDocument>('lumi_goals')
  }

  async ensureIndexes(): Promise<void> {
    await this.collection.createIndex({ userId: 1, status: 1, updatedAt: -1 }, { name: 'lumi_goals_user_status' })
    await this.collection.createIndex({ status: 1 }, { name: 'lumi_goals_status' })
  }

  async create(goal: NewGoal) {
    const active = await this.collection.countDocuments({ userId: goal.userId, status: 'active' }, { limit: GOAL_ACTIVE_LIMIT })
    if (active >= GOAL_ACTIVE_LIMIT) throw new GoalLimitError()
    const doc: GoalDocument = { ...goal, _id: new ObjectId(), rev: 1, updatedAt: goal.createdAt }
    await this.collection.insertOne(doc)
    return fromDoc(doc)
  }

  async get(userId: string, id: string) {
    if (!ObjectId.isValid(id)) return null
    const doc = await this.collection.findOne({ _id: new ObjectId(id), userId })
    return doc ? fromDoc(doc) : null
  }

  async list(userId: string, options: { activeOnly?: boolean } = {}) {
    const filter = options.activeOnly ? { userId, status: 'active' as const } : { userId }
    const docs = await this.collection.find(filter).sort({ updatedAt: -1 }).limit(200).toArray()
    return docs.map(fromDoc)
  }

  async replace(goal: LumiGoal, now: Date) {
    if (!ObjectId.isValid(goal.id)) return null
    const { id, ...rest } = goal
    const next = { ...rest, rev: goal.rev + 1, updatedAt: now }
    const result = await this.collection.replaceOne({ _id: new ObjectId(id), userId: goal.userId, rev: goal.rev }, next)
    return result.modifiedCount === 1 ? { ...next, id } : null
  }

  async listActive(limit: number) {
    const docs = await this.collection.find({ status: 'active' }).limit(limit).toArray()
    return docs.map(fromDoc)
  }
}
