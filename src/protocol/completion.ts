import { isFailureFinish, type ParsedEvent } from './sse.js'

export type CompletionKind = 'stop' | 'tool-calls' | 'max-tokens'

export function isTokenLimit(finish?: string): boolean {
  const reason = finish?.trim().toLowerCase()
  return reason === 'length' || reason === 'max-tokens' || reason === 'max_tokens'
}

/** Connectivity checks ask for plain text, never tools. */
export function isTextProbeEvent(event: ParsedEvent): boolean {
  return !event.toolCalls?.length &&
    (!event.finish || event.finish.trim().toLowerCase() === 'stop' || isTokenLimit(event.finish))
}

/**
 * Both gateways may send usage after the final choice. Keep just the evidence
 * needed for completion until [DONE], EOF or the footer deadline. A finish-step
 * closes a provider step and does not start that deadline.
 *
 * Tool argument and identity validation belongs to the block assembler, where
 * all fragments are available. Seeing a name here never authorizes execution.
 */
export class StreamCompletion {
  #text = false
  #reasoning = false
  #namedTool = false
  #finish?: string

  constructor(private readonly invalid: (detail: string) => Error) {}

  get finished(): boolean { return this.#finish !== undefined }
  get truncated(): boolean { return isTokenLimit(this.#finish) }

  observe(event: ParsedEvent): void {
    if (event.error || isFailureFinish(event.finish) || isFailureFinish(event.stepFinish)) {
      throw this.invalid('上游报告对话失败')
    }
    if (this.finished && (event.finish || event.stepFinish || event.text || event.reasoning || event.toolCalls?.length)) {
      throw this.invalid('对话流在最终完成信号之后继续返回内容')
    }
    if (event.text?.trim()) this.#text = true
    if (event.reasoning) this.#reasoning = true
    if (!this.#namedTool && event.toolCalls?.some(call =>
      typeof call?.function?.name === 'string' && call.function.name.trim())) this.#namedTool = true
    if (event.finish) this.#finish = event.finish.trim().toLowerCase()
  }

  /** Called after draining, so even an unusable answer retains its usage. */
  result(): CompletionKind {
    // Exhaustion can precede the first visible token or cut through a tool.
    if (this.truncated) return 'max-tokens'
    switch (this.#finish) {
      case 'tool_calls':
      case 'tool-calls':
      case 'function_call':
        if (!this.#namedTool) throw this.invalid('声明了工具调用完成，但未返回工具调用')
        return 'tool-calls'
      case 'content_filter':
      case 'content-filter':
        throw this.invalid('回复被上游过滤，未完整返回')
    }
    // Some gateways report stop even when they returned a tool call.
    if (this.#namedTool) return 'tool-calls'
    if (this.#text) return 'stop'
    throw this.invalid(this.#reasoning ? '回复仅包含思考，未收到正文或工具调用' : '回复未包含正文或工具调用')
  }
}
