/** Malformed imports and serialized clearing stay inside an isolated profile. */
import assert from 'node:assert/strict'
import { afterAll, test, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

vi.mock('node:os', async original => ({ ...await original<typeof import('node:os')>(), homedir: () => process.env.APPDATA! }))
const scratch = mkdtempSync(join(tmpdir(), 'dca-account-boundaries-'))
process.env.APPDATA = scratch
process.env.DSH_CODEARTS_LEGACY_CONFIG_DIR = join(scratch, 'legacy')
process.env.DSH_CONNECT_CODEARTS_LEGACY_CREDENTIAL = join(scratch, 'legacy.json')
const accounts = await import('../src/accounts.ts')
const { clearCredentials, readSavedCredentials } = await import('../src/credentials.ts')
const { CREDENTIAL_PATH, LEGACY_CONFIG_CREDENTIAL_PATH } = await import('../src/paths.ts')
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

test('account inputs reject non-string credentials and embedded control characters', () => {
  for (const entry of [{ ak: {}, sk: 'test-secret' }, { ak: true, sk: 123 }, { ak: 'TEST_AK', sk: 'TEST_line\nsecret' }]) {
    assert.equal(accounts.normaliseStore(entry).accounts.length, 0)
  }
  assert.equal(accounts.normaliseStore({ ak: ' TEST_AK ', sk: ' test-secret ' }).accounts[0]?.ak, 'TEST_AK')
})

test('broken JSON and unclosed CSV quotes cannot produce fabricated credential pairs', () => {
  assert.deepEqual(accounts.parseImport('{"ak":"TEST_AK", "sk":"test-secret"'), { accounts: [], skipped: 1 })
  assert.deepEqual(accounts.parseImport('TEST_AK,"test-secret'), { accounts: [], skipped: 1 })
  const parsed = accounts.parseImport(JSON.stringify({ accounts: [{ ak: 'TEST_AK', sk: 'test-secret' }, null, { ak: {}, sk: 'bad' }] }))
  assert.equal(parsed.accounts.length, 1)
  assert.equal(parsed.skipped, 2)
})

test('clearing is serialized with account writes and cannot revive legacy credentials', async () => {
  mkdirSync(dirname(LEGACY_CONFIG_CREDENTIAL_PATH), { recursive: true })
  const legacy = JSON.stringify({ ak: 'TEST_LEGACY_AK', sk: 'test-legacy-secret' })
  writeFileSync(LEGACY_CONFIG_CREDENTIAL_PATH, legacy)
  assert.equal(accounts.readStore().accounts.length, 1)
  assert.equal(readSavedCredentials()?.ak, 'TEST_LEGACY_AK')
  const add = accounts.addAccount({ ak: 'TEST_NEW_AK', sk: 'test-new-secret' })
  const clear = clearCredentials()
  await Promise.all([add, clear])
  assert.deepEqual(accounts.readStore(), accounts.emptyStore())
  assert.equal(readSavedCredentials(), null, 'the empty current document shadows older credential files')
  assert.deepEqual(JSON.parse(readFileSync(CREDENTIAL_PATH, 'utf8')), accounts.emptyStore())
  assert.equal(readFileSync(LEGACY_CONFIG_CREDENTIAL_PATH, 'utf8'), legacy, 'migration sources remain read-only')
  await Promise.all([clearCredentials(), accounts.addAccount({ ak: 'TEST_AFTER_CLEAR_AK', sk: 'test-after-clear-secret' })])
  assert.deepEqual(accounts.readStore().accounts.map(account => account.ak), ['TEST_AFTER_CLEAR_AK'])
})

test('cancelling an identity check does not cancel another caller sharing browser renewal', async () => {
  const { createDpopKey } = await import('../src/browser-auth.ts')
  const { resolveBrowserAccount } = await import('../src/browser-credentials.ts')
  const { resolveExistingAccountIdentities } = await import('../src/account-identity.ts')
  await clearCredentials()
  const browser = (await accounts.addBrowserAccount({
    ak: 'TEST_SHARED_BROWSER_AK', sk: 'TEST_SHARED_BROWSER_SK', securityToken: 'TEST_SHARED_BROWSER_TOKEN',
    expiration: new Date(Date.now() + 60_000).toISOString(), clientId: 'dsh-codearts-dock', authorizationMethod: 'code',
    refreshToken: 'TEST_SHARED_REFRESH', privateKeyPem: createDpopKey().export({ type: 'pkcs8', format: 'pem' }).toString(),
  }, { identity: { domainId: 'TEST_SHARED_DOMAIN', userId: 'TEST_SHARED_USER' } })).account
  delete browser.identityKey
  writeFileSync(CREDENTIAL_PATH, JSON.stringify({ version: 2, activeId: browser.id, accounts: [browser] }))
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let calls = 0
  const fetcher: typeof fetch = async (_url, init) => {
    calls++
    const signal = init?.signal
    await new Promise<void>((resolve, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
      void gate.then(resolve)
    })
    return new Response(JSON.stringify({ credentials: { access_key_id: 'TEST_SHARED_RENEWED_AK', secret_access_key: 'TEST_SHARED_RENEWED_SK', security_token: 'TEST_SHARED_RENEWED_TOKEN', expiration: new Date(Date.now() + 3_600_000).toISOString() }, refresh_token: 'TEST_SHARED_ROTATED_REFRESH' }))
  }
  const controller = new AbortController()
  const identity = resolveExistingAccountIdentities([], { signal: controller.signal, fetch: fetcher })
  const cancelled = assert.rejects(identity, { name: 'AbortError' })
  const waiting = resolveBrowserAccount(browser, { fetch: fetcher })
  controller.abort()
  await cancelled
  release()
  assert.equal((await waiting).ak, 'TEST_SHARED_RENEWED_AK')
  assert.equal(calls, 1)
})
