import assert from 'node:assert/strict'
import { test } from 'vitest'
import { SseDecoder, splitSseEvents, parseStreamEvent } from '../src/protocol/sse.ts'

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
