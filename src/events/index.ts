/**
 * `@c9up/ream/events` — the event bus, part of ream core. A basic
 * in-process emitter works with zero external
 * infrastructure; the Redis store is an opt-in `redis-store` build feature.
 *
 * App-facing surface: `Emitter` (string + class events, wildcard, request/
 * reply), `BaseEvent` (typed event classes), and `EventsProvider` (wires the
 * `events`/`emitter` container tokens). The Rust-backed `EventBus` is the
 * low-level native binding, exposed for advanced use.
 */

export type { Duration, EventsConfig, EventsOutboxConfig } from './config.js'
export { defineConfig } from './config.js'
export {
  type ClaimResult,
  type DeliveryGuard,
  type MarkResult,
  MemoryDeliveryGuard,
  type TransactionalDeliveryGuard,
} from './durable/DeliveryGuard.js'
export type { DomainEvent, EventData, EventEnvelope } from './durable/envelope.js'
export { MemoryOutboxStore, MemoryOutboxTransaction } from './durable/MemoryOutboxStore.js'
export {
  type DeadLetter,
  type DeadLetterEvent,
  Outbox,
  type OutboxOptions,
  type OutboxRetry,
  type OutboxRow,
  type OutboxStore,
} from './durable/Outbox.js'
export { OutboxRelay, type OutboxRelayOptions } from './durable/OutboxRelay.js'
export type { AsyncUnsubscribeFunction, UnsubscribeFunction } from './Emitter.js'
export {
  BaseEvent,
  type ContainerResolver,
  type DeliveryFailure,
  type DeliveryHook,
  type DeliveryInfo,
  type DeliveryOptions,
  type DeliveryReport,
  type DurableListener,
  Emitter,
  type ListenerClass,
} from './Emitter.js'
export {
  type BufferedEvent,
  type BufferedEventName,
  type EventFinder,
  EventsBuffer,
} from './EventsBuffer.js'
export type { EventsAppContext } from './EventsProvider.js'
export { default as EventsProvider } from './EventsProvider.js'
export { EventBus } from './native.js'
