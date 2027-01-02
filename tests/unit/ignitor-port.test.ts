import 'reflect-metadata'
import { createServer } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import type { HttpKernelRequest, HttpKernelResponse } from '../../src/HttpKernel.js'
import type { HyperServerLike } from '../../src/index.js'
import { Ignitor } from '../../src/index.js'

/**
 * Where the bind port comes from, and WHEN it is read.
 *
 * `#start/env` is imported in `booting()` — that import is what loads `.env`
 * into `process.env`. Anything reading PORT before then reads the shell's
 * environment only, so a PORT set in `.env` bound nothing while every later
 * reader (the boot banner) reported it. The server said 3007 and listened on
 * 3000.
 */

class MockServer implements HyperServerLike {
  readonly boundPort: number
  constructor(port: number) {
    this.boundPort = port
  }
  onRequest(_cb: (req: HttpKernelRequest) => Promise<HttpKernelResponse>): void {}
  async listen(): Promise<void> {}
  async port(): Promise<number> {
    return this.boundPort
  }
  async close(): Promise<void> {}
}

function mockFactory() {
  let srv: MockServer | undefined
  return {
    factory: (p: number): HyperServerLike => {
      srv = new MockServer(p)
      return srv
    },
    boundPort: (): number => {
      if (!srv) throw new Error('server not created yet')
      return srv.boundPort
    },
  }
}

/**
 * A free port. Outside production the Ignitor moves to the next port when the
 * one asked for is taken, so a fixed number made these tests fail whenever
 * another process held it. It is drawn below the range the system hands out by
 * itself: a test running in parallel took one of those between this probe and
 * the start.
 */
async function freePort(): Promise<number> {
  for (;;) {
    const port = 20_000 + Math.floor(Math.random() * 10_000)
    const free = await new Promise<boolean>((resolve) => {
      const probe = createServer()
      probe.once('error', () => resolve(false))
      probe.listen(port, () => probe.close(() => resolve(true)))
    })
    if (free) return port
  }
}

const previousPort = process.env.PORT

afterEach(() => {
  if (previousPort === undefined) delete process.env.PORT
  else process.env.PORT = previousPort
})

describe('ignitor > bind port', () => {
  it('reads a PORT that only exists once booting() has run', async () => {
    delete process.env.PORT
    const port = await freePort()
    const { factory, boundPort } = mockFactory()
    const ignitor = new Ignitor({ serverFactory: factory, gracefulShutdown: false })
      .httpServer()
      // Exactly what a scaffolded bin/server.ts does: `#start/env` is imported
      // here, and importing it is what puts .env into process.env.
      .tap((app) => {
        app.booting(async () => {
          process.env.PORT = String(port)
        })
      })
    const app = await ignitor.start()
    expect(boundPort()).toBe(port)
    // And the accessor agrees with the socket, so a banner built from it
    // cannot contradict what was bound.
    expect(await app.port()).toBe(port)
    await app.stop()
  })

  it('lets an explicit port win over the environment', async () => {
    // A harness booting several applications in one process has already picked
    // an ephemeral port for each; the environment must not override that.
    const fromEnvironment = await freePort()
    const explicit = await freePort()
    process.env.PORT = String(fromEnvironment)
    const { factory, boundPort } = mockFactory()
    const app = await new Ignitor({
      port: explicit,
      serverFactory: factory,
      gracefulShutdown: false,
    })
      .httpServer()
      .start()
    expect(boundPort()).toBe(explicit)
    await app.stop()
  })

  it('falls back to 3000 when nothing sets a port', async () => {
    delete process.env.PORT
    const { factory, boundPort } = mockFactory()
    const app = await new Ignitor({ serverFactory: factory, gracefulShutdown: false })
      .httpServer()
      .start()
    // Dev mode may step past an occupied 3000, so assert the base, not equality.
    expect(boundPort()).toBeGreaterThanOrEqual(3000)
    expect(boundPort()).toBeLessThan(3020)
    await app.stop()
  })

  it('refuses a PORT that is not a port, by name', async () => {
    process.env.PORT = 'eighty'
    const { factory } = mockFactory()
    await expect(
      new Ignitor({ serverFactory: factory, gracefulShutdown: false }).httpServer().start(),
    ).rejects.toThrow(/PORT must be an integer/)
  })
})
