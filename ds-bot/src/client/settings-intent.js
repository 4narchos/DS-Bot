// Settings as one input (docs/plans/2026-12-18-settings-intent.md). The user says what
// they want; the model picks the settings and values; the same pane of glass opens to show
// them, closes to a drop once they are saved, and grows into a settings page for what has
// no control of its own. A control the user moves by hand saves at once, like everywhere
// else in Settings; what the model proposes waits for one Enter.
import { createElement as h, Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { ArrowUpIcon, CheckIcon, ChevronRightIcon, CloseIcon, SlidersIcon } from './icons.js'
import { BotAvatar, RoomAvatar } from './mark.js'
import { ModelMenu } from './model-menu.js'
import { isImeComposing } from './enter-key.js'
import { triggerColorMorph } from './appearance.js'
import { hostText, t } from './i18n.js'
import { SPRING_POP, SPRING_TAP } from './motion.js'
import { Choice, InlineText, SelectMenu, SettingRow, Switch } from './ui/controls.js'
import { Dialog } from './ui/dialog.js'
import { LiquidSurface, LIQUID_CSS } from './ui/liquid.js'
import { Slider } from './ui/slider.js'
import { acceptValue } from '../shared/settings-intent.js'
import { holdsSecret, intentCatalog, intentSpecs, planRows, previewRows, saveChanges, valueText } from './settings-intent-model.js'

const PREVIEW_DELAY = 140
const DONE_MS = 6_000
// Enter that asked for the plan must not also agree to it when a quick model answers first.
const AGREE_AFTER = 350
const SLIDER_STEPS = 60
const INPUT_HEIGHT = 60

const viewport = () => ({ width: window.innerWidth, height: window.innerHeight })
function useWindowSize() {
  const [size, setSize] = useState(viewport)
  useEffect(() => {
    const sync = () => setSize(viewport())
    window.addEventListener('resize', sync)
    return () => window.removeEventListener('resize', sync)
  }, [])
  return size
}

// The computer's own proxy, read once; it lives in the desktop shell, not in the team.
function useProxy() {
  const api = globalThis.dsBotApp?.proxy
  const [value, setValue] = useState(null)
  useEffect(() => {
    if (!api) return undefined
    let live = true
    void Promise.resolve(api.get()).then((info) => { if (live && info) setValue({ mode: info.mode ?? 'system', url: info.url ?? '', bypass: info.bypass ?? '' }) }, () => {})
    return () => { live = false }
  }, [api])
  return useMemo(() => (api && value ? {
    value,
    save: async (next) => {
      const kept = await api.set(next)
      setValue({ mode: kept?.mode ?? next.mode, url: kept?.url ?? next.url, bypass: kept?.bypass ?? next.bypass })
    },
  } : null), [api, value])
}

function ControlField({ control, value, models, roster, actions, set, disabled }) {
  const { kind, label } = control
  if (kind === 'switch') return h(Switch, { label, on: value === true, disabled, onChange: set })
  if (kind === 'choice') {
    const short = control.options.length <= 3 && control.options.every(([, text]) => text.length <= 12)
    return short
      ? h(Choice, { label, value, options: control.options, translate: false, disabled, pick: set })
      : h(SelectMenu, { 'aria-label': label, value, disabled, options: control.options.map(([id, text]) => ({ value: id, label: text })), onChange: set })
  }
  if (kind === 'number') {
    const { min, max, step } = control
    if ((max - min) / step <= SLIDER_STEPS) return h(Slider, { label, value, min, max, step, format: control.format ?? String, delay: 250, disabled, onCommit: set })
    const keep = (text) => { const accepted = acceptValue(control, text); if (accepted) set(accepted.value) }
    return h(InlineText, { label, className: 'bt-input bt-set-number', value: String(value), disabled, onSave: keep })
  }
  if (kind === 'color') {
    return h(Fragment, null,
      value === null ? null : h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled, onClick: () => set(null) }, t('Reset')),
      h('input', { type: 'color', className: 'bt-look-well', value: value ?? control.fallback, disabled, 'aria-label': label, onChange: event => set(event.target.value) }))
  }
  if (kind === 'model') {
    return h(Fragment, null,
      control.nullable && value !== null ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled, onClick: () => set(null) }, t('Reset')) : null,
      h(ModelMenu, {
        bot: { id: control.id, name: label, model: value ?? undefined }, roster: { ...roster, models }, actions, run: promise => promise,
        wide: true, withEfforts: false, disabled, fallbackModel: control.fallback, onPick: set,
      }))
  }
  return h(InlineText, { label, className: 'bt-input bt-intent-text', value: value ?? '', placeholder: control.placeholder ?? t('Default'), required: control.required, maxLength: 200, disabled, onSave: text => set(text === '' ? null : text) })
}

function ControlRow({ row, control, catalog, roster, actions, set, failure, disabled, order }) {
  const proposed = 'proposed' in row
  const value = proposed ? row.proposed : control.value
  const now = proposed && value !== control.value ? t('Now {value}', { value: valueText(control, control.value, catalog.models) }) : null
  const label = control.bot
    ? h('span', { className: 'bt-intent-bot' }, h(BotAvatar, { bot: control.bot, size: 22, badge: false, live: false }), h('span', null, `${control.bot.name} · ${control.label}`))
    : control.label
  return h(SettingRow, {
    label,
    hint: failure ? h('span', { className: 'bt-danger', role: 'alert' }, failure) : now,
    className: `bt-intent-row${control.kind === 'model' ? ' bt-set-model' : ''}${now ? ' bt-intent-new' : ''}`,
    settingId: `intent:${order}`,
  }, h(ControlField, { control, value, models: catalog.models, roster, actions, set, disabled }))
}

function PlaceRow({ hit, roster, open }) {
  const face = hit.kind === 'bot' ? h(BotAvatar, { bot: hit.bot, size: 22, badge: false, live: false })
    : hit.kind === 'room' ? h(RoomAvatar, { room: hit.room, roster, size: 22 }) : null
  return h('button', { type: 'button', className: 'bt-set-row bt-intent-row', onClick: () => open(hit) },
    face,
    h('span', { className: 'bt-set-copy' }, h('span', null, hit.title), hit.meta && hit.meta !== hit.title ? h('span', { className: 'bt-set-hint' }, hit.meta) : null),
    h('span', { className: 'bt-chevron' }, h(ChevronRightIcon)))
}

/**
 * @param {object} props
 * @param {object} props.context - what the search and the controls read: roster, actions, dsh, extra, pageAvailable, hasSurface
 * @param {(hit: object | null) => void} props.onOpen - grows into the settings pages, on a hit or on Overview
 * @param {{ width: number, height: number, top: number, radius: number } | null} props.growTo - the shape to grow into before the pages take over
 * @param {() => void} props.onGrown
 */
export function SettingsIntent({ context: base, leaving = false, onOpen, onClose, growTo = null, onGrown }) {
  const { roster, actions } = base
  const readOnly = Boolean(roster.readOnly)
  const proxy = useProxy()
  const context = useMemo(() => ({ ...base, proxy }), [base, proxy])
  const catalog = useMemo(() => intentCatalog(context), [context])
  const screen = useWindowSize()
  const [text, setText] = useState('')
  // idle · preview (found while typing) · thinking · plan · saving · done
  const [phase, setPhase] = useState('idle')
  const [rows, setRows] = useState([])
  const [note, setNote] = useState('')
  const [failures, setFailures] = useState({})
  const [done, setDone] = useState(null)
  const input = useRef(null)
  const asked = useRef({ text: '', at: 0, abort: null })
  const latest = useRef({})
  latest.current = { context, catalog, phase, rows }
  const needsModel = catalog.models.length === 0 && typeof actions.providers === 'function'

  const toInput = useCallback((select = false) => {
    input.current?.focus({ preventScroll: true })
    if (select) input.current?.select()
  }, [])
  useEffect(() => { if (!leaving && !growTo) toInput() }, [leaving, growTo, toInput])
  useEffect(() => () => { asked.current.abort?.abort() }, [])

  const show = (nextPhase, nextRows = [], nextNote = '') => {
    setFailures({})
    setRows(nextRows)
    setNote(nextNote)
    setPhase(nextPhase)
  }
  // What the words already name shows up while the user is still typing.
  useEffect(() => {
    if (phase !== 'idle' && phase !== 'preview') return undefined
    const wish = text.trim()
    if (wish === '') { if (phase === 'preview') show('idle'); return undefined }
    const timer = setTimeout(() => {
      // The request went out before the pause ended: its answer decides what shows.
      if (latest.current.phase !== 'idle' && latest.current.phase !== 'preview') return
      const found = previewRows(wish, latest.current.context, latest.current.catalog)
      show(found.length > 0 ? 'preview' : 'idle', found)
    }, PREVIEW_DELAY)
    return () => clearTimeout(timer)
  }, [text])
  useEffect(() => {
    if (phase !== 'done') return undefined
    const timer = setTimeout(() => { if (latest.current.phase === 'done') { setDone(null); show('idle') } }, DONE_MS)
    return () => clearTimeout(timer)
  }, [phase, done])
  // The input comes back with every shape that has one, and takes the keyboard again: one
  // Enter asks, the next one agrees.
  useEffect(() => {
    if (leaving || (phase !== 'idle' && phase !== 'plan')) return
    toInput()
    const end = input.current?.value.length ?? 0
    input.current?.setSelectionRange(end, end)
  }, [phase])

  const fallBack = (wish, message) => show('plan', previewRows(wish, latest.current.context, latest.current.catalog), message)
  const ask = async () => {
    const wish = text.trim()
    if (wish === '' || phase === 'thinking' || phase === 'saving') return
    asked.current.abort?.abort()
    const abort = new AbortController()
    asked.current = { text: wish, at: Date.now(), abort }
    // A key typed here never leaves the computer: its own page takes it.
    if (holdsSecret(wish)) {
      show('plan', planRows((wish.includes('://') ? ['network-proxy-address'] : ['add-provider', 'secrets']).map(id => ({ id })), catalog), t('That looks like a key, so it was not sent to a model. Add it here:'))
      return
    }
    if (catalog.models.length === 0 || typeof actions.planSettings !== 'function') {
      fallBack(wish, needsModel ? t('Add a model and you can ask in your own words.') : '')
      return
    }
    show('thinking')
    let plan
    try {
      plan = await actions.planSettings({ text: wish, settings: intentSpecs(catalog), models: catalog.models.map(({ ref, name }) => ({ ref, name })) }, abort.signal)
    } catch (error) {
      if (abort.signal.aborted) return
      fallBack(wish, hostText(error?.message ?? String(error)))
      return
    }
    if (abort.signal.aborted) return
    const next = planRows(plan.items ?? [], latest.current.catalog)
    asked.current.at = Date.now()
    // One place to go and nothing to decide: go there.
    if (next.length === 1 && !plan.note && latest.current.catalog.places.has(next[0].id)) { onOpen(latest.current.catalog.places.get(next[0].id)); return }
    show('plan', next, plan.note || (next.length === 0 ? t('No setting matches that yet.') : ''))
  }

  const proposals = rows.flatMap((row) => {
    const control = catalog.controls.get(row.id)
    return control && 'proposed' in row && row.proposed !== control.value ? [{ control, value: row.proposed }] : []
  })
  const commit = async (changes, after) => {
    if (changes.some(({ control }) => control.recolors)) triggerColorMorph()
    const before = changes.map(({ control }) => ({ control, value: control.value }))
    const { saved, failed } = await saveChanges(changes)
    const kept = new Set(saved.map(({ control }) => control.id))
    setFailures(Object.fromEntries(failed.map(({ control, message }) => [control.id, hostText(message)])))
    after({ failed, undo: before.filter(({ control }) => kept.has(control.id)) })
  }
  const apply = () => {
    if (proposals.length === 0 || readOnly || phase !== 'plan') return
    setPhase('saving')
    void commit(proposals, ({ failed, undo }) => {
      if (failed.length > 0) {
        // Saved rows leave; what was refused stays with its reason.
        const refused = new Set(failed.map(({ control }) => control.id))
        setRows(list => list.filter(row => refused.has(row.id) || !('proposed' in row)))
        setPhase('plan')
        return
      }
      setText('')
      setDone({ count: undo.length, undo })
      setPhase('done')
    })
  }
  const undo = () => {
    const changes = done?.undo ?? []
    setPhase('saving')
    void commit(changes, ({ failed }) => {
      if (failed.length > 0) {
        // What could not go back opens again, with its old value ready for another try.
        setRows(failed.map(({ control, value }) => ({ id: control.id, proposed: value })))
        setPhase('plan')
        return
      }
      setDone({ count: changes.length, undone: true, undo: [] })
      setPhase('done')
    })
  }
  const setValue = (row, control, value) => {
    if (readOnly || value === control.value && !('proposed' in row)) return
    if ('proposed' in row) { setRows(list => list.map(item => (item.id === row.id ? { ...item, proposed: value } : item))); return }
    void commit([{ control, value }], () => {})
  }

  const stop = () => {
    if (phase === 'thinking') { asked.current.abort?.abort(); show('idle'); return }
    if (phase === 'plan') { show('idle'); toInput(true); return }
    if (phase === 'done') { setDone(null); show('idle'); return }
    if (phase !== 'saving') onClose()
  }
  const submit = () => {
    if (phase === 'plan' && text.trim() === asked.current.text) {
      if (Date.now() - asked.current.at >= AGREE_AFTER) apply()
      return
    }
    void ask()
  }
  // Typing over a finished round starts the next one with the key just pressed.
  const onKeyDownCapture = (event) => {
    if (phase !== 'done' || event.metaKey || event.ctrlKey || event.altKey || (event.key.length !== 1 && event.key !== 'Process') || event.key === ' ') return
    flushSync(() => { setDone(null); show('idle') })
    toInput()
  }

  const open = rows.length > 0 || note !== ''
  const drop = phase === 'thinking' || phase === 'done' || (phase === 'saving' && !open)
  const full = Math.min(620, screen.width - 24)
  const dropRef = useRef(null)
  const [dropWidth, setDropWidth] = useState(220)
  useEffect(() => {
    const node = dropRef.current
    if (!drop || !node) return undefined
    // The drop hugs its own words, and they can grow with it: "bigger text" does exactly that.
    const fit = () => setDropWidth(Math.ceil(node.offsetWidth))
    fit()
    if (typeof ResizeObserver !== 'function') return undefined
    const observer = new ResizeObserver(fit)
    observer.observe(node)
    return () => observer.disconnect()
  }, [drop, phase])
  const top = Math.round(Math.max(56, screen.height * 0.22))
  const shape = growTo
    ? { width: growTo.width, height: growTo.height, radius: growTo.radius, y: growTo.top }
    : drop ? { width: dropWidth, height: 48, radius: 24, y: top + 6 }
      : { width: full, radius: open || needsModel ? 26 : INPUT_HEIGHT / 2, y: top }

  const placeRow = id => h(PlaceRow, { hit: catalog.places.get(id), roster, open: onOpen })
  const rowNode = (row, index) => {
    const control = catalog.controls.get(row.id)
    return h('div', { key: row.id, className: 'bt-intent-item', style: { '--i': index } },
      control
        ? h(ControlRow, { row, control, catalog, roster, actions, failure: failures[row.id], disabled: readOnly || phase === 'saving', order: row.id, set: value => setValue(row, control, value) })
        : placeRow(row.id))
  }
  const ready = text.trim() !== ''

  return h(Dialog, {
    variant: 'console',
    scrim: 'none',
    frame: 'none',
    leaving,
    label: t('Settings'),
    onClose: stop,
    onBackdrop: onClose,
    autoFocus: false,
    className: 'bt-intent',
    onKeyDownCapture,
    dataAttrs: { 'data-shortcut-modal': 'settings', 'data-phase': phase, 'data-growing': growTo ? '' : undefined },
  },
  h('style', { 'data-ds-bot': 'settings-intent' }, LIQUID_CSS + SETTINGS_INTENT_CSS),
  h('span', { className: 'bt-intent-aura', 'aria-hidden': true, style: { top: shape.y, width: Math.min(shape.width, full), height: drop ? 48 : INPUT_HEIGHT } }),
  h(LiquidSurface, { ...shape, className: 'bt-intent-pane', onSettle: () => { if (growTo) onGrown?.() } },
    growTo ? null : drop
      ? h('div', { key: `drop:${phase}`, ref: dropRef, className: 'bt-intent-drop', role: 'status', style: { maxWidth: full } },
          phase === 'done'
            ? h(Fragment, null,
                h('span', { className: 'bt-intent-ok', 'aria-hidden': true }, h(CheckIcon)),
                h('span', null, done?.undone ? t('Changed back') : done?.count === 1 ? t('1 setting changed') : t('{count} settings changed', { count: done?.count ?? 0 })),
                done?.undo?.length > 0 ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: undo }, t('Undo')) : null)
            : h('span', { className: 'bt-shimmer' }, text.trim() || t('Saving…')))
      : h('div', { key: 'sheet', className: 'bt-intent-sheet' },
          h('form', { className: 'bt-intent-ask', onSubmit: (event) => { event.preventDefault(); submit() } },
            h('input', {
              ref: input, className: 'bt-intent-input', value: text, autoComplete: 'off', spellCheck: false, enterKeyHint: 'go', readOnly: phase === 'saving',
              placeholder: t('What would you like to change?'), 'aria-label': t('What would you like to change?'),
              onChange: (event) => { setText(event.target.value); if (phase === 'plan') show('idle') },
              onKeyDown: (event) => { if (event.key === 'Enter' && (isImeComposing(event) || event.repeat)) event.preventDefault() },
            }),
            phase === 'plan' || phase === 'saving'
              ? h('button', { key: 'drop', type: 'button', className: 'bt-round bt-intent-go', disabled: phase === 'saving', 'aria-label': t('Cancel'), title: t('Cancel'), onClick: stop }, h(CloseIcon))
              : ready
              ? h('button', { key: 'go', type: 'submit', className: 'bt-round bt-intent-go', 'data-kind': 'send', 'aria-label': t('Send') }, h(ArrowUpIcon))
              : h('button', { key: 'all', type: 'button', className: 'bt-round bt-intent-go', 'aria-label': t('All settings'), title: t('All settings'), onClick: () => onOpen(null) }, h(SlidersIcon))),
          open || needsModel ? h('div', { className: 'bt-intent-body', style: { maxHeight: Math.max(160, screen.height - top - INPUT_HEIGHT - 120) } },
            note ? h('p', { className: 'bt-intent-note', role: 'status' }, note) : null,
            rows.map(rowNode),
            needsModel && !rows.some(row => row.id === 'add-provider') && catalog.places.has('add-provider') ? h('div', { className: 'bt-intent-item' }, placeRow('add-provider')) : null) : null,
          proposals.length > 0 ? h('div', { className: 'bt-intent-foot' },
            h('button', { type: 'button', className: 'bt-send bt-intent-apply', disabled: phase === 'saving' || readOnly, onClick: apply },
              proposals.length === 1 ? t('Apply') : t('Apply {count}', { count: proposals.length }))) : null)))
}

export const SETTINGS_INTENT_CSS = `
.bt-ui-dialog-mask[data-variant=console]:has(>.bt-intent){background:color-mix(in srgb,var(--bt-main) 34%,transparent);animation:none}
.bt-ui-dialog-mask[data-variant=console]>.bt-intent{position:absolute;inset:0;width:auto;height:auto;pointer-events:none}
.bt-intent-aura{position:absolute;left:50%;translate:-50% 0;border-radius:999px;background:linear-gradient(100deg,transparent 4%,color-mix(in srgb,var(--bt-accent) 42%,transparent) 30%,color-mix(in srgb,var(--bt-accent) 16%,transparent) 58%,color-mix(in srgb,var(--bt-accent) 34%,transparent) 80%,transparent 98%);filter:blur(16px);opacity:.7;transition:opacity .22s ease-out;animation:bt-fade .22s ease-out}
.bt-intent:is([data-phase=thinking],[data-phase=done]) .bt-intent-aura{opacity:1}
.bt-intent[data-growing] .bt-intent-aura,.bt-ui-dialog-mask[data-leaving] .bt-intent-aura{opacity:0}
body:is([data-bt-effects=reduced],[data-bt-effects=off],[data-bt-os=windows]) .bt-intent-aura{display:none}
.bt-intent-pane{pointer-events:auto;animation:bt-intent-in ${SPRING_POP.duration}ms ${SPRING_POP.easing} backwards}
.bt-ui-dialog-mask[data-leaving] .bt-intent-pane{scale:.94;transition:scale .16s ease}
@keyframes bt-intent-in{from{scale:.72 .5}}
.bt-intent-sheet{display:flex;flex-direction:column}
.bt-intent-ask{display:flex;align-items:center;gap:8px;height:${INPUT_HEIGHT}px;padding:0 12px 0 24px;box-sizing:border-box}
.bt-intent-input{flex:1;min-width:0;height:100%;padding:0;border:0;outline:none;background:none;color:var(--bt-ink);font:inherit;font-family:var(--bt-font);font-size:17px;line-height:24px}
.bt-intent-input::placeholder{color:var(--bt-ink-2)}
.bt-intent .bt-intent-go{border:0;background:transparent;color:var(--bt-ink-2);animation:bt-intent-pop ${SPRING_POP.duration}ms ${SPRING_POP.easing}}
.bt-intent .bt-intent-go:hover{background:var(--bt-hover);color:var(--bt-ink)}
.bt-intent .bt-intent-go[data-kind=send]{background:var(--bt-accent);color:var(--bt-accent-ink)}
.bt-intent .bt-intent-go:active{scale:.92}
@keyframes bt-intent-pop{from{scale:.4}}
.bt-intent-body{overflow-y:auto;scrollbar-width:thin;overscroll-behavior:contain;padding:0 8px 8px}
.bt-intent-item{animation:bt-intent-row ${SPRING_TAP.duration}ms ${SPRING_TAP.easing} backwards,bt-veil-in .22s ease-out backwards;animation-delay:calc(70ms + min(var(--i,0),8)*34ms)}
.bt-intent-item+.bt-intent-item{border-top:.5px solid var(--bt-line)}
@keyframes bt-intent-row{from{translate:0 -8px}}
.bt-intent-row.bt-set-row{border-radius:12px}
.bt-intent-new .bt-set-copy>span:first-child{font-weight:600}
.bt-intent-bot{display:inline-flex;align-items:center;gap:8px;min-width:0}
.bt-intent-text{width:240px;max-width:100%}
.bt-intent-note{margin:0;padding:4px 16px 10px;font-size:13px;line-height:18px;color:var(--bt-ink-2);text-wrap:pretty}
.bt-intent-foot{display:flex;justify-content:flex-end;align-items:center;gap:8px;padding:4px 16px 16px;animation:bt-veil-in .22s ease-out .16s backwards}
.bt-intent-apply{height:28px;font-size:12px;font-weight:500}
.bt-intent-drop{display:flex;align-items:center;gap:10px;position:absolute;left:50%;translate:-50% 0;width:max-content;height:48px;padding:0 20px;box-sizing:border-box;font-size:14px;line-height:20px;white-space:nowrap;animation:bt-veil-in .2s ease-out .06s backwards}
.bt-intent-drop>.bt-shimmer{overflow:hidden;text-overflow:ellipsis}
.bt-intent-drop>.bt-soft{margin-right:-8px}
.bt-intent-ok{display:inline-flex;color:var(--bt-green);animation:bt-intent-pop ${SPRING_POP.duration}ms ${SPRING_POP.easing} .12s backwards}
.bt-settings[data-arrived]{animation:bt-veil-in .22s ease-out}
@media (prefers-reduced-motion:reduce){.bt-intent :is(.bt-intent-pane,.bt-intent-item,.bt-intent-go,.bt-intent-ok){animation:none}}
body:is([data-bt-effects=reduced],[data-bt-effects=off]) .bt-intent :is(.bt-intent-pane,.bt-intent-item,.bt-intent-go,.bt-intent-ok){animation:none}
`
