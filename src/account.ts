/**
 * Read-only account facts: credit balance, identity, and the daily check-in.
 *
 * Everything here is a plain (unsealed) gateway read. None of it changes
 * account state except `claimBenefit`, which spends one real entitlement and
 * therefore runs only when a user clicks it.
 */

import { BENEFITS_PATH, BENEFIT_CLAIM_PATH, CREDIT_STATISTICS_PATH, ROLES_PATH, CURRENT_USER_PATH, GatewayError } from './gateway.js'
import { errorMessage } from './errors.js'
import { beijingDayKey } from './checkin-time.js'

/**
 * @typedef {object} CreditInfo
 * @property {number} total granted credits.
 * @property {number} used consumed credits.
 * @property {number} remain available credits.
 * @property {{amount: number, used: number, remain: number}} [basic] the base package.
 * @property {{amount: number, used: number, remain: number}} [bonus] the promotional package.
 * @property {{amount: number, used: number, remain: number}} [onDemand] pay-as-you-go.
 * @property {number} [totalTokens] lifetime chat tokens.
 */

/**
 * Read the credit balance.
 *
 * The gateway reports it as a flat list of named metrics, so the numbers have
 * to be selected by name rather than by position. The metric key is `name` —
 * reading `metric_name` yields a list of `undefined` and silently reports no
 * balance at all.
 *
 * @param {import('./gateway.js').MadaoClient} client an authenticated client.
 * @returns {Promise<CreditInfo|null>} the balance, or null when unreadable.
 */
export async function readCredit(client, { strict = false } = {}) {
  try {
    const reply = await client.getJson(CREDIT_STATISTICS_PATH)
    const metrics = reply?.metrics ?? reply?.data?.metrics ?? []
    if (!Array.isArray(metrics)) return null

    const pick = (name) => metrics.find((metric) => metric?.name === name)
    const totals = pick('usageTotalPackageCredit')
    if (!totals) return null

    const packageOf = (metric) =>
      metric
        ? {
            amount: Number(metric.package_credit_amount ?? 0),
            used: Number(metric.package_credit_used ?? 0),
            remain: Number(metric.package_credit_remain ?? 0),
          }
        : undefined

    const tokens = pick('usageTokenChatMessages')
    const plan = reply?.package
    return {
      total: Number(totals.package_credit_amount ?? 0),
      used: Number(totals.package_credit_used ?? 0),
      remain: Number(totals.package_credit_remain ?? 0),
      basic: packageOf(pick('usageBasicPackageCredit')),
      bonus: packageOf(pick('usageBonusPackageCredit')),
      onDemand: packageOf(pick('usageOnDemandPackageCredit')),
      totalTokens: tokens ? Number(tokens.usage_token_num ?? 0) : undefined,
      // Summed across packages: the headline number the card reports.
      expiringTotal:
        Number(totals.package_credit_expiring_amount ?? 0) ||
        ['usageBasicPackageCredit', 'usageBonusPackageCredit', 'usageOnDemandPackageCredit'].reduce(
          (sum, name) => sum + Number(pick(name)?.package_credit_expiring_amount ?? 0),
          0,
        ),
      ...(plan?.package_name_cn || plan?.package_name_en
        ? { plan: plan.package_name_cn ?? plan.package_name_en }
        : {}),
    }
  } catch (error) {
    if (strict) throw error
    return null
  }
}

/**
 * Read enterprise role names, when the account belongs to an enterprise.
 * @param {import('./gateway.js').MadaoClient} client an authenticated client.
 * @returns {Promise<string[]>} role names; empty for a personal account.
 */
export async function readRoles(client) {
  try {
    const reply = await client.getJson(ROLES_PATH)
    const roles = reply?.enterprise_roles ?? reply?.data?.enterprise_roles ?? []
    return Array.isArray(roles) ? roles.filter((role) => typeof role === 'string') : []
  } catch {
    return []
  }
}

/** Identify the authenticated principal with a signed, read-only upstream request. */
export async function readAccountIdentity(client): Promise<{ domainId: string; userId: string }> {
  const reply = await client.getJson(CURRENT_USER_PATH)
  const value = reply?.data ?? reply
  const domainId = value?.domain_id
  const userId = value?.user_id
  if (![domainId, userId].every(id => typeof id === 'string' && id.trim() && id.length <= 512 && !/[\u0000-\u001f\u007f]/.test(id))) {
    throw new Error('无法确认华为云账号身份，请重试。')
  }
  return { domainId: domainId.trim(), userId: userId.trim() }
}

/**
 * Decode the identity a security token carries.
 *
 * The token is a Base64 JSON document followed by a binary signature. A naive
 * "find the last `}`" slices the signature back into the JSON, because the
 * trailing bytes can contain that character, so this pairs braces instead.
 *
 * @param {string|undefined} securityToken the token from the credential.
 * @returns {{accountName?: string, domainId?: string, userId?: string, userType?: number}} identity facts.
 */
export function parseIdentity(securityToken) {
  if (!securityToken) return {}
  try {
    const raw = Buffer.from(securityToken, 'base64').toString('utf8')
    const start = raw.indexOf('{')
    if (start < 0) return {}
    const end = findJsonEnd(raw, start)
    if (end < 0) return {}
    const parsed = JSON.parse(raw.slice(start, end + 1))
    const user = parsed?.user ?? {}
    const domain = user.domain ?? {}
    return {
      accountName: domain.name ?? user.name,
      domainId: domain.id,
      userId: user.id,
      userType: typeof user.user_type === 'number' ? user.user_type : undefined,
    }
  } catch {
    return {}
  }
}

/** Find the index of the brace that closes the object opened at `start`. */
function findJsonEnd(raw, start) {
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < raw.length; i++) {
    const ch = raw[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

/**
 * @typedef {object} BenefitItem
 * @property {number} campaignId campaign identifier.
 * @property {string} title campaign title.
 * @property {string} type campaign trigger type, e.g. `USER_LOGIN`.
 * @property {string|null} triggerMode `MANUAL_CLAIM`, `AUTO_GRANT`, …
 * @property {string|null} status upstream status text.
 * @property {boolean} claimable whether it can be claimed right now.
 * @property {number} amount the campaign's full benefit amount.
 * @property {number} [pendingAmount] credits still on offer right now, if declared.
 * @property {string} unit benefit unit.
 * @property {string|null} description human description from the display config.
 * @property {string|null} expireAt ISO expiry, when one is declared.
 */

/** Pull one field out of a campaign's `displayConfig` JSON blob, if it parses. */
function displayField(displayConfig, field) {
  if (typeof displayConfig !== 'string') return null
  try {
    const parsed = JSON.parse(displayConfig)
    return typeof parsed?.[field] === 'string' ? parsed[field] : null
  } catch {
    return null
  }
}

/**
 * List the campaigns this account can see, annotating which are claimable.
 *
 * This is a read: no claim is attempted. Displaying what *can* be claimed is
 * the whole point of the list.
 *
 * The upstream list is NOT a fixed set of check-in campaigns: alongside the
 * daily ones it carries one-off registration rewards, student-only offers that
 * need a certification first, and auto-granted campaigns that must never be
 * posted to the claim endpoint. The extra fields below are what lets the
 * check-in code tell those apart instead of guessing by id.
 * @param {import('./gateway.js').MadaoClient} client an authenticated client.
 * @returns {Promise<BenefitItem[]>} the campaigns.
 */
export async function listBenefits(client) {
  const reply = await client.getJson(BENEFITS_PATH)
  const items = Array.isArray(reply) ? reply : reply?.data?.items ?? reply?.items
  const validCampaignId = value => (typeof value === 'number' || typeof value === 'string' && value.trim() !== '') &&
    Number.isSafeInteger(Number(value)) && Number(value) > 0
  if (!Array.isArray(items) || !items.every(item => item && typeof item === 'object' && !Array.isArray(item) && validCampaignId(item.campaignId))) {
    throw new GatewayError('上游福利列表格式无效，请稍后重试。', { status: 502, code: 'INVALID_RESPONSE' })
  }
  const rewardAmount = (value) => {
    if (typeof value !== 'number' && typeof value !== 'string') return undefined
    if (typeof value === 'string' && value.trim() === '') return undefined
    const amount = Number(value)
    return Number.isFinite(amount) && amount >= 0 ? amount : undefined
  }
  return items.map((item) => {
    const amount = rewardAmount(item.benefitAmount)
    const pendingAmount = rewardAmount(item.pendingTotalAmount)
    return {
      campaignId: Number(item.campaignId ?? 0),
      title: String(item.title ?? ''),
      type: String(item.type ?? ''),
      triggerMode: item.extra?.triggerMode ?? null,
      status: item.status ?? null,
      claimable: item.claimable === true,
      amount: amount ?? 0,
      ...(pendingAmount === undefined ? {} : { pendingAmount }),
      unit: String(item.benefitUnit ?? 'CREDIT'),
      description: item.description ?? displayField(item.displayConfig, 'description'),
      expireAt: item.expireAt ?? item.extra?.endTime ?? null,
    }
  })
}

/**
 * Claim one campaign.
 *
 * One campaign per call, by design: a single click spends one real,
 * irreversible entitlement, so there is no "claim all" path.
 * @param {import('./gateway.js').MadaoClient} client an authenticated client.
 * @param {number} campaignId the campaign to claim.
 * @param {{shouldContinue?: () => boolean}} [options] rechecked before sending an entitlement write.
 * @returns {Promise<{ok: true, reply: unknown} | {ok: false, reason: string, cancelled?: boolean, failure?: {name?: string, code?: string, status?: number}}> } the outcome.
 */
export async function claimBenefit(client, campaignId, { shouldContinue = () => true } = {}) {
  if (!Number.isInteger(campaignId) || campaignId <= 0) {
    return { ok: false, reason: '缺少有效的 campaignId' }
  }
  let posted = false
  try {
    if (!shouldContinue()) return { ok: false, reason: '领取已取消', cancelled: true }
    // Re-read immediately before claiming: an already-claimed or expired
    // campaign must not be sent to the write endpoint.
    const items = await listBenefits(client)
    if (!shouldContinue()) return { ok: false, reason: '领取已取消', cancelled: true }
    const target = items.find((item) => item.campaignId === campaignId)
    if (!target) return { ok: false, reason: `上游列表里没有 campaignId=${campaignId}` }
    if (target.triggerMode !== 'MANUAL_CLAIM') return { ok: false, reason: '活动未声明支持手动领取，不再领取', failure: { code: 'INELIGIBLE' } }
    if (target.expireAt && (!Number.isFinite(Date.parse(target.expireAt)) || Date.parse(target.expireAt) <= Date.now())) return { ok: false, reason: '活动已过期或有效期无效，不再领取', failure: { code: 'INELIGIBLE' } }
    if (!target.claimable) {
      return { ok: false, reason: `「${target.title}」当前不可领取（status=${target.status ?? '未知'}）` }
    }

    if (!shouldContinue()) return { ok: false, reason: '领取已取消', cancelled: true }
    posted = true
    const reply = await client.postJson(BENEFIT_CLAIM_PATH, {
      campaignId,
      // A deterministic key makes a retried request idempotent rather than
      // a second claim.
      idempotentKey: `codearts-claim-${campaignId}-${beijingDayKey()}`,
      channel: 'IDE',
    })
    const code = reply?.code ?? reply?.error_code
    if (reply?.ok === false || reply?.success === false || (code !== undefined && code !== null && ![0, '0', 'SUCCESS', 'success'].includes(code))) {
      const reason = String(reply?.message ?? reply?.msg ?? reply?.error_msg ?? '领取请求被上游拒绝')
      return { ok: false, reason, failure: { code: code === undefined ? undefined : String(code) } }
    }
    return { ok: true, reply }
  } catch (error) {
    if (!posted && !shouldContinue()) return { ok: false, reason: '领取已取消', cancelled: true }
    // Keep actionable text compatible, but preserve bounded failure facts for
    // controlled retries. Never pass a response body or credential object on.
    const source = error && typeof error === 'object' ? error as { name?: unknown; code?: unknown; status?: unknown } : {}
    const failure = {
      ...(typeof source.name === 'string' ? { name: source.name.slice(0, 64) } : {}),
      ...(typeof source.code === 'string' || typeof source.code === 'number' ? { code: String(source.code).slice(0, 80) } : {}),
      ...(typeof source.status === 'number' && Number.isInteger(source.status) ? { status: source.status } : {}),
    }
    return { ok: false, reason: errorMessage(error), failure }
  }
}
