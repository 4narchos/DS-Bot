// Subframe navigation guard for the main desktop window (`will-frame-navigate` and
// `will-redirect`). The desktop UI has no trusted app-origin iframes: only sandboxed HTML
// previews (`about:srcdoc`), same-origin PDF `blob:` previews, and the two-layer sandboxed
// Canvas preview (`/api/bot-canvas/<ticketId>/...`). Any subframe trying to leave
// `about:srcdoc`, escape its Canvas ticket, or navigate into the privileged app
// origin (or anywhere external) is refused fail-closed.
//
// Canvas shape (see ds-bot/src/host/side-app.js): the app embeds a sandboxed iframe
// (`sandbox="allow-scripts"`, opaque origin) whose document is a host-generated static
// wrapper — no scripts of its own (`script-src 'none'`) — which nests a second sandboxed
// iframe carrying the untrusted Canvas document. The two layers are served on distinct
// routes of the same prefix, so a relative link inside the untrusted document resolves
// within the inner route and never re-enters the wrapping layer:
//   - wrapper (outer): `/api/bot-canvas/<ticketId>/<path>`
//   - untrusted document (inner): `/api/bot-canvas/doc/<ticketId>/<path>`
// Both layers report origin 'null', so the guard recognizes them by position in the frame
// tree:
//   - the outer wrapper's parent is the trusted top-level app frame, and it may only ever
//     mount a wrapper path (never `/doc/` directly), initiated by the app origin itself;
//   - anything with a Canvas frame in its ancestor chain is confined to the inner `/doc/`
//     route of exactly that ticket — navigating back to a wrapper path, switching tickets
//     or leaving the prefix are all refused, at the Electron layer too.

// Ticket ids are `randomBytes(24).toString('base64url')` in the Host: 32 characters
// of [A-Za-z0-9_-], never a slash, dot or percent. The length window accepts format
// drift without ever admitting path separators or encoding tricks — and a real ticket
// can never collide with the literal inner-route segment `doc` (3 characters).
const CANVAS_PREFIX = '/api/bot-canvas/'
const DEEP_VIEW_HTML_FRAME_PATH = '/api/bot/deep-view-html-frame.html'
const DOC_SEGMENT = 'doc'
const TICKET_ID = /^[A-Za-z0-9_-]{16,64}$/

// Loopback hosts exactly as the renderer CSP's `frame-src` tokens spell them
// (`http://127.0.0.1:* http://localhost:*`, #4011). Chromium has no IPv6 host syntax in
// CSP source lists at all — `http://[::1]:*` parses as an invalid source and is ignored
// with a console error — so `[::1]` can never load in a real window and the guard
// refuses it too instead of admitting a dead capability. A WHATWG URL parser already
// normalizes `127.1` and `2130706433` onto `127.0.0.1`, so an exact comparison after
// parsing is what Chromium's CSP matcher sees. Broader loopback spellings that neither
// CSP token covers (`127.0.0.2`, `foo.localhost`, IPv4-mapped IPv6) are deliberately
// refused here as well — fail-closed over-deny, never an escape the CSP would stop.
function loopbackHostOf(parsed) {
  if (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') {
    return parsed.hostname
  }
  return undefined
}

// A plain `http:` URL on a loopback host that is NOT the privileged app origin itself.
// The app origin is excluded by effective port too: `http://localhost:<appPort>` and
// `http://127.0.0.1:<appPort>` (and `[::1]`) can target the same local Host server however
// the host is spelled, so excluding by port blocks loopback spelling variants into the app.
// For allowed preview targets we return the canonical normalized `origin` (`scheme + host
// + effective port` via WHATWG URL) so mounted previews and 302 redirects stay pinned to
// one exact origin and cannot pivot from `127.0.0.1:<port>` to `localhost:<port>` (which
// Chromium may resolve to `::1`, a different local listener and browser origin).
function effectivePortOf(parsed) {
  if (parsed.port) return parsed.port
  return parsed.protocol === 'https:' || parsed.protocol === 'wss:' ? '443' : '80'
}

function loopbackPreviewOf(rawUrl, origin) {
  if (typeof rawUrl !== 'string' || rawUrl === '' || typeof origin !== 'string' || origin === '') return undefined
  let parsed
  let originParsed
  try {
    parsed = new URL(rawUrl)
    originParsed = new URL(origin)
  } catch {
    return undefined
  }
  if (parsed.protocol !== 'http:') return undefined
  if (parsed.username !== '' || parsed.password !== '') return undefined
  const host = loopbackHostOf(parsed)
  if (host === undefined) return undefined
  const port = effectivePortOf(parsed)
  const originIsLoopback = loopbackHostOf(originParsed) !== undefined || originParsed.hostname === '[::1]'
  if (originIsLoopback && port === effectivePortOf(originParsed)) return undefined
  return { host, port, origin: parsed.origin }
}

// Walking a destroyed frame's getters throws; the guard reads every one of them inside a
// single fail-closed boundary instead of mistaking a throwing getter for a null frame.
const MAX_ANCESTOR_DEPTH = 32

// `about:blank` and `about:srcdoc` including their `#fragment` forms, nothing else: a
// query (`about:blank?x`) or any other about: path is not inert and is refused.
function inertAboutUrl(rawUrl) {
  let parsed
  try {
    parsed = new URL(rawUrl)
  } catch {
    return false
  }
  return parsed.protocol === 'about:'
    && (parsed.pathname === 'blank' || parsed.pathname === 'srcdoc')
    && parsed.search === ''
}

// The Canvas route a same-origin http(s) URL targets, or undefined when the URL is not a
// well-formed one. Returns { layer: 'wrapper', ticket } for `/api/bot-canvas/<ticket>/<rest>`
// and { layer: 'doc', ticket } for `/api/bot-canvas/doc/<ticket>/<rest>`, where <rest>
// must be non-empty in both cases. `new URL` has already resolved `.`/`..` (including
// percent-encoded dots), so a cross-ticket traversal shows up here as the other ticket's
// plain path and fails the same-ticket comparison; percent-encoded slashes stay encoded
// in `pathname` and the `%` itself fails the ticket charset.
function canvasRouteOf(rawUrl, origin) {
  if (typeof rawUrl !== 'string' || rawUrl === '' || typeof origin !== 'string' || origin === '') return undefined
  let parsed
  try {
    parsed = new URL(rawUrl)
  } catch {
    return undefined
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
  if (parsed.origin !== origin) return undefined
  const pathname = parsed.pathname
  if (!pathname.startsWith(CANVAS_PREFIX)) return undefined
  const rest = pathname.slice(CANVAS_PREFIX.length)
  const segments = rest.split('/')
  let ticket
  let asset
  if (segments[0] === DOC_SEGMENT) {
    ticket = segments[1] ?? ''
    asset = segments.slice(2).join('/')
  } else {
    ticket = segments[0] ?? ''
    asset = segments.slice(1).join('/')
  }
  if (!TICKET_ID.test(ticket)) return undefined
  if (asset === '' || asset.endsWith('/')) return undefined
  return { layer: segments[0] === DOC_SEGMENT ? 'doc' : 'wrapper', ticket }
}

// Static, zero-query sandboxed Deep View HTML bootstrap route (`/api/bot/deep-view-html-frame.html`).
// Runs in an opaque sandbox (`sandbox="allow-scripts"`) with its own `connect-src 'none'` CSP;
// only an initial direct child mount initiated by the trusted app origin is permitted.
function isDeepViewHtmlFrameUrl(rawUrl, origin) {
  if (typeof rawUrl !== 'string' || rawUrl === '' || typeof origin !== 'string' || origin === '') return false
  let parsed
  try {
    parsed = new URL(rawUrl)
  } catch {
    return false
  }
  return (parsed.protocol === 'http:' || parsed.protocol === 'https:')
    && parsed.origin === origin
    && parsed.pathname === DEEP_VIEW_HTML_FRAME_PATH
    && parsed.search === ''
}

/**
 * Whether the subframe navigation of `frame` to `url` is allowed.
 * `details` is Electron's `will-frame-navigate`/`will-redirect` event payload when the
 * caller has it: its `initiator` (a WebFrameMain) must prove the trusted app origin for a
 * first outer Canvas mount. `options` carries event-kind context that cannot be read off
 * the Electron payload itself (`isRedirect`, and the `approvedLoopbackOrigin` recorded when
 * `will-frame-navigate` admitted a loopback mount or origin switch). Every frame, ancestor
 * and initiator getter that throws — destroyed frames do — closes the decision rather
 * than degrading it.
 */
export function subframeNavigationAllowed(url, origin, frame = null, details = undefined, options = undefined) {
  if (typeof url !== 'string' || url === '') return false
  try {
    const isRedirect = options?.isRedirect === true
    const approvedLoopbackOrigin = typeof options?.approvedLoopbackOrigin === 'string' && options.approvedLoopbackOrigin !== ''
      ? loopbackPreviewOf(options.approvedLoopbackOrigin, origin)?.origin
      : undefined
    let frameUrl = ''
    let frameOrigin = ''
    if (frame != null) {
      frameUrl = typeof frame.url === 'string' ? frame.url : ''
      frameOrigin = typeof frame.origin === 'string' ? frame.origin : ''
    }

    // Direct chain of ancestors (nearest first). A chain longer than the depth cap is
    // truncated: a mount that deep never proves the trusted parent below, so the depth
    // limit is fail-closed rather than a bypass.
    const chain = []
    let current = frame?.parent ?? null
    while (current != null && chain.length < MAX_ANCESTOR_DEPTH) {
      const entryUrl = typeof current.url === 'string' ? current.url : ''
      const entryOrigin = typeof current.origin === 'string' ? current.origin : ''
      chain.push({ url: entryUrl, origin: entryOrigin, frame: current })
      current = current.parent ?? null
    }
    // Truncation at the depth cap hides any deeper lineage; refuse rather than decide on
    // a partial chain (a cyclic chain never ends, so it ends up here too).
    if (current != null) return false

    // The initiator's origin, when the caller carries the event details. Read eagerly:
    // a destroyed initiator frame throws here and the guard refuses, even for decisions
    // that would not have needed the proof.
    let initiatorOrigin = undefined
    if (details !== undefined) {
      const initiator = details?.initiator ?? null
      initiatorOrigin = initiator === null ? null : (typeof initiator?.origin === 'string' ? initiator.origin : null)
    }

    // Once a frame is on an untrusted srcdoc document, never allow it to navigate away
    // to any URL (including the app origin, a Canvas ticket, blob:, data:, or about:blank).
    if (frameUrl === 'about:srcdoc') {
      return inertAboutUrl(url) && new URL(url).pathname === 'srcdoc'
    }

    // Anything nested inside a srcdoc preview inherits the same confinement: the preview's
    // markup is untrusted, so its descendants may reload as srcdoc but never reach the app
    // origin, a Canvas ticket, or any external URL.
    if (chain.some(entry => entry.url === 'about:srcdoc')) {
      return inertAboutUrl(url) && new URL(url).pathname === 'srcdoc'
    }

    // Canvas confinement: any frame with a Canvas frame anywhere in its ancestor chain —
    // the untrusted document itself, its srcdoc-free children, a wrapper opened as the
    // window top — is bound to the nearest Canvas ancestor's ticket and may only navigate
    // to that same ticket's inner `/doc/` route (or shed its content into an inert
    // about:blank / about:srcdoc page, which the re-applied sandbox keeps inert).
    // Navigating back to a wrapper path would re-nest the shell around the document
    // (the wrapper always wraps HTML afresh), so it is refused here as strictly as a
    // cross-ticket or external escape.
    for (const entry of chain) {
      const ancestorRoute = canvasRouteOf(entry.url, origin)
      if (ancestorRoute === undefined) continue
      if (inertAboutUrl(url)) return true
      const target = canvasRouteOf(url, origin)
      return target !== undefined && target.layer === 'doc' && target.ticket === ancestorRoute.ticket
    }

    // Loopback preview confinement (#4011): once any ancestor — or the navigating frame
    // itself — sits on a non-app loopback URL, the whole subtree is bound to that mounted
    // canonical loopback origin (scheme + host + port, just as a Canvas subtree is bound
    // to its ticket). Reloads and in-document navigation on the exact same origin keep
    // working, while untrusted preview code and nested iframes cannot pivot sideways to
    // unrelated local ports or switch hostnames on the same port (`127.0.0.1:<p>` ->
    // `localhost:<p>`, where Chromium may resolve `localhost` to `::1`). Only a direct
    // child of the top-level app frame initiated by the trusted app origin may switch the
    // iframe to a different loopback preview origin — and a server-side 302 redirect
    // (`isRedirect === true`) may NEVER switch origins on its own even though Chromium
    // preserves the original trusted `initiator.origin === origin`: it must stay on the
    // mounted origin (or the specific origin just approved by `will-frame-navigate`).
    const mountedLoopback = loopbackPreviewOf(frameUrl, origin)
      ?? chain.map(entry => loopbackPreviewOf(entry.url, origin)).find(Boolean)
    if (mountedLoopback !== undefined) {
      if (inertAboutUrl(url)) return true
      const targetLoopback = loopbackPreviewOf(url, origin)
      if (targetLoopback === undefined) return false
      if (isRedirect) {
        const canUseApprovedSwitch = approvedLoopbackOrigin !== undefined
          && chain.length === 1
          && typeof origin === 'string' && origin !== ''
          && chain[0].origin === origin
          && initiatorOrigin === origin
        const expectedOrigin = canUseApprovedSwitch ? approvedLoopbackOrigin : mountedLoopback.origin
        return targetLoopback.origin === expectedOrigin
      }
      if (targetLoopback.origin === mountedLoopback.origin) return true
      return chain.length === 1
        && typeof origin === 'string' && origin !== ''
        && chain[0].origin === origin
        && initiatorOrigin === origin
    }

    // The outer wrapper frame: first mount and ticket switches are initiated by the trusted
    // app page itself (the wrapper document carries `script-src 'none'` and cannot navigate
    // itself). The frame must prove exactly one ancestor — the top-level app frame on the
    // app origin — and may only mount a wrapper path; the inner `/doc/` route is never a
    // valid direct child of the app page, so mounting it there is refused. The navigation's
    // initiator must also prove the trusted app origin; omitted or missing details fail closed.
    const targetRoute = canvasRouteOf(url, origin)
    if (targetRoute !== undefined) {
      if (targetRoute.layer !== 'wrapper') return false
      return chain.length === 1
        && typeof origin === 'string' && origin !== ''
        && chain[0].origin === origin
        && initiatorOrigin === origin
    }

    // Once a frame (or any ancestor) is on the Deep View HTML sandbox route, refuse every
    // subsequent navigation fail-closed before any request can leave the frame.
    if (isDeepViewHtmlFrameUrl(frameUrl, origin) || chain.some(entry => isDeepViewHtmlFrameUrl(entry.url, origin))) {
      return false
    }

    // Initial mount of the static Deep View HTML sandbox frame directly beneath the
    // trusted top-level app frame, initiated by the app origin itself. Require an opaque
    // sandboxed frame origin (`'null'`) so a non-sandboxed preview cannot 302-redirect
    // into `/api/bot/deep-view-html-frame.html` on the privileged app origin.
    if (isDeepViewHtmlFrameUrl(url, origin)) {
      return (frameUrl === '' || frameUrl === 'about:blank')
        && frameOrigin === 'null'
        && chain.length === 1
        && typeof origin === 'string' && origin !== ''
        && chain[0].origin === origin
        && initiatorOrigin === origin
    }

    // Initial mount of a plugin loopback preview iframe (#4011), proven exactly like a
    // Canvas wrapper mount: a direct child of the top-level app frame, initiated by the
    // trusted app origin itself. Untrusted nested content — srcdoc previews, Canvas
    // documents — never reaches this rule because its own confinement answered first,
    // so only the application document can decide which local service gets framed.
    // The loopback target is only ever plain `http:` (dev servers); `https` is refused
    // because the CSP token list spells no secure loopback either.
    // On a pre-commit server redirect (`isRedirect === true`), Chromium keeps
    // `initiator.origin === origin` and `frameUrl === ''`/`'about:blank'`: pin the
    // redirect strictly to `approvedLoopbackOrigin` recorded by `will-frame-navigate` so a
    // preview server on `127.0.0.1:8734` cannot 302-pivot to `localhost:8734` or another
    // local port like 17830.
    const initialLoopback = loopbackPreviewOf(url, origin)
    if (initialLoopback !== undefined) {
      if (isRedirect && initialLoopback.origin !== approvedLoopbackOrigin) return false
      return (frameUrl === '' || frameUrl === 'about:blank')
        && chain.length === 1
        && typeof origin === 'string' && origin !== ''
        && chain[0].origin === origin
        && initiatorOrigin === origin
    }

    // Any other frame on an opaque sandboxed origin that is not one of the recognized
    // Canvas layers above keeps the old confinement: it may reload as srcdoc, nothing else.
    if (frameOrigin === 'null') {
      return inertAboutUrl(url) && new URL(url).pathname === 'srcdoc'
    }

    // Initial mount of an inert or srcdoc preview iframe.
    if (inertAboutUrl(url)) return true

    // Same-origin blob: PDF preview iframe: fail closed unless `frame` is present and
    // explicitly proves it belongs to the trusted app origin (not missing, opaque, or srcdoc),
    // and the blob URL has a non-empty identifier after `blob:${origin}/`.
    if (typeof origin === 'string' && origin !== '') {
      const blobPrefix = `blob:${origin}/`
      if (
        frame != null
        && frameOrigin === origin
        && frameUrl !== 'about:srcdoc'
        && url.startsWith(blobPrefix)
        && url.length > blobPrefix.length
      ) {
        return true
      }
    }

    // Refuse all other subframe navigations, including the privileged app loopback origin.
    return false
  } catch {
    // A destroyed frame, ancestor or initiator throws its getters: fail closed.
    return false
  }
}

const MAX_TRACKED_FRAME_NODES = 512

/**
 * Stateful per-WebContents subframe guard pairing `will-frame-navigate` and `will-redirect`.
 * Records the canonical loopback preview origin approved by `will-frame-navigate` for each
 * frame so `will-redirect` can permit same-origin dev-server redirects before commit while
 * blocking cross-port and cross-hostname (e.g. `127.0.0.1` -> `localhost`) 302 pivots that
 * inherit the app's trusted `initiator.origin`.
 */
export function createSubframeNavigationGuard(origin) {
  const byFrame = new WeakMap()
  const byNodeId = new Map()

  const readNodeId = (frame) => {
    const id = frame?.frameTreeNodeId
    return typeof id === 'number' && Number.isInteger(id) ? id : undefined
  }

  const getApprovedOrigin = (frame) => {
    if (frame == null || typeof frame !== 'object') return undefined
    const nodeId = readNodeId(frame)
    if (nodeId !== undefined && byNodeId.has(nodeId)) return byNodeId.get(nodeId)
    return byFrame.get(frame)
  }

  const setApprovedOrigin = (frame, approvedOrigin) => {
    if (frame == null || typeof frame !== 'object') return
    const nodeId = readNodeId(frame)
    if (approvedOrigin === undefined) {
      byFrame.delete(frame)
      if (nodeId !== undefined) byNodeId.delete(nodeId)
      return
    }
    byFrame.set(frame, approvedOrigin)
    if (nodeId !== undefined) {
      byNodeId.delete(nodeId)
      byNodeId.set(nodeId, approvedOrigin)
      if (byNodeId.size > MAX_TRACKED_FRAME_NODES) {
        const oldest = byNodeId.keys().next().value
        if (oldest !== undefined) byNodeId.delete(oldest)
      }
    }
  }

  return {
    allowNavigate(url, frame = null, details = undefined) {
      const allowed = subframeNavigationAllowed(url, origin, frame, details)
      if (!allowed) return false
      try {
        const target = loopbackPreviewOf(url, origin)
        setApprovedOrigin(frame, target?.origin)
      } catch {
        // Destroyed frame getter after allow: fail closed so no stale origin is trusted.
        return false
      }
      return true
    },
    allowRedirect(url, frame = null, details = undefined) {
      let approvedLoopbackOrigin
      try {
        approvedLoopbackOrigin = getApprovedOrigin(frame)
      } catch {
        return false
      }
      return subframeNavigationAllowed(url, origin, frame, details, {
        isRedirect: true,
        approvedLoopbackOrigin,
      })
    },
  }
}

const REQUEST_COOKIE_HEADERS = new Set(['cookie', 'cookie2'])
const RESPONSE_COOKIE_HEADERS = new Set(['set-cookie', 'set-cookie2'])

function stripHeaders(headers, blocked) {
  if (!headers || typeof headers !== 'object') return null
  let changed = false
  const next = {}
  for (const [key, value] of Object.entries(headers)) {
    if (blocked.has(key.toLowerCase())) {
      changed = true
      continue
    }
    next[key] = value
  }
  return changed ? next : null
}

/**
 * Whether a request in the desktop default session is allowed to send Host `Cookie`
 * headers and accept `Set-Cookie` responses. Cookies in RFC 6265 are host-scoped, not
 * port-scoped, so without this guard Chromium sends the Host's `HttpOnly; SameSite=Strict`
 * owner cookie to every other service on `127.0.0.1:<previewPort>` (iframe initial load,
 * fetch/XHR, images, WebSockets) and lets preview servers poison or evict the Host's
 * cookie jar via `Set-Cookie`. Requiring both exact Host origin (http/ws scheme family +
 * canonical hostname + effective port) and a browser- or Host-origin initiator also blocks
 * cross-port same-site CSRF from preview iframes against the Host.
 *
 * This is only the request-level half of the isolation: webRequest never sees what a
 * preview script writes with `document.cookie` (no network is involved), so renderer-side
 * writes are evicted by the `cookies.on('changed')` watcher in installHostCookieIsolation
 * instead. One residual risk is accepted and documented: Chromium evicts the least
 * recently used cookies of a host once its jar passes the per-host cap (~180 entries),
 * so a preview flooding `document.cookie` can push even the `HttpOnly` owner cookie out
 * of the jar (losing the session until the next restart re-authenticates through the
 * launch token); it cannot, however, shadow the owner value in requests anymore.
 */
export function isHostCookieRequestAllowed(rawUrl, hostOrigin, initiatorOrigin = undefined) {
  if (typeof rawUrl !== 'string' || rawUrl === '' || typeof hostOrigin !== 'string' || hostOrigin === '') {
    return false
  }
  let parsed
  let originParsed
  try {
    parsed = new URL(rawUrl)
    originParsed = new URL(hostOrigin)
  } catch {
    return false
  }
  if (parsed.username !== '' || parsed.password !== '') return false
  if (originParsed.protocol === 'http:') {
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'ws:') return false
  } else if (originParsed.protocol === 'https:') {
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'wss:') return false
  } else {
    return false
  }
  if (parsed.hostname !== originParsed.hostname) return false
  if (effectivePortOf(parsed) !== effectivePortOf(originParsed)) return false
  if (initiatorOrigin !== undefined && initiatorOrigin !== originParsed.origin) return false
  return true
}

/**
 * The hostname of a well-formed http(s)/ws(s) Host origin, lower-cased for jar matching;
 * `null` while the Host's port is unknown or the origin cannot parse.
 */
function hostHostnameOf(hostOrigin) {
  if (typeof hostOrigin !== 'string' || hostOrigin === '') return null
  try {
    return new URL(hostOrigin).hostname.toLowerCase() || null
  } catch {
    return null
  }
}

/**
 * Whether a request target shares the Host's cookie jar. Cookie jars are scoped by host,
 * never by port: `127.0.0.1:<previewPort>` reads and writes the very jar of
 * `127.0.0.1:<hostPort>`, while `localhost:<anyPort>`, `[::1]` or any other hostname is a
 * separate jar that can neither leak the owner cookie nor receive one — so only requests
 * to the Host's own hostname need their Cookie/Set-Cookie stripped, and other services
 * (a user's dev server on `localhost` that signs in with cookies) keep working.
 */
function sharesHostCookieJar(rawUrl, hostOrigin) {
  const hostName = hostHostnameOf(hostOrigin)
  if (hostName === null) return false
  try {
    return new URL(rawUrl).hostname.toLowerCase() === hostName
  } catch {
    return false
  }
}

// A Cookie-change domain is either host-only (`127.0.0.1`) or carries the leading dot of a
// Domain attribute (`.127.0.0.1`); a trailing-dot spelling (`127.0.0.1.`) is a different,
// unrelated host entry that never matches the Host jar.
function hostCookieDomainMatches(domain, hostName) {
  if (typeof domain !== 'string' || domain === '') return false
  return domain.replace(/^\.+/, '').toLowerCase() === hostName
}

// The exact details `cookies.set` expects to expire one jar entry by its (name, domain, path)
// key. Electron's `cookies.remove(url, name)` is NOT keyed by exact path — Chromium matches
// every cookie that would be sent to `url` (including prefix-matched paths and HttpOnly
// entries), so `remove('http://127.0.0.1/api', name)` would also wipe the Host's `Path=/`
// HttpOnly owner cookie of the same name. Expiring via `cookies.set` with `expirationDate: 1`
// targets only the exact (name, domain, path) key and leaves the owner cookie untouched.
function cookieExpiryDetails(cookie) {
  const rawDomain = typeof cookie?.domain === 'string' ? cookie.domain : ''
  const bareDomain = rawDomain.replace(/^\.+/, '')
  if (bareDomain === '' || typeof cookie?.name !== 'string' || cookie.name === '') return null
  const host = bareDomain.includes(':') ? `[${bareDomain}]` : bareDomain
  const path = typeof cookie.path === 'string' && cookie.path !== '' ? cookie.path : '/'
  const secure = cookie.secure === true
  const details = {
    url: `${secure ? 'https' : 'http'}://${host}${path}`,
    name: cookie.name,
    value: '',
    path,
    expirationDate: 1,
  }
  if (secure) details.secure = true
  if (cookie.hostOnly === false && rawDomain.startsWith('.')) details.domain = rawDomain
  return details
}

/**
 * Expires one jar entry by exact (name, domain, path), silently: the eviction of a hostile
 * cookie must never surface as an unhandled rejection, and double expiries (overwrite races)
 * are harmless.
 */
function removeHostCookie(cookies, cookie) {
  const details = cookieExpiryDetails(cookie)
  if (details === null) return
  cookies.set(details).catch(() => {})
}

/**
 * Evicts renderer-written cookies out of the Host's jar. The Host's owner cookie is
 * `HttpOnly` (which `document.cookie` can never produce) and the Host UI never writes
 * cookies of its own, so every non-HttpOnly entry on the Host's hostname is hostile by
 * construction: at best a preview's own session state it has no business keeping in the
 * shared jar, at worst a `Path=/api` shadow of the owner cookie that survives restarts.
 * `document.cookie` writes bypass webRequest entirely, so this `changed` subscription is
 * the only line of defense against them.
 */
function installHostCookieWatcher(ses, readOrigin) {
  const cookies = ses?.cookies
  if (
    !cookies
    || typeof cookies.on !== 'function'
    || typeof cookies.set !== 'function'
  ) {
    return false
  }
  cookies.on('changed', (_event, cookie, _cause, removed) => {
    try {
      if (removed === true || cookie == null || cookie.httpOnly === true) return
      const hostName = hostHostnameOf(readOrigin())
      if (hostName === null || !hostCookieDomainMatches(cookie.domain, hostName)) return
      removeHostCookie(cookies, cookie)
    } catch {
      // A destroyed session or a late event must never break the emitter chain.
    }
  })
  return true
}

/**
 * Removes every already-planted non-HttpOnly cookie of the Host's jar. Called once the
 * Host origin is first known: the `changed` watcher only sees writes that happen after
 * install, so without this sweep a poisoned jar written before the guard was wired (or
 * by a build predating it) would persist forever.
 */
export async function sweepHostCookieJar(ses, hostOrigin) {
  const cookies = ses?.cookies
  if (!cookies || typeof cookies.get !== 'function' || typeof cookies.set !== 'function') return 0
  const hostName = hostHostnameOf(hostOrigin)
  if (hostName === null) return 0
  let entries
  try {
    entries = await cookies.get({})
  } catch {
    return 0
  }
  if (!Array.isArray(entries)) return 0
  let swept = 0
  for (const cookie of entries) {
    if (cookie == null || cookie.httpOnly === true) continue
    if (!hostCookieDomainMatches(cookie.domain, hostName)) continue
    removeHostCookie(cookies, cookie)
    swept += 1
  }
  return swept
}

/**
 * Installs the Host cookie isolation of the default session:
 * - webRequest hooks strip `Cookie` on outbound requests and `Set-Cookie` on responses for
 *   every request that shares the Host's cookie jar (same hostname at any port) but is not
 *   the Host's exact origin + port initiated by the browser or the Host page itself;
 * - a `cookies.on('changed')` watcher evicts non-HttpOnly entries of the Host's jar, the
 *   only artifacts `document.cookie` can plant there (see installHostCookieWatcher).
 */
export function installHostCookieIsolation(ses, getOrigin) {
  const webRequest = ses?.webRequest
  if (
    !webRequest
    || typeof webRequest.onBeforeSendHeaders !== 'function'
    || typeof webRequest.onHeadersReceived !== 'function'
  ) {
    return false
  }
  const readOrigin = typeof getOrigin === 'function' ? getOrigin : () => getOrigin

  // Cookie/Set-Cookie stripping applies only where a leak or a poisoning is possible at
  // all: a request target that shares the Host's host-scoped cookie jar. Other hostnames
  // (the user's dev server on `localhost:<port>`, foreign sites) never carry the owner
  // cookie, and stripping theirs would only break their own sign-in cookies.
  const mustStrip = (rawUrl, hostOrigin, initiatorOrigin) => {
    try {
      // An unreadable Host origin fails closed: when its hostname cannot be determined at
      // all, no cookie of any jar may ride on these requests.
      if (hostHostnameOf(hostOrigin) === null) return true
      if (!sharesHostCookieJar(rawUrl, hostOrigin)) return false
      return !isHostCookieRequestAllowed(rawUrl, hostOrigin, initiatorOrigin)
    } catch {
      return true
    }
  }

  webRequest.onBeforeSendHeaders((details, callback) => {
    if (mustStrip(details?.url, readOrigin(), details?.initiatorOrigin)) {
      const requestHeaders = stripHeaders(details?.requestHeaders, REQUEST_COOKIE_HEADERS)
      if (requestHeaders !== null) {
        callback({ requestHeaders })
        return
      }
    }
    callback({})
  })

  webRequest.onHeadersReceived((details, callback) => {
    if (mustStrip(details?.url, readOrigin(), details?.initiatorOrigin)) {
      const responseHeaders = stripHeaders(details?.responseHeaders, RESPONSE_COOKIE_HEADERS)
      if (responseHeaders !== null) {
        callback({ responseHeaders })
        return
      }
    }
    callback({})
  })

  installHostCookieWatcher(ses, readOrigin)

  return true
}

/**
 * Whether `frame` proves it is the trusted top-level app frame on `origin` (never a
 * subframe, never an opaque/foreign frame, and matching `expectedMainFrame` when given).
 * Destroyed frames throw on getter reads and fail closed.
 */
export function isTrustedTopLevelFrame(frame, origin, expectedMainFrame = undefined) {
  if (typeof origin !== 'string' || origin === '' || frame == null || typeof frame !== 'object') return false
  try {
    if (frame.parent !== null) return false
    if (frame.origin !== origin) return false
    if (expectedMainFrame != null && frame !== expectedMainFrame) {
      const frameId = frame.frameTreeNodeId
      const mainId = expectedMainFrame.frameTreeNodeId
      if (typeof frameId !== 'number' || !Number.isInteger(frameId) || frameId !== mainId) return false
    }
    return true
  } catch {
    return false
  }
}

function referrerOriginOf(details) {
  const raw = details?.referrer?.url
  if (typeof raw !== 'string' || raw === '') return ''
  try {
    return new URL(raw).origin
  } catch {
    return null
  }
}

/**
 * Decides how `webContents.setWindowOpenHandler` handles a `window.open()` request:
 * - `'allow-blank'`: ONLY for `about:blank` whose referrer proves the exact Host origin
 *   (used by DSH sign-in to reserve a hidden popup before redirecting externally; the
 *   created child is independently re-verified against `child.webContents.opener` in
 *   `did-create-window`, where the opener frame IS available).
 * - `'open-external'`: deny creating an Electron window and hand the URL to the OS browser.
 * - `'deny'`: refuse completely without creating a window or opening externally.
 *
 * Electron 44's HandlerDetails carries no information about which frame initiated the
 * popup — its fields are exactly `url`, `frameName`, `features`, `disposition`,
 * `referrer` and `postBody` (see electron.d.ts) — so every popup is treated as untrusted
 * unless the referrer itself vouches for the Host origin. One consequence is accepted
 * rather than fought: a `noopener,noreferrer` external open (from any page, including a
 * loopback preview iframe) arrives indistinguishable from the app's own privacy-minded
 * external links and is handed to the OS browser, which is where link clicks go anyway;
 * it can never become an in-app window, and `openOutside` restricts it to http(s).
 */
export function windowOpenAction(details, origin) {
  if (typeof origin !== 'string' || origin === '' || details == null || typeof details !== 'object') return 'deny'
  try {
    const url = typeof details.url === 'string' ? details.url : ''
    if (url === '') return 'deny'

    const refOrigin = referrerOriginOf(details)
    if (refOrigin === null) return 'deny'

    // Reserved blank windows are allowed only when the referrer proves the exact Host
    // origin (blocking preview iframes, `noreferrer`, and opaque sandboxes up front;
    // `did-create-window` independently enforces `child.webContents.opener === mainFrame`).
    if (url === 'about:blank') {
      return refOrigin === origin ? 'allow-blank' : 'deny'
    }

    // Refuse external opens carrying a foreign referrer (e.g. a loopback preview iframe).
    if (refOrigin !== '' && refOrigin !== origin) return 'deny'
    return 'open-external'
  } catch {
    return 'deny'
  }
}
