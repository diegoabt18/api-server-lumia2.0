import { cert, getApps, initializeApp } from 'firebase-admin/app'
import { getMessaging, type MulticastMessage } from 'firebase-admin/messaging'
import type { AppLogger } from '../../../config/logger.js'
import type { OrderDomain } from '../../sales/domain/order.entity.js'
import {
  hasPermission,
  PERMISSION_REGISTRY,
  type PermissionId,
} from '../../../common/permissions/registry.js'
import type {
  PushDeviceRepository,
  PushRecipient,
} from '../infrastructure/push-device.repository.js'

export interface PushConfig {
  enabled: boolean
  projectId?: string
  clientEmail?: string
  privateKey?: string
}

function formatCop(amount: number): string {
  return new Intl.NumberFormat('es-CO', {
    style: 'currency',
    currency: 'COP',
    maximumFractionDigits: 0,
  }).format(amount)
}

/** Filtra los destinatarios de un push (sesión viva, permisos actuales y preferencias). */
export type PushAudience = (recipients: PushRecipient[]) => Promise<PushRecipient[]>

/** Permisos para recibir el push de pedidos en LumiChat: entrar al admin, usar Lumi y ver pedidos. */
export const ORDER_PUSH_PERMISSIONS: readonly PermissionId[] = [
  PERMISSION_REGISTRY.ADMIN_ACCESS,
  PERMISSION_REGISTRY.LUMI_USE,
  PERMISSION_REGISTRY.ORDERS_READ,
]

/** Permisos para recibir avisos de Lumi (rutinas, iniciativas) en LumiChat. */
export const LUMI_PUSH_PERMISSIONS: readonly PermissionId[] = [
  PERMISSION_REGISTRY.ADMIN_ACCESS,
  PERMISSION_REGISTRY.LUMI_USE,
]

export interface PushAudienceDeps {
  sessionActive: (sessionId: string, userId: string) => Promise<boolean>
  permissionsOf: (userId: string) => Promise<readonly PermissionId[]>
  /** Preferencias del usuario (Fase 3.1): false si silenció este tipo o está en horario de silencio. */
  wants?: (userId: string) => Promise<boolean>
}

/**
 * Audiencia de un push: solo dispositivos cuya sesión sigue activa (cerrar sesión o revocarla corta
 * el push), cuyo usuario tiene hoy los permisos y, si se indica, quiere recibirlo. Permisos,
 * preferencias y sesiones se consultan una vez por usuario y por sesión.
 */
export function pushAudience(deps: PushAudienceDeps, permissions: readonly PermissionId[]): PushAudience {
  return async (recipients) => {
    const allowedUsers = new Map<string, boolean>()
    const liveSessions = new Map<string, boolean>()
    const out: PushRecipient[] = []
    for (const r of recipients) {
      let allowed = allowedUsers.get(r.userId)
      if (allowed === undefined) {
        const keys = [...(await deps.permissionsOf(r.userId).catch(() => []))]
        allowed = permissions.every((p) => hasPermission(keys, p))
        // Si las preferencias no se pueden leer, se envía: perder un pedido es peor que un aviso de más.
        if (allowed && deps.wants) allowed = await deps.wants(r.userId).catch(() => true)
        allowedUsers.set(r.userId, allowed)
      }
      if (!allowed) continue
      const key = `${r.userId}:${r.sessionId}`
      let live = liveSessions.get(key)
      if (live === undefined) {
        live = await deps.sessionActive(r.sessionId, r.userId).catch(() => false)
        liveSessions.set(key, live)
      }
      if (live) out.push(r)
    }
    return out
  }
}

/** Audiencia del push de pedidos (permisos `ORDER_PUSH_PERMISSIONS`). */
export function orderPushAudience(deps: PushAudienceDeps): PushAudience {
  return pushAudience(deps, ORDER_PUSH_PERMISSIONS)
}

/** Un mismo pedido no se avisa dos veces en este plazo (p. ej. si la creación se reintenta). */
export const ORDER_PUSH_DEDUP_MS = 24 * 60 * 60_000

export interface PushServiceOptions {
  /** Pedidos. Sin audiencia (pruebas), todos los dispositivos con dueño. */
  orderAudience?: PushAudience
  /** Avisos de Lumi a un usuario. Sin audiencia (pruebas), todos sus dispositivos. */
  lumiAudience?: PushAudience
  /** Deduplicación por ventana (Redis en producción). */
  dedup?: { firstInWindow(key: string, windowMs: number): Promise<boolean> }
}

export class PushService {
  private initialized = false

  constructor(
    private readonly config: PushConfig,
    private readonly devices: PushDeviceRepository,
    private readonly logger?: AppLogger,
    private readonly options: PushServiceOptions = {},
  ) {}

  private isReady(): boolean {
    return Boolean(
      this.config.enabled &&
        this.config.projectId &&
        this.config.clientEmail &&
        this.config.privateKey,
    )
  }

  private ensureFirebase(): boolean {
    if (!this.isReady()) return false
    if (this.initialized) return true

    try {
      const privateKey = this.config.privateKey!.replace(/\\n/g, '\n')
      if (!getApps().length) {
        initializeApp({
          credential: cert({
            projectId: this.config.projectId!,
            clientEmail: this.config.clientEmail!,
            privateKey,
          }),
        })
      }
      this.initialized = true
      return true
    } catch (err) {
      this.logger?.error({ err }, 'Failed to initialize Firebase Admin')
      return false
    }
  }

  async registerDevice(input: {
    fcmToken: string
    platform: 'android' | 'ios'
    deviceLabel?: string
    appVersion?: string
    userId: string
    sessionId: string
  }): Promise<void> {
    await this.devices.upsertDevice(input)
    this.logger?.info(
      { platform: input.platform, userId: input.userId, appVersion: input.appVersion },
      'Push device registered',
    )
  }

  async unregisterDevice(fcmToken: string, userId: string): Promise<boolean> {
    return this.devices.deactivateTokenOf(fcmToken, userId)
  }

  /** Notificación push a los dispositivos LumiChat de quien puede ver pedidos. */
  async notifyPreOrderCreated(order: OrderDomain): Promise<void> {
    if (!this.ensureFirebase()) {
      this.logger?.debug('Pre-order push skipped: FCM not configured')
      return
    }
    const dedup = this.options.dedup
    if (dedup && !(await dedup.firstInWindow(`order:${order.id}`, ORDER_PUSH_DEDUP_MS).catch(() => true))) {
      this.logger?.info({ orderId: order.id }, 'Pre-order push skipped: already sent')
      return
    }

    const all = await this.devices.listActiveRecipients()
    const recipients = this.options.orderAudience ? await this.options.orderAudience(all) : all
    if (!recipients.length) {
      this.logger?.debug('Pre-order push skipped: no registered devices')
      return
    }
    const sent = await this.send(recipients, preOrderPushData(order))
    if (sent) {
      this.logger?.info(
        { orderId: order.id, orderNumber: order.orderNumber, ...sent },
        'Pre-order push notification sent',
      )
    }
  }

  /**
   * Aviso de Lumi a los teléfonos de un usuario (Fase 3.1). `data` no lleva el texto del aviso: la
   * app lo pide con su sesión. Devuelve cuántos dispositivos lo aceptaron (0 sin FCM configurado).
   */
  async notifyUser(userId: string, data: Record<string, string>): Promise<number> {
    if (!this.ensureFirebase()) return 0
    const all = await this.devices.listRecipientsOf(userId)
    const recipients = this.options.lumiAudience ? await this.options.lumiAudience(all) : all
    if (!recipients.length) return 0
    const sent = await this.send(recipients, data)
    if (sent) this.logger?.info({ userId, type: data.type, ...sent }, 'Lumi push notification sent')
    return sent?.success ?? 0
  }

  /** Envía y desactiva los tokens que FCM da por inválidos. Nunca lanza. */
  private async send(
    recipients: PushRecipient[],
    data: Record<string, string>,
  ): Promise<{ success: number; failure: number } | null> {
    const tokens = recipients.map((r) => r.fcmToken)
    const message: MulticastMessage = { tokens, data, android: { priority: 'high' } }
    try {
      const res = await getMessaging().sendEachForMulticast(message)
      const invalidTokens: string[] = []
      res.responses.forEach((r: { success: boolean; error?: { code?: string } }, i: number) => {
        if (r.success) return
        const code = r.error?.code
        if (
          code === 'messaging/invalid-registration-token' ||
          code === 'messaging/registration-token-not-registered'
        ) {
          invalidTokens.push(tokens[i]!)
        }
      })
      if (invalidTokens.length) {
        await this.devices.deactivateTokens(invalidTokens)
        this.logger?.info({ count: invalidTokens.length }, 'Deactivated invalid FCM tokens')
      }
      return { success: res.successCount, failure: res.failureCount }
    } catch (err) {
      this.logger?.error({ err, type: data.type }, 'Failed to send push notification')
      return null
    }
  }
}

/**
 * Datos del push de pedido nuevo. Sin datos personales del cliente (nombre, teléfono, correo,
 * dirección): el payload pasa por FCM y queda en el dispositivo. El detalle se consulta en Lumia
 * Admin (y en LumiChat, con sesión, desde la Fase 1 de Lumi 2.0).
 */
export function preOrderPushData(order: OrderDomain): Record<string, string> {
  const itemCount = order.items.reduce((sum, i) => sum + i.quantity, 0)
  const orderNumber = order.orderNumber ?? order.id
  return {
    type: 'order.created',
    title: '🛍️ Nuevo pedido',
    body: `${orderNumber} · ${formatCop(order.total)} · ${itemCount} artículo${itemCount === 1 ? '' : 's'}`,
    orderId: order.id,
    orderNumber,
    total: String(order.total),
    itemCount: String(itemCount),
  }
}
