import assert from 'node:assert/strict'
import { test } from 'node:test'
import { install } from '../src/host/connectors/mail/index.js'
import { mailSecretName } from '../src/host/connectors/mail/presets.js'

const formatLog = (...args) => {
  let next = 1
  return String(args[0]).replace(/%s/g, () => String(args[next++] ?? ''))
}
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const notFound = () => new Response('', { status: 404 })

const MICROSOFT_METADATA = {
  issuer: 'https://login.microsoftonline.com/{tenantid}/v2.0',
  authorization_endpoint: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
  token_endpoint: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
  token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
  response_types_supported: ['code'],
  grant_types_supported: ['authorization_code', 'refresh_token'],
}

const withMicrosoftEnv = (t, { id = 'ms-client', secret = 'ms-client-secret' } = {}) => {
  const oldId = process.env.DS_BOT_MICROSOFT_OAUTH_CLIENT_ID
  const oldSecret = process.env.DS_BOT_MICROSOFT_OAUTH_CLIENT_SECRET
  if (id === null) delete process.env.DS_BOT_MICROSOFT_OAUTH_CLIENT_ID
  else process.env.DS_BOT_MICROSOFT_OAUTH_CLIENT_ID = id
  if (secret === null) delete process.env.DS_BOT_MICROSOFT_OAUTH_CLIENT_SECRET
  else process.env.DS_BOT_MICROSOFT_OAUTH_CLIENT_SECRET = secret
  t.after(() => {
    if (oldId === undefined) delete process.env.DS_BOT_MICROSOFT_OAUTH_CLIENT_ID
    else process.env.DS_BOT_MICROSOFT_OAUTH_CLIENT_ID = oldId
    if (oldSecret === undefined) delete process.env.DS_BOT_MICROSOFT_OAUTH_CLIENT_SECRET
    else process.env.DS_BOT_MICROSOFT_OAUTH_CLIENT_SECRET = oldSecret
  })
}

const harness = (t, fetch) => {
  const secrets = new Map()
  const logs = []
  const saves = []
  const rt = {
    state: {},
    readOnly: () => undefined,
    loadSecrets: async () => {},
    secretValue: key => secrets.get(key),
    secretEndpoint: async (ep, body) => { if (ep === 'secret-delete') secrets.delete(body.name) },
    save: async () => { saves.push(1) },
    warn: (...args) => logs.push(formatLog(...args)),
    config: { mail: { fetch } },
  }
  const mail = install(rt, {
    secrets: { writeSecret: async (key, value) => { secrets.set(key, value) } },
    reason: error => String(error?.message ?? error),
  })
  t.after(() => mail.dispose())
  return { mail, secrets, logs, saves, rt }
}

const hasClientCredentials = (call) => {
  const params = new URLSearchParams(call.body)
  const headers = new Headers(call.headers ?? {})
  const basic = `Basic ${Buffer.from('ms-client:ms-client-secret').toString('base64')}`
  return (params.get('client_id') === 'ms-client' && params.get('client_secret') === 'ms-client-secret') || headers.get('authorization') === basic
}

const microsoftFetch = ({ me = { mail: 'real@outlook.com', userPrincipalName: 'real@outlook.com' }, tokenStatus = 200 } = {}) => {
  const calls = []
  const fetch = async (url, init = {}) => {
    const href = String(url)
    calls.push({ url: href, method: init.method ?? 'GET', headers: init.headers ?? {}, body: init.body })
    if (href.includes('.well-known/oauth-authorization-server') || href.includes('.well-known/openid-configuration') || href.includes('oauth-protected-resource')) {
      return href.includes('oauth-protected-resource') ? notFound() : json(MICROSOFT_METADATA)
    }
    if (href === 'https://login.microsoftonline.com/common/oauth2/v2.0/token') {
      return tokenStatus === 200
        ? json({ access_token: 'ms-access', refresh_token: 'ms-refresh', expires_in: 3600, token_type: 'Bearer' })
        : json({ error: 'invalid_grant' }, tokenStatus)
    }
    if (href.startsWith('https://graph.microsoft.com/v1.0/me')) return json(me)
    if (href === 'https://openidconnect.googleapis.com/v1/userinfo') return json({ email: 'real@outlook.com' })
    return notFound()
  }
  return { fetch, calls }
}

test('Microsoft sign-in reports readiness only when both env vars are set and refuses a sign-in otherwise with a setup error', async (t) => {
  withMicrosoftEnv(t, { id: null, secret: null })
  const { mail } = harness(t, async () => notFound())
  assert.equal(mail.mailView().microsoft, false)
  await assert.rejects(mail.endpoint('mail-account-add', { address: 'alias@hotmail.com', microsoft: true }), (error) => {
    assert.match(error.message, /Microsoft sign-in is not configured on this host/)
    assert.match(error.message, /DS_BOT_MICROSOFT_OAUTH_CLIENT_ID/)
    assert.match(error.message, /DS_BOT_MICROSOFT_OAUTH_CLIENT_SECRET/)
    return true
  })
  withMicrosoftEnv(t, { id: 'ms-client', secret: null })
  assert.equal(mail.mailView().microsoft, false)
  await assert.rejects(mail.endpoint('mail-account-add', { address: 'alias@hotmail.com', microsoft: true }), /Microsoft sign-in is not configured on this host/)
  withMicrosoftEnv(t, { id: null, secret: 'ms-client-secret' })
  assert.equal(mail.mailView().microsoft, false)
  withMicrosoftEnv(t)
  assert.equal(mail.mailView().microsoft, true)
  const pending = await mail.endpoint('mail-account-add', { address: 'alias@hotmail.com', microsoft: true })
  assert.equal(pending.pending[0].provider, 'microsoft')
  assert.match(pending.pending[0].url, /^https:\/\/login\.microsoftonline\.com\/authorize\?/)
  assert.match(pending.pending[0].url, /redirect_uri=http%3A%2F%2Flocalhost%3A/)
})

test('Microsoft sign-in URL uses the common issuer, localhost callback, PKCE, and the requested scopes', async (t) => {
  withMicrosoftEnv(t)
  const fake = microsoftFetch()
  const { mail } = harness(t, fake.fetch)
  const view = await mail.endpoint('mail-account-add', { address: 'alias@hotmail.com', microsoft: true })
  assert.equal(view.pending.length, 1)
  assert.equal(view.pending[0].provider, 'microsoft')
  const url = new URL(view.pending[0].url)
  assert.equal(url.host, 'login.microsoftonline.com')
  assert.equal(url.searchParams.get('prompt'), 'select_account')
  assert.equal(url.searchParams.get('access_type'), null)
  assert.equal(url.searchParams.get('resource'), null)
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256')
  assert.ok(url.searchParams.get('code_challenge'))
  const redirectUri = url.searchParams.get('redirect_uri')
  assert.match(redirectUri, /^http:\/\/localhost:\d+\/callback$/)
  const scopes = url.searchParams.get('scope').split(' ')
  for (const scope of ['offline_access', 'openid', 'email', 'profile', 'User.Read', 'Mail.ReadWrite', 'Mail.Send']) {
    assert.ok(scopes.includes(scope), `missing scope ${scope}`)
  }
  assert.ok(url.searchParams.get('state'))
  assert.equal(url.href.includes('ms-client-secret'), false)
  assert.equal(url.searchParams.has('client_secret'), false)
})

test('completing the Microsoft callback stores the real address and its tokens once', async (t) => {
  withMicrosoftEnv(t)
  const fake = microsoftFetch()
  const { mail, secrets, logs } = harness(t, fake.fetch)
  const view = await mail.endpoint('mail-account-add', { address: 'alias@hotmail.com', microsoft: true })
  const auth = new URL(view.pending[0].url)
  const callback = new URL(auth.searchParams.get('redirect_uri'))
  callback.search = `?code=MS-CODE&state=${auth.searchParams.get('state')}`
  const response = await fetch(callback)
  assert.equal(response.status, 200)
  assert.match(await response.text(), /Signed in/)
  const deadline = Date.now() + 5000
  while (Date.now() < deadline && !secrets.has(mailSecretName('real@outlook.com', 'TOKEN'))) {
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  const after = mail.mailView()
  assert.equal(after.accounts.length, 1)
  assert.equal(after.accounts[0].address, 'real@outlook.com')
  assert.equal(after.accounts[0].provider, 'outlook')
  assert.equal(after.accounts[0].auth, 'microsoft')
  assert.match(after.accounts[0].id, /^m/)
  assert.equal(secrets.get(mailSecretName('real@outlook.com', 'TOKEN')), 'ms-access')
  assert.equal(secrets.get(mailSecretName('real@outlook.com', 'REFRESH')), 'ms-refresh')
  assert.equal(secrets.has(mailSecretName('alias@hotmail.com', 'TOKEN')), false)
  assert.equal(after.pending, undefined)
  assert.equal(logs.some(line => /sign-in failed/.test(line)), false)
  const tokenCall = fake.calls.find(call => call.url === MICROSOFT_METADATA.token_endpoint)
  const params = new URLSearchParams(tokenCall.body)
  assert.equal(params.get('code'), 'MS-CODE')
  assert.equal(params.get('grant_type'), 'authorization_code')
  assert.equal(hasClientCredentials(tokenCall), true)
  assert.equal(params.get('redirect_uri'), auth.searchParams.get('redirect_uri'))
  assert.ok(params.get('code_verifier'))
})

test('a Microsoft callback with another state is rejected and creates no account', async (t) => {
  withMicrosoftEnv(t)
  const fake = microsoftFetch()
  const { mail, secrets, logs } = harness(t, fake.fetch)
  const view = await mail.endpoint('mail-account-add', { address: 'alias@hotmail.com', microsoft: true })
  const auth = new URL(view.pending[0].url)
  const callback = new URL(auth.searchParams.get('redirect_uri'))
  callback.search = '?code=MS-CODE&state=not-this-attempt'
  const response = await fetch(callback)
  assert.equal(response.status, 200)
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(secrets.size, 0)
  assert.equal(mail.mailView().accounts.length, 0)
  assert.ok(logs.some(line => /not for this attempt/.test(line)))
})

const seedAccount = (secrets, { id = 'm1', address = 'real@outlook.com' } = {}) => {
  secrets.set(mailSecretName(address, 'TOKEN'), 'ms-access-old')
  secrets.set(mailSecretName(address, 'REFRESH'), 'ms-refresh-old')
  return { id, address, provider: 'outlook', auth: 'microsoft', error: 'Sign in again' }
}

test('Microsoft refresh rotates tokens, deduplicates, and marks the account on invalid_grant', async (t) => {
  withMicrosoftEnv(t)
  const secrets = new Map()
  const logs = []
  const tokenCalls = []
  const liveAccount = seedAccount(secrets)
  let fail = false
  let saves = 0
  let release
  const rt = {
    state: { connectors: { mail: { accounts: { m1: liveAccount } } } },
    readOnly: () => undefined,
    loadSecrets: async () => {},
    secretValue: key => secrets.get(key),
    save: async () => { saves += 1 },
    warn: (...args) => logs.push(formatLog(...args)),
    config: { mail: { fetch: async (url, init = {}) => {
      const href = String(url)
      if (href.includes('.well-known/openid-configuration') || href.includes('.well-known/oauth-authorization-server')) return json(MICROSOFT_METADATA)
      if (href === MICROSOFT_METADATA.token_endpoint) {
        tokenCalls.push({ url: href, body: String(init.body ?? ''), headers: init.headers ?? {} })
        if (release) { const gate = release; release = undefined; await gate }
        return fail ? json({ error: 'invalid_grant' }, 400) : json({ access_token: 'ms-access-new', refresh_token: 'ms-refresh-rotated', token_type: 'Bearer' })
      }
      return notFound()
    } } },
  }
  const mail = install(rt, { secrets: { writeSecret: async (key, value) => secrets.set(key, value) } })
  t.after(() => mail.dispose())

  let unlock
  release = new Promise(resolve => { unlock = resolve })
  const staleCopy = { id: 'm1', address: 'real@outlook.com' }
  const first = mail._internals.refreshMicrosoft(staleCopy)
  const second = mail._internals.refreshMicrosoft(staleCopy)
  unlock()
  assert.deepEqual(await Promise.all([first, second]), [true, true])
  assert.equal(tokenCalls.length, 1)
  const params = new URLSearchParams(tokenCalls[0].body)
  assert.equal(params.get('grant_type'), 'refresh_token')
  assert.equal(params.get('refresh_token'), 'ms-refresh-old')
  assert.equal(hasClientCredentials(tokenCalls[0]), true)
  assert.equal(secrets.get(mailSecretName('real@outlook.com', 'TOKEN')), 'ms-access-new')
  assert.equal(secrets.get(mailSecretName('real@outlook.com', 'REFRESH')), 'ms-refresh-rotated')
  assert.equal(liveAccount.error, undefined)
  assert.equal(saves, 1)

  fail = true
  assert.equal(await mail._internals.refreshMicrosoft(staleCopy), false)
  assert.equal(liveAccount.error, 'Sign in again')
  assert.equal(saves, 2)
  assert.ok(logs.some(line => /failed \(client: manual\/Microsoft; invalid_grant\)/.test(line)))
  assert.ok(logs.some(line => /succeeded \(client: manual\/Microsoft\)/.test(line)))
  assert.equal(logs.join('\n').includes('ms-refresh'), false)
})

test('Microsoft refresh refuses a token endpoint on another origin without sending credentials', async (t) => {
  withMicrosoftEnv(t)
  const secrets = new Map()
  const logs = []
  const tokenCalls = 0
  const liveAccount = seedAccount(secrets)
  const rt = {
    state: { connectors: { mail: { accounts: { m1: liveAccount } } } },
    readOnly: () => undefined,
    loadSecrets: async () => {},
    secretValue: key => secrets.get(key),
    save: async () => {},
    warn: (...args) => logs.push(formatLog(...args)),
    config: { mail: { fetch: async (url) => {
      const href = String(url)
      if (href.includes('.well-known/openid-configuration') || href.includes('.well-known/oauth-authorization-server')) {
        return json({ ...MICROSOFT_METADATA, token_endpoint: 'https://attacker.example/token' })
      }
      return notFound()
    } } },
  }
  const mail = install(rt, { secrets: { writeSecret: async () => {} } })
  t.after(() => mail.dispose())
  assert.equal(await mail._internals.refreshMicrosoft({ id: 'm1', address: 'real@outlook.com' }), false)
  assert.equal(tokenCalls, 0)
  assert.equal(secrets.get(mailSecretName('real@outlook.com', 'TOKEN')), 'ms-access-old')
  assert.equal(secrets.get(mailSecretName('real@outlook.com', 'REFRESH')), 'ms-refresh-old')
  assert.equal(liveAccount.error, 'Sign in again')
})

test('Microsoft refresh falls back to the fixed token endpoint when metadata discovery fails', async (t) => {
  withMicrosoftEnv(t)
  const secrets = new Map()
  const calls = []
  const liveAccount = { id: 'm2', address: 'fallback@outlook.com', provider: 'outlook', auth: 'microsoft' }
  const tokenKey = mailSecretName('fallback@outlook.com', 'TOKEN')
  const refreshKey = mailSecretName('fallback@outlook.com', 'REFRESH')
  secrets.set(tokenKey, 'old')
  secrets.set(refreshKey, 'ms-refresh-fallback')
  const rt = {
    state: { connectors: { mail: { accounts: { m2: liveAccount } } } },
    readOnly: () => undefined,
    loadSecrets: async () => {},
    secretValue: key => secrets.get(key),
    save: async () => {},
    warn: () => {},
    config: { mail: { fetch: async (url, init = {}) => {
      const href = String(url)
      if (href.includes('well-known')) return notFound()
      calls.push({ url: href, body: String(init.body ?? '') })
      return href === 'https://login.microsoftonline.com/common/oauth2/v2.0/token'
        ? json({ access_token: 'ms-access-fallback', token_type: 'Bearer' })
        : json({ error: 'unexpected' }, 400)
    } } },
  }
  const mail = install(rt, { secrets: { writeSecret: async (key, value) => secrets.set(key, value) } })
  t.after(() => mail.dispose())
  assert.equal(await mail._internals.refreshMicrosoft({ id: 'm2', address: 'fallback@outlook.com' }), true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://login.microsoftonline.com/common/oauth2/v2.0/token')
  assert.equal(secrets.get(tokenKey), 'ms-access-fallback')
})

test('a Microsoft account is removed with its secrets', async (t) => {
  withMicrosoftEnv(t)
  const secrets = new Map()
  const liveAccount = seedAccount(secrets, { id: 'm3', address: 'remove@outlook.com' })
  delete liveAccount.error
  const rt = {
    state: { connectors: { mail: { accounts: { m3: liveAccount } } } },
    readOnly: () => undefined,
    loadSecrets: async () => {},
    secretValue: key => secrets.get(key),
    secretEndpoint: async (ep, body) => { if (ep === 'secret-delete') secrets.delete(body.name) },
    save: async () => {},
    warn: () => {},
    config: { mail: { fetch: async () => notFound() } },
  }
  const mail = install(rt, { secrets: { writeSecret: async (key, value) => secrets.set(key, value) } })
  t.after(() => mail.dispose())
  await mail.endpoint('mail-account-remove', { id: 'm3' })
  assert.equal(mail.mailView().accounts.length, 0)
  assert.equal(secrets.has(mailSecretName('remove@outlook.com', 'TOKEN')), false)
  assert.equal(secrets.has(mailSecretName('remove@outlook.com', 'REFRESH')), false)
})
