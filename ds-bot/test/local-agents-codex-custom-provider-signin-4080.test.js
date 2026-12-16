import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ENGINES, signedInFor } from '../src/host/local-agents/engines.js'
import { probeSignIn } from '../src/host/local-agents/discover.js'

const CUSTOM_TOML = `model_provider = "magpie"

[model_providers.magpie]
name = "Magpie"
base_url = "http://127.0.0.1:3425/v1"
`

// A real executable that behaves like `codex login status`: signed out prints
// "Not logged in" and exits 1; signed in prints the ChatGPT line and exits 0.
function makeCodexStatusStub(root, { loggedIn = false } = {}) {
  const file = join(root, loggedIn ? 'codex-status-in.mjs' : 'codex-status-out.mjs')
  const status = loggedIn
    ? "console.log('Logged in using ChatGPT')\n  process.exit(0)"
    : "console.log('Not logged in')\n  process.exit(1)"
  writeFileSync(file, `#!/usr/bin/env node
const args = process.argv.slice(2)
if (args.length === 2 && args[0] === 'login' && args[1] === 'status') {
  ${status}
}
console.error('unexpected codex arguments: ' + args.join(' '))
process.exit(2)
`)
  chmodSync(file, 0o755)
  if (process.platform === 'win32') {
    const cmd = `${file}.cmd`
    writeFileSync(cmd, `@ECHO off\r\n"${process.execPath}" "${file}" %*\r\n`)
    return cmd
  }
  return file
}

function makeRoot(t, prefix = 'dsb-codex-provider-') {
  const root = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function writeConfig(dir, text) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'config.toml'), text)
}

async function probeWithHomeConfig(t, configText, { codexHome = '', loggedIn = false } = {}) {
  const root = makeRoot(t)
  const home = join(root, 'home')
  mkdirSync(home, { recursive: true })
  if (configText !== undefined) writeConfig(join(home, '.codex'), configText)
  const codex = makeCodexStatusStub(root, { loggedIn })
  const signedIn = await probeSignIn(codex, signedInFor(ENGINES['local-codex-cli'], codex), {
    home,
    env: { ...process.env, CODEX_HOME: codexHome },
  })
  return { root, home, signedIn }
}

async function probeIsolatedProfile(t, { profileConfig, globalConfig, codexHome } = {}) {
  const root = makeRoot(t, 'dsb-codex-profile-')
  const home = join(root, 'home')
  mkdirSync(home, { recursive: true })
  if (globalConfig !== undefined) writeConfig(join(home, '.codex'), globalConfig)
  const profileDir = join(root, 'profile-codex')
  if (profileConfig !== undefined) writeConfig(profileDir, profileConfig)
  const codex = makeCodexStatusStub(root)
  const signedIn = await probeSignIn(codex, signedInFor(ENGINES['local-codex-cli'], codex), {
    home,
    extraEnv: { CODEX_HOME: codexHome ?? profileDir },
    isolated: true,
  })
  return signedIn
}

test('Codex CLI with a custom model_provider is not reported as signed out (#4080)', async (t) => {
  const { home, signedIn } = await probeWithHomeConfig(t, CUSTOM_TOML)
  assert.equal(existsSync(join(home, '.codex', 'auth.json')), false)
  assert.equal(
    signedIn,
    null,
    'a custom model_provider does not use OpenAI account login, so the status command must not report the CLI as signed out',
  )
})

test('Codex CLI without a custom model_provider stays signed out when the status command says so (#4080)', async (t) => {
  const { home, signedIn } = await probeWithHomeConfig(t, undefined)
  assert.equal(existsSync(join(home, '.codex', 'auth.json')), false)
  assert.equal(signedIn, false)
})

test('a custom provider that still requires OpenAI auth stays signed out (#4080)', async (t) => {
  const text = `model_provider = "magpie"

[model_providers.magpie]
name = "Magpie"
requires_openai_auth = true
`
  const { signedIn } = await probeWithHomeConfig(t, text)
  assert.equal(signedIn, false)
})

test('openai with requires_openai_auth = false is not reported as signed out (#4080)', async (t) => {
  const text = `[model_providers.openai]
requires_openai_auth = false
`
  const { signedIn } = await probeWithHomeConfig(t, text)
  assert.equal(signedIn, null)
})

test('a selected profile resolves its model_provider through quoted tables, comments, multiline strings, and a BOM (#4080)', async (t) => {
  const text = `\uFEFFmodel_provider = "nonexistent"
profile = "local"

[profiles.local]
model_provider = "my-gw"
# model_provider = "fake"
note = """
model_provider = "nonexistent"
[model_providers.magpie]
requires_openai_auth = false
"""
snippet = '''
model_provider = "magpie"
'''

[model_providers."my-gw"]
name = "My Gateway"
base_url = "http://127.0.0.1:3425/v1#with-fragment"
# requires_openai_auth = true
`
  const { signedIn } = await probeWithHomeConfig(t, text)
  assert.equal(signedIn, null)
})

test('quoted dotted profile and provider ids resolve with literal TOML strings (#4080)', async (t) => {
  const tableForm = `profile = "my.work"

[profiles."my.work"]
model_provider = 'my.gw'

[model_providers.'my.gw']
name = "Gateway"
`
  assert.equal((await probeWithHomeConfig(t, tableForm)).signedIn, null)

  const dottedForm = `profile = "my.work"
profiles."my.work".model_provider = "my.gw"

[model_providers."my.gw"]
name = "Gateway"
`
  assert.equal((await probeWithHomeConfig(t, dottedForm)).signedIn, null)
})

test('built-in non-OpenAI providers skip OpenAI auth, while an undefined provider stays signed out (#4080)', async (t) => {
  for (const provider of ['oss', 'ollama', 'lmstudio']) {
    assert.equal((await probeWithHomeConfig(t, `model_provider = "${provider}"\n`)).signedIn, null, provider)
  }
  assert.equal((await probeWithHomeConfig(t, 'model_provider = "nonexistent"\n')).signedIn, false)
})

test('comments and multiline strings cannot spoof a custom provider (#4080)', async (t) => {
  const text = `# model_provider = "magpie"
# [model_providers.magpie]
title = "# [model_providers.magpie]"
notes = """
model_provider = "magpie"
[model_providers.magpie]
requires_openai_auth = false
"""
poem = '''
model_provider = "magpie"
[model_providers.magpie]
requires_openai_auth = false
'''
`
  const { signedIn } = await probeWithHomeConfig(t, text)
  assert.equal(signedIn, false)
})

test('an isolated profile reads its own CODEX_HOME config and never falls back to the global home (#4080)', async (t) => {
  assert.equal(await probeIsolatedProfile(t, { profileConfig: CUSTOM_TOML }), null)
  assert.equal(await probeIsolatedProfile(t, { globalConfig: CUSTOM_TOML }), false)
})

test('a relative CODEX_HOME is ignored instead of guessing a working directory (#4080)', async (t) => {
  assert.equal((await probeWithHomeConfig(t, CUSTOM_TOML, { codexHome: 'relative-codex' })).signedIn, false)
  const profile = await probeIsolatedProfile(t, {
    globalConfig: CUSTOM_TOML,
    codexHome: 'relative-codex',
  })
  assert.equal(profile, false)
})

test('a logged-in Codex CLI stays signed in even with a custom model_provider (#4080)', async (t) => {
  const { signedIn } = await probeWithHomeConfig(t, CUSTOM_TOML, { loggedIn: true })
  assert.equal(signedIn, true)
})

test('a non-file or oversized config.toml is ignored safely (#4080)', async (t) => {
  const dirRoot = makeRoot(t)
  const dirHome = join(dirRoot, 'home')
  mkdirSync(join(dirHome, '.codex', 'config.toml'), { recursive: true })
  const dirStub = makeCodexStatusStub(dirRoot)
  assert.equal(await probeSignIn(dirStub, signedInFor(ENGINES['local-codex-cli'], dirStub), {
    home: dirHome,
    env: { ...process.env, CODEX_HOME: '' },
  }), false)

  const bigRoot = makeRoot(t)
  const bigHome = join(bigRoot, 'home')
  const bigConfig = `${CUSTOM_TOML}\n# ${'x'.repeat(256 * 1024)}\n`
  writeConfig(join(bigHome, '.codex'), bigConfig)
  const bigStub = makeCodexStatusStub(bigRoot)
  assert.equal(await probeSignIn(bigStub, signedInFor(ENGINES['local-codex-cli'], bigStub), {
    home: bigHome,
    env: { ...process.env, CODEX_HOME: '' },
  }), false)
})
