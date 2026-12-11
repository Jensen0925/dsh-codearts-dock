/** Browser grants survive restart/import and refresh as one stable local account. */
import assert from 'node:assert/strict'
import { afterAll, test, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

vi.mock('node:os', async original => ({ ...await original<typeof import('node:os')>(), homedir: () => process.env.APPDATA! }))
const scratch = mkdtempSync(join(tmpdir(), 'dca-browser-credentials-'))
process.env.APPDATA = scratch
process.env.DSH_CODEARTS_LEGACY_CONFIG_DIR = join(scratch, 'legacy')
process.env.DSH_CONNECT_CODEARTS_LEGACY_CREDENTIAL = join(scratch, 'legacy.json')
delete process.env.CODEARTS_DOCK_AK; delete process.env.CODEARTS_DOCK_SK; delete process.env.CODEARTS_DOCK_SECURITY_TOKEN
const accounts = await import('../src/accounts.ts')
const { resolveBrowserAccount } = await import('../src/browser-credentials.ts')
const { CredentialProvider } = await import('../src/credentials.ts')
const { createDpopKey } = await import('../src/browser-auth.ts')
const { CREDENTIAL_PATH } = await import('../src/paths.ts')
const grant = (extra = {}) => ({ ak: 'TEST_BROWSER_AK', sk: 'TEST_BROWSER_SK', securityToken: 'TEST_BROWSER_TOKEN',
  expiration: new Date(Date.now() + 3_600_000).toISOString(), clientId: 'dsh-codearts-dock', authorizationMethod: 'code' as const,
  refreshToken: 'TEST_REFRESH', privateKeyPem: createDpopKey().export({ type: 'pkcs8', format: 'pem' }).toString(), ...extra })
let identitySequence = 0
const independentBrowserAccount = (value: ReturnType<typeof grant>, options: Parameters<typeof accounts.addBrowserAccount>[1] = {}) => accounts.addBrowserAccount(value, { ...(!options.id ? { identity: { domainId: 'TEST_DOMAIN', userId: `TEST_USER_${++identitySequence}` } } : {}), ...options })
const originalFetch = globalThis.fetch
afterAll(() => { globalThis.fetch = originalFetch; rmSync(scratch, { recursive: true, force: true }) })

test('browser storage, public views, and export/import preserve the temporary credential kind and stable id', async () => {
  const first = await accounts.addAccount({ ak: 'TEST_PERMANENT_AK', sk: 'TEST_PERMANENT_SK' })
  const browser = await independentBrowserAccount(grant())
  assert.equal(accounts.readStore().activeId, first.account.id, 'adding browser accounts preserves the current account')
  const store = accounts.readStore()
  const restored = store.accounts.find(account => account.id === browser.account.id)!
  assert.equal(restored.authType, 'browser')
  assert.equal(restored.securityToken, 'TEST_BROWSER_TOKEN')
  assert.equal(restored.browserAuth?.refreshToken, 'TEST_REFRESH')
  assert.equal(statSync(CREDENTIAL_PATH).mode & 0o777, 0o600)
  const view = accounts.publicAccount(restored, store)
  assert.equal(view.authType, 'browser')
  assert.equal(view.refreshAvailable, true)
  assert.doesNotMatch(JSON.stringify(view), /TEST_BROWSER_TOKEN|TEST_REFRESH|PRIVATE KEY|TEST_BROWSER_SK/)
  const parsed = accounts.parseImport(accounts.exportStore(store))
  await accounts.addAccounts(parsed.accounts)
  assert.equal(accounts.readStore().accounts.length, 2)
  assert.equal(accounts.readStore().accounts.find(account => account.id === restored.id)?.securityToken, restored.securityToken)
  const invalid = { ...restored }; delete invalid.securityToken
  assert.equal(accounts.normaliseStore({ accounts: [invalid] }).accounts.length, 0, 'incomplete browser credentials never degrade to permanent AK/SK')
  const rotated = await independentBrowserAccount(grant({ ak: 'ROTATED_AK' }), { id: restored.id, expectedRefreshToken: 'TEST_REFRESH' })
  assert.equal(rotated.account.id, restored.id)
  assert.equal(accounts.readStore().accounts.length, 2)
})

test('browser credentials resolve directly without IAM and survive provider restart', async () => {
  const browser = await independentBrowserAccount(grant())
  await accounts.setActiveAccount(browser.account.id)
  globalThis.fetch = async () => { throw new Error('temporary triples must not call IAM') }
  for (let run = 0; run < 2; run++) {
    const provider = new CredentialProvider()
    try {
      const resolved = await provider.resolve()
      assert.equal(resolved.accountId, browser.account.id)
      assert.equal(resolved.key.securityToken, 'TEST_BROWSER_TOKEN')
      assert.equal(resolved.expiresAtMs, Date.parse(browser.account.expiresAt!))
    } finally { provider.dispose() }
  }
})

test('concurrent refreshes exchange once, persist rotated material, and retain manual changes', async () => {
  const browser = await independentBrowserAccount(grant({ expiration: new Date(Date.now() + 60_000).toISOString() }))
  let calls = 0
  let unblock!: () => void
  const gate = new Promise<void>(resolve => { unblock = resolve })
  const fetcher: typeof fetch = async (_url, init) => {
    calls++
    assert.equal(new URLSearchParams(String(init?.body)).get('refresh_token'), 'TEST_REFRESH')
    await gate
    return new Response(JSON.stringify({ credentials: { access_key_id: 'RENEWED_AK', secret_access_key: 'RENEWED_SK', security_token: 'RENEWED_TOKEN', expiration: new Date(Date.now() + 3_600_000).toISOString() }, refresh_token: 'ROTATED_REFRESH' }))
  }
  const one = resolveBrowserAccount(browser.account, { fetch: fetcher })
  const two = resolveBrowserAccount(browser.account, { fetch: fetcher })
  const controller = new AbortController()
  const cancelled = resolveBrowserAccount(browser.account, { fetch: fetcher, signal: controller.signal })
  controller.abort()
  await assert.rejects(cancelled, { name: 'AbortError' })
  await accounts.renameAccount(browser.account.id, '保留新名称')
  await accounts.addAccount({ ak: 'TEST_CONCURRENT_AK', sk: 'TEST_CONCURRENT_SK' })
  unblock()
  const [first, second] = await Promise.all([one, two])
  assert.equal(calls, 1)
  assert.equal(first.id, browser.account.id)
  assert.equal(second.id, browser.account.id)
  const saved = accounts.readStore().accounts.find(account => account.id === first.id)!
  assert.equal(saved.label, '保留新名称')
  assert.equal(saved.browserAuth?.refreshToken, 'ROTATED_REFRESH')
  assert.equal(saved.securityToken, 'RENEWED_TOKEN')
  assert.ok(accounts.readStore().accounts.some(account => account.ak === 'TEST_CONCURRENT_AK'))
})

test('expired ticket accounts require login and invalid grants do not enter an infinite refresh loop', async () => {
  const ticket = await independentBrowserAccount(grant({ authorizationMethod: 'ticket', refreshToken: undefined, privateKeyPem: undefined }))
  assert.equal(accounts.publicAccount(ticket.account, accounts.readStore()).refreshAvailable, false)
  const raw = JSON.parse(readFileSync(CREDENTIAL_PATH, 'utf8'))
  raw.accounts.find(account => account.id === ticket.account.id).expiresAt = new Date(Date.now() - 1000).toISOString()
  const { writeFileSync } = await import('node:fs')
  writeFileSync(CREDENTIAL_PATH, JSON.stringify(raw), { mode: 0o600 })
  await assert.rejects(resolveBrowserAccount(ticket.account), /已过期.*重新登录/)
  const expiring = await independentBrowserAccount(grant({ expiration: new Date(Date.now() + 60_000).toISOString() }))
  let calls = 0
  const failing: typeof fetch = async () => { calls++; return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 }) }
  await assert.rejects(resolveBrowserAccount(expiring.account, { fetch: failing }), /已失效.*重新登录/)
  await assert.rejects(resolveBrowserAccount(expiring.account, { fetch: failing }), /已失效.*重新登录/)
  assert.equal(calls, 1)
})

test('cancellation and removed accounts cannot save or resurrect browser credentials', async () => {
  const controller = new AbortController(); controller.abort()
  const before = accounts.readStore().accounts.length
  await assert.rejects(accounts.addBrowserAccount(grant(), { signal: controller.signal }))
  assert.equal(accounts.readStore().accounts.length, before)
  const browser = await independentBrowserAccount(grant({ expiration: new Date(Date.now() + 60_000).toISOString() }))
  let unblock!: () => void
  const gate = new Promise<void>(resolve => { unblock = resolve })
  const refreshing = resolveBrowserAccount(browser.account, { fetch: async () => { await gate; return new Response(JSON.stringify({ credentials: { access_key_id: 'LATE_AK', secret_access_key: 'LATE_SK', security_token: 'LATE_TOKEN', expiration: new Date(Date.now() + 3_600_000).toISOString() }, refresh_token: 'LATE_REFRESH' })) } })
  await accounts.removeAccount(browser.account.id)
  unblock()
  await assert.rejects(refreshing)
  assert.equal(accounts.readStore().accounts.some(account => account.id === browser.account.id), false)
})

test('a refresh started before re-login cannot overwrite newer credentials even when the refresh token repeats', async () => {
  const identity = { domainId: 'SAME_REFRESH_DOMAIN', userId: 'SAME_REFRESH_USER' }
  const original = await accounts.addBrowserAccount(grant({
    ak: 'ORIGINAL_AK', sk: 'ORIGINAL_SK', securityToken: 'TEST_ORIGINAL_TOKEN',
    expiration: new Date(Date.now() + 60_000).toISOString(), refreshToken: 'TEST_REUSED_REFRESH_TOKEN',
  }), { identity })
  let unblock!: () => void
  const gate = new Promise<void>(resolve => { unblock = resolve })
  const refreshing = resolveBrowserAccount(original.account, { fetch: async () => {
    await gate
    return new Response(JSON.stringify({ credentials: {
      access_key_id: 'STALE_REFRESH_AK', secret_access_key: 'STALE_REFRESH_SK', security_token: 'STALE_REFRESH_TOKEN',
      expiration: new Date(Date.now() + 3_600_000).toISOString(),
    }, refresh_token: 'TEST_REUSED_REFRESH_TOKEN' }))
  } })
  await accounts.addBrowserAccount(grant({
    ak: 'RELOGIN_AK', sk: 'RELOGIN_SK', securityToken: 'TEST_RELOGIN_TOKEN',
    expiration: new Date(Date.now() + 60_000).toISOString(), refreshToken: 'TEST_REUSED_REFRESH_TOKEN',
  }), { identity })
  unblock()
  await assert.rejects(refreshing, /授权续期失败/)
  const saved = accounts.readStore().accounts.find(account => account.id === original.account.id)!
  assert.equal(saved.ak, 'RELOGIN_AK')
  assert.equal(saved.securityToken, 'TEST_RELOGIN_TOKEN')
  const renewed = await resolveBrowserAccount(saved, { fetch: async () => new Response(JSON.stringify({ credentials: {
    access_key_id: 'CURRENT_REFRESH_AK', secret_access_key: 'CURRENT_REFRESH_SK', security_token: 'CURRENT_REFRESH_TOKEN',
    expiration: new Date(Date.now() + 3_600_000).toISOString(),
  }, refresh_token: 'TEST_REUSED_REFRESH_TOKEN' })) })
  assert.equal(renewed.ak, 'CURRENT_REFRESH_AK', 'the stale refresh failure must not block the new login')
})

const identifiedToken = (identity: { domainId: string; userId: string }) => Buffer.from(JSON.stringify({ user: { id: identity.userId, domain: { id: identity.domainId, name: '相同显示名称' } } })).toString('base64')
const rawStore = () => JSON.parse(readFileSync(CREDENTIAL_PATH, 'utf8'))
const replaceRawStore = (store) => writeFileSync(CREDENTIAL_PATH, JSON.stringify(store), { mode: 0o600 })

test('principal keys use both validated identity IDs and never deduplicate by account names', () => {
  const key = accounts.accountIdentityKey({ domainId: ' domain ', userId: ' user ' })
  assert.match(key, /^[a-f0-9]{64}$/)
  assert.equal(key, accounts.accountIdentityKey({ domainId: 'domain', userId: 'user' }))
  assert.notEqual(key, accounts.accountIdentityKey({ domainId: 'other-domain', userId: 'user' }))
  assert.notEqual(key, accounts.accountIdentityKey({ domainId: 'domain', userId: 'other-user' }))
  assert.notEqual(accounts.accountIdentityKey({ domainId: 'a:b', userId: 'c' }), accounts.accountIdentityKey({ domainId: 'a', userId: 'b:c' }))
  for (const value of [{ domainId: '', userId: 'user' }, { domainId: 'domain', userId: ' ' }, { domainId: 'x'.repeat(513), userId: 'user' }, { domainId: 'domain', userId: 'bad\nuser' }, { domainId: 123, userId: 'user' }, null]) assert.throws(() => accounts.accountIdentityKey(value as any), /身份不完整或无效/)
})

test('new browser logins require a reliable complete identity and reject token/identity disagreement', async () => {
  const before = readFileSync(CREDENTIAL_PATH, 'utf8')
  await assert.rejects(accounts.addBrowserAccount(grant()), /完整账号身份/)
  await assert.rejects(accounts.addBrowserAccount(grant(), { identity: { domainId: 'domain', userId: '' } }), /身份不完整或无效/)
  await assert.rejects(accounts.addBrowserAccount(grant({ securityToken: identifiedToken({ domainId: 'token-domain', userId: 'token-user' }) }), { identity: { domainId: 'different-domain', userId: 'token-user' } }), /身份与原记录不一致/)
  assert.equal(readFileSync(CREDENTIAL_PATH, 'utf8'), before)
})

test('repeat browser login rotates temporary AK and refresh material under the original ID and preserves label, age and selection', async () => {
  const identity = { domainId: 'repeat-domain', userId: 'repeat-user' }
  const first = await accounts.addBrowserAccount(grant({ ak: 'FIRST_TEMP_AK' }), { identity, label: '我的自定义名称' })
  const selected = await accounts.addAccount({ ak: 'TEST_KEEP_SELECTED_PERMANENT', sk: 'KEEP_SK' })
  await accounts.setActiveAccount(selected.account.id)
  const result = await accounts.addBrowserAccount(grant({ ak: 'SECOND_TEMP_AK', refreshToken: 'TEST_SECOND_REFRESH' }), { identity, label: '上游新名称' })
  assert.equal(result.added, false)
  assert.equal(result.account.id, first.account.id)
  assert.equal(result.account.label, '我的自定义名称')
  assert.equal(result.account.addedAt, first.account.addedAt)
  assert.equal(result.account.ak, 'SECOND_TEMP_AK')
  assert.equal(result.account.browserAuth?.refreshToken, 'TEST_SECOND_REFRESH')
  assert.equal(result.store.activeId, selected.account.id)
  assert.equal(result.store.accounts.filter(account => account.identityKey === accounts.accountIdentityKey(identity) && account.authType === 'browser').length, 1)
})

test('concurrent logins of one principal serialize into one browser account', async () => {
  const identity = { domainId: 'parallel-domain', userId: 'parallel-user' }
  const results = await Promise.all(Array.from({ length: 8 }, (_value, index) => accounts.addBrowserAccount(grant({ ak: `PARALLEL_TEMP_${index}`, refreshToken: `PARALLEL_REFRESH_${index}` }), { identity })))
  assert.equal(results.filter(result => result.added).length, 1)
  assert.equal(new Set(results.map(result => result.account.id)).size, 1)
  const store = accounts.readStore()
  const matching = store.accounts.filter(account => account.authType === 'browser' && account.identityKey === accounts.accountIdentityKey(identity))
  assert.equal(matching.length, 1)
  assert.equal(matching[0].ak, 'PARALLEL_TEMP_7')
})

test('identity matches across credential kinds while the same AK or name never merges different principals', async () => {
  const identities = [{ domainId: 'separate-domain', userId: 'user-a' }, { domainId: 'separate-domain', userId: 'user-b' }, { domainId: 'another-domain', userId: 'user-a' }]
  const permanent = await accounts.addAccount({ ak: 'TEST_SHARED_AK_TEXT', sk: 'TEST_PERMANENT_SK', label: '相同显示名称' })
  await accounts.rememberAccountIdentity(permanent.account.id, identities[0], { ak: permanent.account.ak, sk: permanent.account.sk })
  const results = [] as Awaited<ReturnType<typeof accounts.addBrowserAccount>>[]
  for (const identity of identities) results.push(await accounts.addBrowserAccount(grant({ ak: 'TEST_SHARED_AK_TEXT' }), { identity, label: '相同显示名称' }))
  assert.equal(new Set(results.map(result => result.account.id)).size, 3)
  assert.equal(results[0].added, false)
  assert.equal(results[0].account.id, permanent.account.id)
  assert.equal(accounts.readStore().accounts.find(account => account.id === permanent.account.id)?.authType, 'browser')
  assert.ok(results.slice(1).every(result => result.added && result.account.id !== permanent.account.id))
})

test('legacy browser identities decode from complete token IDs on read without changing the file and duplicate login merges into active canonical', async () => {
  const identity = { domainId: 'legacy-domain', userId: 'legacy-user' }
  const first = await accounts.addBrowserAccount(grant({ ak: 'TEST_LEGACY_FIRST' }), { identity, label: '较早账号' })
  const secondId = 'browser-11111111-2222-4333-8444-555555555555'
  const raw = rawStore()
  const older = raw.accounts.find(account => account.id === first.account.id)
  delete older.identityKey
  older.securityToken = identifiedToken(identity)
  older.addedAt = 100
  raw.accounts.push({ ...older, id: secondId, ak: 'TEST_LEGACY_ACTIVE', label: '保留当前自定义名称', addedAt: 200 })
  raw.activeId = secondId
  replaceRawStore(raw)
  const before = readFileSync(CREDENTIAL_PATH, 'utf8')
  const read = accounts.readStore()
  assert.equal(read.accounts.find(account => account.id === secondId)?.identityKey, accounts.accountIdentityKey(identity))
  assert.equal(readFileSync(CREDENTIAL_PATH, 'utf8'), before, 'read-only migration does not rewrite credential files')
  const result = await accounts.addBrowserAccount(grant({ ak: 'LEGACY_NEW_LOGIN' }), { identity })
  assert.equal(result.added, false); assert.equal(result.account.id, secondId)
  assert.equal(result.account.label, '保留当前自定义名称'); assert.equal(result.account.addedAt, 200)
  assert.equal(result.store.activeId, secondId)
  assert.deepEqual(result.mergedIds, [first.account.id])
  assert.deepEqual(result.mergedIdMap, { [first.account.id]: secondId })
  assert.equal(result.store.accounts.filter(account => account.identityKey === accounts.accountIdentityKey(identity)).length, 1)
})

test('without an active duplicate the oldest principal entry remains canonical', async () => {
  const identity = { domainId: 'oldest-domain', userId: 'oldest-user' }
  const first = await accounts.addBrowserAccount(grant(), { identity, label: '原始名称' })
  const oldId = 'browser-22222222-3333-4444-8555-666666666666'
  const raw = rawStore(), current = raw.accounts.find(account => account.id === first.account.id)
  current.addedAt = 300
  raw.accounts.push({ ...current, id: oldId, label: '最早名称', addedAt: 50 })
  raw.activeId = raw.accounts.find(account => account.authType !== 'browser').id
  replaceRawStore(raw)
  const selected = raw.activeId
  const result = await accounts.addBrowserAccount(grant({ ak: 'OLDEST_NEW_KEY' }), { identity })
  assert.equal(result.account.id, oldId); assert.equal(result.account.label, '最早名称')
  assert.equal(result.account.addedAt, 50); assert.equal(result.store.activeId, selected)
  assert.deepEqual(result.mergedIdMap, { [first.account.id]: oldId })
})

test('identity backfill compares exact credentials, never writes through stale data, and never merges by itself', async () => {
  const browser = await independentBrowserAccount(grant({ ak: 'BACKFILL_AK' }))
  const raw = rawStore(), target = raw.accounts.find(account => account.id === browser.account.id)
  delete target.identityKey
  replaceRawStore(raw)
  const identity = { domainId: 'backfill-domain', userId: 'backfill-user' }
  const expected = { ak: target.ak, sk: target.sk, securityToken: target.securityToken }
  const before = readFileSync(CREDENTIAL_PATH, 'utf8')
  assert.equal(await accounts.rememberAccountIdentity(target.id, identity, { ...expected, sk: 'STALE_SK' }), false)
  assert.equal(readFileSync(CREDENTIAL_PATH, 'utf8'), before)
  assert.equal(await accounts.rememberAccountIdentity(target.id, identity, expected), true)
  const saved = accounts.readStore().accounts.find(account => account.id === target.id)!
  assert.equal(saved.identityKey, accounts.accountIdentityKey(identity))
  await assert.rejects(accounts.rememberAccountIdentity(target.id, { ...identity, userId: 'another-user' }, expected), /身份与原记录不一致/)
  assert.equal(await accounts.rememberAccountIdentity('browser-missing', identity, expected), false)
})

test('refresh preserves identity and rejects cross-principal or stale refresh writes after a repeated login', async () => {
  const identity = { domainId: 'refresh-guard-domain', userId: 'refresh-guard-user' }
  const first = await accounts.addBrowserAccount(grant({ refreshToken: 'TEST_BEFORE_LOGIN_REFRESH' }), { identity })
  const relogin = await accounts.addBrowserAccount(grant({ ak: 'RELOGIN_AK', refreshToken: 'TEST_AFTER_LOGIN_REFRESH' }), { identity })
  assert.equal(relogin.account.id, first.account.id)
  await assert.rejects(accounts.addBrowserAccount(grant({ ak: 'STALE_AK' }), { id: first.account.id, expectedRefreshToken: 'TEST_BEFORE_LOGIN_REFRESH' }), /凭证已更新/)
  await assert.rejects(accounts.addBrowserAccount(grant({ ak: 'WRONG_PERSON_AK' }), { id: first.account.id, identity: { ...identity, userId: 'other-user' } }), /身份与原记录不一致/)
  await assert.rejects(accounts.addBrowserAccount(grant({ securityToken: identifiedToken({ ...identity, userId: 'other-user' }) }), { id: first.account.id }), /身份与原记录不一致/)
  const renewed = await accounts.addBrowserAccount(grant({ ak: 'FRESH_AK', refreshToken: 'NEWEST_REFRESH' }), { id: first.account.id, expectedRefreshToken: 'TEST_AFTER_LOGIN_REFRESH' })
  assert.equal(renewed.account.identityKey, accounts.accountIdentityKey(identity))
  assert.equal(renewed.account.id, first.account.id)
  assert.equal(renewed.account.ak, 'FRESH_AK')
})

test('import deduplicates complete legacy/browser identities, preserves canonical metadata and returns removed aliases', async () => {
  const identity = { domainId: 'import-domain', userId: 'import-user' }
  const first = await accounts.addBrowserAccount(grant({ ak: 'TEST_IMPORT_FIRST' }), { identity, label: '导入前名称' })
  await accounts.setActiveAccount(first.account.id)
  const raw = rawStore(), saved = raw.accounts.find(account => account.id === first.account.id)
  const duplicateId = 'browser-33333333-4444-4555-8666-777777777777'
  raw.accounts.push({ ...saved, id: duplicateId, ak: 'TEST_IMPORT_EXISTING_DUPLICATE' })
  replaceRawStore(raw)
  const importedId = 'browser-44444444-5555-4666-8777-888888888888'
  const imported = { ...saved, id: importedId, ak: 'TEST_IMPORT_ROTATED', label: '不能覆盖用户名称', securityToken: identifiedToken(identity), browserAuth: { ...saved.browserAuth, refreshToken: 'TEST_IMPORTED_REFRESH' } }
  delete imported.identityKey
  const parsed = accounts.parseImport(JSON.stringify({ accounts: [imported] }))
  const result = await accounts.addAccounts(parsed.accounts)
  assert.equal(result.added, 0); assert.equal(result.updated, 1); assert.equal(result.skipped, 0)
  assert.deepEqual(result.mergedIds, [duplicateId]); assert.deepEqual(result.mergedIdMap, { [duplicateId]: first.account.id })
  const matching = result.store.accounts.filter(account => account.identityKey === accounts.accountIdentityKey(identity))
  assert.equal(matching.length, 1)
  assert.equal(matching[0].id, first.account.id); assert.equal(matching[0].label, '导入前名称')
  assert.equal(matching[0].addedAt, first.account.addedAt); assert.equal(result.store.activeId, first.account.id)
  assert.equal(matching[0].ak, 'TEST_IMPORT_ROTATED'); assert.equal(matching[0].browserAuth!.refreshToken, 'TEST_IMPORTED_REFRESH')
  const conflict = await accounts.addAccounts([{ ...imported, id: first.account.id, identityKey: accounts.accountIdentityKey({ ...identity, userId: 'wrong-user' }) }])
  assert.equal(conflict.skipped, 1)
  const forgedIdentity = await accounts.addAccounts([{ ...imported, id: importedId, identityKey: accounts.accountIdentityKey(identity), securityToken: identifiedToken({ ...identity, userId: 'another-token-user' }) }])
  assert.equal(forgedIdentity.skipped, 1, 'an import cannot relabel a different token principal with a matching stored hash')
  assert.equal(accounts.readStore().accounts.find(account => account.id === first.account.id)?.ak, 'TEST_IMPORT_ROTATED')
})

test('a permanent account keeps its original local ID through browser login, reload, export/import and renewal', async () => {
  const identity = { domainId: 'cross-kind-domain', userId: 'cross-kind-user' }
  const first = await accounts.addAccount({ ak: 'TEST_HPUA_ORIGINAL', sk: 'TEST_PERMANENT_ORIGINAL_SK', label: 'Serena_' })
  await accounts.rememberAccountIdentity(first.account.id, identity, first.account)
  await accounts.rememberAccountName(first.account.id, 'TEST_ORIGINAL_NAME')
  await accounts.setActiveAccount(first.account.id)
  const count = accounts.readStore().accounts.length
  const browser = await accounts.addBrowserAccount(grant({ ak: 'TEST_HSTA_LOGIN', refreshToken: 'TEST_CROSS_KIND_REFRESH' }), { identity })
  assert.equal(browser.added, false)
  assert.equal(browser.account.id, first.account.id)
  assert.match(browser.account.id, /^[a-f0-9]{16}$/)
  assert.equal(browser.account.label, 'Serena_')
  assert.equal(browser.account.accountName, 'TEST_ORIGINAL_NAME')
  assert.equal(browser.account.addedAt, first.account.addedAt)
  assert.equal(accounts.readStore().activeId, first.account.id)
  assert.equal(accounts.readStore().accounts.length, count)
  const parsed = accounts.parseImport(accounts.exportStore())
  const imported = await accounts.addAccounts(parsed.accounts)
  assert.equal(imported.added, 0)
  const saved = accounts.readStore().accounts.find(account => account.id === first.account.id)!
  assert.equal(saved.authType, 'browser')
  assert.equal(saved.ak, 'TEST_HSTA_LOGIN')
  assert.equal((await resolveBrowserAccount(saved)).id, first.account.id)
  const renewed = await accounts.addBrowserAccount(grant({ ak: 'TEST_HSTA_RENEWED' }), { id: saved.id, expectedRefreshToken: 'TEST_CROSS_KIND_REFRESH' })
  assert.equal(renewed.account.id, first.account.id)
  assert.equal(accounts.readStore().accounts.find(account => account.id === first.account.id)?.ak, 'TEST_HSTA_RENEWED')
})

test('restoring original permanent keys after browser conversion replaces all credential fields without duplicating IDs', async () => {
  for (const method of ['add', 'import'] as const) {
    const original = await accounts.addAccount({ ak: `TEST_RESTORE_ORIGINAL_${method}`, sk: 'TEST_RESTORE_SK', label: '保留永久账号名称' })
    const identity = { domainId: 'restore-domain', userId: method }
    await accounts.rememberAccountIdentity(original.account.id, identity, original.account)
    await accounts.addBrowserAccount(grant({ ak: `TEST_RESTORE_BROWSER_${method}` }), { identity })
    const count = accounts.readStore().accounts.length
    const pair = { ak: original.account.ak, sk: 'TEST_RESTORED_SECRET' }
    if (method === 'add') await accounts.addAccount(pair)
    else await accounts.addAccounts([pair])
    const store = accounts.readStore()
    const matching = store.accounts.filter(account => account.id === original.account.id)
    assert.equal(store.accounts.length, count)
    assert.equal(matching.length, 1)
    assert.equal(matching[0].ak, pair.ak)
    assert.equal(matching[0].sk, pair.sk)
    assert.equal(matching[0].label, original.account.label)
    assert.equal(matching[0].identityKey, accounts.accountIdentityKey(identity))
    for (const field of ['authType', 'securityToken', 'expiresAt', 'browserAuth']) assert.equal(field in matching[0], false, field)
  }
})

test('browser imports match a permanent principal and retain its original ID and user metadata', async () => {
  const identity = { domainId: 'cross-import-domain', userId: 'cross-import-user' }
  const original = await accounts.addAccount({ ak: 'TEST_CROSS_IMPORT_HPUA', sk: 'TEST_CROSS_IMPORT_SK', label: '导入前名称' })
  await accounts.rememberAccountIdentity(original.account.id, identity, original.account)
  const value = grant({ ak: 'TEST_CROSS_IMPORT_HSTA', securityToken: identifiedToken(identity) })
  const candidate = { id: 'browser-77777777-8888-4999-aaaa-bbbbbbbbbbbb', ak: value.ak, sk: value.sk, authType: 'browser',
    securityToken: value.securityToken, expiresAt: value.expiration, label: '浏览器授权账号', browserAuth: { clientId: value.clientId,
      authorizationMethod: value.authorizationMethod, refreshToken: value.refreshToken, privateKeyPem: value.privateKeyPem } }
  const count = accounts.readStore().accounts.length
  const result = await accounts.addAccounts(accounts.parseImport(JSON.stringify({ accounts: [candidate] })).accounts)
  assert.equal(result.added, 0)
  assert.equal(result.updated, 1)
  const saved = accounts.readStore().accounts.find(account => account.id === original.account.id)!
  assert.equal(saved.authType, 'browser')
  assert.equal(saved.ak, candidate.ak)
  assert.equal(saved.label, original.account.label)
  assert.equal(saved.addedAt, original.account.addedAt)
  assert.equal(accounts.readStore().accounts.length, count)
})

async function withEmptyAccountStore(operation: () => Promise<void>) {
  const previous = rawStore()
  replaceRawStore(accounts.emptyStore())
  try { await operation() } finally { replaceRawStore(previous) }
}

test('browser-first permanent saves and key rotation preserve one principal and its local ID across reload and renewal', async () => withEmptyAccountStore(async () => {
  const identity = { domainId: 'reverse-save-domain', userId: 'reverse-save-user' }
  const identityKey = accounts.accountIdentityKey(identity)
  const browser = await accounts.addBrowserAccount(grant({ ak: 'TEST_REVERSE_BROWSER_AK' }), { identity, label: '保留浏览器自定义名称' })
  const originalId = browser.account.id
  const originalAge = browser.account.addedAt
  const first = await accounts.addAccount({ ak: 'TEST_REVERSE_PERMANENT_AK', sk: 'TEST_REVERSE_PERMANENT_SK', identityKey, label: '不能覆盖已有名称' })
  assert.equal(first.added, false)
  assert.equal(first.account.id, originalId)
  assert.equal(first.account.label, browser.account.label)
  assert.equal(first.account.addedAt, originalAge)
  assert.equal(accounts.readStore().activeId, originalId)
  assert.equal(accounts.readStore().accounts.length, 1)
  assert.equal(accounts.readStore().accounts[0].id, originalId, 'permanent credentials retain a browser-created local ID on reload')
  for (const field of ['authType', 'securityToken', 'expiresAt', 'browserAuth']) assert.equal(field in first.account, false, field)
  const rotated = await accounts.addAccount({ ak: 'REVERSE_NEW_PERMANENT_AK', sk: 'REVERSE_NEW_PERMANENT_SK', identityKey })
  assert.equal(rotated.added, false)
  assert.equal(rotated.account.id, originalId)
  const restored = await accounts.addAccounts(accounts.parseImport(JSON.stringify({ accounts: [{ ak: 'TEST_REVERSE_PERMANENT_AK', sk: 'TEST_REVERSE_RESTORED_SK', identityKey }] })).accounts)
  assert.equal(restored.added, 0)
  assert.equal(restored.store.accounts.length, 1)
  assert.equal(restored.store.accounts[0].id, originalId)
  const sameAk = await accounts.addAccount({ ak: 'TEST_REVERSE_PERMANENT_AK', sk: 'TEST_LEGACY_API_UPDATED_SK' })
  assert.equal(sameAk.added, false)
  assert.equal(sameAk.account.id, originalId, 'the legacy same-AK API must use the actual AK after IDs become independent')
  assert.equal(sameAk.account.sk, 'TEST_LEGACY_API_UPDATED_SK')
  await accounts.addBrowserAccount(grant({ ak: 'TEST_REVERSE_BROWSER_AGAIN', refreshToken: 'TEST_REVERSE_FRESH_REFRESH' }), { identity })
  const renewed = await accounts.addBrowserAccount(grant({ ak: 'REVERSE_BROWSER_RENEWED' }), { id: originalId, expectedRefreshToken: 'TEST_REVERSE_FRESH_REFRESH' })
  assert.equal(renewed.account.id, originalId)
  assert.equal(accounts.readStore().accounts.length, 1)
  assert.equal(accounts.readStore().accounts[0].label, browser.account.label)
}))

test('mixed credential JSON imports preserve identity metadata and deduplicate in either order', async () => {
  for (const browserFirst of [true, false]) await withEmptyAccountStore(async () => {
    const identity = { domainId: 'mixed-import-domain', userId: `mixed-import-${browserFirst}` }
    const identityKey = accounts.accountIdentityKey(identity)
    const value = grant({ ak: `MIXED_BROWSER_AK_${browserFirst}`, securityToken: identifiedToken(identity) })
    const browser = { id: 'browser-88888888-9999-4aaa-bbbb-cccccccccccc', ak: value.ak, sk: value.sk, identityKey, label: '浏览器授权账号', addedAt: 200,
      authType: 'browser', securityToken: value.securityToken, expiresAt: value.expiration, browserAuth: { clientId: value.clientId,
        authorizationMethod: value.authorizationMethod, refreshToken: value.refreshToken, privateKeyPem: value.privateKeyPem } }
    const permanent = { id: '1234567890abcdef', ak: `MIXED_PERMANENT_AK_${browserFirst}`, sk: 'TEST_MIXED_PERMANENT_SK', identityKey, label: '保留导入自定义名称', addedAt: 100, accountName: '原账号名' }
    const entries = browserFirst ? [browser, permanent] : [permanent, browser]
    const parsed = accounts.parseImport(JSON.stringify({ accounts: entries }))
    assert.equal(parsed.accounts.find(account => account.authType !== 'browser')?.identityKey, identityKey)
    assert.equal(parsed.accounts.find(account => account.authType !== 'browser')?.id, permanent.id)
    const result = await accounts.addAccounts(parsed.accounts)
    assert.equal(result.added, 1)
    assert.equal(result.updated, 1)
    assert.equal(result.store.accounts.length, 1)
    const saved = accounts.readStore().accounts[0]
    assert.equal(saved.id, entries[0].id)
    assert.equal(saved.addedAt, entries[0].addedAt)
    assert.equal(saved.identityKey, identityKey)
    assert.equal(saved.label, permanent.label)
    assert.equal(saved.accountName, permanent.accountName)
    assert.equal(accounts.readStore().activeId, saved.id)
    assert.equal(saved.authType, browserFirst ? undefined : 'browser')
    if (browserFirst) for (const field of ['authType', 'securityToken', 'expiresAt', 'browserAuth']) assert.equal(field in saved, false, field)
    const repeat = await accounts.addAccounts(accounts.parseImport(JSON.stringify({ accounts: entries })).accounts)
    assert.equal(repeat.added, 0)
    assert.equal(repeat.store.accounts.length, 1)
    assert.ok(Object.values(repeat.mergedIdMap).every(id => repeat.store.accounts.some(account => account.id === id)))
  })
})

test('verified saves reject conflicting identities at the same local ID and imports skip them', async () => withEmptyAccountStore(async () => {
  const identity = { domainId: 'local-id-domain', userId: 'original-user' }
  const first = await accounts.addBrowserAccount(grant({ ak: 'TEST_LOCAL_ID_ORIGINAL_AK' }), { identity, label: '原记录' })
  const conflicting = { id: first.account.id, ak: 'TEST_LOCAL_ID_OTHER_AK', sk: 'TEST_LOCAL_ID_OTHER_SK', identityKey: accounts.accountIdentityKey({ ...identity, userId: 'other-user' }) }
  const before = readFileSync(CREDENTIAL_PATH, 'utf8')
  await assert.rejects(accounts.addAccount(conflicting), /身份与原记录不一致/)
  assert.equal(readFileSync(CREDENTIAL_PATH, 'utf8'), before)
  const result = await accounts.addAccounts([conflicting])
  assert.equal(result.skipped, 1)
  assert.equal(result.added, 0)
  assert.equal(readFileSync(CREDENTIAL_PATH, 'utf8'), before)
}))

test('deduplication preserves an explicitly cleared canonical name and reports all removed aliases', async () => withEmptyAccountStore(async () => {
  const identity = { domainId: 'clear-label-domain', userId: 'clear-label-user' }
  const first = await accounts.addBrowserAccount(grant({ ak: 'TEST_CLEAR_LABEL_BROWSER_AK' }), { identity, label: '已清空的名称' })
  await accounts.renameAccount(first.account.id, '')
  const raw = rawStore()
  const aliases = ['1111111111111111', '2222222222222222']
  raw.accounts.push(...aliases.map((id, index) => ({ id, ak: `CLEAR_LABEL_ALIAS_${index}`, sk: 'TEST_CLEAR_LABEL_ALIAS_SK', identityKey: accounts.accountIdentityKey(identity), label: '不应恢复的旧名称', addedAt: 1 })))
  replaceRawStore(raw)
  const result = await accounts.addAccount({ ak: 'TEST_CLEAR_LABEL_PERMANENT_AK', sk: 'TEST_CLEAR_LABEL_PERMANENT_SK', identityKey: accounts.accountIdentityKey(identity), label: '也不能恢复的新名称' })
  assert.equal(result.account.id, first.account.id)
  assert.equal(result.account.label, undefined)
  assert.equal(result.account.addedAt, first.account.addedAt)
  assert.deepEqual(result.mergedIds.sort(), aliases.sort())
  assert.deepEqual(result.mergedIdMap, Object.fromEntries(aliases.map(id => [id, first.account.id])))
  assert.equal(accounts.readStore().accounts.length, 1)
}))

test('a pending browser refresh cannot overwrite a verified permanent conversion', async () => withEmptyAccountStore(async () => {
  const identity = { domainId: 'convert-race-domain', userId: 'convert-race-user' }
  const browser = await accounts.addBrowserAccount(grant({ ak: 'TEST_CONVERT_RACE_BROWSER_AK', expiration: new Date(Date.now() + 60_000).toISOString() }), { identity })
  let unblock!: () => void
  let started!: () => void
  const gate = new Promise<void>(resolve => { unblock = resolve })
  const requested = new Promise<void>(resolve => { started = resolve })
  const refreshing = resolveBrowserAccount(browser.account, { fetch: async () => {
    started(); await gate
    return new Response(JSON.stringify({ credentials: { access_key_id: 'CONVERT_RACE_LATE_AK', secret_access_key: 'CONVERT_RACE_LATE_SK', security_token: 'CONVERT_RACE_LATE_TOKEN', expiration: new Date(Date.now() + 3_600_000).toISOString() }, refresh_token: 'CONVERT_RACE_LATE_REFRESH' }))
  } })
  await requested
  const permanent = await accounts.addAccount({ ak: 'TEST_CONVERT_RACE_PERMANENT_AK', sk: 'TEST_CONVERT_RACE_PERMANENT_SK', identityKey: accounts.accountIdentityKey(identity) })
  unblock()
  await assert.rejects(refreshing)
  const saved = accounts.readStore().accounts[0]
  assert.equal(saved.id, browser.account.id)
  assert.equal(saved.id, permanent.account.id)
  assert.equal(saved.ak, 'TEST_CONVERT_RACE_PERMANENT_AK')
  assert.equal(saved.authType, undefined)
}))

test('durable aliases survive reload, collapse chains and reject cycles or unavailable destinations without writing on read', async () => withEmptyAccountStore(async () => {
  const identity = { domainId: 'alias-ledger-domain', userId: 'alias-ledger-user' }
  const first = await accounts.addBrowserAccount(grant({ ak: 'TEST_ALIAS_LEDGER_BROWSER_AK' }), { identity })
  const [oldestAlias, directAlias, missing, cycleA, cycleB] = ['3333333333333333', '4444444444444444', '5555555555555555', '6666666666666666', '7777777777777777']
  const raw = rawStore()
  raw.activeId = oldestAlias
  raw.accountAliases = { [oldestAlias]: directAlias, [directAlias]: first.account.id, [missing]: '8888888888888888',
    [cycleA]: cycleB, [cycleB]: cycleA, invalid: first.account.id, [first.account.id]: oldestAlias }
  replaceRawStore(raw)
  const before = readFileSync(CREDENTIAL_PATH, 'utf8')
  const read = accounts.readStore()
  assert.equal(read.activeId, first.account.id)
  assert.deepEqual(read.accountAliases, { [oldestAlias]: first.account.id, [directAlias]: first.account.id })
  assert.equal(readFileSync(CREDENTIAL_PATH, 'utf8'), before)
  const duplicateId = '9999999999999999'
  raw.accounts.push({ id: duplicateId, ak: 'TEST_ALIAS_LEDGER_PERMANENT_AK', sk: 'TEST_ALIAS_LEDGER_PERMANENT_SK', identityKey: accounts.accountIdentityKey(identity), label: '旧永久名称' })
  raw.accountAliases = { [oldestAlias]: directAlias, [directAlias]: duplicateId }
  raw.activeId = first.account.id
  replaceRawStore(raw)
  const merged = await accounts.addBrowserAccount(grant({ ak: 'ALIAS_LEDGER_NEW_BROWSER_AK' }), { identity })
  assert.deepEqual(merged.mergedIdMap, { [duplicateId]: first.account.id })
  assert.deepEqual(accounts.readStore().accountAliases, { [oldestAlias]: first.account.id, [directAlias]: first.account.id, [duplicateId]: first.account.id })
  const disk = JSON.parse(readFileSync(CREDENTIAL_PATH, 'utf8'))
  assert.deepEqual(disk.accountAliases, accounts.readStore().accountAliases)
  await accounts.removeAccount(first.account.id)
  assert.equal(accounts.readStore().accountAliases, undefined)
  assert.equal(JSON.parse(readFileSync(CREDENTIAL_PATH, 'utf8')).accountAliases, undefined)
}))
