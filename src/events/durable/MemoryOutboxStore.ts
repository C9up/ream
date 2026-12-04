/**
 * The outbox store for tests and single-process apps, with a transaction of
 * its own: rows staged in it land in the store when it commits, and vanish
 * when it rolls back. It keeps nothing across a restart; use the atlas store
 * for that.
 */

import type { EventEnvelope } from './envelope.js'
import type { DeadLetter, OutboxRow, OutboxStore } from './Outbox.js'

export class MemoryOutboxTransaction {
  #state: 'open' | 'committed' | 'rolledBack' = 'open'
  readonly staged: { envelope: EventEnvelope; delayMs: number }[] = []
  readonly afterCommit: (() => void)[] = []
  readonly #onSettle: ((committed: boolean) => void)[] = []
  readonly #settled: Promise<void>
  #resolveSettled: () => void = () => {}

  constructor() {
    this.#settled = new Promise((resolve) => {
      this.#resolveSettled = resolve
    })
  }

  get open(): boolean {
    return this.#state === 'open'
  }

  /** @internal Resolves once the transaction has committed or rolled back. */
  get settled(): Promise<void> {
    return this.#settled
  }

  /**
   * @internal Run `callback` as the transaction settles, before its
   * after-commit callbacks: what it writes is part of the commit.
   */
  onSettle(callback: (committed: boolean) => void): void {
    this.#onSettle.push(callback)
  }

  /** @internal */
  settle(state: 'committed' | 'rolledBack'): void {
    this.#state = state
    for (const callback of this.#onSettle) callback(state === 'committed')
    this.#resolveSettled()
  }
}

type Stored = { -readonly [K in keyof OutboxRow]: OutboxRow[K] } & { buriedAt?: Date }

export class MemoryOutboxStore implements OutboxStore<MemoryOutboxTransaction> {
  readonly #rows = new Map<string, Stored>()
  readonly #now: () => number

  constructor(options: { now?: () => number } = {}) {
    this.#now = options.now ?? Date.now
  }

  /**
   * Run `work` in a transaction: commit if it resolves, roll back if it
   * throws (and rethrow).
   */
  async transaction<T>(work: (tx: MemoryOutboxTransaction) => Promise<T>): Promise<T> {
    const tx = new MemoryOutboxTransaction()
    let result: T
    try {
      result = await work(tx)
    } catch (err) {
      tx.settle('rolledBack')
      throw err
    }
    const now = this.#now()
    for (const { envelope, delayMs } of tx.staged) {
      this.#rows.set(envelope.eventId, {
        envelope,
        attempts: 0,
        availableAt: new Date(now + delayMs),
      })
    }
    tx.settle('committed')
    for (const callback of tx.afterCommit) callback()
    return result
  }

  isTransaction(value: unknown): value is MemoryOutboxTransaction {
    return value instanceof MemoryOutboxTransaction && value.open
  }

  async enqueue(
    tx: MemoryOutboxTransaction,
    rows: readonly { envelope: EventEnvelope; delayMs: number }[],
  ): Promise<void> {
    tx.staged.push(...rows)
  }

  afterCommit(tx: MemoryOutboxTransaction, callback: () => void): void {
    tx.afterCommit.push(callback)
  }

  async claim(limit: number, leaseMs: number): Promise<OutboxRow[]> {
    const now = this.#now()
    const due = [...this.#rows.values()]
      .filter((row) => row.buriedAt === undefined && row.availableAt.getTime() <= now)
      .sort((a, b) => a.availableAt.getTime() - b.availableAt.getTime())
      .slice(0, limit)
    const claimed: OutboxRow[] = []
    for (const row of due) {
      claimed.push({ ...row })
      row.availableAt = new Date(now + leaseMs)
    }
    return claimed
  }

  async remove(eventId: string): Promise<void> {
    this.#rows.delete(eventId)
  }

  async reschedule(
    eventId: string,
    next: { delayMs: number; attempts: number; lastError?: string },
  ): Promise<void> {
    const row = this.#rows.get(eventId)
    if (row === undefined || row.buriedAt !== undefined) return
    row.availableAt = new Date(this.#now() + next.delayMs)
    row.attempts = next.attempts
    if (next.lastError !== undefined) row.lastError = next.lastError
  }

  async bury(eventId: string, last: { attempts: number; lastError: string }): Promise<void> {
    const row = this.#rows.get(eventId)
    if (row === undefined) return
    row.attempts = last.attempts
    row.lastError = last.lastError
    row.buriedAt = new Date(this.#now())
  }

  async deadLetters(limit: number): Promise<DeadLetter[]> {
    const letters: DeadLetter[] = []
    for (const row of this.#rows.values()) {
      if (row.buriedAt !== undefined) letters.push({ ...row, buriedAt: row.buriedAt })
    }
    return letters.sort((a, b) => a.buriedAt.getTime() - b.buriedAt.getTime()).slice(0, limit)
  }

  /** Every row still waiting (dead letters excluded): for tests. */
  pending(): OutboxRow[] {
    return [...this.#rows.values()]
      .filter((row) => row.buriedAt === undefined)
      .map((row) => ({ ...row }))
  }
}
