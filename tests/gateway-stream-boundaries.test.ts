/** Offline boundary checks for the gateway's framing and stream cleanup. */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { MadaoClient, GatewayError } from '../src/gateway.ts'

test.each(['requestTimeoutMs', 'streamIdleTimeoutMs'])('%s rejects timer overflow instead of expiring after one millisecond', field => {
  const credentials = { ak: 'TEST_AK', sk: 'TEST_SK', securityToken: 'TEST_TOKEN' }
  for (const value of [0, -1, NaN, Infinity, 2_147_483_648, Number.MAX_SAFE_INTEGER]) {
    assert.throws(() => new MadaoClient({ credentials, [field]: value }), RangeError)
  }
  assert.doesNotThrow(() => new MadaoClient({ credentials, [field]: 2_147_483_647 }))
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
    start(controller) { controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n')) },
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
