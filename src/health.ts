import { accountSwitchReason } from './pool.js'

const NETWORK_CODES = new Set([
  'ETIMEDOUT', 'NETWORK_ERROR', 'ECONNREFUSED', 'ENOTFOUND', 'ECONNRESET',
  'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET',
])

/** Fixed, actionable health categories; never persist error text or credentials. */
export function accountHealth({ error, credit, checkedAt = Date.now() }: { error?: any; credit?: any; checkedAt?: number } = {}) {
  let state = 'unknown'
  if (error) {
    const code = String(error.code ?? '')
    const codes = [code, error.providerCode, error.providerType]
      .filter((value): value is string => typeof value === 'string')
      .map(value => value.trim().toUpperCase().replace(/[ -]+/g, '_'))
    const text = String(error.message ?? '').toLowerCase()
    const parseStatus = (value: unknown) => {
      const numeric = Number(value)
      return Number.isInteger(numeric) && numeric > 0 ? numeric : undefined
    }
    const status = parseStatus(error.status) ?? parseStatus(error.statusCode) ?? parseStatus(text.match(/http\s*(\d{3})/)?.[1]) ?? 0
    const capacity = codes.some(value => /^MODEL_(?:BUSY|OVERLOAD|RATE_LIMIT|QUOTA)/.test(value)) ||
      /\bmodel\b.{0,16}\b(?:busy|overload(?:ed)?|rate.limit|quota)\b|模型.{0,12}(?:繁忙|拥堵|限流|额度不足)/.test(text)
    const credentials = codes.some(value => /^(?:AUTHENTICATION_ERROR|PERMISSION_DENIED|ACCESS_DENIED|FORBIDDEN|UNAUTHORIZED|INVALID_(?:API_KEY|CREDENTIALS))$/.test(value))
    const quota = codes.some(value => /^(?:INSUFFICIENT_(?:QUOTA|BALANCE|CREDITS?)|BILLING_HARD_LIMIT_REACHED|PAYMENT_REQUIRED)$/.test(value))
    const network = status === 408 || codes.some(value => NETWORK_CODES.has(value)) ||
      ['AbortError', 'TimeoutError'].includes(error.name) || /fetch failed|network|timeout|timed out|无法连接|网络|超时/.test(text)
    const accountReason = accountSwitchReason(error)
    if (status === 401 || status === 403 || credentials || error.name === 'AccountStoreError') state = 'credentials'
    else if (['ETIMEDOUT', 'NETWORK_ERROR'].includes(code)) state = 'network'
    else if (status >= 500 && status <= 599 || code === 'INVALID_RESPONSE' || capacity) state = 'gateway'
    else if (accountReason) state = accountReason
    else if (quota || /insufficient[ _-]quota|quota.*exceed/.test(text)) state = 'insufficient'
    else if (status === 429 || codes.includes('RATE_LIMITED') || /rate.?limit|throttl|限流/.test(text)) state = 'rate_limited'
    else if (network) state = 'network'
    else if (['CredentialError', 'StsError'].includes(error.name) || /expired.*token|invalid.*(credential|access.?key)|凭证.*(失效|过期)/.test(text)) state = 'credentials'
    else state = 'gateway'
  } else if (Number.isFinite(credit?.remain)) state = credit.remain <= 0 ? 'insufficient' : 'available'
  return { state, checkedAt, action: state === 'credentials' ? 'credentials' : state === 'insufficient' ? 'switch' : 'recheck' }
}
