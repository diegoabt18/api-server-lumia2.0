import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { PERMISSION_REGISTRY, type PermissionId } from '../../src/common/permissions/registry.js'
import { loadEnv } from '../../src/config/env.js'
import { JwtTokenService } from '../../src/modules/identity/infrastructure/jwt.service.js'
import { MemoryPendingActions } from '../../src/modules/lumi/actions/pending-action.js'
import {
  ACTIVITY_ERROR_WINDOW_MS,
  buildLumiActivity,
  type ActivitySources,
} from '../../src/modules/lumi/activity/activity.js'
import type { LumiExecution, LumiTask } from '../../src/modules/lumi/automation/domain/automation.types.js'
import type { DesktopDeviceView } from '../../src/modules/lumi/desktop-agent/domain/device.js'
import type { DesktopExecution } from '../../src/modules/lumi/desktop-agent/infrastructure/desktop-execution.repository.js'
import type { LumiGoal } from '../../src/modules/lumi/goals/goal.js'
import type { ComponentHealth } from '../../src/modules/lumi/health/health-monitor.js'
import type { LumiInitiative } from '../../src/modules/lumi/initiatives/domain/initiative.types.js'
import { registerLumiActivityRoutes } from '../../src/routes/lumi-activity.routes.js'

const NOW = new Date('2026-11-28T15:00:00.000Z')
const HOUR = 60 * 60_000
const DAY = 24 * HOUR
const ago = (ms: number) => new Date(NOW.getTime() - ms)
const TZ = 'America/Bogota'

function task(id: string, patch: Partial<LumiTask> = {}): LumiTask {
  return {
    id,
    userId: 'u1',
    title: `Tarea ${id}`,
    description: null,
    kind: 'reminder',
    status: 'active',
    schedule: { type: 'once', runAt: NOW } as never,
    nextRunAt: new Date(NOW.getTime() + HOUR),
    lastRunAt: null,
    parentTaskId: null,
    createdAt: ago(DAY),
    updatedAt: ago(DAY),
    ...patch,
  }
}

function execution(id: string, patch: Partial<LumiExecution>): LumiExecution {
  return {
    id,
    occurrenceKey: id,
    taskId: 't1',
    userId: 'u1',
    scheduledFor: ago(HOUR),
    status: 'succeeded',
    attempts: 1,
    nextAttemptAt: ago(HOUR),
    lockedAt: null,
    startedAt: ago(HOUR),
    finishedAt: ago(HOUR),
    error: null,
    result: null,
    createdAt: ago(HOUR),
    ...patch,
  }
}

function goal(id: string, patch: Partial<LumiGoal> = {}): LumiGoal {
  return {
    id,
    userId: 'u1',
    title: `Objetivo ${id}`,
    description: null,
    dueDate: null,
    status: 'active',
    steps: [],
    events: [],
    evaluation: null,
    lastProgressAt: ago(HOUR),
    lastNudgeAt: null,
    rev: 1,
    createdAt: ago(DAY),
    updatedAt: ago(HOUR),
    ...patch,
  } as LumiGoal
}

function health(patch: Partial<Record<ComponentHealth['component'], ComponentHealth['status']>> = {}): ComponentHealth[] {
  return (['redis', 'assistant', 'ollama'] as const).map((component) => ({
    component,
    status: patch[component] ?? 'ok',
    since: ago(2 * HOUR),
    lastCheckedAt: ago(60_000),
    consecutiveFailures: 0,
  }))
}

function device(id: string, patch: Partial<DesktopDeviceView> = {}): DesktopDeviceView {
  return {
    id,
    name: `PC ${id}`,
    os: 'windows',
    osVersion: '11',
    arch: 'x64',
    agentVersion: '1.0.0',
    status: 'active',
    execution: 'active',
    online: true,
    capabilities: [],
    registeredAt: ago(DAY).toISOString(),
    revokedAt: null,
    lastSeenAt: ago(60_000).toISOString(),
    ...patch,
  } as DesktopDeviceView
}

function desktopExecution(id: string, patch: Partial<DesktopExecution>): DesktopExecution {
  return {
    id,
    deviceId: 'd1',
    userId: 'u1',
    authorizationId: id,
    operation: 'browser.open',
    argsSummary: {},
    status: 'completed',
    timeoutMs: 30_000,
    grantExpiresAt: NOW,
    createdAt: ago(HOUR),
    updatedAt: ago(HOUR),
    finishedAt: ago(HOUR),
    durationMs: 100,
    verification: null,
    error: null,
    cancelRequested: false,
    ...patch,
  }
}

function sources(patch: Partial<ActivitySources> = {}): ActivitySources {
  return {
    health: () => health(),
    approvals: async () => [],
    tasks: async () => [],
    executions: async () => [],
    goals: async () => [],
    initiatives: async () => [],
    phones: async () => [],
    desktop: null,
    ...patch,
  }
}

const input = { userId: 'u1', now: NOW, timezone: TZ }

describe('buildLumiActivity', () => {
  it('resume tareas, aprobaciones pendientes, objetivos e iniciativas abiertas', async () => {
    const approvals = new MemoryPendingActions()
    const put = (taskId: string, summary: string) =>
      approvals.put({ userId: 'u1', kind: 'delete_routine', payload: { taskId }, summary, createdAt: NOW, expiresAt: new Date(NOW.getTime() + HOUR) })
    // La segunda sustituye a la primera (una pendiente por tipo): solo cuenta una.
    await put('t2', 'Eliminar otra')
    await put('t1', 'Eliminar la rutina «Caja»')

    const activity = await buildLumiActivity(
      sources({
        approvals: (userId, now) => approvals.list(userId, now, { pendingOnly: true }),
        tasks: async () => [
          task('t1', { nextRunAt: new Date(NOW.getTime() + 3 * HOUR) }),
          task('t2', { nextRunAt: new Date(NOW.getTime() + HOUR) }),
          task('t3', { status: 'paused', nextRunAt: null }),
          task('t4', { status: 'completed', nextRunAt: null }),
        ],
        goals: async () => [
          goal('g1', { dueDate: '2026-12-31' }),
          goal('g2', { dueDate: '2026-11-27', steps: [{ id: 'aaaaaaaa', title: 'Paso uno', done: false } as never] }),
          goal('g3', { lastProgressAt: ago(8 * DAY) }),
        ],
        initiatives: async () => [
          { id: 'i1', kind: 'low_stock', title: 'Stock bajo', priority: 3, state: 'nueva', lastSeenAt: NOW } as unknown as LumiInitiative,
          { id: 'i2', kind: 'low_stock', title: 'Resuelta', priority: 1, state: 'resuelta', lastSeenAt: NOW } as unknown as LumiInitiative,
        ],
      }),
      input,
    )

    expect(activity.unavailable).toEqual([])
    expect(activity.approvals?.pending).toBe(1)
    expect(activity.approvals?.items[0]).toMatchObject({ kind: 'delete_routine', summary: 'Eliminar la rutina «Caja»' })
    expect(activity.approvals?.items[0]).not.toHaveProperty('payload')
    expect(activity.tasks).toMatchObject({ active: 2, paused: 1 })
    expect(activity.tasks?.upcoming.map((t) => t.id)).toEqual(['t2', 't1'])
    expect(activity.tasks?.pausedItems.map((t) => t.id)).toEqual(['t3'])
    expect(activity.goals).toMatchObject({ active: 3, overdue: 1, stalled: 1 })
    // Primero el vencido, luego el estancado.
    expect(activity.goals?.items.map((g) => g.id)).toEqual(['g2', 'g3', 'g1'])
    expect(activity.goals?.items[0]).toMatchObject({ overdue: true, nextStep: 'Paso uno' })
    expect(activity.initiatives?.open).toBe(1)
    expect(activity.initiatives?.items.map((i) => i.id)).toEqual(['i1'])
    expect(activity.desktop).toBeNull()
  })

  it('reúne errores recientes de tareas, del equipo y de la salud, del más reciente al más antiguo', async () => {
    const activity = await buildLumiActivity(
      sources({
        health: () => health({ ollama: 'down' }),
        tasks: async () => [task('t1', { title: 'Cierre de caja' })],
        executions: async () => [
          execution('e1', { status: 'failed', error: 'timeout', finishedAt: ago(30 * 60_000) }),
          execution('e2', { status: 'dead', error: 'boom', finishedAt: ago(3 * HOUR) }),
          execution('e3', { status: 'succeeded' }),
          execution('e4', { status: 'dead', finishedAt: ago(ACTIVITY_ERROR_WINDOW_MS + HOUR) }),
          execution('e5', { status: 'dead', taskId: 'gone', finishedAt: ago(4 * HOUR) }),
        ],
        desktop: {
          devices: async () => [device('d1'), device('d2', { status: 'revoked', online: false })],
          executions: async (deviceId) =>
            deviceId === 'd1'
              ? [
                  desktopExecution('x1', { status: 'failed', error: { code: 'E', message: 'No abrió', retryable: false }, finishedAt: ago(HOUR) }),
                  desktopExecution('x2', { status: 'timed_out', finishedAt: ago(5 * HOUR) }),
                  desktopExecution('x3', { status: 'completed' }),
                ]
              : [desktopExecution('x9', { deviceId, status: 'failed' })],
        },
      }),
      input,
    )

    expect(activity.errors.map((e) => e.key)).toEqual([
      'automation:e1',
      'desktop:x1',
      'health:ollama',
      'automation:e2',
      'automation:e5',
      'desktop:x2',
    ])
    expect(activity.errors[0]).toMatchObject({ title: 'Cierre de caja', message: 'timeout', severity: 'retrying', taskId: 't1' })
    expect(activity.errors.find((e) => e.key === 'automation:e5')?.title).toBe('Tarea eliminada')
    expect(activity.errors.find((e) => e.key === 'desktop:x1')).toMatchObject({ title: 'browser.open en PC d1', message: 'No abrió', deviceId: 'd1' })
    expect(activity.errors.find((e) => e.key === 'health:ollama')?.title).toBe('Ollama no responde')
    // El equipo revocado no se lista ni se revisa.
    expect(activity.desktop?.map((d) => d.id)).toEqual(['d1'])
  })

  it('si una fuente falla, solo esa sección queda no disponible', async () => {
    const logged: string[] = []
    const activity = await buildLumiActivity(
      sources({
        tasks: async () => {
          throw new Error('mongo caído')
        },
        executions: async () => {
          throw new Error('mongo caído')
        },
        goals: async () => [goal('g1')],
      }),
      input,
      (section) => logged.push(section),
    )
    expect(activity.unavailable.sort()).toEqual(['errors', 'tasks'])
    expect(logged.sort()).toEqual(['errors', 'tasks'])
    expect(activity.tasks).toBeNull()
    expect(activity.errors).toEqual([])
    expect(activity.goals?.active).toBe(1)
    expect(activity.health).toHaveLength(3)
  })
})

// ─── Ruta (Fastify real) ──────────────────────────────────────────────────────

beforeAll(() => {
  loadEnv({
    NODE_ENV: 'test',
    JWT_SECRET: 'test-secret-for-lumi-activity-0123456789abcd',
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
  const seen: Record<string, string[]> = { tasks: [], initiatives: [], desktop: [] }
  const app = Fastify()
  apps.push(app)
  await app.register(cookie)
  app.decorate('config', { env: { COOKIE_ACCESS_NAME: 'lumia_access' } } as never)
  const session = (id: string) => ({
    _id: id,
    userId: id.split(':')[0],
    refreshTokenHash: 'h',
    isActive: true,
    revokedAt: null,
    expiresAt: new Date(Date.now() + 86_400_000),
    lastUsedAt: new Date(),
    permissionsVersion: 1,
  })
  const ctx = {
    lumiHealth: { snapshot: () => health() },
    repos: {
      sessions: { findByIdSafe: async (id: string) => (id.startsWith('dead') ? null : session(id)), updateLastUsed: async () => {} },
      pushDevices: {
        listForUser: async (userId: string) => [
          { id: 'p1', platform: 'android', deviceLabel: 'OPPO', appVersion: '1.0', active: true, current: false, sessionId: `${userId}:s1`, createdAt: '', lastSeenAt: '2026-11-28T10:00:00.000Z' },
          { id: 'p2', platform: 'android', deviceLabel: 'Viejo', appVersion: '0.9', active: true, current: false, sessionId: 'dead:s', createdAt: '', lastSeenAt: '2026-11-01T10:00:00.000Z' },
        ],
      },
    },
    services: {
      authorization: { resolveEffectivePermissions: async (userId: string) => permissions[userId] ?? [] },
      lumiApprovals: new MemoryPendingActions(),
      lumiTasks: {
        list: async (userId: string) => {
          seen.tasks!.push(userId)
          return [task('t1', { userId })]
        },
        listExecutions: async () => [],
      },
      lumiGoals: { list: async () => [] },
      lumiInitiatives: {
        list: async (_userId: string, keys: PermissionId[]) => {
          seen.initiatives!.push(keys.join(','))
          return []
        },
      },
      desktopAgent: {
        devices: {
          listByOwner: async (userId: string) => {
            seen.desktop!.push(userId)
            return []
          },
        },
        gateway: { isOnline: () => false },
        executions: { listByDevice: async () => [] },
      },
    },
  } as never
  await app.register(async (api) => registerLumiActivityRoutes(api, ctx), { prefix: '/api' })
  await app.ready()
  const auth = (userId: string) => ({
    authorization: `Bearer ${jwt.signAccess({ userId, sessionId: `${userId}:s1`, permHash: 'p', permissionsVersion: 1 })}`,
  })
  return { app, auth, seen }
}

describe('GET /api/lumi/activity (Fastify real)', () => {
  const LUMI: PermissionId[] = [PERMISSION_REGISTRY.ADMIN_ACCESS, PERMISSION_REGISTRY.LUMI_USE]

  it('exige lumi.use y devuelve solo lo del usuario que llama', async () => {
    const r = await routes({ u1: LUMI, u2: [PERMISSION_REGISTRY.ADMIN_ACCESS] })
    expect((await r.app.inject({ method: 'GET', url: '/api/lumi/activity' })).statusCode).toBe(401)
    expect((await r.app.inject({ method: 'GET', url: '/api/lumi/activity', headers: r.auth('u2') })).statusCode).toBe(403)
    const res = await r.app.inject({ method: 'GET', url: '/api/lumi/activity', headers: r.auth('u1') })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(r.seen.tasks).toEqual(['u1'])
    expect(body.tasks.active).toBe(1)
    expect(body.health).toHaveLength(3)
    // El teléfono con la sesión cerrada no recibe avisos; no se expone el id de sesión.
    expect(body.phones.map((p: { id: string; receivesPush: boolean }) => [p.id, p.receivesPush])).toEqual([['p1', true], ['p2', false]])
    expect(body.phones[0]).not.toHaveProperty('sessionId')
    // Sin desktop.devices.read no se consultan ni se devuelven los equipos.
    expect(body.desktop).toBeNull()
    expect(r.seen.desktop).toEqual([])
    // Las iniciativas se filtran con los permisos de quien llama.
    expect(r.seen.initiatives).toEqual([LUMI.join(',')])
  })

  it('con desktop.devices.read incluye los equipos', async () => {
    const r = await routes({ u1: [...LUMI, PERMISSION_REGISTRY.DESKTOP_DEVICES_READ] })
    const body = (await r.app.inject({ method: 'GET', url: '/api/lumi/activity', headers: r.auth('u1') })).json()
    expect(body.desktop).toEqual([])
    expect(r.seen.desktop).toEqual(['u1'])
  })
})
