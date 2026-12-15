#!/usr/bin/env node
/** Verify declared package entry artifacts and import the built runtime entry. */
import assert from 'node:assert/strict'
import { existsSync, readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const manifestPath = resolve(root, 'package.json')
const pkg = JSON.parse(readFileSync(manifestPath, 'utf8'))

function declaredEntries(manifest) {
  const entries = []
  const add = (label, value) => {
    if (typeof value !== 'string') return
    const relative = value.replace(/^\.\//, '').trim()
    if (!relative || relative.includes('*')) return
    entries.push({ label, relative })
  }

  add('main', manifest.main)
  add('types', manifest.types)
  if (typeof manifest.bin === 'string') add('bin', manifest.bin)
  else if (manifest.bin && typeof manifest.bin === 'object') {
    for (const [name, value] of Object.entries(manifest.bin)) add(`bin[${name}]`, value)
  }
  if (typeof manifest.exports === 'string') add('exports', manifest.exports)
  else if (manifest.exports && typeof manifest.exports === 'object') {
    for (const [subpath, value] of Object.entries(manifest.exports)) {
      if (typeof value === 'string') add(`exports[${subpath}]`, value)
      else if (value && typeof value === 'object') {
        for (const [condition, target] of Object.entries(value)) add(`exports[${subpath}].${condition}`, target)
      }
    }
  }
  add('dsh.bundle.patch', manifest.dsh?.bundle?.patch)
  return [...new Map(entries.map((entry) => [entry.relative, entry])).values()]
}

const entries = declaredEntries(pkg)
assert.ok(entries.length > 0, `${pkg.name} declares no entry artifacts`)
for (const { label, relative } of entries) {
  assert.ok(existsSync(resolve(root, relative)), `${label} is missing: ${relative}`)
}

const mainPath = resolve(root, pkg.main)
const register = process.argv.includes('--register')
const scratch = register ? mkdtempSync(resolve(tmpdir(), 'dca-packed-entry-')) : null
const nativeOs = createRequire(import.meta.url)('node:os')
const originalHomedir = nativeOs.homedir
const originalFetch = globalThis.fetch
if (scratch) {
  // This check runs in its own process. Redirect profile discovery without
  // changing HOME, and forbid all real network traffic during registration.
  nativeOs.homedir = () => scratch
  syncBuiltinESMExports()
  process.env.APPDATA = scratch
  process.env.DSH_CODEARTS_LEGACY_CONFIG_DIR = resolve(scratch, 'legacy-config')
  process.env.DSH_CONNECT_CODEARTS_LEGACY_CREDENTIAL = resolve(scratch, 'legacy.json')
  delete process.env.CODEARTS_DOCK_AK
  delete process.env.CODEARTS_DOCK_SK
  delete process.env.CODEARTS_DOCK_SECURITY_TOKEN
  globalThis.fetch = async () => { throw new Error('Network is disabled in the packed-entry smoke check') }
}
try {
const loaded = await import(`${pathToFileURL(mainPath).href}?entry-smoke=${Date.now()}`)
assert.equal(typeof loaded, 'object', 'the package entry must import as an ES module')
assert.equal(typeof loaded.apply, 'function', 'the package entry must expose the Harness apply hook')
assert.equal(typeof loaded.meta, 'object', 'the package entry must expose plugin metadata')
if (register) {
  const registrations = { adapters: 0, directories: 0, discoveries: 0, routes: 0 }
  const disposers = []
  const ctx = {
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose); return dispose },
    get() {}, emit() {},
    llm: {
      registerAdapter(providers, adapter) {
        assert.deepEqual(providers, ['codearts-dock'])
        assert.equal(typeof adapter.stream, 'function')
        registrations.adapters++
        return () => {}
      },
      registerConfigurableProviders(entries) { assert.equal(entries[0].provider, 'codearts-dock'); registrations.directories++; return () => {} },
      registerModelDiscovery(namespace, discover) { assert.equal(typeof discover, 'function'); registrations.discoveries++; return () => {} },
    },
    inject(services, activate) {
      activate({ effect: ctx.effect, webServer: { register(route) { assert.equal(typeof route.handler, 'function'); registrations.routes++; return () => {} } } })
    },
  }
  try {
    loaded.apply(ctx, { dailyCheckinEnabled: false })
    await new Promise(done => setImmediate(done))
    assert.equal(registrations.adapters, 1)
    assert.equal(registrations.directories, 1)
    assert.equal(registrations.discoveries, 1)
    assert.ok(registrations.routes > 0, 'the installed archive registers its HTTP routes')
  } finally {
    for (const dispose of disposers.reverse()) await dispose()
    await new Promise(done => setImmediate(done))
  }
  console.log('entry: installed archive registers adapter, provider directory, discovery and HTTP routes')
}
console.log(`entry: ${pkg.main} exists and imports successfully`)
} finally {
  if (scratch) {
    globalThis.fetch = originalFetch
    nativeOs.homedir = originalHomedir
    syncBuiltinESMExports()
    rmSync(scratch, { recursive: true, force: true })
  }
}
