import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { install as installApprovals } from '../src/host/approvals.js'
import { install as installBotTasks } from '../src/host/bot-tasks.js'
import { VAULT_SHELL_TOOL } from '../src/host/constants.js'
import { install as installCoordDb } from '../src/host/coordination-db.js'
import { ESCALATION } from '../src/host/extra-folders.js'
import { install as installInbox } from '../src/host/inbox.js'
import { install as installStore } from '../src/host/store.js'
import { foregroundApprovalsOf } from '../src/client/approval-match.js'
import { roomApprovals } from '../src/client/member-model.js'

const tick = () => new Promise(resolve => setImmediate(resolve))
const ticks = async (n = 6) => { for (let i = 0; i < n; i += 1) await tick() }

function makeHarness(t, { team, withBotTasks = false, extraRt = {}, services = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dsb-4119-'))
  const home = join(root, 'bot')
  const dshHome = join(root, 'dsh')
  mkdirSync(home, { recursive: true })
  mkdirSync(dshHome, { recursive: true })
  const statePath = join(home, 'state.json')
  if (team !== undefined) {
    writeFileSync(statePath, JSON.stringify({
      version: 1,
      revision: 1,
      mainBotIds: [],
      bots: {},
      rooms: {},
      agents: {},
      exchanges: [],
      exchangeTurns: {},
      questions: {},
      views: {},
      switching: {},
      prefs: {},
      ...team,
    }, null, 2))
  }

  const listeners = new Map()
  const disposers = []
  const warnings = []
  const runChain = (name, arg, terminal = async () => 'unavailable') => {
    const list = listeners.get(name) ?? []
    let index = 0
    const next = () => {
      const fn = list[index++]
      return fn ? fn(arg, next) : terminal()
    }
    return Promise.resolve().then(next)
  }

  const ctx = {
    logger: { warn: (...args) => warnings.push(args.join(' ')), info() {} },
    get: name => services[name],
    on(name, fn, opts) {
      const prev = listeners.get(name) ?? []
      listeners.set(name, opts?.prepend ? [fn, ...prev] : [...prev, fn])
      return () => {}
    },
    effect(fn) { disposers.push(fn()) },
  }

  const rt = {
    ctx,
    home,
    dshHome,
    statePath,
    config: {},
    teamTools: [],
    live: new Map(),
    warn: (...args) => warnings.push(args.join(' ')),
    autoRoomName: () => 'Group',
    retitleRoom: async () => {},
    callDetail: () => ({}),
    redactGroupVault: (_sid, value) => value,
    keepGroupLine: (_roomId, line) => line,
    sessionOfRoom: room => room?.sessionId ?? room?.id,
    resolveAgent: async () => undefined,
    ...extraRt,
  }

  installStore(rt)
  installCoordDb(rt)
  if (withBotTasks) installBotTasks(rt)
  const beforeApprovals = disposers.length
  installApprovals(rt)
  const approvalDisposers = disposers.slice(beforeApprovals)
  installInbox(rt)

  t.after(() => {
    for (const fn of disposers) {
      try { fn?.() } catch {}
    }
    const db = rt.existingCoordDb?.()
    db?.close?.()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })

  const ask = (request, next = async () => 'unavailable') => runChain('approval/request', request, next)
  const preExecute = exec => runChain('tools/pre-execute', exec, async () => ({ kind: 'allow' }))
  const disposeApprovals = () => {
    for (const fn of approvalDisposers) fn?.()
  }

  return { rt, ctx, listeners, warnings, ask, preExecute, disposeApprovals }
}

const agentOf = (id, header = {}) => ({ id, session: { id, header: { id, ...header } } })

test('claims delegate_work approvals from pastOwners segments and retired tasks across restart', async (t) => {
  const { rt, ask } = makeHarness(t, {
    withBotTasks: true,
    team: {
      mainBotIds: ['b1'],
      bots: {
        b1: {
          id: 'b1',
          sessionId: 'b1-current',
          name: 'Chief',
          role: 'Ops',
          instructions: '',
          createdAt: 1,
          segments: [{ sessionId: 'b1-old-seg', endedAt: 100 }],
          tasks: [
            { id: 'task-active', sessionId: 'b1-task-retired-on-boot', status: 'running', title: 'Nightly sync' },
            { id: 'task-done', sessionId: 'b1-task-settled', status: 'stopped', title: 'Earlier sync' },
          ],
        },
      },
    },
  })

  await rt.load()
  const retired = await rt.reconcileTasksAfterRestart()
  assert.equal(retired.retiredStateTasks, 1)
  assert.equal(rt.chatOwners.has('b1-old-seg'), false)
  assert.equal(rt.chatOwners.has('b1-task-retired-on-boot'), false)
  assert.equal(rt.taskOwners.has('b1-task-retired-on-boot'), false)
  assert.equal(rt.pastOwners.get('b1-task-retired-on-boot')?.botId, 'b1')

  for (const sid of ['b1-old-seg', 'b1-task-retired-on-boot', 'b1-task-settled']) {
    let nextCalls = 0
    const pending = ask(
      { agent: agentOf(sid), toolName: 'delegate_work', callId: `call-${sid}`, reason: 'Delegate follow-up' },
      async () => { nextCalls += 1; return 'unavailable' },
    )
    await ticks()

    assert.equal(nextCalls, 0, `${sid} should be owned by DS Bot without racing DSH fallback`)
    const list = rt.approvalsView()
    assert.equal(list.length, 1)
    assert.equal(list[0].botId, 'b1')
    assert.equal(list[0].sessionId, sid)
    assert.equal(list[0].tool, 'delegate_work')
    assert.equal(list[0].answerable, true)
    assert.equal('archived' in list[0], false)

    const inbox = rt.inboxView()
    assert.equal(inbox.counts.decide, 1)
    assert.equal(inbox.items[0].kind, 'approval')
    assert.equal(inbox.items[0].ref, list[0].id)
    assert.equal(inbox.items[0].botId, 'b1')

    const expectedTaskId = sid === 'b1-task-retired-on-boot' ? 'task-active' : (sid === 'b1-task-settled' ? 'task-done' : undefined)
    assert.equal(list[0].taskId, expectedTaskId)
    assert.equal(inbox.items[0].taskId, expectedTaskId)

    const tail = foregroundApprovalsOf(list, 'b1', 'b1-current')
    assert.deepEqual(tail.map(entry => entry.id), expectedTaskId === undefined ? [list[0].id] : [])

    rt.answerApproval(list[0].id, 'allow')
    assert.equal(await pending, 'allowed-once')
    assert.equal(rt.approvalsView().length, 0)
  }
})

test('routes pastOwners group member segments to group approvals and redacts vault shell', async (t) => {
  const { rt, ask } = makeHarness(t, {
    team: {
      bots: {
        b1: { id: 'b1', sessionId: 'b1', name: 'Chief', role: 'Ops', instructions: '', createdAt: 1 },
      },
      rooms: {
        r1: {
          id: 'r1',
          sessionId: 'r1-relay',
          name: 'Eng',
          members: ['b1'],
          sessions: { b1: 'g-b1-cur' },
          segments: { b1: [{ sessionId: 'g-b1-old', endedAt: 50 }] },
        },
      },
    },
  })
  await rt.load()

  let nextCalls = 0
  const pending = ask(
    { agent: agentOf('g-b1-old'), toolName: VAULT_SHELL_TOOL, callId: 'c-vault', reason: 'secret-token-leak' },
    async () => { nextCalls += 1; return 'unavailable' },
  )
  await ticks()

  assert.equal(nextCalls, 0)
  const list = rt.approvalsView()
  assert.equal(list.length, 1)
  assert.equal(list[0].botId, 'b1')
  assert.equal(list[0].roomId, 'r1')
  assert.equal(list[0].reason, 'Run a vault command with approval.')
  assert.equal(foregroundApprovalsOf(list, 'b1', 'b1').length, 0)

  const grouped = roomApprovals(
    { id: 'r1', members: ['b1'] },
    { approvals: list },
    { asks: {} },
    { byId: { b1: { id: 'b1', name: 'Chief' } } },
  )
  assert.deepEqual(grouped.map(item => item.id), [list[0].id])

  const inbox = rt.inboxView()
  assert.equal(inbox.items.length, 1)
  assert.equal(inbox.items[0].roomId, 'r1')
  assert.equal(inbox.items[0].botId, 'b1')

  rt.answerApproval(list[0].id, 'reject')
  assert.equal(await pending, 'rejected')
})

test('claims state.switching DM and group sessions, keeps live ownership precedence, and ignores prototype keys', async (t) => {
  const { rt, ask } = makeHarness(t, {
    team: {
      bots: {
        b1: { id: 'b1', sessionId: 'b1-live', name: 'Chief', role: 'Ops', instructions: '', createdAt: 1 },
      },
      rooms: {
        r1: { id: 'r1', sessionId: 'r1', name: 'Eng', members: ['b1'], sessions: {} },
      },
      switching: {
        'b1-live': { botId: 'b1', since: 10 },
        'b1-sw': { botId: 'b1', missing: true, since: 10 },
        'g-sw': { botId: 'b1', roomId: 'r1', since: 20 },
      },
    },
  })
  await rt.load()

  let swNext = 0
  const dmPending = ask(
    { agent: agentOf('b1-sw'), toolName: 'delegate_work', callId: 'c-sw', reason: 'Switch in flight' },
    async () => { swNext += 1; return 'unavailable' },
  )
  const groupPending = ask(
    { agent: agentOf('g-sw'), toolName: 'delegate_work', callId: 'c-gsw', reason: 'Group switch in flight' },
    async () => { swNext += 1; return 'unavailable' },
  )
  await ticks()
  assert.equal(swNext, 0)
  const entries = rt.approvalsView()
  assert.equal(entries.length, 2)
  assert.equal(entries.find(e => e.sessionId === 'b1-sw')?.roomId, undefined)
  assert.equal(entries.find(e => e.sessionId === 'g-sw')?.roomId, 'r1')
  for (const entry of entries) rt.answerApproval(entry.id, 'allow')
  assert.deepEqual(await Promise.all([dmPending, groupPending]), ['allowed-once', 'allowed-once'])

  // Pre-commit switching entry still in chatOwners keeps live behavior (calls next).
  let liveNext = 0
  const livePending = ask(
    { agent: agentOf('b1-live'), toolName: 'bash', callId: 'c-live', reason: 'Live during pre-commit' },
    async () => { liveNext += 1; return 'rejected' },
  )
  assert.equal(await livePending, 'rejected')
  assert.equal(liveNext, 1)

  // Prototype keys on state.switching must never be treated as owned sessions.
  let protoNext = 0
  assert.equal(
    await ask(
      { agent: agentOf('constructor'), toolName: 'bash', callId: 'c-proto', reason: 'Proto key' },
      async () => { protoNext += 1; return 'unavailable' },
    ),
    'unavailable',
  )
  assert.equal(protoNext, 1)
  assert.equal(rt.approvalsView().length, 0)
})

test('claims subagent of archived/unresolvable pastOwners parent without closing on unavailable next', async (t) => {
  const headers = {
    'sub-mid': { id: 'sub-mid', origin: 'subagent', parentSession: 'b1-old' },
  }
  const { rt, ask } = makeHarness(t, {
    team: {
      bots: {
        b1: {
          id: 'b1',
          sessionId: 'b1-cur',
          name: 'Chief',
          role: 'Ops',
          instructions: '',
          createdAt: 1,
          segments: [{ sessionId: 'b1-old', endedAt: 10 }],
        },
      },
    },
    extraRt: {
      readSessionHeader: async id => headers[id],
      resolveAgent: async () => { throw new Error('archived parent cannot be resolved') },
    },
  })
  await rt.load()

  let nextCalls = 0
  const directChild = agentOf('sub-1', { origin: 'subagent', parentSession: 'b1-old' })
  const nestedChild = agentOf('sub-2', { origin: 'subagent', parentSession: 'sub-mid' })
  const p1 = ask(
    { agent: directChild, toolName: 'delegate_work', callId: 'c-sub1', reason: 'Subagent of old segment' },
    async () => { nextCalls += 1; return 'unavailable' },
  )
  const p2 = ask(
    { agent: nestedChild, toolName: 'delegate_work', callId: 'c-sub2', reason: 'Nested subagent of old segment' },
    async () => { nextCalls += 1; return 'unavailable' },
  )
  await ticks()

  assert.equal(nextCalls, 0)
  const list = rt.approvalsView()
  assert.equal(list.length, 2)
  for (const entry of list) {
    assert.equal(entry.botId, 'b1')
    assert.equal(entry.ownerSessionId, 'b1-old')
    assert.equal(entry.answerable, true)
    rt.answerApproval(entry.id, 'allow')
  }
  assert.deepEqual(await Promise.all([p1, p2]), ['allowed-once', 'allowed-once'])

  // Live own-chat subagent still fails closed when the downstream host returns unavailable.
  let liveChildNext = 0
  const liveChild = agentOf('sub-live', { origin: 'subagent', parentSession: 'b1-cur' })
  assert.equal(
    await ask(
      { agent: liveChild, toolName: 'bash', callId: 'c-live-sub', reason: 'Live subagent' },
      async () => { liveChildNext += 1; return 'unavailable' },
    ),
    'unavailable',
  )
  assert.equal(liveChildNext, 1)
  assert.equal(rt.approvalsView().length, 0)
})

test('waits for rt.load() during cold start for approval/request and requestLocalApproval, and honors abort/rejection', async (t) => {
  const { rt, ask } = makeHarness(t, {
    team: {
      bots: {
        b1: {
          id: 'b1',
          sessionId: 'b1-cur',
          name: 'Chief',
          role: 'Ops',
          instructions: '',
          createdAt: 1,
          segments: [{ sessionId: 'b1-old', endedAt: 10 }],
        },
      },
    },
    extraRt: {
      isFullAccessSession: () => true,
    },
  })

  const origLoad = rt.load
  let releaseLoad
  const gate = new Promise(resolve => { releaseLoad = resolve })
  rt.load = async () => {
    await gate
    return origLoad()
  }
  assert.equal(rt.hasLoaded(), false)

  let ownedNext = 0
  const owned = ask(
    { agent: agentOf('b1-old'), toolName: 'delegate_work', callId: 'c-cold', reason: 'Cold start' },
    async () => { ownedNext += 1; return 'unavailable' },
  )
  const coldChild = ask(
    { agent: agentOf('sub-cold', { origin: 'subagent', parentSession: 'b1-old' }), toolName: 'delegate_work', callId: 'c-cold-sub', reason: 'Cold subagent' },
    async () => { ownedNext += 1; return 'unavailable' },
  )
  const coldLocal = rt.requestActionApproval(
    { agent: agentOf('b1-old'), toolName: 'schedule_script', callId: 'c-cold-local', reason: 'Mandatory cold local' },
    { kind: 'script-schedule' },
  )
  let foreignNext = 0
  const foreign = ask(
    { agent: agentOf('stranger'), toolName: 'bash', callId: 'c-stranger', reason: 'Foreign' },
    async () => { foreignNext += 1; return 'unavailable' },
  )
  const abortController = new AbortController()
  let abortedNext = 0
  const aborted = ask(
    { agent: agentOf('b1-old'), toolName: 'bash', callId: 'c-abort', reason: 'Abort while loading', signal: abortController.signal },
    async () => { abortedNext += 1; return 'unavailable' },
  )

  await ticks()
  assert.equal(ownedNext, 0)
  assert.equal(foreignNext, 0)
  assert.equal(rt.approvalsView().length, 0)

  abortController.abort()
  assert.equal(await aborted, 'cancelled')
  assert.equal(abortedNext, 0)

  releaseLoad()
  assert.equal(await foreign, 'unavailable')
  assert.equal(foreignNext, 1)
  await ticks()

  assert.equal(ownedNext, 0)
  const list = rt.approvalsView()
  assert.equal(list.length, 3)
  assert.deepEqual(list.map(e => e.sessionId).sort(), ['b1-old', 'b1-old', 'sub-cold'])
  for (const entry of list) rt.answerApproval(entry.id, 'allow')
  assert.deepEqual(await Promise.all([owned, coldChild, coldLocal]), ['allowed-once', 'allowed-once', 'allowed-once'])

  // A rejecting cold-start load warns and falls through cleanly to next().
  const failing = makeHarness(t)
  failing.rt.load = async () => { throw new Error('disk unavailable') }
  let failNext = 0
  assert.equal(
    await failing.ask(
      { agent: agentOf('b1-old'), toolName: 'bash', callId: 'c-fail', reason: 'Load failure' },
      async () => { failNext += 1; return 'unavailable' },
    ),
    'unavailable',
  )
  assert.equal(failNext, 1)
  assert.ok(failing.warnings.some(msg => msg.includes('disk unavailable')))
})

test('ignores pure room parts, deleted bots, foreign sessions, user forks, and post-shutdown cold-start arrivals', async (t) => {
  const { rt, ask, disposeApprovals } = makeHarness(t, {
    team: {
      bots: {
        b1: {
          id: 'b1',
          sessionId: 'b1-cur',
          name: 'Chief',
          role: 'Ops',
          instructions: '',
          createdAt: 1,
          segments: [{ sessionId: 'b1-old', endedAt: 10 }],
        },
      },
      rooms: {
        r1: {
          id: 'r1',
          sessionId: 'r1-cur',
          name: 'Eng',
          members: ['b1'],
          parts: [{ sessionId: 'r1-old-part', endedAt: 10 }],
        },
      },
      switching: {
        // Unrelated switching entry for a pure room part must not override pastOwners.
        'r1-old-part': { botId: 'b1', roomId: 'r1', since: 10 },
        'r1-sw-part': { roomId: 'r1', since: 11 },
        'ghost-sw': { botId: 'deleted-bot', since: 12 },
      },
    },
  })
  await rt.load()
  rt.pastOwners.set('ghost-past', { botId: 'deleted-bot' })

  const cases = [
    agentOf('r1-old-part'),
    agentOf('r1-sw-part'),
    agentOf('ghost-sw'),
    agentOf('ghost-past'),
    agentOf('unowned-session'),
    agentOf('user-fork', { origin: 'user', parentSession: 'b1-old' }),
  ]
  for (const agent of cases) {
    let nextCalls = 0
    const outcome = await ask(
      { agent, toolName: 'bash', callId: `c-${agent.id}`, reason: 'Should fall through' },
      async () => { nextCalls += 1; return 'unavailable' },
    )
    assert.equal(outcome, 'unavailable', `${agent.id} must fall through`)
    assert.equal(nextCalls, 1)
  }
  assert.equal(rt.approvalsView().length, 0)

  // Disposal while waiting for rt.load() cancels without inserting a pending entry.
  const shutting = makeHarness(t, {
    team: {
      bots: { b1: { id: 'b1', sessionId: 'b1-cur', name: 'Chief', role: 'Ops', instructions: '', createdAt: 1, segments: [{ sessionId: 'b1-old', endedAt: 10 }] } },
    },
  })
  const origLoad = shutting.rt.load
  let release
  const gate = new Promise(resolve => { release = resolve })
  shutting.rt.load = async () => { await gate; return origLoad() }
  const inFlight = shutting.ask({ agent: agentOf('b1-old'), toolName: 'bash', callId: 'c-shut', reason: 'Shutdown race' })
  await ticks()
  shutting.disposeApprovals()
  release()
  assert.equal(await inFlight, 'cancelled')
  assert.equal(shutting.rt.approvalsView().length, 0)
  disposeApprovals()
})

test('blocks alwaysAllow, skips stale auto-review, and isolates coordDb foreground work for pastOwners', async (t) => {
  let resolvableCalls = 0
  let reviewModelCalls = 0
  const { rt, ask, preExecute, ctx } = makeHarness(t, {
    team: {
      bots: {
        b1: {
          id: 'b1',
          sessionId: 'b1-cur',
          name: 'Chief',
          role: 'Ops',
          permission: 'review',
          instructions: '',
          createdAt: 1,
          segments: [{ sessionId: 'b1-old', endedAt: 10 }],
        },
      },
    },
    extraRt: {
      resolvableExtraDirs: async () => { resolvableCalls += 1; return ['/tmp/external'] },
      prepareGrantExtraDirs: async () => { throw new Error('must not be called') },
      defaultBotModel: async () => { reviewModelCalls += 1; return 'mock/review' },
    },
  })
  ctx.llm = {
    listConfigurableProviders: () => [{ provider: 'mock' }],
    async *stream() { reviewModelCalls += 1; yield { type: 'finish', reason: { kind: 'stop' } } },
  }
  await rt.load()

  const db = rt.coordDb
  const fg = db.ensureForegroundWork({ botId: 'b1', sessionId: 'b1-cur' }).work

  const oldAgent = agentOf('b1-old')
  await preExecute({
    agent: oldAgent,
    callId: 'c-write',
    name: 'write',
    arguments: { file_path: '/tmp/external/a.txt', content: 'hi', sandbox_permissions: 'danger-full-access' },
  })
  const pending = ask({
    agent: oldAgent,
    toolName: 'write',
    callId: 'c-write',
    reason: `${ESCALATION} write outside workspace`,
  })
  await ticks()

  const entry = rt.approvalsView()[0]
  assert.ok(entry)
  assert.equal(entry.review, undefined, 'archived segment must not run automatic review on stale context')
  assert.equal(entry.alwaysAllow, undefined, 'archived segment must remain strictly one-time')
  assert.equal(resolvableCalls, 0)
  assert.equal(reviewModelCalls, 0)
  assert.throws(() => rt.answerApproval(entry.id, 'always'), { code: 'bot/refused' })

  // Newer foreground work bound to b1-cur must not acquire a blocking wait from b1-old.
  assert.equal(db.listWaits({ workId: fg.workId, kind: 'approval', status: 'open' }).length, 0)
  assert.equal(db.getForegroundWork('b1').sessionId, 'b1-cur')

  rt.answerApproval(entry.id, 'allow')
  assert.equal(await pending, 'allowed-once')

  // TOCTOU: live during preExecute, then rotated to pastOwners before approval/request still withholds alwaysAllow.
  const curAgent = agentOf('b1-cur')
  rt.botOf('b1').permission = 'workspace-write'
  await preExecute({
    agent: curAgent,
    callId: 'c-toctou',
    name: 'write',
    arguments: { file_path: '/tmp/external/b.txt', content: 'hi', sandbox_permissions: 'danger-full-access' },
  })
  rt.chatOwners.delete('b1-cur')
  rt.pastOwners.set('b1-cur', { botId: 'b1' })
  const toctouPending = ask({
    agent: curAgent,
    toolName: 'write',
    callId: 'c-toctou',
    reason: `${ESCALATION} write after rollover`,
  })
  await ticks()
  const toctouEntry = rt.approvalsView()[0]
  assert.ok(toctouEntry)
  assert.equal(toctouEntry.alwaysAllow, undefined)
  assert.equal(resolvableCalls, 0)
  rt.answerApproval(toctouEntry.id, 'reject')
  assert.equal(await toctouPending, 'rejected')

  // Without an existing foreground row, an archived segment does not create fg:b2 pinned to b2-old.
  const noFg = makeHarness(t, {
    team: {
      bots: {
        b2: {
          id: 'b2',
          sessionId: 'b2-cur',
          name: 'Worker',
          role: 'Ops',
          instructions: '',
          createdAt: 1,
          segments: [{ sessionId: 'b2-old', endedAt: 10 }, { sessionId: 'b2-bound', endedAt: 20 }],
        },
      },
    },
  })
  await noFg.rt.load()
  const pNoFg = noFg.ask({ agent: agentOf('b2-old'), toolName: 'delegate_work', callId: 'c-nofg', reason: 'No fg row' })
  await ticks()
  assert.equal(noFg.rt.coordDb.getForegroundWork('b2'), undefined)
  noFg.rt.answerApproval(noFg.rt.approvalsView()[0].id, 'allow')
  assert.equal(await pNoFg, 'allowed-once')

  // When a non-terminal work is directly bound to the archived session, its wait is still recorded and settled.
  const boundWork = noFg.rt.coordDb.ensureForegroundWork({ botId: 'b2', sessionId: 'b2-bound' }).work
  const pBound = noFg.ask({ agent: agentOf('b2-bound'), toolName: 'delegate_work', callId: 'c-bound', reason: 'Bound work' })
  await ticks()
  assert.equal(noFg.rt.coordDb.listWaits({ workId: boundWork.workId, kind: 'approval', status: 'open' }).length, 1)
  noFg.rt.answerApproval(noFg.rt.approvalsView()[0].id, 'allow')
  assert.equal(await pBound, 'allowed-once')
  assert.equal(noFg.rt.coordDb.listWaits({ workId: boundWork.workId, kind: 'approval', status: 'open' }).length, 0)
})

test('preserves retired group taskId without yielding live group turns and isolates archived alwaysAllow async TOCTOU', async (t) => {
  const yielded = []
  let resolveDirs
  const { rt, ask, preExecute } = makeHarness(t, {
    withBotTasks: true,
    team: {
      bots: {
        b1: {
          id: 'b1',
          sessionId: 'b1-cur',
          name: 'Chief',
          role: 'Ops',
          instructions: '',
          createdAt: 1,
          tasks: [
            { id: 'task-grp', title: 'Group task', sessionId: 'b1-task-grp', roomId: 'r1', status: 'stopped', finishedAt: 50, updatedAt: 50 },
          ],
        },
      },
      rooms: {
        r1: { id: 'r1', sessionId: 'r1-relay', name: 'Eng', members: ['b1'], sessions: { b1: 'g-b1-live' } },
      },
    },
    extraRt: {
      yieldRoomTurn: (sid) => { yielded.push(sid) },
      resolvableExtraDirs: () => new Promise((resolve) => { resolveDirs = resolve }),
    },
  })
  await rt.load()

  const pendingTask = ask({ agent: agentOf('b1-task-grp'), toolName: 'delegate_work', callId: 'c-grp-task', reason: 'Retired group task' })
  await ticks()
  const [taskEntry] = rt.approvalsView()
  assert.equal(taskEntry.taskId, 'task-grp')
  assert.equal(taskEntry.taskTitle, 'Group task')
  assert.equal(taskEntry.roomId, 'r1')
  assert.deepEqual(yielded, ['b1-task-grp'])
  assert.equal(foregroundApprovalsOf(rt.approvalsView(), 'b1', 'b1-cur').length, 0)
  rt.answerApproval(taskEntry.id, 'allow')
  assert.equal(await pendingTask, 'allowed-once')

  // Async TOCTOU: session rolls over while resolvableExtraDirs is still in flight.
  const liveAgent = agentOf('b1-cur')
  await preExecute({ agent: liveAgent, name: 'write', callId: 'c-async-toctou', arguments: { path: '/tmp/a', sandbox_permissions: 'require_escalated' } })
  const pendingAsync = ask({ agent: liveAgent, toolName: 'write', callId: 'c-async-toctou', reason: `${ESCALATION} async rollover` })
  await ticks()
  assert.equal(typeof resolveDirs, 'function')
  rt.chatOwners.delete('b1-cur')
  rt.pastOwners.set('b1-cur', { botId: 'b1' })
  resolveDirs(['/tmp'])
  await ticks()
  const [asyncEntry] = rt.approvalsView()
  assert.equal(asyncEntry.alwaysAllow, undefined)
  rt.answerApproval(asyncEntry.id, 'reject')
  assert.equal(await pendingAsync, 'rejected')
})

test('live group API run ignores archived group segment approvals while still waiting on live group approvals', async (t) => {
  const { createRunCoordinator } = await import('../src/host/api/runs.js')
  let sentRequestId
  const { rt, ask, listeners } = makeHarness(t, {
    team: {
      bots: {
        b1: { id: 'b1', sessionId: 'b1-cur', name: 'Chief', role: 'Ops', instructions: '', createdAt: 1 },
      },
      rooms: {
        r1: {
          id: 'r1',
          sessionId: 'r1-relay',
          name: 'Eng',
          members: ['b1'],
          sessions: { b1: 'g-b1-live' },
          segments: { b1: [{ sessionId: 'g-b1-old', endedAt: 50 }] },
        },
      },
    },
    extraRt: {
      sendUser: async ({ requestId }) => {
        sentRequestId = requestId
        rt.prepareApiGroupPrompt?.(requestId)?.('r1-relay')
        return { ok: true, seq: 1 }
      },
      stopRoom: async () => {},
      stopBot: async () => {},
      roomWorkSnapshot: () => ({ state: 'idle', members: [] }),
    },
  })
  await rt.load()
  const auth = {
    canAccessGroup: () => true,
    hasScope: () => true,
    audit: () => {},
    acquireRunSlot: () => ({ ok: true, release: () => {} }),
  }
  const runs = createRunCoordinator(rt, auth)
  runs.attachListeners()
  t.after(() => runs.dispose())

  const principal = { keyId: 'k1', name: 'test', scopes: ['run', 'read', 'approval'], assertRoomAccess: () => ({ ok: true }), assertBotAccess: () => ({ ok: true }) }
  const started = await runs.startGroupRun({ principal, room: rt.roomOf('r1'), text: 'ping' })
  assert.ok(started?.run?.runId)
  const runId = started.run.runId
  for (const fn of listeners.get('session/event') ?? []) {
    fn({ id: 'r1-relay' }, { type: 'turn/start', data: { turn: 1 } })
    fn({ id: 'r1-relay' }, { type: 'user/message', data: { source: { rpcId: sentRequestId } } })
  }
  assert.equal(runs.getRunForPrincipal(runId, principal).run?.status, 'running')

  // Open an approval from an archived group member segment — must NOT put the live run into waiting_human.
  const pendingArchived = ask({ agent: agentOf('g-b1-old'), toolName: 'delegate_work', callId: 'c-old-grp', reason: 'Old segment approval' })
  await ticks()
  const [archivedEntry] = rt.approvalsView()
  assert.equal(archivedEntry.roomId, 'r1')
  assert.equal(archivedEntry.sessionId, 'g-b1-old')
  assert.equal(runs.getRunForPrincipal(runId, principal).run?.status, 'running')

  // Open an approval from a state.switching group member session — must NOT put the live run into waiting_human.
  rt.state.switching['g-b1-switch'] = { botId: 'b1', roomId: 'r1' }
  const pendingSwitching = ask({ agent: agentOf('g-b1-switch'), toolName: 'delegate_work', callId: 'c-switch-grp', reason: 'Switching segment approval' })
  await ticks()
  const switchingEntry = rt.approvalsView().find(e => e.sessionId === 'g-b1-switch')
  assert.ok(switchingEntry)
  assert.equal(runs.getRunForPrincipal(runId, principal).run?.status, 'running')

  // Open an approval from the live group member session — MUST put the live run into waiting_human.
  const pendingLive = ask({ agent: agentOf('g-b1-live'), toolName: 'delegate_work', callId: 'c-live-grp', reason: 'Live group approval' })
  await ticks()
  const liveEntry = rt.approvalsView().find(e => e.sessionId === 'g-b1-live')
  assert.ok(liveEntry)
  assert.equal(runs.getRunForPrincipal(runId, principal).run?.status, 'waiting_human')
  assert.equal(runs.getRunForPrincipal(runId, principal).run?.pendingAction?.actionId, liveEntry.id)

  rt.answerApproval(liveEntry.id, 'allow')
  assert.equal(await pendingLive, 'allowed-once')
  rt.answerApproval(switchingEntry.id, 'reject')
  assert.equal(await pendingSwitching, 'rejected')
  rt.answerApproval(archivedEntry.id, 'reject')
  assert.equal(await pendingArchived, 'rejected')
})

test('does not attach rotated or switching background task segment approvals to the new segment task coord work', async (t) => {
  const { rt, ask } = makeHarness(t, {
    withBotTasks: true,
    team: {
      bots: {
        b1: {
          id: 'b1',
          sessionId: 'b1-cur',
          name: 'Chief',
          role: 'Ops',
          instructions: '',
          createdAt: 1,
          tasks: [
            {
              id: 'task-rot',
              title: 'Rotated sync',
              sessionId: 'b1-task-new',
              status: 'running',
              segments: [{ sessionId: 'b1-task-old', endedAt: 100 }],
            },
            {
              id: 'task-bound',
              title: 'Bound old segment',
              sessionId: 'b1-task-bound-new',
              status: 'running',
              segments: [{ sessionId: 'b1-task-bound-old', endedAt: 120 }],
            },
          ],
        },
      },
      switching: {
        'b1-task-sw': { botId: 'b1', taskId: 'task-rot', since: 110 },
      },
    },
  })
  await rt.load()

  assert.equal(rt.taskOwners.get('b1-task-new')?.taskId, 'task-rot')
  assert.equal(rt.taskOwners.has('b1-task-old'), false)
  assert.equal(rt.pastOwners.get('b1-task-old')?.botId, 'b1')

  const db = rt.coordDb
  const activeTaskWork = db.createWork({
    workId: 'task:task-rot',
    botId: 'b1',
    kind: 'task',
    logicalAddress: 'task:task-rot',
    status: 'running',
    title: 'Rotated sync',
    sessionId: 'b1-task-new',
  }).work

  // Archived prior segment, its subagent, and a switching segment must NOT attach waits to task:task-rot.
  const oldSegPending = ask({ agent: agentOf('b1-task-old'), toolName: 'delegate_work', callId: 'c-old-seg', reason: 'Old task segment' })
  const oldSubPending = ask({
    agent: agentOf('sub-task-old', { origin: 'subagent', parentSession: 'b1-task-old' }),
    toolName: 'delegate_work',
    callId: 'c-old-sub',
    reason: 'Subagent of old task segment',
  })
  const switchingPending = ask({ agent: agentOf('b1-task-sw'), toolName: 'delegate_work', callId: 'c-sw-seg', reason: 'Switching task segment' })
  await ticks()

  const archivedEntries = rt.approvalsView()
  assert.equal(archivedEntries.length, 3)
  for (const entry of archivedEntries) {
    assert.equal(entry.botId, 'b1')
    assert.equal(entry.taskId, 'task-rot')
  }
  assert.equal(archivedEntries.find(e => e.sessionId === 'b1-task-old')?.taskTitle, 'Rotated sync')
  assert.equal(archivedEntries.find(e => e.sessionId === 'sub-task-old')?.ownerSessionId, 'b1-task-old')
  assert.equal(db.listWaits({ workId: activeTaskWork.workId, kind: 'approval', status: 'open' }).length, 0)
  assert.equal(db.getWork(activeTaskWork.workId)?.status, 'running')

  for (const entry of archivedEntries) rt.answerApproval(entry.id, 'allow')
  assert.deepEqual(await Promise.all([oldSegPending, oldSubPending, switchingPending]), ['allowed-once', 'allowed-once', 'allowed-once'])
  assert.equal(db.listWaits({ workId: activeTaskWork.workId, kind: 'approval' }).length, 0)

  // Live current segment of the same task MUST still attach and settle its wait on task:task-rot.
  const livePending = ask({ agent: agentOf('b1-task-new'), toolName: 'delegate_work', callId: 'c-new-seg', reason: 'Live task segment' })
  await ticks()
  const [liveEntry] = rt.approvalsView()
  assert.equal(liveEntry?.taskId, 'task-rot')
  assert.equal(db.listWaits({ workId: activeTaskWork.workId, kind: 'approval', status: 'open' }).length, 1)
  rt.answerApproval(liveEntry.id, 'allow')
  assert.equal(await livePending, 'allowed-once')
  assert.equal(db.listWaits({ workId: activeTaskWork.workId, kind: 'approval', status: 'open' }).length, 0)

  // An archived task segment with a non-terminal coord work still directly bound to its own sessionId attaches to that work.
  const boundOldWork = db.createWork({
    workId: 'w_old_seg_bound',
    botId: 'b1',
    kind: 'task',
    logicalAddress: 'task:task-bound-old',
    status: 'running',
    title: 'Bound old segment',
    sessionId: 'b1-task-bound-old',
  }).work
  const boundPending = ask({ agent: agentOf('b1-task-bound-old'), toolName: 'delegate_work', callId: 'c-bound-old', reason: 'Bound old task segment' })
  await ticks()
  const [boundEntry] = rt.approvalsView()
  assert.equal(boundEntry?.taskId, 'task-bound')
  assert.equal(db.listWaits({ workId: boundOldWork.workId, kind: 'approval', status: 'open' }).length, 1)
  rt.answerApproval(boundEntry.id, 'allow')
  assert.equal(await boundPending, 'allowed-once')
  assert.equal(db.listWaits({ workId: boundOldWork.workId, kind: 'approval', status: 'open' }).length, 0)
})
