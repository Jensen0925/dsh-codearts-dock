/** Browser sign-in round trip through real local HTTP, with only upstream endpoints faked. */
import assert from 'node:assert/strict'
import { createHash, createPublicKey, verify } from 'node:crypto'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import type { AddressInfo } from 'node:net'
import { afterAll, test, vi } from 'vitest'
import { signHuawei, signRequest } from '../src/protocol/sign.ts'

const isolatedBrowser = vi.hoisted(() => ({ launch: vi.fn() }))
const isClosedCallbackError = (error: unknown) => {
  const failure = error as NodeJS.ErrnoException
  return ['ECONNREFUSED', 'ECONNRESET'].includes(failure.code ?? '') || /ECONNREFUSED|ECONNRESET|socket hang up/.test(failure.message ?? '')
}
vi.mock('../src/isolated-browser.ts', () => ({
  IsolatedBrowserError: class IsolatedBrowserError extends Error { constructor(readonly reason: string) { super(reason) } },
  launchIsolatedBrowser: (...args: unknown[]) => isolatedBrowser.launch(...args),
}))

// The credential resolver also checks CodeArts' home-directory sign-in files.
// Isolate that lookup as well as the plugin's own account store.
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  return { ...actual, homedir: () => process.env.DCA_BROWSER_TEST_HOME! }
})

const scratch = await mkdtemp(join(tmpdir(), 'dca-browser-integration-'))
const environment = ['APPDATA', 'XDG_CONFIG_HOME', 'DSH_CONNECT_CODEARTS_LEGACY_CREDENTIAL', 'DSH_CODEARTS_LEGACY_CONFIG_DIR', 'CODEARTS_DOCK_AK', 'CODEARTS_DOCK_SK', 'CODEARTS_DOCK_SECURITY_TOKEN', 'DCA_BROWSER_TEST_HOME']
const savedEnvironment = new Map(environment.map(key => [key, process.env[key]]))
process.env.APPDATA = scratch
process.env.XDG_CONFIG_HOME = scratch
process.env.DCA_BROWSER_TEST_HOME = scratch
process.env.DSH_CONNECT_CODEARTS_LEGACY_CREDENTIAL = join(scratch, 'no-legacy.json')
process.env.DSH_CODEARTS_LEGACY_CONFIG_DIR = join(scratch, 'no-legacy-directory')
delete process.env.CODEARTS_DOCK_AK
delete process.env.CODEARTS_DOCK_SK
delete process.env.CODEARTS_DOCK_SECURITY_TOKEN

const originalFetch = globalThis.fetch
const sample = {
  ak: 'TEST_INTEGRATION_TEMP_ACCESS_KEY', sk: 'TEST_INTEGRATION_TEMP_SECRET_KEY',
  securityToken: 'TEST_INTEGRATION_TEMP_SECURITY_TOKEN', refreshToken: 'TEST_INTEGRATION_REFRESH_TOKEN',
}
const initialSample = { ...sample }
const upstream = { model_id: 'browser-integration-model', model_name: 'Browser integration model', enable: true, context_window: 131072, max_tokens: 8192 }
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
let tokenMode: 'success' | 'failure' = 'success'
let catalogMode: 'success' | 'failure' | 'empty' | 'invalid' | 'enterprise' = 'success'
let identityMode: 'success' | 'failure' | 'incomplete' = 'success'
let selectedIdentity = { domainId: 'TEST_DOMAIN_A', userId: 'TEST_USER_A', userName: '测试用户' }
type IssuedCredential = typeof sample & { identity: typeof selectedIdentity }
const issuedCredentials = new Map<string, IssuedCredential>()
const issuedRefreshTokens = new Map<string, IssuedCredential>()
const permanentCredentials = new Map<string, { sk: string; identity: typeof selectedIdentity; opaque?: boolean }>()
const identityGates = new Map<string, { entered: () => void; release: Promise<void> }>()
const identityReads: Array<{ ak: string; domainId: string; userId: string }> = []
const rejectedIdentityTokens = new Set<string>()
let credentialGeneration = 0
let lastAuthorizationUrl: URL | undefined
let tokenExchanges = 0
let catalogReads = 0
let iamExchanges = 0
const signedPaths: string[] = []
const sentBodies: URLSearchParams[] = []
const credentialPayload = () => ({
  credentials: { access_key_id: sample.ak, secret_access_key: sample.sk, security_token: sample.securityToken, expiration: new Date(Date.now() + 3_600_000).toISOString() },
  refresh_token: sample.refreshToken,
})
function issueCredentials(kind: 'code' | 'ticket' | 'refresh', identity = selectedIdentity) {
  credentialGeneration += 1
  if (credentialGeneration > 1) {
    const suffix = kind === 'refresh' ? 'ROTATED' : `${kind.toUpperCase()}_${credentialGeneration}`
    sample.ak = `TEST_INTEGRATION_${suffix}_ACCESS_KEY`
    sample.sk = `TEST_INTEGRATION_${suffix}_SECRET_KEY`
    sample.securityToken = `TEST_INTEGRATION_${suffix}_SECURITY_TOKEN`
    sample.refreshToken = `TEST_INTEGRATION_${suffix}_REFRESH_TOKEN`
  }
  const issued = { ...sample, identity: { ...identity } }
  issuedCredentials.set(issued.securityToken, issued)
  if (kind !== 'ticket') issuedRefreshTokens.set(issued.refreshToken, issued)
  return issued
}

globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input))
  if (url.protocol === 'http:' && url.hostname === '127.0.0.1') return originalFetch(input, init)
  if (url.hostname === 'iam.cn-north-4.myhuaweicloud.com') {
    iamExchanges += 1
    const headers = new Headers(init?.headers)
    const ak = /Access=([^,]+),/.exec(headers.get('Authorization') ?? '')?.[1]
    const permanent = permanentCredentials.get(ak ?? '')
    if (!ak || !permanent) throw new Error('Temporary browser credentials must not be exchanged as permanent IAM keys')
    assert.equal(headers.get('Authorization'), signHuawei({ method: 'POST', host: url.hostname, path: `${url.pathname}/`,
      contentType: headers.get('Content-Type')!, body: String(init?.body ?? ''), ak, sk: permanent.sk, sdkDate: headers.get('X-Sdk-Date')! }).Authorization)
    const issued = { ak: `TEST_IAM_TEMP_${ak}`, sk: `TEST_IAM_TEMP_SECRET_${ak}`, refreshToken: `TEST_IAM_UNUSED_REFRESH_${ak}`,
      securityToken: permanent.opaque ? `TEST_IAM_OPAQUE_${ak}_${permanent.sk}` : Buffer.from(JSON.stringify({ user: { id: permanent.identity.userId, name: permanent.identity.userName,
        domain: { id: permanent.identity.domainId, name: '测试租户' } }, issuedFor: ak })).toString('base64'), identity: permanent.identity }
    issuedCredentials.set(issued.securityToken, issued)
    return json({ credential: { access: issued.ak, secret: issued.sk, securitytoken: issued.securityToken,
      expires_at: new Date(Date.now() + 3_600_000).toISOString() } })
  }
  if (url.hostname === 'sts.cn-north-4.myhuaweicloud.com' && url.pathname === '/v1/oauth2/tokens') {
    tokenExchanges += 1
    assert.equal(init?.method, 'POST')
    assert.equal(init?.redirect, 'error')
    const body = new URLSearchParams(String(init?.body))
    sentBodies.push(body)
    assert.equal(body.get('client_id'), 'dsh-codearts-dock')
    const refreshing = body.get('grant_type') === 'refresh_token'
    const refreshSource = refreshing ? issuedRefreshTokens.get(body.get('refresh_token')!) : undefined
    if (refreshing) {
      assert.ok(refreshSource, 'refresh must use a previously issued refresh token')
      assert.equal(body.has('code_verifier'), false)
    } else {
      assert.equal(body.get('grant_type'), 'authorization_code')
      assert.equal(createHash('sha256').update(body.get('code_verifier')!).digest('base64url'), lastAuthorizationUrl?.searchParams.get('code_challenge'))
      assert.equal(body.get('redirect_uri'), `http://127.0.0.1:${lastAuthorizationUrl?.searchParams.get('port')}/oauth/callback`)
    }
    const proof = new Headers(init?.headers).get('DPoP')!
    const [head, claims, signature] = proof.split('.')
    const header = JSON.parse(Buffer.from(head, 'base64url').toString())
    const payload = JSON.parse(Buffer.from(claims, 'base64url').toString())
    assert.equal(header.jwk.d, undefined)
    assert.equal(payload.htm, 'POST')
    assert.equal(payload.htu, url.toString())
    assert.ok(verify('sha256', Buffer.from(`${head}.${claims}`), { key: createPublicKey({ key: header.jwk, format: 'jwk' }), dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url')))
    if (tokenMode === 'failure') return json({ error: 'invalid_client', error_description: 'TEST_INTEGRATION_PRIVATE_UPSTREAM_ERROR' }, 401)
    issueCredentials(refreshing ? 'refresh' : 'code', refreshSource?.identity)
    return json(credentialPayload())
  }
  if (url.hostname !== 'snap-access.cn-north-4.myhuaweicloud.com') throw new Error(`Unexpected external endpoint in offline test: ${url.origin}${url.pathname}`)
  if (url.pathname === '/snap-manager/v1/login/ticket') {
    assert.ok(url.searchParams.get('ticket_id'))
    assert.equal(url.searchParams.get('secret'), 'TEST_INTEGRATION_CALLBACK_SECRET')
    issueCredentials('ticket')
    return json({ credential: { access: sample.ak, secret: sample.sk, securitytoken: sample.securityToken, expires_at: new Date(Date.now() + 3_600_000).toISOString() } })
  }
  const headers = new Headers(init?.headers)
  const signedCredential = issuedCredentials.get(headers.get('X-Security-Token')!)
  assert.ok(signedCredential, 'gateway requests must use an issued credential generation')
  assert.equal(headers.get('X-Security-Token'), signedCredential.securityToken)
  assert.match(headers.get('Authorization') ?? '', new RegExp(`Access=${signedCredential.ak},`))
  assert.match(headers.get('Authorization') ?? '', /SignedHeaders=[^,]*x-security-token/)
  assert.equal(headers.get('Authorization'), signRequest({ method: init?.method ?? 'GET', url, contentType: headers.get('Content-Type'), body: String(init?.body ?? ''), credentials: signedCredential, sdkDate: headers.get('X-Sdk-Date')! }).Authorization, 'the request signature uses the issued browser secret')
  signedPaths.push(url.pathname)
  if (url.pathname === '/v1/llm/tenant/settings') return json({ data: { third_party_model_enabled: catalogMode === 'enterprise' } })
  if (url.pathname === '/snap-manager/v1/current/user') {
    identityReads.push({ ak: signedCredential.ak, ...signedCredential.identity })
    const gate = identityGates.get(signedCredential.ak)
    if (gate) { gate.entered(); await gate.release }
    if (identityMode === 'failure' || rejectedIdentityTokens.has(signedCredential.securityToken)) return json({ message: 'TEST_INTEGRATION_PRIVATE_IDENTITY_ERROR' }, 503)
    if (identityMode === 'incomplete') return json({ user_id: signedCredential.identity.userId, user_name: signedCredential.identity.userName })
    return json({ domain_id: signedCredential.identity.domainId, user_id: signedCredential.identity.userId, user_name: signedCredential.identity.userName })
  }
  if (url.pathname === '/v1/model/builtin') {
    catalogReads += 1
    if (catalogMode === 'failure') return json({ message: 'TEST_INTEGRATION_PRIVATE_CATALOG_ERROR' }, 403)
    return json({ builtinModels: catalogMode === 'empty' || catalogMode === 'enterprise' ? [] : catalogMode === 'invalid' ? [{ model_id: ' ' }, { ...upstream, enable: false }] : [upstream] })
  }
  if (url.pathname === '/v1/third-party-model/model/list') {
    assert.equal(url.searchParams.get('page_num'), '1')
    assert.equal(url.searchParams.get('page_size'), '100')
    return json({ data: { list: [{ service_name: 'Enterprise browser model', model_parameters: { model_id: 'enterprise-browser-model', context_window: 131072, max_tokens: 8192 } }], total: 1 } })
  }
  if (url.pathname === '/v1/model/thinking-variants') return json({ variants: {} })
  if (url.pathname === '/v2/chat/busy') return json({ data: [{ model: upstream.model_id, busy_level: 'normal' }] })
  if (url.pathname === '/snap-manager/v1/statistics/plugin') return json({ metrics: [{ name: 'usageTotalPackageCredit', package_credit_amount: 1000, package_credit_used: 50, package_credit_remain: 950 }] })
  if (url.pathname === '/snap-manager/v1/member/roles' || url.pathname === '/v1/ops/delivery') return json([])
  throw new Error(`Unexpected gateway endpoint in offline test: ${url.pathname}`)
}

const disposers: Array<() => unknown> = []
type Handler = (request: IncomingMessage, response: ServerResponse) => void
const routes = new Map<string, Handler>()
const effect = (operation: () => unknown) => {
  const result = operation()
  const dispose = typeof result === 'function' ? result as () => unknown : () => {}
  disposers.push(dispose)
  return dispose
}
const plugin = await import('../src/index.ts')
const accounts = await import('../src/accounts.ts')
const { CREDENTIAL_PATH } = await import('../src/paths.ts')
const { readPreferences } = await import('../src/preferences.ts')
const { CredentialProvider } = await import('../src/credentials.ts')
plugin.apply({
  effect, get: () => undefined, emit() {},
  inject: (_dependencies, callback) => callback({ effect, webServer: { register: (route: { path: string; handler: Handler }) => { routes.set(route.path, route.handler); return () => { routes.delete(route.path) } } } }),
}, { registerProvider: false })

const server = createServer((request, response) => {
  const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
  const handler = routes.get(path)
  if (!handler) { response.writeHead(404); response.end('{}'); return }
  handler(request, response)
})
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
async function request(path: string, body?: unknown, extra: { method?: string; headers?: Record<string, string> } = {}) {
  const response = await originalFetch(`${origin}/plugins/dsh-codearts-dock${path}`, {
    method: extra.method ?? (body === undefined ? 'GET' : 'POST'),
    headers: { Origin: origin, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...extra.headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  return { status: response.status, body: await response.json() as Record<string, any> }
}
async function start(): Promise<Record<string, any> & { url: URL }> {
  const response = await request('/auth/browser/start', {})
  assert.equal(response.status, 200, JSON.stringify(response.body))
  assert.equal(response.body.ok, true)
  lastAuthorizationUrl = new URL(response.body.authorizeUrl)
  assert.equal(lastAuthorizationUrl.origin, 'https://codearts.huaweicloud.com')
  assert.equal(lastAuthorizationUrl.pathname, '/portal/authorize')
  assert.equal(lastAuthorizationUrl.searchParams.get('client_id'), 'dsh-codearts-dock')
  return { ...response.body, url: lastAuthorizationUrl }
}
async function callback(url: URL, query: Record<string, string>) {
  const port = Number(url.searchParams.get('port'))
  const params = new URLSearchParams({ state: url.searchParams.get('state') ?? url.searchParams.get('ticket_id')!, ...query })
  return new Promise<{ status: number; text: string }>((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path: `/oauth/callback?${params}`, method: 'GET', agent: false }, res => {
      let text = ''
      res.setEncoding('utf8'); res.on('data', chunk => { text += chunk }); res.on('end', () => resolve({ status: res.statusCode!, text }))
    })
    req.on('error', reject); req.end()
  })
}
async function terminal(sessionId: string) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const response = await request(`/auth/browser/status?sessionId=${encodeURIComponent(sessionId)}`)
    assert.equal(response.status, 200)
    assert.equal(response.body.ok, true)
    if (!['waiting_browser', 'exchanging'].includes(response.body.stage)) return response.body
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('Browser authorization did not reach a terminal state')
}
function assertPublic(value: unknown) {
  const text = JSON.stringify(value)
  const credentials = [...issuedCredentials.values()].flatMap(value => [value.ak, value.sk, value.securityToken, value.refreshToken])
  credentials.push(...[...permanentCredentials].flatMap(([ak, value]) => [ak, value.sk]))
  for (const secret of [...Object.values(sample), ...Object.values(initialSample), ...credentials, 'PRIVATE KEY', 'TEST_INTEGRATION_AUTHORIZATION_CODE', 'TEST_INTEGRATION_CALLBACK_SECRET', 'TEST_INTEGRATION_PRIVATE_UPSTREAM_ERROR', 'TEST_INTEGRATION_PRIVATE_CATALOG_ERROR', 'TEST_INTEGRATION_PRIVATE_IDENTITY_ERROR']) assert.ok(!text.includes(secret), `Public response leaked ${secret}`)
}

test('browser authorization closes the HTTP callback, credential, catalog and persisted account loop', async () => {
  const session = await start()
  assert.equal(session.stage, 'waiting_browser')
  assert.equal(accounts.readStore().accounts.length, 0, 'starting browser authorization writes no account')
  const reply = await callback(session.url, { code: 'TEST_INTEGRATION_AUTHORIZATION_CODE' })
  assert.equal(reply.status, 200)
  assert.ok(!reply.text.includes('TEST_INTEGRATION_AUTHORIZATION_CODE'))
  const status = await terminal(session.sessionId)
  assert.equal(status.stage, 'complete')
  assertPublic(status)
  assert.equal(tokenExchanges, 1)
  assert.ok(catalogReads > 0, 'the returned triple is verified against the gateway before success')
  const stored = accounts.readStore()
  assert.equal(stored.accounts.length, 1)
  const saved = stored.accounts[0] as Record<string, any>
  assert.equal(status.accountId, saved.id)
  assert.equal(stored.activeId, saved.id)
  assert.equal(saved.authType, 'browser')
  assert.equal(saved.securityToken, sample.securityToken)
  assert.ok(Date.parse(saved.expiresAt) > Date.now())
  const disk = JSON.parse(await readFile(CREDENTIAL_PATH, 'utf8'))
  assert.equal(disk.accounts[0].id, saved.id)
  assert.equal((await stat(CREDENTIAL_PATH)).mode & 0o777, 0o600)
  const pool = await request('/accounts')
  assert.equal(pool.body.accounts.length, 1)
  assert.equal(pool.body.accounts[0].authType, 'browser')
  assert.equal(pool.body.accounts[0].refreshAvailable, true)
  assert.equal(pool.body.accounts[0].credit.remain, 950)
  assert.equal(pool.body.accounts[0].health.state, 'available')
  assertPublic(pool.body)
  const credential = new CredentialProvider()
  try {
    const resolved = await credential.resolve()
    assert.equal(resolved.accountId, saved.id)
    assert.equal(resolved.key.securityToken, sample.securityToken)
  } finally { credential.dispose() }
  const refreshed = await request('/refresh')
  assert.equal(refreshed.body.ok, true)
  const models = await request('/models')
  assert.equal(models.body.source, 'gateway')
  assert.ok(models.body.models.some(model => model.id === upstream.model_id))
  assert.equal(iamExchanges, 0, 'browser triples never enter permanent-key STS exchange')
  assert.ok(signedPaths.includes('/snap-manager/v1/statistics/plugin'))
  await assert.rejects(callback(session.url, { code: 'REPLAYED_CODE' }), /ECONNREFUSED|ECONNRESET/)
})

test('repeated authorization updates the same verified identity despite changed temporary keys', async () => {
  const original = accounts.readStore().accounts[0]!
  await accounts.renameAccount(original.id, '保留的自定义名称')
  const readsBefore = identityReads.length
  const session = await start()
  assert.equal((await callback(session.url, { code: 'TEST_INTEGRATION_AUTHORIZATION_CODE' })).status, 200)
  const status = await terminal(session.sessionId)
  assert.equal(status.stage, 'complete')
  assert.equal(status.added, false)
  assert.equal(status.accountId, original.id)
  assertPublic(status)
  const stored = accounts.readStore()
  assert.equal(stored.accounts.length, 1)
  assert.equal(stored.activeId, original.id)
  assert.equal(stored.accounts[0].label, '保留的自定义名称')
  assert.equal(stored.accounts[0].addedAt, original.addedAt)
  assert.notEqual(stored.accounts[0].ak, original.ak, 'rotated temporary AK must not create a duplicate identity')
  assert.equal(stored.accounts[0].securityToken, sample.securityToken)
  assert.ok(identityReads.length > readsBefore)
  const pool = await request('/accounts')
  assert.equal(pool.body.accounts.length, 1)
  assert.equal(pool.body.accounts[0].id, original.id)
  assert.equal(pool.body.accounts[0].label, '保留的自定义名称')
  assert.equal(pool.body.accounts[0].credit.remain, 950)
  assertPublic(pool.body)
})

test('legacy browser accounts are verified with their existing credentials before repeated-login merging', async () => {
  const disk = JSON.parse(await readFile(CREDENTIAL_PATH, 'utf8'))
  const original = { ...disk.accounts[0] }
  delete disk.accounts[0].identityKey
  await writeFile(CREDENTIAL_PATH, JSON.stringify(disk), { mode: 0o600 })
  assert.equal(accounts.readStore().accounts[0].identityKey, undefined)
  const readsBefore = identityReads.length
  const session = await start()
  assert.equal((await callback(session.url, { code: 'TEST_INTEGRATION_AUTHORIZATION_CODE' })).status, 200)
  const status = await terminal(session.sessionId)
  assert.equal(status.stage, 'complete')
  assert.equal(status.added, false)
  assert.equal(status.accountId, original.id)
  const stored = accounts.readStore()
  assert.equal(stored.accounts.length, 1)
  assert.equal(stored.activeId, original.id)
  assert.equal(stored.accounts[0].label, original.label)
  assert.ok(stored.accounts[0].identityKey)
  const migrationReads = identityReads.slice(readsBefore)
  assert.ok(migrationReads.some(read => read.ak === original.ak), 'legacy identity is resolved using its own old triple')
  assert.ok(migrationReads.some(read => read.ak === sample.ak), 'incoming identity is independently verified using the new triple')
  assertPublic(status)
})

test('an unverifiable legacy identity blocks duplicate creation and can be retried safely', async () => {
  const disk = JSON.parse(await readFile(CREDENTIAL_PATH, 'utf8'))
  const original = { ...disk.accounts[0] }
  delete disk.accounts[0].identityKey
  await writeFile(CREDENTIAL_PATH, JSON.stringify(disk), { mode: 0o600 })
  const before = accounts.readStore()
  rejectedIdentityTokens.add(original.securityToken)
  try {
    const session = await start()
    assert.equal((await callback(session.url, { code: 'TEST_INTEGRATION_AUTHORIZATION_CODE' })).status, 200)
    const status = await terminal(session.sessionId)
    assert.equal(status.stage, 'failed')
    assertPublic(status)
    assert.deepEqual(accounts.readStore(), before, 'failed legacy lookup must neither replace the old account nor append an unconfirmed duplicate')
  } finally { rejectedIdentityTokens.delete(original.securityToken) }
  const retry = await start()
  assert.equal((await callback(retry.url, { code: 'TEST_INTEGRATION_AUTHORIZATION_CODE' })).status, 200)
  const status = await terminal(retry.sessionId)
  assert.equal(status.stage, 'complete')
  assert.equal(status.added, false)
  assert.equal(status.accountId, original.id)
  assert.equal(accounts.readStore().accounts.length, 1)
  assert.equal(accounts.readStore().activeId, original.id)
  assertPublic(status)
})

test('verified domain and user together distinguish different browser accounts', async () => {
  const original = accounts.readStore()
  const originalIdentity = selectedIdentity
  const newIds = new Set<string>()
  try {
    for (const identity of [
      { domainId: 'TEST_DOMAIN_B', userId: 'TEST_USER_A', userName: '不同租户同名用户' },
      { domainId: 'TEST_DOMAIN_A', userId: 'TEST_USER_B', userName: '相同租户不同用户' },
    ]) {
      selectedIdentity = identity
      const session = await start()
      assert.equal((await callback(session.url, { code: 'TEST_INTEGRATION_AUTHORIZATION_CODE' })).status, 200)
      const status = await terminal(session.sessionId)
      assert.equal(status.stage, 'complete')
      assert.equal(status.added, true)
      assert.notEqual(status.accountId, original.activeId)
      newIds.add(status.accountId)
      assertPublic(status)
    }
    const stored = accounts.readStore()
    assert.equal(newIds.size, 2)
    assert.equal(stored.accounts.length, original.accounts.length + 2)
    assert.equal(stored.activeId, original.activeId, 'adding another identity preserves the current account')
    assert.equal(stored.accounts.find(account => account.id === original.activeId)?.label, '保留的自定义名称')
  } finally { selectedIdentity = originalIdentity }
})

test('repeated login retains checked and unchecked pool membership without changing another selected account', async () => {
  const before = accounts.readStore()
  const original = before.accounts[0]!
  const other = before.accounts.find(account => account.id !== original.id)!
  const previous = (await request('/preferences')).body.preferences
  try {
    assert.equal((await request('/accounts/activate', { id: other.id })).status, 200)
    for (const [enabled, members] of [[true, [original.id, other.id]], [true, [other.id]], [false, [original.id]], [false, []]] as const) {
      assert.equal((await request('/preferences/save', { accountAutoSwitchEnabled: enabled, accountPoolIds: members })).status, 200)
      const session = await start()
      assert.equal((await callback(session.url, { code: 'TEST_INTEGRATION_AUTHORIZATION_CODE' })).status, 200)
      const status = await terminal(session.sessionId)
      assert.equal(status.stage, 'complete')
      assert.equal(status.added, false)
      assert.equal(status.accountId, original.id)
      const store = accounts.readStore()
      assert.equal(store.accounts.length, before.accounts.length)
      assert.equal(store.activeId, other.id)
      assert.equal(store.accounts.find(account => account.id === original.id)?.label, original.label)
      const preferences = (await request('/preferences')).body.preferences
      assert.equal(preferences.accountAutoSwitchEnabled, enabled)
      assert.deepEqual(preferences.accountPoolIds, members)
      assert.deepEqual(readPreferences().accountPoolIds, members)
      const pool = (await request('/accounts')).body
      assert.equal(pool.accounts.find(account => account.id === original.id).inPool, members.some(id => id === original.id))
      assertPublic(status)
      assertPublic(pool)
    }
  } finally {
    await request('/preferences/save', { accountAutoSwitchEnabled: previous.accountAutoSwitchEnabled, accountPoolIds: previous.accountPoolIds })
    await request('/accounts/activate', { id: before.activeId })
  }
})

test('known and recoverable principals can log in again despite unrelated expired legacy accounts in either order', async () => {
  for (const mode of ['known', 'legacy-first', 'legacy-last'] as const) {
    const disk = JSON.parse(await readFile(CREDENTIAL_PATH, 'utf8'))
    const original = disk.accounts[0]
    const legacyId = 'browser-55555555-6666-4777-8888-999999999999'
    const legacy = { ...original, id: legacyId, ak: 'TEST_EXPIRED_LEGACY_AK', sk: 'TEST_EXPIRED_LEGACY_SK',
      securityToken: 'TEST_EXPIRED_OPAQUE_LEGACY_TOKEN', expiresAt: new Date(Date.now() - 60_000).toISOString(),
      browserAuth: { clientId: original.browserAuth.clientId, authorizationMethod: 'ticket' }, label: '另一旧账号' }
    delete legacy.identityKey
    if (mode !== 'known') delete original.identityKey
    if (mode === 'legacy-first') disk.accounts.unshift(legacy)
    else disk.accounts.push(legacy)
    await writeFile(CREDENTIAL_PATH, JSON.stringify(disk), { mode: 0o600 })
    try {
      const before = accounts.readStore()
      const session = await start()
      assert.equal((await callback(session.url, { code: 'TEST_INTEGRATION_AUTHORIZATION_CODE' })).status, 200)
      const status = await terminal(session.sessionId)
      assert.equal(status.stage, 'complete', mode)
      assert.equal(status.added, false)
      assert.equal(status.accountId, original.id)
      const store = accounts.readStore()
      assert.equal(store.accounts.length, before.accounts.length)
      assert.equal(store.activeId, before.activeId)
      assert.equal(store.accounts.find(account => account.id === original.id)?.label, original.label)
      assert.deepEqual(store.accounts.find(account => account.id === legacyId), before.accounts.find(account => account.id === legacyId))
      assertPublic(status)
    } finally { await accounts.removeAccount(legacyId) }
  }
})

test('merging an older duplicate migrates its checked pool membership to the retained account', async () => {
  const disk = JSON.parse(await readFile(CREDENTIAL_PATH, 'utf8'))
  const original = disk.accounts[0]
  const other = disk.accounts.find(account => account.id !== original.id)
  const duplicateId = 'browser-66666666-7777-4888-9999-aaaaaaaaaaaa'
  const previous = (await request('/preferences')).body.preferences
  disk.accounts.push({ ...original, id: duplicateId, label: '重复账号名称', addedAt: original.addedAt + 1000 })
  await writeFile(CREDENTIAL_PATH, JSON.stringify(disk), { mode: 0o600 })
  try {
    assert.equal((await request('/preferences/save', { accountAutoSwitchEnabled: true, accountPoolIds: [duplicateId, other.id] })).status, 200)
    const session = await start()
    assert.equal((await callback(session.url, { code: 'TEST_INTEGRATION_AUTHORIZATION_CODE' })).status, 200)
    const status = await terminal(session.sessionId)
    assert.equal(status.stage, 'complete')
    assert.equal(status.added, false)
    assert.equal(status.accountId, original.id)
    const store = accounts.readStore()
    assert.equal(store.accounts.length, disk.accounts.length - 1)
    assert.equal(store.activeId, disk.activeId)
    assert.equal(store.accounts.find(account => account.id === original.id)?.label, original.label)
    assert.equal(store.accounts.some(account => account.id === duplicateId), false)
    const expected = [original.id, other.id]
    const preferences = (await request('/preferences')).body.preferences
    assert.equal(preferences.accountAutoSwitchEnabled, true)
    assert.deepEqual(preferences.accountPoolIds, expected)
    assert.deepEqual(readPreferences().accountPoolIds, expected)
    const pool = (await request('/accounts')).body
    assert.deepEqual(pool.routing.memberIds, expected)
    assert.equal(pool.accounts.find(account => account.id === original.id).inPool, true)
    assertPublic(status)
    assertPublic(pool)
  } finally {
    if (accounts.readStore().accounts.some(account => account.id === duplicateId)) await accounts.removeAccount(duplicateId)
    await request('/preferences/save', { accountAutoSwitchEnabled: previous.accountAutoSwitchEnabled, accountPoolIds: previous.accountPoolIds })
  }
})

test('failed or incomplete identity reads cannot persist a browser grant', async () => {
  for (const mode of ['failure', 'incomplete'] as const) {
    const before = accounts.readStore()
    identityMode = mode
    try {
      const session = await start()
      assert.equal((await callback(session.url, { code: 'TEST_INTEGRATION_AUTHORIZATION_CODE' })).status, 200)
      const status = await terminal(session.sessionId)
      assert.equal(status.stage, 'failed')
      assert.equal(typeof status.error, 'string')
      assertPublic(status)
      assert.deepEqual(accounts.readStore(), before)
    } finally { identityMode = 'success' }
  }
})

test('browser authorization start and cancellation retain the same-origin POST boundary', async () => {
  assert.equal((await request('/auth/browser/start')).status, 405)
  assert.equal((await request('/auth/browser/cancel')).status, 405)
  assert.equal((await request('/auth/browser/start', {}, { headers: { Origin: 'https://untrusted.example' } })).status, 403)
  assert.equal((await request('/auth/browser/start', {}, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403)
  const before = accounts.readStore()
  const session = await start()
  const invalid = await callback(session.url, { ticket_id: 'WRONG_SESSION', code: 'UNTRUSTED_CODE' })
  assert.equal(invalid.status, 403)
  const waiting = await request(`/auth/browser/status?sessionId=${encodeURIComponent(session.sessionId)}`)
  assert.equal(waiting.body.stage, 'waiting_browser')
  const cancelled = await request('/auth/browser/cancel', { sessionId: session.sessionId })
  assert.equal(cancelled.body.ok, true)
  assert.equal((await terminal(session.sessionId)).stage, 'cancelled')
  await assert.rejects(callback(session.url, { code: 'LATE_AUTHORIZATION_CODE' }), /ECONNREFUSED|ECONNRESET/)
  assert.deepEqual(accounts.readStore(), before)
  const unknown = await request('/auth/browser/status?sessionId=unknown')
  assert.ok(unknown.body.ok === false || unknown.status >= 400)
  assertPublic(unknown.body)
})

test('isolated authorization launches a fresh browser profile and cancellation closes only its owned window', async () => {
  let signal: AbortSignal | undefined
  let resolveClosed!: () => void
  const closed = new Promise<void>(resolve => { resolveClosed = resolve })
  const close = vi.fn(async () => { resolveClosed() })
  isolatedBrowser.launch.mockImplementationOnce(async (url: string, options: { signal: AbortSignal }) => {
    signal = options.signal
    assert.equal(new URL(url).origin, 'https://codearts.huaweicloud.com')
    return { browser: 'chrome', closed, close }
  })
  try {
    const before = accounts.readStore()
    const response = await request('/auth/browser/start', { mode: 'isolated' })
    assert.equal(response.body.ok, true)
    assert.equal(response.body.browser, 'chrome')
    assert.equal(response.body.isolated, true)
    assert.equal(response.body.stage, 'waiting_browser')
    assert.equal(signal?.aborted, false)
    assert.equal(accounts.readStore().accounts.length, before.accounts.length, 'opening an isolated browser does not save an account')

    const cancelled = await request('/auth/browser/cancel', { sessionId: response.body.sessionId })
    assert.equal(cancelled.body.stage, 'cancelled')
    assert.equal(close.mock.calls.length, 1)
    assert.equal((await terminal(response.body.sessionId)).stage, 'cancelled')
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(close.mock.calls.length, 1, 'cleanup is idempotent after the process exits')
    assertPublic(response.body)
  } finally { resolveClosed(); isolatedBrowser.launch.mockReset() }
})

test('isolated authorization refuses a non-local settings page without starting a session or browser', async () => {
  const remoteOrigin = `http://remote.localhost:${new URL(origin).port}`
  const response = await request('/auth/browser/start', { mode: 'isolated' }, { headers: { host: new URL(remoteOrigin).host, origin: remoteOrigin } })
  assert.equal(response.status, 403)
  assert.equal(response.body.ok, false)
  assert.equal(isolatedBrowser.launch.mock.calls.length, 0)
})

test('closing the isolated window cancels its pending callback without changing accounts', async () => {
  let resolveClosed!: () => void
  const closed = new Promise<void>(resolve => { resolveClosed = resolve })
  const close = vi.fn(async () => {})
  isolatedBrowser.launch.mockResolvedValueOnce({ browser: 'edge', closed, close })
  try {
    const before = accounts.readStore()
    const response = await request('/auth/browser/start', { mode: 'isolated' })
    const url = new URL(response.body.authorizeUrl)
    resolveClosed()
    assert.equal((await terminal(response.body.sessionId)).stage, 'cancelled')
    await assert.rejects(callback(url, { code: 'LATE_AUTHORIZATION_CODE' }), isClosedCallbackError)
    assert.deepEqual(accounts.readStore(), before)
    assert.equal(close.mock.calls.length, 0, 'an already closed process does not need another close')
  } finally { resolveClosed(); isolatedBrowser.launch.mockReset() }
})

test('isolated launcher errors cancel callback listeners and return only fixed public errors', async () => {
  let launchedUrl = ''
  isolatedBrowser.launch.mockImplementationOnce(async (url: string) => {
    launchedUrl = url
    throw new Error('TEST_PRIVATE_LAUNCH_PATH_AND_ENV')
  })
  try {
    const response = await request('/auth/browser/start', { mode: 'isolated' })
    assert.equal(response.body.ok, false)
    assert.equal(response.body.code, 'browser_launch_failed')
    assert.equal(response.body.sessionId, undefined)
    assert.doesNotMatch(JSON.stringify(response.body), /TEST_|authorizeUrl/)
    await assert.rejects(callback(new URL(launchedUrl), { code: 'LATE_AUTHORIZATION_CODE' }), isClosedCallbackError)
  } finally { isolatedBrowser.launch.mockReset() }
})

test('isolated authorization completes the same account validation then closes its owned browser', async () => {
  let resolveClosed!: () => void
  const closed = new Promise<void>(resolve => { resolveClosed = resolve })
  const close = vi.fn(async () => { resolveClosed() })
  isolatedBrowser.launch.mockResolvedValueOnce({ browser: 'chrome', closed, close })
  try {
    const response = await request('/auth/browser/start', { mode: 'isolated' })
    lastAuthorizationUrl = new URL(response.body.authorizeUrl)
    assert.equal((await callback(lastAuthorizationUrl, { code: 'TEST_INTEGRATION_AUTHORIZATION_CODE' })).status, 200)
    const status = await terminal(response.body.sessionId)
    assert.equal(status.stage, 'complete')
    assert.ok(accounts.readStore().accounts.some(account => account.id === status.accountId))
    assert.equal(close.mock.calls.length, 1)
    assert.equal((await terminal(response.body.sessionId)).stage, 'complete', 'browser cleanup cannot change a completed authorization')
  } finally { resolveClosed(); isolatedBrowser.launch.mockReset() }
})

test('an upstream authorization failure remains redacted and cannot add an account', async () => {
  const before = accounts.readStore()
  tokenMode = 'failure'
  try {
    const session = await start()
    assert.equal((await callback(session.url, { code: 'TEST_INTEGRATION_AUTHORIZATION_CODE' })).status, 200)
    const status = await terminal(session.sessionId)
    assert.equal(status.stage, 'failed')
    assert.equal(typeof status.error, 'string')
    assertPublic(status)
    assert.deepEqual(accounts.readStore(), before)
  } finally { tokenMode = 'success' }
})

test('a catalog rejection cannot persist credentials or report authorization success', async () => {
  const before = accounts.readStore()
  catalogMode = 'failure'
  try {
    const session = await start()
    assert.equal((await callback(session.url, { code: 'TEST_INTEGRATION_AUTHORIZATION_CODE' })).status, 200)
    const status = await terminal(session.sessionId)
    assert.equal(status.stage, 'failed')
    assertPublic(status)
    assert.deepEqual(accounts.readStore(), before)
  } finally { catalogMode = 'success' }
})

test('empty or unusable catalogs cannot validate browser sign-in through static fallback models', async () => {
  const before = accounts.readStore()
  try {
    for (const mode of ['empty', 'invalid'] as const) {
      catalogMode = mode
      const session = await start()
      assert.equal((await callback(session.url, { code: 'TEST_INTEGRATION_AUTHORIZATION_CODE' })).status, 200)
      const status = await terminal(session.sessionId)
      assert.equal(status.stage, 'failed')
      assertPublic(status)
      assert.deepEqual(accounts.readStore(), before)
    }
  } finally { catalogMode = 'success' }
})

test('ticket callbacks add a temporary account and explicitly expose the absence of refresh material', async () => {
  const originalIdentity = selectedIdentity
  selectedIdentity = { domainId: 'TEST_DOMAIN_TICKET', userId: 'TEST_USER_TICKET', userName: '票据账号' }
  try {
    const session = await start()
    const reply = await callback(session.url, { secret: 'TEST_INTEGRATION_CALLBACK_SECRET', redirect: 'https://codearts.huaweicloud.com/portal/success' })
    assert.equal(reply.status, 307)
    const status = await terminal(session.sessionId)
    assert.equal(status.stage, 'complete')
    assertPublic(status)
    const pool = await request('/accounts')
    const account = pool.body.accounts.find(entry => entry.id === status.accountId)
    assert.equal(account.authType, 'browser')
    assert.equal(account.refreshAvailable, false)
    assert.ok(Date.parse(account.expiresAt) > Date.now())
    assertPublic(pool.body)
    assert.equal(iamExchanges, 0)
  } finally { selectedIdentity = originalIdentity }
})

test('concurrent near-expiry resolutions rotate once and retain account identity across disk reload', async () => {
  const { resolveBrowserAccount } = await import('../src/browser-credentials.ts')
  const stored = accounts.readStore().accounts.find(account => account.browserAuth?.authorizationMethod === 'code')!
  assert.ok(stored)
  const previousCount = accounts.readStore().accounts.length
  const previousId = stored.id
  const previousRefresh = stored.browserAuth!.refreshToken
  await accounts.addBrowserAccount({
    ak: stored.ak, sk: stored.sk, securityToken: stored.securityToken!, expiration: new Date(Date.now() + 60_000).toISOString(),
    ...stored.browserAuth!,
  }, { id: stored.id })
  const exchangesBefore = tokenExchanges
  const checked = request('/accounts/check', { id: stored.id })
  const results = await Promise.all(Array.from({ length: 6 }, () => resolveBrowserAccount(stored)))
  const check = await checked
  assert.equal(check.body.account.credit.remain, 950, 'an inspection accepts the browser renewal it waited for')
  assert.equal(check.body.account.stale, undefined)
  assert.equal(tokenExchanges, exchangesBefore + 1, 'six callers share one refresh token exchange')
  for (const resolved of results) {
    assert.equal(resolved.id, previousId)
    assert.equal(resolved.ak, 'TEST_INTEGRATION_ROTATED_ACCESS_KEY')
    assert.notEqual(resolved.browserAuth?.refreshToken, previousRefresh)
  }
  const reread = accounts.readStore()
  assert.equal(reread.accounts.length, previousCount)
  const rotated = reread.accounts.find(account => account.id === previousId)!
  assert.equal(rotated.ak, 'TEST_INTEGRATION_ROTATED_ACCESS_KEY')
  assert.equal(rotated.browserAuth?.refreshToken, 'TEST_INTEGRATION_ROTATED_REFRESH_TOKEN')
  assert.equal(JSON.parse(await readFile(CREDENTIAL_PATH, 'utf8')).accounts.find(account => account.id === previousId).ak, rotated.ak)
  const pool = await request('/accounts')
  assertPublic(pool.body)
  assert.equal(pool.body.accounts.find(account => account.id === previousId).credit.remain, 950)
  assert.equal(iamExchanges, 0)
})

async function withPermanentAccount(ak: string, identity: typeof selectedIdentity, operation: (account: Awaited<ReturnType<typeof accounts.addAccount>>['account']) => Promise<void>) {
  const before = accounts.readStore()
  const previous = (await request('/preferences')).body.preferences
  const previousIdentity = selectedIdentity
  permanentCredentials.set(ak, { sk: 'TEST_PERMANENT_SECRET', identity })
  try {
    const { account } = await accounts.addAccount({ ak, sk: 'TEST_PERMANENT_SECRET', label: 'Serena_' })
    selectedIdentity = identity
    await operation(account)
  } finally {
    selectedIdentity = previousIdentity
    const previousIds = new Set(before.accounts.map(account => account.id))
    for (const account of accounts.readStore().accounts.filter(account => !previousIds.has(account.id))) await request('/accounts/remove', { id: account.id })
    await request('/preferences/save', { accountAutoSwitchEnabled: previous.accountAutoSwitchEnabled, accountPoolIds: previous.accountPoolIds })
    if (before.activeId) await request('/accounts/activate', { id: before.activeId })
    permanentCredentials.delete(ak)
  }
}

test('browser login matches a permanent AK account and preserves its name, original ID, current selection and checked pool membership', async () => {
  await withPermanentAccount('HPUA_TEST_SERENA_EXISTING', { domainId: 'TEST_CROSS_DOMAIN', userId: 'TEST_CROSS_SERENA', userName: 'Serena_' }, async permanent => {
    await request('/accounts/activate', { id: permanent.id })
    await request('/preferences/save', { accountAutoSwitchEnabled: true, accountPoolIds: [permanent.id] })
    const before = accounts.readStore()
    const exchangesBefore = iamExchanges
    const session = await start()
    assert.equal((await callback(session.url, { code: 'TEST_INTEGRATION_AUTHORIZATION_CODE' })).status, 200)
    const status = await terminal(session.sessionId)
    assert.equal(status.stage, 'complete')
    assert.equal(status.added, false, 'browser authorization must match an existing AK/SK principal')
    assert.equal(status.accountId, permanent.id)
    const store = accounts.readStore()
    assert.equal(store.accounts.length, before.accounts.length)
    assert.equal(store.activeId, permanent.id)
    const saved = store.accounts.find(account => account.id === permanent.id)!
    assert.equal(saved.label, 'Serena_')
    assert.equal(saved.addedAt, permanent.addedAt)
    assert.equal(saved.authType, 'browser')
    assert.equal(saved.ak, sample.ak)
    assert.notEqual(saved.ak, permanent.ak)
    assert.equal(saved.securityToken, sample.securityToken)
    assert.equal(saved.browserAuth?.refreshToken, sample.refreshToken)
    assert.ok(iamExchanges > exchangesBefore, 'the old AK/SK principal is resolved independently')
    assert.deepEqual(readPreferences().accountPoolIds, [permanent.id])
    const pool = (await request('/accounts')).body
    assert.equal(pool.accounts.find(account => account.id === permanent.id).inPool, true)
    assertPublic(pool)
    assertPublic(status)
    const provider = new CredentialProvider()
    try { assert.equal((await provider.resolve()).accountId, permanent.id) } finally { provider.dispose() }
  })
})

test('normal account checks remember permanent STS principal identity for later browser authorization', async () => {
  const identity = { domainId: 'TEST_LIST_DOMAIN', userId: 'TEST_LIST_SERENA', userName: 'Serena_' }
  await withPermanentAccount('HPUA_TEST_LIST_IDENTITY', identity, async permanent => {
    assert.equal(accounts.readStore().accounts.find(account => account.id === permanent.id)?.identityKey, undefined)
    const checked = await request('/accounts/check', { id: permanent.id })
    assert.equal(checked.status, 200)
    assert.equal(checked.body.account.health.state, 'available')
    assert.equal(accounts.readStore().accounts.find(account => account.id === permanent.id)?.identityKey, accounts.accountIdentityKey(identity))
    assertPublic(checked.body)
  })
})

test('a known browser duplicate still discovers and merges its older permanent principal and migrates pool membership', async () => {
  const identity = { domainId: 'TEST_EXISTING_DUPLICATE_DOMAIN', userId: 'TEST_EXISTING_DUPLICATE_SERENA', userName: 'Serena_' }
  for (const activeBrowser of [false, true]) await withPermanentAccount(`HPUA_TEST_EXISTING_DUPLICATE_${activeBrowser}`, identity, async permanent => {
    const session = await start()
    await callback(session.url, { code: 'TEST_INTEGRATION_AUTHORIZATION_CODE' })
    const initial = await terminal(session.sessionId)
    assert.equal(initial.stage, 'complete')
    // Reproduce the already-created duplicate from older builds, independently
    // of whether this build correctly merges the first login.
    const disk = JSON.parse(await readFile(CREDENTIAL_PATH, 'utf8'))
    const browser = disk.accounts.find(account => account.id === initial.accountId)
    const duplicateId = 'browser-77777777-8888-4999-aaaa-bbbbbbbbbbbb'
    const original = { ...permanent }
    disk.accounts = disk.accounts.filter(account => account.id !== permanent.id && account.id !== initial.accountId)
    disk.accounts.push(original, { ...browser, id: duplicateId, label: '浏览器授权账号', addedAt: (permanent.addedAt ?? Date.now()) + 1000 })
    disk.activeId = activeBrowser ? duplicateId : permanent.id
    await writeFile(CREDENTIAL_PATH, JSON.stringify(disk), { mode: 0o600 })
    assert.equal(accounts.readStore().accounts.find(account => account.id === permanent.id)?.identityKey, undefined)
    await request('/preferences/save', { accountAutoSwitchEnabled: true, accountPoolIds: [activeBrowser ? permanent.id : duplicateId] })
    const repeated = await start()
    await callback(repeated.url, { code: 'TEST_INTEGRATION_AUTHORIZATION_CODE' })
    const status = await terminal(repeated.sessionId)
    assert.equal(status.stage, 'complete')
    assert.equal(status.added, false)
    const retainedId = activeBrowser ? duplicateId : permanent.id
    const removedId = activeBrowser ? permanent.id : duplicateId
    assert.equal(status.accountId, retainedId)
    const store = accounts.readStore()
    assert.equal(store.accounts.some(account => account.id === removedId), false)
    assert.equal(store.accounts.find(account => account.id === retainedId)?.label, 'Serena_')
    assert.equal(store.activeId, retainedId)
    assert.deepEqual(readPreferences().accountPoolIds, [retainedId])
    assert.equal(readPreferences().accountAutoSwitchEnabled, true)
    assertPublic(status)
  })
})

test('permanent and browser credentials for different users or domains remain separate despite identical display names', async () => {
  const identity = { domainId: 'TEST_SEPARATE_PERMANENT_DOMAIN', userId: 'TEST_SEPARATE_PERMANENT_USER', userName: 'Serena_' }
  await withPermanentAccount('HPUA_TEST_SEPARATE_PRINCIPAL', identity, async permanent => {
    for (const different of [{ ...identity, userId: 'TEST_OTHER_USER' }, { ...identity, domainId: 'TEST_OTHER_DOMAIN' }]) {
      selectedIdentity = different
      const count = accounts.readStore().accounts.length
      const session = await start()
      await callback(session.url, { code: 'TEST_INTEGRATION_AUTHORIZATION_CODE' })
      const status = await terminal(session.sessionId)
      assert.equal(status.stage, 'complete')
      assert.equal(status.added, true)
      assert.notEqual(status.accountId, permanent.id)
      assert.equal(accounts.readStore().accounts.length, count + 1)
      const retained = accounts.readStore().accounts.find(account => account.id === permanent.id)!
      assert.equal(retained.ak, permanent.ak)
      assert.equal(retained.authType, undefined)
      assert.equal(retained.label, 'Serena_')
      assertPublic(status)
    }
  })
})

async function isolatedAccountScenario(identity: typeof selectedIdentity, operation: () => Promise<void>) {
  const before = accounts.readStore()
  const preferences = (await request('/preferences')).body.preferences
  const previousIdentity = selectedIdentity
  const knownPermanent = new Map(permanentCredentials)
  selectedIdentity = identity
  try { await operation() } finally {
    identityMode = 'success'
    identityGates.clear()
    selectedIdentity = previousIdentity
    const known = new Set(before.accounts.map(account => account.id))
    for (const account of accounts.readStore().accounts.filter(account => !known.has(account.id))) await request('/accounts/remove', { id: account.id })
    await request('/preferences/save', { accountAutoSwitchEnabled: preferences.accountAutoSwitchEnabled, accountPoolIds: preferences.accountPoolIds })
    if (before.activeId) await request('/accounts/activate', { id: before.activeId })
    permanentCredentials.clear()
    for (const [ak, value] of knownPermanent) permanentCredentials.set(ak, value)
  }
}
async function authorizeCurrentIdentity() {
  const session = await start()
  assert.equal((await callback(session.url, { code: 'TEST_INTEGRATION_AUTHORIZATION_CODE' })).status, 200)
  const status = await terminal(session.sessionId)
  assert.equal(status.stage, 'complete')
  return status
}

test('enterprise-only accounts complete both code and ticket sign-in and expose their custom model', async () => {
  for (const method of ['code', 'ticket'] as const) {
    const identity = { domainId: 'TEST_ENTERPRISE_DOMAIN', userId: `TEST_ENTERPRISE_${method.toUpperCase()}`, userName: '企业用户' }
    await isolatedAccountScenario(identity, async () => {
      catalogMode = 'enterprise'
      try {
        const before = accounts.readStore().accounts.length
        const session = await start()
        const reply = await callback(session.url, method === 'code' ? { code: 'TEST_INTEGRATION_AUTHORIZATION_CODE' } : { secret: 'TEST_INTEGRATION_CALLBACK_SECRET', redirect: 'https://codearts.huaweicloud.com/portal/success' })
        assert.equal(reply.status, method === 'code' ? 200 : 307)
        const status = await terminal(session.sessionId)
        assert.equal(status.stage, 'complete')
        assert.equal(status.added, true)
        assert.equal(accounts.readStore().accounts.length, before + 1)
        assert.equal(accounts.readStore().accounts.find(account => account.id === status.accountId)?.identityKey, accounts.accountIdentityKey(identity))
        const refreshed = await request('/refresh')
        assert.equal(refreshed.body.ok, true)
        const models = await request('/models')
        assert.equal(models.body.source, 'gateway')
        assert.ok(models.body.models.some(model => model.id === 'enterprise-browser-model'))
        assertPublic(status)
      } finally { catalogMode = 'success' }
    })
  }
})

test('browser-first manual AK entry and same-principal AK rotation update the selected identity and preview writes nothing', async () => {
  const identity = { domainId: 'TEST_MANUAL_DOMAIN', userId: 'TEST_MANUAL_USER', userName: 'Serena_' }
  await isolatedAccountScenario(identity, async () => {
    const first = await authorizeCurrentIdentity()
    await accounts.renameAccount(first.accountId, 'Serena_')
    await request('/accounts/activate', { id: first.accountId })
    await request('/preferences/save', { accountAutoSwitchEnabled: true, accountPoolIds: [first.accountId] })
    const before = accounts.readStore()
    const original = before.accounts.find(account => account.id === first.accountId)!
    for (const ak of ['HPUA_TEST_MANUAL_FIRST', 'HPUA_TEST_MANUAL_ROTATED']) {
      permanentCredentials.set(ak, { sk: 'TEST_MANUAL_SECRET', identity })
      // Activation and the preceding AK replacement refresh the catalog in
      // the background. Let their baseline writes settle before measuring preview.
      assert.equal((await request('/refresh')).body.ok, true)
      const diskBefore = await readFile(CREDENTIAL_PATH, 'utf8')
      const preferenceBefore = readPreferences()
      const preview = await request('/accounts/preview', { text: JSON.stringify({ ak, sk: 'TEST_MANUAL_SECRET' }) })
      assert.equal(preview.status, 200)
      assert.equal(preview.body.accounts[0].existing, true)
      assert.equal(await readFile(CREDENTIAL_PATH, 'utf8'), diskBefore, 'preview cannot backfill or rewrite the account store')
      assert.deepEqual(readPreferences(), preferenceBefore)
      const result = await request('/accounts/add', { ak, sk: 'TEST_MANUAL_SECRET' })
      assert.equal(result.status, 200)
      assert.equal(result.body.added, false)
      assert.equal(result.body.id, first.accountId)
      const store = accounts.readStore()
      assert.equal(store.accounts.length, before.accounts.length)
      assert.equal(store.activeId, first.accountId)
      const saved = store.accounts.find(account => account.id === first.accountId)!
      assert.equal(saved.label, 'Serena_')
      assert.equal(saved.addedAt, original.addedAt)
      assert.equal(saved.ak, ak)
      assert.equal(saved.authType, undefined)
      assert.equal(saved.identityKey, accounts.accountIdentityKey(identity))
      for (const field of ['securityToken', 'expiresAt', 'browserAuth']) assert.equal(field in saved, false)
      assert.deepEqual(readPreferences().accountPoolIds, [first.accountId])
      assertPublic(preview.body)
      assertPublic(result.body)
    }
  })
})

test('manual account identity comes from its own verified credentials and cannot be forged in the payload', async () => {
  const identity = { domainId: 'TEST_FORGED_DOMAIN', userId: 'TEST_FORGED_BROWSER', userName: 'Serena_' }
  await isolatedAccountScenario(identity, async () => {
    const browser = await authorizeCurrentIdentity()
    const otherIdentity = { ...identity, userId: 'TEST_FORGED_OTHER_USER' }
    const ak = 'HPUA_TEST_FORGED_PRINCIPAL'
    permanentCredentials.set(ak, { sk: 'TEST_FORGED_SECRET', identity: otherIdentity })
    const added = await request('/accounts/add', { ak, sk: 'TEST_FORGED_SECRET', identityKey: accounts.accountIdentityKey(identity) })
    assert.equal(added.status, 200)
    assert.equal(added.body.added, true)
    assert.notEqual(added.body.id, browser.accountId)
    assert.equal(accounts.readStore().accounts.find(account => account.id === added.body.id)?.identityKey, accounts.accountIdentityKey(otherIdentity))
    const before = accounts.readStore()
    const rejected = await request('/accounts/add', { ak: 'HPUA_TEST_UNREGISTERED', sk: 'TEST_UNREGISTERED_SECRET', identityKey: accounts.accountIdentityKey(identity) })
    assert.ok(rejected.status >= 400)
    assert.deepEqual(accounts.readStore(), before)
    assertPublic(added.body)
    assertPublic(rejected.body)
  })
})

test('reimporting the original permanent key after an active browser UUID merge preserves one principal and routing after process reload', async () => {
  const identity = { domainId: 'TEST_RESTORE_UUID_DOMAIN', userId: 'TEST_RESTORE_UUID_USER', userName: 'Serena_' }
  await isolatedAccountScenario(identity, async () => {
    const browser = await authorizeCurrentIdentity()
    const ak = 'HPUA_TEST_RESTORE_REMOVED_ORIGINAL'
    permanentCredentials.set(ak, { sk: 'TEST_RESTORE_REMOVED_SECRET', identity })
    const permanent = await accounts.addAccount({ ak, sk: 'TEST_RESTORE_REMOVED_SECRET', label: 'Serena_' })
    await request('/accounts/activate', { id: browser.accountId })
    await request('/preferences/save', { accountAutoSwitchEnabled: true, accountPoolIds: [permanent.account.id] })
    const merged = await authorizeCurrentIdentity()
    assert.equal(merged.accountId, browser.accountId)
    assert.equal(accounts.readStore().accounts.some(account => account.id === permanent.account.id), false)
    const count = accounts.readStore().accounts.length
    const imported = await request('/accounts/import', { text: JSON.stringify({ ak, sk: 'TEST_RESTORE_REMOVED_SECRET' }) })
    assert.equal(imported.status, 200)
    assert.equal(imported.body.added, 0)
    assert.equal(accounts.readStore().accounts.length, count)
    const saved = accounts.readStore().accounts.find(account => account.id === browser.accountId)!
    assert.equal(saved.ak, ak)
    assert.equal(saved.label, 'Serena_')
    assert.equal(accounts.readStore().activeId, browser.accountId)
    assert.deepEqual(readPreferences().accountPoolIds, [browser.accountId])
    const accountModuleUrl = new URL('../src/accounts.ts', import.meta.url).href
    const preferenceModuleUrl = new URL('../src/preferences.ts', import.meta.url).href
    const code = `const a=await import(${JSON.stringify(accountModuleUrl)});const p=await import(${JSON.stringify(preferenceModuleUrl)});const s=a.readStore();console.log(JSON.stringify({activeId:s.activeId,count:s.accounts.length,label:s.accounts.find(x=>x.id===s.activeId)?.label,pool:p.readPreferences().accountPoolIds,enabled:p.readPreferences().accountAutoSwitchEnabled}));`
    const reloaded = JSON.parse(execFileSync(process.execPath, ['--import', 'tsx/esm', '--input-type=module', '-e', code], { cwd: new URL('../', import.meta.url), encoding: 'utf8', env: process.env }))
    assert.deepEqual(reloaded, { activeId: browser.accountId, count, label: 'Serena_', pool: [browser.accountId], enabled: true })
    assertPublic(imported.body)
  })
})

test('mixed same-principal JSON imports deduplicate in both orders after independently verifying each credential', async () => {
  for (const permanentFirst of [false, true]) {
    const identity = { domainId: 'TEST_MIXED_JSON_DOMAIN', userId: `TEST_MIXED_JSON_${permanentFirst}`, userName: 'Serena_' }
    await isolatedAccountScenario(identity, async () => {
      const first = await authorizeCurrentIdentity()
      const browser = accounts.readStore().accounts.find(account => account.id === first.accountId)!
      await request('/accounts/remove', { id: first.accountId })
      const ak = `HPUA_TEST_MIXED_JSON_${permanentFirst}`
      permanentCredentials.set(ak, { sk: 'TEST_MIXED_JSON_SECRET', identity })
      const permanent = { ak, sk: 'TEST_MIXED_JSON_SECRET', label: 'Serena_', identityKey: accounts.accountIdentityKey(identity) }
      const entries = permanentFirst ? [permanent, browser] : [browser, permanent]
      const text = JSON.stringify({ version: 2, accounts: entries })
      const before = accounts.readStore().accounts.length
      const result = await request('/accounts/import', { text })
      assert.equal(result.status, 200)
      const matches = accounts.readStore().accounts.filter(account => account.identityKey === accounts.accountIdentityKey(identity))
      assert.equal(matches.length, 1, `permanentFirst=${permanentFirst}`)
      assert.equal(accounts.readStore().accounts.length, before + 1)
      assert.equal(matches[0].label, 'Serena_')
      assertPublic(result.body)
    })
  }
})

test('optional list identity failures and incomplete replies retain readable credit and health', async () => {
  for (const mode of ['failure', 'incomplete'] as const) {
    const identity = { domainId: 'TEST_OPTIONAL_LIST_DOMAIN', userId: `TEST_OPTIONAL_LIST_${mode}`, userName: 'Serena_' }
    await isolatedAccountScenario(identity, async () => {
      const ak = `HPUA_TEST_OPTIONAL_LIST_${mode}`
      permanentCredentials.set(ak, { sk: 'TEST_OPTIONAL_LIST_SECRET', identity, opaque: true })
      const permanent = await accounts.addAccount({ ak, sk: 'TEST_OPTIONAL_LIST_SECRET', label: 'Serena_' })
      identityMode = mode
      const checked = await request('/accounts/check', { id: permanent.account.id })
      assert.equal(checked.status, 200)
      assert.equal(checked.body.account.credit.remain, 950)
      assert.equal(checked.body.account.health.state, 'available')
      assert.equal(checked.body.account.error, null)
      assert.equal(accounts.readStore().accounts.find(account => account.id === permanent.account.id)?.identityKey, undefined)
      assertPublic(checked.body)
    })
  }
})

test('a delayed list identity cannot resurrect a deleted account or backfill credentials changed during the lookup', async () => {
  for (const mutation of ['remove', 'replace'] as const) {
    const identity = { domainId: 'TEST_LIST_RACE_DOMAIN', userId: `TEST_LIST_RACE_${mutation}`, userName: 'Serena_' }
    await isolatedAccountScenario(identity, async () => {
      const ak = `HPUA_TEST_LIST_RACE_${mutation}`
      permanentCredentials.set(ak, { sk: 'TEST_LIST_RACE_OLD_SECRET', identity, opaque: true })
      const permanent = await accounts.addAccount({ ak, sk: 'TEST_LIST_RACE_OLD_SECRET' })
      let enter!: () => void, release!: () => void
      const entered = new Promise<void>(resolve => { enter = resolve })
      const gate = new Promise<void>(resolve => { release = resolve })
      identityGates.set(`TEST_IAM_TEMP_${ak}`, { entered: enter, release: gate })
      const checked = request('/accounts/check', { id: permanent.account.id })
      try {
        await entered
        if (mutation === 'remove') await request('/accounts/remove', { id: permanent.account.id })
        else {
          permanentCredentials.set(ak, { sk: 'TEST_LIST_RACE_NEW_SECRET', identity: { ...identity, userId: 'TEST_LIST_RACE_REPLACED_USER' }, opaque: true })
          await accounts.addAccount({ ak, sk: 'TEST_LIST_RACE_NEW_SECRET' })
        }
      } finally { release() }
      assert.equal((await checked).status, 200)
      const saved = accounts.readStore().accounts.find(account => account.id === permanent.account.id)
      if (mutation === 'remove') assert.equal(saved, undefined)
      else { assert.equal(saved?.sk, 'TEST_LIST_RACE_NEW_SECRET'); assert.equal(saved?.identityKey, undefined) }
    })
  }
})

test('invalid permanent legacy credentials do not block an already verified browser but cannot permit an unverified duplicate', async () => {
  const identity = { domainId: 'TEST_INVALID_PERMANENT_DOMAIN', userId: 'TEST_INVALID_PERMANENT_BROWSER', userName: 'Serena_' }
  await isolatedAccountScenario(identity, async () => {
    const browser = await authorizeCurrentIdentity()
    await accounts.addAccount({ ak: 'HPUA_TEST_INVALID_LEGACY', sk: 'TEST_INVALID_LEGACY_SECRET' })
    const repeated = await authorizeCurrentIdentity()
    assert.equal(repeated.accountId, browser.accountId)
    assert.equal(repeated.added, false)
    const before = accounts.readStore()
    selectedIdentity = { ...identity, userId: 'TEST_INVALID_PERMANENT_UNMATCHED' }
    const session = await start()
    await callback(session.url, { code: 'TEST_INTEGRATION_AUTHORIZATION_CODE' })
    const status = await terminal(session.sessionId)
    assert.equal(status.stage, 'failed')
    assert.deepEqual(accounts.readStore(), before)
    assertPublic(status)
  })
})

test('preview never consumes a near-expiry or expired browser refresh token, while confirmed import can renew once', async () => {
  const identity = { domainId: 'TEST_PREVIEW_REFRESH_DOMAIN', userId: 'TEST_PREVIEW_REFRESH_USER', userName: 'Serena_' }
  await isolatedAccountScenario(identity, async () => {
    const authorized = await authorizeCurrentIdentity()
    // Finish any first-discovery baseline write before asserting that preview is read-only.
    await request('/refresh')
    for (const expired of [false, true]) {
      const disk = JSON.parse(await readFile(CREDENTIAL_PATH, 'utf8'))
      const account = disk.accounts.find(account => account.id === authorized.accountId)
      account.expiresAt = new Date(Date.now() + (expired ? -60_000 : 60_000)).toISOString()
      await writeFile(CREDENTIAL_PATH, JSON.stringify(disk), { mode: 0o600 })
      const source = JSON.stringify({ version: 2, accounts: [account] })
      const before = await readFile(CREDENTIAL_PATH, 'utf8')
      const preferences = readPreferences()
      const exchanges = tokenExchanges
      const preview = await request('/accounts/preview', { text: source })
      assert.equal(preview.status, 200)
      assert.equal(tokenExchanges, exchanges, 'a read-only preview must never rotate an upstream refresh token')
      assert.equal(await readFile(CREDENTIAL_PATH, 'utf8'), before)
      assert.deepEqual(readPreferences(), preferences)
      if (!expired) {
        assert.equal(preview.body.accounts[0].existing, true)
        assert.equal(preview.body.accounts[0].verificationPending, undefined)
      } else {
        assert.equal(preview.body.accounts[0].verificationPending, true)
        assert.ok(!Object.hasOwn(preview.body.accounts[0], 'existing'), 'a stale local ID cannot establish membership')
        const confirmed = await request('/accounts/import', { text: source })
        assert.equal(confirmed.status, 200)
        assert.equal(tokenExchanges, exchanges + 1)
        const restored = accounts.readStore().accounts.find(account => account.id === authorized.accountId)!
        assert.ok(Date.parse(restored.expiresAt!) > Date.now() + 300_000)
        assert.notEqual(restored.browserAuth?.refreshToken, account.browserAuth.refreshToken)
        assert.equal(restored.identityKey, accounts.accountIdentityKey(identity))
        assertPublic(confirmed.body)
      }
      assertPublic(preview.body)
    }
  })
})

test('an expired backup cannot establish an identity during mixed preview or bypass verification on confirmation', async () => {
  const identity = { domainId: 'TEST_BACKUP_DOMAIN', userId: 'TEST_BACKUP_USER', userName: '浏览器账号' }
  await isolatedAccountScenario(identity, async () => {
    const authorized = await authorizeCurrentIdentity()
    await request('/refresh')
    const before = accounts.readStore()
    const browser = before.accounts.find(account => account.id === authorized.accountId)!
    const other = { ...identity, userId: 'TEST_BACKUP_OTHER_USER', userName: '另一个账号' }
    const normal = { ak: 'TEST_BACKUP_OTHER_AK', sk: 'TEST_BACKUP_OTHER_SK', label: other.userName }
    permanentCredentials.set(normal.ak, { sk: normal.sk, identity: other })
    const expired = { ...browser, label: identity.userName, expiresAt: new Date(Date.now() - 60000).toISOString(),
      identityKey: accounts.accountIdentityKey(other) }
    const text = JSON.stringify({ accounts: [expired, normal] })
    const exchanges = tokenExchanges
    const preview = await request('/accounts/preview', { text })
    assert.equal(preview.status, 200)
    assert.equal(preview.body.total, 2)
    assert.deepEqual(preview.body.accounts, [
      { index: 0, label: expired.label, akMasked: accounts.maskKey(expired.ak), verificationPending: true },
      { index: 1, label: normal.label, akMasked: accounts.maskKey(normal.ak), existing: false },
    ])
    assert.equal(tokenExchanges, exchanges)
    assertPublic(preview.body)
    assert.deepEqual(accounts.readStore(), before)
    const ticket = { ...expired, browserAuth: { clientId: browser.browserAuth!.clientId, authorizationMethod: 'ticket' } }
    const rejected = await request('/accounts/preview', { text: JSON.stringify([ticket]) })
    assert.equal(rejected.status, 400)
    assert.match(rejected.body.error, /第 1 个账号.*无法续期/)
    assert.equal(tokenExchanges, exchanges)
    assertPublic(rejected.body)
    const reordered = JSON.stringify({ accounts: [normal, expired] })
    tokenMode = 'failure'
    try {
      const failed = await request('/accounts/import', { text: reordered })
      assert.equal(failed.status, 400)
      assert.match(failed.body.error, /第 2 个账号.*续期/)
      assert.equal(tokenExchanges, exchanges + 1)
      assert.deepEqual(accounts.readStore(), before)
      assertPublic(failed.body)
    } finally { tokenMode = 'success' }
    const result = await request('/accounts/import', { text })
    assert.equal(result.status, 400)
    assert.match(result.body.error, /第 1 个账号.*身份验证失败/)
    assert.equal(tokenExchanges, exchanges + 2)
    assert.deepEqual(accounts.readStore(), before, 'a failed verification must not partially import a mixed backup')
    assertPublic(result.body)
  })
})

test('an imported local ID cannot delete an unrelated unknown account even when the imported principal is already known', async () => {
  const identity = { domainId: 'TEST_JSON_COLLISION_DOMAIN', userId: 'TEST_JSON_COLLISION_KNOWN', userName: 'Serena_' }
  await isolatedAccountScenario(identity, async () => {
    const browser = await authorizeCurrentIdentity()
    const unknown = await accounts.addAccount({ ak: 'HPUA_TEST_JSON_COLLISION_UNKNOWN', sk: 'TEST_JSON_COLLISION_UNKNOWN_SECRET', label: '必须保留的其他账号' })
    await request('/accounts/activate', { id: browser.accountId })
    await request('/preferences/save', { accountAutoSwitchEnabled: true, accountPoolIds: [unknown.account.id] })
    // Activation starts a separate asynchronous catalog sync. Isolate its writes from the rejected import.
    assert.equal((await request('/refresh')).body.ok, true)
    const ak = 'HPUA_TEST_JSON_COLLISION_NEW_KNOWN_KEY'
    permanentCredentials.set(ak, { sk: 'TEST_JSON_COLLISION_KNOWN_SECRET', identity })
    const text = JSON.stringify({ accounts: [{ id: unknown.account.id, ak, sk: 'TEST_JSON_COLLISION_KNOWN_SECRET', identityKey: accounts.accountIdentityKey(identity) }] })
    const before = await readFile(CREDENTIAL_PATH, 'utf8')
    const preferences = readPreferences()
    for (const route of ['/accounts/preview', '/accounts/import']) {
      const result = await request(route, { text })
      assert.equal(result.status, 400)
      assert.equal(await readFile(CREDENTIAL_PATH, 'utf8'), before)
      assert.deepEqual(readPreferences(), preferences)
      const store = accounts.readStore()
      assert.equal(store.accounts.find(account => account.id === unknown.account.id)?.ak, unknown.account.ak)
      assert.equal(store.activeId, browser.accountId)
      assertPublic(result.body)
    }
  })
})

afterAll(async () => {
  await Promise.allSettled(disposers.reverse().map(dispose => Promise.resolve().then(dispose)))
  server.closeAllConnections()
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  globalThis.fetch = originalFetch
  await rm(scratch, { recursive: true, force: true })
  for (const [key, value] of savedEnvironment) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
})
