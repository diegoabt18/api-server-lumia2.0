import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { loadEnv } from '../../src/config/env.js'
import { PERMISSION_REGISTRY, type PermissionId } from '../../src/common/permissions/registry.js'
import { JwtTokenService } from '../../src/modules/identity/infrastructure/jwt.service.js'
import { categoryOf, topicOf } from '../../src/modules/lumi/events/lumi-notifier.js'
import {
  healthNotice,
  LumiHealthMonitor,
  type HealthProbeResult,
  type HealthTransition,
} from '../../src/modules/lumi/health/health-monitor.js'
import { LumiAssistantClient } from '../../src/modules/lumi/infrastructure/lumi-assistant.client.js'
import { LUMI_TOOLS } from '../../src/modules/lumi/tools/catalog.js'
import { policyViolation } from '../../src/modules/lumi/tools/tool.types.js'
import { registerLumiNotificationRoutes } from '../../src/routes/lumi-notifications.routes.js'

const T0 = new Date('2026-11-28T15:00:00.000Z')
const INTERVAL = 60_000

beforeAll(() => {
  loadEnv({
    NODE_ENV: 'test',
    JWT_SECRET: 'test-secret-for-lumi-health-0123456789abcdef',
    MONGO_AUTH_URI: 'mongodb://unused',
    MONGO_CATALOG_URI: 'mongodb://unused',
    MONGO_SALES_URI: 'mongodb://unused',
    MONGO_PRODUCTION_URI: 'mongodb://unused',
  })
})

/** Monitor con una secuencia de resultados y un reloj que avanza un intervalo por ronda. */
function monitor(rounds: Array<Partial<HealthProbeResult> | 'throw'>) {
  const transitions: HealthTransition[] = []
  let i = 0
  let now = T0
  const m = new LumiHealthMonitor(
    async () => {
      const r = rounds[i++]
      if (r === 'throw') throw new Error('probe')
      return { redis: null, assistant: null, ollama: null, ...r }
    },
    async (t) => {
      transitions.push(t)
    },
    { intervalMs: INTERVAL, failuresToAlert: 2 },
    () => now,
  )
  const run = async () => {
    for (let k = 0; k < rounds.length; k++) {
      await m.tick()
      now = new Date(now.getTime() + INTERVAL)
    }
  }
  return { m, transitions, run }
}

describe('monitor de salud', () => {
  it('avisa una vez tras dos fallos seguidos, con el inicio en el primer fallo, y una vez al volver', async () => {
    const h = monitor([{ redis: true }, { redis: false }, { redis: false }, { redis: false }, { redis: true }, { redis: true }])
    await h.run()
    expect(h.transitions.map((t) => t.status)).toEqual(['down', 'recovered'])
    const [down, up] = h.transitions
    expect(down!.downSince).toEqual(new Date(T0.getTime() + INTERVAL))
    expect(up!.downSince).toEqual(down!.downSince)
    expect(up!.at).toEqual(new Date(T0.getTime() + 4 * INTERVAL))
    expect(h.m.snapshot().find((c) => c.component === 'redis')).toMatchObject({ status: 'ok', consecutiveFailures: 0 })
  })

  it('un fallo suelto no avisa; arrancar sano no avisa', async () => {
    const h = monitor([{ assistant: true }, { assistant: false }, { assistant: true }])
    await h.run()
    expect(h.transitions).toEqual([])
  })

  it('sin dato (null) se conserva el estado; caído desde el arranque también avisa', async () => {
    const h = monitor([{ ollama: false }, { ollama: null }, { ollama: false }, { ollama: null }])
    await h.run()
    expect(h.transitions.map((t) => [t.component, t.status])).toEqual([['ollama', 'down']])
    expect(h.m.snapshot().find((c) => c.component === 'ollama')?.status).toBe('down')
    expect(h.m.snapshot().find((c) => c.component === 'redis')?.status).toBe('unknown')
  })

  it('cada componente va por su lado', async () => {
    const h = monitor([
      { redis: true, assistant: false, ollama: true },
      { redis: false, assistant: false, ollama: true },
      { redis: false, assistant: true, ollama: true },
    ])
    await h.run()
    expect(h.transitions.map((t) => `${t.component}:${t.status}`)).toEqual(['assistant:down', 'redis:down', 'assistant:recovered'])
  })

  it('una comprobación que lanza no cambia nada; un aviso que falla no rompe el monitor', async () => {
    const h = monitor(['throw', { redis: false }, { redis: false }])
    await h.run()
    expect(h.transitions).toHaveLength(1)
    const failing = new LumiHealthMonitor(
      async () => ({ redis: false, assistant: null, ollama: null }),
      async () => {
        throw new Error('push')
      },
      { intervalMs: INTERVAL, failuresToAlert: 1 },
      () => T0,
    )
    await expect(failing.tick()).resolves.toHaveLength(1)
  })
})

describe('aviso de salud', () => {
  const down: HealthTransition = { component: 'redis', status: 'down', downSince: T0, at: new Date(T0.getTime() + INTERVAL) }

  it('texto en hora de la tienda, id por caída y tema/categoría propios', () => {
    const n = healthNotice(down, 'America/Bogota')
    expect(n.title).toBe('Redis no responde')
    expect(n.message).toContain('desde las 10:00')
    expect(n.data).toEqual({ healthComponent: 'redis', healthStatus: 'down', executionId: `health:redis:${T0.toISOString()}:down` })
    expect(topicOf(n.data)).toBe('health:redis:down')
    expect(categoryOf(n.data)).toBe('initiatives')
    const up = healthNotice({ ...down, status: 'recovered', at: new Date(T0.getTime() + 7 * INTERVAL) }, 'America/Bogota')
    expect(up.message).toContain('estuvo caído 7 minutos')
    expect(up.data.executionId).toBe(`health:redis:${T0.toISOString()}:recovered`)
  })
})

describe('IA Assistant: dependencias', () => {
  const client = (fetchImpl: typeof fetch) =>
    new LumiAssistantClient({ baseUrl: 'http://assistant', apiKey: 'k', timeoutMs: 1000, fetchImpl })
  const json = (status: number, body: unknown) =>
    (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch

  it('lee Ollama de /health/dependencies con la clave', async () => {
    let url = ''
    let key: string | null = null
    const c = client((async (input: string, init?: RequestInit) => {
      url = input
      key = new Headers(init?.headers).get('X-API-Key')
      return new Response(JSON.stringify({ status: 'ok', services: [{ name: 'ollama', status: 'ok' }] }), { status: 200 })
    }) as unknown as typeof fetch)
    expect(await c.dependencies()).toEqual({ ollama: true })
    expect(url).toBe('http://assistant/api/v1/health/dependencies')
    expect(key).toBe('k')
  })

  it('Ollama caído, respuesta rara, error HTTP o sin red', async () => {
    expect(await client(json(200, { status: 'degraded', services: [{ name: 'ollama', status: 'error' }] })).dependencies()).toEqual({ ollama: false })
    expect(await client(json(200, { status: 'ok', services: [] })).dependencies()).toEqual({ ollama: null })
    expect(await client(json(200, { nope: true })).dependencies()).toBeNull()
    expect(await client(json(401, {})).dependencies()).toBeNull()
    const offline = (async () => {
      throw new TypeError('fetch failed')
    }) as unknown as typeof fetch
    expect(await client(offline).dependencies()).toBeNull()
  })
})

describe('política A/B/C del catálogo', () => {
  it('cada herramienta la declara y es coherente con lo que hace', () => {
    for (const tool of LUMI_TOOLS) {
      expect(['A', 'B', 'C'], tool.name).toContain(tool.policy)
      expect(policyViolation(tool), tool.name).toBeNull()
    }
  })

  it('las acciones en el equipo son sensibles; la música de Lumia, rutina; las lecturas, consulta', () => {
    const policy = (name: string) => LUMI_TOOLS.find((t) => t.name === name)?.policy
    for (const name of ['device.open_page', 'device.play_music', 'device.click_page', 'device.type_page', 'device.click_app', 'device.type_app']) {
      expect(policy(name), name).toBe('C')
    }
    expect(policy('device.music_control')).toBe('B')
    expect(policy('orders.lookup')).toBe('A')
    expect(policy('device.read_page')).toBe('A')
  })

  it('detecta declaraciones incoherentes', () => {
    expect(policyViolation({ name: 'device.open_page', policy: 'A', external: { effect: 'control' } })).not.toBeNull()
    expect(policyViolation({ name: 'orders.lookup', policy: 'C' })).not.toBeNull()
  })
})

// ─── Ruta ─────────────────────────────────────────────────────────────────────

const apps: FastifyInstance[] = []
afterEach(async () => {
  while (apps.length) await apps.pop()!.close()
})

describe('GET /api/lumi/health (Fastify real)', () => {
  it('401 sin sesión, 403 sin lumi.use y el estado del monitor con lumi.use', async () => {
    const permissions: Record<string, PermissionId[]> = {
      u1: [PERMISSION_REGISTRY.ADMIN_ACCESS, PERMISSION_REGISTRY.LUMI_USE],
      u2: [PERMISSION_REGISTRY.ADMIN_ACCESS],
    }
    const h = monitor([{ redis: true, assistant: false }, { redis: true, assistant: false }])
    await h.run()
    const jwt = new JwtTokenService()
    const app = Fastify()
    apps.push(app)
    await app.register(cookie)
    app.decorate('config', { env: { COOKIE_ACCESS_NAME: 'lumia_access' } } as never)
    const ctx = {
      lumiHealth: h.m,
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
        notificationPreferences: { get: async () => null, set: async () => null },
      },
    } as never
    await app.register(async (api) => registerLumiNotificationRoutes(api, ctx), { prefix: '/api' })
    await app.ready()
    const auth = (userId: string) => ({
      authorization: `Bearer ${jwt.signAccess({ userId, sessionId: `${userId}:s1`, permHash: 'p', permissionsVersion: 1 })}`,
    })
    expect((await app.inject({ method: 'GET', url: '/api/lumi/health' })).statusCode).toBe(401)
    expect((await app.inject({ method: 'GET', url: '/api/lumi/health', headers: auth('u2') })).statusCode).toBe(403)
    const res = await app.inject({ method: 'GET', url: '/api/lumi/health', headers: auth('u1') })
    expect(res.statusCode).toBe(200)
    expect(res.json().components).toEqual([
      { component: 'redis', status: 'ok', since: T0.toISOString(), lastCheckedAt: new Date(T0.getTime() + INTERVAL).toISOString() },
      { component: 'assistant', status: 'down', since: T0.toISOString(), lastCheckedAt: new Date(T0.getTime() + INTERVAL).toISOString() },
      { component: 'ollama', status: 'unknown', since: null, lastCheckedAt: null },
    ])
  })
})
