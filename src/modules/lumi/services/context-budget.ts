/** Límite del contexto que acepta la IA Assistant (`context`, 2000 caracteres). */
export const ASSISTANT_CONTEXT_MAX_CHARS = 2000

/**
 * Une bloques de contexto en orden de prioridad (resumen de la conversación, recuerdos, pantalla…)
 * sin pasar del límite: los primeros entran completos y el último que no cabe se recorta.
 */
export function joinContext(...parts: Array<string | undefined>): string | undefined {
  const blocks = parts.filter((p): p is string => Boolean(p))
  if (!blocks.length) return undefined
  let out = ''
  for (const block of blocks) {
    const sep = out ? '\n\n' : ''
    const room = ASSISTANT_CONTEXT_MAX_CHARS - out.length - sep.length
    if (room <= 1) break
    out += sep + (block.length > room ? `${block.slice(0, room - 1)}…` : block)
  }
  return out
}
