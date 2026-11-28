import type { PendingAction, PendingActionStore } from '../../actions/pending-action.js'
import type { NotificationInput } from '../../events/lumi-notifier.js'

/**
 * Automatizaciones que Lumi propone por su cuenta (Lumi 2.0, Fase 4.3). Una propuesta es una
 * aprobación `create_automation` en `lumi_approvals`: hasta que el usuario la aprueba, la
 * automatización no existe (estado «propuesta»). Reglas:
 *  - Los parámetros son cerrados (tipo y hora fijos del catálogo de propuestas, nunca texto del modelo)
 *    y quedan ligados por el hash de la aprobación.
 *  - Una propuesta vive `PROPOSAL_TTL_MS`. Rechazada, caducada o aprobada, no se repite en
 *    `PROPOSAL_COOLDOWN_MS`.
 *  - Aprobarla crea la rutina con el gestor de tareas de siempre (mismo límite de tareas abiertas).
 *
 * Hoy hay una propuesta: la revisión diaria de iniciativas. Sin ella el motor de iniciativas no
 * trabaja para ese usuario (solo recorre a quien la tiene), así que es la que más valor da.
 */

export const PROPOSAL_TTL_MS = 7 * 24 * 60 * 60_000
export const PROPOSAL_COOLDOWN_MS = 30 * 24 * 60 * 60_000

export const REVIEW_PROPOSAL = {
  proposal: 'initiative_review_daily',
  taskKind: 'initiative_review',
  time: '08:00',
} as const

export interface AutomationProposalDeps {
  approvals: PendingActionStore
  /** Usuarios activos de Lumi que pueden recibirla (permisos ya comprobados). */
  candidates(): Promise<string[]>
  hasReviewRoutine(userId: string): Promise<boolean>
  createReviewRoutine(userId: string, time: string): Promise<void>
  notify(input: NotificationInput): Promise<void>
  now?: () => Date
}

export interface ProposalRunSummary {
  candidates: number
  proposed: number
}

const SUMMARY = 'crear la revisión diaria de iniciativas a las 8:00 a. m.'

export class AutomationProposals {
  constructor(private readonly deps: AutomationProposalDeps) {}

  private now(): Date {
    return this.deps.now?.() ?? new Date()
  }

  /** Propone la revisión diaria a quien no la tiene ni la tuvo propuesta hace poco. */
  async runOnce(): Promise<ProposalRunSummary> {
    const users = await this.deps.candidates()
    const summary: ProposalRunSummary = { candidates: users.length, proposed: 0 }
    for (const userId of users) {
      const now = this.now()
      if (await this.deps.hasReviewRoutine(userId)) continue
      if (await this.deps.approvals.hadRecent(userId, 'create_automation', new Date(now.getTime() - PROPOSAL_COOLDOWN_MS))) continue
      const saved = await this.deps.approvals.put({
        userId,
        kind: 'create_automation',
        payload: { ...REVIEW_PROPOSAL },
        summary: SUMMARY,
        createdAt: now,
        expiresAt: new Date(now.getTime() + PROPOSAL_TTL_MS),
      })
      summary.proposed += 1
      await this.deps.notify({
        userId,
        title: 'Lumi propone una revisión diaria',
        message:
          'Puedo revisar cada día a las 8:00 a. m. el stock bajo, los pedidos sin despachar y las rutinas que fallan, y avisarte. ' +
          'No lo haré sin tu permiso: apruébalo o recházalo en Lumia Admin → Lumi → Aprobaciones.',
        // Sale por «Iniciativas de Lumi»; el id evita guardarlo dos veces.
        data: { approvalId: saved.id, executionId: `proposal:${saved.id}` },
      })
    }
    return summary
  }

  /** Resuelve una propuesta (API de aprobaciones). null si ya no está pendiente. */
  async resolve(userId: string, id: string, decision: 'approved' | 'rejected'): Promise<string | null> {
    const action = await this.deps.approvals.take(userId, 'create_automation', this.now(), id, { decision, via: 'api' })
    if (!action) return null
    if (decision === 'rejected') return 'De acuerdo, no la creo. No te la volveré a proponer en 30 días.'
    const text = await this.create(userId, action).catch(async (err: unknown) => {
      await this.deps.approvals.settle(action.id, { status: 'error', text: 'No se pudo crear la rutina.' }).catch(() => undefined)
      throw err
    })
    await this.deps.approvals.settle(action.id, { status: 'done', text })
    return text
  }

  private async create(userId: string, action: PendingAction): Promise<string> {
    const p = action.payload
    // Solo propuestas del catálogo: lo aprobado debe ser exactamente una de ellas.
    if (p.proposal !== REVIEW_PROPOSAL.proposal || p.taskKind !== REVIEW_PROPOSAL.taskKind || p.time !== REVIEW_PROPOSAL.time) {
      return 'Esa propuesta no es válida; no creé nada.'
    }
    if (await this.deps.hasReviewRoutine(userId)) return 'Ya tienes una revisión diaria de iniciativas; no creé otra.'
    await this.deps.createReviewRoutine(userId, p.time)
    return 'Listo: creé tu revisión diaria de iniciativas. Te avisaré todos los días a las 8:00 a. m.'
  }
}
