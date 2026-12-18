import { Dispatcher, EnvHttpProxyAgent, getGlobalDispatcher, setGlobalDispatcher } from 'undici'
import { googleImageRequestContext, isGoogleImagePost } from '../ai/google-request-context.js'

const loopback = '127.0.0.1,localhost,[::1]'

class GoogleTimeoutDispatcher extends Dispatcher {
  private readonly previous: Dispatcher
  private readonly ownedAgent?: EnvHttpProxyAgent
  private detached = false

  constructor(previous: Dispatcher, ownedAgent?: EnvHttpProxyAgent) {
    super()
    this.previous = previous
    this.ownedAgent = ownedAgent
  }

  override dispatch(options: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler) {
    if (this.detached) return this.previous.dispatch(options, handler)

    const dispatcher = this.ownedAgent ?? this.previous
    const context = googleImageRequestContext.getStore()
    if (!context || !isGoogleImagePost(options.method, String(options.path))) {
      return dispatcher.dispatch(options, handler)
    }

    // The provider's abort signal owns the deadline; give transport timers extra room.
    const minimum = context.timeoutMs + 5_000
    if (!Number.isFinite(minimum)) return dispatcher.dispatch(options, handler)
    const extend = (value: number | null | undefined) =>
      Math.max(typeof value === 'number' && Number.isFinite(value) ? value : 0, minimum)
    return dispatcher.dispatch({
      ...options,
      headersTimeout: extend(options.headersTimeout),
      bodyTimeout: extend(options.bodyTimeout),
    }, handler)
  }

  private detach() {
    this.detached = true
    if (getGlobalDispatcher() === this) setGlobalDispatcher(this.previous)
  }

  override close(callback: () => void): void
  override close(): Promise<void>
  override close(callback?: () => void) {
    this.detach()
    if (callback) return this.ownedAgent ? this.ownedAgent.close(callback) : queueMicrotask(callback)
    return this.ownedAgent?.close() ?? Promise.resolve()
  }

  override destroy(error: Error | null, callback: () => void): void
  override destroy(callback: () => void): void
  override destroy(error?: Error | null): Promise<void>
  override destroy(error?: Error | null | (() => void), callback?: () => void) {
    this.detach()
    const cause = typeof error === 'function' ? null : error ?? null
    const done = typeof error === 'function' ? error : callback
    if (done) return this.ownedAgent ? this.ownedAgent.destroy(cause, done) : queueMicrotask(done)
    return this.ownedAgent?.destroy(cause) ?? Promise.resolve()
  }
}

export function configureHttpProxy(env: NodeJS.ProcessEnv = process.env, log = console.log) {
  if (env.NODE_TLS_REJECT_UNAUTHORIZED === '0') delete env.NODE_TLS_REJECT_UNAUTHORIZED

  const httpsProxy = env.https_proxy ?? env.HTTPS_PROXY
  const httpProxy = env.http_proxy ?? env.HTTP_PROXY ?? httpsProxy
  const previous = getGlobalDispatcher()
  const origins = new Set<string>()
  for (const value of [httpProxy, httpsProxy]) {
    if (!value) continue
    const url = URL.parse(value)
    if (!url || !['http:', 'https:'].includes(url.protocol)) throw new Error('HTTP 代理地址无效')
    origins.add(url.origin)
  }
  const configuredNoProxy = (env.no_proxy ?? env.NO_PROXY ?? '').split(/[,\s]+/)
  const noProxy = configuredNoProxy.includes('*') ? '*' : [
    loopback, ...configuredNoProxy,
  ].filter(Boolean).join(',')
  // Retain the short default and bound even longer upstream Keep-Alive hints.
  const agent = origins.size
    ? new EnvHttpProxyAgent({ httpProxy, httpsProxy, noProxy, keepAliveTimeout: 4_000, keepAliveMaxTimeout: 30_000 })
    : undefined
  const dispatcher = new GoogleTimeoutDispatcher(previous, agent)
  // Keep Node's fetch and FormData together; only change the transport.
  setGlobalDispatcher(dispatcher)
  for (const origin of origins) log(`[proxy] 已启用 HTTP(S) 代理: ${origin}`)
  return dispatcher
}
