import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test, vi } from 'vitest'
import { GatewayError } from '../src/gateway.ts'
import { canSwitchAccount, normalizeOfficeAceBaseUrl, OfficeAceClient, validateOfficeAceApiKey } from '../src/officeace/transport.ts'

const baseUrl = 'https://gateway.example.test/openai/v2'
const apiKey = 'fixture-only-key'
const chat = { model: 'shared-model', messages: [{ role: 'user', content: 'hello' }] }
const frame = (data: unknown) => `data: ${JSON.stringify(data)}\r\n\r\n`
const delta = (value: object, finish_reason?: string) => frame({ choices: [{ delta: value, finish_reason }] })
const finished = delta({ content: '好' }, 'stop')
const options = { baseUrl, apiKey }
const collect = async <T>(events: AsyncIterable<T>) => {
  const result: T[] = []
  for await (const event of events) result.push(event)
  return result
}
const simulate = (text: string, status = 200) => new OfficeAceClient({
  ...options, fetch: async () => new Response(text, { status }),
})

test('OfficeAce requires a clean HTTPS API root or local loopback plus an explicit key', () => {
  assert.equal(normalizeOfficeAceBaseUrl('  https://EXAMPLE.test/v2///  '), 'https://example.test/v2')
  for (const address of ['http://localhost:8000', 'http://127.0.0.1/v1', 'http://[::1]/api']) {
    assert.equal(normalizeOfficeAceBaseUrl(address), address)
  }
  const userInfo = new URL(baseUrl)
  userInfo.username = 'fixture'
  userInfo.password = 'dummy'
  for (const address of [
    '', 'ftp://example.test', 'https:/missing-slash', userInfo.href, 'https://@example.test',
    'https://example.test/api?key=value', 'https://example.test/#fragment', 'http://remote.test',
    'http://localhost.example.test', 'http://127.0.0.1.example.test/', 'http://[::2]',
    'https://example.test/\napi', 'https://example.test\\redirect',
  ]) assert.throws(() => normalizeOfficeAceBaseUrl(address), GatewayError)
  assert.equal(validateOfficeAceApiKey(` ${apiKey} `), apiKey)
  for (const key of ['', ' ', 'Bearer invalid', 'line\r\nbreak', 'x'.repeat(8193)]) {
    assert.throws(() => validateOfficeAceApiKey(key), GatewayError)
  }
})

test('OfficeAce talks directly to an authorized loopback OpenAI API with no CodeArts headers', async () => {
  const requests: Array<{ method?: string; url?: string; headers: Record<string, unknown>; body: string }> = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    requests.push({ method: req.method, url: req.url, headers: req.headers, body })
    if (req.method === 'GET') return res.end(JSON.stringify({ data: [{ id: chat.model }] }))
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end(finished + 'data: [DONE]\n\n')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const { attributionHeaders } = await import('@deepseek-ai/dsh-llm')
    vi.stubEnv('DSH_USER_AGENT_SUFFIX', 'dock-test/web')
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const client = new OfficeAceClient({ baseUrl: `http://127.0.0.1:${address.port}/v2/`, apiKey })
    assert.equal(JSON.stringify(client).includes(apiKey), false)
    assert.deepEqual(await client.listModels(), [{ id: chat.model }])
    const tools = [{ type: 'function', function: { name: 'echo' } }]
    const events = await collect(client.streamChat({ ...chat, tools, maxTokens: 25, reasoningEffort: 'off', temperature: 0, stop: ['end'] }))
    assert.deepEqual(events, [{ text: '好', finish: 'stop' }, { done: true }])
    assert.deepEqual(requests.map(r => [r.method, r.url]), [['GET', '/v2/models'], ['POST', '/v2/chat/completions']])
    for (const { headers } of requests) {
      assert.equal(headers.authorization, `Bearer ${apiKey}`)
      assert.equal(headers['user-agent'], attributionHeaders()['user-agent'])
      assert.equal(headers['x-security-token'], undefined)
      assert.equal(headers['agent-type'], undefined)
    }
    assert.deepEqual(JSON.parse(requests[1].body), {
      ...chat, tools, max_tokens: 25, reasoning_effort: 'none', temperature: 0, stop: ['end'],
      stream: true, stream_options: { include_usage: true },
    })
  } finally {
    vi.unstubAllEnvs()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test('OfficeAce rejects empty or reasoning-only completions but preserves tool-only replies', async () => {
  const done = 'data: [DONE]\n\n'
  for (const sse of [
    done, delta({}, 'stop'), delta({ content: '  ' }, 'stop') + done,
    delta({ reasoning_content: 'thinking' }) + done, frame({ choices: [], usage: { prompt_tokens: 3 } }) + done,
    delta({ tool_calls: [{ id: 'unfinished' }] }, 'tool_calls'),
  ]) {
    await assert.rejects(collect(simulate(sse).streamChat(chat)), { code: 'INVALID_RESPONSE', retryable: false })
  }
  const call = { index: 0, id: 'call', function: { name: 'echo', arguments: '{}' } }
  assert.deepEqual(await collect(simulate(delta({ tool_calls: [call] }, 'tool_calls') + done).streamChat(chat)), [
    { toolCalls: [call], finish: 'tool_calls' }, { done: true },
  ])
})

test('standalone OfficeAce transport works without the optional Harness peer', async () => {
  vi.resetModules()
  vi.doMock('@deepseek-ai/dsh-llm', () => { throw new Error('optional peer not installed') })
  try {
    const standalone = await import('../src/officeace/transport.ts')
    const client = new standalone.OfficeAceClient({
      ...options, fetch: async (_url, init) => new Response(init?.method === 'GET' ? '{"data":[]}' : finished),
    })
    assert.deepEqual(await client.listModels(), [])
    assert.deepEqual(await collect(client.streamChat(chat)), [{ text: '好', finish: 'stop' }, { done: true }])
  } finally {
    vi.doUnmock('@deepseek-ai/dsh-llm')
    vi.resetModules()
  }
})

test('only the exact Huawei MaaS API root uses a separate catalog path', async () => {
  for (const [baseUrl, catalogRoot] of [
    ['https://api.modelarts-maas.com/openai/v1', 'https://api.modelarts-maas.com/v1'],
    ['https://api.modelarts-maas.com/other', 'https://api.modelarts-maas.com/other'],
    ['https://tenant.example.test/openai/v1', 'https://tenant.example.test/openai/v1'],
  ]) {
    const calls: string[] = []
    const client = new OfficeAceClient({ baseUrl, apiKey, fetch: async (url, init) => {
      calls.push(String(url))
      assert.equal(init?.redirect, 'error')
      assert.equal(init?.credentials, 'omit')
      return new Response(init?.method === 'GET' ? '{"data":[]}' : finished)
    } })
    await client.listModels()
    await collect(client.streamChat(chat))
    assert.deepEqual(calls, [`${catalogRoot}/models`, `${baseUrl}/chat/completions`])
  }
})

test('OfficeAce joins UTF-8 and CRLF split at every byte, with tool deltas and post-finish usage', async () => {
  const first = { index: 0, id: 'call', function: { name: 'echo', arguments: '{"q":' } }
  const second = { index: 0, function: { arguments: '"好"}' } }
  const sse = ': keep-alive\r\n\r\n' + delta({ reasoning_content: '思考' }) + delta({ content: '开始' }) +
    delta({ tool_calls: [first] }) + delta({ tool_calls: [second] }, 'tool_calls') +
    frame({ choices: [], usage: { prompt_tokens: 12, prompt_tokens_details: { cached_tokens: 4 }, completion_tokens: 3 } }) +
    'data: [DONE]'
  const client = new OfficeAceClient({ ...options, fetch: async () => new Response(new ReadableStream({
    start(controller) {
      for (const byte of Buffer.from(sse)) controller.enqueue(Uint8Array.of(byte))
      controller.close()
    },
  })) })
  assert.deepEqual(await collect(client.streamChat(chat)), [
    { reasoning: '思考' }, { text: '开始' }, { toolCalls: [first] }, { toolCalls: [second], finish: 'tool_calls' },
    { usage: { inputTokens: 8, cacheReadTokens: 4, outputTokens: 3 } }, { done: true },
  ])
})

test('OfficeAce rejects truncated streams, damaged frames, extra output and invalid catalogs', async () => {
  for (const sse of ['', delta({ content: 'partial' }), 'data: {broken}\n\n', finished + delta({ content: 'extra' })]) {
    await assert.rejects(collect(simulate(sse).streamChat(chat)), GatewayError)
  }
  for (const value of ['{"data":{}}', '{"data":[null]}', '{"data":[],"error":{"code":"bad"}}', '{"data":[],"code":403}', 'invalid']) {
    await assert.rejects(simulate(value).listModels(), GatewayError)
  }
  assert.deepEqual(await simulate('{"data":[],"error_code":"0"}').listModels(), [])
  const redirected = new OfficeAceClient({ ...options, fetch: async () => Response.redirect('https://other.example.test', 302) })
  await assert.rejects(redirected.listModels(), /重定向/)
  await assert.rejects(collect(redirected.streamChat(chat)), /重定向/)
})

test('OfficeAce cannot treat explicit failures as valid catalog or chat results', async () => {
  for (const metadata of [{ code: 403, error_code: 0 }, { code: [] }, { status: 'FAILED' }, { status: 'PARTIAL_SUCCESS' }]) {
    await assert.rejects(simulate(JSON.stringify({ ...metadata, data: [{ id: chat.model }] })).listModels(), GatewayError)
  }
  for (const finish of ['failed', 'ERROR', 'cancelled', 'aborted', 'fail', 'abort', 'partial_success', 'tool_calls']) {
    await assert.rejects(collect(simulate(delta({ content: 'partial' }, finish)).streamChat(chat)), { code: 'INVALID_RESPONSE' })
  }
})

test('OfficeAce only switches on account-specific failures, including scoped HTTP and SSE errors', async () => {
  for (const [status, body, expected] of [
    [402, {}, false],
    [402, { error: { code: 'subscription_required' } }, false],
    [402, { error: { scope: 'account', code: 'subscription_required' } }, false],
    [402, { error: { scope: 'account', code: 'subscription_required', type: 'quota_exceeded' } }, false],
    [402, { error: { code: 'quota_exceeded' } }, false],
    [402, { error: { scope: 'model', code: 'quota_exhausted' } }, false],
    [402, { scope: 'global', error: { scope: 'account', code: 'quota_exceeded' } }, false],
    [402, { scope: 'tenant', error: { scope: 'user', code: 'quota_exhausted' } }, false],
    [402, { error: { code: 'insufficient_quota', scope: 'model' } }, false],
    [429, { scope: 'global', error: { code: 'account_rate_limit_exceeded' } }, false],
    [429, { scope: 'model', error: { scope: 'account', code: 'rate_limit_exceeded' } }, false],
    [429, { error: { scope: 'account', code: 'rate_limit_exceeded' } }, true],
    [402, { error: { code: 'insufficient_quota' } }, true],
    [402, { error: { code: 'payment_required' } }, true],
  ] as const) {
    const check = (error: unknown) => error instanceof GatewayError && canSwitchAccount(error) === expected
    await assert.rejects(simulate(JSON.stringify(body), status).listModels(), check)
    if ('error' in body) await assert.rejects(collect(simulate(frame(body)).streamChat(chat)), check)
  }
})

test('OfficeAce recognizes explicit account quota exhaustion over HTTP and SSE', async () => {
  for (const body of [
    { error: { scope: 'account', code: 'quota_exceeded', message: 'Quota exceeded' } },
    { scope: 'user', error: { type: 'quota_exhausted' } },
    { scope: 'TENANT', error: { scope: 'tenant', code: 'QUOTA_EXCEEDED' } },
  ]) {
    const check = (error: unknown) =>
      error instanceof GatewayError && error.code === 'INSUFFICIENT_QUOTA' && canSwitchAccount(error)
    await assert.rejects(collect(simulate(JSON.stringify(body), 402).streamChat(chat)), check)
    await assert.rejects(collect(simulate(frame(body)).streamChat(chat)), check)
  }
})

test('OfficeAce rejects pending and partial responses even when the body looks complete', async () => {
  for (const status of [202, 206]) {
    await assert.rejects(simulate('{"data":[{"id":"partial"}]}', status).listModels(), { code: 'INVALID_RESPONSE' })
    await assert.rejects(collect(simulate(finished, status).streamChat(chat)), { code: 'INVALID_RESPONSE' })
  }
})

test('OfficeAce cleans up when the caller aborts between fetch resolution and body acquisition', async () => {
  const caller = new AbortController()
  const cancel = vi.fn()
  const body = new ReadableStream({ cancel })
  const client = new OfficeAceClient({ ...options, fetch: async () => new Response(body) })
  const pending = client.listModels(caller.signal)
  await Promise.resolve()
  caller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(cancel.mock.calls.length, 1)
})

test('OfficeAce limits response size, declines unserializable inputs and releases late responses', async () => {
  let calls = 0
  let cancelled = 0
  let deliver!: (response: Response) => void
  const body = () => new ReadableStream<Uint8Array>({ cancel() { cancelled++ } })
  const client = new OfficeAceClient({ ...options, fetch: async () => {
    calls++
    if (calls === 1) return new Response(body(), { headers: { 'Content-Length': '99999999' } })
    return new Promise<Response>(resolve => { deliver = resolve })
  } })
  await assert.rejects(collect(client.streamChat({ ...chat, messages: [{ invalid: 1n }] })), { code: 'INVALID_REQUEST' })
  await assert.rejects(client.listModels(AbortSignal.abort()), { name: 'AbortError' })
  assert.equal(calls, 0)
  await assert.rejects(client.listModels(), { code: 'INVALID_RESPONSE' })
  assert.equal(cancelled, 1)
  const controller = new AbortController()
  const pending = client.listModels(controller.signal)
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  deliver(new Response(body()))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(cancelled, 2)
})

test('only native model lists interpret disabled versions as withdrawn', async () => {
  const rows = [{ id: 'old', status: ' DISABLED ' }, { id: 'new' }]
  const body = JSON.stringify({ data: rows })
  const native = new OfficeAceClient({
    baseUrl: 'officeace.cn-southwest-2.huaweicloud-agentarts.com', appKey: 'fixture', appSecret: apiKey,
    fetch: async () => new Response(body),
  })
  assert.deepEqual(await native.listModels(), [rows[1]])
  assert.deepEqual(await simulate(body).listModels(), rows)
})

test('only a structured native disabled-model code overrides a forbidden response', async () => {
  const native = (body: string, status: number) => new OfficeAceClient({
    baseUrl: 'officeace.cn-southwest-2.huaweicloud-agentarts.com', appKey: 'fixture', appSecret: apiKey,
    fetch: async () => new Response(body, { status }),
  })
  const code = 'ModelArts.81004'
  const error = { error_code: code, error_msg: apiKey }
  for (const [body, status] of [[JSON.stringify(error), 403], [frame(error), 200]] as const) {
    await assert.rejects(collect(native(body, status).streamChat(chat)), failure => {
      assert.ok(failure instanceof GatewayError)
      assert.equal(failure.providerCode, code)
      assert.equal(failure.retryable, false)
      assert.equal(canSwitchAccount(failure), false)
      assert.doesNotMatch(String(failure) + JSON.stringify(failure), /登录|API Key|fixture-only-key/)
      return true
    })
  }
  for (const client of [
    native(JSON.stringify(error), 401), native(frame({ error: { message: code + apiKey } }), 403),
    native('not JSON ' + apiKey, 403), simulate(JSON.stringify(error), 403),
  ]) {
    await assert.rejects(collect(client.streamChat(chat)), failure => {
      assert.ok(failure instanceof GatewayError)
      assert.equal(failure.code, 'INVALID_API_KEY')
      assert.doesNotMatch(String(failure) + JSON.stringify(failure), /fixture-only-key|81004/)
      return true
    })
  }
})

test('only the exact native missing-model code is retained across HTTP and SSE errors', async () => {
  const native = (body: string, status: number) => new OfficeAceClient({
    baseUrl: 'officeace.cn-southwest-2.huaweicloud-agentarts.com', appKey: 'fixture', appSecret: apiKey,
    fetch: async () => new Response(body, { status }),
  })
  const code = 'ModelArts.81009'
  for (const error of [
    { error: { code, message: apiKey, type: 'NotFound' } },
    { error_code: code, error_msg: apiKey },
  ]) {
    for (const [body, status] of [[JSON.stringify(error), 404], [frame(error), 200]] as const) {
      await assert.rejects(collect(native(body, status).streamChat(chat)), failure => {
        assert.ok(failure instanceof GatewayError)
        assert.equal(failure.providerCode, code)
        assert.equal(failure.retryable, false)
        assert.equal(canSwitchAccount(failure), false)
        assert.match(failure.message, /模型.*不存在/)
        assert.ok(!(String(failure) + JSON.stringify(failure)).includes(apiKey))
        return true
      })
    }
  }
  for (const client of [
    native(JSON.stringify({ error: { message: code + apiKey } }), 404),
    native('not JSON ' + code + apiKey, 404),
    native(JSON.stringify({ error: { code: code + '.other', message: apiKey } }), 404),
    simulate(JSON.stringify({ error: { code, message: apiKey } }), 404),
  ]) {
    await assert.rejects(collect(client.streamChat(chat)), failure => {
      assert.ok(failure instanceof GatewayError)
      assert.equal(failure.providerCode, undefined)
      assert.ok(!(String(failure) + JSON.stringify(failure)).includes(apiKey))
      return true
    })
  }
})

test.each([
  [404, 'ModelArts.81009'],
  [403, 'ModelArts.81004'],
] as const)('native HTTP %i finds a definite model rejection after ordinary SSE frames', async (status, code) => {
  const prelude = ': keep-alive\r\n\r\n' + frame({ type: 'ping' })
    + frame({ choices: [], usage: { prompt_tokens: 1 } }) + 'data: [DONE]\r\n\r\n'
  for (const explicitEvent of [false, true]) {
    const body = prelude + (explicitEvent ? 'event: error\r\n' : '')
      + frame({ error: { code, status: 500, message: apiKey } })
    const client = new OfficeAceClient({
      baseUrl: 'officeace.cn-southwest-2.huaweicloud-agentarts.com', appKey: 'fixture', appSecret: apiKey,
      fetch: async () => new Response(body, { status }),
    })
    await assert.rejects(collect(client.streamChat(chat)), failure => {
      assert.ok(failure instanceof GatewayError)
      assert.equal(failure.status, status, 'the HTTP status remains authoritative on a rejected response')
      assert.equal(failure.providerCode, code)
      assert.equal(failure.retryable, false)
      assert.equal(canSwitchAccount(failure), false)
      assert.ok(!(String(failure) + JSON.stringify(failure)).includes(apiKey))
      return true
    })
  }
})

test('gateway HTTP quota errors keep the same classification in JSON and SSE', async () => {
  for (const [scope, expected] of [['account', true], ['model', false]] as const) {
    const error = { error: { scope, code: 'insufficient_quota', message: apiKey } }
    const sse = frame({ type: 'ping' }) + frame({ choices: [], usage: { prompt_tokens: 1 } }) + frame(error) + 'data: [DONE]\n\n'
    for (const body of [JSON.stringify(error), sse]) {
      await assert.rejects(collect(simulate(body, 402).streamChat(chat)), failure => {
        assert.ok(failure instanceof GatewayError)
        assert.equal(failure.status, 402)
        assert.equal(failure.code, expected ? 'INSUFFICIENT_QUOTA' : 'INVALID_REQUEST')
        assert.equal(canSwitchAccount(failure), expected)
        assert.ok(!(String(failure) + JSON.stringify(failure)).includes(apiKey))
        return true
      })
    }
  }
})

test('non-error SSE frames cannot supply model or quota evidence for a rejected HTTP response', async () => {
  const body = frame({ type: 'ping', code: 'ModelArts.81009', message: 'too many requests ' + apiKey })
    + delta({ content: 'ModelArts.81009 insufficient_quota' })
    + frame({ choices: [], usage: { prompt_tokens: 1 } }) + 'data: [DONE]\n\n'
  const native = new OfficeAceClient({
    baseUrl: 'officeace.cn-southwest-2.huaweicloud-agentarts.com', appKey: 'fixture', appSecret: apiKey,
    fetch: async () => new Response(body, { status: 404 }),
  })
  for (const client of [native, simulate(body, 402)]) {
    await assert.rejects(collect(client.streamChat(chat)), failure => {
      assert.ok(failure instanceof GatewayError)
      assert.equal(failure.code, 'INVALID_REQUEST')
      assert.equal(failure.providerCode, undefined)
      assert.equal(failure.retryable, false)
      assert.equal(canSwitchAccount(failure), false)
      assert.ok(!(String(failure) + JSON.stringify(failure)).includes(apiKey))
      return true
    })
  }
})

test('OfficeAce strips untrusted error text while retaining safe routing and context classifications', async () => {
  const cases = [
    [401, 'invalid_api_key', 'INVALID_API_KEY', null],
    [429, 'insufficient_quota', 'INSUFFICIENT_QUOTA', 'insufficient'],
    [429, 'rate_limit_exceeded', 'RATE_LIMITED', null],
    [429, 'account_rate_limit_exceeded', 'RATE_LIMITED', 'rate_limited'],
    [429, 'model_rate_limit', 'RATE_LIMITED', null],
    [400, 'context_length_exceeded', 'CONTEXT_WINDOW_EXCEEDED', null],
    [503, 'service_unavailable', 'PROVIDER_ERROR', null],
  ] as const
  for (const [status, code, classified, reason] of cases) {
    const body = { error: { code, message: apiKey, type: apiKey } }
    const check = (error: unknown) => {
      assert.ok(error instanceof GatewayError)
      assert.equal(error.code, classified)
      assert.equal(canSwitchAccount(error), Boolean(reason))
      assert.ok(!(String(error) + JSON.stringify(error)).includes(apiKey))
      return true
    }
    await assert.rejects(simulate(JSON.stringify(body), status).listModels(), check)
    if (code !== 'model_rate_limit') await assert.rejects(collect(simulate(frame(body)).streamChat(chat)), check)
  }
  const client = new OfficeAceClient({ ...options, fetch: async () => { throw new Error(apiKey) } })
  await assert.rejects(client.listModels(), error => error instanceof GatewayError && !error.message.includes(apiKey))
})

test('OfficeAce releases a paused reader on abort even if the caller stops pulling', async () => {
  const caller = new AbortController()
  const cancel = vi.fn(() => new Promise<void>(() => {}))
  const body = new ReadableStream({
    start(controller) { controller.enqueue(Buffer.from(delta({ content: 'first' }) + finished)) },
    cancel,
  })
  const client = new OfficeAceClient({ ...options, fetch: async () => new Response(body) })
  const stream = client.streamChat({ ...chat, signal: caller.signal })
  assert.deepEqual((await stream.next()).value, { text: 'first' })
  caller.abort()
  assert.equal(cancel.mock.calls.length, 1)
  assert.equal(body.locked, false)
  await assert.rejects(stream.next(), { name: 'AbortError' })
  assert.equal(cancel.mock.calls.length, 1)
})

test('OfficeAce bounds stalled fetches and reads, preserves cancellation, and ends stalled usage drains', async () => {
  const stalled = new OfficeAceClient({ ...options, requestTimeoutMs: 15, streamIdleTimeoutMs: 15, fetch: () => new Promise(() => {}) })
  await assert.rejects(stalled.listModels(), /超时/)
  await assert.rejects(collect(stalled.streamChat(chat)), /超时/)
  const caller = new AbortController()
  const pending = stalled.listModels(caller.signal)
  caller.abort(new Error(apiKey))
  await assert.rejects(pending, { name: 'AbortError', message: '已取消' })
  let cancellations = 0
  const hangs = (prefix: string) => new OfficeAceClient({
    ...options, requestTimeoutMs: 15, streamIdleTimeoutMs: 15, streamFinishTimeoutMs: 5,
    fetch: async () => new Response(new ReadableStream({
      start(controller) { if (prefix) controller.enqueue(Buffer.from(prefix)) },
      cancel() { cancellations++; return new Promise(() => {}) },
    })),
  })
  await assert.rejects(hangs('').listModels(), /超时/)
  await assert.rejects(collect(hangs('').streamChat(chat)), /超时/)
  assert.deepEqual(await collect(hangs(finished).streamChat(chat)), [{ text: '好', finish: 'stop' }, { done: true }])
  const signal = new AbortController()
  const iterator = hangs(delta({ content: 'partial' })).streamChat({ ...chat, signal: signal.signal })
  assert.deepEqual((await iterator.next()).value, { text: 'partial' })
  const next = iterator.next()
  signal.abort()
  await assert.rejects(next, { name: 'AbortError' })
  assert.equal(cancellations, 4)
})
