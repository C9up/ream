/**
 * The memory store outlives the request that wrote to it.
 *
 * The container builds a new middleware for each request. The store belonged to
 * that instance, so a sign-in answered 200 and the next request was anonymous.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { Application } from '../../src/Application.js'
import {
  Container,
  createHttpKernel,
  type HttpContext,
  MiddlewareRegistry,
  Router,
} from '../../src/index.js'
import { CookieSigner } from '../../src/security/CookieSigner.js'
import { resolveMiddlewareEntry } from '../../src/server/Server.js'
import { clearApp, setApp } from '../../src/services/app.js'

const apps: Application[] = []

afterEach(() => {
  for (const app of apps.splice(0)) clearApp(app)
})

/** An application whose session middleware is registered the documented way. */
function start() {
  const app = new Application()
  app.setAppRoot(new URL('file:///project/'))
  app.config.loadFromObject({ session: { store: 'memory' } })
  setApp(app)
  apps.push(app)

  const container = new Container()
  container.singleton('encryption', () => new CookieSigner('k'.repeat(32)))
  const router = new Router()
  const session = resolveMiddlewareEntry(() => import('../../src/session/SessionMiddleware.js'))
  router
    .get('/login', async (ctx: HttpContext) => {
      ctx.session?.put('user', 7)
      ctx.response.json({})
    })
    .use(session)
  router
    .get('/me', async (ctx: HttpContext) => {
      ctx.response.json({ user: ctx.session?.get('user') ?? null })
    })
    .use(session)
  const kernel = createHttpKernel({ router, middleware: new MiddlewareRegistry(), container })
  return (path: string, cookie?: string) =>
    kernel({ method: 'GET', path, query: '', headers: cookie ? { cookie } : {}, body: '' })
}

/** The `name=value` part of the session cookie a response sets. */
function sessionCookie(headers: unknown): string {
  const found = /ream_session=[^;"]+/.exec(JSON.stringify(headers))
  if (found === null) throw new Error('no session cookie')
  return found[0]
}

describe('session > memory store built by the container', () => {
  it('keeps the session for the next request', async () => {
    const get = start()
    const cookie = sessionCookie((await get('/login')).headers)
    expect(JSON.parse((await get('/me', cookie)).body)).toEqual({ user: 7 })
  })

  it('does not share it with another application of the same process', async () => {
    const cookie = sessionCookie((await start()('/login')).headers)
    const other = start()
    expect(JSON.parse((await other('/me', cookie)).body)).toEqual({ user: null })
  })
})
