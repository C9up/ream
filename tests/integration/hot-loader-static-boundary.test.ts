/**
 * The hot loader, end to end, on a boundary imported statically.
 *
 * A boundary is swapped by bumping its version, which only matters to an
 * importer that asks for it again — a dynamic `import()`. A static import
 * binds once, at link time, so swapping a boundary imported that way printed
 * `invalidated`, kept the process, and kept serving the old code without a
 * word. Such a change has to restart the process instead.
 *
 * The `hotHook` options that act on the same edges are tested here too:
 * `ignore`, `throwWhenBoundariesAreNotDynamicallyImported`, and the warning for
 * what the loader does not act on.
 *
 * `@c9up/ream/hot` registers module hooks the moment it is imported, which a
 * test cannot undo, so it runs in a child process against a scratch project.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { type HotRun, startHotLoader, stopHotLoader } from '../__helpers__/hotLoader.js'

/** Reads both values on every line it is sent: one bound statically, one imported per read. */
const SERVER = `import { createInterface } from 'node:readline'
import { value as staticValue } from '../app/Static.js'
createInterface({ input: process.stdin }).on('line', async () => {
  const dynamic = await import('../app/Dynamic.js')
  console.log(\`static=\${staticValue} dynamic=\${dynamic.value}\`)
})
console.log('ready')
`

describe('hot loader > a boundary imported statically', () => {
  let root = ''
  let run: HotRun | undefined

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'ream-hot-static-'))
    mkdirSync(join(root, 'app'))
    mkdirSync(join(root, 'bin'))
    writeFileSync(join(root, 'app', 'Static.js'), 'export const value = 1\n')
    writeFileSync(join(root, 'app', 'Dynamic.js'), 'export const value = 1\n')
    writeFileSync(join(root, 'bin', 'server.js'), SERVER)
  })

  afterEach(async () => {
    await stopHotLoader(run)
    run = undefined
    rmSync(root, { recursive: true, force: true })
  })

  function start(hotHook: Record<string, unknown> = {}): HotRun {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ type: 'module', hotHook: { boundaries: ['./app/*.js'], ...hotHook } }),
    )
    return startHotLoader(root)
  }

  it('restarts instead of swapping it', async () => {
    run = start()
    await run.waitFor('ready')
    run.read()
    await run.waitFor('static=1 dynamic=1')

    writeFileSync(join(root, 'app', 'Static.js'), 'export const value = 2\n')
    // The bug announced the swap and lived on; the fix announces an update and exits.
    await run.waitFor('app/Static.js')

    expect(run.output()).not.toContain('invalidated app/Static.js')
    expect(await run.exited).toBe(75)
    expect(run.output()).toContain('update app/Static.js')
  }, 15_000)

  it('still swaps a boundary that is only imported dynamically', async () => {
    run = start()
    await run.waitFor('ready')
    run.read()
    await run.waitFor('static=1 dynamic=1')

    writeFileSync(join(root, 'app', 'Dynamic.js'), 'export const value = 2\n')
    await run.waitFor('invalidated app/Dynamic.js')
    run.read()
    await run.waitFor('dynamic=2')

    expect(run.output()).toContain('static=1 dynamic=2')
    expect(run.child.exitCode).toBeNull()
  }, 15_000)

  it('does nothing for a file hotHook.ignore names', async () => {
    run = start({ ignore: ['./app/Dynamic.js'] })
    await run.waitFor('ready')
    run.read()
    await run.waitFor('static=1 dynamic=1')

    writeFileSync(join(root, 'app', 'Dynamic.js'), 'export const value = 2\n')
    // Each file settles on its own timer, so the ignored change is handled
    // first: the restart that follows is the witness that it was seen.
    await new Promise((settled) => setTimeout(settled, 300))
    writeFileSync(join(root, 'app', 'Static.js'), 'export const value = 2\n')

    expect(await run.exited).toBe(75)
    expect(run.output()).toContain('update app/Static.js')
    expect(run.output()).not.toContain('app/Dynamic.js')
  }, 15_000)

  it('fails the import with throwWhenBoundariesAreNotDynamicallyImported', async () => {
    run = start({ throwWhenBoundariesAreNotDynamicallyImported: true })

    expect(await run.exited).not.toBe(0)
    expect(run.output()).toContain('E_HOT_BOUNDARY_NOT_DYNAMIC')
    expect(run.output()).toContain(
      'The boundary app/Static.js is imported statically by bin/server.js ("../app/Static.js")',
    )
    expect(run.output()).not.toContain('ready')
  }, 15_000)

  it('says at boot what it does not act on', async () => {
    run = start({ root: './bin/server.js' })
    await run.waitFor('ready')

    expect(run.output()).toContain('[ream] hot reload — hotHook.root is not used by ream')
  }, 15_000)
})
