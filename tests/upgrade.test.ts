/** One-time legacy import preserves upgrades while keeping both plugins independent. */
import assert from 'node:assert/strict'
import { afterAll, test } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, statSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const scratch = mkdtempSync(join(tmpdir(), 'dca-upgrade-'))
process.env.APPDATA = scratch
process.env.XDG_CONFIG_HOME = scratch
process.env.DSH_CONNECT_CODEARTS_LEGACY_CREDENTIAL = join(scratch, 'absent-pair.json')
process.env.DSH_CODEARTS_LEGACY_CONFIG_DIR = join(scratch, 'dsh-connect-codearts')
for (const key of ['CODEARTS_DOCK_AK', 'CODEARTS_DOCK_SK', 'CODEARTS_DOCK_SECURITY_TOKEN']) delete process.env[key]

const { CONFIG_DIR, CREDENTIAL_PATH, LEGACY_CONFIG_DIR, DATA_ISOLATION_PATH, configCandidates } = await import('../src/paths.ts')
const accounts = await import('../src/accounts.ts')
const preferences = await import('../src/preferences.ts')
const { readCheckinState } = await import('../src/checkin.ts')
const { readSavedCredentials, listCandidates, ENV_AK, ENV_SK, ENV_TOKEN } = await import('../src/credentials.ts')

const legacyAccount = { version: 2, accounts: [{ ak: 'TEST_LEGACY_AK', sk: 'TEST_LEGACY_SK', label: '旧账号' }] }
const legacyPreferences = {
  composerChip: false, refreshIntervalMs: 120000, dailyCheckinEnabled: true, accountAutoSwitchEnabled: true,
  enabledModelIds: ['kept-model'], modelOverrides: { 'kept-model': { images: true } },
}
const legacyCheckin = { accounts: { oldaccount: { 34: { day: '2026-11-23', claimed: true, at: 1795400000000 } } } }
mkdirSync(LEGACY_CONFIG_DIR, { recursive: true })
for (const [name, value] of Object.entries({ 'credentials.json': legacyAccount, 'preferences.json': legacyPreferences, 'checkin-state.json': legacyCheckin })) {
  writeFileSync(join(LEGACY_CONFIG_DIR, name), JSON.stringify(value))
}
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf8'))

test('the first read snapshots legacy files into the independent Dock directory', () => {
  assert.ok(CONFIG_DIR.endsWith('dsh-codearts-dock'))
  assert.ok(!existsSync(CONFIG_DIR), 'imports alone do not write configuration')
  assert.deepEqual(configCandidates('preferences.json'), [join(CONFIG_DIR, 'preferences.json')])
  assert.deepEqual(readJson(DATA_ISOLATION_PATH), { version: 1, provider: 'codearts-dock' })
  const located = accounts.locateStore()
  assert.equal(located.path, CREDENTIAL_PATH, 'requests use a private copy, never a mutable legacy file')
  assert.equal(located.store.accounts[0].ak, legacyAccount.accounts[0].ak)
  assert.equal(located.store.accounts[0].label, '旧账号')
  assert.equal(located.store.activeId, located.store.accounts[0].id)
  for (const name of ['credentials.json', 'preferences.json', 'checkin-state.json', 'data-isolation-v1.json']) {
    assert.equal(statSync(join(CONFIG_DIR, name)).mode & 0o777, 0o600)
  }
})

test('model choices and claim history migrate, while imported automatic jobs need a new opt-in', () => {
  const saved = preferences.readPreferences()
  assert.deepEqual(saved.enabledModelIds, ['kept-model'])
  assert.deepEqual(saved.modelOverrides, { 'kept-model': { images: true } })
  assert.equal(saved.composerChip, false)
  assert.equal(saved.refreshIntervalMs, 120000)
  assert.equal(saved.dailyCheckinEnabled, false)
  assert.equal(saved.accountAutoSwitchEnabled, false)
  assert.equal(readCheckinState().accounts.oldaccount['34'].claimed, true)
  assert.deepEqual(readJson(join(LEGACY_CONFIG_DIR, 'preferences.json')), legacyPreferences, 'the source is untouched')
})

test('subsequent original-plugin account, selection, and check-in changes cannot affect Dock', () => {
  writeFileSync(join(LEGACY_CONFIG_DIR, 'credentials.json'), JSON.stringify({ ak: 'TEST_OTHER_PLUGIN_AK', sk: 'TEST_OTHER_PLUGIN_SK' }))
  writeFileSync(join(LEGACY_CONFIG_DIR, 'preferences.json'), JSON.stringify({ ...legacyPreferences, enabledModelIds: ['other-plugin-model'], refreshIntervalMs: 60000 }))
  writeFileSync(join(LEGACY_CONFIG_DIR, 'checkin-state.json'), JSON.stringify({ accounts: {} }))
  assert.equal(accounts.readStore().accounts[0].ak, 'TEST_LEGACY_AK')
  assert.equal(readSavedCredentials()?.ak, 'TEST_LEGACY_AK')
  assert.deepEqual(preferences.readPreferences().enabledModelIds, ['kept-model'])
  assert.equal(preferences.readPreferences().refreshIntervalMs, 120000)
  assert.equal(readCheckinState().accounts.oldaccount['34'].claimed, true)
  for (const name of ['credentials.json', 'preferences.json', 'checkin-state.json']) {
    const path = join(LEGACY_CONFIG_DIR, name)
    const source = readFileSync(path, 'utf8')
    try {
      rmSync(path)
      assert.equal(accounts.readStore().accounts[0].ak, 'TEST_LEGACY_AK')
      assert.deepEqual(preferences.readPreferences().enabledModelIds, ['kept-model'])
      assert.equal(readCheckinState().accounts.oldaccount['34'].claimed, true)
    } finally { writeFileSync(path, source) }
  }
})

test('Dock saves and account clearing never write back to the original plugin', async () => {
  const legacyFiles = Object.fromEntries(['credentials.json', 'preferences.json', 'checkin-state.json'].map(name => [name, readFileSync(join(LEGACY_CONFIG_DIR, name), 'utf8')]))
  await preferences.persistPreferences({ refreshIntervalMs: 600000, dailyCheckinEnabled: true })
  await accounts.addAccount({ ak: 'TEST_DOCK_ONLY_AK', sk: 'TEST_DOCK_ONLY_SK' })
  assert.equal(accounts.readStore().accounts.length, 2)
  await accounts.clearAccounts()
  assert.deepEqual(accounts.readStore(), accounts.emptyStore())
  assert.equal(readSavedCredentials(), null)
  assert.equal(preferences.readPreferences().dailyCheckinEnabled, true, 'Dock can opt into its own scheduler')
  for (const [name, content] of Object.entries(legacyFiles)) assert.equal(readFileSync(join(LEGACY_CONFIG_DIR, name), 'utf8'), content)
})

test('corrupt or deleted current files never revive legacy credentials or scheduling preferences', () => {
  writeFileSync(CREDENTIAL_PATH, '{ not json')
  writeFileSync(join(CONFIG_DIR, 'preferences.json'), '{ not json')
  rmSync(join(CONFIG_DIR, 'checkin-state.json'))
  assert.throws(() => accounts.readStore(), /文件损坏/)
  assert.equal(accounts.locateStore().status, 'corrupt')
  assert.equal(readSavedCredentials(), null)
  assert.deepEqual(preferences.readPreferences(), {})
  assert.deepEqual(readCheckinState(), { accounts: {}, readFailures: {} })
  const result = spawnSync(process.execPath, ['--import', 'tsx/esm', '--input-type=module', '-e', `
    const { locateStore } = await import('./src/accounts.ts');
    const { readPreferences } = await import('./src/preferences.ts');
    const { readCheckinState } = await import('./src/checkin.ts');
    console.log(JSON.stringify({ status: locateStore().status, preferences: readPreferences(), checkin: readCheckinState() }));
  `], { cwd: process.cwd(), env: process.env, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout.trim()), { status: 'corrupt', preferences: {}, checkin: { accounts: {}, readFailures: {} } }, 'the boundary survives a process restart')
})

test('environment credentials use the Dock namespace exclusively', () => {
  assert.deepEqual([ENV_AK, ENV_SK, ENV_TOKEN], ['CODEARTS_DOCK_AK', 'CODEARTS_DOCK_SK', 'CODEARTS_DOCK_SECURITY_TOKEN'])
  const names = ['CODEARTS_AK', 'CODEARTS_SK', 'CODEARTS_SECURITY_TOKEN', ENV_AK, ENV_SK, ENV_TOKEN]
  const original = new Map(names.map(name => [name, process.env[name]]))
  try {
    process.env.CODEARTS_AK = 'TEST_ORIGINAL_PLUGIN_AK'
    process.env.CODEARTS_SK = 'TEST_ORIGINAL_PLUGIN_SK'
    process.env.CODEARTS_SECURITY_TOKEN = 'TEST_ORIGINAL_PLUGIN_TOKEN'
    assert.deepEqual(listCandidates('env'), [], 'the original plugin cannot override Dock selection')
    process.env[ENV_AK] = 'TEST_DOCK_ENV_AK'
    process.env[ENV_SK] = 'TEST_DOCK_ENV_SK'
    process.env[ENV_TOKEN] = 'TEST_DOCK_ENV_TOKEN'
    assert.equal(listCandidates('env')[0].key.ak, 'TEST_DOCK_ENV_AK')
  } finally {
    for (const [name, value] of original) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
})

test('an existing Dock file wins during an interrupted import, and absent legacy data is frozen empty', () => {
  const nested = mkdtempSync(join(scratch, 'existing-'))
  const current = join(nested, 'dsh-codearts-dock')
  const legacy = join(nested, 'dsh-connect-codearts')
  mkdirSync(current)
  mkdirSync(legacy)
  const existing = { dailyCheckinEnabled: true, accountAutoSwitchEnabled: true, enabledModelIds: ['dock-model'] }
  writeFileSync(join(current, 'preferences.json'), JSON.stringify(existing))
  writeFileSync(join(legacy, 'preferences.json'), JSON.stringify(legacyPreferences))
  const result = spawnSync(process.execPath, ['--import', 'tsx/esm', '--input-type=module', '-e', `
    const { readStore } = await import('./src/accounts.ts');
    const { readPreferences } = await import('./src/preferences.ts');
    const { readCheckinState } = await import('./src/checkin.ts');
    const { writeFileSync } = await import('node:fs');
    console.log(JSON.stringify({ preferences: readPreferences(), count: readStore().accounts.length }));
    writeFileSync(process.env.DSH_CODEARTS_LEGACY_CONFIG_DIR + '/credentials.json', JSON.stringify({ ak: 'TEST_LATER_AK', sk: 'TEST_LATER_SK' }));
    writeFileSync(process.env.DSH_CODEARTS_LEGACY_CONFIG_DIR + '/checkin-state.json', JSON.stringify({ accounts: { later: { 34: { day: '2026-11-23', claimed: true, at: 1 } } } }));
    console.log(JSON.stringify({ count: readStore().accounts.length, checkin: readCheckinState() }));
  `], { cwd: process.cwd(), env: { ...process.env, APPDATA: nested, DSH_CODEARTS_LEGACY_CONFIG_DIR: legacy }, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  const lines = result.stdout.trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(lines[0], { preferences: existing, count: 0 }, 'current Dock preferences, including opt-ins, survive')
  assert.deepEqual(lines[1], { count: 0, checkin: { accounts: {}, readFailures: {} } }, 'later original-plugin additions remain isolated')
})

test('a corrupt legacy credential blocks automatic migration until explicitly repaired', () => {
  const nested = mkdtempSync(join(scratch, 'single-pair-'))
  const legacy = join(nested, 'legacy')
  const pair = join(nested, 'legacy-pair.json')
  mkdirSync(legacy)
  writeFileSync(join(legacy, 'credentials.json'), '{ invalid json')
  const source = JSON.stringify({ accessKeyId: 'TEST_OLD_SINGLE_PAIR_AK', secretAccessKey: 'TEST_OLD_SINGLE_PAIR_SK' })
  writeFileSync(pair, source)
  const result = spawnSync(process.execPath, ['--import', 'tsx/esm', '--input-type=module', '-e', `
    const { locateStore, addAccount } = await import('./src/accounts.ts');
    const { DATA_ISOLATION_PATH, CREDENTIAL_PATH } = await import('./src/paths.ts');
    const { existsSync } = await import('node:fs');
    let blocked = false;
    try { await addAccount({ ak: 'TEST_REPLACEMENT_AK', sk: 'TEST_REPLACEMENT_SK' }); } catch { blocked = true; }
    console.log(JSON.stringify({ status: locateStore().status, blocked, completed: existsSync(DATA_ISOLATION_PATH), saved: existsSync(CREDENTIAL_PATH) }));
  `], { cwd: process.cwd(), env: { ...process.env, APPDATA: nested, DSH_CODEARTS_LEGACY_CONFIG_DIR: legacy, DSH_CONNECT_CODEARTS_LEGACY_CREDENTIAL: pair }, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout.trim()), { status: 'corrupt', blocked: true, completed: false, saved: false })
  assert.equal(readFileSync(join(legacy, 'credentials.json'), 'utf8'), '{ invalid json')
  assert.equal(readFileSync(pair, 'utf8'), source)
})

test.each([
  {},
  { version: 999, accounts: [] },
  { version: 2, accounts: [{ ak: 'TEST_BROKEN_AK' }] },
  { ak: 'TEST_TEMP_AK', sk: 'TEST_TEMP_SK', expiresAt: '2026-10-01T00:00:00Z' },
  { ak: 'TEST_TEMP_AK', sk: 'TEST_TEMP_SK', authType: 'browser', securityToken: 'TEST_TOKEN\n',
    expiresAt: '2026-10-01T00:00:00Z', browserAuth: { clientId: 'test', authorizationMethod: 'ticket' } },
  { version: 2, accounts: [], activeId: 'missing-account' },
])('a schema-invalid legacy credential %j does not mask the later valid credential source', (invalidDocument) => {
  const nested = mkdtempSync(join(scratch, 'invalid-schema-import-'))
  const legacy = join(nested, 'legacy')
  const pair = join(nested, 'legacy-pair.json')
  mkdirSync(legacy)
  const invalid = JSON.stringify(invalidDocument)
  const source = JSON.stringify({ accessKeyId: 'TEST_FALLBACK_AK', secretAccessKey: 'TEST_FALLBACK_SK' })
  writeFileSync(join(legacy, 'credentials.json'), invalid)
  writeFileSync(pair, source)
  const result = spawnSync(process.execPath, ['--import', 'tsx/esm', '--input-type=module', '-e', `
    const { readStore } = await import('./src/accounts.ts');
    const { DATA_ISOLATION_PATH, CREDENTIAL_PATH } = await import('./src/paths.ts');
    const { existsSync } = await import('node:fs');
    const store = readStore();
    console.log(JSON.stringify({ ak: store.accounts[0]?.ak, completed: existsSync(DATA_ISOLATION_PATH), saved: existsSync(CREDENTIAL_PATH) }));
  `], { cwd: process.cwd(), env: { ...process.env, APPDATA: nested, DSH_CODEARTS_LEGACY_CONFIG_DIR: legacy, DSH_CONNECT_CODEARTS_LEGACY_CREDENTIAL: pair }, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout.trim()), { ak: 'TEST_FALLBACK_AK', completed: true, saved: true })
  assert.equal(readFileSync(join(legacy, 'credentials.json'), 'utf8'), invalid, 'the invalid source remains untouched')
  assert.equal(readFileSync(pair, 'utf8'), source, 'the chosen source remains untouched')
})

test('schema-invalid legacy credentials remain recoverable when no valid source exists', () => {
  const nested = mkdtempSync(join(scratch, 'invalid-schema-only-'))
  const legacy = join(nested, 'legacy')
  const pair = join(nested, 'missing-pair.json')
  mkdirSync(legacy)
  const source = JSON.stringify({ version: 999, accounts: [] })
  writeFileSync(join(legacy, 'credentials.json'), source)
  const result = spawnSync(process.execPath, ['--import', 'tsx/esm', '--input-type=module', '-e', `
    const { locateStore, addAccount } = await import('./src/accounts.ts');
    const { DATA_ISOLATION_PATH, CREDENTIAL_PATH } = await import('./src/paths.ts');
    const { existsSync } = await import('node:fs');
    let blocked = false;
    try { await addAccount({ ak: 'TEST_REPLACEMENT_AK', sk: 'TEST_REPLACEMENT_SK' }); } catch { blocked = true; }
    console.log(JSON.stringify({ status: locateStore().status, blocked, completed: existsSync(DATA_ISOLATION_PATH), saved: existsSync(CREDENTIAL_PATH) }));
  `], { cwd: process.cwd(), env: { ...process.env, APPDATA: nested, DSH_CODEARTS_LEGACY_CONFIG_DIR: legacy, DSH_CONNECT_CODEARTS_LEGACY_CREDENTIAL: pair }, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout.trim()), { status: 'corrupt', blocked: true, completed: false, saved: false })
  assert.equal(readFileSync(join(legacy, 'credentials.json'), 'utf8'), source)
})

test('a legacy I/O failure cannot mark the import complete or permanently hide its data', () => {
  const nested = mkdtempSync(join(scratch, 'retry-import-'))
  const legacy = join(nested, 'legacy')
  mkdirSync(join(legacy, 'credentials.json'), { recursive: true })
  const result = spawnSync(process.execPath, ['--import', 'tsx/esm', '--input-type=module', '-e', `
    const { initializeDataIsolation, DATA_ISOLATION_PATH } = await import('./src/paths.ts');
    const { readStore } = await import('./src/accounts.ts');
    const { existsSync, rmSync, writeFileSync } = await import('node:fs');
    let failed = false;
    try { initializeDataIsolation(); } catch { failed = true; }
    console.log(JSON.stringify({ failed, completed: existsSync(DATA_ISOLATION_PATH) }));
    rmSync(process.env.DSH_CODEARTS_LEGACY_CONFIG_DIR + '/credentials.json', { recursive: true });
    writeFileSync(process.env.DSH_CODEARTS_LEGACY_CONFIG_DIR + '/credentials.json', JSON.stringify({ ak: 'TEST_RECOVERED_IMPORT_AK', sk: 'TEST_RECOVERED_IMPORT_SK' }));
    console.log(JSON.stringify({ ak: readStore().accounts[0]?.ak, completed: existsSync(DATA_ISOLATION_PATH) }));
  `], { cwd: process.cwd(), env: { ...process.env, APPDATA: nested, DSH_CODEARTS_LEGACY_CONFIG_DIR: legacy }, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  const lines = result.stdout.trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(lines[0], { failed: true, completed: false })
  assert.deepEqual(lines[1], { ak: 'TEST_RECOVERED_IMPORT_AK', completed: true })
})

test.each(['credentials.json', 'preferences.json', 'checkin-state.json'])('an unreadable legacy %s does not block independent Dock documents', (failedDocument) => {
  const nested = mkdtempSync(join(scratch, 'partial-import-'))
  const legacy = join(nested, 'legacy')
  const documents = { 'credentials.json': legacyAccount, 'preferences.json': legacyPreferences, 'checkin-state.json': legacyCheckin }
  mkdirSync(legacy)
  for (const [name, value] of Object.entries(documents)) {
    const path = join(legacy, name)
    if (name === failedDocument) mkdirSync(path)
    else writeFileSync(path, JSON.stringify(value))
  }
  const result = spawnSync(process.execPath, ['--import', 'tsx/esm', '--input-type=module', '-e', `
    const { readStore } = await import('./src/accounts.ts');
    const { readPreferences } = await import('./src/preferences.ts');
    const { readCheckinState } = await import('./src/checkin.ts');
    const { DATA_ISOLATION_PATH } = await import('./src/paths.ts');
    const { existsSync, rmSync, writeFileSync } = await import('node:fs');
    const readers = {
      'credentials.json': () => readStore().accounts[0]?.ak,
      'preferences.json': () => readPreferences().enabledModelIds,
      'checkin-state.json': () => readCheckinState().accounts.oldaccount?.['34']?.claimed,
    };
    const failed = process.env.FAILED_DOCUMENT;
    const readable = Object.fromEntries(Object.entries(readers).filter(([name]) => name !== failed).map(([name, read]) => [name, read()]));
    let blocked = false;
    try { readers[failed](); } catch { blocked = true; }
    console.log(JSON.stringify({ readable, blocked, completed: existsSync(DATA_ISOLATION_PATH) }));
    const source = process.env.DSH_CODEARTS_LEGACY_CONFIG_DIR + '/' + failed;
    rmSync(source, { recursive: true });
    writeFileSync(source, process.env.FAILED_IMPORT_CONTENT);
    console.log(JSON.stringify({ recovered: readers[failed](), completed: existsSync(DATA_ISOLATION_PATH) }));
  `], { cwd: process.cwd(), env: { ...process.env, APPDATA: nested, DSH_CODEARTS_LEGACY_CONFIG_DIR: legacy,
    FAILED_DOCUMENT: failedDocument, FAILED_IMPORT_CONTENT: JSON.stringify(documents[failedDocument]) }, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  const expected = { 'credentials.json': 'TEST_LEGACY_AK', 'preferences.json': ['kept-model'], 'checkin-state.json': true }
  const lines = result.stdout.trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(lines[0], {
    readable: Object.fromEntries(Object.entries(expected).filter(([name]) => name !== failedDocument)),
    blocked: true, completed: false,
  })
  assert.deepEqual(lines[1], { recovered: expected[failedDocument], completed: true })
})

test('an unrelated legacy failure preserves startup with current Dock accounts and environment credentials', () => {
  const nested = mkdtempSync(join(scratch, 'startup-import-'))
  const current = join(nested, 'dsh-codearts-dock')
  const legacy = join(nested, 'legacy')
  mkdirSync(current)
  mkdirSync(join(legacy, 'checkin-state.json'), { recursive: true })
  writeFileSync(join(current, 'credentials.json'), JSON.stringify({ ak: 'TEST_EXISTING_AK', sk: 'TEST_EXISTING_SK' }))
  writeFileSync(join(current, 'preferences.json'), JSON.stringify({ dailyCheckinEnabled: false, accountAutoSwitchEnabled: false }))
  const result = spawnSync(process.execPath, ['--import', 'tsx/esm', '--input-type=module', '-e', `
    const { apply } = await import('./src/index.ts');
    const { readStore } = await import('./src/accounts.ts');
    const { CredentialProvider } = await import('./src/credentials.ts');
    const { DATA_ISOLATION_PATH } = await import('./src/paths.ts');
    const { existsSync } = await import('node:fs');
    let adapters = 0;
    const cleanups = [];
    globalThis.fetch = async () => { throw new Error('Offline startup test'); };
    apply({
      effect(fn) { const dispose = fn(); if (typeof dispose === 'function') cleanups.push(dispose); },
      get() {}, emit() {}, inject() {},
      llm: {
        registerAdapter() { adapters++; return () => {}; },
        registerConfigurableProviders() { return () => {}; },
        registerModelDiscovery() { return () => {}; },
      },
    });
    const credentials = new CredentialProvider();
    try {
      const resolved = await credentials.resolve();
      console.log(JSON.stringify({ adapters, ak: readStore().accounts[0]?.ak, source: resolved.source, completed: existsSync(DATA_ISOLATION_PATH) }));
    } finally {
      credentials.dispose();
      for (const cleanup of cleanups.reverse()) await cleanup();
    }
  `], { cwd: process.cwd(), env: { ...process.env, APPDATA: nested, DSH_CODEARTS_LEGACY_CONFIG_DIR: legacy,
    CODEARTS_DOCK_AK: 'TEST_DOCK_ENV_AK', CODEARTS_DOCK_SK: 'TEST_DOCK_ENV_SK', CODEARTS_DOCK_SECURITY_TOKEN: 'TEST_DOCK_ENV_TOKEN' }, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout.trim().split('\n').find(line => line.startsWith('{'))!), {
    adapters: 1, ak: 'TEST_EXISTING_AK', source: 'env', completed: false,
  })
})
