#!/usr/bin/env node
// Collect every issue closed by commits and merged PR bodies in a release range (origin/main..HEAD),
// idempotently reconcile the <!-- auto-fixes --> block on release PRs to main, and provide a
// post-merge safety net on push to main for any missed closing keywords.
// Zero external dependencies (Node 24 ESM).
//
// Usage:
//   node scripts/release-auto-fixes.mjs --mode collect --base-ref origin/main --head-ref HEAD [--repo Fei-Craft/DS-Bot] [--extra-issues "1 2"] [--json]
//   node scripts/release-auto-fixes.mjs --mode reconcile-body --body-file in.md --out-file out.md --base-ref origin/main --head-ref HEAD [--repo ...] [--extra-issues "1 2"] [--json]
//   node scripts/release-auto-fixes.mjs --mode close-on-main --base-ref <before-sha> --head-ref <after-sha> [--repo ...] [--dry-run] [--json]

import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_API_BASE,
  DEFAULT_REPO,
  collectGitRangeState,
  extractClosingIssueNumbers,
} from './check-release-milestone.mjs'

export const AUTO_FIXES_START = '<!-- auto-fixes -->'
export const AUTO_FIXES_END = '<!-- /auto-fixes -->'

const AUTO_FIXES_BLOCK_RE = /<!-- auto-fixes -->[\s\S]*?<!-- \/auto-fixes -->/u
const MERGE_PR_SUBJECT_RE = /^Merge pull request #(\d+)\b/u
const SQUASH_PR_SUBJECT_RE = /\(#(\d+)\)\s*$/u
const REVERT_SUBJECT_RE = /^(?:Revert|Reapply)\s+"/u
const THIS_REVERTS_LINE_RE = /^\s*This reverts commit [^\r\n]*$/iu
const BLOCKQUOTE_LINE_RE = /^\s*>/u
const FENCED_CODE_RE = /```[\s\S]*?```/gu
const INLINE_CODE_RE = /`[^`\r\n]*`/gu
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/gu
const NEGATED_CLOSING_RE = /\b(?:does\s+not|doesn't|do\s+not|don't|did\s+not|didn't|will\s+not|won't|not|never|cannot|can't)\s+(?:auto[- ]?)?(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)(?:\s*:\s*|\s+)(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?#\d+\b/giu
const BOUNDARY_SENTINEL = '\x1f'

function isShaInSet(sha, shaSet) {
  if (!sha || !shaSet || shaSet.size === 0) return false
  const needle = String(sha).trim().toLowerCase()
  if (needle.length < 7) return false
  if (shaSet.has(needle)) return true
  for (const entry of shaSet) {
    if (entry.startsWith(needle) || needle.startsWith(entry)) return true
  }
  return false
}

function isCommitAncestor(commitSha, targetRef, cwd = process.cwd()) {
  if (!commitSha || !targetRef || !/^[0-9a-f]{7,40}$/iu.test(commitSha)) return false
  const exists = spawnSync('git', ['cat-file', '-e', `${commitSha}^{commit}`], { cwd, encoding: 'utf8' })
  if (exists.status !== 0) return false
  const res = spawnSync('git', ['merge-base', '--is-ancestor', commitSha, targetRef], { cwd, encoding: 'utf8' })
  return res.status === 0
}

/**
 * Strip fenced/inline code, HTML comments, Markdown blockquotes, revert boilerplate,
 * and negated phrases (`does not close #N`) before extracting closing keywords so
 * partial PR descriptions and doc examples never cause false auto-closes.
 */
export function sanitizeClosingText(text) {
  if (typeof text !== 'string' || text === '') return ''
  let cleaned = text
    .replace(FENCED_CODE_RE, BOUNDARY_SENTINEL)
    .replace(HTML_COMMENT_RE, BOUNDARY_SENTINEL)
    .replace(INLINE_CODE_RE, BOUNDARY_SENTINEL)
    .replace(NEGATED_CLOSING_RE, BOUNDARY_SENTINEL)

  cleaned = cleaned
    .split(/\r?\n/u)
    .map((line) => {
      if (THIS_REVERTS_LINE_RE.test(line) || BLOCKQUOTE_LINE_RE.test(line)) {
        return BOUNDARY_SENTINEL
      }
      const trimmed = line.replace(/^\s*(?:[-*]\s+)?/u, '')
      if (REVERT_SUBJECT_RE.test(trimmed)) {
        const lastQuote = trimmed.lastIndexOf('"')
        if (lastQuote === -1) return BOUNDARY_SENTINEL
        const remainder = trimmed.slice(lastQuote + 1)
        if (/^(?:\s*\(#\d+\))?[^\S\r\n]*$/u.test(remainder)) return BOUNDARY_SENTINEL
        return remainder
      }
      return line
    })
    .join('\n')

  return cleaned
}

export function extractEffectiveClosingIssueNumbers(text, repo = DEFAULT_REPO) {
  return extractClosingIssueNumbers(sanitizeClosingText(text), repo)
}

/**
 * Collect merged PR numbers referenced by active (non-reverted) merge/squash commits
 * in `baseRef..headRef`.
 */
export function collectMergedPrNumbersFromGit({
  baseRef = 'origin/main',
  headRef = 'HEAD',
  revertedShas = new Set(),
  cwd = process.cwd(),
} = {}) {
  const prNumbers = new Set()
  if (!baseRef || !headRef) return prNumbers
  const res = spawnSync(
    'git',
    ['log', '--reverse', '--topo-order', '--format=%H%x1f%s%x1f%B%x1e', `${baseRef}..${headRef}`],
    { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
  )
  if (res.status !== 0 || !res.stdout) return prNumbers

  for (const record of res.stdout.split('\x1e')) {
    if (!record) continue
    const firstSep = record.indexOf('\x1f')
    if (firstSep <= 0) continue
    const secondSep = record.indexOf('\x1f', firstSep + 1)
    if (secondSep <= firstSep) continue
    const sha = record.slice(0, firstSep).trim().toLowerCase()
    const subject = record.slice(firstSep + 1, secondSep).trim()
    const body = record.slice(secondSep + 1)

    if (!/^[0-9a-f]{7,40}$/u.test(sha)) continue
    if (isShaInSet(sha, revertedShas)) continue

    // Ignore pure revert commits so reverting a PR never re-imports its closing keywords.
    if (REVERT_SUBJECT_RE.test(subject) || /^\s*This reverts commit [0-9a-f]{7,40}\b/imu.test(body)) {
      continue
    }

    const mergeMatch = MERGE_PR_SUBJECT_RE.exec(subject)
    if (mergeMatch) {
      const n = Number(mergeMatch[1])
      if (Number.isSafeInteger(n) && n > 0) prNumbers.add(n)
      continue
    }
    const squashMatch = SQUASH_PR_SUBJECT_RE.exec(subject)
    if (squashMatch) {
      const n = Number(squashMatch[1])
      if (Number.isSafeInteger(n) && n > 0) prNumbers.add(n)
    }
  }
  return prNumbers
}

async function githubJson(url, { token = '', method = 'GET', body = null, fetchImpl = fetch } = {}) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'ds-bot-release-auto-fixes',
    'X-GitHub-Api-Version': '2022-11-28',
  }
  if (token) headers.Authorization = `Bearer ${token}`
  if (body !== null) headers['Content-Type'] = 'application/json'

  let lastErr = null
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const res = await fetchImpl(url, {
        method,
        headers,
        ...(body !== null ? { body: JSON.stringify(body) } : {}),
      })
      if (res.status >= 500 && attempt === 0) {
        lastErr = new Error(`GitHub API ${res.status} for ${url}`)
        continue
      }
      const text = await res.text()
      const data = text ? JSON.parse(text) : null
      if (!res.ok) {
        const msg = data?.message || text || `HTTP ${res.status}`
        const err = new Error(`GitHub API ${res.status} (${url}): ${msg}`)
        err.status = res.status
        throw err
      }
      return data
    } catch (err) {
      lastErr = err
      if (attempt === 0 && (!err.status || err.status >= 500)) continue
      throw err
    }
  }
  throw lastErr
}

async function runPool(items, concurrency, fn) {
  const results = new Array(items.length)
  let nextIdx = 0
  const workerCount = Math.max(1, Math.min(concurrency, items.length))
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const idx = nextIdx
        nextIdx += 1
        if (idx >= items.length) return
        results[idx] = await fn(items[idx], idx)
      }
    }),
  )
  return results
}

/**
 * Collect all effective closing issue numbers for `baseRef..headRef` from:
 *   1. Non-reverted commit messages (`collectGitRangeState` + negated-phrase filtering)
 *   2. Merged PR titles & bodies referenced by active merge/squash commits in the range
 *   3. Optional `extraIssues` (e.g. from `check-release-milestone.mjs` resolvedPendingMain)
 */
export async function collectClosingIssuesForRelease({
  baseRef = 'origin/main',
  headRef = 'HEAD',
  repo = DEFAULT_REPO,
  token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '',
  apiBase = DEFAULT_API_BASE,
  cwd = process.cwd(),
  extraIssues = [],
  fetchImpl = fetch,
  allowApiFailure = false,
  concurrency = 6,
} = {}) {
  const { closingIssues: rawCommitIssues, revertedShas } = collectGitRangeState({
    baseRef,
    headRef,
    repo,
    cwd,
  })
  const mergedPrNums = [...collectMergedPrNumbersFromGit({ baseRef, headRef, revertedShas, cwd })].sort((a, b) => a - b)

  // Re-check commit messages with negated-phrase filtering so `does not close #N` in commits is also excluded.
  const commitIssues = new Set()
  if (rawCommitIssues.size > 0) {
    const res = spawnSync(
      'git',
      ['log', '--reverse', '--topo-order', '--format=%H%x1f%B%x1e', `${baseRef}..${headRef}`],
      { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
    )
    if (res.status === 0 && res.stdout) {
      for (const record of res.stdout.split('\x1e')) {
        if (!record) continue
        const sep = record.indexOf('\x1f')
        if (sep <= 0) continue
        const sha = record.slice(0, sep).trim().toLowerCase()
        const body = record.slice(sep + 1)
        if (isShaInSet(sha, revertedShas)) continue
        for (const n of extractEffectiveClosingIssueNumbers(body, repo)) {
          if (rawCommitIssues.has(n)) commitIssues.add(n)
        }
      }
    } else {
      for (const n of rawCommitIssues) commitIssues.add(n)
    }
  }

  const base = apiBase.replace(/\/+$/u, '')
  const prIssues = new Set()
  const issueSources = new Map()
  const scannedPrs = []
  const skippedPrs = []
  const errors = []

  const addSource = (issueNum, label) => {
    if (!issueSources.has(issueNum)) issueSources.set(issueNum, new Set())
    issueSources.get(issueNum).add(label)
  }
  for (const n of commitIssues) addSource(n, 'commit')

  if (mergedPrNums.length > 0 && (token || fetchImpl !== fetch)) {
    await runPool(mergedPrNums, concurrency, async (prNum) => {
      try {
        const pr = await githubJson(`${base}/repos/${repo}/pulls/${String(prNum)}`, {
          token,
          fetchImpl,
        })
        if (!pr?.merged || !pr.merged_at) {
          skippedPrs.push({ pr: prNum, reason: 'not-merged' })
          return
        }
        const baseRepo = String(pr.base?.repo?.full_name || '').toLowerCase()
        if (baseRepo && baseRepo !== repo.toLowerCase()) {
          skippedPrs.push({ pr: prNum, reason: 'repo-mismatch' })
          return
        }
        const mergeSha = String(pr.merge_commit_sha || '').toLowerCase()
        if (mergeSha && isShaInSet(mergeSha, revertedShas)) {
          skippedPrs.push({ pr: prNum, reason: 'reverted' })
          return
        }
        if (mergeSha && isCommitAncestor(mergeSha, baseRef, cwd)) {
          skippedPrs.push({ pr: prNum, reason: 'already-in-base' })
          return
        }
        scannedPrs.push(prNum)
        const extracted = extractEffectiveClosingIssueNumbers(`${pr.title || ''}\n${pr.body || ''}`, repo)
        for (const num of extracted) {
          if (num === prNum) continue
          prIssues.add(num)
          addSource(num, `PR #${prNum}`)
        }
      } catch (err) {
        if (err?.status === 404) {
          skippedPrs.push({ pr: prNum, reason: 'not-found' })
          return
        }
        errors.push({ pr: prNum, message: err?.message || String(err) })
        if (!allowApiFailure) throw err
      }
    })
  }

  const confirmedMergedPrSet = new Set(scannedPrs)
  const combined = new Set()
  for (const n of commitIssues) {
    if (!confirmedMergedPrSet.has(n)) combined.add(n)
  }
  for (const n of prIssues) {
    if (!confirmedMergedPrSet.has(n)) combined.add(n)
  }
  for (const raw of extraIssues || []) {
    const n = Number(raw)
    if (Number.isSafeInteger(n) && n > 0 && !confirmedMergedPrSet.has(n)) {
      combined.add(n)
      addSource(n, 'extra')
    }
  }

  const issues = [...combined].sort((a, b) => a - b)
  const sourcesByIssue = {}
  for (const n of issues) {
    sourcesByIssue[String(n)] = [...(issueSources.get(n) || [])].sort()
  }

  return {
    issues,
    bySource: {
      commits: [...commitIssues].sort((a, b) => a - b),
      mergedPrs: [...prIssues].sort((a, b) => a - b),
    },
    sourcesByIssue,
    scannedPrs: scannedPrs.sort((a, b) => a - b),
    skippedPrs,
    revertedCount: revertedShas.size,
    errors,
  }
}

/**
 * Idempotently insert, update, or remove the `<!-- auto-fixes -->` block in a PR body
 * without disturbing human/agent-authored text. Issues already closed outside the block
 * are deduplicated so the body stays clean.
 */
export function reconcileAutoFixesBlock(body = '', issueNumbers = [], repo = DEFAULT_REPO) {
  const prev = typeof body === 'string' ? body : ''
  const withoutBlock = prev.replace(AUTO_FIXES_BLOCK_RE, '')
  const explicitOutside = extractEffectiveClosingIssueNumbers(withoutBlock, repo)

  const uniqueNums = [...new Set(
    (issueNumbers || [])
      .map(Number)
      .filter((n) => Number.isSafeInteger(n) && n > 0 && !explicitOutside.has(n)),
  )].sort((a, b) => a - b)

  if (uniqueNums.length === 0) {
    if (!AUTO_FIXES_BLOCK_RE.test(prev)) return prev
    const stripped = withoutBlock.replace(/\n{3,}/gu, '\n\n').trimEnd()
    return stripped ? `${stripped}\n` : ''
  }

  const block = [
    AUTO_FIXES_START,
    ...uniqueNums.map((n) => `Fixes #${n}`),
    AUTO_FIXES_END,
  ].join('\n')

  if (AUTO_FIXES_BLOCK_RE.test(prev)) {
    return prev.replace(AUTO_FIXES_BLOCK_RE, block)
  }
  const trimmed = prev.trimEnd()
  return trimmed ? `${trimmed}\n\n${block}\n` : `${block}\n`
}

/**
 * Post-merge safety net for `push` to `main`: closes any still-open non-PR issue
 * referenced by Fixes/Closes/Resolves in `baseRef..headRef` commits or merged PR bodies.
 */
export async function closeMissedIssuesOnMain({
  baseRef,
  headRef = 'HEAD',
  repo = DEFAULT_REPO,
  token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '',
  apiBase = DEFAULT_API_BASE,
  cwd = process.cwd(),
  dryRun = false,
  fetchImpl = fetch,
} = {}) {
  if (!baseRef || /^0+$/u.test(String(baseRef).trim())) {
    return {
      issues: [],
      bySource: { commits: [], mergedPrs: [] },
      sourcesByIssue: {},
      scannedPrs: [],
      skippedPrs: [],
      revertedCount: 0,
      errors: [],
      closed: [],
      alreadyClosed: [],
      skipped: [{ reason: 'invalid-base-ref' }],
    }
  }
  const collected = await collectClosingIssuesForRelease({
    baseRef,
    headRef,
    repo,
    token,
    apiBase,
    cwd,
    fetchImpl,
  })
  const base = apiBase.replace(/\/+$/u, '')
  const shortHead = spawnSync('git', ['rev-parse', '--short', headRef], { cwd, encoding: 'utf8' }).stdout?.trim() || headRef
  const closed = []
  const alreadyClosed = []
  const skipped = []

  for (const issueNum of collected.issues) {
    let issue
    try {
      issue = await githubJson(`${base}/repos/${repo}/issues/${String(issueNum)}`, { token, fetchImpl })
    } catch (err) {
      if (err?.status === 404) {
        skipped.push({ issue: issueNum, reason: 'not-found' })
        continue
      }
      throw err
    }
    if (issue?.pull_request) {
      skipped.push({ issue: issueNum, reason: 'is-pull-request' })
      continue
    }
    if (issue?.state !== 'open') {
      alreadyClosed.push(issueNum)
      continue
    }
    const sources = collected.sourcesByIssue[String(issueNum)] || []
    const srcText = sources.filter((s) => s.startsWith('PR #')).join(', ') || `\`${shortHead}\``
    const comment = `已随 \`main\`（${srcText} / \`${shortHead}\`）合入修复，自动关闭。如在最新版本仍复现欢迎补充信息重新打开。`
    if (!dryRun) {
      await githubJson(`${base}/repos/${repo}/issues/${String(issueNum)}/comments`, {
        token,
        method: 'POST',
        body: { body: comment },
        fetchImpl,
      })
      await githubJson(`${base}/repos/${repo}/issues/${String(issueNum)}`, {
        token,
        method: 'PATCH',
        body: { state: 'closed', state_reason: 'completed' },
        fetchImpl,
      })
    }
    closed.push({ issue: issueNum, sources, dryRun })
  }

  return {
    ...collected,
    closed,
    alreadyClosed,
    skipped,
  }
}

function parseCliArgs(argv) {
  const opts = {
    mode: 'collect',
    baseRef: 'origin/main',
    headRef: 'HEAD',
    repo: DEFAULT_REPO,
    bodyFile: '',
    outFile: '',
    extraIssues: [],
    dryRun: false,
    allowApiFailure: false,
    json: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`)
      i += 1
      return argv[i]
    }
    if (arg === '--mode') opts.mode = next()
    else if (arg === '--base-ref') opts.baseRef = next()
    else if (arg === '--head-ref') opts.headRef = next()
    else if (arg === '--repo') opts.repo = next()
    else if (arg === '--body-file') opts.bodyFile = next()
    else if (arg === '--out-file') opts.outFile = next()
    else if (arg === '--extra-issues') {
      opts.extraIssues.push(...next().split(/[\s,]+/u).filter(Boolean))
    } else if (arg === '--dry-run') opts.dryRun = true
    else if (arg === '--allow-api-failure') opts.allowApiFailure = true
    else if (arg === '--json') opts.json = true
    else throw new Error(`Unknown argument: ${arg}`)
  }
  return opts
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2))
  if (opts.mode === 'collect') {
    const result = await collectClosingIssuesForRelease({
      baseRef: opts.baseRef,
      headRef: opts.headRef,
      repo: opts.repo,
      extraIssues: opts.extraIssues,
      allowApiFailure: opts.allowApiFailure,
    })
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    } else {
      process.stdout.write(`${result.issues.join(' ')}\n`)
    }
    return
  }

  if (opts.mode === 'reconcile-body') {
    if (!opts.bodyFile || !opts.outFile) {
      throw new Error('--mode reconcile-body requires --body-file and --out-file')
    }
    const prev = readFileSync(opts.bodyFile, 'utf8')
    const result = await collectClosingIssuesForRelease({
      baseRef: opts.baseRef,
      headRef: opts.headRef,
      repo: opts.repo,
      extraIssues: opts.extraIssues,
      allowApiFailure: opts.allowApiFailure,
    })
    const next = reconcileAutoFixesBlock(prev, result.issues, opts.repo)
    writeFileSync(opts.outFile, next, 'utf8')
    const summary = { changed: next !== prev, issues: result.issues, scannedPrs: result.scannedPrs.length }
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
    } else {
      process.stdout.write(`changed=${summary.changed} issues=${summary.issues.length} scannedPrs=${summary.scannedPrs}\n`)
    }
    return
  }

  if (opts.mode === 'close-on-main') {
    const result = await closeMissedIssuesOnMain({
      baseRef: opts.baseRef,
      headRef: opts.headRef,
      repo: opts.repo,
      dryRun: opts.dryRun,
    })
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    } else {
      process.stdout.write(`closed=${result.closed.length} alreadyClosed=${result.alreadyClosed.length} skipped=${result.skipped.length}\n`)
    }
    return
  }

  throw new Error(`Unsupported --mode: ${opts.mode}`)
}

const isCli = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isCli) {
  main().catch((err) => {
    process.stderr.write(`${err?.stack || err?.message || String(err)}\n`)
    process.exit(1)
  })
}
