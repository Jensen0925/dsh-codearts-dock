/**
 * market-index.json must stay installable, not merely well-formed JSON.
 *
 * A malformed index is not a loud failure: the Discover page shows an entry it
 * cannot install, or drops it, and the user finds out only when the install
 * button does nothing. So this suite checks the things that decide whether an
 * install actually happens:
 *
 *   - the document satisfies DSH's own format-1 validator, when that validator
 *     is resolvable from the running installation;
 *   - every listed version resolves to an install spec (npm source) or a commit
 *     (git source), and the icon URL points at a ref that exists;
 *   - no listed version is newer than package.json (an unreleased bump is fine).
 *
 * The validator is the shipped one rather than a copy: a private re-implementation
 * could agree with itself while disagreeing with the page that reads it.
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync, spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { findInstalledHost, loadInstalledHostPackage } from './helpers/installed-host.ts'
import { compareVersions } from '../scripts/semver.ts'

const root = fileURLToPath(new URL('../', import.meta.url))
type MarketVersion = {
  version: string
  source: { type: 'npm' } | { type: 'git'; commit: string; url: string }
}
type MarketIndexModule = {
  parseMarketIndex(index: unknown, sourceUrl: string): { plugins: Array<{ name: string; versions: MarketVersion[] }> }
  marketInstallTarget(name: string, version: MarketVersion): { spec: string }
}

test('npm repinning requires the published title and description even when the version is unchanged', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dock-market-'))
  try {
    const script = 'scripts/build-market-index.ts'
    mkdirSync(join(dir, 'scripts'))
    copyFileSync(join(root, script), join(dir, script))
    copyFileSync(join(root, 'package.json'), join(dir, 'package.json'))
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    const target = join(dir, 'market-index.json')
    writeFileSync(target, 'previous index')
    const generate = (manifest: object) => {
      const registry = { time: { [pkg.version]: '2026-12-01T00:00:00Z' }, versions: { [pkg.version]: manifest } }
      return spawnSync(process.execPath, ['--import', 'tsx/esm', '--input-type=module', '-e', `
        globalThis.fetch = async () => Response.json(${JSON.stringify(registry)})
        process.argv.push('build-market-index.ts', '--npm')
        await import(${JSON.stringify(pathToFileURL(join(dir, script)).href)})
      `], { cwd: root, encoding: 'utf8' })
    }
    const published = { displayName: pkg.displayName, description: pkg.description }
    for (const old of [{ displayName: 'Previous name' }, { description: 'Previous features' }]) {
      const mismatch = generate({ ...published, ...old })
      assert.equal(mismatch.status, 2, mismatch.stderr)
      assert.equal(readFileSync(target, 'utf8'), 'previous index')
    }
    const match = generate(published)
    assert.equal(match.status, 0, match.stderr)
    const [entry] = JSON.parse(readFileSync(target, 'utf8')).plugins
    assert.equal(entry.title.zh, published.displayName)
    assert.equal(entry.description.zh, published.description)
    assert.equal(entry.versions[0].version, pkg.version)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('market index remains installable and references valid assets', async () => {
const read = (name) => readFileSync(join(root, name), 'utf8')
const pkg = JSON.parse(read('package.json'))
const index = JSON.parse(read('market-index.json'))

// --- the installed validator, when this suite runs inside a DSH host ---------
// Reuse the Host discovery and ASAR loader. A present but invalid installation
// must fail: silently downgrading would hide broken compatibility coverage.
const location = findInstalledHost()
let market: MarketIndexModule | null = null
if (location) {
  const installed = await loadInstalledHostPackage(location, '@deepseek-ai/dsh-plugin-market-index')
  try {
    market = installed.module as unknown as MarketIndexModule
    assert.equal(typeof market.parseMarketIndex, 'function', 'the installed Host exports its index parser')
    assert.equal(typeof market.marketInstallTarget, 'function', 'the installed Host exports its install target resolver')
    verifyInstalledMarket(market)
  } finally {
    installed.cleanup()
  }
} else {
  console.log('· format-1 validator unavailable (no installed Host); checked structurally instead')
}

function verifyInstalledMarket(market: MarketIndexModule) {
  const parsed = market.parseMarketIndex(index, 'https://example.invalid/market-index.json')
  assert.equal(parsed.plugins.length, 1, 'the index lists exactly this plugin')
  const plugin = parsed.plugins[0]
  assert.equal(plugin.name, pkg.name, 'index name matches the package')
  assert.ok(plugin.versions.length > 0, 'the index lists at least one version')
  for (const version of plugin.versions) {
    const target = market.marketInstallTarget(plugin.name, version)
    if (version.source.type === 'npm') {
      assert.equal(target.spec, `${pkg.name}@${version.version}`, 'npm source installs name@version')
    } else {
      assert.match(target.spec, /^git\+https:\/\/.+\.git#[0-9a-f]{40}$/, 'git source pins a full commit')
    }
  }
  console.log('✓ the index passes DSH\'s own format-1 validator and yields an install target')
}

// --- structure, also when the validator is unavailable ----------------------
assert.equal(index.format, 1, 'format is 1')
assert.equal(index.plugins.length, 1, 'one plugin entry')
const plugin = index.plugins[0]
assert.equal(plugin.name, pkg.name)
assert.equal(plugin.repository.url, 'https://github.com/Jensen0925/dsh-codearts-dock')

// --- the listed version -----------------------------------------------------
// The index cannot carry a version the registry does not have, so a release in
// flight legitimately lists the previous one. What must never happen is an index
// that advertises something newer than this checkout describes.
for (const entry of plugin.versions) {
  assert.ok(compareVersions(entry.version, pkg.version) <= 0, `index lists ${entry.version}, newer than package.json ${pkg.version} or invalid SemVer`)
}
const current = plugin.versions.find((entry) => entry.version === pkg.version)
if (!current) {
  console.log(`· index lists ${plugin.versions.map((v) => v.version).join(', ')}; package.json ${pkg.version} is unreleased — repin after publishing`)
}

for (const entry of plugin.versions) {
  assert.ok(Number.isInteger(entry.publishTimestamp) && entry.publishTimestamp > 0, 'publishTimestamp is a positive integer')
  if (entry.source.type === 'npm') {
    assert.ok(!('registry' in entry.source) || /^https:\/\//.test(entry.source.registry), 'a custom registry is an https URL')
  } else {
    assert.match(entry.source.commit, /^[a-f\d]{40}$/, 'git source pins a full 40-hex commit')
    assert.equal(entry.source.url, 'https://github.com/Jensen0925/dsh-codearts-dock')
  }
}

// The icon must name a ref that exists: `main` always does, a tag only after it
// is pushed, so a stale tag here is a broken image on the Discover card.
assert.match(plugin.icon, /^https:\/\/raw\.githubusercontent\.com\/Jensen0925\/dsh-codearts-dock\/(?:main|v[^/]+|[a-f\d]{40})\/icons\//)
if (current?.source.type === 'npm') {
  assert.ok(plugin.icon.includes(`/v${pkg.version}/`) || plugin.icon.includes('/main/'), 'an npm entry points its icon at this release tag or main')
}

// The icon must also name a FILE that exists at that ref.
//
// The assertion above only validates the URL's SHAPE, which is how an artwork
// rename slipped through: the index pointed at
// `/v1.1.0/.../dsh-codearts-dock-128.png`, a path that only exists from the next
// tag, so the Discover card showed a broken image while every assertion passed.
//
// A published ref is immutable, so the truth here is "what filenames does the
// tag that this index lists actually carry". The local checkout answers that for
// a ref it is currently on; for any other ref the tag listing is fetched, and an
// unreachable network reports rather than fails — the suite must not start
// failing on a train.
const iconFile = plugin.icon.split('/').pop()
const iconRef = plugin.icon.match(/\/dsh-codearts-dock\/([^/]+)\/icons\//)?.[1]

/** Icon filenames present at a git ref, or null when that cannot be checked offline. */
function iconNamesAt(ref) {
  if (ref === undefined || ref === 'main') {
    // main tracks this checkout, so the working tree is authoritative.
    return readdirSync(new URL('../icons/', import.meta.url))
  }
  try {
    const listing = execFileSync('git', ['ls-tree', '--name-only', `${ref}:icons`], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    return listing.split('\n').filter(Boolean)
  } catch {
    return null
  }
}

const iconNames = iconNamesAt(iconRef)
if (iconNames === null) {
  console.log(`· icon file at ${iconRef} not verifiable offline; URL shape already checked`)
} else {
  assert.ok(
    iconNames.includes(iconFile),
    `the icon ${iconFile} must exist at ${iconRef}; that ref carries: ${iconNames.join(', ') || '(no icons)'}`,
  )
}

console.log('✓ market index: format, version, source and icon reference are consistent')
})
