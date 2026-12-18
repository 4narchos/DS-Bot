#!/usr/bin/env node
// Conservative daily issue housekeeping for DS Bot:
//   1. `needs-info` lifecycle: warn after 7 days of inactivity, close as `not_planned` 7 days after warning.
//      Strictly skips P0, release-blocker, maintainer, needs-decision, upstream, do-not-close, pinned,
//      and any issue referenced by an open PR.
//   2. `duplicate` cleanup: closes open `duplicate`-labeled issues ONLY when an unambiguous canonical
//      issue is found and that canonical issue is already `closed` with `state_reason === 'completed'`,
//      and the duplicate issue itself has NO open PRs referencing it.
// Zero external dependencies (Node 24 ESM).
//
// Usage:
//   node scripts/issue-housekeeping.mjs [--repo Fei-Craft/DS-Bot] [--dry-run] [--warn-days 7] [--close-days 7] [--max-actions 20] [--json]

import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_API_BASE, DEFAULT_REPO } from './check-release-milestone.mjs'

export const STALE_MARKER = '<!-- dsbot-stale-needs-info:v1 -->'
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

const DUPLICATE_REF_RE = /(?:duplicate\s+of|duplicates?|dup\s+of|重复(?:单)?(?:[:：]\s*原单)?|原单(?:为|是)?)\s*#(\d+)\b/giu
const ISSUE_REF_RE = /#(\d{1,6})\b/gu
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

/**
 * Collect every `#N` referenced in open PR titles, branch names, or bodies so housekeeping
 * never auto-closes an issue that currently has active work in flight.
 */
export function collectOpenPrReferencedIssues(openPrs = []) {
  const referenced = new Set()
  for (const pr of openPrs) {
    if (!pr || typeof pr !== 'object') continue
    const text = `${pr.title || ''}\n${pr.head?.ref || ''}\n${pr.body || ''}`
    for (const match of text.matchAll(ISSUE_REF_RE)) {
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
  if (openPrReferencedIssues.has(issue.number)) {
    return { action: 'skip', reason: 'has-open-pr' }
  }

  const nowMs = now instanceof Date ? now.getTime() : Number(now)

  let labeledAtMs = null
  for (const ev of events || []) {
    if (ev?.event === 'labeled' && String(ev.label?.name || '').trim().toLowerCase() === 'needs-info') {
      const t = parseMs(ev.created_at)
      if (t !== null && (labeledAtMs === null || t > labeledAtMs)) labeledAtMs = t
    }
  }
  if (labeledAtMs === null) {
    labeledAtMs = parseMs(issue.created_at)
  }
  if (labeledAtMs === null) {
    return { action: 'skip', reason: 'missing-timestamp' }
  }

  let latestWarningMs = null
  let latestNonWarningCommentMs = null
  for (const c of comments || []) {
    const t = parseMs(c?.created_at)
    if (t === null) continue
    const body = String(c?.body || '')
    if (body.includes(STALE_MARKER)) {
      if (t >= labeledAtMs && (latestWarningMs === null || t > latestWarningMs)) {
        latestWarningMs = t
      }
    } else if (latestNonWarningCommentMs === null || t > latestNonWarningCommentMs) {
      latestNonWarningCommentMs = t
    }
  }

  // If a warning was already posted after `needs-info` was applied, and nobody commented since:
  if (latestWarningMs !== null && (latestNonWarningCommentMs === null || latestNonWarningCommentMs <= latestWarningMs)) {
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

  // Otherwise check inactivity since max(labeledAt, latestNonWarningCommentAt).
  const lastActivityMs = Math.max(labeledAtMs, latestNonWarningCommentMs ?? 0)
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

/**
 * Extract canonical issue numbers from timeline `marked_as_duplicate` events and explicit
 * duplicate references in issue body / comments. Fail-closed when ambiguous.
 */
export function extractCanonicalIssueNumbers({ issue, timelineEvents = [], comments = [] } = {}) {
  const selfNum = Number(issue?.number || 0)
  const fromTimeline = new Set()
  for (const ev of timelineEvents || []) {
    if (ev?.event === 'marked_as_duplicate') {
      const target = Number(ev.duplicate?.number || ev.canonical?.number || ev.source?.issue?.number || 0)
      if (Number.isSafeInteger(target) && target > 0 && target !== selfNum) {
        fromTimeline.add(target)
      }
    }
  }
  if (fromTimeline.size > 0) return [...fromTimeline].sort((a, b) => a - b)

  const fromText = new Set()
  const sources = [String(issue?.body || ''), ...(comments || []).map((c) => String(c?.body || ''))]
  for (const text of sources) {
    for (const match of text.matchAll(DUPLICATE_REF_RE)) {
      const n = Number(match[1])
      if (Number.isSafeInteger(n) && n > 0 && n !== selfNum) fromText.add(n)
    }
  }
  return [...fromText].sort((a, b) => a - b)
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

export function buildNeedsInfoWarnComment(closeAfterWarnDays = 7) {
  return [
    STALE_MARKER,
    `本 Issue 当前标记为 \`needs-info\` 且已超过 7 天未收到新回复。请补充复现步骤、DS Bot / DSH 版本号或诊断日志；如未来 **${closeAfterWarnDays} 天**内仍无更新，将自动关闭（后续随时可补充信息重新打开）。`,
    '',
    `This issue is labeled \`needs-info\` and has had no new activity for 7+ days. Please share reproduction steps, DS Bot / DSH versions, or diagnostic logs. It will be automatically closed after **${closeAfterWarnDays} more days** without a reply (and can be reopened anytime).`,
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

async function githubJson(url, { token = '', method = 'GET', body = null, accept = 'application/vnd.github+json', fetchImpl = fetch } = {}) {
  const headers = {
    Accept: accept,
    'User-Agent': 'ds-bot-issue-housekeeping',
    'X-GitHub-Api-Version': '2022-11-28',
  }
  if (token) headers.Authorization = `Bearer ${token}`
  if (body !== null) headers['Content-Type'] = 'application/json'

  const res = await fetchImpl(url, {
    method,
    headers,
    ...(body !== null ? { body: JSON.stringify(body) } : {}),
  })
  const text = await res.text()
  const data = text ? JSON.parse(text) : null
  if (!res.ok) {
    const err = new Error(`GitHub API ${res.status} (${url}): ${data?.message || text}`)
    err.status = res.status
    throw err
  }
  return { data, link: res.headers?.get?.('link') || '' }
}

async function paginate(url, opts) {
  const items = []
  let nextUrl = url
  while (nextUrl) {
    const { data, link } = await githubJson(nextUrl, opts)
    if (Array.isArray(data)) items.push(...data)
    const m = /<([^>]+)>;\s*rel="next"/u.exec(link)
    nextUrl = m ? m[1] : ''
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
  const reqOpts = { token, fetchImpl }

  const openPrs = await paginate(`${base}/repos/${repo}/pulls?state=open&per_page=100`, reqOpts)
  const openPrReferencedIssues = collectOpenPrReferencedIssues(openPrs)

  const needsInfoIssues = await paginate(`${base}/repos/${repo}/issues?state=open&labels=needs-info&per_page=100`, reqOpts)
  const duplicateIssues = await paginate(`${base}/repos/${repo}/issues?state=open&labels=duplicate&per_page=100`, reqOpts)

  const actions = []
  const skipped = []
  let remainingBudget = Math.max(0, Number(maxActions) || 0)

  const takeAction = async (entry, execFn) => {
    if (remainingBudget <= 0) {
      skipped.push({ issue: entry.issue, kind: entry.kind, reason: 'max-actions-reached' })
      return
    }
    remainingBudget -= 1
    if (!dryRun) await execFn()
    actions.push({ ...entry, dryRun })
  }

  for (const issue of needsInfoIssues) {
    if (issue.pull_request) continue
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
          body: { body: buildNeedsInfoWarnComment(closeAfterWarnDays) },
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

  const canonicalCache = new Map()
  for (const issue of duplicateIssues) {
    if (issue.pull_request) continue
    const [timelineEvents, comments] = await Promise.all([
      paginate(`${base}/repos/${repo}/issues/${String(issue.number)}/timeline?per_page=100`, {
        ...reqOpts,
        accept: 'application/vnd.github+json',
      }),
      paginate(`${base}/repos/${repo}/issues/${String(issue.number)}/comments?per_page=100`, reqOpts),
    ])
    const canonicalNumbers = extractCanonicalIssueNumbers({ issue, timelineEvents, comments })
    for (const num of canonicalNumbers) {
      if (canonicalCache.has(num)) continue
      try {
        const { data } = await githubJson(`${base}/repos/${repo}/issues/${String(num)}`, reqOpts)
        canonicalCache.set(num, data)
      } catch (err) {
        if (err?.status === 404) canonicalCache.set(num, null)
        else throw err
      }
    }
    const verdict = evaluateDuplicateIssue({
      issue,
      canonicalNumbers,
      canonicalIssuesByNum: canonicalCache,
      openPrReferencedIssues,
    })
    if (verdict.action === 'close') {
      await takeAction({ kind: 'duplicate', action: 'close', issue: issue.number, ...verdict }, async () => {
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
    } else {
      skipped.push({ kind: 'duplicate', issue: issue.number, reason: verdict.reason })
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
    else if (arg === '--warn-days') opts.warnAfterDays = Number(next())
    else if (arg === '--close-days') opts.closeAfterWarnDays = Number(next())
    else if (arg === '--max-actions') opts.maxActions = Number(next())
    else if (arg === '--json') opts.json = true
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
