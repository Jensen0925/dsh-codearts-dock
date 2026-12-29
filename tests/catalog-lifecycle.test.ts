/** Identity changes and disposal race real registered routes, never a live gateway. */
import assert from 'node:assert/strict'
import { afterAll, afterEach, beforeEach, test, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'

vi.mock('node:os', async original => ({ ...await original<typeof import('node:os')>(), homedir: () => process.env.APPDATA! }))
let preferenceGate: (() => Promise<void>) | undefined
vi.mock('node:fs/promises', async original => {
  const actual = await original<typeof import('node:fs/promises')>()
  return { ...actual, writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
    await actual.writeFile(...args)
    if (String(args[0]).includes('preferences.json.')) await preferenceGate?.()
  } }
})
const scratch = mkdtempSync(join(tmpdir(), 'dca-catalog-owner-'))
process.env.APPDATA = scratch
process.env.DSH_CODEARTS_LEGACY_CONFIG_DIR = join(scratch, 'legacy')
process.env.DSH_CONNECT_CODEARTS_LEGACY_CREDENTIAL = join(scratch, 'legacy.json')
const credentialModule = await import('../src/credentials.ts')
const { CredentialProvider } = credentialModule
const { MadaoClient, MODELS_PATH, TENANT_SETTINGS_PATH, THIRD_PARTY_MODELS_PATH, CREDIT_STATISTICS_PATH } = await import('../src/gateway.ts')
const accounts = await import('../src/accounts.ts')
const { readPreferences } = await import('../src/preferences.ts')
const { apply, Config } = await import('../src/index.ts')
let owner = 'A'
let fail = false
let roster = ['model-A']
let enterpriseId: string | undefined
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
    return { builtinModels: models.map(id => ({ model_id: id, model_name: id, context_window: id === 'small-model' ? 65536 : 131072, max_tokens: 8192, enabled: true })) }
  }
  if (path === TENANT_SETTINGS_PATH) return { third_party_model_enabled: !!enterpriseId }
  if (path.startsWith(THIRD_PARTY_MODELS_PATH + '?')) {
    return { total: 1, list: [{ service_name: enterpriseId, context_window: 262144, max_tokens: 8192 }] }
  }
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
function activate(config = {}, host = {}) {
  const disposers: Array<() => unknown> = []
  const routes = new Map<string, (req: any, res: any) => void>()
  const events: unknown[] = []
  const effect = (fn) => { const cleanup = fn(); if (typeof cleanup === 'function') disposers.push(cleanup); return () => {} }
  let adapter: { stream(options: object): AsyncIterable<any> } | undefined
  const llm = {
    registerAdapter(_providers, instance) { adapter = instance },
    registerConfigurableProviders() {},
    registerModelDiscovery() {},
  }
  apply({ get() {}, ...host, effect, llm, emit(...args) { events.push(args) }, inject: (_deps, callback) => callback({ effect, webServer: { register(route) { routes.set(route.path, route.handler); return () => {} } } }) }, { registerProvider: false, ...config })
  const request = (path: string, body?: unknown) => new Promise<{ status: number; body: any }>(resolve => {
    const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), {
      method: body === undefined ? 'GET' : 'POST', url: `/plugins/dsh-codearts-dock${path}`, headers: {}, socket: { remoteAddress: '127.0.0.1' },
    })
    let status = 0
    routes.get(`/plugins/dsh-codearts-dock${path}`)!(req, { setHeader() {}, writeHead(value) { status = value }, end(text) { resolve({ status, body: JSON.parse(text) }) } })
  })
  const dispose = async () => { for (const fn of disposers.splice(0).reverse()) await fn() }
  cleanups.push(dispose)
  // A fresh editor starts with a GET. Conflict tests use request directly with an older GET.
  const save = async (path: string, body: object) => {
    const { scope, selectionRevision, catalogRevision } = (await request('/models')).body
    return request(path, { scope, selectionRevision, catalogRevision, ...body })
  }
  return { request, save, dispose, events, adapter }
}
const cleanups: Array<() => Promise<void>> = []
function select(value: string) { owner = value; process.env.CODEARTS_DOCK_AK = `FAKE_${value}_AK`; process.env.CODEARTS_DOCK_SK = 'FAKE_SK' }
beforeEach(() => { select('A'); roster = ['model-A']; fail = false; credentialFailure = false; borrowed = false; queried.length = 0 })
afterEach(async () => {
  enterpriseId = undefined
  preferenceGate = undefined
  modelGate = undefined; creditGate = undefined; credentialGate = undefined
  for (const cleanup of cleanups.splice(0)) await cleanup()
  rmSync(join(scratch, 'dsh-codearts-dock'), { recursive: true, force: true })
})
afterAll(() => { vi.restoreAllMocks(); delete process.env.CODEARTS_DOCK_AK; delete process.env.CODEARTS_DOCK_SK; rmSync(scratch, { recursive: true, force: true }) })

/** Simulate a renamed Loader entry, including the synchronous event during a write. */
function profile(initial?: any[], ready = Promise.resolve()) {
  const ns = 'dock-renamed'
  let revision = 0
  let selections = initial ?? []
  let notify: (paths: string[][]) => void
  const replace = (rows: any[]) => {
    selections = rows
    revision++
    notify([['modelSelections']])
  }
  const service = {
    configure: vi.fn(() => () => {}),
    describe: () => [{ ns, revision, value: { modelSelections: selections } }],
    update: vi.fn(async (id, patch, expected) => {
      assert.equal(id, ns)
      assert.equal(expected, revision)
      assert.deepEqual(Object.keys(patch), ['modelSelections'])
      replace(patch.modelSelections)
    }),
  }
  const app = activate({ modelSelections: { get: () => selections } }, {
    fiber: { entry: { options: { id: ns, config: initial && { modelSelections: initial } } }, await: () => ready },
    get: key => key === 'settings' ? service : undefined,
    on(name, fn) { if (name === 'loader/volatile-update') notify = fn },
  })
  return { ...app, replace, service, rows: () => selections }
}

test('migration waits for activation, keeps the legacy snapshot and stores only scoped model fields', async () => {
  const { persistPreferences } = await import('../src/preferences.ts')
  const modelOverrides = { 'model-A': { context: 131072, images: false, allowOff: true, defaultStrength: 'high' } }
  await persistPreferences({ composerChip: false, enabledModelIds: ['model-A'], modelOverrides })
  const original = readPreferences()
  const waiting = gate()
  const app = profile(undefined, waiting.wait())
  roster = ['model-A', 'model-B']
  await app.request('/refresh')
  const { scope, enabledIds } = (await app.request('/models')).body
  assert.deepEqual(enabledIds, ['model-A'])
  assert.equal(app.service.update.mock.calls.length, 0)
  waiting.release()
  await vi.waitFor(() => assert.deepEqual(app.rows(), [{ scope, enabledModelIds: ['model-A'], modelOverrides }]))
  assert.equal(app.service.update.mock.calls.length, 1)
  assert.doesNotMatch(JSON.stringify(app.rows()), /FAKE|gateway|composerChip|accountId/)
  const saved = await app.save('/models/select', { scope, enabledIds: ['model-B'], overrides: {} })
  assert.equal(saved.status, 200)
  assert.deepEqual(app.rows(), [{ scope, enabledModelIds: ['model-B'], modelOverrides: {}, selectionToken: app.rows()[0].selectionToken }])
  assert.deepEqual(readPreferences(), original)
  await app.dispose()
  const next = profile(app.rows())
  await next.request('/refresh')
  assert.deepEqual((await next.request('/models')).body.enabledIds, ['model-B'])
  assert.equal(next.service.update.mock.calls.length, 0)
  await next.dispose()
  const reset = profile([])
  await reset.request('/refresh')
  assert.deepEqual((await reset.request('/models')).body.enabledIds, roster, 'an explicit reset must not reimport legacy choices')
  assert.equal(reset.service.update.mock.calls.length, 1)
})

test('profile selections follow the active scope, external edits and resets without a write loop', async () => {
  roster = ['model-A', 'model-B']
  const app = profile()
  await app.request('/refresh')
  const { scope: a } = (await app.request('/models')).body
  assert.equal(app.service.update.mock.calls.length, 1, 'first discovery stores the exact IDs')
  const before = app.events.length
  assert.equal((await app.save('/models/select', { scope: a, enabledIds: ['model-A'] })).status, 200)
  assert.equal(app.events.length, before + 1)
  select('B')
  await app.request('/refresh')
  const { scope: b, enabledIds } = (await app.request('/models')).body
  assert.notEqual(a, b)
  assert.deepEqual(enabledIds, roster)
  const patch = { scope: b, enabledModelIds: ['model-B'], composerChip: false }
  assert.equal((await app.save('/preferences/save', patch)).status, 200)
  assert.deepEqual(readPreferences(), { composerChip: false })
  assert.deepEqual(app.rows().map(row => [row.scope, row.enabledModelIds]), [[a, ['model-A']], [b, ['model-B']]])
  select('A')
  await app.request('/refresh')
  assert.deepEqual((await app.request('/models')).body.enabledIds, ['model-A'])
  app.replace([{ scope: a, enabledModelIds: ['model-B'], modelOverrides: {} }])
  await vi.waitFor(async () => assert.deepEqual((await app.request('/models')).body.enabledIds, ['model-B']))
  app.replace([])
  await vi.waitFor(async () => assert.deepEqual((await app.request('/models')).body.enabledIds, roster))
  await vi.waitFor(() => assert.equal(app.service.update.mock.calls.length, 5))
})

test('profile conflicts and failed writes do not fall back to another store or change the picker', async () => {
  const app = profile()
  await app.request('/refresh')
  const { scope } = (await app.request('/models')).body
  const before = readPreferences()
  const events = app.events.length
  for (const [code, status] of [['SETTINGS_CONFLICT', 409], ['EACCES', 500]]) {
    app.service.update.mockRejectedValueOnce(Object.assign(new Error('PRIVATE_PATH'), { code }))
    const response = await app.save('/models/select', { scope, enabledIds: ['model-A'] })
    assert.equal(response.status, status)
    assert.doesNotMatch(response.body.error, /PRIVATE_PATH/)
    assert.deepEqual((await app.request('/models')).body.enabledIds, roster)
    assert.deepEqual(readPreferences(), before)
    assert.equal(app.events.length, events)
  }
})

test('a mixed save reflects the committed model choices when local preferences fail', async () => {
  const app = profile()
  await app.request('/refresh')
  const { scope } = (await app.request('/models')).body
  const events = app.events.length
  preferenceGate = async () => { throw new Error('PRIVATE_PATH') }
  const response = await app.save('/preferences/save', { scope, enabledModelIds: ['model-A'], composerChip: false })
  assert.equal(response.status, 500)
  assert.match(response.body.error, /模型配置已保存，其他偏好未能写入本机/)
  assert.doesNotMatch(response.body.error, /PRIVATE_PATH/)
  assert.deepEqual(app.rows(), [{ scope, enabledModelIds: ['model-A'], modelOverrides: {}, selectionToken: app.rows()[0].selectionToken }])
  const { preferences } = (await app.request('/preferences')).body
  assert.deepEqual(preferences.enabledModelIds, ['model-A'])
  assert.equal(preferences.composerChip, true)
  assert.deepEqual((await app.request('/models')).body.enabledIds, ['model-A'])
  assert.equal(app.events.length, events + 1)
})

test('new models stay unselected through a temporary profile write failure and retry', async () => {
  const app = profile()
  app.service.update.mockRejectedValueOnce(new Error('read-only profile'))
  await app.request('/refresh')
  const { scope } = (await app.request('/models')).body
  assert.deepEqual(app.rows(), [])
  roster.push('model-new')
  await app.request('/refresh')
  assert.deepEqual((await app.request('/models')).body.enabledIds, ['model-A'])
  await vi.waitFor(() => assert.deepEqual(app.rows(), [{ scope, enabledModelIds: ['model-A'], modelOverrides: {} }]))
  assert.equal(app.service.update.mock.calls.length, 2)
})

test.each([true, false])('a failed local selection freeze retries the original list before advancing the cache (more additions: %s)', async moreAdditions => {
  const app = activate()
  let writes = 0
  preferenceGate = async () => { if (++writes === 2) throw new Error('temporary local write failure') }
  assert.equal((await app.request('/refresh')).body.ok, false)
  roster.push('new-model')
  assert.deepEqual((await app.request('/models')).body.enabledIds, ['model-A'])
  preferenceGate = undefined
  if (moreAdditions) roster.push('another-new-model')
  assert.equal((await app.request('/refresh')).body.ok, true)
  assert.deepEqual(readPreferences().enabledModelIds, ['model-A'])
  await app.dispose()
  const restarted = activate()
  await restarted.request('/refresh')
  assert.deepEqual((await restarted.request('/models')).body.enabledIds, ['model-A'])
})

test('explicitly enabling all current models supersedes a failed local freeze during retry', async () => {
  const app = activate()
  let writes = 0
  preferenceGate = async () => { if (++writes === 2) throw new Error('temporary local write failure') }
  assert.equal((await app.request('/refresh')).body.ok, false)
  roster.push('new-model')
  preferenceGate = undefined
  await app.request('/refresh')
  const waiting = gate()
  modelGate = waiting.wait
  const refreshing = app.request('/refresh')
  await waiting.entered
  try {
    assert.equal((await app.save('/models/select', { enabledIds: null })).status, 200)
  } finally {
    waiting.release()
  }
  await refreshing
  assert.deepEqual((await app.request('/models')).body.enabledIds, roster)
  assert.deepEqual(readPreferences().enabledModelIds, roster)
})

test('a local preference edit during a slow write is retained and reported as a conflict', async () => {
  const app = activate()
  await app.request('/refresh')
  const original = readPreferences()
  const external = { ...original, refreshIntervalMs: 84000 }
  preferenceGate = async () => {
    writeFileSync(join(scratch, 'dsh-codearts-dock', 'preferences.json'), JSON.stringify(external))
  }
  const result = await app.request('/preferences/save', { composerChip: false })
  assert.equal(result.status, 409)
  assert.deepEqual(readPreferences(), external)
  assert.equal((await app.request('/preferences')).body.preferences.composerChip, true)
  preferenceGate = undefined
  assert.equal((await app.request('/preferences/save', { composerChip: false })).status, 200)
  assert.equal(readPreferences().refreshIntervalMs, 84000)
})

test('a slow first snapshot never overrides an external host selection', async () => {
  const app = profile()
  const writing = gate()
  app.service.update.mockImplementationOnce(async () => {
    await writing.wait()
    throw Object.assign(new Error('conflict'), { code: 'SETTINGS_CONFLICT' })
  })
  const refreshing = app.request('/refresh')
  try {
    await writing.entered
    const { scope, enabledIds } = (await app.request('/models')).body
    assert.deepEqual(enabledIds, ['model-A'])
    app.replace([{ scope, enabledModelIds: ['model-new'], modelOverrides: {} }])
  } finally { writing.release() }
  await refreshing
  roster.push('model-new')
  await app.request('/refresh')
  assert.deepEqual((await app.request('/models')).body.enabledIds, ['model-new'])
  assert.equal(app.service.update.mock.calls.length, 1)
})

test('an older matching v2 cache seeds a fresh profile even when the roster has grown', async () => {
  const app = profile()
  await app.request('/refresh')
  const { scope } = (await app.request('/models')).body
  await app.dispose()
  roster.push('model-new')
  const next = profile()
  await next.request('/refresh')
  assert.deepEqual((await next.request('/models')).body.enabledIds, ['model-A'])
  assert.deepEqual(next.rows(), [{ scope, enabledModelIds: ['model-A'], modelOverrides: {} }])
})

test('a profile cannot bind choices to an unidentified account', async () => {
  credentialFailure = true
  const app = profile()
  await app.request('/refresh')
  const { scope, selectionNeedsAccount } = (await app.request('/models')).body
  assert.equal(scope, null)
  assert.equal(selectionNeedsAccount, true)
  assert.equal((await app.save('/models/select', { scope, enabledIds: null })).status, 409)
  assert.equal(app.service.update.mock.calls.length, 0)
})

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
  assert.deepEqual(readPreferences().enabledModelIds, ['model-B'])
  const persisted = JSON.parse(readFileSync(join(scratch, 'dsh-codearts-dock', 'catalog.json'), 'utf8'))
  assert.equal(persisted.scope, current.scope)
  assert.deepEqual(persisted.models.map(model => model.id), ['model-B'])
  const staleSave = await app.save('/models/select', { scope: previousScope, enabledIds: ['model-A'] })
  assert.equal(staleSave.status, 409)
  assert.equal((await app.save('/preferences/save', { scope: previousScope, enabledModelIds: ['model-A'] })).status, 409)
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
  const before = readPreferences()
  assert.equal((await app.save('/preferences/save', { scope: null, enabledModelIds: ['model-B'] })).status, 409)
  assert.deepEqual(readPreferences(), before)
  credentialFailure = true
  pending.release(); await refreshing
  assert.ok(!(await app.request('/models')).body.models.some(model => model.id === 'model-A'))
})

const selectionRoutes = [
  { path: '/models/select', field: 'enabledIds' },
  { path: '/preferences/save', field: 'enabledModelIds' },
]

test.each(selectionRoutes)('$path needs at least one compatible model in the current roster', async ({ path, field }) => {
  roster = ['model-A', 'small-model']
  const app = activate()
  await app.request('/refresh')
  const { scope } = (await app.request('/models')).body
  const save = ids => app.save(path, { scope, [field]: ids })
  const before = readPreferences()
  const events = app.events.length
  for (const ids of [['removed'], ['small-model'], ['removed', 'small-model']]) {
    const result = await save(ids)
    assert.equal(result.status, 400)
    assert.match(result.body.error, /128K/)
  }
  assert.deepEqual(readPreferences(), before)
  assert.equal(app.events.length, events)
  assert.equal((await save(['removed', 'model-A'])).status, 200)
  assert.deepEqual(readPreferences().enabledModelIds, ['removed', 'model-A'])

  roster = ['small-model']
  await app.request('/refresh')
  assert.equal((await save(null)).status, 400)
  assert.equal((await app.save('/preferences/save', { scope, modelOverrides: {} })).status, 200)
  assert.equal((await app.request('/preferences/save', { composerChip: false })).status, 200)
  assert.deepEqual(readPreferences().enabledModelIds, ['removed', 'model-A'])
})

test.each(selectionRoutes)('$path rechecks availability before committing a same-scope save', async ({ path, field }) => {
  roster = ['model-A', 'model-B']
  const app = activate()
  await app.request('/refresh')
  const { scope } = (await app.request('/models')).body
  const before = readPreferences()
  const refreshed = gate()
  roster = ['model-B']
  modelGate = refreshed.wait
  const refresh = app.request('/refresh')
  await refreshed.entered
  const written = gate()
  preferenceGate = written.wait
  const save = app.save(path, { scope, [field]: ['model-A'] })
  try {
    await written.entered
    refreshed.release()
    assert.equal((await refresh).body.ok, true)
  } finally {
    refreshed.release()
    written.release()
  }
  assert.equal((await save).status, 409)
  assert.deepEqual(readPreferences(), before)
  assert.deepEqual((await app.request('/models')).body.enabledIds, roster)
})

test('a full roster replacement still freezes the old IDs until the user opts in', async () => {
  const app = activate()
  await app.request('/refresh')
  roster = ['model-B']
  assert.equal((await app.request('/refresh')).body.ok, true)
  assert.deepEqual(readPreferences().enabledModelIds, ['model-A'])
  assert.deepEqual((await app.request('/models')).body.enabledIds, [])
})

test.each(selectionRoutes)('$path rejects a context that no longer fits when its save commits', async ({ path }) => {
  enterpriseId = 'custom'
  const app = activate()
  await app.request('/refresh')
  const { scope } = (await app.request('/models')).body
  const before = readPreferences()
  // The same route is now built in and publishes a smaller window.
  roster = ['model-A', 'custom']
  const refreshing = gate()
  modelGate = refreshing.wait
  const refresh = app.request('/refresh')
  await refreshing.entered
  const written = gate()
  preferenceGate = written.wait
  const overrides = { custom: { context: 262144 } }
  const save = app.save(path, path === '/models/select'
    ? { scope, enabledIds: ['model-A'], overrides }
    : { scope, modelOverrides: overrides })
  try {
    await written.entered
    refreshing.release()
    assert.equal((await refresh).body.ok, true)
  } finally {
    refreshing.release()
    written.release()
  }
  assert.equal((await save).status, 409)
  assert.deepEqual(readPreferences(), before)
  const custom = (await app.request('/models')).body.models.find(model => model.id === 'custom')
  assert.equal(custom.context, 131072)
  assert.equal(custom.overrides, null)
})

test('partial model saves preserve the other choice, including after switching accounts', async () => {
  const app = activate()
  roster = ['model-A', 'model-2']
  await app.request('/refresh')
  const scope = (await app.request('/models')).body.scope
  const modelOverrides = { 'model-A': { images: true } }
  const patch = async (fields: object) => {
    const result = await app.save('/preferences/save', { scope, ...fields })
    assert.equal(result.status, 200)
    return result.body.preferences
  }
  await patch({ enabledModelIds: ['model-A'] })
  assert.deepEqual((await patch({ modelOverrides })).enabledModelIds, ['model-A'])
  assert.deepEqual((await patch({ enabledModelIds: null })).modelOverrides, modelOverrides)
  await patch({ enabledModelIds: ['model-A'] })
  select('B'); roster = ['model-B']; await app.request('/refresh')
  const otherScope = (await app.request('/models')).body.scope
  await app.save('/preferences/save', { scope: otherScope, enabledModelIds: ['model-B'], modelOverrides: {} })
  select('A'); roster = ['model-A', 'model-2']; await app.request('/refresh')
  const restored = (await app.request('/models')).body
  assert.deepEqual(restored.enabledIds, ['model-A'])
  assert.deepEqual(restored.models[0].overrides, modelOverrides['model-A'])
  const { selectionToken, ...stored } = readPreferences().modelSelectionScopes[scope]
  assert.equal(typeof selectionToken, 'string')
  assert.deepEqual(stored, { enabledModelIds: ['model-A'], modelOverrides })
  assert.deepEqual(readPreferences().enabledModelIds, ['model-A'])
  assert.deepEqual(readPreferences().modelOverrides, modelOverrides)
})

test.each(['selected', 'overridden', 'unconfigured'])('returning to A with an incomplete catalog and a previously %s enterprise model', async mode => {
  const builtin = 'glm-5.3'
  const enterprise = 'enterprise-A'
  roster = [builtin]
  enterpriseId = enterprise
  const app = activate()
  await app.request('/refresh')
  const first = (await app.request('/models')).body
  const scope = first.scope
  assert.ok(scope)
  assert.ok(first.models.some(model => model.id === enterprise))
  const enabledIds = mode === 'selected' ? [enterprise, builtin] : [builtin]
  const overrides = mode === 'overridden' ? { [enterprise]: { context: 131072 } } : {}
  assert.equal((await app.save('/models/select', { scope, enabledIds, overrides })).status, 200)
  const stored = { enabledModelIds: enabledIds, modelOverrides: overrides, selectionToken: readPreferences().modelSelectionScopes[scope].selectionToken }
  assert.deepEqual(readPreferences().modelSelectionScopes[scope], stored)

  // B replaces the one on-disk catalog, so A has only the fallback while its request runs.
  select('B'); roster = ['model-B']; enterpriseId = undefined
  assert.equal((await app.request('/refresh')).body.ok, true)
  select('A'); roster = [builtin]; enterpriseId = enterprise
  const pending = gate(); modelGate = pending.wait
  const refresh = app.request('/refresh')
  await pending.entered
  const assertProtected = async () => {
    assert.equal((await app.save('/models/select', { scope, enabledIds: [builtin], overrides: {} })).status, 409)
    assert.equal((await app.save('/preferences/save', { scope, enabledModelIds: [builtin] })).status, 409)
    assert.equal((await app.save('/preferences/save', { scope, modelOverrides: {} })).status, 409)
    assert.deepEqual(readPreferences().modelSelectionScopes[scope], stored)
  }
  const hidden = mode !== 'unconfigured'
  try {
    const during = (await app.request('/models')).body
    assert.equal(during.scope, scope)
    assert.equal(during.source, 'fallback')
    assert.equal(during.loading, true)
    assert.ok(during.models.some(model => model.id === builtin))
    assert.ok(!during.models.some(model => model.id === enterprise))
    assert.equal(during.selectionIncomplete, hidden)
    await assertProtected()
    assert.equal((await app.request('/preferences/save', { refreshIntervalMs: 90000 })).status, 200)
  } finally {
    fail = true
    pending.release()
    modelGate = undefined
    await refresh
  }
  const offline = (await app.request('/models')).body
  assert.equal(offline.source, 'fallback')
  assert.equal(offline.loading, false)
  assert.equal(offline.selectionIncomplete, hidden)
  if (hidden) await assertProtected()
  else {
    assert.equal((await app.save('/models/select', { scope, enabledIds: null })).status, 200)
    assert.equal((await app.save('/preferences/save', { scope, enabledModelIds: [builtin] })).status, 200)
  }

  fail = false
  assert.equal((await app.request('/refresh')).body.ok, true)
  const restored = (await app.request('/models')).body
  assert.equal(restored.selectionIncomplete, false)
  assert.equal(restored.source, 'gateway')
  const model = restored.models.find(row => row.id === enterprise)
  assert.equal(model.enabled, mode === 'selected')
  assert.deepEqual(model.overrides, overrides[enterprise] ?? null)
  assert.equal((await app.save('/models/select', { scope, enabledIds, overrides })).status, 200)
})

test('an offline first start preserves unscoped legacy overrides until discovery succeeds', async () => {
  const modelOverrides = { 'enterprise-A': { context: 131072 } }
  const { persistPreferences } = await import('../src/preferences.ts')
  await persistPreferences({ enabledModelIds: null, modelOverrides })
  credentialFailure = true
  const app = activate()
  await app.request('/refresh')
  const models = (await app.request('/models')).body
  assert.equal(models.scope, null)
  assert.equal(models.selectionIncomplete, true)
  assert.equal((await app.save('/models/select', { enabledIds: null, overrides: {} })).status, 409)
  assert.equal((await app.request('/preferences/save', { modelOverrides: {} })).status, 409)
  assert.deepEqual(readPreferences().modelOverrides, modelOverrides)
  credentialFailure = false
  enterpriseId = 'enterprise-A'
  await app.request('/refresh')
  const restored = (await app.request('/models')).body
  assert.equal(restored.selectionIncomplete, false)
  assert.deepEqual(restored.models.find(model => model.id === enterpriseId)?.overrides, modelOverrides[enterpriseId])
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
  await a.save('/models/select', { enabledIds: ['model-A'] })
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
  await app.save('/models/select', { enabledIds: ['model-A'] })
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

test('an older refresh cannot report the new account’s successful discovery as its own', async () => {
  const app = activate()
  await app.request('/refresh')
  const pending = gate(); modelGate = pending.wait
  const old = app.request('/refresh')
  await pending.entered
  select('B'); roster = ['model-B']; modelGate = undefined
  assert.equal((await app.request('/refresh')).body.ok, true)
  pending.release()
  const response = await old
  assert.equal(response.body.ok, false)
  assert.match(response.body.error, /变更/)
})

test('a detached catalog cannot test or save a selection under the previous scope', async () => {
  const app = activate(); await app.request('/refresh')
  const before = readPreferences()
  const pending = gate(); credentialGate = pending.wait
  select('B'); roster = ['model-B']
  const next = app.request('/refresh'); await pending.entered
  try {
    assert.equal((await app.save('/models/select', { scope: null, enabledIds: ['model-A'] })).status, 409)
    assert.equal((await app.request('/models/test', { scope: null, modelId: 'model-A' })).status, 409)
    assert.deepEqual(readPreferences(), before)
  } finally { pending.release(); await next }
})

test('an active balance is discarded when the source changes while reading', async () => {
  const app = activate({ refreshIntervalMs: 90000 }); await app.request('/refresh')
  const pending = gate(); creditGate = pending.wait
  const old = app.request('/account')
  await pending.entered
  select('B'); pending.release()
  const response = await old
  assert.equal(response.body.ok, false)
  assert.equal(response.body.stale, true)
  assert.equal(response.body.health.state, 'unknown')
  assert.ok(!response.body.credit)
  const current = (await app.request('/account')).body
  assert.equal(current.credit.remain, 10)
  assert.equal(current.refreshIntervalMs, 90000)
})

test('real adapter diagnostics keep the latest partial failure across reload and clear the history on request', async () => {
  const app = activate({ registerProvider: true })
  await app.request('/refresh')
  let partial = false
  const heartbeat = vi.spyOn(MadaoClient.prototype, 'heartbeat').mockResolvedValue(true)
  const stream = vi.spyOn(MadaoClient.prototype, 'streamChat').mockImplementation(async function* () {
    if (partial) yield { text: 'PRIVATE_OUTPUT' }
    throw Object.assign(new Error('PRIVATE_UPSTREAM'), { status: 400, providerCode: 'INSUFFICIENT_CREDITS' })
  })
  try {
    for (const phase of ['before_output', 'partial']) {
      partial = phase === 'partial'
      let finish
      for await (const chunk of app.adapter!.stream({ provider: 'codearts-dock', model: 'model-A', messages: [] })) {
        if (chunk.type === 'finish') finish = chunk
      }
      assert.equal(finish.reason.kind, 'error')
      const { lastFailure } = (await app.request('/status')).body
      assert.deepEqual(lastFailure, { at: lastFailure.at, reason: 'insufficient', phase })
    }
    await app.dispose()
    const restarted = activate()
    await restarted.request('/refresh')
    const { lastFailure } = (await restarted.request('/status')).body
    assert.deepEqual(lastFailure, { at: lastFailure.at, reason: 'insufficient', phase: 'partial' })
    const { records } = (await restarted.request('/activities')).body
    assert.equal(records.filter(row => row.action === 'models.request').length, 1)
    assert.doesNotMatch(JSON.stringify(records), /PRIVATE_OUTPUT|PRIVATE_UPSTREAM/)
    assert.equal((await restarted.request('/activities/clear', {})).body.ok, true)
    assert.equal((await restarted.request('/status')).body.lastFailure, null)
  } finally {
    stream.mockRestore()
    heartbeat.mockRestore()
  }
})

test('a chat interrupted after the account changes during HMR reports to the new plugin only', async () => {
  const entry = {}
  const fiber = { uid: 1 as number | null, runtime: { callback() {} }, entry }
  let onPlugin!: (fiber: unknown) => void
  const host = {
    fiber, registry: { has: () => false },
    on(event, callback) { if (event === 'internal/plugin') onPlugin = callback },
  }
  const first = activate({ registerProvider: true }, host)
  await first.request('/refresh')
  const heartbeat = vi.spyOn(MadaoClient.prototype, 'heartbeat').mockResolvedValue(true)
  const stream = vi.spyOn(MadaoClient.prototype, 'streamChat').mockImplementation(async function* (request) {
    assert.ok(request.onDispatch)
    request.onDispatch()
    yield { text: 'PRIVATE_OUTPUT' }
    throw Object.assign(new Error('PRIVATE_UPSTREAM'), { code: 'ECONNRESET' })
  })
  try {
    const reply = first.adapter!.stream({ provider: 'codearts-dock', model: 'model-A', messages: [] })
    const iterator = reply[Symbol.asyncIterator]()
    assert.equal((await iterator.next()).value.type, 'block-start')
    assert.equal((await iterator.next()).value.type, 'text-delta')
    fiber.uid = null
    onPlugin(fiber)
    await first.dispose()
    select('B')
    roster = ['model-B']
    const second = activate({ registerProvider: true }, { ...host, fiber: { ...fiber, uid: 2 } })
    await second.request('/refresh')
    assert.equal((await second.request('/status')).body.lastFailure, null)
    assert.equal((await iterator.next()).value.type, 'block-end')
    assert.equal((await iterator.next()).value.reason.failure.code, 'STREAM_CLOSED')
    assert.equal((await iterator.next()).done, true)
    const { lastFailure } = (await second.request('/status')).body
    assert.deepEqual(lastFailure, { at: lastFailure.at, reason: 'network', phase: 'partial' })
    assert.equal((await second.request('/accounts/routing')).body.routing.lastRequest, null)
    await second.dispose()
    const restarted = activate()
    await restarted.request('/refresh')
    const { records } = (await restarted.request('/activities')).body
    const failures = records.filter(row => row.action === 'models.request')
    assert.deepEqual(failures.map(row => row.details), [{ reason: 'network', phase: 'partial' }])
    assert.doesNotMatch(JSON.stringify(records), /PRIVATE_OUTPUT|PRIVATE_UPSTREAM/)
  } finally {
    stream.mockRestore()
    heartbeat.mockRestore()
  }
})

test('restored cached models are announced even when the first network refresh fails', async () => {
  const first = activate(); await first.request('/refresh'); await first.dispose()
  fail = true
  const second = activate(); await second.request('/refresh')
  assert.equal((await second.request('/models')).body.source, 'cache')
  assert.deepEqual(second.events, [['llm/models-updated', 'codearts-dock']])
})

test('host schema defaults keep every model enabled and a blank gateway uses the built-in endpoint', async () => {
  const app = activate(Config({ gateway: '  ', registerProvider: false }))
  assert.equal((await app.request('/refresh')).body.ok, true)
  const current = (await app.request('/models')).body
  assert.deepEqual(current.enabledIds, roster)
  assert.ok(current.models.every(model => model.enabled))
  assert.equal((await app.request('/status')).body.settings.gateway, null)
})

test('large enterprise selections survive discovery, automatic freezing and both save routes', async () => {
  roster = Array.from({ length: 640 }, (_, i) => `model-${i}-${'a'.repeat(110)}`)
  const app = activate(); await app.request('/refresh')
  const prior = roster.slice()
  roster.push('new-model')
  const refreshed = await app.request('/refresh')
  assert.equal(refreshed.body.ok, true)
  const current = (await app.request('/models')).body
  assert.deepEqual(current.enabledIds, prior)
  const scope = current.scope
  assert.equal((await app.save('/models/select', { scope, enabledIds: prior.slice(1) })).status, 200)
  assert.equal((await app.save('/preferences/save', { scope, enabledModelIds: prior })).status, 200)
  assert.deepEqual(readPreferences().enabledModelIds, prior)
})

test('a full UTF-8 selection fits when long model IDs occur in both settings fields', async () => {
  const app = activate(); await app.request('/refresh')
  const enabledIds = Array.from({ length: 10500 }, (_, i) => String(i).padStart(240, '模'))
  enabledIds[0] = 'model-A'
  const overrides = Object.fromEntries(enabledIds.map(id => [id, { images: true, allowOff: false, defaultStrength: 'high', context: 131072 }]))
  const result = await app.save('/models/select', { enabledIds, overrides })
  assert.equal(result.status, 200)
  const saved = readPreferences()
  assert.equal(saved.enabledModelIds.length, enabledIds.length)
  assert.equal(saved.modelOverrides[enabledIds.at(-1)!].defaultStrength, 'high')
  for (const patch of [{ dailyCheckinEnabled: false }, { accountAutoSwitchEnabled: false, accountPoolIds: [] }]) {
    const response = await app.request('/preferences/save', patch)
    assert.equal(response.status, 200)
    assert.ok(Buffer.byteLength(JSON.stringify(response.body)) < 64 * 1024)
    for (const [key, value] of Object.entries(patch)) assert.deepEqual(response.body.preferences[key], value)
    assert.equal('enabledModelIds' in response.body.preferences, false)
    assert.equal('modelOverrides' in response.body.preferences, false)
  }
  assert.equal(readPreferences().enabledModelIds.length, enabledIds.length)
})

test('a removed account is absent from a batch even when its own inspection finished first', async () => {
  const app = activate(); await app.request('/refresh')
  const a = (await accounts.addAccount({ ak: 'FAKE_FAST_AK', sk: 'FAKE_FAST_SK' })).account
  const b = (await accounts.addAccount({ ak: 'FAKE_SLOW_AK', sk: 'FAKE_SLOW_SK' })).account
  const pending = gate()
  let position = 0
  creditGate = async () => { if (++position === 2) await pending.wait() }
  const batch = app.request('/accounts/check-all', {})
  await pending.entered
  await new Promise(setImmediate)
  await accounts.removeAccount(a.id)
  pending.release()
  assert.deepEqual((await batch).body.accounts.map(account => account.id), [b.id])
})

test('a removed account does not return a successful check containing a null row', async () => {
  const app = activate(); await app.request('/refresh')
  const { account } = await accounts.addAccount({ ak: 'FAKE_REMOVE_AK', sk: 'FAKE_REMOVE_SK' })
  const pending = gate(); creditGate = pending.wait
  const probe = app.request('/accounts/check', { id: account.id }); await pending.entered
  await accounts.removeAccount(account.id)
  pending.release()
  const response = await probe
  assert.equal(response.status, 200)
  assert.equal(response.body.ok, false)
  assert.equal(response.body.stale, true)
  assert.match(response.body.error, /移除/)
})

function isProfile(app: ReturnType<typeof activate>): app is ReturnType<typeof profile> {
  return 'service' in app
}

for (const managed of [false, true]) {
  const start = () => managed ? profile() : activate()
  test(`a full withdrawn roster can be cleared on a confirmed save only (profile=${managed})`, async () => {
    roster = Array.from({ length: 10500 }, (_, i) => 'retired-' + i)
    const app = start()
    await app.request('/refresh')
    const old = roster
    assert.equal((await app.save('/models/select', {
      enabledIds: old, overrides: { [old[0]]: { context: 131072 } },
    })).status, 200)
    roster = ['replacement']
    await app.request('/refresh')
    const { scope, selectionRevision, catalogRevision, withdrawn, enabledIds } = (await app.request('/models')).body
    assert.deepEqual(enabledIds, [])
    assert.deepEqual(withdrawn, { total: 10500, enabled: 10500, overrides: 1, limit: 10500 })
    const patch = { scope, selectionRevision, catalogRevision, enabledIds: roster, overrides: {} }
    assert.equal((await app.request('/models/select', patch)).status, 400)
    assert.equal((await app.request('/models/select', { ...patch, discardWithdrawn: true, catalogRevision: undefined })).status, 409)
    roster = ['replacement', old[0]]
    await app.request('/refresh')
    assert.equal((await app.request('/models/select', { ...patch, discardWithdrawn: true })).status, 409)
    const returned = (await app.request('/models')).body
    assert.deepEqual(returned.enabledIds, [old[0]])
    assert.equal(returned.models.find(model => model.id === old[0]).overrides.context, 131072)
    roster = ['replacement']
    await app.request('/refresh')
    assert.equal((await app.request('/models/select', { ...patch, discardWithdrawn: true })).status, 200)
    const current = (await app.request('/models')).body
    assert.deepEqual(current.enabledIds, roster)
    assert.equal(current.withdrawn, undefined)
    const stored = isProfile(app) ? app.rows()[0] : readPreferences().modelSelectionScopes[scope]
    assert.deepEqual(stored.enabledModelIds, roster)
    assert.deepEqual(stored.modelOverrides, {})
  })

  test.each(selectionRoutes)(`$path requires the opening revision across both routes (profile=${managed})`, async ({ path, field }) => {
    roster = ['one', 'two', 'three']
    const app = start()
    await app.request('/refresh')
    const { scope, selectionRevision, catalogRevision } = (await app.request('/models')).body
    const second = (await app.request('/preferences')).body
    assert.equal(typeof selectionRevision, 'string')
    assert.equal(second.selectionRevision, selectionRevision)
    assert.equal(second.catalogRevision, catalogRevision)
    await app.request('/refresh')
    assert.equal((await app.request('/models')).body.catalogRevision, catalogRevision)
    const first = await app.request(path, { scope, selectionRevision, [field]: ['one', 'three'],
      [path === '/models/select' ? 'overrides' : 'modelOverrides']: { one: { images: true } } })
    assert.equal(first.status, 200)
    assert.notEqual(first.body.selectionRevision, selectionRevision)
    for (const { path, field } of selectionRoutes) {
      for (const stale of [{}, { selectionRevision: second.selectionRevision }]) {
        const rejected = await app.request(path, { scope, ...stale, [field]: ['one', 'two'], modelOverrides: {}, overrides: {}, composerChip: false })
        assert.equal(rejected.status, 409)
        assert.equal(rejected.body.selectionRevision, first.body.selectionRevision)
        assert.equal(rejected.body.scope, scope)
      }
    }
    const after = (await app.request('/models')).body
    assert.deepEqual(after.enabledIds, ['one', 'three'])
    assert.deepEqual(after.models[0].overrides, { images: true })
    assert.equal((await app.request('/preferences')).body.preferences.composerChip, true)
    // ABA is still an expired edit after explicitly restoring the original values.
    const restore = await app.request('/models/select', { scope, selectionRevision: after.selectionRevision, enabledIds: null })
    assert.equal(restore.status, 200)
    assert.notEqual(restore.body.selectionRevision, selectionRevision)
    assert.equal((await app.request(path, { scope, selectionRevision, [field]: ['two'] })).status, 409)
  })

  test(`first discovery and explicit all survive A-B-A, cache loss and restart (profile=${managed})`, async () => {
    const first = managed ? profile() : activate()
    await first.request('/refresh')
    const snapshot = (await first.request('/models')).body
    assert.deepEqual(snapshot.enabledIds, ['model-A'])
    select('B'); roster = ['model-B']; await first.request('/refresh')
    select('A'); roster = ['model-A', 'added']; await first.request('/refresh')
    const again = (await first.request('/models')).body
    assert.deepEqual(again.enabledIds, ['model-A'])
    assert.equal(again.selectionRevision, snapshot.selectionRevision)
    assert.notEqual(again.catalogRevision, snapshot.catalogRevision)
    assert.equal((await first.request('/models/select', { scope: again.scope, enabledIds: null,
      selectionRevision: snapshot.selectionRevision, catalogRevision: snapshot.catalogRevision })).status, 409)
    assert.equal((await first.save('/models/select', { enabledIds: null })).status, 200)
    await first.dispose()
    rmSync(join(scratch, 'dsh-codearts-dock', 'catalog.json'), { force: true })
    roster.push('newer')
    const next = isProfile(first) ? profile(first.rows()) : activate()
    await next.request('/refresh')
    assert.deepEqual((await next.request('/models')).body.enabledIds, ['model-A', 'added'])
  })

  test(`an authoritative empty first discovery does not opt in later additions (profile=${managed})`, async () => {
    roster = []
    const first = start()
    assert.equal((await first.request('/refresh')).body.ok, true)
    const { scope, enabledIds } = (await first.request('/models')).body
    assert.deepEqual(enabledIds, [])
    const row = isProfile(first) ? first.rows()[0] : readPreferences().modelSelectionScopes[scope]
    assert.equal(row.confirmedEmpty, true)
    await first.dispose()
    rmSync(join(scratch, 'dsh-codearts-dock', 'catalog.json'), { force: true })
    roster = ['new']
    const next = isProfile(first) ? profile(first.rows()) : activate()
    await next.request('/refresh')
    assert.deepEqual((await next.request('/models')).body.enabledIds, [])
    assert.equal((await next.save('/models/select', { enabledIds: [] })).status, 400)
    assert.equal((await next.save('/models/select', { enabledIds: ['new'] })).status, 200)
    assert.deepEqual((await next.request('/models')).body.enabledIds, ['new'])
  })

  test(`a temporarily withdrawn deployment keeps its choice and overrides (profile=${managed})`, async () => {
    enterpriseId = 'deployment'
    const app = start()
    await app.request('/refresh')
    assert.equal((await app.save('/models/select', { enabledIds: ['deployment'], overrides: { deployment: { context: 131072 } } })).status, 200)
    enterpriseId = undefined
    await app.request('/refresh')
    assert.deepEqual((await app.request('/models')).body.enabledIds, [])
    assert.equal((await app.save('/models/select', { enabledIds: ['model-A'], overrides: {} })).status, 200)
    enterpriseId = 'deployment'
    await app.request('/refresh')
    const restored = (await app.request('/models')).body.models.find(model => model.id === enterpriseId)
    assert.equal(restored.enabled, true)
    assert.deepEqual(restored.overrides, { context: 131072 })
  })
}

test.each([false, true])('legacy local [] snapshots the first complete roster without losing overrides (scoped=%s)', async scoped => {
  const initial = activate()
  await initial.request('/refresh')
  const { scope } = (await initial.request('/models')).body
  await initial.dispose()
  const dir = join(scratch, 'dsh-codearts-dock')
  const legacy = { enabledModelIds: [], modelOverrides: { 'model-A': { images: true } } }
  writeFileSync(join(dir, 'preferences.json'), JSON.stringify({ composerChip: false, ...legacy,
    ...(scoped ? { modelSelectionScope: scope, modelSelectionScopes: { [scope]: legacy } } : {}) }))
  rmSync(join(dir, 'catalog.json'), { force: true })
  const migrating = activate()
  assert.equal((await migrating.request('/refresh')).body.ok, true)
  assert.deepEqual(readPreferences().modelSelectionScopes[scope], { ...legacy, enabledModelIds: ['model-A'] })
  assert.equal((await migrating.request('/preferences')).body.preferences.composerChip, false)
  assert.equal((await migrating.save('/preferences/save', { enabledModelIds: [] })).status, 400)
  await migrating.dispose()
  rmSync(join(dir, 'catalog.json'), { force: true })
  roster.push('later')
  const next = activate()
  await next.request('/refresh')
  const models = (await next.request('/models')).body
  assert.deepEqual(models.enabledIds, ['model-A'])
  assert.deepEqual(models.models.find(model => model.id === 'model-A').overrides, { images: true })
})

test('a corrupt preference file cannot be overwritten by a partial save', async () => {
  const app = activate()
  await app.request('/refresh')
  const path = join(scratch, 'dsh-codearts-dock', 'preferences.json')
  writeFileSync(path, '{"unreadable":')
  assert.equal((await app.request('/preferences/save', { composerChip: false })).status, 500)
  assert.equal(readFileSync(path, 'utf8'), '{"unreadable":')
})

test('two independent local writers compare their drafts under the same lock', async () => {
  roster = ['a', 'b']
  const first = activate()
  await first.request('/refresh')
  const second = activate()
  await second.request('/refresh')
  const { scope, selectionRevision } = (await first.request('/models')).body
  const responses = await Promise.all([
    first.request('/models/select', { scope, selectionRevision, enabledIds: ['a'] }),
    second.request('/preferences/save', { scope, selectionRevision, enabledModelIds: ['b'] }),
  ])
  assert.deepEqual(responses.map(item => item.status).sort(), [200, 409])
  for (const app of [first, second]) assert.deepEqual((await app.request('/models')).body.enabledIds, [responses[0].status === 200 ? 'a' : 'b'])
})

test.each([false, true])('a switch during a save cannot project A choices into B (profile=%s)', async managed => {
  roster = ['a', 'a2']
  const app = managed ? profile() : activate()
  await app.request('/refresh')
  const { scope, selectionRevision } = (await app.request('/models')).body
  const writing = gate()
  if (isProfile(app)) {
    const commit = app.service.update.getMockImplementation()!
    app.service.update.mockImplementationOnce(async (...args) => { await writing.wait(); return commit(...args) })
  } else preferenceGate = writing.wait
  const saving = app.request('/models/select', { scope, selectionRevision, enabledIds: ['a2'] })
  await writing.entered
  select('B'); roster = ['b']
  const changing = app.request('/refresh')
  await new Promise(setImmediate)
  writing.release()
  assert.equal((await saving).status, 409)
  await changing
  assert.deepEqual((await app.request('/models')).body.enabledIds, ['b'])
  select('A'); roster = ['a', 'a2']; await app.request('/refresh')
  // A host update that was already submitted may commit. A local rename is still cancellable.
  assert.deepEqual((await app.request('/models')).body.enabledIds, managed ? ['a2'] : ['a', 'a2'])
})

test('discovery and saves share a bounded ID contract without reporting a false withdrawal', async () => {
  roster = ['a'.repeat(201), '模'.repeat(240)]
  const app = activate()
  assert.equal((await app.request('/refresh')).body.ok, true)
  assert.deepEqual((await app.request('/models')).body.enabledIds, roster)
  assert.equal((await app.save('/models/select', { enabledIds: roster })).status, 200)
  const saved = readPreferences()
  roster = ['a'.repeat(241)]
  const failed = await app.request('/refresh')
  assert.equal(failed.body.ok, false)
  assert.match(failed.body.error, /模型 ID/)
  assert.deepEqual((await app.request('/models')).body.enabledIds, saved.enabledModelIds)
  assert.deepEqual(readPreferences(), saved)
})
