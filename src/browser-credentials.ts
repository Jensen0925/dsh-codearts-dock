/** Resolve browser credentials without ever exchanging a temporary AK as permanent IAM keys. */
import { addBrowserAccount, readStore, type AccountCredentialSnapshot, type StoredAccount } from './accounts.js'
import { refreshBrowserGrant, type BrowserGrant } from './browser-auth.js'
import { createHash } from 'node:crypto'

const refreshing = new Map<string, { signature: string; promise: Promise<StoredAccount> }>()
const blockedRefresh = new Map<string, { signature: string; until: number; message: string; invalid: boolean }>()
function loginError(message: string) { const error = new Error(message); error.name = 'CredentialError'; return error }
function credentialSignature(account: StoredAccount): string {
  return createHash('sha256').update(JSON.stringify([
    account.ak, account.sk, account.securityToken, account.expiresAt, account.browserAuth,
  ])).digest('hex')
}

/** A cancelled caller stops waiting without cancelling other callers' renewal. */
function waitForRefresh(work: Promise<StoredAccount>, signal?: AbortSignal): Promise<StoredAccount> {
  if (!signal) return work
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason ?? new Error('请求已取消'))
    if (signal.aborted) { abort(); return }
    signal.addEventListener('abort', abort, { once: true })
    void work.then(account => { signal.removeEventListener('abort', abort); signal.aborted ? abort() : resolve(account) },
      error => { signal.removeEventListener('abort', abort); reject(error) })
  })
}

export async function resolveBrowserAccount(account: StoredAccount, options: { fetch?: typeof fetch; signal?: AbortSignal } = {}): Promise<StoredAccount> {
  options.signal?.throwIfAborted()
  const current = readStore().accounts.find(item => item.id === account.id)
  if (!current || current.authType !== 'browser' || !current.securityToken || !current.expiresAt || !current.browserAuth) throw loginError('浏览器账号已移除或不完整，请重新授权。')
  const expires = Date.parse(current.expiresAt)
  if (!Number.isFinite(expires)) throw loginError('浏览器授权有效期无效，请重新授权。')
  if (expires > Date.now() + 300_000) return current
  if (!current.browserAuth.refreshToken || !current.browserAuth.privateKeyPem) {
    if (expires > Date.now()) return current
    throw loginError('浏览器授权已过期，请在「添加账号 → 浏览器授权」重新登录。')
  }
  const signature = credentialSignature(current)
  const pending = refreshing.get(current.id)
  if (pending?.signature === signature) return waitForRefresh(pending.promise, options.signal)
  const expectedCredentials: AccountCredentialSnapshot = {
    ak: current.ak, sk: current.sk, securityToken: current.securityToken,
    authType: current.authType, expiresAt: current.expiresAt,
    browserAuth: current.browserAuth,
  }
  const blocked = blockedRefresh.get(current.id)
  if (blocked && blocked.signature === signature && Date.now() < blocked.until) throw blocked.invalid ? loginError(blocked.message) : new Error(blocked.message)
  const work = (async () => {
    try {
      const grant: BrowserGrant = { ak: current.ak, sk: current.sk, securityToken: current.securityToken!, expiration: current.expiresAt!, ...current.browserAuth! }
      const renewed = await refreshBrowserGrant(grant, { fetch: options.fetch, signal: AbortSignal.timeout(30_000) })
      const result = await addBrowserAccount(renewed, { id: current.id, expectedRefreshToken: current.browserAuth!.refreshToken, expectedCredentials })
      if (blockedRefresh.get(current.id)?.signature === signature) blockedRefresh.delete(current.id)
      return result.account
    } catch (error) {
      // Fixed messages only: neither upstream text nor refresh material reaches diagnostics.
      const invalid = (error as { upstreamCode?: string })?.upstreamCode === 'invalid_grant' || (error as { httpStatus?: number })?.httpStatus === 401
      const message = invalid ? '浏览器授权已失效，请重新登录。' : '浏览器授权续期失败，请稍后重试或重新登录。'
      try {
        const latest = readStore().accounts.find(account => account.id === current.id)
        if (latest && credentialSignature(latest) === signature) {
          blockedRefresh.set(current.id, { signature, until: invalid ? Infinity : Date.now() + 30_000, message, invalid })
        }
      } catch { /* A stale refresh failure must not replace the original error. */ }
      throw invalid ? loginError(message) : new Error(message)
    }
  })().finally(() => { if (refreshing.get(current.id)?.promise === work) refreshing.delete(current.id) })
  refreshing.set(current.id, { signature, promise: work })
  return waitForRefresh(work, options.signal)
}
