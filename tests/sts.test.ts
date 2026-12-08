/** IAM exchange boundaries use only injected offline responses. */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { getSts } from '../src/sts.ts'
import { accountHealth } from '../src/health.ts'

const credential = () => ({ access: 'TEST_TEMP_AK', secret: 'TEST_TEMP_SK', securitytoken: 'TEST_TEMP_TOKEN', expires_at: new Date(Date.now() + 3_600_000).toISOString() })
test('IAM exchange has a deadline and refuses redirects before accepting a complete credential', async () => {
  const resolved = await getSts('TEST_AK', 'TEST_SK', 3600, async (_url, init) => {
    assert.equal(init?.redirect, 'error')
    assert.ok(init?.signal instanceof AbortSignal)
    assert.equal(init.signal.aborted, false)
    return new Response(JSON.stringify({ credential: credential() }))
  })
  assert.equal(resolved.ak, 'TEST_TEMP_AK')
})
test('IAM rejects malformed or expired credentials without exposing partial secrets', async () => {
  for (const patch of [{ access: {} }, { secret: '' }, { expires_at: undefined }, { expires_at: 'not-a-date' }, { expires_at: new Date(Date.now() - 1).toISOString() }]) {
    await assert.rejects(getSts('TEST_AK', 'TEST_SK', 3600, async () => new Response(JSON.stringify({ credential: { ...credential(), ...patch } }))), error => {
      assert.ok(error instanceof Error)
      assert.equal(error.name, 'StsError')
      assert.doesNotMatch(error.message, /TEST_TEMP_SK|TEST_TEMP_TOKEN/)
      return true
    })
  }
})
test('invalid STS lifetimes fail before requesting IAM', async () => {
  for (const duration of [0, -1, NaN, Infinity, 0.5, 86401]) {
    await assert.rejects(getSts('TEST_AK', 'TEST_SK', duration, async () => { throw new Error('unexpected network request') }), /STS 有效期/)
  }
})

test.each([500, 502, 503])('IAM %i is a service failure and retains its HTTP status', async status => {
  await assert.rejects(getSts('TEST_AK', 'TEST_SK', 3600, async () => new Response('temporary failure', { status })), error => {
    assert.ok(error instanceof Error)
    assert.equal((error as { status?: number }).status, status)
    assert.deepEqual(accountHealth({ error, checkedAt: 1 }), { state: 'gateway', action: 'recheck', checkedAt: 1 })
    return true
  })
})

test.each([401, 403, 429])('IAM %i preserves actionable authentication and throttling categories', async status => {
  await assert.rejects(getSts('TEST_AK', 'TEST_SK', 3600, async () => new Response('failure', { status })), error => {
    assert.equal(accountHealth({ error }).state, status === 429 ? 'rate_limited' : 'credentials')
    return true
  })
})

test('oversized IAM responses cancel and never expose partial secrets', async () => {
  let cancelled = false
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode('TEST_PRIVATE_SECRET'.repeat(5000))) },
    cancel() { cancelled = true; return new Promise(() => {}) },
  })
  await assert.rejects(getSts('TEST_AK', 'TEST_SK', 3600, async () => new Response(body)), error => {
    assert.ok(error instanceof Error)
    assert.equal(error.name, 'StsError')
    assert.doesNotMatch(error.message, /TEST_PRIVATE_SECRET/)
    assert.equal(accountHealth({ error }).state, 'gateway')
    return true
  })
  assert.equal(cancelled, true)
})
