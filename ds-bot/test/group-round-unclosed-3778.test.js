// Regression test for #3778: a group round whose loop throws must still end closed. A round
// that reads as open after it stopped can never wake anyone again, so every later post is
// parked on it and the room stays silent until the host restarts.
import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { install as installCoordDb } from '../src/host/coordination-db.js'
import { install as installGroups } from '../src/host/groups.js'
import { install as installLedger } from '../src/host/ledger.js'
import { roomRequest } from '../src/host/room-message.js'

const tempDirs = []
function makeHome(tag) {
  const dir = mkdtempSync(join(tmpdir(), `dsb-3778-${tag}-`))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true, maxRetries: 5 })
  }
})

async function waitUntil(predicate, timeoutMs = 15_000, intervalMs = 15, label) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await predicate()
    if (value) return value
    if (Date.now() >= deadline) break
    await new Promise(resolve => setTimeout(resolve, intervalMs))
  }
  throw new Error(label ? `waitUntil timed out after ${timeoutMs}ms (${label})` : `waitUntil timed out after ${timeoutMs}ms`)
}

function makeFakeAgent(sessionId) {
  const followups = []
  return {
    id: sessionId,
    status: 'idle',
    session: { id: sessionId, snapshotEvents: () => [] },
    inbox: { nextStep: [], nextTurn: [], remove: () => false },
    capabilities: { zeroWakeNote: false },
    followup(msg, opts) { followups.push({ msg, opts }) },
    steer(msg, opts) { followups.push({ msg, opts, steer: true }) },
    whenIdle() { return Promise.resolve() },
    followups,
  }
}

function makeFakeCtx(agentsMap) {
  const cleanups = []
  return {
    sessionController: {
      capabilities: {},
      async resolveAgent(id) {
        const agent = agentsMap.get(id)
        return agent ? { agent } : { error: { code: 'session/not-found', message: `missing ${id}` } }
      },
    },
    sessions: { async flush() {} },
    tools: { guard: () => () => {} },
    on: () => () => {},
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
      return () => cleanup?.()
    },
    get(service) {
      if (service === 'agents') return { get: id => agentsMap.get(id), list: () => [...agentsMap.values()] }
      return undefined
    },
    dispose() {
      while (cleanups.length > 0) cleanups.pop()()
    },
  }
}

// Runs one real round that fails inside its own loop: the first time the running round reads
// its slots it throws, which is what a host-side error mid-turn does to `runRound` — the loop
// never reaches the close that follows it. Every later read behaves normally, so the round's
// own finalization still runs. Returns the round object to ask what it looks like afterwards.
async function runRoundThatThrows(tag) {
  const home = makeHome(tag)
  const roomAgent = makeFakeAgent('sess-room-1')
  const ctx = makeFakeCtx(new Map([['sess-room-1', roomAgent]]))
  const warnings = []
  const room = {
    id: 'room-1',
    name: 'Ops',
    mode: 'admin',
    admin: 'admin',
    members: ['admin', 'worker'],
    seq: 1,
    seen: {},
    log: [],
    sessions: { admin: 'sess-room-admin', worker: 'sess-room-worker' },
  }
  const rt = {
    ctx,
    home,
    state: {
      bots: {
        admin: { id: 'admin', name: 'Admin', sessionId: 'sess-admin', main: true },
        worker: { id: 'worker', name: 'Worker', sessionId: 'sess-worker' },
      },
      rooms: { 'room-1': room },
      exchanges: [],
      questions: {},
      views: {},
    },
    roomProgress: new Map(),
    roomInbox: new Map(),
    roomWaiters: new Map(),
    groupOwners: new Map(),
    teamTools: [],
    live: new Map(),
    readOnly: () => undefined,
    warn: (...args) => warnings.push(args.join(' ')),
    load: async () => {},
    save: async () => {},
    botOf: id => rt.state.bots[id],
    roomOf: id => rt.state.rooms[id] ?? (id === 'sess-room-1' ? room : undefined),
    isAdminOf: (target, id) => target.admin === id,
    sessionOfRoom: () => 'sess-room-1',
    chatOf: id => rt.state.bots[id]?.sessionId,
    ensureCapabilities: async () => {},
    publishFeed: () => {},
  }
  installLedger(rt)
  installCoordDb(rt)
  installGroups(rt)
  rt.resolveAgent = async id => (id === 'sess-room-1' ? roomAgent : undefined)

  let failedRound
  const progress = rt.roomProgress
  const set = progress.set.bind(progress)
  progress.set = (key, value) => {
    const isRound = value !== null && typeof value === 'object' && value.starting !== true && Array.isArray(value.slots)
    if (isRound && value.nudge === undefined) {
      const slots = value.slots
      let armed = true
      Object.defineProperty(value, 'slots', {
        configurable: true,
        get() {
          if (armed && value.nudge !== undefined) {
            armed = false
            failedRound = value
            throw new Error('the model call failed mid-turn')
          }
          return slots
        },
      })
    }
    return set(key, value)
  }

  const relayTool = rt.teamTools.find(tool => tool.name === 'group_relay')
  assert.ok(relayTool, 'group_relay is installed')
  rt.roomInbox.set(room.id, [{ text: 'Please look at this' }])
  await relayTool.execute({ roundId: `round-${tag}` }, { agent: roomAgent })
  await waitUntil(
    () => failedRound !== undefined && !rt.roomActive(room.id),
    15_000,
    15,
    () => `round=${failedRound !== undefined} active=${rt.roomActive(room.id)}`,
  )
  return { rt, ctx, room, roomAgent, round: failedRound, warnings, relayTool }
}

describe('#3778 a group round that stops with an error', () => {
  it('ends closed, so nothing treats it as an open round', async () => {
    const { round, warnings, ctx } = await runRoundThatThrows('closed')
    assert.equal(
      round.closed,
      true,
      `a round whose loop threw must still read as closed (warnings: ${JSON.stringify(warnings)})`,
    )
    assert.ok(
      warnings.some(entry => entry.includes('group round in') && entry.includes('stopped') && entry.includes('the model call failed mid-turn')),
      `the round reports that it stopped with an error (warnings: ${JSON.stringify(warnings)})`,
    )
    ctx.dispose()
  })

  it('does not take the next post: a round that already stopped arms no slot', async () => {
    const { rt, ctx, room, roomAgent, round, relayTool } = await runRoundThatThrows('parked')
    const slotsBefore = round.slots.length
    // A round entry that outlives its own finalization is what silenced the room: everything
    // that asks whether a round is open here must see this one as ended.
    rt.roomProgress.set('stale-round', round)
    rt.roomInbox.set(room.id, [{
      botId: 'admin',
      name: 'Admin',
      text: 'Please answer',
      route: roomRequest(['worker']),
    }])
    await relayTool.execute({ roundId: 'round-after' }, { agent: roomAgent })
    assert.equal(
      round.slots.length,
      slotsBefore,
      'a stopped round must not arm a slot for a new post',
    )
    ctx.dispose()
  })
})
