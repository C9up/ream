import 'reflect-metadata'
import { describe, expect, it } from 'vitest'
import type { HttpKernelRequest, HttpKernelResponse } from '../../src/HttpKernel.js'
import type { HyperServerLike } from '../../src/index.js'
import { Ignitor } from '../../src/index.js'

/**
 * The routes are frozen when the server starts, as AdonisJS does: its server
 * calls `router.commit()` while it boots, before it listens.
 */

type Kernel = (request: HttpKernelRequest) => Promise<HttpKernelResponse>

class RecordingServer implements HyperServerLike {
  kernel: Kernel | undefined
  listening = false
  onRequest(kernel: Kernel): void {
    this.kernel = kernel
  }
  async listen(): Promise<void> {
    this.listening = true
  }
  async port(): Promise<number> {
    return 0
  }
  async close(): Promise<void> {}
}

function app() {
  const server = new RecordingServer()
  const ignitor = new Ignitor({
    port: 0,
    serverFactory: () => server,
    gracefulShutdown: false,
  }).httpServer()
  const get = async (path: string): Promise<HttpKernelResponse> => {
    if (server.kernel === undefined) throw new Error('the server has no kernel')
    return server.kernel({ method: 'GET', path, query: '', headers: {}, body: '' })
  }
  return { ignitor, server, get }
}

describe('ignitor > the route table is committed at boot', () => {
  it('refuses a duplicate route name before the server listens', async () => {
    const { ignitor, server } = app()
    ignitor.routes((router) => {
      router.get('/a', () => 'a').as('same')
      router.get('/b', () => 'b').as('same')
    })

    await expect(ignitor.start()).rejects.toMatchObject({ code: 'E_DUPLICATE_ROUTE_NAME' })
    expect(server.listening).toBe(false)
    await ignitor.stop().catch(() => {})
  })

  it('refuses an unregistered controller before the server listens', async () => {
    const { ignitor, server } = app()
    ignitor.routes((router) => {
      router.get('/a', 'MissingController.index')
    })

    await expect(ignitor.start()).rejects.toMatchObject({ code: 'E_UNREGISTERED_CONTROLLER' })
    expect(server.listening).toBe(false)
    await ignitor.stop().catch(() => {})
  })

  it('never serves a route declared once the server runs', async () => {
    const { ignitor, get } = app()
    ignitor.routes((router) => {
      router.get('/a', () => 'a')
    })
    await ignitor.start()
    const router = ignitor.getRouter()
    expect(router.commited).toBe(true)

    router.get('/late', () => 'late')

    expect((await get('/a')).status).toBe(200)
    expect((await get('/late')).status).toBe(404)
    await ignitor.stop()
  })

  it('serves routes a preload read from a slow source, a database for one', async () => {
    const { ignitor, get } = app()
    const readPages = async (): Promise<string[]> => {
      await new Promise((resolve) => setTimeout(resolve, 20))
      return ['/about', '/contact']
    }
    ignitor.useRcFile({
      preloads: [
        async () => {
          for (const path of await readPages()) {
            ignitor.getRouter().get(path, (ctx) => ctx.response.send(path))
          }
        },
      ],
    })
    await ignitor.start()

    expect((await get('/about')).body).toBe('/about')
    expect((await get('/contact')).body).toBe('/contact')
    await ignitor.stop()
  })
})
