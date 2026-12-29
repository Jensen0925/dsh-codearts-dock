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
import { failureHttpStatus, isNegativeFlag, readBusinessFailure } from './provider-errors.js'

/**
 * @typedef {object} CreditInfo
 * @property {number|null} total granted credits, when reported.
 * @property {number|null} used consumed credits, when reported.
 * @property {number} remain available credits.
 * @property {{amount: number|null, used: number|null, remain: number|null}} [basic] the base package.
 * @property {{amount: number|null, used: number|null, remain: number|null}} [bonus] the promotional package.
 * @property {{amount: number|null, used: number|null, remain: number|null}} [onDemand] pay-as-you-go.
 * @property {number} [totalTokens] lifetime chat tokens.
 */

/** JSON numbers and decimal strings only. In particular, null and false are not zero. */
function metricNumber(value: unknown): number | null {
  if (typeof value === 'string' && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())) value = Number(value)
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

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
    checkAccountResponse(reply, '积分查询被上游拒绝')
    const metrics = reply?.metrics ?? reply?.data?.metrics
    const pick = (name) => Array.isArray(metrics) ? metrics.find((metric) => metric?.name === name) : undefined
    const totals = pick('usageTotalPackageCredit')
    const remain = metricNumber(totals?.package_credit_remain)
    if (remain === null) throw new GatewayError('上游未返回有效的剩余积分', { status: 502, code: 'INVALID_RESPONSE' })

    const packageOf = (metric) =>
      metric
        ? {
            amount: metricNumber(metric.package_credit_amount),
            used: metricNumber(metric.package_credit_used),
            remain: metricNumber(metric.package_credit_remain),
          }
        : undefined

    const tokens = metricNumber(pick('usageTokenChatMessages')?.usage_token_num)
    const plan = reply?.package ?? reply?.data?.package
    const name = [plan?.package_name_cn, plan?.package_name_en].find(value => typeof value === 'string' && value.trim())
    const expiring = (metric) => {
      const value = metricNumber(metric?.package_credit_expiring_amount)
      return value !== null && value >= 0 ? value : null
    }
    const expiringTotal = expiring(totals) ??
      ['usageBasicPackageCredit', 'usageBonusPackageCredit', 'usageOnDemandPackageCredit'].reduce(
        (sum, key) => sum + (expiring(pick(key)) ?? 0), 0,
      )
    return {
      total: metricNumber(totals.package_credit_amount),
      used: metricNumber(totals.package_credit_used),
      remain,
      basic: packageOf(pick('usageBasicPackageCredit')),
      bonus: packageOf(pick('usageBonusPackageCredit')),
      onDemand: packageOf(pick('usageOnDemandPackageCredit')),
      totalTokens: tokens !== null && Number.isSafeInteger(tokens) && tokens >= 0 ? tokens : undefined,
      expiringTotal: Number.isFinite(expiringTotal) ? expiringTotal : undefined,
      ...(name ? { plan: name } : {}),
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
    checkAccountResponse(reply, '角色查询被上游拒绝')
    const roles = reply?.enterprise_roles ?? reply?.data?.enterprise_roles ?? []
    return Array.isArray(roles) ? roles.filter((role) => typeof role === 'string') : []
  } catch {
    return []
  }
}

/** Identify the authenticated principal with a signed, read-only upstream request. */
export async function readAccountIdentity(client): Promise<{ domainId: string; userId: string }> {
  const reply = await client.getJson(CURRENT_USER_PATH)
  checkAccountResponse(reply, '无法确认华为云账号身份，请重试。')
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
    const accountName = domain.name ?? user.name
    return {
      // A security token is untrusted input: a malformed JSON value must not
      // leak a non-string into preferences or the persisted account store.
      accountName: typeof accountName === 'string' ? accountName : undefined,
      domainId: typeof domain.id === 'string' ? domain.id : undefined,
      userId: typeof user.id === 'string' ? user.id : undefined,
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

/** Both the list and a direct claim refer to a positive decimal campaign id. */
export function parseCampaignId(value: unknown): number | undefined {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+$/.test(value.trim()))) return undefined
  const id = Number(value)
  return Number.isSafeInteger(id) && id > 0 ? id : undefined
}

export function isRewardGone(item) {
  return typeof item?.status === 'string' && ['CONFIRMED', 'CLAIMED', 'CONSUMED'].includes(item.status.trim().toUpperCase())
}

export function isBenefitExpired(item, now: Date) {
  if (item?.expireAt == null) return false
  const at = typeof item.expireAt === 'string' ? Date.parse(item.expireAt) : NaN
  return !Number.isFinite(at) || at <= now.getTime()
}

/** A successful HTTP status can still carry a business rejection. */
function checkAccountResponse(reply, fallback: string, claim = false) {
  for (const body of [reply, reply?.data]) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) continue
    const failure = readBusinessFailure(body)
    const rejectedClaim = claim && (body.data === false || isNegativeFlag(body.claimed))
    if (!failure && !rejectedClaim) continue
    const message = [body.message, body.msg, body.error_msg, body.error?.message, body.error]
      .find(text => typeof text === 'string' && text.trim())
    throw new GatewayError(message ?? fallback, failure)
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
  checkAccountResponse(reply, '福利列表请求被上游拒绝')
  const items = Array.isArray(reply) ? reply : reply?.data?.items ?? reply?.items
  if (!Array.isArray(items)) {
    throw new GatewayError('上游福利列表格式无效，请稍后重试。', { status: 502, code: 'INVALID_RESPONSE' })
  }
  const rewardAmount = (value) => {
    const amount = metricNumber(value)
    return amount !== null && amount >= 0 ? amount : undefined
  }
  function normalizeBenefit(item, campaignId: number) {
    const amount = rewardAmount(item.benefitAmount)
    const pendingAmount = rewardAmount(item.pendingTotalAmount)
    const status = typeof item.status === 'string' ? item.status.trim().toUpperCase() : null
    const inactive = status !== null && ['EXPIRED', 'DISABLED', 'ENDED', 'INELIGIBLE', 'NOT_ELIGIBLE'].includes(status)
    return {
      campaignId,
      title: String(item.title ?? ''),
      type: String(item.type ?? ''),
      triggerMode: item.extra?.triggerMode ?? null,
      status,
      claimable: item.claimable === true && !inactive && !isRewardGone(item),
      amount: amount ?? 0,
      ...(pendingAmount === undefined ? {} : { pendingAmount }),
      unit: String(item.benefitUnit ?? 'CREDIT'),
      description: item.description ?? displayField(item.displayConfig, 'description'),
      expireAt: item.expireAt ?? item.extra?.endTime ?? null,
    }
  }
  const campaigns = new Map<number, ReturnType<typeof normalizeBenefit>>()
  for (const item of items) {
    const campaignId = parseCampaignId(item?.campaignId)
    if (campaignId === undefined) throw new GatewayError('上游福利列表格式无效，请稍后重试。', { status: 502, code: 'INVALID_RESPONSE' })
    const campaign = normalizeBenefit(item, campaignId)
    // Identical rows describe one entitlement. Contradictory rows cannot
    // safely authorize a write or retire an outstanding retry.
    const previous = campaigns.get(campaignId)
    if (previous && JSON.stringify(previous) !== JSON.stringify(campaign)) {
      throw new GatewayError('上游同一福利活动信息不一致，请稍后重试。', { status: 502, code: 'INVALID_RESPONSE' })
    }
    campaigns.set(campaignId, campaign)
  }
  return [...campaigns.values()]
}

type ClaimOptions = {
  shouldContinue?: () => boolean
  clock?: () => Date
  expectedDay?: string
  isEligible?: (item: Awaited<ReturnType<typeof listBenefits>>[number]) => boolean
}

/**
 * Claim one campaign.
 *
 * One campaign per call, by design: a single click spends one real,
 * irreversible entitlement, so there is no "claim all" path.
 * @param {import('./gateway.js').MadaoClient} client an authenticated client.
 * @param {number} campaignId the campaign to claim.
 * @param {ClaimOptions} [options] rechecked before sending an entitlement write.
 */
export async function claimBenefit(client, campaignId, { shouldContinue = () => true, clock = () => new Date(), expectedDay, isEligible }: ClaimOptions = {}) {
  if (typeof campaignId !== 'number' || parseCampaignId(campaignId) === undefined) {
    return { ok: false, reason: '缺少有效的 campaignId' }
  }
  let posted = false
  try {
    if (!shouldContinue()) return { ok: false, reason: '领取已取消', cancelled: true }
    // Re-read immediately before claiming: an already-claimed or expired
    // campaign must not be sent to the write endpoint.
    const items = await listBenefits(client)
    if (!shouldContinue()) return { ok: false, reason: '领取已取消', cancelled: true }
    const now = clock()
    const day = beijingDayKey(now)
    if (expectedDay !== undefined && day !== expectedDay) return { ok: false, reason: '签到日期已变更，请重新签到', cancelled: true }
    const target = items.find((item) => item.campaignId === campaignId)
    if (!target) return { ok: false, reason: `上游列表里没有 campaignId=${campaignId}` }
    if (isEligible && !isEligible(target)) return { ok: false, reason: '活动已不属于每日签到', cancelled: true, notDaily: true }
    if (target.triggerMode !== 'MANUAL_CLAIM') return { ok: false, reason: '活动未声明支持手动领取，不再领取', failure: { code: 'INELIGIBLE' } }
    if (isBenefitExpired(target, now)) return { ok: false, reason: '活动已过期或有效期无效，不再领取', failure: { code: 'INELIGIBLE' } }
    if (!target.claimable) {
      return { ok: false, reason: `「${target.title}」当前不可领取（status=${target.status ?? '未知'}）` }
    }

    if (!shouldContinue()) return { ok: false, reason: '领取已取消', cancelled: true }
    posted = true
    const reply = await client.postJson(BENEFIT_CLAIM_PATH, {
      campaignId,
      // A deterministic key makes a retried request idempotent rather than
      // a second claim.
      idempotentKey: `codearts-claim-${campaignId}-${day}`,
      channel: 'IDE',
    })
    if (!reply || typeof reply !== 'object' || Array.isArray(reply) || !Object.keys(reply).length) {
      return { ok: false, reason: '上游领取结果格式无效，请稍后重试。', failure: { status: 502, code: 'INVALID_RESPONSE' } }
    }
    checkAccountResponse(reply, '领取请求被上游拒绝', true)
    return { ok: true, reply, campaign: target }
  } catch (error) {
    if (!posted && !shouldContinue()) return { ok: false, reason: '领取已取消', cancelled: true }
    // Keep actionable text compatible, but preserve bounded failure facts for
    // controlled retries. Never pass a response body or credential object on.
    const source = error && typeof error === 'object' ? error as { name?: unknown; code?: unknown; status?: unknown; statusCode?: unknown } : {}
    const status = failureHttpStatus(source)
    const failure = {
      ...(typeof source.name === 'string' ? { name: source.name.slice(0, 64) } : {}),
      ...(typeof source.code === 'string' || typeof source.code === 'number' ? { code: String(source.code).slice(0, 80) } : {}),
      ...(status === undefined ? {} : { status }),
    }
    return { ok: false, reason: errorMessage(error), failure }
  }
}
