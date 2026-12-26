/** Exercise the Loader ordering used by Cordis without a user profile or a real gateway. */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test, vi } from 'vitest'
import { chatLifetime, type ChatLifetime } from '../src/chat-lifecycle.ts'
import { createCodeArtsAdapter, PROVIDER_ID } from '../src/adapter.ts'
import { CHAT_PATH, MadaoClient } from '../src/gateway.ts'
import { activityReason } from '../src/features.ts'
import { findInstalledHost, loadInstalledHost } from './helpers/installed-host.ts'

const location = findInstalledHost()
test.skipIf(!location)('the installed Loader preserves the chat owner on replacement and aborts it on disable', async () => {
  const host = await loadInstalledHost(location!, ['@deepseek-ai/cordis-plugin-loader'])
  try {
    const require = createRequire(join(host.base, 'package.json'))
    const { Context } = await import(pathToFileURL(require.resolve('@deepseek-ai/cordis')).href)
    const { Loader } = await import(pathToFileURL(require.resolve('@deepseek-ai/cordis-plugin-loader')).href)
    const ctx = new Context()
    await ctx.plugin(Loader, {})
    const owners: ChatLifetime[] = []
    const mount = async () => {
      const plugin = { apply(context) { owners.push(chatLifetime(context)!) } }
      ctx.loader.builtins.dock = plugin
      await ctx.loader.root.update([{ id: 'dock', name: 'cordis:dock' }])
      await ctx.loader.await()
      return plugin
    }
    const first = await mount()
    const signal = owners[0].controller.signal
    // Harness stops the old module via the registry before reapplying its profile.
    ctx.registry.delete(first)
    await ctx.loader.await()
    await mount()
    assert.equal(owners[1].controller.signal, signal)
    assert.equal(signal.aborted, false)
    await ctx.loader.root.update([{ id: 'dock', name: 'cordis:dock', disabled: true }])
    await ctx.loader.await()
    assert.equal(signal.aborted, true)
  } finally { host.cleanup() }
})

function generation(entry: object, report?: ChatLifetime['report']) {
  const fiber = { uid: 1 as number | null, runtime: { callback() {} }, entry }
  const lifecycle = new AbortController()
  let registered = true
  let notify!: (fiber: any) => void
  let dispose!: () => void
  const chats = chatLifetime({
    fiber, registry: { has: () => registered },
    on(event, callback) { assert.equal(event, 'internal/plugin'); notify = callback },
    effect(setup) { dispose = setup() },
  }, report)!
  const close = (replacement: boolean) => {
    fiber.uid = null
    registered = !replacement
    notify(fiber)
    registered = false
    lifecycle.abort()
    dispose()
  }
  return { chats, signal: lifecycle.signal, close }
}

function harness() {
  const entry = {}
  const beats: string[] = []
  const calls: string[] = []
  let switches = 0
  const mount = () => {
    const owner = generation(entry)
    const adapter = createCodeArtsAdapter({
      ...owner, catalog: { find: () => undefined },
      accountPool: { bind: () => ({
        resolve: async () => ({ key: {} }),
        next: async () => { switches++; return null },
        recordFailure() {},
      }) },
      createClient: () => ({
        gateway: 'https://offline.example.test', defaultSessionId: 'offline',
        heartbeat: async (status: string) => { beats.push(status) },
        async *streamChat(request: any) {
          calls.push(request.model)
          yield { reasoning: 'thinking' }
          request.signal.throwIfAborted()
          yield { text: 'answer', finish: 'stop' }
        },
      }),
    })
    const start = (model: string, signal?: AbortSignal) => adapter.stream({ provider: PROVIDER_ID, model, messages: [], signal })
    return { ...owner, start }
  }
  return { mount, beats, calls, get switches() { return switches } }
}

async function consume(stream: AsyncIterable<any>) {
  const chunks: any[] = []
  for await (const chunk of stream) chunks.push(chunk)
  assert.equal(chunks.filter(c => c.type === 'finish').length, 1)
  return { reason: chunks.at(-1).reason, text: chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('') }
}

function gate() {
  let release!: () => void
  const wait = new Promise<void>(resolve => { release = resolve })
  return { release, wait }
}

test.each(['negotiating', 'sent'])('HMR respects the real chat POST boundary while %s', async phase => {
  const entry = {}
  const old = generation(entry)
  const reached = gate(), resume = gate()
  const requests: string[] = []
  const credentials = { ak: 'TEST_CHAT_AK', sk: 'TEST_CHAT_SK', securityToken: 'TEST_CHAT_TOKEN' }
  const client = new MadaoClient({
    credentials,
    fetch: async url => {
      requests.push(url.pathname)
      reached.release()
      await resume.wait
      return new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
    },
  })
  Object.assign(client, {
    heartbeat: async () => true,
    negotiate: async () => {
      if (phase === 'negotiating') {
        reached.release()
        await resume.wait
      }
      return { keyId: 'offline', key: Buffer.alloc(16), expiresAt: Date.now() + 3600000 }
    },
  })
  const adapter = createCodeArtsAdapter({
    ...old, credentials: { resolve: async () => ({ key: credentials }) }, catalog: { find: () => undefined },
    createClient: () => client, onRequest: () => requests.push('dispatch'),
  })
  const result = consume(adapter.stream({ provider: PROVIDER_ID, model: 'offline', messages: [] }))
  await reached.wait
  old.close(true)
  const current = generation(entry)
  try {
    if (phase === 'negotiating') {
      // Stop waiting immediately, even while the shared exchange is unresolved.
      assert.equal((await result).reason.failure.code, 'PLUGIN_UNLOADED')
      resume.release()
      await new Promise(setImmediate)
      assert.deepEqual(requests, [])
    } else {
      resume.release()
      assert.deepEqual(await result, { reason: { kind: 'stop' }, text: 'ok' })
      assert.deepEqual(requests, ['dispatch', CHAT_PATH])
    }
  } finally { resume.release(); current.close(false) }
})

test.each(['gap', 'inherited', 'deadline', 'caller', 'disable'])('HMR forwards only actionable failure categories (%s)', async phase => {
  const entry = {}
  const stale = vi.fn(), reports = vi.fn()
  const old = generation(entry, stale)
  const caller = new AbortController()
  const adapter = createCodeArtsAdapter({
    ...old, credentials: { resolve: async () => ({ key: {} }) }, catalog: { find: () => undefined },
    classifyError: activityReason, onError: stale,
    createClient: () => ({ heartbeat: async () => true, streamChat: async function* () {
      yield { text: 'private reply' }
      throw Object.assign(new Error('private transport detail'), { code: 'ECONNRESET' })
    } }),
  })
  const stream = adapter.stream({ provider: PROVIDER_ID, model: 'offline', messages: [], signal: caller.signal })
  await stream.next()
  assert.equal((await stream.next()).value.type, 'text-delta')
  old.close(true)
  assert.equal(old.chats.report, undefined)
  let current = phase === 'gap' ? undefined : generation(entry, reports)
  if (phase === 'caller') caller.abort()
  if (phase === 'deadline') caller.abort(new DOMException('private timeout detail', 'TimeoutError'))
  if (phase === 'disable') current!.close(false)
  const { reason } = await consume(stream)
  if (!current) {
    assert.deepEqual([...old.chats.pendingFailures!], [['network', 'partial']])
    current = generation(entry, reports)
    assert.equal(current.chats.pendingFailures, undefined)
  }
  const stopped = phase === 'caller' || phase === 'disable'
  assert.equal(reason.failure.code, phase === 'caller' ? 'ABORTED' : phase === 'disable' ? 'PLUGIN_UNLOADED'
    : phase === 'deadline' ? 'TIMEOUT' : 'STREAM_CLOSED')
  assert.deepEqual(stale.mock.calls, [])
  assert.deepEqual(reports.mock.calls, stopped ? [] : [['network', 'partial']])
  if (phase !== 'disable') current.close(false)
})

test('HMR keeps a dispatched reply, stops stale dispatch and shares busy/idle across generations', async () => {
  const app = harness()
  const old = app.mount()
  const active = old.start('active')
  assert.equal((await active.next()).value.type, 'block-start')
  assert.equal((await active.next()).value.type, 'reasoning-delta')
  old.close(true)
  const current = app.mount()
  assert.equal((await consume(old.start('stale'))).reason.failure.code, 'PLUGIN_UNLOADED')
  const concurrent = current.start('new')
  assert.equal((await concurrent.next()).value.type, 'block-start')
  assert.deepEqual(await consume(active), { reason: { kind: 'stop' }, text: 'answer' })
  assert.deepEqual(app.beats, ['busy'])
  assert.deepEqual(await consume(concurrent), { reason: { kind: 'stop' }, text: 'answer' })
  assert.deepEqual(app.beats, ['busy', 'idle'])
  assert.deepEqual(app.calls, ['active', 'new'])
  assert.equal(app.switches, 0)
  current.close(false)
})

test.each(['caller', 'disable'])('when both signals fire, an inherited stream reports the first cause (%s)', async first => {
  const app = harness()
  const old = app.mount()
  const caller = new AbortController()
  const stream = old.start('active', caller.signal)
  await stream.next()
  await stream.next()
  old.close(true)
  const current = app.mount()
  // Both signals fire while the host is still processing the previous delta.
  if (first === 'caller') caller.abort()
  current.close(false)
  if (first === 'disable') caller.abort()
  const { reason, text } = await consume(stream)
  assert.equal(reason.failure.code, first === 'disable' ? 'PLUGIN_UNLOADED' : 'ABORTED')
  assert.equal(text, '')
})

test.each(['caller', 'disable', 'missing replacement'])('an old stream still stops on %s', async cause => {
  vi.useFakeTimers()
  try {
    const app = harness()
    const old = app.mount()
    const caller = new AbortController()
    const stream = old.start('active', caller.signal)
    await stream.next()
    await stream.next()
    old.close(true)
    assert.equal(old.chats.controller.signal.aborted, false)
    const current = cause === 'missing replacement' ? undefined : app.mount()
    await vi.advanceTimersByTimeAsync(5100)
    if (current) assert.equal(old.chats.controller.signal.aborted, false)
    if (cause === 'caller') caller.abort()
    if (cause === 'disable') current!.close(false)
    const { reason, text } = await consume(stream)
    assert.equal(reason.failure.code, cause === 'caller' ? 'ABORTED' : 'PLUGIN_UNLOADED')
    assert.equal(reason.kind, cause === 'caller' ? 'aborted' : 'error')
    assert.equal(text, '')
    assert.deepEqual(app.calls, ['active'])
    assert.equal(app.switches, 0)
    assert.deepEqual(app.beats, cause === 'caller' ? ['busy', 'idle'] : ['busy'])
    if (cause === 'caller') current!.close(false)
  } finally { vi.useRealTimers() }
})

test('HMR keeps account-pool failover usable for a dispatched stream before its first output', async () => {
  const entry = {}
  const old = generation(entry)
  const reached = gate(), resume = gate()
  const attempts: string[] = []
  let switches = 0
  const failure = Object.assign(new Error('账号余额不足'), { status: 402 })
  const adapter = createCodeArtsAdapter({
    ...old,
    catalog: { find: () => undefined },
    credentials: { resolve: async () => ({ key: { ak: 'primary' } }) },
    accountPool: {
      bind: () => ({
        resolve: async () => ({ key: { ak: 'primary' }, accountId: 'a' }),
        next: async () => { switches += 1; return { key: { ak: 'backup' }, accountId: 'b' } },
        recordFailure() {},
      }),
    },
    createClient: (key: any) => ({
      heartbeat: async () => true,
      streamChat: async function* () {
        attempts.push(key.ak)
        if (key.ak === 'primary') { reached.release(); await resume.wait; throw failure }
        yield { text: 'backup', finish: 'stop' }
      },
    }),
  })
  const pending = consume(adapter.stream({ provider: PROVIDER_ID, model: 'offline', messages: [] }))
  await reached.wait
  old.close(true)
  const current = generation(entry)
  try {
    resume.release()
    assert.deepEqual(await pending, { reason: { kind: 'stop' }, text: 'backup' })
    assert.equal(switches, 1)
    assert.deepEqual(attempts, ['primary', 'backup'])
  } finally { resume.release(); current.close(false) }
})
