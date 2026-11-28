import type { FastifyInstance } from 'fastify'
import type { AppContext } from '../app.context.js'
import { hasPermission, PERMISSION_REGISTRY } from '../common/permissions/registry.js'
import { adminGuard } from '../modules/admin/middleware/admin-guard.js'
import {
  sessionIsActive,
  type AuthenticatedRequest,
} from '../modules/identity/middleware/auth.middleware.js'
import {
  openSessionConnection,
  type Revalidation,
} from '../modules/lumi/session/session.connection.js'
import {
  SESSION_CLOSE_CODES,
  SESSION_HEARTBEAT_INTERVAL_MS,
  SESSION_PROTOCOL_VERSION,
} from '../modules/lumi/session/session.protocol.js'

/** Pestañas de Lumia Admin con el canal abierto por usuario. Al superarlo se cierra la más antigua. */
export const MAX_SESSION_STREAMS_PER_USER = 5
/** Duración máxima de un stream cuando no se conoce la caducidad del token. */
const MAX_SESSION_STREAM_MS = 15 * 60_000

/**
 * WebSocket de sesión de Lumi (Lumi 2.0, Fase 1.2): `GET /api/lumi/session`.
 * La guarda corre antes del upgrade con la sesión del usuario (cookie o Bearer) y exige
 * `admin.access` + `lumi.use`; sin ellas la respuesta es 401/403 y no se abre el WebSocket.
 * El plugin @fastify/websocket lo registra el ámbito padre (routes/index.ts).
 * Lumia Admin recibe los mismos eventos por SSE: `GET /api/lumi/session/stream` (Fase 1.3).
 */
export async function registerLumiSessionRoutes(api: FastifyInstance, ctx: AppContext) {
  const { repos, services } = ctx
  const guard = adminGuard(repos.sessions, PERMISSION_REGISTRY.LUMI_USE, services.authorization)

  api.get(
    '/lumi/session',
    {
      websocket: true,
      preHandler: guard,
      config: { rateLimit: { max: 30, timeWindow: 60_000 } },
    },
    (socket, request) => {
      const { auth } = request as AuthenticatedRequest
      const revalidate = async (): Promise<Revalidation> => {
        if (!(await sessionIsActive(repos.sessions, auth.sessionId, auth.userId))) {
          return 'unauthenticated'
        }
        const keys = await services.authorization.resolveEffectivePermissions(auth.userId)
        return hasPermission([...keys], PERMISSION_REGISTRY.ADMIN_ACCESS) &&
          hasPermission([...keys], PERMISSION_REGISTRY.LUMI_USE)
          ? 'ok'
          : 'forbidden'
      }
      const connection = openSessionConnection(
        {
          send: (data) => socket.send(data),
          close: (code, reason) => socket.close(code, reason),
        },
        auth.userId,
        { hub: services.lumiSession, revalidate },
      )
      socket.on('message', (data, isBinary) => {
        if (isBinary) {
          socket.close(SESSION_CLOSE_CODES.malformed, 'binary frames are not accepted')
          return
        }
        void connection.onMessage(data.toString())
      })
      socket.on('close', () => connection.onClose())
      socket.on('error', () => connection.onClose())
    },
  )

  /**
   * Los mismos eventos por SSE (`GET /api/lumi/session/stream`), para Lumia Admin: su BFF ya
   * reenvía SSE y el navegador no habla con el Server directamente. Mismo guarda que el WebSocket.
   *
   * Como en /notifications/stream, el stream se cierra cuando caduca el token de acceso con el que se
   * abrió: una sesión revocada o sin `lumi.use` deja de recibir eventos en ese plazo, y la reconexión
   * vuelve a pasar por la guarda (y por la renovación del BFF). Eventos: `ready` (con la presencia
   * actual), `presence`, `conversation.updated` y `conversation.deleted`, con el mismo JSON que el
   * WebSocket (`v` incluido).
   */
  const openStreams = new Map<string, Set<() => void>>()
  api.get(
    '/lumi/session/stream',
    { preHandler: guard, config: { rateLimit: { max: 30, timeWindow: 60_000 } } },
    async (request, reply) => {
      const { userId } = (request as AuthenticatedRequest).auth
      const token =
        request.headers.authorization?.replace(/^Bearer\s+/i, '') ||
        request.cookies[ctx.env.COOKIE_ACCESS_NAME]
      const expiresAt = token ? ctx.jwt.getAccessExpiresAtMs(token) : null
      const lifetimeMs = Math.max(
        1_000,
        Math.min(MAX_SESSION_STREAM_MS, expiresAt ? expiresAt - Date.now() : MAX_SESSION_STREAM_MS),
      )

      reply.hijack()
      const raw = reply.raw
      raw.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      })
      const write = (event: string, data: object) => {
        if (!raw.destroyed && !raw.writableEnded) {
          raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
        }
      }
      write('ready', { v: SESSION_PROTOCOL_VERSION, presence: services.lumiSession.presenceOf(userId) })

      const unsubscribe = services.lumiSession.subscribe(userId, (event) => {
        write(event.type, { v: SESSION_PROTOCOL_VERSION, ...event })
      })
      const heartbeat = setInterval(() => {
        if (!raw.destroyed && !raw.writableEnded) raw.write(': ping\n\n')
      }, SESSION_HEARTBEAT_INTERVAL_MS)
      const close = () => raw.end()
      const expiry = setTimeout(close, lifetimeMs)

      const streams = openStreams.get(userId) ?? new Set<() => void>()
      openStreams.set(userId, streams)
      streams.add(close)
      if (streams.size > MAX_SESSION_STREAMS_PER_USER) {
        // El Set conserva el orden de inserción: el primero es la conexión más antigua.
        const oldest = streams.values().next().value
        if (oldest) {
          streams.delete(oldest)
          oldest()
        }
      }

      raw.once('close', () => {
        clearInterval(heartbeat)
        clearTimeout(expiry)
        unsubscribe()
        streams.delete(close)
        if (streams.size === 0 && openStreams.get(userId) === streams) openStreams.delete(userId)
      })
    },
  )
}
