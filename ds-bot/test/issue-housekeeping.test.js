import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  STALE_MARKER,
  collectOpenPrReferencedIssues,
  evaluateDuplicateIssue,
  evaluateNeedsInfoIssue,
  extractCanonicalIssueNumbers,
  runIssueHousekeeping,
} from '../../scripts/issue-housekeeping.mjs'

const NOW = new Date('2026-12-18T00:00:00Z')
const daysAgo = (d) => new Date(NOW.getTime() - d * 24 * 60 * 60 * 1000).toISOString()

function jsonResp(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Map(),
    text: async () => JSON.stringify(payload),
  }
}

describe('issue-housekeeping', () => {
  it('warns inactive needs-info after 7 days, closes 7 days after warning, and resets on reply', () => {
    const baseIssue = {
      number: 100,
      state: 'open',
      created_at: daysAgo(20),
      labels: [{ name: 'bug' }, { name: 'P2' }, { name: 'needs-info' }],
    }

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

    // Warned 3 days ago, no reply -> skip (awaiting reply)
    assert.equal(
      evaluateNeedsInfoIssue({
        issue: baseIssue,
        events: [{ event: 'labeled', label: { name: 'needs-info' }, created_at: daysAgo(12) }],
        comments: [{ created_at: daysAgo(3), body: `${STALE_MARKER}\nreminder` }],
        now: NOW,
      }).action,
      'skip',
    )

    // Warned 8 days ago, no reply -> close
    assert.equal(
      evaluateNeedsInfoIssue({
        issue: baseIssue,
        events: [{ event: 'labeled', label: { name: 'needs-info' }, created_at: daysAgo(16) }],
        comments: [{ created_at: daysAgo(8), body: `${STALE_MARKER}\nreminder` }],
        now: NOW,
      }).action,
      'close',
    )

    // Warned 8 days ago, user replied 2 days ago -> skip (clock reset)
    assert.equal(
      evaluateNeedsInfoIssue({
        issue: baseIssue,
        events: [{ event: 'labeled', label: { name: 'needs-info' }, created_at: daysAgo(16) }],
        comments: [
          { created_at: daysAgo(8), body: `${STALE_MARKER}\nreminder` },
          { created_at: daysAgo(2), body: 'Here is my log file.' },
        ],
        now: NOW,
      }).action,
      'skip',
    )
  })

  it('protects P0, maintainer, needs-decision, upstream, and open-PR needs-info issues', () => {
    for (const label of ['P0', 'release-blocker', 'maintainer', 'needs-decision', 'upstream', 'do-not-close']) {
      const verdict = evaluateNeedsInfoIssue({
        issue: {
          number: 200,
          state: 'open',
          created_at: daysAgo(30),
          labels: [{ name: 'needs-info' }, { name: label }],
        },
        events: [{ event: 'labeled', label: { name: 'needs-info' }, created_at: daysAgo(30) }],
        now: NOW,
      })
      assert.equal(verdict.action, 'skip', `${label} must be protected`)
    }

    const withPr = evaluateNeedsInfoIssue({
      issue: {
        number: 201,
        state: 'open',
        created_at: daysAgo(30),
        labels: [{ name: 'needs-info' }, { name: 'P2' }],
      },
      events: [{ event: 'labeled', label: { name: 'needs-info' }, created_at: daysAgo(30) }],
      openPrReferencedIssues: new Set([201]),
      now: NOW,
    })
    assert.equal(withPr.action, 'skip')
    assert.equal(withPr.reason, 'has-open-pr')
  })

  it('closes duplicate issues only when canonical issue is closed/completed and no open PR references the duplicate', () => {
    const dupIssue = {
      number: 3923,
      state: 'open',
      body: 'Duplicate of #2647',
      labels: [{ name: 'bug' }, { name: 'duplicate' }],
    }
    const canonicals = extractCanonicalIssueNumbers({ issue: dupIssue })
    assert.deepEqual(canonicals, [2647])

    // Canonical closed as completed, no open PR -> close
    const okClose = evaluateDuplicateIssue({
      issue: dupIssue,
      canonicalNumbers: canonicals,
      canonicalIssuesByNum: new Map([[2647, { number: 2647, state: 'closed', state_reason: 'completed' }]]),
      openPrReferencedIssues: new Set(),
    })
    assert.equal(okClose.action, 'close')

    // Duplicate has an active open PR (like #3923 -> PR #3938) -> skip!
    const blockedByPr = evaluateDuplicateIssue({
      issue: dupIssue,
      canonicalNumbers: canonicals,
      canonicalIssuesByNum: new Map([[2647, { number: 2647, state: 'closed', state_reason: 'completed' }]]),
      openPrReferencedIssues: collectOpenPrReferencedIssues([{ number: 3938, title: 'fix #3923', body: 'Fixes #3923' }]),
    })
    assert.equal(blockedByPr.action, 'skip')
    assert.equal(blockedByPr.reason, 'has-open-pr')

    // Canonical closed as not_planned or still open -> skip!
    const notCompleted = evaluateDuplicateIssue({
      issue: dupIssue,
      canonicalNumbers: canonicals,
      canonicalIssuesByNum: new Map([[2647, { number: 2647, state: 'closed', state_reason: 'not_planned' }]]),
      openPrReferencedIssues: new Set(),
    })
    assert.equal(notCompleted.action, 'skip')
  })

  it('respects dryRun and maxActions budget in runIssueHousekeeping', async () => {
    const writes = []
    const fetchImpl = async (url, init = {}) => {
      const method = init.method || 'GET'
      if (method !== 'GET') writes.push({ method, url })
      if (url.includes('/pulls?state=open')) return jsonResp([])
      if (url.includes('labels=needs-info')) {
        return jsonResp([
          { number: 10, state: 'open', created_at: daysAgo(20), labels: [{ name: 'needs-info' }, { name: 'P2' }] },
          { number: 11, state: 'open', created_at: daysAgo(20), labels: [{ name: 'needs-info' }, { name: 'P2' }] },
        ])
      }
      if (url.includes('labels=duplicate')) return jsonResp([])
      if (url.includes('/events')) {
        return jsonResp([{ event: 'labeled', label: { name: 'needs-info' }, created_at: daysAgo(10) }])
      }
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
    assert.equal(res.actions.length, 1, 'maxActions=1 must cap planned actions')
    assert.ok(res.skipped.some((s) => s.issue === 11 && s.reason === 'max-actions-reached'))
  })
})
