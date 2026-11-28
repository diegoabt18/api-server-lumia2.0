import type { FastifyInstance } from 'fastify'
import type { AppContext } from '../app.context.js'
import { AppError } from '../common/errors/app.error.js'
import { PERMISSION_REGISTRY } from '../common/permissions/registry.js'
import { adminGuard } from '../modules/admin/middleware/admin-guard.js'
import {
  sessionIsActive,
  type AuthenticatedRequest,
} from '../modules/identity/middleware/auth.middleware.js'
import {
  pushDeviceIdParamsSchema,
  registerPushDeviceSchema,
  unregisterPushDeviceSchema,
} from '../modules/notifications/schemas/lumichat.schema.js'

/**
 * Dispositivos de LumiChat (Lumi 2.0, Fase 1.2). Cada registro va con la sesión del usuario
 * (cookie o Bearer) y exige `admin.access` + `lumi.use`: LumiChat es solo para administradores.
 * El token queda ligado al usuario y a esa sesión; al cerrarla o revocarla deja de recibir push.
 * La clave compartida `X-Lumi-Device-Key` se retiró en esta fase.
 */
export async function registerLumichatRoutes(api: FastifyInstance, ctx: AppContext) {
  const { services, repos } = ctx
  const guard = adminGuard(repos.sessions, PERMISSION_REGISTRY.LUMI_USE, services.authorization)
  const limit = { rateLimit: { max: 20, timeWindow: 60_000 } }

  api.post('/lumichat/devices/register', {
    preHandler: guard,
    config: limit,
    schema: {
      tags: ['lumichat'],
      summary: 'Register the FCM token of the signed-in LumiChat device',
      security: [{ bearerAuth: [] }, { cookieAuth: [] }],
    },
  }, async (request) => {
    const parsed = registerPushDeviceSchema.safeParse(request.body)
    if (!parsed.success) throw AppError.badRequest('Invalid input', parsed.error.flatten())
    const { auth } = request as AuthenticatedRequest
    await services.push.registerDevice({
      ...parsed.data,
      userId: auth.userId,
      sessionId: auth.sessionId,
    })
    return { ok: true }
  })

  api.post('/lumichat/devices/unregister', {
    preHandler: guard,
    config: limit,
    schema: {
      tags: ['lumichat'],
      summary: 'Unregister an FCM token of the signed-in user',
      security: [{ bearerAuth: [] }, { cookieAuth: [] }],
    },
  }, async (request) => {
    const parsed = unregisterPushDeviceSchema.safeParse(request.body)
    if (!parsed.success) throw AppError.badRequest('Invalid input', parsed.error.flatten())
    const { auth } = request as AuthenticatedRequest
    const ok = await services.push.unregisterDevice(parsed.data.fcmToken, auth.userId)
    return { ok }
  })

  api.get('/lumichat/devices', {
    preHandler: guard,
    schema: { tags: ['lumichat'], summary: 'Devices of the signed-in user' },
  }, async (request) => {
    const { auth } = request as AuthenticatedRequest
    const listing = await repos.pushDevices.listForUser(auth.userId, auth.sessionId)
    // Mismo criterio que el push de pedidos: activo y con la sesión viva (cerrar o revocar la sesión
    // del teléfono corta los avisos aunque el token siga registrado).
    const items = await Promise.all(
      listing.map(async ({ sessionId, ...device }) => ({
        ...device,
        receivesPush:
          device.active && sessionId !== null && (await sessionIsActive(repos.sessions, sessionId, auth.userId)),
      })),
    )
    return { items }
  })

  api.delete('/lumichat/devices/:id', {
    preHandler: guard,
    config: limit,
    schema: { tags: ['lumichat'], summary: 'Stop push to one of the user devices' },
  }, async (request) => {
    const parsed = pushDeviceIdParamsSchema.safeParse(request.params)
    if (!parsed.success) throw AppError.badRequest('Invalid input', parsed.error.flatten())
    const { auth } = request as AuthenticatedRequest
    if (!(await repos.pushDevices.deactivateDeviceOf(parsed.data.id, auth.userId))) {
      throw AppError.notFound('Dispositivo no encontrado')
    }
    return { ok: true }
  })
}
