/** One Vitest coordinator per clock. Each suite still gets an isolated Node
 * process for its temporary profile, module instances and environment.
 * Pass --once to exercise just the caller's clock during development. */
import { spawnSync } from 'node:child_process'
import { availableParallelism } from 'node:os'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const local = Intl.DateTimeFormat().resolvedOptions().timeZone
const clocks = new Set([local])
if (!process.argv.includes('--once')) {
  // CI often starts in UTC. Keep three distinct clocks even there.
  clocks.add('UTC')
  clocks.add('Pacific/Kiritimati')
  if (clocks.size < 3) clocks.add('Asia/Shanghai')
}

// Bound parallelism on developer workstations and CI. Host integration tests
// may each unpack an installed module tree in their own temporary directory.
const workers = Math.min(4, availableParallelism())
for (const zone of clocks) {
  console.log(`Offline suites (TZ=${zone}, up to ${workers} isolated workers)`)
  const result = spawnSync(process.execPath, [
    'node_modules/vitest/vitest.mjs', 'run', '--pool=forks', '--isolate', `--maxWorkers=${workers}`,
  ], { cwd: root, stdio: 'inherit', env: zone === local ? process.env : { ...process.env, TZ: zone } })
  if (result.error) throw result.error
  if (result.status !== 0) {
    console.error(`Offline checks failed under TZ=${zone}.`)
    process.exit(result.status ?? 1)
  }
}
