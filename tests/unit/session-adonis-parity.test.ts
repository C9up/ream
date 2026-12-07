/**
 * The AdonisJS session surface a migrated app calls: reflashing across a
 * redirect chain, the intended URL an auth middleware stores before sending
 * the user to login, and validation errors in the shape the `@error` tags read.
 */
import { describe, expect, it } from 'vitest'
import { HttpContext } from '../../src/http/HttpContext.js'
import { CookieSigner } from '../../src/security/CookieSigner.js'
import { Session } from '../../src/session/Session.js'
import SessionMiddleware from '../../src/session/SessionMiddleware.js'

const withPrevious = (flash: Record<string, unknown>): Session =>
  new Session('sid', { __flash: flash })

describe('ream > session reflash', () => {
  it('keeps the previous flash for one more request', () => {
    const s = withPrevious({ notice: 'saved', errorsBag: { a: 'x' } })
    s.reflash()
    expect(s.toJSON().__flash).toEqual({
      notice: 'saved',
      errorsBag: { a: 'x' },
    })
  })

  it('keeps only what is named', () => {
    const s = withPrevious({ notice: 'saved', noise: 1 })
    s.reflashOnly(['notice'])
    expect(s.toJSON().__flash).toEqual({ notice: 'saved' })
  })

  it('keeps everything but what is named', () => {
    const s = withPrevious({ notice: 'saved', noise: 1 })
    s.reflashExcept(['noise'])
    expect(s.toJSON().__flash).toEqual({ notice: 'saved' })
  })
})

describe('ream > intended URL', () => {
  it('remembers where the user was heading, then forgets it', () => {
    const s = new Session('sid')
    expect(s.getIntendedUrl()).toBeNull()

    s.setIntendedUrl('/admin/reports')
    expect(s.getIntendedUrl()).toBe('/admin/reports')

    // The usual call right after a successful login.
    expect(s.pullIntendedUrl()).toBe('/admin/reports')
    expect(s.getIntendedUrl()).toBeNull()
  })

  it('can be cleared without being read', () => {
    const s = new Session('sid')
    s.setIntendedUrl('/x')
    s.clearIntendedUrl()
    expect(s.getIntendedUrl()).toBeNull()
  })
})

describe('ream > validation errors', () => {
  it('flashes the shape the @error tags read, plus the input', () => {
    const s = new Session('sid')
    s.setInputReader(() => ({ email: 'not-an-email' }))
    s.flashValidationErrors({
      code: 'E_VALIDATION_ERROR',
      messages: [
        { field: 'email', message: 'Must be an email' },
        { field: 'email', message: 'Already taken' },
      ],
    })

    const flash = s.toJSON().__flash as Record<string, unknown>
    // `@inputError('email')` reads this one.
    expect(flash.inputErrorsBag).toEqual({
      email: ['Must be an email', 'Already taken'],
    })
    // `@errors` reads this one: one summary line per error code, as upstream.
    expect(flash.errorsBag).toEqual({
      E_VALIDATION_ERROR: 'The form could not be saved. Please check the errors below.',
    })
    // And the form keeps what the user typed.
    expect(flash.input).toEqual({ email: 'not-an-email' })
  })

  it('never flashes the password fields nor the CSRF token back', () => {
    const s = new Session('sid')
    s.setInputReader(() => ({
      email: 'ada@example.com',
      password: 'correct horse',
      password_confirmation: 'correct hors',
      passwordConfirmation: 'correct hors',
      _csrf: 'tok123',
      _method: 'PUT',
    }))
    s.flashValidationErrors({
      messages: [{ field: 'password_confirmation', message: 'does not match' }],
    })

    expect(s.toJSON().__flash).toEqual(
      expect.objectContaining({ input: { email: 'ada@example.com' } }),
    )
    expect(JSON.stringify(s.toJSON())).not.toMatch(/correct|tok123/)
  })

  it('can leave the input out', () => {
    const s = new Session('sid')
    s.setInputReader(() => ({ email: 'x' }))
    s.flashValidationErrors({ messages: [] }, false)
    expect((s.toJSON().__flash as Record<string, unknown>).input).toBeUndefined()
  })

  it('translates the summary through errors.<code> with the message count', () => {
    const s = new Session('sid')
    const calls: unknown[] = []
    s.setTranslator((identifier, data, fallback) => {
      calls.push([identifier, data, fallback])
      return `${identifier}:${String(data.count)}`
    })
    s.flashValidationErrors(
      {
        code: 'E_VALIDATION_ERROR',
        messages: [
          { field: 'email', message: 'Must be an email' },
          { field: 'name', message: 'Required' },
        ],
      },
      false,
    )
    expect((s.toJSON().__flash as Record<string, unknown>).errorsBag).toEqual({
      E_VALIDATION_ERROR: 'errors.E_VALIDATION_ERROR:2',
    })
    expect(calls).toEqual([
      [
        'errors.E_VALIDATION_ERROR',
        { count: 2 },
        'The form could not be saved. Please check the errors below.',
      ],
    ])
  })

  it('flashErrors calls add up instead of replacing each other', () => {
    const s = new Session('sid')
    s.flashErrors({ E_A: 'first' })
    s.flashErrors({ E_B: 'second' })
    s.flashValidationErrors({ messages: [{ field: 'email', message: 'Required' }] }, false)
    expect((s.toJSON().__flash as Record<string, unknown>).errorsBag).toEqual({
      E_A: 'first',
      E_B: 'second',
      E_VALIDATION_ERROR: 'The form could not be saved. Please check the errors below.',
    })
  })

  it('merges an object flash deeply, with lodash merge semantics', () => {
    const s = new Session('sid')
    s.flash({ form: { errors: ['a', 'b'], meta: { step: 1 } }, keep: 'k' })
    s.flash({ form: { errors: ['c'], meta: { page: 2 } }, keep: undefined })
    expect(s.toJSON().__flash).toEqual({
      // Arrays merge index by index, as lodash `merge` does upstream.
      form: { errors: ['c', 'b'], meta: { step: 1, page: 2 } },
      // An undefined never overwrites a flashed value.
      keep: 'k',
    })
  })

  it('merges deeply without walking into or changing a prototype', () => {
    const s = new Session('sid')
    const first = { bag: JSON.parse('{"__proto__":{"polluted":true},"constructor":"c"}') }
    s.flash(first)
    s.flash({ bag: JSON.parse('{"__proto__":{"also":true},"other":1}') })

    const flash = s.toJSON().__flash as Record<string, unknown>
    const bag = flash.bag
    if (typeof bag !== 'object' || bag === null) throw new Error('no bag flashed')
    expect(Object.getPrototypeOf(bag)).toBeNull()
    expect(Object.getOwnPropertyNames(bag).sort()).toEqual(['__proto__', 'constructor', 'other'])
    expect(Reflect.get(bag, '__proto__')).toEqual({ polluted: true, also: true })
    expect(Reflect.get(bag, 'constructor')).toBe('c')
    expect(Reflect.get({}, 'polluted')).toBeUndefined()
    expect(Reflect.get({}, 'also')).toBeUndefined()
    // The caller's objects are left as they were.
    expect(Object.getOwnPropertyNames(first.bag).sort()).toEqual(['__proto__', 'constructor'])
  })

  it('flashes an input named __proto__ back as an ordinary field', () => {
    const s = new Session('sid')
    s.setInputReader(() => JSON.parse('{"__proto__":"p","email":"ada@example.com"}'))
    s.flashExcept(['password'])
    const input = (s.toJSON().__flash as Record<string, unknown>).input
    if (typeof input !== 'object' || input === null) throw new Error('no input flashed')
    expect(Object.getOwnPropertyNames(input).sort()).toEqual(['__proto__', 'email'])
    expect(Reflect.get(input, '__proto__')).toBe('p')

    s.flashOnly(['__proto__'])
    const picked = (s.toJSON().__flash as Record<string, unknown>).input
    if (typeof picked !== 'object' || picked === null) throw new Error('no input flashed')
    expect(Object.getOwnPropertyNames(picked)).toEqual(['__proto__'])
    expect(Reflect.get(picked, '__proto__')).toBe('p')
  })

  it("translates the summary through the request's i18n", async () => {
    const ctx = new HttpContext(
      'test',
      { method: 'POST', path: '/', query: '', headers: { host: 'app.test' }, body: '' },
      {},
      { pattern: '/', middleware: [] },
    )
    ctx.setCookieSigner(new CookieSigner('test-app-key-32-bytes-long-xxxxxx'))
    Reflect.set(ctx, 'i18n', {
      t: (identifier: string, data: { count: number }) =>
        `${identifier} (${data.count}) translated`,
    })
    const middleware = new SessionMiddleware({
      store: 'memory',
      cookieName: 'ream_session',
      maxAge: 3600,
      secret: 'a-session-secret-of-32-characters!!',
    })
    let bag: unknown
    await middleware.handle(ctx, async () => {
      ctx.session?.flashValidationErrors(
        { code: 'E_VALIDATION_ERROR', messages: [{ field: 'email', message: 'Required' }] },
        false,
      )
      bag = ctx.session?.responseFlashMessages.get('errorsBag')
    })
    expect(bag).toEqual({ E_VALIDATION_ERROR: 'errors.E_VALIDATION_ERROR (1) translated' })
  })

  it('flashErrors puts a collection straight in the errors bag', () => {
    const s = new Session('sid')
    s.flashErrors({ name: 'Required', email: ['Invalid', 'Taken'] })
    expect((s.toJSON().__flash as Record<string, unknown>).errorsBag).toEqual({
      name: 'Required',
      email: ['Invalid', 'Taken'],
    })
  })
})
