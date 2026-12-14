// Desktop compatibility tests for DeepSeek Harness (DSH) 0.3.0-rc.2:
// - Vite `/client` subpath resolution for `dsh-client-ui-primitives` & `dsh-client-ui-slots`
// - `GlobalStandardProps` (`useTheme`, `useMediaQuery`, `useMobile`, `useDocumentPortal`, `useDocumentViewport`)
// - `uiSession.pendingInteractions`, dotted `uiSession.*`, and `uiResponsive` in third-party DSH plugin bridge
// - `session/not-found` feedback error code
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { resolveDshClientEntry, tryResolveDshClientSubpath } from '../vite.config.js'

const appDir = fileURLToPath(new URL('..', import.meta.url))
const appRequire = createRequire(import.meta.url)

const entryCode = `
  import * as React from 'react'
  export { React }
  export { renderToStaticMarkup } from 'react-dom/server'
  export { createSlotRegistry, SlotComponent, SlotOutlet } from './ui/src/slots.js'
  export { createDshSessionServices } from './ui/src/dsh-session-services.js'
  export { createDshClientLoader } from './ui/src/dsh-client-bridge.js'
  export { feedbackErrorMessage } from './ui/src/classic-feedback-state.js'
  export { createSource } from '../ds-bot/src/client/sources.js'
  export { InteractionTail } from '../ds-bot/src/client/plugin-tail.js'
  export { makeTailContext } from '../ds-bot/src/client/request-registry.js'
`

const { outputFiles } = await build({
  stdin: { contents: entryCode, resolveDir: appDir, loader: 'js' },
  bundle: true,
  format: 'cjs',
  platform: 'node',
  nodePaths: [`${appDir}/node_modules`],
  write: false,
  logLevel: 'silent',
  loader: { '.css': 'empty' },
  external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', 'react-dom/server', '@deepseek-ai/dsh-client-ui-primitives', 'qrcode-generator', '@dagrejs/dagre', 'jsonrepair', '@xyflow/react', 'mafs', 'maplibre-gl'],
  plugins: [{
    name: 'stub-dsh-primitives',
    setup(bundler) {
      bundler.onResolve({ filter: /dsh-primitives\.js$/ }, () => ({ path: 'dsh-primitives', namespace: 'stub' }))
      bundler.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
        contents: `
          import { createElement as h } from 'react'
          const Dummy = ({ children }) => h('div', null, children)
          export const MarkdownText = ({ text, children }) => h('div', null, text ?? children)
          export const Tooltip = Dummy
          export const Shimmer = Dummy
          export const Button = ({ children, ...p }) => h('button', p, children)
          export const Modal = Dummy
          export const ConnectionIndicator = () => null
          export const useDshLocale = () => 'en'
          export const IconDownloadOutlineRegular = () => null
          export const IconLoadingOutlineRegular = () => null
          export const IconCheckOutlineRegular = () => null
          export const IconCopyOutlineRegular = () => null
          export const IconCloseOutlineRegular = () => null
          export const IconChevronDownOutlineRegular = () => null
          export const IconChevronRightOutlineRegular = () => null
        `,
        loader: 'js',
      }))
    },
  }],
})

const mod = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module: mod,
  exports: mod.exports,
  require: (id) => {
    if (id === '@deepseek-ai/dsh-client-ui-primitives') return {}
    return appRequire(id)
  },
  console,
  process,
  URL,
  URLSearchParams,
  AbortController,
  AbortSignal,
  setTimeout,
  clearTimeout,
  queueMicrotask,
  Promise,
  Map,
  Set,
  WeakMap,
  Proxy,
  Reflect,
  Symbol,
  Object,
  Array,
  String,
  Number,
  Boolean,
  JSON,
  Date,
  Math,
  RegExp,
  Error,
  TypeError,
})

const {
  React,
  renderToStaticMarkup,
  createSlotRegistry,
  SlotComponent,
  SlotOutlet,
  createDshSessionServices,
  createDshClientLoader,
  feedbackErrorMessage,
  createSource,
  InteractionTail,
  makeTailContext,
} = mod.exports
const h = React.createElement

test('vite resolveDshClientEntry prefers /client subpath on DSH 0.3.0 and falls back to package root on 0.2.2', () => {
  const resolve030 = (spec) => {
    if (spec === '@deepseek-ai/dsh-client-ui-primitives/client') return 'file:///app/node_modules/@deepseek-ai/dsh-client-ui-primitives/lib/client.js'
    if (spec === '@deepseek-ai/dsh-client-ui-slots/client') return 'file:///app/node_modules/@deepseek-ai/dsh-client-ui-slots/lib/client.js'
    return `file:///app/node_modules/${spec}/lib/index.js`
  }
  assert.equal(
    resolveDshClientEntry('@deepseek-ai/dsh-client-ui-primitives', resolve030, fileURLToPath, '/'),
    '/app/node_modules/@deepseek-ai/dsh-client-ui-primitives/lib/client.js',
  )
  assert.equal(
    tryResolveDshClientSubpath('@deepseek-ai/dsh-client-ui-slots', resolve030, fileURLToPath, '/'),
    '/app/node_modules/@deepseek-ai/dsh-client-ui-slots/lib/client.js',
  )

  const resolve022 = (spec) => {
    if (spec.endsWith('/client')) throw new Error('ERR_PACKAGE_PATH_NOT_EXPORTED')
    return `file:///app/node_modules/${spec}/dist/index.js`
  }
  assert.equal(
    resolveDshClientEntry('@deepseek-ai/dsh-client-ui-primitives', resolve022, fileURLToPath, '/'),
    '/app/node_modules/@deepseek-ai/dsh-client-ui-primitives/dist/index.js',
  )
  assert.equal(
    tryResolveDshClientSubpath('@deepseek-ai/dsh-client-ui-slots', resolve022, fileURLToPath, '/'),
    null,
  )
})

test('SlotComponent and SlotOutlet supply DSH 0.3.0 GlobalStandardProps', () => {
  const registry = createSlotRegistry()
  let received = null
  function PluginView(props) {
    received = {
      scheme: props.useTheme?.(s => s.active.colorScheme),
      narrow: props.useMediaQuery?.('(max-width: 600px)'),
      mobile: props.useMobile?.(),
      viewport: props.useDocumentViewport?.(),
      hasPortal: typeof props.useDocumentPortal === 'function',
    }
    const Portal = props.useDocumentPortal()
    return h('div', null, h(Portal, null, h('span', null, 'portal-child')))
  }
  registry.register({ name: 'tool.call.toolview', key: 'demo', pluginId: 'pkg-demo' }, PluginView)
  const html = renderToStaticMarkup(h(SlotOutlet, {
    registry,
    name: 'tool.call.toolview',
    slotKey: 'demo',
    props: { value: 1 },
  }))
  assert.equal(received?.scheme, 'light')
  assert.equal(received?.narrow, false)
  assert.equal(received?.mobile, false)
  assert.equal(typeof received?.viewport?.width, 'number')
  assert.equal(typeof received?.viewport?.height, 'number')
  assert.equal(received?.hasPortal, true)
  assert.match(html, /data-document-portal/)
  assert.match(html, /data-plugin="pkg-demo"/)
  assert.match(html, /portal-child/)

  // Explicit entry.inject hooks override standard defaults cleanly.
  let overridden = null
  const CustomView = ({ useTheme }) => { overridden = useTheme(s => s.active.colorScheme); return null }
  const entry = {
    component: CustomView,
    inject: { useTheme: sel => sel({ active: { colorScheme: 'dark' } }) },
  }
  renderToStaticMarkup(h(SlotComponent, { entry, owner: {}, registry }))
  assert.equal(overridden, 'dark')

  // Settings sections without custom bindings and right-pane plugin tabs also route through SlotComponent.
  let settingsTheme = null
  const PlainSettingsSection = ({ useTheme }) => { settingsTheme = useTheme?.(s => s.active.colorScheme); return null }
  registry.register({ name: 'settings.section', id: 'plain-sec', pluginId: 'pkg-plain' }, PlainSettingsSection)
  renderToStaticMarkup(h(SlotComponent, { entry: registry.list('settings.section').find(e => e.id === 'plain-sec'), owner: {}, registry }))
  assert.equal(settingsTheme, 'light', 'plain settings section receives useTheme via SlotComponent')

  let paneMobile = null
  let paneTheme = null
  const PlainRightTab = ({ useMobile, useTheme }) => {
    paneMobile = useMobile?.()
    paneTheme = useTheme?.(s => s.active.colorScheme)
    return null
  }
  registry.register({
    name: 'sidebar.right.pane.tab',
    id: 'plain-tab',
    pluginId: 'pkg-plain',
    inject: { useTheme: sel => sel({ active: { colorScheme: 'dark' } }) },
  }, PlainRightTab)
  renderToStaticMarkup(h(SlotComponent, { entry: registry.list('sidebar.right.pane.tab').find(e => e.id === 'plain-tab'), owner: { visible: true }, registry }))
  assert.equal(paneMobile, false, 'right-pane plugin tab receives default useMobile via SlotComponent')
  assert.equal(paneTheme, 'dark', 'right-pane plugin tab keeps entry.inject hook overrides via SlotComponent')
})

test('dsh-session-services and dsh-client-bridge expose pendingInteractions, dotted uiSession.*, and uiResponsive', async () => {
  const shown = createSource('s1')
  const sessions = createSource({ ids: ['s1'], byId: { s1: { title: 'Test' } } })
  const approval = { kind: 'approval', id: 'a1', toolName: 'bash' }
  const status = createSource(new Map([['s1', { running: true, pendingInteraction: approval }]]))
  const roster = createSource({ ready: true, bots: [], rooms: [], agents: [], byId: {}, roomsById: {} })
  const sessionServices = createDshSessionServices({ shown, sessions, status, roster })

  assert.equal(sessionServices.uiSession.pendingInteractions.getSnapshot().get('s1'), approval)
  assert.equal(sessionServices.uiSession.sessionStatus.getSnapshot().get('s1')?.running, true)

  const targetGlobal = {}
  const loader = createDshClientLoader({
    targetGlobal,
    scriptLoader: async () => {
      targetGlobal.__ModuleLoader__.load({
        id: 'test-030-plugin',
        factory: () => ({
          apply(dshCtx) {
            seen = {
              hasResponsive: dshCtx.has('uiResponsive'),
              mobile: dshCtx.get('uiResponsive')?.isMobile(),
              hasDottedStatus: dshCtx.has('uiSession.sessionStatus'),
              hasDottedPending: dshCtx.has('uiSession.pendingInteractions'),
              dottedPending: dshCtx.get('uiSession.pendingInteractions')?.getSnapshot()?.get('s1'),
              dottedStatus: dshCtx.get('uiSession.sessionStatus')?.getSnapshot()?.get('s1'),
              propPending: dshCtx['uiSession.pendingInteractions']?.getSnapshot()?.get('s1'),
              propStatus: dshCtx['uiSession.sessionStatus']?.getSnapshot()?.get('s1'),
            }
          },
        }),
      })
    },
  })
  let seen = null
  const mount = await loader.loadDshClientPlugin(
    { packageName: 'test-030-plugin', url: '/plugins/test-030-plugin/client.js' },
    {
      runtime: {
        get: name => sessionServices[name],
      },
    },
  )
  const cleanups = []
  mount({
    id: 'test-030-plugin',
    slots: createSlotRegistry(),
    get: name => sessionServices[name],
    has: name => name in sessionServices,
    effect: fn => { const c = fn(); if (typeof c === 'function') cleanups.push(c); return () => {} },
  })
  assert.equal(seen?.hasResponsive, true)
  assert.equal(seen?.mobile, false)
  assert.equal(seen?.hasDottedStatus, true)
  assert.equal(seen?.hasDottedPending, true)
  assert.equal(seen?.dottedPending, approval)
  assert.equal(seen?.dottedStatus?.running, true)
  assert.equal(seen?.propPending, approval)
  assert.equal(seen?.propStatus?.running, true)
  for (const fn of cleanups) fn()
})

test('classic-feedback-state maps DSH 0.3.0 session/not-found identically to session-not-found', () => {
  assert.equal(
    feedbackErrorMessage({ code: 'session/not-found' }, 'fallback'),
    feedbackErrorMessage({ code: 'session-not-found' }, 'fallback'),
  )
})

test('PluginTail InteractionTail renders DSH 0.3.0 split usePendingInteractions even when useSessionStatus omits pendingInteraction', () => {
  const approval = { kind: 'approval', id: 'apv-030', toolName: 'bash', command: 'echo hi', answer: () => {} }
  const tailCtx = makeTailContext({
    sessionId: 's1',
    botId: 'b1',
    hooks: {
      useSessionStatus: sel => sel(new Map([['s1', { running: true }]])),
      usePendingInteractions: sel => sel(new Map([['s1', approval]])),
      useCards: sel => sel({}),
      useRoster: sel => sel({ byId: { b1: { name: 'Alpha' } } }),
    },
  })
  const html = renderToStaticMarkup(h(InteractionTail, { ctx: tailCtx }))
  assert.match(html, /data-approval-card/)
  assert.match(html, /echo hi/)
  assert.match(html, /Allow Alpha to run this command/)
})
