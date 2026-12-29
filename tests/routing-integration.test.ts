/** Exercise the real plugin registration, credential resolution and both
 * account directories. Only IAM and the remote gateway are simulated. */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterAll, afterEach, test, vi } from 'vitest'

const home = mkdtempSync(join(tmpdir(), 'dock-routing-'))
for (const name of ['HOME', 'APPDATA', 'USERPROFILE']) vi.stubEnv(name, home)
for (const name of ['CODEARTS_DOCK_AK', 'CODEARTS_DOCK_SK', 'CODEARTS_DOCK_SECURITY_TOKEN']) vi.stubEnv(name, '')
vi.stubEnv('DSH_CODEARTS_LEGACY_CONFIG_DIR', join(home, 'legacy'))
vi.stubEnv('DSH_CONNECT_CODEARTS_LEGACY_CREDENTIAL', join(home, 'legacy.json'))
vi.stubGlobal('fetch', () => assert.fail('unexpected network'))
const { CONFIG_DIR } = await import('../src/paths.ts')
assert.equal(CONFIG_DIR, join(home, 'dsh-codearts-dock'))
const { apply } = await import('../src/index.ts')
const { addAccount, updateAccountRouting, accountIdentityKey, readStore } = await import('../src/accounts.ts')
const { GatewayError, MadaoClient, MODELS_PATH, CURRENT_USER_PATH, TENANT_SETTINGS_PATH } = await import('../src/gateway.ts')
const domain = 'tenant'
const a = 'DEMO_A', b = 'DEMO_B'
const modelId = 'service-id'

vi.mock('../src/sts.js', () => ({ getSts: async (ak: string, sk: string) => ({
  ak, sk, expiresAt: new Date(Date.now() + 3600000).toISOString(),
  securityToken: Buffer.from(JSON.stringify({ user: { id: ak, domain: { id: 'tenant' } } })).toString('base64'),
}) }))

const cleanup: Array<() => unknown> = []
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
  vi.restoreAllMocks()
  rmSync(CONFIG_DIR, { recursive: true, force: true })
})
afterAll(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); rmSync(home, { recursive: true, force: true }) })

async function mount() {
  const routes = new Map<string, (req: any, res: any) => void>()
  const effect = setup => { const fn = setup(); if (typeof fn === 'function') cleanup.push(fn) }
  let adapter
  await apply({
    get() {}, on() {}, emit() {}, effect,
    inject: (_deps, callback) => callback({ effect, webServer: { register(route) { routes.set(route.path, route.handler) } } }),
    llm: {
      registerAdapter(_providers, instance) { adapter = instance },
      registerConfigurableProviders() {}, registerModelDiscovery() {},
    },
  })
  const get = (path: string) => new Promise<number>(resolve => {
    const url = '/plugins/dsh-codearts-dock' + path
    const req = Object.assign(Readable.from([]), { method: 'GET', url, headers: {}, socket: { remoteAddress: '127.0.0.1' } })
    let status: number
    routes.get(url)!(req, { setHeader() {}, writeHead(code) { status = code }, end() { resolve(status) } })
  })
  return { adapter, get }
}

test.each(['/accounts', '/checkin'])('legacy identity backfill through %s keeps the next chat routable', async path => {
  await addAccount({ ak: a, sk: 'dummy' })
  vi.spyOn(MadaoClient.prototype, 'getJson').mockImplementation(async path => {
    if (path === MODELS_PATH) return { builtinModels: [{ model_id: modelId, model_name: modelId, context_window: 262144, max_tokens: 8192 }] }
    if (path === TENANT_SETTINGS_PATH) return { third_party_model_enabled: false }
    return []
  })
  vi.spyOn(MadaoClient.prototype, 'postJson').mockResolvedValue({ variants: {} })
  vi.spyOn(MadaoClient.prototype, 'heartbeat').mockResolvedValue(true)
  const sends = vi.spyOn(MadaoClient.prototype, 'streamChat').mockImplementation(async function* (request) {
    request.onDispatch!()
    yield { text: 'ok', finish: 'stop' }
  })
  const { adapter, get } = await mount()
  const chat = async () => {
    const call = await adapter.prepareCall('codearts-dock', modelId)
    assert.equal(call.model.context.contextWindow, 262144)
    let reason
    for await (const chunk of call.stream({ provider: 'codearts-dock', model: modelId, messages: [] })) {
      if (chunk.type === 'finish') reason = chunk.reason
    }
    assert.equal(reason.kind, 'stop')
  }
  await chat()
  assert.equal(readStore().accounts[0].identityKey, undefined)
  assert.equal(await get(path), 200)
  assert.equal(readStore().accounts[0].identityKey, accountIdentityKey({ domainId: domain, userId: a }))
  await chat()
  assert.equal(sends.mock.calls.length, 2)
})

for (const retry of [false, true]) {
  test.each(['same', 'differentTenant', 'unlisted', 'offline', 'revoked'])(
    `registered ${retry ? 'retry' : 'first choice'} verifies the billed account (%s)`, async mode => {
      const attempts: string[] = []
      const stored = async (ak: string) => (await addAccount({ ak, sk: 'dummy',
        identityKey: accountIdentityKey({ domainId: ak === b && mode === 'differentTenant' ? 'another' : domain, userId: ak }),
      })).account.id
      const activeId = await stored(a), otherId = await stored(b)
      const membership = (accountPoolIds: string[]) => updateAccountRouting(() => ({
        routing: { accountAutoSwitchEnabled: accountPoolIds.length > 0, accountPoolIds }, result: null,
      }))
      await membership(retry ? [activeId, otherId] : [otherId])
      vi.spyOn(MadaoClient.prototype, 'getJson').mockImplementation(async function (this: any, path: string) {
        const other = this.credentials.ak === b
        if (path === CURRENT_USER_PATH) return { domain_id: other && mode === 'differentTenant' ? 'another' : domain, user_id: this.credentials.ak }
        if (path === MODELS_PATH) {
          if (other && mode === 'offline') throw new Error('offline')
          if (other && mode === 'revoked') await membership([activeId])
          return { builtinModels: [] }
        }
        if (path === TENANT_SETTINGS_PATH) return { third_party_model_enabled: true }
        return { list: [{ service_name: other && mode === 'unlisted' ? 'another' : modelId, context_window: 262144, max_tokens: 8192 }] }
      })
      vi.spyOn(MadaoClient.prototype, 'postJson').mockResolvedValue({ variants: {} })
      vi.spyOn(MadaoClient.prototype, 'heartbeat').mockResolvedValue(true)
      vi.spyOn(MadaoClient.prototype, 'streamChat').mockImplementation(async function* (this: any, request) {
        assert.ok(request.onDispatch)
        request.onDispatch()
        attempts.push(this.credentials.ak)
        assert.equal(request.model, modelId)
        assert.equal(request.maxTokens, 8192)
        if (!retry || this.credentials.ak === b) yield { text: 'ok', finish: 'stop' }
        else throw new GatewayError('模拟余额不足', { status: 402, code: 'ACCOUNT_QUOTA_EXHAUSTED' })
      })
      const { adapter } = await mount()
      const call = await adapter.prepareCall('codearts-dock', modelId)
      assert.equal(call.model.context.contextWindow, 262144)
      let reason
      for await (const chunk of call.stream({ provider: 'codearts-dock', model: modelId, messages: [] })) {
        if (chunk.type === 'finish') reason = chunk.reason
      }
      assert.equal(reason.kind, mode === 'same' ? 'stop' : 'error')
      assert.deepEqual(attempts, [...(retry ? [a] : []), ...(mode === 'same' ? [b] : [])])
      assert.equal(readStore().activeId, activeId)
    })
}
