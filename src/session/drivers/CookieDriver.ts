import { E_SESSION_MISSING_SECRET } from '../../errors/codes.js'
import { isPlainObject } from '../../helpers/is.js'
import { CookieSigner } from '../../security/CookieSigner.js'
import type { SessionDriver } from '../Session.js'

/**
 * Cookie session driver — stores session data in an encrypted cookie (AES-256-GCM).
 * Stateless on the server. Limited by cookie size (~4KB).
 * Requires a secret for encryption.
 *
 * Sealed for the cookie's name, as upstream seals every encrypted cookie, so a
 * value encrypted for another cookie under the same key cannot be presented as
 * the session. And sealed with its expiry — the named deviation: upstream
 * leaves expiry to the browser's `maxAge`, which a copied cookie does not
 * obey, so a session lifted from a browser stayed valid for as long as the key
 * did. Here a value older than the session's lifetime opens as nothing.
 */
export class CookieDriver implements SessionDriver {
  #signer: CookieSigner
  readonly #purpose: string
  readonly stateless = true

  constructor(secret: string, cookieName = 'ream_session') {
    if (!secret) {
      throw new E_SESSION_MISSING_SECRET([
        'CookieDriver requires a secret for session encryption. Set session.secret in your config.',
      ])
    }
    this.#signer = new CookieSigner(secret)
    this.#purpose = cookieName
  }

  async read(sessionId: string): Promise<Record<string, unknown> | null> {
    if (!sessionId) return null
    const decrypted = this.#signer.decrypt(sessionId, this.#purpose)
    if (typeof decrypted !== 'string') return null
    try {
      const parsed: unknown = JSON.parse(decrypted)
      return isPlainObject(parsed) ? parsed : null
    } catch {
      return null
    }
  }

  async write(_sessionId: string, _data: Record<string, unknown>, _ttl: number): Promise<void> {
    // Cookie driver writes via the response cookie — handled by middleware
  }

  async update(_sessionId: string, _data: Record<string, unknown>, _ttl: number): Promise<boolean> {
    // Cookie driver writes via the response cookie — handled by middleware
    return true
  }

  async destroy(_sessionId: string): Promise<void> {
    // Cookie deletion handled by middleware setting maxAge=0
  }

  async touch(_sessionId: string, _ttl: number): Promise<void> {
    // Cookie renewal handled by middleware
  }

  /** Encode session data for cookie storage (encrypted), valid for `ttl` seconds. */
  encode(data: Record<string, unknown>, ttl: number): string {
    return this.#signer.encrypt(JSON.stringify(data), ttl * 1000, this.#purpose)
  }
}
