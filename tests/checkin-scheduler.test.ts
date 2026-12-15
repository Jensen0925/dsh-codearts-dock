/** Lifecycle/HTTP integration for controlled daily check-in retries. All gateways are mocked. */
import assert from 'node:assert/strict'
import { afterAll, beforeEach, test, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as immediate } from 'node:timers'
import { Readable } from 'node:stream'

const scratch = mkdtempSync(join(tmpdir(), 'dca-checkin-scheduler-'))
process.env.APPDATA = scratch
process.env.XDG_CONFIG_HOME = scratch
process.env.DSH_CONNECT_CODEARTS_LEGACY_CREDENTIAL = join(scratch, 'no-legacy.json')
for (const key of ['CODEARTS_DOCK_AK', 'CODEARTS_DOCK_SK', 'CODEARTS_DOCK_SECURITY_TOKEN']) delete process.env[key]
const paths = await import('../src/paths.ts')
const accounts = await import('../src/accounts.ts')
const checkin = await import('../src/checkin.ts')
const { apply } = await import('../src/index.ts')
const originalFetch = globalThis.fetch
const realSetTimeout = globalThis.setTimeout
let serial = 0
beforeEach(() => {
  for (const name of ['credentials.json', 'checkin-state.json', 'preferences.json', 'activity.json']) rmSync(join(paths.CONFIG_DIR, name), { force: true })
})
afterAll(() => { globalThis.fetch = originalFetch; vi.useRealTimers(); rmSync(scratch, { recursive: true, force: true }) })
const clock = () => new Date('2026-11-29T10:00:00+08:00')
const turn = () => new Promise<void>(resolve => immediate(resolve))
async function until(condition: () => boolean | Promise<boolean>) {
  // Give real file I/O time to finish while keeping the retry clock frozen.
  const deadline = vi.getRealSystemTime() + 2_000
  while (!await condition() && vi.getRealSystemTime() < deadline) {
    await new Promise<void>(resolve => realSetTimeout(resolve, 5))
  }
  assert.ok(await condition(), 'background check-in did not settle')
}
const item = (id = 34) => ({ campaignId: id, title: id === 34 ? '每日签到' : '一次性福利', claimable: true, status: 'ELIGIBLE', pendingTotalAmount: 100, benefitAmount: 100, type: 'USER_LOGIN', extra: { triggerMode: 'MANUAL_CLAIM' } })
async function fixture(options: { oneoff?: boolean; failClaims?: number; failReads?: number; failIam?: boolean; now?: Date; enabled?: boolean } = {}) {
  const saved = await accounts.addAccount({ ak: `TEST_SCHEDULER_AK_${++serial}`, sk: 'TEST_ONLY_SECRET', label: 'test' }) as any
  const id = saved.account.id
  const state = { failClaims: options.failClaims ?? 0, failReads: options.failReads ?? 0, failIam: options.failIam ?? false, reads: 0, iamReads: 0, claims: [] as number[], claimable: true }
  const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
  globalThis.fetch = async (input, init) => {
    const url = String(input)
    if (url.includes('iam.cn-north-4.myhuaweicloud.com')) {
      state.iamReads++
      if (state.failIam) throw new Error('mock network timeout')
      return response({ credential: { access: 'SCHEDULER_TEMP_AK', secret: 'SCHEDULER_TEMP_SK', securitytoken: 'SCHEDULER_TEMP_TOKEN', expires_at: new Date(Date.now() + 3_600_000).toISOString() } })
    }
    if (url.includes('/v1/model/builtin')) return response({ builtinModels: [] })
    if (url.includes('/statistics/plugin')) return response({ metrics: [] })
    if (url.includes('/current/user')) return response({ domain_id: 'SCHEDULER_TEST_DOMAIN', user_id: 'SCHEDULER_TEST_USER' })
    if (url.includes('/member/roles')) return response([])
    if (url.includes('/v1/ops/delivery')) {
      state.reads++
      if (state.failReads-- > 0) return response({ message: 'mock temporarily unavailable' }, 503)
      return response({ data: { items: [{ ...item(), claimable: state.claimable, status: state.claimable ? 'ELIGIBLE' : 'CONFIRMED' }, ...(options.oneoff ? [item(42)] : [])] } })
    }
    if (url.includes('/v1/ops/claim')) {
      const body = JSON.parse(String(init?.body))
      state.claims.push(body.campaignId)
      if (state.failClaims-- > 0) return response({ message: 'mock temporarily unavailable' }, 503)
      return response({ code: 0 })
    }
    throw new Error('Unexpected offline scheduler request')
  }
  const routes = new Map<string, any>(), cleanups: Array<() => any> = []
  const effect = (fn: () => any) => { const cleanup = fn(); if (typeof cleanup === 'function') cleanups.push(cleanup); return () => {} }
  vi.useFakeTimers()
  vi.setSystemTime(options.now ?? clock())
  const timers = vi.spyOn(globalThis, 'setTimeout')
  const scheduled = (delay: number) => timers.mock.calls.some(([, timeout]) => timeout === delay)
  apply({ effect, get: () => undefined, emit() {}, inject: (_: any, cb: any) => cb({ effect, webServer: { register: (route: any) => { routes.set(route.path, route.handler); return () => routes.delete(route.path) } } }) }, { registerProvider: false, dailyCheckinEnabled: options.enabled ?? true, refreshIntervalMs: 86_400_000 })
  let cleaned = false
  const cleanup = async () => { if (cleaned) return; cleaned = true; timers.mockRestore(); for (const fn of cleanups.reverse()) await fn(); await turn() }
  const request = (path: string, body: unknown = {}, method = 'POST') => new Promise<any>(resolve => {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { method, url: '/plugins/dsh-codearts-dock' + path, headers: { host: '127.0.0.1' }, socket: { remoteAddress: '127.0.0.1' } })
    routes.get('/plugins/dsh-codearts-dock' + path)(req, { setHeader() {}, writeHead() {}, end(text: string) { resolve(JSON.parse(text)) } })
  })
  return { state, id, cleanup, request, scheduled, record: () => checkin.readCheckinState().accounts[id]?.['34'] }
}
async function withFixture(options: Parameters<typeof fixture>[0], run: (app: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  const app = await fixture(options)
  try { await run(app) } finally { await app.cleanup(); vi.useRealTimers(); globalThis.fetch = originalFetch }
}

const exhaustedPreflight = (phase?: string, error = '准备签到凭证失败：mock network timeout') => ({
  day: checkin.todayKey(clock()), at: clock().getTime() - 600_000, claimed: false,
  attemptCount: 3, retryable: true, failureKind: 'network', error,
  ...(phase === undefined ? {} : { phase }),
})
const seedCheckinState = (state: { accounts?: Record<string, Record<string, unknown>>; readFailures?: Record<string, unknown> }) => {
  writeFileSync(checkin.CHECKIN_STATE_PATH, JSON.stringify({ accounts: {}, readFailures: {}, ...state }))
}

test.each([
  ['/checkin/claim', undefined], ['/checkin/claim', 'credentials'],
  ['/checkin/claim-all', undefined], ['/checkin/claim-all', 'credentials'],
])('manual %s recovers an exhausted %s credential preflight after credentials succeed', async (path, phase) => {
  await withFixture({ enabled: false }, async app => {
    const untouchedFailure = exhaustedPreflight('benefits', '读取福利列表失败：other account timeout')
    const untouchedClaim = { ...exhaustedPreflight(), claimed: true, retryable: false, daily: true }
    seedCheckinState({
      accounts: { [app.id]: { '40': untouchedClaim }, other: { '34': untouchedClaim } },
      readFailures: { [app.id]: exhaustedPreflight(phase), other: untouchedFailure },
    })
    const result = await app.request(path, { id: app.id })
    assert.equal(path === '/checkin/claim' ? result.claimed : result.summary.claimed, path === '/checkin/claim' ? true : 1)
    assert.deepEqual(app.state.claims, [34])
    assert.equal(app.record().attemptCount, 1, 'preparing credentials did not spend a real claim attempt')
    const state = checkin.readCheckinState()
    assert.equal(state.readFailures[app.id], undefined)
    assert.deepEqual(state.readFailures.other, untouchedFailure)
    assert.deepEqual(state.accounts.other, { '34': untouchedClaim })
    assert.deepEqual(state.accounts[app.id]['40'], untouchedClaim)
  })
})

test.each(['/checkin/claim', '/checkin/claim-all'])('manual %s gives one partial account the same outcome in the response and activity', async path => {
  await withFixture({ enabled: false, oneoff: true, failClaims: 1 }, async app => {
    const response = await app.request(path, { id: app.id })
    const { failures, ...counts } = response.summary
    assert.deepEqual(counts, {
      attempted: 1, claimed: 0, partial: 1, failed: 0, skipped: 0,
      creditAmount: 100, nextRetryAt: clock().getTime() + 60_000,
    })
    assert.equal(failures.length, 1)
    const entry = (await app.request('/activities', {}, 'GET')).records.find(record => record.action === 'checkin.manual')
    assert.equal(entry.status, 'warning')
    assert.deepEqual(entry.details, { attempted: 1, claimed: 0, partial: 1, failed: 0, skipped: 0, reason: 'gateway' })
    await vi.advanceTimersByTimeAsync(60_000)
    const retried = await app.request('/checkin/claim', { id: app.id })
    assert.deepEqual(app.state.claims, [34, 42, 34])
    assert.equal(retried.summary.creditAmount, 100)
    assert.equal(retried.summary.claimed, 1)
    assert.equal(retried.summary.nextRetryAt, null)
  })
})

test.each(['/checkin/claim', '/checkin/claim-all'])('manual %s preserves exhausted welfare-list reads after credentials recover', async path => {
  await withFixture({ enabled: false }, async app => {
    const failure = exhaustedPreflight('benefits', '读取福利列表失败：mock temporarily unavailable HTTP 503')
    seedCheckinState({ readFailures: { [app.id]: failure } })
    const result = await app.request(path, { id: app.id })
    assert.equal(path === '/checkin/claim' ? result.claimed : result.summary.claimed, path === '/checkin/claim' ? false : 0)
    assert.equal(app.state.reads, 0, 'successful STS exchange must not reset welfare-list retry limits')
    assert.deepEqual(app.state.claims, [])
    assert.deepEqual(checkin.readCheckinState().readFailures[app.id], failure)
  })
})

test.each(['/checkin/claim', '/checkin/claim-all'])('manual %s cannot reset real claim exhaustion when credential preflight recovers', async path => {
  await withFixture({ enabled: false }, async app => {
    const claim = { ...exhaustedPreflight(), daily: true, inProgress: false, error: 'mock claim HTTP 503' }
    seedCheckinState({ accounts: { [app.id]: { '34': claim } }, readFailures: { [app.id]: exhaustedPreflight('credentials') } })
    const result = await app.request(path, { id: app.id })
    assert.equal(path === '/checkin/claim' ? result.claimed : result.summary.claimed, path === '/checkin/claim' ? false : 0)
    assert.deepEqual(app.state.claims, [])
    assert.equal(checkin.readCheckinState().readFailures[app.id], undefined)
    assert.deepEqual(app.record(), claim)
    await app.request('/preferences/save', { dailyCheckinEnabled: true })
    await until(async () => (await app.request('/activities', {}, 'GET')).records.some((entry: any) => entry.action === 'checkin.auto'))
    assert.deepEqual(app.state.claims, [], 'automatic scheduling must also preserve the real claim cap')
    assert.equal(app.record().attemptCount, 3)
  })
})

test('failed IAM recovery keeps exhausted credential preflight and automatic scheduling respects its cap', async () => {
  await withFixture({ enabled: false, failIam: true }, async app => {
    const failure = exhaustedPreflight('credentials')
    seedCheckinState({ readFailures: { [app.id]: failure } })
    const result = await app.request('/checkin/claim', { id: app.id })
    assert.equal(result.ok, false)
    assert.deepEqual(checkin.readCheckinState().readFailures[app.id], failure)
    const iamReads = app.state.iamReads
    await app.request('/preferences/save', { dailyCheckinEnabled: true })
    await until(async () => (await app.request('/activities', {}, 'GET')).records.some((entry: any) => entry.action === 'checkin.auto'))
    await vi.advanceTimersByTimeAsync(3_600_000)
    assert.equal(app.state.iamReads, iamReads)
    assert.equal(app.state.reads, 0)
    assert.deepEqual(app.state.claims, [])
    assert.deepEqual(checkin.readCheckinState().readFailures[app.id], failure)
  })
})

test('an IAM failure cannot relabel an existing welfare-list budget as clearable credential preparation', async () => {
  await withFixture({ enabled: false, failIam: true }, async app => {
    seedCheckinState({ readFailures: { [app.id]: {
      ...exhaustedPreflight('benefits', '读取福利列表失败：mock gateway HTTP 503'),
      attemptCount: 1, nextRetryAt: clock().getTime() - 1,
    } } })
    const failed = await app.request('/checkin/claim', { id: app.id })
    assert.equal(failed.ok, false)
    const failure = checkin.readCheckinState().readFailures[app.id]
    assert.equal(failure.attemptCount, 2)
    assert.equal(failure.phase, 'benefits', 'a later IAM outage must preserve the original welfare-list budget')
    app.state.failIam = false
    const recovered = await app.request('/checkin/claim', { id: app.id })
    assert.equal(recovered.claimed, false)
    assert.equal(app.state.reads, 0)
    assert.deepEqual(app.state.claims, [])
    assert.deepEqual(checkin.readCheckinState().readFailures[app.id], failure)
  })
})

test('background waiting allows real I/O delays without advancing the check-in clock', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(clock())
  const startedAt = Date.now()
  let settled = false
  const pending = new Promise<void>(resolve => realSetTimeout(() => { settled = true; resolve() }, 100))
  try {
    await until(() => settled)
    assert.equal(Date.now(), startedAt, 'waiting for background work must not advance scheduled retries')
  } finally {
    await pending
    vi.useRealTimers()
  }
})

test('check-in date changes at Beijing midnight independently of the host time zone', () => {
  assert.equal(checkin.todayKey(new Date('2026-11-28T15:59:59.999Z')), '2026-11-28')
  assert.equal(checkin.todayKey(new Date('2026-11-28T16:00:00.000Z')), '2026-11-29')
})

test.each([
  ['2026-11-29T08:59:59.999+08:00', null, '2026-11-29T09:00:00+08:00'],
  ['2026-11-29T09:00:00+08:00', null, '2026-11-30T09:00:00+08:00'],
  ['2026-11-29T09:00:00+08:00', '2026-11-29T09:00:00+08:00', '2026-11-29T09:00:00+08:00'],
  ['2026-11-29T10:00:00+08:00', '2026-11-29T09:59:00+08:00', '2026-11-29T10:00:00+08:00'],
  ['2026-11-29T10:00:00+08:00', '2026-11-29T10:01:00+08:00', '2026-11-29T10:01:00+08:00'],
  ['2026-12-31T23:59:00+08:00', '2027-01-01T00:01:00+08:00', '2027-01-01T09:00:00+08:00'],
  ['2026-12-31T23:59:00+08:00', '2027-01-01T09:00:00+08:00', '2027-01-01T09:00:00+08:00'],
])('the automatic timer at %s respects its Beijing start and retry deadline', (now, retryAt, expected) => {
  assert.equal(checkin.nextDailyCheckinAt(new Date(now), retryAt === null ? null : new Date(retryAt).getTime()), new Date(expected).getTime())
})

test('a plugin started overnight waits until exactly 09:00 Beijing time without spending attempts', async () => {
  await withFixture({ now: new Date('2026-11-29T01:00:00+08:00') }, async app => {
    await until(() => vi.getTimerCount() >= 2)
    await vi.advanceTimersByTimeAsync(8 * 3_600_000 - 1)
    assert.equal(app.state.reads, 0)
    assert.equal(app.state.claims.length, 0)
    assert.equal(app.record(), undefined)
    assert.equal(checkin.readCheckinState().readFailures[app.id], undefined)
    await vi.advanceTimersByTimeAsync(1)
    await until(() => app.record()?.claimed === true && vi.getTimerCount() >= 3)
    assert.deepEqual(app.state.claims, [34])
    assert.equal(app.record().attemptCount, 1)
    assert.equal(app.record().at, new Date('2026-11-29T09:00:00+08:00').getTime())
  })
})

test('enabling automatic check-in before 09:00 waits until the daily start', async () => {
  await withFixture({ now: new Date('2026-11-29T08:59:30+08:00'), enabled: false }, async app => {
    await app.request('/preferences/save', { dailyCheckinEnabled: true })
    await vi.advanceTimersByTimeAsync(29_999)
    assert.equal(app.state.reads, 0)
    assert.equal(app.record(), undefined)
    await vi.advanceTimersByTimeAsync(1)
    await until(() => app.record()?.claimed === true && vi.getTimerCount() >= 3)
    assert.equal(app.state.claims.length, 1)
  })
})

test('temporary account storage errors re-arm the scheduler without attempting a claim', async () => {
  await withFixture({ now: new Date('2026-11-29T08:59:30+08:00') }, async app => {
    const path = join(paths.CONFIG_DIR, 'credentials.json')
    const saved = readFileSync(path)
    writeFileSync(path, '{')
    try {
      await vi.advanceTimersByTimeAsync(30_000)
      await until(() => app.scheduled(300_000))
      assert.deepEqual(app.state.claims, [])
    } finally { writeFileSync(path, saved) }
    await vi.advanceTimersByTimeAsync(300_000)
    await until(() => app.record()?.claimed === true)
    assert.deepEqual(app.state.claims, [34])
  })
})

test('updating an account before 09:00 cannot bypass the daily automatic start', async () => {
  await withFixture({ now: new Date('2026-11-29T08:59:30+08:00') }, async app => {
    const account = accounts.readStore().accounts.find(account => account.id === app.id)!
    const saved = await app.request('/accounts/add', { ak: account.ak, sk: account.sk, label: 'updated' })
    assert.equal(saved.ok, true)
    await vi.advanceTimersByTimeAsync(29_999)
    assert.equal(app.state.reads, 0)
    assert.equal(app.record(), undefined)
    await vi.advanceTimersByTimeAsync(1)
    await until(() => app.record()?.claimed === true)
    assert.equal(app.state.claims.length, 1)
    assert.equal(app.record().at, new Date('2026-11-29T09:00:00+08:00').getTime())
  })
})

test('the following day starts at 09:00 Beijing time rather than midnight', async () => {
  await withFixture({ now: new Date('2026-11-29T23:59:30+08:00') }, async app => {
    await until(() => app.record()?.claimed === true && vi.getTimerCount() >= 3)
    assert.equal(app.record().day, '2026-11-29')
    const reads = app.state.reads
    await vi.advanceTimersByTimeAsync(9 * 3_600_000 + 29_999)
    assert.equal(app.state.reads, reads)
    assert.equal(app.state.claims.length, 1)
    await vi.advanceTimersByTimeAsync(1)
    await until(() => app.record()?.day === '2026-11-30' && app.record()?.claimed === true && vi.getTimerCount() >= 3)
    assert.equal(app.state.claims.length, 2)
    assert.equal(app.record().attemptCount, 1)
  })
})

test('manual claims work before 09:00 while their automatic retries wait for 09:00', async () => {
  await withFixture({ now: new Date('2026-11-29T08:00:00+08:00'), failClaims: 1 }, async app => {
    const manual = await app.request('/checkin/claim', { id: app.id })
    assert.equal(manual.claimed, false)
    assert.equal(app.record().attemptCount, 1)
    assert.deepEqual(app.state.claims, [34])
    await vi.advanceTimersByTimeAsync(3_599_999)
    assert.deepEqual(app.state.claims, [34], 'the due 08:01 retry must wait for the automatic start')
    assert.equal(app.record().attemptCount, 1)
    await vi.advanceTimersByTimeAsync(1)
    await until(() => app.record()?.claimed === true && vi.getTimerCount() >= 3)
    assert.deepEqual(app.state.claims, [34, 34])
    assert.equal(app.record().attemptCount, 2)
  })
})

test('automatic claim retries after its durable cooldown and never auto-claims a one-off', async () => {
  await withFixture({ failClaims: 1, oneoff: true }, async app => {
    await until(() => app.record()?.inProgress === false && vi.getTimerCount() >= 3)
    assert.deepEqual(app.state.claims, [34])
    await vi.advanceTimersByTimeAsync(59_999)
    assert.deepEqual(app.state.claims, [34])
    await vi.advanceTimersByTimeAsync(1)
    await until(() => app.record()?.claimed === true && vi.getTimerCount() >= 3)
    assert.deepEqual(app.state.claims, [34, 34])
    assert.equal(app.record().attemptCount, 2)
    assert.ok(!app.state.claims.includes(42))
  })
})

test('disabling automatic check-in removes scheduled retry but manual retry still works', async () => {
  await withFixture({ failClaims: 1 }, async app => {
    await until(() => app.record()?.inProgress === false && vi.getTimerCount() >= 3)
    await app.request('/preferences/save', { dailyCheckinEnabled: false })
    await vi.advanceTimersByTimeAsync(360_000)
    assert.equal(app.state.claims.length, 1)
    const manual = await app.request('/checkin/claim', { id: app.id })
    assert.equal(manual.claimed, true)
    assert.equal(manual.campaigns[0].attemptCount, 2)
    await vi.advanceTimersByTimeAsync(360_000)
    assert.equal(app.state.claims.length, 2, 'manual claim must not re-enable the automatic schedule')
  })
})

test('disposing the plugin prevents future automatic retries', async () => {
  await withFixture({ failClaims: 1 }, async app => {
    await until(() => app.record()?.inProgress === false && vi.getTimerCount() >= 3)
    await app.cleanup()
    await vi.advanceTimersByTimeAsync(3_600_000)
    assert.equal(app.state.claims.length, 1)
  })
})

test('temporary list failure retries and stops after the shared cap', async () => {
  await withFixture({ failReads: 10 }, async app => {
    await until(() => checkin.readCheckinState().readFailures[app.id]?.attemptCount === 1 && vi.getTimerCount() >= 3)
    await vi.advanceTimersByTimeAsync(60_000)
    await until(() => checkin.readCheckinState().readFailures[app.id]?.attemptCount === 2 && vi.getTimerCount() >= 3)
    await vi.advanceTimersByTimeAsync(300_000)
    await until(() => checkin.readCheckinState().readFailures[app.id]?.attemptCount === 3 && vi.getTimerCount() >= 3)
    const reads = app.state.reads
    await vi.advanceTimersByTimeAsync(3_600_000)
    assert.equal(app.state.reads, reads)
    assert.equal(app.state.claims.length, 0)
  })
})

test('temporary STS failure uses a bounded preparation cooldown and then recovers', async () => {
  await withFixture({ failIam: true }, async app => {
    // The catalog and credential timers can already exist before the check-in
    // activity is persisted. Only advance time after the actual retry is set.
    await until(() => checkin.readCheckinState().readFailures[app.id]?.attemptCount === 1 && app.scheduled(60_000))
    const iamReads = app.state.iamReads
    app.state.failIam = false
    await vi.advanceTimersByTimeAsync(59_999)
    assert.equal(app.state.iamReads, iamReads)
    await vi.advanceTimersByTimeAsync(1)
    await until(() => app.record()?.claimed === true && vi.getTimerCount() >= 2)
    assert.equal(app.state.claims.length, 1)
    assert.equal(checkin.readCheckinState().readFailures[app.id], undefined)
  })
})

test('fresh upstream ineligibility retires a due retry instead of causing a timer loop', async () => {
  await withFixture({ failClaims: 1 }, async app => {
    await until(() => app.record()?.inProgress === false && vi.getTimerCount() >= 3)
    app.state.claimable = false
    await vi.advanceTimersByTimeAsync(60_000)
    await until(() => app.record()?.retryable === false && vi.getTimerCount() >= 3)
    const reads = app.state.reads
    await vi.advanceTimersByTimeAsync(120_000)
    assert.equal(app.state.reads, reads)
    assert.equal(app.state.claims.length, 1)
  })
})
