/**
 * The HTML validation renderer, with a session, flashes the failure and
 * redirects back (AdonisJS's session middleware overrides it the same way):
 * the input stays out of the flash for an Inertia request, and the redirect
 * never follows a Referer to another site. The flow end to end, through the
 * native server and a follow-up request, is in
 * tests/integration/http/validation-flash-redirect.test.ts.
 */
import { describe, expect, it } from 'vitest'
import BodyParserMiddleware from '../../src/bodyparser/BodyParserMiddleware.js'
import { Container } from '../../src/container/Container.js'
import { createHttpKernel, type HttpKernelRequest } from '../../src/HttpKernel.js'
import type { HttpContext } from '../../src/http/HttpContext.js'
import { MiddlewareRegistry } from '../../src/middleware/Pipeline.js'
import { Router } from '../../src/router/Router.js'
import { CookieSigner } from '../../src/security/CookieSigner.js'
import SessionMiddleware from '../../src/session/SessionMiddleware.js'

function signupKernel() {
  const container = new Container()
  container.singleton('encryption', () => new CookieSigner('test-app-key-32-bytes-long-xxxxxx'))
  container.singleton('validator:signup', () => ({
    validateResult: () => ({
      valid: false,
      errors: [{ field: 'email', message: 'Invalid email', rule: 'email' }],
    }),
  }))
  const session = new SessionMiddleware({ store: 'memory', cookieName: 'ream_session' })
  const bodyParser = new BodyParserMiddleware()
  const router = new Router()
  router.post('/signup', (ctx: HttpContext) => ctx.response.send('created')).validate('signup')
  router.get('/signup', (ctx: HttpContext) => {
    ctx.response.json(ctx.session?.flashMessages.all() ?? null)
  })
  return createHttpKernel({
    router,
    container,
    middleware: new MiddlewareRegistry(),
    serverMiddleware: [
      (ctx, next) => session.handle(ctx, next),
      (ctx, next) => bodyParser.handle(ctx, next),
    ],
  })
}

function submit(headers: Record<string, string>): HttpKernelRequest {
  return {
    method: 'POST',
    path: '/signup',
    query: '',
    headers: {
      host: 'app.test',
      accept: 'text/html',
      'content-type': 'application/x-www-form-urlencoded',
      ...headers,
    },
    body: 'email=nope',
  }
}

function sessionCookie(headers: Record<string, unknown>): string {
  const raw = String(headers['set-cookie'] ?? '')
  const pair = raw
    .split('\n')
    .map((line) => line.split(';')[0] ?? '')
    .find((cookie) => cookie.startsWith('ream_session='))
  if (pair === undefined) throw new Error('the session was not committed')
  return pair
}

describe('failed HTML form validation with a session', () => {
  it('flashes the errors without the input for an Inertia request', async () => {
    const kernel = signupKernel()
    const refused = await kernel(submit({ referer: '/signup', 'x-inertia': 'true' }))
    expect(refused.status).toBe(302)
    expect(refused.headers.location).toBe('/signup')

    const form = await kernel({
      method: 'GET',
      path: '/signup',
      query: '',
      headers: { host: 'app.test', cookie: sessionCookie(refused.headers) },
      body: '',
    })
    const flashed = JSON.parse(form.body)
    expect(flashed.inputErrorsBag).toEqual({ email: ['Invalid email'] })
    expect(flashed).not.toHaveProperty('input')
  })

  it('never redirects off the site, whatever the Referer', async () => {
    const kernel = signupKernel()
    const offSite = await kernel(submit({ referer: 'https://evil.example/phish' }))
    expect(offSite.status).toBe(302)
    expect(offSite.headers.location).toBe('/')
    // Same host, but its path written as is would be `//evil.example/x`.
    const protocolRelative = await kernel(submit({ referer: 'http://app.test//evil.example/x' }))
    expect(protocolRelative.headers.location).toBe('/evil.example/x')
  })
})
