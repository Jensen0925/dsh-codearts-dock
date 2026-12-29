/** Exercise the shipped model routes with isolated storage and a fake gateway. */
import assert from 'node:assert/strict'
import { afterAll, test, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'

const scratch = mkdtempSync(join(tmpdir(), 'dca-model-routes-'))
vi.mock('node:os', async original => ({ ...await original<typeof import('node:os')>(), homedir: () => process.env.APPDATA! }))
process.env.APPDATA = scratch
process.env.XDG_CONFIG_HOME = scratch
process.env.DSH_CONNECT_CODEARTS_LEGACY_CREDENTIAL = join(scratch, 'no-legacy.json')
vi.stubEnv('CODEARTS_DOCK_AK', '')
vi.stubEnv('CODEARTS_DOCK_SK', '')
vi.stubEnv('CODEARTS_DOCK_SECURITY_TOKEN', '')
const { CredentialProvider } = await import('../src/credentials.ts')
const { MadaoClient, GatewayError } = await import('../src/gateway.ts')
const { CHAT_PATH, TENANT_SETTINGS_PATH, THINKING_VARIANTS_PATH } = await import('../src/gateway.ts')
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
const resolveCredential = vi.spyOn(CredentialProvider.prototype, 'resolve').mockImplementation(async () => {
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
const heartbeat = vi.spyOn(MadaoClient.prototype, 'heartbeat').mockImplementation(async (status) => { heartbeats.push(status); return true })
const streamChat = MadaoClient.prototype.streamChat
const chat = vi.spyOn(MadaoClient.prototype, 'streamChat').mockImplementation(async function* (this: { defaultSessionId: string }, request) {
  sent.push(request)
  testSessions.push(this.defaultSessionId)
  if (mode === 'gateway') throw Object.assign(new GatewayError('测试网关限流，请稍后重试'), { status: 429 })
  if (mode === 'empty') { yield { done: true }; return }
  if (mode === 'timeout') {
    const { signal } = request
    assert.ok(signal)
    await new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }))
    return
  }
  yield { text: 'OK' }
  if (mode === 'error-finish') { yield { finish: 'error' }; return }
  if (mode === 'mixed-tool') yield { toolCalls: [{ type: 'function', function: { name: 'lookup', arguments: '{}' } }] }
  if (mode === 'tool-finish') yield { finish: 'tool_calls' }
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

async function save(path: string, body: object) {
  const { scope, selectionRevision, catalogRevision } = (await request('/models')).body
  return request(path, { scope, selectionRevision, catalogRevision, ...body })
}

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
  assert.equal((await save('/models/select', { enabledIds: ['unknown-model'], overrides: {} })).status, 400)
  assert.deepEqual(readPreferences(), before)
  const old = upstream.model_id
  upstream.model_id = 'another-model'
  await request('/refresh')
  assert.equal((await save('/models/select', { enabledIds: ['another-model'], overrides: {} })).status, 200)
  upstream.model_id = old
  await request('/refresh')
  assert.equal((await request('/models/migration?model=test-model')).body.available, true, 'saving another model cannot clear the temporarily hidden choice')
  await save('/models/select', { enabledIds: null, overrides: {} })
  assert.ok(modelEvents.length > eventsBefore)
  assert.ok(modelEvents.every(provider => provider === 'codearts-dock'), 'Dock changes only invalidate Dock models')
})

test('context selection persists and the catalog preserves its upstream default', async () => {
  assert.equal((await request('/refresh')).body.ok, true)
  const overrides = { 'test-model': { context: 262144, images: true } }
  assert.equal((await save('/models/select', { enabledIds: null, overrides })).status, 200)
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
  assert.equal(sent.at(-1)?.maxTokens, 1024, 'a reasoning connectivity probe uses the bounded reasoning-test budget')
  assert.equal(sent.at(-1)?.reasoningEffort, 'high', 'missing upstream defaults use the first supported reasoning level')
  assert.match(testSessions.at(-1)!, /^codearts-test-/)
  assert.deepEqual(readPreferences(), before)
  assert.deepEqual(heartbeats.slice(-2), ['busy', 'idle'])
})

test('confirmed test rosters reject a renamed or repriced model before sending a request', async () => {
  await request('/refresh')
  const model = (await request('/models')).body.models[0]
  const reviewedModel = { name: model.name, ratio: model.ratio }
  assert.equal((await request('/models/test', { modelId: model.id, reviewedModel })).body.ok, true)

  const sentBeforeChange = sent.length
  const originalName = upstream.model_name
  try {
    upstream.model_name = 'Renamed model'
    await request('/refresh')
    const renamed = await request('/models/test', { modelId: model.id, reviewedModel })
    assert.equal(renamed.status, 409)
    assert.match(renamed.body.error, /名称或积分倍率已变化/)
    assert.equal(sent.length, sentBeforeChange, 'a stale name never reaches the model gateway')

    upstream.model_name = originalName
    Object.assign(upstream, { credit: [{ ratio_display: '2x' }] })
    await request('/refresh')
    const repriced = await request('/models/test', { modelId: model.id, reviewedModel })
    assert.equal(repriced.status, 409)
    assert.match(repriced.body.error, /名称或积分倍率已变化/)
    assert.equal(sent.length, sentBeforeChange, 'a stale multiplier never reaches the model gateway')
  } finally {
    upstream.model_name = originalName
    delete (upstream as any).credit
    await request('/refresh')
  }
})

test('model tests use the confirmed source and account and require the resolved principal to own the catalog', async () => {
  await request('/refresh')
  const { scope } = (await request('/models')).body
  const body = { modelId: upstream.model_id, scope }
  const reviewedAccount = { source: 'env', accountId: null }
  const fallback = { source: 'file' as const, accountId: 'fallback', label: 'Test', key: { ak: 'FAKE_OTHER', sk: 'FAKE_SK', securityToken: 'FAKE_TOKEN' } }
  assert.equal((await request('/models/test', { ...body, reviewedAccount })).body.ok, true)
  const before = { streams: sent.length, heartbeats: heartbeats.length }
  for (const invalid of [null, [], {}, { source: 'env' }, { source: 'bad', accountId: null }, { source: 'file', accountId: 2 }]) {
    assert.equal((await request('/models/test', { ...body, reviewedAccount: invalid })).status, 400)
  }
  const fallbackAccount = { source: fallback.source, accountId: fallback.accountId }
  for (const reviewed of [reviewedAccount, fallbackAccount, undefined]) {
    resolveCredential.mockResolvedValueOnce(fallback)
    const result = await request('/models/test', { ...body, reviewedAccount: reviewed })
    assert.equal(result.status, 409, 'fallback credentials cannot test a different principal’s catalog')
  }
  assert.equal(sent.length, before.streams)
  assert.equal(heartbeats.length, before.heartbeats)

  // Keep the scope stable to check the explicit account ID independently.
  try {
    resolveCredential.mockResolvedValueOnce(fallback)
    await request('/refresh')
    const fileScope = (await request('/models')).body.scope
    resolveCredential.mockResolvedValueOnce(fallback)
    const changed = await request('/models/test', { ...body, scope: fileScope, reviewedAccount: { ...fallbackAccount, accountId: 'another' } })
    assert.equal(changed.status, 409)
    assert.equal(sent.length, before.streams)
    resolveCredential.mockResolvedValueOnce(fallback)
    assert.equal((await request('/models/test', { ...body, scope: fileScope, reviewedAccount: fallbackAccount })).body.ok, true)
  } finally {
    await request('/refresh')
  }
})

test('a reviewed test cannot start after a change to its model limits', async () => {
  await request('/refresh')
  const { scope, models: [model] } = (await request('/models')).body
  const reviewedModel = { name: model.name, ratio: model.ratio, revision: model.testRevision }
  assert.ok(reviewedModel.revision)
  const body = { modelId: model.id, scope, reviewedModel }
  const previous = upstream.max_tokens
  try {
    await request('/refresh')
    assert.equal((await request('/models/test', body)).body.ok, true, 'a matching refresh preserves review')
    const before = sent.length
    upstream.max_tokens = 128
    await request('/refresh')
    assert.equal((await request('/models/test', body)).status, 409)
    assert.equal(sent.length, before)
  } finally {
    upstream.max_tokens = previous
    await request('/refresh')
  }
})

test.each(['rename', 'reprice', 'remove', 'context', 'output', 'reasoning'])('model tests reject a same-scope %s during the busy heartbeat', async change => {
  await request('/refresh')
  const { scope, models: [model] } = (await request('/models')).body
  const body = { modelId: model.id, scope, reviewedModel: { name: model.name, ratio: model.ratio } }
  const before = sent.length
  const original = { ...upstream }
  const priorThinking = thinking
  heartbeat.mockImplementationOnce(async () => {
    if (change === 'rename') upstream.model_name = 'Renamed'
    if (change === 'reprice') Object.assign(upstream, { credit: [{ ratio_display: '3x' }] })
    if (change === 'remove') upstream.model_id = 'replacement'
    if (change === 'context') upstream.context_window = 65536
    if (change === 'output') upstream.max_tokens = 128
    if (change === 'reasoning') thinking = { strengths: ['low'] }
    await request('/refresh')
    return true
  })
  try {
    const result = await request('/models/test', body)
    assert.equal(result.status, 409)
    if (['rename', 'reprice', 'remove'].includes(change)) assert.equal((await request('/models/test', body)).status, 409)
    assert.equal(sent.length, before)
    assert.equal(heartbeats.at(-1), 'idle')
  } finally {
    Object.assign(upstream, original)
    thinking = priorThinking
    delete (upstream as any).credit
    await request('/refresh')
  }
})

test.each([false, true])('an account change during the busy heartbeat cancels the test (capabilities=%s)', async capabilities => {
  await request('/refresh')
  const source = vi.spyOn(CredentialProvider.prototype, 'source', 'get').mockReturnValue('env')
  const before = sent.length
  heartbeat.mockImplementationOnce(async () => {
    source.mockReturnValue('codearts')
    return true
  })
  try {
    const result = await request('/models/test', {
      modelId: upstream.model_id, reviewedAccount: { source: 'env', accountId: null }, capabilities, items: ['text'],
    })
    assert.equal(result.status, 409)
    assert.equal(sent.length, before)
    assert.equal(heartbeats.at(-1), 'idle')
  } finally {
    source.mockRestore()
  }
})

test.each([
  { capabilities: false, change: 'account' },
  { capabilities: true, change: 'account' },
  { capabilities: false, change: 'price' },
  { capabilities: true, change: 'price' },
  { capabilities: false, change: 'output' },
  { capabilities: true, change: 'context' },
  { capabilities: false, change: 'none' },
  { capabilities: true, change: 'none' },
])('the last check after session negotiation handles $change (capabilities=$capabilities)', async ({ capabilities, change }) => {
  await request('/refresh')
  const { scope, models: [model] } = (await request('/models')).body
  const source = vi.spyOn(CredentialProvider.prototype, 'source', 'get').mockReturnValue('env')
  const original = { ...upstream }
  const negotiation = vi.spyOn(MadaoClient.prototype, 'ensureSessionKey').mockImplementation(async () => {
    if (change === 'account') source.mockReturnValue('codearts')
    if (change === 'output' || change === 'context') {
      if (change === 'output') upstream.max_tokens = 128
      else upstream.context_window = 65536
      await request('/refresh')
    }
    if (change === 'price') {
      Object.assign(upstream, { credit: [{ ratio_display: '3x' }] })
      await request('/refresh')
    }
    return { keyId: 'test-key', key: Buffer.alloc(16), expiresAt: Date.now() + 3_600_000 }
  })
  // Exercise the actual stream implementation and its error wrapping, with
  // all network I/O replaced by an in-memory response.
  chat.mockImplementationOnce(streamChat)
  const paths: string[] = []
  const transport = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    paths.push(new URL(String(input)).pathname)
    return new Response('data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
  })
  try {
    const result = await request('/models/test', {
      modelId: model.id, scope, reviewedModel: { name: model.name, ratio: model.ratio },
      reviewedAccount: { source: 'env', accountId: null }, capabilities, items: ['text'],
    })
    assert.equal(negotiation.mock.calls.length, 1)
    assert.deepEqual(paths, change === 'none' ? [CHAT_PATH] : [])
    assert.equal(result.status, change === 'none' ? 200 : 409)
    assert.equal(result.body.ok, change === 'none')
    assert.equal(heartbeats.at(-1), 'idle')
  } finally {
    transport.mockRestore()
    negotiation.mockRestore()
    source.mockRestore()
    Object.assign(upstream, original)
    delete (upstream as any).credit
    await request('/refresh')
  }
})

test('a repriced model stops the remaining capability probes and returns a conflict', async () => {
  await request('/refresh')
  const { scope, models: [model] } = (await request('/models')).body
  const before = sent.length
  chat.mockImplementationOnce(async function* (requestBody) {
    sent.push(requestBody)
    Object.assign(upstream, { credit: [{ ratio_display: '2x' }] })
    await request('/refresh')
    yield { text: 'OK' }
  })
  try {
    const result = await request('/models/test', {
      modelId: model.id, scope, reviewedModel: { name: model.name, ratio: model.ratio },
      capabilities: true, items: ['text', 'thinking:high'],
    })
    assert.equal(result.status, 409)
    assert.equal(sent.length, before + 1)
  } finally {
    delete (upstream as any).credit
    await request('/refresh')
  }
})

test('the advertised model output limit also caps ordinary connectivity probes', async () => {
  const previous = upstream.max_tokens
  try {
    upstream.max_tokens = 128
    await request('/refresh')
    const result = await request('/models/test', { modelId: upstream.model_id })
    assert.equal(result.body.ok, true)
    assert.equal(sent.at(-1)?.maxTokens, 128)
  } finally {
    upstream.max_tokens = previous
    await request('/refresh')
  }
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
      const result = path === '/models/test' ? await request(path, body) : await save(path, body)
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
  const result = await save('/models/select', { enabledIds: null, overrides: { 'test-model': { context: null, images: true } } })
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
  assert.equal((await save('/models/select', { enabledIds: null, overrides: { 'test-model': { context: 1023 } } })).status, 400)
  assert.equal(sent.length, requestsBefore)
  assert.deepEqual(readPreferences(), before)
})

test('empty, unsupported and invalid capability selections never open a gateway session', async () => {
  await request('/refresh')
  const before = [resolveCredential.mock.calls.length, heartbeats.length, sent.length]
  const probe = (items: string[]) => request('/models/test', { modelId: upstream.model_id, capabilities: true, items })
  const empty = await probe([])
  assert.equal(empty.body.ok, false)
  assert.deepEqual(empty.body.results, [])
  const unsupported = await probe(['images'])
  assert.equal(unsupported.body.ok, false)
  assert.deepEqual(unsupported.body.results.map(item => item.status), ['skipped'])
  assert.equal((await probe(['text', 'missing'])).status, 400)
  assert.deepEqual([resolveCredential.mock.calls.length, heartbeats.length, sent.length], before)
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
    const result = path === '/models/test' ? await request(path, body) : await save(path, body)
    assert.equal(result.status, 400, path)
    assert.match(result.body.error, /不能超过模型上限 1048576/)
  }
  assert.equal(sent.length, requestsBefore, 'invalid drafts never reach the gateway')
  assert.deepEqual(readPreferences(), before, 'invalid saves leave persisted selections intact')

  const legal = { 'test-model': { context: 131072 } }
  assert.equal((await save('/preferences/save', { scope, modelOverrides: legal })).status, 200)
  assert.equal((await request('/models')).body.models[0].context, 131072)
  assert.deepEqual(readPreferences().modelOverrides, legal)
  assert.equal((await save('/models/select', { enabledIds: before.enabledModelIds ?? null, overrides: before.modelOverrides ?? {} })).status, 200)
})

test('model tests expose gateway, missing text and credential failures without changing settings', async () => {
  const before = readPreferences()
  try {
    for (const [failure, pattern] of [
      ['gateway', /限流/], ['empty', /未返回正文/], ['credentials', /凭证/], ['error-finish', /上游报告对话失败/],
      ['mixed-tool', /纯文本/], ['tool-finish', /纯文本/],
    ] as const) {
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
      assert.equal((await save('/models/select', { enabledIds: null, overrides })).status, 200)
      const model = (await request('/models')).body.models[0]
      const expected = allowOff ? 'off' : 'high'
      assert.equal(model.defaultStrength, expected)
      assert.deepEqual(model.strengths, allowOff ? ['high', 'off'] : ['high'])
      assert.deepEqual(model.declaredStrengths, ['high', 'off'])
      const before = sent.length
      assert.equal((await request('/models/test', { modelId })).body.ok, true)
      assert.equal((await request('/models/test', { modelId, capabilities: true, items: ['text'] })).body.ok, true)
      assert.deepEqual(sent.slice(before).map(call => call.reasoningEffort), [expected, expected])
      assert.equal(sent[before]?.maxTokens, expected === 'off' ? 256 : 1024)
      assert.equal(sent[before + 1]?.maxTokens, 256, 'a plain capability text probe uses the small text-test budget')
    }
    thinking = { strengths: ['none', 'off'], default_strength: 'none' }
    await request('/refresh')
    const unavailable = (await request('/models')).body.models[0]
    assert.equal(unavailable.defaultStrength, null)
    assert.deepEqual(unavailable.strengths, [])
    assert.deepEqual(unavailable.declaredStrengths, ['off'])
    assert.equal(unavailable.declaredDefaultStrength, 'off')

    thinking = { strengths: [] }
    await request('/refresh')
    const noReasoning = await request('/models/test', { modelId })
    assert.equal(noReasoning.body.ok, true)
    assert.equal(sent.at(-1)?.maxTokens, 256, 'a non-reasoning text probe uses the smaller text-test budget')
  } finally {
    thinking = { strengths: ['high', 'max'] }
    await request('/refresh')
    await save('/models/select', { enabledIds: previous.enabledModelIds ?? null, overrides: previous.modelOverrides ?? {} })
  }
})

afterAll(async () => {
  for (const dispose of disposers.reverse()) await dispose()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  rmSync(scratch, { recursive: true, force: true })
})

test('a catalog validator covers the complete response, including failure and selection metadata', async () => {
  const get = (tag?: string) => new Promise<{ status: number; tag: string; text: string }>(resolve => {
    const url = '/plugins/dsh-codearts-dock/models'
    const req = Object.assign(Readable.from([]), {
      method: 'GET', url, headers: tag ? { 'if-none-match': tag } : {}, socket: { remoteAddress: '127.0.0.1' },
    })
    let status: number, actual: string
    routes.get(url)!(req, {
      setHeader(name, value) { if (name === 'ETag') actual = value },
      writeHead(code, headers) { status = code; assert.equal(headers['Cache-Control'], 'no-store') },
      end(text = '') { resolve({ status, tag: actual, text }) },
    })
  })
  await request('/refresh')
  const first = await get()
  assert.equal(first.status, 200)
  assert.match(first.tag, /^"[A-Za-z0-9_-]{43}"$/)
  assert.deepEqual(await get(first.tag), { status: 304, tag: first.tag, text: '' })
  const { scope, selectionRevision, enabledIds } = JSON.parse(first.text)
  assert.equal((await request('/models/select', { scope, selectionRevision, enabledIds, overrides: {} })).status, 200)
  const updated = await get(first.tag)
  assert.equal(updated.status, 200)
  assert.notEqual(updated.tag, first.tag)
  assert.notEqual(JSON.parse(updated.text).selectionRevision, selectionRevision)
  catalogFailure = true
  try {
    await request('/refresh')
    const failed = await get(updated.tag)
    assert.equal(failed.status, 200)
    assert.notEqual(failed.tag, updated.tag)
    assert.match(JSON.parse(failed.text).error, /目录暂时不可用/)
  } finally {
    catalogFailure = false
    await request('/refresh')
  }
})

test('compact picker and card views agree with the editor and omit form data', async () => {
  await request('/refresh')
  const { body: editor } = await request('/models')
  const { body: card } = await request('/models?view=summary')
  const { body: picker } = await request('/models?view=promotions')
  const enabled = editor.models.filter(row => row.enabled)
  assert.deepEqual(card.counts, {
    total: editor.models.length, enabled: enabled.length,
    compatible: enabled.filter(row => row.context >= row.minContextWindow).length,
  })
  assert.equal(card.source, editor.source)
  assert.equal(card.providerEnabled, editor.providerEnabled)
  assert.equal('models' in card, false)
  assert.deepEqual(picker.models, editor.models.filter(row => row.promo).map(({ id, promo }) => ({ id, promo })))
  for (const view of [picker, card]) {
    assert.equal('selectionRevision' in view, false)
    assert.equal('enabledIds' in view, false)
  }
})
