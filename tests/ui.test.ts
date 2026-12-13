/** Offline interactions for the actual client components; no browser, network, or credentials. */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const packageVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
type TestNode = { type: any; props: Record<string, any> }
type PendingRequest = {
  path: string
  options: { method?: string; body?: string; signal?: AbortSignal }
  resolve(body: unknown): void
  reject(reason?: unknown): void
}
type Write = { path: string; body: any }
type PostedRequest = { path: string; options: { method?: string; body?: string; signal?: AbortSignal } }
type Download = { name: string; blob: Blob | undefined }
function latest<T>(items: T[]): T {
  const item = items.at(-1)
  assert.ok(item, 'expected at least one recorded item')
  return item
}
const initialModels = {
  ok: true, source: 'cache', enabledIds: null, refreshedAt: 1,
  models: [
    { id: 'reasoner', name: 'Reasoner', strengths: ['high', 'max'], defaultStrength: 'max', allowOff: false, supportsImages: true, overrides: { images: true, allowOff: false, defaultStrength: 'max' }, ratio: '0.7x' },
    { id: 'coder', name: 'Coder', strengths: [], supportsImages: false, overrides: null, ratio: '1x' },
  ],
}

function harness(surface = 'settings', rootProps = {}, host: { modelDirectories?: any } = {}) {
  const postResponses = new Map<string, unknown>()
  const confirmations: string[] = []
  const controls = { confirmAnswer: true, now: Date.now(), popupBlocked: false, hostProtocol: 'http:', hostName: 'localhost' }
  const browserOpens: Array<{ url: string; target?: string; features?: string }> = []
  const externalUrls: string[] = []
  const popups: Array<{ location: { href: string }; opener: unknown; closed: boolean; close(): void }> = []
  const clearedIntervals: unknown[] = []
  let active: { type: any; hooks: any[] } | undefined
  let cursor = 0
  let SettingsPage: any
  let ComposerChip: any
  let composerSeat: any
  const exposed: Record<string, any> = {}
  let currentTree: any
  const instances = new Map<string, { type: any; key?: unknown; hooks: any[] }>()
  const effects: Array<() => void> = []
  const intervals: Array<() => void> = []
  const intervalDelays: number[] = []
  const pending: PendingRequest[] = []
  const writes: Write[] = []
  const posted: PostedRequest[] = []
  const copied: string[] = []
  const downloads: Download[] = []
  const blobs = new Map<string, Blob>()
  const state = () => {
    const index = cursor++
    return [active!, index] as const
  }
  const React = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.flat(Infinity) } }),
    useState: (initial) => {
      const [instance, index] = state()
      if (!(index in instance.hooks)) instance.hooks[index] = typeof initial === 'function' ? initial() : initial
      return [instance.hooks[index], (value) => { instance.hooks[index] = typeof value === 'function' ? value(instance.hooks[index]) : value }]
    },
    useRef: (initial) => {
      const [instance, index] = state()
      return instance.hooks[index] ??= { current: initial }
    },
    useCallback: (fn, deps) => {
      const [instance, index] = state()
      const previous = instance.hooks[index]
      if (!previous || deps.some((dep, i) => dep !== previous.deps[i])) {
        instance.hooks[index] = { value: fn, deps }
      }
      return instance.hooks[index].value
    },
    useId: () => {
      const [instance, index] = state()
      return instance.hooks[index] ??= `test-${instances.size}-${index}`
    },
    useEffect: (fn, deps) => {
      const [instance, index] = state()
      const previous = instance.hooks[index]
      if (!previous || !deps || deps.some((dep, i) => dep !== previous.deps[i])) {
        instance.hooks[index] = { deps, cleanup: previous?.cleanup }
        effects.push(() => {
          previous?.cleanup?.()
          instance.hooks[index].cleanup = fn()
        })
      }
    },
    useSyncExternalStore: (subscribe, getSnapshot) => {
      React.useEffect(() => subscribe(() => { render() }), [subscribe])
      return getSnapshot()
    },
  }
  const context = vm.createContext({
    console, AbortController, AbortSignal, TextDecoder,
    setTimeout: (handler: (...args: any[]) => void, timeout?: number) => { const timer = globalThis.setTimeout(handler, timeout); timer.unref(); return timer }, clearTimeout,
    Date: class extends Date { static now() { return controls.now } },
    Blob,
    URL: class extends URL {
      static createObjectURL(blob) { const url = `blob:offline-${blobs.size}`; blobs.set(url, blob); return url }
      static revokeObjectURL(url) { blobs.delete(url) }
    },
    document: {
      documentElement: { lang: 'zh-CN' }, body: { appendChild() {} },
      addEventListener() {}, removeEventListener() {},
      createElement: (tag: string) => {
        assert.equal(tag, 'a')
        return {
          download: '',
          href: '',
          click() { downloads.push({ name: this.download, blob: blobs.get(this.href) }) },
          remove() {},
        }
      },
    },
    navigator: { language: 'zh-CN', clipboard: { writeText: async (text) => copied.push(text) } },
    setInterval: (fn, delay) => { intervals.push(fn); intervalDelays.push(delay); return intervals.length }, clearInterval(id) { clearedIntervals.push(id) },
    fetch: async (url: string, options: { method?: string; body?: string; signal?: AbortSignal } = {}) => {
      const path = url.replace('/plugins/dsh-codearts-dock', '')
      if (options.method === 'POST') {
        const body = JSON.parse(options.body ?? '{}')
        writes.push({ path, body })
        posted.push({ path, options })
        const reply = postResponses.get(path)
        const result = await (typeof reply === 'function' ? reply(body) : reply ?? { ok: true, enabled: 1 })
        return { ok: true, text: async () => JSON.stringify(result) }
      }
      return new Promise((resolve, reject) => {
        pending.push({ path, options, resolve: (body) => resolve({ ok: true, text: async () => JSON.stringify(body) }), reject })
      })
    },
    window: { location: { get protocol() { return controls.hostProtocol }, get hostname() { return controls.hostName ?? '' } }, open: (url: string, target?: string, features?: string) => {
      browserOpens.push({ url, target, features })
      // Match the installed Harness: dispatch HTTP(S), deny renderer windows.
      if (controls.hostProtocol === 'dsh-app:') {
        if (/^https?:/.test(url)) externalUrls.push(url)
        return null
      }
      if (controls.popupBlocked) return null
      const popup = { location: { href: url }, opener: {} as unknown, closed: false, close() { this.closed = true } }
      popups.push(popup); return popup
    }, setTimeout: (fn) => fn(), confirm: (text) => { confirmations.push(text); return controls.confirmAnswer }, __ModuleLoader__: { load: (definition) => {
      const module = definition.factory(() => React)
      exposed.module = module
      const ctx = {
        effect() {},
        modelDirectories: host.modelDirectories,
        inject: (dependencies, callback) => {
          assert.deepEqual(Array.from(dependencies), ['modelDirectories'])
          return callback(ctx)
        },
        slots: {
          inject: (_, fn) => fn(),
          register: (seat, component) => {
            if (seat.name === 'settings.section') SettingsPage = component
            if (seat.name === 'conversation.input.right') { ComposerChip = component; composerSeat = seat }
            return () => {}
          },
        },
      }
      module.apply(ctx)
    } } },
  })
  vm.runInContext(source, context)

  function render(flushEffects = true) {
    const live = new Set()
    function resolve(element, path) {
      if (element === undefined || element === null || typeof element === 'boolean') return null
      if (typeof element !== 'object') return element
      if (typeof element.type === 'function') {
        live.add(path)
        let instance = instances.get(path)
        if (!instance || instance.type !== element.type || instance.key !== element.props.key) {
          instance?.hooks.forEach((hook) => hook?.cleanup?.())
          instance = { type: element.type, key: element.props.key, hooks: [] }
          instances.set(path, instance)
        }
        active = instance
        cursor = 0
        return resolve(element.type(element.props), `${path}/output`)
      }
      const result = { ...element, props: { ...element.props, children: element.props.children.map((child, i) => resolve(child, `${path}/${child?.props?.key ?? i}`)) } }
      return result
    }
    const component = surface === 'settings' ? SettingsPage : surface === 'model-label' ? exposed.module.__modelPromoLabel : ComposerChip
    currentTree = resolve(React.createElement(component, rootProps), 'root')
    for (const [key, instance] of instances) {
      if (!live.has(key)) {
        instance.hooks.forEach((hook) => hook?.cleanup?.())
        instances.delete(key)
      }
    }
    if (flushEffects) effects.splice(0).forEach((run) => run())
    return currentTree
  }
  function findAll(predicate, node = currentTree) {
    if (!node || typeof node !== 'object') return []
    return [...(predicate(node) ? [node] : []), ...node.props.children.flatMap((child) => findAll(predicate, child))]
  }
  function one(predicate, node = currentTree) {
    const matches = findAll(predicate, node)
    assert.equal(matches.length, 1, `Expected one node, got ${matches.length}`)
    return matches[0]
  }
  const text = (node) => typeof node === 'object' && node ? node.props.children.map(text).join('') : node ?? ''
  async function settle(path, body) {
    const index = pending.findIndex((request) => request.path === path)
    assert.notEqual(index, -1, `Missing request ${path}`)
    pending.splice(index, 1)[0].resolve(body)
    await new Promise(setImmediate)
    render()
  }
  async function fail(path) {
    const index = pending.findIndex((request) => request.path === path)
    assert.notEqual(index, -1, `Missing request ${path}`)
    pending.splice(index, 1)[0].reject(new Error('Offline refresh failure'))
    await new Promise(setImmediate)
    render()
  }
  render()
  const unmount = () => { for (const instance of instances.values()) instance.hooks.forEach((hook) => hook?.cleanup?.()); instances.clear() }
  return { render, findAll, one, text, settle, fail, pending, writes, posted, intervals, intervalDelays, copied, postResponses, confirmations, controls, downloads, exposed, popups, browserOpens, externalUrls, clearedIntervals, unmount, composerSeat }
}

async function flushSettings(instance, responses) {
  await new Promise(setImmediate)
  let turns = 0
  while (instance.pending.length && turns++ < 20) {
    const path = instance.pending[0].path
    assert.ok(path in responses, `Unexpected request ${path}`)
    await instance.settle(path, responses[path])
  }
  assert.equal(instance.pending.length, 0)
  instance.render()
}

test.each([
  { name: 'a CodeArts draft', projection: { next: { provider: 'codearts-dock' } }, visible: true },
  { name: 'the original CodeArts plugin', projection: { next: { provider: 'codearts' } }, visible: false },
  { name: 'the original plugin replacing Dock', projection: { next: { provider: 'codearts' }, lastUsed: { provider: 'codearts-dock' } }, visible: false },
  { name: 'the last-used CodeArts model', projection: { lastUsed: { provider: 'codearts-dock' } }, visible: true },
  { name: 'a CodeArts draft replacing another provider', projection: { next: { provider: 'codearts-dock' }, lastUsed: { provider: 'deepseek' } }, visible: true },
  { name: 'another draft replacing CodeArts', projection: { next: { provider: 'deepseek' }, lastUsed: { provider: 'codearts-dock' } }, visible: false },
  { name: 'a model from another provider', projection: { next: { provider: 'deepseek', model: 'glm-5.3' } }, visible: false },
  { name: 'a missing projection', projection: undefined, visible: false },
  { name: 'an empty projection', projection: {}, visible: false },
  { name: 'an unidentified draft replacing CodeArts', projection: { next: {}, lastUsed: { provider: 'codearts-dock' } }, visible: false },
  { name: 'an empty provider', projection: { next: { provider: '' } }, visible: false },
  { name: 'a malformed provider', projection: { next: { provider: { id: 'codearts-dock' } } }, visible: false },
])('composer credits follow $name', async ({ projection, visible }) => {
  const app = harness('composer', { useProjection: (name) => {
    assert.equal(name, 'modelSelection')
    return projection
  } })
  if (visible) {
    await app.settle('/account', { ok: true, credit: { remain: 42 } })
    await app.settle('/accounts', { ok: true, accounts: [] })
    assert.match(app.text(app.render()), /积分 42/)
    assert.equal(app.intervals.length, 1)
  } else {
    assert.equal(app.render(), null)
    assert.equal(app.pending.length, 0, 'hidden credits must not read CodeArts accounts')
    assert.equal(app.intervals.length, 0, 'hidden credits must not start polling')
  }
  app.unmount()
})

test('composer credits stay hidden when the host has no model projection hook', () => {
  const app = harness('composer')
  assert.equal(app.render(), null)
  assert.equal(app.pending.length, 0)
  assert.equal(app.intervals.length, 0)
  app.unmount()
})

test('Dock promotions stay with their provider when both plugins expose the same model', async () => {
  const props = {
    provider: { id: 'codearts-dock', name: '码道驿站 CodeArts Dock' },
    model: { id: 'reasoner', name: 'Shared Reasoner', badge: { text: 'Original badge', tone: 'info' } },
    placement: 'option',
    selected: true,
  }
  const app = harness('model-label', props)
  await app.settle('/models', {
    models: [{ id: 'reasoner', promo: { shortLabel: 'Dock offer', label: 'Dock offer' } }],
  })
  assert.match(app.text(app.render()), /Dock offer/)
  assert.doesNotMatch(app.text(app.render()), /Original badge/)

  props.provider = { id: 'codearts', name: 'Original CodeArts' }
  assert.doesNotMatch(app.text(app.render(false)), /Dock offer/, 'a provider switch hides Dock metadata before effects run')
  assert.match(app.text(app.render()), /Original badge/, 'the other provider keeps its own badge')
  assert.deepEqual(app.clearedIntervals, [1], 'the Dock promotion poll stops on the original provider')
  assert.equal(app.intervals.length, 1, 'the original provider starts no Dock promotion poll')
  assert.equal(app.pending.length, 0, 'the original provider causes no Dock catalog request')
  app.unmount()

  const original = harness('model-label', props)
  assert.match(original.text(original.render()), /Original badge/)
  assert.equal(original.pending.length, 0)
  assert.equal(original.intervals.length, 0)
  original.unmount()
})

function modelDirectoryStore(current: { provider: string; model: string; reasoningEffort?: string } | null) {
  let snapshot: { current: typeof current; pending?: typeof current; status?: string } = { current }
  const listeners = new Set<() => void>()
  const store = {
    getSnapshot() { assert.equal(this, store); return snapshot },
    subscribe(listener: () => void) {
      assert.equal(this, store)
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    select(next: typeof current) {
      snapshot = { current: next }
      for (const listener of [...listeners]) listener()
    },
    beginSelection(next: typeof current) {
      snapshot = { ...snapshot, status: 'selecting', pending: next }
      for (const listener of [...listeners]) listener()
    },
    listenerCount: () => listeners.size,
  }
  return store
}

test('an explicit Dock migration preserves the old model and reasoning effort through the host directory', async () => {
  const store = modelDirectoryStore({ provider: 'codearts', model: 'shared/model', reasoningEffort: 'high' })
  const selections: unknown[] = []
  const directory = {
    store,
    async select(selection) {
      assert.equal(this, directory, 'the host directory keeps its receiver')
      selections.push(selection)
      store.select(selection)
      return { ok: true }
    },
  }
  const props: Record<string, any> = {}
  const app = harness('composer', props, { modelDirectories: { directoryFor: () => directory } })
  Object.assign(props, app.composerSeat.inject('legacy-session'))
  assert.match(app.text(app.render()), /切换至码道驿站/)
  assert.deepEqual(selections, [], 'installing Dock never rewrites the original provider automatically')
  assert.equal(app.pending.length, 0, 'the migration prompt reads neither accounts nor credentials')

  const migrating = app.one(node => node.type === 'button').props.onClick()
  app.render()
  assert.equal(app.one(node => node.type === 'button').props.disabled, true)
  assert.deepEqual(selections, [], 'availability is verified before saving a selection')
  assert.deepEqual(app.pending.map(request => request.path), ['/models/migration?model=shared%2Fmodel'])
  await app.settle('/models/migration?model=shared%2Fmodel', { ok: true, provider: 'codearts-dock', available: true })
  await migrating
  assert.equal(JSON.stringify(selections), JSON.stringify([{ provider: 'codearts-dock', model: 'shared/model', reasoningEffort: 'high' }]))
  assert.equal(store.getSnapshot().current?.provider, 'codearts-dock')
  assert.deepEqual(app.pending.map(request => request.path).sort(), ['/account', '/accounts'], 'Dock account reads start after the explicit selection succeeds')
  app.unmount()
})

test.each(['unavailable', 'rejected', 'offline'])('a %s legacy model migration keeps the existing selection and offers recovery', async (outcome) => {
  const original = { provider: 'codearts', model: 'reasoner', reasoningEffort: 'high' }
  const store = modelDirectoryStore(original)
  const selections: unknown[] = []
  const app = harness('composer', {
    modelDirectory: store,
    selectModel: async selection => { selections.push(selection); return { ok: false, error: 'rejected' } },
  })
  const migrating = app.one(node => node.type === 'button').props.onClick()
  if (outcome === 'offline') await app.fail('/models/migration?model=reasoner')
  else await app.settle('/models/migration?model=reasoner', { ok: true, provider: 'codearts-dock', available: outcome !== 'unavailable' })
  await migrating
  app.render()
  assert.equal(store.getSnapshot().current, original)
  assert.equal(selections.length, outcome === 'rejected' ? 1 : 0)
  assert.match(app.text(app.one(node => node.props.role === 'alert')), /模型选择器/)
  assert.equal(app.pending.length, 0)
  assert.equal(app.intervals.length, 0, 'a failed migration never starts Dock credit polling')
  app.unmount()
})

test('a pending migration cannot overwrite a newer model choice', async () => {
  const store = modelDirectoryStore({ provider: 'codearts', model: 'reasoner', reasoningEffort: 'high' })
  const selections: unknown[] = []
  const app = harness('composer', { modelDirectory: store, selectModel: selection => { selections.push(selection); return { ok: true } } })
  const migrating = app.one(node => node.type === 'button').props.onClick()
  store.select({ provider: 'deepseek', model: 'another-model' })
  await app.settle('/models/migration?model=reasoner', { ok: true, provider: 'codearts-dock', available: true })
  await migrating
  assert.deepEqual(selections, [])
  assert.equal(store.getSnapshot().current?.provider, 'deepseek')
  assert.equal(app.render(), null)
  assert.equal(app.pending.length, 0)
  app.unmount()
})

test('a pending migration cannot overwrite a newer choice before the host commits it', async () => {
  const original = { provider: 'codearts', model: 'reasoner', reasoningEffort: 'high' }
  const next = { provider: 'deepseek', model: 'another-model' }
  const store = modelDirectoryStore(original)
  const selections: unknown[] = []
  const app = harness('composer', { modelDirectory: store, selectModel: selection => { selections.push(selection); return { ok: true } } })
  const migrating = app.one(node => node.type === 'button').props.onClick()
  store.beginSelection(next)
  assert.equal(store.getSnapshot().current, original, 'the Host retains the committed choice during its selection RPC')
  await app.settle('/models/migration?model=reasoner', { ok: true, provider: 'codearts-dock', available: true })
  await migrating
  assert.deepEqual(selections, [], 'the older migration never submits over the pending user choice')
  assert.equal(store.getSnapshot().pending, next)
  assert.equal(app.render(), null)
  assert.equal(app.pending.length, 0)
  app.unmount()
})

test('migration cannot start while the host is already submitting a model choice', async () => {
  const store = modelDirectoryStore({ provider: 'codearts', model: 'reasoner', reasoningEffort: 'high' })
  const selections: unknown[] = []
  const app = harness('composer', { modelDirectory: store, selectModel: selection => { selections.push(selection); return { ok: true } } })
  const migrate = app.one(node => node.type === 'button').props.onClick
  store.beginSelection({ provider: 'deepseek', model: 'another-model' })
  const migrating = migrate()
  assert.equal(app.pending.length, 0, 'a stale button handler cannot begin a migration over a pending choice')
  await migrating
  assert.deepEqual(selections, [])
  assert.equal(app.render(), null)
  app.unmount()
})

test.each(['codearts-dock', 'codearts', 'deepseek'])('a new session follows the picker default from %s before its first message', async (provider) => {
  const store = modelDirectoryStore({ provider, model: 'glm-5.3' })
  const modelDirectories = {
    directoryFor(sessionId) {
      assert.equal(this, modelDirectories)
      assert.equal(sessionId, 'new-session')
      return { store }
    },
  }
  const props: Record<string, any> = { useProjection: () => ({ next: null, lastUsed: null }) }
  const app = harness('composer', props, { modelDirectories })
  Object.assign(props, app.composerSeat.inject('new-session'))
  app.render()
  assert.equal(props.modelDirectory, store, 'the chip uses the exact directory shared with the picker')
  assert.equal(store.listenerCount(), 1)
  if (provider === 'codearts-dock') {
    await app.settle('/account', { ok: true, credit: { remain: 42 } })
    await app.settle('/accounts', { ok: true, accounts: [] })
    assert.match(app.text(app.render()), /积分 42/)
  } else {
    assert.equal(app.render(), null)
    assert.equal(app.pending.length, 0)
    assert.equal(app.intervals.length, 0)
  }
  app.unmount()
  assert.equal(store.listenerCount(), 0, 'unmounting releases the directory subscription')
})

test('the shared directory stays authoritative while loading and updates credits without a projection change', async () => {
  const store = modelDirectoryStore(null)
  const app = harness('composer', {
    modelDirectory: store,
    useProjection: () => ({ next: { provider: 'codearts-dock' }, lastUsed: { provider: 'codearts-dock' } }),
  })
  assert.equal(app.render(), null, 'an unresolved picker must not fall back to an older projection')
  assert.equal(app.pending.length, 0)
  store.select({ provider: 'deepseek', model: 'glm-5.3' })
  assert.equal(app.render(), null, 'the picker overrides a conflicting CodeArts projection')
  assert.equal(app.pending.length, 0)

  store.select({ provider: 'codearts-dock', model: 'glm-5.3' })
  await app.settle('/account', { ok: true, credit: { remain: 42 } })
  await app.settle('/accounts', { ok: true, accounts: [] })
  app.one(node => node.props['aria-haspopup'] === 'dialog').props.onClick(); app.render()
  assert.equal(app.findAll(node => node.props.role === 'dialog').length, 1)
  store.select({ provider: 'deepseek', model: 'glm-5.3' })
  assert.equal(app.render(), null)
  assert.deepEqual(app.clearedIntervals, [1, 2])
  assert.equal(app.pending.length, 0)

  store.select({ provider: 'codearts-dock', model: 'glm-5.3' })
  assert.equal(app.one(node => node.props['aria-haspopup'] === 'dialog').props['aria-expanded'], false)
  await app.settle('/account', { ok: true, credit: { remain: 17 } })
  await app.settle('/accounts', { ok: true, accounts: [] })
  assert.match(app.text(app.render()), /积分 17/)
  app.unmount()
  assert.equal(store.listenerCount(), 0)
})

test.each(['codearts', 'deepseek'])('switching to %s hides Dock credits, closes the panel, and resumes fresh reads on return', async (otherProvider) => {
  let projection = { next: { provider: otherProvider }, lastUsed: { provider: 'codearts-dock' } }
  const app = harness('composer', { useProjection: () => projection })
  assert.equal(app.render(), null)
  assert.equal(app.pending.length, 0)

  projection = { next: { provider: 'codearts-dock' }, lastUsed: { provider: otherProvider } }
  app.render()
  await app.settle('/account', { ok: true, credit: { remain: 42 } })
  await app.settle('/accounts', { ok: true, accounts: [] })
  const trigger = () => app.one(node => node.props['aria-haspopup'] === 'dialog')
  trigger().props.onClick(); app.render()
  assert.equal(app.findAll(node => node.props.role === 'dialog').length, 1)

  app.intervals[0]()
  const previousReads = app.pending.splice(0)
  projection = { next: { provider: otherProvider }, lastUsed: { provider: 'codearts-dock' } }
  assert.equal(app.render(), null)
  app.render()
  assert.deepEqual(app.clearedIntervals, [1, 2], 'leaving CodeArts stops credit and panel timers')
  app.exposed.module.__credits.creditsChanged()
  assert.equal(app.pending.length, 0, 'hidden credits unsubscribe from account refreshes')
  for (const request of previousReads) request.resolve(request.path === '/account'
    ? { ok: true, credit: { remain: 999 } }
    : { ok: true, accounts: [] })
  await new Promise(setImmediate)
  assert.equal(app.render(), null, 'late account reads cannot restore hidden credits')

  projection = { next: { provider: 'codearts-dock' }, lastUsed: { provider: otherProvider } }
  app.render()
  assert.equal(trigger().props['aria-expanded'], false, 'returning does not reopen the account panel')
  assert.doesNotMatch(app.text(trigger()), /999/, 'late reads from before the switch are discarded')
  await flushSettings(app, {
    '/account': { ok: true, credit: { remain: 17 } },
    '/accounts': { ok: true, accounts: [] },
  })
  assert.match(app.text(trigger()), /积分 17/)
  app.unmount()
})

test.each(['settings', 'composer'])('%s applies the configured poll interval without extra reads or cancelled initial requests', async surface => {
  const app = harness(surface, { useProjection: () => ({ next: { provider: 'codearts-dock' } }) })
  const routes = surface === 'settings' ? ['/account', '/accounts', '/models', '/status'] : ['/account', '/accounts']
  const response = (refreshIntervalMs: unknown) => ({
    '/status': { ok: true, settings: { refreshIntervalMs } }, '/models': initialModels,
    '/account': { ok: true, refreshIntervalMs, credit: { remain: 5 } }, '/accounts': { ok: true, accounts: [] },
  })
  for (const interval of [60_000, 86_400_000, 1]) {
    assert.deepEqual(app.pending.map(request => request.path).sort(), routes)
    const requests = [...app.pending]
    await flushSettings(app, response(interval))
    assert.ok(requests.every(request => request.options.signal?.aborted === false))
    const polls = app.intervalDelays.flatMap((delay, i) => !app.clearedIntervals.includes(i + 1) && delay !== 30_000 ? [i] : [])
    assert.equal(polls.length, 1)
    assert.equal(app.intervalDelays[polls[0]], interval === 1 ? 300_000 : interval)
    app.intervals[polls[0]]()
    app.intervals[polls[0]]()
  }
  const pending = [...app.pending]
  app.unmount()
  assert.ok(pending.every(request => request.options.signal?.aborted))
})

test('composer protects manual refreshes from background reads and clears obsolete identities', async () => {
  const app = harness('composer', { useProjection: () => ({ next: { provider: 'codearts-dock' } }) })
  const trigger = () => app.one(node => node.props['aria-haspopup'] === 'dialog')
  const account = { ok: true, accountId: 'primary', credit: { remain: 77, total: null } }
  const pool = { ok: true, activeId: 'primary', accounts: [] }
  await app.settle('/account', account)
  await app.settle('/accounts', pool)
  trigger().props.onClick(); app.render()
  assert.match(app.text(app.render()), /剩余 77 \/ 共 —/)
  const manual = app.one(node => node.props.className === 'dcad-pop-refresh').props.onClick()
  app.intervals[0]()
  assert.equal(app.pending.length, 2)
  await app.settle('/account', { ok: false, stale: true, stage: 'gateway' })
  await app.settle('/accounts', pool)
  await manual
  assert.doesNotMatch(app.text(trigger()), /77/)
  app.intervals[0]()
  await app.settle('/account', account)
  await app.settle('/accounts', { ...pool, activeId: 'backup' })
  assert.doesNotMatch(app.text(trigger()), /77/)
  app.unmount()
})

test('composer cannot revive a previous balance when an account record is marked obsolete', async () => {
  const app = harness('composer', { useProjection: () => ({ next: { provider: 'codearts-dock' } }) })
  const current = { id: 'primary', active: true, label: 'Primary' }
  await app.settle('/account', { ok: true, accountId: current.id, credit: { remain: 77 } })
  await app.settle('/accounts', { ok: true, accounts: [{ ...current, credit: { remain: 77 } }] })
  app.one(node => node.props['aria-haspopup'] === 'dialog').props.onClick(); app.render()
  app.intervals[0]()
  await app.fail('/account')
  await app.settle('/accounts', { ok: true, accounts: [{ ...current, stale: true, credit: null }] })
  assert.doesNotMatch(app.text(app.render()), /77/)
  app.unmount()
})

test('client components preserve settings and composer interactions', async () => {
const app = harness()
assert.deepEqual(app.pending.map((request) => request.path).sort(), ['/account', '/accounts', '/models', '/status'])
const tab = (id) => app.one((node) => node.props.role === 'tab' && node.props.id.endsWith(`-tab-${id}`))
const panel = (id) => app.one((node) => node.props.role === 'tabpanel' && node.props.id.endsWith(`-panel-${id}`))
const button = (label) => app.one((node) => node.type === 'button' && app.text(node) === label)

await app.settle('/models', initialModels)
assert.match(app.text(panel('account')), /加载中/)
assert.doesNotMatch(app.text(panel('account')), /还没有账号/)
tab('models').props.onClick()
app.render()
assert.equal(panel('models').props.hidden, false)
assert.match(app.text(panel('models')), /本地缓存/)
let focused = false
tab('activity').props.ref({ focus: () => { focused = true } })
tab('models').props.onKeyDown({ key: 'ArrowRight', preventDefault() {} })
app.render()
assert.equal(focused, true)
assert.equal(panel('activity').props.hidden, false)
assert.match(app.text(panel('activity')), /加载中/)
console.log('✓ fast model reads render before account probes; tab arrows move focus')

const reasoner = () => app.one((node) => node.type === 'input' && node.props['aria-label'] === 'Reasoner')
reasoner().props.onChange({ target: { checked: false } })
app.render()
tab('account').props.onClick()
app.render()
tab('models').props.onClick()
app.render()
assert.equal(reasoner().props.checked, false)
assert.match(app.text(panel('models')), /未保存/)
console.log('✓ switching panels preserves the model draft')

const savePromise = button('保存模型配置').props.onClick()
await new Promise(setImmediate)
assert.equal(app.writes[0].path, '/models/select')
assert.deepEqual(app.writes[0].body.enabledIds, ['coder'])
assert.deepEqual(app.writes[0].body.overrides.reasoner, { images: true, allowOff: false, defaultStrength: 'max' })
assert.equal(app.pending.filter((entry) => entry.path === '/models').length, 1)
assert.equal(app.pending.filter((entry) => entry.path === '/account').length, 1)
await app.settle('/models', { ...initialModels, enabledIds: ['coder'] })
await savePromise
app.render()
assert.equal(button('保存模型配置').props.disabled, true)
assert.match(app.text(panel('models')), /已保存/)
console.log('✓ save preserves existing overrides and completes without waiting for account probes')

const status = { ok: true, provider: 'codearts-dock', catalog: { source: 'cache', models: 2, error: 'SECRET_ERROR', refreshedAt: 1 }, credential: { configured: true, source: 'file', savedAk: 'SECRET_AK', savedSk: 'SECRET_SK', sourceLabel: 'SECRET_LABEL', path: '/SECRET_PATH', candidates: [{ label: 'SECRET_CANDIDATE' }] }, registration: { configSchema: true, settingsNs: 'SECRET_NAMESPACE' }, settings: { gateway: 'https://SECRET_HOST', dailyCheckinEnabled: false } }
await app.settle('/status', status)
await app.settle('/account', { ok: true, account: 'SECRET_ACCOUNT', userId: 'SECRET_USER', roles: ['SECRET_ROLE'], credit: { total: 1000, remain: 99 } })
await button('复制脱敏诊断信息').props.onClick()
const report = JSON.parse(app.copied[0])
assert.equal(report.catalog.hasError, true)
assert.equal(report.credential.savedAkSet, true)
assert.equal(report.credential.savedSkSet, true)
assert.ok(!app.copied[0].includes('SECRET'))
assert.equal(report.catalog.source, 'cache')
console.log('✓ copied diagnostics omit account identities, paths, gateway, credentials, and error text')

// Background polling must not interrupt a foreground model refresh.
const refreshButton = button('重读模型目录')
const refreshPromise = refreshButton.props.onClick()
await new Promise(setImmediate)
// The refresh route is deliberately a normal pending read in this harness.
await app.settle('/refresh', { ok: true })
const oldRequest = app.pending.find((request) => request.path === '/models')
assert.ok(oldRequest, 'the foreground model request remains pending')
app.intervals[0]()
await new Promise(setImmediate)
assert.equal(app.pending.filter((request) => request.path === '/models').length, 1, 'background polling does not abort a foreground refresh')
await app.settle('/models', { ...initialModels, source: 'gateway', enabledIds: ['coder'] })
await refreshPromise
assert.equal(oldRequest.options.signal?.aborted, false)
console.log('✓ background polling leaves a foreground model refresh in progress')



// Exercise the new forms through SettingsPage with controlled HTTP responses.
const features = harness()
const trialPromo = { label: '限时体验', labelEn: 'Limited-time trial', tone: 'info', color: '#3b82f6', tooltip: { zh: '上游声明的限时体验', en: 'Upstream limited-time trial' } }
const offerPromo = { label: '限时特惠', labelEn: 'Special offer', tone: 'success', color: '#10b981', tooltip: { zh: '上游声明的特惠活动', en: 'Upstream special offer' } }
const fixtures = {
  '/models': { ...initialModels, busyStatus: { attempted: true, received: 0, total: 4, error: 'HTTP 404 (APIG.0101)' as string | null }, models: [
    ...initialModels.models.map((model) => ({ ...model, promo: model.id === 'reasoner' ? trialPromo : offerPromo })),
    { id: 'expensive', name: 'Expensive', ratio: '9x', strengths: [], supportsImages: false },
    { id: 'free', name: 'Free', ratio: '0x', strengths: [], supportsImages: false },
  ] },
  '/status': status,
  '/account': { ok: true, credit: { total: 1000, remain: 99 } },
  '/accounts': { ok: true, memberAccountIds: ['account-1'], activeId: 'account-1', accounts: [{ id: 'account-1', label: 'Example', ak: 'TEST…MASK', isActive: true, health: { state: 'credentials', checkedAt: features.controls.now - 300000 }, error: 'RAW_GATEWAY_ERROR_FOR_DETAILS', credit: null, checkin: null }] },
}
const ft = (id) => features.one((node) => node.props.role === 'tab' && node.props.id.endsWith(`-tab-${id}`))
const fp = (id) => features.one((node) => node.props.role === 'tabpanel' && node.props.id.endsWith(`-panel-${id}`))
const fb = (label) => features.one((node) => node.type === 'button' && features.text(node) === label)
const labelled = (label, type = 'input') => {
  const wrapper = features.one((node) => node.type === 'label' && features.text(node).startsWith(label))
  const matches = features.findAll((node) => node.type === type, wrapper)
  assert.equal(matches.length, 1)
  return matches[0]
}
async function drain() {
  await new Promise(setImmediate)
  let turns = 0
  while (features.pending.length && turns++ < 30) {
    const path = features.pending[0].path
    assert.ok(path in fixtures, `Unexpected offline request ${path}`)
    await features.settle(path, fixtures[path])
  }
  assert.equal(features.pending.length, 0)
  features.render()
}
async function act(fn) {
  const promise = fn()
  await drain()
  await promise
  features.render()
}
await drain()

assert.equal(features.findAll((node) => node.props.role === 'tab').length, 4)
const brand = features.one((node) => node.props.className === 'dcad-brand')
assert.match(features.text(brand), /码道驿站.*华为云码道模型.*账号与积分管理.*点个 Star/)
assert.equal(features.text(features.one((node) => node.props.className === 'dcad-brand-version', brand)), `v${packageVersion}`)
assert.equal(features.one((node) => node.props.className === 'dcad-brand-encourage', brand).props.href, 'https://github.com/Jensen0925/dsh-codearts-dock')
assert.deepEqual(
  features.findAll((node) => node.props.role === 'tab').map((node) => features.text(node)),
  ['账号1', '模型4', '活动记录', '诊断'],
  'tabs follow the reference order and show live account/model counts',
)
assert.doesNotMatch(features.text(fp('account')), /余额提醒/)
assert.ok(!features.pending.some((request) => ['/usage', '/preferences'].includes(request.path)))
const dailyToggle = () => features.one((node) => node.props.role === 'switch' && node.props['aria-label'] === '每天自动签到')
assert.equal(dailyToggle().type, 'button', 'automatic check-in uses a switch button, not a checkbox')
assert.equal(dailyToggle().props['aria-checked'], false, 'automatic daily check-in is off by default')
console.log('✓ settings retain the account tools and show the opt-in daily check-in switch')
const checkTime = () => features.one((node) => node.type === 'time')
assert.equal(features.text(checkTime()), '5 分钟前')
assert.match(checkTime().props.title, /最近检查/)
assert.equal(checkTime().props.dateTime, new Date(features.controls.now - 300000).toISOString())
features.controls.now += 60000
features.intervals[1]()
features.render()
assert.equal(features.text(checkTime()), '6 分钟前')
const accountError = features.one((node) => node.type === 'details' && node.props.className === 'dcad-details dcad-account-error')
assert.notEqual(accountError.props.open, true)
assert.match(features.text(accountError), /RAW_GATEWAY_ERROR_FOR_DETAILS/)
console.log('✓ account check times advance without fetching; raw errors stay in collapsed details')


fb('更新凭证').props.onClick()
features.render(); features.render()
assert.match(features.text(fp('account')), /填写同一个 AK 和新的 SK/)
features.postResponses.set('/accounts/check-all', { ok: true, accounts: [{ health: { state: 'available' } }] })
await act(() => fb('检查全部账号').props.onClick())
assert.ok(features.writes.some((entry) => entry.path === '/accounts/check-all' && Object.keys(entry.body).length === 0))
assert.match(features.text(fp('account')), /检查完成：1 个账号，1 个可用，0 个异常/)
console.log('✓ account health checks run for the whole pool from the top action')
assert.ok(!features.writes.some((entry) => entry.path.startsWith('/checkin')), 'checking accounts never claims benefits')
features.postResponses.set('/preferences/save', { ok: true, preferences: { dailyCheckinEnabled: true } })
fixtures['/status'] = { ...status, settings: { ...status.settings, dailyCheckinEnabled: true } }
await act(() => dailyToggle().props.onClick())
assert.deepEqual(features.writes.at(-1), { path: '/preferences/save', body: { dailyCheckinEnabled: true } })
assert.equal(dailyToggle().props['aria-checked'], true, 'the switch reflects the saved preference')
assert.ok(!features.writes.some((entry) => entry.path.startsWith('/checkin')), 'enabling scheduling does not claim from the browser')
features.postResponses.set('/checkin/claim-all', { ok: true, summary: { claimed: 1, failures: [] } })
await act(() => fb('一键签到').props.onClick())
const manualClaims = features.writes.filter((entry) => entry.path.startsWith('/checkin'))
assert.equal(manualClaims.length, 1)
assert.deepEqual(manualClaims[0], { path: '/checkin/claim-all', body: {} })
console.log('✓ daily switch persists separately; manual welfare claims remain a separate action')


ft('models').props.onClick(); features.render()
const busyBadges = () => features.findAll((node) => node.props.className === 'dcad-model-busy', fp('models'))
const promoBadge = (label: string) => features.one((node) => node.props.className?.startsWith('dcad-model-promo ') && features.text(node) === label, fp('models'))
assert.doesNotMatch(features.text(fp('models')), /繁忙程度|HTTP 404|APIG\.0101/)
assert.equal(busyBadges().length, 0, 'an unsupported probe leaves no busy status UI')
assert.equal(promoBadge('限时体验').props.style.color, '#3b82f6')
assert.equal(promoBadge('限时体验').props.title, trialPromo.tooltip.zh)
assert.equal(promoBadge('限时特惠').props.style.color, '#10b981')
assert.equal(promoBadge('限时特惠').props.title, offerPromo.tooltip.zh)
const unavailableBusyModels = fixtures['/models']
fixtures['/models'] = {
  ...unavailableBusyModels,
  busyStatus: { attempted: true, received: 1, total: 4, error: null },
  models: unavailableBusyModels.models.map((model) => ({ ...model, busyLevel: model.id === 'reasoner' ? 'congested' : 'unknown' })),
}
await act(() => features.intervals[0]())
assert.equal(busyBadges().length, 0, 'legacy load fields do not restore the removed busy UI')
assert.doesNotMatch(features.text(fp('models')), /繁忙程度|极度拥堵|仅收到|其他模型暂时没有状态/)
assert.equal(promoBadge('限时体验').props.style.color, '#3b82f6', 'promotions survive legacy load metadata')
fixtures['/models'] = { ...unavailableBusyModels, busyStatus: { attempted: true, received: 0, total: 4, error: null } }
await act(() => features.intervals[0]())
assert.equal(busyBadges().length, 0, 'missing status on a later refresh clears the old badge')
assert.doesNotMatch(features.text(fp('models')), /繁忙程度|上游没有返回/)
fixtures['/models'] = unavailableBusyModels
await act(() => features.intervals[0]())
assert.equal(busyBadges().length, 0)
assert.doesNotMatch(features.text(fp('models')), /繁忙程度|HTTP 404|APIG\.0101/)
console.log('✓ promotions keep their colors and details while all legacy busy status stays hidden')
const capability = (label, value) => { labelled(label).props.onChange({ target: { checked: value } }); features.render() }
capability('支持图片', true)
assert.equal(features.findAll((node) => node.type === 'input' && node.props['aria-label'] === 'Coder').length, 0)
assert.equal(features.findAll((node) => node.type === 'input' && node.props['aria-label'] === 'Reasoner').length, 1)
capability('支持图片', false)
capability('支持推理', true)
assert.equal(features.findAll((node) => node.type === 'input' && node.props['aria-label'] === 'Free').length, 0)
capability('支持推理', false)
assert.equal(features.findAll((node) => node.type === 'input' && node.props.maxLength === 48).length, 0)
assert.doesNotMatch(features.text(fp('models')), /模型配置预设|保存为预设|应用到草稿/)
assert.equal(features.findAll((node) => node.type === 'select' && node.props['aria-label'] === '模型配置预设').length, 0)
const writesBeforeFilters = features.writes.length
features.one((node) => node.type === 'input' && node.props['aria-label'] === 'Expensive').props.onChange({ target: { checked: false } }); features.render()
features.one((node) => node.type === 'select' && node.props['aria-label'] === '模型排序').props.onChange({ target: { value: 'ratio' } }); features.render()
assert.deepEqual(features.findAll((node) => node.type === 'input' && node.props.className === 'dcad-model-check').map((node) => node.props['aria-label']), ['Free', 'Reasoner', 'Coder', 'Expensive'])
features.one((node) => node.type === 'input' && node.props.type === 'search').props.onChange({ target: { value: 'free' } }); features.render()
assert.equal(features.findAll((node) => node.type === 'input' && node.props.className === 'dcad-model-check').length, 1)
assert.equal(features.one((node) => node.type === 'input' && node.props['aria-label'] === 'Free').props.checked, true)
features.one((node) => node.type === 'input' && node.props.type === 'search').props.onChange({ target: { value: '' } }); features.render()
assert.equal(features.one((node) => node.type === 'input' && node.props['aria-label'] === 'Expensive').props.checked, false)
assert.match(features.text(fp('models')), /未保存/)
assert.equal(features.writes.length, writesBeforeFilters)
console.log('✓ model filters and sorting preserve manual drafts and zero-cost models without preset controls or automatic saves')

ft('account').props.onClick(); features.render()
assert.doesNotMatch(features.text(fp('account')), /凭证管理|清除已保存的凭证|配置备份与迁移|下载备份|恢复配置/)
assert.equal(features.findAll((node) => node.type === 'input' && node.props.autoComplete === 'new-password').length, 0)
assert.equal(fb('测试连接').props.disabled, false, 'the connection test remains available')
assert.equal(fb('导出').props.disabled, false, 'account export remains available')
console.log('✓ account tools remain available without credential clearing or configuration backup controls')

// The composer is a compact account picker, not a second diagnostics page.
let openedSettings = 0
const chip = harness('composer', {
  useProjection: () => ({ next: { provider: 'codearts-dock' } }),
  openSettings: () => { openedSettings += 1 },
})

const chipPool = { ok: true, accounts: [
  { id: 'primary', label: 'Primary', active: true, credit: { remain: 42, expiring: 12 }, creditCheckedAt: chip.controls.now - 60000, health: { state: 'available' } },
  { id: 'backup', label: 'Backup', credit: { remain: 13.25 }, creditCheckedAt: chip.controls.now - 120000, health: { state: 'available' } },
  { id: 'network', label: 'Network', error: 'RAW_NETWORK_ERROR', health: { state: 'network' } },
] }
await chip.settle('/account', { ok: true, credit: { remain: 42 } })
await chip.settle('/accounts', chipPool)
chip.one((node) => node.props['aria-haspopup'] === 'dialog').props.onClick()
chip.render()
const dialog = () => chip.one((node) => node.props.role === 'dialog')
const chipRow = (name) => chip.one((node) => node.props['aria-label'] === `切换到 ${name}`)
const creditMeta = chip.one((node) => node.props.className === 'dcad-pop-meta', dialog())
assert.match(chip.text(creditMeta), /额度数据来自华为云码道.*更新于/)
assert.equal(chip.one((node) => node.type === 'time', creditMeta).props.dateTime, new Date(chip.controls.now - 120000).toISOString(), 'the table timestamp uses the oldest displayed credit reading')
assert.equal(chip.findAll((node) => node.props.className === 'dcad-pop-soon', dialog()).length, 1)
assert.equal(chip.text(chip.one((node) => node.props.className === 'dcad-pop-soon', dialog())), '12 积分即将到期')
assert.equal(chipRow('Primary').props.disabled, true)
assert.equal(chip.text(chipRow('Primary')), 'Primary当前选用')
assert.equal(chip.text(chipRow('Backup')), 'Backup')
assert.equal(chip.text(chipRow('Network')), 'Network网络异常')
assert.equal(chip.findAll((node) => node.props.title === 'RAW_NETWORK_ERROR', dialog()).length, 1)
assert.doesNotMatch(chip.text(dialog()), /RAW_NETWORK_ERROR/)
chipRow('Backup').props.onClick()
await new Promise(setImmediate)
assert.deepEqual(chip.writes.at(-1), { path: '/accounts/activate', body: { id: 'backup' } })
chip.render()
assert.match(chip.text(chipRow('Backup')), /正在切换/)
assert.doesNotMatch(chip.text(chipRow('Primary')), /正在切换/)
assert.equal(chipRow('Backup').props['aria-busy'], true)
assert.equal(chipRow('Network').props.disabled, true)
assert.equal(chip.findAll((node) => node.type === 'svg' && node.props.className?.includes('dcad-pop-refresh-icon-spin')).length, 0, 'switching must not look like a refresh')
await chip.settle('/account', { ok: true, credit: { remain: 13.25 } })
await chip.settle('/accounts', { ok: true, accounts: chipPool.accounts.map((account) => ({ ...account, active: account.id === 'backup' })) })
assert.equal(chip.text(chipRow('Backup')), 'Backup当前选用')
assert.equal(chipRow('Backup').props['aria-busy'], false)
assert.match(chip.text(dialog()), /已切换到「Backup」/)
chip.postResponses.set('/accounts/activate', { ok: false, error: 'Switch refused' })
chipRow('Primary').props.onClick()
await new Promise(setImmediate); chip.render()
assert.equal(chipRow('Primary').props.disabled, false, 'failed account switches can be retried')
assert.equal(chip.text(chipRow('Backup')), 'Backup当前选用', 'failed switches keep the current account')
assert.match(chip.text(dialog()), /切换到「Primary」失败：Switch refused/)
assert.doesNotMatch(chip.text(dialog()), /已切换到「Backup」/)
chip.one((node) => node.props.className === 'dcad-pop-settings').props.onClick()
chip.render()
assert.equal(openedSettings, 1)
assert.equal(chip.findAll((node) => node.props.role === 'dialog').length, 0)
const otherProvider = harness('composer', { useProjection: () => ({ next: { provider: 'another' } }) })
assert.equal(otherProvider.render(), null)
assert.equal(otherProvider.pending.length, 0)
console.log('✓ composer shows concise health states, keeps raw errors out of row text, and supports account switching')

// Deferred writes expose progress before acknowledgement and before the subsequent reload.
const switching = harness()
const switchResponses = { ...fixtures, '/accounts': { ok: true, accounts: [
  { id: 'personal', label: '个人', active: true, health: { state: 'available' } },
  { id: 'work', label: '工作', active: false, health: { state: 'available' } },
] } }
await flushSettings(switching, switchResponses)
const accountRow = (id) => switching.one((node) => node.type === 'div' && node.props.key === id && node.props.className?.startsWith('dcad-pool-row'))
const accountSwitch = (id) => switching.one((node) => node.type === 'button' && switching.text(node) === '切换', accountRow(id))
const chooseAccount = (id) => accountSwitch(id).props.onClick()
assert.equal(accountSwitch('personal').props.disabled, true, 'the current account cannot be switched to again')
assert.equal(accountSwitch('work').props.disabled, false)
let finishSwitch
switching.postResponses.set('/accounts/activate', () => new Promise((resolve) => { finishSwitch = resolve }))
const pendingSwitch = chooseAccount('work')
switching.render()
assert.equal(accountSwitch('work').props.disabled, true)
assert.equal(accountSwitch('work').props['aria-busy'], true)
assert.equal(accountSwitch('personal').props.disabled, true)
assert.match(accountRow('personal').props.className, /dcad-pool-row-current/, 'the current account stays marked while activation is pending')
assert.match(switching.text(accountRow('work')), /正在切换/)
assert.equal(switching.one((node) => node.type === 'button' && switching.text(node) === '检查全部账号').props.disabled, true)
assert.doesNotMatch(switching.text(accountRow('personal')), /正在切换/)
assert.equal(switching.findAll((node) => node.type === 'button' && switching.text(node) === '加载中…').length, 0)
assert.equal(switching.pending.length, 0, 'reload waits for activation acknowledgement')
finishSwitch({ ok: true })
await new Promise(setImmediate); switching.render()
assert.match(switching.text(accountRow('work')), /正在切换/)
switchResponses['/accounts'] = { ok: true, accounts: switchResponses['/accounts'].accounts.map((account) => ({ ...account, active: account.id === 'work' })) }
await flushSettings(switching, switchResponses)
await pendingSwitch; switching.render()
assert.match(switching.text(accountRow('work')), /已切换到「工作」/)
assert.doesNotMatch(switching.text(accountRow('personal')), /已切换到/)
assert.equal(accountRow('work').props['aria-busy'], false)
assert.equal(accountSwitch('personal').props.disabled, false)
assert.equal(accountSwitch('work').props.disabled, true, 'the successfully selected account cannot be switched to again')
switching.postResponses.set('/accounts/activate', { ok: false, error: 'Switch refused' })
await chooseAccount('personal'); switching.render()
assert.match(switching.text(accountRow('personal')), /切换到「个人」失败：Switch refused/)
assert.equal(switching.findAll((node) => node.props.role === 'alert', accountRow('personal')).length, 1)
assert.equal(accountSwitch('personal').props.disabled, false)
assert.equal(accountSwitch('work').props.disabled, true, 'the successfully selected account cannot be switched to again')
assert.match(accountRow('work').props.className, /dcad-pool-row-current/)
assert.doesNotMatch(switching.text(accountRow('work')), /Switch refused|已切换到/)
switching.postResponses.set('/accounts/activate', () => { throw new Error('Offline switch') })
await chooseAccount('personal'); switching.render()
assert.match(switching.text(accountRow('personal')), /切换到「个人」失败：Offline switch/)
assert.equal(accountSwitch('personal').props.disabled, false)
assert.equal(accountSwitch('work').props.disabled, true, 'the successfully selected account cannot be switched to again')
console.log('✓ row switch buttons show progress and outcomes on the target row, preserve current state on failure, and allow retry')

// Imported names can be replaced with a short name, hiding the original.
const names = harness()
const renameResponses = {
  ...fixtures,
  '/accounts': {
    ...fixtures['/accounts'],
    accounts: [{
      ...fixtures['/accounts'].accounts[0],
      renameable: true,
      accountName: 'hw045252840967331',
      akMasked: 'TEST…MASK',
    }],
  },
}
await flushSettings(names, renameResponses)
const nameRow = () => names.one((node) => node.type === 'div' && node.props.key === 'account-1' && node.props.className?.startsWith('dcad-pool-row'))
const staticName = names.one((node) => node.props.className === 'dcad-pool-account-name', nameRow())
assert.equal(staticName.type, 'b')
assert.equal(names.text(staticName), 'Example', 'the existing saved account label remains visible')
assert.doesNotMatch(names.text(nameRow()), /hw045252840967331/, 'a custom name hides the original imported cloud name')
assert.equal(names.findAll((node) => node.type === 'button' && names.text(node) === '修改名称', nameRow()).length, 1)
assert.equal(names.findAll((node) => node.props.className === 'dcad-account-menu' || node.props.className === 'dcad-menu-actions').length, 0)
assert.equal(names.findAll((node) => node.type === 'input' && node.props['aria-label'] === '账号名称').length, 0)
assert.deepEqual(names.findAll((node) => node.type === 'button', nameRow()).map((node) => names.text(node)).slice(-2), ['切换', '移除'], 'switching sits immediately before removal')
assert.equal(names.findAll((node) => node.type === 'button' && names.text(node) === '更新凭证', nameRow()).length, 1)
const openNameDialog = () => {
  names.one((node) => node.type === 'button' && names.text(node) === '修改名称', nameRow()).props.onClick()
  names.render()
}
const nameDialog = () => names.one((node) => node.type === 'dialog' && node.props.className === 'dcad-account-name-dialog')
const nameInput = () => names.one((node) => node.type === 'input' && node.props['aria-label'] === '账号名称', nameDialog())
const nameForm = () => names.one((node) => node.type === 'form', nameDialog())
const cancelName = () => names.one((node) => node.type === 'button' && names.text(node) === '取消', nameDialog())
const nameWrites = () => names.writes.filter((entry) => entry.path === '/accounts/rename').length
openNameDialog()
const nameDialogTitle = names.one((node) => node.props.id === nameDialog().props['aria-labelledby'], nameDialog())
assert.equal(names.text(nameDialogTitle), '修改名称', 'the popup has a visible accessible title')
assert.equal(names.findAll((node) => node.type === 'input' && node.props['aria-label'] === '账号名称', nameRow()).length, 0, 'editing does not replace the saved name inside the row')
assert.equal(names.text(names.one((node) => node.props.className === 'dcad-pool-account-name', nameRow())), 'Example')
assert.equal(nameInput().props.value, 'Example')
nameInput().props.onChange({ target: { value: '未保存的名称' } })
names.render()
cancelName().props.onClick()
names.render()
assert.equal(names.findAll((node) => node.type === 'dialog').length, 0)
assert.equal(nameWrites(), 0, 'canceling the popup does not write an account name')
openNameDialog()
assert.equal(nameInput().props.value, 'Example', 'reopening discards the canceled draft')
let nameCancelPrevented = false
let nameCancelStopped = false
let nameEscapeStopped = false
nameDialog().props.onKeyDown({ key: 'Escape', stopPropagation() { nameEscapeStopped = true } })
assert.equal(nameEscapeStopped, true, 'the Escape key does not reach the host settings dialog')
nameDialog().props.onCancel({ preventDefault() { nameCancelPrevented = true }, stopPropagation() { nameCancelStopped = true } })
names.render()
assert.equal(nameCancelPrevented, true)
assert.equal(nameCancelStopped, true, 'Escape is handled by the popup without reaching the host settings dialog')
assert.equal(names.findAll((node) => node.type === 'dialog').length, 0)
assert.equal(nameWrites(), 0, 'Escape does not save the name')
openNameDialog()
nameInput().props.onChange({ target: { value: '短名称' } })
names.render()
names.postResponses.set('/accounts/rename', { ok: false, error: 'Rename refused' })
await nameForm().props.onSubmit({ preventDefault() {} })
names.render()
assert.equal(nameInput().props.value, '短名称', 'a failed save preserves the draft for retry')
assert.match(names.text(nameDialog()), /Rename refused/, 'the save error is visible inside the popup')
assert.equal(nameInput().props.disabled, false)
let completeRename: ((value: unknown) => void) | undefined
names.postResponses.set('/accounts/rename', () => new Promise((resolve) => { completeRename = resolve }))
const submitName = nameForm().props.onSubmit
const writesBeforeSave = nameWrites()
const saveName = submitName({ preventDefault() {} })
const duplicateSave = submitName({ preventDefault() {} })
assert.equal(nameWrites(), writesBeforeSave + 1, 'repeated submit events share one pending save')
await duplicateSave
names.render()
assert.equal(nameInput().props.disabled, true)
assert.equal(names.one((node) => node.type === 'button' && node.props.type === 'submit', nameDialog()).props.disabled, true)
assert.equal(cancelName().props.disabled, true, 'the popup stays attached to its pending save')
nameDialog().props.onCancel({ preventDefault() {}, stopPropagation() {} })
names.render()
assert.equal(names.findAll((node) => node.type === 'dialog').length, 1, 'Escape cannot dismiss a pending rename')
renameResponses['/accounts'] = {
  ...renameResponses['/accounts'],
  accounts: renameResponses['/accounts'].accounts.map((account) => ({ ...account, label: '短名称' })),
}
assert.ok(completeRename)
completeRename({ ok: true })
await new Promise(setImmediate)
await flushSettings(names, renameResponses)
await saveName
names.render()
assert.deepEqual(names.writes.at(-1), { path: '/accounts/rename', body: { id: 'account-1', label: '短名称' } })
assert.match(names.text(nameRow()), /短名称/)
assert.doesNotMatch(names.text(nameRow()), /hw045252840967331/)
assert.equal(names.findAll((node) => node.type === 'dialog').length, 0, 'a successful rename closes the popup')
names.one((node) => node.type === 'button' && names.text(node) === '添加账号').props.onClick()
names.render()
assert.equal(names.findAll((node) => node.type === 'input' && node.props.id === 'dcad-label').length, 0)
assert.doesNotMatch(names.text(names.one((node) => node.props.id === 'dcad-add-account')), /名称（可选）|账号名称/)
names.one((node) => node.type === 'input' && node.props['aria-label'] === 'Access Key ID').props.onChange({ target: { value: 'OFFLINE_NEW_AK' } })
names.render()
names.one((node) => node.type === 'input' && node.props['aria-label'] === 'Secret Access Key').props.onChange({ target: { value: 'OFFLINE_NEW_SK' } })
names.render()
names.postResponses.set('/accounts/add', { ok: true, added: true })
names.one((node) => node.type === 'form').props.onSubmit({ preventDefault() {} })
await flushSettings(names, fixtures)
assert.deepEqual(names.writes.at(-1), { path: '/accounts/add', body: { ak: 'OFFLINE_NEW_AK', sk: 'OFFLINE_NEW_SK' } })
assert.ok(names.writes.some((entry) => entry.path === '/accounts/rename'), 'the account name save uses the rename route')
console.log('✓ account names use a cancelable popup, retain failed drafts, prevent duplicate saves, and keep credentials separate')

// Account import is a read-only preview of the entire confirmed batch.
const imports = harness()
await flushSettings(imports, fixtures)
const importFile = () => imports.one((node) => node.type === 'input' && node.props.type === 'file' && node.props.accept.includes('.csv'))
const importDialog = () => imports.one((node) => node.props.role === 'dialog' && node.props.className === 'dcad-transfer-dialog')
const importButton = (label) => {
  const matches = imports.findAll((node) => node.type === 'button' && imports.text(node) === label, importDialog())
  assert.equal(matches.length, 1)
  return matches[0]
}
const importText = 'OFFLINE_AK_1,OFFLINE_SK_1\nOFFLINE_AK_2,OFFLINE_SK_2'
imports.postResponses.set('/accounts/preview', { ok: true, total: 2, accounts: [
  { index: 0, label: '个人', akMasked: 'OFF…ONE' },
  { index: 1, akMasked: 'OFF…TWO' },
] })
const chooseImport = async () => {
  importFile().props.onChange({ target: { value: 'credentials.csv', files: [{ text: async () => importText }] } })
  await flushSettings(imports, fixtures)
}
await chooseImport()
assert.match(imports.text(importDialog()), /将导入以下 2 个账号/)
assert.equal(imports.findAll((node) => node.type === 'li', importDialog()).length, 2)
assert.equal(imports.findAll((node) => node.type === 'input' || node.type === 'label', importDialog()).length, 0, 'the preview must not imply per-account selection')
assert.match(imports.text(importDialog()), /个人OFF…TWO/)
assert.doesNotMatch(imports.text(importDialog()), /OFFLINE_SK|OFFLINE_AK/)
assert.ok(!imports.writes.some((write) => write.path === '/accounts/import'))
importButton('取消').props.onClick(); imports.render()
assert.equal(imports.findAll((node) => node.props.className === 'dcad-transfer-dialog').length, 0)
assert.ok(!imports.writes.some((write) => write.path === '/accounts/import'), 'cancel does not write any accounts')
await chooseImport()
imports.postResponses.set('/accounts/import', { ok: true, added: 2, updated: 0, skipped: 0 })
const importing = importButton('导入 2 个').props.onClick()
await flushSettings(imports, fixtures)
await importing; imports.render()
assert.deepEqual(imports.writes.at(-1), { path: '/accounts/import', body: { text: importText } })
assert.equal(imports.findAll((node) => node.props.className === 'dcad-transfer-dialog').length, 0)
console.log('✓ account import previews a plain list with the confirmed batch count and only writes after confirmation')

const balances = harness()
const checkedAt = balances.controls.now - 300000
const balanceResponses: Record<string, any> = { ...fixtures,
  '/account': { ok: true, accountId: 'primary', creditIdentity: 'primary-key', credit: { remain: 20 }, creditCheckedAt: checkedAt },
  '/accounts': { ok: true, accounts: [
    { id: 'primary', creditIdentity: 'primary-key', label: 'Primary', credit: { remain: 20 }, creditCheckedAt: checkedAt },
    { id: 'backup', creditIdentity: 'backup-key', label: 'Backup', credit: { remain: 0 }, creditCheckedAt: checkedAt },
  ] },
}
await flushSettings(balances, balanceResponses)
const balanceCell = (name) => {
  const row = balances.one((node) => node.type === 'div' && /^dcad-pool-row(?: dcad-pool-row-current)?$/.test(node.props.className ?? '') && balances.text(node).includes(name))
  return balances.findAll((node) => node.props.className === 'dcad-pool-credits-row', row)[0]
}
balanceResponses['/accounts'] = { ok: true, accounts: balanceResponses['/accounts'].accounts.map((account) => ({ ...account, credit: null, creditCheckedAt: null, health: { state: 'network' } })) }
balances.intervals[0]()
await flushSettings(balances, balanceResponses)
assert.match(balances.text(balanceCell('Primary')), /20.*上次结果.*5 分钟前/)
assert.match(balances.text(balanceCell('Backup')), /0.*上次结果.*5 分钟前/, 'zero is a successful balance too')
balances.controls.now += 120000
balances.intervals[1]()
balances.intervals[0]()
await balances.fail('/accounts')
await flushSettings(balances, balanceResponses)
assert.match(balances.text(balanceCell('Primary')), /20.*上次结果.*7 分钟前/, 'failed reads must not move the success timestamp')
balanceResponses['/accounts'] = { ok: true, accounts: [{ id: 'primary', creditIdentity: 'primary-key', label: 'Primary', credit: { remain: 0 }, creditCheckedAt: balances.controls.now }] }
balances.intervals[0]()
await flushSettings(balances, balanceResponses)
assert.equal(balances.text(balanceCell('Primary')), '积分0')
balanceResponses['/accounts'] = { ok: true, accounts: [{ id: 'primary', creditIdentity: 'replaced-key', label: 'Primary', credit: null }] }
balances.intervals[0]()
await flushSettings(balances, balanceResponses)
assert.equal(balances.text(balanceCell('Primary')), '积分—', 'new credentials must not inherit an old credential snapshot')
console.log('✓ settings retain successful balances and timestamps on gateway and route failures, recover zero balances, and isolate credential identities')

const staleChip = harness('composer', { useProjection: () => ({ next: { provider: 'codearts-dock' } }) })
const chipCheckedAt = staleChip.controls.now - 300000
const currentAccount = { ok: true, accountId: 'primary', creditIdentity: 'primary-key', credit: { remain: 20 }, creditCheckedAt: chipCheckedAt }
const currentPool = { ok: true, accounts: [
  { id: 'primary', creditIdentity: 'primary-key', active: true, label: 'Primary', credit: { remain: 20 }, creditCheckedAt: chipCheckedAt },
  { id: 'backup', creditIdentity: 'backup-key', active: false, label: 'Backup', credit: { remain: 0 }, creditCheckedAt: chipCheckedAt },
] }
await staleChip.settle('/account', currentAccount)
await staleChip.settle('/accounts', currentPool)
const chipTrigger = () => staleChip.one((node) => node.props['aria-haspopup'] === 'dialog')
const chipRefresh = () => staleChip.one((node) => node.props.className === 'dcad-pop-refresh')
chipTrigger().props.onClick(); staleChip.render()
const failedRefresh = chipRefresh().props.onClick()
await staleChip.fail('/account')
await staleChip.fail('/accounts')
await failedRefresh; staleChip.render()
assert.equal(staleChip.text(chipTrigger()), '◈上次积分 20')
assert.match(staleChip.text(staleChip.render()), /积分刷新失败，显示上次结果/)
assert.match(staleChip.text(staleChip.render()), /5 分钟前/)
assert.equal(staleChip.text(chipRefresh()).includes('重试'), true)
const nullRefresh = chipRefresh().props.onClick()
await staleChip.settle('/account', { ...currentAccount, credit: null, creditCheckedAt: null })
await staleChip.settle('/accounts', { ok: true, accounts: currentPool.accounts.map((account) => ({ ...account, credit: null, creditCheckedAt: null })) })
await nullRefresh; staleChip.render()
assert.equal(staleChip.text(chipTrigger()), '◈上次积分 20', 'an HTTP success without credit data is still a failed credit read')
const gatewayError = chipRefresh().props.onClick()
await staleChip.settle('/account', { ok: false, stage: 'gateway', error: 'offline gateway error' })
await staleChip.settle('/accounts', { ok: false, error: 'offline gateway error' })
await gatewayError; staleChip.render()
assert.equal(staleChip.text(chipTrigger()), '◈上次积分 20', 'HTTP-200 error payloads must retain last successful values too')
const recovery = chipRefresh().props.onClick()
await staleChip.settle('/account', { ...currentAccount, credit: { remain: 7 }, creditCheckedAt: staleChip.controls.now })
await staleChip.settle('/accounts', { ok: true, accounts: currentPool.accounts.map((account) => ({ ...account, credit: { remain: account.id === 'primary' ? 7 : 0 } })) })
await recovery; staleChip.render()
assert.equal(staleChip.text(chipTrigger()), '◈积分 7')
assert.equal(staleChip.findAll((node) => node.props.className === 'dcad-credit-status').length, 0)
// An older background response must not overwrite a newer manual refresh.
staleChip.intervals[0]()
const olderReads = staleChip.pending.splice(0)
const newestRefresh = chipRefresh().props.onClick()
await staleChip.settle('/account', { ...currentAccount, credit: { remain: 9 }, creditCheckedAt: staleChip.controls.now })
await staleChip.settle('/accounts', currentPool)
await newestRefresh
for (const request of olderReads) request.resolve(request.path === '/account' ? { ...currentAccount, credit: { remain: 999 } } : currentPool)
await new Promise(setImmediate); staleChip.render()
assert.equal(staleChip.text(chipTrigger()), '◈积分 9', 'late background responses cannot restore an older value')
staleChip.one((node) => node.props['aria-label'] === '切换到 Backup').props.onClick()
await new Promise(setImmediate); staleChip.render()
assert.doesNotMatch(staleChip.text(chipTrigger()), /9/, 'switching clears the previous account headline immediately')
await staleChip.settle('/account', { ok: true, accountId: 'backup', creditIdentity: 'backup-key', credit: null })
await staleChip.settle('/accounts', { ok: true, accounts: currentPool.accounts.map((account) => ({ ...account, active: account.id === 'backup' })) })
assert.doesNotMatch(staleChip.text(chipTrigger()), /9/, 'failed reads for the new account cannot reuse the previous account balance')
console.log('✓ composer retains last values on refresh failures, exposes retry and timestamps, clears stale markers on recovery, and isolates account switches')

const unreadChip = harness('composer', { useProjection: () => ({ next: { provider: 'codearts-dock' } }) })
await unreadChip.fail('/account')
await unreadChip.fail('/accounts')
unreadChip.one((node) => node.props['aria-haspopup'] === 'dialog').props.onClick(); unreadChip.render()
assert.match(unreadChip.text(unreadChip.render()), /积分暂时无法读取，请重试/)
assert.doesNotMatch(unreadChip.text(unreadChip.render()), /上次积分|积分 0/)
console.log('✓ first-time credit failures show an actionable state without inventing a cached balance')

// Two daily campaigns run at once; the row has to show both, not one word.
const dual = harness()
const dualPool = [
  { id: 'both', label: 'Both', active: true, health: { state: 'available' }, checkin: {
    available: true, claimable: true, claimedToday: false, amount: 1100, title: '每日签到领100积分',
    campaigns: [
      { key: '34', campaignId: 34, label: '每日签到领100积分', claimable: true, claimedToday: false, amount: 100, reason: null },
      { key: '40', campaignId: 40, label: 'Skill创新赛每日签到礼', claimable: true, claimedToday: false, amount: 1000, reason: null },
    ],
    // Campaigns this account cannot claim, so the tooltip can explain them.
    unavailable: [
      { campaignId: 39, label: '2026年学生专属福利', status: null, triggerMode: 'MANUAL_CLAIM', reason: 'condition' },
      { campaignId: 4, label: '新用户注册送 4000 积分', status: 'CLAIMED', triggerMode: 'AUTO_GRANT', reason: 'auto' },
    ],
  } },
  { id: 'half', label: 'Half', active: false, health: { state: 'available' }, checkin: {
    available: true, claimable: true, claimedToday: false, amount: 1000, title: '每日签到领100积分',
    campaigns: [
      { key: 'credits', label: '每日签到领100积分', claimable: false, claimedToday: true, amount: 100, reason: null },
      { key: 'skill', label: 'Skill创新赛每日签到礼', claimable: true, claimedToday: false, amount: 1000, reason: null },
    ],
  } },
  { id: 'done', label: 'Done', active: false, health: { state: 'available' }, checkin: {
    available: true, claimable: false, claimedToday: true, amount: 0, title: '每日签到领100积分',
    campaigns: [
      { key: 'credits', label: '每日签到领100积分', claimable: false, claimedToday: true, amount: 100, reason: null },
      { key: 'skill', label: 'Skill创新赛每日签到礼', claimable: false, claimedToday: true, amount: 1000, reason: null },
    ],
  } },
]
await flushSettings(dual, { ...fixtures, '/accounts': { ok: true, activeId: 'both', accounts: dualPool } })
const dualRow = (id) => dual.one((node) => node.type === 'div' && node.props.key === id && node.props.className?.startsWith('dcad-pool-row'))
const checkinBadge = (id) => dual.one((node) => node.props.className?.includes('dcad-checkin-badge'), dualRow(id))
// Nothing signed yet: the count states what is left, not a bare "due".
assert.match(dual.text(dualRow('both')), /已签 0\/2/)
assert.match(checkinBadge('both').props.className, /dcad-checkin-pending/)
// One of two signed: still pending, and the count reflects the progress.
assert.match(dual.text(dualRow('half')), /已签 1\/2/)
assert.match(checkinBadge('half').props.className, /dcad-checkin-progress/)
// Both signed collapses back to the single word the row used before.
assert.match(dual.text(dualRow('done')), /今日已签/)
assert.match(checkinBadge('done').props.className, /dcad-checkin-done/)
assert.equal(dual.text(checkinBadge('done')).startsWith('✓'), true, 'completed check-in has a visible check mark')
assert.doesNotMatch(dual.text(dualRow('done')), /2\/2/)
// The campaign names are reachable as the cell tooltip, not just a bare count.
const dualCell = dual.findAll((node) => node.props.className === 'dcad-pool-probe-main')
assert.ok(dualCell.length > 0, 'the check-in cell renders')
assert.ok(
  dualCell.some((node) => typeof node.props.title === 'string' && node.props.title.includes('Skill创新赛每日签到礼')),
  'each campaign is named in the cell tooltip',
)
// Campaigns the account cannot claim are explained rather than hidden.
const explained = dual.findAll((node) => typeof node.props.title === 'string' && node.props.title.includes('2026年学生专属福利'))
assert.ok(explained.length > 0, 'an ineligible campaign is named in the tooltip')
assert.match(explained[0].props.title, /需先满足条件/)
const autoLine = dual.findAll((node) => typeof node.props.title === 'string' && node.props.title.includes('新用户注册'))
assert.ok(autoLine.length > 0, 'an auto-granted campaign is named too')
assert.match(autoLine[0].props.title, /系统自动发放/)
console.log('✓ the check-in cell reports per-campaign progress and explains ineligible ones')



// ── a claimed bonus must not leave the composer showing the old balance ─────
//
// Two separate slots: the check-in button on the settings page, the reading beside
// the composer, each with its own polling. Claiming moves the balance upstream, so
// without a notification the reading keeps the pre-claim figure until its
// five-minute poll — and the moment a user claims is exactly when they look.
//
// Asserted through the exported notification pair rather than by mounting both
// slots: this harness re-runs every effect on each render (a real host does not),
// so a subscription made by one component cannot survive another's render. That
// would test the harness. The pair is what both components actually use, so its
// semantics are the thing worth pinning down.
const notifier = harness().exposed.module.__credits

let reads = 0
const stopReading = notifier.onCreditsChanged(() => { reads += 1 })
notifier.creditsChanged()
assert.equal(reads, 1, 'a notification reaches a subscriber')
notifier.creditsChanged()
assert.equal(reads, 2, 'and every later notification reaches it too')
stopReading()
notifier.creditsChanged()
assert.equal(reads, 2, 'an unsubscribed reader is not called again')

// Slots mount in either order, so a change can land before a reader subscribes.
// Dropping it would leave the reading stale until the poll — the same bug with a
// rarer trigger, which is why the module remembers it.
notifier.creditsChanged()
let lateReads = 0
notifier.onCreditsChanged(() => { lateReads += 1 })
assert.equal(lateReads, 1, 'a late subscriber reads once for the change it missed')
notifier.creditsChanged()
assert.equal(lateReads, 2, 'then keeps receiving notifications')

// One broken reader must not stop the others, nor make the claim look failed.
let survivorReads = 0
notifier.onCreditsChanged(() => { throw new Error('subscriber exploded') })
notifier.onCreditsChanged(() => { survivorReads += 1 })
const beforeThrow = survivorReads
notifier.creditsChanged()
assert.equal(survivorReads, beforeThrow + 1, 'a throwing subscriber does not block the rest')

// A successful claim is what announces; a claim that claimed nothing is silent,
// because re-reading would flash a load on every click for a change that did not
// happen. Driven through the real settings component and its real button; POST
// routes answer from postResponses, so the reply is registered up front.
async function claimAnnounces(claimedCount) {
  const instance = harness()
  const at = instance.controls.now
  instance.postResponses.set('/checkin/claim-all', {
    ok: true, summary: { claimed: claimedCount, failures: [], today: { claimed: claimedCount, total: 1 } },
  })
  await flushSettings(instance, { ...fixtures,
    '/accounts': { ok: true, accounts: [
      { id: 'primary', creditIdentity: 'primary-key', active: true, label: 'Primary', credit: { remain: 100 }, creditCheckedAt: at, checkin: { available: true, claimable: true, claimedToday: 0, campaigns: [] } },
    ] },
  })
  const button = instance.one((node) => typeof node.props.className === 'string' && node.props.className.includes('dcad-btn') && /一键签到|签到/.test(instance.text(node)) && typeof node.props.onClick === 'function')

  // Subscribe immediately before the click and do not render in between: this
  // harness re-runs every effect on each render, so a render would drop the
  // subscription before the claim gets to announce.
  let reads = 0
  instance.exposed.module.__credits.onCreditsChanged(() => { reads += 1 })
  void button.props.onClick()
  for (let i = 0; i < 6; i += 1) await new Promise(setImmediate)
  return reads
}

assert.equal(await claimAnnounces(1), 1, 'a claim that claimed something announces a credit change')
assert.equal(await claimAnnounces(0), 0, 'a claim that claimed nothing announces nothing')
console.log('✓ a claim announces a credit change, and a claim that claimed nothing stays quiet')

})


test('check-in retry states stay visible with attempts and next retry details', async () => {
  const app = harness()
  const retryAt = Date.now() + 60_000
  const responses = {
    '/status': { ok: true, settings: { dailyCheckinEnabled: false, accountAutoSwitchEnabled: false, accountPoolIds: [] } },
    '/models': initialModels,
    '/account': { ok: true, credit: { remain: 10 } },
    '/accounts': { ok: true, activeId: 'retry', accounts: [{
      id: 'retry', label: '重试账号', active: true,
      checkin: {
        available: true, claimable: false, claimedToday: false, amount: 100,
        retryState: 'cooling', retryable: true, attemptCount: 2, maxAttempts: 3,
        nextRetryAt: retryAt, lastError: '临时网络错误',
        campaigns: [{ key: '34', campaignId: 34, label: '每日签到领100积分', claimable: false, claimedToday: false,
          retryState: 'cooling', retryable: true, attemptCount: 2, maxAttempts: 3, nextRetryAt: retryAt, lastError: '临时网络错误' }],
        unavailable: [],
      },
    }] },
  }
  await flushSettings(app, responses)
  const row = app.one((node) => node.props.key === 'retry' && node.props.className?.startsWith('dcad-pool-row'))
  const badge = app.one((node) => node.props.className?.includes('dcad-checkin-badge'), row)
  assert.match(app.text(badge), /等待重试/)
  const details = app.one((node) => node.type === 'details' && node.props.className === 'dcad-checkin-details', row)
  assert.equal(details.props.open, undefined)
  assert.match(details.props.children.map(app.text).join(''), /已尝试 2\/3 次/)
  assert.match(details.props.children.map(app.text).join(''), /临时网络错误/)
  assert.match(details.props.children.map(app.text).join(''), /下次可重试/)
})


test('activity loads on demand, filters, retries without losing history, and confirms clearing', async () => {
  const app = harness()
  const tab = (id) => app.one((node) => node.props.role === 'tab' && node.props.id.endsWith(`-tab-${id}`))
  const panel = () => app.one((node) => node.props.role === 'tabpanel' && node.props.id.endsWith('-panel-activity'))
  const button = (label) => app.one((node) => node.type === 'button' && app.text(node) === label, panel())
  const filter = (label) => app.one((node) => node.type === 'select', app.one((node) => node.type === 'label' && app.text(node).startsWith(label), panel()))
  assert.ok(!app.pending.some((request) => request.path === '/activities'), 'the new tab does not slow initial settings reads')
  tab('activity').props.onClick(); app.render()
  assert.equal(app.pending.filter((request) => request.path === '/activities').length, 1)
  await app.fail('/activities')
  assert.match(app.text(panel()), /操作失败/)
  const retry = button('重试').props.onClick()
  const at = app.controls.now
  const records = [
    { id: 'first', at, action: 'account.add', category: 'account', status: 'success', details: { added: 1, text: 'PRIVATE_TEXT' } },
    { id: 'second', at: at - 60000, action: 'checkin.auto', category: 'checkin', status: 'warning', details: { claimed: 2, failed: 1, attempted: 3, reason: 'network' } },
  ]
  await app.settle('/activities', { ok: true, records, limit: 200 }); await retry
  assert.equal(app.findAll((node) => node.type === 'li', panel()).length, 2)
  assert.match(app.text(panel()), /添加账号/)
  assert.match(app.text(panel()), /每天自动签到/)
  assert.match(app.text(panel()), /网络异常/)
  assert.match(app.text(panel()), /检查 3 个账号/)
  assert.doesNotMatch(app.text(panel()), /尝试 3 次/)
  assert.doesNotMatch(app.text(panel()), /PRIVATE_TEXT/)
  assert.equal(app.one((node) => node.type === 'time' && node.props.dateTime === new Date(at).toISOString(), panel()).props.className, 'dcad-activity-time')
  filter('活动类型').props.onChange({ target: { value: 'checkin' } }); app.render()
  assert.equal(app.findAll((node) => node.type === 'li', panel()).length, 1)
  filter('活动结果').props.onChange({ target: { value: 'error' } }); app.render()
  assert.match(app.text(panel()), /没有符合筛选条件/)
  filter('活动结果').props.onChange({ target: { value: 'warning' } }); app.render()
  tab('account').props.onClick(); app.render()
  tab('activity').props.onClick(); app.render()
  await app.fail('/activities')
  assert.equal(filter('活动类型').props.value, 'checkin', 'filters survive tab navigation')
  assert.equal(app.findAll((node) => node.type === 'li', panel()).length, 1, 'refresh failures retain the last history')
  app.controls.confirmAnswer = false
  await button('清空记录').props.onClick(); app.render()
  assert.equal(app.writes.length, 0, 'cancelling does not clear records')
  app.controls.confirmAnswer = true
  app.postResponses.set('/activities/clear', { ok: false })
  await button('清空记录').props.onClick(); app.render()
  assert.equal(app.findAll((node) => node.type === 'li', panel()).length, 1, 'a failed clear retains records')
  let finishClear: (value: unknown) => void = () => {}
  app.postResponses.set('/activities/clear', new Promise((resolve) => { finishClear = resolve }))
  const clearing = button('清空记录').props.onClick()
  app.render()
  tab('account').props.onClick(); app.render()
  tab('activity').props.onClick(); app.render()
  assert.ok(!app.pending.some((request) => request.path === '/activities'), 'navigation cannot start a stale read while clearing')
  finishClear({ ok: true })
  await clearing; app.render()
  assert.equal(latest(app.writes).path, '/activities/clear')
  assert.match(app.text(panel()), /活动记录已清空/)
  assert.match(app.text(panel()), /暂无活动记录/)
  assert.equal(button('清空记录').props.disabled, true)
})

const modelContextFixture = (context?: number, contextLimit = 524288) => ({
  ...initialModels,
  models: initialModels.models.map((model) => ({
    ...model,
    context: model.id === 'reasoner' ? context ?? contextLimit : contextLimit,
    maxOutput: 16384,
    defaults: { context: contextLimit, maxOutput: 16384 },
    overrides: model.id === 'reasoner' ? { ...model.overrides, ...(context === undefined ? {} : { context }) } : model.overrides,
  })),
})

async function modelContextHarness(context?: number, contextLimit = 524288) {
  const app = harness()
  await app.settle('/models', modelContextFixture(context, contextLimit))
  app.one((node) => node.props.role === 'tab' && node.props.id.endsWith('-tab-models')).props.onClick()
  app.render()
  const select = () => app.one((node) => node.type === 'select' && node.props['aria-label'] === '上下文长度 — Reasoner')
  const button = (label: string) => app.one((node) => node.type === 'button' && app.text(node) === label)
  const testButton = () => app.one((node) => node.type === 'button' && node.props['aria-label'] === '测试模型 — Reasoner')
  const change = (value: string) => {
    select().props.onChange({ target: { value } })
    app.render()
  }
  const save = async (context?: number) => {
    const saving = button('保存模型配置').props.onClick()
    await new Promise(setImmediate)
    await app.settle('/models', modelContextFixture(context, contextLimit))
    await saving
    app.render()
  }
  return { app, select, button, testButton, change, save }
}

test('model context choices preserve existing values, save selections, and restore the default', async () => {
  const { app, select, button, change, save } = await modelContextHarness(202752, 524288)
  assert.equal(Number(select().props.value), 202752, 'a saved non-preset context remains selectable')
  const choices = app.findAll((node) => node.type === 'option', select()).map((node) => String(node.props.value))
  for (const value of ['', '131072', '204800', '262144', '524288', '202752']) {
    assert.ok(choices.includes(value), `context choice ${value || 'default'} is available`)
  }
  change('131072')
  assert.equal(app.writes.length, 0, 'selecting a context only changes the local draft')
  assert.equal(button('保存模型配置').props.disabled, false)
  await save(131072)
  assert.deepEqual(latest(app.writes), {
    path: '/models/select',
    body: { enabledIds: null, overrides: {
      reasoner: { images: true, allowOff: false, defaultStrength: 'max', context: 131072 },
    } },
  })
  assert.equal(button('保存模型配置').props.disabled, true, 'a successful reload clears the saved draft')
  const reloadedChoices = app.findAll((node) => node.type === 'option', select()).map((node) => String(node.props.value))
  assert.ok(reloadedChoices.includes('524288'), 'saving a lower context retains the upstream limit for subsequent choices')
  assert.ok(reloadedChoices.includes('262144'), 'the saved 128K context does not hide larger valid choices')

  change('')
  assert.equal(select().props.value, '')
  assert.equal(button('保存模型配置').props.disabled, false, 'returning to the default changes the saved override')
  await save()
  assert.equal(latest(app.writes).body.overrides.reasoner.context, null, 'the default choice explicitly clears the override')
  assert.equal(latest(app.writes).body.overrides.reasoner.images, true, 'changing context preserves capability choices')
  assert.equal(latest(app.writes).body.overrides.reasoner.defaultStrength, 'max')
  assert.equal(select().props.value, '')
  assert.equal(button('保存模型配置').props.disabled, true)
})

test('model tests use an unsaved context, expose progress and outcomes, and preserve the draft', async () => {
  const { app, select, button, testButton, change } = await modelContextHarness()
  change('131072')
  // A model may be tested before it is offered in the conversation picker.
  app.one((node) => node.type === 'input' && node.props['aria-label'] === 'Reasoner').props.onChange({ target: { checked: false } })
  app.render()
  assert.equal(testButton().props.disabled, false)
  let finishTest: (value: unknown) => void = () => {}
  app.postResponses.set('/models/test', new Promise((resolve) => { finishTest = resolve }))
  const testing = testButton().props.onClick()
  assert.equal(app.writes.length, 1, 'one click sends exactly one availability request')
  app.render()
  assert.match(app.text(testButton()), /测试中/)
  assert.equal(testButton().props.disabled, true, 'the in-flight test cannot be submitted twice')
  assert.deepEqual(latest(app.writes), {
    path: '/models/test',
    body: { modelId: 'reasoner', overrides: { images: true, allowOff: false, defaultStrength: 'max', context: 131072 } },
  })
  finishTest({ ok: true, elapsedMs: 124 })
  await testing
  app.render()
  assert.match(app.text(app.render()), /✓ 可用（0\.12s）/)
  assert.equal(app.findAll((node) => node.props['data-capability-key'] || node.props.className?.startsWith('dcad-test')).length, 0, 'capability details are not rendered')
  assert.doesNotMatch(app.text(app.render()), /逐项测试模型能力|文本回复|图片理解|工具结果回传|重新测试/)
  assert.equal(Number(select().props.value), 131072)
  assert.equal(button('保存模型配置').props.disabled, false, 'testing leaves the local changes unsaved')
  assert.ok(!app.writes.some((entry) => entry.path === '/models/select'), 'testing never saves model settings')
  assert.ok(!app.pending.some((entry) => entry.path === '/models'), 'testing does not reload and replace the draft')

  app.postResponses.set('/models/test', { ok: false, elapsedMs: 60, error: 'MODEL_UNAVAILABLE' })
  await testButton().props.onClick()
  app.render()
  assert.match(app.text(app.render()), /✗ 不可用（0\.06s）.*MODEL_UNAVAILABLE/)
  assert.doesNotMatch(app.text(app.render()), /项通过|测试成功/)
  assert.equal(Number(select().props.value), 131072, 'a rejected test preserves the selected context')
  assert.equal(testButton().props.disabled, false, 'a failed test can be retried')
})

test('model context options respect each upstream limit and include its exact value', async () => {
  const app = harness()
  const limits = [202752, 524288, 1048576, 2097152]
  const expected = [
    ['', '131072', '202752'],
    ['', '131072', '204800', '262144', '524288'],
    ['', '131072', '204800', '262144', '524288', '1048576'],
    ['', '131072', '204800', '262144', '524288', '1048576', '2097152'],
  ]
  await app.settle('/models', { ...initialModels, models: limits.map((limit) => ({
    id: `limit-${limit}`, name: `Limit ${limit}`, strengths: [], supportsImages: false,
    context: limit, maxOutput: 16384, defaults: { context: limit, maxOutput: 16384 }, overrides: null,
  })) })
  app.one((node) => node.props.role === 'tab' && node.props.id.endsWith('-tab-models')).props.onClick()
  app.render()
  limits.forEach((limit, index) => {
    const select = app.one((node) => node.type === 'select' && node.props['aria-label'] === `上下文长度 — Limit ${limit}`)
    const choices = app.findAll((node) => node.type === 'option', select).map((node) => String(node.props.value))
    assert.deepEqual(choices, expected[index], `only supported choices are offered for the ${limit}-token model`)
  })
})

test('legacy small context selections restore the default and never reappear in choices or requests', async () => {
  for (const context of [32768, 65536]) {
    const { app, select, button, testButton } = await modelContextHarness(context)
    assert.equal(select().props.value, '')
    const choices = app.findAll(node => node.type === 'option', select()).map(node => Number(node.props.value))
    assert.ok(!choices.includes(32768) && !choices.includes(65536))
    app.postResponses.set('/models/test', { ok: true, elapsedMs: 10 })
    await testButton().props.onClick()
    assert.equal(latest(app.writes).body.overrides.context, null)
    const saving = button('保存模型配置').props.onClick()
    await new Promise(setImmediate)
    await app.settle('/models', modelContextFixture())
    await saving
    assert.equal(latest(app.writes).body.overrides.reasoner.context, null)
    assert.equal(latest(app.writes).body.overrides.reasoner.images, true)
  }
})

test('models whose real context is too small explain why availability tests are disabled', async () => {
  const { app, select, testButton } = await modelContextHarness(undefined, 65536)
  assert.equal(select().props.disabled, true)
  assert.equal(testButton().props.disabled, true)
  assert.match(app.text(app.render()), /该模型上下文不足 128K/)
})

test('a 4M model retains its full default without offering an invalid override above 2M', async () => {
  const { app, select, testButton } = await modelContextHarness(3145728, 4194304)
  assert.equal(select().props.value, '')
  const choices = app.findAll(node => node.type === 'option', select())
  assert.match(app.text(choices[0]), /4M/)
  assert.equal(Math.max(...choices.map(option => Number(option.props.value))), 2097152)
  await testButton().props.onClick()
  assert.equal(latest(app.writes).body.overrides.context, null)
})

test('the thinking switch updates draft defaults and remains usable when off is the only declared level', async () => {
  for (const declaredStrengths of [['high', 'off'], ['off']]) {
    const app = harness()
    const strengths = declaredStrengths.filter(level => level !== 'off')
    await app.settle('/models', { ...initialModels, models: [{
      ...initialModels.models[0], strengths, declaredStrengths, defaultStrength: strengths[0] ?? null,
      declaredDefaultStrength: 'off', allowOff: false, overrides: { allowOff: false },
    }] })
    app.one(node => node.props.role === 'tab' && node.props.id.endsWith('-tab-models')).props.onClick()
    app.render()
    const setting = () => app.one(node => node.type === 'label' && app.text(node) === '可关闭思考')
    const change = (checked: boolean) => {
      app.one(node => node.type === 'input', setting()).props.onChange({ target: { checked } })
      app.render()
    }
    const effort = () => app.findAll(node => node.type === 'select' && node.props['aria-label'] === '默认推理强度 — Reasoner')
    assert.equal(effort()[0]?.props.value, strengths[0])
    change(true)
    assert.equal(effort()[0].props.value, 'off')
    assert.deepEqual(app.findAll(node => node.type === 'option', effort()[0]).map(option => option.props.value), declaredStrengths)
    change(false)
    assert.equal(effort()[0]?.props.value, strengths[0])
  }
})

test('outdated context overrides above the upstream limit render as default and are cleared in requests', async () => {
  const { app, select, button, testButton, save } = await modelContextHarness(2097152, 131072)
  assert.equal(select().props.value, '', 'an old 2M override is unavailable for a 128K model')
  const choices = app.findAll((node) => node.type === 'option', select()).map((node) => String(node.props.value))
  assert.ok(!choices.includes('2097152'), 'an unsupported saved value cannot be reselected')
  app.postResponses.set('/models/test', (body) => ({ ok: true, elapsedMs: 10 }))
  await testButton().props.onClick()
  app.render()
  assert.equal(latest(app.writes).body.overrides.context, null, 'testing clears the stale override instead of forwarding it')
  app.one((node) => node.type === 'input' && node.props['aria-label'] === 'Coder').props.onChange({ target: { checked: false } })
  app.render()
  assert.equal(button('保存模型配置').props.disabled, false)
  await save()
  assert.equal(latest(app.writes).path, '/models/select')
  assert.equal(latest(app.writes).body.overrides.reasoner.context, null, 'saving any model changes also clears the stale override')
  assert.equal(select().props.value, '')
})

test('row buttons switch accounts manually and automatic check-in saves after acknowledgement', async () => {
  const app = harness()
  const responses = {
    '/status': { ok: true, settings: { dailyCheckinEnabled: false } },
    '/models': initialModels,
    '/account': { ok: true, credit: { remain: 10 } },
    '/accounts': { ok: true, memberAccountIds: ['primary'], activeId: 'primary', accounts: [
      { id: 'primary', label: '主账号', active: true },
      { id: 'backup', label: '备用账号', active: false },
    ] },
  }
  const drain = async () => {
    await new Promise(setImmediate)
    for (let turns = 0; app.pending.length && turns < 20; turns += 1) {
      const path = app.pending[0].path
      assert.ok(path in responses, `Unexpected account-pool request ${path}`)
      await app.settle(path, responses[path])
    }
    assert.equal(app.pending.length, 0)
    app.render()
  }
  const row = (id: string) => app.one((node) => node.props.key === id && node.props.className?.startsWith('dcad-pool-row'))
  const activate = (id: string) => app.one((node) => node.type === 'button' && app.text(node) === '切换', row(id))
  const panel = () => app.one((node) => node.props.role === 'tabpanel' && node.props.id.endsWith('-panel-account'))
  await drain()
  assert.equal(app.findAll((node) => node.props.role === 'switch' && node.props['aria-label'] === '启用账号池').length, 0)
  assert.equal(app.findAll((node) => node.type === 'select', panel()).length, 0, 'the account dropdown is removed')
  assert.equal(activate('primary').props.disabled, true)
  assert.equal(activate('backup').props.disabled, false)
  for (const id of ['primary', 'backup']) {
    assert.deepEqual(app.findAll((node) => node.type === 'button', row(id)).map((node) => app.text(node)), ['修改名称', '切换', '移除'])
  }
  const pool = app.one((node) => node.props.className === 'dcad-pool')
  assert.deepEqual(pool.props.children.filter(Boolean).map((node) => node.props.id ?? node.props.className), [
    'dcad-pool-card-head', 'dcad-pool-routing-description', 'dcad-pool-routing-hint', 'dcad-pool-modebar', 'dcad-pool-toolbar', 'dcad-pool-table',
  ], 'automatic-switching guidance follows its header, before check-in settings and batch actions')
  const header = app.one((node) => node.props.className === 'dcad-pool-card-head', pool)
  const auto = app.one((node) => node.props.role === 'switch' && node.props['aria-label'] === '账号池自动切换', header)
  assert.equal(auto.props['aria-checked'], false, 'automatic switching sits beside the account-pool title and defaults off')
  assert.equal(app.findAll((node) => node.props.className === 'dcad-pool-member', pool).length, 0, 'membership checkboxes are hidden while switching is off')
  assert.doesNotMatch(app.text(header), /已入池/, 'the member count is hidden with its checkboxes')
  const modebar = app.one((node) => node.props.className === 'dcad-pool-modebar')
  assert.deepEqual(app.findAll((node) => node.props.role === 'switch', modebar).map((node) => node.props['aria-label']), ['每天自动签到'])
  const batch = app.one((node) => node.props.className === 'dcad-pool-toolbar')
  assert.deepEqual(app.findAll((node) => node.type === 'button', batch).map((node) => app.text(node)), ['检查全部账号', '一键签到', '测试连接'])
  const primaryRow = app.one((node) => node.props.key === 'primary' && node.props.className?.startsWith('dcad-pool-row'))
  assert.deepEqual(primaryRow.props.children.filter(Boolean).map((node) => node.props.className), [
    'dcad-pool-col-account', 'dcad-pool-probe', 'dcad-pool-credits-row', 'dcad-pool-probe-cell', 'dcad-pool-col-actions',
  ], 'health is its own grid cell beside check-in and actions')
  assert.equal(app.findAll((node) => node.props.className === 'dcad-pool-col-account' && app.text(node).includes('最近检查')).length, 0)
  assert.match(app.text(primaryRow), /积分—未读取/)
  assert.match(app.one((node) => node.props.className?.includes('dcad-checkin-badge'), primaryRow).props.className, /dcad-checkin-unknown/)
  const tools = app.one((node) => node.props.className === 'dcad-account-tools-bar')
  assert.deepEqual(app.findAll((node) => node.type === 'button', tools).map((node) => app.text(node)), ['添加账号', '导入', '导出'])
  const addForm = () => app.one((node) => node.props.id === 'dcad-add-account')
  assert.equal(addForm().props.open, false)
  const file = app.one((node) => node.type === 'input' && node.props.type === 'file')
  let pickerOpened = 0
  file.props.ref.current = { click: () => { pickerOpened += 1 } }
  app.one((node) => node.type === 'button' && app.text(node) === '导入', tools).props.onClick()
  assert.equal(pickerOpened, 1, 'file import is available while manual credentials stay collapsed')
  assert.equal(addForm().props.open, false)
  app.one((node) => node.type === 'button' && app.text(node) === '添加账号', tools).props.onClick()
  app.render()
  assert.equal(addForm().props.open, true, 'the bottom add action controls the existing credential form')

  let acknowledge: (body: unknown) => void = () => {}
  app.postResponses.set('/accounts/activate', { ok: false, error: '切换被拒绝' })
  activate('backup').props.onClick()
  await drain()
  assert.deepEqual(app.writes.at(-1), { path: '/accounts/activate', body: { id: 'backup' } })
  assert.match(row('primary').props.className, /dcad-pool-row-current/, 'failed activation preserves the current account')
  assert.equal(activate('backup').props.disabled, false)
  assert.match(app.text(panel()), /切换到「备用账号」失败：切换被拒绝/)

  app.postResponses.set('/accounts/activate', { ok: true })
  responses['/accounts'] = { ...responses['/accounts'], activeId: 'backup', accounts: responses['/accounts'].accounts.map((account) => ({ ...account, active: account.id === 'backup' })) }
  activate('backup').props.onClick()
  app.render()
  assert.equal(activate('backup').props.disabled, true)
  assert.equal(activate('backup').props['aria-busy'], true)
  assert.match(app.text(row('backup')), /正在切换/)
  await drain()
  assert.match(row('backup').props.className, /dcad-pool-row-current/)
  assert.equal(activate('backup').props.disabled, true)
  assert.equal(activate('primary').props.disabled, false)
  assert.match(app.text(panel()), /已切换到「备用账号」/)

  const daily = () => app.one((node) => node.props.role === 'switch' && node.props['aria-label'] === '每天自动签到')
  const previousWrites = app.writes.length
  app.postResponses.set('/preferences/save', () => new Promise((resolve) => { acknowledge = resolve }))
  const scheduling = daily().props.onClick()
  app.render()
  assert.equal(daily().props['aria-checked'], false, 'daily scheduling also waits for saved acknowledgement')
  assert.equal(daily().props['aria-busy'], true)
  assert.equal(daily().props.disabled, true)
  assert.equal(activate('primary').props.disabled, true, 'manual account switches cannot race a preference save')
  await daily().props.onClick()
  assert.equal(app.writes.length, previousWrites + 1)
  assert.deepEqual(app.writes.at(-1), { path: '/preferences/save', body: { dailyCheckinEnabled: true } })
  responses['/status'] = { ok: true, settings: { dailyCheckinEnabled: true } }
  acknowledge({ ok: true, preferences: { dailyCheckinEnabled: true } })
  await drain()
  await scheduling
  app.render()
  assert.equal(daily().props['aria-checked'], true)
  app.postResponses.set('/preferences/save', { ok: false, error: '签到设置保存被拒绝' })
  await daily().props.onClick()
  app.render()
  assert.equal(daily().props['aria-checked'], true, 'a failed daily-check-in preference keeps the saved schedule')
  assert.match(app.text(panel()), /保存自动签到设置失败：签到设置保存被拒绝/)
})

test('batch account actions include all accounts independently from opt-in membership controls', async () => {
  const app = harness()
  const responses: Record<string, any> = {
    '/status': { ok: true, settings: { accountAutoSwitchEnabled: false, accountPoolIds: [], dailyCheckinEnabled: false } },
    '/models': initialModels,
    '/account': { ok: true, credit: { remain: 10 } },
    '/accounts': { ok: true, activeId: 'primary', memberAccountIds: [], accounts: [
      { id: 'primary', label: '主账号', active: true, checkin: { claimable: false } },
      { id: 'backup', label: '备用账号', active: false, checkin: { claimable: true } },
      { id: 'third', label: '第三账号', active: false, checkin: { claimable: true } },
    ] },
  }
  const drain = async () => {
    await new Promise(setImmediate)
    for (let turns = 0; app.pending.length && turns < 30; turns += 1) {
      const path = app.pending[0].path
      assert.ok(path in responses, `Unexpected batch-account request ${path}`)
      await app.settle(path, responses[path])
    }
    assert.equal(app.pending.length, 0)
    app.render()
  }
  const panel = () => app.one((node) => node.props.role === 'tabpanel' && node.props.id.endsWith('-panel-account'))
  const button = (name: string) => app.one((node) => node.type === 'button' && app.text(node) === name, panel())
  const currentRow = () => app.one((node) => node.props.key === 'primary' && node.props.className?.startsWith('dcad-pool-row'))
  const save = async (operation: () => unknown) => {
    const result = operation()
    await drain()
    await result
    app.render()
  }
  await drain()
  const members = () => app.findAll((node) => node.type === 'input' && node.props.className === 'dcad-pool-member', panel())
  assert.equal(members().length, 0, 'membership choices stay hidden when automatic switching is off')
  assert.equal(app.one((node) => node.props.role === 'switch' && node.props['aria-label'] === '账号池自动切换', panel()).props['aria-checked'], false)
  assert.doesNotMatch(app.text(panel()), /已入池/)
  assert.match(app.text(panel()), /明确的账号额度不足或账号级限流，且尚未开始回复时/)
  assert.match(app.text(panel()), /网络错误、模型繁忙、权限或上下文错误不会触发；已有回复不会重发/)
  assert.equal(button('检查全部账号').props.disabled, false)
  assert.equal(button('一键签到').props.disabled, false, 'any eligible account enables claims, regardless of retired membership settings')
  assert.equal(button('测试连接').props.disabled, false)
  assert.equal(app.writes.length, 0, 'opening the page never writes membership settings')
  assert.equal(app.findAll((node) => node.type === 'button' && app.text(node) === '切换', panel()).length, 3, 'retired automatic-selection settings do not hide manual switch buttons')

  app.postResponses.set('/accounts/check-all', { ok: true, accounts: responses['/accounts'].accounts.map((account) => ({ ...account, health: { state: 'available' } })) })
  await save(() => button('检查全部账号').props.onClick())
  assert.deepEqual(app.writes.at(-1), { path: '/accounts/check-all', body: {} })
  assert.match(app.text(panel()), /检查完成：3 个账号，3 个可用/)
  app.postResponses.set('/checkin/claim-all', { ok: true, summary: { claimed: 2, failures: [] } })
  await save(() => button('一键签到').props.onClick())
  assert.deepEqual(app.writes.at(-1), { path: '/checkin/claim-all', body: {} })
  assert.match(currentRow().props.className, /dcad-pool-row-current/, 'batch check-in preserves the manual account choice')

  app.postResponses.set('/checkin/claim-all', { ok: true, summary: { claimed: 1, failures: [{ id: 'primary' }, { id: 'primary' }, { id: 'backup' }] } })
  await save(() => button('一键签到').props.onClick())
  assert.match(app.text(panel()), /1 个账号已签到，2 个失败/)

  responses['/accounts'].accounts = responses['/accounts'].accounts.map((account) => ({ ...account, checkin: { claimable: false } }))
  app.intervals[0]()
  await drain()
  assert.equal(button('一键签到').props.disabled, true)
  responses['/accounts'].accounts.push({ id: 'imported', label: '新导入账号', active: false, checkin: { claimable: true } })
  app.intervals[0]()
  await drain()
  assert.equal(button('一键签到').props.disabled, false, 'new accounts take part in batch actions immediately')
  assert.equal(app.findAll((node) => node.type === 'button' && app.text(node) === '切换', panel()).length, 4, 'new accounts get their own manual switch button')
  assert.equal(members().length, 0, 'importing accounts does not expose pool membership while switching is off')
})

async function routingHarness(overrides: Record<string, any> = {}) {
  const app = harness()
  const responses: Record<string, any> = {
    '/status': { ok: true, settings: { dailyCheckinEnabled: false, accountAutoSwitchEnabled: false, accountPoolIds: [], ...overrides.settings } },
    '/models': initialModels,
    '/account': { ok: true, credit: { remain: 10 } },
    '/accounts': { ok: true, activeId: 'primary', routing: { environmentOverride: false, ...overrides.routing }, accounts: [
      { id: 'primary', label: '主账号', active: true, checkin: { claimable: false } },
      { id: 'backup', label: '备用账号', active: false, checkin: { claimable: true } },
    ] },
  }
  const drain = () => flushSettings(app, responses)
  await drain()
  const panel = () => app.one((node) => node.props.role === 'tabpanel' && node.props.id.endsWith('-panel-account'))
  const auto = () => app.one((node) => node.props.role === 'switch' && node.props['aria-label'] === '账号池自动切换', panel())
  const member = (name: string) => app.one((node) => node.type === 'input' && node.props['aria-label'] === `将${name}加入自动切换账号池`, panel())
  const members = () => app.findAll((node) => node.type === 'input' && node.props.className === 'dcad-pool-member', panel())
  const button = (name: string) => app.one((node) => node.type === 'button' && app.text(node) === name, panel())
  return { app, responses, drain, panel, auto, member, members, button }
}

test('automatic pool guidance is clear, membership appears only when enabled, and the pool cannot become empty', async () => {
  const { app, responses, drain, panel, auto, member, members, button } = await routingHarness()
  assert.equal(auto().props['aria-checked'], false)
  assert.equal(members().length, 0, 'the off state has no member checkboxes')
  assert.doesNotMatch(app.text(panel()), /已入池/)
  assert.match(app.text(panel()), /只影响新请求/)
  assert.match(app.text(panel()), /不会触发；已有回复不会重发/)
  const beforeCurrent = app.one((node) => node.props.key === 'primary' && node.props.className?.startsWith('dcad-pool-row')).props.className
  let acknowledge: (body: unknown) => void = () => {}
  app.postResponses.set('/preferences/save', () => new Promise((resolve) => { acknowledge = resolve }))
  const enable = auto().props.onClick
  const enabling = enable()
  await enable()
  app.render()
  assert.equal(app.writes.filter(write => write.path === '/preferences/save').length, 1)
  assert.deepEqual(latest(app.writes), { path: '/preferences/save', body: { accountAutoSwitchEnabled: true, accountPoolIds: ['primary'] } })
  assert.equal(auto().props['aria-checked'], false, 'the pending enable is not presented as saved')
  assert.equal(auto().props['aria-busy'], true)
  assert.equal(members().length, 0, 'the member choices appear only after the enable is saved')
  assert.equal(button('检查全部账号').props.disabled, true)
  assert.equal(app.pending.length, 0, 'reload waits for the save acknowledgement')
  responses['/status'].settings.accountAutoSwitchEnabled = true
  responses['/status'].settings.accountPoolIds = ['primary']
  acknowledge({ ok: true, preferences: { accountAutoSwitchEnabled: true, accountPoolIds: ['primary'] } })
  await drain(); await enabling; app.render()
  assert.equal(auto().props['aria-checked'], true)
  assert.equal(member('主账号').props.checked, true, 'the current account is added when there is no valid saved member')
  assert.equal(member('备用账号').props.checked, false)
  assert.equal(member('主账号').props.disabled, true, 'the last valid member cannot be removed')
  assert.match(app.text(panel()), /至少保留一个入池账号/)

  app.postResponses.set('/preferences/save', () => new Promise((resolve) => { acknowledge = resolve }))
  const onChange = member('备用账号').props.onChange
  const changing = onChange({ target: { checked: true } })
  const duplicate = onChange({ target: { checked: true } })
  await duplicate
  app.render()
  assert.equal(app.writes.filter(write => write.path === '/preferences/save').length, 2)
  assert.deepEqual(latest(app.writes), { path: '/preferences/save', body: { accountPoolIds: ['primary', 'backup'] } })
  assert.equal(member('备用账号').props.checked, false, 'an unsaved selection is not presented as saved')
  assert.equal(member('备用账号').props.disabled, true)
  assert.equal(auto().props.disabled, true)
  assert.equal(button('检查全部账号').props.disabled, true)
  assert.equal(app.pending.length, 0, 'reload waits for the save acknowledgement')
  responses['/status'].settings.accountPoolIds = ['primary', 'backup']
  acknowledge({ ok: true, preferences: { accountAutoSwitchEnabled: true, accountPoolIds: ['primary', 'backup'] } })
  await drain(); await changing; app.render()
  assert.equal(member('备用账号').props.checked, true)
  assert.equal(member('主账号').props.checked, true)
  assert.equal(auto().props['aria-checked'], true)
  assert.match(app.text(panel()), /已入池 2 \/ 2/)
  assert.equal(app.one((node) => node.props.key === 'primary' && node.props.className?.startsWith('dcad-pool-row')).props.className, beforeCurrent)
  assert.ok(!app.writes.some(write => write.path === '/accounts/activate'), 'pool edits never change the saved current account')

  // Turning the feature off hides controls but keeps the saved member set.
  app.postResponses.set('/preferences/save', { ok: true, preferences: { accountAutoSwitchEnabled: false, accountPoolIds: ['primary', 'backup'] } })
  const disabling = auto().props.onClick(); app.render()
  responses['/status'].settings.accountAutoSwitchEnabled = false
  await drain(); await disabling; app.render()
  assert.equal(members().length, 0)
  assert.doesNotMatch(app.text(panel()), /已入池/)
  app.postResponses.set('/preferences/save', { ok: true, preferences: { accountAutoSwitchEnabled: true, accountPoolIds: ['primary', 'backup'] } })
  const reenabling = auto().props.onClick(); app.render()
  responses['/status'].settings.accountAutoSwitchEnabled = true
  await drain(); await reenabling; app.render()
  assert.equal(member('主账号').props.checked, true, 'turning the switch back on preserves saved membership')
  assert.equal(member('备用账号').props.checked, true)
})

test('rejected pool settings retain the last saved switch and selected accounts', async () => {
  const { app, responses, drain, panel, auto, member, members } = await routingHarness({ settings: { accountAutoSwitchEnabled: true, accountPoolIds: ['primary', 'backup'] } })
  app.postResponses.set('/preferences/save', { ok: false, error: '账号池写入被拒绝' })
  await member('备用账号').props.onChange({ target: { checked: false } })
  await new Promise(setImmediate)
  app.render()
  assert.equal(member('备用账号').props.checked, true)
  assert.equal(auto().props['aria-checked'], true)
  assert.equal(member('备用账号').props.disabled, false)
  assert.match(app.text(panel()), /保存账号池设置失败：账号池写入被拒绝/)
  app.postResponses.set('/preferences/save', { ok: true, preferences: { accountAutoSwitchEnabled: false, accountPoolIds: ['primary', 'backup'] } })
  const disabling = auto().props.onClick(); app.render()
  responses['/status'].settings.accountAutoSwitchEnabled = false
  await drain(); await disabling; app.render()
  assert.equal(auto().props['aria-checked'], false)
  assert.deepEqual(latest(app.writes), { path: '/preferences/save', body: { accountAutoSwitchEnabled: false } })
  assert.equal(members().length, 0, 'turning the feature off hides the membership choices')
  app.postResponses.set('/preferences/save', { ok: true, preferences: { accountAutoSwitchEnabled: true } })
  await auto().props.onClick(); app.render()
  assert.equal(auto().props['aria-checked'], false, 'incomplete success acknowledgements are rejected')
  assert.equal(members().length, 0)
})

test('environment credentials disable automatic switching while saved pool choices remain visible', async () => {
  const { app, auto, member, panel } = await routingHarness({
    settings: { accountAutoSwitchEnabled: true, accountPoolIds: ['backup'] },
    routing: { environmentOverride: true },
  })
  assert.equal(auto().props.disabled, true)
  assert.equal(member('备用账号').props.checked, true)
  assert.equal(member('主账号').props.checked, false)
  assert.match(app.text(panel()), /环境变量凭证优先/)
  assert.doesNotMatch(app.text(panel()), /并发与排队|本地并发/)
  assert.equal(app.writes.length, 0)
})

test('availability tests send one plain request regardless of model capability settings', async () => {
  const { app, testButton } = await modelContextHarness()
  app.postResponses.set('/models/test', { ok: true, elapsedMs: 10 })
  await testButton().props.onClick()
  app.render()
  assert.equal(app.writes.length, 1)
  assert.equal(app.findAll((node) => node.props['data-capability-key'] || node.props.className?.startsWith('dcad-test')).length, 0)
  assert.doesNotMatch(app.text(app.render()), /逐项测试模型能力|文本回复|图片理解|工具结果回传|重新测试|项通过/)
  assert.deepEqual(Object.keys(latest(app.writes).body).sort(), ['modelId', 'overrides'])
  const reasoner = app.one((node) => node.props.className?.startsWith('dcad-model') && node.props.key === 'reasoner')
  const images = app.one((node) => node.type === 'label' && node.props.className?.startsWith('dcad-model-flag') && app.text(node) === '图片', reasoner)
  app.one((node) => node.type === 'input', images).props.onChange({ target: { checked: false } })
  app.render(); app.render()
  await testButton().props.onClick()
  app.render()
  assert.equal(app.writes.length, 2, 'retesting sends exactly one additional request')
  assert.deepEqual(Object.keys(latest(app.writes).body).sort(), ['modelId', 'overrides'])
  assert.equal(latest(app.writes).body.overrides.images, false)
  assert.match(app.text(app.render()), /✓ 可用（0\.01s）/)
})

test('stopping an availability test aborts its request and ignores a late response', async () => {
  const { app, button, testButton, change, select } = await modelContextHarness()
  change('131072')
  let finish: (value: unknown) => void = () => {}
  app.postResponses.set('/models/test', new Promise((resolve) => { finish = resolve }))
  const testing = testButton().props.onClick()
  app.render()
  const request = latest(app.posted)
  assert.equal(request.options.signal?.aborted, false)
  button('停止测试').props.onClick()
  app.render()
  assert.equal(request.options.signal?.aborted, true)
  assert.equal(app.findAll(node => node.props['aria-busy'] === true).length, 0)
  assert.equal(testButton().props.disabled, false, 'stopping unlocks the interface before a server response arrives')
  assert.equal(testButton().props.disabled, false)
  finish({ ok: true, elapsedMs: 99 })
  await testing
  app.render()
  assert.equal(app.findAll(node => node.props['aria-busy'] === true).length, 0)
  assert.equal(app.findAll((node) => node.props.className?.startsWith('dcad-model-feedback')).length, 0)
  assert.equal(Number(select().props.value), 131072)
  assert.equal(button('保存模型配置').props.disabled, false)
})

test('stopping a running model cancels it and lets another model be tested', async () => {
  const { app, button, testButton } = await modelContextHarness()
  let finish: (value: unknown) => void = () => {}
  app.postResponses.set('/models/test', new Promise((resolve) => { finish = resolve }))
  const testing = testButton().props.onClick()
  app.render()
  const request = latest(app.posted)
  button('停止测试').props.onClick()
  app.render()
  assert.equal(request.options.signal?.aborted, true)
  assert.equal(app.findAll((node) => node.props.className?.startsWith('dcad-test')).length, 0)
  const coderTest = app.one((node) => node.type === 'button' && node.props['aria-label'] === '测试模型 — Coder')
  assert.equal(coderTest.props.disabled, false)
  app.postResponses.set('/models/test', (body) => ({ ok: true, elapsedMs: 10 }))
  await coderTest.props.onClick()
  app.render(); app.render()
  const coderCard = app.one(node => node.props.className?.startsWith('dcad-model') && node.props.key === 'coder')
  assert.match(app.text(coderCard), /✓ 可用（0\.01s）/)
  finish({ ok: true, elapsedMs: 99 })
  await testing
  app.render()
  const feedback = app.findAll((node) => node.props.className?.startsWith('dcad-model-feedback'))
  assert.equal(feedback.length, 1, 'only the newly tested model receives a summary')
  assert.match(app.text(feedback[0]), /✓ 可用（0\.01s）/)
  assert.equal(testButton().props.disabled, false)
})

test('catalog differences render inline while refresh preserves model selection and configuration drafts', async () => {
  const { app, button, change, select } = await modelContextHarness()
  change('131072')
  const enabled = (name: string) => app.one((node) => node.type === 'input' && node.props['aria-label'] === name)
  enabled('Coder').props.onChange({ target: { checked: false } })
  app.render()
  const newcomer = { id: 'new-model', name: 'New Model', strengths: [], supportsImages: false, overrides: null, ratio: '1x', context: 131072 }
  const refreshed = {
    ...modelContextFixture(), source: 'gateway', enabledIds: ['reasoner', 'coder'],
    models: [...modelContextFixture().models.map((model) => model.id === 'reasoner' ? { ...model, ratio: '0.5x' } : model), newcomer],
    changes: { hasChanges: true, at: Date.now(), added: [newcomer], removed: [], changed: [{ id: 'reasoner', name: 'Reasoner', fields: [{ field: 'ratio', before: '0.7x', after: '0.5x' }] }] },
  }
  const refreshing = button('重读模型目录').props.onClick()
  await app.settle('/refresh', { ok: true })
  await app.settle('/models', refreshed)
  await refreshing
  app.render()
  const details = app.one((node) => node.type === 'details' && node.props.className?.includes('dcad-catalog-changes'))
  assert.notEqual(details.props.open, true, 'catalog differences are collapsed until requested')
  assert.match(app.text(details), /新增 1.*移除 0.*调整 1/)
  assert.match(app.text(details), /New Model/)
  assert.match(app.text(details), /积分倍率.*0\.7x.*0\.5x/)
  assert.equal(enabled('Reasoner').props.checked, true)
  assert.equal(enabled('Coder').props.checked, false)
  assert.equal(enabled('New Model').props.checked, false, 'a newly discovered model does not join an existing draft')
  assert.equal(Number(select().props.value), 131072)
  assert.equal(button('保存模型配置').props.disabled, false)
  assert.equal(app.writes.length, 0, 'refresh never saves or discards the draft')
})

test('browser authorization offers a working entry and preserves the separate AK/SK draft', async () => {
  const app = harness()
  await flushSettings(app, {
    '/status': { ok: true, settings: {} }, '/models': initialModels,
    '/account': { ok: true }, '/accounts': { ok: true, accounts: [{ id: 'primary', label: '测试账号', active: true, health: { state: 'credentials' } }] },
  })
  const button = (label: string) => app.one((node) => node.type === 'button' && app.text(node) === label)
  const card = () => app.one((node) => node.props.id === 'dcad-add-account')
  const ak = () => app.one((node) => node.type === 'input' && node.props['aria-label'] === 'Access Key ID')
  const sk = () => app.one((node) => node.type === 'input' && node.props['aria-label'] === 'Secret Access Key')
  button('更新凭证').props.onClick()
  app.render(); app.render()
  assert.match(app.text(card()), /填写同一个 AK 和新的 SK/)
  assert.match(app.text(card()), /怎么拿到 AK\/SK/)
  ak().props.onChange({ target: { value: 'TEST_ACCESS_KEY_DRAFT' } })
  sk().props.onChange({ target: { value: 'TEST_SECRET_KEY_DRAFT' } })
  app.render()
  button('浏览器授权').props.onClick()
  app.render()
  const browser = app.one((node) => node.props.className === 'dcad-auth-pending')
  assert.match(app.text(browser), /在华为云官方页面登录并授权/)
  assert.match(app.text(browser), /自动添加账号/)
  assert.deepEqual(app.findAll((node) => node.type === 'button', browser).map((node) => app.text(node)), ['打开浏览器授权'], 'browser authorization has one entry')
  assert.match(app.text(browser), /浏览器.*华为云/)
  assert.match(app.text(browser), /退出当前账号/)
  assert.match(app.text(browser), /添加其他账号/)
  const signInLink = app.one((node) => node.type === 'a' && app.text(node) === '打开华为云登录页', browser)
  assert.equal(signInLink.props.href, 'https://auth.huaweicloud.com/authui/login.html?locale=zh-cn&service=https%3A%2F%2Fwww.huaweicloud.com%2F#/login')
  assert.equal(signInLink.props.target, '_blank')
  assert.equal(signInLink.props.rel, 'noopener noreferrer')
  assert.doesNotMatch(app.text(browser), /控制台|右上角账号菜单/)
  assert.doesNotMatch(app.text(card()), /客户端身份|授权许可|临时凭证格式|网关兼容|怎么拿到 AK\/SK|填写同一个 AK 和新的 SK|credentials\.csv/)
  assert.equal(button('打开浏览器授权').props.disabled, false)
  assert.equal(button('浏览器授权').props['aria-pressed'], true)
  assert.equal(app.findAll((node) => node.type === 'form' && node.props.className === 'dcad-form').length, 0, 'the AK/SK form is unmounted so its CSS cannot override the hidden attribute')
  assert.equal(app.findAll((node) => node.type === 'input' && ['Access Key ID', 'Secret Access Key'].includes(node.props['aria-label'])).length, 0)
  assert.equal(app.writes.length, 0, 'selecting the browser method does not create an authorization session')
  assert.equal(app.pending.length, 0)
  button('AK / SK').props.onClick()
  app.render()
  assert.equal(ak().props.value, 'TEST_ACCESS_KEY_DRAFT')
  assert.equal(sk().props.value, 'TEST_SECRET_KEY_DRAFT')
  assert.equal(sk().props.type, 'password')
  assert.match(app.text(card()), /怎么拿到 AK\/SK/)
  assert.match(app.text(card()), /填写同一个 AK 和新的 SK/)
  assert.equal(app.findAll((node) => node.type === 'form' && node.props.className === 'dcad-form').length, 1)
  assert.equal(app.findAll((node) => node.props.className === 'dcad-auth-pending').length, 0)
  assert.equal(app.writes.length, 0)
})

const browserSettings = {
  '/status': { ok: true, settings: {} }, '/models': initialModels,
  '/account': { ok: true }, '/accounts': { ok: true, accounts: [] },
}
async function browserHarness() {
  const app = harness()
  await flushSettings(app, browserSettings)
  const button = (label: string) => app.one((node) => node.type === 'button' && app.text(node) === label)
  button('浏览器授权').props.onClick(); app.render()
  const session = { ok: true, sessionId: 'browser-session-1', authorizeUrl: 'https://codearts.huaweicloud.com/portal/authorize?ticket_id=TEST', stage: 'waiting_browser', expiresAt: app.controls.now + 60_000 }
  app.postResponses.set('/auth/browser/start', session)
  return { app, button, session, statusPath: `/auth/browser/status?sessionId=${session.sessionId}` }
}

test('browser authorization opens official page and completes through polling and account refresh', async () => {
  const { app, button, session, statusPath } = await browserHarness()
  const start = button('打开浏览器授权').props.onClick
  const starting = start()
  assert.equal(app.popups.length, 1, 'popup is reserved synchronously inside the click')
  assert.equal(app.popups[0].location.href, 'about:blank')
  await start()
  assert.equal(app.writes.filter(write => write.path === '/auth/browser/start').length, 1, 'double clicks share the current session')
  await starting
  app.render()
  assert.equal(app.popups[0].opener, null)
  assert.equal(app.popups[0].location.href, session.authorizeUrl)
  const link = app.one(node => node.type === 'a' && app.text(node) === '重新打开授权页')
  assert.equal(link.props.href, session.authorizeUrl)
  assert.equal(link.props.rel, 'noopener noreferrer')
  await app.settle(statusPath, { ...session, stage: 'exchanging' })
  assert.match(app.text(app.one(node => node.props.className === 'dcad-auth-pending')), /正在验证连接/)
  latest(app.intervals)()
  await app.settle(statusPath, { ok: true, sessionId: session.sessionId, stage: 'complete', accountId: 'oauth-account' })
  assert.match(app.text(app.one(node => node.props.className === 'dcad-auth-pending')), /浏览器授权成功/)
  assert.equal(app.findAll(node => node.type === 'a' && app.text(node) === '重新打开授权页').length, 0)
  assert.deepEqual(app.pending.map(request => request.path).sort(), ['/account', '/accounts', '/models', '/status'])
  await flushSettings(app, { ...browserSettings, '/accounts': { ok: true, accounts: [{ id: 'oauth-account', label: '浏览器账号', active: true }] } })
  assert.match(app.text(app.render()), /浏览器账号/)
  assert.ok(app.clearedIntervals.length > 0, 'polling is released after success')
  assert.equal(app.writes.filter(write => write.path === '/auth/browser/cancel').length, 0)
})

test('re-authorizing an existing browser account reports updated credentials and preserves its original row and selection', async () => {
  const app = harness()
  const existing = { id: 'stable-browser-account', label: '原有浏览器账号', authType: 'browser', active: true, akMasked: 'OLD…KEY', health: { state: 'available' } }
  const responses = { ...browserSettings, '/accounts': { ok: true, activeId: existing.id, accounts: [existing] } }
  await flushSettings(app, responses)
  const button = (label: string) => app.one(node => node.type === 'button' && app.text(node) === label)
  const rows = () => app.findAll(node => node.type === 'div' && node.props.className?.startsWith('dcad-pool-row'))
  button('添加账号').props.onClick(); app.render()
  button('浏览器授权').props.onClick(); app.render()
  const session = { ok: true, sessionId: 're-authorize-existing', authorizeUrl: 'https://codearts.huaweicloud.com/portal/authorize?ticket_id=REAUTHORIZE', stage: 'waiting_browser', expiresAt: app.controls.now + 60_000 }
  app.postResponses.set('/auth/browser/start', session)
  await button('打开浏览器授权').props.onClick(); app.render()
  await app.settle(`/auth/browser/status?sessionId=${session.sessionId}`, { ok: true, sessionId: session.sessionId, stage: 'complete', accountId: existing.id, added: false })
  assert.match(app.text(app.one(node => node.props.className === 'dcad-auth-pending')), /该账号已添加过，已更新授权凭证。/)
  const notices = app.findAll(node => node.props.className?.includes('dcad-msg-ok'))
  assert.ok(notices.some(node => /该账号已添加过，已更新授权凭证。/.test(app.text(node))), 'the account result notice also reports a credential update')
  assert.deepEqual(app.pending.map(request => request.path).sort(), ['/account', '/accounts', '/models', '/status'])
  await flushSettings(app, { ...responses, '/accounts': { ...responses['/accounts'], accounts: [{ ...existing, akMasked: 'NEW…KEY' }] } })
  assert.equal(rows().length, 1, 'rotating temporary credentials does not add a second account row')
  assert.equal(rows()[0].props.key, existing.id)
  assert.match(app.text(rows()[0]), /原有浏览器账号/)
  assert.match(rows()[0].props.className, /dcad-pool-row-current/)
  assert.equal(app.one(node => node.type === 'button' && app.text(node) === '切换', rows()[0]).props.disabled, true, 'the original account remains selected')
  assert.equal(app.writes.filter(write => write.path === '/accounts/activate').length, 0, 'credential rotation never changes the active selection')
  assert.doesNotMatch(app.text(app.one(node => node.props.className === 'dcad-auth-pending')), /浏览器授权成功，账号已添加。/)
  app.unmount()
})

test('Harness automatically opens the actual authorization URL in the default browser despite a null window handle', async () => {
  const { app, button, session, statusPath } = await browserHarness()
  app.controls.hostProtocol = 'dsh-app:'
  const start = button('打开浏览器授权').props.onClick
  const starting = start()
  assert.equal(app.browserOpens.length, 0, 'the desktop Host never opens an empty page')
  await start(); await starting; app.render()
  assert.deepEqual(app.externalUrls, [session.authorizeUrl], 'one click dispatches exactly one official URL to the system browser')
  assert.equal(app.browserOpens[0].features, 'noopener,noreferrer')
  assert.equal(app.popups.length, 0, 'the native Host deliberately returns no popup handle')
  assert.doesNotMatch(app.text(app.one(node => node.props.className === 'dcad-auth-pending')), /若浏览器未自动打开/)
  await app.settle(statusPath, { ok: true, sessionId: session.sessionId, stage: 'complete', accountId: 'native-oauth-account' })
  assert.deepEqual(app.pending.map(request => request.path).sort(), ['/account', '/accounts', '/models', '/status'])
  app.unmount()
})

test('blocked browser popups retry the real URL, retain an official link and cancel polling', async () => {
  const { app, button, session, statusPath } = await browserHarness()
  app.controls.popupBlocked = true
  await button('打开浏览器授权').props.onClick(); app.render()
  assert.deepEqual(app.browserOpens.map(open => open.url), ['about:blank', session.authorizeUrl])
  assert.match(app.text(app.one(node => node.props.className === 'dcad-auth-pending')), /浏览器未自动打开/)
  assert.equal(app.one(node => node.type === 'a' && app.text(node) === '重新打开授权页').props.href, session.authorizeUrl)
  const oldPoll = latest(app.intervals)
  await button('取消授权').props.onClick(); app.render()
  assert.equal(latest(app.writes).path, '/auth/browser/cancel')
  assert.equal(latest(app.writes).body.sessionId, session.sessionId)
  assert.match(app.text(app.one(node => node.props.className === 'dcad-auth-pending')), /已取消/)
  await app.settle(statusPath, { ok: true, sessionId: session.sessionId, stage: 'complete' })
  const count = app.pending.length
  oldPoll(); await new Promise(setImmediate)
  assert.equal(app.pending.length, count, 'cancelled poll cannot restart or refresh accounts')
  assert.equal(button('打开浏览器授权').props.disabled, false)
})

test('the native browser launcher ignores invalid URLs and late start responses after cancellation', async () => {
  for (const invalid of [true, false]) {
    const { app, button, session } = await browserHarness()
    app.controls.hostProtocol = 'dsh-app:'
    let finish!: (value: unknown) => void
    app.postResponses.set('/auth/browser/start', new Promise(resolve => { finish = resolve }))
    const starting = button('打开浏览器授权').props.onClick(); app.render()
    if (!invalid) await button('取消授权').props.onClick()
    finish(invalid ? { ...session, authorizeUrl: 'https://untrusted.example/portal/authorize' } : session)
    await starting; app.render()
    assert.equal(app.externalUrls.length, 0)
    assert.equal(app.browserOpens.length, 0)
    assert.equal(latest(app.writes).path, '/auth/browser/cancel')
    app.unmount()
  }
})

test('browser authorization timeout and upstream failure both permit a fresh attempt', async () => {
  for (const stage of ['timeout', 'failed']) {
    const { app, button, session, statusPath } = await browserHarness()
    await button('打开浏览器授权').props.onClick(); app.render()
    await app.settle(statusPath, { ok: true, sessionId: session.sessionId, stage, ...(stage === 'failed' ? { error: '授权未通过（HTTP 400）' } : {}) })
    assert.match(app.text(app.one(node => node.props.className === 'dcad-auth-pending')), stage === 'timeout' ? /授权已超时/ : /授权未通过/)
    assert.equal(button('打开浏览器授权').props.disabled, false)
    await button('打开浏览器授权').props.onClick(); app.render()
    assert.equal(app.writes.filter(write => write.path === '/auth/browser/start').length, 2)
    app.unmount()
  }
})

test('cancelling or unmounting while browser authorization starts cancels its late session', async () => {
  for (const action of ['cancel', 'unmount']) {
    const { app, button, session } = await browserHarness()
    let finish!: (value: unknown) => void
    app.postResponses.set('/auth/browser/start', new Promise(resolve => { finish = resolve }))
    const starting = button('打开浏览器授权').props.onClick()
    app.render()
    if (action === 'cancel') await button('取消授权').props.onClick()
    else app.unmount()
    finish(session)
    await starting
    assert.equal(latest(app.writes).path, '/auth/browser/cancel')
    assert.equal(latest(app.writes).body.sessionId, session.sessionId)
    assert.equal(app.popups[0].closed, true)
    assert.equal(app.pending.length, 0)
  }
})

test('browser authorization rejects untrusted redirect URLs and polling failures without retaining a live session', async () => {
  for (const authorizeUrl of ['https://evil.example/portal/authorize', 'javascript:alert(1)', 'https://codearts.huaweicloud.com/portal/authorize#secret', 'https://codearts.huaweicloud.com.evil.example/portal/authorize']) {
    const { app, button, session } = await browserHarness()
    app.postResponses.set('/auth/browser/start', { ...session, authorizeUrl })
    await button('打开浏览器授权').props.onClick(); app.render()
    assert.match(app.text(app.one(node => node.props.className === 'dcad-auth-pending')), /浏览器授权失败/)
    assert.equal(app.popups[0].closed, true)
    assert.equal(latest(app.writes).path, '/auth/browser/cancel')
    assert.equal(app.findAll(node => node.type === 'a' && app.text(node) === '重新打开授权页').length, 0)
  }
  const { app, button, statusPath } = await browserHarness()
  await button('打开浏览器授权').props.onClick(); app.render()
  await app.fail(statusPath)
  assert.match(app.text(app.one(node => node.props.className === 'dcad-auth-pending')), /浏览器授权失败/)
  assert.equal(latest(app.writes).path, '/auth/browser/cancel')
})

test('unmounting an active browser authorization aborts polling and ignores its late success', async () => {
  const { app, button, session, statusPath } = await browserHarness()
  await button('打开浏览器授权').props.onClick(); app.render()
  const poll = app.pending.find(request => request.path === statusPath)!
  app.unmount()
  assert.equal(poll.options.signal?.aborted, true)
  assert.equal(latest(app.writes).path, '/auth/browser/cancel')
  assert.equal(latest(app.writes).body.sessionId, session.sessionId)
  poll.resolve({ ok: true, sessionId: session.sessionId, stage: 'complete' })
  await new Promise(setImmediate)
  assert.equal(app.pending.filter(request => request.path === '/accounts').length, 0)
})

test('a browser session reaching its local deadline cancels the Host session and permits retry', async () => {
  const { app, button, session, statusPath } = await browserHarness()
  await button('打开浏览器授权').props.onClick(); app.render()
  app.controls.now = session.expiresAt
  await app.settle(statusPath, { ok: true, sessionId: session.sessionId, stage: 'waiting_browser' })
  assert.match(app.text(app.one(node => node.props.className === 'dcad-auth-pending')), /授权已超时/)
  assert.equal(latest(app.writes).path, '/auth/browser/cancel')
  assert.equal(button('打开浏览器授权').props.disabled, false)
})

test('updating browser account credentials opens browser authorization instead of permanent keys', async () => {
  const app = harness()
  await flushSettings(app, {
    '/status': { ok: true, settings: {} }, '/models': initialModels, '/account': { ok: true },
    '/accounts': { ok: true, accounts: [{ id: 'expired-browser', label: '浏览器账号', authType: 'browser', active: true, health: { state: 'credentials' } }] },
  })
  app.one(node => node.type === 'button' && app.text(node) === '更新凭证').props.onClick()
  app.render(); app.render()
  assert.equal(app.one(node => node.type === 'button' && app.text(node) === '浏览器授权').props['aria-pressed'], true)
  assert.equal(app.one(node => node.type === 'button' && app.text(node) === '打开浏览器授权').props.disabled, false)
  assert.equal(app.findAll(node => node.type === 'input' && node.props['aria-label'] === 'Secret Access Key').length, 0)
  assert.equal(app.writes.length, 0)
})

test('a catalog capability change invalidates an in-flight test and ignores its former results', async () => {
  const { app, button, testButton, change, select } = await modelContextHarness()
  change('131072')
  let finish: (value: unknown) => void = () => {}
  app.postResponses.set('/models/test', new Promise((resolve) => { finish = resolve }))
  const testing = testButton().props.onClick()
  app.render()
  const request = latest(app.posted)
  app.intervals[0]()
  await new Promise(setImmediate)
  await app.settle('/models', {
    ...modelContextFixture(), models: modelContextFixture().models.map((model) => model.id === 'reasoner'
      ? { ...model, declaredImages: false, supportsImages: false, strengths: ['high'], defaultStrength: 'high' }
      : model),
  })
  app.render(); app.render()
  assert.equal(request.options.signal?.aborted, true, 'a changed capability declaration cancels the former configuration')
  assert.equal(testButton().props.disabled, false)
  assert.equal(app.findAll(node => node.props['data-capability-key']).length, 0)
  assert.equal(app.findAll((node) => node.props['data-capability-key'] === 'thinking:max').length, 0)
  finish({ ok: true, elapsedMs: 99 })
  await testing
  app.render()
  assert.equal(app.findAll((node) => node.props.className?.startsWith('dcad-model-feedback')).length, 0, 'late results do not attach to the updated capability declaration')
  assert.doesNotMatch(app.text(app.render()), /项通过/)
  assert.equal(Number(select().props.value), 131072, 'capability refresh preserves the unsaved context')
  assert.equal(button('保存模型配置').props.disabled, false)
})

test('completed availability results follow the tested configuration and ignore transient catalog signals', async () => {
  const { app, button, testButton, change, select } = await modelContextHarness()
  change('131072')
  app.postResponses.set('/models/test', (body) => ({ ok: true, elapsedMs: 20 }))
  await testButton().props.onClick()
  app.render()
  const summaries = () => app.findAll((node) => node.props.className?.startsWith('dcad-model-feedback'))
  assert.equal(summaries().length, 1)
  assert.match(app.text(summaries()[0]), /✓ 可用（0\.02s）/)

  app.intervals[0]()
  await new Promise(setImmediate)
  await app.settle('/models', {
    ...modelContextFixture(), models: modelContextFixture().models.map((model) => ({ ...model, busyLevel: 'busy', ratio: '0.5x' })),
  })
  app.render(); app.render()
  assert.equal(summaries().length, 1, 'congestion and pricing do not invalidate availability results')

  app.intervals[0]()
  await new Promise(setImmediate)
  await app.settle('/models', {
    ...modelContextFixture(), models: modelContextFixture().models.map((model) => model.id === 'reasoner' ? { ...model, maxOutput: 8192 } : model),
  })
  app.render(); app.render()
  assert.equal(summaries().length, 0, 'a changed output capability removes the former completed summary')
  assert.doesNotMatch(app.text(app.render()), /项通过/)
  assert.equal(Number(select().props.value), 131072)
  assert.equal(button('保存模型配置').props.disabled, false)
})

test.each([undefined, null, 'yes'])('availability tests reject an invalid success flag: %s', async (ok) => {
  const { app, testButton } = await modelContextHarness()
  app.postResponses.set('/models/test', { ok, elapsedMs: 20 })
  await testButton().props.onClick()
  app.render()
  const summary = app.one(node => node.props.className?.startsWith('dcad-model-feedback'))
  assert.equal(summary.props.role, 'alert')
  assert.match(app.text(summary), /✗ 不可用（0\.00s） · 未收到有效响应/)
  assert.equal(testButton().props.disabled, false)
})

test('an unavailable model shows a short reason and elapsed time', async () => {
  const { app, testButton } = await modelContextHarness()
  app.postResponses.set('/models/test', { ok: false, elapsedMs: 20, error: '服务暂不可用' })
  await testButton().props.onClick()
  app.render()
  const summary = app.one(node => node.props.className?.startsWith('dcad-model-feedback'))
  assert.equal(summary.props.role, 'alert')
  assert.match(summary.props.className, /dcad-msg-error/)
  assert.equal(app.text(summary), '✗ 不可用（0.02s） · 服务暂不可用')
  assert.equal(app.writes.length, 1)
})

test('enabled model tests run sequentially with draft snapshots and ignore search filters', async () => {
  const app = harness()
  const fixture = modelContextFixture()
  await app.settle('/models', { ...fixture, enabledIds: ['reasoner', 'coder'], models: [...fixture.models, { ...fixture.models[1], id: 'disabled-model', name: 'Disabled Model' }] })
  app.one(node => node.props.role === 'tab' && node.props.id.endsWith('-tab-models')).props.onClick()
  app.render()
  const button = (label: string) => app.one(node => node.type === 'button' && app.text(node) === label)
  app.one(node => node.type === 'select' && node.props['aria-label'] === '上下文长度 — Reasoner').props.onChange({ target: { value: '131072' } })
  app.render()
  app.one(node => node.type === 'input' && node.props.type === 'search').props.onChange({ target: { value: 'Reasoner' } })
  app.render()
  let finishFirst: (value: unknown) => void = () => {}
  let finishSecond: (value: unknown) => void = () => {}
  const first = new Promise(resolve => { finishFirst = resolve })
  const second = new Promise(resolve => { finishSecond = resolve })
  app.postResponses.set('/models/test', body => body.modelId === 'reasoner' ? first : second)
  const running = button('测试启用模型').props.onClick()
  app.render()
  const testWrites = () => app.writes.filter(write => write.path === '/models/test')
  assert.deepEqual(testWrites().map(write => write.body.modelId), ['reasoner'], 'only one model is in flight')
  assert.equal(testWrites()[0].body.overrides.context, 131072, 'batch uses the current unsaved draft')
  assert.equal(button('测试启用模型').props.disabled, true)
  assert.equal(app.one(node => node.type === 'button' && node.props['aria-label'] === '测试模型 — Reasoner').props.disabled, true)
  assert.match(app.text(app.render()), /已测试 0\/2/)
  finishFirst({ ok: true, elapsedMs: 20 })
  await new Promise(setImmediate)
  app.render()
  assert.deepEqual(testWrites().map(write => write.body.modelId), ['reasoner', 'coder'], 'search does not exclude an enabled model and disabled models are not tested')
  assert.ok(testWrites().every(write => JSON.stringify(Object.keys(write.body).sort()) === JSON.stringify(['modelId', 'overrides'])), 'each enabled model uses the plain availability route')
  assert.match(app.text(app.render()), /已测试 1\/2/)
  finishSecond({ ok: true, elapsedMs: 10 })
  await running
  app.render()
  assert.match(app.text(app.render()), /已测试 2\/2/)
  assert.equal(button('测试启用模型').props.disabled, false)
  assert.equal(button('保存模型配置').props.disabled, false, 'batch does not save the draft')
  app.one(node => node.type === 'input' && node.props.type === 'search').props.onChange({ target: { value: '' } })
  app.render()
  assert.equal(app.findAll(node => node.props.className?.startsWith('dcad-model-feedback')).length, 2, 'each tested model retains its own summary')
  assert.equal(app.writes.some(write => write.path === '/models/select'), false)
})

test('enabled model tests continue after an unavailable model', async () => {
  const { app, button } = await modelContextHarness()
  app.postResponses.set('/models/test', body => body.modelId === 'reasoner'
    ? { ok: false, elapsedMs: 12, error: 'MODEL_UNAVAILABLE' }
    : { ok: true, elapsedMs: 8 })
  await button('测试启用模型').props.onClick()
  app.render()
  assert.deepEqual(app.writes.map(write => write.body.modelId), ['reasoner', 'coder'])
  assert.match(app.text(app.render()), /已测试 2\/2/)
  const summaries = app.findAll(node => node.props.className?.startsWith('dcad-model-feedback')).map(node => app.text(node))
  assert.deepEqual(summaries, ['✗ 不可用（0.01s） · MODEL_UNAVAILABLE', '✓ 可用（0.01s）'])
  assert.equal(app.findAll(node => node.type === 'progress').length, 0, 'batch progress stays a single line')
  assert.equal(button('测试启用模型').props.disabled, false)
})

test.each(['stop', 'draft', 'selection', 'catalog', 'unmount'])('enabled model tests cancel the remaining queue on %s and ignore late results', async (cancel) => {
  const { app, button, change } = await modelContextHarness()
  let finish: (value: unknown) => void = () => {}
  app.postResponses.set('/models/test', new Promise(resolve => { finish = resolve }))
  const running = button('测试启用模型').props.onClick()
  app.render()
  const request = latest(app.posted)
  if (cancel === 'stop') app.findAll(node => node.type === 'button' && app.text(node) === '停止测试')[0].props.onClick()
  if (cancel === 'draft') change('131072')
  if (cancel === 'selection') app.one(node => node.type === 'input' && node.props['aria-label'] === 'Coder').props.onChange({ target: { checked: false } })
  if (cancel === 'catalog') {
    app.intervals[0]()
    await new Promise(setImmediate)
    await app.settle('/models', { ...modelContextFixture(), models: modelContextFixture().models.map(model => model.id === 'coder' ? { ...model, strengths: ['high'] } : model) })
  }
  if (cancel === 'unmount') app.unmount()
  else { app.render(); app.render() }
  assert.equal(request.options.signal?.aborted, true)
  finish({ ok: true, elapsedMs: 20 })
  await running
  assert.equal(app.writes.filter(write => write.path === '/models/test').length, 1, 'the next model never starts after cancellation')
  if (cancel !== 'unmount') {
    app.render()
    assert.match(app.text(app.render()), /已停止 · 已测试/)
    assert.equal(app.findAll(node => node.props.className?.startsWith('dcad-model-feedback')).length, 0, 'late responses do not become completed summaries')
    assert.equal(button('测试启用模型').props.disabled, false)
  }
})

test.each([
  { mode: 'single', deferredEffects: false },
  { mode: 'batch', deferredEffects: false },
  { mode: 'single', deferredEffects: true },
  { mode: 'batch', deferredEffects: true },
])('$mode model tests cancel on tab navigation (deferred effects: $deferredEffects), retain drafts, and can restart', async ({ mode, deferredEffects }) => {
  const { app, button, testButton, change } = await modelContextHarness()
  const tab = id => app.one(node => node.props.role === 'tab' && node.props.id.endsWith(`-tab-${id}`))

  change('131072')
  app.one(node => node.type === 'input' && node.props.type === 'search').props.onChange({ target: { value: 'Reasoner' } })
  app.render()

  let finish: (value: unknown) => void = () => {}
  app.postResponses.set('/models/test', new Promise(resolve => { finish = resolve }))
  const running = mode === 'batch' ? button('测试启用模型').props.onClick() : testButton().props.onClick()
  app.render()
  const request = latest(app.posted)
  assert.deepEqual(JSON.parse(request.options.body!), {
    modelId: 'reasoner',
    overrides: { images: true, allowOff: false, defaultStrength: 'max', context: 131072 },
  }, 'the active request uses the current draft')

  tab('account').props.onClick()
  app.render(!deferredEffects)
  if (!deferredEffects) assert.equal(request.options.signal?.aborted, true, 'leaving the model tab cancels the active request')
  else assert.equal(request.options.signal?.aborted, false, 'passive cleanup has not run yet')

  finish({ ok: true, elapsedMs: 20 })
  await running
  assert.equal(request.options.signal?.aborted, true, 'a response racing navigation is still cancelled')
  assert.equal(app.writes.filter(write => write.path === '/models/test').length, 1, 'the next batch model never starts')
  app.render(false)
  assert.equal(app.findAll(node => node.props.className?.startsWith('dcad-model-feedback')).length, 0, 'late responses are discarded')
  if (mode === 'batch') assert.match(app.text(app.render(false)), /已停止 · 已测试/)

  app.render()
  tab('models').props.onClick()
  app.render()
  assert.equal(app.one(node => node.type === 'input' && node.props.type === 'search').props.value, 'Reasoner', 'search survives tab navigation')
  assert.equal(app.one(node => node.type === 'select' && node.props['aria-label'] === '上下文长度 — Reasoner').props.value, 131072, 'the unsaved draft survives tab navigation')
  app.postResponses.set('/models/test', { ok: true, elapsedMs: 10 })
  await testButton().props.onClick()
  app.render()
  assert.match(app.text(app.one(node => node.props.className?.startsWith('dcad-model-feedback'))), /✓ 可用（0\.01s）/, 'a fresh test works after returning')
})

test('enabled model tests respect the enabled draft and cannot start with no enabled models', async () => {
  const { app, button } = await modelContextHarness()
  app.one(node => node.type === 'input' && node.props['aria-label'] === 'Coder').props.onChange({ target: { checked: false } })
  app.render()
  app.postResponses.set('/models/test', body => ({ ok: true, elapsedMs: 1 }))
  await button('测试启用模型').props.onClick()
  app.render()
  assert.deepEqual(app.writes.map(write => write.body.modelId), ['reasoner'])
  app.one(node => node.type === 'input' && node.props['aria-label'] === 'Reasoner').props.onChange({ target: { checked: false } })
  app.render()
  assert.equal(button('测试启用模型').props.disabled, true)
})

test.each([
  { mode: 'single', response: 'success' }, { mode: 'single', response: 'error' },
  { mode: 'batch', response: 'success' }, { mode: 'batch', response: 'error' },
])('$mode tests settle cancellation when a $response response beats the configuration effect', async ({ mode, response }) => {
  const { app, button, testButton } = await modelContextHarness()
  let finish: (value: unknown) => void = () => {}
  app.postResponses.set('/models/test', new Promise(resolve => { finish = resolve }))
  const running = mode === 'batch' ? button('测试启用模型').props.onClick() : testButton().props.onClick()
  app.render()
  const request = latest(app.posted)
  app.intervals[0]()
  await new Promise(setImmediate)
  const poll = app.pending.find(entry => entry.path === '/models')!
  assert.ok(poll)
  app.pending.splice(app.pending.indexOf(poll), 1)
  poll.resolve({ ...modelContextFixture(), models: modelContextFixture().models.map(model => model.id === 'reasoner' ? { ...model, maxOutput: 8192 } : model) })
  await new Promise(setImmediate)
  app.render(false) // React has committed the new configuration, but passive effects have not run.
  assert.equal(request.options.signal?.aborted, false, 'configuration cleanup is still deferred')
  finish(response === 'success'
    ? { ok: true, elapsedMs: 20 }
    : { ok: false, error: 'MODEL_UNAVAILABLE' })
  await running
  app.render(false)
  assert.equal(request.options.signal?.aborted, true, 'the request owner completes cancellation before clearing its ref')
  assert.equal(app.writes.filter(write => write.path === '/models/test').length, 1)
  assert.equal(testButton().props.disabled, false)
  assert.equal(app.findAll(node => node.props['aria-busy'] === true).length, 0)
  if (mode === 'batch') assert.match(app.text(app.render(false)), /已停止 · 已测试/)
  app.render(); app.render()
  if (mode === 'batch') assert.match(app.text(app.render()), /已停止 · 已测试/, 'the deferred effect cannot revive the old batch')
  assert.equal(app.findAll(node => node.props.className?.startsWith('dcad-model-feedback')).length, 0)
  app.postResponses.set('/models/test', body => ({ ok: true, elapsedMs: 1 }))
  await testButton().props.onClick()
  app.render()
  assert.match(app.text(app.render()), /✓ 可用（0\.00s）/, 'a fresh run works after the interrupted configuration')
})


test.each([0, 0.125, null, undefined, -1, '0'])('availability summaries show only status and seconds: %s', async (credit) => {
  const { app, testButton } = await modelContextHarness()
  app.postResponses.set('/models/test', { ok: true, elapsedMs: 2420, credit })
  await testButton().props.onClick()
  app.render()
  const summary = app.one(node => node.props.className?.startsWith('dcad-model-feedback'))
  assert.equal(app.text(summary), '✓ 可用（2.42s）')
  assert.equal(app.writes.length, 1)
  const page = app.one(node => node.props.className === 'dcad-page dcad-model-page')
  assert.doesNotMatch(app.text(page), /上游网关/)
})

async function startAccountMutation(app: ReturnType<typeof harness>, action: string, response: unknown) {
  const button = (name: string) => app.one(node => node.type === 'button' && app.text(node) === name)
  if (action === 'add') {
    app.one(node => node.type === 'input' && node.props['aria-label'] === 'Access Key ID').props.onChange({ target: { value: 'OFFLINE_NEW_AK' } })
    app.one(node => node.type === 'input' && node.props['aria-label'] === 'Secret Access Key').props.onChange({ target: { value: 'OFFLINE_NEW_SK' } })
    app.render()
    app.postResponses.set('/accounts/add', response)
    app.one(node => node.type === 'form' && node.props.className === 'dcad-form').props.onSubmit({ preventDefault() {} })
  } else if (action === 'import') {
    app.postResponses.set('/accounts/preview', { ok: true, total: 1, accounts: [{ index: 0, akMasked: 'OFF…AK' }] })
    app.one(node => node.type === 'input' && node.props.type === 'file').props.onChange({ target: { value: 'accounts.csv', files: [{ text: async () => 'OFFLINE_NEW_AK,OFFLINE_NEW_SK' }] } })
    await new Promise(setImmediate); app.render()
    app.postResponses.set('/accounts/import', response)
    button('导入 1 个').props.onClick()
  } else {
    app.postResponses.set('/accounts/remove', response)
    const row = app.one(node => node.props.key === 'primary' && node.props.className?.startsWith('dcad-pool-row'))
    app.one(node => node.type === 'button' && app.text(node) === '移除', row).props.onClick()
  }
  await new Promise(setImmediate)
}

test.each(['add', 'import', 'remove'])('%s announces changed accounts before the settings reload, even when that reload fails', async (action) => {
  const { app } = await routingHarness()
  let reads = 0
  app.exposed.module.__credits.onCreditsChanged(() => { reads += 1 })
  await startAccountMutation(app, action, { ok: true, added: 1, updated: 0, skipped: 0 })
  assert.equal(reads, 1, 'existing composer readers must refresh as soon as the account mutation succeeds')
  assert.deepEqual(app.pending.map(request => request.path).sort(), ['/account', '/accounts', '/models', '/status'])
  for (const path of ['/account', '/accounts', '/models', '/status']) await app.fail(path)
  assert.equal(reads, 1, 'failed settings reads neither suppress nor repeat the account-change notification')
  app.unmount()
})

test.each(['add', 'import', 'remove'])('a rejected %s keeps composer readers unchanged and exposes the failure', async (action) => {
  const { app } = await routingHarness()
  let reads = 0
  app.exposed.module.__credits.onCreditsChanged(() => { reads += 1 })
  await startAccountMutation(app, action, { ok: false, error: 'ACCOUNT_MUTATION_REJECTED' })
  app.render()
  assert.equal(reads, 0)
  assert.equal(app.pending.length, 0, 'failed writes start no account reload')
  assert.match(app.text(app.render()), /ACCOUNT_MUTATION_REJECTED/)
  app.unmount()
})

test('a composer account switch notifies other readers once without duplicating its own reads', async () => {
  const app = harness('composer', { useProjection: () => ({ next: { provider: 'codearts-dock' } }) })
  await app.settle('/account', { ok: true, accountId: 'primary', creditIdentity: 'primary-key', credit: { remain: 20 } })
  await app.settle('/accounts', { ok: true, accounts: [
    { id: 'primary', label: 'Primary', active: true },
    { id: 'backup', label: 'Backup', active: false },
  ] })
  app.one(node => node.props['aria-haspopup'] === 'dialog').props.onClick(); app.render()
  let otherReads = 0
  app.exposed.module.__credits.onCreditsChanged(() => { otherReads += 1 })
  app.postResponses.set('/accounts/activate', { ok: false, error: 'switch rejected' })
  app.one(node => node.props['aria-label'] === '切换到 Backup').props.onClick()
  await new Promise(setImmediate); app.render()
  assert.equal(otherReads, 0, 'a rejected switch changes no account')
  assert.equal(app.pending.length, 0)
  app.postResponses.set('/accounts/activate', { ok: true })
  app.one(node => node.props['aria-label'] === '切换到 Backup').props.onClick()
  await new Promise(setImmediate); app.render()
  assert.equal(otherReads, 1)
  assert.deepEqual(app.pending.map(request => request.path).sort(), ['/account', '/accounts'], 'the switching composer keeps only its own awaited refresh')
  await app.fail('/account'); await app.fail('/accounts')
  assert.equal(otherReads, 1, 'another reader is notified even if this composer cannot reload')
  assert.doesNotMatch(app.text(app.one(node => node.props['aria-haspopup'] === 'dialog')), /20/)
  app.unmount()
})
