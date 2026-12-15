/** Compare offline regressions against an immutable Git baseline in a disposable checkout. */
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const baseline = process.argv.find(value => value.startsWith('--baseline='))?.slice(11) ?? '0d3acfb026b3e6817e9dd79435c2a2b6a983dfe2'
const output = process.argv.find(value => value.startsWith('--output='))?.slice(9)
const temporary = mkdtempSync(join(tmpdir(), 'codearts-revision-check-'))
const regressions = [
  'adapter', 'model-catalog', 'credentials', 'checkin-retry',
  'accounts-boundaries', 'sts', 'runtime-state', 'gateway-stream-boundaries',
].map(name => `tests/${name}.test.ts`)

function run(cwd, files, name) {
  const reportFile = join(temporary, `${name}.json`)
  const result = spawnSync(process.execPath, [join(root, 'node_modules/vitest/vitest.mjs'), 'run', ...files,
    '--testTimeout=2000', '--reporter=json', `--outputFile=${reportFile}`], { cwd, encoding: 'utf8' })
  if (result.error) throw result.error
  let report
  try { report = JSON.parse(readFileSync(reportFile, 'utf8')) }
  catch { throw new Error(`${name} did not produce a test report: ${result.stderr || result.stdout}`) }
  return {
    success: report.success, exitCode: result.status, files: report.testResults.length,
    passed: report.numPassedTests, failed: report.numFailedTests, skipped: report.numPendingTests,
    failures: report.testResults.flatMap(file => file.assertionResults.filter(test => test.status === 'failed')
      .map(test => ({ name: test.fullName, error: test.failureMessages.join('\n').replaceAll(root, '<checkout>/').replaceAll(temporary, '<baseline>') }))),
  }
}

try {
  const archive = execFileSync('git', ['archive', '--format=tar', baseline], { cwd: root, maxBuffer: 32 * 1024 * 1024 })
  execFileSync('tar', ['-xf', '-', '-C', temporary], { input: archive })
  symlinkSync(join(root, 'node_modules'), join(temporary, 'node_modules'), 'dir')
  const original = run(temporary, [], 'baseline-original')
  assert.ok(original.success, 'the original baseline must pass its own offline tests')
  for (const file of regressions) cpSync(join(root, file), join(temporary, file))
  const before = run(temporary, regressions, 'regressions-before')
  const after = run(root, regressions, 'regressions-after')
  assert.ok(before.failed > 0, 'the regression cases must detect defects in the baseline')
  assert.ok(after.success, 'all compared regression cases must pass after the fixes')
  const report = { baseline, node: process.version, original, before, after }
  if (output) writeFileSync(resolve(output), `${JSON.stringify(report, null, 2)}\n`)
  for (const [name, value] of Object.entries({ original, before, after })) {
    console.log(`${name}: ${value.files} files; ${value.passed} passed; ${value.failed} failed; ${value.skipped} skipped`)
  }
  console.log(`Verified ${before.failed} failures against baseline ${baseline}; the same test set now passes.`)
} finally {
  rmSync(temporary, { recursive: true, force: true })
}
