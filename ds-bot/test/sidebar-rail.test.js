import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))

// The sidebar's components run as plain functions over a minimal React stand-in,
// as in sidebar-switch.test.js.
const { outputFiles } = await build({
  stdin: { contents: "export { TeamSidebar, useOpenForRename } from './src/client/sidebar.js'", resolveDir: PLUGIN },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
let hookRun = null
const react = {
  createContext: (initial) => { const ctx = { value: initial }; ctx.Provider = ({ value, children }) => { ctx.value = value; return children }; return ctx },
  useContext: ctx => ctx.value,
  useCallback: fn => fn,
  useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
  createElement: (type, props, ...children) => ({ type, props: { ...props, children } }), Fragment: Symbol('Fragment'),
  useEffect: (effect, deps) => { hookRun?.effects.push({ effect, deps }) }, useLayoutEffect() {}, useState: initial => [initial, () => {}],
  useMemo: make => make(), useRef: current => (hookRun ? hookRun.ref(current) : { current }), useId: () => 'id',
}
const module = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module, exports: module.exports, window: { innerWidth: 1280 },
  document: { body: {}, documentElement: { hasAttribute: () => false }, querySelector: () => null },
  require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: child => child } : {}),
})
const { TeamSidebar, useOpenForRename } = module.exports

const expand = (node) => {
  if (Array.isArray(node)) return node.map(expand)
  if (!node || typeof node !== 'object') return node
  if (typeof node.type === 'function') return expand(node.type(node.props ?? {}))
  return { ...node, props: { ...node.props, children: expand(node.props?.children) } }
}
const walk = (node, match, out = []) => {
  if (Array.isArray(node)) { node.forEach(child => walk(child, match, out)); return out }
  if (!node || typeof node !== 'object') return out
  if (match(node)) out.push(node)
  walk(node.props?.children, match, out)
  return out
}
const named = name => node => String(node.props?.className ?? '').split(' ').includes(name)

function renderRail({ bots, sections, saveSection }) {
  const roster = {
    ready: true, bots, rooms: [], agents: [], sections,
    byId: Object.fromEntries(bots.map(bot => [bot.id, bot])), roomsById: {}, agentsById: {},
    exchangeTurns: {}, questions: {}, views: {}, learning: {},
    secretRequests: {}, connectorRequests: {}, mailRequests: {},
  }
  const actions = Object.fromEntries(['openSession', 'openMenu', 'openPalette', 'openNewChat', 'toggleSidebar', 'clearUnread', 'reportError'].map(name => [name, () => {}]))
  const empty = new Map()
  return expand(TeamSidebar({
    actions: { ...actions, saveSection },
    useSidebarPref: () => 'rail',
    useRoster: pick => pick(roster),
    useUi: pick => pick({ unread: {} }),
    useRegistry: pick => pick({}),
    useSessions: pick => pick({ ids: [], byId: {} }),
    useBotCompletions: pick => pick({}),
    useUpdate: () => ({}),
    useSessionStatus: pick => pick(empty),
    useSessionRetainInfo: (id, pick) => pick({}),
    useActivity: pick => pick({}),
    useWork: pick => pick({ waiting: {}, rooms: {}, approvals: [] }),
    useComputer: pick => pick({ asks: {}, holds: {} }),
    useBrowserHolds: pick => pick({}),
  }))
}

test('the rail draws each section as its own tray, around its members or their folder', () => {
  const saved = []
  const tree = renderRail({
    bots: [{ id: 'a', name: 'A', sectionId: 'open', createdAt: 1 }, { id: 'b', name: 'B', sectionId: 'shut', createdAt: 2 }],
    sections: [{ id: 'open', name: 'Writing', color: 'blue' }, { id: 'shut', name: 'Ops', collapsed: true }],
    saveSection: section => { saved.push({ ...section }) },
  })
  const [open, shut] = walk(tree, named('bt-rail-sec'))

  assert.equal(open.props['data-sec-id'], 'open')
  assert.equal(open.props['data-color'], 'blue')
  assert.equal(walk(open, node => node.props?.['data-bot-id'] === 'a').length, 1)
  const [fold] = walk(open, named('bt-rail-sec-fold'))
  assert.equal(fold.props['aria-label'], 'Writing')
  assert.equal(fold.props['aria-expanded'], true)
  fold.props.onClick()
  assert.deepEqual(saved, [{ id: 'open', collapsed: true }])

  // A pointer click lets go of the button the folder tile will reuse; the keyboard keeps it.
  let blurred = 0
  const button = { blur: () => { blurred += 1 } }
  fold.props.onClick({ detail: 1, currentTarget: button })
  fold.props.onClick({ detail: 0, currentTarget: button })
  assert.equal(blurred, 1)

  assert.equal(shut.props['data-color'], undefined)
  const [folder] = walk(shut, named('bt-rail-folder'))
  assert.equal(folder.props['aria-expanded'], false)
  assert.equal(walk(shut, node => node.props?.['data-bot-id'] !== undefined).length, 0)
})

test('the rail marks no pin on a row', () => {
  const tree = renderRail({
    bots: [{ id: 'a', name: 'A', pinned: true, createdAt: 1 }, { id: 'b', name: 'B', sectionId: 'open', pinned: true, createdAt: 2 }],
    sections: [{ id: 'open', name: 'Writing' }],
    saveSection: () => {},
  })
  assert.equal(walk(tree, node => node.props?.['data-bot-id'] !== undefined).length, 2)
  assert.equal(walk(tree, named('bt-pin')).length, 0)
})

// A small stand-in for React's bookkeeping, for one hook: refs live across renders,
// and an effect runs on the first render and whenever its dependency list changed.
function hookHarness(hook) {
  const seen = []
  const refs = []
  return (...args) => {
    const effects = []
    let at = 0
    hookRun = { effects, ref: (initial) => { const i = at++; refs[i] ??= { current: initial }; return refs[i] } }
    hook(...args)
    hookRun = null
    effects.forEach(({ effect, deps }, i) => {
      const before = seen[i]
      seen[i] = deps
      if (!before || !deps || deps.some((dep, j) => !Object.is(dep, before[j]))) effect()
    })
  }
}

test('a rename that starts in the rail opens the full sidebar, and going back to the rail ends it', () => {
  const calls = []
  const actions = { setSidebarPref: pref => calls.push(`pref:${pref}`), endSectionRename: () => calls.push('end') }
  const render = hookHarness(useOpenForRename)
  render(null, false, actions)
  assert.deepEqual(calls, [])
  render('sec-1', false, actions)
  assert.deepEqual(calls, ['pref:open'])
  render('sec-1', true, actions)
  assert.deepEqual(calls, ['pref:open'])
  render('sec-1', false, actions)
  assert.deepEqual(calls, ['pref:open', 'end'])
  render(null, false, actions)
  render('sec-1', false, actions)
  assert.deepEqual(calls, ['pref:open', 'end', 'pref:open'])
})
