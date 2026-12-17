// Boundary coverage for consent enforcement (#4126): a transient unreadable link
// tree recovers without a profile disable, re-approval restores a native slot
// without toggling an already-enabled bundle, kill-list disables are wrapped in a
// host mutation, kill-list still wins over an unreadable tree, and repeated
// manager events never start a disable fight.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime, defineBotPlugin } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const TEMP_ROOT = process.env.DSBOT_LAB_TMP || tmpdir()
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(TEMP_ROOT, prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  return dir
}

function profileBundle(name, dir, version = '1.0.0') {
  return { name, version, source: `link:${dir}`, availability: 'profile', installed: true, enabled: true, removable: true }
}

function fakePluginManager(bundles, calls, { onDisable } = {}) {
  let scans = 0
  return {
    get scans() { return scans },
    async listBundles() {
      scans += 1
      return [...bundles.values()].map(bundle => ({ ...bundle }))
    },
    async setBundleEnabled(name, enabled) {
      calls.push({ name, enabled })
      const bundle = bundles.get(name)
      if (bundle) bundle.enabled = enabled
      onDisable?.(name, enabled)
      return { changed: true, application: 'applied', stage: enabled ? 'enable' : 'disable', target: name, enabled }
    },
  }
}

function startRuntime({ state, config = {}, services = {} } = {}) {
  const home = mkdtempSync(join(TEMP_ROOT, 'ds-bot-plugin-edge-home-'))
  if (state) writeFileSync(join(home, 'state.json'), JSON.stringify(state))
  const ctx = fakeContext({ services })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return register(options)
  }
  const rt = createRuntime(ctx, {
    home,
    pluginFetch: config.pluginFetch ?? (async () => { throw new Error('offline in test') }),
    ...config,
  })
  const call = async (endpoint, payload) => {
    const response = await route.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))
    return response.json()
  }
  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return { ctx, rt, call, stop, home }
}

const itemOf = (view, id) => view?.value?.plugins?.find(item => item.id === id)

async function waitForView(call, predicate, { timeout = 8000 } = {}) {
  const deadline = Date.now() + timeout
  for (;;) {
    const view = await call('plugins-list', {})
    if (view?.ok && predicate(view)) return view
    if (Date.now() > deadline) return view
    await sleep(25)
  }
}

test('a transient unreadable link tree is marked unverifiable and recovers with zero profile disables (#4126)', async (t) => {
  const parent = tempDir(t, 'ds-bot-plugin-edge-transient-')
  const dir = join(parent, 'bundle')
  const moved = join(parent, 'bundle-moved')
  mkdirSync(dir)
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const bundles = new Map([['transient-bundle', profileBundle('transient-bundle', dir)]])
  const calls = []
  const pm = fakePluginManager(bundles, calls)
  const { ctx, rt, call, stop } = startRuntime({ services: { pluginManager: pm } })
  t.after(stop)
  await rt.load()
  await rt.plugins.reconcileAll()
  assert.ok(rt.state.plugins.consent['dsh:transient-bundle']?.fingerprint)

  // The package manager relays the directory out: hashing fails transiently.
  renameSync(dir, moved)
  ctx.emit('plugin-manager/changed')
  const blocked = await waitForView(call, v => itemOf(v, 'dsh:transient-bundle')?.status === 'unverifiable')
  assert.equal(itemOf(blocked, 'dsh:transient-bundle')?.status, 'unverifiable')
  assert.equal(bundles.get('transient-bundle').enabled, true, 'a transient hash failure must not disable the profile bundle')
  assert.deepEqual(calls.filter(call => call.enabled === false), [])

  // Put the directory back: the next manager change clears the blocked status.
  renameSync(moved, dir)
  ctx.emit('plugin-manager/changed')
  const recovered = await waitForView(call, v => {
    const item = itemOf(v, 'dsh:transient-bundle')
    return item !== undefined && item.status !== 'unverifiable' && item.consentRequired === false
  })
  const item = itemOf(recovered, 'dsh:transient-bundle')
  assert.notEqual(item?.status, 'unverifiable')
  assert.equal(item?.consentRequired, false)
  assert.equal(bundles.get('transient-bundle').enabled, true)
  assert.deepEqual(calls.filter(call => call.enabled === false), [], 'recovery must not have rewritten the profile switch')
})

test('re-approving a drifted already-enabled bundle restores its native slot without toggling the profile switch (#4126)', async (t) => {
  const parent = tempDir(t, 'ds-bot-plugin-edge-native-')
  const dir = join(parent, 'bundle')
  mkdirSync(dir)
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const bundles = new Map([['drift-native-bundle', profileBundle('drift-native-bundle', dir)]])
  const calls = []
  const pm = fakePluginManager(bundles, calls)
  let mounts = 0
  const { rt, call, stop } = startRuntime({ services: { pluginManager: pm } })
  t.after(stop)
  await rt.load()
  rt.plugins.registerNative(defineBotPlugin({
    id: 'ext:drift-native',
    name: 'Drift Native',
    slot: 'browser',
    packageName: 'drift-native-bundle',
    mount() { mounts += 1; return { dispose() { mounts -= 1 } } },
  }))
  const selected = await call('plugins-slot-set', { slot: 'browser', id: 'ext:drift-native' })
  assert.equal(selected.ok, true)
  assert.equal(rt.plugins.getSlotActiveId('browser'), 'ext:drift-native')
  assert.deepEqual(calls, [])

  writeFileSync(join(dir, 'index.js'), 'export const rev = 2\n')
  await rt.plugins.reconcileAll()
  assert.equal(bundles.get('drift-native-bundle').enabled, true, 'consent drift leaves the profile switch alone')
  assert.notEqual(rt.plugins.getSlotActiveId('browser'), 'ext:drift-native', 'the drifted slot target falls back')
  assert.deepEqual(calls, [])

  const approved = await call('plugins-consent', { id: 'ext:drift-native' })
  assert.equal(approved.ok, true)
  assert.equal(approved.value.view.slots.browser.status, 'ready')
  assert.equal(rt.plugins.getSlotActiveId('browser'), 'ext:drift-native')
  assert.ok(mounts >= 1, 'approval remounts the native slot provider')
  assert.equal(bundles.get('drift-native-bundle').enabled, true)
  assert.deepEqual(calls, [], 're-approval of an already-enabled bundle must not toggle the profile switch')
})

test('a kill-list disable runs inside the host mutation so its manager change does not schedule a second reconcile (#4126)', async (t) => {
  const parent = tempDir(t, 'ds-bot-plugin-edge-selfkill-')
  const dir = join(parent, 'bundle')
  mkdirSync(dir)
  writeFileSync(join(dir, 'index.js'), 'export const ok = true\n')
  const bundles = new Map([['self-killed-bundle', profileBundle('self-killed-bundle', dir)]])
  const calls = []
  const killList = {
    schemaVersion: 1,
    issuedAt: new Date().toISOString(),
    entries: [{ id: 'dsh:self-killed-bundle', reason: 'explicit revocation' }],
  }
  let ctx
  const pm = fakePluginManager(bundles, calls, {
    onDisable(name, enabled) {
      if (enabled === false) ctx.emit('plugin-manager/changed')
    },
  })
  const started = startRuntime({
    services: { pluginManager: pm },
    config: { pluginFetch: async () => new Response(JSON.stringify({ schemaVersion: 1, killList, plugins: [] }), { status: 200 }) },
  })
  ctx = started.ctx
  const { rt, call, stop } = started
  t.after(stop)
  await rt.load()
  const warnings = []
  rt.warn = (message, ...args) => warnings.push([message, ...args].join(' '))

  const view = await call('plugins-list', { refresh: true })
  assert.equal(itemOf(view, 'dsh:self-killed-bundle')?.status, 'killed')
  assert.deepEqual(calls.filter(({ name, enabled }) => name === 'self-killed-bundle' && enabled === false).length, 1)
  const warningCount = warnings.filter(line => /disabled plugin bundle .*self-killed-bundle.*kill list.*explicit revocation/.test(line)).length
  assert.equal(warningCount, 1, 'the kill disable is logged once with its reason')

  const scansAtRest = pm.scans
  await sleep(400)
  assert.equal(pm.scans, scansAtRest, 'the disable-triggered manager change must not schedule a second reconcile')
  assert.equal(warnings.filter(line => /disabled plugin bundle .*self-killed-bundle/.test(line)).length, 1)
})

test('a kill-list id/version entry still disables an unreadable link bundle instead of reporting only unverifiable (#4126)', async (t) => {
  const parent = tempDir(t, 'ds-bot-plugin-edge-missingkill-')
  const missing = join(parent, 'gone')
  const bundles = new Map([['killed-missing', profileBundle('killed-missing', missing)]])
  const calls = []
  const killList = {
    schemaVersion: 1,
    issuedAt: new Date().toISOString(),
    entries: [{ id: 'dsh:killed-missing', versions: '>=1.0.0', reason: 'explicit id and version revocation' }],
  }
  const pm = fakePluginManager(bundles, calls)
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: pm },
    config: { pluginFetch: async () => new Response(JSON.stringify({ schemaVersion: 1, killList, plugins: [] }), { status: 200 }) },
  })
  t.after(stop)
  await rt.load()
  await call('plugins-list', { refresh: true })
  await rt.plugins.reconcileAll()
  const view = await call('plugins-list', {})
  const item = itemOf(view, 'dsh:killed-missing')
  assert.equal(item?.status, 'killed')
  assert.match(item?.error ?? '', /kill list/i)
  assert.equal(bundles.get('killed-missing').enabled, false, 'a kill-list hit must win over an unreadable tree')
  assert.ok(calls.some(({ name, enabled }) => name === 'killed-missing' && enabled === false))
})

test('repeated manager changes and a DSH profile re-enable never start a disable fight for a drifted bundle (#4126)', async (t) => {
  const parent = tempDir(t, 'ds-bot-plugin-edge-repeat-')
  const dir = join(parent, 'bundle')
  mkdirSync(dir)
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const bundles = new Map([['latch-drift', profileBundle('latch-drift', dir)]])
  const calls = []
  const pm = fakePluginManager(bundles, calls)
  const { ctx, rt, call, stop } = startRuntime({ services: { pluginManager: pm } })
  t.after(stop)
  await rt.load()
  await rt.plugins.reconcileAll()
  assert.ok(rt.state.plugins.consent['dsh:latch-drift']?.fingerprint)

  writeFileSync(join(dir, 'index.js'), 'export const rev = 2\n')
  for (let i = 0; i < 3; i += 1) {
    ctx.emit('plugin-manager/changed')
    await sleep(320)
    await rt.plugins.reconcileAll()
  }
  const listed = await call('plugins-list', {})
  assert.equal(itemOf(listed, 'dsh:latch-drift')?.consentRequired, true)
  assert.equal(bundles.get('latch-drift').enabled, true)

  // The user flips the switch directly in DSH settings and the manager reports it.
  bundles.get('latch-drift').enabled = false
  await rt.plugins.reconcileAll()
  bundles.get('latch-drift').enabled = true
  ctx.emit('plugin-manager/changed')
  await sleep(320)
  await rt.plugins.reconcileAll()
  assert.equal(bundles.get('latch-drift').enabled, true)
  assert.deepEqual(calls.filter(call => call.enabled === false), [], 'a drifted bundle must never be mass-disabled')
})
