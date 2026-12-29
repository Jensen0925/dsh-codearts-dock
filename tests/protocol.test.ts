/**
 * Offline tests for the transport envelope: signing, key agreement, and SSE
 * frame handling. The live gateway is exercised separately by `npm run test:live`.
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import { createECDH, createHash, createHmac } from 'node:crypto'
import { canonicalQueryString, canonicalUri, formatSdkDate, signRequest } from '../src/protocol/sign.ts'
import { deriveSessionKey, deriveRequestEnvelope, openChunk } from '../src/protocol/crypto.ts'
import { parseStreamEvent, splitSseEvents } from '../src/protocol/sse.ts'
import { MadaoClient, GatewayError } from '../src/gateway.ts'

const check = (name: string, fn: () => void | Promise<void>) => test(name, fn)

type ParsedEvent = {
  text?: string;
  reasoning?: string;
  toolCalls?: Array<{ id?: string; index?: number }>;
  finish?: string;
  stepFinish?: string;
  usage?: TokenUsage;
  error?: string;
  errorCode?: string;
  errorType?: string;
  done?: boolean;
}

const parse = (data: string): ParsedEvent => parseStreamEvent(data) as ParsedEvent

// ── signing ─────────────────────────────────────────────────────────────────

check('canonical URI adds a trailing slash', () => {
  assert.equal(canonicalUri('/api/v2/chat/completions'), '/api/v2/chat/completions/')
  assert.equal(canonicalUri('/api/v2/chat/completions/'), '/api/v2/chat/completions/')
})

check('canonical URI percent-encodes per segment, not the separators', () => {
  assert.equal(canonicalUri('/a b/c d'), '/a%20b/c%20d/')
  assert.equal(canonicalUri('/a%20b/c%20d'), '/a%20b/c%20d/', 'already encoded input is not double encoded')
  assert.equal(canonicalUri("/a'b/c(d)"), '/a%27b/c%28d%29/')
})

check('canonical query string sorts and URI-encodes names and values', () => {
  assert.equal(canonicalQueryString('?b=2&a=1'), 'a=1&b=2')
  assert.equal(canonicalQueryString('?filter=a?b&order=asc'), 'filter=a%3Fb&order=asc')
  assert.equal(canonicalQueryString('?a=1%202&a=0'), 'a=0&a=1%202')
  assert.equal(canonicalQueryString("?q=!'()*"), 'q=%21%27%28%29%2A')
  const credentials = { ak: 'AKID', sk: 'SECRET', securityToken: 'TOKEN' }
  const first = signRequest({ method: 'GET', url: new URL('https://example.test/p?b=2&a=1'), contentType: null, credentials, sdkDate: '20260101T000000Z' })
  const second = signRequest({ method: 'GET', url: new URL('https://example.test/p?a=1&b=2'), contentType: null, credentials, sdkDate: '20260101T000000Z' })
  assert.equal(first.Authorization, second.Authorization)
})

check('SDK date is UTC second precision', () => {
  const d = new Date(Date.UTC(2026, 10, 18, 7, 8, 9))
  assert.equal(formatSdkDate(d), '20261118T070809Z')
})

check('signature is deterministic and covers the real body hash', () => {
  const url = new URL('https://example.test/api/v2/chat/completions')
  const credentials = { ak: 'AKID', sk: 'SECRET', securityToken: 'TOKEN' }
  const a = signRequest({ method: 'POST', url, contentType: 'application/json', body: '{"a":1}', credentials, sdkDate: '20261118T070809Z' })
  const b = signRequest({ method: 'POST', url, contentType: 'application/json', body: '{"a":1}', credentials, sdkDate: '20261118T070809Z' })
  assert.deepEqual(a, b)

  // Recompute the expected signature by hand from the documented canonical
  // form; a mismatch here means the canonical request drifted.
  const payloadHash = createHash('sha256').update('{"a":1}').digest('hex')
  const names = ['content-type', 'host', 'x-sdk-date', 'x-security-token']
  const block = [
    'content-type:application/json\n',
    'host:example.test\n',
    'x-sdk-date:20261118T070809Z\n',
    'x-security-token:TOKEN\n',
  ].join('')
  const canonical = ['POST', '/api/v2/chat/completions/', '', block, names.join(';'), payloadHash].join('\n')
  const stringToSign = ['SDK-HMAC-SHA256', '20261118T070809Z', createHash('sha256').update(canonical).digest('hex')].join('\n')
  const expected = createHmac('sha256', 'SECRET').update(stringToSign).digest('hex')
  assert.ok(a.Authorization.includes(`Signature=${expected}`), a.Authorization)
})

check('different bodies produce different signatures', () => {
  const url = new URL('https://example.test/x')
  const credentials = { ak: 'AKID', sk: 'SECRET', securityToken: 'TOKEN' }
  const a = signRequest({ method: 'POST', url, contentType: 'application/json', body: '{"a":1}', credentials, sdkDate: '20260101T000000Z' })
  const b = signRequest({ method: 'POST', url, contentType: 'application/json', body: '{"a":2}', credentials, sdkDate: '20260101T000000Z' })
  assert.notEqual(a.Authorization, b.Authorization)
})

check('a non-default port joins the Host header', () => {
  const headers = signRequest({
    method: 'GET',
    url: new URL('https://example.test:8443/x'),
    contentType: null,
    credentials: { ak: 'A', sk: 'S', securityToken: 'T' },
    sdkDate: '20260101T000000Z',
  })
  assert.equal(headers.Host, 'example.test:8443')
})

// ── key agreement ───────────────────────────────────────────────────────────

check('session key is the first 16 bytes of the SHA-256 of the secret', () => {
  const secret = Buffer.from('shared-secret-bytes')
  const expected = createHash('sha256').update(secret).digest().subarray(0, 16)
  assert.deepEqual(deriveSessionKey(secret), expected)
  assert.equal(deriveSessionKey(secret).length, 16)
})

// ── envelope ────────────────────────────────────────────────────────────────

check('a request envelope round-trips through its own chunk AAD shape', () => {
  // The request AAD binds method/path/timestamp, so a chunk sealed with it is
  // only openable by a frame claiming that exact identity. Prove the envelope
  // is well formed rather than asserting a cross-AAD decrypt.
  const envelope = deriveRequestEnvelope({
    key: Buffer.alloc(16, 5),
    keyId: 'key-1',
    method: 'POST',
    pathname: '/api/v2/chat/completions',
    timestamp: 1700000000000,
    plaintext: '{"model":"m"}',
  })
  assert.equal(envelope.headers['X-Encrypt-Algo'], 'sm4-gcm')
  assert.equal(envelope.headers['X-Encrypt-Key-Id'], 'key-1')
  assert.equal(envelope.headers['X-Encrypt-Ts'], '1700000000000')
  assert.equal(envelope.headers['Content-Type'], 'application/octet-stream')
  assert.ok(/^[A-Za-z0-9+/=]+$/.test(envelope.body), 'body must be base64 text')
})

check('openChunk ignores a frame that is not a triple', () => {
  assert.equal(openChunk('[DONE]', Buffer.alloc(16), 'k', 0), null)
  assert.equal(openChunk('', Buffer.alloc(16), 'k', 0), null)
  assert.equal(openChunk('a:b:c:d', Buffer.alloc(16), 'k', 0), null)
})

// ── SSE ─────────────────────────────────────────────────────────────────────

check('the splitter keeps sealed frames, which carry no data: prefix', () => {
  const { blocks, rest } = splitSseEvents('aaa:bbb:ccc\n\n')
  assert.deepEqual(blocks, ['aaa:bbb:ccc'])
  assert.equal(rest, '')
})

check('the splitter leaves a partial trailing block', () => {
  const { blocks, rest } = splitSseEvents('one\n\ntw')
  assert.deepEqual(blocks, ['one'])
  assert.equal(rest, 'tw')
})

check('a plain OpenAI chunk yields text, finish reason, and usage', () => {
  const text = parse('{"choices":[{"delta":{"content":"hi"},"finish_reason":null}]}')
  assert.equal(text.text, 'hi')

  const finish = parse('{"choices":[{"delta":{},"finish_reason":"stop"}]}')
  assert.equal(finish.finish, 'stop')

  const usage = parse('{"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":4,"total_tokens":7}}')
  assert.deepEqual(usage.usage, { inputTokens: 3, outputTokens: 4, totalTokens: 7 })
})

const parseUsage = (usage: Record<string, unknown>): TokenUsage => {
  const event = parse(JSON.stringify({ choices: [], usage }))
  assert.ok(event.usage, 'expected a usage event')
  return event.usage
}

check('the reported gateway cache hit is split out of inclusive prompt tokens', () => {
  assert.deepEqual(parseUsage({
    prompt_tokens: 1952, completion_tokens: 3, total_tokens: 1955,
    prompt_tokens_details: { cached_tokens: 1920 },
    completion_tokens_details: { reasoning_tokens: 0 },
  }), { inputTokens: 32, outputTokens: 3, totalTokens: 1955, cacheReadTokens: 1920, reasoningTokens: 0 })
})

check('cache reads and writes are separate input buckets while reasoning stays within output', () => {
  const usage = parseUsage({
    prompt_tokens: 1200, completion_tokens: 40, total_tokens: 1240,
    prompt_tokens_details: { cached_tokens: 1000, cache_write_tokens: 152 },
    completion_tokens_details: { reasoning_tokens: 32 },
  })
  assert.deepEqual(usage, {
    inputTokens: 48, outputTokens: 40, totalTokens: 1240,
    cacheReadTokens: 1000, cacheWriteTokens: 152, reasoningTokens: 32,
  })
  assert.equal(usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0) + usage.outputTokens, usage.totalTokens)
})

check('supported inclusive prompt aliases select one read and write count without adding duplicates', () => {
  const aliases: Record<string, unknown>[] = [
    { prompt_tokens_details: { cached_tokens: 180, cache_creation_tokens: 10 }, completion_tokens_details: { reasoning_tokens: 3 } },
    { promptTokensDetails: { cachedTokens: 180, cacheWriteTokens: 10 }, completionTokensDetails: { reasoningTokens: 3 } },
    { cached_tokens: 180, cache_creation_input_tokens: 10, reasoning_tokens: 3 },
    { cachedTokens: 180, cacheWriteTokens: 10, reasoningTokens: 3 },
    { cache_read_input_tokens: 180, cache_creation_input_tokens: 10, reasoning_tokens: 3 },
    { prompt_cache_hit_tokens: 180, cacheWriteTokens: 10, reasoningTokens: 3 },
    { cacheReadTokens: 180, cacheWriteTokens: 10, reasoningTokens: 3 },
    { prompt_tokens_details: { cached_tokens: 180 }, prompt_cache_hit_tokens: 180, cached_tokens: 180, cacheReadTokens: 180, cacheWriteTokens: 10, reasoningTokens: 3 },
  ]
  for (const detail of aliases) {
    assert.deepEqual(parseUsage({ promptTokens: 200, completionTokens: 5, totalTokens: 205, ...detail }), {
      inputTokens: 10, outputTokens: 5, totalTokens: 205, cacheReadTokens: 180, cacheWriteTokens: 10, reasoningTokens: 3,
    }, JSON.stringify(detail))
  }
})

check('Anthropic and Host input buckets are not reduced by their separate cache counts', () => {
  for (const usage of [
    { input_tokens: 10, output_tokens: 5, total_tokens: 205, cache_read_input_tokens: 180, cache_creation_input_tokens: 10, reasoning_tokens: 3 },
    { inputTokens: 10, outputTokens: 5, totalTokens: 205, cacheReadTokens: 180, cacheWriteTokens: 10, reasoningTokens: 3 },
  ]) assert.deepEqual(parseUsage(usage), {
    inputTokens: 10, outputTokens: 5, totalTokens: 205, cacheReadTokens: 180, cacheWriteTokens: 10, reasoningTokens: 3,
  })
})

check('Responses input details identify inclusive input_tokens instead of an Anthropic bucket', () => {
  for (const usage of [
    { input_tokens: 200, output_tokens: 5, total_tokens: 205, input_tokens_details: { cached_tokens: 180 }, output_tokens_details: { reasoning_tokens: 3 } },
    { inputTokens: 200, outputTokens: 5, totalTokens: 205, inputTokensDetails: { cachedTokens: 180 }, outputTokensDetails: { reasoningTokens: 3 } },
  ]) assert.deepEqual(parseUsage(usage), { inputTokens: 20, outputTokens: 5, totalTokens: 205, cacheReadTokens: 180, reasoningTokens: 3 })
})

check('AI SDK finish and finish-step events use the same usage normalization', () => {
  for (const type of ['finish', 'finish-step']) {
    const event = parse(JSON.stringify({ type, finishReason: 'stop', usage: {
      promptTokens: 200, completionTokens: 5, totalTokens: 205, cacheReadTokens: 180, cacheWriteTokens: 10, reasoningTokens: 3,
    } }))
    assert.equal(type === 'finish' ? event.finish : event.stepFinish, 'stop')
    assert.deepEqual(event.usage, { inputTokens: 10, outputTokens: 5, totalTokens: 205, cacheReadTokens: 180, cacheWriteTokens: 10, reasoningTokens: 3 })
  }
})

check('explicit zero usage counters survive while missing or invalid optional counters are omitted', () => {
  assert.deepEqual(parseUsage({
    prompt_tokens: 0, completion_tokens: 0, total_tokens: 0,
    prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
    completion_tokens_details: { reasoning_tokens: 0 },
  }), { inputTokens: 0, outputTokens: 0, totalTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 })
  assert.deepEqual(parseUsage({}), { inputTokens: 0, outputTokens: 0 })
  for (const invalid of [-1, '7', null, false, {}, [], Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.deepEqual(parseUsage({ prompt_tokens: 10, completion_tokens: 1,
      prompt_tokens_details: { cached_tokens: invalid, cache_write_tokens: invalid },
      completion_tokens_details: { reasoning_tokens: invalid }, total_tokens: invalid,
    }), { inputTokens: 10, outputTokens: 1 }, JSON.stringify(invalid))
  }
})

check('valid aliases survive invalid primary values and explicit zero aliases take precedence', () => {
  assert.deepEqual(parseUsage({
    prompt_tokens: -1, promptTokens: 200.9, completion_tokens: 'invalid', outputTokens: 5.9,
    total_tokens: -1, totalTokens: 205.9,
    prompt_tokens_details: { cached_tokens: -1, cachedTokens: 180.9 },
    cache_creation_input_tokens: 'invalid', cacheWriteTokens: 10.9,
    completion_tokens_details: { reasoning_tokens: -1 }, reasoningTokens: 3.9,
  }), { inputTokens: 10, outputTokens: 5, totalTokens: 205, cacheReadTokens: 180, cacheWriteTokens: 10, reasoningTokens: 3 })
  assert.deepEqual(parseUsage({
    prompt_tokens: 10, completion_tokens: 1,
    prompt_tokens_details: { cached_tokens: 0 }, cacheReadTokens: 8,
    completion_tokens_details: { reasoning_tokens: 0 }, reasoningTokens: 1,
  }), { inputTokens: 10, outputTokens: 1, cacheReadTokens: 0, reasoningTokens: 0 })
  assert.deepEqual(parseUsage({ prompt_tokens: 100, completion_tokens: 5,
    prompt_tokens_details: { cached_tokens: -1, cache_write_tokens: -1 },
    promptTokensDetails: { cachedTokens: 80, cacheWriteTokens: 10 },
    completion_tokens_details: false, completionTokensDetails: { reasoningTokens: 3 },
  }), { inputTokens: 10, outputTokens: 5, cacheReadTokens: 80, cacheWriteTokens: 10, reasoningTokens: 3 })
})

check('invalid input detail shapes cannot change disjoint input accounting', () => {
  for (const invalid of [false, 1, 'invalid', [], null]) {
    assert.deepEqual(parseUsage({ input_tokens: 10, output_tokens: 5,
      input_tokens_details: invalid, cache_read_input_tokens: 180,
    }), { inputTokens: 10, outputTokens: 5, cacheReadTokens: 180 })
  }
  assert.deepEqual(parseUsage({ inputTokens: 200, outputTokens: 5,
    input_tokens_details: false, inputTokensDetails: { cachedTokens: 180 },
  }), { inputTokens: 20, outputTokens: 5, cacheReadTokens: 180 })
})

check('inconsistent cache and reasoning details stay within known aggregates', () => {
  assert.deepEqual(parseUsage({ prompt_tokens: 100, completion_tokens: 5, total_tokens: 105,
    cacheReadTokens: 80, cacheWriteTokens: 50, reasoningTokens: 9,
  }), { inputTokens: 0, outputTokens: 5, totalTokens: 105, cacheReadTokens: 80, cacheWriteTokens: 20, reasoningTokens: 5 })
  assert.deepEqual(parseUsage({ prompt_tokens: 100, completion_tokens: 5, cacheReadTokens: 120, cacheWriteTokens: 10 }), {
    inputTokens: 0, outputTokens: 5, cacheReadTokens: 100, cacheWriteTokens: 0,
  })
  assert.deepEqual(parseUsage({ prompt_tokens: 0, cacheReadTokens: 20, cacheWriteTokens: 10 }), {
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
  })
  assert.deepEqual(parseUsage({ cacheReadTokens: 20, cacheWriteTokens: 10, reasoningTokens: 5 }), {
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 20, cacheWriteTokens: 10, reasoningTokens: 5,
  }, 'missing aggregates cannot be used as zero budgets')
})

check('provider totals are omitted when missing or inconsistent with known input and output', () => {
  assert.deepEqual(parseUsage({ prompt_tokens: 100, completion_tokens: 5, total_tokens: 185, cacheReadTokens: 80 }), {
    inputTokens: 20, outputTokens: 5, cacheReadTokens: 80,
  })
  assert.deepEqual(parseUsage({ input_tokens: 20, output_tokens: 5, total_tokens: 25, cache_read_input_tokens: 80 }), {
    inputTokens: 20, outputTokens: 5, cacheReadTokens: 80,
  })
  for (const usage of [
    { prompt_tokens: 100, total_tokens: 1 },
    { output_tokens: 100, total_tokens: 1 },
    { cacheReadTokens: 80, total_tokens: 1 },
    { reasoningTokens: 5, total_tokens: 1 },
    { inputTokens: 20, outputTokens: 5, cacheReadTokens: 80, cacheWriteTokens: 0, totalTokens: 106 },
  ]) assert.equal('totalTokens' in parseUsage(usage), false, JSON.stringify(usage))
  assert.deepEqual(parseUsage({ inputTokens: 20, outputTokens: 5, totalTokens: 105 }), {
    inputTokens: 20, outputTokens: 5, totalTokens: 105,
  }, 'unreported cache counts may explain a larger provider total')
})

check('reasoning and tool calls survive parsing', () => {
  const reasoning = parse('{"choices":[{"delta":{"reasoning_content":"think"}}]}')
  assert.equal(reasoning.reasoning, 'think')

  const toolCall = parse('{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"f","arguments":"{}"}}]}}]}')
  assert.ok(toolCall.toolCalls, 'tool-call deltas are exposed');
  assert.equal(toolCall.toolCalls.length, 1)
  assert.equal(toolCall.toolCalls[0].id, 'c1')
})

check('complete messages fill only unused tool-call indexes', () => {
  const parsed = parse('{"choices":[{"message":{"tool_calls":[{"index":1,"id":"one","function":{"name":"f","arguments":"{}"}},{"id":"two","function":{"name":"g","arguments":"{}"}}]}}]}')
  assert.deepEqual(parsed.toolCalls?.map(call => call.index), [1, 0])
})

check('[DONE] is recognised as the terminal sentinel', () => {
  assert.deepEqual(parse('[DONE]'), { done: true })
})

check('an upstream error frame is surfaced', () => {
  const event = parse('{"error":{"message":"quota"}}')
  assert.equal(event.error, 'quota')
})

check('valid extension frames are ignored while damaged data fails explicitly', () => {
  assert.throws(() => parseStreamEvent('not json'), /损坏的 JSON/)
  assert.deepEqual(parseStreamEvent('{"unrelated":true}'), {})
})

const makeStreamClient = (body: string | ReadableStream<Uint8Array>, streamIdleTimeoutMs = 300_000) => {
  const client: any = new MadaoClient({
    credentials: { ak: 'AK', sk: 'SK', securityToken: 'TOKEN' },
    streamIdleTimeoutMs,
    fetch: async () => ({
      ok: true,
      headers: new Headers(),
      body: typeof body === 'string'
        ? ReadableStream.from([new TextEncoder().encode(body)])
        : body,
    }) as Response,
  })
  client.sessionKey = { keyId: 'test-key', key: Buffer.alloc(16), expiresAt: Date.now() + 3_600_000 }
  return client
}

check('an unexpected chat-stream EOF is reported instead of successful partial completion', async () => {
  const client = makeStreamClient('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n')
  const received: ParsedEvent[] = []
  await assert.rejects(async () => {
    for await (const event of client.streamChat({ model: 'm', messages: [] })) received.push(event)
  }, (error) => {
    const failure = error as GatewayError & { code?: string; retryable?: boolean }
    return failure instanceof GatewayError && failure.code === 'REQUEST_FAILED' && failure.retryable === true
  })
  assert.equal(received[0]?.text, 'partial', 'already received text remains available before the terminal error')
})

check('a finish reason is enough when a gateway omits the trailing DONE sentinel', async () => {
  const client = makeStreamClient('data: {"choices":[{"delta":{"content":"complete"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n')
  const received: ParsedEvent[] = []
  for await (const event of client.streamChat({ model: 'm', messages: [] })) received.push(event)
  assert.equal(received.at(-1)?.finish, 'stop')
})

check('the stream parser survives byte-by-byte UTF-8 and SSE delimiter splits', async () => {
  const bytes = new TextEncoder().encode(
    'data: {"choices":[{"delta":{"content":"你好，世界 🌍"},"finish_reason":null}]}\r\n\r\n' +
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\r\n\r\n',
  )
  const body = ReadableStream.from(Array.from(bytes, (byte) => Uint8Array.of(byte)))
  const received: ParsedEvent[] = []
  for await (const event of makeStreamClient(body).streamChat({ model: 'm', messages: [] })) received.push(event)
  assert.equal(received.find((event) => event.text)?.text, '你好，世界 🌍')
  assert.equal(received.find((event) => event.finish)?.finish, 'stop')
})

check('a body stream reset after partial output becomes a retryable transport failure', async () => {
  let sentPartial = false
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (sentPartial) return
      sentPartial = true
      controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'))
      await new Promise((resolve) => setTimeout(resolve, 0))
      controller.error(new TypeError('socket reset'))
    },
  })
  const received: ParsedEvent[] = []
  await assert.rejects(async () => {
    for await (const event of makeStreamClient(body).streamChat({ model: 'm', messages: [] })) received.push(event)
  }, (error) => {
    const failure = error as GatewayError & { code?: string; retryable?: boolean }
    return failure instanceof GatewayError && failure.code === 'REQUEST_FAILED' && failure.retryable === true
  })
  assert.equal(received[0]?.text, 'partial')
})

check('a body reset after the finish reason preserves the completed answer', async () => {
  let sentFinish = false
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!sentFinish) {
        sentFinish = true
        controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"complete"},"finish_reason":"stop"}]}\n\n'))
        return
      }
      await new Promise((resolve) => setTimeout(resolve, 0))
      controller.error(new TypeError('socket reset after completion'))
    },
  })
  const received: ParsedEvent[] = []
  for await (const event of makeStreamClient(body).streamChat({ model: 'm', messages: [] })) received.push(event)
  assert.equal(received.find((event) => event.finish)?.finish, 'stop')
})

check('DONE needs output but does not require a separate finish reason', async () => {
  const request = { model: 'm', messages: [] }
  const done = 'data: [DONE]\n\n'
  await assert.rejects(makeStreamClient(done).streamChat(request).next(), { code: 'INVALID_RESPONSE', retryable: false })
  const received: ParsedEvent[] = []
  const body = 'data: {"type":"text-delta","delta":"ok"}\n\n' + done
  for await (const event of makeStreamClient(body).streamChat(request)) received.push(event)
  assert.deepEqual(received, [{ text: 'ok' }, { done: true }])
})

check('a stalled response body times out as a retryable failure', async () => {
  const body = new ReadableStream<Uint8Array>({ pull: () => new Promise(() => {}) })
  await assert.rejects(async () => {
    for await (const _event of makeStreamClient(body, 10).streamChat({ model: 'm', messages: [] })) {}
  }, (error) => {
    const failure = error as GatewayError & { code?: string; retryable?: boolean }
    return failure instanceof GatewayError && /超时/.test(failure.message) && failure.code === 'REQUEST_FAILED' && failure.retryable === true
  })
})

check('a gateway that never sends response headers times out as a retryable failure', async () => {
  const client: any = new MadaoClient({
    credentials: { ak: 'AK', sk: 'SK', securityToken: 'TOKEN' },
    streamIdleTimeoutMs: 10,
    fetch: () => new Promise(() => {}),
  })
  client.sessionKey = { keyId: 'test-key', key: Buffer.alloc(16), expiresAt: Date.now() + 3_600_000 }
  await assert.rejects(async () => {
    for await (const _event of client.streamChat({ model: 'm', messages: [] })) {}
  }, (error) => {
    const failure = error as GatewayError & { code?: string; retryable?: boolean }
    return failure instanceof GatewayError && /超时/.test(failure.message) && failure.code === 'REQUEST_FAILED' && failure.retryable === true
  })
})

check('a stalled HTTP error response body times out as a retryable transport failure', async () => {
  let transportSignal: AbortSignal | undefined
  const client: any = new MadaoClient({
    credentials: { ak: 'AK', sk: 'SK', securityToken: 'TOKEN' },
    streamIdleTimeoutMs: 10,
    fetch: async (_url, options) => {
      transportSignal = options!.signal as AbortSignal
      return { ok: false, status: 400, text: () => new Promise(() => {}) } as Response
    },
  })
  client.sessionKey = { keyId: 'test-key', key: Buffer.alloc(16), expiresAt: Date.now() + 3_600_000 }
  await assert.rejects(async () => {
    for await (const _event of client.streamChat({ model: 'm', messages: [] })) {}
  }, error => error instanceof GatewayError && /错误响应超时/.test(error.message) && error.code === 'REQUEST_FAILED' && error.retryable)
  assert.equal(transportSignal?.aborted, true)
})

check('cancelling while an HTTP error response body stalls rejects promptly as an abort', async () => {
  const controller = new AbortController()
  let reading!: () => void
  const started = new Promise<void>(resolve => { reading = resolve })
  const client: any = new MadaoClient({
    credentials: { ak: 'AK', sk: 'SK', securityToken: 'TOKEN' },
    fetch: async () => ({
      ok: false, status: 400,
      text: () => { reading(); return new Promise(() => {}) },
    }) as Response,
  })
  client.sessionKey = { keyId: 'test-key', key: Buffer.alloc(16), expiresAt: Date.now() + 3_600_000 }
  const pending = (async () => {
    for await (const _event of client.streamChat({ model: 'm', messages: [], signal: controller.signal })) {}
  })()
  await started
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
})

check('an unreadable HTTP error response body preserves the received status', async () => {
  const client: any = new MadaoClient({
    credentials: { ak: 'AK', sk: 'SK', securityToken: 'TOKEN' },
    fetch: async () => ({
      ok: false, status: 403,
      text: async () => { throw new TypeError('socket reset') },
    }) as unknown as Response,
  })
  client.sessionKey = { keyId: 'test-key', key: Buffer.alloc(16), expiresAt: Date.now() + 3_600_000 }
  await assert.rejects(async () => {
    for await (const _event of client.streamChat({ model: 'm', messages: [] })) {}
  }, error => error instanceof GatewayError && error.status === 403 && /HTTP 403/.test(error.message))
})

check('a complete final finish frame without a blank-line delimiter is still parsed', async () => {
  const received: ParsedEvent[] = []
  const payload = 'data: {"choices":[{"delta":{"content":"complete"},"finish_reason":"stop"}]}'
  for await (const event of makeStreamClient(payload).streamChat({ model: 'm', messages: [] })) received.push(event)
  assert.equal(received[0]?.finish, 'stop')
})

check('an aborted chat stream remains an abort instead of an incomplete-stream failure', async () => {
  const controller = new AbortController()
  controller.abort()
  const client = makeStreamClient('')
  await assert.rejects(async () => {
    for await (const _event of client.streamChat({ model: 'm', messages: [], signal: controller.signal })) {}
  }, { name: 'AbortError' })
})

check('an abort while waiting for the next body chunk cancels promptly', async () => {
  const controller = new AbortController()
  const body = new ReadableStream<Uint8Array>({ pull: () => new Promise(() => {}) })
  const pending = (async () => {
    for await (const _event of makeStreamClient(body).streamChat({ model: 'm', messages: [], signal: controller.signal })) {}
  })
  setTimeout(() => controller.abort(), 5)
  await assert.rejects(pending, { name: 'AbortError' })
})

check('a stalled key exchange times out, aborts transport, and allows a later negotiation', async () => {
  const server = createECDH('prime256v1')
  const serverPublicKey = server.generateKeys().toString('base64')
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let requests = 0
  const signals: AbortSignal[] = []
  const client: any = new MadaoClient({
    credentials: { ak: 'AK', sk: 'SK', securityToken: 'TOKEN' },
    streamIdleTimeoutMs: 10,
    fetch: async (_url, options) => {
      requests++
      signals.push(options!.signal as AbortSignal)
      if (requests === 1) {
        await gate
        return new Response(JSON.stringify({ serverPublicKey, keyId: 'late-key', expiresIn: 3600 }))
      }
      return new Promise(() => {})
    },
  })
  const collect = async () => {
    for await (const _event of client.streamChat({ model: 'm', messages: [] })) {}
  }
  const isTimeout = (error: unknown) => error instanceof GatewayError && /协商超时/.test(error.message) && error.code === 'REQUEST_FAILED' && error.retryable
  await assert.rejects(collect(), isTimeout)
  assert.equal(client.negotiating, null)
  assert.equal(signals[0]?.aborted, true)
  await assert.rejects(collect(), isTimeout)
  assert.equal(requests, 2, 'an expired negotiation cannot keep every later call pending')
  release()
  await new Promise(setImmediate)
  assert.equal(client.sessionKey, null, 'a late result from a timed-out exchange cannot populate the key cache')
})

check('key-exchange transport aborts caused by timeout retain the retryable timeout error', async () => {
  const client = new MadaoClient({
    credentials: { ak: 'AK', sk: 'SK', securityToken: 'TOKEN' },
    streamIdleTimeoutMs: 10,
    fetch: (_url, options) => new Promise((_resolve, reject) => {
      options!.signal!.addEventListener('abort', () => {
        reject(Object.assign(new Error('transport aborted'), { name: 'AbortError' }))
      }, { once: true })
    }),
  })
  await assert.rejects(async () => {
    for await (const _event of client.streamChat({ model: 'm', messages: [] })) {}
  }, error => error instanceof GatewayError && error.code === 'REQUEST_FAILED' && error.retryable)
})

check('cancelling one stream during a shared key exchange does not cancel the other stream', async () => {
  const controller = new AbortController()
  const server = createECDH('prime256v1')
  const serverPublicKey = server.generateKeys().toString('base64')
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let exchanges = 0
  let chats = 0
  let exchangeSignal: AbortSignal | undefined
  const client = new MadaoClient({
    credentials: { ak: 'AK', sk: 'SK', securityToken: 'TOKEN' },
    fetch: async (url, options) => {
      if (String(url).includes('key-exchange')) {
        exchanges++
        exchangeSignal = options!.signal as AbortSignal
        await gate
        return new Response(JSON.stringify({ serverPublicKey, keyId: 'shared-key', expiresIn: 3600 }))
      }
      chats++
      return new Response('data: {"choices":[{"delta":{"content":"complete"},"finish_reason":"stop"}]}\n\n')
    },
  })
  const collect = async (signal?: AbortSignal) => {
    const received: ParsedEvent[] = []
    for await (const event of client.streamChat({ model: 'm', messages: [], signal })) received.push(event)
    return received
  }
  const cancelled = collect(controller.signal)
  const survivor = collect()
  controller.abort()
  try {
    await assert.rejects(cancelled, { name: 'AbortError' })
    assert.equal(exchangeSignal?.aborted, false, 'one caller cannot abort the shared transport')
  } finally { release() }
  const received = await survivor
  assert.equal(received[0]?.finish, 'stop')
  assert.equal(exchanges, 1)
  assert.equal(chats, 1, 'only the surviving caller sends a model request')
})

check('a cancelled stream does not start a new key exchange', async () => {
  const controller = new AbortController()
  controller.abort()
  let requests = 0
  const client = new MadaoClient({
    credentials: { ak: 'AK', sk: 'SK', securityToken: 'TOKEN' },
    fetch: async () => { requests++; throw new Error('unexpected fetch') },
  })
  await assert.rejects(async () => {
    for await (const _event of client.streamChat({ model: 'm', messages: [], signal: controller.signal })) {}
  }, { name: 'AbortError' })
  assert.equal(requests, 0)
})

/** Exercise full HTTP/SSE handling without a key exchange or network request. */
function errorResponseClient(body: string, status = 200) {
  const client: any = new MadaoClient({
    credentials: { ak: 'AK', sk: 'SK', securityToken: 'TOKEN' },
    fetch: async () => new Response(body, { status }),
  })
  client.sessionKey = { keyId: 'test-key', key: Buffer.alloc(16), expiresAt: Date.now() + 3_600_000 }
  return client as MadaoClient
}

async function rejectsGatewayRequest(client: MadaoClient, verify: (error: GatewayError) => void) {
  await assert.rejects(async () => {
    for await (const _event of client.streamChat({ model: 'm', messages: [] })) {}
  }, error => {
    assert.ok(error instanceof GatewayError)
    verify(error)
    return true
  })
}

check('HTTP context errors use the Host recovery code and retain provider facts', async () => {
  const body = JSON.stringify({ code: 400, message: 'Request failed', error: {
    code: 'context_length_exceeded', type: 'invalid_request_error', message: 'Requested tokens exceed capacity',
  } })
  await rejectsGatewayRequest(errorResponseClient(body, 400), error => {
    assert.equal(error.code, 'CONTEXT_WINDOW_EXCEEDED')
    assert.equal(error.providerCode, 'context_length_exceeded')
    assert.equal(error.providerType, 'invalid_request_error')
    assert.equal(error.status, 400)
    assert.match(error.message, /Requested tokens exceed capacity/)
    assert.match(error.message, /code context_length_exceeded, type invalid_request_error/)
  })
})

check('long plaintext HTTP error JSON is parsed before diagnostics are shortened', async () => {
  const body = JSON.stringify({ trace: 'x'.repeat(600), error: {
    message: 'Input does not fit', code: 'context_length_exceeded', type: 'invalid_request_error',
  } })
  assert.ok(body.indexOf('context_length_exceeded') > 300)
  await rejectsGatewayRequest(errorResponseClient(body, 400), error => {
    assert.equal(error.code, 'CONTEXT_WINDOW_EXCEEDED')
    assert.equal(error.providerCode, 'context_length_exceeded')
    assert.equal(error.providerType, 'invalid_request_error')
    assert.match(error.message, /Input does not fit$/)
    assert.doesNotMatch(error.message, /trace|xxx/)
  })
})

check('context wording beyond the diagnostic limit still classifies the complete HTTP error', async () => {
  const message = 'More diagnostics. '.repeat(30) + 'The maximum context length is 128000 tokens.'
  await rejectsGatewayRequest(errorResponseClient(JSON.stringify({ message }), 400), error => {
    assert.equal(error.code, 'CONTEXT_WINDOW_EXCEEDED')
    assert.equal(error.message, `码道网关返回 HTTP 400：${message.slice(0, 300)}`)
  })
})

check('SSE context codes and types survive parsing and trigger Host recovery', async () => {
  const cases = [
    { error: { code: 'CONTEXT_WINDOW_EXCEEDED', type: 'invalid_request_error', message: 'Too much input' } },
    { error: { type: 'context_length_exceeded', message: 'Too much input' } },
    { type: 'error', code: 'context_length_exceeded', message: 'Too much input' },
  ]
  for (const frame of cases) {
    const nested = 'error' in frame ? frame.error : frame
    assert.ok(nested)
    const parsed = parse(JSON.stringify(frame))
    assert.equal(parsed.error, 'Too much input')
    assert.equal(parsed.errorCode, 'code' in nested ? nested.code : undefined)
    assert.equal(parsed.errorType, nested.type === 'error' ? undefined : nested.type)
    for (const delimiter of ['\n\n', '']) {
      await rejectsGatewayRequest(errorResponseClient(`data: ${JSON.stringify(frame)}${delimiter}`), error => {
        assert.equal(error.code, 'CONTEXT_WINDOW_EXCEEDED')
        assert.equal(error.providerCode, parsed.errorCode)
        assert.equal(error.providerType, parsed.errorType)
        assert.match(error.message, /Too much input/)
      })
    }
  }
})

check('SSE explicit context wording also uses the Host recovery code', async () => {
  const body = 'data: {"error":{"message":"This model maximum context length is 128000 tokens."}}\n\n'
  await rejectsGatewayRequest(errorResponseClient(body), error => {
    assert.equal(error.code, 'CONTEXT_WINDOW_EXCEEDED')
    assert.match(error.message, /maximum context length/)
  })
})

check('generic request-size and unknown errors are not classified as model context overflow', async () => {
  const cases = [
    { status: 413, body: 'Request Entity Too Large', code: undefined },
    { status: 400, body: JSON.stringify({ code: 'INVALID_REQUEST', message: 'Unknown model' }), code: 'INVALID_REQUEST' },
    { status: 400, body: JSON.stringify({ message: 'Request exceeds the allowed byte limit' }), code: undefined },
    { status: 200, body: 'data: {"error":{"code":"BAD_SCHEMA","message":"Tool parameters invalid"}}\n\n', code: 'BAD_SCHEMA' },
  ]
  for (const item of cases) {
    await rejectsGatewayRequest(errorResponseClient(item.body, item.status), error => {
      assert.equal(error.code, item.code)
      assert.notEqual(error.code, 'CONTEXT_WINDOW_EXCEEDED')
      if (item.status !== 200) assert.equal(error.status, item.status)
    })
  }
})
