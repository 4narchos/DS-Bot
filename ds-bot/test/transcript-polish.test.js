import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const { outputFiles } = await build({
  stdin: {
    contents: [
      "import './src/client/locales/all.js'",
      "export { EventGroup, compactChatRows, compactGroupReplies, summarizeEventGroup, turnErrorSignature } from './src/client/transcript-grouping.js'",
      "export { ChangesCard, CHANGES_CSS } from './src/client/changes-card.js'",
      "export { FailureCell, TURN_ERROR_CSS } from './src/client/turn-error.js'",
      "export { CONVERSATION_CSS } from './src/client/styles.js'",
      "export { DSH_CONVERSATION_CSS } from './src/client/styles-dsh.js'",
      "export { installLocale } from './src/client/i18n.js'",
    ].join('\n'),
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
  },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})

const stateSlots = new Map()
let scope = ''
let cursor = 0
const hook = (make) => {
  if (!stateSlots.has(scope)) stateSlots.set(scope, [])
  const list = stateSlots.get(scope)
  const idx = cursor++
  if (list[idx] === undefined) list[idx] = make()
  return list[idx]
}
const react = {
  createElement: (type, props, ...children) => ({ type, props: { ...(props ?? {}), children: children.flat(Infinity) } }),
  Fragment: Symbol('Fragment'),
  useState(initial) {
    const cell = hook(() => ({ v: typeof initial === 'function' ? initial() : initial }))
    return [cell.v, (next) => { cell.v = typeof next === 'function' ? next(cell.v) : next }]
  },
  useRef: initial => hook(() => ({ current: initial })),
  useEffect() {},
  useLayoutEffect() {},
  useMemo: fn => fn(),
  useCallback: fn => fn,
  useSyncExternalStore: (_sub, get) => get(),
  useId: () => 'tp-id',
  createContext: (initial) => {
    const ctx = { value: initial }
    ctx.Provider = ({ value, children }) => { ctx.value = value; return children }
    return ctx
  },
  useContext: ctx => ctx.value,
}

const mod = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module: mod,
  exports: mod.exports,
  setTimeout,
  clearTimeout,
  URL,
  URLSearchParams,
  navigator: { clipboard: { writeText: async () => {} } },
  document: { hidden: false },
  require: name => (
    name === 'react' ? react
      : name === 'react-dom' ? { createPortal: n => n }
        : { MarkdownText: () => null }
  ),
})

const {
  EventGroup,
  compactChatRows,
  compactGroupReplies,
  summarizeEventGroup,
  turnErrorSignature,
  ChangesCard,
  CHANGES_CSS,
  FailureCell,
  TURN_ERROR_CSS,
  CONVERSATION_CSS,
  DSH_CONVERSATION_CSS,
  installLocale,
} = mod.exports

const expand = (node) => {
  if (Array.isArray(node)) return node.map(expand)
  if (!node || typeof node !== 'object') return node
  if (typeof node.type !== 'function') {
    return { ...node, props: { ...node.props, children: expand(node.props?.children) } }
  }
  const prev = [scope, cursor]
  scope = `${scope}/${node.type.name || 'fn'}:${node.props?.key ?? ''}`
  cursor = 0
  try {
    return { ...node, props: { ...node.props, children: [expand(node.type(node.props))] } }
  } finally {
    [scope, cursor] = prev
  }
}

const walk = (node, pred, out = []) => {
  if (Array.isArray(node)) { node.forEach(c => walk(c, pred, out)); return out }
  if (!node || typeof node !== 'object') return out
  if (pred(node)) out.push(node)
  walk(node.props?.children, pred, out)
  return out
}

const textOf = (node) => {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return textOf(node.props?.children)
}

const roster = {
  byId: {
    self: { id: 'self', name: 'Lead', color: 'blue', sessionId: 'self' },
    b1: { id: 'b1', name: 'Architect', color: 'purple', sessionId: 'b1' },
    b2: { id: 'b2', name: 'Coder', color: 'green', sessionId: 'b2' },
  },
  bots: [
    { id: 'self', name: 'Lead', color: 'blue', sessionId: 'self' },
    { id: 'b1', name: 'Architect', color: 'purple', sessionId: 'b1' },
    { id: 'b2', name: 'Coder', color: 'green', sessionId: 'b2' },
  ],
  rooms: [],
  roomsById: {},
  exchangeTurns: {},
}

test('EventGroup summarizes participating bots and latest preview, and toggles aria-expanded on click', () => {
  const summary = summarizeEventGroup([
    { kind: 'event', role: 'reply', botId: 'b1', time: 1000 },
    { kind: 'event', role: 'note', botId: 'b2', time: 1200 },
  ], { roster })
  assert.deepEqual([...summary.bots.map(b => b.id)], ['b1', 'b2'])
  assert.match(summary.preview, /Note from Coder/)

  stateSlots.clear()
  scope = ''
  cursor = 0
  const render = () => expand(react.createElement(
    EventGroup,
    { count: 3, bots: [roster.byId.b1, roster.byId.b2], preview: 'Delegated to Coder' },
    react.createElement('div', { className: 'bt-event', key: 'a' }, 'Reply from Architect'),
    react.createElement('div', { className: 'bt-event', key: 'b' }, 'Cancelled work for Coder'),
    react.createElement('div', { className: 'bt-event', key: 'c' }, 'Delegated to Coder'),
  ))

  const collapsed = render()
  const btn = walk(collapsed, n => n.type === 'button' && n.props?.className === 'bt-event-group-toggle')[0]
  assert.ok(btn)
  assert.equal(btn.props['aria-expanded'], false)
  assert.match(textOf(btn), /3 activity updates/)
  assert.match(textOf(btn), /Delegated to Coder/)
  assert.equal(walk(collapsed, n => n.props?.className === 'bt-event-group-list').length, 0)

  btn.props.onClick()
  const expanded = render()
  const btnOpen = walk(expanded, n => n.type === 'button' && n.props?.className === 'bt-event-group-toggle')[0]
  assert.equal(btnOpen.props['aria-expanded'], true)
  const list = walk(expanded, n => n.props?.className === 'bt-event-group-list')[0]
  assert.ok(list)
  assert.equal(walk(list, n => n.props?.className === 'bt-event').length, 3)
})

test('turnErrorSignature groups identical codes/statuses while separating distinct failures', () => {
  const errA = { code: 'LOCAL_AGENT_SIGNIN', message: 'sign in required' }
  const errB = { code: 'RATE_LIMIT', status: 429, message: 'slow down' }
  assert.equal(turnErrorSignature(errA), turnErrorSignature({ code: 'LOCAL_AGENT_SIGNIN', message: 'different raw' }))
  assert.notEqual(turnErrorSignature(errA), turnErrorSignature(errB))
})

test('FailureCell renders ×N count badge in both settled and active states with localized aria-label', () => {
  const renderCell = (later) => {
    stateSlots.clear()
    scope = ''
    cursor = 0
    return expand(react.createElement(FailureCell, {
      node: { data: { code: 'LOCAL_AGENT_SIGNIN', turn: 2, repeatCount: 3 } },
      sessionId: 'self',
      useRoster: sel => sel({
        byId: { self: { id: 'self', name: 'Lead', sessionId: 'self', model: 'codex/o3' } },
        rooms: [],
        models: [],
        defaultModel: null,
        exchangeTurns: {},
      }),
      useTurnClock: sel => sel({ self: later ? { 2: { first: 1 }, 3: { first: 2 } } : { 2: { first: 1 } } }),
      actions: { resume: async () => {}, showDetails: () => {} },
    }))
  }

  const active = renderCell(false)
  const activeBadge = walk(active, n => n.props?.className === 'bt-fail-count')[0]
  assert.ok(activeBadge, 'active FailureCell renders repeat count badge')
  assert.equal(textOf(activeBadge), '×3')
  assert.equal(activeBadge.props['aria-label'], 'Repeated 3 times')

  const settled = renderCell(true)
  const settledBadge = walk(settled, n => n.props?.className === 'bt-fail-count')[0]
  assert.ok(settledBadge, 'settled FailureCell renders repeat count badge')
  assert.equal(textOf(settledBadge), '×3')

  const dicts = new Map()
  const resetLocale = installLocale({
    register: (ns, locale, dict) => { dicts.set(`${ns}:${locale}`, dict); return () => dicts.delete(`${ns}:${locale}`) },
    bind: ns => (key, params) => {
      const text = dicts.get(`${ns}:zh`)?.[key] ?? key
      return params ? text.replace(/\{(\w+)\}/g, (_, k) => (k in params ? String(params[k]) : `{${k}}`)) : text
    },
  })
  try {
    const zhSettled = renderCell(true)
    const zhBadge = walk(zhSettled, n => typeof n.type === 'string' && n.props?.className === 'bt-fail-count')[0]
    assert.equal(textOf(zhBadge), '×3')
    assert.equal(zhBadge.props['aria-label'], '连续出现 3 次')
    assert.match(textOf(zhSettled), /本地代理需要先登录才能运行/)
  } finally {
    resetLocale()
  }
})

test('ChatRows and GroupReplies compact consecutive quiet events and merge duplicate group failures', () => {
  const chatItems = [
    { kind: 'event', role: 'reply', botId: 'b1', time: 1000 },
    { kind: 'event', role: 'note', botId: 'b2', time: 1200 },
    { kind: 'relay', time: 1500, reply: { kind: 'failed', botId: 'b1', code: 'LOCAL_AGENT_SIGNIN', text: 'sign in' } },
    { kind: 'relay', time: 1700, reply: { kind: 'failed', botId: 'b1', code: 'LOCAL_AGENT_SIGNIN', text: 'sign in' } },
  ]
  const compactedChat = compactChatRows(chatItems, { clock: true })
  assert.equal(compactedChat.length, 2)
  assert.equal(compactedChat[0].kind, 'event-group')
  assert.equal(compactedChat[0].items.length, 2)
  assert.equal(compactedChat[1].kind, 'relay')
  assert.equal(compactedChat[1].reply.repeatCount, 2)

  const stacked = [
    { index: 0, reply: { kind: 'working', botId: 'b1' } },
    { index: 1, reply: { kind: 'lookup', botId: 'b2', text: 'docs' } },
    { index: 2, reply: { kind: 'done', botId: 'b2', changes: { files: [{ path: 'a.js' }] } } },
    { index: 3, reply: { kind: 'failed', botId: 'b2', code: 'TIMEOUT' } },
    { index: 4, reply: { kind: 'failed', botId: 'b2', code: 'TIMEOUT' } },
  ]
  const compactedReplies = compactGroupReplies(stacked)
  assert.equal(compactedReplies.length, 3)
  assert.equal(compactedReplies[0].kind, 'event-group')
  assert.equal(compactedReplies[0].items.length, 2)
  assert.equal(compactedReplies[1].reply.kind, 'done')
  assert.equal(compactedReplies[2].reply.repeatCount, 2)
})

test('ChangesCard renders separated file chips with dir/base parts, DM flush-left alignment, and attaches to owning assistant reply', () => {
  stateSlots.clear()
  scope = ''
  cursor = 0
  const node = expand(react.createElement(ChangesCard, {
    changes: {
      sessionId: 'self',
      seq: 5,
      turn: 2,
      total: 3,
      added: 24,
      deleted: 6,
      files: [
        { path: 'ds-bot/src/client/changes-card.js', added: 10, deleted: 2 },
        { path: 'ds-bot/src/client/turn-error.js', added: 8, deleted: 2 },
        { path: 'app/ui/src/app.css', added: 6, deleted: 2 },
      ],
    },
    actions: { openChanges: () => {} },
  }))
  const chips = walk(node, n => n.type === 'button' && String(n.props?.className ?? '').includes('bt-changes-file-btn'))
  assert.equal(chips.length, 3)
  assert.equal(textOf(chips[0]), 'ds-bot/src/client/changes-card.js')
  assert.equal(walk(chips[0], n => typeof n.type === 'string' && String(n.props?.className ?? '').includes('bt-changes-dir')).length, 1)
  assert.equal(walk(chips[0], n => typeof n.type === 'string' && String(n.props?.className ?? '').includes('bt-changes-base')).length, 1)

  // Default DM margin is 0 (flush with bubble); 30px indent applies only inside non-flat GroupMessage.
  assert.match(CHANGES_CSS, /\.bt-changes-row\{[^}]*margin:4px 0 0\}/)
  assert.match(CHANGES_CSS, /body:not\(\[data-bt-layout=flat\]\) \.bt-group-msg>\.bt-changes-row\{margin:4px 0 0 30px\}/)
  assert.doesNotMatch(CHANGES_CSS, /margin:-1px -4px/)
})

test('top DynamicIsland fade mask, tightened wide-screen measure, softened New divider, and settled error framing stay intact', () => {
  const appCss = readFileSync(new URL('../../app/ui/src/app.css', import.meta.url), 'utf8')
  // Pain point 2: soft top fade mask + scroll-padding-top synced to DynamicIsland clearance
  assert.match(appCss, /\.dsb-main:not\(\[data-classic\]\) \.dsb-scroll:not\(\[data-empty-hero\]\)\{[^}]*mask-image:linear-gradient\(to bottom,transparent 0%/)
  assert.match(appCss, /body\[data-bt-goal\] \.dsb-main:not\(\[data-classic\]\) \.dsb-head::before\{height:calc\(112px/)
  assert.match(DSH_CONVERSATION_CSS, /mask-image:linear-gradient\(to bottom,transparent 0%/)

  // Pain point 4: settled turn errors have restrained left-aligned framing & count badge style
  assert.match(TURN_ERROR_CSS, /\.bt-fail\[data-settled\]\{[^}]*padding:8px 12px;border-radius:12px/)
  assert.match(TURN_ERROR_CSS, /\.bt-fail-count\{[^}]*border-radius:999px/)

  // Pain point 5: wide-screen reading column aligned with composer + softened tapered unread divider
  assert.match(appCss, /\.dsb-main\{[^}]*--bt-chat-w:min\(780px,100%\)/)
  assert.match(appCss, /\.dsb-column\{max-width:min\(780px,100%\)/)
  assert.match(appCss, /\.dsb-composer-wrap\{[^}]*max-width:min\(812px,100%\)/)
  assert.match(DSH_CONVERSATION_CSS, /--bt-chat-w:min\(780px,100%\)/)
  assert.match(DSH_CONVERSATION_CSS, /max-width:min\(812px,100%\)!important/)
  assert.match(CONVERSATION_CSS, /\.bt-new-sep>span\{[^}]*border-radius:999px/)
  assert.match(CONVERSATION_CSS, /\.bt-new-sep::before\{background:linear-gradient\(to right,transparent 0%/)
  assert.match(CONVERSATION_CSS, /\.bt-event-group-toggle\{[^}]*border-radius:999px/)
})
