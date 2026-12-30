/** Offline adapter regression tests. All accounts live under a temporary profile. */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { afterAll, afterEach, expect, test, vi } from 'vitest'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { OfficeAceAdapter } from '../src/officeace/adapter.ts'
import type { NativeAccount, OfficeAceStore } from '../src/officeace/store.ts'

const home = mkdtempSync(join(tmpdir(), 'dock-officeace-adapter-'))
vi.stubEnv('APPDATA', home)
const { CONFIG_DIR } = await import('../src/paths.ts')
assert.equal(CONFIG_DIR, join(home, 'dsh-codearts-dock'))
const { installOfficeAce } = await import('../src/officeace/service.ts')
afterAll(() => { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }) })
afterEach(() => {
  vi.unstubAllGlobals()
  rmSync(CONFIG_DIR, { recursive: true, force: true })
})

const options = { provider: 'officeace-dock', model: 'shared', messages: [] }
const listed = [{ id: options.model }]
const nativeHost = 'officeace'
const probe = { id: nativeHost, modelId: options.model }
function mount(overrides = {}, attachments = {}) {
  vi.stubGlobal('fetch', async () => assert.fail('Unexpected network call'))
  let adapter!: OfficeAceAdapter
  let invalidate!: () => void
  const signal = new AbortController().signal
  const record = vi.fn(async () => true)
  const service = installOfficeAce({
    llm: {
      registerAdapter(_providers, instance) { adapter = instance; return () => {} },
      registerConfigurableProviders: () => () => {},
      listProviders: () => [{ id: nativeHost }],
      listModels: async () => listed,
      resolveModelInfo: async () => ({ id: options.model, defaultMaxTokens: 16 }),
      async prepareCall(config, signal, configure) {
        const info = await this.resolveModelInfo(config.provider, config.model, signal)
        configure(config, { ...info, provider: config.provider })
        return { config: { ...config, maxTokens: config.maxTokens ?? info.defaultMaxTokens },
          context: info.context, inputModalities: info.inputModalities, stream: this.stream }
      },
      stream() { assert.fail('Unexpected host dispatch') },
      ...overrides,
    } as any,
    get: () => attachments,
    on: (_name, fn) => { invalidate = () => fn(nativeHost) },
    emit() {}, effect() {},
  }, 'test', signal, true, { read: () => [], record })
  return {
    service, record, reload: () => invalidate(), adapter: () => adapter,
    connect: () => service.mutate('/officeace/accounts/connect', {}, signal),
    mutate: (path: Parameters<typeof service.mutate>[0], body: object) => service.mutate(path, body, signal),
  }
}

test.each(['off', 'none'])('resolved host reasoning replaces derived list capabilities and can withdraw %s', async off => {
  let efforts = [off, 'high']
  const app = mount({
    resolveModelInfo: async () => ({
      id: options.model, defaultMaxTokens: 16,
      reasoning: { efforts: efforts.map(id => ({ id })), defaultEffort: 'high' },
    }),
  })
  await app.connect()
  const initial = app.service.status().models[0]
  assert.deepEqual(initial.declaredStrengths, ['off', 'high'])
  assert.equal(initial.declaredAllowOff, true)
  assert.equal(initial.defaultStrength, 'high')

  efforts = ['high']
  await app.mutate('/officeace/refresh', { id: nativeHost })
  const narrowed = app.service.status().models[0]
  assert.deepEqual(narrowed.declaredStrengths, ['high'])
  assert.equal(narrowed.declaredAllowOff, false)
  assert.equal(narrowed.defaultStrength, 'high')

  efforts = []
  await app.mutate('/officeace/refresh', { id: nativeHost })
  const withdrawn = app.service.status().models[0]
  assert.deepEqual(withdrawn.declaredStrengths, [])
  assert.equal(withdrawn.declaredAllowOff, false)
  assert.equal(withdrawn.defaultStrength, null)
})

test.each([
  { reasoning: false, strengths: [], defaultStrength: null },
  { allowOff: false, strengths: ['high'], defaultStrength: null },
  { reasoning: { efforts: [{ id: 'none' }, { id: 'high' }], defaultEffort: 'none' },
    allowOff: false, strengths: ['high'], defaultStrength: null },
])('resolved host reasoning preserves an explicit restriction: %j', async declaration => {
  const { strengths, defaultStrength, ...info } = declaration
  const app = mount({
    listModels: async () => [{ id: options.model, reasoning_efforts: ['off', 'high'], default_reasoning_effort: 'off' }],
    resolveModelInfo: async () => ({ id: options.model, ...info }),
  })
  await app.connect()
  const model = app.service.status().models[0]
  assert.deepEqual(model.declaredStrengths, strengths)
  assert.equal(model.declaredAllowOff, false)
  assert.equal(model.defaultStrength, defaultStrength)
})

test('host reload interrupts pending preparation and catalog waits even if the provider ignores cancellation', async () => {
  let blockResolve = false
  let blockList = false
  const app = mount({
    resolveModelInfo: async () => blockResolve ? new Promise(() => {}) : { id: options.model },
    listModels: async () => blockList ? new Promise(() => {}) : listed,
  })
  await app.connect()
  blockResolve = true
  const preparing = app.adapter().prepareCall(options.provider, options.model)
  app.reload()
  await assert.rejects(preparing, /果办/)
  blockResolve = false
  const call = await app.adapter().prepareCall(options.provider, options.model)
  blockList = true
  const streaming = call.stream(options).next()
  app.reload()
  await assert.rejects(streaming, /果办/)
  assert.equal(app.service.status().lastRequest, undefined)
  assert.equal(app.service.status().lastError, undefined)
})

test('host model tests check the active account again before a paid dispatch', async () => {
  let resume!: () => void
  let pending = false
  let requests = 0
  const app = mount({
    listModels: async () => {
      if (pending) await new Promise<void>(resolve => { resume = resolve })
      return listed
    },
    async *stream({ maxTokens }) {
      requests++
      assert.equal(maxTokens, 16)
      yield { type: 'block-end', block: { type: 'text', text: 'OK' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  })
  await app.connect()
  await app.mutate('/officeace/models/test', probe)
  assert.equal(requests, 1)
  pending = true
  const testing = app.mutate('/officeace/models/test', probe)
  await app.mutate('/officeace/accounts/remove', { id: nativeHost })
  resume()
  await assert.rejects(testing, { status: 409 })
  assert.equal(requests, 1)
})

test.each(['stop', 'error', 'aborted'])('a delegated chat closes the upstream iterator before yielding %s', async kind => {
  const closed = vi.fn()
  const app = mount({
    async *stream() {
      try { yield { type: 'finish', reason: { kind } } }
      finally { closed() }
    },
  })
  await app.connect()
  const stream = app.adapter().stream(options)
  assert.equal((await stream.next()).value.reason.kind, kind)
  assert.equal(closed.mock.calls.length, 1)
})

test('a delegated chat stops at its first finish and reports a stream missing its finish', async () => {
  let truncated = false
  const app = mount({
    async *stream() {
      yield { type: 'text-delta', text: 'OK' }
      if (truncated) return
      yield { type: 'finish', reason: { kind: 'stop' } }
      yield { type: 'text-delta', text: 'extra' }
    },
  })
  await app.connect()
  const stream = app.adapter().stream(options)
  assert.equal((await stream.next()).value.text, 'OK')
  app.reload()
  assert.equal((await stream.next()).value.reason.kind, 'stop')
  assert.equal((await stream.next()).done, true)
  truncated = true
  const incomplete = app.adapter().stream(options)
  assert.equal((await incomplete.next()).value.text, 'OK')
  await assert.rejects(incomplete.next(), /果办/)
  assert.ok(app.service.status().lastError)
})

test.each([
  [{ type: 'text', text: 'OK' }, 'partial'],
  [{ type: 'reasoning', text: 'Considering' }, 'partial'],
  [{ type: 'tool-call', id: 'call', name: 'echo', arguments: '{}' }, 'partial'],
  [{ type: 'text', text: '' }, 'before_output'],
] as const)('a truncated delegated chat accounts for the completed block %o', async (block, phase) => {
  const app = mount({
    async *stream() { yield { type: 'block-end', index: 0, block } },
  })
  await app.connect()
  const stream = app.adapter().stream(options)
  assert.deepEqual((await stream.next()).value.block, block)
  await assert.rejects(stream.next(), /果办/)
  expect(app.record).toHaveBeenCalledWith('models.request', 'error', expect.objectContaining({ phase }))
})

const gateway = { label: 'first', baseUrl: 'https://example.test/v1', apiKey: 'fixture-first' }
test('a lazy gateway stream retains the requested model if the caller reuses its options', async () => {
  const app = mount()
  const requests: string[] = []
  vi.stubGlobal('fetch', async (_url, init) => {
    if (!init.body) return Response.json({ data: listed })
    requests.push(JSON.parse(init.body).model)
    return new Response('data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
  })
  await app.mutate('/officeace/accounts/save', gateway)
  const prepared = await app.adapter().prepareCall(options.provider, options.model)
  for (const call of [app.adapter(), prepared]) {
    const input = { ...options }
    const stream = call.stream(input)
    input.model = 'another-model'
    for await (const chunk of stream) {
      if (chunk.type === 'finish') assert.equal(chunk.reason.kind, 'stop')
    }
  }
  assert.deepEqual(requests, [options.model, options.model])
})

async function nativeFixture() {
  const { OfficeAceAdapter: Adapter } = await import('../src/officeace/adapter.ts')
  const { OfficeAuthorization } = await import('../src/officeace/auth.ts')
  const identity = 'fixture-native-account'
  const model = { id: options.model, name: 'Shared', context: 262144, maxOutput: 16,
    supportsImages: false, strengths: [], allowOff: false }
  let account: NativeAccount = {
    id: identity, kind: 'native', label: 'Native', updatedAt: 1, enabledIds: null,
    models: [model, { ...model, id: 'other' }],
    availability: Object.fromEntries([options.model, 'other'].map(id => [id, { status: 'available', checkedAt: Date.now() }])),
    grant: { subject: createHash('sha256').update(identity).digest('hex'), proof: 'unused-by-permission-check',
      token: { ak: 'fixture-ak', sk: 'fixture-sk', securityToken: 'fake-fixture-token', refreshToken: '',
        expiration: new Date(Date.now() + 3600_000).toISOString() } },
  }
  let current = true
  const store = {
    get active() { return account },
    get state() { return { accounts: [account], activeId: account.id, autoSwitch: false, revision: 1, version: 1 } },
    isCurrent: () => current,
  } as unknown as OfficeAceStore
  const owner = new AbortController()
  const auth = new OfficeAuthorization(store, owner.signal)
  const requests: string[] = []
  let release: (() => void) | undefined
  let entered: (() => void) | undefined
  let permissionGate: Promise<void> | undefined
  vi.stubGlobal('fetch', async (url, init) => {
    if (String(url).endsWith('/client-permission-validate')) {
      entered?.()
      await permissionGate
      return Response.json({ account_id: identity, subscription: { model_info: {
        model_api_url_base: 'officeace.cn-southwest-2.huaweicloud-agentarts.com',
        model_auth_info: { model_app_key: 'fixture-app', model_app_secret: 'fixture-secret' },
      } } })
    }
    assert.ok(String(url).endsWith('/v2/chat/completions'))
    requests.push(JSON.parse(String(init.body)).model)
    return new Response('data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
  })
  const adapter = new Adapter({} as any, store, owner.signal, () => undefined, () => {}, auth)
  return {
    adapter, requests,
    pruneOther() { account = { ...account, models: account.models.filter(model => model.id !== 'other') } },
    change(kind: string) {
      if (kind === 'revision') account = { ...account, updatedAt: account.updatedAt + 1 }
      if (kind === 'grant') account = { ...account, grant: { ...account.grant } }
      if (kind === 'target') account = { ...account, models: account.models.filter(model => model.id !== options.model) }
      if (kind === 'selection') account = { ...account, enabledIds: [] }
      if (kind === 'external') current = false
    },
    pausePermission() {
      permissionGate = new Promise<void>(resolve => { release = resolve })
      return new Promise<void>(resolve => { entered = resolve })
    },
    resumePermission() { release?.() },
  }
}

test.each(['prepared', 'lazy', 'authorizing'])('removing another native model preserves a %s call to an available model', async phase => {
  const app = await nativeFixture()
  const prepared = await app.adapter.prepareCall(options.provider, options.model)
  let waiting: Promise<IteratorResult<any>> | undefined
  let stream: AsyncGenerator<any>
  if (phase === 'prepared') {
    app.pruneOther()
    stream = prepared.stream(options)
  } else {
    stream = app.adapter.stream(options)
    if (phase === 'authorizing') {
      const entered = app.pausePermission()
      waiting = stream.next()
      await entered
    }
    app.pruneOther()
    app.resumePermission()
  }
  const chunks: any[] = waiting ? [(await waiting).value] : []
  for await (const chunk of stream) chunks.push(chunk)
  assert.equal(chunks.at(-1).reason.kind, 'stop')
  assert.deepEqual(app.requests, [options.model])
})

test.each(['revision', 'grant', 'target', 'selection', 'external'])('a prepared native call still rejects a changed %s before dispatch', async kind => {
  const app = await nativeFixture()
  const prepared = await app.adapter.prepareCall(options.provider, options.model)
  app.pruneOther()
  app.change(kind)
  await assert.rejects(async () => {
    for await (const _chunk of prepared.stream(options)) { /* A stale selection may never dispatch. */ }
  }, /果办/)
  assert.deepEqual(app.requests, [])
})

test('a scoped account quota rejection retries once on a matching gateway without changing the preferred account', async () => {
  const app = mount()
  const requests: string[] = []
  vi.stubGlobal('fetch', async (_url, init) => {
    if (!init.body) return Response.json({ data: listed })
    requests.push(init.headers.Authorization)
    if (requests.length === 1) {
      return Response.json({ error: { scope: 'account', code: 'quota_exceeded' } }, { status: 402 })
    }
    return new Response('data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
  })
  await app.mutate('/officeace/accounts/save', gateway)
  const id = app.service.status().activeId
  await app.mutate('/officeace/accounts/save', { ...gateway, label: 'backup', apiKey: 'fixture-second' })
  await app.mutate('/officeace/accounts/activate', { id })
  await app.mutate('/officeace/preferences', { autoSwitch: true })
  let finish
  for await (const chunk of app.adapter().stream(options)) {
    if (chunk.type === 'finish') finish = chunk.reason.kind
  }
  assert.equal(finish, 'stop')
  assert.deepEqual(requests, ['Bearer ' + gateway.apiKey, 'Bearer fixture-second'])
  assert.equal(app.service.status().activeId, id)
})

test('turning off automatic switching while re-encoding images prevents a pending retry', async () => {
  let reads = 0
  const app = mount({}, {
    async readImageRequest() {
      if (++reads === 2) await app.mutate('/officeace/preferences', { autoSwitch: false })
      return { data: Buffer.from('image'), mediaType: 'image/png' }
    },
  })
  const requests: string[] = []
  vi.stubGlobal('fetch', async (_url, init) => {
    if (!init.body) return Response.json({ data: [{ ...listed[0], supports_images: true }] })
    requests.push(init.headers.Authorization)
    return Response.json({ error: { code: 'insufficient_quota' } }, { status: 402 })
  })
  await app.mutate('/officeace/accounts/save', gateway)
  const id = app.service.status().activeId
  await app.mutate('/officeace/accounts/save', { ...gateway, label: 'backup', apiKey: 'fixture-second' })
  await app.mutate('/officeace/accounts/activate', { id })
  await app.mutate('/officeace/preferences', { autoSwitch: true })
  const messages = [{ role: 'user', content: [{ type: 'image', attachment: { bytes: 5 } }] }]
  const stream = app.adapter().stream({ ...options, messages } as any)
  assert.equal((await stream.next()).value.reason.kind, 'error')
  assert.equal(reads, 2)
  assert.deepEqual(requests, ['Bearer ' + gateway.apiKey])
  assert.equal(app.service.status().lastRequest?.accountId, id)
})

test('a text-only gateway test does not accept tool or filtered completions as success', async () => {
  const app = mount({ listProviders() { throw new Error('host unavailable') } })
  vi.stubGlobal('fetch', async () => Response.json({ data: listed }))
  await app.mutate('/officeace/accounts/save', gateway)
  const id = app.service.status().activeId
  assert.equal(app.service.status().hostAvailable, false)
  for (const finish_reason of ['tool_calls', 'content_filter']) {
    const data = JSON.stringify({ choices: [{ delta: { content: 'partial' }, finish_reason }] })
    vi.stubGlobal('fetch', async () => new Response('data: ' + data + '\n\ndata: [DONE]\n\n'))
    await assert.rejects(app.mutate('/officeace/models/test', { ...probe, id }), /果办/)
  }
})

test('a host without a registration-bound prepareCall cannot send delegated chat or model tests', async () => {
  let sent = 0
  const app = mount({ prepareCall: undefined, async *stream() { sent++; yield { type: 'finish', reason: { kind: 'stop' } } } })
  await app.connect()
  const call = await app.adapter().prepareCall(options.provider, options.model)
  await assert.rejects(call.stream(options).next(), /更新宿主/)
  await assert.rejects(app.adapter().stream(options).next(), /更新宿主/)
  await assert.rejects(app.mutate('/officeace/models/test', probe), /更新宿主/)
  assert.equal(sent, 0)
  assert.equal(app.service.status().lastRequest, undefined)
  // Only the delegation path is disabled.
  vi.stubGlobal('fetch', async (_url, init) => init.body
    ? new Response('data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
    : Response.json({ data: listed }))
  await app.mutate('/officeace/accounts/save', gateway)
  for await (const chunk of app.adapter().stream(options)) {
    if (chunk.type === 'finish') assert.equal(chunk.reason.kind, 'stop')
  }
  assert.equal(app.service.status().lastRequest?.source, 'gateway')
})

test.each(['window', 'output', 'images', 'effort', 'route', 'compatible', 'reload', 'cancel'])(
  'delegation checks the same captured host call before consuming it (%s)', async variant => {
    const info = {
      id: options.model, provider: nativeHost, name: 'test',
      context: { contextWindow: 524288 }, defaultMaxTokens: 8192,
      inputModalities: ['text', 'image'], reasoning: { efforts: [{ id: 'high' }], defaultEffort: 'high' },
    }
    let sent = 0
    let prepared = 0
    const controller = new AbortController()
    const app = mount({
      resolveModelInfo: async () => info,
      async prepareCall(config, _signal, configure) {
        prepared++
        assert.equal(config.provider, nativeHost)
        assert.equal(config.model, options.model)
        assert.equal(config.reasoningEffort, 'high')
        assert.equal(config.maxTokens, 4096)
        assert.equal(config.temperature, 0.6)
        assert.deepEqual(config.stop, ['END'])
        assert.ok(!('messages' in config))
        const actual = {
          ...info,
          ...(variant === 'window' ? { context: { contextWindow: 131072 } } : {}),
          ...(variant === 'output' ? { defaultMaxTokens: 1024 } : {}),
          ...(variant === 'images' ? { inputModalities: ['text'] } : {}),
          ...(variant === 'effort' ? { reasoning: undefined } : {}),
        }
        configure(config, actual)
        if (variant === 'reload') app.reload()
        if (variant === 'cancel') controller.abort()
        return {
          config: variant === 'route' ? { ...config, provider: 'other' } : config,
          context: actual.context, inputModalities: actual.inputModalities,
          async *stream(request) {
            sent++
            assert.equal(request.provider, nativeHost)
            assert.equal(request.maxTokens, config.maxTokens)
            assert.equal(request.messages[0].content[0].type, 'image')
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }
      },
    })
    await app.connect()
    const call = await app.adapter().prepareCall(options.provider, options.model)
    const result = call.stream({
      ...options, signal: controller.signal, maxTokens: 4096, reasoningEffort: 'high' as GenerateOptions['reasoningEffort'], temperature: 0.6, stop: ['END'],
      messages: [{ role: 'user', content: [{ type: 'image', attachment: { bytes: 5 } }] }] as any,
    }).next()
    if (variant === 'compatible') {
      assert.equal((await result).value.reason.kind, 'stop')
      assert.equal(sent, 1)
    } else {
      await assert.rejects(result, variant === 'cancel' ? { name: 'AbortError' } : /果办/)
      assert.equal(sent, 0)
      assert.equal(app.service.status().lastRequest, undefined)
    }
    assert.equal(prepared, 1)
  })

test.each(['noRequestLimit', 'explicitLimit', 'withdrawnLimit', 'withdrawnWindow'])(
  'a host config echo alone cannot prove a missing model budget (%s)', async variant => {
    let sent = 0
    let known = true
    const app = mount({
      resolveModelInfo: () => ({
        id: options.model,
        ...(known && variant === 'withdrawnLimit' ? { defaultMaxTokens: 1024 } : {}),
        ...(known && variant === 'withdrawnWindow' ? { context: { contextWindow: 262144 } } : {}),
      }),
      async *stream() { sent++; yield { type: 'finish', reason: { kind: 'stop' } } },
    })
    await app.connect()
    const call = await app.adapter().prepareCall(options.provider, options.model)
    known = false
    const stream = call.stream({ ...options, ...(variant === 'explicitLimit' ? { maxTokens: 1024 } : {}) })
    if (variant === 'noRequestLimit') {
      assert.equal((await stream.next()).value.reason.kind, 'stop')
      assert.equal(sent, 1)
    } else {
      await assert.rejects(stream.next(), /预算/)
      assert.equal(sent, 0)
    }
  })
