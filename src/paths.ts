/**
 * Paths and environment names this plugin reads and writes.
 *
 * Extracted so the account store and the credential resolver can both use them
 * without importing each other: the resolver needs the store to find the active
 * account, and the store needs these paths to find its file. Keeping the
 * constants here makes that a one-way dependency instead of a cycle.
 */

import { homedir } from 'node:os'
import { join } from 'node:path'
import { existsSync, linkSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { PROVIDER_ID } from './identity.js'

/** Configuration directory for this plugin. */
export const CONFIG_DIR = join(
  process.env.APPDATA || join(homedir(), '.config'),
  'dsh-codearts-dock',
)

/**
 * Where this plugin kept its files under its pre-1.2 name.
 *
 * Read only during the one-time snapshot into {@link CONFIG_DIR}. After that,
 * the plugins own separate files, even when the original plugin changes or the
 * Dock file is later removed or corrupted. Nothing is written back here.
 *
 * Overridable so a test can run against a scratch home.
 */
export const LEGACY_CONFIG_DIR =
  process.env.DSH_CODEARTS_LEGACY_CONFIG_DIR ||
  join(process.env.APPDATA || join(homedir(), '.config'), 'dsh-connect-codearts')

/** Where the settings page writes the account store. */
export const CREDENTIAL_PATH = join(CONFIG_DIR, 'credentials.json')

/** Detect replacement, removal and in-place edits while preparing a local save. */
export function configFileRevision(path: string) {
  const file = statSync(path, { bigint: true, throwIfNoEntry: false })
  return file && [file.dev, file.ino, file.mtimeNs, file.size].join(':')
}

/** Where the account store used to live; imported once. */
export const LEGACY_CONFIG_CREDENTIAL_PATH = join(LEGACY_CONFIG_DIR, 'credentials.json')

/**
 * Where builds before the account store wrote a single pair; read for migration.
 *
 * Overridable so a test can run against a scratch home: the store consults this
 * file during the one-time import, and without an override a test
 * would silently read the developer's real credential.
 */
export const LEGACY_CREDENTIAL_PATH =
  process.env.DSH_CONNECT_CODEARTS_LEGACY_CREDENTIAL ||
  join(homedir(), '.dsh-connect-codearts', 'credentials.json')

/**
 * Current file for a reader, after taking a one-time legacy snapshot.
 *
 * Legacy files are import sources, never live fallbacks: otherwise changing
 * an account or a scheduler preference in the original plugin would silently
 * change Dock too until its first save.
 *
 * @param {string} name file name inside the config directory.
 * @returns {string[]} the absolute path owned by Dock.
 */
export function configCandidates(name) {
  const target = join(CONFIG_DIR, name)
  try { initializeDataIsolation() } catch (error) {
    // An unrelated import must not block a document Dock already owns. The
    // missing marker keeps failed documents retryable on the next read.
    if (!existsSync(target)) throw error
  }
  return [target]
}

/** A durable boundary also covers files that did not exist at import time. */
export const DATA_ISOLATION_PATH = join(CONFIG_DIR, 'data-isolation-v1.json')

const LEGACY_ACCOUNT_ID = /^(?:[a-f0-9]{16}|browser-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/
const hasSafeCredentialText = (value: unknown) => typeof value === 'string' && value.trim() !== '' && !/[\u0000-\u001f\u007f]/.test(value.trim())

/** Validate the old account shapes before selecting one as a migration source. */
function validLegacyAccount(raw: unknown): string | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const entry = raw as Record<string, any>
  const ak = entry.ak ?? entry.accessKeyId ?? entry.access_key_id ?? entry['Access Key Id']
  const sk = entry.sk ?? entry.secretAccessKey ?? entry.secret_access_key ?? entry['Secret Access Key']
  if (!hasSafeCredentialText(ak) || !hasSafeCredentialText(sk)) return undefined
  if (entry.id !== undefined && (typeof entry.id !== 'string' || !LEGACY_ACCOUNT_ID.test(entry.id))) return undefined
  if (['label', 'accountName', 'account'].some(field => entry[field] !== undefined && typeof entry[field] !== 'string')) return undefined
  if (entry.addedAt !== undefined && (typeof entry.addedAt !== 'number' || !Number.isFinite(entry.addedAt))) return undefined
  if (entry.identityKey !== undefined && (typeof entry.identityKey !== 'string' || !/^[a-f0-9]{64}$/i.test(entry.identityKey))) return undefined

  const hasBrowserFields = entry.authType !== undefined || entry.browserAuth !== undefined || entry.securityToken !== undefined || entry.expiresAt !== undefined
  if (hasBrowserFields) {
    const auth = entry.browserAuth
    if (entry.authType !== 'browser' || typeof entry.securityToken !== 'string' || !entry.securityToken.trim() || /[\u0000-\u001f\u007f]/.test(entry.securityToken) ||
      typeof entry.expiresAt !== 'string' || !Number.isFinite(Date.parse(entry.expiresAt)) ||
      !auth || typeof auth !== 'object' || Array.isArray(auth) ||
      typeof auth.clientId !== 'string' || !/^[A-Za-z0-9._-]{1,100}$/.test(auth.clientId) ||
      !['code', 'ticket'].includes(auth.authorizationMethod)) return undefined
    if (auth.authorizationMethod === 'code' && (typeof auth.refreshToken !== 'string' || auth.refreshToken.trim() === '' ||
      typeof auth.privateKeyPem !== 'string' || !auth.privateKeyPem.includes('PRIVATE KEY'))) return undefined
  }
  const akText = ak.trim()
  return entry.id ?? createHash('sha256').update(akText).digest('hex').slice(0, 16)
}

/**
 * A parseable object is not necessarily an account document. Reject unsupported
 * or malformed sources before choosing them, while leaving their files intact.
 */
function validLegacyCredentialDocument(parsed: unknown): boolean {
  if (Array.isArray(parsed)) {
    const ids = parsed.map(validLegacyAccount)
    return ids.every((id): id is string => id !== undefined) && new Set(ids).size === ids.length
  }
  if (!parsed || typeof parsed !== 'object') return false
  const record = parsed as Record<string, any>
  if (record.version !== undefined && record.version !== 1 && record.version !== 2) return false
  let entries: unknown[]
  if ('accounts' in record || record.version === 2) {
    if (!Array.isArray(record.accounts) || record.version === 1 ||
      record.activeId !== undefined && record.activeId !== null && typeof record.activeId !== 'string' ||
      record.accountAliases !== undefined && (!record.accountAliases || typeof record.accountAliases !== 'object' || Array.isArray(record.accountAliases))) return false
    entries = record.accounts
  } else {
    if ('activeId' in record || 'accountAliases' in record) return false
    entries = [record]
  }
  const ids = entries.map(validLegacyAccount)
  if (!ids.every((id): id is string => id !== undefined) || new Set(ids).size !== ids.length) return false
  if (typeof record.activeId === 'string' && !ids.includes(record.activeId)) {
    const aliases = record.accountAliases as Record<string, unknown> | undefined
    if (!aliases || !LEGACY_ACCOUNT_ID.test(record.activeId)) return false
    const seen = new Set([record.activeId])
    let target = aliases[record.activeId]
    while (typeof target === 'string' && !ids.includes(target) && !seen.has(target)) {
      if (!LEGACY_ACCOUNT_ID.test(target)) return false
      seen.add(target)
      target = aliases[target]
    }
    if (typeof target !== 'string' || !ids.includes(target)) return false
  }
  return true
}

/** Publish a complete snapshot without replacing a concurrently saved Dock file. */
function writeSnapshot(path: string, value: unknown) {
  const temp = `${path}.${randomUUID()}.tmp`
  try {
    writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
    try { linkSync(temp, path) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  } finally {
    try { unlinkSync(temp) } catch {}
  }
}

/**
 * Preserve upgrades without sharing mutable state with the original plugin.
 * Current Dock files always win. Missing files become independent snapshots,
 * including empty defaults; imported automatic jobs need a new explicit opt-in.
 * The marker is written last so an interrupted import can finish on restart.
 */
export function initializeDataIsolation() {
  if (existsSync(DATA_ISOLATION_PATH)) return
  mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 })
  const documents = [
    { name: 'credentials.json', fallback: { version: 2, activeId: null, accounts: [] }, candidates: [LEGACY_CONFIG_CREDENTIAL_PATH, LEGACY_CREDENTIAL_PATH] },
    { name: 'preferences.json', fallback: {}, candidates: [join(LEGACY_CONFIG_DIR, 'preferences.json')] },
    { name: 'checkin-state.json', fallback: { accounts: {}, readFailures: {} }, candidates: [join(LEGACY_CONFIG_DIR, 'checkin-state.json')] },
  ]
  let failure: unknown
  for (const document of documents) {
    const target = join(CONFIG_DIR, document.name)
    if (existsSync(target)) continue
    try {
      let value: any = document.fallback
      let foundCredentialSource = false
      let invalidCredentialSource: string | undefined
      for (const source of document.candidates) {
        try {
          const parsed = JSON.parse(readFileSync(source, 'utf8'))
          if (document.name === 'credentials.json' && !validLegacyCredentialDocument(parsed)) {
            // A bad source must not mask a later usable legacy credential file.
            // Keep scanning; if there is no usable candidate, fail below without
            // writing an empty snapshot over recoverable data.
            invalidCredentialSource ??= source
            continue
          }
          if (!parsed || typeof parsed !== 'object' || document.name !== 'credentials.json' && Array.isArray(parsed)) continue
          value = document.name === 'preferences.json'
            ? { ...parsed, dailyCheckinEnabled: false, accountAutoSwitchEnabled: false }
            : parsed
          // The source plugin cannot opt Dock accounts into automatic routing.
          if (document.name === 'credentials.json' && !Array.isArray(value)) delete value.routing
          foundCredentialSource = document.name === 'credentials.json'
          break
        } catch (error) {
          if (document.name === 'credentials.json' && error instanceof SyntaxError) {
            // A broken migration source is recoverable data, never an empty pool.
            throw Object.assign(new Error('旧账号凭证文件损坏，请恢复后重试。'), { code: 'CREDENTIAL_MIGRATION_CORRUPT', path: source })
          }
          // Missing non-secret state may snapshot empty. A permission or I/O failure
          // must leave this document retryable instead of permanently hiding data.
          if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
      }
      if (document.name === 'credentials.json' && invalidCredentialSource && !foundCredentialSource) {
        throw Object.assign(new Error('旧账号凭证文件结构无效，请恢复后重试。'), { code: 'CREDENTIAL_MIGRATION_CORRUPT', path: invalidCredentialSource })
      }
      writeSnapshot(target, value)
    } catch (error) {
      // Finish independent documents even when an earlier import fails.
      failure ??= error
    }
  }
  if (failure) throw failure
  writeSnapshot(DATA_ISOLATION_PATH, { version: 1, provider: PROVIDER_ID })
}

/** Environment credentials belong exclusively to Dock, checked first. */
export const ENV_AK = 'CODEARTS_DOCK_AK'
export const ENV_SK = 'CODEARTS_DOCK_SK'
export const ENV_TOKEN = 'CODEARTS_DOCK_SECURITY_TOKEN'
