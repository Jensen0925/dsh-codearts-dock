/** Verify principal identity before reconciling credentials from different sources. */
import { readAccountIdentity } from './account.js'
import { accountIdOf, accountIdentityKey, maskKey, readStore, rememberAccountIdentity, type AccountIdentity, type AccountInput, type StoredAccount } from './accounts.js'
import { refreshBrowserGrant, type BrowserGrant } from './browser-auth.js'
import { resolveBrowserAccount } from './browser-credentials.js'
import { MadaoClient } from './gateway.js'
import { getSts } from './sts.js'

type LookupOptions = { gateway?: string; signal?: AbortSignal; readOnly?: boolean; fetch?: typeof fetch }
const sameCredentials = (one: AccountInput, two: AccountInput) => one.ak === two.ak && one.sk === two.sk && one.securityToken === two.securityToken && one.authType === two.authType
const verificationError = () => new Error('无法确认账号身份，未保存凭证，请检查授权后重试。')

/** All identity requests are bounded, signed, and refuse redirects. */
async function identify(input: AccountInput, options: LookupOptions, stored = false) {
  options.signal?.throwIfAborted()
  const signal = options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000)
  const fetcher: typeof fetch = (url, init) => (options.fetch ?? globalThis.fetch)(url, { ...init, redirect: 'error', signal })
  let entry = input
  let triple: { ak: string; sk: string; securityToken: string }
  if (input.authType === 'browser') {
    if (options.readOnly) {
      // Refresh-token exchange rotates upstream state even when nothing is saved locally.
      if (!input.expiresAt || !Number.isFinite(Date.parse(input.expiresAt)) || Date.parse(input.expiresAt) <= Date.now()) throw verificationError()
    } else if (stored) entry = await resolveBrowserAccount(input as StoredAccount, { signal, fetch: options.fetch })
    else if (!input.expiresAt || !Number.isFinite(Date.parse(input.expiresAt)) || Date.parse(input.expiresAt) <= Date.now() + 300_000) {
      if (input.browserAuth?.authorizationMethod === 'code' && input.browserAuth.refreshToken && input.browserAuth.privateKeyPem) {
        const grant: BrowserGrant = { ak: input.ak, sk: input.sk, securityToken: input.securityToken!, expiration: input.expiresAt!, ...input.browserAuth }
        const renewed = await refreshBrowserGrant(grant, { fetch: fetcher, signal })
        entry = { ...input, ak: renewed.ak, sk: renewed.sk, securityToken: renewed.securityToken, expiresAt: renewed.expiration,
          browserAuth: { clientId: renewed.clientId, authorizationMethod: renewed.authorizationMethod,
            refreshToken: renewed.refreshToken, privateKeyPem: renewed.privateKeyPem } }
      } else if (!input.expiresAt || !Number.isFinite(Date.parse(input.expiresAt)) || Date.parse(input.expiresAt) <= Date.now()) throw verificationError()
    }
    if (!entry.securityToken) throw verificationError()
    triple = { ak: entry.ak, sk: entry.sk, securityToken: entry.securityToken }
  } else {
    const sts = await getSts(input.ak, input.sk, 3600, fetcher)
    triple = { ak: sts.ak, sk: sts.sk, securityToken: sts.securityToken }
  }
  const identity = await readAccountIdentity(new MadaoClient({ credentials: triple, gateway: options.gateway, fetch: fetcher }))
  return { entry, identity, identityKey: accountIdentityKey(identity) }
}

/** Unknown old credentials must not cause an unconfirmed duplicate to be added. */
export async function resolveExistingAccountIdentities(keys: string[], options: LookupOptions = {}, proofs: Array<{ entry: AccountInput; identity: AccountIdentity }> = []) {
  const snapshot = readStore()
  const identities = new Map<string, string>()
  for (const previous of snapshot.accounts.filter(account => !account.identityKey)) {
    options.signal?.throwIfAborted()
    try {
      // A newly verified replacement SK proves the owner of that same permanent AK,
      // even when the stored old SK is no longer valid.
      const proof = proofs.find(value => value.entry.authType !== 'browser' && previous.authType !== 'browser' && value.entry.ak === previous.ak)
      const result = proof ? { entry: previous, identity: proof.identity, identityKey: accountIdentityKey(proof.identity) } : await identify(previous, options, true)
      if (options.readOnly) identities.set(previous.id, result.identityKey)
      else {
        const expected = previous.authType === 'browser' ? result.entry : previous
        await rememberAccountIdentity(previous.id, result.identity, expected, { signal: options.signal })
      }
    } catch {
      options.signal?.throwIfAborted()
    }
  }
  options.signal?.throwIfAborted()
  const latest = readStore()
  const accounts = latest.accounts.map(account => ({ ...account,
    ...(!account.identityKey && identities.has(account.id) && snapshot.accounts.some(old => old.id === account.id && sameCredentials(old, account))
      ? { identityKey: identities.get(account.id) } : {}),
  }))
  const known = new Set(accounts.map(account => account.identityKey).filter(Boolean))
  // A concurrent replacement can retain the same local ID while invalidating
  // a successful lookup. Only the current credentials can be considered known.
  const hasUnknown = accounts.some(account => !account.identityKey)
  return { store: { ...latest, accounts }, unconfirmedDuplicate: hasUnknown && keys.some(key => !known.has(key)) }
}

/** Imported hashes are claims; only authenticated upstream identity may drive a merge. */
export async function prepareAccountEntries(entries: AccountInput[], options: LookupOptions = {}) {
  const verified: AccountInput[] = []
  const proofs: Array<{ entry: AccountInput; identity: AccountIdentity }> = []
  for (const [index, input] of entries.entries()) {
    if (!input.ak?.trim() || !input.sk?.trim()) throw new Error('Access Key ID 和 Secret Access Key 都要填。')
    const entry = { ...input, ak: input.ak.trim(), sk: input.sk.trim() }
    try {
      const result = await identify(entry, options)
      if (entry.identityKey && entry.identityKey !== result.identityKey) throw verificationError()
      verified.push({ ...result.entry, identityKey: result.identityKey })
      proofs.push({ entry: result.entry, identity: result.identity })
    } catch {
      options.signal?.throwIfAborted()
      if (!options.readOnly && entry.authType === 'browser') {
        throw new Error(`第 ${index + 1} 个账号续期或身份验证失败，本批账号未导入，请检查授权后重试。`)
      }
      throw verificationError()
    }
  }
  const keys = [...new Set(verified.map(entry => entry.identityKey).filter((key): key is string => Boolean(key)))]
  const existing = keys.length ? await resolveExistingAccountIdentities(keys, options, proofs) : { store: readStore(), unconfirmedDuplicate: false }
  if (existing.unconfirmedDuplicate) throw new Error('已有账号身份暂时无法确认，未新增账号，请重试。')
  for (const entry of verified) {
    const targetId = entry.id && (existing.store.accountAliases?.[entry.id] ?? entry.id)
    const target = targetId && existing.store.accounts.find(account => account.id === targetId)
    if (target && (target.identityKey && entry.identityKey && target.identityKey !== entry.identityKey ||
      target.ak !== entry.ak && (!target.identityKey || target.identityKey !== entry.identityKey))) throw verificationError()
  }
  return { entries: verified, store: existing.store }
}

/** A preview can list a renewable backup without rotating its refresh token.
 * Keep unverified rows out of identity resolution and all duplicate checks.
 * Confirmation always reprocesses the original file through prepareAccountEntries. */
export async function previewAccountEntries(entries: AccountInput[], options: Omit<LookupOptions, 'readOnly'> = {}) {
  options.signal?.throwIfAborted()
  const now = Date.now()
  const pending = new Set<AccountInput>()
  for (const [index, entry] of entries.entries()) {
    if (entry.authType !== 'browser' || !entry.expiresAt) continue
    const expiresAt = Date.parse(entry.expiresAt)
    if (!Number.isFinite(expiresAt) || expiresAt > now) continue
    const auth = entry.browserAuth
    if (auth?.authorizationMethod !== 'code' || !auth.refreshToken?.trim() || !auth.privateKeyPem?.includes('PRIVATE KEY')) {
      throw new Error(`第 ${index + 1} 个账号的浏览器授权已过期且无法续期，请重新登录。`)
    }
    pending.add(entry)
  }
  const { store, entries: verified } = await prepareAccountEntries(entries.filter(entry => !pending.has(entry)), { ...options, readOnly: true })
  const known = new Set(store.accounts.map(account => account.id))
  const knownKeys = new Set(store.accounts.map(account => account.ak))
  const knownIdentities = new Set(store.accounts.map(account => account.identityKey).filter(Boolean))
  let next = 0
  return entries.map((entry, index) => {
    const row = { index, label: entry.label ?? null, akMasked: maskKey(entry.ak) }
    if (pending.has(entry)) return { ...row, verificationPending: true }
    const account = verified[next++]
    const id = account.id ?? accountIdOf(account.ak)
    const existing = known.has(id) || knownKeys.has(account.ak) || Boolean(account.identityKey && knownIdentities.has(account.identityKey))
    known.add(id)
    knownKeys.add(account.ak)
    if (account.identityKey) knownIdentities.add(account.identityKey)
    return { ...row, existing }
  })
}
