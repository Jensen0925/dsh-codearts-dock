/** Child of checkin-concurrency.test only. Its fake client never uses the network. */
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { once } from 'node:events'

const dir = process.env.DSH_CHECKIN_TEST_DIR
if (!dir || process.env.APPDATA !== dir || !process.send) throw new Error('Missing isolated check-in fixture')
globalThis.fetch = async () => { throw new Error('No network in this test') }
const { CHECKIN_STATE_PATH, claimDaily, recordCheckinReadFailure } = await import('../../src/checkin.ts')
const { withLocalWriteLock } = await import('../../src/local-write-lock.ts')
const now = new Date('2026-12-23T04:00:00Z')
const id = process.argv[2]
async function barrier(name: string) {
  const ready = once(process, 'message')
  process.send!(name)
  await ready
}

if (id !== 'interrupted') {
  await barrier('ready')
  await recordCheckinReadFailure(id, Object.assign(new Error('offline'), { status: 503 }), { now })
}

let first = true
await claimDaily({
  async getJson() {
    if (first && id !== 'interrupted') await barrier('listed')
    first = false
    return [{ campaignId: 34, title: '每日签到', claimable: true, extra: { triggerMode: 'MANUAL_CLAIM' } }]
  },
  async postJson(_path, body) {
    appendFileSync(join(dir, 'posts'), body.idempotentKey + '\n')
    if (id === 'interrupted') {
      // Simulate sudden exit with an outstanding claim AND an abandoned
      // writer. This would deadlock if the POST itself held the store lock.
      await withLocalWriteLock(CHECKIN_STATE_PATH, async () => process.exit(0))
    }
    return { code: 0 }
  },
}, { accountId: 'shared', now })
