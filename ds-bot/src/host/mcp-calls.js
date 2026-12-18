// MCP call log: what the team's Bots called on their MCP servers, how long each call took,
// how big the exchange was, and whether it failed.
//
// It records metadata only. Argument values, result content and error text never enter an
// entry, so the log cannot become a second copy of what a tool was given or returned. The
// entries live in memory for the life of the host and are never written to disk.
//
// Every MCP server DS Bot mounts registers its tools as `mcp__<server>__<tool>` through
// DSH's `@deepseek-ai/dsh-mcp-client`, and every tool call runs inside DSH's `tools/execute`
// waterfall. That waterfall is where this log listens: it sees catalog MCP plugins, saved
// MCP capabilities and remote connectors alike, and its timing excludes the approval wait,
// which DSH resolves before the waterfall starts. The listener is registered outside the
// secrets wrapper, so the sizes are those of what the model is given, after redaction.
const MCP_TOOL = /^mcp__([A-Za-z0-9_-]{1,32})__(.+)$/
const SAFE_KEY = /^[A-Za-z0-9_.-]{1,64}$/
const SAFE_NAME = /^[A-Za-z][A-Za-z0-9]{0,63}$/
const SAFE_CODE = /^[A-Za-z0-9_./:-]{1,64}$/
const BLOB_TYPES = new Set(['image', 'audio', 'blob'])

export const MAX_ENTRIES = 2000
export const DEFAULT_LIMIT = 500
const MAX_ARG_KEYS = 24
const MAX_BLOB_SCAN = 256
const MAX_ID_LENGTH = 128
const MAX_TOOL_LENGTH = 128

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function jsonBytes(value) {
  try {
    const text = JSON.stringify(value)
    return typeof text === 'string' ? Buffer.byteLength(text) : undefined
  } catch {
    return undefined
  }
}

function safeText(value, pattern) {
  return typeof value === 'string' && pattern.test(value) ? value : undefined
}

/** The error's class and code, when they are plain identifiers; never its message. */
function errorIdentity(info) {
  if (!isRecord(info)) return {}
  const name = safeText(info.name, SAFE_NAME)
  const code = safeText(info.code, SAFE_CODE)
  return { ...(name !== undefined ? { errorName: name } : {}), ...(code !== undefined ? { errorCode: code } : {}) }
}

/** The top-level argument names a call carried; schema names, never values. */
function argKeysOf(args) {
  if (!isRecord(args)) return []
  const keys = []
  for (const key of Object.keys(args)) {
    if (keys.length >= MAX_ARG_KEYS) break
    if (SAFE_KEY.test(key)) keys.push(key)
  }
  return keys
}

/**
 * The size of what a call returned, and how much of it was inline binary.
 * A tool's canonical `value` is what the MCP server sent (the content array, base64 and
 * all); a failed call has none, so its rendered error content is measured instead.
 */
function measureResult(result) {
  if (!isRecord(result)) return {}
  const value = result.value
  const content = isRecord(value) && Array.isArray(value.content) ? value.content : undefined
  let blobBytes = 0
  let blobItems = 0
  for (const item of content?.slice(0, MAX_BLOB_SCAN) ?? []) {
    if (!isRecord(item) || typeof item.data !== 'string' || !BLOB_TYPES.has(item.type)) continue
    blobItems += 1
    blobBytes += item.data.length
  }
  const resultBytes = value !== undefined ? jsonBytes(value) : jsonBytes(result.content)
  return {
    ...(resultBytes !== undefined ? { resultBytes } : {}),
    ...(blobItems > 0 ? { blobBytes, blobItems } : {}),
  }
}

const elapsedMs = started => Math.max(0, Math.round(performance.now() - started))

/** A bounded, in-memory log: the newest `capacity` entries, oldest first. */
export function createMcpCallLog({ capacity = MAX_ENTRIES } = {}) {
  const max = Number.isInteger(capacity) && capacity > 0 ? capacity : MAX_ENTRIES
  const entries = []
  let recorded = 0
  let dropped = 0

  function record(entry) {
    recorded += 1
    entries.push({ id: recorded, ...entry })
    while (entries.length > max) {
      entries.shift()
      dropped += 1
    }
    return recorded
  }

  /** Newest first, at most `limit` entries that started at or after `since` (epoch ms). */
  function read({ since, server, errorsOnly, limit } = {}) {
    const from = Number.isFinite(since) && since > 0 ? since : 0
    const wanted = typeof server === 'string' && server !== '' ? server : undefined
    const onlyErrors = errorsOnly === true
    const cap = Number.isInteger(limit) && limit > 0 ? Math.min(limit, max) : Math.min(DEFAULT_LIMIT, max)
    const picked = []
    let matched = 0
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index]
      if (entry.startedAt < from) continue
      if (wanted !== undefined && entry.server !== wanted) continue
      if (onlyErrors && entry.status === 'ok') continue
      matched += 1
      if (picked.length < cap) picked.push(entry)
    }
    return {
      capacity: max,
      recorded,
      dropped,
      matched,
      oldestAt: entries.length > 0 ? entries[0].startedAt : null,
      newestAt: entries.length > 0 ? entries[entries.length - 1].startedAt : null,
      entries: picked,
    }
  }

  return { record, read }
}

export function install(rt) {
  const log = createMcpCallLog({ capacity: rt.config?.mcpCallLogSize })

  const botOf = (sessionId) => {
    try {
      const botId = rt.selfOf?.(sessionId)
      return typeof botId === 'string' && botId !== '' && botId.length <= MAX_ID_LENGTH ? botId : undefined
    } catch {
      return undefined
    }
  }

  rt.ctx.on('tools/execute', async function mcpCallLog(exec, next) {
    const target = MCP_TOOL.exec(typeof exec?.name === 'string' ? exec.name : '')
    if (target === null) return next()
    const sessionId = typeof exec.agent?.id === 'string' && exec.agent.id.length <= MAX_ID_LENGTH ? exec.agent.id : undefined
    const botId = sessionId === undefined ? undefined : botOf(sessionId)
    const argBytes = jsonBytes(exec.arguments)
    const startedAt = Date.now()
    const started = performance.now()
    const base = {
      server: target[1],
      tool: target[2].slice(0, MAX_TOOL_LENGTH),
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(botId !== undefined ? { botId } : {}),
      // A call the model made inside `run_code` reaches the same server through the same
      // waterfall; it is logged, and marked, because its parent call is logged too.
      ...(exec.parent !== undefined ? { nested: true } : {}),
      startedAt,
      argKeys: argKeysOf(exec.arguments),
      ...(argBytes !== undefined ? { argBytes } : {}),
    }
    let result
    try {
      result = await next()
    } catch (error) {
      log.record({
        ...base,
        durationMs: elapsedMs(started),
        status: 'failed',
        ...errorIdentity(isRecord(error) ? error : undefined),
      })
      throw error
    }
    const failed = result?.isError === true
    log.record({
      ...base,
      durationMs: elapsedMs(started),
      status: failed ? 'tool-error' : 'ok',
      ...(failed ? errorIdentity(result?.error?.info) : {}),
      ...measureResult(result),
    })
    return result
  })

  rt.mcpCalls = log
}

const EMPTY = Object.freeze({
  capacity: 0,
  recorded: 0,
  dropped: 0,
  matched: 0,
  oldestAt: null,
  newestAt: null,
  entries: Object.freeze([]),
})

export function mcpCallsRoutes(rt) {
  return {
    'mcp-calls': {
      readOnly: true,
      handler: ({ body, remote }) => {
        if (remote) {
          throw Object.assign(new Error('The MCP call log can only be read on this computer'), { code: 'bot/refused' })
        }
        return rt.mcpCalls?.read(isRecord(body) ? body : {}) ?? EMPTY
      },
    },
  }
}
