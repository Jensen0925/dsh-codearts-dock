/**
 * Credential resolution and the STS cache.
 *
 * The gateway needs three values — AK, SK, and a security token. What a user
 * actually has falls into one of three cases:
 *
 *   A. a permanent AK/SK pair      -> exchanged for STS at runtime, renewed
 *   B. an already-exchanged triple -> used directly, refreshed when it expires
 *   C. nothing configured          -> borrowed from the CodeArts client's
 *                                    local sign-in state
 *
 * Sources are tried in that order, and each candidate is *verified* before
 * it is adopted: a file that still exists but whose key was disabled would
 * otherwise leave the user stuck on a source that can never work.
 */

import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { getSts } from './sts.js'
import { activeAccount, clearAccounts, defaultLabel, locateStore, normaliseStore, saveActiveAccount } from './accounts.js'
import { resolveBrowserAccount } from './browser-credentials.js'
import {
  CONFIG_DIR,
  CREDENTIAL_PATH,
  ENV_AK,
  ENV_SK,
  ENV_TOKEN,
  LEGACY_CONFIG_CREDENTIAL_PATH,
  LEGACY_CREDENTIAL_PATH,
} from './paths.js'

type StoredKey = {
  ak: string
  sk: string
  securityToken?: string
  expiresAt?: string | number
  account?: string
}
type CredentialCandidate = {
  key: StoredKey
  source: 'env' | 'file' | 'legacy-file' | 'codearts' | 'config'
  label: string
  accountId?: string
  browser?: boolean
}
export type ResolvedCredential = {
  key: StoredKey & { securityToken: string }
  source: CredentialCandidate['source']
  label: string
  expiresAtMs?: number
  accountId?: string
}

// Re-exported so callers that imported these from here keep working.
export {
  CONFIG_DIR,
  CREDENTIAL_PATH,
  ENV_AK,
  ENV_SK,
  ENV_TOKEN,
  LEGACY_CONFIG_CREDENTIAL_PATH,
  LEGACY_CREDENTIAL_PATH,
}

/** A user-facing credential failure with actionable text. */
export class CredentialError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CredentialError'
  }
}

/**
 * @typedef {object} StoredKey
 * @property {string} ak access key id.
 * @property {string} sk secret access key.
 * @property {string} [securityToken] a pre-exchanged token, when the source supplies one.
 * @property {string|number} [expiresAt] token expiry.
 * @property {string} [account] account name, when known.
 */

/**
 * @typedef {object} CredentialCandidate
 * @property {StoredKey} key the credential values.
 * @property {'env'|'file'|'legacy-file'|'codearts'|'config'} source which source produced it.
 * @property {string} label human-readable description for the settings page.
 */

/**
 * Read the plugin's saved credentials, tolerating every field spelling.
 * @param {string} [path] file to read.
 * @returns {StoredKey|null} the parsed key, or null when absent.
 */
export function readSavedCredentials(path = CREDENTIAL_PATH) {
  if (path === CREDENTIAL_PATH) {
    const located = locateStore()
    return located.error ? null : normaliseKey(activeAccount(located.store))
  }
  try { return normaliseKey(activeAccount(normaliseStore(JSON.parse(readFileSync(path, 'utf8'))))) } catch { return null }
}

/** Accept the field spellings a user may paste from the Huawei console. */
function normaliseKey(parsed: any): StoredKey | null {
  if (parsed === null || typeof parsed !== 'object') return null
  const ak = parsed.ak ?? parsed.accessKeyId ?? parsed.access_key_id ?? parsed['Access Key Id']
  const sk = parsed.sk ?? parsed.secretAccessKey ?? parsed.secret_access_key ?? parsed['Secret Access Key']
  if (!ak || !sk) return null
  const securityToken = parsed.securityToken ?? parsed.security_token ?? parsed.token
  return {
    ak: String(ak).trim(),
    sk: String(sk).trim(),
    ...(securityToken ? { securityToken: String(securityToken) } : {}),
    ...(parsed.expiresAt ? { expiresAt: parsed.expiresAt } : {}),
    ...(parsed.account ? { account: String(parsed.account) } : {}),
  }
}

/** Which sources exist, most durable first. */
export function listCandidates(stopAfter?: CredentialCandidate['source'], snapshot?: ReturnType<typeof locateStore>): CredentialCandidate[] {
  const candidates: CredentialCandidate[] = []

  const envAk = process.env[ENV_AK]?.trim()
  const envSk = process.env[ENV_SK]?.trim()
  if (envAk && envSk) {
    const token = process.env[ENV_TOKEN]?.trim()
    candidates.push({
      key: { ak: envAk, sk: envSk, ...(token ? { securityToken: token } : {}) },
      source: 'env',
      label: `环境变量 ${ENV_AK} / ${ENV_SK}`,
    })
  }
  if (stopAfter === 'env') return candidates

  // Only the account explicitly selected by the user serves requests.
  // The store reports the private Dock snapshot's actual path for diagnostics.
  const located = snapshot ?? locateStore()
  const active = activeAccount(located.store)
  if (active) {
    candidates.push({
      key: { ak: active.ak, sk: active.sk, ...(active.accountName ? { account: active.accountName } : {}),
        ...(active.authType === 'browser' ? { securityToken: active.securityToken, expiresAt: active.expiresAt } : {}) },
      source: 'file',
      label: `账号「${active.label ?? defaultLabel(active.ak)}」（${located.path ?? CREDENTIAL_PATH}）`,
      accountId: active.id,
      ...(active.authType === 'browser' ? { browser: true } : {}),
    })
  }
  // A damaged selected store cannot silently select another billing identity.
  if (stopAfter === 'file' || located.error) return candidates

  const borrowed = readCodeArtsSignIn()
  if (borrowed) {
    candidates.push({
      key: borrowed.key,
      source: 'codearts',
      label: `码道客户端登录态（${borrowed.where}）`,
    })
  }

  return candidates
}

/**
 * Read current CodeArts state through SQLite, including committed WAL changes.
 * Runtimes without the supported built-in reader leave this source unavailable;
 * raw pages and deleted rows must never become authentication credentials.
 */
export function readCodeArtsSignIn(minRemainingMs = 5 * 60 * 1000): {
  key: StoredKey
  where: string
  expiresAtMs: number | null
} | null {
  let DatabaseSync: typeof import('node:sqlite').DatabaseSync
  try { ({ DatabaseSync } = requireSqlite('node:sqlite')) } catch { return null }
  for (const path of candidateStateFiles()) {
    let database: InstanceType<typeof DatabaseSync> | undefined
    try {
      database = new DatabaseSync(path, { readOnly: true, timeout: 100, allowExtension: false })
      const rows = database.prepare(`SELECT CAST(value AS TEXT) AS value FROM ItemTable
        WHERE length(value) <= 1048576 AND instr(CAST(value AS TEXT), ?) > 0 LIMIT 64`).all(SIGN_IN_ID)
      for (const row of rows) {
        if (typeof row.value !== 'string') continue
        const found = parseSignInValue(row.value, path)
        if (!found || found.expiresAtMs - Date.now() < minRemainingMs) continue
        return found
      }
    } catch {
      // Missing, locked, corrupt, encrypted, or unsupported state is unavailable.
    } finally { try { database?.close() } catch {} }
  }
  return null
}

const requireSqlite = createRequire(import.meta.url)
const SIGN_IN_ID = 'huawei-cloud-authentication'

/** Parse complete JSON values; never combine fields from adjacent records. */
function parseSignInValue(raw: string, where: string) {
  let visited = 0
  const find = (value: unknown, depth = 0): { key: StoredKey; where: string; expiresAtMs: number } | null => {
    if (depth > 12 || ++visited > 4096) return null
    if (typeof value === 'string') {
      try { return find(JSON.parse(value), depth + 1) } catch { return null }
    }
    if (!value || typeof value !== 'object') return null
    const entry = value as Record<string, any>
    if (!Array.isArray(entry) && entry.id === SIGN_IN_ID) {
      const data = entry.originData ?? entry
      const { accessKey: ak, secretKey: sk, securityToken, expiresAt } = data
      if ([ak, sk, securityToken].some(value => typeof value !== 'string' || !value.trim() || /[\u0000-\u001f\u007f]/.test(value)) ||
        typeof expiresAt !== 'string' || !Number.isFinite(Date.parse(expiresAt))) return null
      const expiresAtMs = Date.parse(expiresAt)
      return { key: { ak, sk, securityToken, expiresAt: expiresAtMs,
        ...(typeof data.account?.label === 'string' ? { account: data.account.label } : {}) }, where, expiresAtMs }
    }
    for (const child of Object.values(entry)) {
      const found = find(child, depth + 1)
      if (found) return found
    }
    return null
  }
  try { return find(JSON.parse(raw)) } catch { return null }
}

/** The locations the CodeArts client has used for its state database. */
function candidateStateFiles(): string[] {
  const home = homedir()
  const appData = process.env.APPDATA ?? join(home, 'AppData', 'Roaming')
  const roots = [
    appData,
    join(home, '.config'),
    join(home, 'Library', 'Application Support'),
    join(home, 'AppData', 'Roaming'),
  ]
  const names = ['codearts-agent', 'CodeArts Agent', 'codearts']
  const files: string[] = []
  for (const root of roots) {
    for (const name of names) {
      files.push(join(root, name, 'User', 'globalStorage', 'state.vscdb'))
    }
  }
  return [...new Set(files)]
}

/**
 * Save a permanent AK/SK pair so it survives a restart.
 * @param {string} ak access key id.
 * @param {string} sk secret access key.
 * @returns {Promise<StoredKey>} the saved key.
 */
export async function saveCredentials(ak: string, sk: string): Promise<StoredKey> {
  const trimmedAk = (ak ?? '').trim()
  const trimmedSk = (sk ?? '').trim()
  if (!trimmedAk || !trimmedSk) {
    throw new CredentialError('Access Key ID 和 Secret Access Key 都要填。')
  }

  const key = { ak: trimmedAk, sk: trimmedSk }
  await saveActiveAccount(key)
  return key
}

/**
 * Remove the saved credentials.
 * Keep an empty current store so read-only legacy sources cannot restore it.
 * @returns {Promise<void>} resolves when the empty store is durable.
 */
export async function clearCredentials() {
  await clearAccounts()
}

/** Mask a key for display: enough to recognise, not enough to reuse. */
export function maskKey(value) {
  if (!value) return ''
  const text = String(value)
  if (text.length <= 8) return `${text.slice(0, 2)}****`
  return `${text.slice(0, 4)}…${text.slice(-4)}`
}

/**
 * A credential provider that resolves a usable triple and renews it before
 * expiry, so a long session never signs with a dead token.
 */
export class CredentialProvider {
  private renewMarginMs: number
  private cached: ResolvedCredential | null
  private resolvedFrom: CredentialCandidate | null
  private pending: Promise<ResolvedCredential> | null
  private renewTimer: NodeJS.Timeout | null
  private lastError: string | null
  private generation = 0
  private candidateSignature: string | null = null
  private disposed = false
  /**
   * @param {object} [options] provider options.
   * @param {number} [options.renewMarginMs] renew this early; 10 minutes default.
   */
  constructor(options: { renewMarginMs?: number } = {}) {
    this.renewMarginMs = options.renewMarginMs ?? 600_000
    this.cached = null
    this.resolvedFrom = null
    this.pending = null
    this.renewTimer = null
    this.lastError = null
  }

  /**
   * Resolve a credential triple, using a cached one while it is fresh.
   * Concurrent callers share one resolution.
   * @returns {Promise<{key: StoredKey, source: string, label: string}>} the credential.
   */
  async resolve(): Promise<ResolvedCredential> {
    if (this.disposed) throw new CredentialError('凭证服务已停止')
    if (this.pending) return this.pending
    const pending = this.#resolveCandidates(this.generation).finally(() => {
      if (this.pending === pending) this.pending = null
    })
    this.pending = pending
    return pending
  }

  async #resolveCandidates(generation: number): Promise<ResolvedCredential> {
    // A lower-priority desktop database cannot supersede a live env/file key.
    // Recheck only the selected source and everything above it on cache hits.
    if (this.cached && this.#isFresh() && this.candidateSignature === JSON.stringify(listCandidates(this.resolvedFrom?.source))) return this.cached
    this.#clearResolved()
    return this.#resolveUncached(listCandidates(), generation)
  }

  /** Whether the cached triple is still usable with margin. */
  #isFresh() {
    if (!this.cached) return false
    if (this.cached.expiresAtMs === undefined) return true
    return Date.now() < this.cached.expiresAtMs - this.renewMarginMs
  }

  /** Try each source in order, adopting the first that verifies. */
  async #resolveUncached(candidates: CredentialCandidate[], generation: number): Promise<ResolvedCredential> {
    if (candidates.length === 0) {
      const located = locateStore()
      if (located.error) {
        this.lastError = located.error.message
        throw located.error
      }
      throw new CredentialError(
        '未找到码道凭证。任选其一：\n' +
          `  A) 环境变量 ${ENV_AK} / ${ENV_SK}\n` +
          `  B) 在「设置 → 码道」填写永久 AK/SK（写入 ${CREDENTIAL_PATH}）\n` +
          '  C) 打开一次码道客户端并确认已登录 —— 插件会自动借用它的登录态\n' +
          'ak/sk 是华为云 IAM 访问密钥（控制台 → 我的凭证 → 访问密钥）；STS 临时令牌由插件自动换取。',
      )
    }

    const failures: string[] = []
    for (const candidate of candidates) {
      let resolved: ResolvedCredential
      try {
        resolved = await this.#verify(candidate)
      } catch (error) {
        if (generation !== this.generation) return this.resolve()
        // A failure for an account that was replaced during verification
        // cannot justify falling back or reporting the new account as invalid.
        if (!this.#candidateStillAllowed(candidate, candidates)) {
          this.invalidate()
          return this.resolve()
        }
        failures.push(`${candidate.label} → ${error instanceof Error ? error.message : String(error)}`)
        continue
      }
      // A settings change or manual switch can happen while IAM is pending.
      // Let that newer selection win for both this caller and the cache.
      if (generation !== this.generation) return this.resolve()
      if (!this.#candidateStillAllowed(candidate, candidates)) {
        this.invalidate()
        return this.resolve()
      }
      this.cached = resolved
      this.resolvedFrom = candidate
      this.candidateSignature = JSON.stringify(listCandidates(candidate.source))
      this.lastError = null
      this.#scheduleRenewal()
      return resolved
    }

    if (generation !== this.generation) return this.resolve()
    this.lastError = `所有凭证来源都不可用：\n${failures.map((line) => `  ${line}`).join('\n')}`
    throw new CredentialError(this.lastError)
  }

  /** Exchange (or accept) one candidate's credentials. */
  async #verify(candidate: CredentialCandidate): Promise<ResolvedCredential> {
    if (candidate.browser && candidate.accountId) {
      const located = locateStore()
      if (located.error) throw located.error
      const stored = located.store.accounts.find(account => account.id === candidate.accountId)
      if (!stored) throw new CredentialError('浏览器账号已移除，请重新授权。')
      const account = await resolveBrowserAccount(stored)
      candidate.key = { ak: account.ak, sk: account.sk, securityToken: account.securityToken, expiresAt: account.expiresAt,
        ...(account.accountName ? { account: account.accountName } : {}) }
    }
    const key = candidate.key

    // A pre-exchanged triple is used as-is; nothing to verify offline.
    if (key.securityToken) {
      if (key.expiresAt !== undefined && (toEpochMs(key.expiresAt) === null || toEpochMs(key.expiresAt)! <= Date.now())) throw new CredentialError('临时凭证已过期，请重新登录。')
      return {
        key: { ...key, securityToken: key.securityToken },
        source: candidate.source,
        label: candidate.label,
        expiresAtMs: toEpochMs(key.expiresAt) ?? undefined,
        ...(candidate.accountId ? { accountId: candidate.accountId } : {}),
      }
    }

    // A permanent pair is exchanged now, which both verifies it and yields
    // the token every later request signs with.
    const sts = await getSts(key.ak, key.sk)
    return {
      key: { ak: sts.ak, sk: sts.sk, securityToken: sts.securityToken, account: key.account },
      source: candidate.source,
      label: candidate.label,
      expiresAtMs: toEpochMs(sts.expiresAt) ?? Date.now() + 3600_000,
      ...(candidate.accountId ? { accountId: candidate.accountId } : {}),
    }
  }

  /** Renew the cached triple before it expires. */
  #scheduleRenewal() {
    if (this.renewTimer) {
      clearTimeout(this.renewTimer)
      this.renewTimer = null
    }
    if (!this.cached?.expiresAtMs) return
    // Node clamps a setTimeout over 2^31-1 to 1ms; an explicitly long-lived
    // credential would then re-verify in a busy loop. Cap and re-arm instead.
    const delay = Math.min(2_147_483_647, Math.max(60_000, this.cached.expiresAtMs - Date.now() - this.renewMarginMs))
    // `unref` keeps a pending renewal from holding the Host process open.
    this.renewTimer = setTimeout(() => {
      this.cached = null
      void this.resolve().catch(() => {
        // A failed renewal is retried on the next request instead of
        // surfacing here, where nothing could act on it.
      })
    }, delay)
    this.renewTimer.unref?.()
  }

  #clearResolved() {
    this.cached = null
    this.candidateSignature = null
    this.resolvedFrom = null
    this.lastError = null
    if (this.renewTimer) {
      clearTimeout(this.renewTimer)
      this.renewTimer = null
    }
  }

  /** Drop the cached credential, forcing the next call to re-resolve. */
  invalidate() {
    this.generation += 1
    this.pending = null
    this.#clearResolved()
  }

  /** Recheck the chosen credentials and every higher-priority source after IAM. */
  #candidateStillAllowed(candidate: CredentialCandidate, candidates: CredentialCandidate[]): boolean {
    const current = listCandidates(candidate.source)
    const index = candidates.indexOf(candidate)
    // A new or rotated higher-priority source must get its own verification,
    // even when the lower-priority account we just resolved still exists.
    return candidates.slice(0, index + 1).every((expected, position) => {
      const entry = current[position]
      return entry && entry.source === expected.source && entry.accountId === expected.accountId &&
        entry.key.ak === expected.key.ak && entry.key.sk === expected.key.sk &&
        entry.key.securityToken === expected.key.securityToken && entry.key.expiresAt === expected.key.expiresAt
    })
  }

  /** Stop the renewal timer; call when the plugin unloads. */
  dispose() {
    this.disposed = true
    this.invalidate()
  }

  /** The last resolution failure, for the settings page. */
  get errorText() {
    return this.lastError
  }

  /** The store id of the account now serving, when it came from the store. */
  get accountId() {
    return this.resolvedFrom?.accountId
  }

  /** Which source produced the current credential. */
  get source() {
    return this.resolvedFrom?.source
  }

  /** A description of the current source, for the settings page. */
  get sourceLabel() {
    return this.resolvedFrom?.label
  }
}

/** Accept an ISO-8601 string or a number as epoch milliseconds. */
function toEpochMs(value) {
  if (value === undefined || value === null || value === '') return null
  if (typeof value === 'number') return value < 1e12 ? value * 1000 : value
  const parsed = Date.parse(String(value))
  return Number.isNaN(parsed) ? null : parsed
}
