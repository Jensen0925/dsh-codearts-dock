/** Host caches and HTTP boundaries, using temporary storage and fake gateway methods. */
import assert from 'node:assert/strict'
import { afterAll, test, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'

vi.mock('node:os', async original => ({ ...await original<typeof import('node:os')>(), homedir: () => process.env.APPDATA! }))
const scratch = mkdtempSync(join(tmpdir(), 'dca-runtime-'))
process.env.APPDATA = scratch
process.env.DSH_CODEARTS_LEGACY_CONFIG_DIR = join(scratch, 'legacy')
process.env.DSH_CONNECT_CODEARTS_LEGACY_CREDENTIAL = join(scratch, 'legacy.json')
const { CredentialProvider } = await import('../src/credentials.ts')
const { MadaoClient, MODELS_PATH, TENANT_SETTINGS_PATH, CREDIT_STATISTICS_PATH } = await import('../src/gateway.ts')
const accounts = await import('../src/accounts.ts')
const { getSts } = await import('../src/sts.ts')
const resolvedKey = { ak: 'TEST_RUNTIME_AK', sk: 'TEST_RUNTIME_SK', securityToken: 'TEST_RUNTIME_TOKEN' }
vi.spyOn(CredentialProvider.prototype, 'resolve').mockImplementation(async () => ({ key: resolvedKey, source: 'env', label: 'Test' }))
vi.mock('../src/sts.js', () => ({ getSts: vi.fn(async (ak: string, sk: string) => ({ ak, sk, securityToken: 'TEST_STS_TOKEN', expiresAt: new Date(Date.now() + 3_600_000).toISOString() })) }))
const reads: Array<{ credentials: typeof resolvedKey }> = []
let credit = 50
vi.spyOn(MadaoClient.prototype, 'getJson').mockImplementation(async function (this: { credentials: typeof resolvedKey }, path: string) {
  if (path === MODELS_PATH) return { builtinModels: [{ model_id: 'test-runtime-model', model_name: 'Test', context_window: 131072, max_tokens: 32768 }] }
  if (path === TENANT_SETTINGS_PATH) return { third_party_model_enabled: false }
  if (path === CREDIT_STATISTICS_PATH) {
    reads.push(this)
    const remain = credit
    return { metrics: [{ name: 'usageTotalPackageCredit', package_credit_amount: 100, package_credit_used: 100 - remain, package_credit_remain: remain }] }
  }
  return []
})
vi.spyOn(MadaoClient.prototype, 'postJson').mockResolvedValue({})
const { apply } = await import('../src/index.ts')
const disposers: Array<() => unknown> = []
const effect = (fn: () => unknown) => { const cleanup = fn(); if (typeof cleanup === 'function') disposers.push(cleanup as () => unknown); return () => {} }
const routes = new Map<string, (req: any, res: any) => void>()
apply({ effect, get() {}, emit() {}, inject: (_deps, callback) => callback({ effect, webServer: { register: route => { routes.set(route.path, route.handler); return () => {} } } }) }, { registerProvider: false })
function request(path: string, body?: unknown, headers = {}, url = `/plugins/dsh-codearts-dock${path}`) {
  return new Promise<{ status: number; body: Record<string, any> }>(resolve => {
    const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { method: body === undefined ? 'GET' : 'POST', url, headers, socket: { remoteAddress: '127.0.0.1' } })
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
