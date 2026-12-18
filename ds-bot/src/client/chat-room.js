// Shared center-column layout rule for both desktop and plugin modes.
// Desktop renders `data-bt-center` directly on `<main class="dsb-main">`;
// plugin mode stamps `data-bt-center` onto DSH's center column via `adapter-dsh.js`.
import { installStyles } from './style-install.js'

let hostCollapsedReader = null
let hostNodeSync = null

export function registerHostCollapsed(reader) {
  hostCollapsedReader = typeof reader === 'function' ? reader : null
  return () => {
    if (hostCollapsedReader === reader) hostCollapsedReader = null
  }
}

export function hasHostCollapsedReader() {
  return hostCollapsedReader !== null
}

export function dshCollapsed() {
  return hostCollapsedReader ? hostCollapsedReader() : null
}

// Synchronous DOM-bridge hook for plugin mode: when shared components run
// `useLayoutEffect` on newly mounted DSH nodes before MutationObserver fires,
// plugin mode stamps DSH ancestors on demand; desktop leaves this unregistered.
export function registerHostNodeSync(sync) {
  hostNodeSync = typeof sync === 'function' ? sync : null
  return () => {
    if (hostNodeSync === sync) hostNodeSync = null
  }
}

export function syncHostAncestors(node) {
  if (hostNodeSync && node) hostNodeSync(node)
}

const room = { rule: null }
const roomRule = () => {
  const live = room.rule?.parentStyleSheet?.ownerNode?.isConnected
  if (live) return room.rule
  const declarations = room.rule?.style.cssText ?? ''
  room.rule?.parentStyleSheet?.ownerNode?.remove()
  const style = installStyles(`[data-bt-center]{${declarations}}`, 'chat-room')
  room.rule = style.sheet.cssRules[0]
  return room.rule
}

const writeMargin = (side, width, style) => {
  if (width === null) style.removeProperty(`margin-${side}`)
  else style.setProperty(`margin-${side}`, `${width}px`, 'important')
  if (side === 'left') {
    if (width === null) style.removeProperty('--bt-chat-left')
    else style.setProperty('--bt-chat-left', `${width}px`)
  }
}

const margin = (side, width, style) => {
  writeMargin(side, width, style)
  // A host skin can give the grid item width:100%. That width plus our margins
  // exceeds its track. Own the width until both margin overrides are released,
  // including an explicit zero used while our column is hidden.
  if (style.marginLeft || style.marginRight) style.setProperty('width', 'auto', 'important')
  else style.removeProperty('width')
}

let roomHold = 0
let leftOwner = null
const DEFAULT_HOLD_OWNER = Symbol('default-hold')
const holdOwners = new Set()
const inlineTransitionOwners = new Set()
const touchedPanes = new Map()
const leftStack = []
const canWriteLeft = owner => owner === undefined || (owner !== null && (leftOwner === null || leftOwner === owner))

const clearColumnLeft = (clearTransition = false) => {
  if (typeof document === 'undefined') return
  for (const col of document.querySelectorAll('[data-bt-center]')) {
    writeMargin('left', null, col.style)
    if (clearTransition && inlineTransitionOwners.size === 0) col.style.removeProperty('transition')
  }
}

const restoreTrackedPanes = () => {
  for (const [pane, entry] of touchedPanes) {
    if (pane.isConnected && pane.style.left === entry.written) {
      pane.style.left = entry.saved
    }
  }
  touchedPanes.clear()
}

const clearRuleHoldIfIdle = () => {
  if (holdOwners.size > 0 || typeof document === 'undefined') return
  cancelAnimationFrame(roomHold)
  roomHold = 0
  roomRule().style.removeProperty('transition')
}

export const chatRoom = {
  /** The margin the Bot panel takes on the right, in px, or null for the shell's own. */
  setRight(width) { margin('right', width, roomRule().style) },
  /** Claim ownership of the left-column offset; supersedes any previous holder. */
  claimLeft(owner, onRestore) {
    if (owner === undefined || owner === null) return false
    const idx = leftStack.findIndex(entry => entry.owner === owner)
    if (idx !== -1) {
      // Already tracked: update restore callback, but never allow a superseded
      // lower-stack owner to steal ownership back from a live newer owner.
      if (onRestore !== undefined) leftStack[idx].onRestore = onRestore
      return leftOwner === owner
    }
    const prev = leftOwner
    const superseded = prev !== null && prev !== owner
    leftStack.push({ owner, onRestore })
    leftOwner = owner
    if (superseded) {
      const hadRuleHold = holdOwners.delete(prev)
      const hadInlineTransition = inlineTransitionOwners.delete(prev)
      clearColumnLeft(hadInlineTransition)
      restoreTrackedPanes()
      if (hadRuleHold) clearRuleHoldIfIdle()
    }
    return true
  },
  /** Whether `owner` currently holds the left-column offset. */
  isLeftOwner(owner) {
    return owner !== undefined && owner !== null && leftOwner === owner
  },
  /**
   * Release the left-column offset while `owner` is tracked (or active),
   * handing ownership back to the most recent remaining live owner if any,
   * or resetting unconditionally when `owner` is omitted (`undefined`).
   */
  releaseLeft(owner) {
    if (owner === null) return false
    if (owner === undefined) {
      const prev = leftOwner
      leftOwner = null
      leftStack.length = 0
      const hadRuleHold = prev !== null && holdOwners.delete(prev)
      const hadInlineTransition = prev !== null && inlineTransitionOwners.delete(prev)
      if (typeof document !== 'undefined') {
        clearColumnLeft(hadInlineTransition)
        restoreTrackedPanes()
        if (hadRuleHold) clearRuleHoldIfIdle()
        margin('left', null, roomRule().style)
        document.documentElement?.style?.setProperty('--bt-left-inset', '0px')
      }
      return true
    }
    const idx = leftStack.findIndex(entry => entry.owner === owner)
    if (idx !== -1) leftStack.splice(idx, 1)
    if (leftOwner !== owner) return false
    const hadRuleHold = holdOwners.delete(owner)
    const hadInlineTransition = inlineTransitionOwners.delete(owner)
    const next = leftStack.at(-1)
    if (next !== undefined) {
      leftOwner = next.owner
      if (typeof document !== 'undefined') {
        clearColumnLeft(hadInlineTransition)
        restoreTrackedPanes()
        if (hadRuleHold) clearRuleHoldIfIdle()
      }
      next.onRestore?.()
      return true
    }
    leftOwner = null
    if (typeof document !== 'undefined') {
      clearColumnLeft(hadInlineTransition)
      restoreTrackedPanes()
      if (hadRuleHold) clearRuleHoldIfIdle()
      margin('left', null, roomRule().style)
      document.documentElement?.style?.setProperty('--bt-left-inset', '0px')
    }
    return true
  },
  /** The margin our own left column takes while the shell sidebar is collapsed. */
  setLeft(width, owner) {
    if (!canWriteLeft(owner)) return
    if (owner === undefined && width === null) leftOwner = null
    margin('left', width, roomRule().style)
  },
  /** The width full-width host rows must leave clear for our docked left column. */
  setLeftInset(width, owner) {
    if (!canWriteLeft(owner)) return
    if (typeof document === 'undefined') return
    document.documentElement?.style?.setProperty('--bt-left-inset', `${Math.max(0, Math.round(width))}px`)
  },
  setColumnLeft(column, width, owner) {
    if (!canWriteLeft(owner)) return
    writeMargin('left', width, column.style)
  },
  /** Write an inline transition on a center column, tracked separately from rule-level holds. */
  setColumnTransition(column, value, owner = DEFAULT_HOLD_OWNER) {
    if (owner === null) return
    if (owner !== DEFAULT_HOLD_OWNER && !canWriteLeft(owner)) return
    inlineTransitionOwners.add(owner)
    column.style.setProperty('transition', value, 'important')
  },
  /** Release an owner's inline transition claim and remove the inline property when no owner remains. */
  clearColumnTransitions(columns, owner = DEFAULT_HOLD_OWNER) {
    if (owner === null) return
    const hadOwner = inlineTransitionOwners.delete(owner)
    if (owner !== DEFAULT_HOLD_OWNER && !canWriteLeft(owner) && !hadOwner) return
    if (inlineTransitionOwners.size > 0) return
    for (const column of columns) column.style.removeProperty('transition')
  },
  /** Write a pane's inline `left` during left-column drag/spring while recording its pre-drag baseline. */
  setPaneLeft(pane, leftPx, owner) {
    if (!canWriteLeft(owner)) return
    const next = `${leftPx}px`
    const existing = touchedPanes.get(pane)
    if (existing === undefined) touchedPanes.set(pane, { saved: pane.style.left, written: next })
    else existing.written = next
    pane.style.left = next
  },
  /** Restore any panes still holding this owner's transient inline `left`, or drop tracking when landed. */
  finishPanes(owner, { restore = false } = {}) {
    if (!canWriteLeft(owner)) return
    if (restore) restoreTrackedPanes()
    else touchedPanes.clear()
  },
  /** While on, a margin change lands at once instead of gliding. */
  hold(on, owner = DEFAULT_HOLD_OWNER) {
    if (owner === null) return
    if (on) {
      if (owner !== DEFAULT_HOLD_OWNER && !canWriteLeft(owner)) return
      holdOwners.add(owner)
      cancelAnimationFrame(roomHold)
      roomHold = 0
      if (typeof document !== 'undefined') roomRule().style.setProperty('transition', 'none', 'important')
      return
    }
    holdOwners.delete(owner)
    if (holdOwners.size > 0 || typeof document === 'undefined') return
    cancelAnimationFrame(roomHold)
    // Two frames, so the last held write is on screen before the glide comes back.
    roomHold = requestAnimationFrame(() => {
      roomHold = requestAnimationFrame(() => {
        roomHold = 0
        if (holdOwners.size === 0) roomRule().style.removeProperty('transition')
      })
    })
  },
  /** The columns themselves, for a drag's per-frame writes. */
  columns() {
    roomRule()
    return [...document.querySelectorAll('[data-bt-center]')]
  },
}
