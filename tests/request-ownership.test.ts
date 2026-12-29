/** All transports below are local instrumented doubles. Count paid dispatches,
 * not just successful completions, including the negotiation/POST boundary. */
import assert from 'node:assert/strict'
import { LlmRuntime, createUserMessage } from '@deepseek-ai/dsh-llm'
import { afterEach, test, vi } from 'vitest'
import { createCodeArtsAdapter, PROVIDER_ID } from '../src/adapter.ts'
import { accountIdentityKey } from '../src/accounts.ts'
import { candidateCatalogReader, type CandidateCatalog } from '../src/candidate-catalog.ts'
import { CURRENT_USER_PATH, GatewayError, MadaoClient, MODELS_PATH, TENANT_SETTINGS_PATH } from '../src/gateway.ts'
import { createAccountPool } from '../src/pool.ts'
import type { CodeArtsModel } from '../src/request-plan.ts'

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

const gateway = 'https://test.invalid'
const id = 'enterprise-A'
const model: CodeArtsModel & { name: string } = {
  id, name: 'Standalone', catalogSource: 'enterprise', declaredBudget: true, context: 262144,
  maxOutput: 8192, supportsImages: true, strengths: ['medium', 'high'],
}
const key = (id: string) => ({ ak: id, sk: 'test-only', securityToken: 'test-only' })
const options = { provider: PROVIDER_ID, model: id, messages: [] }
const withImage = { ...options, messages: [{ role: 'user', content: [{ type: 'image', attachment: { bytes: 3 } }] }], reasoningEffort: 'high' }
const quota = () => new GatewayError('模拟余额不足', { status: 402, code: 'ACCOUNT_QUOTA_EXHAUSTED' })

function fixture(members: string[]) {
  const attempts: unknown[] = []
  const inspected: string[] = []
  const sentContent: unknown[] = []
  const store = {
    activeId: 'A', accounts: ['A', 'B', 'C'].map(id => ({ id, ...key(id), identityKey: id })),
    routing: { accountAutoSwitchEnabled: true, accountPoolIds: members },
  }
  const state = {
    gateway, sourceModel: { ...model } as CodeArtsModel | undefined, source: 'gateway',
    owner: { accountId: 'A', scope: 'A', gateway, tenant: 'tenant-1' }, ownerMissing: false,
    proof: { gateway, tenant: 'tenant-1', principal: 'B', models: [{ ...model }] } as CandidateCatalog | undefined,
    onInspect: async () => {},
    beforeSend: async () => {},
    partial: false,
  }
  const pool = createAccountPool({
    hasEnvironment: () => false, settings: () => ({}), store: () => store,
    owner: () => state.ownerMissing ? undefined : state.owner,
    resolveDefault: async () => assert.fail('must not fall through to default credentials'),
    resolveAccount: async account => ({ accountId: account.id, key: key(account.id) }),
    inspect: async credentials => {
      inspected.push(credentials.ak)
      await state.onInspect()
      return state.proof
    },
  })
  const adapter = createCodeArtsAdapter({
    accountPool: pool, gateway: () => state.gateway,
    catalog: { scope: 'A', get source() { return state.source }, find: () => state.sourceModel },
    attachments: () => ({ readImageRequest: async () => ({ data: Buffer.from('png'), mediaType: 'image/png' }) }),
    createClient: credentials => Object.assign(new MadaoClient({ credentials, gateway, fetch: () => assert.fail('unexpected network') }), {
      heartbeat: async () => true,
      async *streamChat(request) {
        if (credentials.ak !== 'A') await state.beforeSend()
        request.onDispatch()
        attempts.push([credentials.ak, request.model, request.maxTokens, request.reasoningEffort])
        sentContent.push(request.messages[0]?.content)
        if (credentials.ak === 'A') {
          if (state.partial) yield { text: 'partial' }
          throw quota()
        }
        yield { text: 'ok', finish: 'stop' }
      },
    }),
  })
  return { state, attempts, inspected, store, sentContent, adapter, pool, prepare: () => adapter.prepareCall(PROVIDER_ID, id) }
}

async function finish(stream: AsyncIterable<any>) {
  let reason
  for await (const chunk of stream) {
    if (chunk.type === 'finish') { assert.equal(reason, undefined); reason = chunk.reason }
  }
  assert.ok(reason)
  return reason
}

for (const members of [['B'], ['A', 'B']]) {
  const primary = members.includes('A')
  test.each([
    'unknown', 'missing', 'tenant', 'principal', 'gateway', 'source', 'context', 'output',
    'images', 'effort', 'budget', 'readFailure', 'cache', 'fallback', 'unknownSource',
  ])(`unverified ${primary ? 'retry' : 'first selection'} is never sent (%s)`, async defect => {
    const { state, attempts, prepare } = fixture(members)
    const proof = state.proof!
    const candidate = proof.models[0]
    switch (defect) {
      case 'unknown': state.proof = undefined; break
      case 'missing': candidate.id = 'different-id'; break
      case 'tenant': proof.tenant = 'different-tenant'; break
      case 'principal': proof.principal = 'C'; break
      case 'gateway': proof.gateway = 'https://other.invalid'; break
      case 'source': candidate.catalogSource = 'builtin'; break
      case 'context': candidate.context = 131072; break
      case 'output': candidate.maxOutput = 4096; break
      case 'images': candidate.supportsImages = false; break
      case 'effort': candidate.strengths = ['medium']; break
      case 'budget': candidate.declaredBudget = false; break
      case 'readFailure': state.onInspect = async () => { throw new Error('private diagnostic') }; break
      case 'fallback': case 'cache': state.source = defect; break
      case 'unknownSource': state.sourceModel = undefined; break
    }
    const result = await finish((await prepare()).stream(withImage))
    assert.equal(result.kind, 'error')
    assert.doesNotMatch(result.failure.message, /private diagnostic/)
    assert.deepEqual(attempts, primary ? [['A', id, defect === 'unknownSource' ? undefined : 8192, 'high']] : [])
    if (primary) {
      assert.equal(result.failure.status, 402)
      assert.equal(result.failure.code, 'QUOTA')
      assert.equal(result.failure.providerCode, 'ACCOUNT_QUOTA_EXHAUSTED')
      assert.match(result.failure.message, /模拟余额不足/)
      assert.match(result.failure.message, /已跳过/)
    }
  })

  test(`verified ${primary ? 'retry' : 'first selection'} uses the same route and only the requested capabilities`, async () => {
    const { state, attempts, inspected, prepare } = fixture(members)
    Object.assign(state.proof!.models[0], { supportsImages: false, maxOutput: 4096, strengths: ['medium'] })
    const result = await finish((await prepare()).stream({ ...options, maxTokens: 4096 }))
    assert.equal(result.kind, 'stop')
    assert.deepEqual(attempts, members.map(account => [account, id, 4096, 'medium']))
    assert.deepEqual(inspected, ['B'])
  })
}

test.each(['before', 'reading', 'rotated', 'removed', 'disabled', 'negotiating', 'gatewayChanged', 'cancelled', 'partial'])(
  'the original opt-in can only narrow up to the chat POST (%s)', async when => {
    const { state, attempts, inspected, prepare, store, pool } = fixture(['A', 'B'])
    const controller = new AbortController()
    const call = await prepare()
    const revoke = () => { store.routing.accountPoolIds = ['A', 'C'] }
    if (when === 'before') revoke()
    if (when === 'partial') state.partial = true
    state.onInspect = async () => {
      if (when === 'reading') revoke()
      if (when === 'rotated') store.accounts[1].sk = 'replaced'
      if (when === 'removed') store.accounts.splice(1, 1)
      if (when === 'disabled') store.routing.accountAutoSwitchEnabled = false
      if (when === 'cancelled') controller.abort()
    }
    state.beforeSend = async () => {
      if (when === 'negotiating') revoke()
      if (when === 'gatewayChanged') state.gateway = 'https://other.invalid'
    }
    const result = await finish(call.stream({ ...options, signal: controller.signal }))
    assert.equal(result.kind, when === 'cancelled' ? 'aborted' : 'error')
    assert.deepEqual(attempts, [['A', id, 8192, 'medium']])
    assert.deepEqual(inspected, when === 'before' || when === 'partial' ? [] : ['B'])
    assert.equal(pool.lastSwitch, null)
    if (when !== 'cancelled') assert.equal(result.failure.status, 402)
  })

test.each(['owner', 'scope', 'gateway', 'images', 'effort', 'output', 'credential'])(
  'even the preferred account must match the original contract (%s)', async defect => {
    const { state, prepare, attempts, store } = fixture(['A', 'B'])
    if (defect === 'owner') state.owner.accountId = 'B'
    if (defect === 'scope') state.owner.scope = 'B'
    const call = await prepare()
    if (defect === 'gateway') state.gateway = 'https://other.invalid'
    if (defect === 'images') state.sourceModel!.supportsImages = false
    if (defect === 'effort') state.sourceModel!.strengths = ['medium']
    if (defect === 'output') state.sourceModel!.maxOutput = 2048
    if (defect === 'credential') {
      store.accounts[0].sk = 'changed'
    }
    assert.equal((await finish(call.stream(withImage))).kind, 'error')
    assert.deepEqual(attempts, [])
  })

test('a later preference cannot add an account or redirect an already prepared request', async () => {
  const { store, attempts, prepare } = fixture(['A'])
  const call = await prepare()
  store.activeId = 'B'
  store.routing.accountPoolIds.push('B')
  assert.equal((await finish(call.stream(options))).kind, 'error')
  assert.deepEqual(attempts, [['A', id, 8192, 'medium']])
})

test('candidate discovery shares only concurrent reads of the same principal and gateway', async () => {
  vi.stubGlobal('fetch', () => assert.fail('unexpected network'))
  const principals: string[] = []
  vi.spyOn(MadaoClient.prototype, 'getJson').mockImplementation(async function (this: any, path: string) {
    if (path === CURRENT_USER_PATH) {
      principals.push(this.credentials.ak)
      return { domain_id: 'tenant-1', user_id: this.credentials.ak }
    }
    if (path === MODELS_PATH) return { builtinModels: [
      { model_id: 'builtin', context_window: 262144, max_tokens: 8192 },
      { model_id: 'glm-5.3' }, // static budget fallback
    ] }
    if (path === TENANT_SETTINGS_PATH) return { third_party_model_enabled: true }
    return { list: [{ service_name: id, context_window: 262144, max_tokens: 8192 }] }
  })
  vi.spyOn(MadaoClient.prototype, 'postJson').mockResolvedValue({ variants: {} })
  const inspect = candidateCatalogReader()
  const [a, b] = await Promise.all([
    inspect(key('B'), gateway), inspect(key('B'), gateway), inspect(key('C'), gateway),
    inspect(key('B'), 'https://other.invalid'), inspect({ ...key('B'), sk: 'changed' }, gateway),
  ])
  assert.equal(a, b)
  assert.equal(a?.principal, accountIdentityKey({ domainId: 'tenant-1', userId: 'B' }))
  assert.deepEqual(a?.models.map(m => [m.id, m.catalogSource, m.declaredBudget]),
    [[id, 'enterprise', true], ['builtin', 'builtin', true], ['glm-5.3', 'builtin', false]])
  await inspect(key('B'), gateway)
  assert.deepEqual(principals, ['B', 'C', 'B', 'B', 'B'])
})

test.each([true, false])('an explicit unknown ID without owner metadata stays on its original account (selected=%s)', async selected => {
  const { state, attempts, prepare, inspected } = fixture(selected ? ['A', 'B'] : ['B'])
  state.ownerMissing = true
  state.sourceModel = undefined
  const reason = await finish((await prepare()).stream(options))
  assert.equal(reason.kind, 'error')
  assert.deepEqual(inspected, [])
  assert.deepEqual(attempts, selected ? [['A', id, undefined, undefined]] : [])
})

test('replacement of a default authorization revokes a prepared call even for the same principal', async () => {
  let revision = 'old'
  let sent = 0
  const pool = createAccountPool({
    hasEnvironment: () => true, store: () => assert.fail(), settings: () => ({}),
    defaultRevision: () => revision, scopeOf: () => 'shared-principal',
    resolveDefault: async () => ({ key: key(revision) }), resolveAccount: async () => assert.fail(),
  })
  const adapter = createCodeArtsAdapter({
    accountPool: pool, catalog: { scope: 'shared-principal', find: () => model },
    createClient: () => ({ async *streamChat() { sent++; yield { text: 'ok', finish: 'stop' } } }),
  })
  const call = await adapter.prepareCall(PROVIDER_ID, id)
  revision = 'new'
  assert.equal((await finish(call.stream(options))).kind, 'error')
  assert.equal(sent, 0)
  assert.equal((await finish(adapter.stream(options))).kind, 'stop')
  assert.equal(sent, 1)
})

test.each(['retained', 'offloaded', 'supported'])('a real Host image block is checked after projection (%s)', async variant => {
  const { adapter, attempts, sentContent, state } = fixture(['B'])
  state.proof!.models[0].supportsImages = variant === 'supported'
  const ctx = {
    events: { dispatch: () => [] }, logger: { warn() {} }, get() {},
    waterfall: (_service, _event, _options, next) => next(),
    effect(fn) {
      const result = fn()
      if (!result?.next) return result
      const cleanup = result.next().value
      return () => { cleanup?.(); result.return?.() }
    },
  }
  const llm = Object.assign(Object.create(LlmRuntime.prototype), {
    ctx, adapters: new Map(), directory: new Map(), discoveries: new Map(),
  })
  const dispose = llm.registerAdapter([PROVIDER_ID], adapter)
  try {
    const call = await llm.prepareCall({ provider: PROVIDER_ID, model: id })
    const image = { attachmentId: 'sha256:' + 'a'.repeat(64), mediaType: 'image/png', width: 1, height: 1, bytes: 3 }
    const messages = [createUserMessage({ source: { kind: 'user' }, content: [
      { type: 'text', text: 'image' },
      { type: 'image', attachment: image as any, ...(variant === 'offloaded' ? { offloaded: true as const } : {}) },
    ] })]
    const result = await finish(call.stream({ ...call.config, messages }))
    if (variant === 'retained') {
      assert.equal(result.kind, 'error')
      assert.deepEqual(attempts, [])
    } else {
      assert.equal(result.kind, 'stop')
      assert.deepEqual(attempts, [['B', id, 8192, 'medium']])
      if (variant === 'supported') assert.match(JSON.stringify(sentContent[0]), /image_url/)
      else assert.equal(typeof sentContent[0], 'string')
    }
  } finally { dispose() }
})
