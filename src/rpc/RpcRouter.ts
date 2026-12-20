/**
 * JSON-RPC 2.0 Router — dispatches RPC method calls to handlers.
 *
 * Same middleware/guard/validate pipeline as REST routes.
 *
 * Usage:
 *   rpc.method('task.validate', handler).guard('jwt').role('cs_member')
 *   rpc.namespace('task', TaskController, ['show', 'update'])  // listed methods, DI-resolved per call
 *   rpc.group({ guard: 'jwt' }, (r) => { r.method('user.find', handler) })
 *   router.ws('/rpc', rpc.webSocket())  // the same methods over a WebSocket
 *
 * @implements MISS-27
 */

import {
  buildSuccess,
  isNotification,
  isRpcShapedError,
  type JsonRpcId,
  parseRequest as parseRpcRequest,
  buildError as rpcError,
} from '@c9up/comet'
import { currentNodeEnv } from '../env/nodeEnv.js'
import {
  E_EMPTY_GATE_REQUIREMENT,
  E_MIDDLEWARE_NOT_FOUND,
  E_RPC_INVALID_METHOD_NAME,
  E_RPC_RESERVED_METHOD_NAME,
  E_RPC_UNKNOWN_CONTROLLER_METHOD,
  E_VALIDATOR_NOT_FOUND,
  E_VALIDATOR_UNUSABLE,
} from '../errors/codes.js'
import type { HttpContext } from '../http/HttpContext.js'
import {
  authenticatedByGuardLevels,
  holdsPermissions,
  holdsRoles,
  isUnauthorizedError,
} from '../http/permissions.js'
import type { WebSocketContext, WebSocketMessage } from '../http/WebSocket.js'
import type { MiddlewareRegistry, RuntimeValidator } from '../middleware/Pipeline.js'
import { composeMiddleware, runValidator } from '../middleware/Pipeline.js'
import { safeJsonParse } from '../utils/safeJsonParse.js'
import { safeStringify } from '../utils/safeStringify.js'

/**
 * JSON-RPC server-error code for a call no guard authenticated: the 401 of an
 * RPC. The client reopens its session.
 */
export const RPC_UNAUTHENTICATED = -32001

/**
 * JSON-RPC server-error code for an authenticated caller whose role or
 * permission is short: the 403 of an RPC. Reopening the session does not help.
 */
export const RPC_FORBIDDEN = -32003

export type RpcHandler = (ctx: HttpContext, params: unknown) => Promise<unknown> | unknown

/**
 * Subset of the IoC container RpcRouter needs: resolve `namespace()` controllers,
 * the shared `'middleware'` registry, and `validator:<name>` schemas.
 */
interface RpcContainer {
  make<T>(target: abstract new (...args: never[]) => T): Promise<T>
  resolve<T>(token: string): Promise<T>
  has(token: string): boolean
}

export interface RpcMethodDefinition {
  name: string
  handler: RpcHandler
  /** Guard levels: the call must be authenticated by a guard EVERY list names. */
  guards: string[][]
  /** Role requirements: the caller needs one role of EACH list. */
  roles: string[][]
  permissions: string[]
  middleware: string[]
  validator?: string
}

export class RpcMethodBuilder {
  #def: RpcMethodDefinition

  constructor(def: RpcMethodDefinition) {
    this.#def = def
  }

  /**
   * Require authentication by one of `guards`. Each call adds a level, as on
   * a route, and so does each enclosing `group({ guards })`. At least one
   * guard must be named: an empty call would add no requirement, so it throws
   * `E_EMPTY_GATE_REQUIREMENT`, as on a route.
   */
  guard(...guards: string[]): this {
    this.#requireNamed(guards, '.guard()')
    this.#def.guards.push([...guards])
    return this
  }

  #requireNamed(names: readonly string[], call: string): void {
    if (names.length === 0) {
      throw new E_EMPTY_GATE_REQUIREMENT([`RPC method '${this.#def.name}'`, call])
    }
  }

  /**
   * Require one of `roles`. Each call adds a requirement, as on a route:
   * `.role('a').role('b')` needs both. At least one role must be named.
   */
  role(...roles: string[]): this {
    this.#requireNamed(roles, '.role()')
    this.#def.roles.push([...roles])
    return this
  }

  /** Require every one of `permissions`. At least one must be named. */
  permission(...permissions: string[]): this {
    this.#requireNamed(permissions, '.permission()')
    this.#def.permissions.push(...permissions)
    return this
  }

  validate(validator: string): this {
    this.#def.validator = validator
    return this
  }

  middleware(...names: string[]): this {
    this.#def.middleware.push(...names)
    return this
  }
}

/**
 * A -32603 whose detail reaches the caller only in development and test: an
 * internal failure's message is where hosts, credentials and queries end up.
 * An allow-list, not "anything but production": an unset `NODE_ENV` (read as
 * `unknown`) or a staging box is not a development one
 * (`src/env/nodeEnv.ts`).
 */
function internalError(detail: string, id: JsonRpcId) {
  const env = currentNodeEnv()
  const shown = env === 'development' || env === 'test'
  return rpcError(-32603, shown ? detail : 'Internal error', id)
}

/**
 * Put an unexpected failure where the operator will find it.
 *
 * The caller reads -32603, with the detail withheld in production, and the
 * call returns normally, so nothing reaches the kernel's exception handler:
 * without this the message, the stack and the method were written nowhere,
 * and in an application whose traffic is all JSON-RPC every unhandled error
 * vanished. Logged through `ctx.logger`, which carries the request's
 * correlation id, at the level an HTTP route's error gets
 * (`ExceptionHandler.getErrorLogLevel`): `error`, or `warn` for a refusal a
 * middleware threw with a 4xx status. Also emitted as `exception`, as the
 * kernel does for a route.
 *
 * Only for what becomes -32603: a JSON-RPC-shaped error (numeric `code`) is
 * an answer the handler chose, not a failure.
 */
function reportFailure(
  ctx: HttpContext,
  error: unknown,
  rpcMethod: string,
  id: JsonRpcId,
  message: string,
): void {
  const status: unknown =
    typeof error === 'object' && error !== null ? Reflect.get(error, 'status') : undefined
  const level = typeof status === 'number' && status >= 400 && status < 500 ? 'warn' : 'error'
  // A report that fails must not take the answer with it: the caller still
  // gets its -32603, and the failure to log goes where the kernel sends its
  // own handler's failures.
  try {
    ctx.logger[level](message, {
      requestId: ctx.id,
      rpcMethod,
      rpcId: id,
      err:
        error instanceof Error
          ? { name: error.name, message: error.message, stack: error.stack }
          : { message: String(error) },
    })
    ctx.events?.emit('exception', {
      id: ctx.id,
      method: ctx.request.method(),
      path: ctx.request.url(),
      rpcMethod,
      error: message,
    })
  } catch (reportError) {
    console.error('RPC failure report failed:', reportError)
  }
}

/** The public method names of a controller instance type. */
export type ControllerMethodName<T> = {
  [K in keyof T]: T[K] extends (...args: never[]) => unknown ? K : never
}[keyof T] &
  string

/**
 * Whether `name` is a plain method of the controller's own class chain.
 * The walk stops before `Object.prototype` and reads descriptors, so
 * neither `toString` nor a getter (whose read would run code) qualifies.
 */
function isControllerMethod(proto: unknown, name: unknown): boolean {
  if (typeof name !== 'string' || name === '' || name === 'constructor') return false
  let current: unknown = proto
  while (typeof current === 'object' && current !== null && current !== Object.prototype) {
    const descriptor = Object.getOwnPropertyDescriptor(current, name)
    if (descriptor) return typeof descriptor.value === 'function'
    current = Object.getPrototypeOf(current)
  }
  return false
}

/**
 * The JSON media types JSON-RPC over HTTP is sent with. None of them is a
 * CORS-safelisted request type, so a foreign page cannot send one without a
 * preflight.
 */
const DEFAULT_CONTENT_TYPES = [
  'application/json',
  'application/json-rpc',
  'application/jsonrequest',
]

/** `Application/JSON; charset=utf-8` → `application/json`. */
function mediaType(contentType: string | undefined): string {
  return (contentType?.split(';')[0] ?? '').trim().toLowerCase()
}

/** Calls a batch may hold; a longer one is refused whole. */
const MAX_BATCH = 50

/**
 * What one JSON-RPC message gets back: `body` to send, or nothing for a
 * notification or an all-notification batch. `status` is the HTTP status the
 * POST endpoint answers with; a WebSocket has none and sends only the body.
 */
interface RpcReply {
  status: number
  body?: unknown
}

export interface RpcWebSocketOptions {
  /**
   * Messages of one socket handled at the same time. A slow method holds one
   * slot; the socket's other messages keep being answered. Default 16.
   */
  maxInFlight?: number
  /**
   * Messages of one socket waiting for a slot. A client that keeps sending
   * past this is not reading its answers: the socket is closed with 1013
   * rather than queue without bound. Default 256.
   */
  maxQueued?: number
}

/** The id of a single reply, `null` for a batch or anything else. */
function replyId(body: unknown): JsonRpcId {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null
  const id: unknown = Reflect.get(body, 'id')
  return typeof id === 'string' || typeof id === 'number' ? id : null
}

/**
 * Write a reply the way its transport writes one, and answer -32603 when it
 * cannot be serialized — a result whose `toJSON` throws used to escape to the
 * kernel as a plain 500, which is not a JSON-RPC answer. The caller gets its
 * id back when the reply is a single one.
 */
function writeReply(ctx: HttpContext, body: unknown, write: (body: unknown) => void): void {
  try {
    write(body)
  } catch (error) {
    const detail = `The reply could not be serialized: ${error instanceof Error ? error.message : String(error)}`
    const id = replyId(body)
    reportFailure(ctx, error, '(reply)', id, detail)
    write(internalError(detail, id))
  }
}

/** `value` when it is a positive integer, `fallback` otherwise. */
function positiveInteger(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isInteger(value) && value > 0 ? value : fallback
}

export interface RpcRouterOptions {
  /**
   * Media types `handle()` accepts a request body under; anything else is
   * answered 415 before the body is read. Default: `application/json`,
   * `application/json-rpc`, `application/jsonrequest`.
   */
  contentTypes?: readonly string[]
}

/**
 * Enforce the method's guards/roles/permissions against the request auth state.
 * Returns the JSON-RPC error code+message to reject with, or undefined when the
 * caller is authorized.
 */
async function checkRpcAuthorization(
  ctx: HttpContext,
  def: RpcMethodDefinition,
): Promise<{ code: number; message: string } | undefined> {
  // A guard list names who may vouch for the call — shared with the route and
  // GraphQL gates. A guard's 401 is a denial here; a crash behind it is not,
  // and propagates to the caller's error path.
  if (def.guards.length > 0) {
    try {
      if (!(await authenticatedByGuardLevels(ctx.auth, def.guards))) {
        return { code: RPC_UNAUTHENTICATED, message: 'Unauthorized' }
      }
    } catch (err) {
      if (isUnauthorizedError(err)) return { code: RPC_UNAUTHENTICATED, message: 'Unauthorized' }
      throw err
    }
  }
  const needsAuth = def.roles.length > 0 || def.permissions.length > 0
  if (needsAuth && !ctx.auth?.isAuthenticated) {
    return { code: RPC_UNAUTHENTICATED, message: 'Unauthorized' }
  }
  // The same reading as the HTTP gate: every requirement, roles at the top
  // level or under `user`.
  if (def.roles.length > 0 && !holdsRoles(ctx.auth, def.roles)) {
    return { code: RPC_FORBIDDEN, message: 'Insufficient role' }
  }
  // A token-authenticated call also needs the token to allow each permission.
  if (def.permissions.length > 0) {
    if (!(await holdsPermissions(ctx.auth, def.permissions))) {
      return { code: RPC_FORBIDDEN, message: 'Insufficient permissions' }
    }
  }
  return undefined
}

export class RpcRouter {
  #methods: Map<string, RpcMethodDefinition> = new Map()
  #groupConfig: { guards: string[][]; roles: string[][]; middleware: string[] } | null = null
  #container?: RpcContainer
  readonly #contentTypes: ReadonlySet<string>

  constructor(options: RpcRouterOptions = {}) {
    this.#contentTypes = new Set(
      (options.contentTypes ?? DEFAULT_CONTENT_TYPES).map((type) => mediaType(type)),
    )
  }

  /**
   * Set the IoC container used to resolve `namespace()` controllers — mirrors
   * `GraphQLEngine.useContainer()` so RPC and GraphQL resolve class handlers the
   * same way (fresh DI per call). Without a container, controllers fall back to
   * `new Controller()`.
   */
  useContainer(container: RpcContainer): void {
    this.#container = container
  }

  /**
   * Register an RPC method. JSON-RPC 2.0 §4 reserves names starting with
   * `rpc.` for the protocol itself, so they are refused here, as an empty
   * name is.
   */
  method(name: string, handler: RpcHandler): RpcMethodBuilder {
    if (typeof name !== 'string' || name === '') {
      throw new E_RPC_INVALID_METHOD_NAME()
    }
    if (name.startsWith('rpc.')) {
      throw new E_RPC_RESERVED_METHOD_NAME([name])
    }
    const def: RpcMethodDefinition = {
      name,
      handler,
      guards: (this.#groupConfig?.guards ?? []).map((level) => [...level]),
      roles: (this.#groupConfig?.roles ?? []).map((oneOf) => [...oneOf]),
      permissions: [],
      middleware: [...(this.#groupConfig?.middleware ?? [])],
    }
    this.#methods.set(name, def)
    return new RpcMethodBuilder(def)
  }

  /**
   * Register the listed methods of a controller as `<prefix>.<method>`.
   *
   * The list is explicit, like a route binding one `[Controller, 'method']`
   * pair: TypeScript `private`/`protected` vanish at runtime, so a namespace
   * that published "every method on the prototype" made helpers the author
   * never meant to expose remotely callable. The type admits only public
   * method names; the runtime check refuses a name with no plain method
   * behind it (a getter, `constructor`, anything from `Object.prototype`).
   */
  namespace<T extends object>(
    prefix: string,
    controller: abstract new (...args: never[]) => T,
    methods: ReadonlyArray<ControllerMethodName<T>>,
  ): void {
    for (const methodName of methods) {
      if (!isControllerMethod(controller.prototype, methodName)) {
        throw new E_RPC_UNKNOWN_CONTROLLER_METHOD([
          `${controller.name} has no method '${String(methodName)}' to expose as an RPC method`,
        ])
      }
    }
    for (const methodName of methods) {
      this.method(`${prefix}.${methodName}`, async (ctx, params) => {
        // Resolve through the container on every call (fresh DI per request,
        // like GraphQLEngine), falling back to a bare `new` when unset.
        // `Reflect.construct`, not `new controller()`: the token may be an
        // abstract class, which the runtime builds happily and `new` refuses.
        const instance: object = this.#container
          ? await this.#container.make(controller)
          : Reflect.construct(controller, [])
        const handler = Reflect.get(instance, methodName)
        if (typeof handler !== 'function') {
          throw new E_RPC_UNKNOWN_CONTROLLER_METHOD([
            `RPC method '${prefix}.${methodName}' is not a function on ${controller.name}`,
          ])
        }
        return handler.call(instance, ctx, params)
      })
    }
  }

  /** Group methods with shared guards/middleware. */
  group(
    config: { guard?: string; guards?: string[]; middleware?: string[] },
    callback: (rpc: RpcRouter) => void,
  ): void {
    const prevConfig = this.#groupConfig
    const level = [...(config.guards ?? []), ...(config.guard ? [config.guard] : [])]
    // `guards: []` reads as a gate and names no guard: refused, as on a route.
    if (config.guards !== undefined && level.length === 0) {
      throw new E_EMPTY_GATE_REQUIREMENT(['RPC group', 'guards: []'])
    }
    // A nested group keeps the enclosing groups' guards and middleware: its
    // own guards are one more level, so an inner group never escapes an
    // outer one.
    this.#groupConfig = {
      guards: [...(prevConfig?.guards ?? []), ...(level.length > 0 ? [level] : [])],
      roles: [...(prevConfig?.roles ?? [])],
      middleware: [...(prevConfig?.middleware ?? []), ...(config.middleware ?? [])],
    }
    // try/finally so a throwing callback can't leave #groupConfig stuck at the
    // group's value and leak its guards/middleware onto sibling registrations.
    try {
      callback(this)
    } finally {
      this.#groupConfig = prevConfig
    }
  }

  /** Handle an incoming JSON-RPC request. */
  async handle(ctx: HttpContext): Promise<void> {
    // A form post, a text/plain body or one with no Content-Type is a CORS
    // simple request: a foreign page sends it with the victim's cookies and
    // no preflight. Refused before the body is read, as JSON-RPC servers
    // answer 415 to anything but JSON.
    if (!this.#contentTypes.has(mediaType(ctx.request.header('content-type')))) {
      ctx.response.status(415).send('')
      return
    }
    // `raw()` stays outside the reply: its 413 is not a parse error.
    const reply = await this.#answer(ctx, ctx.request.raw())
    // A notification, or a batch of nothing but notifications, runs for its
    // side effects and MUST NOT receive a reply (§4.1, §6).
    if (reply.body === undefined) {
      ctx.response.status(204).send('')
      return
    }
    writeReply(ctx, reply.body, (body) => ctx.response.status(reply.status).json(body))
  }

  /**
   * A WebSocket route handler serving the registered methods, one JSON-RPC
   * message (single or batch) per text message, answered on the socket:
   *
   *   router.ws('/rpc', rpc.webSocket()).use(middleware.auth())
   *
   * Every message goes through the path POST uses — the same parse, batch
   * limit, guards, roles, permissions, middleware, validators and error
   * codes — with the HANDSHAKE's context: the auth the upgrade request
   * carried is the auth of every call on the socket, as relay's hubs do. A
   * role taken away while the socket is open counts from the next
   * connection; a `.permission()` gate asks the auth layer on each call.
   *
   * Calls on one socket share that context, as a batch's calls do: per-call
   * state belongs in the handler, not on `ctx`. Up to `maxInFlight` messages
   * run at once and answer as they finish, so replies can come out of order
   * (JSON-RPC matches them by id); the calls of one batch run in order and
   * come back as one reply. A binary message is answered with the -32700 an
   * unparsable POST body gets. The size of a message is bounded by the
   * server (`http.webSocket.maxMessageSize`).
   */
  webSocket(options: RpcWebSocketOptions = {}): (ctx: WebSocketContext) => void {
    const maxInFlight = positiveInteger(options.maxInFlight, 16)
    const maxQueued = positiveInteger(options.maxQueued, 256)
    return (ctx) => {
      const { socket } = ctx
      const waiting: string[] = []
      let running = 0
      const send = (body: unknown): void => {
        writeReply(ctx, body, (reply) => {
          socket.send(safeStringify(reply))
        })
      }
      const drain = (): void => {
        while (running < maxInFlight) {
          const text = waiting.shift()
          if (text === undefined) return
          running++
          this.#answer(ctx, text)
            .then(
              (reply) => {
                if (reply.body !== undefined) send(reply.body)
              },
              (error: unknown) => {
                // #answer maps every failure of a call to its reply; reaching
                // here is a fault of the router itself, still answered.
                const detail = error instanceof Error ? error.message : String(error)
                reportFailure(ctx, error, '(websocket message)', null, detail)
                send(internalError(detail, null))
              },
            )
            .finally(() => {
              running--
              drain()
            })
        }
      }
      socket.on('message', (data: WebSocketMessage, isBinary: boolean) => {
        if (isBinary || typeof data !== 'string') {
          send(rpcError(-32700, 'Parse error', null))
          return
        }
        if (waiting.length >= maxQueued) {
          socket.close(1013, 'Too many JSON-RPC messages waiting')
          return
        }
        waiting.push(data)
        drain()
      })
      socket.on('close', () => {
        // What has not started never will: nobody is left to read it.
        waiting.length = 0
      })
    }
  }

  /**
   * One JSON-RPC message, single or batch, as text: the path POST and the
   * WebSocket share. Parsed here, not through `request.body()`, which turns
   * malformed JSON into `{}` — and §5.1 answers invalid JSON with -32700.
   */
  async #answer(ctx: HttpContext, raw: string): Promise<RpcReply> {
    let body: unknown
    try {
      // Without prototype poisoning: a `__proto__` key in a call's params
      // would swap the prototype of whatever a handler `Object.assign`s it into.
      body = safeJsonParse(raw)
    } catch {
      return { status: 200, body: rpcError(-32700, 'Parse error', null) }
    }

    if (!Array.isArray(body)) {
      const result = await this.#processOne(ctx, body)
      return isNotification(body) ? { status: 204 } : { status: 200, body: result }
    }
    // §6: "If the batch rpc call itself fails to be recognized as an valid
    // JSON or as an Array with at least one value, the response from the
    // Server MUST be a single Response object." An empty batch answered with
    // nothing would tell a client that sent nothing its calls had run.
    if (body.length === 0) {
      return { status: 200, body: rpcError(-32600, 'Invalid Request', null) }
    }
    if (body.length > MAX_BATCH) {
      return { status: 400, body: rpcError(-32600, `Batch too large (max ${MAX_BATCH})`, null) }
    }
    // The calls of a batch share the context (auth state) and run in order.
    // Notifications still run (side effects) but their result is omitted
    // from the reply per JSON-RPC §4.1.
    const results: unknown[] = []
    for (const req of body) {
      const r = await this.#processOne(ctx, req)
      if (!isNotification(req)) results.push(r)
    }
    // An all-notification batch produces no reply at all.
    return results.length === 0 ? { status: 204 } : { status: 200, body: results }
  }

  /**
   * Run the method's declared named middleware (resolved from the shared
   * `'middleware'` registry) onion-style before the handler. Guards/auth
   * middleware deny by THROWING — #processOne maps the throw to a JSON-RPC
   * error. An unknown middleware name is a hard error, never a silent skip.
   * (RPC shares one ctx per batch, so response-writing/short-circuit middleware
   * are unsupported — deny by throwing.)
   */
  async #runMiddleware(ctx: HttpContext, names: string[]): Promise<void> {
    const registry = this.#container?.has('middleware')
      ? await this.#container.resolve<MiddlewareRegistry>('middleware')
      : undefined
    if (!registry) {
      throw new E_MIDDLEWARE_NOT_FOUND([
        `RPC middleware [${names.join(', ')}] is declared but no middleware registry is wired into the RpcRouter.`,
      ])
    }
    const fns = names.map((name) => {
      const mw = registry.get(name)
      if (!mw) {
        throw new E_MIDDLEWARE_NOT_FOUND([`Named middleware '${name}' is not registered.`])
      }
      return mw
    })
    await composeMiddleware(fns)(ctx, async () => {})
  }

  async #processOne(ctx: HttpContext, request: unknown): Promise<unknown> {
    const parsed = parseRpcRequest(request)
    if (!parsed.ok) return parsed.response
    const { method, params, id } = parsed

    const def = this.#methods.get(method)
    if (!def) return rpcError(-32601, 'Method not found', id)

    try {
      const denied = await checkRpcAuthorization(ctx, def)
      if (denied) return rpcError(denied.code, denied.message, id)

      // Run declared named middleware (e.g. guards) — they throw to deny, mapped
      // to a JSON-RPC error by the catch below.
      if (def.middleware.length > 0) {
        await this.#runMiddleware(ctx, def.middleware)
      }

      // Run the declared validator against params. A declared-but-unregistered
      // validator is a hard error — never silently skip validation.
      let effectiveParams = params
      if (def.validator) {
        const token = `validator:${def.validator}`
        if (!this.#container?.has(token)) {
          const detail = `Validator '${def.validator}' is not registered (bind container.singleton('${token}', () => schema)).`
          reportFailure(ctx, new E_VALIDATOR_NOT_FOUND([detail]), method, id, detail)
          return internalError(detail, id)
        }
        const validator = await this.#container.resolve<RuntimeValidator>(token)
        // `runValidator` picks the async result form first — the synchronous
        // one cannot run `unique` / `exists` and throws outright when the schema
        // carries them.
        let outcome: Awaited<ReturnType<typeof runValidator>>
        try {
          outcome = await runValidator(validator, params)
        } catch (err) {
          // Caught here rather than below so a validator's error is never
          // honoured as a domain error: a rule hitting the database throws
          // whatever the driver throws.
          const detail =
            err instanceof E_VALIDATOR_UNUSABLE
              ? `Validator '${def.validator}' exposes no usable validate method.`
              : `Validator '${def.validator}' failed: ${err instanceof Error ? err.message : String(err)}`
          reportFailure(ctx, err, method, id, detail)
          return internalError(detail, id)
        }
        if (!outcome.valid) return rpcError(-32602, 'Invalid params', id, outcome.errors)
        effectiveParams = outcome.data ?? params
      }

      const result = await def.handler(ctx, effectiveParams)
      return buildSuccess(result, id)
    } catch (err) {
      // Honor a JSON-RPC-shaped error thrown by a handler (one carrying a numeric
      // `code`), so handlers can return domain errors — -32004 not-found, -32009
      // conflict, etc. — instead of every throw collapsing to -32603.
      if (isRpcShapedError(err)) {
        const message = typeof err.message === 'string' ? err.message : 'RPC error'
        return rpcError(err.code, message, id, err.data)
      }
      const detail = err instanceof Error ? err.message : 'Internal error'
      reportFailure(ctx, err, method, id, detail)
      return internalError(detail, id)
    }
  }

  /** Get all registered method names. */
  getMethods(): string[] {
    return [...this.#methods.keys()]
  }

  /** Get method definition for introspection. */
  getMethod(name: string): RpcMethodDefinition | undefined {
    return this.#methods.get(name)
  }
}
