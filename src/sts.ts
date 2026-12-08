/**
 * Exchange a permanent Huawei Cloud AK/SK pair for temporary STS credentials.
 *
 * Endpoint: POST /v3.0/OS-CREDENTIAL/securitytokens
 *
 * Two facts about this exchange are counter-intuitive and both cost real
 * debugging time:
 *
 *   1. The SIGNED canonical URI carries a trailing slash; the request itself
 *      does not. A mismatch answers `401 verify ak sk signature failed`.
 *   2. The body must declare `methods: ["token"]`. `["hw_ak_sk"]` is
 *      rejected with `Unsupported method`. The AK/SK prove themselves in the
 *      signature, not in the body.
 */

import { signHuawei } from './protocol/sign.js'
import { errorMessage } from './errors.js'
import { readResponseText, ResponseSizeError } from './http-response.js'

const IAM_HOST = 'iam.cn-north-4.myhuaweicloud.com'
const IAM_REQUEST_PATH = '/v3.0/OS-CREDENTIAL/securitytokens'
/** The signed form: the request path plus a trailing slash. */
const IAM_SIGN_PATH = `${IAM_REQUEST_PATH}/`

/**
 * @typedef {object} TemporaryCredential
 * @property {string} ak temporary access key id.
 * @property {string} sk temporary secret access key.
 * @property {string} securityToken the STS token, sent as `X-Security-Token`.
 * @property {string} expiresAt ISO-8601 expiry.
 */

/** A failure from the IAM exchange, with the upstream text preserved. */
export class StsError extends Error {
  status?: number
  code?: string
  constructor(message, options: { status?: number; code?: string } = {}) {
    super(message)
    this.name = 'StsError'
    this.status = options.status
    this.code = options.code
  }
}

/**
 * Exchange permanent credentials for STS credentials.
 * @param {string} ak permanent access key id.
 * @param {string} sk permanent secret access key.
 * @param {number} [durationSeconds] requested lifetime; 3600 default, 86400 max.
 * @param {typeof fetch} [fetchImpl] fetch implementation, for tests.
 * @returns {Promise<TemporaryCredential>} the temporary triple.
 */
export async function getSts(ak, sk, durationSeconds = 3600, fetchImpl = globalThis.fetch) {
  if (typeof ak !== 'string' || typeof sk !== 'string' || !ak.trim() || !sk.trim()) {
    throw new StsError('Access Key ID 和 Secret Access Key 都要填。')
  }
  if (!Number.isInteger(durationSeconds) || durationSeconds <= 0 || durationSeconds > 86400) {
    throw new StsError('STS 有效期必须是 1 到 86400 秒之间的整数。')
  }
  const body = JSON.stringify({
    auth: {
      identity: {
        methods: ['token'],
        token: { duration_seconds: durationSeconds },
      },
    },
  })

  const headers = signHuawei({
    method: 'POST',
    host: IAM_HOST,
    path: IAM_SIGN_PATH,
    contentType: 'application/json;charset=utf8',
    body,
    ak,
    sk,
  })

  let response
  const signal = AbortSignal.timeout(30_000)
  try {
    response = await fetchImpl(`https://${IAM_HOST}${IAM_REQUEST_PATH}`, {
      method: 'POST',
      headers,
      body,
      redirect: 'error',
      signal,
    })
  } catch (error) {
    throw new StsError(`无法连接华为云 IAM（${IAM_HOST}）：${errorMessage(error)}`)
  }

  let text: string
  try { text = await readResponseText(response, 64 * 1024, signal) }
  catch (error) {
    if (error instanceof ResponseSizeError) throw new StsError('IAM 返回的响应过大。', { status: response.ok ? 502 : response.status, code: 'INVALID_RESPONSE' })
    throw new StsError('读取华为云 IAM 响应失败，请稍后重试。', { status: response.ok ? 502 : response.status, code: signal.aborted ? 'ETIMEDOUT' : 'NETWORK_ERROR' })
  }
  if (!response.ok) {
    throw new StsError(describeIamFailure(response.status, text), { status: response.status })
  }

  let payload
  try {
    payload = JSON.parse(text)
  } catch {
    throw new StsError('IAM 返回非 JSON 响应，请稍后重试。', { status: 502, code: 'INVALID_RESPONSE' })
  }

  const credential = payload?.credential
  if (![credential?.access, credential?.secret, credential?.securitytoken].every(value => typeof value === 'string' && value.trim())) {
    // A partial credential response may already contain secret fields.
    throw new StsError('IAM 响应缺少有效的 credential 字段。', { status: 502, code: 'INVALID_RESPONSE' })
  }
  if (typeof credential.expires_at !== 'string' || !Number.isFinite(Date.parse(credential.expires_at)) || Date.parse(credential.expires_at) <= Date.now()) {
    throw new StsError('IAM 返回的临时凭证有效期无效或已过期。', { status: 502, code: 'INVALID_RESPONSE' })
  }

  return {
    ak: credential.access,
    sk: credential.secret,
    securityToken: credential.securitytoken,
    expiresAt: credential.expires_at,
  }
}

/** Explain the common IAM rejections instead of relaying a raw status. */
function describeIamFailure(status, text) {
  const raw = text.slice(0, 500)
  if (status === 403 || /forbidden/i.test(text)) {
    return (
      `IAM 拒绝了这次换 STS 请求（HTTP ${status}）。常见原因：\n` +
      '  · AK/SK 不正确或已被停用 —— 到「我的凭证 → 访问密钥」核对\n' +
      '  · 短时间内换得太频繁，触发了频率限制 —— 等约 1 分钟再试\n' +
      `上游原文：${raw}`
    )
  }
  if (status === 401) {
    return `IAM 签名校验失败（HTTP 401）。AK/SK 可能抄错，或不是同一对。上游原文：${raw}`
  }
  return `IAM 换 STS 失败（HTTP ${status}）。上游原文：${raw}`
}
