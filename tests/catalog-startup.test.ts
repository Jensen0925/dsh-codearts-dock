/** Test what a one-shot host can see during activation, with no real user data or network. */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, test, vi } from 'vitest'

vi.mock('node:os', async original => ({ ...await original<typeof import('node:os')>(), homedir: () => process.env.APPDATA! }))
const scratch = mkdtempSync(join(tmpdir(), 'dca-startup-'))
vi.stubEnv('APPDATA', scratch)
vi.stubEnv('DSH_CODEARTS_LEGACY_CONFIG_DIR', join(scratch, 'legacy'))
vi.stubEnv('DSH_CONNECT_CODEARTS_LEGACY_CREDENTIAL', join(scratch, 'legacy.json'))
vi.stubEnv('CODEARTS_DOCK_SK', 'FAKE_SK')
vi.stubEnv('CODEARTS_DOCK_SECURITY_TOKEN', 'FAKE_TOKEN')
const { apply } = await import('../src/index.ts')
const { CredentialProvider } = await import('../src/credentials.ts')
const { MadaoClient, MODELS_PATH, TENANT_SETTINGS_PATH } = await import('../src/gateway.ts')
const { FALLBACK_MODELS } = await import('../src/models.ts')

function gate() {
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  return { pending, release }
}

const cleanups: Array<() => Promise<void>> = []
let waitForCredentials: Promise<void> | undefined
let waitForGateway: Promise<void> | undefined
let ids: string[]
const resolve = vi.spyOn(CredentialProvider.prototype, 'resolve').mockImplementation(async () => {
  await waitForCredentials
  return { source: 'env', label: 'Test', key: { ak: process.env.CODEARTS_DOCK_AK!, sk: 'FAKE_SK', securityToken: 'FAKE_TOKEN' } }
})
const read = vi.spyOn(MadaoClient.prototype, 'getJson').mockImplementation(async path => {
  if (path === TENANT_SETTINGS_PATH) return { third_party_model_enabled: false }
  assert.equal(path, MODELS_PATH)
  await waitForGateway
  return { builtinModels: ids.map(id => ({ model_id: id, model_name: id, enable: true, context_window: 262144, max_tokens: 8192 })) }
})
vi.spyOn(MadaoClient.prototype, 'postJson').mockResolvedValue({ variants: {} })

function start(config = {}) {
  let adapter!: { listModels(provider: string): Promise<Array<{ id: string }>> }
  const disposers: Array<() => unknown> = []
  const announced = gate()
  const events: string[] = []
  const ready = apply({
    effect(fn) { const stop = fn(); if (typeof stop === 'function') disposers.push(stop) },
    inject() {}, get() {},
    emit(event, provider) {
      if (event !== 'llm/models-updated') return
      events.push(provider)
      announced.release()
    },
    llm: {
      registerAdapter(_providers, value) { adapter = value },
      registerConfigurableProviders() {},
      registerModelDiscovery() {},
    },
  }, config)
  assert.ok(adapter, 'the route must exist before the host awaits activation')
  assert.ok(ready instanceof Promise)
  const dispose = async () => { for (const fn of disposers.splice(0).reverse()) await fn() }
  cleanups.push(dispose)
  const list = async () => (await adapter.listModels('codearts-dock')).map(model => model.id)
  return { ready, list, dispose, events, announced: announced.pending }
}

beforeEach(() => {
  vi.stubEnv('CODEARTS_DOCK_AK', 'FAKE_A')
  ids = ['first', 'second']
  waitForCredentials = waitForGateway = undefined
  read.mockClear()
})
afterEach(async () => {
  vi.useRealTimers()
  for (const dispose of cleanups.splice(0)) await dispose()
  rmSync(join(scratch, 'dsh-codearts-dock'), { recursive: true, force: true })
})
afterAll(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  rmSync(scratch, { recursive: true, force: true })
})

test('registration and account resolution never advertise the default roster before a filtered fresh catalog', async () => {
  const credentials = gate(), gateway = gate()
  waitForCredentials = credentials.pending
  waitForGateway = gateway.pending
  const app = start({ enabledModelIds: ['second'] })
  let ready = false
  void app.ready.then(() => { ready = true })
  assert.deepEqual(await app.list(), [])
  credentials.release()
  await vi.waitFor(() => assert.ok(read.mock.calls.length))
  assert.equal(ready, false)
  assert.deepEqual(await app.list(), [])
  gateway.release()
  await app.ready
  assert.deepEqual(await app.list(), ['second'])
  assert.deepEqual(app.events, ['codearts-dock'])
})

test('a matching cache completes activation before revalidation and retains the selected IDs', async () => {
  const first = start({ enabledModelIds: ['second'] })
  await first.ready
  await first.dispose()
  const gateway = gate()
  waitForGateway = gateway.pending
  const next = start()
  try {
    await next.ready
    assert.deepEqual(await next.list(), ['second'])
    assert.deepEqual(next.events, ['codearts-dock'])
  } finally { gateway.release() }
})

test('a new account cannot inherit the cached roster or selection while the gateway is slow', async () => {
  const first = start({ enabledModelIds: ['second'] })
  await first.ready
  await first.dispose()
  vi.stubEnv('CODEARTS_DOCK_AK', 'FAKE_B')
  ids = ['other']
  const gateway = gate()
  waitForGateway = gateway.pending
  read.mockClear()
  vi.useFakeTimers()
  const next = start()
  await vi.waitFor(() => assert.ok(read.mock.calls.length))
  await vi.advanceTimersByTimeAsync(5000)
  await next.ready
  assert.deepEqual(await next.list(), [])
  vi.useRealTimers()
  gateway.release()
  await next.announced
  assert.deepEqual(await next.list(), ['other'])
})

test('changing credentials on a running host clears the picker until the next account is ready', async () => {
  vi.useFakeTimers()
  const app = start({ refreshIntervalMs: 60_000 })
  await app.ready
  assert.deepEqual(await app.list(), ['first', 'second'])
  const credentials = gate()
  waitForCredentials = credentials.pending
  vi.stubEnv('CODEARTS_DOCK_AK', 'FAKE_B')
  ids = ['other']
  await vi.advanceTimersByTimeAsync(60_000)
  assert.deepEqual(await app.list(), [])
  assert.deepEqual(app.events, Array(2).fill('codearts-dock'))
  credentials.release()
  // The roster can be read while its initial selection is still being saved.
  // The host receives the update only after that write completes.
  await vi.waitFor(() => assert.deepEqual(app.events, Array(3).fill('codearts-dock')))
  assert.deepEqual(await app.list(), ['other'])
})

test.each(['credentials', 'gateway'])('a failed %s lookup still publishes the filtered offline roster', async stage => {
  const id = FALLBACK_MODELS[0].id
  if (stage === 'credentials') resolve.mockRejectedValueOnce(new Error('offline'))
  else read.mockRejectedValueOnce(new Error('offline'))
  const app = start({ enabledModelIds: [id] })
  assert.deepEqual(await app.list(), [])
  await app.ready
  assert.deepEqual(await app.list(), [id])
  assert.deepEqual(app.events, ['codearts-dock'])
})

test('unloading during credential resolution releases activation without a late model notification', async () => {
  const credentials = gate()
  waitForCredentials = credentials.pending
  const app = start()
  await app.dispose()
  await app.ready
  credentials.release()
  await new Promise(setImmediate)
  assert.deepEqual(app.events, [])
  assert.deepEqual(read.mock.calls, [])
})
