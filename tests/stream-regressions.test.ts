/** Offline checks around cancellation, provider failures and streamed tool identities. */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { createCodeArtsAdapter, PROVIDER_ID, waitWithSignal } from '../src/adapter.ts'
import { GatewayError, MadaoClient } from '../src/gateway.ts'
import { readResponseText } from '../src/http-response.ts'
import { parseStreamEvent } from '../src/protocol/sse.ts'

const options = { provider: PROVIDER_ID, model: 'offline', messages: [] }
const credentials = { ak: 'offline', sk: 'offline', securityToken: 'offline' }
const data = (value: object) => 'data: ' + JSON.stringify(value) + '\n\n'
const text = data({ choices: [{ delta: { content: 'first' } }] })
const done = 'data: [DONE]\n\n'

function gateway(body: string | ReadableStream<Uint8Array>, status = 200) {
  const client = new MadaoClient({ credentials, fetch: async () => new Response(body, { status }) })
  return Object.assign(client, {
    sessionKey: { keyId: 'offline', key: Buffer.alloc(16), expiresAt: Date.now() + 3600000 },
    heartbeat: async () => true,
  })
}

function adapter(client: object) {
  return createCodeArtsAdapter({
    credentials: { resolve: async () => ({ key: credentials }) },
    catalog: { find: () => undefined }, createClient: () => client,
  })
}

async function collect(events: AsyncIterable<any>) {
  const chunks: any[] = []
  for await (const event of events) chunks.push(event)
  return chunks
}

test('explicit business failures and unsuccessful finishes cannot turn into successful completions', async () => {
  for (const failure of [
    data({ code: 200, status: ' FAILED ' }), data({ status: 'partial_success' }),
    data({ code: 403, message: 'rejected' }), data({ code: 'DENIED', error_code: 0 }),
    data({ type: 'abort' }), data({ type: 'finish-step', finishReason: 'ERROR' }),
    data({ choices: [{ finish_reason: 'cancelled' }] }), 'event: error\n\n',
  ]) {
    await assert.rejects(collect(gateway(text + failure + done).streamChat(options)), GatewayError, failure)
  }
  const valid = data({ status: 'SUCCESS', code: '200', choices: [{ delta: { content: 'ok' } }] })
  const extension = data({ type: 'gateway-metadata', code: 'progress' })
  const events = await collect(gateway(extension + valid + done).streamChat(options))
  assert.equal(events.find(event => event.text)?.text, 'ok')
})

test('gateway errors preserve declared routing scope over both HTTP and SSE', async () => {
  const error = { error: { scope: 'model', code: 'ACCOUNT_RATE_LIMITED', message: 'busy' } }
  for (const client of [gateway(JSON.stringify(error), 429), gateway(data(error))]) {
    await assert.rejects(collect(client.streamChat(options)), { scope: 'model', providerCode: 'ACCOUNT_RATE_LIMITED' })
  }
})

test('legacy data lines preserve earlier output when a later line is malformed', async () => {
  const chunks = await collect(adapter(gateway(text.trimEnd() + '\ndata: {broken\n\n' + done)).stream(options))
  assert.equal(chunks.find(chunk => chunk.type === 'text-delta')?.text, 'first')
  assert.equal(chunks.at(-1).reason.failure.code, 'INVALID_RESPONSE')
})

test('fragmented legacy function_call fields retain their name, arguments and finish', async () => {
  const body = data({ choices: [{ delta: { function_call: { name: 'read', arguments: '{"x":' } } }] })
    + data({ choices: [{ delta: { function_call: { arguments: '1}' } }, finish_reason: 'function_call' }] }) + done
  const chunks = await collect(adapter(gateway(body)).stream(options))
  assert.deepEqual(chunks.find(chunk => chunk.type === 'block-end')?.block,
    { type: 'tool-call', id: 'tool-0', name: 'read', arguments: '{"x":1}' })
  assert.equal(chunks.at(-1).reason.kind, 'tool-calls')
  for (const delta of [
    { function_call: [] },
    { function_call: { name: 'read' }, tool_calls: [{ index: 0 }] },
  ]) assert.throws(() => parseStreamEvent(JSON.stringify({ choices: [{ delta }] })), /无效/)
})

test('an id-only tool call does not take an explicit parallel index from the same delta', async () => {
  const chunks = await collect(adapter({ async *streamChat() {
    yield { toolCalls: [
      { id: 'a', function: { name: 'read', arguments: '{"x":' } },
      { index: 0, id: 'b', function: { name: 'write', arguments: '{"x":' } },
    ] }
    yield { toolCalls: [
      { index: 0, function: { arguments: '2}' } },
      { id: 'a', function: { arguments: '1}' } },
    ], finish: 'tool_calls' }
  } }).stream(options))
  assert.deepEqual(chunks.filter(chunk => chunk.type === 'block-end').map(chunk => chunk.block), [
    { type: 'tool-call', id: 'a', name: 'read', arguments: '{"x":1}' },
    { type: 'tool-call', id: 'b', name: 'write', arguments: '{"x":2}' },
  ])
  assert.equal(chunks.at(-1).reason.kind, 'tool-calls')
})

test('cancellation while consumption is paused releases the reader and the session before the next pull', async () => {
  const controller = new AbortController()
  let cancelled = false
  const beats: string[] = []
  const body = new ReadableStream<Uint8Array>({
    start(stream) { stream.enqueue(Buffer.from(text)) },
    cancel() { cancelled = true; return new Promise(() => {}) },
  })
  const client = Object.assign(gateway(body), { heartbeat: async (status: string) => { beats.push(status) } })
  const stream = adapter(client).stream({ ...options, signal: controller.signal })
  try {
    assert.equal((await stream.next()).value.type, 'block-start')
    controller.abort()
    await new Promise(setImmediate)
    assert.equal(cancelled, true)
    assert.equal(body.locked, false)
    assert.deepEqual(beats, ['busy', 'idle'])
    const chunks = await collect(stream)
    assert.equal(chunks.some(chunk => chunk.type === 'text-delta'), false)
    assert.equal(chunks.at(-1).reason.kind, 'aborted')
    assert.deepEqual(beats, ['busy', 'idle'])
  } finally { await stream.return(undefined) }
})

test('a settled value cannot win over a cancellation already observed by the waiter', async () => {
  await assert.rejects(waitWithSignal(Promise.resolve('stale'), AbortSignal.abort()), { name: 'AbortError' })
})

test('an unserializable chat body fails locally before requesting a session and is not retryable', async () => {
  let negotiations = 0
  const client = Object.assign(gateway(done), { ensureSessionKey: async () => { negotiations++; throw new Error('unexpected') } })
  await assert.rejects(collect(client.streamChat({ ...options, messages: [{ value: 1n }] })),
    { code: 'INVALID_REQUEST', retryable: false })
  assert.equal(negotiations, 0)
})

test('bounded response text strips the same UTF-8 BOM as fetch while counting its bytes', async () => {
  const response = () => new Response(ReadableStream.from([Buffer.of(0xef), Buffer.of(0xbb, 0xbf), Buffer.from('{}')]))
  assert.equal(await readResponseText(response(), 5), '{}')
  await assert.rejects(readResponseText(response(), 4), { code: 'RESPONSE_TOO_LARGE' })
})

test('a prepared request retains the model used for its context budget through lazy dispatch', async () => {
  const sent: string[] = []
  const instance = adapter({ async *streamChat(request) {
    sent.push(request.model)
    yield { text: 'ok', finish: 'stop' }
  } })
  await assert.rejects(instance.prepareCall(options.provider, options.model, AbortSignal.abort()), { name: 'AbortError' })
  const prepared = await instance.prepareCall(options.provider, options.model)
  const reused = { ...options }
  const stream = prepared.stream(reused)
  reused.model = 'different'
  await collect(stream)
  assert.deepEqual(sent, [options.model])
  assert.throws(() => prepared.stream(reused), { code: 'INVALID_REQUEST' })
})

test('a stop while closing a partial reply wins over a pending transport error', async () => {
  const controller = new AbortController()
  const stream = adapter({ async *streamChat() {
    yield { text: 'partial' }
    throw new Error('connection ended')
  } }).stream({ ...options, signal: controller.signal })
  const chunks: any[] = []
  for await (const chunk of stream) {
    chunks.push(chunk)
    if (chunk.type === 'block-end') controller.abort()
  }
  assert.equal(chunks.at(-1).reason.kind, 'aborted')
})

test('a catalog refresh during credential resolution cannot redirect an in-flight alias or raise its output cap', async () => {
  let current = { id: 'deployment-a', context: 131072, maxOutput: 1024, strengths: [] }
  const sent: Array<[string, number]> = []
  let reads = 0
  const instance = createCodeArtsAdapter({
    catalog: { resolveId: () => current.id, find: () => current },
    credentials: { resolve: async () => {
      reads++
      current = { ...current, id: 'deployment-b', maxOutput: 8192 }
      return { key: credentials }
    } },
    createClient: () => ({ async *streamChat(request) {
      sent.push([request.model, request.maxTokens])
      yield { text: 'ok', finish: 'stop' }
    } }),
  })
  const prepared = await instance.prepareCall(options.provider, options.model)
  await collect(instance.stream({ ...options, maxTokens: 65536 }))
  assert.deepEqual(sent, [['deployment-a', 1024]])
  await assert.rejects(collect(prepared.stream(options)), { code: 'INVALID_REQUEST' })
  for (const maxTokens of [-1, 0, 1.2, Number.NaN, Infinity, '32']) {
    await assert.rejects(collect(instance.stream({ ...options, maxTokens })), { code: 'INVALID_REQUEST' })
  }
  assert.equal(reads, 1)
  await collect(instance.stream({ ...options, maxTokens: 32 }))
  assert.deepEqual(sent.at(-1), ['deployment-b', 32])
})

test('prepared calls retain the tighter cap and require the original context on the same route', async () => {
  const original = { id: options.model, context: 262144, maxOutput: 1024, strengths: [] }
  let current: typeof original | undefined = original
  let reads = 0
  const sent: number[] = []
  const instance = createCodeArtsAdapter({
    catalog: { find: () => current },
    credentials: { resolve: async () => { reads++; return { key: credentials } } },
    createClient: () => ({ async *streamChat(request) {
      sent.push(request.maxTokens)
      yield { text: 'ok', finish: 'stop' }
    } }),
  })
  const call = await instance.prepareCall(options.provider, options.model)
  current = { ...original, maxOutput: 8192 }
  await collect(call.stream({ ...options, maxTokens: 65536 }))
  current = { ...original, maxOutput: 512 }
  await collect(call.stream(options))
  assert.deepEqual(sent, [1024, 512])
  current = { ...original, context: 131072 }
  await assert.rejects(collect(call.stream(options)), { code: 'INVALID_MODEL_CONTEXT' })
  current = undefined
  await assert.rejects(collect(call.stream(options)), (error: any) => {
    assert.equal(error.failure.code, 'INVALID_REQUEST')
    assert.equal(error.failure.status, 422)
    assert.ok(Object.isFrozen(error.failure))
    return true
  })
  assert.equal(reads, 2)
})

test('a lower context or output limit discovered while obtaining credentials is respected before sending', async () => {
  const original = { id: options.model, context: 262144, maxOutput: 1024, strengths: [] }
  let current: typeof original | undefined = original
  let update: typeof current | undefined = { ...original, maxOutput: 256 }
  const sent: number[] = []
  const instance = createCodeArtsAdapter({
    catalog: { find: () => current },
    credentials: { resolve: async () => { current = update; return { key: credentials } } },
    createClient: () => ({ async *streamChat(request) {
      sent.push(request.maxTokens)
      yield { text: 'ok', finish: 'stop' }
    } }),
  })
  await collect(instance.stream(options))
  update = { ...original, context: 32768 }
  assert.equal((await collect(instance.stream(options))).at(-1).reason.failure.code, 'INVALID_MODEL_CONTEXT')
  current = original
  update = undefined
  assert.equal((await collect(instance.stream(options))).at(-1).reason.failure.code, 'INVALID_REQUEST')
  assert.deepEqual(sent, [256])
})

test('malformed optional usage cannot replace valid counts with a fabricated zero usage', () => {
  for (const usage of [true, 1, 'invalid', []]) {
    for (const event of [{ choices: [], usage }, { type: 'finish', usage }]) {
      assert.equal(parseStreamEvent(JSON.stringify(event)).usage, undefined)
    }
  }
})

test('tool identifiers count towards the total completion byte limit', async () => {
  const client = Object.assign(gateway(data({ choices: [{ delta: {
    tool_calls: [{ index: 0, id: 'x'.repeat(30), function: { name: 'read', arguments: '{}' } }],
  }, finish_reason: 'tool_calls' }] }) + done), { maxCompletionBytes: 16 })
  await assert.rejects(collect(client.streamChat(options)), { code: 'INVALID_RESPONSE' })
})
