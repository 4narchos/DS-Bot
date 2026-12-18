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
  it('filters negated phrases (EN/ZH), tilde/backtick code blocks, blockquotes, HTML comments, and truncated revert subjects', () => {
    const text = [
      'Closes #101',
      'Fixes #102',
      'Partial slice only, does not close #3156 and does not fully fix #3352.',
      "Will not yet resolve #4000, doesn't close #4001. 暂不 close #4002，不 fix #4003。",
      'Example in inline code: `Fixes #5001`',
      '```md',
      'Fixes #5002',
      '```',
      '~~~md',
      'Fixes #5006',
      '~~~',
      '<!-- Fixes #5003 -->',
      '> Fixes #5004',
      'Revert "fix: demo (Fixes #5005)"',
      'Revert "fix: truncated without closing quote (Fixes #5007)',
      'Reverts commit abcdef1234567.',
      'This reverts commit abcdef1234567.',
      'Fixes other/repo#6000',
      'Resolves Fei-Craft/DS-Bot#103',
    ].join('\n')

    assert.deepEqual(
      [...extractEffectiveClosingIssueNumbers(text, 'Fei-Craft/DS-Bot')].sort((a, b) => a - b),
      [101, 102, 103],
    )
  })

  it('collects closing issues from commits and merged PR bodies while excluding reverted 2-parent merge PRs, side branches, Reverts commit format, and non-head PRs', async () => {
    const { dir, git, baseSha } = makeTempGitRepo()
    try {
      // 1. Standard merge commit into dev whose PR body holds `Fixes #3246`
      writeFileSync(join(dir, 'a.txt'), 'a\n')
      git(['add', '.'])
      git(['commit', '-m', 'Merge pull request #3299 from Fei-Craft/fix/peer\n\nfix: peer range'])
      const pr3299Sha = git(['rev-parse', 'HEAD'])

      // 2. Squash commit referencing PR #3801 whose PR body closes #3717 and negates #3156
      writeFileSync(join(dir, 'b.txt'), 'b\n')
      git(['add', '.'])
      git(['commit', '-m', 'fix(im): show_view tables (#3801)'])
      const pr3801Sha = git(['rev-parse', 'HEAD'])

      // 3. True 2-parent merge commit for PR #3629 whose side-branch commit says `Fixes #3475`,
      //    then reverted via a Merge Revert PR (#3670) using `Reverts commit <sha>` format!
      git(['checkout', '-b', 'feat/3629'])
      writeFileSync(join(dir, 'c.txt'), 'c\n')
      git(['add', '.'])
      git(['commit', '-m', 'feat: push schedule to im\n\nFixes #3475'])
      git(['checkout', 'main'])
      git(['merge', '--no-ff', 'feat/3629', '-m', 'Merge pull request #3629 from Fei-Craft/feat/3629\n\nfeat: schedule push'])
      const pr3629MergeSha = git(['rev-parse', 'HEAD'])

      git(['checkout', '-b', 'revert/3629'])
      git(['revert', '-m', '1', '--no-commit', pr3629MergeSha])
      git(['commit', '-m', `Revert "Merge pull request #3629 from Fei-Craft/feat/3629"\n\nReverts commit ${pr3629MergeSha}.`])
      git(['checkout', 'main'])
      git(['merge', '--no-ff', 'revert/3629', '-m', 'Merge pull request #3670 from Fei-Craft/revert/3629\n\nRevert "Merge pull request #3629"'])

      // 4. Commit referencing #9000 which actually belongs to a separate unmerged branch (not ancestor of HEAD)
      git(['checkout', '-b', 'other-branch', baseSha])
      writeFileSync(join(dir, 'other.txt'), 'other\n')
      git(['add', '.'])
      git(['commit', '-m', 'feat: separate branch'])
      const otherBranchSha = git(['rev-parse', 'HEAD'])
      git(['checkout', 'main'])

      writeFileSync(join(dir, 'd.txt'), 'd\n')
      git(['add', '.'])
      git(['commit', '-m', 'fix(coord): settle stranded work (#9000)\n\nFixes #3783\nDoes not close #3352'])

      assert.deepEqual(
        [...collectMergedPrNumbersFromGit({ baseRef: 'origin/main', headRef: 'HEAD', cwd: dir })].sort((a, b) => a - b),
        [3299, 3801, 9000],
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
          merge_commit_sha: pr3629MergeSha,
          base: { repo: { full_name: 'Fei-Craft/DS-Bot' } },
          title: 'feat: schedule im push',
          body: 'Fixes #3475',
        },
        9000: {
          number: 9000,
          merged: true,
          merged_at: '2026-12-15T00:00:00Z',
          merge_commit_sha: otherBranchSha,
          base: { repo: { full_name: 'Fei-Craft/DS-Bot' } },
          title: 'feat: other branch',
          body: 'Fixes #9001',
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
      assert.ok(!fetched.includes(3629), 'reverted merge PR #3629 must not be fetched')
      assert.ok(!fetched.includes(3670), 'merge revert PR #3670 must not be fetched')
      assert.ok(
        result.skippedPrs.some((s) => s.pr === 9000 && s.reason === 'not-in-head'),
        'PR merged on another branch must be skipped as not-in-head',
      )
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('idempotently reconciles standalone <!-- auto-fixes --> block without touching inline mentions', () => {
    const manualBody = '## Release v0.4.14\n\n- Fixes #3783\n- Syncs `<!-- auto-fixes -->` and `<!-- /auto-fixes -->` safely.\n'
    const first = reconcileAutoFixesBlock(manualBody, [3246, 3717, 3783])
    assert.match(first, /Syncs `<!-- auto-fixes -->` and `<!-- \/auto-fixes -->` safely\./u)
    assert.match(first, /\n<!-- auto-fixes -->\nFixes #3246\nFixes #3717\n<!-- \/auto-fixes -->\n$/u)
    assert.equal((first.match(/Fixes #3783/gu) || []).length, 1)

    const second = reconcileAutoFixesBlock(first, [3717, 3246, 3783])
    assert.equal(second, first)

    const cleared = reconcileAutoFixesBlock(first, [])
    assert.equal(cleared, manualBody)
  })

  it('closes only still-open non-PR issues on fast-forward main push and refuses non-ancestor baseRef (force-push)', async () => {
    const { dir, git, baseSha } = makeTempGitRepo()
    try {
      // Create a diverged commit to test force-push guard
      git(['checkout', '-b', 'diverged', baseSha])
      writeFileSync(join(dir, 'div.txt'), 'div\n')
      git(['add', '.'])
      git(['commit', '-m', 'diverged'])
      const divergedSha = git(['rev-parse', 'HEAD'])

      git(['checkout', 'main'])
      writeFileSync(join(dir, 'fix.txt'), 'ok\n')
      git(['add', '.'])
      git(['commit', '-m', 'Merge pull request #4100 from Fei-Craft/fix/x\n\nfix: x\n\nFixes #504'])
      const headSha = git(['rev-parse', 'HEAD'])

      // Non-ancestor baseRef (force-push) must fail closed without calling fetch
      const forcedRes = await closeMissedIssuesOnMain({
        baseRef: divergedSha,
        headRef: headSha,
        repo: 'Fei-Craft/DS-Bot',
        token: 'fake-token',
        cwd: dir,
        fetchImpl: async () => { throw new Error('must not call API on non-ancestor push') },
      })
      assert.deepEqual(forcedRes.closed, [])
      assert.deepEqual(forcedRes.skipped, [{ reason: 'non-ancestor-base-ref' }])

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
        if (method === 'GET' && url.endsWith('/issues/501')) return jsonResponse({ number: 501, state: 'open' })
        if (method === 'GET' && url.endsWith('/issues/502')) return jsonResponse({ number: 502, state: 'closed' })
        if (method === 'GET' && url.endsWith('/issues/503')) return jsonResponse({ number: 503, state: 'open', pull_request: { url: 'x' } })
        if (method === 'GET' && url.endsWith('/issues/504')) return jsonResponse({ number: 504, state: 'open' })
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

      assert.deepEqual(res.closed.map((c) => c.issue), [501, 504])
      assert.deepEqual(res.alreadyClosed, [502])
      assert.deepEqual(res.skipped, [{ issue: 503, reason: 'is-pull-request' }])
      const patchCall = calls.find((c) => c.method === 'PATCH' && c.url.endsWith('/issues/501'))
      assert.deepEqual(patchCall?.body, { state: 'closed', state_reason: 'completed' })
      // Commit-only issue #504 must NOT duplicate the SHA in its closing comment
      const comment504 = calls.find((c) => c.method === 'POST' && c.url.endsWith('/issues/504/comments'))?.body?.body || ''
      const shortSha = headSha.slice(0, 7)
      assert.equal(comment504.split(shortSha).length - 1, 1, 'commit-only closing comment must mention SHA once')
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('prevents double-toggle on short SHA + Revert Merge PR, supports GitHub UI Reverts repo#N on squash PRs, honors re-revert, and skips 410 Gone', async () => {
    const { dir, git, baseSha } = makeTempGitRepo()
    try {
      // 1. Merge PR #3629 reverted with an 8-char short SHA AND `Revert "Merge pull request #3629"` subject
      git(['checkout', '-b', 'feat/short-sha-revert'])
      writeFileSync(join(dir, 's1.txt'), '1\n')
      git(['add', '.'])
      git(['commit', '-m', 'feat: s1\n\nFixes #701'])
      git(['checkout', 'main'])
      git(['merge', '--no-ff', 'feat/short-sha-revert', '-m', 'Merge pull request #3629 from Fei-Craft/feat/s1\n\nfeat: s1'])
      const merge3629 = git(['rev-parse', 'HEAD'])
      const short3629 = merge3629.slice(0, 8)
      git(['revert', '-m', '1', '--no-commit', merge3629])
      git(['commit', '-m', `Revert "Merge pull request #3629 from Fei-Craft/feat/s1"\n\nReverts commit ${short3629}.`])

      // 2. Squash PR #4010 reverted via GitHub UI `Reverts Fei-Craft/DS-Bot#4010`
      writeFileSync(join(dir, 's2.txt'), '2\n')
      git(['add', '.'])
      git(['commit', '-m', 'feat: s2 (#4010)\n\nFixes #702'])
      const sha4010 = git(['rev-parse', 'HEAD'])
      git(['revert', '--no-commit', sha4010])
      git(['commit', '-m', 'Revert "feat: s2"\n\nReverts Fei-Craft/DS-Bot#4010'])

      // 3. Re-reverted fix (#703) becomes active again, plus a deleted/410 issue (#704)
      writeFileSync(join(dir, 's3.txt'), '3\n')
      git(['add', '.'])
      git(['commit', '-m', 'fix: s3\n\nFixes #703\nFixes #704'])
      const shaS3 = git(['rev-parse', 'HEAD'])
      git(['revert', '--no-edit', shaS3])
      const revertS3 = git(['rev-parse', 'HEAD'])
      git(['revert', '--no-edit', revertS3])

      const headSha = git(['rev-parse', 'HEAD'])

      const res = await closeMissedIssuesOnMain({
        baseRef: baseSha,
        headRef: headSha,
        repo: 'Fei-Craft/DS-Bot',
        token: 'fake',
        cwd: dir,
        fetchImpl: async (url, init = {}) => {
          if ((init.method || 'GET') === 'GET' && url.endsWith('/issues/703')) {
            return jsonResponse({ number: 703, state: 'open' })
          }
          if ((init.method || 'GET') === 'GET' && url.endsWith('/issues/704')) {
            return { ok: false, status: 410, text: async () => '<html>Gone</html>' }
          }
          return jsonResponse({ ok: true })
        },
      })

      assert.deepEqual(res.issues, [703, 704], 'reverted #701/#702 must stay excluded while re-reverted #703 is active')
      assert.deepEqual(res.closed.map((c) => c.issue), [703])
      assert.deepEqual(res.skipped, [{ issue: 704, reason: 'gone' }])
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})
