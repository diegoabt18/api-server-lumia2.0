/**
 * «Posponer» avisos de Lumi (Fase 3.2) contra MongoDB real. Solo se ejecuta si MONGO_TEST_URI está
 * definida (nunca contra Atlas):
 *   MONGO_TEST_URI=mongodb://127.0.0.1:27018 npm run test:integration
 * Usa una base temporal que se borra al terminar.
 */
import { MongoClient, ObjectId, type Db } from 'mongodb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  LUMI_NOTIFICATION_TYPE,
  NotificationRepository,
} from '../../src/modules/notifications/infrastructure/notification.repository.js'

const uri = process.env.MONGO_TEST_URI
const describeIfDb = uri ? describe : describe.skip
const NOW = new Date('2026-11-28T15:00:00.000Z')
const MIN = 60_000

describeIfDb('avisos pospuestos en MongoDB', () => {
  let client: MongoClient
  let db: Db
  let repo: NotificationRepository

  beforeAll(async () => {
    client = await MongoClient.connect(uri!)
    db = client.db(`lumi_snooze_test_${Date.now()}`)
    repo = new NotificationRepository(db)
    await repo.ensureIndexes()
  })

  afterAll(async () => {
    await db?.dropDatabase()
    await client?.close()
  })

  async function insert(userId: string, patch: { read?: boolean; type?: string } = {}): Promise<string> {
    const _id = new ObjectId()
    await db.collection('notifications').insertOne({
      _id,
      userId,
      type: patch.type ?? LUMI_NOTIFICATION_TYPE,
      title: 't',
      message: 'm',
      read: patch.read ?? false,
      createdAt: NOW,
      data: { taskId: 't1' },
    })
    return _id.toHexString()
  }

  it('solo pospone avisos propios de Lumi sin leer', async () => {
    const own = await insert('u1')
    const read = await insert('u1', { read: true })
    const order = await insert('u1', { type: 'order' })
    expect(await repo.snooze('u1', own, new Date(NOW.getTime() + 15 * MIN))).toBe('snoozed')
    expect(await repo.snooze('u1', read, NOW)).toBe('already_read')
    expect(await repo.snooze('u1', order, NOW)).toBe('not_found')
    expect(await repo.snooze('u2', own, NOW)).toBe('not_found')
    expect(await repo.snooze('u1', 'nope', NOW)).toBe('not_found')
  })

  it('la reclamación es atómica: dos barridos a la vez no toman el mismo aviso', async () => {
    const ids = await Promise.all([insert('u3'), insert('u3'), insert('u3')])
    for (const id of ids) await repo.snooze('u3', id, new Date(NOW.getTime() - MIN))
    const [a, b] = await Promise.all([repo.claimDue(NOW, 10), repo.claimDue(NOW, 10)])
    const claimed = [...a, ...b].map((n) => n.id).filter((id) => ids.includes(id))
    expect(claimed.sort()).toEqual([...ids].sort())
    expect(new Set(claimed).size).toBe(ids.length)
    expect((await repo.claimDue(NOW, 10)).filter((n) => ids.includes(n.id))).toEqual([])
  })

  it('reprogramar vuelve a marcarlo para más tarde', async () => {
    const id = await insert('u4')
    await repo.snooze('u4', id, new Date(NOW.getTime() - MIN))
    expect((await repo.claimDue(NOW, 10)).map((n) => n.id)).toContain(id)
    await repo.reschedule(id, new Date(NOW.getTime() + 15 * MIN))
    expect((await repo.claimDue(NOW, 10)).map((n) => n.id)).not.toContain(id)
    expect((await repo.claimDue(new Date(NOW.getTime() + 15 * MIN), 10)).map((n) => n.id)).toContain(id)
  })
})
