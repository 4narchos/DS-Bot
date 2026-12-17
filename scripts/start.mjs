#!/usr/bin/env node
// Cross-platform source launcher for DS Bot (Windows, macOS, Linux).
//
//   node scripts/start.mjs [--data-root <dir>] [--prepare-only] [--dev]
//
// start.cmd, start.command, start.sh and start.ps1 forward to this file.
// Node builtins only: it runs before any dependency is installed.
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, watch, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const MIN_NODE = [22, 19, 0]
const STAMP = 'node_modules/.source-launcher.json'
const ELECTRON_REQUIRED = 'node_modules/electron/package.json'
const PLUGIN_REQUIRED = 'node_modules/esbuild/package.json'
const LINK_REQUIRED = 'node_modules/@noble/curves/package.json'
const NPM_CI = ['ci', '--include=dev', '--no-fund', '--no-audit']
const MANIFESTS = ['package.json', 'package-lock.json', '.npmrc']
// Plugin files (its package.json `files` list) that need a relaunch, plus the manifest itself.
const RESTART_FILES = new Set([
  'ds-bot/plugin.js', 'ds-bot/index.js', 'ds-bot/web-search.js', 'ds-bot/web-fetch.js', 'ds-bot/code-mode.js',
  'ds-bot/cordis.patch.yml', 'ds-bot/package.json',
])
const RESTART_DIRS = [
  'ds-bot/src/host/', 'ds-bot/src/shared/', 'ds-bot/src/deep-view/', 'ds-bot/src/office/', 'app/src/', 'app/engine/',
]
// Written by `npm run build` in ds-bot; not a host change.
const GENERATED = new Set(['ds-bot/src/shared/release-notes-generated.js'])
// The local packages the app installs as copies (install-links), as [name, repo-relative directory].
const LOCAL_PACKAGES = [['ds-bot', 'ds-bot'], ['dsbot-engine', 'app/engine']]

const log = (message) => console.log(`[ds-bot] ${message}`)
const warn = (message) => console.warn(`[ds-bot] ${message}`)
const toPosix = (path) => path.split(sep).join('/')
const sha256 = (data) => createHash('sha256').update(data).digest('hex')

const USAGE = `Usage: node scripts/start.mjs [options]

Options:
  --data-root <dir>   Persistent data root (default: <repo>/.ds-bot-local; a relative path resolves against the repository root)
  --prepare-only      Install dependencies, build the plugin and the app window and verify Electron, then exit
  --dev               Rebuild the app window on save (Ctrl+R in the DS Bot window loads it); quit DS Bot from the tray after a host change to restart it; Ctrl+C stops the launcher
  --help              Show this help

Wrappers in the repository root:
  start.cmd           Windows (double-click or terminal)
  start.command       macOS (double-click in Finder)
  start.sh            Linux and other POSIX terminals
  start.ps1           PowerShell forwarder: .\\start.ps1 -DataRoot <dir> -PrepareOnly -Dev`

export function parseLauncherArgs(argv, repo = REPO_ROOT) {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    options: {
      'data-root': { type: 'string' },
      'prepare-only': { type: 'boolean', default: false },
      dev: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  })
  return {
    dataRoot: resolve(repo, values['data-root'] ?? '.ds-bot-local'),
    prepareOnly: values['prepare-only'],
    dev: values.dev,
    help: values.help,
  }
}

export function checkNodeVersion(version = process.versions.node) {
  const parts = String(version).split('.').map(Number)
  if (parts.length < 3 || parts.some(Number.isNaN)) throw new Error(`Cannot read the Node.js version '${version}'.`)
  for (let i = 0; i < MIN_NODE.length; i += 1) {
    if (parts[i] > MIN_NODE[i]) return
    if (parts[i] < MIN_NODE[i]) throw new Error(`Node.js ${MIN_NODE.join('.')} or later is required (found ${version}). Install a newer Node.js and run again.`)
  }
}

const isDirectory = (path) => {
  try { return statSync(path).isDirectory() } catch { return false }
}

// cmd.exe, which npm runs through on Windows, hangs silently when TEMP or TMP names a missing directory.
export function checkTempDirs(env = process.env, platform = process.platform, isDirectoryAt = isDirectory) {
  if (platform !== 'win32') return
  for (const name of ['TEMP', 'TMP']) {
    const value = env[name]
    if (value === undefined || value === '') continue
    let ok = false
    try { ok = Boolean(isDirectoryAt(value)) } catch { ok = false }
    if (!ok) throw new Error(`${name} does not point to an existing directory: '${value}'. Fix ${name} or open a new terminal.`)
  }
}

// Hash of the listed files (paths relative to `root`), each line "<posix path> <sha256 of file>",
// sorted by path. Paths keep their case so the value is the same on every platform.
export function sourceHash(root, relativePaths) {
  const lines = relativePaths.map((rel) => {
    const posix = String(rel).replace(/\\/g, '/')
    return `${posix} ${sha256(readFileSync(resolve(root, posix)))}`
  })
  lines.sort((a, b) => {
    const left = a.slice(0, a.indexOf(' '))
    const right = b.slice(0, b.indexOf(' '))
    return left < right ? -1 : left > right ? 1 : 0
  })
  return sha256(lines.join('\n'))
}

export function readStamp(dir) {
  try {
    const parsed = JSON.parse(readFileSync(join(dir, STAMP), 'utf8'))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

export function writeStamp(dir, value) {
  const path = join(dir, STAMP)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`)
}

// The Electron binary: node_modules/electron/dist/<contents of path.txt>; null without path.txt.
export function electronBinaryPath(appDir) {
  try {
    const name = readFileSync(join(appDir, 'node_modules/electron/path.txt'), 'utf8').trim()
    return name ? join(appDir, 'node_modules/electron/dist', name) : null
  } catch {
    return null
  }
}

export function electronReady(appDir) {
  const binary = electronBinaryPath(appDir)
  if (!binary || !existsSync(binary)) return false
  try {
    const electronDir = join(appDir, 'node_modules/electron')
    const wanted = JSON.parse(readFileSync(join(electronDir, 'package.json'), 'utf8')).version
    const have = readFileSync(join(electronDir, 'dist/version'), 'utf8').trim().replace(/^v/, '')
    return Boolean(wanted) && have === wanted
  } catch {
    return false
  }
}

export function planAppInstall({ appDir, depsHash, copyHashes }) {
  const stamp = readStamp(appDir)
  if (stamp.deps !== depsHash || !existsSync(join(appDir, ELECTRON_REQUIRED))) return { install: true, sync: [] }
  const copies = stamp.copies !== null && typeof stamp.copies === 'object' ? stamp.copies : {}
  const sync = Object.keys(copyHashes).filter((name) => copies[name] !== copyHashes[name]
    || isLink(join(appDir, 'node_modules', name)))
  return { install: false, sync }
}

// Whether a path is a symlink or junction. npm may leave a file: dependency as a link
// (a Windows junction included) even with install-links; writing through one would edit
// the source checkout and delete the files it points at.
export function isLink(path) {
  try {
    return lstatSync(path).isSymbolicLink()
  } catch {
    return false
  }
}

// Refreshes the installed copy of a local package: removes everything but node_modules (npm
// may have nested conflicting dependencies there), then copies npm's file list, structure kept.
export function syncPackageCopy(sourceDir, files, targetDir) {
  if (isLink(targetDir)) rmSync(targetDir, { recursive: true, force: true })
  mkdirSync(targetDir, { recursive: true })
  for (const entry of readdirSync(targetDir)) {
    if (entry === 'node_modules') continue
    rmSync(join(targetDir, entry), { recursive: true, force: true })
  }
  for (const file of files) {
    const segments = String(file).replace(/\\/g, '/').split('/')
    const destination = join(targetDir, ...segments)
    mkdirSync(dirname(destination), { recursive: true })
    copyFileSync(join(sourceDir, ...segments), destination)
  }
}

export function launchEnv(baseEnv, dataRoot) {
  const env = { ...baseEnv }
  env.DS_BOT_HOME = join(dataRoot, 'data')
  env.DS_BOT_WORKSPACE = join(dataRoot, 'workspace')
  env.DS_BOT_SHELL_DATA = join(dataRoot, 'shell')
  delete env.ELECTRON_RUN_AS_NODE
  return env
}

export function needsRuntime(platform) {
  return platform === 'linux'
}

export function isRestartPath(repoRelativePosixPath) {
  const path = String(repoRelativePosixPath).replace(/\\/g, '/')
  if (path === '' || path.startsWith('/') || path.split('/').includes('node_modules')) return false
  if (GENERATED.has(path)) return false
  if (RESTART_FILES.has(path)) return true
  return RESTART_DIRS.some((dir) => path.startsWith(dir))
}

// Directories --dev watches: the restart directories (recursive) and ds-bot/ for the root
// files in RESTART_FILES (non-recursive). A recursive watch of the whole repository would
// add an inotify watch for every directory, node_modules trees included.
export function watchTargets(repo = REPO_ROOT) {
  const targets = []
  for (const dir of RESTART_DIRS) {
    const path = join(repo, ...dir.split('/').filter(Boolean))
    try {
      if (statSync(path).isDirectory()) targets.push({ dir: path, recursive: true })
    } catch { /* absent in this checkout */ }
  }
  const dsBot = join(repo, 'ds-bot')
  try {
    if (statSync(dsBot).isDirectory()) targets.push({ dir: dsBot, recursive: false })
  } catch { /* absent */ }
  return targets
}

// Vite 8 build() with build.watch returns its rolldown watcher at once, before the first
// bundle is written (and while emptyOutDir may have just cleared the output directory).
// Resolves on the first BUNDLE_END or END, rejects on the first ERROR; ignores later events.
export function waitFirstBuild(watcher) {
  return new Promise((resolveBuild, rejectBuild) => {
    const onEvent = (event) => {
      if (event?.code === 'BUNDLE_END' || event?.code === 'END') {
        watcher.off?.('event', onEvent)
        resolveBuild(event)
      } else if (event?.code === 'ERROR') {
        watcher.off?.('event', onEvent)
        rejectBuild(event.error instanceof Error ? event.error : new Error(String(event.error ?? 'UI build failed')))
      }
    }
    watcher.on('event', onEvent)
  })
}

// npm runs through a shell on Windows: Node refuses to spawn npm.cmd otherwise. The arguments
// are fixed literals joined into the command, so nothing reaches the shell unescaped.
const npmCommand = (args) => {
  const line = ['npm', ...args].join(' ')
  return process.platform === 'win32' ? [line, []] : ['npm', args]
}

const runNpm = (args, cwd, { env = process.env, capture = false } = {}) => {
  const [command, commandArgs] = npmCommand(args)
  const result = spawnSync(command, commandArgs, {
    cwd,
    env,
    stdio: capture ? 'pipe' : 'inherit',
    encoding: capture ? 'utf8' : undefined,
    shell: process.platform === 'win32',
    maxBuffer: 256 * 1024 * 1024,
  })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`npm ${args.join(' ')} failed (exit ${result.status})`)
  return result.stdout ?? ''
}

const present = (dir, names) => names.filter((name) => existsSync(join(dir, name)))

function installIfChanged(dir, label, requiredFile, hash) {
  const stamp = readStamp(dir)
  if (stamp.deps === hash && existsSync(join(dir, requiredFile))) {
    log(`Dependencies ready: ${label}`)
    return
  }
  log(`Installing dependencies: ${label}`)
  runNpm(NPM_CI, dir)
  if (!existsSync(join(dir, requiredFile))) throw new Error(`Installation is incomplete: ${join(dir, requiredFile)}`)
  writeStamp(dir, { ...stamp, deps: hash })
}

// npm prints its own lines before the JSON report, so start at the first bracket.
function packFileList(dir) {
  const output = runNpm(['pack', '--dry-run', '--json', '--ignore-scripts'], dir, { capture: true })
  const start = output.indexOf('[')
  const report = start === -1 ? null : JSON.parse(output.slice(start))
  const files = (Array.isArray(report) ? report[0] : report)?.files
  if (!Array.isArray(files) || files.length === 0) throw new Error(`npm did not return the package file list of ${dir}`)
  return files.map((file) => file.path)
}

// Workspaces labeled Low Mandatory Level pass that label onto extracted binaries and DLLs;
// Windows then starts electron.exe at Low Integrity (failing user32.dll delay-load with
// ERROR_DLL_INIT_FAILED) and blocks sandboxed renderer/GPU processes from loading sibling
// DLLs such as ffmpeg.dll with ERROR_ACCESS_DENIED. Best effort: failures only warn.
function ensureMediumIntegrity(dir) {
  let ok = false
  try {
    const result = spawnSync('icacls', [dir, '/setintegritylevel', 'Medium', '/T', '/Q'], { stdio: 'ignore' })
    ok = !result.error && result.status === 0
  } catch {
    ok = false
  }
  if (!ok) warn(`Could not set Medium integrity level on ${dir}; Electron may fail to start under Low Mandatory Level.`)
}

function ensureElectron(appDir) {
  if (electronReady(appDir)) return
  const electronDir = join(appDir, 'node_modules/electron')
  rmSync(join(electronDir, 'dist'), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  rmSync(join(electronDir, 'path.txt'), { force: true })
  if (!existsSync(join(electronDir, 'install.js'))) throw new Error(`Electron is not installed in ${electronDir}; run the launcher again.`)
  log('Downloading the Electron runtime...')
  const result = spawnSync(process.execPath, [join(electronDir, 'install.js')], { cwd: appDir, stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`Electron download failed (exit ${result.status})`)
  if (!electronReady(appDir)) throw new Error('Electron executable is still missing.')
}

function prepare({ dataRoot }) {
  checkNodeVersion(process.versions.node)
  checkTempDirs(process.env, process.platform)
  log(`Node.js ${process.versions.node}`)
  const dsBotDir = join(REPO_ROOT, 'ds-bot')
  const linkDir = join(REPO_ROOT, 'link')
  const appDir = join(REPO_ROOT, 'app')

  installIfChanged(dsBotDir, 'ds-bot', PLUGIN_REQUIRED, sourceHash(dsBotDir, present(dsBotDir, MANIFESTS)))
  installIfChanged(linkDir, 'link', LINK_REQUIRED, sourceHash(linkDir, present(linkDir, MANIFESTS)))

  log('Building the plugin from this checkout...')
  runNpm(['run', 'build'], dsBotDir)

  // The app installs ds-bot and dsbot-engine as copies (install-links). The manifests of
  // the app and both packages, and npm's file list of each package, decide between npm ci
  // and syncing only the changed copy.
  const depsHash = sourceHash(appDir, [
    ...present(appDir, MANIFESTS).map((name) => `./${name}`),
    ...LOCAL_PACKAGES.map(([, dir]) => `./${toPosix(relative(appDir, join(REPO_ROOT, dir)))}/package.json`),
  ])
  const copyHashes = {}
  for (const [name, dir] of LOCAL_PACKAGES) copyHashes[name] = sourceHash(join(REPO_ROOT, dir), packFileList(join(REPO_ROOT, dir)))
  const plan = planAppInstall({ appDir, depsHash, copyHashes })
  const stamp = readStamp(appDir)
  if (plan.install) {
    log('Installing dependencies: app')
    runNpm(NPM_CI, appDir)
    if (!existsSync(join(appDir, ELECTRON_REQUIRED))) throw new Error(`Installation is incomplete: ${join(appDir, ELECTRON_REQUIRED)}`)
    writeStamp(appDir, { ...stamp, deps: depsHash, copies: copyHashes })
  } else {
    log('Dependencies ready: app')
    if (plan.sync.length > 0) {
      const copies = { ...(stamp.copies ?? {}) }
      for (const name of plan.sync) {
        const dir = join(REPO_ROOT, LOCAL_PACKAGES.find(([packageName]) => packageName === name)[1])
        syncPackageCopy(dir, packFileList(dir), join(appDir, 'node_modules', name))
        copies[name] = copyHashes[name]
        log(`Synced ${name} into app/node_modules`)
      }
      writeStamp(appDir, { ...stamp, copies })
    }
  }

  ensureElectron(appDir)
  if (process.platform === 'win32') ensureMediumIntegrity(join(appDir, 'node_modules/electron/dist'))
  const env = launchEnv(process.env, dataRoot)
  // mandatory on Linux (the Host runs this Node so sharp's libvips stays out of Electron);
  // on Windows and macOS the payload is optional for source runs, so it is not fetched here.
  if (needsRuntime(process.platform)) runNpm(['run', 'runtime'], appDir, { env })
  for (const name of ['DS_BOT_HOME', 'DS_BOT_WORKSPACE', 'DS_BOT_SHELL_DATA']) mkdirSync(env[name], { recursive: true })
  log(`Persistent data: ${dataRoot}`)
  return env
}

// Vite is ESM; its entry is exports["."].import in node_modules/vite/package.json.
async function loadVite(appDir) {
  const manifest = JSON.parse(readFileSync(join(appDir, 'node_modules/vite/package.json'), 'utf8'))
  const dot = manifest.exports?.['.']
  const entry = (typeof dot === 'string' ? dot : dot?.import ?? dot?.default) ?? manifest.module ?? manifest.main
  return import(pathToFileURL(join(appDir, 'node_modules/vite', entry)).href)
}

// How long after prepare() returns to ignore watcher events: its own writes (plugin build,
// copy sync) and the file system's delayed notifications must not look like a host change.
const PREPARE_SETTLE_MS = 1000

// --dev: Vite watches the window build (app/ui/src and ds-bot/src/client), Electron runs
// directly, and file watchers over the restart paths flag host changes. The restart happens
// on Electron exit, never while it runs: the live Host could otherwise import a mix of old
// and new files. Watchers are created once and survive restarts.
async function runDev({ dataRoot }) {
  const appDir = join(REPO_ROOT, 'app')
  let env = prepare({ dataRoot })
  const { build } = await loadVite(appDir)
  // The config resolves its root against process.cwd(); the app directory is where it lives.
  process.chdir(appDir)

  let restartPending = false
  let ignoreUntil = 0
  let settleToken = 0
  let stopping = false
  let stopCode = 0
  let child = null
  let server = null
  let stopResolve
  const stopped = new Promise((resolveStop) => { stopResolve = resolveStop })
  const fileWatchers = []

  const closeWatchers = async () => {
    for (const watcher of fileWatchers.splice(0)) watcher.close()
    try { await server?.close() } catch { /* already closed */ }
    server = null
  }
  const stop = (code) => {
    if (stopping) return
    stopping = true
    stopCode = code
    if (child && child.exitCode === null) child.kill()
    closeWatchers().finally(() => stopResolve(stopCode))
  }
  process.once('SIGINT', () => stop(0))
  process.once('SIGTERM', () => stop(0))

  // prepare() rebuilds the plugin and syncs the copies; the watcher events for those writes
  // can arrive after prepare() returns. Ignore them for a moment, then clear the flag.
  const settle = () => {
    ignoreUntil = Date.now() + PREPARE_SETTLE_MS
    const token = (settleToken += 1)
    setTimeout(() => {
      if (token === settleToken) restartPending = false
    }, PREPARE_SETTLE_MS).unref?.()
  }
  const onWatchEvent = (base, filename) => {
    if (!filename) return
    const path = toPosix(relative(REPO_ROOT, join(base, String(filename))))
    if (!isRestartPath(path)) return
    if (Date.now() < ignoreUntil) return
    if (!restartPending) {
      log('Host code changed. Quit DS Bot from the tray to restart with it; the launcher reopens it. Press Ctrl+C here to stop.')
    }
    restartPending = true
  }
  for (const target of watchTargets(REPO_ROOT)) {
    const watcher = watch(target.dir, { recursive: target.recursive }, (_event, filename) => onWatchEvent(target.dir, filename))
    watcher.on('error', (error) => warn(`File watcher error: ${error.message}`))
    fileWatchers.push(watcher)
  }
  settle()

  // build() resolves with the watcher before the first bundle exists; wait for it.
  // emptyOutDir stays off: emptying ui/dist on every rebuild would leave a starting or
  // reloading window without index.html; stale hashed assets go at the next normal build.
  server = await build({ configFile: join(appDir, 'vite.config.js'), build: { watch: {}, emptyOutDir: false }, logLevel: 'warn' })
  try {
    await waitFirstBuild(server)
  } catch (error) {
    await closeWatchers()
    throw error
  }
  log('UI built. Saves in app/ui/src and ds-bot/src/client rebuild it; press Ctrl+R in the DS Bot window to load it.')
  server.on('event', (event) => {
    if (event?.code === 'ERROR') warn(`UI build failed: ${event.error?.message ?? event.error}`)
    else if (event?.code === 'BUNDLE_END' || event?.code === 'END') log('UI rebuilt; press Ctrl+R in the DS Bot window.')
  })

  for (;;) {
    if (stopping) break
    const binary = electronBinaryPath(appDir)
    if (!binary) throw new Error('Electron is not installed; run the launcher with --prepare-only first.')
    log('DS Bot is running. Quit it from the tray to reopen it after preparing changes; Ctrl+C here stops the launcher.')
    const exit = await Promise.race([new Promise((resolveExit) => {
      child = spawn(binary, ['.'], { cwd: appDir, env: { ...env }, stdio: 'inherit' })
      child.on('error', (error) => {
        warn(error.message)
        resolveExit(1)
      })
      child.on('exit', (code, signal) => resolveExit(signal ? 1 : code ?? 0))
    }), stopped])
    child = null
    if (stopping) break
    if (!restartPending) {
      await closeWatchers()
      return exit
    }
    log('Restarting DS Bot after host changes...')
    env = { ...prepare({ dataRoot }) }
    settle()
  }
  await closeWatchers()
  return stopCode
}

async function main() {
  const args = parseLauncherArgs(process.argv.slice(2))
  if (args.help) {
    console.log(USAGE)
    return
  }
  if (args.dev) {
    process.exitCode = await runDev(args)
    return
  }
  const env = prepare(args)
  if (args.prepareOnly) {
    log('Ready. Run the launcher again to open DS Bot.')
    return
  }
  log('Starting DS Bot. Configure model providers in Settings; close the window to stop.')
  runNpm(['start'], join(REPO_ROOT, 'app'), { env })
}

const invokedDirectly = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  main().catch((error) => {
    console.error(`[ds-bot] ${error?.message ?? error}`)
    process.exit(1)
  })
}
