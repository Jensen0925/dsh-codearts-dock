/** IAM exchange boundaries use only injected offline responses. */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { getSts } from '../src/sts.ts'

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
