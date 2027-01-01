// GENERATED FROM THE RUST — do not edit.
//
// Produced by scripts/generate-napi-types.mjs from napi-derive's type-def
// output. Editing this file by hand puts it back where it started: a
// description that can disagree with the code it describes.

/**
 * One gRPC call, handed to the JS handler registered with `onGrpc`.
 *
 * The message crosses as BYTES — never through the `String` (base64 for
 * binary) body of the HTTP path.
 */

export interface NapiGrpcCall {
  /**
   * This call, in the ids `onGrpcCancel` reports. Increasing, in the order
   * the calls reach JavaScript.
   */
  id: number
  /** `/package.Service/Method`. */
  path: string
  /**
   * Request metadata: the request headers, every value of a repeated one
   * in order, names lowercased.
   */
  metadata: Record<string, Array<string>>
  /** The request message, still encoded. */
  message: Uint8Array
  /** Resolved client IP, by the same trusted-proxy rules as `request.ip`. */
  ip: string
}

/**
 * What the gRPC handler answers: a reply `message`, or a status `code`
 * (with its `details`) instead of one.
 */

export interface NapiGrpcReply {
  message?: Uint8Array
  code?: number
  details?: string
}

/**
 * Message size bounds of the gRPC calls, in bytes; `-1` for none. Omitted:
 * 4 MiB received, no bound sent.
 */

export interface NapiGrpcLimits {
  maxReceiveMessageLength?: number
  maxSendMessageLength?: number
}

/**
 * Configuration for the wire-level shield filter. Mirrors the Rust
 * `ShieldConfig` shape; the JS layer constructs it from `ShieldMiddleware`
 * options at boot and hands it off to `HyperServer.configureShield`.
 */

export interface NapiShieldConfig {
  pathTraversal: boolean
  paramPollution: boolean
}

/**
 * Configuration for the wire-level rate limiter. `windowSecs` is the size
 * of the fixed window in seconds; `max` is the request budget per key
 * (resolved client IP) per window.
 */

export interface NapiRateLimitConfig {
  max: number
  windowSecs: number
}

/**
 * The limit of one body parser and the content types it claims. `limit` is
 * in bytes; an omitted field keeps the default.
 */

export interface NapiBodyLimit {
  limit?: number
  types?: Array<string>
}

/**
 * Request-body limits per content type, the body parser's sections. Each
 * omitted section keeps the `@adonisjs/bodyparser` default: json, form and
 * raw (`text/*`) 1 MB, multipart 20 MB. A content type no section claims
 * gets the raw limit.
 */

export interface NapiBodyLimits {
  json?: NapiBodyLimit
  form?: NapiBodyLimit
  raw?: NapiBodyLimit
  multipart?: NapiMultipartLimit
}

/**
 * The multipart section: its size limit and types, and how many fields
 * and files a body may carry (default 1000 each), enforced while the body
 * is parsed.
 */

export interface NapiMultipartLimit {
  limit?: number
  types?: Array<string>
  maxFields?: number
  maxFiles?: number
}

/**
 * Timeouts (milliseconds) and the connection cap, named after the Node
 * `http.Server` settings an Adonis app configures. `0` disables a bound;
 * an omitted field keeps the default: `headersTimeout` 60 000,
 * `requestTimeout` 300 000, `keepAliveTimeout` 5 000, `maxConnections`
 * 10 000.
 */

export interface NapiConnectionConfig {
  headersTimeout?: number
  requestTimeout?: number
  keepAliveTimeout?: number
  maxConnections?: number
}

/** Limits of every WebSocket connection. Omitted fields keep their default. */

export interface NapiWebSocketConfig {
  /** Largest incoming frame payload, bytes. Default 1 MiB. */
  maxFrameSize?: number
  /** Largest incoming message, bytes. Default 1 MiB. */
  maxMessageSize?: number
  /**
   * Silence before the connection is closed, ms; a ping goes out at half.
   * `0` never closes. Default 60 000.
   */
  idleTimeout?: number
  /**
   * Bytes allowed to wait for a slow client, and for JavaScript, per
   * connection. Default 4 MiB.
   */
  maxBufferedBytes?: number
  /**
   * Browser origins allowed to connect (`https://app.example.com`), or
   * `["*"]` for any. Omitted: same origin as the request's `Host` only.
   */
  allowedOrigins?: Array<string>
}

/** What a socket reports: a message (`text` or `binary`) or its close. */

export interface NapiWebSocketEvent {
  id: string
  /** `message` or `close`. */
  kind: string
  text?: string
  binary?: Uint8Array
  code?: number
  reason?: string
}

/** What `graphqlParse` runs and how far it may expand. */

export interface GraphqlParseOptions {
  /** The operation to run, as the request's `operationName`. */
  operationName?: string
  /** Deepest field nesting allowed (default 12). */
  maxDepth?: number
  /** Most fields — and most fragment expansions — allowed (default 1000). */
  maxComplexity?: number
  /** Most validation errors collected before the parse stops (default 100). */
  maxErrors?: number
}

/**
 * NAPI-exposed event bus.
 * Uses shared Tokio runtime (no per-instance runtime).
 */

export declare class EventBus {
  constructor(requestHandlerTimeoutMs?: number | undefined | null)
  /**
   * Emit an event (async — does NOT block Node.js thread).
   *
   * `correlation_id` is carried on the envelope, out of band: the payload is
   * the caller's and is delivered as it was given. Without one the event
   * starts its own chain (its id), as `Event::new` does.
   */
  emit(name: string, data: string, correlationId?: string | undefined | null): Promise<string>
  /**
   * Subscribe to events matching a pattern. Callback receives event JSON string.
   * Returns subscription ID.
   *
   * NOTE: This is `pub fn` (sync) — napi-rs cannot make `async fn` capture
   * `JsFunction` because JsFunction isn't Send. The block_on here runs on the
   * JS thread (no async context above), so it doesn't deadlock the runtime.
   */
  subscribe(pattern: string, callback: (eventJson: string) => void): number
  /** Unsubscribe by subscription ID. */
  unsubscribe(subId: number): Promise<void>
  /**
   * Drop every subscription and request handler.
   *
   * The shutdown path: once it resolves, no JavaScript callback is held by
   * the bus any more.
   */
  clear(): Promise<void>
  /** Register a request handler. */
  onRequest(
    name: string,
    callback: (
      eventJson: string,
      reply: (response: string) => void,
      fail: (message: string) => void,
    ) => void,
  ): void
  /**
   * Send a request and get a response (async with timeout).
   *
   * `correlation_id` rides on the envelope, as for [`EventBus::emit`].
   */
  request(
    name: string,
    data: string,
    timeoutMs?: number | undefined | null,
    correlationId?: string | undefined | null,
  ): Promise<string>
  /**
   * Whether any subscription is registered. Synchronous and lock-free: an
   * emitter asks it per event to skip a bus round trip nobody would hear.
   */
  hasSubscribers(): boolean
  /** Check if a pattern matches an event name (wildcard matching via Rust). */
  matchesWildcard(pattern: string, eventName: string): boolean
  /** Get subscription count. */
  subscriptionCount(): Promise<number>
}

/** NAPI-exposed Hyper HTTP server. */

export declare class HyperServer {
  /**
   * `host` is the bind address: an IPv4 or IPv6 literal (`0.0.0.0` or `::`
   * to accept from every interface, a bracketed `[::1]` too) or the
   * `localhost` alias. Omitted → loopback only, the safe default for a dev
   * machine.
   */
  constructor(port?: number | undefined | null, host?: string | undefined | null)
  /**
   * Register the request handler: called with the request id, the head
   * (see `RequestPayload`), the body and the multipart payload (or
   * `undefined`). It answers with `respond(id, ...)`, or `failRequest(id)`
   * when it cannot.
   *
   * The handler's own promise is not awaited here: a promise costs two
   * closures created per request, and a second trip through the threadsafe
   * function to hand its value back. One `respond` call carries the answer.
   */
  onNativeRequest(
    callback: (id: number, head: string, body: string, multipart: unknown) => void,
  ): void
  /**
   * Answer the request `id`: the status, the headers (names and values
   * alternating, NUL-separated), the body, and the stream or WebSocket the
   * answer opens. `false` when nothing waits for it any more: the client
   * disconnected, or the request was answered already.
   *
   * With a `stream_id`, `body` is ignored and the response is fed from the
   * matching entry in the `StreamRegistry`; the handler must have called
   * `registerStream` with that id before answering, otherwise the response
   * collapses to a 500 (E_STREAM_UNKNOWN).
   */
  respond(
    id: number,
    status: number,
    headers: string,
    body: string,
    streamId?: string | undefined | null,
    websocketId?: string | undefined | null,
  ): boolean
  /** The handler could not answer the request `id`: it is answered 500. */
  failRequest(id: number): void
  /**
   * Register the gRPC handler. From `listen()` on, `application/grpc`
   * requests on this port are gRPC calls handed to it; without it they stay
   * HTTP requests. Must be called BEFORE `listen()`.
   *
   * A rejected promise is answered `INTERNAL`, with nothing of the error
   * sent to the client. `limits` bounds the request and reply messages;
   * a request is read, and refused, before the handler is called.
   */
  onGrpc(
    callback: (arg: NapiGrpcCall) => Promise<NapiGrpcReply>,
    limits?: NapiGrpcLimits | undefined | null,
  ): void
  /**
   * Register the function told, with its `id`, about a gRPC call the
   * client gave up on — a reset stream or a closed connection — before the
   * handler answered. A cancel can reach JavaScript before its call does.
   */
  onGrpcCancel(callback: (arg: number) => void): void
  /**
   * Configure the trusted proxies used by `request.ip` / `request.ips`
   * resolution. Must be called BEFORE `listen()`. Entries are addresses,
   * CIDR ranges (IPv4 or IPv6), IPv4 netmask ranges, the named ranges
   * `loopback` / `linklocal` / `uniquelocal`, or `"*"` (trust every hop).
   * Empty list (the default) = `X-Forwarded-For` ignored, the socket peer
   * is the client. Throws on an entry that is none of these.
   */
  configureTrustedProxies(cidrs: Array<string>): void
  /**
   * Configure the request-body limits, applied while the body is read:
   * nothing past a limit is kept, and the request reaches JS without its
   * body and with `bodyTooLarge` set, for the body parser to answer 413
   * once the route is known. Must be called BEFORE `listen()`.
   */
  configureBodyLimits(config: NapiBodyLimits): void
  /**
   * Configure the header / body / keep-alive timeouts and the connection
   * cap. Must be called BEFORE `listen()`.
   */
  configureConnections(config: NapiConnectionConfig): void
  /**
   * Install (or replace) the wire-level rate limiter. Pass `None` to
   * disable. Must be called BEFORE `listen()`.
   */
  configureRateLimit(config?: NapiRateLimitConfig | undefined | null): void
  /**
   * Configure the wire-level security shield. Must be called BEFORE
   * `listen()` — the configuration is captured into the security filter
   * when the server starts. Calling after `listen()` has no effect.
   */
  configureShield(config: NapiShieldConfig): void
  /**
   * Load the native half of a package's middleware from its binary, and ask
   * it before JavaScript. Must be called BEFORE `listen()`. Throws, with the
   * reason, when the file is not a module this server can run.
   */
  loadModule(file: string, config: string): void
  /** Start the HTTP server. */
  listen(): Promise<void>
  /** Get the actual bound port. */
  port(): Promise<number>
  /**
   * Shut down the server and release the handles that keep the host's event
   * loop alive.
   *
   * `listen()` registers the JS callback as a `ThreadsafeFunction` (which
   * holds a libuv ref so `ream start` stays alive). Three `Arc` clones of the
   * request handler capture it: this struct's `self.handler`, the inner
   * `ReamServer.handler`, and the accept-loop task's clone. ALL three must
   * drop for napi-rs to release the tsfn on `Drop` (refcount → 0). The old
   * `close()` only signalled shutdown, leaving every clone alive — so an
   * in-process host (test harness) leaked the handle and never drained.
   */
  close(): Promise<void>
  /**
   * Reserve a slot in the stream registry. Returns `false` if the id
   * already exists (caller picked a colliding UUID). Always returns
   * before `listen()` need have run.
   */
  registerStream(streamId: string): Promise<boolean>
  /**
   * Push a chunk onto a registered stream. Returns `false` when the
   * stream has already finished (receiver dropped — client gone or
   * `closeStream` called) so the caller can bail out of its push
   * loop. Backpressure is handled silently: a full buffer drops the
   * frame rather than awaiting — SSE is fire-and-forget by design.
   */
  writeStream(streamId: string, chunk: string): Promise<boolean>
  /**
   * Push the same chunk onto several streams in one crossing. Returns the
   * positions in `streamIds` that did not take it, for the reasons
   * `writeStream` answers `false`: an empty array means all of them did.
   *
   * Synchronous, so two calls reach a stream in the order they were made.
   * It never waits for a client: a full buffer drops the frame.
   */
  writeStreams(streamIds: Array<string>, chunk: string): Array<number>
  /**
   * Push a BINARY chunk onto a registered stream, waiting for room.
   *
   * The counterpart of [`write_stream`](Self::write_stream) for a body the
   * client reassembles — a file, an export, an archive. Two differences,
   * both required there and both wrong for SSE:
   *
   * * it takes bytes, not a `String`, so a payload that is not valid UTF-8
   *   survives the crossing intact;
   * * it AWAITS when the channel is full instead of dropping the frame, so
   *   a slow client slows the producer rather than silently receiving a
   *   truncated file.
   *
   * Returns `false` when the receiver is gone (client disconnected or the
   * stream was closed), so the caller can stop reading its source.
   */
  writeStreamBytes(streamId: string, chunk: Uint8Array): Promise<boolean>
  /**
   * Close a stream from the server side. The matching response body
   * finishes cleanly (hyper writes the final chunk + `0\r\n\r\n` for
   * HTTP/1.1 chunked encoding). Idempotent.
   */
  closeStream(streamId: string): Promise<boolean>
  /**
   * Install a one-shot callback fired the moment the matching stream
   * receiver is dropped — i.e. the client disconnected or
   * `closeStream` was called. Used by the JS SDK to drop subscription
   * bookkeeping when an SSE viewer leaves.
   *
   * The callback runs on the libuv loop via the threadsafe-function
   * machinery, so JS code in the callback uses regular await /
   * reentrant container calls without crossing-thread surprises.
   */
  onStreamDisconnect(streamId: string, callback: (streamId: string) => void): void
  /** Limits of every WebSocket connection. Must be called BEFORE `listen()`. */
  configureWebSockets(config: NapiWebSocketConfig): void
  /**
   * Register the callback told about every message and every close.
   * A message's bytes count against its socket's budget until this
   * callback has been called with it.
   */
  onWebSocketEvent(callback: (arg: NapiWebSocketEvent) => void): void
  /** Reserve a socket ahead of answering 101. `false` when the id is taken. */
  registerWebSocket(id: string): boolean
  /** Forget a socket whose 101 will not be sent. */
  discardWebSocket(id: string): void
  /**
   * Queue a text message. Returns the bytes now waiting for the client,
   * `-1` when the socket is closed or closing, `-2` when this message
   * would pass `maxBufferedBytes` — the socket is then closed with 1013.
   */
  webSocketSendText(id: string, text: string): number
  /** Queue a binary message; same answer as `webSocketSendText`. */
  webSocketSendBinary(id: string, data: Uint8Array): number
  /** Bytes waiting for the client, `-1` for an unknown socket. */
  webSocketBufferedAmount(id: string): number
  /**
   * Start the closing handshake after what is queued. `false` when the
   * socket is unknown or already closing. Throws on a code a close frame
   * may not carry (RFC 6455 §7.4) or a reason over 123 bytes.
   */
  webSocketClose(
    id: string,
    code?: number | undefined | null,
    reason?: string | undefined | null,
  ): boolean
}

/**
 * Scheduler instance exposed to TypeScript.
 *
 * Usage (from TS):
 * ```ignore
 * const scheduler = new RustScheduler();
 * scheduler.register('cleanup', '0 *\/5 * * *', (payload) => { ... });
 * scheduler.start();
 * // later
 * scheduler.stop();
 * ```
 */

export declare class RustScheduler {
  constructor()
  /**
   * Register a task. `cronExpr` is a standard 5-field cron expression,
   * read in `timezone` (an IANA name) or in UTC when it is omitted.
   *
   * Throws with `DUPLICATE_TASK` if `name` already exists,
   * `INVALID_CRON` if the expression is malformed, or `INVALID_TIMEZONE`
   * if the zone is unknown.
   */
  register(
    name: string,
    cronExpr: string,
    callback: (invocation: { taskName: string; scheduledForMs: number }) => void,
    timezone?: string | undefined | null,
  ): void
  /** Remove a task. Idempotent — unknown names are not an error. */
  unregister(name: string): void
  /** Launch the tick loop on the shared Tokio runtime. Idempotent. */
  start(): void
  /** Cancel the tick loop. Safe to call even if not running. */
  stop(): void
  /** Return the next fire time in ms epoch, or `null` if the task is unknown. */
  nextRun(name: string): number | null
}

/** Constant-time string comparison. */

export declare function constantTimeEq(a: string, b: string): boolean

/** HMAC-SHA256 sign. Returns base64url signature. */

export declare function hmacSign(data: string, secret: string): string

/** HMAC-SHA256 verify (constant-time). */

export declare function hmacVerify(data: string, signature: string, secret: string): boolean

/** Generate cryptographically secure random bytes as base64url. */

export declare function randomBytesBase64(len: number): string

/** Generate cryptographically secure random bytes as hex. */

export declare function randomHex(len: number): string

/**
 * Parse a GraphQL query using the Rust graphql-parser crate.
 * Returns JSON: { operation_type, operation_name, fields, variables,
 * type_names, type_conditions, errors }.
 * Invalid queries are rejected here — they never reach the TypeScript resolver layer.
 *
 * The limits are applied while fragments are expanded, so a small document
 * of nested spreads cannot build a tree of millions of fields first, and the
 * errors stop at `maxErrors`.
 */

export declare function graphqlParse(
  query: string,
  options?: GraphqlParseOptions | undefined | null,
): string

/** Validate a GraphQL query string. Returns JSON array of error strings (empty = valid). */

export declare function graphqlValidate(query: string): string

/**
 * Extract the types of a GraphQL SDL schema.
 * Returns JSON: `{ "Type": { kind, fields: { "field": { type, named_type,
 * args: { "argName": { type, named_type, required, default_value } } } },
 * interfaces, members } }` — what the TypeScript engine checks every
 * selection against, coerces argument values with and reads a resolver's
 * result by. Throws when the SDL does not parse or names a type it does not
 * declare.
 */

export declare function graphqlSchemaTypes(sdl: string): string
