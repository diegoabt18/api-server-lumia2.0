import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { PERMISSION_REGISTRY, type PermissionId } from '../../src/common/permissions/registry.js'
import { loadEnv } from '../../src/config/env.js'
import { JwtTokenService } from '../../src/modules/identity/infrastructure/jwt.service.js'
import { MemoryPendingActions } from '../../src/modules/lumi/actions/pending-action.js'
import { categoryOf, topicOf, type NotificationInput } from '../../src/modules/lumi/events/lumi-notifier.js'
import { GOAL_ACTIVE_LIMIT, GoalLimitError, MemoryGoalStore } from '../../src/modules/lumi/goals/goal.js'
import {
  GOAL_STALL_MS,
  LumiGoalService,
  isGoalsQuery,
  parsePlan,
  type GoalGenerateFn,
} from '../../src/modules/lumi/goals/goal.service.js'
import { registerLumiApprovalRoutes } from '../../src/routes/lumi-approvals.routes.js'
import { registerLumiGoalRoutes } from '../../src/routes/lumi-goals.routes.js'

const T0 = new Date('2026-11-28T15:00:00.000Z')
const DAY = 24 * 60 * 60_000

function harness(options: { generate?: GoalGenerateFn | null; canNotify?: boolean } = {}) {
  const store = new MemoryGoalStore()
  const approvals = new MemoryPendingActions()
  const reminders = new Map<string, { title: string; runAt: Date; closed: boolean }>()
  const notices: NotificationInput[] = []
  let now = T0
  let seq = 0
  const service = new LumiGoalService({
    store,
    approvals,
    tasks: {
      createReminder: async (_userId, title, runAt) => {
        const id = `task${++seq}`
        reminders.set(id, { title, runAt, closed: false })
        return id
      },
      closeReminder: async (_userId, taskId) => {
        const r = reminders.get(taskId)
        if (r) r.closed = true
      },
    },
    generate: options.generate === undefined ? async () => '1. Revisar precios\n- Lanzar combo de velas\n* Revisar precios' : options.generate,
    notify: async (input) => {
      notices.push(input)
    },
    canNotify: async () => options.canNotify ?? true,
    timezone: 'America/Bogota',
    now: () => now,
  })
  return {
    store,
    approvals,
    reminders,
    notices,
    service,
    advance: (ms: number) => {
      now = new Date(now.getTime() + ms)
    },
    at: () => now,
  }
}

describe('objetivos: pasos y seguimiento', () => {
  it('crea, añade pasos y pasa solo a logrado cuando todos están hechos, con historial', async () => {
    const h = harness()
    const goal = await h.service.create('u1', { title: 'Subir el ticket medio', dueDate: '2026-12-20' })
    await h.service.addStep('u1', goal.id, { title: 'Crear combos' })
    const withTwo = await h.service.addStep('u1', goal.id, { title: 'Revisar precios' })
    const [a, b] = withTwo.steps
    h.advance(DAY)
    const half = await h.service.updateStep('u1', goal.id, a!.id, { done: true })
    expect(half.status).toBe('active')
    expect(half.lastProgressAt).toEqual(h.at())
    const done = await h.service.updateStep('u1', goal.id, b!.id, { done: true })
    expect(done.status).toBe('achieved')
    expect(done.events.map((e) => e.type)).toEqual(['created', 'step_added', 'step_added', 'step_done', 'step_done', 'status'])
    // Logrado: ya no se cambia.
    await expect(h.service.addStep('u1', goal.id, { title: 'Otro paso' })).rejects.toMatchObject({ code: 'GOAL_NOT_ACTIVE' })
    // De otro usuario: no existe.
    await expect(h.service.get('u2', goal.id)).rejects.toMatchObject({ code: 'GOAL_NOT_FOUND' })
  })

  it('el recordatorio de un paso es una tarea normal y se cierra al completarlo, quitarlo o abandonar', async () => {
    const h = harness()
    const goal = await h.service.create('u1', { title: 'Vaciar inventario viejo' })
    const remindAt = new Date(T0.getTime() + DAY).toISOString()
    await expect(h.service.addStep('u1', goal.id, { title: 'Llamar al proveedor', remindAt: T0.toISOString() })).rejects.toThrow('ya pasó')
    const g1 = await h.service.addStep('u1', goal.id, { title: 'Llamar al proveedor', remindAt })
    const g2 = await h.service.addStep('u1', goal.id, { title: 'Publicar ofertas', remindAt })
    const g3 = await h.service.addStep('u1', goal.id, { title: 'Revisar stock', remindAt })
    const [s1, s2] = [g1.steps[0]!, g2.steps[1]!]
    expect(h.reminders.get(s1.taskId!)).toMatchObject({ title: 'Vaciar inventario viejo: Llamar al proveedor', closed: false })
    await h.service.updateStep('u1', goal.id, s1.id, { done: true })
    expect(h.reminders.get(s1.taskId!)!.closed).toBe(true)
    await h.service.removeStep('u1', goal.id, s2.id)
    expect(h.reminders.get(s2.taskId!)!.closed).toBe(true)
    await h.service.setStatus('u1', goal.id, 'abandoned')
    expect(h.reminders.get(g3.steps[2]!.taskId!)!.closed).toBe(true)
  })

  it('escritura optimista: un rev viejo no sobrescribe; límite de objetivos activos (también al reactivar)', async () => {
    const h = harness()
    const goal = await h.service.create('u1', { title: 'Objetivo uno' })
    expect(await h.store.replace({ ...goal, title: 'nuevo' }, T0)).not.toBeNull()
    expect(await h.store.replace({ ...goal, title: 'viejo' }, T0)).toBeNull()
    await h.service.setStatus('u1', goal.id, 'abandoned')
    for (let i = 0; i < GOAL_ACTIVE_LIMIT; i++) await h.service.create('u1', { title: `Objetivo ${i + 2}` })
    await expect(h.service.create('u1', { title: 'Uno más' })).rejects.toBeInstanceOf(GoalLimitError)
    await expect(h.service.setStatus('u1', goal.id, 'active')).rejects.toMatchObject({ code: 'GOAL_LIMIT' })
  })
})

describe('objetivos: pasos propuestos por la IA (aprobación goal_plan)', () => {
  it('limpia lo que devuelve la IA: sin viñetas, sin repetidos ni los que ya existen', () => {
    expect(parsePlan('1. Revisar precios\n- **Lanzar combo**\nPaso 3: crear cupón.\n* revisar precios\nok', ['Crear cupón'], 6)).toEqual([
      'Revisar precios',
      'Lanzar combo',
    ])
    expect(parsePlan('a\nb\nUno largo\nDos largo\nTres largo', [], 2)).toEqual(['Uno largo', 'Dos largo'])
  })

  it('proponer no añade nada; aprobar añade los pasos de Lumi una sola vez; rechazar no añade', async () => {
    const h = harness()
    const goal = await h.service.create('u1', { title: 'Subir ventas de velas' })
    await h.service.addStep('u1', goal.id, { title: 'Lanzar combo de velas' })
    const action = await h.service.proposePlan('u1', goal.id)
    expect(action).toMatchObject({ kind: 'goal_plan', payload: { goalId: goal.id, step1: 'Revisar precios' } })
    expect(action.payload.step2).toBeUndefined() // el combo ya existía
    expect((await h.service.get('u1', goal.id)).steps).toHaveLength(1)

    expect(await h.service.resolvePlan('u1', action.id, 'approved')).toBe('Listo: añadí 1 paso a «Subir ventas de velas».')
    const after = await h.service.get('u1', goal.id)
    expect(after.steps.map((s) => [s.title, s.origin])).toEqual([
      ['Lanzar combo de velas', 'admin'],
      ['Revisar precios', 'lumi'],
    ])
    expect(await h.service.resolvePlan('u1', action.id, 'approved')).toBeNull()
    const [record] = await h.approvals.list('u1', h.at())
    expect(record).toMatchObject({ status: 'approved', via: 'api', outcome: { status: 'done' }, conversationId: null })

    const other = await h.service.create('u1', { title: 'Otro objetivo' })
    const second = await h.service.proposePlan('u1', other.id)
    expect(await h.service.resolvePlan('u1', second.id, 'rejected')).toBe('De acuerdo, no añadí esos pasos.')
    expect((await h.service.get('u1', other.id)).steps).toEqual([])
  })

  it('sin IA o sin pasos útiles, no hay propuesta', async () => {
    const off = harness({ generate: null })
    const g = await off.service.create('u1', { title: 'Sin IA' })
    await expect(off.service.proposePlan('u1', g.id)).rejects.toMatchObject({ statusCode: 503 })
    const empty = harness({ generate: async () => 'ok\n\n' })
    const g2 = await empty.service.create('u1', { title: 'Respuesta vacía' })
    await expect(empty.service.proposePlan('u1', g2.id)).rejects.toMatchObject({ code: 'GOAL_PLAN_EMPTY' })
    expect(await empty.approvals.list('u1', T0)).toEqual([])
  })
})

describe('objetivos: revisión periódica', () => {
  it('al vencer evalúa una sola vez y avisa por «Iniciativas»; una fecha nueva se evalúa al vencer', async () => {
    const h = harness()
    const goal = await h.service.create('u1', { title: 'Cerrar diciembre', dueDate: '2026-11-29' })
    const withStep = await h.service.addStep('u1', goal.id, { title: 'Conciliar caja' })
    await h.service.addStep('u1', goal.id, { title: 'Pagar proveedores' })
    await h.service.updateStep('u1', goal.id, withStep.steps[0]!.id, { done: true })
    expect((await h.service.runOnce()).evaluated).toBe(0) // aún no vence
    h.advance(2 * DAY) // 30 de noviembre en Bogotá
    expect(await h.service.runOnce()).toMatchObject({ evaluated: 1 })
    expect(await h.service.runOnce()).toMatchObject({ evaluated: 0 })
    const evaluated = await h.service.get('u1', goal.id)
    expect(evaluated.evaluation).toMatchObject({ dueDate: '2026-11-29', done: 1, total: 2, result: 'missed' })
    expect(evaluated.status).toBe('active') // lo decide el administrador
    expect(h.notices).toHaveLength(1)
    expect(h.notices[0]).toMatchObject({ userId: 'u1', message: expect.stringContaining('1 de 2 pasos') })
    expect(categoryOf(h.notices[0]!.data)).toBe('initiatives')
    expect(topicOf(h.notices[0]!.data)).toBe(`goal:${goal.id}:due`)

    await h.service.update('u1', goal.id, { dueDate: '2026-12-05' })
    h.advance(6 * DAY)
    expect(await h.service.runOnce()).toMatchObject({ evaluated: 1 })
    expect((await h.service.get('u1', goal.id)).evaluation!.dueDate).toBe('2026-12-05')
  })

  it('sin avances en una semana avisa una vez por semana con el siguiente paso; sin permiso, sin aviso', async () => {
    const h = harness()
    const goal = await h.service.create('u1', { title: 'Mejorar reseñas' })
    await h.service.addStep('u1', goal.id, { title: 'Escribir a 10 clientes' })
    h.advance(GOAL_STALL_MS - 1000)
    expect((await h.service.runOnce()).nudged).toBe(0)
    h.advance(1000)
    expect((await h.service.runOnce()).nudged).toBe(1)
    expect(h.notices[0]!.message).toContain('«Escribir a 10 clientes»')
    expect(topicOf(h.notices[0]!.data)).toBe(`goal:${goal.id}:stalled`)
    h.advance(DAY)
    expect((await h.service.runOnce()).nudged).toBe(0)
    h.advance(GOAL_STALL_MS)
    expect((await h.service.runOnce()).nudged).toBe(1)

    const quiet = harness({ canNotify: false })
    const g = await quiet.service.create('u1', { title: 'Sin permiso' })
    await quiet.service.addStep('u1', g.id, { title: 'Paso pendiente' })
    quiet.advance(GOAL_STALL_MS)
    expect((await quiet.service.runOnce()).nudged).toBe(1)
    expect(quiet.notices).toEqual([])
  })
})

describe('objetivos en el chat', () => {
  it('«¿cómo van mis objetivos?» responde por reglas con progreso y siguiente paso', async () => {
    expect(isGoalsQuery('¿Cómo van mis objetivos?')).toBe(true)
    expect(isGoalsQuery('mis objetivos')).toBe(true)
    expect(isGoalsQuery('mis objetivos de ventas del año pasado fueron buenos')).toBe(false)
    const h = harness()
    expect(await h.service.handle('u1', 'mis objetivos')).toContain('No tienes objetivos activos')
    const goal = await h.service.create('u1', { title: 'Subir ventas', dueDate: '2026-12-31' })
    await h.service.addStep('u1', goal.id, { title: 'Lanzar combo' })
    const text = await h.service.handle('u1', '¿Cómo van mis objetivos?')
    expect(text).toBe('Tienes 1 objetivo activo:\n• Subir ventas: 0 de 1 pasos, hasta el 2026-12-31. Siguiente: Lanzar combo.')
    expect(await h.service.handle('u1', '¿cuántos pedidos hay?')).toBeNull()
  })
})

// ─── Rutas (Fastify real) ─────────────────────────────────────────────────────

beforeAll(() => {
  loadEnv({
    NODE_ENV: 'test',
    JWT_SECRET: 'test-secret-for-lumi-goals-0123456789abcdefg',
    MONGO_AUTH_URI: 'mongodb://unused',
    MONGO_CATALOG_URI: 'mongodb://unused',
    MONGO_SALES_URI: 'mongodb://unused',
    MONGO_PRODUCTION_URI: 'mongodb://unused',
  })
})

const apps: FastifyInstance[] = []
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()))
})

async function routes(permissions: Record<string, PermissionId[]>) {
  const jwt = new JwtTokenService()
  const h = harness()
  // Las aprobaciones de las rutas usan el reloj real.
  const service = new LumiGoalService({
    store: h.store,
    approvals: h.approvals,
    tasks: { createReminder: async () => 'task1', closeReminder: async () => undefined },
    generate: async () => 'Revisar precios\nLanzar combo',
    notify: async () => undefined,
    canNotify: async () => true,
    timezone: 'America/Bogota',
  })
  const app = Fastify()
  apps.push(app)
  await app.register(cookie)
  app.decorate('config', { env: { COOKIE_ACCESS_NAME: 'lumia_access' } } as never)
  const ctx = {
    repos: {
      sessions: {
        findByIdSafe: async (id: string) => ({
          _id: id,
          userId: id.split(':')[0],
          refreshTokenHash: 'h',
          isActive: true,
          revokedAt: null,
          expiresAt: new Date(Date.now() + 86_400_000),
          lastUsedAt: new Date(),
          permissionsVersion: 1,
        }),
        updateLastUsed: async () => {},
      },
    },
    services: {
      authorization: { resolveEffectivePermissions: async (userId: string) => permissions[userId] ?? [] },
      lumiGoals: service,
      lumiApprovals: h.approvals,
    },
  } as never
  await app.register(
    async (api) => {
      await registerLumiGoalRoutes(api, ctx)
      await registerLumiApprovalRoutes(api, ctx, {
        toolContext: () => {
          throw new Error('no se usa')
        },
        publishPresence: () => undefined,
      })
    },
    { prefix: '/api' },
  )
  await app.ready()
  const auth = (userId: string) => ({
    authorization: `Bearer ${jwt.signAccess({ userId, sessionId: `${userId}:s1`, permHash: 'p', permissionsVersion: 1 })}`,
  })
  return { app, auth }
}

describe('rutas de objetivos (Fastify real)', () => {
  const ADMIN: PermissionId[] = [PERMISSION_REGISTRY.ADMIN_ACCESS, PERMISSION_REGISTRY.LUMI_USE]

  it('exige lumi.use, valida la entrada y cada usuario ve solo los suyos', async () => {
    const r = await routes({ u1: ADMIN, u2: [PERMISSION_REGISTRY.ADMIN_ACCESS], u3: ADMIN })
    expect((await r.app.inject({ method: 'GET', url: '/api/lumi/goals' })).statusCode).toBe(401)
    expect((await r.app.inject({ method: 'GET', url: '/api/lumi/goals', headers: r.auth('u2') })).statusCode).toBe(403)
    const bad = await r.app.inject({ method: 'POST', url: '/api/lumi/goals', headers: r.auth('u1'), payload: { title: 'ok objetivo', dueDate: '2026-02-30' } })
    expect(bad.statusCode).toBe(400)
    const extra = await r.app.inject({ method: 'POST', url: '/api/lumi/goals', headers: r.auth('u1'), payload: { title: 'ok objetivo', userId: 'u3' } })
    expect(extra.statusCode).toBe(400)
    const created = await r.app.inject({ method: 'POST', url: '/api/lumi/goals', headers: r.auth('u1'), payload: { title: 'Subir ventas', dueDate: '2026-12-31' } })
    expect(created.statusCode).toBe(201)
    const id = created.json().id as string
    expect(created.json()).toMatchObject({ status: 'active', progress: { done: 0, total: 0, percent: 0 }, steps: [] })
    expect((await r.app.inject({ method: 'GET', url: `/api/lumi/goals/${id}`, headers: r.auth('u3') })).statusCode).toBe(404)
    expect((await r.app.inject({ method: 'GET', url: '/api/lumi/goals', headers: r.auth('u3') })).json()).toEqual({ items: [] })
  })

  it('pasos y plan: proponer, aprobar por la API de aprobaciones y ver el resultado', async () => {
    const r = await routes({ u1: ADMIN })
    const h = r.auth('u1')
    const id = (await r.app.inject({ method: 'POST', url: '/api/lumi/goals', headers: h, payload: { title: 'Subir ventas' } })).json().id as string
    const step = await r.app.inject({ method: 'POST', url: `/api/lumi/goals/${id}/steps`, headers: h, payload: { title: 'Lanzar combo' } })
    expect(step.statusCode).toBe(201)
    const plan = await r.app.inject({ method: 'POST', url: `/api/lumi/goals/${id}/plan`, headers: h })
    expect(plan.statusCode).toBe(201)
    expect(plan.json().summary).toBe('Añadir 1 paso a «Subir ventas»: 1) Revisar precios')
    const resolved = await r.app.inject({
      method: 'POST',
      url: `/api/lumi/approvals/${plan.json().approvalId}/resolve`,
      headers: h,
      payload: { decision: 'approve', paramsHash: plan.json().paramsHash },
    })
    expect(resolved.json()).toEqual({ status: 'approved', text: 'Listo: añadí 1 paso a «Subir ventas».' })
    const goal = (await r.app.inject({ method: 'GET', url: `/api/lumi/goals/${id}`, headers: h })).json()
    expect(goal.steps.map((s: { title: string }) => s.title)).toEqual(['Lanzar combo', 'Revisar precios'])
    const stepId = goal.steps[0].id as string
    const done = await r.app.inject({ method: 'PATCH', url: `/api/lumi/goals/${id}/steps/${stepId}`, headers: h, payload: { done: true } })
    expect(done.json().progress).toEqual({ done: 1, total: 2, percent: 50 })
    expect(goal.events[0].type).toBe('plan_applied') // lo más reciente primero
    const status = await r.app.inject({ method: 'POST', url: `/api/lumi/goals/${id}/status`, headers: h, payload: { status: 'achieved' } })
    expect(status.json().status).toBe('achieved')
    expect((await r.app.inject({ method: 'DELETE', url: `/api/lumi/goals/${id}/steps/zz`, headers: h })).statusCode).toBe(400)
  })
})
