/**
 * Protocolo del WebSocket de sesión de Lumi (`GET /api/lumi/session`), versión 1.
 * Lo usa LumiChat (y Lumia Admin cuando lo adopte). Documentado en docs/lumi-2.0/SESSION_PROTOCOL.md.
 *
 * Canal de avisos, no de chat: el turno sigue yendo por HTTP (`/admin/lumi/chat/stream`, con
 * `clientMessageId`). El WebSocket dice a cada dispositivo del usuario qué cambió, para que recargue
 * solo eso, y qué está haciendo Lumi (presencia). Los eventos no llevan el texto de los mensajes.
 *
 * Todos los mensajes son objetos JSON de texto con `v` (versión) y `type`.
 */

import { PENDING_ACTION_TTL_MS } from '../actions/pending-action.js'

export const SESSION_PROTOCOL_VERSION = 1
export const SESSION_HEARTBEAT_INTERVAL_MS = 25_000
/** Sin ningún mensaje del cliente durante este tiempo, la conexión se cierra. */
export const SESSION_HEARTBEAT_TIMEOUT_MS = 3 * SESSION_HEARTBEAT_INTERVAL_MS
/** Cada cuánto se vuelve a comprobar que la sesión y el permiso `lumi.use` siguen vigentes. */
export const SESSION_REVALIDATE_MS = 60_000
/** Los mensajes del cliente son diminutos (ping): cualquier cosa mayor es un error. */
export const SESSION_MAX_INBOUND_BYTES = 4 * 1024
/** Máximo de mensajes del cliente por minuto (un ping cada 25 s da ~3). */
export const SESSION_MAX_INBOUND_PER_MINUTE = 30
/**
 * Un «thinking», «working» o «error» más antiguo se da por perdido (p. ej. la instancia cayó en mitad
 * de un turno).
 */
export const PRESENCE_STALE_MS = 3 * 60_000
/** «waiting_approval» dura lo que la acción pendiente (`PENDING_ACTION_TTL_MS`). */
export const PRESENCE_APPROVAL_STALE_MS = PENDING_ACTION_TTL_MS

export const SESSION_CLOSE_CODES = {
  malformed: 4400,
  /** Sesión caducada o cerrada: el cliente renueva el token (`/auth/refresh`) y reconecta. */
  unauthenticated: 4401,
  /** Perdió el permiso `lumi.use`: no reconectar. */
  forbidden: 4403,
  heartbeatTimeout: 4408,
  rateLimited: 4429,
  shuttingDown: 4503,
} as const

/**
 * Qué está haciendo Lumi para el usuario:
 * - `thinking`: el modelo está generando la respuesta;
 * - `working`: una herramienta del Server (o del equipo) está leyendo o actuando;
 * - `waiting_approval`: hay una acción del equipo esperando «sí» o «no»;
 * - `error`: el último turno falló.
 */
export const LUMI_PRESENCE_STATES = ['idle', 'thinking', 'working', 'waiting_approval', 'error'] as const
export type LumiPresenceState = (typeof LUMI_PRESENCE_STATES)[number]

export interface LumiPresenceEvent {
  type: 'presence'
  state: LumiPresenceState
  conversationId: string | null
  at: string
}

/** Eventos que el Server publica por usuario (y reparte entre instancias por Redis). */
export type LumiSessionEvent =
  | LumiPresenceEvent
  | { type: 'conversation.updated'; conversationId: string; at: string }
  | { type: 'conversation.deleted'; conversationId: string; at: string }

type Versioned<T> = { v: typeof SESSION_PROTOCOL_VERSION } & T

/** Mensajes que el Server envía por el WebSocket. */
export type SessionServerMessage =
  | Versioned<{ type: 'session.ready'; heartbeatIntervalMs: number; presence: LumiPresenceEvent }>
  | Versioned<{ type: 'session.pong'; at: string }>
  | Versioned<{ type: 'session.error'; code: string; message: string }>
  | Versioned<LumiSessionEvent>

/** Quien publica eventos de sesión (el hub; en pruebas, un doble). */
export interface LumiSessionEvents {
  publish(userId: string, event: LumiSessionEvent): void
}
