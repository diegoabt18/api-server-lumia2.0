import type { FastifyReply, FastifyRequest } from 'fastify'
import { AppError } from '../../../common/errors/app.error.js'
import { hasPermission, type PermissionId } from '../../../common/permissions/registry.js'
import type { AccessTokenPayload, SessionEntity } from '../domain/session.entity.js'
import { JwtTokenService } from '../infrastructure/jwt.service.js'
import { SessionRepository } from '../infrastructure/session.repository.js'
import type { AuthorizationService } from '../../security/services/authorization.service.js'
import type { GrantActor } from '../../security/domain/grant-guard.js'

export type AuthenticatedRequest = FastifyRequest & {
  auth: AccessTokenPayload
  permissionKeys: PermissionId[]
}

const jwtService = new JwtTokenService()

/** Sesión viva del usuario: no revocada, activa, con refresh y sin caducar. */
export function isSessionUsable(
  session: Pick<SessionEntity, 'revokedAt' | 'isActive' | 'refreshTokenHash' | 'userId' | 'expiresAt'>,
  userId: string,
  now = Date.now(),
): boolean {
  return Boolean(
    !session.revokedAt &&
      session.isActive !== false &&
      session.refreshTokenHash &&
      session.userId === userId &&
      session.expiresAt.getTime() > now,
  )
}

/** ¿Sigue viva la sesión? (push a dispositivos, sesiones WebSocket abiertas). */
export async function sessionIsActive(
  sessions: Pick<SessionRepository, 'findByIdSafe'>,
  sessionId: string,
  userId: string,
): Promise<boolean> {
  const session = await sessions.findByIdSafe(sessionId)
  return Boolean(session && isSessionUsable(session, userId))
}

export async function resolveAuth(
  request: FastifyRequest,
  sessions: SessionRepository,
  authorization?: AuthorizationService,
): Promise<{ payload: AccessTokenPayload; permissionKeys: PermissionId[] } | null> {
  const authHeader = request.headers.authorization
  const bearer = authHeader?.replace(/^Bearer\s+/i, '')
  const cookieToken = request.cookies[request.server.config.env.COOKIE_ACCESS_NAME]
  const token = bearer || cookieToken
  if (!token) return null

  const payload = jwtService.verifyAccess(token)
  if (!payload) return null

  const session = await sessions.findByIdSafe(payload.sessionId)
  if (!session || !isSessionUsable(session, payload.userId)) return null

  const sessionV = session.permissionsVersion ?? 1
  const jwtV = payload.permissionsVersion ?? 1
  if (sessionV !== jwtV) {
    throw AppError.unauthorized('Stale authorization', 'STALE_AUTHORIZATION')
  }

  // Sin servicio de autorización no hay permisos: el rol base no concede acceso por sí solo.
  const permissionKeys = authorization
    ? await authorization.resolveEffectivePermissions(payload.userId)
    : []

  const LAST_USED_THROTTLE_MS = 5 * 60 * 1000
  if (Date.now() - session.lastUsedAt.getTime() > LAST_USED_THROTTLE_MS) {
    void sessions.updateLastUsed(payload.sessionId).catch(() => {})
  }

  return { payload, permissionKeys }
}

export function requireAuth(sessions: SessionRepository, authorization?: AuthorizationService) {
  return async (request: FastifyRequest, _reply: FastifyReply) => {
    const resolved = await resolveAuth(request, sessions, authorization)
    if (!resolved) throw AppError.unauthorized()
    ;(request as AuthenticatedRequest).auth = resolved.payload
    ;(request as AuthenticatedRequest).permissionKeys = resolved.permissionKeys
  }
}

export function requirePermission(permission: PermissionId) {
  return async (request: FastifyRequest, _reply: FastifyReply) => {
    const req = request as AuthenticatedRequest
    if (!req.permissionKeys || !hasPermission(req.permissionKeys, permission)) {
      throw AppError.forbidden('Insufficient permissions')
    }
  }
}

export function optionalAuth(sessions: SessionRepository, authorization?: AuthorizationService) {
  return async (request: FastifyRequest, _reply: FastifyReply) => {
    const resolved = await resolveAuth(request, sessions, authorization)
    if (resolved) {
      ;(request as AuthenticatedRequest).auth = resolved.payload
      ;(request as AuthenticatedRequest).permissionKeys = resolved.permissionKeys
    }
  }
}

/** Quién hace un cambio de permisos: usuario autenticado y sus permisos efectivos. */
export function actorOf(request: FastifyRequest): GrantActor {
  const req = request as AuthenticatedRequest
  return { userId: req.auth.userId, permissionKeys: req.permissionKeys ?? [] }
}
