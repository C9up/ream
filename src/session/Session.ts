/**
 * Session — server-side session management.
 *
 * Like AdonisJS Session:
 *   session.get('key')
 *   session.put('key', value)
 *   session.flash('success', 'Saved!')
 *   session.forget('key')
 *
 * Backed by pluggable drivers (cookie, memory, redis).
 */

import type { CookieOptions } from '../http/Response.js'
import type { SessionRedisClientSource } from './drivers/RedisDriver.js'
import {
  E_SESSION_NOT_READY,
  E_SESSION_STORE_NOT_CONDITIONAL,
  E_SESSION_TAGGING_NOT_SUPPORTED,
} from './errors.js'
import { ReadOnlyValuesStore } from './ReadOnlyValuesStore.js'

export interface SessionDriver {
  /**
   * The stored session, or `null` when the store has no entry for this id
   * (AdonisJS `SessionStoreContract.read`).
   *
   * `null` and `{}` mean different things: the first is "no session here",
   * the second "a session that happens to be empty". Without the difference a
   * cookie whose server-side row has expired looked like a live session, and
   * `commit()` touched a row that was not there.
   */
  read(sessionId: string): Promise<Record<string, unknown> | null>
  write(sessionId: string, data: Record<string, unknown>, ttl: number): Promise<void>
  /**
   * Write only over an entry that is still there, in one step; `false` when it
   * is gone, and nothing written.
   *
   * What `commit()` uses for a session that existed when the request came in.
   * A request still running when the same session was logged out, rotated or
   * destroyed everywhere would otherwise write its stale copy back — the user
   * id included — and undo the logout. Upstream writes unconditionally and has
   * that race; this is the named deviation that closes it.
   *
   * Required, and checked when the store is attached: a read followed by a
   * write leaves the race open between the two calls.
   */
  update(sessionId: string, data: Record<string, unknown>, ttl: number): Promise<boolean>
  destroy(sessionId: string): Promise<void>
  touch(sessionId: string, ttl: number): Promise<void>
  /**
   * The session lives with the client, not here: nothing on the server can
   * delete a copy of it. Only the cookie store sets it.
   */
  readonly stateless?: boolean
}

/** One session belonging to a tagged user (AdonisJS `TaggedSession`). */
export interface TaggedSession {
  id: string
  data: Record<string, unknown>
}

/**
 * A driver that can associate a session with a user, so every session a user
 * holds can be listed or destroyed — "log me out everywhere", and "these are
 * your active devices" (AdonisJS `SessionStoreWithTaggingContract`).
 *
 * Only the drivers that keep a queryable index can answer: memory, redis and
 * database. The cookie driver holds no server-side state at all, and the file
 * driver would have to scan the directory on every lookup.
 */
export interface SessionDriverWithTagging extends SessionDriver {
  tag(sessionId: string, userId: string | number): Promise<void>
  untag(sessionId: string, userId: string | number): Promise<void>
  /** Every non-expired session tagged with this user. */
  tagged(userId: string | number): Promise<TaggedSession[]>
}

/** Whether a driver carries the tagging half of the contract. */
export function supportsTagging(driver: SessionDriver): driver is SessionDriverWithTagging {
  return (
    'tag' in driver &&
    typeof driver.tag === 'function' &&
    'tagged' in driver &&
    typeof driver.tagged === 'function'
  )
}

/**
 * The session key the flash bag travels in.
 *
 * One constant rather than three literals: the read, the delete and the write
 * below all have to agree, and they had to agree by hand.
 */
const FLASH_KEY = '__flash'

/** Where `flashAll` / `flashOnly` / `flashExcept` put the request input. */
const FLASH_INPUT_KEY = 'input'

/**
 * The property an object sets to `false` to stay out of the flash store
 * (AdonisJS `STORE_IN_FLASH`, a registry symbol, so any package can set it).
 */
const STORE_IN_FLASH = Symbol.for('store_in_flash')

/** Whether a value may be flashed (AdonisJS `shouldFlashValue`). */
function shouldFlashValue(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return true
  return !(STORE_IN_FLASH in value) || Boolean(Reflect.get(value, STORE_IN_FLASH))
}

/**
 * Input a validation failure never flashes back: credentials and the CSRF
 * token would otherwise sit in clear text in the session store until the next
 * request. Upstream's list plus `passwordConfirmation`, the camelCase spelling
 * the authorization-failure redirect already strips.
 */
const UNFLASHED_INPUT_KEYS = [
  '_csrf',
  '_method',
  'password',
  'password_confirmation',
  'passwordConfirmation',
]

/** Where the intended URL is stored, out of the way of app keys. */
const INTENDED_URL_KEY = '__intended_url'

export interface SessionConfig {
  /**
   * Which store to use — a key of {@link stores}, or a driver name on its own.
   * Read from the environment in the generated config, so a deployment picks
   * its backend without editing a file.
   */
  store?: string
  /** Ream's older spelling of {@link store}. Both are accepted; `store` wins. */
  driver?: string
  /**
   * The stores this application can use, by name:
   * `{ store: 'redis', stores: { redis: … } }`. The selected entry supplies the
   * driver name and its options.
   */
  stores?: Record<string, { driver: string } & Record<string, unknown>>
  /** `file` driver only — the directory session files are written to. */
  location?: string
  /** `database` driver only — the connection to store sessions on. */
  dbConnection?: unknown
  /** `database` driver only — the table holding them (default `sessions`). */
  tableName?: string
  /**
   * `database` driver only — percent chance that a write also sweeps expired
   * rows (AdonisJS `gcProbability`, default 2). `0` turns it off.
   */
  gcProbability?: number
  cookieName?: string
  /**
   * Session lifetime. A bare number is SECONDS; a string carries a unit
   * (`'2h'`), which is how AdonisJS writes it (`age: string | number`).
   */
  age?: number | string
  maxAge?: number // seconds, default 7200 (2h)
  clearWithBrowser?: boolean
  /**
   * When true, re-emit Set-Cookie on every response so the cookie's `maxAge`
   * window slides forward on each request. Active users won't be logged out
   * mid-session; the trade-off is a `Vary: Cookie` side-channel on every
   * response (defeats shared HTTP caches). Default `false` to preserve cache
   * behaviour. Express-session and AdonisJS expose the same toggle.
   */
  rolling?: boolean
  /**
   * `redis` driver only — the quasar connection to store sessions on. Left
   * unset, the default connection is used.
   */
  connection?: string
  /**
   * `redis` driver only — a client to use instead of resolving one through
   * quasar. Anything carrying get/set/del/expire satisfies it, so an app can
   * share the client it already has.
   */
  client?: SessionRedisClientSource
  /** `redis` driver only — key prefix. Defaults to `ream:session:`. */
  prefix?: string
  /**
   * Attributes of the session cookie, for every store. Defaults:
   * `{ path: '/', httpOnly: true, sameSite: 'lax' }`, and `secure` on when
   * `NODE_ENV` is production. Its lifetime comes from {@link age} and
   * {@link clearWithBrowser}, not from here. `httpOnly: false` is refused: a
   * script able to read the session cookie is what turns an XSS into an
   * account takeover.
   */
  cookie?: SessionCookieOptions
}

/** The session cookie attributes an application may set. */
export type SessionCookieOptions = Pick<
  CookieOptions,
  'path' | 'httpOnly' | 'secure' | 'sameSite' | 'domain' | 'partitioned' | 'priority'
>

/**
 * Generate a fresh session ID. Format mirrors AdonisJS / express-session —
 * 32 bytes of base64url entropy (~256 bits). Defined here so `regenerate()`
 * can pick a new id without bringing in a driver dependency.
 */
function generateSessionId(): string {
  const bytes = new Uint8Array(32)
  // `crypto.getRandomValues` is a Node ≥ 19 builtin AND the standard browser
  // API; same call site works on both runtimes without a polyfill.
  crypto.getRandomValues(bytes)
  let str = ''
  for (let i = 0; i < bytes.length; i++) {
    str += String.fromCharCode(bytes[i] ?? 0)
  }
  return btoa(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '')
}

/** A non-null, non-array object — the shape flash data must have to be keyed. */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * An object literal or a null-prototype record: what an object flash merges
 * into key by key. Anything else (a Date, a class instance) is a value that
 * replaces, as with lodash `merge`.
 */
function isMergeableRecord(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === null || prototype === Object.prototype
}

/**
 * Merge `incoming` into `existing` the way AdonisJS merges an object flash
 * (lodash `merge`): records merge key by key, arrays index by index, any other
 * value replaces, and an `undefined` never overwrites a value already there.
 *
 * Neither side is mutated: each merged level is a fresh null-prototype record
 * or a copied array. A key named `__proto__` or `constructor` is therefore an
 * ordinary field, read and written as an own property, and no prototype is
 * ever walked into or changed.
 */
function mergeFlashValue(existing: unknown, incoming: unknown): unknown {
  if (Array.isArray(incoming)) {
    const merged: unknown[] = Array.isArray(existing) ? [...existing] : []
    incoming.forEach((value, index) => {
      if (value === undefined && index in merged) return
      merged[index] = mergeFlashValue(merged[index], value)
    })
    return merged
  }
  if (!isMergeableRecord(incoming)) return incoming
  const merged: Record<string, unknown> = Object.create(null)
  if (isMergeableRecord(existing)) Object.assign(merged, existing)
  mergeFlashRecord(merged, incoming)
  return merged
}

/** Merge every own key of `incoming` into `target` (see {@link mergeFlashValue}). */
function mergeFlashRecord(
  target: Record<string, unknown>,
  incoming: Record<string, unknown>,
): void {
  for (const [key, value] of Object.entries(incoming)) {
    if (value === undefined && Object.hasOwn(target, key)) continue
    target[key] = mergeFlashValue(Object.hasOwn(target, key) ? target[key] : undefined, value)
  }
}

/** A record or an array: what a flash key path walks through. */
type FlashContainer = Record<string, unknown> | unknown[]

/**
 * The path a flash key addresses inside `container` (lodash `castPath`, which
 * AdonisJS's flash store goes through): `form.notice` is `notice` inside
 * `form`, unless `container` already holds `form.notice` as a key of its own.
 */
function flashPath(container: FlashContainer, key: string): string[] {
  return Object.hasOwn(container, key) ? [key] : key.split('.')
}

/**
 * A one-level copy of `value` to write a path into: an array stays an array,
 * an object literal or a null-prototype record becomes a null-prototype
 * record, and anything else is not walked into.
 */
function copyContainer(value: unknown): FlashContainer | undefined {
  if (Array.isArray(value)) return [...value]
  if (!isMergeableRecord(value)) return undefined
  const copy: Record<string, unknown> = Object.create(null)
  return Object.assign(copy, value)
}

/** Set `key` as an own data property: a `__proto__` key is a field, never the prototype. */
function defineField(container: FlashContainer, key: string, value: unknown): void {
  Object.defineProperty(container, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  })
}

/**
 * Write `value` at `path` inside `target` (lodash `set`).
 *
 * Each level on the way is a fresh copy (see {@link copyContainer}), or a new
 * null-prototype record where there was none, so a value flashed earlier is
 * never mutated, and a `__proto__`, `constructor` or `prototype` segment is
 * read and written as an own field: no prototype is walked into or changed.
 */
function setFlashPath(target: FlashContainer, path: readonly string[], value: unknown): void {
  const [key, ...rest] = path
  if (key === undefined) return
  if (rest.length === 0) {
    defineField(target, key, value)
    return
  }
  const fresh: Record<string, unknown> = Object.create(null)
  const level = copyContainer(Object.hasOwn(target, key) ? Reflect.get(target, key) : undefined)
  setFlashPath(level ?? fresh, rest, value)
  defineField(target, key, level ?? fresh)
}

/**
 * Copy the value at `path` in `source` to the same path in `target` when each
 * segment is an own property (lodash `pick` with a key path).
 */
function pickFlashPath(source: FlashContainer, target: FlashContainer, path: string[]): void {
  let current: unknown = source
  for (const key of path) {
    if (typeof current !== 'object' || current === null || !Object.hasOwn(current, key)) return
    current = Reflect.get(current, key)
  }
  setFlashPath(target, path, current)
}

/**
 * Remove the value at `path` from `target` (lodash `omit` with a key path).
 * The levels on the way are copied first, so the record they came from keeps
 * its value.
 */
function omitFlashPath(target: FlashContainer, path: readonly string[]): void {
  const [key, ...rest] = path
  if (key === undefined || !Object.hasOwn(target, key)) return
  if (rest.length === 0) {
    Reflect.deleteProperty(target, key)
    return
  }
  const level = copyContainer(Reflect.get(target, key))
  if (level === undefined) return
  omitFlashPath(level, rest)
  defineField(target, key, level)
}

/** The `errorsBag` summary of a validation failure (AdonisJS's wording). */
const VALIDATION_SUMMARY = 'The form could not be saved. Please check the errors below.'

/** Translates `identifier`, or gives `fallback` when there is no translation. */
export type SessionTranslator = (
  identifier: string,
  data: Record<string, unknown>,
  fallback: string,
) => string

export class Session {
  #data: Record<string, unknown> = {}
  // Null prototype: flashed keys are data, never Object.prototype members.
  #flashData: Record<string, unknown> = Object.create(null)
  /**
   * The previous request's messages `reflash*` keep (AdonisJS's `reflashed`
   * entry). Held apart from {@link #flashData} rather than under a
   * `reflashed` key in it, so an app message named `reflashed` stays its own.
   */
  #reflashed: Record<string, unknown> = Object.create(null)
  #previousFlash: Record<string, unknown> = {}
  #dirty = false
  /** Reads the request's original input; absent outside a request. */
  #readInput?: () => Record<string, unknown>
  /** Translates the validation summary; absent outside a request. */
  #translate?: SessionTranslator
  #sessionId: string
  /**
   * The session id active when the request arrived, captured at construction.
   * The middleware uses this on the way out to migrate driver storage
   * (`driver.write(newId)` + `driver.destroy(oldId)`) when the application
   * called `regenerate()` mid-request.
   */
  readonly #originalSessionId: string
  #regenerated = false
  /** Whether this session was created for THIS request (no incoming cookie). */
  #fresh = false
  /** The store behind it, when there is one — absent for a bare unit-test session. */
  #driver?: SessionDriver
  /** Session lifetime in seconds, used by {@link commit}. */
  #ttl = 0
  /** Whether {@link initiate} already ran, so a second call is a no-op. */
  #initiated = false
  /** The entry vanished while this request ran — see {@link wasLost}. */
  #lost = false
  /**
   * The user {@link tag} associated this request, replayed on the row
   * {@link commit} creates. A store that keeps tags on the row itself (the
   * database store's `user_id`) cannot tag a row that does not exist yet, and
   * at login it never does: the id was just generated or regenerated.
   */
  #tagged?: string | number

  constructor(sessionId: string, data: Record<string, unknown> = {}) {
    this.#sessionId = sessionId
    this.#originalSessionId = sessionId
    this.#hydrate(data)
  }

  /**
   * Seat stored data: the payload becomes the session, and the flash bag it
   * carried becomes THIS request's `old()` / `flashMessages`.
   *
   * Shared by the constructor and {@link initiate}, so a session loaded from
   * the store lands in exactly the same state as one handed its data directly.
   *
   * Taking the bag out MODIFIES the session, as upstream's
   * `this.pull(this.flashKey)` marks its store modified: commit then writes
   * the session back without it (and the cookie store re-emits its cookie).
   * Moved out in memory only, the bag stayed in the store and came back on
   * every request that merely read the session — "Saved!", validation errors
   * and flashed old input stuck to every page.
   */
  #hydrate(data: Record<string, unknown>): void {
    this.#data = { ...data }
    const flash = data[FLASH_KEY]
    this.#previousFlash = isPlainRecord(flash) ? { ...flash } : {}
    if (Object.hasOwn(this.#data, FLASH_KEY)) {
      delete this.#data[FLASH_KEY]
      this.#dirty = true
    }
  }

  /** Current session id. Mutated by `regenerate()`. */
  get sessionId(): string {
    return this.#sessionId
  }

  /**
   * Rotate the session id while preserving the data. The standard mitigation
   * for session-fixation (CWE-384): call this whenever a privilege boundary
   * is crossed — login, role change, sensitive-action confirmation. Warden's
   * `SessionStrategy.login()` calls it automatically before writing the
   * authenticated user id.
   *
   * The new id takes effect inside this Session instance immediately so
   * subsequent `session.get()` / `session.put()` see the same data under
   * the new id. The SessionMiddleware sees `wasRegenerated() === true` on
   * the way out and migrates the driver storage + emits a new Set-Cookie.
   */
  regenerate(): void {
    this.#sessionId = generateSessionId()
    this.#regenerated = true
    this.#dirty = true
  }

  /** @internal — read by SessionMiddleware to detect a mid-request rotation. */
  wasRegenerated(): boolean {
    return this.#regenerated
  }

  /**
   * @internal — the stored entry was gone by the time {@link commit} ran: it
   * was logged out, rotated or destroyed by another request meanwhile. Nothing
   * was written, and the middleware must not hand the browser this id again.
   */
  wasLost(): boolean {
    return this.#lost
  }

  /** @internal — the id captured at request arrival; used to destroy the old driver entry post-regenerate. */
  originalSessionId(): string {
    return this.#originalSessionId
  }

  /** Get a session value. */
  get<T = unknown>(key: string, defaultValue?: T): T {
    // The store is untyped by nature, so `T` is the CALLER's claim about what
    // it put there — one assertion from `unknown`, which is what `T` means
    // here. Going through `any` first widened nothing and hid the intent.
    // OWN keys only: `in` walked the prototype, so an empty session answered
    // `get('toString')` with a function and `has('constructor')` with true.
    if (Object.hasOwn(this.#data, key)) return this.#data[key] as T
    return defaultValue as T
  }

  /** Set a session value. */
  put(key: string, value: unknown): void {
    // Defined, not assigned: `put('__proto__', x)` stores a key like any
    // other instead of replacing the session data's prototype.
    Object.defineProperty(this.#data, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    })
    this.#dirty = true
  }

  /** Check if a key exists. */
  has(key: string): boolean {
    return Object.hasOwn(this.#data, key)
  }

  /** Get all session data. */
  all(): Record<string, unknown> {
    return { ...this.#data }
  }

  /** Remove a key. */
  forget(key: string): void {
    delete this.#data[key]
    this.#dirty = true
  }

  /** Get and remove a key. */
  pull<T = unknown>(key: string, defaultValue?: T): T {
    const value = this.get<T>(key, defaultValue)
    this.forget(key)
    return value
  }

  /** Clear all session data. */
  clear(): void {
    this.#data = {}
    this.#dirty = true
  }

  /** Increment a numeric value. */
  increment(key: string, amount = 1): void {
    const current = this.get<number>(key) ?? 0
    this.put(key, current + amount)
  }

  /** Decrement a numeric value. */
  decrement(key: string, amount = 1): void {
    this.increment(key, -amount)
  }

  // ─── Flash data ───────────────────────────────────────────

  /**
   * @internal Give the session read access to the request's ORIGINAL input.
   *
   * AdonisJS's session holds the HTTP context and reads `request.original()`;
   * ream's Session stays free of it, so the middleware injects a reader. Absent
   * (a session built outside a request), the input-flashing methods flash
   * nothing rather than throwing.
   */
  setInputReader(read: () => Record<string, unknown>): void {
    this.#readInput = read
  }

  /**
   * @internal Give the session the request's translator, for the summary
   * `flashValidationErrors` puts in `errorsBag` (AdonisJS reads `ctx.i18n`).
   */
  setTranslator(translate: SessionTranslator): void {
    this.#translate = translate
  }

  /** The request's original input, or nothing when there is no request. */
  #input(): Record<string, unknown> {
    return this.#readInput?.() ?? {}
  }

  /**
   * Set flash data, available only on the next request.
   *
   * Takes a key and a value, or an object of both (AdonisJS accepts either).
   * A key is a path, as upstream's lodash `set`: `flash('form.notice', 'x')`
   * stores `notice` inside `form`, which `flashMessages.get('form.notice')`
   * and `get('form')` both read on the next request. A key replaces what was
   * flashed at its path; an object is merged deeply into
   * what this request already flashed, as AdonisJS does, so two
   * `flashErrors` calls add up instead of the second replacing the first.
   *
   * As upstream, a key is flashed only with a truthy value, and an object
   * whose `Symbol.for('store_in_flash')` property is falsy is never flashed,
   * under a key or as a value of the object form.
   */
  flash(key: string | Record<string, unknown>, value?: unknown): void {
    if (typeof key === 'string') {
      if (!value || !shouldFlashValue(value)) return
      setFlashPath(this.#flashData, flashPath(this.#flashData, key), value)
    } else {
      // Null prototype: the keys are the caller's, `__proto__` included.
      const flashable: Record<string, unknown> = Object.create(null)
      for (const [name, entry] of Object.entries(key)) {
        if (shouldFlashValue(entry)) flashable[name] = entry
      }
      mergeFlashRecord(this.#flashData, flashable)
    }
    this.#dirty = true
  }

  /**
   * Flash the whole request input for the next request (AdonisJS `flashAll`).
   *
   * Takes NO argument: it reads the request's original input itself, which is
   * what makes `session.flashAll()` before a redirect-back repopulate a form.
   */
  flashAll(): void {
    this.flash(FLASH_INPUT_KEY, this.#input())
  }

  /** Flash only these input keys (AdonisJS `flashOnly`). */
  flashOnly(keys: string[]): void {
    const input = this.#input()
    // Null prototype, like the error bags: the keys are the request's.
    const picked: Record<string, unknown> = Object.create(null)
    for (const key of keys) {
      if (Object.hasOwn(input, key)) picked[key] = input[key]
    }
    this.flash(FLASH_INPUT_KEY, picked)
  }

  /**
   * Flash the request input except these keys (AdonisJS `flashExcept`).
   *
   *   session.flashExcept(['password', '_csrf'])
   */
  flashExcept(keys: string[]): void {
    const omit = new Set(keys)
    // Null prototype, like the error bags: the keys are the request's, and on
    // a plain object an input named `__proto__` would replace the prototype.
    const kept: Record<string, unknown> = Object.create(null)
    for (const [key, value] of Object.entries(this.#input())) {
      if (!omit.has(key)) kept[key] = value
    }
    this.flash(FLASH_INPUT_KEY, kept)
  }

  /**
   * Flash an error collection under `errorsBag` (AdonisJS `flashErrors`) —
   * where the `@error` / `@errors` template tags read from. Merged into what
   * was already flashed there, so several calls add up.
   */
  flashErrors(errors: Record<string, string | string[]>): void {
    this.flash({ errorsBag: errors })
  }

  /**
   * Flash error messages for form fields into `inputErrorsBag` (AdonisJS
   * `flashInputErrors`) -- the bag `flashValidationErrors` fills, so the
   * `@inputError` tag and Photon read them like validation errors. Messages
   * are appended to the ones already flashed for a field in this request.
   *
   *   session.flashInputErrors({ email: 'This email is already registered' })
   */
  flashInputErrors(messages: Record<string, string | string[]>): void {
    // Null prototype, so a field named like an Object.prototype member
    // (`constructor`, `__proto__`) is an own entry, never an inherited value.
    const bag: Record<string, unknown> = Object.create(null)
    const existing = this.#flashData.inputErrorsBag
    if (isPlainRecord(existing)) Object.assign(bag, existing)
    for (const [field, fieldMessages] of Object.entries(messages)) {
      const previous = bag[field]
      const list = Array.isArray(previous) ? previous : previous === undefined ? [] : [previous]
      bag[field] = list.concat(fieldMessages)
    }
    this.flash('inputErrorsBag', bag)
  }

  /**
   * Flash a validation failure the way a form expects it (AdonisJS
   * `flashValidationErrors`): the per-field messages under `inputErrorsBag`,
   * a one-line summary under `errorsBag` (translated through `errors.<code>`
   * with `{ count }` when the request has a translator), and (unless told
   * otherwise) the input, so the redisplayed form keeps what the user typed.
   * Never the password fields nor the CSRF token: those stay out of the
   * session store.
   */
  flashValidationErrors(
    error: { code?: string; messages?: Array<{ field?: string; message?: string }> },
    withInput = true,
  ): void {
    // Null prototype, as in flashInputErrors: a field named `constructor` or
    // `__proto__` would otherwise read an inherited value and throw on push.
    const bag: Record<string, string[]> = Object.create(null)
    for (const message of error.messages ?? []) {
      if (message.field === undefined || message.message === undefined) continue
      const existing = bag[message.field] ?? []
      existing.push(message.message)
      bag[message.field] = existing
    }
    this.flash('inputErrorsBag', bag)
    const code = error.code ?? 'E_VALIDATION_ERROR'
    const count = error.messages?.length ?? 0
    const summary =
      this.#translate?.(`errors.${code}`, { count }, VALIDATION_SUMMARY) ?? VALIDATION_SUMMARY
    this.flashErrors({ [code]: summary })
    if (withInput) this.flashExcept(UNFLASHED_INPUT_KEYS)
  }

  /**
   * Keep the PREVIOUS request's flash data for one more request (AdonisJS
   * `reflash`) — what a redirect chain needs so a message survives the hop.
   *
   * The kept messages sit under their own entry, below this request's: a
   * message flashed in this request wins, before or after the reflash. A later
   * `reflash*` call replaces what an earlier one kept, as upstream.
   */
  reflash(): void {
    this.reflashExcept([])
  }

  /**
   * Keep only these keys of the previous flash data (AdonisJS `reflashOnly`).
   * A key is a path, as with lodash `pick`: `errorsBag.email` keeps that one
   * message inside `errorsBag`.
   */
  reflashOnly(keys: string[]): void {
    // Null prototype: a stored key named `__proto__` stays an ordinary field.
    const kept: Record<string, unknown> = Object.create(null)
    for (const key of keys) {
      pickFlashPath(this.#previousFlash, kept, flashPath(this.#previousFlash, key))
    }
    this.#keepReflashed(kept)
  }

  /**
   * Keep the previous flash data except these keys (AdonisJS `reflashExcept`).
   * A key is a path, as with lodash `omit`: `errorsBag.email` drops that one
   * message and keeps the rest of `errorsBag`.
   */
  reflashExcept(keys: string[]): void {
    // Null prototype: a stored key named `__proto__` stays an ordinary field.
    const kept: Record<string, unknown> = Object.create(null)
    Object.assign(kept, this.#previousFlash)
    for (const key of keys) omitFlashPath(kept, flashPath(kept, key))
    this.#keepReflashed(kept)
  }

  /** Replace what an earlier `reflash*` call kept. */
  #keepReflashed(kept: Record<string, unknown>): void {
    this.#reflashed = kept
    this.#dirty = true
  }

  /**
   * The flash bag {@link commit} writes (AdonisJS `commit`): the reflashed
   * messages first, this request's own over them.
   *
   * Upstream keeps the reflashed messages under a `reflashed` key of the
   * flash store and spreads that key at commit, so an app message named
   * `reflashed` is lost (a string is spread into its characters, an object
   * into its fields). Holding them in their own field is the named deviation
   * that keeps such a message as it was flashed.
   */
  #outgoingFlash(): Record<string, unknown> {
    // Null prototype: a key named `__proto__` stays an ordinary field.
    const flash: Record<string, unknown> = Object.create(null)
    return Object.assign(flash, this.#reflashed, this.#flashData)
  }

  // ─── Intended URL ─────────────────────────────────────────

  /**
   * Remember where the user was heading (AdonisJS `setIntendedUrl`).
   *
   * An auth middleware stores it before redirecting to the login page, so the
   * user lands back on the page they asked for instead of a generic dashboard.
   */
  setIntendedUrl(url: string): void {
    this.put(INTENDED_URL_KEY, url)
  }

  /** The remembered URL, or null. */
  getIntendedUrl(): string | null {
    const url = this.get<string>(INTENDED_URL_KEY)
    return typeof url === 'string' ? url : null
  }

  /** Read it and forget it — the usual call right after a successful login. */
  pullIntendedUrl(): string | null {
    const url = this.getIntendedUrl()
    this.clearIntendedUrl()
    return url
  }

  clearIntendedUrl(): void {
    this.forget(INTENDED_URL_KEY)
  }

  /**
   * What the PREVIOUS request flashed for this one (AdonisJS `flashMessages`).
   *
   * A property holding a store, not a method returning a record: that is the
   * AdonisJS shape, and it is what lets a controller or template read a nested
   * failure with `session.flashMessages.get('errors.email')`. `all()` gives
   * back the plain object.
   */
  get flashMessages(): ReadOnlyValuesStore {
    return new ReadOnlyValuesStore(this.#previousFlash)
  }

  /**
   * Get a specific flash message from the previous request. A key is a path,
   * as `flash()` writes it, unless the flash holds it as a key of its own.
   */
  old<T = unknown>(key: string, defaultValue?: T): T {
    // Same contract as `get`: `T` is the caller's claim about a store that is
    // untyped by nature.
    const value = Object.hasOwn(this.#previousFlash, key)
      ? this.#previousFlash[key]
      : this.flashMessages.get(key)
    if (value !== undefined) return value as T
    return defaultValue as T
  }

  // ─── Serialization ────────────────────────────────────────

  /** Serialize for storage. Includes flash data for next request. */
  toJSON(): Record<string, unknown> {
    const result = { ...this.#data }
    const flash = this.#outgoingFlash()
    if (Object.keys(flash).length > 0) {
      result[FLASH_KEY] = flash
    }
    return result
  }

  isDirty(): boolean {
    return this.#dirty
  }

  /** AdonisJS spelling of {@link isDirty}. */
  get hasBeenModified(): boolean {
    return this.#dirty
  }

  /**
   * Whether this session was created during THIS request — no session cookie
   * came in with it (AdonisJS `fresh`).
   */
  get fresh(): boolean {
    return this.#fresh
  }

  /**
   * Whether the session holds nothing (AdonisJS `isEmpty`). Flash data counts:
   * a session carrying only a flash message still has something to write.
   */
  get isEmpty(): boolean {
    return Object.keys(this.#data).length === 0 && Object.keys(this.#outgoingFlash()).length === 0
  }

  /**
   * Whether writes are refused (AdonisJS `readonly`). Always false here: ream
   * has no read-only session mode, and reporting `true` would tell a caller
   * its writes were dropped when they were not.
   */
  /**
   * The options this session was seated with (AdonisJS `config`).
   *
   * What `setStore` was told: whether the session is fresh, and how long it
   * lives. Read-only — changing it after the fact would not move the entry
   * already written.
   */
  get config(): { fresh: boolean; ttl: number } {
    return { fresh: this.#fresh, ttl: this.#ttl }
  }

  /**
   * The key the flash bag is stored under inside the session (AdonisJS
   * `flashKey`).
   *
   * Exposed so a store that has to reason about the payload — a migration, a
   * debug screen — does not have to hardcode the string.
   */
  get flashKey(): string {
    return FLASH_KEY
  }

  /**
   * What has been flashed for the NEXT request (AdonisJS
   * `responseFlashMessages`).
   *
   * A copy: flashing goes through `flash()`, which is where the value checks
   * live. `flashMessages` is the other half — what the PREVIOUS request left
   * for this one.
   *
   * The bag as {@link commit} writes it, reflashed messages included: upstream
   * shows its raw store, where they sit under a `reflashed` key that ream does
   * not have (see {@link #outgoingFlash}).
   */
  get responseFlashMessages(): ReadOnlyValuesStore {
    return new ReadOnlyValuesStore(this.#outgoingFlash())
  }

  /**
   * Whether `regenerate()` ran this request (AdonisJS `hasRegeneratedSession`).
   *
   * The id changed, so anything holding the old one — a cookie already
   * written, an external store keyed by session id — is stale. It was tracked
   * internally and never exposed, so only this class could act on it.
   */
  get hasRegeneratedSession(): boolean {
    return this.#regenerated
  }

  get readonly(): boolean {
    return false
  }

  /**
   * @internal Wire the store this session lives in. Called by
   * `SessionMiddleware`; a session built by hand in a test has none, and
   * {@link initiate} / {@link commit} then have nothing to do.
   */
  setStore(driver: SessionDriver, options: { fresh: boolean; ttl: number }): void {
    // A store written in JavaScript, or against the older contract, reaches
    // here without the method the type requires.
    if (typeof Reflect.get(driver, 'update') !== 'function') {
      throw new E_SESSION_STORE_NOT_CONDITIONAL()
    }
    this.#driver = driver
    this.#fresh = options.fresh
    this.#ttl = options.ttl
  }

  /**
   * Load the session from its store (AdonisJS `initiate`).
   *
   * Idempotent, as upstream: calling it twice is a no-op, so a middleware that
   * runs on a sub-request cannot wipe what the outer one already read.
   */
  async initiate(): Promise<void> {
    if (this.#initiated || this.#driver === undefined) return
    this.#initiated = true
    const stored = await this.#driver.read(this.#sessionId)
    // The store is the authority on existence: a cookie can outlive the row it
    // points at, and that session is fresh however old its id is.
    if (stored === null) this.#fresh = true
    this.#hydrate(stored ?? {})
  }

  /**
   * Persist the session to its store (AdonisJS `commit`).
   *
   * - regenerated: write under the NEW id first, then drop the old entry, so a
   *   crash between the two leaves the user with a valid session under one id
   *   rather than none.
   * - modified: write.
   * - untouched but pre-existing: touch, to slide the expiry.
   * - untouched and brand new: nothing. Writing here would hand out a session
   *   id pointing at a row nobody asked for.
   */
  async commit(): Promise<void> {
    const driver = this.#driver
    if (driver === undefined) return
    if (this.#regenerated) {
      await this.#create(driver)
      try {
        await driver.destroy(this.#originalSessionId)
      } catch {
        // Benign: a stale entry the TTL reclaims. The session is already live
        // under the new id, and failing the request here would be worse.
      }
      return
    }
    if (this.#dirty) {
      if (this.#fresh) {
        await this.#create(driver)
        return
      }
      this.#lost = !(await driver.update(this.#sessionId, this.toJSON(), this.#ttl))
      return
    }
    if (!this.#fresh) await driver.touch(this.#sessionId, this.#ttl)
  }

  /**
   * Write the row of an id this request created, then carry the tag set
   * before it existed — whatever the order of `regenerate()`, `put()` and
   * `tag()` in the request. Without it the database store wrote the row of a
   * fresh login with no user, and "log out everywhere" found nothing.
   */
  async #create(driver: SessionDriver): Promise<void> {
    await driver.write(this.#sessionId, this.toJSON(), this.#ttl)
    if (this.#tagged !== undefined) {
      await this.#taggingDriver('tag').tag(this.#sessionId, this.#tagged)
    }
  }

  /**
   * Whether ending this session on the server ends every copy of it.
   *
   * False under the cookie store, where the session travels with the client:
   * a logout replaces the cookie in one browser and cannot reach a copy. What
   * an auth guard reads to refuse signing in on a store it cannot revoke.
   */
  get revocable(): boolean {
    return this.#driver !== undefined && this.#driver.stateless !== true
  }

  /**
   * Whether the store behind this session can tag sessions with a user
   * (AdonisJS `supportsTagging`). False under the cookie and file drivers.
   */
  supportsTagging(): boolean {
    return this.#driver !== undefined && supportsTagging(this.#driver)
  }

  /**
   * Associate this session with a user, so every session that user holds can
   * be found later (AdonisJS `tag`) — what "log out from all my devices" and
   * "your active sessions" are built on. Call it at login.
   */
  async tag(userId: string | number): Promise<void> {
    await this.#taggingDriver('tag').tag(this.#sessionId, userId)
    // Also remembered: when this request created the id (a new session, or
    // `regenerate()` at login), the row does not exist yet, and `commit()`
    // tags the row it writes.
    this.#tagged = userId
  }

  /** Drop the association made by {@link tag} (AdonisJS `untag`). Call it at logout. */
  async untag(userId: string | number): Promise<void> {
    await this.#taggingDriver('untag').untag(this.#sessionId, userId)
    if (this.#tagged !== undefined && String(this.#tagged) === String(userId)) {
      this.#tagged = undefined
    }
  }

  /**
   * The store, asserted to support tagging. Throws naming the method rather
   * than resolving to a no-op: a login that believes it tagged the session
   * would leave "log out everywhere" silently doing nothing.
   */
  #taggingDriver(method: string): SessionDriverWithTagging {
    if (this.#driver === undefined) {
      throw new E_SESSION_NOT_READY(method)
    }
    if (!supportsTagging(this.#driver)) {
      throw new E_SESSION_TAGGING_NOT_SUPPORTED(method)
    }
    return this.#driver
  }
}
