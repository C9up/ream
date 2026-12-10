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

  const reflashes: Array<[string, (s: Session) => void]> = [
    ['reflash', (s) => s.reflash()],
    ['reflashOnly', (s) => s.reflashOnly(['notice', '__proto__'])],
    ['reflashExcept', (s) => s.reflashExcept(['noise'])],
  ]
  it.each(reflashes)('lets a fresh flash win over %s, whatever the call order', (_, reflash) => {
    const previous = JSON.parse('{"notice":"old","noise":1,"__proto__":"p"}')
    const before = withPrevious(previous)
    before.flash('notice', 'new')
    reflash(before)
    const after = withPrevious(previous)
    reflash(after)
    after.flash('notice', 'new')

    for (const s of [before, after]) {
      const flash = s.toJSON().__flash
      if (typeof flash !== 'object' || flash === null) throw new Error('nothing flashed')
      // The reflashed messages are spread under the fresh ones, never stored
      // under their own entry.
      expect(Object.getPrototypeOf(flash)).toBeNull()
      expect(
        Object.getOwnPropertyNames(flash)
          .filter((key) => key !== 'noise')
          .sort(),
      ).toEqual(['__proto__', 'notice'])
      expect(Reflect.get(flash, 'notice')).toBe('new')
      expect(Reflect.get(flash, '__proto__')).toBe('p')
    }
  })

  it('replaces what an earlier reflash kept', () => {
    const s = withPrevious({ notice: 'saved', noise: 1 })
    s.reflashOnly(['notice'])
    s.reflashOnly(['noise'])
    expect(s.toJSON().__flash).toEqual({ noise: 1 })
  })

  it('keeps an app message named reflashed as it was flashed', () => {
    const text = new Session('sid')
    text.flash('reflashed', 'message')
    expect(text.toJSON().__flash).toEqual({ reflashed: 'message' })

    const record = new Session('sid')
    record.flash({ reflashed: { notice: 'message' } })
    expect(record.toJSON().__flash).toEqual({ reflashed: { notice: 'message' } })

    for (const reflashFirst of [true, false]) {
      const s = withPrevious({ notice: 'old', reflashed: 'old' })
      if (reflashFirst) s.reflash()
      s.flash('reflashed', 'new')
      if (!reflashFirst) s.reflash()
      expect(s.toJSON().__flash).toEqual({ notice: 'old', reflashed: 'new' })
      expect(s.responseFlashMessages.all()).toEqual({ notice: 'old', reflashed: 'new' })
    }
  })
})

describe('ream > session flash values', () => {
  const STORE_IN_FLASH = Symbol.for('store_in_flash')

  it('stores nothing for an empty value under a key', () => {
    const s = new Session('sid')
    for (const value of ['', 0, false, null, undefined]) s.flash('empty', value)
    expect(s.toJSON()).toEqual({})
    expect(s.isDirty()).toBe(false)
  })

  it('leaves out an object that opted out of the flash store', () => {
    const s = new Session('sid')
    const upload = { name: 'cv.pdf', [STORE_IN_FLASH]: false }
    s.flash('upload', upload)
    s.flash({ file: upload, note: 'kept', kept: { [STORE_IN_FLASH]: true, id: 1 } })
    expect(s.toJSON().__flash).toEqual({ note: 'kept', kept: { id: 1 } })
  })
})

describe('ream > session flash key paths', () => {
  /** The session the next request sees, through a JSON store. */
  const nextRequest = (s: Session): Session =>
    new Session('sid', JSON.parse(JSON.stringify(s.toJSON())))

  it('nests a dotted key, as lodash set does', () => {
    const s = new Session('sid')
    const form = { title: 'draft' }
    s.flash('form', form)
    s.flash('form.notice', 'saved')
    s.flash('items', ['a', 'b'])
    s.flash('items.1', 'c')
    // A value flashed earlier is copied on the way, never mutated.
    expect(form).toEqual({ title: 'draft' })

    const next = nextRequest(s)
    expect(next.flashMessages.all()).toEqual({
      form: { title: 'draft', notice: 'saved' },
      items: ['a', 'c'],
    })
    expect(next.flashMessages.get('form.notice')).toBe('saved')
    expect(next.old('form.notice')).toBe('saved')
  })

  it('reads back a flat key that holds a dot', () => {
    const s = new Session('sid')
    s.flash({ 'form.notice': 'flat' })
    s.flash('form.title', 'nested')

    const next = nextRequest(s)
    expect(next.flashMessages.get('form.notice')).toBe('flat')
    expect(next.flashMessages.has('form.notice')).toBe(true)
    expect(next.flashMessages.get('form.title')).toBe('nested')
    expect(next.old('form.notice')).toBe('flat')
  })

  it('never reaches a prototype through a key path', () => {
    const s = new Session('sid')
    s.flash('__proto__.polluted', 'a')
    s.flash('constructor.prototype.polluted', 'b')
    s.flash('notice.__proto__.polluted', 'c')
    expect(Reflect.get({}, 'polluted')).toBeUndefined()

    const flash = s.toJSON().__flash
    if (typeof flash !== 'object' || flash === null) throw new Error('nothing flashed')
    const proto = Reflect.get(flash, '__proto__')
    expect(Object.getPrototypeOf(proto)).toBeNull()
    expect(proto).toEqual({ polluted: 'a' })

    const next = nextRequest(s)
    expect(next.flashMessages.get('__proto__.polluted')).toBe('a')
    expect(next.flashMessages.get('constructor.prototype.polluted')).toBe('b')
    expect(next.flashMessages.get('notice.__proto__.polluted')).toBe('c')
  })

  it('reflashes only or all but a key path, as lodash pick and omit do', () => {
    const previous = JSON.parse(
      '{"errorsBag":{"email":"bad","name":"short"},"notice":"n","a.b":1,"__proto__":{"x":1,"y":2}}',
    )
    const only = withPrevious(previous)
    only.reflashOnly(['errorsBag.email', 'a.b', '__proto__.x'])
    const kept = only.toJSON().__flash
    if (typeof kept !== 'object' || kept === null) throw new Error('nothing flashed')
    expect(Object.getOwnPropertyNames(kept).sort()).toEqual(['__proto__', 'a.b', 'errorsBag'])
    expect(Reflect.get(kept, 'errorsBag')).toEqual({ email: 'bad' })
    expect(Reflect.get(kept, '__proto__')).toEqual({ x: 1 })

    const except = withPrevious(previous)
    except.reflashExcept(['errorsBag.email', 'a.b', '__proto__.x'])
    const rest = except.toJSON().__flash
    if (typeof rest !== 'object' || rest === null) throw new Error('nothing flashed')
    expect(Object.getOwnPropertyNames(rest).sort()).toEqual(['__proto__', 'errorsBag', 'notice'])
    expect(Reflect.get(rest, 'errorsBag')).toEqual({ name: 'short' })
    expect(Reflect.get(rest, '__proto__')).toEqual({ y: 2 })
    // What this request reads of the previous flash is left whole.
    expect(except.flashMessages.get('errorsBag.email')).toBe('bad')
    expect(Reflect.get({}, 'x')).toBeUndefined()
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
