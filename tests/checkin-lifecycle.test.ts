/** Plugin-owned claims may finish remotely, but stopped owners cannot commit locally. */
import assert from 'node:assert/strict'
import { afterAll, beforeEach, test, vi } from 'vitest'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const io = vi.hoisted(() => ({ gate: null as Promise<void> | null, started: null as (() => void) | null }))
vi.mock('node:fs/promises', async original => {
  const actual = await original<typeof import('node:fs/promises')>()
  return { ...actual, writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
    await actual.writeFile(...args)
    if (String(args[0]).includes('checkin-state.json.') && io.gate) {
      io.started?.()
      await io.gate
    }
  } }
})

const scratch = mkdtempSync(join(tmpdir(), 'dca-checkin-lifecycle-'))
process.env.APPDATA = scratch
process.env.DSH_CODEARTS_LEGACY_CONFIG_DIR = join(scratch, 'absent-legacy')
process.env.DSH_CONNECT_CODEARTS_LEGACY_CREDENTIAL = join(scratch, 'absent-legacy.json')
const checkin = await import('../src/checkin.ts')
const { CONFIG_DIR } = await import('../src/paths.ts')
const now = new Date('2026-12-07T10:00:00+08:00')
const network = () => Object.assign(new Error('network offline'), { code: 'ECONNRESET' })
const body = () => readFileSync(checkin.CHECKIN_STATE_PATH, 'utf8')
const deferred = () => {
  let release!: () => void
  const promise = new Promise<void>(resolve => { release = resolve })
  return { promise, release }
}
const listed = () => ({ data: { items: [{ campaignId: 34, title: '每日签到', claimable: true,
  pendingTotalAmount: 100, benefitAmount: 100, extra: { triggerMode: 'MANUAL_CLAIM' } }] } })
const client = () => ({ getJson: async () => listed(), postJson: vi.fn(async () => ({ code: 0 })) })
beforeEach(() => {
  io.gate = null; io.started = null
  rmSync(checkin.CHECKIN_STATE_PATH, { force: true })
  checkin.readCheckinState()
  writeFileSync(checkin.CHECKIN_STATE_PATH, JSON.stringify({ accounts: {}, readFailures: {} }), { mode: 0o600 })
})
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

test.each(['success', 'failure'])('unloading during a %s campaign read cannot clear or replace a previous failure', async kind => {
  await checkin.recordCheckinReadFailure('reading', network(), { now: new Date(now.getTime() - 120_000), phase: 'credentials' })
  const original = body()
  const waiting = deferred(), ready = deferred()
  const gateway = client()
  gateway.getJson = async () => { ready.release(); await waiting.promise; if (kind === 'failure') throw network(); return listed() }
  const controller = new AbortController()
  const pending = checkin.claimDaily(gateway, { accountId: 'reading', now, signal: controller.signal })
  const rejected = assert.rejects(pending, { name: 'AbortError' })
  await ready.promise
  controller.abort(); waiting.release()
  await rejected
  assert.equal(body(), original)
  assert.equal(gateway.postJson.mock.calls.length, 0)
})

test('unloading after sending a claim preserves its reservation and cannot commit a late success', async () => {
  const waiting = deferred(), ready = deferred()
  const gateway = client()
  gateway.postJson = vi.fn(async () => { ready.release(); await waiting.promise; return { code: 0 } })
  const controller = new AbortController()
  const pending = checkin.claimDaily(gateway, { accountId: 'posted', now, signal: controller.signal })
  const rejected = assert.rejects(pending, { name: 'AbortError' })
  await ready.promise
  const reserved = body()
  assert.equal(checkin.readCheckinState().accounts.posted['34'].inProgress, true)
  controller.abort(); waiting.release()
  await rejected
  assert.equal(body(), reserved, 'an already-sent request remains recorded as unresolved')
  assert.equal(gateway.postJson.mock.calls.length, 1)
})

test('disabling a run after POST still records an acknowledged success while its plugin is active', async () => {
  let active = true
  const gateway = client()
  gateway.postJson = vi.fn(async () => { active = false; return { code: 0 } })
  const result = await checkin.claimDaily(gateway, { accountId: 'acknowledged', now, shouldContinue: () => active })
  assert.equal(result.claimed, true)
  assert.equal(checkin.readCheckinState().accounts.acknowledged['34'].claimed, true)
})

test('cancelling after a temporary state write prevents replacement and removes the temporary file', async () => {
  const original = body()
  const waiting = deferred(), ready = deferred()
  io.gate = waiting.promise; io.started = ready.release
  const controller = new AbortController()
  const pending = checkin.recordCheckinReadFailure('temporary', network(), { now, signal: controller.signal })
  const rejected = assert.rejects(pending, { name: 'AbortError' })
  await ready.promise
  controller.abort(); waiting.release()
  await rejected
  assert.equal(body(), original)
  assert.equal(readdirSync(CONFIG_DIR).some(name => name.startsWith('checkin-state.json.') && name.endsWith('.tmp')), false)
})

test('an aborted preflight cleanup cannot remove a credential failure', async () => {
  await checkin.recordCheckinReadFailure('cleanup', network(), { now, phase: 'credentials' })
  const original = body()
  const controller = new AbortController(); controller.abort()
  await assert.rejects(checkin.clearCheckinCredentialFailure('cleanup', { now, signal: controller.signal }), { name: 'AbortError' })
  assert.equal(body(), original)
})
