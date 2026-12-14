import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { app, paths, state } from './helpers/fake-electron.mjs'
import { startApp, waitFor, window } from './helpers/app-harness.mjs'
import { installHooks } from './helpers/register.mjs'

await installHooks()

test('fresh update-handoff.json marker retries single-instance lock even without --updated flag', async () => {
  process.env.DS_BOT_LOCK_WAIT_MS = '2000'
  process.env.DS_BOT_LOCK_RETRY_MS = '10'

  const markerPath = join(paths.userData, 'update-handoff.json')
  writeFileSync(markerPath, JSON.stringify({ pid: process.pid + 1, at: Date.now(), reason: 'relaunch' }))

  let attempts = 0
  app.requestSingleInstanceLock = () => {
    attempts += 1
    return attempts >= 3
  }

  await startApp()

  await waitFor(() => window() !== undefined, 'open the window after marker-triggered lock retry')
  await waitFor(() => state.tray !== undefined, 'build the tray')

  assert.equal(attempts, 3)
  assert.equal(state.exits.length, 0)
  assert.equal(existsSync(markerPath), false, 'must clear marker once lock is acquired')

  app.quit()
  await waitFor(() => state.tray.destroyed === true, 'dispose the tray')

  const mainLog = readFileSync(join(paths.userData, 'logs', 'main.log'), 'utf8')
  assert.match(mainLog, /acquired single-instance lock after 3 attempts.*handoff=marker:relaunch/u)
})
