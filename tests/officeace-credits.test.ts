import assert from 'node:assert/strict'
import { afterEach, beforeEach, test, vi } from 'vitest'
import { readOfficeCredits, claimOfficeCredits } from '../src/officeace/credits.ts'
import { InputError } from '../src/preferences.ts'

const token = {
  ak: 'test-access', sk: 'test-secret', securityToken: 'test-token', refreshToken: 'test-refresh',
  expiration: '2026-12-26T02:00:00Z',
}
const url = 'https://officeace.cn-southwest-2.huaweicloud-agentarts.com/v1/subscription'
const quota = { sku_attr_code: 'officeace_points', sku_value: '400', current_value: 50 }
const signal = new AbortController().signal
const request = vi.fn<typeof fetch>()

beforeEach(() => {
  vi.setSystemTime(new Date('2026-12-26T01:02:03Z'))
  vi.stubGlobal('fetch', request.mockReset())
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

test('subscription and claim sign distinct V11 requests with the authorized account', async () => {
  request.mockResolvedValueOnce(Response.json({ skus: [{ quotas: [quota] }] }))
    .mockResolvedValueOnce(Response.json({ bonus_skus: [{ points: '100' }, { points: 20 }] }))
  assert.deepEqual(await readOfficeCredits(token, signal), { credits: 350 })
  assert.deepEqual(await claimOfficeCredits({ ...token, projectId: 'test-project' }, signal), { claimed: 120, already: false })
  assert.equal(request.mock.calls.length, 2)
  const [[getUrl, get], [postUrl, post]] = request.mock.calls
  assert.equal(getUrl, url)
  assert.equal(postUrl, url + '/bonus/claim')
  assert.equal(get?.method, 'GET')
  assert.equal(get?.body, undefined)
  assert.equal(post?.method, 'POST')
  assert.equal(post?.body, '{}')
  for (const init of [get, post]) {
    assert.equal(init?.redirect, 'error')
    assert.equal(init && 'cache' in init && init.cache, 'no-store')
    assert.equal(init?.credentials, 'omit')
    assert.equal(new Headers(init?.headers).get('x-security-token'), token.securityToken)
    assert.ok(!JSON.stringify(init).includes(token.refreshToken))
    assert.ok(!JSON.stringify(init).includes(token.sk))
  }
  const readHeaders = new Headers(get?.headers)
  const claimHeaders = new Headers(post?.headers)
  assert.equal(readHeaders.get('content-type'), null)
  assert.equal(claimHeaders.get('content-type'), 'application/json')
  const prefix = 'V11-HMAC-SHA256 Credential=test-access/20261226/cn-southwest-2/apic, SignedHeaders='
  assert.equal(readHeaders.get('authorization'), prefix + 'host;x-sdk-date;x-security-token;x-subscription-type, ' +
    'Signature=6f25ef33dbcc577cf1a21dbf946bf51ad6a514fecc3e23815208a0c0057dd686')
  assert.equal(claimHeaders.get('authorization'), prefix + 'content-type;host;x-project-id;x-sdk-date;x-security-token;x-subscription-type, ' +
    'Signature=6b4658b734024d1d3825c627f5f1a087956dee4ea3249777b148069847364dc4')
})

test('only live point quotas and active bonuses count, with overuse clamped per package', async () => {
  const expired_time = '2026-12-26T01:02:03Z'
  request.mockResolvedValueOnce(Response.json({ data: {
    skus: [
      { quotas: [quota, { ...quota, sku_attr_code: 'unrelated' }, { ...quota, current_value: 410 }, { ...quota, expired_time }] },
      { quotas: [quota], expired_time },
    ],
    bonus_skus: [
      { points: '50.25', current_value: '1', status: 'SUBSCRIBED' },
      { points: 100, current_value: 1, status: 'UNSUBSCRIBED' },
      { points: 100, current_value: 1, expired_time },
    ],
  } }))
  assert.deepEqual(await readOfficeCredits(token, signal), { credits: 399.25 })
  request.mockResolvedValueOnce(Response.json({ skus: [{ quotas: [{ ...quota, current_value: 400 }] }] }))
  assert.deepEqual(await readOfficeCredits(token, signal), { credits: 0 })
})

test('an invalid or missing balance is distinct from a zero balance', async () => {
  for (const value of [null, {}, { skus: [] }, { skus: [null] }, { bonus_skus: {} },
    ...[null, false, '', '0x10', [], {}, '-1', '1e400', undefined].map(current_value =>
      ({ skus: [{ quotas: [{ ...quota, current_value }] }] })),
  ]) {
    request.mockResolvedValueOnce(Response.json(value))
    await assert.rejects(readOfficeCredits(token, signal), InputError)
  }
})

test('a point quota cannot outlive its subscription or restore an inactive plan', async () => {
  const expired_time = '2026-12-26T01:02:03Z'
  request.mockResolvedValueOnce(Response.json({ skus: [
    { expired_time, quotas: [{ ...quota, expired_time: '' }, { ...quota, expired_time: '2026-12-27T00:00:00Z' }] },
    { status: 'UNSUBSCRIBED', quotas: [quota] },
    { quotas: [quota] },
  ] }))
  assert.deepEqual(await readOfficeCredits(token, signal), { credits: 350 })
})

test('failed subscription details cannot produce a partial or stale balance', async () => {
  const bonus = { points: 10, current_value: 0 }
  for (const details of [
    { skus: [{ status: 'FAILED', quotas: [quota] }] },
    { skus: [{ quotas: [{ ...quota, success: false }] }] },
    { bonus_skus: [bonus, { ...bonus, error_code: 'failed' }] },
  ]) {
    request.mockResolvedValueOnce(Response.json(details))
    await assert.rejects(readOfficeCredits(token, signal), InputError)
  }
})

test('zero or failed awards cannot confirm a successful check-in', async () => {
  request.mockResolvedValueOnce(Response.json({ bonus_skus: [{ points: '0' }] }))
  assert.deepEqual(await claimOfficeCredits(token, signal), { claimed: 0, already: true })
  for (const failure of [{ status: 'FAILED' }, { success: false }, { error_code: 'failed' }]) {
    request.mockResolvedValueOnce(Response.json({ bonus_skus: [{ points: 10 }, { points: 20, ...failure }] }))
    await assert.rejects(claimOfficeCredits(token, signal), InputError)
  }
})

test('an empty successful claim is distinct from transport, validation or business failures', async () => {
  for (const response of [new Response(null, { status: 204 }), Response.json({ bonus_skus: [] })]) {
    request.mockResolvedValueOnce(response)
    assert.deepEqual(await claimOfficeCredits(token, signal), { claimed: 0, already: true })
  }
  const stale = { skus: [{ quotas: [quota] }], bonus_skus: [{ points: 100, current_value: 0 }] }
  for (const operation of [claimOfficeCredits, readOfficeCredits]) {
    for (const respond of [
      () => new Response(token.sk, { status: 401 }),
      () => new Response(null, { status: 302 }),
      () => new Response(null, { status: 202 }),
      () => Response.json(stale, { status: 206 }),
      () => new Response(token.sk),
      () => new Response(JSON.stringify(stale), { headers: { 'content-length': '2000000' } }),
      () => Response.json({ success: false, message: token.sk, ...stale }),
      () => Response.json({ data: { error_code: 'OfficeAce.11020001', ...stale } }),
      () => Response.json({ status: 'FAILED', ...stale }),
      () => Response.json({ bonus_skus: [{ points: null }] }),
      () => { throw new InputError(token.sk) },
    ]) {
      const before = request.mock.calls.length
      request.mockImplementationOnce(async () => respond())
      await assert.rejects(operation(token, signal), error => error instanceof InputError && !error.message.includes(token.sk))
      assert.equal(request.mock.calls.length, before + 1)
    }
  }
})

test('cancellation stops fetch or body processing without resending a claim', async () => {
  await assert.rejects(claimOfficeCredits(token, AbortSignal.abort()), InputError)
  assert.equal(request.mock.calls.length, 0)
  const controller = new AbortController()
  request.mockReturnValueOnce(new Promise(() => {}))
  const pending = claimOfficeCredits(token, controller.signal)
  controller.abort()
  await assert.rejects(pending, InputError)
  assert.equal(request.mock.calls[0][1]?.signal?.aborted, true)
  const bodyController = new AbortController()
  const cancel = vi.fn()
  request.mockResolvedValueOnce(new Response(new ReadableStream({ pull: () => bodyController.abort(), cancel })))
  await assert.rejects(claimOfficeCredits(token, bodyController.signal), InputError)
  assert.equal(request.mock.calls.length, 2)
  assert.equal(cancel.mock.calls.length, 1)
})

test('a subscription response arriving after cancellation releases its unread body', async () => {
  const controller = new AbortController()
  const cancel = vi.fn()
  let deliver!: (response: Response) => void
  request.mockReturnValueOnce(new Promise<Response>(resolve => { deliver = resolve }))
  const pending = readOfficeCredits(token, controller.signal)
  controller.abort()
  await assert.rejects(pending, InputError)
  deliver(new Response(new ReadableStream({ cancel })))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(cancel.mock.calls.length, 1)
})
