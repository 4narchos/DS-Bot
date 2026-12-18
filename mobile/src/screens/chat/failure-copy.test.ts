import assert from 'node:assert/strict'
import { test } from 'node:test'
import { currentChatFailure, failureText, offersModelFix } from './failure-copy.ts'
import { failureReasonText, setLang } from '../../ui/i18n.ts'

// P1: the phone's direct-chat failure card reads the host's `bot.failures` entry of the
// current part and says what went wrong — never the generic "本轮执行失败" — while the
// credential/balance block card keeps its own logic on `bot.blocked`.

test('failureText names the local-agent failure in Chinese instead of the generic turn failure', () => {
  setLang('zh')
  assert.equal(failureText('LOCAL_AGENT_EXIT', 'Beacon', ''), '本地 Agent 意外退出，请重试。')
  assert.equal(failureText('LOCAL_AGENT_MODEL', 'Beacon', ''), '本地 Agent 无法切换该模型，请换个模型试试。')
  assert.equal(failureText('LOCAL_AGENT_MODE', 'Beacon', ''), '本地 Agent 无法切换到所选权限模式。')
  assert.equal(failureText('LOCAL_AGENT_MISSING', 'Beacon', ''), '本地 Agent 不可用，请检查安装状态或换个模型。')
  assert.equal(failureText('SOMETHING_UNKNOWN', 'Beacon', ''), '本轮执行失败。')
  setLang('en')
  assert.equal(failureText('LOCAL_AGENT_EXIT', 'Beacon', ''), 'The local agent closed unexpectedly. Try again.')
  setLang('system')
})

test('the failure card reason unwraps host JSON payloads and localizes in Chinese, keeping external errors verbatim', () => {
  setLang('zh')
  assert.equal(
    failureReasonText(
      'Antigravity did not switch to the model gemini-4-neon: {"error":{"message":"Unknown model ID: gemini-4-neon"}}. Pick another model in the Bot\'s settings.',
      'LOCAL_AGENT_MODEL',
    ),
    'Antigravity 无法切换模型 gemini-4-neon：Unknown model ID: gemini-4-neon。请在 Bot 设置中更换模型',
  )
  assert.equal(
    failureReasonText('Claude Code exited with code 1: CUDA: out of memory', 'LOCAL_AGENT_EXIT'),
    'Claude Code 意外退出（退出码 1）：CUDA: out of memory',
  )
  assert.equal(failureReasonText('Upstream worker is closed.', 'SERVER'), 'Upstream worker is closed.')
  assert.equal(failureReasonText(undefined, 'LOCAL_AGENT_EXIT'), '本地 Agent 意外退出')
  assert.equal(failureReasonText(undefined, 'SERVER'), 'SERVER')
  setLang('en')
  assert.equal(
    failureReasonText('Claude Code exited with code 1: CUDA: out of memory', 'LOCAL_AGENT_EXIT'),
    'Claude Code exited with code 1: CUDA: out of memory',
  )
  setLang('system')
})

test('currentChatFailure reads only the failure of the chat part a later turn has not superseded', () => {
  const failures = {
    'part-1': { turn: 3, code: 'LOCAL_AGENT_MODEL', message: 'x did not switch', provider: 'local-x', at: 10 },
    'part-0': { turn: 2, code: 'SERVER', message: 'older part', at: 20 },
  }
  // The current part's failure surfaces.
  assert.deepEqual(currentChatFailure(failures, 'part-1', 3, undefined), {
    code: 'LOCAL_AGENT_MODEL', message: 'x did not switch', provider: 'local-x', status: undefined,
  })
  // Another part's failure still surfaces while no later turn superseded it —
  // the counter is per Bot, so a newer turn anywhere means the Bot recovered.
  assert.deepEqual(currentChatFailure(failures, 'part-0', 2, undefined), {
    code: 'SERVER', message: 'older part', provider: undefined, status: undefined,
  })
  assert.equal(currentChatFailure(failures, 'part-0', 3, undefined), undefined)
  assert.equal(currentChatFailure(failures, 'part-2', 3, undefined), undefined)
  // A later turn superseded it.
  assert.equal(currentChatFailure(failures, 'part-1', 4, undefined), undefined)
  // `bot.blocked` already reports the same session: no second card.
  assert.equal(currentChatFailure(failures, 'part-1', 3, 'part-1'), undefined)
  assert.deepEqual(currentChatFailure(undefined, 'part-1', 3, undefined), undefined)
})

test('offersModelFix covers the model-recoverable failures the phone can act on', () => {
  assert.equal(offersModelFix('LOCAL_AGENT_MODEL'), true)
  assert.equal(offersModelFix('LOCAL_AGENT_MISSING'), true)
  assert.equal(offersModelFix('UNKNOWN_MODEL'), true)
  assert.equal(offersModelFix('LOCAL_AGENT_EXIT'), false)
  assert.equal(offersModelFix('SERVER'), false)
  assert.equal(offersModelFix(undefined), false)
})
