/** Synthetic account metrics. Missing readings must remain distinct from zero. */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { readCredit } from '../src/account.ts'

const client = (total: Record<string, unknown>, extra: unknown[] = []) => ({
  getJson: async () => ({ data: { metrics: [{ name: 'usageTotalPackageCredit', ...total }, ...extra] } }),
})

test('a missing or malformed balance is never reported as zero or a successful reading', async () => {
  for (const value of [undefined, null, true, false, '', '  ', 'NaN', 'Infinity', '1e400', '0x10', [], [12], {}]) {
    const source = client({ package_credit_remain: value })
    assert.equal(await readCredit(source), null, JSON.stringify(value))
    await assert.rejects(readCredit(source, { strict: true }), { code: 'INVALID_RESPONSE' })
  }
})

test('a valid balance survives missing optional fields and never inherits an invented total', async () => {
  for (const [raw, expected] of [[' 0.00 ', 0], ['12.34', 12.34], [-1, -1], [0, 0]] as const) {
    const credit = await readCredit(client({ package_credit_remain: raw, package_credit_used: false }, [
      { name: 'usageTokenChatMessages', usage_token_num: 'invalid' },
      { name: 'usageBonusPackageCredit', package_credit_amount: [], package_credit_remain: 5 },
    ]))
    assert.equal(credit?.remain, expected)
    assert.equal(credit?.total, null)
    assert.equal(credit?.used, null)
    assert.equal(credit?.totalTokens, undefined)
    assert.equal(credit?.bonus?.amount, null)
  }
})

test('explicit zero expiring credits takes priority over a breakdown, with fallback only when absent', async () => {
  const extra = [
    { name: 'usageBasicPackageCredit', package_credit_expiring_amount: '2.5' },
    { name: 'usageBonusPackageCredit', package_credit_expiring_amount: 1 },
    { name: 'usageOnDemandPackageCredit', package_credit_expiring_amount: 'n/a' },
  ]
  const total = { package_credit_remain: 20, package_credit_amount: '75' }
  const credit = await readCredit(client(total, extra))
  assert.equal(credit?.total, 75)
  assert.equal(credit?.expiringTotal, 3.5)
  assert.equal((await readCredit(client({ ...total, package_credit_expiring_amount: '0' }, extra)))?.expiringTotal, 0)
})

test('a business rejection overrides stale metrics carried in the same HTTP response', async () => {
  const source = { getJson: async () => ({ success: false, ...await client({ package_credit_remain: 900 }).getJson() }) }
  assert.equal(await readCredit(source), null)
  await assert.rejects(readCredit(source, { strict: true }), /拒绝/)
})
