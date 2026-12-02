/** Provider error facts retained before rendering or truncating diagnostics. */
export type ProviderFailure = {
  message: string
  code?: string
  type?: string
}

export const CONTEXT_WINDOW_EXCEEDED_CODE = 'CONTEXT_WINDOW_EXCEEDED'

const scalarText = (value: unknown): string | undefined =>
  typeof value === 'string' || typeof value === 'number' ? String(value) : undefined

/** Read both Huawei gateway and OpenAI-compatible error envelopes. */
export function readProviderFailure(value: unknown): ProviderFailure {
  let parsed = value
  if (typeof value === 'string') {
    try { parsed = JSON.parse(value) } catch { return { message: value } }
  }
  if (parsed === null || typeof parsed !== 'object') return { message: String(parsed ?? '') }
  const body = parsed as Record<string, unknown>
  const nested = body.error !== null && typeof body.error === 'object'
    ? body.error as Record<string, unknown>
    : undefined
  // A wrapper may carry only a generic HTTP code/message; the nested error
  // identifies the provider's actual failure in OpenAI-compatible envelopes.
  const code = scalarText(nested?.code ?? body.error_code ?? body.code)
  const type = scalarText(nested?.type ?? (body.type === 'error' ? undefined : body.type))
  const message = scalarText(nested?.message ?? body.error_msg ?? body.msg ?? body.message)
    ?? (typeof body.error === 'string' ? body.error : JSON.stringify(parsed))
  return { message, ...(code === undefined ? {} : { code }), ...(type === undefined ? {} : { type }) }
}

/**
 * Match the Host's explicit context-overflow wording without requiring its
 * optional runtime package. A generic 400/413 or "request too large" is not
 * enough: recovery must only compact a request rejected by model capacity.
 */
export function providerFailureCode(failure: ProviderFailure): string | undefined {
  const detail = [failure.code, failure.type, failure.message].filter(Boolean).join(' ')
  const structured = /(?:^|[^a-z0-9])context[\s_-](?:length|window)[\s_-](?:exceed(?:ed|s)?|overflow(?:ed)?|limit[\s_-]exceeded)(?:$|[^a-z0-9])/i
  const maximum = /\b(?:maximum|max)(?:\s+(?:allowed|supported))?\s+context\s+(?:length|window)\b/i
  const tooLarge = /\b(?:request|prompt|input|messages?)\s+(?:is\s+|are\s+)?too\s+(?:large|long)\s+for\s+(?:(?:this|the)\s+)?(?:model(?:'s)?\s+)?context(?:\s+window)?\b/i
  const tooLongForModel = /\b(?:input|prompt|request)\s+(?:is\s+)?too\s+(?:long|large)\s+for\s+(?:this|the)\s+model\b/i
  const exceeds = /\b(?:input|prompt|request|messages?)\b.{0,40}\b(?:exceed(?:s|ed)?|overflows?|is\s+larger\s+than)\b.{0,40}\b(?:the\s+)?(?:model(?:'s)?\s+)?context(?:\s+(?:length|window))?\b/i
  return structured.test(detail) || maximum.test(detail) || tooLarge.test(detail)
    || tooLongForModel.test(detail) || exceeds.test(detail)
    ? CONTEXT_WINDOW_EXCEEDED_CODE
    : failure.code ?? failure.type
}

/** Render only after extracting all facts from the full provider response. */
export function providerFailureSummary(failure: ProviderFailure): string {
  const metadata = [
    failure.code === undefined ? '' : `code ${failure.code}`,
    failure.type === undefined || failure.type === failure.code ? '' : `type ${failure.type}`,
  ].filter(Boolean).join(', ')
  return `${metadata ? ` (${metadata})` : ''}${failure.message ? `：${failure.message.slice(0, 300)}` : ''}`
}
