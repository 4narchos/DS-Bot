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
// The app origin is matched by effective port too: `http://localhost:<appPort>` and
// `http://127.0.0.1:<appPort>` (and `[::1]`) are the same server however the host is
// spelled, so comparing origins string-wise would let a subframe re-enter the privileged
// application through a loopback spelling variant.
function effectivePortOf(parsed) {
  if (parsed.port) return parsed.port
  return parsed.protocol === 'https:' ? '443' : '80'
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
  return { host, port }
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
 * the Electron payload itself (`isRedirect`, and the `approvedLoopbackPort` recorded when
 * `will-frame-navigate` admitted a loopback mount or port switch). Every frame, ancestor
 * and initiator getter that throws — destroyed frames do — closes the decision rather
 * than degrading it.
 */
export function subframeNavigationAllowed(url, origin, frame = null, details = undefined, options = undefined) {
  if (typeof url !== 'string' || url === '') return false
  try {
    const isRedirect = options?.isRedirect === true
    const approvedLoopbackPort = typeof options?.approvedLoopbackPort === 'string' && options.approvedLoopbackPort !== ''
      ? options.approvedLoopbackPort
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
    // loopback port (just as a Canvas subtree is bound to its ticket). Reloads and
    // in-document navigation on the same port keep working, while untrusted preview code
    // and nested iframes cannot pivot sideways to unrelated local services (e.g. DS Bot's
    // external API port 17830, other DSH instances, or local OAuth/MCP servers). Only a
    // direct child of the top-level app frame initiated by the trusted app origin may
    // switch the iframe to a different loopback preview port — and a server-side 302
    // redirect (`isRedirect === true`) may NEVER switch ports on its own even though
    // Chromium preserves the original trusted `initiator.origin === origin`: it must stay
    // on the mounted port (or the specific port just approved by `will-frame-navigate`).
    const mountedLoopback = loopbackPreviewOf(frameUrl, origin)
      ?? chain.map(entry => loopbackPreviewOf(entry.url, origin)).find(Boolean)
    if (mountedLoopback !== undefined) {
      if (inertAboutUrl(url)) return true
      const targetLoopback = loopbackPreviewOf(url, origin)
      if (targetLoopback === undefined) return false
      if (isRedirect) {
        const canUseApprovedSwitch = approvedLoopbackPort !== undefined
          && chain.length === 1
          && typeof origin === 'string' && origin !== ''
          && chain[0].origin === origin
          && initiatorOrigin === origin
        const expectedPort = canUseApprovedSwitch ? approvedLoopbackPort : mountedLoopback.port
        return targetLoopback.port === expectedPort
      }
      if (targetLoopback.port === mountedLoopback.port) return true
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
    // redirect strictly to `approvedLoopbackPort` recorded by `will-frame-navigate` so a
    // preview server on port 8734 cannot 302-pivot to an unrelated local port like 17830.
    const initialLoopback = loopbackPreviewOf(url, origin)
    if (initialLoopback !== undefined) {
      if (isRedirect && initialLoopback.port !== approvedLoopbackPort) return false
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
 * Records the loopback preview port approved by `will-frame-navigate` for each frame so
 * `will-redirect` can permit same-port dev-server redirects before commit while blocking
 * cross-port 302 pivots that inherit the app's trusted `initiator.origin`.
 */
export function createSubframeNavigationGuard(origin) {
  const byFrame = new WeakMap()
  const byNodeId = new Map()

  const readNodeId = (frame) => {
    const id = frame?.frameTreeNodeId
    return typeof id === 'number' && Number.isInteger(id) ? id : undefined
  }

  const getApprovedPort = (frame) => {
    if (frame == null || typeof frame !== 'object') return undefined
    const nodeId = readNodeId(frame)
    if (nodeId !== undefined && byNodeId.has(nodeId)) return byNodeId.get(nodeId)
    return byFrame.get(frame)
  }

  const setApprovedPort = (frame, port) => {
    if (frame == null || typeof frame !== 'object') return
    const nodeId = readNodeId(frame)
    if (port === undefined) {
      byFrame.delete(frame)
      if (nodeId !== undefined) byNodeId.delete(nodeId)
      return
    }
    byFrame.set(frame, port)
    if (nodeId !== undefined) {
      byNodeId.delete(nodeId)
      byNodeId.set(nodeId, port)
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
        setApprovedPort(frame, target?.port)
      } catch {
        // Destroyed frame getter after allow: fail closed so no stale port is trusted.
        return false
      }
      return true
    },
    allowRedirect(url, frame = null, details = undefined) {
      let approvedLoopbackPort
      try {
        approvedLoopbackPort = getApprovedPort(frame)
      } catch {
        return false
      }
      return subframeNavigationAllowed(url, origin, frame, details, {
        isRedirect: true,
        approvedLoopbackPort,
      })
    },
  }
}
