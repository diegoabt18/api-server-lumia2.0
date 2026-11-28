/**
 * Resúmenes de conversaciones (`lumi_conversation_summaries`) contra MongoDB real. Solo se ejecuta si
 * MONGO_TEST_URI está definida (nunca contra Atlas):
 *   MONGO_TEST_URI=mongodb://127.0.0.1:27018 npm run test:integration
 */
import { MongoClient, type Db } from 'mongodb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MongoSummaryStore } from '../../src/modules/lumi/conversation/compaction.js'

const uri = process.env.MONGO_TEST_URI
const describeIfDb = uri ? describe : describe.skip
const NOW = new Date('2026-11-28T15:00:00.000Z')

describeIfDb('resúmenes de conversaciones en MongoDB', () => {
  let client: MongoClient
  let db: Db
  let store: MongoSummaryStore

  beforeAll(async () => {
    client = await MongoClient.connect(uri!)
    db = client.db(`lumi_summaries_test_${Date.now()}`)
    store = new MongoSummaryStore(db)
    await store.ensureIndexes()
  })

  afterAll(async () => {
    await db.dropDatabase()
    await client.close()
  })

  it('solo guarda resúmenes que avanzan y de su dueño', async () => {
    const base = { conversationId: 'c1', userId: 'u1', summary: 's', pending: ['x'], version: 1, updatedAt: NOW }
    expect(await store.save({ ...base, throughSeq: 8 })).toBe(true)
    expect(await store.save({ ...base, throughSeq: 8 })).toBe(false)
    expect(await store.save({ ...base, throughSeq: 14, version: 2 })).toBe(true)
    expect(await store.save({ ...base, userId: 'u2', throughSeq: 30 })).toBe(false)
    expect(await store.get('u1', 'c1')).toMatchObject({ throughSeq: 14, version: 2, pending: ['x'] })
    expect(await store.get('u2', 'c1')).toBeNull()
    await store.delete('u1', 'c1')
    expect(await store.get('u1', 'c1')).toBeNull()
  })
})
