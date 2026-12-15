import type { Bot } from '../../connection.ts'

export type Translate = (text: string, vars?: Record<string, string | number>) => string

const passthrough: Translate = (text, vars) => (
  vars === undefined
    ? text
    : text.replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k] ?? ''))
)

// The desktop's repair card copy (ds-bot/src/client/turn-error.js), aligned by DSH
// failure code so mobile never collapses local-agent / quota / context errors into
// a generic "This turn failed.".
export function formatFailureText(
  code: string,
  name: string,
  provider: string,
  status?: number,
  translate: Translate = passthrough,
): string {
  switch (code) {
    case 'MISSING_CREDENTIAL': return translate("{name}'s model has no API key yet.", { name })
    case 'INVALID_CREDENTIAL': return translate('This API key is not in the right format.')
    case 'AUTH': return status === undefined
      ? translate('{provider} did not accept the current API key.', { provider })
      : translate('{provider} did not accept the current API key ({status}).', { provider, status })
    case 'CONTENT_POLICY': return status === undefined
      ? translate('{provider} blocked this request with its content filter. The API key is not the problem; edit the input or start a new chat.', { provider })
      : translate('{provider} blocked this request with its content filter ({status}). The API key is not the problem; edit the input or start a new chat.', { provider, status })
    case 'CONTENT_REFUSED': return status === undefined
      ? translate('{provider} refused this request under its content safety policy. Edit the input or start a new chat.', { provider })
      : translate('{provider} refused this request under its content safety policy ({status}). Edit the input or start a new chat.', { provider, status })
    case 'INPUT_CONTENT_BLOCKED': return translate('The model service blocked this input.')
    case 'QUOTA': return status === undefined
      ? translate('{provider} is out of balance or quota.', { provider })
      : translate('{provider} is out of balance or quota ({status}).', { provider, status })
    case 'ACCOUNT_QUOTA': return translate('The DeepSeek account balance is too low.')
    case 'ACCOUNT_SIGN_IN_REQUIRED':
    case 'ACCOUNT_SIGNED_OUT':
    case 'ACCOUNT_TOKEN_INVALID': return translate('The DeepSeek account sign-in has expired.')
    case 'TRANSPORT':
    case 'TIMEOUT': return translate('Could not reach the model service.')
    case 'RATE_LIMIT': return status === undefined
      ? translate('Too many requests. Wait a moment, then try again.')
      : translate('Too many requests ({status}). Wait a moment, then try again.', { status })
    case 'SERVER': return status === undefined
      ? translate('The model service failed.')
      : translate('{provider} failed ({status}).', { provider, status })
    case 'INVALID_REQUEST':
    case 'BAD_REQUEST': return status === undefined
      ? translate('The model service refused the request.')
      : translate('{provider} refused this request ({status}).', { provider, status })
    case 'INTERRUPTED': return translate('DeepSeek Harness stopped before this turn finished.')
    case 'CONTEXT_WINDOW_EXCEEDED': return translate('This conversation no longer fits in the context window. Start a new part to continue.')
    case 'REQUEST_TOO_LARGE': return status === undefined
      ? translate('This request is too large for {provider}. Start a new part or send less content.', { provider })
      : translate('{provider} rejected this request because it is too large ({status}). Start a new part or send less content.', { provider, status })
    case 'TOOL_HISTORY_INVALID': return translate('This conversation has an incomplete tool call in its history. Start a new part to continue.')
    case 'INVALID_REPLAY_STATE': return translate('The conversation history could not be replayed. Start a new part to continue.')
    case 'UNKNOWN_MODEL': return translate('This model is unavailable or not found. Pick another model.')
    case 'MODEL_UNSUPPORTED': return translate('This model is not supported by {provider}. Pick another model.', { provider })
    case 'UNSUPPORTED_CONTENT': return translate('This model does not support part of this message (such as an image or attachment).')
    case 'UNSUPPORTED_OPTION': return translate('This model does not support one of the current request settings.')
    case 'UNSUPPORTED_REASONING_EFFORT': return translate('This model does not support the chosen thinking level.')
    case 'EMPTY_RESPONSE': return translate('The model returned an empty reply. Try again.')
    case 'STREAM_CLOSED': return translate('The connection closed before the model finished. Try again.')
    case 'INVALID_TOOL_ARGUMENTS':
    case 'MALFORMED_RESPONSE': return translate('The model returned an unreadable reply. Try again.')
    case 'INVALID_CONFIG': return translate('The model configuration is invalid. Check model settings or pick another model.')
    case 'CLIENT_UPGRADE_REQUIRED': return translate('DS Bot needs to be updated to use this model service.')
    case 'LOCAL_AGENT_MISSING': return translate('The local agent is not available. Check its installation or pick another model.')
    case 'LOCAL_AGENT_SIGNIN': return translate('The local agent needs a sign-in before it can run.')
    case 'LOCAL_AGENT_QUOTA': return translate('The local agent is out of quota.')
    case 'LOCAL_AGENT_BUSY': return translate('The local agent is busy right now. Wait a moment, then try again.')
    case 'LOCAL_AGENT_EXIT': return translate('The local agent closed unexpectedly. Try again.')
    case 'LOCAL_AGENT_ERROR': return translate('The local agent ran into an error.')
    case 'LOCAL_AGENT_MODEL': return translate('The local agent could not switch to that model. Pick another model.')
    case 'LOCAL_AGENT_MODE': return translate('The local agent could not switch to the selected permission mode.')
    case 'MODEL_SWITCH_COMPACTION_FAILED': return translate('The conversation could not be compacted for this model. Try again or choose another model.')
    case 'TURN_PAUSED_LOOP': return translate('{name} paused because tool calls kept failing or repeating. Reply with guidance or click Continue.', { name })
    case 'TURN_PAUSED_SWITCH_LIMIT': return translate('{name} paused after switching conversation parts several times without stopping. Reply with guidance or click Continue.', { name })
    default: return translate('This turn failed.')
  }
}

const NEW_PART_CODES = new Set([
  'CONTEXT_WINDOW_EXCEEDED',
  'REQUEST_TOO_LARGE',
  'INPUT_CONTENT_BLOCKED',
  'TOOL_HISTORY_INVALID',
  'INVALID_REPLAY_STATE',
])

export function resolveBlockedActions(
  blocked: NonNullable<Bot['blocked']>,
  translate: Translate = passthrough,
): { key: boolean; topUp: boolean; newPart: boolean; keyLabel: string } {
  return {
    key: ['MISSING_CREDENTIAL', 'INVALID_CREDENTIAL', 'AUTH'].includes(blocked.code),
    topUp: (blocked.code === 'QUOTA' && blocked.provider === 'deepseek-official') || blocked.code === 'ACCOUNT_QUOTA',
    newPart: NEW_PART_CODES.has(blocked.code),
    keyLabel: blocked.code === 'MISSING_CREDENTIAL' ? translate('Enter API key') : translate('Enter the key again'),
  }
}
