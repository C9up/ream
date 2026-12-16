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
import { type ChildProcess, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const HOT_ENTRY = resolve(fileURLToPath(new URL('../../src/hot.ts', import.meta.url)))

/**
 * The loader's sources import each other as `./x.js`, which is right once
 * built. Node strips the types of a `.ts` file on its own but does not map the
 * extension, so the child is given this to find the source next to it.
 */
const SOURCE_RESOLVER = `import { registerHooks } from 'node:module'
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context)
    } catch (error) {
      if (!specifier.endsWith('.js') || !context.parentURL?.endsWith('.ts')) throw error
      return nextResolve(specifier.replace(/\\.js$/, '.ts'), context)
    }
  },
})
`

/** Reads both values on every line it is sent: one bound statically, one imported per read. */
const SERVER = `import { createInterface } from 'node:readline'
import { value as staticValue } from '../app/Static.js'
createInterface({ input: process.stdin }).on('line', async () => {
  const dynamic = await import('../app/Dynamic.js')
  console.log(\`static=\${staticValue} dynamic=\${dynamic.value}\`)
})
console.log('ready')
`

interface Run {
  child: ChildProcess
  output: () => string
  exited: Promise<number | null>
  waitFor: (text: string) => Promise<void>
}

describe('hot loader > a boundary imported statically', () => {
  let root = ''
  let run: Run | undefined

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'ream-hot-static-'))
    mkdirSync(join(root, 'app'))
    mkdirSync(join(root, 'bin'))
    writeFileSync(join(root, 'source-resolver.mjs'), SOURCE_RESOLVER)
    writeFileSync(join(root, 'app', 'Static.js'), 'export const value = 1\n')
    writeFileSync(join(root, 'app', 'Dynamic.js'), 'export const value = 1\n')
    writeFileSync(join(root, 'bin', 'server.js'), SERVER)
  })

  afterEach(async () => {
    if (run !== undefined && run.child.exitCode === null) {
      run.child.kill()
      await run.exited
    }
    run = undefined
    rmSync(root, { recursive: true, force: true })
  })

  function start(hotHook: Record<string, unknown> = {}): Run {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ type: 'module', hotHook: { boundaries: ['./app/*.js'], ...hotHook } }),
    )
    const child = spawn(
      process.execPath,
      ['--import', './source-resolver.mjs', '--import', HOT_ENTRY, 'bin/server.js'],
      { cwd: root, env: { ...process.env, NO_COLOR: '1' }, stdio: ['pipe', 'pipe', 'pipe'] },
    )
    let output = ''
    const waiters: Array<{ text: string; done: () => void }> = []
    const exited = new Promise<number | null>((resolveExit) => {
      child.on('exit', (code) => {
        for (const waiter of waiters) waiter.done()
        resolveExit(code)
      })
    })
    const collect = (chunk: Buffer): void => {
      output += chunk.toString()
      for (const waiter of waiters) if (output.includes(waiter.text)) waiter.done()
    }
    child.stdout?.on('data', collect)
    child.stderr?.on('data', collect)
    // Resolved by the text, or by the exit: either way the test asserts next.
    const waitFor = (text: string): Promise<void> =>
      new Promise((done) => {
        if (output.includes(text) || child.exitCode !== null) done()
        else waiters.push({ text, done })
      })
    return { child, output: () => output, exited, waitFor }
  }

  const read = (current: Run): void => {
    current.child.stdin?.write('read\n')
  }

  it('restarts instead of swapping it', async () => {
    run = start()
    await run.waitFor('ready')
    read(run)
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
    read(run)
    await run.waitFor('static=1 dynamic=1')

    writeFileSync(join(root, 'app', 'Dynamic.js'), 'export const value = 2\n')
    await run.waitFor('invalidated app/Dynamic.js')
    read(run)
    await run.waitFor('dynamic=2')

    expect(run.output()).toContain('static=1 dynamic=2')
    expect(run.child.exitCode).toBeNull()
  }, 15_000)

  it('does nothing for a file hotHook.ignore names', async () => {
    run = start({ ignore: ['./app/Dynamic.js'] })
    await run.waitFor('ready')
    read(run)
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
