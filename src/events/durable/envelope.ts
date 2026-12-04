/**
 * The envelope a durable event travels in: what the outbox stores, what the
 * relay hands back to the emitter, and what a delivery reports on.
 *
 * Its `data` is always a JSON value, on the fast path and from a stored row
 * alike, so a subscriber sees the same thing either way: plain objects, no
 * methods, dates turned into ISO strings.
 */

import { randomUUID } from 'node:crypto'
import { E_EVENTS_INVALID_ARGUMENT } from '../../errors/codes.js'

/**
 * A domain event an app can declare without importing ream. Every object with
 * a string `type` and a string `eventId` is one. A `BaseEvent` subclass
 * qualifies too: its type is its `eventName` and its id is made when it is
 * recorded.
 */
export interface DomainEvent {
  readonly type: string
  readonly eventId: string
}

export interface EventEnvelope {
  /** Stable name of the event, independent of the class name. */
  readonly type: string
  /** Unique id: the key deliveries are deduplicated on. */
  readonly eventId: string
  /** The event passed through JSON: what every subscriber receives. */
  readonly data: unknown
  /** When the event happened (ISO 8601). */
  readonly occurredAt: string
  /** The correlation id active where the event was recorded. */
  readonly correlationId?: string
  /**
   * The durable subscribers the recording process had for `type`, set by
   * `outbox.record()`. A delivery leaves the event in the outbox until each of
   * them has succeeded, even when it runs in a process that lacks some of
   * them (an older build during a rolling deploy, a worker that registers
   * fewer).
   */
  readonly subscribers?: readonly string[]
}

type MethodKeys<T> = {
  [K in keyof T]: T[K] extends (...args: never[]) => unknown ? K : never
}[keyof T]

/**
 * What a subscriber receives for a class event: the instance's fields once
 * through JSON. Methods are gone and dates are strings.
 */
export type EventData<T> = T extends Date
  ? string
  : T extends ReadonlyArray<infer U>
    ? EventData<U>[]
    : T extends object
      ? { [K in Exclude<keyof T, MethodKeys<T>>]: EventData<T[K]> }
      : T

/** The name a class event goes by: its static `eventName`, else its class name in dot case. */
export function eventNameOf(cls: { readonly name: string }): string {
  const declared: unknown = Reflect.get(cls, 'eventName')
  if (typeof declared === 'string' && declared !== '') return declared
  return cls.name.replace(/([a-z])([A-Z])/g, '$1.$2').toLowerCase()
}

/**
 * Build the envelope of an event.
 *
 * - `type`: the event's own string `type`, else the name of its class. A plain
 *   object without a `type` has no name to be delivered under and is refused.
 * - `eventId`: the event's own string `eventId`, else a new UUID.
 * - `data`: the event through JSON. One that does not serialize (a cycle, a
 *   BigInt) is refused here, before anything is stored.
 */
export function envelopeOf(event: object, correlationId?: string): EventEnvelope {
  const ownType: unknown = Reflect.get(event, 'type')
  const ownId: unknown = Reflect.get(event, 'eventId')
  const ownDate: unknown = Reflect.get(event, 'occurredAt')
  const ctor: unknown = Reflect.get(event, 'constructor')

  let type: string
  if (typeof ownType === 'string' && ownType !== '') {
    type = ownType
  } else if (typeof ctor === 'function' && ctor !== Object) {
    type = eventNameOf(ctor)
  } else {
    throw new E_EVENTS_INVALID_ARGUMENT([
      'A durable event needs a string `type` (or must be an instance of an event class)',
    ])
  }

  if (!isDeliveryKey(type)) {
    throw new E_EVENTS_INVALID_ARGUMENT([
      'A durable event type must be 1 to 200 characters without control characters',
    ])
  }

  let data: unknown
  try {
    const text = JSON.stringify(event)
    data = text === undefined ? null : JSON.parse(text)
  } catch (err) {
    throw new E_EVENTS_INVALID_ARGUMENT([
      `Event '${type}' does not serialize to JSON: ${err instanceof Error ? err.message : String(err)}`,
    ])
  }

  if (typeof ownId === 'string' && !isDeliveryKey(ownId)) {
    throw new E_EVENTS_INVALID_ARGUMENT([
      `Event '${type}': eventId must be 1 to 200 characters without control characters`,
    ])
  }

  return {
    type,
    eventId: typeof ownId === 'string' ? ownId : randomUUID(),
    data,
    occurredAt:
      ownDate instanceof Date
        ? ownDate.toISOString()
        : typeof ownDate === 'string' && ownDate !== ''
          ? ownDate
          : new Date().toISOString(),
    ...(correlationId === undefined ? {} : { correlationId }),
  }
}

/**
 * The subscribers an envelope expects, when it names them: `undefined` for an
 * envelope built by `deliver()` or stored before the field existed, and for a
 * value that is not a list of subscriber names (a row edited by hand).
 */
export function expectedSubscribersOf(envelope: {
  readonly subscribers?: unknown
}): readonly string[] | undefined {
  const names: unknown = envelope.subscribers
  if (!Array.isArray(names)) return undefined
  const listed: readonly unknown[] = names
  const valid: string[] = []
  for (const name of listed) {
    if (typeof name !== 'string' || !isDeliveryKey(name)) return undefined
    valid.push(name)
  }
  return valid
}

/**
 * Whether a string can be half of a deduplication key: a subscriber name or an
 * event id. Bounded, and free of control characters, so a key built from the
 * two (joined on NUL) cannot be forged from either side and a stored key has
 * a known size.
 */
export function isDeliveryKey(value: string): boolean {
  if (value.length === 0 || value.length > 200) return false
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return false
  }
  return true
}
