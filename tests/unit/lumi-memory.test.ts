import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { loadEnv } from '../../src/config/env.js'
import { PERMISSION_REGISTRY, type PermissionId } from '../../src/common/permissions/registry.js'
import { JwtTokenService } from '../../src/modules/identity/infrastructure/jwt.service.js'
import {
  classifyMemory,
  MEMORY_ACTIVE_LIMIT,
  MEMORY_CONTEXT_HEADER,
  MEMORY_CONTEXT_MAX_CHARS,
  memoryContext,
  MemoryMemoryStore,
  parseMemoryCommand,
} from '../../src/modules/lumi/memory/memory.js'
import { LumiMemoryService } from '../../src/modules/lumi/memory/memory.service.js'
import { registerLumiMemoryRoutes } from '../../src/routes/lumi-memory.routes.js'
import { withMemory } from '../../src/routes/lumi.routes.js'

const T0 = new Date('2026-11-28T15:00:00.000Z')

beforeAll(() => {
  loadEnv({
    NODE_ENV: 'test',
    JWT_SECRET: 'test-secret-for-lumi-memory-0123456789abcdef',
    MONGO_AUTH_URI: 'mongodb://unused',
    MONGO_CATALOG_URI: 'mongodb://unused',
    MONGO_SALES_URI: 'mongodb://unused',
    MONGO_PRODUCTION_URI: 'mongodb://unused',
  })
})

function service() {
  const store = new MemoryMemoryStore()
  let now = T0
  const memory = new LumiMemoryService(store, () => now)
  return {
    store,
    memory,
    tick: () => {
      now = new Date(now.getTime() + 1000)
    },
  }
}

describe('órdenes de memoria del chat', () => {
  it('reconoce recordar, olvidar y listar, con el texto original', () => {
    expect(parseMemoryCommand('Recuerda que el proveedor de Telas Ríos entrega los jueves.')).toEqual({
      kind: 'remember',
      text: 'El proveedor de Telas Ríos entrega los jueves',
    })
    expect(parseMemoryCommand('Lumi, ten en cuenta que prefiero los reportes cortos')).toEqual({
      kind: 'remember',
      text: 'Prefiero los reportes cortos',
    })
    expect(parseMemoryCommand('olvida lo de los reportes cortos')).toEqual({ kind: 'forget', query: 'Los reportes cortos' })
    expect(parseMemoryCommand('¿Qué recuerdas de mí?')).toEqual({ kind: 'list' })
  })

  it('con fecha u hora es un recordatorio, no un recuerdo; «recuérdame» tampoco es memoria', () => {
    expect(parseMemoryCommand('Recuerda que mañana a las 9 llamo al proveedor')).toBeNull()
    expect(parseMemoryCommand('recuerda que el lunes cerramos temprano')).toBeNull()
    expect(parseMemoryCommand('Recuérdame revisar el stock')).toBeNull()
    expect(parseMemoryCommand('¿cuántos pedidos hay hoy?')).toBeNull()
  })

  it('clasifica por cómo está dicho', () => {
    expect(classifyMemory('Prefiero los reportes cortos')).toBe('preference')
    expect(classifyMemory('Decidimos no vender más por Instagram')).toBe('decision')
    expect(classifyMemory('Tengo que pagarle a Telas Ríos el saldo')).toBe('commitment')
    expect(classifyMemory('El proveedor entrega los jueves')).toBe('fact')
  })
})

describe('memoria: guardar, corregir y olvidar', () => {
  it('guarda con procedencia del chat y no duplica lo mismo', async () => {
    const h = service()
    expect(await h.memory.handle('u1', 'Recuerda que prefiero los reportes cortos')).toBe(
      'Lo recordaré (preferencia): «Prefiero los reportes cortos».',
    )
    const [item] = await h.store.list('u1')
    expect(item).toMatchObject({
      kind: 'preference',
      status: 'active',
      version: 1,
      source: { via: 'chat', by: 'u1', phrase: 'Recuerda que prefiero los reportes cortos', conversationId: null },
    })
    expect(await h.memory.handle('u1', 'recuerda que prefiero los reportes cortos')).toContain('ya lo recuerdo')
    expect(await h.store.list('u1')).toHaveLength(1)
  })

  it('una preferencia corregida reemplaza a la anterior y queda el historial', async () => {
    const h = service()
    await h.memory.handle('u1', 'Recuerda que prefiero los reportes por la mañana')
    h.tick()
    const reply = await h.memory.handle('u1', 'Recuerda que prefiero los reportes por la tarde')
    expect(reply).toBe('Actualicé lo que recordaba. Antes: «Prefiero los reportes por la mañana». Ahora: «Prefiero los reportes por la tarde».')
    const active = await h.store.list('u1', { activeOnly: true })
    expect(active.map((m) => [m.text, m.version])).toEqual([['Prefiero los reportes por la tarde', 2]])
    const history = await h.memory.history('u1', active[0]!.id)
    expect(history.map((m) => [m.version, m.status, m.text])).toEqual([
      [2, 'active', 'Prefiero los reportes por la tarde'],
      [1, 'superseded', 'Prefiero los reportes por la mañana'],
    ])
    // El modelo solo recibe la actual.
    const context = await h.memory.contextFor('u1')
    expect(context).toContain('por la tarde')
    expect(context).not.toContain('por la mañana')
  })

  it('cosas distintas no se pisan; olvidar deja constancia y deja de usarse', async () => {
    const h = service()
    await h.memory.handle('u1', 'Recuerda que el proveedor de telas entrega los jueves')
    await h.memory.handle('u1', 'Recuerda que la bodega cierra a mediodía los sábados')
    expect(await h.store.list('u1', { activeOnly: true })).toHaveLength(2)
    expect(await h.memory.handle('u1', 'olvida lo del proveedor de telas')).toBe('Olvidé: «El proveedor de telas entrega los jueves».')
    const all = await h.store.list('u1')
    expect(all.find((m) => m.text.includes('proveedor'))?.status).toBe('forgotten')
    expect(await h.memory.contextFor('u1')).not.toContain('proveedor')
    expect(await h.memory.handle('u1', 'olvida lo de los impuestos de importación')).toContain('No encontré nada parecido')
  })

  it('cada usuario ve solo lo suyo; con el límite lleno no guarda más', async () => {
    const h = service()
    await h.memory.handle('u1', 'Recuerda que prefiero los reportes cortos')
    expect(await h.memory.handle('u2', '¿qué recuerdas de mí?')).toContain('Aún no recuerdo nada')
    expect(await h.memory.handle('u1', '¿qué recuerdas de mí?')).toContain('Prefiero los reportes cortos')
    for (let i = 1; i < MEMORY_ACTIVE_LIMIT; i++) {
      await h.store.create({ userId: 'u3', kind: 'fact', text: `dato número ${i} xq${i}`, source: { via: 'panel', by: 'u3', phrase: null, conversationId: null }, createdAt: T0 })
    }
    await h.memory.handle('u3', 'Recuerda que la contraseña del wifi está en la caja')
    expect(await h.memory.handle('u3', 'Recuerda que el contador viene cada quincena')).toContain('Ya tengo 100 recuerdos')
  })

  it('se enlaza con la conversación al guardar el turno (procedencia completa)', async () => {
    const h = service()
    await h.memory.handle('u1', 'Recuerda que el proveedor entrega los jueves')
    expect(await h.memory.attachConversation('u1', 'conv-1', new Date(T0.getTime() - 60_000))).toBe(1)
    expect((await h.store.list('u1'))[0]!.source.conversationId).toBe('conv-1')
    expect(await h.memory.attachConversation('u1', 'conv-2', new Date(T0.getTime() - 60_000))).toBe(0)
  })
})

describe('memoria en el contexto del modelo', () => {
  it('va rotulada como datos, en una línea por recuerdo y acotada', async () => {
    const h = service()
    for (let i = 0; i < 30; i++) {
      await h.store.create({ userId: 'u1', kind: 'fact', text: `Dato largo de prueba número ${i} con bastante texto para llenar`, source: { via: 'panel', by: 'u1', phrase: null, conversationId: null }, createdAt: T0 })
    }
    const block = memoryContext(await h.store.list('u1', { activeOnly: true }))
    expect(block.startsWith(MEMORY_CONTEXT_HEADER)).toBe(true)
    expect(block.length).toBeLessThanOrEqual(MEMORY_CONTEXT_MAX_CHARS)
    expect(memoryContext([])).toBe('')
  })

  it('se combina con el contexto de la pantalla sin pasar de 2000 caracteres', () => {
    expect(withMemory('', 'pantalla')).toBe('pantalla')
    expect(withMemory('mem', undefined)).toBe('mem')
    const combined = withMemory('m'.repeat(700), 'p'.repeat(1800))!
    expect(combined.length).toBeLessThanOrEqual(2000)
    expect(combined.startsWith('m'.repeat(700))).toBe(true)
  })
})

// ─── Rutas ────────────────────────────────────────────────────────────────────

const apps: FastifyInstance[] = []
afterEach(async () => {
  while (apps.length) await apps.pop()!.close()
})

async function routes(permissions: Record<string, PermissionId[]>) {
  const jwt = new JwtTokenService()
  const h = service()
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
      lumiMemory: h.memory,
    },
  } as never
  await app.register(async (api) => registerLumiMemoryRoutes(api, ctx), { prefix: '/api' })
  await app.ready()
  const auth = (userId: string) => ({
    authorization: `Bearer ${jwt.signAccess({ userId, sessionId: `${userId}:s1`, permHash: 'p', permissionsVersion: 1 })}`,
  })
  return { app, auth, ...h }
}

describe('rutas de memoria (Fastify real)', () => {
  const ADMIN: PermissionId[] = [PERMISSION_REGISTRY.ADMIN_ACCESS, PERMISSION_REGISTRY.LUMI_USE]

  it('401 sin sesión, 403 sin lumi.use', async () => {
    const h = await routes({ u2: [PERMISSION_REGISTRY.ADMIN_ACCESS] })
    expect((await h.app.inject({ method: 'GET', url: '/api/lumi/memory' })).statusCode).toBe(401)
    expect((await h.app.inject({ method: 'GET', url: '/api/lumi/memory', headers: h.auth('u2') })).statusCode).toBe(403)
  })

  it('añadir, corregir con historial, olvidar y aislar entre usuarios', async () => {
    const h = await routes({ u1: ADMIN, u3: ADMIN })
    const created = await h.app.inject({ method: 'POST', url: '/api/lumi/memory', headers: h.auth('u1'), payload: { kind: 'fact', text: 'La bodega\nabre a las 7' } })
    expect(created.statusCode).toBe(201)
    const item = created.json() as { id: string; text: string; source: { via: string } }
    expect(item.text).toBe('La bodega abre a las 7') // una sola línea
    expect(item.source.via).toBe('panel')

    const other = await h.app.inject({ method: 'PUT', url: `/api/lumi/memory/${item.id}`, headers: h.auth('u3'), payload: { text: 'otra cosa' } })
    expect(other.statusCode).toBe(404)

    const fixed = await h.app.inject({ method: 'PUT', url: `/api/lumi/memory/${item.id}`, headers: h.auth('u1'), payload: { text: 'La bodega abre a las 8' } })
    expect(fixed.statusCode).toBe(200)
    const next = fixed.json() as { id: string; version: number; previousId: string }
    expect(next).toMatchObject({ version: 2, previousId: item.id })
    const history = await h.app.inject({ method: 'GET', url: `/api/lumi/memory/${next.id}/history`, headers: h.auth('u1') })
    expect((history.json().items as Array<{ version: number }>).map((m) => m.version)).toEqual([2, 1])

    // Corregir una versión antigua no vale: ya no está activa.
    const stale = await h.app.inject({ method: 'PUT', url: `/api/lumi/memory/${item.id}`, headers: h.auth('u1'), payload: { text: 'La bodega abre a las 9' } })
    expect(stale.statusCode).toBe(404)

    const forgotten = await h.app.inject({ method: 'DELETE', url: `/api/lumi/memory/${next.id}`, headers: h.auth('u1') })
    expect(forgotten.json().status).toBe('forgotten')
    expect((await h.app.inject({ method: 'GET', url: '/api/lumi/memory', headers: h.auth('u1') })).json().items).toEqual([])
    expect((await h.app.inject({ method: 'GET', url: '/api/lumi/memory?status=all', headers: h.auth('u1') })).json().items).toHaveLength(2)
    expect((await h.app.inject({ method: 'GET', url: '/api/lumi/memory', headers: h.auth('u3') })).json().items).toEqual([])
  })

  it('rechaza tipos desconocidos, campos de más, textos vacíos e ids raros', async () => {
    const h = await routes({ u1: ADMIN })
    const post = (payload: unknown) => h.app.inject({ method: 'POST', url: '/api/lumi/memory', headers: h.auth('u1'), payload: payload as object })
    expect((await post({ kind: 'secret', text: 'algo largo' })).statusCode).toBe(400)
    expect((await post({ kind: 'fact', text: 'ok ok', userId: 'u2' })).statusCode).toBe(400)
    expect((await post({ kind: 'fact', text: '  ' })).statusCode).toBe(400)
    expect((await post({ kind: 'fact', text: 'x'.repeat(301) })).statusCode).toBe(400)
    expect((await h.app.inject({ method: 'DELETE', url: '/api/lumi/memory/nope', headers: h.auth('u1') })).statusCode).toBe(400)
  })
})
