/** Real loopback HTTP callbacks and fake upstream exchanges; no real credentials. */
import assert from 'node:assert/strict'
import { request } from 'node:http'
import { createHash, createPrivateKey } from 'node:crypto'
import { test } from 'vitest'
import { BrowserAuthorization, CALLBACK_PATH, ProbeError, TOKEN_URL, TICKET_URL, createDpopKey, createPkce, exchangeTicket, refreshBrowserGrant, startCallback, tokenRequest, type BrowserGrant } from '../src/browser-auth.ts'

const credentials = (suffix = 'one') => ({ credentials: { access_key_id: `TEST_AK_${suffix}`, secret_access_key: `TEST_SK_${suffix}`, security_token: `TEST_TOKEN_${suffix}`, expiration: new Date(Date.now() + 3600000).toISOString() }, refresh_token: `TEST_REFRESH_${suffix}` })
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
function callback(port: string | number, params: Record<string, string>) {
  return new Promise<number>((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path: `${CALLBACK_PATH}?${new URLSearchParams(params)}`, agent: false }, response => { response.resume(); response.on('end', () => resolve(response.statusCode!)) })
    req.on('error', reject); req.end()
  })
}
async function settled(auth: BrowserAuthorization, sessionId: string) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const state = auth.status(sessionId)
    if (!['waiting_browser', 'exchanging'].includes(state.stage)) return state
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  throw new Error('authorization did not settle')
}

test('start -> real HTTP callback -> code exchange -> account persistence callback forms one complete authorization', async () => {
  const saved: BrowserGrant[] = []
  let authorize: URL
  const auth = new BrowserAuthorization({
    onAuthorized: async (grant, signal) => { assert.equal(signal.aborted, false); saved.push(grant); return { id: 'stable-account-id' } },
    fetch: async (input, init) => {
      assert.equal(String(input), TOKEN_URL)
      const params = new URLSearchParams(String(init?.body))
      assert.equal(params.get('client_id'), 'dsh-codearts-dock')
      assert.equal(params.get('code'), 'TEST_CODE')
      assert.equal(params.get('grant_type'), 'authorization_code')
      assert.equal(createHash('sha256').update(params.get('code_verifier')!).digest('base64url'), authorize.searchParams.get('code_challenge'))
      assert.equal(new URL(params.get('redirect_uri')!).port, authorize.searchParams.get('port'))
      assert.ok(new Headers(init?.headers).get('DPoP'))
      return json(credentials())
    },
  })
  try {
    const started = await auth.start()
    authorize = new URL(started.authorizeUrl)
    assert.ok(started.expiresAt > Date.now())
    assert.equal(authorize.searchParams.has('state'), false, 'official portal state is not a client echo parameter')
    assert.equal(auth.status(started.sessionId).sessionId, started.sessionId)
    assert.equal((await callback(authorize.searchParams.get('port')!, { code: 'TEST_CODE', ticket_id: 'wrong' })), 403)
    assert.equal((await callback(authorize.searchParams.get('port')!, { code: 'TEST_CODE', state: 'opaque-state-created-by-official-portal' })), 200)
    const done = await settled(auth, started.sessionId)
    assert.equal(done.stage, 'complete'); assert.equal(done.accountId, 'stable-account-id')
    assert.equal(saved.length, 1); assert.equal(saved[0].authorizationMethod, 'code')
    assert.equal(createPrivateKey(saved[0].privateKeyPem!).asymmetricKeyType, 'ec')
    assert.equal(saved[0].refreshToken, 'TEST_REFRESH_one')
    assert.doesNotMatch(JSON.stringify(done), /TEST_|PRIVATE KEY|authorizeUrl|ticket_id/)
    assert.equal(auth.cancel(started.sessionId).stage, 'complete', 'a completed login cannot be replaced by cancellation')
    await assert.rejects(callback(authorize.searchParams.get('port')!, { code: 'replayed' }), /ECONNREFUSED|ECONNRESET/)
  } finally { auth.dispose() }
})

test('ticket callback exchanges the original ticket and secret and saves a grant with no invented refresh material', async () => {
  let saved: BrowserGrant | undefined
  let authorize: URL
  const auth = new BrowserAuthorization({
    onAuthorized: async grant => { saved = grant; return { id: 'ticket-account-id' } },
    fetch: async (input, init) => {
      const url = new URL(String(input))
      assert.equal(url.origin + url.pathname, TICKET_URL)
      assert.equal(url.searchParams.get('ticket_id'), authorize.searchParams.get('ticket_id'))
      assert.equal(url.searchParams.get('secret'), 'TEST_CALLBACK_SECRET')
      assert.equal(init?.redirect, 'error')
      return json({ credential: { access: 'TEST_AK', secret: 'TEST_SK', securitytoken: 'TEST_TOKEN', expires_at: new Date(Date.now() + 3600000).toISOString() } })
    },
  })
  try {
    const started = await auth.start(); authorize = new URL(started.authorizeUrl)
    assert.equal(await callback(authorize.searchParams.get('port')!, { secret: 'TEST_CALLBACK_SECRET', redirect: 'https://codearts.huaweicloud.com/portal/success' }), 307)
    assert.equal((await settled(auth, started.sessionId)).stage, 'complete')
    assert.equal(saved?.authorizationMethod, 'ticket'); assert.equal(saved?.refreshToken, undefined); assert.equal(saved?.privateKeyPem, undefined)
  } finally { auth.dispose() }
})

test('unknown sessions expose only a fixed error and cancel closes the callback port', async () => {
  let called = false
  const auth = new BrowserAuthorization({ onAuthorized: async () => { called = true; return { id: 'unused' } } })
  try {
    for (const id of ['TEST_SECRET', 'a'.repeat(64), '', null as unknown as string]) assert.throws(() => auth.status(id), error => error instanceof Error && error.message === '授权会话不存在或已失效，请重新登录。')
    const started = await auth.start(), url = new URL(started.authorizeUrl)
    assert.equal(auth.cancel(started.sessionId).stage, 'cancelled')
    await assert.rejects(callback(url.searchParams.get('port')!, { code: 'late' }), /ECONNREFUSED|ECONNRESET/)
    assert.equal(called, false)
  } finally { auth.dispose() }
})

test('starting again cancels the previous session and dispose cancels the active callback', async () => {
  const auth = new BrowserAuthorization({ onAuthorized: async () => ({ id: 'unused' }) })
  const [first, second] = await Promise.all([auth.start(), auth.start()])
  assert.equal(auth.status(first.sessionId).stage, 'cancelled')
  assert.equal(auth.status(second.sessionId).stage, 'waiting_browser')
  assert.notEqual(first.sessionId, second.sessionId)
  auth.dispose()
  assert.equal(auth.status(second.sessionId).stage, 'cancelled')
  for (const started of [first, second]) await assert.rejects(callback(new URL(started.authorizeUrl).searchParams.get('port')!, { code: 'late' }), /ECONNREFUSED|ECONNRESET/)
  await assert.rejects(auth.start(), /授权服务已停止/)
})

test('deadline covers waiting, exchange and account validation, and late responses never create success', async () => {
  for (const phase of ['waiting', 'exchange', 'persist']) {
    let release!: () => void, called = false, callbackSignal: AbortSignal | undefined
    const wait = new Promise<void>(resolve => { release = resolve })
    const auth = new BrowserAuthorization({ timeoutMs: 45,
      fetch: async () => { if (phase === 'exchange') await wait; return json(credentials()) },
      onAuthorized: async (_grant, signal) => { called = true; callbackSignal = signal; if (phase === 'persist') await wait; signal.throwIfAborted(); return { id: 'should-not-complete' } },
    })
    try {
      const started = await auth.start(), url = new URL(started.authorizeUrl)
      if (phase !== 'waiting') await callback(url.searchParams.get('port')!, { code: 'TEST_CODE' })
      assert.equal((await settled(auth, started.sessionId)).stage, 'timeout')
      if (phase === 'persist') assert.equal(callbackSignal?.aborted, true)
      release(); await new Promise(resolve => setTimeout(resolve, 10))
      assert.equal(auth.status(started.sessionId).stage, 'timeout')
      assert.equal(called, phase === 'persist')
      await assert.rejects(callback(url.searchParams.get('port')!, { code: 'late' }), /ECONNREFUSED|ECONNRESET/)
    } finally { release(); auth.dispose() }
  }
})

test('cancellation during an in-flight exchange prevents late account writes', async () => {
  let release!: () => void, fetched!: () => void, saved = 0
  const waiting = new Promise<void>(resolve => { release = resolve })
  const exchangeStarted = new Promise<void>(resolve => { fetched = resolve })
  const auth = new BrowserAuthorization({
    fetch: async (_input, init) => { fetched(); await waiting; assert.equal(init?.signal?.aborted, true); return json(credentials()) },
    onAuthorized: async () => { saved++; return { id: 'must-not-write' } },
  })
  try {
    const started = await auth.start(), url = new URL(started.authorizeUrl)
    await callback(url.searchParams.get('port')!, { code: 'TEST_CODE' })
    await exchangeStarted
    assert.equal(auth.status(started.sessionId).stage, 'exchanging')
    assert.equal(auth.cancel(started.sessionId).stage, 'cancelled')
    release(); await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(saved, 0); assert.equal(auth.status(started.sessionId).stage, 'cancelled')
  } finally { release(); auth.dispose() }
})

test('failed token exchange and account validation expose no upstream or credential messages', async () => {
  for (const phase of ['exchange', 'persist']) {
    const auth = new BrowserAuthorization({
      fetch: async () => phase === 'exchange' ? json({ error: 'invalid_client', message: 'TEST_SECRET_UPSTREAM' }, 401) : json(credentials()),
      onAuthorized: async () => { throw new Error('TEST_PRIVATE_KEY_DETAILS') },
    })
    try {
      const started = await auth.start(), url = new URL(started.authorizeUrl)
      await callback(url.searchParams.get('port')!, { code: 'TEST_CODE' })
      const failed = await settled(auth, started.sessionId)
      assert.equal(failed.stage, 'failed'); assert.doesNotMatch(JSON.stringify(failed), /TEST_|invalid_grant|PRIVATE/)
      if (phase === 'exchange') assert.match(failed.error!, /HTTP 401/)
    } finally { auth.dispose() }
  }
})

test('refresh rotates token credentials while retaining original client and proof-key identity', async () => {
  const key = createDpopKey()
  const grant: BrowserGrant = { ak: 'OLD_AK', sk: 'OLD_SK', securityToken: 'OLD_TOKEN', expiration: new Date(Date.now() - 1).toISOString(), refreshToken: 'OLD_REFRESH', clientId: 'original-client', privateKeyPem: String(key.export({ type: 'pkcs8', format: 'pem' })), authorizationMethod: 'code' }
  const rotated = await refreshBrowserGrant(grant, { fetch: async (input, init) => {
    assert.equal(String(input), TOKEN_URL)
    const params = new URLSearchParams(String(init?.body))
    assert.equal(params.get('grant_type'), 'refresh_token'); assert.equal(params.get('client_id'), grant.clientId); assert.equal(params.get('refresh_token'), grant.refreshToken)
    const jwt = new Headers(init?.headers).get('DPoP')!
    const actual = JSON.parse(Buffer.from(jwt.split('.')[0], 'base64url').toString()).jwk
    const { d: _d, ...expected } = key.export({ format: 'jwk' })
    assert.deepEqual(actual, expected)
    return json(credentials('rotated'))
  } })
  assert.equal(rotated.refreshToken, 'TEST_REFRESH_rotated'); assert.equal(rotated.ak, 'TEST_AK_rotated'); assert.equal(rotated.privateKeyPem, grant.privateKeyPem)
  assert.equal(grant.refreshToken, 'OLD_REFRESH')
  const retained = await refreshBrowserGrant(rotated, { fetch: async () => { const value = credentials('retained'); delete (value as { refresh_token?: string }).refresh_token; return json(value) } })
  assert.equal(retained.refreshToken, rotated.refreshToken)
  await assert.rejects(refreshBrowserGrant(grant, { fetch: async () => json({ error: 'invalid_grant', message: 'TEST_SECRET' }, 400) }), error => error instanceof ProbeError && error.upstreamCode === 'invalid_grant' && error.httpStatus === 400 && !error.message.includes('TEST_'))
  await assert.rejects(refreshBrowserGrant({ ...grant, authorizationMethod: 'ticket' }), /不支持自动续期/)
  const controller = new AbortController(); controller.abort()
  await assert.rejects(refreshBrowserGrant(grant, { signal: controller.signal, fetch: async () => { throw new Error('must not send') } }), ProbeError)
})

test('OAuth token, ticket, and error responses enforce the shared byte ceiling', async () => {
  const key = createDpopKey()
  const oversized = () => new Response('x', { headers: { 'content-length': String(64 * 1024 + 1) } })
  const oversizedChunked = (status = 200) => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(64 * 1024 + 1)); controller.close() },
  }), { status })
  const signal = new AbortController().signal
  await assert.rejects(tokenRequest({ clientId: 'test', privateKey: key, params: { grant_type: 'authorization_code' }, signal, fetch: async () => oversized() }),
    error => error instanceof ProbeError && error.reason === 'token_response_invalid')
  await assert.rejects(tokenRequest({ clientId: 'test', privateKey: key, params: { grant_type: 'authorization_code' }, signal, fetch: async () => new Response('x', { status: 400, headers: { 'content-length': String(64 * 1024 + 1) } }) }),
    error => error instanceof ProbeError && error.reason === 'token_http_failed' && error.upstreamCode === undefined)
  await assert.rejects(exchangeTicket({ ticketId: 'ticket', secret: 'secret', signal, fetch: async () => oversized() }),
    error => error instanceof ProbeError && error.reason === 'ticket_response_invalid')
  await assert.rejects(exchangeTicket({ ticketId: 'ticket', secret: 'secret', signal, fetch: async () => new Response('x', { status: 400, headers: { 'content-length': String(64 * 1024 + 1) } }) }),
    error => error instanceof ProbeError && error.reason === 'ticket_http_failed' && error.upstreamCode === undefined)
  await assert.rejects(tokenRequest({ clientId: 'test', privateKey: key, params: { grant_type: 'authorization_code' }, signal, fetch: async () => oversizedChunked() }),
    error => error instanceof ProbeError && error.reason === 'token_response_invalid')
  await assert.rejects(tokenRequest({ clientId: 'test', privateKey: key, params: { grant_type: 'authorization_code' }, signal, fetch: async () => oversizedChunked(400) }),
    error => error instanceof ProbeError && error.reason === 'token_http_failed' && error.upstreamCode === undefined)
  await assert.rejects(exchangeTicket({ ticketId: 'ticket', secret: 'secret', signal, fetch: async () => oversizedChunked() }),
    error => error instanceof ProbeError && error.reason === 'ticket_response_invalid')
  await assert.rejects(exchangeTicket({ ticketId: 'ticket', secret: 'secret', signal, fetch: async () => oversizedChunked(400) }),
    error => error instanceof ProbeError && error.reason === 'ticket_http_failed' && error.upstreamCode === undefined)
})

test('portal callbacks accept opaque server state while retaining ticket, duplicate-field and input checks', async () => {
  const ticketId = 'b'.repeat(64)
  const session = await startCallback({ ticketId, stateMode: 'portal' })
  try {
    assert.equal(await callback(session.port, { code: 'TEST_CODE', state: 'opaque', ticket_id: 'different' }), 403)
    assert.equal(await callback(session.port, { code: 'TEST_CODE', state: 'bad\nstate' }), 400)
    assert.equal(await callback(session.port, { code: 'TEST_CODE', state: 'x'.repeat(8193) }), 400)
    const duplicate = await new Promise<number>((resolve, reject) => {
      const req = request({ hostname: '127.0.0.1', port: session.port, path: `${CALLBACK_PATH}?code=TEST_CODE&state=a&state=b`, agent: false }, response => { response.resume(); response.on('end', () => resolve(response.statusCode!)) })
      req.on('error', reject); req.end()
    })
    assert.equal(duplicate, 400)
    assert.equal(await callback(session.port, { error: 'access_denied', state: 'opaque-untrusted-state', ticket_id: ticketId }), 400)
    assert.equal(await callback(session.port, { code: 'TEST_CODE', state: 'c'.repeat(68) }), 200)
    assert.deepEqual(await session.result, { kind: 'code', code: 'TEST_CODE' })
    assert.equal(await callback(session.port, { code: 'TEST_CODE_2', state: 'opaque-state-2' }), 200)
    assert.deepEqual(await session.nextResult(), { kind: 'code', code: 'TEST_CODE_2' })
    assert.equal(await callback(session.port, { code: 'TEST_CODE_3', state: 'opaque-state-3' }), 200)
    assert.equal(await callback(session.port, { code: 'TEST_CODE_4', state: 'opaque-state-4' }), 200)
    assert.deepEqual(await session.nextResult(), { kind: 'code', code: 'TEST_CODE_4' }, 'the newest candidate remains available when callbacks overlap')
    const waiting = [session.nextResult(), session.nextResult()]
    session.close()
    await Promise.all(waiting.map(pending => assert.rejects(pending, error => error instanceof ProbeError && error.reason === 'cancelled')))
  } finally { session.close() }
})

test('portal callback timeout rejects pending retry waiters and closes the listener', async () => {
  const session = await startCallback({ ticketId: 'timeout-ticket', stateMode: 'portal', timeoutMs: 20 })
  const pending = session.nextResult()
  await assert.rejects(session.result, error => error instanceof ProbeError && error.reason === 'timeout')
  await assert.rejects(pending, error => error instanceof ProbeError && error.reason === 'timeout')
  await assert.rejects(callback(session.port, { code: 'too-late' }), /ECONNREFUSED|ECONNRESET/)
})

test('an injected portal code rejected by PKCE does not consume the callback before the real code arrives', async () => {
  const foreignChallenge = createPkce().challenge
  let saved = 0, tokenRequests = 0
  const auth = new BrowserAuthorization({
    onAuthorized: async grant => { saved++; assert.equal(grant.ak, 'TEST_AK_real'); return { id: 'real-account' } },
    fetch: async (input, init) => {
      if (String(input) !== TOKEN_URL) return json({})
      const params = new URLSearchParams(String(init?.body))
      const submittedChallenge = createHash('sha256').update(params.get('code_verifier')!).digest('base64url')
      assert.notEqual(submittedChallenge, foreignChallenge, 'the session never adopts a verifier from the callback')
      tokenRequests++
      if (params.get('code') === 'TEST_FOREIGN_CODE') return json({ error: 'invalid_grant', message: 'foreign code verifier does not match' }, 400)
      assert.equal(params.get('code'), 'TEST_REAL_CODE')
      return json(credentials('real'))
    },
  })
  try {
    const started = await auth.start(), url = new URL(started.authorizeUrl)
    assert.equal(await callback(url.searchParams.get('port')!, { code: 'TEST_FOREIGN_CODE', state: 'different-opaque-portal-state' }), 200)
    for (let attempt = 0; attempt < 100 && auth.status(started.sessionId).stage !== 'waiting_browser'; attempt++) await new Promise(resolve => setTimeout(resolve, 5))
    assert.equal(auth.status(started.sessionId).stage, 'waiting_browser')
    assert.equal(saved, 0)
    assert.equal(await callback(url.searchParams.get('port')!, { code: 'TEST_REAL_CODE', state: 'another-opaque-state' }), 200)
    const state = await settled(auth, started.sessionId)
    assert.equal(state.stage, 'complete')
    assert.equal(state.accountId, 'real-account')
    assert.equal(saved, 1)
    assert.equal(tokenRequests, 2)
  } finally { auth.dispose() }
})

test('an invalid ticket callback also leaves the portal listener open for a later valid callback', async () => {
  let saved = 0
  const auth = new BrowserAuthorization({
    onAuthorized: async grant => { saved++; assert.equal(grant.ak, 'TEST_AK_ticket-real'); return { id: 'real-ticket-account' } },
    fetch: async (input) => {
      if (String(input).startsWith(TICKET_URL)) {
        const url = new URL(String(input))
        if (url.searchParams.get('secret') === 'TEST_FAKE_TICKET_SECRET') return json({ error: 'invalid_grant' }, 400)
        return json({ credential: { access: 'TEST_AK_ticket-real', secret: 'TEST_SK_ticket-real', securitytoken: 'TEST_TOKEN_ticket-real', expires_at: new Date(Date.now() + 3600000).toISOString() } })
      }
      return json({})
    },
  })
  try {
    const started = await auth.start(), url = new URL(started.authorizeUrl)
    const fake = { secret: 'TEST_FAKE_TICKET_SECRET', redirect: 'https://codearts.huaweicloud.com/portal/success' }
    assert.equal(await callback(url.searchParams.get('port')!, fake), 307)
    for (let attempt = 0; attempt < 100 && auth.status(started.sessionId).stage !== 'waiting_browser'; attempt++) await new Promise(resolve => setTimeout(resolve, 5))
    assert.equal(auth.status(started.sessionId).stage, 'waiting_browser')
    assert.equal(saved, 0)
    assert.equal(await callback(url.searchParams.get('port')!, { secret: 'TEST_REAL_TICKET_SECRET', redirect: 'https://codearts.huaweicloud.com/portal/success' }), 307)
    assert.equal((await settled(auth, started.sessionId)).stage, 'complete')
    assert.equal(saved, 1)
  } finally { auth.dispose() }
})
