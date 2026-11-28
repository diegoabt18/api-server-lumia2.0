import { ObjectId, type Db } from 'mongodb'
import { BaseRepository, getCollection } from '../../../database/repositories/base.repository.js'
import { buildPaginationMeta } from '../../../common/utils/pagination.js'
import type { NoticeSnoozeStore, SnoozedNotice, SnoozeResult } from '../../lumi/events/notice-snooze.js'

/** Tipo de los avisos de Lumi (rutinas, recordatorios, iniciativas, objetivos). */
export const LUMI_NOTIFICATION_TYPE = 'lumi_automation'

export interface NotificationEntity {
  _id?: string
  userId: string
  type: string
  title: string
  message: string
  read: boolean
  /** Revisada: el usuario confirmó la acción asociada (p. ej. revisión de iniciativas). */
  reviewed?: boolean
  reviewedAt?: Date
  /** Clave de deduplicación: una misma ocurrencia nunca genera dos notificaciones. */
  dedupKey?: string
  createdAt: Date
  data?: Record<string, string>
  /** Pospuesto desde el teléfono (Lumi 2.0, Fase 3.2): se vuelve a enviar a esta hora. */
  snoozedUntil?: Date
}

interface NotificationDocument extends Omit<NotificationEntity, '_id'> {
  _id: ObjectId
}

function toEntity(doc: NotificationDocument): NotificationEntity {
  return { ...doc, _id: doc._id.toString() }
}

function toDto(doc: NotificationEntity) {
  return {
    id: doc._id!,
    type: doc.type,
    title: doc.title,
    message: doc.message,
    read: doc.read,
    reviewed: doc.reviewed ?? false,
    reviewedAt: doc.reviewedAt?.toISOString() ?? null,
    createdAt: doc.createdAt.toISOString(),
    ...(doc.data && Object.keys(doc.data).length ? { data: doc.data } : {}),
  }
}

export class NotificationRepository extends BaseRepository<NotificationDocument> implements NoticeSnoozeStore {
  constructor(db: Db) {
    super(getCollection(db, 'notifications'))
  }

  async ensureIndexes(): Promise<void> {
    await super.ensureIndexes([
      { key: { userId: 1, createdAt: -1 }, name: 'notifications_user_createdAt' },
      { key: { userId: 1, read: 1 }, name: 'notifications_user_read' },
      {
        key: { userId: 1, dedupKey: 1 },
        name: 'notifications_user_dedupkey_unique',
        unique: true,
        partialFilterExpression: { dedupKey: { $exists: true } },
      },
      {
        key: { snoozedUntil: 1 },
        name: 'notifications_snoozed_until',
        partialFilterExpression: { snoozedUntil: { $exists: true } },
      },
    ])
  }

  async listByUser(userId: string, page: number, limit: number) {
    const skip = (page - 1) * limit
    const [docs, total] = await Promise.all([
      this.findMany({ userId } as never, { skip, limit, sort: { createdAt: -1 } }),
      this.count({ userId } as never),
    ])
    return {
      items: docs.map((d) => toDto(toEntity(d))),
      total,
      pagination: buildPaginationMeta(total, page, limit),
    }
  }

  /** Últimas notificaciones sin leer (título y fecha), para el asistente Lumi. */
  async recentUnread(userId: string, limit: number): Promise<Array<{ title: string; createdAt: string }>> {
    const docs = await this.findMany({ userId, read: false } as never, { limit, sort: { createdAt: -1 } })
    return docs.map((d) => {
      const entity = toEntity(d)
      return { title: entity.title, createdAt: entity.createdAt.toISOString() }
    })
  }

  async countUnread(userId: string): Promise<number> {
    return this.count({ userId, read: false } as never)
  }

  async markRead(userId: string, ids: string[]): Promise<number> {
    const oids = ids.filter(ObjectId.isValid).map((id) => new ObjectId(id))
    if (!oids.length) return 0
    const res = await this.collection.updateMany(
      { userId, _id: { $in: oids } } as never,
      { $set: { read: true } },
    )
    return res.modifiedCount
  }

  async markAllRead(userId: string): Promise<number> {
    const res = await this.collection.updateMany(
      { userId, read: false } as never,
      { $set: { read: true } },
    )
    return res.modifiedCount
  }

  async findOwned(userId: string, id: string): Promise<NotificationEntity | null> {
    if (!ObjectId.isValid(id)) return null
    const doc = await this.collection.findOne({ userId, _id: new ObjectId(id) } as never)
    return doc ? toEntity(doc as NotificationDocument) : null
  }

  async markReviewed(userId: string, ids: string[]): Promise<number> {
    const oids = ids.filter(ObjectId.isValid).map((id) => new ObjectId(id))
    if (!oids.length) return 0
    const res = await this.collection.updateMany(
      { userId, _id: { $in: oids } } as never,
      { $set: { reviewed: true, reviewedAt: new Date(), read: true } },
    )
    return res.modifiedCount
  }

  async snooze(userId: string, id: string, until: Date): Promise<SnoozeResult> {
    if (!ObjectId.isValid(id)) return 'not_found'
    const filter = { userId, _id: new ObjectId(id), type: LUMI_NOTIFICATION_TYPE }
    const res = await this.collection.updateOne({ ...filter, read: false } as never, { $set: { snoozedUntil: until } })
    if (res.matchedCount === 1) return 'snoozed'
    return (await this.collection.countDocuments(filter as never, { limit: 1 })) ? 'already_read' : 'not_found'
  }

  async claimDue(now: Date, limit: number): Promise<SnoozedNotice[]> {
    const claimed: SnoozedNotice[] = []
    for (let i = 0; i < limit; i += 1) {
      // Quitar la marca al tomarlo hace la reclamación atómica entre instancias.
      const doc = (await this.collection.findOneAndUpdate(
        { snoozedUntil: { $lte: now } } as never,
        { $unset: { snoozedUntil: '' } },
        { sort: { snoozedUntil: 1 }, returnDocument: 'before' },
      )) as NotificationDocument | null
      if (!doc) break
      claimed.push({ id: doc._id.toString(), userId: doc.userId, read: doc.read, data: doc.data ?? {} })
    }
    return claimed
  }

  async reschedule(id: string, until: Date): Promise<void> {
    if (!ObjectId.isValid(id)) return
    await this.collection.updateOne({ _id: new ObjectId(id), read: false } as never, { $set: { snoozedUntil: until } })
  }

  async deleteOne(userId: string, id: string): Promise<boolean> {
    if (!ObjectId.isValid(id)) return false
    const res = await this.collection.deleteOne({ userId, _id: new ObjectId(id) } as never)
    return res.deletedCount === 1
  }
}
