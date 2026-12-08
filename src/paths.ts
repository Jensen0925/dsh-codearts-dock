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
import { existsSync, linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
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
      for (const source of document.candidates) {
        try {
          const parsed = JSON.parse(readFileSync(source, 'utf8'))
          if (document.name === 'credentials.json' && (!parsed || typeof parsed !== 'object')) {
            throw Object.assign(new Error('旧账号凭证文件结构无效，请恢复后重试。'), { code: 'CREDENTIAL_MIGRATION_CORRUPT', path: source })
          }
          if (!parsed || typeof parsed !== 'object' || document.name !== 'credentials.json' && Array.isArray(parsed)) continue
          value = document.name === 'preferences.json'
            ? { ...parsed, dailyCheckinEnabled: false, accountAutoSwitchEnabled: false }
            : parsed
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
