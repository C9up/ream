/**
 * A server-rendered form that fails validation goes back to the form with its
 * errors and its input flashed, as with AdonisJS's session middleware: proved
 * through the real HyperServer, the router, the session middleware and the
 * exception handler, then read back on the follow-up request.
 */
import { afterAll, describe, expect, it } from 'vitest'
import BodyParserMiddleware from '../../../src/bodyparser/BodyParserMiddleware.js'
import { Container } from '../../../src/container/Container.js'
import { createHttpKernel } from '../../../src/HttpKernel.js'
import type { HttpContext } from '../../../src/http/HttpContext.js'
import { MiddlewareRegistry } from '../../../src/middleware/Pipeline.js'
import { Router } from '../../../src/router/Router.js'
import { CookieSigner } from '../../../src/security/CookieSigner.js'
import SessionMiddleware from '../../../src/session/SessionMiddleware.js'
import { TestClient } from '../../../src/testing/TestClient.js'
import { HyperServer } from './loader.js'
import { asRequest } from './napi-request.js'

const networkAllowed = process.env.REAM_SKIP_NETWORK_TESTS !== '1'
const describeIfNetwork = networkAllowed ? describe : describe.skip

function signupKernel() {
  const container = new Container()
  container.singleton('encryption', () => new CookieSigner('test-app-key-32-bytes-long-xxxxxx'))
  container.singleton('validator:signup', () => ({
    validateResult: () => ({
      valid: false,
      errors: [{ field: 'email', message: 'The email field must be a valid email', rule: 'email' }],
    }),
  }))
  const session = new SessionMiddleware({ store: 'memory', cookieName: 'ream_session' })
  const bodyParser = new BodyParserMiddleware()
  const router = new Router()
  router.post('/signup', (ctx: HttpContext) => ctx.response.send('created')).validate('signup')
  router.get('/signup', (ctx: HttpContext) => {
    const flashed = ctx.session?.flashMessages
    ctx.response.json({
      inputErrorsBag: flashed?.get('inputErrorsBag') ?? null,
      errorsBag: flashed?.get('errorsBag') ?? null,
      input: flashed?.get('input') ?? null,
    })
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

describeIfNetwork('failed HTML form validation (real HyperServer)', () => {
  const kernel = signupKernel()
  const client = new TestClient(async () => {
    const server = new HyperServer(0)
    server.onRequest((raw) => kernel(asRequest(raw)))
    await server.listen()
    return { port: await server.port(), close: () => server.close() }
  })

  afterAll(async () => {
    await client.close()
  })

  it('flashes the errors and the input, redirects back, and the next request reads them', async () => {
    const refused = await client
      .post('/signup')
      .redirects(0)
      .header('accept', 'text/html')
      .header('referer', '/signup?plan=pro')
      .form({ email: 'not-an-email', password: 'correct horse', _csrf: 'tok123' })
      .send()

    expect(refused.status()).toBe(302)
    expect(refused.header('location')).toBe('/signup?plan=pro')
    const cookie = refused.cookie('ream_session')?.value
    if (cookie === undefined) throw new Error('the session was not committed')

    const form = await client.get('/signup').cookie('ream_session', cookie).send()
    expect(form.body()).toEqual({
      inputErrorsBag: { email: ['The email field must be a valid email'] },
      errorsBag: {
        E_VALIDATION_ERROR: 'The form could not be saved. Please check the errors below.',
      },
      // Never the password nor the CSRF token.
      input: { email: 'not-an-email' },
    })
  })
})
