/** OfficeAce subscriptions belong to the browser-authorized account only. */
import { createHash, createHmac } from 'node:crypto'
import type { Token } from '../browser-auth.js'
import { waitWithSignal } from '../adapter.js'
import { readResponseText } from '../http-response.js'
import { InputError } from '../preferences.js'
import { canonicalUri, formatSdkDate } from '../protocol/sign.js'

type SubscriptionToken = Token & { projectId?: string }
const SUBSCRIPTION = 'https://officeace.cn-southwest-2.huaweicloud-agentarts.com/v1/subscription'
const ALGORITHM = 'V11-HMAC-SHA256'
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

/** Only sign the two fixed subscription paths. The chat gateway, custom URLs
 * and refresh tokens are never used for either operation. */
function subscriptionRequest(token: SubscriptionToken, claim: boolean) {
  const url = new URL(claim ? SUBSCRIPTION + '/bonus/claim' : SUBSCRIPTION)
  const method = claim ? 'POST' : 'GET'
  const body = claim ? '{}' : undefined
  const date = formatSdkDate()
  const headers: Record<string, string> = {
    host: url.host, 'x-sdk-date': date, 'x-security-token': token.securityToken.trim(), 'x-subscription-type': 'v2',
  }
  if (token.projectId) headers['x-project-id'] = token.projectId
  if (claim) headers['content-type'] = 'application/json'
  const names = Object.keys(headers).sort()
  const signed = names.join(';')
  const block = names.map(name => `${name}:${headers[name]}\n`).join('')
  const canonical = [method, canonicalUri(url.pathname), '', block, signed, sha256(body ?? '')].join('\n')
  const scope = date.slice(0, 8) + '/cn-southwest-2/apic'
  const payload = [ALGORITHM, date, scope, sha256(canonical)].join('\n')
  const seed = createHmac('sha256', token.ak).update(token.sk).digest()
  // V11 uses the hexadecimal representation of the scoped key for the final MAC.
  const key = createHmac('sha256', seed).update(scope).update(Uint8Array.of(1)).digest('hex')
  const signature = createHmac('sha256', key).update(payload).digest('hex')
  headers.authorization = `${ALGORITHM} Credential=${token.ak}/${scope}, SignedHeaders=${signed}, Signature=${signature}`
  return { url: url.href, method, headers, body }
}

function checkResult(value: any) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.error || value.ok === false || value.success === false
    || [value.code, value.error_code].some(code => code != null && ![0, '0', 200, '200', 'SUCCESS', 'success'].includes(code))
    || typeof value.status === 'string' && /^(fail|failed|failure|error|partial_success)$/i.test(value.status.trim())) {
    throw new InputError('果办未返回有效的积分操作结果，请核对授权和订阅状态')
  }
}

async function subscription(token: SubscriptionToken, claim: boolean, caller: AbortSignal) {
  const signal = AbortSignal.any([caller, AbortSignal.timeout(30_000)])
  let result: any
  try {
    signal.throwIfAborted()
    const { url, ...init } = subscriptionRequest(token, claim)
    const options = {
      ...init, signal, redirect: 'error', cache: 'no-store', credentials: 'omit',
    } as const
    const response: Response = await waitWithSignal(fetch(url, options), signal)
    if (!response.ok || response.redirected) {
      void response.body?.cancel().catch(() => {})
      throw new Error()
    }
    const text = await readResponseText(response, 1024 * 1024, signal)
    result = claim && !text.trim() ? { bonus_skus: [] } : JSON.parse(text)
  } catch {
    // A claim can have succeeded even when its response was lost. Do not replay it.
    throw new InputError(claim ? '无法确认果办签到结果，请先查询积分' : '果办积分查询失败，请检查网络和账号授权')
  }
  checkResult(result)
  if ('data' in result) checkResult(result.data)
  return result.data ?? result
}

function points(value: unknown): number {
  if (typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value.trim())) value = Number(value)
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > Number.MAX_SAFE_INTEGER) {
    throw new InputError('果办返回的积分数值无效，请稍后重新查询')
  }
  return value
}

function rows(value: unknown): Record<string, any>[] {
  if (!Array.isArray(value) || !value.every(item => item && typeof item === 'object' && !Array.isArray(item))) {
    throw new InputError('果办未返回有效的积分明细，请稍后重新查询')
  }
  return value
}

export async function readOfficeCredits(token: SubscriptionToken, signal: AbortSignal): Promise<{ credits: number }> {
  const result = await subscription(token, false, signal)
  const now = Date.now()
  let credits = 0
  let found = false
  function count(total: unknown, used: unknown, expiry: unknown) {
    found = true
    if (expiry != null && expiry !== '') {
      const time = typeof expiry === 'string' ? Date.parse(expiry) : NaN
      if (!Number.isFinite(time)) throw new InputError('果办返回的积分有效期无效，请稍后重新查询')
      if (time <= now) return
    }
    credits += Math.max(0, points(total) - points(used))
  }
  for (const plan of rows(result.skus ?? [])) {
    for (const quota of rows(plan.quotas ?? [])) {
      if (quota.sku_attr_code === 'officeace_points') {
        count(quota.sku_value, quota.current_value, quota.expired_time ?? plan.expired_time)
      }
    }
  }
  for (const bonus of rows(result.bonus_skus ?? [])) {
    if (bonus.status != null && bonus.status !== 'SUBSCRIBED') continue
    count(bonus.points, bonus.current_value, bonus.expired_time)
  }
  if (!found) throw new InputError('果办未返回积分余额，请检查当前账号是否已开通果办')
  return { credits: points(credits) }
}

export async function claimOfficeCredits(token: SubscriptionToken, signal: AbortSignal): Promise<{ claimed: number; already: boolean }> {
  const result = await subscription(token, true, signal)
  const bonuses = rows(result.bonus_skus)
  const claimed = bonuses.reduce((total, bonus) => total + points(bonus.points), 0)
  return { claimed: points(claimed), already: bonuses.length === 0 }
}
