/** Host caches and HTTP boundaries, using temporary storage and fake gateway methods. */
import assert from 'node:assert/strict'
import { afterAll, test, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'

vi.mock('node:os', async original => ({ ...await original<typeof import('node:os')>(), homedir: () => process.env.APPDATA! }))
const scratch = mkdtempSync(join(tmpdir(), 'dca-runtime-'))
process.env.APPDATA = scratch
process.env.DSH_CODEARTS_LEGACY_CONFIG_DIR = join(scratch, 'legacy')
process.env.DSH_CONNECT_CODEARTS_LEGACY_CREDENTIAL = join(scratch, 'legacy.json')
const { CredentialProvider, CredentialError } = await import('../src/credentials.ts')
const { MadaoClient, MODELS_PATH, TENANT_SETTINGS_PATH, CREDIT_STATISTICS_PATH, BENEFITS_PATH, BENEFIT_CLAIM_PATH, THINKING_VARIANTS_PATH } = await import('../src/gateway.ts')
const accounts = await import('../src/accounts.ts')
const { getSts } = await import('../src/sts.ts')
const resolvedKey = { ak: 'TEST_RUNTIME_AK', sk: 'TEST_RUNTIME_SK', securityToken: 'TEST_RUNTIME_TOKEN' }
vi.spyOn(CredentialProvider.prototype, 'resolve').mockImplementation(async () => {
  if (credentialUnavailable) throw new CredentialError('test credential failure')
  return { key: resolvedKey, source: 'env', label: 'Test' }
})
vi.mock('../src/sts.js', () => ({ getSts: vi.fn(async (ak: string, sk: string) => ({ ak, sk, securityToken: 'TEST_STS_TOKEN', expiresAt: new Date(Date.now() + 3_600_000).toISOString() })) }))
const reads: Array<{ credentials: typeof resolvedKey }> = []
let credit = 50
let creditUnavailable = false
let credentialUnavailable = false
let modelEnabled = true
let benefitRead: (() => Promise<unknown>) | undefined
vi.spyOn(MadaoClient.prototype, 'getJson').mockImplementation(async function (this: { credentials: typeof resolvedKey }, path: string) {
  if (path === MODELS_PATH) return { builtinModels: [{ model_id: 'test-runtime-model', model_name: 'Test', context_window: 131072, max_tokens: 32768, enabled: modelEnabled }] }
  if (path === TENANT_SETTINGS_PATH) return { third_party_model_enabled: false }
  if (path === CREDIT_STATISTICS_PATH) {
    reads.push(this)
    if (creditUnavailable) throw Object.assign(new Error('connection reset during credit read'), { code: 'ECONNRESET' })
    const remain = credit
    return { metrics: [{ name: 'usageTotalPackageCredit', package_credit_amount: 100, package_credit_used: 100 - remain, package_credit_remain: remain }] }
  }
  if (path === BENEFITS_PATH && benefitRead) return benefitRead()
  return []
})
const claimPosts: unknown[] = []
vi.spyOn(MadaoClient.prototype, 'postJson').mockImplementation(async (path, body) => {
  if (path === BENEFIT_CLAIM_PATH) claimPosts.push(body)
  return path === THINKING_VARIANTS_PATH ? { variants: {} } : { code: 0 }
})
const { apply } = await import('../src/index.ts')
const disposers: Array<() => unknown> = []
const effect = (fn: () => unknown) => { const cleanup = fn(); if (typeof cleanup === 'function') disposers.push(cleanup as () => unknown); return () => {} }
const routes = new Map<string, (req: any, res: any) => void>()
const emitted: unknown[] = []
apply({ effect, get() {}, emit(...args) { emitted.push(args) }, inject: (_deps, callback) => callback({ effect, webServer: { register: route => { routes.set(route.path, route.handler); return () => {} } } }) }, { registerProvider: false })
function request(path: string, body?: unknown, headers = {}, url = `/plugins/dsh-codearts-dock${path}`, socket = {}) {
  return new Promise<{ status: number; body: Record<string, any> }>(resolve => {
    const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { method: body === undefined ? 'GET' : 'POST', url, headers, socket: { remoteAddress: '127.0.0.1', ...socket } })
    let status = 0
    routes.get(`/plugins/dsh-codearts-dock${path}`)!(req, { setHeader() {}, writeHead(value) { status = value }, end(text) { resolve({ status, body: JSON.parse(text) }) } })
  })
}
afterAll(async () => {
  for (const dispose of disposers.reverse()) await dispose()
  vi.restoreAllMocks()
  rmSync(scratch, { recursive: true, force: true })
})

test('read-only clients reuse an unchanged identity and rebuild when only the secret rotates', async () => {
  await request('/account')
  const first = reads.at(-1)!
  await request('/account')
  assert.equal(reads.at(-1), first)
  resolvedKey.sk = 'TEST_RUNTIME_ROTATED_SK'
  await request('/account')
  assert.notEqual(reads.at(-1), first)
  assert.equal(reads.at(-1)!.credentials.sk, resolvedKey.sk)
  assert.equal(first.credentials.sk, 'TEST_RUNTIME_SK', 'a new secret cannot change the identity of an in-flight client')
})

test('/account returns a fixed health state for credential and credit-read failures', async () => {
  try {
    creditUnavailable = true
    const creditResult = await request('/account')
    assert.equal(creditResult.status, 200)
    assert.equal(creditResult.body.ok, true, 'a failed optional balance read does not imply that credentials are unusable')
    assert.equal(creditResult.body.credit, null)
    assert.equal(creditResult.body.health.state, 'network')

    creditUnavailable = false
    credentialUnavailable = true
    const credentialResult = await request('/account')
    assert.equal(credentialResult.status, 200)
    assert.equal(credentialResult.body.ok, false)
    assert.equal(credentialResult.body.stage, 'credentials')
    assert.equal(credentialResult.body.health.state, 'credentials')
  } finally {
    creditUnavailable = false
    credentialUnavailable = false
  }
})

test('a health cache cannot outlive a credential update made by another caller', async () => {
  const { account } = await accounts.addAccount({ ak: 'TEST_HEALTH_AK', sk: 'TEST_HEALTH_SK' })
  credit = 50
  await request('/accounts/check', { id: account.id })
  const before = reads.length
  await accounts.addAccount({ ak: account.ak, sk: 'TEST_HEALTH_ROTATED_SK' })
  credit = 75
  const result = await request('/accounts')
  assert.equal(result.body.accounts.find(entry => entry.id === account.id).credit.remain, 75)
  assert.equal(reads.length, before + 1)
})

test('credential pairs containing separators cannot collide in the STS cache', async () => {
  const { account } = await accounts.addAccount({ ak: 'TEST_COLLISION:LEFT', sk: 'RIGHT' })
  await request('/accounts')
  const before = vi.mocked(getSts).mock.calls.length
  await accounts.addAccount({ id: account.id, ak: 'TEST_COLLISION', sk: 'LEFT:RIGHT' })
  await request('/accounts')
  assert.deepEqual(vi.mocked(getSts).mock.calls.slice(before).map(args => args.slice(0, 2)), [['TEST_COLLISION', 'LEFT:RIGHT']])
})

test('concurrent account and check-in reads share one pending STS exchange', async () => {
  const { account } = await accounts.addAccount({ ak: 'TEST_PENDING_AK', sk: 'TEST_PENDING_SK' })
  const original = vi.mocked(getSts).getMockImplementation()!
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  vi.mocked(getSts).mockImplementation(async (...args) => { await gate; return original(...args) })
  const before = vi.mocked(getSts).mock.calls.length
  try {
    const health = request('/accounts/check', { id: account.id })
    const checkin = request('/checkin')
    await new Promise(setImmediate)
    release()
    await Promise.all([health, checkin])
    assert.equal(vi.mocked(getSts).mock.calls.slice(before).filter(([ak]) => ak === account.ak).length, 1)
  } finally { release(); vi.mocked(getSts).mockImplementation(original) }
})

test('HTTP routes reject an absolute request target that escapes the registered route', async () => {
  const result = await request('/status', undefined, {}, 'https://other.invalid/plugins/dsh-codearts-dock/status')
  assert.equal(result.status, 400)
})

test('sensitive routes refuse rebound domains even when Host and Origin match', async () => {
  for (const host of ['attacker.example:52427', 'remote.localhost:52427', 'localhost.attacker.example:52427', '127.0.0.1@attacker.example:52427', '127.0.0.1:52427/path']) {
    for (const origin of [undefined, `http://${host}`]) {
      const response = await request('/accounts/export', {}, { host, ...(origin ? { origin } : {}), 'sec-fetch-site': 'same-origin' })
      assert.equal(response.status, 403, host)
      assert.equal(response.body.text, undefined)
    }
  }
  for (const host of ['127.0.0.1:52427', 'localhost:52427', '[::1]:52427', '127.0.0.2:52427']) {
    assert.equal((await request('/status', undefined, { host, origin: `http://${host}` })).status, 200)
  }
  assert.equal((await request('/status', undefined, { host: 'localhost:52427', origin: 'https://localhost:52427' })).status, 403)
  assert.equal((await request('/status', undefined, { host: 'localhost:52427', origin: 'https://localhost:52427' }, undefined, { encrypted: true, localPort: 52427 })).status, 200)
  assert.equal((await request('/status', undefined, { host: 'localhost:52428' }, undefined, { localPort: 52427 })).status, 403)
})

test('an authoritative empty catalog can recover, persist and notify exactly once', async () => {
  await request('/refresh')
  modelEnabled = false
  await request('/refresh')
  assert.equal((await request('/models')).body.models.length, 0)
  const before = emitted.length
  modelEnabled = true
  const restored = await request('/refresh')
  assert.equal(restored.body.ok, true)
  assert.ok(emitted.length > before)
  const saved = JSON.parse(readFileSync(join(scratch, 'dsh-codearts-dock', 'catalog.json'), 'utf8'))
  assert.equal(saved.models.length, 1)
  assert.equal((await request('/models')).body.models.length, 1)
  const after = emitted.length
  await request('/refresh')
  assert.equal(emitted.length, after)
})

test('removing an account cancels its queued single-account claim before any POST', async () => {
  await accounts.clearAccounts()
  const a = (await accounts.addAccount({ ak: 'TEST_QUEUED_AK_A', sk: 'TEST_QUEUED_SK_A' })).account
  const b = (await accounts.addAccount({ ak: 'TEST_QUEUED_AK_B', sk: 'TEST_QUEUED_SK_B' })).account
  let enter!: () => void, release!: () => void
  const entered = new Promise<void>(resolve => { enter = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  let first = true
  benefitRead = async () => {
    if (first) { first = false; enter(); await gate }
    return [{ campaignId: 34, title: '每日签到', claimable: true, extra: { triggerMode: 'MANUAL_CLAIM' } }]
  }
  const before = claimPosts.length
  const firstClaim = request('/checkin/claim', { id: a.id })
  await entered
  const queued = request('/checkin/claim', { id: b.id })
  await new Promise(setImmediate)
  await request('/accounts/remove', { id: b.id })
  try {
    release()
    const [completed, cancelled] = await Promise.all([firstClaim, queued])
    assert.equal(completed.body.claimed, true)
    assert.equal(cancelled.body.claimed, false)
    assert.match(cancelled.body.reason, /移除/)
    assert.equal(claimPosts.length - before, 1)
    const { readCheckinState } = await import('../src/checkin.ts')
    assert.equal(readCheckinState().accounts[b.id], undefined)
    assert.equal(readCheckinState().readFailures[b.id], undefined)
  } finally { release(); benefitRead = undefined }
})

test('invalid explicit campaign or account IDs do not trigger a claim against a fallback target', async () => {
  const before = claimPosts.length
  let benefitReads = 0
  benefitRead = async () => {
    benefitReads++
    return [{ campaignId: 1, title: 'test', claimable: true, extra: { triggerMode: 'MANUAL_CLAIM' } }]
  }
  try {
    for (const id of [null, '', '   ', false, 42, {}, []]) {
      assert.equal((await request('/checkin/claim', { id })).status, 400)
    }
    for (const campaignId of [true, null, [1], {}, 0, -1, '1.0', '1e0', Number.MAX_SAFE_INTEGER + 1]) {
      assert.equal((await request('/claim', { campaignId })).status, 400)
    }
    assert.equal(benefitReads, 0)
    assert.equal(claimPosts.length, before)
  } finally { benefitRead = undefined }
})

test('a missing or invalid rename value cannot erase a saved label', async () => {
  const { account } = await accounts.addAccount({ ak: 'TEST_LABEL_AK', sk: 'TEST_LABEL_SK', label: 'Visible' })
  for (const label of [undefined, 0, null, []]) {
    assert.equal((await request('/accounts/rename', { id: account.id, label })).status, 400)
  }
  assert.equal(accounts.readStore().accounts.find(a => a.id === account.id)?.label, 'Visible')
  assert.equal((await request('/accounts/rename', { id: 'missing', label: 'name' })).status, 404)
  assert.equal((await request('/accounts/rename', { id: account.id, label: '' })).status, 200)
  assert.equal(accounts.readStore().accounts.find(a => a.id === account.id)?.label, undefined)
})

test('a full clear rejects malformed payloads and clears membership before an account is re-added', async () => {
  const { account } = await accounts.addAccount({ ak: 'TEST_CLEAR_AK', sk: 'TEST_CLEAR_SK' })
  await request('/preferences/save', { accountAutoSwitchEnabled: true, accountPoolIds: [account.id] })
  assert.equal((await request('/clear', null)).status, 400)
  assert.ok(accounts.readStore().accounts.length)
  assert.equal((await request('/clear', {})).status, 200)
  assert.deepEqual(accounts.readStore().accounts, [])
  const preferences = (await request('/preferences')).body.preferences
  assert.deepEqual(preferences.accountPoolIds, [])
  assert.equal(preferences.accountAutoSwitchEnabled, false)
  await accounts.addAccount(account)
  assert.equal((await request('/accounts')).body.accounts[0].inPool, false)
})

test('a cached check-in expires at Beijing midnight even inside the one-minute credit cache window', async () => {
  await accounts.clearAccounts()
  await accounts.addAccount({ ak: 'TEST_MIDNIGHT_AK', sk: 'TEST_MIDNIGHT_SK' })
  let signed = true
  benefitRead = async () => [{ campaignId: 34, title: '每日签到', status: signed ? 'CONFIRMED' : 'ELIGIBLE', claimable: !signed, extra: { triggerMode: 'MANUAL_CLAIM' } }]
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    vi.setSystemTime(new Date('2026-12-11T23:59:59+08:00'))
    const previous = (await request('/accounts')).body
    assert.equal(previous.accounts[0].checkin.claimedToday, true)
    assert.equal(previous.today.done, 1, 'claims from other clients also count')
    signed = false
    vi.setSystemTime(new Date('2026-12-12T00:00:01+08:00'))
    const current = (await request('/accounts')).body
    assert.equal(current.accounts[0].checkin.claimable, true)
    assert.equal(current.today.done, 0)
  } finally { vi.useRealTimers(); benefitRead = undefined }
})

test('a prepared single-account claim stops if the selected account is updated during eligibility reads', async () => {
  await accounts.clearAccounts()
  const { account } = await accounts.addAccount({ ak: 'TEST_REPLACED_AK', sk: 'TEST_REPLACED_SK' })
  const before = claimPosts.length
  let first = true
  benefitRead = async () => {
    if (first) {
      first = false
      await accounts.addAccount({ id: account.id, ak: account.ak, sk: 'TEST_UPDATED_SK' })
    }
    return [{ campaignId: 34, title: '每日签到', claimable: true, extra: { triggerMode: 'MANUAL_CLAIM' } }]
  }
  try {
    const result = await request('/checkin/claim', { id: account.id })
    assert.equal(result.body.claimed, false)
    assert.equal(claimPosts.length, before)
    const { readCheckinState } = await import('../src/checkin.ts')
    assert.equal(readCheckinState().accounts[account.id], undefined)
    assert.equal(readCheckinState().readFailures[account.id], undefined)
  } finally { benefitRead = undefined }
})

test.each(['midnight', 'rotation'])('direct claims stop before submitting after %s during eligibility checks', async change => {
  const before = claimPosts.length
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-31T23:59:59.999+08:00'))
  vi.stubEnv('CODEARTS_DOCK_AK', resolvedKey.ak)
  vi.stubEnv('CODEARTS_DOCK_SK', resolvedKey.sk)
  benefitRead = async () => {
    if (change === 'midnight') vi.setSystemTime(Date.now() + 1)
    else vi.stubEnv('CODEARTS_DOCK_SK', 'TEST_NEW_SECRET')
    return [{ campaignId: 34, title: '每日签到', claimable: true, extra: { triggerMode: 'MANUAL_CLAIM' } }]
  }
  try {
    const result = await request('/claim', { campaignId: 34 })
    assert.equal(claimPosts.length, before)
    assert.equal(result.body.ok, false)
    assert.match(result.body.error, /取消|变更/)
  } finally { vi.useRealTimers(); vi.unstubAllEnvs(); benefitRead = undefined }
})

test('the legacy single-campaign route and account check-in share a durable reservation', async () => {
  await accounts.clearAccounts()
  const { account } = await accounts.addAccount({ ak: 'TEST_CLAIM_AK', sk: 'TEST_CLAIM_SK' })
  const before = claimPosts.length
  const resolved = { key: { ...resolvedKey, ak: account.ak, sk: account.sk }, source: 'file' as const, label: 'Test', accountId: account.id }
  benefitRead = async () => [{ campaignId: 34, title: '每日签到', claimable: true, extra: { triggerMode: 'MANUAL_CLAIM' } }]
  try {
    vi.mocked(CredentialProvider.prototype.resolve).mockResolvedValueOnce(resolved)
    assert.deepEqual((await request('/claim', { campaignId: 34 })).body, { ok: true, reply: { code: 0 } })
    assert.equal((await request('/checkin/claim', { id: account.id })).body.claimed, false)
    vi.mocked(CredentialProvider.prototype.resolve).mockResolvedValueOnce(resolved)
    assert.equal((await request('/claim', { campaignId: 34 })).body.ok, false)
    assert.equal(claimPosts.length, before + 1)
  } finally { benefitRead = undefined }
})

test.each(['midnight', 'remove', 'rotation'])('the check-in roster reconciles %s while waiting for upstream', async change => {
  await accounts.clearAccounts()
  const { account } = await accounts.addAccount({ ak: 'TEST_STATUS_AK', sk: 'TEST_STATUS_SK' })
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-31T23:59:59.999+08:00'))
  benefitRead = async () => {
    if (change === 'midnight') vi.setSystemTime(Date.now() + 1)
    if (change === 'remove') await accounts.removeAccount(account.id)
    if (change === 'rotation') await accounts.addAccount({ ak: account.ak, sk: 'TEST_ROTATED_STATUS_SK' })
    return [{ campaignId: 34, title: '每日签到', status: 'CONFIRMED', extra: { triggerMode: 'MANUAL_CLAIM' } }]
  }
  try {
    const result = await request('/checkin')
    assert.equal(result.status, 200)
    assert.equal(result.body.today.total, change === 'remove' ? 0 : 1)
    assert.equal(result.body.today.done, 0)
    if (change === 'remove') assert.deepEqual(result.body.accounts, [])
    else {
      assert.equal(result.body.accounts[0].state, null)
      assert.match(result.body.accounts[0].error, /变更/)
    }
  } finally { vi.useRealTimers(); benefitRead = undefined }
})
