/**
 * `ScheduleProvider` — wires `@Schedule`-decorated methods into the
 * Rust-backed [`Scheduler`].
 *
 * Lifecycle:
 *   - `boot()` — walks the IoC service registry, reads each class's
 *     `@Schedule` metadata, and registers a callback per entry.
 *     Idempotent: calling `boot()` twice is a no-op on the second call.
 *     Partial failures are rolled back — if the Nth task's registration
 *     throws, tasks 1..N-1 registered in the same boot are unregistered
 *     before the error propagates, so the scheduler is never left in a
 *     half-registered state.
 *   - `ready()` — discovers the tasks `app/modules/**` declared, then
 *     launches the Rust tick loop.
 *   - `shutdown()` — cancels the Rust tick loop.
 *
 * The registered callback resolves the service **at invocation time**
 * (not registration time) via `container.make(target)`, so every run
 * receives freshly-DI'd dependencies for transient-scoped services.
 *
 * @implements Story 28.2
 */

import { Exception } from '@c9up/flare'
import type { Container } from '../container/Container.js'
import { getServiceRegistry } from '../decorators/Service.js'
import {
  E_SCHEDULE_ANONYMOUS_CLASS,
  E_SCHEDULE_INVALID_CRON,
  E_SCHEDULE_METHOD_NOT_FOUND,
  E_SCHEDULE_PROVIDER_ALREADY_REGISTERED,
  E_SCHEDULE_SYMBOL_METHOD,
} from '../errors/codes.js'
import type { ContextLogger } from '../http/HttpContext.js'
import type { AppContext } from '../Provider.js'
import { Provider } from '../Provider.js'
import type { SchedulerConfig } from './config.js'
import type { ErrorReporter } from './observability/ErrorReporter.js'
import { getScheduleMetadata } from './Schedule.js'
import { Scheduler, type SchedulerOptions } from './Scheduler.js'

export interface ScheduleProviderOptions {
  /**
   * Override the `Scheduler` instance — used by tests to inject a
   * mock. Production code relies on the default (`new Scheduler()`).
   */
  scheduler?: Scheduler
}

/** Prevents two ScheduleProvider instances from ticking simultaneously (two apps, same process). */
let activeProvider: ScheduleProvider | undefined

export class ScheduleProvider extends Provider {
  readonly scheduler: Scheduler
  /** Task names already registered, so a second pass adds only what is new. */
  readonly #known = new Set<string>()
  #registered = false

  constructor(app: AppContext, options: ScheduleProviderOptions = {}) {
    super(app)
    this.scheduler =
      options.scheduler ??
      new Scheduler(schedulerOptionsFrom(app.config.get('scheduler'), app.container))
  }

  /**
   * Phase 1 — bind the scheduler into the IoC container under the
   * stable token `'scheduler'`. CLI entrypoints
   * (`ream schedule:list` / `ream schedule:run <name>`) retrieve the
   * scheduler via `container.resolve('scheduler')` once the app has
   * been booted through `Ignitor`. Consumers that import the
   * provider directly still read the `readonly scheduler` field.
   *
   * Idempotent: re-registering the same provider instance (hot
   * reload, repeated `app.start()` in tests) re-binds the same
   * scheduler without error. A DIFFERENT `ScheduleProvider` trying
   * to claim the `'scheduler'` token throws
   * `E_SCHEDULE_PROVIDER_ALREADY_REGISTERED` so dueling providers do
   * not silently overwrite each other.
   */
  override register(): void {
    const scheduler = this.scheduler
    const container = this.app.container
    if (container.has('scheduler')) {
      // Idempotent re-register: tracked with a flag rather than
      // `container.resolve('scheduler')` because resolution is now async.
      if (this.#registered) return
      throw new E_SCHEDULE_PROVIDER_ALREADY_REGISTERED()
    }
    container.singleton('scheduler', () => scheduler)
    this.#registered = true
  }

  /**
   * The pass that matters runs at READY, and the ordering is the reason.
   *
   * A `@Service()` carrying `@Schedule` naturally lives in `app/modules/**`,
   * which the application auto-loads at the END of the start phase — after
   * every provider's `start()`. Discovering in `start()` therefore read the
   * service registry before the modules had put anything in it: the task was
   * never registered, and nothing said so. No error, no warning, the
   * application started normally and the task simply never fired. `ready()`
   * runs after the autoload, which is what makes the second pass real.
   *
   * The earlier passes are kept because they cost nothing and shorten the gap:
   * a service declared by a provider or a preload is registered as soon as it
   * is seen. `#discover()` is idempotent, so a task found twice is registered
   * once.
   */
  override async boot(): Promise<void> {
    // Anything already in the registry — declared by a provider, or imported
    // by one. The rest is caught later.
    this.#discover()
  }

  override async start(): Promise<void> {
    // Preloads have not run yet either; this catches whatever the boot phase
    // added. The ticker deliberately does NOT start here.
    this.#discover()
  }

  override async ready(): Promise<void> {
    // The pass after `app/modules/**`.
    this.#discover()
    if (activeProvider !== undefined && activeProvider !== this) {
      // A previous app's scheduler is still running — stop it before this one
      // starts, otherwise every @Schedule task fires twice per tick.
      activeProvider.scheduler.stop()
    }
    activeProvider = this
    this.scheduler.start()
  }

  /**
   * Walk the service registry and register every `@Schedule` it declares.
   *
   * Idempotent: a second call registers nothing twice, so an application that
   * restarts its Ignitor does not end up firing everything in duplicate.
   */
  #discover(): void {
    const registry = getServiceRegistry()
    const registered: string[] = []

    try {
      for (const [target] of registry) {
        const schedules = getScheduleMetadata(target)
        if (schedules.length === 0) continue

        if (!target.name) {
          throw new E_SCHEDULE_ANONYMOUS_CLASS()
        }

        for (const { cronExpr, timezone, methodName } of schedules) {
          // Reject symbol method keys — `String(Symbol('x'))` yields
          // `Symbol(x)` which collides across distinct symbol instances
          // sharing the same description. String keys are the
          // documented contract.
          if (typeof methodName === 'symbol') {
            throw new E_SCHEDULE_SYMBOL_METHOD([target.name])
          }

          const taskName = `${target.name}.${methodName}`
          // Registered on an earlier pass: skip rather than fire it twice.
          if (this.#known.has(taskName)) continue
          try {
            this.scheduler.register(
              taskName,
              cronExpr,
              async () => {
                // Resolve from the container on every fire so transient
                // services get a fresh instance each run.
                const instance = await this.app.container.make<Record<string, unknown>>(target)
                const method = instance[methodName]
                if (typeof method !== 'function') {
                  throw new E_SCHEDULE_METHOD_NOT_FOUND([taskName])
                }
                await (method as (...args: unknown[]) => unknown).call(instance)
              },
              { timezone },
            )
            registered.push(taskName)
            this.#known.add(taskName)
          } catch (cause) {
            const reason = cause instanceof Error ? cause.message : String(cause)
            const error = new E_SCHEDULE_INVALID_CRON(taskName, cronExpr, reason, { cause })
            if (cause instanceof Exception && cause.help !== undefined) error.help = cause.help
            throw error
          }
        }
      }
    } catch (err) {
      // Roll back any partial registrations so a retry does not hit
      // DUPLICATE_TASK and the scheduler is never half-initialized.
      for (const name of registered) {
        try {
          this.scheduler.unregister(name)
        } catch {
          // Best-effort rollback; swallow secondary failures so the
          // original error reaches the caller unchanged.
        }
      }
      throw err
    }
  }

  override async shutdown(): Promise<void> {
    if (activeProvider === this) activeProvider = undefined
    this.scheduler.stop()
  }
}

// Default export so reamrc's provider loader can `() => import('@c9up/ream/<feature>/provider')` (resolves to { default }), matching events/rpc. Named export above stays.
export default ScheduleProvider

/**
 * Turn `config/scheduler.ts` into the options the `Scheduler` takes.
 *
 * The lock is built here rather than in the config file because that file is
 * read before the application boots — a Redis connection named in it does not
 * exist yet, so the helpers hand back a factory and this calls it.
 *
 * A task's failure is always reported somewhere: to the config's reporter when
 * it names one, otherwise to the application's logger. Without that default the
 * scheduler caught the error and dropped it, so a nightly task could fail every
 * night and leave no line in any log.
 */
function schedulerOptionsFrom(
  config: SchedulerConfig | undefined,
  container: Container,
): SchedulerOptions {
  const options: SchedulerOptions = {
    errorReporter: config?.errorReporter ?? logTaskFailure(container),
  }
  if (config === undefined) return options
  if (config.lock !== undefined) {
    options.lockBackend = typeof config.lock === 'function' ? config.lock() : config.lock
  }
  if (config.defaultLockTtlMs !== undefined) {
    options.defaultLockTtlMs = config.defaultLockTtlMs
  }
  if (config.eventSink !== undefined) {
    options.eventSink = config.eventSink
  }
  return options
}

/**
 * The default reporter: `logger.error`, as the AdonisJS scheduler's worker
 * logs every task that throws. The logger is the `'logger'` binding, read when
 * a task fails rather than when the provider is built — a logger provider
 * registered later is still found. With none bound, or one that cannot be
 * resolved, the failure goes to stderr instead of nowhere.
 */
function logTaskFailure(container: Container): ErrorReporter {
  return async (error, { taskName }) => {
    const message = `Scheduled task "${taskName}" failed`
    const logger = container.has('logger')
      ? await container.resolve<ContextLogger>('logger').catch(() => undefined)
      : undefined
    if (logger === undefined) {
      console.error(`${message}:`, error)
      return
    }
    logger.error(message, {
      taskName,
      err:
        error instanceof Error
          ? { name: error.name, message: error.message, stack: error.stack }
          : { message: String(error) },
    })
  }
}
