/** Regression coverage for boundary inputs that previously corrupted state or became invalid metadata. */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, test, vi } from 'vitest'

const scratch = mkdtempSync(join(tmpdir(), 'dca-boundary-hardening-'))
process.env.APPDATA = scratch
process.env.DSH_CODEARTS_LEGACY_CONFIG_DIR = join(scratch, 'legacy')
process.env.DSH_CONNECT_CODEARTS_LEGACY_CREDENTIAL = join(scratch, 'legacy.json')
delete process.env.CODEARTS_DOCK_AK
delete process.env.CODEARTS_DOCK_SK
delete process.env.CODEARTS_DOCK_SECURITY_TOKEN

const accounts = await import('../src/accounts.ts')
const { parseIdentity } = await import('../src/account.ts')
const { accountHealth } = await import('../src/health.ts')
const { FEATURE_DEFAULTS, InputError, portablePreferences, validateSelection } = await import('../src/preferences.ts')
const { activateAccountWithPreferences, applyPreferences } = await import('../src/features.ts')
const { normalizeEffort } = await import('../src/reasoning.ts')

afterAll(async () => {
  await accounts.clearAccounts()
  rmSync(scratch, { recursive: true, force: true })
})

test('a non-finite addedAt from JSON import cannot poison the account store', async () => {
  const parsed = accounts.parseImport('{"ak":"TEST_FINITE_AK","sk":"TEST_FINITE_SK","addedAt":1e400}')
  assert.equal(parsed.accounts.length, 1)
  assert.equal(parsed.accounts[0].addedAt, undefined)
  await accounts.addAccounts(parsed.accounts)
  assert.equal(accounts.locateStore().status, 'valid')
  assert.equal(accounts.locateStore().store.accounts.length, 1)
  await accounts.clearAccounts()
})

test('malformed identity fields in a security token never become non-string metadata', async () => {
  const token = Buffer.from(JSON.stringify({ user: { id: 7, domain: { id: {}, name: 123 } } })).toString('base64')
  const identity = parseIdentity(token)
  assert.equal(identity.accountName, undefined)
  assert.equal(identity.domainId, undefined)
  assert.equal(identity.userId, undefined)
  const added = await accounts.addAccount({ ak: 'TEST_IDENTITY_AK', sk: 'TEST_IDENTITY_SK' })
  assert.equal(await accounts.rememberAccountName(added.account.id, 123 as unknown as string), false)
  assert.equal(accounts.locateStore().status, 'valid')
})

test('lower-case and zero-valued error facts are classified without falling through', () => {
  assert.equal(accountHealth({ error: { code: 'rate_limited' } }).state, 'rate_limited')
  assert.equal(accountHealth({ error: { status: 0, statusCode: 401 } }).state, 'credentials')
  assert.equal(accountHealth({ error: { status: '', statusCode: 403 } }).state, 'credentials')
  assert.equal(accountHealth({ error: { status: '0', statusCode: 401 } }).state, 'credentials')
})

test('defaultStrength overrides accept only the values the normalizer can apply', () => {
  for (const defaultStrength of [' high ', 'high\n', 'x'.repeat(49), '', 1]) {
    assert.throws(() => validateSelection({ enabledModelIds: null, modelOverrides: { m: { defaultStrength } } }), InputError)
  }
  const normalized = validateSelection({ enabledModelIds: null, modelOverrides: { m: { defaultStrength: 'none' } } }) as { modelOverrides: Record<string, { defaultStrength?: string }> }
  assert.equal(normalized.modelOverrides.m.defaultStrength, 'off')
})

test('effort normalization is case-insensitive for none/off without changing custom level ids', () => {
  assert.equal(normalizeEffort('NONE'), 'off')
  assert.equal(normalizeEffort('OFF'), 'off')
  assert.equal(normalizeEffort('Turbo'), 'Turbo')
})

test('portable preferences use the same invalid-interval fallback as startup normalization', () => {
  const invalid = portablePreferences({ ...FEATURE_DEFAULTS, refreshIntervalMs: -1 }) as { refreshIntervalMs?: number }
  const valid = portablePreferences({ ...FEATURE_DEFAULTS, refreshIntervalMs: 75000 }) as { refreshIntervalMs?: number }
  assert.equal(invalid.refreshIntervalMs, 300000)
  assert.equal(valid.refreshIntervalMs, 75000)
})

test('undoing an account switch clears the returned account cooldown', async () => {
  await accounts.clearAccounts()
  const first = await accounts.addAccount({ ak: 'TEST_UNDO_AK_A', sk: 'TEST_UNDO_SK_A' })
  const second = await accounts.addAccount({ ak: 'TEST_UNDO_AK_B', sk: 'TEST_UNDO_SK_B' })
  const settings = { ...FEATURE_DEFAULTS, accountAutoSwitchEnabled: true, accountPoolIds: [first.account.id, second.account.id] }
  const cleared: string[] = []
  const deps = {
    settings, signal: new AbortController().signal,
    accountPool: { clear: (id?: string) => { if (id) cleared.push(id) } },
    ctx: { emit() {} },
  }
  const switched = await activateAccountWithPreferences(deps, { id: second.account.id }, () => false)
  assert.ok(switched.undoToken)
  cleared.length = 0
  await activateAccountWithPreferences(deps, { undoToken: switched.undoToken }, () => false)
  assert.deepEqual(cleared, [first.account.id])
  await accounts.clearAccounts()
})

test('a long-lived credential caps its renewal timer instead of overflowing to a 1ms spin', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  try {
    vi.setSystemTime(Date.UTC(2026, 0, 1))
    await accounts.clearAccounts()
    await accounts.addBrowserAccount({
      ak: 'TEST_LONG_AK', sk: 'TEST_LONG_SK', securityToken: 'TEST_LONG_TOKEN',
      expiration: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
      clientId: 'dsh-codearts-dock', authorizationMethod: 'ticket',
    }, { identity: { domainId: 'TEST_LONG_DOMAIN', userId: 'TEST_LONG_USER' } })
    const { CredentialProvider } = await import('../src/credentials.ts')
    const provider = new CredentialProvider()
    await provider.resolve()
    assert.equal(vi.getTimerCount(), 1, 'a long-lived credential has one renewal timer')
    await vi.advanceTimersByTimeAsync(2147483647)
    assert.equal(vi.getTimerCount(), 1, 'the capped timer fires, re-resolves and re-arms')
    await vi.advanceTimersByTimeAsync(5 * 24 * 60 * 60 * 1000)
    assert.equal(vi.getTimerCount(), 1, 'the remaining wait is still governed by a timer')
    provider.dispose()
  } finally {
    vi.useRealTimers()
    await accounts.clearAccounts()
  }
})

test('a preference already committed by its last isCurrent check is not reported stale', async () => {
  const settings = { ...FEATURE_DEFAULTS, composerChip: true, modelSelectionScope: null, modelSelectionScopes: {}, enabledModelIds: null, modelOverrides: {} }
  let checks = 0
  const deps = {
    settings,
    signal: new AbortController().signal,
    isCurrent: () => ++checks <= 3,
    ctx: { emit() {} },
  }
  const result = await applyPreferences(deps, { composerChip: false })
  assert.equal(result.ok, true)
  assert.equal(result.stale, undefined)
  assert.equal(settings.composerChip, false)
  assert.equal(checks, 3)
})
