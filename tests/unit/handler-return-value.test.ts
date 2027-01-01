import { describe, expect, it } from 'vitest'
import { createHttpKernel, type HttpKernelResponse } from '../../src/HttpKernel.js'
import type { HttpContext } from '../../src/http/HttpContext.js'
import { MiddlewareRegistry } from '../../src/middleware/Pipeline.js'
import { type RouteHandlerFunction, Router } from '../../src/router/Router.js'

/**
 * What a route handler returns is the response body, as in AdonisJS
 * (`useReturnValue`), unless the handler answered by itself.
 */

async function answer(
  handler: RouteHandlerFunction,
  prepare?: (router: Router) => void,
): Promise<HttpKernelResponse> {
  const router = new Router()
  prepare?.(router)
  router.get('/x', handler)
  const kernel = createHttpKernel({ router, middleware: new MiddlewareRegistry() })
  return kernel({ method: 'GET', path: '/x', query: '', headers: {}, body: '' })
}

describe('a route handler returns the body', () => {
  it.each([
    ['a string', () => 'hello', 'hello', 'text/plain; charset=utf-8'],
    ['markup', async () => '<p>hi</p>', '<p>hi</p>', 'text/html; charset=utf-8'],
    ['an object', () => ({ ok: true }), '{"ok":true}', 'application/json'],
    ['a list', () => [1, 2], '[1,2]', 'application/json'],
    ['zero', () => 0, '0', 'text/plain'],
    ['false', () => false, 'false', 'text/plain'],
    [
      'a date',
      () => new Date('2027-01-01T00:00:00Z'),
      '2027-01-01T00:00:00.000Z',
      'text/plain; charset=utf-8',
    ],
  ])('%s', async (_name, handler, body, type) => {
    const response = await answer(handler)
    expect(response.status).toBe(200)
    expect(response.body).toBe(body)
    expect(response.headers['content-type']).toBe(type)
  })

  it('a controller method', async () => {
    class PostsController {
      async index(): Promise<{ posts: string[] }> {
        return { posts: ['a'] }
      }
    }
    const router = new Router()
    router.get('/x', [PostsController, 'index'])
    const kernel = createHttpKernel({ router, middleware: new MiddlewareRegistry() })
    const response = await kernel({ method: 'GET', path: '/x', query: '', headers: {}, body: '' })
    expect(response.body).toBe('{"posts":["a"]}')
  })

  it('binary data, as its bytes', async () => {
    const response = await answer(() => new Uint8Array([0, 255, 7]).subarray(1))
    expect(Buffer.from(response.body, 'base64')).toEqual(Buffer.from([255, 7]))
  })

  it('a web Response, with its status, headers, cookies and body', async () => {
    const response = await answer(() => {
      const web = new globalThis.Response('teapot', { status: 418, headers: { 'x-pot': 'tea' } })
      web.headers.append('set-cookie', 'a=1')
      web.headers.append('set-cookie', 'b=2')
      return web
    })
    expect(response.status).toBe(418)
    expect(response.headers['x-pot']).toBe('tea')
    expect(response.headers['set-cookie']?.split('\n')).toEqual(['a=1', 'b=2'])
    expect(Buffer.from(response.body, 'base64').toString()).toBe('teapot')
  })

  it('keeps the status and the type the handler chose', async () => {
    const response = await answer(({ response }: HttpContext) => {
      response.status(201).type('application/vnd.api+json')
      return { data: null }
    })
    expect(response.status).toBe(201)
    expect(response.headers['content-type']).toContain('application/vnd.api+json')
  })
})

/** A handler that answers through the context, then returns something else. */
function answersThenReturns(respond: (ctx: HttpContext) => void): RouteHandlerFunction {
  return (ctx) => {
    respond(ctx)
    return { ignored: true }
  }
}

describe('a returned value never replaces an answer', () => {
  it.each<[string, RouteHandlerFunction, number, string]>([
    ['sent', answersThenReturns(({ response }) => response.send('sent')), 200, 'sent'],
    ['no content', answersThenReturns(({ response }) => response.noContent()), 204, ''],
    [
      'empty with its own status',
      answersThenReturns(({ response }) => response.notFound()),
      404,
      '',
    ],
    ['the response itself', ({ response }) => response.status(202), 202, ''],
    ['nothing returned', () => {}, 200, ''],
  ])('%s', async (_name, handler, status, body) => {
    const response = await answer(handler)
    expect(response.status).toBe(status)
    expect(response.body).toBe(body)
  })

  it('a redirect', async () => {
    const response = await answer(
      answersThenReturns((ctx) => ctx.response.redirect().toPath('/login')),
    )
    expect(response.status).toBe(302)
    expect(response.headers.location).toBe('/login')
    expect(response.body).not.toContain('ignored')
  })

  it('what a middleware returns is not the body', async () => {
    const router = new Router()
    router
      .get('/x', () => 'handler')
      .use(async (_ctx, next) => {
        await next()
      })
    const kernel = createHttpKernel({ router, middleware: new MiddlewareRegistry() })
    const response = await kernel({ method: 'GET', path: '/x', query: '', headers: {}, body: '' })
    expect(response.body).toBe('handler')
  })
})

describe('an empty body', () => {
  it.each<[string, RouteHandlerFunction, number]>([
    ['null is 204', () => null, 204],
    ["'' is 204", () => '', 204],
    ['send(null) is 204', ({ response }) => response.send(null), 204],
    ['an explicit 200 stays', ({ response }) => response.ok(null), 200],
    ['an explicit 401 stays', ({ response }) => response.status(401).send(''), 401],
  ])('%s', async (_name, handler, status) => {
    const response = await answer(handler)
    expect(response.status).toBe(status)
    expect(response.body).toBe('')
  })

  it('a later body is not held to the 204 of an earlier one', async () => {
    const response = await answer(({ response }) => {
      response.send(null)
      response.send('late')
    })
    expect(response.status).toBe(200)
    expect(response.body).toBe('late')
  })

  it('a 204 and a 304 carry neither body nor content type', async () => {
    for (const status of [204, 304]) {
      const response = await answer(({ response }) => response.status(status).send('dropped'))
      expect(response.body).toBe('')
      expect(response.headers['content-type']).toBeUndefined()
    }
  })
})

describe('what cannot be sent', () => {
  it('a function answers 500, not its source', async () => {
    const response = await answer(() => () => 'secret')
    expect(response.status).toBe(500)
    expect(response.body).not.toContain('secret')
  })

  it('an error raised after a binary body is readable JSON', async () => {
    const router = new Router()
    router
      .get('/x', ({ response }) => {
        response.type('application/pdf').send(Buffer.from([1, 2]))
      })
      .use(async (_ctx, next) => {
        await next()
        throw new Error('after')
      })
    const kernel = createHttpKernel({ router, middleware: new MiddlewareRegistry() })
    const response = await kernel({
      method: 'GET',
      path: '/x',
      query: '',
      headers: { accept: 'application/json' },
      body: '',
    })
    expect(response.status).toBe(500)
    expect(response.headers['x-ream-body-encoding']).toBeUndefined()
    expect(response.headers['content-type']).toContain('application/json')
    expect(JSON.parse(response.body)).toHaveProperty('error')
  })
})
