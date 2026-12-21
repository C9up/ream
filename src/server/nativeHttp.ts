/**
 * The native HTTP server's request path, seen from JavaScript.
 *
 * A request crosses the native boundary once, as an id, one string holding
 * every field but the body, and the body. This class reads that string lazily:
 * the fields a request never touches (headers, cookies, the address chain) are
 * never built. The answer leaves in one `respond` call, with the header block
 * as one string, instead of a promise the native side would have to chain on.
 *
 * The layout is the one `RequestPayload` writes in `crates/ream-http-napi`:
 * fields joined by NUL, so no field holds a NUL (hyper refuses one in a method,
 * a URI or a header value).
 */

import type { HttpKernelRequest, HttpKernelResponse } from '../HttpKernel.js'
import type { RawRequest } from '../http/Request.js'
import type { HyperServer } from '../native/generated.js'
import type { Dict } from '../types/helpers.js'

const SEPARATOR = '\0'
const FLAG_PEER_TRUSTED = 1
const FLAG_BODY_TOO_LARGE = 2
const FLAG_WEBSOCKET = 4
const FLAGS_AT = 5
const BODY_ENCODING_AT = 6
/** Where the address chain starts: its length, then the addresses. */
const IP_COUNT_AT = 7

type Multipart = NonNullable<RawRequest['multipart']>

function isMultipart(value: unknown): value is Multipart {
  return (
    typeof value === 'object' &&
    value !== null &&
    'fields' in value &&
    Array.isArray(value.fields) &&
    'files' in value &&
    Array.isArray(value.files)
  )
}

/** A request as the native server hands it over, every field read on demand. */
export class NativeRequest implements HttpKernelRequest, RawRequest {
  readonly body: string
  readonly #fields: string[]
  readonly #flags: number
  readonly #ipCount: number
  readonly #cookieCount: number
  readonly #multipart: Multipart | undefined
  #headers: Dict | undefined
  #cookies: Dict | undefined

  constructor(head: string, body: string, multipart: unknown) {
    this.body = body
    this.#fields = head.split(SEPARATOR)
    this.#flags = Number(this.#fields[FLAGS_AT])
    this.#ipCount = Number(this.#fields[IP_COUNT_AT])
    this.#cookieCount = Number(this.#fields[IP_COUNT_AT + 1 + this.#ipCount])
    this.#multipart = isMultipart(multipart) ? multipart : undefined
  }

  get method(): string {
    return this.#fields[0] ?? ''
  }

  get path(): string {
    return this.#fields[1] ?? ''
  }

  get query(): string {
    return this.#fields[2] ?? ''
  }

  get remoteAddr(): string {
    return this.#fields[3] ?? ''
  }

  get ip(): string {
    return this.#fields[4] ?? ''
  }

  get bodyEncoding(): 'utf8' | 'base64' {
    return this.#fields[BODY_ENCODING_AT] === 'base64' ? 'base64' : 'utf8'
  }

  get peerTrusted(): boolean {
    return (this.#flags & FLAG_PEER_TRUSTED) !== 0
  }

  get bodyTooLarge(): boolean {
    return (this.#flags & FLAG_BODY_TOO_LARGE) !== 0
  }

  get websocket(): boolean {
    return (this.#flags & FLAG_WEBSOCKET) !== 0
  }

  get multipart(): Multipart | undefined {
    return this.#multipart
  }

  get ips(): string[] {
    return this.#fields.slice(IP_COUNT_AT + 1, IP_COUNT_AT + 1 + this.#ipCount)
  }

  get cookies(): Dict {
    this.#cookies ??= this.#pairs(IP_COUNT_AT + 2 + this.#ipCount, this.#cookieCount * 2)
    return this.#cookies
  }

  get headers(): Dict {
    const start = IP_COUNT_AT + 2 + this.#ipCount + this.#cookieCount * 2
    this.#headers ??= this.#pairs(start, this.#fields.length - start)
    return this.#headers
  }

  #pairs(start: number, count: number): Dict {
    const out: Dict = {}
    const end = start + count
    for (let at = start; at < end; at += 2) {
      out[this.#fields[at] ?? ''] = this.#fields[at + 1] ?? ''
    }
    return out
  }
}

/**
 * The response's header block: names and values alternating, NUL-separated. A
 * header whose name or value holds a NUL is left out, as the native layer
 * leaves out any header it cannot send; letting it through would split into
 * extra headers the application never set.
 */
function headerBlock(headers: Dict): string {
  let block = ''
  for (const name of Object.keys(headers)) {
    const value = headers[name]
    if (typeof value !== 'string') throw new TypeError(`Header ${name} is not a string`)
    if (name.includes(SEPARATOR) || value.includes(SEPARATOR)) continue
    block +=
      block === '' ? `${name}${SEPARATOR}${value}` : `${SEPARATOR}${name}${SEPARATOR}${value}`
  }
  return block
}

/** What {@link answer} needs of the native server. */
type Answerer = Pick<HyperServer, 'respond' | 'failRequest'>

/**
 * Run the handler and send what it returns. Whatever goes wrong, the request
 * ends in a 500: a handler that throws or rejects, and an answer the native
 * side refuses. The returned promise never rejects.
 */
async function answer(
  server: Answerer,
  id: number,
  callback: (request: NativeRequest) => Promise<HttpKernelResponse>,
  head: string,
  body: string,
  multipart: unknown,
): Promise<void> {
  try {
    const response = await callback(new NativeRequest(head, body, multipart))
    server.respond(
      id,
      response.status,
      headerBlock(response.headers),
      response.body,
      response.streamId,
      response.websocketId,
    )
  } catch {
    server.failRequest(id)
  }
}

/**
 * The native server with the handler contract the kernel uses: a function from
 * a request to a promise of a response. Every other method is the native one.
 */
export function withRequestHandler(Native: typeof HyperServer) {
  return class extends Native {
    onRequest(callback: (request: NativeRequest) => Promise<HttpKernelResponse>): void {
      this.onNativeRequest((id, head, body, multipart) => {
        void answer(this, id, callback, head, body, multipart)
      })
    }
  }
}
