/**
 * Fluent Router — AdonisJS-compatible routing with controllers, resources, and groups.
 *
 * @implements FR24, FR25, FR26, FR27, FR28
 */

import {
  E_CANNOT_LOOKUP_ROUTE,
  E_DUPLICATE_ROUTE,
  E_DUPLICATE_ROUTE_NAME,
  E_EMPTY_GATE_REQUIREMENT,
  E_INVALID_CONTROLLER_REFERENCE,
  E_INVALID_RESOURCE_NAME,
  E_INVALID_ROUTE_DOMAIN,
  E_MISSING_ROUTE_NAME,
  E_MISSING_ROUTE_PARAMS,
  E_NO_VIEW_ENGINE,
  E_REAM_INTERNAL,
  E_UNREGISTERED_CONTROLLER,
  E_WEBSOCKET_CONTEXT,
} from '../errors/codes.js'
import { singular, snakeCase } from '../helpers/string.js'
import type { HttpContext } from '../http/HttpContext.js'
import { safeDecodeURIComponent } from '../http/urlDecode.js'
import { isWebSocketContext, type WebSocketContext } from '../http/WebSocket.js'
import type { MiddlewareFunction } from '../middleware/Pipeline.js'
import { E_MISSING_ENCRYPTER_KEY } from '../security/CookieSigner.js'
import type { SignedUrl } from '../security/SignedUrl.js'
import type { LazyImport, MiddlewareClassConstructor, MiddlewareEntry } from '../server/Server.js'
import { resolveMiddlewareEntry, resolveParametrizedMiddlewareEntry } from '../server/Server.js'
import { Macroable } from '../utils/Macroable.js'

/** Options for {@link Router.makeSignedUrl}. */
export interface SignedUrlOptions {
  /** Extra query-string params folded into the signature. */
  qs?: Record<string, string>
  /** Lifetime before the link expires — seconds (number) or a `'30m'`/`'2h'`/`'1d'` string. */
  expiresIn?: string | number
  /** Namespaces the signature so a URL signed for one purpose can't be reused for another. */
  purpose?: string
}

// ─── Types ──────────────────────────────────────────────────

/**
 * A route handler. Whatever it returns is awaited and dropped — the response
 * is written through `ctx.response`.
 *
 * `unknown`, not `Promise<void> | void`: a bare `void` return type accepts a
 * function returning anything, but a UNION containing it does not, so
 * `router.get('/x', () => 'ok')` was a type error for returning a value the
 * kernel already ignores.
 */
export type RouteHandlerFunction = (ctx: HttpContext) => unknown

/**
 * Controller tuple: [ControllerClass, 'methodName'].
 * Constructor params are resolved by the IoC container, not by TypeScript —
 * same pattern as AdonisJS (@poppinss/utils Constructor type).
 *
 * `never[]` rather than `any[]`: parameters are contravariant, so a rest of
 * `never` accepts EVERY concrete parameter list. The claim that this needed
 * `any` was simply untrue.
 */
export type ControllerAction = [target: AnyConstructor, method: string]

/** Any class, whatever its constructor takes. */
export type AnyConstructor = new (...args: never[]) => unknown

/** Any controller class (derived from {@link ControllerAction} — no fresh `any`). */
export type ControllerConstructor = ControllerAction[0]

/** A lazy controller import: `() => import('#controllers/users_controller.js')`. */
export type LazyControllerImport = () => Promise<{ default: ControllerConstructor }>

/** Lazy controller tuple: [() => import(...), 'methodName']. */
export type LazyControllerAction = [loader: LazyControllerImport, method: string]

/**
 * A route handler is a closure, a controller tuple, a lazy-import tuple, or a
 * magic string reference `'ControllerName.method'` resolved through the
 * router's controller registry ({@link Router.controllers}).
 */
export type RouteHandler = RouteHandlerFunction | ControllerAction | LazyControllerAction | string

/** A WebSocket route's handler: the handshake's context, with its socket. */
export type WebSocketRouteHandlerFunction = (ctx: WebSocketContext) => unknown

/**
 * What {@link Router.ws} takes: a closure on the socket's context, or a
 * controller method (which receives the same context, `socket` included).
 */
export type WebSocketRouteHandler =
  WebSocketRouteHandlerFunction | ControllerAction | LazyControllerAction | string

/**
 * Param matcher — a bare RegExp, or the AdonisJS `{ match, cast }` shape.
 *
 * `cast` turns the captured string into the value the handler wants, so
 * `where('id', matchers.number())` gives `params.id` as a NUMBER. Ream carried
 * only the pattern, so a matched param stayed a string and every controller
 * re-parsed it. `pattern` is ream's older spelling of `match`, still accepted.
 */
export type ParamMatcher =
  | RegExp
  | {
      /** AdonisJS spelling. */
      match?: RegExp
      /** Ream's older spelling of {@link match}. */
      pattern?: RegExp
      /** Casts the captured segment before it reaches `ctx.params`. */
      cast?: (value: string) => unknown
    }

export interface RouteDefinition {
  method: string
  path: string
  handler: RouteHandlerFunction | null
  controller?: { target: AnyConstructor; method: string }
  middleware: string[]
  inlineMiddleware: MiddlewareFunction[]
  /**
   * Guard levels. The request must be authenticated by a guard EVERY list
   * names: a `.guard()` call, a group's `.guard()` and an `@Guard()` decorator
   * each add a list, so a level restricts the guards and never adds one.
   */
  guards: string[][]
  /**
   * Role requirements. The user needs one role of EACH list: a `.role()` call,
   * a group's `.role()` and each role of an `@Role()` decorator add a list, so
   * every level restricts access and none widens it.
   */
  roles: string[][]
  /** Permissions: the user needs every one. */
  permissions: string[]
  validators: string[]
  name?: string
  version?: string
  domain?: string
  matchers: Record<string, ParamMatcher>
  deprecates?: { version: string; sunset?: string }
  /**
   * Soft-delete flag (AdonisJS `route.markAsDeleted()`). A resource's
   * `.only()`/`.except()`/`.apiOnly()` mark filtered-out routes deleted rather
   * than splicing them, so the builder chain stays intact. Deleted routes are
   * skipped by the match index and `getRoutes()`.
   */
  deleted?: boolean
  /**
   * Lazily-imported controller (from a `[() => import(...), 'method']` tuple or
   * a resolved string reference). The HttpKernel awaits the loader on first
   * request and promotes it to {@link controller}, so @Guard metadata + DI
   * resolution flow through the normal controller path.
   */
  lazyController?: { loader: LazyControllerImport; method: string }
  /**
   * Unresolved `'ControllerName.method'` string reference. Resolved to
   * {@link lazyController} against the router's controller registry when the
   * route index is (re)built — a reference to an unregistered controller is a
   * hard error there.
   */
  stringRef?: { controller: string; method: string }
  /**
   * A WebSocket route ({@link Router.ws}): its handler runs once the
   * handshake has passed the middleware and guards, with the socket on the
   * context. A plain request to it is answered 426.
   */
  websocket?: boolean
}

/**
 * Distinguish a lazy-import loader from a controller class in a handler tuple.
 * Arrow/plain function loaders (`() => import(...)`) have no own `prototype`
 * property; class constructors do.
 */
function isLazyControllerLoader(
  first: ControllerConstructor | LazyControllerImport,
): first is LazyControllerImport {
  return !('prototype' in first)
}

/** Build a route definition from a method, path, and handler. */
function makeDefinition(method: string, path: string, handler: RouteHandler): RouteDefinition {
  const def: RouteDefinition = {
    method: method.toUpperCase(),
    path,
    handler: null,
    middleware: [],
    inlineMiddleware: [],
    guards: [],
    roles: [],
    permissions: [],
    validators: [],
    matchers: {},
  }

  if (typeof handler === 'string') {
    // Magic string reference 'ControllerName.method' — split on the LAST dot so
    // controller names may themselves be dotted; resolved at #buildIndex time.
    const dot = handler.lastIndexOf('.')
    if (dot <= 0 || dot === handler.length - 1) {
      throw new E_INVALID_CONTROLLER_REFERENCE([handler])
    }
    def.stringRef = { controller: handler.slice(0, dot), method: handler.slice(dot + 1) }
  } else if (Array.isArray(handler)) {
    const [first, methodName] = handler
    if (isLazyControllerLoader(first)) {
      def.lazyController = { loader: first, method: methodName }
    } else {
      def.controller = { target: first, method: methodName }
    }
  } else {
    def.handler = handler
  }

  return def
}

/**
 * Matched route parameters.
 *
 * A named `:param` is a string; the catch-all `*` is the ARRAY of segments it
 * swallowed, as AdonisJS hands it (`@poppinss/matchit`, and the route types it
 * generates say `'*': ParamValue[]`).
 */
export type MatchedParams = Record<string, string | string[]>

/**
 * The index key of WebSocket routes. Not an HTTP method — a request never
 * carries it — so no request reaches a WebSocket route by its method alone.
 */
const WEBSOCKET_INDEX = 'WEBSOCKET'

export interface MatchResult {
  route: RouteDefinition
  params: MatchedParams
  /**
   * The values a parameterised domain captured from the host —
   * `{ tenant: 'acme' }` for `:tenant.app.test` on `acme.app.test`. Empty for
   * an exact or wildcard domain, and for a route without one.
   */
  subdomains: Record<string, string>
}

// ─── Matchers ───────────────────────────────────────────────

export const matchers = {
  /** Match numeric params only, and hand the handler a number. */
  number(): ParamMatcher {
    return { match: /^\d+$/, cast: (value) => Number(value) }
  },
  /** Match UUID v4 params only. */
  uuid(): ParamMatcher {
    return {
      match: /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      // AdonisJS lowercases it, so a route keyed on the param is stable
      // whatever case the client sent.
      cast: (value) => value.toLowerCase(),
    }
  },
  /** Match slug params only (lowercase alphanumeric + hyphens). */
  slug(): ParamMatcher {
    return { match: /^[a-z0-9]+(?:-[a-z0-9]+)*$/ }
  },
}

/**
 * Normalise a param matcher into the internal `{ pattern }` shape.
 *
 * A string matcher (AdonisJS `.where('id', '[0-9]+')`) is compiled to an
 * anchored RegExp. AdonisJS builds `new RegExp(matcher)` unanchored and relies
 * on `matchit`'s per-segment anchoring; ream tests matchers per-segment without
 * that implicit anchoring (and its predefined matchers are already `^…$`), so
 * anchoring here reproduces AdonisJS's *effective* full-segment semantics.
 */
function compileMatcher(matcher: ParamMatcher | RegExp | string): ParamMatcher {
  if (typeof matcher === 'string') return { match: new RegExp(`^(?:${matcher})$`) }
  return matcher instanceof RegExp ? { match: matcher } : matcher
}

/**
 * Run each matcher's `cast` over the params it matched.
 *
 * The wildcard holds several segments, so the cast applies to each of them.
 * A matcher without a cast leaves its param untouched.
 */
function applyCasts(params: MatchedParams, matchers: Record<string, ParamMatcher>): MatchedParams {
  let out: MatchedParams | undefined
  for (const [param, value] of Object.entries(params)) {
    const matcher = matchers[param]
    const cast = matcher instanceof RegExp ? undefined : matcher?.cast
    if (!cast) continue
    out ??= { ...params }
    // The cast's return is the caller's claim about its own param; the router
    // only carries it.
    out[param] = (
      Array.isArray(value) ? value.map((v) => cast(v)) : cast(value)
    ) as MatchedParams[string]
  }
  return out ?? params
}

/** The RegExp a matcher tests with, whichever spelling it used. */
function matcherPattern(matcher: ParamMatcher): RegExp | undefined {
  if (matcher instanceof RegExp) return matcher
  return matcher.match ?? matcher.pattern
}

// ─── RouteBuilder ───────────────────────────────────────────

/**
 * Fluent route builder — mutates the already-registered route definition(s).
 * Backed by an array so a multi-verb `router.route(pattern, ['GET','POST'], …)` returns
 * ONE builder that fans every mutation across all its verbs; the single-verb
 * helpers (`get`/`post`/…) back it with a one-element array.
 */
export class RouteBuilder extends Macroable {
  #routes: RouteDefinition[]

  constructor(routes: RouteDefinition | RouteDefinition[]) {
    super()
    this.#routes = Array.isArray(routes) ? routes : [routes]
  }

  /** Apply `fn` to every backing definition, returning `this` for chaining. */
  #each(fn: (route: RouteDefinition) => void): this {
    for (const route of this.#routes) fn(route)
    return this
  }

  /** The primary definition — accessors read from it (all verbs share pattern/name). */
  #primary(): RouteDefinition {
    const [first] = this.#routes
    if (first === undefined) {
      // A route is constructed with at least one verb, so this cannot happen —
      // and this is where that is stated rather than asserted past.
      throw new E_REAM_INTERNAL(['Route has no definitions'])
    }
    return first
  }

  /** Name this route (for URL generation and redirects). */
  as(name: string): this {
    return this.#each((route) => {
      route.name = name
    })
  }

  /** Prepend a URL prefix to this single route (AdonisJS route-level `prefix`). */
  prefix(prefix: string): this {
    return this.#each((route) => {
      route.path = prefix + route.path
    })
  }

  /**
   * Add named middleware, by the names `router.named()` declared. They run
   * with no arguments: pass arguments with the factory instead,
   * `.use(middleware.auth({ guards: ['web'] }))`.
   */
  middleware(...names: string[]): this {
    return this.#each((route) => {
      route.middleware.push(...names)
    })
  }

  /** Add inline middleware functions. */
  use(...mw: MiddlewareFunction[]): this {
    return this.#each((route) => {
      route.inlineMiddleware.push(...mw)
    })
  }

  /**
   * Require authentication by one of `guards`. Each call adds a level:
   * `.guard('jwt', 'web')` accepts either guard, `.guard('jwt').guard('web')`
   * accepts none (a request is authenticated by one guard), and a group's
   * `.guard()` applies on top of the route's own.
   *
   * At least one guard must be named: `.guard()` throws
   * `E_EMPTY_GATE_REQUIREMENT` when the route is declared. NAMED DEVIATION:
   * upstream's `middleware.auth()` with no guard authenticates with the
   * default guard, and its `auth({ guards: [] })` refuses every request. A
   * rest parameter cannot tell the two apart — `.guard()` and
   * `.guard(...listThatIsEmpty)` are the same call — and reading an empty
   * list as "the default guard" would quietly move a route off the guards its
   * author listed. Refusing at registration is the stricter reading of both,
   * and it is found at boot. It used to add nothing, and the route stayed
   * public.
   */
  guard(...guards: string[]): this {
    requireNamed(guards, '.guard()', this.#routes)
    return this.#each((route) => {
      route.guards.push([...guards])
    })
  }

  /**
   * Require one of `roles`. Each call adds a requirement: `.role('a', 'b')`
   * lets a user with `a` or `b` through, `.role('a').role('b')` needs both,
   * and a group's `.role()` applies on top of the route's own. At least one
   * role must be named, as for {@link RouteBuilder.guard}.
   */
  role(...roles: string[]): this {
    requireNamed(roles, '.role()', this.#routes)
    return this.#each((route) => {
      route.roles.push([...roles])
    })
  }

  /** Require every one of `permissions`. At least one must be named. */
  permission(...permissions: string[]): this {
    requireNamed(permissions, '.permission()', this.#routes)
    return this.#each((route) => {
      route.permissions.push(...permissions)
    })
  }

  /** Add a param constraint — RegExp, predefined matcher, or a string pattern. */
  where(param: string, matcher: ParamMatcher | RegExp | string): this {
    const compiled = compileMatcher(matcher)
    return this.#each((route) => {
      route.matchers[param] = compiled
    })
  }

  /**
   * Validate the request body against a named validator. At request time the
   * kernel resolves the validator from the IoC container under the token
   * `validator:<name>` and runs it after the auth guards and before the handler;
   * a failure short-circuits with `422 E_VALIDATION_ERROR` and the validated,
   * coerced payload is exposed on `ctx.request.validated()`. The same name also
   * feeds the OpenAPI generator's requestBody schema.
   *
   * Register the validator (any object with `validate(data) => { valid, errors,
   * data? }`, e.g. a `@c9up/rune` schema):
   *
   *     container.singleton('validator:createUser', () => schema({ ... }))
   *
   * An unregistered name is a hard error — validation is never silently skipped.
   */
  validate(validator: string): this {
    return this.#each((route) => {
      route.validators.push(validator)
    })
  }

  /** Set API version. */
  version(v: string): this {
    return this.#each((route) => {
      route.version = v
    })
  }

  /** Restrict to a specific domain. */
  domain(d: string): this {
    return this.#each((route) => {
      route.domain = d
    })
  }

  /** Mark as deprecated. */
  deprecates(version: string, options?: { sunset?: string }): this {
    return this.#each((route) => {
      route.deprecates = { version, sunset: options?.sunset }
    })
  }

  /** The route's name, or undefined when unnamed (AdonisJS `route.getName`). */
  getName(): string | undefined {
    return this.#primary().name
  }

  /** The route's URL pattern (AdonisJS `route.getPattern`). */
  getPattern(): string {
    return this.#primary().path
  }

  /** Replace the route's URL pattern (AdonisJS `route.setPattern`). */
  setPattern(pattern: string): this {
    return this.#each((route) => {
      route.path = pattern
    })
  }

  /** Soft-delete this route so it stops matching (AdonisJS `route.markAsDeleted`). */
  markAsDeleted(): this {
    return this.#each((route) => {
      route.deleted = true
    })
  }

  /** True when the route has been soft-deleted (AdonisJS `route.isDeleted`). */
  isDeleted(): boolean {
    return this.#primary().deleted === true
  }

  /** @internal Get the underlying (primary) definition. */
  getDefinition(): RouteDefinition {
    return this.#primary()
  }

  /**
   * The handler this route dispatches to (AdonisJS `route.getHandler`).
   *
   * Either the inline function or the controller/method pair — a route always
   * has exactly one of the two.
   */
  getHandler(): RouteHandlerFunction | { target: AnyConstructor; method: string } | null {
    const route = this.#primary()
    return route.controller ?? route.handler
  }

  /**
   * Every middleware attached to this route (AdonisJS `route.getMiddleware`).
   *
   * Named entries and inline functions in one list, in the order they run.
   */
  getMiddleware(): Array<string | MiddlewareFunction> {
    const route = this.#primary()
    return [...route.middleware, ...route.inlineMiddleware]
  }

  /**
   * A serialisable description of this route (AdonisJS `route.toJSON`).
   *
   * What a routes-list command or a route-manifest generator reads, and why it
   * carries names rather than the functions themselves.
   */
  toJSON(): {
    name?: string
    pattern: string
    methods: string[]
    handler: RouteHandlerFunction | { target: AnyConstructor; method: string } | null
    middleware: string[]
    domain?: string
    matchers: Record<string, ParamMatcher>
  } {
    const route = this.#primary()
    return {
      ...(route.name === undefined ? {} : { name: route.name }),
      pattern: route.path,
      methods: this.#routes.map((entry) => entry.method),
      handler: this.getHandler(),
      middleware: [...route.middleware],
      ...(route.domain === undefined ? {} : { domain: route.domain }),
      matchers: { ...route.matchers },
    }
  }
}

/**
 * Refuse a gate that names nothing: `.guard()`, `.role(...roles)` with a list
 * that came out of configuration empty, `group({ guards: [] })`. Each reads
 * as a requirement and would add none, leaving the routes open to every
 * request with no error and no warning.
 */
function requireNamed(
  names: readonly string[],
  call: string,
  routes: readonly RouteDefinition[],
  owner: 'route' | 'group' = 'route',
): void {
  if (names.length > 0) return
  const listed = routes.slice(0, 3).map((route) => `${route.method} ${route.path}`)
  if (routes.length > listed.length) listed.push('…')
  const where =
    owner === 'route'
      ? (listed[0] ?? 'route')
      : `route group (${listed.length > 0 ? listed.join(', ') : 'no route'})`
  throw new E_EMPTY_GATE_REQUIREMENT([where, call])
}

// ─── GroupBuilder ───────────────────────────────────────────

/** Fluent group builder — returned by router.group(callback). */
export class GroupBuilder extends Macroable {
  #routes: RouteDefinition[]

  constructor(routes: RouteDefinition[]) {
    super()
    this.#routes = routes
  }

  /**
   * The routes this group wraps (AdonisJS `group.routes`).
   *
   * Read-only view: a group applies to its members, it does not hand out the
   * backing array for someone else to splice.
   */
  get routes(): readonly RouteDefinition[] {
    return [...this.#routes]
  }

  /** Set URL prefix for all routes in the group. */
  prefix(p: string): this {
    for (const route of this.#routes) {
      route.path = p + route.path
    }
    return this
  }

  /**
   * Add named middleware, by name, to all routes in the group — ahead of the
   * routes' own. Arguments go through the factory: `.use(middleware.auth(args))`.
   */
  middleware(...names: string[]): this {
    for (const route of this.#routes) {
      route.middleware = [...names, ...route.middleware]
    }
    return this
  }

  /** Add inline middleware to all routes in the group. */
  use(...mw: MiddlewareFunction[]): this {
    for (const route of this.#routes) {
      route.inlineMiddleware = [...mw, ...route.inlineMiddleware]
    }
    return this
  }

  /**
   * Require authentication by one of `guards` on all routes in the group, as
   * `group({ guards }, cb)` does. It is a level of its own, checked on top of
   * each route's: a route's `.guard('web')` inside a group's `.guard('jwt')`
   * accepts no request, never either guard. At least one guard must be
   * named, as on a route.
   */
  guard(...guards: string[]): this {
    requireNamed(guards, '.guard()', this.#routes, 'group')
    for (const route of this.#routes) {
      route.guards = [[...guards], ...route.guards]
    }
    return this
  }

  /**
   * Require one of `roles` on all routes in the group, as `group({ roles }, cb)`
   * does. It is a requirement of its own, checked on top of each route's: a
   * route's `.role('editor')` inside a group's `.role('admin')` needs both an
   * editor and an admin role, never either. At least one role must be named.
   */
  role(...roles: string[]): this {
    requireNamed(roles, '.role()', this.#routes, 'group')
    for (const route of this.#routes) {
      route.roles = [[...roles], ...route.roles]
    }
    return this
  }

  /**
   * Require every one of `permissions` on all routes in the group, as
   * `group({ permissions }, cb)` does: they join each route's own, and the user
   * needs all of them. At least one must be named.
   */
  permission(...permissions: string[]): this {
    requireNamed(permissions, '.permission()', this.#routes, 'group')
    for (const route of this.#routes) {
      route.permissions = [...permissions, ...route.permissions]
    }
    return this
  }

  /**
   * Prefix route names for all routes in the group (AdonisJS `group.as`).
   * Every route MUST already be named — prefixing an unnamed route is
   * meaningless, so it throws rather than silently skipping (AdonisJS parity).
   */
  as(namePrefix: string): this {
    for (const route of this.#routes) {
      if (!route.name) {
        throw new E_MISSING_ROUTE_NAME([namePrefix, route.method, route.path])
      }
      route.name = `${namePrefix}.${route.name}`
    }
    return this
  }

  /** Set domain for all routes in the group. */
  domain(d: string): this {
    for (const route of this.#routes) {
      route.domain = d
    }
    return this
  }

  /** Add param matcher to all routes in the group. */
  where(param: string, matcher: ParamMatcher | RegExp | string): this {
    const m = compileMatcher(matcher)
    for (const route of this.#routes) {
      if (!(param in route.matchers)) {
        route.matchers[param] = m
      }
    }
    return this
  }
}

// ─── RouteResource ──────────────────────────────────────────

/** Resourceful action names (AdonisJS resource). */
export type ResourceAction = 'index' | 'create' | 'store' | 'show' | 'edit' | 'update' | 'destroy'

/** Middleware accepted per-action on a resource: a named string or an inline fn. */
type ResourceMiddleware = string | MiddlewareFunction

/**
 * Resourceful route builder — returned by `router.resource()` /
 * `router.shallowResource()` (AdonisJS `RouteResource` parity).
 *
 * Generates the seven RESTful routes (index, create, store, show, edit,
 * update, destroy — `update` registered for both PUT and PATCH) and exposes
 * the fluent filtering/config API: `only`/`except`/`apiOnly`/`params`/`tap`/
 * `where`/`use`/`middleware`/`as`. Nested resources use dot-notation
 * (`posts.comments` → `/posts/:post_id/comments/:id`).
 */
export class RouteResource extends Macroable {
  #resource: string
  #controller: ControllerAction[0]
  #shallow: boolean
  #register: (def: RouteDefinition) => void
  #markDirty: () => void
  /** Resource name → param placeholder (`comments` → `:id`, `posts` → `:post_id`). */
  #params: Record<string, string> = {}
  #baseName: string

  /** The generated routes, in declaration order (AdonisJS `resource.routes`). */
  readonly routes: RouteBuilder[] = []

  constructor(options: {
    resource: string
    controller: ControllerAction[0]
    shallow: boolean
    register: (def: RouteDefinition) => void
    markDirty: () => void
  }) {
    super()
    const resource = options.resource.replace(/^\//, '').replace(/\/$/, '')
    if (!resource) throw new E_INVALID_RESOURCE_NAME([options.resource])
    this.#resource = resource
    this.#controller = options.controller
    this.#shallow = options.shallow
    this.#register = options.register
    this.#markDirty = options.markDirty
    this.#baseName = resource.split('.').map(snakeCase).join('.')
    this.#buildRoutes()
  }

  #createRoute(pattern: string, method: string, action: ResourceAction): void {
    const def = makeDefinition(method, `/${pattern}`, [this.#controller, action])
    def.name = `${this.#baseName}.${action}`
    this.#register(def)
    this.routes.push(new RouteBuilder(def))
  }

  #buildRoutes(): void {
    const segments = this.#resource.split('.')
    const main = segments.pop() ?? this.#resource
    this.#params[main] = ':id'

    const parentPath = segments
      .map((parent) => {
        const param = `:${snakeCase(singular(parent))}_id`
        this.#params[parent] = param
        return `${parent}/${param}`
      })
      .join('/')

    const baseURI = parentPath ? `${parentPath}/${main}` : main
    // Shallow member routes drop the parent prefix — the id alone identifies
    // the record (AdonisJS shallow resources).
    const memberBase = this.#shallow ? main : baseURI

    this.#createRoute(baseURI, 'GET', 'index')
    this.#createRoute(`${baseURI}/create`, 'GET', 'create')
    this.#createRoute(baseURI, 'POST', 'store')
    this.#createRoute(`${memberBase}/:id`, 'GET', 'show')
    this.#createRoute(`${memberBase}/:id/edit`, 'GET', 'edit')
    this.#createRoute(`${memberBase}/:id`, 'PUT', 'update')
    this.#createRoute(`${memberBase}/:id`, 'PATCH', 'update')
    this.#createRoute(`${memberBase}/:id`, 'DELETE', 'destroy')
  }

  /** Routes whose name ends with one of `names` (the action suffix). */
  #matching(names: string[]): RouteBuilder[] {
    return this.routes.filter((route) => {
      const name = route.getName()
      return name !== undefined && names.some((action) => name.endsWith(action))
    })
  }

  /** Keep only the given actions; soft-delete the rest (AdonisJS `only`). */
  only(names: ResourceAction[]): this {
    const keep = new Set(this.#matching(names))
    for (const route of this.routes) if (!keep.has(route)) route.markAsDeleted()
    this.#markDirty()
    return this
  }

  /** Register all actions except the given ones (AdonisJS `except`). */
  except(names: ResourceAction[]): this {
    for (const route of this.#matching(names)) route.markAsDeleted()
    this.#markDirty()
    return this
  }

  /** Drop the form-rendering `create` + `edit` actions (AdonisJS `apiOnly`). */
  apiOnly(): this {
    return this.except(['create', 'edit'])
  }

  /** Constrain a param across every action route (AdonisJS `resource.where`). */
  where(key: string, matcher: ParamMatcher | RegExp | string): this {
    for (const route of this.routes) route.where(key, matcher)
    return this
  }

  /**
   * Configure the resource's routes. `tap(cb)` runs `cb` for every non-deleted
   * route; `tap(actions, cb)` only for routes matching `actions` (AdonisJS `tap`).
   */
  tap(callback: (route: RouteBuilder) => void): this
  tap(actions: ResourceAction | ResourceAction[], callback: (route: RouteBuilder) => void): this
  tap(
    actionsOrCallback: ResourceAction | ResourceAction[] | ((route: RouteBuilder) => void),
    callback?: (route: RouteBuilder) => void,
  ): this {
    if (typeof actionsOrCallback === 'function') {
      for (const route of this.routes) if (!route.isDeleted()) actionsOrCallback(route)
      return this
    }
    const names = Array.isArray(actionsOrCallback) ? actionsOrCallback : [actionsOrCallback]
    if (callback) {
      for (const route of this.#matching(names)) if (!route.isDeleted()) callback(route)
    }
    return this
  }

  /** Rename the `:id` param of one or more resources (AdonisJS `params`). */
  params(resources: Record<string, string>): this {
    for (const [resource, param] of Object.entries(resources)) {
      const existing = this.#params[resource]
      if (!existing) continue
      this.#params[resource] = `:${param}`
      for (const route of this.routes) {
        route.setPattern(
          route.getPattern().replace(`${resource}/${existing}`, `${resource}/:${param}`),
        )
      }
    }
    this.#markDirty()
    return this
  }

  /**
   * Attach middleware to specific actions (or `'*'` for all) — AdonisJS `use`.
   * Named middleware are strings; inline middleware are functions.
   */
  use(
    actions: ResourceAction | ResourceAction[] | '*',
    middleware: ResourceMiddleware | ResourceMiddleware[],
  ): this {
    const list = Array.isArray(middleware) ? middleware : [middleware]
    const apply = (route: RouteBuilder): void => {
      for (const mw of list) {
        if (typeof mw === 'string') route.middleware(mw)
        else route.use(mw)
      }
    }
    if (actions === '*') this.tap(apply)
    else this.tap(actions, apply)
    return this
  }

  /** Alias for {@link RouteResource.use} (AdonisJS `middleware`). */
  middleware(
    actions: ResourceAction | ResourceAction[] | '*',
    middleware: ResourceMiddleware | ResourceMiddleware[],
  ): this {
    return this.use(actions, middleware)
  }

  /**
   * Rename the base of every route name (AdonisJS `as`). `normalizeName`
   * snake_cases the new base by default.
   */
  as(name: string, normalizeName = true): this {
    const newBase = normalizeName ? snakeCase(name) : name
    for (const route of this.routes) {
      const current = route.getName()
      if (current) route.as(current.replace(this.#baseName, newBase))
    }
    this.#baseName = newBase
    this.#markDirty()
    return this
  }
}

// ─── View engine helper ───────────────────────────────────────

interface ViewEngine {
  render(name: string, data?: Record<string, unknown>): Promise<string>
}

function isViewEngine(value: unknown): value is ViewEngine {
  return (
    value !== null &&
    typeof value === 'object' &&
    'render' in value &&
    typeof value.render === 'function'
  )
}

// ─── OnRouteBuilder ─────────────────────────────────────────

/** Builder for on(path).render(view) and on(path).redirect(namedRoute). */
export class OnRouteBuilder {
  #router: Router
  #path: string
  /** The route built by `render`/`redirect`/`redirectToPath`/`setHandler`. */
  #route: RouteBuilder | undefined

  constructor(router: Router, path: string) {
    this.#router = router
    this.#path = path
  }

  /**
   * Render a template with no handler of your own (AdonisJS brisk `render`).
   *
   * Reads the request's `ctx.view` — the per-request renderer the template
   * provider installs. It used to look only in `ctx.store` under `view`, which
   * nothing has ever populated, so this route always threw; the message even
   * named the wrong package. `ctx.store` is still honoured for a host that
   * seeds its own engine there.
   */
  render(view: string, data?: Record<string, unknown>): RouteBuilder {
    this.#route = this.#router.get(this.#path, async (ctx) => {
      const candidate = Reflect.get(Object(ctx), 'view') ?? ctx.store.get('view')
      if (!isViewEngine(candidate)) {
        throw new E_NO_VIEW_ENGINE([this.#path, view])
      }
      const html = await candidate.render(view, data)
      ctx.response.type('text/html; charset=utf-8').send(html)
    })
    return this.#route
  }

  /**
   * Redirect to a NAMED route (AdonisJS brisk `redirect`). Mirrors AdonisJS:
   * the first argument is a route name, not a path — use {@link redirectToPath}
   * for a fixed URL.
   */
  redirect(name: string, params?: Record<string, string>, status = 302): RouteBuilder {
    this.#route = this.#router.get(this.#path, async (ctx) => {
      ctx.response.redirect().status(status).toRoute(name, params)
    })
    return this.#route
  }

  /** Redirect to a fixed path/URL (AdonisJS brisk `redirectToPath`). */
  redirectToPath(target: string, status = 302): RouteBuilder {
    this.#route = this.#router.get(this.#path, async (ctx) => {
      ctx.response.redirect().status(status).toPath(target)
    })
    return this.#route
  }

  /**
   * Register a handler for this path (AdonisJS brisk `setHandler`).
   *
   * The escape hatch from the canned briskness: `render` and `redirect` cover
   * the two common cases, this covers the third without going back through
   * `router.get()`.
   */
  setHandler(handler: RouteHandlerFunction): RouteBuilder {
    this.#route = this.#router.get(this.#path, handler)
    return this.#route
  }

  /**
   * The route the last `render`/`redirect`/`setHandler` created, or
   * `undefined` while none has been called (AdonisJS brisk `route`).
   */
  get route(): RouteBuilder | undefined {
    return this.#route
  }
}

// ─── Router ─────────────────────────────────────────────────

/** Whether the loop that filled `record` set every one of `keys`. */
function hasEvery<K extends string, V>(
  record: Partial<Record<K, V>>,
  keys: readonly K[],
): record is Record<K, V> {
  return keys.every((key) => record[key] !== undefined)
}

/** Main Router. */
export class Router extends Macroable {
  #routes: RouteDefinition[] = []
  #globalMatchers: Record<string, ParamMatcher> = {}
  #routerMiddleware: MiddlewareFunction[] = []
  #namedMiddleware: Map<string, MiddlewareFunction> = new Map()
  /** Controller registry: name → lazy import, for string handler references. */
  #controllers: Map<string, LazyControllerImport> = new Map()
  /** APP_KEY-backed signed-URL helper (injected by the Ignitor when set). */
  #signedUrl?: SignedUrl

  /** Index: static routes by "METHOD:path" for O(1) exact match. */
  #staticIndex: Map<string, RouteDefinition> = new Map()
  /** Index: parametric routes grouped by method. */
  #paramIndex: Map<string, RouteDefinition[]> = new Map()
  /** Index: every domain a route is scoped to, compiled, in registration order. */
  #domains: CompiledDomain[] = []
  /** Index: named routes for O(1) URL generation. */
  #nameIndex: Map<string, RouteDefinition> = new Map()
  /** Whether the index needs rebuilding. */
  #indexDirty = true
  /** The route table `commit()` froze; undefined until then. */
  #committedRoutes?: RouteDefinition[]

  /** Predefined param matchers. */
  readonly matchers = matchers

  // ─── Router-level middleware (like AdonisJS) ──────────────

  /**
   * Register router-level middleware (runs on requests with a matched route).
   *
   *     router.use([() => import('#middleware/auth_middleware.js')])
   *
   * Imports of middleware CLASSES only, as in AdonisJS — its `use()` runs
   * `moduleImporter(one, 'handle')` over every entry, so a closure has no
   * place here. An inline function goes on the route or group instead
   * (`router.get(...).use(fn)`), which is also what removes the ambiguity
   * between a zero-arity closure and an import factory.
   */
  use(middleware: LazyImport<MiddlewareClassConstructor>[]): this {
    for (const mw of middleware) {
      this.#routerMiddleware.push(resolveMiddlewareEntry(mw))
    }
    return this
  }

  /**
   * Register a named middleware collection and return per-name FACTORIES
   * (AdonisJS `defineNamedMiddleware`). Call a factory to bind per-route
   * arguments, then attach the result inline:
   *
   *   export const middleware = router.named({
   *     auth: () => import('#middleware/auth_middleware.js'),
   *   })
   *   router.get('/admin', [AdminController, 'index']).use(middleware.auth({ guards: ['web'] }))
   *
   * A route or group can also name it: `route.middleware('auth')` runs it with
   * no arguments, the factory form is the one that passes `args` to `handle`.
   * The kernel resolves those names when it is built, and a name nothing
   * declares stops the application there (`E_MIDDLEWARE_NOT_FOUND`).
   *
   * NAMED DEVIATION — upstream's `named()` registers nothing and routes only
   * take the factories' results, so a misspelt name cannot compile. ream keeps
   * the by-name form its guides and route listings use, and makes up for the
   * lost compile-time check with the boot-time one.
   */
  named<Name extends string>(
    collection: Record<Name, MiddlewareEntry>,
  ): Record<Name, (args?: unknown) => MiddlewareFunction> {
    // Keyed by the collection's own names, as AdonisJS types it: under
    // `noUncheckedIndexedAccess` a `Record<string, …>` made every
    // `middleware.auth(…)` a possibly-undefined call, and a misspelt name
    // compiled and only failed when the route file ran.
    const factories: Partial<Record<Name, (args?: unknown) => MiddlewareFunction>> = {}
    const names: Name[] = []
    for (const name in collection) {
      if (!Object.hasOwn(collection, name)) continue
      const mw = collection[name]
      // By-name resolution (`route.middleware('auth')`) uses the no-arg form.
      this.#namedMiddleware.set(name, resolveMiddlewareEntry(mw))
      // The returned factory bakes in per-route args for inline `.use()`.
      factories[name] = resolveParametrizedMiddlewareEntry(mw)
      names.push(name)
    }
    if (!hasEvery(factories, names)) {
      // The loop above set one factory per name, so this cannot happen — and
      // this is where that is stated rather than asserted past.
      throw new E_REAM_INTERNAL(['A named middleware factory is missing'])
    }
    return factories
  }

  /**
   * Register controllers for magic string handler references (AdonisJS lazy
   * controller pattern). Each entry maps a controller name to a lazy import:
   *
   *   router.controllers({ UsersController: () => import('#controllers/users_controller.js') })
   *   router.get('/users', 'UsersController.index')
   *
   * The class is imported on first request and resolved through the IoC
   * container (so @inject + @Guard/@Role decorators work). A string reference
   * to a name that was never registered fails loudly when the route index is
   * built.
   */
  controllers(map: Record<string, LazyControllerImport>): this {
    for (const [name, loader] of Object.entries(map)) {
      this.#controllers.set(name, loader)
    }
    this.#indexDirty = true
    return this
  }

  /** Get the router-level middleware stack. */
  getRouterMiddleware(): MiddlewareFunction[] {
    return [...this.#routerMiddleware]
  }

  /** Get a named middleware by name. */
  getNamedMiddleware(name: string): MiddlewareFunction | undefined {
    return this.#namedMiddleware.get(name)
  }

  /** The names `named()` declared. */
  getNamedMiddlewareNames(): string[] {
    return [...this.#namedMiddleware.keys()]
  }

  // ─── Route registration ───────────────────────────────────

  /**
   * Register a route for one verb or several — `route(pattern, methods,
   * handler)`, the AdonisJS argument order. Ream took `(method, path)`, so a
   * call copied from an AdonisJS app registered the pattern as the verb.
   *
   * A multi-verb call returns a single builder that configures every verb.
   */
  route(pattern: string, methods: string | string[], handler: RouteHandler): RouteBuilder {
    const verbs = Array.isArray(methods) ? methods : [methods]
    const defs = verbs.map((verb) => {
      const def = this.#createDefinition(verb, pattern, handler)
      this.#routes.push(def)
      return def
    })
    this.#indexDirty = true
    return new RouteBuilder(defs)
  }

  get(path: string, handler: RouteHandler): RouteBuilder {
    return this.route(path, 'GET', handler)
  }

  post(path: string, handler: RouteHandler): RouteBuilder {
    return this.route(path, 'POST', handler)
  }

  put(path: string, handler: RouteHandler): RouteBuilder {
    return this.route(path, 'PUT', handler)
  }

  patch(path: string, handler: RouteHandler): RouteBuilder {
    return this.route(path, 'PATCH', handler)
  }

  delete(path: string, handler: RouteHandler): RouteBuilder {
    return this.route(path, 'DELETE', handler)
  }

  head(path: string, handler: RouteHandler): RouteBuilder {
    return this.route(path, 'HEAD', handler)
  }

  options(path: string, handler: RouteHandler): RouteBuilder {
    return this.route(path, 'OPTIONS', handler)
  }

  /** Register a route for all HTTP methods. */
  any(path: string, handler: RouteHandler): RouteBuilder {
    return this.route(path, '*', handler)
  }

  /**
   * Register a WebSocket route. NAMED DEVIATION: AdonisJS has no WebSocket in
   * its core, so this follows its routes rather than any upstream API — the
   * route takes `.as()`, `.use()`, `.middleware()`, groups and prefixes like
   * a GET, and those run on the handshake before any socket exists.
   *
   *   router.ws('/chat', ({ socket, auth }) => {
   *     socket.on('message', (data) => socket.send(data))
   *   }).use(middleware.auth())
   */
  ws(path: string, handler: WebSocketRouteHandler): RouteBuilder {
    const routed: RouteHandler =
      typeof handler === 'function'
        ? (ctx: HttpContext) => {
            if (!isWebSocketContext(ctx)) {
              throw new E_WEBSOCKET_CONTEXT([path])
            }
            return handler(ctx)
          }
        : handler
    const builder = this.route(path, 'GET', routed)
    const def = this.#routes.at(-1)
    if (def !== undefined) def.websocket = true
    return builder
  }

  // ─── Resource routes ──────────────────────────────────────

  /**
   * Register resourceful routes for a controller (AdonisJS `resource`).
   *
   * Generates index / create / store / show / edit / update / destroy —
   * `update` for both PUT and PATCH. Returns a {@link RouteResource} for
   * fluent filtering: `.only()`, `.except()`, `.apiOnly()`, `.params()`,
   * `.tap()`, `.where()`, `.use()`, `.as()`.
   *
   * Nested resources use dot-notation (`posts.comments` →
   * `/posts/:post_id/comments/:id`).
   *
   * Usage:
   *   router.resource('posts', PostsController)
   *   router.resource('posts', PostsController).apiOnly()
   */
  resource(path: string, controller: ControllerAction[0]): RouteResource {
    return new RouteResource({
      resource: path,
      controller,
      shallow: false,
      register: (def) => {
        this.#routes.push(def)
        this.#indexDirty = true
      },
      markDirty: () => {
        this.#indexDirty = true
      },
    })
  }

  /**
   * Register a shallow resource (AdonisJS `shallowResource`). Member routes
   * (show/edit/update/destroy) drop the parent prefix, since the record id
   * alone identifies it: `posts.comments` → `/comments/:id` for members but
   * `/posts/:post_id/comments` for the collection.
   */
  shallowResource(path: string, controller: ControllerAction[0]): RouteResource {
    return new RouteResource({
      resource: path,
      controller,
      shallow: true,
      register: (def) => {
        this.#routes.push(def)
        this.#indexDirty = true
      },
      markDirty: () => {
        this.#indexDirty = true
      },
    })
  }

  // ─── Groups ───────────────────────────────────────────────

  /**
   * Create a route group with shared configuration.
   *
   * AdonisJS-style (chainable):
   *   router.group(() => {
   *     router.get('/users', [UsersController, 'index'])
   *   }).prefix('/api').middleware('auth')
   *
   * Legacy-style (config object):
   *   router.group({ prefix: '/api', guards: ['jwt'] }, (r) => {
   *     r.get('/users', handler)
   *   })
   */
  group(callback: () => void): GroupBuilder
  group(
    config: {
      prefix?: string
      middleware?: string[]
      guards?: string[]
      roles?: string[]
      permissions?: string[]
    },
    callback: (router: Router) => void,
  ): void
  group(
    callbackOrConfig:
      | (() => void)
      | {
          prefix?: string
          middleware?: string[]
          guards?: string[]
          roles?: string[]
          permissions?: string[]
        },
    legacyCallback?: (router: Router) => void,
  ): GroupBuilder | undefined {
    if (typeof callbackOrConfig === 'function') {
      // AdonisJS-style: group(() => { ... }).prefix().middleware()
      const snapshot = this.#routes.length
      callbackOrConfig()
      const newRoutes = this.#routes.slice(snapshot)
      return new GroupBuilder(newRoutes)
    }

    // Legacy-style: group({ prefix, guards }, (r) => { ... })
    const config = callbackOrConfig
    const childRouter = new Router()
    legacyCallback?.(childRouter)

    // A list that is given names something: `guards: []` would read as a
    // gate and protect nothing. Leave the key out for no requirement.
    if (config.guards !== undefined) {
      requireNamed(config.guards, 'guards: []', childRouter.#routes, 'group')
    }
    if (config.roles !== undefined) {
      requireNamed(config.roles, 'roles: []', childRouter.#routes, 'group')
    }
    if (config.permissions !== undefined) {
      requireNamed(config.permissions, 'permissions: []', childRouter.#routes, 'group')
    }

    for (const route of childRouter.#routes) {
      this.#routes.push({
        ...route,
        path: (config.prefix ?? '') + route.path,
        middleware: [...(config.middleware ?? []), ...route.middleware],
        // The group's guards are one level on top of the route's own.
        guards: [...(config.guards ? [[...config.guards]] : []), ...route.guards],
        // The group's roles are one requirement on top of the route's own.
        roles: [...(config.roles ? [[...config.roles]] : []), ...route.roles],
        permissions: [...(config.permissions ?? []), ...route.permissions],
      })
    }
    this.#indexDirty = true
  }

  // ─── On (view/redirect shortcuts) ─────────────────────────

  /** Create a view/redirect route shortcut. */
  on(path: string): OnRouteBuilder {
    return new OnRouteBuilder(this, path)
  }

  // ─── Global matchers ──────────────────────────────────────

  /** Set a global param matcher (applied to all routes). Ignored once committed. */
  where(param: string, matcher: ParamMatcher | RegExp | string): this {
    if (this.commited) return this
    this.#globalMatchers[param] = compileMatcher(matcher)
    return this
  }

  // ─── Route matching ───────────────────────────────────────

  /** Build the index if a route changed since the last build. Never once committed. */
  #ensureIndex(): void {
    if (this.#committedRoutes === undefined && this.#indexDirty) this.#buildIndex()
  }

  /** The routes the application answers: the frozen table once committed. */
  #table(): RouteDefinition[] {
    return this.#committedRoutes ?? this.#routes
  }

  /** Build route indexes for fast matching. */
  #buildIndex(): void {
    this.#staticIndex.clear()
    this.#paramIndex.clear()
    this.#nameIndex.clear()
    this.#domains = []

    for (const route of this.#routes) {
      // Soft-deleted routes (resource .only()/.except()/.apiOnly()) never match.
      if (route.deleted) continue
      // Resolve a string handler reference against the controller registry.
      if (route.stringRef && !route.lazyController) {
        const loader = this.#controllers.get(route.stringRef.controller)
        if (!loader) {
          throw new E_UNREGISTERED_CONTROLLER([
            route.method,
            route.path,
            route.stringRef.controller,
            route.stringRef.controller,
          ])
        }
        route.lazyController = { loader, method: route.stringRef.method }
      }
      // Named route index. A duplicate name is refused, as AdonisJS does:
      // `urlFor(name)` can only mean one route, and silently keeping the last
      // one makes every link built from that name point somewhere unintended.
      if (route.name) {
        const existing = this.#nameIndex.get(route.name)
        // Same name on the same PATH is one logical route split across verbs —
        // `route(['PUT','PATCH'], …)` and `resource()`'s `update` both do it,
        // and AdonisJS models those as a single route object. Only a name
        // reused for a DIFFERENT path is the ambiguity worth refusing.
        if (existing && existing.path !== route.path) {
          throw new E_DUPLICATE_ROUTE_NAME([
            route.name,
            existing.method,
            existing.path,
            route.method,
            route.path,
          ])
        }
        this.#nameIndex.set(route.name, route)
      }

      if (route.domain !== undefined) {
        const pattern = route.domain.toLowerCase()
        if (!this.#domains.some((d) => d.pattern === pattern)) {
          this.#domains.push(compileDomain(route.domain))
        }
      }

      const isParam = route.path.includes(':') || route.path.includes('*')
      // A WebSocket route is indexed apart from the GET routes, so a GET and
      // a WebSocket route can share a path: the handshake goes to one, a
      // plain request to the other (see {@link match}).
      const indexMethod = route.websocket === true ? WEBSOCKET_INDEX : route.method

      if (!isParam && !route.domain) {
        // Static route — O(1) exact match
        const key = indexMethod === '*' ? `*:${route.path}` : `${indexMethod}:${route.path}`
        // Refused rather than overwritten, as AdonisJS does. A silent overwrite
        // is how an authenticated endpoint gets shadowed by a later, unguarded
        // one that happens to share its path — with nothing in the logs.
        if (this.#staticIndex.has(key)) {
          throw new E_DUPLICATE_ROUTE([route.websocket === true ? 'WS' : route.method, route.path])
        }
        this.#staticIndex.set(key, route)
      } else {
        // Parametric route — indexed by method
        const methods =
          indexMethod === '*'
            ? ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']
            : [indexMethod]
        for (const m of methods) {
          if (!this.#paramIndex.has(m)) this.#paramIndex.set(m, [])
          this.#paramIndex.get(m)?.push(route)
        }
      }
    }

    this.#indexDirty = false
  }

  /**
   * Find a matching route, extracting :param values and validating matchers.
   *
   * `webSocket` says the request is a WebSocket handshake. NAMED DEVIATION —
   * AdonisJS has no WebSocket route to choose between: here a handshake goes
   * to the WebSocket route of its path when there is one, and a plain GET to
   * the GET route, so one path can serve both — a SignalR hub does, its
   * Server-Sent Events stream and its socket share the URL. A plain GET that
   * only a WebSocket route matches still reaches it, to be answered 426.
   */
  match(
    method: string,
    path: string,
    host?: string,
    options: { webSocket?: boolean } = {},
  ): MatchResult | undefined {
    this.#ensureIndex()
    if (options.webSocket === true && method === 'GET') {
      const socket = this.#matchIndexed(WEBSOCKET_INDEX, path, host)
      if (socket !== undefined) return socket
    }
    const direct = this.#matchIndexed(method, path, host)
    if (direct !== undefined) return direct

    // HEAD falls back to the matching GET route (RFC 9110 §9.3.2 semantics —
    // same headers, no body). Without this, `curl -I` and LB health probes
    // 404 on every GET-only route.
    if (method === 'HEAD') return this.match('GET', path, host)
    if (method === 'GET') return this.#matchIndexed(WEBSOCKET_INDEX, path, host)
    return undefined
  }

  /** The route indexed under `method` for this path and host. */
  #matchIndexed(method: string, path: string, host?: string): MatchResult | undefined {
    const candidates = [path]
    // Trailing-slash normalisation: `/users/` should match `/users`. Done as
    // a fallback (not a primary rewrite) so a route declared as `/users/`
    // still wins its exact match before we try the trimmed form.
    if (path.length > 1 && path.endsWith('/')) {
      candidates.push(path.slice(0, -1))
    }

    // The domain the host belongs to decides which routes are candidates, as
    // upstream does: only that domain's routes when one matches, with no
    // fallback to the domain-less ones; only the domain-less ones when none
    // does. A missing host matches no domain, so a domain-scoped route is
    // never served to a request that simply omits its Host header.
    const domain = host === undefined ? undefined : this.#matchingDomain(host)

    for (const candidatePath of candidates) {
      // 1. Try static exact match (O(1)). The index holds domain-less routes
      // only, so it is consulted only when no domain owns the request.
      if (domain === undefined) {
        // A `router.any()` route answers every method, never a handshake.
        const staticRoute =
          this.#staticIndex.get(`${method}:${candidatePath}`) ??
          (method === WEBSOCKET_INDEX ? undefined : this.#staticIndex.get(`*:${candidatePath}`))
        if (staticRoute) return { route: staticRoute, params: {}, subdomains: {} }
      }

      // 2. Try parametric and domain-scoped routes (only same-method candidates)
      const paramCandidates = this.#paramIndex.get(method) ?? []
      for (const route of paramCandidates) {
        if (route.domain?.toLowerCase() !== domain?.pattern) continue

        const params = matchPath(route.path, candidatePath)
        if (params === null) continue

        // A route's own matcher REPLACES the global one for that param, as
        // AdonisJS merges them (`{ ...global, ...local }`). Applying both as
        // separate gates meant the global always had the final say, so a route
        // could never loosen it — a global `id: /^[0-9]+$/` plus a route-level
        // slug matcher 404'd instead of matching.
        const effective = { ...this.#globalMatchers, ...route.matchers }
        if (!this.#validateMatchers(params, effective)) {
          continue
        }

        // A matcher's `cast` turns the captured segment into the value the
        // handler wants — `where('id', matchers.number())` hands `params.id`
        // a NUMBER, as in AdonisJS. Ream carried only the pattern, so every
        // controller re-parsed a string the router had already validated.
        return {
          route,
          params: applyCasts(params, effective),
          subdomains: domain?.subdomains ?? {},
        }
      }
    }

    return undefined
  }

  /**
   * The registered domain `host` belongs to — its lowercased pattern and the
   * values its parameters captured — or `undefined` when none covers it.
   *
   * NAMED DEVIATION — upstream takes the first registered pattern that
   * matches, so a wildcard declared before `admin.example.com` swallows the
   * admin host and its routes become unreachable. Here the most specific kind
   * wins whatever the order: an exact domain, then a parameterised one (each
   * parameter fills exactly one label), then a wildcard (any depth). Within a
   * kind, the first registered still wins.
   */
  #matchingDomain(
    host: string,
  ): { pattern: string; subdomains: Record<string, string> } | undefined {
    if (this.#domains.length === 0) return undefined
    const hostname = hostnameOf(host)
    const exact = this.#domains.find((d) => d.kind === 'exact' && d.pattern === hostname)
    if (exact) return { pattern: exact.pattern, subdomains: {} }
    for (const domain of this.#domains) {
      if (domain.kind !== 'param') continue
      const subdomains = matchParamDomain(domain.labels, hostname)
      if (subdomains) return { pattern: domain.pattern, subdomains }
    }
    const wildcard = this.#domains.find(
      (d) => d.kind === 'wildcard' && matchDomain(d.pattern, host),
    )
    return wildcard ? { pattern: wildcard.pattern, subdomains: {} } : undefined
  }

  // ─── URL generation ───────────────────────────────────────

  /**
   * Generate a URL from a named route — the canonical URL builder (AdonisJS v7
   * `urlFor` parity). Fills `:param` placeholders, strips unprovided optional
   * segments, and throws on an unknown name or a missing required param.
   */
  urlFor(name: string, params?: Record<string, string>): string {
    this.#ensureIndex()
    const route = this.#nameIndex.get(name)
    if (!route) {
      // The registered names are not listed: `urlFor()` runs during a
      // request, and this error's `help` would reach the client.
      throw new E_CANNOT_LOOKUP_ROUTE([name])
    }
    let url = route.path
    if (params) {
      for (const [key, value] of Object.entries(params)) {
        // Word-boundary substitution: a bare `.replace(':id')` would corrupt
        // `:idx` (`/x/:idx` → `/x/42x`). The lookahead requires the param name
        // to END at the placeholder boundary. Keys are validated identifiers
        // in route paths, but escape defensively (caller-supplied object).
        const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        url = url.replace(new RegExp(`:${escaped}\\??(?![\\w])`, 'g'), encodeURIComponent(value))
      }
    }
    // Strip remaining optional placeholders (`:name?` segments not provided).
    url = url.replace(/\/:[A-Za-z_][\w]*\?/g, '')
    // Any remaining `:foo` is a required param the caller forgot. Surface it
    // as a configuration error rather than emitting a broken URL.
    const missing = url.match(/:[A-Za-z_][\w]*/g)
    if (missing && missing.length > 0) {
      throw new E_MISSING_ROUTE_PARAMS([name, missing.join(', ')])
    }
    return url
  }

  /**
   * @deprecated Use {@link urlFor} — AdonisJS v7 renamed `makeUrl` → `urlFor`.
   * Retained as a thin alias so existing callers keep working.
   */
  makeUrl(name: string, params?: Record<string, string>): string {
    return this.urlFor(name, params)
  }

  /** @internal Inject the APP_KEY-backed signed-URL helper (wired by the Ignitor). */
  setSignedUrl(signedUrl: SignedUrl): void {
    this.#signedUrl = signedUrl
  }

  /**
   * Generate a tamper-proof signed URL for a named route (AdonisJS
   * `makeSignedUrl`). Delegates to the {@link SignedUrl} helper: appends an HMAC
   * `signature`, plus a signed `expires` timestamp when `expiresIn` is given.
   * Verified on the request side by `request.hasValidSignature()`.
   *
   * Requires an APP_KEY-backed signer (registered when `APP_KEY` is set).
   */
  makeSignedUrl(name: string, params?: Record<string, string>, options?: SignedUrlOptions): string {
    if (!this.#signedUrl) {
      throw Object.assign(new E_MISSING_ENCRYPTER_KEY(), {
        help: 'makeSignedUrl() requires an APP_KEY-backed signer. Set APP_KEY (>= 16 chars) so the encryption service is registered.',
      })
    }
    const path = this.urlFor(name, params)
    const withQs = options?.qs ? `${path}?${new URLSearchParams(options.qs).toString()}` : path
    return this.#signedUrl.make(withQs, {
      expiresIn: options?.expiresIn,
      purpose: options?.purpose,
    })
  }

  /**
   * Map of every NAMED route's `name` → path pattern, e.g.
   * `{ 'users.show': '/users/:id' }`. Serialize this into a page so a
   * browser-side `urlFor(name, params)` can build URLs without shipping the full
   * route table — only named routes are exposed; unnamed routes stay private to
   * the server. Powers the aurora client URL helper.
   */
  namedManifest(): Record<string, string> {
    this.#ensureIndex()
    const manifest: Record<string, string> = {}
    for (const [name, route] of this.#nameIndex) {
      manifest[name] = route.path
    }
    return manifest
  }

  /**
   * Every NAMED route with its path pattern AND the HTTP methods it answers,
   * e.g. `{ 'users.update': { path: '/users/:id', methods: ['PUT'] } }` — what
   * a client needs to follow a route by name and pick its verb, the way
   * AdonisJS's Tuyau registry gives `route` + `methods`. `namedManifest()`
   * stays the lighter name → path map.
   */
  namedRoutes(): Record<string, { path: string; methods: string[] }> {
    this.#ensureIndex()
    const routes: Record<string, { path: string; methods: string[] }> = {}
    for (const [name, route] of this.#nameIndex) {
      routes[name] = { path: route.path, methods: [route.method] }
    }
    return routes
  }

  /**
   * Generate a TypeScript source string typing every named route and its
   * params (AdonisJS `generateTypes`) — a `RouteName` union plus a
   * `RouteParams` map inferred from each pattern's `:param` segments. Write it
   * to a `.d.ts` so `urlFor(name, params)` is type-checked. Returns the source;
   * the caller decides where to persist it.
   */
  generateTypes(): string {
    this.#ensureIndex()
    const names = [...this.#nameIndex.keys()].sort()
    if (names.length === 0) {
      return 'export type RouteName = never\nexport interface RouteParams {}\n'
    }
    const union = names.map((name) => `  | ${JSON.stringify(name)}`).join('\n')
    const entries = names.map((name) => {
      const pattern = this.#nameIndex.get(name)?.path ?? ''
      const params = [...pattern.matchAll(/:([A-Za-z_]\w*)(\??)/g)]
      const shape =
        params.length === 0
          ? 'Record<string, never>'
          : `{ ${params.map((m) => `${JSON.stringify(m[1])}${m[2] === '?' ? '?' : ''}: string`).join('; ')} }`
      return `  ${JSON.stringify(name)}: ${shape}`
    })
    return `export type RouteName =\n${union}\n\nexport interface RouteParams {\n${entries.join('\n')}\n}\n`
  }

  // ─── Lookup ───────────────────────────────────────────────

  /**
   * Find a registered route by name or exact pattern (AdonisJS `router.find`).
   * Returns null when nothing matches. Soft-deleted routes are ignored.
   */
  find(identifier: string): RouteDefinition | null {
    this.#ensureIndex()
    const byName = this.#nameIndex.get(identifier)
    if (byName) return byName
    return this.#table().find((route) => !route.deleted && route.path === identifier) ?? null
  }

  /** Like {@link find} but throws when the route is absent (AdonisJS `findOrFail`). */
  findOrFail(identifier: string): RouteDefinition {
    const route = this.find(identifier)
    if (!route) throw new E_CANNOT_LOOKUP_ROUTE([identifier])
    return route
  }

  /** True when a route with the given name or pattern exists (AdonisJS `router.has`). */
  has(identifier: string): boolean {
    return this.find(identifier) !== null
  }

  // ─── Accessors ────────────────────────────────────────────

  /** Get all registered (non-deleted) routes (for OpenAPI generation, introspection). */
  getRoutes(): RouteDefinition[] {
    return this.#table().filter((route) => !route.deleted)
  }

  /**
   * A fluent URL builder (AdonisJS `router.builder()` / `urlBuilder`).
   *
   * `urlFor` takes everything at once; this is the form upstream gives you
   * when the pieces arrive separately — params here, query string there, a
   * prefix from config:
   *
   * ```ts
   * router.builder().params({ id: '1' }).qs({ tab: 'posts' }).make('users.show')
   * router.builder().prefixUrl('https://acme.test').makeSigned('invite', { expiresIn: '1h' })
   * ```
   */
  builder(): UrlBuilder {
    return new UrlBuilder(this)
  }

  /** AdonisJS' property name for {@link builder}. */
  get urlBuilder(): UrlBuilder {
    return this.builder()
  }

  /**
   * A builder that prefixes every URL with `domain` (AdonisJS
   * `builderForDomain`).
   *
   * The domain is a prefix here, not a lookup key: routes are matched by host
   * at request time, and a named route is unique across the table.
   */
  builderForDomain(domain: string): UrlBuilder {
    return this.builder().prefixUrl(domain)
  }

  /**
   * The parameter names a route pattern declares, in order (AdonisJS
   * `parsePattern`).
   *
   * `:id` and `:slug?` both count; the optional marker is reported rather than
   * being part of the name.
   */
  parsePattern(pattern: string): Array<{ name: string; optional: boolean }> {
    const tokens: Array<{ name: string; optional: boolean }> = []
    for (const match of pattern.matchAll(/:([A-Za-z_][\w]*)(\?)?/g)) {
      tokens.push({ name: match[1] ?? '', optional: match[2] === '?' })
    }
    return tokens
  }

  /**
   * Every route, grouped by the domain it answers on (AdonisJS `toJSON`).
   *
   * Routes registered without a domain land under `root`, as upstream keys
   * them. This is what a route list — `ream inspect`, an OpenAPI generator, a
   * debug screen — reads.
   */
  toJSON(): Record<string, RouteDefinition[]> {
    const byDomain: Record<string, RouteDefinition[]> = {}
    for (const route of this.getRoutes()) {
      const key = route.domain ?? 'root'
      const bucket = byDomain[key] ?? []
      bucket.push(route)
      byDomain[key] = bucket
    }
    return byDomain
  }

  /**
   * Whether any route is scoped to a domain (AdonisJS `usingDomains`).
   *
   * Lets the matcher skip host resolution entirely when nothing asked for it.
   */
  get usingDomains(): boolean {
    return this.getRoutes().some((route) => route.domain !== undefined)
  }

  /**
   * Freeze the route table and build the lookup index (AdonisJS `commit`).
   *
   * The Ignitor calls it once the preloads have run, before the server
   * listens, so a duplicate route or an unknown controller stops the boot
   * instead of failing the first request. A route declared afterwards is
   * never served, as upstream: its server commits once at boot and a second
   * `commit()` does nothing.
   */
  commit(): void {
    if (this.commited) return
    this.#buildIndex()
    this.#committedRoutes = this.#routes
    this.#routes = []
  }

  /** Whether the route table is frozen (AdonisJS `commited`). */
  get commited(): boolean {
    return this.#committedRoutes !== undefined
  }

  /**
   * Clear all registered routes AND registries (used by hot-reload). Router
   * middleware, named middleware, and global matchers are reset too — the
   * preloads that registered them re-run on reload, so keeping them would
   * accumulate duplicates (middleware executing N+1 times after N reloads).
   */
  clear(): void {
    this.#routes = []
    this.#committedRoutes = undefined
    this.#routerMiddleware = []
    this.#namedMiddleware.clear()
    this.#controllers.clear()
    this.#globalMatchers = {}
    this.#indexDirty = true
  }

  get routeCount(): number {
    return this.#table().length
  }

  // ─── Internals ────────────────────────────────────────────

  #createDefinition(method: string, path: string, handler: RouteHandler): RouteDefinition {
    return makeDefinition(method, path, handler)
  }

  #validateMatchers(params: MatchedParams, matcherMap: Record<string, ParamMatcher>): boolean {
    for (const [param, value] of Object.entries(params)) {
      const matcher = matcherMap[param]
      if (!matcher) continue
      // The wildcard holds several segments; every one has to satisfy the
      // matcher, or a `/assets/*` guard would pass on its first segment alone.
      const values = Array.isArray(value) ? value : [value]
      const regex = matcherPattern(matcher)
      if (!regex) continue
      // A user-supplied /g or /y regex is stateful (`lastIndex` advances on
      // match) — without a reset, the same URL alternates match/no-match
      // across requests. Reset before every test.
      for (const single of values) {
        if (regex.global || regex.sticky) regex.lastIndex = 0
        if (!regex.test(single)) return false
      }
    }
    return true
  }
}

// ─── Path matching ──────────────────────────────────────────

/** Match path pattern against actual path, extracting params. Returns null on no match. */
function matchPath(pattern: string, actual: string): MatchedParams | null {
  const patternParts = pattern.split('/')
  const actualParts = actual.split('/')

  // Catch-all wildcard: `/assets/*` greedily swallows the remainder of the
  // path into a `*` param. The wildcard must be the final segment — any
  // pattern after it would never match.
  const wildcardIdx = patternParts.indexOf('*')
  if (wildcardIdx !== -1) {
    if (wildcardIdx !== patternParts.length - 1) return null
    if (actualParts.length < wildcardIdx + 1) return null
    const params: MatchedParams = {}
    for (let i = 0; i < wildcardIdx; i++) {
      const part = patternParts[i]
      const actual = actualParts[i]
      // Both are read out of arrays whose length was checked above; naming
      // them is what turns that check into something the compiler shares.
      if (part === undefined || actual === undefined) return null
      if (part.startsWith(':')) {
        params[part.substring(1)] = safeDecodeURIComponent(actual)
      } else if (part !== actual) {
        return null
      }
    }
    // An ARRAY of segments, as AdonisJS hands it (`@poppinss/matchit` does
    // `out['*'] = segs.slice(i).map(decode)`, and the generated route types say
    // `'*': ParamValue[]`). Joining them lost the boundary between a segment
    // containing an encoded `/` and a real path separator.
    params['*'] = actualParts.slice(wildcardIdx).map((s) => safeDecodeURIComponent(s))
    return params
  }

  // Count required (non-optional) pattern parts
  const requiredCount = patternParts.filter((p) => !p.endsWith('?')).length
  const maxCount = patternParts.length

  if (actualParts.length < requiredCount || actualParts.length > maxCount) return null

  const params: MatchedParams = {}

  for (const [i, part] of patternParts.entries()) {
    const isOptional = part.endsWith('?')
    const actual = actualParts[i]

    if (part.startsWith(':')) {
      const paramName = isOptional ? part.slice(1, -1) : part.substring(1)
      if (actual !== undefined) {
        // Percent-decode the captured segment (query strings already are) so
        // `/users/Jos%C3%A9` yields `José` and matchers test the real value.
        // safeDecode falls back to the raw segment on malformed input.
        params[paramName] = safeDecodeURIComponent(actual)
      }
      // Optional param with no actual part — skip (param not set)
    } else if (actual !== undefined && part !== actual) {
      return null
    } else if (actual === undefined && !isOptional) {
      return null
    }
  }

  return params
}

/** A route domain, compiled once when the index is built. */
interface CompiledDomain {
  /** The pattern lowercased: what a route's own `domain` is compared to. */
  pattern: string
  kind: 'exact' | 'param' | 'wildcard'
  /**
   * A parameterised domain's labels: static ones lowercased, `:name` ones
   * kept as written so the parameter keeps the name the route gave it.
   */
  labels: string[]
}

/** What one parameter accepts: a single DNS label, lowercased. */
const DOMAIN_PARAM_VALUE = /^[a-z0-9_-]+$/

function compileDomain(domain: string): CompiledDomain {
  const pattern = domain.toLowerCase()
  if (pattern.startsWith('*.')) return { pattern, kind: 'wildcard', labels: [] }
  const labels = domain
    .split('.')
    .map((label) => (label.startsWith(':') ? label : label.toLowerCase()))
  if (!labels.some((label) => label.startsWith(':'))) return { pattern, kind: 'exact', labels }
  const names = new Set<string>()
  for (const label of labels) {
    if (!label.startsWith(':')) continue
    const name = label.slice(1)
    if (name === '' || names.has(name)) {
      throw new E_INVALID_ROUTE_DOMAIN([
        domain,
        name === '' ? 'a parameter without a name' : `the parameter "${name}" twice`,
      ])
    }
    names.add(name)
  }
  return { pattern, kind: 'param', labels }
}

/**
 * The values `hostname` gives a parameterised domain's labels, or `null` when
 * it does not fit them.
 *
 * NAMED DEVIATION — upstream's matcher fills a parameter with everything in
 * front of the static suffix, so `:tenant.app.test` took `a.b.app.test` as the
 * tenant `a.b` and `.app.test` as an empty one, and a parameter could only
 * open the domain. Here each parameter is exactly one non-empty label of
 * letters, digits, `-` or `_`, in any position (`api.:tenant.test`,
 * `:tenant.:region.app.test`).
 */
function matchParamDomain(labels: string[], hostname: string): Record<string, string> | null {
  const hostLabels = hostname.split('.')
  if (hostLabels.length !== labels.length) return null
  const values: Record<string, string> = {}
  for (const [index, label] of labels.entries()) {
    const value = hostLabels[index] ?? ''
    if (label.startsWith(':')) {
      if (!DOMAIN_PARAM_VALUE.test(value)) return null
      values[label.slice(1)] = value
    } else if (label !== value) {
      return null
    }
  }
  return values
}

/** The request's host without its port, lowercased (RFC 4343). */
function hostnameOf(host: string): string {
  const [hostname = ''] = host.split(':')
  return hostname.toLowerCase()
}

/**
 * Match a domain pattern against the request's host. Supports wildcards like
 * `*.example.com`.
 *
 * Both sides are lowercased: a hostname is case-insensitive (RFC 4343), so a
 * client that sends `API.Example.COM` — which is legal, and what some proxies
 * and older clients do — must reach the same route as `api.example.com`.
 * Comparing them verbatim sends that request to a fallback, or to a 404.
 */
function matchDomain(pattern: string, host: string): boolean {
  const actualHost = hostnameOf(host)
  const wanted = pattern.toLowerCase()
  if (wanted === actualHost) return true
  if (wanted.startsWith('*.')) {
    const suffix = wanted.slice(1) // ".example.com"
    return actualHost.endsWith(suffix) && actualHost.length > suffix.length
  }
  return false
}

/**
 * Builds a URL for a named route, one piece at a time (AdonisJS `UrlBuilder`).
 *
 * Every method returns the builder, and `make` / `makeSigned` are the two ways
 * out. It defers to {@link Router.urlFor} and {@link Router.makeSignedUrl}, so
 * a missing param fails the same way whichever spelling you used.
 */
export class UrlBuilder {
  readonly #router: Router
  #params: Record<string, string> = {}
  #qs: Record<string, string> = {}
  #prefix = ''
  #lookup = true

  constructor(router: Router) {
    this.#router = router
  }

  /** Route params, by name. */
  params(params: Record<string, string>): this {
    this.#params = { ...this.#params, ...params }
    return this
  }

  /** Query-string params appended to the built URL. */
  qs(qs: Record<string, string>): this {
    this.#qs = { ...this.#qs, ...qs }
    return this
  }

  /** A prefix — a domain, a base path — put in front of the result. */
  prefixUrl(prefix: string): this {
    this.#prefix = prefix.replace(/\/$/, '')
    return this
  }

  /**
   * Treat what `make()` receives as a literal path instead of a route name
   * (AdonisJS `disableRouteLookup`).
   */
  disableRouteLookup(): this {
    this.#lookup = false
    return this
  }

  /** The URL. */
  make(identifier: string): string {
    const path = this.#lookup ? this.#router.urlFor(identifier, this.#params) : identifier
    const query = new URLSearchParams(this.#qs).toString()
    return `${this.#prefix}${path}${query ? `?${query}` : ''}`
  }

  /**
   * The URL with an HMAC signature (AdonisJS `makeSigned`).
   *
   * The query string is folded into the signature, so a link cannot be
   * re-pointed by editing it.
   */
  makeSigned(identifier: string, options?: SignedUrlOptions): string {
    const signed = this.#router.makeSignedUrl(identifier, this.#params, {
      ...options,
      qs: { ...this.#qs, ...options?.qs },
    })
    return `${this.#prefix}${signed}`
  }
}
