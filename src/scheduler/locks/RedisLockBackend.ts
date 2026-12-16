/**
 * Redis lock backend — the one a second replica needs.
 *
 * Without a shared lock, every instance of an application runs every
 * scheduled task on every tick: a nightly invoice run goes out N times,
 * a reminder email arrives N times, and nothing in the logs says so.
 * `MemoryLockBackend` does not close that gap — each process keeps its
 * own map — and the scheduler locks nothing at all by default.
 *
 * No import of a Redis package. The client is taken structurally — `set`,
 * `evalsha` and `script` — so this works against a `@c9up/quasar` connection
 * without ream depending on quasar, which is an optional peer.
 *
 * The release script runs by its digest (EVALSHA), loaded with SCRIPT LOAD
 * the first time Redis answers that it does not know it. A client that only
 * answers EVAL is no longer enough: supply-chain scanners report a `.eval`
 * call as dynamic code execution, and EVALSHA does not resend the script.
 */

import { createHash, randomUUID } from 'node:crypto'
import { assertValidTtl, type LockBackend } from './LockBackend.js'

/** The commands this issues. Any client answering them will do. */
export interface LockRedisClient {
  /** `SET key value PX <ttl> NX` — answers null when the key already exists. */
  set(key: string, value: string, ...args: unknown[]): Promise<unknown>
  /** `EVALSHA sha1 numKeys ...` — runs the compare-and-delete release and the renewal. */
  evalsha(sha1: string, numKeys: number, ...args: unknown[]): Promise<unknown>
  /** `SCRIPT LOAD script` — when Redis answers NOSCRIPT to the above. */
  script(subcommand: 'LOAD', script: string): Promise<unknown>
}

/**
 * How the backend gets its client: the client itself, or something that
 * answers with one.
 *
 * The resolver form is what a config file needs. `config/scheduler.ts` is
 * read before the application boots, so the connection does not exist yet
 * and cannot be awaited there — a function defers the lookup to the first
 * task that fires.
 */
export type LockRedisResolver = LockRedisClient | (() => LockRedisClient | Promise<LockRedisClient>)

export interface RedisLockBackendOptions {
  /** Key prefix. Default `"ream:schedule:lock:"`. */
  prefix?: string
}

/**
 * Release only a lease we still hold.
 *
 * A plain `DEL` is the classic way to break this: a task that outlives its
 * TTL loses the lock, another instance acquires it and starts running, and
 * the first one then deletes THAT instance's lease on its way out — leaving
 * the name free while a task is still running under it. Comparing the token
 * before deleting makes the release a no-op once the lease is no longer ours.
 */
const RELEASE = `
if redis.call('get', KEYS[1]) == ARGV[1] then
  return redis.call('del', KEYS[1])
end
return 0
`
const RELEASE_SHA = createHash('sha1').update(RELEASE).digest('hex')

/**
 * Renew only a lease we still hold - the same compare as {@link RELEASE},
 * so a renewal can never stretch another instance's lease.
 */
const EXTEND = `
if redis.call('get', KEYS[1]) == ARGV[1] then
  return redis.call('pexpire', KEYS[1], ARGV[2])
end
return 0
`
const EXTEND_SHA = createHash('sha1').update(EXTEND).digest('hex')

function isNoScript(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith('NOSCRIPT')
}

export class RedisLockBackend implements LockBackend {
  readonly #source: LockRedisResolver
  readonly #prefix: string
  #resolved: Promise<LockRedisClient> | undefined
  /** Our token per held name, so a release can prove the lease is ours. */
  readonly #tokens = new Map<string, string>()

  constructor(client: LockRedisResolver, options: RedisLockBackendOptions = {}) {
    this.#source = client
    this.#prefix = options.prefix ?? 'ream:schedule:lock:'
  }

  /**
   * The client, resolved once and kept. Only a success is kept: a lookup
   * that fails (the connection is not registered yet at boot, Redis is
   * briefly down) is forgotten so the next task retries it, instead of
   * every lock failing with the same error until the process restarts.
   */
  #client(): Promise<LockRedisClient> {
    if (!this.#resolved) {
      const source = this.#source
      const pending = (async () => (typeof source === 'function' ? source() : source))()
      this.#resolved = pending
      pending.catch(() => {
        if (this.#resolved === pending) this.#resolved = undefined
      })
    }
    return this.#resolved
  }

  #key(name: string): string {
    return `${this.#prefix}${name}`
  }

  /**
   * `SET key token PX ttl NX` — one round trip, atomic on the server, which
   * is what makes the decision the same for every instance asking at once.
   *
   * The TTL is what recovers the lock after a crash: an instance that dies
   * holding it never releases, and the lease simply expires.
   */
  async acquire(name: string, ttlMs: number): Promise<boolean> {
    assertValidTtl(ttlMs)
    const client = await this.#client()
    const token = randomUUID()
    // Redis takes an integer number of milliseconds; a fractional TTL is a
    // protocol error, not a rounding detail.
    const result = await client.set(this.#key(name), token, 'PX', Math.ceil(ttlMs), 'NX')
    if (result === null || result === undefined) return false
    this.#tokens.set(name, token)
    return true
  }

  /**
   * Idempotent, as the contract requires: releasing a name this instance
   * never acquired — or one whose lease has since expired — does nothing.
   */
  async release(name: string): Promise<void> {
    const token = this.#tokens.get(name)
    if (token === undefined) return
    this.#tokens.delete(name)
    await this.#script(RELEASE, RELEASE_SHA, this.#key(name), token)
  }

  /**
   * Compare-and-PEXPIRE: answers `false` once the key holds another token
   * or none - the lease is lost, and renewing it would take someone else's.
   */
  async extend(name: string, ttlMs: number): Promise<boolean> {
    assertValidTtl(ttlMs)
    const token = this.#tokens.get(name)
    if (token === undefined) return false
    const renewed = await this.#script(EXTEND, EXTEND_SHA, this.#key(name), token, Math.ceil(ttlMs))
    return renewed === 1
  }

  /** Run a script by its digest, loading it once when Redis does not know it. */
  async #script(script: string, sha: string, key: string, ...args: unknown[]): Promise<unknown> {
    const client = await this.#client()
    try {
      return await client.evalsha(sha, 1, key, ...args)
    } catch (error) {
      // Only "unknown script" is retried: it means the script did not run.
      // Any other error may have come after it ran.
      if (!isNoScript(error)) throw error
      await client.script('LOAD', script)
      return client.evalsha(sha, 1, key, ...args)
    }
  }
}
