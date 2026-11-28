import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { PERMISSION_REGISTRY, type PermissionId } from '../../src/common/permissions/registry.js'
import { loadEnv } from '../../src/config/env.js'
import { JwtTokenService } from '../../src/modules/identity/infrastructure/jwt.service.js'
import {
  MemoryNoticeSnoozeStore,
  NoticeSnoozeError,
  NoticeSnoozer,
  QUIET_RETRY_MS,
} from '../../src/modules/lumi/events/notice-snooze.js'
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  type NotificationPreferences,
} from '../../src/modules/lumi/events/notification-preferences.js'
import { registerLumiNotificationRoutes } from '../../src/routes/lumi-notifications.routes.js'

// 15:00 UTC = 10:00 en Bogotá.
const T0 = new Date('2026-11-28T15:00:00.000Z')
const MIN = 60_000
const ID1 = 'a'.repeat(24)
const ID2 = 'b'.repeat(24)
const ID3 = 'c'.repeat(24)

function harness(prefs: NotificationPreferences = DEFAULT_NOTIFICATION_PREFERENCES) {
  const store = new MemoryNoticeSnoozeStore()
  const pushes: Array<{ userId: string; data: Record<string, string> }> = []
  let now = T0
  const snoozer = new NoticeSnoozer({
    store,
    push: {
      notifyUser: async (userId, data) => {
        pushes.push({ userId, data })
        return 1
      },
    },
    preferences: { get: async () => prefs, set: async (_u, p) => p },
    timezone: 'America/Bogota',
    now: () => now,
  })
  return {
    store,
    pushes,
    snoozer,
    advance: (ms: number) => {
      now = new Date(now.getTime() + ms)
    },
  }
}

describe('NoticeSnoozer', () => {
  it('reenvía el mismo aviso al vencer, una sola vez, con su categoría', async () => {
    const h = harness()
    h.store.add({ id: ID1, userId: 'u1', read: false, data: { approvalId: 'x'.repeat(24) } })
    const until = await h.snoozer.snooze('u1', ID1, 60)
    expect(until.toISOString()).toBe(new Date(T0.getTime() + 60 * MIN).toISOString())

    h.advance(59 * MIN)
    expect(await h.snoozer.deliverDue()).toMatchObject({ claimed: 0 })
    h.advance(MIN)
    expect(await h.snoozer.deliverDue()).toMatchObject({ claimed: 1, sent: 1 })
    expect(h.pushes).toEqual([
      { userId: 'u1', data: { type: 'lumi.notification', notificationId: ID1, category: 'initiatives', snoozed: '1' } },
    ])
    // Ya tomado: no se repite.
    expect(await h.snoozer.deliverDue()).toMatchObject({ claimed: 0 })
    expect(h.pushes).toHaveLength(1)
  })

  it('solo pospone avisos propios de Lumi sin leer', async () => {
    const h = harness()
    h.store.add({ id: ID1, userId: 'u1', read: true, data: {} })
    h.store.add({ id: ID2, userId: 'u1', read: false, data: {} }, false)
    h.store.add({ id: ID3, userId: 'u1', read: false, data: {} })
    await expect(h.snoozer.snooze('u1', ID1, 15)).rejects.toEqual(new NoticeSnoozeError('already_read'))
    await expect(h.snoozer.snooze('u1', ID2, 15)).rejects.toEqual(new NoticeSnoozeError('not_found'))
    await expect(h.snoozer.snooze('u2', ID3, 15)).rejects.toEqual(new NoticeSnoozeError('not_found'))
  })

  it('si se leyó mientras estaba pospuesto, no se envía', async () => {
    const h = harness()
    h.store.add({ id: ID1, userId: 'u1', read: false, data: { taskId: 't1' } })
    await h.snoozer.snooze('u1', ID1, 15)
    h.store.items.get(ID1)!.read = true
    h.advance(15 * MIN)
    expect(await h.snoozer.deliverDue()).toMatchObject({ claimed: 1, sent: 0, dropped: 1 })
    expect(h.pushes).toEqual([])
  })

  it('respeta las preferencias: categoría apagada no se envía; en silencio espera', async () => {
    const off = harness({ ...DEFAULT_NOTIFICATION_PREFERENCES, push: { orders: true, routines: false, initiatives: true } })
    off.store.add({ id: ID1, userId: 'u1', read: false, data: { taskId: 't1' } })
    await off.snoozer.snooze('u1', ID1, 15)
    off.advance(15 * MIN)
    expect(await off.snoozer.deliverDue()).toMatchObject({ dropped: 1, sent: 0 })

    // Silencio de 10:00 a 10:30 (hora de Bogotá).
    const quiet = harness({ ...DEFAULT_NOTIFICATION_PREFERENCES, quietHours: { enabled: true, start: '10:10', end: '10:30' } })
    quiet.store.add({ id: ID1, userId: 'u1', read: false, data: { taskId: 't1' } })
    await quiet.snoozer.snooze('u1', ID1, 15)
    quiet.advance(15 * MIN) // 10:15, en silencio
    expect(await quiet.snoozer.deliverDue()).toMatchObject({ deferred: 1, sent: 0 })
    expect(quiet.store.items.get(ID1)!.snoozedUntil?.getTime()).toBe(T0.getTime() + 15 * MIN + QUIET_RETRY_MS)
    quiet.advance(QUIET_RETRY_MS) // 10:30, fuera del silencio
    expect(await quiet.snoozer.deliverDue()).toMatchObject({ sent: 1 })
  })

  it('un fallo del push no detiene el resto', async () => {
    const h = harness()
    let calls = 0
    const snoozer = new NoticeSnoozer({
      store: h.store,
      push: {
        notifyUser: async () => {
          calls += 1
          if (calls === 1) throw new Error('fcm caído')
          return 1
        },
      },
      preferences: { get: async () => DEFAULT_NOTIFICATION_PREFERENCES, set: async (_u, p) => p },
      timezone: 'America/Bogota',
      now: () => new Date(T0.getTime() + 20 * MIN),
    })
    h.store.add({ id: ID1, userId: 'u1', read: false, data: {} })
    h.store.add({ id: ID2, userId: 'u1', read: false, data: {} })
    await h.store.snooze('u1', ID1, new Date(T0.getTime() + 5 * MIN))
    await h.store.snooze('u1', ID2, new Date(T0.getTime() + 10 * MIN))
    expect(await snoozer.deliverDue()).toMatchObject({ claimed: 2, sent: 1, dropped: 1 })
  })
})

// ─── Ruta (Fastify real) ──────────────────────────────────────────────────────

beforeAll(() => {
  loadEnv({
    NODE_ENV: 'test',
    JWT_SECRET: 'test-secret-for-lumi-snooze-0123456789abcdef',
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
  const app = Fastify()
  apps.push(app)
  await app.register(cookie)
  app.decorate('config', { env: { COOKIE_ACCESS_NAME: 'lumia_access' } } as never)
  const ctx = {
    lumiNoticeSnooze: h.snoozer,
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
    },
  } as never
  await app.register(async (api) => registerLumiNotificationRoutes(api, ctx), { prefix: '/api' })
  await app.ready()
  const auth = (userId: string) => ({
    authorization: `Bearer ${jwt.signAccess({ userId, sessionId: `${userId}:s1`, permHash: 'p', permissionsVersion: 1 })}`,
  })
  return { app, auth, h }
}

describe('POST /api/lumi/notifications/:id/snooze (Fastify real)', () => {
  const LUMI: PermissionId[] = [PERMISSION_REGISTRY.ADMIN_ACCESS, PERMISSION_REGISTRY.LUMI_USE]

  it('exige lumi.use, valida la entrada y solo pospone avisos propios sin leer', async () => {
    const r = await routes({ u1: LUMI, u2: LUMI, u3: [PERMISSION_REGISTRY.ADMIN_ACCESS] })
    r.h.store.add({ id: ID1, userId: 'u1', read: false, data: {} })
    r.h.store.add({ id: ID2, userId: 'u1', read: true, data: {} })
    const url = `/api/lumi/notifications/${ID1}/snooze`
    expect((await r.app.inject({ method: 'POST', url, payload: { minutes: 60 } })).statusCode).toBe(401)
    expect((await r.app.inject({ method: 'POST', url, headers: r.auth('u3'), payload: { minutes: 60 } })).statusCode).toBe(403)
    expect((await r.app.inject({ method: 'POST', url, headers: r.auth('u1'), payload: { minutes: 1 } })).statusCode).toBe(400)
    expect((await r.app.inject({ method: 'POST', url, headers: r.auth('u1'), payload: { minutes: 60, userId: 'u2' } })).statusCode).toBe(400)
    expect((await r.app.inject({ method: 'POST', url: '/api/lumi/notifications/zz/snooze', headers: r.auth('u1'), payload: { minutes: 60 } })).statusCode).toBe(400)
    expect((await r.app.inject({ method: 'POST', url, headers: r.auth('u2'), payload: { minutes: 60 } })).statusCode).toBe(404)
    const read = await r.app.inject({ method: 'POST', url: `/api/lumi/notifications/${ID2}/snooze`, headers: r.auth('u1'), payload: { minutes: 60 } })
    expect(read.statusCode).toBe(409)
    expect(read.json().code).toBe('NOTICE_ALREADY_READ')
    const ok = await r.app.inject({ method: 'POST', url, headers: r.auth('u1'), payload: { minutes: 60 } })
    expect(ok.statusCode).toBe(200)
    expect(ok.json()).toEqual({ snoozedUntil: new Date(T0.getTime() + 60 * MIN).toISOString() })
  })
})
