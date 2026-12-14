// Falsifiable regression tests for #3759:
// `delivery.js` must bound pre-injection stages (`ensureCapabilities`, `resolveAgent`,
// `flush`) using the shared `boundedDispatchStage` primitive, gracefully degrade when
// `ensureCapabilities` exceeds its budget (letting background capability preparation
// finish without blocking message injection), release session leases cleanly with zero
// unhandledRejections, and emit redacted per-stage timing diagnostics on timeout or slow sends.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { format } from 'node:util'
import { install as installCoordDb } from '../src/host/coordination-db.js'
import { install as installDelivery } from '../src/host/delivery.js'
import { boundedDispatchStage, dispatchStageTimeout, formatDispatchTimings, positiveTimeoutMs, safeDispatchErrorCode } from '../src/host/dispatch-stage.js'
import { install as installAdapter } from '../src/host/dsh-adapter.js'
import { install as installLedger } from '../src/host/ledger.js'
import { install as installSessionLifecycle } from '../src/host/session-lifecycle.js'
import { install as installSessionPool } from '../src/host/session-pool.js'

const tempDirs = []
const cleanups = []

function makeHome(tag) {
  const dir = mkdtempSync(join(tmpdir(), `dsb-3759-${tag}-`))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (cleanups.length > 0) {
    try { await cleanups.pop()() } catch {}
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true, maxRetries: 5 })
  }
})

function makeFakeAgent(id) {
  const followups = []
  const steers = []
  const notes = []
  return {
    id,
    status: 'idle',
    session: { id, snapshotEvents: () => [] },
    inbox: { nextStep: [], nextTurn: [] },
    followups,
    steers,
    notes,
    followup(msg, opts) { followups.push({ msg, opts }) },
    steer(msg, opts) { steers.push({ msg, opts }) },
    appendNote(msg, opts) { notes.push({ msg, opts }) },
    async whenIdle() {},
  }
}

function makeHarness(tag, overrides = {}) {
  const home = makeHome(tag)
  const agents = new Map([
    ['dm-a', makeFakeAgent('dm-a')],
    ['dm-b', makeFakeAgent('dm-b')],
    ['gb', makeFakeAgent('gb')],
  ])
  const warns = []
  const flushes = []
  const leaseState = {
    acquired: 0,
    released: 0,
    active: new Map(),
  }
  const ctxListeners = new Map()
  const effects = []
  const ctx = {
    get: name => (name === 'agents' ? agents : undefined),
    sessions: {
      flush: overrides.flush ?? (async (session) => {
        flushes.push(session?.id)
        return true
      }),
    },
    on: (name, fn) => {
      let set = ctxListeners.get(name)
      if (!set) ctxListeners.set(name, set = new Set())
      set.add(fn)
      return () => { set.delete(fn) }
    },
    effect: (fn) => {
      const dispose = fn()
      if (typeof dispose === 'function') effects.push(dispose)
      return () => {}
    },
  }
  const emitCtx = (name, ...args) => {
    for (const fn of Array.from(ctxListeners.get(name) ?? [])) fn(...args)
  }
  const disposeEffects = () => {
    while (effects.length > 0) effects.pop()()
  }
  cleanups.push(disposeEffects)
  const state = {
    bots: {
      a: { id: 'a', name: 'Chief', sessionId: 'dm-a', main: true, tasks: [] },
      b: { id: 'b', name: 'Writer', sessionId: 'dm-b', tasks: [] },
    },
    rooms: {
      r1: {
        id: 'r1',
        name: 'Ops',
        members: ['a', 'b'],
        sessions: { a: 'ga', b: 'gb' },
      },
    },
    exchanges: [],
    works: {},
    questions: {},
    views: {},
    switching: {},
  }
  const withSessionLease = overrides.withSessionLease ?? (async (sessionId, fn) => {
    leaseState.acquired += 1
    leaseState.active.set(sessionId, (leaseState.active.get(sessionId) ?? 0) + 1)
    if (overrides.leaseDelayMs) await delay(overrides.leaseDelayMs)
    try {
      return await fn()
    } finally {
      leaseState.released += 1
      const next = (leaseState.active.get(sessionId) ?? 1) - 1
      if (next <= 0) leaseState.active.delete(sessionId)
      else leaseState.active.set(sessionId, next)
    }
  })
  const rt = {
    ctx,
    home,
    state,
    live: new Map(),
    roomInbox: new Map(),
    readOnly: () => undefined,
    warn: (...args) => { warns.push(format(...args)) },
    redactSecrets: text => String(text).replace(/\bsk-[A-Za-z0-9_-]{6,}/g, 'sk-[hidden]'),
    botOf: id => state.bots[id],
    roomOf: id => state.rooms[id],
    chatOf: id => state.bots[id]?.sessionId,
    withSessionLease,
    ensureCapabilities: overrides.ensureCapabilities ?? (async () => {}),
    resolveAgent: overrides.resolveAgent ?? (async (id) => {
      const agent = agents.get(id)
      if (!agent) throw Object.assign(new Error(`Session ${id} not found`), { code: 'session/not-found' })
      return agent
    }),
    ...overrides.rt,
  }
  if (overrides.withSessionLifecycle) installSessionLifecycle(rt)
  installLedger(rt)
  installDelivery(rt)
  cleanups.push(async () => { await rt.ledger?.flush?.() })
  return { rt, ctx, state, agents, warns, flushes, leaseState, emitCtx, disposeEffects }
}

function trackUnhandledRejections() {
  const rejections = []
  const onRejection = (reason) => { rejections.push(reason) }
  process.on('unhandledRejection', onRejection)
  cleanups.push(() => { process.off('unhandledRejection', onRejection) })
  return rejections
}

async function waitWithin(promise, maxMs, label) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out after ${maxMs}ms: ${label}`)), maxMs)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

test('Issue #3759 (wake: true): hanging ensureCapabilities degrades within budget, injects message, releases lease, and logs redacted stage timings', async () => {
  const unhandled = trackUnhandledRejections()
  let ensureCalls = 0
  const { rt, agents, warns, flushes, leaseState } = makeHarness('wake-hang', {
    ensureCapabilities: () => {
      ensureCalls += 1
      return new Promise(() => {})
    },
    rt: {
      deliveryCapabilityTimeoutMs: 50,
    },
  })

  const secretBody = 'PRIVATE_USER_BODY_DO_NOT_LOG sk-testplaceholder123456'
  const startedAt = performance.now()
  const exchangeId = await waitWithin(
    rt.deliver({
      fromId: 'a',
      toId: 'b',
      sessionId: 'gb',
      roomId: 'r1',
      role: 'room',
      exchangeId: 'ex-hang-wake',
      text: secretBody,
    }),
    600,
    'wake:true deliver must degrade out of hanging ensureCapabilities',
  )
  const elapsedMs = performance.now() - startedAt

  assert.equal(exchangeId, 'ex-hang-wake')
  assert.equal(ensureCalls, 1)
  assert.ok(elapsedMs < 500, `expected bounded degradation well under 500ms, got ${Math.round(elapsedMs)}ms`)
  assert.equal(agents.get('gb').followups.length, 1, 'message must still be injected into inbox')
  assert.equal(agents.get('gb').followups[0].msg.source.exchangeId, 'ex-hang-wake')
  assert.deepEqual(flushes, ['gb'], 'session must be flushed after injection')
  assert.equal(leaseState.acquired, 1)
  assert.equal(leaseState.released, 1, 'session lease must be released cleanly')
  assert.equal(leaseState.active.size, 0, 'no leaked session lease may remain')

  assert.ok(
    warns.some(line => line.includes('stage=capabilities') && line.includes('sessionId=gb') && line.includes('messageId=ex-hang-wake')),
    `expected structured capabilities degradation warning, got:\n${warns.join('\n')}`,
  )
  const stageLog = warns.find(line =>
    line.includes('leaseMs=')
    && line.includes('capabilitiesMs=')
    && line.includes('resolveAgentMs=')
    && line.includes('injectMs=')
    && line.includes('flushMs='))
  assert.ok(stageLog, `expected per-stage timing breakdown log, got:\n${warns.join('\n')}`)
  assert.ok(stageLog.includes('sessionId=gb') && stageLog.includes('messageId=ex-hang-wake') && stageLog.includes('timedOut=capabilities'))
  for (const line of warns) {
    assert.equal(line.includes('PRIVATE_USER_BODY_DO_NOT_LOG'), false, 'warning logs must never include message body')
    assert.equal(line.includes('sk-testplaceholder123456'), false, 'warning logs must never include secrets')
  }
  assert.deepEqual(unhandled, [], 'no unhandledRejection may occur')
})

test('Issue #3759 (wake: true): slow ensureCapabilities continues in background, avoids repeated stalls while in flight, and resumes normal path once settled', async () => {
  const unhandled = trackUnhandledRejections()
  const bgGate = Promise.withResolvers()
  let bgFinished = false
  let ensureCalls = 0
  const { rt, agents, warns, leaseState } = makeHarness('wake-slow-bg', {
    ensureCapabilities: async () => {
      ensureCalls += 1
      if (ensureCalls === 1) {
        await bgGate.promise
        bgFinished = true
      }
    },
    rt: {
      deliveryCapabilityTimeoutMs: 40,
    },
  })

  // First delivery degrades after ~40ms while background ensureCapabilities remains active.
  await waitWithin(
    rt.deliver({
      fromId: 'a',
      toId: 'b',
      sessionId: 'gb',
      role: 'room',
      roomId: 'r1',
      exchangeId: 'ex-bg-1',
      steer: true,
      text: 'First message while MCP starts',
    }),
    500,
    'first slow delivery must degrade within budget',
  )
  assert.equal(bgFinished, false, 'background capability preparation must still be running, not cancelled')
  assert.equal(agents.get('gb').steers.length, 1)
  assert.equal(leaseState.active.size, 0)

  // Second delivery while the first background ensureCapabilities is still running must not stall another 40ms.
  const t2 = performance.now()
  await waitWithin(
    rt.deliver({
      fromId: 'a',
      toId: 'b',
      sessionId: 'gb',
      role: 'room',
      roomId: 'r1',
      exchangeId: 'ex-bg-2',
      text: 'Second message during background mount',
    }),
    200,
    'second delivery while background mount is in flight must proceed promptly',
  )
  const secondElapsed = performance.now() - t2
  assert.ok(secondElapsed < 35, `second delivery should skip waiting on already-stalled background capabilities, got ${Math.round(secondElapsed)}ms`)
  assert.equal(ensureCalls, 1, 'should not stack duplicate ensureCapabilities calls while one is already stalled in background')
  assert.equal(agents.get('gb').followups.length, 1)
  assert.equal(leaseState.active.size, 0)

  // Let background preparation finish, then verify a third delivery takes the normal fast path.
  bgGate.resolve()
  await delay(20)
  assert.equal(bgFinished, true, 'background capability preparation must finish cleanly')
  const warnsBeforeThird = warns.length
  await rt.deliver({
    fromId: 'a',
    toId: 'b',
    sessionId: 'gb',
    role: 'room',
    roomId: 'r1',
    exchangeId: 'ex-bg-3',
    text: 'Third message after background mount settled',
  })
  assert.equal(ensureCalls, 2, 'after background mount settles, subsequent deliveries run ensureCapabilities normally again')
  assert.equal(agents.get('gb').followups.length, 2)
  assert.equal(warns.length, warnsBeforeThird, 'fast post-recovery delivery must not emit warnings')
  assert.deepEqual(unhandled, [])
})

test('Issue #3759 (wake: true): late rejection from timed-out ensureCapabilities logs structured errorCode without unhandledRejection or secret/body leakage', async () => {
  const unhandled = trackUnhandledRejections()
  const lateGate = Promise.withResolvers()
  const { rt, agents, warns, leaseState } = makeHarness('wake-late-reject', {
    ensureCapabilities: async () => {
      await lateGate.promise
      throw Object.assign(
        new Error('stdio MCP crashed with token sk-testleaked987654 and PRIVATE_LATE_ERROR_BODY'),
        { code: 'ECONNRESET' },
      )
    },
    rt: {
      deliveryCapabilityTimeoutMs: 30,
    },
  })

  await waitWithin(
    rt.deliver({
      fromId: 'a',
      toId: 'b',
      sessionId: 'dm-b',
      role: 'request',
      exchangeId: 'ex-late-err',
      text: 'Deliver before late MCP failure',
    }),
    500,
    'delivery must proceed on capability timeout before late rejection',
  )
  assert.equal(agents.get('dm-b').followups.length, 1)
  assert.equal(leaseState.active.size, 0)

  lateGate.resolve()
  await delay(40)

  assert.deepEqual(unhandled, [], 'late rejection after timeout must never surface as unhandledRejection')
  const lateWarn = warns.find(line =>
    line.includes('background')
    && line.includes('capabilities')
    && line.includes('ex-late-err')
    && line.includes('errorCode=ECONNRESET'))
  assert.ok(lateWarn, `expected structured errorCode=ECONNRESET late rejection warning, got:\n${warns.join('\n')}`)
  for (const line of warns) {
    assert.equal(line.includes('sk-testleaked987654'), false, 'late error log must never leak secrets')
    assert.equal(line.includes('PRIVATE_LATE_ERROR_BODY'), false, 'late error log must never leak raw message text')
    assert.equal(line.includes('stdio MCP crashed'), false, 'late error log must not emit arbitrary error.message text')
  }
})

test('Issue #3759 (wake: false): leased fallback path degrades identically on hanging ensureCapabilities and appends note without leaking lease', async () => {
  const unhandled = trackUnhandledRejections()
  const { rt, agents, warns, flushes, leaseState } = makeHarness('wake-false-hang', {
    ensureCapabilities: () => new Promise(() => {}),
    rt: {
      deliveryCapabilityTimeoutMs: 40,
    },
  })

  const exchangeId = await waitWithin(
    rt.deliver({
      fromId: 'a',
      toId: 'b',
      sessionId: 'dm-b',
      role: 'note',
      wake: false,
      exchangeId: 'ex-hang-silent',
      text: 'SILENT_BODY_DO_NOT_LOG',
    }),
    500,
    'wake:false fallback delivery must degrade out of hanging ensureCapabilities',
  )

  assert.equal(exchangeId, 'ex-hang-silent')
  assert.equal(agents.get('dm-b').notes.length, 1, 'silent note must be appended via appendNote')
  assert.equal(agents.get('dm-b').followups.length, 0)
  assert.deepEqual(flushes, ['dm-b'])
  assert.equal(leaseState.acquired, 1)
  assert.equal(leaseState.released, 1)
  assert.equal(leaseState.active.size, 0)
  assert.ok(
    warns.some(line => line.includes('stage=capabilities') && line.includes('wake=false') && line.includes('messageId=ex-hang-silent')),
    `expected wake=false degradation warning, got:\n${warns.join('\n')}`,
  )
  assert.ok(
    warns.some(line => line.includes('leaseMs=') && line.includes('capabilitiesMs=') && line.includes('resolveAgentMs=') && line.includes('injectMs=') && line.includes('flushMs=')),
    `expected stage timing log on wake:false, got:\n${warns.join('\n')}`,
  )
  for (const line of warns) {
    assert.equal(line.includes('SILENT_BODY_DO_NOT_LOG'), false)
  }
  assert.deepEqual(unhandled, [])
})

test('Issue #3759 (fast path): healthy ensureCapabilities adds zero regression delay and emits zero warnings for both wake: true and wake: false', async () => {
  const unhandled = trackUnhandledRejections()
  let calls = 0
  const { rt, agents, warns, leaseState } = makeHarness('fast-path', {
    ensureCapabilities: async () => { calls += 1 },
    rt: {
      deliveryCapabilityTimeoutMs: 500,
      deliverySlowLogMs: 500,
    },
  })

  const t0 = performance.now()
  await rt.deliver({
    fromId: 'a',
    toId: 'b',
    sessionId: 'dm-b',
    role: 'request',
    exchangeId: 'ex-fast-wake',
    text: 'Fast wake delivery',
  })
  await rt.deliver({
    fromId: 'a',
    toId: 'b',
    sessionId: 'dm-b',
    role: 'note',
    wake: false,
    exchangeId: 'ex-fast-silent',
    text: 'Fast silent delivery',
  })
  const elapsedMs = performance.now() - t0

  assert.equal(calls, 2)
  assert.ok(elapsedMs < 200, `fast path should have zero regression delay, got ${Math.round(elapsedMs)}ms`)
  assert.equal(agents.get('dm-b').followups.length, 1)
  assert.equal(agents.get('dm-b').notes.length, 1)
  assert.equal(leaseState.acquired, 2)
  assert.equal(leaseState.released, 2)
  assert.equal(leaseState.active.size, 0)
  assert.deepEqual(warns, [], `fast path must emit zero warnings, got:\n${warns.join('\n')}`)
  assert.deepEqual(unhandled, [])
})

test('Issue #3759 (slow non-timeout path): emits per-stage timing breakdown including leaseMs when total duration exceeds slow threshold', async () => {
  const unhandled = trackUnhandledRejections()
  const { rt, warns, leaseState } = makeHarness('slow-non-timeout', {
    leaseDelayMs: 20,
    ensureCapabilities: async () => { await delay(35) },
    rt: {
      deliveryCapabilityTimeoutMs: 500,
      deliverySlowLogMs: 40,
    },
  })

  await rt.deliver({
    fromId: 'a',
    toId: 'b',
    sessionId: 'dm-b',
    role: 'request',
    exchangeId: 'ex-slow-ok',
    text: 'SLOW_BODY_MUST_NOT_LEAK',
  })

  assert.equal(leaseState.active.size, 0)
  assert.equal(warns.some(line => line.includes('stage=capabilities')), false, 'must not emit degradation warning when capabilities finished in time')
  const stageLog = warns.find(line =>
    line.includes('leaseMs=')
    && line.includes('capabilitiesMs=')
    && line.includes('resolveAgentMs=')
    && line.includes('injectMs=')
    && line.includes('flushMs='))
  assert.ok(stageLog, `expected slow-delivery stage breakdown log, got:\n${warns.join('\n')}`)
  assert.equal(stageLog.includes('timedOut='), false, 'non-timeout slow log must not report timedOut')
  assert.equal(stageLog.includes('SLOW_BODY_MUST_NOT_LEAK'), false)
  const leaseMatch = /leaseMs=(\d+)/.exec(stageLog)
  const capMatch = /capabilitiesMs=(\d+)/.exec(stageLog)
  assert.ok(leaseMatch && Number(leaseMatch[1]) >= 10, `expected measurable leaseMs in ${stageLog}`)
  assert.ok(capMatch && Number(capMatch[1]) >= 25, `expected measurable capabilitiesMs in ${stageLog}`)
  assert.deepEqual(unhandled, [])
})

test('Issue #3759 (strict stage timeouts): resolveAgent and flush timeouts release lease cleanly, preserve error.delivered, and prevent unhandledRejection', async () => {
  const unhandled = trackUnhandledRejections()

  // 1. resolveAgent hangs -> rejects with coordination/dispatch-timeout, delivered=false, lease released.
  const resolveLate = Promise.withResolvers()
  const h1 = makeHarness('resolve-timeout', {
    resolveAgent: async () => {
      await resolveLate.promise
      throw new TypeError('late resolve rejection PRIVATE_RESOLVE_TEXT')
    },
    rt: {
      dispatchActivationTimeoutMs: 40,
      deliveryCapabilityTimeoutMs: 100,
    },
  })
  await assert.rejects(
    () => waitWithin(
      h1.rt.deliver({
        fromId: 'a',
        toId: 'b',
        sessionId: 'dm-b',
        role: 'request',
        exchangeId: 'ex-resolve-to',
        text: 'Resolve hang',
      }),
      500,
      'hung resolveAgent must time out',
    ),
    (err) => {
      assert.equal(err.code, 'coordination/dispatch-timeout')
      assert.equal(err.stage, 'session activation')
      assert.equal(err.delivered, false)
      return true
    },
  )
  assert.equal(h1.leaseState.acquired, 1)
  assert.equal(h1.leaseState.released, 1)
  assert.equal(h1.leaseState.active.size, 0)
  assert.ok(h1.warns.some(line => line.includes('resolveAgentMs=') && line.includes('timedOut=session activation')))
  resolveLate.resolve()
  await delay(30)
  assert.ok(
    h1.warns.some(line => line.includes('background') && line.includes('session activation') && line.includes('errorCode=TypeError')),
    `expected structured errorCode=TypeError for late resolve rejection, got:\n${h1.warns.join('\n')}`,
  )
  assert.equal(h1.warns.some(line => line.includes('PRIVATE_RESOLVE_TEXT')), false)

  // 2. flush hangs after enqueue -> rejects with coordination/dispatch-timeout, delivered=true, lease released.
  const flushLate = Promise.withResolvers()
  const h2 = makeHarness('flush-timeout', {
    flush: async () => {
      await flushLate.promise
      throw Object.assign(new Error('late flush rejection PRIVATE_FLUSH_TEXT'), { code: 'EIO' })
    },
    rt: {
      dispatchFlushTimeoutMs: 40,
      deliveryCapabilityTimeoutMs: 100,
    },
  })
  await assert.rejects(
    () => waitWithin(
      h2.rt.deliver({
        fromId: 'a',
        toId: 'b',
        sessionId: 'dm-b',
        role: 'request',
        exchangeId: 'ex-flush-to',
        text: 'Flush hang',
      }),
      500,
      'hung flush must time out',
    ),
    (err) => {
      assert.equal(err.code, 'coordination/dispatch-timeout')
      assert.equal(err.stage, 'session flush')
      assert.equal(err.delivered, true, 'message was already enqueued before flush timed out')
      return true
    },
  )
  assert.equal(h2.agents.get('dm-b').followups.length, 1)
  assert.equal(h2.leaseState.acquired, 1)
  assert.equal(h2.leaseState.released, 1)
  assert.equal(h2.leaseState.active.size, 0)
  assert.ok(h2.warns.some(line => line.includes('flushMs=') && line.includes('timedOut=session flush')))
  flushLate.resolve()
  await delay(30)
  assert.ok(
    h2.warns.some(line => line.includes('background') && line.includes('session flush') && line.includes('errorCode=EIO')),
    `expected structured errorCode=EIO for late flush rejection, got:\n${h2.warns.join('\n')}`,
  )
  assert.equal(h2.warns.some(line => line.includes('PRIVATE_FLUSH_TEXT')), false)

  assert.deepEqual(unhandled, [], 'late rejections from timed-out resolveAgent/flush must never be unhandled')
})

test('Issue #3759 (shouldEnqueue guard): cancelled delivery after capabilities degradation still skips enqueue and releases lease', async () => {
  const unhandled = trackUnhandledRejections()
  const { rt, agents, flushes, leaseState } = makeHarness('should-enqueue-false', {
    ensureCapabilities: () => new Promise(() => {}),
    rt: {
      deliveryCapabilityTimeoutMs: 35,
    },
  })

  const id = await waitWithin(
    rt.deliver({
      fromId: 'a',
      toId: 'b',
      sessionId: 'gb',
      roomId: 'r1',
      role: 'room',
      exchangeId: 'ex-skip-after-degrade',
      text: 'Cancelled while capabilities stalled',
      shouldEnqueue: () => false,
    }),
    500,
    'cancelled delivery after capability timeout must finish cleanly',
  )

  assert.equal(id, 'ex-skip-after-degrade')
  assert.equal(agents.get('gb').followups.length, 0)
  assert.equal(flushes.length, 0)
  assert.equal(leaseState.acquired, 1)
  assert.equal(leaseState.released, 1)
  assert.equal(leaseState.active.size, 0)
  assert.deepEqual(unhandled, [])
})

test('Issue #3759 (real session-pool lease): real withSessionLease releases activeLeases cleanly after capability degradation and strict timeouts', async () => {
  const unhandled = trackUnhandledRejections()
  const home = makeHome('real-session-pool')
  const dmAgent = makeFakeAgent('dm-b')
  const effects = []
  const ctx = {
    get: () => undefined,
    sessions: { flush: async () => true },
    sessionController: {
      resolveAgent: async id => (id === 'dm-b' ? { agent: dmAgent } : { error: { code: 'session/not-found', message: 'missing' } }),
    },
    on: () => () => {},
    effect: (fn) => {
      const dispose = fn()
      if (typeof dispose === 'function') effects.push(dispose)
      return () => {}
    },
  }
  cleanups.push(() => { while (effects.length > 0) effects.pop()() })

  const state = {
    bots: {
      a: { id: 'a', name: 'Chief', sessionId: 'dm-a', main: true, tasks: [] },
      b: { id: 'b', name: 'Writer', sessionId: 'dm-b', tasks: [] },
    },
    rooms: {},
    exchanges: [],
    works: {},
    questions: {},
    views: {},
    switching: {},
  }
  const warns = []
  const rt = {
    ctx,
    home,
    state,
    live: new Map(),
    roomInbox: new Map(),
    readOnly: () => undefined,
    warn: (...args) => { warns.push(format(...args)) },
    botOf: id => state.bots[id],
    roomOf: id => state.rooms[id],
    chatOf: id => state.bots[id]?.sessionId,
    ensureCapabilities: () => new Promise(() => {}),
    deliveryCapabilityTimeoutMs: 40,
    dispatchFlushTimeoutMs: 40,
  }
  installSessionPool(rt)
  installLedger(rt)
  installDelivery(rt)
  cleanups.push(async () => { await rt.ledger?.flush?.() })

  // 1. Degraded capability wait still injects and releases the real session-pool lease.
  await waitWithin(
    rt.deliver({ fromId: 'a', toId: 'b', sessionId: 'dm-b', role: 'request', exchangeId: 'ex-pool-1', text: 'hello' }),
    500,
    'delivery with real session-pool must degrade within budget',
  )
  assert.equal(dmAgent.followups.length, 1)
  assert.equal(rt.sessionPoolStats().activeLeases, 0, 'real session-pool lease must be released after capability degradation')
  assert.deepEqual(rt.sessionPoolStats().activeLeaseIds, [])

  // 2. Strict flush timeout inside real session-pool lease also releases the lease.
  ctx.sessions.flush = () => new Promise(() => {})
  await assert.rejects(
    () => waitWithin(
      rt.deliver({ fromId: 'a', toId: 'b', sessionId: 'dm-b', role: 'request', exchangeId: 'ex-pool-2', text: 'flush hang' }),
      500,
      'flush timeout with real session-pool must reject promptly',
    ),
    err => err?.code === 'coordination/dispatch-timeout' && err?.stage === 'session flush' && err?.delivered === true,
  )
  assert.equal(rt.sessionPoolStats().activeLeases, 0, 'real session-pool lease must be released after flush timeout')
  assert.deepEqual(unhandled, [])
})

test('Issue #3759 (wake: false with real dsh-adapter dispatchNote): falsifiably bounds hanging resolveAgent and flush, persists notes, logs timeouts, and contains late rejections', async () => {
  const unhandled = trackUnhandledRejections()
  const home = makeHome('real-dispatch-note')
  const effects = []
  const agentsMap = new Map()
  const coldAgent = makeFakeAgent('dm-b')
  coldAgent.capabilities = { zeroWakeNote: true, idempotency: true }
  const warns = []
  let resolveAgentCalls = 0
  let flushCalls = 0
  const resolveLate = Promise.withResolvers()
  const flushLate = Promise.withResolvers()
  const ctx = {
    get: name => (name === 'agents' ? agentsMap : undefined),
    sessionController: { capabilities: { zeroWakeNote: true, idempotency: true } },
    sessions: { flush: async () => true },
    on: () => () => {},
    effect: (fn) => {
      const dispose = fn()
      if (typeof dispose === 'function') effects.push(dispose)
      return () => {}
    },
  }
  cleanups.push(() => { while (effects.length > 0) effects.pop()() })

  const state = {
    bots: {
      a: { id: 'a', name: 'Chief', sessionId: 'dm-a', main: true, tasks: [] },
      b: { id: 'b', name: 'Writer', sessionId: 'dm-b', tasks: [] },
    },
    rooms: {},
    exchanges: [],
    works: {},
    questions: {},
    views: {},
    switching: {},
  }
  const rt = {
    ctx,
    home,
    state,
    live: new Map(),
    roomInbox: new Map(),
    readOnly: () => undefined,
    warn: (...args) => { warns.push(format(...args)) },
    botOf: id => state.bots[id],
    roomOf: id => state.rooms[id],
    chatOf: id => state.bots[id]?.sessionId,
    chatOwners: new Map([['dm-a', 'a'], ['dm-b', 'b']]),
    resolveAgent: async () => {
      resolveAgentCalls += 1
      await resolveLate.promise
      throw Object.assign(
        new Error('cold resolve secret sk-testnote123456 PRIVATE_NOTE_ACT_BODY'),
        { code: 'ETIMEDOUT' },
      )
    },
    dispatchActivationTimeoutMs: 40,
    dispatchFlushTimeoutMs: 40,
  }
  installCoordDb(rt)
  installAdapter(rt)
  installLedger(rt)
  installDelivery(rt)
  cleanups.push(async () => {
    await rt.ledger?.flush?.()
    rt.coordDb?.close?.()
  })

  // 1. Hanging cold resolveAgent during dispatchNote actually invokes rt.resolveAgent, times out,
  //    logs a structured timeout warning, and still persists the note in coordDb.
  const id1 = await waitWithin(
    rt.deliver({
      fromId: 'a',
      toId: 'b',
      sessionId: 'dm-b',
      role: 'note',
      wake: false,
      exchangeId: 'ex-note-act-hang',
      text: 'Silent note during cold activation hang',
    }),
    500,
    'wake:false dispatchNote must bound hanging resolveAgent',
  )
  assert.equal(id1, 'ex-note-act-hang')
  assert.equal(resolveAgentCalls, 1, 'dshCapabilities().zeroWakeNote must be true so rt.resolveAgent is genuinely invoked')
  const inboxAfterAct = rt.coordDb.listInbox('fg:b', { includeNotes: true })
  assert.ok(
    inboxAfterAct.some(row => row.kind === 'note' && row.dedupKey === 'ex-note-act-hang'),
    `expected note ex-note-act-hang persisted in coordDb inbox, got: ${JSON.stringify(inboxAfterAct)}`,
  )
  assert.ok(
    warns.some(line =>
      line.includes('dispatchNote stage timed out')
      && line.includes('stage=session activation')
      && line.includes('sessionId=dm-b')
      && line.includes('idempotencyKey=ex-note-act-hang')
      && line.includes('queuedInDb=true')),
    `expected structured dispatchNote activation timeout warning, got:\n${warns.join('\n')}`,
  )

  // 2. Hanging flush after live appendNote during dispatchNote actually invokes flush, times out,
  //    logs a structured timeout warning, and persists the note in coordDb + live agent.
  agentsMap.set('dm-b', coldAgent)
  ctx.sessions.flush = async () => {
    flushCalls += 1
    await flushLate.promise
    throw new TypeError('late note flush secret sk-testflush654321 PRIVATE_NOTE_FLUSH_BODY')
  }
  const id2 = await waitWithin(
    rt.deliver({
      fromId: 'a',
      toId: 'b',
      sessionId: 'dm-b',
      role: 'note',
      wake: false,
      exchangeId: 'ex-note-flush-hang',
      text: 'Silent note during flush hang',
    }),
    500,
    'wake:false dispatchNote must bound hanging flush',
  )
  assert.equal(id2, 'ex-note-flush-hang')
  assert.equal(flushCalls, 1, 'ctx.sessions.flush must genuinely be invoked')
  assert.equal(coldAgent.notes.length, 1)
  const inboxAfterFlush = rt.coordDb.listInbox('fg:b', { includeNotes: true })
  assert.ok(
    inboxAfterFlush.some(row => row.kind === 'note' && row.dedupKey === 'ex-note-flush-hang'),
    `expected note ex-note-flush-hang persisted in coordDb inbox, got: ${JSON.stringify(inboxAfterFlush)}`,
  )
  assert.ok(
    warns.some(line =>
      line.includes('dispatchNote stage timed out')
      && line.includes('stage=session flush')
      && line.includes('sessionId=dm-b')
      && line.includes('idempotencyKey=ex-note-flush-hang')),
    `expected structured dispatchNote flush timeout warning, got:\n${warns.join('\n')}`,
  )

  // 3. Trigger late rejections on BOTH deferreds after timeout -> zero unhandledRejection,
  //    structured errorCode warnings emitted, and zero secret/body leakage.
  resolveLate.resolve()
  flushLate.resolve()
  await delay(40)
  assert.deepEqual(unhandled, [], 'late rejections from timed-out dispatchNote stages must never be unhandled')
  assert.ok(
    warns.some(line =>
      line.includes('dispatchNote late stage failure')
      && line.includes('stage=session activation')
      && line.includes('idempotencyKey=ex-note-act-hang')
      && line.includes('errorCode=ETIMEDOUT')),
    `expected structured late activation failure warning, got:\n${warns.join('\n')}`,
  )
  assert.ok(
    warns.some(line =>
      line.includes('dispatchNote late stage failure')
      && line.includes('stage=session flush')
      && line.includes('idempotencyKey=ex-note-flush-hang')
      && line.includes('errorCode=TypeError')),
    `expected structured late flush failure warning, got:\n${warns.join('\n')}`,
  )
  for (const line of warns) {
    assert.equal(line.includes('sk-testnote123456'), false)
    assert.equal(line.includes('PRIVATE_NOTE_ACT_BODY'), false)
    assert.equal(line.includes('sk-testflush654321'), false)
    assert.equal(line.includes('PRIVATE_NOTE_FLUSH_BODY'), false)
  }
})

test('Issue #3759 (P1-1 single-flight): two concurrent deliver() calls share one ensureCapabilities without 2x wait stacking and clean up on settle', async () => {
  const unhandled = trackUnhandledRejections()
  const hangGate = Promise.withResolvers()
  let ensureCalls = 0
  const { rt, agents, leaseState } = makeHarness('single-flight-concurrent', {
    ensureCapabilities: async () => {
      ensureCalls += 1
      if (ensureCalls === 1) await hangGate.promise
    },
    rt: {
      deliveryCapabilityTimeoutMs: 60,
    },
  })

  // Start call 1 at t=0, call 2 at t=15ms (while call 1 is still awaiting capabilities before timeout).
  const startedAt = performance.now()
  const p1 = rt.deliver({
    fromId: 'a',
    toId: 'b',
    sessionId: 'gb',
    roomId: 'r1',
    role: 'room',
    exchangeId: 'ex-sf-1',
    text: 'Concurrent 1',
  })
  await delay(15)
  const p2 = rt.deliver({
    fromId: 'a',
    toId: 'b',
    sessionId: 'gb',
    roomId: 'r1',
    role: 'room',
    exchangeId: 'ex-sf-2',
    text: 'Concurrent 2',
  })

  const [id1, id2] = await waitWithin(Promise.all([p1, p2]), 500, 'concurrent deliveries must share single-flight and degrade together')
  const totalElapsed = performance.now() - startedAt
  assert.equal(id1, 'ex-sf-1')
  assert.equal(id2, 'ex-sf-2')
  assert.equal(ensureCalls, 1, 'concurrent deliveries on the same session must coalesce into ONE ensureCapabilities call')
  assert.ok(totalElapsed < 110, `concurrent deliveries must share remaining budget (~60ms), not stack 2x waits, got ${Math.round(totalElapsed)}ms`)
  assert.equal(agents.get('gb').followups.length, 2)
  assert.equal(leaseState.active.size, 0)

  // Third delivery while still degraded skips immediately without invoking ensureCapabilities.
  const t3 = performance.now()
  await rt.deliver({
    fromId: 'a',
    toId: 'b',
    sessionId: 'gb',
    roomId: 'r1',
    role: 'room',
    exchangeId: 'ex-sf-3',
    text: 'Concurrent 3 degraded skip',
  })
  assert.ok(performance.now() - t3 < 35, 'degraded single-flight entry must skip immediately')
  assert.equal(ensureCalls, 1)

  // Once the hung single-flight settles, the token is removed and subsequent delivery calls ensureCapabilities fresh.
  hangGate.resolve()
  await delay(25)
  await rt.deliver({
    fromId: 'a',
    toId: 'b',
    sessionId: 'gb',
    roomId: 'r1',
    role: 'room',
    exchangeId: 'ex-sf-4',
    text: 'Post-settle fresh call',
  })
  assert.equal(ensureCalls, 2, 'settling single-flight must clean up token so next delivery runs fresh')

  // Happy-path concurrent coalescing: two simultaneous calls share one fast in-flight promise with zero warnings.
  const happyGate = Promise.withResolvers()
  let happyCalls = 0
  const hHappy = makeHarness('single-flight-happy', {
    ensureCapabilities: async () => {
      happyCalls += 1
      await happyGate.promise
    },
    rt: {
      deliveryCapabilityTimeoutMs: 400,
      deliverySlowLogMs: 400,
    },
  })
  const hp1 = hHappy.rt.deliver({ fromId: 'a', toId: 'b', sessionId: 'gb', roomId: 'r1', role: 'room', exchangeId: 'ex-sf-h1', text: 'H1' })
  const hp2 = hHappy.rt.deliver({ fromId: 'a', toId: 'b', sessionId: 'gb', roomId: 'r1', role: 'room', exchangeId: 'ex-sf-h2', text: 'H2' })
  await delay(20)
  happyGate.resolve()
  await waitWithin(Promise.all([hp1, hp2]), 400, 'happy-path coalesced deliveries must finish cleanly')
  assert.equal(happyCalls, 1, 'happy-path concurrent deliveries must coalesce onto one ensureCapabilities call')
  assert.deepEqual(hHappy.warns, [])
  assert.deepEqual(unhandled, [])
})

test('Issue #3759 (P1-1 lifecycle invalidation): session release, archive, effect dispose, TTL expiry, config change, and map cap all invalidate stale hung entries', async () => {
  const unhandled = trackUnhandledRejections()

  // 1. Session release (`rt.onSessionReleased`) invalidates hung entry.
  {
    let calls = 0
    const { rt } = makeHarness('inv-release', {
      withSessionLifecycle: true,
      ensureCapabilities: () => {
        calls += 1
        return new Promise(() => {})
      },
      rt: { deliveryCapabilityTimeoutMs: 25 },
    })
    await rt.deliver({ fromId: 'a', toId: 'b', sessionId: 'gb', roomId: 'r1', role: 'room', exchangeId: 'ex-rel-1', text: '1' })
    assert.equal(calls, 1)
    await rt.deliver({ fromId: 'a', toId: 'b', sessionId: 'gb', roomId: 'r1', role: 'room', exchangeId: 'ex-rel-2', text: '2' })
    assert.equal(calls, 1, 'still cached before release')
    rt.releaseSession('gb', { force: true })
    await rt.deliver({ fromId: 'a', toId: 'b', sessionId: 'gb', roomId: 'r1', role: 'room', exchangeId: 'ex-rel-3', text: '3' })
    assert.equal(calls, 2, 'session release must invalidate hung capability entry')
  }

  // 2. `workspace/session-archived` invalidates hung entry.
  {
    let calls = 0
    const { rt, emitCtx } = makeHarness('inv-archive', {
      ensureCapabilities: () => {
        calls += 1
        return new Promise(() => {})
      },
      rt: { deliveryCapabilityTimeoutMs: 25 },
    })
    await rt.deliver({ fromId: 'a', toId: 'b', sessionId: 'gb', roomId: 'r1', role: 'room', exchangeId: 'ex-arc-1', text: '1' })
    assert.equal(calls, 1)
    emitCtx('workspace/session-archived', { sessionId: 'gb' })
    await rt.deliver({ fromId: 'a', toId: 'b', sessionId: 'gb', roomId: 'r1', role: 'room', exchangeId: 'ex-arc-2', text: '2' })
    assert.equal(calls, 2, 'workspace/session-archived must invalidate hung capability entry')
  }

  // 3. `ctx.effect` dispose clears `inFlightCapabilities`.
  {
    let calls = 0
    const { rt, disposeEffects } = makeHarness('inv-dispose', {
      ensureCapabilities: () => {
        calls += 1
        return new Promise(() => {})
      },
      rt: { deliveryCapabilityTimeoutMs: 25 },
    })
    await rt.deliver({ fromId: 'a', toId: 'b', sessionId: 'gb', roomId: 'r1', role: 'room', exchangeId: 'ex-disp-1', text: '1' })
    assert.equal(calls, 1)
    disposeEffects()
    await rt.deliver({ fromId: 'a', toId: 'b', sessionId: 'gb', roomId: 'r1', role: 'room', exchangeId: 'ex-disp-2', text: '2' })
    assert.equal(calls, 2, 'effect disposal must clear hung capability entries')
  }

  // 4. TTL expiry invalidates hung entry, and late rejection from the expired promise neither leaks unhandledRejection nor evicts the fresh entry.
  {
    let calls = 0
    const firstGate = Promise.withResolvers()
    const { rt } = makeHarness('inv-ttl', {
      ensureCapabilities: async () => {
        calls += 1
        if (calls === 1) {
          await firstGate.promise
          throw Object.assign(new Error('expired hung promise rejected later'), { code: 'ETIMEDOUT' })
        }
        return new Promise(() => {})
      },
      rt: {
        deliveryCapabilityTimeoutMs: 20,
        dispatchActivationCancelTimeoutMs: 55,
        capabilityEnsureTimeoutMs: 55,
      },
    })
    await rt.deliver({ fromId: 'a', toId: 'b', sessionId: 'gb', roomId: 'r1', role: 'room', exchangeId: 'ex-ttl-1', text: '1' })
    assert.equal(calls, 1)
    await delay(65)
    await rt.deliver({ fromId: 'a', toId: 'b', sessionId: 'gb', roomId: 'r1', role: 'room', exchangeId: 'ex-ttl-2', text: '2' })
    assert.equal(calls, 2, 'TTL expiry must invalidate hung capability entry')
    // Settle the OLD expired promise with a rejection; the new (2nd) entry must remain tracked and zero unhandledRejection may fire.
    firstGate.resolve()
    await delay(25)
    await rt.deliver({ fromId: 'a', toId: 'b', sessionId: 'gb', roomId: 'r1', role: 'room', exchangeId: 'ex-ttl-3', text: '3' })
    assert.equal(calls, 2, 'late settlement of expired entry must not evict replacement entry')
  }

  // 5. Capability / pack / MCP config mutation invalidates hung entry.
  {
    let calls = 0
    const { rt, state } = makeHarness('inv-config', {
      ensureCapabilities: () => {
        calls += 1
        return new Promise(() => {})
      },
      rt: { deliveryCapabilityTimeoutMs: 25 },
    })
    state.bots.b.capabilities = ['slow-mcp']
    state.bots.b.packs = []
    state.capabilities = {
      items: {
        'slow-mcp': {
          name: 'slow-mcp',
          kind: 'mcp',
          transport: 'stdio',
          command: 'node',
          args: ['v1.js'],
          approved: true,
          updatedAt: 1,
        },
      },
    }
    await rt.deliver({ fromId: 'a', toId: 'b', sessionId: 'gb', roomId: 'r1', role: 'room', exchangeId: 'ex-cfg-1', text: '1' })
    assert.equal(calls, 1)
    // Unchanged config skips.
    await rt.deliver({ fromId: 'a', toId: 'b', sessionId: 'gb', roomId: 'r1', role: 'room', exchangeId: 'ex-cfg-2', text: '2' })
    assert.equal(calls, 1)
    // Mutating MCP server config invalidates hung entry.
    state.capabilities.items['slow-mcp'].args = ['v2.js']
    state.capabilities.items['slow-mcp'].updatedAt = 2
    await rt.deliver({ fromId: 'a', toId: 'b', sessionId: 'gb', roomId: 'r1', role: 'room', exchangeId: 'ex-cfg-3', text: '3' })
    assert.equal(calls, 2, 'MCP item config change must invalidate hung capability entry')
    // Mutating attached bot.capabilities also invalidates hung entry.
    state.bots.b.capabilities = ['slow-mcp', 'extra-skill']
    await rt.deliver({ fromId: 'a', toId: 'b', sessionId: 'gb', roomId: 'r1', role: 'room', exchangeId: 'ex-cfg-4', text: '4' })
    assert.equal(calls, 3, 'bot.capabilities change must invalidate hung capability entry')
  }

  // 6. Map size cap (512 entries) evicts oldest hung entry when exceeded.
  {
    const callsBySession = new Map()
    const { rt, agents } = makeHarness('inv-cap', {
      ensureCapabilities: (sid) => {
        callsBySession.set(sid, (callsBySession.get(sid) ?? 0) + 1)
        return new Promise(() => {})
      },
      rt: { deliveryCapabilityTimeoutMs: 5 },
    })
    for (let i = 0; i < 513; i += 1) {
      agents.set(`cap-s-${i}`, makeFakeAgent(`cap-s-${i}`))
    }
    // Insert 512 entries concurrently, then insert the 513th so `cap-s-0` is strictly oldest.
    await rt.deliver({ fromId: 'a', toId: 'b', sessionId: 'cap-s-0', role: 'update', exchangeId: 'ex-cap-0', text: '0' })
    await Promise.all(
      Array.from({ length: 511 }, (_, idx) => {
        const i = idx + 1
        return rt.deliver({ fromId: 'a', toId: 'b', sessionId: `cap-s-${i}`, role: 'update', exchangeId: `ex-cap-${i}`, text: String(i) })
      }),
    )
    await rt.deliver({ fromId: 'a', toId: 'b', sessionId: 'cap-s-512', role: 'update', exchangeId: 'ex-cap-512', text: '512' })
    assert.equal(callsBySession.get('cap-s-0'), 1)
    assert.equal(callsBySession.get('cap-s-512'), 1)
    // Newest entry (cap-s-512) stays cached; oldest entry (cap-s-0) was evicted by the 512 cap.
    await rt.deliver({ fromId: 'a', toId: 'b', sessionId: 'cap-s-512', role: 'update', exchangeId: 'ex-cap-512-b', text: '512b' })
    assert.equal(callsBySession.get('cap-s-512'), 1, 'newest entry must remain cached within cap')
    await rt.deliver({ fromId: 'a', toId: 'b', sessionId: 'cap-s-0', role: 'update', exchangeId: 'ex-cap-0-b', text: '0b' })
    assert.equal(callsBySession.get('cap-s-0'), 2, 'oldest entry must be evicted once map exceeds 512 cap')
  }

  assert.deepEqual(unhandled, [])
})

test('Issue #3759 (P2-1 outer wake: false bound): custom hanging rt.dispatchNote times out with structured observability and contains late rejection', async () => {
  const unhandled = trackUnhandledRejections()
  const noteGate = Promise.withResolvers()
  const { rt, warns } = makeHarness('outer-dispatch-note-hang', {
    rt: {
      dispatchActivationTimeoutMs: 25,
      dispatchFlushTimeoutMs: 25,
      dispatchNote: async () => {
        await noteGate.promise
        throw Object.assign(
          new Error('custom dispatchNote secret sk-testouter999888 PRIVATE_OUTER_NOTE_BODY'),
          { code: 'EPIPE' },
        )
      },
    },
  })

  await assert.rejects(
    () => waitWithin(
      rt.deliver({
        fromId: 'a',
        toId: 'b',
        sessionId: 'dm-b',
        role: 'note',
        wake: false,
        exchangeId: 'ex-outer-note-hang',
        text: 'OUTER_SECRET_BODY_DO_NOT_LOG',
      }),
      500,
      'custom hanging dispatchNote must be bounded by outer stage timeout',
    ),
    (err) => {
      assert.equal(err.code, 'coordination/dispatch-timeout')
      assert.equal(err.stage, 'dispatch note')
      assert.equal(err.delivered, false)
      return true
    },
  )

  // Pair ledger must not mark an unconfirmed timed-out note as delivered.
  assert.equal(rt.exchangesOf('a', 'b').length, 0)
  assert.ok(
    warns.some(line =>
      line.includes('stage=dispatch note')
      && line.includes('sessionId=dm-b')
      && line.includes('messageId=ex-outer-note-hang')
      && line.includes('wake=false')),
    `expected structured dispatch note timeout warning, got:\n${warns.join('\n')}`,
  )
  assert.ok(
    warns.some(line =>
      line.includes('delivery dispatch stages')
      && line.includes('messageId=ex-outer-note-hang')
      && line.includes('timedOut=dispatch note')),
    `expected stage breakdown log with timedOut=dispatch note, got:\n${warns.join('\n')}`,
  )

  noteGate.resolve()
  await delay(40)
  assert.deepEqual(unhandled, [], 'late rejection from timed-out custom dispatchNote must never be unhandled')
  assert.ok(
    warns.some(line =>
      line.includes('background delivery stage failed')
      && line.includes('stage=dispatch note')
      && line.includes('messageId=ex-outer-note-hang')
      && line.includes('errorCode=EPIPE')),
    `expected structured errorCode=EPIPE late rejection warning, got:\n${warns.join('\n')}`,
  )
  for (const line of warns) {
    assert.equal(line.includes('OUTER_SECRET_BODY_DO_NOT_LOG'), false)
    assert.equal(line.includes('sk-testouter999888'), false)
    assert.equal(line.includes('PRIVATE_OUTER_NOTE_BODY'), false)
  }
})

test('Issue #3759 (P2-3 stage attribution): slow resolveAgent runs before ensureCapabilities and does not falsely degrade capabilities', async () => {
  const unhandled = trackUnhandledRejections()
  const order = []
  const { rt, agents, warns } = makeHarness('stage-order-attribution', {
    resolveAgent: async (id) => {
      order.push('resolveAgent')
      await delay(55)
      return agents.get(id)
    },
    ensureCapabilities: async () => {
      order.push('ensureCapabilities')
      await delay(2)
    },
    rt: {
      deliveryCapabilityTimeoutMs: 25,
      dispatchActivationTimeoutMs: 300,
      deliverySlowLogMs: 40,
    },
  })

  await rt.deliver({
    fromId: 'a',
    toId: 'b',
    sessionId: 'dm-b',
    role: 'request',
    exchangeId: 'ex-order-ok',
    text: 'Slow cold resume, fast capabilities',
  })
  assert.deepEqual(order, ['resolveAgent', 'ensureCapabilities'])
  assert.equal(warns.some(line => line.includes('stage=capabilities')), false, 'slow resolveAgent must never falsely degrade capabilities')
  const stageLog = warns.find(line => line.includes('delivery dispatch stages') && line.includes('ex-order-ok'))
  assert.ok(stageLog, `expected slow stage breakdown log, got:\n${warns.join('\n')}`)
  assert.equal(stageLog.includes('timedOut='), false)
  const resolveMatch = /resolveAgentMs=(\d+)/.exec(stageLog)
  const capMatch = /capabilitiesMs=(\d+)/.exec(stageLog)
  assert.ok(resolveMatch && Number(resolveMatch[1]) >= 40, `expected resolveAgentMs >= 40 in ${stageLog}`)
  assert.ok(capMatch && Number(capMatch[1]) < 25, `expected small capabilitiesMs in ${stageLog}`)

  // When resolveAgent fails, ensureCapabilities is not invoked at all.
  let capCallsOnFail = 0
  const hFail = makeHarness('stage-order-resolve-fail', {
    resolveAgent: async () => {
      throw Object.assign(new Error('missing'), { code: 'session/not-found' })
    },
    ensureCapabilities: async () => {
      capCallsOnFail += 1
    },
  })
  await assert.rejects(
    () => hFail.rt.deliver({ fromId: 'a', toId: 'b', sessionId: 'dm-b', role: 'request', exchangeId: 'ex-order-fail', text: 'Fail' }),
    err => err?.code === 'session/not-found' && err?.delivered === false,
  )
  assert.equal(capCallsOnFail, 0, 'failed resolveAgent must not call ensureCapabilities')
  assert.deepEqual(unhandled, [])
})

test('shared dispatch-stage primitive handles fast path, sync throws, strict/degrade timeouts, late settle/rejection, and formatting', async () => {
  const unhandled = trackUnhandledRejections()

  assert.equal(positiveTimeoutMs(50, 3000), 50)
  assert.equal(positiveTimeoutMs(0.2, 3000), 1)
  assert.equal(positiveTimeoutMs(0, 3000), 3000)
  assert.equal(positiveTimeoutMs(-10, 3000), 3000)
  assert.equal(positiveTimeoutMs(Number.NaN, 3000), 3000)
  assert.equal(positiveTimeoutMs(Number.POSITIVE_INFINITY, 3000), 3000)

  const timeoutErr = dispatchStageTimeout('capabilities', 's1', 42)
  assert.equal(timeoutErr.code, 'coordination/dispatch-timeout')
  assert.equal(timeoutErr.stage, 'capabilities')
  assert.equal(timeoutErr.sessionId, 's1')
  assert.equal(timeoutErr.timeoutMs, 42)

  assert.equal(
    formatDispatchTimings({ leaseMs: 1.4, capabilitiesMs: 52.6, resolveAgentMs: 0, injectMs: undefined, flushMs: -2 }),
    'leaseMs=1 capabilitiesMs=53 resolveAgentMs=0 injectMs=n/a flushMs=0',
  )

  assert.equal(safeDispatchErrorCode(Object.assign(new Error('secret body'), { code: 'ECONNRESET' })), 'ECONNRESET')
  assert.equal(safeDispatchErrorCode(Object.assign(new Error('secret body'), { code: 'session/activation-timeout' })), 'session/activation-timeout')
  assert.equal(safeDispatchErrorCode(Object.assign(new TypeError('secret body'), { code: 'noisy message with spaces' })), 'TypeError')
  assert.equal(safeDispatchErrorCode(new RangeError('secret body')), 'RangeError')
  assert.equal(safeDispatchErrorCode(new Error('secret body')), 'Error')
  assert.equal(safeDispatchErrorCode('raw string body'), 'Error')
  assert.equal(safeDispatchErrorCode(null), 'Error')

  // Fast resolve + onComplete
  let fastMeta
  const val = await boundedDispatchStage(() => Promise.resolve('ok'), 'fast', 's1', 500, {
    onComplete: (meta) => { fastMeta = meta },
  })
  assert.equal(val, 'ok')
  assert.equal(fastMeta.timedOut, false)
  assert.equal(typeof fastMeta.elapsedMs, 'number')

  // Synchronous throw inside thunk
  let syncMeta
  await assert.rejects(
    () => boundedDispatchStage(() => { throw new Error('sync fail') }, 'sync', 's1', 500, {
      onComplete: (meta) => { syncMeta = meta },
    }),
    /sync fail/,
  )
  assert.equal(syncMeta.timedOut, false)

  // Degrade on timeout with late resolution
  const lateOk = Promise.withResolvers()
  let lateSettledMeta
  const degraded = await boundedDispatchStage(() => lateOk.promise, 'capabilities', 's1', 25, {
    degradeOnTimeout: true,
    onLateSettle: (meta) => { lateSettledMeta = meta },
  })
  assert.equal(degraded, undefined)
  lateOk.resolve('done later')
  await delay(20)
  assert.equal(lateSettledMeta?.rejected, false)

  // Strict timeout with late rejection caught cleanly
  const lateErr = Promise.withResolvers()
  let caughtLateErr
  let lateErrSettled
  await assert.rejects(
    () => boundedDispatchStage(() => lateErr.promise, 'session activation', 's1', 25, {
      onLateRejection: (err) => { caughtLateErr = err },
      onLateSettle: (meta) => { lateErrSettled = meta },
    }),
    err => err?.code === 'coordination/dispatch-timeout' && err?.stage === 'session activation',
  )
  lateErr.reject(new Error('late boom'))
  await delay(20)
  assert.equal(caughtLateErr?.message, 'late boom')
  assert.equal(lateErrSettled?.rejected, true)

  // Non-positive timeoutMs passes through without timing out
  const unbounded = await boundedDispatchStage(async () => { await delay(15); return 7 }, 'unbounded', 's1', 0)
  assert.equal(unbounded, 7)

  assert.deepEqual(unhandled, [])
})
