import { describe, expect, it } from 'vitest'
import {
  cleanSummary,
  ConversationCompactor,
  extractPending,
  MemorySummaryStore,
  PENDING_CONTEXT_HEADER,
  SUMMARY_CONTEXT_HEADER,
  SUMMARY_MAX_CHARS,
  summaryContext,
} from '../../src/modules/lumi/conversation/compaction.js'
import { LumiConversationService } from '../../src/modules/lumi/conversation/conversation.service.js'
import { MemoryConversationStore, type StoredMessage } from '../../src/modules/lumi/conversation/conversation.store.js'
import { joinContext } from '../../src/modules/lumi/services/context-budget.js'

const NOW = new Date('2026-11-28T15:00:00.000Z')
const ID = '11111111-1111-4111-8111-111111111111'
const WINDOW = 4

const msg = (seq: number, role: 'user' | 'assistant', content: string): StoredMessage => ({
  seq,
  role,
  content,
  references: [],
  createdAt: NOW,
})

/** Conversación con `pairs` turnos; el turno `i` dice «tema i». */
async function seeded(pairs: number, overrides: Record<number, string> = {}) {
  const conversations = new MemoryConversationStore()
  await conversations.ensure('u1', ID, 'Prueba', NOW)
  for (let i = 1; i <= pairs; i++) {
    await conversations.appendExchange('u1', ID, { message: overrides[i] ?? `Pregunta sobre el tema ${i}`, answer: `Respuesta del tema ${i}`, references: [] }, NOW)
  }
  return conversations
}

function compactor(conversations: MemoryConversationStore, generate: (text: string) => Promise<string>) {
  const summaries = new MemorySummaryStore()
  const calls: string[] = []
  const c = new ConversationCompactor({
    conversations,
    summaries,
    generate: async (_u, _i, text) => {
      calls.push(text)
      return generate(text)
    },
    historyMessages: WINDOW,
    now: () => NOW,
  })
  return { c, summaries, calls }
}

describe('compromisos pendientes (reglas, sin modelo)', () => {
  it('saca los compromisos del administrador y las promesas de Lumi, tal como se dijeron', () => {
    const pending = extractPending([
      msg(1, 'user', 'Hola. Tengo que pagarle a Telas Ríos el saldo antes del viernes.'),
      msg(2, 'assistant', 'Entendido. Te aviso cuando llegue el pedido del proveedor.'),
      msg(3, 'user', '¿Cuántos pedidos hay hoy?'),
    ])
    expect(pending).toEqual([
      'Administrador: Tengo que pagarle a Telas Ríos el saldo antes del viernes.',
      'Lumi: Te aviso cuando llegue el pedido del proveedor.',
    ])
  })
})

describe('compactación de conversaciones', () => {
  it('no resume mientras lo que sale de la ventana no llega a un lote', async () => {
    // 4 turnos = 8 mensajes; ventana 4 → salen 4 (< lote de 6).
    const conversations = await seeded(4)
    const h = compactor(conversations, async () => '- resumen')
    expect(await h.c.compact('u1', ID)).toBe(false)
    expect(h.calls).toEqual([])
  })

  it('resume lo que sale de la ventana y conserva un compromiso aunque el modelo lo omita', async () => {
    const conversations = await seeded(6, { 1: 'Recuerda: tengo que llamar al contador antes del cierre de mes' })
    const h = compactor(conversations, async () => '- Se habló de los temas 1 a 4.')
    expect(await h.c.compact('u1', ID)).toBe(true)
    const saved = await h.summaries.get('u1', ID)
    expect(saved).toMatchObject({ throughSeq: 12 - WINDOW, version: 1, summary: '- Se habló de los temas 1 a 4.' })
    expect(saved!.pending).toEqual(['Administrador: Recuerda: tengo que llamar al contador antes del cierre de mes'])
    // Solo lo que salió de la ventana fue al modelo.
    expect(h.calls[0]).toContain('tema 4')
    expect(h.calls[0]).not.toContain('tema 5')
    const block = await h.c.contextFor('u1', ID)
    expect(block).toContain(SUMMARY_CONTEXT_HEADER)
    expect(block).toContain(PENDING_CONTEXT_HEADER)
    expect(block).toContain('llamar al contador')
  })

  it('es incremental: el siguiente resumen parte del anterior y los compromisos siguen', async () => {
    const conversations = await seeded(6, { 1: 'Tengo que llamar al contador antes del cierre de mes' })
    const h = compactor(conversations, async (text) => (text.includes('tema 7') ? '- Resumen 2' : '- Resumen 1'))
    await h.c.compact('u1', ID)
    for (let i = 7; i <= 9; i++) {
      await conversations.appendExchange('u1', ID, { message: `Pregunta sobre el tema ${i}`, answer: `Respuesta del tema ${i}`, references: [] }, NOW)
    }
    expect(await h.c.compact('u1', ID)).toBe(true)
    expect(h.calls[1]).toContain('Resumen anterior:\n- Resumen 1')
    const saved = await h.summaries.get('u1', ID)
    expect(saved).toMatchObject({ throughSeq: 18 - WINDOW, version: 2, summary: '- Resumen 2' })
    expect(saved!.pending).toEqual(['Administrador: Tengo que llamar al contador antes del cierre de mes'])
  })

  it('si la IA falla no se guarda nada y se reintenta después', async () => {
    const conversations = await seeded(6)
    let fail = true
    const h = compactor(conversations, async () => {
      if (fail) throw new Error('ollama down')
      return '- ok'
    })
    await expect(h.c.compact('u1', ID)).rejects.toThrow('ollama down')
    expect(await h.summaries.get('u1', ID)).toBeNull()
    fail = false
    expect(await h.c.compact('u1', ID)).toBe(true)
  })

  it('el almacén solo acepta resúmenes que avanzan y de su dueño', async () => {
    const store = new MemorySummaryStore()
    const base = { conversationId: ID, userId: 'u1', summary: 's', pending: [], version: 1, updatedAt: NOW }
    expect(await store.save({ ...base, throughSeq: 8 })).toBe(true)
    expect(await store.save({ ...base, throughSeq: 8 })).toBe(false)
    expect(await store.save({ ...base, throughSeq: 6 })).toBe(false)
    expect(await store.save({ ...base, userId: 'u2', throughSeq: 20 })).toBe(false)
    expect(await store.get('u2', ID)).toBeNull()
    await store.delete('u1', ID)
    expect(await store.get('u1', ID)).toBeNull()
  })

  it('limpia y acota lo que devuelve el modelo', () => {
    expect(cleanSummary('  - uno  \n\n\n-   dos ')).toBe('- uno\n- dos')
    expect(cleanSummary('x'.repeat(5000)).length).toBe(SUMMARY_MAX_CHARS)
    expect(summaryContext(null)).toBe('')
  })
})

describe('el resumen llega al modelo', () => {
  it('va delante del contexto del turno, solo en conversaciones existentes, y se borra con la conversación', async () => {
    const conversations = await seeded(6)
    const h = compactor(conversations, async () => '- resumen de la conversación')
    await h.c.compact('u1', ID)
    const contexts: Array<string | undefined> = []
    const assistant = {
      chat: async (_u: string, _m: string, _id: string, context?: string) => {
        contexts.push(context)
        return { conversationId: ID, model: 'm', response: 'ok', references: [] }
      },
    }
    const service = new LumiConversationService(conversations, assistant as never, () => NOW, WINDOW, null, h.c)
    await service.chat('u1', 'Siguiente pregunta', ID, 'Pantalla: pedidos')
    expect(contexts[0]).toContain(SUMMARY_CONTEXT_HEADER)
    expect(contexts[0]!.indexOf('resumen de la conversación')).toBeLessThan(contexts[0]!.indexOf('Pantalla: pedidos'))
    await service.chat('u1', 'Hola', undefined, 'Pantalla: pedidos')
    expect(contexts[1]).toBe('Pantalla: pedidos')
    await service.deleteConversation('u1', ID)
    expect(await h.summaries.get('u1', ID)).toBeNull()
  })

  it('el contexto combinado nunca pasa de 2000 caracteres y respeta el orden', () => {
    const out = joinContext('a'.repeat(900), 'b'.repeat(700), 'c'.repeat(1800))!
    expect(out.length).toBeLessThanOrEqual(2000)
    expect(out.startsWith('a'.repeat(900))).toBe(true)
    expect(out).toContain('b'.repeat(700))
    expect(joinContext(undefined, '', undefined)).toBeUndefined()
  })
})
