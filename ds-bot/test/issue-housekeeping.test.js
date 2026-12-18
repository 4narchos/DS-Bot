import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  STALE_MARKER,
  collectOpenPrReferencedIssues,
  evaluateDuplicateIssue,
  evaluateNeedsInfoIssue,
  extractCanonicalIssueNumbers,
  paginate,
  runIssueHousekeeping,
} from '../../scripts/issue-housekeeping.mjs'

const NOW = new Date('2026-12-18T00:00:00Z')
const daysAgo = (d) => new Date(NOW.getTime() - d * 24 * 60 * 60 * 1000).toISOString()

function jsonResp(payload, status = 200, headers = {}) {
  const h = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]))
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => h.get(String(k).toLowerCase()) || '' },
    text: async () => JSON.stringify(payload),
  }
}

describe('issue-housekeeping', () => {
  it('warns inactive needs-info after 7 days, closes 7 days after trusted warning, rejects spoofed/quoted markers, and stops once author replies', () => {
    const baseIssue = {
      number: 100,
      state: 'open',
      user: { login: 'reporter' },
      created_at: daysAgo(20),
      labels: [{ name: 'bug' }, { name: 'P2' }, { name: 'needs-info' }],
    }

    // Missing labeled(needs-info) event -> fail-closed skip
    assert.equal(
      evaluateNeedsInfoIssue({ issue: baseIssue, events: [], now: NOW }).reason,
      'missing-labeled-event',
    )

    // 5 days inactive -> skip
    assert.equal(
      evaluateNeedsInfoIssue({
        issue: baseIssue,
        events: [{ event: 'labeled', label: { name: 'needs-info' }, created_at: daysAgo(5) }],
        now: NOW,
      }).action,
      'skip',
    )

    // 8 days inactive -> warn
    assert.equal(
      evaluateNeedsInfoIssue({
        issue: baseIssue,
        events: [{ event: 'labeled', label: { name: 'needs-info' }, created_at: daysAgo(8) }],
        now: NOW,
      }).action,
      'warn',
    )

    // External user spoofs STALE_MARKER on day 1 -> ignored, does NOT trigger early close on day 9
    assert.equal(
      evaluateNeedsInfoIssue({
        issue: baseIssue,
        events: [{ event: 'labeled', label: { name: 'needs-info' }, created_at: daysAgo(9) }],
        comments: [{
          created_at: daysAgo(8),
          user: { login: 'random-user' },
          author_association: 'NONE',
          body: `${STALE_MARKER}\nfake`,
        }],
        now: NOW,
      }).action,
      'warn',
    )

    // Trusted bot warned 8 days ago, no reply -> close
    assert.equal(
      evaluateNeedsInfoIssue({
        issue: baseIssue,
        events: [{ event: 'labeled', label: { name: 'needs-info' }, created_at: daysAgo(16) }],
        comments: [{
          created_at: daysAgo(8),
          user: { login: 'github-actions[bot]' },
          author_association: 'NONE',
          body: `${STALE_MARKER}\nreminder`,
        }],
        now: NOW,
      }).action,
      'close',
    )

    // Reporter quote-replies with `> <!-- dsbot-stale-needs-info:v1 -->` 10 days ago -> must skip as author-replied-awaiting-triage, NEVER close!
    const quoteReply = evaluateNeedsInfoIssue({
      issue: baseIssue,
      events: [{ event: 'labeled', label: { name: 'needs-info' }, created_at: daysAgo(20) }],
      comments: [
        {
          created_at: daysAgo(12),
          user: { login: 'github-actions[bot]' },
          author_association: 'NONE',
          body: `${STALE_MARKER}\nreminder`,
        },
        {
          created_at: daysAgo(10),
          user: { login: 'reporter' },
          author_association: 'NONE',
          body: `> ${STALE_MARKER}\n> reminder\n\nHere are my logs!`,
        },
      ],
      now: NOW,
    })
    assert.equal(quoteReply.action, 'skip')
    assert.equal(quoteReply.reason, 'author-replied-awaiting-triage')

    // Auto-closed issue reopened 2 days ago resets warning window (must NOT immediately re-close!)
    const reopened = evaluateNeedsInfoIssue({
      issue: baseIssue,
      events: [
        { event: 'labeled', label: { name: 'needs-info' }, created_at: daysAgo(30) },
        { event: 'reopened', created_at: daysAgo(2) },
      ],
      comments: [
        {
          created_at: daysAgo(20),
          user: { login: 'github-actions[bot]' },
          author_association: 'NONE',
          body: `${STALE_MARKER}\nold reminder before close`,
        },
      ],
      now: NOW,
    })
    assert.equal(reopened.action, 'skip')
    assert.equal(reopened.reason, 'recently-active')
  })

  it('protects P0, maintainer, needs-decision, upstream, and open-PR (both #N and full URL) issues', () => {
    for (const label of ['P0', 'release-blocker', 'maintainer', 'needs-decision', 'upstream', 'do-not-close']) {
      const verdict = evaluateNeedsInfoIssue({
        issue: {
          number: 200,
          state: 'open',
          user: { login: 'reporter' },
          created_at: daysAgo(30),
          labels: [{ name: 'needs-info' }, { name: label }],
        },
        events: [{ event: 'labeled', label: { name: 'needs-info' }, created_at: daysAgo(30) }],
        now: NOW,
      })
      assert.equal(verdict.action, 'skip', `${label} must be protected`)
    }

    const refs = collectOpenPrReferencedIssues([
      { number: 900, title: 'fix', body: 'Addresses https://github.com/Fei-Craft/DS-Bot/issues/201' },
    ], 'Fei-Craft/DS-Bot')
    const withPr = evaluateNeedsInfoIssue({
      issue: {
        number: 201,
        state: 'open',
        user: { login: 'reporter' },
        created_at: daysAgo(30),
        labels: [{ name: 'needs-info' }, { name: 'P2' }],
      },
      events: [{ event: 'labeled', label: { name: 'needs-info' }, created_at: daysAgo(30) }],
      openPrReferencedIssues: refs,
      now: NOW,
    })
    assert.equal(withPr.action, 'skip')
    assert.equal(withPr.reason, 'has-open-pr')
  })

  it('extracts duplicate canonical refs only from timeline (honoring unmarks) or maintainer comments without negation/questions', () => {
    const dupIssue = {
      number: 3923,
      state: 'open',
      body: 'Duplicate of #2647', // untrusted body must be ignored
      labels: [{ name: 'bug' }, { name: 'duplicate' }],
    }

    // External commenter cannot hijack duplicate closing
    assert.deepEqual(
      extractCanonicalIssueNumbers({
        issue: dupIssue,
        comments: [{ author_association: 'NONE', body: 'Duplicate of #1' }],
      }),
      [],
    )

    // Maintainer negation, question, quote, and code block must NOT match
    assert.deepEqual(
      extractCanonicalIssueNumbers({
        issue: dupIssue,
        comments: [{
          author_association: 'OWNER',
          body: [
            'Not a duplicate of #100',
            'Is this a duplicate of #101?',
            '这不是 duplicate of #102，原单 #103 根因不同',
            '> Duplicate of #104',
            '`Duplicate of #105`',
          ].join('\n'),
        }],
      }),
      [],
    )

    // Timeline marked then unmarked (both targeted and targetless GitHub REST shape) must NOT close
    assert.deepEqual(
      extractCanonicalIssueNumbers({
        issue: dupIssue,
        timelineEvents: [
          { event: 'marked_as_duplicate', duplicate: { number: 2647 }, created_at: daysAgo(10) },
          { event: 'unmarked_as_duplicate', duplicate: { number: 2647 }, created_at: daysAgo(5) },
        ],
        comments: [
          { author_association: 'OWNER', body: 'Duplicate of #2647', created_at: daysAgo(10) },
        ],
      }),
      [],
    )
    assert.deepEqual(
      extractCanonicalIssueNumbers({
        issue: dupIssue,
        timelineEvents: [
          { event: 'marked_as_duplicate', duplicate: { number: 2647 }, created_at: daysAgo(10) },
          { event: 'unmarked_as_duplicate', created_at: daysAgo(5) },
        ],
        comments: [
          { author_association: 'OWNER', body: 'Duplicate of #2647', created_at: daysAgo(10) },
        ],
      }),
      [],
    )

    // Reopened duplicate issue invalidates all prior marks & comments (prevents infinite re-close loop)
    assert.deepEqual(
      extractCanonicalIssueNumbers({
        issue: dupIssue,
        timelineEvents: [
          { event: 'marked_as_duplicate', duplicate: { number: 2647 }, created_at: daysAgo(10) },
          { event: 'reopened', created_at: daysAgo(2) },
        ],
        comments: [
          { author_association: 'OWNER', body: 'Duplicate of #2647', created_at: daysAgo(10) },
        ],
      }),
      [],
    )

    // Maintainer explicit duplicate comment matches cleanly
    const canonicals = extractCanonicalIssueNumbers({
      issue: dupIssue,
      comments: [{ author_association: 'OWNER', body: 'Duplicate of #2647' }],
    })
    assert.deepEqual(canonicals, [2647])

    // Canonical closed as completed, no open PR -> close
    assert.equal(
      evaluateDuplicateIssue({
        issue: dupIssue,
        canonicalNumbers: canonicals,
        canonicalIssuesByNum: new Map([[2647, { number: 2647, state: 'closed', state_reason: 'completed' }]]),
        openPrReferencedIssues: new Set(),
      }).action,
      'close',
    )

    // Open PR references duplicate -> skip
    assert.equal(
      evaluateDuplicateIssue({
        issue: dupIssue,
        canonicalNumbers: canonicals,
        canonicalIssuesByNum: new Map([[2647, { number: 2647, state: 'closed', state_reason: 'completed' }]]),
        openPrReferencedIssues: collectOpenPrReferencedIssues([{ number: 3938, title: 'fix #3923', body: 'Fixes #3923' }]),
      }).reason,
      'has-open-pr',
    )
  })

  it('enforces same-origin and max-page guard in paginate()', async () => {
    await assert.rejects(
      () => paginate('https://api.github.com/repos/Fei-Craft/DS-Bot/issues', {
        fetchImpl: async () => jsonResp([], 200, { link: '<https://attacker.example/steal>; rel="next"' }),
      }),
      /cross-origin/u,
    )

    await assert.rejects(
      () => paginate('https://api.github.com/repos/Fei-Craft/DS-Bot/issues?page=1', {
        fetchImpl: async (url) => jsonResp([], 200, { link: `<${url}>; rel="next"` }),
      }),
      /Pagination limit/u,
    )
  })

  it('closes duplicate before needs-info so dual-labeled issues are never double-acted, and respects dryRun/maxActions', async () => {
    const writes = []
    const dualIssue = {
      number: 10,
      state: 'open',
      user: { login: 'reporter' },
      created_at: daysAgo(20),
      labels: [{ name: 'needs-info' }, { name: 'duplicate' }, { name: 'P2' }],
    }
    const staleOnly = {
      number: 11,
      state: 'open',
      user: { login: 'reporter2' },
      created_at: daysAgo(20),
      labels: [{ name: 'needs-info' }, { name: 'P2' }],
    }
    const fetchImpl = async (url, init = {}) => {
      const method = init.method || 'GET'
      if (method !== 'GET') writes.push({ method, url })
      if (url.includes('/pulls?state=open')) return jsonResp([])
      if (url.includes('labels=duplicate')) return jsonResp([dualIssue])
      if (url.includes('labels=needs-info')) return jsonResp([dualIssue, staleOnly])
      if (url.includes('/issues/10/timeline')) return jsonResp([{ event: 'marked_as_duplicate', duplicate: { number: 99 } }])
      if (url.includes('/issues/99')) return jsonResp({ number: 99, state: 'closed', state_reason: 'completed' })
      if (url.includes('/events')) return jsonResp([{ event: 'labeled', label: { name: 'needs-info' }, created_at: daysAgo(10) }])
      if (url.includes('/comments')) return jsonResp([])
      return jsonResp({})
    }

    const res = await runIssueHousekeeping({
      repo: 'Fei-Craft/DS-Bot',
      token: 'fake',
      dryRun: true,
      maxActions: 1,
      now: NOW,
      fetchImpl,
    })

    assert.equal(writes.length, 0, 'dryRun must perform zero writes')
    assert.equal(res.actions.length, 1)
    assert.equal(res.actions[0].kind, 'duplicate')
    assert.equal(res.actions[0].issue, 10)
    assert.ok(res.skipped.some((s) => s.issue === 10 && s.reason === 'already-closed-as-duplicate'))
    assert.ok(res.skipped.some((s) => s.issue === 11 && s.reason === 'max-actions-reached'))
  })

  it('executes POST comment + PATCH not_planned when dryRun=false and skips 410 Gone canonical issues', async () => {
    const writes = []
    const dupCompleted = { number: 30, state: 'open', labels: [{ name: 'duplicate' }] }
    const dupGone = { number: 31, state: 'open', labels: [{ name: 'duplicate' }] }
    const fetchImpl = async (url, init = {}) => {
      const method = init.method || 'GET'
      if (method !== 'GET') writes.push({ method, url, body: init.body ? JSON.parse(init.body) : null })
      if (url.includes('/pulls?state=open')) return jsonResp([])
      if (url.includes('labels=duplicate')) return jsonResp([dupCompleted, dupGone])
      if (url.includes('labels=needs-info')) return jsonResp([])
      if (url.includes('/issues/30/timeline')) return jsonResp([{ event: 'marked_as_duplicate', duplicate: { number: 300 }, created_at: daysAgo(2) }])
      if (url.includes('/issues/31/timeline')) return jsonResp([{ event: 'marked_as_duplicate', duplicate: { number: 301 }, created_at: daysAgo(2) }])
      if (url.includes('/issues/300')) return jsonResp({ number: 300, state: 'closed', state_reason: 'completed' })
      if (url.includes('/issues/301')) return { ok: false, status: 410, headers: { get: () => '' }, text: async () => '<html>Gone</html>' }
      if (url.includes('/comments')) return jsonResp([])
      return jsonResp({})
    }

    const res = await runIssueHousekeeping({
      repo: 'Fei-Craft/DS-Bot',
      token: 'fake',
      dryRun: false,
      maxActions: 5,
      now: NOW,
      fetchImpl,
    })

    assert.equal(res.actions.length, 1)
    assert.equal(res.actions[0].issue, 30)
    assert.ok(res.skipped.some((s) => s.issue === 31 && s.reason === 'canonical-unresolved:#301'))
    assert.ok(writes.some((w) => w.method === 'POST' && w.url.endsWith('/issues/30/comments')))
    const patch = writes.find((w) => w.method === 'PATCH' && w.url.endsWith('/issues/30'))
    assert.deepEqual(patch?.body, { state: 'closed', state_reason: 'not_planned' })
  })

  it('rejects empty or invalid CLI numeric arguments fail-closed', async () => {
    const { spawnSync } = await import('node:child_process')
    const { fileURLToPath } = await import('node:url')
    const scriptPath = fileURLToPath(new URL('../../scripts/issue-housekeeping.mjs', import.meta.url))
    for (const badArgs of [['--max-actions', ''], ['--max-actions', '-1'], ['--warn-days', '0'], ['--close-days', 'abc']]) {
      const res = spawnSync(process.execPath, [scriptPath, ...badArgs], { encoding: 'utf8' })
      assert.notEqual(res.status, 0, `${badArgs.join(' ')} must fail closed`)
    }
  })
})
