import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { loadEnv } from '../../src/config/env.js'
import { PERMISSION_REGISTRY, type PermissionId } from '../../src/common/permissions/registry.js'
import { JwtTokenService } from '../../src/modules/identity/infrastructure/jwt.service.js'
import { MemoryEventDedup } from '../../src/modules/lumi/events/event-dedup.js'
import {
  categoryOf,
  LumiNotifier,
  NOTIFICATION_DEDUP_WINDOW_MS,
  topicOf,
  type NotificationInput,
} from '../../src/modules/lumi/events/lumi-notifier.js'
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  isQuietTime,
  MemoryNotificationPreferences,
  notificationPreferencesSchema,
  type NotificationPreferences,
} from '../../src/modules/lumi/events/notification-preferences.js'
import { pushAudience, LUMI_PUSH_PERMISSIONS } from '../../src/modules/notifications/services/push.service.js'
import { registerLumiNotificationRoutes } from '../../src/routes/lumi-notifications.routes.js'

const TZ = 'America/Bogota'
/** 2026-11-27 12:00 en Bogotá (UTC-5). */
const NOON = new Date('2026-11-27T17:00:00.000Z')
const at = (hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number)
  return new Date(Date.UTC(2026, 10, 27, h! + 5, m!))
}

beforeAll(() => {
  loadEnv({
    NODE_ENV: 'test',
    JWT_SECRET: 'test-secret-for-lumi-notifications-0123456789',
    MONGO_AUTH_URI: 'mongodb://unused',
    MONGO_CATALOG_URI: 'mongodb://unused',
    MONGO_SALES_URI: 'mongodb://unused',
    MONGO_PRODUCTION_URI: 'mongodb://unused',
    REDIS_ENABLED: 'false',
    REDIS_URL: '',
  })
})

const quiet = (start: string, end: string): NotificationPreferences => ({
  ...DEFAULT_NOTIFICATION_PREFERENCES,
  quietHours: { enabled: true, start, end },
})

describe('preferencias de avisos', () => {
  it('horario de silencio en el mismo día y cruzando la medianoche (hora de la tienda)', () => {
    expect(isQuietTime(quiet('13:00', '15:00'), at('14:59'), TZ)).toBe(true)
    expect(isQuietTime(quiet('13:00', '15:00'), at('15:00'), TZ)).toBe(false)
    expect(isQuietTime(quiet('22:00', '07:00'), at('23:30'), TZ)).toBe(true)
    expect(isQuietTime(quiet('22:00', '07:00'), at('06:59'), TZ)).toBe(true)
    expect(isQuietTime(quiet('22:00', '07:00'), at('07:00'), TZ)).toBe(false)
    expect(isQuietTime(DEFAULT_NOTIFICATION_PREFERENCES, at('23:30'), TZ)).toBe(false)
  })

  it('el esquema es estricto', () => {
    expect(notificationPreferencesSchema.safeParse(DEFAULT_NOTIFICATION_PREFERENCES).success).toBe(true)
    const bad = [
      { ...DEFAULT_NOTIFICATION_PREFERENCES, extra: 1 },
      { ...DEFAULT_NOTIFICATION_PREFERENCES, push: { orders: true, routines: true } },
      quiet('24:00', '07:00'),
      quiet('07:00', '07:00'),
    ]
    for (const value of bad) expect(notificationPreferencesSchema.safeParse(value).success).toBe(false)
  })
})

describe('deduplicación por ventana', () => {
  it('el mismo tema solo pasa una vez por ventana', async () => {
    let now = 0
    const dedup = new MemoryEventDedup(() => now)
    expect(await dedup.firstInWindow('a', 1000)).toBe(true)
    expect(await dedup.firstInWindow('a', 1000)).toBe(false)
    expect(await dedup.firstInWindow('b', 1000)).toBe(true)
    now = 1001
    expect(await dedup.firstInWindow('a', 1000)).toBe(true)
  })

  it('tema y categoría según los datos del aviso', () => {
    const initiative = { initiativeId: 'i1', executionId: 'initiative:i1:2:3', initiativeKind: 'stock' }
    expect(categoryOf(initiative)).toBe('initiatives')
    expect(topicOf(initiative)).toBe('initiative:i1:3')
    expect(topicOf({ ...initiative, executionId: 'initiative:i1:2:4' })).toBe('initiative:i1:4')
    expect(categoryOf({ taskId: 't1', executionId: 'e1' })).toBe('routines')
    expect(topicOf({ taskId: 't1', executionId: 'e1' })).toBe('task:t1')
  })
})

function notifierHarness(options: { prefs?: NotificationPreferences; pushFails?: boolean; now?: Date } = {}) {
  const saved: NotificationInput[] = []
  const pushed: Array<{ userId: string; data: Record<string, string> }> = []
  const seenKeys = new Set<string>()
  const preferences = new MemoryNotificationPreferences()
  if (options.prefs) void preferences.set('u1', options.prefs)
  let clock = 0
  const dedup = new MemoryEventDedup(() => clock)
  const notifier = new LumiNotifier(
    {
      save: async (input) => {
        const key = input.data.executionId
        if (key && seenKeys.has(key)) return null
        if (key) seenKeys.add(key)
        saved.push(input)
        return `n${saved.length}`
      },
    },
    {
      push: {
        notifyUser: async (userId, data) => {
          if (options.pushFails) throw new Error('fcm down')
          pushed.push({ userId, data })
          return 1
        },
      },
      preferences,
      dedup,
      timezone: TZ,
      now: () => options.now ?? NOON,
    },
  )
  return { notifier, saved, pushed, advance: (ms: number) => (clock += ms) }
}

const routine = (executionId: string): NotificationInput => ({
  userId: 'u1',
  title: 'Llamar al proveedor',
  message: 'Texto que escribió el usuario',
  data: { taskId: 't1', executionId, kind: 'reminder' },
})

describe('notificador de Lumi', () => {
  it('guarda el aviso y envía push solo con id y categoría (sin texto)', async () => {
    const h = notifierHarness()
    await h.notifier.notify(routine('e1'))
    expect(h.saved).toHaveLength(1)
    expect(h.pushed).toEqual([
      { userId: 'u1', data: { type: 'lumi.notification', notificationId: 'n1', category: 'routines' } },
    ])
    expect(JSON.stringify(h.pushed)).not.toContain('proveedor')
  })

  it('dos avisos del mismo tema en la ventana generan uno solo', async () => {
    const h = notifierHarness()
    await h.notifier.notify(routine('e1'))
    await h.notifier.notify(routine('e2'))
    expect(h.saved).toHaveLength(1)
    expect(h.pushed).toHaveLength(1)
    h.advance(NOTIFICATION_DEDUP_WINDOW_MS + 1)
    await h.notifier.notify(routine('e3'))
    expect(h.saved).toHaveLength(2)
  })

  it('una ocurrencia ya guardada no se vuelve a enviar', async () => {
    const h = notifierHarness()
    await h.notifier.notify(routine('e1'))
    h.advance(NOTIFICATION_DEDUP_WINDOW_MS + 1)
    await h.notifier.notify(routine('e1'))
    expect(h.saved).toHaveLength(1)
    expect(h.pushed).toHaveLength(1)
  })

  it('tipo silenciado u horario de silencio: se guarda, pero sin push', async () => {
    const off = notifierHarness({ prefs: { ...DEFAULT_NOTIFICATION_PREFERENCES, push: { orders: true, routines: false, initiatives: true } } })
    await off.notifier.notify(routine('e1'))
    expect(off.saved).toHaveLength(1)
    expect(off.pushed).toHaveLength(0)

    const night = notifierHarness({ prefs: quiet('22:00', '07:00'), now: at('23:00') })
    await night.notifier.notify(routine('e1'))
    expect(night.saved).toHaveLength(1)
    expect(night.pushed).toHaveLength(0)
  })

  it('un fallo del push no hace fallar el aviso', async () => {
    const h = notifierHarness({ pushFails: true })
    await expect(h.notifier.notify(routine('e1'))).resolves.toBeUndefined()
    expect(h.saved).toHaveLength(1)
  })
})

describe('audiencia del push con preferencias', () => {
  it('excluye a quien no quiere el aviso y a las sesiones cerradas', async () => {
    const audience = pushAudience(
      {
        sessionActive: async (sessionId) => sessionId !== 'cerrada',
        permissionsOf: async () => [...LUMI_PUSH_PERMISSIONS],
        wants: async (userId) => userId !== 'silencio',
      },
      LUMI_PUSH_PERMISSIONS,
    )
    const out = await audience([
      { fcmToken: 'a', userId: 'u1', sessionId: 's1' },
      { fcmToken: 'b', userId: 'u1', sessionId: 'cerrada' },
      { fcmToken: 'c', userId: 'silencio', sessionId: 's2' },
    ])
    expect(out.map((r) => r.fcmToken)).toEqual(['a'])
  })
})

// ─── Rutas ────────────────────────────────────────────────────────────────────

const apps: FastifyInstance[] = []
afterEach(async () => {
  while (apps.length) await apps.pop()!.close()
})

async function routes(permissions: Record<string, PermissionId[]>) {
  const jwt = new JwtTokenService()
  const preferences = new MemoryNotificationPreferences()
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
      notificationPreferences: preferences,
    },
  } as never
  await app.register(async (api) => registerLumiNotificationRoutes(api, ctx), { prefix: '/api' })
  await app.ready()
  const auth = (userId: string) => ({
    authorization: `Bearer ${jwt.signAccess({ userId, sessionId: `${userId}:s1`, permHash: 'p', permissionsVersion: 1 })}`,
  })
  return { app, auth, preferences }
}

describe('rutas de preferencias (Fastify real)', () => {
  const ADMIN: PermissionId[] = [PERMISSION_REGISTRY.ADMIN_ACCESS, PERMISSION_REGISTRY.LUMI_USE]

  it('sin sesión 401, sin lumi.use 403', async () => {
    const h = await routes({ u2: [PERMISSION_REGISTRY.ADMIN_ACCESS] })
    expect((await h.app.inject({ method: 'GET', url: '/api/lumi/notifications/preferences' })).statusCode).toBe(401)
    const res = await h.app.inject({ method: 'GET', url: '/api/lumi/notifications/preferences', headers: h.auth('u2') })
    expect(res.statusCode).toBe(403)
  })

  it('lee los valores por defecto, guarda solo las del usuario y rechaza cuerpos inválidos', async () => {
    const h = await routes({ u1: ADMIN })
    const get = await h.app.inject({ method: 'GET', url: '/api/lumi/notifications/preferences', headers: h.auth('u1') })
    expect(get.json()).toEqual(DEFAULT_NOTIFICATION_PREFERENCES)

    const next = quiet('22:30', '06:30')
    const put = await h.app.inject({
      method: 'PUT',
      url: '/api/lumi/notifications/preferences',
      headers: h.auth('u1'),
      payload: next,
    })
    expect(put.statusCode).toBe(200)
    expect(await h.preferences.get('u1')).toEqual(next)

    const bad = await h.app.inject({
      method: 'PUT',
      url: '/api/lumi/notifications/preferences',
      headers: h.auth('u1'),
      payload: { ...next, userId: 'otro' },
    })
    expect(bad.statusCode).toBe(400)
  })
})
