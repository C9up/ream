import 'reflect-metadata'
import { describe, expect, it, vi } from 'vitest'
import { Emitter } from '../../src/events/Emitter.js'
import { Container } from '../../src/index.js'
import { safeStringify } from '../../src/utils/safeStringify.js'

const parseCalls = vi.hoisted(() => ({ count: 0 }))

vi.mock('../../src/helpers/bytes.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/helpers/bytes.js')>()
  return {
    ...actual,
    parse: (size: string | number) => {
      parseCalls.count += 1
      return actual.parse(size)
    },
  }
})

const { parseSize } = await import('../../src/bodyparser/parseSize.js')

describe('ream > per-request costs > safeStringify', () => {
  it('serialises a plain value with one plain JSON.stringify call', () => {
    const spy = vi.spyOn(JSON, 'stringify')
    try {
      expect(safeStringify({ a: 1, b: ['x'] })).toBe('{"a":1,"b":["x"]}')
      expect(spy).toHaveBeenCalledTimes(1)
      expect(spy.mock.calls[0]).toHaveLength(1)
    } finally {
      spy.mockRestore()
    }
  })

  it('still handles a BigInt, and a cycle, as before', () => {
    expect(safeStringify({ n: 10n })).toBe(JSON.stringify({ n: '10' }))
    const cyclic: Record<string, unknown> = { name: 'loop' }
    cyclic.self = cyclic
    expect(safeStringify(cyclic)).toBe('{"name":"loop","self":"[Circular]"}')
  })

  it('still raises what a throwing toJSON raises', () => {
    const value = {
      toJSON() {
        throw new Error('no json for you')
      },
    }
    expect(() => safeStringify(value)).toThrow('no json for you')
  })
})

describe('ream > per-request costs > parseSize', () => {
  it('reads a size once, then answers from memory', () => {
    const before = parseCalls.count
    expect(parseSize('7kb')).toBe(7 * 1024)
    expect(parseSize('7kb')).toBe(7 * 1024)
    expect(parseSize('7kb')).toBe(7 * 1024)
    expect(parseCalls.count - before).toBe(1)
  })

  it('never keeps a size it refused', () => {
    expect(() => parseSize('abc')).toThrow()
    expect(() => parseSize('abc')).toThrow()
    expect(() => parseSize(-1)).toThrow()
    expect(() => parseSize(-1)).toThrow()
  })

  it('keeps a bounded table', () => {
    for (let i = 0; i < 500; i++) expect(parseSize(i)).toBe(i)
    expect(parseSize('7kb')).toBe(7 * 1024)
  })
})

describe('ream > per-request costs > emitter without listeners', () => {
  it('finishes within the first microtask turn when nothing listens', async () => {
    const bus = {
      emit: vi.fn(async () => {}),
      hasSubscribers: () => false,
      on: vi.fn(),
      request: vi.fn(async () => ''),
    }
    const emitter = new Emitter(bus as never)
    let done = false
    void emitter.emit('http:request', { a: 1 }).then(() => {
      done = true
    })
    await Promise.resolve()
    expect(done).toBe(true)
  })

  it('still runs the listeners that exist, and waits for them', async () => {
    const bus = {
      emit: vi.fn(async () => {}),
      hasSubscribers: () => false,
      on: vi.fn(),
      request: vi.fn(async () => ''),
    }
    const emitter = new Emitter(bus as never)
    const seen: string[] = []
    emitter.on('thing', async () => {
      await new Promise((resolve) => setImmediate(resolve))
      seen.push('slow')
    })
    await emitter.emit('thing', {})
    expect(seen).toEqual(['slow'])
    await emitter.emitSerial('thing', {})
    expect(seen).toEqual(['slow', 'slow'])
  })
})

describe('ream > per-request costs > container dependency verdict', () => {
  it('reads a dependency-free class metadata once however often it is built', () => {
    class Plain {}
    const container = new Container()
    const spy = vi.spyOn(Reflect, 'getMetadata')
    try {
      for (let i = 0; i < 5; i++) container.makeScoped(new Map(), Plain)
      const reads = spy.mock.calls.filter((call) => call[0] === 'design:paramtypes')
      expect(reads.length).toBeLessThanOrEqual(1)
    } finally {
      spy.mockRestore()
    }
  })

  it('still builds a class with dependencies through the full path every time', async () => {
    class Dep {}
    class Needs {
      constructor(readonly dep: Dep) {}
    }
    const container = new Container()
    container.singleton(Dep, () => new Dep())
    const first = await container.make(Needs, [new Dep()])
    const second = await container.make(Needs, [new Dep()])
    expect(first).toBeInstanceOf(Needs)
    expect(second).not.toBe(first)
  })

  it('still sees a hook registered after the first build', async () => {
    class Plain {}
    const container = new Container()
    await container.makeScoped(new Map(), Plain)
    const seen: unknown[] = []
    container.resolving(Plain, (instance: unknown) => {
      seen.push(instance)
    })
    await container.makeScoped(new Map(), Plain)
    expect(seen).toHaveLength(1)
  })
})
