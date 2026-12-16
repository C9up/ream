import { describe, expect, it } from 'vitest'
import { HttpContext } from '../../src/http/HttpContext.js'
import type { RawRequest } from '../../src/http/Request.js'

function ctxWith(headers: Record<string, string>): HttpContext {
  const raw: RawRequest = { method: 'GET', path: '/', query: '', headers, body: '' }
  return new HttpContext('t', raw, {}, { pattern: '/', middleware: [] })
}

describe('HttpContext > locale detection', () => {
  it('takes the primary subtag of the first Accept-Language entry', () => {
    expect(ctxWith({ 'accept-language': 'fr-CH,fr;q=0.9,en;q=0.8' }).locale).toBe('fr')
  })

  it('lowercases and strips the region', () => {
    expect(ctxWith({ 'accept-language': 'PT-BR' }).locale).toBe('pt')
  })

  it('picks the entry with the highest q, not the first one', () => {
    expect(ctxWith({ 'accept-language': 'de;q=0.1, fr;q=0.9' }).locale).toBe('fr')
    expect(ctxWith({ 'accept-language': 'it;q=0.5, es;q=0.5' }).locale).toBe('it')
  })

  it('never picks a refused language, the wildcard or a malformed tag', () => {
    expect(ctxWith({ 'accept-language': 'en;q=0, fr' }).locale).toBe('fr')
    expect(ctxWith({ 'accept-language': '*, nl;q=0.5' }).locale).toBe('nl')
    expect(ctxWith({ 'accept-language': '../etc, sv;q=0.2' }).locale).toBe('sv')
    expect(ctxWith({ 'accept-language': '*' }).locale).toBe('en')
    expect(ctxWith({ 'accept-language': 'fr;q=0' }).locale).toBe('en')
  })

  it('defaults to en when the header is absent', () => {
    expect(ctxWith({}).locale).toBe('en')
  })

  it('remains a plain mutable field (middleware may override)', () => {
    const ctx = ctxWith({ 'accept-language': 'de' })
    expect(ctx.locale).toBe('de')
    ctx.locale = 'ja'
    expect(ctx.locale).toBe('ja')
  })
})
