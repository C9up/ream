import { E_EVENTS_UNSUPPORTED_OPTION, E_EVENTS_UNSUPPORTED_STORE } from '../errors/codes.js'
import { parseDurationMs } from '../helpers/duration.js'
import type { DeliveryGuard } from './durable/DeliveryGuard.js'
import type { OutboxStore } from './durable/Outbox.js'

/**
 * `config/events.ts`.
 *
 * Only what the provider actually honours is declared. `store: 'redis'` and
 * `retries` used to be scaffolded and read by nothing: the Rust bus has a store
 * and a retry loop (`Bus::with_store`, `subscribe_with_retry`), but neither is
 * reachable from JavaScript, so an app configured for a durable store kept the
 * in-memory bus without a word. They are refused at boot now (see
 * {@link checkEventsConfig}) until they are wired end to end.
 */
export interface EventsConfig {
  /** Where events live. `'memory'`, the default and the only store this build has. */
  store?: 'memory'
  /**
   * The transactional outbox (`outbox.record(tx, event)`) and its relay.
   * Absent: no outbox, no relay.
   */
  outbox?: EventsOutboxConfig
}

/** A duration: milliseconds, or a string such as `'30s'` or `'5m'`. */
export type Duration = number | string

export interface EventsOutboxConfig {
  /** Builds the store the rows are kept in (the atlas store, or `MemoryOutboxStore`). */
  store: () => OutboxStore | Promise<OutboxStore>
  /**
   * Builds the guard that remembers which subscriber was served. Required:
   * with several instances it must be shared (the atlas guard), and a memory
   * guard picked by default would serve a subscriber twice without a word.
   */
  guard: () => DeliveryGuard | Promise<DeliveryGuard>
  /** Rows taken per relay round. Default 50. */
  batchSize?: number
  /** Pause between relay rounds when there is nothing to do. Default `'1s'`. */
  pollInterval?: Duration
  /** Delay before the first retry; it doubles from there. Default `'1s'`. */
  minDelay?: Duration
  /** Ceiling of the retry delay. Default `'5m'`. */
  maxDelay?: Duration
  /** Failed deliveries before a row becomes a dead letter. Default 10. */
  maxAttempts?: number
  /** Time left to the fast path before the relay may take a fresh row. Default `'30s'`. */
  grace?: Duration
  /** How long a claimed row or subscriber stays reserved. Default `'1m'`. */
  lease?: Duration
  /** How long a served subscriber is remembered. Default `'7d'`. */
  retention?: Duration
}

/** The outbox settings once checked, durations in milliseconds. */
export interface ResolvedOutboxConfig {
  store: () => OutboxStore | Promise<OutboxStore>
  guard: () => DeliveryGuard | Promise<DeliveryGuard>
  batchSize: number
  pollIntervalMs: number
  minDelayMs: number
  maxDelayMs: number
  maxAttempts: number
  graceMs: number
  leaseMs: number
  retentionMs: number
}

export interface ResolvedEventsConfig {
  store: 'memory'
  outbox?: ResolvedOutboxConfig
}

export function defineConfig(config: EventsConfig): EventsConfig {
  return config
}

/**
 * Check `config/events.ts` before the bus is built: a value nothing would
 * honour fails the boot with a named error instead of being ignored.
 *
 * - `E_EVENTS_UNSUPPORTED_STORE` — a `store` other than `'memory'`.
 * - `E_EVENTS_UNSUPPORTED_OPTION` — any other key (`retries` included), or an
 *   `outbox` setting that is unknown or of the wrong kind.
 */
export function checkEventsConfig(config: unknown): ResolvedEventsConfig {
  if (config === undefined || config === null) return { store: 'memory' }
  if (typeof config !== 'object' || Array.isArray(config)) {
    throw Object.assign(
      new E_EVENTS_UNSUPPORTED_OPTION(['config/events.ts must export an object']),
      { help: "export default defineConfig({ store: 'memory' })" },
    )
  }
  for (const key of Object.keys(config)) {
    if (key !== 'store' && key !== 'outbox') {
      throw Object.assign(
        new E_EVENTS_UNSUPPORTED_OPTION([`config/events.ts: '${key}' is not an events option`]),
        {
          help:
            key === 'retries'
              ? 'Delivery retries are not available from JavaScript yet; remove the option.'
              : "The options are store: 'memory' and outbox.",
        },
      )
    }
  }
  const store: unknown = Reflect.get(config, 'store')
  if (store !== undefined && store !== 'memory') {
    throw new E_EVENTS_UNSUPPORTED_STORE([String(store)])
  }
  const outbox: unknown = Reflect.get(config, 'outbox')
  if (outbox === undefined) return { store: 'memory' }
  return { store: 'memory', outbox: checkOutboxConfig(outbox) }
}

const OUTBOX_KEYS = new Set([
  'store',
  'guard',
  'batchSize',
  'pollInterval',
  'minDelay',
  'maxDelay',
  'maxAttempts',
  'grace',
  'lease',
  'retention',
])

function checkOutboxConfig(outbox: unknown): ResolvedOutboxConfig {
  if (outbox === null || typeof outbox !== 'object' || Array.isArray(outbox)) {
    throw outboxError('outbox must be an object')
  }
  for (const key of Object.keys(outbox)) {
    if (!OUTBOX_KEYS.has(key)) throw outboxError(`'outbox.${key}' is not an outbox option`)
  }
  const store: unknown = Reflect.get(outbox, 'store')
  const guard: unknown = Reflect.get(outbox, 'guard')
  if (!isStoreFactory(store))
    throw outboxError('outbox.store must be a function that builds the store')
  if (!isGuardFactory(guard))
    throw outboxError('outbox.guard must be a function that builds the guard')
  const resolved: ResolvedOutboxConfig = {
    store,
    guard,
    batchSize: count(outbox, 'batchSize', 50),
    pollIntervalMs: duration(outbox, 'pollInterval', 1_000),
    minDelayMs: duration(outbox, 'minDelay', 1_000),
    maxDelayMs: duration(outbox, 'maxDelay', 300_000),
    maxAttempts: count(outbox, 'maxAttempts', 10),
    graceMs: duration(outbox, 'grace', 30_000),
    leaseMs: duration(outbox, 'lease', 60_000),
    retentionMs: duration(outbox, 'retention', 7 * 24 * 3_600_000),
  }
  if (resolved.maxDelayMs < resolved.minDelayMs) {
    throw outboxError('outbox.maxDelay is below outbox.minDelay')
  }
  return resolved
}

// A factory's return type cannot be checked before it runs: the provider
// builds the outbox with what it returns, and the Outbox's own use fails loud.
function isStoreFactory(value: unknown): value is () => OutboxStore | Promise<OutboxStore> {
  return typeof value === 'function'
}

function isGuardFactory(value: unknown): value is () => DeliveryGuard | Promise<DeliveryGuard> {
  return typeof value === 'function'
}

function count(outbox: object, key: string, fallback: number): number {
  const value: unknown = Reflect.get(outbox, key)
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw outboxError(`outbox.${key} must be a positive integer`)
  }
  return value
}

function duration(outbox: object, key: string, fallback: number): number {
  const value: unknown = Reflect.get(outbox, key)
  if (value === undefined) return fallback
  const ms =
    typeof value === 'number'
      ? value
      : typeof value === 'string'
        ? parseDurationMs(value)
        : undefined
  if (ms === undefined || !Number.isFinite(ms) || ms <= 0) {
    throw outboxError(
      `outbox.${key} must be a positive duration (milliseconds, or a string such as '30s')`,
    )
  }
  return Math.round(ms)
}

function outboxError(message: string): Error {
  return Object.assign(new E_EVENTS_UNSUPPORTED_OPTION([`config/events.ts: ${message}`]), {
    help: 'See the outbox section of the emitter guide.',
  })
}
