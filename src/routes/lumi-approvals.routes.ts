import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { AppContext } from '../app.context.js'
import { AppError } from '../common/errors/app.error.js'
import { PERMISSION_REGISTRY } from '../common/permissions/registry.js'
import { adminGuard } from '../modules/admin/middleware/admin-guard.js'
import type { AuthenticatedRequest } from '../modules/identity/middleware/auth.middleware.js'
import type { ApprovalRecord } from '../modules/lumi/actions/pending-action.js'
import type { LumiPresenceState } from '../modules/lumi/session/session.protocol.js'
import { resolveDesktopApproval } from '../modules/lumi/tools/desktop.tools.js'
import type { LumiToolContext } from '../modules/lumi/tools/tool.types.js'

export const approvalListQuerySchema = z
  .object({
    status: z.enum(['pending', 'all']).default('pending'),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .strict()

export const approvalResolveSchema = z
  .object({
    decision: z.enum(['approve', 'reject']),
    /** Solo acciones del equipo: «sí, no vuelvas a preguntar» para ese tipo y destino. */
    remember: z.boolean().default(false),
    /** El hash que se mostró: si la acción cambió desde entonces, no se resuelve. */
    paramsHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
  })
  .strict()

const idSchema = z.string().regex(/^[a-f0-9]{24}$/)

/** Lo que ven Lumia Admin y LumiChat: sin `payload` (el resumen ya dice qué se hará). */
export function approvalView(a: ApprovalRecord) {
  return {
    id: a.id,
    kind: a.kind,
    summary: a.summary,
    paramsHash: a.paramsHash,
    status: a.status,
    createdAt: a.createdAt.toISOString(),
    expiresAt: a.expiresAt.toISOString(),
    resolvedAt: a.resolvedAt?.toISOString() ?? null,
    via: a.via,
    outcome: a.outcome,
    conversationId: a.conversationId,
  }
}

export interface ApprovalRouteDeps {
  toolContext: (request: FastifyRequest) => LumiToolContext
  publishPresence: (request: FastifyRequest, state: LumiPresenceState, conversationId: string | null) => void
}

/**
 * Aprobaciones de Lumi (Lumi 2.0, Fase 4.1): `GET /lumi/approvals` y
 * `POST /lumi/approvals/:id/resolve`. Cada usuario ve y resuelve solo las suyas (`admin.access` +
 * `lumi.use`). Resolver ejecuta lo mismo que responder «sí»/«no» en el chat, con un solo uso.
 */
export async function registerLumiApprovalRoutes(api: FastifyInstance, ctx: AppContext, deps: ApprovalRouteDeps) {
  const { repos, services } = ctx
  const guard = adminGuard(repos.sessions, PERMISSION_REGISTRY.LUMI_USE, services.authorization)
  const approvals = services.lumiApprovals

  api.get('/lumi/approvals', {
    preHandler: guard,
    schema: { tags: ['lumi'], summary: 'Lumi approvals of the signed-in user (pending or recent history)' },
  }, async (request) => {
    const parsed = approvalListQuerySchema.safeParse(request.query)
    if (!parsed.success) throw AppError.badRequest('Invalid input', parsed.error.flatten())
    const { auth } = request as AuthenticatedRequest
    const items = await approvals.list(auth.userId, new Date(), {
      pendingOnly: parsed.data.status === 'pending',
      limit: parsed.data.limit,
    })
    return { items: items.map(approvalView) }
  })

  api.post('/lumi/approvals/:id/resolve', {
    preHandler: guard,
    config: { rateLimit: { max: 30, timeWindow: 60_000 } },
    schema: { tags: ['lumi'], summary: 'Approve or reject one pending Lumi action (single use)' },
  }, async (request) => {
    const id = idSchema.safeParse((request.params as { id?: unknown }).id)
    const body = approvalResolveSchema.safeParse(request.body)
    if (!id.success || !body.success) {
      throw AppError.badRequest('Invalid input', body.success ? undefined : body.error.flatten())
    }
    const { auth } = request as AuthenticatedRequest
    const record = await approvals.get(auth.userId, id.data, new Date())
    if (!record) throw new AppError(404, 'Esa aprobación no existe', 'APPROVAL_NOT_FOUND')
    if (body.data.paramsHash && body.data.paramsHash !== record.paramsHash) {
      throw new AppError(409, 'La acción cambió desde que la viste', 'APPROVAL_CHANGED')
    }
    if (record.status !== 'pending') {
      throw new AppError(409, 'Esa aprobación ya no está pendiente', 'APPROVAL_NOT_PENDING', { status: record.status })
    }
    const decision = body.data.decision === 'approve' ? 'approved' : 'rejected'
    let text: string | null
    switch (record.kind) {
      case 'desktop_action':
        text = (await resolveDesktopApproval(deps.toolContext(request), record.id, decision, body.data.remember))?.text ?? null
        break
      case 'delete_routine':
        text = await services.lumiCommands.resolveApproval(auth.userId, record.id, decision)
        break
      case 'create_automation':
        text = await services.lumiProposals.resolve(auth.userId, record.id, decision)
        break
      case 'goal_plan':
        text = await services.lumiGoals.resolvePlan(auth.userId, record.id, decision)
        break
    }
    // Otra respuesta la resolvió entre la lectura y ahora (un solo uso).
    if (text === null) throw new AppError(409, 'Esa aprobación ya no está pendiente', 'APPROVAL_NOT_PENDING')
    if (!(await approvals.hasPending(auth.userId, new Date()))) deps.publishPresence(request, 'idle', null)
    return { status: decision, text }
  })
}
