/** OfficeAce browser flow. Only a login started here may create a grant. */
import { createHash, createPrivateKey, randomUUID, type KeyObject } from 'node:crypto'
import { waitWithSignal } from '../adapter.js'
import { createDpopKey, createPkce, dpopProof, parseCredentials, TOKEN_URL, type Token } from '../browser-auth.js'
import { readResponseText } from '../http-response.js'
import { InputError, StateConflictError } from '../preferences.js'
import { signRequest } from '../protocol/sign.js'
import { authorizationFailure } from './contract.js'
import { OfficeAceClient } from './transport.js'
import { sameNativeRevision, type NativeAccount, type OfficeAceStore } from './store.js'

const CLAW = 'https://agentarts.cn-southwest-2.myhuaweicloud.com/v1/claw'
const CALLBACK = CLAW + '/auth/callback'
const CLIENT_ID = 'pdp5_for_agentarts'
const LOGIN_LIFETIME = 10 * 60_000
export class OfficeLoginError extends InputError {
  constructor(readonly code: 'no_subscription' | 'different_account' | 'timeout' | 'unsupported_gateway' | 'auth_failed', message: string) {
    super(message)
  }
}
const invalidLogin = () => new OfficeLoginError('timeout', '果办授权已取消或过期，请重新登录')
const expired = () => new InputError('果办授权已过期，请使用华为云账号重新登录果办')
const printable = (s: unknown, limit = 65536): s is string =>
  typeof s === 'string' && s.length <= limit && /^[\x21-\x7e]+$/.test(s)

type CloudToken = Token & { projectId?: string }
export type Grant = { subject: string; proof: string; token: CloudToken }
type Access = { client: OfficeAceClient; subject: string; label: string; catalog: (signal: AbortSignal) => Promise<Record<string, unknown>[]> }
type Login = {
  id: string; state: string; key: KeyObject; verifier: string; controller: AbortController
  expiresAt: number; previous?: NativeAccount; busy: boolean
  accountIds: ReadonlyMap<string, string>
}

/** Expired grants remain readable after a restart so the owner can reauthorize. */
export function readGrant(value: any): Grant {
  const t = value?.token
  if (typeof value?.subject !== 'string' || !/^[a-f0-9]{64}$/.test(value.subject) || !printable(value?.proof, 1024)
    || !printable(t?.ak) || !printable(t.sk) || !printable(t.securityToken)
    || !printable(t.expiration, 80) || !Number.isFinite(Date.parse(t.expiration))
    || (t.refreshToken !== '' && !printable(t.refreshToken))
    || (t.projectId !== undefined && !printable(t.projectId, 256))) throw expired()
  proofKey(value.proof)
  return { subject: value.subject, proof: value.proof, token: {
    ak: t.ak, sk: t.sk, securityToken: t.securityToken, expiration: t.expiration, refreshToken: t.refreshToken, projectId: t.projectId,
  } }
}

function proofKey(proof: string) {
  const key = createPrivateKey({ key: Buffer.from(proof, 'base64'), format: 'der', type: 'pkcs8' })
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw expired()
  return key
}

async function request(url: string, init: RequestInit, signal: AbortSignal, failure: string, poll = false) {
  const live = AbortSignal.any([signal, AbortSignal.timeout(15_000)])
  try {
    live.throwIfAborted()
    const options = { ...init, signal: live, redirect: 'error', credentials: 'omit', cache: 'no-store' } as const
    const response = await waitWithSignal(fetch(url, options).then(response => {
      if (live.aborted) {
        void response.body?.cancel().catch(() => {})
        live.throwIfAborted()
      }
      return response
    }), live)
    if (response.redirected || !response.ok || [202, 204, 206].includes(response.status)) {
      void response.body?.cancel().catch(() => {})
      if (poll && !response.redirected && [202, 204, 404].includes(response.status)) return null
      throw new InputError(failure + '（HTTP ' + response.status + '）')
    }
    const text = await readResponseText(response, 256 * 1024, live)
    live.throwIfAborted()
    if (!text.trim() && poll) return null
    const dto = JSON.parse(text)
    if (authorizationFailure(dto, poll)) throw new InputError(failure)
    return dto
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof InputError) throw error
    throw new InputError(failure)
  }
}

async function exchange(key: KeyObject, params: Record<string, string>, signal: AbortSignal, previous?: CloudToken): Promise<CloudToken> {
  const failure = params.grant_type === 'refresh_token' ? '果办续期失败，请重新登录' : '果办授权验证失败，请重新登录'
  const dto = await request(TOKEN_URL, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', DPoP: dpopProof(key) },
    body: new URLSearchParams({ client_id: CLIENT_ID, ...params }).toString(),
  }, signal, failure)
  try {
    const token = parseCredentials(dto)
    // OAuth servers commonly omit fields that did not change on a refresh.
    const projectId = dto.credentials.project_id || previous?.projectId
    const refreshToken = dto.refresh_token ?? previous?.refreshToken ?? ''
    if (![token.ak, token.sk, token.securityToken].every(s => printable(s)) || (projectId && !printable(projectId, 256))
      || (refreshToken !== '' && !printable(refreshToken))) throw expired()
    return { ...token, expiration: new Date(token.expiration).toISOString(), projectId, refreshToken }
  } catch { throw new InputError(failure) }
}

/** Read permissions, without creating a subscription or accepting any agreement. */
async function permission(token: CloudToken, signal: AbortSignal): Promise<Access> {
  const url = new URL(CLAW + '/client-permission-validate')
  const { Host: _host, ...headers } = signRequest({
    url, method: 'GET', credentials: token, projectId: token.projectId, contentType: 'application/json',
  })
  const dto = await request(url.href, { method: 'GET', headers }, signal, '无法检查果办模型权限，请检查账号授权')
  const info = dto.subscription?.model_info
  const appKey = info?.model_auth_info?.model_app_key
  const appSecret = info?.model_auth_info?.model_app_secret
  if (!printable(appKey, 8192) || !printable(appSecret, 8192)) {
    throw new OfficeLoginError('no_subscription', '该账号尚未获得果办模型权限，请先在果办中确认开通和授权，再返回驿站登录')
  }
  let client: OfficeAceClient
  try { client = new OfficeAceClient({ baseUrl: info.model_api_url_base, appKey, appSecret }) }
  catch { throw new OfficeLoginError('unsupported_gateway', '果办返回的模型服务地址或授权信息不受支持') }
  const identity = [dto.account_id, dto.principal_urn].find(value => printable(value, 512))
  if (!identity) throw new InputError('果办未返回可核对的账号标识，请重新授权')
  const subject = createHash('sha256').update(identity).digest('hex')
  const suffix = /^[a-z0-9_-]{8,}$/i.test(identity) ? identity.slice(-6) : subject.slice(-6)
  const secrets = [appKey, appSecret, Buffer.from(appKey + ':' + appSecret).toString('base64'),
    token.ak, token.sk, token.securityToken, token.refreshToken].filter(Boolean)
  return {
    client, subject, label: '果办 · …' + suffix,
    async catalog(live) {
      const rows = await client.catalogEntries(live)
      return rows.filter(row => ![row.id, row.name, row.display_name].some(value =>
        typeof value === 'string' && secrets.some(secret => secret.length < 6 ? secret === value : value.includes(secret))))
    },
  }
}

/** One in-memory browser attempt per installation. The UI only sees the public
 * authorization URL and an independent opaque handle, never the returned code. */
export class OfficeAuthorization {
  #login?: Login
  #timer?: NodeJS.Timeout
  #starting?: AbortController
  #access = new WeakMap<CloudToken, Access>()
  #renewing = new WeakMap<Grant, Promise<void>>()

  constructor(private readonly store: OfficeAceStore, private readonly owner: AbortSignal) {
    owner.addEventListener('abort', () => this.#clear(), { once: true })
  }

  #clear() {
    clearTimeout(this.#timer)
    this.#login?.controller.abort()
    this.#login = undefined
  }

  async start(previous: NativeAccount | undefined, signal: AbortSignal) {
    // A new attempt supersedes the old one immediately, even if obtaining
    // the next state takes longer than a pending poll or fails altogether.
    this.#clear()
    this.#starting?.abort()
    const starting = this.#starting = new AbortController()
    const live = AbortSignal.any([signal, starting.signal, this.owner])
    try {
      // A generic login only reveals its subject after authorization. Keep the
      // original IDs for this attempt so a removal between polls is observable.
      const accountIds = new Map<string, string>()
      for (const account of this.store.state.accounts) {
        if (account.kind === 'native') accountIds.set(account.grant.subject, account.id)
      }
      const { state } = await request(CLAW + '/auth/state', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
      }, live, '无法发起果办授权，请检查华为云连接')
      if (!printable(state, 2048)) throw new InputError('果办未返回有效的登录状态，请重试')
      const { challenge, verifier } = createPkce()
      const authorization = new URL('https://auth.huaweicloud.com/authui/v1/oauth2/authorize')
      authorization.search = new URLSearchParams({
        client_id: CLIENT_ID, code_challenge: challenge, code_challenge_method: 'SHA-256',
        state, scope: 'openid', redirect_uri: CALLBACK, response_type: 'code',
      }).toString()
      const page = new URL('https://auth.huaweicloud.com/authui/login.html')
      page.searchParams.set('service', authorization.href)
      live.throwIfAborted()
      const id = randomUUID()
      this.#login = { id, previous, accountIds, state, key: createDpopKey(), verifier, controller: new AbortController(),
        expiresAt: Date.now() + LOGIN_LIFETIME, busy: false }
      this.#timer = setTimeout(() => this.#clear(), LOGIN_LIFETIME)
      this.#timer.unref?.()
      return { ok: true, sessionId: id, loginUrl: page.href, opened: false, expiresAt: this.#login.expiresAt }
    } finally { if (this.#starting === starting) this.#starting = undefined }
  }

  cancel(id: unknown) {
    if (this.#login && this.#login.id === id) this.#clear()
    return { ok: true }
  }

  async poll(id: unknown, signal: AbortSignal, save: (result: {
    previous?: NativeAccount; originalId?: string; grant: Grant; label: string; rows: Record<string, unknown>[]
    client: OfficeAceClient; signal: AbortSignal
  }) => void | Promise<void>) {
    const login = this.#login
    if (!login || id !== login.id || Date.now() >= login.expiresAt) throw invalidLogin()
    const pending = { ok: true, stage: 'pending' }
    if (login.busy) return pending
    login.busy = true
    const live = AbortSignal.any([signal, login.controller.signal])
    try {
      const url = new URL(CLAW + '/auth/code')
      url.searchParams.set('state', login.state)
      const dto = await request(url.href, { headers: { Accept: 'application/json' } }, live, '无法确认果办授权状态，请重试', true)
      if ([dto?.state, dto?.data?.state].some(state => state !== undefined && state !== login.state)) throw invalidLogin()
      const code = dto && Object.hasOwn(dto, 'data') ? dto.data?.code : dto?.code
      if (code == null || code === '') return pending
      if (!printable(code, 8192)) throw invalidLogin()
      const token = await exchange(login.key, {
        grant_type: 'authorization_code', code, code_verifier: login.verifier, redirect_uri: CALLBACK,
      }, live)
      const access = await permission(token, live)
      if (login.previous && login.previous.grant.subject !== access.subject) {
        throw new OfficeLoginError('different_account', '本次登录与原果办账号不一致，请改用添加账号')
      }
      const rows = await access.catalog(live)
      live.throwIfAborted()
      if (Date.now() >= login.expiresAt) throw invalidLogin()
      const proof = login.key.export({ format: 'der', type: 'pkcs8' }).toString('base64')
      this.#access.set(token, access)
      await save({
        previous: login.previous, originalId: login.accountIds.get(access.subject),
        grant: { subject: access.subject, proof, token }, label: access.label, rows, client: access.client, signal: live,
      })
      if (this.#login !== login) throw invalidLogin()
      this.#clear()
      return { ok: true, stage: 'complete' }
    } catch (error) {
      if (this.#login !== login) throw invalidLogin()
      this.#clear()
      throw error
    } finally { login.busy = false }
  }

  async token(account: NativeAccount, signal: AbortSignal) {
    signal.throwIfAborted()
    const grant = account.grant
    if (!sameNativeRevision(this.store.active, account) || !this.store.isCurrent()) throw new StateConflictError('果办账号已变更，请重试')
    const remaining = Date.parse(grant.token.expiration) - Date.now()
    if (remaining <= 120_000 && grant.token.refreshToken) {
      // Rotation consumes a one-use refresh token. Finish and persist it even
      // when one of several callers cancels its wait. Never revive a removed grant.
      let pending = this.#renewing.get(grant)
      if (!pending) {
        const original = grant.token
        pending = exchange(proofKey(grant.proof), {
          grant_type: 'refresh_token', refresh_token: original.refreshToken,
        }, this.owner, original)
          .then(next => this.store.rotate(account.id, grant, original, next, this.owner))
          .finally(() => this.#renewing.delete(grant))
        this.#renewing.set(grant, pending)
      }
      await waitWithSignal(pending, signal)
    }
    signal.throwIfAborted()
    if (!sameNativeRevision(this.store.active, account) || !this.store.isCurrent()) throw new StateConflictError('果办账号已变更，请重试')
    if (Date.parse(grant.token.expiration) <= Date.now()) throw expired()
    return grant.token
  }

  async access(account: NativeAccount, signal: AbortSignal, reload = false) {
    const token = await this.token(account, signal)
    let access = this.#access.get(token)
    if (reload || !access) {
      access = await permission(token, signal)
      if (access.subject !== account.grant.subject) throw new InputError('果办账号校验失败，请重新登录')
      this.#access.set(token, access)
    }
    signal.throwIfAborted()
    if (!sameNativeRevision(this.store.active, account) || !this.store.isCurrent() || account.grant.token !== token) throw new StateConflictError('果办授权已变化，请重试')
    return access
  }
}
