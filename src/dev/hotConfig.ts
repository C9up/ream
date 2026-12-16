/**
 * Reading `hotHook` out of the application's package.json.
 *
 * The boundaries are the APPLICATION's to declare, as they are upstream: they
 * depend on a layout the framework does not own. A boundary is swapped in
 * place only for the modules that import it dynamically; one that a module
 * imports statically is carried up to that importer (see `HotGraph.decide`),
 * which ends in a full restart unless a dynamically imported boundary is
 * found above it — so a glob that also catches a service the entry imports
 * statically costs a restart, never stale code. `ream new` writes the block;
 * `ream doctor` reports its absence.
 *
 * Extracted from the loader entry so the parsing can be tested: that entry
 * registers an ESM loader the moment it is imported, which a test cannot undo.
 */

export interface HotHookConfig {
  /** Globs of the modules swapped in place when they change. */
  boundaries: string[]
  /** Globs of the files whose change always restarts the process. */
  restart: string[]
  /** Globs of the files whose change does nothing at all. */
  ignore: string[]
  /** Fail the import of a boundary that a module imports statically, instead of restarting on its change. */
  throwWhenBoundariesAreNotDynamicallyImported: boolean
  /** What the block holds that the loader does not act on, worded for the terminal. */
  warnings: string[]
}

const LISTS = ['boundaries', 'restart', 'ignore'] as const
const STRICT = 'throwWhenBoundariesAreNotDynamicallyImported'

/**
 * Read `hotHook` out of a parsed package.json, with no assumptions.
 *
 * Nothing is dropped in silence: an entry the loader cannot use comes back as
 * a warning the loader prints at boot. That includes `root`, which hot-hook
 * reads as the entry file at the top of its dependency tree. NAMED DEVIATION —
 * this loader has no such tree to anchor: it sees every import as it resolves,
 * a module nobody imports is a root by definition, and globs are relative to
 * the directory of package.json. Taking `root` and doing nothing with it is
 * what this used to do.
 */
export function readHotHookConfig(pkg: unknown): HotHookConfig {
  const config: HotHookConfig = {
    boundaries: [],
    restart: [],
    ignore: [],
    throwWhenBoundariesAreNotDynamicallyImported: false,
    warnings: [],
  }
  if (typeof pkg !== 'object' || pkg === null) return config
  const raw: unknown = Reflect.get(pkg, 'hotHook')
  if (raw === undefined) return config
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    config.warnings.push('hotHook in package.json must be an object; it is ignored.')
    return config
  }

  for (const key of LISTS) {
    const value: unknown = Reflect.get(raw, key)
    if (value === undefined) continue
    const entries = Array.isArray(value)
      ? value.filter((entry): entry is string => typeof entry === 'string')
      : []
    if (!Array.isArray(value) || entries.length !== value.length) {
      config.warnings.push(
        `hotHook.${key} must be an array of strings; what is not a string is ignored.`,
      )
    }
    config[key] = entries
  }

  const strict: unknown = Reflect.get(raw, STRICT)
  if (typeof strict === 'boolean') config.throwWhenBoundariesAreNotDynamicallyImported = strict
  else if (strict !== undefined)
    config.warnings.push(`hotHook.${STRICT} must be true or false; it is ignored.`)

  for (const key of Object.keys(raw)) {
    if (key === 'root') {
      config.warnings.push(
        'hotHook.root is not used by ream: the entry is found from the import graph and globs are relative to package.json. Remove it.',
      )
    } else if (key !== STRICT && !LISTS.some((list) => list === key)) {
      config.warnings.push(`hotHook.${key} is not an option ream knows; it is ignored.`)
    }
  }
  return config
}
