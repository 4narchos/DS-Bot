import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createUserMessage, LlmError } from '@deepseek-ai/dsh-llm'
import { createRuntime } from '../index.js'
import { AUTO_SWITCH_RESUME_LIMIT, SOURCE_KIND } from '../src/host/constants.js'
import { fakeContext } from './fake-ctx.js'

const settle = (ms = 20) => new Promise(resolve => setTimeout(resolve, ms))

async function waitFor(check, ms = 3000, label = 'condition') {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error(`waitFor timed out: ${label}`)
    await settle(15)
  }
}

function makeGroupTeam(extra = {}) {
  return {
    version: 1,
    mainBotIds: ['b1'],
    workspaceId: 'w1',
    bots: {
      b1: { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'dm-b1', model: 'deepseek/deepseek-chat', createdAt: 1 },
      b2: { id: 'b2', name: 'Writer', role: 'Docs', sessionId: 'dm-b2', model: 'deepseek/deepseek-chat', createdAt: 2 },
    },
    rooms: {
      r1: {
        id: 'r1',
        sessionId: 'r1',
        name: 'Ops Room',
        named: true,
        members: ['b1', 'b2'],
        admin: 'b1',
        mode: 'admin',
        seq: 2,
        log: [
          { seq: 1, who: 'User', text: 'Initial prompt' },
          { seq: 2, who: 'Chief', botId: 'b1', text: 'Initial reply' },
        ],
        sessions: { b1: 'g-b1-1', b2: 'g-b2-1' },
        segments: {},
        seen: { b1: 2, b2: 2 },
      },
    },
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    views: {},
    prefs: {},
    switching: {},
    revision: 1,
    ...extra,
  }
}

async function startHost({
  home: reuseHome,
  seed = makeGroupTeam(),
  fail = {},
  services = {},
  modelInfo = { context: { contextWindow: 100_000 }, defaultMaxTokens: 4_000 },
  stewardDecision,
  onFollowup,
  onSend,
} = {}) {
  const root = reuseHome === undefined
    ? realpathSync.native(mkdtempSync(join(tmpdir(), 'dsb-3770-')))
    : join(reuseHome, '..', '..')
  const home = reuseHome ?? join(root, 'dsh', 'bot')
  const team = join(home, 'workspace')
  mkdirSync(team, { recursive: true })
  if (reuseHome === undefined) {
    writeFileSync(join(home, 'state.json'), JSON.stringify(seed))
  }

  const inboxPath = join(home, 'fake-inbox.json')
  const readSavedInboxes = () => {
    try { return JSON.parse(readFileSync(inboxPath, 'utf8')) } catch { return {} }
  }
  const savedInboxes = readSavedInboxes()
  const persistInboxes = (map) => {
    const out = { ...savedInboxes }
    for (const [id, agent] of map) {
      out[id] = { nextStep: agent.inbox.nextStep, nextTurn: agent.inbox.nextTurn }
    }
    writeFileSync(inboxPath, JSON.stringify(out))
  }

  const warnings = []
  const infos = []
  const created = []
  const archived = []
  const agents = new Map()
  const cwds = new Map()

  const errorOf = (val, fallback) => (val instanceof Error ? val : new Error(typeof val === 'string' ? val : fallback))

  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      const calls = []
      const events = []
      const nextStep = [...(savedInboxes[sessionId]?.nextStep ?? [])]
      const nextTurn = [...(savedInboxes[sessionId]?.nextTurn ?? [])]
      const session = {
        id: sessionId,
        get seq() { return events.length },
        header: { cwd: cwds.get(sessionId) ?? team, config: { provider: 'deepseek', model: 'deepseek-chat' } },
        requestHeader() { return this.header },
        deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'earlier group turn' }], source: { kind: 'user' } }],
        snapshotEvents: () => [...events],
        eventAt: seq => events[seq],
        append(ev) { events.push(ev) },
        toolHistory: () => [],
      }
      agents.set(sessionId, {
        id: sessionId,
        session,
        events,
        ctx: { tools: { register: () => () => {} }, effect: () => {} },
        calls,
        status: 'idle',
        followup(message) {
          onFollowup?.(sessionId, message)
          nextTurn.push(message)
          calls.push(['followup', message])
          persistInboxes(agents)
        },
        steer(message) {
          nextStep.push(message)
          calls.push(['steer', message])
          persistInboxes(agents)
        },
        inject(message) {
          nextStep.push(message)
          calls.push(['inject', message])
          persistInboxes(agents)
        },
        send(message, target, wakeup) {
          onSend?.(sessionId, message, target, wakeup)
          ;(target === 'next-turn' ? nextTurn : nextStep).push(message)
          calls.push(['send', message, target, wakeup])
          persistInboxes(agents)
        },
        cancel() {},
        async whenIdle() {},
        async runMaintenance(fn) { return fn(AbortSignal.timeout(60_000)) },
        inbox: {
          nextStep,
          nextTurn,
          prepend(target, message) {
            ;(target === 'next-turn' ? nextTurn : nextStep).unshift(message)
            persistInboxes(agents)
          },
          append(target, message) {
            ;(target === 'next-turn' ? nextTurn : nextStep).push(message)
            persistInboxes(agents)
          },
          remove(id) {
            for (const list of [nextStep, nextTurn]) {
              const idx = list.findIndex(m => m.id === id)
              if (idx !== -1) {
                list.splice(idx, 1)
                persistInboxes(agents)
                return true
              }
            }
            return false
          },
        },
      })
    }
    return agents.get(sessionId)
  }

  const ctx = fakeContext({ services: { agents, ...services } })
  ctx.logger = {
    warn: (...args) => warnings.push(args.map(String).join(' ')),
    info: (...args) => infos.push(args.map(String).join(' ')),
  }
  const workspaces = new Map([['w1', { id: 'w1', path: team }]])
  let createSeq = 0
  Object.assign(ctx, {
    llm: {
      listProviders: () => [],
      listModels: async () => [],
      resolveModelInfo: async () => modelInfo,
      stream: (callOptions = {}) => {
        if (callOptions?.purpose === 'steward' && typeof stewardDecision === 'string') {
          const text = stewardDecision
          return (async function* () {
            yield { type: 'block-start', index: 0, blockType: 'text' }
            yield { type: 'text-delta', index: 0, text }
            yield { type: 'block-end', index: 0, block: { type: 'text', text } }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        }
        if (fail.note) throw errorOf(fail.note, 'note model failed')
        const VALID_NOTE = ['Goals', 'Constraints and preferences', 'Progress', 'Decisions', 'Facts to keep', 'Open threads', 'Next step', 'Where to look']
          .map(name => `## ${name}\n- ok`)
          .join('\n\n')
        return (async function* () {
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text: VALID_NOTE }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: VALID_NOTE } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    },
    workspaceRegistry: {
      archivedSessionIds: archived,
      get: id => workspaces.get(id) ?? (agents.has(id) ? { id, archived: archived.includes(id) } : undefined),
      list: () => [...workspaces.values()],
      resolveByPath: async path => [...workspaces.values()].find(w => w.path === path),
      create: async path => {
        const ws = { id: `ws-${workspaces.size + 1}`, path }
        workspaces.set(ws.id, ws)
        return ws
      },
      archiveSession: async (sid, opts) => {
        if (fail.archive?.has?.(sid) || fail.archive === true) throw errorOf(fail.archiveError ?? 'archive failed', 'archive failed')
        archived.push([sid, opts])
      },
      unarchiveSession: async () => {},
    },
    sessionController: {
      create: async (options = {}) => {
        if (fail.create) throw errorOf(fail.create, 'createSession failed')
        const sessionId = `fresh-${++createSeq}`
        created.push(sessionId)
        cwds.set(sessionId, options.cwd ?? team)
        agentOf(sessionId)
        return { sessionId }
      },
      resolveAgent: async (sid) => {
        if (fail.resolve?.has?.(sid)) throw errorOf(fail.resolveError ?? `resolve failed for ${sid}`, `resolve failed for ${sid}`)
        return { agent: agentOf(sid) }
      },
      selectModel: async () => {},
      page: async () => ({ records: [], hasMore: false }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: {
      flush: async (session) => {
        if (fail.flush === true || fail.flush instanceof Error || fail.flush?.has?.(session?.id)) {
          throw errorOf(fail.flushError ?? fail.flush, 'flush failed')
        }
        return true
      },
    },
  })

  let route
  const origRegister = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return origRegister(options)
  }

  const rt = createRuntime(ctx, { home })
  await rt.load()
  await rt.adoptLiveWork?.()
  rt.applyPermission = async () => {}

  // Pre-create initial sessions in the live map so session/event hooks find them.
  for (const bot of Object.values(rt.state.bots ?? {})) agentOf(bot.sessionId ?? bot.id)
  for (const room of Object.values(rt.state.rooms ?? {})) {
    agentOf(room.sessionId ?? room.id)
    for (const sid of Object.values(room.sessions ?? {})) agentOf(sid)
  }

  const call = async (endpoint, payload = {}) => (await route.fetch(new Request('http://localhost/api/bot', {
    method: 'POST',
    body: JSON.stringify({ endpoint, payload }),
  }))).json()

  const emit = (sessionId, type, data) => {
    const agent = agentOf(sessionId)
    const event = { type, seq: agent.events.length, time: Date.now(), data }
    agent.events.push(event)
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener(agent.session, event)
    }
    return event
  }

  const readDiskState = () => JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))

  const stop = async ({ keep = false } = {}) => {
    await ctx.dispose()
    if (!keep) rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  }

  return {
    root,
    home,
    ctx,
    rt,
    fail,
    agents,
    agentOf,
    warnings,
    infos,
    created,
    archived,
    call,
    emit,
    readDiskState,
    stop,
  }
}

test('Scenario A1 (#3770): group overflow rollover failing createSession and persisting state.switching across restart exhausts bounded retries, surfaces Inbox + group fault, and recovers on Retry', async (t) => {
  // Phase 1: overflow triggers rollover; createSession and rollback flush both fail so
  // `state.switching['g-b1-1']` persists to disk across restart.
  const fail1 = {
    create: new Error('session store unavailable'),
    flush: new Error('disk flush failed'),
  }
  const host1 = await startHost({ fail: fail1 })
  t.after(async () => { await host1.stop() })

  const b1Agent = host1.agentOf('g-b1-1')
  b1Agent.inbox.nextTurn.push(createUserMessage({
    content: [{ type: 'text', text: '[Group chat: Ops Room] Please check deployment status' }],
    source: { kind: SOURCE_KIND, form: 'relay', role: 'room', roomId: 'r1', exchangeId: 'ex-overflow-1', userOriginated: true },
  }))

  // Trigger overflow request-error on the group member session.
  host1.emit('g-b1-1', 'turn/start', { turn: 1 })
  for (const listener of host1.ctx.listeners.get('agent/request-error') ?? []) {
    await listener(
      { agent: b1Agent, failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'context length exceeded' }, signal: AbortSignal.timeout(5_000) },
      async () => undefined,
    )
  }
  await waitFor(() => host1.warnings.some(w => w.includes('session store unavailable')), 3000, 'createSession failure warning')
  await waitFor(() => host1.warnings.some(w => w.includes('was not handed on')), 3000, 'rollback flush failure warning')
  await waitFor(() => typeof host1.readDiskState().switching?.['g-b1-1']?.lastError === 'string', 3000, 'persisted state.switching metadata')

  const persistedBeforeRestart = host1.readDiskState()
  assert.ok(persistedBeforeRestart.switching['g-b1-1'] !== undefined, 'state.switching must persist across restart')
  assert.equal(typeof persistedBeforeRestart.switching['g-b1-1'].since, 'number', 'state.switching must record `since` timestamp')
  assert.ok(typeof persistedBeforeRestart.switching['g-b1-1'].lastError === 'string' && persistedBeforeRestart.switching['g-b1-1'].lastError.length > 0, 'state.switching must record `lastError`')

  await host1.stop({ keep: true })

  // Phase 2: restart host while g-b1-1 remains unreadable/failing during heldBack recovery.
  const fail2 = {
    resolve: new Set(['g-b1-1']),
    resolveError: new Error('session log locked'),
  }
  const host2 = await startHost({ home: host1.home, fail: fail2 })
  t.after(async () => { await host2.stop() })

  // Drive bounded heldBack recovery passes until exhaustion (must not loop silently forever).
  for (let i = 0; i < 6; i += 1) {
    await host2.rt.heldBack()
  }

  const diskAfterExhaust = host2.readDiskState()
  const swAfter = diskAfterExhaust.switching['g-b1-1']
  assert.ok(swAfter !== undefined, 'stalled switching entry retains diagnostics until recovery')
  assert.equal(swAfter.stalled, true, 'switching entry must transition to stalled=true after bounded retries exhaust')
  assert.equal(typeof swAfter.stalledAt, 'number', 'stalled entry must record stalledAt timestamp')
  assert.ok(swAfter.attempts >= 4, `expected bounded attempt count recorded, got ${swAfter.attempts}`)
  assert.match(swAfter.lastError, /session log locked/)

  const attemptsAtStall = swAfter.attempts
  // Additional background heldBack() passes must not keep spinning on an already-stalled entry.
  await host2.rt.heldBack()
  assert.equal(host2.readDiskState().switching['g-b1-1'].attempts, attemptsAtStall, 'stalled entry must stop silent background retry spinning')

  // User-visible recovery surface: bot.blocked + Inbox fix item + group timeline notice.
  const b1 = host2.rt.botOf('b1')
  assert.equal(b1.blocked?.code, 'PART_SWITCH_FAILED')
  assert.equal(b1.blocked?.roomId, 'r1')
  assert.equal(b1.blocked?.sessionId, 'g-b1-1')

  const inboxItem = host2.rt.inboxView().items.find(item => item.id === 'blocked:b1')
  assert.ok(inboxItem !== undefined, 'stalled group rollover must surface in Inbox')
  assert.equal(inboxItem.kind, 'blocked')
  assert.equal(inboxItem.group, 'fix')
  assert.equal(inboxItem.roomId, 'r1')
  assert.equal(inboxItem.sessionId, 'g-b1-1')
  assert.equal(inboxItem.text, 'PART_SWITCH_FAILED')

  const groupNotice = (host2.rt.roomOf('r1').log ?? []).find(line => line.kind === 'notice' && line.reason === 'failed' && line.about === 'b1' && line.code === 'PART_SWITCH_FAILED')
  assert.ok(groupNotice !== undefined, 'stalled group rollover must post a visible group failure notice')

  // Phase 3: underlying session recovers; user clicks Inbox Retry (`resume` endpoint).
  fail2.resolve.clear()
  const delivered = []
  const origDeliver = host2.rt.deliver
  host2.rt.deliver = async (opts) => {
    delivered.push(opts)
    return origDeliver(opts)
  }

  const retryRes = await host2.call('resume', { botId: 'b1', roomId: 'r1', sessionId: 'g-b1-1' })
  assert.equal(retryRes.ok, true, JSON.stringify(retryRes))

  assert.equal(host2.readDiskState().switching['g-b1-1'], undefined, 'Retry must clear stalled state.switching entry once recovered')
  assert.equal(host2.rt.botOf('b1').blocked, undefined, 'Retry must clear bot.blocked after part-switch recovery succeeds')
  assert.equal(host2.rt.inboxView().items.some(item => item.id === 'blocked:b1'), false, 'Inbox item must clear after recovery')

  // Subsequent group message is now cleanly deliverable to b1.
  const nextDelivered = await host2.rt.deliver({
    toId: 'b1',
    sessionId: host2.rt.roomOf('r1').sessions.b1,
    roomId: 'r1',
    role: 'room',
    userOriginated: true,
    note: 'the user mentioned you',
    text: '@Chief are you back online?',
  })
  assert.notEqual(nextDelivered, undefined)
  assert.ok(
    host2.agentOf('g-b1-1').calls.some(([, m]) => String(m?.content?.[0]?.text ?? '').includes('are you back online')),
    'subsequent group message must be delivered to member session after recovery',
  )
})

test('Scenario A2 (#3770): post-commit group rollover whose handoff/forward fails across restart exhausts bounded retries, surfaces blocked on the NEW current session, and recovers on Retry', async (t) => {
  // Seed a post-commit switching state: room.sessions.b1 already moved to g-b1-2,
  // while old part g-b1-1 still holds a pending handoff + held group message.
  const seed = makeGroupTeam()
  seed.rooms.r1.segments = { b1: [{ sessionId: 'g-b1-1', endedAt: Date.now() - 1000, fallback: 'overflow' }] }
  seed.rooms.r1.sessions.b1 = 'g-b1-2'
  seed.switching = {
    'g-b1-1': {
      botId: 'b1',
      roomId: 'r1',
      handoffPending: true,
      handoffMeta: { resume: true, overflow: true, bare: false },
      since: Date.now() - 1000,
    },
  }

  let refuseNewPart = true
  const host = await startHost({
    seed,
    onFollowup(sid) {
      if (sid === 'g-b1-2' && refuseNewPart) throw new Error('target part temporarily unavailable')
    },
  })
  t.after(async () => { await host.stop() })

  host.agentOf('g-b1-1').inbox.nextTurn.push(createUserMessage({
    content: [{ type: 'text', text: 'Held group task from before rollover' }],
    source: { kind: SOURCE_KIND, form: 'relay', role: 'room', roomId: 'r1', exchangeId: 'ex-held-postcommit', userOriginated: true },
  }))

  for (let i = 0; i < 6; i += 1) {
    await host.rt.heldBack()
  }

  const sw = host.readDiskState().switching['g-b1-1']
  assert.equal(sw?.stalled, true, 'post-commit handoff failure must stall after bounded retries')
  assert.equal(host.rt.botOf('b1').blocked?.code, 'PART_SWITCH_FAILED')
  assert.equal(host.rt.botOf('b1').blocked?.roomId, 'r1')
  assert.equal(host.rt.botOf('b1').blocked?.sessionId, 'g-b1-2', 'bot.blocked.sessionId must bind to the live successor session g-b1-2 so groupBlockSession retains it')
  const item = host.rt.inboxView().items.find(e => e.id === 'blocked:b1')
  assert.ok(item !== undefined && item.sessionId === 'g-b1-2' && item.roomId === 'r1')

  // Fix g-b1-2 and click Retry -> handoff + held input deliver to g-b1-2, old part archived, block cleared.
  refuseNewPart = false
  const retryRes = await host.call('resume', { botId: 'b1', roomId: 'r1', sessionId: 'g-b1-2' })
  assert.equal(retryRes.ok, true, JSON.stringify(retryRes))
  assert.equal(host.readDiskState().switching['g-b1-1'], undefined, 'old switching entry cleared after Retry')
  assert.equal(host.rt.botOf('b1').blocked, undefined, 'bot.blocked cleared after Retry')
  assert.ok(host.archived.some(([sid]) => sid === 'g-b1-1'), 'old part archived after Retry')
  assert.ok(
    host.agentOf('g-b1-2').calls.some(([, m]) => String(m?.content?.[0]?.text ?? '').includes('Held group task from before rollover')),
    'held group message must be delivered to successor g-b1-2 on Retry',
  )
})

test('Scenario B (#3770): breaks deadlock cycle between wedged room_work, isRoomMemberActive, dsh-adapter isSessionPartTransitioning, and part rollover recovery', async (t) => {
  const seed = makeGroupTeam()
  seed.switching = {
    'g-b1-1': {
      botId: 'b1',
      roomId: 'r1',
      since: Date.now() - 60_000,
      attempts: 5,
      lastError: 'createSession failed',
      stalled: true,
      stalledAt: Date.now() - 1_000,
    },
  }
  const host = await startHost({ seed })
  t.after(async () => { await host.stop() })
  const { rt } = host

  // Seed a wedged `room_work` in real coordination.sqlite (status='running', zero live turn,
  // zero waiter, zero open waits, zero running agent, zero inbox).
  const db = rt.coordDb
  const wedgedWork = db.createWork({
    workId: 'rw-wedged-3770',
    workRef: 'W99',
    botId: 'b1',
    kind: 'room_work',
    originKind: 'group',
    roomId: 'r1',
    logicalAddress: 'room:r1:b1',
    sessionId: 'g-b1-1',
    status: 'running',
  }).work
  assert.equal(wedgedWork.status, 'running')

  // Also test a wedged `waiting` room_work with ZERO open waits and ZERO unread results.
  const wedgedWaiting = db.createWork({
    workId: 'rw-wedged-waiting-3770',
    workRef: 'W98',
    botId: 'b1',
    kind: 'room_work',
    originKind: 'group',
    roomId: 'r1',
    logicalAddress: 'room:r1:b1',
    sessionId: 'g-b1-1',
    status: 'waiting',
  }).work
  assert.equal(wedgedWaiting.status, 'waiting')

  // 1. isRoomMemberActive MUST NOT fail-closed return true for provably wedged room_work.
  assert.equal(rt.isRoomMemberActive('r1', 'b1'), false, 'wedged room_work with zero live signals/waits must NOT deadlock isRoomMemberActive')

  // 2. Contrast check: a genuinely live room_work with an open child wait MUST still return true.
  const liveWait = db.addWait({
    workId: wedgedWaiting.workId,
    kind: 'call',
    targetId: 'child-live-1',
    required: true,
  }).wait
  assert.equal(rt.isRoomMemberActive('r1', 'b1'), true, 'genuinely waiting room_work with an open wait must remain active')
  db.resolveWait({ waitId: liveWait.waitId, status: 'resolved', resolution: { outcome: 'done' } })
  assert.equal(rt.isRoomMemberActive('r1', 'b1'), false, 'once open wait clears with no unread results, member is no longer active')

  // 3. dsh-adapter: a stalled `state.switching['g-b1-1']` must NOT permanently suppress
  // stranded-work recovery (`isSessionPartTransitioning` must return false when stalled=true).
  const strandedNonGroup = db.createWork({
    workId: 'w-stranded-3770',
    workRef: 'W97',
    botId: 'b1',
    kind: 'task',
    originKind: 'handoff',
    logicalAddress: 'room:r1:b1',
    sessionId: 'g-b1-1',
    status: 'running',
  }).work
  db.receiveMessage({
    workId: strandedNonGroup.workId,
    kind: 'request',
    wake: true,
    payload: { role: 'request', renderedText: 'Follow-up work' },
  })
  const rec = await rt.recoverStrandedRunningWorkAsync(strandedNonGroup.workId, { reason: 'periodic_reconcile', kick: false })
  assert.notEqual(rec.reason, 'session_active', 'stalled state.switching must not trap dsh-adapter in session_active forever')
  // Clean up the synthetic task work so step 4 isolates the wedged room_works + stalled state.switching.
  db.stopWork(strandedNonGroup.workId, { reason: 'test cleanup' })

  // 4. Manual /new-part (`group-new-part`) must succeed instead of being skipped as `busy`
  // and must reconcile the wedged room_work rows left behind on the old part.
  const newPartRes = await host.call('group-new-part', { roomId: 'r1', botIds: ['b1'] })
  assert.equal(newPartRes.ok, true, JSON.stringify(newPartRes))
  assert.equal(newPartRes.value.skipped.length, 0, `expected no busy skip, got ${JSON.stringify(newPartRes.value.skipped)}`)
  assert.equal(newPartRes.value.switched.length, 1)
  assert.equal(newPartRes.value.switched[0].botId, 'b1')
  const freshSid = newPartRes.value.switched[0].sessionId
  assert.ok(typeof freshSid === 'string' && freshSid !== 'g-b1-1')
  assert.equal(rt.roomOf('r1').sessions.b1, freshSid)
  assert.equal(host.readDiskState().switching['g-b1-1'], undefined)
  assert.equal(db.getWork(wedgedWork.workId).status, 'stopped', 'wedged running room_work must be reconciled on /new-part')
  assert.equal(db.getWork(wedgedWaiting.workId).status, 'stopped', 'wedged waiting room_work must be reconciled on /new-part')
})

test('Scenario C (#3770): TURN_PAUSED_SWITCH_LIMIT in a group member session surfaces in Inbox + group notice and supports Continue/Retry', async (t) => {
  // Subcase C1: mid-turn TURN_PAUSED_SWITCH_LIMIT error on group member session -> sets bot.blocked + Inbox + Continue clears it.
  {
    const host = await startHost()
    t.after(async () => { await host.stop() })
    const { rt } = host

    host.emit('g-b1-1', 'turn/start', { turn: 1 })
    host.emit('g-b1-1', 'turn/end', {
      turn: 1,
      reason: {
        kind: 'error',
        error: new LlmError(
          `Paused after ${AUTO_SWITCH_RESUME_LIMIT} consecutive automatic part switches without user input. Reply with guidance or click Continue to resume.`,
          'TURN_PAUSED_SWITCH_LIMIT',
        ),
      },
    })

    const b1 = rt.botOf('b1')
    assert.equal(b1.blocked?.code, 'TURN_PAUSED_SWITCH_LIMIT', 'group TURN_PAUSED_SWITCH_LIMIT must set bot.blocked')
    assert.equal(b1.blocked?.roomId, 'r1')
    assert.equal(b1.blocked?.sessionId, 'g-b1-1')

    const item = rt.inboxView().items.find(entry => entry.id === 'blocked:b1')
    assert.ok(item !== undefined, 'group TURN_PAUSED_SWITCH_LIMIT must appear in Inbox')
    assert.equal(item.kind, 'blocked')
    assert.equal(item.group, 'fix')
    assert.equal(item.roomId, 'r1')
    assert.equal(item.sessionId, 'g-b1-1')
    assert.equal(item.text, 'TURN_PAUSED_SWITCH_LIMIT')

    // DM pause remains non-blocking for bot.blocked (DM shows FailureCell inline).
    host.emit('dm-b2', 'turn/start', { turn: 1 })
    host.emit('dm-b2', 'turn/end', {
      turn: 1,
      reason: { kind: 'error', error: new LlmError('Paused', 'TURN_PAUSED_SWITCH_LIMIT') },
    })
    assert.equal(rt.botOf('b2').blocked, undefined, 'DM TURN_PAUSED_SWITCH_LIMIT keeps existing inline FailureCell behavior')

    // User clicks Continue/Retry from Inbox -> delivers continuation turn into group session -> completion clears block.
    const retryRes = await host.call('resume', { botId: 'b1', roomId: 'r1', sessionId: 'g-b1-1' })
    assert.equal(retryRes.ok, true, JSON.stringify(retryRes))
    assert.ok(
      host.agentOf('g-b1-1').calls.some(([kind]) => kind === 'followup'),
      'Continue/Retry must deliver a continuation turn to the paused group member',
    )
    host.emit('g-b1-1', 'turn/start', { turn: 2 })
    host.emit('g-b1-1', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
    assert.equal(rt.botOf('b1').blocked, undefined, 'completing the resumed turn must clear bot.blocked')
    assert.equal(rt.inboxView().items.some(entry => entry.id === 'blocked:b1'), false)
  }

  // Subcase C2: real 3 consecutive mid-turn overflow auto-switches followed by 4th overflow in group member session
  // triggers TURN_PAUSED_SWITCH_LIMIT and surfaces visibly instead of going silent.
  {
    const host = await startHost({
      services: { tokenMeter: { measure: () => ({ totalTokens: 98_000 }) } },
    })
    t.after(async () => { await host.stop() })
    const { rt } = host

    // Perform AUTO_SWITCH_RESUME_LIMIT (3) consecutive overflow switches on b1 in group r1.
    for (let i = 0; i < AUTO_SWITCH_RESUME_LIMIT; i += 1) {
      const curSid = rt.roomOf('r1').sessions.b1
      const curAgent = host.agentOf(curSid)
      host.emit(curSid, 'turn/start', { turn: 1 })
      for (const listener of host.ctx.listeners.get('agent/request-error') ?? []) {
        await listener(
          { agent: curAgent, failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'overflow' }, signal: AbortSignal.timeout(5_000) },
          async () => undefined,
        )
      }
      await waitFor(() => rt.roomOf('r1').sessions.b1 !== curSid && !rt.isSwitchingPart(curSid), 3000, `overflow switch #${i + 1}`)
    }

    const fourthSid = rt.roomOf('r1').sessions.b1
    const fourthAgent = host.agentOf(fourthSid)
    // Now on the 4th overflow at the limit, agent/request-error throws TURN_PAUSED_SWITCH_LIMIT.
    let thrown
    host.emit(fourthSid, 'turn/start', { turn: 1 })
    try {
      for (const listener of host.ctx.listeners.get('agent/request-error') ?? []) {
        await listener(
          { agent: fourthAgent, failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'overflow' }, signal: AbortSignal.timeout(5_000) },
          async () => undefined,
        )
      }
    } catch (error) {
      thrown = error
    }
    assert.ok(thrown instanceof LlmError && thrown.code === 'TURN_PAUSED_SWITCH_LIMIT', `expected TURN_PAUSED_SWITCH_LIMIT, got ${thrown}`)

    // DSH ends the turn with that thrown LlmError.
    host.emit(fourthSid, 'turn/end', { turn: 1, reason: { kind: 'error', error: thrown } })
    assert.equal(rt.botOf('b1').blocked?.code, 'TURN_PAUSED_SWITCH_LIMIT')
    assert.equal(rt.botOf('b1').blocked?.roomId, 'r1')
    assert.equal(rt.botOf('b1').blocked?.sessionId, fourthSid)
    assert.ok(rt.inboxView().items.some(e => e.id === 'blocked:b1' && e.roomId === 'r1' && e.text === 'TURN_PAUSED_SWITCH_LIMIT'))
  }

  // Subcase C3: idle tryIdleContextSwitch hitting AUTO_SWITCH_RESUME_LIMIT on a group member
  // must surface TURN_PAUSED_SWITCH_LIMIT in bot.blocked + Inbox + group timeline (not log-only silence).
  {
    let measuredTokens = 98_000
    const compactionService = {
      compactIfNeeded: async () => null,
      compactNow: async () => { throw new LlmError('context length exceeded', 'CONTEXT_WINDOW_EXCEEDED') },
      compactRegion: async () => null,
      summarize: async () => '',
    }
    const host = await startHost({
      stewardDecision: '{"action":"compact"}',
      services: {
        tokenMeter: { measure: () => ({ totalTokens: measuredTokens }) },
        compaction: compactionService,
      },
    })
    t.after(async () => { await host.stop() })
    const { rt } = host

    // Run 3 consecutive mid-turn overflow switches to reach AUTO_SWITCH_RESUME_LIMIT on the live group session.
    for (let i = 0; i < AUTO_SWITCH_RESUME_LIMIT; i += 1) {
      const curSid = rt.roomOf('r1').sessions.b1
      const curAgent = host.agentOf(curSid)
      host.emit(curSid, 'turn/start', { turn: 1 })
      for (const listener of host.ctx.listeners.get('agent/request-error') ?? []) {
        await listener(
          { agent: curAgent, failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'overflow' }, signal: AbortSignal.timeout(5_000) },
          async () => undefined,
        )
      }
      await waitFor(() => rt.roomOf('r1').sessions.b1 !== curSid && !rt.isSwitchingPart(curSid), 3000, `C3 overflow switch #${i + 1}`)
    }

    const fourthSid = rt.roomOf('r1').sessions.b1
    const fourthAgent = host.agentOf(fourthSid)
    for (const listener of host.ctx.listeners.get('agent/created') ?? []) {
      listener({ agent: fourthAgent })
    }
    // Clear any leftover inbox so idle checkContext proceeds to condense -> overflow -> tryIdleContextSwitch.
    fourthAgent.inbox.nextStep.length = 0
    fourthAgent.inbox.nextTurn.length = 0
    // Provide a compactable history so decide() tries compact first (which throws CONTEXT_WINDOW_EXCEEDED -> outcome.overflow = true).
    fourthAgent.session.deriveMessages = () => Array.from({ length: 6 }, (_, idx) => ({
      role: idx % 2 === 0 ? 'user' : 'assistant',
      content: [{ type: 'text', text: `msg-${idx}` }],
      source: { kind: 'user' },
    }))
    host.emit(fourthSid, 'turn/start', { turn: 1 })
    // Run step 1 below hard line so freshParts clears cleanly without triggering mid-turn pre-step switch.
    measuredTokens = 1_000
    const preStepMessages = [{ role: 'user', content: [{ type: 'text', text: 'continue' }], source: { kind: SOURCE_KIND, form: 'relay', role: 'resume' } }]
    for (const listener of host.ctx.listeners.get('agent/pre-step') ?? []) {
      await listener(
        { agent: fourthAgent, step: 1, messages: preStepMessages, signal: AbortSignal.timeout(5_000) },
        async () => ({ kind: 'proceed', messages: preStepMessages }),
      )
    }
    // Now turn 1 finishes with measured tokens past hard line -> idle checkContext -> condense overflow -> tryIdleContextSwitch.
    measuredTokens = 98_000
    host.emit(fourthSid, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
    fourthAgent.status = 'idle'
    for (const listener of host.ctx.listeners.get('agent/status') ?? []) {
      listener({ agent: fourthAgent, status: 'idle' })
    }

    await waitFor(() => rt.botOf('b1').blocked?.code === 'TURN_PAUSED_SWITCH_LIMIT', 3000, 'idle tryIdleContextSwitch group block')
    assert.equal(rt.botOf('b1').blocked?.roomId, 'r1')
    assert.equal(rt.botOf('b1').blocked?.sessionId, fourthSid)
    assert.ok(rt.inboxView().items.some(e => e.id === 'blocked:b1' && e.roomId === 'r1' && e.text === 'TURN_PAUSED_SWITCH_LIMIT'))
    const groupNotice = (rt.roomOf('r1').log ?? []).find(
      line => line.kind === 'notice' && line.reason === 'failed' && line.about === 'b1' && line.code === 'TURN_PAUSED_SWITCH_LIMIT',
    )
    assert.ok(groupNotice !== undefined, 'idle tryIdleContextSwitch pause must also post a visible group failure notice')
  }
})

test('Scenario A3 (#3770): repeated pre-commit createSession failures with healthy rollback flush exhaust bounded attempts, stop silent looping, and recover on Retry', async (t) => {
  const fail = { create: new Error('persistent session backend outage') }
  const host = await startHost({ fail })
  t.after(async () => { await host.stop() })
  const { rt } = host
  const b1Agent = host.agentOf('g-b1-1')

  // Trigger 5 consecutive pre-commit overflow rollover failures (flush succeeds each time).
  for (let i = 0; i < 5; i += 1) {
    host.emit('g-b1-1', 'turn/start', { turn: i + 1 })
    for (const listener of host.ctx.listeners.get('agent/request-error') ?? []) {
      await listener(
        { agent: b1Agent, failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'overflow' }, signal: AbortSignal.timeout(5_000) },
        async () => undefined,
      )
    }
    await waitFor(() => !rt.isSwitchingPart('g-b1-1'), 3000, `pre-commit failure #${i + 1}`)
    // Let startSwitch.finally settle before next attempt.
    await settle(25)
  }

  // Must now be stalled in state.switching + surfaced in bot.blocked + Inbox + group timeline.
  await waitFor(() => host.readDiskState().switching?.['g-b1-1']?.stalled === true, 3000, 'pre-commit stall persisted')
  assert.equal(rt.botOf('b1').blocked?.code, 'PART_SWITCH_FAILED')
  assert.equal(rt.botOf('b1').blocked?.roomId, 'r1')
  assert.equal(rt.botOf('b1').blocked?.sessionId, 'g-b1-1')
  assert.ok(rt.inboxView().items.some(e => e.id === 'blocked:b1' && e.roomId === 'r1'))

  // Clear backend outage and click Retry -> clears stall, clears block, and restores delivery.
  fail.create = undefined
  const retryRes = await host.call('resume', { botId: 'b1', roomId: 'r1', sessionId: 'g-b1-1' })
  assert.equal(retryRes.ok, true, JSON.stringify(retryRes))
  assert.equal(host.readDiskState().switching['g-b1-1'], undefined)
  assert.equal(rt.botOf('b1').blocked, undefined)
})

test('Scenario D (#3770): markPermanentlyUnverifiablePendingSeq surfaces a visible group notice without blocking subsequent room messages (including readable-session missing references)', async (t) => {
  const seed = makeGroupTeam()
  seed.rooms.r1.sessionId = 'r1-part2'
  seed.rooms.r1.parts = [{ sessionId: 'r1-part1', endedAt: 1_733_000_000_000 }]
  seed.rooms.r1.seq = 4
  const host = await startHost({ seed })
  t.after(async () => { await host.stop() })
  const { rt } = host
  const room = rt.roomOf('r1')
  const book = `group-${room.id}`
  const tNow = Date.now()

  // seq 3: pending message declaring `hasReferences: true`, whose source session `r1-part1` IS
  // readable on disk (status='ok', persisted=true) yet contains NO reference snapshot for it.
  // seq 4: valid subsequent user message that MUST NOT be head-of-line blocked by seq 3.
  rt.ledger.append(book, {
    seq: 3,
    who: 'User',
    text: 'Message with lost reference snapshot',
    rpcId: 'rpc-lost-ref-3',
    messageId: 'msg-lost-ref-3',
    eventSession: 'r1-part1',
    hasReferences: true,
    dispatch: 'pending',
    time: tNow - 2000,
  })
  rt.ledger.append(book, {
    seq: 4,
    who: 'User',
    text: '@Chief Follow-up message that must deliver',
    rpcId: 'rpc-ok-4',
    messageId: 'msg-ok-4',
    eventSession: 'r1-part2',
    dispatch: 'pending',
    time: tNow - 1000,
  })
  await rt.ledger.written(book)

  rt.readSessionEvidence = async (sid) => {
    if (sid === 'r1-part1') return { status: 'ok', persisted: true, events: [] }
    if (sid === 'r1-part2') return { status: 'ok', persisted: true, events: [] }
    return { status: 'ok', persisted: true, events: [] }
  }

  const delivered = []
  const origDeliver = rt.deliver
  rt.deliver = async (opts) => {
    delivered.push(opts)
    // Simulate quick turn completion so the round closes cleanly.
    const res = await origDeliver(opts)
    if (opts.role === 'room' && opts.exchangeId) {
      rt.roomWaiters.get(opts.exchangeId)?.resolve('Handled follow-up')
    }
    return res
  }

  const opened = await rt.recoverPendingRoomLedgerDispatches(room.id)
  assert.equal(opened, 1, 'unrecoverable reference row seq 3 must not head-of-line block seq 4')
  await waitFor(() => delivered.some(d => String(d.text ?? '').includes('Follow-up message that must deliver')), 3000, 'seq 4 delivery')

  // Must surface a visible group notice (not only rt.warn) and record diagnostics, without forging dispatched on seq 3.
  const records = rt.ledger.records(book)
  assert.equal(
    records.some(r => r.event === 'dispatched' && r.targetSeq === 3),
    false,
    'unverifiable seq 3 must not forge event:dispatched',
  )
  const notice = records.find(r => r.kind === 'notice' && r.reason === 'unverifiable' && r.targetSeq === 3)
  assert.ok(notice !== undefined, 'permanently unverifiable pending seq must post a visible group notice')

  // Running recovery a second time must not duplicate the notice.
  await rt.recoverPendingRoomLedgerDispatches(room.id)
  const notices = rt.ledger.records(book).filter(r => r.kind === 'notice' && r.reason === 'unverifiable' && r.targetSeq === 3)
  assert.equal(notices.length, 1, 'unverifiable group notice must be deduplicated across recovery passes')
})
