/**
 * Aprobaciones de Lumi (`lumi_approvals`) contra MongoDB real. Solo se ejecuta si MONGO_TEST_URI está
 * definida (nunca contra Atlas):
 *   MONGO_TEST_URI=mongodb://127.0.0.1:27018 npm run test:integration
 * Usa una base temporal que se borra al terminar.
 */
import { MongoClient, type Db } from 'mongodb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MongoPendingActions, PENDING_ACTION_TTL_MS } from '../../src/modules/lumi/actions/pending-action.js'

const uri = process.env.MONGO_TEST_URI
const describeIfDb = uri ? describe : describe.skip
const NOW = new Date('2026-11-28T15:00:00.000Z')

describeIfDb('aprobaciones de Lumi en MongoDB', () => {
  let client: MongoClient
  let db: Db
  let store: MongoPendingActions

  const put = (userId: string, taskId: string) =>
    store.put({
      userId,
      kind: 'delete_routine',
      payload: { taskId },
      summary: 'Eliminar',
      createdAt: NOW,
      expiresAt: new Date(NOW.getTime() + PENDING_ACTION_TTL_MS),
    })

  beforeAll(async () => {
    client = await MongoClient.connect(uri!)
    db = client.db(`lumi_approvals_test_${Date.now()}`)
    store = new MongoPendingActions(db)
    await store.ensureIndexes()
  })

  afterAll(async () => {
    await db.dropDatabase()
    await client.close()
  })

  it('una sola pendiente por usuario y tipo; la anterior queda como superseded', async () => {
    const a = await put('u1', 't1')
    const b = await put('u1', 't2')
    expect((await store.get('u1', a.id, NOW))?.status).toBe('superseded')
    expect((await store.list('u1', NOW, { pendingOnly: true })).map((r) => r.id)).toEqual([b.id])
  })

  it('dos respuestas a la vez: solo una resuelve', async () => {
    const saved = await put('u2', 't1')
    const results = await Promise.all([
      store.take('u2', 'delete_routine', NOW, saved.id),
      store.take('u2', 'delete_routine', NOW, saved.id),
    ])
    expect(results.filter(Boolean)).toHaveLength(1)
    await store.settle(saved.id, { status: 'done', text: 'ok', executionId: 'e1' })
    expect(await store.get('u2', saved.id, NOW)).toMatchObject({ status: 'approved', outcome: { executionId: 'e1' } })
  })

  it('enlaza con la conversación solo las recientes sin enlazar, nunca las propuestas de Lumi', async () => {
    const asked = await put('u4', 't1')
    const proposal = await store.put({
      userId: 'u4',
      kind: 'create_automation',
      payload: { proposal: 'initiative_review_daily' },
      summary: 'Propuesta',
      createdAt: NOW,
      expiresAt: new Date(NOW.getTime() + PENDING_ACTION_TTL_MS),
    })
    expect(await store.attachConversation('u4', 'conv-1', new Date(NOW.getTime() - 60_000))).toBe(1)
    expect((await store.get('u4', asked.id, NOW))?.conversationId).toBe('conv-1')
    expect((await store.get('u4', proposal.id, NOW))?.conversationId).toBeNull()
    expect(await store.hadRecent('u4', 'create_automation', NOW)).toBe(true)
    expect(await store.hadRecent('u4', 'create_automation', new Date(NOW.getTime() + 1))).toBe(false)
  })

  it('caducada: no se aprueba y se lista como expired', async () => {
    const saved = await put('u3', 't1')
    const after = new Date(NOW.getTime() + PENDING_ACTION_TTL_MS + 1)
    expect(await store.take('u3', 'delete_routine', after)).toBeNull()
    expect((await store.get('u3', saved.id, after))?.status).toBe('expired')
  })
})
