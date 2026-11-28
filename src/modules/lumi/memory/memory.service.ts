import {
  classifyMemory,
  closestMemory,
  MEMORY_CORRECTION_SIMILARITY,
  MEMORY_KIND_LABELS,
  MEMORY_MATCH_SIMILARITY,
  MEMORY_TEXT_MAX,
  memoryContext,
  MemoryLimitError,
  memoryTextSchema,
  parseMemoryCommand,
  type LumiMemory,
  type MemoryKind,
  type MemoryStore,
} from './memory.js'

const LIMIT_TEXT = 'Ya tengo 100 recuerdos tuyos. Olvida alguno (o revísalos en Lumia Admin → Lumi → Memoria) y vuelve a pedírmelo.'

/**
 * Memoria de Lumi en el chat y en el panel (Fase 5.1). Las órdenes del chat se resuelven por reglas
 * antes del modelo; el modelo solo recibe los recuerdos activos como datos en el contexto.
 */
export class LumiMemoryService {
  constructor(
    private readonly store: MemoryStore,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Orden de memoria del chat («recuerda que…», «olvida…», «¿qué recuerdas?»), o null. */
  async handle(userId: string, message: string): Promise<string | null> {
    const cmd = parseMemoryCommand(message)
    if (!cmd) return null
    if (cmd.kind === 'list') return this.describe(userId)
    if (cmd.kind === 'forget') return this.forgetByText(userId, cmd.query)
    return this.remember(userId, cmd.text, message)
  }

  /** Bloque de recuerdos para el contexto del modelo ('' si no hay). */
  async contextFor(userId: string): Promise<string> {
    return memoryContext(await this.store.list(userId, { activeOnly: true }))
  }

  private async remember(userId: string, raw: string, phrase: string): Promise<string> {
    const parsed = memoryTextSchema.safeParse(raw)
    if (!parsed.success) return `Dímelo en una frase de 3 a ${MEMORY_TEXT_MAX} caracteres y lo recuerdo.`
    const text = parsed.data
    const kind = classifyMemory(text)
    const now = this.now()
    const source = { via: 'chat' as const, by: userId, phrase: phrase.trim().slice(0, MEMORY_TEXT_MAX), conversationId: null }
    const active = await this.store.list(userId, { activeOnly: true })
    // Lo mismo dicho de otra forma corrige lo que había: queda la versión anterior en el historial.
    const previous = closestMemory(active.filter((m) => m.kind === kind), text, MEMORY_CORRECTION_SIMILARITY)
    if (previous) {
      if (previous.text === text) return `Eso ya lo recuerdo: «${text}».`
      const next = await this.store.correct(userId, previous.id, { text, kind, source }, now)
      if (next) return `Actualicé lo que recordaba. Antes: «${previous.text}». Ahora: «${text}».`
    }
    try {
      await this.store.create({ userId, kind, text, source, createdAt: now })
    } catch (err) {
      if (err instanceof MemoryLimitError) return LIMIT_TEXT
      throw err
    }
    return `Lo recordaré (${MEMORY_KIND_LABELS[kind]}): «${text}».`
  }

  private async forgetByText(userId: string, query: string): Promise<string> {
    const active = await this.store.list(userId, { activeOnly: true })
    const target = closestMemory(active, query, MEMORY_MATCH_SIMILARITY)
    if (!target) return 'No encontré nada parecido en lo que recuerdo. Pregúntame «¿qué recuerdas de mí?» para verlo.'
    await this.store.forget(userId, target.id, this.now())
    return `Olvidé: «${target.text}».`
  }

  private async describe(userId: string): Promise<string> {
    const active = await this.store.list(userId, { activeOnly: true, limit: 20 })
    if (!active.length) return 'Aún no recuerdo nada tuyo. Dime «recuerda que…» y lo guardo.'
    const lines = active.map((m) => `- ${m.text} (${MEMORY_KIND_LABELS[m.kind]})`)
    return `Esto es lo que recuerdo de ti:\n${lines.join('\n')}\n\nPuedes decirme «olvida…» o revisarlo en Lumia Admin → Lumi → Memoria.`
  }

  // ─── Panel ──────────────────────────────────────────────────────────────

  list(userId: string, activeOnly: boolean): Promise<LumiMemory[]> {
    return this.store.list(userId, { activeOnly })
  }

  async create(userId: string, kind: MemoryKind, text: string): Promise<LumiMemory> {
    return this.store.create({ userId, kind, text, source: { via: 'panel', by: userId, phrase: null, conversationId: null }, createdAt: this.now() })
  }

  correct(userId: string, id: string, text: string, kind: MemoryKind | undefined): Promise<LumiMemory | null> {
    return this.store.get(userId, id).then((current) =>
      current
        ? this.store.correct(
            userId,
            id,
            { text, kind: kind ?? current.kind, source: { via: 'panel', by: userId, phrase: null, conversationId: null } },
            this.now(),
          )
        : null,
    )
  }

  forget(userId: string, id: string): Promise<LumiMemory | null> {
    return this.store.forget(userId, id, this.now())
  }

  history(userId: string, id: string): Promise<LumiMemory[]> {
    return this.store.history(userId, id)
  }

  attachConversation(userId: string, conversationId: string, since: Date): Promise<number> {
    return this.store.attachConversation(userId, conversationId, since)
  }
}
