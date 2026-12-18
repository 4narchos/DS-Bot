// Desktop-only lazy proxy for `ds-bot/src/client/bot-browsers.js` so Bot browser
// webview plumbing stays out of the cold-start eager JS bundle and loads on demand
// after roster hydration or on the first user/host browser action.
import { createChunkLoader } from '../retryable-lazy.js'

const SEARCH_URL = 'https://www.bing.com/search?q='
const METADATA_HOST = /^(169\.254\.\d+\.\d+|\[fd00:ec2::254\]|metadata\.google\.internal)$/i

export const blockedAddress = url => URL.canParse(url) && METADATA_HOST.test(new URL(url).hostname)

export function browserAddress(input) {
  const text = String(input ?? '').trim()
  if (text === '') return null
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(text)) return /^https?:\/\//i.test(text) && URL.canParse(text) ? new URL(text).href : null
  if (/^(about|javascript|data|file|blob|chrome|devtools|view-source):/i.test(text)) return null
  const host = text.split(/[/?#]/)[0]
  const local = /^(localhost|127(\.\d+){3}|10(\.\d+){3}|192\.168(\.\d+){2}|172\.(1[6-9]|2\d|3[01])(\.\d+){2}|\[[\da-f:]+\])(:\d+)?$/i.test(host)
  const looksLikeHost = !/\s/.test(text) && (local || /^[^\s.]+(\.[^\s.]+)+(:\d+)?$/.test(host))
  if (looksLikeHost && URL.canParse(`http://${text}`)) return new URL(`${local ? 'http' : 'https'}://${text}`).href
  return `${SEARCH_URL}${encodeURIComponent(text)}`
}

const loadBotBrowsersChunk = createChunkLoader(
  () => import('../../../../ds-bot/src/client/bot-browsers.js'),
  /\/bot-browsers(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

let cachedModule = null
let inflightModule = null

function loadBotBrowsersModule() {
  if (cachedModule !== null) return Promise.resolve(cachedModule)
  if (inflightModule === null) {
    inflightModule = loadBotBrowsersChunk(0)
      .catch(() => loadBotBrowsersChunk(1))
      .then((mod) => {
        cachedModule = mod
        return mod
      })
      .finally(() => {
        inflightModule = null
      })
  }
  return inflightModule
}

export function createBotBrowsers(options) {
  const { createSource } = options
  const tabs = createSource({})
  const pages = createSource({})
  const holds = createSource({})
  let real = null
  let initPromise = null
  let disposed = false
  let detachMirrors = null
  let hasPendingHolds = false
  let pendingHolds = null
  let pendingRetainIds = null
  const pendingOps = []

  const ensureReal = () => {
    if (disposed) return Promise.resolve(null)
    if (real !== null) return Promise.resolve(real)
    if (initPromise === null) {
      initPromise = loadBotBrowsersModule()
        .then((mod) => {
          if (disposed) return null
          const next = mod.createBotBrowsers(options)
          real = next
          if (hasPendingHolds) next.setHolds(pendingHolds)
          tabs.set(next.tabs.getSnapshot())
          pages.set(next.pages.getSnapshot())
          holds.set(next.holds.getSnapshot())
          const offTabs = next.tabs.subscribe(() => { if (real === next) tabs.set(next.tabs.getSnapshot()) })
          const offPages = next.pages.subscribe(() => { if (real === next) pages.set(next.pages.getSnapshot()) })
          const offHolds = next.holds.subscribe(() => { if (real === next) holds.set(next.holds.getSnapshot()) })
          detachMirrors = () => { offTabs(); offPages(); offHolds() }
          if (pendingRetainIds !== null) {
            const ids = pendingRetainIds
            pendingRetainIds = null
            void Promise.resolve(next.retain(ids)).catch(() => {})
          }
          while (pendingOps.length > 0 && !disposed && real === next) {
            const op = pendingOps.shift()
            try { op(next) } catch { /* best-effort deferred op */ }
          }
          return next
        })
        .catch((err) => {
          initPromise = null
          throw err
        })
    }
    return initPromise
  }

  const whenReady = (fn) => {
    if (disposed) return
    if (real !== null) {
      fn(real)
      return
    }
    pendingOps.push(fn)
    void ensureReal().catch(() => {})
  }

  const runVoid = (fn) => {
    if (disposed) return
    if (real !== null) {
      fn(real)
      return
    }
    pendingOps.push(fn)
    void ensureReal().catch(() => {})
  }

  return {
    tabs,
    pages,
    holds,
    ready: ensureReal,
    whenReady,
    ensureReal,
    ensureTabs: (botId) => { runVoid(inst => inst.ensureTabs(botId)) },
    openTab: (botId) => {
      if (real !== null) return real.openTab(botId)
      runVoid(inst => inst.openTab(botId))
      return null
    },
    closeTab: (botId, tabId) => ensureReal().then(inst => inst?.closeTab(botId, tabId)),
    activate: (botId, tabId) => { runVoid(inst => inst.activate(botId, tabId)) },
    show: (tabId, box) => { runVoid(inst => inst.show(tabId, box)) },
    navigate: (tabId, input) => ensureReal().then(inst => (inst ? inst.navigate(tabId, input) : false)),
    command: (tabId, name) => ensureReal().then(inst => inst?.command(tabId, name)),
    focus: tabId => ensureReal().then(inst => inst?.focus(tabId)),
    execute: (tabId, script, opts) => ensureReal().then(inst => inst?.execute(tabId, script, opts)),
    setPreview: (tabId, opts) => ensureReal().then(inst => inst?.setPreview(tabId, opts)),
    clearConsoleErrors: (tabId) => { runVoid(inst => inst.clearConsoleErrors(tabId)) },
    openPages: () => (real !== null ? real.openPages() : {}),
    read: (...args) => ensureReal().then(inst => inst?.read(...args)),
    list: (...args) => ensureReal().then(inst => inst?.list(...args)),
    setHolds: (next) => {
      pendingHolds = next
      hasPendingHolds = true
      if (real !== null) real.setHolds(next)
      else holds.set(next && typeof next === 'object' ? next : {})
    },
    retain: (ids) => {
      pendingRetainIds = ids
      if (real !== null) return real.retain(ids)
      return Promise.resolve()
    },
    dispose: () => {
      disposed = true
      pendingOps.length = 0
      pendingRetainIds = null
      detachMirrors?.()
      detachMirrors = null
      const current = real
      real = null
      current?.dispose()
    },
  }
}

export function serveBrowserReads({ browsers, post, ...rest }) {
  let stopped = false
  let stopReal = null
  void Promise.all([
    loadBotBrowsersModule(),
    typeof browsers?.ensureReal === 'function' ? browsers.ensureReal() : Promise.resolve(browsers),
  ]).then(([mod, real]) => {
    if (stopped || !real) return
    const target = browsers?.openUrl !== undefined ? { ...real, openUrl: browsers.openUrl } : real
    stopReal = mod.serveBrowserReads({ ...rest, browsers: target, post })
  }).catch(() => {})
  return () => {
    stopped = true
    stopReal?.()
    stopReal = null
  }
}
