import { t } from '../../ui/i18n.ts'

// The desktop's repair card (turn-error.js) failure copy, in pure functions so the
// phone's pending cards and the unit tests share one implementation. Keep in step
// with ds-bot/src/client/turn-error.js failureText / fixesFor.
export function failureText(code: string, name: string, provider: string, status?: number): string {
  switch (code) {
    case 'MISSING_CREDENTIAL': return t("{name}'s model has no API key yet.", { name })
    case 'INVALID_CREDENTIAL': return t('This API key is not in the right format.')
    case 'AUTH': return status === undefined ? t('{provider} did not accept the current API key.', { provider }) : t('{provider} did not accept the current API key ({status}).', { provider, status })
    case 'CONTENT_POLICY': return status === undefined ? t('{provider} blocked this request with its content filter. The API key is not the problem; edit the input or start a new chat.', { provider }) : t('{provider} blocked this request with its content filter ({status}). The API key is not the problem; edit the input or start a new chat.', { provider, status })
    case 'CONTENT_REFUSED': return status === undefined ? t('{provider} refused this request under its content safety policy. Edit the input or start a new chat.', { provider }) : t('{provider} refused this request under its content safety policy ({status}). Edit the input or start a new chat.', { provider, status })
    case 'INPUT_CONTENT_BLOCKED': return t('The model service blocked this input.')
    case 'QUOTA': return status === undefined ? t('{provider} is out of balance or quota.', { provider }) : t('{provider} is out of balance or quota ({status}).', { provider, status })
    case 'ACCOUNT_QUOTA': return t('The DeepSeek account balance is too low.')
    case 'ACCOUNT_SIGN_IN_REQUIRED': case 'ACCOUNT_SIGNED_OUT': case 'ACCOUNT_TOKEN_INVALID': return t('The DeepSeek account sign-in has expired.')
    case 'TRANSPORT': case 'TIMEOUT': return t('Could not reach the model service.')
    case 'RATE_LIMIT': return status === undefined ? t('Too many requests. Wait a moment, then try again.') : t('Too many requests ({status}). Wait a moment, then try again.', { status })
    case 'SERVER': return status === undefined ? t('The model service failed.') : t('{provider} failed ({status}).', { provider, status })
    case 'INVALID_REQUEST': case 'BAD_REQUEST': return status === undefined ? t('The model service refused the request.') : t('{provider} refused this request ({status}).', { provider, status })
    case 'INTERRUPTED': return t('DeepSeek Harness stopped before this turn finished.')
    case 'CONTEXT_WINDOW_EXCEEDED': return t('This conversation no longer fits in the context window. Start a new part to continue.')
    case 'IMAGE_REQUEST_TOO_LARGE': return t('Image too large for {provider}. Send a smaller image or switch models.', { provider })
    case 'REQUEST_TOO_LARGE': return status === undefined ? t('This request is too large for {provider}. Start a new part or send less content.', { provider }) : t('{provider} rejected this request because it is too large ({status}). Start a new part or send less content.', { provider, status })
    case 'TOOL_HISTORY_INVALID': return t('This conversation has an incomplete tool call in its history. Start a new part to continue.')
    case 'INVALID_REPLAY_STATE': return t('The conversation history could not be replayed. Start a new part to continue.')
    case 'UNKNOWN_MODEL': return t('This model is unavailable or not found. Pick another model.')
    case 'MODEL_UNSUPPORTED': return t('This model is not supported by {provider}. Pick another model.', { provider })
    case 'UNSUPPORTED_CONTENT': return t('This model does not support part of this message (such as an image or attachment).')
    case 'UNSUPPORTED_OPTION': return t('This model does not support one of the current request settings.')
    case 'UNSUPPORTED_REASONING_EFFORT': return t('This model does not support the chosen thinking level.')
    case 'EMPTY_RESPONSE': return t('The model returned an empty reply. Try again.')
    case 'STREAM_CLOSED': return t('The connection closed before the model finished. Try again.')
    case 'INVALID_TOOL_ARGUMENTS': case 'MALFORMED_RESPONSE': return t('The model returned an unreadable reply. Try again.')
    case 'INVALID_CONFIG': return t('The model configuration is invalid. Check model settings or pick another model.')
    case 'CLIENT_UPGRADE_REQUIRED': return t('DS Bot needs to be updated to use this model service.')
    case 'LOCAL_AGENT_MISSING': return t('The local agent is not available. Check its installation or pick another model.')
    case 'LOCAL_AGENT_SIGNIN': return t('The local agent needs a sign-in before it can run.')
    case 'LOCAL_AGENT_QUOTA': return t('The local agent is out of quota.')
    case 'LOCAL_AGENT_BUSY': return t('The local agent is busy right now. Wait a moment, then try again.')
    case 'LOCAL_AGENT_EXIT': return t('The local agent closed unexpectedly. Try again.')
    case 'LOCAL_AGENT_ERROR': return t('The local agent ran into an error.')
    case 'LOCAL_AGENT_MODEL': return t('The local agent could not switch to that model. Pick another model.')
    case 'LOCAL_AGENT_MODE': return t('The local agent could not switch to the selected permission mode.')
    case 'MODEL_SWITCH_COMPACTION_FAILED': return t('The conversation could not be compacted for this model. Try again or choose another model.')
    case 'TURN_PAUSED_LOOP': return t('{name} paused because tool calls kept failing or repeating. Reply with guidance or click Continue.', { name })
    case 'TURN_PAUSED_SWITCH_LIMIT': return t('{name} paused after switching conversation parts several times without stopping. Reply with guidance or click Continue.', { name })
    default: return t('This turn failed.')
  }
}

export function blockedActions(blocked: { code: string; provider?: string }, provider: string): { key: boolean; topUp: boolean; keyLabel: string } {
  return {
    key: ['MISSING_CREDENTIAL', 'INVALID_CREDENTIAL', 'AUTH'].includes(blocked.code),
    topUp: (blocked.code === 'QUOTA' && blocked.provider === 'deepseek-official') || blocked.code === 'ACCOUNT_QUOTA',
    keyLabel: blocked.code === 'MISSING_CREDENTIAL' ? t('Enter API key') : t('Enter the key again'),
  }
}

// Failures whose fix is another model: the one action the phone can carry out.
// Mirrors the model-bearing entries of turn-error.js fixesFor.
const MODEL_FIX_CODES = new Set([
  'NO_ADAPTER', 'UNKNOWN_MODEL', 'MODEL_UNSUPPORTED', 'UNSUPPORTED_CONTENT',
  'UNSUPPORTED_REASONING_EFFORT', 'UNSUPPORTED_OPTION', 'INVALID_CONFIG',
  'MODEL_SWITCH_COMPACTION_FAILED', 'LOCAL_AGENT_MISSING', 'LOCAL_AGENT_MODEL',
  'LOCAL_AGENT_MODE', 'LOCAL_AGENT_SIGNIN', 'LOCAL_AGENT_QUOTA',
])

export const offersModelFix = (code?: string): boolean => code !== undefined && MODEL_FIX_CODES.has(code)

// The current failure of a chat part, as Chat.tsx derives it from `bot.failures`
// (turns.js rememberFailure): keyed by part session, superseded once a later turn
// runs, and never doubled when `bot.blocked` already reports the same session.
export function currentChatFailure(
  failures: Record<string, { turn?: number; code?: string; message?: string; provider?: string; status?: number; at?: number }> | undefined,
  sessionId: string,
  latestTurn: number | undefined,
  blockedSessionId: string | undefined,
): { code?: string; message?: string; provider?: string; status?: number } | undefined {
  const entries = Object.entries(failures ?? {}).filter(([, failure]) => typeof failure?.code === 'string')
  if (entries.length === 0) return undefined
  const current = entries.filter(([partSessionId, failure]) => {
    if (partSessionId !== sessionId) return false
    if (partSessionId === blockedSessionId) return false
    const turn = failure.turn
    return !(typeof turn === 'number' && turn >= 1 && typeof latestTurn === 'number' && latestTurn > turn)
  })
  if (current.length === 0) return undefined
  const [, failure] = current.sort((a, b) => (b[1].at ?? 0) - (a[1].at ?? 0))[0]
  return { code: failure.code, message: failure.message, provider: failure.provider, status: failure.status }
}
