/**
 * «Posponer» un aviso de Lumi desde el teléfono (Lumi 2.0, Fase 3.2).
 *
 * Posponer no crea un aviso nuevo: guarda en el mismo aviso hasta cuándo queda pospuesto y, a esa
 * hora, vuelve a enviar el push con el mismo id (así conserva sus datos, p. ej. la aprobación que
 * acompaña). Reglas:
 *
 * - Solo avisos de Lumi del propio usuario y sin leer. Uno ya leído (en Lumia Admin o en otro
 *   teléfono) no se vuelve a enviar.
 * - Al vencer se respetan las preferencias: si la categoría está apagada no se envía; si cae en el
 *   horario de silencio, espera y se envía al terminar (se reintenta cada `QUIET_RETRY_MS`).
 * - La reclamación es atómica (se quita la marca al tomarlo), así que dos instancias no lo envían
 *   dos veces. Un fallo del push no lo vuelve a posponer: el aviso sigue en el centro de avisos.
 */
import { z } from 'zod'
import type { AppLogger } from '../../../config/logger.js'
import { categoryOf, type UserPush } from './lumi-notifier.js'
import { isQuietTime, type NotificationPreferencesStore } from './notification-preferences.js'

export const SNOOZE_MIN_MINUTES = 5
export const SNOOZE_MAX_MINUTES = 24 * 60
export const SNOOZE_TICK_MS = 30_000
export const SNOOZE_BATCH = 50
/** Si al vencer está en horario de silencio, se vuelve a mirar pasado este tiempo. */
export const QUIET_RETRY_MS = 15 * 60_000

export const snoozeBodySchema = z
  .object({ minutes: z.number().int().min(SNOOZE_MIN_MINUTES).max(SNOOZE_MAX_MINUTES) })
  .strict()

export type SnoozeResult = 'snoozed' | 'not_found' | 'already_read'

export interface SnoozedNotice {
  id: string
  userId: string
  read: boolean
  data: Record<string, string>
}

export interface NoticeSnoozeStore {
  /** Marca un aviso propio de Lumi, sin leer, para volver a enviarlo en `until`. */
  snooze(userId: string, id: string, until: Date): Promise<SnoozeResult>
  /** Toma (y desmarca) los avisos cuyo plazo venció. Atómico por aviso. */
  claimDue(now: Date, limit: number): Promise<SnoozedNotice[]>
  /** Vuelve a marcar un aviso ya tomado (horario de silencio). */
  reschedule(id: string, until: Date): Promise<void>
}

export class NoticeSnoozeError extends Error {
  constructor(readonly result: Exclude<SnoozeResult, 'snoozed'>) {
    super(result)
  }
}

export interface DeliverySummary {
  claimed: number
  sent: number
  deferred: number
  dropped: number
}

export class NoticeSnoozer {
  private timer: ReturnType<typeof setInterval> | null = null
  private running = false

  constructor(
    private readonly deps: {
      store: NoticeSnoozeStore
      push: UserPush
      preferences: NotificationPreferencesStore
      timezone: string
      now?: () => Date
      logger?: AppLogger
    },
  ) {}

  private now(): Date {
    return this.deps.now?.() ?? new Date()
  }

  /** Pospone el aviso `minutes` minutos. Lanza `NoticeSnoozeError` si no existe o ya está leído. */
  async snooze(userId: string, id: string, minutes: number): Promise<Date> {
    const until = new Date(this.now().getTime() + minutes * 60_000)
    const result = await this.deps.store.snooze(userId, id, until)
    if (result !== 'snoozed') throw new NoticeSnoozeError(result)
    return until
  }

  /** Reenvía los avisos pospuestos que vencieron. */
  async deliverDue(): Promise<DeliverySummary> {
    const summary: DeliverySummary = { claimed: 0, sent: 0, deferred: 0, dropped: 0 }
    if (this.running) return summary
    this.running = true
    try {
      const now = this.now()
      const due = await this.deps.store.claimDue(now, SNOOZE_BATCH)
      summary.claimed = due.length
      for (const notice of due) {
        try {
          if (notice.read) {
            summary.dropped += 1
            continue
          }
          const category = categoryOf(notice.data)
          const prefs = await this.deps.preferences.get(notice.userId)
          if (!prefs.push[category]) {
            summary.dropped += 1
            continue
          }
          if (isQuietTime(prefs, now, this.deps.timezone)) {
            await this.deps.store.reschedule(notice.id, new Date(now.getTime() + QUIET_RETRY_MS))
            summary.deferred += 1
            continue
          }
          await this.deps.push.notifyUser(notice.userId, {
            type: 'lumi.notification',
            notificationId: notice.id,
            category,
            snoozed: '1',
          })
          summary.sent += 1
        } catch (err) {
          summary.dropped += 1
          this.deps.logger?.warn({ err, notificationId: notice.id }, 'Lumi snoozed notice delivery failed')
        }
      }
      return summary
    } finally {
      this.running = false
    }
  }

  start(): void {
    if (this.timer) return
    const run = () =>
      void this.deliverDue()
        .then((s) => {
          if (s.claimed) this.deps.logger?.info({ lumiSnooze: s }, 'Lumi snoozed notices delivered')
        })
        .catch((err) => this.deps.logger?.error({ err }, 'Lumi snooze tick failed'))
    this.timer = setInterval(run, SNOOZE_TICK_MS)
    this.timer.unref?.()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }
}

/** Implementación en memoria (pruebas). Mismas reglas que la de Mongo. */
export class MemoryNoticeSnoozeStore implements NoticeSnoozeStore {
  readonly items = new Map<string, SnoozedNotice & { lumi: boolean; snoozedUntil: Date | null }>()

  add(notice: SnoozedNotice, lumi = true): void {
    this.items.set(notice.id, { ...notice, lumi, snoozedUntil: null })
  }

  async snooze(userId: string, id: string, until: Date): Promise<SnoozeResult> {
    const item = this.items.get(id)
    if (!item || item.userId !== userId || !item.lumi) return 'not_found'
    if (item.read) return 'already_read'
    item.snoozedUntil = until
    return 'snoozed'
  }

  async claimDue(now: Date, limit: number): Promise<SnoozedNotice[]> {
    const due = [...this.items.values()]
      .filter((i) => i.snoozedUntil && i.snoozedUntil <= now)
      .sort((a, b) => a.snoozedUntil!.getTime() - b.snoozedUntil!.getTime())
      .slice(0, limit)
    for (const item of due) item.snoozedUntil = null
    return due.map(({ id, userId, read, data }) => ({ id, userId, read, data }))
  }

  async reschedule(id: string, until: Date): Promise<void> {
    const item = this.items.get(id)
    if (item) item.snoozedUntil = until
  }
}
