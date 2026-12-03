import { callNativeAsync } from '../errors/native.js'
import { checkEventsConfig, type ResolvedOutboxConfig } from './config.js'
import { Outbox } from './durable/Outbox.js'
import { OutboxRelay } from './durable/OutboxRelay.js'
import { BaseEvent, Emitter } from './Emitter.js'
import { EventBus } from './native.js'
import { setEmitter } from './services/main.js'

/**
 * Host context for the events provider. The container is referenced
 * structurally (not via a concrete import) so the provider stays a thin
 * seam over ream's IoC container.
 *
 * `make()` is the listener-class resolver Emitter needs. When the host
 * doesn't expose it, listener CLASSES can't be instantiated — only inline
 * function listeners work. The optional `make` field mirrors Emitter's
 * `ContainerResolver` interface so the assignment type-checks without a
 * load-bearing cast.
 */
interface EventsContainer {
  singleton(token: unknown, factory: () => unknown): void
  resolve<T = unknown>(token: unknown): Promise<T>
  make?<T>(target: new (...args: never[]) => T): Promise<T>
}
export interface EventsAppContext {
  container: EventsContainer
  /**
   * Where `config/events.ts` is read from. Optional so a bare host without a
   * config store still boots the bus with its defaults.
   */
  config?: { get(key: string): unknown }
}

export default class EventsProvider {
  #emitter: Emitter | undefined
  #outboxConfig: ResolvedOutboxConfig | undefined
  #relay: OutboxRelay | undefined

  constructor(protected app: EventsAppContext) {}

  register() {
    // Refused here, at boot: an option nothing honours must not be ignored.
    const config = checkEventsConfig(this.app.config?.get('events'))
    this.#outboxConfig = config.outbox
    this.app.container.singleton(EventBus, () => new EventBus())
    this.app.container.singleton('bus', () => this.app.container.resolve<EventBus>(EventBus))

    this.app.container.singleton(Emitter, async () => {
      const bus = await this.app.container.resolve<EventBus>(EventBus)
      // Forward `make` only when the host actually exposes it.
      // Emitter falls back to direct `new Listener()` instantiation
      // otherwise, which keeps zero-arg listener classes working
      // without a full IoC container.
      const resolver =
        typeof this.app.container.make === 'function'
          ? { make: this.app.container.make.bind(this.app.container) }
          : undefined
      return new Emitter(bus, resolver)
    })
    this.app.container.singleton('emitter', () => this.app.container.resolve<Emitter>(Emitter))
    // Primary public token — `ctx.events` and `container.resolve('events')`.
    this.app.container.singleton('events', () => this.app.container.resolve<Emitter>(Emitter))

    const outbox = this.#outboxConfig
    if (outbox !== undefined) {
      this.app.container.singleton(Outbox, async () => {
        const [emitter, store, guard] = await Promise.all([
          this.app.container.resolve<Emitter>(Emitter),
          outbox.store(),
          outbox.guard(),
        ])
        return new Outbox({
          emitter,
          store,
          guard,
          graceMs: outbox.graceMs,
          leaseMs: outbox.leaseMs,
          retry: {
            minDelayMs: outbox.minDelayMs,
            maxDelayMs: outbox.maxDelayMs,
            maxAttempts: outbox.maxAttempts,
          },
        })
      })
      this.app.container.singleton('outbox', () => this.app.container.resolve<Outbox>(Outbox))
    }
  }

  async boot() {
    this.#emitter = await this.app.container.resolve<Emitter>(Emitter)
    BaseEvent.useEmitter(this.#emitter)
    setEmitter(this.#emitter)
  }

  /** Start the outbox relay, once the app is up (the scheduler starts here too). */
  async ready() {
    const config = this.#outboxConfig
    if (config === undefined || this.#relay !== undefined) return
    const outbox = await this.app.container.resolve<Outbox>(Outbox)
    this.#relay = new OutboxRelay(outbox, {
      batchSize: config.batchSize,
      pollIntervalMs: config.pollIntervalMs,
      retentionMs: config.retentionMs,
    })
    this.#relay.start()
  }

  /**
   * Release what the bus holds: every listener, wildcard subscription and
   * request handler. A subscription keeps a JavaScript callback alive in the
   * Rust router, so a provider that only forgot the emitter left them there.
   */
  async shutdown() {
    // The relay first: the round in progress still needs the listeners.
    const relay = this.#relay
    this.#relay = undefined
    await relay?.stop()
    if (!this.#emitter) return
    BaseEvent.resetEmitter(this.#emitter)
    this.#emitter.clearAllListeners()
    const bus = await this.app.container.resolve<EventBus>(EventBus)
    await callNativeAsync(() => bus.clear())
  }
}
