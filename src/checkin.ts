// @ts-nocheck
/**
 * Welfare check-in.
 *
 * The gateway's welfare list is not a fixed set of daily campaigns. Reading it
 * live (November 2026) showed six campaigns of four different kinds:
 *
 *   - 34 每日签到领100积分        USER_LOGIN,        MANUAL_CLAIM, 100/day
 *   - 40 Skill创新赛每日签到礼    USER_LOGIN,        MANUAL_CLAIM, 1000/day
 *   - 42 Skill创新赛报名礼        USER_LOGIN,        MANUAL_CLAIM, 2000 once
 *   - 39 2026年学生专属福利       STUDENT_CERTIFIED, MANUAL_CLAIM, 5000/month
 *   - 2  学生认证领积分           STUDENT_CERTIFIED, MANUAL_CLAIM, 4000 once
 *   - 4  新用户注册送 4000 积分   NEW_USER_REGISTER, AUTO_GRANT
 *
 * So the eligible set is discovered from the list rather than hardcoded: a
 * hardcoded id goes stale the moment the operator renumbers a campaign, and a
 * hardcoded allowlist silently misses new ones. Discovery is fenced by the
 * rules the endpoint itself implies:
 *
 *   - `claimable === true` is required. It is the upstream's own word that a
 *     claim would succeed for this account right now, and it is false for
 *     campaigns whose prerequisites (student certification) are unmet;
 *   - `triggerMode === 'MANUAL_CLAIM'` is required. `AUTO_GRANT` campaigns are
 *     granted by the system and must never be posted to the claim endpoint;
 *   - successful and terminal attempts stop for the day; only recognised
 *     temporary failures retry, after a delay and within a shared daily cap.
 *
 * Rewards are one-off as well as daily, so the local record is a *claim* record
 * keyed by campaign, not by day: "claimed 2026-11-22" and "claimed 2026-10-01"
 * both mean a once-only reward is gone, while a daily campaign becomes eligible
 * again on the next day. The distinction is made by re-reading upstream each
 * time rather than by assuming which is which.
 */

import { existsSync, readFileSync } from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { CONFIG_DIR, configCandidates } from './paths.js'
import { claimBenefit, isBenefitExpired, isRewardGone, listBenefits } from './account.js'
import { BEIJING_UTC_OFFSET_MS, beijingDayKey } from './checkin-time.js'
import { accountHealth } from './health.js'

/** File holding the per-account claim record. */
export const CHECKIN_STATE_PATH = join(CONFIG_DIR, 'checkin-state.json')
export const MAX_CHECKIN_ATTEMPTS = 3
export const CHECKIN_RETRY_DELAYS_MS = Object.freeze([60_000, 300_000])

/** Only recognisable temporary failures are eligible; an unknown business refusal is final. */
export function checkinFailure(error) {
  const reason = String(error?.message ?? error?.reason ?? error ?? '')
  const status = Number(error?.status ?? error?.statusCode ?? reason.match(/HTTP\s*(\d{3})/i)?.[1])
  const code = String(error?.code ?? error?.cause?.code ?? '')
  if (/already[ _-]?(?:claimed|received)|已(?:经)?领(?:取|过)|重复领取|status=(?:CONFIRMED|CLAIMED|CONSUMED)/i.test(`${code} ${reason}`)) return { retryable: false, failureKind: 'already_claimed' }
  if (/not[ _-]?eligible|ineligible|不(?:符合|满足)|资格|不可领取|expired.?campaign|活动.*(?:过期|结束)/i.test(`${code} ${reason}`)) return { retryable: false, failureKind: 'ineligible' }
  if (status === 401 || status === 403 || /invalid.?credential|access.?denied|unauthorized|forbidden/i.test(code)) return { retryable: false, failureKind: 'credentials' }
  if (status === 429 || /rate.?limit|throttl|too many requests|限流|请求过于频繁/i.test(`${code} ${reason}`)) return { retryable: true, failureKind: 'rate_limited' }
  // Reuse transport classification, but never retry an unknown business refusal
  // merely because the general health check falls back to a gateway error.
  const { state } = accountHealth({ error: {
    name: error?.name, code, status, message: reason, providerCode: error?.providerCode, providerType: error?.providerType,
  } })
  if (state === 'credentials') return { retryable: false, failureKind: 'credentials' }
  if (state === 'insufficient' || status === 402) return { retryable: false, failureKind: 'business' }
  if (state === 'rate_limited') return { retryable: true, failureKind: 'rate_limited' }
  if (state === 'network') return { retryable: true, failureKind: 'network' }
  if (status >= 500 && status <= 599) return { retryable: true, failureKind: 'gateway' }
  if (/offline|timed? ?out/i.test(reason)) return { retryable: true, failureKind: 'network' }
  return { retryable: false, failureKind: 'business' }
}

/** The single local retry policy is shared by automatic and manual claims. */
export function retryStatus(attempt, now = new Date()) {
  if (!attempt) return { attemptCount: 0, maxAttempts: MAX_CHECKIN_ATTEMPTS, retryable: false, retryState: 'not_attempted', nextRetryAt: null, lastError: null }
  const attemptCount = Number.isInteger(attempt.attemptCount) && attempt.attemptCount > 0 ? Math.min(attempt.attemptCount, MAX_CHECKIN_ATTEMPTS) : 1
  const claimed = attempt.claimed || attempt.failureKind === 'already_claimed'
  const retryable = !claimed && (typeof attempt.retryable === 'boolean' ? attempt.retryable : checkinFailure(attempt.error ?? '').retryable)
  const fallbackAt = Number(attempt.at) + CHECKIN_RETRY_DELAYS_MS[Math.min(attemptCount - 1, 1)]
  const nextRetryAt = retryable && attemptCount < MAX_CHECKIN_ATTEMPTS ? (Number.isFinite(attempt.nextRetryAt) ? attempt.nextRetryAt : Number.isFinite(fallbackAt) ? fallbackAt : null) : null
  const retryState = claimed ? 'claimed' : attempt.inProgress && Number(attempt.nextRetryAt) > now.getTime() ? 'in_progress' : attemptCount >= MAX_CHECKIN_ATTEMPTS && retryable ? 'exhausted' : !retryable ? 'skipped' : nextRetryAt !== null && nextRetryAt > now.getTime() ? 'cooling' : 'ready'
  const failureKind = attempt.failureKind ?? (attempt.error ? checkinFailure(attempt.error).failureKind : undefined)
  return { attemptCount, maxAttempts: MAX_CHECKIN_ATTEMPTS, retryable, retryState, nextRetryAt, lastError: claimed ? null : attempt.error ?? null, failureKind }
}

/** Account claims serialize while unrelated accounts can progress independently. */
const claimLocks = new Map()
let stateMutation = Promise.resolve()
type CheckinOwner = { signal?: AbortSignal; shouldContinue?: () => boolean }
function assertTaskOwner({ signal, shouldContinue }: CheckinOwner = {}) {
  signal?.throwIfAborted()
  if (shouldContinue && !shouldContinue()) throw new DOMException('签到任务已失效', 'AbortError')
}
function mutateCheckinState(operation, owner: CheckinOwner = {}) {
  const result = stateMutation.then(async () => {
    assertTaskOwner(owner)
    const state = readCheckinState()
    const value = operation(state)
    await writeCheckinState(state, owner)
    return value
  })
  stateMutation = result.catch(() => {})
  return result
}


/**
 * The two long-running daily campaigns.
 *
 * Used only to order and caption the list so the familiar ones stay first; the
 * eligible set itself comes from {@link claimableCampaigns}. An id that vanishes
 * upstream simply stops matching.
 */
const KNOWN_DAILY_CAMPAIGNS = [
  { campaignId: 34, label: '每日签到领100积分', hint: '每日签到' },
  { campaignId: 40, label: 'Skill创新赛每日签到礼', hint: 'Skill创新赛' },
]

/** Known daily campaigns by display rank, used for ordering and detection. */
const DAILY_RANKS = new Map(KNOWN_DAILY_CAMPAIGNS.map((campaign, index) => [campaign.campaignId, index]))

/** Backwards-compatible name for the primary daily campaign. */
const DAILY_CAMPAIGN_HINT = KNOWN_DAILY_CAMPAIGNS[0].hint

/**
 * Whether a campaign is one of the recurring daily check-ins.
 *
 * The row's signed / not-signed answer is about the dailies: a one-off
 * reward, once consumed, is gone for good and must not keep reappearing as
 * an unsigned campaign day after day. The id is the stable match; the title
 * hint catches a renumbered successor the same way {@link dailyCampaignOf}
 * already does, and an id that vanishes upstream simply stops matching.
 */
function isDailyCampaign(item) {
  if (item?.type && item.type !== 'USER_LOGIN') return false
  if (DAILY_RANKS.has(item?.campaignId)) return true
  return typeof item?.title === 'string' && item.title.includes(DAILY_CAMPAIGN_HINT)
}

/**
 * Whether a campaign counts as signed for today.
 *
 * The upstream `claimable` flag is authoritative, but it stops saying anything
 * once a reward is claimed: the campaign drops out of the claimable set and the
 * row used to collapse to "no campaign". A daily campaign resets every day, so
 * its "reward gone" status means signed *today* — including a claim made on the
 * web console, which leaves no local record. A one-off's "reward gone" means
 * consumed for good, which is not today's answer, so only a local same-day
 * record counts there.
 */
function signedToday(item, state, accountId, now) {
  const attempt = accountId ? attemptToday(state, accountId, item.campaignId, now) : undefined
  if (attempt?.claimed === true || attempt?.failureKind === 'already_claimed') return true
  return isDailyCampaign(item) && isRewardGone(item) && !isBenefitExpired(item, now)
}

/**
 * @typedef {object} CheckinAttempt
 * @property {string} day Beijing calendar date key of the attempt, `YYYY-MM-DD`.
 * @property {number} at epoch milliseconds of the attempt.
 * @property {boolean} claimed whether the claim succeeded.
 * @property {number} [amount] credits granted.
 * @property {string} [error] why it did not succeed.
 */

/**
 * @typedef {object} CheckinState
 * @property {Record<string, Record<string, CheckinAttempt>>} accounts
 *   account id → campaign key → attempt. Older records stored a single attempt
 *   per account, or keyed campaigns by `credits` / `skill`; `readCheckinState`
 *   lifts both onto their current campaign id.
 */

const CHECKIN_UTC_OFFSET_MS = BEIJING_UTC_OFFSET_MS
const CHECKIN_DAY_MS = 24 * 60 * 60 * 1000
const CHECKIN_START_HOUR_BEIJING = 9

/** The Beijing calendar day key, independent of the host timezone. */
export function todayKey(now = new Date()) {
  return beijingDayKey(now)
}

/** Schedule daily claims and retries no earlier than 09:00 Beijing time. */
export function nextDailyCheckinAt(now = new Date(), retryAt: number | null = null) {
  const beijing = new Date(now.getTime() + CHECKIN_UTC_OFFSET_MS)
  const start = Date.UTC(beijing.getUTCFullYear(), beijing.getUTCMonth(), beijing.getUTCDate(), CHECKIN_START_HOUR_BEIJING) - CHECKIN_UTC_OFFSET_MS
  if (now.getTime() < start) return start
  const tomorrow = start + CHECKIN_DAY_MS
  // A retry that crosses Beijing midnight waits for the new day's 09:00 start.
  if (retryAt !== null && retryAt >= start + (24 - CHECKIN_START_HOUR_BEIJING) * 60 * 60 * 1000) return tomorrow
  return retryAt === null ? tomorrow : Math.min(tomorrow, Math.max(now.getTime(), retryAt))
}

/** The record key for a campaign id. Ids are stable; titles are not. */
export function campaignKey(campaignId) {
  return String(campaignId)
}

/** Whether a stored entry is a bare attempt (the pre-discovery shape). */
function isAttempt(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof value.day === 'string' &&
    typeof value.claimed === 'boolean' &&
    value.campaignId === undefined &&
    value.key === undefined
  )
}

/**
 * Normalise one account's record to `campaignKey → attempt`.
 *
 * Two older shapes exist and both are lifted, because forgetting a claim is
 * what causes a second real claim:
 *
 *   - a single bare attempt per account (the original one-campaign code), which
 *     belonged to campaign 34;
 *   - campaign keys `credits` / `skill` (the two-campaign code), which map to
 *     campaign 34 and campaign 40.
 *
 * Anything else is kept as-is when it already looks like a campaign-id key.
 */
function normaliseAccountEntry(entry) {
  if (entry === null || typeof entry !== 'object') return {}
  if (isAttempt(entry)) return { [campaignKey(34)]: normaliseAttemptDay(entry) }
  const result = {}
  for (const [key, attempt] of Object.entries(entry)) {
    if (!isAttempt(attempt)) continue
    const normalisedAttempt = normaliseAttemptDay(attempt)
    if (key === 'credits') result[campaignKey(34)] = normalisedAttempt
    else if (key === 'skill') result[campaignKey(40)] = normalisedAttempt
    else result[key] = normalisedAttempt
  }
  return result
}

/** Convert persisted host-local dates using their timezone-independent timestamp. */
function normaliseAttemptDay(attempt) {
  if (typeof attempt.at !== 'number' || !Number.isFinite(attempt.at)) return attempt
  const instant = new Date(attempt.at)
  if (!Number.isFinite(instant.getTime())) return attempt
  const day = todayKey(instant)
  return attempt.day === day ? attempt : { ...attempt, day }
}

/** Read the record; a missing or corrupt file is an empty record. */
export function readCheckinState(): { accounts: Record<string, Record<string, any>>; readFailures: Record<string, any> } {
  // Import claim history once, then keep attempts private to this plugin.
  for (const path of configCandidates('checkin-state.json')) {
    if (!existsSync(path)) continue
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'))
      if (parsed && typeof parsed === 'object' && typeof parsed.accounts === 'object') {
        const accounts = {}
        for (const [accountId, entry] of Object.entries(parsed.accounts)) {
          const normalised = normaliseAccountEntry(entry)
          if (Object.keys(normalised).length > 0) accounts[accountId] = normalised
        }
        const readFailures = {}
        if (parsed.readFailures && typeof parsed.readFailures === 'object') for (const [id, attempt] of Object.entries(parsed.readFailures)) {
          if (isAttempt(attempt)) readFailures[id] = normaliseAttemptDay(attempt)
        }
        return { accounts, readFailures }
      }
    } catch {
      // Fall through: an unreadable record means "no attempts recorded", and the
      // upstream `claimable` flag still prevents a blind claim.
    }
  }
  return { accounts: {}, readFailures: {} }
}

/** Write the record atomically. */
async function writeCheckinState(state, owner: CheckinOwner = {}) {
  assertTaskOwner(owner)
  await mkdir(CONFIG_DIR, { recursive: true })
  assertTaskOwner(owner)
  const temp = `${CHECKIN_STATE_PATH}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, `${JSON.stringify(state, null, 2)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    assertTaskOwner(owner)
    await rename(temp, CHECKIN_STATE_PATH)
  } finally { await rm(temp, { force: true }) }
}

/** The attempt recorded for one account and campaign today, if any. */
export function attemptToday(state, accountId, campaignId, now = new Date()) {
  const entry = state.accounts[accountId]?.[campaignKey(campaignId)]
  return entry !== undefined && entry.day === todayKey(now) ? entry : undefined
}

/** Whether this account already attempted a claim for a campaign today. */
export function attemptedToday(state, accountId, campaignId, now = new Date()) {
  return attemptToday(state, accountId, campaignId, now) !== undefined
}

/**
 * Whether a campaign may be posted to the claim endpoint.
 *
 * Both guards are the endpoint's own contract, not a policy invented here:
 * `AUTO_GRANT` campaigns are system-granted and `claimable` already folds in
 * unmet prerequisites such as student certification.
 * @param {object} item a campaign from {@link listBenefits}.
 * @returns {boolean} whether claiming it is allowed.
 */
export function isManuallyClaimable(item) {
  return item?.claimable === true && item?.triggerMode === 'MANUAL_CLAIM' && !isRewardGone(item)
}

/**
 * The campaigns worth showing and claiming for this account, best first.
 *
 * Ordering keeps the familiar daily campaigns on top and the larger one-off
 * rewards after them, so the list reads the way the operator's page does.
 * @param {Array<object>} items campaigns from {@link listBenefits}.
 * @returns {Array<object>} the eligible campaigns.
 */
export function claimableCampaigns(items) {
  const list = Array.isArray(items) ? items : []
  const dailyOrder = new Map(KNOWN_DAILY_CAMPAIGNS.map((campaign, index) => [campaign.campaignId, index]))
  return list
    .filter((item) => isManuallyClaimable(item))
    .sort((a, b) => {
      const rankA = dailyOrder.get(a.campaignId)
      const rankB = dailyOrder.get(b.campaignId)
      // Known daily campaigns first, in their declared order.
      if (rankA !== undefined && rankB !== undefined) return rankA - rankB
      if (rankA !== undefined) return -1
      if (rankB !== undefined) return 1
      // Then the rest by value, so the biggest reward is never buried.
      return rewardAmount(b) - rewardAmount(a)
    })
}

/** Honor explicit zero values and ignore malformed upstream reward amounts. */
function rewardAmount(item) {
  const validAmount = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
  return validAmount(item?.pendingAmount) ?? validAmount(item?.amount) ?? 0
}

/**
 * The primary daily campaign in a benefit list.
 *
 * Kept for callers that only ask about the classic daily bonus.
 * @param {Array<object>} items campaigns from {@link listBenefits}.
 * @returns {object|undefined} the daily campaign.
 */
export function dailyCampaignOf(items) {
  const list = Array.isArray(items) ? items : []
  return (
    list.find((item) => item?.campaignId === 34) ??
    list.find((item) => typeof item?.title === 'string' && item.title.includes(DAILY_CAMPAIGN_HINT))
  )
}

/**
 * Read one account's claim state for every eligible campaign, claiming nothing.
 *
 * The breakdown lists what an account could still claim, plus the daily
 * campaigns it has already signed today — "已签 1/2" needs the signed half as
 * much as the unsigned one. Consumed one-off rewards stay out of it: they are
 * not part of today's answer and are explained through `unavailable`.
 *
 * @param {import('./gateway.js').MadaoClient} client an authenticated client.
 * @param {object} [options] read options.
 * @param {Date} [options.now] clock, for tests.
 * @param {CheckinState} [options.state] the record to consult.
 * @param {string} [options.accountId] whose record to consult.
 * @returns {Promise<object>} aggregate state plus the per-campaign breakdown.
 */
export async function readCheckin(client, options = {}) {
  const now = options.now ?? new Date()
  const state = options.state ?? readCheckinState()

  let items
  try {
    items = await listBenefits(client)
  } catch (error) {
    return failedRead(`读取福利列表失败：${error?.message ?? error}`, readFailureToday(state, options.accountId, now), now)
  }

  const readAttempt = readFailureToday(state, options.accountId, now)
  // Merely inspecting the account doesn't reset a shared list retry budget.
  // Manual sign-in can recover credential preparation once it succeeds.
  const readRetry = readAttempt && !isCredentialReadFailure(readAttempt) ? retryStatus(readAttempt, now) : undefined
  const blocked = readRetry && readRetry.retryState !== 'ready'
  const eligible = claimableCampaigns(items).filter((item) => !isBenefitExpired(item, now))
  // Daily campaigns signed today — here or anywhere else — plus everything still
  // claimable, so the count answers "signed or not" instead of collapsing to
  // "no campaign" the moment the last one is claimed.
  const roster = [...eligible]
  for (const item of Array.isArray(items) ? items : []) {
    if (roster.some((entry) => entry.campaignId === item.campaignId)) continue
    if (signedToday(item, state, options.accountId, now)) roster.push(item)
  }
  // Claimable first (nothing to do yet), then today's signed campaigns.
  roster.sort((a, b) => {
    const aSigned = signedToday(a, state, options.accountId, now)
    const bSigned = signedToday(b, state, options.accountId, now)
    if (aSigned !== bSigned) return aSigned ? 1 : -1
    const rankA = DAILY_RANKS.get(a.campaignId)
    const rankB = DAILY_RANKS.get(b.campaignId)
    if (rankA !== undefined && rankB !== undefined) return rankA - rankB
    if (rankA !== undefined) return -1
    if (rankB !== undefined) return 1
    return rewardAmount(b) - rewardAmount(a)
  })
  const campaigns = roster.map((item) => {
    // The upstream flag is authoritative about *today*; the local record only
    // covers the window between a successful claim and upstream catching up.
    const claimedToday = signedToday(item, state, options.accountId, now)
    const attempt = options.accountId ? attemptToday(state, options.accountId, item.campaignId, now) : undefined
    const campaignRetry = retryStatus(attempt, now)
    const waitForList = blocked && !claimedToday && (['not_attempted', 'ready'].includes(campaignRetry.retryState) ||
      campaignRetry.retryState === 'cooling' && (readRetry.nextRetryAt === null || readRetry.nextRetryAt > campaignRetry.nextRetryAt))
    // A successful read-only refresh must not hide the retry action once the
    // account's failed list read can be retried by an explicit claim.
    const retryList = waitForList || (readRetry?.retryState === 'ready' && campaignRetry.retryState === 'not_attempted')
    const retry = claimedToday
      ? { ...campaignRetry, retryState: 'claimed', retryable: false, nextRetryAt: null, lastError: null, failureKind: undefined }
      : retryList ? readRetry : campaignRetry
    const claimable = isManuallyClaimable(item) && !claimedToday && ['not_attempted', 'ready'].includes(retry.retryState)
    return {
      key: campaignKey(item.campaignId),
      campaignId: item.campaignId,
      label: item.title,
      type: item.type,
      description: item.description,
      available: true,
      claimable,
      status: item.status ?? null,
      amount: rewardAmount(item),
      unit: item.unit,
      daily: isDailyCampaign(item),
      title: item.title,
      claimedToday,
      ...retry,
      reason: !claimedToday && retryList ? retryReason('福利列表读取', retry) : attempt && !claimedToday ? retryReason(item.title, retry) : undefined,
      expireAt: item.expireAt,
    }
  })

  // Other entitlements still count toward progress, but have a different unit.
  const pendingTotal = campaigns.reduce((sum, campaign) => sum + (campaign.claimable && campaign.unit === 'CREDIT' ? campaign.amount : 0), 0)
  const unavailable = (Array.isArray(items) ? items : [])
    // Campaigns already listed in the signed roster are accounted for above;
    // only the rest need an explanation here.
    .filter((item) => !campaigns.some((campaign) => campaign.campaignId === item.campaignId))
    .map((item) => ({
      campaignId: item.campaignId,
      label: item.title,
      status: item.status ?? null,
      triggerMode: item.triggerMode,
      reason: exclusionReason(item, state, options.accountId, now),
    }))
  return {
    available: campaigns.length > 0,
    claimable: campaigns.some((campaign) => campaign.claimable),
    claimedToday: campaigns.length > 0 && campaigns.every((campaign) => campaign.claimedToday),
    amount: pendingTotal,
    title: campaigns[0]?.title ?? null,
    campaigns,
    // Campaigns that exist but are not claimable right now. Surfaced so the UI
    // can say why they are missing instead of silently dropping them.
    unavailable,
    nextRetryAt: earliestRetry(campaigns),
    retryable: campaigns.some((campaign) => campaign.retryable && campaign.retryState !== 'exhausted'),
  }
}

/**
 * Why a campaign is not in the claimable set.
 *
 * The distinction matters to the reader: "already claimed" is done and needs no
 * action, while "needs a prerequisite" is something they could still unlock.
 * @param {object} item a campaign from the upstream list.
 * @param {CheckinState} state the local claim record.
 * @param {string} [accountId] whose record to consult.
 * @param {Date} now clock, for tests.
 * @returns {'claimed'|'auto'|'condition'} the reason.
 */
function exclusionReason(item, state, accountId, now) {
  // A system-granted campaign is never a manual claim, whatever its status.
  if (item.triggerMode === 'AUTO_GRANT') return 'auto'
  const attempt = accountId ? attemptToday(state, accountId, item.campaignId, now) : undefined
  if (attempt?.claimed === true) return 'claimed'
  if (isRewardGone(item)) return 'claimed'
  return 'condition'
}

/** Every campaign failed to read; keep the same shape so callers do not branch. */
function failedRead(reason, attempt, now = new Date()) {
  return {
    available: false,
    claimable: false,
    claimedToday: false,
    amount: 0,
    title: null,
    reason,
    ...retryStatus(attempt, now),
    campaigns: [],
    unavailable: [],
  }
}

/**
 * Claim every eligible campaign for one account, once each.
 *
 * Campaigns are independent entitlements: one already claimed, or one that
 * fails, must not stop the rest.
 *
 * @param {import('./gateway.js').MadaoClient} client an authenticated client.
 * @param {object} options claim options.
 * @param {string} options.accountId whose record to update.
 * @param {Date} [options.now] clock, for tests.
 * @param {boolean} [options.dailyOnly] ignore non-recurring rewards (used by automatic daily check-in).
 * @param {() => boolean} [options.shouldContinue] stop before the next campaign when a scheduled run is disabled.
 * @param {AbortSignal} [options.signal] plugin lifetime; prevents commits after unload.
 * @returns {Promise<{claimed: boolean, amount: number, reasons: string[], campaigns: Array<{key: string, claimed: boolean, amount?: number, reason?: string}>}>} the outcome.
 */
export function claimDaily(client, options) {
  if (!options || typeof options.accountId !== 'string' || options.accountId.length === 0 || ['__proto__', 'constructor', 'prototype'].includes(options.accountId)) return Promise.reject(new Error('缺少有效的签到账号'))
  const previous = claimLocks.get(options.accountId) ?? Promise.resolve()
  const expectedDay = options.expectedDay ?? todayKey(options.now)
  const result = previous.then(() => claimDailyUnlocked(client, options, expectedDay))
  const tail = result.catch(() => {})
  claimLocks.set(options.accountId, tail)
  void tail.then(() => { if (claimLocks.get(options.accountId) === tail) claimLocks.delete(options.accountId) })
  return result
}

function readFailureToday(state, accountId, now) {
  const entry = accountId ? state.readFailures?.[accountId] : undefined
  return entry?.day === todayKey(now) ? entry : undefined
}

function isCredentialReadFailure(attempt) {
  return attempt?.phase === 'credentials' || (!attempt?.phase && typeof attempt?.error === 'string' && attempt.error.startsWith('准备签到凭证失败：'))
}

/** A successful manual credential resolution retires only its old preparation failure. */
export async function clearCheckinCredentialFailure(accountId, { now = new Date(), signal, shouldContinue }: CheckinOwner & { now?: Date } = {}) {
  assertTaskOwner({ signal, shouldContinue })
  const existing = readFailureToday(readCheckinState(), accountId, now)
  if (!isCredentialReadFailure(existing) || existing.at > now.getTime()) return false
  return mutateCheckinState((state) => {
    const current = readFailureToday(state, accountId, now)
    if (!isCredentialReadFailure(current) || JSON.stringify(current) !== JSON.stringify(existing)) return false
    delete state.readFailures[accountId]
    return true
  }, { signal, shouldContinue })
}

function earliestRetry(entries) {
  const dates = entries.filter((entry) => entry.retryable && entry.retryState !== 'exhausted' && Number.isFinite(entry.nextRetryAt)).map((entry) => entry.nextRetryAt)
  return dates.length ? Math.min(...dates) : null
}

function retryReason(label, retry) {
  const lastFailure = retry.lastError ? `（${retry.lastError}）` : ''
  if (retry.retryState === 'claimed') return `「${label}」今天已经领过了（本地记录）`
  if (retry.retryState === 'exhausted') return `「${label}」今天已达 ${MAX_CHECKIN_ATTEMPTS} 次尝试上限，明天再试${lastFailure}`
  if (retry.retryState === 'cooling' || retry.retryState === 'in_progress') return `「${label}」等待重试冷却（已尝试 ${retry.attemptCount}/${MAX_CHECKIN_ATTEMPTS} 次）${lastFailure}`
  if (retry.retryState === 'skipped') return `「${label}」今天已停止尝试（${retry.lastError ?? '确定的业务拒绝'}）`
  return retry.lastError ?? null
}

async function claimDailyUnlocked(client, options, expectedDay) {
  // Explicit test dates remain fixed; production rechecks time after network
  // work so a slow failure cannot consume its own retry cooldown.
  const clock = () => options.now ?? new Date()
  let now = clock()
  const expired = () => ({ claimed: false, amount: 0, reasons: ['签到日期已变更，请重新签到'], campaigns: [], nextRetryAt: null })
  options.signal?.throwIfAborted()
  if (todayKey(now) !== expectedDay) return expired()
  if (options.shouldContinue && !options.shouldContinue()) return { claimed: false, amount: 0, reasons: [], campaigns: [], nextRetryAt: null }
  const state = readCheckinState()
  const readAttempt = readFailureToday(state, options.accountId, now)
  const readRetry = retryStatus(readAttempt, now)
  // A failure to list campaigns is not an empty campaign list, nor permission
  // to post a blind claim. Retry that read separately from entitlement writes.
  if (readAttempt && readRetry.retryState !== 'ready') return { claimed: false, amount: 0, reasons: [retryReason('福利列表读取', readRetry)], campaigns: [], readFailure: true, ...readRetry }
  let items
  try {
    items = await listBenefits(client)
    options.signal?.throwIfAborted()
    if (todayKey(clock()) !== expectedDay) return expired()
    if (options.shouldContinue && !options.shouldContinue()) return { claimed: false, amount: 0, reasons: [], campaigns: [], nextRetryAt: null }
    if (readAttempt) await mutateCheckinState((latest) => {
      // An old response must not clear a newer failure from another preflight.
      if (JSON.stringify(latest.readFailures[options.accountId]) === JSON.stringify(readAttempt)) delete latest.readFailures[options.accountId]
    }, options)
  } catch (error) {
    options.signal?.throwIfAborted()
    if (options.shouldContinue && !options.shouldContinue()) return { claimed: false, amount: 0, reasons: [], campaigns: [], nextRetryAt: null }
    const failedAt = clock()
    if (todayKey(failedAt) !== expectedDay) return expired()
    const entry = await recordCheckinReadFailure(options.accountId, error, { now: failedAt, signal: options.signal, shouldContinue: options.shouldContinue })
    return { claimed: false, amount: 0, reasons: [entry.error], campaigns: [], readFailure: true, ...retryStatus(entry, failedAt) }
  }

  now = clock()
  if (todayKey(now) !== expectedDay) return expired()
  if (options.shouldContinue && !options.shouldContinue()) return { claimed: false, amount: 0, reasons: [], campaigns: [], nextRetryAt: null }
  // Retire pending retries when the fresh list says they are no longer
  // eligible. Otherwise a past-due record would reschedule a tight read loop.
  const retired = []
  for (const [key, attempt] of Object.entries(state.accounts[options.accountId] ?? {})) {
    if (attempt.day !== todayKey(now) || attempt.claimed || !retryStatus(attempt, now).retryable) continue
    const item = items.find((entry) => campaignKey(entry.campaignId) === key)
    if (item && isManuallyClaimable(item) && !isBenefitExpired(item, now)) {
      // A renumbered daily may turn into a manual-only offer. Keep its
      // manual retry budget, but remove it from the automatic schedule.
      if (options.dailyOnly && attempt.daily !== false && !isDailyCampaign(item)) retired.push([key, { ...attempt, daily: false }])
      continue
    }
    const reason = item && isRewardGone(item) ? '上游已标记领取，不再重试' : '上游活动已不可领取，不再重试'
    retired.push([key, { ...attempt, retryable: false, inProgress: false, nextRetryAt: undefined, error: reason, failureKind: item && isRewardGone(item) ? 'already_claimed' : 'ineligible' }])
  }
  if (retired.length) await mutateCheckinState((latest) => { for (const [key, attempt] of retired) (latest.accounts[options.accountId] ??= {})[key] = attempt }, options)
  const eligible = claimableCampaigns(items).filter((item) => !isBenefitExpired(item, now) && (!options.dailyOnly || isDailyCampaign(item)) && (options.campaignId === undefined || item.campaignId === options.campaignId))
  if (eligible.length === 0) return { claimed: false, amount: 0, skipped: true, reasons: options.dailyOnly ? [] : ['上游当前没有可领取的福利活动'], campaigns: [], nextRetryAt: null }
  const results = []
  for (const item of eligible) {
    options.signal?.throwIfAborted()
    if (todayKey(clock()) !== todayKey(now) || options.shouldContinue && !options.shouldContinue()) break
    results.push(await claimOne(client, { clock, item, accountId: options.accountId, signal: options.signal, shouldContinue: options.shouldContinue, dailyOnly: options.dailyOnly }))
  }
  const successful = results.filter((result) => result.claimed)
  return {
    claimed: successful.length > 0,
    amount: successful.reduce((sum, result) => sum + (result.unit === 'CREDIT' ? result.amount : 0), 0),
    reasons: results.filter((result) => result.retryState !== 'claimed' && result.reason).map((result) => result.reason),
    campaigns: results,
    nextRetryAt: earliestRetry(results),
  }
}

/** Credential preparation and campaign-list reads share a bounded, durable preflight policy. */
export async function recordCheckinReadFailure(accountId, error, { now = new Date(), prefix = '读取福利列表失败', phase = 'benefits', signal, shouldContinue }: CheckinOwner & { now?: Date; prefix?: string; phase?: string } = {}) {
  const failure = checkinFailure(error)
  return mutateCheckinState((state) => {
    const existing = readFailureToday(state, accountId, now)
    const retry = retryStatus(existing, now)
    if (existing && retry.retryState !== 'ready') return existing
    const attemptCount = Math.min(retry.attemptCount + 1, MAX_CHECKIN_ATTEMPTS)
    // Once campaign-list reads used this budget, a later credential failure
    // cannot make that history removable by the credential recovery path.
    const failurePhase = existing && !isCredentialReadFailure(existing) ? 'benefits' : phase
    const entry = { day: todayKey(now), at: now.getTime(), claimed: false, attemptCount, phase: failurePhase, ...failure, error: `${prefix}：${error?.message ?? error}`, ...(failure.retryable && attemptCount < MAX_CHECKIN_ATTEMPTS ? { nextRetryAt: now.getTime() + CHECKIN_RETRY_DELAYS_MS[attemptCount - 1] } : {}) }
    state.readFailures[accountId] = entry
    return entry
  }, { signal, shouldContinue })
}

/** Reserve the attempt durably before posting, so a crash cannot erase it. */
async function claimOne(client, { clock, item, accountId, signal, shouldContinue = () => true, dailyOnly }) {
  const now = clock()
  const key = campaignKey(item.campaignId)
  const label = item.title || `campaign ${item.campaignId}`
  const existing = attemptToday(readCheckinState(), accountId, item.campaignId, now)
  const retry = retryStatus(existing, now)
  if (existing && retry.retryState !== 'ready') return { key, campaignId: item.campaignId, label, claimed: false, reason: retryReason(label, retry), ...retry }
  const attemptCount = retry.attemptCount + 1
  const base = { day: todayKey(now), at: now.getTime(), claimed: false, attemptCount, daily: isDailyCampaign(item), retryable: true, inProgress: true, nextRetryAt: now.getTime() + CHECKIN_RETRY_DELAYS_MS[Math.min(attemptCount - 1, 1)] }
  await storeAttempt(accountId, key, base, { signal, shouldContinue })
  let result
  try {
    // claimBenefit re-reads the current upstream eligibility before any POST.
    result = await claimBenefit(client, item.campaignId, {
      clock, expectedDay: base.day, isEligible: dailyOnly ? isDailyCampaign : undefined,
      shouldContinue: () => !signal?.aborted && shouldContinue(),
    })
  } catch (error) {
    result = { ok: false, reason: error?.message ?? String(error), failure: { name: error?.name, code: error?.code, status: error?.status } }
  }
  // A stopped plugin retains the durable reservation, without claiming that
  // cancellation proved an already-sent upstream entitlement was undone.
  signal?.throwIfAborted()
  if (result.cancelled) {
    // The entitlement POST was never sent. Restore the previous budget so
    // deleting an account or disabling a run cannot consume a retry attempt.
    await mutateCheckinState(state => {
      const current = state.accounts[accountId]?.[key]
      if (current?.at !== base.at || current?.attemptCount !== base.attemptCount || !current.inProgress) return
      if (existing) state.accounts[accountId][key] = result.notDaily ? { ...existing, daily: false } : existing
      else {
        delete state.accounts[accountId][key]
        if (!Object.keys(state.accounts[accountId]).length) delete state.accounts[accountId]
      }
    }, { signal })
    const at = clock()
    if (result.notDaily || todayKey(at) !== base.day) return { key, campaignId: item.campaignId, label, claimed: false, cancelled: true, reason: result.notDaily ? undefined : result.reason, ...retryStatus(undefined, at) }
    return { key, campaignId: item.campaignId, label, claimed: false, cancelled: true, ...retryStatus(existing, at) }
  }
  if (!result.ok) {
    const failedAt = clock()
    const failure = checkinFailure({ ...result.failure, message: result.reason })
    const entry = { ...base, inProgress: false, ...failure, error: result.reason }
    if (failure.retryable && attemptCount < MAX_CHECKIN_ATTEMPTS) entry.nextRetryAt = failedAt.getTime() + CHECKIN_RETRY_DELAYS_MS[attemptCount - 1]
    else delete entry.nextRetryAt
    await storeAttempt(accountId, key, entry, { signal })
    return { key, campaignId: item.campaignId, label, claimed: false, reason: result.reason, ...retryStatus(entry, failedAt) }
  }
  const amount = rewardAmount(result.campaign)
  const entry = { ...base, inProgress: false, claimed: true, retryable: false, amount }
  delete entry.nextRetryAt
  await storeAttempt(accountId, key, entry, { signal })
  return { key, campaignId: item.campaignId, label, claimed: true, amount, unit: result.campaign.unit, ...retryStatus(entry, now) }
}

async function storeAttempt(accountId, key, attempt, owner: CheckinOwner = {}) {
  return mutateCheckinState((state) => { (state.accounts[accountId] ??= {})[key] = attempt }, owner)
}

/** Earliest durable retry for lifecycle scheduling, filtered to present accounts. */
export function nextCheckinRetryAt({ accountIds, dailyOnly = false, now = new Date() }: { accountIds?: string[]; dailyOnly?: boolean; now?: Date } = {}) {
  const state = readCheckinState()
  const allowed = accountIds ? new Set(accountIds) : null
  const retries = []
  for (const [accountId, campaigns] of Object.entries(state.accounts)) {
    if (allowed && !allowed.has(accountId)) continue
    // Claim attempts cannot run until their account can read the list again.
    // Scheduling a past-due POST during that wait creates a one-second loop.
    if (readFailureToday(state, accountId, now)) continue
    for (const [key, attempt] of Object.entries(campaigns)) {
      if (attempt.day !== todayKey(now)) continue
      if (dailyOnly && !(attempt.daily ?? DAILY_RANKS.has(Number(key)))) continue
      retries.push(retryStatus(attempt, now))
    }
  }
  for (const [accountId, attempt] of Object.entries(state.readFailures ?? {})) {
    if ((!allowed || allowed.has(accountId)) && attempt.day === todayKey(now)) retries.push(retryStatus(attempt, now))
  }
  const at = earliestRetry(retries)
  return at === null ? null : Math.max(now.getTime(), at)
}

/** Each attempted account belongs to one outcome, even with several rewards. */
export function newCheckinSummary() {
  return {
    attempted: 0, claimed: 0, partial: 0, failed: 0, skipped: 0,
    creditAmount: 0, nextRetryAt: null as number | null,
    failures: [] as Array<{ id: string; reason: string; failureKind?: string }>,
  }
}

export function addCheckinResult(summary: ReturnType<typeof newCheckinSummary>, id: string, result) {
  summary.attempted++
  const reasons = result.skipped ? [] : result.reasons ?? (result.reason ? [result.reason] : [])
  if (result.claimed) {
    if (reasons.length) summary.partial++
    else summary.claimed++
  } else if (reasons.length || result.ok === false) summary.failed++
  else summary.skipped++
  for (const campaign of result.campaigns ?? []) {
    if (campaign.claimed && campaign.unit === 'CREDIT' && Number.isFinite(campaign.amount)) summary.creditAmount += campaign.amount
  }
  if (Number.isFinite(result.nextRetryAt)) summary.nextRetryAt = Math.min(summary.nextRetryAt ?? Infinity, result.nextRetryAt)
  for (const reason of reasons) {
    const failure = result.campaigns?.find((campaign) => !campaign.claimed && campaign.reason === reason) ?? result
    summary.failures.push({ id, reason, ...(failure.failureKind ? { failureKind: failure.failureKind } : {}) })
  }
  return summary
}

/**
 * Claim once across every stored account after an explicit user action.
 *
 * Sequential on purpose: the gateway counts concurrent sessions with a small
 * ceiling, and a burst of parallel claims is the fastest way to hit it. One
 * account failing never stops the rest.
 *
 * @param {object} options run options.
 * @param {Array<{id: string, client: import('./gateway.js').MadaoClient, isCurrent?: () => boolean}>} options.targets accounts to check, in order.
 * @param {Date} [options.now] clock, for tests.
 * @param {boolean} [options.dailyOnly] restrict claims to recurring daily campaigns.
 * @param {() => boolean} [options.shouldContinue] checked before each account.
 * @param {(id: string) => boolean} [options.shouldInclude] recheck membership before each account and claim.
 * @returns {Promise<ReturnType<typeof newCheckinSummary>>} the summary.
 */
export async function claimAllDaily({ targets, now = undefined as Date | undefined, expectedDay = todayKey(now), dailyOnly = false, signal = undefined as AbortSignal | undefined, shouldContinue = () => true, shouldInclude = () => true }) {
  const summary = newCheckinSummary()

  for (const target of targets ?? []) {
    signal?.throwIfAborted()
    if (!shouldContinue()) break
    const current = () => shouldInclude(target.id) && (target.isCurrent?.() ?? true)
    if (!current()) continue
    try {
      const result = await claimDaily(target.client, { accountId: target.id, now, expectedDay, dailyOnly, signal, shouldContinue: () => shouldContinue() && current() })
      addCheckinResult(summary, target.id, result)
    } catch (error) {
      signal?.throwIfAborted()
      addCheckinResult(summary, target.id, { ok: false, reason: error?.message ?? String(error) })
    }
  }

  return summary
}

/**
 * What check-in has done today, for the settings page.
 *
 * An account counts as done only when every campaign it could claim has been
 * dealt with; a half-signed account is still pending.
 * @param {Array<{id: string, label: string, state?: object, checkin?: object}>} accounts the pool, in display order.
 * @param {Date} [now] clock, for tests.
 * @returns {{total: number, done: number, pending: number, lastError?: string}} today's progress.
 */
export function todaySummary(accounts, now = new Date()) {
  const state = readCheckinState()
  const today = todayKey(now)
  let done = 0
  let lastError
  for (const account of accounts ?? []) {
    // A fresh roster also knows about web claims and newly published rewards
    // that have no local attempt. The account and check-in routes name it differently.
    const live = account.checkin ?? account.state
    if (live?.available && typeof live.claimedToday === 'boolean') {
      if (live.claimedToday) done += 1
      else {
        const failure = live.campaigns?.find(campaign => !campaign.claimedToday && campaign.lastError)
        if (failure) lastError ??= `${account.label}：${failure.lastError}`
      }
      continue
    }
    const entry = state.accounts[account.id] ?? {}
    const attempts = Object.values(entry).filter((attempt) => isAttempt(attempt) && attempt.day === today)
    if (attempts.length === 0) continue
    if (attempts.every((attempt) => attempt.claimed || attempt.failureKind === 'already_claimed')) done += 1
    else {
      const failure = attempts.find((attempt) => !attempt.claimed && attempt.failureKind !== 'already_claimed' && attempt.error !== undefined)
      if (failure !== undefined) lastError ??= `${account.label}：${failure.error}`
    }
  }
  const total = (accounts ?? []).length
  return {
    total,
    done,
    pending: Math.max(0, total - done),
    ...(lastError === undefined ? {} : { lastError }),
  }
}
