/** Explicit capability probes use bounded fake streams, without credentials or network. */
import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import {
  CAPABILITY_TEST_MAX_TOKENS,
  CAPABILITY_THINKING_MAX_TOKENS,
  capabilityTestItems,
  testModelCapabilities,
  type CapabilityProbeRequest,
  type CapabilityTestClient,
  type CapabilityTestOptions,
} from '../src/model-tests.ts'

const model = { id: 'offline-model', supportsImages: true, strengths: ['high', 'max'], defaultStrength: 'high', maxOutput: 32768 }
type Event = { text?: string; reasoning?: string; toolCalls?: Array<{ index?: number; id?: string; type?: string; function?: { name?: string; arguments?: string } }>; error?: unknown; finish?: string; done?: boolean }
function fixture(respond: (request: CapabilityProbeRequest) => AsyncIterable<Event>) {
  const calls: CapabilityProbeRequest[] = []
  const client: CapabilityTestClient = { streamChat(request) { calls.push(request); return respond(request) } }
  const run = (options: Partial<Omit<CapabilityTestOptions, 'client'>> = {}) => testModelCapabilities({ client, model, ...options })
  return { calls, run }
}
const textReply = async function* () { yield { text: 'OK' }; yield { done: true } }
const toolReply = async function* () {
  yield { toolCalls: [{ index: 0, id: 'offline_call', function: { name: 'codearts_capability_', arguments: '{"value":' } }] }
  yield { toolCalls: [{ index: 0, function: { name: 'echo', arguments: '"codearts-probe"}' } }] }
  yield { done: true }
}

afterEach(() => { vi.useRealTimers() })

test('capability items have stable keys and reject malformed or duplicate thinking levels', () => {
  const items = capabilityTestItems({ ...model, strengths: ['high', 'high', '<script>', '', 'max'] })
  assert.deepEqual(items.map(item => item.key), ['text', 'images', 'tools', 'tool-result', 'thinking:high', 'thinking:max'])
  assert.ok(items.every(item => item.supported))
  const unsupported = capabilityTestItems({ id: 'offline-model', strengths: [] })
  assert.equal(unsupported.find(item => item.key === 'images')?.supported, false)
  assert.equal(unsupported.at(-1)?.key, 'thinking')
  assert.equal(unsupported.at(-1)?.supported, false)
})

test('an empty selection or invalid item never sends a request', async () => {
  const f = fixture(textReply)
  assert.deepEqual((await f.run({ items: [] })).results, [])
  await assert.rejects(f.run({ items: ['unknown'] }), /测试项不受支持/)
  await assert.rejects(f.run({ model: { id: '' } }), /有效的模型/)
  assert.deepEqual(f.calls, [])
})

test('probes share the active default and collapse the two wire spellings of off', async () => {
  const f = fixture(textReply)
  const allowed = { ...model, strengths: ['none', 'off', 'high'], defaultStrength: 'none' }
  assert.deepEqual(capabilityTestItems(allowed).slice(4).map(item => item.key), ['thinking:off', 'thinking:high'])
  await f.run({ model: allowed, items: ['text', 'thinking:none', 'thinking:off'] })
  assert.deepEqual(f.calls.map(call => call.reasoningEffort), ['off', 'off'])
  const disabled = { ...allowed, allowOff: false }
  assert.deepEqual(capabilityTestItems(disabled).slice(4).map(item => item.key), ['thinking:high'])
  await assert.rejects(f.run({ model: disabled, items: ['thinking:none'] }), /测试项不受支持/)
  await f.run({ model: disabled, items: ['text'] })
  assert.deepEqual(f.calls.map(call => call.reasoningEffort), ['off', 'off', 'high'])
})

test('undeclared image and thinking capabilities are skipped without using the gateway', async () => {
  const f = fixture(textReply)
  const result = await f.run({ model: { id: model.id }, items: ['images', 'thinking'] })
  assert.equal(result.ok, false)
  assert.deepEqual(result.results.map(item => item.status), ['skipped', 'skipped'])
  assert.deepEqual(f.calls, [])
})

test('text, image and individual thinking probes use bounded requests and fixed input', async () => {
  const f = fixture(async function* (request) {
    const content = request.messages[0].content
    yield { text: Array.isArray(content) ? 'RED' : 'OK' }
    yield { done: true }
  })
  const result = await f.run({ items: ['text', 'images', 'thinking:high', 'thinking:max'] })
  assert.equal(result.ok, true)
  assert.ok(result.results.every(item => item.status === 'passed'))
  assert.deepEqual(f.calls.map(call => call.maxTokens), [CAPABILITY_TEST_MAX_TOKENS, CAPABILITY_TEST_MAX_TOKENS, CAPABILITY_THINKING_MAX_TOKENS, CAPABILITY_THINKING_MAX_TOKENS])
  assert.deepEqual(f.calls.map(call => call.reasoningEffort), ['high', 'high', 'high', 'max'])
  assert.ok(f.calls.every(call => call.model === model.id && call.signal.aborted))
  const content = f.calls[1].messages[0].content as Array<{ type: string; image_url?: { url: string } }>
  assert.match(content.find(item => item.type === 'image_url')!.image_url!.url, /^data:image\/png;base64,/)
})

test('a smaller model output limit remains authoritative for every probe', async () => {
  const f = fixture(textReply)
  const result = await f.run({ model: { ...model, maxOutput: 128 }, items: ['text', 'thinking:high'] })
  assert.equal(result.ok, true)
  assert.deepEqual(f.calls.map(call => call.maxTokens), [128, 128])
})

test('probe completion respects a terminal sentinel and an explicit failure after valid text', async () => {
  const done = fixture(async function* () {
    yield { text: 'OK', done: true }
    throw new Error('must not read past the terminal event')
  })
  assert.equal((await done.run({ items: ['text'] })).ok, true)
  const failed = fixture(async function* () { yield { text: 'OK' }; yield { finish: 'error' } })
  assert.equal((await failed.run({ items: ['text'] })).ok, false)
})

test('conflicting tool IDs and unsupported tool types prevent the dependent probe', async () => {
  for (const fragment of [{ id: 'new_id' }, { type: 'custom' }]) {
    const f = fixture(async function* () {
      yield { toolCalls: [{ id: 'first_id', function: { name: 'codearts_capability_echo' } }] }
      yield { toolCalls: [{ ...fragment, function: { arguments: '{"value":"codearts-probe"}' } }] }
    })
    const result = await f.run({ items: ['tool-result'] })
    assert.deepEqual(result.results.map(item => item.status), ['failed', 'skipped'])
    assert.equal(f.calls.length, 1)
  }
})

test('a cancelled group cannot report success based on a previous completed item', async () => {
  const controller = new AbortController()
  const f = fixture(async function* (request) {
    if (Array.isArray(request.messages[0].content)) controller.abort()
    else yield* textReply()
  })
  const result = await f.run({ items: ['text', 'images'], signal: controller.signal })
  assert.deepEqual(result.results.map(item => item.status), ['passed', 'skipped'])
  assert.equal(result.ok, false)
})

test('tool-result selection verifies a tool call first and replays only a fixed safe envelope', async () => {
  const f = fixture(async function* (request) {
    if (request.tools) { yield* toolReply(); return }
    const assistant = request.messages.find(message => message.role === 'assistant')!
    assert.deepEqual(assistant.tool_calls, [{ id: 'offline_call', type: 'function', function: { name: 'codearts_capability_echo', arguments: '{"value":"codearts-probe"}' } }])
    const tool = request.messages.find(message => message.role === 'tool')!
    assert.equal(tool.tool_call_id, 'offline_call')
    const value = JSON.parse(tool.content as string).value
    assert.match(value, /^RESULT_[a-f0-9]{32}$/)
    assert.ok(!JSON.stringify(request.messages[0]).includes(value), 'the answer is available from the tool result only')
    yield { text: value }; yield { done: true }
  })
  const result = await f.run({ items: ['tool-result'] })
  assert.equal(result.ok, true)
  assert.deepEqual(result.results.map(item => [item.key, item.status]), [['tools', 'passed'], ['tool-result', 'passed']])
  assert.equal(f.calls.length, 2)
})

test('invalid tool arguments fail once and prevent the dependent tool-result probe', async () => {
  const f = fixture(async function* () {
    yield { toolCalls: [{ id: 'offline_call', function: { name: 'codearts_capability_echo', arguments: '{"value":"codearts-probe","extra":"never-replay"}' } }] }
  })
  const result = await f.run({ items: ['tool-result'] })
  assert.equal(result.ok, false)
  assert.deepEqual(result.results.map(item => item.status), ['failed', 'skipped'])
  assert.equal(f.calls.length, 1)
  assert.ok(!JSON.stringify(result).includes('never-replay'))
})

test.each(['length', 'max_tokens', 'MAX-TOKENS'])('a %s finish suppresses a dependent probe even with valid JSON', async finish => {
  const f = fixture(async function* () {
    yield { toolCalls: [{ id: 'offline_call', function: { name: 'codearts_capability_echo', arguments: '{"value":"codearts-probe"}' } }] }
    yield { finish }
  })
  const result = await f.run({ items: ['tool-result'] })
  assert.deepEqual(result.results.map(item => item.status), ['failed', 'skipped'])
  assert.equal(f.calls.length, 1)
})

test('wrong or excessive replies fail without exposing the response body', async () => {
  for (const reply of ['private-model-output', 'x'.repeat(8193)]) {
    const f = fixture(async function* () { yield { text: reply } })
    const result = await f.run({ items: ['text'] })
    assert.equal(result.ok, false)
    assert.equal(result.results[0].status, 'failed')
    assert.ok(!JSON.stringify(result).includes(reply))
  }
})

test('upstream failures expose a fixed safe reason and never an exception body', async () => {
  const f = fixture(async function* () { throw Object.assign(new Error('FAKE_PRIVATE_RESPONSE_BODY'), { status: 403 }) })
  const result = await f.run({ items: ['text'] })
  assert.equal(result.results[0].reason, '凭证无效或权限不足')
  assert.equal(result.ok, false)
  assert.ok(!JSON.stringify(result).includes('FAKE_PRIVATE_RESPONSE_BODY'))
})

test('a stalled iterator cannot defeat the item deadline', async () => {
  vi.useFakeTimers()
  const f = fixture(() => ({ [Symbol.asyncIterator]() { return { next: () => new Promise<IteratorResult<Event>>(() => {}), return: async () => ({ done: true as const, value: undefined }) } } }))
  const pending = f.run({ items: ['text'], timeoutMs: 25 })
  await vi.advanceTimersByTimeAsync(25)
  const result = await pending
  assert.equal(result.ok, false)
  assert.equal(result.results[0].status, 'failed')
  assert.match(result.results[0].reason, /超时/)
  assert.equal(f.calls[0].signal.aborted, true)
})

test('cancellation aborts a stalled probe and skips every remaining selected item', async () => {
  const controller = new AbortController()
  const f = fixture(() => ({ [Symbol.asyncIterator]() { return { next: () => new Promise<IteratorResult<Event>>(() => {}), return: async () => ({ done: true as const, value: undefined }) } } }))
  const pending = f.run({ items: ['text', 'thinking:high'], signal: controller.signal })
  controller.abort()
  const result = await pending
  assert.equal(result.ok, false)
  assert.deepEqual(result.results.map(item => item.status), ['skipped', 'skipped'])
  assert.ok(result.results.every(item => item.reason === '测试已取消'))
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].signal.aborted, true)
})

test('the whole-run deadline skips later items after aborting the active probe', async () => {
  vi.useFakeTimers()
  const f = fixture(() => ({ [Symbol.asyncIterator]() { return { next: () => new Promise<IteratorResult<Event>>(() => {}), return: async () => ({ done: true as const, value: undefined }) } } }))
  const pending = f.run({ items: ['text', 'thinking:high'], timeoutMs: 100, totalTimeoutMs: 25 })
  await vi.advanceTimersByTimeAsync(25)
  const result = await pending
  assert.equal(result.ok, false)
  assert.deepEqual(result.results.map(item => item.status), ['failed', 'skipped'])
  assert.ok(result.results.every(item => /整组测试超时/.test(item.reason)))
  assert.equal(f.calls.length, 1)
})
