import { failureHttpStatus, isNegativeFlag, readProviderFailure } from '../provider-errors.js'

/**
 * Server-sent-event parsing for the 码道 chat stream.
 *
 * The gateway streams OpenAI-shaped chunks (`data: {...}`), so the parser
 * reads that shape first and keeps a tolerant fallback for an ai-sdk-shaped
 * event, which the same endpoint has been observed to emit. Valid extension
 * events can be ignored; malformed data must never disappear from a reply.
 */

export type ParsedEvent = {
  text?: string
  reasoning?: string
  toolCalls?: Array<{ index?: number; id?: string; type?: string; function?: { name?: string; arguments?: string } }>
  finish?: string
  /** A completed intermediate step, not the response. */
  stepFinish?: string
  usage?: import('@deepseek-ai/dsh-llm').TokenUsage
  error?: string
  errorStatus?: number
  errorCode?: string
  errorType?: string
  errorScope?: string
  done?: boolean
}

/** Count every string that can be accumulated into a Host content block. */
export function completionByteLength(event: ParsedEvent) {
  const bytes = (value: unknown) => typeof value === 'string' ? Buffer.byteLength(value, 'utf8') : 0
  let size = bytes(event.text) + bytes(event.reasoning)
  for (const call of event.toolCalls ?? []) {
    size += bytes(call?.id) + bytes(call?.function?.name) + bytes(call?.function?.arguments)
  }
  return size
}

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
export function splitSseEvents(buffer: string) {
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
  #fragments: string[] = []
  #pages: string[] = []
  #frameBytes = 0
  #highSurrogate = false
  #lineHasText = false
  #trailingCR?: 'line' | 'separator'
  readonly #maxFrameBytes: number

  constructor(maxFrameBytes = 16 * 1024 * 1024) {
    if (maxFrameBytes !== Infinity && (!Number.isSafeInteger(maxFrameBytes) || maxFrameBytes < 0)) {
      throw new RangeError('单帧字节限制必须是非负整数')
    }
    this.#maxFrameBytes = maxFrameBytes
  }

  #append(text: string) {
    if (!text) return
    // TextDecoder emits complete code points, but callers can also split a
    // string between surrogate halves. Two lone halves count as 6 bytes vs 4.
    const first = text.charCodeAt(0)
    const paired = this.#highSurrogate && first >= 0xdc00 && first <= 0xdfff
    this.#frameBytes += Buffer.byteLength(text) - (paired ? 2 : 0)
    if (this.#frameBytes > this.#maxFrameBytes) {
      this.#reset()
      throw new StreamProtocolError('码道对话流单帧超过大小限制')
    }
    const last = text.charCodeAt(text.length - 1)
    this.#highSurrogate = last >= 0xd800 && last <= 0xdbff
    this.#fragments.push(text)
    // Coalesce batches without repeatedly copying the full accumulated frame.
    if (this.#fragments.length === 1024) {
      this.#pages.push(this.#fragments.join(''))
      this.#fragments.length = 0
    }
  }

  #reset() {
    this.#pages.length = 0
    this.#fragments.length = 0
    this.#frameBytes = 0
    this.#highSurrogate = false
    this.#lineHasText = false
    this.#trailingCR = undefined
  }

  push(text: string): string[] {
    const blocks: string[] = []
    let start = 0, cursor = 0
    if (this.#trailingCR && text.length > 0) {
      if (text.charCodeAt(0) === 10) {
        cursor = 1
        if (this.#trailingCR === 'separator') start = 1
      }
      this.#trailingCR = undefined
    }
    // Let the native regexp engine skip ordinary payload text. Only newline
    // boundaries need JS state handling, independent of the frame's length.
    const newlines = /\r\n|\r|\n/g
    newlines.lastIndex = cursor
    let match
    while ((match = newlines.exec(text)) !== null) {
      const blank = !this.#lineHasText && match.index === cursor
      this.#lineHasText = false
      if (blank) {
        this.#append(text.slice(start, match.index))
        const block = this.finish().trim()
        if (block) blocks.push(block)
        start = newlines.lastIndex
      }
      if (match[0] === '\r' && newlines.lastIndex === text.length) this.#trailingCR = blank ? 'separator' : 'line'
      cursor = newlines.lastIndex
    }
    if (cursor < text.length) this.#lineHasText = true
    this.#append(text.slice(start))
    return blocks
  }

  /** Return an unterminated final frame and reset this decoder for reuse. */
  finish() {
    const rest = this.#pages.length
      ? this.#pages.concat(this.#fragments).join('')
      : this.#fragments.join('')
    this.#reset()
    return rest
  }
}

/** Explicit upstream failures are never successful stop reasons. */
export function isFailureFinish(value: unknown) {
  return typeof value === 'string' && /^(?:fail|failed|failure|error|partial_success|abort|aborted|cancelled|canceled)$/i.test(value.trim())
}

function failedCode(code: unknown) {
  if (code == null || code === 0 || code === 200) return false
  return typeof code !== 'string' || !['', '0', '200', 'SUCCESS'].includes(code.trim().toUpperCase())
}

type WireObject = Record<string, unknown>
function isRecord(value: unknown): value is WireObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Parse one SSE payload.
 * @param {string} data the text after `data:`, already joined.
 * @param {string} [eventType] explicit SSE event name, when provided.
 * @returns {ParsedEvent} whatever the frame carries; empty when unrecognised.
 */
export function parseStreamEvent(data: string, eventType = ''): ParsedEvent {
  const trimmed = data.trim()
  if (eventType === 'error') return errorEvent(trimmed)
  if (trimmed === '') return {}
  if (trimmed === '[DONE]') return { done: true }

  let obj: unknown
  try {
    obj = JSON.parse(trimmed)
  } catch {
    throw new StreamProtocolError('码道对话流包含损坏的 JSON 数据帧')
  }
  if (!isRecord(obj)) {
    throw new StreamProtocolError('码道对话流数据帧必须为对象')
  }

  const out: ParsedEvent = {}
  const usage = isRecord(obj.usage) ? obj.usage : undefined

  // Typed extension events may have their own non-business "code" field.
  const envelope = !obj.type || obj.choices !== undefined || obj.error_code != null || obj.error_msg != null
  const status = failureHttpStatus({ status: obj.status, statusCode: obj.statusCode })
  if (obj.error || isFailureFinish(obj.type) || isNegativeFlag(obj.success) || isNegativeFlag(obj.ok) ||
    isFailureFinish(obj.status) || (typeof obj.status === 'string' && /^(?:denied|rejected)$/i.test(obj.status.trim())) ||
    (status !== undefined && status >= 400) || failedCode(obj.error_code) || (envelope && failedCode(obj.code))) {
    return errorEvent(obj)
  }

  // ── OpenAI chat-completions chunk ────────────────────────────────────────
  if (obj.choices !== undefined && !Array.isArray(obj.choices)) throw new StreamProtocolError('码道对话流 choices 字段无效')
  if (Array.isArray(obj.choices)) {
    // Usage arrives on its own frame with an empty `choices` array.
    if (usage) out.usage = readUsage(usage)

    const choice: unknown = obj.choices[0]
    if (choice === undefined) return out
    if (!isRecord(choice)) throw new StreamProtocolError('码道对话流 choice 数据无效')

    const delta = choice.delta ?? choice.message ?? {}
    if (!isRecord(delta)) throw new StreamProtocolError('码道对话流增量数据无效')
    for (const field of ['content', 'reasoning_content', 'reasoning']) {
      if (delta[field] != null && typeof delta[field] !== 'string') throw new StreamProtocolError(`码道对话流 ${field} 字段无效`)
    }
    if (delta.tool_calls != null && !Array.isArray(delta.tool_calls)) throw new StreamProtocolError('码道对话流工具调用字段无效')
    // Legacy function_call deltas represent exactly one call, without an id.
    if (delta.function_call != null) {
      if (!isRecord(delta.function_call) || (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0)) {
        throw new StreamProtocolError('码道对话流工具调用字段无效')
      }
      out.toolCalls = [{ index: 0, function: delta.function_call }]
    }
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
      // Keep malformed elements intact for the adapter's per-call validation.
      const calls: NonNullable<ParsedEvent['toolCalls']> = delta.tool_calls
      if (choice.delta == null) {
        const used = new Set(calls.flatMap(call =>
          call && typeof call === 'object' && !Array.isArray(call) && Number.isSafeInteger(call.index) ? [call.index] : []))
        let next = 0
        out.toolCalls = calls.map(call => {
          if (!call || typeof call !== 'object' || Array.isArray(call) || call.index !== undefined) return call
          while (used.has(next)) next += 1
          used.add(next)
          return { ...call, index: next++ }
        })
      } else out.toolCalls = calls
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
    if (usage) out.usage = readUsage(usage)
    return out
  }
  if ((!type || type === 'usage') && usage) {
    out.usage = readUsage(usage)
  }
  if (type === 'message.part.updated') {
    throw new StreamProtocolError('码道对话流返回了不支持的消息快照事件')
  }

  return out
}

/** Kept independent of transport so parsing never retries or mutates a request. */
export class StreamProtocolError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'StreamProtocolError'
  }
}

/** Keep provider codes separate from the message used for diagnostics. */
function errorEvent(value: unknown): ParsedEvent {
  const failure = readProviderFailure(value)
  return {
    error: failure.message || 'upstream stream error',
    ...(failure.status === undefined ? {} : { errorStatus: failure.status }),
    ...(failure.code === undefined ? {} : { errorCode: failure.code }),
    ...(failure.type === undefined ? {} : { errorType: failure.type }),
    ...(failure.scope === undefined ? {} : { errorScope: failure.scope }),
  }
}

/** Convert wire usage into the Host's disjoint input/cache buckets. */
function readUsage(usage: WireObject): NonNullable<ParsedEvent['usage']> {
  // Validate each alias before choosing it: an invalid primary field must not
  // hide a valid fallback, and an explicit zero must win over later aliases.
  const count = (...values: unknown[]) => {
    const value = values.find((value): value is number => typeof value === 'number' && value >= 0 && value <= Number.MAX_SAFE_INTEGER)
    return value === undefined ? undefined : Math.floor(value)
  }
  const details = (value: unknown) => isRecord(value) ? value : undefined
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
    details(usage.output_tokens_details)?.reasoning_tokens, details(usage.outputTokensDetails)?.reasoningTokens,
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
  const totalConsistent = total !== undefined && (completeInput && output !== undefined ? total === knownTotal : total >= knownTotal)
  return {
    inputTokens: uncached,
    outputTokens: output ?? 0,
    ...(total === undefined || !totalConsistent ? {} : { totalTokens: total }),
    ...(cacheRead === undefined ? {} : { cacheReadTokens: cacheRead }),
    ...(cacheWrite === undefined ? {} : { cacheWriteTokens: cacheWrite }),
    ...(reasoning === undefined ? {} : { reasoningTokens: reasoning }),
  }
}
