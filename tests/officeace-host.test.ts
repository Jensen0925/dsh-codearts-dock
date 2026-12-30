/** Real LLM registries, isolated storage and synthetic OfficeAce responses only. */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, test, vi } from 'vitest'
import { findInstalledHost, loadInstalledHost } from './helpers/installed-host.ts'

const home = mkdtempSync(join(tmpdir(), 'dock-officeace-host-'))
vi.stubEnv('APPDATA', home)
afterAll(() => { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }) })
assert.equal((await import('../src/paths.ts')).CONFIG_DIR, join(home, 'dsh-codearts-dock'))
const { installOfficeAce } = await import('../src/officeace/service.ts')
const { createCodeArtsAdapter } = await import('../src/adapter.ts')

afterEach(() => {
  vi.unstubAllGlobals()
  rmSync(join(home, 'dsh-codearts-dock'), { recursive: true, force: true })
})

const id = 'shared'
const tool = { type: 'tool-call', id: 'call_1', name: 'echo', arguments: '{"x":1}' }
function mockOfficeCloud(seen: string[], probes: Array<{ model: string; maxTokens: number }>) {
  const service = 'https://agentarts.cn-southwest-2.myhuaweicloud.com/v1/claw'
  const origin = 'https://officeace.cn-southwest-2.huaweicloud-agentarts.com'
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    switch (url) {
      case service + '/auth/state': return Response.json({ state: 'host-fixture' })
      case service + '/auth/code?state=host-fixture': return Response.json({ state: 'host-fixture', code: 'fake-code' })
      case 'https://sts.cn-north-4.myhuaweicloud.com/v1/oauth2/tokens':
        return Response.json({ credentials: {
          access_key_id: 'fake-ak', secret_access_key: 'fake-sk', security_token: 'fake-token',
          expiration: new Date(Date.now() + 3600_000).toISOString(),
        } })
      case service + '/client-permission-validate':
        return Response.json({ account_id: 'host-fixture-account', subscription: { model_info: {
          model_api_url_base: origin, model_auth_info: { model_app_key: 'fake-app', model_app_secret: 'fake-secret' },
        } } })
      case origin + '/v2/models': return Response.json({ models: [{ id }] })
      case origin + '/v2/chat/completions': {
        const body = JSON.parse(String(init.body))
        assert.equal(body.model, id)
        if (!body.tools?.length) {
          assert.equal(body.max_tokens, 8)
          assert.deepEqual(body.messages, [{ role: 'user', content: 'Reply OK.' }])
          probes.push({ model: body.model, maxTokens: body.max_tokens })
          return new Response('data: ' + JSON.stringify({ choices: [{ delta: { content: 'OK' }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n')
        }
        seen.push(url, body.model, body.tools[0].function.name)
        const chunks = [
          { delta: { content: 'hello' } },
          { delta: { tool_calls: [{ index: 0, id: tool.id, function: { name: tool.name, arguments: tool.arguments } }] }, finish_reason: 'tool_calls' },
        ]
        return new Response(chunks.map(choice => 'data: ' + JSON.stringify({ choices: [choice] }) + '\n\n').join('') + 'data: [DONE]\n\n')
      }
      default: assert.fail('Unexpected request in offline registry test')
    }
  })
  return origin + '/v2/chat/completions'
}

const pinned = { kind: 'directory' as const, path: fileURLToPath(new URL('../', import.meta.url)) }
const installed = findInstalledHost()
for (const location of installed ? [pinned, installed] : [pinned]) {
  const host = await loadInstalledHost(location)
  afterAll(host.cleanup)
  test.each(['built-in', 'delegated'])(`OfficeAce %s isolates model routes and unloads cleanly (${location === pinned ? 'pinned LLM' : 'installed Host'} ${host.version})`, async mode => {
    const builtin = mode === 'built-in'
    const listeners = new Map()
    const ctx = {
      events: { dispatch: (_kind, [event]) => listeners.has(event) ? [listeners.get(event)] : [] },
      logger: { warn() {} }, get: () => undefined,
      waterfall: (_service, _event, _options, next) => next(),
      effect(fn) {
        const effect = fn()
        if (!effect?.next) return effect
        const cleanup = effect.next().value
        return () => { cleanup?.(); effect.return?.() }
      },
    }
    const llm = Object.create(host.LlmRuntime.prototype, { ctx: { value: ctx } })
    Object.assign(llm, { adapters: new Map(), directory: new Map(), discoveries: new Map() })
    const signal = new AbortController().signal
    const seen: string[] = []
    const probes: Array<{ model: string; maxTokens: number }> = []
    if (!builtin) vi.stubGlobal('fetch', async () => assert.fail('Unexpected network request'))
    const destination = builtin ? mockOfficeCloud(seen, probes) : 'officeace'
    let contextWindow = 524288
    let delegated = 0
    let inputModalities = ['text', 'image']
    let reasoning: { efforts: Array<{ id: string; name: string }>; defaultEffort: string } | undefined
    const releaseProvider = builtin ? undefined : llm.registerAdapter(['officeace'], new class extends host.LlmAdapter {
      providerInfo(provider) { return { id: provider, name: 'OfficeAce' } }
      async listModels(provider) { return [{ provider, id, name: 'Office model' }] }
      async resolveModel(provider, id) { return { provider, id, name: 'Office model', context: { contextWindow }, inputModalities, reasoning } }
      async *stream(options) {
        delegated++
        seen.push(options.provider, options.model, options.tools[0].name)
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'hello' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'hello' } }
        yield { type: 'block-start', index: 1, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 1, id: tool.id, name: tool.name, argumentsDelta: tool.arguments }
        yield { type: 'block-end', index: 1, block: tool }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      }
    }())
    const codeModel = { id, name: 'Code model', context: 262144, maxOutput: 32768, strengths: [] }
    const releaseCode = llm.registerAdapter(['codearts-dock'], createCodeArtsAdapter({
      catalog: { models: () => [codeModel], find: () => codeModel },
    }))
    const settingsNs = 'dsh-codearts-dock'
    const releaseDirectory = llm.registerConfigurableProviders([{
      provider: 'codearts-dock', displayName: 'CodeArts', settingsNs, settingsPath: [], declared: false,
    }])
    let releaseOffice!: () => void
    const service = installOfficeAce({
      llm, get: ctx.get, emit: () => {}, on: (name, fn) => listeners.set(name, fn),
      effect: fn => { releaseOffice = fn() },
    }, settingsNs, signal, true)
    const releaseDiscovery = llm.registerModelDiscovery(settingsNs, async () => service.discover())
    assert.equal(service.status().activeId, null)
    if (builtin) {
      assert.deepEqual(llm.listProviders().map(row => row.id), ['codearts-dock'])
      const login = await service.mutate('/officeace/auth/start', {}, signal)
      assert.ok('sessionId' in login)
      const result = await service.mutate('/officeace/auth/poll', { sessionId: login.sessionId }, signal)
      assert.deepEqual(result, { ok: true, stage: 'complete' })
      assert.equal(service.status().hostAvailable, false)
      assert.deepEqual(service.status().accounts.map(a => a.kind), ['native'])
      assert.deepEqual(probes, [{ model: id, maxTokens: 8 }])
    } else await service.mutate('/officeace/accounts/connect', {}, signal)
    assert.deepEqual(llm.listConfigurableProviders().map(row => row.provider), ['codearts-dock', 'officeace-dock'])
    assert.equal((await llm.discoverModels(settingsNs, { provider: 'officeace-dock' }))[0].id, id)
    assert.deepEqual((await llm.listModels('officeace-dock')).map(row => [row.provider, row.id, row.name]),
      [['officeace-dock', id, builtin ? id : 'Office model']])
    assert.deepEqual((await llm.listModels('codearts-dock')).map(row => [row.provider, row.id, row.name]),
      [['codearts-dock', id, 'Code model']])
    const call = await llm.prepareCall({ provider: 'officeace-dock', model: id })
    assert.equal(call.config.provider, 'officeace-dock')
    assert.equal(call.context?.contextWindow, builtin ? undefined : 524288)
    assert.equal((await llm.prepareCall({ provider: 'codearts-dock', model: id })).context.contextWindow, 262144)
    const assembler = new host.BlockAssembler()
    const deltas: string[] = []
    for await (const chunk of call.stream({
      ...call.config, messages: [host.createUserMessage({ content: [{ type: 'text', text: 'ping' }] })],
      tools: [{ name: 'echo', description: 'Echo', parameters: { type: 'object' } }],
    })) {
      if (chunk.type === 'text-delta') deltas.push(chunk.text)
      if (chunk.type === 'tool-call-delta') deltas.push(chunk.argumentsDelta)
      assembler.push(chunk)
    }
    assert.deepEqual(seen, [destination, id, 'echo'])
    assert.equal(probes.length, builtin ? 1 : 0, 'model discovery and the conversation must not repeat catalog probes')
    assert.deepEqual(deltas, ['hello', tool.arguments])
    assert.deepEqual(assembler.blocks(), [{ type: 'text', text: 'hello' }, tool])
    assert.equal(assembler.finish.kind, 'tool-calls')
    if (releaseProvider) {
      const vision = await llm.prepareCall({ provider: 'officeace-dock', model: id })
      inputModalities = ['text']
      const image = { attachmentId: 'sha256:' + 'a'.repeat(64), mediaType: 'image/png', width: 1, height: 1, bytes: 3 }
      const visionResult: string[] = []
      for await (const chunk of vision.stream({
        ...vision.config, messages: [host.createUserMessage({ content: [{ type: 'image', attachment: image }] })],
      })) visionResult.push(chunk.reason?.kind)
      assert.deepEqual(visionResult, ['error'])
      assert.equal(delegated, 1, 'the inner provider must not silently project retained images to text')
      reasoning = { efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high' }
      const thinking = await llm.prepareCall({ provider: 'officeace-dock', model: id })
      reasoning = undefined
      const thinkingResult: string[] = []
      for await (const chunk of thinking.stream({ ...thinking.config, messages: [] })) thinkingResult.push(chunk.reason?.failure?.code)
      assert.deepEqual(thinkingResult, ['INVALID_REQUEST'])
      assert.equal(delegated, 1, 'withdrawn effort must fail before host dispatch')
      const stale = await llm.prepareCall({ provider: 'officeace-dock', model: id })
      contextWindow = 131072
      const terminal: any[] = []
      for await (const chunk of stale.stream({ ...stale.config, messages: [host.createUserMessage({ content: [{ type: 'text', text: 'ping' }] })] })) {
        terminal.push(chunk)
      }
      assert.deepEqual(terminal.map(chunk => chunk.reason?.kind), ['error'])
      assert.equal(terminal[0].reason.failure.code, 'INVALID_REQUEST')
      assert.equal(terminal[0].reason.failure.status, 422)
      assert.match(terminal[0].reason.failure.message, /重新准备/)
      assert.equal(delegated, 1, 'a prepared larger window must never reach the smaller model')
      assert.deepEqual(seen, [destination, id, 'echo'])
      releaseProvider()
      assert.deepEqual(await llm.listModels('officeace-dock'), [])
      await assert.rejects(llm.prepareCall({ provider: 'officeace-dock', model: id }))
    }
    await service.mutate('/officeace/accounts/remove', { id: service.status().activeId }, signal)
    await assert.rejects(llm.prepareCall({ provider: 'officeace-dock', model: id }))
    assert.deepEqual(llm.listConfigurableProviders().map(row => row.provider), ['codearts-dock'])
    releaseOffice()
    releaseDiscovery()
    releaseDirectory()
    assert.equal((await llm.resolveModelInfo('codearts-dock', id)).name, 'Code model')
    releaseCode()
    assert.deepEqual(llm.listProviders(), [])
  })
}
