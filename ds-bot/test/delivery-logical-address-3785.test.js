// Regression tests for #3785:
// `delivery.js` MUST NEVER fall back to `rt.chatOf(toId)` (foreground DM) when an
// explicit `logicalAddress` (room/task/api/etc.) is passed without `sessionId` and
// fails to resolve to a live session (hard invariant from `threads.js`), or when
// `role === 'room'` is delivered without a live room member session.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'
import { format } from 'node:util'
import { install as installDelivery } from '../src/host/delivery.js'
import { install as installLedger } from '../src/host/ledger.js'
import { install as installThreads } from '../src/host/threads.js'

const tempDirs = []
const cleanups = []

function makeHome(tag) {
  const dir = mkdtempSync(join(tmpdir(), `dsb-3785-${tag}-`))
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

function makeDeliveryHarness({ withThreads = true, withDispatchNote = false, tag = 'delivery' } = {}) {
  const home = makeHome(tag)
  const agents = new Map([
    ['dm-a', makeFakeAgent('dm-a')],
    ['dm-b', makeFakeAgent('dm-b')],
    ['ga', makeFakeAgent('ga')],
    ['gb', makeFakeAgent('gb')],
    ['sess-t-live', makeFakeAgent('sess-t-live')],
    ['sess-t-done', makeFakeAgent('sess-t-done')],
  ])
  const ctx = {
    get: name => (name === 'agents' ? agents : undefined),
    sessions: { flush: async () => true },
    on: () => () => {},
  }
  const warns = []
  const dispatchNoteCalls = []
  const state = {
    bots: {
      a: { id: 'a', name: 'Chief', sessionId: 'dm-a', main: true, tasks: [] },
      b: {
        id: 'b',
        name: 'Writer',
        sessionId: 'dm-b',
        tasks: [
          { id: 't-live', sessionId: 'sess-t-live', status: 'running', segments: [] },
          { id: 't-done', sessionId: 'sess-t-done', status: 'completed', segments: [] },
        ],
      },
    },
    rooms: {
      r1: {
        id: 'r1',
        name: 'Ops',
        members: ['a', 'b'],
        sessions: { a: 'ga', b: 'gb' },
      },
      r2: {
        id: 'r2',
        name: 'Lab',
        members: ['a', 'b'],
        sessions: { a: 'la', b: 'lb' },
      },
    },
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
    sessionOfRoom: r => `sess-${r.id}`,
    resolveAgent: async (id) => {
      const agent = agents.get(id)
      if (!agent) throw Object.assign(new Error(`Session ${id} not found`), { code: 'session/not-found' })
      return agent
    },
    ...(withDispatchNote
      ? {
          dispatchNote: async (target, message, opts) => {
            dispatchNoteCalls.push({ target, message, opts })
            return { delivered: true, queuedInDb: false }
          },
        }
      : {}),
  }
  if (withThreads) installThreads(rt)
  installLedger(rt)
  installDelivery(rt)
  cleanups.push(async () => { await rt.ledger?.flush?.() })
  return { rt, ctx, state, agents, warns, dispatchNoteCalls }
}

test('deliver() fails closed for unresolvable room:<roomId>:<botId> logicalAddress without falling back to foreground DM', async () => {
  const { rt, state, agents, warns, dispatchNoteCalls } = makeDeliveryHarness({ withThreads: true, withDispatchNote: true, tag: 'missing-room' })

  // Remove Writer ('b') from Ops ('r1') so room:r1:b no longer resolves.
  state.rooms.r1.members = ['a']
  delete state.rooms.r1.sessions.b

  // 1) Waking delivery (wake: true) with pair-ledger-tracked role ('request').
  const wakeRes = await rt.deliver({
    fromId: 'a',
    toId: 'b',
    logicalAddress: 'room:r1:b',
    role: 'request',
    exchangeId: 'ex-room-missing-wake',
    text: 'Group task that must not leak to DM',
  })
  assert.equal(wakeRes, undefined, 'unresolvable room logicalAddress must fail closed and return undefined')
  assert.equal(agents.get('dm-b').followups.length, 0, 'foreground DM must receive zero followups')
  assert.equal(agents.get('dm-b').steers.length, 0, 'foreground DM must receive zero steers')
  assert.equal(agents.get('gb').followups.length, 0, 'removed group session must receive zero followups')
  assert.equal(rt.ledger.records('pair-a-b').length, 0, 'pair ledger must have zero records written')
  assert.equal(rt.exchangesOf('a', 'b').length, 0, 'pair exchanges must remain empty')
  assert.ok(warns.some(w => w.includes('room:r1:b')), `expected warning mentioning room:r1:b, got: ${JSON.stringify(warns)}`)

  // 2) Silent note (wake: false) must NOT invoke dispatchNote with fallback foreground sessionId.
  const noteRes = await rt.deliver({
    fromId: 'a',
    toId: 'b',
    logicalAddress: 'room:r1:b',
    role: 'note',
    wake: false,
    exchangeId: 'ex-room-missing-note',
    text: 'Silent group note that must not leak to DM',
  })
  assert.equal(noteRes, undefined)
  assert.equal(dispatchNoteCalls.length, 0, 'dispatchNote must not be called for unresolvable room logicalAddress')
  assert.equal(agents.get('dm-b').notes.length, 0, 'foreground DM must receive zero silent notes')
  assert.equal(rt.ledger.records('pair-a-b').length, 0, 'pair ledger must stay clean after silent note refusal')

  // 3) Deleted room and stale sessions map after member removal also fail closed.
  const deletedRes = await rt.deliver({
    fromId: 'a',
    toId: 'b',
    logicalAddress: 'room:r-deleted:b',
    role: 'report',
    exchangeId: 'ex-room-deleted',
    text: 'Deleted room report must not leak to DM',
  })
  assert.equal(deletedRes, undefined)
  state.rooms.r1.sessions.b = 'gb' // stale session entry while 'b' is still not in r1.members
  const staleRes = await rt.deliver({
    fromId: 'a',
    toId: 'b',
    logicalAddress: 'room:r1:b',
    role: 'report',
    exchangeId: 'ex-room-stale-session',
    text: 'Stale room session must not leak to DM',
  })
  assert.equal(staleRes, undefined)
  assert.equal(agents.get('dm-b').followups.length, 0)
  assert.equal(agents.get('gb').followups.length, 0)
})

test('deliver() fails closed for missing or settled task:<taskId> logicalAddress without falling back to foreground DM', async () => {
  const { rt, agents, warns } = makeDeliveryHarness({ withThreads: true, tag: 'missing-task' })

  const settledRes = await rt.deliver({
    fromId: 'a',
    toId: 'b',
    logicalAddress: 'task:t-done',
    role: 'request',
    exchangeId: 'ex-task-settled',
    text: 'Settled task message must not leak to DM',
  })
  assert.equal(settledRes, undefined)

  const missingRes = await rt.deliver({
    fromId: 'a',
    toId: 'b',
    logicalAddress: 'task:t-nonexistent',
    role: 'request',
    exchangeId: 'ex-task-missing',
    text: 'Missing task message must not leak to DM',
  })
  assert.equal(missingRes, undefined)

  assert.equal(agents.get('dm-b').followups.length, 0, 'foreground DM must receive zero messages for missing/settled tasks')
  assert.equal(agents.get('sess-t-done').followups.length, 0, 'settled task session must not be re-entered')
  assert.equal(rt.ledger.records('pair-a-b').length, 0, 'pair ledger must have zero dirty writes')
  assert.ok(warns.some(w => w.includes('task:t-done')))
  assert.ok(warns.some(w => w.includes('task:t-nonexistent')))
})

test('deliver() positive controls: no logicalAddress, fg:<botId>, foreground:<botId>, live room, and active task deliver to expected target', async () => {
  const { rt, agents } = makeDeliveryHarness({ withThreads: true, tag: 'positive' })

  // 1) No logicalAddress -> foreground DM.
  const idDefault = await rt.deliver({
    fromId: 'a',
    toId: 'b',
    role: 'request',
    exchangeId: 'ex-default-fg',
    text: 'Direct message to foreground',
  })
  assert.equal(idDefault, 'ex-default-fg')
  assert.equal(agents.get('dm-b').followups.length, 1)

  // 2) Explicit fg:<botId> -> foreground DM (even with real threads.js).
  const idFgAlias = await rt.deliver({
    fromId: 'a',
    toId: 'b',
    logicalAddress: 'fg:b',
    role: 'request',
    exchangeId: 'ex-fg-alias',
    text: 'Foreground alias delivery',
  })
  assert.equal(idFgAlias, 'ex-fg-alias')
  assert.equal(agents.get('dm-b').followups.length, 2)

  // 3) Explicit foreground:<botId> -> foreground DM.
  const idFgCanonical = await rt.deliver({
    fromId: 'a',
    toId: 'b',
    logicalAddress: 'foreground:b',
    role: 'request',
    exchangeId: 'ex-fg-canonical',
    text: 'Canonical foreground delivery',
  })
  assert.equal(idFgCanonical, 'ex-fg-canonical')
  assert.equal(agents.get('dm-b').followups.length, 3)

  // 4) Resolvable room:<roomId>:<botId> -> group member session, NOT foreground DM.
  const idRoom = await rt.deliver({
    toId: 'b',
    logicalAddress: 'room:r1:b',
    role: 'report',
    roomId: 'r2',
    exchangeId: 'ex-live-room',
    text: 'Report back to live group session',
  })
  assert.equal(idRoom, 'ex-live-room')
  assert.equal(agents.get('gb').followups.length, 1)
  assert.equal(agents.get('dm-b').followups.length, 3, 'live room delivery must not touch foreground DM')

  // 5) Resolvable active task:<taskId> -> task session, NOT foreground DM.
  const idTask = await rt.deliver({
    toId: 'b',
    logicalAddress: 'task:t-live',
    role: 'reply',
    exchangeId: 'ex-live-task',
    text: 'Reply to active background task',
  })
  assert.equal(idTask, 'ex-live-task')
  assert.equal(agents.get('sess-t-live').followups.length, 1)
  assert.equal(agents.get('dm-b').followups.length, 3, 'live task delivery must not touch foreground DM')

  // 6) Minimal mock without `rt.resolveLogicalSession`: fg:<botId> / foreground:<botId> still work,
  //    while non-foreground room:<roomId>:<botId> still fails closed.
  const minimal = makeDeliveryHarness({ withThreads: false, tag: 'minimal-no-threads' })
  assert.equal(minimal.rt.resolveLogicalSession, undefined)
  assert.equal(
    await minimal.rt.deliver({ toId: 'b', logicalAddress: 'fg:b', role: 'update', text: 'Minimal fg alias' }),
    minimal.agents.get('dm-b').followups[0].msg.source.exchangeId,
  )
  assert.equal(
    await minimal.rt.deliver({ toId: 'b', logicalAddress: 'foreground:b', role: 'update', text: 'Minimal foreground' }),
    minimal.agents.get('dm-b').followups[1].msg.source.exchangeId,
  )
  assert.equal(
    await minimal.rt.deliver({ toId: 'b', logicalAddress: 'room:r1:b', role: 'report', text: 'Must fail closed without resolver' }),
    undefined,
  )
  assert.equal(minimal.agents.get('dm-b').followups.length, 2, 'minimal mock must still refuse room fallback to foreground')
})
