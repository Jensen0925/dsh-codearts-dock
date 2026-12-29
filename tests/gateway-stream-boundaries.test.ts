/** Offline boundary checks for the gateway's framing and stream cleanup. */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { createECDH } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { MadaoClient, GatewayError } from '../src/gateway.ts'
import { sm4GcmEncrypt } from '../src/protocol/sm4.ts'
import { chunkAad } from '../src/protocol/crypto.ts'

test.each(['requestTimeoutMs', 'streamIdleTimeoutMs', 'streamTimeoutMs'])('%s rejects timer overflow instead of expiring after one millisecond', field => {
  const credentials = { ak: 'TEST_AK', sk: 'TEST_SK', securityToken: 'TEST_TOKEN' }
  for (const value of [0, -1, NaN, Infinity, 2_147_483_648, Number.MAX_SAFE_INTEGER]) {
    assert.throws(() => new MadaoClient({ credentials, [field]: value }), RangeError)
  }
  assert.doesNotThrow(() => new MadaoClient({ credentials, [field]: 2_147_483_647 }))
})

test('all signed operations reject same-origin and cross-origin redirects without sending credentials or bodies to the target', async () => {
  let targetRequests = 0, status = 301, location = ''
  const target = createServer((_request, response) => { targetRequests++; response.end('{}') })
  const source = createServer((request, response) => {
    if (request.url === '/target') { targetRequests++; response.end('{}'); return }
    response.writeHead(status, { location }); response.end()
  })
  target.listen(0, '127.0.0.1'); source.listen(0, '127.0.0.1')
  await Promise.all([once(target, 'listening'), once(source, 'listening')])
  const root = (server: typeof source) => `http://127.0.0.1:${(server.address() as { port: number }).port}`
  try {
    for (status of [301, 302, 303, 307, 308]) {
      for (const destination of [source, target]) {
        location = root(destination) + '/target'
        const client: any = new MadaoClient({ gateway: root(source), credentials: { ak: 'FAKE_AK', sk: 'FAKE_SK', securityToken: 'FAKE_TOKEN' } })
        await assert.rejects(client.getJson('/models'))
        await assert.rejects(client.postJson('/account', { secret: 'FAKE_BODY' }))
        await assert.rejects(client.ensureSessionKey())
        assert.equal(await client.heartbeat('busy'), false)
        client.sessionKey = { keyId: 'offline-key', key: Buffer.alloc(16), expiresAt: Date.now() + 3_600_000 }
        await assert.rejects(collect(client))
      }
    }
    assert.equal(targetRequests, 0)
  } finally {
    await Promise.all([new Promise<void>(resolve => source.close(() => resolve())), new Promise<void>(resolve => target.close(() => resolve()))])
  }
})

test.each(['content', 'reasoning_content', 'tool_calls'])('a corrupted %s frame fails before a later finish can report success', async field => {
  const damaged = JSON.stringify({ choices: [{ delta: { [field]: field === 'tool_calls' ? [{ function: { arguments: 'MISSING' } }] : 'MISSING' } }] }).slice(0, -1)
  const client = clientFor('data: {"choices":[{"delta":{"content":"before|"}}]}\n\n'
    + `data: ${damaged}\n\n`
    + 'data: {"choices":[{"delta":{"content":"|after"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
  const received: any[] = []
  await assert.rejects(async () => {
    for await (const event of client.streamChat({ model: 'offline', messages: [] })) received.push(event)
  }, error => error instanceof GatewayError && error.code === 'INVALID_RESPONSE' && !error.retryable)
  assert.equal(received.map(event => event.text ?? '').join(''), 'before|')
  assert.equal(received.some(event => event.finish || event.done), false)
})

test('valid comments and extension events remain supported while unsupported snapshots fail', async () => {
  const events = await collect(clientFor(': ping\n\nevent: keepalive\nretry: 1000\n\ndata: {"type":"gateway-metadata","revision":1}\n\ndata: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n'))
  assert.equal(events.find(event => event.text)?.text, 'ok')
  await assert.rejects(collect(clientFor('data: {"type":"message.part.updated","part":{"type":"text","text":"snapshot"}}\n\ndata: [DONE]\n\n')),
    error => error instanceof GatewayError && error.code === 'INVALID_RESPONSE')
})

test('an intermediate step finish never authorizes a truncated next step', async () => {
  const prefix = 'data: {"type":"text-delta","delta":"step one"}\n\ndata: {"type":"finish-step","finishReason":"stop"}\n\n'
  await assert.rejects(collect(clientFor(prefix + 'data: {"type":"text-delta","delta":"unfinished step two"}\n\n')), /未收到完成信号/)
  const events = await collect(clientFor(prefix + 'data: {"type":"text-delta","delta":"step two"}\n\ndata: {"type":"finish","finishReason":"stop"}\n\n'))
  assert.equal(events.filter(event => event.finish).length, 1)
  assert.equal(events.at(-1)?.finish, 'stop')
})

test('many small frames and tool argument deltas obey whole-response byte limits', async () => {
  for (const [field, body, limit] of [
    ['maxStreamBytes', ': ping\n\n'.repeat(20), 64],
    ['maxCompletionBytes', Array.from({ length: 5 }, () => 'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"1234"}}]}}]}\n\n').join(''), 16],
  ] as const) {
    const client: any = clientFor(body)
    client[field] = limit
    await assert.rejects(collect(client), error => error instanceof GatewayError && error.code === 'INVALID_RESPONSE' && !error.retryable)
  }
})

test('heartbeats cannot extend the completion total deadline', async () => {
  let timer: ReturnType<typeof setInterval> | undefined, cancelled = false
  const body = new ReadableStream<Uint8Array>({
    start(controller) { timer = setInterval(() => controller.enqueue(new TextEncoder().encode(': ping\n\n')), 3) },
    cancel() { cancelled = true; clearInterval(timer) },
  })
  const client: any = clientFor(body)
  client.streamTimeoutMs = 25
  client.streamIdleTimeoutMs = 100
  try {
    await assert.rejects(collect(client), error => error instanceof GatewayError && /总时限/.test(error.message))
    assert.equal(cancelled, true)
  } finally { clearInterval(timer) }
})

test('invalid UTF-8 and broken encrypted envelopes are protocol failures', async () => {
  const malformed = ReadableStream.from([Buffer.from('data: {"choices":[{"delta":{"content":"'), Buffer.from([0xff]), Buffer.from('"},"finish_reason":"stop"}]}\n\n')])
  await assert.rejects(collect(clientFor(malformed)), error => error instanceof GatewayError && error.code === 'INVALID_RESPONSE' && !error.retryable)
  for (const body of ['not-an-encrypted-frame\n\n', 'AA==:AA==:AA==\n\n']) {
    const client: any = clientFor('')
    client.fetch = async () => new Response(body, { headers: { 'x-encrypt-algo': 'sm4-gcm' } })
    await assert.rejects(collect(client), error => error instanceof GatewayError && error.code === 'INVALID_RESPONSE' && !error.retryable)
  }
})

test('content after a final completion marker fails instead of extending a completed answer', async () => {
  await assert.rejects(collect(clientFor('data: {"type":"finish","finishReason":"stop"}\n\ndata: {"type":"text-delta","delta":"new step without a valid boundary"}\n\n')),
    error => error instanceof GatewayError && error.code === 'INVALID_RESPONSE')
})

test('a second final completion marker is rejected instead of replacing the first reason', async () => {
  await assert.rejects(collect(clientFor('data: {"type":"finish","finishReason":"stop"}\n\ndata: {"type":"finish","finishReason":"length"}\n\n')),
    error => error instanceof GatewayError && error.code === 'INVALID_RESPONSE' && !error.retryable)
})

function clientFor(body: string | ReadableStream<Uint8Array>) {
  const client: any = new MadaoClient({
    credentials: { ak: 'offline-ak', sk: 'offline-sk', securityToken: 'offline-token' },
    fetch: async () => new Response(typeof body === 'string' ? body : body),
  })
  client.sessionKey = { keyId: 'offline-key', key: Buffer.alloc(16), expiresAt: Date.now() + 3_600_000 }
  return client as MadaoClient
}

async function collect(client: MadaoClient) {
  const events: Array<{ text?: string; finish?: string; done?: boolean }> = []
  for await (const event of client.streamChat({ model: 'offline-model', messages: [] })) events.push(event)
  return events
}

test('a gateway error_code frame cannot disappear before the terminal sentinel', async () => {
  const body = 'data: {"error_code":"rate_limit_exceeded","error_msg":"busy"}\n\ndata: [DONE]\n\n'
  await assert.rejects(collect(clientFor(body)), error => error instanceof GatewayError &&
    error.providerCode === 'rate_limit_exceeded' && error.code === 'RATE_LIMITED')
})

function isNetworkInterruption(error: unknown) {
  return error instanceof GatewayError && error.code === 'REQUEST_FAILED' && error.retryable
    && error.message === '码道网络连接意外中断，请重试'
}

test.each(['key exchange', 'chat fetch', 'first read'])('a transport AbortError during %s is a retryable network failure', async phase => {
  const client: any = clientFor('')
  if (phase === 'key exchange') client.sessionKey = null
  const interruption = new DOMException('private transport detail', 'AbortError')
  client.fetch = async () => {
    if (phase !== 'first read') throw interruption
    return new Response(new ReadableStream({ start(controller) { controller.error(interruption) } }))
  }
  await assert.rejects(collect(client), isNetworkInterruption)
})

test.each(['partial', 'finished'])('a transport AbortError preserves the state of a %s reply', async phase => {
  const { signal } = new AbortController()
  let interrupt!: () => void
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const choice = { delta: { content: 'received' }, finish_reason: phase === 'finished' ? 'stop' : null }
      controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [choice] })}\n\n`))
      interrupt = () => controller.error(new DOMException('private transport detail', 'AbortError'))
    },
  })
  const iterator = clientFor(body).streamChat({ model: 'offline', messages: [], signal })
  const first = await iterator.next()
  assert.equal(first.done, false)
  assert.equal(first.value.text, 'received')
  interrupt()
  if (phase === 'finished') {
    assert.equal(first.value.finish, 'stop')
    assert.equal((await iterator.next()).done, true)
  } else {
    await assert.rejects(iterator.next(), isNetworkInterruption)
  }
  assert.equal(signal.aborted, false)
  assert.equal(body.locked, false)
})

test('a late response from a transport ignoring cancellation releases its body', async () => {
  for (const mode of ['json', 'chat']) {
    const controller = new AbortController()
    let started!: () => void, resolveFetch!: (response: Response) => void
    const fetching = new Promise<void>(resolve => { started = resolve })
    const client: any = clientFor('')
    client.fetch = () => new Promise<Response>(resolve => { resolveFetch = resolve; started() })
    const pending = mode === 'json' ? client.getJson('/offline', { signal: controller.signal })
      : client.streamChat({ model: 'offline', messages: [], signal: controller.signal }).next()
    await fetching
    controller.abort()
    await assert.rejects(pending, { name: 'AbortError' })
    let cancelled = false
    resolveFetch(new Response(new ReadableStream({ cancel() { cancelled = true } })))
    await new Promise(setImmediate)
    assert.equal(cancelled, true, mode)
  }
})

test('a separate usage-only frame survives after finish without an empty choices array', async () => {
  const body = 'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n'
    + 'data: {"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}\n\ndata: [DONE]\n\n'
  const events: any[] = await collect(clientFor(body))
  assert.deepEqual(events.find(event => event.usage)?.usage, { inputTokens: 3, outputTokens: 2, totalTokens: 5 })
})

test('query values containing a second question mark reach the transport intact', async () => {
  let query = ''
  const client = new MadaoClient({
    credentials: { ak: 'A', sk: 'S', securityToken: 'T' },
    fetch: async url => { query = new URL(String(url)).search; return new Response('{}') },
  })
  await client.getJson('/offline?filter=a?b&order=asc')
  assert.equal(query, '?filter=a?b&order=asc')
})

test('the DONE sentinel releases a stalled body before the consumer stops pulling', async () => {
  let cancelled = false
  const stream = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode('data: {"type":"text-delta","delta":"ok"}\n\ndata: [DONE]\n\n')) },
    cancel() { cancelled = true },
  })
  const iterator = clientFor(stream).streamChat({ model: 'offline', messages: [] })
  try {
    const first = await iterator.next()
    assert.equal(first.done, false)
    assert.equal(first.value.text, 'ok')
    const terminal = await iterator.next()
    assert.equal(terminal.done, false)
    assert.equal(terminal.value.done, true)
    assert.equal(cancelled, true)
    assert.equal(stream.locked, false)
  } finally { await iterator.return(undefined) }
})

test('SSE event errors and explicit error finishes cannot complete as successful replies', async () => {
  for (const event of [
    'event: error\ndata: {"code":"failure","message":"busy"}',
    'data: {"choices":[{"finish_reason":"error"}]}',
    'data: {"type":"finish","finishReason":"error"}',
  ]) await assert.rejects(collect(clientFor(event + '\n\ndata: [DONE]\n\n')), GatewayError)
})

test('multi-line SSE data forms one JSON event', async () => {
  const events = await collect(clientFor('event: message\ndata: {"choices":[{"delta":\ndata: {"content":"multi-line"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'))
  assert.equal(events[0]?.text, 'multi-line')
  assert.equal(events[0]?.finish, 'stop')
})

test('legacy independent data lines in a decrypted block remain supported', async () => {
  const events = await collect(clientFor('data: {"choices":[{"delta":{"content":"legacy"}}]}\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'))
  assert.equal(events[0]?.text, 'legacy')
  assert.equal(events[1]?.finish, 'stop')
})

test('bare-CR event boundaries are accepted across byte-sized chunks', async () => {
  const bytes = new TextEncoder().encode('data: {"choices":[{"delta":{"content":"中文"}}]}\r\rdata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\r\r')
  const body = ReadableStream.from(Array.from(bytes, byte => Uint8Array.of(byte)))
  const events = await collect(clientFor(body))
  assert.equal(events[0]?.text, '中文')
  assert.equal(events[1]?.finish, 'stop')
})

test('terminal cleanup cannot hang behind a transport cancel implementation', async () => {
  let cancelled = false
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode('data: {"type":"text-delta","delta":"ok"}\n\ndata: [DONE]\n\n')) },
    cancel() { cancelled = true; return new Promise(() => {}) },
  })
  const completion = collect(clientFor(body))
  const result = await Promise.race([completion.then(() => 'completed'), new Promise(resolve => setTimeout(() => resolve('stalled'), 50))])
  assert.equal(cancelled, true)
  assert.equal(result, 'completed')
})

test('plain JSON reads have a deadline even when fetch ignores cancellation', async () => {
  let transportSignal: AbortSignal | undefined
  const client = new MadaoClient({
    credentials: { ak: 'offline-ak', sk: 'offline-sk', securityToken: 'offline-token' }, requestTimeoutMs: 10,
    fetch: async (_url, options) => { transportSignal = options?.signal as AbortSignal; return new Promise(() => {}) },
  })
  await assert.rejects(client.getJson('/offline-json'), error => error instanceof GatewayError && error.code === 'REQUEST_FAILED' && error.retryable)
  assert.equal(transportSignal?.aborted, true)
})

test('plain JSON body reads obey caller cancellation and preserve the transport signal', async () => {
  const controller = new AbortController()
  let reading!: () => void
  const started = new Promise<void>(resolve => { reading = resolve })
  const client = new MadaoClient({
    credentials: { ak: 'offline-ak', sk: 'offline-sk', securityToken: 'offline-token' },
    fetch: async () => ({ ok: true, text() { reading(); return new Promise(() => {}) } }) as Response,
  })
  const pending = client.getJson('/offline-json', { signal: controller.signal })
  await started
  controller.abort(new Error('offline custom cancellation reason'))
  await assert.rejects(pending, { name: 'AbortError' })
})

test('an already-cancelled JSON read never invokes transport', async () => {
  let calls = 0
  const controller = new AbortController()
  controller.abort()
  const client = new MadaoClient({ credentials: { ak: 'A', sk: 'S', securityToken: 'T' }, fetch: async () => { calls++; return new Response('{}') } })
  await assert.rejects(client.getJson('/offline-json', { signal: controller.signal }), { name: 'AbortError' })
  assert.equal(calls, 0)
})

test('finish has an absolute drain deadline that keepalive comments cannot extend', async () => {
  let timer: ReturnType<typeof setInterval> | undefined
  let cancelled = false
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"complete"},"finish_reason":"stop"}]}\n\n'))
      timer = setInterval(() => controller.enqueue(encoder.encode(': ping\n\n')), 3)
    },
    cancel() { cancelled = true; clearInterval(timer) },
  })
  const client: any = clientFor(body)
  client.streamIdleTimeoutMs = 100
  client.streamFinishTimeoutMs = 20
  try {
    const result = await Promise.race([collect(client), new Promise<'stalled'>(resolve => setTimeout(() => resolve('stalled'), 200))])
    assert.notEqual(result, 'stalled')
    assert.equal(cancelled, true)
    assert.equal((result as Array<{ text?: string }>)[0].text, 'complete')
  } finally { clearInterval(timer) }
})

test('usage within the finish drain window is retained and cancellation still aborts it', async () => {
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"complete"},"finish_reason":"stop"}]}\n\n'))
      setTimeout(() => {
        controller.enqueue(encoder.encode('data: {"choices":[],"usage":{"prompt_tokens":2,"completion_tokens":3,"total_tokens":5}}\n\ndata: [DONE]\n\n'))
        controller.close()
      }, 5)
    },
  })
  const client: any = clientFor(body)
  client.streamFinishTimeoutMs = 100
  const events = await collect(client)
  assert.deepEqual((events as any[]).find(event => event.usage)?.usage, { inputTokens: 2, outputTokens: 3, totalTokens: 5 })

  const aborter = new AbortController()
  const waiting = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"complete"},"finish_reason":"stop"}]}\n\n')) } })
  const pending = (async () => {
    for await (const event of clientFor(waiting).streamChat({ model: 'offline', messages: [], signal: aborter.signal })) {
      if (event.finish) aborter.abort()
    }
  })()
  await assert.rejects(pending, { name: 'AbortError' })
})

test('slow consumption of the finish event cannot discard already buffered usage', async () => {
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"complete"},"finish_reason":"stop"}]}\n\n'))
      setTimeout(() => {
        controller.enqueue(encoder.encode('data: {"choices":[],"usage":{"prompt_tokens":2,"completion_tokens":3,"total_tokens":5}}\n\ndata: [DONE]\n\n'))
        controller.close()
      }, 5)
    },
  })
  const client: any = clientFor(body)
  client.streamFinishTimeoutMs = 10
  const events: any[] = []
  for await (const event of client.streamChat({ model: 'offline', messages: [] })) {
    events.push(event)
    if (event.finish) await new Promise(resolve => setTimeout(resolve, 40))
  }
  assert.deepEqual(events.find(event => event.usage)?.usage, { inputTokens: 2, outputTokens: 3, totalTokens: 5 })
  assert.equal(events.at(-1)?.done, true)
})

test('cancellation during a suspended usage yield wins over an expired drain deadline or buffered DONE', async () => {
  for (const bufferedDone of [false, true]) {
    const encoder = new TextEncoder()
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"complete"},"finish_reason":"stop"}]}\n\n'))
        controller.enqueue(encoder.encode('data: {"choices":[],"usage":{"total_tokens":5}}\n\n' + (bufferedDone ? 'data: [DONE]\n\n' : '')))
      },
    })
    const controller = new AbortController()
    const client: any = clientFor(body)
    client.streamFinishTimeoutMs = 10
    const iterator = client.streamChat({ model: 'offline', messages: [], signal: controller.signal })
    assert.equal((await iterator.next()).value.finish, 'stop')
    assert.equal((await iterator.next()).value.usage.totalTokens, 5)
    await new Promise(resolve => setTimeout(resolve, 20))
    controller.abort()
    await assert.rejects(iterator.next(), { name: 'AbortError' })
  }
})

test('in-band temporary errors expose retryable semantic codes without losing provider facts', async () => {
  for (const [code, message, expected, retryable] of [
    ['rate_limit_exceeded', 'temporary refusal', 'RATE_LIMITED', true],
    ['service_unavailable', 'temporary refusal', 'PROVIDER_ERROR', true],
    ['insufficient_quota', 'not enough credit', 'insufficient_quota', false],
    ['rate_limit_exceeded', 'maximum context length exceeded', 'CONTEXT_WINDOW_EXCEEDED', false],
  ] as const) {
    const client = clientFor(`data: ${JSON.stringify({ error: { code, message, type: 'offline_error' } })}\n\n`)
    await assert.rejects(collect(client), error => error instanceof GatewayError && error.code === expected
      && error.retryable === retryable && error.providerCode === code && error.providerType === 'offline_error')
  }
})

test.each([': ping\n\n', ': ping\n', ': comment: with: colons\n'])('outer encrypted SSE comments do not consume AAD indices: %j', async prefix => {
  const key = Buffer.alloc(16)
  const seal = (text: string, index: number) => {
    const iv = Buffer.alloc(12)
    const { ciphertext, tag } = sm4GcmEncrypt(key, iv, Buffer.from(text), chunkAad('offline-key', index))
    return [iv, tag, ciphertext].map(value => Buffer.from(value).toString('base64')).join(':')
  }
  const response = prefix + seal('data: {"choices":[{"delta":{"content":"valid"}}]}', 0) + '\n\n: ping\n\n'
    + seal('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}', 1) + '\n\n'
  const client: any = clientFor('')
  client.fetch = async () => new Response(response, { headers: { 'x-encrypt-algo': 'sm4-gcm' } })
  const events = await collect(client)
  assert.equal(events[0]?.text, 'valid')
  assert.equal(events.at(-1)?.finish, 'stop')
})

test('session negotiation validates lifetime, key identity and ECDH public key before caching', async () => {
  const server = createECDH('prime256v1')
  const serverPublicKey = server.generateKeys().toString('base64')
  const valid = { serverPublicKey, keyId: 'offline-key', expiresIn: 3600 }
  const patches: Record<string, unknown>[] = [
    ...['invalid', -5, 'Infinity', '', true, null, 86401].map(expiresIn => ({ expiresIn })),
    ...[{}, 1, '', 'line\nbreak', ' padded ', '中文', 'x'.repeat(513)].map(keyId => ({ keyId })),
    ...[{}, 'invalid', Buffer.alloc(65).toString('base64')].map(serverPublicKey => ({ serverPublicKey })),
  ]
  for (const patch of patches) {
    const client: any = new MadaoClient({ credentials: { ak: 'A', sk: 'S', securityToken: 'T' }, fetch: async () => new Response(JSON.stringify({ ...valid, ...patch })) })
    await assert.rejects(client.ensureSessionKey(), error => error instanceof GatewayError && error.code === 'INVALID_RESPONSE' && !error.retryable)
    assert.equal(client.sessionKey, null)
  }
  const client = new MadaoClient({ credentials: { ak: 'A', sk: 'S', securityToken: 'T' }, fetch: async () => new Response(JSON.stringify({ ...valid, expiresIn: '86400' })) })
  assert.ok((await client.ensureSessionKey()).expiresAt > Date.now())
})

test('JSON, key exchange and HTTP error bodies enforce their byte limits', async () => {
  const create = (status: number, declared: number) => new MadaoClient({
    credentials: { ak: 'A', sk: 'S', securityToken: 'T' },
    fetch: async () => new Response(new ReadableStream(), { status, headers: { 'content-length': String(declared) } }),
  })
  const oversized = (error: unknown) => error instanceof GatewayError && error.code === 'INVALID_RESPONSE' && !error.retryable
  await assert.rejects(create(200, 8 * 1024 * 1024 + 1).getJson('/offline'), oversized)
  await assert.rejects(create(200, 65537).ensureSessionKey(), oversized)
  await assert.rejects(create(503, 65537).getJson('/offline'), oversized)
  const client: any = create(503, 65537)
  client.sessionKey = { keyId: 'offline-key', key: Buffer.alloc(16), expiresAt: Date.now() + 3_600_000 }
  await assert.rejects(collect(client), oversized)
})
