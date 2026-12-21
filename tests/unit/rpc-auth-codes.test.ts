/**
 * An RPC call nobody authenticated and one refused for a missing role answer
 * different codes: the first is the 401 of an RPC, the second its 403.
 */
import { describe, expect, it } from 'vitest'
import { HttpContext } from '../../src/http/HttpContext.js'
import { RPC_FORBIDDEN, RPC_UNAUTHENTICATED, RpcRouter } from '../../src/rpc/RpcRouter.js'

async function call(rpc: RpcRouter, auth?: HttpContext['auth']): Promise<unknown> {
  const body = JSON.stringify({ jsonrpc: '2.0', method: 'x.y', id: 1 })
  const ctx = new HttpContext(
    'req-1',
    {
      method: 'POST',
      path: '/rpc',
      query: '',
      headers: {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(body)),
      },
      body,
    },
    {},
    { pattern: '/rpc', middleware: [] },
  )
  if (auth) ctx.auth = auth
  await rpc.handle(ctx)
  return JSON.parse(ctx.response.getBody())
}

describe('RPC authorization codes', () => {
  it('names two distinct server-error codes', () => {
    expect(RPC_UNAUTHENTICATED).toBe(-32001)
    expect(RPC_FORBIDDEN).toBe(-32003)
  })

  it('answers an unauthenticated call with its own code', async () => {
    const rpc = new RpcRouter()
    rpc.method('x.y', () => 'ok').role('admin')
    expect(await call(rpc, { isAuthenticated: false })).toMatchObject({
      error: { code: RPC_UNAUTHENTICATED, message: 'Unauthorized' },
    })
    expect(await call(rpc)).toMatchObject({
      error: { code: RPC_UNAUTHENTICATED },
    })
  })

  it('keeps -32003 for an authenticated caller short of the role', async () => {
    const rpc = new RpcRouter()
    rpc.method('x.y', () => 'ok').role('admin')
    expect(
      await call(rpc, { isAuthenticated: true, user: { id: 'u1', roles: ['member'] } }),
    ).toMatchObject({ error: { code: RPC_FORBIDDEN, message: 'Insufficient role' } })
  })
})
