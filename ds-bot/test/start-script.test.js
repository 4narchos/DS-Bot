import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import {
  checkNodeVersion,
  checkTempDirs,
  electronReady,
  isRestartPath,
  launchEnv,
  needsRuntime,
  parseLauncherArgs,
  planAppInstall,
  readStamp,
  sourceHash,
  syncPackageCopy,
  waitFirstBuild,
  watchTargets,
  writeStamp,
} from '../../scripts/start.mjs'

const read = (name) => readFileSync(new URL(`../../${name}`, import.meta.url), 'utf8')

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsbot-start-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function write(file, text) {
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, text)
}

test('parseLauncherArgs defaults to the repo .ds-bot-local and no flags', () => {
  const args = parseLauncherArgs([], '/repo')
  assert.deepEqual(args, { dataRoot: resolve('/repo', '.ds-bot-local'), prepareOnly: false, dev: false, help: false })
})

test('parseLauncherArgs resolves a relative data root against the repo, not the cwd', () => {
  assert.equal(parseLauncherArgs(['--data-root', 'my-data'], '/repo').dataRoot, resolve('/repo/my-data'))
  assert.equal(parseLauncherArgs(['--data-root', 'my-data'], '/elsewhere').dataRoot, resolve('/elsewhere/my-data'))
})

test('parseLauncherArgs keeps an absolute data root', () => {
  const absolute = resolve('/abs/data')
  assert.equal(parseLauncherArgs(['--data-root', absolute], '/repo').dataRoot, absolute)
})

test('parseLauncherArgs reads the flags', () => {
  assert.deepEqual(parseLauncherArgs(['--prepare-only', '--dev'], '/repo'), {
    dataRoot: resolve('/repo', '.ds-bot-local'),
    prepareOnly: true,
    dev: true,
    help: false,
  })
  assert.equal(parseLauncherArgs(['--help'], '/repo').help, true)
})

test('parseLauncherArgs rejects unknown options', () => {
  assert.throws(() => parseLauncherArgs(['--nope'], '/repo'))
  assert.throws(() => parseLauncherArgs(['positional'], '/repo'))
  assert.throws(() => parseLauncherArgs(['--data-root'], '/repo'))
})

test('checkNodeVersion requires Node.js 22.19.0', () => {
  assert.throws(() => checkNodeVersion('22.18.0'), /22\.19\.0/)
  assert.throws(() => checkNodeVersion('20.19.0'))
  assert.doesNotThrow(() => checkNodeVersion('22.19.0'))
  assert.doesNotThrow(() => checkNodeVersion('24.1.0'))
  assert.doesNotThrow(() => checkNodeVersion())
})

test('checkTempDirs is a no-op off Windows', () => {
  assert.doesNotThrow(() => checkTempDirs({ TEMP: 'Z:/missing' }, 'linux', () => false))
  assert.doesNotThrow(() => checkTempDirs({ TMP: 'Z:/missing' }, 'darwin', () => false))
})

test('checkTempDirs on Windows fails when TEMP or TMP names a missing directory', () => {
  assert.throws(() => checkTempDirs({ TEMP: 'Z:/missing', TMP: 'C:/temp' }, 'win32', (dir) => dir !== 'Z:/missing'), {
    message: "TEMP does not point to an existing directory: 'Z:/missing'. Fix TEMP or open a new terminal.",
  })
  assert.throws(() => checkTempDirs({ TEMP: 'C:/temp', TMP: 'Z:/gone' }, 'win32', (dir) => dir !== 'Z:/gone'), {
    message: "TMP does not point to an existing directory: 'Z:/gone'. Fix TMP or open a new terminal.",
  })
})

test('checkTempDirs on Windows accepts existing directories and unset variables', () => {
  assert.doesNotThrow(() => checkTempDirs({ TEMP: 'C:/temp', TMP: 'C:/temp' }, 'win32', () => true))
  assert.doesNotThrow(() => checkTempDirs({}, 'win32', () => false))
})

test('checkTempDirs on Windows rejects TEMP or TMP that names a regular file', t => {
  const dir = tempDir(t)
  const file = join(dir, 'not-a-dir')
  writeFileSync(file, 'x')
  assert.throws(() => checkTempDirs({ TEMP: file }, 'win32'), {
    message: `TEMP does not point to an existing directory: '${file}'. Fix TEMP or open a new terminal.`,
  })
  assert.doesNotThrow(() => checkTempDirs({ TEMP: dir }, 'win32'))
})

test('sourceHash does not depend on the order of the paths', t => {
  const dir = tempDir(t)
  write(join(dir, 'a.txt'), 'a')
  write(join(dir, 'sub/b.txt'), 'b')
  const one = sourceHash(dir, ['a.txt', 'sub/b.txt'])
  const two = sourceHash(dir, ['sub/b.txt', 'a.txt'])
  assert.match(one, /^[0-9a-f]{64}$/)
  assert.equal(one, two)
})

test('sourceHash normalizes Windows separators in the listed paths', t => {
  const dir = tempDir(t)
  write(join(dir, 'a.txt'), 'a')
  write(join(dir, 'sub/b.txt'), 'b')
  assert.equal(sourceHash(dir, ['sub\\b.txt', 'a.txt']), sourceHash(dir, ['sub/b.txt', 'a.txt']))
})

test('sourceHash changes when a file changes or a path is renamed', t => {
  const dir = tempDir(t)
  write(join(dir, 'a.txt'), 'a')
  write(join(dir, 'b.txt'), 'b')
  const before = sourceHash(dir, ['a.txt', 'b.txt'])
  write(join(dir, 'a.txt'), 'changed')
  const changed = sourceHash(dir, ['a.txt', 'b.txt'])
  assert.notEqual(before, changed)
  write(join(dir, 'a.txt'), 'a')
  assert.equal(sourceHash(dir, ['a.txt', 'b.txt']), before)
  write(join(dir, 'c.txt'), 'b')
  assert.notEqual(sourceHash(dir, ['a.txt', 'b.txt']), sourceHash(dir, ['a.txt', 'c.txt']))
})

test('readStamp returns {} when the stamp is missing or broken, and round-trips a written stamp', t => {
  const dir = tempDir(t)
  assert.deepEqual(readStamp(dir), {})
  writeStamp(dir, { deps: 'abc', copies: { 'ds-bot': 'def' } })
  assert.equal(existsSync(join(dir, 'node_modules/.source-launcher.json')), true)
  assert.deepEqual(readStamp(dir), { deps: 'abc', copies: { 'ds-bot': 'def' } })
  writeStamp(dir, { deps: 'abc' })
  assert.deepEqual(readStamp(dir), { deps: 'abc' })
})

function electronFixture(appDir, { version = '44.7.0', distVersion = version, binary = true, pathTxt = 'electron' } = {}) {
  write(join(appDir, 'node_modules/electron/package.json'), JSON.stringify({ name: 'electron', version }))
  if (pathTxt !== null) write(join(appDir, 'node_modules/electron/path.txt'), `${pathTxt}\n`)
  if (distVersion !== null) write(join(appDir, 'node_modules/electron/dist/version'), `v${distVersion}\n`)
  if (binary) write(join(appDir, 'node_modules/electron/dist', pathTxt ?? 'electron'), 'binary')
}

test('electronReady needs path.txt, a matching dist version and the binary', t => {
  const appDir = tempDir(t)
  electronFixture(appDir)
  assert.equal(electronReady(appDir), true)

  const noPathTxt = tempDir(t)
  electronFixture(noPathTxt, { pathTxt: null })
  assert.equal(electronReady(noPathTxt), false)

  const mismatch = tempDir(t)
  electronFixture(mismatch, { distVersion: '44.0.0' })
  assert.equal(electronReady(mismatch), false)

  const noBinary = tempDir(t)
  electronFixture(noBinary, { binary: false })
  assert.equal(electronReady(noBinary), false)

  const noVersion = tempDir(t)
  electronFixture(noVersion, { distVersion: null })
  assert.equal(electronReady(noVersion), false)
})

function appFixture(t, { deps = 'deps-1', copies = { 'ds-bot': 'copy-a', 'dsbot-engine': 'copy-b' }, electron = true } = {}) {
  const appDir = tempDir(t)
  writeStamp(appDir, { deps, copies })
  if (electron) write(join(appDir, 'node_modules/electron/package.json'), '{}')
  return appDir
}

test('planAppInstall installs when the dependency hash changed or Electron is missing', t => {
  const appDir = appFixture(t, { deps: 'old' })
  const copyHashes = { 'ds-bot': 'copy-a', 'dsbot-engine': 'copy-b' }
  assert.deepEqual(planAppInstall({ appDir, depsHash: 'new', copyHashes }), { install: true, sync: [] })
  assert.deepEqual(planAppInstall({ appDir, depsHash: 'old', copyHashes }), { install: false, sync: [] })

  const noElectron = appFixture(t, { electron: false })
  assert.deepEqual(planAppInstall({ appDir: noElectron, depsHash: 'deps-1', copyHashes }), { install: true, sync: [] })
})

test('planAppInstall syncs only the local packages whose files changed', t => {
  const appDir = appFixture(t)
  assert.deepEqual(planAppInstall({ appDir, depsHash: 'deps-1', copyHashes: { 'ds-bot': 'copy-changed', 'dsbot-engine': 'copy-b' } }), {
    install: false,
    sync: ['ds-bot'],
  })
  assert.deepEqual(planAppInstall({ appDir, depsHash: 'deps-1', copyHashes: { 'ds-bot': 'copy-a', 'dsbot-engine': 'copy-changed' } }), {
    install: false,
    sync: ['dsbot-engine'],
  })
  assert.deepEqual(planAppInstall({ appDir, depsHash: 'deps-1', copyHashes: { 'ds-bot': 'copy-a', 'dsbot-engine': 'copy-b' } }), {
    install: false,
    sync: [],
  })
})

test('planAppInstall syncs a local package npm left installed as a link', t => {
  const appDir = appFixture(t)
  const source = join(tempDir(t), 'engine-source')
  mkdirSync(source, { recursive: true })
  try {
    symlinkSync(source, join(appDir, 'node_modules/dsbot-engine'), 'junction')
  } catch {
    t.skip('symlinks unavailable on this Windows host')
    return
  }
  assert.deepEqual(planAppInstall({ appDir, depsHash: 'deps-1', copyHashes: { 'ds-bot': 'copy-a', 'dsbot-engine': 'copy-b' } }), {
    install: false,
    sync: ['dsbot-engine'],
  })
})

test('syncPackageCopy replaces a linked target with a real copy and leaves the link target alone', t => {
  const root = tempDir(t)
  const source = join(root, 'engine')
  const linkTarget = join(root, 'linked')
  const target = join(root, 'node_modules/dsbot-engine')
  write(join(source, 'index.js'), 'new index')
  write(join(linkTarget, 'index.js'), 'linked index')
  write(join(linkTarget, 'kept.js'), 'kept')
  mkdirSync(dirname(target), { recursive: true })
  try {
    symlinkSync(linkTarget, target, 'junction')
  } catch {
    t.skip('symlinks unavailable on this Windows host')
    return
  }

  syncPackageCopy(source, ['index.js'], target)

  assert.equal(lstatSync(target).isSymbolicLink(), false)
  assert.equal(readFileSync(join(target, 'index.js'), 'utf8'), 'new index')
  assert.equal(readFileSync(join(linkTarget, 'index.js'), 'utf8'), 'linked index')
  assert.equal(readFileSync(join(linkTarget, 'kept.js'), 'utf8'), 'kept')
})

test('syncPackageCopy removes stale files, keeps node_modules and copies nested files', t => {
  const source = join(tempDir(t), 'src')
  const target = join(tempDir(t), 'target')
  write(join(source, 'index.js'), 'new index')
  write(join(source, 'sub/nested.js'), 'nested')
  write(join(target, 'stale.txt'), 'old')
  write(join(target, 'old-dir/old.js'), 'old')
  write(join(target, 'index.js'), 'old index')
  write(join(target, 'node_modules/kept/package.json'), '{"name":"kept"}')

  syncPackageCopy(source, ['index.js', 'sub/nested.js'], target)

  assert.equal(readFileSync(join(target, 'index.js'), 'utf8'), 'new index')
  assert.equal(readFileSync(join(target, 'sub/nested.js'), 'utf8'), 'nested')
  assert.equal(existsSync(join(target, 'stale.txt')), false)
  assert.equal(existsSync(join(target, 'old-dir')), false)
  assert.equal(readFileSync(join(target, 'node_modules/kept/package.json'), 'utf8'), '{"name":"kept"}')
})

test('launchEnv sets the DS_BOT_* variables and removes ELECTRON_RUN_AS_NODE without touching the input', () => {
  const base = { PATH: '/bin', ELECTRON_RUN_AS_NODE: '1', DS_BOT_HOME: '/old' }
  const dataRoot = resolve('/data/root')
  const env = launchEnv(base, dataRoot)
  assert.notEqual(env, base)
  assert.equal(env.PATH, '/bin')
  assert.equal(env.DS_BOT_HOME, join(dataRoot, 'data'))
  assert.equal(env.DS_BOT_WORKSPACE, join(dataRoot, 'workspace'))
  assert.equal(env.DS_BOT_SHELL_DATA, join(dataRoot, 'shell'))
  assert.equal('ELECTRON_RUN_AS_NODE' in env, false)
  assert.deepEqual(base, { PATH: '/bin', ELECTRON_RUN_AS_NODE: '1', DS_BOT_HOME: '/old' })
})

test('needsRuntime is Linux only', () => {
  assert.equal(needsRuntime('linux'), true)
  assert.equal(needsRuntime('win32'), false)
  assert.equal(needsRuntime('darwin'), false)
})

test('isRestartPath picks host and Electron-main sources only', () => {
  for (const path of [
    'ds-bot/src/host/turns.js',
    'ds-bot/src/host/browser/gate.js',
    'ds-bot/src/shared/meta-tools.js',
    'ds-bot/src/deep-view/core.js',
    'ds-bot/src/office/index.js',
    'ds-bot/plugin.js',
    'ds-bot/index.js',
    'ds-bot/web-search.js',
    'ds-bot/web-fetch.js',
    'ds-bot/code-mode.js',
    'ds-bot/cordis.patch.yml',
    'ds-bot/package.json',
    'app/src/main.mjs',
    'app/engine/index.js',
  ]) assert.equal(isRestartPath(path), true, path)
  for (const path of [
    'ds-bot/src/client/ui/card.js',
    'app/ui/src/main.jsx',
    'ds-bot/src/shared/release-notes-generated.js',
    'app/node_modules/ds-bot/src/host/turns.js',
    'node_modules/foo/index.js',
    'ds-bot/src/host/node_modules/x.js',
    'README.md',
    'scripts/start.mjs',
    'app/package.json',
    '',
  ]) assert.equal(isRestartPath(path), false, path)
})

test('watchTargets watches the restart directories and ds-bot/ itself, skipping missing ones', t => {
  const repo = tempDir(t)
  for (const dir of ['ds-bot/src/host/browser', 'ds-bot/src/shared', 'app/src', 'app/engine', 'ds-bot/src/client']) mkdirSync(join(repo, dir), { recursive: true })
  const targets = watchTargets(repo)
  const byDir = Object.fromEntries(targets.map((target) => [relative(repo, target.dir).split(sep).join('/'), target.recursive]))
  assert.deepEqual(byDir, {
    'ds-bot/src/host': true,
    'ds-bot/src/shared': true,
    'app/src': true,
    'app/engine': true,
    'ds-bot': false,
  })
  assert.equal(targets.length, 5)
  assert.deepEqual(watchTargets(join(repo, 'missing-repo')), [])
})

test('waitFirstBuild resolves on BUNDLE_END and ignores later events', async () => {
  const watcher = new EventEmitter()
  const pending = waitFirstBuild(watcher)
  watcher.emit('event', { code: 'BUNDLE_START' })
  watcher.emit('event', { code: 'BUNDLE_END' })
  const result = await pending
  assert.equal(result.code, 'BUNDLE_END')
  assert.equal(watcher.listenerCount('event'), 0)
  // Later events must not settle or throw.
  watcher.emit('event', { code: 'ERROR', error: new Error('late') })
  watcher.emit('event', { code: 'END' })
})

test('waitFirstBuild accepts END as the first completion', async () => {
  const watcher = new EventEmitter()
  const pending = waitFirstBuild(watcher)
  watcher.emit('event', { code: 'END' })
  assert.equal((await pending).code, 'END')
})

test('waitFirstBuild rejects with the build error on the first ERROR', async () => {
  const watcher = new EventEmitter()
  const pending = waitFirstBuild(watcher)
  watcher.emit('event', { code: 'BUNDLE_START' })
  watcher.emit('event', { code: 'ERROR', error: new Error('bad config') })
  await assert.rejects(pending, /bad config/)
  assert.equal(watcher.listenerCount('event'), 0)
  watcher.emit('event', { code: 'BUNDLE_END' })
})

test('importing the launcher does not run main', () => {
  const result = spawnSync(process.execPath, [
    '--input-type=module', '-e',
    `const m = await import(${JSON.stringify(new URL('../../scripts/start.mjs', import.meta.url).href)}); console.log(typeof m.parseLauncherArgs, typeof m.REPO_ROOT)`,
  ], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /function .*string/)
})

test('start.cmd forwards to scripts\\start.mjs and pauses on failure', () => {
  const text = read('start.cmd')
  assert.match(text, /^@echo off\r\n/)
  assert.match(text, /setlocal/)
  assert.match(text, /node "%~dp0scripts\\start\.mjs" %\*/)
  assert.match(text, /if not "%code%"=="0" pause/)
  assert.match(text, /exit \/b %code%/)
  assert.match(text, /\r\n/)
})

test('start.sh and start.command forward to scripts/start.mjs', () => {
  const sh = read('start.sh')
  assert.match(sh, /^#!\/bin\/sh/)
  assert.match(sh, /exec node scripts\/start\.mjs "\$@"/)
  const command = read('start.command')
  assert.match(command, /^#!\/bin\/sh/)
  assert.match(command, /node scripts\/start\.mjs "\$@"/)
  assert.match(command, /Press Enter to close\.\.\./)
  assert.match(command, /read -r _/)
  assert.equal(command.includes('\r'), false)
})

test('start.ps1 stays a plain forwarder to scripts/start.mjs', () => {
  const script = read('start.ps1')
  const start = script.indexOf('param(')
  assert.notEqual(start, -1, 'start.ps1 has no param block')
  const end = script.indexOf(')', start)
  const parameters = script.slice(start, end)
  assert.doesNotMatch(script.slice(0, start), /\[CmdletBinding\(\)\]/, 'an advanced script evaluates defaults in the caller scope')
  assert.match(parameters, /\[string\]\$DataRoot\s*=\s*''/)
  assert.doesNotMatch(parameters, /\$PSScriptRoot/)
  assert.match(parameters, /\[switch\]\$PrepareOnly/)
  assert.match(parameters, /\[switch\]\$Dev/)
  assert.match(script, /'--data-root'/)
  assert.match(script, /'--prepare-only'/)
  assert.match(script, /'--dev'/)
  assert.match(script, /Join-Path \$PSScriptRoot 'scripts\/start\.mjs'/)
  assert.match(script, /exit \$LASTEXITCODE/)
})

const powershell = ['pwsh', 'powershell'].find(command => spawnSync(command, ['-NoProfile', '-Command', 'exit 0']).status === 0)
test('start.ps1 parses with PowerShell when available', { skip: powershell === undefined ? 'PowerShell is not installed' : false }, () => {
  const scriptPath = fileURLToPath(new URL('../../start.ps1', import.meta.url))
  const result = spawnSync(powershell, ['-NoProfile', '-Command', [
    '$tokens = $null',
    '$errors = $null',
    '[void][System.Management.Automation.Language.Parser]::ParseFile($env:START_PS1, [ref]$tokens, [ref]$errors)',
    'if ($errors.Count -gt 0) { $errors | ForEach-Object { Write-Error $_.Message }; exit 1 }',
  ].join('; ')], { env: { ...process.env, START_PS1: scriptPath }, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr || result.stdout)
})

test('the .gitattributes file pins the wrapper line endings', () => {
  const text = read('.gitattributes')
  assert.match(text, /^\*\.cmd text eol=crlf$/m)
  assert.match(text, /^\*\.command text eol=lf$/m)
})
