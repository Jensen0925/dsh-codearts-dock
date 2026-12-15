/** Controlled check-in retries, with fake gateways and an isolated local store. */
import assert from 'node:assert/strict'
import { afterAll, afterEach, beforeEach, test, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const scratch = mkdtempSync(join(tmpdir(), 'dca-checkin-retry-'))
process.env.APPDATA = scratch
process.env.XDG_CONFIG_HOME = scratch
process.env.DSH_CONNECT_CODEARTS_LEGACY_CREDENTIAL = join(scratch, 'absent-legacy.json')
const { CONFIG_DIR } = await import('../src/paths.ts')
const checkin = await import('../src/checkin.ts')
const { claimBenefit } = await import('../src/account.ts')
mkdirSync(CONFIG_DIR, { recursive: true })
beforeEach(() => rmSync(checkin.CHECKIN_STATE_PATH, { force: true }))
afterEach(() => vi.useRealTimers())
afterAll(() => rmSync(scratch, { recursive: true, force: true }))
const clock = new Date('2026-11-29T10:00:00+08:00')
const later = (ms: number) => new Date(clock.getTime() + ms)
const network = () => Object.assign(new Error('fetch failed'), { code: 'ECONNRESET' })
function benefit(id = 34, extra = {}) {
  return { campaignId: id, title: id === 34 ? '每日签到' : id === 40 ? 'Skill创新赛每日签到礼' : '一次性福利', claimable: true, status: 'ELIGIBLE', type: 'USER_LOGIN', pendingTotalAmount: 100, benefitAmount: 100, extra: { triggerMode: 'MANUAL_CLAIM' }, ...extra }
}
function fake(options: { items?: any[]; outcomes?: any[]; keepClaimable?: boolean } = {}) {
  const calls = { reads: 0, posts: [] as number[] }
  const items = options.items ?? [benefit()]
  const outcomes = [...(options.outcomes ?? [])]
  const client = {
    getJson: async () => { calls.reads++; return { data: { items } } },
    postJson: async (_: string, body: any) => {
      calls.posts.push(body.campaignId)
      const result = outcomes.length ? outcomes.shift() : { code: 0 }
      if (result instanceof Error) throw result
      if ((result?.code === 0 || result?.ok === true || result?.success === true) && !options.keepClaimable) {
        const item = items.find(item => item.campaignId === body.campaignId)
        if (item) { item.claimable = false; item.status = 'CONFIRMED' }
      }
      return result
    },
  }
  return { client, calls, items }
}
function stored(accountId: string, campaignId = 34) {
  return JSON.parse(readFileSync(checkin.CHECKIN_STATE_PATH, 'utf8')).accounts[accountId][String(campaignId)]
}

test('cancellation during the final eligibility read sends no claim and restores its retry budget', async () => {
  const gateway = fake({ outcomes: [network(), { code: 0 }], keepClaimable: true })
  const first = await checkin.claimDaily(gateway.client, { accountId: 'cancel-before-post', now: clock })
  const previous = stored('cancel-before-post')
  assert.equal(first.campaigns[0].attemptCount, 1)
  let include = true
  const original = gateway.client.getJson
  let reads = 0
  gateway.client.getJson = async () => {
    const result = await original()
    if (++reads === 2) include = false
    return result
  }
  const cancelled = await checkin.claimDaily(gateway.client, { accountId: 'cancel-before-post', now: later(60_000), shouldContinue: () => include })
  assert.equal(cancelled.claimed, false)
  assert.equal(gateway.calls.posts.length, 1, 'only the earlier failed POST was sent')
  assert.deepEqual(stored('cancel-before-post'), previous, 'an unsent attempt does not consume a retry')
  gateway.client.getJson = original
  const retried = await checkin.claimDaily(gateway.client, { accountId: 'cancel-before-post', now: later(60_000) })
  assert.equal(retried.claimed, true)
  assert.equal(retried.campaigns[0].attemptCount, 2)
})

test('cancelling a first claim before its entitlement POST leaves no orphaned account record', async () => {
  const gateway = fake()
  let include = true
  const original = gateway.client.getJson
  let reads = 0
  gateway.client.getJson = async () => {
    const result = await original()
    if (++reads === 2) include = false
    return result
  }
  const result = await checkin.claimDaily(gateway.client, { accountId: 'removed-before-post', now: clock, shouldContinue: () => include })
  assert.equal(result.claimed, false)
  assert.equal(gateway.calls.posts.length, 0)
  assert.equal(checkin.readCheckinState().accounts['removed-before-post'], undefined)
})

test('a failed eligibility re-read after cancellation does not reserve a retry', async () => {
  const gateway = fake()
  let include = true
  const original = gateway.client.getJson
  let reads = 0
  gateway.client.getJson = async () => {
    if (++reads === 2) { include = false; throw network() }
    return original()
  }
  await checkin.claimDaily(gateway.client, { accountId: 'cancelled-list-failure', now: clock, shouldContinue: () => include })
  assert.equal(gateway.calls.posts.length, 0)
  assert.equal(checkin.readCheckinState().accounts['cancelled-list-failure'], undefined)
})

test('temporary failure waits one minute and a later retry succeeds', async () => {
  const { client, calls } = fake({ outcomes: [network(), { code: 0 }] })
  const first = await checkin.claimDaily(client, { accountId: 'retry', now: clock })
  assert.equal(first.claimed, false)
  assert.equal(first.campaigns[0].attemptCount, 1)
  assert.equal(first.campaigns[0].retryState, 'cooling')
  assert.equal(first.nextRetryAt, later(60_000).getTime())
  const waiting = await checkin.claimDaily(client, { accountId: 'retry', now: later(59_999), force: true })
  assert.equal(waiting.campaigns[0].retryState, 'cooling', 'force may not bypass safety bounds')
  assert.equal(calls.posts.length, 1)
  const second = await checkin.claimDaily(client, { accountId: 'retry', now: later(60_000) })
  assert.equal(second.claimed, true)
  assert.equal(second.campaigns[0].attemptCount, 2)
  assert.equal(second.nextRetryAt, null)
  assert.equal(stored('retry').claimed, true)
  assert.equal(stored('retry').nextRetryAt, undefined)
})

test.each([
  ['an explicit zero pending reward', 0, 0],
  ['a missing pending reward', undefined, 100],
  ['a null pending reward', null, 100],
  ['a negative pending reward', -1, 100],
  ['a non-finite pending reward', Number.POSITIVE_INFINITY, 100],
  ['a malformed pending reward', {}, 100],
])('%s is normalized consistently in reads and claim records', async (_label, pendingTotalAmount, expected) => {
  const gateway = fake({ items: [benefit(34, { pendingTotalAmount, benefitAmount: 100 })] })
  const view = await checkin.readCheckin(gateway.client, { accountId: 'reward-boundary', now: clock })
  assert.equal(view.claimable, true)
  assert.equal(view.amount, expected)
  assert.equal(view.campaigns[0].amount, expected)

  const result = await checkin.claimDaily(gateway.client, { accountId: 'reward-boundary', now: clock })
  assert.equal(result.claimed, true)
  assert.equal(result.amount, expected)
  assert.equal(result.campaigns[0].amount, expected)
  assert.equal(stored('reward-boundary').amount, expected)
})

test('reward sorting honors zero pending amounts and excludes invalid or negative rewards', () => {
  const campaign = (campaignId: number, pendingAmount: unknown, amount: unknown) => ({ campaignId, pendingAmount, amount, claimable: true, triggerMode: 'MANUAL_CLAIM' })
  const sorted = checkin.claimableCampaigns([
    campaign(100, 0, 500),
    campaign(101, Number.NaN, 50),
    campaign(102, -1, -20),
    campaign(103, 25, 200),
    campaign(104, undefined, Number.POSITIVE_INFINITY),
  ])
  assert.deepEqual(sorted.map(item => item.campaignId), [101, 103, 100, 102, 104])
})

test.each([[0, 60_000], [1, 300_000]])('a slow claim failure starts its full cooldown when attempt %i completes', async (previousFailures, delay) => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(clock)
  const gateway = fake({ outcomes: [...Array.from({ length: previousFailures + 1 }, network), { code: 0 }] })
  const post = gateway.client.postJson
  gateway.client.postJson = async (path, body) => {
    if (gateway.calls.posts.length === previousFailures) vi.setSystemTime(Date.now() + 61_000)
    return post(path, body)
  }
  if (previousFailures) {
    const initial = await checkin.claimDaily(gateway.client, { accountId: 'slow-claim' })
    vi.setSystemTime(initial.nextRetryAt)
  }
  const result = await checkin.claimDaily(gateway.client, { accountId: 'slow-claim' })
  const failedAt = Date.now()
  assert.equal(result.nextRetryAt, failedAt + delay)
  assert.equal(result.campaigns[0].retryState, 'cooling')
  await checkin.claimDaily(gateway.client, { accountId: 'slow-claim' })
  vi.setSystemTime(failedAt + delay - 1)
  await checkin.claimDaily(gateway.client, { accountId: 'slow-claim' })
  assert.equal(gateway.calls.posts.length, previousFailures + 1, 'neither immediate nor premature retries may POST')
  vi.setSystemTime(failedAt + delay)
  assert.equal((await checkin.claimDaily(gateway.client, { accountId: 'slow-claim' })).claimed, true)
  assert.equal(gateway.calls.posts.length, previousFailures + 2)
})

test.each([[0, 60_000], [1, 300_000]])('a slow list failure starts its full cooldown when read attempt %i completes', async (previousFailures, delay) => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(clock)
  let reads = 0
  const client = { getJson: async () => {
    if (reads++ === previousFailures) vi.setSystemTime(Date.now() + 61_000)
    throw network()
  } }
  if (previousFailures) {
    const initial = await checkin.claimDaily(client, { accountId: 'slow-list' })
    vi.setSystemTime(initial.nextRetryAt)
  }
  const result = await checkin.claimDaily(client, { accountId: 'slow-list' })
  const failedAt = Date.now()
  assert.equal(result.nextRetryAt, failedAt + delay)
  assert.equal(result.retryState, 'cooling')
  await checkin.claimDaily(client, { accountId: 'slow-list' })
  vi.setSystemTime(failedAt + delay - 1)
  await checkin.claimDaily(client, { accountId: 'slow-list' })
  assert.equal(reads, previousFailures + 1)
  vi.setSystemTime(failedAt + delay)
  await checkin.claimDaily(client, { accountId: 'slow-list' })
  assert.equal(reads, previousFailures + 2)
})

test('later campaigns record their own start time after an earlier slow request', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(clock)
  const gateway = fake({ items: [benefit(34), benefit(40)], outcomes: [network(), network()] })
  const post = gateway.client.postJson
  gateway.client.postJson = async (path, body) => {
    if (body.campaignId === 34) vi.setSystemTime(Date.now() + 61_000)
    return post(path, body)
  }
  await checkin.claimDaily(gateway.client, { accountId: 'later-campaign' })
  assert.equal(stored('later-campaign', 40).at, later(61_000).getTime())
  assert.equal(stored('later-campaign', 40).nextRetryAt, later(121_000).getTime())
})

test('third temporary failure exhausts the daily cap after the five-minute second delay', async () => {
  const { client, calls } = fake({ outcomes: [network(), network(), network(), { code: 0 }] })
  await checkin.claimDaily(client, { accountId: 'cap', now: clock })
  const second = await checkin.claimDaily(client, { accountId: 'cap', now: later(60_000) })
  assert.equal(second.nextRetryAt, later(360_000).getTime())
  await checkin.claimDaily(client, { accountId: 'cap', now: later(359_999) })
  assert.equal(calls.posts.length, 2)
  const third = await checkin.claimDaily(client, { accountId: 'cap', now: later(360_000) })
  assert.equal(third.campaigns[0].retryState, 'exhausted')
  assert.equal(third.campaigns[0].attemptCount, 3)
  assert.equal(third.nextRetryAt, null)
  const fourth = await checkin.claimDaily(client, { accountId: 'cap', now: later(900_000), force: true })
  assert.equal(fourth.claimed, false)
  assert.equal(calls.posts.length, 3)
  assert.equal(checkin.nextCheckinRetryAt({ now: later(900_000) }), null)
})

test('a new Beijing day resets the attempt allowance', async () => {
  const { client, calls } = fake({ outcomes: [network(), network(), network(), { code: 0 }] })
  for (const ms of [0, 60_000, 360_000]) await checkin.claimDaily(client, { accountId: 'new-day', now: later(ms) })
  const result = await checkin.claimDaily(client, { accountId: 'new-day', now: new Date('2026-11-30T10:00:00+08:00') })
  assert.equal(result.claimed, true)
  assert.equal(result.campaigns[0].attemptCount, 1)
  assert.equal(calls.posts.length, 4)
})

test.each([
  [Object.assign(new Error('quota temporarily busy'), { status: 429 }), 'rate_limited'],
  [Object.assign(new Error('no response'), { status: 408 }), 'network'],
  [Object.assign(new Error('DNS lookup failed'), { code: 'EAI_AGAIN' }), 'network'],
  [Object.assign(new Error('connection closed'), { code: 'und-err-socket' }), 'network'],
  [Object.assign(new Error('transport unavailable'), { code: 'NETWORK_ERROR' }), 'network'],
  [Object.assign(new Error('denied'), { status: 403, code: 'NETWORK_ERROR' }), 'credentials'],
  [Object.assign(new Error('busy'), { status: 429, code: 'EAI_AGAIN' }), 'rate_limited'],
  [Object.assign(new Error('payment required'), { status: 402, code: 'EAI_AGAIN' }), 'business'],
  [Object.assign(new Error('request expired'), { name: 'TimeoutError' }), 'network'],
  [Object.assign(new Error('upstream unavailable'), { status: 503 }), 'gateway'],
  [Object.assign(new Error('denied'), { status: 403 }), 'credentials'],
  [Object.assign(new Error('unknown business rejection'), { code: 'UNRECOGNIZED' }), 'business'],
  [new Error('Already claimed'), 'already_claimed'],
  [new Error('not eligible'), 'ineligible'],
] as const)('failure classification preserves retry bounds for %s', async (failure, kind) => {
  const { client } = fake({ outcomes: [failure] })
  await checkin.claimDaily(client, { accountId: 'classify', now: clock })
  const record = stored('classify')
  assert.equal(record.failureKind, kind)
  assert.equal(record.retryable, ['network', 'rate_limited', 'gateway'].includes(kind))
})

test('request timeouts and DNS failures in list reads use the shared retry schedule', async () => {
  const accountId = 'retry-transport'
  const gateway = fake()
  const read = gateway.client.getJson
  let attempts = 0
  gateway.client.getJson = async () => {
    attempts++
    if (attempts === 1) throw new Error('HTTP 408')
    if (attempts === 2) throw Object.assign(new Error('lookup failed'), { cause: { code: 'eai_again' } })
    return read()
  }
  for (const [now, next, count] of [[0, 60_000, 1], [60_000, 360_000, 2]]) {
    const result = await checkin.claimDaily(gateway.client, { accountId, now: later(now) })
    assert.equal(result.failureKind, 'network')
    assert.equal(result.nextRetryAt, later(next).getTime())
    await checkin.claimDaily(gateway.client, { accountId, now: later(next - 1) })
    assert.equal(attempts, count)
    assert.equal(gateway.calls.posts.length, 0)
  }
  const recovered = await checkin.claimDaily(gateway.client, { accountId, now: later(360_000) })
  assert.equal(recovered.claimed, true)
  assert.deepEqual(gateway.calls.posts, [34])
})

test.each([
  [Object.assign(new Error('request expired'), { name: 'TimeoutError' }), 'network'],
  [Object.assign(new Error('quota temporarily busy'), { status: 429 }), 'rate_limited'],
  [Object.assign(new Error('upstream unavailable'), { status: 503 }), 'gateway'],
] as const)('cooling and exhausted summaries preserve the original %s classification', async (failure, kind) => {
  const gateway = fake({ outcomes: [failure, failure, failure] })
  const targets = [{ id: 'retained-cause', client: gateway.client }]
  await checkin.claimAllDaily({ targets, now: clock })
  const cooling = await checkin.claimAllDaily({ targets, now: later(1) })
  assert.equal(cooling.failures[0].failureKind, kind)
  assert.ok(cooling.failures[0].reason.includes(failure.message))
  assert.equal(gateway.calls.posts.length, 1)
  await checkin.claimAllDaily({ targets, now: later(60_000) })
  await checkin.claimAllDaily({ targets, now: later(360_000) })
  const exhausted = await checkin.claimAllDaily({ targets, now: later(900_000) })
  assert.equal(exhausted.failures[0].failureKind, kind)
  assert.ok(exhausted.failures[0].reason.includes(failure.message))
  assert.equal(gateway.calls.posts.length, 3, 'reporting the cause does not bypass the daily cap')
})

test('exhausted preflight summaries preserve a code-based network cause', async () => {
  let reads = 0
  const client = { getJson: async () => { reads++; throw Object.assign(new Error('request expired'), { name: 'TimeoutError' }) } }
  const targets = [{ id: 'preflight-cause', client }]
  for (const ms of [0, 60_000, 360_000]) await checkin.claimAllDaily({ targets, now: later(ms) })
  const exhausted = await checkin.claimAllDaily({ targets, now: later(900_000) })
  assert.equal(exhausted.failures[0].failureKind, 'network')
  assert.match(exhausted.failures[0].reason, /3 次尝试上限.*request expired/)
  assert.equal(reads, 3)
})

test('a business refusal in a successful HTTP reply is terminal, not a successful claim', async () => {
  const { client, calls } = fake({ outcomes: [{ code: 'ELIGIBILITY_DENIED', message: '不符合领取资格' }] })
  const first = await checkin.claimDaily(client, { accountId: 'business', now: clock })
  assert.equal(first.claimed, false)
  assert.equal(first.campaigns[0].retryState, 'skipped')
  await checkin.claimDaily(client, { accountId: 'business', now: later(500_000) })
  assert.equal(calls.posts.length, 1)
})

test('an already-claimed refusal is shown as signed and is never retried', async () => {
  const { client, calls } = fake({ outcomes: [{ code: 'ALREADY_CLAIMED', message: '已经领取' }], keepClaimable: true })
  await checkin.claimDaily(client, { accountId: 'already', now: clock })
  const view = await checkin.readCheckin(client, { accountId: 'already', now: later(60_000) })
  assert.equal(view.claimedToday, true)
  assert.equal(view.claimable, false)
  assert.deepEqual(checkin.todaySummary([{ id: 'already', label: '已签账号' }], clock), { total: 1, done: 1, pending: 0 })
  await checkin.claimDaily(client, { accountId: 'already', now: later(500_000) })
  assert.equal(calls.posts.length, 1)
})

test('expired campaigns are excluded consistently from the read-only status and claims', async () => {
  const { client, calls } = fake({ items: [benefit(34, { expireAt: later(-1).toISOString() })] })
  const view = await checkin.readCheckin(client, { accountId: 'expired', now: clock })
  assert.equal(view.available, false)
  assert.equal(view.claimable, false)
  assert.equal(view.amount, 0)
  assert.equal(view.campaigns.length, 0)
  assert.equal(view.unavailable[0].campaignId, 34)
  await checkin.claimDaily(client, { accountId: 'expired', now: clock })
  assert.equal(calls.posts.length, 0)
})

test.each([undefined, null, 'AUTO_GRANT', 'UNKNOWN'])('undeclared manual mode %s never reaches a claim POST', async mode => {
  const { client, calls } = fake({ items: [benefit(34, { extra: { triggerMode: mode } })] })
  assert.equal((await checkin.readCheckin(client, { accountId: 'mode', now: clock })).claimable, false)
  await checkin.claimDaily(client, { accountId: 'mode', now: clock })
  assert.equal((await claimBenefit(client, 34)).ok, false)
  assert.equal(calls.posts.length, 0)
})

test.each(['exact', 'invalid'])('campaigns with %s expiry are excluded by both the status and direct claim guard', async kind => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(clock)
  const { client, calls } = fake({ items: [benefit(34, { expireAt: kind === 'exact' ? clock.toISOString() : 'invalid-date' })] })
  assert.equal((await checkin.readCheckin(client, { accountId: 'expiry', now: clock })).claimable, false)
  await checkin.claimDaily(client, { accountId: 'expiry', now: clock })
  assert.equal((await claimBenefit(client, 34)).ok, false)
  assert.equal(calls.posts.length, 0)
})

test('claim idempotency keys share the Beijing midnight boundary with local attempts', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const gateway = fake({ keepClaimable: true })
  const keys: string[] = []
  const post = gateway.client.postJson
  gateway.client.postJson = async (path, body) => {
    keys.push(body.idempotentKey)
    return post(path, body)
  }
  for (const instant of [
    '2026-12-06T23:59:59.999+08:00',
    '2026-12-07T00:00:00.000+08:00',
    '2026-12-07T07:59:59.999+08:00',
    '2026-12-07T08:00:00.000+08:00',
    '2026-12-07T09:00:00.000+08:00',
    '2026-12-08T00:01:00.000+08:00',
  ]) {
    vi.setSystemTime(new Date(instant))
    assert.equal((await claimBenefit(gateway.client, 34)).ok, true)
    assert.equal(keys.at(-1), `codearts-claim-34-${checkin.todayKey()}`)
  }
  assert.deepEqual(keys, [
    'codearts-claim-34-2026-12-06',
    'codearts-claim-34-2026-12-07',
    'codearts-claim-34-2026-12-07',
    'codearts-claim-34-2026-12-07',
    'codearts-claim-34-2026-12-07',
    'codearts-claim-34-2026-12-08',
  ])
})

test('a malformed welfare response preserves pending claims and schedules a bounded read retry', async () => {
  const { client, calls } = fake({ outcomes: [network()] })
  await checkin.claimDaily(client, { accountId: 'malformed', now: clock })
  const attempt = stored('malformed')
  client.getJson = async () => ({ data: { items: {} } }) as any
  const result = await checkin.claimDaily(client, { accountId: 'malformed', now: later(60_000) })
  assert.equal(result.readFailure, true)
  assert.equal(result.retryState, 'cooling')
  assert.equal(result.nextRetryAt, later(120_000).getTime())
  assert.deepEqual(stored('malformed'), attempt, 'a corrupt list cannot retire a valid pending claim')
  assert.equal(calls.posts.length, 1)
})

test('batch results count each account once, retain campaign failures and sum only newly claimed credits', async () => {
  const one = fake({ items: [benefit(), benefit(40, { benefitUnit: 'COUPON' })] })
  const mixed = fake({ items: [benefit(), benefit(40), benefit(42)], outcomes: [{ code: 0 }, network(), network()] })
  const failed = fake({ outcomes: [network()] })
  const skipped = fake({ items: [] })
  const summary = await checkin.claimAllDaily({
    now: clock,
    targets: [one, mixed, failed, skipped].map(({ client }, i) => ({ id: 'account-' + i, client })),
  })
  const { failures, ...counts } = summary
  assert.deepEqual(counts, { attempted: 4, claimed: 1, partial: 1, failed: 1, skipped: 1, creditAmount: 200, nextRetryAt: later(60_000).getTime() })
  assert.deepEqual(failures.map(failure => failure.id), ['account-1', 'account-1', 'account-2'])
  const retry = await checkin.claimAllDaily({ now: later(60_000), targets: [{ id: 'account-1', client: mixed.client }] })
  assert.equal(retry.claimed, 1)
  assert.equal(retry.creditAmount, 200)
  assert.deepEqual(mixed.calls.posts, [34, 40, 42, 40, 42])
})

test('single-account retries only add CREDIT rewards and keep coupon-only successes', async () => {
  const gateway = fake({
    items: [benefit(), benefit(42, { benefitUnit: 'COUPON', pendingTotalAmount: 5 })],
    outcomes: [{ code: 0 }, network(), { code: 0 }],
  })
  const accountId = 'mixed-units'
  const before = await checkin.readCheckin(gateway.client, { accountId, now: clock })
  assert.equal(before.amount, 100)
  const result = await checkin.claimDaily(gateway.client, { accountId, now: clock })
  const first = checkin.addCheckinResult(checkin.newCheckinSummary(), accountId, result)
  assert.equal(first.partial, 1)
  assert.equal(first.creditAmount, 100)
  const now = later(60_000)
  const ready = await checkin.readCheckin(gateway.client, { accountId, now })
  assert.equal(ready.claimable, true)
  assert.equal(ready.amount, 0)
  const retried = await checkin.claimDaily(gateway.client, { accountId, now })
  assert.equal(retried.amount, 0)
  assert.equal(retried.campaigns[0].amount, 5)
  const summary = checkin.addCheckinResult(checkin.newCheckinSummary(), accountId, retried)
  assert.equal(summary.claimed, 1)
  assert.equal(summary.creditAmount, 0)
  assert.deepEqual(gateway.calls.posts, [34, 42, 42])
})

test('the daily summary reports a remaining failure instead of an already-claimed campaign', async () => {
  const { client } = fake({ items: [benefit(34), benefit(40)], outcomes: [{ code: 'ALREADY_CLAIMED', message: '已经领取' }, network()] })
  await checkin.claimDaily(client, { accountId: 'mixed', now: clock })
  const summary = checkin.todaySummary([{ id: 'mixed', label: '混合账号' }], clock)
  assert.equal(summary.done, 0)
  assert.equal(summary.pending, 1)
  assert.equal(summary.lastError, '混合账号：fetch failed')
})

test('read-only status exposes the cooldown and stops presenting the activity as immediately claimable', async () => {
  const { client } = fake({ outcomes: [network()] })
  await checkin.claimDaily(client, { accountId: 'status', now: clock })
  const cooling = await checkin.readCheckin(client, { accountId: 'status', now: later(1) })
  assert.equal(cooling.claimable, false)
  assert.equal(cooling.campaigns[0].retryState, 'cooling')
  assert.equal(cooling.campaigns[0].attemptCount, 1)
  assert.equal(cooling.campaigns[0].maxAttempts, 3)
  assert.equal(cooling.campaigns[0].nextRetryAt, later(60_000).getTime())
  assert.match(cooling.campaigns[0].reason ?? '', /冷却/)
  const ready = await checkin.readCheckin(client, { accountId: 'status', now: later(60_000) })
  assert.equal(ready.claimable, true)
  assert.equal(ready.campaigns[0].retryState, 'ready')
})

test('a newly ineligible upstream campaign retires a due retry without posting or creating a read loop', async () => {
  const { client, calls, items } = fake({ outcomes: [network()] })
  await checkin.claimDaily(client, { accountId: 'stale', now: clock })
  items[0].claimable = false
  items[0].status = 'CONFIRMED'
  await checkin.claimDaily(client, { accountId: 'stale', now: later(60_000) })
  assert.equal(calls.posts.length, 1)
  assert.equal(checkin.nextCheckinRetryAt({ accountIds: ['stale'], now: later(60_001) }), null)
  assert.equal(stored('stale').retryable, false)
})

test('concurrent claims for the same account cannot duplicate a write even with stale upstream eligibility', async () => {
  let started!: () => void
  let release!: () => void
  const ready = new Promise<void>(resolve => { started = resolve })
  const hold = new Promise<void>(resolve => { release = resolve })
  const gateway = fake({ keepClaimable: true })
  let posts = 0
  gateway.client.postJson = async () => { posts++; started(); await hold; return { code: 0 } }
  const first = checkin.claimDaily(gateway.client, { accountId: 'overlap', now: clock })
  await ready
  const pending = stored('overlap')
  assert.equal(pending.inProgress, true)
  assert.equal(pending.attemptCount, 1)
  const second = checkin.claimDaily(gateway.client, { accountId: 'overlap', now: clock })
  await new Promise(setImmediate)
  assert.equal(posts, 1)
  release()
  await Promise.all([first, second])
  assert.equal(posts, 1)
})

test('parallel accounts merge their records rather than overwriting each other', async () => {
  const a = fake(), b = fake()
  await Promise.all([checkin.claimDaily(a.client, { accountId: 'parallel-a', now: clock }), checkin.claimDaily(b.client, { accountId: 'parallel-b', now: clock })])
  assert.equal(stored('parallel-a').claimed, true)
  assert.equal(stored('parallel-b').claimed, true)
})

test('manual batch and automatic claims share the same attempt count and cooldown', async () => {
  const gateway = fake({ outcomes: [network(), network(), { code: 0 }] })
  await checkin.claimAllDaily({ targets: [{ id: 'shared', client: gateway.client }], dailyOnly: true, now: clock })
  await checkin.claimDaily(gateway.client, { accountId: 'shared', now: later(10_000) })
  assert.equal(gateway.calls.posts.length, 1)
  await checkin.claimDaily(gateway.client, { accountId: 'shared', now: later(60_000) })
  await checkin.claimAllDaily({ targets: [{ id: 'shared', client: gateway.client }], dailyOnly: true, now: later(360_000) })
  assert.equal(stored('shared').attemptCount, 3)
  assert.equal(stored('shared').claimed, true)
})

test('batch claims start each cooldown after its own slow request completes', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(clock)
  const first = fake({ outcomes: [network()] })
  const second = fake({ outcomes: [network()] })
  for (const gateway of [first, second]) {
    const post = gateway.client.postJson
    gateway.client.postJson = async (path, body) => {
      vi.setSystemTime(Date.now() + 61_000)
      return post(path, body)
    }
  }
  await checkin.claimAllDaily({ targets: [
    { id: 'batch-first', client: first.client },
    { id: 'batch-second', client: second.client },
  ] })
  assert.equal(stored('batch-first').at, clock.getTime())
  assert.equal(stored('batch-first').nextRetryAt, later(121_000).getTime())
  assert.equal(stored('batch-second').at, later(61_000).getTime())
  assert.equal(stored('batch-second').nextRetryAt, later(182_000).getTime())
  assert.equal(checkin.retryStatus(stored('batch-second')).retryState, 'cooling')
})

test('lifecycle guard stops claims while manual claims remain available', async () => {
  const gateway = fake()
  const skipped = await checkin.claimDaily(gateway.client, { accountId: 'disabled', now: clock, shouldContinue: () => false })
  assert.equal(skipped.claimed, false)
  assert.equal(gateway.calls.reads, 0)
  await checkin.claimDaily(gateway.client, { accountId: 'disabled', now: clock })
  assert.equal(gateway.calls.posts.length, 1)
})

test('legacy failed records acquire a safe retry delay without forgetting a successful claim', async () => {
  writeFileSync(checkin.CHECKIN_STATE_PATH, JSON.stringify({ accounts: {
    legacy: { credits: { day: checkin.todayKey(clock), at: clock.getTime(), claimed: false, error: '网络连接失败' }, skill: { day: checkin.todayKey(clock), at: clock.getTime(), claimed: true } },
  } }))
  const state = checkin.readCheckinState()
  assert.equal(checkin.retryStatus(state.accounts.legacy['34'], later(1)).retryState, 'cooling')
  assert.equal(checkin.retryStatus(state.accounts.legacy['40'], clock).retryState, 'claimed')
  assert.equal(checkin.nextCheckinRetryAt({ accountIds: ['legacy'], now: clock }), later(60_000).getTime())
})

test('legacy local-day attempts migrate from their timestamp to the Beijing date', async () => {
  const at = new Date('2026-12-06T09:00:00+08:00').getTime()
  const now = new Date('2026-12-06T09:02:00+08:00')
  const oldAttempt = {
    day: '2026-12-05', // A prior America/Los_Angeles build stored its local date.
    at,
    claimed: false,
    attemptCount: 2,
    retryable: true,
    daily: true,
    nextRetryAt: at + 300_000,
    error: 'fetch failed',
  }
  writeFileSync(checkin.CHECKIN_STATE_PATH, JSON.stringify({
    accounts: { legacy: { '34': oldAttempt } },
    readFailures: { legacy: { ...oldAttempt, phase: 'credentials' } },
  }))

  const state = checkin.readCheckinState()
  assert.equal(state.accounts.legacy['34'].day, '2026-12-06')
  assert.equal(state.readFailures.legacy.day, '2026-12-06')
  assert.equal(checkin.attemptToday(state, 'legacy', 34, now).attemptCount, 2)
  assert.equal(checkin.nextCheckinRetryAt({ accountIds: ['legacy'], dailyOnly: true, now }), at + 300_000)
})

test('scheduler ignores one-off retries, removed accounts and exhausted attempts', async () => {
  const daily = fake({ outcomes: [network()] })
  const oneoff = fake({ items: [benefit(42)], outcomes: [network()] })
  await checkin.claimDaily(daily.client, { accountId: 'daily', now: clock })
  await checkin.claimDaily(oneoff.client, { accountId: 'oneoff', now: later(1_000) })
  assert.equal(checkin.nextCheckinRetryAt({ accountIds: ['oneoff'], dailyOnly: true, now: clock }), null)
  assert.equal(checkin.nextCheckinRetryAt({ accountIds: ['deleted'], now: clock }), null)
  assert.equal(checkin.nextCheckinRetryAt({ accountIds: ['daily'], dailyOnly: true, now: clock }), later(60_000).getTime())
})

test('temporary list failures have an independent capped read retry policy', async () => {
  let reads = 0
  const client = { getJson: async () => { reads++; throw Object.assign(new Error('read timed out'), { name: 'TimeoutError' }) } }
  const first = await checkin.claimDaily(client, { accountId: 'read-fail', now: clock })
  assert.equal(first.readFailure, true)
  assert.equal(first.nextRetryAt, later(60_000).getTime())
  await checkin.claimDaily(client, { accountId: 'read-fail', now: later(1) })
  assert.equal(reads, 1)
  await checkin.claimDaily(client, { accountId: 'read-fail', now: later(60_000) })
  const exhausted = await checkin.claimDaily(client, { accountId: 'read-fail', now: later(360_000) })
  assert.equal(exhausted.retryState, 'exhausted')
  assert.equal(reads, 3)
  assert.equal(checkin.nextCheckinRetryAt({ now: later(360_001) }), null)
  assert.deepEqual(checkin.readCheckinState().accounts, {}, 'list failures do not consume entitlement attempts')
})

test('list retry success clears the read-failure record before claiming', async () => {
  const gateway = fake()
  const get = gateway.client.getJson
  let first = true
  gateway.client.getJson = async () => { if (first) { first = false; throw network() } return get() }
  await checkin.claimDaily(gateway.client, { accountId: 'read-recover', now: clock })
  const result = await checkin.claimDaily(gateway.client, { accountId: 'read-recover', now: later(60_000) })
  assert.equal(result.claimed, true)
  assert.equal(result.campaigns[0].attemptCount, 1)
  assert.equal(checkin.readCheckinState().readFailures['read-recover'], undefined)
})

test('claimBenefit preserves bounded failure facts, without the raw upstream response', async () => {
  const gateway = fake({ outcomes: [Object.assign(new Error('temporary rate limit'), { status: 429, code: 'THROTTLED', response: { token: 'offline-test-token' } })] })
  const result = await claimBenefit(gateway.client, 34)
  assert.equal(result.ok, false)
  if (result.ok) throw new Error('expected failure')
  assert.deepEqual(result.failure, { name: 'Error', code: 'THROTTLED', status: 429 })
  assert.ok(!JSON.stringify(result).includes('do-not-return'))
})

test('eligibility is rechecked before POST, including AUTO_GRANT changes', async () => {
  let reads = 0, posts = 0
  const client = {
    getJson: async () => ({ data: { items: [benefit(34, { extra: { triggerMode: ++reads === 1 ? 'MANUAL_CLAIM' : 'AUTO_GRANT' } })] } }),
    postJson: async () => { posts++; return { code: 0 } },
  }
  const result = await checkin.claimDaily(client, { accountId: 'eligibility-change', now: clock })
  assert.equal(result.claimed, false)
  assert.equal(posts, 0)
  assert.equal(stored('eligibility-change').retryable, false)
})

test('a past-due claim waits for its own list retry without delaying other accounts', async () => {
  const gateway = fake({ outcomes: [network(), network()] })
  await checkin.claimDaily(gateway.client, { accountId: 'blocked', now: clock })
  await checkin.claimDaily(gateway.client, { accountId: 'other', now: later(30_000) })
  const list = { getJson: async () => { throw network() } }
  const next = (ms: number, accountIds?: string[]) => checkin.nextCheckinRetryAt({ accountIds, now: later(ms), dailyOnly: true })
  await checkin.claimDaily(list, { accountId: 'blocked', now: later(60_000) })
  assert.equal(next(60_001), later(90_000).getTime())
  assert.equal(next(60_001, ['blocked']), later(120_000).getTime())
  await checkin.claimDaily(list, { accountId: 'blocked', now: later(120_000) })
  assert.equal(next(120_001, ['blocked']), later(420_000).getTime())
  await checkin.claimDaily(list, { accountId: 'blocked', now: later(420_000) })
  assert.equal(next(420_001, ['blocked']), null, 'an exhausted preflight cannot be scheduled by its blocked claim')
  assert.equal(stored('blocked').attemptCount, 1)
})

test('a terminal list failure stops a pending claim from repeatedly waking the scheduler', async () => {
  const gateway = fake({ outcomes: [network()] })
  await checkin.claimDaily(gateway.client, { accountId: 'denied', now: clock })
  gateway.client.getJson = async () => { throw Object.assign(new Error('denied'), { status: 403 }) }
  const result = await checkin.claimDaily(gateway.client, { accountId: 'denied', now: later(60_000) })
  assert.equal(result.retryState, 'skipped')
  assert.equal(checkin.nextCheckinRetryAt({ now: later(60_001) }), null)
  assert.equal(stored('denied').attemptCount, 1)
})

test('a list response clearing an earlier failure preserves a newer failure', async () => {
  const accountId = 'overlapping-preflight'
  await checkin.recordCheckinReadFailure(accountId, network(), { now: clock })
  const client = { getJson: async () => {
    await checkin.recordCheckinReadFailure(accountId, network(), { now: later(60_001) })
    return []
  } }
  await checkin.claimDaily(client, { accountId, now: later(60_000) })
  assert.equal(checkin.readCheckinState().readFailures[accountId].attemptCount, 2)
})

test.each([true, false])('an initial list read crossing midnight does not affect the next day (success=%s)', async success => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-31T23:59:59.999+08:00'))
  const gateway = fake()
  const read = gateway.client.getJson
  gateway.client.getJson = async () => {
    vi.setSystemTime(Date.now() + 1)
    if (!success) throw network()
    return read()
  }
  const accountId = 'initial-midnight'
  const result = await checkin.claimDaily(gateway.client, { accountId })
  assert.equal(result.claimed, false)
  assert.deepEqual(gateway.calls.posts, [])
  assert.equal(checkin.readCheckinState().readFailures[accountId], undefined)
  assert.equal(checkin.readCheckinState().accounts[accountId], undefined)
})

test('a final eligibility read that crosses Beijing midnight never spends a new-day claim on an old reservation', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-31T23:59:59.999+08:00'))
  const gateway = fake({ items: [benefit(), benefit(40)], keepClaimable: true })
  const read = gateway.client.getJson
  gateway.client.getJson = async () => {
    if (gateway.calls.reads === 1) vi.setSystemTime(Date.now() + 1)
    return read()
  }
  const accountId = 'midnight'
  const result = await checkin.claimDaily(gateway.client, { accountId })
  assert.equal(result.campaigns[0].cancelled, true)
  assert.equal(result.nextRetryAt, null)
  assert.deepEqual(gateway.calls.posts, [])
  assert.equal(checkin.readCheckinState().accounts[accountId], undefined)
  await checkin.claimDaily(gateway.client, { accountId })
  assert.deepEqual(gateway.calls.posts, [34, 40])
  assert.equal(stored(accountId).day, '2027-01-01')
  assert.equal(stored(accountId).attemptCount, 1)
})

test('claims use the same clock for the reservation, expiry check and idempotency key', async () => {
  const gateway = fake({ items: [benefit(34, { expireAt: later(1).toISOString() })] })
  const post = gateway.client.postJson
  let key = ''
  gateway.client.postJson = async (path, body) => { key = body.idempotentKey; return post(path, body) }
  const result = await checkin.claimDaily(gateway.client, { accountId: 'fixed-clock', now: clock })
  assert.equal(result.claimed, true)
  assert.equal(key, 'codearts-claim-34-' + stored('fixed-clock').day)
})

test('rewards use the latest known amount, including zero, when the final list changes', async () => {
  const gateway = fake()
  const read = gateway.client.getJson
  gateway.client.getJson = async () => {
    if (gateway.calls.reads === 1) gateway.items[0].pendingTotalAmount = 0
    return read()
  }
  const result = await checkin.claimDaily(gateway.client, { accountId: 'updated', now: clock })
  assert.equal(result.claimed, true)
  assert.equal(result.amount, 0)
  assert.equal(stored('updated').amount, 0)
})

test('repeated rows with the same decimal campaign ID count one reward and produce one claim', async () => {
  const gateway = fake({ items: [benefit(), benefit(34, { campaignId: '34' })] })
  const view = await checkin.readCheckin(gateway.client, { now: clock })
  assert.equal(view.amount, 100)
  assert.equal(view.campaigns.length, 1)
  const result = await checkin.claimDaily(gateway.client, { accountId: 'duplicate', now: clock })
  assert.equal(result.campaigns.length, 1)
  assert.deepEqual(gateway.calls.posts, [34])
})

test('contradictory duplicate rows cannot authorize a claim in either order', async () => {
  const items = [benefit(), benefit(34, { claimable: false })]
  for (const rows of [items, [...items].reverse()]) {
    const gateway = fake({ items: rows })
    const view = await checkin.readCheckin(gateway.client, { now: clock })
    assert.equal(view.claimable, false)
    assert.ok('reason' in view)
    assert.match(view.reason, /信息不一致/)
    assert.equal((await claimBenefit(gateway.client, 34)).ok, false)
    assert.deepEqual(gateway.calls.posts, [])
  }
})

test('alternate numeric notations cannot silently select a different campaign', async () => {
  for (const campaignId of ['0x22', '34.0', '34e0', '+34']) {
    const gateway = fake({ items: [benefit(34, { campaignId })] })
    assert.equal((await claimBenefit(gateway.client, 34)).ok, false)
    assert.deepEqual(gateway.calls.posts, [])
  }
})

test('a confirmed daily reward supersedes stale claimability and a local cooldown', async () => {
  const gateway = fake({ outcomes: [network()] })
  const accountId = 'confirmed'
  await checkin.claimDaily(gateway.client, { accountId, now: clock })
  gateway.items[0].status = 'CONFIRMED'
  const view = await checkin.readCheckin(gateway.client, { accountId, now: later(1) })
  assert.equal(view.claimedToday, true)
  assert.equal(view.campaigns[0].retryState, 'claimed')
  assert.equal(view.campaigns[0].lastError, null)
  assert.equal(view.retryable, false)
  assert.equal(view.nextRetryAt, null)
  await checkin.claimDaily(gateway.client, { accountId, now: later(60_000) })
  assert.equal((await claimBenefit(gateway.client, 34)).ok, false)
  assert.deepEqual(gateway.calls.posts, [34])
  assert.equal(checkin.nextCheckinRetryAt({ now: later(60_001) }), null)
})

test('batch skips unavailable and already claimed accounts without counting them as failures', async () => {
  const already = fake({ outcomes: [{ code: 'ALREADY_CLAIMED', message: '已经领取' }] })
  const empty = fake({ items: [] })
  const targets = [{ id: 'already', client: already.client }, { id: 'nothing', client: empty.client }]
  for (const now of [clock, later(1)]) {
    const result = await checkin.claimAllDaily({ targets, now })
    assert.deepEqual(result, { attempted: 2, claimed: 0, partial: 0, failed: 0, skipped: 2, failures: [], creditAmount: 0, nextRetryAt: null })
  }
  assert.deepEqual(already.calls.posts, [34])
})

test('malformed claim replies do not credit a reward before confirmation', async () => {
  for (const [index, reply] of [null, false, 0, '', [], {}].entries()) {
    const gateway = fake({ outcomes: [reply] })
    const result = await checkin.claimDaily(gateway.client, { accountId: 'malformed-' + index, now: clock })
    assert.equal(result.claimed, false)
    assert.equal(result.amount, 0)
    assert.equal(result.campaigns[0].retryState, 'cooling')
  }
})

test.each([1, 2])('an offer that changes to a student reward at read %i stops automatic retries but keeps manual eligibility', async changeAt => {
  const accountId = 'student'
  const gateway = fake({ outcomes: [network()] })
  await checkin.claimDaily(gateway.client, { accountId, now: clock, dailyOnly: true })
  const read = gateway.client.getJson
  let count = 0
  gateway.client.getJson = async () => {
    if (++count === changeAt) gateway.items[0].type = 'STUDENT_CERTIFIED'
    return read()
  }
  const now = later(60_000)
  const stopped = await checkin.claimDaily(gateway.client, { accountId, now, dailyOnly: true })
  assert.equal(stopped.claimed, false)
  assert.deepEqual(gateway.calls.posts, [34])
  assert.equal(stored(accountId).attemptCount, 1)
  assert.equal(checkin.nextCheckinRetryAt({ dailyOnly: true, now }), null)
  const result = await checkin.claimDaily(gateway.client, { accountId, now })
  assert.equal(result.claimed, true)
  assert.equal(result.campaigns[0].attemptCount, 2)
})

test('explicit business failures on welfare list and claim endpoints cannot be treated as successful replies', async () => {
  for (const [index, failure] of [
    { success: false }, { error: { message: 'rejected' } }, { code: 0, error_code: 'DENIED' },
    { data: { ok: false } }, { data: { error: 'refused' } }, { code: 200, status: 'FAILED' },
  ].entries()) {
    const deniedList = fake()
    deniedList.client.getJson = async () => ({ items: [benefit()], ...failure }) as any
    const read = await checkin.claimDaily(deniedList.client, { accountId: 'denied-list-' + index, now: clock })
    assert.equal(read.readFailure, true)
    assert.deepEqual(deniedList.calls.posts, [])
    const deniedClaim = fake({ outcomes: [failure] })
    const result = await checkin.claimDaily(deniedClaim.client, { accountId: 'denied-claim-' + index, now: clock })
    assert.equal(result.claimed, false)
    assert.equal(result.amount, 0)
    assert.equal(result.campaigns[0].retryState, 'skipped')
  }
})

test('a read-only inspection cannot present a campaign as claimable while a list cooldown is active', async () => {
  const accountId = 'list-display'
  await checkin.recordCheckinReadFailure(accountId, network(), { now: clock })
  const { client } = fake()
  const blocked = await checkin.readCheckin(client, { accountId, now: later(1) })
  assert.equal(blocked.claimable, false)
  assert.equal(blocked.amount, 0)
  assert.equal(blocked.nextRetryAt, later(60_000).getTime())
  assert.equal(blocked.campaigns[0].retryState, 'cooling')
  assert.match(blocked.campaigns[0].reason, /福利列表读取/)
  const ready = await checkin.readCheckin(client, { accountId, now: later(60_000) })
  assert.equal(ready.claimable, true)
  assert.equal(ready.campaigns[0].retryState, 'ready')
})

test('today summary honors fresh web claims and new, unattempted offers', async () => {
  const { client, items } = fake()
  await checkin.claimDaily(client, { accountId: 'partial', now: clock })
  const signed = await checkin.readCheckin(client, { accountId: 'web', now: clock })
  items.push(benefit(40))
  const partial = await checkin.readCheckin(client, { accountId: 'partial', now: clock })
  assert.equal(checkin.todaySummary([{ id: 'web', label: 'Web', state: signed }], clock).done, 1)
  assert.equal(checkin.todaySummary([{ id: 'partial', label: 'Partial', checkin: partial }], clock).done, 0)
})
