import type { Collection, Db } from 'mongodb'
import { z } from 'zod'
import { localTime } from '../automation/domain/schedule.js'

/**
 * Preferencias de avisos de Lumi por usuario (Lumi 2.0, Fase 3.1). Deciden qué llega al teléfono
 * (push de LumiChat). Los avisos se guardan siempre en el centro de notificaciones de Lumia Admin:
 * las preferencias solo silencian el teléfono.
 */

/** Tipos de aviso que el usuario puede silenciar en el teléfono. */
export const NOTIFICATION_CATEGORIES = ['orders', 'routines', 'initiatives'] as const
export type NotificationCategory = (typeof NOTIFICATION_CATEGORIES)[number]

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/

export const notificationPreferencesSchema = z
  .object({
    push: z
      .object({
        orders: z.boolean(),
        routines: z.boolean(),
        initiatives: z.boolean(),
      })
      .strict(),
    quietHours: z
      .object({
        enabled: z.boolean(),
        /** Hora local de la tienda (HH:MM). Si `start` > `end`, el silencio cruza la medianoche. */
        start: z.string().regex(TIME),
        end: z.string().regex(TIME),
      })
      .strict()
      .refine((q) => q.start !== q.end, { message: 'El inicio y el fin no pueden coincidir' }),
  })
  .strict()

export type NotificationPreferences = z.infer<typeof notificationPreferencesSchema>

export const DEFAULT_NOTIFICATION_PREFERENCES: NotificationPreferences = {
  push: { orders: true, routines: true, initiatives: true },
  quietHours: { enabled: false, start: '22:00', end: '07:00' },
}

const minutes = (hhmm: string): number => {
  const [h, m] = hhmm.split(':').map(Number)
  return h! * 60 + m!
}

/** ¿Está `now` dentro del horario de silencio (hora local de `timezone`)? */
export function isQuietTime(prefs: NotificationPreferences, now: Date, timezone: string): boolean {
  const { enabled, start, end } = prefs.quietHours
  if (!enabled) return false
  const t = localTime(now, timezone)
  const current = t.hour * 60 + t.minute
  const from = minutes(start)
  const to = minutes(end)
  // Mismo día (13:00–15:00) o cruzando la medianoche (22:00–07:00). El fin no está incluido.
  return from < to ? current >= from && current < to : current >= from || current < to
}

/** ¿Debe llegar al teléfono un aviso de esta categoría en este momento? */
export function wantsPush(
  prefs: NotificationPreferences,
  category: NotificationCategory,
  now: Date,
  timezone: string,
): boolean {
  return prefs.push[category] && !isQuietTime(prefs, now, timezone)
}

export interface NotificationPreferencesStore {
  get(userId: string): Promise<NotificationPreferences>
  set(userId: string, prefs: NotificationPreferences, now: Date): Promise<NotificationPreferences>
}

interface PreferencesDocument extends NotificationPreferences {
  _id: string
  updatedAt: Date
}

/** `identity_db.lumi_notification_preferences`, un documento por usuario (`_id` = userId). */
export class MongoNotificationPreferences implements NotificationPreferencesStore {
  private readonly collection: Collection<PreferencesDocument>

  constructor(db: Db) {
    this.collection = db.collection<PreferencesDocument>('lumi_notification_preferences')
  }

  async get(userId: string): Promise<NotificationPreferences> {
    const doc = await this.collection.findOne({ _id: userId })
    if (!doc) return DEFAULT_NOTIFICATION_PREFERENCES
    // Un documento antiguo o corrupto no rompe el envío: se completa con los valores por defecto.
    const parsed = notificationPreferencesSchema.safeParse({ push: doc.push, quietHours: doc.quietHours })
    return parsed.success ? parsed.data : DEFAULT_NOTIFICATION_PREFERENCES
  }

  async set(userId: string, prefs: NotificationPreferences, now: Date): Promise<NotificationPreferences> {
    await this.collection.updateOne(
      { _id: userId },
      { $set: { push: prefs.push, quietHours: prefs.quietHours, updatedAt: now } },
      { upsert: true },
    )
    return prefs
  }
}

/** En memoria (pruebas y desarrollo sin MongoDB). */
export class MemoryNotificationPreferences implements NotificationPreferencesStore {
  private readonly items = new Map<string, NotificationPreferences>()

  async get(userId: string): Promise<NotificationPreferences> {
    return this.items.get(userId) ?? DEFAULT_NOTIFICATION_PREFERENCES
  }

  async set(userId: string, prefs: NotificationPreferences): Promise<NotificationPreferences> {
    this.items.set(userId, prefs)
    return prefs
  }
}
