#!/usr/bin/env node
/** Verify declared package entry artifacts and import the built runtime entry. */
import assert from 'node:assert/strict'
import { existsSync, readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { Readable } from 'node:stream'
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
  const routes = new Map()
  const providers = ['codearts-dock', 'officeace-dock']
  const ctx = {
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose); return dispose },
    get() {}, emit() {},
    llm: {
      listProviders: () => providers.slice(0, registrations.adapters).map(id => ({ id })),
      registerAdapter(ids, adapter) {
        assert.deepEqual(ids, [providers[registrations.adapters]])
        assert.equal(typeof adapter.stream, 'function')
        registrations.adapters++
        return () => {}
      },
      registerConfigurableProviders(entries) { assert.equal(entries[0].provider, providers[registrations.directories++]); return () => {} },
      registerModelDiscovery(namespace, discover) { assert.equal(typeof discover, 'function'); registrations.discoveries++; return () => {} },
    },
    inject(services, activate) {
      activate({ effect: ctx.effect, webServer: { register(route) {
        assert.equal(typeof route.handler, 'function')
        routes.set(route.path, route.handler)
        registrations.routes++
        return () => routes.delete(route.path)
      } } })
    },
  }
  try {
    loaded.apply(ctx, { dailyCheckinEnabled: false })
    await new Promise(done => setImmediate(done))
    assert.equal(registrations.adapters, 1)
    assert.equal(registrations.directories, 1)
    assert.equal(registrations.discoveries, 1)
    assert.ok(registrations.routes > 0, 'the installed archive registers its HTTP routes')
    // Exercise the packed login and model client without installing a second
    // provider, invoking the desktop browser, or contacting any remote service.
    const clawRoot = 'https://agentarts.cn-southwest-2.myhuaweicloud.com/v1/claw'
    const officeRoot = 'https://modelgw-0004.officeace.cn-southwest-2.huaweicloud-agentarts.com/v2'
    const requests: string[] = []
    const probes: string[] = []
    globalThis.fetch = async (input, init) => {
      const url = String(input)
      requests.push(url)
      switch (url) {
        case clawRoot + '/auth/state': return Response.json({ state: 'offline-state' })
        case clawRoot + '/auth/code?state=offline-state': return Response.json({ code: 'offline-code' })
        case 'https://sts.cn-north-4.myhuaweicloud.com/v1/oauth2/tokens': return Response.json({ credentials: {
          access_key_id: 'offline-ak', secret_access_key: 'offline-sk', security_token: 'offline-token',
          expiration: new Date(Date.now() + 3600_000).toISOString(),
        } })
        case clawRoot + '/client-permission-validate': return Response.json({
          account_id: 'offline-user', subscription: { model_info: {
            model_auth_info: { model_app_key: 'offline-app', model_app_secret: 'offline-secret' },
            model_api_url_base: 'modelgw-0004.officeace.cn-southwest-2.huaweicloud-agentarts.com',
          } },
        })
        case officeRoot + '/models': return Response.json({ data: [{ id: 'fixture' }, { id: 'missing-fixture' }] })
        case officeRoot + '/chat/completions': {
          assert.equal(init?.method, 'POST')
          assert.equal(new Headers(init.headers).get('authorization'), 'Basic ' + Buffer.from('offline-app:offline-secret').toString('base64'))
          const body = JSON.parse(String(init.body))
          assert.equal(body.stream, true)
          assert.equal(body.max_tokens, 8)
          assert.deepEqual(body.messages, [{ role: 'user', content: 'Reply OK.' }])
          assert.equal(body.tools, undefined)
          assert.ok(['fixture', 'missing-fixture'].includes(body.model))
          probes.push(body.model)
          if (body.model === 'missing-fixture') return Response.json({ error: { code: 'ModelArts.81009' } }, { status: 404 })
          return new Response('data: ' + JSON.stringify({ choices: [{ delta: { content: 'OK' }, finish_reason: 'stop' }] })
            + '\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
        }
        default: throw new Error('Unexpected request in offline verification')
      }
    }
    const office = (path: string, body: object = {}) => {
      const url = '/plugins/dsh-codearts-dock/officeace' + path
      const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
        method: 'POST', url, headers: {}, socket: { remoteAddress: '127.0.0.1' },
      })
      return new Promise<any>(resolve => routes.get(url)(req, {
        setHeader() {}, writeHead() {}, end(text) { resolve(JSON.parse(text)) },
      }))
    }
    const login = await office('/auth/start')
    assert.ok(login.ok && login.sessionId)
    assert.equal((await office('/auth/poll', { sessionId: login.sessionId })).stage, 'complete')
    assert.deepEqual(probes.slice().sort(), ['fixture', 'missing-fixture'], 'authorization checks each catalog model once')
    assert.deepEqual(requests, [clawRoot + '/auth/state', clawRoot + '/auth/code?state=offline-state',
      'https://sts.cn-north-4.myhuaweicloud.com/v1/oauth2/tokens', clawRoot + '/client-permission-validate',
      officeRoot + '/models', officeRoot + '/chat/completions', officeRoot + '/chat/completions'])
    const requestsBeforeStatus = requests.length
    const result = await office('/status')
    assert.equal(result.hostAvailable, false)
    assert.equal(result.accounts[0].kind, 'native')
    assert.deepEqual(result.models.map(model => model.id), ['fixture'], 'unavailable catalog models never enter the installed picker')
    assert.equal(requests.length, requestsBeforeStatus, 'status reads must not repeat model probes or contact upstream services')
    assert.equal(registrations.adapters, 2)
    assert.equal(registrations.directories, 2)
    assert.equal(registrations.discoveries, 1, 'the two channels share one settings namespace')
  } finally {
    for (const dispose of disposers.reverse()) await dispose()
    await new Promise(done => setImmediate(done))
  }
  console.log('entry: installed archive registers CodeArts and on-demand OfficeAce, discovery and HTTP routes')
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
