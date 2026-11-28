import type { AppLogger } from '../../../config/logger.js'
import type { NotificationSink } from '../automation/services/automation-worker.js'
import type { EventDedup } from './event-dedup.js'
import {
  wantsPush,
  type NotificationCategory,
  type NotificationPreferencesStore,
} from './notification-preferences.js'

/** El mismo tema no genera dos avisos en este plazo. */
export const NOTIFICATION_DEDUP_WINDOW_MS = 10 * 60_000

export interface NotificationInput {
  userId: string
  title: string
  message: string
  data: Record<string, string>
}

/** Guarda el aviso en el centro de notificaciones; null si esa ocurrencia ya estaba guardada. */
export interface NotificationStoreSink {
  save(input: NotificationInput): Promise<string | null>
}

export interface UserPush {
  notifyUser(userId: string, data: Record<string, string>): Promise<number>
}

/**
 * Rutina/recordatorio o iniciativa, según los datos del aviso. Las caídas de Redis, la IA o Ollama
 * (Fase 4.2) y las automatizaciones que Lumi propone (Fase 4.3) son avisos de Lumi por iniciativa
 * propia: cuentan como «iniciativas».
 */
export function categoryOf(data: Record<string, string>): NotificationCategory {
  return data.initiativeId || data.healthComponent || data.approvalId || data.goalId ? 'initiatives' : 'routines'
}

/**
 * Tema del aviso para la ventana de deduplicación. Una iniciativa que sube de prioridad es un tema
 * nuevo (la prioridad es el último segmento de su `executionId`); una rutina, su tarea.
 */
export function topicOf(data: Record<string, string>): string | null {
  if (data.healthComponent) return `health:${data.healthComponent}:${data.healthStatus ?? ''}`
  if (data.approvalId) return `approval:${data.approvalId}`
  if (data.goalId) return `goal:${data.goalId}:${data.goalNotice ?? ''}`
  if (data.initiativeId) {
    const priority = data.executionId?.split(':').pop() ?? ''
    return `initiative:${data.initiativeId}:${priority}`
  }
  if (data.taskId) return `task:${data.taskId}`
  return null
}

/**
 * Punto único de salida de los avisos de Lumi (Lumi 2.0, Fase 3.1): rutinas, recordatorios e
 * iniciativas pasan por aquí.
 *
 * 1. Deduplicación por tema y ventana (Redis en producción).
 * 2. Se guarda en el centro de notificaciones (Lumia Admin) y se emite por su SSE, como antes.
 * 3. Push a los teléfonos del usuario si sus preferencias lo permiten ahora. El push solo lleva el
 *    id y la categoría: el texto lo pide la app con su sesión, así no pasa por FCM.
 *
 * El push nunca hace fallar el aviso: si falla, el aviso ya está guardado.
 */
export class LumiNotifier implements NotificationSink {
  constructor(
    private readonly store: NotificationStoreSink,
    private readonly deps: {
      push: UserPush
      preferences: NotificationPreferencesStore
      dedup: EventDedup
      timezone: string
      logger?: AppLogger
      now?: () => Date
    },
  ) {}

  async notify(input: NotificationInput): Promise<void> {
    const { push, preferences, dedup, timezone, logger } = this.deps
    const topic = topicOf(input.data)
    if (topic) {
      const first = await dedup
        .firstInWindow(`${input.userId}:${topic}`, NOTIFICATION_DEDUP_WINDOW_MS)
        .catch((err) => {
          // Sin Redis no se descarta nada: mejor un aviso repetido que uno perdido.
          logger?.warn({ err }, 'Lumi notification dedup unavailable')
          return true
        })
      if (!first) {
        logger?.info({ userId: input.userId, topic }, 'Lumi notification skipped: same topic in window')
        return
      }
    }

    const id = await this.store.save(input)
    if (!id) return

    const category = categoryOf(input.data)
    try {
      const prefs = await preferences.get(input.userId)
      if (!wantsPush(prefs, category, this.deps.now?.() ?? new Date(), timezone)) return
      await push.notifyUser(input.userId, { type: 'lumi.notification', notificationId: id, category })
    } catch (err) {
      logger?.warn({ err, notificationId: id }, 'Lumi notification push failed')
    }
  }
}
