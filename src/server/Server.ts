/**
 * Server — manages HTTP server middleware, error handler, and router.
 *
 * Like AdonisJS Server class:
 * - server.use([() => import('#middleware/...')]) — lazy class middleware
 * - server.errorHandler(() => import('#exceptions/handler.js')) — custom exception handler
 */

import type { Container } from '../container/Container.js'
import { hotReloadCount } from '../dev/hmr.js'
import {
  E_MIDDLEWARE_ENTRY,
  E_SERVER_GRPC_ALREADY_SET,
  E_SERVER_GRPC_INVALID_LIMIT,
} from '../errors/codes.js'
import type { ExceptionHandler } from '../http/Exception.js'
import type { HttpContext } from '../http/HttpContext.js'
import type { MiddlewareFunction } from '../middleware/Pipeline.js'
import type { Router } from '../router/Router.js'

/**
 * A middleware class with a handle method. The optional third argument carries
 * per-route configuration passed through a named-middleware factory (AdonisJS
 * `handle(ctx, next, args)`).
 */
export interface MiddlewareClass {
  handle(ctx: HttpContext, next: () => Promise<void>, args?: unknown): Promise<void> | void
}

/** Lazy import returning a module with a default export. */
export type LazyImport<T> = () => Promise<{ default: T }>

// `never[]` accepts every constructor shape: parameters are contravariant, so a
// rest of `never` is assignable from any concrete list. No `any` needed.
export type ErrorHandlerClass = new (...args: never[]) => ExceptionHandler

export interface MiddlewareClassConstructor {
  new (...args: never[]): MiddlewareClass
  /** The part of this middleware the server can run before JavaScript: {@link NativeHalf}. */
  native?(container: Container): Promise<NativeHalf | undefined>
}

/**
 * The part of a server middleware that runs in Rust, before JavaScript.
 *
 * A package that refuses requests in its own engine can name it here: when its
 * middleware is the FIRST of `server.use()`, the native server asks the engine
 * directly, and a request refused there never reaches JavaScript. A request it
 * lets through goes through the whole middleware as usual, `handle()`
 * included, so this is a shortcut and never the only check.
 *
 * No AdonisJS counterpart: its server is Node's, with nothing under it to run
 * a middleware in.
 */
export interface NativeHalf {
  /** Path of the package's `.node` binary, which exports `ream_module`. */
  file: string
  /** What that module starts with, in a format of the package's own. */
  config: string
}

/** What server.use() and router.use() accept: lazy imports or direct functions. */
export type MiddlewareEntry = LazyImport<MiddlewareClassConstructor> | MiddlewareFunction

/** One unary gRPC call, as the native server hands it over. */
export interface GrpcCall {
  /** `/package.Service/Method`, as it arrived. */
  path: string
  /**
   * Request metadata: the request headers, every value of a repeated one in
   * order, names lowercased. Never the client's trailers. A `-bin` value is
   * the base64 text that arrived: this is the HTTP/2 header layer, and the
   * gRPC package that registers the handler decodes it, as a gRPC library's
   * metadata class does over Node's HTTP/2 headers.
   */
  metadata: Record<string, string[]>
  /** The request message, still encoded. */
  message: Uint8Array
  /** Resolved client IP, by the same trusted-proxy rules as `request.ip()`. */
  ip: string
  /**
   * Aborted when the client gives up on the call — resets its stream or
   * closes the connection — before the handler answered.
   */
  signal: AbortSignal
}

/** A reply message, still encoded — or a gRPC status code instead of one. */
export type GrpcReply = { message: Uint8Array } | { code: number; details: string }

export type GrpcHandler = (call: GrpcCall) => Promise<GrpcReply>

/**
 * Message size bounds of the gRPC calls, in bytes; `-1` for none. A request
 * past its bound is refused, `RESOURCE_EXHAUSTED`, before it is read; a reply
 * past its bound is answered `RESOURCE_EXHAUSTED` instead.
 */
export interface GrpcLimits {
  /** Default 4 MiB. */
  maxReceiveMessageLength?: number
  /** Default `-1`: no bound. */
  maxSendMessageLength?: number
}

function checkGrpcLimit(name: string, value: number | undefined): void {
  if (value === undefined || value === -1 || (Number.isSafeInteger(value) && value >= 0)) return
  throw new E_SERVER_GRPC_INVALID_LIMIT([name, String(value)])
}

export class Server {
  #router: Router
  #serverMiddleware: MiddlewareFunction[] = []
  #firstEntry?: MiddlewareEntry
  #errorHandlerImporter?: LazyImport<ErrorHandlerClass>
  #resolvedErrorHandler?: ExceptionHandler
  #trustedProxies: string[] = []
  #grpcHandler?: GrpcHandler
  #grpcLimits: GrpcLimits = {}
  #webSockets = false

  constructor(router: Router) {
    this.#router = router
  }

  /**
   * Configure the trusted proxies. The Rust HyperServer uses them to
   * pre-resolve `request.ip()` / `request.ips()` once per request — JS reads
   * the fields, no CIDR matching in TS.
   *
   * The chain is the socket peer, then the `X-Forwarded-For` entries read
   * right to left; it stops at the first hop that is not a trusted proxy, and
   * its last entry is the client IP. Proxies append what they saw, so the
   * left-most entry — the one a client writes itself — is only reached when
   * every hop after it is trusted. `X-Real-IP` is never read.
   *
   * Entries: addresses or CIDR ranges, IPv4 or IPv6 (`'10.0.0.0/8'`,
   * `'fd00::/8'`), IPv4 netmasks (`'10.0.0.0/255.0.0.0'`), the named ranges
   * `'loopback'`, `'linklocal'`, `'uniquelocal'`, or `'*'` to trust every hop
   * (the left-most entry wins — any client can choose its IP). An entry that is
   * none of these makes the server refuse to start.
   *
   * Empty list (default) is **strict fail-closed**: `X-Forwarded-For` is
   * ignored and only the socket peer is used.
   */
  trustedProxies(cidrs: string[]): this {
    this.#trustedProxies = [...cidrs]
    return this
  }

  /** Read the current trusted-proxy list (consumed by Ignitor at boot). */
  getTrustedProxies(): readonly string[] {
    return this.#trustedProxies
  }

  /**
   * Serve gRPC on the HTTP port. Once a handler is set, a request whose
   * content-type is `application/grpc*` is a gRPC call handed to it — ahead
   * of the router and the middleware, which never see it. The native server
   * still applies its rate limiter and security filter first. Without a
   * handler such a request stays an ordinary HTTP request.
   *
   * No AdonisJS counterpart: it serves on Node's `http.Server`, where gRPC
   * would attach a library of its own. Here the native server owns the
   * socket, so the gRPC branch is part of it, and this is how a package
   * reaches it — `@c9up/neutrino` registers its dispatcher here.
   *
   * One handler per server: a second one throws. Two packages both serving
   * gRPC is a conflict to resolve, not to settle by load order.
   */
  grpc(handler: GrpcHandler, limits: GrpcLimits = {}): this {
    if (this.#grpcHandler) {
      throw new E_SERVER_GRPC_ALREADY_SET()
    }
    checkGrpcLimit('maxReceiveMessageLength', limits.maxReceiveMessageLength)
    checkGrpcLimit('maxSendMessageLength', limits.maxSendMessageLength)
    this.#grpcHandler = handler
    this.#grpcLimits = { ...limits }
    return this
  }

  /** The message bounds given with the gRPC handler (consumed by Ignitor at boot). */
  getGrpcLimits(): GrpcLimits {
    return { ...this.#grpcLimits }
  }

  /** The gRPC handler, if one is set (consumed by Ignitor at boot). */
  getGrpcHandler(): GrpcHandler | undefined {
    return this.#grpcHandler
  }

  /**
   * Register global server middleware.
   * Accepts lazy imports of middleware classes (AdonisJS pattern):
   *   server.use([() => import('#middleware/log_request_middleware.js')])
   */
  use(middleware: MiddlewareEntry[]): this {
    for (const mw of middleware) {
      this.#firstEntry ??= mw
      this.#serverMiddleware.push(resolveMiddlewareEntry(mw))
    }
    return this
  }

  /**
   * Register a custom error handler.
   *   server.errorHandler(() => import('#exceptions/handler.js'))
   */
  errorHandler(handler: LazyImport<ErrorHandlerClass>): this {
    this.#errorHandlerImporter = handler
    return this
  }

  /** Boot — resolve the error handler. Called by Ignitor during ready phase. */
  async boot(): Promise<void> {
    if (this.#errorHandlerImporter) {
      const mod = await this.#errorHandlerImporter()
      const HandlerClass = mod.default
      this.#resolvedErrorHandler = new HandlerClass()
    }
  }

  getServerMiddleware(): MiddlewareFunction[] {
    return [...this.#serverMiddleware]
  }

  /**
   * @internal The native half of the first server middleware, if it has one
   * (read by the Ignitor at boot). Only the first: a request answered natively
   * skips every middleware, so one further down would silence those before it.
   */
  async nativeHalf(container: Container): Promise<NativeHalf | undefined> {
    const entry = this.#firstEntry
    if (entry === undefined || isMiddlewareFunction(entry)) return undefined
    const mod = await entry()
    return mod.default?.native?.(container)
  }

  getErrorHandler(): ExceptionHandler | undefined {
    return this.#resolvedErrorHandler
  }

  /**
   * Whether the server under the application accepts WebSocket connections:
   * `true` once a server holding every WebSocket primitive is listening,
   * `false` before it starts and on a host without them (a test double, an
   * older binary). What a package asks before it offers a WebSocket
   * transport — relay's SignalR negotiate announces WebSockets only then.
   *
   * No AdonisJS counterpart: AdonisJS has no core WebSocket (its `Server`
   * exposes the Node server, `getNodeServer()`, and a package attaches its
   * own). Here the native server owns the socket, so the answer is a yes/no.
   */
  supportsWebSockets(): boolean {
    return this.#webSockets
  }

  /** @internal Set by the Ignitor once it knows what its server can hold. */
  reportWebSocketSupport(supported: boolean): void {
    this.#webSockets = supported
  }

  getRouter(): Router {
    return this.#router
  }
}

/**
 * Convert a MiddlewareEntry (lazy import or function) into a MiddlewareFunction.
 * The imported class is cached on first call; the INSTANCE is resolved through
 * the request's IoC container so `@inject()` constructor dependencies are wired
 * (AdonisJS resolves middleware via the container — a plain `new Class()` gives
 * every injected dependency `undefined`). Falls back to `new Class()` only when
 * no container is present (mock contexts in unit tests).
 */
export function resolveMiddlewareEntry(entry: MiddlewareEntry): MiddlewareFunction {
  // Direct middleware function (2 params: ctx, next)
  if (isMiddlewareFunction(entry)) {
    return entry
  }

  // Lazy import of a middleware class — cache the CLASS on first invocation,
  // then resolve the instance per request through the container (DI). The
  // container's own singleton bindings still cache instances where desired.
  // `importedAt` is the hot-reload count the class was imported at: after a
  // hot swap the cached class is the stale one, so it is imported again, as
  // the kernel does for lazy controllers. In production the count stays 0.
  const lazyImport = entry
  let cachedClass: MiddlewareClassConstructor | undefined
  let importedAt = 0
  return async (ctx: HttpContext, next: () => Promise<void>) => {
    if (!cachedClass || importedAt !== hotReloadCount()) {
      // Dropped first, so a failing re-import does not leave the stale class
      // in place for the next request.
      cachedClass = undefined
      const hotAt = hotReloadCount()
      const mod = await lazyImport()
      if (mod === null || typeof mod !== 'object' || !('default' in mod)) {
        // The zero-arity ambiguity, reported where it can be acted on: a bound
        // or rest-args middleware lands here because it declares no parameters
        // and was read as an import factory.
        throw new E_MIDDLEWARE_ENTRY()
      }
      cachedClass = mod.default
      importedAt = hotAt
    }
    const instance = ctx.containerResolver
      ? await ctx.containerResolver.make<MiddlewareClass>(cachedClass)
      : new cachedClass()
    await instance.handle(ctx, next)
  }
}

/**
 * Turn a middleware entry into a FACTORY `(args?) => MiddlewareFunction`
 * (AdonisJS named-middleware factories). The returned function bakes `args` in
 * and forwards them to the class's `handle(ctx, next, args)`. A plain function
 * middleware ignores `args` (it has no third parameter). Class resolution +
 * caching mirror {@link resolveMiddlewareEntry} (imported once, again after a
 * hot swap, instance via DI).
 */
export function resolveParametrizedMiddlewareEntry(
  entry: MiddlewareEntry,
): (args?: unknown) => MiddlewareFunction {
  if (isMiddlewareFunction(entry)) {
    return () => entry
  }

  const lazyImport = entry
  let cachedClass: MiddlewareClassConstructor | undefined
  let importedAt = 0
  return (args?: unknown): MiddlewareFunction => {
    return async (ctx: HttpContext, next: () => Promise<void>) => {
      if (!cachedClass || importedAt !== hotReloadCount()) {
        cachedClass = undefined
        const hotAt = hotReloadCount()
        const mod = await lazyImport()
        cachedClass = mod.default
        importedAt = hotAt
      }
      const instance = ctx.containerResolver
        ? await ctx.containerResolver.make<MiddlewareClass>(cachedClass)
        : new cachedClass()
      await instance.handle(ctx, next, args)
    }
  }
}

/**
 * Whether an entry is a middleware to run, rather than a module to import.
 *
 * The two are separated by WHERE they are registered, exactly as in AdonisJS:
 * `router.use([...])` takes imports of middleware classes (its own `use()`
 * runs `moduleImporter(one, 'handle')` over every entry), while an inline
 * function goes on a route or group. So this only has to cope with the entries
 * that reach it, and a zero-arity function is an import factory.
 *
 * A middleware that lost its parameters — `handle.bind(this)`, `(...args) =>`
 * — still lands here looking like a factory, which is why the resolver below
 * raises a named error instead of failing somewhere deeper.
 */
function isMiddlewareFunction(entry: MiddlewareEntry): entry is MiddlewareFunction {
  if (typeof entry !== 'function') return false
  // A declared parameter means a middleware: `(ctx)`, `(ctx, next)`.
  if (entry.length > 0) return true
  // Zero declared parameters: an import factory. `router.use()` only takes
  // those, so this is not a guess about which kind an entry is — a closure
  // that reaches here was registered in the wrong place, and the resolver
  // says so rather than running it as a module.
  return false
}
