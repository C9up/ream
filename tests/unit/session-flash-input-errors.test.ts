/**
 * `session.flashInputErrors(messages)` (`@adonisjs/session` 8.4.0): field
 * errors that do not come from a validation exception ("this email is already
 * registered") land in the same `inputErrorsBag` the `@inputError` tag and
 * Photon read. Messages are appended per field, and the bag has a null
 * prototype so a field named `constructor` or `__proto__` is an own entry.
 */
import { describe, expect, it } from 'vitest'
import { HttpContext } from '../../src/http/HttpContext.js'
import { CookieSigner } from '../../src/security/CookieSigner.js'
import { Session } from '../../src/session/Session.js'
import SessionMiddleware from '../../src/session/SessionMiddleware.js'
import {
  registerSessionTemplateTags,
  type TemplateTagEngine,
} from '../../src/session/templateTags.js'

const TTL = 3600

function flashedBag(session: Session): unknown {
  return session.responseFlashMessages.get('inputErrorsBag')
}

describe('ream > session.flashInputErrors', () => {
  it('appends messages per field, from a string or a list', () => {
    const s = new Session('sid')
    s.flashInputErrors({ email: 'Already registered' })
    s.flashInputErrors({ email: ['Blocked domain', 'Too long'], name: 'Required' })

    expect(flashedBag(s)).toEqual({
      email: ['Already registered', 'Blocked domain', 'Too long'],
      name: ['Required'],
    })
  })

  it('appends to the messages flashValidationErrors put in the bag', () => {
    const s = new Session('sid')
    s.flashValidationErrors(
      { code: 'E_VALIDATION_ERROR', messages: [{ field: 'email', message: 'Must be an email' }] },
      false,
    )
    s.flashInputErrors({ email: 'Already registered', terms: 'Must be accepted' })

    expect(flashedBag(s)).toEqual({
      email: ['Must be an email', 'Already registered'],
      terms: ['Must be accepted'],
    })
  })

  it('keeps fields named like Object.prototype members as own entries', () => {
    const s = new Session('sid')
    // A computed `__proto__` key is an own property, as a parsed form would give.
    s.flashInputErrors({ constructor: 'c1', ['__proto__']: ['p1'] })
    s.flashInputErrors({ constructor: 'c2', ['__proto__']: 'p2' })

    const bag = flashedBag(s)
    if (typeof bag !== 'object' || bag === null) throw new Error('no bag flashed')
    expect(Object.getPrototypeOf(bag)).toBeNull()
    expect(Object.getOwnPropertyNames(bag).sort()).toEqual(['__proto__', 'constructor'])
    expect(Reflect.get(bag, 'constructor')).toEqual(['c1', 'c2'])
    expect(Reflect.get(bag, '__proto__')).toEqual(['p1', 'p2'])
    // A field nobody flashed reads nothing, not an inherited member.
    expect(s.responseFlashMessages.get(['inputErrorsBag', 'toString'])).toBeUndefined()
  })

  it('flashValidationErrors survives a field named constructor or __proto__', () => {
    const s = new Session('sid')
    s.flashValidationErrors(
      {
        messages: [
          { field: 'constructor', message: 'c' },
          { field: '__proto__', message: 'p' },
        ],
      },
      false,
    )

    const bag = flashedBag(s)
    if (typeof bag !== 'object' || bag === null) throw new Error('no bag flashed')
    expect(Reflect.get(bag, 'constructor')).toEqual(['c'])
    expect(Reflect.get(bag, '__proto__')).toEqual(['p'])
  })
})

describe('ream > flashInputErrors on the next request', () => {
  const signer = new CookieSigner('test-app-key-32-bytes-long-xxxxxx')

  function request(cookie: string | undefined): HttpContext {
    const headers: Record<string, string> = { host: 'app.test' }
    if (cookie) headers.cookie = cookie
    const ctx = new HttpContext(
      'test',
      { method: 'GET', path: '/', query: '', headers, body: '' },
      {},
      { pattern: '/', middleware: [] },
    )
    ctx.setCookieSigner(signer)
    return ctx
  }

  function sessionCookie(ctx: HttpContext): string | undefined {
    return (ctx.response.getHeaders()['set-cookie'] ?? '')
      .split('\n')
      .map((line) => line.split(';')[0] ?? '')
      .find((pair) => pair.startsWith('ream_session='))
  }

  /** Runs `@inputError(field)` against the flash bag, as the engine would. */
  async function inputErrorTag(flashMessages: unknown, field: string): Promise<unknown> {
    let tag: Parameters<TemplateTagEngine['registerTag']>[0] | undefined
    registerSessionTemplateTags({
      registerTag: (candidate) => {
        if (candidate.tagName === 'inputError') tag = candidate
      },
    })
    if (tag === undefined) throw new Error('@inputError was never registered')
    let bound: unknown
    await tag.compile(
      undefined,
      { writeRaw: () => {} },
      {
        properties: { jsArg: field },
        renderBody: (locals) => {
          bound = locals?.$messages
          return ''
        },
        evaluate: (expression) => (expression === field ? field : flashMessages),
      },
    )
    return bound
  }

  for (const store of ['memory', 'cookie'] as const) {
    it(`reaches Photon's read and the @inputError tag (${store} store)`, async () => {
      const middleware = new SessionMiddleware({
        store,
        cookieName: 'ream_session',
        maxAge: TTL,
        secret: 'a-session-secret-of-32-characters!!',
      })

      const submit = request(undefined)
      await middleware.handle(submit, async () => {
        submit.session?.flashInputErrors({ email: 'Already registered', constructor: 'Reserved' })
      })
      const cookie = sessionCookie(submit)
      expect(cookie).toBeDefined()

      const form = request(cookie)
      await middleware.handle(form, async () => {
        const flashMessages = form.session?.flashMessages
        // The exact read Photon's getValidationErrors makes.
        expect(flashMessages?.get('inputErrorsBag', {})).toEqual({
          email: ['Already registered'],
          constructor: ['Reserved'],
        })
        expect(await inputErrorTag(flashMessages, 'email')).toEqual(['Already registered'])
        expect(await inputErrorTag(flashMessages, 'constructor')).toEqual(['Reserved'])
      })
    })
  }
})
