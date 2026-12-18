import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  closeMissedIssuesOnMain,
  collectClosingIssuesForRelease,
  collectMergedPrNumbersFromGit,
  extractEffectiveClosingIssueNumbers,
  reconcileAutoFixesBlock,
} from '../../scripts/release-auto-fixes.mjs'

function makeTempGitRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-auto-fixes-'))
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
  }
  const git = (args) => {
    const res = spawnSync('git', ['-c', 'commit.gpgsign=false', ...args], {
      cwd: dir,
      encoding: 'utf8',
      env: gitEnv,
    })
    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`)
    return res.stdout.trim()
  }
  git(['init', '-b', 'main'])
  git(['config', 'user.email', 'test@example.com'])
  git(['config', 'user.name', 'Test User'])
  writeFileSync(join(dir, 'README.md'), 'init\n')
  git(['add', '.'])
  git(['commit', '-m', 'chore: init'])
  const baseSha = git(['rev-parse', 'HEAD'])
  git(['update-ref', 'refs/remotes/origin/main', baseSha])
  return { dir, git, baseSha }
}

function jsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(payload),
  }
}

describe('release-auto-fixes', () => {
  it('filters negated closing phrases, code blocks, blockquotes, HTML comments, and revert subjects', () => {
    const text = [
      'Closes #101',
      'Fixes #102',
      'Partial slice only, does not close #3156 and does not fix #3352.',
      "Will not resolve #4000, doesn't close #4001.",
      'Example in inline code: `Fixes #5001`',
      '```md',
      'Fixes #5002',
      '```',
      '<!-- Fixes #5003 -->',
      '> Fixes #5004',
      'Revert "fix: demo (Fixes #5005)"',
      'This reverts commit abcdef1234567.',
      'Fixes other/repo#6000',
      'Resolves Fei-Craft/DS-Bot#103',
    ].join('\n')

    assert.deepEqual(
      [...extractEffectiveClosingIssueNumbers(text, 'Fei-Craft/DS-Bot')].sort((a, b) => a - b),
      [101, 102, 103],
    )
  })

  it('collects closing issues from both commit messages and merged PR bodies while skipping reverted PRs', async () => {
    const { dir, git } = makeTempGitRepo()
    try {
      // 1. Standard merge commit into dev whose PR body holds `Fixes #3246` (missing from commit message)
      writeFileSync(join(dir, 'a.txt'), 'a\n')
      git(['add', '.'])
      git(['commit', '-m', 'Merge pull request #3299 from Fei-Craft/fix/peer\n\nfix: peer range'])
      const pr3299Sha = git(['rev-parse', 'HEAD'])

      // 2. Squash commit referencing PR #3801 whose PR body closes #3717 and explicitly does not close #3156
      writeFileSync(join(dir, 'b.txt'), 'b\n')
      git(['add', '.'])
      git(['commit', '-m', 'fix(im): show_view tables (#3801)'])
      const pr3801Sha = git(['rev-parse', 'HEAD'])

      // 3. Merged PR #3629 later reverted by #3670 — must NOT close #3475
      writeFileSync(join(dir, 'c.txt'), 'c\n')
      git(['add', '.'])
      git(['commit', '-m', 'Merge pull request #3629 from Fei-Craft/feat/sched\n\nfeat: push schedule to im'])
      const pr3629Sha = git(['rev-parse', 'HEAD'])

      git(['revert', '--no-edit', pr3629Sha])

      // 4. Direct commit message closing #3783 (plus negated #3352)
      writeFileSync(join(dir, 'd.txt'), 'd\n')
      git(['add', '.'])
      git(['commit', '-m', 'fix(coord): settle stranded work\n\nFixes #3783\nDoes not close #3352'])

      assert.deepEqual(
        [...collectMergedPrNumbersFromGit({ baseRef: 'origin/main', headRef: 'HEAD', revertedShas: new Set([pr3629Sha]), cwd: dir })].sort((a, b) => a - b),
        [3299, 3801],
      )

      const prFixtures = {
        3299: {
          number: 3299,
          merged: true,
          merged_at: '2026-12-06T00:00:00Z',
          merge_commit_sha: pr3299Sha,
          base: { repo: { full_name: 'Fei-Craft/DS-Bot' } },
          title: 'fix: tighten peer range',
          body: 'Fixes #3246',
        },
        3801: {
          number: 3801,
          merged: true,
          merged_at: '2026-12-12T00:00:00Z',
          merge_commit_sha: pr3801Sha,
          base: { repo: { full_name: 'Fei-Craft/DS-Bot' } },
          title: 'fix(im): show_view tables',
          body: 'Closes #3717\n\nNote: partial work, does not close #3156.',
        },
        3629: {
          number: 3629,
          merged: true,
          merged_at: '2026-12-10T00:00:00Z',
          merge_commit_sha: pr3629Sha,
          base: { repo: { full_name: 'Fei-Craft/DS-Bot' } },
          title: 'feat: schedule im push',
          body: 'Fixes #3475',
        },
      }

      const fetched = []
      const fetchImpl = async (url) => {
        const m = /\/pulls\/(\d+)$/u.exec(url)
        assert.ok(m, `unexpected url: ${url}`)
        const num = Number(m[1])
        fetched.push(num)
        return prFixtures[num] ? jsonResponse(prFixtures[num]) : jsonResponse({ message: 'Not Found' }, 404)
      }

      const result = await collectClosingIssuesForRelease({
        baseRef: 'origin/main',
        headRef: 'HEAD',
        repo: 'Fei-Craft/DS-Bot',
        token: 'fake-token',
        cwd: dir,
        extraIssues: [9999],
        fetchImpl,
      })

      assert.deepEqual(result.issues, [3246, 3717, 3783, 9999])
      assert.deepEqual(result.bySource.commits, [3783])
      assert.deepEqual(result.bySource.mergedPrs, [3246, 3717])
      assert.ok(!fetched.includes(3629), 'reverted PR #3629 must not even be fetched')
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('idempotently reconciles <!-- auto-fixes --> block and deduplicates explicit Fixes outside block', () => {
    const manualBody = '## Release v0.4.14\n\n- Fixes #3783\n- Summary text.\n'
    const first = reconcileAutoFixesBlock(manualBody, [3246, 3717, 3783])
    assert.match(first, /<!-- auto-fixes -->\nFixes #3246\nFixes #3717\n<!-- \/auto-fixes -->/u)
    assert.equal((first.match(/Fixes #3783/gu) || []).length, 1, 'must not duplicate #3783 already outside block')

    // Re-running with same set is completely idempotent
    const second = reconcileAutoFixesBlock(first, [3717, 3246, 3783])
    assert.equal(second, first)

    // Updating with empty set cleanly removes the auto-fixes block while preserving manual text
    const cleared = reconcileAutoFixesBlock(first, [])
    assert.equal(cleared, manualBody)
  })

  it('closes only still-open non-PR issues on push to main and skips already-closed issues or PRs', async () => {
    const { dir, git, baseSha } = makeTempGitRepo()
    try {
      writeFileSync(join(dir, 'fix.txt'), 'ok\n')
      git(['add', '.'])
      git(['commit', '-m', 'Merge pull request #4100 from Fei-Craft/fix/x\n\nfix: x'])
      const headSha = git(['rev-parse', 'HEAD'])

      const calls = []
      const fetchImpl = async (url, init = {}) => {
        const method = init.method || 'GET'
        calls.push({ method, url, body: init.body ? JSON.parse(init.body) : null })
        if (method === 'GET' && url.endsWith('/pulls/4100')) {
          return jsonResponse({
            number: 4100,
            merged: true,
            merged_at: '2026-12-18T00:00:00Z',
            merge_commit_sha: headSha,
            base: { repo: { full_name: 'Fei-Craft/DS-Bot' } },
            title: 'fix: x',
            body: 'Fixes #501\nFixes #502\nFixes #503',
          })
        }
        if (method === 'GET' && url.endsWith('/issues/501')) {
          return jsonResponse({ number: 501, state: 'open' })
        }
        if (method === 'GET' && url.endsWith('/issues/502')) {
          return jsonResponse({ number: 502, state: 'closed' })
        }
        if (method === 'GET' && url.endsWith('/issues/503')) {
          return jsonResponse({ number: 503, state: 'open', pull_request: { url: 'x' } })
        }
        return jsonResponse({ ok: true })
      }

      const res = await closeMissedIssuesOnMain({
        baseRef: baseSha,
        headRef: headSha,
        repo: 'Fei-Craft/DS-Bot',
        token: 'fake-token',
        cwd: dir,
        fetchImpl,
      })

      assert.deepEqual(res.closed.map((c) => c.issue), [501])
      assert.deepEqual(res.alreadyClosed, [502])
      assert.deepEqual(res.skipped, [{ issue: 503, reason: 'is-pull-request' }])
      const patchCall = calls.find((c) => c.method === 'PATCH' && c.url.endsWith('/issues/501'))
      assert.deepEqual(patchCall?.body, { state: 'closed', state_reason: 'completed' })
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})
