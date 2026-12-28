import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import semver from 'semver'
import { test } from 'vitest'
import { findInstalledHost, loadInstalledHostPackage } from './helpers/installed-host.ts'

const root = fileURLToPath(new URL('../', import.meta.url))
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const peer = '@deepseek-ai/dsh-llm'

test('the optional LLM peer admits Harness 0.4 prereleases and retains previous Host ranges', () => {
  const range = manifest.peerDependencies[peer]
  assert.equal(manifest.peerDependenciesMeta[peer].optional, true)
  assert.ok(!Object.hasOwn(manifest.dependencies, peer), 'the Host supplies the runtime LLM package')
  const compatibility = readFileSync(join(root, 'docs/compatibility.md'), 'utf8').replaceAll('\\|', '|')
  assert.ok(compatibility.includes('`' + range + '`'), 'the compatibility table documents the peer range')
  // Package managers require an explicit prerelease comparator for 0.3.0.
  const releases = ['0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.4', '0.3.0', '0.4.0-rc.1', '0.4.0']
  for (const version of releases) assert.ok(semver.satisfies(version, range), version)
  const hostAccepts = (version: string) => semver.satisfies(version, range, { includePrerelease: true })
  for (const version of ['0.1.7-rc.1', '0.2.2-rc.5', ...releases]) assert.ok(hostAccepts(version), version)
  for (const version of ['0.1.6', '0.3.0-alpha.1', '0.4.0-alpha.1', '0.5.0-rc.1', '0.5.0']) assert.ok(!hostAccepts(version), version)
})

const location = findInstalledHost()
if (!location) {
  test.skip('bundle admission needs an installed Host (DSH_INSTALL_DIR)', () => {})
} else {
  test('the installed Harness loads the Dock bundle without a version exemption', async () => {
    const { module: boot, cleanup } = await loadInstalledHostPackage(location, '@deepseek-ai/dsh-app-boot')
    const profile = mkdtempSync(join(tmpdir(), 'dca-bundle-'))
    try {
      const plugin = join(profile, 'node_modules', manifest.name)
      mkdirSync(plugin, { recursive: true })
      for (const file of ['package.json', 'cordis.patch.yml']) copyFileSync(join(root, file), join(plugin, file))
      const anchor = join(profile, 'package.json')
      writeFileSync(anchor, JSON.stringify({ private: true, dsh: { profile: { bundles: [manifest.name] } } }))
      const result = boot.loadProfileDirectory('dsh', profile, anchor)
      assert.deepEqual(result.skippedBundles, [])
      assert.equal(result.layers.length, 1)
      assert.equal(result.layers[0].patches[0].insert[0].name, manifest.name)
    } finally {
      cleanup()
      rmSync(profile, { recursive: true, force: true })
    }
  })
}
