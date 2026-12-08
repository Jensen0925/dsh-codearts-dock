/** Identity changes and disposal race real registered routes, never a live gateway. */
import assert from 'node:assert/strict'
import { afterAll, afterEach, beforeEach, test, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'

vi.mock('node:os', async original => ({ ...await original<typeof import('node:os')>(), homedir: () => process.env.APPDATA! }))
const scratch = mkdtempSync(join(tmpdir(), 'dca-catalog-owner-'))
process.env.APPDATA = scratch
process.env.DSH_CODEARTS_LEGACY_CONFIG_DIR = join(scratch, 'legacy')
process.env.DSH_CONNECT_CODEARTS_LEGACY_CREDENTIAL = join(scratch, 'legacy.json')
const credentialModule = await import('../src/credentials.ts')
const { CredentialProvider } = credentialModule
const { MadaoClient, MODELS_PATH, TENANT_SETTINGS_PATH, CREDIT_STATISTICS_PATH } = await import('../src/gateway.ts')
const accounts = await import('../src/accounts.ts')
const { readPreferences } = await import('../src/preferences.ts')
const { apply, Config } = await import('../src/index.ts')
let owner = 'A'
let fail = false
let roster = ['model-A']
let modelGate: (() => Promise<void>) | undefined
let creditGate: (() => Promise<void>) | undefined
let credentialGate: (() => Promise<void>) | undefined
let credentialFailure = false
let borrowed = false
const queried: string[] = []
vi.spyOn(CredentialProvider.prototype, 'resolve').mockImplementation(async () => {
  await credentialGate?.()
  if (credentialFailure) throw new Error('credential unavailable')
  return { key: { ak: `FAKE_${owner}_AK`, sk: 'FAKE_SK', securityToken: 'FAKE_TOKEN' }, source: borrowed ? 'codearts' : 'env', label: owner }
})
vi.mock('../src/sts.js', () => ({ getSts: vi.fn(async (ak: string, sk: string) => ({ ak, sk, securityToken: 'FAKE_TOKEN', expiresAt: new Date(Date.now() + 3600000).toISOString() })) }))
vi.spyOn(MadaoClient.prototype, 'getJson').mockImplementation(async function (this: any, path: string) {
  if (path === MODELS_PATH) {
    queried.push(this.credentials.ak)
    const models = [...roster]
    await modelGate?.()
    if (fail) throw new Error('offline')
    return { builtinModels: models.map(id => ({ model_id: id, model_name: id, context_window: 131072, max_tokens: 8192, enabled: true })) }
  }
  if (path === TENANT_SETTINGS_PATH) return { third_party_model_enabled: false }
  if (path === CREDIT_STATISTICS_PATH) {
    await creditGate?.()
    return { metrics: [{ name: 'usageTotalPackageCredit', package_credit_amount: 100, package_credit_used: 90, package_credit_remain: 10 }] }
  }
  return []
})
vi.spyOn(MadaoClient.prototype, 'postJson').mockResolvedValue({ variants: {} })

function gate() {
  let enter!: () => void, release!: () => void
  const entered = new Promise<void>(resolve => { enter = resolve })
  const waiting = new Promise<void>(resolve => { release = resolve })
  return { entered, release, wait: async () => { enter(); await waiting } }
}
function activate(config = {}) {
  const disposers: Array<() => unknown> = []
  const routes = new Map<string, (req: any, res: any) => void>()
  const events: unknown[] = []
  const effect = (fn) => { const cleanup = fn(); if (typeof cleanup === 'function') disposers.push(cleanup); return () => {} }
  apply({ effect, get() {}, emit(...args) { events.push(args) }, inject: (_deps, callback) => callback({ effect, webServer: { register(route) { routes.set(route.path, route.handler); return () => {} } } }) }, { registerProvider: false, ...config })
  const request = (path: string, body?: unknown) => new Promise<{ status: number; body: any }>(resolve => {
    const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), {
      method: body === undefined ? 'GET' : 'POST', url: `/plugins/dsh-codearts-dock${path}`, headers: {}, socket: { remoteAddress: '127.0.0.1' },
    })
    let status = 0
    routes.get(`/plugins/dsh-codearts-dock${path}`)!(req, { setHeader() {}, writeHead(value) { status = value }, end(text) { resolve({ status, body: JSON.parse(text) }) } })
  })
  const dispose = async () => { for (const fn of disposers.splice(0).reverse()) await fn() }
  cleanups.push(dispose)
  return { request, dispose, events }
}
const cleanups: Array<() => Promise<void>> = []
function select(value: string) { owner = value; process.env.CODEARTS_DOCK_AK = `FAKE_${value}_AK`; process.env.CODEARTS_DOCK_SK = 'FAKE_SK' }
beforeEach(() => { select('A'); roster = ['model-A']; fail = false; credentialFailure = false; borrowed = false; queried.length = 0 })
afterEach(async () => {
  modelGate = undefined; creditGate = undefined; credentialGate = undefined
  for (const cleanup of cleanups.splice(0)) await cleanup()
  rmSync(join(scratch, 'dsh-codearts-dock'), { recursive: true, force: true })
})
afterAll(() => { vi.restoreAllMocks(); delete process.env.CODEARTS_DOCK_AK; delete process.env.CODEARTS_DOCK_SK; rmSync(scratch, { recursive: true, force: true }) })

test('switching A to B starts B discovery and prevents late A from freezing or persisting its roster', async () => {
  const app = activate()
  await app.request('/refresh')
  const previousScope = (await app.request('/models')).body.scope
  const pending = gate(); modelGate = pending.wait
  const a = app.request('/refresh')
  await pending.entered
  select('B'); roster = ['model-B']; modelGate = undefined
  await app.request('/refresh')
  const before = app.events.length
  pending.release(); await a
  const current = (await app.request('/models')).body
  assert.deepEqual(current.models.map(model => [model.id, model.enabled]), [['model-B', true]])
  assert.notEqual(current.scope, previousScope)
  assert.ok(queried.includes('FAKE_B_AK'))
  assert.equal(app.events.length, before, 'the old response cannot notify')
  assert.equal(readPreferences().enabledModelIds ?? null, null)
  const persisted = JSON.parse(readFileSync(join(scratch, 'dsh-codearts-dock', 'catalog.json'), 'utf8'))
  assert.equal(persisted.scope, current.scope)
  assert.deepEqual(persisted.models.map(model => model.id), ['model-B'])
  const staleSave = await app.request('/models/select', { scope: previousScope, enabledIds: ['model-A'] })
  assert.equal(staleSave.status, 409)
  assert.equal((await app.request('/preferences/save', { scope: previousScope, enabledModelIds: ['model-A'] })).status, 409)
  assert.equal((await app.request('/preferences/save', { enabledModelIds: ['model-A'] })).status, 409)
})

test('an old roster is detached before new credentials resolve, including failed resolution', async () => {
  const app = activate(); await app.request('/refresh')
  const pending = gate(); credentialGate = pending.wait
  select('B'); roster = ['model-B']
  const refreshing = app.request('/refresh'); await pending.entered
  const during = (await app.request('/models')).body
  assert.equal(during.scope, null)
  assert.equal(during.source, 'fallback')
  assert.ok(!during.models.some(model => model.id === 'model-A'))
  credentialFailure = true
  pending.release(); await refreshing
  assert.ok(!(await app.request('/models')).body.models.some(model => model.id === 'model-A'))
})

test('a credential renewal that changes its input restarts initial discovery immediately', async () => {
  const pending = gate(); credentialGate = pending.wait
  const app = activate(); await pending.entered
  // Simulate a browser grant rotating its stored/token candidate during resolve.
  select('B'); roster = ['model-B']; credentialGate = undefined
  pending.release(); await app.request('/refresh')
  const current = (await app.request('/models')).body
  assert.equal(current.source, 'gateway')
  assert.deepEqual(current.models.map(model => model.id), ['model-B'])
})

test('a borrowed desktop sign-in switch invalidates an in-flight catalog without env or account changes', async () => {
  delete process.env.CODEARTS_DOCK_AK; delete process.env.CODEARTS_DOCK_SK
  borrowed = true
  const candidates = vi.spyOn(credentialModule, 'listCandidates').mockImplementation(() => [{
    key: { ak: `FAKE_${owner}_AK`, sk: 'FAKE_SK', securityToken: 'FAKE_TOKEN' }, source: 'codearts', label: owner,
  }])
  try {
    const app = activate(); await app.request('/refresh')
    const pending = gate(); modelGate = pending.wait
    const a = app.request('/refresh'); await pending.entered
    owner = 'B'; roster = ['model-B']; modelGate = undefined
    await app.request('/refresh'); pending.release(); await a
    assert.deepEqual((await app.request('/models')).body.models.map(model => model.id), ['model-B'])
    assert.ok(queried.includes('FAKE_B_AK'))
  } finally { candidates.mockRestore() }
})

test('unloading a pending refresh leaves disk and events unchanged even if transport ignores abort', async () => {
  const app = activate()
  await app.request('/refresh')
  const pending = gate(); modelGate = pending.wait; roster = ['model-A', 'model-new']
  const request = app.request('/refresh')
  await pending.entered
  await app.dispose()
  const before = readFileSync(join(scratch, 'dsh-codearts-dock', 'catalog.json'), 'utf8')
  const preferences = JSON.stringify(readPreferences())
  const emitted = app.events.length
  pending.release(); await request
  assert.equal(readFileSync(join(scratch, 'dsh-codearts-dock', 'catalog.json'), 'utf8'), before)
  assert.equal(JSON.stringify(readPreferences()), preferences)
  assert.equal(app.events.length, emitted)
})

test('restart with a different identity and failed refresh cannot load A cache or selection', async () => {
  const a = activate(); await a.request('/refresh')
  await a.request('/models/select', { enabledIds: ['model-A'] })
  await a.dispose()
  select('B'); fail = true
  const b = activate(); await b.request('/refresh')
  const result = (await b.request('/models')).body
  assert.equal(result.source, 'fallback')
  assert.ok(!result.models.some(model => model.id === 'model-A'))
  assert.equal(result.enabledIds, null)
})

test('a selection saved while the same-scope catalog refreshes wins over automatic freezing', async () => {
  const app = activate(); await app.request('/refresh')
  const pending = gate(); modelGate = pending.wait; roster = ['model-A', 'model-new']
  const refresh = app.request('/refresh'); await pending.entered
  await app.request('/models/select', { enabledIds: ['model-A'] })
  pending.release(); await refresh
  assert.deepEqual((await app.request('/models')).body.models.map(model => [model.id, model.enabled]), [['model-A', true], ['model-new', false]])
})

test('a late health probe cannot combine an old balance with current credentials', async () => {
  const app = activate(); await app.request('/refresh')
  const { account } = await accounts.addAccount({ ak: 'FAKE_OLD_AK', sk: 'FAKE_OLD_SK' })
  const pending = gate(); creditGate = pending.wait
  const probe = app.request('/accounts/check', { id: account.id }); await pending.entered
  await accounts.addAccount({ id: account.id, ak: 'FAKE_NEW_AK', sk: 'FAKE_NEW_SK' })
  pending.release(); const result = await probe
  assert.equal(result.body.account.stale, true)
  assert.equal(result.body.account.credit, null)
  assert.equal(result.body.account.health.state, 'unknown')
  assert.equal(result.body.account.id, account.id)
})

test('host configuration enforces the same refresh bounds as HTTP preferences', () => {
  for (const refreshIntervalMs of [1, 60000.5, 86400001, Infinity]) assert.throws(() => Config({ refreshIntervalMs }))
  assert.equal(Config({ refreshIntervalMs: 60000 }).refreshIntervalMs, 60000)
})
