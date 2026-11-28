/**
 * Memoria de Lumi (`lumi_memory`) contra MongoDB real. Solo se ejecuta si MONGO_TEST_URI está definida
 * (nunca contra Atlas):
 *   MONGO_TEST_URI=mongodb://127.0.0.1:27018 npm run test:integration
 * Usa una base temporal que se borra al terminar.
 */
import { MongoClient, type Db } from 'mongodb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MongoMemoryStore } from '../../src/modules/lumi/memory/memory.js'

const uri = process.env.MONGO_TEST_URI
const describeIfDb = uri ? describe : describe.skip
const NOW = new Date('2026-11-28T15:00:00.000Z')
const chat = { via: 'chat' as const, by: 'u1', phrase: 'Recuerda que…', conversationId: null }

describeIfDb('memoria de Lumi en MongoDB', () => {
  let client: MongoClient
  let db: Db
  let store: MongoMemoryStore

  beforeAll(async () => {
    client = await MongoClient.connect(uri!)
    db = client.db(`lumi_memory_test_${Date.now()}`)
    store = new MongoMemoryStore(db)
    await store.ensureIndexes()
  })

  afterAll(async () => {
    await db.dropDatabase()
    await client.close()
  })

  it('corregir deja la versión anterior en el historial; olvidar deja constancia', async () => {
    const first = await store.create({ userId: 'u1', kind: 'preference', text: 'Reportes por la mañana', source: chat, createdAt: NOW })
    const second = await store.correct('u1', first.id, { text: 'Reportes por la tarde', kind: 'preference', source: chat }, NOW)
    expect(second).toMatchObject({ version: 2, previousId: first.id, status: 'active' })
    expect(await store.correct('u1', first.id, { text: 'otra', kind: 'preference', source: chat }, NOW)).toBeNull()
    expect((await store.history('u1', second!.id)).map((m) => [m.version, m.status])).toEqual([
      [2, 'active'],
      [1, 'superseded'],
    ])
    await store.forget('u1', second!.id, NOW)
    expect(await store.list('u1', { activeOnly: true })).toEqual([])
    expect(await store.list('u1')).toHaveLength(2)
    expect(await store.get('u2', first.id)).toBeNull()
  })

  it('enlaza la conversación solo en los del chat sin enlazar', async () => {
    await store.create({ userId: 'u3', kind: 'fact', text: 'Dato del chat', source: { ...chat, by: 'u3' }, createdAt: NOW })
    await store.create({ userId: 'u3', kind: 'fact', text: 'Dato del panel', source: { via: 'panel', by: 'u3', phrase: null, conversationId: null }, createdAt: NOW })
    expect(await store.attachConversation('u3', 'conv-1', new Date(NOW.getTime() - 60_000))).toBe(1)
  })
})
