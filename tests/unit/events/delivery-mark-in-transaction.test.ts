/**
 * `delivery.markDone(tx)`: the guard's done mark written in the subscriber's
 * own transaction, so the subscriber's writes and the mark commit together or
 * not at all (bug 146).
 *
 * The "table" a subscriber writes to is an array filled by the memory store's
 * after-commit callbacks: a row exists only if the transaction committed.
 */

import { describe, expect, it } from 'vitest'
import {
  type DeliveryGuard,
  MemoryDeliveryGuard,
} from '../../../src/events/durable/DeliveryGuard.js'
import {
  MemoryOutboxStore,
  type MemoryOutboxTransaction,
} from '../../../src/events/durable/MemoryOutboxStore.js'
import { type DeadLetterEvent, Outbox } from '../../../src/events/durable/Outbox.js'
import { OutboxRelay } from '../../../src/events/durable/OutboxRelay.js'
import { Emitter } from '../../../src/events/Emitter.js'
import { FakeBus } from '../../../src/events/testing/FakeBus.js'

const event = { type: 'task.completed', eventId: 'evt-1' }
const settle = () => new Promise((resolve) => setTimeout(resolve, 10))

function gate(): { open: () => void; opened: Promise<void> } {
  let open: () => void = () => {}
  const opened = new Promise<void>((resolve) => {
    open = resolve
  })
  return { open, opened }
}

function setup() {
  let now = 1_000_000
  const clock = () => now
  const emitter = new Emitter(new FakeBus())
  const errors: unknown[] = []
  emitter.on('emitter:error', (payload) => {
    errors.push(payload)
  })
  const store = new MemoryOutboxStore({ now: clock })
  const guard = new MemoryDeliveryGuard({ now: clock })
  const rows: string[] = []
  return {
    emitter,
    errors,
    store,
    guard,
    rows,
    /** Write a row with the transaction: it lands only if it commits. */
    insert(tx: MemoryOutboxTransaction, row: string) {
      store.afterCommit(tx, () => rows.push(row))
    },
    advance(ms: number) {
      now += ms
    },
    now: clock,
  }
}

describe('delivery.markDone(tx): the mark commits with the subscriber', () => {
  it('does not run the subscriber again after a failure between its commit and the delivery end', async () => {
    const { emitter, store, guard, rows, insert } = setup()
    let crash = true
    // Fails after the subscriber returned: the window where a process that
    // dies used to leave the subscriber's writes without the guard's mark.
    emitter.aroundDelivery(async (_delivery, next) => {
      const result = await next()
      if (crash) {
        crash = false
        throw new Error('process died')
      }
      return result
    })
    emitter.subscribe('task.completed', 'scoring', async (_data, delivery) => {
      await store.transaction(async (tx) => {
        insert(tx, 'score')
        await delivery.markDone(tx)
      })
    })

    const first = await emitter.deliver(event, { guard })
    expect(first.failed.map((f) => f.subscriber)).toEqual(['scoring'])

    const retry = await emitter.deliver(event, { guard })
    expect(retry.skipped).toEqual(['scoring'])
    expect(retry.complete).toBe(true)
    expect(rows).toEqual(['score'])
  })

  it('counts the subscriber as served once its transaction committed, without a second mark', async () => {
    const { emitter, store, rows, insert } = setup()
    let separateCommits = 0
    class CountingGuard extends MemoryDeliveryGuard {
      override async commit(subscriber: string, eventId: string): Promise<void> {
        separateCommits++
        return super.commit(subscriber, eventId)
      }
    }
    const guard = new CountingGuard()
    emitter.subscribe('task.completed', 'scoring', async (_data, delivery) => {
      // The subscriber commits the transaction itself before it returns.
      await store.transaction(async (tx) => {
        insert(tx, 'score')
        await delivery.markDone(tx)
      })
    })

    const report = await emitter.deliver(event, { guard })

    expect(report.succeeded).toEqual(['scoring'])
    expect(separateCommits).toBe(0)
    expect(await guard.isDone('scoring', 'evt-1')).toBe(true)
    expect(await guard.claim('scoring', 'evt-1', 60_000)).toBe('done')
    expect(rows).toEqual(['score'])
  })

  it('does not count a mark whose transaction rolled back, even if the subscriber returns', async () => {
    const { emitter, store, guard, rows, insert } = setup()
    let fail = true
    emitter.subscribe('task.completed', 'scoring', async (_data, delivery) => {
      await store
        .transaction(async (tx) => {
          insert(tx, 'score')
          await delivery.markDone(tx)
          if (fail) throw new Error('constraint violated')
        })
        // Swallowed: the subscriber returns as if all went well.
        .catch(() => {})
    })

    const first = await emitter.deliver(event, { guard })
    expect(first.succeeded).toEqual([])
    expect(first.failed[0]).toMatchObject({
      subscriber: 'scoring',
      error: expect.objectContaining({ code: 'E_EVENTS_DELIVERY_NOT_MARKED' }),
    })
    expect(await guard.isDone('scoring', 'evt-1')).toBe(false)
    expect(rows).toEqual([])

    fail = false
    const retry = await emitter.deliver(event, { guard })
    expect(retry.succeeded).toEqual(['scoring'])
    expect(rows).toEqual(['score'])
  })

  it('runs again a subscriber that threw inside its transaction', async () => {
    const { emitter, store, guard, rows, insert } = setup()
    let runs = 0
    emitter.subscribe('task.completed', 'scoring', async (_data, delivery) => {
      runs++
      await store.transaction(async (tx) => {
        insert(tx, `score ${runs}`)
        await delivery.markDone(tx)
        if (runs === 1) throw new Error('down')
      })
    })

    const first = await emitter.deliver(event, { guard })
    expect(first.failed.map((f) => f.subscriber)).toEqual(['scoring'])
    // Released: the retry can claim the key at once.
    expect(await guard.isDone('scoring', 'evt-1')).toBe(false)

    const retry = await emitter.deliver(event, { guard })
    expect(retry.succeeded).toEqual(['scoring'])
    expect(rows).toEqual(['score 2'])
  })

  it('reports a subscriber that threw after its transaction committed, and does not run it again', async () => {
    const { emitter, store, guard, rows, insert, errors } = setup()
    let runs = 0
    emitter.subscribe('task.completed', 'scoring', async (_data, delivery) => {
      runs++
      await store.transaction(async (tx) => {
        insert(tx, 'score')
        await delivery.markDone(tx)
      })
      throw new Error('after the commit')
    })

    const first = await emitter.deliver(event, { guard })
    expect(first.failed.map((f) => f.subscriber)).toEqual(['scoring'])
    expect(errors).toHaveLength(1)
    // The release after the failure leaves a committed mark alone.
    expect(await guard.isDone('scoring', 'evt-1')).toBe(true)

    const retry = await emitter.deliver(event, { guard })
    expect(retry.skipped).toEqual(['scoring'])
    expect(runs).toBe(1)
    expect(rows).toEqual(['score'])
  })

  it('does not count a mark left in a transaction still open when the subscriber returns', async () => {
    const { emitter, store, guard, rows, insert } = setup()
    const later = gate()
    let leftOpen: Promise<void> = Promise.resolve()
    emitter.subscribe('task.completed', 'scoring', async (_data, delivery) => {
      const marked = gate()
      leftOpen = store.transaction(async (tx) => {
        insert(tx, 'score')
        await delivery.markDone(tx)
        marked.open()
        await later.opened
      })
      await marked.opened
    })

    const delivering = emitter.deliver(event, { guard })
    await settle()
    later.open()
    const report = await delivering
    await leftOpen

    expect(report.failed[0]?.error).toMatchObject({ code: 'E_EVENTS_DELIVERY_NOT_MARKED' })
    // It committed afterwards, with its row: the retry sees the mark.
    expect(rows).toEqual(['score'])
    const retry = await emitter.deliver(event, { guard })
    expect(retry.skipped).toEqual(['scoring'])
  })
})

describe('delivery.markDone(tx) when a lease runs out (two workers)', () => {
  it('makes the delivery that took the lease over wait for the mark, then skip', async () => {
    const { emitter, store, guard, rows, insert, advance } = setup()
    const slow = gate()
    let runs = 0
    emitter.subscribe('task.completed', 'scoring', async (_data, delivery) => {
      runs++
      const run = runs
      await store.transaction(async (tx) => {
        insert(tx, `score ${run}`)
        await delivery.markDone(tx)
        if (run === 1) await slow.opened
      })
    })

    const a = emitter.deliver(event, { guard, leaseMs: 100 })
    await settle()
    advance(1_000) // A's lease ran out while its transaction is still open.
    const b = emitter.deliver(event, { guard, leaseMs: 100 })
    await settle()
    expect(runs).toBe(1)
    slow.open()
    const [first, second] = await Promise.all([a, b])

    expect(first.succeeded).toEqual(['scoring'])
    expect(second.skipped).toEqual(['scoring'])
    expect(runs).toBe(1)
    expect(rows).toEqual(['score 1'])
  })

  it('rolls back the slower delivery when the other one committed its mark first', async () => {
    const { emitter, store, guard, rows, insert, advance, errors } = setup()
    const slow = gate()
    let runs = 0
    const thrown: unknown[] = []
    emitter.subscribe('task.completed', 'scoring', async (_data, delivery) => {
      runs++
      const run = runs
      try {
        await store.transaction(async (tx) => {
          insert(tx, `score ${run}`)
          if (run === 1) await slow.opened
          await delivery.markDone(tx)
        })
      } catch (err) {
        thrown.push(err)
        throw err
      }
    })

    const a = emitter.deliver(event, { guard, leaseMs: 100 })
    await settle()
    advance(1_000)
    const second = await emitter.deliver(event, { guard, leaseMs: 100 })
    expect(second.succeeded).toEqual(['scoring'])
    slow.open()
    const first = await a

    expect(thrown).toEqual([expect.objectContaining({ code: 'E_EVENTS_ALREADY_DELIVERED' })])
    expect(first.skipped).toEqual(['scoring'])
    expect(first.failed).toEqual([])
    expect(errors).toEqual([])
    expect(rows).toEqual(['score 2'])
  })
})

describe('delivery.markDone(tx) through the outbox', () => {
  function outboxSetup(maxAttempts = 10) {
    const base = setup()
    const outbox = new Outbox({
      emitter: base.emitter,
      store: base.store,
      guard: base.guard,
      graceMs: 30_000,
      leaseMs: 60_000,
      retry: { minDelayMs: 1_000, maxDelayMs: 4_000, maxAttempts },
    })
    const relay = new OutboxRelay(outbox, { batchSize: 10, now: base.now })
    return { ...base, outbox, relay }
  }

  it('retries only the subscriber that failed, never the one whose mark committed', async () => {
    const { emitter, store, outbox, relay, rows, insert, advance } = outboxSetup()
    let auditUp = false
    let scoringRuns = 0
    emitter.subscribe('task.completed', 'scoring', async (_data, delivery) => {
      scoringRuns++
      await store.transaction(async (tx) => {
        insert(tx, 'score')
        await delivery.markDone(tx)
      })
    })
    emitter.subscribe('task.completed', 'audit', () => {
      if (!auditUp) throw new Error('audit down')
    })

    await store.transaction((tx) => outbox.record(tx, event))
    await outbox.drain()
    expect(store.pending()).toHaveLength(1)

    auditUp = true
    advance(1_000)
    await relay.runOnce()

    expect(store.pending()).toEqual([])
    expect(scoringRuns).toBe(1)
    expect(rows).toEqual(['score'])
  })

  it('buries an event whose subscriber never commits its mark', async () => {
    const { emitter, store, guard, outbox, relay, rows, insert, advance } = outboxSetup(2)
    const letters: DeadLetterEvent[] = []
    emitter.on('events:dead-letter', (payload: DeadLetterEvent) => {
      letters.push(payload)
    })
    emitter.subscribe('task.completed', 'scoring', async (_data, delivery) => {
      await store
        .transaction(async (tx) => {
          insert(tx, 'score')
          await delivery.markDone(tx)
          throw new Error('rolled back')
        })
        .catch(() => {})
    })

    await store.transaction((tx) => outbox.record(tx, event))
    await outbox.drain()
    for (let i = 0; i < 3; i++) {
      advance(10_000)
      await relay.runOnce()
    }
    await settle()

    expect(store.pending()).toEqual([])
    const dead = await store.deadLetters(10)
    expect(dead[0]).toMatchObject({ attempts: 2 })
    expect(dead[0]?.lastError).toContain('did not commit')
    expect(letters.map((l) => l.failed.map((f) => f.subscriber))).toEqual([['scoring']])
    expect(await guard.isDone('scoring', 'evt-1')).toBe(false)
    expect(rows).toEqual([])
  })
})

describe('delivery.markDone(tx) refusals', () => {
  it('refuses anything but an open transaction of the guard, and never marks outside it', async () => {
    const { emitter, store, guard, rows } = setup()
    const closed = await store.transaction(async (tx) => tx)
    const values: unknown[] = [undefined, null, {}, store, closed]
    const caught: unknown[] = []
    let next = 0
    emitter.subscribe('task.completed', 'scoring', async (_data, delivery) => {
      await delivery.markDone(values[next]).catch((err: unknown) => {
        caught.push(err)
      })
      rows.push('outside any transaction')
    })

    for (next = 0; next < values.length; next++) {
      const report = await emitter.deliver(event, { guard })
      expect(report.succeeded).toEqual([])
      expect(report.failed[0]?.error).toMatchObject({ code: 'E_EVENTS_DELIVERY_NOT_MARKED' })
    }

    expect(caught).toHaveLength(values.length)
    for (const err of caught) {
      expect(err).toMatchObject({ code: 'E_EVENTS_DELIVERY_NO_TRANSACTION' })
    }
    expect(await guard.isDone('scoring', 'evt-1')).toBe(false)
  })

  it('refuses a guard that cannot write in a transaction, and does not fall back to a separate mark', async () => {
    const { emitter, store } = setup()
    const inner = new MemoryDeliveryGuard()
    const plain: DeliveryGuard = {
      claim: (s, id, ms) => inner.claim(s, id, ms),
      commit: (s, id) => inner.commit(s, id),
      release: (s, id) => inner.release(s, id),
      prune: (olderThanMs) => inner.prune(olderThanMs),
    }
    let caught: unknown
    emitter.subscribe('task.completed', 'scoring', async (_data, delivery) => {
      await store.transaction(async (tx) => {
        await delivery.markDone(tx).catch((err: unknown) => {
          caught = err
        })
      })
    })

    const report = await emitter.deliver(event, { guard: plain })

    expect(caught).toMatchObject({ code: 'E_EVENTS_DELIVERY_NO_TRANSACTION' })
    expect(report.failed[0]?.error).toMatchObject({ code: 'E_EVENTS_DELIVERY_NOT_MARKED' })
    expect(await inner.claim('scoring', 'evt-1', 60_000)).toBe('claimed')
  })

  it('refuses a second call, and a call after the subscriber returned', async () => {
    const { emitter, store, guard } = setup()
    const caught: unknown[] = []
    let kept: ((tx: unknown) => Promise<void>) | undefined
    emitter.subscribe('task.completed', 'scoring', async (_data, delivery) => {
      kept = delivery.markDone
      await store.transaction(async (tx) => {
        await delivery.markDone(tx)
        await delivery.markDone(tx).catch((err: unknown) => {
          caught.push(err)
        })
      })
    })

    const report = await emitter.deliver(event, { guard })
    expect(report.succeeded).toEqual(['scoring'])

    await store.transaction(async (tx) => {
      await kept?.(tx).catch((err: unknown) => {
        caught.push(err)
      })
    })
    expect(caught).toHaveLength(2)
    for (const err of caught) expect(err).toMatchObject({ code: 'E_EVENTS_INVALID_ARGUMENT' })
  })

  it('does nothing without a guard: nothing remembers a delivery then', async () => {
    const { emitter, store, rows, insert } = setup()
    emitter.subscribe('task.completed', 'scoring', async (_data, delivery) => {
      await store.transaction(async (tx) => {
        insert(tx, 'score')
        await delivery.markDone(tx)
      })
    })

    const report = await emitter.deliver(event)

    expect(report.succeeded).toEqual(['scoring'])
    expect(rows).toEqual(['score'])
  })
})

describe('MemoryDeliveryGuard.commitIn', () => {
  it('marks the key when the transaction commits, and not when it rolls back', async () => {
    const store = new MemoryOutboxStore()
    const guard = new MemoryDeliveryGuard()

    await store
      .transaction(async (tx) => {
        expect(await guard.commitIn(tx, 'a', 'e1')).toBe('marked')
        expect(await guard.isDone('a', 'e1')).toBe(false)
        throw new Error('rollback')
      })
      .catch(() => {})
    expect(await guard.isDone('a', 'e1')).toBe(false)

    await store.transaction(async (tx) => {
      expect(await guard.commitIn(tx, 'a', 'e1')).toBe('marked')
      // Its own mark is visible to the transaction that wrote it.
      expect(await guard.commitIn(tx, 'a', 'e1')).toBe('done')
    })
    expect(await guard.isDone('a', 'e1')).toBe(true)

    await store.transaction(async (tx) => {
      expect(await guard.commitIn(tx, 'a', 'e1')).toBe('done')
    })
  })

  it('makes every other operation on the key wait for the transaction holding its mark', async () => {
    const store = new MemoryOutboxStore()
    const guard = new MemoryDeliveryGuard()
    const hold = gate()
    const marking = store.transaction(async (tx) => {
      await guard.commitIn(tx, 'a', 'e1')
      await hold.opened
    })
    await settle()

    let claimed: string | undefined
    const claim = guard.claim('a', 'e1', 60_000).then((result) => {
      claimed = result
    })
    await settle()
    expect(claimed).toBeUndefined()

    hold.open()
    await marking
    await claim
    expect(claimed).toBe('done')
  })
})
