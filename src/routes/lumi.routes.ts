import { ConversationCompactor } from '../modules/lumi/conversation/compaction.js'
import { CONVERSATION_HISTORY_MESSAGES } from '../modules/lumi/conversation/conversation.service.js'
import { joinContext } from '../modules/lumi/services/context-budget.js'
import { registerLumiApprovalRoutes } from './lumi-approvals.routes.js'
import { randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { AppContext } from '../app.context.js'
import { playMusicSelection, resolveDesktopReply, runMusicControl } from '../modules/lumi/tools/desktop.tools.js'
import { DESKTOP_OPERATIONS } from '../modules/lumi/desktop-agent/domain/operations.js'
import type { MusicControl } from '../modules/lumi/music/music-control.js'
import { AppError } from '../common/errors/app.error.js'
import { PERMISSION_REGISTRY, hasPermission } from '../common/permissions/registry.js'
import { adminGuard } from '../modules/admin/middleware/admin-guard.js'
import type { AuthenticatedRequest } from '../modules/identity/middleware/auth.middleware.js'
import type { LumiPresenceState } from '../modules/lumi/session/session.protocol.js'
import { LumiConversationService } from '../modules/lumi/conversation/conversation.service.js'
import {
  LumiAssistantClient,
  type LumiSelectRequest,
  type LumiStreamEvent,
} from '../modules/lumi/infrastructure/lumi-assistant.client.js'
import { MusicCandidatesStore } from '../modules/lumi/music/candidates-store.js'
import { selectMusicCandidate } from '../modules/lumi/music/music-selection.js'
import { type LumiMode, resolveLumiModes } from '../modules/lumi/services/lumi-intent-router.js'
import { DEFAULT_AUTOMATION_TIMEZONE } from '../modules/lumi/automation/domain/schedule.js'
import { capabilitiesFor, runTool, type ToolMatch } from '../modules/lumi/tools/catalog.js'
import type { LumiEntityRef, LumiMusicSelection } from '../modules/lumi/tools/tool.types.js'
import type { LumiReference } from '../modules/lumi/references/lumi-references.js'
import { missingCapabilityReply } from '../modules/lumi/selector/lumi-selector.js'
import { planLumiTurn, type TurnPlan } from '../modules/lumi/turn/turn-plan.js'
import { sampleFromTrace, type TurnSample } from '../modules/lumi/metrics/turn-metrics.js'
import { createLumiToolDeps } from '../modules/lumi/tools/tool-adapters.js'
import {
  buildAssistRequest,
  lumiProductAssistSchema,
  sanitizeSuggestion,
} from '../modules/lumi/services/lumi-product-assist.js'
import {
  LUMI_CONTEXT_MAX_CHARS,
  type LumiContextInput,
  summarizeAnalyticsContext,
  summarizeBannersContext,
  summarizeCategoriesContext,
  summarizeDashboardContext,
  summarizeInventoryContext,
  summarizeOrderContext,
  summarizePageContext,
  summarizeProductContext,
  summarizeProductListContext,
  summarizeProductionContext,
  summarizePromotionsContext,
  summarizeSubcategoriesContext,
} from '../modules/lumi/services/lumi-context.js'
import {
  lumiChatBodySchema,
  lumiConversationParamsSchema,
  lumiListQuerySchema,
  lumiMusicSelectionBodySchema,
  lumiMusicSelectionParamsSchema,
  lumiProductParamsSchema,
  lumiUsageQuerySchema,
} from '../modules/lumi/schemas/lumi.schema.js'

/**
 * Asistente Lumi para administradores. El servidor autoriza (admin.access + lumi.use),
 * identifica al usuario y reenvía la petición a ia-asistente con su identificador.
 * El navegador nunca recibe la URL ni la clave de ia-asistente.
 */

/** Recuerdos primero (acotados) y después el contexto de la pantalla, sin pasar del límite. */
export function withMemory(memory: string, page: string | undefined): string | undefined {
  return joinContext(memory, page)
}

/** Margen para enlazar una aprobación con el turno que la pidió (se guarda en el mismo turno). */
const APPROVAL_LINK_WINDOW_MS = 2 * 60_000

export async function registerLumiRoutes(api: FastifyInstance, ctx: AppContext) {
  const { env } = ctx
  const g = (permission: (typeof PERMISSION_REGISTRY)[keyof typeof PERMISSION_REGISTRY]) =>
    adminGuard(ctx.repos.sessions, permission, ctx.services.authorization)

  const client =
    env.LUMI_ASSISTANT_URL && env.LUMI_ASSISTANT_API_KEY
      ? new LumiAssistantClient({
          baseUrl: env.LUMI_ASSISTANT_URL.replace(/\/+$/, ''),
          apiKey: env.LUMI_ASSISTANT_API_KEY,
          timeoutMs: env.LUMI_ASSISTANT_TIMEOUT_MS,
        })
      : null

  /** Selector de la etapa 2, o null si está desactivado o el asistente no está configurado. */
  const selectFn =
    env.LUMI_SELECTOR_ENABLED && client
      ? (userId: string, payload: LumiSelectRequest) => client.select(userId, payload, env.LUMI_SELECTOR_TIMEOUT_MS)
      : null

  /** Búsquedas de música esperando la elección del usuario (Redis, o memoria sin Redis). */
  const musicCandidatesStore = new MusicCandidatesStore(ctx.redis.getClient() ?? null)

  /** Evento del chat con los candidatos: sin `ref`, `label` ni `url`, que solo usa el Server. */
  const musicCandidatesEvent = (
    selection: LumiMusicSelection,
    conversationId: string,
  ): Extract<LumiStreamEvent, { type: 'music_candidates' }> => ({
    type: 'music_candidates',
    conversationId,
    queryId: selection.queryId,
    query: selection.query,
    deviceId: selection.deviceId,
    candidates: selection.candidates.map(
      ({ ref: _ref, label: _label, url: _url, videoId: _videoId, ...candidate }) => candidate,
    ),
    expiresAt: selection.expiresAt,
  })

  /** La tarjeta queda ligada a la conversación ya guardada; otra conversación no puede usarla. */
  const bindMusicSelection = (request: FastifyRequest, selection: LumiMusicSelection, conversationId: string) =>
    musicCandidatesStore
      .attachConversation(userIdOf(request), selection.queryId, conversationId)
      .catch((err) => request.log.warn({ err }, 'Lumi music selection not bound to its conversation'))

  /** Historial en el Server (MongoDB); la IA Assistant solo interpreta y genera. */
  const conversations = new LumiConversationService(
    ctx.services.lumiConversations,
    client,
    undefined,
    undefined,
    ctx.services.lumiSession,
    // Compactación (Fase 5.2): lo que sale de la ventana se resume con la IA Assistant.
    new ConversationCompactor({
      conversations: ctx.services.lumiConversations,
      summaries: ctx.services.lumiSummaries,
      generate: client
        ? async (userId, instructions, text, maxTokens) =>
            (await client.generate(userId, instructions, text, maxTokens, 0.2)).text
        : null,
      historyMessages: CONVERSATION_HISTORY_MESSAGES,
      onError: (err) => ctx.logger.warn({ err }, 'Lumi conversation compaction failed'),
    }),
  )

  const requireClient = (): LumiAssistantClient => {
    if (!client)
      throw new AppError(503, 'El asistente Lumi no está configurado', 'LUMI_NOT_CONFIGURED')
    return client
  }

  const userIdOf = (request: unknown): string => (request as AuthenticatedRequest).auth.userId

  /** Presencia de los turnos que no pasan por el modelo (herramientas y confirmaciones del equipo). */
  const publishPresence = (request: FastifyRequest, state: LumiPresenceState, conversationId: string | null) =>
    ctx.services.lumiSession.publish(userIdOf(request), {
      type: 'presence',
      state,
      conversationId,
      at: new Date().toISOString(),
    })

  /**
   * Auditoría (Fase 4.3): la aprobación que pidió este turno queda enlazada con su conversación. El
   * turno se guarda justo después de crearla, así que basta mirar los últimos segundos.
   */
  const linkApprovals = (request: FastifyRequest, conversationId: string) => {
    const since = new Date(Date.now() - APPROVAL_LINK_WINDOW_MS)
    void ctx.services.lumiApprovals
      .attachConversation(userIdOf(request), conversationId, since)
      .catch((err) => request.log.warn({ err }, 'Lumi approval not linked to its conversation'))
    // Los recuerdos guardados desde el chat también llevan su conversación (procedencia, Fase 5.1).
    void ctx.services.lumiMemory
      .attachConversation(userIdOf(request), conversationId, since)
      .catch((err) => request.log.warn({ err }, 'Lumi memory not linked to its conversation'))
  }

  /**
   * Guarda en el historial un turno resuelto por reglas (recordatorios), sin llamar al modelo, y
   * devuelve el id de la conversación.
   */
  const saveAutomatedTurn = async (
    request: FastifyRequest,
    message: string,
    answer: string,
    conversationId: string | undefined,
  ): Promise<string> => {
    try {
      const saved = (await conversations.recordExchange(userIdOf(request), message, answer, conversationId)).conversationId
      linkApprovals(request, saved)
      return saved
    } catch (err) {
      request.log.warn({ err }, 'Lumi automated turn not saved')
      return conversationId ?? randomUUID()
    }
  }

  const keysOf = (request: unknown) => (request as AuthenticatedRequest).permissionKeys ?? []
  const timezone = DEFAULT_AUTOMATION_TIMEZONE
  const toolDeps = createLumiToolDeps({
    orders: ctx.repos.orders,
    products: ctx.repos.products,
    categories: ctx.repos.categories,
    notifications: ctx.repos.notifications,
    initiatives: ctx.services.lumiInitiatives,
    // Equipos de escritorio (Lumia Desktop Agent). Sin DESKTOP_AGENT_ENABLED: «no activado».
    desktop: ctx.services.desktopAgent?.lumiPort,
  })

  const toolContext = (request: FastifyRequest) => ({
    userId: userIdOf(request),
    permissionKeys: keysOf(request),
    now: new Date(),
    timezone,
    deps: toolDeps,
    log: request.log,
  })

  /**
   * Respuestas de confirmación del equipo («sí», «sí, no vuelvas a preguntar», «no») antes que las
   * de recordatorios: cada una solo actúa si tiene su propia acción pendiente.
   */
  const commandReply = async (
    request: FastifyRequest,
    message: string,
    confirmationId?: string,
    conversationId?: string,
  ): Promise<{ text: string; musicSelection?: LumiMusicSelection } | null> => {
    const desktop = await resolveDesktopReply(toolContext(request), message, confirmationId)
    if (desktop) {
      // La acción pendiente se resolvió (o ya no existía): Lumi deja de esperar la aprobación.
      publishPresence(request, 'idle', conversationId ?? null)
      return desktop
    }
    // Memoria (Fase 5.1): «recuerda que…» sin fecha ni hora, «olvida…», «¿qué recuerdas?».
    const remembered = await ctx.services.lumiMemory.handle(userIdOf(request), message)
    if (remembered !== null) return { text: remembered }
    // Objetivos (Fase 6.1): «¿cómo van mis objetivos?», por reglas y sin modelo.
    const goals = await ctx.services.lumiGoals.handle(userIdOf(request), message)
    if (goals !== null) return { text: goals }
    const text = await ctx.services.lumiCommands.handle(userIdOf(request), message)
    return text === null ? null : { text }
  }

  const executeTool = (request: FastifyRequest, match: ToolMatch) =>
    runTool(match, {
      userId: userIdOf(request),
      permissionKeys: keysOf(request),
      now: new Date(),
      timezone,
      deps: toolDeps,
    })

  const toolEvent = (match: ToolMatch, rows: number): LumiStreamEvent => ({
    type: 'tool',
    name: match.tool.name,
    label: match.tool.label,
    rows,
    denied: match.denied,
  })

  /**
   * Turno resuelto por una herramienta: la respuesta son los datos leídos, con texto determinista.
   * No llama al modelo. El turno se guarda en el historial igual que uno del modelo.
   */
  async function* toolTurnStream(
    request: FastifyRequest,
    matches: ToolMatch[],
    message: string,
    conversationId: string | undefined,
  ): AsyncGenerator<LumiStreamEvent> {
    const texts: string[] = []
    const references: LumiReference[] = []
    let entity: LumiEntityRef | undefined
    let musicSelection: LumiMusicSelection | undefined
    let awaitingApproval = false
    // Sin guardar el turno (la herramienta falló), la presencia termina en «error».
    let finalState: LumiPresenceState = 'error'
    let finalConversation = conversationId ?? null
    publishPresence(request, 'working', finalConversation)
    try {
      for (const match of matches) {
        const result = await executeTool(request, match)
        yield toolEvent(match, result.rows)
        if (result.musicSelection) {
          await musicCandidatesStore.store(userIdOf(request), result.musicSelection)
          musicSelection = result.musicSelection
        }
        // Música: el estado real del reproductor, para que el chat muestre el reproductor.
        if (result.music) yield { type: 'music', state: result.music }
        // Equipo: la acción espera respuesta; el chat la muestra con botones.
        if (result.confirmation) {
          awaitingApproval = true
          yield { type: 'confirmation', ...result.confirmation }
        }
        texts.push(result.text)
        references.push(...(result.references ?? []))
        entity = result.entity ?? entity
      }
      const text = texts.join('\n\n')
      // Las referencias salen de los datos leídos (ids reales) y se guardan con la respuesta.
      const saved = await conversations.recordExchange(userIdOf(request), message, text, conversationId, references)
      finalConversation = saved.conversationId
      if (awaitingApproval) linkApprovals(request, saved.conversationId)
      finalState = awaitingApproval ? 'waiting_approval' : 'idle'
      // Context Manager: la entidad de la respuesta queda activa para el turno siguiente.
      if (entity) {
        await ctx.services.lumiActiveEntities
          .set(userIdOf(request), saved.conversationId, entity, new Date())
          .catch((err) => request.log.warn({ err }, 'Lumi active entity not saved'))
      }
      // Los candidatos van con el id real de la conversación, ya guardada.
      if (musicSelection) {
        await bindMusicSelection(request, musicSelection, saved.conversationId)
        yield musicCandidatesEvent(musicSelection, saved.conversationId)
      }
      yield { type: 'token', text }
      if (references.length) yield { type: 'references', references }
      yield { type: 'done', conversationId: saved.conversationId }
    } finally {
      publishPresence(request, finalState, finalConversation)
    }
  }

  /**
   * Entidad activa del turno: la que el usuario tiene abierta en pantalla (con su permiso) o, si
   * no, la última de la conversación mientras no caduque. Nunca falla el turno por esto.
   */
  const activeEntity = async (
    request: FastifyRequest,
    conversationId: string | undefined,
    input: LumiContextInput | undefined,
    now: Date,
  ): Promise<LumiEntityRef | null> => {
    const keys = keysOf(request)
    try {
      if (input?.kind === 'order' && hasPermission([...keys], PERMISSION_REGISTRY.ORDERS_READ)) {
        const { order } = await ctx.services.adminOrders.get(input.id)
        return order.orderNumber ? { kind: 'order', label: order.orderNumber } : null
      }
      if (input?.kind === 'product' && hasPermission([...keys], PERMISSION_REGISTRY.PRODUCTS_READ)) {
        const { product } = await ctx.services.adminProducts.get(input.id)
        return { kind: 'product', label: product.name }
      }
      return conversationId ? await ctx.services.lumiActiveEntities.get(userIdOf(request), conversationId, now) : null
    } catch (err) {
      request.log.warn({ err }, 'Lumi active entity unavailable')
      return null
    }
  }

  /** Métricas del turno (fase G): nunca bloquean ni rompen el turno. */
  const recordTurn = (request: FastifyRequest, sample: TurnSample) => {
    void ctx.services.lumiTurnMetrics.record(sample, new Date()).catch((err) => request.log.warn({ err }, 'Lumi turn metrics not recorded'))
  }

  /**
   * Correcciones por texto (fase F): «no, me refiero a…» y la respuesta «sí»/«no» a la pregunta de
   * Lumi. Devuelve la respuesta, o null si el mensaje no es eso. Nunca rompe el turno.
   */
  const learningTurn = async (request: FastifyRequest, message: string): Promise<string | null> => {
    try {
      return await ctx.services.lumiLearning.handleTextTurn({ userId: userIdOf(request), permissionKeys: keysOf(request) }, message)
    } catch (err) {
      request.log.warn({ err }, 'Lumi learning turn failed; continuing')
      return null
    }
  }

  /**
   * Intent Engine de Lumi (modules/lumi/turn/turn-plan.ts): reglas → selector → Server. Aquí solo
   * se añaden los efectos del chat: registrar la capacidad que falta y las métricas del selector.
   * Si el selector está desactivado o no responde, el turno sigue como conversación.
   */
  const planTurn = async (
    request: FastifyRequest,
    message: string,
    conversationId: string | undefined,
    contextInput: LumiContextInput | undefined,
  ): Promise<Exclude<TurnPlan, { kind: 'missing_capability' }>> => {
    const now = new Date()
    const { plan, trace } = await planLumiTurn(
      {
        enabledTools: await ctx.services.lumiToolGate.enabledTools(),
        userId: userIdOf(request),
        message,
        permissionKeys: keysOf(request),
        now,
        timezone,
        resolveEntity: () => activeEntity(request, conversationId, contextInput, now),
      },
      {
        select: selectFn,
        learned: (msg, enabled) => ctx.services.lumiLearning.learnedTool(userIdOf(request), msg, enabled),
        examples: (msg, enabled) => ctx.services.lumiLearning.examples(userIdOf(request), msg, enabled),
      },
    )
    // La pregunta queda recordada 10 min para entender un «no, me refiero a…» posterior.
    void ctx.services.lumiLearning
      .rememberLastMessage(userIdOf(request), message)
      .catch((err) => request.log.warn({ err }, 'Lumi last message not saved'))
    recordTurn(request, sampleFromTrace(trace))
    if (trace.stage === 'learned') {
      request.log.info({ lumiLearned: { scope: trace.learned?.scope, tool: trace.learned?.tool } }, 'Lumi learned interpretation used')
    }
    if (trace.selector?.outcome === 'error') {
      request.log.warn({ err: trace.selector.error }, 'Lumi selector unavailable; falling back to chat')
    }
    if (trace.selector?.outcome === 'ok') {
      // Métricas del selector sin el texto del usuario.
      request.log.info(
        {
          lumiSelector: {
            proposed: trace.selector.proposal?.status,
            final: trace.interpretation,
            tools: trace.selector.normalized?.intents.map((i) => i.tool) ?? [],
            module: trace.module,
            latencyMs: trace.selector.latencyMs,
            promptTokens: trace.selector.promptTokens,
            completionTokens: trace.selector.completionTokens,
            parseErrors: trace.selector.parseErrors,
          },
        },
        'Lumi selector',
      )
    }
    if (plan.kind !== 'missing_capability') return plan
    // Registro en el Capability Manager. Si falla, se responde igual, sin decir que se registró.
    let registered = false
    try {
      await ctx.services.lumiCapabilities.recordMissing({
        userId: userIdOf(request),
        conversationId: conversationId ?? null,
        message,
        need: plan.need,
        module: plan.module,
      })
      registered = true
    } catch (err) {
      request.log.warn({ err }, 'Lumi missing capability not recorded')
    }
    return { kind: 'reply', text: missingCapabilityReply(plan.need, registered) }
  }

  /**
   * "¿Por qué bajaron las ventas esta semana?": la herramienta lee los datos y el modelo los explica.
   * Los datos viajan como contexto (rotulado como datos), nunca como instrucciones.
   */
  const toolDataContext = (match: ToolMatch, text: string): string => {
    const body = `Datos consultados por el sistema (${match.tool.label.toLowerCase()}):\n${text}`
    return body.length > LUMI_CONTEXT_MAX_CHARS ? `${body.slice(0, LUMI_CONTEXT_MAX_CHARS - 1)}…` : body
  }

  /**
   * Resumen del contexto de pantalla. Solo se lee lo que el usuario puede ver: sin el permiso
   * correspondiente la petición se rechaza en lugar de enviar datos al modelo.
   */
  const buildContext = async (
    request: FastifyRequest,
    input: LumiContextInput | undefined,
  ): Promise<string | undefined> => {
    if (!input) return undefined
    const keys = (request as AuthenticatedRequest).permissionKeys
    if (input.kind === 'page') {
      // Sin permiso para el módulo, Lumi solo recibe el nombre de la vista (nunca cifras).
      if (input.page === 'dashboard' && hasPermission(keys, PERMISSION_REGISTRY.ADMIN_ACCESS)) {
        return summarizeDashboardContext(await ctx.services.adminDashboard.getStats())
      }
      if (input.page === 'analytics' && hasPermission(keys, PERMISSION_REGISTRY.ANALYTICS_READ)) {
        // Analítica usa 30 días por defecto: el periodo elegido en pantalla todavía no se envía.
        return summarizeAnalyticsContext(
          await ctx.services.adminAnalytics.getOverview({ period: '30d' }),
        )
      }
      // Listados: la primera página que ve el administrador, con el mismo servicio y permiso
      // que la vista. Solo lectura; el resumen omite datos de clientes.
      const firstPage = { page: '1', limit: '15' }
      if (input.page === 'products' && hasPermission(keys, PERMISSION_REGISTRY.PRODUCTS_READ)) {
        const { products, pagination } = await ctx.services.adminProducts.list(firstPage)
        return summarizeProductListContext({ products, total: pagination.total })
      }
      if (input.page === 'inventory' && hasPermission(keys, PERMISSION_REGISTRY.INVENTORY_READ)) {
        const { items, pagination } = await ctx.services.adminInventory.list(firstPage)
        return summarizeInventoryContext({ items, total: pagination.total })
      }
      if (input.page === 'categories' && hasPermission(keys, PERMISSION_REGISTRY.CATEGORIES_READ)) {
        const { categories, pagination } = await ctx.services.adminCategories.list(firstPage)
        return summarizeCategoriesContext({ categories, total: pagination.total })
      }
      if (
        input.page === 'subcategories' &&
        hasPermission(keys, PERMISSION_REGISTRY.CATEGORIES_READ)
      ) {
        const { subcategories, pagination } =
          await ctx.services.adminCategories.listAllSubcategories(firstPage)
        return summarizeSubcategoriesContext({ subcategories, total: pagination.total })
      }
      if (input.page === 'promotions' && hasPermission(keys, PERMISSION_REGISTRY.PROMOTIONS_READ)) {
        const { promotions, pagination } = await ctx.services.adminPromotions.list(firstPage)
        return summarizePromotionsContext({ promotions, total: pagination.total })
      }
      if (input.page === 'banners' && hasPermission(keys, PERMISSION_REGISTRY.BANNERS_READ)) {
        return summarizeBannersContext(await ctx.services.adminBanners.list())
      }
      if (input.page === 'production' && hasPermission(keys, PERMISSION_REGISTRY.COSTING_READ)) {
        const { data } = await ctx.services.productionDashboard.getDashboard()
        return summarizeProductionContext(data)
      }
      return summarizePageContext(input.page)
    }
    if (input.kind === 'product') {
      if (!hasPermission(keys, PERMISSION_REGISTRY.PRODUCTS_READ)) {
        throw AppError.forbidden('Sin permiso para ver este producto')
      }
      return summarizeProductContext(await ctx.services.adminProducts.get(input.id))
    }
    if (!hasPermission(keys, PERMISSION_REGISTRY.ORDERS_READ)) {
      throw AppError.forbidden('Sin permiso para ver este pedido')
    }
    return summarizeOrderContext(await ctx.services.adminOrders.get(input.id))
  }

  /**
   * Controles del turno (razonamiento y búsqueda web) y contexto de pantalla. En búsqueda web solo
   * viaja la pregunta: no se lee ningún dato de la API y la búsqueda sale a internet vía ia-asistente.
   * Los campos antiguos (`think`, `webSearch`) siguen aceptándose si llegan sin los nuevos.
   */
  const resolveTurn = async (
    request: FastifyRequest,
    body: {
      message: string
      context?: LumiContextInput
      think?: boolean
      webSearch?: boolean
      reasoningMode?: LumiMode
      webMode?: LumiMode
    },
    forceWeb = false,
  ): Promise<{ context: string | undefined; webSearch: boolean; reasoning: boolean; capabilities: string }> => {
    const keys = (request as AuthenticatedRequest).permissionKeys
    const capabilities = capabilitiesFor(keys, new Date(), timezone, await ctx.services.lumiToolGate.enabledTools())
    const canWeb = hasPermission(keys, PERMISSION_REGISTRY.LUMI_WEB)
    const webMode = body.webMode ?? (body.webSearch === undefined ? 'auto' : body.webSearch ? 'on' : 'off')
    const modes = resolveLumiModes({
      message: body.message,
      reasoningMode:
        body.reasoningMode ?? (body.think === undefined ? 'auto' : body.think ? 'on' : 'off'),
      // El selector reconoció clima o investigación: en modo automático se activa la búsqueda web.
      webMode: forceWeb && webMode === 'auto' && canWeb ? 'on' : webMode,
      canWeb,
    })
    if (modes.webDenied) throw AppError.forbidden('Sin permiso para la búsqueda web de Lumi')
    if (modes.webSearch) return { context: undefined, webSearch: true, reasoning: modes.reasoning, capabilities }
    return {
      context: withMemory(
        await ctx.services.lumiMemory
          .contextFor(userIdOf(request))
          .catch((err) => {
            request.log.warn({ err }, 'Lumi memory not loaded')
            return ''
          }),
        await buildContext(request, body.context),
      ),
      webSearch: false,
      reasoning: modes.reasoning,
      capabilities,
    }
  }

  const musicSelectionDeps = { store: musicCandidatesStore, play: playMusicSelection }

  /**
   * Botones del reproductor de la tarjeta musical (pausa, siguiente, volumen…). Hace exactamente lo
   * mismo que la orden del chat (`device.music_control`), sin escribir en la conversación: el
   * control se valida con el esquema de la operación del agente, el equipo debe ser del usuario y
   * el servicio de ejecuciones vuelve a comprobar permiso, conexión y pausa al firmar.
   */
  api.post(
    '/admin/lumi/music/control',
    { preHandler: g(PERMISSION_REGISTRY.LUMI_USE) },
    async (request) => {
      const raw = (request.body ?? {}) as Record<string, unknown>
      const deviceId = typeof raw.deviceId === 'string' && /^dev_[a-z0-9]{8,64}$/.test(raw.deviceId) ? raw.deviceId : null
      const rest = Object.fromEntries(Object.entries(raw).filter(([key]) => key !== 'deviceId'))
      const control = DESKTOP_OPERATIONS['browser.media.control']!.args.safeParse(rest)
      if (!deviceId || !control.success) {
        throw AppError.badRequest('Invalid input', control.success ? undefined : control.error.flatten())
      }
      const enabled = await ctx.services.lumiToolGate.enabledTools()
      if (enabled && !enabled.has('device.music_control')) {
        return {
          ok: false,
          code: 'CAPABILITY_DISABLED',
          message: 'Los controles de música están desactivados en Capacidades.',
          player: null,
        }
      }
      return runMusicControl(toolContext(request), { deviceId }, control.data as MusicControl)
    },
  )

  const parseMusicSelection = (request: FastifyRequest) => {
    const params = lumiMusicSelectionParamsSchema.safeParse(request.params)
    if (!params.success) throw AppError.badRequest('Invalid input', params.error.flatten())
    const body = lumiMusicSelectionBodySchema.safeParse(request.body)
    if (!body.success) throw AppError.badRequest('Invalid input', body.error.flatten())
    return { queryId: params.data.queryId, body: body.data }
  }

  /** Respuesta única cuando el agente informa el resultado (clientes sin streaming). */
  api.post(
    '/admin/lumi/music/selection/:queryId',
    { preHandler: g(PERMISSION_REGISTRY.LUMI_USE) },
    async (request) => {
      const { queryId, body } = parseMusicSelection(request)
      return selectMusicCandidate(musicSelectionDeps, toolContext(request), { queryId, ...body })
    },
  )

  /**
   * La misma selección en SSE: `music_playback` por cada estado verificado y `music_playback_result`
   * al final. Los eventos viajan en la respuesta de la petición que originó la reproducción, así que
   * no pueden llegar a otra tarjeta. Si el navegador se desconecta, la reproducción sigue en el equipo.
   */
  api.post(
    '/admin/lumi/music/selection/:queryId/stream',
    { preHandler: g(PERMISSION_REGISTRY.LUMI_USE) },
    async (request, reply) => {
      const { queryId, body } = parseMusicSelection(request)
      reply.hijack()
      reply.raw.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      })
      const send = (type: string, payload: object) => {
        if (reply.raw.destroyed || reply.raw.writableEnded) return
        reply.raw.write(`event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`)
      }
      const keepAlive = setInterval(() => {
        if (!reply.raw.destroyed && !reply.raw.writableEnded) reply.raw.write(': ping\n\n')
      }, 15_000)
      try {
        const result = await selectMusicCandidate(
          musicSelectionDeps,
          toolContext(request),
          { queryId, ...body },
          (event) => send('music_playback', event),
        )
        send('music_playback_result', result)
      } catch (err) {
        request.log.error({ err, queryId }, 'Lumi music selection failed')
        send('music_playback_result', {
          queryId,
          candidateId: body.candidateId,
          conversationId: body.conversationId ?? null,
          messageId: body.messageId ?? null,
          deviceId: null,
          replayed: false,
          status: 'failed',
          state: null,
          message: 'No pude poner el vídeo por un error del servidor.',
        })
      } finally {
        clearInterval(keepAlive)
        reply.raw.end()
      }
    },
  )

  api.post('/admin/lumi/chat', { preHandler: g(PERMISSION_REGISTRY.LUMI_USE) }, async (request) => {
    const parsed = lumiChatBodySchema.safeParse(request.body)
    if (!parsed.success) throw AppError.badRequest('Invalid input', parsed.error.flatten())
    // Confirmaciones del equipo y órdenes de recordatorio: reglas y backend, sin llamar al modelo.
    const automated = await commandReply(request, parsed.data.message, parsed.data.confirmationId, parsed.data.conversationId)
    if (automated !== null) {
      recordTurn(request, { stage: 'automation', interpretation: null })
      if (automated.musicSelection) await musicCandidatesStore.store(userIdOf(request), automated.musicSelection)
      return {
        conversationId: await saveAutomatedTurn(request, parsed.data.message, automated.text, parsed.data.conversationId),
        model: 'lumi-automation',
        response: automated.text,
      }
    }
    const learnedReply = await learningTurn(request, parsed.data.message)
    if (learnedReply !== null) {
      recordTurn(request, { stage: 'correction', interpretation: null })
      return {
        conversationId: await saveAutomatedTurn(request, parsed.data.message, learnedReply, parsed.data.conversationId),
        model: 'lumi-learning',
        response: learnedReply,
      }
    }
    // Mismo plan que el streaming: lo que resuelve una herramienta del backend no usa el modelo.
    const plan = await planTurn(request, parsed.data.message, parsed.data.conversationId, parsed.data.context)
    if (plan.kind === 'reply') {
      return {
        conversationId: await saveAutomatedTurn(request, parsed.data.message, plan.text, parsed.data.conversationId),
        model: 'lumi-selector',
        response: plan.text,
      }
    }
    if (plan.kind === 'tools') {
      let response = ''
      let conversationId = parsed.data.conversationId ?? ''
      let tool: { name: string; rows: number } | null = null
      let references: LumiReference[] = []
      for await (const event of toolTurnStream(request, plan.matches, parsed.data.message, parsed.data.conversationId)) {
        if (event.type === 'tool') tool ??= { name: event.name, rows: event.rows }
        if (event.type === 'token') response += event.text
        if (event.type === 'references') references = event.references
        if (event.type === 'done') conversationId = event.conversationId
      }
      return { conversationId, model: 'lumi-tools', response, tool, references }
    }
    const match = plan.match
    const turn = await resolveTurn(request, parsed.data, plan.forceWeb)
    // Petición de explicación sobre datos: la herramienta los lee y sustituyen al contexto de pantalla.
    const toolResult = match ? await executeTool(request, match) : null
    const result = await conversations.chat(
      userIdOf(request),
      parsed.data.message,
      parsed.data.conversationId,
      match && toolResult ? toolDataContext(match, toolResult.text) : turn.context,
      match ? false : turn.webSearch,
      {
        think: turn.reasoning,
        maxTokens: parsed.data.maxTokens,
        capabilities: turn.capabilities,
        references: toolResult?.references,
        clientMessageId: parsed.data.clientMessageId,
      },
    )
    return {
      conversationId: result.conversationId,
      model: result.model,
      response: result.response,
      tool: match && toolResult ? { name: match.tool.name, rows: toolResult.rows } : null,
      references: result.references,
    }
  })

  /**
   * Chat en streaming (SSE). El primer evento se espera antes de enviar cabeceras: así los
   * errores previos (conversación inexistente, asistente caído) siguen siendo respuestas JSON.
   * Si el navegador se desconecta, se aborta la llamada a ia-asistente y no se guarda el turno.
   */
  api.post(
    '/admin/lumi/chat/stream',
    { preHandler: g(PERMISSION_REGISTRY.LUMI_USE) },
    async (request, reply) => {
      const parsed = lumiChatBodySchema.safeParse(request.body)
      if (!parsed.success) throw AppError.badRequest('Invalid input', parsed.error.flatten())

      const automated = await commandReply(request, parsed.data.message, parsed.data.confirmationId, parsed.data.conversationId)
      const learnedReply = automated === null ? await learningTurn(request, parsed.data.message) : null
      const plan =
        automated === null && learnedReply === null
          ? await planTurn(request, parsed.data.message, parsed.data.conversationId, parsed.data.context)
          : null
      // Respuesta sin modelo: recordatorio, corrección aprendida o respuesta fija del selector.
      const fixed = automated?.text ?? learnedReply ?? (plan?.kind === 'reply' ? plan.text : null)
      if (automated !== null) recordTurn(request, { stage: 'automation', interpretation: null })
      else if (learnedReply !== null) recordTurn(request, { stage: 'correction', interpretation: null })
      if (fixed !== null) {
        const conversationId = await saveAutomatedTurn(
          request,
          parsed.data.message,
          fixed,
          parsed.data.conversationId,
        )
        reply.hijack()
        reply.raw.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        })
        // «Sí» a una búsqueda de música: los candidatos van antes del texto, en el mismo mensaje.
        const selection = automated?.musicSelection
        if (selection) {
          await musicCandidatesStore.store(userIdOf(request), selection)
          await bindMusicSelection(request, selection, conversationId)
          const { type, ...payload } = musicCandidatesEvent(selection, conversationId)
          reply.raw.write(`event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`)
        }
        reply.raw.write(`event: token\ndata: ${JSON.stringify({ text: fixed })}\n\n`)
        reply.raw.write(
          `event: done\ndata: ${JSON.stringify({ conversationId })}\n\n`,
        )
        reply.raw.end()
        return
      }

      const controller = new AbortController()
      // Las reglas resuelven lo claro sin modelo. La búsqueda web no cambia esto: los pedidos o las
      // ventas son datos de la tienda, no una consulta a internet.
      const toolMatches = plan?.kind === 'tools' ? plan.matches : null
      const match = plan?.kind === 'model' ? plan.match : null
      const turn = toolMatches ? null : await resolveTurn(request, parsed.data, plan?.kind === 'model' && plan.forceWeb)
      // Explicación sobre datos: primero la herramienta (datos reales), después el modelo los explica.
      const toolResult = match && turn ? await executeTool(request, match) : null
      const preface: LumiStreamEvent[] = match && toolResult ? [toolEvent(match, toolResult.rows)] : []
      const events = (
        toolMatches || !turn
          ? toolTurnStream(request, toolMatches ?? [], parsed.data.message, parsed.data.conversationId)
          : conversations.chatStream(
              userIdOf(request),
              parsed.data.message,
              parsed.data.conversationId,
              controller.signal,
              match && toolResult ? toolDataContext(match, toolResult.text) : turn.context,
              match ? false : turn.webSearch,
              {
                think: turn.reasoning,
                maxTokens: parsed.data.maxTokens,
                capabilities: turn.capabilities,
                // Explicación sobre datos: las referencias de la herramienta se guardan con la respuesta.
                references: toolResult?.references,
                clientMessageId: parsed.data.clientMessageId,
              },
            )
      )[Symbol.asyncIterator]()

      let current = await events.next()

      reply.hijack()
      const raw = reply.raw
      raw.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      })
      const onClose = () => controller.abort()
      raw.once('close', onClose)

      const write = (event: LumiStreamEvent) => {
        const { type, ...payload } = event
        raw.write(`event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`)
      }

      // Informa qué modo se usó y qué datos se consultaron, para que el chat lo muestre.
      if (turn) {
        write({ type: 'mode', webSearch: match ? false : turn.webSearch, reasoning: turn.reasoning })
      }
      for (const event of preface) write(event)

      try {
        while (!current.done) {
          write(current.value)
          current = await events.next()
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          request.log.warn({ err: error }, 'Lumi stream interrupted')
          write({ type: 'error', message: 'El asistente Lumi no pudo completar la respuesta.' })
        }
      } finally {
        raw.off('close', onClose)
        raw.end()
      }
    },
  )

  /**
   * Sugerencia de contenido para un producto (título, descripción, SEO, ortografía, tono).
   * Requiere lumi.use y products.read. No guarda nada: la sugerencia se aplica en el formulario.
   */
  api.post(
    '/admin/lumi/products/:id/assist',
    { preHandler: g(PERMISSION_REGISTRY.LUMI_USE) },
    async (request) => {
      const params = lumiProductParamsSchema.safeParse(request.params)
      if (!params.success) throw AppError.badRequest('Invalid input', params.error.flatten())
      const parsed = lumiProductAssistSchema.safeParse(request.body)
      if (!parsed.success) throw AppError.badRequest('Invalid input', parsed.error.flatten())
      const keys = (request as AuthenticatedRequest).permissionKeys
      if (!hasPermission(keys, PERMISSION_REGISTRY.PRODUCTS_READ)) {
        throw AppError.forbidden('Sin permiso para ver este producto')
      }
      const product = await ctx.services.adminProducts.get(params.data.id)
      const plan = buildAssistRequest(parsed.data, product)
      const generated = await requireClient().generate(
        userIdOf(request),
        plan.instructions,
        plan.input,
        plan.maxTokens,
      )
      return {
        action: parsed.data.action,
        text: sanitizeSuggestion(parsed.data.action, generated.text),
      }
    },
  )

  api.get(
    '/admin/lumi/conversations',
    { preHandler: g(PERMISSION_REGISTRY.LUMI_USE) },
    async (request) => {
      const parsed = lumiListQuerySchema.safeParse(request.query)
      if (!parsed.success) throw AppError.badRequest('Invalid input', parsed.error.flatten())
      return conversations.listConversations(userIdOf(request), parsed.data.limit, parsed.data.offset)
    },
  )

  api.get(
    '/admin/lumi/conversations/:id',
    { preHandler: g(PERMISSION_REGISTRY.LUMI_USE) },
    async (request) => {
      const parsed = lumiConversationParamsSchema.safeParse(request.params)
      if (!parsed.success) throw AppError.badRequest('Invalid input', parsed.error.flatten())
      return conversations.getConversation(userIdOf(request), parsed.data.id)
    },
  )

  api.delete(
    '/admin/lumi/conversations/:id',
    { preHandler: g(PERMISSION_REGISTRY.LUMI_USE) },
    async (request) => {
      const parsed = lumiConversationParamsSchema.safeParse(request.params)
      if (!parsed.success) throw AppError.badRequest('Invalid input', parsed.error.flatten())
      await conversations.deleteConversation(userIdOf(request), parsed.data.id)
      return { ok: true }
    },
  )

  // «/music X», «/play X» y «/reproduce X» van por el chat como la herramienta `device.play_music`
  // (modules/lumi/tools/desktop.tools.ts): equipo, permisos, confirmación y verificación del agente.

  // Aprobaciones (Fase 4.1): mismas dependencias que las confirmaciones del chat.
  await registerLumiApprovalRoutes(api, ctx, { toolContext, publishPresence })

  api.get('/admin/lumi/usage', { preHandler: g(PERMISSION_REGISTRY.LUMI_USE) }, async (request) => {
    const parsed = lumiUsageQuerySchema.safeParse(request.query)
    if (!parsed.success) throw AppError.badRequest('Invalid input', parsed.error.flatten())
    return requireClient().usage(userIdOf(request), parsed.data.days)
  })
}
