/**
 * The account store: many credential pairs, one of them active.
 *
 * A 码道 user commonly has more than one Huawei Cloud account — a personal one
 * and a work one, or several teammates' keys for a shared machine. Holding
 * exactly one pair forced a delete-and-retype whenever they switched, which is
 * also how a key gets lost.
 *
 * The file is one JSON document:
 *
 *   { "version": 2,
 *     "activeId": "…",
 *     "routing": { "version": 1, "accountPoolIds": [], "accountAutoSwitchEnabled": false },
 *     "accounts": [ { "id": "…", "ak": "…", "sk": "…", "label": "…" } ] }
 *
 * A v1 file (a bare `{ak, sk}`) is migrated into a single-account document on
 * first read, so an existing install keeps working without the user noticing.
 *
 * SECURITY: this file holds permanent keys in plain text, exactly as the v1
 * layout did. It is written mode 0600 inside the user's config directory, and
 * the settings page never returns a full key to the browser — only a mask.
 */

import { chmod, mkdir, rm, writeFile } from 'node:fs/promises'
import { readFileSync, renameSync, statSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import type { BrowserGrant } from './browser-auth.js'
import { parseIdentity } from './account.js'
import { StateConflictError } from './errors.js'
import { withLocalWriteLock } from './local-write-lock.js'
import { emptyRouting, isStoredRouting, legacyRouting, normalizedRouting, type RoutingSettings, type StoredRouting } from './account-routing.js'
import {
  CONFIG_DIR,
  CREDENTIAL_PATH,
  configCandidates,
  configFileRevision,
} from './paths.js'

export type AccountIdentity = { domainId: string; userId: string }

/** Domain and user form one principal; labels and rotating temporary keys do not. */
export function accountIdentityKey(identity: AccountIdentity): string {
  const values = [identity?.domainId, identity?.userId]
  if (values.some(value => typeof value !== 'string' || !value.trim() || value.length > 512 || /[\u0000-\u001f\u007f]/.test(value))) throw new Error('账号身份不完整或无效，请重新登录。')
  return createHash('sha256').update(JSON.stringify(values.map(value => value.trim()))).digest('hex')
}
function tokenIdentityKey(securityToken: string | undefined): string | undefined {
  try { return accountIdentityKey(parseIdentity(securityToken) as AccountIdentity) } catch { return undefined }
}
function validIdentityKey(value: unknown): string | undefined {
  return typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value) ? value.toLowerCase() : undefined
}

export type BrowserAccountAuth = Pick<BrowserGrant, 'clientId' | 'authorizationMethod' | 'refreshToken' | 'privateKeyPem'>
export type StoredAccount = {
  id: string; ak: string; sk: string; label?: string; accountName?: string; addedAt?: number
  identityKey?: string; authType?: 'browser'; securityToken?: string; expiresAt?: string; browserAuth?: BrowserAccountAuth
}
export type AccountCredentialSnapshot = Pick<StoredAccount, 'ak' | 'sk' | 'securityToken'> & Partial<Pick<StoredAccount, 'authType' | 'expiresAt' | 'browserAuth'>>
export type AccountTaskOwner = { signal?: AbortSignal; shouldContinue?: () => boolean }
/** Identity metadata passed to mutations has already been verified by the caller. */
export type AccountInput = { ak: string; sk: string; label?: string } & Partial<Omit<StoredAccount, 'ak' | 'sk' | 'label'>>
export type AccountStore = {
  version: number; activeId: string | null; accounts: StoredAccount[]; accountAliases?: Record<string, string>; routing?: StoredRouting
}
export type StoreReadStatus = 'missing' | 'valid' | 'corrupt' | 'unsupported' | 'unreadable'
export class AccountStoreError extends Error {
  constructor(public readonly status: Exclude<StoreReadStatus, 'missing' | 'valid'>, public readonly path: string | null) {
    super(status === 'unsupported'
      ? '账号凭证文件版本不受支持，请升级插件或恢复兼容版本；原文件已保留。'
      : status === 'unreadable'
        ? '账号凭证文件无法读取，请检查文件访问权限后重试；原文件已保留。'
        : '账号凭证文件损坏，请先从备份恢复该文件后重试；原文件已保留。')
    this.name = 'AccountStoreError'
  }
}
export type StoreReadResult = { store: AccountStore; path: string | null; status: StoreReadStatus; error?: AccountStoreError }

function validLocalId(value: unknown): string | undefined {
  return typeof value === 'string' && /^(?:[a-f0-9]{16}|browser-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/.test(value) ? value : undefined
}

/** Keep only acyclic aliases whose final destination is a current account. */
function normaliseAliases(raw: unknown, accounts: StoredAccount[]): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const available = new Set(accounts.map(account => account.id))
  const links = Object.fromEntries(Object.entries(raw).filter(([from, to]) => validLocalId(from) && validLocalId(to))) as Record<string, string>
  const aliases: Record<string, string> = {}
  for (const from of Object.keys(links)) {
    if (available.has(from)) continue
    const seen = new Set([from])
    let to = links[from]
    while (!available.has(to) && links[to] && !seen.has(to)) { seen.add(to); to = links[to] }
    if (!seen.has(to) && available.has(to)) aliases[from] = to
  }
  return aliases
}

function rememberAliases(store: AccountStore, added: Record<string, string> = {}) {
  const aliases = normaliseAliases({ ...store.accountAliases, ...added }, store.accounts)
  if (Object.keys(aliases).length) store.accountAliases = aliases
  else delete store.accountAliases
}

/** Current on-disk schema version. */
export const STORE_VERSION = 2

/**
 * @typedef {object} Account
 * @property {string} id stable local id, retained when credentials change kind.
 * @property {string} ak access key id.
 * @property {string} sk secret access key.
 * @property {string} [label] user-supplied name, else derived from the AK.
 * @property {string} [accountName] the Huawei account name, once resolved.
 * @property {number} [addedAt] epoch ms.
 */

/**
 * @typedef {object} StoreDocument
 * @property {number} version
 * @property {string|null} activeId
 * @property {Account[]} accounts
 */

/**
 * A deterministic local id for legacy accounts and inputs without a saved id.
 * Once assigned, the stored local id is independent of later key rotations or
 * a switch between permanent keys and browser authorization.
 * @param {string} ak access key id.
 * @returns {string} the id.
 */
export function accountIdOf(ak) {
  return createHash('sha256').update(String(ak).trim()).digest('hex').slice(0, 16)
}

/** A short display label when the user has not named the account. */
export function defaultLabel(ak) {
  const text = String(ak ?? '')
  return text.length > 8 ? `${text.slice(0, 4)}…${text.slice(-4)}` : text
}

/** Mask a key for display: enough to recognise, not enough to reuse. */
export function maskKey(value) {
  if (!value) return ''
  const text = String(value)
  if (text.length <= 8) return `${text.slice(0, 2)}****`
  return `${text.slice(0, 4)}…${text.slice(-4)}`
}

/** An empty document. */
export function emptyStore(): AccountStore {
  return { version: STORE_VERSION, activeId: null, accounts: [], routing: emptyRouting() }
}

/**
 * Normalise anything read from disk into a v2 document.
 *
 * Accepts a v2 document, a v1 `{ak, sk}` pair, or an array of pairs, so
 * hand-written files and older layouts both load.
 *
 * @param {unknown} parsed whatever JSON.parse produced.
 * @returns {StoreDocument} a valid document.
 */
export function normaliseStore(parsed) {
  if (parsed === null || typeof parsed !== 'object') return emptyStore()

  if (Array.isArray(parsed)) {
    const accounts = parsed.map(accountFrom).filter((account): account is StoredAccount => account !== null)
    return { version: STORE_VERSION, activeId: accounts[0]?.id ?? null, accounts }
  }

  const record = parsed
  if (Array.isArray(record.accounts)) {
    const accounts = record.accounts.map(accountFrom).filter((account): account is StoredAccount => account !== null)
    const accountAliases = normaliseAliases(record.accountAliases, accounts)
    const activeAlias = validLocalId(record.activeId) ? accountAliases[record.activeId] : undefined
    const activeId =
      typeof record.activeId === 'string' && accounts.some((a) => a.id === record.activeId)
        ? record.activeId
        : activeAlias ?? accounts[0]?.id ?? null
    const store: AccountStore = { version: STORE_VERSION, activeId, accounts, ...(Object.keys(accountAliases).length ? { accountAliases } : {}) }
    if (isStoredRouting(record.routing)) {
      const { revision } = record.routing
      store.routing = { version: 1, ...(revision ? { revision } : {}), ...normalizedRouting(store, record.routing) }
    }
    return store
  }

  // v1: a bare pair. Promote it.
  const single = accountFrom(record)
  return single
    ? { version: STORE_VERSION, activeId: single.id, accounts: [single] }
    : emptyStore()
}

/**
 * Turn one raw entry into an account, tolerating the field spellings a user may
 * paste from the Huawei console or a CSV export.
 * @returns {Account|null} the account, or null when it carries no usable pair.
 */
function accountFrom(raw): StoredAccount | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const ak = raw.ak ?? raw.accessKeyId ?? raw.access_key_id ?? raw['Access Key Id']
  const sk = raw.sk ?? raw.secretAccessKey ?? raw.secret_access_key ?? raw['Secret Access Key']
  if (typeof ak !== 'string' || typeof sk !== 'string') return null
  const trimmedAk = ak.trim()
  const trimmedSk = sk.trim()
  if (!trimmedAk || !trimmedSk || /[\u0000-\u001f\u007f]/.test(trimmedAk + trimmedSk)) return null
  const id = validLocalId(raw.id) ?? accountIdOf(trimmedAk)
  let browser: Partial<StoredAccount> = {}
  // Never turn an incomplete temporary credential into a permanent AK/SK pair.
  if (raw.authType !== undefined || raw.browserAuth !== undefined || raw.securityToken !== undefined || raw.expiresAt !== undefined) {
    const auth = raw.browserAuth
    if (raw.authType !== 'browser' || raw.id !== undefined && !validLocalId(raw.id) ||
      typeof raw.securityToken !== 'string' || !raw.securityToken.trim() || /[\u0000-\u001f\u007f]/.test(raw.securityToken) ||
      typeof raw.expiresAt !== 'string' || !Number.isFinite(Date.parse(raw.expiresAt)) ||
      !auth || typeof auth.clientId !== 'string' || !/^[A-Za-z0-9._-]{1,100}$/.test(auth.clientId) ||
      !['code', 'ticket'].includes(auth.authorizationMethod)) return null
    if (auth.authorizationMethod === 'code' && (typeof auth.refreshToken !== 'string' || !auth.refreshToken.trim() ||
      typeof auth.privateKeyPem !== 'string' || !auth.privateKeyPem.includes('PRIVATE KEY'))) return null
    browser = {
      id, authType: 'browser', securityToken: raw.securityToken, expiresAt: raw.expiresAt,
      browserAuth: { clientId: auth.clientId, authorizationMethod: auth.authorizationMethod,
        ...(auth.authorizationMethod === 'code' ? { refreshToken: auth.refreshToken, privateKeyPem: auth.privateKeyPem } : {}) },
    }
  }
  const identityKey = validIdentityKey(raw.identityKey) ?? (browser.authType === 'browser' ? tokenIdentityKey(browser.securityToken) : undefined)
  const label = typeof raw.label === 'string' && raw.label.trim() !== '' ? raw.label.trim() : undefined
  const accountName =
    typeof raw.accountName === 'string' && raw.accountName.trim() !== ''
      ? raw.accountName.trim()
      : typeof raw.account === 'string' && raw.account.trim() !== ''
        ? raw.account.trim()
        : undefined
  return {
    id,
    ak: trimmedAk,
    sk: trimmedSk,
    ...browser,
    ...(identityKey ? { identityKey } : {}),
    ...(label ? { label } : {}),
    ...(accountName ? { accountName } : {}),
    ...(typeof raw.addedAt === 'number' && Number.isFinite(raw.addedAt) ? { addedAt: raw.addedAt } : {}),
  }
}

/**
 * Read the store, migrating a v1 file when that is what is there.
 *
 * Remembers which file answered, because reporting the configured path while
 * silently reading the legacy one makes every path-based diagnosis wrong.
 * @returns {StoreDocument} the document.
 */
export function readStore() {
  const located = locateStore()
  if (located.error) throw located.error
  return located.store
}

/** Disk reads are strict: normalization must never discard a damaged record. */
function validateStoreDocument(parsed: unknown, path: string) {
  if (!parsed || typeof parsed !== 'object') throw new AccountStoreError('corrupt', path)
  const record = parsed as Record<string, any>
  if (!Array.isArray(parsed) && record.version !== undefined && record.version !== 1 && record.version !== STORE_VERSION) {
    throw new AccountStoreError('unsupported', path)
  }
  if (!Array.isArray(parsed) && ('accounts' in record || record.version === STORE_VERSION)) {
    if (record.routing !== undefined && !isStoredRouting(record.routing)) {
      throw new AccountStoreError(record.routing?.version !== 1 ? 'unsupported' : 'corrupt', path)
    }
    if (!Array.isArray(record.accounts) || record.version === 1 ||
      record.activeId !== undefined && record.activeId !== null && typeof record.activeId !== 'string' ||
      record.accountAliases !== undefined && (!record.accountAliases || typeof record.accountAliases !== 'object' || Array.isArray(record.accountAliases))) {
      throw new AccountStoreError('corrupt', path)
    }
  }
  const entries = Array.isArray(parsed) ? parsed : Array.isArray(record.accounts) ? record.accounts : [record]
  const ids = new Set<string>()
  for (const entry of entries) {
    const account = accountFrom(entry)
    if (!account || entry.id !== undefined && !validLocalId(entry.id) ||
      entry.authType !== undefined && entry.authType !== 'browser' ||
      entry.identityKey !== undefined && !validIdentityKey(entry.identityKey) ||
      ['label', 'accountName', 'account'].some(field => entry[field] !== undefined && typeof entry[field] !== 'string') ||
      entry.addedAt !== undefined && (typeof entry.addedAt !== 'number' || !Number.isFinite(entry.addedAt)) || ids.has(account.id)) {
      throw new AccountStoreError('corrupt', path)
    }
    ids.add(account.id)
  }
  if (!Array.isArray(parsed) && typeof record.activeId === 'string' && !ids.has(record.activeId) &&
      (!validLocalId(record.activeId) || !normaliseStore(parsed).accountAliases?.[record.activeId])) {
    throw new AccountStoreError('corrupt', path)
  }
}

/**
 * Find and parse the store file, reporting where it came from.
 * @returns {{store: StoreDocument, path: string|null, error?: Error}} the document, source file, and any read failure.
 */
export function locateStore(): StoreReadResult {
  // Legacy data is snapshotted once; later account changes belong to Dock alone.
  let candidates: string[]
  try { candidates = configCandidates('credentials.json') } catch (cause) {
    const source = cause as NodeJS.ErrnoException
    const path = source.path ?? CREDENTIAL_PATH
    const error = new AccountStoreError(source.code === 'CREDENTIAL_MIGRATION_CORRUPT' ? 'corrupt' : 'unreadable', path)
    return { store: emptyStore(), path, status: error.status, error }
  }
  for (const path of candidates) {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'))
      validateStoreDocument(parsed, path)
      return { store: normaliseStore(parsed), path, status: 'valid' }
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'ENOENT') continue
      const error = cause instanceof AccountStoreError ? cause : new AccountStoreError(cause instanceof SyntaxError ? 'corrupt' : 'unreadable', path)
      return { store: emptyStore(), path, status: error.status, error }
    }
  }
  return { store: emptyStore(), path: null, status: 'missing' }
}

/** Write the store atomically, with owner-only permissions. */
async function writeStore(document: AccountStore, signal?: AbortSignal, shouldContinue?: () => boolean, downgrade = false) {
  const assertOwner = () => {
    signal?.throwIfAborted()
    if (shouldContinue && !shouldContinue()) throw new DOMException('账号任务已失效', 'AbortError')
  }
  assertOwner()
  const existing = locateStore()
  if (existing.error) throw existing.error
  const revision = configFileRevision(CREDENTIAL_PATH)
  if (!downgrade) {
    // Import only members of the previous generation before applying merges or deletions.
    const previous = document.routing ?? existing.store.routing ?? legacyRouting(existing.store)
    const routing = normalizedRouting(document, previous)
    const changed = document.activeId !== existing.store.activeId ||
      document.accounts.length !== existing.store.accounts.length ||
      document.accounts.some((row, index) => row.id !== existing.store.accounts[index].id) ||
      JSON.stringify(routing.accountPoolIds) !== JSON.stringify(previous.accountPoolIds)
    const token = document.accounts.length ? (changed ? randomUUID() : document.routing?.revision) : undefined
    document.routing = { version: 1, ...(token ? { revision: token } : {}), ...routing }
  }
  await mkdir(CONFIG_DIR, { recursive: true })
  const body = `${JSON.stringify(document, null, 2)}\n`
  const temp = `${CREDENTIAL_PATH}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, body, { encoding: 'utf8', mode: 0o600, flag: 'wx', flush: true })
    // Verify the complete candidate before switching readers, including on first migration.
    const readback = readFileSync(temp, 'utf8')
    if (readback !== body) throw new Error('账号文件写入校验失败，原文件已保留。')
    validateStoreDocument(JSON.parse(readback), temp)
    assertOwner()
    // Do not yield between checking a slow write's ownership and publishing it.
    if (configFileRevision(CREDENTIAL_PATH) !== revision) throw new StateConflictError('账号文件已在其他位置更改，请刷新后重试。')
    renameSync(temp, CREDENTIAL_PATH)
  } finally {
    // A cleanup error after a successful rename cannot turn a commit into a reported failure.
    await rm(temp, { force: true }).catch(() => {})
  }
  try {
    // rename preserves the temp file's mode, but be explicit: an existing file
    // with looser permissions would otherwise keep them.
    const mode = statSync(CREDENTIAL_PATH).mode & 0o777
    if (mode !== 0o600) await chmod(CREDENTIAL_PATH, 0o600)
  } catch {
    // Permission tightening is best-effort.
  }
  return document
}

// Account checks and imports can overlap; serialize the complete read-modify-write.
let accountMutation: Promise<unknown> = Promise.resolve()
function mutateAccounts<T>(operation: () => Promise<T>): Promise<T> {
  const result = accountMutation.then(() => withLocalWriteLock(CREDENTIAL_PATH, operation))
  accountMutation = result.catch(() => {})
  return result
}
/**
 * Execute a routing command against one fresh generation. No network or
 * preference writes run inside this critical section.
 */
export function updateAccountRouting<T>(
  command: (store: AccountStore, current: RoutingSettings) => { activeId?: string; routing: RoutingSettings; result: T },
  signal?: AbortSignal,
  isCurrent?: () => boolean,
) {
  return mutateAccounts(async () => {
    signal?.throwIfAborted()
    const store = readStore()
    const current = store.routing ?? legacyRouting(store)
    const { activeId, routing, result } = command(store, current)
    if (activeId !== undefined) {
      if (!store.accounts.some(account => account.id === activeId)) throw new StateConflictError('账号已移除，请刷新后重试')
      store.activeId = activeId
    }
    store.routing = { version: 1, ...routing, revision: randomUUID() }
    await writeStore(store, signal, isCurrent)
    return { store, result }
  })
}

/** An upgrade only copies legacy routing if no newer account commit won the race. */
export function migrateAccountRouting(fallback: Partial<RoutingSettings>, signal?: AbortSignal) {
  return mutateAccounts(async () => {
    const store = readStore()
    if (store.routing) return store
    store.routing = { version: 1, ...legacyRouting(store, fallback) }
    return writeStore(store, signal)
  })
}

/**
 * Offline rollback. Publish legacy preferences first so any interruption still
 * leaves a complete authoritative generation. Never restore deleted accounts.
 */
export function rollbackAccountRouting(saveLegacy: (routing: RoutingSettings) => Promise<void>) {
  return mutateAccounts(async () => {
    const store = readStore()
    if (!store.routing) return
    const revision = configFileRevision(CREDENTIAL_PATH)
    await saveLegacy(normalizedRouting(store, store.routing))
    if (configFileRevision(CREDENTIAL_PATH) !== revision) throw new StateConflictError('账号文件已更改，请重新执行回滚。')
    delete store.routing
    await writeStore(store, undefined, undefined, true)
  })
}

export const addAccount = (input: AccountInput, signal?: AbortSignal) => mutateAccounts(() => addAccountUnlocked(input, false, signal))
/** Legacy saves select the saved pair within the same read-modify-write. */
export const saveActiveAccount = (input: AccountInput) => mutateAccounts(() => addAccountUnlocked(input, true))
export const addAccounts = (entries: AccountInput[], signal?: AbortSignal, activeId?: string) =>
  mutateAccounts(() => addAccountsUnlocked(entries, signal, activeId))
export const removeAccount = (id: string, signal?: AbortSignal) => mutateAccounts(() => removeAccountUnlocked(id, signal))
/** An empty current document prevents read-only legacy files from restoring cleared accounts. */
export const clearAccounts = (signal?: AbortSignal) => mutateAccounts(() => writeStore(emptyStore(), signal))
export const setActiveAccount = (id: string) => mutateAccounts(() => setActiveAccountUnlocked(id))
export const renameAccount = (id: string, label: string) => mutateAccounts(() => renameAccountUnlocked(id, label))
/** Metadata updates own the exact credentials they inspected, even while queued. */
export const rememberAccountName = (id: string, accountName: string, expected?: AccountCredentialSnapshot, owner: AccountTaskOwner = {}) => {
  const snapshot = copyCredentialSnapshot(expected)
  return mutateAccounts(() => rememberAccountNameUnlocked(id, accountName, snapshot, owner))
}

function copyCredentialSnapshot(expected?: AccountCredentialSnapshot): AccountCredentialSnapshot | undefined {
  return expected ? { ...expected, ...(expected.browserAuth ? { browserAuth: { ...expected.browserAuth } } : {}) } : undefined
}
function matchesCredentialSnapshot(account: StoredAccount, expected?: AccountCredentialSnapshot) {
  return !expected || account.ak === expected.ak && account.sk === expected.sk && account.securityToken === expected.securityToken &&
    (!Object.hasOwn(expected, 'authType') || account.authType === expected.authType) &&
    (!Object.hasOwn(expected, 'expiresAt') || account.expiresAt === expected.expiresAt) &&
    (!Object.hasOwn(expected, 'browserAuth') || JSON.stringify(account.browserAuth) === JSON.stringify(expected.browserAuth))
}

/** Remember a verified principal only while the exact verified credentials remain current. */
export const rememberAccountIdentity = (id: string, identity: AccountIdentity, expected?: AccountCredentialSnapshot, owner: AccountTaskOwner = {}) => {
  const snapshot = copyCredentialSnapshot(expected)
  const principal = { ...identity }
  return mutateAccounts(async () => {
    owner.signal?.throwIfAborted()
    if (owner.shouldContinue && !owner.shouldContinue()) return false
    const store = readStore()
    const account = store.accounts.find(entry => entry.id === id)
    if (!account || !matchesCredentialSnapshot(account, snapshot)) return false
    const identityKey = accountIdentityKey(principal)
    if (account.identityKey && account.identityKey !== identityKey) throw new Error('账号身份与原记录不一致，请重新登录。')
    if (account.identityKey === identityKey) return true
    account.identityKey = identityKey
    await writeStore(store, owner.signal, owner.shouldContinue)
    return true
  })
}

/** Prefer the active principal entry, otherwise its oldest durable local identity. */
function canonicalAccount(store: { accounts: StoredAccount[]; activeId: string | null }, identityKey: string): StoredAccount | undefined {
  const matching = store.accounts.filter(account => account.identityKey === identityKey)
  const active = matching.find(account => account.id === store.activeId)
  if (active) return active
  const permanent = matching.filter(account => account.authType !== 'browser')
  const candidates = permanent.length ? permanent : matching
  return candidates.reduce<StoredAccount | undefined>((oldest, candidate) => {
    if (!oldest) return candidate
    const previous = Number.isFinite(oldest.addedAt) ? oldest.addedAt! : Infinity
    const next = Number.isFinite(candidate.addedAt) ? candidate.addedAt! : Infinity
    return next < previous ? candidate : oldest
  }, undefined)
}
/** Keep a user's name even when the selected duplicate still has the default label. */
function principalMetadata(store: { accounts: StoredAccount[] }, existing?: StoredAccount, candidate?: StoredAccount): Partial<StoredAccount> {
  if (!existing) return {}
  const identityKey = candidate?.identityKey ?? existing.identityKey
  const matching = store.accounts.filter(account => identityKey && account.identityKey === identityKey)
  // An absent canonical label can be a deliberate clear. Only the automatic
  // browser placeholder may inherit a custom name from another source.
  const named = existing.label === '浏览器授权账号'
    ? matching.find(account => account.label && account.label !== '浏览器授权账号') ?? (candidate?.label && candidate.label !== '浏览器授权账号' ? candidate : existing)
    : existing
  return { label: named?.label, accountName: existing.accountName ?? matching.find(account => account.accountName)?.accountName ?? candidate?.accountName }
}

function conflictingIdentity(left: StoredAccount, right: StoredAccount): boolean {
  return !!(left.identityKey && right.identityKey && left.identityKey !== right.identityKey)
}

/** One principal has one local record, independent of its current login kind. */
function upsertAccount(store: AccountStore, candidate: StoredAccount) {
  const tokenIdentity = candidate.authType === 'browser' ? tokenIdentityKey(candidate.securityToken) : undefined
  if (candidate.identityKey && tokenIdentity && candidate.identityKey !== tokenIdentity) throw new Error('账号身份与原记录不一致，请重新登录。')
  const aliasId = store.accountAliases?.[candidate.id]
  const byId = store.accounts.filter(account => account.id === candidate.id || account.id === aliasId)
  if (byId.some(account => conflictingIdentity(account, candidate))) throw new Error('账号身份与原记录不一致，请重新登录。')
  const byAk = store.accounts.filter(account => account.ak === candidate.ak && !conflictingIdentity(account, candidate))
  const existing = (candidate.identityKey ? canonicalAccount(store, candidate.identityKey) : undefined)
    ?? byAk.find(account => account.id === store.activeId) ?? byAk[0] ?? byId[0]
  const metadata = principalMetadata(store, existing, candidate)
  const account: StoredAccount = existing ? {
    ...candidate, ...metadata, id: existing.id, addedAt: existing.addedAt,
    identityKey: candidate.identityKey ?? existing.identityKey,
  } : candidate
  const duplicates = store.accounts.filter(entry => entry !== existing && (
    entry.id === account.id || byId.includes(entry) ||
    !!account.identityKey && entry.identityKey === account.identityKey ||
    entry.ak === candidate.ak && !conflictingIdentity(entry, account)
  ))
  const duplicateIds = [...new Set(duplicates.map(entry => entry.id).filter(id => id !== account.id))]
  const remove = new Set(duplicates)
  store.accounts = store.accounts.filter(entry => !remove.has(entry))
  const index = existing ? store.accounts.indexOf(existing) : -1
  if (index >= 0) store.accounts[index] = account
  else store.accounts.push(account)
  if (duplicateIds.includes(store.activeId ?? '')) store.activeId = account.id
  store.activeId ??= account.id
  const mergedIdMap = Object.fromEntries(duplicateIds.map(id => [id, account.id])) as Record<string, string>
  rememberAliases(store, mergedIdMap)
  return { account, added: !existing, store, mergedIds: duplicateIds, mergedIdMap }
}

/** Save verified browser grants under one stable principal, preserving user choices. */
export const addBrowserAccount = (grant: BrowserGrant, options: { id?: string; label?: string; signal?: AbortSignal; expectedRefreshToken?: string; expectedCredentials?: AccountCredentialSnapshot; identity?: AccountIdentity } = {}) => mutateAccounts(async () => {
  options.signal?.throwIfAborted()
  const store = readStore()
  const byId = options.id ? store.accounts.find(account => account.id === options.id) : undefined
  if (options.id && (!byId || byId.authType !== 'browser')) throw new Error('浏览器账号已移除，请重新授权。')
  if (options.expectedRefreshToken !== undefined && byId?.browserAuth?.refreshToken !== options.expectedRefreshToken) throw new Error('浏览器账号凭证已更新，请重试。')
  if (options.expectedCredentials && (!byId || !matchesCredentialSnapshot(byId, options.expectedCredentials))) throw new Error('浏览器账号凭证已更新，请重试。')
  const explicitIdentity = options.identity ? accountIdentityKey(options.identity) : undefined
  if (!options.id && !explicitIdentity) throw new Error('未取得完整账号身份，请重新登录。')
  const tokenIdentity = tokenIdentityKey(grant.securityToken)
  if (explicitIdentity && tokenIdentity && explicitIdentity !== tokenIdentity || byId?.identityKey && (explicitIdentity && byId.identityKey !== explicitIdentity || tokenIdentity && byId.identityKey !== tokenIdentity)) throw new Error('账号身份与原记录不一致，请重新登录。')
  const identityKey = explicitIdentity ?? byId?.identityKey ?? tokenIdentity
  const expiration = Date.parse(grant.expiration)
  if (!Number.isFinite(expiration) || expiration <= Date.now()) throw new Error('浏览器授权凭证已过期，请重新授权。')
  const account = accountFrom({
    id: byId?.id ?? `browser-${randomUUID()}`, ak: grant.ak, sk: grant.sk,
    authType: 'browser', securityToken: grant.securityToken, expiresAt: grant.expiration,
    ...(identityKey ? { identityKey } : {}),
    browserAuth: { clientId: grant.clientId, authorizationMethod: grant.authorizationMethod,
      ...(grant.refreshToken ? { refreshToken: grant.refreshToken } : {}),
      ...(grant.privateKeyPem ? { privateKeyPem: grant.privateKeyPem } : {}) },
    label: options.label ?? '浏览器授权账号', addedAt: Date.now(),
  })
  if (!account) throw new Error('浏览器授权凭证不完整，请重新授权。')
  let result
  if (options.id) {
    // Renewal must keep its exact ID; duplicate consolidation belongs to login/import.
    const updated = { ...account, ...principalMetadata(store, byId, account), addedAt: byId!.addedAt }
    store.accounts[store.accounts.indexOf(byId!)] = updated
    result = { account: updated, added: false, store, mergedIds: [] as string[], mergedIdMap: {} as Record<string, string> }
  } else result = upsertAccount(store, account)
  await writeStore(store, options.signal)
  return result
})

/**
 * Add one account, or update it when the AK is already present.
 * @param {object} input the pair plus optional label.
 * @param {string} input.ak access key id.
 * @param {string} input.sk secret access key.
 * @param {string} [input.label] display name.
 * @returns {Promise<{account: Account, added: boolean, store: StoreDocument}>} the outcome.
 */
async function addAccountUnlocked(input: AccountInput, activate = false, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const candidate = accountFrom({ ...input, addedAt: input?.addedAt ?? Date.now() })
  if (!candidate) throw new Error('Access Key ID 和 Secret Access Key 都要填。')

  const store = readStore()
  const result = upsertAccount(store, candidate)
  if (activate) store.activeId = result.account.id
  await writeStore(store, signal)
  return result
}

/**
 * Add several accounts at once, as an import does.
 *
 * @param {Array<object>} entries raw pairs, in the order supplied.
 * @returns {Promise<{added: number, updated: number, skipped: number, store: StoreDocument}>} the outcome.
 */
async function addAccountsUnlocked(entries: AccountInput[], signal?: AbortSignal, activeId?: string) {
  signal?.throwIfAborted()
  const store = readStore()
  const restoreId = store.accounts.length === 0 ? validLocalId(activeId) : undefined
  let added = 0
  let updated = 0
  let skipped = 0
  const mergedIdMap: Record<string, string> = {}

  for (const entry of entries ?? []) {
    const candidate = accountFrom({ ...entry, addedAt: entry?.addedAt ?? Date.now() })
    if (!candidate) { skipped += 1; continue }
    try {
      const result = upsertAccount(store, candidate)
      // The selected import row may have merged into an earlier principal.
      if (candidate.id === restoreId) store.activeId = result.account.id
      Object.assign(mergedIdMap, result.mergedIdMap)
      if (result.added) added += 1
      else updated += 1
    } catch { skipped += 1 }
  }
  store.activeId ??= store.accounts[0]?.id ?? null
  if (added > 0 || updated > 0) await writeStore(store, signal)
  const folded = normaliseAliases({ ...store.accountAliases, ...mergedIdMap }, store.accounts)
  const aliases = Object.fromEntries(Object.keys(mergedIdMap).filter(id => folded[id]).map(id => [id, folded[id]])) as Record<string, string>
  return { added, updated, skipped, store, mergedIds: Object.keys(aliases), mergedIdMap: aliases }
}

/**
 * Remove one account.
 * @param {string} id account id.
 * @returns {Promise<StoreDocument>} the store after removal.
 */
async function removeAccountUnlocked(id: string, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const store = readStore()
  store.accounts = store.accounts.filter((account) => account.id !== id)
  rememberAliases(store)
  // Removing the active account promotes whatever is left, so the plugin never
  // points at an id that no longer exists.
  if (store.activeId !== null && !store.accounts.some((account) => account.id === store.activeId)) {
    store.activeId = store.accounts[0]?.id ?? null
  }
  await writeStore(store, signal)
  return store
}

/**
 * Choose which account requests use.
 * @param {string} id account id.
 * @returns {Promise<StoreDocument>} the updated store.
 */
async function setActiveAccountUnlocked(id) {
  const store = readStore()
  if (!store.accounts.some((account) => account.id === id)) {
    throw new Error(`没有这个账号：${id}`)
  }
  store.activeId = id
  await writeStore(store)
  return store
}

/**
 * Give an account a display name.
 * @param {string} id account id.
 * @param {string} label the new name; an empty string clears it.
 * @returns {Promise<StoreDocument>} the updated store.
 */
async function renameAccountUnlocked(id, label) {
  const store = readStore()
  const account = store.accounts.find((entry) => entry.id === id)
  if (!account) throw new Error(`没有这个账号：${id}`)
  const trimmed = String(label ?? '').trim()
  if (trimmed === '') delete account.label
  else account.label = trimmed
  await writeStore(store)
  return store
}

/**
 * Record the Huawei account name once the gateway reveals it, so the pool can
 * show `hw045…` instead of a masked AK.
 * @param {string} id account id.
 * @param {string} accountName the name from the STS token.
 * @returns {Promise<void>} resolves when written.
 */
async function rememberAccountNameUnlocked(id, accountName, expected?: AccountCredentialSnapshot, owner: AccountTaskOwner = {}) {
  owner.signal?.throwIfAborted()
  if (typeof accountName !== 'string' || !accountName.trim() || owner.shouldContinue && !owner.shouldContinue()) return false
  accountName = accountName.trim()
  const store = readStore()
  const account = store.accounts.find((entry) => entry.id === id)
  if (!account || !matchesCredentialSnapshot(account, expected)) return false
  if (account.accountName === accountName) return true
  account.accountName = accountName
  await writeStore(store, owner.signal, owner.shouldContinue)
  return true
}

/** The active account, or null when none is configured. */
export function activeAccount(store = readStore()) {
  if (store.activeId === null) return null
  return store.accounts.find((account) => account.id === store.activeId) ?? null
}

/**
 * Parse an import payload into credential pairs.
 *
 * Accepts the shapes a user actually has:
 *   - a JSON document (a v2 store, an array, a single pair, or `accounts`)
 *   - a Huawei `credentials.csv` with the Access Key Id / Secret Access Key headers
 *   - `AK,SK` lines, or `AK<TAB>SK`, with an optional trailing label
 *
 * @param {string} text the pasted or uploaded text.
 * @returns Parsed pairs, unusable row count and the exported selection when valid.
 */
export function parseImport(text: string): { accounts: AccountInput[]; skipped: number; activeId?: string } {
  const source = String(text ?? '').replace(/^\uFEFF/, '')
  const raw = source.trim()
  if (raw === '') return { accounts: [], skipped: 0 }

  // JSON first: it is unambiguous when it parses.
  if (raw.startsWith('{') || raw.startsWith('[')) {
    try {
      const parsed = JSON.parse(raw)
      const store = normaliseStore(parsed)
      const entries = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.accounts) ? parsed.accounts : [parsed]
      const id = validLocalId(parsed?.activeId)
      const activeId = id && (store.accountAliases?.[id] ?? id) === store.activeId ? store.activeId : undefined
      return {
        accounts: store.accounts,
        skipped: entries.length - store.accounts.length,
        ...(activeId ? { activeId } : {}),
      }
    } catch {
      // Broken JSON must not become a fabricated AK/SK pair through line parsing.
      return { accounts: [], skipped: 1 }
    }
  }

  // A leading tab represents a missing first cell, not disposable whitespace.
  const lines = source.split(/\r\n?|\n/).filter(line => line.trim() !== '')
  if (lines.length === 0) return { accounts: [], skipped: 0 }

  // A CSV header tells us which column is which; without it, assume AK first.
  let akIndex = 0
  let skIndex = 1
  let labelIndex = 2
  let start = 0
  const header = splitLine(lines[0]).map(cell => cell.toLowerCase().replace(/[\s_-]+/g, ''))
  const akAt = header.findIndex(cell => ['ak', 'accesskey', 'accesskeyid'].includes(cell))
  const skAt = header.findIndex(cell => ['sk', 'secret', 'secretkey', 'secretaccesskey', 'accesskeysecret'].includes(cell))
  if (akAt >= 0 && skAt >= 0) {
    akIndex = akAt
    skIndex = skAt
    labelIndex = header.findIndex(cell => ['username', 'account', 'accountname', 'label'].includes(cell))
    start = 1
  }

  const accounts: AccountInput[] = []
  let skipped = 0
  for (const line of lines.slice(start)) {
    const cells = splitLine(line)
    const ak = (cells[akIndex] ?? '').trim()
    const sk = (cells[skIndex] ?? '').trim()
    const label = labelIndex >= 0 ? (cells[labelIndex] ?? '').trim() : ''
    if (ak === '' || sk === '' || /[\u0000-\u001f\u007f]/.test(ak + sk)) {
      skipped += 1
      continue
    }
    accounts.push({ ak, sk, ...(label ? { label } : {}) })
  }
  return { accounts, skipped }
}

/** Split one delimiter-separated line, honouring simple quoting. */
function splitLine(line: string): string[] {
  const text = String(line)
  if (text.includes(',') || text.includes('\t')) {
    const cells: string[] = []
    let current = ''
    let quoted = false
    let separator: string | undefined
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i]
      if (ch === '"') {
        if (quoted && text[i + 1] === '"') {
          current += '"'
          i += 1
        } else {
          quoted = !quoted
        }
      } else if (!quoted && (ch === ',' || ch === '\t') && (separator === undefined || separator === ch)) {
        separator = ch
        cells.push(current)
        current = ''
      } else {
        current += ch
      }
    }
    cells.push(current)
    return quoted ? [] : cells
  }
  return text.trim().split(/\s+/)
}

/**
 * Render the store as text a user can paste into another install.
 *
 * Deliberately the export format and the import format are the same document,
 * so a round trip through the clipboard keeps labels and the active choice.
 * @param {StoreDocument} [store] the store to export.
 * @returns {string} JSON text.
 */
export function exportStore(store = readStore()) {
  // Routing and historical local aliases belong to this machine only.
  const { activeId, accounts } = store
  return `${JSON.stringify({ version: 2, activeId, accounts }, null, 2)}\n`
}

/** A public view of one account: no secret material. */
export function publicAccount(account, store) {
  return {
    id: account.id,
    // `renameable: false` means the label shown is the derived fallback rather
    // than a name the user chose — the editor uses that to start empty instead
    // of prefilling a placeholder the user would have to delete.
    renameable: typeof account.label === 'string' && account.label !== '',
    label: account.label ?? defaultLabel(account.ak),
    akMasked: maskKey(account.ak),
    accountName: account.accountName ?? null,
    active: store.activeId === account.id,
    ...(account.authType === 'browser' ? { authType: 'browser', expiresAt: account.expiresAt, refreshAvailable: !!account.browserAuth?.refreshToken } : {}),
  }
}

/** Where a new save would write, for the settings page. */
export function storeWritePath() {
  return CREDENTIAL_PATH
}

/** A fresh local id for a file that has none. */
export function newLocalId() {
  return randomUUID()
}
