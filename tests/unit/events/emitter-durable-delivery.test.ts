import { describe, expect, it } from 'vitest'
import {
  type DeliveryGuard,
  MemoryDeliveryGuard,
} from '../../../src/events/durable/DeliveryGuard.js'
import { envelopeOf } from '../../../src/events/durable/envelope.js'
import { type DeliveryInfo, Emitter } from '../../../src/events/Emitter.js'
import { FakeBus } from '../../../src/events/testing/FakeBus.js'

class TaskCompleted {
  constructor(
    readonly taskId: number,
    readonly at: Date,
  ) {}
  label(): string {
    return `task ${this.taskId}`
  }
}

class RenamedEvent {
  static readonly eventName = 'catalog.item.renamed'
  constructor(readonly name: string) {}
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20))

describe('envelopeOf', () => {
  it('names a class event after its class, or its static eventName', () => {
    expect(envelopeOf(new TaskCompleted(1, new Date())).type).toBe('task.completed')
    expect(envelopeOf(new RenamedEvent('x')).type).toBe('catalog.item.renamed')
  })

  it('keeps an own type, eventId and occurredAt, and passes data through JSON', () => {
    const at = new Date('2026-01-02T03:04:05.000Z')
    const env = envelopeOf({ type: 'task.completed', eventId: 'evt-1', occurredAt: at, taskId: 7 })
    expect(env).toMatchObject({ type: 'task.completed', eventId: 'evt-1' })
    expect(env.occurredAt).toBe('2026-01-02T03:04:05.000Z')
    expect(env.data).toEqual({
      type: 'task.completed',
      eventId: 'evt-1',
      occurredAt: '2026-01-02T03:04:05.000Z',
      taskId: 7,
    })
  })

  it('makes a fresh eventId when the event has none', () => {
    const a = envelopeOf(new TaskCompleted(1, new Date()))
    const b = envelopeOf(new TaskCompleted(1, new Date()))
    expect(a.eventId).not.toBe(b.eventId)
  })

  it('refuses a plain object without a type', () => {
    expect(() => envelopeOf({ taskId: 1 })).toThrow(
      expect.objectContaining({ code: 'E_EVENTS_INVALID_ARGUMENT' }),
    )
  })

  it('refuses an event that does not serialize', () => {
    const cyclic: { type: string; self?: unknown } = { type: 'x' }
    cyclic.self = cyclic
    expect(() => envelopeOf(cyclic)).toThrow(
      expect.objectContaining({ code: 'E_EVENTS_INVALID_ARGUMENT' }),
    )
    expect(() => envelopeOf({ type: 'x', n: 1n })).toThrow(
      expect.objectContaining({ code: 'E_EVENTS_INVALID_ARGUMENT' }),
    )
  })

  it('refuses a type that cannot be stored or logged safely', () => {
    for (const type of ['x\ny', 't'.repeat(201)]) {
      expect(() => envelopeOf({ type })).toThrow(
        expect.objectContaining({ code: 'E_EVENTS_INVALID_ARGUMENT' }),
      )
      expect(() => new Emitter(new FakeBus()).subscribe(type, 'audit', () => {})).toThrow(
        expect.objectContaining({ code: 'E_EVENTS_INVALID_ARGUMENT' }),
      )
    }
  })

  it('refuses an eventId that cannot be a deduplication key', () => {
    for (const eventId of ['', 'a\u0000b', 'x'.repeat(201)]) {
      expect(() => envelopeOf({ type: 'x', eventId })).toThrow(
        expect.objectContaining({ code: 'E_EVENTS_INVALID_ARGUMENT' }),
      )
    }
  })
})

describe('Emitter durable subscribers', () => {
  it('isolates a failing subscriber and reports every outcome by name', async () => {
    const e = new Emitter(new FakeBus())
    const ran: string[] = []
    e.subscribe(TaskCompleted, 'audit', () => {
      ran.push('audit')
    })
    e.subscribe(TaskCompleted, 'scoring', () => {
      throw new Error('scoring down')
    })
    e.subscribe(TaskCompleted, 'notify', async () => {
      ran.push('notify')
    })
    const errors: unknown[] = []
    e.on('emitter:error', (payload) => {
      errors.push(payload)
    })

    const report = await e.deliver(new TaskCompleted(1, new Date()))

    expect(ran.sort()).toEqual(['audit', 'notify'])
    expect(report.succeeded.slice().sort()).toEqual(['audit', 'notify'])
    expect(report.failed).toHaveLength(1)
    expect(report.failed[0]?.subscriber).toBe('scoring')
    expect(report.failed[0]?.error).toBeInstanceOf(Error)
    expect(report.complete).toBe(false)
    expect(report.type).toBe('task.completed')
    expect(errors).toHaveLength(1)
  })

  it('hands every subscriber the JSON data and its delivery info', async () => {
    const e = new Emitter(new FakeBus())
    let received: unknown
    let info: DeliveryInfo | undefined
    e.subscribe(TaskCompleted, 'audit', (data, delivery) => {
      received = data
      info = delivery
    })
    const at = new Date('2026-05-06T07:08:09.000Z')

    const report = await e.deliver(new TaskCompleted(3, at))

    expect(received).toEqual({ taskId: 3, at: '2026-05-06T07:08:09.000Z' })
    expect(info).toMatchObject({
      type: 'task.completed',
      eventId: report.eventId,
      subscriber: 'audit',
    })
  })

  it('calls a listener class with the data and the delivery info', async () => {
    const calls: unknown[][] = []
    class AuditListener {
      handle(...args: unknown[]) {
        calls.push(args)
      }
    }
    const e = new Emitter(new FakeBus())
    e.subscribe('order.placed', 'audit', [AuditListener, 'handle'])
    await e.deliver({ type: 'order.placed', eventId: 'o-1', orderId: 9 })
    expect(calls).toHaveLength(1)
    expect(calls[0]?.[0]).toEqual({ type: 'order.placed', eventId: 'o-1', orderId: 9 })
    expect(calls[0]?.[1]).toMatchObject({ eventId: 'o-1', subscriber: 'audit' })
  })

  it('refuses a second subscriber of the same name on one event', () => {
    const e = new Emitter(new FakeBus())
    e.subscribe('order.placed', 'audit', () => {})
    expect(() => e.subscribe('order.placed', 'audit', () => {})).toThrow(
      expect.objectContaining({ code: 'E_EVENTS_DUPLICATE_SUBSCRIBER' }),
    )
    // The same name on another event is a different key.
    expect(() => e.subscribe('order.shipped', 'audit', () => {})).not.toThrow()
  })

  it('refuses a subscriber name that cannot be a deduplication key', () => {
    const e = new Emitter(new FakeBus())
    for (const name of ['', 'a\nb', 'x'.repeat(201)]) {
      expect(() => e.subscribe('order.placed', name, () => {})).toThrow(
        expect.objectContaining({ code: 'E_EVENTS_INVALID_ARGUMENT' }),
      )
    }
  })

  it('unsubscribes', async () => {
    const e = new Emitter(new FakeBus())
    const off = e.subscribe('order.placed', 'audit', () => {})
    expect(e.subscribersOf('order.placed')).toEqual(['audit'])
    off()
    expect(e.subscribersOf('order.placed')).toEqual([])
    const report = await e.deliver({ type: 'order.placed' })
    expect(report.succeeded).toEqual([])
    expect(report.complete).toBe(true)
  })

  it('leaves plain listeners to emit and durable subscribers to deliver', async () => {
    const e = new Emitter(new FakeBus())
    const seen: string[] = []
    e.on('order.placed', () => {
      seen.push('plain')
    })
    e.subscribe('order.placed', 'audit', () => {
      seen.push('durable')
    })

    await e.emit('order.placed', { id: 1 })
    expect(seen).toEqual(['plain'])

    await e.deliver({ type: 'order.placed', id: 1 })
    expect(seen).toEqual(['plain', 'durable'])
  })

  it('runs subscribers inside the delivery hooks, outermost first', async () => {
    const e = new Emitter(new FakeBus())
    const trace: string[] = []
    e.aroundDelivery(async (delivery, next) => {
      trace.push(`outer:${delivery.subscriber}`)
      return next()
    })
    e.aroundDelivery(async (delivery, next) => {
      trace.push(`inner:${String(Reflect.get(Object(delivery.data), 'tenant'))}`)
      return next()
    })
    e.subscribe('order.placed', 'audit', () => {
      trace.push('run')
    })

    await e.deliver({ type: 'order.placed', tenant: 't1' })

    expect(trace).toEqual(['outer:audit', 'inner:t1', 'run'])
  })

  it('reports a failure raised by a delivery hook against the subscriber', async () => {
    const e = new Emitter(new FakeBus())
    e.on('emitter:error', () => {})
    e.aroundDelivery(async () => {
      throw new Error('tenant unknown')
    })
    e.subscribe('order.placed', 'audit', () => {})
    const report = await e.deliver({ type: 'order.placed' })
    expect(report.failed.map((f) => f.subscriber)).toEqual(['audit'])
  })

  it('carries the correlation id into the subscriber', async () => {
    const e = new Emitter(new FakeBus())
    let seen: string | undefined
    let fromInfo: string | undefined
    e.subscribe('order.placed', 'audit', (_data, delivery) => {
      seen = e.getCorrelationId()
      fromInfo = delivery.correlationId
    })
    await e.deliverEnvelope({
      type: 'order.placed',
      eventId: 'o-1',
      data: {},
      occurredAt: new Date().toISOString(),
      correlationId: 'req-42',
    })
    expect(seen).toBe('req-42')
    expect(fromInfo).toBe('req-42')
  })

  it('tells taps and onAny wildcards, and stays silent on the bus when publish is false', async () => {
    const e = new Emitter(new FakeBus())
    const tapped: string[] = []
    const wild: string[] = []
    e.tap((name) => tapped.push(name))
    await e.onAny('order.*', (name) => {
      wild.push(name)
    })

    await e.deliver({ type: 'order.placed' })
    await e.deliver({ type: 'order.placed' }, { publish: false })
    await settle()

    expect(tapped).toEqual(['order.placed', 'order.placed'])
    expect(wild).toEqual(['order.placed'])
  })

  it('records a faked event without running its subscribers', async () => {
    const e = new Emitter(new FakeBus())
    let ran = false
    e.subscribe(TaskCompleted, 'audit', () => {
      ran = true
    })
    const events = e.fake([TaskCompleted])

    const report = await e.deliver(new TaskCompleted(1, new Date()))

    expect(ran).toBe(false)
    expect(report).toMatchObject({ faked: true, complete: true })
    events.assertEmitted(TaskCompleted)
    e.restore()
  })
})

describe('Emitter deliveries through a guard', () => {
  it('runs again only the subscribers that have not succeeded', async () => {
    const e = new Emitter(new FakeBus())
    const guard = new MemoryDeliveryGuard()
    const runs = { audit: 0, scoring: 0 }
    let scoringUp = false
    e.on('emitter:error', () => {})
    e.subscribe('task.completed', 'audit', () => {
      runs.audit++
    })
    e.subscribe('task.completed', 'scoring', () => {
      runs.scoring++
      if (!scoringUp) throw new Error('down')
    })
    const event = { type: 'task.completed', eventId: 'evt-1' }

    const first = await e.deliver(event, { guard })
    expect(first.succeeded).toEqual(['audit'])
    expect(first.failed.map((f) => f.subscriber)).toEqual(['scoring'])

    scoringUp = true
    const second = await e.deliver(event, { guard })
    expect(second.skipped).toEqual(['audit'])
    expect(second.succeeded).toEqual(['scoring'])
    expect(second.complete).toBe(true)
    expect(runs).toEqual({ audit: 1, scoring: 2 })

    const third = await e.deliver(event, { guard })
    expect(third.skipped.slice().sort()).toEqual(['audit', 'scoring'])
    expect(runs).toEqual({ audit: 1, scoring: 2 })
  })

  it('does not run a subscriber another delivery is running', async () => {
    const e = new Emitter(new FakeBus())
    const guard = new MemoryDeliveryGuard()
    let release: () => void = () => {}
    let runs = 0
    e.subscribe('task.completed', 'slow', async () => {
      runs++
      await new Promise<void>((resolve) => {
        release = resolve
      })
    })
    const event = { type: 'task.completed', eventId: 'evt-1' }

    const first = e.deliver(event, { guard })
    await settle()
    const second = await e.deliver(event, { guard })
    expect(second.busy).toEqual(['slow'])
    expect(second.complete).toBe(false)
    release()
    expect((await first).succeeded).toEqual(['slow'])
    expect(runs).toBe(1)
  })

  it('never runs a subscriber when the guard cannot be reached', async () => {
    const e = new Emitter(new FakeBus())
    let ran = false
    e.on('emitter:error', () => {})
    e.subscribe('task.completed', 'audit', () => {
      ran = true
    })
    const down: DeliveryGuard = {
      claim: async () => {
        throw new Error('connection refused')
      },
      commit: async () => {},
      release: async () => {},
      prune: async () => 0,
    }

    const report = await e.deliver({ type: 'task.completed', eventId: 'e' }, { guard: down })

    expect(ran).toBe(false)
    expect(report.failed.map((f) => f.subscriber)).toEqual(['audit'])
    expect(report.complete).toBe(false)
  })

  it('counts a success the guard could not record as a failure', async () => {
    const e = new Emitter(new FakeBus())
    e.on('emitter:error', () => {})
    e.subscribe('task.completed', 'audit', () => {})
    const inner = new MemoryDeliveryGuard()
    const guard: DeliveryGuard = {
      claim: (s, id, ms) => inner.claim(s, id, ms),
      commit: async () => {
        throw new Error('write failed')
      },
      release: (s, id) => inner.release(s, id),
      prune: (olderThanMs) => inner.prune(olderThanMs),
    }
    const report = await e.deliver({ type: 'task.completed', eventId: 'e' }, { guard })
    expect(report.succeeded).toEqual([])
    expect(report.failed.map((f) => f.subscriber)).toEqual(['audit'])
  })
})

describe('MemoryDeliveryGuard', () => {
  it('leases, commits, releases and takes over an expired lease', async () => {
    let now = 1_000
    const guard = new MemoryDeliveryGuard({ now: () => now })

    expect(await guard.claim('audit', 'e1', 100)).toBe('claimed')
    expect(await guard.claim('audit', 'e1', 100)).toBe('busy')
    now += 101
    expect(await guard.claim('audit', 'e1', 100)).toBe('claimed')
    await guard.release('audit', 'e1')
    expect(await guard.claim('audit', 'e1', 100)).toBe('claimed')
    await guard.commit('audit', 'e1')
    expect(await guard.claim('audit', 'e1', 100)).toBe('done')
    // A release after the commit does not undo it.
    await guard.release('audit', 'e1')
    expect(await guard.claim('audit', 'e1', 100)).toBe('done')
    // Another subscriber of the same event is its own key.
    expect(await guard.claim('scoring', 'e1', 100)).toBe('claimed')
  })

  it('prunes committed keys older than the cutoff only', async () => {
    let now = 1_000
    const guard = new MemoryDeliveryGuard({ now: () => now })
    await guard.claim('a', 'old', 100)
    await guard.commit('a', 'old')
    now = 5_000
    await guard.claim('a', 'new', 100)
    await guard.commit('a', 'new')
    await guard.claim('a', 'leased', 100)

    // now = 5 000: older than 3 000 ms means committed before 2 000.
    expect(await guard.prune(3_000)).toBe(1)
    expect(await guard.claim('a', 'old', 100)).toBe('claimed')
    expect(await guard.claim('a', 'new', 100)).toBe('done')
    expect(await guard.claim('a', 'leased', 100)).toBe('busy')
  })
})
