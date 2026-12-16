/**
 * Under `ream dev` the `@c9up/ream/hot` loader owns change detection.
 *
 * The Ignitor used to start its own watcher in development regardless, which
 * watched the same directories a second time and told every error listener
 * "a process restart is required" for an edit the loader had just swapped in
 * place, with no restart at all. It is kept for a host that embeds the Ignitor
 * without the loader, where the message is true.
 */
import 'reflect-metadata'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createHyperServerFactory } from '../../src/bootstrap/hyper-server.js'
import type { ErrorEvent } from '../../src/ErrorBoundary.js'
import { Ignitor } from '../../src/index.js'

const LOADER = Symbol.for('ream.dev.hotLoader')

describe('Ignitor > dev watcher and the hot loader', () => {
  const savedEnv = process.env.NODE_ENV
  let ignitor: Ignitor | undefined
  let dir = ''

  beforeEach(() => {
    process.env.NODE_ENV = 'development'
    dir = mkdtempSync(join(tmpdir(), 'ream-hot-watcher-'))
  })

  afterEach(async () => {
    await ignitor?.stop()
    ignitor = undefined
    Reflect.deleteProperty(globalThis, LOADER)
    rmSync(dir, { recursive: true, force: true })
    if (savedEnv === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = savedEnv
  })

  /** Boot, save a file in the watched directory, and return what the listeners heard. */
  async function editUnderWatch(): Promise<ErrorEvent[]> {
    const events: ErrorEvent[] = []
    const app = new Ignitor({
      port: 0,
      gracefulShutdown: false,
      serverFactory: createHyperServerFactory(),
      watchDirs: [dir],
    })
    ignitor = app
    await app
      .onError((event) => {
        if (event.source === 'HotReload') events.push(event)
      })
      .routes((router) => router.get('/', ({ response }) => response.json({ ok: true })))
      .httpServer()
      .start()
    writeFileSync(join(dir, 'UsersController.ts'), 'export default class {}\n')
    // The watcher debounces for 50ms; this leaves it ample time to report.
    await new Promise((resolve) => setTimeout(resolve, 400))
    return events
  }

  const restartNotice = (events: ErrorEvent[]): boolean =>
    events.some((event) => event.message.includes('a process restart is required'))

  it('reports a change when no hot loader runs in the process', async () => {
    expect(restartNotice(await editUnderWatch())).toBe(true)
  })

  it('stays silent when the hot loader runs, since it swaps the module itself', async () => {
    Reflect.set(globalThis, LOADER, true)
    expect(await editUnderWatch()).toEqual([])
  })
})
