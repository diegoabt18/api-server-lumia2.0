/**
 * Objetivos de Lumi (`lumi_goals`) contra MongoDB real. Solo se ejecuta si MONGO_TEST_URI está definida
 * (nunca contra Atlas):
 *   MONGO_TEST_URI=mongodb://127.0.0.1:27018 npm run test:integration
 * Usa una base temporal que se borra al terminar.
 */
import { MongoClient, type Db } from 'mongodb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { GOAL_ACTIVE_LIMIT, GoalLimitError, MongoGoalStore, type NewGoal } from '../../src/modules/lumi/goals/goal.js'

const uri = process.env.MONGO_TEST_URI
const describeIfDb = uri ? describe : describe.skip
const NOW = new Date('2026-11-28T15:00:00.000Z')

const goal = (userId: string, title: string): NewGoal => ({
  userId,
  title,
  description: null,
  dueDate: '2026-12-31',
  status: 'active',
  steps: [],
  events: [{ at: NOW, type: 'created', text: title }],
  evaluation: null,
  lastProgressAt: NOW,
  lastNudgeAt: null,
  createdAt: NOW,
})

describeIfDb('objetivos de Lumi en MongoDB', () => {
  let client: MongoClient
  let db: Db
  let store: MongoGoalStore

  beforeAll(async () => {
    client = await MongoClient.connect(uri!)
    db = client.db(`lumi_goals_test_${Date.now()}`)
    store = new MongoGoalStore(db)
    await store.ensureIndexes()
  })

  afterAll(async () => {
    await db.dropDatabase()
    await client.close()
  })

  it('reemplazo optimista por rev y aislamiento por usuario', async () => {
    const created = await store.create(goal('u1', 'Subir ventas'))
    expect(created.rev).toBe(1)
    const saved = await store.replace({ ...created, title: 'Subir ventas en diciembre' }, NOW)
    expect(saved).toMatchObject({ rev: 2, title: 'Subir ventas en diciembre' })
    expect(await store.replace({ ...created, title: 'viejo' }, NOW)).toBeNull()
    expect(await store.replace({ ...saved!, userId: 'u2' }, NOW)).toBeNull()
    expect(await store.get('u2', created.id)).toBeNull()
    expect((await store.get('u1', created.id))!.title).toBe('Subir ventas en diciembre')
  })

  it('límite de objetivos activos y listado de activos para la revisión', async () => {
    for (let i = 0; i < GOAL_ACTIVE_LIMIT; i++) await store.create(goal('u3', `Objetivo ${i}`))
    await expect(store.create(goal('u3', 'Uno más'))).rejects.toBeInstanceOf(GoalLimitError)
    expect((await store.list('u3', { activeOnly: true })).length).toBe(GOAL_ACTIVE_LIMIT)
    expect((await store.listActive(500)).length).toBeGreaterThanOrEqual(GOAL_ACTIVE_LIMIT)
  })
})
