// @ts-nocheck
import { readProviderFailure } from '../provider-errors.js'

/**
 * Server-sent-event parsing for the 码道 chat stream.
 *
 * The gateway streams OpenAI-shaped chunks (`data: {...}`), so the parser
 * reads that shape first and keeps a tolerant fallback for an ai-sdk-shaped
 * event, which the same endpoint has been observed to emit. An unrecognised
 * event yields nothing rather than throwing: a single unknown frame must not
 * abort an otherwise healthy response.
 */

/**
 * @typedef {object} ParsedEvent
 * @property {string} [text] visible text delta.
 * @property {string} [reasoning] reasoning delta.
 * @property {Array<object>} [toolCalls] tool-call deltas, passed through verbatim.
 * @property {string} [finish] finish reason.
 * @property {{inputTokens: number, outputTokens: number, totalTokens: number}} [usage] usage.
 * @property {string} [error] upstream error text.
 * @property {string} [errorCode] original upstream error code.
 * @property {string} [errorType] original upstream error type.
 * @property {boolean} [done] the `[DONE]` sentinel was seen.
 */

/**
 * Split a stream buffer into complete blocks, returning the remainder.
 *
 * A block is whatever sits between two blank lines. It is NOT required to
 * carry a `data:` prefix: a sealed 码道 frame is an `iv:tag:ciphertext`
 * triple, and only the plaintext behind it is SSE-shaped. Filtering here by
 * prefix would silently discard every sealed frame.
 *
 * @param {string} buffer accumulated stream text.
 * @returns {{blocks: string[], rest: string}} complete blocks and the trailing partial.
 */
export function splitSseEvents(buffer) {
  const decoder = new SseDecoder(Infinity)
  return { blocks: decoder.push(buffer), rest: decoder.finish() }
}

/**
 * Incremental framing searches each incoming chunk once. In particular, a
 * large frame arriving in tiny transport chunks is not concatenated and
 * searched from the beginning after every read. CRLF counts as one newline
 * even when the pair straddles chunks; bare CR is a valid SSE newline too.
 */
export class SseDecoder {
  fragments = []
  lineLength = 0
  skipLf = false
  dropLf = false
  frameLength = 0

  constructor(maxFrameLength = 16 * 1024 * 1024) {
    this.maxFrameLength = maxFrameLength
  }

  push(text) {
    const blocks = []
    let start = 0, cursor = 0
    if (this.skipLf && text.length > 0) {
      this.skipLf = false
      if (text.charCodeAt(0) === 10) {
        cursor = 1
        if (this.dropLf) start = 1
        else if (++this.frameLength > this.maxFrameLength) throw new Error('码道对话流单帧超过大小限制')
      }
    }
    // Let the native regexp engine skip ordinary payload text. Only newline
    // boundaries need JS state handling, independent of the frame's length.
    const newlines = /\r\n|\r|\n/g
    newlines.lastIndex = cursor
    let match
    while ((match = newlines.exec(text)) !== null) {
      const length = match.index - cursor
      this.lineLength += length
      this.frameLength += length
      if (this.frameLength > this.maxFrameLength) throw new Error('码道对话流单帧超过大小限制')
      const blank = this.lineLength === 0
      this.lineLength = 0
      this.skipLf = match[0] === '\r' && newlines.lastIndex === text.length
      this.dropLf = blank
      if (blank) {
        this.fragments.push(text.slice(start, match.index))
        const block = this.fragments.join('').trim()
        this.fragments = []
        this.frameLength = 0
        if (block) blocks.push(block)
        start = newlines.lastIndex
      } else {
        this.frameLength += match[0].length
        if (this.frameLength > this.maxFrameLength) throw new Error('码道对话流单帧超过大小限制')
      }
      cursor = newlines.lastIndex
    }
    const remaining = text.length - cursor
    this.lineLength += remaining
    this.frameLength += remaining
    if (this.frameLength > this.maxFrameLength) throw new Error('码道对话流单帧超过大小限制')
    if (start < text.length) this.fragments.push(text.slice(start))
    return blocks
  }

  /** Return an unterminated final frame and reset this decoder for reuse. */
  finish() {
    const rest = this.fragments.join('')
    this.fragments = []
    this.lineLength = 0
    this.skipLf = false
    this.dropLf = false
    this.frameLength = 0
    return rest
  }
}

/**
 * Parse one SSE payload.
 * @param {string} data the text after `data:`, already joined.
 * @returns {ParsedEvent} whatever the frame carries; empty when unrecognised.
 */
export function parseStreamEvent(data) {
  const trimmed = data.trim()
  if (trimmed === '') return {}
  if (trimmed === '[DONE]') return { done: true }

  let obj
  try {
    obj = JSON.parse(trimmed)
  } catch {
    return {}
  }
  if (obj === null || typeof obj !== 'object') return {}

  /** @type {ParsedEvent} */
  const out = {}

  // An upstream failure can arrive as a normal-looking frame.
  if (obj.error) {
    return errorEvent(obj)
  }

  // ── OpenAI chat-completions chunk ────────────────────────────────────────
  if (Array.isArray(obj.choices)) {
    // Usage arrives on its own frame with an empty `choices` array.
    if (obj.usage) out.usage = readUsage(obj.usage)

    const choice = obj.choices[0]
    if (!choice) return out

    const delta = choice.delta ?? choice.message ?? {}
    if (typeof delta.content === 'string' && delta.content !== '') out.text = delta.content
    if (typeof delta.reasoning_content === 'string' && delta.reasoning_content !== '') {
      out.reasoning = delta.reasoning_content
    }
    if (typeof delta.reasoning === 'string' && delta.reasoning !== '') out.reasoning = delta.reasoning
    // Tool calls must pass through untouched: dropping them loses every
    // action the model asked for and surfaces as `finish_reason: tool_calls`
    // with empty content, which the host reports as a broken response.
    if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
      out.toolCalls = delta.tool_calls
    }
    if (typeof choice.finish_reason === 'string' && choice.finish_reason !== '') out.finish = choice.finish_reason
    return out
  }

  // ── ai-sdk event shapes ──────────────────────────────────────────────────
  const type = typeof obj.type === 'string' ? obj.type : ''
  if (type === 'text-delta' || type === 'text_delta') {
    const text = obj.delta ?? obj.textDelta ?? obj.text
    if (typeof text === 'string') out.text = text
    return out
  }
  if (type === 'reasoning' || type === 'reasoning-delta') {
    const reasoning = obj.delta ?? obj.textDelta ?? obj.text
    if (typeof reasoning === 'string') out.reasoning = reasoning
    return out
  }
  if (type === 'finish' || type === 'finish-step') {
    const finish = obj.finishReason ?? obj.finish_reason ?? 'stop'
    if (typeof finish === 'string' && finish !== '') out.finish = finish
    if (obj.usage) out.usage = readUsage(obj.usage)
    return out
  }
  if (type === 'error') {
    return errorEvent(obj)
  }
  if (type === 'message.part.updated') {
    const part = obj.part ?? obj.properties?.part ?? {}
    if (part.type === 'text' && typeof part.text === 'string') out.text = part.text
    if (part.type === 'reasoning' && typeof part.text === 'string') out.reasoning = part.text
    return out
  }

  return out
}

/** Keep provider codes separate from the message used for diagnostics. */
function errorEvent(value) {
  const failure = readProviderFailure(value)
  return {
    error: failure.message || 'upstream stream error',
    ...(failure.code === undefined ? {} : { errorCode: failure.code }),
    ...(failure.type === undefined ? {} : { errorType: failure.type }),
  }
}

/** Normalise a usage object, accepting both snake_case and camelCase. */
function readUsage(usage) {
  const count = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0
  return {
    inputTokens: count(usage.prompt_tokens ?? usage.promptTokens ?? usage.inputTokens),
    outputTokens: count(usage.completion_tokens ?? usage.completionTokens ?? usage.outputTokens),
    totalTokens: count(usage.total_tokens ?? usage.totalTokens),
  }
}
