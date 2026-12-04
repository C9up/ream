/**
 * The transactional outbox: an event is written in the same transaction as the
 * change it describes, so the change and the promise to announce it commit or
 * roll back together. After the commit the event is delivered right away (the
 * fast path); what does not get through waits for the relay.
 *
 * No AdonisJS counterpart: `@adonisjs/events` has no outbox. The transaction
 * handle is opaque here: only the store (atlas, or the memory store for tests)
 * knows what a transaction is.
 */

import { E_EVENTS_INVALID_ARGUMENT, E_EVENTS_OUTBOX_NO_TRANSACTION } from '../../errors/codes.js'
import type { DeliveryReport, Emitter } from '../Emitter.js'
import type { DeliveryGuard } from './DeliveryGuard.js'
import { type EventEnvelope, envelopeOf } from './envelope.js'

/** One event waiting in the outbox. */
export interface OutboxRow {
  readonly envelope: EventEnvelope
  /** Deliveries tried so far that left a subscriber failed. */
  readonly attempts: number
  /** When the row is next due. */
  readonly availableAt: Date
  /** What the last failed delivery reported. */
  readonly lastError?: string
}

/** A row kept after its last attempt: never picked up again on its own. */
export interface DeadLetter extends OutboxRow {
  readonly buriedAt: Date
}

/**
 * Where the outbox keeps its rows. An adapter (atlas for Postgres) implements
 * it on its own tables; `Tx` is its transaction type.
 *
 * Times are given as delays, never as dates: the store adds them to its own
 * clock (the database's `now()`), so instances whose clocks drift apart still
 * agree on when a row is due.
 */
export interface OutboxStore<Tx = unknown> {
  /** Whether a value is an open transaction of this store. */
  isTransaction(value: unknown): value is Tx
  /** Write rows inside the transaction, due `delayMs` from now: they exist only if it commits. */
  enqueue(tx: Tx, rows: readonly { envelope: EventEnvelope; delayMs: number }[]): Promise<void>
  /** Run `callback` once the transaction has committed; never after a rollback. */
  afterCommit(tx: Tx, callback: () => void): void
  /**
   * Take up to `limit` due rows (`availableAt` passed, not buried) and push
   * their `availableAt` `leaseMs` ahead, so another instance does not take
   * them meanwhile and a crashed one gives them back when the lease runs out.
   */
  claim(limit: number, leaseMs: number): Promise<OutboxRow[]>
  /** Every subscriber was served: the row goes. */
  remove(eventId: string): Promise<void>
  /** Try again `delayMs` from now. */
  reschedule(
    eventId: string,
    next: { delayMs: number; attempts: number; lastError?: string },
  ): Promise<void>
  /** Out of attempts: keep the row as a dead letter. */
  bury(eventId: string, last: { attempts: number; lastError: string }): Promise<void>
  /** The dead letters, oldest first. */
  deadLetters(limit: number): Promise<DeadLetter[]>
}

export interface OutboxRetry {
  /** Delay before the first retry; it doubles from there. Default 1 s. */
  readonly minDelayMs?: number
  /** Ceiling of the delay. Default 5 min. */
  readonly maxDelayMs?: number
  /** Failed deliveries before the row becomes a dead letter. Default 10. */
  readonly maxAttempts?: number
}

export interface OutboxOptions<Tx> {
  readonly emitter: Emitter
  readonly store: OutboxStore<Tx>
  /** Deduplicates per subscriber. Required: without it a retry would run a served subscriber again. */
  readonly guard: DeliveryGuard
  /**
   * How long a fresh row is left to the fast path before the relay may take
   * it. Default 30 s.
   */
  readonly graceMs?: number
  /** How long a claimed row or subscriber stays reserved. Default 60 s. */
  readonly leaseMs?: number
  readonly retry?: OutboxRetry
}

/** The payload of `events:dead-letter`. */
export interface DeadLetterEvent {
  readonly type: string
  readonly eventId: string
  readonly attempts: number
  /** The subscribers still failing, with their last error. */
  readonly failed: readonly { subscriber: string; error: string }[]
}

export class Outbox<Tx = unknown> {
  readonly #emitter: Emitter
  readonly #store: OutboxStore<Tx>
  readonly #guard: DeliveryGuard
  readonly #graceMs: number
  readonly #leaseMs: number
  readonly #minDelayMs: number
  readonly #maxDelayMs: number
  readonly #maxAttempts: number
  /** Fast-path deliveries still running, so a shutdown can wait for them. */
  readonly #inFlight = new Set<Promise<void>>()

  constructor(options: OutboxOptions<Tx>) {
    this.#emitter = options.emitter
    this.#store = options.store
    this.#guard = options.guard
    this.#graceMs = positive(options.graceMs, 30_000, 'graceMs')
    this.#leaseMs = positive(options.leaseMs, 60_000, 'leaseMs')
    this.#minDelayMs = positive(options.retry?.minDelayMs, 1_000, 'retry.minDelayMs')
    this.#maxDelayMs = positive(options.retry?.maxDelayMs, 300_000, 'retry.maxDelayMs')
    this.#maxAttempts = positive(options.retry?.maxAttempts, 10, 'retry.maxAttempts')
    if (this.#maxDelayMs < this.#minDelayMs) {
      throw new E_EVENTS_INVALID_ARGUMENT(['Outbox: retry.maxDelayMs is below retry.minDelayMs'])
    }
  }

  get store(): OutboxStore<Tx> {
    return this.#store
  }

  get guard(): DeliveryGuard {
    return this.#guard
  }

  /**
   * Record events inside `tx`. Each one becomes a row of the transaction;
   * once it commits, they are delivered right away, and what fails is retried
   * by the relay. Nothing happens if it rolls back.
   *
   * Refused outside a transaction: an event written on its own could announce
   * a change that never commits, or miss one that does.
   */
  async record(tx: Tx, ...events: object[]): Promise<EventEnvelope[]> {
    if (tx === null || tx === undefined || !this.#store.isTransaction(tx)) {
      throw new E_EVENTS_OUTBOX_NO_TRANSACTION([
        'outbox.record() needs the open transaction the change is written in',
      ])
    }
    if (events.length === 0) return []
    const correlationId = this.#emitter.getCorrelationId()
    const envelopes = events.map((event): EventEnvelope => {
      const envelope = envelopeOf(event, correlationId)
      // Named in the row, so an instance that lacks one of them cannot count
      // the event as served by running only the subscribers it has.
      return { ...envelope, subscribers: this.#emitter.subscribersOf(envelope.type) }
    })
    await this.#store.enqueue(
      tx,
      envelopes.map((envelope) => ({ envelope, delayMs: this.#graceMs })),
    )
    this.#store.afterCommit(tx, () => {
      for (const envelope of envelopes) {
        const delivery = this.#process({ envelope, attempts: 0 }).catch((err: unknown) => {
          // The row is still there: the relay retries it after the grace.
          this.#report(`fast path of '${envelope.type}' (${envelope.eventId})`, err)
        })
        this.#inFlight.add(delivery)
        void delivery.finally(() => this.#inFlight.delete(delivery))
      }
    })
    return envelopes
  }

  /** Deliver up to `limit` due rows. Returns how many were taken. */
  async processDue(limit: number): Promise<number> {
    const rows = await this.#store.claim(limit, this.#leaseMs)
    await Promise.all(
      rows.map((row) =>
        this.#process(row).catch((err: unknown) => {
          // Left as claimed: due again once its lease runs out.
          this.#report(`delivery of '${row.envelope.type}' (${row.envelope.eventId})`, err)
        }),
      ),
    )
    return rows.length
  }

  /** Wait for the fast-path deliveries in progress. */
  async drain(): Promise<void> {
    while (this.#inFlight.size > 0) await Promise.all([...this.#inFlight])
  }

  async #process(row: Pick<OutboxRow, 'envelope' | 'attempts' | 'lastError'>): Promise<void> {
    const { envelope } = row
    const report = await this.#emitter.deliverEnvelope(envelope, {
      guard: this.#guard,
      leaseMs: this.#leaseMs,
      // A wildcard heard the event on its first delivery.
      publish: row.attempts === 0,
    })
    if (report.complete) {
      await this.#store.remove(envelope.eventId)
      return
    }
    if (report.failed.length === 0) {
      // Only leased elsewhere: not an attempt; look again once the lease is over.
      await this.#store.reschedule(envelope.eventId, {
        delayMs: this.#leaseMs,
        attempts: row.attempts,
        ...(row.lastError === undefined ? {} : { lastError: row.lastError }),
      })
      return
    }
    const attempts = row.attempts + 1
    const lastError = describeFailures(report)
    if (attempts >= this.#maxAttempts) {
      await this.#store.bury(envelope.eventId, { attempts, lastError })
      this.#announceDeadLetter(report, attempts)
      return
    }
    await this.#store.reschedule(envelope.eventId, {
      delayMs: this.delayFor(attempts),
      attempts,
      lastError,
    })
  }

  /** The wait before retry number `attempts` (1-based): doubling, bounded. */
  delayFor(attempts: number): number {
    const exponent = Math.min(Math.max(attempts - 1, 0), 30)
    return Math.min(this.#maxDelayMs, this.#minDelayMs * 2 ** exponent)
  }

  #announceDeadLetter(report: DeliveryReport, attempts: number): void {
    const payload: DeadLetterEvent = {
      type: report.type,
      eventId: report.eventId,
      attempts,
      failed: report.failed.map((f) => ({ subscriber: f.subscriber, error: errorText(f.error) })),
    }
    process.stderr.write(
      `[events] Dead letter: '${payload.type}' (${payload.eventId}) after ${attempts} attempts; failing: ${payload.failed.map((f) => f.subscriber).join(', ')}\n`,
    )
    void this.#emitter.emit('events:dead-letter', payload).catch(() => {})
  }

  #report(what: string, err: unknown): void {
    process.stderr.write(`[events] Outbox ${what} failed: ${errorText(err)}\n`)
  }
}

function describeFailures(report: DeliveryReport): string {
  return report.failed.map((f) => `${f.subscriber}: ${errorText(f.error)}`).join('; ')
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function positive(value: number | undefined, fallback: number, label: string): number {
  if (value === undefined) return fallback
  if (!Number.isFinite(value) || value <= 0) {
    throw new E_EVENTS_INVALID_ARGUMENT([`Outbox: ${label} must be a positive number`])
  }
  return value
}
