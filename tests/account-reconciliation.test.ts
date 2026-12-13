/** Recover account-pool choices when a preference write fails after deduplication. */
import assert from 'node:assert/strict'
import { afterAll, test, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const state = vi.hoisted(() => ({ failNextPreferenceWrite: false }))
vi.mock('../src/preferences.js', async original => {
  const actual = await original<typeof import('../src/preferences.ts')>()
  return { ...actual, persistPreferences: async (patch: unknown) => {
    if (state.failNextPreferenceWrite) { state.failNextPreferenceWrite = false; throw new Error('simulated preference write failure') }
    return actual.persistPreferences(patch)
  } }
})
vi.mock('node:os', async original => ({ ...await original<typeof import('node:os')>(), homedir: () => process.env.APPDATA! }))
const scratch = mkdtempSync(join(tmpdir(), 'dca-reconcile-'))
process.env.APPDATA = scratch
process.env.DSH_CONNECT_CODEARTS_LEGACY_CREDENTIAL = join(scratch, 'legacy.json')
process.env.DSH_CODEARTS_LEGACY_CONFIG_DIR = join(scratch, 'legacy')
const accounts = await import('../src/accounts.ts')
const { CREDENTIAL_PATH } = await import('../src/paths.ts')
const { persistPreferences, readPreferences } = await import('../src/preferences.ts')
const { applyPreferences, saveAccountsWithPreferences, reconcileAccountPool, removeAccountWithPreferences } = await import('../src/features.ts')
const identity = { domainId: 'TEST_RECONCILE_DOMAIN', userId: 'TEST_RECONCILE_USER' }
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

test('a failed preference save preserves durable aliases and a retry restores checked membership', async () => {
  const first = await accounts.addAccount({ ak: 'TEST_RECONCILE_AK', sk: 'TEST_RECONCILE_SK', label: '保留名称', identityKey: accounts.accountIdentityKey(identity) })
  const duplicateId = 'browser-88888888-9999-4aaa-abbb-cccccccccccc'
  const raw = JSON.parse(readFileSync(CREDENTIAL_PATH, 'utf8'))
  raw.accounts.push({ ...first.account, id: duplicateId })
  raw.activeId = first.account.id
  writeFileSync(CREDENTIAL_PATH, JSON.stringify(raw), { mode: 0o600 })
  const local = { settings: { accountAutoSwitchEnabled: true, accountPoolIds: [duplicateId] } }
  await persistPreferences(local.settings)
  const save = () => accounts.addAccount({ ak: 'TEST_RECONCILE_NEW_AK', sk: 'TEST_RECONCILE_NEW_SK', identityKey: accounts.accountIdentityKey(identity) })
  state.failNextPreferenceWrite = true
  await assert.rejects(saveAccountsWithPreferences(local, save), /simulated preference write failure/)
  assert.equal(accounts.readStore().accounts.length, 1)
  assert.equal(accounts.readStore().accountAliases?.[duplicateId], first.account.id)
  assert.deepEqual(readPreferences().accountPoolIds, [duplicateId], 'the interrupted preference file is deliberately still old')
  assert.deepEqual(reconcileAccountPool(readPreferences()), { accountPoolIds: [first.account.id] })
  await saveAccountsWithPreferences(local, save)
  assert.deepEqual(local.settings.accountPoolIds, [first.account.id])
  assert.deepEqual(readPreferences().accountPoolIds, [first.account.id])
  assert.equal(readPreferences().accountAutoSwitchEnabled, true)
  assert.equal(accounts.readStore().activeId, first.account.id)
  await applyPreferences(local, { accountAutoSwitchEnabled: false, accountPoolIds: [] })
  await saveAccountsWithPreferences(local, save)
  assert.deepEqual(readPreferences().accountPoolIds, [], 'retained aliases must never re-enroll an unchecked account')
})

test('chained aliases resolve to a live member and removal clears its membership', async () => {
  const target = accounts.readStore().accounts[0]!
  const a = 'aaaaaaaaaaaaaaaa', b = 'bbbbbbbbbbbbbbbb'
  const local = { settings: { accountAutoSwitchEnabled: true, accountPoolIds: [a] } }
  const patch = reconcileAccountPool(local.settings, { version: accounts.STORE_VERSION, activeId: target.id, accounts: [target], accountAliases: { [a]: b, [b]: target.id } })
  assert.deepEqual(patch, { accountPoolIds: [target.id] })
  await applyPreferences(local, patch)
  await removeAccountWithPreferences(local, target.id)
  assert.deepEqual(readPreferences().accountPoolIds, [])
  assert.equal(readPreferences().accountAutoSwitchEnabled, false)
})

test('a deleted pool member can be reconciled without any account aliases', async () => {
  const { account } = await accounts.addAccount({ ak: 'TEST_REMAINING_AK', sk: 'TEST_REMAINING_SK' })
  const settings = { accountAutoSwitchEnabled: true, accountPoolIds: ['removed', account.id] }
  assert.deepEqual(reconcileAccountPool(settings), { accountPoolIds: [account.id] })
  const local = { settings: { ...settings, accountPoolIds: ['removed'] } }
  await persistPreferences(local.settings)
  await saveAccountsWithPreferences(local, async () => ({ store: accounts.readStore() }))
  assert.deepEqual(local.settings, { accountPoolIds: [], accountAutoSwitchEnabled: false })
  assert.equal(readPreferences().accountAutoSwitchEnabled, false)
  assert.deepEqual(readPreferences().accountPoolIds, [])
  assert.equal(reconcileAccountPool(local.settings), null)
})
