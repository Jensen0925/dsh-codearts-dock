/** Exercise the shipped model routes with isolated storage and a fake gateway. */
import assert from 'node:assert/strict'
import { afterAll, test, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'

const scratch = mkdtempSync(join(tmpdir(), 'dca-model-routes-'))
process.env.APPDATA = scratch
process.env.XDG_CONFIG_HOME = scratch
process.env.DSH_CONNECT_CODEARTS_LEGACY_CREDENTIAL = join(scratch, 'no-legacy.json')
const { CredentialProvider } = await import('../src/credentials.ts')
const { MadaoClient, GatewayError } = await import('../src/gateway.ts')
const { TENANT_SETTINGS_PATH, THINKING_VARIANTS_PATH } = await import('../src/gateway.ts')
const { readPreferences } = await import('../src/preferences.ts')
const plugin = await import('../src/index.ts')
const upstream = { model_id: 'test-model', model_name: 'Test Model', context_window: 1048576, max_tokens: 65536, enable: true }
let mode = 'success'
let thinking: { strengths: string[]; default_strength?: string } = { strengths: ['high', 'max'] }
let catalogFailure = false
let streamUsage: { inputTokens: number; outputTokens: number; totalTokens: number } | undefined
const gatewayGetPaths: string[] = []
const catalogPostPaths: string[] = []
const sent: Array<Record<string, any>> = []
const heartbeats: string[] = []
const testSessions: string[] = []
vi.spyOn(CredentialProvider.prototype, 'resolve').mockImplementation(async () => {
  if (mode === 'credentials') throw new Error('请配置可用凭证')
  return { key: { ak: 'TEST_AK', sk: 'TEST_SK', securityToken: 'TEST_TOKEN' }, label: 'Test', source: 'env' }
})
vi.spyOn(MadaoClient.prototype, 'getJson').mockImplementation(async (path) => {
  gatewayGetPaths.push(path)
  if (path === TENANT_SETTINGS_PATH) return { third_party_model_enabled: false }
  if (catalogFailure && path.includes('/model/builtin')) throw new Error('目录暂时不可用')
  return path.includes('/model/builtin') ? { builtinModels: [upstream] } : {}
})
vi.spyOn(MadaoClient.prototype, 'postJson').mockImplementation(async (path) => {
  catalogPostPaths.push(path)
  assert.equal(path, THINKING_VARIANTS_PATH)
  return { variants: { 'test-model': thinking } }
})
vi.spyOn(MadaoClient.prototype, 'heartbeat').mockImplementation(async (status) => { heartbeats.push(status); return true })
vi.spyOn(MadaoClient.prototype, 'streamChat').mockImplementation(async function* (this: { defaultSessionId: string }, request) {
  sent.push(request)
  testSessions.push(this.defaultSessionId)
  if (mode === 'gateway') throw Object.assign(new GatewayError('测试网关限流，请稍后重试'), { status: 429 })
  if (mode === 'empty') { yield { done: true }; return }
  if (mode === 'timeout') {
    await new Promise<void>((_resolve, reject) => request.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }))
    return
  }
  yield { text: 'OK' }
  if (mode === 'error-finish') { yield { finish: 'error' }; return }
  if (streamUsage) yield { usage: streamUsage }
  yield { done: true }
})

const disposers: Array<() => unknown> = []
const modelEvents: string[] = []
const routes = new Map<string, (req: any, res: any) => void>()
const effect = (fn) => {
  const dispose = fn()
  if (typeof dispose === 'function') disposers.push(dispose)
  return typeof dispose === 'function' ? dispose : () => {}
}
plugin.apply({
  effect, get: () => undefined, emit: (event, provider) => { if (event === 'llm/models-updated') modelEvents.push(provider) },
  llm: {
    registerAdapter: () => () => {},
    registerConfigurableProviders: () => () => {},
    registerModelDiscovery: () => () => {},
  },
  inject: (_deps, callback) => callback({ effect, webServer: { register: (route) => { routes.set(route.path, route.handler); return () => {} } } }),
}, {})
const request = (path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST'): Promise<{ status: number; body: Record<string, any> }> => new Promise((resolve) => {
  const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), {
    method, url: `/plugins/dsh-codearts-dock${path}`, headers: {}, socket: { remoteAddress: '127.0.0.1' },
  })
  let status = 0
  routes.get(req.url.split('?')[0])!(req, { setHeader() {}, writeHead: (value) => { status = value }, end: (text) => resolve({ status, body: JSON.parse(text) }) })
})

test('legacy selection migration only advertises enabled Dock models and does not save on read', async () => {
  await request('/refresh')
  const before = readPreferences()
  const eventsBefore = modelEvents.length
  assert.deepEqual((await request('/models/migration?model=test-model')).body,
    { ok: true, provider: 'codearts-dock', available: true })
  assert.equal((await request('/models/migration?model=missing-model')).body.available, false)
  assert.equal((await request('/models/migration')).body.available, false)
  assert.deepEqual(readPreferences(), before)
  assert.equal(modelEvents.length, eventsBefore, 'checking a migration never changes either provider')
  await request('/models/select', { enabledIds: ['another-model'], overrides: {} })
  assert.equal((await request('/models/migration?model=test-model')).body.available, false)
  await request('/models/select', { enabledIds: null, overrides: {} })
  assert.ok(modelEvents.length > eventsBefore)
  assert.ok(modelEvents.every(provider => provider === 'codearts-dock'), 'Dock changes only invalidate Dock models')
})

test('context selection persists and the catalog preserves its upstream default', async () => {
  assert.equal((await request('/refresh')).body.ok, true)
  const overrides = { 'test-model': { context: 262144, images: true } }
  assert.equal((await request('/models/select', { enabledIds: null, overrides })).status, 200)
  assert.deepEqual(readPreferences().modelOverrides, overrides)
  const model = (await request('/models')).body.models[0]
  assert.equal(model.context, 262144)
  assert.equal(model.maxOutput, 32768)
  assert.deepEqual(model.defaults, { context: 1048576 })
})

test('catalog refresh skips model congestion probes and omits their response fields', async () => {
  assert.equal((await request('/refresh')).body.ok, true)
  const result = await request('/models')
  assert.equal(result.status, 200)
  assert.equal('busyStatus' in result.body, false)
  assert.equal('busyLevel' in result.body.models[0], false)
  assert.ok(catalogPostPaths.length > 0)
  assert.deepEqual([...new Set(catalogPostPaths)], [THINKING_VARIANTS_PATH])
})

test('a failed catalog reload reports failure while preserving the last live models', async () => {
  assert.equal((await request('/refresh')).body.ok, true)
  const before = (await request('/models')).body
  catalogFailure = true
  try {
    const result = await request('/refresh')
    assert.equal(result.body.ok, false)
    assert.equal(result.body.source, 'gateway')
    assert.match(result.body.error, /目录暂时不可用/)
    const after = (await request('/models')).body
    assert.deepEqual(after.models, before.models)
    assert.equal(after.refreshedAt, before.refreshedAt)
  } finally {
    catalogFailure = false
    await request('/refresh')
  }
})

test('draft model tests use the requested values without saving or enabling a model', async () => {
  const before = readPreferences()
  const result = await request('/models/test', { modelId: 'test-model', overrides: { context: 131072 } })
  assert.equal(result.body.ok, true)
  assert.ok(result.body.elapsedMs >= 0)
  assert.equal(result.body.credit, null)
  assert.equal(sent.at(-1)?.model, 'test-model')
  assert.equal(sent.at(-1)?.maxTokens, 32768, 'a 128K context supports the Host compaction reserve')
  assert.equal(sent.at(-1)?.reasoningEffort, 'high', 'missing upstream defaults use the first supported reasoning level')
  assert.match(testSessions.at(-1)!, /^codearts-test-/)
  assert.deepEqual(readPreferences(), before)
  assert.deepEqual(heartbeats.slice(-2), ['busy', 'idle'])
})

test('small contexts are rejected consistently before saving or making model test requests', async () => {
  const before = readPreferences()
  const requestCount = sent.length
  const scope = (await request('/models')).body.scope
  for (const context of [32768, 65536, 104025, 131071]) {
    for (const [path, body] of [
      ['/models/select', { enabledIds: null, overrides: { 'test-model': { context } } }],
      ['/preferences/save', { scope, modelOverrides: { 'test-model': { context } } }],
      ['/models/test', { modelId: 'test-model', overrides: { context } }],
    ] as const) {
      const result = await request(path, body)
      assert.equal(result.status, 400, `${path}: ${context}`)
      assert.match(result.body.error, /128K/)
    }
  }
  assert.equal(sent.length, requestCount)
  assert.deepEqual(readPreferences(), before)
})

test.each([
  { name: 'missing', usage: undefined },
  { name: 'zero', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
  { name: 'nonzero', usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 } },
])('model tests report unknown credit for $name token usage without extra requests', async ({ usage }) => {
  const before = { streams: sent.length, reads: gatewayGetPaths.length, posts: catalogPostPaths.length, heartbeats: heartbeats.length }
  streamUsage = usage
  try {
    const result = await request('/models/test', { modelId: 'test-model' })
    assert.equal(result.body.ok, true)
    assert.equal(result.body.credit, null, 'token counts are not credit charges; missing credit must not become zero')
    assert.equal(sent.length - before.streams, 1, 'only the original availability request is sent')
    assert.equal(gatewayGetPaths.length, before.reads, 'credit display does not query account balances')
    assert.equal(catalogPostPaths.length, before.posts)
    assert.deepEqual(heartbeats.slice(before.heartbeats), ['busy', 'idle'])
  } finally { streamUsage = undefined }
})

test('clearing context restores the default while retaining capability settings', async () => {
  const result = await request('/models/select', { enabledIds: null, overrides: { 'test-model': { context: null, images: true } } })
  assert.equal(result.status, 200)
  assert.deepEqual(readPreferences().modelOverrides, { 'test-model': { images: true } })
  const model = (await request('/models')).body.models[0]
  assert.equal(model.context, 1048576)
  assert.equal(model.maxOutput, 32768)
})

test('invalid model requests reject before calling the gateway or modifying preferences', async () => {
  const before = readPreferences()
  const requestsBefore = sent.length
  assert.equal((await request('/models/test')).status, 405)
  for (const body of [null, [], {}, { modelId: 'missing' }, { modelId: 'test-model', overrides: [] }, { modelId: 'test-model', overrides: { context: '65536' } }, { modelId: 'test-model', overrides: { context: 2097153 } }]) {
    assert.equal((await request('/models/test', body)).status, 400, JSON.stringify(body))
  }
  assert.equal((await request('/models/select', { enabledIds: null, overrides: { 'test-model': { context: 1023 } } })).status, 400)
  assert.equal(sent.length, requestsBefore)
  assert.deepEqual(readPreferences(), before)
})

test('each model ceiling protects selection saves, preferences saves and draft tests', async () => {
  const before = readPreferences()
  const requestsBefore = sent.length
  const scope = (await request('/models')).body.scope
  const overrides = { 'test-model': { context: 2097152 } }
  for (const [path, body] of [
    ['/models/select', { enabledIds: null, overrides }],
    ['/preferences/save', { scope, modelOverrides: overrides }],
    ['/models/test', { modelId: 'test-model', overrides: overrides['test-model'] }],
  ] as const) {
    const result = await request(path, body)
    assert.equal(result.status, 400, path)
    assert.match(result.body.error, /不能超过模型上限 1048576/)
  }
  assert.equal(sent.length, requestsBefore, 'invalid drafts never reach the gateway')
  assert.deepEqual(readPreferences(), before, 'invalid saves leave persisted selections intact')

  const legal = { 'test-model': { context: 131072 } }
  assert.equal((await request('/preferences/save', { scope, modelOverrides: legal })).status, 200)
  assert.equal((await request('/models')).body.models[0].context, 131072)
  assert.deepEqual(readPreferences().modelOverrides, legal)
  assert.equal((await request('/models/select', { enabledIds: before.enabledModelIds ?? null, overrides: before.modelOverrides ?? {} })).status, 200)
})

test('model tests expose gateway, missing text and credential failures without changing settings', async () => {
  const before = readPreferences()
  try {
    for (const [failure, pattern] of [['gateway', /限流/], ['empty', /未返回正文/], ['credentials', /凭证/], ['error-finish', /上游报告对话失败/]] as const) {
      mode = failure
      const result = await request('/models/test', { modelId: 'test-model', overrides: {} })
      assert.equal(result.body.ok, false)
      assert.match(result.body.error, pattern)
      assert.ok(result.body.elapsedMs >= 0)
      assert.equal(result.body.credit, null)
    }
  } finally { mode = 'success' }
  assert.deepEqual(readPreferences(), before)
})

test('a stalled model test times out and aborts its upstream stream', async () => {
  vi.useFakeTimers()
  mode = 'timeout'
  try {
    const result = request('/models/test', { modelId: 'test-model' })
    await vi.advanceTimersByTimeAsync(30000)
    const response = await result
    assert.equal(response.body.ok, false)
    assert.match(response.body.error, /超时/)
    assert.equal(response.body.credit, null)
    assert.equal(sent.at(-1)?.signal.aborted, true)
    assert.equal(heartbeats.at(-1), 'idle')
  } finally {
    mode = 'success'
    vi.useRealTimers()
  }
})

test('settings, ordinary tests and capability probes agree on the permitted thinking default', async () => {
  const modelId = 'test-model'
  const previous = readPreferences()
  try {
    thinking = { strengths: ['high', 'none'], default_strength: 'high' }
    await request('/refresh')
    for (const allowOff of [true, false]) {
      const overrides = { [modelId]: { allowOff, defaultStrength: 'off' } }
      assert.equal((await request('/models/select', { enabledIds: null, overrides })).status, 200)
      const model = (await request('/models')).body.models[0]
      const expected = allowOff ? 'off' : 'high'
      assert.equal(model.defaultStrength, expected)
      assert.deepEqual(model.strengths, allowOff ? ['high', 'off'] : ['high'])
      assert.deepEqual(model.declaredStrengths, ['high', 'off'])
      const before = sent.length
      assert.equal((await request('/models/test', { modelId })).body.ok, true)
      assert.equal((await request('/models/test', { modelId, capabilities: true, items: ['text'] })).body.ok, true)
      assert.deepEqual(sent.slice(before).map(call => call.reasoningEffort), [expected, expected])
    }
    thinking = { strengths: ['none', 'off'], default_strength: 'none' }
    await request('/refresh')
    const unavailable = (await request('/models')).body.models[0]
    assert.equal(unavailable.defaultStrength, null)
    assert.deepEqual(unavailable.strengths, [])
    assert.deepEqual(unavailable.declaredStrengths, ['off'])
    assert.equal(unavailable.declaredDefaultStrength, 'off')
  } finally {
    thinking = { strengths: ['high', 'max'] }
    await request('/refresh')
    await request('/models/select', { enabledIds: previous.enabledModelIds ?? null, overrides: previous.modelOverrides ?? {} })
  }
})

afterAll(async () => {
  for (const dispose of disposers.reverse()) await dispose()
  vi.restoreAllMocks()
  rmSync(scratch, { recursive: true, force: true })
})
