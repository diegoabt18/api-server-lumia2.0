import type { FastifyInstance } from 'fastify'
import type { AppContext } from '../app.context.js'
import { hasPermission, PERMISSION_REGISTRY, type PermissionId } from '../common/permissions/registry.js'
import { adminGuard } from '../modules/admin/middleware/admin-guard.js'
import { sessionIsActive, type AuthenticatedRequest } from '../modules/identity/middleware/auth.middleware.js'
import { buildLumiActivity, type ActivitySources } from '../modules/lumi/activity/activity.js'
import { DEFAULT_AUTOMATION_TIMEZONE } from '../modules/lumi/automation/domain/schedule.js'
import { toDeviceView } from '../modules/lumi/desktop-agent/domain/device.js'

/** Iniciativas recientes que se revisan para contar las abiertas. */
const INITIATIVES_SCAN = 50

/**
 * Centro de actividad de Lumi (Lumi 2.0, Fase 6.2): `GET /lumi/activity`. Solo lectura, del usuario
 * que llama (`admin.access` + `lumi.use`). Los equipos de escritorio solo aparecen con
 * `desktop.devices.read`; las iniciativas, filtradas por los permisos de quien llama (como en su
 * propia página).
 */
export async function registerLumiActivityRoutes(api: FastifyInstance, ctx: AppContext) {
  const { repos, services } = ctx
  const guard = adminGuard(repos.sessions, PERMISSION_REGISTRY.LUMI_USE, services.authorization)

  api.get('/lumi/activity', {
    preHandler: guard,
    config: { rateLimit: { max: 30, timeWindow: 60_000 } },
    schema: { tags: ['lumi'], summary: 'Lumi activity center of the signed-in user (read-only snapshot)' },
  }, async (request) => {
    const { auth, permissionKeys } = request as AuthenticatedRequest
    const keys: PermissionId[] = permissionKeys
    const agent = services.desktopAgent
    const sources: ActivitySources = {
      health: () => ctx.lumiHealth.snapshot(),
      approvals: (userId, now) => services.lumiApprovals.list(userId, now, { pendingOnly: true, limit: 50 }),
      tasks: (userId) => services.lumiTasks.list(userId),
      executions: (userId, limit) => services.lumiTasks.listExecutions(userId, undefined, limit),
      goals: (userId) => services.lumiGoals.list(userId, true),
      initiatives: (userId) => services.lumiInitiatives.list(userId, keys, { limit: INITIATIVES_SCAN }),
      // Mismo criterio que `GET /lumichat/devices`: recibe avisos si está activo y su sesión sigue viva.
      phones: async (userId) =>
        Promise.all(
          (await repos.pushDevices.listForUser(userId, auth.sessionId)).map(async ({ sessionId, ...device }) => ({
            ...device,
            receivesPush: device.active && sessionId !== null && (await sessionIsActive(repos.sessions, sessionId, userId)),
          })),
        ),
      desktop:
        agent && hasPermission(keys, PERMISSION_REGISTRY.DESKTOP_DEVICES_READ)
          ? {
              devices: async (userId) =>
                (await agent.devices.listByOwner(userId)).map((d) => toDeviceView(d, agent.gateway.isOnline(d.id))),
              executions: (deviceId, limit) => agent.executions.listByDevice(deviceId, limit),
            }
          : null,
    }
    return buildLumiActivity(
      sources,
      { userId: auth.userId, now: new Date(), timezone: DEFAULT_AUTOMATION_TIMEZONE },
      (section, err) => request.log.warn({ err, section }, 'Lumi activity section unavailable'),
    )
  })
}
