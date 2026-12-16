import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const SCAN_METHODS = new Set([
  'some', 'every', 'filter', 'forEach', 'map', 'find', 'findIndex', 'findLast', 'findLastIndex',
  'reduce', 'reduceRight', 'flatMap', 'indexOf', 'includes', 'join',
])

async function startHost(t) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-4083-'))
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home })
  await rt.load()
  t.after(async () => {
    await ctx.dispose?.()
    rt.coordDb?.close?.()
    rmSync(home, { recursive: true, force: true })
  })
  return { ctx, rt, home }
}

function installRoom(rt, id, { sessionId }) {
  const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
  const writer = { id: 'b2', name: 'Writer', role: 'Writer', sessionId: 'b2-own' }
  rt.state.bots = { [admin.id]: admin, [writer.id]: writer }
  rt.state.mainBotId = admin.id
  rt.state.mainBotIds = [admin.id]
  const room = {
    id,
    name: `Long ${id}`,
    sessionId,
    admin: admin.id,
    mode: 'admin',
    members: [admin.id, writer.id],
    sessions: { [admin.id]: 'm-b1', [writer.id]: 'm-b2' },
    seen: {},
    seq: 0,
    log: [],
  }
  rt.state.rooms = { [id]: room }
  rt.indexSessions?.()
  return { room, admin }
}

// Wraps rt.ledger.records(book) while preserving the real records array identity
// per call (ledger appends replace it), so both iterator loops and array scans
// like .some() are counted as one whole-ledger traversal.
function instrumentLedgerScans(rt, book) {
  const realRecords = rt.ledger.records
  const wrappers = new WeakMap()
  let scans = 0
  rt.ledger.records = function records(requested) {
    const records = realRecords.call(this, requested)
    if (requested !== book) return records
    let wrapped = wrappers.get(records)
    if (wrapped === undefined) {
      wrapped = new Proxy(records, {
        get(target, property, receiver) {
          if (property === Symbol.iterator) {
            return function* iterate() {
              scans += 1
              yield* target
            }
          }
          if (typeof property === 'string' && SCAN_METHODS.has(property)) {
            return (...args) => {
              scans += 1
              return Array.prototype[property].apply(target, args)
            }
          }
          return Reflect.get(target, property, receiver)
        },
      })
      wrappers.set(records, wrapped)
    }
    return wrapped
  }
  return {
    scans: () => scans,
    reset: () => { scans = 0 },
    restore: () => { rt.ledger.records = realRecords },
  }
}

test('groupRows pages over an unchanged long group ledger scan it a constant number of times (#4083)', async (t) => {
  const { rt } = await startHost(t)
  const { room, admin } = installRoom(rt, 'r1', { sessionId: 'room-s1' })
  const book = `group-${room.id}`
  const base = 1_733_000_000_000
  let seq = 0
  for (let round = 0; round < 30; round += 1) {
    const from = seq + 1
    rt.ledger.append(book, { event: 'anchor', id: `anc-${round}`, from, time: base + round * 1000 })
    seq += 1
    rt.ledger.append(book, {
      seq, who: 'User', text: `Question ${round}`, session: true, time: base + round * 1000 + 10,
    })
    seq += 1
    rt.ledger.append(book, {
      seq, who: 'Chief', botId: admin.id, text: `Answer ${round}`, time: base + round * 1000 + 20,
    })
    for (let filler = 0; filler < 8; filler += 1) {
      rt.ledger.append(book, { event: 'note', id: `note-${round}-${filler}`, time: base + round * 1000 + 30 + filler })
    }
    rt.ledger.append(book, {
      event: 'round', from, to: seq, anchor: `anc-${round}`, passed: [], failed: [], time: base + round * 1000 + 50,
    })
  }
  room.seq = seq
  await rt.ledger.written(book)

  // Warm the room's one-time log reconciliation, then measure 30 unchanged page reads.
  const warm = rt.groupRows(room.id, 1, seq)
  assert.equal(warm.length, 30)
  const counter = instrumentLedgerScans(rt, book)
  const expectedSeqs = warm.map(row => row.roomSeq)
  for (let page = 0; page < 30; page += 1) {
    const rows = rt.groupRows(room.id, 1, seq)
    assert.equal(rows.length, 30)
    assert.deepEqual(rows.map(row => row.roomSeq), expectedSeqs)
  }
  assert.ok(
    counter.scans() <= 3,
    `unchanged long group ledger must be scanned at most a constant number of times, got ${counter.scans()} scans`,
  )
})

test('recovery of a clean long-history room snapshots events once and scans the ledger a constant number of times (#4083)', async (t) => {
  const { rt } = await startHost(t)
  const { room, admin } = installRoom(rt, 'r2', { sessionId: 'room-s1' })
  const book = `group-${room.id}`
  const base = 1_733_000_000_000
  const events = []
  let seq = 0
  for (let turn = 0; turn < 120; turn += 1) {
    const at = base + turn * 1000
    const rpcId = `rpc-hist-${turn}`
    const inboxId = `msg-hist-${turn}`
    seq += 1
    rt.ledger.append(book, {
      seq, who: 'User', text: `Historical ${turn}`, rpcId, messageId: inboxId, time: at,
    })
    seq += 1
    rt.ledger.append(book, {
      seq, who: 'Chief', botId: admin.id, text: `Answer ${turn}`, time: at + 20,
    })
    seq += 1
    rt.ledger.append(book, { event: 'note', id: `note-${turn}`, time: at + 30 })
    events.push({
      seq: turn * 2 + 1,
      type: 'user/message',
      time: at,
      data: { id: inboxId, content: [{ type: 'text', text: `Historical ${turn}` }], source: { kind: 'user', rpcId } },
    })
    events.push({ seq: turn * 2 + 2, type: 'turn/end', time: at + 10, data: { reason: { kind: 'completed' } } })
  }
  room.seq = seq
  await rt.ledger.written(book)

  let snapshotCalls = 0
  const idleAgent = {
    id: 'room-s1',
    status: 'idle',
    session: {
      id: 'room-s1',
      snapshotEvents() {
        snapshotCalls += 1
        return [...events]
      },
    },
  }
  const counter = instrumentLedgerScans(rt, book)

  const first = await rt.recoverPendingRoomLedgerDispatches(room.id, idleAgent)
  assert.equal(first, 0, 'historical turns already in the ledger must not open new dispatches')
  assert.ok(
    counter.scans() <= 8,
    `one clean-room recovery must scan the long ledger a constant number of times, got ${counter.scans()} scans for 120 turns`,
  )
  assert.ok(snapshotCalls <= 1, `one recovery must snapshot the room session once, got ${snapshotCalls}`)

  counter.reset()
  snapshotCalls = 0
  const second = await rt.recoverPendingRoomLedgerDispatches(room.id, idleAgent)
  assert.equal(second, 0)
  assert.ok(
    counter.scans() <= 1,
    `an unchanged room recovery must skip repeated whole-ledger scans, got ${counter.scans()} scans`,
  )
  assert.ok(snapshotCalls <= 1, `one unchanged recovery must not snapshot events repeatedly, got ${snapshotCalls}`)
})

test('groupRows sees a newly appended ledger row immediately, so any ledger cache must stay fresh (#4083)', async (t) => {
  const { rt } = await startHost(t)
  const { room, admin } = installRoom(rt, 'r3', { sessionId: 'room-s1' })
  const book = `group-${room.id}`
  const base = 1_733_000_000_000
  rt.ledger.append(book, { event: 'anchor', id: 'anc-0', from: 1, time: base })
  rt.ledger.append(book, { seq: 1, who: 'Chief', botId: admin.id, text: 'First answer', time: base + 10 })
  rt.ledger.append(book, { seq: 2, who: 'Chief', botId: admin.id, text: 'Second answer', time: base + 20 })
  rt.ledger.append(book, { event: 'round', from: 1, to: 2, anchor: 'anc-0', passed: [], failed: [], time: base + 30 })
  room.seq = 2
  await rt.ledger.written(book)

  assert.deepEqual(rt.groupRows(room.id, 1, 2).map(row => row.roomSeq), [1, 2])

  rt.ledger.append(book, { seq: 3, who: 'Chief', botId: admin.id, text: 'Fresh answer', time: base + 40 })
  assert.deepEqual(rt.groupRows(room.id, 1, 3).map(row => row.roomSeq), [1, 2, 3])
  assert.match(rt.groupRows(room.id, 3, 3)[0]?.text ?? '', /Fresh answer/)
  await rt.ledger.written(book)

  rt.ledger.append(book, { event: 'supersede', targetSeq: 1, reason: 'session-claimed', time: base + 50 })
  assert.deepEqual(rt.groupRows(room.id, 1, 3).map(row => row.roomSeq), [2, 3])
  await rt.ledger.written(book)
})

test('rowsView cache invalidates on optimistic append, persisted generation, read-only toggle, supersede, and dropGroupLines (#4083)', async (t) => {
  const { rt } = await startHost(t)
  const { room, admin } = installRoom(rt, 'r-cache', { sessionId: 'room-s1' })
  const book = `group-${room.id}`
  const base = 1_733_100_000_000
  rt.ledger.append(book, { event: 'anchor', id: 'anc-0', from: 1, time: base })
  rt.ledger.append(book, { seq: 1, who: 'Chief', botId: admin.id, text: 'Base', time: base + 10 })
  rt.ledger.append(book, { event: 'round', from: 1, to: 1, anchor: 'anc-0', passed: [], failed: [], time: base + 20 })
  room.seq = 1
  await rt.ledger.written(book)
  assert.deepEqual(rt.groupRows(room.id, 1, 1).map(row => row.roomSeq), [1])

  // Optimistic append before the ledger is flushed: length changes without persistedGen.
  rt.ledger.append(book, { seq: 2, who: 'Chief', botId: admin.id, text: 'Optimistic', time: base + 30 })
  assert.deepEqual(rt.groupRows(room.id, 1, 2).map(row => row.roomSeq), [1, 2])

  // An unpersisted legacy user row cannot prove a dirty duplicate yet; persisting it bumps persistedGen.
  rt.ledger.append(book, { seq: 3, who: 'User', text: 'Legacy prompt', eventSeq: 7, eventSession: 'room-s1', session: true, time: base + 40 })
  rt.ledger.append(book, { seq: 4, who: 'User', text: 'Dirty duplicate', eventSeq: 7, eventSession: 'room-s1', originTime: base + 40, time: base + 41 })
  assert.equal(rt.groupRows(room.id, 1, 4).some(row => row.text === 'Dirty duplicate'), true)
  await rt.ledger.written(book)
  assert.equal(rt.groupRows(room.id, 1, 4).some(row => row.text === 'Dirty duplicate'), false)
  assert.deepEqual(rt.groupRows(room.id, 1, 4).map(row => row.roomSeq), [1, 2])

  // Read-only skips the persistence check, so a newly appended legacy row must invalidate the cache.
  rt.ledger.append(book, { seq: 5, who: 'User', text: 'Legacy two', eventSeq: 8, eventSession: 'room-s1', session: true, time: base + 50 })
  rt.ledger.append(book, { seq: 6, who: 'User', text: 'Dirty two', eventSeq: 8, eventSession: 'room-s1', originTime: base + 50, time: base + 51 })
  assert.equal(rt.groupRows(room.id, 1, 6).some(row => row.text === 'Dirty two'), true)
  const originalReadOnly = rt.readOnly
  rt.readOnly = () => 'test-read-only'
  try {
    assert.equal(rt.groupRows(room.id, 1, 6).some(row => row.text === 'Dirty two'), false)
    assert.deepEqual(rt.groupRows(room.id, 1, 6).map(row => row.roomSeq), [1, 2])
  } finally {
    rt.readOnly = originalReadOnly
  }

  // Supersede hides the replaced row on the next read; the still-unpersisted legacy row leaves Dirty two visible.
  rt.ledger.append(book, { event: 'supersede', targetSeq: 2, reason: 'session-claimed', time: base + 60 })
  const rowsAfterSupersede = rt.groupRows(room.id, 1, 6)
  assert.deepEqual(rowsAfterSupersede.filter(row => row.roomSeq !== undefined).map(row => row.roomSeq), [1])
  assert.equal(rowsAfterSupersede.some(row => row.text === 'Dirty two'), true)

  // dropGroupLines clears both derived caches; a fresh ledger after the drop is read from scratch.
  rt.dropGroupLines(room.id)
  rt.ledger.append(book, { seq: 1, who: 'Chief', botId: admin.id, text: 'After drop', time: base + 70 })
  assert.deepEqual(rt.groupRows(room.id, 1, 1).map(row => row.text), ['After drop'])
  await rt.ledger.written(book)
})

test('appending a native session event invalidates the clean recovery cache and reconstructs its orphan turn (#4083)', async (t) => {
  const { rt } = await startHost(t)
  const { room } = installRoom(rt, 'r-event', { sessionId: 'room-s1' })
  const book = `group-${room.id}`
  const events = []
  let snapshotCalls = 0
  const idleAgent = {
    id: 'room-s1',
    status: 'idle',
    session: {
      id: 'room-s1',
      snapshotEvents() {
        snapshotCalls += 1
        return [...events]
      },
    },
  }
  rt.readSessionEvidence = async sid => (
    sid === 'room-s1'
      ? { status: 'ok', persisted: true, events: [...events] }
      : { status: 'ok', persisted: true, events: [] }
  )
  rt.deliver = async () => ({ ok: true })

  assert.equal(await rt.recoverPendingRoomLedgerDispatches(room.id, idleAgent), 0)
  assert.equal(snapshotCalls, 1)

  const now = Date.now()
  events.push({
    seq: 1,
    type: 'user/message',
    time: now,
    data: { id: 'msg-new', content: [{ type: 'text', text: 'Brand new question' }], source: { kind: 'user', rpcId: 'rpc-new' } },
  })
  events.push({ seq: 2, type: 'turn/end', time: now + 1, data: { reason: { kind: 'completed' } } })
  await rt.recoverPendingRoomLedgerDispatches(room.id, idleAgent)
  assert.ok(snapshotCalls >= 2)
  const record = rt.ledger.records(book).find(item => item.rpcId === 'rpc-new')
  assert.ok(record, 'the new native turn must be reconstructed after the clean cache is invalidated')
  assert.equal(record.dispatch, 'pending')
  assert.equal(record.text, 'Brand new question')
  await rt.ledger.written(book)
})

test('a clean room recovery cache is invalidated as soon as the group ledger changes (#4083)', async (t) => {
  const { rt } = await startHost(t)
  const { room } = installRoom(rt, 'r-ledger-change', { sessionId: 'room-s1' })
  const book = `group-${room.id}`
  const events = [
    {
      seq: 1,
      type: 'user/message',
      time: 1_733_200_000_000,
      data: { id: 'msg-covered', content: [{ type: 'text', text: 'Covered prompt' }], source: { kind: 'user', rpcId: 'rpc-covered' } },
    },
    { seq: 2, type: 'turn/end', time: 1_733_200_000_001, data: { reason: { kind: 'completed' } } },
  ]
  let snapshotCalls = 0
  const idleAgent = {
    id: 'room-s1',
    status: 'idle',
    session: {
      id: 'room-s1',
      snapshotEvents() {
        snapshotCalls += 1
        return [...events]
      },
    },
  }
  rt.ledger.append(book, { seq: 1, who: 'User', text: 'Covered prompt', rpcId: 'rpc-covered', messageId: 'msg-covered', time: 1_733_200_000_000 })
  room.seq = 1
  await rt.ledger.written(book)
  rt.readSessionEvidence = async () => ({ status: 'ok', persisted: true, events: [...events] })

  const counter = instrumentLedgerScans(rt, book)
  assert.equal(await rt.recoverPendingRoomLedgerDispatches(room.id, idleAgent), 0)
  assert.equal(snapshotCalls, 1)
  // The covered native turn makes the first recovery scan the ledger, but the result is clean.
  assert.ok(counter.scans() >= 7, `cover check should scan the ledger once: ${counter.scans()}`)

  counter.reset()
  assert.equal(await rt.recoverPendingRoomLedgerDispatches(room.id, idleAgent), 0)
  assert.ok(counter.scans() <= 1, `an unchanged clean recovery must reuse both caches, got ${counter.scans()} scans`)

  counter.reset()
  rt.ledger.append(book, { event: 'note', id: 'note-1', time: 1_733_200_000_002 })
  assert.equal(await rt.recoverPendingRoomLedgerDispatches(room.id, idleAgent), 0)
  assert.ok(counter.scans() >= 7, `a changed ledger must invalidate the clean cache, got ${counter.scans()} scans`)
  await rt.ledger.written(book)
})

test('an active room never records a clean recovery cache that would mask a later async relay recovery (#4083)', async (t) => {
  const { rt } = await startHost(t)
  const { room, admin } = installRoom(rt, 'r-active', { sessionId: 'room-s1' })
  const book = `group-${room.id}`
  const base = 1_733_300_000_000
  const rpcId = 'rpc-async'
  const inboxId = 'msg-async'
  const callId = `call-${rpcId}`
  const events = [
    {
      seq: 1,
      type: 'user/message',
      time: base,
      data: { id: inboxId, content: [{ type: 'text', text: 'Async relay prompt' }], source: { kind: 'user', rpcId } },
    },
    { seq: 2, type: 'tool/call', time: base + 5, data: { callId, name: 'group_relay', arguments: JSON.stringify({ roundId: 'r-1' }) } },
    {
      seq: 3,
      type: 'tool/result',
      time: base + 10,
      data: { callId, message: { toolCallId: callId, content: [{ type: 'text', text: JSON.stringify({ from: 1, anchor: 'anc-1' }) }] } },
    },
    { seq: 4, type: 'turn/end', time: base + 15, data: { reason: { kind: 'yielded' } } },
  ]
  let snapshotCalls = 0
  const idleAgent = {
    id: 'room-s1',
    status: 'idle',
    session: {
      id: 'room-s1',
      snapshotEvents() {
        snapshotCalls += 1
        return [...events]
      },
    },
  }
  rt.readSessionEvidence = async () => ({ status: 'ok', persisted: true, events: [...events] })
  rt.deliver = async () => ({ ok: true })

  const activeKey = 'active-round-4083'
  rt.roomProgress.set(activeKey, {
    roomId: room.id,
    starting: false,
    closed: false,
    abort: new AbortController(),
    slots: [{ id: admin.id, status: 'speaking', ledgerDispatchSeqs: new Set() }],
    userIdentities: new Set([`rpc:${rpcId}`, `msg:${inboxId}`]),
  })
  try {
    assert.equal(await rt.recoverPendingRoomLedgerDispatches(room.id, idleAgent), 0)
    assert.equal(snapshotCalls, 1)
    assert.equal(rt.ledger.records(book).length, 0, 'active room defers async relay reconstruction')
  } finally {
    rt.roomProgress.delete(activeKey)
  }

  await rt.recoverPendingRoomLedgerDispatches(room.id, idleAgent)
  assert.ok(snapshotCalls >= 2)
  const record = rt.ledger.records(book).find(item => item.rpcId === rpcId)
  assert.ok(record, 'once the room is idle, the async relay turn must reconstruct instead of being masked by an active-room cache')
  assert.equal(record.dispatch, 'pending')
  await rt.ledger.written(book)
})
