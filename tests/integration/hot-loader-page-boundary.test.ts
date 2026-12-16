/**
 * The hot loader, end to end, on a boundary outside the directories it always
 * watches: aurora's `./resources/pages/*.js`.
 *
 * The loader watched a fixed list of directories (app, bin, config...) and
 * never the folder a boundary glob names, so a page under `resources/pages`
 * and everything it imports never swapped: an edit did nothing at all.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { type HotRun, startHotLoader, stopHotLoader } from '../__helpers__/hotLoader.js'

/**
 * Imports the page on every line it is sent, as aurora does per request, and
 * binds a module of `resources/` outside the pages folder statically.
 */
const SERVER = `import { createInterface } from 'node:readline'
import { value as shared } from '../resources/shared/value.js'
createInterface({ input: process.stdin }).on('line', async () => {
  const page = await import('../resources/pages/home.js')
  console.log(\`page=\${page.render()} shared=\${shared}\`)
})
console.log('ready')
`

const PAGE = `import { label } from './components/Card.js'
export const render = () => \`home:\${label}\`
`

/** Long enough for a change to settle and be handled before the next one. */
const settle = (): Promise<void> => new Promise((settled) => setTimeout(settled, 300))

describe('hot loader > a page boundary under resources/', () => {
  let root = ''
  let run: HotRun | undefined

  const write = (path: string, content: string): void => {
    writeFileSync(join(root, path), content)
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'ream-hot-pages-'))
    mkdirSync(join(root, 'bin'))
    mkdirSync(join(root, 'resources', 'pages', 'components'), { recursive: true })
    mkdirSync(join(root, 'resources', 'shared'))
    write(
      'package.json',
      JSON.stringify({ type: 'module', hotHook: { boundaries: ['./resources/pages/*.js'] } }),
    )
    write('bin/server.js', SERVER)
    write('resources/pages/home.js', PAGE)
    write('resources/pages/home.css', 'body { color: red }\n')
    write('resources/pages/components/Card.js', "export const label = 'one'\n")
    write('resources/shared/value.js', 'export const value = 1\n')
  })

  afterEach(async () => {
    await stopHotLoader(run)
    run = undefined
    rmSync(root, { recursive: true, force: true })
  })

  async function started(): Promise<HotRun> {
    const current = startHotLoader(root)
    await current.waitFor('ready')
    current.read()
    await current.waitFor('page=home:one shared=1')
    return current
  }

  it('swaps the page when a component it imports from a subfolder changes', async () => {
    run = await started()

    write('resources/pages/components/Card.js', "export const label = 'two'\n")
    await run.waitFor('invalidated resources/pages/components/Card.js')
    run.read()
    await run.waitFor('page=home:two')

    expect(run.output()).toContain('page=home:two shared=1')
    expect(run.child.exitCode).toBeNull()
  }, 15_000)

  it('swaps the page itself', async () => {
    run = await started()

    write('resources/pages/home.js', PAGE.replace('home:', 'index:'))
    await run.waitFor('invalidated resources/pages/home.js')
    run.read()
    await run.waitFor('page=index:one')

    expect(run.child.exitCode).toBeNull()
  }, 15_000)

  it('neither swaps nor restarts for a file that is not a module', async () => {
    run = await started()

    write('resources/pages/home.css', 'body { color: blue }\n')
    write('resources/pages/notes.md', '# notes\n')
    await settle()
    // The swap that follows is the witness that the watcher was listening.
    write('resources/pages/components/Card.js', "export const label = 'two'\n")
    await run.waitFor('invalidated resources/pages/components/Card.js')

    expect(run.output()).not.toContain('home.css')
    expect(run.output()).not.toContain('notes.md')
    expect(run.child.exitCode).toBeNull()
  }, 15_000)

  it('watches the folder of the boundary, not the whole of resources/', async () => {
    run = await started()

    // Watched, this module bound statically by the entry would restart the
    // server: `resources/` belongs to the asset watcher.
    write('resources/shared/value.js', 'export const value = 2\n')
    await settle()
    write('resources/pages/components/Card.js', "export const label = 'two'\n")
    await run.waitFor('invalidated resources/pages/components/Card.js')

    expect(run.output()).not.toContain('resources/shared')
    expect(run.child.exitCode).toBeNull()
  }, 15_000)
})
