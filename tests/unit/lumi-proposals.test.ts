import { describe, expect, it } from 'vitest'
import { MemoryPendingActions, PENDING_ACTION_TTL_MS } from '../../src/modules/lumi/actions/pending-action.js'
import {
  AutomationProposals,
  PROPOSAL_COOLDOWN_MS,
  PROPOSAL_TTL_MS,
  REVIEW_PROPOSAL,
} from '../../src/modules/lumi/automation/services/automation-proposals.js'
import { categoryOf, topicOf, type NotificationInput } from '../../src/modules/lumi/events/lumi-notifier.js'

const T0 = new Date('2026-11-28T15:00:00.000Z')
const DAY = 24 * 60 * 60_000

function harness(users: string[], withRoutine: string[] = []) {
  const approvals = new MemoryPendingActions()
  const routines = new Set(withRoutine)
  const created: Array<{ userId: string; time: string }> = []
  const notices: NotificationInput[] = []
  let now = T0
  const proposals = new AutomationProposals({
    approvals,
    candidates: async () => users,
    hasReviewRoutine: async (userId) => routines.has(userId),
    createReviewRoutine: async (userId, time) => {
      created.push({ userId, time })
      routines.add(userId)
    },
    notify: async (input) => {
      notices.push(input)
    },
    now: () => now,
  })
  return {
    approvals,
    proposals,
    created,
    notices,
    routines,
    advance: (ms: number) => {
      now = new Date(now.getTime() + ms)
    },
    at: () => now,
  }
}

describe('automatizaciones propuestas por Lumi', () => {
  it('propone la revisión diaria solo a quien no la tiene, como aprobación pendiente y con aviso', async () => {
    const h = harness(['u1', 'u2'], ['u2'])
    expect(await h.proposals.runOnce()).toEqual({ candidates: 2, proposed: 1 })
    const [item] = await h.approvals.list('u1', T0, { pendingOnly: true })
    expect(item).toMatchObject({ kind: 'create_automation', payload: { ...REVIEW_PROPOSAL }, status: 'pending', conversationId: null })
    expect(item!.expiresAt).toEqual(new Date(T0.getTime() + PROPOSAL_TTL_MS))
    expect(await h.approvals.list('u2', T0)).toEqual([])
    expect(h.created).toEqual([]) // no existe hasta aprobarla
    expect(h.notices).toHaveLength(1)
    expect(h.notices[0]!.data).toEqual({ approvalId: item!.id, executionId: `proposal:${item!.id}` })
    expect(categoryOf(h.notices[0]!.data)).toBe('initiatives')
    expect(topicOf(h.notices[0]!.data)).toBe(`approval:${item!.id}`)
  })

  it('no repite: ni con una pendiente, ni tras rechazarla, hasta pasado el plazo', async () => {
    const h = harness(['u1'])
    await h.proposals.runOnce()
    expect((await h.proposals.runOnce()).proposed).toBe(0)
    const [item] = await h.approvals.list('u1', h.at())
    expect(await h.proposals.resolve('u1', item!.id, 'rejected')).toContain('No te la volveré a proponer en 30 días')
    h.advance(10 * DAY)
    expect((await h.proposals.runOnce()).proposed).toBe(0)
    h.advance(PROPOSAL_COOLDOWN_MS)
    expect((await h.proposals.runOnce()).proposed).toBe(1)
    expect(h.created).toEqual([])
  })

  it('una propuesta caducada tampoco se repite enseguida y ya no se puede aprobar', async () => {
    const h = harness(['u1'])
    await h.proposals.runOnce()
    const [item] = await h.approvals.list('u1', h.at())
    h.advance(PROPOSAL_TTL_MS + 1)
    expect(await h.proposals.resolve('u1', item!.id, 'approved')).toBeNull()
    expect((await h.approvals.get('u1', item!.id, h.at()))?.status).toBe('expired')
    expect((await h.proposals.runOnce()).proposed).toBe(0)
  })

  it('aprobar crea la rutina una vez y guarda el resultado', async () => {
    const h = harness(['u1'])
    await h.proposals.runOnce()
    const [item] = await h.approvals.list('u1', h.at())
    expect(await h.proposals.resolve('u1', item!.id, 'approved')).toContain('creé tu revisión diaria')
    expect(h.created).toEqual([{ userId: 'u1', time: '08:00' }])
    expect(await h.proposals.resolve('u1', item!.id, 'approved')).toBeNull()
    expect(h.created).toHaveLength(1)
    expect(await h.approvals.get('u1', item!.id, h.at())).toMatchObject({ status: 'approved', via: 'api', outcome: { status: 'done' } })
    // Con la rutina creada ya no se vuelve a proponer.
    h.advance(PROPOSAL_COOLDOWN_MS + 1)
    expect((await h.proposals.runOnce()).proposed).toBe(0)
  })

  it('si mientras tanto la creó él mismo, no duplica; una propuesta fuera del catálogo no crea nada', async () => {
    const h = harness(['u1'])
    await h.proposals.runOnce()
    const [item] = await h.approvals.list('u1', h.at())
    h.routines.add('u1')
    expect(await h.proposals.resolve('u1', item!.id, 'approved')).toContain('Ya tienes')
    const odd = await h.approvals.put({
      userId: 'u2',
      kind: 'create_automation',
      payload: { proposal: 'otra', taskKind: 'reminder', time: '03:00' },
      summary: 'x',
      createdAt: h.at(),
      expiresAt: new Date(h.at().getTime() + DAY),
    })
    expect(await h.proposals.resolve('u2', odd.id, 'approved')).toContain('no es válida')
    expect(h.created).toEqual([])
  })
})

describe('aprobaciones: enlace con la conversación', () => {
  it('enlaza las recientes sin conversación del usuario, nunca las propuestas de Lumi ni las de otro', async () => {
    const store = new MemoryPendingActions()
    const put = (userId: string, kind: 'delete_routine' | 'create_automation', createdAt: Date) =>
      store.put({ userId, kind, payload: { taskId: 't' }, summary: 's', createdAt, expiresAt: new Date(createdAt.getTime() + PENDING_ACTION_TTL_MS) })
    const old = await put('u1', 'delete_routine', new Date(T0.getTime() - 10 * 60_000))
    const fresh = await store.put({ userId: 'u1', kind: 'desktop_action', payload: { plan: '{}' }, summary: 's', createdAt: T0, expiresAt: new Date(T0.getTime() + PENDING_ACTION_TTL_MS) })
    const proposal = await put('u1', 'create_automation', T0)
    const other = await store.put({ userId: 'u2', kind: 'desktop_action', payload: { plan: '{}' }, summary: 's', createdAt: T0, expiresAt: new Date(T0.getTime() + PENDING_ACTION_TTL_MS) })
    expect(await store.attachConversation('u1', 'conv-1', new Date(T0.getTime() - 2 * 60_000))).toBe(1)
    expect((await store.get('u1', fresh.id, T0))?.conversationId).toBe('conv-1')
    expect((await store.get('u1', old.id, T0))?.conversationId).toBeNull()
    expect((await store.get('u1', proposal.id, T0))?.conversationId).toBeNull()
    expect((await store.get('u2', other.id, T0))?.conversationId).toBeNull()
    // Ya enlazada: otro turno no la cambia.
    expect(await store.attachConversation('u1', 'conv-2', new Date(T0.getTime() - 2 * 60_000))).toBe(0)
  })

  it('hadRecent mira cualquier estado desde la fecha dada', async () => {
    const store = new MemoryPendingActions()
    expect(await store.hadRecent('u1', 'create_automation', T0)).toBe(false)
    const saved = await store.put({ userId: 'u1', kind: 'create_automation', payload: { a: '1' }, summary: 's', createdAt: T0, expiresAt: new Date(T0.getTime() + DAY) })
    await store.take('u1', 'create_automation', T0, saved.id, { decision: 'rejected' })
    expect(await store.hadRecent('u1', 'create_automation', T0)).toBe(true)
    expect(await store.hadRecent('u1', 'create_automation', new Date(T0.getTime() + 1))).toBe(false)
    expect(await store.hadRecent('u1', 'delete_routine', T0)).toBe(false)
  })
})
