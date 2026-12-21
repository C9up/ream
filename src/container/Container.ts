/**
 * IoC Container — AdonisJS Fold-compatible dependency injection.
 *
 * - make(Class) auto-constructs any class with @inject(), no explicit binding needed
 * - call(instance, 'method') for method-level injection
 * - singleton() / bind() for explicit factory bindings
 * - swap() / restore() / swapped() for testing
 *
 * @implements FR11, FR12, FR14, FR16
 */

import 'reflect-metadata'
import { AsyncLocalStorage } from 'node:async_hooks'
import {
  getInjectTokens,
  getMethodInjections,
  getMethodInjectTokens,
  getServiceMetadata,
  getServiceRegistry,
} from '../decorators/Service.js'
import {
  E_CIRCULAR_DEPENDENCY,
  E_CONTAINER_METHOD_NOT_CALLABLE,
  E_CONTAINER_MISSING_METADATA,
  E_CONTAINER_NOT_FOUND,
  E_CONTAINER_RESERVED_TOKEN,
} from '../errors/codes.js'
import { didYouMean } from '../errors/FuzzyMatcher.js'
import { ConditionalBindingsBuilder } from './ConditionalBindingsBuilder.js'
import { ContainerResolver } from './ContainerResolver.js'
import { ContextualBindingsBuilder } from './ContextualBindingsBuilder.js'
import type {
  Binding,
  BindingCondition,
  ContainerEmitter,
  ContainerOptions,
  ServiceFactory,
  ServiceToken,
} from './types.js'

/**
 * One conditional binding (AdonisJS `conditionalBinding`). A singleton entry
 * caches its OWN value, so each branch keeps its instance.
 */
interface ConditionalEntry {
  readonly condition: BindingCondition
  readonly factory: ServiceFactory
  readonly isSingleton: boolean
  /** The published singleton value, boxed so `undefined` can be one. */
  cached?: { value: unknown }
  /** A singleton build under way, joined by concurrent resolutions. */
  pending?: Promise<{ value: unknown; published: boolean }>
}

/**
 * Symbol descriptions that would collide with object-prototype keys if used
 * as raw map keys. We reject them on registration so tokens cannot be used
 * as a prototype-pollution vector.
 */
const RESERVED_TOKEN_NAMES = new Set(['__proto__', 'constructor', 'prototype'])

/**
 * Where one resolution stands: the tokens above it (a list for the message, a
 * set for O(1) membership), and what it carries down.
 *
 * **Never mutated once in the async context.** Every resolution, and every
 * construction that changes the parent, runs on its OWN copy
 * (`#chain.run({ ...chain, ... })`). The chain used to be one object pushed to
 * and popped from in place, and a chain opened around a whole body
 * (`container.call()` around a command's `run()`, `resolveFor`,
 * `runWithScopedValues`) was then shared by every concurrent task inside it:
 * two tasks asking for the same singleton at once read as `catalog → catalog`,
 * and one task's class could stand as another's parent for a contextual
 * binding. A copy per step costs an array and a set the depth of the chain.
 */
interface ResolutionChain {
  readonly stack: readonly ServiceToken[]
  readonly set: ReadonlySet<ServiceToken>
  /**
   * Values bound on the {@link ContainerResolver} that opened this chain.
   *
   * Carried on the chain, not passed down each private method, so a value
   * bound for one request is visible to everything that resolution triggers —
   * a controller's constructor dependency sees the same `HttpContext` the
   * middleware bound — and to nothing outside it.
   */
  values?: ReadonlyMap<ServiceToken, unknown>
  /**
   * How many scoped values this chain has handed out so far.
   *
   * A singleton built while a request's values are in scope may have captured
   * one — cache it app-wide and every later request gets the first request's
   * `HttpContext`. Comparing this counter before and after a build says whether
   * it actually read one, so a singleton that touched no request state still
   * caches exactly as before.
   *
   * A box, the one mutable part, so the copies a chain is walked on all count
   * into it: a read three dependencies down is a read by the singleton being
   * built at the top. Concurrent siblings count into it too, which can only
   * keep a singleton out of the cache, never put a request's into it.
   */
  readonly scopedReads: { count: number }
  /**
   * Whether the resolution that opened this chain is still running. A box
   * shared by every copy, closed when that resolution settles.
   *
   * `AsyncLocalStorage` hands the store to every async resource created while
   * it is active — a timer a singleton's constructor starts, a promise nobody
   * awaits — for as long as that resource lives. Without this, background work
   * started by a singleton built during one request kept that request's chain:
   * its later `make(HttpContext)` received that request's context, after it
   * had ended, while other users were served. A closed chain reads as no chain
   * at all, so a late reader finds no request-scoped value, as with
   * @adonisjs/fold, where those values live on the resolver object only.
   */
  readonly lifetime: { open: boolean }
  /**
   * The class whose dependencies are being resolved right now.
   *
   * A contextual binding answers "when THIS class asks for that, give it
   * this", so the lookup needs the direct dependent. Carried on the chain for
   * the same reason the scoped values are: `#autoConstruct` knows it, and
   * every method between there and the lookup would otherwise have to pass it
   * down. Each construction runs on a copy that names it, so a dependency's own
   * dependencies see IT as their parent, not its parent.
   */
  readonly parent?: abstract new (
    ...args: never[]
  ) => unknown
}

/** A chain with nothing in it yet. */
function openChain(extra: Partial<ResolutionChain> = {}): ResolutionChain {
  return {
    stack: [],
    set: new Set(),
    scopedReads: { count: 0 },
    lifetime: { open: true },
    ...extra,
  }
}

export class Container {
  #bindings: Map<ServiceToken, Binding> = new Map()
  #singletons: Map<ServiceToken, unknown> = new Map()
  /**
   * Singletons currently being built, by key.
   *
   * The factory is async, so two resolves at cold start both get past the
   * cache check and both run it — producing two instances where the whole
   * point is one, and silently discarding the first (a second connection
   * pool, a second scheduler). Concurrent callers await the same promise.
   */
  #pendingSingletons: Map<ServiceToken, Promise<unknown>> = new Map()
  #overrides: Map<ServiceToken, ServiceFactory> = new Map()
  /**
   * Snapshot of singletons taken when `swap`/`override` shadows a previously
   * resolved instance. `restore()` re-seats them without re-invoking the
   * original factory, so callers that captured the live reference keep
   * pointing at the same object after the test ends.
   */
  #singletonBackup: Map<ServiceToken, unknown> = new Map()
  /** Alias key → the token it forwards to (AdonisJS `container.alias`). */
  #aliases: Map<ServiceToken, ServiceToken> = new Map()
  /** parent class → (binding key → the factory that class gets instead). */
  #contextualBindings: Map<
    abstract new (
      ...args: never[]
    ) => unknown,
    Map<ServiceToken, ServiceFactory>
  > = new Map()
  /** token key → post-resolution callbacks (AdonisJS `container.resolving`). */
  #resolvingHooks: Map<ServiceToken, Array<(value: unknown) => void | Promise<void>>> = new Map()
  /**
   * The resolution chain currently being walked, for cycle detection.
   *
   * Scoped to the async context, NOT to the container: `resolve()` is async, so
   * two independent chains interleave, and a stack held on the instance would
   * splice them together and report a cycle neither of them has. Per-container
   * storage keeps a chain that crosses two containers from colliding on a token
   * name they happen to share.
   */
  readonly #chain = new AsyncLocalStorage<ResolutionChain>()
  /**
   * Classes whose decorators and constructor were read and found to hold no
   * dependency, so a request resolving one again (a middleware class is built
   * for every request) skips four metadata lookups. Only what a class
   * declares is kept: bindings, overrides and hooks are read every time.
   */
  readonly #dependencyFree = new WeakSet<abstract new (...args: never[]) => unknown>()
  /** binding key → conditional bindings, evaluated in registration order. */
  #conditionalBindings: Map<ServiceToken, ConditionalEntry[]> = new Map()
  /** Told about every resolution, when set (AdonisJS `useEmitter`). */
  #emitter: ContainerEmitter | undefined

  constructor(options: ContainerOptions = {}) {
    this.#emitter = options.emitter
  }

  /**
   * Emit `container_binding:resolved` with `{ binding, value }` after each
   * resolution — what a profiler or telemetry panel lists a request's
   * resolutions from (AdonisJS `container.useEmitter`). Chainable.
   */
  useEmitter(emitter: ContainerEmitter): this {
    this.#emitter = emitter
    return this
  }

  /**
   * Tell the emitter about a resolution.
   *
   * DEVIATION (named): upstream calls the emitter bare. Here a throwing
   * emitter, or one whose promise rejects, cannot fail the resolution it is
   * only reporting on — observing the container must never change what it
   * answers.
   */
  #emit(binding: ServiceToken, value: unknown): void {
    if (this.#emitter === undefined) return
    try {
      const result = this.#emitter.emit('container_binding:resolved', { binding, value })
      if (result instanceof Promise) result.catch(() => {})
    } catch {
      /* see above: telemetry must not break a resolution */
    }
  }

  // ─── Explicit bindings ────────────────────────────────────

  /** Register a singleton binding (factory called once, cached). */
  singleton<_T>(token: ServiceToken, factory: ServiceFactory): void {
    const key = this.#tokenToKey(token)
    this.#forgetCached(key)
    this.#bindings.set(key, { token, factory, scope: 'singleton', dependencies: [] })
  }

  /** Register a transient binding (new instance per resolve). */
  bind<_T>(token: ServiceToken, factory: ServiceFactory): void {
    const key = this.#tokenToKey(token)
    this.#forgetCached(key)
    this.#bindings.set(key, { token, factory, scope: 'transient', dependencies: [] })
  }

  /**
   * Drop what a previous binding produced, because the binding is being
   * replaced.
   *
   * Resolution reads the cache BEFORE the binding, so a token re-registered
   * with a new factory kept answering with the old instance — a rebind that
   * changed nothing, silently. That is what a provider does when it boots a
   * second time in one process (a hot reload, a test that restarts the app):
   * it rebinds, and the container went on handing out the connection the
   * previous shutdown had closed.
   *
   * The in-flight promise goes too: a resolution already awaiting the OLD
   * factory must not become the value of the new binding.
   */
  #forgetCached(key: ServiceToken): void {
    this.#singletons.delete(key)
    this.#pendingSingletons.delete(key)
  }

  /** Bind an existing value directly. */
  bindValue<T>(token: ServiceToken, value: T): void {
    const key = this.#tokenToKey(token)
    this.#singletons.set(key, value)
    // `instance` marks a VALUE binding: resolved before the conditional
    // bindings, as AdonisJS orders its container values.
    this.#bindings.set(key, {
      token,
      factory: () => value,
      instance: value,
      scope: 'singleton',
      dependencies: [],
    })
  }

  /**
   * Give ONE class a different implementation of a dependency (AdonisJS
   * `container.contextualBinding`).
   *
   * `contextualBinding(UsersController, Hash, () => new Argon2())` — everyone
   * else asking for `Hash` still gets the container's binding. See
   * {@link when} for the fluent spelling.
   */
  contextualBinding(
    parent: new (...args: never[]) => unknown,
    binding: ServiceToken,
    factory: ServiceFactory,
  ): void {
    const forParent = this.#contextualBindings.get(parent) ?? new Map()
    forParent.set(this.#tokenToKey(binding), factory)
    this.#contextualBindings.set(parent, forParent)
  }

  /**
   * Fluent contextual binding (AdonisJS `container.when`):
   *
   *     container.when(UsersController).asksFor(Hash).provide(() => new Argon2())
   */
  when(parent: new (...args: never[]) => unknown): ContextualBindingsBuilder {
    return new ContextualBindingsBuilder(this, parent)
  }

  /**
   * Bind `binding` for the resolutions where `condition` holds (AdonisJS
   * `container.conditionalBinding`). Several may be registered for one
   * binding: they are tried in registration order and the first whose
   * condition holds answers; when none does, the regular binding (or the
   * class itself) does. A singleton caches its value per entry. See {@link if}
   * for the fluent spelling.
   */
  conditionalBinding(
    condition: BindingCondition,
    binding: ServiceToken,
    factory: ServiceFactory,
    isSingleton = false,
  ): void {
    const key = this.#tokenToKey(binding)
    const entries = this.#conditionalBindings.get(key) ?? []
    entries.push({ condition, factory, isSingleton })
    this.#conditionalBindings.set(key, entries)
  }

  /**
   * Fluent conditional binding (AdonisJS `container.if`):
   *
   *     container.if((resolver) => flags.beta).bind(PaymentGateway, () => new BetaGateway())
   */
  if(condition: BindingCondition): ConditionalBindingsBuilder {
    return new ConditionalBindingsBuilder(condition, this)
  }

  /**
   * Register an alias — resolving `alias` forwards to `target` (AdonisJS
   * `container.alias('db', Database)`). The target may be a class, string, or
   * symbol that itself resolves to a binding or an auto-constructable class.
   */
  alias(alias: ServiceToken, target: ServiceToken): void {
    this.#aliases.set(this.#tokenToKey(alias), target)
  }

  /**
   * Register a callback that runs each time `token` is constructed (AdonisJS
   * `container.resolving`) — for lazy init (`db.connect()`) or decorating the
   * resolved instance. Runs after construction of a binding/auto-constructed
   * class; NOT for raw `bindValue` values or an already-cached singleton.
   */
  resolving(token: ServiceToken, callback: (value: unknown) => void | Promise<void>): void {
    const key = this.#tokenToKey(token)
    const hooks = this.#resolvingHooks.get(key)
    if (hooks) hooks.push(callback)
    else this.#resolvingHooks.set(key, [callback])
  }

  async #runResolvingHooks(key: ServiceToken, value: unknown): Promise<void> {
    const hooks = this.#resolvingHooks.get(key)
    if (hooks) for (const hook of hooks) await hook(value)
  }

  // ─── Testing ──────────────────────────────────────────────

  /**
   * Replace a binding's factory for testing (AdonisJS-compatible swap).
   * Snapshots the existing singleton (if any) so `restore()` re-seats the
   * original instance instead of re-invoking the underlying factory.
   */
  swap(token: ServiceToken, factory: ServiceFactory): void {
    const key = this.#tokenToKey(token)
    if (!this.#overrides.has(key) && this.#singletons.has(key)) {
      this.#singletonBackup.set(key, this.#singletons.get(key))
    }
    this.#overrides.set(key, factory)
    this.#singletons.delete(key)
  }

  /**
   * Replace a binding with a literal value for testing. The value is wrapped
   * as a factory internally, so each `resolve()` call returns it unchanged.
   * Pair with `restore()` to undo without losing the original singleton's
   * identity.
   */
  override<T>(token: ServiceToken, value: T): void {
    this.swap(token, () => value)
  }

  /**
   * The factory `swap()` / `override()` put in place for `token`, or
   * `undefined` when the token resolves through its own binding.
   *
   * A read: the factory is handed back without running it, so it builds
   * nothing and has no side effect. Truthy exactly when the token is swapped.
   *
   * `restore()` stays flat, as in AdonisJS: it removes the token's swap
   * outright. A caller that swaps on top of an existing swap and wants to undo
   * only its own reads this first, then puts it back with
   * `swap(token, previous)` (or `restore(token)` when it was `undefined`). A
   * swap over a swap keeps the singleton snapshot taken by the first one, so
   * the final `restore()` still re-seats the original instance.
   *
   * NAMED ADDITION over Fold: `@adonisjs/fold` keeps its swaps in a private
   * map with no reader, so a test-scoped override there cannot undo itself
   * without also removing a swap the file installed before it. Purely
   * additive: `swap` / `restore` / `restoreAll` keep Fold's flat semantics.
   */
  swapped(token: ServiceToken): ServiceFactory | undefined {
    return this.#overrides.get(this.#tokenToKey(token))
  }

  /** Restore a specific swap, or all swaps if no token given. */
  restore(token?: ServiceToken): void {
    if (token) {
      this.#restoreOne(this.#tokenToKey(token))
      return
    }
    for (const key of [...this.#overrides.keys()]) {
      this.#restoreOne(key)
    }
  }

  /**
   * Undo swaps in bulk (AdonisJS `restoreAll`).
   *
   * With no argument it restores everything — the same thing `restore()` does
   * bare. Pass a list to undo only those, which is what a test does when it
   * wants one swap to outlive the others.
   */
  restoreAll(tokens?: ServiceToken[]): void {
    if (!tokens) {
      this.restore()
      return
    }
    for (const token of tokens) {
      this.#restoreOne(this.#tokenToKey(token))
    }
  }

  #restoreOne(key: ServiceToken): void {
    this.#overrides.delete(key)
    this.#singletons.delete(key)
    if (this.#singletonBackup.has(key)) {
      this.#singletons.set(key, this.#singletonBackup.get(key))
      this.#singletonBackup.delete(key)
    }
  }

  // ─── Resolution ───────────────────────────────────────────

  /**
   * Resolve/construct a class or binding.
   * Like AdonisJS `container.make()`:
   * 1. Check swaps (test overrides)
   * 2. Check cached singletons
   * 3. Check explicit bindings (singleton/bind)
   * 4. Auto-construct if class has @inject() or @Service()
   * 5. Auto-construct any class (plain `new Class()`) as fallback
   */
  make<T>(token: ServiceToken, runtimeValues?: unknown[]): Promise<T> {
    return this.resolve<T>(token, runtimeValues)
  }

  /**
   * Resolve/construct a class or binding (AdonisJS `container.make` — async, so
   * factories, providers and `resolving` hooks may be async). `runtimeValues`
   * fill the resolved class's constructor slots by index (`make(Class, [req,
   * res])`); only the `undefined` slots are container-resolved, top-level only.
   */
  async resolve<T>(token: ServiceToken, runtimeValues?: unknown[]): Promise<T> {
    // Dereference aliases to the final target before anything else. Walked in
    // a LOOP with its own seen-set: recursing into `resolve()` re-entered
    // before the cycle guard below was armed, so `alias('a','b')` +
    // `alias('b','a')` overflowed the stack instead of naming the cycle.
    let resolvedToken = token
    let key = this.#tokenToKey(resolvedToken)
    const seenAliases = new Set<ServiceToken>([key])
    for (
      let target = this.#aliases.get(key);
      target !== undefined;
      target = this.#aliases.get(key)
    ) {
      resolvedToken = target
      key = this.#tokenToKey(target)
      if (seenAliases.has(key)) {
        const cycle = [...seenAliases, key].map(describeToken).join(' → ')
        throw new E_CIRCULAR_DEPENDENCY('alias', cycle)
      }
      seenAliases.add(key)
    }
    token = resolvedToken

    // Top of a chain: open one, so everything this resolution triggers shares
    // it and nothing outside it does.
    const chain = this.#currentChain()
    if (chain === undefined) {
      const settled = this.#settleWithoutChain(key, token, undefined, runtimeValues)
      if (settled !== undefined) {
        this.#emit(key, settled.value)
        return settled.value as T
      }
      return this.#runOpened(openChain(), () => this.resolve<T>(token, runtimeValues))
    }

    if (chain.set.has(key)) {
      const cycle = [...chain.stack, key].map(describeToken).join(' → ')
      throw new E_CIRCULAR_DEPENDENCY('dependency', cycle)
    }
    // On a copy: see `ResolutionChain`. What this resolution triggers sees the
    // key above it; a sibling running at the same time does not.
    const own: ResolutionChain = {
      ...chain,
      stack: [...chain.stack, key],
      set: new Set(chain.set).add(key),
    }
    const value = await this.#chain.run(own, () => this.#resolveInner<T>(key, token, runtimeValues))
    this.#emit(key, value)
    return value
  }

  /**
   * @internal {@link make} as a {@link ContainerResolver} asks it: seeing
   * `values` first. The answers that need no chain are given without opening
   * one (see {@link #settleWithoutChain}); everything else takes the layered
   * path of {@link runWithScopedValues}.
   */
  makeScoped<T>(
    values: ReadonlyMap<ServiceToken, unknown>,
    token: ServiceToken,
    runtimeValues?: unknown[],
  ): Promise<T> {
    if (this.#currentChain() === undefined) {
      const key = this.#tokenToKey(token)
      if (!this.#aliases.has(key)) {
        const settled = this.#settleWithoutChain(key, token, values, runtimeValues)
        if (settled !== undefined) {
          this.#emit(key, settled.value)
          return Promise.resolve(settled.value as T)
        }
      }
    }
    return this.runWithScopedValues(values, () => this.make<T>(token, runtimeValues))
  }

  /**
   * Answer a top-level resolution (no chain open) that never reaches a
   * factory, an async step or a dependency: a swapped-in factory, a
   * conditional or contextual binding, a build under way and a class with
   * dependencies all return `undefined` and take the full path.
   *
   * What it answers is what that path would, in the same order: a value bound
   * on the resolver, a cached singleton, or a class with no constructor
   * parameters and no `@Service` metadata. That last one is built inside the
   * chain it would have had, so a constructor reading the container sees the
   * same request-scoped values and the same cycle guard.
   */
  #settleWithoutChain(
    key: ServiceToken,
    token: ServiceToken,
    values: ReadonlyMap<ServiceToken, unknown> | undefined,
    runtimeValues: unknown[] | undefined,
  ): { value: unknown } | undefined {
    if (this.#overrides.has(key)) return undefined
    if (values?.has(key)) return { value: values.get(key) }
    if (this.#conditionalBindings.has(key)) return undefined
    if (this.#singletons.has(key)) return { value: this.#singletons.get(key) }
    if (this.#bindings.has(key) || typeof token !== 'function') return undefined
    if (runtimeValues !== undefined && runtimeValues.length > 0) return undefined
    if (this.#resolvingHooks.has(key)) return undefined
    if (!this.#dependencyFree.has(token)) {
      if (getServiceMetadata(token) !== undefined) return undefined
      if (token.length > 0 || readContainerInjectionDeps(token) !== undefined) return undefined
      const paramTypes: unknown = Reflect.getMetadata('design:paramtypes', token)
      if (Array.isArray(paramTypes) && paramTypes.length > 0) return undefined
      if (getInjectTokens(token).size > 0) return undefined
      this.#dependencyFree.add(token)
    }
    const chain = openChain({
      ...(values === undefined ? {} : { values }),
      parent: token,
      stack: [key],
      set: new Set([key]),
    })
    try {
      return { value: this.#chain.run(chain, () => Reflect.construct(token, [])) }
    } finally {
      chain.lifetime.open = false
    }
  }

  /**
   * Call a method on an instance with dependency injection.
   * Like AdonisJS `container.call()`.
   * Resolves method parameters from reflect-metadata and @inject().
   */
  async call<T, K extends string & keyof T>(
    instance: T,
    method: K,
    runtimeValues?: unknown[],
  ): Promise<unknown> {
    type Ctor = new (...args: never[]) => unknown
    // `Object.getPrototypeOf` is typed `any` in lib.dom, so the assignment
    // narrows it back to a typed constructor without a cast expression.
    const target: Ctor = Object.getPrototypeOf(instance).constructor
    // A method's dependencies are dependencies of the class declaring it, so a
    // contextual binding applies to `call()` exactly as to a constructor. There
    // is usually no chain open here — `call()` is an entry point — so one is
    // opened to carry the parent, rather than each `resolve()` below opening
    // its own with nobody in it.
    const chain = this.#currentChain()
    if (chain === undefined) {
      return this.#runOpened(openChain({ parent: target }), () =>
        this.call(instance, method, runtimeValues),
      )
    }
    // The parameters are resolved with `target` as the parent, on a copy of
    // the chain (see `ResolutionChain`), so nothing outside them sees it: not
    // the caller once they are resolved, whatever happened, and not a task
    // running beside them. The method itself runs on the caller's chain.
    const args = await this.#chain.run({ ...chain, parent: target }, () =>
      this.#methodArgs(target, method, runtimeValues),
    )

    const member: unknown = instance[method]
    if (!isCallable(member)) {
      throw new E_CONTAINER_METHOD_NOT_CALLABLE([method])
    }
    return member.apply(instance, args)
  }

  /** The arguments `call()` passes to `target.prototype[method]`. */
  async #methodArgs(
    target: new (...args: never[]) => unknown,
    method: string,
    runtimeValues?: unknown[],
  ): Promise<unknown[]> {
    const args: unknown[] = []
    // What `@inject()` on the method recorded, else fold's hand-written
    // `static containerInjections[method].dependencies`, else whatever
    // reflection the transpiler emitted.
    const paramTypes: unknown[] =
      getMethodInjections(target.prototype, method) ??
      readContainerInjectionDeps(target, method) ??
      Reflect.getMetadata('design:paramtypes', target.prototype, method) ??
      []
    // `@Inject('token')` on a method parameter — a named binding the reflected
    // type cannot express (an interface, or a class registered under a name).
    const injectTokens = getMethodInjectTokens(target.prototype, method)

    // `@Inject` counts towards the parameter span too: a method may carry named
    // tokens without `design:paramtypes` being emitted for it, and computing the
    // span from the reflected types alone left the loop at zero iterations —
    // the tokens were read and then never used.
    const injectSpan = injectTokens.size === 0 ? 0 : Math.max(...injectTokens.keys()) + 1
    const len = Math.max(paramTypes.length, runtimeValues?.length ?? 0, injectSpan)
    // One at a time, in parameter order: a factory with side effects runs
    // in the order the signature reads.
    for (let index = 0; index < len; index += 1) {
      // Runtime values take precedence (and fill slots beyond paramTypes).
      if (runtimeValues && index < runtimeValues.length) {
        args.push(runtimeValues[index])
        continue
      }
      const named = injectTokens.get(index)
      if (named !== undefined) {
        args.push(await this.resolve(named))
        continue
      }
      const type = paramTypes[index]
      args.push(isInjectableClass(type) ? await this.resolve(type) : undefined)
    }
    return args
  }

  /**
   * A resolver whose {@link ContainerResolver.bindValue} values are isolated
   * from this container (AdonisJS `container.createResolver()`).
   *
   * Anything the resolver builds — and everything that build depends on — sees
   * those values; nothing outside it does. This is how a request binds its own
   * `HttpContext` without every other request seeing it.
   */
  createResolver(): ContainerResolver {
    return new ContainerResolver(this)
  }

  /**
   * @internal Run `fn` with `values` layered onto the resolution chain.
   *
   * Reuses an open chain rather than starting a second one, so cycle detection
   * still spans the whole resolution when a resolver is used inside a factory.
   */
  runWithScopedValues<T>(
    values: ReadonlyMap<ServiceToken, unknown>,
    fn: () => Promise<T>,
  ): Promise<T> {
    const chain = this.#currentChain()
    if (chain === undefined) return this.#runOpened(openChain({ values }), fn)
    return this.#chain.run({ ...chain, values }, fn)
  }

  /** The chain of the resolution in progress, or none once it has settled. */
  #currentChain(): ResolutionChain | undefined {
    const chain = this.#chain.getStore()
    return chain?.lifetime.open === true ? chain : undefined
  }

  /**
   * Run `fn` on a chain it opens, and close that chain when `fn` settles —
   * see `ResolutionChain.lifetime`.
   */
  async #runOpened<T>(chain: ResolutionChain, fn: () => Promise<T>): Promise<T> {
    try {
      return await this.#chain.run(chain, fn)
    } finally {
      chain.lifetime.open = false
    }
  }

  /** @internal Validate a token and hand back the value the container keys on. */
  keyFor(token: ServiceToken): ServiceToken {
    return this.#tokenToKey(token)
  }

  /**
   * Resolve `token` as if `parent` had asked for it, so `parent`'s contextual
   * bindings apply (AdonisJS `resolveFor`). `parent: null` means nobody asked —
   * identical to {@link make}.
   */
  async resolveFor<T>(
    parent: (new (...args: never[]) => unknown) | null,
    token: ServiceToken,
    runtimeValues?: unknown[],
  ): Promise<T> {
    if (parent === null) return this.make<T>(token, runtimeValues)
    const chain = this.#currentChain()
    const resolve = () => this.make<T>(token, runtimeValues)
    if (chain === undefined) return this.#runOpened(openChain({ parent }), resolve)
    return this.#chain.run({ ...chain, parent }, resolve)
  }

  // ─── Introspection ────────────────────────────────────────

  /**
   * Every token the container holds, sorted, with the kind beside it.
   *
   * `ream inspect` advertised a section for these and rendered none, because
   * nothing could enumerate them — `has()` answers about one token you already
   * know the name of, which is no help when the question is what is in there.
   *
   * These are bindings, not every `@inject()`-decorated class: a decorated
   * class is discovered when it is resolved, and nothing registers it before
   * that, so no complete list of those exists to return.
   */
  get bindings(): ReadonlyArray<{ token: string; scope: string; target?: string }> {
    const seen = new Map<ServiceToken, { scope: string; target?: string }>()
    for (const [key, binding] of this.#bindings) seen.set(key, { scope: binding.scope })
    for (const key of this.#singletons.keys()) {
      if (!seen.has(key)) seen.set(key, { scope: 'value' })
    }
    // Aliases LAST and overwriting, because that is the order `resolve()` uses:
    // it follows an alias before it ever looks at a binding. Reporting the
    // binding for a token that also has an alias showed a definition nobody
    // gets — `service` listed as transient while resolving it hands back
    // `target`. Where both exist the alias is what runs, and the binding it
    // shadows is named beside it rather than dropped.
    for (const [key, target] of this.#aliases) {
      const shadowed = seen.get(key)
      seen.set(key, {
        scope: shadowed === undefined ? 'alias' : `alias (shadows ${shadowed.scope})`,
        target: describeToken(target),
      })
    }
    return [...seen.entries()]
      .map(([token, entry]) => ({ token: describeToken(token), ...entry }))
      .sort((a, b) => a.token.localeCompare(b.token))
  }

  /** Check if a token is registered or resolvable. */
  has(token: ServiceToken): boolean {
    const key = this.#tokenToKey(token)
    return (
      this.#bindings.has(key) ||
      this.#overrides.has(key) ||
      this.#singletons.has(key) ||
      this.#aliases.has(key) ||
      this.#conditionalBindings.has(key) ||
      (typeof token === 'function' && getServiceMetadata(token) !== undefined)
    )
  }

  /**
   * True when the token was bound EXPLICITLY (AdonisJS `hasBinding`).
   *
   * Narrower than {@link has} on purpose, and this is the AdonisJS meaning:
   * `has` answers "can this be resolved", which is also true for an alias or
   * for a class carrying `@Service` that nobody registered. `hasBinding`
   * answers "did someone register this", which is what a provider asks before
   * deciding whether to register a default.
   */
  hasBinding(token: ServiceToken): boolean {
    const key = this.#tokenToKey(token)
    return (
      this.#bindings.has(key) ||
      this.#overrides.has(key) ||
      this.#singletons.has(key) ||
      this.#conditionalBindings.has(key)
    )
  }

  /** True only when EVERY token is registered/resolvable (AdonisJS `hasAllBindings`). */
  hasAllBindings(tokens: ServiceToken[]): boolean {
    return tokens.every((token) => this.has(token))
  }

  get size(): number {
    return this.#bindings.size
  }

  /** Auto-register all @Service() decorated classes from the global registry. */
  autoRegister(): void {
    for (const [target, metadata] of getServiceRegistry()) {
      const key = metadata.as ?? target
      if (!this.#bindings.has(key)) {
        const targetClass = target
        this.#bindings.set(key, {
          token: metadata.as ?? target,
          factory: () => this.#autoConstruct(targetClass),
          scope: metadata.scope,
          dependencies: [],
        })
      }
    }
  }

  // ─── Internal resolution ──────────────────────────────────

  async #resolveInner<T>(
    key: ServiceToken,
    token: ServiceToken,
    runtimeValues?: unknown[],
  ): Promise<T> {
    // 1. Check swaps (test overrides) — a swap factory may be async.
    if (this.#overrides.has(key)) {
      const swapped = await this.#overrides.get(key)?.(this)
      return swapped as T
    }

    // 2. A contextual binding for the class currently being built — "when
    //    UsersController asks for Hash, give it Argon2". Before the resolver's
    //    values and the container's, after swaps: @adonisjs/fold's order.
    const store = this.#currentChain()
    const contextual =
      store?.parent === undefined ? undefined : this.#contextualBindings.get(store.parent)?.get(key)
    if (contextual !== undefined) {
      const instance = await contextual(this)
      await this.#runResolvingHooks(key, instance)
      return instance as T
    }

    // 3. A value bound on the resolver that opened this chain. Before the
    //    container's own values, after swaps — the order @adonisjs/fold
    //    resolves in (`resolveFor`: swaps, resolver values, container values).
    //    No `resolving` hooks: the value was not constructed here.
    if (store?.values?.has(key)) {
      store.scopedReads.count += 1
      return store.values.get(key) as T
    }

    // 3b. A value bound with `bindValue` — before the conditional bindings,
    //     as @adonisjs/fold orders its container values.
    const binding = this.#bindings.get(key)
    if (binding !== undefined && Object.hasOwn(binding, 'instance') && this.#singletons.has(key)) {
      return this.#singletons.get(key) as T
    }

    // 3c. Conditional bindings, in registration order: the first whose
    //     condition holds answers; none holding falls through to the regular
    //     binding. After swaps, contextual bindings and values: fold's order.
    const conditional = this.#conditionalBindings.get(key)
    if (conditional !== undefined) {
      for (const entry of conditional) {
        if (!(await entry.condition(this, runtimeValues, store?.parent ?? null))) continue
        return (await this.#resolveConditional(key, entry, store)) as T
      }
    }

    // 4. Check cached singletons
    if (this.#singletons.has(key)) {
      return this.#singletons.get(key) as T
    }

    // 5. Check explicit bindings — the factory may be async.
    if (binding) {
      if (binding.scope !== 'singleton') {
        const instance = binding.factory ? await binding.factory(this) : undefined
        await this.#runResolvingHooks(key, instance)
        // Boundary cast from `unknown` — the caller brands the resolved type via T.
        return instance as T
      }

      // A build already under way: join it rather than start a second one —
      // but only take its result if it was actually PUBLISHED. A factory that
      // reads a request-scoped value builds that request's instance, and
      // `#cacheIfAppWide` deliberately refuses to cache it; handing it to the
      // resolver waiting behind was one request's HttpContext, identity or
      // tenant answering for another. That resolution builds its own instead.
      const inFlight = this.#pendingSingletons.get(key)
      if (inFlight) {
        const shared = await inFlight
        if (this.#wasPublished(key, shared)) return shared as T
      }

      const readsBefore = store?.scopedReads.count ?? 0
      const building = (async (): Promise<unknown> => {
        const instance = binding.factory ? await binding.factory(this) : undefined
        // Only cache while this is still the binding that started the build.
        // A rebind that landed mid-flight already dropped the cache; letting
        // the old factory write its result afterwards restored exactly what the
        // rebind existed to replace.
        if (this.#bindings.get(key) !== binding) return instance
        // Hooks FIRST, cache after. Published before they ran, a singleton
        // whose `resolving` hook threw was already in the cache: the caller saw
        // the error, and the next resolution was handed the same half-built
        // instance with no hook, no error and nothing to say a step had been
        // skipped. A hook that opens a connection, validates a config or wraps
        // a security decorator failing is precisely when the instance must not
        // be reachable.
        //
        // Upstream's hooks are documented as modifying the value BEFORE it is
        // returned, which only holds if the value is not already shared.
        //
        // Inside the promise, so the hooks run exactly once per instance no
        // matter how many callers were waiting; the pending promise is what
        // keeps concurrent callers from building a second one.
        await this.#runResolvingHooks(key, instance)
        // Re-checked: a rebind can land while the hooks run, and the cache it
        // dropped must not be refilled by the build it replaced.
        if (this.#bindings.get(key) !== binding) return instance
        // See `ResolutionChain.scopedReads`: a build that consumed a
        // request-scoped value is that request's, not the application's.
        this.#cacheIfAppWide('singleton', key, instance, store, readsBefore)
        return instance
      })()
      this.#pendingSingletons.set(key, building)
      try {
        return (await building) as T
      } finally {
        // Cleared either way: a failed build must not poison later attempts.
        // Guarded, so a rebind that installed its own pending build is not
        // undone by the old one finishing afterwards.
        if (this.#pendingSingletons.get(key) === building) {
          this.#pendingSingletons.delete(key)
        }
      }
    }

    // 6. Auto-construct if it's a class
    if (typeof token === 'function') {
      return (await this.#resolveAutoConstructed(token, runtimeValues)) as T
    }

    // 7. Not found
    const name = describeToken(key)
    const allKeys = [...this.#bindings.keys(), ...this.#overrides.keys()].map(describeToken)
    const suggestion = didYouMean(name, allKeys)
    throw Object.assign(new E_CONTAINER_NOT_FOUND([name, suggestion ? ` ${suggestion}` : '']), {
      help:
        conditional === undefined
          ? 'Register it with container.singleton() or decorate with @inject().'
          : `The binding has ${conditional.length} conditional binding(s), and none of their conditions held. Register a fallback with container.bind().`,
    })
  }

  /**
   * Resolve one conditional binding. A singleton entry is built once and
   * shared — unless its build read a request-scoped value, which makes it that
   * request's (the `#cacheIfAppWide` rule); concurrent resolutions join the
   * build in flight. `resolving` hooks run once per built value.
   */
  async #resolveConditional(
    key: ServiceToken,
    entry: ConditionalEntry,
    store: ResolutionChain | undefined,
  ): Promise<unknown> {
    if (!entry.isSingleton) {
      const instance = await entry.factory(this)
      await this.#runResolvingHooks(key, instance)
      return instance
    }
    if (entry.cached !== undefined) return entry.cached.value
    if (entry.pending !== undefined) {
      const shared = await entry.pending
      if (shared.published) return shared.value
    }
    const readsBefore = store?.scopedReads.count ?? 0
    const building = (async (): Promise<{ value: unknown; published: boolean }> => {
      const value = await entry.factory(this)
      await this.#runResolvingHooks(key, value)
      const published = (store?.scopedReads.count ?? 0) === readsBefore
      if (published) entry.cached = { value }
      return { value, published }
    })()
    entry.pending = building
    try {
      return (await building).value
    } finally {
      if (entry.pending === building) entry.pending = undefined
    }
  }

  /**
   * Auto-construct a class by reading its dependency hints.
   *
   * Resolution order (like AdonisJS Fold):
   * 1. static containerInjections._constructor.dependencies — explicit deps array
   * 2. Reflect.getMetadata('design:paramtypes') — decorator metadata (requires SWC/tsc)
   * 3. No params → plain `new Class()`
   */
  /**
   * Resolve a class the container builds itself — through the SAME pipeline as
   * an explicit singleton binding.
   *
   * `@Service({ scope: 'singleton' })` never goes through a binding, so this
   * path had its own, weaker rules: the instance was cached on the way out of
   * construction and the `resolving` hooks ran afterwards, so a hook that threw
   * left a half-built object in the cache for the next caller — the failure the
   * explicit path was fixed for, on the path most applications actually use.
   * It also never joined `#pendingSingletons`, so two resolutions in flight at
   * once each built their own and whichever finished last was the one everybody
   * got.
   *
   * Pending promise, then construction, then hooks, then publication. In that
   * order, on both paths.
   */
  async #resolveAutoConstructed(
    target: abstract new (...args: never[]) => unknown,
    runtimeValues?: unknown[],
  ): Promise<unknown> {
    const metadata = getServiceMetadata(target)
    const key = metadata?.as ?? target

    if (metadata?.scope !== 'singleton') {
      const instance = await this.#autoConstruct(target, runtimeValues)
      await this.#runResolvingHooks(key, instance)
      return instance
    }

    if (this.#singletons.has(key)) return this.#singletons.get(key)
    const inFlight = this.#pendingSingletons.get(key)
    if (inFlight) {
      const shared = await inFlight
      // Joined ONLY if that build was published application-wide. A build that
      // consumed a request-scoped value belongs to its request — handing it to
      // another one is exactly the leak `createResolver()` exists to prevent —
      // so this resolution falls through and builds its own instead.
      if (this.#wasPublished(key, shared)) return shared
    }

    // Same rule as the explicit bindings: see `ResolutionChain.scopedReads`.
    const store = this.#currentChain()
    const readsBefore = store?.scopedReads.count ?? 0
    const building = (async (): Promise<unknown> => {
      const instance = await this.#autoConstruct(target, runtimeValues)
      await this.#runResolvingHooks(key, instance)
      this.#cacheIfAppWide('singleton', key, instance, store, readsBefore)
      return instance
    })()
    this.#pendingSingletons.set(key, building)
    try {
      return await building
    } finally {
      // Cleared either way: a failed build must not poison later attempts.
      if (this.#pendingSingletons.get(key) === building) {
        this.#pendingSingletons.delete(key)
      }
    }
  }

  async #autoConstruct(
    target: abstract new (...args: never[]) => unknown,
    runtimeValues?: unknown[],
  ): Promise<unknown> {
    // Everything resolved inside is a dependency OF `target`, which is what a
    // contextual binding keys on. On a copy of the chain (see
    // `ResolutionChain`): nothing to restore on any of the construction's
    // exits, and a construction running beside this one keeps its own parent.
    const store = this.#currentChain() ?? openChain()
    return this.#chain.run({ ...store, parent: target }, () =>
      this.#constructWithDeps(target, runtimeValues),
    )
  }

  async #constructWithDeps(
    target: abstract new (...args: never[]) => unknown,
    runtimeValues?: unknown[],
  ): Promise<unknown> {
    // The class itself, not `target.name`: two classes called `Service` share a
    // name and must not share a singleton cache entry.
    const metadata = getServiceMetadata(target)
    const key = metadata?.as ?? target

    // A cached singleton short-circuits construction — for the callers that
    // reach this directly (`autoRegister`'s factory). PUBLISHING it is not this
    // method's business: it builds, and `#resolveAutoConstructed` decides when
    // the result may be shared, after the hooks have had their say.
    if (metadata?.scope === 'singleton' && this.#singletons.has(key)) {
      return this.#singletons.get(key)
    }

    // A runtime value at this index (from `make(Class, [req, res])`) wins over
    // container resolution for that constructor slot.
    const runtimeAt = (index: number): unknown => runtimeValues?.[index]

    // 1. Check static containerInjections (AdonisJS Fold-compatible, works
    // without emitDecoratorMetadata).
    const explicitDeps = readContainerInjectionDeps(target)

    // 2. Fallback to reflect-metadata
    const paramTypes: unknown[] =
      explicitDeps ?? Reflect.getMetadata('design:paramtypes', target) ?? []

    const injectTokens = getInjectTokens(target)

    // No `design:paramtypes` (a dev transpiler may not emit decorator metadata —
    // esbuild / tsx don't). Recover what we can, and NEVER construct with
    // silently-undefined deps (that masked a whole DI outage in dev):
    if (paramTypes.length === 0) {
      // (a) `@Inject(token)` records its tokens INDEPENDENTLY of decorator
      //     metadata, so even without `design:paramtypes` we can resolve the
      //     constructor from that map alone. Deps resolve SEQUENTIALLY so the
      //     shared cycle-detection stack stays consistent.
      if (injectTokens.size > 0) {
        const maxIndex = Math.max(...injectTokens.keys(), (runtimeValues?.length ?? 0) - 1)
        const deps: unknown[] = []
        for (let index = 0; index <= maxIndex; index += 1) {
          const rt = runtimeAt(index)
          if (rt !== undefined) {
            deps.push(rt)
            continue
          }
          const depToken = injectTokens.get(index)
          deps.push(depToken ? await this.resolve(depToken) : undefined)
        }
        const instance = Reflect.construct(target, deps)
        return instance
      }
      // (b) No @Inject/metadata, but the caller supplied runtime values — build
      //     from those (the `make(Controller, [req, res])` pattern with a plain
      //     constructor). Slots beyond the runtime values stay undefined.
      if (target.length > 0 && (runtimeValues?.length ?? 0) > 0) {
        const deps = Array.from({ length: target.length }, (_value, index) => runtimeAt(index))
        const instance = Reflect.construct(target, deps)
        return instance
      }
      // (c) The constructor declares parameters but we have no way to resolve
      //     them (no metadata, no @Inject, no containerInjections). Fail LOUDLY
      //     instead of `new target()` with undefined deps.
      if (target.length > 0) {
        throw new E_CONTAINER_MISSING_METADATA([target.name, String(target.length)])
      }
      // (d) Genuine zero-argument class.
      //
      // `Reflect.construct`, not `new target()`: a token may be an abstract
      // class (that is what a contextual binding binds against), and `new` on
      // one is a compile error even though the runtime constructs it happily —
      // `abstract` exists only at compile time.
      const instance = Reflect.construct(target, [])
      return instance
    }

    // Resolve constructor deps SEQUENTIALLY (the cycle-detection stack is
    // instance-shared, so parallel Promise.all would interleave and corrupt it).
    const deps: unknown[] = []
    for (let index = 0; index < paramTypes.length; index += 1) {
      const rt = runtimeAt(index)
      if (rt !== undefined) {
        deps.push(rt)
        continue
      }
      const namedToken = injectTokens.get(index)
      const type = paramTypes[index]
      // A native primitive constructor (String/Number/Boolean/…) is NOT
      // injectable — leave the slot undefined so a constructor default can fill it.
      const depToken: ServiceToken | undefined =
        namedToken ?? (isInjectableClass(type) ? type : undefined)
      deps.push(depToken ? await this.resolve(depToken) : undefined)
    }

    const instance = Reflect.construct(target, deps)
    return instance
  }

  /**
   * Cache a singleton — unless it read a request-scoped value while building.
   *
   * See `ResolutionChain.scopedReads`: an instance that captured one belongs to
   * that request, and caching it hands the first request's state to every
   * later one. AdonisJS does not guard this; it is the kind of silent
   * cross-request leak worth refusing.
   */
  /**
   * Is `instance` the value that was published under `key`?
   *
   * `Object.is`, not `===`: a factory answering `NaN` compares unequal to
   * itself, so a waiter concluded the build had not been published and built a
   * second singleton. And `has()` before the comparison, because an absent
   * entry and one holding `undefined` both read back as `undefined` — a
   * request-scoped build that produced nothing was then shared with the next
   * request, which is the whole thing this check exists to prevent.
   */
  #wasPublished(key: ServiceToken, instance: unknown): boolean {
    return this.#singletons.has(key) && Object.is(this.#singletons.get(key), instance)
  }

  #cacheIfAppWide(
    scope: string,
    key: ServiceToken,
    instance: unknown,
    store: ResolutionChain | undefined,
    readsBefore: number,
  ): void {
    if (scope !== 'singleton') return
    if ((store?.scopedReads.count ?? 0) !== readsBefore) return
    this.#singletons.set(key, instance)
  }

  /**
   * Validate a token and hand back the value every map keys on: the token.
   *
   * Fold's stores are `Map<string | symbol | AbstractConstructor, …>`, so a
   * token IS its own key and identity is preserved. Deriving a string key
   * instead cost exactly what identity buys: `Symbol.for('cache')` became
   * `"Symbol(cache)"` and collided with the plain string `"Symbol(cache)"`,
   * and a unique `Symbol()` had to be refused because its description is all a
   * string key can carry. Both go away when the token is the key.
   */
  #tokenToKey(token: ServiceToken): ServiceToken {
    if (typeof token === 'string') this.#assertNotReserved(token)
    return token
  }

  /**
   * NAMED DEVIATION from Fold, kept deliberately.
   *
   * These three read as prototype keys, and a token named after one is far
   * likelier to be a mistake than a deliberate binding. Nothing indexes tokens
   * on a plain object any more — every store above is a `Map` — so this is a
   * tripwire for a caller error, not a pollution guard.
   */
  #assertNotReserved(name: string): void {
    if (RESERVED_TOKEN_NAMES.has(name)) {
      throw Object.assign(new E_CONTAINER_RESERVED_TOKEN([name]), {
        help: `'${name}' reads as an Object.prototype key. Pick a different token name.`,
      })
    }
  }
}

/**
 * Native constructors emitDecoratorMetadata uses for primitive / `any` /
 * `unknown` parameters. They are NOT injectable — resolving them would try to
 * auto-construct `String`/`Number`/… (or silently inject `undefined`), so we
 * skip them and let a constructor default fill the slot instead.
 */
const NON_INJECTABLE_CONSTRUCTORS = new Set<unknown>([
  Object,
  String,
  Number,
  Boolean,
  Array,
  Function,
  Symbol,
  Date,
  RegExp,
  Promise,
  Error,
])

/**
 * A token as it reads in an error message or in `ream inspect`.
 *
 * Display only — the container keys on the token itself, so two distinct
 * classes that share a name are two bindings that happen to print alike.
 */
function describeToken(token: ServiceToken): string {
  if (typeof token === 'string') return token
  if (typeof token === 'symbol') return token.toString()
  return token.name === '' ? 'AnonymousClass' : token.name
}

/** True for a real, injectable class token (excludes native primitive constructors). */
function isInjectableClass(value: unknown): value is new (...args: never[]) => unknown {
  return typeof value === 'function' && !NON_INJECTABLE_CONSTRUCTORS.has(value)
}

function isCallable(value: unknown): value is (...args: unknown[]) => unknown {
  return typeof value === 'function'
}

/**
 * Read `static containerInjections._constructor.dependencies` from a class,
 * AdonisJS Fold-style, when the static is present. The static is undeclared
 * on the constructor signature, so we walk the shape with `in`-narrowing
 * (TS 4.9+) plus a per-element `isServiceToken` guard — no casts.
 */
function readContainerInjectionDeps(
  target: object,
  member = '_constructor',
): ServiceToken[] | undefined {
  if (!('containerInjections' in target)) return undefined
  const injections = target.containerInjections
  if (typeof injections !== 'object' || injections === null) return undefined
  // Own keys only: a method named `toString` must not read the prototype's.
  if (!Object.hasOwn(injections, member)) return undefined
  const entry: unknown = Reflect.get(injections, member)
  if (typeof entry !== 'object' || entry === null) return undefined
  if (!('dependencies' in entry)) return undefined
  const deps = entry.dependencies
  if (!Array.isArray(deps)) return undefined
  return deps.every(isServiceToken) ? deps : undefined
}

function isServiceToken(value: unknown): value is ServiceToken {
  return typeof value === 'string' || typeof value === 'symbol' || typeof value === 'function'
}
