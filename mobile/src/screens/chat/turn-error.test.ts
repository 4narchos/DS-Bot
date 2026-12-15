import assert from 'node:assert/strict'
import { test } from 'node:test'
import { formatFailureText, resolveBlockedActions } from './turn-error.ts'

test('formatFailureText covers local-agent and runtime failure codes instead of generic fallback', () => {
  assert.equal(formatFailureText('LOCAL_AGENT_QUOTA', '总助理', 'Antigravity'), 'The local agent is out of quota.')
  assert.equal(formatFailureText('LOCAL_AGENT_SIGNIN', '总助理', 'Antigravity'), 'The local agent needs a sign-in before it can run.')
  assert.equal(formatFailureText('LOCAL_AGENT_MODEL', '总助理', 'Antigravity'), 'The local agent could not switch to that model. Pick another model.')
  assert.equal(formatFailureText('LOCAL_AGENT_MISSING', '总助理', 'Antigravity'), 'The local agent is not available. Check its installation or pick another model.')
  assert.equal(formatFailureText('CONTEXT_WINDOW_EXCEEDED', '总助理', 'DeepSeek'), 'This conversation no longer fits in the context window. Start a new part to continue.')
  assert.equal(formatFailureText('RATE_LIMIT', '总助理', 'OpenAI', 429), 'Too many requests (429). Wait a moment, then try again.')
  assert.equal(formatFailureText('UNKNOWN_CODE', '总助理', 'DeepSeek'), 'This turn failed.')
})

test('resolveBlockedActions enables key, topUp, and newPart appropriately', () => {
  assert.deepEqual(resolveBlockedActions({ code: 'LOCAL_AGENT_QUOTA', provider: 'local-antigravity' }), {
    key: false,
    topUp: false,
    newPart: false,
    keyLabel: 'Enter the key again',
  })
  assert.deepEqual(resolveBlockedActions({ code: 'MISSING_CREDENTIAL', provider: 'openai' }), {
    key: true,
    topUp: false,
    newPart: false,
    keyLabel: 'Enter API key',
  })
  assert.deepEqual(resolveBlockedActions({ code: 'QUOTA', provider: 'deepseek-official' }), {
    key: false,
    topUp: true,
    newPart: false,
    keyLabel: 'Enter the key again',
  })
  assert.deepEqual(resolveBlockedActions({ code: 'CONTEXT_WINDOW_EXCEEDED', provider: 'deepseek-official' }), {
    key: false,
    topUp: false,
    newPart: true,
    keyLabel: 'Enter the key again',
  })
})
