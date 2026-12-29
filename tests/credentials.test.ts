/** Offline manual credential selection, caching, and concurrent switch coverage. */
import assert from 'node:assert/strict'
import { afterAll, afterEach, beforeEach, test, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { spawnSync } from 'node:child_process'

// Reading fallback sign-in state must stay inside this test's scratch home.
vi.mock('node:os', async (original) => ({
  ...await original<typeof import('node:os')>(),
  homedir: () => process.env.APPDATA!,
}))
vi.mock('node:fs', async original => {
  const actual = await original<typeof import('node:fs')>()
  return { ...actual, readFileSync: vi.fn(actual.readFileSync) }
})

const scratch = mkdtempSync(join(tmpdir(), 'dca-credentials-'))
process.env.APPDATA = scratch
process.env.DSH_CODEARTS_LEGACY_CONFIG_DIR = join(scratch, 'old')
process.env.DSH_CONNECT_CODEARTS_LEGACY_CREDENTIAL = join(scratch, 'legacy.json')
const { CredentialProvider, listCandidates, readCodeArtsSignIn, CREDENTIAL_PATH, ENV_AK, ENV_SK, ENV_TOKEN } = await import('../src/credentials.ts')
const { addAccount, readStore, removeAccount, setActiveAccount } = await import('../src/accounts.ts')
const originalFetch = globalThis.fetch
const originalEnv = new Map([ENV_AK, ENV_SK, ENV_TOKEN].map((key) => [key, process.env[key]]))
const a = (await addAccount({ ak: 'CREDENTIAL_TEST_A', sk: 'test-secret-a', label: 'A' })).account
const b = (await addAccount({ ak: 'CREDENTIAL_TEST_B', sk: 'test-secret-b', label: 'B' })).account
const providers: InstanceType<typeof CredentialProvider>[] = []
const iamKeys: string[] = []
const temporary = (ak: string) => new Response(JSON.stringify({ credential: {
  access: `TEMP_${ak}`, secret: 'test-temp-secret', securitytoken: `TOKEN_${ak}`,
  expires_at: new Date(Date.now() + 3_600_000).toISOString(),
} }), { status: 200 })
const accessKey = (init?: RequestInit) => new Headers(init?.headers).get('authorization')?.match(/Access=([^,]+),/)?.[1] ?? ''
const provider = () => {
  const instance = new CredentialProvider()
  providers.push(instance)
  return instance
}
const saveBorrowedSignIn = () => {
  const stateDir = join(scratch, 'codearts-agent', 'User', 'globalStorage')
  mkdirSync(stateDir, { recursive: true })
  const database = new DatabaseSync(join(stateDir, 'state.vscdb'))
  try {
    database.exec('CREATE TABLE IF NOT EXISTS ItemTable (key TEXT PRIMARY KEY, value TEXT)')
    database.prepare('INSERT OR REPLACE INTO ItemTable (key, value) VALUES (?, ?)').run('authentication', JSON.stringify({
      id: 'huawei-cloud-authentication', accessKey: 'BORROWED_TEST_AK', secretKey: 'borrowed-test-secret',
      securityToken: 'borrowed-test-token', expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    }))
  } finally { database.close() }
}

beforeEach(async () => {
  for (const key of originalEnv.keys()) delete process.env[key]
  await addAccount({ ak: a.ak, sk: a.sk, label: a.label })
  await setActiveAccount(a.id)
  iamKeys.length = 0
  globalThis.fetch = async (_input, init) => {
    const ak = accessKey(init)
    iamKeys.push(ak)
    return temporary(ak)
  }
})
afterEach(() => {
  for (const instance of providers.splice(0)) instance.dispose()
  rmSync(join(scratch, 'codearts-agent'), { recursive: true, force: true })
  vi.restoreAllMocks()
})
afterAll(() => {
  globalThis.fetch = originalFetch
  for (const [key, value] of originalEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(scratch, { recursive: true, force: true })
})

test('credential sources retain environment, selected account, and desktop sign-in priority', async () => {
  saveBorrowedSignIn()
  process.env[ENV_AK] = 'ENV_TEST_AK'
  process.env[ENV_SK] = 'env-test-secret'
  process.env[ENV_TOKEN] = 'env-test-token'
  const candidates = listCandidates()
  assert.deepEqual(candidates.map(({ source }) => source), ['env', 'file', 'codearts'])
  assert.deepEqual(candidates.filter(({ accountId }) => accountId).map(({ accountId }) => accountId), [a.id])
  const resolved = await provider().resolve()
  assert.equal(resolved.source, 'env')
  assert.equal(resolved.accountId, undefined)
  assert.deepEqual(iamKeys, [])
})

test('a selected account failure never tries another saved account', async () => {
  globalThis.fetch = async (_input, init) => {
    iamKeys.push(accessKey(init))
    return new Response('invalid credentials', { status: 401 })
  }
  const credentials = provider()
  await assert.rejects(credentials.resolve(), /所有凭证来源都不可用/)
  assert.equal(readStore().activeId, a.id)
  assert.deepEqual(iamKeys, [a.ak])
})

test('a rejected selected account retains the desktop sign-in fallback', async () => {
  saveBorrowedSignIn()
  globalThis.fetch = async (_input, init) => {
    iamKeys.push(accessKey(init))
    return new Response('invalid credentials', { status: 401 })
  }
  const resolved = await provider().resolve()
  assert.equal(resolved.source, 'codearts')
  assert.equal(resolved.key.ak, 'BORROWED_TEST_AK')
  assert.deepEqual(iamKeys, [a.ak])
  assert.equal(readStore().activeId, a.id)
})

test('concurrent resolutions share the verified credential and reuse its cache', async () => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  globalThis.fetch = async (_input, init) => {
    const ak = accessKey(init)
    iamKeys.push(ak)
    await gate
    return temporary(ak)
  }
  const credentials = provider()
  const first = credentials.resolve()
  const second = credentials.resolve()
  assert.deepEqual(iamKeys, [a.ak])
  release()
  const [one, two] = await Promise.all([first, second])
  assert.equal(one, two)
  assert.equal(one.accountId, a.id)
  assert.equal(await credentials.resolve(), one)
  assert.deepEqual(iamKeys, [a.ak])
})

test('cached env and file credentials never reread lower-priority desktop state', async () => {
  saveBorrowedSignIn()
  const credentials = provider()
  await credentials.resolve()
  vi.mocked(readFileSync).mockClear()
  for (let i = 0; i < 100; i++) await credentials.resolve()
  assert.equal(vi.mocked(readFileSync).mock.calls.filter(([path]) => String(path).endsWith('state.vscdb')).length, 0)
  process.env[ENV_AK] = 'ENV_CACHED_AK'
  process.env[ENV_SK] = 'env-cached-secret'
  process.env[ENV_TOKEN] = 'env-cached-token'
  assert.equal((await credentials.resolve()).source, 'env')
  vi.mocked(readFileSync).mockClear()
  for (let i = 0; i < 100; i++) await credentials.resolve()
  assert.equal(vi.mocked(readFileSync).mock.calls.length, 0, 'a live environment credential needs no filesystem reads')
})

test('a manual switch replaces the cached account without explicit invalidation', async () => {
  const credentials = provider()
  assert.equal((await credentials.resolve()).accountId, a.id)
  await setActiveAccount(b.id)
  assert.equal((await credentials.resolve()).accountId, b.id)
  assert.equal(credentials.accountId, b.id)
  assert.deepEqual(iamKeys, [a.ak, b.ak])
})

test('deleting the current account cannot reuse its cached credential', async () => {
  const c = (await addAccount({ ak: 'CREDENTIAL_TEST_C', sk: 'test-secret-c' })).account
  await setActiveAccount(c.id)
  const credentials = provider()
  assert.equal((await credentials.resolve()).accountId, c.id)
  await removeAccount(c.id)
  const current = readStore().activeId
  assert.notEqual(current, c.id)
  assert.equal((await credentials.resolve()).accountId, current)
  assert.notEqual(credentials.accountId, c.id)
  assert.equal(iamKeys.length, 2)
})

test('an invalidated in-flight IAM resolution cannot overwrite a newer manual switch', async () => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  globalThis.fetch = async (_input, init) => {
    const ak = accessKey(init)
    iamKeys.push(ak)
    if (ak === a.ak) await gate
    return temporary(ak)
  }
  const credentials = provider()
  const old = credentials.resolve()
  await new Promise(setImmediate)
  await setActiveAccount(b.id)
  credentials.invalidate()
  const current = await credentials.resolve()
  release()
  assert.equal(current.accountId, b.id)
  assert.equal((await old).accountId, b.id)
  assert.equal(credentials.accountId, b.id)
  assert.equal((await credentials.resolve()).accountId, b.id)
  assert.deepEqual(iamKeys, [a.ak, b.ak])
})

test('an in-flight IAM resolution observes a manual switch even without invalidation', async () => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  globalThis.fetch = async (_input, init) => {
    const ak = accessKey(init)
    iamKeys.push(ak)
    if (ak === a.ak) await gate
    return temporary(ak)
  }
  const credentials = provider()
  const pending = credentials.resolve()
  await new Promise(setImmediate)
  await setActiveAccount(b.id)
  release()
  assert.equal((await pending).accountId, b.id)
  assert.equal(credentials.accountId, b.id)
  assert.deepEqual(iamKeys, [a.ak, b.ak])
})

test('environment credentials added during IAM resolution take priority over the pending account and its cache', async () => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  globalThis.fetch = async (_input, init) => {
    const ak = accessKey(init)
    iamKeys.push(ak)
    await gate
    return temporary(ak)
  }
  const credentials = provider()
  const pending = credentials.resolve()
  await new Promise(setImmediate)
  process.env[ENV_AK] = 'ENV_ADDED_WHILE_PENDING'
  process.env[ENV_SK] = 'env-added-secret'
  process.env[ENV_TOKEN] = 'env-added-token'
  release()
  const resolved = await pending
  assert.equal(resolved.source, 'env')
  assert.equal(resolved.key.ak, 'ENV_ADDED_WHILE_PENDING')
  assert.equal((await credentials.resolve()).key.ak, 'ENV_ADDED_WHILE_PENDING')
  assert.deepEqual(iamKeys, [a.ak])
})

test('rotating a saved secret replaces its cached credential', async () => {
  const credentials = provider()
  await credentials.resolve()
  await addAccount({ ak: a.ak, sk: 'rotated-test-secret' })
  await credentials.resolve()
  assert.deepEqual(iamKeys, [a.ak, a.ak])
})

test('a late failure from the old account cannot reject a newly selected account', async () => {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  globalThis.fetch = async (_input, init) => {
    const ak = accessKey(init)
    iamKeys.push(ak)
    if (ak === a.ak) {
      await gate
      return new Response('account A is unavailable', { status: 401 })
    }
    return temporary(ak)
  }
  const credentials = provider()
  const pending = credentials.resolve()
  await setActiveAccount(b.id)
  release()
  assert.equal((await pending).accountId, b.id)
  assert.equal(credentials.accountId, b.id)
  assert.equal(credentials.errorText, null)
  assert.deepEqual(iamKeys, [a.ak, b.ak])
})

test('an unsuccessful replacement clears the last resolved identity and its renewal timer', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const credentials = provider()
    await credentials.resolve()
    await setActiveAccount(b.id)
    globalThis.fetch = async () => new Response('unavailable', { status: 401 })
    await assert.rejects(credentials.resolve(), /所有凭证来源都不可用/)
    assert.equal(credentials.accountId, undefined)
    assert.equal(credentials.source, undefined)
    assert.equal(credentials.sourceLabel, undefined)
    assert.equal(vi.getTimerCount(), 0)
    credentials.invalidate()
    assert.equal(credentials.errorText, null)
  } finally { vi.useRealTimers() }
})

test('disposing an in-flight provider prevents its credential from becoming current', async () => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  globalThis.fetch = async (_input, init) => {
    const ak = accessKey(init)
    await gate
    return temporary(ak)
  }
  const credentials = provider()
  const pending = credentials.resolve()
  const rejected = assert.rejects(pending, /凭证服务已停止/)
  credentials.dispose()
  release()
  await rejected
  assert.equal(credentials.accountId, undefined)
})


test('desktop state reads committed WAL rows and ignores removed page contents', () => {
  saveBorrowedSignIn()
  const path = join(scratch, 'codearts-agent', 'User', 'globalStorage', 'state.vscdb')
  const database = new DatabaseSync(path)
  try {
    database.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)')
    const old = JSON.parse(String(database.prepare('SELECT value FROM ItemTable').get()!.value))
    database.prepare('UPDATE ItemTable SET value = ?').run(JSON.stringify({ ...old, accessKey: 'TEST_CURRENT_WAL_AK' }))
    assert.equal(readFileSync(path, 'utf8').includes('TEST_CURRENT_WAL_AK'), false, 'the current credential exists only in committed WAL pages')
    assert.equal(readCodeArtsSignIn()?.key.ak, 'TEST_CURRENT_WAL_AK')
    database.exec('DELETE FROM ItemTable')
    assert.equal(readCodeArtsSignIn(), null, 'a deleted credential cannot be recovered from historical pages')
  } finally { database.close() }
})

test('binary-looking and malformed state blobs never become desktop credentials', () => {
  const stateDir = join(scratch, 'codearts-agent', 'User', 'globalStorage')
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(join(stateDir, 'state.vscdb'), 'SQLite format 3\0' + JSON.stringify({
    id: 'huawei-cloud-authentication', accessKey: 'TEST_GHOST_AK', secretKey: 'TEST_GHOST_SK',
    securityToken: 'TEST_GHOST_TOKEN', expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  }))
  assert.equal(readCodeArtsSignIn(), null)
})

test('runtimes without node:sqlite can load credential resolution and leave desktop borrowing unavailable', () => {
  const result = spawnSync(process.execPath, ['--no-experimental-sqlite', '--import', 'tsx/esm', '--input-type=module', '-e', `
    const { readCodeArtsSignIn } = await import('./src/credentials.ts');
    console.log(JSON.stringify(readCodeArtsSignIn()));
  `], { cwd: process.cwd(), env: process.env, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.trim(), 'null')
})


test('a damaged selected store cannot reuse cached credentials or switch to desktop sign-in', async () => {
  saveBorrowedSignIn()
  const credentials = provider()
  await credentials.resolve()
  const original = readFileSync(CREDENTIAL_PATH, 'utf8')
  try {
    writeFileSync(CREDENTIAL_PATH, '{ truncated')
    assert.deepEqual(listCandidates(), [])
    await assert.rejects(credentials.resolve(), /凭证文件损坏/)
    process.env[ENV_AK] = 'TEST_EXPLICIT_RECOVERY_ENV_AK'
    process.env[ENV_SK] = 'TEST_EXPLICIT_RECOVERY_ENV_SK'
    process.env[ENV_TOKEN] = 'TEST_EXPLICIT_RECOVERY_ENV_TOKEN'
    assert.equal((await credentials.resolve()).source, 'env', 'explicit environment configuration remains usable')
    assert.equal(readFileSync(CREDENTIAL_PATH, 'utf8'), '{ truncated')
  } finally { writeFileSync(CREDENTIAL_PATH, original) }
})
