import assert from 'node:assert/strict'
import { test } from 'vitest'
import { SseDecoder, splitSseEvents, parseStreamEvent, StreamProtocolError } from '../src/protocol/sse.ts'

test('incremental SSE framing handles every split in LF, CRLF and bare CR delimiters', () => {
  for (const newline of ['\n', '\r\n', '\r']) {
    const input = `data: 你好${newline}data: 世界${newline}${newline}iv:tag:encrypted${newline}${newline}tail`
    const expected = [`data: 你好${newline}data: 世界`, 'iv:tag:encrypted']
    for (let split = 0; split <= input.length; split++) {
      const decoder = new SseDecoder()
      assert.deepEqual([...decoder.push(input.slice(0, split)), ...decoder.push(input.slice(split))], expected)
      assert.equal(decoder.finish(), 'tail')
    }
    const decoder = new SseDecoder()
    assert.deepEqual(Array.from(input).flatMap(character => decoder.push(character)), expected)
    assert.equal(decoder.finish(), 'tail')
  }
})

test('empty frames and CRLF separators do not leave delimiter fragments', () => {
  const decoder = new SseDecoder()
  assert.deepEqual(decoder.push('\r\n\r'), [])
  assert.deepEqual(decoder.push('\nx\r\n\r'), ['x'])
  assert.deepEqual(decoder.push('\n'), [])
  assert.equal(decoder.finish(), '')
  assert.deepEqual(decoder.push('next\n\n'), ['next'], 'finish resets newline state for reuse')
  assert.deepEqual(splitSseEvents('one\r\n\r\n  trailing\r\n'), { blocks: ['one'], rest: '  trailing\r\n' })
})

test('all short newline combinations and transport splits match an independent whole-input reference', () => {
  const reference = (input: string) => {
    const blocks: string[] = []
    let lineStart = 0, frameStart = 0
    // Work on complete lines in the whole input, without transport state.
    for (const newline of input.matchAll(/\r\n|\r|\n/g)) {
      if (newline.index === lineStart) {
        const block = input.slice(frameStart, newline.index).trim()
        if (block) blocks.push(block)
        frameStart = newline.index + newline[0].length
      }
      lineStart = newline.index + newline[0].length
    }
    return { blocks, rest: input.slice(frameStart) }
  }
  let cases = 0
  for (let length = 0; length <= 8; length++) {
    for (let encoded = 0; encoded < 3 ** length; encoded++) {
      let input = '', digits = encoded
      for (let i = 0; i < length; i++, digits = Math.floor(digits / 3)) input += ['x', '\r', '\n'][digits % 3]
      const expected = reference(input)
      assert.deepEqual(splitSseEvents(input), expected)
      for (let split = 0; split <= input.length; split++) {
        const decoder = new SseDecoder()
        const blocks = [...decoder.push(input.slice(0, split)), ...decoder.push(''), ...decoder.push(input.slice(split))]
        assert.deepEqual({ blocks, rest: decoder.finish() }, expected, JSON.stringify({ input, split }))
        cases++
      }
    }
  }
  assert.equal(cases, 83_653)
})

test('a continuously arriving unterminated frame is bounded, including multiple data lines', () => {
  const decoder = new SseDecoder(16)
  decoder.push('x'.repeat(8))
  decoder.push('x'.repeat(8))
  assert.throws(() => decoder.push('x'), /单帧超过大小限制/)
  const lines = new SseDecoder(6)
  lines.push('a\r\nb\r')
  assert.throws(() => lines.push('\nx'), /单帧超过大小限制/)
  const reset = new SseDecoder(5)
  assert.deepEqual(reset.push('1234\n\n1234\n\n'), ['1234', '1234'])
})

test('the frame budget measures UTF-8 bytes across all splits, including inside surrogate pairs and CRLF', () => {
  const frame = ': 注释\r\ndata: 文字🌊\r\n'
  const bytes = Buffer.byteLength(frame)
  const input = frame + '\r\n'
  for (let split = 0; split <= input.length; split++) {
    const decode = (limit: number) => {
      const decoder = new SseDecoder(limit)
      const blocks = [input.slice(0, split), '', input.slice(split)].flatMap(chunk => decoder.push(chunk))
      return { blocks, rest: decoder.finish() }
    }
    assert.deepEqual(decode(bytes), { blocks: [frame.trim()], rest: '' })
    assert.throws(() => decode(bytes - 1), StreamProtocolError)
  }
})

test('UTF-8 decoding across network bytes keeps comments separate and preserves partial final content', () => {
  const utf8 = new TextDecoder('utf-8', { fatal: true })
  const frames = new SseDecoder()
  const input = '\uFEFF: 心跳\r\n\r\ndata: 🌊\r\r: ping\n\ntail🚀'
  const bytes = new TextEncoder().encode(input)
  const blocks = Array.from(bytes).flatMap(byte => frames.push(utf8.decode(Uint8Array.of(byte), { stream: true })))
  blocks.push(...frames.push(utf8.decode()))
  assert.deepEqual(blocks, [': 心跳', 'data: 🌊', ': ping'])
  assert.equal(frames.finish(), 'tail🚀')
})

test('a rejected frame cannot leak its partial prefix when finishing or restarting', () => {
  const decoder = new SseDecoder(4)
  decoder.push('123')
  assert.throws(() => decoder.push('45'), /单帧超过大小限制/)
  assert.equal(decoder.finish(), '')
  assert.deepEqual(decoder.push('好\n\n'), ['好'])
  assert.equal(decoder.finish(), '')
})

test('invalid frame limits are rejected and zero permits only blank separators', () => {
  for (const limit of [NaN, -1, 0.5, -Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => new SseDecoder(limit), RangeError)
  }
  const decoder = new SseDecoder(0)
  assert.deepEqual(decoder.push('\r\n\r\n'), [])
  assert.throws(() => decoder.push('x'), StreamProtocolError)
})

test('tiny fragments remain equivalent to one push and abandoning a partial frame resets pending CRLF', () => {
  const text = '文字🚀'.repeat(32_768)
  const decoder = new SseDecoder()
  for (let index = 0; index < text.length; index++) assert.equal(decoder.push(text[index]).length, 0)
  assert.deepEqual(decoder.push('\r\n\r\npartial\r'), [text])
  assert.equal(decoder.finish(), 'partial\r')
  assert.deepEqual(decoder.push('\nnext\r\n\r\n'), ['next'])
  assert.equal(decoder.finish(), '')
})

test('explicit upstream failure flags and error statuses cannot yield successful text', () => {
  for (const flag of [
    { success: 0 }, { ok: 'FALSE' }, { status: 400 }, { statusCode: '503' }, { status: 'denied' }, { status: 'rejected' },
  ]) {
    const event = parseStreamEvent(JSON.stringify({ ...flag, message: 'failure', choices: [{ delta: { content: 'incorrect' } }] }))
    assert.equal(event.error, 'failure')
    assert.equal(event.text, undefined)
  }
  assert.deepEqual(parseStreamEvent('{"type":"metadata","code":"progress"}'), {})
})

test('malformed event types cannot inject objects as text or announce a bogus completion', () => {
  for (const data of [
    { type: 'text-delta', delta: { injected: true } },
    { type: 'reasoning-delta', textDelta: ['invalid'] },
    { type: 'finish', finishReason: { invalid: true } },
    { choices: [{ finish_reason: true }] },
    { choices: [{ finish_reason: '   ' }] },
    { type: 'finish', finishReason: '  ' },
  ]) assert.throws(() => parseStreamEvent(JSON.stringify(data)), /无效/)
  assert.deepEqual(parseStreamEvent(JSON.stringify({ choices: [], usage: { prompt_tokens: -1, completion_tokens: '7', total_tokens: 3.9 } })), {
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 3 },
  })
})

test('unsafe token counts do not mask valid aliases or produce imprecise totals', () => {
  const usage = { prompt_tokens: 1e20, promptTokens: 5, completion_tokens: 3, total_tokens: 1e20, totalTokens: 8 }
  assert.deepEqual(parseStreamEvent(JSON.stringify({ choices: [], usage })), {
    usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 },
  })
})

test('complete messages receive tool-call indexes while stream delta identities remain untouched', () => {
  const calls = [
    { id: 'one', function: { name: 'first', arguments: '{}' } },
    { id: 'two', function: { name: 'second', arguments: '{}' } },
  ]
  for (const delta of [undefined, null]) {
    const event = parseStreamEvent(JSON.stringify({ choices: [{ delta, message: { tool_calls: calls } }] }))
    assert.ok('toolCalls' in event)
    assert.deepEqual(event.toolCalls, calls.map((call, index) => ({ ...call, index })))
  }
  const deltas = [{ index: 7, id: 'one', function: { arguments: '{' } }]
  const event = parseStreamEvent(JSON.stringify({ choices: [{ delta: { tool_calls: deltas } }] }))
  assert.ok('toolCalls' in event)
  assert.deepEqual(event.toolCalls, deltas)
})
