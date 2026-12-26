/** Offline verification of the opt-in browser probe; never touches real credentials. */
import assert from 'node:assert/strict'
import { request } from 'node:http'
import { createHash, createPublicKey, verify } from 'node:crypto'
import { test, vi } from 'vitest'
import { allowedPortalRedirect, authorizeUrl, CALLBACK_PATH, createDpopKey, createPkce, dpopProof, main, parseArgs, parseToken, ProbeError, startCallback, TOKEN_URL, TICKET_URL, tokenRequest, verifyTicket, verifyTokens } from '../scripts/verify-browser-auth.ts'

const ticketId = 'a'.repeat(64)
const sample = (suffix = 'one') => ({ credentials: { access_key_id: `TEST_AK_${suffix}`, secret_access_key: `TEST_SK_${suffix}`, security_token: `TEST_TOKEN_${suffix}`, expiration: new Date(Date.now() + 3600000).toISOString() }, refresh_token: `TEST_REFRESH_${suffix}` })
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const TENANT_SETTINGS_PATH = '/v1/llm/tenant/settings'
const THIRD_PARTY_MODELS_PATH = '/v1/third-party-model/model/list'
function callback(port: number, path: string, method = 'GET', headers: Record<string, string> = {}, body?: string) {
  return new Promise<{ status: number; headers: Record<string, any>; body: string }>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers, agent: false }, res => {
      let text = ''; res.on('data', part => { text += part }); res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: text }))
    }); req.on('error', reject); req.end(body)
  })
}

test('probe arguments are explicit and default to this plugin identity', () => {
  assert.deepEqual(parseArgs([]), { clientId: 'dsh-codearts-dock', authStyle: 'ide', timeoutMs: 900000, statusFile: undefined })
  assert.equal(parseArgs(['--client-id', 'approved-test-client', '--auth-style', 'cli']).authStyle, 'cli')
  for (const args of [['--client-id', 'x\nsecret'], ['--auth-style', 'other'], ['--timeout-ms', '0'], ['--unknown', 'x'], ['--status-file']]) assert.throws(() => parseArgs(args), ProbeError)
})

test('authorization URL has PKCE and a high-port loopback ticket, without verifier or private keys', () => {
  const pkce = createPkce()
  assert.equal(pkce.challenge, createHash('sha256').update(pkce.verifier).digest('base64url'))
  const ide = new URL(authorizeUrl({ clientId: 'dsh-codearts-dock', authStyle: 'ide', port: 34567, ticketId, challenge: pkce.challenge }))
  assert.equal(ide.origin, 'https://codearts.huaweicloud.com')
  assert.equal(ide.searchParams.get('ticket_id'), ticketId)
  assert.equal(ide.searchParams.get('code_challenge_method'), 'SHA-256')
  assert.equal(ide.searchParams.get('plugin-name'), 'dsh-codearts-dock')
  assert.equal(ide.searchParams.get('uri_scheme'), 'dsh-codearts-dock')
  assert.ok(!ide.toString().includes(pkce.verifier))
  const cli = new URL(authorizeUrl({ clientId: 'dsh-codearts-dock', authStyle: 'cli', port: 34567, ticketId, challenge: pkce.challenge }))
  assert.deepEqual([...cli.searchParams.keys()], ['locale', 'client_id', 'port', 'code_challenge', 'code_challenge_method', 'ticket_id'])
})

test('DPoP uses ES256 and public JWK only, while every request receives a new nonce', () => {
  const key = createDpopKey(), jwt = dpopProof(key, TOKEN_URL, 1700000000000)
  const [h, p, signature] = jwt.split('.')
  const header = JSON.parse(Buffer.from(h, 'base64url').toString())
  const payload = JSON.parse(Buffer.from(p, 'base64url').toString())
  assert.equal(header.typ, 'dpop+jwt'); assert.equal(header.alg, 'ES256'); assert.equal(header.jwk.crv, 'P-256'); assert.equal(header.jwk.d, undefined)
  assert.equal(payload.htm, 'POST'); assert.equal(payload.htu, TOKEN_URL); assert.equal(payload.iat, 1700000000)
  assert.ok(verify('sha256', Buffer.from(`${h}.${p}`), { key: createPublicKey({ key: header.jwk, format: 'jwk' }), dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url')))
  assert.notEqual(JSON.parse(Buffer.from(dpopProof(key).split('.')[1], 'base64url').toString()).jti, payload.jti)
})

test('redirects are limited to HTTPS official portal paths with no credentials or encoded separators', () => {
  assert.ok(allowedPortalRedirect('https://codearts.huaweicloud.com/portal/login-success'))
  const credentialUrl = new URL('https://codearts.huaweicloud.com/portal/success')
  credentialUrl.username = 'test-user'; credentialUrl.password = 'test-password'
  for (const value of [credentialUrl.toString(), 'http://codearts.huaweicloud.com/portal/success', 'https://evil.test/portal/success', 'https://codearts.huaweicloud.com.evil.test/portal/success', 'https://codearts.huaweicloud.com:8443/portal/success', 'https://codearts.huaweicloud.com/other/success', 'https://codearts.huaweicloud.com/portal/a%2fb', 'https://codearts.huaweicloud.com/portal/a#secret', 'javascript:alert(1)']) assert.equal(allowedPortalRedirect(value), false, value)
  for (const value of ['https://codearts.huaweicloud.com/portal/success\nX-Evil: 1', 'https://codearts.huaweicloud.com/portal/success\r\nX-Evil: 1', 'https://codearts.huaweicloud.com/portal/\u0000', 'https://codearts.huaweicloud.com/portal/中文']) assert.equal(allowedPortalRedirect(value), false, JSON.stringify(value))
})

test('a redirect with control characters is rejected instead of reaching a response header', async () => {
  const session = await startCallback({ ticketId })
  try {
    const target = encodeURIComponent('https://codearts.huaweicloud.com/portal/success\nX-Evil: 1')
    const reply = await callback(session.port, `${CALLBACK_PATH}?secret=TEST_SECRET&redirect=${target}`)
    assert.equal(reply.status, 400)
  } finally { session.close() }
})

test('loopback callback rejects wrong host, methods, path, duplicate parameters and correlation', async () => {
  const session = await startCallback({ ticketId })
  try {
    assert.ok(session.port >= 10000)
    assert.equal((await callback(session.port, '/wrong?code=secret')).status, 404)
    assert.equal((await callback(session.port, `${CALLBACK_PATH}?code=secret`, 'PUT')).status, 405)
    assert.equal((await callback(session.port, `${CALLBACK_PATH}?code=secret`, 'GET', { Host: 'evil.test' })).status, 400)
    assert.equal((await callback(session.port, `${CALLBACK_PATH}?code=secret`, 'GET', { Origin: 'https://evil.test' })).status, 403)
    assert.equal((await callback(session.port, `${CALLBACK_PATH}?code=a&code=b`)).status, 400)
    assert.equal((await callback(session.port, `${CALLBACK_PATH}?code=secret&ticket_id=wrong`)).status, 403)
    assert.equal((await callback(session.port, `${CALLBACK_PATH}?code=secret&state=wrong`)).status, 403)
    assert.equal((await callback(session.port, `${CALLBACK_PATH}?code=secret&state=${ticketId}`)).status, 200)
    assert.deepEqual(await session.result, { kind: 'code', code: 'secret' })
    await assert.rejects(callback(session.port, `${CALLBACK_PATH}?code=duplicate`), /ECONNREFUSED|ECONNRESET/)
  } finally { session.close() }
})

test('POST callbacks accept only bounded form fields and never echo the code', async () => {
  const session = await startCallback({ ticketId })
  try {
    assert.equal((await callback(session.port, CALLBACK_PATH, 'POST', { 'Content-Type': 'application/json' }, '{}')).status, 415)
    const reply = await callback(session.port, CALLBACK_PATH, 'POST', { 'Content-Type': 'application/x-www-form-urlencoded' }, `code=TEST_CODE&ticket_id=${ticketId}`)
    assert.equal(reply.status, 200); assert.ok(!reply.body.includes('TEST_CODE')); assert.equal(reply.headers['cache-control'], 'no-store')
    assert.deepEqual(await session.result, { kind: 'code', code: 'TEST_CODE' })
  } finally { session.close() }
})

test('the secret redirect callback consumes the session once and returns ticket material only in memory', async () => {
  const session = await startCallback({ ticketId })
  try {
    const bad = `${CALLBACK_PATH}?secret=TEST_SECRET&redirect=${encodeURIComponent('https://evil.test/')}`
    assert.equal((await callback(session.port, bad)).status, 400)
    const redirect = 'https://codearts.huaweicloud.com/portal/success'
    const reply = await callback(session.port, `${CALLBACK_PATH}?secret=TEST_SECRET&redirect=${encodeURIComponent(redirect)}`)
    assert.equal(reply.status, 307); assert.equal(reply.headers.location, redirect); assert.ok(!reply.body.includes('TEST_SECRET'))
    assert.deepEqual(await session.result, { kind: 'ticket', secret: 'TEST_SECRET' })
  } finally { session.close() }
})

test('callback error, cancellation and timeout settle and close the listening port', async () => {
  for (const mode of ['error', 'cancel', 'timeout']) {
    const session = await startCallback({ ticketId, timeoutMs: mode === 'timeout' ? 15 : 5000 })
    if (mode === 'error') await callback(session.port, `${CALLBACK_PATH}?error=TEST_ERROR`)
    if (mode === 'cancel') session.close()
    await assert.rejects(session.result, error => error instanceof ProbeError && error.reason === ({ error: 'authorization_error', cancel: 'cancelled', timeout: 'timeout' } as Record<string, string>)[mode])
    await assert.rejects(callback(session.port, CALLBACK_PATH), /ECONNREFUSED|ECONNRESET/)
  }
})

test('token fields require an explicit future expiry and failures never contain response secrets', async () => {
  const value = sample()
  assert.equal(parseToken(value).ak, value.credentials.access_key_id)
  for (const patch of [{ expiration: '' }, { expiration: 'yesterday' }, { expiration: new Date(0).toISOString() }, { security_token: '' }, { access_key_id: null }]) assert.throws(() => parseToken({ ...value, credentials: { ...value.credentials, ...patch } }), ProbeError)
  assert.throws(() => parseToken({ ...value, refresh_token: '' }), ProbeError)
  await assert.rejects(tokenRequest({ clientId: 'own-client', privateKey: createDpopKey(), params: {}, fetch: async () => new Response('TEST_TOKEN_RESPONSE', { status: 403 }) }), error => error instanceof ProbeError && error.httpStatus === 403 && !error.message.includes('TEST_'))
})

test('code exchange and refresh reuse one DPoP key and verify the real signed read-only catalog twice', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = []
  const stages: unknown[] = []
  let tokens = 0
  const fetcher: typeof fetch = async (input, init = {}) => {
    const url = String(input); calls.push({ url, init })
    if (url === TOKEN_URL) return json(sample(String(++tokens)))
    if (new URL(url).pathname === TENANT_SETTINGS_PATH) return json({ third_party_model_enabled: false })
    assert.equal(new URL(url).pathname, '/v1/model/builtin')
    assert.equal(init.method, 'GET'); assert.match((init.headers as Record<string, string>).Authorization, /^SDK-HMAC-SHA256 /)
    return json({ builtinModels: [{ modelId: 'read-only-model' }] })
  }
  const result = await verifyTokens({ clientId: 'own-client', privateKey: createDpopKey(), code: 'TEST_CODE', verifier: 'TEST_VERIFIER', port: 34567, signal: new AbortController().signal, fetch: fetcher, onStage: async (stage, details) => { stages.push({ stage, ...details }) } })
  assert.equal(result.refreshSucceeded, true); assert.equal(result.refreshTokenRotated, true); assert.equal(result.catalogReadable, true)
  assert.equal(calls.filter(call => new URL(call.url).pathname === '/v1/model/builtin').length, 2)
  const tokenCalls = calls.filter(call => call.url === TOKEN_URL)
  const proofs = tokenCalls.map(call => String((call.init.headers as Record<string, string>).DPoP).split('.').slice(0, 2).map(part => JSON.parse(Buffer.from(part, 'base64url').toString())))
  assert.deepEqual(proofs[0][0].jwk, proofs[1][0].jwk)
  assert.equal(new URLSearchParams(String(tokenCalls[0].init.body)).get('redirect_uri'), 'http://127.0.0.1:34567/oauth/callback')
  assert.equal(new URLSearchParams(String(tokenCalls[1].init.body)).get('refresh_token'), 'TEST_REFRESH_1')
  assert.ok(!JSON.stringify(stages).includes('TEST_')); assert.ok(!JSON.stringify(result).includes('TEST_'))
})

test('the probe reports refresh invalid_grant immediately after a successful code exchange', async () => {
  const records: Array<Record<string, any>> = []
  const grantTypes: Array<string | null> = []
  const previousExitCode = process.exitCode
  let callbackWork: ReturnType<typeof callback> | undefined
  const log = vi.spyOn(console, 'log').mockImplementation((line) => {
    const record = JSON.parse(String(line))
    records.push(record)
    if (record.authorizeUrl) callbackWork = callback(record.port, `${CALLBACK_PATH}?code=TEST_CODE`)
  })
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init = {}) => {
    const url = new URL(String(input))
    if (url.toString() === TOKEN_URL) {
      const grantType = new URLSearchParams(String(init.body)).get('grant_type')
      grantTypes.push(grantType)
      return grantType === 'authorization_code' ? json(sample()) : json({ error: 'invalid_grant' }, 400)
    }
    if (url.pathname === TENANT_SETTINGS_PATH) return json({ third_party_model_enabled: false })
    assert.equal(url.pathname, '/v1/model/builtin')
    return json({ builtinModels: [{ modelId: 'read-only-model' }] })
  })
  try {
    await main(['--timeout-ms', '1000'])
    assert.equal((await callbackWork)?.status, 200)
    assert.deepEqual(grantTypes, ['authorization_code', 'refresh_token'])
    assert.deepEqual(records.filter(record => record.stage).map(record => record.stage), [
      'waiting_browser', 'callback_received', 'exchange_success', 'catalog_success', 'failed',
    ])
    assert.equal(records.at(-1)?.reason, 'token_http_failed')
    assert.equal(records.at(-1)?.httpStatus, 400)
    assert.equal(records.at(-1)?.upstreamCode, 'invalid_grant')
  } finally {
    fetcher.mockRestore(); log.mockRestore(); process.exitCode = previousExitCode
  }
})

test('the probe still accepts a real callback after an invalid authorization code', async () => {
  const stages: string[] = []
  const callbackWork: Array<ReturnType<typeof callback>> = []
  const previousExitCode = process.exitCode
  let exchanges = 0
  const log = vi.spyOn(console, 'log').mockImplementation((line) => {
    const record = JSON.parse(String(line))
    if (record.stage) stages.push(record.stage)
    if (record.authorizeUrl) callbackWork.push(callback(record.port, `${CALLBACK_PATH}?code=TEST_INVALID_CODE`))
    else if (record.stage === 'waiting_browser' && callbackWork.length) {
      callbackWork.push(callback(record.port, `${CALLBACK_PATH}?code=TEST_REAL_CODE`))
    }
  })
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init = {}) => {
    const url = new URL(String(input))
    if (url.toString() === TOKEN_URL) {
      const params = new URLSearchParams(String(init.body))
      if (params.get('grant_type') === 'authorization_code') {
        exchanges++
        if (params.get('code') === 'TEST_INVALID_CODE') return json({ error: 'invalid_grant' }, 400)
        assert.equal(params.get('code'), 'TEST_REAL_CODE')
      }
      return json(sample())
    }
    if (url.pathname === TENANT_SETTINGS_PATH) return json({ third_party_model_enabled: false })
    assert.equal(url.pathname, '/v1/model/builtin')
    return json({ builtinModels: [{ modelId: 'read-only-model' }] })
  })
  try {
    await main(['--timeout-ms', '1000'])
    assert.deepEqual((await Promise.all(callbackWork)).map(reply => reply.status), [200, 200])
    assert.equal(exchanges, 2)
    assert.deepEqual(stages, [
      'waiting_browser', 'callback_received', 'waiting_browser', 'callback_received',
      'exchange_success', 'catalog_success', 'refresh_success', 'complete',
    ])
    assert.equal(process.exitCode, previousExitCode)
  } finally {
    fetcher.mockRestore(); log.mockRestore(); process.exitCode = previousExitCode
  }
})

test('ticket flow binds original ticket and secret, signs the catalog read, and reports no refresh support', async () => {
  const calls: string[] = []
  const fetcher: typeof fetch = async (input, init = {}) => {
    const url = new URL(String(input)); calls.push(url.pathname)
    if (url.origin + url.pathname === TICKET_URL) {
      assert.equal(init.method, 'GET'); assert.equal(url.searchParams.get('ticket_id'), ticketId); assert.equal(url.searchParams.get('secret'), 'TEST_SECRET')
      assert.deepEqual(init.headers, { Accept: 'application/json' })
      return json({ credential: { access: 'TEST_AK', secret: 'TEST_SK', securitytoken: 'TEST_TOKEN', expires_at: new Date(Date.now() + 3600000).toISOString() } })
    }
    if (url.pathname === TENANT_SETTINGS_PATH) return json({ third_party_model_enabled: false })
    assert.equal(url.pathname, '/v1/model/builtin'); return json({ builtinModels: [{ model_id: 'ticket-model' }] })
  }
  const result = await verifyTicket({ ticketId, secret: 'TEST_SECRET', signal: new AbortController().signal, fetch: fetcher })
  assert.equal(result.catalogReadable, true); assert.equal(result.refreshAvailable, false); assert.equal(result.refreshSucceeded, false); assert.equal(result.fieldsPresent.refreshToken, false)
  assert.equal(calls.filter(path => path === '/v1/model/builtin').length, 1); assert.ok(!JSON.stringify(result).includes('TEST_'))
})

test('code and ticket probes accept enterprise-only catalogs using signed tenant and third-party reads', async () => {
  for (const method of ['code', 'ticket'] as const) {
    const reads: string[] = []
    const fetcher: typeof fetch = async (input, init = {}) => {
      const url = new URL(String(input))
      if (url.toString() === TOKEN_URL) return json(sample())
      if (url.origin + url.pathname === TICKET_URL) return json({ credential: { access: 'TEST_AK', secret: 'TEST_SK', securitytoken: 'TEST_TOKEN', expires_at: new Date(Date.now() + 3600000).toISOString() } })
      assert.equal(init.method, 'GET')
      assert.equal(init.redirect, 'error')
      assert.match(new Headers(init.headers).get('Authorization') ?? '', /^SDK-HMAC-SHA256 /)
      reads.push(url.pathname)
      if (url.pathname === '/v1/model/builtin') return json({ data: { builtinModels: [] } })
      if (url.pathname === TENANT_SETTINGS_PATH) return json({ data: { third_party_model_enabled: true } })
      assert.equal(url.pathname, THIRD_PARTY_MODELS_PATH)
      assert.equal(url.searchParams.get('page_num'), '1')
      assert.equal(url.searchParams.get('page_size'), '100')
      // Sign-in verifies model access without inventing missing token budgets.
      return json({ data: { list: [{ model_id: 'enterprise-auth-model', service_name: 'Enterprise auth model' }], total: 1 } })
    }
    const signal = new AbortController().signal
    const result = method === 'code'
      ? await verifyTokens({ clientId: 'own-client', privateKey: createDpopKey(), code: 'TEST_CODE', verifier: 'TEST_VERIFIER', port: 34567, signal, fetch: fetcher })
      : await verifyTicket({ ticketId, secret: 'TEST_SECRET', signal, fetch: fetcher })
    assert.equal(result.catalogReadable, true)
    assert.equal(reads.filter(path => path === THIRD_PARTY_MODELS_PATH).length, method === 'code' ? 2 : 1)
    assert.ok(!JSON.stringify(result).includes('TEST_'))
  }
})

test('catalog verification rejects empty or unusable live rosters without accepting fallback models', async () => {
  for (const builtinModels of [[], [{}], [null, { model_id: ' ' }], [{ model_id: 'disabled-model', enable: false }]]) {
    const fetcher: typeof fetch = async input => {
      if (String(input).startsWith(TICKET_URL)) return json({ credential: { access: 'TEST_AK', secret: 'TEST_SK', securitytoken: 'TEST_TOKEN', expires_at: new Date(Date.now() + 3600000).toISOString() } })
      if (new URL(String(input)).pathname === TENANT_SETTINGS_PATH) return json({ third_party_model_enabled: false })
      return json({ builtinModels })
    }
    await assert.rejects(verifyTicket({ ticketId, secret: 'TEST_SECRET', signal: new AbortController().signal, fetch: fetcher }), error => error instanceof ProbeError && error.reason === 'catalog_empty_or_invalid')
  }
})

test('catalog verification preserves cancellation and discards upstream response messages', async () => {
  const controller = new AbortController()
  const fetcher: typeof fetch = async input => {
    if (String(input).startsWith(TICKET_URL)) return json({ credential: { access: 'TEST_AK', secret: 'TEST_SK', securitytoken: 'TEST_TOKEN', expires_at: new Date(Date.now() + 3600000).toISOString() } })
    if (new URL(String(input)).pathname === TENANT_SETTINGS_PATH) return json({ third_party_model_enabled: false })
    controller.abort()
    throw new Error('TEST_PRIVATE_ABORT_MESSAGE')
  }
  await assert.rejects(verifyTicket({ ticketId, secret: 'TEST_SECRET', signal: controller.signal, fetch: fetcher }), error => error instanceof ProbeError && error.reason === 'cancelled_or_timeout' && !error.message.includes('TEST_'))
  await assert.rejects(verifyTicket({ ticketId, secret: 'TEST_SECRET', signal: new AbortController().signal, fetch: async input => {
    if (String(input).startsWith(TICKET_URL)) return json({ credential: { access: 'TEST_AK', secret: 'TEST_SK', securitytoken: 'TEST_TOKEN', expires_at: new Date(Date.now() + 3600000).toISOString() } })
    if (new URL(String(input)).pathname === TENANT_SETTINGS_PATH) return json({ third_party_model_enabled: false })
    return json({ message: 'TEST_PRIVATE_CATALOG_MESSAGE' }, 403)
  } }), error => error instanceof ProbeError && error.reason === 'catalog_verification_failed' && error.httpStatus === 403 && !error.message.includes('TEST_'))
})


test('only recognized upstream error codes survive, with all messages discarded', async () => {
  for (const [body, expected] of [[{ error: 'invalid_client', message: 'TEST_MESSAGE' }, 'invalid_client'], [{ error_code: 'STS5.1805', error_msg: 'TEST_TOKEN' }, 'STS5.1805'], [{ code: 'TEST_KEY' }, undefined]] as const) {
    await assert.rejects(tokenRequest({ clientId: 'own-client', privateKey: createDpopKey(), params: {}, fetch: async () => json(body, 400) }), error => error instanceof ProbeError && error.upstreamCode === expected && !JSON.stringify(error).includes('TEST_'))
  }
})


test('ticket temporary failures retry briefly, while permission failures stop immediately', async () => {
  vi.useFakeTimers()
  try {
    let calls = 0
    const fetcher: typeof fetch = async input => {
      if (String(input).startsWith(TICKET_URL)) {
        calls++
        if (calls === 1) return json({}, 404)
        if (calls === 2) return json({})
        return json({ credential: { access: 'TEST_AK', secret: 'TEST_SK', securitytoken: 'TEST_TOKEN', expires_at: new Date(Date.now() + 3600000).toISOString() } })
      }
      if (new URL(String(input)).pathname === TENANT_SETTINGS_PATH) return json({ third_party_model_enabled: false })
      return json({ builtinModels: [{ model_id: 'ticket-model' }] })
    }
    const pending = verifyTicket({ ticketId, secret: 'TEST_SECRET', signal: new AbortController().signal, fetch: fetcher })
    await vi.advanceTimersByTimeAsync(2000)
    assert.equal((await pending).catalogReadable, true); assert.equal(calls, 3)
    let denied = 0
    await assert.rejects(verifyTicket({ ticketId, secret: 'TEST_SECRET', signal: new AbortController().signal, fetch: async () => { denied++; return json({ error: 'access_denied', message: 'TEST_MESSAGE' }, 403) } }), error => error instanceof ProbeError && error.httpStatus === 403 && error.upstreamCode === 'access_denied')
    assert.equal(denied, 1)
  } finally { vi.useRealTimers() }
})
