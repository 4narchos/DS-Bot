// The Settings input, driven like a user does: type, Enter, look, Enter, undo.
import assert from 'node:assert/strict'
import { after, afterEach, test } from 'node:test'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { build } from 'esbuild'
import React, { act } from 'react'
import ReactDOM from 'react-dom'

const pluginDir = dirname(dirname(fileURLToPath(import.meta.url)))
const req = createRequire(import.meta.url)
const harnessReq = createRequire(join(process.env.DSH_HARNESS ?? join(pluginDir, 'dev', 'harness'), 'package.json'))
const { JSDOM } = harnessReq('jsdom')

const { outputFiles } = await build({
  stdin: {
    contents: `
      export { SettingsDialog, isFrontPage } from './src/client/settings-home.js'
      export { intentCatalog, intentSpecs, mergeParts, previewRows, saveChanges } from './src/client/settings-intent-model.js'
      export { TOUR_SEEN_KEY } from './src/client/settings-tour.js'
      export { drawRimMap } from './src/client/ui/liquid.js'
    `,
    resolveDir: pluginDir,
  },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/', pretendToBeVisual: true })
const { window } = dom
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { platform: 'MacIntel', userAgent: 'Mozilla/5.0 (Macintosh)' } })
Object.assign(globalThis, {
  window, document: window.document, localStorage: window.localStorage, getComputedStyle: window.getComputedStyle,
  ...Object.fromEntries(['HTMLElement', 'Element', 'Node', 'MutationObserver', 'KeyboardEvent', 'Event'].map(name => [name, window[name]])),
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  requestAnimationFrame: run => setTimeout(() => run(performance.now()), 4), cancelAnimationFrame: clearTimeout,
  IS_REACT_ACT_ENVIRONMENT: true,
})
window.matchMedia = query => ({ matches: query.includes('reduced-motion'), addEventListener() {}, removeEventListener() {} })
globalThis.matchMedia = window.matchMedia
window.HTMLElement.prototype.scrollIntoView = () => {}
after(() => window.close())

const loaded = { exports: {} }
new Function('module', 'exports', 'require', outputFiles[0].text)(loaded, loaded.exports, id => (
  id === 'react' ? React : id === 'react-dom' ? ReactDOM : id === '@deepseek-ai/dsh-client-ui-primitives' ? { IconSettingsOutlineMedium: () => null } : req(id)))
const { SettingsDialog, TOUR_SEEN_KEY, drawRimMap, intentCatalog, intentSpecs, isFrontPage, mergeParts, previewRows, saveChanges } = loaded.exports
window.localStorage.setItem(TOUR_SEEN_KEY, '1')
const { createRoot } = await import('react-dom/client')

const chief = { id: 'chief', name: 'Chief', role: 'Lead', model: 'deepseek/chat' }
const makeRoster = (patch = {}) => ({
  bots: [chief], rooms: [], byId: { chief }, roomsById: {}, mainBotId: 'chief', mainBotIds: ['chief'], defaultModel: 'deepseek/chat',
  models: [{ ref: 'deepseek/chat', name: 'Chat', providerName: 'DeepSeek' }, { ref: 'deepseek/pro', name: 'Pro', providerName: 'DeepSeek' }],
  prefs: { appearance: { mode: 'light', fontSize: 14 } }, ...patch,
})

// A failed case must not leave its window behind for the next one.
const cleanups = []
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup() })

/** Settings over a team that keeps what is saved, as the host would send it back. */
async function open({ plan = () => ({ items: [], note: '' }), roster = makeRoster(), refuse = () => undefined, page = 'overview' } = {}) {
  const asked = []
  const saved = []
  let closed = 0
  const host = window.document.createElement('div')
  window.document.body.append(host)
  const root = createRoot(host)
  let state = roster
  const actions = {
    openSettings() {}, closeSettings: () => { closed += 1 }, setSurface() {},
    planSettings: async (request, signal) => { asked.push(request); return plan(request, signal) },
    setPrefs: async (patch) => {
      const reason = refuse(patch)
      if (reason) throw new Error(reason)
      saved.push(patch)
      state = { ...state, prefs: mergeParts([state.prefs, patch]) }
      await act(async () => draw())
    },
  }
  const draw = () => root.render(React.createElement(SettingsDialog, { page, id: null, roster: state, actions }))
  await act(async () => draw())
  const $ = selector => window.document.querySelector(selector)
  const wait = ms => act(async () => { await new Promise(done => setTimeout(done, ms)) })
  const done = async () => { await act(async () => root.unmount()); host.remove() }
  cleanups.push(done)
  return {
    $, wait, asked, saved, closed: () => closed, close: done, prefs: () => state.prefs,
    phase: () => $('.bt-intent')?.dataset.phase,
    text: selector => [...window.document.querySelectorAll(selector)].map(node => node.textContent),
    type: value => act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call($('.bt-intent-input'), value)
      $('.bt-intent-input').dispatchEvent(new window.Event('input', { bubbles: true }))
    }),
    enter: () => act(async () => { $('.bt-intent-ask').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })) }),
    escape: () => act(async () => { window.document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) }),
    click: selector => act(async () => { $(selector).dispatchEvent(new window.MouseEvent('click', { bubbles: true })) }),
  }
}
const DARK_16 = () => ({ items: [{ id: 'color-mode', value: 'dark' }, { id: 'font-size', value: 16 }], note: '' })

test('one sentence becomes rows, one Enter saves them together, and Undo takes them back', async () => {
  const ui = await open({ plan: DARK_16 })
  assert.equal(ui.phase(), 'idle')
  assert.equal(ui.$('.bt-settings'), null, 'the pages are not laid out behind the input')
  await ui.type('dark, bigger text')
  await ui.enter()
  assert.equal(ui.phase(), 'plan')
  assert.equal(ui.text('.bt-intent-item').length, 2)
  assert.deepEqual(ui.saved, [], 'nothing is saved before the user agrees')
  await ui.enter()
  assert.deepEqual(ui.saved, [], 'the Enter that asked cannot agree as well')
  await ui.wait(400)
  await ui.enter()
  assert.deepEqual(ui.saved, [{ appearance: { mode: 'dark', fontSize: 16 } }])
  assert.equal(ui.phase(), 'done')
  await ui.click('.bt-intent-drop button')
  assert.deepEqual(ui.prefs().appearance, { mode: 'light', fontSize: 14 })
  assert.equal(ui.$('.bt-intent-drop button'), null)
})

test('the answer to a request is not replaced by the search that ran while typing', async () => {
  let answer
  const ui = await open({ plan: () => new Promise((done) => { answer = done }) })
  await ui.type('font size please')
  await ui.enter()
  assert.equal(ui.phase(), 'thinking')
  await ui.wait(250)
  assert.equal(ui.phase(), 'thinking')
  await act(async () => answer(DARK_16()))
  assert.equal(ui.phase(), 'plan')
})

test('typing finds controls without a model, and a control moved by hand saves at once', async () => {
  const ui = await open()
  await ui.type('show thinking')
  await ui.wait(220)
  assert.equal(ui.phase(), 'preview')
  await ui.click('.bt-intent-item [role=switch]')
  assert.deepEqual(ui.saved, [{ thinking: true }])
  assert.deepEqual(ui.asked, [])
})

test('a refused save stays with its reason; a refused undo is never called undone', async () => {
  let reason = 'Disk is full'
  const ui = await open({ plan: DARK_16, refuse: () => reason })
  await ui.type('dark')
  await ui.enter()
  await ui.wait(400)
  await ui.enter()
  assert.equal(ui.phase(), 'plan')
  assert.deepEqual(ui.text('.bt-intent-item [role=alert]'), ['Disk is full', 'Disk is full'])
  reason = undefined
  await ui.enter()
  assert.equal(ui.phase(), 'done')
  reason = 'Disk is full'
  await ui.click('.bt-intent-drop button')
  assert.equal(ui.phase(), 'plan')
  assert.equal(ui.text('.bt-intent-item [role=alert]').length, 2)
  assert.equal(ui.prefs().appearance.mode, 'dark')
})

test('a key never reaches the model', async () => {
  const ui = await open({ roster: makeRoster({ secretsAvailable: true }) })
  await ui.type(`use sk-${'a1'.repeat(16)} from now on`)
  await ui.enter()
  assert.deepEqual(ui.asked, [])
  assert.equal(ui.phase(), 'plan')
  assert.match(ui.text('.bt-intent-note')[0], /looks like a key/)
})

test('without a model the input still finds settings by name', async () => {
  const ui = await open({ roster: makeRoster({ models: [] }) })
  await ui.type('font size please')
  await ui.enter()
  assert.deepEqual(ui.asked, [])
  assert.equal(ui.phase(), 'plan')
  assert.ok(ui.text('.bt-intent-item').length > 0)
})

test('a failed request falls back to what the words name, with the reason', async () => {
  const ui = await open({ plan: () => { throw new Error('Out of quota') } })
  await ui.type('font size please')
  await ui.enter()
  assert.deepEqual(ui.text('.bt-intent-note'), ['Out of quota'])
  assert.ok(ui.text('.bt-intent-item').length > 0)
})

test('Escape goes back one step at a time and stops a request under way', async () => {
  let signal
  const ui = await open({ plan: (_, given) => { signal = given; return new Promise(() => {}) } })
  await ui.type('dark')
  await ui.enter()
  await ui.escape()
  assert.equal(signal.aborted, true)
  assert.equal(ui.phase(), 'idle')
  assert.equal(ui.$('.bt-intent-input').value, 'dark', 'the words stay for another try')
  assert.equal(ui.closed(), 0)
  await ui.escape()
  assert.equal(ui.closed(), 1)
})

test('one place to go opens its page; every page is one click away', async () => {
  const plan = ({ settings }) => ({ items: [{ id: settings.find(spec => spec.kind === 'open' && /secrets|usage|models/i.test(spec.name)).id }], note: '' })
  const ui = await open({ plan })
  await ui.type('where are my models')
  await ui.enter()
  assert.ok(ui.$('.bt-settings'))
  await ui.close()
  const all = await open()
  await all.click('.bt-intent-go')
  assert.ok(all.$('.bt-settings'))
  await all.close()
  const direct = await open({ page: 'models' })
  assert.equal(direct.$('.bt-intent').dataset.entry, 'pages', 'a direct route opens on its page')
  assert.ok(direct.$('.bt-settings') && direct.$('.bt-intent-input'), 'under the same input')
  assert.deepEqual([['overview', null], [undefined, undefined], ['guide', null], ['models', null], ['overview', 'x']].map(args => isFrontPage(...args)), [true, true, true, false, false])
})

test('typing over a page covers it with what was found, and Escape gives the page back before it closes', async () => {
  const ui = await open({ page: 'appearance' })
  await ui.type('show thinking')
  await ui.wait(220)
  assert.ok(ui.$('.bt-intent-cover .bt-intent-item'))
  assert.ok(ui.$('.bt-settings-main'), 'the page stays underneath')
  await ui.escape()
  assert.equal(ui.$('.bt-intent-cover'), null)
  assert.equal(ui.$('.bt-intent-input').value, '')
  assert.equal(ui.closed(), 0)
  await ui.escape()
  assert.equal(ui.closed(), 1)
})

test('themes are picked by how they look, right in the list', async () => {
  const ui = await open()
  await ui.type('theme')
  await ui.wait(220)
  assert.ok(ui.text('.bt-intent-item .bt-look-theme').length > 1)
  await ui.click('.bt-intent-item .bt-look-theme:not([data-on])')
  assert.equal(typeof ui.saved[0]?.theme, 'string')
})

test('a read-only window shows the plan but saves nothing', async () => {
  const ui = await open({ plan: DARK_16, roster: makeRoster({ readOnly: true }) })
  await ui.type('dark')
  await ui.enter()
  await ui.wait(400)
  await ui.enter()
  assert.deepEqual(ui.saved, [])
  assert.equal(ui.$('.bt-intent-apply').disabled, true)
})

test('the model reads every setting once, with its value, but never a password in one', () => {
  const proxy = { value: { mode: 'custom', url: 'http://me:hunter2secret@proxy.test:8080', bypass: '' }, save() {} }
  const context = { roster: makeRoster(), actions: {}, extra: [], hasSurface: true, pageAvailable: () => true, device: { proxy } }
  const specs = intentSpecs(intentCatalog(context))
  assert.equal(new Set(specs.map(spec => spec.id)).size, specs.length)
  assert.equal(specs.find(spec => spec.id === 'font-size').value, 14)
  assert.equal('value' in specs.find(spec => spec.id === 'network-proxy-address'), false)
  assert.doesNotMatch(JSON.stringify(specs), /hunter2/)
  assert.ok(specs.some(spec => spec.kind === 'open'))
})

test('every clause of a long sentence gets its own row', () => {
  const context = { roster: makeRoster(), actions: {}, extra: [], hasSurface: true, pageAvailable: () => true }
  const ids = previewRows('font size, show thinking', context, intentCatalog(context)).map(row => row.id)
  assert.deepEqual(ids, ['font-size', 'show-thinking'])
})

test('one refused batch leaves the others saved', async () => {
  const control = (id, key, save) => ({ id, part: value => ({ [id]: value }), batch: { key, save } })
  const seen = []
  const good = async (parts) => { seen.push(parts) }
  const { saved, failed } = await saveChanges([
    { control: control('a', 'prefs', good), value: 1 }, { control: control('c', 'bot', async () => { throw new Error('no') }), value: 3 }, { control: control('b', 'prefs', good), value: 2 },
  ])
  assert.deepEqual(seen, [[{ a: 1 }, { b: 2 }]])
  assert.deepEqual([saved.map(({ control: { id } }) => id), failed.map(({ control: { id }, message }) => [id, message])], [['a', 'b'], [['c', 'no']]])
})

test('the rim map bends only the edge, toward the middle', () => {
  const { width, height, data } = drawRimMap(200, 80, 30)
  const at = (x, y) => Array.from(data.subarray((y * width + x) * 4, (y * width + x) * 4 + 2))
  assert.deepEqual([width, height], [100, 40])
  assert.deepEqual(at(50, 20), [128, 128])
  assert.ok(at(0, 20)[0] > 128 && at(99, 20)[0] < 128)
  assert.ok(at(50, 0)[1] > 128 && at(50, 39)[1] < 128)
})
