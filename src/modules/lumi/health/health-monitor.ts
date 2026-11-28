/**
 * Salud de las dependencias de Lumi (Lumi 2.0, Fase 4.2): detecta caídas de Redis, de la IA
 * Assistant y de Ollama y las comunica (centro de notificaciones y teléfono) una vez al caer y otra
 * al volver. Sin reintentos agresivos: una comprobación por intervalo.
 *
 * - `redis`: el Redis del Server (`PING`). Sin él fallan los locks, la deduplicación y el tiempo real.
 * - `assistant`: la IA Assistant responde (`GET /api/v1/health/dependencies`).
 * - `ollama`: lo que la IA Assistant informa de Ollama. Si la IA Assistant no responde, no se sabe
 *   (`null`) y se conserva el último estado.
 *
 * Una caída se da por buena tras `failuresToAlert` comprobaciones fallidas seguidas (evita avisar
 * por un corte de un segundo); la recuperación, con la primera correcta.
 */

export const HEALTH_COMPONENTS = ['redis', 'assistant', 'ollama'] as const
export type HealthComponent = (typeof HEALTH_COMPONENTS)[number]

/** Resultado de una ronda: true = responde, false = no responde, null = no se pudo saber / no aplica. */
export type HealthProbeResult = Record<HealthComponent, boolean | null>

export interface ComponentHealth {
  component: HealthComponent
  status: 'unknown' | 'ok' | 'down'
  /** Desde cuándo está en ese estado (null mientras es `unknown`). */
  since: Date | null
  lastCheckedAt: Date | null
  consecutiveFailures: number
}

export interface HealthTransition {
  component: HealthComponent
  status: 'down' | 'recovered'
  /** Inicio de la caída (también en la recuperación: así se dice cuánto duró). */
  downSince: Date
  at: Date
}

export interface HealthMonitorOptions {
  intervalMs: number
  failuresToAlert: number
}

export const DEFAULT_HEALTH_MONITOR_OPTIONS: HealthMonitorOptions = {
  intervalMs: 60_000,
  failuresToAlert: 2,
}

export class LumiHealthMonitor {
  private readonly state = new Map<HealthComponent, ComponentHealth>()
  private timer: ReturnType<typeof setInterval> | null = null
  private running = false

  constructor(
    private readonly probe: () => Promise<HealthProbeResult>,
    private readonly onTransition: (t: HealthTransition) => Promise<void>,
    private readonly options: HealthMonitorOptions = DEFAULT_HEALTH_MONITOR_OPTIONS,
    private readonly now: () => Date = () => new Date(),
    private readonly onError: (err: unknown) => void = () => {},
  ) {
    for (const component of HEALTH_COMPONENTS) {
      this.state.set(component, { component, status: 'unknown', since: null, lastCheckedAt: null, consecutiveFailures: 0 })
    }
  }

  snapshot(): ComponentHealth[] {
    return HEALTH_COMPONENTS.map((c) => ({ ...this.state.get(c)! }))
  }

  /** Una ronda de comprobaciones. Devuelve las transiciones avisadas. */
  async tick(): Promise<HealthTransition[]> {
    if (this.running) return []
    this.running = true
    try {
      let result: HealthProbeResult
      try {
        result = await this.probe()
      } catch (err) {
        this.onError(err)
        return []
      }
      const at = this.now()
      const transitions: HealthTransition[] = []
      for (const component of HEALTH_COMPONENTS) {
        const t = this.apply(component, result[component], at)
        if (t) transitions.push(t)
      }
      for (const t of transitions) {
        await this.onTransition(t).catch((err) => this.onError(err))
      }
      return transitions
    } finally {
      this.running = false
    }
  }

  private apply(component: HealthComponent, ok: boolean | null, at: Date): HealthTransition | null {
    const s = this.state.get(component)!
    if (ok === null) return null
    s.lastCheckedAt = at
    if (ok) {
      s.consecutiveFailures = 0
      const wasDown = s.status === 'down'
      const downSince = s.since
      if (s.status !== 'ok') {
        s.status = 'ok'
        s.since = at
      }
      return wasDown && downSince ? { component, status: 'recovered', downSince, at } : null
    }
    s.consecutiveFailures += 1
    if (s.status === 'down' || s.consecutiveFailures < this.options.failuresToAlert) return null
    // La caída empezó en el primer fallo de la racha.
    const downSince = new Date(at.getTime() - (s.consecutiveFailures - 1) * this.options.intervalMs)
    s.status = 'down'
    s.since = downSince
    return { component, status: 'down', downSince, at }
  }

  start(): void {
    if (this.timer) return
    void this.tick()
    this.timer = setInterval(() => void this.tick(), this.options.intervalMs)
    this.timer.unref?.()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }
}

const NAMES: Record<HealthComponent, string> = {
  redis: 'Redis',
  assistant: 'La IA Assistant',
  ollama: 'Ollama',
}

const IMPACT: Record<HealthComponent, string> = {
  redis:
    'Los avisos pueden repetirse, la sesión en tiempo real puede fallar y las tareas programadas pueden retrasarse. Revisa el contenedor de Redis en el M720q.',
  assistant:
    'Lumi solo puede responder lo que resuelve sin la IA (consultas directas como pedidos o inventario). Revisa la IA Assistant en el M720q.',
  ollama:
    'La IA Assistant responde pero no puede usar el modelo: Lumi solo responde consultas directas. Revisa Ollama en el M720q.',
}

function clock(date: Date, timezone: string): string {
  return new Intl.DateTimeFormat('es-CO', { timeZone: timezone, hour: 'numeric', minute: '2-digit' }).format(date)
}

function minutes(from: Date, to: Date): string {
  const m = Math.max(1, Math.round((to.getTime() - from.getTime()) / 60_000))
  return m === 1 ? '1 minuto' : `${m} minutos`
}

/** Texto del aviso. `executionId` identifica la caída: la misma no se guarda dos veces. */
export function healthNotice(t: HealthTransition, timezone: string) {
  const name = NAMES[t.component]
  const incident = `health:${t.component}:${t.downSince.toISOString()}`
  if (t.status === 'down') {
    return {
      title: `${name} no responde`,
      message: `${name} no responde desde las ${clock(t.downSince, timezone)}. ${IMPACT[t.component]}`,
      data: { healthComponent: t.component, healthStatus: 'down', executionId: `${incident}:down` },
    }
  }
  return {
    title: `${name} vuelve a responder`,
    message: `${name} vuelve a responder desde las ${clock(t.at, timezone)} (estuvo caído ${minutes(t.downSince, t.at)}).`,
    data: { healthComponent: t.component, healthStatus: 'recovered', executionId: `${incident}:recovered` },
  }
}
