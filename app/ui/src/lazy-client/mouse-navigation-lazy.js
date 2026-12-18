// Desktop-only retryable lazy entry for mouse side-button navigation so the
// dispatcher stays out of cold-start eager JS while DOM / Electron IPC entry
// listeners remain synchronously armed and recover cleanly from chunk load failures.
import { MOUSE_BACK_CODE, MOUSE_FORWARD_CODE, isShortcutRecording, mouseButtonCodeOfEvent } from '../../../../ds-bot/src/client/shortcuts-model.js'
import { createChunkLoader } from '../retryable-lazy.js'

const loadMouseNavigationChunk = createChunkLoader(
  () => import('../../../../ds-bot/src/client/mouse-navigation.js'),
  /\/mouse-navigation(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

let cachedModule = null
let inflightModule = null
let loadAttempt = 0

export function loadMouseNavigationModule() {
  if (cachedModule !== null) return Promise.resolve(cachedModule)
  if (inflightModule === null) {
    const attempt = loadAttempt
    inflightModule = loadMouseNavigationChunk(attempt)
      .then((mod) => {
        cachedModule = mod
        return mod
      })
      .catch((err) => {
        loadAttempt = attempt + 1
        throw err
      })
      .finally(() => {
        inflightModule = null
      })
  }
  return inflightModule
}

/**
 * Binds lightweight synchronous DOM capture listeners and the Electron
 * `dsBotApp.onNavigateHistory` IPC channel. On first side-button input (or after
 * a transient chunk failure), loads `mouse-navigation.js` through a retryable
 * cache-busting loader and forwards events in order while honoring unmount cleanup.
 */
export function attachLazyMouseNavigation({
  target = typeof window === 'undefined' ? null : window,
  bridge = null,
  resolveEvent,
  onCommand,
  loadModule = loadMouseNavigationModule,
} = {}) {
  let disposed = false
  let dispatcher = null
  let pendingLoad = null

  const ensureDispatcher = () => {
    if (disposed) return Promise.resolve(null)
    if (dispatcher !== null) return Promise.resolve(dispatcher)
    if (pendingLoad === null) {
      let raw
      try {
        raw = loadModule()
      } catch (err) {
        raw = Promise.reject(err)
      }
      pendingLoad = Promise.resolve(raw)
        .then((mod) => {
          if (disposed || typeof mod?.createMouseNavDispatcher !== 'function') return null
          dispatcher = mod.createMouseNavDispatcher({ resolveEvent, onCommand })
          return dispatcher
        })
        .catch(() => null)
        .finally(() => {
          pendingLoad = null
        })
    }
    return pendingLoad
  }

  const isSideButtonEvent = event => Boolean(event && (event.button === 3 || event.button === 4 || mouseButtonCodeOfEvent(event)))

  // A bound-but-not-executable resolution (`bound: true`, `id: null`) means the event is
  // intercepted right now by a foreground modal or an active shortcut recording. Such an
  // event must never be queued for replay: by the time the chunk finishes loading the
  // modal may be gone, and replaying it would execute a navigation the user never meant.
  // Events legitimate at arrival time still re-resolve against the live state inside the
  // real dispatcher, so a modal opened during the load keeps blocking them there.
  const interceptedAtArrival = (probe) => {
    if (typeof resolveEvent !== 'function') return false
    let resolved = null
    try { resolved = resolveEvent(probe) } catch { resolved = null }
    return Boolean(resolved && resolved.bound && !resolved.id)
  }

  const forwardDom = (method, event) => {
    if (disposed) return
    if (dispatcher !== null) {
      dispatcher[method](event)
      return
    }
    if (!isSideButtonEvent(event)) return
    if (typeof event.target?.closest !== 'function' || !event.target.closest('webview')) {
      if (isShortcutRecording() || resolveEvent?.(event)?.bound) event.preventDefault?.()
    }
    if (interceptedAtArrival(event)) return
    void ensureDispatcher().then((inst) => {
      if (!disposed && inst) inst[method](event)
    })
  }

  const onMouseDown = (event) => { forwardDom('handleMouseDown', event) }
  const onMouseUp = (event) => { forwardDom('handleMouseUp', event) }
  const onAuxClick = (event) => { forwardDom('handleAuxClick', event) }
  const onBlur = () => {
    if (disposed) return
    if (dispatcher !== null) {
      dispatcher.handleBlur()
      return
    }
    if (pendingLoad !== null) {
      void pendingLoad.then((inst) => {
        if (!disposed && inst) inst.handleBlur()
      })
    }
  }

  if (typeof target?.addEventListener === 'function') {
    target.addEventListener('mousedown', onMouseDown, true)
    target.addEventListener('mouseup', onMouseUp, true)
    target.addEventListener('auxclick', onAuxClick, true)
    target.addEventListener('blur', onBlur)
  }

  const offBridge = typeof bridge?.onNavigateHistory === 'function'
    ? bridge.onNavigateHistory((direction) => {
        if (disposed) return
        if (dispatcher !== null) {
          dispatcher.handleAppCommand(direction)
          return
        }
        if (direction !== 'back' && direction !== 'forward') return
        // Same interception gate as DOM events, using the synthetic probe the real
        // dispatcher itself resolves for an app command of this direction.
        if (interceptedAtArrival({
          code: direction === 'back' ? MOUSE_BACK_CODE : MOUSE_FORWARD_CODE,
          button: direction === 'back' ? 3 : 4,
        })) return
        void ensureDispatcher().then((inst) => {
          if (!disposed && inst) inst.handleAppCommand(direction)
        })
      })
    : null

  return () => {
    disposed = true
    dispatcher = null
    if (typeof target?.removeEventListener === 'function') {
      target.removeEventListener('mousedown', onMouseDown, true)
      target.removeEventListener('mouseup', onMouseUp, true)
      target.removeEventListener('auxclick', onAuxClick, true)
      target.removeEventListener('blur', onBlur)
    }
    if (typeof offBridge === 'function') offBridge()
  }
}
