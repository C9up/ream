/**
 * The request path across the native boundary: one string holding every field
 * but the body, read lazily, and one `respond` call for the answer.
 *
 * What the old object-per-request crossing did, this one must do identically:
 * header names lowercased, repeated lines joined the way Node joins them, a
 * binary body intact, a stream that outlives the handler, and a client that
 * leaves before the answer. What is new is the NUL-separated encoding, so the
 * tests also check that nothing a client or a handler writes can split a field.
 */
import { connect } from 'node:net'
import { describe, expect, it } from 'vitest'
import { NativeRequest } from '../../../src/server/nativeHttp.js'
import { HyperServer } from './loader.js'
import { track } from './servers.js'

const networkAllowed = process.env.REAM_SKIP_NETWORK_TESTS !== '1'
const describeIfNetwork = networkAllowed ? describe : describe.skip

type Server = InstanceType<typeof HyperServer>

async function start(
  handler: (
    request: NativeRequest,
    server: Server,
  ) => Promise<{
    status: number
    headers: Record<string, string>
    body: string
    streamId?: string
  }>,
): Promise<{ server: Server; port: number }> {
  const server = track(new HyperServer(0))
  server.onRequest((request) => handler(request, server))
  await server.listen()
  return { server, port: await server.port() }
}

/** Write raw bytes to the server and read until it closes the connection. */
function exchange(port: number, bytes: Buffer): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1')
    const chunks: Buffer[] = []
    socket.on('data', (chunk) => chunks.push(chunk))
    socket.on('close', () => resolve(Buffer.concat(chunks).toString('latin1')))
    socket.on('error', reject)
    socket.write(bytes)
  })
}

describe('NativeRequest reads the head lazily', () => {
  const head = (fields: string[]) => fields.join('\0')

  it('reads every field from a head with headers, cookies and a proxy chain', () => {
    const request = new NativeRequest(
      head([
        'POST',
        '/a',
        'x=1',
        '10.0.0.1:5',
        '1.2.3.4',
        '1',
        'base64',
        '2',
        '10.0.0.1',
        '1.2.3.4',
        '1',
        'sid',
        'abc',
        'host',
        'app.test',
        'x-empty',
        '',
      ]),
      'Ym9keQ==',
      undefined,
    )
    expect(request.method).toBe('POST')
    expect(request.path).toBe('/a')
    expect(request.query).toBe('x=1')
    expect(request.remoteAddr).toBe('10.0.0.1:5')
    expect(request.ip).toBe('1.2.3.4')
    expect(request.ips).toEqual(['10.0.0.1', '1.2.3.4'])
    expect(request.peerTrusted).toBe(true)
    expect(request.bodyTooLarge).toBe(false)
    expect(request.websocket).toBe(false)
    expect(request.bodyEncoding).toBe('base64')
    expect(request.cookies).toEqual({ sid: 'abc' })
    expect(request.headers).toEqual({ host: 'app.test', 'x-empty': '' })
    expect(request.body).toBe('Ym9keQ==')
  })

  it('reads a head with no ips, no cookies and no headers', () => {
    const request = new NativeRequest(
      head(['GET', '/', '', '', '', '6', 'utf8', '0', '0']),
      '',
      undefined,
    )
    expect(request.ips).toEqual([])
    expect(request.cookies).toEqual({})
    expect(request.headers).toEqual({})
    expect(request.bodyTooLarge).toBe(true)
    expect(request.websocket).toBe(true)
    expect(request.peerTrusted).toBe(false)
  })

  it('builds headers once', () => {
    const request = new NativeRequest(
      head(['GET', '/', '', '', '', '0', 'utf8', '0', '0', 'a', 'b']),
      '',
      undefined,
    )
    expect(request.headers).toBe(request.headers)
  })
})

describeIfNetwork('the native request path', () => {
  it('lowercases header names and joins repeated lines like Node', async () => {
    let seen: Record<string, string> = {}
    let cookies: Record<string, string> = {}
    const { port } = await start(async (request) => {
      seen = request.headers
      cookies = request.cookies
      return { status: 200, headers: {}, body: 'ok' }
    })
    await exchange(
      port,
      Buffer.from(
        'GET / HTTP/1.1\r\nHost: app.test\r\nX-Mixed-CASE: One\r\nX-Dup: a\r\nx-dup: b\r\n' +
          'Cookie: a=1\r\nCookie: b=2\r\nUser-Agent: first\r\nuser-agent: second\r\n' +
          'Connection: close\r\n\r\n',
      ),
    )
    expect(seen['x-mixed-case']).toBe('One')
    expect(Object.keys(seen).filter((name) => name !== name.toLowerCase())).toEqual([])
    expect(seen['x-dup']).toBe('a, b')
    expect(seen.cookie).toBe('a=1; b=2')
    expect(seen['user-agent']).toBe('first')
    expect(cookies).toEqual({ a: '1', b: '2' })
  })

  it('carries a binary body byte for byte', async () => {
    const payload = Buffer.from(Array.from({ length: 256 }, (_, byte) => byte))
    let received: Buffer | undefined
    const { port } = await start(async (request) => {
      received = Buffer.from(request.body, request.bodyEncoding)
      return { status: 200, headers: {}, body: request.bodyEncoding }
    })
    const answer = await exchange(
      port,
      Buffer.concat([
        Buffer.from(
          `PUT /bin HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\nContent-Length: ${payload.length}\r\nConnection: close\r\n\r\n`,
        ),
        payload,
      ]),
    )
    expect(answer).toContain('base64')
    expect(received?.equals(payload)).toBe(true)
  })

  it('does not let a request value split into fields of the head', async () => {
    let seen: Record<string, string> = {}
    let path = ''
    const { port } = await start(async (request) => {
      seen = request.headers
      path = request.path
      return { status: 200, headers: {}, body: 'ok' }
    })
    // NUL is not a legal byte in a URI or a header value: hyper refuses the
    // request, so the head never holds one.
    const answer = await exchange(
      port,
      Buffer.from(
        'GET /a\0b HTTP/1.1\r\nHost: x\r\nX-A: 1\0\r\nConnection: close\r\n\r\n',
        'latin1',
      ),
    )
    expect(answer.startsWith('HTTP/1.1 400')).toBe(true)
    expect(path).toBe('')
    expect(seen).toEqual({})
  })

  it('answers several requests in flight, each with its own response', async () => {
    const { port } = await start(async (request) => {
      // The first request is answered last.
      await new Promise((resolve) => setTimeout(resolve, request.path === '/slow' ? 80 : 0))
      return { status: 200, headers: { 'x-path': request.path }, body: request.path }
    })
    const [slow, fast] = await Promise.all([
      fetch(`http://127.0.0.1:${port}/slow`),
      fetch(`http://127.0.0.1:${port}/fast`),
    ])
    expect(await slow.text()).toBe('/slow')
    expect(slow.headers.get('x-path')).toBe('/slow')
    expect(await fast.text()).toBe('/fast')
  })

  it('drops a response header holding a NUL instead of splitting it into two', async () => {
    const { port } = await start(async () => ({
      status: 200,
      headers: { 'x-a': '1\0set-cookie\0evil=1', 'x-b\0x-c': 'v', 'x-ok': 'kept' },
      body: 'ok',
    }))
    const response = await fetch(`http://127.0.0.1:${port}/`)
    expect(response.status).toBe(200)
    expect(response.headers.get('x-a')).toBeNull()
    expect(response.headers.get('x-c')).toBeNull()
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(response.headers.get('x-ok')).toBe('kept')
  })

  it('answers 500 when the handler rejects or throws', async () => {
    const { port } = await start(async (request) => {
      if (request.path === '/throw') throw new Error('boom')
      return Promise.reject(new Error('boom'))
    })
    const rejected = await fetch(`http://127.0.0.1:${port}/reject`)
    expect(rejected.status).toBe(500)
    expect(await rejected.text()).toBe('Handler rejected')
    const thrown = await fetch(`http://127.0.0.1:${port}/throw`)
    expect(thrown.status).toBe(500)
  })

  it('answers 500 when the response is malformed', async () => {
    const server = track(new HyperServer(0))
    // @ts-expect-error: a handler that breaks the contract on purpose
    server.onRequest(async () => ({ status: 200, body: 'no headers' }))
    await server.listen()
    const response = await fetch(`http://127.0.0.1:${await server.port()}/`)
    expect(response.status).toBe(500)
  })

  it('feeds a streamed response from the registry after the handler returned', async () => {
    const { port } = await start(async (_request, server) => {
      const streamId = 'native-crossing-stream'
      await server.registerStream(streamId)
      setTimeout(async () => {
        await server.writeStream(streamId, 'one ')
        await server.writeStream(streamId, 'two')
        await server.closeStream(streamId)
      }, 20)
      return { status: 200, headers: { 'content-type': 'text/plain' }, body: '', streamId }
    })
    const response = await fetch(`http://127.0.0.1:${port}/`)
    expect(await response.text()).toBe('one two')
  })

  it('leaves nothing waiting when the client disconnects before the answer', async () => {
    let id = -1
    const server = track(new HyperServer(0))
    server.onNativeRequest((requestId) => {
      id = requestId
    })
    await server.listen()
    const port = await server.port()
    const socket = connect(port, '127.0.0.1')
    socket.write('GET / HTTP/1.1\r\nHost: x\r\n\r\n')
    await waitFor(() => id >= 0)
    socket.destroy()
    await new Promise((resolve) => setTimeout(resolve, 300))
    // The server dropped the request with its connection: the late answer finds
    // nothing waiting for it.
    expect(server.respond(id, 200, '', 'late')).toBe(false)
  })

  it('answers a request once: a second respond finds nothing', async () => {
    const server = track(new HyperServer(0))
    const answers: boolean[] = []
    server.onNativeRequest((id) => {
      answers.push(server.respond(id, 200, '', 'first'))
      answers.push(server.respond(id, 200, '', 'second'))
    })
    await server.listen()
    const response = await fetch(`http://127.0.0.1:${await server.port()}/`)
    expect(await response.text()).toBe('first')
    expect(answers).toEqual([true, false])
  })
})

async function waitFor(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition not met within 5 s')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}
