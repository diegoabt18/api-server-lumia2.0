import type { RedisClient } from '../../../database/connections/redis.manager.js'

/**
 * Deduplicación por ventana (Lumi 2.0, Fase 3.1): el mismo tema en la misma ventana produce un solo
 * aviso. Complementa al índice único `(userId, dedupKey)` de `notifications`, que evita repetir una
 * misma ocurrencia; la ventana evita ráfagas de ocurrencias distintas del mismo tema (p. ej. una
 * rutina que se dispara varias veces seguidas).
 */
export interface EventDedup {
  /** true la primera vez que se ve `key` en `windowMs`; false si ya se vio. */
  firstInWindow(key: string, windowMs: number): Promise<boolean>
}

const PREFIX = 'lumia:lumi:dedup:'

/** Con Redis (obligatorio en producción): compartida entre instancias. */
export class RedisEventDedup implements EventDedup {
  constructor(private readonly redis: NonNullable<RedisClient>) {}

  async firstInWindow(key: string, windowMs: number): Promise<boolean> {
    const res = await this.redis.set(`${PREFIX}${key}`, '1', 'PX', windowMs, 'NX')
    return res === 'OK'
  }
}

/** Sin Redis (desarrollo, pruebas): solo dentro de este proceso. */
export class MemoryEventDedup implements EventDedup {
  private readonly seen = new Map<string, number>()

  constructor(private readonly now: () => number = () => Date.now()) {}

  async firstInWindow(key: string, windowMs: number): Promise<boolean> {
    const now = this.now()
    const until = this.seen.get(key)
    if (until !== undefined && until > now) return false
    this.seen.set(key, now + windowMs)
    if (this.seen.size > 10_000) {
      for (const [k, v] of this.seen) if (v <= now) this.seen.delete(k)
    }
    return true
  }
}
