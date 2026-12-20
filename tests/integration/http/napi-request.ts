/**
 * Reading the request the native server hands a handler.
 *
 * The handler receives a `NativeRequest`, whose fields are getters. Each test
 * wants the five fields it actually uses, so ask for them here rather than
 * annotating the handler with a shape nobody guaranteed.
 */

/** What every test reads off a request. */
export interface NapiRequest {
  method: string
  path: string
  query: string
  headers: Record<string, string>
  body: string
}

function text(raw: object, name: string): string {
  const value: unknown = Reflect.get(raw, name)
  return typeof value === 'string' ? value : ''
}

function headerMap(raw: object): Record<string, string> {
  const value: unknown = Reflect.get(raw, 'headers')
  if (typeof value !== 'object' || value === null) return {}
  const out: Record<string, string> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string') out[key] = entry
  }
  return out
}

/** The five fields, from whatever the boundary handed over. */
export function asRequest(raw: object): NapiRequest {
  return {
    method: text(raw, 'method'),
    path: text(raw, 'path'),
    query: text(raw, 'query'),
    headers: headerMap(raw),
    body: text(raw, 'body'),
  }
}

/** A raw field the five above do not cover (`multipart`, `bodyBuffer`, …). */
export function rawField(raw: object, name: string): unknown {
  return Reflect.get(raw, name)
}
