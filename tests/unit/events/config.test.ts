/**
 * Unit suite for defineConfig and checkEventsConfig — the consumer-facing
 * entry points of `config/events.ts`.
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { Container } from '../../../src/container/Container.js'
import { checkEventsConfig, defineConfig, type EventsConfig } from '../../../src/events/config.js'
import { MemoryDeliveryGuard } from '../../../src/events/durable/DeliveryGuard.js'
import { MemoryOutboxStore } from '../../../src/events/durable/MemoryOutboxStore.js'
import { Outbox } from '../../../src/events/durable/Outbox.js'
import { Emitter } from '../../../src/events/Emitter.js'
import EventsProvider from '../../../src/events/EventsProvider.js'

describe('events > defineConfig', () => {
  it('returns the config object unchanged (identity helper)', () => {
    const cfg: EventsConfig = { store: 'memory' }
    expect(defineConfig(cfg)).toBe(cfg)
  })
})

describe('events > configure hook', () => {
  it('ships none: `ream configure` takes a package name, so only a root ./configure is reachable', () => {
    const manifest: unknown = JSON.parse(
      readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'),
    )
    const exportsField =
      typeof manifest === 'object' && manifest !== null
        ? Reflect.get(manifest, 'exports')
        : undefined
    const subpaths =
      typeof exportsField === 'object' && exportsField !== null ? Object.keys(exportsField) : []
    expect(subpaths).toContain('./events/provider')
    expect(
      subpaths.filter((subpath) => subpath.endsWith('/configure') && subpath !== './configure'),
    ).toEqual([])
  })
})

describe('events > checkEventsConfig', () => {
  it('accepts no config, an empty one and the in-memory store', () => {
    expect(checkEventsConfig(undefined)).toEqual({ store: 'memory' })
    expect(checkEventsConfig(undefined)).toEqual(checkEventsConfig({}))
    expect(checkEventsConfig({ store: 'memory' })).toEqual({ store: 'memory' })
  })

  it('refuses a store this build does not have, by name', () => {
    expect(() => checkEventsConfig({ store: 'redis' })).toThrow(
      expect.objectContaining({ code: 'E_EVENTS_UNSUPPORTED_STORE' }),
    )
  })

  it('refuses an option nothing honours instead of ignoring it', () => {
    expect(() => checkEventsConfig({ store: 'memory', retries: 10 })).toThrow(
      expect.objectContaining({ code: 'E_EVENTS_UNSUPPORTED_OPTION' }),
    )
  })

  it('fails the provider boot with the same error', () => {
    const provider = new EventsProvider({
      container: {
        singleton() {},
        // register() refuses the option before anything is resolved.
        resolve: <T>(): Promise<T> => Promise.reject(new Error('not resolved in this test')),
      },
      config: { get: (key: string) => (key === 'events' ? { store: 'redis' } : undefined) },
    })
    expect(() => provider.register()).toThrow(
      expect.objectContaining({ code: 'E_EVENTS_UNSUPPORTED_STORE' }),
    )
  })
})

describe('events > outbox config', () => {
  const factories = {
    store: () => new MemoryOutboxStore(),
    guard: () => new MemoryDeliveryGuard(),
  }

  it('fills the defaults and turns durations into milliseconds', () => {
    const resolved = checkEventsConfig({
      outbox: { ...factories, pollInterval: '2s', maxDelay: '10m', grace: 5_000, maxAttempts: 4 },
    })
    expect(resolved.outbox).toMatchObject({
      batchSize: 50,
      pollIntervalMs: 2_000,
      minDelayMs: 1_000,
      maxDelayMs: 600_000,
      maxAttempts: 4,
      graceMs: 5_000,
      leaseMs: 60_000,
      retentionMs: 7 * 24 * 3_600_000,
    })
  })

  it('refuses an unknown outbox key, a missing factory and a bad setting', () => {
    const refused = [
      { ...factories, retries: 3 },
      { store: factories.store },
      { guard: factories.guard },
      { ...factories, batchSize: 0 },
      { ...factories, maxAttempts: 1.5 },
      { ...factories, pollInterval: 'soon' },
      { ...factories, lease: -1 },
      { ...factories, minDelay: '10s', maxDelay: '1s' },
      'memory',
    ]
    for (const outbox of refused) {
      expect(() => checkEventsConfig({ outbox })).toThrow(
        expect.objectContaining({ code: 'E_EVENTS_UNSUPPORTED_OPTION' }),
      )
    }
  })

  it('binds the outbox, starts the relay when ready and stops it at shutdown', async () => {
    const container = new Container()
    const store = new MemoryOutboxStore()
    const provider = new EventsProvider({
      container,
      config: {
        get: (key: string) =>
          key === 'events'
            ? {
                outbox: {
                  store: () => store,
                  guard: () => new MemoryDeliveryGuard(),
                  grace: 1,
                  minDelay: 50,
                  maxDelay: 100,
                  pollInterval: 20,
                },
              }
            : undefined,
      },
    })
    provider.register()
    await provider.boot()
    const outbox = await container.resolve<Outbox>('outbox')
    expect(outbox).toBeInstanceOf(Outbox)
    expect(outbox.store).toBe(store)

    const emitter = await container.resolve<Emitter>(Emitter)
    const seen: string[] = []
    let up = false
    emitter.on('emitter:error', () => {})
    emitter.subscribe('task.completed', 'audit', (_data, delivery) => {
      if (!up) throw new Error('down')
      seen.push(delivery.eventId)
    })
    await store.transaction((tx) => outbox.record(tx, { type: 'task.completed', eventId: 'e1' }))
    await outbox.drain()
    expect(seen).toEqual([])

    up = true
    await provider.ready()
    // The first retry is due after 50 ms; the relay polls every 20 ms.
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(seen).toEqual(['e1'])
    await provider.shutdown()
  })

  it('binds no outbox when the config declares none', async () => {
    const container = new Container()
    const provider = new EventsProvider({ container })
    provider.register()
    await provider.boot()
    await provider.ready()
    await expect(container.resolve('outbox')).rejects.toThrow()
    await provider.shutdown()
  })
})
