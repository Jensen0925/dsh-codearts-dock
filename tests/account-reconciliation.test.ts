/** Atomic account/alias/routing commits, migration and offline rollback. */
import assert from 'node:assert/strict'
import { afterAll, beforeEach, test, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFile, spawnSync } from 'node:child_process'
import { promisify } from 'node:util'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const fault = vi.hoisted(() => ({ account: false, preferences: false, corrupt: false, cleanup: false, writes: 0, secondary: 0 }))
vi.mock('node:fs/promises', async original => {
  const actual = await original<typeof import('node:fs/promises')>()
  return {
    ...actual,
    writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
      if (String(args[0]).includes('credentials.json.')) {
        fault.writes++
        if (fault.account) throw new Error('simulated account write failure')
        if (fault.corrupt) args[1] = '{}'
      }
      if (String(args[0]).includes('preferences.json.')) {
        fault.secondary++
        if (fault.preferences) throw new Error('simulated preference write failure')
      }
      return actual.writeFile(...args)
    },
    rm: async (...args: Parameters<typeof actual.rm>) => {
      if (fault.cleanup && String(args[0]).includes('credentials.json.')) throw new Error('simulated cleanup failure')
      return actual.rm(...args)
    },
  }
})
vi.mock('node:os', async original => ({ ...await original<typeof import('node:os')>(), homedir: () => process.env.APPDATA! }))
const scratch = mkdtempSync(join(tmpdir(), 'dca-reconcile-'))
process.env.APPDATA = scratch
process.env.DSH_CONNECT_CODEARTS_LEGACY_CREDENTIAL = join(scratch, 'legacy.json')
process.env.DSH_CODEARTS_LEGACY_CONFIG_DIR = join(scratch, 'legacy')
const accounts = await import('../src/accounts.ts')
const { CREDENTIAL_PATH, CONFIG_DIR } = await import('../src/paths.ts')
const { persistPreferences, readPreferences, restoreLegacyAccountFiles, PREFERENCES_PATH } = await import('../src/preferences.ts')
const { activateAccountWithPreferences, applyPreferences, saveAccountsWithPreferences, reconcileAccountPool, removeAccountWithPreferences } = await import('../src/features.ts')
const identity = { domainId: 'TEST_RECONCILE_DOMAIN', userId: 'TEST_RECONCILE_USER' }
const identityKey = accounts.accountIdentityKey(identity)
const duplicateId = 'browser-88888888-9999-4aaa-abbb-cccccccccccc'
const raw = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
const legacy = (value: unknown, preferences: unknown) => {
  writeFileSync(CREDENTIAL_PATH, JSON.stringify(value), { mode: 0o600 })
  writeFileSync(PREFERENCES_PATH, JSON.stringify(preferences), { mode: 0o600 })
}
const localState = (id: string) => ({
  settings: { accountAutoSwitchEnabled: true, accountPoolIds: [id] },
  invalidateAccounts: vi.fn(), accountPool: { clear: vi.fn() }, credentials: { invalidate: vi.fn() },
})
const resetFault = () => Object.assign(fault, { account: false, preferences: false, corrupt: false, cleanup: false, writes: 0, secondary: 0 })
beforeEach(() => {
  resetFault()
  rmSync(CONFIG_DIR, { recursive: true, force: true })
  accounts.readStore()
})
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

function restart() {
  const child = spawnSync(process.execPath, ['--import', 'tsx/esm', '--input-type=module', '-e', `
    const { readStore } = await import('./src/accounts.ts')
    const { readPreferences } = await import('./src/preferences.ts')
    const { activeId, accounts, accountAliases } = readStore()
    const { accountPoolIds, accountAutoSwitchEnabled } = readPreferences()
    console.log(JSON.stringify({ activeId, ids: accounts.map(row => row.id), accountAliases, accountPoolIds, accountAutoSwitchEnabled }))
  `], { cwd: process.cwd(), env: process.env, encoding: 'utf8' })
  assert.equal(child.status, 0, child.stderr)
  return JSON.parse(child.stdout)
}

test.each(['remove', 'merge', 'join'])('%s commits once, invalidates caches and recovers the same state on restart', async kind => {
  const first = (await accounts.addAccount({ ak: 'TEST_RECONCILE_AK', sk: 'TEST_RECONCILE_SK', label: '保留名称', identityKey })).account
  const duplicate = { ...first, id: duplicateId, ak: 'TEST_DUPLICATE_AK' }
  const local = localState(kind === 'merge' ? duplicateId : first.id)
  legacy({ version: 2, accounts: [first, duplicate], activeId: first.id }, local.settings)
  const run = () => {
    if (kind === 'remove') return removeAccountWithPreferences(local, first.id)
    if (kind === 'join') return activateAccountWithPreferences(local, { id: duplicateId, joinPool: true }, () => false)
    return saveAccountsWithPreferences(local, () => accounts.addAccount({ ak: 'TEST_RECONCILE_NEW_AK', sk: 'TEST_RECONCILE_NEW_SK', identityKey }))
  }
  const before = raw(CREDENTIAL_PATH), original = { ...local.settings }
  fault.account = true
  await assert.rejects(run(), /simulated account write failure/)
  assert.deepEqual(raw(CREDENTIAL_PATH), before)
  assert.deepEqual(local.settings, original)
  assert.equal(local.invalidateAccounts.mock.calls.length, 0)
  assert.equal(local.credentials.invalidate.mock.calls.length, 0)
  resetFault()
  fault.preferences = true
  fault.cleanup = true
  const result = await run()
  assert.equal(fault.writes, 1)
  assert.equal(fault.secondary, 0)
  assert.equal(local.credentials.invalidate.mock.calls.length, 1)
  assert.equal(local.invalidateAccounts.mock.calls.length, 1)
  if (kind === 'join') assert.equal(result.joined, true)
  const members = kind === 'merge' ? [first.id] : kind === 'remove' ? [] : [first.id, duplicateId]
  const expected = { accountPoolIds: members, accountAutoSwitchEnabled: !!members.length }
  assert.deepEqual(local.settings, expected)
  assert.deepEqual(readPreferences(), expected, 'stale legacy preferences are not authoritative')
  assert.deepEqual(raw(PREFERENCES_PATH), original)
  const store = accounts.readStore()
  assert.deepEqual(store.routing?.accountPoolIds, members)
  assert.equal(store.routing?.accountAutoSwitchEnabled, !!members.length)
  assert.deepEqual(restart(), {
    activeId: kind === 'merge' ? first.id : duplicateId,
    ids: kind === 'merge' ? [first.id] : kind === 'remove' ? [duplicateId] : [first.id, duplicateId],
    ...(kind === 'merge' ? { accountAliases: { [duplicateId]: first.id } } : {}), ...expected,
  })
  if (kind === 'merge') {
    await applyPreferences(local, { accountAutoSwitchEnabled: false, accountPoolIds: [] })
    await run()
    assert.deepEqual(readPreferences().accountPoolIds, [], 'retained aliases must never re-enroll an unchecked account')
  }
  if (kind === 'remove') {
    await accounts.addAccount({ ak: first.ak, sk: first.sk })
    assert.deepEqual(readPreferences().accountPoolIds, [], 'a re-added account stays unchecked')
  }
})

test('migration verifies its temporary file, exports only credentials and rolls back from the latest surviving generation', async () => {
  const first = { ak: 'TEST_PRIMARY_AK', sk: 'TEST_PRIMARY_SK', id: 'aaaaaaaaaaaaaaaa' }
  const second = { ak: 'TEST_ALTERNATE_AK', sk: 'TEST_ALTERNATE_SK', id: 'bbbbbbbbbbbbbbbb' }
  const a = 'cccccccccccccccc', b = 'dddddddddddddddd'
  const old = { version: 2, accounts: [first, second], activeId: a, accountAliases: { [a]: b, [b]: first.id } }
  const preferences = { accountPoolIds: [a, b, 'missing', second.id], accountAutoSwitchEnabled: true, composerChip: false }
  legacy(old, preferences)
  assert.deepEqual(reconcileAccountPool(preferences), { accountPoolIds: [first.id, second.id] })
  fault.corrupt = true
  await assert.rejects(accounts.migrateAccountRouting({}), /校验失败/)
  assert.deepEqual(raw(CREDENTIAL_PATH), old)
  assert.deepEqual(raw(PREFERENCES_PATH), preferences)
  fault.corrupt = false
  const migrated = await accounts.migrateAccountRouting({})
  assert.deepEqual(migrated.routing?.accountPoolIds, [first.id, second.id])
  assert.equal(migrated.routing?.accountAutoSwitchEnabled, true)
  assert.equal(migrated.activeId, first.id)
  const text = accounts.exportStore()
  assert.deepEqual(JSON.parse(text), { version: 2, activeId: first.id, accounts: [first, second] })
  assert.deepEqual(accounts.parseImport(text), { accounts: [first, second], skipped: 0, activeId: first.id })
  await accounts.removeAccount(first.id)
  await persistPreferences({ refreshIntervalMs: 120000 })
  assert.equal('accountPoolIds' in raw(PREFERENCES_PATH), false)
  const current = raw(CREDENTIAL_PATH)
  fault.preferences = true
  await assert.rejects(restoreLegacyAccountFiles(), /preference write failure/)
  assert.deepEqual(raw(CREDENTIAL_PATH), current)
  fault.preferences = false
  fault.account = true
  await assert.rejects(restoreLegacyAccountFiles(), /account write failure/)
  assert.deepEqual(raw(CREDENTIAL_PATH), current)
  fault.account = false
  await restoreLegacyAccountFiles()
  assert.deepEqual(raw(CREDENTIAL_PATH), { version: 2, activeId: second.id, accounts: [second] })
  assert.deepEqual(raw(PREFERENCES_PATH), { ...preferences, accountPoolIds: [second.id], refreshIntervalMs: 120000 })
  assert.deepEqual(restart(), { activeId: second.id, ids: [second.id], accountPoolIds: [second.id], accountAutoSwitchEnabled: true })
  assert.deepEqual((await accounts.migrateAccountRouting({})).routing?.accountPoolIds, [second.id])
})

test('a stale preference member and an unconfirmed alias cannot enable an empty pool', async () => {
  const { account } = await accounts.addAccount({ ak: 'TEST_REMAINING_AK', sk: 'TEST_REMAINING_SK' })
  const settings = { accountAutoSwitchEnabled: true, accountPoolIds: ['removed', account.id] }
  assert.deepEqual(reconcileAccountPool(settings), { accountPoolIds: [account.id] })
  legacy({ version: 2, accounts: [account], activeId: account.id }, { ...settings, accountPoolIds: ['removed'] })
  await accounts.migrateAccountRouting({})
  assert.deepEqual(readPreferences(), { accountPoolIds: [], accountAutoSwitchEnabled: false })
  assert.equal(reconcileAccountPool(readPreferences()), null)
})

test('an intervening save in a different instance invalidates an undo even after switching back', async () => {
  const first = (await accounts.addAccount({ ak: 'TEST_FIRST_AK', sk: 'TEST_FIRST_SK' })).account
  const second = (await accounts.addAccount({ ak: 'TEST_SECOND_AK', sk: 'TEST_SECOND_SK' })).account
  const a = localState(first.id), b = localState(first.id)
  await applyPreferences(a, a.settings)
  const selection = await activateAccountWithPreferences(a, { id: second.id, joinPool: true }, () => false)
  await activateAccountWithPreferences(b, { id: first.id }, () => false)
  await activateAccountWithPreferences(b, { id: second.id }, () => false)
  await assert.rejects(activateAccountWithPreferences(a, { undoToken: selection.undoToken }, () => false), { status: 409 })
  assert.equal(accounts.readStore().activeId, second.id)
  assert.deepEqual(readPreferences().accountPoolIds, [first.id, second.id])
})

test('mixed submissions report a committed local preference separately from a failed routing change', async () => {
  const first = (await accounts.addAccount({ ak: 'TEST_FIRST_AK', sk: 'TEST_FIRST_SK' })).account
  const local = localState(first.id)
  await applyPreferences(local, local.settings)
  fault.account = true
  await assert.rejects(applyPreferences(local, { composerChip: false, accountAutoSwitchEnabled: false }), /其他偏好已保存，账号池设置未更改/)
  assert.equal(readPreferences().composerChip, false)
  assert.equal(readPreferences().accountAutoSwitchEnabled, true)
  assert.equal(local.settings.accountAutoSwitchEnabled, true)
})

test('independent processes retain concurrent account writes and the active routing generation', async () => {
  const { account } = await accounts.addAccount({ ak: 'TEST_PROCESS_ACTIVE', sk: 'TEST_PROCESS_SK' })
  const local = localState(account.id)
  await applyPreferences(local, local.settings)
  const child = promisify(execFile)
  await Promise.all(['A', 'B'].map(writer => child(process.execPath, ['--import', 'tsx/esm', '--input-type=module', '-e', `
    import fs from 'node:fs/promises'
    import { syncBuiltinESMExports } from 'node:module'
    import { setTimeout } from 'node:timers/promises'
    const original = fs.writeFile
    fs.writeFile = async (...args) => {
      if (String(args[0]).includes('credentials.json.')) await setTimeout(12)
      return original(...args)
    }
    syncBuiltinESMExports()
    const { addAccount } = await import('./src/accounts.ts')
    for (let i = 0; i < 4; ++i) await addAccount({ ak: 'TEST_PROCESS_${writer}_' + i, sk: 'TEST_PROCESS_SK' })
  `], { cwd: process.cwd(), env: process.env })))
  const current = accounts.readStore()
  assert.equal(current.accounts.length, 9)
  assert.equal(current.activeId, account.id)
  assert.deepEqual(current.routing?.accountPoolIds, [account.id])
  assert.equal(current.routing?.accountAutoSwitchEnabled, true)
})

test('unsupported routing cannot be discarded by a later write', async () => {
  const old = { ak: 'TEST_UPGRADE_AK', sk: 'TEST_UPGRADE_SK' }
  const account = { ...old, id: accounts.accountIdOf(old.ak) }
  const current = { version: 2, activeId: account.id, accounts: [account], routing: { version: 99 } }
  legacy(current, { accountPoolIds: [account.id], accountAutoSwitchEnabled: true })
  await assert.rejects(accounts.removeAccount(account.id), { status: 'unsupported' })
  await persistPreferences({ composerChip: false })
  assert.deepEqual(raw(CREDENTIAL_PATH), current)
  assert.deepEqual(raw(PREFERENCES_PATH).accountPoolIds, [account.id], 'unmigrated preferences survive a failed read')
})
