/** Independent workers, aliases and Beijing-day reservations against an offline store. */
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, test, vi } from 'vitest'

const dir = mkdtempSync(join(tmpdir(), 'dock-checkin-concurrency-'))
const env = {
  ...process.env, APPDATA: dir, HOME: dir, USERPROFILE: dir, DSH_CHECKIN_TEST_DIR: dir,
  DSH_CODEARTS_LEGACY_CONFIG_DIR: join(dir, 'legacy'), DSH_CONNECT_CODEARTS_LEGACY_CREDENTIAL: join(dir, 'old.json'),
}
Object.assign(process.env, env)
const { CONFIG_DIR } = await import('../src/paths.ts')
const accounts = await import('../src/accounts.ts')
const checkin = await import('../src/checkin.ts')
vi.resetModules()
const peer = await import('../src/checkin.ts')
const now = new Date('2026-12-23T04:00:00Z')
const later = (ms: number) => new Date(now.getTime() + ms)
const offline = () => Object.assign(new Error('offline'), { status: 503 })
const items = (campaignId: number) => [{ campaignId, title: '每日签到', claimable: true, extra: { triggerMode: 'MANUAL_CLAIM' } }]
function fake(id = 34, fail = false) {
  return {
    getJson: vi.fn(async () => items(id)),
    postJson: vi.fn(async () => { if (fail) throw offline(); return { code: 0 } }),
  }
}
const posts = () => readFileSync(join(dir, 'posts'), 'utf8').trim().split('\n')
function worker(id: string) {
  const child = fork(new URL('./helpers/checkin-worker.ts', import.meta.url), [id], { env, execArgv: ['--import', 'tsx/esm'] })
  return { child, done: once(child, 'exit') }
}
beforeEach(() => {
  rmSync(CONFIG_DIR, { recursive: true, force: true })
  rmSync(join(dir, 'posts'), { force: true })
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

test('two process-local queues cannot overwrite each other or post the same claim twice', async () => {
  const workers = [worker('reader-a'), worker('reader-b')]
  try {
    const wait = () => Promise.all(workers.map(({ child }) => once(child, 'message').then(([name]) => name)))
    assert.deepEqual(await wait(), ['ready', 'ready'])
    const listed = wait()
    for (const { child } of workers) child.send('begin')
    assert.deepEqual(await listed, ['listed', 'listed'])
    for (const { child } of workers) child.send('reserve')
    for (const { done } of workers) assert.deepEqual(await done, [0, null])
    const state = checkin.readCheckinState()
    assert.deepEqual(Object.keys(state.readFailures).sort(), ['reader-a', 'reader-b'])
    assert.equal(state.accounts.shared['34'].attemptCount, 1)
    assert.equal(state.accounts.shared['34'].claimed, true)
    assert.deepEqual(posts(), ['codearts-claim-34-2026-12-23'])
  } finally { for (const { child } of workers) if (child.exitCode === null) child.kill() }
})

test('an interrupted writer is recovered and its unconfirmed POST requires a fresh eligibility check', async () => {
  assert.deepEqual(await worker('interrupted').done, [0, null])
  const gateway = fake()
  assert.equal(checkin.readCheckinState().accounts.shared['34'].inProgress, true)
  await checkin.claimDaily(gateway, { accountId: 'shared', now: later(1) })
  assert.equal(gateway.postJson.mock.calls.length, 0)
  gateway.getJson.mockImplementation(async () => [{ ...items(34)[0], claimable: false, status: 'CONFIRMED' }])
  await checkin.claimDaily(gateway, { accountId: 'shared', now: later(60_001) })
  assert.equal(gateway.getJson.mock.calls.length, 2)
  assert.equal(gateway.postJson.mock.calls.length, 0)
  assert.equal(checkin.readCheckinState().accounts.shared['34'].failureKind, 'already_claimed')
  assert.deepEqual(posts(), ['codearts-claim-34-2026-12-23'])
})

test('a slow live worker is protected beyond the cooldown while another account can still save', async () => {
  assert.notEqual(checkin.claimDaily, peer.claimDaily)
  let begin!: () => void, finish!: () => void
  const started = new Promise<void>(resolve => { begin = resolve })
  const waiting = new Promise<void>(resolve => { finish = resolve })
  const gateway = fake()
  gateway.postJson.mockImplementation(async () => { begin(); await waiting; return { code: 0 } })
  const first = checkin.claimDaily(gateway, { accountId: 'slow', now })
  await started
  const second = fake()
  try {
    await peer.recordCheckinReadFailure('independent', offline(), { now })
    const result = await peer.claimDaily(second, { accountId: 'slow', now: later(60_001) })
    assert.equal(result.campaigns[0].retryState, 'in_progress')
    assert.equal(second.postJson.mock.calls.length, 0)
  } finally { finish(); await first }
  assert.equal(peer.readCheckinState().accounts.slow['34'].claimed, true)
  assert.ok(peer.readCheckinState().readFailures.independent)
})

const identity = { domainId: 'domain', userId: 'person' }
const key = accounts.accountIdentityKey(identity)
const pair = (name: string) => ({ ak: 'FAKE_' + name, sk: 'FAKE_SK_' + name })

test('merging local IDs preserves acknowledged claims, spent attempts and the longest valid cooldown', async () => {
  const a = (await accounts.addAccount(pair('a'))).account
  const b = (await accounts.addAccount(pair('b'))).account
  await checkin.claimDaily(fake(34, true), { accountId: a.id, now })
  await checkin.claimDaily(fake(34, true), { accountId: b.id, now: later(1_000) })
  const otherCampaign = (fail: boolean) => ({ ...fake(40, fail), getJson: async () => [...items(34), ...items(40)] })
  await checkin.claimDaily(otherCampaign(false), { accountId: b.id, now: later(1_000), campaignId: 40 })
  await checkin.claimDaily(otherCampaign(true), { accountId: a.id, now: later(2_000), campaignId: 40 })
  await accounts.rememberAccountIdentity(a.id, identity)
  await accounts.rememberAccountIdentity(b.id, identity)
  const merged = await accounts.addAccount({ ...pair('rotated'), identityKey: key })
  assert.equal(merged.store.accountAliases?.[b.id], a.id)
  const current = peer.readCheckinState()
  assert.equal(current.accounts[a.id]['40'].claimed, true)
  assert.equal(current.accounts[a.id]['34'].attemptCount, 2)
  assert.equal(current.accounts[a.id]['34'].nextRetryAt, later(61_000).getTime())
  assert.equal(peer.nextCheckinRetryAt({ accountIds: [a.id], now }), later(61_000).getTime())
  const third = fake(34, true)
  await peer.claimDaily(third, { accountId: a.id, now: later(60_999) })
  assert.equal(third.postJson.mock.calls.length, 0)
  await peer.claimDaily(third, { accountId: a.id, now: later(61_000) })
  assert.equal(third.postJson.mock.calls.length, 1)
  await checkin.claimDaily(third, { accountId: a.id, now: later(900_000) })
  assert.equal(third.postJson.mock.calls.length, 1)
  assert.equal(checkin.readCheckinState().accounts[a.id]['34'].attemptCount, 3)
  await accounts.removeAccount(a.id)
  const replacement = (await accounts.addAccount({ ...pair('new'), identityKey: key })).account
  const previous = fake(40)
  await checkin.claimDaily(previous, { accountId: replacement.id, now: later(900_000) })
  assert.equal(previous.postJson.mock.calls.length, 0)
  const unrelated = (await accounts.addAccount({ ...pair('unverified'), label: replacement.label })).account
  await checkin.claimDaily(previous, { accountId: unrelated.id, now: later(900_000) })
  assert.equal(previous.postJson.mock.calls.length, 1)
})

test('merged preflight failures consume one shared budget and a credential recovery cannot clear a list error', async () => {
  const a = (await accounts.addAccount(pair('a'))).account
  const b = (await accounts.addAccount(pair('b'))).account
  await checkin.recordCheckinReadFailure(a.id, offline(), { now })
  await checkin.recordCheckinReadFailure(b.id, offline(), { now: later(1_000), phase: 'credentials' })
  await accounts.rememberAccountIdentity(a.id, identity)
  await accounts.rememberAccountIdentity(b.id, identity)
  await accounts.addAccount({ ...pair('rotated'), identityKey: key })
  assert.equal(await peer.clearCheckinCredentialFailure(a.id, { now: later(2_000) }), false)
  const failure = peer.readCheckinState().readFailures[a.id]
  assert.equal(failure.attemptCount, 2)
  assert.equal(failure.nextRetryAt, later(61_000).getTime())
  assert.equal(failure.phase, 'benefits')
})
