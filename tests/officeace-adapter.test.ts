/** Offline adapter regression tests. All accounts live under a temporary profile. */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, test, vi } from 'vitest'
import type { OfficeAceAdapter } from '../src/officeace/adapter.ts'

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
  const service = installOfficeAce({
    llm: {
      registerAdapter(_providers, instance) { adapter = instance; return () => {} },
      registerConfigurableProviders: () => () => {},
      listProviders: () => [{ id: nativeHost }],
      listModels: async () => listed,
      resolveModelInfo: async () => ({ id: options.model, defaultMaxTokens: 16 }),
      stream() { assert.fail('Unexpected host dispatch') },
      ...overrides,
    } as any,
    get: () => attachments,
    on: (_name, fn) => { invalidate = () => fn(nativeHost) },
    emit() {}, effect() {},
  }, 'test', signal, true)
  return {
    service, reload: () => invalidate(), adapter: () => adapter,
    connect: () => service.mutate('/officeace/accounts/connect', {}, signal),
    mutate: (path: Parameters<typeof service.mutate>[0], body: object) => service.mutate(path, body, signal),
  }
}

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
