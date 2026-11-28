import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { AppContext } from '../app.context.js'
import { AppError } from '../common/errors/app.error.js'
import { PERMISSION_REGISTRY } from '../common/permissions/registry.js'
import { adminGuard } from '../modules/admin/middleware/admin-guard.js'
import type { AuthenticatedRequest } from '../modules/identity/middleware/auth.middleware.js'
import {
  GoalLimitError,
  goalCreateSchema,
  goalProgress,
  goalStatusSchema,
  goalStepCreateSchema,
  goalStepUpdateSchema,
  goalUpdateSchema,
  type LumiGoal,
} from '../modules/lumi/goals/goal.js'

const listQuerySchema = z.object({ status: z.enum(['active', 'all']).default('active') }).strict()
const idSchema = z.string().regex(/^[a-f0-9]{24}$/)
const stepIdSchema = z.string().regex(/^[a-f0-9]{8}$/)

export function goalView(g: LumiGoal) {
  return {
    id: g.id,
    title: g.title,
    description: g.description,
    dueDate: g.dueDate,
    status: g.status,
    progress: goalProgress(g),
    steps: g.steps.map((s) => ({
      id: s.id,
      title: s.title,
      done: s.done,
      doneAt: s.doneAt?.toISOString() ?? null,
      taskId: s.taskId,
      remindAt: s.remindAt?.toISOString() ?? null,
      origin: s.origin,
    })),
    // Lo más reciente primero.
    events: [...g.events].reverse().map((e) => ({ at: e.at.toISOString(), type: e.type, text: e.text })),
    evaluation: g.evaluation ? { ...g.evaluation, at: g.evaluation.at.toISOString() } : null,
    lastProgressAt: g.lastProgressAt.toISOString(),
    createdAt: g.createdAt.toISOString(),
    updatedAt: g.updatedAt.toISOString(),
  }
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success) throw AppError.badRequest('Invalid input', parsed.error.flatten())
  return parsed.data
}

/**
 * Objetivos de Lumi (Lumi 2.0, Fase 6.1). Cada usuario ve y cambia solo los suyos (`admin.access` +
 * `lumi.use`). Los pasos que propone la IA quedan como aprobación `goal_plan`
 * (`POST /lumi/approvals/:id/resolve`).
 */
export async function registerLumiGoalRoutes(api: FastifyInstance, ctx: AppContext) {
  const { repos, services } = ctx
  const guard = adminGuard(repos.sessions, PERMISSION_REGISTRY.LUMI_USE, services.authorization)
  const goals = services.lumiGoals
  const userOf = (request: FastifyRequest) => (request as AuthenticatedRequest).auth.userId
  const params = (request: FastifyRequest) => {
    const p = request.params as { id?: unknown; stepId?: unknown }
    const id = idSchema.safeParse(p.id)
    if (!id.success) throw AppError.badRequest('Invalid input')
    if (p.stepId === undefined) return { id: id.data, stepId: '' }
    const stepId = stepIdSchema.safeParse(p.stepId)
    if (!stepId.success) throw AppError.badRequest('Invalid input')
    return { id: id.data, stepId: stepId.data }
  }
  const writeLimit = { rateLimit: { max: 30, timeWindow: 60_000 } }
  const tags = ['lumi']

  api.get('/lumi/goals', { preHandler: guard, schema: { tags, summary: 'Lumi goals of the signed-in user' } }, async (request) => {
    const query = parse(listQuerySchema, request.query)
    const items = await goals.list(userOf(request), query.status === 'active')
    return { items: items.map(goalView) }
  })

  api.post('/lumi/goals', { preHandler: guard, config: writeLimit, schema: { tags, summary: 'Create a Lumi goal' } }, async (request, reply) => {
    const body = parse(goalCreateSchema, request.body)
    try {
      return reply.status(201).send(goalView(await goals.create(userOf(request), body)))
    } catch (err) {
      if (err instanceof GoalLimitError) throw new AppError(409, err.message, 'GOAL_LIMIT')
      throw err
    }
  })

  api.get('/lumi/goals/:id', { preHandler: guard, schema: { tags, summary: 'One Lumi goal with steps and history' } }, async (request) =>
    goalView(await goals.get(userOf(request), params(request).id)),
  )

  api.patch('/lumi/goals/:id', { preHandler: guard, config: writeLimit, schema: { tags, summary: 'Edit a Lumi goal' } }, async (request) => {
    const body = parse(goalUpdateSchema, request.body)
    return goalView(await goals.update(userOf(request), params(request).id, body))
  })

  api.post('/lumi/goals/:id/status', { preHandler: guard, config: writeLimit, schema: { tags, summary: 'Mark a Lumi goal achieved, abandoned or active' } }, async (request) => {
    const body = parse(goalStatusSchema, request.body)
    return goalView(await goals.setStatus(userOf(request), params(request).id, body.status))
  })

  api.post('/lumi/goals/:id/steps', { preHandler: guard, config: writeLimit, schema: { tags, summary: 'Add a step (optionally with a reminder)' } }, async (request, reply) => {
    const body = parse(goalStepCreateSchema, request.body)
    return reply.status(201).send(goalView(await goals.addStep(userOf(request), params(request).id, body)))
  })

  api.patch('/lumi/goals/:id/steps/:stepId', { preHandler: guard, config: writeLimit, schema: { tags, summary: 'Complete, reopen or rename a step' } }, async (request) => {
    const body = parse(goalStepUpdateSchema, request.body)
    const { id, stepId } = params(request)
    return goalView(await goals.updateStep(userOf(request), id, stepId, body))
  })

  api.delete('/lumi/goals/:id/steps/:stepId', { preHandler: guard, config: writeLimit, schema: { tags, summary: 'Remove a step (closes its reminder)' } }, async (request) => {
    const { id, stepId } = params(request)
    return goalView(await goals.removeStep(userOf(request), id, stepId))
  })

  api.post('/lumi/goals/:id/plan', {
    preHandler: guard,
    // Cada propuesta es una llamada a la IA.
    config: { rateLimit: { max: 6, timeWindow: 60_000 } },
    schema: { tags, summary: 'Ask Lumi to propose steps (pending approval, adds nothing yet)' },
  }, async (request, reply) => {
    const action = await goals.proposePlan(userOf(request), params(request).id)
    return reply.status(201).send({ approvalId: action.id, summary: action.summary, paramsHash: action.paramsHash, expiresAt: action.expiresAt.toISOString() })
  })
}
