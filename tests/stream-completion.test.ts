/** The same offline frames must produce the same Host result on either wire. */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { createCodeArtsAdapter, PROVIDER_ID } from '../src/adapter.ts'
import { GatewayError, MadaoClient } from '../src/gateway.ts'
import { canSwitchAccount, OfficeAceClient } from '../src/officeace/transport.ts'
import { accountSwitchReason } from '../src/pool.ts'

const credentials = { ak: 'test', sk: 'test', securityToken: 'test' }
const options = { model: 'offline', messages: [], provider: PROVIDER_ID }
const frame = (value: object) => 'data: ' + JSON.stringify(value) + '\n\n'
const choice = (delta: object, finish_reason?: string) => frame({ choices: [{ delta, finish_reason }] })
const done = 'data: [DONE]\n\n'
const usage = frame({ choices: [], usage: { prompt_tokens: 7, completion_tokens: 2 } })
const reasoning = choice({ reasoning_content: 'plan' })
const text = choice({ content: 'reply' })
const call = (part: object, finish?: string) => choice({ tool_calls: [{ index: 0, function: part }] }, finish)
const first = call({ name: 'lookup', arguments: '{"a":' })
const last = call({ arguments: '1}' })

function transportFor(channel: string, wire: string, stall = false) {
  let sends = 0
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Buffer.from(wire))
      if (!stall) controller.close()
    },
    cancel: () => new Promise(() => {}),
  })
  const fetch = async () => {
    sends++
    return new Response(body)
  }
  const transport = { fetch, streamFinishTimeoutMs: 15 }
  const client = channel === '码道'
    ? Object.assign(new MadaoClient({ ...transport, credentials }), {
      heartbeat: async () => true,
      sessionKey: { keyId: 'test', key: Buffer.alloc(16), expiresAt: Date.now() + 3600000 },
    })
    : new OfficeAceClient({ ...transport, apiKey: 'fixture', baseUrl: 'https://offline.example/v1' })
  return { client, body, sends: () => sends }
}

async function run(channel: string, wire: string, stall = false) {
  const { client, body, sends } = transportFor(channel, wire, stall)
  const adapter = createCodeArtsAdapter({
    catalog: { find: () => undefined }, credentials: { resolve: async () => ({ key: credentials, client }) },
  })
  const chunks: any[] = []
  for await (const event of adapter.stream(options)) chunks.push(event)
  assert.equal(sends(), 1)
  assert.equal(body.locked, false)
  assert.equal(chunks.filter(chunk => chunk.type === 'finish').length, 1)
  const terminal = chunks.at(-1)
  assert.equal(terminal.type, 'finish')
  return {
    terminal: terminal.reason.failure?.code ?? terminal.reason.kind,
    text: chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join(''),
    tools: chunks.filter(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call').map(chunk => chunk.block),
    usage: chunks.filter(chunk => chunk.type === 'usage').map(chunk => chunk.usage),
  }
}

for (const channel of ['码道', '果办']) {
  test.each([
    { status: 403, payload: { status: 403, message: '账号余额不足' }, rotate: false },
    { status: 503, payload: { statusCode: '503', code: 'ACCOUNT_RATE_LIMITED', message: 'busy' }, rotate: false },
    { status: 429, payload: { status: 429, scope: 'account', message: 'busy' }, rotate: true },
    { status: 403, payload: { error: { statusCode: 403, code: 'INSUFFICIENT_BALANCE' } }, rotate: false },
  ])(channel + ' respects in-band status $status for account switching', async ({ status, payload, rotate }) => {
    for (const prefix of ['', 'event: error\n']) {
      const { client } = transportFor(channel, prefix + frame(payload) + done)
      await assert.rejects(async () => {
        for await (const event of client.streamChat(options)) assert.fail(JSON.stringify(event))
      }, error => {
        assert.ok(error instanceof GatewayError)
        assert.equal(error.status, status)
        assert.equal(channel === '码道' ? !!accountSwitchReason(error) : canSwitchAccount(error), rotate)
        return true
      })
    }
  })

  test(channel + ' never closes a truncated tool when its footer fails', async () => {
    const result = await run(channel, call({ name: 'lookup', arguments: '{}' }, 'length') + 'data: {broken\n\n')
    assert.equal(result.terminal, 'INVALID_RESPONSE')
    assert.deepEqual(result.tools, [])
  })

  test.each([
    ['standalone sentinel', done],
    ['empty stop', choice({}, 'stop')],
    ['spaces only', choice({ content: ' \n' }, 'stop') + done],
    ['usage only', usage + done],
    ['reasoning only', reasoning + done],
    ['reasoning and spaces', reasoning + choice({ content: '  ' }, 'stop') + done],
    ['missing tool', text + choice({}, 'function_call') + done],
    ['incomplete tool', first + choice({}, 'stop') + done],
    ['unsupported tool type', choice({ tool_calls: [
      { type: 'custom', function: { name: 'lookup', arguments: '{}' } },
    ] }, 'tool_calls') + done],
    ['filtered partial', text + choice({}, 'content_filter') + done],
    ['second finish', text + choice({}, 'stop') + choice({}, 'length') + done],
    ['content after finish', text + choice({}, 'stop') + reasoning + done],
  ])(channel + ' rejects %s without retry', async (_name, wire) => {
    const result = await run(channel, wire)
    assert.equal(result.terminal, 'INVALID_RESPONSE')
    assert.deepEqual(result.tools, [])
  })

  test.each(['length', 'max-tokens', 'max_tokens', 'LENGTH'])(channel + ' preserves %s and trailing usage', async reason => {
    for (const prefix of [reasoning, first, first + last, '']) {
      const result = await run(channel, prefix + choice({}, reason) + usage + done)
      assert.equal(result.terminal, 'max-tokens')
      assert.equal(result.text, '')
      assert.deepEqual(result.tools, [])
      assert.deepEqual(result.usage, [{ inputTokens: 7, outputTokens: 2 }])
    }
  })

  test(channel + ' allows completed tool calls and text without a separate stop', async () => {
    const result = await run(channel, first + last + choice({}, 'stop') + usage + done)
    assert.equal(result.terminal, 'tool-calls')
    assert.deepEqual(result.tools, [{ type: 'tool-call', id: 'tool-0', name: 'lookup', arguments: '{"a":1}' }])
    assert.deepEqual(result.usage, [{ inputTokens: 7, outputTokens: 2 }])
    assert.equal((await run(channel, text + done)).terminal, 'stop')
  })

  test(channel + ' preserves usage and closes a stalled footer even for empty output', async () => {
    for (const prefix of ['', text]) {
      const result = await run(channel, prefix + choice({}, 'stop') + usage, true)
      assert.equal(result.terminal, prefix ? 'stop' : 'INVALID_RESPONSE')
      assert.deepEqual(result.usage, [{ inputTokens: 7, outputTokens: 2 }])
    }
  })
}
