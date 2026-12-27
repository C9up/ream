/**
 * Server-Sent Events writer — owns one logical SSE stream and pushes
 * encoded events through the underlying `StreamBackend` (a thin
 * abstraction over the HyperServer NAPI `registerStream` / `writeStream`
 * / `closeStream` trio).
 *
 * Lifecycle:
 *
 *   1. `ctx.response.sse()` returns a ready-to-use writer. Internally it
 *      asks the backend to reserve a stream id and stamps the response
 *      with the right `Content-Type` + caching headers so the host
 *      router knows to switch into streaming mode.
 *   2. The handler calls `writer.send(event, data)` / `writer.comment(...)`
 *      to push frames. Each call returns a boolean — `false` once the
 *      client has disconnected, so callers can bail out of long loops
 *      without polling.
 *   3. The handler RETURNS the Response from the route — buffered body is
 *      empty, but `response.getStreamId()` is set, so Ream tells the
 *      Rust HyperServer to keep the connection open and feed the body
 *      from the stream registry.
 *   4. Background tasks keep pushing through `writer.send(...)` until
 *      either the client leaves (`onClose` callback fires) or the
 *      server calls `writer.end()`.
 *
 * The encoding follows the SSE wire format (RFC chez WHATWG):
 *
 *     event: <name>\n
 *     data: <stringified payload>\n
 *     id: <optional event id>\n
 *     \n
 *
 * Multi-line payloads are split on `\n` and each line is prefixed with
 * `data: ` so the consumer browser reassembles them with newlines.
 */

import { E_STREAM_REGISTER } from '../errors/codes.js'

/** Minimal backend the writer needs — the HyperServer NAPI fits exactly. */
export interface StreamBackend {
  registerStream(streamId: string): Promise<boolean>
  writeStream(streamId: string, chunk: string): Promise<boolean>
  /**
   * Push the same chunk to several streams at once, before returning. Answers
   * the positions in `streamIds` that did not take it, where `writeStream`
   * would answer `false`. Optional: without it, each stream is written alone.
   */
  writeStreams?(streamIds: string[], chunk: string): number[]
  /**
   * Push a BINARY chunk, waiting for room rather than dropping it.
   *
   * `writeStream` is shaped for events: text, and a full buffer discards the
   * frame — right when a missed event is a missed event, wrong when the client
   * is reassembling a file and a missing frame is a corrupt download. Optional
   * so a host that only serves SSE need not implement it; `response.stream()`
   * falls back to buffering when it is absent.
   */
  writeStreamBytes?(streamId: string, chunk: Uint8Array): Promise<boolean>
  closeStream(streamId: string): Promise<boolean>
  onStreamDisconnect(streamId: string, callback: () => void): void
}

export interface SseStreamOptions {
  /** Keep-alive ping interval (ms). Defaults to 30s. Set to 0 to disable. */
  pingInterval?: number
  /** Initial `retry: <ms>` directive sent before any event. Defaults to 5_000. */
  retry?: number
}

const DEFAULT_PING_INTERVAL = 30_000
const DEFAULT_RETRY = 5_000

/** Cryptographic-quality stream id — 16 random bytes, hex-encoded. */
function generateStreamId(): string {
  const bytes = new Uint8Array(16)
  // `crypto.getRandomValues` is the WHATWG primitive available on every
  // supported Node version (>=22). Avoids pulling in `node:crypto` for
  // a 32-char hex string.
  globalThis.crypto.getRandomValues(bytes)
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

/** Active SSE writer returned by `response.sse()`. */
export class SseStream {
  readonly id: string
  #backend: StreamBackend
  #open = true
  #closeFired = false
  #pingTimer: ReturnType<typeof setInterval> | null = null
  #closeListeners: Array<() => void> = []

  constructor(id: string, backend: StreamBackend, options?: SseStreamOptions) {
    this.id = id
    this.#backend = backend

    // The backend disconnect signal and a server-side end() can BOTH
    // fire (e.g. server end() followed by the client-drop signal). The
    // shared #fireClose() guards idempotency so user cleanups run once.
    backend.onStreamDisconnect(id, () => {
      this.#open = false
      this.#stopPing()
      this.#fireClose()
    })

    const ping = options?.pingInterval ?? DEFAULT_PING_INTERVAL
    if (ping > 0) {
      this.#pingTimer = setInterval(() => {
        if (!this.#open) return
        // Comment frames keep the connection alive without firing a
        // JS event on the client. `writeStream` returns false once the
        // client has disconnected (per the NAPI contract); if we see
        // that while still "open" the disconnect signal was missed —
        // e.g. the client dropped in the window between registerStream
        // and the constructor wiring onStreamDisconnect. Self-heal:
        // stop the timer and run close listeners once, so a dropped-
        // at-open stream can't leave an orphaned keepalive ticking
        // against a dead registry slot.
        //
        // A REJECTION means the same thing as `false` and is treated the same
        // way. It was unhandled before, and an unhandled rejection from a
        // detached timer takes the whole process down on a default Node —
        // one client's socket dying would have ended every other client's.
        void writeFrame(this.#backend, this.id, ':keepalive\n\n')
          .catch(() => false)
          .then((ok) => {
            if (!ok && this.#open) {
              this.#open = false
              this.#stopPing()
              this.#fireClose()
            }
          })
      }, ping)
      // The keepalive must not pin the Node event loop — letting the
      // process exit on its own when nothing else is keeping it busy
      // matches Adonis Transmit's behavior.
      if (typeof this.#pingTimer === 'object' && 'unref' in this.#pingTimer) {
        this.#pingTimer.unref()
      }
    }
  }

  /** True until the client disconnects or the server calls `end()`. */
  isOpen(): boolean {
    return this.#open
  }

  /**
   * Send a named SSE event. `data` is JSON-stringified unless it is
   * already a string. Returns `false` if the stream is closed.
   *
   * `eventId` is optional — set it when you want browsers to send
   * `Last-Event-ID` on reconnection. Useful for resumable streams.
   */
  async send(event: string, data: unknown, eventId?: string): Promise<boolean> {
    if (!this.#open) return false
    const payload = typeof data === 'string' ? data : JSON.stringify(data)
    return writeFrame(this.#backend, this.id, frameFor(event, payload, eventId))
  }

  /**
   * Send a comment frame (`:text\n\n`) — useful for keep-alives and
   * for human-readable inline debug. Comments are NOT delivered to
   * `EventSource.onmessage`; the browser silently consumes them.
   */
  async comment(text: string): Promise<boolean> {
    if (!this.#open) return false
    // Strip newlines so a malicious comment cannot inject `\n\n` and
    // close a frame early.
    const sanitized = text.replace(/[\r\n]+/g, ' ')
    return writeFrame(this.#backend, this.id, `:${sanitized}\n\n`)
  }

  /** Register a callback fired once the underlying connection drops. */
  onClose(callback: () => void): void {
    if (!this.#open) {
      // Already closed — run the callback synchronously so behavior
      // matches the standard observer pattern.
      try {
        callback()
      } catch {
        // Swallow — same isolation as the normal listener loop.
      }
      return
    }
    this.#closeListeners.push(callback)
  }

  /**
   * End the stream from the server side. Idempotent. The matching
   * NAPI receiver finishes its work and hyper closes the body.
   */
  async end(): Promise<void> {
    if (!this.#open) return
    this.#open = false
    this.#stopPing()
    // What was sent just before must leave before the stream closes.
    openBatches.get(this.#backend)?.flush()
    await this.#backend.closeStream(this.id)
    this.#fireClose()
  }

  #stopPing(): void {
    if (this.#pingTimer !== null) {
      clearInterval(this.#pingTimer)
      this.#pingTimer = null
    }
  }

  /**
   * Run every close listener exactly once. Both end() (server-side) and
   * the backend disconnect signal funnel through here; the #closeFired
   * latch stops user cleanups from being replayed when both fire.
   */
  #fireClose(): void {
    if (this.#closeFired) return
    this.#closeFired = true
    for (const cb of this.#closeListeners) {
      try {
        cb()
      } catch {
        // Listener errors are isolated — one bad cleanup callback
        // mustn't take down the rest.
      }
    }
  }
}

/**
 * Open a new SSE stream against the given backend. Returns once the
 * registry slot is reserved — safe to call `send()` immediately, even
 * before the handler has returned (frames buffer in the bounded mpsc
 * inside Rust).
 *
 * The `retry: <ms>` directive is sent as the first thing on the wire
 * (a comment frame would be invisible to the client; the retry hint
 * needs to land before any real event so browsers know how long to
 * wait before reconnecting if the connection drops).
 */
export async function openSseStream(
  backend: StreamBackend,
  options?: SseStreamOptions,
): Promise<SseStream> {
  const id = generateStreamId()
  const registered = await backend.registerStream(id)
  if (!registered) {
    // Hex collision is astronomically improbable, but surfacing it
    // cleanly beats a silent stream-id mismatch (the response builder
    // would then 500 with E_STREAM_UNKNOWN, which is far less helpful).
    throw new E_STREAM_REGISTER([id])
  }
  // First frame: the recommended retry hint. Conforms to the EventSource
  // reconnection backoff spec; falling through with the default 5s.
  await backend.writeStream(id, `retry: ${options?.retry ?? DEFAULT_RETRY}\n\n`)
  return new SseStream(id, backend, options)
}

/** One frame on its way to the streams it was sent to in the same go. */
interface Batch {
  frame: string
  streamIds: string[]
  /** The positions of `streamIds` that did not take the frame. */
  refused: Promise<Set<number>>
  flush: () => void
}

/** The batch still open on each backend: the last one, always. */
const openBatches = new WeakMap<StreamBackend, Batch>()

/**
 * Write a frame to a stream. When the backend can, the writes of the same
 * frame made in one synchronous run cross to it together: a broadcast calls
 * `send` on each subscriber, and only the stream id differs.
 *
 * A different frame closes the open batch first, so a stream receives its
 * frames in the order they were sent.
 */
function writeFrame(backend: StreamBackend, streamId: string, frame: string): Promise<boolean> {
  if (backend.writeStreams === undefined) return backend.writeStream(streamId, frame)
  let batch = openBatches.get(backend)
  if (batch === undefined || batch.frame !== frame) {
    batch?.flush()
    batch = openBatch(backend, frame)
  }
  const position = batch.streamIds.push(streamId) - 1
  return batch.refused.then((refused) => !refused.has(position))
}

function openBatch(backend: StreamBackend, frame: string): Batch {
  const streamIds: string[] = []
  let resolve: (refused: Set<number>) => void
  let reject: (error: unknown) => void
  const refused = new Promise<Set<number>>((onSent, onError) => {
    resolve = onSent
    reject = onError
  })
  const batch: Batch = {
    frame,
    streamIds,
    refused,
    flush: () => {
      if (openBatches.get(backend) !== batch) return
      openBatches.delete(backend)
      try {
        resolve(new Set(backend.writeStreams?.(streamIds, frame)))
      } catch (error) {
        reject(error)
      }
    },
  }
  openBatches.set(backend, batch)
  queueMicrotask(batch.flush)
  return batch
}

/** The last frame encoded, and what it was encoded from. */
let lastFrame: { event: string; data: string; eventId?: string; frame: string } | undefined

/**
 * The frame of an event, encoded once for all the streams it is sent to in
 * the same go: a broadcast calls `send` on each subscriber with the same
 * event and the same text, and only the stream id differs.
 *
 * Kept until the current synchronous run ends, no longer: a broadcast loop is
 * one such run, and a payload must not stay in memory after it.
 */
function frameFor(event: string, data: string, eventId?: string): string {
  const last = lastFrame
  if (
    last !== undefined &&
    last.data === data &&
    last.event === event &&
    last.eventId === eventId
  ) {
    return last.frame
  }
  const frame = encodeFrame(event, data, eventId)
  if (last === undefined) {
    queueMicrotask(() => {
      lastFrame = undefined
    })
  }
  lastFrame = { event, data, eventId, frame }
  return frame
}

/** Encode a single SSE event in the wire format. */
function encodeFrame(event: string, data: string, eventId?: string): string {
  // `event:` line first if we have a name (a frame without `event:` is
  // delivered as a generic `message` event by the browser — both forms
  // are valid).
  const lines: string[] = []
  // `event:` and `id:` are single-line tokens — strip CR/LF so a
  // caller-supplied event name or id can't splice extra SSE frames
  // (the same injection `comment()` guards against).
  if (event) lines.push(`event: ${event.replace(/[\r\n]+/g, ' ')}`)
  // Multi-line data is allowed but each line must repeat the `data: `
  // prefix. The event-stream parser ends a line on CRLF, LF AND a lone
  // CR, so split on all three: a payload CR left in place would end the
  // line and let the rest of the payload forge its own fields.
  for (const line of data.split(/\r\n|\r|\n/)) {
    lines.push(`data: ${line}`)
  }
  if (eventId) lines.push(`id: ${eventId.replace(/[\r\n]+/g, ' ')}`)
  // Trailing blank line terminates the event.
  return `${lines.join('\n')}\n\n`
}
