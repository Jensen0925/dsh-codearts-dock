// @ts-nocheck
import { readProviderFailure } from '../provider-errors.js'

/**
 * Server-sent-event parsing for the 码道 chat stream.
 *
 * The gateway streams OpenAI-shaped chunks (`data: {...}`), so the parser
 * reads that shape first and keeps a tolerant fallback for an ai-sdk-shaped
 * event, which the same endpoint has been observed to emit. Valid extension
 * events can be ignored; malformed data must never disappear from a reply.
 */

/**
 * @typedef {object} ParsedEvent
 * @property {string} [text] visible text delta.
 * @property {string} [reasoning] reasoning delta.
 * @property {Array<object>} [toolCalls] tool-call deltas; complete messages receive positional indexes.
 * @property {string} [finish] finish reason.
 * @property {string} [stepFinish] a completed intermediate step, not the response.
 * @property {{inputTokens: number, outputTokens: number, totalTokens: number, cacheReadTokens?: number, cacheWriteTokens?: number, reasoningTokens?: number}} [usage] usage.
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
    throw new StreamProtocolError('码道对话流包含损坏的 JSON 数据帧')
  }
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new StreamProtocolError('码道对话流数据帧必须为对象')
  }

  /** @type {ParsedEvent} */
  const out = {}

  // An upstream failure can arrive as a normal-looking frame.
  if (obj.error) {
    return errorEvent(obj)
  }

  // ── OpenAI chat-completions chunk ────────────────────────────────────────
  if (obj.choices !== undefined && !Array.isArray(obj.choices)) throw new StreamProtocolError('码道对话流 choices 字段无效')
  if (Array.isArray(obj.choices)) {
    // Usage arrives on its own frame with an empty `choices` array.
    if (obj.usage) out.usage = readUsage(obj.usage)

    const choice = obj.choices[0]
    if (choice === undefined) return out
    if (!choice || typeof choice !== 'object' || Array.isArray(choice)) throw new StreamProtocolError('码道对话流 choice 数据无效')

    const delta = choice.delta ?? choice.message ?? {}
    if (typeof delta !== 'object' || Array.isArray(delta)) throw new StreamProtocolError('码道对话流增量数据无效')
    for (const field of ['content', 'reasoning_content', 'reasoning']) {
      if (delta[field] != null && typeof delta[field] !== 'string') throw new StreamProtocolError(`码道对话流 ${field} 字段无效`)
    }
    if (delta.tool_calls != null && !Array.isArray(delta.tool_calls)) throw new StreamProtocolError('码道对话流工具调用字段无效')
    if (choice.finish_reason != null && typeof choice.finish_reason !== 'string') throw new StreamProtocolError('码道对话流完成原因无效')
    if (typeof delta.content === 'string' && delta.content !== '') out.text = delta.content
    if (typeof delta.reasoning_content === 'string' && delta.reasoning_content !== '') {
      out.reasoning = delta.reasoning_content
    }
    if (typeof delta.reasoning === 'string' && delta.reasoning !== '') out.reasoning = delta.reasoning
    // Complete messages omit stream indexes; their array order supplies the
    // identity that fragmented deltas already carry explicitly.
    if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
      out.toolCalls = choice.delta == null
        ? delta.tool_calls.map((call, index) => call && typeof call === 'object' && !Array.isArray(call) && call.index === undefined ? { ...call, index } : call)
        : delta.tool_calls
    }
    if (typeof choice.finish_reason === 'string' && choice.finish_reason !== '') out.finish = choice.finish_reason
    return out
  }

  // ── ai-sdk event shapes ──────────────────────────────────────────────────
  const type = typeof obj.type === 'string' ? obj.type : ''
  if (type === 'text-delta' || type === 'text_delta') {
    const text = obj.delta ?? obj.textDelta ?? obj.text
    if (typeof text !== 'string') throw new StreamProtocolError('码道对话流正文增量无效')
    out.text = text
    return out
  }
  if (type === 'reasoning' || type === 'reasoning-delta') {
    const reasoning = obj.delta ?? obj.textDelta ?? obj.text
    if (typeof reasoning !== 'string') throw new StreamProtocolError('码道对话流思考增量无效')
    out.reasoning = reasoning
    return out
  }
  if (type === 'finish' || type === 'finish-step') {
    const finish = obj.finishReason ?? obj.finish_reason ?? 'stop'
    if (typeof finish !== 'string' || finish === '') throw new StreamProtocolError('码道对话流完成原因无效')
    if (typeof finish === 'string' && finish !== '') {
      if (type === 'finish') out.finish = finish
      else out.stepFinish = finish
    }
    if (obj.usage) out.usage = readUsage(obj.usage)
    return out
  }
  if (type === 'error') {
    return errorEvent(obj)
  }
  if (type === 'message.part.updated') {
    throw new StreamProtocolError('码道对话流返回了不支持的消息快照事件')
  }

  return out
}

/** Kept independent of transport so parsing never retries or mutates a request. */
export class StreamProtocolError extends Error {
  constructor(message) {
    super(message)
    this.name = 'StreamProtocolError'
  }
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
  // Prompt-cache and reasoning counters arrive in nested detail objects on the
  // OpenAI-compatible wire (`prompt_tokens_details.cached_tokens`,
  // `completion_tokens_details.reasoning_tokens`). Some gateways also accept
  // flat camelCase spellings; read both.
  //
  // Only attach a figure the upstream actually sent. The Host reads an absent
  // cache count as "the gateway reported no cache", while a fabricated 0 reads
  // as "the gateway confirmed a full-price miss" — so omitting is the honest
  // choice when the field is missing.
  const optional = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined
  const inputDetails = usage.prompt_tokens_details ?? usage.promptTokensDetails ?? {}
  const outputDetails = usage.completion_tokens_details ?? usage.completionTokensDetails ?? {}
  const cacheRead = optional(
    inputDetails.cached_tokens ?? inputDetails.cachedTokens
    ?? usage.cached_tokens ?? usage.cachedTokens
    ?? usage.cache_read_input_tokens ?? usage.prompt_cache_hit_tokens
    ?? usage.cacheReadTokens,
  )
  const cacheWrite = optional(
    usage.cache_creation_input_tokens ?? usage.cacheWriteTokens
    ?? inputDetails.cache_creation_tokens ?? inputDetails.cacheWriteTokens,
  )
  const reasoning = optional(
    outputDetails.reasoning_tokens ?? outputDetails.reasoningTokens
    ?? usage.reasoning_tokens ?? usage.reasoningTokens,
  )
  return {
    inputTokens: count(usage.prompt_tokens ?? usage.promptTokens ?? usage.inputTokens),
    outputTokens: count(usage.completion_tokens ?? usage.completionTokens ?? usage.outputTokens),
    totalTokens: count(usage.total_tokens ?? usage.totalTokens),
    ...(cacheRead === undefined ? {} : { cacheReadTokens: cacheRead }),
    ...(cacheWrite === undefined ? {} : { cacheWriteTokens: cacheWrite }),
    ...(reasoning === undefined ? {} : { reasoningTokens: reasoning }),
  }
}
