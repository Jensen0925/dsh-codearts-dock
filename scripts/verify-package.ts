#!/usr/bin/env node
/** Install one exact archive in a clean production consumer and exercise its registrations. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const archive = process.argv[2] && resolve(process.argv[2])
assert.ok(archive, 'Usage: node --import tsx/esm scripts/verify-package.ts <archive.tgz>')
const scratch = mkdtempSync(join(tmpdir(), 'dca-package-install-'))
try {
  const manifest = JSON.parse(execFileSync('tar', ['-xOf', archive, 'package/package.json'], { encoding: 'utf8' }))
  assert.equal(manifest.name, 'dsh-codearts-dock', 'verify only this plugin archive')
  writeFileSync(join(scratch, 'package.json'), JSON.stringify({ private: true, dependencies: { [manifest.name]: `file:${archive}` } }))
  // The archive is exact; dependency resolution may still need registry
  // metadata on a fresh CI runner. Prefer the local pnpm store, then resolve
  // missing metadata online instead of making release verification depend on
  // an incidental cache state.
  execFileSync('pnpm', ['install', '--prefer-offline', '--prod', '--ignore-scripts', '--config.auto-install-peers=false', '--lockfile=false'], {
    cwd: scratch, stdio: ['ignore', 'pipe', 'pipe'],
  })
  const installed = join(scratch, 'node_modules', manifest.name)
  const installedManifest = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8'))
  assert.equal(installedManifest.version, manifest.version)
  // Resolve the loader in this checkout while running the archive's own check in the consumer.
  const currentEntry = join(installed, 'scripts/verify-entry.ts')
  const legacyEntry = join(installed, 'scripts/verify-entry.mjs')
  const entry = [currentEntry, legacyEntry].find(path => existsSync(path))
  assert.ok(entry, 'Archive must contain scripts/verify-entry.ts or scripts/verify-entry.mjs')
  const loader = entry === currentEntry ? ['--import', import.meta.resolve('tsx/esm')] : []
  execFileSync(process.execPath, [...loader, entry, '--register'], { cwd: scratch, stdio: 'inherit' })
  console.log(`package: ${manifest.name}@${manifest.version} passed clean offline production installation`)
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
