/** Exercise the actual Dock routes with isolated accounts and no upstream traffic. */
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterAll, afterEach, beforeEach, test, vi } from 'vitest'
import type { ActivityRecord } from '../src/activity.js'

const scratch = mkdtempSync(join(tmpdir(), 'dock-officeace-'))
vi.mock('node:os', async original => ({ ...await original<typeof import('node:os')>(), homedir: () => process.env.APPDATA! }))
for (const name of ['APPDATA', 'XDG_CONFIG_HOME']) vi.stubEnv(name, scratch)
for (const name of ['CODEARTS_DOCK_AK', 'CODEARTS_DOCK_SK', 'CODEARTS_DOCK_SECURITY_TOKEN']) vi.stubEnv(name, '')
vi.stubEnv('DSH_CONNECT_CODEARTS_LEGACY_CREDENTIAL', join(scratch, 'no-legacy.json'))
const { apply } = await import('../src/index.ts')
const { CONFIG_DIR } = await import('../src/paths.ts')
const { OFFICE_MUTATIONS } = await import('../src/officeace/service.ts')
const file = join(CONFIG_DIR, 'officeace.json')
const historyFile = join(CONFIG_DIR, 'officeace-activity.json')
const route = 'officeace-dock'
const model = 'shared'
const baseUrl = 'https://office.example.test/v1'
const fakeKey = 'fake-office-key-a'
const roster = [{ id: model, name: 'Shared model', context_length: 262144, max_output_tokens: 8192, input_modalities: ['text', 'image'] },
  { id: 'short', context_window: 8192 }, { id: 'without-context' }, { id: model }, { id: 'invalid\nname' }]
const sse = (events: unknown[]) => new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('') + 'data: [DONE]\n\n')
const reply = () => sse([{ choices: [{ delta: { content: 'OK' }, finish_reason: 'stop' }] }])
const calls: Array<{ url: string; key: string; body?: any }> = []
let respond: (call: typeof calls[number]) => Response | Promise<Response>
const cleanups = new Set<() => Promise<void>>()

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function mount(codeArts = true) {
  const routes = new Map()
  const adapters = new Map<string, any>()
  const directories = new Map()
  const events: string[] = []
  const cleanupsHere: Array<() => void> = []
  const listeners = new Map()
  const effect = (fn) => {
    const dispose = fn()
    if (typeof dispose === 'function') cleanupsHere.push(dispose)
    return dispose
  }
  let discovery
  const llm = {
    registerAdapter([provider], adapter) {
      assert.ok(!adapters.has(provider))
      adapters.set(provider, adapter)
      listeners.get('llm/adapters-updated')?.()
      return () => adapters.delete(provider)
    },
    registerConfigurableProviders([entry]) {
      directories.set(entry.provider, entry)
      listeners.get('llm/adapters-updated')?.()
      return () => directories.delete(entry.provider)
    },
    registerModelDiscovery(ns, fn) {
      assert.equal(ns, 'test-dock')
      assert.equal(discovery, undefined)
      discovery = fn
      return () => { discovery = undefined }
    },
    listProviders: () => [...adapters.keys()].map(id => ({ id })),
    listModels: async (id) => adapters.get(id).listModels(id),
    resolveModelInfo: (id, model) => adapters.get(id).resolveModel(id, model),
    async prepareCall(config, _signal, configure) {
      const adapter = adapters.get(config.provider)
      const info = await adapter.resolveModel(config.provider, config.model)
      configure(config, { ...info, provider: config.provider })
      return { config: { ...config, maxTokens: config.maxTokens ?? info.defaultMaxTokens },
        context: info.context, inputModalities: info.inputModalities, stream: options => adapter.stream(options) }
    },
    stream: (options) => adapters.get(options.provider).stream(options),
  }
  const ready = apply({
    llm, effect, fiber: { entry: { options: { id: 'test-dock' } } },
    get() {}, on: (name, cb) => listeners.set(name, cb),
    emit: (name, provider) => { if (name === 'llm/models-updated') events.push(provider) },
    inject: (_deps, cb) => cb({ effect, webServer: { register(entry) {
      routes.set(entry.path, entry.handler)
      return () => routes.delete(entry.path)
    } } }),
  }, { registerProvider: codeArts })
  const dispose = async () => {
    cleanups.delete(dispose)
    for (const fn of cleanupsHere.splice(0).reverse()) await fn()
    await ready
  }
  cleanups.add(dispose)
  const requestDock = (path: string, body?: object, headers = {}, remoteAddress = '127.0.0.1'): Promise<any> => new Promise((resolve, reject) => {
    const url = '/plugins/dsh-codearts-dock' + path
    const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), {
      method: body ? 'POST' : 'GET', url, headers, socket: { remoteAddress },
    })
    let status: number
    try {
      routes.get(url.split('?')[0])(req, {
        setHeader() {}, writeHead(code) { status = code },
        end(text) {
          if (text.includes(fakeKey) || text.includes('private-fixture-') || text.includes(modelAuthorization)) {
            return reject(new Error('sensitive key in response'))
          }
          resolve({ status, ...JSON.parse(text) })
        },
      })
    } catch (error) { reject(error) }
  })
  const request = (path: string, body?: object, headers = {}) => requestDock('/officeace' + path, body, headers)
  const add = (label = 'A', apiKey = fakeKey, endpoint = baseUrl) =>
    request('/accounts/save', { label, baseUrl: endpoint, apiKey })
  const options = { provider: route, model, messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] }
  const stream = async (extra = {}) => {
    const chunks: any[] = []
    for await (const chunk of adapters.get(route).stream({ ...options, ...extra })) chunks.push(chunk)
    return chunks
  }
  return { add, adapters, directories, request, requestDock, dispose, llm, stream, options, events, listeners, discover: () => discovery({ provider: route }) }
}

beforeEach(() => {
  rmSync(CONFIG_DIR, { force: true, recursive: true })
  calls.length = 0
  respond = call => call.body ? reply() : Response.json({ data: roster })
  vi.stubGlobal('fetch', async (url: string, init) => {
    assert.ok(String(url).includes('.example.test/'))
    const call = { url: String(url), key: new Headers(init.headers).get('authorization')!, body: init.body && JSON.parse(init.body) }
    calls.push(call)
    return respond(call)
  })
})
afterEach(async () => {
  for (const cleanup of cleanups) await cleanup()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})
afterAll(() => {
  vi.unstubAllEnvs()
  rmSync(scratch, { recursive: true, force: true })
})

test('the OfficeAce composer reads only account metadata and follows the shared display preferences', async () => {
  const app = mount(false)
  const saved = await app.add()
  const before = calls.length
  const path = '/status?view=accounts'
  const result = await app.request(path)
  assert.equal(result.status, 200)
  assert.equal(result.composerChip, true)
  assert.equal(result.activeId, saved.activeId)
  assert.deepEqual(result.accounts, saved.accounts)
  assert.ok(!('models' in result) && !('lastFailure' in result))
  assert.equal(calls.length, before)
  const preferences = await app.requestDock('/preferences/save', { composerChip: false, refreshIntervalMs: 90000 })
  assert.equal(preferences.ok, true)
  assert.deepEqual(await app.request(path), { status: 200, ok: true, composerChip: false, refreshIntervalMs: 90000 })
  assert.deepEqual((await app.request('/status')).models, saved.models, 'settings still need the full catalog')
})

test('OfficeAce history is private, persisted separately, and protected like CodeArts history', async () => {
  const app = mount()
  const empty = { status: 200, ok: true, records: [], limit: 200 }
  assert.deepEqual(await app.request('/activities'), empty)
  assert.equal((await app.requestDock('/officeace/activities', undefined, {}, '192.0.2.2')).status, 403)
  assert.equal((await app.request('/activities/clear')).status, 405)
  assert.equal((await app.request('/activities/clear', [])).status, 400)
  assert.equal((await app.request('/activities/clear', {}, { origin: 'https://foreign.example.test' })).status, 403)
  assert.equal((await app.request('/status')).ok, true)
  assert.equal(existsSync(historyFile), false)
  assert.equal((await app.requestDock('/accounts/rename', {})).ok, false)
  const rename = (await app.requestDock('/activities')).records.find(row => row.action === 'account.rename')
  assert.ok(rename)
  assert.deepEqual(await app.request('/activities'), empty)

  const { activeId: id } = await app.add('SensitiveLabel')
  await app.request('/models/select', { id, enabledIds: [model] })
  await app.request('/refresh', { id })
  await app.request('/models/test', { id, modelId: model })
  await app.request('/preferences', { autoSwitch: true })
  assert.equal((await app.request('/models/select', { id, enabledIds: ['short'] })).status, 400)
  respond = () => Response.json({ error: { message: 'private-fixture-gateway' } }, { status: 401 })
  assert.equal((await app.request('/refresh', { id })).status, 400)
  assert.equal((await app.stream()).at(-1).reason.kind, 'error')
  // An ordered mutation also waits for the preceding stream diagnostic write.
  await app.request('/accounts/remove', { id })
  const history = await app.request('/activities')
  assert.deepEqual(history.records.map(row => [row.action, row.status]), [
    ['account.remove', 'success'], ['models.request', 'error'], ['catalog.refresh', 'error'],
    ['models.save', 'error'], ['settings.save', 'success'], ['models.test', 'success'],
    ['catalog.refresh', 'success'], ['models.save', 'success'], ['account.add', 'success'],
  ])
  assert.deepEqual(history.records[1].details, { reason: 'credentials', phase: 'before_output' })
  assert.deepEqual(history.records[2].details, { reason: 'credentials' })
  assert.deepEqual(history.records[6].details, { total: 3, enabled: 1 })
  assert.deepEqual(history.records[7].details, { total: 3, enabled: 1 })
  const raw = readFileSync(historyFile, 'utf8')
  assert.deepEqual(JSON.parse(raw), history.records)
  for (const value of [id, 'SensitiveLabel', baseUrl, model, fakeKey, 'private-fixture-', 'hello']) assert.ok(!raw.includes(value))
  if (process.platform !== 'win32') assert.equal(statSync(historyFile).mode & 0o777, 0o600)
  await app.dispose()
  const restarted = mount()
  assert.deepEqual(await restarted.request('/activities'), history)
  assert.deepEqual((await restarted.request('/status')).lastFailure, {
    at: history.records[1].at, action: 'models.request', reason: 'credentials', phase: 'before_output',
  })
  assert.deepEqual(await restarted.request('/activities/clear', {}), { status: 200, ok: true })
  assert.deepEqual(await restarted.request('/activities'), empty)
  assert.equal((await restarted.request('/status')).lastFailure, undefined)
  assert.deepEqual((await restarted.requestDock('/activities')).records.find(row => row.id === rename.id), rename)
  await restarted.request('/accounts/connect', {})
  assert.equal((await restarted.requestDock('/activities/clear', {})).ok, true)
  assert.equal((await restarted.request('/activities')).records[0].action, 'account.add')
})

test('OfficeAce history write failure does not block account edits and a failed clear retains the history', async () => {
  const app = mount()
  const { activeId: id } = await app.add()
  const history = await app.request('/activities')
  rmSync(historyFile)
  mkdirSync(historyFile)
  assert.equal((await app.request('/accounts/remove', { id })).ok, true)
  assert.equal((await app.request('/activities/clear', {})).status, 500)
  assert.deepEqual(await app.request('/activities'), history)
})

test('the first authorized account installs a distinct adapter and directory, survives restart, and disconnects cleanly', async () => {
  const app = mount()
  assert.equal((await app.request('/status')).hostAvailable, false)
  assert.deepEqual([...app.adapters.keys()], ['codearts-dock'])
  assert.equal((await app.request('/accounts/connect', {})).status, 400)
  for (const path of OFFICE_MUTATIONS) assert.equal((await app.request(path.slice('/officeace'.length))).status, 405)
  assert.equal((await app.request('/accounts/save', {}, { host: 'localhost', origin: 'https://foreign.example.test' })).status, 403)
  assert.equal(calls.length, 0)
  const saved = await app.add()
  assert.equal(saved.status, 200)
  const id = saved.activeId
  for (const path of ['/auth/start', '/credits', '/claim']) {
    assert.equal((await app.request(path, { id })).ok, false)
  }
  assert.equal(calls.length, 1, 'gateway accounts cannot initiate native account actions')
  assert.equal(app.directories.get(route).settingsNs, 'test-dock')
  assert.ok(app.directories.has('codearts-dock'))
  assert.equal(saved.accounts[0].modelCount, 3)
  assert.deepEqual(saved.models.map(m => [m.id, m.enabled]), [[model, true], ['short', false], ['without-context', true]])
  assert.equal(saved.models[0].supportsImages, true)
  assert.equal((await app.add()).status, 400)
  assert.equal((await app.request('/models/select', { id, enabledIds: ['short'] })).status, 400)
  assert.equal((await app.request('/models/select', { id, enabledIds: ['unknown'] })).status, 400)
  assert.equal((await app.request('/models/select', { id, enabledIds: [], updatedAt: 0 })).status, 409)
  assert.equal((await app.request('/models/select', { id, enabledIds: [model] })).ok, true)
  assert.deepEqual((await app.llm.listModels(route)).map(m => m.id), [model])
  assert.deepEqual((await app.discover()).map(m => m.id), [model])
  assert.ok(app.events.includes(route))
  assert.equal((await app.llm.resolveModelInfo(route, model)).context.contextWindow, 262144)
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600)
  await app.dispose()
  assert.equal(app.adapters.size, 0)
  const restarted = mount(false)
  assert.equal((await restarted.request('/status')).activeId, id)
  assert.deepEqual((await restarted.discover()).map(m => m.id), [model])
  assert.equal(calls.length, 1, 'restart uses only the authorized cached directory')
  assert.equal((await restarted.request('/models/select', { id, enabledIds: [] })).ok, true)
  assert.deepEqual(await restarted.llm.listModels(route), [])
  await assert.rejects(restarted.stream())
  assert.equal((await restarted.request('/models/test', { id, modelId: model })).ok, true)
  assert.equal((await restarted.request('/accounts/remove', { id })).activeId, null)
  assert.equal(restarted.adapters.size, 0)
  assert.equal(readFileSync(file, 'utf8').includes(fakeKey), false)
})

test('OfficeAce connection checks read the upstream roster without changing the local catalog or sending chat', async () => {
  const app = mount()
  const { activeId: id } = await app.add()
  const saved = await app.request('/models/select', { id, enabledIds: [model], overrides: { [model]: { images: false } } })
  const updatedAt = saved.accounts[0].updatedAt
  const before = readFileSync(file, 'utf8')
  const events = [...app.events]
  calls.length = 0
  assert.equal((await app.request('/test')).status, 405)
  assert.equal((await app.request('/test', { id, updatedAt }, { origin: 'https://foreign.example.test' })).status, 403)
  for (const invalid of [{ id }, { id, updatedAt: updatedAt - 1 }, { id: 'unknown', updatedAt }]) {
    assert.equal((await app.request('/test', invalid)).status, 409)
  }
  assert.equal(calls.length, 0)
  respond = () => Response.json({ data: [{ id: 'probe-only' }, roster[1]] })
  const result = await app.request('/test', { id, updatedAt })
  assert.deepEqual(result, { status: 200, ok: true, id, updatedAt, modelCount: 2, compatibleCount: 1, elapsedMs: result.elapsedMs })
  assert.ok(Number.isFinite(result.elapsedMs) && result.elapsedMs >= 0)
  assert.deepEqual(calls, [{ url: baseUrl + '/models', key: 'Bearer ' + fakeKey, body: undefined }])
  respond = () => Response.json({ error: { message: fakeKey } }, { status: 401 })
  assert.equal((await app.request('/test', { id, updatedAt })).ok, false)
  const after = await app.request('/status')
  assert.deepEqual(after.accounts, saved.accounts)
  assert.deepEqual(after.models, saved.models)
  assert.equal(after.lastRequest, undefined)
  assert.equal(after.changes, null)
  assert.equal(after.lastError, saved.lastError)
  assert.deepEqual(app.events, events)
  assert.equal(readFileSync(file, 'utf8'), before)
  const records = (await app.request('/activities')).records.slice(0, 2)
  assert.deepEqual(records.map(row => [row.action, row.status, row.details]), [
    ['connection.test', 'error', { reason: 'credentials' }],
    ['connection.test', 'success', { total: 2 }],
  ])
})

test('a pending OfficeAce connection check cannot confirm a different account after switching', async () => {
  const app = mount()
  const first = await app.add()
  const second = await app.add('B', 'other-fake-key')
  const gate = deferred<Response>()
  const entered = deferred<void>()
  respond = () => { entered.resolve(); return gate.promise }
  const check = app.request('/test', { id: second.activeId, updatedAt: second.accounts[1].updatedAt })
  await entered.promise
  await app.request('/accounts/activate', { id: first.activeId })
  gate.resolve(Response.json({ data: [{ id: 'probe-only' }] }))
  assert.equal((await check).status, 409)
  const after = await app.request('/status')
  assert.equal(after.activeId, first.activeId)
  assert.deepEqual(after.models, first.models)
  assert.deepEqual(after.accounts, second.accounts)
})

test('OfficeAce reports only explicitly declared credit multipliers and preserves them on restart', async () => {
  const app = mount()
  const rows = [
    { id: 'credit', credit: [{ ratio_display: ' 0.25 x ' }], ratio: '9x' },
    { id: 'ratio', ratio: '2×' },
    { id: 'display', ratio_display: '3X' },
    { id: 'unnamed', name: 'Special 8x', price: 8, credit: [{ price: 8 }] },
    { id: 'native-number', ratio: 2 },
    { id: 'number-string', ratio: '2' },
    { id: 'incomplete', credit: [{ ratio_display: '4x discount' }] },
    { id: 'invalid', ratio: fakeKey },
    { id: 'absent' },
  ]
  respond = () => Response.json({ data: rows })
  const saved = await app.add()
  assert.deepEqual(saved.models.map(row => row.ratio), ['0.25x', '2x', '3x', undefined, undefined, undefined, undefined, undefined, undefined])
  await app.dispose()
  const restarted = mount()
  assert.deepEqual((await restarted.request('/status')).models, saved.models)
  rows[1].ratio = '4x'
  const fresh = await restarted.request('/refresh', { id: saved.activeId })
  assert.deepEqual(fresh.changes.changed, [{ id: 'ratio', name: 'ratio', fields: [{ field: 'ratio', before: '2x', after: '4x' }] }])
})

test('OfficeAce keeps declared capabilities separate from per-account choices in discovery, testing and chat', async () => {
  const app = mount()
  const full = { ...roster[0], reasoning_efforts: ['none', 'low', 'high'], default_reasoning_effort: 'none' }
  respond = call => call.body ? reply() : Response.json({ data: [
    { ...full, reasoning_efforts: [...full.reasoning_efforts, call.key.slice('Bearer '.length)] }, ...roster.slice(1),
  ] })
  const first = await app.add()
  const id = first.activeId
  const updatedAt = first.accounts[0].updatedAt
  const initial = first.models[0]
  assert.deepEqual(first.enabledIds, [model, 'without-context'])
  assert.equal(first.selectionIsDefault, true)
  assert.equal(first.accounts[0].refreshedAt, updatedAt)
  assert.deepEqual(initial.declaredStrengths, ['off', 'low', 'high'])
  assert.equal(initial.declaredDefaultStrength, 'off')
  assert.equal(initial.declaredAllowOff, true)
  assert.equal(initial.defaultStrength, 'off')
  assert.equal(initial.overrides, null)
  assert.equal(initial.minContextWindow, 131072)
  assert.equal(initial.maxOutput, 8192)
  assert.deepEqual(initial.defaults, { context: 262144 })
  const overrides = { images: false, context: 204800, allowOff: false, defaultStrength: 'high' }
  const saved = await app.request('/models/select', { id, updatedAt, enabledIds: [model], overrides: { [model]: overrides } })
  assert.equal(saved.enabled, 1)
  assert.equal(saved.total, 3)
  assert.deepEqual(saved.enabledIds, [model])
  assert.equal(saved.selectionIsDefault, false)
  assert.equal(saved.accounts[0].refreshedAt, updatedAt)
  assert.ok(saved.accounts[0].updatedAt > updatedAt)
  const chosen = saved.models[0]
  assert.equal(chosen.declaredImages, true)
  assert.equal(chosen.supportsImages, false)
  assert.equal(chosen.context, 204800)
  assert.equal(chosen.defaults.context, 262144)
  assert.deepEqual(chosen.strengths, ['low', 'high'])
  assert.deepEqual(chosen.declaredStrengths, initial.declaredStrengths)
  assert.equal(chosen.allowOff, false)
  assert.equal(chosen.defaultStrength, 'high')
  assert.deepEqual(chosen.overrides, overrides)
  assert.equal((await app.request('/models/select', { id, updatedAt, enabledIds: null, overrides: {} })).status, 409)
  assert.equal((await app.request('/models/test', { id, updatedAt, modelId: model })).status, 409)
  const [entry] = await app.discover()
  assert.equal(entry.contextWindow, 204800)
  assert.deepEqual(entry.inputModalities, ['text'])
  assert.deepEqual((await app.llm.listModels(route))[0].inputModalities, ['text'])
  const resolved = await app.llm.resolveModelInfo(route, model)
  assert.deepEqual(resolved.reasoning.efforts.map(row => row.id), ['low', 'high'])
  assert.equal(resolved.reasoning.defaultEffort, 'high')
  assert.equal(resolved.context.contextWindow, 204800)
  assert.equal((await app.stream()).at(-1).reason.kind, 'stop')
  assert.equal(calls.at(-1)?.body.reasoning_effort, 'high')
  const test = await app.request('/models/test', { id, modelId: model, overrides: { allowOff: true, defaultStrength: 'off' } })
  assert.equal(test.ok, true)
  assert.equal(calls.at(-1)?.body.reasoning_effort, 'none')
  assert.deepEqual(test.models[0].overrides, overrides)
  const defaults = await app.request('/models/test', { id, modelId: model, overrides: {} })
  assert.equal(defaults.ok, true)
  assert.equal(calls.at(-1)?.body.reasoning_effort, 'none')
  assert.deepEqual(defaults.models[0].overrides, overrides)
  assert.equal((await app.request('/models/test', { id, modelId: model })).ok, true)
  assert.equal(calls.at(-1)?.body.reasoning_effort, 'high')
  const count = calls.length
  assert.equal((await app.stream({ reasoningEffort: 'off' })).at(-1).reason.kind, 'error')
  assert.equal(calls.length, count)
  const alternate = await app.add('B', 'fake-office-key-b')
  assert.equal(alternate.models[0].overrides, null)
  assert.equal(alternate.models[0].supportsImages, true)
  assert.equal((await app.request('/accounts/activate', { id })).models[0].context, 204800)
  assert.deepEqual((await app.request('/models/select', { id, enabledIds: [model] })).models[0].overrides, overrides)
  await app.dispose()
  const restarted = mount()
  const persisted = await restarted.request('/status')
  assert.deepEqual(persisted.models[0], chosen)
  assert.equal(persisted.accounts.find(a => a.id === id).refreshedAt, updatedAt)
  const narrow = { ...full, context_length: 131072, reasoning_efforts: ['low'], input_modalities: ['text'] }
  respond = () => Response.json({ data: [narrow] })
  const reduced = (await restarted.request('/refresh', { id })).models[0]
  assert.equal(reduced.context, 131072)
  assert.equal(reduced.defaultStrength, 'low')
  assert.equal(reduced.allowOff, false)
  assert.deepEqual(reduced.overrides, { context: 131072 })
  assert.equal((await restarted.llm.resolveModelInfo(route, model)).context.contextWindow, 131072)
  respond = () => Response.json({ data: [full] })
  assert.deepEqual((await restarted.request('/refresh', { id })).models[0].overrides, overrides)
  const disabled = await restarted.request('/models/select', { id, enabledIds: null, overrides: { [model]: { allowOff: false, defaultStrength: 'off' } } })
  assert.equal(disabled.models[0].defaultStrength, 'low')
  assert.deepEqual(disabled.models[0].overrides, { allowOff: false })
  const reset = await restarted.request('/models/select', { id, enabledIds: null, overrides: {} })
  assert.deepEqual(reset.models[0], initial)
})

test('OfficeAce rejects invalid contexts, unknown models and unsupported image or thinking overrides before probing', async () => {
  const app = mount()
  const initial = await app.add()
  const id = initial.activeId
  const invalid: Array<[string, unknown]> = [
    [model, { context: 131071 }], [model, { context: 262145 }], [model, { context: 131072.5 }],
    [model, { defaultStrength: 'high' }], [model, { allowOff: true }], [model, { images: 1 }],
    ['without-context', { context: 131072 }], ['without-context', { images: true }],
    ['short', { context: 131072 }], ['unknown', { images: true }], [model, []], [model, null],
  ]
  for (const [modelId, patch] of invalid) {
    assert.equal((await app.request('/models/select', { id, enabledIds: [model], overrides: { [modelId]: patch } })).status, 400)
    assert.equal((await app.request('/models/test', { id, modelId, overrides: patch })).status, 400)
  }
  const after = await app.request('/status')
  assert.deepEqual(after.models, initial.models)
  assert.deepEqual(after.accounts, initial.accounts)
  assert.equal(calls.length, 1)
})

test('OfficeAce diffs declarations per connection, pins existing selections and never persists transient history', async () => {
  const app = mount()
  const first = await app.add()
  const id = first.activeId
  assert.equal(first.changes, null)
  assert.equal(first.lastRequest, undefined)
  await app.request('/models/select', { id, enabledIds: null, overrides: { [model]: { images: false, context: 131072 } } })
  const same = await app.request('/refresh', { id })
  assert.equal(same.changes, null, 'overrides do not change the declaration baseline')
  assert.equal(same.selectionIsDefault, true)
  respond = () => Response.json({ data: [
    { ...roster[0], context_length: 204800 }, roster[1], { id: 'new', name: 'New' },
  ] })
  const refreshed = await app.request('/refresh', { id })
  assert.deepEqual(refreshed.changes, {
    hasChanges: true, at: refreshed.accounts[0].refreshedAt,
    added: [{ id: 'new', name: 'New' }],
    removed: [{ id: 'without-context', name: 'without-context' }],
    changed: [{ id: model, name: 'Shared model', fields: [{ field: 'context', before: 262144, after: 204800 }] }],
  })
  assert.deepEqual(refreshed.enabledIds, [model])
  assert.equal(refreshed.selectionIsDefault, false)
  assert.equal(refreshed.models[0].context, 131072)
  assert.deepEqual((await app.discover()).map(row => row.id), [model])
  assert.deepEqual((await app.request('/refresh', { id })).changes, refreshed.changes)
  const other = await app.add('B', 'fake-office-key-b')
  assert.equal(other.changes, null)
  assert.deepEqual((await app.request('/accounts/activate', { id })).changes, refreshed.changes)
  respond = () => Response.json({ data: [] })
  assert.equal((await app.request('/refresh', { id })).ok, false)
  assert.deepEqual((await app.request('/status')).changes, refreshed.changes)
  respond = () => Response.json({ data: [
    { ...roster[0], context_length: 8192 }, roster[1], { id: 'new' }, roster[2],
  ] })
  const reduced = await app.request('/refresh', { id })
  assert.deepEqual(reduced.enabledIds, ['without-context'], 'a returning model retains its old selection')
  assert.equal(reduced.models[0].compatible, false)
  respond = call => call.body ? reply() : Response.json({ data: [roster[0], roster[1], { id: 'new' }, roster[2]] })
  const restored = await app.request('/refresh', { id })
  assert.deepEqual(restored.enabledIds, [model, 'without-context'])
  assert.equal(restored.models[0].context, 131072)
  await app.stream()
  assert.equal((await app.request('/status')).lastRequest.accountId, id)
  assert.doesNotMatch(readFileSync(file, 'utf8'), /"changes"|"lastRequest"/)
  await app.dispose()
  const restarted = mount()
  const persisted = await restarted.request('/status')
  assert.deepEqual(persisted.enabledIds, restored.enabledIds)
  assert.equal(persisted.changes, null)
  assert.equal(persisted.lastRequest, undefined)
})

test('OfficeAce keeps an explicit empty selection and clears old diagnostics when a gateway is replaced', async () => {
  const app = mount()
  const { activeId: id } = await app.add()
  await app.stream()
  const before = (await app.request('/status')).lastRequest
  assert.equal(before.accountId, id)
  assert.equal(before.source, 'gateway')
  assert.ok(Number.isSafeInteger(before.at))
  await app.request('/models/select', { id, enabledIds: [] })
  respond = () => Response.json({ data: [{ id: 'fresh' }] })
  const refreshed = await app.request('/refresh', { id })
  assert.deepEqual(refreshed.enabledIds, [])
  assert.ok(refreshed.changes.hasChanges)
  const replaced = await app.request('/accounts/save', { id, label: 'A', apiKey: 'new-fake-key', baseUrl: 'https://other.example.test/v2' })
  assert.equal(replaced.changes, null)
  assert.equal(replaced.lastRequest, undefined)
  assert.deepEqual(replaced.enabledIds, ['fresh'])
})

test('a directory model that becomes compatible is not newly enabled by a refresh', async () => {
  const app = mount()
  const first = await app.add()
  respond = () => Response.json({ data: roster.map(row => row.id === 'short' ? { ...row, context_window: 131072 } : row) })
  const refreshed = await app.request('/refresh', { id: first.activeId })
  assert.equal(refreshed.models.find(row => row.id === 'short').compatible, true)
  assert.deepEqual(refreshed.enabledIds, first.enabledIds)
  assert.equal(refreshed.selectionIsDefault, false)
})

test('gateway chat preserves tools, reasoning, usage and account ownership across switches', async () => {
  const app = mount()
  const first = await app.add()
  const bound = await app.adapters.get(route).prepareCall(route, model)
  const second = await app.add('B', 'fake-office-key-b')
  assert.throws(() => bound.stream(app.options), /重新选择/)
  assert.equal((await app.request('/models/test', { id: first.activeId, modelId: model })).status, 409)
  assert.equal((await app.request('/accounts/activate', { id: first.activeId })).activeId, first.activeId)
  assert.equal((await app.request('/accounts/save', { id: second.activeId, label: 'B2', baseUrl, apiKey: 'fake-replacement' })).activeId, first.activeId)
  respond = () => sse([
    { choices: [{ delta: { reasoning_content: 'thinking' } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call-id', function: { name: 'echo', arguments: '{"x":' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '1}' } }] }, finish_reason: 'tool_calls' }] },
    { choices: [], usage: { prompt_tokens: 5, completion_tokens: 10 } },
  ])
  const chunks = await app.stream({ tools: [{ name: 'echo', parameters: { type: 'object' } }] })
  assert.equal(calls.at(-1)?.key, 'Bearer ' + fakeKey)
  assert.equal(calls.at(-1)?.body.tools[0].function.name, 'echo')
  assert.equal(chunks.find(c => c.type === 'reasoning-delta').text, 'thinking')
  assert.deepEqual(chunks.find(c => c.block?.type === 'tool-call').block, { type: 'tool-call', name: 'echo', id: 'call-id', arguments: '{"x":1}' })
  assert.equal(chunks.find(c => c.type === 'usage').usage.outputTokens, 10)
  assert.equal(chunks.at(-1).reason.kind, 'tool-calls')
})

test('automatic switching is opt-in and limited to an enabled model at the same gateway, before any output', async () => {
  const app = mount()
  const first = await app.add()
  await app.add('other', 'fake-other', 'https://other.example.test/v1')
  const hidden = await app.add('hidden', 'fake-hidden')
  await app.request('/models/select', { id: hidden.activeId, enabledIds: [] })
  const textOnly = await app.add('text', 'fake-text')
  await app.request('/models/select', { id: textOnly.activeId, enabledIds: [model], overrides: { [model]: { images: false } } })
  const reduced = await app.add('reduced', 'fake-reduced')
  await app.request('/models/select', { id: reduced.activeId, enabledIds: [model], overrides: { [model]: { context: 131072 } } })
  respond = () => Response.json({ data: [{ ...roster[0], context_length: 131072 }] })
  await app.add('smaller', 'fake-smaller')
  respond = () => Response.json({ data: roster })
  const backup = await app.add('backup', 'fake-backup')
  await app.request('/accounts/activate', { id: first.activeId })
  calls.length = 0
  respond = ({ key }) => key === 'Bearer fake-backup' ? reply() : Response.json({ error: { code: 'insufficient_quota' } }, { status: 402 })
  assert.equal((await app.stream()).at(-1).reason.kind, 'error')
  assert.equal(calls.length, 1)
  assert.equal((await app.request('/status')).lastRequest.accountId, first.activeId)
  await app.request('/preferences', { autoSwitch: true })
  assert.equal((await app.stream()).at(-1).reason.kind, 'stop')
  assert.deepEqual(calls.map(c => c.key), ['Bearer ' + fakeKey, 'Bearer ' + fakeKey, 'Bearer fake-backup'])
  const status = await app.request('/status')
  assert.equal(status.activeId, first.activeId)
  assert.deepEqual(status.lastRequest, { source: 'gateway', accountId: backup.activeId, at: status.lastRequest.at })
  assert.equal((await app.request('/models/test', { id: first.activeId, modelId: model })).ok, false)
  assert.deepEqual((await app.request('/status')).lastRequest, status.lastRequest)
  for (const [status, code] of [[402, 'model_quota_exceeded'], [429, 'rate_limit_exceeded'], [503, 'insufficient_quota']] as const) {
    calls.length = 0
    respond = () => Response.json({ error: { code, message: fakeKey } }, { status })
    const chunks = await app.stream()
    assert.equal(chunks.at(-1).reason.kind, 'error')
    assert.equal(JSON.stringify(chunks).includes(fakeKey), false)
    assert.equal(calls.length, 1, code)
  }
  calls.length = 0
  respond = ({ key }) => key === 'Bearer fake-backup' ? reply() : Response.json({ error: { code: 'account_rate_limit_exceeded' } }, { status: 429 })
  assert.equal((await app.stream()).at(-1).reason.kind, 'stop')
  assert.equal(calls.length, 2)
  assert.equal((await app.request('/accounts/remove', { id: backup.activeId })).lastRequest, undefined)
  calls.length = 0
  respond = () => sse([{ choices: [{ delta: { content: 'partial' } }] }, { error: { code: 'insufficient_quota' } }])
  assert.equal((await app.stream()).at(-1).reason.kind, 'error')
  assert.equal(calls.length, 1)
  respond = () => Response.json({ error: { message: fakeKey } }, { status: 401 })
  assert.equal((await app.request('/refresh', { id: first.activeId })).status, 400)
  assert.ok((await app.request('/status')).lastError)
  assert.equal((await app.llm.listModels(route)).length, 2)
  assert.equal((await app.request('/models/test', { id: first.activeId, modelId: model })).status, 400)
  assert.equal(calls.length, 3, 'explicit tests never try a backup')
  const { records } = await app.request('/activities')
  assert.deepEqual(records.filter(row => row.action === 'account.autoswitch').map(row => row.details.reason), ['rate_limited', 'insufficient'])
  assert.ok(records.some(row => row.action === 'models.request' && row.details.phase === 'partial'))
})

test('removing an OfficeAce account also removes it from the managed backup', async () => {
  const app = mount()
  const backup = file + '.bak'
  const { activeId: first } = await app.add()
  const { activeId: second } = await app.add('B', 'fake-other')
  assert.equal(JSON.parse(readFileSync(backup, 'utf8')).activeId, first, 'ordinary saves keep the prior state')
  assert.equal((await app.request('/accounts/remove', { id: first })).activeId, second)
  const remaining = JSON.parse(readFileSync(backup, 'utf8'))
  assert.deepEqual(remaining.accounts.map(row => row.id), [second])
  assert.equal(remaining.activeId, second)
  assert.equal((await app.request('/accounts/remove', { id: second })).activeId, null)
  assert.equal(existsSync(backup), false)
})

test('an OfficeAce removal cannot report success when its backup cannot be cleared', async () => {
  const app = mount()
  const { activeId: id } = await app.add()
  const before = readFileSync(file, 'utf8')
  mkdirSync(file + '.bak')
  assert.equal((await app.request('/accounts/remove', { id })).ok, false)
  assert.equal((await app.request('/status')).activeId, id)
  assert.equal(readFileSync(file, 'utf8'), before)
})

test('a stale refresh cannot restore a deleted account or overwrite a corrupt store', async () => {
  const app = mount()
  const { activeId: id } = await app.add()
  const gate = deferred<Response>()
  const entered = deferred<void>()
  respond = () => { entered.resolve(); return gate.promise }
  const refresh = app.request('/refresh', { id })
  await entered.promise
  assert.equal((await app.request('/accounts/remove', { id })).ok, true)
  gate.resolve(Response.json({ data: roster }))
  assert.equal((await refresh).status, 409)
  assert.equal((await app.request('/status')).accounts.length, 0)
  assert.ok(!app.adapters.has(route))
  await app.dispose()
  writeFileSync(file, '{malformed')
  const next = mount()
  assert.match((await next.request('/status')).error, /officeace.json/)
  assert.equal((await next.add()).status, 400)
  assert.equal(readFileSync(file, 'utf8'), '{malformed')
  assert.ok(next.adapters.has('codearts-dock'))
})

test('an optional host provider is explicitly linked without requesting any key or crossing channels', async () => {
  const app = mount()
  app.adapters.set('officeace', { listModels: async () => [] })
  assert.equal((await app.request('/status')).hostAvailable, true)
  assert.match((await app.request('/accounts/connect', {})).error, /华为云账号授权果办/)
  assert.equal(app.adapters.has(route), false)
  const host = {
    listModels: async () => [{ id: model, name: 'Native model' }],
    resolveModel: async () => ({
      id: model, name: 'Native model', context: { contextWindow: 262144 }, defaultMaxTokens: 65536,
      inputModalities: ['text', 'image'], reasoning: { efforts: [{ id: 'off' }, { id: 'high' }], defaultEffort: 'high' },
    }),
    async *stream(options) {
      assert.equal(options.provider, 'officeace')
      yield { type: 'text-delta', text: 'OK' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  app.adapters.set('officeace', host)
  const linked = await app.request('/accounts/connect', {})
  assert.equal(linked.activeId, 'officeace')
  assert.equal(linked.models[0].context, 262144)
  assert.deepEqual(linked.models[0].declaredStrengths, ['off', 'high'])
  assert.equal(linked.models[0].defaultStrength, 'high')
  assert.equal(linked.models[0].declaredImages, true)
  assert.equal(linked.models[0].maxOutput, 65536)
  const id = linked.activeId
  const probe = await app.request('/test', { id, updatedAt: linked.accounts[0].updatedAt })
  assert.equal(probe.modelCount, 1)
  assert.equal(probe.compatibleCount, 1)
  assert.deepEqual((await app.request('/status')).accounts, linked.accounts)
  assert.equal((await app.request('/status')).lastRequest, undefined)
  assert.equal((await app.request('/models/select', { id, enabledIds: [], overrides: { [model]: { images: false } } })).status, 400)
  assert.equal((await app.request('/models/test', { id, modelId: model, overrides: { images: false } })).status, 400)
  assert.deepEqual((await app.request('/models/select', { id, enabledIds: [], overrides: {} })).enabledIds, [])
  assert.deepEqual((await app.request('/models/select', { id, enabledIds: null, overrides: {} })).enabledIds, [model])
  assert.equal((await app.request('/models/test', { id: 'officeace', modelId: model })).ok, true)
  assert.equal((await app.request('/status')).lastRequest, undefined)
  assert.equal((await app.stream()).at(-1).reason.kind, 'stop')
  const { lastRequest } = await app.request('/status')
  assert.equal(lastRequest.accountId, 'officeace')
  assert.equal(lastRequest.source, 'host')
  assert.equal(calls.length, 0)
  assert.ok(!readFileSync(file, 'utf8').includes('apiKey'))
  assert.equal((await app.request('/accounts/remove', { id: 'officeace' })).ok, true)
  assert.equal((await app.request('/status')).lastRequest, undefined)
  assert.ok(app.adapters.has('officeace'))
  assert.ok(!app.adapters.has(route))
})

test('partial host resolution keeps the prior catalog and relinking a host cannot resurrect old changes', async () => {
  const app = mount()
  let partial = false
  let ids = [model, 'second']
  app.adapters.set('officeace', {
    listModels: async () => ids.map(id => ({ id })),
    resolveModel: async (_provider, id) => {
      if (partial && id === 'second') throw new Error(fakeKey)
      return { id, name: id }
    },
  })
  const { activeId: id } = await app.request('/accounts/connect', {})
  partial = true
  assert.equal((await app.request('/refresh', { id })).ok, false)
  const prior = await app.request('/status')
  assert.equal(prior.changes, null)
  assert.deepEqual(prior.enabledIds, ids)
  partial = false
  ids = [model, 'third']
  const refreshed = await app.request('/refresh', { id })
  assert.deepEqual(refreshed.changes.removed, [{ id: 'second', name: 'second' }])
  assert.deepEqual(refreshed.changes.added, [{ id: 'third', name: 'third' }])
  assert.deepEqual(refreshed.enabledIds, [model])
  await app.request('/accounts/remove', { id })
  const relinked = await app.request('/accounts/connect', {})
  assert.equal(relinked.activeId, id)
  assert.equal(relinked.changes, null)
  assert.deepEqual(relinked.enabledIds, ids)
})

test('host reload invalidates prepared calls and upstream diagnostics never escape', async () => {
  const app = mount()
  let dispatched = 0
  let code = 'PROVIDER_ERROR'
  const host = {
    listModels: async () => [{ id: 'unavailable' }, { id: model }],
    resolveModel: async (_provider, id) => {
      if (id !== model) throw new Error(fakeKey)
      return { id, name: 'Native model', context: { contextWindow: 262144 } }
    },
    async *stream() {
      dispatched++
      yield { type: 'finish', reason: { kind: 'error', failure: { message: fakeKey, code } } }
    },
  }
  app.adapters.set('officeace', host)
  const linked = await app.request('/accounts/connect', {})
  assert.deepEqual(linked.models.map(m => m.id), [model])
  const bound = await app.adapters.get(route).prepareCall(route, model)
  app.listeners.get('llm/adapters-updated')()
  await assert.rejects(bound.stream(app.options).next(), /果办/)
  assert.equal(dispatched, 0)
  assert.equal((await app.request('/status')).lastRequest, undefined)
  const failure = await app.stream()
  assert.equal(failure.at(-1).reason.failure.code, 'INVALID_RESPONSE')
  assert.ok(!JSON.stringify(failure).includes(fakeKey))
  assert.ok((await app.request('/status')).lastError)
  code = 'CONTEXT_WINDOW_EXCEEDED'
  const overflow = await app.stream()
  assert.equal(overflow.at(-1).reason.failure.code, code)
  assert.ok(!JSON.stringify(overflow).includes(fakeKey))
  assert.equal((await app.request('/models/test', { id: 'officeace', modelId: model })).status, 400)
})

test('caller cancellation, provider reload and unload stop pending host operations', async () => {
  const app = mount()
  const host = {
    listModels: async () => [{ id: model }],
    resolveModel: async () => ({ id: model }),
    stream() { assert.fail('must never send a chat after cancellation') },
  }
  app.adapters.set('officeace', host)
  assert.equal((await app.request('/accounts/connect', {})).status, 200)
  let entered = deferred<void>()
  host.listModels = () => {
    entered.resolve()
    return new Promise(() => {})
  }
  const controller = new AbortController()
  const pending = app.stream({ signal: controller.signal })
  await entered.promise
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  entered = deferred<void>()
  const testCall = app.request('/models/test', { id: 'officeace', modelId: model })
  await entered.promise
  app.listeners.get('llm/adapters-updated')()
  assert.equal((await testCall).status, 400)
  entered = deferred<void>()
  const duringUnload = app.stream()
  await entered.promise
  await app.dispose()
  await assert.rejects(duringUnload, { name: 'AbortError' })
})

// Mock only the network. Every test below uses the real HTTP handlers,
// registration lifecycle, account store, token exchange and chat adapter.
const officeOrigin = 'https://officeace.cn-southwest-2.huaweicloud-agentarts.com'
const claw = 'https://agentarts.cn-southwest-2.myhuaweicloud.com/v1/claw'
const exchange = 'https://sts.cn-north-4.myhuaweicloud.com/v1/oauth2/tokens'
const modelAuthorization = Buffer.from('private-fixture-app:private-fixture-secret').toString('base64')

function nativeCloud() {
  const urls: string[] = []
  let state = ''
  let challenge = ''
  const cloud = {
    urls, account: 'private-fixture-account-000001', subscribed: true, base: officeOrigin,
    models: [roster[0]] as unknown[],
    code: (): Response | Promise<Response> => Response.json({ state, code: 'private-fixture-code' }),
    async start(app: ReturnType<typeof mount>, id?: string) {
      const result = await app.request('/auth/start', { id })
      assert.equal(result.ok, true, result.error)
      const page = new URL(result.loginUrl)
      assert.equal(page.origin + page.pathname, 'https://auth.huaweicloud.com/authui/login.html')
      const authorize = new URL(page.searchParams.get('service')!)
      assert.equal(authorize.origin + authorize.pathname, 'https://auth.huaweicloud.com/authui/v1/oauth2/authorize')
      assert.equal(authorize.searchParams.get('state'), state)
      assert.equal(authorize.searchParams.get('redirect_uri'), claw + '/auth/callback')
      assert.equal(authorize.searchParams.get('code_challenge_method'), 'SHA-256')
      assert.ok(!authorize.searchParams.has('code_verifier'))
      challenge = authorize.searchParams.get('code_challenge')!
      assert.ok(result.sessionId && result.sessionId !== state)
      return { sessionId: result.sessionId }
    },
  }
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    urls.push(url)
    assert.equal(init.redirect, 'error')
    assert.equal(init.credentials, 'omit')
    const headers = new Headers(init.headers)
    const auth = headers.get('authorization')
    switch (url) {
      case claw + '/auth/state':
        assert.equal(init.method, 'POST')
        state = 'fixture-state-' + urls.length
        return Response.json({ state })
      case claw + '/auth/code?state=' + state:
        assert.equal(auth, null)
        return cloud.code()
      case exchange: {
        const form = new URLSearchParams(String(init.body))
        assert.equal(form.get('grant_type'), 'authorization_code')
        assert.equal(form.get('redirect_uri'), claw + '/auth/callback')
        assert.equal(form.get('code'), 'private-fixture-code')
        assert.equal(createHash('sha256').update(form.get('code_verifier')!).digest('base64url'), challenge)
        assert.ok(headers.get('DPoP'))
        return Response.json({
          credentials: {
            access_key_id: 'private-fixture-ak', secret_access_key: 'private-fixture-sk',
            security_token: 'private-fixture-security', expiration: new Date(Date.now() + 3600_000).toISOString(),
          }, refresh_token: 'private-fixture-refresh',
        })
      }
      case claw + '/client-permission-validate':
        assert.match(auth!, /^SDK-HMAC-SHA256 /)
        assert.equal(headers.get('x-security-token'), 'private-fixture-security')
        return Response.json({
          account_id: cloud.account,
          subscription: cloud.subscribed ? { model_info: {
            model_api_url_base: cloud.base,
            model_auth_info: { model_app_key: 'private-fixture-app', model_app_secret: 'private-fixture-secret' },
          } } : null,
        })
      case officeOrigin + '/v2/models':
        assert.equal(auth, 'Basic ' + modelAuthorization)
        assert.equal(headers.get('x-security-token'), null)
        return Response.json({ models: [...cloud.models, ...['private-fixture-secret', modelAuthorization].map(id => ({ id }))] })
      case officeOrigin + '/v2/chat/completions':
        assert.equal(auth, 'Basic ' + modelAuthorization)
        assert.equal(headers.get('x-security-token'), null)
        assert.equal(JSON.parse(String(init.body)).model, model)
        return reply()
      case officeOrigin + '/v1/subscription':
        assert.match(auth!, /^V11-HMAC-SHA256 /)
        return Response.json({ bonus_skus: [{ points: '90', current_value: '5' }] })
      case officeOrigin + '/v1/subscription/bonus/claim':
        assert.match(auth!, /^V11-HMAC-SHA256 /)
        assert.equal(init.method, 'POST')
        return Response.json({ bonus_skus: [{ points: 50 }] })
      default: assert.fail('unexpected OfficeAce network request')
    }
  })
  return cloud
}

test('browser sign-in without a host plugin supports discovery, chat, credits and restart', async () => {
  const cloud = nativeCloud()
  const app = mount()
  assert.deepEqual([...app.adapters.keys()], ['codearts-dock'])
  const session = await cloud.start(app)
  const authorized = cloud.code
  cloud.code = () => new Response(null, { status: 202 })
  assert.equal((await app.request('/auth/poll', session)).stage, 'pending')
  assert.equal(existsSync(file), false)
  assert.deepEqual((await app.request('/activities')).records, [])
  cloud.code = authorized
  assert.equal((await app.request('/auth/poll', session)).stage, 'complete')
  assert.equal((await app.request('/auth/poll', session)).ok, false)
  const { activeId: id, accounts, hostAvailable } = await app.request('/status')
  assert.equal(hostAvailable, false)
  assert.deepEqual(accounts.map(a => [a.id, a.kind]), [[id, 'native']])
  assert.ok(id)
  assert.deepEqual([...app.adapters.keys()], ['codearts-dock', route])
  assert.deepEqual((await app.discover()).map(m => m.id), [model])
  assert.equal((await app.request('/refresh', { id })).ok, true)
  assert.equal((await app.request('/models/test', { id, modelId: model })).ok, true)
  assert.equal((await app.request('/status')).lastRequest, undefined)
  const chunks = await app.stream()
  assert.equal((await app.request('/status')).lastRequest.source, 'native')
  assert.equal((await app.request('/status')).lastRequest.accountId, id)
  assert.equal(chunks.find(c => c.type === 'text-delta').text, 'OK')
  assert.equal(chunks.at(-1).reason.kind, 'stop')
  assert.ok(!JSON.stringify(chunks).includes('private-fixture-'))
  assert.equal((await app.request('/credits', { id })).credits, 85)
  assert.equal((await app.request('/credits', { id, background: true })).credits, 85)
  const beforeClaim = (await app.request('/status')).accounts[0]
  assert.equal(beforeClaim.claimedAt, undefined)
  assert.ok(!cloud.urls.some(url => url.endsWith('/claim')))
  const started = Date.now()
  const claimed = await app.request('/claim', { id })
  assert.equal(claimed.claimed, 50)
  assert.equal(claimed.already, false)
  const afterClaim = (await app.request('/status')).accounts[0]
  assert.ok(afterClaim.claimedAt >= started && afterClaim.claimedAt <= Date.now())
  assert.equal(claimed.claimedAt, afterClaim.claimedAt)
  assert.deepEqual(afterClaim, { ...beforeClaim, claimedAt: afterClaim.claimedAt })
  assert.equal(cloud.urls.filter(url => url.endsWith('/claim')).length, 1)
  const { records } = await app.request('/activities')
  assert.deepEqual(records.map(row => row.action), ['checkin.manual', 'account.check', 'models.test', 'catalog.refresh', 'credentials.save'])
  assert.deepEqual(records[0].details, { claimed: 1 })
  assert.deepEqual(records[1].details, {})
  assert.doesNotMatch(readFileSync(historyFile, 'utf8'), /private-fixture-|sessionId|credits|proof|token/i)
  assert.doesNotMatch(readFileSync(file, 'utf8'), /private-fixture-(app|secret|code|account)/)
  assert.ok(!readFileSync(file, 'utf8').includes(modelAuthorization))
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600)
  await app.dispose()
  cloud.urls.length = 0
  const restarted = mount()
  assert.equal((await restarted.request('/status')).activeId, id)
  assert.deepEqual((await restarted.request('/status')).accounts[0], afterClaim)
  assert.deepEqual((await restarted.discover()).map(m => m.id), [model])
  assert.deepEqual(cloud.urls, [])
  assert.equal((await restarted.stream()).at(-1).reason.kind, 'stop')
  assert.deepEqual(cloud.urls, [claw + '/client-permission-validate', officeOrigin + '/v2/chat/completions'])
  assert.equal((await restarted.request('/accounts/remove', { id })).activeId, null)
  assert.deepEqual([...restarted.adapters.keys()], ['codearts-dock'])
  assert.doesNotMatch(readFileSync(file, 'utf8'), /private-fixture-/)
  assert.equal(existsSync(file + '.bak'), false)
})

const legacyClaimAt = Date.parse('2026-12-27T16:02:00Z')
const legacyClaim = { at: legacyClaimAt, action: 'checkin.manual', status: 'success', details: { claimed: 1 } } as const
const legacySkip = { at: legacyClaimAt + 1000, action: 'checkin.manual', status: 'success', details: { skipped: 1 } } as const

async function legacyOfficeCheckin(rows: ReadonlyArray<Omit<ActivityRecord, 'id' | 'category'>>, multiple = false) {
  vi.setSystemTime(new Date('2026-12-27T15:45:00Z'))
  const cloud = nativeCloud()
  const app = mount(false)
  assert.equal((await app.request('/auth/poll', await cloud.start(app))).stage, 'complete')
  if (multiple) {
    cloud.account = 'private-fixture-account-000002'
    assert.equal((await app.request('/auth/poll', await cloud.start(app))).stage, 'complete')
  }
  const { accounts } = await app.request('/status')
  assert.equal(accounts.length, multiple ? 2 : 1)
  assert.ok(accounts.every(account => account.kind === 'native' && account.claimedAt === undefined))
  const { records } = await app.request('/activities')
  await app.dispose()
  // Legacy stores predate both the per-account check-in and the state revision.
  const legacy = JSON.parse(readFileSync(file, 'utf8'))
  delete legacy.revision
  writeFileSync(file, JSON.stringify(legacy))
  const oldRecords = rows.map(row => ({ ...row, id: randomUUID(), category: row.action === 'checkin.manual' ? 'checkin' : 'account' }))
  writeFileSync(historyFile, JSON.stringify([...oldRecords, ...records].sort((a, b) => b.at - a.at)))
  // Same UTC date on both sides of midnight in Beijing.
  vi.setSystemTime(new Date('2026-12-27T16:05:00Z'))
  const fetch = vi.fn(() => { throw new Error('Unexpected network request while restoring check-in history') })
  vi.stubGlobal('fetch', fetch)
  const restarted = mount(false)
  assert.deepEqual((await restarted.request('/activities')).records.slice(0, oldRecords.length), oldRecords.sort((a, b) => b.at - a.at))
  return { app: restarted, fetch, id: accounts[0].id }
}

test('an unambiguous legacy OfficeAce reward restores the original check-in time across restarts', async () => {
  const { app, fetch, id } = await legacyOfficeCheckin([legacyClaim, legacySkip])
  const { accounts } = await app.request('/status')
  assert.equal(accounts[0].id, id)
  assert.equal(accounts[0].claimedAt, legacyClaimAt)
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).accounts[0].claimedAt, legacyClaimAt)
  assert.deepEqual((await app.request('/activities')).records.slice(0, 2).map(row => row.details), [{ skipped: 1 }, { claimed: 1 }])
  assert.equal((await app.request('/activities/clear', {})).ok, true)
  await app.dispose()
  const restarted = mount(false)
  assert.equal((await restarted.request('/status')).accounts[0].claimedAt, legacyClaimAt)
  assert.equal(fetch.mock.calls.length, 0)
})

test.each([
  { scenario: 'a later account removal', rows: [legacyClaim, { ...legacySkip, action: 'account.remove', details: {} }] },
  { scenario: 'a later authorization', rows: [legacyClaim, { ...legacySkip, action: 'credentials.save', details: {} }] },
  { scenario: 'a same-millisecond later account removal', rows: [{ ...legacyClaim, action: 'account.remove', details: {} }, legacyClaim] },
  { scenario: 'multiple native accounts', rows: [legacyClaim], multiple: true },
  { scenario: 'the previous day in Beijing', rows: [{ ...legacyClaim, at: Date.parse('2026-12-27T15:59:59Z') }] },
  { scenario: 'only a skipped claim', rows: [legacySkip] },
  { scenario: 'only a failed claim', rows: [{ ...legacyClaim, status: 'error' as const }] },
])('legacy OfficeAce check-in is not restored for $scenario', async ({ rows, multiple }) => {
  const { app, fetch } = await legacyOfficeCheckin(rows, multiple)
  const { accounts } = await app.request('/status')
  assert.equal(accounts.length, multiple ? 2 : 1)
  assert.ok(accounts.every(account => account.claimedAt === undefined))
  assert.ok(JSON.parse(readFileSync(file, 'utf8')).accounts.every(account => account.claimedAt === undefined))
  assert.equal(fetch.mock.calls.length, 0)
})

test('native discovery and refresh skip disabled models and reject stale picks before sending', async () => {
  const cloud = nativeCloud()
  const app = mount()
  const other = { id: 'other', status: 'active' }
  cloud.models = [roster[0], other, { id: 'offline', status: 'disabled' }]
  assert.equal((await app.request('/auth/poll', await cloud.start(app))).stage, 'complete')
  const { activeId: id, enabledIds } = await app.request('/status')
  assert.deepEqual(enabledIds, [model, other.id])
  cloud.models = [{ ...roster[0], status: 'disabled' }, other]
  const refreshed = await app.request('/refresh', { id })
  assert.deepEqual(refreshed.enabledIds, [other.id])
  assert.deepEqual(refreshed.changes.removed.map(row => row.id), [model])
  assert.deepEqual((await app.discover()).map(row => row.id), [other.id])
  cloud.urls.length = 0
  assert.equal((await app.request('/models/select', { id, enabledIds: [model] })).ok, false)
  assert.equal((await app.request('/models/test', { id, modelId: model })).ok, false)
  await assert.rejects(app.stream(), /已变化/)
  assert.deepEqual(cloud.urls, [])
})

test('explicit withdrawal of every native version survives restart without trusting malformed or empty catalogs', async () => {
  const cloud = nativeCloud()
  const app = mount()
  assert.equal((await app.request('/auth/poll', await cloud.start(app))).stage, 'complete')
  const { activeId: id } = await app.request('/status')
  for (const invalid of [[], [{ status: 'disabled' }], [{ id: model, status: 'disabled' }, {}]]) {
    cloud.models = invalid
    assert.equal((await app.request('/refresh', { id })).ok, false)
    assert.deepEqual((await app.discover()).map(row => row.id), [model])
  }
  cloud.models = [{ ...roster[0], status: ' Disabled ' }]
  const empty = await app.request('/refresh', { id })
  assert.equal(empty.ok, true)
  assert.deepEqual(empty.enabledIds, [])
  assert.deepEqual(empty.changes.removed.map(row => row.id), [model])
  assert.deepEqual(await app.discover(), [])
  await app.dispose()

  const restarted = mount()
  cloud.urls.length = 0
  assert.equal((await restarted.request('/status')).activeId, id)
  assert.deepEqual(await restarted.llm.listModels(route), [])
  assert.equal((await restarted.request('/models/test', { id, modelId: model })).ok, false)
  await assert.rejects(restarted.stream(), /已变化/)
  assert.deepEqual(cloud.urls, [])
  cloud.models = [roster[0], { id: 'new' }]
  assert.deepEqual((await restarted.request('/refresh', { id })).enabledIds, [model])
})

test('a native disabled-model rejection reports a model issue in tests, chat and persisted diagnostics', async () => {
  const cloud = nativeCloud()
  const app = mount()
  const upstream = globalThis.fetch
  const requests: string[] = []
  vi.stubGlobal('fetch', async (url, init) => {
    if (url !== officeOrigin + '/v2/chat/completions') return upstream(url, init)
    requests.push(String(url))
    const error = { code: 'ModelArts.81004', type: 'Forbidden', message: 'private-fixture-error' }
    return new Response('data:' + JSON.stringify({ error, error_code: error.code }) + '\n\ndata:[DONE]\n\n',
      { status: 403, headers: { 'Content-Type': 'text/event-stream' } })
  })
  assert.equal((await app.request('/auth/poll', await cloud.start(app))).stage, 'complete')
  const { activeId: id } = await app.request('/status')
  const probe = await app.request('/models/test', { id, modelId: model })
  assert.match(probe.error, /未启用.*重读模型目录/)
  const { failure } = (await app.stream()).at(-1).reason
  assert.equal(failure.message, probe.error)
  assert.equal(failure.status, 403)
  assert.equal(failure.providerCode, 'ModelArts.81004')
  assert.deepEqual(requests, Array(2).fill(officeOrigin + '/v2/chat/completions'))
  assert.equal((await app.request('/status')).lastError, probe.error)
  await app.dispose()
  const restarted = mount()
  assert.equal((await restarted.request('/status')).lastFailure.reason, 'model_disabled')
  const history = await restarted.request('/activities')
  assert.deepEqual(history.records.slice(0, 2).map(row => row.details.reason), ['model_disabled', 'model_disabled'])
  assert.doesNotMatch(readFileSync(historyFile, 'utf8'), /private-fixture-|ModelArts/)
})

test('a native OfficeAce connection check revalidates service access without chat, rewards, or catalog writes', async () => {
  const cloud = nativeCloud()
  const app = mount()
  assert.equal((await app.request('/auth/poll', await cloud.start(app))).stage, 'complete')
  const { activeId: id, accounts } = await app.request('/status')
  const body = { id, updatedAt: accounts[0].updatedAt }
  const before = readFileSync(file, 'utf8')
  cloud.urls.length = 0
  cloud.models.push({ id: 'probe-only' })
  assert.equal((await app.request('/test', body)).modelCount, 2)
  assert.deepEqual(cloud.urls, [claw + '/client-permission-validate', officeOrigin + '/v2/models'])
  cloud.urls.length = 0
  cloud.subscribed = false
  assert.equal((await app.request('/test', body)).ok, false)
  assert.deepEqual(cloud.urls, [claw + '/client-permission-validate'])
  assert.deepEqual((await app.request('/status')).accounts, accounts)
  assert.equal(readFileSync(file, 'utf8'), before)
})

test('renewing a native login clears its old request and catalog changes without changing the selected models', async () => {
  const cloud = nativeCloud()
  const app = mount()
  assert.equal((await app.request('/auth/poll', await cloud.start(app))).stage, 'complete')
  const { activeId: id } = await app.request('/status')
  cloud.models.push({ id: 'just-added' })
  const changed = await app.request('/refresh', { id })
  assert.deepEqual(changed.changes.added, [{ id: 'just-added', name: 'just-added' }])
  assert.deepEqual(changed.enabledIds, [model])
  await app.stream()
  assert.equal((await app.request('/status')).lastRequest.accountId, id)
  assert.equal((await app.request('/auth/poll', await cloud.start(app, id))).stage, 'complete')
  const renewed = await app.request('/status')
  assert.equal(renewed.activeId, id)
  assert.equal(renewed.changes, null)
  assert.equal(renewed.lastRequest, undefined)
  assert.deepEqual(renewed.enabledIds, [model])
})

test.each(['before polling', 'during polling'])('browser sign-in cannot restore an account removed %s', async timing => {
  const cloud = nativeCloud()
  const app = mount(false)
  assert.equal((await app.request('/auth/poll', await cloud.start(app))).stage, 'complete')
  const { activeId: id } = await app.request('/status')
  // The settings page starts a generic login, without the existing account ID.
  const session = await cloud.start(app)
  const remove = async () => assert.equal((await app.request('/accounts/remove', { id })).activeId, null)
  if (timing === 'before polling') await remove()
  else {
    const code = cloud.code
    cloud.code = async () => { await remove(); return code() }
  }
  assert.equal((await app.request('/auth/poll', session)).status, 409)
  assert.deepEqual((await app.request('/status')).accounts, [])
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).accounts, [])
  assert.equal(app.adapters.has(route), false)
})

test('a concurrent preference save survives browser sign-in for the same account', async () => {
  const cloud = nativeCloud()
  const app = mount(false)
  assert.equal((await app.request('/auth/poll', await cloud.start(app))).stage, 'complete')
  const { activeId: id } = await app.request('/status')
  const code = cloud.code
  cloud.code = async () => {
    assert.equal((await app.request('/preferences', { autoSwitch: true })).ok, true)
    return code()
  }
  assert.equal((await app.request('/auth/poll', await cloud.start(app))).stage, 'complete')
  const status = await app.request('/status')
  assert.equal(status.activeId, id)
  assert.equal(status.autoSwitch, true)
})

test('reauthorization verifies the account and preserves its model selection and other grants', async () => {
  const cloud = nativeCloud()
  const app = mount()
  const signIn = async (id?: string) => app.request('/auth/poll', await cloud.start(app, id))
  assert.equal((await signIn()).stage, 'complete')
  const first = (await app.request('/status')).activeId
  const override = { images: false, context: 131072 }
  assert.equal((await app.request('/models/select', { id: first, enabledIds: [], overrides: { [model]: override } })).ok, true)
  cloud.account = 'private-fixture-account-000002'
  assert.equal((await signIn()).stage, 'complete')
  const second = (await app.request('/status')).activeId
  assert.notEqual(first, second)
  assert.equal((await app.request('/status')).models[0].overrides, null)
  const before = readFileSync(file, 'utf8')
  const count = cloud.urls.length
  assert.equal((await app.request('/credits', { id: first })).ok, false)
  assert.equal((await app.request('/claim', { id: first })).ok, false)
  assert.equal(cloud.urls.length, count)
  assert.equal((await signIn(first)).ok, false)
  assert.equal(readFileSync(file, 'utf8'), before)
  cloud.account = 'private-fixture-account-000001'
  assert.equal((await signIn(first)).stage, 'complete')
  assert.equal((await app.request('/status')).activeId, second)
  assert.equal((await app.request('/accounts/activate', { id: first })).activeId, first)
  assert.deepEqual(await app.discover(), [])
  assert.deepEqual((await app.request('/refresh', { id: first })).models[0].overrides, override)
  assert.equal((await app.request('/models/select', { id: first, enabledIds: [model] })).models[0].context, 131072)
  assert.equal((await app.llm.resolveModelInfo(route, model)).context.contextWindow, 131072)
  assert.deepEqual((await app.discover())[0].inputModalities, ['text'])
  assert.deepEqual((await app.request('/status')).accounts.map(a => a.id), [first, second])
  const other = (text: string) => JSON.parse(text).accounts.find(a => a.id === second)
  assert.deepEqual(other(readFileSync(file, 'utf8')), other(before))
})

test('missing permission and untrusted model destinations fail before registration or persistence', async () => {
  const cloud = nativeCloud()
  const app = mount()
  for (const base of ['', officeOrigin + '.example.test', 'http://localhost:8000', officeOrigin + '/v2?key=private-fixture-secret']) {
    cloud.subscribed = !!base
    cloud.base = base
    const result = await app.request('/auth/poll', await cloud.start(app))
    assert.equal(result.ok, false)
    if (!base) assert.match(result.error, /开通/)
    const [event] = (await app.request('/activities')).records
    assert.equal(event.action, 'credentials.save')
    assert.equal(event.status, 'error')
    assert.equal(event.details.reason, base ? 'gateway' : 'credentials')
    assert.equal(cloud.urls.at(-1), claw + '/client-permission-validate')
    assert.equal(existsSync(file), false)
    assert.deepEqual([...app.adapters.keys()], ['codearts-dock'])
  }
})

test('cancelling or unloading a pending login prevents late authorization and token exchange', async () => {
  const cloud = nativeCloud()
  for (const unload of [false, true]) {
    const app = mount()
    const entered = deferred<void>()
    const code = deferred<Response>()
    cloud.code = () => { entered.resolve(); return code.promise }
    const session = await cloud.start(app)
    const poll = app.request('/auth/poll', session)
    await entered.promise
    if (unload) await app.dispose()
    else assert.equal((await app.request('/auth/cancel', session)).ok, true)
    const cancel = vi.fn()
    code.resolve(new Response(new ReadableStream({ cancel })))
    assert.equal((await poll).ok, false)
    await vi.waitFor(() => assert.equal(cancel.mock.calls.length, 1))
    if (!unload) {
      assert.equal((await app.request('/auth/poll', session)).ok, false)
      assert.deepEqual((await app.request('/activities')).records, [])
      await app.dispose()
    }
    assert.equal(existsSync(file), false)
    assert.equal(cloud.urls.includes(exchange), false)
  }
})

test.each([false, true])('an unmatched authorization state cannot create a native account (nested %s)', async nested => {
  const cloud = nativeCloud()
  const app = mount()
  const session = await cloud.start(app)
  const response = { state: 'different-browser-flow', code: 'private-fixture-code' }
  cloud.code = () => Response.json(nested ? { data: response } : response)
  assert.equal((await app.request('/auth/poll', session)).ok, false)
  assert.ok(!cloud.urls.includes(exchange))
  assert.equal(existsSync(file), false)
  assert.deepEqual((await app.request('/status')).accounts, [])
})

test('native refresh is shared by concurrent requests and survives restarts without persisting the model key', async () => {
  const cloud = nativeCloud()
  const app = mount()
  assert.equal((await app.request('/auth/poll', await cloud.start(app))).stage, 'complete')
  const { activeId: id } = await app.request('/status')
  await app.dispose()
  const original = JSON.parse(readFileSync(file, 'utf8'))
  original.accounts[0].grant.token.expiration = new Date(Date.now() - 1000).toISOString()
  writeFileSync(file, JSON.stringify(original))
  const restarted = mount()
  const mock = globalThis.fetch
  const entered = deferred<void>()
  const tokenReply = deferred<Response>()
  let exchanges = 0
  vi.stubGlobal('fetch', async (url, options) => {
    if (url !== exchange) return mock(url, options)
    exchanges++
    const form = new URLSearchParams(options.body)
    assert.equal(form.get('grant_type'), 'refresh_token')
    assert.equal(form.get('refresh_token'), 'private-fixture-refresh')
    assert.equal(form.has('code'), false)
    const dpop = new Headers(options.headers).get('DPoP')!
    const jwk = JSON.parse(Buffer.from(dpop.split('.')[0], 'base64url').toString()).jwk
    assert.equal(jwk.d, undefined)
    const { createPrivateKey, createPublicKey } = await import('node:crypto')
    const proof = createPrivateKey({ key: Buffer.from(original.accounts[0].grant.proof, 'base64'), type: 'pkcs8', format: 'der' })
    assert.deepEqual(jwk, createPublicKey(proof).export({ format: 'jwk' }))
    entered.resolve()
    return tokenReply.promise
  })
  const balance = restarted.request('/credits', { id })
  await entered.promise
  const stream = restarted.stream()
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(exchanges, 1)
  tokenReply.resolve(Response.json({ credentials: {
    access_key_id: 'private-fixture-ak2', secret_access_key: 'private-fixture-sk2',
    security_token: 'private-fixture-security', expiration: new Date(Date.now() + 3600_000).toISOString(),
  }, refresh_token: 'private-fixture-next' }))
  assert.equal((await balance).credits, 85)
  assert.equal((await stream).at(-1).reason.kind, 'stop')
  const saved = readFileSync(file, 'utf8')
  assert.match(saved, /private-fixture-next/)
  assert.doesNotMatch(saved, /private-fixture-(refresh|app|secret)/)
  await restarted.dispose()
  assert.equal((await mount().request('/credits', { id })).credits, 85)
  assert.equal(exchanges, 1)
})

test('late renewal cannot bring back an account removed during the exchange', async () => {
  const cloud = nativeCloud()
  const app = mount()
  assert.equal((await app.request('/auth/poll', await cloud.start(app))).stage, 'complete')
  const { activeId: id } = await app.request('/status')
  await app.dispose()
  const original = JSON.parse(readFileSync(file, 'utf8'))
  original.accounts[0].grant.token.expiration = new Date(Date.now() - 1000).toISOString()
  writeFileSync(file, JSON.stringify(original))
  const restarted = mount()
  const tokenReply = deferred<Response>()
  const entered = deferred<void>()
  vi.stubGlobal('fetch', async url => {
    assert.equal(url, exchange)
    entered.resolve()
    return tokenReply.promise
  })
  const inflight = restarted.request('/credits', { id })
  await entered.promise
  assert.equal((await restarted.request('/accounts/remove', { id })).activeId, null)
  tokenReply.resolve(Response.json({
    credentials: { access_key_id: 'fake-ak', secret_access_key: 'fake-sk',
      security_token: 'fake-token', expiration: new Date(Date.now() + 3600_000).toISOString() },
    refresh_token: 'fake-replacement',
  }))
  assert.equal((await inflight).status, 409)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).accounts, [])
  assert.equal(restarted.adapters.has(route), false)
})

test('the current OfficeAce user can only submit one check-in at a time', async () => {
  const cloud = nativeCloud()
  const app = mount()
  assert.equal((await app.request('/auth/poll', await cloud.start(app))).stage, 'complete')
  const { activeId: id } = await app.request('/status')
  const other = mount()
  const entered = deferred<void>()
  const result = deferred<Response>()
  let claims = 0
  vi.stubGlobal('fetch', async url => {
    assert.equal(url, officeOrigin + '/v1/subscription/bonus/claim')
    claims++
    entered.resolve()
    return result.promise
  })
  const first = app.request('/claim', { id })
  await entered.promise
  assert.equal((await app.request('/claim', { id })).status, 409)
  assert.equal((await other.request('/claim', { id })).status, 409)
  result.resolve(Response.json({ bonus_skus: [] }))
  assert.equal((await first).already, true)
  assert.equal((await app.request('/status')).accounts[0].claimedAt, undefined)
  assert.equal(claims, 1)
  const claimsHistory = (await app.request('/activities')).records.filter(row => row.action === 'checkin.manual')
  assert.deepEqual(claimsHistory.map(row => row.status), ['success', 'error'])
  assert.deepEqual(claimsHistory[0].details, { skipped: 1 })
})

test('a second OfficeAce instance sees a confirmed reward before posting and keeps the configuration revision', async () => {
  const cloud = nativeCloud()
  const app = mount()
  assert.equal((await app.request('/auth/poll', await cloud.start(app))).stage, 'complete')
  const { activeId: id } = await app.request('/status')
  const other = mount()
  const before = JSON.parse(readFileSync(file, 'utf8')).revision
  const first = await app.request('/claim', { id })
  assert.equal(first.claimed, 50)
  const repeat = await other.request('/claim', { id })
  assert.equal(repeat.already, true)
  assert.equal(repeat.claimedAt, first.claimedAt)
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).revision, before)
  assert.equal(cloud.urls.filter(url => url.endsWith('/claim')).length, 1)
})

async function startSecondAccountClaim() {
  const cloud = nativeCloud()
  const app = mount()
  const signIn = async () => {
    assert.equal((await app.request('/auth/poll', await cloud.start(app))).stage, 'complete')
    return (await app.request('/status')).activeId
  }
  const first = await signIn()
  cloud.account = 'private-fixture-account-000002'
  const second = await signIn()
  const entered = deferred<void>()
  const result = deferred<Response>()
  const upstream = globalThis.fetch
  vi.stubGlobal('fetch', async (url, init) => {
    if (url !== officeOrigin + '/v1/subscription/bonus/claim') return upstream(url, init)
    entered.resolve()
    return result.promise
  })
  const claim = app.request('/claim', { id: second })
  await entered.promise
  return { app, signIn, first, second, claim, result }
}

test('a check-in belongs to its original account after a switch and a new login', async () => {
  const { app, signIn, first, second, claim, result } = await startSecondAccountClaim()
  assert.equal((await app.request('/accounts/activate', { id: first })).activeId, first)
  result.resolve(Response.json({ bonus_skus: [{ points: 50 }] }))
  assert.equal((await claim).status, 409)
  const { accounts, activeId } = await app.request('/status')
  assert.equal(activeId, first)
  assert.equal(accounts[0].claimedAt, undefined)
  assert.ok(accounts[1].claimedAt > 0)
  const claimRecord = (await app.request('/activities')).records.find(row => row.action === 'checkin.manual')
  assert.equal(claimRecord?.status, 'success')
  assert.deepEqual(claimRecord?.details, { claimed: 1 })
  assert.equal(await signIn(), second)
  assert.equal((await app.request('/status')).accounts[1].claimedAt, accounts[1].claimedAt)
})

test.each(['activate', 'remove'])('a late OfficeAce reward respects another instance’s %s commit', async action => {
  const { first, second, claim, result } = await startSecondAccountClaim()
  const peer = mount(false)
  assert.equal((await peer.request('/accounts/' + action, { id: action === 'remove' ? second : first })).activeId, first)
  const revision = JSON.parse(readFileSync(file, 'utf8')).revision
  result.resolve(Response.json({ bonus_skus: [{ points: 50 }] }))
  assert.equal((await claim).status, 409)
  const saved = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(saved.activeId, first)
  assert.equal(saved.accounts[0].claimedAt, undefined)
  assert.equal(saved.revision, revision)
  if (action === 'remove') assert.equal(saved.accounts.length, 1)
  else assert.ok(saved.accounts[1].claimedAt > 0)
})

test('a late reward for a removed account cannot mark the remaining account as checked in on restart', async () => {
  const { app, first, second, claim, result } = await startSecondAccountClaim()
  assert.equal((await app.request('/accounts/remove', { id: second })).activeId, first)
  result.resolve(Response.json({ bonus_skus: [{ points: 50 }] }))
  assert.equal((await claim).status, 409)
  const { records } = await app.request('/activities')
  assert.equal(records[0].action, 'checkin.manual')
  assert.equal(records[0].status, 'success')
  assert.deepEqual(records[0].details, { claimed: 1 })
  const { accounts } = await app.request('/status')
  assert.equal(accounts.length, 1)
  assert.equal(accounts[0].id, first)
  assert.equal(accounts[0].claimedAt, undefined)
  await app.dispose()
  assert.deepEqual((await mount(false).request('/status')).accounts, accounts)
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).accounts[0].claimedAt, undefined)
})

test('OfficeAce rejects a stale login code in a failed outer or nested reply before exchange', async () => {
  const cloud = nativeCloud()
  const app = mount(false)
  const code = 'private-fixture-code'
  for (const failed of [
    { status: 'FAILED', code }, { code: 403, data: { code } },
    { data: { success: false, code } }, { data: { error_code: 'failed', code } },
  ]) {
    cloud.code = () => Response.json(failed)
    assert.equal((await app.request('/auth/poll', await cloud.start(app))).ok, false)
    assert.ok(!cloud.urls.includes(exchange))
    assert.equal(existsSync(file), false)
  }
  const session = await cloud.start(app)
  cloud.code = () => Response.json({ code: '200', data: null })
  assert.equal((await app.request('/auth/poll', session)).stage, 'pending')
  assert.ok(!cloud.urls.includes(exchange))
  cloud.code = () => Response.json({ error_code: '0', data: { code } })
  assert.equal((await app.request('/auth/poll', session)).stage, 'complete')
})

test('one login can be polled concurrently but consumes a code only once and accepts its assigned gateway', async () => {
  const cloud = nativeCloud()
  const app = mount()
  const session = await cloud.start(app)
  const entered = deferred<void>()
  const result = deferred<Response>()
  cloud.code = () => { entered.resolve(); return result.promise }
  cloud.base = 'modelgw-0004.officeace.cn-southwest-2.huaweicloud-agentarts.com/v2/'
  const mock = globalThis.fetch
  const requests: string[] = []
  vi.stubGlobal('fetch', async (url: string, init) => {
    requests.push(url)
    return mock(url.replace('https://modelgw-0004.', 'https://'), init)
  })
  const first = app.request('/auth/poll', session)
  await entered.promise
  assert.equal((await app.request('/auth/poll', session)).stage, 'pending')
  result.resolve(Response.json({ data: { code: 'private-fixture-code' } }))
  assert.equal((await first).stage, 'complete')
  assert.equal((await app.stream()).at(-1).reason.kind, 'stop')
  assert.equal(requests.filter(url => url === exchange).length, 1)
  assert.deepEqual(requests.slice(-2), ['models', 'chat/completions'].map(path => 'https://' + cloud.base + path))
})

test('renaming an OfficeAce account keeps the active account, catalog and credentials unchanged', async () => {
  const app = mount()
  const { activeId: id } = await app.add()
  const other = await app.add('B', 'fake-office-key-b')
  const requests = calls.length
  const rename = label => app.request('/accounts/rename', { id, label })
  for (const label of ['  ', 'A'.repeat(65), 'test\nlabel', fakeKey]) assert.equal((await rename(label)).status, 400)
  assert.equal((await app.request('/accounts/rename', { id: 'unknown', label: 'A' })).status, 400)
  const renamed = await rename('  个人备用  ')
  assert.equal(renamed.activeId, other.activeId)
  assert.deepEqual(renamed.accounts[0], { ...other.accounts[0], label: '个人备用' })
  assert.equal(calls.length, requests)
  const history = await app.request('/activities')
  assert.equal(history.records[0].action, 'account.rename')
  assert.ok(!JSON.stringify(history).includes('个人备用'))
  await app.dispose()
  const restarted = mount()
  const status = await restarted.request('/status')
  assert.deepEqual(status.accounts, renamed.accounts)
  const result = await restarted.request('/accounts/activate', { id })
  assert.equal(result.models[0].id, model)
  await restarted.stream()
  assert.equal(calls.at(-1)?.key, 'Bearer ' + fakeKey)
})

test('renewing either connection preserves the previous selection even when it was implicit', async () => {
  const app = mount()
  const { activeId: id } = await app.add()
  respond = () => Response.json({ data: [...roster, { id: 'added' }] })
  const renewed = await app.request('/accounts/save', { id, label: 'renewed', baseUrl, apiKey: 'updated-key' })
  assert.deepEqual(renewed.enabledIds, [model, 'without-context'])
  const cloud = nativeCloud()
  assert.equal((await app.request('/auth/poll', await cloud.start(app))).stage, 'complete')
  const native = (await app.request('/status')).activeId
  cloud.models.push({ id: 'new-native' })
  assert.equal((await app.request('/auth/poll', await cloud.start(app, native))).stage, 'complete')
  assert.deepEqual((await app.request('/status')).enabledIds, [model])
})

test('OfficeAce handles decimal token strings and accepts the same model IDs for discovery and overrides', async () => {
  const app = mount()
  const longId = 'm'.repeat(256)
  respond = () => Response.json({ data: [
    { id: 'small', context_window: '131071' },
    { id: longId, context_length: ' 131072 ', max_output_tokens: '64' },
    { id: longId + 'x' },
  ] })
  const initial = await app.add()
  assert.deepEqual(initial.enabledIds, [longId])
  assert.equal(initial.models[1].maxOutput, 64)
  const saved = await app.request('/models/select', {
    id: initial.activeId, enabledIds: [longId], overrides: { [longId]: { context: 131072 } },
  })
  assert.equal(saved.ok, true, saved.error)
  await app.dispose()
  assert.deepEqual((await mount().request('/status')).models, saved.models)
})

test('stale OfficeAce account forms cannot overwrite new credentials, labels or selection', async () => {
  const app = mount()
  const first = await app.add()
  const { id, updatedAt, label } = first.accounts[0]
  await app.request('/accounts/rename', { id, label: 'new label' })
  const edit = { id, baseUrl, label: 'stale', apiKey: 'stale-key', updatedAt }
  for (const path of ['/accounts/save', '/accounts/rename']) {
    assert.equal((await app.request(path, { ...edit, previousLabel: label })).status, 409)
  }
  const saved = await app.request('/models/select', { id, enabledIds: [], updatedAt })
  for (const path of ['/accounts/save', '/accounts/rename', '/accounts/activate', '/accounts/remove']) {
    assert.equal((await app.request(path, edit)).status, 409)
  }
  assert.equal(calls.length, 1)
  assert.deepEqual((await app.request('/status')).accounts, saved.accounts)
})

test('a late refresh failure cannot become the diagnostic of a replacement gateway', async () => {
  const app = mount()
  const { activeId: id } = await app.add()
  const gate = deferred<Response>()
  const entered = deferred<void>()
  respond = () => { entered.resolve(); return gate.promise }
  const refresh = app.request('/refresh', { id })
  await entered.promise
  respond = () => Response.json({ data: roster })
  assert.ok((await app.request('/accounts/save', { id, baseUrl, label: 'updated', apiKey: 'new-key' })).ok)
  gate.resolve(Response.json({ error: { code: 'unauthorized' } }, { status: 401 }))
  assert.equal((await refresh).ok, false)
  assert.equal((await app.request('/status')).lastError, undefined)
})

test('OfficeAce does not overwrite a configuration replaced since this instance loaded', async () => {
  const app = mount()
  const { activeId: id } = await app.add()
  const other = mount()
  await other.request('/accounts/remove', { id })
  const latest = readFileSync(file, 'utf8')
  assert.equal((await app.request('/models/select', { id, enabledIds: [] })).ok, false)
  assert.equal(readFileSync(file, 'utf8'), latest)
})

test('starting a new browser flow immediately retires the previous attempt while still waiting for state', async () => {
  const app = mount()
  const cloud = nativeCloud()
  const session = await cloud.start(app)
  const gate = deferred<Response>()
  const entered = deferred<void>()
  const original = globalThis.fetch
  vi.stubGlobal('fetch', async (url, init) => {
    if (url !== claw + '/auth/state') return original(url, init)
    entered.resolve()
    return gate.promise
  })
  const next = app.request('/auth/start', {})
  await entered.promise
  const stale = await app.request('/auth/poll', session)
  gate.resolve(Response.json({ state: 'next-state' }))
  assert.equal((await next).ok, true)
  assert.equal(stale.ok, false)
  assert.ok(!cloud.urls.includes(exchange))
  assert.equal(existsSync(file), false)
})

test('a refresh response omitting unchanged token fields keeps the previous refresh token and project id', async () => {
  const cloud = nativeCloud()
  const app = mount()
  assert.equal((await app.request('/auth/poll', await cloud.start(app))).stage, 'complete')
  const { activeId: id } = await app.request('/status')
  await app.dispose()
  const saved = JSON.parse(readFileSync(file, 'utf8'))
  const token = saved.accounts[0].grant.token
  token.expiration = new Date(Date.now() - 1000).toISOString()
  token.projectId = 'fixture-project-id'
  writeFileSync(file, JSON.stringify(saved))
  const restarted = mount()
  const original = globalThis.fetch
  vi.stubGlobal('fetch', async (url, init) => {
    if (url !== exchange) return original(url, init)
    return Response.json({ credentials: {
      access_key_id: 'renewed-ak', secret_access_key: 'renewed-sk',
      security_token: 'renewed-token', expiration: new Date(Date.now() + 3600_000).toISOString(),
    } })
  })
  assert.equal((await restarted.request('/credits', { id })).credits, 85)
  const next = JSON.parse(readFileSync(file, 'utf8')).accounts[0].grant.token
  assert.equal(next.refreshToken, 'private-fixture-refresh')
  assert.equal(next.projectId, 'fixture-project-id')
  await restarted.dispose()
})

test('a near-expiry token rotation does not invalidate the refresh or test that triggered it', async () => {
  const cloud = nativeCloud()
  const app = mount()
  assert.equal((await app.request('/auth/poll', await cloud.start(app))).stage, 'complete')
  const { activeId: id } = await app.request('/status')
  await app.dispose()
  const restartNearExpiry = async () => {
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    const old = saved.accounts[0].grant.token
    saved.accounts[0].grant.token.expiration = new Date(Date.now() + 60_000).toISOString()
    writeFileSync(file, JSON.stringify(saved))
    const restarted = mount()
    const original = globalThis.fetch
    let exchanges = 0
    vi.stubGlobal('fetch', async (url, init) => {
      if (url !== exchange) return original(url, init)
      exchanges++
      return Response.json({ credentials: {
        access_key_id: 'renewed-ak', secret_access_key: 'renewed-sk',
        security_token: old.securityToken, expiration: new Date(Date.now() + 3600_000).toISOString(),
      }, refresh_token: 'renewed-refresh' })
    })
    return { restarted, exchanges: () => exchanges }
  }

  const refreshRun = await restartNearExpiry()
  const refreshed = await refreshRun.restarted.request('/refresh', { id })
  assert.equal(refreshed.ok, true, refreshed.error)
  assert.equal(refreshRun.exchanges(), 1)
  await refreshRun.restarted.dispose()

  const testRun = await restartNearExpiry()
  const { accounts } = await testRun.restarted.request('/status')
  const tested = await testRun.restarted.request('/test', { id, updatedAt: accounts[0].updatedAt })
  assert.equal(tested.ok, true, tested.error)
  assert.equal(testRun.exchanges(), 1)
  await testRun.restarted.dispose()
})

test.each([null, -1, 1.5, '1', Number.MAX_SAFE_INTEGER + 1])('an explicit invalid OfficeAce revision %j cannot be reset by a save', async revision => {
  const app = mount()
  await app.add()
  await app.dispose()
  const contents = JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), revision })
  writeFileSync(file, contents)
  const restarted = mount()
  assert.equal(restarted.adapters.has(route), false)
  assert.match((await restarted.request('/status')).error, /officeace.json/)
  assert.equal((await restarted.request('/preferences', { autoSwitch: true })).ok, false)
  assert.equal(readFileSync(file, 'utf8'), contents)
})

test('an overflowing model edit timestamp cannot make the OfficeAce store unreadable', async () => {
  const app = mount()
  const { activeId: id } = await app.add()
  await app.dispose()
  const saved = JSON.parse(readFileSync(file, 'utf8'))
  saved.accounts[0].updatedAt = Number.MAX_SAFE_INTEGER
  writeFileSync(file, JSON.stringify(saved))
  const restarted = mount()
  assert.equal((await restarted.request('/models/select', { id, enabledIds: [] })).ok, false)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), saved)
  await restarted.dispose()
  assert.equal((await mount().request('/status')).activeId, id)
})

test('OfficeAce state carries a monotonic revision that survives restart', async () => {
  const app = mount()
  const first = await app.add()
  const before = JSON.parse(readFileSync(file, 'utf8')).revision
  assert.ok(Number.isSafeInteger(before) && before > 0)
  await app.request('/models/select', { id: first.activeId, enabledIds: [] })
  const after = JSON.parse(readFileSync(file, 'utf8')).revision
  assert.equal(after, before + 1)
  await app.dispose()
  const restarted = mount()
  assert.equal((await restarted.request('/status')).activeId, first.activeId)
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).revision, after)
  await restarted.dispose()
})

test('an external removal blocks an already prepared gateway call and a model probe before any POST', async () => {
  const app = mount()
  const { activeId: id } = await app.add()
  const prepared = await app.adapters.get(route).prepareCall(route, model)
  const stream = prepared.stream(app.options)
  const peer = mount()
  assert.equal((await peer.request('/accounts/remove', { id })).ok, true)
  const sent = calls.length
  const result = await stream.next().catch(error => ({ error }))
  assert.equal(calls.length, sent, 'a stale instance must not dispatch the conversation')
  assert.ok(result.error || result.value?.reason?.kind === 'error')
  assert.equal((await app.request('/models/test', { id, modelId: model })).status, 409)
  assert.equal(calls.length, sent, 'a stale model probe must not be sent')
  assert.deepEqual((await app.request('/status')).accounts, [])
  assert.equal(app.adapters.has(route), false)
  assert.ok(app.adapters.has('codearts-dock'))
})

test('a conflicting file commit is recoverable through status without replaying the stale change', async () => {
  const first = mount()
  const second = mount()
  const { activeId: id } = await first.add()
  const status = await second.request('/status')
  assert.equal(status.activeId, id)
  assert.ok(second.adapters.has(route))
  const renamed = await first.request('/accounts/rename', { id, label: 'Updated' })
  const stale = await second.request('/models/select', { id, enabledIds: [] })
  assert.equal(stale.status, 409)
  const current = await second.request('/status')
  assert.equal(current.accounts[0].label, 'Updated')
  assert.deepEqual(current.enabledIds, renamed.enabledIds)
  assert.equal((await second.request('/models/select', { id, updatedAt: current.accounts[0].updatedAt, enabledIds: [] })).ok, true)
  assert.deepEqual((await first.request('/status')).enabledIds, [])
})

test('a replaced malformed document cannot authorize traffic from stale in-memory accounts', async () => {
  const app = mount()
  const { activeId: id } = await app.add()
  const original = readFileSync(file, 'utf8')
  writeFileSync(file, '{malformed')
  const sent = calls.length
  assert.match((await app.request('/status')).error, /officeace.json/)
  assert.equal((await app.request('/models/test', { id, modelId: model })).ok, false)
  assert.equal(calls.length, sent)
  assert.equal(readFileSync(file, 'utf8'), '{malformed')
  writeFileSync(file, original)
  assert.equal((await app.request('/status')).activeId, id)
  assert.ok(app.adapters.has(route))
})

test.each(['rename', 'remove'])('a renewal finishing after an external %s respects the latest account and revision', async action => {
  const cloud = nativeCloud()
  const app = mount()
  assert.equal((await app.request('/auth/poll', await cloud.start(app))).stage, 'complete')
  await app.dispose()
  const saved = JSON.parse(readFileSync(file, 'utf8'))
  const id = saved.activeId
  saved.accounts[0].grant.token.expiration = new Date(Date.now() - 1000).toISOString()
  writeFileSync(file, JSON.stringify(saved))
  const reader = mount()
  const peer = mount()
  const entered = deferred<void>()
  const reply = deferred<Response>()
  const upstream = globalThis.fetch
  let exchanges = 0
  vi.stubGlobal('fetch', async (url, init) => {
    if (url !== exchange) return upstream(url, init)
    exchanges++
    entered.resolve()
    return reply.promise
  })
  const inflight = reader.request('/credits', { id })
  await entered.promise
  assert.equal((await peer.request('/accounts/' + action, { id, label: 'Updated' })).ok, true)
  const revision = JSON.parse(readFileSync(file, 'utf8')).revision
  reply.resolve(Response.json({ credentials: {
    access_key_id: 'fake-next-ak', secret_access_key: 'fake-next-sk',
    security_token: 'fake-next-token', expiration: new Date(Date.now() + 3600_000).toISOString(),
  }, refresh_token: 'fake-next-refresh' }))
  assert.equal((await inflight).status, 409)
  const current = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(current.revision, revision)
  const status = await reader.request('/status')
  if (action === 'remove') {
    assert.deepEqual(current.accounts, [])
    assert.equal(status.activeId, null)
  } else {
    assert.equal(current.accounts[0].grant.token.refreshToken, 'fake-next-refresh')
    assert.equal(status.accounts[0].label, 'Updated')
    assert.equal((await reader.request('/credits', { id })).credits, 85)
    assert.equal(exchanges, 1)
  }
})
