import type { NotificationBus } from '../../notifications/services/notification-stream.hub.js'
import {
  LUMI_PRESENCE_STATES,
  PRESENCE_APPROVAL_STALE_MS,
  PRESENCE_STALE_MS,
  type LumiPresenceEvent,
  type LumiSessionEvent,
  type LumiSessionEvents,
} from './session.protocol.js'

/** Canal de Redis pub/sub de la sesión de Lumi (distinto del de notificaciones). */
export const LUMI_SESSION_CHANNEL = 'lumia:lumi:session'

export type SessionListener = (event: LumiSessionEvent) => void

/**
 * Conexiones de sesión abiertas por usuario y su presencia. Con bus (Redis, obligatorio en
 * producción) los eventos llegan a las conexiones de todas las instancias, y cada instancia recuerda
 * la última presencia de cada usuario para enviarla al conectar.
 */
export class LumiSessionHub implements LumiSessionEvents {
  private readonly listeners = new Map<string, Set<SessionListener>>()
  private readonly presence = new Map<string, LumiPresenceEvent>()

  constructor(
    private readonly bus?: NotificationBus,
    private readonly onBusError?: (err: unknown) => void,
    private readonly now: () => Date = () => new Date(),
  ) {
    bus?.onMessage((userId, payload) => {
      if (isSessionEvent(payload)) this.deliver(userId, payload)
    })
  }

  subscribe(userId: string, listener: SessionListener): () => void {
    const set = this.listeners.get(userId) ?? new Set<SessionListener>()
    set.add(listener)
    this.listeners.set(userId, set)
    return () => {
      set.delete(listener)
      if (set.size === 0 && this.listeners.get(userId) === set) this.listeners.delete(userId)
    }
  }

  publish(userId: string, event: LumiSessionEvent): void {
    if (!this.bus) {
      this.deliver(userId, event)
      return
    }
    // Si Redis no responde, al menos las conexiones de esta instancia lo reciben.
    this.bus.publish(userId, event).catch((err) => {
      this.onBusError?.(err)
      this.deliver(userId, event)
    })
  }

  /** Última presencia conocida; «idle» si no hay o si la última ya es antigua para su estado. */
  presenceOf(userId: string): LumiPresenceEvent {
    const last = this.presence.get(userId)
    const now = this.now()
    if (last) {
      const limit = last.state === 'waiting_approval' ? PRESENCE_APPROVAL_STALE_MS : PRESENCE_STALE_MS
      if (last.state === 'idle' || now.getTime() - Date.parse(last.at) < limit) return last
    }
    return { type: 'presence', state: 'idle', conversationId: null, at: now.toISOString() }
  }

  get connections(): number {
    let total = 0
    for (const set of this.listeners.values()) total += set.size
    return total
  }

  async close(): Promise<void> {
    await this.bus?.close()
  }

  private deliver(userId: string, event: LumiSessionEvent): void {
    if (event.type === 'presence') this.presence.set(userId, event)
    for (const listener of this.listeners.get(userId) ?? []) {
      try {
        listener(event)
      } catch {
        // Conexión caída: se da de baja en su cierre.
      }
    }
  }
}

const PRESENCE_STATES = new Set<string>(LUMI_PRESENCE_STATES)
const ID = /^[A-Za-z0-9_-]{1,64}$/

/** Valida lo que llega por Redis antes de reenviarlo a los dispositivos. */
export function isSessionEvent(value: unknown): value is LumiSessionEvent {
  if (!value || typeof value !== 'object') return false
  const v = value as Record<string, unknown>
  if (typeof v.at !== 'string' || Number.isNaN(Date.parse(v.at))) return false
  if (v.type === 'presence') {
    return (
      typeof v.state === 'string' &&
      PRESENCE_STATES.has(v.state) &&
      (v.conversationId === null || (typeof v.conversationId === 'string' && ID.test(v.conversationId)))
    )
  }
  if (v.type === 'conversation.updated' || v.type === 'conversation.deleted') {
    return typeof v.conversationId === 'string' && ID.test(v.conversationId)
  }
  return false
}
