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
 * @property {import('@deepseek-ai/dsh-llm').TokenUsage} [usage] disjoint Host token counts.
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
 * @param {string} [eventType] explicit SSE event name, when provided.
 * @returns {ParsedEvent} whatever the frame carries; empty when unrecognised.
 */
export function parseStreamEvent(data, eventType = '') {
  const trimmed = data.trim()
  if (eventType === 'error') return errorEvent(trimmed)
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
  if (obj.error || obj.type === 'error' || obj.success === false || obj.ok === false ||
    (obj.error_code != null && ![0, '0', '', 'SUCCESS', 'success'].includes(obj.error_code))) {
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
    if (choice.finish_reason != null && choice.finish_reason !== '') {
      if (typeof choice.finish_reason !== 'string' || !choice.finish_reason.trim()) throw new StreamProtocolError('码道对话流完成原因无效')
      out.finish = choice.finish_reason.trim()
    }
    if (typeof delta.content === 'string' && delta.content !== '') out.text = delta.content
    if (typeof delta.reasoning_content === 'string' && delta.reasoning_content !== '') {
      out.reasoning = delta.reasoning_content
    }
    if (typeof delta.reasoning === 'string' && delta.reasoning !== '') out.reasoning = delta.reasoning
    // Complete messages omit stream indexes; their array order supplies the
    // identity that fragmented deltas already carry explicitly.
    if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
      if (choice.delta == null) {
        const used = new Set(delta.tool_calls.flatMap(call =>
          call && typeof call === 'object' && !Array.isArray(call) && Number.isSafeInteger(call.index) ? [call.index] : []))
        let next = 0
        out.toolCalls = delta.tool_calls.map(call => {
          if (!call || typeof call !== 'object' || Array.isArray(call) || call.index !== undefined) return call
          while (used.has(next)) next += 1
          used.add(next)
          return { ...call, index: next++ }
        })
      } else out.toolCalls = delta.tool_calls
    }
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
    if (typeof finish !== 'string' || !finish.trim()) throw new StreamProtocolError('码道对话流完成原因无效')
    if (type === 'finish') out.finish = finish.trim()
    else out.stepFinish = finish.trim()
    if (obj.usage) out.usage = readUsage(obj.usage)
    return out
  }
  if ((!type || type === 'usage') && obj.usage && typeof obj.usage === 'object' && !Array.isArray(obj.usage)) {
    out.usage = readUsage(obj.usage)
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

/** Convert wire usage into the Host's disjoint input/cache buckets. */
function readUsage(usage) {
  // Validate each alias before choosing it: an invalid primary field must not
  // hide a valid fallback, and an explicit zero must win over later aliases.
  const count = (...values) => {
    const value = values.find(value => typeof value === 'number' && value >= 0 && value <= Number.MAX_SAFE_INTEGER)
    return value === undefined ? undefined : Math.floor(value)
  }
  const details = value => value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined
  const promptDetails = details(usage.prompt_tokens_details)
  const camelPromptDetails = details(usage.promptTokensDetails)
  const responseDetails = details(usage.input_tokens_details)
  const camelResponseDetails = details(usage.inputTokensDetails)
  const outputDetails = details(usage.completion_tokens_details)
  const camelOutputDetails = details(usage.completionTokensDetails)
  let cacheRead = count(
    promptDetails?.cached_tokens, promptDetails?.cachedTokens,
    camelPromptDetails?.cached_tokens, camelPromptDetails?.cachedTokens,
    responseDetails?.cached_tokens, responseDetails?.cachedTokens,
    camelResponseDetails?.cached_tokens, camelResponseDetails?.cachedTokens,
    usage.cached_tokens, usage.cachedTokens,
    usage.cache_read_input_tokens, usage.prompt_cache_hit_tokens, usage.cacheReadTokens,
  )
  let cacheWrite = count(
    promptDetails?.cache_write_tokens, promptDetails?.cache_creation_tokens, promptDetails?.cacheWriteTokens,
    camelPromptDetails?.cache_write_tokens, camelPromptDetails?.cache_creation_tokens, camelPromptDetails?.cacheWriteTokens,
    responseDetails?.cache_write_tokens, responseDetails?.cacheWriteTokens,
    camelResponseDetails?.cache_write_tokens, camelResponseDetails?.cacheWriteTokens,
    usage.cache_creation_input_tokens, usage.cacheWriteTokens,
  )
  const output = count(usage.completion_tokens, usage.completionTokens, usage.output_tokens, usage.outputTokens)
  let reasoning = count(
    outputDetails?.reasoning_tokens, outputDetails?.reasoningTokens,
    camelOutputDetails?.reasoning_tokens, camelOutputDetails?.reasoningTokens,
    usage.output_tokens_details?.reasoning_tokens, usage.outputTokensDetails?.reasoningTokens,
    usage.reasoning_tokens, usage.reasoningTokens,
  )

  // OpenAI/DeepSeek prompt counts include cache reads and writes. Responses'
  // input_tokens_details also describes an aggregate input count.
  // Anthropic input_tokens and Host inputTokens, without those detail shapes,
  // already exclude cache buckets and must not have them subtracted again.
  const prompt = count(usage.prompt_tokens, usage.promptTokens)
  const input = count(usage.input_tokens, usage.inputTokens)
  const aggregateInput = prompt ?? (responseDetails !== undefined || camelResponseDetails !== undefined ? input : undefined)
  let uncached = prompt ?? input ?? 0
  if (aggregateInput !== undefined) {
    // Inconsistent detail counts cannot exceed their aggregate. Prefer reads,
    // then bound writes by the remaining input; all buckets stay nonnegative.
    if (cacheRead !== undefined) cacheRead = Math.min(cacheRead, aggregateInput)
    if (cacheWrite !== undefined) cacheWrite = Math.min(cacheWrite, aggregateInput - (cacheRead ?? 0))
    uncached = aggregateInput - (cacheRead ?? 0) - (cacheWrite ?? 0)
  }
  if (reasoning !== undefined && output !== undefined) reasoning = Math.min(reasoning, output)

  const total = count(usage.total_tokens, usage.totalTokens)
  const knownInput = aggregateInput ?? (uncached + (cacheRead ?? 0) + (cacheWrite ?? 0))
  const knownTotal = knownInput + (output ?? reasoning ?? 0)
  const completeInput = aggregateInput !== undefined || input !== undefined && cacheRead !== undefined && cacheWrite !== undefined
  // Missing buckets are unknown, not confirmed zero: a partial report only
  // establishes a lower bound. Complete aggregates must match exactly.
  const totalConsistent = completeInput && output !== undefined ? total === knownTotal : total >= knownTotal
  return {
    inputTokens: uncached,
    outputTokens: output ?? 0,
    ...(total === undefined || !totalConsistent ? {} : { totalTokens: total }),
    ...(cacheRead === undefined ? {} : { cacheReadTokens: cacheRead }),
    ...(cacheWrite === undefined ? {} : { cacheWriteTokens: cacheWrite }),
    ...(reasoning === undefined ? {} : { reasoningTokens: reasoning }),
  }
}
