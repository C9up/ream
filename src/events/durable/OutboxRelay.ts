/**
 * The relay: the outbox's background loop. Each round takes a batch of due
 * rows (left by a crash between the commit and the fast path, or by a
 * subscriber that failed) and delivers them again; it also prunes old
 * delivery traces from the guard.
 *
 * Several instances can run one each: the store's claim leases a row to one of
 * them, and the guard keeps a subscriber from being served twice.
 */

import { E_EVENTS_INVALID_ARGUMENT } from '../../errors/codes.js'
import type { Outbox } from './Outbox.js'

export interface OutboxRelayOptions {
  /** Rows taken per round. Default 50. */
  readonly batchSize?: number
  /** Pause between rounds when the last one found nothing to do. Default 1 s. */
  readonly pollIntervalMs?: number
  /** How long a served subscriber is remembered by the guard. Default 7 days. */
  readonly retentionMs?: number
  /** Pause between two prunes of the guard. Default 1 h. */
  readonly pruneIntervalMs?: number
  readonly now?: () => number
}

export class OutboxRelay {
  readonly #outbox: Outbox
  readonly #batchSize: number
  readonly #pollIntervalMs: number
  readonly #retentionMs: number
  readonly #pruneIntervalMs: number
  readonly #now: () => number
  #timer: NodeJS.Timeout | undefined
  #round: Promise<void> | undefined
  #running = false
  #lastPrune = 0

  constructor(outbox: Outbox, options: OutboxRelayOptions = {}) {
    this.#outbox = outbox
    this.#batchSize = positiveInteger(options.batchSize, 50, 'batchSize')
    this.#pollIntervalMs = positiveInteger(options.pollIntervalMs, 1_000, 'pollIntervalMs')
    this.#retentionMs = positiveInteger(options.retentionMs, 7 * 24 * 3_600_000, 'retentionMs')
    this.#pruneIntervalMs = positiveInteger(options.pruneIntervalMs, 3_600_000, 'pruneIntervalMs')
    this.#now = options.now ?? Date.now
  }

  get running(): boolean {
    return this.#running
  }

  /** Start the loop. Its timer does not keep the process alive. */
  start(): void {
    if (this.#running) return
    this.#running = true
    this.#lastPrune = this.#now()
    this.#schedule(0)
  }

  /** Stop the loop, after the round in progress and the fast-path deliveries. */
  async stop(): Promise<void> {
    this.#running = false
    if (this.#timer !== undefined) clearTimeout(this.#timer)
    this.#timer = undefined
    await this.#round
    await this.#outbox.drain()
  }

  /**
   * One round: deliver a batch of due rows, prune the guard when it is time.
   * Returns how many rows were taken.
   */
  async runOnce(): Promise<number> {
    const taken = await this.#outbox.processDue(this.#batchSize)
    const now = this.#now()
    if (now - this.#lastPrune >= this.#pruneIntervalMs) {
      this.#lastPrune = now
      await this.#outbox.guard.prune(this.#retentionMs)
    }
    return taken
  }

  #schedule(delayMs: number): void {
    if (!this.#running) return
    this.#timer = setTimeout(() => {
      this.#timer = undefined
      const round = this.runOnce().then(
        // A full batch probably left more behind: go again at once.
        (taken) => (taken >= this.#batchSize ? 0 : this.#pollIntervalMs),
        (err: unknown) => {
          process.stderr.write(
            `[events] Outbox relay round failed: ${err instanceof Error ? err.message : String(err)}\n`,
          )
          return this.#pollIntervalMs
        },
      )
      this.#round = round.then(
        (next) => this.#schedule(next),
        () => this.#schedule(this.#pollIntervalMs),
      )
    }, delayMs)
    this.#timer.unref()
  }
}

function positiveInteger(value: number | undefined, fallback: number, label: string): number {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value <= 0) {
    throw new E_EVENTS_INVALID_ARGUMENT([`OutboxRelay: ${label} must be a positive integer`])
  }
  return value
}
