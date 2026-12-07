/**
 * Internal: shared by the exceptions that translate their message and by the
 * session's validation summary. Not part of any public entry point.
 */
import type { HttpContext } from './HttpContext.js'

/**
 * `identifier` translated through the request's i18n service
 * (`ctx.i18n.t(identifier, data, { defaultValue })`, the shape of the
 * ecosystem's i18n package), `fallback` without one. Read structurally: ream
 * does not depend on the i18n package.
 */
export function translate(
  ctx: HttpContext,
  identifier: string,
  data: Record<string, unknown>,
  fallback: string,
): string {
  const i18n: unknown = Reflect.get(ctx, 'i18n')
  if (typeof i18n !== 'object' || i18n === null) return fallback
  const t: unknown = Reflect.get(i18n, 't')
  if (typeof t !== 'function') return fallback
  const translated: unknown = Reflect.apply(t, i18n, [identifier, data, { defaultValue: fallback }])
  return typeof translated === 'string' ? translated : fallback
}
