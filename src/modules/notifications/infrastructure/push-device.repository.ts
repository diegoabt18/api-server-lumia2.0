import { ObjectId, type Db } from 'mongodb'
import { BaseRepository, getCollection } from '../../../database/repositories/base.repository.js'

/**
 * Dispositivo LumiChat que recibe push. Desde Lumi 2.0 (Fase 1.2) cada token pertenece a un usuario
 * y a la sesión con la que se registró: cerrar o revocar esa sesión deja de enviarle push. Los
 * dispositivos antiguos (registrados con la clave compartida, sin `userId`) no reciben nada.
 */
export interface PushDeviceEntity {
  _id?: string
  fcmToken: string
  platform: 'android' | 'ios'
  deviceLabel?: string
  userId?: string
  sessionId?: string
  appVersion?: string
  active: boolean
  createdAt: Date
  updatedAt: Date
  lastSeenAt: Date
}

interface PushDeviceDocument extends Omit<PushDeviceEntity, '_id'> {
  _id: ObjectId
}

/** Destinatario de un push: el token y a quién pertenece. */
export interface PushRecipient {
  fcmToken: string
  userId: string
  sessionId: string
}

export interface PushDeviceView {
  id: string
  platform: 'android' | 'ios'
  deviceLabel: string | null
  appVersion: string | null
  active: boolean
  /** Registrado con la sesión de esta petición. */
  current: boolean
  createdAt: string
  lastSeenAt: string
  /** Activo y con su sesión viva: recibe los avisos de pedidos (lo calcula la ruta). */
  receivesPush: boolean
}

/** Lo que guarda el repositorio; la sesión no sale de la API. */
export type PushDeviceListing = Omit<PushDeviceView, 'receivesPush'> & { sessionId: string | null }

export class PushDeviceRepository extends BaseRepository<PushDeviceDocument> {
  constructor(db: Db) {
    super(getCollection(db, 'push_devices'))
  }

  async ensureIndexes(): Promise<void> {
    await super.ensureIndexes([
      { key: { fcmToken: 1 }, name: 'push_devices_fcmToken', unique: true },
      { key: { active: 1, updatedAt: -1 }, name: 'push_devices_active_updatedAt' },
      { key: { userId: 1, updatedAt: -1 }, name: 'push_devices_userId_updatedAt' },
    ])
  }

  /**
   * Registra (o reasigna) el token al usuario y la sesión actuales. Un teléfono que cambia de cuenta
   * conserva su token FCM: pasa a ser del último usuario que lo registró.
   */
  async upsertDevice(input: {
    fcmToken: string
    platform: 'android' | 'ios'
    deviceLabel?: string
    appVersion?: string
    userId: string
    sessionId: string
  }): Promise<void> {
    const now = new Date()
    await this.collection.updateOne(
      { fcmToken: input.fcmToken } as never,
      {
        $set: {
          platform: input.platform,
          deviceLabel: input.deviceLabel,
          appVersion: input.appVersion,
          userId: input.userId,
          sessionId: input.sessionId,
          active: true,
          updatedAt: now,
          lastSeenAt: now,
        },
        $setOnInsert: { createdAt: now },
      },
      { upsert: true },
    )
  }

  /** Desactiva el token solo si es del usuario. */
  async deactivateTokenOf(fcmToken: string, userId: string): Promise<boolean> {
    const res = await this.collection.updateOne(
      { fcmToken, userId } as never,
      { $set: { active: false, updatedAt: new Date() } },
    )
    return res.matchedCount > 0
  }

  /** Desactiva un dispositivo del usuario por su id. */
  async deactivateDeviceOf(id: string, userId: string): Promise<boolean> {
    if (!ObjectId.isValid(id)) return false
    const res = await this.collection.updateOne(
      { _id: new ObjectId(id), userId } as never,
      { $set: { active: false, updatedAt: new Date() } },
    )
    return res.matchedCount > 0
  }

  async listForUser(userId: string, currentSessionId?: string): Promise<PushDeviceListing[]> {
    const docs = await this.findMany({ userId } as never, { limit: 50, sort: { updatedAt: -1 } })
    return docs.map((d) => ({
      id: String(d._id),
      platform: d.platform,
      deviceLabel: d.deviceLabel ?? null,
      appVersion: d.appVersion ?? null,
      active: d.active,
      current: Boolean(currentSessionId && d.sessionId === currentSessionId),
      sessionId: typeof d.sessionId === 'string' ? d.sessionId : null,
      createdAt: d.createdAt.toISOString(),
      lastSeenAt: d.lastSeenAt.toISOString(),
    }))
  }

  /** Tokens activos con dueño. Los registrados con la clave compartida (sin usuario) quedan fuera. */
  async listActiveRecipients(): Promise<PushRecipient[]> {
    const docs = await this.findMany(
      { active: true, userId: { $type: 'string' }, sessionId: { $type: 'string' } } as never,
      { limit: 500 },
    )
    return docs.map((d) => ({ fcmToken: d.fcmToken, userId: d.userId!, sessionId: d.sessionId! }))
  }

  /** Tokens activos de un usuario (avisos de Lumi a sus teléfonos). */
  async listRecipientsOf(userId: string): Promise<PushRecipient[]> {
    const docs = await this.findMany(
      { active: true, userId, sessionId: { $type: 'string' } } as never,
      { limit: 20 },
    )
    return docs.map((d) => ({ fcmToken: d.fcmToken, userId, sessionId: d.sessionId! }))
  }

  async deactivateTokens(tokens: string[]): Promise<number> {
    if (!tokens.length) return 0
    const res = await this.collection.updateMany(
      { fcmToken: { $in: tokens } } as never,
      { $set: { active: false, updatedAt: new Date() } },
    )
    return res.modifiedCount
  }
}
