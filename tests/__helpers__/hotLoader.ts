/**
 * Running `@c9up/ream/hot` in a child process against a scratch project.
 *
 * The loader registers module hooks the moment it is imported, which a test
 * cannot undo, so every end-to-end test of it spawns a Node process.
 */
import { type ChildProcess, spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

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

export interface HotRun {
  child: ChildProcess
  output: () => string
  exited: Promise<number | null>
  /** Resolved once `text` is in the output, or once the process has exited. */
  waitFor: (text: string) => Promise<void>
  /** Ask the server to read its values again: one line on its stdin. */
  read: () => void
}

/** Start `bin/server.js` of `root` under the hot loader. */
export function startHotLoader(root: string): HotRun {
  writeFileSync(join(root, 'source-resolver.mjs'), SOURCE_RESOLVER)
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
  const read = (): void => {
    child.stdin?.write('read\n')
  }
  return { child, output: () => output, exited, waitFor, read }
}

/** Stop a run that is still alive, and wait for it to be gone. */
export async function stopHotLoader(run: HotRun | undefined): Promise<void> {
  if (run === undefined || run.child.exitCode !== null) return
  run.child.kill()
  await run.exited
}
