/** Exercise the installed Loader and Settings service against a disposable profile. */
import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { afterAll, test, vi } from 'vitest'
import { findInstalledHost, loadInstalledHost } from './helpers/installed-host.ts'

vi.mock('node:os', async original => {
  const os = await original<typeof import('node:os')>()
  return { ...os, homedir: () => process.env.HOME || os.homedir() }
})

const location = findInstalledHost()
if (!location) {
  test.skip('model settings integration needs an installed Host (DSH_INSTALL_DIR)', () => {})
} else {
  const host = await loadInstalledHost(location, ['@deepseek-ai/dsh-settings'])
  afterAll(host.cleanup)
  const req = createRequire(join(host.base, 'package.json'))
  const load = (pkg: string) => import(pathToFileURL(req.resolve(`@deepseek-ai/${pkg}`)).href)
  const { Context } = await load('cordis')
  const { Loader } = await load('cordis-plugin-loader')
  const { ConfigEditor } = await load('dsh-config-editor')
  const { SettingsForms } = await load('dsh-settings')
  const boot = await load('dsh-app-boot')

  test(`model preferences replace stale overrides live and reject stale revisions (installed Host ${host.version})`, async () => {
    const home = mkdtempSync(join(tmpdir(), 'dca-host-model-settings-'))
    const dir = join(home, 'profiles', 'test')
    const patchPath = join(dir, 'cordis.patch.yml')
    const installAnchor = join(dir, 'package.json')
    const profile = { name: 'test', home, dir, patchPath, installAnchor, cwd: dir, startedBundles: [], overlayPaths: [] }
    const ctx = new Context()
    try {
      vi.stubEnv('HOME', home)
      vi.stubEnv('APPDATA', home)
      vi.stubEnv('DSH_CODEARTS_LEGACY_CONFIG_DIR', join(home, 'legacy'))
      vi.stubEnv('DSH_CONNECT_CODEARTS_LEGACY_CREDENTIAL', join(home, 'legacy.json'))
      vi.stubEnv('CODEARTS_DOCK_AK', 'FAKE_AK')
      vi.stubEnv('CODEARTS_DOCK_SK', 'FAKE_SK')
      vi.stubEnv('CODEARTS_DOCK_SECURITY_TOKEN', 'FAKE_TOKEN')
      vi.stubGlobal('fetch', async () => { throw new Error('unexpected network request') })
      const { Config, name, inject, apply } = await import('../src/index.ts')
      const { persistPreferences, readPreferences } = await import('../src/preferences.ts')
      await persistPreferences({ enabledModelIds: ['n'] })
      const { CredentialProvider } = await import('../src/credentials.ts')
      const { MadaoClient, MODELS_PATH, TENANT_SETTINGS_PATH } = await import('../src/gateway.ts')
      vi.spyOn(CredentialProvider.prototype, 'resolve').mockResolvedValue({
        source: 'env', label: 'Test', key: { ak: 'FAKE_AK', sk: 'FAKE_SK', securityToken: 'FAKE_TOKEN' },
      })
      vi.spyOn(MadaoClient.prototype, 'getJson').mockImplementation(async path => {
        if (path === TENANT_SETTINGS_PATH) return { third_party_model_enabled: false }
        assert.equal(path, MODELS_PATH)
        return { builtinModels: ['m', 'n'].map(id => ({
          model_id: id, model_name: id, enable: true, context_window: 262144, max_tokens: 8192, supports_images: true,
        })) }
      })
      vi.spyOn(MadaoClient.prototype, 'postJson').mockResolvedValue({ variants: {} })

      // Load the shipping bundle in the lower layer, routing its module to the
      // test Loader builtin. Start without a user patch, like a fresh install.
      const bundle = join(dir, 'node_modules', name)
      mkdirSync(bundle, { recursive: true })
      copyFileSync(new URL('../package.json', import.meta.url), join(bundle, 'package.json'))
      const declaration = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8').replace(`name: ${name}`, 'name: cordis:dock')
      const bundlePatch = join(bundle, 'cordis.patch.yml')
      writeFileSync(bundlePatch, declaration)
      writeFileSync(installAnchor, JSON.stringify({ private: true, dsh: { profile: { bundles: [name] } } }))
      const root = join(dir, 'cordis.yml')
      writeFileSync(root, '[]\n')
      ctx.baseUrl = pathToFileURL(dir).href + '/'
      await ctx.plugin(Loader)
      ctx.provide('profileContext', profile)
      new ConfigEditor(ctx)
      const settings = new SettingsForms(ctx)
      let adapter!: { listModels(provider: string): Promise<Array<{ id: string }>> }
      const list = async () => (await adapter.listModels('codearts-dock')).map(model => model.id)
      ctx.provide('llm', {
        registerAdapter(_providers, instance) { adapter = instance; return () => {} },
        registerConfigurableProviders() { return () => {} },
        registerModelDiscovery() { return () => {} },
      })
      const routes = new Map<string, (req: any, res: any) => void>()
      ctx.provide('webServer', {
        register({ path, handler }) {
          routes.set(path, handler)
          return () => { routes.delete(path) }
        },
      })
      const request = (path: string, body?: object) => new Promise<Record<string, any>>(resolve => {
        const url = `/plugins/${name}${path}`
        const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), {
          url, method: body ? 'POST' : 'GET', headers: {}, socket: { remoteAddress: '127.0.0.1' },
        })
        routes.get(url)!(req, { setHeader() {}, writeHead() {}, end(text) { resolve(JSON.parse(text)) } })
      })

      let activations = 0
      const changes: unknown[] = []
      ctx.loader.builtins.dock = {
        Config, inject,
        apply(child, config) {
          activations++
          child.on('loader/volatile-update', () => changes.push(config.modelSelections.get()))
          return apply(child, config)
        },
      }
      await boot.mountRootInclude(ctx, root, boot.readProfilePatches('dsh', profile))
      await ctx.loader.await()
      const descriptor = () => settings.describe().find(row => row.ns === name)
      const saved = () => boot.composeEntries([boot.readProfilePatches('dsh', profile)]).find(row => row.id === name).config
      const { scope } = await request('/models')
      assert.match(scope, /^[a-f0-9]{64}$/)
      assert.deepEqual(await list(), ['n'])
      const migrated = [{ scope, enabledModelIds: ['n'], modelOverrides: {} }]
      const defaults = { enabled: true, composerChip: true }
      await vi.waitFor(() => assert.deepEqual(saved(), { ...defaults, modelSelections: migrated }))
      const selected = [{ scope, enabledModelIds: ['m'], modelOverrides: { m: { images: true, context: 131072 } } }]
      const all = [{ scope, enabledModelIds: [], modelOverrides: {} }]
      const initial = descriptor()
      assert.deepEqual(initial.value.modelSelections, migrated)
      await settings.update(name, { modelSelections: selected }, initial.revision)
      await vi.waitFor(async () => assert.deepEqual(await list(), ['m']))
      const edited = descriptor()
      assert.deepEqual(edited.value.modelSelections, selected)
      assert.deepEqual(saved(), { ...defaults, modelSelections: selected })
      await settings.update(name, { modelSelections: all }, edited.revision)
      await assert.rejects(settings.update(name, { modelSelections: selected }, edited.revision), { code: 'SETTINGS_CONFLICT' })
      const confirmed = [{ scope, enabledModelIds: ['m', 'n'], modelOverrides: {} }]
      await vi.waitFor(() => assert.deepEqual(descriptor().value.modelSelections, confirmed))
      assert.deepEqual(saved(), { ...defaults, modelSelections: confirmed })
      await vi.waitFor(async () => assert.deepEqual(await list(), ['m', 'n']))

      // A save from Dock's own page must take the same native path, without another activation.
      const { selectionRevision, catalogRevision } = await request('/models')
      const result = await request('/models/select', { scope, selectionRevision, catalogRevision, enabledIds: ['m'], overrides: selected[0].modelOverrides })
      assert.notEqual(result.selectionRevision, selectionRevision)
      assert.deepEqual(result, { ok: true, scope, selectionRevision: result.selectionRevision, catalogRevision, enabled: 1, total: 2 })
      const selectionToken = saved().modelSelections[0].selectionToken
      assert.equal(typeof selectionToken, 'string')
      const committed = [{ ...selected[0], selectionToken }]
      const stale = await request('/preferences/save', { scope, selectionRevision, enabledModelIds: ['n'] })
      assert.equal(stale.ok, false)
      assert.equal(stale.selectionRevision, result.selectionRevision)
      assert.deepEqual(saved(), { ...defaults, modelSelections: committed })
      assert.match(readFileSync(patchPath, 'utf8'), /modelSelections/)
      assert.equal(readFileSync(bundlePatch, 'utf8'), declaration)
      assert.deepEqual(await list(), ['m'])
      assert.deepEqual(changes, [migrated, selected, all, confirmed, committed])
      assert.deepEqual(readPreferences(), { enabledModelIds: ['n'] })
      assert.equal(activations, 1, 'saving only volatile settings must keep the running plugin')
    } finally {
      await ctx.fiber.dispose()
      vi.restoreAllMocks()
      vi.unstubAllGlobals()
      vi.unstubAllEnvs()
      rmSync(home, { recursive: true, force: true })
    }
  })
}
