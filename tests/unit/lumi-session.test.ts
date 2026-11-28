import cookie from '@fastify/cookie'
import websocket from '@fastify/websocket'
import Fastify, { type FastifyInstance } from 'fastify'
import { WebSocket } from 'ws'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { loadEnv } from '../../src/config/env.js'
import { PERMISSION_REGISTRY, type PermissionId } from '../../src/common/permissions/registry.js'
import { JwtTokenService } from '../../src/modules/identity/infrastructure/jwt.service.js'
import { LumiConversationService } from '../../src/modules/lumi/conversation/conversation.service.js'
import { MemoryConversationStore } from '../../src/modules/lumi/conversation/conversation.store.js'
import {
  openSessionConnection,
  type Revalidation,
} from '../../src/modules/lumi/session/session.connection.js'
import { isSessionEvent, LumiSessionHub } from '../../src/modules/lumi/session/session.hub.js'
import {
  PRESENCE_APPROVAL_STALE_MS,
  PRESENCE_STALE_MS,
  SESSION_HEARTBEAT_TIMEOUT_MS,
  SESSION_MAX_INBOUND_PER_MINUTE,
  SESSION_REVALIDATE_MS,
  type LumiSessionEvent,
} from '../../src/modules/lumi/session/session.protocol.js'
import { orderPushAudience } from '../../src/modules/notifications/services/push.service.js'
import { registerLumichatRoutes } from '../../src/routes/lumichat.routes.js'
import { registerLumiSessionRoutes } from '../../src/routes/lumi-session.routes.js'

const NOW = new Date('2026-11-27T12:00:00.000Z')
const ADMIN: PermissionId[] = [
  PERMISSION_REGISTRY.ADMIN_ACCESS,
  PERMISSION_REGISTRY.LUMI_USE,
  PERMISSION_REGISTRY.ORDERS_READ,
]

beforeAll(() => {
  loadEnv({
    NODE_ENV: 'test',
    JWT_SECRET: 'test-secret-for-lumi-session-0123456789',
    MONGO_AUTH_URI: 'mongodb://unused',
    MONGO_CATALOG_URI: 'mongodb://unused',
    MONGO_SALES_URI: 'mongodb://unused',
    MONGO_PRODUCTION_URI: 'mongodb://unused',
    REDIS_ENABLED: 'false',
    REDIS_URL: '',
  })
})

// ─── Hub ──────────────────────────────────────────────────────────────────────

describe('hub de sesión de Lumi', () => {
  it('entrega solo al usuario y recuerda la última presencia', () => {
    const hub = new LumiSessionHub(undefined, undefined, () => NOW)
    const a: LumiSessionEvent[] = []
    const b: LumiSessionEvent[] = []
    hub.subscribe('u1', (e) => a.push(e))
    hub.subscribe('u2', (e) => b.push(e))
    hub.publish('u1', { type: 'presence', state: 'thinking', conversationId: 'c1', at: NOW.toISOString() })
    expect(a).toHaveLength(1)
    expect(b).toHaveLength(0)
    expect(hub.presenceOf('u1').state).toBe('thinking')
    expect(hub.presenceOf('u2').state).toBe('idle')
  })

  it('un «thinking» antiguo se da por perdido (instancia caída en mitad de un turno)', () => {
    let now = NOW
    const hub = new LumiSessionHub(undefined, undefined, () => now)
    hub.publish('u1', { type: 'presence', state: 'thinking', conversationId: 'c1', at: NOW.toISOString() })
    now = new Date(NOW.getTime() + PRESENCE_STALE_MS + 1)
    expect(hub.presenceOf('u1')).toMatchObject({ state: 'idle', conversationId: null })
  })

  it('reparte por el bus y descarta lo que no es un evento válido', async () => {
    let deliver: (userId: string, payload: unknown) => void = () => {}
    const published: Array<{ userId: string; payload: unknown }> = []
    const bus = {
      publish: async (userId: string, payload: unknown) => {
        published.push({ userId, payload })
        deliver(userId, payload)
      },
      onMessage: (fn: typeof deliver) => {
        deliver = fn
      },
      close: async () => {},
    }
    const hub = new LumiSessionHub(bus)
    const got: LumiSessionEvent[] = []
    hub.subscribe('u1', (e) => got.push(e))
    hub.publish('u1', { type: 'conversation.updated', conversationId: 'c1', at: NOW.toISOString() })
    await Promise.resolve()
    expect(published).toHaveLength(1)
    expect(got).toHaveLength(1)
    deliver('u1', { type: 'conversation.updated', conversationId: '<script>', at: NOW.toISOString() })
    deliver('u1', { type: 'session.ready' })
    deliver('u1', 'basura')
    expect(got).toHaveLength(1)
  })

  it('si Redis falla al publicar, entrega en esta instancia', async () => {
    const errors: unknown[] = []
    const bus = {
      publish: async () => {
        throw new Error('redis caído')
      },
      onMessage: () => {},
      close: async () => {},
    }
    const hub = new LumiSessionHub(bus, (err) => errors.push(err))
    const got: LumiSessionEvent[] = []
    hub.subscribe('u1', (e) => got.push(e))
    hub.publish('u1', { type: 'conversation.deleted', conversationId: 'c1', at: NOW.toISOString() })
    await new Promise((r) => setTimeout(r, 0))
    expect(errors).toHaveLength(1)
    expect(got).toHaveLength(1)
  })

  it('«waiting_approval» dura lo que la acción pendiente, no los 3 minutos de un turno', () => {
    let now = NOW
    const hub = new LumiSessionHub(undefined, undefined, () => now)
    hub.publish('u1', { type: 'presence', state: 'waiting_approval', conversationId: 'c1', at: NOW.toISOString() })
    now = new Date(NOW.getTime() + PRESENCE_STALE_MS + 1)
    expect(hub.presenceOf('u1').state).toBe('waiting_approval')
    now = new Date(NOW.getTime() + PRESENCE_APPROVAL_STALE_MS + 1)
    expect(hub.presenceOf('u1')).toMatchObject({ state: 'idle', conversationId: null })
  })

  it('valida la forma de los eventos', () => {
    for (const state of ['working', 'waiting_approval']) {
      expect(isSessionEvent({ type: 'presence', state, conversationId: 'c1', at: NOW.toISOString() })).toBe(true)
    }
    expect(isSessionEvent({ type: 'presence', state: 'idle', conversationId: null, at: NOW.toISOString() })).toBe(true)
    expect(isSessionEvent({ type: 'presence', state: 'hacking', conversationId: null, at: NOW.toISOString() })).toBe(false)
    expect(isSessionEvent({ type: 'conversation.updated', conversationId: 'c1', at: 'ayer' })).toBe(false)
  })
})

// ─── Conexión ─────────────────────────────────────────────────────────────────

function fakeConnection(revalidate: () => Promise<Revalidation> = async () => 'ok') {
  const hub = new LumiSessionHub(undefined, undefined, () => NOW)
  const sent: Array<Record<string, unknown>> = []
  const closes: Array<{ code: number; reason: string }> = []
  const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = []
  let now = NOW.getTime()
  const connection = openSessionConnection(
    {
      send: (data) => sent.push(JSON.parse(data) as Record<string, unknown>),
      close: (code, reason) => closes.push({ code, reason }),
    },
    'u1',
    {
      hub,
      revalidate,
      now: () => now,
      setTimer: (fn, ms) => {
        const t = { fn, ms, cleared: false }
        timers.push(t)
        return t
      },
      clearTimer: (h) => {
        ;(h as { cleared: boolean }).cleared = true
      },
    },
  )
  return {
    hub,
    sent,
    closes,
    connection,
    advance: (ms: number) => {
      now += ms
    },
    fireHeartbeat: () => timers.filter((t) => !t.cleared).at(-1)?.fn(),
    activeTimers: () => timers.filter((t) => !t.cleared),
  }
}

const ping = JSON.stringify({ v: 1, type: 'session.ping' })

describe('conexión de sesión', () => {
  it('saluda con la presencia actual y responde al latido', async () => {
    const c = fakeConnection()
    expect(c.sent[0]).toMatchObject({ v: 1, type: 'session.ready', presence: { state: 'idle' } })
    await c.connection.onMessage(ping)
    expect(c.sent[1]).toMatchObject({ v: 1, type: 'session.pong' })
  })

  it('reenvía los eventos del usuario y deja de hacerlo al cerrar', () => {
    const c = fakeConnection()
    c.hub.publish('u1', { type: 'conversation.updated', conversationId: 'c1', at: NOW.toISOString() })
    expect(c.sent.at(-1)).toMatchObject({ v: 1, type: 'conversation.updated', conversationId: 'c1' })
    c.connection.onClose()
    c.hub.publish('u1', { type: 'conversation.deleted', conversationId: 'c1', at: NOW.toISOString() })
    expect(c.sent.at(-1)?.type).toBe('conversation.updated')
    expect(c.hub.connections).toBe(0)
    expect(c.activeTimers()).toHaveLength(0)
  })

  it('responde con error a mensajes desconocidos sin cerrar', async () => {
    const c = fakeConnection()
    await c.connection.onMessage(JSON.stringify({ type: 'chat.send', text: 'hola' }))
    expect(c.sent.at(-1)).toMatchObject({ type: 'session.error', code: 'UNEXPECTED_MESSAGE' })
    expect(c.closes).toHaveLength(0)
  })

  it('cierra con 4400 ante JSON inválido o mensajes demasiado grandes', async () => {
    const a = fakeConnection()
    await a.connection.onMessage('{no json')
    expect(a.closes).toEqual([{ code: 4400, reason: 'invalid JSON' }])
    const b = fakeConnection()
    await b.connection.onMessage(JSON.stringify({ type: 'session.ping', pad: 'x'.repeat(5000) }))
    expect(b.closes[0]?.code).toBe(4400)
  })

  it('cierra con 4429 si el cliente envía demasiados mensajes', async () => {
    const c = fakeConnection()
    for (let i = 0; i <= SESSION_MAX_INBOUND_PER_MINUTE; i++) await c.connection.onMessage(ping)
    expect(c.closes).toEqual([{ code: 4429, reason: 'too many messages' }])
    expect(c.hub.connections).toBe(0)
  })

  it('cierra con 4408 si el cliente deja de latir', () => {
    const c = fakeConnection()
    expect(c.activeTimers()[0]?.ms).toBe(SESSION_HEARTBEAT_TIMEOUT_MS)
    c.fireHeartbeat()
    expect(c.closes).toEqual([{ code: 4408, reason: 'heartbeat timeout' }])
  })

  it('cierra con 4401 si la sesión se cerró y con 4403 si perdió lumi.use', async () => {
    const a = fakeConnection(async () => 'unauthenticated')
    a.advance(SESSION_REVALIDATE_MS)
    await a.connection.onMessage(ping)
    expect(a.closes[0]?.code).toBe(4401)

    const b = fakeConnection(async () => 'forbidden')
    await b.connection.onMessage(ping) // antes del intervalo: no comprueba
    expect(b.closes).toHaveLength(0)
    b.advance(SESSION_REVALIDATE_MS)
    await b.connection.onMessage(ping)
    expect(b.closes[0]?.code).toBe(4403)
  })
})

// ─── Eventos desde el servicio de conversaciones ─────────────────────────────

describe('el servicio de conversaciones publica eventos de sesión', () => {
  function service(assistant: unknown) {
    const events: LumiSessionEvent[] = []
    const svc = new LumiConversationService(
      new MemoryConversationStore(),
      assistant as never,
      () => NOW,
      4,
      { publish: (_userId, event) => events.push(event) },
    )
    return { svc, events }
  }

  it('turno correcto: thinking → conversation.updated → idle', async () => {
    const { svc, events } = service({
      chat: async () => ({ conversationId: 'x', model: 'm', response: 'Hola', references: [] }),
    })
    const result = await svc.chat('u1', 'hola')
    expect(events.map((e) => (e.type === 'presence' ? `presence:${e.state}` : e.type))).toEqual([
      'presence:thinking',
      'conversation.updated',
      'presence:idle',
    ])
    expect(events.every((e) => !('content' in e))).toBe(true)
    expect(events[1]).toMatchObject({ conversationId: result.conversationId })
  })

  it('fallo del asistente: thinking → error, sin conversation.updated', async () => {
    const { svc, events } = service({
      chat: async () => {
        throw new Error('ollama caído')
      },
    })
    await expect(svc.chat('u1', 'hola')).rejects.toThrow('ollama caído')
    expect(events.map((e) => (e.type === 'presence' ? e.state : e.type))).toEqual(['thinking', 'error'])
  })

  it('streaming abortado por el cliente vuelve a idle', async () => {
    const controller = new AbortController()
    const { svc, events } = service({
      async *chatStream() {
        yield { type: 'start', conversationId: 'x' }
        yield { type: 'token', text: 'Ho' }
      },
    })
    const stream = svc.chatStream('u1', 'hola', undefined, controller.signal)
    await stream.next()
    controller.abort()
    await stream.return(undefined)
    expect(events.map((e) => (e.type === 'presence' ? e.state : e.type))).toEqual(['thinking', 'idle'])
  })

  it('borrar publica conversation.deleted', async () => {
    const { svc, events } = service({
      chat: async () => ({ conversationId: 'x', model: 'm', response: 'Hola', references: [] }),
    })
    const { conversationId } = await svc.chat('u1', 'hola')
    await svc.deleteConversation('u1', conversationId)
    expect(events.at(-1)).toMatchObject({ type: 'conversation.deleted', conversationId })
  })
})

// ─── Audiencia del push ──────────────────────────────────────────────────────

describe('audiencia del push de pedidos', () => {
  it('solo sesiones vivas de usuarios con admin.access + lumi.use + orders.read', async () => {
    const permissionCalls: string[] = []
    const audience = orderPushAudience({
      sessionActive: async (sessionId) => sessionId !== 's-closed',
      permissionsOf: async (userId) => {
        permissionCalls.push(userId)
        if (userId === 'admin') return ADMIN
        if (userId === 'no-orders') return [PERMISSION_REGISTRY.ADMIN_ACCESS, PERMISSION_REGISTRY.LUMI_USE]
        throw new Error('desconocido')
      },
    })
    const out = await audience([
      { fcmToken: 't1', userId: 'admin', sessionId: 's1' },
      { fcmToken: 't2', userId: 'admin', sessionId: 's-closed' },
      { fcmToken: 't3', userId: 'no-orders', sessionId: 's3' },
      { fcmToken: 't4', userId: 'broken', sessionId: 's4' },
      { fcmToken: 't5', userId: 'admin', sessionId: 's1' },
    ])
    expect(out.map((r) => r.fcmToken)).toEqual(['t1', 't5'])
    expect(permissionCalls).toEqual(['admin', 'no-orders', 'broken'])
  })
})

// ─── Rutas reales (Fastify + JWT + WebSocket) ────────────────────────────────

interface Harness {
  app: FastifyInstance
  url: string
  hub: LumiSessionHub
  token: (userId: string, sessionId?: string) => string
  registered: unknown[]
  unregistered: unknown[]
  sessionState: { revoked: Set<string> }
}

const apps: FastifyInstance[] = []
afterEach(async () => {
  while (apps.length) await apps.pop()!.close()
})

async function harness(permissions: Record<string, PermissionId[]>): Promise<Harness> {
  const jwt = new JwtTokenService()
  const hub = new LumiSessionHub()
  const registered: unknown[] = []
  const unregistered: unknown[] = []
  const sessionState = { revoked: new Set<string>() }
  const sessions = {
    findByIdSafe: async (id: string) => ({
      _id: id,
      userId: id.split(':')[0],
      refreshTokenHash: 'h',
      isActive: true,
      revokedAt: sessionState.revoked.has(id) ? NOW : null,
      expiresAt: new Date(Date.now() + 86_400_000),
      lastUsedAt: new Date(),
      permissionsVersion: 1,
    }),
    updateLastUsed: async () => {},
  }
  const authorization = {
    resolveEffectivePermissions: async (userId: string) => permissions[userId] ?? [],
  }
  const app = Fastify()
  apps.push(app)
  await app.register(cookie)
  app.decorate('config', { env: { COOKIE_ACCESS_NAME: 'lumia_access' } } as never)
  const ctx = {
    env: { COOKIE_ACCESS_NAME: 'lumia_access' },
    jwt,
    repos: {
      sessions,
      pushDevices: {
        listForUser: async (userId: string, current?: string) => [
          { id: 'd1', userId, current, active: true, sessionId: `${userId}:s1` },
          { id: 'd2', userId, current, active: true, sessionId: `${userId}:revocada` },
          { id: 'd3', userId, current, active: false, sessionId: `${userId}:s1` },
        ],
        deactivateDeviceOf: async (id: string) => id === 'aaaaaaaaaaaaaaaaaaaaaaaa',
      },
    },
    services: {
      authorization,
      lumiSession: hub,
      push: {
        registerDevice: async (input: unknown) => void registered.push(input),
        unregisterDevice: async (token: string, userId: string) => {
          unregistered.push({ token, userId })
          return true
        },
      },
    },
  } as never
  await app.register(
    async (api) => {
      await api.register(websocket)
      await registerLumiSessionRoutes(api, ctx)
      await registerLumichatRoutes(api, ctx)
    },
    { prefix: '/api' },
  )
  const address = await app.listen({ port: 0, host: '127.0.0.1' })
  return {
    app,
    url: address,
    hub,
    registered,
    unregistered,
    sessionState,
    token: (userId, sessionId = `${userId}:s1`) =>
      jwt.signAccess({ userId, sessionId, permHash: 'p', permissionsVersion: 1 }),
  }
}

function connect(url: string, token?: string) {
  const ws = new WebSocket(`${url.replace('http', 'ws')}/api/lumi/session`, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  })
  const messages: Array<Record<string, unknown>> = []
  const next = () =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      if (messages.length) return resolve(messages.shift()!)
      ws.once('message', () => resolve(messages.shift()!))
      ws.once('close', (code) => reject(new Error(`closed ${code}`)))
    })
  ws.on('message', (data) => messages.push(JSON.parse(String(data)) as Record<string, unknown>))
  const rejected = new Promise<number>((resolve) =>
    ws.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0)),
  )
  return { ws, next, rejected }
}

describe('WebSocket /api/lumi/session (Fastify real)', () => {
  it('sin sesión responde 401 y no abre el WebSocket', async () => {
    const h = await harness({})
    expect(await connect(h.url).rejected).toBe(401)
  })

  it('sin lumi.use responde 403', async () => {
    const h = await harness({ u2: [PERMISSION_REGISTRY.ADMIN_ACCESS] })
    expect(await connect(h.url, h.token('u2')).rejected).toBe(403)
  })

  it('con sesión de admin recibe session.ready, eventos propios y pong', async () => {
    const h = await harness({ u1: ADMIN, u3: ADMIN })
    const c = connect(h.url, h.token('u1'))
    const ready = await c.next()
    expect(ready).toMatchObject({ v: 1, type: 'session.ready', heartbeatIntervalMs: 25_000 })

    h.hub.publish('u3', { type: 'conversation.updated', conversationId: 'otro', at: NOW.toISOString() })
    h.hub.publish('u1', { type: 'conversation.updated', conversationId: 'c1', at: NOW.toISOString() })
    expect(await c.next()).toMatchObject({ type: 'conversation.updated', conversationId: 'c1' })

    c.ws.send(ping)
    expect(await c.next()).toMatchObject({ type: 'session.pong' })
    c.ws.close()
  })

  it('rechaza frames binarios con 4400', async () => {
    const h = await harness({ u1: ADMIN })
    const c = connect(h.url, h.token('u1'))
    await c.next()
    const closed = new Promise<number>((r) => c.ws.once('close', (code) => r(code)))
    c.ws.send(Buffer.from([1, 2, 3]))
    expect(await closed).toBe(4400)
  })
})

/** Lee bloques SSE de una respuesta de fetch. */
function sseReader(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  return async (): Promise<{ event: string; data: Record<string, unknown> }> => {
    for (;;) {
      const end = buffer.indexOf('\n\n')
      if (end >= 0) {
        const block = buffer.slice(0, end)
        buffer = buffer.slice(end + 2)
        if (block.startsWith(':')) continue
        const event = /^event: (.+)$/m.exec(block)?.[1] ?? 'message'
        const data = JSON.parse(/^data: (.+)$/m.exec(block)?.[1] ?? '{}') as Record<string, unknown>
        return { event, data }
      }
      const { done, value } = await reader.read()
      if (done) throw new Error('stream ended')
      buffer += decoder.decode(value, { stream: true })
    }
  }
}

describe('SSE /api/lumi/session/stream para Lumia Admin (Fastify real)', () => {
  it('sin sesión 401 y sin lumi.use 403', async () => {
    const h = await harness({ u2: [PERMISSION_REGISTRY.ADMIN_ACCESS] })
    expect((await fetch(`${h.url}/api/lumi/session/stream`)).status).toBe(401)
    const res = await fetch(`${h.url}/api/lumi/session/stream`, {
      headers: { authorization: `Bearer ${h.token('u2')}` },
    })
    expect(res.status).toBe(403)
  })

  it('envía ready con la presencia actual y después solo los eventos del usuario', async () => {
    const h = await harness({ u1: ADMIN })
    h.hub.publish('u1', { type: 'presence', state: 'working', conversationId: 'c1', at: new Date().toISOString() })
    const abort = new AbortController()
    const res = await fetch(`${h.url}/api/lumi/session/stream`, {
      headers: { authorization: `Bearer ${h.token('u1')}` },
      signal: abort.signal,
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/event-stream')
    const next = sseReader(res.body!)
    expect(await next()).toMatchObject({ event: 'ready', data: { v: 1, presence: { state: 'working', conversationId: 'c1' } } })

    h.hub.publish('otro', { type: 'conversation.deleted', conversationId: 'x', at: NOW.toISOString() })
    h.hub.publish('u1', { type: 'conversation.deleted', conversationId: 'c1', at: NOW.toISOString() })
    expect(await next()).toMatchObject({
      event: 'conversation.deleted',
      data: { v: 1, type: 'conversation.deleted', conversationId: 'c1' },
    })
    abort.abort()
  })
})

describe('rutas de dispositivos LumiChat (Fastify real)', () => {
  const fcmToken = 'f'.repeat(40)

  it('la clave compartida ya no sirve: sin sesión, 401', async () => {
    const h = await harness({})
    const res = await h.app.inject({
      method: 'POST',
      url: '/api/lumichat/devices/register',
      headers: { 'x-lumi-device-key': 'change-me-lumichat-device-key' },
      payload: { fcmToken },
    })
    expect(res.statusCode).toBe(401)
    expect(h.registered).toHaveLength(0)
  })

  it('sin lumi.use, 403', async () => {
    const h = await harness({ u2: [PERMISSION_REGISTRY.ADMIN_ACCESS] })
    const res = await h.app.inject({
      method: 'POST',
      url: '/api/lumichat/devices/register',
      headers: { authorization: `Bearer ${h.token('u2')}` },
      payload: { fcmToken },
    })
    expect(res.statusCode).toBe(403)
  })

  it('registra el token con el usuario y la sesión del token, y rechaza campos de más', async () => {
    const h = await harness({ u1: ADMIN })
    const auth = { authorization: `Bearer ${h.token('u1')}` }
    const res = await h.app.inject({
      method: 'POST',
      url: '/api/lumichat/devices/register',
      headers: auth,
      payload: { fcmToken, deviceLabel: 'OPPO Reno 5 Lite', appVersion: '2.0.0' },
    })
    expect(res.statusCode).toBe(200)
    expect(h.registered).toEqual([
      {
        fcmToken,
        platform: 'android',
        deviceLabel: 'OPPO Reno 5 Lite',
        appVersion: '2.0.0',
        userId: 'u1',
        sessionId: 'u1:s1',
      },
    ])
    const spoof = await h.app.inject({
      method: 'POST',
      url: '/api/lumichat/devices/register',
      headers: auth,
      payload: { fcmToken, userId: 'otro' },
    })
    expect(spoof.statusCode).toBe(400)
  })

  it('una sesión revocada ya no puede registrar', async () => {
    const h = await harness({ u1: ADMIN })
    h.sessionState.revoked.add('u1:s1')
    const res = await h.app.inject({
      method: 'POST',
      url: '/api/lumichat/devices/register',
      headers: { authorization: `Bearer ${h.token('u1')}` },
      payload: { fcmToken },
    })
    expect(res.statusCode).toBe(401)
  })

  it('baja, lista y revocación usan el usuario de la sesión', async () => {
    const h = await harness({ u1: ADMIN })
    const auth = { authorization: `Bearer ${h.token('u1')}` }
    await h.app.inject({ method: 'POST', url: '/api/lumichat/devices/unregister', headers: auth, payload: { fcmToken } })
    expect(h.unregistered).toEqual([{ token: fcmToken, userId: 'u1' }])

    h.sessionState.revoked.add('u1:revocada')
    const list = await h.app.inject({ method: 'GET', url: '/api/lumichat/devices', headers: auth })
    // Solo recibe pedidos el activo con su sesión viva; la sesión nunca sale de la API.
    expect(list.json()).toEqual({
      items: [
        { id: 'd1', userId: 'u1', current: 'u1:s1', active: true, receivesPush: true },
        { id: 'd2', userId: 'u1', current: 'u1:s1', active: true, receivesPush: false },
        { id: 'd3', userId: 'u1', current: 'u1:s1', active: false, receivesPush: false },
      ],
    })

    const ok = await h.app.inject({ method: 'DELETE', url: `/api/lumichat/devices/${'a'.repeat(24)}`, headers: auth })
    expect(ok.statusCode).toBe(200)
    const missing = await h.app.inject({ method: 'DELETE', url: `/api/lumichat/devices/${'b'.repeat(24)}`, headers: auth })
    expect(missing.statusCode).toBe(404)
    const bad = await h.app.inject({ method: 'DELETE', url: '/api/lumichat/devices/../x', headers: auth })
    expect([400, 404]).toContain(bad.statusCode)
  })
})
