import type { FastifyInstance } from 'fastify'
import type { AppContext } from '../app.context.js'
import { AppError } from '../common/errors/app.error.js'
import { PERMISSION_REGISTRY } from '../common/permissions/registry.js'
import { adminGuard } from '../modules/admin/middleware/admin-guard.js'
import type { AuthenticatedRequest } from '../modules/identity/middleware/auth.middleware.js'
import { notificationPreferencesSchema } from '../modules/lumi/events/notification-preferences.js'

/**
 * Preferencias de avisos de Lumi del usuario (Lumi 2.0, Fase 3.1): qué tipos llegan a sus teléfonos y
 * el horario de silencio. Las usan Lumia Admin y LumiChat. Guarda `admin.access` + `lumi.use`.
 * También el estado de las dependencias de Lumi (`GET /lumi/health`, Fase 4.2).
 */
export async function registerLumiNotificationRoutes(api: FastifyInstance, ctx: AppContext) {
  const { repos, services } = ctx
  const guard = adminGuard(repos.sessions, PERMISSION_REGISTRY.LUMI_USE, services.authorization)

  api.get('/lumi/notifications/preferences', {
    preHandler: guard,
    schema: { tags: ['lumi'], summary: 'Lumi notification preferences of the signed-in user' },
  }, async (request) => {
    const { auth } = request as AuthenticatedRequest
    return services.notificationPreferences.get(auth.userId)
  })

  // Estado de las dependencias de Lumi (Fase 4.2), tal como lo vio el monitor en su última ronda.
  api.get('/lumi/health', {
    preHandler: guard,
    schema: { tags: ['lumi'], summary: 'Health of Lumi dependencies (Redis, AI Assistant, Ollama)' },
  }, async () => ({
    components: ctx.lumiHealth.snapshot().map((c) => ({
      component: c.component,
      status: c.status,
      since: c.since?.toISOString() ?? null,
      lastCheckedAt: c.lastCheckedAt?.toISOString() ?? null,
    })),
  }))

  api.put('/lumi/notifications/preferences', {
    preHandler: guard,
    config: { rateLimit: { max: 30, timeWindow: 60_000 } },
    schema: { tags: ['lumi'], summary: 'Replace the Lumi notification preferences of the signed-in user' },
  }, async (request) => {
    const parsed = notificationPreferencesSchema.safeParse(request.body)
    if (!parsed.success) throw AppError.badRequest('Invalid input', parsed.error.flatten())
    const { auth } = request as AuthenticatedRequest
    return services.notificationPreferences.set(auth.userId, parsed.data, new Date())
  })
}
