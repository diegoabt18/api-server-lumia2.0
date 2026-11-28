/**
 * Centro de actividad de Lumi (Lumi 2.0, Fase 6.2): una sola foto de lo que necesita atención del
 * administrador — salud de las dependencias, aprobaciones pendientes, tareas y próximas
 * ejecuciones, objetivos, iniciativas abiertas, errores recientes y dispositivos.
 *
 * Solo lee: las acciones se hacen con las rutas de siempre (aprobar, pausar, reanudar…). Cada
 * fuente se consulta por separado; si una falla, su sección sale como no disponible y el resto se
 * sirve igual (el centro de actividad tiene que funcionar justo cuando algo va mal).
 */
import type { ApprovalRecord } from '../actions/pending-action.js'
import type { LumiExecution, LumiTask } from '../automation/domain/automation.types.js'
import { localDateKey } from '../automation/domain/schedule.js'
import type { DesktopDeviceView } from '../desktop-agent/domain/device.js'
import type { DesktopExecution } from '../desktop-agent/infrastructure/desktop-execution.repository.js'
import { goalProgress, type LumiGoal } from '../goals/goal.js'
import { GOAL_STALL_MS } from '../goals/goal.service.js'
import type { ComponentHealth } from '../health/health-monitor.js'
import { OPEN_INITIATIVE_STATES, type LumiInitiative } from '../initiatives/domain/initiative.types.js'

export const ACTIVITY_SECTIONS = [
  'health',
  'approvals',
  'tasks',
  'goals',
  'initiatives',
  'errors',
  'phones',
  'desktop',
] as const
export type ActivitySection = (typeof ACTIVITY_SECTIONS)[number]

/** Ventana de errores recientes. */
export const ACTIVITY_ERROR_WINDOW_MS = 7 * 24 * 60 * 60_000
export const ACTIVITY_LIST_MAX = 5
export const ACTIVITY_ERRORS_MAX = 10
/** Ejecuciones recientes del gestor de tareas que se revisan en busca de fallos. */
export const ACTIVITY_EXECUTIONS_SCAN = 100
/** Equipos y ejecuciones por equipo que se revisan (el resto se ve en Equipos). */
export const ACTIVITY_DESKTOP_DEVICES_MAX = 5
export const ACTIVITY_DESKTOP_EXECUTIONS_SCAN = 20

export interface PhoneListing {
  id: string
  platform: string
  deviceLabel: string | null
  appVersion: string | null
  active: boolean
  current: boolean
  receivesPush: boolean
  lastSeenAt: string
}

/** Fuentes de datos (puertos): en producción, los servicios de siempre; en pruebas, dobles. */
export interface ActivitySources {
  health(): ComponentHealth[]
  approvals(userId: string, now: Date): Promise<ApprovalRecord[]>
  tasks(userId: string): Promise<LumiTask[]>
  executions(userId: string, limit: number): Promise<LumiExecution[]>
  goals(userId: string): Promise<LumiGoal[]>
  initiatives(userId: string): Promise<LumiInitiative[]>
  phones(userId: string): Promise<PhoneListing[]>
  /** null si el agente de escritorio está apagado o el usuario no tiene `desktop.devices.read`. */
  desktop: {
    devices(userId: string): Promise<DesktopDeviceView[]>
    executions(deviceId: string, limit: number): Promise<DesktopExecution[]>
  } | null
}

export type ActivityErrorSource = 'automation' | 'desktop' | 'health'

export interface ActivityError {
  source: ActivityErrorSource
  /** Identificador estable de la entrada (para la lista del Admin). */
  key: string
  title: string
  message: string
  at: string
  /** `retrying`: la ejecución se reintentará; `final`: no habrá más intentos. */
  severity: 'retrying' | 'final'
  taskId: string | null
  deviceId: string | null
}

const iso = (d: Date | null): string | null => d?.toISOString() ?? null

async function safely<T>(
  section: ActivitySection,
  unavailable: ActivitySection[],
  onError: (section: ActivitySection, err: unknown) => void,
  run: () => Promise<T>,
): Promise<T | null> {
  try {
    return await run()
  } catch (err) {
    unavailable.push(section)
    onError(section, err)
    return null
  }
}

const HEALTH_NAMES: Record<ComponentHealth['component'], string> = {
  redis: 'Redis',
  assistant: 'La IA Assistant',
  ollama: 'Ollama',
}

const DESKTOP_FAILED = new Set<DesktopExecution['status']>(['failed', 'timed_out'])

export async function buildLumiActivity(
  sources: ActivitySources,
  input: { userId: string; now: Date; timezone: string },
  onError: (section: ActivitySection, err: unknown) => void = () => {},
) {
  const { userId, now, timezone } = input
  const unavailable: ActivitySection[] = []
  const since = now.getTime() - ACTIVITY_ERROR_WINDOW_MS
  const today = localDateKey(now, timezone)

  const [health, approvals, tasks, executions, goals, initiatives, phones, desktopDevices] = await Promise.all([
    safely('health', unavailable, onError, async () => sources.health()),
    safely('approvals', unavailable, onError, () => sources.approvals(userId, now)),
    safely('tasks', unavailable, onError, () => sources.tasks(userId)),
    safely('errors', unavailable, onError, () => sources.executions(userId, ACTIVITY_EXECUTIONS_SCAN)),
    safely('goals', unavailable, onError, () => sources.goals(userId)),
    safely('initiatives', unavailable, onError, () => sources.initiatives(userId)),
    safely('phones', unavailable, onError, () => sources.phones(userId)),
    sources.desktop
      ? safely('desktop', unavailable, onError, () => sources.desktop!.devices(userId))
      : Promise.resolve(null),
  ])

  // Fallos del agente de escritorio en los equipos activos más recientes.
  const desktop = sources.desktop
  const activeDevices = (desktopDevices ?? []).filter((d) => d.status === 'active').slice(0, ACTIVITY_DESKTOP_DEVICES_MAX)
  const desktopExecutions = desktop && activeDevices.length
    ? await safely('errors', unavailable, onError, async () =>
        (await Promise.all(activeDevices.map((d) => desktop.executions(d.id, ACTIVITY_DESKTOP_EXECUTIONS_SCAN)))).flat())
    : null

  const taskTitle = new Map((tasks ?? []).map((t) => [t.id, t.title]))
  const deviceName = new Map((desktopDevices ?? []).map((d) => [d.id, d.name]))

  const errors: ActivityError[] = []
  for (const c of health ?? []) {
    if (c.status !== 'down' || !c.since) continue
    errors.push({
      source: 'health',
      key: `health:${c.component}`,
      title: `${HEALTH_NAMES[c.component]} no responde`,
      message: 'Lumi funciona con lo que puede resolver sin esa pieza hasta que vuelva.',
      at: c.since.toISOString(),
      severity: 'final',
      taskId: null,
      deviceId: null,
    })
  }
  for (const e of executions ?? []) {
    if (e.status !== 'failed' && e.status !== 'dead') continue
    const at = e.finishedAt ?? e.startedAt ?? e.createdAt
    if (at.getTime() < since) continue
    errors.push({
      source: 'automation',
      key: `automation:${e.id}`,
      title: taskTitle.get(e.taskId) ?? 'Tarea eliminada',
      message: (e.error ?? 'La ejecución falló sin detalle').slice(0, 300),
      at: at.toISOString(),
      severity: e.status === 'dead' ? 'final' : 'retrying',
      taskId: e.taskId,
      deviceId: null,
    })
  }
  for (const e of desktopExecutions ?? []) {
    if (!DESKTOP_FAILED.has(e.status)) continue
    const at = e.finishedAt ?? e.updatedAt
    if (at.getTime() < since) continue
    errors.push({
      source: 'desktop',
      key: `desktop:${e.id}`,
      title: `${e.operation} en ${deviceName.get(e.deviceId) ?? 'un equipo'}`,
      message: e.status === 'timed_out' ? 'El equipo no respondió a tiempo.' : (e.error?.message ?? 'La acción falló sin detalle').slice(0, 300),
      at: at.toISOString(),
      severity: 'final',
      taskId: null,
      deviceId: e.deviceId,
    })
  }
  errors.sort((a, b) => b.at.localeCompare(a.at))

  const pending = (approvals ?? []).filter((a) => a.status === 'pending')
  const activeTasks = (tasks ?? []).filter((t) => t.status === 'active')
  const upcoming = activeTasks
    .filter((t) => t.nextRunAt !== null)
    .sort((a, b) => a.nextRunAt!.getTime() - b.nextRunAt!.getTime())
    .slice(0, ACTIVITY_LIST_MAX)

  const activeGoals = (goals ?? []).filter((g) => g.status === 'active')
  const goalItem = (g: LumiGoal) => ({
    id: g.id,
    title: g.title,
    dueDate: g.dueDate,
    progress: goalProgress(g),
    overdue: g.dueDate !== null && today > g.dueDate,
    stalled: now.getTime() - g.lastProgressAt.getTime() >= GOAL_STALL_MS,
    nextStep: g.steps.find((s) => !s.done)?.title ?? null,
  })
  const goalItems = activeGoals.map(goalItem)
  const openInitiatives = (initiatives ?? []).filter((i) => OPEN_INITIATIVE_STATES.includes(i.state))

  return {
    generatedAt: now.toISOString(),
    unavailable: [...new Set(unavailable)],
    health: health
      ? health.map((c) => ({ component: c.component, status: c.status, since: iso(c.since), lastCheckedAt: iso(c.lastCheckedAt) }))
      : null,
    approvals: approvals
      ? {
          pending: pending.length,
          items: pending.slice(0, ACTIVITY_LIST_MAX).map((a) => ({
            id: a.id,
            kind: a.kind,
            summary: a.summary,
            paramsHash: a.paramsHash,
            createdAt: a.createdAt.toISOString(),
            expiresAt: a.expiresAt.toISOString(),
          })),
        }
      : null,
    tasks: tasks
      ? {
          active: activeTasks.length,
          paused: tasks.filter((t) => t.status === 'paused').length,
          upcoming: upcoming.map((t) => ({ id: t.id, title: t.title, kind: t.kind, nextRunAt: t.nextRunAt!.toISOString() })),
          pausedItems: tasks
            .filter((t) => t.status === 'paused')
            .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
            .slice(0, ACTIVITY_LIST_MAX)
            .map((t) => ({ id: t.id, title: t.title, kind: t.kind })),
        }
      : null,
    goals: goals
      ? {
          active: activeGoals.length,
          overdue: goalItems.filter((g) => g.overdue).length,
          stalled: goalItems.filter((g) => g.stalled).length,
          // Primero lo que pide atención: vencidos, luego sin avances, luego por fecha.
          items: goalItems
            .sort((a, b) =>
              Number(b.overdue) - Number(a.overdue) ||
              Number(b.stalled) - Number(a.stalled) ||
              (a.dueDate ?? '9999').localeCompare(b.dueDate ?? '9999'))
            .slice(0, ACTIVITY_LIST_MAX),
        }
      : null,
    initiatives: initiatives
      ? {
          open: openInitiatives.length,
          items: openInitiatives.slice(0, ACTIVITY_LIST_MAX).map((i) => ({
            id: i.id,
            kind: i.kind,
            title: i.title,
            priority: i.priority,
            state: i.state,
            lastSeenAt: i.lastSeenAt.toISOString(),
          })),
        }
      : null,
    // Los errores se sirven aunque falte alguna de sus fuentes (se marca en `unavailable`).
    errors: errors.slice(0, ACTIVITY_ERRORS_MAX),
    phones: phones
      ? phones.map((p) => ({
          id: p.id,
          platform: p.platform,
          deviceLabel: p.deviceLabel,
          appVersion: p.appVersion,
          current: p.current,
          receivesPush: p.receivesPush,
          lastSeenAt: p.lastSeenAt,
        }))
      : null,
    desktop: desktopDevices
      ? desktopDevices
          .filter((d) => d.status === 'active')
          .map((d) => ({ id: d.id, name: d.name, os: d.os, online: d.online, lastSeenAt: d.lastSeenAt }))
      : null,
  }
}

export type LumiActivity = Awaited<ReturnType<typeof buildLumiActivity>>
