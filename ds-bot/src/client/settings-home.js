// The way into Settings: the front page is the one input (settings-intent.js), and the
// pages behind it open from a direct route, from what the input finds, or from "All
// settings". Once the pages are open they stay until Settings closes.
import { createElement as h, Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { reducedEffects, reducedMotion } from './motion.js'
import { dshPages, SettingsDialog as SettingsPages, settingsPageAvailable } from './settings.js'
import { SettingsIntent } from './settings-intent.js'

// `guide` is an old name of the front page; `general` without a target is what a bare
// openSettings() meant before there was one.
export const isFrontPage = (page, id) => (page === undefined || page === null || page === 'overview' || page === 'guide') && !id

const HANDOVER_MS = 220
// The settings pages' own box (.bt-settings in styles.js), so the glass lands on it.
function pagesBox() {
  const { innerWidth: width, innerHeight: height } = window
  if (width <= 768) return { width, height, top: 0, radius: 0 }
  const chrome = Number.parseFloat(getComputedStyle(document.body).getPropertyValue('--bt-chrome-top')) || 0
  const tall = Math.min(780, height - 64)
  return { width: Math.min(1100, width - 48), height: tall, top: Math.round((height - chrome - tall) / 2), radius: 20 }
}

/** The Settings dialog. Props are the pages' own (settings.js). */
export function SettingsDialog(props) {
  const { page, id, roster, actions, dsh, leaving = false } = props
  // front · growing (the glass takes the pages' shape) · pages
  const [stage, setStage] = useState(() => (isFrontPage(page, id) ? 'front' : 'pages'))
  const [arrival, setArrival] = useState(null)
  const [handover, setHandover] = useState(false)
  const [box, setBox] = useState(null)
  const timer = useRef(0)
  useEffect(() => () => clearTimeout(timer.current), [])
  // Something outside sent Settings to a page while the input was open.
  const front = stage !== 'pages'
  useEffect(() => { if (front && !isFrontPage(page, id)) setStage('pages') }, [page, id, front])

  const arrive = useCallback(() => {
    setStage((now) => {
      if (now !== 'growing') return now
      setHandover(true)
      timer.current = setTimeout(() => setHandover(false), HANDOVER_MS)
      return 'pages'
    })
  }, [])
  const open = useCallback((hit) => {
    setArrival(hit ?? {})
    if (reducedMotion() || reducedEffects()) { setStage('pages'); return }
    setBox(pagesBox())
    setStage('growing')
    // The glass reports when it lands; this holds the way open if a hidden window never animates.
    timer.current = setTimeout(arrive, 600)
  }, [arrive])

  const context = useMemo(() => ({
    roster, actions, dsh, extra: dshPages(dsh), hasSurface: typeof actions.setSurface === 'function', pageAvailable: settingsPageAvailable({ actions, dsh }),
  }), [roster, actions, dsh])
  return h(Fragment, null,
    front ? null : h(SettingsPages, { ...props, arrival }),
    front || handover ? h(SettingsIntent, {
      key: 'front', context, leaving: leaving || !front, onOpen: open, onClose: actions.closeSettings, growTo: front ? (stage === 'growing' ? box : null) : box, onGrown: arrive,
    }) : null)
}
