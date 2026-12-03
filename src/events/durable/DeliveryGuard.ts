/**
 * Per-subscriber deduplication of deliveries.
 *
 * The key is the subscriber's name and the event's id. A delivery claims the
 * key before running the subscriber, commits it after a success and releases
 * it after a failure, so a redelivered event serves only the subscribers that
 * have not succeeded yet, and two instances never run one subscriber for one
 * event at the same time.
 */

/**
 * - `claimed`: run the subscriber now; the key is leased to this delivery.
 * - `done`: the subscriber already succeeded for this event; skip it.
 * - `busy`: another delivery holds an unexpired lease; leave it to that one.
 */
export type ClaimResult = 'claimed' | 'done' | 'busy'

export interface DeliveryGuard {
  /**
   * Lease the key for `leaseMs`. A lease left by a delivery that died is taken
   * over once it has expired. An unreachable guard must throw: the delivery
   * then counts the subscriber as failed and it is retried later, never run
   * blindly.
   */
  claim(subscriber: string, eventId: string, leaseMs: number): Promise<ClaimResult>
  /** The subscriber succeeded: every later claim of the key answers `done`. */
  commit(subscriber: string, eventId: string): Promise<void>
  /** The subscriber failed: drop the lease so the retry can claim the key. */
  release(subscriber: string, eventId: string): Promise<void>
  /**
   * Forget keys committed more than `olderThanMs` ago, by the guard's own
   * clock. Returns how many were dropped.
   */
  prune(olderThanMs: number): Promise<number>
}

type Entry = { state: 'leased'; until: number } | { state: 'done'; at: number }

/**
 * The guard for tests and single-process apps. Its memory is the process's:
 * with several instances, or for events kept across restarts, use the guard
 * of a durable store (atlas).
 */
export class MemoryDeliveryGuard implements DeliveryGuard {
  readonly #entries = new Map<string, Entry>()
  readonly #now: () => number

  constructor(options: { now?: () => number } = {}) {
    this.#now = options.now ?? Date.now
  }

  async claim(subscriber: string, eventId: string, leaseMs: number): Promise<ClaimResult> {
    const key = keyOf(subscriber, eventId)
    const entry = this.#entries.get(key)
    const now = this.#now()
    if (entry?.state === 'done') return 'done'
    if (entry?.state === 'leased' && entry.until > now) return 'busy'
    this.#entries.set(key, { state: 'leased', until: now + leaseMs })
    return 'claimed'
  }

  async commit(subscriber: string, eventId: string): Promise<void> {
    this.#entries.set(keyOf(subscriber, eventId), { state: 'done', at: this.#now() })
  }

  async release(subscriber: string, eventId: string): Promise<void> {
    const key = keyOf(subscriber, eventId)
    if (this.#entries.get(key)?.state === 'leased') this.#entries.delete(key)
  }

  async prune(olderThanMs: number): Promise<number> {
    const cutoff = this.#now() - olderThanMs
    let dropped = 0
    for (const [key, entry] of this.#entries) {
      if (entry.state === 'done' && entry.at < cutoff) {
        this.#entries.delete(key)
        dropped++
      }
    }
    return dropped
  }
}

/** A separator neither a subscriber name nor an event id can contain. */
function keyOf(subscriber: string, eventId: string): string {
  return `${subscriber}\u0000${eventId}`
}
