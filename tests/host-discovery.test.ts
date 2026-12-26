/** Host discovery/ASAR handling uses synthetic package code, never a user profile. */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, test } from 'vitest'
import { findInstalledHost, loadInstalledHost, loadInstalledHostPackage, materializeHostArchive } from './helpers/installed-host.ts'

const scratch = mkdtempSync(join(tmpdir(), 'dca-host-discovery-'))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))
const systemApp = '/Applications/DeepSeek Harness.app'
const systemArchive = join(systemApp, 'Contents/Resources/app.asar')
const userArchive = '/Example/Applications/DeepSeek Harness.app/Contents/Resources/app.asar'

test('macOS discovers system and per-user applications without an environment override', () => {
  const options = { installDir: '', platform: 'darwin' as const, homeDir: '/Example' }
  assert.deepEqual(findInstalledHost({ ...options, exists: path => path === systemArchive || path === userArchive }), { kind: 'asar', path: systemArchive })
  assert.deepEqual(findInstalledHost({ ...options, exists: path => path === userArchive }), { kind: 'asar', path: userArchive })
  assert.equal(findInstalledHost({ ...options, platform: 'linux', exists: () => true }), undefined)
  assert.equal(findInstalledHost({ ...options, exists: () => false }), undefined)
})

test('explicit installations take priority and support a package root, app bundle, or ASAR path', () => {
  const direct = join(scratch, 'host')
  assert.deepEqual(findInstalledHost({ installDir: direct, exists: path => path === join(direct, 'node_modules/@deepseek-ai/dsh-llm/package.json') }), { kind: 'directory', path: direct })
  for (const installDir of [systemApp, `${systemApp}/Contents/Resources`, systemArchive, `${systemArchive}/dsh`]) {
    assert.deepEqual(findInstalledHost({ installDir, exists: path => path === systemArchive }), { kind: 'asar', path: systemArchive })
  }
  assert.deepEqual(
    findInstalledHost({ installDir: `${systemArchive}/dsh/node_modules/@deepseek-ai/dsh`, exists: path => path === systemArchive }),
    { kind: 'asar', path: systemArchive },
  )
  assert.throws(() => findInstalledHost({ installDir: join(scratch, 'missing'), exists: () => false }), /DSH_INSTALL_DIR/)
})

type Entry = { files?: Record<string, Entry>; offset?: string; size?: number }
function makeArchive(name: string, files: Record<string, string>, transform?: (header: Entry) => void) {
  const header: Entry = { files: {} }
  const contents: Buffer[] = []
  let offset = 0
  for (const [path, source] of Object.entries(files)) {
    const segments = path.split('/')
    let parent = header
    for (const segment of segments.slice(0, -1)) parent = (parent.files ??= {})[segment] ??= { files: {} }
    const content = Buffer.from(source)
    parent.files![segments.at(-1)!] = { offset: String(offset), size: content.length }
    contents.push(content)
    offset += content.length
  }
  transform?.(header)
  const json = Buffer.from(JSON.stringify(header))
  const headerBytes = Buffer.alloc(8 + Math.ceil(json.length / 4) * 4)
  headerBytes.writeUInt32LE(headerBytes.length - 4, 0)
  headerBytes.writeUInt32LE(json.length, 4)
  json.copy(headerBytes, 8)
  const prefix = Buffer.alloc(8)
  prefix.writeUInt32LE(4, 0)
  prefix.writeUInt32LE(headerBytes.length, 4)
  const path = join(scratch, name)
  writeFileSync(path, Buffer.concat([prefix, headerBytes, ...contents]))
  return path
}

const fixtureFiles = {
  'dsh/package.json': JSON.stringify({ name: 'fixture-host', type: 'module', version: '0.0.0-test' }),
  'dsh/node_modules/@deepseek-ai/dsh-llm/package.json': JSON.stringify({
    name: '@deepseek-ai/dsh-llm', version: '0.0.0-test', type: 'module', main: 'lib/index.js',
    exports: { '.': './lib/index.js', './package.json': './package.json' },
    dependencies: { '@fixture/helper': '1' }, peerDependencies: { 'absent-optional-peer': '1' },
  }),
  'dsh/node_modules/@deepseek-ai/dsh-llm/lib/index.js': "import { marker } from '@fixture/helper'; export class BlockAssembler { marker = marker }",
  'dsh/node_modules/@fixture/helper/package.json': JSON.stringify({ name: '@fixture/helper', type: 'module', main: 'index.js' }),
  'dsh/node_modules/@fixture/helper/index.js': 'export const marker = 7',
}

test('ASAR loading imports the installed package with its real dependency closure and cleans up', async () => {
  const path = makeArchive('valid.asar', fixtureFiles)
  const before = readFileSync(path)
  const host = await loadInstalledHost({ kind: 'asar', path })
  assert.equal(host.version, '0.0.0-test')
  assert.equal(new host.BlockAssembler().marker, 7)
  host.cleanup()
  const extracted = materializeHostArchive(path)
  assert.ok(existsSync(join(extracted.base, 'node_modules/@deepseek-ai/dsh-llm/package.json')))
  extracted.cleanup()
  assert.equal(existsSync(extracted.base), false, 'temporary Host code is removed after verification')
  assert.deepEqual(readFileSync(path), before, 'the installed archive remains byte-for-byte unchanged')
})

test('corrupt archives, missing required dependencies, and path traversal fail instead of skipping', () => {
  const corrupt = join(scratch, 'corrupt.asar')
  writeFileSync(corrupt, 'truncated')
  assert.throws(() => materializeHostArchive(corrupt), /bounds/)
  const missing: Record<string, string> = { ...fixtureFiles }
  delete missing['dsh/node_modules/@fixture/helper/package.json']
  assert.throws(() => materializeHostArchive(makeArchive('missing.asar', missing)), /Missing installed Host dependency/)
  const unsafe = makeArchive('unsafe.asar', fixtureFiles, header => {
    const packages = header.files!.dsh.files!.node_modules.files!['@deepseek-ai'].files!
    packages['dsh-llm'].files!['..'] = { files: {} }
  })
  assert.throws(() => materializeHostArchive(unsafe), /Unsafe Host archive entry/)
})

test('an explicitly discovered Host with an unavailable market contract fails instead of downgrading', async () => {
  const location = { kind: 'asar' as const, path: makeArchive('no-market.asar', fixtureFiles) }
  await assert.rejects(loadInstalledHostPackage(location, '@deepseek-ai/dsh-plugin-market-index'), /Missing installed Host dependency/)
})
