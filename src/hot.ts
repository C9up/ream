/**
 * Dev-only entry hook: hot module replacement for the running server.
 *
 * `ream dev` loads this before the application entry:
 *
 *   node --import @swc-node/register/esm-register --import @c9up/ream/hot bin/server.ts
 *
 * It replaces a module that changed instead of the process that was serving it,
 * so the container, the pools and the connections survive a save.
 *
 * NAMED DEVIATION — this is ream's own, where AdonisJS uses `hot-hook`.
 *
 * Upstream ships that package in its starter kit, which means every application
 * installs it, and one created before the convention existed silently loses hot
 * reloading. The parts that once justified a library are now in Node:
 * `module.registerHooks` gives the import graph, `fs.watch` gives the changes.
 * What is left is the decision of what to invalidate, which is this file and
 * its three neighbours — and no entry in anyone's `package.json`.
 *
 * The graph comes from the resolver rather than from reading files: a resolve
 * hook is handed the importer and the imported, which is exactly an edge, and
 * it sees a dynamic import at the moment it happens rather than guessing at it
 * from the source.
 */

import { existsSync, readFileSync, writeSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import { dirname, relative, resolve as resolvePath } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { clearScreen, fullReloadNotice, invalidatedNotice } from './dev/fullReload.js'
import { hotReloadHappened, markHotLoaderActive } from './dev/hmr.js'
import { type HotHookConfig, readHotHookConfig } from './dev/hotConfig.js'
import { globMatcher, globRoot } from './dev/hotGlob.js'
import { HotGraph } from './dev/hotGraph.js'
import { watchProject } from './dev/hotWatcher.js'
import { importsStatically } from './dev/staticImport.js'
import { envFileNames } from './env/loadEnvFiles.js'
import { E_HOT_BOUNDARY_NOT_DYNAMIC } from './errors/codes.js'

/** Exit code meaning "restart me" — see `EXIT_RESTART` in the CLI's dev module. */
const FULL_RELOAD_EXIT_CODE = 75

/** The query parameter that makes the loader fetch a module again. */
const VERSION_PARAM = 'ream_hot'

/**
 * Directories a project keeps its own code in — the CLI watches the same list.
 * The folders of the boundary globs are watched on top of them.
 */
const WATCH_DIRS = ['app', 'bin', 'config', 'start', 'database', 'providers', 'commands']

const packageJsonPath = resolvePath(process.cwd(), 'package.json')
const root = dirname(packageJsonPath)

let config: HotHookConfig = readHotHookConfig(undefined)
try {
  config = readHotHookConfig(JSON.parse(await readFile(packageJsonPath, 'utf8')))
} catch {
  // No package.json, or unreadable: a project with no boundaries declared gets
  // a working server that restarts on change, which is the old behaviour.
}
const { boundaries, restart, ignore, throwWhenBoundariesAreNotDynamicallyImported } = config
// Said at boot, every time: an option that does nothing must not look like
// one that works.
for (const warning of config.warnings) sayNow(`[ream] hot reload — ${warning}`)

// Env files are not modules: nothing imports one, so the graph never sees them
// and an edit to `.env` did nothing at all — the values are read once, at boot.
// They always restart.
const restartFiles = new Set(
  envFileNames()
    .map((name) => resolvePath(root, name))
    .filter((file) => existsSync(file)),
)

/**
 * `metaFiles` entries that asked for a restart.
 *
 * Non-module files the application owns — translations, view templates — live
 * in `reamrc.ts` because the BUILD has to copy them. A change to one is
 * invisible to the import graph, so the only way it can do anything in
 * development is by being named here.
 *
 * `reloadServer: false` is the interesting default, and the one upstream picks
 * for translations: the entry exists so the file ships, and an edit does NOT
 * restart. NAMED DEVIATION — upstream still logs such a change, because its
 * watcher covers the whole project anyway. This one watches a fixed list of
 * directories plus the folders the boundaries and these entries name, on
 * purpose (`resources/` belongs to the asset watcher, and a stylesheet edit
 * must not restart the server), so a `false` entry is simply not watched. The
 * observable behaviour is the same: nothing happens.
 */
async function readReloadPatterns(): Promise<string[]> {
  try {
    const rc: unknown = await import(pathToFileURL(resolvePath(root, 'reamrc.ts')).href)
    const metaFiles = readField(readField(rc, 'default'), 'metaFiles')
    if (!Array.isArray(metaFiles)) return []
    return metaFiles.flatMap((entry: unknown) => {
      const pattern = readField(entry, 'pattern')
      return readField(entry, 'reloadServer') === true && typeof pattern === 'string'
        ? [pattern]
        : []
    })
  } catch {
    // No rc file, or one that does not load. The server itself reports a broken
    // rc far more clearly than the loader could, and a dev server that refuses
    // to start because of a watch list helps nobody.
    return []
  }
}

/** `value`'s `name`, or undefined when `value` is not an object. */
function readField(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null ? Reflect.get(value, name) : undefined
}

const reloadPatterns = await readReloadPatterns()

const relativeToRoot = (file: string): string => relative(root, file).replace(/\\/g, '/')
const matchesBoundary = globMatcher(boundaries)
const matchesIgnore = globMatcher(ignore)
const matchesRestartGlob = globMatcher([...restart, ...reloadPatterns])

const graph = new HotGraph({
  isBoundary: (file) => matchesBoundary(relativeToRoot(file)),
  isRestart: (file) => restartFiles.has(file) || matchesRestartGlob(relativeToRoot(file)),
})

/**
 * Whether an importer imports a boundary statically, by the importer's URL
 * and the specifier.
 *
 * The URL carries the importer's version, so an importer that was re-imported
 * is read again, while the `import()` a route runs on every request reads its
 * importer once. Only boundary edges are asked about: everywhere else the walk
 * goes through every importer anyway.
 */
const staticEdges = new Map<string, boolean>()

function importedStatically(importerUrl: string, importerPath: string, specifier: string): boolean {
  const key = `${importerUrl}\0${specifier}`
  let known = staticEdges.get(key)
  if (known === undefined) {
    try {
      known = importsStatically(readFileSync(importerPath, 'utf8'), specifier)
    } catch {
      // Unreadable: left as dynamic, which is how every edge was read before.
      known = false
    }
    staticEdges.set(key, known)
  }
  return known
}

/**
 * Track every edge the resolver reports, and hand back a versioned URL for a
 * module that has been invalidated.
 *
 * The version travels in the URL because that is the only handle V8 offers: a
 * module is keyed by its URL, so a different one is a different module. The
 * parameter is stripped off the importer before delegating, or a relative
 * specifier would be resolved against a URL that does not name a directory.
 */
registerHooks({
  resolve(specifier, context, nextResolve) {
    let parentURL = context.parentURL
    let parentPath: string | undefined
    if (typeof parentURL === 'string' && parentURL.startsWith('file:')) {
      const url = new URL(parentURL)
      if (url.searchParams.has(VERSION_PARAM)) {
        url.searchParams.delete(VERSION_PARAM)
        parentURL = url.href
      }
      parentPath = fileURLToPath(url)
    }

    const result = nextResolve(specifier, { ...context, parentURL })
    if (!result.url.startsWith('file:')) return result

    const resolved = new URL(result.url)
    resolved.searchParams.delete(VERSION_PARAM)
    const file = fileURLToPath(resolved)
    const statically =
      parentPath !== undefined &&
      typeof context.parentURL === 'string' &&
      matchesBoundary(relativeToRoot(file)) &&
      importedStatically(context.parentURL, parentPath, specifier)
    if (statically && throwWhenBoundariesAreNotDynamicallyImported && parentPath !== undefined) {
      // hot-hook's option, kept: the application asked to be told at the
      // import rather than find out from a restart on the first edit.
      throw new E_HOT_BOUNDARY_NOT_DYNAMIC([
        relativeToRoot(file),
        relativeToRoot(parentPath),
        specifier,
      ])
    }
    graph.link(file, parentPath, statically)

    const version = graph.version(file)
    if (version === 0) return result
    resolved.searchParams.set(VERSION_PARAM, String(version))
    return { ...result, url: resolved.href }
  },
})

// The Ignitor starts its own change watcher in development unless it learns
// this one is in charge.
markHotLoaderActive()

/** Print a line that must survive the exit on the very next statement. */
function sayNow(line: string): void {
  // Synchronously: a piped stdout — what `ream dev` hands this process when it
  // runs an asset watcher alongside — is asynchronous, and the line would be
  // dropped on the way out.
  try {
    writeSync(1, `${line}\n`)
  } catch {
    // The parent can close the pipe first on Ctrl-C. Losing the line is fine.
  }
}

watchProject({
  root,
  directories: [
    ...WATCH_DIRS,
    // The folder of each boundary glob: a boundary outside the directories
    // above (aurora's `./resources/pages/*.js`) is otherwise never seen to
    // change, and neither is anything it imports from a subfolder. Only that
    // folder: a file in it the graph never imported (a stylesheet, a note)
    // is ignored by `decide`.
    ...boundaries.map(globRoot),
    // Whatever a `reloadServer: true` entry named.
    ...reloadPatterns.map(globRoot),
  ].filter((dir) => dir !== ''),
  files: [...restartFiles].map((file) => relative(root, file)),
  // A watcher that quietly stops watching is how this went unnoticed for a
  // release: the first save swapped, the rest did nothing at all.
  onWarning: (message) => sayNow(`[ream] hot reload — ${message}`),
  onChange: (file) => {
    // `hotHook.ignore`, as hot-hook reads it: a file it names is not watched,
    // so its change neither swaps nor restarts anything.
    if (matchesIgnore(relativeToRoot(file))) return
    const decision = graph.decide(file)
    // Silent, as upstream is: a file the running process never imported has
    // nothing to swap and nothing to restart for, and upstream's dev server
    // returns without a word when its own inspection comes back empty.
    if (decision.kind === 'ignore') return
    if (decision.kind === 'reload') {
      // Upstream clears the terminal before this line, so the logs that follow
      // the restart are the only ones on screen. `--no-clear` turns it off,
      // which is the flag `ace serve` gives for the same thing.
      clearScreen()
      sayNow(fullReloadNotice(decision.file, decision.reason, relativeToRoot))
      // Exiting on a known code is how the Rust parent learns it must restart —
      // see `EXIT_RESTART` in the CLI's dev module.
      process.exit(FULL_RELOAD_EXIT_CODE)
    }
    // The router caches a promoted controller per route, and the kernel drops
    // that cache when this counter moves. Without it the swap happens and the
    // process keeps serving the class it promoted: a stable PID and stale
    // output, which is exactly how it was first reported.
    hotReloadHappened()
    sayNow(invalidatedNotice(file, relativeToRoot))
  },
})
