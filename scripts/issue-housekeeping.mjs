#!/usr/bin/env node
// Conservative daily issue housekeeping for DS Bot:
//   1. `duplicate` cleanup (runs first): closes open `duplicate`-labeled issues ONLY when an
//      unambiguous canonical issue (from timeline `marked_as_duplicate` respecting unmarks, or
//      from maintainer-authored comments without negation/questions) is already `closed` with
//      `state_reason === 'completed'`, the issue is not pinned on GitHub, and the duplicate issue
//      itself has NO open PRs referencing it (including documented fix/feat branch names).
//   2. `needs-info` lifecycle: warns inactive issues after 7 days and closes as `not_planned`
//      7 days after warning. Strictly skips P0, release-blocker, maintainer, needs-decision,
//      upstream, do-not-close, pinned (label or GitHub pin), any issue referenced by an open PR,
//      missing `labeled` events, or any issue where the author replied after `needs-info` / reopen.
// Zero external dependencies (Node 24 ESM).
//
// Usage:
//   node scripts/issue-housekeeping.mjs [--repo Fei-Craft/DS-Bot] [--dry-run] [--warn-days 7] [--close-days 7] [--max-actions 20] [--json]

import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_API_BASE, DEFAULT_REPO } from './check-release-milestone.mjs'

export const STALE_MARKER = '<!-- dsbot-stale-needs-info:v1 -->'
export const MAX_PAGINATION_PAGES = 50
export const NEEDS_INFO_PROTECTED_LABELS = Object.freeze(new Set([
  'p0',
  'release-blocker',
  'maintainer',
  'needs-decision',
  'upstream',
  'do-not-close',
  'pinned',
]))
export const DUPLICATE_PROTECTED_LABELS = Object.freeze(new Set([
  'maintainer',
  'do-not-close',
  'pinned',
]))
export const TRUSTED_ASSOCIATIONS = Object.freeze(new Set([
  'OWNER',
  'MEMBER',
  'COLLABORATOR',
]))
export const TRUSTED_BOT_LOGINS = Object.freeze(new Set([
  'github-actions[bot]',
]))

const DUPLICATE_REF_RE = /(?:duplicate\s+of|duplicates?|dup\s+of|重复(?:单)?(?:[:：]\s*原单)?|原单(?:为|是)?)\s*#(\d+)\b/giu
const DUPLICATE_NEG_OR_QUESTION_RE = /(?:\b(?:not|isn't|aren't|wasn't|weren't|no|never|neither|whether|maybe|possibly|probably)\b|不是|并非|非重复|不同根|根因不同|不同问题|[?？])/iu
const FENCED_CODE_RE = /(?:```[\s\S]*?```|~~~[\s\S]*?~~~)/gu
const INLINE_CODE_RE = /`[^`\r\n]*`/gu
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/gu
const BLOCKQUOTE_LINE_RE = /^\s*>/u
const ISSUE_REF_RE = /#(\d{1,6})\b/gu
const BRANCH_ISSUE_RE = /^(?:fix|feat|feature|bug|bugfix|hotfix|docs|chore|refactor|perf|test|ci|issue|issues|wt|t3)\/(?:(?:hot|fix|feat|issue|gh|review|s\d+)[-_])?(\d{1,6})(?=[-_\/]|$)/iu
const DAY_MS = 24 * 60 * 60 * 1000

function lowerLabels(issue) {
  const labels = Array.isArray(issue?.labels) ? issue.labels : []
  return new Set(
    labels
      .map((l) => (typeof l === 'string' ? l : String(l?.name ?? '')).trim().toLowerCase())
      .filter(Boolean),
  )
}

function parseMs(iso) {
  const ms = Date.parse(String(iso ?? ''))
  return Number.isFinite(ms) ? ms : null
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function isTrustedWarningComment(comment) {
  if (!comment || typeof comment !== 'object') return false
  const body = String(comment.body || '')
  if (!body.trimStart().startsWith(STALE_MARKER)) return false
  const login = String(comment.user?.login || '').trim().toLowerCase()
  const assoc = String(comment.author_association || '').trim().toUpperCase()
  return TRUSTED_BOT_LOGINS.has(login) || TRUSTED_ASSOCIATIONS.has(assoc)
}

function isMaintainerComment(comment) {
  if (!comment || typeof comment !== 'object') return false
  const assoc = String(comment.author_association || '').trim().toUpperCase()
  return TRUSTED_ASSOCIATIONS.has(assoc)
}

function isBotLogin(login) {
  return String(login || '').trim().toLowerCase().endsWith('[bot]')
}

function assertSameOrigin(urlStr, allowedOrigin) {
  let parsed
  try {
    parsed = new URL(urlStr)
  } catch {
    throw new Error(`Invalid pagination URL: ${String(urlStr)}`)
  }
  if (parsed.origin !== allowedOrigin) {
    throw new Error(`Refusing cross-origin pagination URL (${parsed.origin} !== ${allowedOrigin})`)
  }
  return parsed.toString()
}

/**
 * Extract an issue number from documented branch-name conventions such as
 * `fix/123-timeout`, `feat/123-name`, `fix/s21-3965-name`, `fix/hot-123-name`,
 * or `chore/123-task` without matching semver (`hotfix/0.4.2-x`) or timestamps.
 */
export function extractIssueNumbersFromBranchName(branchRef) {
  const nums = new Set()
  if (typeof branchRef !== 'string' || !branchRef.trim()) return nums
  const match = BRANCH_ISSUE_RE.exec(branchRef.trim())
  if (match) {
    const n = Number(match[1])
    if (Number.isSafeInteger(n) && n > 0) nums.add(n)
  }
  return nums
}

/**
 * Determine whether an issue is currently pinned on GitHub based on its
 * `pinned` / `unpinned` timeline or issue events. Fails closed when a `pinned`
 * event has an unparseable timestamp and no subsequent valid unpin is proven.
 */
export function isIssuePinned(events = []) {
  let latestPinMs = null
  let latestUnpinMs = null
  let lastStateByOrder = false
  let sawPinEvent = false
  let hasUnparseableTimestamp = false
  for (const ev of events || []) {
    if (ev?.event !== 'pinned' && ev?.event !== 'unpinned') continue
    sawPinEvent = true
    const isPin = ev.event === 'pinned'
    lastStateByOrder = isPin
    const t = parseMs(ev?.created_at)
    if (t === null) {
      hasUnparseableTimestamp = true
      continue
    }
    if (isPin) {
      if (latestPinMs === null || t > latestPinMs) latestPinMs = t
    } else if (latestUnpinMs === null || t > latestUnpinMs) {
      latestUnpinMs = t
    }
  }
  if (!sawPinEvent) return false
  if (hasUnparseableTimestamp) {
    return lastStateByOrder || (latestPinMs !== null && (latestUnpinMs === null || latestPinMs >= latestUnpinMs))
  }
  if (latestPinMs === null) return false
  if (latestUnpinMs === null) return true
  if (latestPinMs === latestUnpinMs) return lastStateByOrder
  return latestPinMs > latestUnpinMs
}

/**
 * Collect every `#N`, same-repo issue URL, and documented branch-name issue number
 * referenced by open PRs so housekeeping never auto-closes an issue with active work in flight.
 */
export function collectOpenPrReferencedIssues(openPrs = [], repo = DEFAULT_REPO) {
  const referenced = new Set()
  const urlRe = new RegExp(`https?:\\/\\/github\\.com\\/${escapeRegExp(repo)}\\/issues\\/(\\d{1,6})\\b`, 'giu')
  for (const pr of openPrs) {
    if (!pr || typeof pr !== 'object') continue
    const branchRef = String(pr.head?.ref || '')
    for (const n of extractIssueNumbersFromBranchName(branchRef)) {
      if (n !== pr.number) referenced.add(n)
    }
    const text = `${pr.title || ''}\n${branchRef}\n${pr.body || ''}`
    for (const match of text.matchAll(ISSUE_REF_RE)) {
      const n = Number(match[1])
      if (Number.isSafeInteger(n) && n > 0 && n !== pr.number) referenced.add(n)
    }
    for (const match of text.matchAll(urlRe)) {
      const n = Number(match[1])
      if (Number.isSafeInteger(n) && n > 0 && n !== pr.number) referenced.add(n)
    }
  }
  return referenced
}

/**
 * Pure decision function for one `needs-info` open issue.
 * Returns `{ action: 'skip' | 'warn' | 'close', reason, ... }`.
 */
export function evaluateNeedsInfoIssue({
  issue,
  events = [],
  comments = [],
  openPrReferencedIssues = new Set(),
  isPinned = false,
  now = new Date(),
  warnAfterDays = 7,
  closeAfterWarnDays = 7,
} = {}) {
  if (!issue || issue.pull_request || issue.state !== 'open') {
    return { action: 'skip', reason: 'not-open-issue' }
  }
  const labels = lowerLabels(issue)
  if (!labels.has('needs-info')) {
    return { action: 'skip', reason: 'missing-needs-info-label' }
  }
  for (const protectedLabel of NEEDS_INFO_PROTECTED_LABELS) {
    if (labels.has(protectedLabel)) {
      return { action: 'skip', reason: `protected-label:${protectedLabel}` }
    }
  }
  if (isPinned || isIssuePinned(events)) {
    return { action: 'skip', reason: 'pinned-issue' }
  }
  if (openPrReferencedIssues.has(issue.number)) {
    return { action: 'skip', reason: 'has-open-pr' }
  }

  const nowMs = now instanceof Date ? now.getTime() : Number(now)

  let labeledAtMs = null
  let latestReopenedMs = null
  for (const ev of events || []) {
    const t = parseMs(ev?.created_at)
    if (ev?.event === 'labeled' && String(ev.label?.name || '').trim().toLowerCase() === 'needs-info') {
      if (t !== null && (labeledAtMs === null || t > labeledAtMs)) labeledAtMs = t
    } else if (ev?.event === 'reopened') {
      if (t === null) return { action: 'skip', reason: 'invalid-reopened-event' }
      if (latestReopenedMs === null || t > latestReopenedMs) latestReopenedMs = t
    }
  }
  // Fail closed when the `labeled(needs-info)` timestamp cannot be established.
  if (labeledAtMs === null) {
    return { action: 'skip', reason: 'missing-labeled-event' }
  }

  // Reopening an auto-closed issue resets the warning window so it gets a fresh 7d+7d cycle.
  const cycleStartMs = Math.max(labeledAtMs, latestReopenedMs ?? 0)
  const issueAuthor = String(issue.user?.login || '').trim().toLowerCase()
  let latestWarningMs = null
  let latestHumanCommentMs = null
  let authorRepliedAfterCycle = false

  for (const c of comments || []) {
    const t = parseMs(c?.created_at)
    if (t === null) continue
    if (isTrustedWarningComment(c)) {
      const afterReopen = latestReopenedMs === null || t > latestReopenedMs
      if (t >= labeledAtMs && afterReopen && (latestWarningMs === null || t > latestWarningMs)) {
        latestWarningMs = t
      }
      continue
    }
    const commenter = String(c?.user?.login || '').trim().toLowerCase()
    if (isBotLogin(commenter)) continue
    if (latestHumanCommentMs === null || t > latestHumanCommentMs) {
      latestHumanCommentMs = t
    }
    const isAfterCycle = latestReopenedMs !== null ? t >= cycleStartMs : t > cycleStartMs
    if (issueAuthor && commenter === issueAuthor && isAfterCycle) {
      authorRepliedAfterCycle = true
    }
  }

  // Once the reporter has replied after `needs-info` (or reopen), hand back to maintainers
  // instead of warning or auto-closing while triage catches up.
  if (authorRepliedAfterCycle) {
    return { action: 'skip', reason: 'author-replied-awaiting-triage' }
  }

  if (latestWarningMs !== null && (latestHumanCommentMs === null || latestHumanCommentMs <= latestWarningMs)) {
    const daysSinceWarn = (nowMs - latestWarningMs) / DAY_MS
    if (daysSinceWarn >= closeAfterWarnDays) {
      return {
        action: 'close',
        reason: 'expired-after-warning',
        daysSinceWarn: Number(daysSinceWarn.toFixed(1)),
      }
    }
    return {
      action: 'skip',
      reason: 'awaiting-reply-after-warning',
      daysSinceWarn: Number(daysSinceWarn.toFixed(1)),
    }
  }

  const lastActivityMs = Math.max(cycleStartMs, latestHumanCommentMs ?? 0)
  const idleDays = (nowMs - lastActivityMs) / DAY_MS
  if (idleDays >= warnAfterDays) {
    return {
      action: 'warn',
      reason: 'inactive-needs-info',
      idleDays: Number(idleDays.toFixed(1)),
    }
  }
  return {
    action: 'skip',
    reason: 'recently-active',
    idleDays: Number(idleDays.toFixed(1)),
  }
}

function sanitizeDuplicateText(text) {
  if (typeof text !== 'string' || text === '') return ''
  return text
    .replace(FENCED_CODE_RE, '\n')
    .replace(HTML_COMMENT_RE, '\n')
    .replace(INLINE_CODE_RE, ' ')
    .split(/\r?\n/u)
    .filter((line) => !BLOCKQUOTE_LINE_RE.test(line))
    .filter((line) => !DUPLICATE_NEG_OR_QUESTION_RE.test(line))
    .join('\n')
}

/**
 * Extract canonical issue numbers from:
 *   1. GitHub timeline `marked_as_duplicate` events (honoring `unmarked_as_duplicate`).
 *   2. Maintainer-authored (`OWNER` / `MEMBER` / `COLLABORATOR`) comments after stripping
 *      code blocks, HTML comments, blockquotes, and lines containing negation or questions.
 * External comments and untrusted bodies are never trusted to close issues.
 */
function extractDuplicateEventTarget(ev, selfNum) {
  const canonicalNum = Number(ev?.canonical?.number || 0)
  if (Number.isSafeInteger(canonicalNum) && canonicalNum > 0) {
    // If `ev.canonical` is present and points to `selfNum`, this issue is the canonical target,
    // not the duplicate — never reverse the relationship onto `ev.duplicate`.
    return canonicalNum === selfNum ? 0 : canonicalNum
  }
  const fallback = Number(ev?.duplicate?.number || ev?.source?.issue?.number || 0)
  return Number.isSafeInteger(fallback) && fallback > 0 && fallback !== selfNum ? fallback : 0
}

export function extractCanonicalIssueNumbers({ issue, timelineEvents = [], comments = [] } = {}) {
  const selfNum = Number(issue?.number || 0)
  const markedEvents = []
  const unmarkedTargets = new Map()
  let globalUnmarkedAtMs = null
  let latestReopenedMs = null

  for (const ev of timelineEvents || []) {
    const evMs = parseMs(ev?.created_at)
    if (ev?.event === 'reopened') {
      latestReopenedMs = evMs !== null
        ? Math.max(latestReopenedMs ?? 0, evMs)
        : Number.POSITIVE_INFINITY
    } else if (ev?.event === 'marked_as_duplicate') {
      const target = extractDuplicateEventTarget(ev, selfNum)
      if (target > 0) {
        markedEvents.push({ target, ms: evMs })
      }
    } else if (ev?.event === 'unmarked_as_duplicate') {
      const target = extractDuplicateEventTarget(ev, selfNum)
      if (target > 0) {
        const prev = unmarkedTargets.get(target)
        unmarkedTargets.set(target, evMs !== null ? Math.max(prev ?? 0, evMs) : Number.POSITIVE_INFINITY)
      } else if (!ev?.canonical?.number || Number(ev.canonical.number) !== selfNum) {
        globalUnmarkedAtMs = evMs !== null
          ? Math.max(globalUnmarkedAtMs ?? 0, evMs)
          : Number.POSITIVE_INFINITY
      }
    }
  }

  // Reopening an auto-closed duplicate invalidates all prior duplicate marks/comments so it can
  // never enter an infinite re-close loop unless re-marked after the reopen.
  const activeTimeline = new Set()
  for (const { target, ms } of markedEvents) {
    if (latestReopenedMs !== null && (ms === null || ms <= latestReopenedMs)) continue
    if (globalUnmarkedAtMs !== null && (ms === null || ms <= globalUnmarkedAtMs)) continue
    const unmarkedMs = unmarkedTargets.get(target)
    if (unmarkedMs !== undefined && (ms === null || ms <= unmarkedMs)) continue
    activeTimeline.add(target)
  }
  if (activeTimeline.size > 0) return [...activeTimeline].sort((a, b) => a - b)

  const fromMaintainerText = new Set()
  for (const comment of comments || []) {
    if (!isMaintainerComment(comment)) continue
    const commentMs = parseMs(comment.created_at)
    if (latestReopenedMs !== null && (commentMs === null || commentMs <= latestReopenedMs)) {
      continue
    }
    if (globalUnmarkedAtMs !== null && (commentMs === null || commentMs <= globalUnmarkedAtMs)) {
      continue
    }
    const clean = sanitizeDuplicateText(String(comment.body || ''))
    for (const match of clean.matchAll(DUPLICATE_REF_RE)) {
      const n = Number(match[1])
      if (!Number.isSafeInteger(n) || n <= 0 || n === selfNum) continue
      const unmarkedMs = unmarkedTargets.get(n)
      if (unmarkedMs !== undefined && (commentMs === null || commentMs <= unmarkedMs)) {
        continue
      }
      fromMaintainerText.add(n)
    }
  }
  return [...fromMaintainerText].sort((a, b) => a - b)
}

/**
 * Pure decision function for one `duplicate`-labeled open issue.
 * Only closes if every identified canonical issue is `closed` with `state_reason === 'completed'`.
 */
export function evaluateDuplicateIssue({
  issue,
  canonicalNumbers = [],
  canonicalIssuesByNum = new Map(),
  openPrReferencedIssues = new Set(),
  timelineEvents = [],
  isPinned = false,
} = {}) {
  if (!issue || issue.pull_request || issue.state !== 'open') {
    return { action: 'skip', reason: 'not-open-issue' }
  }
  const labels = lowerLabels(issue)
  if (!labels.has('duplicate')) {
    return { action: 'skip', reason: 'missing-duplicate-label' }
  }
  for (const protectedLabel of DUPLICATE_PROTECTED_LABELS) {
    if (labels.has(protectedLabel)) {
      return { action: 'skip', reason: `protected-label:${protectedLabel}` }
    }
  }
  if (isPinned || isIssuePinned(timelineEvents)) {
    return { action: 'skip', reason: 'pinned-issue' }
  }
  if (openPrReferencedIssues.has(issue.number)) {
    return { action: 'skip', reason: 'has-open-pr' }
  }
  if (!Array.isArray(canonicalNumbers) || canonicalNumbers.length === 0) {
    return { action: 'skip', reason: 'no-canonical-ref' }
  }

  const verifiedCompleted = []
  for (const num of canonicalNumbers) {
    const target = canonicalIssuesByNum.get(num)
    if (!target || target.pull_request) {
      return { action: 'skip', reason: `canonical-unresolved:#${num}` }
    }
    if (target.state !== 'closed' || target.state_reason !== 'completed') {
      return { action: 'skip', reason: `canonical-not-completed:#${num}(${target.state}/${target.state_reason || 'none'})` }
    }
    verifiedCompleted.push(num)
  }

  return {
    action: 'close',
    reason: 'canonical-completed',
    canonicalNumbers: verifiedCompleted,
  }
}

export function buildNeedsInfoWarnComment(closeAfterWarnDays = 7, warnAfterDays = 7) {
  return [
    STALE_MARKER,
    `本 Issue 当前标记为 \`needs-info\` 且已超过 ${warnAfterDays} 天未收到新回复。请补充复现步骤、DS Bot / DSH 版本号或诊断日志；如未来 **${closeAfterWarnDays} 天**内仍无更新，将自动关闭（后续随时可补充信息重新打开）。`,
    '',
    `This issue is labeled \`needs-info\` and has had no new activity for ${warnAfterDays}+ days. Please share reproduction steps, DS Bot / DSH versions, or diagnostic logs. It will be automatically closed after **${closeAfterWarnDays} more days** without a reply (and can be reopened anytime).`,
  ].join('\n')
}

export function buildNeedsInfoCloseComment() {
  return [
    '由于 `needs-info` 提醒后仍超期未收到补充信息，现自动关闭本 Issue。如在最新版本仍复现，欢迎附版本与诊断日志随时重新打开。',
    '',
    'Closing automatically after no follow-up to the `needs-info` reminder. Feel free to reopen with version details and logs if this still reproduces on the latest release.',
  ].join('\n')
}

export function buildDuplicateCloseComment(canonicalNumbers = []) {
  const refs = canonicalNumbers.map((n) => `#${n}`).join(' / ')
  return [
    `重复单：对应原单 ${refs} 已修复并关闭，现自动同步关闭本单。如在最新版本仍复现欢迎补充信息重新打开。`,
    '',
    `Closing automatically as a duplicate of ${refs}, which has been completed and closed. Please reopen with updated details if this still reproduces on the latest release.`,
  ].join('\n')
}

async function githubJson(url, {
  token = '',
  method = 'GET',
  body = null,
  accept = 'application/vnd.github+json',
  allowedOrigin = '',
  fetchImpl = fetch,
} = {}) {
  const safeUrl = allowedOrigin ? assertSameOrigin(url, allowedOrigin) : url
  const headers = {
    Accept: accept,
    'User-Agent': 'ds-bot-issue-housekeeping',
    'X-GitHub-Api-Version': '2022-11-28',
  }
  if (token) headers.Authorization = `Bearer ${token}`
  if (body !== null) headers['Content-Type'] = 'application/json'

  const res = await fetchImpl(safeUrl, {
    method,
    headers,
    ...(body !== null ? { body: JSON.stringify(body) } : {}),
  })
  const text = await res.text()
  let data = null
  if (text) {
    try {
      data = JSON.parse(text)
    } catch (err) {
      if (res.ok) throw new Error(`Invalid JSON from GitHub API (${safeUrl})`, { cause: err })
      data = null
    }
  }
  if (!res.ok) {
    const err = new Error(`GitHub API ${res.status} (${safeUrl}): ${data?.message || text.slice(0, 200) || `HTTP ${res.status}`}`)
    err.status = res.status
    throw err
  }
  return { data, link: res.headers?.get?.('link') || '' }
}

export async function paginate(url, opts = {}) {
  const allowedOrigin = opts.allowedOrigin || new URL(url).origin
  const items = []
  let nextUrl = assertSameOrigin(url, allowedOrigin)
  let pages = 0
  while (nextUrl) {
    if (pages >= MAX_PAGINATION_PAGES) {
      throw new Error(`Pagination limit (${MAX_PAGINATION_PAGES}) exceeded for ${url}`)
    }
    pages += 1
    const { data, link } = await githubJson(nextUrl, { ...opts, allowedOrigin })
    if (!Array.isArray(data)) {
      throw new Error(`Expected array from GitHub API (${nextUrl}), got ${data === null ? 'null' : typeof data}`)
    }
    items.push(...data)
    const m = /<([^>]+)>;\s*rel="next"/u.exec(link)
    nextUrl = m ? assertSameOrigin(m[1], allowedOrigin) : ''
  }
  return items
}

export async function runIssueHousekeeping({
  repo = DEFAULT_REPO,
  token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '',
  apiBase = DEFAULT_API_BASE,
  dryRun = true,
  warnAfterDays = 7,
  closeAfterWarnDays = 7,
  maxActions = 20,
  now = new Date(),
  fetchImpl = fetch,
} = {}) {
  const base = apiBase.replace(/\/+$/u, '')
  const allowedOrigin = new URL(base).origin
  const reqOpts = { token, allowedOrigin, fetchImpl }

  const openPrs = await paginate(`${base}/repos/${repo}/pulls?state=open&per_page=100`, reqOpts)
  const openPrReferencedIssues = collectOpenPrReferencedIssues(openPrs, repo)

  const duplicateIssues = await paginate(`${base}/repos/${repo}/issues?state=open&labels=duplicate&per_page=100`, reqOpts)
  const needsInfoIssues = await paginate(`${base}/repos/${repo}/issues?state=open&labels=needs-info&per_page=100`, reqOpts)

  const actions = []
  const skipped = []
  const closedIssues = new Set()
  let remainingBudget = Math.max(0, Number(maxActions) || 0)

  const takeAction = async (entry, execFn) => {
    if (remainingBudget <= 0) {
      skipped.push({ issue: entry.issue, kind: entry.kind, reason: 'max-actions-reached' })
      return false
    }
    remainingBudget -= 1
    if (!dryRun) await execFn()
    actions.push({ ...entry, dryRun })
    return true
  }

  // 1. Run `duplicate` cleanup first so issues carrying both `duplicate` and `needs-info`
  //    are never double-acted upon in the same run.
  const canonicalCache = new Map()
  for (const issue of duplicateIssues) {
    if (issue.pull_request) continue
    const [timelineEvents, comments] = await Promise.all([
      paginate(`${base}/repos/${repo}/issues/${String(issue.number)}/timeline?per_page=100`, reqOpts),
      paginate(`${base}/repos/${repo}/issues/${String(issue.number)}/comments?per_page=100`, reqOpts),
    ])
    const canonicalNumbers = extractCanonicalIssueNumbers({ issue, timelineEvents, comments })
    for (const num of canonicalNumbers) {
      if (canonicalCache.has(num)) continue
      try {
        const { data } = await githubJson(`${base}/repos/${repo}/issues/${String(num)}`, reqOpts)
        if (!data || typeof data !== 'object') {
          throw new Error(`Invalid canonical issue response from GitHub API for #${num}`)
        }
        canonicalCache.set(num, data)
      } catch (err) {
        if (err?.status === 404 || err?.status === 410) canonicalCache.set(num, null)
        else throw err
      }
    }
    const verdict = evaluateDuplicateIssue({
      issue,
      canonicalNumbers,
      canonicalIssuesByNum: canonicalCache,
      openPrReferencedIssues,
      timelineEvents,
    })
    if (verdict.action === 'close') {
      const acted = await takeAction({ kind: 'duplicate', action: 'close', issue: issue.number, ...verdict }, async () => {
        await githubJson(`${base}/repos/${repo}/issues/${String(issue.number)}/comments`, {
          ...reqOpts,
          method: 'POST',
          body: { body: buildDuplicateCloseComment(verdict.canonicalNumbers) },
        })
        await githubJson(`${base}/repos/${repo}/issues/${String(issue.number)}`, {
          ...reqOpts,
          method: 'PATCH',
          body: { state: 'closed', state_reason: 'not_planned' },
        })
      })
      if (acted) closedIssues.add(issue.number)
    } else {
      skipped.push({ kind: 'duplicate', issue: issue.number, reason: verdict.reason })
    }
  }

  // 2. Run `needs-info` lifecycle checks, skipping any issue already closed above.
  for (const issue of needsInfoIssues) {
    if (issue.pull_request) continue
    if (closedIssues.has(issue.number)) {
      skipped.push({ kind: 'needs-info', issue: issue.number, reason: 'already-closed-as-duplicate' })
      continue
    }
    const [events, comments] = await Promise.all([
      paginate(`${base}/repos/${repo}/issues/${String(issue.number)}/events?per_page=100`, reqOpts),
      paginate(`${base}/repos/${repo}/issues/${String(issue.number)}/comments?per_page=100`, reqOpts),
    ])
    const verdict = evaluateNeedsInfoIssue({
      issue,
      events,
      comments,
      openPrReferencedIssues,
      now,
      warnAfterDays,
      closeAfterWarnDays,
    })
    if (verdict.action === 'warn') {
      await takeAction({ kind: 'needs-info', action: 'warn', issue: issue.number, ...verdict }, async () => {
        await githubJson(`${base}/repos/${repo}/issues/${String(issue.number)}/comments`, {
          ...reqOpts,
          method: 'POST',
          body: { body: buildNeedsInfoWarnComment(closeAfterWarnDays, warnAfterDays) },
        })
      })
    } else if (verdict.action === 'close') {
      await takeAction({ kind: 'needs-info', action: 'close', issue: issue.number, ...verdict }, async () => {
        await githubJson(`${base}/repos/${repo}/issues/${String(issue.number)}/comments`, {
          ...reqOpts,
          method: 'POST',
          body: { body: buildNeedsInfoCloseComment() },
        })
        await githubJson(`${base}/repos/${repo}/issues/${String(issue.number)}`, {
          ...reqOpts,
          method: 'PATCH',
          body: { state: 'closed', state_reason: 'not_planned' },
        })
      })
    } else {
      skipped.push({ kind: 'needs-info', issue: issue.number, reason: verdict.reason })
    }
  }

  return {
    dryRun,
    scanned: {
      needsInfo: needsInfoIssues.filter((i) => !i.pull_request).length,
      duplicates: duplicateIssues.filter((i) => !i.pull_request).length,
      openPrs: openPrs.length,
    },
    actions,
    skipped,
  }
}

function parseCliArgs(argv) {
  const opts = {
    repo: DEFAULT_REPO,
    dryRun: false,
    warnAfterDays: 7,
    closeAfterWarnDays: 7,
    maxActions: 20,
    json: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`)
      i += 1
      return argv[i]
    }
    if (arg === '--repo') opts.repo = next()
    else if (arg === '--dry-run') opts.dryRun = true
    else if (arg === '--warn-days') {
      const v = Number(next())
      if (!Number.isFinite(v) || v <= 0) throw new Error('Invalid --warn-days: expected a positive number')
      opts.warnAfterDays = v
    } else if (arg === '--close-days') {
      const v = Number(next())
      if (!Number.isFinite(v) || v <= 0) throw new Error('Invalid --close-days: expected a positive number')
      opts.closeAfterWarnDays = v
    } else if (arg === '--max-actions') {
      const raw = next().trim()
      if (!/^\d+$/u.test(raw)) throw new Error('Invalid --max-actions: expected a non-negative integer')
      opts.maxActions = Number(raw)
    } else if (arg === '--json') opts.json = true
    else throw new Error(`Unknown argument: ${arg}`)
  }
  return opts
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2))
  const result = await runIssueHousekeeping(opts)
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  } else {
    process.stdout.write(
      `dryRun=${result.dryRun} actions=${result.actions.length} skipped=${result.skipped.length} scanned(needs-info=${result.scanned.needsInfo},dup=${result.scanned.duplicates})\n`,
    )
  }
}

const isCli = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isCli) {
  main().catch((err) => {
    process.stderr.write(`${err?.stack || err?.message || String(err)}\n`)
    process.exit(1)
  })
}
