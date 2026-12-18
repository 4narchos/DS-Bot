// Loopback HTTP/CONNECT guard proxy for standalone Bot Browser Chromium launches.
// Resolves each non-loopback hostname once, blocks cloud instance metadata targets
// (`169.254.0.0/16`, `::ffff:169.254.*`, `fd00:ec2::254`, `metadata.google.internal`),
// and connects directly to the verified IP (or via IP-pinned CONNECT tunnels when
// chaining to HTTP_PROXY / HTTPS_PROXY). Local previews (`localhost`, `*.localhost`,
// `127.0.0.1`, `[::1]`) bypass directly.
import { lookup as defaultDnsLookup } from 'node:dns/promises'
import { Agent, createServer, request as httpRequest } from 'node:http'
import { connect as netConnect, isIP } from 'node:net'
import { isMetadataBrowserHost } from '../browser.js'

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

function normalizeHost(raw) {
  return String(raw ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
}

function formatHostForAuthority(address) {
  return address.includes(':') ? `[${address}]` : address
}

function isLoopbackRemote(address) {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

function parseAuthority(authority, fallbackPort) {
  const text = String(authority ?? '').trim()
  if (!text) return null
  if (text.startsWith('[')) {
    const close = text.indexOf(']')
    if (close === -1) return null
    const host = text.slice(1, close)
    const rest = text.slice(close + 1)
    if (rest && !rest.startsWith(':')) return null
    const port = rest ? Number(rest.slice(1)) : fallbackPort
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null
    return { host, port }
  }
  const colon = text.lastIndexOf(':')
  const host = colon === -1 ? text : text.slice(0, colon)
  const port = colon === -1 ? fallbackPort : Number(text.slice(colon + 1))
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null
  return { host, port }
}

function shouldBypassUpstream(host, noProxy) {
  if (!noProxy) return false
  const bare = normalizeHost(host)
  for (const raw of String(noProxy).split(',')) {
    const entry = raw.trim().toLowerCase()
    if (!entry) continue
    if (entry === '*') return true
    const clean = entry.replace(/^\./, '')
    if (bare === clean || bare.endsWith(`.${clean}`)) return true
  }
  return false
}

function upstreamProxyFor(protocol, host, env) {
  if (shouldBypassUpstream(host, env.NO_PROXY ?? env.no_proxy)) return { kind: 'direct' }
  const raw = protocol === 'http:'
    ? (env.HTTP_PROXY ?? env.http_proxy ?? env.ALL_PROXY ?? env.all_proxy)
    : (env.HTTPS_PROXY ?? env.https_proxy ?? env.ALL_PROXY ?? env.all_proxy)
  const trimmed = String(raw ?? '').trim()
  if (!trimmed) return { kind: 'direct' }
  let parsed
  try {
    parsed = new URL(trimmed)
  } catch {
    return { kind: 'error', reason: 'Invalid upstream proxy URL' }
  }
  if (parsed.protocol !== 'http:') {
    return {
      kind: 'error',
      reason: `Unsupported upstream proxy protocol (${parsed.protocol}); refusing to bypass proxy directly`,
    }
  }
  if (!parsed.hostname) return { kind: 'error', reason: 'Upstream proxy URL missing hostname' }
  return {
    kind: 'http',
    host: parsed.hostname,
    port: Number(parsed.port || 80),
    auth: parsed.username || parsed.password
      ? `Basic ${Buffer.from(`${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}`).toString('base64')}`
      : null,
  }
}

function stripHopByHop(headers) {
  const out = {}
  const extra = new Set()
  const conn = headers.connection
  if (typeof conn === 'string') {
    for (const token of conn.split(',')) {
      const name = token.trim().toLowerCase()
      if (name) extra.add(name)
    }
  }
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase()
    if (HOP_BY_HOP.has(lower) || extra.has(lower)) continue
    out[key] = value
  }
  return out
}

/**
 * Resolve `hostname` once and reject if the hostname or any resolved IP targets
 * a cloud metadata address. Returns a pinned `{ address, family }` for direct TCP
 * connection (or IP-pinned upstream CONNECT tunneling), eliminating DNS-rebinding TOCTOU.
 */
export async function resolvePinnedBrowserTarget(hostname, lookupFn = defaultDnsLookup) {
  const lookupHost = String(hostname ?? '').trim().replace(/^\[|\]$/g, '')
  const bare = lookupHost.toLowerCase().replace(/\.$/, '')
  if (!bare) return { ok: false, status: 400, reason: 'invalid host' }
  if (isMetadataBrowserHost(bare)) return { ok: false, status: 403, reason: 'metadata host blocked' }
  const ipFamily = isIP(bare)
  if (ipFamily !== 0) {
    const single = { address: bare, family: ipFamily }
    return { ok: true, address: bare, family: ipFamily, addresses: [single] }
  }
  const isLocalhostName = bare === 'localhost' || bare.endsWith('.localhost')
  let records
  try {
    // Pass `lookupHost` with any trailing dot intact so absolute FQDNs skip OS DNS search domains.
    records = await lookupFn(lookupHost, { all: true, verbatim: true })
  } catch (error) {
    if (isLocalhostName) {
      const loopback = [{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }]
      return { ok: true, address: '127.0.0.1', family: 4, addresses: loopback }
    }
    return { ok: false, status: 502, reason: error?.message ?? 'DNS lookup failed' }
  }
  const valid = Array.isArray(records) ? records.filter(r => typeof r?.address === 'string') : []
  if (valid.length === 0) {
    if (isLocalhostName) {
      const loopback = [{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }]
      return { ok: true, address: '127.0.0.1', family: 4, addresses: loopback }
    }
    return { ok: false, status: 502, reason: 'no DNS records' }
  }
  if (valid.some(r => isMetadataBrowserHost(r.address))) {
    return { ok: false, status: 403, reason: 'metadata address blocked' }
  }
  const seen = new Set()
  const addresses = []
  for (const r of valid) {
    if (seen.has(r.address)) continue
    seen.add(r.address)
    addresses.push({ address: r.address, family: r.family || isIP(r.address) || 4 })
  }
  const first = addresses[0]
  return { ok: true, address: first.address, family: first.family, addresses }
}

const DEFAULT_CONNECT_FALLBACK_DELAY_MS = 300

// Connect across all DNS-verified non-metadata candidate addresses using staggered
// Happy Eyeballs (RFC 8305): start the first verified address immediately, kick off
// the next verified address immediately on fast refusal or after `fallbackDelayMs` on
// a silent/blackholed handshake, destroy all losing attempts once one connects, and
// propagate client aborts and proxy shutdown immediately.
function connectVerifiedTarget({ addresses, port, fallbackDelayMs = DEFAULT_CONNECT_FALLBACK_DELAY_MS, connectSocket = netConnect, trackSocket, trackInflight, cancelSource }) {
  return new Promise((resolve, reject) => {
    const candidates = Array.isArray(addresses) && addresses.length > 0 ? addresses : []
    if (candidates.length === 0) {
      reject(Object.assign(new Error('No verified target addresses.'), { status: 502 }))
      return
    }
    let settled = false
    let nextIndex = 0
    let lastError = null
    let staggerTimer = null
    const pendingSockets = new Set()
    let untrack = () => {}

    const clearStagger = () => {
      if (staggerTimer !== null) {
        clearTimeout(staggerTimer)
        staggerTimer = null
      }
    }
    const destroyPending = (keepSocket = null) => {
      for (const sock of pendingSockets) {
        if (sock !== keepSocket) sock.destroy()
      }
      pendingSockets.clear()
    }
    const cleanup = () => {
      clearStagger()
      untrack()
      cancelSource?.off?.('aborted', onCancel)
      cancelSource?.off?.('close', onCancel)
    }
    const onCancel = () => {
      if (settled) return
      settled = true
      destroyPending()
      cleanup()
      reject(Object.assign(new Error('Connection cancelled.'), { status: 502 }))
    }
    untrack = trackInflight(onCancel)
    cancelSource?.once?.('aborted', onCancel)
    cancelSource?.once?.('close', onCancel)

    const scheduleNext = () => {
      clearStagger()
      if (settled || nextIndex >= candidates.length) return
      const delay = Math.max(1, fallbackDelayMs)
      staggerTimer = setTimeout(() => {
        staggerTimer = null
        startNext()
      }, delay)
      staggerTimer.unref?.()
    }

    const maybeRejectAllFailed = () => {
      if (settled || pendingSockets.size > 0 || nextIndex < candidates.length) return
      settled = true
      cleanup()
      reject(Object.assign(lastError ?? new Error('Connection failed.'), { status: 502 }))
    }

    const startNext = () => {
      if (settled || nextIndex >= candidates.length) {
        maybeRejectAllFailed()
        return
      }
      const candidate = candidates[nextIndex++]
      const socket = trackSocket(connectSocket({
        host: candidate.address,
        port,
        family: candidate.family,
      }))
      pendingSockets.add(socket)

      const onError = error => {
        pendingSockets.delete(socket)
        socket.off('connect', onConnect)
        socket.destroy()
        if (settled) return
        lastError = error
        if (nextIndex < candidates.length && pendingSockets.size === 0) {
          clearStagger()
          startNext()
        } else {
          maybeRejectAllFailed()
        }
      }
      const onConnect = () => {
        pendingSockets.delete(socket)
        socket.off('error', onError)
        if (settled) {
          socket.destroy()
          return
        }
        settled = true
        destroyPending(socket)
        cleanup()
        resolve(socket)
      }
      socket.once('error', onError)
      socket.once('connect', onConnect)

      if (nextIndex < candidates.length) scheduleNext()
    }

    startNext()
  })
}

// Open an isolated (`new Agent({ keepAlive: false })`) TCP tunnel to the upstream
// proxy's verified IP using an IP-pinned `CONNECT <targetIp>:<targetPort>` authority
// with matching outer `Host` header (RFC 9112 §3.2). Propagates client aborts and
// guard shutdown immediately even before the upstream responds.
function openUpstreamConnectTunnel({ upstreamProxy, pinnedUpstream, targetAddress, targetPort, trackSocket, trackInflight, cancelSource }) {
  return new Promise((resolve, reject) => {
    const authority = `${formatHostForAuthority(targetAddress)}:${targetPort}`
    const proxyHeaders = {
      host: authority,
      ...(upstreamProxy.auth ? { 'proxy-authorization': upstreamProxy.auth } : {}),
    }
    const agent = new Agent({ keepAlive: false })
    const tunnelReq = httpRequest({
      agent,
      host: pinnedUpstream.address,
      port: upstreamProxy.port,
      family: pinnedUpstream.family,
      method: 'CONNECT',
      path: authority,
      headers: proxyHeaders,
    })
    let settled = false
    const cancel = () => {
      if (settled) return
      settled = true
      tunnelReq.destroy()
      agent.destroy()
      reject(Object.assign(new Error('CONNECT canceled'), { status: 502 }))
    }
    const untrack = trackInflight(cancel)
    const onCancel = () => cancel()
    cancelSource?.once?.('close', onCancel)
    cancelSource?.once?.('aborted', onCancel)
    const finish = () => {
      untrack()
      cancelSource?.off?.('close', onCancel)
      cancelSource?.off?.('aborted', onCancel)
    }
    tunnelReq.once('connect', (proxyRes, upstreamSocket, upstreamHead) => {
      if (settled) {
        upstreamSocket.destroy()
        agent.destroy()
        return
      }
      settled = true
      finish()
      trackSocket(upstreamSocket)
      if (proxyRes.statusCode !== 200) {
        upstreamSocket.destroy()
        agent.destroy()
        reject(Object.assign(new Error(`Upstream proxy refused CONNECT (${proxyRes.statusCode ?? 502})`), { status: proxyRes.statusCode ?? 502 }))
        return
      }
      resolve({ socket: upstreamSocket, head: upstreamHead })
    })
    tunnelReq.once('error', error => {
      if (settled) return
      settled = true
      finish()
      agent.destroy()
      reject(Object.assign(error, { status: 502 }))
    })
    tunnelReq.end()
  })
}

export async function createBrowserGuardProxy({ dnsLookup = defaultDnsLookup, env = process.env, connectFallbackDelayMs = DEFAULT_CONNECT_FALLBACK_DELAY_MS, connectSocket = netConnect } = {}) {
  const sockets = new Set()
  const inflightCancels = new Set()

  const trackSocket = socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    return socket
  }

  const trackInflight = cancel => {
    inflightCancels.add(cancel)
    return () => inflightCancels.delete(cancel)
  }

  const server = createServer(async (req, res) => {
    if (!isLoopbackRemote(req.socket.remoteAddress)) {
      res.writeHead(403, { connection: 'close' })
      res.end()
      return
    }
    let parsed
    try {
      parsed = new URL(req.url ?? '')
    } catch {
      res.writeHead(400, { connection: 'close' })
      res.end()
      return
    }
    if (parsed.protocol !== 'http:' || parsed.username !== '' || parsed.password !== '') {
      res.writeHead(403, { connection: 'close' })
      res.end()
      return
    }
    const port = Number(parsed.port || 80)
    const pinned = await resolvePinnedBrowserTarget(parsed.hostname, dnsLookup)
    if (!pinned.ok) {
      res.writeHead(pinned.status, { connection: 'close' })
      res.end()
      return
    }

    const upstreamRoute = upstreamProxyFor('http:', parsed.hostname, env)
    if (upstreamRoute.kind === 'error') {
      res.writeHead(502, {
        connection: 'close',
        'content-type': 'text/plain; charset=utf-8',
        'x-ds-bot-proxy-error': 'unsupported-upstream-proxy',
      })
      res.end(upstreamRoute.reason)
      return
    }
    const upstreamProxy = upstreamRoute.kind === 'http' ? upstreamRoute : null
    let pinnedUpstream = null
    let tunnel = null
    let useAbsoluteUpstreamFallback = false
    if (upstreamProxy) {
      pinnedUpstream = await resolvePinnedBrowserTarget(upstreamProxy.host, dnsLookup)
      if (!pinnedUpstream.ok) {
        res.writeHead(pinnedUpstream.status, { connection: 'close' })
        res.end()
        return
      }
      try {
        tunnel = await openUpstreamConnectTunnel({
          upstreamProxy,
          pinnedUpstream,
          targetAddress: pinned.address,
          targetPort: port,
          trackSocket,
          trackInflight,
          cancelSource: req,
        })
      } catch (error) {
        if (req.destroyed || res.destroyed) return
        // Only fall back to absolute-form HTTP when the target is already a literal IP:
        // RFC 9112 §3.2.2 makes upstream HTTP proxies rewrite `Host` from the absolute-URI
        // authority, so using an IP authority for a hostname would silently break virtual hosts.
        if ((error?.status === 403 || error?.status === 405) && isIP(normalizeHost(parsed.hostname)) !== 0) {
          useAbsoluteUpstreamFallback = true
        } else {
          const status = error?.status === 403 || error?.status === 405 ? 502 : (error?.status ?? 502)
          res.writeHead(status, {
            connection: 'close',
            'content-type': 'text/plain; charset=utf-8',
            'x-ds-bot-proxy-error': 'upstream-connect-required',
          })
          res.end('Upstream HTTP proxy refused IP-pinned CONNECT tunnel; refusing hostname-unpinned or IP-authority fallback.')
          return
        }
      }
    }

    const forwardHeaders = stripHopByHop(req.headers)
    if (!forwardHeaders.host) forwardHeaders.host = parsed.host

    // Always use an isolated non-pooled Agent per request so every request opens a
    // dedicated socket to the verified IP without reusing globalAgent pools or
    // inheriting Node 24's `NODE_USE_ENV_PROXY` globalAgent proxy configuration.
    let directSocket = null
    if (!upstreamProxy) {
      try {
        directSocket = await connectVerifiedTarget({
          addresses: pinned.addresses,
          port,
          fallbackDelayMs: connectFallbackDelayMs,
          connectSocket,
          trackSocket,
          trackInflight,
          cancelSource: req,
        })
      } catch (error) {
        if (req.destroyed || res.destroyed) return
        res.writeHead(error?.status ?? 502, { connection: 'close' })
        res.end()
        return
      }
    }
    const requestAgent = new Agent({ keepAlive: false })
    if (tunnel) {
      requestAgent.createConnection = () => {
        if (tunnel.head?.length) tunnel.socket.unshift(tunnel.head)
        return tunnel.socket
      }
    } else if (directSocket) {
      requestAgent.createConnection = () => directSocket
    }
    const pinnedAuthority = `${formatHostForAuthority(pinned.address)}${parsed.port ? `:${port}` : ''}`
    const options = tunnel || directSocket
      ? {
        agent: requestAgent,
        method: req.method,
        path: `${parsed.pathname}${parsed.search}`,
        headers: forwardHeaders,
      }
      : useAbsoluteUpstreamFallback && upstreamProxy && pinnedUpstream
        ? {
          agent: requestAgent,
          host: pinnedUpstream.address,
          port: upstreamProxy.port,
          family: pinnedUpstream.family,
          method: req.method,
          path: `http://${pinnedAuthority}${parsed.pathname}${parsed.search}`,
          headers: upstreamProxy.auth
            ? { ...forwardHeaders, 'proxy-authorization': upstreamProxy.auth }
            : forwardHeaders,
        }
        : {
          agent: requestAgent,
          host: pinned.address,
          port,
          family: pinned.family,
          method: req.method,
          path: `${parsed.pathname}${parsed.search}`,
          headers: forwardHeaders,
        }

    let cleaned = false
    let activeUpstreamRes = null
    let untrackReq = () => {}
    const cleanup = () => {
      if (cleaned) return
      cleaned = true
      untrackReq()
      requestAgent.destroy()
    }
    const abortDownstream = () => {
      tunnel?.socket?.destroy()
      directSocket?.destroy()
      cleanup()
      if (!res.headersSent) {
        res.writeHead(502, { connection: 'close' })
        res.end()
      } else if (!res.writableEnded) {
        res.destroy()
      }
    }
    const upstream = httpRequest(options, upstreamRes => {
      activeUpstreamRes = upstreamRes
      res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers)
      upstreamRes.on('error', abortDownstream)
      upstreamRes.on('aborted', abortDownstream)
      upstreamRes.on('close', () => {
        if (!upstreamRes.complete) abortDownstream()
      })
      upstreamRes.pipe(res)
    })
    untrackReq = trackInflight(() => {
      activeUpstreamRes?.destroy()
      upstream.destroy()
      tunnel?.socket?.destroy()
      directSocket?.destroy()
      requestAgent.destroy()
    })
    upstream.on('error', abortDownstream)
    res.once('close', () => {
      if (!res.writableFinished) {
        activeUpstreamRes?.destroy()
        upstream.destroy()
        tunnel?.socket?.destroy()
        directSocket?.destroy()
      }
      cleanup()
    })
    req.on('aborted', () => {
      activeUpstreamRes?.destroy()
      upstream.destroy()
      tunnel?.socket?.destroy()
      directSocket?.destroy()
      cleanup()
    })
    req.pipe(upstream)
  })

  server.on('connection', trackSocket)

  server.on('connect', async (req, clientSocket, head) => {
    trackSocket(clientSocket)
    clientSocket.on('error', () => {})
    if (!isLoopbackRemote(clientSocket.remoteAddress)) {
      clientSocket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
      return
    }
    const target = parseAuthority(req.url, 443)
    if (!target) {
      clientSocket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
      return
    }
    const pinned = await resolvePinnedBrowserTarget(target.host, dnsLookup)
    if (!pinned.ok) {
      const line = pinned.status === 403 ? '403 Forbidden' : '502 Bad Gateway'
      clientSocket.end(`HTTP/1.1 ${line}\r\nConnection: close\r\n\r\n`)
      return
    }

    const upstreamRoute = upstreamProxyFor('https:', target.host, env)
    if (upstreamRoute.kind === 'error') {
      clientSocket.end('HTTP/1.1 502 Bad Gateway\r\nX-DS-Bot-Proxy-Error: unsupported-upstream-proxy\r\nConnection: close\r\n\r\n')
      return
    }
    const upstreamProxy = upstreamRoute.kind === 'http' ? upstreamRoute : null
    if (upstreamProxy) {
      const pinnedUpstream = await resolvePinnedBrowserTarget(upstreamProxy.host, dnsLookup)
      if (!pinnedUpstream.ok) {
        const line = pinnedUpstream.status === 403 ? '403 Forbidden' : '502 Bad Gateway'
        clientSocket.end(`HTTP/1.1 ${line}\r\nConnection: close\r\n\r\n`)
        return
      }
      try {
        const tunnel = await openUpstreamConnectTunnel({
          upstreamProxy,
          pinnedUpstream,
          targetAddress: pinned.address,
          targetPort: target.port,
          trackSocket,
          trackInflight,
          cancelSource: clientSocket,
        })
        if (clientSocket.destroyed) {
          tunnel.socket.destroy()
          return
        }
        tunnel.socket.on('error', () => clientSocket.destroy())
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (head?.length) tunnel.socket.write(head)
        if (tunnel.head?.length) clientSocket.write(tunnel.head)
        clientSocket.pipe(tunnel.socket)
        tunnel.socket.pipe(clientSocket)
        clientSocket.once('close', () => tunnel.socket.destroy())
      } catch (error) {
        if (!clientSocket.destroyed) {
          clientSocket.end(`HTTP/1.1 ${error?.status ?? 502} Bad Gateway\r\nConnection: close\r\n\r\n`)
        }
      }
      return
    }

    try {
      const upstreamSocket = await connectVerifiedTarget({
        addresses: pinned.addresses,
        port: target.port,
        fallbackDelayMs: connectFallbackDelayMs,
        connectSocket,
        trackSocket,
        trackInflight,
        cancelSource: clientSocket,
      })
      if (clientSocket.destroyed) {
        upstreamSocket.destroy()
        return
      }
      upstreamSocket.on('error', () => clientSocket.destroy())
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head?.length) upstreamSocket.write(head)
      clientSocket.pipe(upstreamSocket)
      upstreamSocket.pipe(clientSocket)
      clientSocket.once('close', () => upstreamSocket.destroy())
    } catch {
      if (!clientSocket.destroyed) {
        clientSocket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n')
      }
    }
  })

  // Plain non-CONNECT Upgrade requests (if any) are refused; Chromium uses CONNECT for ws:/wss:.
  server.on('upgrade', (_req, socket) => {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0

  let closed = false
  return {
    // Deliberately omit username/password: Playwright 1.64 applies proxy credentials as
    // origin-unscoped httpCredentials, which would leak to website 401 challenges.
    // The proxy binds strictly to 127.0.0.1 and holds no secrets.
    proxy: {
      server: `http://127.0.0.1:${port}`,
      // `<-loopback>` disables Chromium's implicit bypass of link-local `169.254.0.0/16`
      // so literal metadata IPs also pass through the guard proxy (including from Web
      // Workers), while explicitly keeping localhost/*.localhost/127.0.0.1/[::1] direct for previews.
      bypass: '<-loopback>,localhost,.localhost,127.0.0.1,[::1]',
    },
    async close() {
      if (closed) return
      closed = true
      for (const cancel of Array.from(inflightCancels)) cancel()
      inflightCancels.clear()
      for (const socket of sockets) socket.destroy()
      sockets.clear()
      await new Promise(resolve => server.close(() => resolve()))
    },
  }
}
