import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { CodexEngine } from '../src/host/local-agents/codex.js'
import { ClaudeEngine } from '../src/host/local-agents/claude.js'
import { ENGINES, supportsSecretEnv } from '../src/host/local-agents/engines.js'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const FIXTURE = name => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url))
const FIXTURES = {
  acp: FIXTURE('fake-acp.mjs'),
  codex: FIXTURE('fake-codex.mjs'),
  claude: FIXTURE('fake-claude.mjs'),
}

const user = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
const system = (id, text) => ({ id, role: 'system', content: [{ type: 'text', text }], source: { kind: 'system-prompt' } })
const toolResult = (id, callId, text, isError = false) => ({
  id, role: 'tool', content: [{ type: 'text', text }], toolCallId: callId, isError, source: { kind: 'tool', callId },
})

const options = (sessionId, messages, extra = {}) => ({
  provider: 'local-antigravity',
  model: 'default',
  sessionId,
  messages,
  tools: [{ name: 'message_bot' }],
  signal: AbortSignal.timeout(30_000),
  ...extra,
})

async function collect(stream) {
  const out = { text: '', thinking: '', calls: [], finish: undefined }
  for await (const chunk of stream) {
    if (chunk.type === 'text-delta') out.text += chunk.text
    else if (chunk.type === 'reasoning-delta') out.thinking += chunk.text
    else if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') out.calls.push(chunk.block)
    else if (chunk.type === 'finish') out.finish = chunk.reason
  }
  return out
}

async function waitForChildExit(child, timeoutMs = 5_000) {
  if (child === undefined || child === null) return
  if (child.exitCode !== null || child.signalCode !== null) return
  await new Promise((resolve, reject) => {
    const onDone = () => {
      clearTimeout(timer)
      child.off?.('exit', onDone)
      child.off?.('close', onDone)
      resolve()
    }
    const timer = setTimeout(() => {
      child.off?.('exit', onDone)
      child.off?.('close', onDone)
      reject(new Error(`child pid ${child.pid} did not exit within ${timeoutMs}ms`))
    }, timeoutMs)
    child.once?.('exit', onDone)
    child.once?.('close', onDone)
    if (child.exitCode !== null || child.signalCode !== null) onDone()
  })
}

function withHostProbeEnv(t) {
  const saved = {
    DSH_SECRET_ENV_PROBE: process.env.DSH_SECRET_ENV_PROBE,
    DSH_SECRET_OTHER_PROBE: process.env.DSH_SECRET_OTHER_PROBE,
    DSH_INTERNAL_PROBE: process.env.DSH_INTERNAL_PROBE,
  }
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  process.env.DSH_SECRET_ENV_PROBE = 'unscoped-test-value'
  process.env.DSH_SECRET_OTHER_PROBE = 'unscoped-other-value'
  process.env.DSH_INTERNAL_PROBE = 'host-test-value'
}

function makeAdapter({
  records = {},
  preset = 'workspace-write',
  acpArgs = [],
  claudeArgs = [],
  codexArgs = [],
  customAgents = [{ id: 'fake', name: 'Fake ACP', command: 'x', args: [] }],
  secretEnvForSession,
  prepareSecretEnvForSession,
  specPatch,
} = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'dsb-3755-cwd-'))
  const probeDir = mkdtempSync(join(tmpdir(), 'dsb-3755-probe-'))
  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    customAgents: () => customAgents,
    findExecutable: path => path,
    prepareSecretEnvForSession,
    secretEnvForSession,
    spawnEngine: (kind, route, spec) => {
      const merged = specPatch ? { ...spec, ...specPatch(spec, route) } : spec
      if (kind === 'acp') {
        return new AcpEngine(route, { ...merged, command: process.execPath, args: [FIXTURES.acp, ...acpArgs] }, { findExecutable: path => path })
      }
      if (kind === 'codex') {
        return new CodexEngine(route, { ...merged, command: process.execPath, args: [FIXTURES.codex, ...codexArgs] }, { findExecutable: path => path })
      }
      return new ClaudeEngine(route, { ...merged, command: process.execPath, args: [FIXTURES.claude, ...claudeArgs] }, { findExecutable: path => path })
    },
    record: sessionId => records[sessionId],
    saveRecord: (sessionId, record) => { records[sessionId] = record },
    presetFor: () => preset,
    reviewFor: () => false,
    cwdFor: async () => cwd,
    probeCwd: () => probeDir,
    toolsFor: () => [{ name: 'message_bot', description: 'Message another Bot', parameters: { type: 'object', properties: {} } }],
  })
  const origDispose = adapter.dispose.bind(adapter)
  adapter.dispose = async () => {
    try { await origDispose() } finally {
      rmSync(cwd, { recursive: true, force: true })
      rmSync(probeDir, { recursive: true, force: true })
    }
  }
  return adapter
}

test('supportsSecretEnv declares explicit per-engine capability and honors opt-out', () => {
  assert.equal(supportsSecretEnv(ENGINES['local-codex-cli']), true)
  assert.equal(supportsSecretEnv(ENGINES['local-claude-code']), true)
  assert.equal(supportsSecretEnv(ENGINES['local-antigravity']), true)
  assert.equal(supportsSecretEnv(ENGINES['local-devin-cli']), true)
  assert.equal(supportsSecretEnv(ENGINES['local-cursor-cli']), true)
  assert.equal(supportsSecretEnv({ kind: 'acp', name: 'Custom ACP' }), true)
  assert.equal(supportsSecretEnv({ kind: 'acp', name: 'Shared Daemon ACP', supportsSecretEnv: false }), false)
  assert.equal(supportsSecretEnv(undefined), false)
})

test('Antigravity ACP injects scoped secrets per session, blocks host leaks, isolates cross-Bot, and refreshes on grant/rotate/revoke (#3755)', async (t) => {
  withHostProbeEnv(t)
  const secretDir = mkdtempSync(join(tmpdir(), 'dsb-3755-sf-'))
  t.after(() => rmSync(secretDir, { recursive: true, force: true }))
  const secretFile = join(secretDir, 'env.secret')
  writeFileSync(secretFile, 'scoped-file-value', { mode: 0o600 })

  const records = {}
  const prepared = []
  const envBySession = {
    'bot-a': {},
    'bot-b': { DSH_SECRET_OTHER_PROBE: 'other-bot-value' },
    denied: {},
  }
  const adapter = makeAdapter({
    records,
    acpArgs: ['--agy-modes'],
    prepareSecretEnvForSession: async (sessionId) => { prepared.push(sessionId) },
    secretEnvForSession: sessionId => ({ ...envBySession[sessionId] }),
  })
  t.after(() => adapter.dispose())

  const probe = async (sessionId, messageId) => {
    const out = await collect(adapter.stream(options(sessionId, [user(messageId, 'show-shell-env')], { provider: 'local-antigravity' })))
    return JSON.parse(out.text)
  }

  // Starts unauthorized: no secret granted and host DSH_SECRET_* / DSH_* never leak.
  const deniedInitial = await probe('denied', 'm1')
  assert.equal(deniedInitial.granted, false)
  assert.equal(deniedInitial.inherited, false)
  assert.equal(deniedInitial.internal, false)
  assert.equal(deniedInitial.otherBot, false)

  const aBefore = await probe('bot-a', 'm1')
  assert.equal(aBefore.granted, false)
  assert.equal(aBefore.inherited, false)
  assert.equal(aBefore.internal, false)
  assert.equal(aBefore.otherBot, false)
  assert.ok(prepared.includes('bot-a'), 'prepareSecretEnvForSession ran for Antigravity ACP')

  // Cross-Bot isolation: Bot B gets ONLY Bot B's secret, never Bot A's or host's.
  const bProbe = await probe('bot-b', 'm1')
  assert.equal(bProbe.granted, false)
  assert.equal(bProbe.otherBot, true)
  assert.equal(bProbe.inherited, false)
  assert.equal(bProbe.internal, false)
  assert.notEqual(bProbe.pid, aBefore.pid, 'Bot A and Bot B run in distinct Antigravity processes')

  // Mid-conversation grant (no restart): Bot A sees its new env secret and file-mode secret immediately.
  envBySession['bot-a'] = {
    DSH_SECRET_ENV_PROBE: 'scoped-test-value',
    DSH_SECRET_FILE_ENV_PROBE: secretFile,
  }
  const aGranted = await probe('bot-a', 'm2')
  assert.equal(aGranted.granted, true)
  assert.equal(aGranted.fileGranted, true)
  assert.equal(aGranted.inherited, false)
  assert.equal(aGranted.internal, false)
  assert.equal(aGranted.otherBot, false)
  assert.notEqual(aGranted.pid, aBefore.pid, 'process recycled on mid-conversation grant')

  // Secrets must never leak into persisted session records.
  const serializedRecords = JSON.stringify(records)
  assert.equal(serializedRecords.includes('scoped-test-value'), false)
  assert.equal(serializedRecords.includes('other-bot-value'), false)

  // Rotation: Bot A picks up rotated value without restart.
  envBySession['bot-a'] = { DSH_SECRET_ENV_PROBE: 'rotated-test-value' }
  const aRotated = await probe('bot-a', 'm3')
  assert.equal(aRotated.granted, false)
  assert.equal(aRotated.rotated, true)
  assert.equal(aRotated.inherited, false)
  assert.notEqual(aRotated.pid, aGranted.pid)

  // Revocation + secretsChanged(): idle Bot A child exits immediately; unaffected Bot B stays alive.
  const agyEngine = adapter.live.get('bot-a').engine
  const aWorker = agyEngine.workerOf(adapter.live.get('bot-a').engineSession)
  const bWorker = agyEngine.workerOf(adapter.live.get('bot-b').engineSession)
  const aChild = aWorker.child
  const bChild = bWorker.child

  envBySession['bot-a'] = {}
  await adapter.secretsChanged()
  assert.equal(adapter.live.has('bot-a'), false, 'revoked idle Antigravity live was removed')
  await waitForChildExit(aChild)
  assert.equal(adapter.live.has('bot-b'), true, 'unaffected Bot B stayed live')
  assert.equal(bChild.exitCode, null, 'unaffected Bot B child stayed running')

  // Next note() and stream() on Bot A both observe revoked state.
  const note = JSON.parse(await adapter.note('bot-a', 'show-shell-env', AbortSignal.timeout(30_000)))
  assert.equal(note.granted, false)
  assert.equal(note.rotated, false)
  assert.equal(note.inherited, false)
  const aAfterRevoke = await probe('bot-a', 'm4')
  assert.equal(aAfterRevoke.granted, false)
  assert.equal(aAfterRevoke.rotated, false)
  assert.equal(aAfterRevoke.inherited, false)
  assert.equal(aAfterRevoke.otherBot, false)
})

test('shared-process ACP isolates secret-bearing sessions away from shared peer, preserves sibling peer, and handles grant/revoke cleanly (#3755)', async (t) => {
  withHostProbeEnv(t)
  const records = {}
  const envBySession = {
    'bot-a': {},
    'bot-b': { DSH_SECRET_OTHER_PROBE: 'other-bot-value' },
    'sibling-nosecret': {},
  }
  const adapter = makeAdapter({
    records,
    secretEnvForSession: sessionId => ({ ...envBySession[sessionId] }),
  })
  t.after(() => adapter.dispose())

  const probe = async (sessionId, messageId) => {
    const out = await collect(adapter.stream(options(sessionId, [user(messageId, 'show-shell-env')], { provider: 'local-acp-fake' })))
    return JSON.parse(out.text)
  }

  // Two non-secret sessions share the route's shared ACP peer as before.
  const sibling1 = await probe('sibling-nosecret', 'm1')
  const aInitial = await probe('bot-a', 'm1')
  assert.equal(sibling1.granted, false)
  assert.equal(sibling1.inherited, false)
  assert.equal(sibling1.internal, false)
  assert.equal(aInitial.pid, sibling1.pid, 'non-secret sessions still share the route peer')
  const sharedPid = sibling1.pid

  // Bot B has a secret -> isolated in its own worker process, NEVER polluting the shared peer.
  const bProbe = await probe('bot-b', 'm1')
  assert.equal(bProbe.otherBot, true)
  assert.equal(bProbe.granted, false)
  assert.equal(bProbe.inherited, false)
  assert.notEqual(bProbe.pid, sharedPid, 'secret-bearing session must not share the route peer')

  // Sibling on shared peer still sees zero secrets.
  const sibling2 = await probe('sibling-nosecret', 'm2')
  assert.equal(sibling2.pid, sharedPid)
  assert.equal(sibling2.otherBot, false)
  assert.equal(sibling2.granted, false)

  // Mid-conversation grant to Bot A: Bot A leaves shared peer into its own isolated worker; sibling stays on shared peer!
  envBySession['bot-a'] = { DSH_SECRET_ENV_PROBE: 'scoped-test-value' }
  const aGranted = await probe('bot-a', 'm2')
  assert.equal(aGranted.granted, true)
  assert.equal(aGranted.otherBot, false)
  assert.equal(aGranted.inherited, false)
  assert.equal(aGranted.internal, false)
  assert.notEqual(aGranted.pid, sharedPid)
  assert.notEqual(aGranted.pid, bProbe.pid, 'Bot A and Bot B have separate isolated workers')

  const sharedEngine = adapter.live.get('bot-a').engine
  const aSecretWorker = sharedEngine.workerOf(adapter.live.get('bot-a').engineSession)
  const aSecretChild = aSecretWorker.child
  assert.ok(aSecretChild, 'secret worker owns its own child process')

  // Revoking Bot A's secret closes Bot A's secret worker via secretsChanged() without disturbing sibling or Bot B.
  envBySession['bot-a'] = {}
  await adapter.secretsChanged()
  assert.equal(adapter.live.has('bot-a'), false)
  await waitForChildExit(aSecretChild)
  assert.equal(adapter.live.has('sibling-nosecret'), true)
  assert.equal(adapter.live.has('bot-b'), true)

  // note() on Bot A sees revoked env; next stream() on Bot A sees revoked env; sibling still on original sharedPid.
  const note = JSON.parse(await adapter.note('bot-a', 'show-shell-env', AbortSignal.timeout(30_000)))
  assert.equal(note.granted, false)
  assert.equal(note.inherited, false)

  const aAfter = await probe('bot-a', 'm3')
  assert.equal(aAfter.granted, false)
  assert.equal(aAfter.otherBot, false)
  assert.equal(aAfter.inherited, false)

  const sibling3 = await probe('sibling-nosecret', 'm3')
  assert.equal(sibling3.pid, sharedPid, 'sibling on shared peer stayed undisturbed across grant and revoke')
  assert.equal(sibling3.granted, false)
  assert.equal(sibling3.otherBot, false)
})

test('shared-process ACP without session/close transitions cleanly between shared peer and isolated secret worker (#3755)', async (t) => {
  withHostProbeEnv(t)
  const records = {}
  let granted = false
  const adapter = makeAdapter({
    records,
    acpArgs: ['--no-session-close'],
    secretEnvForSession: sessionId => (granted && sessionId === 's1' ? { DSH_SECRET_ENV_PROBE: 'scoped-test-value' } : {}),
  })
  t.after(() => adapter.dispose())

  const probe = async (sessionId, messageId) => {
    const out = await collect(adapter.stream(options(sessionId, [user(messageId, 'show-shell-env')], { provider: 'local-acp-fake' })))
    return JSON.parse(out.text)
  }

  const keepAlive = await probe('keeper', 'm1')
  const before = await probe('s1', 'm1')
  assert.equal(before.pid, keepAlive.pid)
  assert.equal(before.granted, false)

  granted = true
  const during = await probe('s1', 'm2')
  assert.equal(during.granted, true)
  assert.notEqual(during.pid, keepAlive.pid)

  granted = false
  const after = await probe('s1', 'm3')
  assert.equal(after.granted, false)
  assert.equal(after.inherited, false)
  // Shared peer could not unload s1, so s1 must recover in a clean worker rather than reusing stale shared state.
  assert.notEqual(after.pid, during.pid)
  assert.notEqual(after.pid, keepAlive.pid)
})

test('ACP replaces its process cleanly when secrets change while suspended on a bridged call (#3755)', async (t) => {
  withHostProbeEnv(t)
  let granted = true
  const records = {}
  const adapter = makeAdapter({
    records,
    acpArgs: ['--agy-modes'],
    secretEnvForSession: sessionId => (granted && sessionId === 's1' ? { DSH_SECRET_ENV_PROBE: 'scoped-test-value' } : {}),
  })
  t.after(() => adapter.dispose())

  const messages = [user('m1', 'ask-permission')]
  const first = await collect(adapter.stream(options('s1', messages, { provider: 'local-antigravity' })))
  const call = first.calls.find(entry => entry.name === 'approve_agent_action')
  assert.ok(call, 'approval came as a card')
  const firstLive = adapter.live.get('s1')
  const firstWorker = firstLive.engine.workerOf(firstLive.engineSession)
  const firstChild = firstWorker.child
  assert.equal(firstLive.state, 'suspended')

  // Revoke secret while suspended, then settle the tool call.
  granted = false
  const resumed = await collect(adapter.stream(options(
    's1',
    [...messages, toolResult('t1', call.id, '{"decision":"allow"}', false)],
    { provider: 'local-antigravity' },
  )))
  assert.equal(resumed.finish?.kind, 'stop')
  await waitForChildExit(firstChild)

  const envCheck = await collect(adapter.stream(options(
    's1',
    [...messages, toolResult('t1', call.id, '{"decision":"allow"}', false), user('m2', 'show-shell-env')],
    { provider: 'local-antigravity' },
  )))
  const parsed = JSON.parse(envCheck.text)
  assert.equal(parsed.granted, false)
  assert.equal(parsed.inherited, false)
  assert.equal(parsed.internal, false)
})

test('Claude Code injects scoped secrets per session, blocks host leaks, isolates cross-Bot, and refreshes on grant/rotate/revoke (#3755)', async (t) => {
  withHostProbeEnv(t)
  const secretDir = mkdtempSync(join(tmpdir(), 'dsb-3755-claude-sf-'))
  t.after(() => rmSync(secretDir, { recursive: true, force: true }))
  const secretFile = join(secretDir, 'env.secret')
  writeFileSync(secretFile, 'scoped-file-value', { mode: 0o600 })

  const records = {}
  const prepared = []
  const envBySession = {
    'bot-a': {},
    'bot-b': { DSH_SECRET_OTHER_PROBE: 'other-bot-value' },
    denied: {},
  }
  const adapter = makeAdapter({
    records,
    prepareSecretEnvForSession: async (sessionId) => { prepared.push(sessionId) },
    secretEnvForSession: sessionId => ({ ...envBySession[sessionId] }),
  })
  t.after(() => adapter.dispose())

  const probe = async (sessionId, messageId) => {
    const out = await collect(adapter.stream(options(sessionId, [user(messageId, 'show-shell-env')], { provider: 'local-claude-code' })))
    return JSON.parse(out.text)
  }

  const deniedInitial = await probe('denied', 'm1')
  assert.equal(deniedInitial.granted, false)
  assert.equal(deniedInitial.inherited, false)
  assert.equal(deniedInitial.internal, false)

  const aBefore = await probe('bot-a', 'm1')
  assert.equal(aBefore.granted, false)
  assert.equal(aBefore.inherited, false)
  assert.equal(aBefore.otherBot, false)
  assert.ok(prepared.includes('bot-a'), 'prepareSecretEnvForSession ran for Claude Code')

  const bProbe = await probe('bot-b', 'm1')
  assert.equal(bProbe.granted, false)
  assert.equal(bProbe.otherBot, true)
  assert.equal(bProbe.inherited, false)
  assert.notEqual(bProbe.pid, aBefore.pid)

  // Mid-conversation grant (env + file mode).
  envBySession['bot-a'] = {
    DSH_SECRET_ENV_PROBE: 'scoped-test-value',
    DSH_SECRET_FILE_ENV_PROBE: secretFile,
  }
  const aGranted = await probe('bot-a', 'm2')
  assert.equal(aGranted.granted, true)
  assert.equal(aGranted.fileGranted, true)
  assert.equal(aGranted.inherited, false)
  assert.equal(aGranted.internal, false)
  assert.equal(aGranted.otherBot, false)
  assert.notEqual(aGranted.pid, aBefore.pid)

  // Rotation.
  envBySession['bot-a'] = { DSH_SECRET_ENV_PROBE: 'rotated-test-value' }
  const aRotated = await probe('bot-a', 'm3')
  assert.equal(aRotated.granted, false)
  assert.equal(aRotated.rotated, true)
  assert.notEqual(aRotated.pid, aGranted.pid)

  // Revocation + secretsChanged(): closes idle Bot A process immediately without disturbing Bot B.
  const aChild = adapter.live.get('bot-a').engineSession.child
  const bChild = adapter.live.get('bot-b').engineSession.child
  envBySession['bot-a'] = {}
  await adapter.secretsChanged()
  assert.equal(adapter.live.has('bot-a'), false)
  await waitForChildExit(aChild)
  assert.equal(adapter.live.has('bot-b'), true)
  assert.equal(bChild.exitCode, null)

  // note() and subsequent turn on Bot A see revoked state.
  const note = JSON.parse(await adapter.note('bot-a', 'show-shell-env', AbortSignal.timeout(30_000)))
  assert.equal(note.granted, false)
  assert.equal(note.rotated, false)
  assert.equal(note.inherited, false)
  const aAfter = await probe('bot-a', 'm4')
  assert.equal(aAfter.granted, false)
  assert.equal(aAfter.rotated, false)
  assert.equal(aAfter.inherited, false)
  assert.equal(aAfter.otherBot, false)
})

test('Claude Code replaces its process cleanly when secrets change while suspended on a bridged call (#3755)', async (t) => {
  withHostProbeEnv(t)
  let granted = true
  const records = {}
  const adapter = makeAdapter({
    records,
    secretEnvForSession: sessionId => (granted && sessionId === 's1' ? { DSH_SECRET_ENV_PROBE: 'scoped-test-value' } : {}),
  })
  t.after(() => adapter.dispose())

  const messages = [user('m1', 'ask-claude-perm')]
  const first = await collect(adapter.stream(options('s1', messages, { provider: 'local-claude-code' })))
  const call = first.calls.find(entry => entry.name === 'approve_agent_action')
  assert.ok(call, 'Claude permission came as a card')
  const firstLive = adapter.live.get('s1')
  const firstChild = firstLive.engineSession.child
  assert.equal(firstLive.state, 'suspended')

  granted = false
  const resumed = await collect(adapter.stream(options(
    's1',
    [...messages, toolResult('t1', call.id, '{"decision":"allow"}', false)],
    { provider: 'local-claude-code' },
  )))
  assert.equal(resumed.finish?.kind, 'stop')
  await waitForChildExit(firstChild)

  const envCheck = await collect(adapter.stream(options(
    's1',
    [...messages, toolResult('t1', call.id, '{"decision":"allow"}', false), user('m2', 'show-shell-env')],
    { provider: 'local-claude-code' },
  )))
  const parsed = JSON.parse(envCheck.text)
  assert.equal(parsed.granted, false)
  assert.equal(parsed.inherited, false)
  assert.equal(parsed.internal, false)
})

test('an engine opting out with supportsSecretEnv: false never receives secret env and list_secrets reports unavailability truthfully', async (t) => {
  withHostProbeEnv(t)
  const recDir = mkdtempSync(join(tmpdir(), 'dsb-3755-rec-'))
  t.after(() => rmSync(recDir, { recursive: true, force: true }))
  const recordPath = join(recDir, 'acp.jsonl')
  const records = {}
  const adapter = makeAdapter({
    records,
    acpArgs: ['--record', recordPath],
    customAgents: [{ id: 'noshare', name: 'No Secret Env ACP', command: 'x', args: [] }],
    specPatch: (spec) => ({ ...spec, supportsSecretEnv: false }),
    secretEnvForSession: () => ({ DSH_SECRET_ENV_PROBE: 'scoped-test-value' }),
  })
  t.after(() => adapter.dispose())

  // Override specOf so adapter itself sees supportsSecretEnv: false.
  const origSpecOf = adapter.specOf.bind(adapter)
  adapter.specOf = (route) => {
    const spec = origSpecOf(route)
    return spec === undefined ? undefined : { ...spec, supportsSecretEnv: false }
  }

  const out = await collect(adapter.stream(options(
    's1',
    [system('sys', 'Base instructions'), user('m1', 'show-shell-env')],
    { provider: 'local-acp-noshare' },
  )))
  const parsed = JSON.parse(out.text)
  assert.equal(parsed.granted, false, 'opted-out engine must never receive secret env')
  assert.equal(parsed.inherited, false)

  const rpcLog = readFileSync(recordPath, 'utf8')
  assert.match(rpcLog, /Shell environment injection for DS Bot Secrets.*unavailable on this local agent/i)

  // list_secrets must truthfully state shell env injection is unavailable when capability says supportsSecretEnv: false.
  const home = mkdtempSync(join(tmpdir(), 'dsb-3755-secrets-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['m1'],
    revision: 1,
    bots: {
      m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief', lab: 'deepseek', instructions: '', createdAt: 1 },
      b1: { id: 'b1', sessionId: 'b1', name: 'Worker', role: 'Dev', lab: 'deepseek', instructions: '', createdAt: 2 },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))
  const ctx = fakeContext()
  t.after(() => ctx.dispose())
  const rt = createRuntime(ctx, { home })
  await rt.load()
  const saved = await rt.secretEndpoint('secret-set', { name: 'MY_TOKEN', value: 'real-secret-value-1234', scope: ['b1'], purpose: 'API access' })
  assert.equal(saved.name, 'MY_TOKEN')
  const listTool = rt.teamTools.find(tool => tool.name === 'list_secrets')

  rt.localAgentCapability = () => ({ isLocalAgent: true, engineKind: 'acp', supportsSecretEnv: false })
  const listed = await listTool.execute({}, { agent: { id: 'b1', session: { id: 'b1' } } })
  assert.match(listed, /unavailable on this local agent/i)
  assert.doesNotMatch(listed, /you may use it as \$DSH_SECRET_MY_TOKEN/)
  assert.equal(listed.includes('real-secret-value-1234'), false)

  // Flip capability to supported -> list_secrets promises $DSH_SECRET_MY_TOKEN again.
  rt.localAgentCapability = () => ({ isLocalAgent: true, engineKind: 'acp', supportsSecretEnv: true })
  const listedSupported = await listTool.execute({}, { agent: { id: 'b1', session: { id: 'b1' } } })
  assert.match(listedSupported, /you may use it as \$DSH_SECRET_MY_TOKEN/)
})

test('ephemeral ask() and cwdPerProcess ACP never borrow secret-isolated workers or leak session secrets (#3755)', async (t) => {
  withHostProbeEnv(t)
  const records = {}
  const adapter = makeAdapter({
    records,
    customAgents: [
      { id: 'fake', name: 'Fake ACP', command: 'x', args: [] },
      { id: 'cwdshared', name: 'Cwd Shared ACP', command: 'x', args: [] },
    ],
    specPatch: (spec, route) => (route === 'local-acp-cwdshared' ? { ...spec, cwdPerProcess: true, sessionPerProcess: false } : spec),
    secretEnvForSession: sessionId => (sessionId === 'authorized' ? { DSH_SECRET_ENV_PROBE: 'scoped-test-value' } : {}),
  })
  t.after(() => adapter.dispose())

  const origSpecOf = adapter.specOf.bind(adapter)
  adapter.specOf = (route) => {
    const spec = origSpecOf(route)
    if (spec !== undefined && route === 'local-acp-cwdshared') return { ...spec, cwdPerProcess: true, sessionPerProcess: false }
    return spec
  }

  for (const provider of ['local-antigravity', 'local-acp-fake', 'local-acp-cwdshared', 'local-claude-code']) {
    const out = await collect(adapter.stream(options('authorized', [user('m1', 'show-shell-env')], { provider })))
    const liveProbe = JSON.parse(out.text)
    assert.equal(liveProbe.granted, true, `${provider}: authorized session receives secret`)
    assert.equal(liveProbe.inherited, false, `${provider}: host env never leaks`)

    const sideText = await adapter.ask('authorized', { system: 'System prompt', prompt: 'show-shell-env', signal: AbortSignal.timeout(30_000) })
    const sideProbe = JSON.parse(sideText)
    assert.equal(sideProbe.granted, false, `${provider}: ephemeral ask() must never receive Bot secrets`)
    assert.equal(sideProbe.inherited, false, `${provider}: ephemeral ask() must never inherit host secrets`)
    assert.notEqual(sideProbe.pid, liveProbe.pid, `${provider}: ephemeral ask() must not share secret-bearing process`)

    await adapter.closeSession('authorized')
  }
})

test('idle-closed shared-process ACP session with retained MCP cleanly evicts retained entry when granted a secret (#3755)', async (t) => {
  withHostProbeEnv(t)
  const records = {}
  let granted = false
  const adapter = makeAdapter({
    records,
    secretEnvForSession: sessionId => (granted && sessionId === 's1' ? { DSH_SECRET_ENV_PROBE: 'scoped-test-value' } : {}),
  })
  t.after(() => adapter.dispose())

  const probe = async (sessionId, messageId) => {
    const out = await collect(adapter.stream(options(sessionId, [user(messageId, 'show-shell-env')], { provider: 'local-acp-fake' })))
    return JSON.parse(out.text)
  }

  const keeper = await probe('keeper', 'm1')
  const before = await probe('s1', 'm1')
  assert.equal(before.pid, keeper.pid)
  assert.equal(before.granted, false)

  // Idle-close s1 while keeper keeps the shared peer warm -> s1 retains its MCP on the shared peer.
  const liveS1 = adapter.live.get('s1')
  const sharedEngine = liveS1.engine
  await adapter.closeLive(liveS1, { idle: true })
  assert.equal(adapter.live.has('s1'), false)
  assert.equal(sharedEngine.retainedMcps.has('s1'), true, 's1 retained its MCP while idle on shared peer')
  const oldRetainedMcp = sharedEngine.retainedMcps.get('s1').mcp

  // Grant secret while s1 is idle-closed; next turn must evict the retained MCP and spawn an isolated secret worker.
  granted = true
  const after = await probe('s1', 'm2')
  assert.equal(after.granted, true)
  assert.equal(after.inherited, false)
  assert.notEqual(after.pid, keeper.pid)
  assert.equal(sharedEngine.retainedMcps.has('s1'), false, 'old retained MCP entry was evicted')
  assert.equal(oldRetainedMcp.closed, true, 'old retained MCP server was closed')
})
