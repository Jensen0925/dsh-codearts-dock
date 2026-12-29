/** Provider error facts retained before rendering or truncating diagnostics. */
export type ProviderFailure = {
  message: string
  status?: number
  code?: string
  type?: string
  scope?: string
}

export const CONTEXT_WINDOW_EXCEEDED_CODE = 'CONTEXT_WINDOW_EXCEEDED'

const scalarText = (value: unknown): string | undefined =>
  typeof value === 'string' || typeof value === 'number' ? String(value) : undefined

/** Zero and blank placeholders must not hide the transport's actual status. */
export function failureHttpStatus(error: { status?: unknown; statusCode?: unknown; message?: unknown }): number | undefined {
  for (const value of [error.status, error.statusCode]) {
    if (typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599) return value
    if (typeof value === 'string' && /^[1-5]\d{2}$/.test(value.trim())) return Number(value)
  }
  const match = typeof error.message === 'string' && /\bHTTP\s*([1-5]\d{2})\b/i.exec(error.message)
  return match ? Number(match[1]) : undefined
}

export const isAccountScope = (value: unknown) =>
  typeof value === 'string' && ['account', 'user', 'tenant'].includes(value.trim().toLowerCase())

export const isNegativeFlag = (value: unknown) => value === false || value === 0 ||
  typeof value === 'string' && /^(?:0|false)$/i.test(value.trim())

/** A successful HTTP response may still reject the account or catalog operation. */
export function readBusinessFailure(body: unknown) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return
  const value = body as Record<string, any>
  const rejected = [value.code, value.error_code, value.errorCode, value.error?.code].find(code =>
    code != null && code !== 0 && code !== 200 &&
    (typeof code !== 'string' || !/^(?:0|200|success)$/i.test(code.trim())))
  const status = failureHttpStatus({ status: value.status, statusCode: value.statusCode })
  const failed = status !== undefined && status >= 400 ||
    typeof value.status === 'string' && /^(?:fail|failed|failure|error|partial_success|denied|rejected|aborted|cancelled|canceled)$/i.test(value.status.trim())
  if (!isNegativeFlag(value.ok) && !isNegativeFlag(value.success) && !failed && !value.error && rejected === undefined) return
  return {
    code: scalarText(rejected),
    status: status !== undefined && status >= 400 ? status : failureHttpStatus({ status: rejected }),
  }
}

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
  // Only structured error statuses belong to the envelope. A successful
  // wrapper can still contain a failed provider request.
  const status = [body, nested].map(item => failureHttpStatus({ status: item?.status, statusCode: item?.statusCode }))
    .find(value => value !== undefined && value >= 400)
  // A conflicting wrapper or an unrecognised explicit scope rules out account rotation.
  const scopes = [nested?.scope, body.scope].filter(scope => scope !== undefined)
    .map(scope => typeof scope === 'string' && scope.trim() ? scope.trim().toLowerCase() : 'unknown')
  const scope = scopes.find(value => !isAccountScope(value)) ?? scopes[0]
  const message = scalarText(nested?.message ?? body.error_msg ?? body.msg ?? body.message)
    ?? (typeof body.error === 'string' ? body.error : JSON.stringify(parsed))
  return { message, ...(status === undefined ? {} : { status }), ...(code === undefined ? {} : { code }),
    ...(type === undefined ? {} : { type }), ...(scope ? { scope } : {}) }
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

/** Only explicit transient semantics justify replaying an in-band failure. */
export function providerRetryCode(failure: ProviderFailure): 'RATE_LIMITED' | 'PROVIDER_ERROR' | undefined {
  const facts = [failure.code, failure.type].filter((value): value is string => typeof value === 'string')
    .map(value => value.trim().toLowerCase().replace(/[ -]+/g, '_'))
  if (facts.some(value => /^(?:insufficient_(?:quota|credits?|balance)|billing_hard_limit_reached|payment_required|(?:account|user|tenant)_quota_(?:exhausted|exceeded))$/.test(value))) return undefined
  if (facts.some(value => /^(?:(?:(?:account|user|tenant)_)?rate_limit(?:ed|_exceeded|_error)?|too_many_requests|(?:request_)?throttl(?:ed|ing)(?:_error)?)$/.test(value))) return 'RATE_LIMITED'
  if (facts.some(value => /^(?:service_unavailable|temporarily_unavailable|server_error|internal_server_error|overloaded(?:_error)?|(?:model|server|engine)_overloaded|gateway_timeout|upstream_timeout)$/.test(value))) return 'PROVIDER_ERROR'
  // Do not infer retryability from arbitrary business messages carrying a code.
  if (facts.length) return undefined
  if (/\btoo many requests\b|请求过于频繁|请求频率过高|请求被限流/i.test(failure.message)) return 'RATE_LIMITED'
  if (/\b(?:service|server|model) (?:is )?(?:temporarily unavailable|overloaded)\b|服务暂时不可用|模型(?:当前)?(?:繁忙|拥堵)/i.test(failure.message)) return 'PROVIDER_ERROR'
  return undefined
}

/** Render only after extracting all facts from the full provider response. */
export function providerFailureSummary(failure: ProviderFailure): string {
  const metadata = [
    failure.code === undefined ? '' : `code ${failure.code}`,
    failure.type === undefined || failure.type === failure.code ? '' : `type ${failure.type}`,
  ].filter(Boolean).join(', ')
  return `${metadata ? ` (${metadata})` : ''}${failure.message ? `：${failure.message.slice(0, 300)}` : ''}`
}
