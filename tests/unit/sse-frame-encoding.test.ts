/**
 * SSE frame encoding. The WHATWG event-stream parser treats CRLF, a lone
 * LF and a lone CR as line terminators, so any of them inside a payload
 * must stay inside `data:` lines — otherwise a payload can end the event
 * and forge `event:` / `id:` / `retry:` fields of its own.
 */
import { describe, expect, it, vi } from 'vitest'
import { SseStream, type StreamBackend } from '../../src/http/SseStream.js'

interface ParsedEvent {
  type: string
  data: string
  lastEventId: string
}

interface ParseResult {
  events: ParsedEvent[]
  retries: string[]
}

/** Event-stream interpretation per WHATWG HTML "Interpreting an event stream". */
function parseEventStream(stream: string): ParseResult {
  const events: ParsedEvent[] = []
  const retries: string[] = []
  let type = ''
  let data = ''
  let lastEventId = ''
  for (const line of stream.split(/\r\n|\r|\n/)) {
    if (line === '') {
      if (data !== '') {
        events.push({
          type: type === '' ? 'message' : type,
          data: data.endsWith('\n') ? data.slice(0, -1) : data,
          lastEventId,
        })
      }
      type = ''
      data = ''
      continue
    }
    if (line.startsWith(':')) continue
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    let value = colon === -1 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'event') type = value
    else if (field === 'data') data += `${value}\n`
    else if (field === 'id' && !value.includes('\0')) lastEventId = value
    else if (field === 'retry') retries.push(value)
  }
  return { events, retries }
}

function makeBackend(): { backend: StreamBackend; written: string[] } {
  const written: string[] = []
  const backend: StreamBackend = {
    registerStream: async () => true,
    writeStream: async (_id: string, chunk: string) => {
      written.push(chunk)
      return true
    },
    closeStream: async () => true,
    onStreamDisconnect: () => {},
  }
  return { backend, written }
}

async function encode(event: string, data: string, eventId?: string): Promise<string> {
  const { backend, written } = makeBackend()
  const stream = new SseStream('frame', backend, { pingInterval: 0 })
  await stream.send(event, data, eventId)
  await stream.end()
  return written.join('')
}

describe('SseStream > frame encoding', () => {
  it('keeps a lone CR inside the data of a single event (no forged event)', async () => {
    const wire = await encode('message', 'a\r\revent: connected\rdata: {"uid":"x"}')
    const { events, retries } = parseEventStream(wire)
    expect(events).toEqual([
      { type: 'message', data: 'a\n\nevent: connected\ndata: {"uid":"x"}', lastEventId: '' },
    ])
    expect(retries).toEqual([])
  })

  it('keeps CRLF inside the data of a single event', async () => {
    const wire = await encode('message', 'x\r\n\r\nid: 99\r\nretry: 1')
    const { events, retries } = parseEventStream(wire)
    expect(events).toEqual([{ type: 'message', data: 'x\n\nid: 99\nretry: 1', lastEventId: '' }])
    expect(retries).toEqual([])
  })

  it('keeps LF inside the data of a single event', async () => {
    const wire = await encode('message', 'one\n\nevent: evil\ndata: two')
    const { events } = parseEventStream(wire)
    expect(events).toEqual([
      { type: 'message', data: 'one\n\nevent: evil\ndata: two', lastEventId: '' },
    ])
  })

  it('handles mixed terminators and a trailing CR', async () => {
    const wire = await encode('tick', 'a\rb\nc\r\nd\r')
    const { events } = parseEventStream(wire)
    expect(events).toEqual([{ type: 'tick', data: 'a\nb\nc\nd\n', lastEventId: '' }])
  })

  it('emits only data: lines for the payload (no bare CR on the wire)', async () => {
    const wire = await encode('message', 'a\rb\r\nc')
    expect(wire).not.toContain('\r')
    expect(wire).toBe('event: message\ndata: a\ndata: b\ndata: c\n\n')
  })

  it('still neutralises CR/LF in the event name and the id', async () => {
    const wire = await encode('x\rdata: forged\r', 'payload', '7\r\rretry: 1')
    const { events, retries } = parseEventStream(wire)
    expect(events).toHaveLength(1)
    expect(events[0]?.data).toBe('payload')
    expect(retries).toEqual([])
  })
})

describe('SseStream > the same event to several streams', () => {
  it('writes the same frame to each, and another event as itself', async () => {
    const { backend, written } = makeBackend()
    const streams = ['a', 'b', 'c'].map((id) => new SseStream(id, backend, { pingInterval: 0 }))
    const sends = streams.map((stream) => stream.send('news', 'x\ny'))
    sends.push(...streams.map((stream) => stream.send('news', 'x\ny', '7')))
    sends.push(...streams.map((stream) => stream.send('other', 'x\ny')))
    sends.push(...streams.map((stream) => stream.send('news', 'z')))
    sends.push(...streams.map((stream) => stream.send('news', { a: 1 })))
    await Promise.all(sends)
    const three = (frame: string) => [frame, frame, frame]
    expect(written).toEqual([
      ...three('event: news\ndata: x\ndata: y\n\n'),
      ...three('event: news\ndata: x\ndata: y\nid: 7\n\n'),
      ...three('event: other\ndata: x\ndata: y\n\n'),
      ...three('event: news\ndata: z\n\n'),
      ...three('event: news\ndata: {"a":1}\n\n'),
    ])
  })

  it('splits a payload once for a whole broadcast', async () => {
    const { backend } = makeBackend()
    const streams = Array.from(
      { length: 50 },
      (_, i) => new SseStream(`s${i}`, backend, { pingInterval: 0 }),
    )
    const split = vi.spyOn(String.prototype, 'split')
    const sends = streams.map((stream) => stream.send('news', 'a\nb'))
    const calls = split.mock.contexts.filter((text) => String(text) === 'a\nb').length
    split.mockRestore()
    await Promise.all(sends)
    expect(calls).toBe(1)
  })
})

describe('SseStream > a backend that writes to several streams at once', () => {
  function makeGroupingBackend(refuse: (streamId: string) => boolean = () => false) {
    const { backend } = makeBackend()
    const calls: Array<{ streamIds: string[]; chunk: string }> = []
    const log: string[] = []
    const grouping: StreamBackend = {
      ...backend,
      writeStreams(streamIds, chunk) {
        calls.push({ streamIds: [...streamIds], chunk })
        log.push(`write ${streamIds.join()}`)
        return streamIds.flatMap((id, position) => (refuse(id) ? [position] : []))
      },
      async closeStream(streamId) {
        log.push(`close ${streamId}`)
        return true
      },
    }
    return { grouping, calls, log }
  }

  it('crosses once for a broadcast, and tells each stream its own outcome', async () => {
    const { grouping, calls } = makeGroupingBackend((id) => id === 'b')
    const streams = ['a', 'b', 'c'].map((id) => new SseStream(id, grouping, { pingInterval: 0 }))
    const sent = await Promise.all(streams.map((stream) => stream.send('news', 'x')))
    expect(sent).toEqual([true, false, true])
    expect(calls).toEqual([{ streamIds: ['a', 'b', 'c'], chunk: 'event: news\ndata: x\n\n' }])
  })

  it('keeps the order of different frames, and of the same frame sent again', async () => {
    const { grouping, calls } = makeGroupingBackend()
    const stream = new SseStream('a', grouping, { pingInterval: 0 })
    await Promise.all([
      stream.send('n', '1'),
      stream.send('n', '1'),
      stream.comment('hi'),
      stream.send('n', '1'),
    ])
    const frame = 'event: n\ndata: 1\n\n'
    expect(calls).toEqual([
      { streamIds: ['a', 'a'], chunk: frame },
      { streamIds: ['a'], chunk: ':hi\n\n' },
      { streamIds: ['a'], chunk: frame },
    ])
  })

  it('writes what was sent before it closes the stream', async () => {
    const { grouping, log } = makeGroupingBackend()
    const stream = new SseStream('a', grouping, { pingInterval: 0 })
    const sent = stream.send('n', 'last')
    await stream.end()
    expect(await sent).toBe(true)
    expect(log).toEqual(['write a', 'close a'])
  })

  it('rejects every send of a write that failed', async () => {
    const { grouping } = makeGroupingBackend(() => {
      throw new Error('native failure')
    })
    const streams = ['a', 'b'].map((id) => new SseStream(id, grouping, { pingInterval: 0 }))
    const outcomes = await Promise.allSettled(streams.map((stream) => stream.send('n', 'x')))
    expect(outcomes.map((outcome) => outcome.status)).toEqual(['rejected', 'rejected'])
  })
})
