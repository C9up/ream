import { describe, expect, it } from 'vitest'
import { readHotHookConfig } from '../../src/dev/hotConfig.js'

/**
 * Reading what the application declared.
 *
 * The boundaries belong to the APPLICATION, as upstream: they depend on a
 * layout the framework does not own. `ream new` writes the block and
 * `ream doctor` reports its absence; this reads it without inventing anything,
 * and without dropping anything in silence: what the loader cannot act on
 * comes back as a warning it prints at boot.
 */
describe('hot-hook config', () => {
  it('reads every option the loader acts on', () => {
    const config = readHotHookConfig({
      hotHook: {
        boundaries: ['./app/controllers/**/*.ts'],
        restart: ['./config/*.ts'],
        ignore: ['./app/generated/**'],
        throwWhenBoundariesAreNotDynamicallyImported: true,
      },
    })
    expect(config).toEqual({
      boundaries: ['./app/controllers/**/*.ts'],
      restart: ['./config/*.ts'],
      ignore: ['./app/generated/**'],
      throwWhenBoundariesAreNotDynamicallyImported: true,
      warnings: [],
    })
  })

  it('keeps the usable entries and says what it left out', () => {
    const config = readHotHookConfig({
      hotHook: {
        boundaries: ['./a.ts', 42],
        ignore: 'not-an-array',
        throwWhenBoundariesAreNotDynamicallyImported: 'yes',
      },
    })
    expect(config.boundaries).toEqual(['./a.ts'])
    expect(config.ignore).toEqual([])
    expect(config.throwWhenBoundariesAreNotDynamicallyImported).toBe(false)
    expect(config.warnings).toEqual([
      'hotHook.boundaries must be an array of strings; what is not a string is ignored.',
      'hotHook.ignore must be an array of strings; what is not a string is ignored.',
      'hotHook.throwWhenBoundariesAreNotDynamicallyImported must be true or false; it is ignored.',
    ])
  })

  it('reports root, which this loader has no use for, and keys it does not know', () => {
    const config = readHotHookConfig({ hotHook: { root: './bin/server.ts', boundary: ['./a.ts'] } })
    expect(config.warnings).toEqual([
      'hotHook.root is not used by ream: the entry is found from the import graph and globs are relative to package.json. Remove it.',
      'hotHook.boundary is not an option ream knows; it is ignored.',
    ])
  })

  it('answers the defaults for a package.json without the key', () => {
    const defaults = {
      boundaries: [],
      restart: [],
      ignore: [],
      throwWhenBoundariesAreNotDynamicallyImported: false,
      warnings: [],
    }
    expect(readHotHookConfig({})).toEqual(defaults)
    expect(readHotHookConfig(null)).toEqual(defaults)
  })

  it('reports a hotHook that is not an object', () => {
    expect(readHotHookConfig({ hotHook: ['./a.ts'] }).warnings).toEqual([
      'hotHook in package.json must be an object; it is ignored.',
    ])
  })
})
