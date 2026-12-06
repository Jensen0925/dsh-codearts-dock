/** Real Host registry checks; the optional peer package is copied into a scratch directory. */
import assert from 'node:assert/strict'
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'
import { afterAll, test } from 'vitest'
import { createCodeArtsAdapter, PROVIDER_ID, PROVIDER_NAME } from '../src/adapter.ts'
import { findInstalledHost, loadInstalledHost } from './helpers/installed-host.ts'

const location = findInstalledHost()
const originalDir = process.env.DSH_CODEARTS_ORIGINAL_DIR?.trim()

if (!location) {
  test.skip('dual-provider integration needs an installed Host (DSH_INSTALL_DIR)', () => {})
} else {
  const host = await loadInstalledHost(location, originalDir ? [
    '@deepseek-ai/dsh-llm-pi-ai', '@deepseek-ai/dsh-settings', '@deepseek-ai/schemastery',
  ] : [])
  afterAll(host.cleanup)

  /** Exercise the installed registry methods with effect lifetimes but without starting a user profile. */
  function registry() {
    const disposers: Array<() => void> = []
    const context = {
      events: { dispatch: () => [] },
      logger: { warn() {} },
      waterfall: (_service, _event, _options, fallback) => fallback(),
      get: () => undefined,
      effect(fn: () => any) {
        const value = fn()
        let dispose: () => void
        if (value?.next) {
          const cleanup = value.next().value
          dispose = () => { cleanup?.(); value.return?.() }
        } else dispose = typeof value === 'function' ? value : () => {}
        disposers.push(dispose)
        return dispose
      },
    }
    const llm = Object.create(host.LlmRuntime.prototype)
    Object.defineProperty(llm, 'ctx', { value: context })
    Object.assign(llm, { adapters: new Map(), directory: new Map(), discoveries: new Map() })
    return { llm, dispose: () => disposers.reverse().forEach(fn => fn()) }
  }

  const model = {
    id: 'shared-model', name: 'Dock model', context: 262144, maxOutput: 32768,
    supportsImages: false, strengths: ['high', 'max'], defaultStrength: 'high',
  }
  function dockAdapter() {
    return createCodeArtsAdapter({
      credentials: { resolve: async () => { throw new Error('catalog checks must not read credentials') } },
      catalog: { models: () => [model], find: id => id === model.id ? model : undefined },
    })
  }
  function peerAdapter() {
    return new class extends host.LlmAdapter {
      providerInfo(provider) { return { id: provider, name: 'CodeArts' } }
      async listModels(provider) { return [{ provider, id: model.id, name: 'Original model' }] }
      async resolveModel(provider, id) {
        return { provider, id, name: 'Original model', context: { contextWindow: 524288 } }
      }
    }()
  }

  for (const order of ['original-first', 'dock-first']) {
    test(`same model id keeps its owning adapter and directory in the real Host (${order}, ${host.version})`, async () => {
      const { llm, dispose } = registry()
      try {
        const adapters = { codearts: peerAdapter(), [PROVIDER_ID]: dockAdapter() }
        const providers = order === 'original-first' ? ['codearts', PROVIDER_ID] : [PROVIDER_ID, 'codearts']
        const releases = new Map<string, () => void>()
        for (const provider of providers) {
          releases.set(provider, llm.registerAdapter([provider], adapters[provider]))
          llm.registerConfigurableProviders([{
            provider, displayName: provider === PROVIDER_ID ? PROVIDER_NAME : 'CodeArts',
            settingsNs: provider === PROVIDER_ID ? 'dsh-codearts-dock' : 'llm-codearts', settingsPath: [],
          }])
        }
        assert.deepEqual(llm.listProviders().map(provider => provider.id).sort(), ['codearts', 'codearts-dock'])
        assert.equal(llm.listConfigurableProviders().length, 2)
        for (const provider of ['codearts', PROVIDER_ID, 'codearts']) {
          const list = await llm.listModels(provider)
          assert.equal(list[0].provider, provider)
          assert.equal(list[0].id, model.id)
          const info = await llm.resolveModelInfo(provider, model.id)
          assert.equal(info.provider, provider)
          assert.equal(info.name, provider === PROVIDER_ID ? model.name : 'Original model')
          const call = await llm.prepareCall({ provider, model: model.id })
          assert.equal(call.config.provider, provider)
          assert.equal(call.context.contextWindow, provider === PROVIDER_ID ? model.context : 524288)
        }
        assert.throws(() => llm.registerAdapter(['codearts'], dockAdapter()), /already registered/)
        releases.get('codearts')!()
        assert.deepEqual(llm.listProviders().map(provider => provider.id), [PROVIDER_ID])
        assert.equal((await llm.resolveModelInfo(PROVIDER_ID, model.id)).name, model.name)
      } finally { dispose() }
    })
  }

  if (!originalDir) {
    test.skip('actual dsh-codearts@1.4.18 peer: set DSH_CODEARTS_ORIGINAL_DIR to its unpacked npm package', () => {})
  } else {
    const scratch = mkdtempSync(join(tmpdir(), 'dca-peer-package-'))
    afterAll(() => rmSync(scratch, { recursive: true, force: true }))
    const manifest = JSON.parse(readFileSync(join(originalDir, 'package.json'), 'utf8'))
    assert.equal(manifest.name, 'dsh-codearts')
    assert.equal(manifest.version, '1.4.18', 're-run the integration against an explicitly reviewed peer release')
    const copy = join(scratch, 'original')
    cpSync(resolve(originalDir), copy, {
      recursive: true,
      filter: path => !relative(resolve(originalDir), path).split('/').includes('node_modules'),
    })
    symlinkSync(join(host.base, 'node_modules'), join(copy, 'node_modules'), 'dir')
    const original = await import(pathToFileURL(join(copy, manifest.main)).href)

    test('published dsh-codearts 1.4.18 and Dock register, select the same id, and unload independently', async () => {
      const { llm, dispose } = registry()
      const requests: string[] = []
      const server = createServer(async (request, response) => {
        let body = ''
        for await (const chunk of request) body += chunk
        assert.equal(JSON.parse(body).model, model.id)
        requests.push('codearts')
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        for (const payload of [
          { id: 'scratch', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: 'original response' }, finish_reason: null }] },
          { id: 'scratch', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
        ]) response.write(`data: ${JSON.stringify(payload)}\n\n`)
        response.end('data: [DONE]\n\n')
      })
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      try {
        const address = server.address()
        assert.ok(address && typeof address === 'object')
        assert.equal(original.CODEARTS_PROVIDER, 'codearts')
        const { adapter } = original.createCodeArtsAdapter({
          shim: { baseUrl: () => `http://127.0.0.1:${address.port}`, token: () => 'scratch-only-token' },
          catalog: { current: () => [{ id: model.id, name: 'Published original model', contextWindow: 524288, maxTokens: 16384, supportsImages: true }] },
        })
        const releaseOriginal = llm.registerAdapter([original.CODEARTS_PROVIDER], adapter)
        llm.registerConfigurableProviders([{
          provider: original.CODEARTS_PROVIDER, displayName: 'CodeArts',
          settingsNs: original.CODEARTS_SETTINGS_NS, settingsPath: [], declared: false,
        }])
        const dock = createCodeArtsAdapter({
          credentials: { resolve: async () => ({ key: { ak: 'scratch-ak', sk: 'scratch-sk' } }) },
          catalog: { models: () => [model], find: id => id === model.id ? model : undefined },
          createClient: () => ({
            heartbeat: async () => true,
            streamChat: async function* () {
              requests.push(PROVIDER_ID)
              yield { text: 'dock response' }
              yield { finish: 'stop' }
              yield { done: true }
            },
          }),
        })
        const releaseDock = llm.registerAdapter([PROVIDER_ID], dock)
        llm.registerConfigurableProviders([{
          provider: PROVIDER_ID, displayName: PROVIDER_NAME,
          settingsNs: 'dsh-codearts-dock', settingsPath: [], declared: false,
        }])
        assert.deepEqual(llm.listProviders(), [{ id: 'codearts', name: 'CodeArts' }, { id: PROVIDER_ID, name: PROVIDER_NAME }])
        assert.deepEqual(llm.listConfigurableProviders().map(entry => [entry.provider, entry.settingsNs]), [
          ['codearts', original.CODEARTS_SETTINGS_NS], [PROVIDER_ID, 'dsh-codearts-dock'],
        ])
        for (const provider of ['codearts', PROVIDER_ID, 'codearts']) {
          const models = await llm.listModels(provider)
          assert.equal(models[0].provider, provider)
          assert.equal(models[0].id, model.id)
          const prepared = await llm.prepareCall({ provider, model: model.id })
          assert.equal(prepared.config.provider, provider)
          assert.equal(prepared.context.contextWindow, provider === PROVIDER_ID ? model.context : 524288)
          const assembler = new host.BlockAssembler()
          for await (const chunk of prepared.stream({
            ...prepared.config,
            messages: [host.createUserMessage({ content: [{ type: 'text', text: 'ping' }] })],
          })) assembler.push(chunk)
          assert.equal(assembler.blocks().filter(block => block.type === 'text').map(block => block.text).join(''),
            provider === PROVIDER_ID ? 'dock response' : 'original response')
        }
        assert.deepEqual(requests, ['codearts', PROVIDER_ID, 'codearts'])
        releaseDock()
        assert.equal((await llm.resolveModelInfo('codearts', model.id)).name, 'Published original model')
        releaseOriginal()
        assert.deepEqual(llm.listProviders(), [])
      } finally {
        dispose()
        server.closeAllConnections()
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
      }
    })
  }
}
