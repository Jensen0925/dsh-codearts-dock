import assert from 'node:assert/strict'
import { test } from 'vitest'
import { versionBumpProblem } from '../scripts/check-version-bump.mjs'
import { compareVersions, parseVersion } from '../scripts/semver.mjs'

test('ordinary commits do not require a version change', () => {
  assert.equal(versionBumpProblem('1.3.0', '1.3.0', 'fix: correct account parsing'), null)
  assert.equal(versionBumpProblem('1.3.0', '1.3.0', 'feat: add model status'), null)
  assert.equal(versionBumpProblem('1.3.0', '1.3.0', 'test: migrate suites'), null)
})

test('release commits must name the exact new version', () => {
  assert.equal(versionBumpProblem('1.3.0', '1.4.0', 'chore: release v1.4.0'), null)
  assert.match(versionBumpProblem('1.3.0', '1.3.1', 'chore: release v1.4.0') ?? '', /names 1\.4\.0/)
  assert.match(versionBumpProblem('1.3.0', '1.3.0', 'chore: release v1.3.0') ?? '', /must be newer/)
})

test('release versions must advance beyond the previous version', () => {
  assert.match(versionBumpProblem('1.3.0', '1.3.0', 'chore: release v1.3.0') ?? '', /must be newer/)
  assert.match(versionBumpProblem('1.3.0', '1.2.9', 'chore: release v1.2.9') ?? '', /must be newer/)
})

test('SemVer precedence compares numeric prerelease identifiers numerically', () => {
  const ordered = ['1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-alpha.beta', '1.0.0-beta', '1.0.0-beta.2', '1.0.0-beta.11', '1.0.0-rc.1', '1.0.0']
  for (let i = 1; i < ordered.length; i++) {
    assert.equal(compareVersions(ordered[i - 1], ordered[i]), -1)
    assert.equal(compareVersions(ordered[i], ordered[i - 1]), 1)
  }
  assert.equal(versionBumpProblem('1.4.0-rc.9', '1.4.0-rc.10', 'chore: release v1.4.0-rc.10'), null)
  assert.match(versionBumpProblem('1.4.0-rc.10', '1.4.0-rc.9', 'chore: release v1.4.0-rc.9') ?? '', /must be newer/)
  assert.equal(compareVersions('1.0.0+build.1', '1.0.0+build.2'), 0)
  assert.equal(compareVersions('1.0.0-9007199254740992', '1.0.0-9007199254740993'), -1)
})

test('release tools reject invalid SemVer instead of silently accepting leading zeros', () => {
  for (const version of ['01.0.0', '1.01.0', '1.0.01', '1.0.0-01', '1.0.0-alpha..1', '1.0.0-', '1.0.0+', 'v1.0.0', '1.0']) {
    assert.equal(parseVersion(version), null, version)
    assert.match(versionBumpProblem('0.0.0', version, `chore: release v${version}`) ?? '', /invalid package version/, version)
  }
  assert.ok(parseVersion('1.0.0-alpha.0+001'))
})
