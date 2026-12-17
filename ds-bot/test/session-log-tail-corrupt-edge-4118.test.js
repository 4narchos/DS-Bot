// Boundary coverage for tail-truncated v4 session logs (#4118): partial zstd
// frames, crash points inside an open turn/step or tool call, in-place backups,
// host quarantine guidance, and the fail-closed cases that must stay parse errors.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { test } from 'node:test'
import { constants as zlibConstants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { sessionFormatCatalog as format } from '@deepseek-ai/dsh-session-format-catalog'
import { releasedV4SessionFormatCodec } from '@deepseek-ai/dsh-session-format-v3-to-v4'
import { decompressZstdFrames, inspectSessionLogFile, parseSessionLogBuffer } from '../src/host/session-log-repair.js'
import { checkSessionLog, repairSessionDetailed } from '../bin/repair-session.mjs'
import { install as installRecovery } from '../src/host/session-recovery.js'

function zstdFrame(text) {
  return zstdCompressSync(Buffer.from(text, 'utf8'), {
    params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 },
  })
}

function headerFor(dir, id) {
  return { version: 4, id, createdAt: 1, cwd: dir, isSeeded: false, delegationDepth: 0 }
}

function encodeHeaderLine(header) {
  return `${JSON.stringify(releasedV4SessionFormatCodec.encodeHeader(header, 0))}\n`
}

function encodeRow(row) {
  return `${JSON.stringify(releasedV4SessionFormatCodec.encodeEvent(row))}\n`
}

function framesFor(header, rows) {
  return [zstdFrame(encodeHeaderLine(header)), ...rows.map(row => zstdFrame(encodeRow(row)))]
}

function userRow(seq, text, time) {
  return {
    seq,
    type: 'user/message',
    time,
    surfaceOp: 'append',
    data: createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }),
  }
}

function baseRows() {
  return [
    { seq: 0, type: 'turn/start', time: 1, data: { turn: 1 } },
    { seq: 1, type: 'step/start', time: 2, data: { turn: 1, step: 1 } },
    userRow(2, 'hi', 3),
    { seq: 3, type: 'step/end', time: 4, data: { turn: 1, step: 1 } },
    { seq: 4, type: 'turn/end', time: 5, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
}

function corruptPayloadByte(frame) {
  const bad = Buffer.from(frame)
  const descriptor = bad[4]
  const singleSegment = (descriptor & 0x20) !== 0
  const fcsFlag = (descriptor >>> 6) & 0x03
  const dictIdBytes = [0, 1, 2, 4][descriptor & 0x03]
  const fcsBytes = fcsFlag === 0 ? (singleSegment ? 1 : 0) : (1 << fcsFlag)
  const payloadStart = 5 + (singleSegment ? 0 : 1) + dictIdBytes + fcsBytes + 3
  assert.ok(payloadStart < bad.length, 'test frame must carry a block payload')
  bad[payloadStart] ^= 0xff
  return bad
}

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-4118-edge-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function strictRestore(header, rows) {
  const reader = format.createRestore(header, { recovery: 'strict', validation: 'current' })
  for (const row of rows) reader.decodeRow(format.encodeCurrentEvent(row))
  reader.finish()
}

async function assertRepairedPrefix(dir, corruptPath, rows, { tailCode, compressed = true } = {}) {
  const parsed = parseSessionLogBuffer(readFileSync(corruptPath))
  assert.equal(parsed.events.length, rows.length)
  assert.equal(parsed.frameCount, compressed ? 1 + rows.length : 0)
  assert.ok(parsed.frameIssues.some(issue => issue.code === tailCode), JSON.stringify(parsed.frameIssues))

  const inspected = await inspectSessionLogFile(corruptPath)
  assert.equal(inspected.status, 'repairable')
  assert.equal(inspected.repaired, true)
  assert.equal(inspected.strategy, 'truncate-corrupt-tail')
  assert.equal(inspected.eventCount, rows.length)
  assert.ok(inspected.violations.some(v => v.code === tailCode))

  const checked = checkSessionLog(corruptPath)
  assert.equal(checked.valid, false)
  assert.equal(checked.status, 'repairable')
  assert.equal(checked.repairable, true)
  assert.equal(checked.strategy, 'truncate-corrupt-tail')
  assert.equal(checked.eventCount, rows.length)
  assert.ok(checked.violations.some(v => v.code === tailCode))

  const repairedPath = join(dir, `${basename(corruptPath)}.repaired`)
  const repair = repairSessionDetailed(corruptPath, repairedPath)
  assert.equal(repair.repaired, true)
  assert.equal(repair.status, 'repaired')
  assert.equal(repair.eventCountAfter, rows.length)

  const verified = checkSessionLog(repairedPath)
  assert.equal(verified.valid, true)
  assert.equal(verified.status, 'ok')
  assert.equal(verified.eventCount, rows.length)

  const repaired = parseSessionLogBuffer(readFileSync(repairedPath))
  assert.equal(repaired.frameIssues.length, 0)
  assert.deepEqual(repaired.events.map(event => event.type), rows.map(row => row.type))
  assert.deepEqual(repaired.events.map(event => event.seq), rows.map(row => row.seq))
  strictRestore(repaired.header, repaired.events)
  return { inspected, checked, repair, repaired }
}

test('half frames, cut checksums and cut block headers at the tail are all dropped while the prefix repairs', async (t) => {
  const dir = tempDir(t)
  const rows = baseRows()
  const frames = framesFor(headerFor(dir, 's-4118-truncated'), rows)
  const tail = zstdFrame(encodeRow({ seq: 5, type: 'turn/start', time: 6, data: { turn: 2 } }))
  const cuts = [
    ['half-frame', tail.subarray(0, Math.floor(tail.length / 2))],
    ['cut-checksum', tail.subarray(0, tail.length - 1)],
    ['cut-frame-header', tail.subarray(0, 6)],
  ]
  for (const [name, cut] of cuts) {
    const path = join(dir, `${name}.v4.jsonl.zstd`)
    writeFileSync(path, Buffer.concat([...frames, cut]))
    const { inspected } = await assertRepairedPrefix(dir, path, rows, { tailCode: 'zstd-tail-corrupt' })
    const tailIssue = inspected.violations.find(v => v.code === 'zstd-tail-corrupt')
    assert.match(tailIssue.message, /byte \d+ \(\d+ byte\(s\)\)/)
  }
})

test('a crash inside an open turn or step keeps the readable prefix and passes strict DSH restore', async (t) => {
  const dir = tempDir(t)
  const complete = baseRows()
  const openStep = [
    ...complete,
    { seq: 5, type: 'turn/start', time: 6, data: { turn: 2 } },
    { seq: 6, type: 'step/start', time: 7, data: { turn: 2, step: 1 } },
  ]
  for (const [name, rows] of [['open-step', openStep], ['open-turn', [...complete, { seq: 5, type: 'turn/start', time: 6, data: { turn: 2 } }]]]) {
    const path = join(dir, `${name}.v4.jsonl.zstd`)
    writeFileSync(path, Buffer.concat([...framesFor(headerFor(dir, `s-4118-${name}`), rows), Buffer.from([0x00, 0x01, 0x02, 0x03])]))
    await assertRepairedPrefix(dir, path, rows, { tailCode: 'zstd-tail-corrupt' })
  }
})

test('an open tool call left by a crash between tool/call and tool/result still repairs and validates', async (t) => {
  const dir = tempDir(t)
  const args = '{"command":"pwd"}'
  const assistant = createAssistantMessage({
    content: [{ type: 'tool-call', id: 'call_open', name: 'bash', arguments: args }],
    source: { provider: 'mock', model: 'm' },
  })
  const rows = [
    ...baseRows(),
    { seq: 5, type: 'turn/start', time: 6, data: { turn: 2 } },
    { seq: 6, type: 'step/start', time: 7, data: { turn: 2, step: 1 } },
    userRow(7, 'run pwd', 8),
    { seq: 8, type: 'assistant/message', time: 9, surfaceOp: 'append', data: { turn: 2, step: 1, message: assistant, stream: [] } },
    { seq: 9, type: 'tool/call', time: 10, data: { turn: 2, step: 1, callId: 'call_open', name: 'bash', arguments: args } },
  ]
  const path = join(dir, 'open-tool-call.v4.jsonl.zstd')
  const tail = zstdFrame(encodeRow({ seq: 10, type: 'turn/start', time: 11, data: { turn: 3 } }))
  writeFileSync(path, Buffer.concat([...framesFor(headerFor(dir, 's-4118-tool-call'), rows), tail.subarray(0, tail.length - 2)]))
  await assertRepairedPrefix(dir, path, rows, { tailCode: 'zstd-tail-corrupt' })
})

test('in-place repair writes a byte-identical backup before replacing the corrupt log', (t) => {
  const dir = tempDir(t)
  const rows = baseRows()
  const path = join(dir, 'in-place.v4.jsonl.zstd')
  const original = Buffer.concat([...framesFor(headerFor(dir, 's-4118-in-place'), rows), Buffer.from([0x00, 0x01, 0x02, 0x03])])
  writeFileSync(path, original)

  const repair = repairSessionDetailed(path, undefined, { inPlace: true })
  assert.equal(repair.repaired, true)
  assert.equal(repair.outputPath, path)
  assert.ok(repair.backupPath !== undefined && existsSync(repair.backupPath))
  assert.match(basename(repair.backupPath), /\.corrupt-\d{8}T\d{6}Z(?:-\d+)?\.bak$/)
  assert.deepEqual(readFileSync(repair.backupPath), original)

  const checked = checkSessionLog(path)
  assert.equal(checked.valid, true)
  assert.equal(checked.status, 'ok')
  assert.equal(checked.eventCount, rows.length)
  assert.deepEqual(readdirSync(dir).filter(name => name.endsWith('.tmp')), [])
})

test('session-recovery quarantines tail damage as repairable with the offline recovery command', async (t) => {
  const dir = tempDir(t)
  const rows = baseRows()
  const path = join(dir, 'recovery.v4.jsonl.zstd')
  const bytes = Buffer.concat([...framesFor(headerFor(dir, 's-4118-recovery'), rows), Buffer.from([0x00, 0x01, 0x02, 0x03])])
  writeFileSync(path, bytes)
  const warnings = []
  const rt = { ctx: { effect: () => () => {}, get: () => undefined }, warn: message => warnings.push(message) }
  installRecovery(rt)

  const error = new Error(`session "s-4118-recovery": stored log is corrupt: invalid frame magic (raw log: ${path})`)
  const record = await rt.noteCorruptSession('s-4118-recovery', error)
  assert.equal(record.status, 'repairable')
  assert.equal(record.repairable, true)
  assert.equal(record.logPath, path)
  assert.ok(record.violations.some(v => v.code === 'zstd-tail-corrupt'))
  assert.ok(record.guidance.includes(`ds-bot repair-session "${path}" "${path}.repaired"`))
  assert.match(record.guidance, /ds-bot repair-session --check/)
  assert.doesNotMatch(record.guidance, /unrepairable/i)
  assert.equal(warnings.length, 1)
  assert.equal(rt.corruptSessionOf('s-4118-recovery'), record)
  assert.deepEqual(readFileSync(path), bytes, 'host quarantine must never mutate the corrupt log')

  const decorated = await rt.decorateCorruptSessionError('s-4118-recovery', error)
  assert.equal(decorated.corruptSession?.repairable, true)
  assert.ok(decorated.message.includes('ds-bot repair-session'))
  assert.equal(warnings.length, 1, 'a second attempt must not repeat the quarantine warning')
})

test('fail-closed boundaries: empty file, corrupt header frame, no complete events and middle bad records stay parse errors', async (t) => {
  const dir = tempDir(t)
  const rows = baseRows()
  const frames = framesFor(headerFor(dir, 's-4118-fail-closed'), rows)
  const cases = [
    ['empty', Buffer.alloc(0)],
    ['bad-header-magic', Buffer.concat([Buffer.from([0x00, 0x01, 0x02, 0x03]), ...frames.slice(1)])],
    ['corrupt-header-payload', Buffer.concat([corruptPayloadByte(frames[0]), ...frames.slice(1)])],
    ['header-then-garbage', Buffer.concat([frames[0], Buffer.from([0x00, 0x01, 0x02, 0x03])])],
    ['header-then-partial-only', Buffer.concat([frames[0], zstdFrame('{"seq":0,"type":"turn/start"'), Buffer.from([0x00, 0x01, 0x02, 0x03])])],
  ]
  for (const [name, bytes] of cases) {
    const path = join(dir, `${name}.v4.jsonl.zstd`)
    writeFileSync(path, bytes)
    const inspected = await inspectSessionLogFile(path)
    assert.equal(inspected.status, 'parse-error', name)
    assert.equal(inspected.repaired, false, name)
    const checked = checkSessionLog(path)
    assert.equal(checked.status, 'parse-error', name)
    assert.equal(checked.repairable, false, name)
  }

  const mixed = Buffer.concat([frames[0], zstdFrame('{"seq":0,"type":"user/message","time":1,"data":{}}\nnot-json\n'), ...frames.slice(1)])
  const mixedPath = join(dir, 'middle-invalid-json.v4.jsonl.zstd')
  writeFileSync(mixedPath, mixed)
  assert.throws(() => parseSessionLogBuffer(readFileSync(mixedPath)), /unparsable JSON at event row 1/)
  assert.equal((await inspectSessionLogFile(mixedPath)).status, 'parse-error')

  const notSession = join(dir, 'not-session.v4.jsonl')
  writeFileSync(notSession, '{"type":"settings","version":4}\n')
  assert.equal((await inspectSessionLogFile(notSession)).status, 'parse-error')
  const badHeader = join(dir, 'bad-header.v4.jsonl')
  writeFileSync(badHeader, 'not-json\n')
  assert.equal((await inspectSessionLogFile(badHeader)).status, 'parse-error')
})

test('a plain JSONL log with an unterminated last record keeps the complete prefix', async (t) => {
  const dir = tempDir(t)
  const rows = baseRows()
  const header = headerFor(dir, 's-4118-plain')
  const path = join(dir, 'plain.v4.jsonl')
  const complete = `${encodeHeaderLine(header)}${rows.map(encodeRow).join('')}`
  writeFileSync(path, `${complete}{"seq":5,"type":"turn/start"`)

  const parsed = parseSessionLogBuffer(readFileSync(path))
  assert.equal(parsed.events.length, rows.length)
  assert.ok(parsed.frameIssues.some(issue => issue.code === 'jsonl-tail-truncated'))
  await assertRepairedPrefix(dir, path, rows, { tailCode: 'jsonl-tail-truncated', compressed: false })
})

test('decompressZstdFrames keeps failing closed on truncated or corrupt frames', (t) => {
  const dir = tempDir(t)
  const frames = framesFor(headerFor(dir, 's-4118-strict'), baseRows())
  const event = zstdFrame(encodeRow({ seq: 5, type: 'turn/start', time: 6, data: { turn: 2 } }))
  assert.throws(() => decompressZstdFrames(Buffer.concat([...frames, event.subarray(0, event.length - 1)])), /Truncated Zstandard/)
  assert.throws(() => decompressZstdFrames(Buffer.concat([...frames, event.subarray(0, 8)])), /Truncated Zstandard/)
  assert.throws(() => decompressZstdFrames(Buffer.concat([...frames, Buffer.from([0x00, 0x01, 0x02, 0x03])])), /Invalid Zstandard frame magic/)
  assert.throws(() => decompressZstdFrames(Buffer.concat([...frames, corruptPayloadByte(event)])), /(?:Data corruption detected|Restored data doesn't match checksum)/)
  assert.doesNotThrow(() => zstdDecompressSync(zstdFrame('{"type":"session"}\n')))
})
