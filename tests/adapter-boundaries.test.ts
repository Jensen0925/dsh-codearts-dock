import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { test, vi } from 'vitest'
import { createCodeArtsAdapter, PROVIDER_ID } from '../src/adapter.ts'
import { Catalog } from '../src/catalog.ts'
import { GatewayError, MadaoClient } from '../src/gateway.ts'
import { parseStreamEvent } from '../src/protocol/sse.ts'

const credentials = { ak: 'TEST_BOUNDARY_AK', sk: 'TEST_BOUNDARY_SK', securityToken: 'TEST_BOUNDARY_TOKEN' }
const catalog = { models: () => [], find: () => undefined }
const options = { provider: PROVIDER_ID, model: 'offline-model', messages: [] }
const deferred = () => {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}
const collect = async (adapter: any, extra: Record<string, unknown> = {}) => {
  const chunks: any[] = []
  for await (const chunk of adapter.stream({ ...options, ...extra })) chunks.push(chunk)
  return chunks
}
const withClient = (client: any) => createCodeArtsAdapter({
  credentials: { resolve: async () => ({ key: credentials }) }, catalog, createClient: () => client,
})

test.each([
  { strengths: ['off', 'high'], preferred: 'off', allowOff: false, ids: ['high'], expected: 'high' },
  { strengths: ['none', 'off'], preferred: 'off', allowOff: false, ids: [], expected: undefined },
  { strengths: ['turbo'], preferred: 'turbo', allowOff: false, ids: ['turbo'], expected: 'turbo' },
  { strengths: ['turbo', 'high', 'low', 'turbo'], preferred: 'turbo', allowOff: true, ids: ['off', 'low', 'high', 'turbo'], expected: 'turbo' },
  { strengths: ['none', 'high'], preferred: 'none', allowOff: true, ids: ['off', 'high'], expected: 'off' },
  { strengths: ['high', 'max'], preferred: 'max', allowOff: true, ids: ['off', 'high', 'max'], expected: 'max' },
])('reasoning defaults and dispatch agree for $strengths with allowOff=$allowOff', async ({ strengths, preferred, allowOff, ids, expected }) => {
  const catalog = new Catalog()
  catalog.current = [{ id: options.model, name: options.model, context: 131072, maxOutput: 8192, strengths, supportsImages: false }]
  catalog.configure({ overrides: { [options.model]: { allowOff, defaultStrength: preferred } } })
  const sent: (string | undefined)[] = []
  const adapter = createCodeArtsAdapter({
    credentials: { resolve: async () => ({ key: credentials }) }, catalog,
    createClient: () => ({ heartbeat: async () => true, streamChat: async function* (request) {
      sent.push(request.reasoningEffort)
      yield { text: 'ok', finish: 'stop' }
    } }),
  })
  const resolved: any = await adapter.resolveModel(PROVIDER_ID, options.model)
  assert.deepEqual(resolved.reasoning?.efforts.map(effort => effort.id) ?? [], ids)
  assert.equal(resolved.reasoning?.defaultEffort, expected)
  if (!ids.length) assert.equal('reasoning' in resolved, false)
  await collect(adapter)
  for (const reasoningEffort of ids) await collect(adapter, { reasoningEffort })
  if (!allowOff) {
    for (const reasoningEffort of ['off', 'none']) {
      const chunks = await collect(adapter, { reasoningEffort })
      assert.equal(chunks.at(-1).reason.failure?.code, 'INVALID_REQUEST')
    }
  }
  assert.deepEqual(sent, [expected, ...ids])
})

test('interleaved reasoning and visible text keep their order and independent block contents', async () => {
  const chunks = await collect(withClient({ heartbeat: async () => true, streamChat: async function* () {
    yield { reasoning: 'first', text: 'one' }
    yield { text: '!' }
    yield { reasoning: 'second' }
    yield { text: 'two' }
    yield { reasoning: 'third', finish: 'stop' }
  } }))
  assert.deepEqual(chunks.filter(chunk => chunk.type === 'block-end').map(chunk => [chunk.index, chunk.block.type, chunk.block.text]), [
    [0, 'reasoning', 'first'], [1, 'text', 'one!'], [2, 'reasoning', 'second'], [3, 'text', 'two'], [4, 'reasoning', 'third'],
  ])
  assert.equal(chunks.at(-1).reason.kind, 'stop')
})

test('invalid or duplicate tool IDs cannot produce successful ambiguous tool calls', async () => {
  const fn = { name: 'lookup', arguments: '{}' }
  for (const toolCalls of [
    ...[42, false, {}, '  '].map(id => [{ id, index: 0, function: fn }]),
    [{ id: 'same', index: 0, function: fn }, { id: 'same', index: 1, function: fn }],
    [{ index: 0, function: fn }, { index: 1, id: 'tool-0', function: fn }],
  ]) {
    const chunks = await collect(withClient({ heartbeat: async () => true, streamChat: async function* () {
      yield { toolCalls, finish: 'tool_calls' }
    } }))
    assert.equal(chunks.at(-1).reason.failure?.code, 'INVALID_RESPONSE', JSON.stringify(toolCalls))
    assert.ok(chunks.filter(chunk => chunk.type === 'block-end').length < toolCalls.length)
  }
})

test('AI SDK completion reasons cannot silently turn errors and missing calls into stops', async () => {
  for (const finish of ['tool-calls', 'error']) {
    const chunks = await collect(withClient({ heartbeat: async () => true, streamChat: async function* () {
      yield { text: 'partial', finish }
    } }))
    assert.equal(chunks.at(-1).reason.failure?.code, 'INVALID_RESPONSE')
  }
})

test('consuming through the finish chunk releases the session without an extra iterator pull', async () => {
  const heartbeats: string[] = []
  const iterator = withClient({
    heartbeat: async (status: string) => { heartbeats.push(status) },
    streamChat: async function* () { yield { finish: 'stop' } },
  }).stream(options)
  try {
    assert.equal((await iterator.next()).value.type, 'finish')
    await new Promise(setImmediate)
    assert.deepEqual(heartbeats, ['busy', 'idle'])
  } finally { await iterator.return() }
})

test('missing image references and empty image reads preserve an unreadable attachment note', async () => {
  let sent: any
  const adapter = createCodeArtsAdapter({
    credentials: { resolve: async () => ({ key: credentials }) }, catalog,
    attachments: { readImageRequest: async () => ({ mediaType: 'image/png', data: Buffer.alloc(0) }) },
    createClient: () => ({ heartbeat: async () => true, streamChat: async function* (request) { sent = request; yield { finish: 'stop' } } }),
  })
  await collect(adapter, { messages: [{ role: 'user', content: [
    { type: 'image' }, { type: 'image', attachment: { mediaType: 'image/png' } },
  ] }] })
  assert.equal(sent.messages[0].content, '（图片附件无法读取，请重新上传。）'.repeat(2))
})

test('provider retry budget can outlast the gateway one-minute throttle window', () => {
  const policy = withClient({}).providerRetryPolicy()
  let minimumWaitMs = 0
  for (let retry = 0; retry < policy.maxRetries; retry++) {
    const delayMs = Math.min(policy.initialDelayMs * 2 ** retry, policy.maxDelayMs)
    minimumWaitMs += delayMs * (1 - policy.jitterRatio)
  }
  assert.ok(policy.retryableCodes.includes('RATE_LIMITED'))
  assert.ok(minimumWaitMs > 60_000, `worst-case backoff was only ${minimumWaitMs}ms`)
})

test('HTTP business codes do not override retry policy, while provider facts remain available', async () => {
  for (const [status, providerCode, expectedCode] of [
    [429, 'rate_limit_exceeded', 'RATE_LIMITED'],
    [503, 'service_unavailable', 'PROVIDER_ERROR'],
    [400, 'REQUEST_FAILED', 'INVALID_REQUEST'],
    [413, 'PROVIDER_ERROR', 'INVALID_REQUEST'],
    [422, 'RATE_LIMITED', 'INVALID_REQUEST'],
    [503, 'INVALID_RESPONSE', 'PROVIDER_ERROR'],
    [429, 'INVALID_MODEL_CONTEXT', 'RATE_LIMITED'],
    [400, 'context_length_exceeded', 'CONTEXT_WINDOW_EXCEEDED'],
  ] as const) {
    const client = new MadaoClient({ credentials,
      fetch: async () => new Response(JSON.stringify({ error: { code: providerCode, type: 'offline_error', message: 'Offline rejection' } }), { status }),
    })
    Object.assign(client, { sessionKey: { keyId: 'offline', key: Buffer.alloc(16), expiresAt: Date.now() + 3600000 }, heartbeat: async () => true })
    const adapter = withClient(client)
    const chunks = await collect(adapter)
    const failure = chunks.at(-1).reason.failure
    assert.equal(failure.code, expectedCode, `${status}/${providerCode}`)
    assert.equal(failure.providerCode, providerCode)
    assert.equal(failure.providerType, 'offline_error')
    assert.equal(failure.status, status)
    assert.equal(adapter.providerRetryPolicy().retryableCodes.includes(failure.code), status === 429 || status >= 500)
  }
})

test('non-retryable invalid responses cannot inherit a retryable-looking provider code', async () => {
  const adapter = withClient({ heartbeat: async () => true, streamChat: async function* () {
    throw new GatewayError('Malformed upstream reply', { code: 'REQUEST_FAILED', retryable: false })
  } })
  const failure = (await collect(adapter)).at(-1).reason.failure
  assert.equal(failure.code, 'INVALID_RESPONSE')
  assert.equal(failure.providerCode, 'REQUEST_FAILED')
  assert.equal(adapter.providerRetryPolicy().retryableCodes.includes(failure.code), false)
})

test('in-band errors retry only explicit throttling and temporary service failures', async () => {
  for (const [code, type, expectedCode, retryable] of [
    ['rate_limit_exceeded', 'invalid_request_error', 'RATE_LIMITED', true],
    ['RATE_LIMITED', undefined, 'RATE_LIMITED', true],
    ['service_unavailable', undefined, 'PROVIDER_ERROR', true],
    ['model_overloaded', undefined, 'PROVIDER_ERROR', true],
    [undefined, 'server_error', 'PROVIDER_ERROR', true],
    ['BUSINESS_DENIED', undefined, 'BUSINESS_DENIED', false],
    ['insufficient_quota', 'rate_limit_error', 'insufficient_quota', false],
    ['context_length_exceeded', undefined, 'CONTEXT_WINDOW_EXCEEDED', false],
  ] as const) {
    const client = new MadaoClient({ credentials,
      fetch: async () => new Response(`data: ${JSON.stringify({ error: { code, type, message: 'Offline in-band rejection' } })}\n\n`),
    })
    Object.assign(client, { sessionKey: { keyId: 'offline', key: Buffer.alloc(16), expiresAt: Date.now() + 3600000 }, heartbeat: async () => true })
    const adapter = withClient(client)
    const failure = (await collect(adapter)).at(-1).reason.failure
    assert.equal(failure.code, expectedCode, `${code}/${type}`)
    assert.equal(failure.providerCode, code)
    assert.equal(failure.providerType, type)
    assert.equal(adapter.providerRetryPolicy().retryableCodes.includes(failure.code), retryable)
  }
})

test('complete message tool calls without stream indexes remain distinct through assembly', async () => {
  const event = parseStreamEvent(JSON.stringify({ choices: [{ message: { tool_calls: [
    { id: 'call_one', function: { name: 'one', arguments: '{"first":1}' } },
    { id: 'call_two', function: { name: 'two', arguments: '{"second":2}' } },
  ] }, finish_reason: 'tool_calls' }] }))
  const adapter = withClient({ heartbeat: async () => true, streamChat: async function* () { yield event } })
  const chunks = await collect(adapter)
  assert.deepEqual(chunks.filter(chunk => chunk.type === 'block-end').map(chunk => chunk.block), [
    { type: 'tool-call', id: 'call_one', name: 'one', arguments: '{"first":1}' },
    { type: 'tool-call', id: 'call_two', name: 'two', arguments: '{"second":2}' },
  ])
  assert.equal(chunks.at(-1).reason.kind, 'tool-calls')
})

test('tool IDs associate missing-index deltas even when calls arrive in a different order', async () => {
  const adapter = withClient({ heartbeat: async () => true, streamChat: async function* () {
    yield { toolCalls: [
      { id: 'call_one', function: { name: 'one', arguments: '{"value":' } },
      { id: 'call_two', function: { name: 'two', arguments: '{"value":' } },
    ] }
    yield { toolCalls: [
      { id: 'call_two', function: { arguments: '2}' } },
      { id: 'call_one', function: { arguments: '1}' } },
    ] }
    yield { finish: 'tool_calls' }
  } })
  const chunks = await collect(adapter)
  assert.deepEqual(chunks.filter(chunk => chunk.type === 'block-end').map(chunk => [chunk.block.id, chunk.block.arguments]), [
    ['call_one', '{"value":1}'], ['call_two', '{"value":2}'],
  ])
})

test('ambiguous or invalid tool-call indexes fail explicitly instead of merging different calls', async () => {
  for (const invalid of [
    { toolCalls: [{ index: -1, id: 'wrong_index', function: { name: 'bad' } }] },
    { toolCalls: [{ function: { arguments: 'ambiguous' } }] },
  ]) {
    const adapter = withClient({ heartbeat: async () => true, streamChat: async function* () {
      yield { toolCalls: [
        { index: 0, id: 'call_one', function: { name: 'one', arguments: '{}' } },
        { index: 1, id: 'call_two', function: { name: 'two', arguments: '{}' } },
      ] }
      yield invalid
    } })
    const chunks = await collect(adapter)
    assert.equal(chunks.at(-1).reason.kind, 'error')
    assert.equal(chunks.at(-1).reason.failure.code, 'INVALID_RESPONSE')
    assert.deepEqual(chunks.filter(chunk => chunk.type === 'block-end').map(chunk => chunk.block.arguments), ['{}', '{}'])
  }
})

test('an array masquerading as a full-message tool call remains invalid after SSE parsing', async () => {
  const event = parseStreamEvent('{"choices":[{"message":{"tool_calls":[[]]},"finish_reason":"tool_calls"}]}')
  const adapter = withClient({ heartbeat: async () => true, streamChat: async function* () { yield event } })
  const chunks = await collect(adapter)
  assert.equal(chunks.at(-1).reason.kind, 'error')
  assert.equal(chunks.at(-1).reason.failure.code, 'INVALID_RESPONSE')
  assert.equal(chunks.some(chunk => chunk.type === 'block-start'), false)
})

test('a shared session remains busy until the final stream succeeds, fails or is cancelled', async () => {
  for (const ending of ['success', 'failure', 'cancel']) {
    const firstGate = deferred(), secondGate = deferred(), started = deferred()
    const controller = new AbortController()
    const heartbeats: string[] = []
    let streams = 0
    const adapter = withClient({
      heartbeat: async (state: string) => { heartbeats.push(state) },
      streamChat: async function* () {
        const stream = ++streams
        if (streams === 2) started.resolve()
        await (stream === 1 ? firstGate.promise : secondGate.promise)
        if (stream === 2 && ending === 'failure') throw new Error('Second stream failed')
        yield { text: 'completed', finish: 'stop' }
      },
    })
    const first = collect(adapter)
    const second = collect(adapter, { signal: controller.signal })
    await started.promise
    assert.deepEqual(heartbeats, ['busy'])
    firstGate.resolve()
    await first
    await new Promise(setImmediate)
    assert.deepEqual(heartbeats, ['busy'], `first stream must not release the ${ending} stream's slot`)
    if (ending === 'cancel') controller.abort()
    secondGate.resolve()
    const secondChunks = await second
    await new Promise(setImmediate)
    assert.deepEqual(heartbeats, ['busy', 'idle'])
    assert.equal(secondChunks.at(-1).reason.kind, ending === 'success' ? 'stop' : ending === 'failure' ? 'error' : 'aborted')
  }
})

test('a queued idle heartbeat is discarded when a new stream starts before busy finishes', async () => {
  const busyGate = deferred(), firstGate = deferred(), secondGate = deferred(), firstStarted = deferred(), secondStarted = deferred()
  const heartbeats: string[] = []
  let streams = 0, busyCalls = 0
  const adapter = withClient({
    heartbeat: async (state: string) => {
      heartbeats.push(state)
      if (state === 'busy' && ++busyCalls === 1) await busyGate.promise
    },
    streamChat: async function* () {
      const stream = ++streams
      if (stream === 1) firstStarted.resolve()
      else secondStarted.resolve()
      await (stream === 1 ? firstGate.promise : secondGate.promise)
      yield { finish: 'stop' }
    },
  })
  const first = collect(adapter)
  await firstStarted.promise
  firstGate.resolve()
  await first
  const second = collect(adapter)
  await secondStarted.promise
  assert.deepEqual(heartbeats, ['busy'], 'a delayed heartbeat must not block the next model request')
  busyGate.resolve()
  await new Promise(setImmediate)
  assert.equal(heartbeats.includes('idle'), false, 'stale idle is skipped while another stream remains active')
  secondGate.resolve()
  await second
  await new Promise(setImmediate)
  assert.equal(heartbeats.at(-1), 'idle')
  assert.equal(heartbeats.filter(state => state === 'idle').length, 1)
})

test('A to B to A credential changes share heartbeat ownership across recreated clients', async () => {
  const gates = [deferred(), deferred(), deferred()]
  const started = deferred()
  const heartbeats: Array<{ session: string; state: string }> = []
  let resolutions = 0, streams = 0, clients = 0
  const adapter = createCodeArtsAdapter({
    credentials: { resolve: async () => {
      const ak = ['account-a', 'account-b', 'account-a'][resolutions++]
      return { key: { ...credentials, ak } }
    } }, catalog,
    createClient: (key: typeof credentials) => {
      clients++
      return {
        gateway: 'https://offline-heartbeat.example.test', defaultSessionId: key.ak,
        heartbeat: async (state: string) => { heartbeats.push({ session: key.ak, state }) },
        streamChat: async function* () {
          const index = streams++
          if (streams === 3) started.resolve()
          await gates[index].promise
          yield { finish: 'stop' }
        },
      }
    },
  })
  const pending = [collect(adapter), collect(adapter), collect(adapter)]
  await started.promise
  assert.equal(clients, 3, 'switching back to A constructs a new client while its old stream is still active')
  assert.deepEqual(heartbeats, [{ session: 'account-a', state: 'busy' }, { session: 'account-b', state: 'busy' }])
  gates[0].resolve()
  await pending[0]
  await new Promise(setImmediate)
  assert.equal(heartbeats.some(entry => entry.session === 'account-a' && entry.state === 'idle'), false)
  gates[1].resolve()
  await pending[1]
  await new Promise(setImmediate)
  assert.equal(heartbeats.filter(entry => entry.state === 'idle').length, 1)
  assert.equal(heartbeats.at(-1)?.session, 'account-b')
  gates[2].resolve()
  await pending[2]
  await new Promise(setImmediate)
  assert.deepEqual(heartbeats.at(-1), { session: 'account-a', state: 'idle' })
})

test('a damaged reply preserves displayed content and cannot fail over to another account', async () => {
  let switches = 0
  const client = new MadaoClient({ credentials,
    fetch: async () => new Response('data: {"choices":[{"delta":{"content":"preserved"}}]}\n\ndata: {"choices":MISSING}\n\ndata: [DONE]\n\n'),
  })
  Object.assign(client, { sessionKey: { keyId: 'offline', key: Buffer.alloc(16), expiresAt: Date.now() + 3600000 }, heartbeat: async () => true })
  const adapter = createCodeArtsAdapter({
    credentials: { resolve: async () => ({ key: credentials }) }, catalog, createClient: () => client,
    accountPool: { bind: () => ({ resolve: async () => ({ key: credentials }), next: async () => { switches++; return { key: credentials } }, recordFailure() {} }) },
  })
  const chunks = await collect(adapter)
  assert.deepEqual(chunks.filter(chunk => chunk.type === 'block-end').map(chunk => chunk.block.text), ['preserved'])
  assert.equal(chunks.at(-1).reason.kind, 'error')
  assert.equal(chunks.at(-1).reason.failure.code, 'INVALID_RESPONSE')
  assert.equal(switches, 0)
})

test.each(['credentials', 'attachment', 'stream'])('plugin disposal cancels an outstanding %s wait without a late idle heartbeat', async phase => {
  const owner = new AbortController(), started = deferred(), gate = deferred()
  const heartbeats: string[] = []
  const adapter = createCodeArtsAdapter({
    signal: owner.signal,
    credentials: { resolve: async () => {
      if (phase === 'credentials') { started.resolve(); await gate.promise }
      return { key: credentials }
    } }, catalog,
    attachments: { readImageRequest: async () => { started.resolve(); await gate.promise; return { mediaType: 'image/png', data: Buffer.of(1) } } },
    createClient: () => ({ heartbeat: async (state: string) => { heartbeats.push(state) }, streamChat: async function* () {
      started.resolve(); await gate.promise; yield { text: 'late', finish: 'stop' }
    } }),
  })
  const pending = collect(adapter, phase === 'attachment' ? { messages: [{ role: 'user', content: [{ type: 'image', attachment: { mediaType: 'image/png' } }] }] } : {})
  await started.promise
  owner.abort()
  const chunks = await pending
  assert.equal(chunks.at(-1).reason.kind, 'error')
  assert.equal(chunks.at(-1).reason.failure.code, 'PLUGIN_UNLOADED')
  assert.match(chunks.at(-1).reason.failure.message, /卸载/)
  assert.equal(chunks.filter(chunk => chunk.type === 'finish').length, 1)
  gate.resolve()
  await new Promise(setImmediate)
  assert.equal(heartbeats.includes('idle'), false)
  assert.equal(chunks.some(chunk => chunk.type === 'text-delta'), false)
})

test.each(['before_output', 'partial'])('a transport abort is recorded as a network failure at %s and only retries before output', async phase => {
  const reports: any[] = []
  let fail!: () => void
  const client = new MadaoClient({ credentials, fetch: async () => new Response(new ReadableStream({
    start(controller) {
      fail = () => controller.error(new DOMException('private transport detail', 'AbortError'))
      if (phase === 'partial') controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"reasoning_content":"part"}}]}\n\n'))
      else fail()
    },
  })) })
  Object.assign(client, { sessionKey: { keyId: 'offline', key: Buffer.alloc(16), expiresAt: Date.now() + 3600000 }, heartbeat: async () => true })
  const adapter = createCodeArtsAdapter({
    credentials: { resolve: async () => ({ key: credentials }) }, catalog, createClient: () => client,
    onError: (error, stage) => reports.push({ error, stage }),
  })
  const chunks: any[] = []
  for await (const chunk of adapter.stream(options)) {
    chunks.push(chunk)
    if (chunk.type === 'reasoning-delta') fail()
  }
  const { kind, failure } = chunks.at(-1).reason
  assert.equal(kind, 'error')
  assert.equal(failure.code, phase === 'partial' ? 'STREAM_CLOSED' : 'REQUEST_FAILED')
  assert.equal(adapter.providerRetryPolicy().retryableCodes.includes(failure.code), phase === 'before_output')
  assert.equal(chunks.filter(c => c.type === 'block-end').length, phase === 'partial' ? 1 : 0)
  assert.equal(reports.length, 1)
  assert.equal(reports[0].stage, phase)
  assert.match(reports[0].error.message, /网络/)
  assert.doesNotMatch(JSON.stringify(chunks), /private transport detail/)
})

test('a host timeout is distinct from a manual stop even with a custom reason', async () => {
  const caller = new AbortController()
  const chunks = await collect(withClient({ heartbeat: async () => true, streamChat: async function* () {
    caller.abort(new DOMException('private timeout detail', 'TimeoutError'))
    yield { text: 'too late' }
  } }), { signal: caller.signal })
  assert.equal(chunks.length, 1)
  assert.equal(chunks[0].reason.kind, 'error')
  assert.equal(chunks[0].reason.failure.code, 'TIMEOUT')
  assert.doesNotMatch(JSON.stringify(chunks), /private timeout detail/)
})

test.each(['timeout', 'stop'])('a Harness deadline preserves the first cause after partial output (%s)', async cause => {
  // Resolve the timeout primitive from the pinned LLM package even with isolated pnpm dependencies.
  const host = createRequire(import.meta.resolve('@deepseek-ai/dsh-llm'))
  const { deadline } = await import(pathToFileURL(host.resolve('@deepseek-ai/dsh-timeout')).href)
  const caller = new AbortController()
  const reports: unknown[] = []
  const adapter = createCodeArtsAdapter({
    credentials: { resolve: async () => ({ key: credentials }) }, catalog,
    onError: (error, phase) => reports.push({ error, phase }),
    createClient: () => ({ heartbeat: async () => true, streamChat: async function* () {
      yield { text: 'part' }
      if (cause === 'stop') caller.abort()
      vi.advanceTimersByTime(1000)
      yield { text: 'too late' }
    } }),
  })
  vi.useFakeTimers()
  try {
    const limit = deadline(caller.signal, 1000, 'SESSION_TITLE_TIMEOUT')
    try {
      const chunks = await collect(adapter, { signal: limit.signal })
      assert.deepEqual(chunks.map(chunk => chunk.type), ['block-start', 'text-delta', 'block-end', 'finish'])
      const { kind, failure } = chunks.at(-1).reason
      assert.equal(kind, cause === 'stop' ? 'aborted' : 'error')
      assert.equal(failure.code, cause === 'stop' ? 'ABORTED' : 'TIMEOUT')
      assert.deepEqual(reports, cause === 'stop' ? [] : [{ error: failure, phase: 'partial' }])
      assert.doesNotMatch(JSON.stringify(chunks), /SESSION_TITLE_TIMEOUT/)
    } finally { limit[Symbol.dispose]() }
  } finally { vi.useRealTimers() }
})

test('usage with no reply content preserves the Host retry code and before-output diagnostics', async () => {
  const client = new MadaoClient({
    credentials,
    fetch: async () => new Response('data: {"choices":[],"usage":{"prompt_tokens":15,"completion_tokens":0}}\n\n'),
  })
  Object.assign(client, { sessionKey: { keyId: 'offline', key: Buffer.alloc(16), expiresAt: Date.now() + 3600000 }, heartbeat: async () => true })
  const reports: string[] = []
  const adapter = createCodeArtsAdapter({
    credentials: { resolve: async () => ({ key: credentials }) }, catalog, createClient: () => client,
    onError: (_error, phase) => reports.push(phase),
  })
  const chunks = await collect(adapter)
  assert.deepEqual(chunks.map(chunk => chunk.type), ['usage', 'finish'])
  assert.equal(chunks[0].usage.outputTokens, 0)
  const code = chunks.at(-1).reason.failure.code
  assert.equal(code, 'REQUEST_FAILED')
  assert.ok(adapter.providerRetryPolicy().retryableCodes.includes(code))
  assert.deepEqual(reports, ['before_output'])
})

test.each(['credentials', 'before_output', 'partial'])('a Host deadline at %s reports one sanitized diagnostic', async stage => {
  const caller = new AbortController()
  const reports: any[] = []
  const timeout = () => caller.abort(new DOMException('private timeout detail', 'TimeoutError'))
  const adapter = createCodeArtsAdapter({
    credentials: { resolve: async () => {
      if (stage === 'credentials') timeout()
      return { key: credentials }
    } },
    catalog, onError: (error, phase) => reports.push({ error, phase }),
    createClient: () => ({ heartbeat: async () => true, streamChat: async function* () {
      if (stage === 'partial') yield { text: 'part' }
      timeout()
    } }),
  })
  const chunks = await collect(adapter, { signal: caller.signal })
  assert.equal(chunks.at(-1).reason.failure.code, 'TIMEOUT')
  assert.deepEqual(reports, [{ error: chunks.at(-1).reason.failure, phase: stage }])
  assert.doesNotMatch(JSON.stringify(reports), /private timeout detail/)
})

test('attachment limits apply across messages and report failure before dispatch', async () => {
  let dispatched = false, reads = 0
  const adapter = createCodeArtsAdapter({
    credentials: { resolve: async () => ({ key: credentials }) }, catalog,
    attachments: { readImageRequest: async () => { reads++; return { mediaType: 'image/png', data: Buffer.alloc(9 * 1024 * 1024) } } },
    createClient: () => ({ heartbeat: async () => true, streamChat: async function* () { dispatched = true; yield { finish: 'stop' } } }),
  })
  const chunks = await collect(adapter, { messages: [1, 2].map(() => ({ role: 'user', content: [{ type: 'image', attachment: { mediaType: 'image/png' } }] })) })
  assert.equal(reads, 2)
  assert.equal(dispatched, false)
  assert.equal(chunks.at(-1).reason.kind, 'error')
  assert.equal(chunks.at(-1).reason.failure.code, 'INVALID_REQUEST')
})

test('malformed tool parameters cannot be coerced into successful assistant output', async () => {
  for (const invalid of [{ name: { bad: true } }, { arguments: { bad: true } }]) {
    const adapter = withClient({ heartbeat: async () => true, streamChat: async function* () {
      yield { toolCalls: [{ index: 0, id: 'broken', function: invalid }], finish: 'tool_calls' }
    } })
    const chunks = await collect(adapter)
    assert.equal(chunks.at(-1).reason.kind, 'error')
    assert.equal(chunks.at(-1).reason.failure.code, 'INVALID_RESPONSE')
    assert.equal(chunks.some(chunk => chunk.type === 'tool-call-delta'), false)
  }
})

test('incomplete tool calls and tool_calls finish without calls fail closed', async () => {
  const invalidStreams = [
    async function* () { yield { toolCalls: [{ index: 0, id: 'missing-function' }], finish: 'tool_calls' } },
    async function* () { yield { toolCalls: [{ index: 0, id: 'missing-function', function: null }], finish: 'tool_calls' } },
    async function* () { yield { toolCalls: [{ index: 0, id: 'empty-function', function: {} }], finish: 'tool_calls' } },
    async function* () { yield { toolCalls: [{ index: 0, id: 'missing-name', function: { arguments: '{}' } }], finish: 'tool_calls' } },
    async function* () { yield { toolCalls: [{ index: 0, id: 'empty-name', function: { name: '  ', arguments: '{}' } }], finish: 'tool_calls' } },
    async function* () { yield { toolCalls: [{ index: 0, id: 'invalid-json', function: { name: 'tool', arguments: '{"broken":' } }], finish: 'tool_calls' } },
    ...['1', 'null', '[]'].map(argJson => async function* () {
      yield { toolCalls: [{ index: 0, id: `non-object-${argJson}`, function: { name: 'tool', arguments: argJson } }], finish: 'tool_calls' }
    }),
    async function* () { yield { toolCalls: [{ index: 0, id: 'prefix-only' }] }; yield { finish: 'tool_calls' } },
    async function* () { yield { finish: 'tool_calls' } },
  ]
  for (const streamChat of invalidStreams) {
    const chunks = await collect(withClient({ heartbeat: async () => true, streamChat }))
    assert.equal(chunks.at(-1).reason.kind, 'error')
    assert.equal(chunks.at(-1).reason.failure.code, 'INVALID_RESPONSE')
    assert.equal(chunks.some(chunk => chunk.type === 'finish' && chunk.reason.kind === 'tool-calls'), false)
    assert.equal(chunks.some(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call'), false,
      'an invalid or unfinished tool call must never become an authoritative Host block')
  }
})

test('index/id-only tool prefixes preserve association until complete name and arguments arrive', async () => {
  const chunks = await collect(withClient({ heartbeat: async () => true, streamChat: async function* () {
    yield { toolCalls: [{ index: 0, id: 'prefixed' }] }
    yield { toolCalls: [{ index: 0, function: { name: 'lookup', arguments: '{"key":' } }] }
    yield { toolCalls: [{ index: 0, function: { arguments: '"value"}' } }] }
    yield { finish: 'tool_calls' }
  } }))
  assert.equal(chunks.at(-1).reason.kind, 'tool-calls')
  assert.deepEqual(chunks.filter(chunk => chunk.type === 'block-end').map(chunk => chunk.block), [
    { type: 'tool-call', id: 'prefixed', name: 'lookup', arguments: '{"key":"value"}' },
  ])
})

test.each(['length', 'max_tokens', 'max-tokens'])('%s preserves token exhaustion with unfinished tool calls', async (finish) => {
  for (const call of [
    { index: 0, id: 'prefix-only' },
    { index: 0, id: 'name-only', function: { name: 'read' } },
    { index: 0, id: 'partial-json', function: { name: 'read', arguments: '{"path":"long' } },
  ]) {
    const chunks = await collect(withClient({ heartbeat: async () => true, streamChat: async function* () {
      yield { text: 'I will read it.' }
      yield { toolCalls: [call] }
      yield { finish }
      yield { usage: { inputTokens: 5, outputTokens: 10 } }
    } }))
    assert.deepEqual(chunks.at(-1).reason, { kind: 'max-tokens' })
    assert.equal(chunks.filter(chunk => chunk.type === 'finish').length, 1)
    assert.deepEqual(chunks.filter(chunk => chunk.type === 'usage').map(chunk => chunk.usage), [
      { inputTokens: 5, outputTokens: 10 },
    ])
    assert.deepEqual(chunks.filter(chunk => chunk.type === 'block-end').map(chunk => chunk.block), [
      { type: 'text', text: 'I will read it.' },
    ])
  }
})

test('cancellation between chunks of a single event stops buffered content and usage', async () => {
  const controller = new AbortController()
  const adapter = withClient({ heartbeat: async () => true, streamChat: async function* () {
    yield {
      reasoning: 'first', text: 'second',
      toolCalls: [{ id: 'one', function: { name: 'lookup', arguments: '{}' } }],
      usage: { inputTokens: 1, outputTokens: 1 }, finish: 'tool_calls', done: true,
    }
  } })
  const chunks: any[] = []
  for await (const chunk of adapter.stream({ ...options, signal: controller.signal })) {
    chunks.push(chunk)
    if (chunk.type === 'reasoning-delta') controller.abort()
  }
  assert.deepEqual(chunks.map(chunk => chunk.type), ['block-start', 'reasoning-delta', 'block-end', 'finish'])
  assert.equal(chunks.at(-1).reason.kind, 'aborted')
})
