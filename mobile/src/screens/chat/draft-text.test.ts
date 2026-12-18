import assert from 'node:assert/strict'
import test from 'node:test'
import {
  clearDraftTextIfUnchanged,
  draftSnapshotOf,
  draftTextOf,
  draftVersionOf,
  keepDraftText,
  subscribeDraftText,
} from './draft-text.ts'

test('each chat keeps its own unsent composer text', () => {
  const chief = 'computer-a:bot:chief'
  const coder = 'computer-a:bot:coder'
  const otherChief = 'computer-b:bot:chief'
  const draft = '  First line\nSecond line '

  keepDraftText(chief, draft)
  assert.equal(draftTextOf(coder), '')
  assert.equal(draftTextOf(otherChief), '')
  keepDraftText(coder, 'Coder draft')
  assert.equal(draftTextOf(chief), draft)

  keepDraftText(chief, '')
  assert.equal(draftTextOf(chief), '')
  assert.equal(draftTextOf(coder), 'Coder draft')
})

test('clearDraftTextIfUnchanged notifies a remounted composer for the same chatKey only when untouched', () => {
  const key = 'computer-a:bot:side-remount'
  const submitted = '/side status?'
  const submittedVersion = keepDraftText(key, submitted)

  // Simulate switching away and back: a freshly mounted composer reads the snapshot and subscribes.
  let mountedText = draftSnapshotOf(key).text
  let mountedVersion = draftSnapshotOf(key).version
  const unsubscribe = subscribeDraftText(key, (snapshot, expectedText) => {
    if (snapshot.version === mountedVersion) return
    if (expectedText !== undefined && mountedText !== expectedText) return
    mountedText = snapshot.text
    mountedVersion = snapshot.version
  })

  // Delayed /side response clears the persisted cache AND notifies the remounted composer.
  assert.equal(clearDraftTextIfUnchanged(key, submitted, submittedVersion), true)
  assert.equal(draftTextOf(key), '')
  assert.equal(mountedText, '')
  assert.equal(mountedVersion, draftVersionOf(key))
  unsubscribe()
})

test('clearDraftTextIfUnchanged preserves subsequent edits after switching back, even if re-typed identically', () => {
  const key = 'computer-a:bot:side-edited'
  const submitted = '/side check tests'
  const submittedVersion = keepDraftText(key, submitted)

  let notifications = 0
  const unsubscribe = subscribeDraftText(key, () => { notifications += 1 })

  // User switches back and edits the draft.
  keepDraftText(key, 'new message')
  assert.equal(notifications, 1)
  assert.equal(clearDraftTextIfUnchanged(key, submitted, submittedVersion), false)
  assert.equal(draftTextOf(key), 'new message')
  assert.equal(notifications, 1)

  // Even if the user types the exact same text again, the version moved on so the stale /side does not clear it.
  keepDraftText(key, submitted)
  assert.equal(notifications, 2)
  assert.equal(clearDraftTextIfUnchanged(key, submitted, submittedVersion), false)
  assert.equal(draftTextOf(key), submitted)
  assert.equal(notifications, 2)

  unsubscribe()
  keepDraftText(key, '')
})
