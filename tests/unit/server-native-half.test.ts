import { describe, expect, it } from 'vitest'
import type { HttpContext } from '../../src/http/HttpContext.js'
import { type HyperServerLike, Ignitor } from '../../src/index.js'
import type { MiddlewareEntry } from '../../src/server/Server.js'

const half = { file: '/pkg/index.node', config: '{"a":1}' }

class WithHalf {
  static async native() {
    return half
  }
  async handle(_ctx: HttpContext, next: () => Promise<void>) {
    await next()
  }
}

class WithoutHalf {
  async handle(_ctx: HttpContext, next: () => Promise<void>) {
    await next()
  }
}

const withHalf: MiddlewareEntry = async () => ({ default: WithHalf })
const withoutHalf: MiddlewareEntry = async () => ({ default: WithoutHalf })

/** What an application starting with `middleware` loads, and when. */
async function calls(middleware: MiddlewareEntry[], mode = 'production'): Promise<string[]> {
  const seen: string[] = []
  const server: HyperServerLike = {
    onRequest() {},
    loadModule: (file, config) => void seen.push(`load ${file} ${config}`),
    listen: async () => void seen.push('listen'),
    port: async () => 0,
    close: async () => {},
  }
  const before = process.env.NODE_ENV
  process.env.NODE_ENV = mode
  const ignitor = new Ignitor({ port: 0, gracefulShutdown: false, serverFactory: () => server })
  try {
    ignitor.httpServer()
    ignitor.getServer().use(middleware)
    await ignitor.start()
  } finally {
    await ignitor.stop()
    process.env.NODE_ENV = before
  }
  return seen
}

describe('the native half of a server middleware', () => {
  it('is loaded before the server listens', async () => {
    expect(await calls([withHalf, withoutHalf])).toEqual(['load /pkg/index.node {"a":1}', 'listen'])
  })

  it('is left alone behind another middleware, which it would silence', async () => {
    expect(await calls([withoutHalf, withHalf])).toEqual(['listen'])
    expect(await calls([async (_ctx, next) => next(), withHalf])).toEqual(['listen'])
  })

  it('is left alone in development, behind the pages of the framework', async () => {
    expect(await calls([withHalf], 'development')).toEqual(['listen'])
  })

  it('is optional', async () => {
    expect(await calls([])).toEqual(['listen'])
  })
})
