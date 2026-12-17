// Consent enforcement must not rewrite the user's DSH profile bundle switches on
// every plugin-manager/changed event (#4126). The real plugin host, consent store,
// content hashing and kill-list store run through createRuntime; a plugin manager
// stub records every profile bundle switch it is asked to make.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const TEMP_ROOT = process.env.DSBOT_LAB_TMP || tmpdir()
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(TEMP_ROOT, prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  return dir
}

function profileBundle(name, dir, version = '1.0.0') {
  return {
    name,
    version,
    source: `link:${dir}`,
    availability: 'profile',
    installed: true,
    enabled: true,
    removable: true,
  }
}

function fakePluginManager(bundles, calls) {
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
      return { changed: true, application: 'applied', stage: enabled ? 'enable' : 'disable', target: name, enabled }
    },
  }
}

function startRuntime({ state, config = {}, services = {} } = {}) {
  const home = mkdtempSync(join(TEMP_ROOT, 'ds-bot-plugin-4126-home-'))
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

function itemOf(view, id) {
  return view?.value?.plugins?.find(item => item.id === id)
}

async function waitForView(call, predicate, { timeout = 8000 } = {}) {
  const deadline = Date.now() + timeout
  for (;;) {
    const view = await call('plugins-list', {})
    if (view?.ok && predicate(view)) return view
    if (Date.now() > deadline) return view
    await sleep(25)
  }
}

test('an unrelated plugin-manager change keeps upgraded profile bundles enabled while marking them consent-required (#4126)', async (t) => {
  const dirA = tempDir(t, 'ds-bot-plugin-4126-a-')
  const dirB = tempDir(t, 'ds-bot-plugin-4126-b-')
  const dirC = tempDir(t, 'ds-bot-plugin-4126-c-')
  for (const dir of [dirA, dirB, dirC]) writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const bundles = new Map([
    ['bundle-a', profileBundle('bundle-a', dirA)],
    ['bundle-b', profileBundle('bundle-b', dirB)],
    ['bundle-c', profileBundle('bundle-c', dirC)],
  ])
  const calls = []
  const pm = fakePluginManager(bundles, calls)
  const { ctx, rt, call, stop } = startRuntime({ services: { pluginManager: pm } })
  t.after(stop)
  await rt.load()
  await rt.plugins.reconcileAll()

  // The first reconcile records the baseline for every enabled profile bundle.
  assert.ok(rt.state.plugins.consent['dsh:bundle-a']?.fingerprint, 'bundle-a baseline consent must be recorded')
  assert.ok(rt.state.plugins.consent['dsh:bundle-b']?.fingerprint, 'bundle-b baseline consent must be recorded')
  assert.deepEqual(calls, [], 'first reconcile must not rewrite the profile switches')

  // Both bundles update underneath their approvals; bundle-c itself is untouched and
  // its manager change is the unrelated event that re-runs enforcement.
  bundles.get('bundle-a').version = '2.0.0'
  writeFileSync(join(dirA, 'index.js'), 'export const rev = 2\n')
  bundles.get('bundle-b').version = '2.0.0'
  writeFileSync(join(dirB, 'index.js'), 'export const rev = 2\n')
  ctx.emit('plugin-manager/changed')

  const view = await waitForView(call, v => (
    itemOf(v, 'dsh:bundle-a')?.status === 'consent-required'
    && itemOf(v, 'dsh:bundle-a')?.consentRequired === true
    && itemOf(v, 'dsh:bundle-b')?.status === 'consent-required'
    && itemOf(v, 'dsh:bundle-b')?.consentRequired === true
  ))
  const disabled = calls.filter(call => call.enabled === false)
  assert.deepEqual(disabled, [], 'consent drift must not rewrite the DSH profile bundle switches')
  assert.equal(bundles.get('bundle-a').enabled, true, 'bundle-a must stay enabled in the profile')
  assert.equal(bundles.get('bundle-b').enabled, true, 'bundle-b must stay enabled in the profile')
  assert.equal(bundles.get('bundle-c').enabled, true, 'the unrelated bundle must stay enabled')
  assert.equal(itemOf(view, 'dsh:bundle-a')?.status, 'consent-required')
  assert.equal(itemOf(view, 'dsh:bundle-a')?.consentRequired, true)
  assert.equal(itemOf(view, 'dsh:bundle-b')?.status, 'consent-required')
  assert.equal(itemOf(view, 'dsh:bundle-b')?.consentRequired, true)

  // A second event must not start the disable/enable fight again.
  ctx.emit('plugin-manager/changed')
  await sleep(350)
  await rt.plugins.reconcileAll()
  assert.deepEqual(calls.filter(call => call.enabled === false), [], 'a second manager change must not disable the upgraded bundles')
  assert.equal(bundles.get('bundle-a').enabled, true)
  assert.equal(bundles.get('bundle-b').enabled, true)
})

test('a temporarily missing link tree and an oversized bundle stay enabled with their blocked statuses (#4126)', async (t) => {
  const missingRoot = tempDir(t, 'ds-bot-plugin-4126-missing-')
  const missingDir = join(missingRoot, 'relaid-out') // the package manager moved it away
  const oversizedDir = tempDir(t, 'ds-bot-plugin-4126-big-')
  writeFileSync(join(oversizedDir, 'index.js'), 'export const ok = true\n')
  writeFileSync(join(oversizedDir, 'bundle.bin'), '')
  truncateSync(join(oversizedDir, 'bundle.bin'), 4097)

  const bundles = new Map([
    ['unverifiable-bundle', profileBundle('unverifiable-bundle', missingDir)],
    ['oversized-bundle', profileBundle('oversized-bundle', oversizedDir)],
  ])
  const calls = []
  const pm = fakePluginManager(bundles, calls)
  const { ctx, rt, call, stop } = startRuntime({
    services: { pluginManager: pm },
    config: { pluginContentHashLimits: { maxFiles: 12, maxBytes: 4096 } },
  })
  t.after(stop)
  await rt.load()
  ctx.emit('plugin-manager/changed')

  const view = await waitForView(call, v => (
    itemOf(v, 'dsh:unverifiable-bundle')?.status === 'unverifiable'
    && itemOf(v, 'dsh:oversized-bundle')?.status === 'consent-required'
    && itemOf(v, 'dsh:oversized-bundle')?.consentRequired === true
  ))
  assert.deepEqual(calls.filter(call => call.enabled === false), [], 'transient hash failures and oversized trees must not rewrite profile switches')
  assert.equal(bundles.get('unverifiable-bundle').enabled, true, 'the unreadable link tree must stay enabled')
  assert.equal(bundles.get('oversized-bundle').enabled, true, 'the oversized bundle must stay enabled')
  assert.equal(itemOf(view, 'dsh:unverifiable-bundle')?.status, 'unverifiable')
  assert.match(itemOf(view, 'dsh:unverifiable-bundle')?.error ?? '', /cannot be read/i)
  assert.equal(itemOf(view, 'dsh:oversized-bundle')?.status, 'consent-required')
  assert.equal(itemOf(view, 'dsh:oversized-bundle')?.consentRequired, true)
  assert.match(itemOf(view, 'dsh:oversized-bundle')?.error ?? '', /exceed the content hash limit/i)

  // Repeated enforcement keeps both switches untouched and both statuses visible.
  ctx.emit('plugin-manager/changed')
  await sleep(350)
  await rt.plugins.reconcileAll()
  assert.deepEqual(calls.filter(call => call.enabled === false), [], 'repeated enforcement must not disable them')
  assert.equal(bundles.get('unverifiable-bundle').enabled, true)
  assert.equal(bundles.get('oversized-bundle').enabled, true)
})

test('an explicit kill-list entry still disables the enabled profile bundle (#4126)', async (t) => {
  const dir = tempDir(t, 'ds-bot-plugin-4126-killed-')
  writeFileSync(join(dir, 'index.js'), 'export const ok = true\n')
  const bundles = new Map([['killed-bundle', profileBundle('killed-bundle', dir)]])
  const calls = []
  const pm = fakePluginManager(bundles, calls)
  const killList = {
    schemaVersion: 1,
    issuedAt: new Date().toISOString(),
    entries: [{ id: 'dsh:killed-bundle', reason: 'Explicit revocation' }],
  }
  const { ctx, rt, call, stop } = startRuntime({
    services: { pluginManager: pm },
    config: {
      pluginFetch: async () => new Response(JSON.stringify({ schemaVersion: 1, killList, plugins: [] }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()
  ctx.emit('plugin-manager/changed')

  const view = await waitForView(call, v => itemOf(v, 'dsh:killed-bundle')?.status === 'killed')
  assert.ok(calls.some(call => call.name === 'killed-bundle' && call.enabled === false), 'the explicit kill entry must still disable the bundle')
  assert.equal(bundles.get('killed-bundle').enabled, false)
  const item = itemOf(view, 'dsh:killed-bundle')
  assert.equal(item?.status, 'killed')
  assert.equal(item?.killed, true)
  assert.match(item?.error ?? '', /kill list/i)
})
