/** Browser authorization protocol and one-use loopback session management. */
import { createHash, createPrivateKey, generateKeyPairSync, randomBytes, randomInt, randomUUID, sign, type KeyObject } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { MadaoClient, DEFAULT_GATEWAY } from './gateway.js'
import { readResponseText } from './http-response.js'
import { verifyModelCatalog } from './models.js'

export const PORTAL = 'https://codearts.huaweicloud.com/portal/authorize'
export const TOKEN_URL = 'https://sts.cn-north-4.myhuaweicloud.com/v1/oauth2/tokens'
export const CALLBACK_PATH = '/oauth/callback'
export const TICKET_URL = 'https://snap-access.cn-north-4.myhuaweicloud.com/snap-manager/v1/login/ticket'
const MAX_AUTH_RESPONSE_BYTES = 64 * 1024
const PLUGIN_NAME = 'dsh-codearts-dock'
const PLUGIN_VERSION = '1.6.0'
export type AuthStyle = 'cli' | 'ide'
export type ProbeStage = 'waiting_browser' | 'callback_received' | 'exchange_success' | 'catalog_success' | 'refresh_success' | 'complete' | 'failed' | 'cancelled' | 'timeout'
export type ProbeStatus = { stage: ProbeStage; clientId: string; authStyle: AuthStyle; ok: boolean; at: string; port?: number; reason?: string; httpStatus?: number; upstreamCode?: string; fieldsPresent?: Record<string, boolean>; catalogReadable?: boolean; refreshSucceeded?: boolean; refreshTokenRotated?: boolean; authorizationMethod?: 'code' | 'ticket'; refreshAvailable?: boolean }
export class ProbeError extends Error {
  constructor(readonly reason: string, readonly httpStatus?: number, readonly upstreamCode?: string) { super(reason); this.name = 'ProbeError' }
}
export function createPkce() {
  const verifier = randomBytes(64).toString('base64url')
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }
}
export function createDpopKey() { return generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey }
export function dpopProof(privateKey: KeyObject, url = TOKEN_URL, now = Date.now()) {
  const { d: _private, ...jwk } = privateKey.export({ format: 'jwk' })
  const header = Buffer.from(JSON.stringify({ typ: 'dpop+jwt', alg: 'ES256', jwk })).toString('base64url')
  const payload = Buffer.from(JSON.stringify({ htm: 'POST', htu: url, iat: Math.floor(now / 1000), jti: randomUUID() })).toString('base64url')
  const input = `${header}.${payload}`
  return `${input}.${sign('sha256', Buffer.from(input), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`
}
export function authorizeUrl(options: { clientId: string; authStyle: AuthStyle; port: number; ticketId: string; challenge: string; state?: string }) {
  const url = new URL(PORTAL)
  const q = url.searchParams
  q.set('locale', 'zh-cn'); q.set('client_id', options.clientId); q.set('port', String(options.port))
  if (options.state) q.set('state', options.state)
  q.set('code_challenge', options.challenge); q.set('code_challenge_method', 'SHA-256'); q.set('ticket_id', options.ticketId)
  if (options.authStyle === 'ide') {
    q.set('theme', '2'); q.set('uri_scheme', options.clientId)
    q.set('plugin-name', PLUGIN_NAME); q.set('plugin-version', PLUGIN_VERSION)
  }
  return url.toString()
}
export function allowedPortalRedirect(value: string) {
  try {
    if (typeof value !== 'string' || value.length === 0 || value.length > 8192 || !/^[\x21-\x7e]+$/.test(value)) return false
    const url = new URL(value)
    return url.protocol === 'https:' && url.hostname === 'codearts.huaweicloud.com' && (!url.port || url.port === '443') && !url.username && !url.password && url.pathname.startsWith('/portal/') && !url.hash && !/%2f|%5c/i.test(url.pathname)
  } catch { return false }
}
export type CallbackResult = { kind: 'code'; code: string } | { kind: 'ticket'; secret: string }
export async function startCallback(options: { ticketId: string; stateMode?: 'echo' | 'portal'; signal?: AbortSignal; timeoutMs?: number }) {
  let port = 0, finished = false
  let resolveResult!: (value: CallbackResult) => void, rejectResult!: (reason: unknown) => void
  let firstResultSettled = false
  const result = new Promise<CallbackResult>((resolve, reject) => { resolveResult = resolve; rejectResult = reject })
  // Attach immediately: cancellation may happen before the caller starts awaiting.
  void result.catch(() => {})
  const queued: CallbackResult[] = []
  const waiters: Array<{ resolve: (value: CallbackResult) => void; reject: (reason: unknown) => void }> = []
  let terminalFailure: ProbeError | undefined
  const enqueue = (value: CallbackResult) => {
    if (options.stateMode !== 'portal') { stop(undefined, value); return }
    if (!firstResultSettled) { firstResultSettled = true; resolveResult(value); return }
    const waiter = waiters.shift()
    if (waiter) waiter.resolve(value)
    else {
      // Keep only the newest unconsumed candidate. A burst of forged codes
      // cannot permanently evict a later real code, and no list of callback
      // secrets remains resident while the authorization is in progress.
      if (queued.length) queued.shift()
      queued.push(value)
    }
  }
  const nextResult = () => {
    if (queued.length) return Promise.resolve(queued.shift()!)
    if (finished) return Promise.reject(terminalFailure ?? new ProbeError('cancelled'))
    return new Promise<CallbackResult>((resolve, reject) => waiters.push({ resolve, reject }))
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  let server: Server
  const stop = (error?: ProbeError, value?: CallbackResult) => {
    if (finished) return
    finished = true
    terminalFailure = error
    queued.length = 0
    clearTimeout(timer); options.signal?.removeEventListener('abort', abort)
    server.close(); server.closeIdleConnections()
    // A partial POST must not keep a cancelled callback listener alive. Give a
    // successful response one event-loop turn to flush before closing peers.
    if (error) server.closeAllConnections(); else setImmediate(() => server.closeAllConnections())
    if (error && !firstResultSettled) { firstResultSettled = true; rejectResult(error) }
    else if (value && !firstResultSettled) { firstResultSettled = true; resolveResult(value) }
    if (error) for (const waiter of waiters.splice(0)) waiter.reject(error)
  }
  const abort = () => stop(new ProbeError('cancelled'))
  server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store'); res.setHeader('Referrer-Policy', 'no-referrer'); res.setHeader('X-Content-Type-Options', 'nosniff')
    const reply = (status: number, text: string) => { res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end(text) }
    if (finished) return reply(409, 'Authorization session already completed.')
    if (req.headers.host !== `127.0.0.1:${port}` || req.socket.remoteAddress !== '127.0.0.1') return reply(400, 'Invalid callback host.')
    let url: URL
    try { url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`) } catch { return reply(400, 'Invalid callback.') }
    if (url.origin !== `http://127.0.0.1:${port}` || url.pathname !== CALLBACK_PATH) return reply(404, 'Not found.')
    if (req.method !== 'GET' && req.method !== 'POST') { res.setHeader('Allow', 'GET, POST'); return reply(405, 'Method not allowed.') }
    if (req.headers.origin && req.headers.origin !== 'https://codearts.huaweicloud.com') return reply(403, 'Invalid callback origin.')
    let params = url.searchParams
    if (req.method === 'POST') {
      if (req.headers['content-type']?.split(';')[0].trim() !== 'application/x-www-form-urlencoded') return reply(415, 'Invalid callback content type.')
      let body = ''
      try { for await (const part of req) { body += part.toString(); if (Buffer.byteLength(body) > 16_384) { reply(413, 'Callback too large.'); return } } } catch { return reply(400, 'Invalid callback body.') }
      const bodyParams = new URLSearchParams(body)
      for (const [key, value] of bodyParams) params.append(key, value)
    }
    if (finished) return reply(409, 'Authorization session already completed.')
    if ([...new Set(params.keys())].some(key => params.getAll(key).length > 1)) return reply(400, 'Duplicate callback fields.')
    if (params.has('ticket_id') && params.get('ticket_id') !== options.ticketId) return reply(403, 'Callback correlation mismatch.')
    const state = params.get('state')
    if (state !== null && (!state || state.length > 8192 || /[\u0000-\u001f\u007f]/.test(state))) return reply(400, 'Invalid callback state.')
    // The official portal generates its own opaque state; the official CLI
    // neither sends nor consumes it. Its code flow binds this session at the
    // token endpoint through the unique PKCE verifier. Never treat portal state
    // as our ticket ID, and never establish an account before exchange succeeds.
    if (options.stateMode !== 'portal' && state !== null && state !== options.ticketId) return reply(403, 'Callback correlation mismatch.')
    if (params.has('error')) {
      reply(400, 'Authorization was declined or failed.')
      // The portal owns its opaque state, so a cross-site request cannot be
      // distinguished from a real denial here. Do not let an uncorrelated
      // denial consume the callback before the real result arrives. The ticket
      // id is present in the public authorization URL, so it is not proof of
      // callback ownership either. Portal denials remain pending until cancel
      // or timeout; the client cannot authenticate them without echoed state.
      if (options.stateMode !== 'portal') stop(new ProbeError('authorization_error'))
      return
    }
    const code = params.get('code')
    const redirect = params.get('redirect')
    if (code && (redirect || params.has('secret'))) return reply(400, 'Ambiguous callback.')
    if (!code && redirect) {
      const secret = params.get('secret')
      if (!secret || secret.length > 8192 || /[\u0000-\u001f]/.test(secret) || !allowedPortalRedirect(redirect)) return reply(400, 'Invalid authorization redirect.')
      res.writeHead(307, { Location: redirect }); res.end()
      enqueue({ kind: 'ticket', secret }); return
    }
    if (!code || code.length > 8192 || /[\u0000-\u001f]/.test(code)) return reply(400, 'Authorization code missing or invalid.')
    reply(200, '已收到授权返回，正在验证临时凭证。请回到发起授权的页面查看结果，本页可关闭。')
    enqueue({ kind: 'code', code })
  })
  // Explicit high random port, loopback only. Retry collisions without exposing details.
  for (let attempt = 0; attempt < 30; attempt++) {
    const selected = randomInt(10000, 65536)
    try {
      await new Promise<void>((resolve, reject) => {
        const fail = (error: Error) => { server.removeListener('listening', ready); reject(error) }
        const ready = () => { server.removeListener('error', fail); resolve() }
        server.once('error', fail); server.once('listening', ready); server.listen(selected, '127.0.0.1')
      })
      port = (server.address() as AddressInfo).port; break
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE' || attempt === 29) throw new ProbeError('callback_listen_failed') }
  }
  timer = setTimeout(() => stop(new ProbeError('timeout')), options.timeoutMs ?? 15 * 60_000)
  if (options.signal?.aborted) abort(); else options.signal?.addEventListener('abort', abort, { once: true })
  return { port, result, nextResult, close: abort }
}
export type Token = { ak: string; sk: string; securityToken: string; expiration: string; refreshToken: string }
export function parseCredentials(value: unknown): Omit<Token, 'refreshToken'> {
  const obj = value as Record<string, any>
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new ProbeError('token_response_invalid')
  const credential = obj.credentials
  if (!credential || typeof credential !== 'object' || Array.isArray(credential)) throw new ProbeError('token_credentials_missing')
  const token = {
    ak: credential.access_key_id ?? credential.AccessKeyID,
    sk: credential.secret_access_key ?? credential.SecretAccessKey,
    securityToken: credential.security_token ?? credential.SecurityToken,
    expiration: credential.expiration ?? credential.Expiration,
  }
  for (const value of Object.values(token)) if (typeof value !== 'string' || !value.trim() || value.length > 65_536) throw new ProbeError('token_fields_missing')
  const expires = Date.parse(token.expiration)
  if (!Number.isFinite(expires) || expires <= Date.now()) throw new ProbeError('token_expiration_invalid')
  return token
}
export function parseToken(value: unknown, previousRefreshToken?: string): Token {
  const temporary = parseCredentials(value)
  const obj = value as Record<string, any>
  const refreshToken = obj.refresh_token ?? obj.RefreshToken ?? previousRefreshToken
  if (typeof refreshToken !== 'string' || !refreshToken.trim() || refreshToken.length > 65_536) throw new ProbeError('token_fields_missing')
  return { ...temporary, refreshToken }
}
async function safeUpstreamCode(response: Response, signal?: AbortSignal) {
  try {
    const value = JSON.parse(await readResponseText(response, MAX_AUTH_RESPONSE_BYTES, signal)) as Record<string, any>
    const candidates = [value?.error, value?.error_code, value?.code, value?.error?.code]
    const oauthCodes = new Set(['invalid_client', 'invalid_grant', 'invalid_request', 'unauthorized_client', 'unsupported_grant_type', 'invalid_scope', 'access_denied', 'temporarily_unavailable', 'server_error'])
    return candidates.find(code => typeof code === 'string' && code.length <= 64 && (/^STS[0-9]{1,4}\.[0-9]{1,10}$/.test(code) || oauthCodes.has(code))) as string | undefined
  } catch {
    if (signal?.aborted) throw new ProbeError('cancelled_or_timeout')
    return undefined
  }
}
async function responseJson(response: Response, reason: string, signal?: AbortSignal) {
  try { return JSON.parse(await readResponseText(response, MAX_AUTH_RESPONSE_BYTES, signal)) }
  catch {
    if (signal?.aborted) throw new ProbeError('cancelled_or_timeout')
    throw new ProbeError(reason)
  }
}
export async function tokenRequest(options: { clientId: string; privateKey: KeyObject; params: Record<string, string>; signal?: AbortSignal; fetch?: typeof fetch; previousRefreshToken?: string }) {
  if (options.signal?.aborted) throw new ProbeError('cancelled_or_timeout')
  let response: Response
  try {
    response = await (options.fetch ?? fetch)(TOKEN_URL, {
      method: 'POST', redirect: 'error', signal: options.signal,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', DPoP: dpopProof(options.privateKey), 'plugin-name': PLUGIN_NAME, 'plugin-version': PLUGIN_VERSION },
      body: new URLSearchParams({ client_id: options.clientId, ...options.params }).toString(),
    })
  } catch { throw new ProbeError(options.signal?.aborted ? 'cancelled_or_timeout' : 'token_network_failed') }
  if (options.signal?.aborted) throw new ProbeError('cancelled_or_timeout')
  if (!response.ok) throw new ProbeError('token_http_failed', response.status, await safeUpstreamCode(response, options.signal))
  return parseToken(await responseJson(response, 'token_response_invalid', options.signal), options.previousRefreshToken)
}
async function readCatalog(token: Pick<Token, 'ak' | 'sk' | 'securityToken'>, signal: AbortSignal, fetchImpl: typeof fetch) {
  const client = new MadaoClient({ credentials: token, gateway: DEFAULT_GATEWAY, fetch: (url, init) => fetchImpl(url, { ...init, redirect: 'error', signal }), identity: { pluginName: PLUGIN_NAME, pluginVersion: PLUGIN_VERSION } })
  try {
    await verifyModelCatalog(client, { signal })
  } catch (error) {
    if (signal.aborted) throw new ProbeError('cancelled_or_timeout')
    if (error instanceof ProbeError) throw error
    if ((error as { code?: string })?.code === 'catalog_empty_or_invalid') throw new ProbeError('catalog_empty_or_invalid')
    const status = Number((error as { status?: number })?.status)
    throw new ProbeError('catalog_verification_failed', Number.isInteger(status) ? status : undefined)
  }
}
export async function verifyTokens(options: { clientId: string; privateKey: KeyObject; code: string; verifier: string; port: number; signal: AbortSignal; fetch?: typeof fetch; onStage?: (stage: ProbeStage, details: Partial<ProbeStatus>) => Promise<void> | void }) {
  const fetchImpl = options.fetch ?? fetch
  const first = await tokenRequest({ ...options, params: { grant_type: 'authorization_code', code: options.code, code_verifier: options.verifier, redirect_uri: `http://127.0.0.1:${options.port}${CALLBACK_PATH}` } })
  const fieldsPresent = { accessKeyId: true, secretAccessKey: true, securityToken: true, expiration: true, refreshToken: true }
  await options.onStage?.('exchange_success', { fieldsPresent })
  await readCatalog(first, options.signal, fetchImpl)
  await options.onStage?.('catalog_success', { catalogReadable: true })
  const second = await tokenRequest({ ...options, params: { grant_type: 'refresh_token', refresh_token: first.refreshToken }, previousRefreshToken: first.refreshToken })
  const refreshTokenRotated = second.refreshToken !== first.refreshToken
  await options.onStage?.('refresh_success', { refreshSucceeded: true, refreshTokenRotated })
  await readCatalog(second, options.signal, fetchImpl)
  return { fieldsPresent, authorizationMethod: 'code' as const, catalogReadable: true, refreshAvailable: true, refreshSucceeded: true, refreshTokenRotated }
}
/** Exchange the official ticket callback without assuming refresh-token support. */
export async function exchangeTicket(options: { ticketId: string; secret: string; signal: AbortSignal; fetch?: typeof fetch }): Promise<Omit<Token, 'refreshToken'>> {
  const fetchImpl = options.fetch ?? fetch
  const url = new URL(TICKET_URL)
  url.searchParams.set('ticket_id', options.ticketId); url.searchParams.set('secret', options.secret)
  let token: Omit<Token, 'refreshToken'> | undefined
  for (let attempt = 0; attempt < 10; attempt++) {
    if (options.signal.aborted) throw new ProbeError('cancelled_or_timeout')
    let response: Response
    try { response = await fetchImpl(url, { method: 'GET', redirect: 'error', headers: { Accept: 'application/json' }, signal: options.signal }) }
    catch { throw new ProbeError(options.signal.aborted ? 'cancelled_or_timeout' : 'ticket_network_failed') }
    if (options.signal.aborted) throw new ProbeError('cancelled_or_timeout')
    let payload: any
    if (!response.ok) {
      const upstreamCode = await safeUpstreamCode(response, options.signal)
      if (attempt === 9 || ![404, 429].includes(response.status) && response.status < 500) throw new ProbeError('ticket_http_failed', response.status, upstreamCode)
    } else {
      payload = await responseJson(response, 'ticket_response_invalid', options.signal)
    }
    const cred = payload?.credential
    if (cred) {
      token = parseCredentials({ credentials: { access_key_id: cred.access, secret_access_key: cred.secret, security_token: cred.securitytoken, expiration: cred.expires_at } }); break
    }
    if (attempt < 9) await new Promise<void>((resolve, reject) => {
      if (options.signal.aborted) { reject(new ProbeError('cancelled_or_timeout')); return }
      const abort = () => { clearTimeout(timer); reject(new ProbeError('cancelled_or_timeout')) }
      const timer = setTimeout(() => { options.signal.removeEventListener('abort', abort); resolve() }, 1000)
      options.signal.addEventListener('abort', abort, { once: true })
    })
  }
  if (!token) throw new ProbeError('ticket_credentials_unavailable')
  if (options.signal.aborted) throw new ProbeError('cancelled_or_timeout')
  return token
}
/** The opt-in probe additionally verifies the signed read-only model catalog. */
export async function verifyTicket(options: { ticketId: string; secret: string; signal: AbortSignal; fetch?: typeof fetch; onStage?: (stage: ProbeStage, details: Partial<ProbeStatus>) => Promise<void> | void }) {
  const fetchImpl = options.fetch ?? fetch
  const token = await exchangeTicket(options)
  const fieldsPresent = { accessKeyId: true, secretAccessKey: true, securityToken: true, expiration: true, refreshToken: false }
  await options.onStage?.('exchange_success', { authorizationMethod: 'ticket', fieldsPresent, refreshAvailable: false })
  await readCatalog(token, options.signal, fetchImpl)
  await options.onStage?.('catalog_success', { catalogReadable: true })
  return { fieldsPresent, authorizationMethod: 'ticket' as const, catalogReadable: true, refreshAvailable: false, refreshSucceeded: false, refreshTokenRotated: false }
}

/** Persist these fields as one atomic credential generation. */
export type BrowserGrant = {
  ak: string; sk: string; securityToken: string; expiration: string
  refreshToken?: string; clientId: string; privateKeyPem?: string
  authorizationMethod: 'code' | 'ticket'
}
export type BrowserAuthorizationStage = 'waiting_browser' | 'exchanging' | 'complete' | 'failed' | 'cancelled' | 'timeout'
export type BrowserAuthorizationStatus = {
  ok: true; stage: BrowserAuthorizationStage; sessionId: string; expiresAt: number
  accountId?: string; added?: boolean; error?: string
}
type AuthorizationSession = {
  sessionId: string; ticketId: string; verifier: string; challenge: string
  privateKey: KeyObject; controller: AbortController; status: BrowserAuthorizationStatus
  callback?: Awaited<ReturnType<typeof startCallback>>; deadline?: ReturnType<typeof setTimeout>
}
const terminalStages = new Set<BrowserAuthorizationStage>(['complete', 'failed', 'cancelled', 'timeout'])

function publicAuthorizationError(error: unknown) {
  if (!(error instanceof ProbeError)) return '浏览器授权失败，请重试。'
  const fixed: Record<string, string> = {
    authorization_error: '浏览器授权被拒绝或未完成，请重试。',
    callback_listen_failed: '无法启动本机授权回调，请重试。',
    token_network_failed: '授权凭证交换网络连接失败，请重试。',
    ticket_network_failed: '授权凭证交换网络连接失败，请重试。',
    identity_verification_failed: '无法确认华为云账号身份，未添加账号，请重试。',
    existing_identity_unavailable: '暂时无法核对已有浏览器账号，请检查失效账号后重试，避免重复添加。',
    token_expiration_invalid: '授权凭证有效期无效，请重新登录。',
    token_fields_missing: '授权响应缺少必要凭证，请重新登录。',
    token_credentials_missing: '授权响应缺少必要凭证，请重新登录。',
    token_response_invalid: '授权响应格式无效，请重新登录。',
    ticket_response_invalid: '授权响应格式无效，请重新登录。',
    ticket_credentials_unavailable: '暂未取得授权凭证，请重新登录。',
  }
  if (error.reason === 'token_http_failed' || error.reason === 'ticket_http_failed') {
    const status = Number.isInteger(error.httpStatus) && error.httpStatus! >= 400 && error.httpStatus! <= 599 ? `（HTTP ${error.httpStatus}）` : ''
    return `授权凭证交换失败${status}，请重新登录。`
  }
  return fixed[error.reason] ?? '浏览器授权失败，请重试。'
}

/** Refresh with the original client identity and the original proof key. */
export async function refreshBrowserGrant(grant: BrowserGrant, options: { fetch?: typeof fetch; signal?: AbortSignal } = {}): Promise<BrowserGrant> {
  if (grant.authorizationMethod !== 'code' || !grant.refreshToken || !grant.privateKeyPem || !grant.clientId) throw new Error('此浏览器账号不支持自动续期，请重新登录。')
  if (options.signal?.aborted) throw new ProbeError('cancelled_or_timeout')
  let privateKey: KeyObject
  try {
    privateKey = createPrivateKey(grant.privateKeyPem)
    if (privateKey.asymmetricKeyType !== 'ec' || privateKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new Error('invalid key')
  } catch { throw new Error('浏览器账号续期材料无效，请重新登录。') }
  const signal = options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000)
  const token = await tokenRequest({ clientId: grant.clientId, privateKey, params: { grant_type: 'refresh_token', refresh_token: grant.refreshToken }, previousRefreshToken: grant.refreshToken, fetch: options.fetch, signal })
  if (signal.aborted) throw new ProbeError('cancelled_or_timeout')
  return { ...grant, ...token }
}

/** One active authorization; previous public statuses remain briefly queryable. */
export class BrowserAuthorization {
  private readonly options: { onAuthorized: (grant: BrowserGrant, signal: AbortSignal) => Promise<{ id: string; added?: boolean }>; onFinished?: (sessionId: string) => void; fetch?: typeof fetch; timeoutMs?: number; clientId?: string }
  private readonly sessions = new Map<string, AuthorizationSession>()
  private current: AuthorizationSession | undefined
  private disposed = false
  private startTail: Promise<void> = Promise.resolve()
  constructor(options: { onAuthorized: (grant: BrowserGrant, signal: AbortSignal) => Promise<{ id: string; added?: boolean }>; onFinished?: (sessionId: string) => void; fetch?: typeof fetch; timeoutMs?: number; clientId?: string }) {
    this.options = options
    if (options.clientId !== undefined && !/^[A-Za-z0-9._-]{1,100}$/.test(options.clientId)) throw new Error('浏览器授权客户端标识无效。')
    if (options.timeoutMs !== undefined && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)) throw new Error('浏览器授权超时设置无效。')
  }
  async start(): Promise<BrowserAuthorizationStatus & { authorizeUrl: string }> {
    // Serializing only setup also handles two rapid clicks before listen() settles.
    const previous = this.startTail
    let unlock!: () => void
    this.startTail = new Promise<void>(resolve => { unlock = resolve })
    await previous
    try {
      if (this.disposed) throw new Error('浏览器授权服务已停止。')
      if (this.current) this.finish(this.current, 'cancelled', '授权已取消。')
      while (this.sessions.size >= 16) this.sessions.delete(this.sessions.keys().next().value!)
      const timeoutMs = this.options.timeoutMs ?? 15 * 60_000
      const sessionId = randomBytes(32).toString('hex'), ticketId = randomBytes(32).toString('hex'), pkce = createPkce()
      const session: AuthorizationSession = {
        sessionId, ticketId, verifier: pkce.verifier, challenge: pkce.challenge,
        privateKey: createDpopKey(), controller: new AbortController(),
        status: { ok: true, stage: 'waiting_browser', sessionId, expiresAt: Date.now() + timeoutMs },
      }
      this.current = session
      this.sessions.set(sessionId, session)
      session.deadline = setTimeout(() => this.finish(session, 'timeout', '授权已超时，请重新登录。'), timeoutMs)
      session.deadline.unref?.()
      try {
        session.callback = await startCallback({ ticketId, stateMode: 'portal', signal: session.controller.signal, timeoutMs })
        if (session.controller.signal.aborted) { session.callback.close(); throw new Error(session.status.error ?? '授权已取消。') }
        const url = authorizeUrl({ clientId: this.options.clientId ?? PLUGIN_NAME, authStyle: 'ide', port: session.callback.port, ticketId, challenge: pkce.challenge })
        void this.authorize(session)
        return { ...this.publicStatus(session), authorizeUrl: url }
      } catch (error) {
        this.finish(session, 'failed', publicAuthorizationError(error))
        throw new Error(session.status.error ?? '无法启动浏览器授权，请重试。')
      }
    } finally { unlock() }
  }
  status(id: string): BrowserAuthorizationStatus { return this.publicStatus(this.find(id)) }
  cancel(id: string): BrowserAuthorizationStatus {
    const session = this.find(id)
    this.finish(session, 'cancelled', '授权已取消。')
    return this.publicStatus(session)
  }
  dispose() {
    this.disposed = true
    for (const session of this.sessions.values()) this.finish(session, 'cancelled', '授权已取消。')
  }
  private find(id: string) {
    const session = typeof id === 'string' && /^[a-f0-9]{64}$/.test(id) ? this.sessions.get(id) : undefined
    if (!session) throw new Error('授权会话不存在或已失效，请重新登录。')
    return session
  }
  private publicStatus(session: AuthorizationSession): BrowserAuthorizationStatus { return { ...session.status } }
  private finish(session: AuthorizationSession, stage: BrowserAuthorizationStage, error?: string) {
    if (terminalStages.has(session.status.stage)) return
    session.status.stage = stage
    if (error) session.status.error = error
    clearTimeout(session.deadline)
    if (stage !== 'complete') session.controller.abort()
    session.callback?.close()
    try { this.options.onFinished?.(session.sessionId) } catch { /* Cleanup cannot replace the authorization outcome. */ }
  }
  private async authorize(session: AuthorizationSession) {
    const signal = session.controller.signal
    try {
      const clientId = this.options.clientId ?? PLUGIN_NAME
      let grant: BrowserGrant
      let returned = await session.callback!.result
      while (true) {
        signal.throwIfAborted()
        session.status.stage = 'exchanging'
        try {
          if (returned.kind === 'code') {
            const token = await tokenRequest({ clientId, privateKey: session.privateKey, params: { grant_type: 'authorization_code', code: returned.code, code_verifier: session.verifier, redirect_uri: `http://127.0.0.1:${session.callback!.port}${CALLBACK_PATH}` }, fetch: this.options.fetch, signal })
            grant = { ...token, clientId, privateKeyPem: String(session.privateKey.export({ type: 'pkcs8', format: 'pem' })), authorizationMethod: 'code' }
          } else {
            grant = { ...await exchangeTicket({ ticketId: session.ticketId, secret: returned.secret, signal, fetch: this.options.fetch }), clientId, authorizationMethod: 'ticket' }
          }
          break
        } catch (error) {
          // Portal callbacks carry an opaque server-generated state that this
          // client cannot verify. PKCE prevents a forged code from authorizing
          // an account, but the callback must remain open so the real code can
          // still arrive after a forged code receives invalid_grant.
          const invalidAuthorizationCode = returned.kind === 'code' && error instanceof ProbeError &&
            error.reason === 'token_http_failed' && error.httpStatus === 400 && error.upstreamCode === 'invalid_grant'
          const invalidTicket = returned.kind === 'ticket' && error instanceof ProbeError &&
            (error.reason === 'ticket_credentials_unavailable' || error.reason === 'ticket_http_failed' && [400, 404].includes(error.httpStatus ?? 0))
          if (!invalidAuthorizationCode && !invalidTicket) throw error
          signal.throwIfAborted()
          session.status.stage = 'waiting_browser'
          returned = await session.callback!.nextResult()
        }
      }
      signal.throwIfAborted()
      const account = await this.options.onAuthorized(grant, signal)
      signal.throwIfAborted()
      if (!account || typeof account.id !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(account.id)) throw new Error('Invalid account id')
      session.status.accountId = account.id
      if (typeof account.added === 'boolean') session.status.added = account.added
      this.finish(session, 'complete')
    } catch (error) {
      if (!signal.aborted) this.finish(session, 'failed', publicAuthorizationError(error))
    }
  }
}
