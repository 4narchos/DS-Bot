#!/usr/bin/env node
// Collect every issue closed by commits and merged PR bodies in a release range (origin/main..HEAD),
// idempotently reconcile the <!-- auto-fixes --> block on release PRs to main, and provide a
// post-merge safety net on push to main for any missed closing keywords.
// Zero external dependencies (Node 24 ESM).
//
// Usage:
//   node scripts/release-auto-fixes.mjs --mode collect --base-ref origin/main --head-ref HEAD [--repo Fei-Craft/DS-Bot] [--extra-issues "1 2"] [--json]
//   node scripts/release-auto-fixes.mjs --mode reconcile-body --body-file in.md --out-file out.md --base-ref origin/main --head-ref HEAD [--repo ...] [--extra-issues "1 2"] [--issues "1 2"] [--json]
//   node scripts/release-auto-fixes.mjs --mode close-on-main --base-ref <before-sha> --head-ref <after-sha> [--repo ...] [--dry-run] [--json]

import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_API_BASE,
  DEFAULT_REPO,
  extractClosingIssueNumbers,
} from './check-release-milestone.mjs'

export const AUTO_FIXES_START = '<!-- auto-fixes -->'
export const AUTO_FIXES_END = '<!-- /auto-fixes -->'

const AUTO_FIXES_BLOCK_RE = /^[ \t]*<!-- auto-fixes -->[ \t]*\r?\n[\s\S]*?^[ \t]*<!-- \/auto-fixes -->[ \t]*$/gmu
const MERGE_PR_SUBJECT_RE = /^Merge pull request #(\d+)\b/u
const SQUASH_PR_SUBJECT_RE = /\(#(\d+)\)\s*$/u
const PURE_REVERT_PREFIX_RE = /^Revert\s+"/u
const REVERT_OR_REAPPLY_PREFIX_RE = /^(?:Revert|Reapply)\s+"/u
const REVERT_COMMIT_LINE_RE = /^\s*(?:This\s+)?reverts?\s+commit\s+([0-9a-f]{7,40})\b/gimu
const REVERT_MERGE_PR_RE = /^Revert\s+"Merge pull request #(\d+)\b/u
const REVERT_PR_LINE_RE = /^\s*Reverts?\s+(?:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+))?#(\d+)\b/gimu
const SAFE_GIT_REF_RE = /^(?!-)[A-Za-z0-9._/~^@{}:\-]+$/u
const HEX_SHA_RE = /^[0-9a-f]{7,40}$/iu
const THIS_REVERTS_LINE_RE = /^\s*(?:This\s+)?reverts?\s+commit\s+[^\r\n]*$/iu
const BLOCKQUOTE_LINE_RE = /^\s*>/u
const FENCED_CODE_RE = /(?:```[\s\S]*?```|~~~[\s\S]*?~~~)/gu
const INLINE_CODE_RE = /`[^`\r\n]*`/gu
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/gu
const CLOSING_ISSUE_REF = '(?:[A-Za-z0-9_.-]+\\/[A-Za-z0-9_.-]+)?#\\d+\\b'
const CLOSING_ADV = '(?:(?:fully|yet|completely|actually|auto|automatically|still)[ \\t]+)?(?:auto[- ])?'
const ANY_CLOSING_VERB = '(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)'
const BARE_CLOSING_VERB = '(?:close|fix|resolve)'
const REF_SEP = '(?:[ \\t]*:[ \\t]*|[ \\t]+)'
const NEGATED_CLOSING_START =
  `(?:(?:\\b(?:does[ \\t]+not|doesn['’]t|do[ \\t]+not|don['’]t|did[ \\t]+not|didn['’]t|will[ \\t]+not|won['’]t|would[ \\t]+not|wouldn['’]t|should[ \\t]+not|shouldn['’]t|cannot|can['’]t|not|never|neither)[ \\t]+${CLOSING_ADV})|(?:暂不|不会|并未|并不|不是|并非|未|不)[ \\t]*)${ANY_CLOSING_VERB}${REF_SEP}${CLOSING_ISSUE_REF}`
const NEGATED_CLOSING_CONT =
  `(?:(?:(?:,[ \\t]*|[ \\t]+)(?:or|nor)(?:[ \\t]+(?:does|do|did|will)(?:[ \\t]+it)?)?[ \\t]+|[ \\t]*\\/[ \\t]*|[ \\t]*(?:或|或者)[ \\t]*|、[ \\t]*)(?:${CLOSING_ADV}${ANY_CLOSING_VERB}${REF_SEP})?${CLOSING_ISSUE_REF}` +
  `|` +
  `(?:,[ \\t]*(?:and[ \\t]+)?|[ \\t]+and[ \\t]+|，[ \\t]*(?:和|及|以及)?[ \\t]*|[ \\t]*(?:和|及|以及)[ \\t]*)(?:${CLOSING_ADV}${BARE_CLOSING_VERB}${REF_SEP})?${CLOSING_ISSUE_REF})`
const NEGATED_CLOSING_RE = new RegExp(`${NEGATED_CLOSING_START}(?:${NEGATED_CLOSING_CONT})*`, 'giu')
const BOUNDARY_SENTINEL = '\x1f'
const GRAPHQL_PR_BATCH_SIZE = 15
const MAX_HISTORY_PAGES = 10

function parseMs(iso) {
  const ms = Date.parse(String(iso ?? ''))
  return Number.isFinite(ms) ? ms : null
}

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

function assertSafeGitRef(ref, label = 'ref') {
  const s = String(ref || '').trim()
  if (!s || !SAFE_GIT_REF_RE.test(s) || s.includes('..')) {
    throw new Error(`Invalid git ${label}: ${String(ref)}`)
  }
  return s
}

function isCommitAncestor(commitSha, targetRef, cwd = process.cwd()) {
  if (!commitSha || !targetRef) return false
  const left = String(commitSha).trim()
  const right = String(targetRef).trim()
  if (!SAFE_GIT_REF_RE.test(left) || !SAFE_GIT_REF_RE.test(right) || left.includes('..') || right.includes('..')) {
    return false
  }
  const exists = spawnSync('git', ['cat-file', '-e', `${left}^{commit}`], { cwd, encoding: 'utf8' })
  if (exists.status !== 0) return false
  const res = spawnSync('git', ['merge-base', '--is-ancestor', left, right], { cwd, encoding: 'utf8' })
  return res.status === 0
}

function stripRevertPrefixSpan(line) {
  let cursor = line.replace(/^\s*(?:[-*]\s+)?/u, '')
  let openQuotes = 0
  while (true) {
    const m = REVERT_OR_REAPPLY_PREFIX_RE.exec(cursor)
    if (!m) break
    cursor = cursor.slice(m[0].length)
    openQuotes += 1
  }
  if (openQuotes === 0) return line
  // Consume through the rightmost closing quote AFTER the opening `Revert "` prefix(es).
  // Fail-closed when truncated (no closing quote in `cursor`).
  const lastQuote = cursor.lastIndexOf('"')
  if (lastQuote === -1) return BOUNDARY_SENTINEL
  const remainder = cursor.slice(lastQuote + 1)
  if (/^(?:\s*\(#\d+\))?[^\S\r\n]*$/u.test(remainder)) return BOUNDARY_SENTINEL
  return remainder
}

/**
 * Strip fenced/inline code, HTML comments, Markdown blockquotes, revert boilerplate,
 * and negated phrases (`does not close #N`, `暂不 close #N`) before extracting closing
 * keywords so partial PR descriptions and doc examples never cause false auto-closes.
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
      return stripRevertPrefixSpan(line)
    })
    .join('\n')

  return cleaned
}

export function extractEffectiveClosingIssueNumbers(text, repo = DEFAULT_REPO) {
  return extractClosingIssueNumbers(sanitizeClosingText(text), repo)
}

/**
 * Walk `baseRef..headRef` in topological order to compute:
 *   - `revertedShas`: commits reverted later in the range (respecting re-revert toggles),
 *     recognizing both `This reverts commit <sha>` and `Reverts commit <sha>`, AND expanding
 *     every reverted merge commit `M`'s side-branch commits (`M^1..M`) so reverted PR commits
 *     cannot leak closing keywords.
 *   - `revertedPrNumbers`: PR numbers whose merge commit was reverted (including `Revert "Merge pull request #N"`).
 *   - `commits`: parsed commit records in `baseRef..headRef`.
 */
export function analyzeGitReleaseRange({
  baseRef = 'origin/main',
  headRef = 'HEAD',
  repo = DEFAULT_REPO,
  cwd = process.cwd(),
} = {}) {
  const empty = { commits: [], revertedShas: new Set(), revertedPrNumbers: new Set() }
  if (!baseRef || !headRef) return empty
  const safeBase = assertSafeGitRef(baseRef, 'baseRef')
  const safeHead = assertSafeGitRef(headRef, 'headRef')
  const res = spawnSync(
    'git',
    ['log', '--reverse', '--topo-order', '--format=%H%x1f%P%x1f%s%x1f%B%x1e', `${safeBase}..${safeHead}`, '--'],
    { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
  )
  if (res.status !== 0 || !res.stdout) return empty

  const commits = []
  const bySha = new Map()
  const byPrNumber = new Map()
  const externalReverts = new Map()
  const targetRepoLower = String(repo || '').toLowerCase()

  const findCommit = (refSha) => {
    const exact = bySha.get(refSha)
    if (exact) return exact
    let matched = null
    for (const c of commits) {
      if (c.sha.startsWith(refSha)) {
        if (matched !== null) return null
        matched = c
      }
    }
    return matched
  }

  const normalizeTargetSha = (refSha) => {
    const lower = String(refSha || '').trim().toLowerCase()
    if (!HEX_SHA_RE.test(lower)) return ''
    return findCommit(lower)?.sha || lower
  }

  const toggleTarget = (refSha, visited = new Set()) => {
    const norm = normalizeTargetSha(refSha)
    if (!norm || visited.has(norm)) return
    visited.add(norm)
    const target = findCommit(norm)
    if (target) {
      target.active = !target.active
      for (const nested of target.revertedTargets) {
        toggleTarget(nested, visited)
      }
      for (const sideTarget of target.sideRevertTargets) {
        toggleTarget(sideTarget, visited)
      }
      return
    }
    externalReverts.set(norm, (externalReverts.get(norm) || 0) + 1)
  }

  for (const record of res.stdout.split('\x1e')) {
    if (!record) continue
    const parts = record.split('\x1f')
    if (parts.length < 4) continue
    const sha = parts[0].trim().toLowerCase()
    const parents = parts[1].trim() ? parts[1].trim().toLowerCase().split(/\s+/u) : []
    const subject = parts[2].trim()
    const body = parts.slice(3).join('\x1f')
    if (!HEX_SHA_RE.test(sha)) continue

    // For a 2-parent merge commit, inspect side-branch commits already processed in this range
    // so (1) a merge commit repeating a side-branch revert trailer never double-toggles the target,
    // and (2) re-reverting this merge revert PR later cascades to the side-branch revert targets.
    const sideRevertTargetSet = new Set()
    if (parents.length >= 2 && HEX_SHA_RE.test(parents[0])) {
      const side = spawnSync('git', ['rev-list', `${parents[0]}..${sha}`, '--'], {
        cwd,
        encoding: 'utf8',
        maxBuffer: 8 * 1024 * 1024,
      })
      if (side.status === 0 && side.stdout) {
        for (const line of side.stdout.split(/\r?\n/u)) {
          const s = line.trim().toLowerCase()
          if (s === sha) continue
          const sideCommit = bySha.get(s)
          if (!sideCommit) continue
          for (const t of sideCommit.revertedTargets) sideRevertTargetSet.add(t)
          for (const t of sideCommit.sideRevertTargets) sideRevertTargetSet.add(t)
        }
      }
    }

    const revertedTargetSet = new Set()
    const addTarget = (refSha) => {
      const norm = normalizeTargetSha(refSha)
      if (norm && !sideRevertTargetSet.has(norm)) revertedTargetSet.add(norm)
    }

    const mergeMatch = MERGE_PR_SUBJECT_RE.exec(subject)
    const rawSquashMatch = !mergeMatch ? SQUASH_PR_SUBJECT_RE.exec(subject) : null
    const isRevertOrReapplySubject = REVERT_OR_REAPPLY_PREFIX_RE.test(subject)

    // Parse commit-level revert trailers on non-squash commits AND on Revert/Reapply squash PRs
    // (ordinary squash feature PRs skip body trailers so branch-internal WIP reverts are ignored).
    if (!rawSquashMatch || isRevertOrReapplySubject) {
      for (const m of body.matchAll(REVERT_COMMIT_LINE_RE)) {
        addTarget(m[1])
      }
      const revPrMatch = REVERT_MERGE_PR_RE.exec(subject)
      if (revPrMatch) {
        const targetCommit = byPrNumber.get(Number(revPrMatch[1]))
        if (targetCommit) addTarget(targetCommit.sha)
      }
      for (const m of body.matchAll(REVERT_PR_LINE_RE)) {
        const explicitRepo = m[1] ? m[1].toLowerCase() : ''
        if (explicitRepo && targetRepoLower && explicitRepo !== targetRepoLower) continue
        const targetCommit = byPrNumber.get(Number(m[2]))
        if (targetCommit) addTarget(targetCommit.sha)
      }
    }
    const revertedTargets = [...revertedTargetSet]
    const sideRevertTargets = [...sideRevertTargetSet]

    const bodyLines = body.split(/\r?\n/u).slice(1).map((l) => l.trim()).filter(Boolean)
    const isRevertCommit = PURE_REVERT_PREFIX_RE.test(subject)
      || (Boolean(mergeMatch) && bodyLines.length > 0 && PURE_REVERT_PREFIX_RE.test(bodyLines[0]))
      || (!mergeMatch && !rawSquashMatch && !isRevertOrReapplySubject && revertedTargets.length > 0)

    const mergePrNumber = mergeMatch ? Number(mergeMatch[1]) : null
    const prNumber = mergePrNumber || (rawSquashMatch ? Number(rawSquashMatch[1]) : null)

    const entry = {
      sha,
      parents,
      subject,
      body,
      revertedTargets,
      sideRevertTargets,
      isRevertCommit,
      mergePrNumber,
      prNumber,
      active: true,
    }
    commits.push(entry)
    bySha.set(sha, entry)
    // Index all PR merge/squash commits (including merge revert PRs) so re-reverts by PR number resolve cleanly.
    if (prNumber) byPrNumber.set(prNumber, entry)

    const commitVisited = new Set()
    for (const targetSha of revertedTargets) {
      toggleTarget(targetSha, commitVisited)
    }
  }

  const revertedShas = new Set()
  const revertedPrNumbers = new Set()
  for (const c of commits) {
    if (!c.active) {
      revertedShas.add(c.sha)
      if (c.prNumber) revertedPrNumbers.add(c.prNumber)
      // When a merge commit is reverted, exclude all side-branch commits introduced by it.
      if (c.parents.length >= 2 && HEX_SHA_RE.test(c.parents[0])) {
        const side = spawnSync('git', ['rev-list', `${c.parents[0]}..${c.sha}`, '--'], {
          cwd,
          encoding: 'utf8',
          maxBuffer: 8 * 1024 * 1024,
        })
        if (side.status === 0 && side.stdout) {
          for (const line of side.stdout.split(/\r?\n/u)) {
            const s = line.trim().toLowerCase()
            if (HEX_SHA_RE.test(s)) revertedShas.add(s)
          }
        }
      }
    }
  }
  for (const [sha, count] of externalReverts.entries()) {
    if (count % 2 === 1) revertedShas.add(sha)
  }

  return { commits, revertedShas, revertedPrNumbers }
}

/**
 * Collect merged PR numbers referenced by active (non-reverted, non-revert) merge/squash
 * commits in `baseRef..headRef`.
 */
export function collectMergedPrNumbersFromGit({
  baseRef = 'origin/main',
  headRef = 'HEAD',
  revertedShas = null,
  revertedPrNumbers = null,
  commits = null,
  cwd = process.cwd(),
} = {}) {
  const prNumbers = new Set()
  if (!baseRef || !headRef) return prNumbers
  const range = commits && revertedShas
    ? { commits, revertedShas, revertedPrNumbers: revertedPrNumbers || new Set() }
    : analyzeGitReleaseRange({ baseRef, headRef, cwd })

  for (const c of range.commits) {
    if (isShaInSet(c.sha, range.revertedShas)) continue
    if (c.isRevertCommit) continue

    if (c.mergePrNumber && !range.revertedPrNumbers.has(c.mergePrNumber)) {
      prNumbers.add(c.mergePrNumber)
      continue
    }
    const squashMatch = SQUASH_PR_SUBJECT_RE.exec(c.subject)
    if (squashMatch) {
      const n = Number(squashMatch[1])
      if (Number.isSafeInteger(n) && n > 0 && !range.revertedPrNumbers.has(n)) prNumbers.add(n)
    }
  }
  return prNumbers
}

async function githubJson(url, {
  token = '',
  method = 'GET',
  body = null,
  idempotent = method === 'GET' || method === 'PATCH',
  fetchImpl = fetch,
} = {}) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'ds-bot-release-auto-fixes',
    'X-GitHub-Api-Version': '2022-11-28',
  }
  if (token) headers.Authorization = `Bearer ${token}`
  if (body !== null) headers['Content-Type'] = 'application/json'

  // Only retry idempotent requests (GET / PATCH / read-only GraphQL) so POST comments
  // can never duplicate on 5xx/EOF.
  const maxAttempts = idempotent ? 2 : 1
  let lastErr = null
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      const res = await fetchImpl(url, {
        method,
        headers,
        ...(body !== null ? { body: JSON.stringify(body) } : {}),
      })
      if (res.status >= 500 && attempt + 1 < maxAttempts) {
        lastErr = new Error(`GitHub API ${res.status} for ${url}`)
        lastErr.status = res.status
        continue
      }
      const text = await res.text()
      let data = null
      if (text) {
        try {
          data = JSON.parse(text)
        } catch (err) {
          if (res.ok) throw new Error(`Invalid JSON from GitHub API (${url})`, { cause: err })
          data = null
        }
      }
      if (!res.ok) {
        const msg = data?.message || text.slice(0, 200) || `HTTP ${res.status}`
        const err = new Error(`GitHub API ${res.status} (${url}): ${msg}`)
        err.status = res.status
        throw err
      }
      return data
    } catch (err) {
      lastErr = err
      if (attempt + 1 < maxAttempts && (!err.status || err.status >= 500)) continue
      throw err
    }
  }
  throw lastErr
}

async function githubGraphql(apiBase, { query, variables = {}, token = '', fetchImpl = fetch } = {}) {
  const base = apiBase.replace(/\/+$/u, '')
  const data = await githubJson(`${base}/graphql`, {
    token,
    method: 'POST',
    body: { query, variables },
    idempotent: true,
    fetchImpl,
  })
  if (!data || typeof data !== 'object') {
    throw new Error(`Invalid GraphQL response from GitHub API (${base}/graphql)`)
  }
  return data
}

/**
 * Resolve a merged PR's title and body strictly as they existed at `mergedAt`,
 * ignoring all post-merge unreviewed edits to either the description or the title.
 * Fails closed whenever edit/rename history is missing, deleted, truncated, or unparseable.
 */
export function resolvePrTextAtMerge(pr) {
  const mergedAtMs = parseMs(pr?.mergedAt ?? pr?.merged_at)
  if (mergedAtMs === null) {
    return {
      titleOk: false,
      bodyOk: false,
      title: '',
      body: '',
      titleReason: 'invalid-merged-at',
      bodyReason: 'invalid-merged-at',
    }
  }

  let titleOk = false
  let title = ''
  let titleReason = 'ok'
  const timeline = pr?.timelineItems
  if (!timeline || !Array.isArray(timeline.nodes)) {
    titleReason = 'missing-title-history'
  } else {
    let invalidRenameTs = false
    const postMergeRenames = []
    for (const node of timeline.nodes) {
      if (!node || typeof node !== 'object') continue
      const t = parseMs(node.createdAt)
      if (t === null) {
        invalidRenameTs = true
        break
      }
      if (t > mergedAtMs) {
        postMergeRenames.push({ t, previousTitle: node.previousTitle })
      }
    }
    if (invalidRenameTs) {
      titleReason = 'invalid-rename-timestamp'
    } else if (postMergeRenames.length > 0) {
      postMergeRenames.sort((a, b) => a.t - b.t)
      if (typeof postMergeRenames[0].previousTitle === 'string') {
        title = postMergeRenames[0].previousTitle
        titleOk = true
      } else {
        titleReason = 'missing-previous-title'
      }
    } else if (timeline.pageInfo?.hasNextPage) {
      titleReason = 'title-history-truncated'
    } else {
      title = String(pr.title || '')
      titleOk = true
    }
  }

  let bodyOk = false
  let body = ''
  let bodyReason = 'ok'
  const hasLastEdited = pr?.lastEditedAt !== null && pr?.lastEditedAt !== undefined && pr?.lastEditedAt !== ''
  const lastEditedMs = hasLastEdited ? parseMs(pr.lastEditedAt) : null
  const edits = pr?.userContentEdits
  const hasPostMergeEditNode = Array.isArray(edits?.nodes) && edits.nodes.some((n) => {
    const t = parseMs(n?.editedAt)
    return t === null || t > mergedAtMs
  })

  if (!hasLastEdited && !hasPostMergeEditNode) {
    body = String(pr?.body || '')
    bodyOk = true
  } else if (hasLastEdited && lastEditedMs !== null && lastEditedMs <= mergedAtMs && !hasPostMergeEditNode) {
    body = String(pr?.body || '')
    bodyOk = true
  } else if (hasLastEdited && lastEditedMs === null) {
    bodyReason = 'invalid-last-edited-at'
  } else if (!edits || !Array.isArray(edits.nodes)) {
    bodyReason = 'missing-edit-history'
  } else {
    let invalidEditTs = false
    let latestPreMerge = null
    for (const node of edits.nodes) {
      if (!node || typeof node !== 'object') continue
      const t = parseMs(node.editedAt)
      if (t === null) {
        invalidEditTs = true
        break
      }
      if (t <= mergedAtMs && (latestPreMerge === null || t > latestPreMerge.t)) {
        latestPreMerge = { t, diff: node.diff, deletedAt: node.deletedAt }
      }
    }
    if (invalidEditTs) {
      bodyReason = 'invalid-edit-timestamp'
    } else if (latestPreMerge === null) {
      bodyReason = edits.pageInfo?.hasNextPage ? 'edit-history-truncated' : 'no-pre-merge-body'
    } else if (latestPreMerge.deletedAt || typeof latestPreMerge.diff !== 'string') {
      bodyReason = 'pre-merge-body-deleted'
    } else {
      body = latestPreMerge.diff
      bodyOk = true
    }
  }

  return { titleOk, bodyOk, title, body, titleReason, bodyReason }
}

async function fetchPrUserContentEdits({ apiBase, owner, name, prNumber, mergedAtMs, token, fetchImpl }) {
  const query = `
    query($owner: String!, $name: String!, $number: Int!, $after: String) {
      repository(owner: $owner, name: $name) {
        pullRequest(number: $number) {
          userContentEdits(first: 100, after: $after) {
            pageInfo { hasNextPage endCursor }
            nodes { editedAt diff deletedAt }
          }
        }
      }
    }
  `
  const nodes = []
  let after = null
  let hasNextPage = false
  for (let page = 0; page < MAX_HISTORY_PAGES; page += 1) {
    const resp = await githubGraphql(apiBase, {
      query,
      variables: { owner, name, number: prNumber, after },
      token,
      fetchImpl,
    })
    if (Array.isArray(resp.errors) && resp.errors.length > 0) {
      throw new Error(`GraphQL userContentEdits error for PR #${prNumber}: ${resp.errors[0]?.message || 'unknown error'}`)
    }
    const conn = resp.data?.repository?.pullRequest?.userContentEdits
    if (!conn || !Array.isArray(conn.nodes)) {
      return { pageInfo: { hasNextPage: false }, nodes: null }
    }
    nodes.push(...conn.nodes)
    hasNextPage = Boolean(conn.pageInfo?.hasNextPage)
    after = conn.pageInfo?.endCursor || null

    let sawPreMerge = false
    let pageHasInvalidTs = false
    for (const n of conn.nodes) {
      const t = parseMs(n?.editedAt)
      if (t === null) {
        pageHasInvalidTs = true
        break
      }
      if (t <= mergedAtMs) sawPreMerge = true
    }
    if (pageHasInvalidTs || sawPreMerge || !hasNextPage || !after) break
  }
  return { pageInfo: { hasNextPage }, nodes }
}

async function fetchPrTitleRenames({ apiBase, owner, name, prNumber, mergedAtMs, initialTimeline, token, fetchImpl }) {
  const nodes = Array.isArray(initialTimeline?.nodes) ? [...initialTimeline.nodes] : []
  let hasNextPage = Boolean(initialTimeline?.pageInfo?.hasNextPage)
  let after = initialTimeline?.pageInfo?.endCursor || null

  const alreadyHasPostMergeOrInvalid = () => nodes.some((n) => {
    const t = parseMs(n?.createdAt)
    return t === null || t > mergedAtMs
  })

  if (!hasNextPage || !after || alreadyHasPostMergeOrInvalid()) {
    return { pageInfo: { hasNextPage }, nodes }
  }

  const query = `
    query($owner: String!, $name: String!, $number: Int!, $after: String) {
      repository(owner: $owner, name: $name) {
        pullRequest(number: $number) {
          timelineItems(first: 100, after: $after, itemTypes: [RENAMED_TITLE_EVENT]) {
            pageInfo { hasNextPage endCursor }
            nodes {
              ... on RenamedTitleEvent {
                createdAt
                previousTitle
                currentTitle
              }
            }
          }
        }
      }
    }
  `
  for (let page = 1; page < MAX_HISTORY_PAGES && hasNextPage && after; page += 1) {
    const resp = await githubGraphql(apiBase, {
      query,
      variables: { owner, name, number: prNumber, after },
      token,
      fetchImpl,
    })
    if (Array.isArray(resp.errors) && resp.errors.length > 0) {
      throw new Error(`GraphQL timelineItems error for PR #${prNumber}: ${resp.errors[0]?.message || 'unknown error'}`)
    }
    const conn = resp.data?.repository?.pullRequest?.timelineItems
    if (!conn || !Array.isArray(conn.nodes)) {
      return { pageInfo: { hasNextPage: true }, nodes }
    }
    nodes.push(...conn.nodes)
    hasNextPage = Boolean(conn.pageInfo?.hasNextPage)
    after = conn.pageInfo?.endCursor || null
    if (alreadyHasPostMergeOrInvalid()) break
  }
  return { pageInfo: { hasNextPage }, nodes }
}

async function fetchMergedPrBatchViaGraphql({ apiBase, owner, name, prNumbers, token, fetchImpl }) {
  const fields = prNumbers.map((num) => `
    pr_${num}: pullRequest(number: ${num}) {
      number
      merged
      mergedAt
      baseRepository { nameWithOwner }
      mergeCommit { oid }
      title
      body
      lastEditedAt
      timelineItems(first: 100, itemTypes: [RENAMED_TITLE_EVENT]) {
        pageInfo { hasNextPage endCursor }
        nodes {
          ... on RenamedTitleEvent {
            createdAt
            previousTitle
            currentTitle
          }
        }
      }
    }
  `).join('\n')
  const query = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields} } }`
  const resp = await githubGraphql(apiBase, {
    query,
    variables: { owner, name },
    token,
    fetchImpl,
  })
  const repoData = resp.data?.repository
  const notFoundAliases = new Set()
  const fatalErrors = []
  for (const err of resp.errors || []) {
    const alias = Array.isArray(err?.path) && err.path[0] === 'repository' && typeof err.path[1] === 'string'
      ? err.path[1]
      : null
    if (err?.type === 'NOT_FOUND' && alias) {
      notFoundAliases.add(alias)
    } else {
      fatalErrors.push(err)
    }
  }
  if (!repoData || typeof repoData !== 'object' || fatalErrors.length > 0) {
    const msg = fatalErrors[0]?.message || 'Missing repository data in GraphQL response'
    throw new Error(`GitHub GraphQL PR query failed: ${msg}`)
  }
  const results = new Map()
  for (const num of prNumbers) {
    const alias = `pr_${num}`
    if (notFoundAliases.has(alias) || repoData[alias] === null) {
      results.set(num, null)
    } else {
      results.set(num, repoData[alias])
    }
  }
  return results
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
 *   1. Active (non-reverted) commit messages (including side-branch revert exclusion)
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
  const { commits, revertedShas, revertedPrNumbers } = analyzeGitReleaseRange({
    baseRef,
    headRef,
    repo,
    cwd,
  })
  const mergedPrNums = [
    ...collectMergedPrNumbersFromGit({ baseRef, headRef, revertedShas, revertedPrNumbers, commits, cwd }),
  ].sort((a, b) => a - b)

  const commitIssues = new Set()
  for (const c of commits) {
    if (isShaInSet(c.sha, revertedShas)) continue
    for (const n of extractEffectiveClosingIssueNumbers(c.body, repo)) {
      commitIssues.add(n)
    }
  }

  const safeHead = assertSafeGitRef(headRef, 'headRef')
  const headRefExistsLocally = spawnSync('git', ['rev-parse', '--verify', `${safeHead}^{commit}`], {
    cwd,
    encoding: 'utf8',
  }).status === 0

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
    const repoParts = String(repo || '').split('/')
    if (repoParts.length !== 2 || !repoParts[0] || !repoParts[1]) {
      throw new Error(`Invalid repository slug: ${String(repo)}`)
    }
    const [repoOwner, repoName] = repoParts
    const batches = []
    for (let i = 0; i < mergedPrNums.length; i += GRAPHQL_PR_BATCH_SIZE) {
      batches.push(mergedPrNums.slice(i, i + GRAPHQL_PR_BATCH_SIZE))
    }

    await runPool(batches, Math.min(concurrency, 4), async (batch) => {
      let batchMap
      try {
        batchMap = await fetchMergedPrBatchViaGraphql({
          apiBase: base,
          owner: repoOwner,
          name: repoName,
          prNumbers: batch,
          token,
          fetchImpl,
        })
      } catch (err) {
        for (const prNum of batch) {
          errors.push({ pr: prNum, message: err?.message || String(err) })
        }
        if (!allowApiFailure) throw err
        return
      }

      for (const prNum of batch) {
        try {
          const pr = batchMap.get(prNum)
          if (!pr) {
            skippedPrs.push({ pr: prNum, reason: 'not-found' })
            continue
          }
          const mergedAt = pr.mergedAt ?? pr.merged_at
          if (!pr.merged || !mergedAt) {
            skippedPrs.push({ pr: prNum, reason: 'not-merged' })
            continue
          }
          const baseRepo = String(pr.baseRepository?.nameWithOwner || pr.base?.repo?.full_name || '').toLowerCase()
          if (baseRepo && baseRepo !== repo.toLowerCase()) {
            skippedPrs.push({ pr: prNum, reason: 'repo-mismatch' })
            continue
          }
          const rawMergeSha = String(pr.mergeCommit?.oid || pr.merge_commit_sha || '').trim().toLowerCase()
          const mergeSha = HEX_SHA_RE.test(rawMergeSha) ? rawMergeSha : ''
          if (mergeSha && isShaInSet(mergeSha, revertedShas)) {
            skippedPrs.push({ pr: prNum, reason: 'reverted' })
            continue
          }
          if (mergeSha && isCommitAncestor(mergeSha, baseRef, cwd)) {
            skippedPrs.push({ pr: prNum, reason: 'already-in-base' })
            continue
          }
          if (mergeSha && headRefExistsLocally && !isCommitAncestor(mergeSha, headRef, cwd)) {
            skippedPrs.push({ pr: prNum, reason: 'not-in-head' })
            continue
          }

          const mergedAtMs = parseMs(mergedAt)
          if (mergedAtMs === null) {
            skippedPrs.push({ pr: prNum, reason: 'invalid-merged-at' })
            continue
          }

          let hydratedPr = pr
          if (pr.timelineItems?.pageInfo?.hasNextPage) {
            const fullTimeline = await fetchPrTitleRenames({
              apiBase: base,
              owner: repoOwner,
              name: repoName,
              prNumber: prNum,
              mergedAtMs,
              initialTimeline: pr.timelineItems,
              token,
              fetchImpl,
            })
            hydratedPr = { ...hydratedPr, timelineItems: fullTimeline }
          }

          const lastEditedMs = pr.lastEditedAt ? parseMs(pr.lastEditedAt) : null
          const needsEditHistory = pr.lastEditedAt !== null && pr.lastEditedAt !== undefined && pr.lastEditedAt !== ''
            && (lastEditedMs === null || lastEditedMs > mergedAtMs)
            && !Array.isArray(pr.userContentEdits?.nodes)
          if (needsEditHistory && lastEditedMs !== null) {
            const edits = await fetchPrUserContentEdits({
              apiBase: base,
              owner: repoOwner,
              name: repoName,
              prNumber: prNum,
              mergedAtMs,
              token,
              fetchImpl,
            })
            hydratedPr = { ...hydratedPr, userContentEdits: edits }
          }

          const resolved = resolvePrTextAtMerge(hydratedPr)
          if (!resolved.titleOk) {
            skippedPrs.push({ pr: prNum, reason: resolved.titleReason })
            continue
          }
          if (PURE_REVERT_PREFIX_RE.test(resolved.title.trim())) {
            skippedPrs.push({ pr: prNum, reason: 'revert-pr' })
            continue
          }
          if (!resolved.bodyOk) {
            skippedPrs.push({ pr: prNum, reason: resolved.bodyReason })
            continue
          }

          scannedPrs.push(prNum)
          const extracted = extractEffectiveClosingIssueNumbers(`${resolved.title}\n${resolved.body}`, repo)
          for (const num of extracted) {
            if (num === prNum) continue
            prIssues.add(num)
            addSource(num, `PR #${prNum}`)
          }
        } catch (err) {
          errors.push({ pr: prNum, message: err?.message || String(err) })
          if (!allowApiFailure) throw err
        }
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
 * Idempotently insert, update, or remove the standalone `<!-- auto-fixes -->` block in a PR body
 * without disturbing human/agent-authored text or inline code mentions.
 */
export function reconcileAutoFixesBlock(body = '', issueNumbers = [], repo = DEFAULT_REPO) {
  const prev = typeof body === 'string' ? body : ''
  const hasBlock = AUTO_FIXES_BLOCK_RE.test(prev)
  AUTO_FIXES_BLOCK_RE.lastIndex = 0
  const withoutBlock = prev.replace(AUTO_FIXES_BLOCK_RE, '')
  const explicitOutside = extractEffectiveClosingIssueNumbers(withoutBlock, repo)

  const uniqueNums = [...new Set(
    (issueNumbers || [])
      .map(Number)
      .filter((n) => Number.isSafeInteger(n) && n > 0 && !explicitOutside.has(n)),
  )].sort((a, b) => a - b)

  if (uniqueNums.length === 0) {
    if (!hasBlock) return prev
    const stripped = withoutBlock.replace(/(?:\r?\n){3,}/gu, '\n\n').trimEnd()
    return stripped ? `${stripped}\n` : ''
  }

  const block = [
    AUTO_FIXES_START,
    ...uniqueNums.map((n) => `Fixes #${n}`),
    AUTO_FIXES_END,
  ].join('\n')

  if (hasBlock) {
    let replaced = false
    const next = prev.replace(AUTO_FIXES_BLOCK_RE, () => {
      if (replaced) return ''
      replaced = true
      return block
    })
    return next.replace(/(?:\r?\n){3,}/gu, '\n\n')
  }
  const trimmed = prev.trimEnd()
  return trimmed ? `${trimmed}\n\n${block}\n` : `${block}\n`
}

/**
 * Post-merge safety net for `push` to `main`: closes any still-open non-PR issue
 * referenced by Fixes/Closes/Resolves in `baseRef..headRef` commits or merged PR bodies.
 * Fails closed when `baseRef` is invalid or not an ancestor of `headRef` (e.g. force-push).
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
  if (!isCommitAncestor(baseRef, headRef, cwd)) {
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
      skipped: [{ reason: 'non-ancestor-base-ref' }],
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
      if (err?.status === 404 || err?.status === 410) {
        skipped.push({ issue: issueNum, reason: err.status === 410 ? 'gone' : 'not-found' })
        continue
      }
      throw err
    }
    if (!issue || typeof issue !== 'object') {
      throw new Error(`Invalid issue response from GitHub API for #${issueNum}`)
    }
    if (issue.pull_request) {
      skipped.push({ issue: issueNum, reason: 'is-pull-request' })
      continue
    }
    if (issue?.state !== 'open') {
      alreadyClosed.push(issueNum)
      continue
    }
    const prRefs = (collected.sourcesByIssue[String(issueNum)] || []).filter((s) => s.startsWith('PR #'))
    const refText = prRefs.length > 0 ? `${prRefs.join(', ')} / \`${shortHead}\`` : `\`${shortHead}\``
    const comment = `已随 \`main\`（${refText}）合入修复，自动关闭。如在最新版本仍复现欢迎补充信息重新打开。`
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
    closed.push({ issue: issueNum, sources: prRefs, dryRun })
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
    precomputedIssues: null,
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
    else if (arg === '--base-ref') opts.baseRef = assertSafeGitRef(next(), 'base-ref')
    else if (arg === '--head-ref') opts.headRef = assertSafeGitRef(next(), 'head-ref')
    else if (arg === '--repo') opts.repo = next()
    else if (arg === '--body-file') opts.bodyFile = next()
    else if (arg === '--out-file') opts.outFile = next()
    else if (arg === '--extra-issues') {
      opts.extraIssues.push(...next().split(/[\s,]+/u).filter(Boolean))
    } else if (arg === '--issues') {
      opts.precomputedIssues = next().split(/[\s,]+/u).filter(Boolean)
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
    let issues
    let scannedPrs = 0
    if (opts.precomputedIssues !== null) {
      issues = opts.precomputedIssues.map(Number).filter((n) => Number.isSafeInteger(n) && n > 0)
    } else {
      const result = await collectClosingIssuesForRelease({
        baseRef: opts.baseRef,
        headRef: opts.headRef,
        repo: opts.repo,
        extraIssues: opts.extraIssues,
        allowApiFailure: opts.allowApiFailure,
      })
      issues = result.issues
      scannedPrs = result.scannedPrs.length
    }
    const next = reconcileAutoFixesBlock(prev, issues, opts.repo)
    writeFileSync(opts.outFile, next, 'utf8')
    const summary = { changed: next !== prev, issues, scannedPrs }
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
