/** Queued account metadata belongs to an exact credential snapshot and live task. */
import assert from 'node:assert/strict'
import { afterAll, beforeEach, test, vi } from 'vitest'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { StoredAccount, AccountTaskOwner } from '../src/accounts.ts'

const io = vi.hoisted(() => ({ gate: null as Promise<void> | null, started: null as (() => void) | null }))
vi.mock('node:fs/promises', async original => {
  const actual = await original<typeof import('node:fs/promises')>()
  return { ...actual, writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
    await actual.writeFile(...args)
    if (String(args[0]).includes('credentials.json.') && io.gate) {
      io.started?.()
      await io.gate
    }
  } }
})
const scratch = mkdtempSync(join(tmpdir(), 'dca-accounts-lifecycle-'))
process.env.APPDATA = scratch
process.env.DSH_CODEARTS_LEGACY_CONFIG_DIR = join(scratch, 'absent-legacy')
process.env.DSH_CONNECT_CODEARTS_LEGACY_CREDENTIAL = join(scratch, 'absent-legacy.json')
const accounts = await import('../src/accounts.ts')
const { CREDENTIAL_PATH, CONFIG_DIR } = await import('../src/paths.ts')
const principal = { domainId: 'TEST_METADATA_DOMAIN', userId: 'TEST_METADATA_USER' }
const body = () => readFileSync(CREDENTIAL_PATH, 'utf8')
const deferred = () => {
  let release!: () => void
  const promise = new Promise<void>(resolve => { release = resolve })
  return { promise, release }
}
const metadata = (account: StoredAccount, owner: AccountTaskOwner) => [
  accounts.rememberAccountName(account.id, 'TEST_OLD_METADATA_NAME', account, owner),
  accounts.rememberAccountIdentity(account.id, principal, account, owner),
]
beforeEach(async () => { io.gate = null; io.started = null; await accounts.clearAccounts() })
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

test.each(['single', 'batch'])('an aborted %s save cannot replace the account store or leave a temporary file', async kind => {
  const original = body(), waiting = deferred(), ready = deferred()
  io.gate = waiting.promise; io.started = ready.release
  const controller = new AbortController()
  const input = { ak: 'TEST_CANCEL_AK', sk: 'TEST_CANCEL_SK' }
  const save = () => kind === 'single' ? accounts.addAccount(input, controller.signal) : accounts.addAccounts([input], controller.signal)
  const rejected = assert.rejects(save(), { name: 'AbortError' })
  await ready.promise
  const queued = assert.rejects(save(), { name: 'AbortError' })
  controller.abort()
  waiting.release()
  await Promise.all([rejected, queued])
  assert.equal(body(), original)
  assert.equal(readdirSync(CONFIG_DIR).some(name => name.endsWith('.tmp')), false)
})

test('an external edit during a slow write takes precedence over an outdated account snapshot', async () => {
  const waiting = deferred(), ready = deferred()
  io.gate = waiting.promise; io.started = ready.release
  const pending = accounts.addAccount({ ak: 'TEST_OLDER_AK', sk: 'TEST_OLDER_SK' })
  await ready.promise
  const external = JSON.stringify({ ak: 'TEST_NEWER_AK', sk: 'TEST_NEWER_SK' })
  writeFileSync(CREDENTIAL_PATH, external)
  waiting.release()
  await assert.rejects(pending, { status: 409 })
  assert.equal(body(), external)
  assert.equal(readdirSync(CONFIG_DIR).some(name => name.endsWith('.tmp')), false)
})

test('queued metadata cannot attach an old account name or identity after credential rotation', async () => {
  const account = (await accounts.addAccount({ ak: 'TEST_METADATA_AK', sk: 'TEST_METADATA_OLD_SK' })).account
  const waiting = deferred(), ready = deferred()
  io.gate = waiting.promise; io.started = ready.release
  const rotation = accounts.addAccount({ ak: account.ak, sk: 'TEST_METADATA_NEW_SK' })
  await ready.promise
  const pending = metadata(account, {})
  waiting.release()
  await rotation
  assert.deepEqual(await Promise.all(pending), [false, false])
  const current = accounts.readStore().accounts[0]
  assert.equal(current.sk, 'TEST_METADATA_NEW_SK')
  assert.equal(current.accountName, undefined)
  assert.equal(current.identityKey, undefined)
})

test('unloading while metadata waits for the store queue prevents both updates', async () => {
  const account = (await accounts.addAccount({ ak: 'TEST_QUEUED_METADATA_AK', sk: 'TEST_QUEUED_METADATA_SK' })).account
  const waiting = deferred(), ready = deferred()
  io.gate = waiting.promise; io.started = ready.release
  const rename = accounts.renameAccount(account.id, 'TEST_USER_LABEL')
  await ready.promise
  const controller = new AbortController()
  const pending = metadata(account, { signal: controller.signal })
  const rejected = pending.map(work => assert.rejects(work, { name: 'AbortError' }))
  controller.abort(); waiting.release()
  await rename
  await Promise.all(rejected)
  const current = accounts.readStore().accounts[0]
  assert.equal(current.label, 'TEST_USER_LABEL')
  assert.equal(current.accountName, undefined)
  assert.equal(current.identityKey, undefined)
})

test.each(['signal', 'generation'])('metadata checks its %s again before replacing the store', async guard => {
  const account = (await accounts.addAccount({ ak: 'TEST_COMMIT_METADATA_AK', sk: 'TEST_COMMIT_METADATA_SK' })).account
  const original = body(), waiting = deferred(), ready = deferred()
  io.gate = waiting.promise; io.started = ready.release
  const controller = new AbortController()
  let active = true
  const pending = accounts.rememberAccountName(account.id, 'TEST_STALE_COMMIT_NAME', account, {
    signal: controller.signal, shouldContinue: () => active,
  })
  const rejected = assert.rejects(pending, { name: 'AbortError' })
  await ready.promise
  if (guard === 'signal') controller.abort()
  else active = false
  waiting.release()
  await rejected
  assert.equal(body(), original)
  assert.equal(readdirSync(CONFIG_DIR).some(name => name.startsWith('credentials.json.') && name.endsWith('.tmp')), false)
})
