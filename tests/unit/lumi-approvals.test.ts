import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { loadEnv } from '../../src/config/env.js'
import { PERMISSION_REGISTRY, type PermissionId } from '../../src/common/permissions/registry.js'
import { JwtTokenService } from '../../src/modules/identity/infrastructure/jwt.service.js'
import {
  approvalHash,
  MemoryPendingActions,
  PENDING_ACTION_TTL_MS,
  type PendingActionKind,
} from '../../src/modules/lumi/actions/pending-action.js'
import { AutomationProposals } from '../../src/modules/lumi/automation/services/automation-proposals.js'
import { resolveDesktopApproval } from '../../src/modules/lumi/tools/desktop.tools.js'
import type { LumiDesktopPort, LumiToolContext, LumiToolDeps } from '../../src/modules/lumi/tools/tool.types.js'
import { registerLumiApprovalRoutes } from '../../src/routes/lumi-approvals.routes.js'

const NOW = new Date('2026-11-28T15:00:00.000Z')
const later = (ms: number) => new Date(NOW.getTime() + ms)

beforeAll(() => {
  loadEnv({
    NODE_ENV: 'test',
    JWT_SECRET: 'test-secret-for-lumi-approvals-0123456789abc',
    MONGO_AUTH_URI: 'mongodb://unused',
    MONGO_CATALOG_URI: 'mongodb://unused',
    MONGO_SALES_URI: 'mongodb://unused',
    MONGO_PRODUCTION_URI: 'mongodb://unused',
  })
})

const PLAN = JSON.stringify({
  kind: 'open_page',
  deviceId: 'dev1',
  deviceName: 'PC',
  target: 'example.com',
  url: 'https://example.com/',
})

function put(store: MemoryPendingActions, userId: string, kind: PendingActionKind, payload: Record<string, string>) {
  return store.put({
    userId,
    kind,
    payload,
    summary: kind === 'desktop_action' ? 'abrir https://example.com/' : 'Eliminar «Inventario»',
    createdAt: NOW,
    expiresAt: later(PENDING_ACTION_TTL_MS),
  })
}

// ─── Almacén ──────────────────────────────────────────────────────────────────

describe('aprobaciones: reglas del almacén', () => {
  it('el hash depende del tipo y de los parámetros, no del orden de las claves', () => {
    expect(approvalHash('delete_routine', { a: '1', b: '2' })).toBe(approvalHash('delete_routine', { b: '2', a: '1' }))
    expect(approvalHash('delete_routine', { a: '1' })).not.toBe(approvalHash('desktop_action', { a: '1' }))
    expect(approvalHash('delete_routine', { a: '1' })).not.toBe(approvalHash('delete_routine', { a: '2' }))
  })

  it('un solo uso: la segunda respuesta no encuentra nada y queda registro de quién y cómo', async () => {
    const store = new MemoryPendingActions()
    const saved = await put(store, 'u1', 'delete_routine', { taskId: 't1' })
    expect(saved.paramsHash).toBe(approvalHash('delete_routine', { taskId: 't1' }))
    const first = await store.take('u1', 'delete_routine', NOW)
    expect(first?.id).toBe(saved.id)
    expect(await store.take('u1', 'delete_routine', NOW)).toBeNull()
    const record = await store.get('u1', saved.id, NOW)
    expect(record).toMatchObject({ status: 'approved', resolvedBy: 'u1', via: 'chat', resolvedAt: NOW })
  })

  it('una nueva sustituye a la anterior y el botón de la tarjeta antigua ya no vale', async () => {
    const store = new MemoryPendingActions()
    const old = await put(store, 'u1', 'desktop_action', { plan: PLAN })
    const fresh = await put(store, 'u1', 'desktop_action', { plan: PLAN })
    expect(await store.take('u1', 'desktop_action', NOW, old.id)).toBeNull()
    expect((await store.get('u1', old.id, NOW))?.status).toBe('superseded')
    expect((await store.take('u1', 'desktop_action', NOW, fresh.id))?.id).toBe(fresh.id)
    expect((await store.get('u1', fresh.id, NOW))?.via).toBe('button')
  })

  it('caducada: no se puede aprobar y se muestra como expired', async () => {
    const store = new MemoryPendingActions()
    const saved = await put(store, 'u1', 'delete_routine', { taskId: 't1' })
    const after = later(PENDING_ACTION_TTL_MS + 1)
    expect(await store.take('u1', 'delete_routine', after)).toBeNull()
    expect(await store.hasPending('u1', after)).toBe(false)
    expect((await store.list('u1', after))[0]).toMatchObject({ id: saved.id, status: 'expired' })
    expect(await store.list('u1', after, { pendingOnly: true })).toEqual([])
  })

  it('«no» rechaza las pendientes; otro usuario no ve ni resuelve las ajenas', async () => {
    const store = new MemoryPendingActions()
    const saved = await put(store, 'u1', 'delete_routine', { taskId: 't1' })
    expect(await store.take('u2', 'delete_routine', NOW, saved.id)).toBeNull()
    expect(await store.get('u2', saved.id, NOW)).toBeNull()
    expect(await store.discard('u1', NOW)).toBe(1)
    expect((await store.get('u1', saved.id, NOW))?.status).toBe('rejected')
    expect(await store.discard('u1', NOW)).toBe(0)
  })

  it('el resultado se guarda una sola vez, acotado, y solo en las aprobadas', async () => {
    const store = new MemoryPendingActions()
    const saved = await put(store, 'u1', 'delete_routine', { taskId: 't1' })
    await store.settle(saved.id, { status: 'done', text: 'x' })
    expect((await store.get('u1', saved.id, NOW))?.outcome).toBeNull()
    await store.take('u1', 'delete_routine', NOW)
    await store.settle(saved.id, { status: 'done', text: 'y'.repeat(2000), executionId: 'exec-1' })
    await store.settle(saved.id, { status: 'error', text: 'otra' })
    const outcome = (await store.get('u1', saved.id, NOW))?.outcome
    expect(outcome).toMatchObject({ status: 'done', executionId: 'exec-1' })
    expect(outcome?.text.length).toBe(500)
  })

  it('si los parámetros guardados no coinciden con su hash, no se ejecuta y se rechaza', async () => {
    const store = new MemoryPendingActions()
    const saved = await put(store, 'u1', 'delete_routine', { taskId: 't1' })
    // Simula un registro alterado después de mostrarse.
    const internal = (store as unknown as { items: Array<{ payload: Record<string, string> }> }).items
    internal[0]!.payload.taskId = 't2'
    expect(await store.take('u1', 'delete_routine', NOW)).toBeNull()
    const record = await store.get('u1', saved.id, NOW)
    expect(record?.status).toBe('rejected')
    expect(record?.outcome?.status).toBe('error')
  })
})

// ─── Equipo: resultado e id de ejecución ──────────────────────────────────────

function desktopPort(store: MemoryPendingActions, executed: string[], clock: () => Date = () => NOW): LumiDesktopPort {
  return {
    devices: async () => [
      { id: 'dev1', name: 'PC', online: true, paused: false, operations: ['browser.navigate'] },
    ],
    async execute({ operation, args, onStarted }) {
      executed.push(operation)
      onStarted?.('exec-42')
      return { status: 'completed', result: { url: String(args.url), title: 'Ejemplo' }, error: null }
    },
    isApproved: async () => false,
    approve: async () => undefined,
    async savePending(userId, payload, summary) {
      const saved = await store.put({ userId, kind: 'desktop_action', payload, summary, createdAt: NOW, expiresAt: later(PENDING_ACTION_TTL_MS) })
      return { id: saved.id, expiresAt: saved.expiresAt }
    },
    async takePending(userId, id, options) {
      const action = await store.take(userId, 'desktop_action', clock(), id, options)
      return action ? { id: action.id, payload: action.payload } : null
    },
    settlePending: (id, outcome) => store.settle(id, outcome),
  }
}

function toolContext(desktop: LumiDesktopPort, userId = 'u1'): LumiToolContext {
  return {
    userId,
    permissionKeys: [PERMISSION_REGISTRY.ADMIN_ACCESS, PERMISSION_REGISTRY.LUMI_USE],
    now: NOW,
    timezone: 'America/Bogota',
    deps: { desktop } as unknown as LumiToolDeps,
  }
}

describe('aprobaciones: acción del equipo', () => {
  it('aprobar ejecuta una vez y guarda el resultado con el id de ejecución', async () => {
    const store = new MemoryPendingActions()
    const executed: string[] = []
    const port = desktopPort(store, executed)
    const saved = await put(store, 'u1', 'desktop_action', { plan: PLAN })
    const done = await resolveDesktopApproval(toolContext(port), saved.id, 'approved', false)
    expect(done?.text).toBeTruthy()
    expect(executed).toEqual(['browser.navigate'])
    const record = await store.get('u1', saved.id, NOW)
    expect(record).toMatchObject({ status: 'approved', via: 'api', outcome: { status: 'done', executionId: 'exec-42' } })
    // Segundo intento con el mismo id: nada.
    expect(await resolveDesktopApproval(toolContext(port), saved.id, 'approved', false)).toBeNull()
    expect(executed).toHaveLength(1)
  })

  it('rechazar no ejecuta nada', async () => {
    const store = new MemoryPendingActions()
    const executed: string[] = []
    const saved = await put(store, 'u1', 'desktop_action', { plan: PLAN })
    const done = await resolveDesktopApproval(toolContext(desktopPort(store, executed)), saved.id, 'rejected', false)
    expect(done?.text).toBe('De acuerdo, no hice nada en «PC».')
    expect(executed).toEqual([])
    expect((await store.get('u1', saved.id, NOW))?.status).toBe('rejected')
  })
})

// ─── Rutas ────────────────────────────────────────────────────────────────────

const apps: FastifyInstance[] = []
afterEach(async () => {
  while (apps.length) await apps.pop()!.close()
})

async function routes(permissions: Record<string, PermissionId[]>) {
  const jwt = new JwtTokenService()
  const store = new MemoryPendingActions()
  const executed: string[] = []
  const port = desktopPort(store, executed, () => new Date())
  const presence: string[] = []
  const created: string[] = []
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
      lumiApprovals: store,
      lumiProposals: new AutomationProposals({
        approvals: store,
        candidates: async () => ['u1'],
        hasReviewRoutine: async () => created.length > 0,
        createReviewRoutine: async (userId, time) => {
          created.push(`${userId}@${time}`)
        },
        notify: async () => undefined,
      }),
      lumiCommands: {
        // Igual que AutomationCommands.resolveApproval, sin el gestor de tareas.
        async resolveApproval(userId: string, id: string, decision: 'approved' | 'rejected') {
          const action = await store.take(userId, 'delete_routine', new Date(), id, { decision, via: 'api' })
          if (!action) return null
          if (decision === 'rejected') return 'De acuerdo, no eliminé nada.'
          await store.settle(action.id, { status: 'done', text: 'Eliminé «Inventario».' })
          return 'Eliminé «Inventario».'
        },
      },
    },
  } as never
  await app.register(
    async (api) =>
      registerLumiApprovalRoutes(api, ctx, {
        toolContext: (request) => toolContext(port, (request as unknown as { auth: { userId: string } }).auth.userId),
        publishPresence: (_request, state) => presence.push(state),
      }),
    { prefix: '/api' },
  )
  await app.ready()
  const auth = (userId: string) => ({
    authorization: `Bearer ${jwt.signAccess({ userId, sessionId: `${userId}:s1`, permHash: 'p', permissionsVersion: 1 })}`,
  })
  // Las pendientes se crean «ahora» para que no caduquen durante la prueba.
  const pending = (userId: string, kind: PendingActionKind, payload: Record<string, string>) =>
    store.put({
      userId,
      kind,
      payload,
      summary: 'Eliminar «Inventario»',
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + PENDING_ACTION_TTL_MS),
    })
  return { app, auth, store, executed, presence, pending, created, ctx }
}

describe('rutas de aprobaciones (Fastify real)', () => {
  const ADMIN: PermissionId[] = [PERMISSION_REGISTRY.ADMIN_ACCESS, PERMISSION_REGISTRY.LUMI_USE]

  it('sin sesión 401, sin lumi.use 403', async () => {
    const h = await routes({ u2: [PERMISSION_REGISTRY.ADMIN_ACCESS] })
    expect((await h.app.inject({ method: 'GET', url: '/api/lumi/approvals' })).statusCode).toBe(401)
    expect((await h.app.inject({ method: 'GET', url: '/api/lumi/approvals', headers: h.auth('u2') })).statusCode).toBe(403)
  })

  it('cada usuario lista solo las suyas, sin los parámetros internos', async () => {
    const h = await routes({ u1: ADMIN, u3: ADMIN })
    const mine = await h.pending('u1', 'delete_routine', { taskId: 't1' })
    await h.pending('u3', 'delete_routine', { taskId: 't9' })
    const res = await h.app.inject({ method: 'GET', url: '/api/lumi/approvals', headers: h.auth('u1') })
    expect(res.statusCode).toBe(200)
    const items = res.json().items as Array<Record<string, unknown>>
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ id: mine.id, kind: 'delete_routine', status: 'pending', paramsHash: mine.paramsHash })
    expect(items[0]).not.toHaveProperty('payload')
    const bad = await h.app.inject({ method: 'GET', url: '/api/lumi/approvals?status=x', headers: h.auth('u1') })
    expect(bad.statusCode).toBe(400)
  })

  it('aprobar una vez; la segunda vez 409; la de otro usuario 404', async () => {
    const h = await routes({ u1: ADMIN, u3: ADMIN })
    const saved = await h.pending('u1', 'delete_routine', { taskId: 't1' })
    const url = `/api/lumi/approvals/${saved.id}/resolve`
    const other = await h.app.inject({ method: 'POST', url, headers: h.auth('u3'), payload: { decision: 'approve' } })
    expect(other.statusCode).toBe(404)
    const ok = await h.app.inject({
      method: 'POST',
      url,
      headers: h.auth('u1'),
      payload: { decision: 'approve', paramsHash: saved.paramsHash },
    })
    expect(ok.statusCode).toBe(200)
    expect(ok.json()).toEqual({ status: 'approved', text: 'Eliminé «Inventario».' })
    expect(h.presence).toEqual(['idle'])
    const again = await h.app.inject({ method: 'POST', url, headers: h.auth('u1'), payload: { decision: 'approve' } })
    expect(again.statusCode).toBe(409)
    const history = await h.app.inject({ method: 'GET', url: '/api/lumi/approvals?status=all', headers: h.auth('u1') })
    expect(history.json().items[0]).toMatchObject({ status: 'approved', via: 'api', outcome: { status: 'done' } })
  })

  it('un hash distinto del mostrado no resuelve nada; un cuerpo con campos de más es 400', async () => {
    const h = await routes({ u1: ADMIN })
    const saved = await h.pending('u1', 'delete_routine', { taskId: 't1' })
    const url = `/api/lumi/approvals/${saved.id}/resolve`
    const changed = await h.app.inject({
      method: 'POST',
      url,
      headers: h.auth('u1'),
      payload: { decision: 'approve', paramsHash: 'a'.repeat(64) },
    })
    expect(changed.statusCode).toBe(409)
    expect((await h.store.get('u1', saved.id, new Date()))?.status).toBe('pending')
    const extra = await h.app.inject({ method: 'POST', url, headers: h.auth('u1'), payload: { decision: 'approve', userId: 'x' } })
    expect(extra.statusCode).toBe(400)
    const badId = await h.app.inject({ method: 'POST', url: '/api/lumi/approvals/nope/resolve', headers: h.auth('u1'), payload: { decision: 'approve' } })
    expect(badId.statusCode).toBe(400)
  })

  it('una propuesta de Lumi se aprueba por la API y crea la rutina una vez', async () => {
    const h = await routes({ u1: ADMIN })
    const proposals = (h.ctx as unknown as { services: { lumiProposals: AutomationProposals } }).services.lumiProposals
    await proposals.runOnce()
    const list = await h.app.inject({ method: 'GET', url: '/api/lumi/approvals', headers: h.auth('u1') })
    const item = list.json().items[0] as { id: string; kind: string; paramsHash: string; conversationId: unknown }
    expect(item).toMatchObject({ kind: 'create_automation', conversationId: null })
    const res = await h.app.inject({
      method: 'POST',
      url: `/api/lumi/approvals/${item.id}/resolve`,
      headers: h.auth('u1'),
      payload: { decision: 'approve', paramsHash: item.paramsHash },
    })
    expect(res.statusCode).toBe(200)
    expect(res.json().status).toBe('approved')
    expect(h.created).toEqual(['u1@08:00'])
  })

  it('rechazar una acción del equipo no ejecuta nada', async () => {
    const h = await routes({ u1: ADMIN })
    const saved = await h.pending('u1', 'desktop_action', { plan: PLAN })
    const res = await h.app.inject({
      method: 'POST',
      url: `/api/lumi/approvals/${saved.id}/resolve`,
      headers: h.auth('u1'),
      payload: { decision: 'reject' },
    })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ status: 'rejected', text: 'De acuerdo, no hice nada en «PC».' })
    expect(h.executed).toEqual([])
  })
})
