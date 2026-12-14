// Regression tests for #1406:
//   One Bot's slow, hung, or failing MCP/skill capability mount must never
//   serially block other Bots' preparation, foreground activation, or team
//   startup. Startup, foreground bursts, and per-Agent MCP mounts run with
//   bounded concurrency; concurrent requests for the same session coalesce
//   (single-flight) while respecting settings/secret changes; and plugin
//   disposal immediately clears pending timers, resolves waiting promises,
//   and ignores late results.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { format } from 'node:util'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const makeHome = state => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-cap-1406-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(state))
  return home
}

const team = () => ({
  version: 1,
  mainBotIds: ['chief'],
  bots: {
    chief: { id: 'chief', sessionId: 'chief', name: 'Chief', capabilities: [], createdAt: 1 },
    worker: { id: 'worker', sessionId: 'worker', name: 'Worker', capabilities: [], createdAt: 2 },
    helper: { id: 'helper', sessionId: 'helper', name: 'Helper', capabilities: [], createdAt: 3 },
  },
  rooms: { room: { id: 'room', members: ['chief'], sessions: { chief: 'room-chief' }, admin: 'chief', mode: 'everyone' } },
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  revision: 1,
})

const mcp = (name, command = 'node') => ({
  name,
  kind: 'mcp',
  description: 'Mock MCP service',
  transport: 'stdio',
  command,
  args: [],
  env: {},
})

const created = env => env.ctx.listeners.get('agent/created').find(listener => listener.name === 'prepareCapabilities')

function startupTeam(assignments) {
  const state = team()
  const items = {}
  let createdAt = 4
  for (const [id, names] of Object.entries(assignments)) {
    const list = Array.isArray(names) ? names : [names]
    state.bots[id] ??= { id, sessionId: id, name: id, createdAt: createdAt++ }
    state.bots[id].capabilities = list
    for (const name of list) {
      items[name] ??= { ...mcp(name), approved: true, createdBy: 'chief', createdAt: 1, updatedAt: 1 }
    }
  }
  state.capabilities = { items }
  return state
}

function testAgent(id, mounts, skillsBySession, { awaitMount = async () => {} } = {}) {
  const disposers = []
  const skills = new Map()
  skillsBySession.set(id, skills)
  const agentCtx = {
    extend(meta) { return Object.assign(Object.create(this), meta) },
    effect(execute) {
      const dispose = execute()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
    plugin(plugin, config) {
      const record = { plugin, config, sessionId: id, disposed: false }
      mounts.push(record)
      if (plugin.inject?.includes('skills')) {
        const c = {
          skills: { register(skill) { skills.set(skill.name, skill); return () => skills.delete(skill.name) } },
          effect: execute => { record.cleanup = execute() },
        }
        plugin.apply(c)
      }
      return {
        await: () => awaitMount(record),
        dispose: () => { record.disposed = true; record.cleanup?.() },
      }
    },
    dispose() { for (const dispose of disposers.reverse()) dispose() },
  }
  return { id, session: { id }, ctx: agentCtx }
}

async function setup({ state = team(), secret, beforeLoad } = {}) {
  const home = makeHome(state)
  if (secret) writeFileSync(join(home, 'secrets.json'), JSON.stringify({ secrets: [secret] }))
  const mounts = []
  const skills = new Map()
  const mcpPlugin = { name: 'mcp-client', apply() {} }
  const loader = { import: async () => ({ default: mcpPlugin }), unwrapExports: exports => exports.default }
  const ctx = fakeContext({ services: { loader } })
  const rt = createRuntime(ctx, { home, github: false, diagnosticsFile: false })
  ctx.sessionTitle = { rename: async () => {} }
  rt.resolveAgent = async sessionId => ({ session: { id: sessionId } })
  beforeLoad?.({ ctx, rt, mounts, skills, mcpPlugin })
  await rt.load()
  return {
    home,
    ctx,
    rt,
    mounts,
    skills,
    mcpPlugin,
    async dispose() {
      await ctx.dispose()
      await rt.scheduleCapabilitiesReconcile()
      await new Promise(resolve => setImmediate(resolve))
      rmSync(home, { recursive: true, force: true, maxRetries: 5 })
    },
  }
}

async function withinBudget(promise, ms, message) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

// 1. Bot B completes rapidly (< 200ms) while Bot A's slow MCP handshake blocks
for (const coldWorker of [true, false]) {
  test(`#1406 a ${coldWorker ? 'cold' : 'existing'} Bot B mounts private and group sessions in <200ms while Bot A hangs`, async t => {
    const state = startupTeam({ chief: 'slow', worker: 'fast' })
    state.rooms.room.members.push('worker')
    state.rooms.room.sessions.worker = 'room-worker'
    const slowMount = Promise.withResolvers()
    const release = Promise.withResolvers()
    const privateReady = Promise.withResolvers()
    const groupReady = Promise.withResolvers()
    const resolved = []
    const startedAt = Date.now()
    const env = await setup({
      state,
      beforeLoad: ({ ctx, rt, mounts, skills }) => {
        rt.capabilityEnsureTimeoutMs = 30_000
        const chief = testAgent('chief', mounts, skills, {
          awaitMount: async () => {
            slowMount.resolve()
            await release.promise
          },
        })
        const agents = {
          chief,
          worker: testAgent('worker', mounts, skills),
          'room-worker': testAgent('room-worker', mounts, skills),
        }
        const markReady = (agent, gate) => {
          const origPlugin = agent.ctx.plugin
          agent.ctx.plugin = function (...args) {
            const fiber = origPlugin.apply(this, args)
            return {
              ...fiber,
              async await() {
                await fiber.await()
                gate.resolve()
              },
            }
          }
        }
        markReady(agents.worker, privateReady)
        markReady(agents['room-worker'], groupReady)
        rt.resolveAgent = async sessionId => {
          if (sessionId === 'room') return { session: { id: sessionId } }
          resolved.push(sessionId)
          const agent = agents[sessionId]
          if (agent && (sessionId === 'chief' || coldWorker)) await created({ ctx })({ agent })
          return agent
        }
      },
    })
    t.after(async () => { release.resolve(); await env.dispose() })

    await withinBudget(slowMount.promise, 1000, 'Bot A never entered slow mount')
    await withinBudget(
      Promise.all([privateReady.promise, groupReady.promise]),
      200,
      'Bot B waited behind Bot A slow MCP mount',
    )
    // Wait a tick for statusSet after fiber.await() settles.
    await new Promise(resolve => setImmediate(resolve))
    const elapsedMs = Date.now() - startedAt
    assert.ok(elapsedMs < 1000, `Bot B should not wait for Bot A timeout (elapsed ${elapsedMs}ms)`)
    const statuses = env.rt.capabilityStatusesView()
    assert.equal(statuses.chief.slow.state, 'connecting')
    assert.equal(statuses.worker.fast.state, 'ready')
    assert.deepEqual(
      env.mounts.filter(m => m.config?.serverName === 'fast').map(m => m.sessionId).sort(),
      ['room-worker', 'worker'],
    )
    assert.equal(resolved.includes('helper'), false, 'Bot without always-on capabilities needs no startup resolve')
  })
}

test('#1406 live ctx.agents startup prepares Bot B rapidly while Bot A hangs and skips cold Bot C', async t => {
  const state = startupTeam({ chief: 'slow', worker: 'fast', helper: 'fast' })
  state.rooms = {}
  const slowMount = Promise.withResolvers()
  const release = Promise.withResolvers()
  const workerDone = Promise.withResolvers()
  const resolved = []
  const env = await setup({
    state,
    beforeLoad: ({ ctx, rt, mounts, skills }) => {
      rt.capabilityEnsureTimeoutMs = 30_000
      const chief = testAgent('chief', mounts, skills, {
        awaitMount: async () => {
          slowMount.resolve()
          await release.promise
        },
      })
      const worker = testAgent('worker', mounts, skills, {
        awaitMount: async () => { workerDone.resolve() },
      })
      const liveMap = new Map([['chief', chief], ['worker', worker]])
      ctx.agents = { get: id => liveMap.get(id) }
      rt.resolveAgent = async sessionId => {
        resolved.push(sessionId)
        throw new Error(`cold session ${sessionId} must not be force-resumed at startup`)
      }
    },
  })
  t.after(async () => { release.resolve(); await env.dispose() })

  await withinBudget(slowMount.promise, 1000, 'live Bot A never began slow mount')
  await withinBudget(workerDone.promise, 200, 'live Bot B waited behind live Bot A')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(env.rt.capabilityStatusesView().chief.slow.state, 'connecting')
  assert.equal(env.rt.capabilityStatusesView().worker.fast.state, 'ready')
  assert.deepEqual(resolved, [], 'cold Bot C must stay cold when ctx.agents is available')
})

// 2. Bot A error or timeout never pollutes Bot B and always emits clear diagnostic logs
test('#1406 Bot A mount error and timeout stay isolated from Bot B with clear redacted logs', async t => {
  const secretValue = 'super-secret-token-1406'
  const state = startupTeam({ chief: 'broken', worker: 'healthy' })
  state.rooms = {}
  const warnings = []
  const env = await setup({
    state,
    secret: { name: 'API_KEY', value: secretValue, purpose: '', scope: ['chief'], requestedBy: null, createdAt: 1, updatedAt: 1 },
    beforeLoad: ({ rt, mounts, skills }) => {
      rt.warn = (...args) => warnings.push(format(...args))
      const chief = testAgent('chief', mounts, skills, {
        awaitMount: async () => {
          throw new Error(`handshake boom with ${secretValue}`)
        },
      })
      const worker = testAgent('worker', mounts, skills)
      const agents = { chief, worker }
      rt.resolveAgent = async id => agents[id]
    },
  })
  t.after(() => env.dispose())

  await withinBudget(
    Promise.all([env.rt.ensureCapabilities('chief'), env.rt.ensureCapabilities('worker')]),
    500,
    'parallel ensureCapabilities did not settle promptly',
  )
  const statuses = env.rt.capabilityStatusesView()
  assert.equal(statuses.worker.healthy.state, 'ready')
  assert.equal(statuses.chief.broken.state, 'error')
  assert.match(statuses.chief.broken.error, /handshake boom/)
  assert.equal(statuses.chief.broken.error.includes(secretValue), false, 'status error must redact secrets')
  const mountWarn = warnings.find(line => line.includes('broken') && line.includes('chief') && line.includes('handshake boom'))
  assert.ok(mountWarn, `expected diagnostic warning for Bot A mount error; got: ${JSON.stringify(warnings)}`)
  assert.equal(mountWarn.includes(secretValue), false, 'diagnostic warning must redact secrets')

  // Timeout case: Bot A hangs while Bot B succeeds well before Bot A times out.
  await env.rt.capabilitySave({ ...mcp('hanging'), approved: true }, { ui: true })
  await env.rt.changeCapabilityAttachment('attach', { name: 'hanging' }, 'chief')
  await env.rt.changeCapabilityAttachment('detach', { name: 'broken' }, 'chief')
  const releaseHang = Promise.withResolvers()
  const slowAgent = testAgent('chief', env.mounts, env.skills, {
    awaitMount: async () => { await releaseHang.promise },
  })
  const fastAgent = testAgent('worker', env.mounts, env.skills)
  env.rt.resolveAgent = async id => (id === 'chief' ? slowAgent : fastAgent)
  env.rt.capabilityEnsureTimeoutMs = 40
  t.after(() => releaseHang.resolve())

  // Clear previous tracked sessions so fresh agents are used.
  const workerStart = Date.now()
  let workerElapsed = Infinity
  const chiefPromise = env.rt.ensureCapabilities('chief')
  const workerPromise = env.rt.ensureCapabilities('worker').then(() => { workerElapsed = Date.now() - workerStart })
  await workerPromise
  await chiefPromise

  assert.ok(workerElapsed < 35, `Bot B should finish before Bot A 40ms timeout (elapsed ${workerElapsed}ms)`)
  assert.equal(env.rt.capabilityStatusesView().worker.healthy.state, 'ready')
  const timeoutWarn = warnings.find(line => line.includes('capability mount for chief did not finish within 40ms'))
  assert.ok(timeoutWarn, `expected timeout warning for Bot A; got: ${JSON.stringify(warnings)}`)
})

// 3. Bounded concurrency under multi-Bot startup, foreground burst, per-Bot MCP burst, and saturated startup pool
test('#1406 startup pool bounds active concurrency across many Bots and completes all of them', async t => {
  const botIds = Array.from({ length: 10 }, (_, i) => `bot-${i + 1}`)
  const assignments = Object.fromEntries(botIds.map(id => [id, `mcp-${id}`]))
  const state = startupTeam(assignments)
  state.rooms = {}
  let active = 0
  let maxActive = 0
  let finished = 0
  const allDone = Promise.withResolvers()
  const env = await setup({
    state,
    beforeLoad: ({ rt, mounts, skills }) => {
      const agents = new Map()
      rt.resolveAgent = async id => {
        if (!agents.has(id)) {
          agents.set(id, testAgent(id, mounts, skills, {
            awaitMount: async () => {
              active += 1
              if (active > maxActive) maxActive = active
              await new Promise(resolve => setTimeout(resolve, 15))
              active -= 1
              finished += 1
              if (finished === botIds.length) allDone.resolve()
            },
          }))
        }
        return agents.get(id)
      }
    },
  })
  t.after(() => env.dispose())

  await withinBudget(allDone.promise, 3000, 'not all startup Bots finished')
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(maxActive >= 2, `expected parallel startup concurrency >= 2, got ${maxActive}`)
  assert.ok(maxActive <= 4, `expected bounded startup concurrency <= 4, got ${maxActive}`)
  const statuses = env.rt.capabilityStatusesView()
  for (const id of botIds) {
    assert.equal(statuses[id][`mcp-${id}`]?.state, 'ready', `${id} did not reach ready`)
  }
})

test('#1406 foreground ensureCapabilities burst bounds active concurrency and completes all Bots', async t => {
  const botIds = Array.from({ length: 10 }, (_, i) => `fg-${i + 1}`)
  const assignments = Object.fromEntries(botIds.map(id => [id, `fg-mcp-${id}`]))
  const state = startupTeam(assignments)
  state.rooms = {}
  let active = 0
  let maxActive = 0
  const env = await setup({
    state,
    beforeLoad: ({ ctx, rt, mounts, skills }) => {
      // Keep startup out of the picture by providing an empty live ctx.agents registry.
      ctx.agents = { get: () => undefined }
      const agents = new Map()
      rt.resolveAgent = async id => {
        if (!agents.has(id)) {
          agents.set(id, testAgent(id, mounts, skills, {
            awaitMount: async () => {
              active += 1
              if (active > maxActive) maxActive = active
              await new Promise(resolve => setTimeout(resolve, 15))
              active -= 1
            },
          }))
        }
        return agents.get(id)
      }
    },
  })
  t.after(() => env.dispose())

  await withinBudget(
    Promise.all(botIds.map(id => env.rt.ensureCapabilities(id))),
    3000,
    'foreground burst did not complete in time',
  )
  assert.ok(maxActive >= 2, `expected parallel foreground concurrency >= 2, got ${maxActive}`)
  assert.ok(maxActive <= 4, `expected bounded foreground concurrency <= 4, got ${maxActive}`)
  const statuses = env.rt.capabilityStatusesView()
  for (const id of botIds) {
    assert.equal(statuses[id][`fg-mcp-${id}`]?.state, 'ready', `${id} did not reach ready`)
  }
})

test('#1406 per-Bot multiple MCP mounts run with bounded concurrency while skills register first', async t => {
  const mcpNames = Array.from({ length: 8 }, (_, i) => `cap-${i + 1}`)
  const state = startupTeam({ chief: mcpNames })
  state.rooms = {}
  state.capabilities.items.guide = {
    name: 'guide',
    kind: 'skill',
    description: 'Guide',
    content: 'Instructions',
    createdBy: 'chief',
    createdAt: 1,
    updatedAt: 1,
  }
  state.bots.chief.capabilities.push('guide')
  let active = 0
  let maxActive = 0
  let skillReadyBeforeFirstMcp = false
  const env = await setup({
    state,
    beforeLoad: ({ ctx, rt, mounts, skills }) => {
      ctx.agents = { get: () => undefined }
      const chief = testAgent('chief', mounts, skills, {
        awaitMount: async record => {
          if (record.plugin.inject?.includes('skills')) return
          if (skills.get('chief')?.has('guide')) skillReadyBeforeFirstMcp = true
          active += 1
          if (active > maxActive) maxActive = active
          await new Promise(resolve => setTimeout(resolve, 12))
          active -= 1
        },
      })
      rt.resolveAgent = async () => chief
    },
  })
  t.after(() => env.dispose())

  await withinBudget(env.rt.ensureCapabilities('chief'), 3000, 'per-Bot mount did not finish')
  assert.equal(skillReadyBeforeFirstMcp, true, 'skills should mount before MCP handshakes')
  assert.ok(maxActive >= 2, `expected parallel per-Bot MCP concurrency >= 2, got ${maxActive}`)
  assert.ok(maxActive <= 4, `expected bounded per-Bot MCP concurrency <= 4, got ${maxActive}`)
  const statuses = env.rt.capabilityStatusesView().chief
  assert.equal(statuses.guide.state, 'ready')
  for (const name of mcpNames) assert.equal(statuses[name].state, 'ready')
})

test('#1406 foreground opening and sending bypass a saturated startup worker pool', async t => {
  const state = startupTeam({ chief: 'slow', worker: 'fast', helper: 'fast', a: 'slow', b: 'slow', c: 'slow' })
  const { chief, a, b, c, helper, worker } = state.bots
  state.bots = { chief, a, b, c, helper, worker }
  state.rooms = {}
  const blocked = Promise.withResolvers()
  const release = Promise.withResolvers()
  const started = new Set()
  const resolved = []
  const firstTools = []
  let openSession
  const env = await setup({
    state,
    beforeLoad: ({ ctx, rt, mounts, skills }) => {
      rt.capabilityEnsureTimeoutMs = 30_000
      const agents = new Map()
      const makeAgent = async id => {
        let tools = []
        const agent = testAgent(id, mounts, skills, {
          awaitMount: async record => {
            if (record.config.serverName === 'slow') {
              started.add(id)
              if (started.size === 4) blocked.resolve()
              await release.promise
            }
            tools = [{ name: `mcp__${record.config.serverName}__ping` }]
          },
        })
        agent.ctx.tools = { schemas: () => tools }
        await created({ ctx })({ agent })
        return agent
      }
      const resolve = async id => {
        resolved.push(id)
        if (!agents.has(id)) agents.set(id, makeAgent(id))
        return agents.get(id)
      }
      rt.resolveAgent = resolve
      ctx.sessionController = {
        resolveAgent: async id => ({ agent: await resolve(id) }),
        async prompt({ sessionId, content }) {
          const agent = await resolve(sessionId)
          firstTools.push({ sessionId, content, tools: agent.ctx.tools.schemas().map(tool => tool.name) })
        },
      }
      openSession = id => ctx.sessionController.resolveAgent(id)
    },
  })
  t.after(async () => { release.resolve(); await env.dispose() })

  await withinBudget(blocked.promise, 1000, 'four startup workers did not enter slow mounts')
  assert.deepEqual(resolved, ['chief', 'a', 'b', 'c'])
  const content = [{ type: 'text', text: 'Hello Worker' }]
  const [opened] = await withinBudget(
    Promise.all([
      openSession('helper'),
      env.rt.sendUser({ sessionId: 'worker', content, requestId: 'first-worker-message' }),
    ]),
    200,
    'foreground opening or sending waited for saturated startup workers',
  )
  assert.equal(opened.agent.session.id, 'helper')
  assert.deepEqual(opened.agent.ctx.tools.schemas(), [{ name: 'mcp__fast__ping' }])
  assert.deepEqual(firstTools, [{ sessionId: 'worker', content, tools: ['mcp__fast__ping'] }])
  release.resolve()
  await env.rt.reconcileCapabilities()
  for (const id of ['helper', 'worker']) {
    assert.equal(
      env.mounts.filter(mount => mount.sessionId === id && mount.config?.serverName === 'fast').length,
      1,
      `duplicate mount created for ${id}`,
    )
  }
})

// 4. Single-flight coalescing, settings change invalidation, and leak-free dispose
test('#1406 concurrent startup, agent/created, and ensureCapabilities coalesce single-flight without duplicate mounts', async t => {
  const state = startupTeam({ worker: 'fast' })
  state.rooms = {}
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const deadlines = []
  const budget = 26_391
  const schedule = globalThis.setTimeout
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
    if (delay !== budget) return schedule(callback, delay, ...args)
    const token = { cleared: false }
    deadlines.push({ token, fire: () => { if (!token.cleared) callback(...args) } })
    return token
  })
  const cancel = globalThis.clearTimeout
  t.mock.method(globalThis, 'clearTimeout', token => {
    if (token && typeof token === 'object' && 'cleared' in token) {
      token.cleared = true
      return
    }
    return cancel(token)
  })
  let agent
  let inputLoads = 0
  const env = await setup({
    state,
    beforeLoad: ({ rt, mounts, skills }) => {
      rt.capabilityEnsureTimeoutMs = budget
      agent = testAgent('worker', mounts, skills, {
        awaitMount: async () => {
          entered.resolve()
          await release.promise
        },
      })
      const load = rt.loadSecrets
      rt.loadSecrets = () => { inputLoads += 1; return load() }
      rt.resolveAgent = async () => agent
    },
  })
  t.after(async () => { release.resolve(); await env.dispose() })

  await withinBudget(entered.promise, 1000, 'startup mount did not start')
  assert.equal(deadlines.length, 1)
  const startedLoads = inputLoads
  let finished = false
  const pending = Promise.all([
    created(env)({ agent }),
    env.rt.ensureCapabilities('worker'),
    env.rt.ensureCapabilities('worker'),
  ]).then(() => { finished = true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(finished, false)
  assert.equal(inputLoads, startedLoads, 'coalesced callers must not re-run loadInputs')
  assert.equal(deadlines.length, 4)

  // Expiring startup's timer must not expire foreground callers sharing the preparation.
  deadlines[0].fire()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(finished, false, 'expiry of startup wait must not expire foreground callers')

  release.resolve()
  await pending
  assert.equal(env.mounts.length, 1, 'coalesced callers must mount only once')
  assert.equal(env.rt.capabilityStatusesView().worker.fast.state, 'ready')
  assert.equal(deadlines.slice(1).every(d => d.token.cleared), true, 'foreground timers must be cleared on completion')
})

test('#1406 concurrent cold ensureCapabilities for same session single-flights resolveAgent and mount', async t => {
  const state = startupTeam({ worker: 'fast' })
  state.rooms = {}
  let resolveCalls = 0
  let mountCalls = 0
  const releaseResolve = Promise.withResolvers()
  const enteredResolve = Promise.withResolvers()
  const env = await setup({
    state,
    beforeLoad: ({ ctx, rt, mounts, skills }) => {
      ctx.agents = { get: () => undefined }
      const worker = testAgent('worker', mounts, skills, {
        awaitMount: async () => {
          mountCalls += 1
          await new Promise(resolve => setTimeout(resolve, 10))
        },
      })
      rt.resolveAgent = async () => {
        resolveCalls += 1
        enteredResolve.resolve()
        await releaseResolve.promise
        return worker
      }
    },
  })
  t.after(() => { releaseResolve.resolve(); return env.dispose() })

  const p1 = env.rt.ensureCapabilities('worker')
  const p2 = env.rt.ensureCapabilities('worker')
  const p3 = env.rt.ensureCapabilities('worker')
  await withinBudget(enteredResolve.promise, 1000, 'resolveAgent was never called')
  releaseResolve.resolve()
  await withinBudget(Promise.all([p1, p2, p3]), 1000, 'concurrent ensureCapabilities did not settle')
  assert.equal(resolveCalls, 1, 'concurrent ensureCapabilities for same session must single-flight resolveAgent')
  assert.equal(mountCalls, 1, 'concurrent ensureCapabilities for same session must mount once')
})

test('#1406 foreground preparation waits for a capability attached while startup is in flight', async t => {
  const state = startupTeam({ worker: 'slow' })
  state.rooms = {}
  state.capabilities.items.fast = { ...state.capabilities.items.slow, ...mcp('fast') }
  const slow = Promise.withResolvers()
  const fast = Promise.withResolvers()
  const releaseSlow = Promise.withResolvers()
  const releaseFast = Promise.withResolvers()
  const env = await setup({
    state,
    beforeLoad: ({ rt, mounts, skills }) => {
      const agent = testAgent('worker', mounts, skills, {
        awaitMount: async record => {
          if (record.config.serverName === 'slow') {
            slow.resolve()
            await releaseSlow.promise
          } else {
            fast.resolve()
            await releaseFast.promise
          }
        },
      })
      rt.resolveAgent = async () => agent
    },
  })
  t.after(async () => { releaseSlow.resolve(); releaseFast.resolve(); await env.dispose() })

  await withinBudget(slow.promise, 1000, 'first mount did not start')
  await env.rt.capabilityEndpoint('bot-capability', { botId: 'worker', name: 'fast', attached: true })
  let ready = false
  const ensure = env.rt.ensureCapabilities('worker').then(() => { ready = true })
  releaseSlow.resolve()
  await withinBudget(fast.promise, 1000, 'newly attached capability did not begin')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(ready, false, 'foreground ensure must not resolve before newly attached capability finishes')
  releaseFast.resolve()
  await ensure
  assert.equal(env.rt.capabilityStatusesView().worker.fast.state, 'ready')
})

test('#1406 dispose immediately clears pending prepare timers and settles dangling ensureCapabilities promises', async t => {
  const state = startupTeam({ chief: 'slow' })
  state.rooms = {}
  const budget = 60_421
  const activeTimers = new Set()
  const origSetTimeout = globalThis.setTimeout
  const origClearTimeout = globalThis.clearTimeout
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
    const handle = origSetTimeout(callback, delay, ...args)
    if (delay === budget) activeTimers.add(handle)
    return handle
  })
  t.mock.method(globalThis, 'clearTimeout', handle => {
    activeTimers.delete(handle)
    return origClearTimeout(handle)
  })
  const entered = Promise.withResolvers()
  const neverSettles = new Promise(() => {})
  const env = await setup({
    state,
    beforeLoad: ({ ctx, rt, mounts, skills }) => {
      ctx.agents = { get: () => undefined }
      rt.capabilityEnsureTimeoutMs = budget
      const chief = testAgent('chief', mounts, skills, {
        awaitMount: async () => {
          entered.resolve()
          await neverSettles
        },
      })
      rt.resolveAgent = async () => chief
    },
  })
  t.after(() => env.dispose())

  const ensure1 = env.rt.ensureCapabilities('chief')
  const ensure2 = env.rt.ensureCapabilities('chief')
  await withinBudget(entered.promise, 1000, 'mount never started')
  assert.equal(activeTimers.size, 2, 'both concurrent callers should have active wait timers before dispose')

  await env.ctx.dispose()
  assert.equal(activeTimers.size, 0, 'dispose must synchronously clear every pending prepare timer')
  await withinBudget(
    Promise.all([ensure1, ensure2]),
    200,
    'dispose must settle waiting ensureCapabilities promises immediately instead of dangling for 60s',
  )
})

for (const late of ['resolution', 'mount success', 'mount failure']) {
  test(`#1406 startup ignores late ${late} after plugin disposal`, async t => {
    const state = startupTeam({ chief: 'slow' })
    const entered = Promise.withResolvers()
    const release = Promise.withResolvers()
    const resolved = []
    const warnings = []
    let tracked = 0
    const liveTools = new Set()
    const env = await setup({
      state,
      beforeLoad: ({ rt, mounts, skills }) => {
        rt.capabilityEnsureTimeoutMs = 30_000
        rt.warn = (...args) => warnings.push(format(...args))
        let registerLate
        const agent = testAgent('chief', mounts, skills, {
          awaitMount: async () => {
            entered.resolve()
            await release.promise
            registerLate?.()
            if (late === 'mount failure') throw new Error('late fake mount error')
          },
        })
        const effect = agent.ctx.effect
        const plugin = agent.ctx.plugin
        agent.ctx.effect = (...args) => { tracked += 1; return effect(...args) }
        agent.ctx.tools = {
          register(name) { liveTools.add(name); return () => liveTools.delete(name) },
          schemas: () => [...liveTools].map(name => ({ name })),
        }
        agent.ctx.plugin = function (...args) {
          registerLate = () => this.tools.register('mcp__slow__ping')
          return plugin.apply(this, args)
        }
        rt.resolveAgent = async id => {
          if (id === 'room') return { session: { id } }
          resolved.push(id)
          if (late === 'resolution') {
            entered.resolve()
            await release.promise
          }
          return agent
        }
      },
    })
    t.after(async () => { release.resolve(); await env.dispose() })

    await withinBudget(entered.promise, 1000, 'startup did not reach wait point')
    await env.ctx.dispose()
    release.resolve()
    await new Promise(resolve => setImmediate(resolve))
    await env.rt.ensureCapabilities('chief')
    assert.deepEqual(resolved, ['chief'], 'disposal must stop before resolving the group Session')
    assert.equal(tracked, late === 'resolution' ? 0 : 1)
    assert.deepEqual(env.mounts.map(mount => mount.disposed), late === 'resolution' ? [] : [true])
    assert.equal(liveTools.size, 0)
    assert.deepEqual(env.rt.capabilityStatusesView().chief, {})
    assert.deepEqual(warnings, [], 'late events after dispose must not emit spurious warnings')
  })
}

test('#1406 agent/created signal abort cancels prepare timer and frees foreground concurrency slot', async t => {
  const state = startupTeam({ chief: 'slow', worker: 'fast' })
  state.rooms = {}
  const budget = 60_777
  const activeTimers = new Set()
  const origSetTimeout = globalThis.setTimeout
  const origClearTimeout = globalThis.clearTimeout
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
    const handle = origSetTimeout(callback, delay, ...args)
    if (delay === budget) activeTimers.add(handle)
    return handle
  })
  t.mock.method(globalThis, 'clearTimeout', handle => {
    activeTimers.delete(handle)
    return origClearTimeout(handle)
  })
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const warnings = []
  let chief
  let worker
  const env = await setup({
    state,
    beforeLoad: ({ ctx, rt, mounts, skills }) => {
      ctx.agents = { get: () => undefined }
      rt.capabilityEnsureTimeoutMs = budget
      rt.capabilityConcurrency = 1
      rt.warn = (...args) => warnings.push(format(...args))
      chief = testAgent('chief', mounts, skills, {
        awaitMount: async () => {
          entered.resolve()
          await release.promise
        },
      })
      worker = testAgent('worker', mounts, skills)
      rt.resolveAgent = async id => (id === 'chief' ? chief : worker)
    },
  })
  t.after(async () => { release.resolve(); await env.dispose() })

  const controller = new AbortController()
  const creation = created(env)({ agent: chief, signal: controller.signal })
  await withinBudget(entered.promise, 1000, 'chief mount did not start')
  assert.equal(activeTimers.size, 1)

  controller.abort(new Error('activation cancelled'))
  await withinBudget(creation, 200, 'aborted agent/created listener did not return promptly')
  assert.equal(activeTimers.size, 0, 'aborting signal must clear prepare timer')

  // Even with capabilityConcurrency = 1, aborting chief must release the slot so worker proceeds immediately.
  await withinBudget(env.rt.ensureCapabilities('worker'), 200, 'worker blocked on slot leaked by aborted chief')
  assert.equal(env.rt.capabilityStatusesView().worker.fast.state, 'ready')
  assert.deepEqual(warnings, [], 'aborted agent/created must not log spurious warnings')
})

