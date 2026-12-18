import http from 'node:http'
import net from 'node:net'
import { once } from 'node:events'
import { afterEach, expect, it, vi } from 'vitest'
import { Agent, EnvHttpProxyAgent, getGlobalDispatcher, setGlobalDispatcher } from 'undici'
import { googleImageRequestContext } from '../../server/ai/google-request-context'
import { configureHttpProxy } from '../../server/config/http-proxy'

const originalDispatcher = getGlobalDispatcher()
let transport: ReturnType<typeof configureHttpProxy> | undefined

afterEach(async () => {
  try {
    await transport?.destroy()
  } finally {
    transport = undefined
    setGlobalDispatcher(originalDispatcher)
    vi.restoreAllMocks()
  }
})

it('preserves native multipart bytes across a real HTTP proxy and bypasses loopback', async () => {
  const fileBytes = Buffer.from([0, 88, 200, 255, 1])
  const origin = http.createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    res.end(JSON.stringify({
      contentType: req.headers['content-type'],
      hasFile: Buffer.concat(chunks).includes(fileBytes),
      hasObjectString: Buffer.concat(chunks).includes('[object FormData]'),
    }))
  })
  await once(origin.listen(0, '127.0.0.1'), 'listening')
  const originPort = (origin.address() as net.AddressInfo).port
  const proxy = http.createServer()
  const sockets = new Set<net.Socket>()
  const destinations: string[] = []
  proxy.on('connect', (req, socket, head) => {
    destinations.push(req.url!)
    const upstream = net.connect(originPort, '127.0.0.1', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      upstream.write(head)
      socket.pipe(upstream).pipe(socket)
    })
    sockets.add(socket)
    socket.on('close', () => { sockets.delete(socket); upstream.destroy() })
    upstream.on('error', () => socket.destroy())
  })
  await once(proxy.listen(0, '127.0.0.1'), 'listening')
  const proxyPort = (proxy.address() as net.AddressInfo).port
  const originalFetch = globalThis.fetch
  const logs: string[] = []
  transport = configureHttpProxy({
    HTTP_PROXY: `http://private-user:private-password@127.0.0.1:${proxyPort}`,
    NO_PROXY: '127.0.0.2',
  }, line => logs.push(line))
  try {
    expect(globalThis.fetch).toBe(originalFetch)
    const form = new FormData()
    form.append('file', new Blob([fileBytes]), 'reference.png')
    const result = await fetch(`http://multipart.example:${originPort}`, { method: 'POST', body: form })
    expect(await result.json()).toEqual({
      contentType: expect.stringContaining('multipart/form-data; boundary='), hasFile: true, hasObjectString: false,
    })
    await (await fetch(`http://127.0.0.1:${originPort}`)).text()
    expect(destinations).toEqual([`multipart.example:${originPort}`])
    expect(logs.join()).not.toMatch(/private-user|private-password/)
  } finally {
    for (const socket of sockets) socket.destroy()
    await transport.destroy()
    transport = undefined
    proxy.close()
    origin.close()
  }
})

it('does not disable TLS certificate verification', () => {
  const inherited = { NODE_TLS_REJECT_UNAUTHORIZED: '0' }
  transport = configureHttpProxy(inherited)
  expect(inherited.NODE_TLS_REJECT_UNAUTHORIZED).toBeUndefined()
})

it.each([
  {},
  { HTTP_PROXY: 'http://127.0.0.1:8888', HTTPS_PROXY: 'http://127.0.0.1:8889', NO_PROXY: 'excluded.example' },
])('only extends the Google image POST transport budget with env %j', async env => {
  const borrowed = new Agent()
  setGlobalDispatcher(borrowed)
  const owned = 'HTTP_PROXY' in env
  const dispatch = owned
    ? vi.spyOn(EnvHttpProxyAgent.prototype, 'dispatch').mockReturnValue(true)
    : vi.spyOn(borrowed, 'dispatch').mockReturnValue(true)
  try {
    transport = configureHttpProxy(env, () => {})
    expect(getGlobalDispatcher()).toBe(transport)
    const handler = {}
    const unary = Object.freeze({
      method: 'POST', origin: 'https://generativelanguage.googleapis.com', path: '/v1/models/nano:generateContent',
      headersTimeout: 10_000,
    } as const)
    const stream = Object.freeze({
      ...unary, path: '/v1/models/nano:streamGenerateContent?alt=sse', headersTimeout: 100, bodyTimeout: 20_000,
    })
    expect(transport.dispatch(unary, handler)).toBe(true)
    expect(dispatch.mock.lastCall?.[0]).toBe(unary)
    googleImageRequestContext.run({ timeoutMs: 1_000 }, () => {
      transport!.dispatch(unary, handler)
      expect(dispatch).toHaveBeenLastCalledWith({ ...unary, headersTimeout: 10_000, bodyTimeout: 6_000 }, handler)
      transport!.dispatch(stream, handler)
      expect(dispatch).toHaveBeenLastCalledWith({ ...stream, headersTimeout: 6_000, bodyTimeout: 20_000 }, handler)
      for (const other of [
        { ...unary, method: 'GET' },
        { ...unary, method: 'CONNECT', path: 'generativelanguage.googleapis.com:443' },
        { ...unary, path: '/token' },
        { ...unary, path: '/v1/models/nano:generateContentExtra' },
        { ...unary, origin: 'https://other.example', path: '/images/generations' },
      ] as const) {
        transport!.dispatch(other, handler)
        expect(dispatch.mock.lastCall?.[0]).toBe(other)
      }
    })
  } finally {
    await transport?.destroy()
    transport = undefined
    await borrowed.destroy()
  }
})

it.each([false, true])('detaches on destroy without destroying the borrowed dispatcher (proxy: %s)', async proxy => {
  const borrowed = new Agent()
  setGlobalDispatcher(borrowed)
  const destroyBorrowed = vi.spyOn(borrowed, 'destroy')
  const destroyOwned = vi.spyOn(EnvHttpProxyAgent.prototype, 'destroy')
  try {
    transport = configureHttpProxy(proxy ? { HTTPS_PROXY: 'http://127.0.0.1:8888' } : {}, () => {})
    await transport.destroy()
    transport = undefined
    expect(getGlobalDispatcher()).toBe(borrowed)
    const ownedAgents = new Set(destroyOwned.mock.contexts as EnvHttpProxyAgent[])
    expect(ownedAgents.size).toBe(proxy ? 1 : 0)
    for (const agent of ownedAgents) expect(agent.destroyed).toBe(true)
    expect(destroyBorrowed).not.toHaveBeenCalled()
    expect(borrowed.destroyed).toBe(false)
  } finally {
    await borrowed.destroy()
  }
})

it('honors NO_PROXY for an explicitly excluded non-loopback hostname', () => {
  const direct = vi.spyOn(Agent.prototype, 'dispatch').mockReturnValue(true)
  transport = configureHttpProxy({
    HTTP_PROXY: 'http://127.0.0.1:8888',
    HTTPS_PROXY: 'http://127.0.0.1:8889',
    NO_PROXY: 'excluded.example',
  }, () => {})
  const options = { origin: 'https://excluded.example', method: 'GET', path: '/' } as const
  expect(transport.dispatch(options, {})).toBe(true)
  expect(direct).toHaveBeenCalledWith(options, expect.anything())
})
