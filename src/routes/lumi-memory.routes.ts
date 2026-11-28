import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { AppContext } from '../app.context.js'
import { AppError } from '../common/errors/app.error.js'
import { PERMISSION_REGISTRY } from '../common/permissions/registry.js'
import { adminGuard } from '../modules/admin/middleware/admin-guard.js'
import type { AuthenticatedRequest } from '../modules/identity/middleware/auth.middleware.js'
import {
  MemoryLimitError,
  memoryCorrectSchema,
  memoryCreateSchema,
  type LumiMemory,
} from '../modules/lumi/memory/memory.js'

const listQuerySchema = z.object({ status: z.enum(['active', 'all']).default('active') }).strict()
const idSchema = z.string().regex(/^[a-f0-9]{24}$/)

export function memoryView(m: LumiMemory) {
  return {
    id: m.id,
    kind: m.kind,
    text: m.text,
    status: m.status,
    version: m.version,
    previousId: m.previousId,
    source: m.source,
    createdAt: m.createdAt.toISOString(),
    updatedAt: m.updatedAt.toISOString(),
  }
}

/**
 * Memoria de Lumi del usuario (Lumi 2.0, Fase 5.1): ver, añadir, corregir (nueva versión) y olvidar.
 * Solo los recuerdos propios (`admin.access` + `lumi.use`).
 */
export async function registerLumiMemoryRoutes(api: FastifyInstance, ctx: AppContext) {
  const { repos, services } = ctx
  const guard = adminGuard(repos.sessions, PERMISSION_REGISTRY.LUMI_USE, services.authorization)
  const memory = services.lumiMemory
  const userOf = (request: unknown) => (request as AuthenticatedRequest).auth.userId
  const idOf = (request: { params: unknown }) => {
    const id = idSchema.safeParse((request.params as { id?: unknown }).id)
    if (!id.success) throw AppError.badRequest('Invalid input')
    return id.data
  }
  const writeLimit = { rateLimit: { max: 30, timeWindow: 60_000 } }

  api.get('/lumi/memory', {
    preHandler: guard,
    schema: { tags: ['lumi'], summary: 'Lumi memories of the signed-in user' },
  }, async (request) => {
    const query = listQuerySchema.safeParse(request.query)
    if (!query.success) throw AppError.badRequest('Invalid input', query.error.flatten())
    const items = await memory.list(userOf(request), query.data.status === 'active')
    return { items: items.map(memoryView) }
  })

  api.post('/lumi/memory', { preHandler: guard, config: writeLimit, schema: { tags: ['lumi'], summary: 'Add a Lumi memory' } }, async (request, reply) => {
    const body = memoryCreateSchema.safeParse(request.body)
    if (!body.success) throw AppError.badRequest('Invalid input', body.error.flatten())
    try {
      const created = await memory.create(userOf(request), body.data.kind, body.data.text)
      return reply.status(201).send(memoryView(created))
    } catch (err) {
      if (err instanceof MemoryLimitError) throw new AppError(409, 'Llegaste al límite de 100 recuerdos activos', 'MEMORY_LIMIT')
      throw err
    }
  })

  api.put('/lumi/memory/:id', { preHandler: guard, config: writeLimit, schema: { tags: ['lumi'], summary: 'Correct a Lumi memory (new version)' } }, async (request) => {
    const id = idOf(request)
    const body = memoryCorrectSchema.safeParse(request.body)
    if (!body.success) throw AppError.badRequest('Invalid input', body.error.flatten())
    const next = await memory.correct(userOf(request), id, body.data.text, body.data.kind)
    if (!next) throw new AppError(404, 'Ese recuerdo no existe o ya no está activo', 'MEMORY_NOT_FOUND')
    return memoryView(next)
  })

  api.delete('/lumi/memory/:id', { preHandler: guard, config: writeLimit, schema: { tags: ['lumi'], summary: 'Forget a Lumi memory' } }, async (request) => {
    const forgotten = await memory.forget(userOf(request), idOf(request))
    if (!forgotten) throw new AppError(404, 'Ese recuerdo no existe o ya no está activo', 'MEMORY_NOT_FOUND')
    return memoryView(forgotten)
  })

  api.get('/lumi/memory/:id/history', { preHandler: guard, schema: { tags: ['lumi'], summary: 'Versions of a Lumi memory' } }, async (request) => {
    const items = await memory.history(userOf(request), idOf(request))
    if (!items.length) throw new AppError(404, 'Ese recuerdo no existe', 'MEMORY_NOT_FOUND')
    return { items: items.map(memoryView) }
  })
}
