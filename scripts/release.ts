#!/usr/bin/env node
/**
 * Prepare a release commit or repin the market index after publishing.
 *
 *   node --import tsx/esm scripts/release.ts 1.1.0
 *
 * Publishing happens in GitHub Actions when the matching version tag is pushed.
 * The index records the registry's real publish time, so it is repinned only
 * after that publish succeeds.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { parseVersion, compareVersions } from './semver.ts'

const root = new URL('../', import.meta.url)
const manifestPath = new URL('../package.json', import.meta.url)
const pkg = JSON.parse(readFileSync(manifestPath, 'utf8'))

const args = process.argv.slice(2)
const requested = args.find((a) => !a.startsWith('-'))
const repin = args.includes('--repin')

if (!requested && !repin) {
  throw new Error('Usage: node --import tsx/esm scripts/release.ts <version>   |   node --import tsx/esm scripts/release.ts --repin')
}
if ((requested && repin) || args.some((a) => a !== requested && a !== '--repin')) {
  throw new Error('Choose either a release version or --repin')
}

if (requested) {
  if (!parseVersion(requested)) {
    throw new Error(`"${requested}" is not a SemVer version`)
  }
  if (!parseVersion(pkg.version)) throw new Error(`Current package version is invalid: ${pkg.version}`)
  if (compareVersions(requested, pkg.version) <= 0) {
    throw new Error(`${requested} must be newer than the current ${pkg.version}`)
  }
  if (requested !== pkg.version) {
    writeFileSync(manifestPath, `${JSON.stringify({ ...pkg, version: requested }, null, 2)}\n`)
    console.log(`version: ${pkg.version} -> ${requested}`)
  }

  console.log(
    `\nnext:\n` +
      `  pnpm test && pnpm run check:release && pnpm run check:package && pnpm pack\n` +
      `  git add package.json CHANGELOG.md && git commit -m "chore: release v${requested}"\n` +
      `  git tag -a v${requested} -m "v${requested}" && git push origin main --follow-tags\n` +
      `  # after CI publishes:\n` +
      `  node --import tsx/esm scripts/release.ts --repin`,
  )
  process.exit(0)
}

const version = JSON.parse(readFileSync(manifestPath, 'utf8')).version

// Rebuild the index in npm mode. This only succeeds after the version is on the
// registry because the index records npm's real publish time.
try {
  execFileSync(process.execPath, ['--import', 'tsx/esm', 'scripts/build-market-index.ts', '--npm'], {
    cwd: root,
    stdio: 'inherit',
  })
} catch (error) {
  // The generator already explained a published manifest mismatch.
  if (error.status === 2) process.exit(2)
  const listed = await registryVersions(version)
  console.error(
    `\n${pkg.name}@${version} is not on the registry, so the index cannot record its publish time.${
      listed ? `\n  published versions: ${listed.join(', ')}` : ''
    }\n\n` +
      'If you just pushed the tag, the release run must have failed; a successful publish\n' +
      'would have put the version there. Check it before repinning:\n' +
      '  gh run list --workflow=release.yml --limit 1\n' +
      '  gh run view <id> --log-failed\n\n' +
      'A `404 Not Found - PUT ...` there means the registry did not accept the run as\n' +
      'the trusted publisher, not that the package is missing. Confirm the binding:\n' +
      `  npm trust list ${pkg.name} --registry=https://registry.npmjs.org/\n` +
      'The --registry flag is required whenever the configured registry is a mirror.\n',
  )
  process.exit(1)
}

/** Versions already on the registry, or undefined when it cannot be read. */
async function registryVersions(version) {
  try {
    const response = await fetch(`https://registry.npmjs.org/${encodeURIComponent(pkg.name)}`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(10000),
    })
    if (!response.ok) return undefined
    const body = await response.json()
    const versions = Object.keys(body.versions ?? {}).sort()
    return versions.includes(version) ? undefined : versions
  } catch {
    return undefined
  }
}

console.log(`\nReview market-index.json, then commit and push it:\n  git add market-index.json && git commit -m "chore: repin index for v${version}" && git push`)
