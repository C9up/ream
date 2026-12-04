/**
 * Per-subscriber deduplication of deliveries.
 *
 * The key is the subscriber's name and the event's id. A delivery claims the
 * key before running the subscriber, commits it after a success and releases
 * it after a failure, so a redelivered event serves only the subscribers that
 * have not succeeded yet, and two instances never run one subscriber for one
 * event at the same time.
 *
 * A subscriber that writes to the guard's database can have the mark written
 * in its own transaction instead (`delivery.markDone(tx)`, with a
 * {@link TransactionalDeliveryGuard}): then nothing separates its commit from
 * the mark's.
 */

import { E_EVENTS_DELIVERY_NO_TRANSACTION } from '../../errors/codes.js'
import { MemoryOutboxTransaction } from './MemoryOutboxStore.js'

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

/**
 * - `marked`: the mark is written in the transaction; the key is done once it
 *   commits, and stays as it was if it rolls back.
 * - `done`: another delivery's mark is already committed; nothing was written.
 */
export type MarkResult = 'marked' | 'done'

/**
 * A guard that can also write its done mark inside a transaction of its own
 * database: the transaction a subscriber writes its changes in
 * (`delivery.markDone(tx)`). The mark then commits or rolls back with those
 * changes, so a crash leaves both or neither. `Tx` is the database's
 * transaction type, as in `OutboxStore`.
 */
export interface TransactionalDeliveryGuard<Tx = unknown> extends DeliveryGuard {
  /** Whether a value is an open transaction of the guard's database. */
  isTransaction(value: unknown): value is Tx
  /**
   * Mark the key done inside `tx`, unless it is already done. The check and
   * the write are one step that a concurrent mark of the same key waits for
   * (a row lock): when two deliveries race after a lease ran out, the second
   * one gets `done` once the first has committed.
   */
  commitIn(tx: Tx, subscriber: string, eventId: string): Promise<MarkResult>
  /** Whether the key's done mark is committed. A mark in an open transaction is not. */
  isDone(subscriber: string, eventId: string): Promise<boolean>
}

/** Whether `guard` can write its mark in a transaction. */
export function isTransactionalGuard(guard: DeliveryGuard): guard is TransactionalDeliveryGuard {
  return (
    'isTransaction' in guard &&
    typeof guard.isTransaction === 'function' &&
    'commitIn' in guard &&
    typeof guard.commitIn === 'function' &&
    'isDone' in guard &&
    typeof guard.isDone === 'function'
  )
}

type Entry = { state: 'leased'; until: number } | { state: 'done'; at: number }

/**
 * The guard for tests and single-process apps. Its memory is the process's:
 * with several instances, or for events kept across restarts, use the guard
 * of a durable store (atlas).
 *
 * Its transactions are those of `MemoryOutboxStore`. A mark written in one
 * holds the key the way a row lock would: every other operation on the key
 * waits until that transaction has committed or rolled back.
 */
export class MemoryDeliveryGuard implements TransactionalDeliveryGuard<MemoryOutboxTransaction> {
  readonly #entries = new Map<string, Entry>()
  /** Keys marked in a transaction still open: the transaction holding each. */
  readonly #locks = new Map<string, MemoryOutboxTransaction>()
  readonly #now: () => number

  constructor(options: { now?: () => number } = {}) {
    this.#now = options.now ?? Date.now
  }

  async claim(subscriber: string, eventId: string, leaseMs: number): Promise<ClaimResult> {
    const key = keyOf(subscriber, eventId)
    await this.#unlocked(key)
    const entry = this.#entries.get(key)
    const now = this.#now()
    if (entry?.state === 'done') return 'done'
    if (entry?.state === 'leased' && entry.until > now) return 'busy'
    this.#entries.set(key, { state: 'leased', until: now + leaseMs })
    return 'claimed'
  }

  async commit(subscriber: string, eventId: string): Promise<void> {
    const key = keyOf(subscriber, eventId)
    await this.#unlocked(key)
    this.#entries.set(key, { state: 'done', at: this.#now() })
  }

  async release(subscriber: string, eventId: string): Promise<void> {
    const key = keyOf(subscriber, eventId)
    await this.#unlocked(key)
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

  isTransaction(value: unknown): value is MemoryOutboxTransaction {
    return value instanceof MemoryOutboxTransaction && value.open
  }

  async commitIn(
    tx: MemoryOutboxTransaction,
    subscriber: string,
    eventId: string,
  ): Promise<MarkResult> {
    const key = keyOf(subscriber, eventId)
    // Already marked by this very transaction: its own write is visible to it.
    if (this.#locks.get(key) === tx) return 'done'
    await this.#unlocked(key)
    // Checked after the wait too: a transaction settled meanwhile would never
    // release the key.
    if (!this.isTransaction(tx)) {
      throw new E_EVENTS_DELIVERY_NO_TRANSACTION([
        'MemoryDeliveryGuard.commitIn needs an open MemoryOutboxStore transaction',
      ])
    }
    if (this.#entries.get(key)?.state === 'done') return 'done'
    this.#locks.set(key, tx)
    tx.onSettle((committed) => {
      if (this.#locks.get(key) === tx) this.#locks.delete(key)
      if (committed) this.#entries.set(key, { state: 'done', at: this.#now() })
    })
    return 'marked'
  }

  async isDone(subscriber: string, eventId: string): Promise<boolean> {
    return this.#entries.get(keyOf(subscriber, eventId))?.state === 'done'
  }

  /** Wait until no open transaction holds a mark on the key. */
  async #unlocked(key: string): Promise<void> {
    for (let holder = this.#locks.get(key); holder !== undefined; holder = this.#locks.get(key)) {
      await holder.settled
    }
  }
}

/** A separator neither a subscriber name nor an event id can contain. */
function keyOf(subscriber: string, eventId: string): string {
  return `${subscriber}\u0000${eventId}`
}
