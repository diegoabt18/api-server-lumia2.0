import type { LumiSessionHub } from './session.hub.js'
import {
  SESSION_CLOSE_CODES,
  SESSION_HEARTBEAT_INTERVAL_MS,
  SESSION_HEARTBEAT_TIMEOUT_MS,
  SESSION_MAX_INBOUND_BYTES,
  SESSION_MAX_INBOUND_PER_MINUTE,
  SESSION_PROTOCOL_VERSION,
  SESSION_REVALIDATE_MS,
  type SessionServerMessage,
} from './session.protocol.js'

export interface SessionSocket {
  send(data: string): void
  close(code: number, reason: string): void
}

/** Resultado de volver a comprobar la sesión: vigente, sesión cerrada o sin permiso. */
export type Revalidation = 'ok' | 'unauthenticated' | 'forbidden'

export interface SessionConnectionDeps {
  hub: LumiSessionHub
  /** Vuelve a comprobar la sesión y `lumi.use` (sesión revocada, logout, permiso retirado). */
  revalidate: () => Promise<Revalidation>
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
}

export interface SessionConnection {
  onMessage(raw: string): Promise<void>
  onClose(): void
}

/**
 * Una conexión de sesión ya autenticada (la guarda de la ruta comprobó sesión y permiso antes del
 * upgrade). Envía los eventos del usuario, responde al latido y cierra si el cliente calla, abusa o
 * su sesión deja de ser válida.
 */
export function openSessionConnection(
  socket: SessionSocket,
  userId: string,
  deps: SessionConnectionDeps,
): SessionConnection {
  const now = deps.now ?? Date.now
  const setTimer = deps.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms))
  const clearTimer =
    deps.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>))

  let closed = false
  let heartbeat: unknown = null
  let lastRevalidation = now()
  let windowStart = now()
  let windowCount = 0

  const send = (message: SessionServerMessage) => {
    if (closed) return
    try {
      socket.send(JSON.stringify(message))
    } catch {
      // El cierre llega por su evento.
    }
  }

  const unsubscribe = deps.hub.subscribe(userId, (event) =>
    send({ v: SESSION_PROTOCOL_VERSION, ...event }),
  )

  const cleanup = () => {
    closed = true
    unsubscribe()
    if (heartbeat !== null) clearTimer(heartbeat)
    heartbeat = null
  }

  const terminate = (code: number, reason: string) => {
    if (closed) return
    cleanup()
    try {
      socket.close(code, reason)
    } catch {
      /* ya cerrado */
    }
  }

  const armHeartbeat = () => {
    if (heartbeat !== null) clearTimer(heartbeat)
    heartbeat = setTimer(
      () => terminate(SESSION_CLOSE_CODES.heartbeatTimeout, 'heartbeat timeout'),
      SESSION_HEARTBEAT_TIMEOUT_MS,
    )
  }

  send({
    v: SESSION_PROTOCOL_VERSION,
    type: 'session.ready',
    heartbeatIntervalMs: SESSION_HEARTBEAT_INTERVAL_MS,
    presence: deps.hub.presenceOf(userId),
  })
  armHeartbeat()

  return {
    async onMessage(raw: string) {
      if (closed) return
      const t = now()
      if (t - windowStart >= 60_000) {
        windowStart = t
        windowCount = 0
      }
      windowCount += 1
      if (windowCount > SESSION_MAX_INBOUND_PER_MINUTE) {
        terminate(SESSION_CLOSE_CODES.rateLimited, 'too many messages')
        return
      }
      if (Buffer.byteLength(raw, 'utf8') > SESSION_MAX_INBOUND_BYTES) {
        terminate(SESSION_CLOSE_CODES.malformed, 'message too large')
        return
      }
      let message: unknown
      try {
        message = JSON.parse(raw)
      } catch {
        terminate(SESSION_CLOSE_CODES.malformed, 'invalid JSON')
        return
      }
      const type = (message as { type?: unknown } | null)?.type
      if (type !== 'session.ping') {
        send({
          v: SESSION_PROTOCOL_VERSION,
          type: 'session.error',
          code: 'UNEXPECTED_MESSAGE',
          message: 'Only session.ping is accepted',
        })
        return
      }
      armHeartbeat()
      if (t - lastRevalidation >= SESSION_REVALIDATE_MS) {
        lastRevalidation = t
        // Si la comprobación falla por un error temporal, se reintenta en el siguiente latido.
        const result = await deps.revalidate().catch((): Revalidation => 'ok')
        if (result === 'unauthenticated') {
          terminate(SESSION_CLOSE_CODES.unauthenticated, 'session expired')
          return
        }
        if (result === 'forbidden') {
          terminate(SESSION_CLOSE_CODES.forbidden, 'lumi.use revoked')
          return
        }
      }
      send({ v: SESSION_PROTOCOL_VERSION, type: 'session.pong', at: new Date(t).toISOString() })
    },
    onClose() {
      if (!closed) cleanup()
    },
  }
}
