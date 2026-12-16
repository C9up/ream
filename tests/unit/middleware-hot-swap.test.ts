import { describe, expect, it } from 'vitest'
import { hotReloadHappened } from '../../src/dev/hmr.js'
import { HttpContext } from '../../src/http/HttpContext.js'
import type { RawRequest } from '../../src/http/Request.js'
import {
  type MiddlewareClass,
  resolveMiddlewareEntry,
  resolveParametrizedMiddlewareEntry,
} from '../../src/server/Server.js'

/**
 * A middleware edited under `ream dev` must run its new code on the next
 * request.
 *
 * The class is imported once and kept in a closure built at registration, and
 * nothing rebuilds that closure after a swap: the loader printed `invalidated`,
 * the PID stayed, and the old `handle` kept running. The import below stands
 * for the ESM loader: after a swap, importing again hands back the new module.
 */
const RAW: RawRequest = { method: 'GET', path: '/', query: '', headers: {}, body: '' }

function makeCtx(): HttpContext {
  return new HttpContext('req-1', RAW, {}, { pattern: '/', middleware: [] })
}

function versioned(tag: string): new () => MiddlewareClass {
  return class implements MiddlewareClass {
    async handle(ctx: HttpContext, next: () => Promise<void>, args?: unknown): Promise<void> {
      ctx.store.set('ran', args === undefined ? tag : `${tag}:${String(args)}`)
      await next()
    }
  }
}

/** A lazy import whose module changes when `current` is replaced, as a swapped file does. */
function swappable(): {
  load: () => Promise<{ default: new () => MiddlewareClass }>
  swap: (tag: string) => void
  imports: () => number
} {
  let current = versioned('old')
  let count = 0
  return {
    load: async () => {
      count += 1
      return { default: current }
    },
    swap: (tag) => {
      current = versioned(tag)
      hotReloadHappened()
    },
    imports: () => count,
  }
}

describe('middleware after a hot swap', () => {
  it('runs the new class of a lazily imported middleware', async () => {
    const module = swappable()
    const mw = resolveMiddlewareEntry(module.load)

    const first = makeCtx()
    await mw(first, async () => {})
    expect(first.store.get('ran')).toBe('old')

    module.swap('new')
    const second = makeCtx()
    await mw(second, async () => {})
    expect(second.store.get('ran')).toBe('new')
  })

  it('runs the new class of a named middleware, with its arguments', async () => {
    const module = swappable()
    const factory = resolveParametrizedMiddlewareEntry(module.load)
    const mw = factory('admin')

    const first = makeCtx()
    await mw(first, async () => {})
    expect(first.store.get('ran')).toBe('old:admin')

    module.swap('new')
    const second = makeCtx()
    await mw(second, async () => {})
    expect(second.store.get('ran')).toBe('new:admin')
  })

  it('still imports once while nothing is swapped', async () => {
    const module = swappable()
    const mw = resolveMiddlewareEntry(module.load)
    await mw(makeCtx(), async () => {})
    await mw(makeCtx(), async () => {})
    await mw(makeCtx(), async () => {})
    expect(module.imports()).toBe(1)
  })
})
