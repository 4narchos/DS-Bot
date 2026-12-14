import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import PermissionPresetService from '@deepseek-ai/dsh-permission-presets'
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy'
import { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy'
import { SessionId } from '@deepseek-ai/dsh-session'
import ApprovalService, { setApprovalPolicy } from '@deepseek-ai/dsh-user-approval'
import { createRuntime } from '../index.js'
import { gateScope } from '../src/host/browser/gate.js'
import { fakeContext } from './fake-ctx.js'

async function createRealPermissionStack(t, { defaultPreset = 'workspace-write', approvalPolicy = 'ask' } = {}) {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  ctx.provide('shell', { sandboxMode: 'workspace-write', resolve: spec => spec })
  await ctx.plugin(SandboxPolicy, { defaultMode: 'workspace-write' })
  await ctx.plugin(ApprovalService, { policy: approvalPolicy })
  await ctx.plugin(PermissionPresetService, {
    presets: {
      'read-only': { sandbox: 'read-only', approval: 'ask' },
      'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
      'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
    },
    defaultPreset,
  })
  const autoDispose = ctx.permissionPresets.registerAuto(() => {})
  t.after(async () => {
    await autoDispose()
    await ctx.fiber.dispose()
  })
  return {
    dsh: ctx,
    approval: ctx.approval,
    permissionPresets: ctx.permissionPresets,
    sandboxPolicy: ctx.sandboxPolicy,
    sessionProjections: ctx.sessionProjections,
    agentsOf(map = new Map()) {
      return {
        get: id => map.get(id),
        list: () => [...map.values()],
        turnBoundaryOf: session => ctx.agents.turnBoundaryOf(session),
      }
    },
    async makeSession(id, preset, meta, { openTurn = true } = {}) {
      const session = await ctx.sessions.create(SessionId(id), meta ? { meta } : undefined)
      if (preset !== undefined) ctx.permissionPresets.set(session, preset)
      if (openTurn) session.append('turn/start', { turn: 1 })
      return session
    },
  }
}

async function createRealPtcRuntime(t) {
  const [
    { default: FsLocal },
    { default: SubprocessLocal },
    { default: SandboxLocal },
    { default: NodePtcRuntime },
  ] = await Promise.all([
    import('@deepseek-ai/dsh-fs-local'),
    import('@deepseek-ai/dsh-subprocess-local'),
    import('@deepseek-ai/dsh-sandbox-local'),
    import('@deepseek-ai/dsh-ptc-runtime-node'),
  ])
  const host = new Context()
  await mountAgentLoopTestDependencies(host)
  await host.plugin(FsLocal)
  await host.plugin(SubprocessLocal)
  await host.plugin(SandboxLocal)
  await host.plugin(SandboxPolicy, { defaultMode: 'workspace-write' })
  await host.plugin(NodePtcRuntime, { executionMode: 'per-call', timeoutMs: 30000 })
  t.after(async () => { await host.fiber.dispose() })
  return host.get('ptcRuntime')
}

function makeRuntime(t, { team, services = {}, config = {} }) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-full-access-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  const ctx = fakeContext({ services })
  const rt = createRuntime(ctx, { home, ...config })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  return { home, ctx, rt }
}

test('real DSH ApprovalService + PermissionPresetService: Full access auto-allows action approvals while narrower/auto/custom/downgraded sessions stay gated', async (t) => {
  const stack = await createRealPermissionStack(t)
  const fullSession = await stack.makeSession('b-full', 'danger-full-access')
  const wsSession = await stack.makeSession('b-ws', 'workspace-write')
  const roSession = await stack.makeSession('b-ro', 'read-only')
  const autoSession = await stack.makeSession('b-auto', 'auto')
  const customAskSession = await stack.makeSession('b-custom-ask', 'danger-full-access')
  setApprovalPolicy(customAskSession, 'ask')
  const customNeverSession = await stack.makeSession('b-custom-never', 'workspace-write')
  setApprovalPolicy(customNeverSession, 'never')
  const groupSession = await stack.makeSession('g-full-in-ws', 'workspace-write')
  const reviewSession = await stack.makeSession('b-review', 'workspace-write')

  // Confirm real DSH behavior: under danger-full-access, ApprovalService.request()
  // deterministically returns 'rejected' without invoking any answerer.
  let dshWaterfallHits = 0
  stack.dsh.on('approval/request', () => {
    dshWaterfallHits += 1
    return 'allowed-once'
  })
  assert.equal(
    await stack.approval.request({ agent: { id: 'b-full', session: fullSession }, toolName: 'schedule_script', reason: 'probe' }),
    'rejected',
    'real DSH ApprovalService must auto-reject under danger-full-access (approval: never)',
  )
  assert.equal(dshWaterfallHits, 0)

  // Spy on private ApprovalService.effectivePolicy and deprecated sessionProjections.stateOf
  // to prove DS Bot never calls either.
  const privateGuard = Object.create(stack.approval)
  Object.defineProperty(privateGuard, 'effectivePolicy', {
    value() { throw new Error('private ApprovalService.effectivePolicy must not be called') },
  })
  privateGuard.overrideOf = session => stack.approval.overrideOf(session)
  privateGuard.request = req => stack.approval.request(req)
  privateGuard.setPolicy = (agent, policy) => stack.approval.setPolicy(agent, policy)

  const projectionsGuard = Object.create(stack.sessionProjections)
  Object.defineProperty(projectionsGuard, 'stateOf', {
    value() { throw new Error('deprecated sessionProjections.stateOf must not be called') },
  })
  Object.defineProperty(fullSession, 'eventAt', {
    configurable: true,
    value() { throw new Error('deprecated session.eventAt must not be called') },
  })

  const agentsMap = new Map()
  const team = {
    version: 1,
    mainBotIds: ['b-full'],
    revision: 1,
    bots: {
      'b-full': { id: 'b-full', sessionId: 'b-full', name: 'Full', role: 'Ops', permission: 'danger-full-access', instructions: '', createdAt: 1 },
      'b-ws': { id: 'b-ws', sessionId: 'b-ws', name: 'WS', role: 'Dev', permission: 'workspace-write', instructions: '', createdAt: 2 },
      'b-ro': { id: 'b-ro', sessionId: 'b-ro', name: 'RO', role: 'Audit', permission: 'read-only', instructions: '', createdAt: 3 },
      'b-review': { id: 'b-review', sessionId: 'b-review', name: 'Rev', role: 'Review', permission: 'review', instructions: '', createdAt: 4 },
    },
    rooms: {
      r1: {
        id: 'r1',
        name: 'Bounded Group',
        named: true,
        members: ['b-full'],
        admin: 'b-full',
        mode: 'admin',
        permission: 'workspace-write',
        sessions: { 'b-full': 'g-full-in-ws' },
        createdAt: 5,
      },
    },
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }

  const { rt } = makeRuntime(t, {
    team,
    services: {
      approval: privateGuard,
      permissionPresets: stack.permissionPresets,
      sandboxPolicy: stack.sandboxPolicy,
      sessionProjections: projectionsGuard,
      agents: stack.agentsOf(agentsMap),
    },
  })
  await rt.load()

  const fullAgent = { id: 'b-full', session: fullSession }
  const wsAgent = { id: 'b-ws', session: wsSession }
  const roAgent = { id: 'b-ro', session: roSession }
  const autoAgent = { id: 'b-auto', session: autoSession }
  const customAskAgent = { id: 'b-custom-ask', session: customAskSession }
  const customNeverAgent = { id: 'b-custom-never', session: customNeverSession }
  const groupAgent = { id: 'g-full-in-ws', session: groupSession }
  const reviewAgent = { id: 'b-review', session: reviewSession }
  for (const agent of [fullAgent, wsAgent, roAgent, autoAgent, customAskAgent, customNeverAgent, groupAgent, reviewAgent]) {
    agentsMap.set(agent.id, agent)
  }

  assert.equal(rt.isFullAccessSession(fullAgent), true)
  assert.equal(rt.isFullAccessSession(wsAgent), false)
  assert.equal(rt.isFullAccessSession(roAgent), false)
  assert.equal(rt.isFullAccessSession(autoAgent), false, 'Auto review pairs danger-full-access with ask and must not auto-allow')
  assert.equal(rt.isFullAccessSession(customAskAgent), false, 'Custom danger-full-access + ask must not auto-allow')
  assert.equal(rt.isFullAccessSession(customNeverAgent), false, 'Headless workspace-write + never must fail closed')
  assert.equal(rt.isFullAccessSession(groupAgent), false, 'Bounded group override must override Bot full-access')
  assert.equal(rt.isFullAccessSession(reviewAgent), false, 'DS Bot review mode must not auto-allow')
  assert.equal(rt.isFullAccessSession({ id: 'b-full' }), false, 'Missing session must fail closed')

  // requestActionApproval auto-allows Full access without creating any pending approval card.
  assert.equal(
    await rt.requestActionApproval({ agent: fullAgent, toolName: 'schedule_script', reason: 'Create script' }, { kind: 'script-schedule' }),
    'allowed-once',
  )
  assert.equal(rt.approvalsView().length, 0)

  // An aborted signal still fails closed as 'cancelled' even under Full access.
  const aborted = new AbortController()
  aborted.abort()
  assert.equal(
    await rt.requestActionApproval({ agent: fullAgent, toolName: 'schedule_script', reason: 'Create script', signal: aborted.signal }, { kind: 'script-schedule' }),
    'cancelled',
  )

  // Non-full-access sessions still go through DSH approval (and Auto/WS hit the real DSH waterfall).
  assert.equal(
    await rt.requestActionApproval({ agent: wsAgent, toolName: 'schedule_script', reason: 'Create script' }, { kind: 'script-schedule' }),
    'allowed-once',
  )
  assert.equal(dshWaterfallHits, 1)
  assert.equal(
    await rt.requestActionApproval({ agent: autoAgent, toolName: 'schedule_script', reason: 'Create script' }, { kind: 'script-schedule' }),
    'allowed-once',
  )
  assert.equal(dshWaterfallHits, 2)
  assert.equal(
    await rt.requestActionApproval({ agent: customNeverAgent, toolName: 'schedule_script', reason: 'Create script' }, { kind: 'script-schedule' }),
    'rejected',
  )
  assert.equal(dshWaterfallHits, 2, 'workspace-write + never remains deterministically rejected by DSH')

  // Delegated subagent of a Full-access parent fails closed immediately if the parent Bot is downgraded.
  const childSession = await stack.makeSession('sub-1', 'danger-full-access', {
    origin: 'subagent',
    parentSession: SessionId('b-full'),
    delegationDepth: 1,
  })
  const childAgent = { id: 'sub-1', session: childSession }
  agentsMap.set('sub-1', childAgent)
  assert.equal(rt.isFullAccessSession(childAgent), true)

  // User fork (no origin: 'subagent') never inherits parent Bot downgrade; it follows its own session preset.
  const forkSession = await stack.makeSession('fork-1', 'danger-full-access', {
    parentSession: SessionId('b-full'),
  })
  const forkAgent = { id: 'fork-1', session: forkSession }
  agentsMap.set('fork-1', forkAgent)

  // Simulate synchronous Bot downgrade before DSH session preset write finishes.
  rt.botOf('b-full').permission = 'workspace-write'
  assert.equal(rt.isFullAccessSession(fullAgent), false, 'Live downgrade on Bot must fail closed immediately')
  assert.equal(rt.isFullAccessSession(childAgent), false, 'Live downgrade on parent Bot must fail closed for subagent')
  assert.equal(rt.isFullAccessSession(forkAgent), true, 'User fork stays independent of Bot permission')
})

test('isFullAccessSession fails closed on broken presets and handles no-preset deployments accurately', async (t) => {
  const stack = await createRealPermissionStack(t, { approvalPolicy: 'never' })
  const session = await stack.makeSession('s-err', 'danger-full-access')
  const agent = { id: 's-err', session }
  const baseTeam = {
    version: 1,
    mainBotIds: ['s-err'],
    revision: 1,
    bots: { 's-err': { id: 's-err', sessionId: 's-err', name: 'Bot', role: 'Ops', instructions: '', createdAt: 1 } },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }

  // Throwing permissionPresets.current fails closed.
  const brokenCurrent = makeRuntime(t, {
    team: baseTeam,
    services: {
      sandboxPolicy: stack.sandboxPolicy,
      approval: stack.approval,
      agents: stack.agentsOf(),
      permissionPresets: { current() { throw new Error('not ready') } },
    },
  })
  assert.equal(brokenCurrent.rt.isFullAccessSession(agent), false)

  // Throwing permissionPresets.resolve or narrower resolved sandbox fails closed.
  const brokenResolve = makeRuntime(t, {
    team: baseTeam,
    services: {
      sandboxPolicy: stack.sandboxPolicy,
      approval: stack.approval,
      agents: stack.agentsOf(),
      permissionPresets: {
        catalog: () => ({ defaultPreset: 'danger-full-access', options: [] }),
        current: () => 'danger-full-access',
        resolve: () => ({ sandbox: 'workspace-write', approval: 'never' }),
      },
    },
  })
  assert.equal(brokenResolve.rt.isFullAccessSession(agent), false)

  // A custom `danger-full-access` preset explicitly paired with `approval: 'ask'` (or missing resolve) stays gated.
  const askNamedFull = makeRuntime(t, {
    team: baseTeam,
    services: {
      sandboxPolicy: stack.sandboxPolicy,
      approval: stack.approval,
      agents: stack.agentsOf(),
      permissionPresets: {
        catalog: () => ({ defaultPreset: 'danger-full-access', options: [] }),
        current: () => 'danger-full-access',
        resolve: () => ({ sandbox: 'danger-full-access', approval: 'ask' }),
      },
    },
  })
  assert.equal(askNamedFull.rt.isFullAccessSession(agent), false)

  const missingResolve = makeRuntime(t, {
    team: baseTeam,
    services: {
      sandboxPolicy: stack.sandboxPolicy,
      approval: stack.approval,
      agents: stack.agentsOf(),
      permissionPresets: {
        catalog: () => ({ defaultPreset: 'danger-full-access', options: [] }),
        current: () => 'danger-full-access',
      },
    },
  })
  assert.equal(missingResolve.rt.isFullAccessSession(agent), false)

  // Idle session (no open turn) must not auto-allow even under danger-full-access.
  const idleSession = await stack.makeSession('s-idle', 'danger-full-access')
  idleSession.append('turn/end', {})
  const idleEnv = makeRuntime(t, {
    team: {
      ...baseTeam,
      bots: { 's-idle': { id: 's-idle', sessionId: 's-idle', name: 'Idle', role: 'Ops', permission: 'danger-full-access', instructions: '', createdAt: 1 } },
    },
    services: {
      sandboxPolicy: stack.sandboxPolicy,
      approval: stack.approval,
      permissionPresets: stack.permissionPresets,
      agents: stack.agentsOf(),
    },
  })
  assert.equal(idleEnv.rt.isFullAccessSession({ id: 's-idle', session: idleSession }), false)

  // Mid-turn fork inheriting an unclosed parent turn/start must NOT be treated
  // as having an open turn of its own.
  const openParent = await stack.makeSession('s-open-parent', 'danger-full-access')
  const forkedIdle = await stack.dsh.sessions.fork(openParent.id, undefined, SessionId('s-fork-idle'))
  assert.equal(idleEnv.rt.isFullAccessSession({ id: 's-fork-idle', session: forkedIdle }), false, 'Fork inheriting parent turn/start without own turn/start must fail closed')

  // Defense-in-depth: even if turnBoundaryOf ever reported an open seq inside the
  // fork-inherited prefix (or before firstLiveSeq), hasOpenTurn still fails closed.
  const inheritedTurnEnv = makeRuntime(t, {
    team: baseTeam,
    services: {
      sandboxPolicy: stack.sandboxPolicy,
      approval: stack.approval,
      permissionPresets: stack.permissionPresets,
      agents: { turnBoundaryOf: () => ({ openTurnStartSeq: 0 }) },
    },
  })
  assert.equal(inheritedTurnEnv.rt.isFullAccessSession({ id: 's-fork-idle', session: forkedIdle }), false, 'Inherited/pre-firstLiveSeq openTurnStartSeq must fail closed')

  forkedIdle.append('turn/start', { turn: 2 })
  assert.equal(idleEnv.rt.isFullAccessSession({ id: 's-fork-idle', session: forkedIdle }), true, 'Fork opens once it starts its own turn')

  // Missing or throwing agents.turnBoundaryOf on a real DSH Session fails closed.
  const missingTurnBoundary = makeRuntime(t, {
    team: {
      ...baseTeam,
      bots: { 's-fork-idle': { id: 's-fork-idle', sessionId: 's-fork-idle', name: 'Missing', role: 'Ops', permission: 'danger-full-access', instructions: '', createdAt: 1 } },
    },
    services: {
      sandboxPolicy: stack.sandboxPolicy,
      approval: stack.approval,
      permissionPresets: stack.permissionPresets,
    },
  })
  assert.equal(missingTurnBoundary.rt.isFullAccessSession({ id: 's-fork-idle', session: forkedIdle }), false)

  const throwingTurnBoundary = makeRuntime(t, {
    team: {
      ...baseTeam,
      bots: { 's-fork-idle': { id: 's-fork-idle', sessionId: 's-fork-idle', name: 'Throwing', role: 'Ops', permission: 'danger-full-access', instructions: '', createdAt: 1 } },
    },
    services: {
      sandboxPolicy: stack.sandboxPolicy,
      approval: stack.approval,
      permissionPresets: stack.permissionPresets,
      agents: { turnBoundaryOf() { throw new Error('disposed') } },
    },
  })
  assert.equal(throwingTurnBoundary.rt.isFullAccessSession({ id: 's-fork-idle', session: forkedIdle }), false)

  // Without permissionPresets: standing danger-full-access + real approval 'never' -> true.
  const noPresetsNever = makeRuntime(t, {
    team: baseTeam,
    services: {
      sandboxPolicy: stack.sandboxPolicy,
      approval: stack.approval,
      agents: stack.agentsOf(),
    },
  })
  assert.equal(noPresetsNever.rt.isFullAccessSession(agent), true)

  // Without permissionPresets: standing danger-full-access + approval 'ask' -> false.
  const askStack = await createRealPermissionStack(t, { approvalPolicy: 'ask' })
  const askSession = await askStack.makeSession('s-ask', 'workspace-write')
  setSandboxMode(askSession, 'danger-full-access')
  const noPresetsAsk = makeRuntime(t, {
    team: baseTeam,
    services: {
      sandboxPolicy: askStack.sandboxPolicy,
      approval: askStack.approval,
      agents: askStack.agentsOf(),
    },
  })
  assert.equal(noPresetsAsk.rt.isFullAccessSession({ id: 's-ask', session: askSession }), false)

  // Without permissionPresets and without approval service -> fail closed.
  const noApproval = makeRuntime(t, {
    team: baseTeam,
    services: { sandboxPolicy: stack.sandboxPolicy, agents: stack.agentsOf() },
  })
  assert.equal(noApproval.rt.isFullAccessSession(agent), false)
})

test('schedule_script creates and edits without approval under real DSH Full access while keeping subagent/task/non-full-access guards (#3753)', async (t) => {
  const [stack, ptcRuntime] = await Promise.all([
    createRealPermissionStack(t),
    createRealPtcRuntime(t),
  ])
  const fullSession = await stack.makeSession('m1', 'danger-full-access')
  const wsSession = await stack.makeSession('w1', 'workspace-write')
  const headlessNeverSession = await stack.makeSession('h1', 'workspace-write')
  setApprovalPolicy(headlessNeverSession, 'never')

  const agentsMap = new Map([
    ['m1', { id: 'm1', session: fullSession, options: { subagentDepth: 0 } }],
    ['w1', { id: 'w1', session: wsSession, options: { subagentDepth: 0 } }],
    ['h1', { id: 'h1', session: headlessNeverSession, options: { subagentDepth: 0 } }],
  ])
  const team = {
    version: 1,
    mainBotIds: ['m1'],
    revision: 1,
    bots: {
      m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Ops', permission: 'danger-full-access', instructions: '', createdAt: 1 },
      w1: { id: 'w1', sessionId: 'w1', name: 'Writer', role: 'Writer', permission: 'workspace-write', instructions: '', createdAt: 2 },
      h1: { id: 'h1', sessionId: 'h1', name: 'Headless', role: 'CI', instructions: '', createdAt: 3 },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }
  const { rt } = makeRuntime(t, {
    team,
    services: {
      ptcRuntime,
      approval: stack.approval,
      permissionPresets: stack.permissionPresets,
      sandboxPolicy: stack.sandboxPolicy,
      agents: stack.agentsOf(agentsMap),
    },
  })
  await rt.load()

  const tool = rt.teamTools.find(def => def.name === 'schedule_script')
  assert.ok(tool)
  assert.match(tool.description, /not required under Full access/i)

  // Under real DSH danger-full-access (approval: 'never'), create and edit succeed immediately.
  const created = await tool.execute({
    action: 'create',
    title: 'Watch PRs',
    script: 'return null;',
    when: { kind: 'every', minutes: 10 },
  }, { agent: agentsMap.get('m1') })
  assert.match(created.id, /^sc_/)

  const edited = await tool.execute({
    action: 'edit',
    id: created.id,
    script: 'return "alert";',
  }, { agent: agentsMap.get('m1') })
  assert.equal(edited.id, created.id)
  assert.equal(rt.approvalsView().length, 0)

  // Aborted signal under Full access still cancels.
  const aborted = new AbortController()
  aborted.abort()
  await assert.rejects(
    tool.execute({
      action: 'create',
      title: 'Aborted check',
      script: 'return null;',
      when: { kind: 'every', minutes: 10 },
    }, { agent: agentsMap.get('m1'), signal: aborted.signal }),
    /cancelled/i,
  )

  // Subagents remain forbidden even when running under Full access.
  const subSession = await stack.makeSession('sub-m1', 'danger-full-access', {
    origin: 'subagent',
    parentSession: SessionId('m1'),
    delegationDepth: 1,
  })
  await assert.rejects(
    tool.execute({
      action: 'create',
      title: 'Subagent check',
      script: 'return null;',
      when: { kind: 'every', minutes: 10 },
    }, { agent: { id: 'sub-m1', session: subSession, options: { subagentDepth: 1 } } }),
    /Subagents cannot manage scheduled check scripts/,
  )

  // Non-full-access workspace-write + never (headless) stays fail-closed and stops blaming only "User declined".
  await assert.rejects(
    tool.execute({
      action: 'create',
      title: 'Headless check',
      script: 'return null;',
      when: { kind: 'every', minutes: 10 },
    }, { agent: agentsMap.get('h1') }),
    error => {
      assert.doesNotMatch(error.message, /^User declined/)
      assert.match(error.message, /approval prompts are disabled/i)
      return true
    },
  )

  // Normal workspace-write session still requires approval and fails closed on user rejection.
  stack.dsh.on('approval/request', () => 'rejected')
  await assert.rejects(
    tool.execute({
      action: 'create',
      title: 'WS check',
      script: 'return null;',
      when: { kind: 'every', minutes: 10 },
    }, { agent: agentsMap.get('w1') }),
    /declined/i,
  )
})

test('plugin_manager mutations succeed without approval under real DSH Full access while hard security guards stay enforced', async (t) => {
  const stack = await createRealPermissionStack(t)
  const fullSession = await stack.makeSession('m1', 'danger-full-access')
  const wsSession = await stack.makeSession('w1', 'workspace-write')

  let toggleCalls = 0
  const pm = {
    listBundles: async () => [
      { name: 'dsh-sample', version: '1.0.0', official: false, availability: 'profile', installed: true, enabled: false, optional: false, removable: true, updatable: true, rows: [], overrides: [] },
      { name: 'dsh-killed', version: '1.0.0', official: false, availability: 'profile', installed: true, enabled: false, optional: false, removable: true, updatable: true, rows: [], overrides: [] },
    ],
    listPlugins: async () => [],
    setBundleEnabled: async (name, enabled) => {
      toggleCalls += 1
      return { changed: true, application: 'applied', bundle: name, enabled }
    },
    setVersionExemption: async (target, runtimeVersion, enabled) => ({
      changed: true, application: 'applied', target, runtimeVersion, enabled,
    }),
    listVersionExemptions: () => ({ exemptions: {}, warnings: [] }),
  }
  const team = {
    version: 1,
    mainBotIds: ['m1'],
    revision: 1,
    bots: {
      m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Ops', permission: 'danger-full-access', instructions: '', createdAt: 1 },
      w1: { id: 'w1', sessionId: 'w1', name: 'Writer', role: 'Writer', permission: 'workspace-write', instructions: '', createdAt: 2 },
    },
    rooms: {},
    plugins: {
      slots: {},
      enabled: {},
      offFor: {},
      custom: {},
      snapshots: {},
      sources: [],
      knownPrefixes: {},
      consent: {
        'dsh:dsh-sample': { version: '1.0.0', hash: 'h', approvedAt: 1, capabilities: [], tier: 'trusted-worker', entry: '', envKeys: [], headerKeys: [], slot: null },
      },
    },
  }
  const { ctx, rt } = makeRuntime(t, {
    team,
    services: {
      pluginManager: pm,
      approval: stack.approval,
      permissionPresets: stack.permissionPresets,
      sandboxPolicy: stack.sandboxPolicy,
      agents: stack.agentsOf(),
    },
    config: {
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        issuedAt: new Date().toISOString(),
        plugins: [],
        killList: {
          schemaVersion: 1,
          issuedAt: new Date().toISOString(),
          entries: [{ id: 'dsh:dsh-killed', versions: '*', reason: 'malicious' }],
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } }),
    },
  })
  await rt.load()

  const bridge = ctx.listeners.get('tools/execute').find(fn => fn.name === 'bridgeBotPluginManager')
  assert.ok(bridge)
  const invoke = async (args, agent) => {
    const res = await bridge(
      { name: 'plugin_manager', callId: 'pm-1', arguments: args, agent, signal: new AbortController().signal },
      async () => ({ isError: false, value: JSON.stringify({ passthrough: true }) }),
    )
    return JSON.parse(res.value)
  }

  // Full access succeeds on set_version_exemption (with acceptRisk: true) without prompting.
  const exemptRes = await invoke(
    { action: 'set_version_exemption', target: 'dsh-sample@1.0.0', runtimeVersion: '0.2.2', enabled: true, acceptRisk: true },
    { id: 'm1', session: fullSession },
  )
  assert.equal(exemptRes.changed, true)

  // Hard security gate: acceptRisk: false still fails closed even under Full access.
  const noRiskRes = await invoke(
    { action: 'set_version_exemption', target: 'dsh-sample@1.0.0', runtimeVersion: '0.2.2', enabled: true },
    { id: 'm1', session: fullSession },
  )
  assert.equal(noRiskRes.application, 'failed')
  assert.match(noRiskRes.error.diagnostic, /acceptRisk: true/)

  // Hard security gate: killed bundle still fails closed under Full access.
  const killedRes = await invoke(
    { action: 'set_bundle', target: 'dsh-killed', enabled: true },
    { id: 'm1', session: fullSession },
  )
  assert.equal(killedRes.application, 'failed')
  assert.match(killedRes.error.diagnostic, /kill list/i)
  assert.equal(toggleCalls, 0)

  // Non-full-access workspace-write session still requires approval and fails closed on rejection.
  stack.dsh.on('approval/request', () => 'rejected')
  const wsRes = await invoke(
    { action: 'set_version_exemption', target: 'dsh-sample@1.0.0', runtimeVersion: '0.2.2', enabled: true, acceptRisk: true },
    { id: 'w1', session: wsSession },
  )
  assert.equal(wsRes.application, 'failed')
  assert.match(wsRes.error.diagnostic, /not approved/i)
})

test('browser write actions skip approval under real DSH Full access while payments remain hard-refused', async (t) => {
  const stack = await createRealPermissionStack(t)
  const fullSession = await stack.makeSession('b-full', 'danger-full-access')
  const wsSession = await stack.makeSession('b-ws', 'workspace-write')

  let runs = 0
  let action = { kind: 'post', label: 'Publish update', origin: 'https://example.com', host: 'example.com' }
  const pluginApi = {
    id: 'refs',
    tools: [{
      name: 'browser_write',
      needsBrowser: false,
      async execute() {
        await gateScope.getStore()?.(action)
        runs += 1
        return 'written'
      },
    }],
  }
  const team = {
    version: 1,
    mainBotIds: ['b-full'],
    revision: 1,
    bots: {
      'b-full': { id: 'b-full', sessionId: 'b-full', name: 'Full', role: 'Ops', permission: 'danger-full-access', instructions: '', createdAt: 1 },
      'b-ws': { id: 'b-ws', sessionId: 'b-ws', name: 'WS', role: 'Writer', permission: 'workspace-write', instructions: '', createdAt: 2 },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }
  const { rt } = makeRuntime(t, {
    team,
    services: {
      approval: stack.approval,
      permissionPresets: stack.permissionPresets,
      sandboxPolicy: stack.sandboxPolicy,
      agents: stack.agentsOf(),
    },
    config: { browserPlugin: 'refs', browserPluginApi: pluginApi },
  })
  await rt.load()
  const tool = rt.teamTools.find(def => def.name === 'browser_write')

  // Full access executes post/upload/download/delete without prompting.
  for (const kind of ['post', 'upload', 'download', 'delete']) {
    action = { kind, label: `Do ${kind}`, origin: 'https://example.com', host: 'example.com' }
    assert.equal(await tool.execute({}, { name: 'browser_write', callId: 'c1', agent: { id: 'b-full', session: fullSession }, signal: new AbortController().signal }), 'written')
  }
  assert.equal(runs, 4)

  // Payments are ALWAYS refused even under Full access.
  action = { kind: 'payment', label: 'Pay now', origin: 'https://example.com', host: 'example.com' }
  await assert.rejects(
    tool.execute({}, { name: 'browser_write', callId: 'c2', agent: { id: 'b-full', session: fullSession }, signal: new AbortController().signal }),
    /browser_handoff with reason "payment"/,
  )
  assert.equal(runs, 4)

  // Workspace-write still requires approval and fails closed on rejection without solely blaming the user.
  action = { kind: 'post', label: 'Publish', origin: 'https://example.com', host: 'example.com' }
  stack.dsh.on('approval/request', () => 'rejected')
  await assert.rejects(
    tool.execute({}, { name: 'browser_write', callId: 'c3', agent: { id: 'b-ws', session: wsSession }, signal: new AbortController().signal }),
    /not approved.*Do not try this action again unless the user asks\..*Nothing was done\./,
  )
  assert.equal(runs, 4)
})

test('private Bot under real DSH Full access can run_code and write outside its folder while inbound privacy isolation stays enforced', async (t) => {
  const stack = await createRealPermissionStack(t)
  const root = mkdtempSync(join(tmpdir(), 'dsb-full-priv-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  const teamDir = join(root, 'team')
  const diaryDir = join(root, 'diary')
  const otherDir = join(root, 'other')
  for (const dir of [teamDir, diaryDir, otherDir]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(diaryDir, 'secret.txt'), 'private-data')

  const privFullSession = await stack.makeSession('p1', 'danger-full-access', { cwd: diaryDir })
  const privWsSession = await stack.makeSession('p2', 'workspace-write', { cwd: diaryDir })
  const pubFullSession = await stack.makeSession('m1', 'danger-full-access', { cwd: teamDir })

  const team = {
    version: 1,
    mainBotIds: ['m1'],
    revision: 1,
    teamDir,
    bots: {
      m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Ops', permission: 'danger-full-access', instructions: '', createdAt: 1 },
      p1: { id: 'p1', sessionId: 'p1', name: 'VaultFull', role: 'Personal', private: true, workDir: diaryDir, permission: 'danger-full-access', instructions: '', createdAt: 2 },
      p2: { id: 'p2', sessionId: 'p2', name: 'VaultWS', role: 'Personal', private: true, workDir: otherDir, permission: 'workspace-write', instructions: '', createdAt: 3 },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }
  const { ctx, rt } = makeRuntime(t, {
    team,
    services: {
      approval: stack.approval,
      permissionPresets: stack.permissionPresets,
      sandboxPolicy: stack.sandboxPolicy,
      agents: stack.agentsOf(),
    },
  })
  await rt.load()

  const runTool = async (name, args, agent) => {
    const listeners = ctx.listeners.get('tools/execute') ?? []
    let idx = 0
    const exec = { name, arguments: args, agent, callId: 'c1', signal: new AbortController().signal }
    const next = async () => {
      if (idx >= listeners.length) return { ran: true }
      const fn = listeners[idx++]
      return fn(exec, next)
    }
    try {
      return await next()
    } catch (error) {
      return { ran: false, error: error.message }
    }
  }

  // Private Bot on Full access runs run_code and writes outside its folder without hitting approval: 'never'.
  assert.deepEqual(
    await runTool('run_code', { code: 'return 1', description: 'Standing full' }, { id: 'p1', session: privFullSession }),
    { ran: true },
  )
  assert.deepEqual(
    await runTool('write', { file_path: join(teamDir, 'out.txt'), content: 'ok' }, { id: 'p1', session: privFullSession }),
    { ran: true },
  )

  // Inbound privacy boundary stays hard-enforced: even a Full-access Main Bot cannot read Private Bot's files.
  const inbound = await runTool('read', { file_path: join(diaryDir, 'secret.txt') }, { id: 'm1', session: pubFullSession })
  assert.equal(inbound.ran, false)
  assert.match(inbound.error, /private Bot/i)

  // Private Bot on workspace-write still requires approval for run_code escalation and out-of-folder writes.
  stack.dsh.on('approval/request', () => 'rejected')
  const wsEscalate = await runTool(
    'run_code',
    { code: 'return 1', description: 'Escalate', sandbox_permissions: 'danger-full-access', justification: 'test' },
    { id: 'p2', session: privWsSession },
  )
  assert.equal(wsEscalate.ran, false)
  assert.match(wsEscalate.error, /did not allow.*approval prompts are disabled.*so it was not done/i)
})

test('approve_agent_action auto-allows under real DSH Full access and still denies on abort or workspace-write rejection', async (t) => {
  const stack = await createRealPermissionStack(t)
  const fullSession = await stack.makeSession('m1', 'danger-full-access')
  const wsSession = await stack.makeSession('w1', 'workspace-write')
  const team = {
    version: 1,
    mainBotIds: ['m1'],
    revision: 1,
    bots: {
      m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Ops', permission: 'danger-full-access', instructions: '', createdAt: 1 },
      w1: { id: 'w1', sessionId: 'w1', name: 'Writer', role: 'Writer', permission: 'workspace-write', instructions: '', createdAt: 2 },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }
  const { rt } = makeRuntime(t, {
    team,
    services: {
      approval: stack.approval,
      permissionPresets: stack.permissionPresets,
      sandboxPolicy: stack.sandboxPolicy,
      agents: stack.agentsOf(),
    },
  })
  await rt.load()
  const tool = rt.localAgentTools.find(def => def.name === 'approve_agent_action')
  assert.ok(tool)

  const fullRes = JSON.parse(await tool.execute(
    { action: 'Run build', detail: 'npm run build' },
    { name: 'approve_agent_action', callId: 'c1', agent: { id: 'm1', session: fullSession }, signal: new AbortController().signal },
  ))
  assert.equal(fullRes.decision, 'allow')

  const aborted = new AbortController()
  aborted.abort()
  const abortRes = JSON.parse(await tool.execute(
    { action: 'Run build' },
    { name: 'approve_agent_action', callId: 'c2', agent: { id: 'm1', session: fullSession }, signal: aborted.signal },
  ))
  assert.equal(abortRes.decision, 'deny')

  stack.dsh.on('approval/request', () => 'rejected')
  const wsRes = JSON.parse(await tool.execute(
    { action: 'Run build' },
    { name: 'approve_agent_action', callId: 'c3', agent: { id: 'w1', session: wsSession }, signal: new AbortController().signal },
  ))
  assert.equal(wsRes.decision, 'deny')
})

test('clearing a Full-access group override fails closed immediately before async session writes finish', async (t) => {
  const stack = await createRealPermissionStack(t, { defaultPreset: 'workspace-write' })
  const groupSession = await stack.makeSession('g-b1', 'danger-full-access')
  const groupAgent = { id: 'g-b1', session: groupSession }
  const team = {
    version: 1,
    mainBotIds: ['b1'],
    revision: 1,
    bots: {
      // Bot has no explicit permission; it inherits DSH's defaultPreset ('workspace-write').
      b1: { id: 'b1', sessionId: 'b1', name: 'Bot', role: 'Ops', instructions: '', createdAt: 1 },
    },
    rooms: {
      r1: {
        id: 'r1',
        name: 'Ops',
        named: true,
        members: ['b1'],
        admin: 'b1',
        mode: 'admin',
        permission: 'danger-full-access',
        sessions: { b1: 'g-b1' },
        createdAt: 2,
      },
    },
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }
  const { rt } = makeRuntime(t, {
    team,
    services: {
      approval: stack.approval,
      permissionPresets: stack.permissionPresets,
      sandboxPolicy: stack.sandboxPolicy,
      agents: stack.agentsOf(),
    },
  })
  await rt.load()
  assert.equal(rt.isFullAccessSession(groupAgent), true)

  // Pause resolveAgent inside setRoomPermission(room, null) to catch the async downgrade window.
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  rt.resolveAgent = async () => {
    started.resolve()
    await release.promise
    return groupAgent
  }
  const clearing = rt.setRoomPermission(rt.roomOf('r1'), null)
  try {
    await started.promise
    // Session still holds stale 'danger-full-access', yet room override was cleared to default 'workspace-write'.
    assert.equal(stack.permissionPresets.current(groupSession), 'danger-full-access')
    assert.equal(rt.isFullAccessSession(groupAgent), false, 'Clearing group override to workspace-write default must fail closed immediately')
  } finally {
    release.resolve()
  }
  await clearing
  assert.equal(stack.permissionPresets.current(groupSession), 'workspace-write')
  assert.equal(rt.isFullAccessSession(groupAgent), false)
})

test('queued plugin_manager mutation re-checks Full access at dequeue time after a live downgrade', async (t) => {
  const stack = await createRealPermissionStack(t)
  const fullSession = await stack.makeSession('m1', 'danger-full-access')
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  let calls = 0
  const pm = {
    listBundles: async () => [],
    listPlugins: async () => [],
    listVersionExemptions: () => ({ exemptions: {}, warnings: [] }),
    setVersionExemption: async (target, runtimeVersion, enabled) => {
      calls += 1
      if (calls === 1) {
        started.resolve()
        await release.promise
      }
      return { changed: true, application: 'applied', target, runtimeVersion, enabled }
    },
  }
  const team = {
    version: 1,
    mainBotIds: ['m1'],
    revision: 1,
    bots: {
      m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Ops', permission: 'danger-full-access', instructions: '', createdAt: 1 },
    },
    rooms: {},
    plugins: { slots: {}, enabled: {}, offFor: {}, custom: {}, snapshots: {}, sources: [], knownPrefixes: {}, consent: {} },
  }
  const { ctx, rt } = makeRuntime(t, {
    team,
    services: {
      pluginManager: pm,
      approval: stack.approval,
      permissionPresets: stack.permissionPresets,
      sandboxPolicy: stack.sandboxPolicy,
      agents: stack.agentsOf(),
    },
  })
  await rt.load()
  const bridge = ctx.listeners.get('tools/execute').find(fn => fn.name === 'bridgeBotPluginManager')
  const invoke = (args) => bridge(
    { name: 'plugin_manager', callId: 'pm-q', arguments: args, agent: { id: 'm1', session: fullSession }, signal: new AbortController().signal },
    async () => ({ isError: false, value: '{}' }),
  ).then(res => JSON.parse(res.value))

  const first = invoke({ action: 'set_version_exemption', target: 'pkg-a@1.0.0', runtimeVersion: '0.2.2', enabled: true, acceptRisk: true })
  await started.promise
  const second = invoke({ action: 'set_version_exemption', target: 'pkg-b@1.0.0', runtimeVersion: '0.2.2', enabled: true, acceptRisk: true })
  // Let the second call finish requestPluginApproval and enter mutationQueue while still Full access.
  await new Promise(resolve => setImmediate(resolve))
  // Downgrade while the second mutation is still queued behind the first.
  rt.botOf('m1').permission = 'workspace-write'
  release.resolve()

  assert.equal((await first).changed, true)
  const secondRes = await second
  assert.equal(secondRes.application, 'failed')
  assert.match(secondRes.error.diagnostic, /Permissions changed/i)
  assert.equal(calls, 1, 'Queued mutation must not execute after permission downgrade')
})

test('scheduled check scripts cannot invoke browser write actions even under Full access or wildcard grants', async (t) => {
  const [stack, ptcRuntime] = await Promise.all([
    createRealPermissionStack(t),
    createRealPtcRuntime(t),
  ])
  const fullSession = await stack.makeSession('m1', 'danger-full-access')
  let browserWriteRuns = 0
  const pluginApi = {
    id: 'refs',
    tools: [{
      name: 'browser_write',
      needsBrowser: false,
      async execute() {
        await gateScope.getStore()?.({ kind: 'post', label: 'Publish', origin: 'https://example.com', host: 'example.com' })
        browserWriteRuns += 1
        return 'written'
      },
    }],
  }
  const agentsMap = new Map([
    ['m1', { id: 'm1', session: fullSession, options: { subagentDepth: 0 } }],
  ])
  const team = {
    version: 1,
    mainBotIds: ['m1'],
    revision: 1,
    bots: {
      m1: {
        id: 'm1',
        sessionId: 'm1',
        name: 'Chief',
        role: 'Ops',
        permission: 'danger-full-access',
        browserGrants: [{ site: '*', kinds: ['*'] }],
        instructions: '',
        createdAt: 1,
      },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }
  const { ctx, rt } = makeRuntime(t, {
    team,
    services: {
      ptcRuntime,
      approval: stack.approval,
      permissionPresets: stack.permissionPresets,
      sandboxPolicy: stack.sandboxPolicy,
      agents: stack.agentsOf(agentsMap),
    },
    config: { browserPlugin: 'refs', browserPluginApi: pluginApi },
  })
  const browserWriteDef = rt.teamTools.find(def => def.name === 'browser_write')
  assert.ok(browserWriteDef)
  ctx.tools.definitions = () => [browserWriteDef]
  rt.resolveAgent = async id => agentsMap.get(id)
  await rt.load()

  const schedTool = rt.teamTools.find(def => def.name === 'schedule_script')
  const created = await schedTool.execute({
    action: 'create',
    title: 'Browser check',
    script: 'await tools.browser_write({}); return "posted";',
    when: { kind: 'every', minutes: 10 },
  }, { agent: agentsMap.get('m1') })

  // Even during an in-turn dry_run on a Full-access Bot with wildcard browser grants,
  // browser write actions inside a check script must fail closed.
  const dryRun = await schedTool.execute({
    action: 'run',
    id: created.id,
    dry_run: true,
  }, { agent: agentsMap.get('m1') })
  assert.equal(dryRun.outcome, 'error')
  assert.match(dryRun.error, /Scheduled check scripts are read-only/i)
  assert.equal(browserWriteRuns, 0)
})

test('delegated subagent downgrade protection holds across segmented chats, depth-2 offline intermediates, and Classic user-session parents', async (t) => {
  const stack = await createRealPermissionStack(t)
  const agentsMap = new Map()
  const team = {
    version: 1,
    mainBotIds: ['b1'],
    revision: 1,
    bots: {
      b1: { id: 'b1', sessionId: 'b1-part2', name: 'Chief', role: 'Ops', permission: 'danger-full-access', instructions: '', createdAt: 1, segments: [{ sessionId: 'b1-part1', endedAt: 10 }] },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    switching: {
      'b1-switching': { botId: 'b1', missing: true },
    },
  }
  const { rt } = makeRuntime(t, {
    team,
    services: {
      approval: stack.approval,
      permissionPresets: stack.permissionPresets,
      sandboxPolicy: stack.sandboxPolicy,
      agents: stack.agentsOf(agentsMap),
    },
  })
  await rt.load()

  const liveBotSession = await stack.makeSession('b1-part2', 'danger-full-access')
  agentsMap.set('b1-part2', { id: 'b1-part2', session: liveBotSession })

  // 1. Subagent whose parent was an earlier segmented part (`pastOwners`) or in-flight switch (`state.switching`).
  const segSubSession = await stack.makeSession('sub-seg', 'danger-full-access', {
    origin: 'subagent',
    parentSession: SessionId('b1-part1'),
    delegationDepth: 1,
  })
  const swSubSession = await stack.makeSession('sub-sw', 'danger-full-access', {
    origin: 'subagent',
    parentSession: SessionId('b1-switching'),
    delegationDepth: 1,
  })
  const segSub = { id: 'sub-seg', session: segSubSession }
  const swSub = { id: 'sub-sw', session: swSubSession }
  assert.equal(rt.isFullAccessSession(segSub), true)
  assert.equal(rt.isFullAccessSession(swSub), true)

  // Downgrading the Bot immediately blocks subagents anchored to earlier/switching parts.
  rt.botOf('b1').permission = 'workspace-write'
  assert.equal(rt.isFullAccessSession(segSub), false, 'Segmented-parent subagent must fail closed after Bot downgrade')
  assert.equal(rt.isFullAccessSession(swSub), false, 'Switching-parent subagent must fail closed after Bot downgrade')
  rt.botOf('b1').permission = 'danger-full-access'

  // 2. Depth-2 nested subagent: resolves through live intermediate, fails closed when intermediate is offline.
  const sub1Session = await stack.makeSession('sub-d1', 'danger-full-access', {
    origin: 'subagent',
    parentSession: SessionId('b1-part2'),
    delegationDepth: 1,
  })
  const sub2Session = await stack.makeSession('sub-d2', 'danger-full-access', {
    origin: 'subagent',
    parentSession: SessionId('sub-d1'),
    delegationDepth: 2,
  })
  const sub1 = { id: 'sub-d1', session: sub1Session }
  const sub2 = { id: 'sub-d2', session: sub2Session }
  agentsMap.set('sub-d1', sub1)
  assert.equal(rt.isFullAccessSession(sub2), true)
  rt.botOf('b1').permission = 'read-only'
  assert.equal(rt.isFullAccessSession(sub2), false, 'Depth-2 subagent must fail closed when root Bot downgrades')
  rt.botOf('b1').permission = 'danger-full-access'
  agentsMap.delete('sub-d1')
  assert.equal(rt.isFullAccessSession(sub2), false, 'Depth-2 subagent with offline intermediate must fail closed')

  // Orphaned subagent whose parentSession resolves nowhere must fail closed.
  const orphanSession = await stack.makeSession('sub-orphan', 'danger-full-access', {
    origin: 'subagent',
    parentSession: SessionId('missing-parent'),
    delegationDepth: 1,
  })
  assert.equal(rt.isFullAccessSession({ id: 'sub-orphan', session: orphanSession }), false)

  // 3. Classic/user root session parent: follows live parent's preset and fails closed on downgrade or offline.
  const classicSession = await stack.makeSession('classic-root', 'danger-full-access')
  const classicSubSession = await stack.makeSession('sub-classic', 'danger-full-access', {
    origin: 'subagent',
    parentSession: SessionId('classic-root'),
    delegationDepth: 1,
  })
  const classicSub = { id: 'sub-classic', session: classicSubSession }
  agentsMap.set('classic-root', { id: 'classic-root', session: classicSession })
  assert.equal(rt.isFullAccessSession(classicSub), true)

  // User downgrades the Classic session while the subagent keeps stale creation-time pinned knobs.
  stack.permissionPresets.set(classicSession, 'workspace-write')
  assert.equal(rt.isFullAccessSession(classicSub), false, 'Classic-parent subagent must fail closed after user downgrades Classic session')

  // Restore Full access on Classic root, then take it offline -> must fail closed.
  stack.permissionPresets.set(classicSession, 'danger-full-access')
  assert.equal(rt.isFullAccessSession(classicSub), true)
  agentsMap.delete('classic-root')
  assert.equal(rt.isFullAccessSession(classicSub), false, 'Classic-parent subagent must fail closed when root session is offline')
})
