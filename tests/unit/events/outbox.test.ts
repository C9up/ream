import { describe, expect, it } from 'vitest'
import { MemoryDeliveryGuard } from '../../../src/events/durable/DeliveryGuard.js'
import {
  MemoryOutboxStore,
  MemoryOutboxTransaction,
} from '../../../src/events/durable/MemoryOutboxStore.js'
import { type DeadLetterEvent, Outbox } from '../../../src/events/durable/Outbox.js'
import { OutboxRelay } from '../../../src/events/durable/OutboxRelay.js'
import { Emitter } from '../../../src/events/Emitter.js'
import { FakeBus } from '../../../src/events/testing/FakeBus.js'

/** A domain event declared without importing ream. */
interface TaskCompleted {
  readonly type: 'task.completed'
  readonly eventId: string
  readonly taskId: number
}

const taskCompleted = (eventId: string, taskId = 1): TaskCompleted => ({
  type: 'task.completed',
  eventId,
  taskId,
})

/** A store whose process dies between the commit and the fast path. */
class CrashingStore extends MemoryOutboxStore {
  override afterCommit(): void {}
}

function setup(options: { store?: MemoryOutboxStore; maxAttempts?: number } = {}) {
  let now = 1_000_000
  const clock = () => now
  const emitter = new Emitter(new FakeBus())
  emitter.on('emitter:error', () => {})
  const store = options.store ?? new MemoryOutboxStore({ now: clock })
  const guard = new MemoryDeliveryGuard({ now: clock })
  const outbox = new Outbox({
    emitter,
    store,
    guard,
    graceMs: 30_000,
    leaseMs: 60_000,
    retry: { minDelayMs: 1_000, maxDelayMs: 4_000, maxAttempts: options.maxAttempts ?? 10 },
  })
  const relay = new OutboxRelay(outbox, { batchSize: 10, now: clock })
  return {
    emitter,
    store,
    guard,
    outbox,
    relay,
    advance(ms: number) {
      now += ms
    },
    now: clock,
  }
}

describe('Outbox.record', () => {
  it('delivers after the commit and removes the served row', async () => {
    const { emitter, store, outbox } = setup()
    const seen: unknown[] = []
    emitter.subscribe('task.completed', 'audit', (data) => {
      seen.push(data)
    })

    await store.transaction(async (tx) => {
      await outbox.record(tx, taskCompleted('e1', 7))
      // Nothing is delivered before the commit.
      expect(seen).toEqual([])
    })
    await outbox.drain()

    expect(seen).toEqual([{ type: 'task.completed', eventId: 'e1', taskId: 7 }])
    expect(store.pending()).toEqual([])
  })

  it('leaves nothing after a rollback', async () => {
    const { emitter, store, outbox } = setup()
    let ran = false
    emitter.subscribe('task.completed', 'audit', () => {
      ran = true
    })

    await expect(
      store.transaction(async (tx) => {
        await outbox.record(tx, taskCompleted('e1'))
        throw new Error('the change failed')
      }),
    ).rejects.toThrow('the change failed')
    await outbox.drain()

    expect(ran).toBe(false)
    expect(store.pending()).toEqual([])
  })

  it('refuses to record outside a transaction', async () => {
    const { store, outbox } = setup()
    // What a caller without types can hand over.
    const untyped: Outbox<unknown> = outbox
    for (const tx of [undefined, null, {}, new MemoryOutboxTransaction()]) {
      if (tx instanceof MemoryOutboxTransaction) tx.settle('committed')
      await expect(untyped.record(tx, taskCompleted('e1'))).rejects.toMatchObject({
        code: 'E_EVENTS_OUTBOX_NO_TRANSACTION',
      })
    }
    expect(store.pending()).toEqual([])
  })

  it('keeps the row of a failing subscriber for the relay, after the grace', async () => {
    const { emitter, store, outbox, relay, advance } = setup()
    const runs = { audit: 0, scoring: 0 }
    let scoringUp = false
    emitter.subscribe('task.completed', 'audit', () => {
      runs.audit++
    })
    emitter.subscribe('task.completed', 'scoring', () => {
      runs.scoring++
      if (!scoringUp) throw new Error('scoring down')
    })

    await store.transaction((tx) => outbox.record(tx, taskCompleted('e1')))
    await outbox.drain()

    const [row] = store.pending()
    expect(row?.attempts).toBe(1)
    expect(row?.lastError).toContain('scoring: scoring down')

    // Not due yet.
    expect(await relay.runOnce()).toBe(0)

    scoringUp = true
    advance(1_000)
    expect(await relay.runOnce()).toBe(1)
    expect(store.pending()).toEqual([])
    // The subscriber that had succeeded was not run again.
    expect(runs).toEqual({ audit: 1, scoring: 2 })
  })

  it('records several events in one transaction', async () => {
    const { emitter, store, outbox } = setup()
    const ids: string[] = []
    emitter.subscribe('task.completed', 'audit', (_data, delivery) => {
      ids.push(delivery.eventId)
    })
    await store.transaction((tx) => outbox.record(tx, taskCompleted('a'), taskCompleted('b')))
    await outbox.drain()
    expect(ids.sort()).toEqual(['a', 'b'])
  })
})

describe('OutboxRelay', () => {
  it('delivers a row left by a crash between the commit and the fast path', async () => {
    let now = 1_000_000
    const clock = () => now
    const store = new CrashingStore({ now: clock })
    const { emitter, outbox } = setup({ store })
    const seen: string[] = []
    emitter.subscribe('task.completed', 'audit', (_data, delivery) => {
      seen.push(delivery.eventId)
    })

    await store.transaction((tx) => outbox.record(tx, taskCompleted('e1')))
    await outbox.drain()
    expect(seen).toEqual([])
    expect(store.pending()).toHaveLength(1)

    // A new process picks the row up once the grace is over.
    const restarted = setup({ store })
    restarted.emitter.subscribe('task.completed', 'audit', (_data, delivery) => {
      seen.push(delivery.eventId)
    })
    const relay = new OutboxRelay(restarted.outbox, { now: clock })
    expect(await relay.runOnce()).toBe(0)
    now += 30_000
    expect(await relay.runOnce()).toBe(1)

    expect(seen).toEqual(['e1'])
    expect(store.pending()).toEqual([])
  })

  it('backs off with a doubling, bounded delay', () => {
    const { outbox } = setup()
    expect([1, 2, 3, 4, 5, 50].map((n) => outbox.delayFor(n))).toEqual([
      1_000, 2_000, 4_000, 4_000, 4_000, 4_000,
    ])
  })

  it('retries a failing subscriber alone until it succeeds, waiting longer each time', async () => {
    const { emitter, store, outbox, relay, advance, now } = setup()
    const runs = { audit: 0, scoring: 0 }
    emitter.subscribe('task.completed', 'audit', () => {
      runs.audit++
    })
    emitter.subscribe('task.completed', 'scoring', () => {
      runs.scoring++
      if (runs.scoring < 4) throw new Error(`failure ${runs.scoring}`)
    })

    await store.transaction((tx) => outbox.record(tx, taskCompleted('e1')))
    await outbox.drain()

    const waits: number[] = []
    for (let row = store.pending()[0]; row !== undefined; row = store.pending()[0]) {
      const wait = row.availableAt.getTime() - now()
      waits.push(wait)
      advance(wait)
      await relay.runOnce()
    }

    expect(waits).toEqual([1_000, 2_000, 4_000])
    expect(runs).toEqual({ audit: 1, scoring: 4 })
  })

  it('buries a row after its last attempt and announces it', async () => {
    const { emitter, store, outbox, relay, advance } = setup({ maxAttempts: 3 })
    const letters: DeadLetterEvent[] = []
    emitter.on('events:dead-letter', (payload: DeadLetterEvent) => {
      letters.push(payload)
    })
    emitter.subscribe('task.completed', 'scoring', () => {
      throw new Error('always down')
    })

    await store.transaction((tx) => outbox.record(tx, taskCompleted('e1')))
    await outbox.drain()
    for (let i = 0; i < 5; i++) {
      advance(10_000)
      await relay.runOnce()
    }

    expect(store.pending()).toEqual([])
    const dead = await store.deadLetters(10)
    expect(dead).toHaveLength(1)
    expect(dead[0]).toMatchObject({ attempts: 3, lastError: 'scoring: always down' })
    expect(dead[0]?.envelope.eventId).toBe('e1')
    // Never picked up again on its own.
    advance(1_000_000)
    expect(await relay.runOnce()).toBe(0)
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(letters).toEqual([
      {
        type: 'task.completed',
        eventId: 'e1',
        attempts: 3,
        failed: [{ subscriber: 'scoring', error: 'always down' }],
      },
    ])
  })

  it('lets two instances share the rows without serving a subscriber twice', async () => {
    let now = 1_000_000
    const clock = () => now
    const store = new CrashingStore({ now: clock })
    const guard = new MemoryDeliveryGuard({ now: clock })
    let runs = 0
    const instances = [0, 1].map(() => {
      const emitter = new Emitter(new FakeBus())
      emitter.subscribe('task.completed', 'audit', async () => {
        runs++
        await new Promise((resolve) => setTimeout(resolve, 5))
      })
      const outbox = new Outbox({ emitter, store, guard })
      return { outbox, relay: new OutboxRelay(outbox, { batchSize: 1, now: clock }) }
    })

    await store.transaction(
      (tx) =>
        instances[0]?.outbox.record(tx, taskCompleted('a'), taskCompleted('b')) ??
        Promise.resolve([]),
    )
    now += 30_000
    const taken = await Promise.all(instances.map((i) => i.relay.runOnce()))

    expect(taken).toEqual([1, 1])
    expect(runs).toBe(2)
    expect(store.pending()).toEqual([])
  })

  it('prunes the guard once the prune interval has passed', async () => {
    let now = 1_000_000
    const clock = () => now
    const emitter = new Emitter(new FakeBus())
    const store = new MemoryOutboxStore({ now: clock })
    const guard = new MemoryDeliveryGuard({ now: clock })
    const outbox = new Outbox({ emitter, store, guard })
    const relay = new OutboxRelay(outbox, {
      retentionMs: 1_000,
      pruneIntervalMs: 5_000,
      now: clock,
    })
    relay.start()
    await relay.stop()

    await guard.claim('audit', 'old', 100)
    await guard.commit('audit', 'old')
    now += 2_000
    await relay.runOnce()
    expect(await guard.claim('audit', 'old', 100)).toBe('done')
    now += 5_000
    await relay.runOnce()
    expect(await guard.claim('audit', 'old', 100)).toBe('claimed')
  })

  it('stops only once the deliveries in progress are over', async () => {
    const { store, outbox, emitter } = setup()
    let release: () => void = () => {}
    let finished = false
    emitter.subscribe('task.completed', 'slow', async () => {
      await new Promise<void>((resolve) => {
        release = resolve
      })
      finished = true
    })
    await store.transaction((tx) => outbox.record(tx, taskCompleted('e1')))

    const relay = new OutboxRelay(outbox, { pollIntervalMs: 10 })
    relay.start()
    expect(relay.running).toBe(true)
    const stopping = relay.stop()
    let stopped = false
    void stopping.then(() => {
      stopped = true
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    // The fast-path delivery is still running: stop waits for it.
    expect(stopped).toBe(false)
    release()
    await stopping
    expect(finished).toBe(true)
    expect(relay.running).toBe(false)
  })
})
