/** Lifecycle/HTTP integration for controlled daily check-in retries. All gateways are mocked. */
import assert from 'node:assert/strict'
import { afterAll, beforeEach, test, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as immediate } from 'node:timers'
import { Readable } from 'node:stream'

const scratch = mkdtempSync(join(tmpdir(), 'dca-checkin-scheduler-'))
process.env.APPDATA = scratch
process.env.XDG_CONFIG_HOME = scratch
process.env.DSH_CONNECT_CODEARTS_LEGACY_CREDENTIAL = join(scratch, 'no-legacy.json')
for (const key of ['CODEARTS_AK', 'CODEARTS_SK', 'CODEARTS_SECURITY_TOKEN']) delete process.env[key]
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
const clock = () => new Date(2026, 10, 29, 10, 0, 0)
const turn = () => new Promise<void>(resolve => immediate(resolve))
async function until(condition: () => boolean) {
  // Give real file I/O time to finish while keeping the retry clock frozen.
  const deadline = vi.getRealSystemTime() + 2_000
  while (!condition() && vi.getRealSystemTime() < deadline) {
    await new Promise<void>(resolve => realSetTimeout(resolve, 5))
  }
  assert.ok(condition(), 'background check-in did not settle')
}
const item = (id = 34) => ({ campaignId: id, title: id === 34 ? '每日签到' : '一次性福利', claimable: true, status: 'ELIGIBLE', pendingTotalAmount: 100, benefitAmount: 100, type: 'USER_LOGIN', extra: { triggerMode: 'MANUAL_CLAIM' } })
async function fixture(options: { oneoff?: boolean; failClaims?: number; failReads?: number; failIam?: boolean } = {}) {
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
  vi.setSystemTime(clock())
  apply({ effect, get: () => undefined, emit() {}, inject: (_: any, cb: any) => cb({ effect, webServer: { register: (route: any) => { routes.set(route.path, route.handler); return () => routes.delete(route.path) } } }) }, { registerProvider: false, dailyCheckinEnabled: true })
  let cleaned = false
  const cleanup = async () => { if (cleaned) return; cleaned = true; for (const fn of cleanups.reverse()) await fn(); await turn() }
  const request = (path: string, body: unknown = {}, method = 'POST') => new Promise<any>(resolve => {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { method, url: '/plugins/dsh-codearts-dock' + path, headers: { host: '127.0.0.1' }, socket: { remoteAddress: '127.0.0.1' } })
    routes.get('/plugins/dsh-codearts-dock' + path)(req, { setHeader() {}, writeHead() {}, end(text: string) { resolve(JSON.parse(text)) } })
  })
  return { state, id, cleanup, request, record: () => checkin.readCheckinState().accounts[id]?.['34'] }
}
async function withFixture(options: Parameters<typeof fixture>[0], run: (app: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  const app = await fixture(options)
  try { await run(app) } finally { await app.cleanup(); vi.useRealTimers(); globalThis.fetch = originalFetch }
}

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
    await until(() => checkin.readCheckinState().readFailures[app.id]?.attemptCount === 1 && vi.getTimerCount() >= 2)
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
