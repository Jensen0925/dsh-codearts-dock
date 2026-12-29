/** Offline routing and adapter integration: fake accounts and clients, no credentials or network. */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { createAccountPool, accountSwitchReason } from '../src/pool.ts'
import { createCodeArtsAdapter, PROVIDER_ID } from '../src/adapter.ts'
import { GatewayError } from '../src/gateway.ts'

type TestAccount = { id: string; ak: string; sk: string; label: string }
type Settings = { accountAutoSwitchEnabled?: boolean; accountPoolIds?: string[] }
type Switch = { fromId: string | null; toId: string; reason: string; at: number }
const keyOf = (id: string) => ({ ak: `FAKE_AK_${id}`, sk: `FAKE_SK_${id}`, securityToken: `FAKE_TOKEN_${id}` })
const quota = () => new GatewayError('账号额度不足', { status: 402, code: 'ACCOUNT_QUOTA_EXHAUSTED' })
const limited = () => new GatewayError('account rate limit exceeded', { status: 429, code: 'ACCOUNT_RATE_LIMITED' })

function fixture(initial: Settings = {}) {
  const state = {
    settings: { ...initial } as Settings,
    store: { activeId: 'a' as string | null, accounts: ['a', 'b', 'c'].map(id => ({ id, ...keyOf(id), label: `Fake ${id}` })) },
    environment: false,
    now: 1_000,
  }
  const resolved: TestAccount[] = [], switches: Switch[] = []
  let defaultCalls = 0
  let resolveHook: ((account: TestAccount) => Promise<void>) | undefined
  let switchHook: ((change: Switch) => void | Promise<void>) | undefined
  const pool = createAccountPool({
    settings: () => state.settings,
    owner: () => ({ gateway: 'offline', scope: 'a', accountId: 'a' }),
    inspect: async () => ({ gateway: 'offline', tenant: 'test', principal: 'verified', models: [model] }),
    store: () => state.store,
    hasEnvironment: () => state.environment,
    resolveDefault: async () => {
      defaultCalls++
      return { key: keyOf('environment'), source: 'env' }
    },
    resolveAccount: async a => {
      const snapshot = { ...a, label: a.label ?? '' }
      resolved.push(snapshot)
      await resolveHook?.(snapshot)
      return { key: { ak: a.ak, sk: a.sk, securityToken: `FAKE_TOKEN_${a.id}` }, accountId: a.id, source: 'file' }
    },
    onSwitch: async change => { switches.push(change); await switchHook?.(change) },
    now: () => state.now,
  })
  return { state, pool, resolved, switches, defaultCalls: () => defaultCalls,
    setResolveHook: (hook: typeof resolveHook) => { resolveHook = hook },
    setSwitchHook: (hook: typeof switchHook) => { switchHook = hook },
  }
}
const enabled = (ids = ['a', 'b', 'c']) => fixture({ accountAutoSwitchEnabled: true, accountPoolIds: ids })

test('automatic switching is opt-in; manual current account does not need pool membership', async () => {
  for (const accountAutoSwitchEnabled of [undefined, false]) {
    const f = fixture({ accountAutoSwitchEnabled, accountPoolIds: ['b'] })
    const binding = f.pool.bind()
    assert.equal((await binding.resolve()).accountId, 'a')
    assert.equal(await binding.next(quota()), null)
    assert.deepEqual(f.resolved.map(a => a.id), ['a'])
    assert.equal(f.defaultCalls(), 0)
    assert.deepEqual(f.switches, [])
  }
})

test('only selected accounts participate; selected current stays preferred regardless of member ordering', async () => {
  const f = enabled(['b', 'a'])
  const before = structuredClone(f.state.store)
  const binding = f.pool.bind()
  assert.equal((await binding.resolve()).accountId, 'a')
  assert.equal((await binding.next(quota()))?.accountId, 'b')
  assert.equal(await binding.next(quota()), null, 'unchecked c is never a fallback')
  assert.deepEqual(f.resolved.map(a => a.id), ['a', 'b'])
  assert.deepEqual(f.state.store, before, 'routing never edits the saved active account or credentials')
  assert.equal(f.switches[0]?.reason, 'insufficient')
  assert.deepEqual(f.pool.lastSwitch, { fromId: 'a', toId: 'b', reason: 'insufficient', at: 1_000 })
})

test('an unchecked current account is excluded when automatic switching is enabled', async () => {
  const f = enabled(['b'])
  assert.equal((await f.pool.bind().resolve()).accountId, 'b')
  assert.deepEqual(f.resolved.map(a => a.id), ['b'])
  assert.equal(f.state.store.activeId, 'a')
  assert.equal(f.switches[0]?.reason, 'selection')
})

test('routing summaries expose only live cooldowns and do not mutate the routing state', async () => {
  const f = enabled()
  const binding = f.pool.bind()
  await binding.resolve()
  await binding.next(limited())
  assert.deepEqual(f.pool.cooldowns, [{ id: 'a', reason: 'rate_limited', until: 61_000 }])
  f.pool.cooldowns[0]!.until = 0
  assert.equal((await f.pool.bind().resolve()).accountId, 'b')
  f.state.now = 61_000
  assert.deepEqual(f.pool.cooldowns, [])
  assert.equal((await f.pool.bind().resolve()).accountId, 'a')
})

test('an empty or stale membership list fails explicitly without falling back to an unchecked account', async () => {
  for (const ids of [[], ['removed-account']]) {
    const f = enabled(ids)
    await assert.rejects(f.pool.bind().resolve(), error => error instanceof GatewayError && error.code === 'ACCOUNT_POOL_EMPTY')
    assert.deepEqual(f.resolved, [])
    assert.equal(f.defaultCalls(), 0)
  }
})

test('environment credentials bypass the selected account pool and cannot trigger fallback', async () => {
  const f = enabled(['a', 'b'])
  f.state.environment = true
  const binding = f.pool.bind()
  const resolved = await binding.resolve()
  assert.equal(resolved.source, 'env')
  assert.deepEqual(resolved.key, keyOf('environment'))
  assert.equal(await binding.next(quota()), null)
  assert.deepEqual(f.resolved, [])
  assert.equal(f.defaultCalls(), 1)
})

test('revocation during asynchronous credential resolution prevents both dispatch and rotation', async () => {
  const f = enabled(['a', 'b'])
  let release!: () => void
  f.setResolveHook(async a => { if (a.id === 'a') await new Promise<void>(resolve => { release = resolve }) })
  const binding = f.pool.bind()
  const pending = binding.resolve()
  f.state.store.activeId = 'c'
  f.state.store.accounts[0]!.sk = 'FAKE_SK_ROTATED_AFTER_BIND'
  f.state.settings.accountPoolIds = ['c']
  f.state.settings.accountAutoSwitchEnabled = false
  release()
  await assert.rejects(pending, /候选账号/)
  assert.throws(() => binding.assertCurrent())
  assert.equal(await binding.next(quota()), null, 'the revoked account and newly added member are both ineligible')
  assert.equal((await f.pool.bind().resolve()).accountId, 'c', 'later requests see the new manual selection')
  assert.equal(f.state.store.activeId, 'c')
})

test('a resolved request retains its credential snapshot across later switches and key mutation', async () => {
  const f = enabled()
  const binding = f.pool.bind()
  const first = await binding.resolve()
  f.state.store.activeId = 'b'
  f.state.store.accounts[0]!.ak = 'ROTATED_AK'
  f.state.settings.accountPoolIds = ['b']
  assert.deepEqual(await binding.resolve(), first)
  assert.equal(first.key.ak, 'FAKE_AK_a')
  assert.deepEqual(f.resolved.map(a => a.id), ['a'])
})

test('concurrent readers share initial selection and a pending switch within one binding', async () => {
  const f = enabled(['b', 'c'])
  const binding = f.pool.bind()
  const [first, second] = await Promise.all([binding.resolve(), binding.resolve()])
  assert.equal(first.accountId, 'b')
  assert.deepEqual(first, second)
  assert.deepEqual(f.resolved.map(a => a.id), ['b'])
  const moved = await Promise.all([binding.next(quota()), binding.next(quota()), binding.resolve()])
  assert.deepEqual(moved.map(item => item?.accountId), ['c', 'c', 'c'])
  assert.deepEqual(f.resolved.map(a => a.id), ['b', 'c'])
  assert.deepEqual(f.switches.map(change => change.toId), ['b', 'c'])
})

test('a shared selection failure clears the pending resolution so later calls can retry', async () => {
  const f = enabled()
  const binding = f.pool.bind()
  f.setResolveHook(async () => { throw new Error('temporary resolution error') })
  const outcomes = await Promise.allSettled([binding.resolve(), binding.resolve()])
  assert.deepEqual(outcomes.map(item => item.status), ['rejected', 'rejected'])
  assert.equal(f.resolved.length, 1)
  f.setResolveHook(undefined)
  assert.equal((await binding.resolve()).accountId, 'a')
  assert.equal(f.resolved.length, 2)
})

test('concurrent default reads share a binding without enabling account rotation', async () => {
  const f = enabled()
  f.state.environment = true
  const binding = f.pool.bind()
  await Promise.all([binding.resolve(), binding.resolve()])
  assert.equal(f.defaultCalls(), 1)
  assert.equal(await binding.next(quota()), null)
})

test('cancellation during switch history prevents a late successful resolution', async () => {
  const f = enabled(['b'])
  const controller = new AbortController()
  f.setSwitchHook(() => controller.abort())
  const binding = f.pool.bind(controller.signal)
  await assert.rejects(binding.resolve(), { name: 'AbortError' })
  assert.equal(await binding.next(limited()), null)
  assert.deepEqual(f.resolved.map(account => account.id), ['b'])
})

test.each([
  ['HTTP 402', { status: 402 }],
  ['account quota code', { status: 400, code: 'ACCOUNT_QUOTA_EXHAUSTED' }],
  ['insufficient credits code', { status: 400, code: 'INSUFFICIENT_CREDITS' }],
  ['normalized provider quota', { code: 'INVALID_REQUEST', providerCode: 'TENANT_QUOTA_EXHAUSTED' }],
  ['provider type', { providerType: 'insufficient_balance' }],
  ['explicit credit text', { message: '用户积分不足' }],
])('only explicit account credit failure enables quota fallback: %s', (_name, error) => {
  assert.equal(accountSwitchReason(error), 'insufficient')
})

test.each([
  ['account code', { status: 429, code: 'ACCOUNT_RATE_LIMITED' }],
  ['normalized stream code', { code: 'RATE_LIMITED', providerCode: 'USER_RATE_LIMIT_EXCEEDED' }],
  ['provider type', { status: 429, providerType: 'tenant_throttling' }],
  ['tenant scope', { status: 429, scope: 'tenant' }],
  ['account text', { status: 429, message: 'account rate limit exceeded' }],
  ['Chinese account text', { status: 400, message: '账号请求频率超限' }],
])('only explicit account-scoped throttling enables rate fallback: %s', (_name, error) => {
  assert.equal(accountSwitchReason(error), 'rate_limited')
})

test.each([
  ['bare 429', { status: 429 }],
  ['generic limit code', { status: 429, code: 'RATE_LIMITED', message: 'Too many requests' }],
  ['partial code match', { status: 429, code: 'NOT_ACCOUNT_RATE_LIMITED' }],
  ['unrelated account mention', { status: 429, message: 'user requested model rate limit exceeded' }],
  ['model-scoped quota', { status: 429, scope: 'model', message: '模型额度不足' }],
  ['structured model congestion', { providerType: 'model_overloaded', message: 'account rate limit exceeded' }],
  ['structured context limit', { code: 'CONTEXT_WINDOW_EXCEEDED', providerCode: 'ACCOUNT_QUOTA_EXHAUSTED', status: 402 }],
  ['structured permission failure', { providerType: 'permission_denied', message: '余额不足' }],
  ['network status', { status: 408, message: 'account rate limit exceeded' }],
  ['network message prefix', { code: 'ECONNRESET', message: 'failed reading account rate limiter response' }],
  ['model congestion', { status: 429, message: 'model overloaded' }],
  ['Chinese model congestion', { status: 400, message: '模型服务繁忙' }],
  ['context limit', { status: 402, message: 'context window limit exceeded' }],
  ['credential failure', { status: 401, message: '账号额度不足' }],
  ['permission failure', { status: 403, message: '账号额度不足' }],
  ['server failure', { status: 503, message: 'account rate limit exceeded' }],
  ['network', { code: 'ECONNRESET', message: 'network disconnected' }],
  ['abort', { name: 'AbortError', status: 402, message: 'insufficient credits' }],
  ['timeout', { name: 'TimeoutError', status: 402, message: 'insufficient credits' }],
])('generic or unrelated failures never rotate accounts: %s', (_name, error) => {
  assert.equal(accountSwitchReason(error), null)
})

test('each selected member is tried at most once for one request', async () => {
  const f = enabled()
  const binding = f.pool.bind()
  assert.equal((await binding.resolve()).accountId, 'a')
  assert.equal((await binding.next(limited()))?.accountId, 'b')
  assert.equal((await binding.next(limited()))?.accountId, 'c')
  assert.equal(await binding.next(limited()), null)
  assert.equal(await binding.next(limited()), null)
  assert.deepEqual(f.resolved.map(a => a.id), ['a', 'b', 'c'])
})

test('explicitly failed members cool down for later requests and recover after the finite cooldown', async () => {
  const f = enabled(['a', 'b'])
  const request = f.pool.bind()
  await request.resolve()
  request.recordFailure(quota())
  assert.equal((await f.pool.bind().resolve()).accountId, 'b')
  f.state.now += 59_999
  assert.equal((await f.pool.bind().resolve()).accountId, 'b')
  f.state.now += 1
  assert.equal((await f.pool.bind().resolve()).accountId, 'a')
})

test('rechecking one account can clear its cooldown without clearing other failed accounts', async () => {
  const f = enabled()
  const request = f.pool.bind()
  await request.resolve()
  await request.next(quota())
  request.recordFailure(limited())
  f.pool.clear('a')
  assert.equal((await f.pool.bind().resolve()).accountId, 'a')
  f.pool.clear()
  f.state.store.activeId = 'b'
  assert.equal((await f.pool.bind().resolve()).accountId, 'b')
})

test('exhausted cooldowns report unavailable rather than falling back outside the pool', async () => {
  const f = enabled(['a', 'b'])
  const request = f.pool.bind()
  await request.resolve()
  await request.next(quota())
  request.recordFailure(quota())
  await assert.rejects(f.pool.bind().resolve(), error => error instanceof GatewayError && error.code === 'ACCOUNT_POOL_UNAVAILABLE')
  assert.deepEqual(f.resolved.map(a => a.id), ['a', 'b'])
})

test('cancellation before or during resolution never retries or marks healthy members unavailable', async () => {
  const f = enabled()
  const before = new AbortController(); before.abort()
  await assert.rejects(f.pool.bind(before.signal).resolve(), { name: 'AbortError' })
  assert.deepEqual(f.resolved, [])
  const during = new AbortController()
  f.setResolveHook(async () => { during.abort() })
  const binding = f.pool.bind(during.signal)
  await assert.rejects(binding.resolve(), { name: 'AbortError' })
  assert.equal(await binding.next(quota()), null)
  f.setResolveHook(undefined)
  assert.equal((await f.pool.bind().resolve()).accountId, 'a')
})

test('failure bookkeeping after cancellation never cools down the selected account', async () => {
  const f = enabled(['a', 'b']), controller = new AbortController()
  const binding = f.pool.bind(controller.signal)
  assert.equal((await binding.resolve()).accountId, 'a')
  controller.abort()
  assert.equal(binding.recordFailure(quota()), null)
  assert.equal((await f.pool.bind().resolve()).accountId, 'a')
  assert.deepEqual(f.switches, [])
})

test('history failures do not replace a successful credential selection and last switch is returned by value', async () => {
  const f = enabled(['b'])
  f.setSwitchHook(async () => { throw new Error('fake history unavailable') })
  assert.equal((await f.pool.bind().resolve()).accountId, 'b')
  const last = f.pool.lastSwitch
  assert.ok(last)
  last.toId = 'changed-by-consumer'
  assert.equal(f.pool.lastSwitch?.toId, 'b')
})

const model = { id: 'm1', name: 'Fake Model', catalogSource: 'builtin' as const, declaredBudget: true, context: 131_072, maxOutput: 4_096, supportsImages: false, strengths: [] }
type StreamBehavior = (ak: string, request: any) => AsyncGenerator<any>
function integration(f: ReturnType<typeof fixture>, behavior: StreamBehavior) {
  const calls: Array<{ ak: string; request: any }> = [], heartbeats: Array<{ ak: string; state: string }> = []
  const reported: unknown[] = []
  const adapter = createCodeArtsAdapter({
    credentials: { resolve: async () => { throw new Error('pool bypassed unexpectedly') } },
    accountPool: f.pool, gateway: () => 'offline',
    catalog: { scope: 'a', source: 'gateway', find: () => model, effective: m => m, resolveId: () => 'm1' },
    createClient: key => ({
      heartbeat: async state => { heartbeats.push({ ak: key.ak, state }); return true },
      streamChat: async function* (request) { calls.push({ ak: key.ak, request }); yield* behavior(key.ak, request) },
    }),
    onError: error => { reported.push(error) },
  })
  const collect = async (signal?: AbortSignal) => {
    const output: any[] = []
    for await (const chunk of adapter.stream({ provider: PROVIDER_ID, model: 'm1', messages: [{ role: 'user', content: [{ type: 'text', text: 'offline test' }] }], signal })) output.push(chunk)
    await Promise.resolve()
    return output
  }
  return { adapter, calls, heartbeats, reported, collect }
}

test.each(['quota', 'account-limit'])('adapter retries another selected account before output for %s only', async reason => {
  const f = enabled(['a', 'b'])
  const app = integration(f, async function* (ak) {
    if (ak === 'FAKE_AK_a') throw reason === 'quota' ? quota() : limited()
    yield { text: 'offline success' }; yield { finish: 'stop' }; yield { done: true }
  })
  const output = await app.collect()
  assert.deepEqual(app.calls.map(c => c.ak), ['FAKE_AK_a', 'FAKE_AK_b'])
  assert.equal(output.filter(c => c.type === 'finish').length, 1)
  assert.equal(output.at(-1).reason.kind, 'stop')
  assert.equal(output.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'offline success')
  assert.equal(f.state.store.activeId, 'a')
  assert.deepEqual(app.reported, [], 'a recovered transient attempt is represented by the switch record')
  assert.ok(app.heartbeats.some(h => h.ak === 'FAKE_AK_a' && h.state === 'idle'))
  assert.ok(app.heartbeats.some(h => h.ak === 'FAKE_AK_b' && h.state === 'idle'))
})

test.each([
  ['text', { text: 'partial answer' }],
  ['reasoning', { reasoning: 'partial reasoning' }],
  ['tool call', { toolCalls: [{ index: 0, id: 'offline_call', function: { name: 'offline_tool', arguments: '{}' } }] }],
  ['usage', { usage: { inputTokens: 1, outputTokens: 1 } }],
])('adapter never replays a reply after observable %s output', async (_name, first) => {
  const f = enabled(['a', 'b'])
  const app = integration(f, async function* () { yield first; throw quota() })
  const output = await app.collect()
  assert.deepEqual(app.calls.map(c => c.ak), ['FAKE_AK_a'])
  assert.equal(output.at(-1).reason.kind, 'error')
  assert.equal(f.switches.length, 0)
  assert.equal(app.reported.length, 1)
})

test.each([
  new GatewayError('too many requests', { status: 429, code: 'RATE_LIMITED' }),
  new GatewayError('model overloaded', { status: 429 }),
  new GatewayError('permission denied', { status: 403 }),
  new GatewayError('server failure', { status: 503 }),
  Object.assign(new Error('network disconnected'), { code: 'ECONNRESET' }),
])('adapter preserves generic upstream failure without rotating accounts: %s', async failure => {
  const f = enabled(['a', 'b'])
  const app = integration(f, async function* () { throw failure })
  const output = await app.collect()
  assert.deepEqual(app.calls.map(c => c.ak), ['FAKE_AK_a'])
  assert.equal(output.at(-1).reason.kind, 'error')
  assert.deepEqual(f.switches, [])
})

test('adapter stops after one attempt per member when every selected account is exhausted', async () => {
  const f = enabled()
  const app = integration(f, async function* () { throw quota() })
  const output = await app.collect()
  assert.deepEqual(app.calls.map(c => c.ak), ['FAKE_AK_a', 'FAKE_AK_b', 'FAKE_AK_c'])
  assert.equal(output.filter(c => c.type === 'finish').length, 1)
  assert.equal(output.at(-1).reason.kind, 'error')
  assert.equal(app.reported.length, 1)
})

test('adapter cancellation during the first attempt never retries a different account', async () => {
  const f = enabled(['a', 'b']), controller = new AbortController()
  const app = integration(f, async function* () { controller.abort(); throw quota() })
  await app.collect(controller.signal)
  assert.deepEqual(app.calls.map(c => c.ak), ['FAKE_AK_a'])
  assert.deepEqual(f.switches, [])
  assert.equal((await f.pool.bind().resolve()).accountId, 'a', 'a cancelled attempt must not cool down its account')
})

test('adapter keeps one account even if another session changes the active account after the first delta', async () => {
  const f = enabled(['a', 'b'])
  const app = integration(f, async function* () {
    yield { text: 'one' }
    f.state.store.activeId = 'b'
    f.state.settings.accountPoolIds = ['b']
    yield { text: 'two' }; yield { finish: 'stop' }; yield { done: true }
  })
  const output = await app.collect()
  assert.deepEqual(app.calls.map(c => c.ak), ['FAKE_AK_a'])
  assert.equal(output.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'onetwo')
  assert.equal(f.state.store.activeId, 'b')
})
