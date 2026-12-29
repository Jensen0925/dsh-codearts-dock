/** All inputs are synthetic. No user state or upstream service is consulted. */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, test } from 'vitest'

const directory = mkdtempSync(join(tmpdir(), 'dca-account-regressions-'))
process.env.APPDATA = directory
process.env.DSH_CODEARTS_LEGACY_CONFIG_DIR = join(directory, 'legacy')
process.env.DSH_CONNECT_CODEARTS_LEGACY_CREDENTIAL = join(directory, 'legacy.json')
const accounts = await import('../src/accounts.ts')
const { CREDENTIAL_PATH } = await import('../src/paths.ts')
const { readAccountIdentity, readRoles, readCredit, claimBenefit } = await import('../src/account.ts')
const { resolveExistingAccountIdentities } = await import('../src/account-identity.ts')
const { accountSwitchReason, createAccountPool } = await import('../src/pool.ts')
const { accountHealth } = await import('../src/health.ts')
const { readProviderFailure } = await import('../src/provider-errors.ts')
const { claimDaily, readCheckin, recordCheckinReadFailure, checkinFailure } = await import('../src/checkin.ts')
afterAll(() => rmSync(directory, { recursive: true, force: true }))

test('empty TSV columns are retained, including the first column of the file', () => {
  assert.deepEqual(accounts.parseImport('\tTEST_SK\tname\r\nTEST_AK\tTEST_SK\tok'), {
    accounts: [{ ak: 'TEST_AK', sk: 'TEST_SK', label: 'ok' }], skipped: 1,
  })
  assert.deepEqual(accounts.parseImport(' User Name \t AK \t SK \r\n\tTEST_AK\tTEST_SK'), {
    accounts: [{ ak: 'TEST_AK', sk: 'TEST_SK' }], skipped: 0,
  })
})

test('quoted labels, reordered headers and control characters cannot shift key columns', () => {
  const csv = 'SK,Label,AK\r"TEST_SK","team, ""north""\t1",TEST_AK\rBAD\0SK,name,BAD_AK'
  assert.deepEqual(accounts.parseImport(csv), {
    accounts: [{ ak: 'TEST_AK', sk: 'TEST_SK', label: 'team, "north"\t1' }], skipped: 1,
  })
  assert.deepEqual(accounts.parseImport('"TEST_AK"\t"TEST_SK"\t"space here"'), {
    accounts: [{ ak: 'TEST_AK', sk: 'TEST_SK', label: 'space here' }], skipped: 0,
  })
})

test('incomplete temporary imports are never converted to permanent accounts', async () => {
  const entries = [{ securityToken: '' }, { browserAuth: null }, { authType: 'unknown' }, { expiresAt: '2027-01-01' }]
    .map(fields => ({ ak: 'TEST_AK', sk: 'TEST_SK', ...fields }))
  assert.deepEqual(accounts.parseImport(JSON.stringify(entries)), { accounts: [], skipped: entries.length })
  const result = await accounts.addAccounts([null, ...entries] as any)
  assert.equal(result.skipped, entries.length + 1)
  assert.equal(result.store.accounts.length, 0)
})

test('only real alias IDs can supply the active account', async () => {
  const added = await accounts.addAccount({ ak: 'TEST_ALIAS_AK', sk: 'TEST_ALIAS_SK' })
  const invalid = { ...added.store, activeId: 'constructor', accountAliases: { aaaaaaaaaaaaaaaa: added.account.id } }
  assert.equal(accounts.normaliseStore(invalid).activeId, added.account.id)
  writeFileSync(CREDENTIAL_PATH, JSON.stringify(invalid))
  try { assert.equal(accounts.locateStore().status, 'corrupt') }
  finally { writeFileSync(CREDENTIAL_PATH, JSON.stringify(added.store)) }
})

test('a JSON export restores its selected account only into an empty profile', async () => {
  await accounts.clearAccounts()
  const first = await accounts.addAccount({ ak: 'TEST_FIRST_AK', sk: 'TEST_FIRST_SK' })
  const selected = await accounts.addAccount({ ak: 'TEST_SELECTED_AK', sk: 'TEST_SELECTED_SK' })
  await accounts.setActiveAccount(selected.account.id)
  const parsed = accounts.parseImport(accounts.exportStore())
  await accounts.clearAccounts()
  await accounts.addAccounts(parsed.accounts, undefined, parsed.activeId)
  assert.equal(accounts.readStore().activeId, selected.account.id)
  await accounts.setActiveAccount(first.account.id)
  await accounts.addAccounts(parsed.accounts, undefined, parsed.activeId)
  assert.equal(accounts.readStore().activeId, first.account.id)
})

test('the imported selection follows aliases and principal merges to the surviving local ID', async () => {
  await accounts.clearAccounts()
  const identityKey = accounts.accountIdentityKey({ domainId: 'TEST_DOMAIN', userId: 'TEST_SECOND' })
  const selectedId = 'bbbbbbbbbbbbbbbb'
  const entries = [
    { ak: 'TEST_A', sk: 'TEST_A1' },
    { ak: 'TEST_B', sk: 'TEST_B1', identityKey },
    { ak: 'TEST_C', sk: 'TEST_C1', id: selectedId, identityKey },
  ]
  const parsed = accounts.parseImport(JSON.stringify({
    version: 2, activeId: 'aaaaaaaaaaaaaaaa', accountAliases: { aaaaaaaaaaaaaaaa: selectedId }, accounts: entries,
  }))
  assert.equal(parsed.activeId, selectedId)
  await accounts.addAccounts(parsed.accounts, undefined, parsed.activeId)
  assert.equal(accounts.readStore().accounts.length, 2)
  assert.equal(accounts.readStore().activeId, accounts.accountIdOf('TEST_B'))
  assert.equal(accounts.activeAccount()?.ak, 'TEST_C')
})

test('a read-only identity lookup cannot treat a changed pair under the same ID as verified', async () => {
  await accounts.clearAccounts()
  const before = await accounts.addAccount({ ak: 'TEST_RACE_AK', sk: 'TEST_OLD_SK' })
  const result = await resolveExistingAccountIdentities(['other-identity'], {
    readOnly: true,
    fetch: async url => {
      if (String(url).endsWith('/securitytokens')) return Response.json({ credential: {
        access: 'TEST_A', secret: 'TEST_B', securitytoken: 'TEST_TOKEN', expires_at: new Date(Date.now() + 60_000).toISOString(),
      } })
      await accounts.addAccount({ ak: before.account.ak, sk: 'TEST_NEW_SK' })
      return Response.json({ data: { domain_id: 'TEST_DOMAIN', user_id: 'TEST_USER' } })
    },
  })
  assert.equal(result.store.accounts[0].sk, 'TEST_NEW_SK')
  assert.equal(result.store.accounts[0].identityKey, undefined)
  assert.equal(result.unconfirmedDuplicate, true)
})

test('failed account responses cannot contribute stale identity, roles or credits', async () => {
  for (const failed of [{ success: false }, { status: 403 }, { errorCode: 'DENIED' }, { ok: 'false' }]) {
    const source = { getJson: async () => ({ data: {
      ...failed, user_id: 'TEST_USER', domain_id: 'TEST_DOMAIN', enterprise_roles: ['TEST_ROLE'],
      metrics: [{ name: 'usageTotalPackageCredit', package_credit_remain: 10 }],
    } }) }
    await assert.rejects(readAccountIdentity(source))
    assert.deepEqual(await readRoles(source), [])
    assert.equal(await readCredit(source), null)
  }
})

test('non-account scopes and transport status take precedence over conflicting quota facts', () => {
  for (const value of [
    { scope: ' model ', error: { scope: 'account', code: 'ACCOUNT_RATE_LIMITED' } },
    { scope: 'account', error: { scope: 'GLOBAL', code: 'ACCOUNT_RATE_LIMITED' } },
    { error: { scope: 'service' } }, { scope: {} }, { scope: 'resource' },
  ]) assert.equal(accountSwitchReason({ ...readProviderFailure(value), status: 402 }), null)
  assert.equal(accountSwitchReason({ ...readProviderFailure({ error: { scope: ' USER ' } }), status: 429 }), 'rate_limited')
  assert.equal(accountHealth({ error: { scope: 'model', status: 402, code: 'INSUFFICIENT_CREDITS' } }).action, 'recheck')
  for (const status of [0, '0', ' ', false]) {
    assert.equal(accountSwitchReason({ status, statusCode: 403, message: '账号余额不足' }), null)
    assert.equal(accountSwitchReason({ status, statusCode: 503, code: 'ACCOUNT_RATE_LIMITED' }), null)
    assert.equal(checkinFailure({ status, statusCode: 503 }).failureKind, 'gateway')
  }
})

test('environment routing does not require a readable local account pool', async () => {
  const pool = createAccountPool({
    hasEnvironment: () => true,
    settings: () => ({ accountAutoSwitchEnabled: true }),
    store: () => { throw new Error('unreadable local file') },
    resolveDefault: async () => ({ source: 'env', key: { ak: 'TEST_A', sk: 'TEST_B', securityToken: 'TEST_TOKEN' } }),
    resolveAccount: async () => { throw new Error('unexpected fallback') },
  })
  const binding = pool.bind()
  assert.equal((await binding.resolve()).source, 'env')
  assert.equal(await binding.next({ status: 402 }), null)
})

const now = new Date('2026-12-12T10:00:00+08:00')
const campaign = { campaignId: 34, title: '每日签到', claimable: true, status: 'ELIGIBLE', type: 'USER_LOGIN',
  benefitAmount: 100, extra: { triggerMode: 'MANUAL_CLAIM' } }

test('inactive and already claimed campaigns override stale claimable flags', async () => {
  for (const status of [' claimed ', 'confirmed', 'EXPIRED', 'INELIGIBLE', 'DISABLED']) {
    let posted = false
    const client = { getJson: async () => [{ ...campaign, status }], postJson: async () => { posted = true; return { ok: true } } }
    const view = await readCheckin(client, { now, accountId: 'inactive' })
    assert.equal(view.claimable, false)
    assert.equal(view.claimedToday, [' claimed ', 'confirmed'].includes(status))
    assert.equal((await claimBenefit(client, 34)).ok, false)
    assert.equal(posted, false)
  }
})

test('explicit failed claim payloads cannot grant credits, while a 503 keeps retry eligibility', async () => {
  for (const [i, reply] of [{ data: false }, { data: { claimed: false } }, { status: '503' }].entries()) {
    const client = { getJson: async () => [campaign], postJson: async () => reply }
    const result = await claimDaily(client, { accountId: 'failed-' + i, now })
    assert.equal(result.claimed, false)
    assert.equal(result.amount, 0)
    assert.equal(result.campaigns[0].retryState, i === 2 ? 'cooling' : 'skipped')
  }
})

test.each([1, 2])('newer preflight failures block a stale list response at read %d', async read => {
  const id = 'overlap-' + read
  let posts = 0, reads = 0
  const client = {
    getJson: async () => {
      if (++reads === read) await recordCheckinReadFailure(id, new Error('fetch failed'), { now })
      return [campaign]
    },
    postJson: async () => { posts++; return { ok: true } },
  }
  const result = await claimDaily(client, { accountId: id, now })
  assert.equal(posts, 0)
  assert.equal(result.claimed, false)
  assert.equal(result.nextRetryAt, now.getTime() + 60_000)
})
