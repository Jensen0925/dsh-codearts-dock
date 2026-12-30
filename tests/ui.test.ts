/** Offline interactions for the actual client components; no browser, network, or credentials. */
import assert from 'node:assert/strict'
import { test, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const packageVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
type TestNode = { type: any; props: Record<string, any> }
type RequestOptions = { method?: string; body?: string; headers?: Record<string, string>; signal?: AbortSignal; mode?: string; redirect?: string; credentials?: string; cache?: string }
type PendingRequest = {
  path: string
  options: RequestOptions
  resolve(body: unknown): void
  reject(reason?: unknown): void
}
type Write = { path: string; body: any }
type PostedRequest = { path: string; options: RequestOptions }
type Download = { name: string; blob: Blob | undefined }
function latest<T>(items: T[]): T {
  const item = items.at(-1)
  assert.ok(item, 'expected at least one recorded item')
  return item
}
const initialModels = {
  ok: true, source: 'cache', selectionRevision: 'rev-1', catalogRevision: 'roster-1', enabledIds: null, refreshedAt: 1,
  models: [
    { id: 'reasoner', name: 'Reasoner', strengths: ['high', 'max'], defaultStrength: 'max', allowOff: false, supportsImages: true, overrides: { images: true, allowOff: false, defaultStrength: 'max' }, ratio: '0.7x' },
    { id: 'coder', name: 'Coder', strengths: [], supportsImages: false, overrides: null, ratio: '1x' },
  ],
}

function harness(surface = 'settings', rootProps = {}, host: {
  modelDirectories?: any
  localStorage?: Pick<Storage, 'getItem' | 'setItem'>
  get?: (name: string) => any
  sections?: () => unknown[]
  panels?: () => unknown[]
  baseURI?: string
} = {}) {
  const postResponses = new Map<string, unknown>()
  const confirmations: string[] = []
  const backgroundCredits: (Write & { signal?: AbortSignal })[] = []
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
  const windowListeners = new Map<string, Set<(event: any) => void>>()
  let renderComposerAlongsideSettings = false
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
    useMemo: (create, deps) => {
      const [instance, index] = state()
      const previous = instance.hooks[index]
      if (!previous || deps.some((dep, i) => !Object.is(dep, previous.deps[i]))) {
        instance.hooks[index] = { value: create(), deps }
      }
      return instance.hooks[index].value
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
      baseURI: host.baseURI,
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
    fetch: async (url: string, options: RequestOptions = {}) => {
      const path = url.replace('/plugins/dsh-codearts-dock', '')
      if (options.method === 'POST') {
        const body = JSON.parse(options.body ?? '{}')
        if (path === '/officeace/credits' && body.background === true) backgroundCredits.push({ path, body, signal: options.signal })
        else {
          writes.push({ path, body })
          posted.push({ path, options })
        }
        const reply = postResponses.get(path)
        const result = await (typeof reply === 'function' ? reply(body) : reply ?? { ok: true, enabled: 1 })
        if (result instanceof Response) return result
        return { ok: true, text: async () => JSON.stringify(result) }
      }
      return new Promise((resolve, reject) => {
        pending.push({ path, options, resolve: body => resolve(body instanceof Response ? body : { ok: true, text: async () => JSON.stringify(body) }), reject })
      })
    },
    window: { localStorage: host.localStorage,
      addEventListener: (type: string, listener: (event: any) => void) => {
        const listeners = windowListeners.get(type) ?? new Set<(event: any) => void>()
        listeners.add(listener)
        windowListeners.set(type, listeners)
      },
      removeEventListener: (type: string, listener: (event: any) => void) => windowListeners.get(type)?.delete(listener),
      location: { get protocol() { return controls.hostProtocol }, get hostname() { return controls.hostName ?? '' } }, open: (url: string, target?: string, features?: string) => {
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
        get: host.get,
        modelDirectories: host.modelDirectories,
        inject: (dependencies, callback) => {
          assert.deepEqual(Array.from(dependencies), ['modelDirectories'])
          return callback(ctx)
        },
        slots: {
          entries: name => name === 'settings.section' ? host.sections?.() ?? [] : name === 'main' ? host.panels?.() ?? [] : [],
          inject: (name, fn) => name === 'settings.models.provider-card' && surface !== 'provider-card' ? undefined : fn(),
          register: (seat, component) => {
            if (seat.name === 'settings.section') SettingsPage = component
            if (seat.name === 'settings.models.provider-card') {
              assert.equal(seat.key, 'dsh-codearts-dock')
              assert.equal(exposed.providerCard, undefined, 'only one card per settings namespace')
              exposed.providerCard = component
            }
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
    const component = surface === 'settings' ? SettingsPage : surface === 'provider-card' ? exposed.providerCard
      : surface === 'model-label' ? exposed.module.__modelPromoLabel : ComposerChip
    if (renderComposerAlongsideSettings) {
      const settingsTree = resolve(React.createElement(SettingsPage, rootProps), 'root')
      const composerTree = resolve(React.createElement(ComposerChip, rootProps), 'composer-root')
      currentTree = { type: React.Fragment, props: { children: [settingsTree, composerTree] } }
    } else currentTree = resolve(React.createElement(component, rootProps), 'root')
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
  exposed.showSettings = () => { surface = 'settings'; return render() }
  render()
  const unmount = () => { for (const instance of instances.values()) instance.hooks.forEach((hook) => hook?.cleanup?.()); instances.clear() }
  const mountComposer = () => { renderComposerAlongsideSettings = true; return render() }
  const dispatchStorage = (key: string | null) => {
    for (const listener of windowListeners.get('storage') ?? []) listener({ key, storageArea: host.localStorage })
  }
  const focus = () => { for (const listener of windowListeners.get('focus') ?? []) listener({}) }
  return { render, mountComposer, dispatchStorage, focus, findAll, one, text, settle, fail, pending, writes, posted, backgroundCredits, intervals, intervalDelays, copied, postResponses, confirmations, controls, downloads, exposed, popups, browserOpens, externalUrls, clearedIntervals, unmount, composerSeat }
}

function openModelEditor(app) {
  app.one(node => node.props.role === 'tab' && node.props.id.endsWith('-tab-models')).props.onClick()
  app.render()
}

function fixtureResponse(responses, path) {
  if (path === '/models?view=summary' && !(path in responses)) {
    const { ok, source, loading, providerEnabled, error, refreshedAt, models, enabledIds } = responses['/models']
    const enabled = models.filter(model => !enabledIds || enabledIds.includes(model.id))
    const compatible = enabled.filter(model => (model.context ?? Infinity) >= (model.minContextWindow ?? 131072))
    return { ok, source, loading, providerEnabled, error, refreshedAt,
      counts: { total: models.length, enabled: enabled.length, compatible: compatible.length } }
  }
  assert.ok(path in responses, `Unexpected request ${path}`)
  return responses[path]
}

async function flushSettings(instance, responses) {
  await new Promise(setImmediate)
  let turns = 0
  while (instance.pending.length && turns++ < 20) {
    const path = instance.pending[0].path
    await instance.settle(path, fixtureResponse(responses, path))
  }
  assert.equal(instance.pending.length, 0)
  instance.render()
}

const officeEmpty = { ok: true, hostAvailable: false, activeId: null, accounts: [], models: [], autoSwitch: false }
const officeModel = { id: 'reasoner', name: 'Reasoner', context: 131072, compatible: true, enabled: true, supportsImages: false }
const officeGateway = { id: 'api-1', kind: 'gateway', label: 'A', baseUrl: 'https://gateway.example.test/v1', modelCount: 1, updatedAt: 1 }
const officeReady = { ...officeEmpty, activeId: officeGateway.id, accounts: [officeGateway], models: [officeModel] }

const officeHost = { ...officeGateway, id: 'officeace', kind: 'host', label: 'Harness · OfficeAce', baseUrl: '' }
const officeLinked = { ...officeReady, hostAvailable: true, activeId: officeHost.id, accounts: [officeHost] }
const officeNative = { ...officeGateway, id: 'native-1', kind: 'native', label: '果办 A', baseUrl: '' }
const officeSignedIn = { ...officeReady, activeId: officeNative.id, accounts: [officeNative] }
const officeLogin = {
  ok: true, opened: false, sessionId: 'office-session',
  loginUrl: 'https://auth.huaweicloud.com/authui/login.html?service=' +
    encodeURIComponent('https://auth.huaweicloud.com/authui/v1/oauth2/authorize?state=PRIVATE'),
}

function openOfficeSettings(host: Parameters<typeof harness>[2] = {}) {
  const app = harness('settings', {}, host)
  const panel = () => app.one(node => node.props.role === 'tabpanel' && !node.props.hidden)
  const tab = (id: string) => app.one(node => node.props.role === 'tab' && node.props.id.endsWith('-tab-' + id))
  const go = (id: string) => {
    tab(id).props.onClick()
    app.render()
    assert.equal(tab(id).props['aria-selected'], true)
    assert.equal(panel().props.id, tab(id).props['aria-controls'])
    assert.equal(panel().props['aria-labelledby'], tab(id).props.id)
  }
  const button = (text: string) => app.one(node => node.type === 'button' && app.text(node) === text,
    ['码道 CodeArts', '果办 OfficeAce'].includes(text) || !app.findAll(node => node.props.role === 'tabpanel').length ? undefined : panel())
  const input = (label: string) => app.one(node => node.type === 'input' && node.props['aria-label'] === label, panel())
  const click = async (text: string) => {
    const node = button(text)
    assert.ok(!node.props.disabled, text)
    await node.props.onClick()
    app.render()
  }
  const field = (label: string, value: string) => {
    input(label).props.onChange({ target: { value } })
    app.render()
  }
  const submit = async () => {
    await app.one(node => node.type === 'form' && node.props.className !== 'dcad-row', panel()).props.onSubmit({ preventDefault() {} })
    app.render()
  }
  assert.equal(app.pending.some(request => request.path.startsWith('/officeace/')), false)
  button('果办 OfficeAce').props.onClick()
  app.render()
  assert.ok(app.pending.filter(request => !request.path.startsWith('/officeace/')).every(request => request.options.signal?.aborted))
  assert.equal(button('果办 OfficeAce').props['aria-pressed'], true)
  return { ...app, button, input, click, field, submit, go, tab, panel }
}

test('OfficeAce and CodeArts keep the same accessible tab selected when switching providers', async () => {
  const app = openOfficeSettings()
  await app.settle('/officeace/status', officeReady)
  const tabs = app.findAll(node => node.props.role === 'tab')
  assert.deepEqual(tabs.map(app.text), ['账号1', '模型1', '活动记录', '诊断'])
  assert.deepEqual(tabs.map(node => node.props.tabIndex), [0, -1, -1, -1])
  assert.equal(app.findAll(node => node.props.role === 'tabpanel').length, 4)
  assert.equal(app.panel().props.id, app.tab('account').props['aria-controls'])
  assert.match(app.text(app.panel()), /编辑账号/)
  assert.doesNotMatch(app.text(app.panel()), /Reasoner|测试模型/)
  const preventDefault = vi.fn()
  app.tab('account').props.onKeyDown({ key: 'ArrowRight', preventDefault })
  app.render()
  assert.equal(preventDefault.mock.calls.length, 1)
  assert.equal(app.tab('models').props.tabIndex, 0)
  assert.match(app.text(app.panel()), /Reasoner/)
  assert.doesNotMatch(app.text(app.panel()), /编辑账号|登录果办/)
  assert.equal(app.pending.some(req => req.path === '/officeace/activities'), false)
  await app.click('码道 CodeArts')
  assert.equal(app.tab('models').props['aria-selected'], true)
  app.go('activity')
  assert.equal(latest(app.pending).path, '/activities')
  await app.click('果办 OfficeAce')
  assert.ok(app.pending.filter(req => !req.path.startsWith('/officeace/')).every(req => req.options.signal?.aborted))
  await app.settle('/officeace/status', officeReady)
  assert.equal(app.tab('activity').props['aria-selected'], true)
  const request = latest(app.pending)
  assert.equal(request.path, '/officeace/activities')
  await app.click('码道 CodeArts')
  assert.equal(request.options.signal?.aborted, true)
  assert.equal(app.tab('activity').props['aria-selected'], true)
  await app.settle(request.path, { ok: true, records: [{ id: 'late', action: 'account.add', at: 1, status: 'success', details: {} }] })
  assert.doesNotMatch(app.text(app.panel()), /添加账号/)
  app.unmount()
})

test('OfficeAce empty models lead back to account setup without starting an authorization', async () => {
  const app = openOfficeSettings()
  await app.settle('/officeace/status', officeEmpty)
  app.go('models')
  assert.doesNotMatch(app.text(app.panel()), /码道账号|测试模型/)
  assert.match(app.text(app.panel()), /模型目录.*请先在「账号」页登录果办或添加连接/)
  assert.equal(app.input('搜索模型名称或 ID').props.disabled, true)
  for (const name of ['测试启用模型', '重读模型目录', '保存模型配置', '放弃修改']) {
    assert.equal(app.button(name).props.disabled, true)
  }
  await app.click('管理账号')
  assert.equal(app.tab('account').props['aria-selected'], true)
  assert.equal(app.button('打开浏览器授权').props.disabled, false)
  assert.equal(app.writes.length, 0)
  app.unmount()
})

test('OfficeAce and CodeArts share activity filters, diagnostic readings, recovery actions and details', async () => {
  const office = openOfficeSettings()
  const code = harness()
  const codePanel = () => code.one(node => node.props.role === 'tabpanel' && !node.props.hidden)
  const history = { ok: true, records: [{ id: 'issue', at: 1234, category: 'models', action: 'models.request', status: 'error',
    details: { reason: 'network', phase: 'partial' } }] }
  const status = { ok: true, credential: { configured: true, source: 'file' }, catalog: { source: 'cache', models: 1, refreshedAt: 1 } }
  await flushSettings(code, { '/status': status, '/models': { ...initialModels, models: initialModels.models.slice(0, 1) },
    '/account': { ok: true, source: 'file', accountId: 'current', credit: { remain: 12 } },
    '/accounts': { ok: true, activeId: 'current', accounts: [{ id: 'current', active: true, label: officeNative.label }] } })
  await office.settle('/officeace/status', officeSignedIn)
  code.one(node => node.props.role === 'tab' && node.props.id.endsWith('-tab-activity')).props.onClick()
  code.render()
  office.go('activity')
  await code.settle('/activities', history)
  await office.settle('/officeace/activities', history)
  const structure = (app, panel) => app.findAll(node => typeof node.type === 'string', panel)
    .map(node => [node.type, node.props.className, node.props.role, node.props.d, node.props['data-tone'], node.props.disabled,
      ['button', 'summary'].includes(node.type) ? app.text(node) : null])
  assert.deepEqual(structure(office, office.panel()), structure(code, codePanel()))
  assert.equal(office.text(office.panel()), code.text(codePanel()))
  for (const [app, panel] of [[office, office.panel], [code, codePanel]] as const) {
    app.findAll(node => node.type === 'select', panel())[1].props.onChange({ target: { value: 'issues' } })
    app.render()
    app.controls.confirmAnswer = false
    await app.one(node => node.type === 'button' && app.text(node) === '清空记录', panel()).props.onClick()
  }
  assert.equal(latest(office.confirmations).replace('果办 OfficeAce', '码道 CodeArts'), latest(code.confirmations))
  assert.equal(office.text(office.panel()), code.text(codePanel()))
  code.one(node => node.type === 'button' && code.text(node) === '查看诊断', codePanel()).props.onClick()
  code.render()
  await office.click('查看诊断')
  await code.settle('/status', status)
  await office.settle('/officeace/status', officeSignedIn)
  assert.equal(office.writes.length, 0)
  office.postResponses.set('/officeace/credits', { ok: true, credits: 12 })
  await office.click('刷新积分')
  assert.doesNotMatch(office.text(office.panel()), /当前账号积分待查询/)
  for (const selector of ['dcad-diagnostic-summary', 'dcad-diag-history', 'dcad-diag-files']) {
    const group = (app, panel) => app.one(node => node.props.className?.split(' ').includes(selector), panel)
    const left = group(office, office.panel())
    const right = group(code, codePanel())
    // Only CodeArts returns registration schema metadata.
    if (selector === 'dcad-diag-files') {
      const details = (app, node) => app.findAll(child => child.type === 'summary', node).map(app.text)
      assert.deepEqual(details(office, left), details(code, right))
      const fields = (app, node) => app.findAll(child => child.props.className === 'dcad-diag-label', node).map(app.text)
      assert.deepEqual(fields(office, left), fields(code, right).filter(label => !label.startsWith('Config schema')))
    } else {
      assert.deepEqual(structure(office, left), structure(code, right))
      assert.equal(office.text(left), code.text(right))
    }
  }
  assert.deepEqual(office.writes, [{ path: '/officeace/credits', body: { id: officeNative.id } }])
  assert.deepEqual(code.writes, [])
  office.unmount()
  code.unmount()
})

test('OfficeAce activity opens its own redacted diagnostics and clears only OfficeAce records', async () => {
  const app = openOfficeSettings()
  const account = { ...officeGateway, id: 'PRIVATE_ID', label: 'PRIVATE_LABEL' }
  const status = { ...officeReady, activeId: account.id, accounts: [account], lastError: 'PRIVATE_ERROR',
    models: [{ ...officeModel, name: 'PRIVATE_MODEL', id: 'PRIVATE_MODEL_ID' }] }
  const history = { ok: true, records: [{ id: 'PRIVATE_RECORD', at: app.controls.now, category: 'models', action: 'models.request',
    status: 'error', details: { reason: 'network', phase: 'partial', message: 'PRIVATE_MESSAGE' } }] }
  await app.settle('/officeace/status', status)
  app.go('activity')
  await app.settle('/officeace/activities', history)
  assert.match(app.text(app.panel()), /模型调用异常.*网络异常.*已收到部分输出/)
  assert.doesNotMatch(app.text(app.panel()), /PRIVATE/)
  await app.click('查看诊断')
  assert.equal(app.tab('diagnostics').props['aria-selected'], true)
  await app.settle('/officeace/status', status)
  assert.match(app.text(app.panel()), /所选活动异常.*网络异常/)
  const details = app.one(node => node.props.className?.includes('dcad-diag-files'), app.panel())
  assert.doesNotMatch(app.text(details), /PRIVATE|gateway\.example\.test/i)
  await app.click('复制脱敏诊断信息')
  const report = latest(app.copied)
  assert.equal(JSON.parse(report).provider, 'officeace-dock')
  assert.equal(JSON.parse(report).selectedActivity.reason, 'network')
  assert.doesNotMatch(report, /PRIVATE|gateway\.example\.test|codearts-dock/i)
  assert.equal(app.writes.length, 0, 'diagnostics must not send a test message')
  app.go('activity')
  await app.settle('/officeace/activities', history)
  app.controls.confirmAnswer = false
  await app.click('清空记录')
  assert.match(latest(app.confirmations), /果办/)
  assert.equal(app.writes.length, 0)
  app.controls.confirmAnswer = true
  await app.click('清空记录')
  assert.deepEqual(app.writes, [{ path: '/officeace/activities/clear', body: {} }])
  assert.match(app.text(app.panel()), /暂无活动记录/)
  assert.ok(app.pending.every(req => req.options.signal?.aborted || req.path.startsWith('/officeace/')))
  app.unmount()
})

test('OfficeAce diagnostics point disabled models to the catalog instead of sign-in', async () => {
  const app = openOfficeSettings()
  const lastFailure = { at: app.controls.now, action: 'models.request', reason: 'model_disabled', phase: 'before_output' }
  await app.settle('/officeace/status', officeSignedIn)
  app.go('diagnostics')
  await app.settle('/officeace/status', { ...officeSignedIn, lastFailure })
  assert.match(app.text(app.panel()), /模型服务未启用.*重读模型目录.*其他可用模型/)
  await app.click('复制脱敏诊断信息')
  assert.equal(JSON.parse(latest(app.copied)).lastFailure.reason, 'model_disabled')
  app.unmount()
})

test('OfficeAce diagnostic actions refresh only the current native account and never call a model', async () => {
  const app = openOfficeSettings()
  await app.settle('/officeace/status', officeSignedIn)
  app.go('diagnostics')
  await app.settle('/officeace/status', officeSignedIn)
  assert.equal(app.writes.length, 0)
  const rows = () => app.findAll(node => node.props.className === 'dcad-reading', app.panel())
  assert.equal(rows().length, 3)
  assert.match(app.text(rows()[1]), /凭证已配置.*果办 A/)
  assert.equal(app.one(node => node.type === 'button', rows()[0]), app.button('刷新积分'))
  assert.equal(app.one(node => node.type === 'button', rows()[2]), app.button('重新同步目录'))
  app.postResponses.set('/officeace/credits', { ok: true, credits: 12.34 })
  await app.click('刷新积分')
  assert.deepEqual(app.writes, [{ path: '/officeace/credits', body: { id: officeNative.id } }])
  assert.match(app.text(app.panel()), /已刷新积分.*12\.34/)
  await app.click('复制脱敏诊断信息')
  assert.doesNotMatch(latest(app.copied), /果办 A|native-1|12\.34/)
  app.postResponses.set('/officeace/credits', { ok: false, error: 'PRIVATE_CREDIT' })
  await app.click('刷新积分')
  assert.match(app.text(app.panel()), /积分暂时无法读取/)
  assert.doesNotMatch(app.text(app.panel()), /PRIVATE_CREDIT|12\.34/)
  app.postResponses.set('/officeace/refresh', { ok: false, error: 'PRIVATE_SYNC' })
  await app.click('重新同步目录')
  assert.match(app.text(app.panel()), /刷新失败/)
  assert.doesNotMatch(app.text(app.panel()), /PRIVATE_SYNC|模型目录已同步/)
  const models = [officeModel, { ...officeModel, id: 'second', name: 'Second' }]
  app.postResponses.set('/officeace/refresh', { ...officeSignedIn, models })
  await app.click('重新同步目录')
  assert.deepEqual(latest(app.writes), { path: '/officeace/refresh', body: { id: officeNative.id, updatedAt: officeNative.updatedAt } })
  assert.match(app.text(app.panel()), /模型目录已同步.*2 个模型.*聊天可选 2 个/)
  assert.equal(app.text(app.tab('models')), '模型2')
  assert.ok(app.writes.every(write => ['/officeace/refresh', '/officeace/credits'].includes(write.path)))
  await app.click('管理账号')
  assert.equal(app.tab('account').props['aria-selected'], true)
  app.unmount()
})

test('OfficeAce diagnostics mark failed status reads as stale and recover without sending a model request', async () => {
  const app = openOfficeSettings()
  await app.settle('/officeace/status', officeReady)
  app.go('diagnostics')
  await app.fail('/officeace/status')
  assert.match(app.text(app.panel()), /无法确认当前连接和目录状态/)
  assert.doesNotMatch(app.text(app.panel()), /已刷新状态|重新同步目录|刷新积分/)
  await app.click('复制脱敏诊断信息')
  assert.equal(JSON.parse(latest(app.copied)).statusStale, true)
  const reload = app.click('刷新状态')
  await app.settle('/officeace/status', { ...officeLinked, hostAvailable: false })
  await reload
  assert.match(app.text(app.panel()), /已刷新状态.*原 Harness 果办提供方不可用.*聊天可选 0 个/)
  assert.doesNotMatch(app.text(app.panel()), /重新同步目录|刷新积分/)
  await app.click('复制脱敏诊断信息')
  const report = JSON.parse(latest(app.copied))
  assert.equal(report.statusStale, false)
  assert.equal(report.account.hostMissing, true)
  assert.equal(report.catalog.available, 0)
  await app.click('管理模型')
  assert.equal(app.tab('models').props['aria-selected'], true)
  assert.equal(app.button('测试模型').props.disabled, true)
  assert.equal(app.writes.length, 0)
  app.unmount()
})

test('OfficeAce activity remains accessible without a status snapshot and diagnostics sanitize persisted history', async () => {
  const app = openOfficeSettings()
  await app.fail('/officeace/status')
  app.go('activity')
  await app.settle('/officeace/activities', { ok: true, records: [] })
  assert.match(app.text(app.panel()), /暂无活动记录/)
  app.go('diagnostics')
  const lastFailure = { action: 'models.test', at: app.controls.now, reason: 'network', phase: 'PRIVATE_PHASE', name: 'PRIVATE_NAME' }
  await app.settle('/officeace/status', { ...officeReady, lastFailure })
  assert.match(app.text(app.panel()), /最近一次异常.*网络异常.*测试模型/)
  await app.click('复制脱敏诊断信息')
  const report = JSON.parse(latest(app.copied))
  assert.deepEqual(report.lastFailure, { at: app.controls.now, action: 'models.test', reason: 'network', phase: null })
  assert.doesNotMatch(latest(app.copied), /PRIVATE/)
  app.unmount()
})

test('OfficeAce and CodeArts share first-run sign-in and secret controls with provider-specific fields', async () => {
  const app = openOfficeSettings()
  await app.settle('/officeace/status', officeEmpty)
  const entry = () => app.one(node => node.props.id === 'dcad-add-account', app.panel())
  const layout = () => app.findAll(node => typeof node.type === 'string', entry())
    .map(node => [node.type, node.props.className, node.props.role, node.props['aria-pressed'], node.props['aria-describedby']])
  const browser = () => app.one(node => node.props.className === 'dcad-auth-pending', entry())
  const checkSecret = async (method: string, label: string) => {
    await app.click(method)
    assert.equal(app.button(method).props['aria-pressed'], true)
    assert.equal(app.input(label).props.type, 'password')
    assert.equal(app.button('显示').props['aria-controls'], app.input(label).props.id)
    await app.click('显示')
    assert.equal(app.input(label).props.type, 'text')
    assert.equal(app.button('隐藏').props['aria-pressed'], true)
    await app.click('浏览器授权')
    await app.click(method)
    assert.equal(app.input(label).props.type, 'password', 'reopening the credential method masks the secret again')
  }
  assert.equal(entry().props.open, true)
  assert.match(app.text(browser()), /单独授权果办.*非官方插件.*打开浏览器授权.*添加其他账号.*打开华为云登录页/)
  const signIn = app.one(node => node.type === 'a', browser())
  assert.equal(signIn.props.target, '_blank')
  assert.equal(signIn.props.rel, 'noopener noreferrer')
  assert.equal(app.button('打开浏览器授权').props['aria-describedby'], 'dcad-auth-switch-hint')
  const office = layout()
  await checkSecret('添加兼容网关', 'API Key')
  assert.equal(app.findAll(node => node.type === 'input' && node.props['aria-label'] === 'Access Key ID', entry()).length, 0)
  await app.click('码道 CodeArts')
  await flushSettings(app, { '/status': { ok: true }, '/accounts': { ok: true, accounts: [] },
    '/account': { ok: false }, '/models': { source: 'gateway', models: [] } })
  assert.equal(entry().props.open, true)
  assert.deepEqual(layout(), office)
  assert.equal(app.one(node => node.type === 'a', browser()).props.href, signIn.props.href)
  await checkSecret('AK / SK', 'Secret Access Key')
  assert.ok(app.input('Access Key ID'))
  assert.equal(app.findAll(node => node.type === 'input' && node.props['aria-label'] === 'API Key', entry()).length, 0)
  assert.equal(app.writes.length, 0)
  app.unmount()
})

test('OfficeAce native accounts omit extra guidance while preserving the shared account layout and actions', async () => {
  const app = openOfficeSettings()
  await app.settle('/officeace/status', { ...officeSignedIn, accounts: [officeGateway, officeNative] })
  const pool = () => app.one(node => node.props.className === 'dcad-pool', app.panel())
  const poolSections = () => pool().props.children.filter(Boolean).map(node => node.props.id ?? node.props.className)
  const tabs = () => app.findAll(node => node.props.role === 'tab').map(node =>
    [app.text(node), node.props['aria-selected'], node.props.tabIndex])
  const officeTabs = tabs()
  assert.deepEqual(poolSections(), [
    'dcad-pool-card-head', 'dcad-credit-alerts', 'dcad-pool-toolbar', 'dcad-pool-table',
  ])
  assert.doesNotMatch(app.text(pool()), /新请求首选|切换规则|所有对话共享首选账号|积分与签到|操作范围|仅当前账号/)
  const gatewaySwitch = app.one(node => node.props.role === 'switch' && node.props['aria-label'] === '账号池自动切换', pool())
  assert.match(gatewaySwitch.props.title, /仅适用于兼容网关账号/)
  assert.equal(gatewaySwitch.props['aria-describedby'], undefined)
  const checkinSwitch = () => app.findAll(node => node.props.role === 'switch' && node.props['aria-label'] === '每天自动签到', pool())
  assert.equal(checkinSwitch().length, 0)
  const toolbar = () => app.one(node => node.props.className === 'dcad-pool-toolbar', pool())
  const toolbarButtons = () => app.findAll(node => node.type === 'button', toolbar()).map(node => app.text(node))
  assert.deepEqual(toolbarButtons(), ['手动签到', '测试连接'])
  const rows = () => app.findAll(node => node.props.className?.startsWith('dcad-pool-row'), pool())
  const rowColumns = () => rows().map(row => row.props.children.filter(Boolean).map(node => node.props.className.split(' ')[0]))
  const columns = rowColumns()
  assert.deepEqual(rows().map(row => row.props.key), [officeNative.id, officeGateway.id])
  assert.deepEqual(columns[0], [
    'dcad-pool-col-account', 'dcad-pool-probe', 'dcad-pool-credits-row', 'dcad-pool-probe-cell', 'dcad-pool-col-actions',
  ])
  const actions = row => app.one(node => node.props.className === 'dcad-pool-col-actions', row)
  assert.deepEqual(rows().map(row => app.findAll(node => node.type === 'button', actions(row)).map(node => app.text(node))), [
    ['切换', '移除'], ['编辑账号', '切换', '移除'],
  ])
  const switchDisabled = () => rows().map(row => app.one(node => node.type === 'button' && app.text(node) === '切换', row).props.disabled)
  assert.deepEqual(switchDisabled(), [true, false])
  const add = () => app.one(node => node.props.id === 'dcad-add-account', app.panel())
  const toggleAccountEntry = async () => {
    assert.equal(add().props.open, false)
    assert.equal(app.button('添加账号').props['aria-controls'], add().props.id)
    await app.click('添加账号')
    assert.equal(add().props.open, true)
    assert.equal(app.button('添加账号').props['aria-expanded'], true)
  }
  await toggleAccountEntry()
  assert.equal(app.button('浏览器授权').props['aria-pressed'], true)
  await app.click('添加兼容网关')
  assert.equal(app.button('添加兼容网关').props['aria-pressed'], true)
  await app.click('浏览器授权')
  assert.equal(app.findAll(node => node.type === 'form' && node.props.className === 'dcad-form', app.panel()).length, 0)
  await app.click('添加账号')
  assert.equal(add().props.open, false)

  await app.click('码道 CodeArts')
  await flushSettings(app, {
    '/status': { ok: true, settings: { dailyCheckinEnabled: false } },
    '/models': { ...initialModels, models: initialModels.models.slice(0, 1) },
    '/account': { ok: true, source: 'file', accountId: 'primary', credit: { remain: 12 } },
    '/accounts': { ok: true, activeId: 'primary', accounts: [
      { id: 'primary', label: '主账号', active: true },
      { id: 'backup', label: '备用账号', active: false },
    ] },
  })
  assert.deepEqual(tabs(), officeTabs)
  assert.equal(app.panel().props.id, app.tab('account').props['aria-controls'])
  assert.deepEqual(poolSections(), [
    'dcad-pool-card-head', 'dcad-pool-routing-hint', 'dcad-pool-modebar', 'dcad-credit-alerts', 'dcad-pool-toolbar', 'dcad-pool-table',
  ])
  assert.deepEqual(rowColumns(), columns)
  assert.deepEqual(switchDisabled(), [true, false])
  assert.equal(checkinSwitch().length, 1)
  assert.equal(checkinSwitch()[0].props['aria-checked'], false)
  assert.deepEqual(toolbarButtons(), ['检查全部账号', '一键签到', '测试连接'])
  await toggleAccountEntry()
  assert.equal(app.button('浏览器授权').props['aria-pressed'], true)
  assert.equal(app.button('AK / SK').props['aria-pressed'], false)
  assert.equal(app.writes.length, 0)
  app.unmount()
})

test('OfficeAce tests only the current connection and never replaces the catalog or sends a model request', async () => {
  for (const status of [officeSignedIn, officeReady, officeLinked]) {
    const app = openOfficeSettings()
    await app.settle('/officeace/status', status)
    const { id, updatedAt } = status.accounts[0]
    app.postResponses.set('/officeace/test', { ok: true, id, updatedAt, modelCount: 5, compatibleCount: 4 })
    const testConnection = app.click('测试连接')
    app.render()
    assert.equal(app.button('测试中…').props.disabled, true)
    await testConnection
    assert.match(app.text(app.panel()), /连接成功，已读取 5 个模型，其中 4 个兼容/)
    assert.equal(app.text(app.tab('models')), '模型1')
    assert.deepEqual(app.writes, [{ path: '/officeace/test', body: { id, updatedAt } }])
    app.postResponses.set('/officeace/test', { ok: true, id: 'another', updatedAt, modelCount: 1, compatibleCount: 1 })
    await app.click('测试连接')
    assert.doesNotMatch(app.text(app.panel()), /连接成功/)
    app.unmount()
  }
})

test('OfficeAce keeps switching progress, failure and confirmation on the selected row, and blocks disconnected hosts', async () => {
  const app = openOfficeSettings()
  const second = { ...officeNative, id: 'native-2', label: '果办 B' }
  const status = { ...officeSignedIn, accounts: [officeNative, officeHost, second],
    lastRequest: { source: 'native', accountId: second.id, at: app.controls.now } }
  await app.settle('/officeace/status', status)
  const row = account => app.one(node => node.props.key === account.id && node.props.className?.startsWith('dcad-pool-row'), app.panel())
  const toggle = account => app.one(node => node.type === 'button' && app.text(node) === '切换', row(account))
  assert.match(app.text(app.panel()), /全局最近请求 · 果办 B/)
  assert.doesNotMatch(app.text(app.panel()), /新请求首选|切换规则/)
  assert.equal(toggle(officeHost).props.disabled, true)
  assert.equal(app.button('断开连接').props.disabled, false)
  const path = '/officeace/accounts/activate'
  let finish: (body: any) => void
  app.postResponses.set(path, () => new Promise(resolve => { finish = resolve }))
  const switching = toggle(second).props.onClick()
  app.render()
  assert.equal(toggle(second).props['aria-busy'], true)
  assert.match(app.text(row(second)), /正在切换/)
  assert.doesNotMatch(app.text(row(officeNative)), /正在切换/)
  assert.equal(app.button('手动签到').props.disabled, true)
  finish!({ ok: false, error: '账号不可用' })
  await switching
  app.render()
  assert.match(app.text(row(second)), /切换到「果办 B」失败：账号不可用/)
  assert.equal(toggle(officeNative).props.disabled, true)
  assert.equal(toggle(second).props.disabled, false)
  app.postResponses.set(path, { ...status, activeId: second.id })
  await toggle(second).props.onClick()
  app.render()
  assert.match(app.text(row(second)), /已切换到「果办 B」/)
  assert.equal(toggle(second).props.disabled, true)
  assert.equal(toggle(officeNative).props.disabled, false)
  assert.doesNotMatch(app.text(row(officeNative)), /已切换到|账号不可用/)
  assert.deepEqual(app.writes, Array(2).fill({ path, body: { id: second.id, updatedAt: second.updatedAt } }))
  app.unmount()
})

test('OfficeAce shows low-credit alerts only for checked balances and keeps its threshold independent of CodeArts', async () => {
  const settings = new Map([['dsh-codearts-dock.lowCreditThreshold', '100']])
  const app = openOfficeSettings({ localStorage: {
    getItem: key => settings.get(key) ?? null, setItem: (key, value) => settings.set(key, value),
  } })
  await app.settle('/officeace/status', { ...officeSignedIn, refreshIntervalMs: 120000 })
  await new Promise(setImmediate)
  const alerts = () => app.one(node => node.props.className === 'dcad-credit-alerts', app.panel())
  assert.equal(app.input('提醒阈值（积分）').props.value, '0')
  app.field('提醒阈值（积分）', '50')
  app.one(node => node.type === 'form', alerts()).props.onSubmit({ preventDefault() {} })
  app.render()
  assert.equal(settings.get('dsh-codearts-dock.lowCreditThreshold'), '100')
  assert.equal(settings.get('dsh-codearts-dock.officeace.lowCreditThreshold'), '50')
  assert.doesNotMatch(app.text(alerts()), /账号余额偏低/)
  assert.deepEqual(app.writes, [])
  app.postResponses.set('/officeace/credits', { ok: true, credits: 41 })
  const poll = app.intervalDelays.findIndex((delay, i) => delay === 120000 && !app.clearedIntervals.includes(i + 1))
  assert.notEqual(poll, -1)
  app.intervals[poll]()
  await new Promise(setImmediate)
  app.render()
  assert.match(app.text(alerts()), /1 个账号余额偏低/)
  app.postResponses.set('/officeace/models/test', { ok: true, elapsedMs: 23 })
  app.go('models')
  await app.click('测试模型')
  app.postResponses.set('/officeace/credits', { ok: false, error: 'PRIVATE' })
  app.go('account')
  await new Promise(setImmediate)
  app.render()
  assert.doesNotMatch(app.text(alerts()), /账号余额偏低/)
  assert.doesNotMatch(app.text(app.panel()), /PRIVATE/)
  assert.match(app.text(app.panel()), /41上次结果/)
  app.unmount()
})

test('OfficeAce native and gateway accounts share the name dialog, keep the draft on failure and save without credentials', async () => {
  for (const status of [officeSignedIn, officeReady]) {
    const app = openOfficeSettings()
    await app.settle('/officeace/status', status)
    await app.click('修改名称')
    assert.equal(app.input('账号名称').props.value, status.accounts[0].label)
    app.field('账号名称', ' 新名称 ')
    const path = '/officeace/accounts/rename'
    app.postResponses.set(path, { ok: false, error: '名称不可用' })
    await app.submit()
    const dialog = app.one(node => node.type === 'dialog', app.panel())
    assert.match(app.text(dialog), /名称不可用/)
    assert.equal(app.findAll(node => node.props.role === 'alert', app.panel()).length, 1)
    assert.equal(app.input('账号名称').props.value, ' 新名称 ')
    app.postResponses.set(path, { ...status, accounts: [{ ...status.accounts[0], label: '新名称' }] })
    await app.submit()
    assert.deepEqual(latest(app.writes), { path, body: {
      id: status.activeId, updatedAt: status.accounts[0].updatedAt, previousLabel: status.accounts[0].label, label: '新名称',
    } })
    assert.equal(app.findAll(node => node.type === 'dialog').length, 0)
    assert.equal(app.text(app.one(node => node.props.className === 'dcad-pool-account-name', app.panel())), '新名称')
    assert.equal(app.text(app.one(node => node.props.className === 'dcad-pool-feedback', app.panel())), '账号名称已更新')
    app.unmount()
  }
})

test('OfficeAce keeps a conflicting rename draft visible until the user reviews and retries it', async () => {
  const app = openOfficeSettings()
  await app.settle('/officeace/status', officeReady)
  await app.click('修改名称')
  app.field('账号名称', '我的草稿')
  const path = '/officeace/accounts/rename'
  app.postResponses.set(path, Response.json({ ok: false }, { status: 409 }))
  const save = app.submit()
  await new Promise(setImmediate)
  const updated = { ...officeGateway, label: '另一窗口的名称', updatedAt: 2 }
  await app.settle('/officeace/status', { ...officeReady, accounts: [updated] })
  await save
  const dialog = app.one(node => node.type === 'dialog', app.panel())
  assert.equal(app.input('账号名称').props.value, '我的草稿')
  assert.match(app.text(dialog), /另一窗口的名称/)
  assert.match(app.text(app.one(node => node.props.role === 'alert', dialog)), /请核对后再操作/)
  assert.equal(app.writes.length, 1)

  app.postResponses.set(path, { ...officeReady, accounts: [{ ...updated, label: '我的草稿' }] })
  await app.submit()
  assert.deepEqual(latest(app.writes), { path, body: {
    id: updated.id, updatedAt: updated.updatedAt, previousLabel: updated.label, label: '我的草稿',
  } })
  assert.equal(app.findAll(node => node.type === 'dialog').length, 0)
  app.unmount()
})

test('OfficeAce links only an available Harness provider and disconnects without editing its credentials', async () => {
  const app = openOfficeSettings()
  await app.settle('/officeace/status', officeEmpty)
  assert.doesNotMatch(app.text(app.render()), /连接 Harness 已授权的果办/)
  assert.equal(app.button('打开浏览器授权').props.disabled, false)
  assert.match(app.text(app.render()), /非官方插件.*有权使用.*明文保存在宿主本机/)
  assert.doesNotMatch(app.text(app.render()), /插件管理|dsh-officeace|安装说明|没有加载果办登录服务/)
  const refreshed = app.click('刷新')
  await app.settle('/officeace/status', { ...officeEmpty, hostAvailable: true })
  await refreshed
  assert.doesNotMatch(app.text(app.render()), /Harness 果办积分/)
  const host = { ...officeGateway, id: 'host', kind: 'host', label: 'Harness · OfficeAce', baseUrl: '' }
  const linked = { ...officeReady, hostAvailable: true, activeId: host.id, accounts: [host] }
  app.postResponses.set('/officeace/accounts/connect', linked)
  await app.click('连接 Harness 已授权的果办')
  assert.deepEqual(app.writes, [{ path: '/officeace/accounts/connect', body: {} }])
  assert.match(app.text(app.render()), /授权、积分、签到和账号切换由原提供方管理/)
  assert.equal(app.findAll(node => node.props.role === 'switch' || node.type === 'form').length, 0)
  assert.doesNotMatch(app.text(app.render()), /修改名称|编辑账号|连接 Harness 已授权的果办/)
  app.go('models')
  assert.equal(app.input(officeModel.name).props.checked, true)
  app.postResponses.set('/officeace/refresh', linked)
  await app.click('重读模型目录')
  assert.deepEqual(latest(app.writes), { path: '/officeace/refresh', body: { id: host.id, updatedAt: host.updatedAt } })
  app.go('account')
  app.controls.confirmAnswer = false
  await app.click('断开连接')
  assert.match(latest(app.confirmations), /原提供方的账号和授权会保留/)
  assert.equal(app.writes.length, 2)
  app.controls.confirmAnswer = true
  app.postResponses.set('/officeace/accounts/remove', { ...officeEmpty, hostAvailable: true })
  await app.click('断开连接')
  assert.deepEqual(latest(app.writes), { path: '/officeace/accounts/remove', body: { id: host.id, updatedAt: host.updatedAt } })
  assert.equal(app.button('连接 Harness 已授权的果办').props.disabled, false)
  app.unmount()
})

test('OfficeAce signs in without any other provider, polls once at a time, and loads the new account automatically', async () => {
  const app = openOfficeSettings()
  app.controls.hostProtocol = 'dsh-app:'
  await app.settle('/officeace/status', officeEmpty)
  assert.equal(app.writes.length, 0)
  app.postResponses.set('/officeace/auth/start', officeLogin)
  const start = app.button('打开浏览器授权').props.onClick
  await Promise.all([start(), start()])
  app.render()
  assert.deepEqual(app.writes, [{ path: '/officeace/auth/start', body: {} }])
  assert.deepEqual(app.externalUrls, [officeLogin.loginUrl])
  assert.equal(app.browserOpens[0].features, 'noopener,noreferrer')
  const link = app.one(node => node.type === 'a' && app.text(node) === '重新打开授权页')
  assert.equal(link.props.href, officeLogin.loginUrl)
  assert.equal(link.props.rel, 'noopener noreferrer')
  assert.deepEqual(app.findAll(node => node.type === 'button', app.one(node => node.props.className === 'dcad-auth-pending', app.panel())).map(node => app.text(node)), ['取消授权'])
  assert.equal(app.button('添加兼容网关').props.disabled, true)
  assert.equal(latest(app.intervalDelays), 2000)
  const poll = latest(app.intervals)
  let finish: (body: any) => void
  app.postResponses.set('/officeace/auth/poll', new Promise(resolve => { finish = resolve }))
  const waiting = poll()
  await poll()
  assert.equal(app.writes.length, 2)
  assert.deepEqual(latest(app.writes), { path: '/officeace/auth/poll', body: { sessionId: officeLogin.sessionId } })
  finish!({ ok: true, stage: 'pending' })
  await waiting
  app.postResponses.set('/officeace/auth/poll', { ok: true, stage: 'complete' })
  await poll()
  await app.settle('/officeace/status', officeSignedIn)
  assert.match(app.text(app.panel()), /果办授权成功.*目录共 1 个模型.*1 个可在对话中选择.*果办 A/)
  assert.match(app.text(app.panel()), /回到对话，从模型选择器的「果办 OfficeAce」分组选择模型/)
  assert.equal(app.one(node => node.props.id === 'dcad-add-account', app.panel()).props.open, false)
  await app.click('管理模型')
  assert.equal(app.tab('models').props['aria-selected'], true)
  assert.match(app.text(app.panel()), /Reasoner/)
  assert.doesNotMatch(app.text(app.render()), /重新打开授权页|取消授权|PRIVATE|编辑账号|添加账号的 API Key/)
  assert.equal(app.findAll(node => node.props.role === 'switch').length, 0)
  assert.ok(app.clearedIntervals.includes(app.intervals.length))
  await poll()
  app.unmount()
  assert.deepEqual(app.writes.map(write => write.path), ['/officeace/auth/start', '/officeace/auth/poll', '/officeace/auth/poll'])
})

test('OfficeAce login always uses Dock and refuses unknown sign-in or nested authorization targets', async () => {
  const app = openOfficeSettings({ sections: () => [{ options: { id: 'officeace' } }] })
  app.controls.hostProtocol = 'dsh-app:'
  await app.settle('/officeace/status', officeLinked)
  await app.click('添加账号')
  for (const loginUrl of [
    officeLogin.loginUrl.replace('https:', 'http:'),
    officeLogin.loginUrl.replace('auth.huaweicloud.com', 'auth.huaweicloud.com.example.org'),
    officeLogin.loginUrl.replace('authui/login.html', 'authui/not-login.html'),
    officeLogin.loginUrl.replace('https%3A', 'http%3A'),
    officeLogin.loginUrl.replace('oauth2%2Fauthorize', 'unauthorized'),
    officeLogin.loginUrl + '&service=https%3A%2F%2Fexample.org',
    'https://auth.huaweicloud.com/authui/login.html?service=https://example.org/authui/v1/oauth2/authorize',
  ]) {
    app.postResponses.set('/officeace/auth/start', { ...officeLogin, loginUrl })
    await app.click('打开浏览器授权')
    assert.match(app.text(app.render()), /浏览器授权失败/)
    assert.doesNotMatch(app.text(app.render()), /PRIVATE|重新打开授权页/)
    assert.deepEqual(latest(app.writes), { path: '/officeace/auth/cancel', body: { sessionId: officeLogin.sessionId } })
  }
  assert.equal(app.browserOpens.length, 0)
  assert.ok(app.writes.every(write => write.path.startsWith('/officeace/auth/')))
  app.unmount()
})

test('OfficeAce starts authorization through Add an account and supports cancellation, timeout and removal', async () => {
  const app = openOfficeSettings()
  app.controls.popupBlocked = true
  await app.settle('/officeace/status', officeSignedIn)
  app.postResponses.set('/officeace/auth/start', officeLogin)
  await app.click('添加账号')
  await app.click('打开浏览器授权')
  assert.deepEqual(latest(app.writes), { path: '/officeace/auth/start', body: {} })
  assert.match(app.text(app.render()), /浏览器未自动打开.*重新打开授权页/)
  await app.click('取消授权')
  assert.deepEqual(latest(app.writes), { path: '/officeace/auth/cancel', body: { sessionId: officeLogin.sessionId } })
  assert.match(app.text(app.render()), /已取消本次授权/)
  assert.doesNotMatch(app.text(app.render()), /重新打开授权页/)
  const cancelledPoll = latest(app.intervals)
  await app.click('打开浏览器授权')
  await cancelledPoll()
  assert.equal(latest(app.writes).path, '/officeace/auth/start')
  app.controls.now += 600001
  await latest(app.intervals)()
  assert.match(app.text(app.render()), /授权已超时/)
  assert.equal(latest(app.writes).path, '/officeace/auth/cancel')
  app.postResponses.set('/officeace/accounts/remove', officeEmpty)
  await app.click('移除')
  assert.match(latest(app.confirmations), /「果办 A」.*删除本机保存的果办授权信息/)
  assert.deepEqual(latest(app.writes), { path: '/officeace/accounts/remove', body: { id: officeNative.id, updatedAt: officeNative.updatedAt } })
  app.unmount()
})

test('OfficeAce switching channels cleans up late starts and pending polls without reopening login', async () => {
  for (const pending of ['start', 'poll']) {
    const app = openOfficeSettings()
    app.controls.hostProtocol = 'dsh-app:'
    await app.settle('/officeace/status', officeEmpty)
    let resolve: (body: any) => void
    app.postResponses.set('/officeace/auth/start', { ...officeLogin, opened: true })
    app.postResponses.set('/officeace/auth/' + pending, new Promise(done => { resolve = done }))
    const start = app.click('打开浏览器授权')
    if (pending === 'poll') await start
    const work = pending === 'poll' ? latest(app.intervals)() : start
    const signal = latest(app.posted).options.signal
    await app.click('码道 CodeArts')
    if (pending === 'poll') assert.equal(signal?.aborted, true)
    resolve!(pending === 'start' ? officeLogin : { ok: true, stage: 'complete' })
    await work
    assert.equal(app.browserOpens.length, 0)
    assert.equal(app.writes.filter(write => write.path === '/officeace/auth/cancel').length, 1)
    assert.equal(app.pending.some(request => request.path === '/officeace/status'), false)
    app.unmount()
  }
})

test('OfficeAce login discards private failure details and refresh failures do not restart authorization', async () => {
  const app = openOfficeSettings()
  await app.settle('/officeace/status', officeEmpty)
  app.postResponses.set('/officeace/auth/start', officeLogin)
  app.postResponses.set('/officeace/auth/poll', { ok: false, error: 'PRIVATE ' + officeLogin.loginUrl })
  await app.click('打开浏览器授权')
  assert.equal(latest(app.popups).location.href, officeLogin.loginUrl)
  assert.equal(latest(app.popups).opener, null)
  await latest(app.intervals)()
  assert.match(app.text(app.render()), /浏览器授权失败/)
  assert.doesNotMatch(app.text(app.render()), /PRIVATE|重新打开授权页/)
  await app.click('打开浏览器授权')
  app.postResponses.set('/officeace/auth/poll', { ok: true, stage: 'complete' })
  await latest(app.intervals)()
  await app.fail('/officeace/status')
  assert.match(app.text(app.render()), /果办授权成功，账号列表刷新失败/)
  assert.equal(app.writes.filter(write => write.path === '/officeace/auth/cancel').length, 1)
  app.unmount()
})

test('OfficeAce reports only known login errors across JSON and HTTP failure responses', async () => {
  const app = openOfficeSettings()
  app.controls.hostProtocol = 'dsh-app:'
  await app.settle('/officeace/status', officeSignedIn)
  await app.click('添加账号')
  for (const [code, expected] of [
    ['no_subscription', /尚未获得果办模型权限/],
    ['different_account', /与原果办账号不一致/],
    ['unsupported_gateway', /暂不支持.*模型网关/],
    ['timeout', /授权已超时/],
    ['auth_failed', /浏览器授权失败/],
    ['PRIVATE', /浏览器授权失败/],
  ] as const) {
    const result = { ok: false, code, error: 'PRIVATE ' + officeLogin.loginUrl }
    app.postResponses.set('/officeace/auth/start', officeLogin)
    app.postResponses.set('/officeace/auth/poll', Response.json(result, { status: code === 'different_account' ? 409 : 400 }))
    await app.click('打开浏览器授权')
    await latest(app.intervals)()
    assert.match(app.text(app.render()), expected)
    assert.doesNotMatch(app.text(app.render()), /PRIVATE|重新打开授权页/)
    app.postResponses.set('/officeace/auth/start', result)
    await app.click('打开浏览器授权')
    assert.match(app.text(app.render()), expected)
    assert.doesNotMatch(app.text(app.render()), /PRIVATE|重新打开授权页/)
  }
  app.unmount()
})

test('OfficeAce native credits and check-in target only the current account, even with a linked provider', async () => {
  const app = openOfficeSettings({ sections: () => [{ options: { id: 'officeace' } }] })
  const second = { ...officeNative, id: 'native-2', label: '果办 B' }
  const status = { ...officeSignedIn, hostAvailable: true, accounts: [officeNative, second, officeHost] }
  app.controls.now = Date.parse('2026-01-02T15:59:59Z')
  app.postResponses.set('/officeace/credits', { ok: true, credits: 10.25, account: 'PRIVATE' })
  await app.settle('/officeace/status', status)
  await new Promise(setImmediate)
  app.render()
  assert.deepEqual(latest(app.backgroundCredits).body, { id: officeNative.id, background: true })
  const balances = () => app.findAll(node => node.props.className === 'dcad-account-credits', app.panel()).map(node => app.text(node))
  const badges = () => app.findAll(node => node.props.className?.startsWith('dcad-checkin-badge'), app.panel()).map(node => app.text(node))
  assert.deepEqual(balances(), ['10.25', '—', '—'])
  assert.deepEqual(badges(), ['未签到', '未签到'])
  assert.doesNotMatch(app.text(app.render()), /PRIVATE|Harness 果办积分|查询积分|未读取/)
  assert.equal(app.findAll(node => node.type === 'button' && app.text(node) === '重新授权', app.panel()).length, 0)
  app.controls.confirmAnswer = false
  await app.click('手动签到')
  assert.match(latest(app.confirmations), /当前果办账号「果办 A」/)
  assert.equal(app.writes.length, 0)
  app.controls.confirmAnswer = true
  app.postResponses.set('/officeace/claim', { ok: true, already: false, claimed: 16, claimedAt: app.controls.now })
  app.postResponses.set('/officeace/credits', { ok: true, credits: 26.25 })
  await app.click('手动签到')
  await new Promise(setImmediate)
  app.render()
  assert.deepEqual(latest(app.writes), { path: '/officeace/claim', body: { id: officeNative.id } })
  assert.match(app.text(app.panel()), /签到成功，已领取 16 积分/)
  assert.deepEqual(balances(), ['26.25', '—', '—'])
  assert.deepEqual(badges(), ['✓已签到', '未签到'])
  assert.equal(app.button('已签到').props.disabled, true)
  const refresh = app.click('刷新')
  await app.settle('/officeace/status', { ...status, accounts: [{ ...officeNative, claimedAt: app.controls.now }, second, officeHost] })
  await refresh
  assert.deepEqual(badges(), ['✓已签到', '未签到'])
  app.controls.now += 1000
  app.render()
  assert.deepEqual(badges(), ['未签到', '未签到'])
  app.postResponses.set('/officeace/claim', { ok: true, already: true, claimed: 0 })
  await app.click('手动签到')
  assert.match(app.text(app.render()), /暂无可领取的奖励/)
  assert.deepEqual(badges(), ['未签到', '未签到'])
  assert.doesNotMatch(app.text(app.render()), /PRIVATE/)
  assert.equal(app.writes.length, 2)
  app.unmount()
})

test('OfficeAce shows failed balance reads without a previous result and clears the warning on recovery', async () => {
  const app = openOfficeSettings()
  const refresh = async () => {
    const pending = app.click('刷新')
    await app.settle('/officeace/status', officeSignedIn)
    await pending
    await new Promise(setImmediate)
    app.render()
  }
  app.postResponses.set('/officeace/credits', { ok: false, error: 'PRIVATE' })
  await app.settle('/officeace/status', officeSignedIn)
  await new Promise(setImmediate)
  await refresh()
  assert.equal(app.backgroundCredits.length, 2)
  const warning = app.one(node => node.props.className === 'dcad-credit-status', app.panel())
  assert.equal(warning.props.role, 'status')
  assert.match(app.text(warning), /积分暂时无法读取，请重试/)
  assert.doesNotMatch(app.text(app.panel()), /PRIVATE|上次结果/)
  app.postResponses.set('/officeace/credits', { ok: true, credits: 0 })
  await refresh()
  assert.equal(app.text(app.one(node => node.props.className === 'dcad-account-credits', app.panel())), '0')
  assert.doesNotMatch(app.text(app.panel()), /积分暂时无法读取/)
  app.unmount()
})

test('OfficeAce discards an old account balance response after switching accounts', async () => {
  const app = openOfficeSettings()
  const second = { ...officeNative, id: 'native-2', label: '果办 B' }
  const status = { ...officeSignedIn, accounts: [officeNative, second] }
  let finishOld: (body: any) => void
  app.postResponses.set('/officeace/credits', ({ id }) => id === officeNative.id
    ? new Promise(resolve => { finishOld = resolve })
    : { ok: true, credits: 27 })
  await app.settle('/officeace/status', status)
  const firstRead = latest(app.backgroundCredits)
  assert.equal(firstRead.body.id, officeNative.id)
  app.postResponses.set('/officeace/accounts/activate', { ...status, activeId: second.id })
  const row = app.one(node => node.props.key === second.id && node.props.className?.startsWith('dcad-pool-row'), app.panel())
  await app.one(node => node.type === 'button' && app.text(node) === '切换', row).props.onClick()
  app.render()
  await new Promise(setImmediate)
  assert.equal(firstRead.signal?.aborted, true)
  assert.equal(latest(app.backgroundCredits).body.id, second.id)
  finishOld!({ ok: true, credits: 12 })
  await new Promise(setImmediate)
  app.render()
  const balances = app.findAll(node => node.props.className === 'dcad-account-credits', app.panel())
  assert.deepEqual(balances.map(app.text), ['27', '—'])
  app.unmount()
})

test('OfficeAce refreshes the active account on a balance conflict from another window', async () => {
  const app = openOfficeSettings()
  const second = { ...officeNative, id: 'native-2', label: '果办 B' }
  const status = { ...officeSignedIn, accounts: [officeNative, second] }
  app.postResponses.set('/officeace/credits', Response.json({ ok: false }, { status: 409 }))
  await app.settle('/officeace/status', status)
  await new Promise(setImmediate)
  app.postResponses.set('/officeace/credits', { ok: true, credits: 45, claimedAt: app.controls.now })
  await app.settle('/officeace/status', { ...status, activeId: second.id })
  await new Promise(setImmediate)
  app.render()
  assert.deepEqual(app.backgroundCredits.map(item => item.body.id), [officeNative.id, second.id])
  assert.equal(app.button('已签到').props.disabled, true)
  assert.deepEqual(app.findAll(node => node.props.className === 'dcad-account-credits', app.panel()).map(app.text), ['45', '—'])
  app.unmount()
})

test('OfficeAce clears the previous check-in notice when a balance conflict reveals another account', async () => {
  const app = openOfficeSettings()
  const second = { ...officeNative, id: 'native-2', label: '果办 B' }
  const status = { ...officeSignedIn, accounts: [officeNative, second] }
  app.postResponses.set('/officeace/credits', { ok: true, credits: 12 })
  await app.settle('/officeace/status', status)
  await new Promise(setImmediate)
  app.postResponses.set('/officeace/claim', { ok: true, already: false, claimed: 10, claimedAt: app.controls.now })
  app.postResponses.set('/officeace/credits', Response.json({ ok: false }, { status: 409 }))
  await app.click('手动签到')
  await new Promise(setImmediate)
  assert.match(app.text(app.panel()), /签到成功，已领取 10 积分/)

  app.postResponses.set('/officeace/credits', { ok: true, credits: 55 })
  await app.settle('/officeace/status', { ...status, activeId: second.id,
    accounts: [{ ...officeNative, claimedAt: app.controls.now }, second] })
  await new Promise(setImmediate)
  app.render()
  assert.match(app.text(app.panel()), /首选果办 B.*积分55.*未签到/)
  assert.doesNotMatch(app.text(app.panel()), /签到成功/)
  app.unmount()
})

test('OfficeAce ignores a delayed background conflict reload after a foreground rename', async () => {
  const app = openOfficeSettings()
  app.postResponses.set('/officeace/credits', Response.json({ ok: false }, { status: 409 }))
  await app.settle('/officeace/status', officeSignedIn)
  await new Promise(setImmediate)
  assert.equal(latest(app.pending).path, '/officeace/status')
  await app.click('修改名称')
  app.field('账号名称', '新名称')
  app.postResponses.set('/officeace/accounts/rename', { ...officeSignedIn, accounts: [{ ...officeNative, label: '新名称' }] })
  await app.submit()
  await app.settle('/officeace/status', officeSignedIn)
  assert.equal(app.text(app.one(node => node.props.className === 'dcad-pool-account-name')), '新名称')
  app.unmount()
})

test('OfficeAce waits for the account view to resume before checking a late reward balance', async () => {
  const app = openOfficeSettings()
  let finish: (body: any) => void
  app.postResponses.set('/officeace/claim', new Promise(resolve => { finish = resolve }))
  app.postResponses.set('/officeace/credits', { ok: true, credits: 50 })
  await app.settle('/officeace/status', officeSignedIn)
  await new Promise(setImmediate)
  const claim = app.click('手动签到')
  app.go('models')
  finish!({ ok: true, already: false, claimed: 10 })
  await claim
  assert.equal(app.backgroundCredits.length, 1)
  app.postResponses.set('/officeace/credits', { ok: true, credits: 60 })
  app.go('account')
  await new Promise(setImmediate)
  app.render()
  assert.equal(app.backgroundCredits.length, 2)
  assert.equal(app.text(app.one(node => node.props.className === 'dcad-account-credits')), '60')
  app.unmount()
})

test('OfficeAce linked credits require a live active provider and its own settings entry', async () => {
  for (const [status, sections] of [
    [{ ...officeLinked, hostAvailable: false }, () => [{ options: { id: 'officeace' } }]],
    [officeLinked, () => [{ options: { id: 'other', label: 'officeace' } }]],
    [officeLinked, () => { throw new Error('unavailable slots') }],
    [{ ...officeReady, hostAvailable: true }, () => [{ options: { id: 'officeace' } }]],
  ] as const) {
    const app = openOfficeSettings({ sections })
    await app.settle('/officeace/status', status)
    assert.doesNotMatch(app.text(app.render()), /Harness 果办积分|查询积分|手动签到/)
    await app.click('添加账号')
    assert.equal(app.button('打开浏览器授权').props.disabled, false)
    assert.equal(app.writes.length, 0)
    app.unmount()
  }
})

test('OfficeAce credit summary counts only valid readings and never exposes upstream account data', async () => {
  const app = openOfficeSettings({ sections: () => [{ options: { id: 'officeace' } }] })
  await app.settle('/officeace/status', officeLinked)
  const read = async accounts => {
    const pending = app.click('刷新')
    await app.settle('/officeace/status', officeLinked)
    const { path, options } = latest(app.pending)
    assert.equal(path, '/api/officeace/credits')
    assert.equal(options.method, 'GET')
    assert.equal(options.mode, 'same-origin')
    assert.equal(options.redirect, 'error')
    await app.settle(path, { total: 0, accounts })
    await pending
    return app.text(app.render())
  }
  const partial = await read([
    { ok: true, nickname: 'PRIVATE', total: 6.25 },
    { ok: true, total: 0 },
    { ok: false, total: 120, error: 'PRIVATE' },
    { ok: true, total: 'PRIVATE' },
  ])
  assert.match(partial, /已查询 2 个账号，合计 6.25 积分，失败 2 个/)
  assert.doesNotMatch(partial, /PRIVATE/)
  const missing = await read([{ ok: false, total: 0 }])
  assert.match(missing, /积分查询失败，共 1 个账号，余额未知/)
  assert.doesNotMatch(missing, /合计 0 积分/)
  assert.match(await read([]), /果办提供方暂无账号/)
  app.unmount()
})

test('OfficeAce provider check-in requires confirmation for disabled accounts, prevents duplicates and hides raw failures', async () => {
  const app = openOfficeSettings({ sections: () => [{ options: { id: 'officeace' } }] })
  await app.settle('/officeace/status', officeLinked)
  app.controls.confirmAnswer = false
  await app.click('手动签到')
  assert.equal(app.writes.length, 0)
  assert.match(latest(app.confirmations), /全部账号.*包括已停用账号/)
  app.controls.confirmAnswer = true
  const path = '/api/officeace/claim'
  let finish: (body: any) => void
  app.postResponses.set(path, () => new Promise(resolve => { finish = resolve }))
  const submit = app.button('手动签到').props.onClick
  const work = submit()
  await submit()
  app.render()
  assert.equal(app.button('签到中…').props.disabled, true)
  assert.deepEqual(app.writes, [{ path, body: {} }])
  assert.equal(app.confirmations.length, 2)
  finish!({ claimed: 25, accounts: [
    { kind: 'claimed', credit: 25 }, { kind: 'already', credit: 0 }, { kind: 'failed', message: 'PRIVATE', credit: 0 },
  ] })
  await work
  assert.match(app.text(app.render()), /1 个账号共领取 25 积分，1 个已领或暂无奖励，1 个失败/)
  assert.doesNotMatch(app.text(app.render()), /PRIVATE/)
  app.postResponses.set(path, () => { throw new Error('PRIVATE') })
  await app.click('手动签到')
  assert.match(app.text(app.render()), /果办提供方未返回有效结果/)
  assert.doesNotMatch(app.text(app.render()), /PRIVATE/)
  app.unmount()
})

test('OfficeAce gateway saves require a fresh key, never repopulate the saved key and do not expose it in errors', async () => {
  const app = openOfficeSettings()
  await app.settle('/officeace/status', officeEmpty)
  await app.click('添加兼容网关')
  assert.match(app.text(app.render()), /明文保存在宿主本机/)
  app.field('账号名称', ' A ')
  app.field('API 根地址', officeGateway.baseUrl)
  assert.equal(app.input('API Key').props.type, 'password')
  assert.equal(app.button('验证并保存').props.disabled, true)
  app.field('API Key', 'offline-example-key')
  app.postResponses.set('/officeace/accounts/save', { ok: false, error: 'rejected offline-example-key' })
  await app.submit()
  assert.deepEqual(latest(app.writes), { path: '/officeace/accounts/save', body: {
    label: 'A', baseUrl: officeGateway.baseUrl, apiKey: 'offline-example-key',
  } })
  assert.doesNotMatch(app.text(app.render()), /offline-example-key/)
  assert.equal(app.input('API Key').props.value, '')
  assert.match(app.text(app.one(node => node.props.role === 'alert')), /操作失败/)
  app.field('API Key', 'another-example')
  app.postResponses.set('/officeace/accounts/save', officeReady)
  await app.submit()
  assert.equal(app.findAll(node => node.type === 'form').length, 0)
  await app.click('编辑账号')
  assert.equal(app.input('API 根地址').props.value, officeGateway.baseUrl)
  assert.equal(app.input('API Key').props.value, '')
  assert.equal(app.button('验证并保存').props.disabled, true)
  app.field('API Key', 'replacement')
  app.go('models')
  assert.match(app.text(app.panel()), /保存或取消网关编辑/)
  assert.doesNotMatch(app.text(app.panel()), /Reasoner|replacement/)
  await app.click('管理账号')
  assert.equal(app.input('API Key').props.value, 'replacement')
  await app.submit()
  assert.deepEqual(latest(app.writes), { path: '/officeace/accounts/save', body: {
    id: officeGateway.id, updatedAt: officeGateway.updatedAt, previousLabel: 'A', label: 'A', baseUrl: officeGateway.baseUrl, apiKey: 'replacement',
  } })
  app.postResponses.set('/officeace/accounts/remove', officeEmpty)
  await app.click('移除')
  assert.match(latest(app.confirmations), /「A」.*API Key/)
  assert.deepEqual(latest(app.writes), { path: '/officeace/accounts/remove', body: { id: officeGateway.id, updatedAt: officeGateway.updatedAt } })
  app.unmount()
})

test('OfficeAce closes a stale gateway editor and reloads without replaying the write', async () => {
  const app = openOfficeSettings()
  await app.settle('/officeace/status', officeReady)
  await app.click('编辑账号')
  app.field('API Key', 'replacement')
  app.postResponses.set('/officeace/accounts/save', Response.json({ ok: false }, { status: 409 }))
  const save = app.submit()
  await new Promise(setImmediate)
  await app.settle('/officeace/status', { ...officeReady, accounts: [{ ...officeGateway, updatedAt: 2, label: '新网关' }] })
  await save
  assert.match(app.text(app.panel()), /请核对后再操作/)
  assert.equal(app.findAll(node => node.props['aria-label'] === 'API Key').length, 0)
  assert.equal(app.writes.length, 1)
  await app.click('编辑账号')
  assert.equal(app.input('账号名称').props.value, '新网关')
  assert.equal(app.input('API Key').props.value, '')
  app.unmount()
})

const officeReasoner = {
  ...officeModel, context: 524288, maxOutput: 8192, defaults: { context: 524288 },
  supportsImages: true, declaredImages: true, strengths: ['off', 'high', 'max'], declaredStrengths: ['off', 'high', 'max'],
  allowOff: true, declaredAllowOff: true, defaultStrength: 'high', declaredDefaultStrength: 'high',
}

test('OfficeAce reload displays only verified models without an extra availability action', async () => {
  const app = openOfficeSettings()
  const coder = { ...officeModel, id: 'coder', name: 'Coder' }
  const status = { ...officeSignedIn, models: [officeReasoner, coder], enabledIds: [officeReasoner.id, coder.id] }
  await app.settle('/officeace/status', status)
  app.go('models')
  assert.equal(app.findAll(node => node.type === 'button' && /检查目录可用性/.test(app.text(node)), app.panel()).length, 0)
  assert.doesNotMatch(app.text(app.panel()), /已验证可用|暂未确认|未检查/)
  let finish: (value: unknown) => void = () => {}
  app.postResponses.set('/officeace/refresh', new Promise(resolve => { finish = resolve }))
  const reload = app.button('重读模型目录').props.onClick()
  app.render()
  assert.match(app.text(app.panel()), /正在读取并验证模型/)
  finish({ ...status, accounts: [{ ...officeNative, updatedAt: 2 }], models: [officeReasoner], enabledIds: [officeReasoner.id] })
  await reload
  app.render()
  assert.equal(app.input('Reasoner').props.checked, true)
  assert.equal(app.findAll(node => node.props['aria-label'] === 'Coder', app.panel()).length, 0)
  assert.equal(app.confirmations.length, 0)
  assert.deepEqual(app.writes, [{ path: '/officeace/refresh', body: { id: officeNative.id, updatedAt: officeNative.updatedAt } }])
  app.unmount()
})

test('OfficeAce fills the model list when background cache verification finishes and then stops polling', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const app = openOfficeSettings()
  try {
    await app.settle('/officeace/status', { ...officeSignedIn, models: [], enabledIds: [], modelsLoading: true })
    app.go('models')
    assert.match(app.text(app.panel()), /正在读取并验证模型/)
    assert.equal(app.button('重读模型目录').props.disabled, true)
    await vi.advanceTimersByTimeAsync(999)
    assert.equal(app.pending.some(request => request.path === '/officeace/status'), false)
    await vi.advanceTimersByTimeAsync(1)
    assert.equal(app.pending.filter(request => request.path === '/officeace/status').length, 1)
    await app.settle('/officeace/status', { ...officeSignedIn, enabledIds: [officeModel.id], modelsLoading: false })
    assert.equal(app.input('Reasoner').props.checked, true)
    assert.doesNotMatch(app.text(app.panel()), /正在读取并验证模型/)
    await vi.advanceTimersByTimeAsync(10_000)
    assert.equal(app.pending.some(request => request.path === '/officeace/status'), false)
    assert.equal(app.writes.length, 0, 'verification status polling never starts a model request')
  } finally { app.unmount(); vi.useRealTimers() }
})

test('OfficeAce resumes cache verification polling after a foreground status refresh', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const app = openOfficeSettings()
  const loading = { ...officeSignedIn, models: [], enabledIds: [], modelsLoading: true }
  try {
    app.postResponses.set('/officeace/credits', { ok: true, credits: 12 })
    await app.settle('/officeace/status', loading)
    const refresh = app.click('刷新')
    app.render()
    await app.settle('/officeace/status', loading)
    await refresh
    app.go('models')
    await vi.advanceTimersByTimeAsync(1000)
    assert.equal(app.pending.filter(request => request.path === '/officeace/status').length, 1)
    await app.settle('/officeace/status', { ...officeSignedIn, enabledIds: [officeModel.id], modelsLoading: false })
    assert.equal(app.input('Reasoner').props.checked, true)
    assert.equal(app.writes.filter(write => write.path.startsWith('/officeace/models/')).length, 0)
  } finally { app.unmount(); vi.useRealTimers() }
})

test.each(['verification', 'model-test'])('OfficeAce %s status reads clear errors omitted from the fresh snapshot', async source => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const app = openOfficeSettings()
  try {
    app.postResponses.set('/officeace/credits', { ok: true, credits: 12 })
    const lastFailure = { at: app.controls.now, action: 'models.request', reason: 'network', phase: 'before_output' }
    await app.settle('/officeace/status', { ...officeSignedIn, lastError: 'old failure', lastFailure,
      ...(source === 'verification' ? { models: [], enabledIds: [], modelsLoading: true } : {}) })
    app.go('models')
    if (source === 'verification') await vi.advanceTimersByTimeAsync(1000)
    else {
      app.postResponses.set('/officeace/models/test', { ok: true, elapsedMs: 50 })
      await app.click('测试模型')
    }
    await app.settle('/officeace/status', { ...officeSignedIn, modelsLoading: false })
    app.go('diagnostics')
    await app.click('复制脱敏诊断信息')
    const report = JSON.parse(latest(app.copied))
    assert.equal(report.hasError, false)
    assert.equal(report.lastFailure, null)
    assert.doesNotMatch(app.text(app.panel()), /最近一次请求失败/)
  } finally { app.unmount(); vi.useRealTimers() }
})

test.each(['native', 'gateway', 'removed'])('OfficeAce verification polling reconciles an external account change to %s', async kind => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const app = openOfficeSettings()
  const nextAccount = kind === 'native' ? { ...officeNative, id: 'native-2', label: '果办 B' } : officeGateway
  const nextStatus = kind === 'removed' ? officeEmpty : {
    ...officeReady, accounts: [nextAccount], activeId: nextAccount.id, modelsLoading: false,
  }
  try {
    await app.settle('/officeace/status', { ...officeSignedIn, models: [], enabledIds: [], modelsLoading: true })
    app.go('models')
    await vi.advanceTimersByTimeAsync(1000)
    await app.settle('/officeace/status', nextStatus)
    assert.doesNotMatch(app.text(app.panel()), /正在读取并验证模型/)
    if (kind === 'removed') assert.match(app.text(app.panel()), /管理账号/)
    else {
      assert.equal(app.input('Reasoner').props.checked, true)
      assert.match(app.text(app.panel()), new RegExp(nextAccount.label))
    }
    await vi.advanceTimersByTimeAsync(60_000)
    assert.equal(app.pending.some(request => request.path === '/officeace/status'), false)
    assert.doesNotMatch(app.text(app.panel()), /请求超时/)
    assert.equal(app.writes.length, 0)
  } finally { app.unmount(); vi.useRealTimers() }
})

test.each(['switch', 'unmount'])('OfficeAce cancels a pending cache verification status read on %s', async action => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const app = openOfficeSettings()
  try {
    await app.settle('/officeace/status', { ...officeSignedIn, models: [], enabledIds: [], modelsLoading: true })
    app.go('models')
    await vi.advanceTimersByTimeAsync(1000)
    const pending = app.pending.find(request => request.path === '/officeace/status')!
    assert.ok(pending)
    if (action === 'switch') await app.click('码道 CodeArts')
    else app.unmount()
    assert.equal(pending.options.signal?.aborted, true)
    pending.resolve(officeSignedIn)
    await new Promise(setImmediate)
    await vi.advanceTimersByTimeAsync(10_000)
    assert.equal(app.pending.filter(request => request.path === '/officeace/status').length, 1, 'a late response cannot schedule another poll')
    assert.equal(app.writes.length, 0)
  } finally { app.unmount(); vi.useRealTimers() }
})

test('OfficeAce bounds background verification status polling when the status read hangs', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const app = openOfficeSettings()
  try {
    await app.settle('/officeace/status', { ...officeSignedIn, models: [], enabledIds: [], modelsLoading: true })
    app.go('models')
    await vi.advanceTimersByTimeAsync(1000)
    const pending = app.pending.find(request => request.path === '/officeace/status')!
    assert.ok(pending)
    await vi.advanceTimersByTimeAsync(44_000)
    assert.equal(pending.options.signal?.aborted, true)
    app.render()
    assert.equal(app.button('重读模型目录').props.disabled, false)
    assert.match(app.text(app.panel()), /请求超时/)
    assert.doesNotMatch(app.text(app.panel()), /正在读取并验证模型/)
    await app.settle('/officeace/status', { ...officeSignedIn, enabledIds: [officeModel.id], modelsLoading: false })
    assert.equal(app.findAll(node => node.props['aria-label'] === 'Reasoner', app.panel()).length, 0, 'a response arriving after timeout cannot replace the model list')
    assert.match(app.text(app.panel()), /请求超时/)
    await vi.advanceTimersByTimeAsync(60_000)
    assert.equal(app.pending.some(request => request.path === '/officeace/status'), false)
    assert.equal(app.button('重读模型目录').props.disabled, false)
    assert.equal(app.writes.length, 0)
  } finally { app.unmount(); vi.useRealTimers() }
})

test('OfficeAce uses the CodeArts model cards, test controls and persistent save bar, with independent drafts', async () => {
  const app = openOfficeSettings()
  const status = { ...officeSignedIn, models: [officeReasoner] }
  await app.settle('/officeace/status', status)
  app.go('models')
  const section = (name: string) => app.one(node => node.props.className?.split(' ').includes(name), app.panel())
  const structure = () => app.findAll(node => typeof node.type === 'string', section('dcad-model-page')).map(node =>
    [node.type, node.props.className, node.props.role, node.props['aria-label'], !!node.props.disabled,
      ['button', 'option', 'summary', 'label'].includes(node.type) ? app.text(node) : null])
  const original = structure()
  const context = () => app.one(node => node.props['aria-label'] === '上下文长度 — Reasoner', app.panel())
  context().props.onChange({ target: { value: '262144' } })
  app.render()
  assert.equal(app.button('保存模型配置').props.disabled, false)
  await app.click('码道 CodeArts')
  await flushSettings(app, { '/status': { ok: true }, '/accounts': { ok: true, accounts: [] }, '/account': { ok: true },
    '/models': { ...initialModels, source: 'gateway', scope: officeNative.id, models: [officeReasoner] } })
  app.go('models')
  assert.deepEqual(structure(), original)
  assert.equal(context().props.value, '')
  assert.equal(app.button('保存模型配置').props.disabled, true)
  await app.click('果办 OfficeAce')
  await app.settle('/officeace/status', status)
  assert.equal(context().props.value, 262144)
  await app.click('码道 CodeArts')
  await app.click('果办 OfficeAce')
  await app.settle('/officeace/status', { ...status, accounts: [{ ...officeNative, updatedAt: 2 }] })
  assert.equal(context().props.value, '', 'a revised account must not inherit an earlier draft')
  assert.deepEqual(app.writes, [])
  app.unmount()
})

function modelUpdateHost() {
  const listeners = new Set<(provider: string) => void>()
  return {
    listeners,
    get: (name: string) => name === 'remote' ? { $on(event: string, listener: (provider: string) => void) {
      assert.equal(event, 'llm/models-updated')
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    } } : undefined,
    emit: (provider = 'officeace-dock') => { for (const listener of [...listeners]) listener(provider) },
  }
}

test('OfficeAce removes rejected models on a pushed catalog update while preserving unsaved settings', async () => {
  const host = modelUpdateHost()
  const app = openOfficeSettings(host)
  const coder = { ...officeModel, id: 'coder', name: 'Coder' }
  const status = { ...officeSignedIn, models: [officeReasoner, coder], enabledIds: ['reasoner', 'coder'] }
  await app.settle('/officeace/status', status)
  app.go('models')
  const context = () => app.one(node => node.props['aria-label'] === '上下文长度 — Reasoner', app.panel())
  context().props.onChange({ target: { value: '262144' } })
  app.render()
  host.emit('codearts-dock')
  app.render()
  assert.equal(app.pending.filter(request => request.path === '/officeace/status').length, 0)
  host.emit()
  app.render()
  assert.equal(app.pending.filter(request => request.path === '/officeace/status').length, 1)
  await app.settle('/officeace/status', { ...status, models: [officeReasoner], enabledIds: ['reasoner'] })
  assert.equal(app.findAll(node => node.props['aria-label'] === 'Coder', app.panel()).length, 0)
  assert.equal(context().props.value, 262144)
  assert.equal(app.button('保存模型配置').props.disabled, false)
  assert.deepEqual(app.writes, [])
  app.unmount()
  assert.equal(host.listeners.size, 0)
})

test('OfficeAce adopts a newer catalog revision pushed by another window', async () => {
  const host = modelUpdateHost()
  const app = openOfficeSettings(host)
  const coder = { ...officeModel, id: 'coder', name: 'Coder' }
  const status = { ...officeSignedIn, models: [officeReasoner, coder], enabledIds: ['reasoner', 'coder'] }
  await app.settle('/officeace/status', status)
  app.go('models')
  host.emit()
  app.render()
  await app.settle('/officeace/status', { ...status, accounts: [{ ...officeNative, updatedAt: 2, modelCount: 1 }],
    models: [officeReasoner], enabledIds: ['reasoner'] })
  assert.equal(app.findAll(node => node.props['aria-label'] === 'Coder', app.panel()).length, 0)
  assert.equal(app.input('Reasoner').props.checked, true)
  assert.match(app.text(app.panel()), /已勾选 1 \/ 1/)
  assert.deepEqual(app.writes, [])
  app.unmount()
})

test.each(['native', 'gateway', 'removed'])('OfficeAce pushed catalogs reconcile an external account change to %s', async kind => {
  const host = modelUpdateHost()
  const app = openOfficeSettings(host)
  const next = kind === 'native' ? { ...officeNative, id: 'native-2', label: '果办 B' } : officeGateway
  const status = { ...officeSignedIn, accounts: [officeNative, next], models: [officeReasoner] }
  await app.settle('/officeace/status', status)
  app.go('models')
  const context = () => app.one(node => node.props['aria-label'] === '上下文长度 — Reasoner', app.panel())
  context().props.onChange({ target: { value: '262144' } })
  app.render()
  host.emit()
  app.render()
  await app.settle('/officeace/status', kind === 'removed' ? officeEmpty : { ...status, activeId: next.id })
  if (kind === 'removed') assert.match(app.text(app.panel()), /管理账号/)
  else {
    assert.match(app.text(app.panel()), new RegExp(next.label))
    assert.equal(context().props.value, '', 'the new account cannot inherit the old draft')
  }
  if (kind === 'native') {
    host.emit()
    app.render()
    await app.settle('/officeace/status', status)
    assert.equal(context().props.value, 262144, 'returning to the original account restores its draft')
    assert.equal(app.button('保存模型配置').props.disabled, false)
  }
  assert.deepEqual(app.writes, [])
  app.unmount()
})

test.each(['gateway', 'host', 'empty'])('OfficeAce pushed catalogs follow an external switch from %s', async kind => {
  const host = modelUpdateHost()
  const app = openOfficeSettings(host)
  await app.settle('/officeace/status', kind === 'empty' ? officeEmpty : kind === 'host' ? officeLinked : officeReady)
  app.go('models')
  host.emit()
  app.render()
  await app.settle('/officeace/status', officeSignedIn)
  assert.match(app.text(app.panel()), /果办 A/)
  assert.equal(app.input('Reasoner').props.checked, true)
  assert.deepEqual(app.writes, [])
  app.unmount()
})

test('OfficeAce ignores a late model test status read after a pushed account switch', async () => {
  const host = modelUpdateHost()
  const app = openOfficeSettings(host)
  const next = { ...officeNative, id: 'native-2', label: '果办 B' }
  const status = { ...officeSignedIn, accounts: [officeNative, next] }
  await app.settle('/officeace/status', status)
  app.go('models')
  app.postResponses.set('/officeace/models/test', { ok: true, elapsedMs: 10 })
  await app.click('测试模型')
  const oldRead = app.pending.find(request => request.path === '/officeace/status')!
  assert.ok(oldRead)
  host.emit()
  app.render()
  assert.equal(oldRead.options.signal?.aborted, true)
  const nextRead = app.pending.findIndex(request => request.path === '/officeace/status' && request !== oldRead)
  assert.notEqual(nextRead, -1)
  const coder = { ...officeModel, id: 'coder', name: 'Coder' }
  app.pending.splice(nextRead, 1)[0].resolve({ ...status, activeId: next.id, models: [coder] })
  await new Promise(setImmediate)
  app.render()
  assert.match(app.text(app.panel()), /果办 B/)
  await app.settle('/officeace/status', status)
  assert.match(app.text(app.panel()), /果办 B/)
  assert.equal(app.input('Coder').props.checked, true)
  assert.equal(app.findAll(node => node.props['aria-label'] === 'Reasoner', app.panel()).length, 0)
  assert.equal(app.writes.length, 1)
  app.unmount()
})

test('OfficeAce ignores a pushed catalog response that arrives after switching accounts', async () => {
  const host = modelUpdateHost()
  const app = openOfficeSettings(host)
  const next = { ...officeNative, id: 'native-2', label: '果办 B' }
  const status = { ...officeSignedIn, accounts: [officeNative, next] }
  await app.settle('/officeace/status', status)
  host.emit()
  app.render()
  const oldRead = app.pending.find(request => request.path === '/officeace/status')!
  assert.ok(oldRead)
  const coder = { ...officeModel, id: 'coder', name: 'Coder' }
  app.postResponses.set('/officeace/accounts/activate', { ...status, activeId: next.id, models: [coder] })
  await app.one(node => node.type === 'button' && app.text(node) === '切换' && !node.props.disabled, app.panel()).props.onClick()
  app.render()
  assert.equal(oldRead.options.signal?.aborted, true)
  await app.settle('/officeace/status', { ...status, models: [] })
  app.go('models')
  assert.equal(app.input('Coder').props.checked, true)
  assert.equal(app.findAll(node => node.props['aria-label'] === 'Reasoner', app.panel()).length, 0)
  assert.match(app.text(app.panel()), /果办 B/)
  assert.deepEqual(app.writes.map(write => write.path), ['/officeace/accounts/activate'])
  app.unmount()
})

test('OfficeAce resumes a pushed catalog read after a connection check cancels it', async () => {
  const host = modelUpdateHost()
  const app = openOfficeSettings(host)
  const coder = { ...officeModel, id: 'coder', name: 'Coder' }
  const status = { ...officeSignedIn, models: [officeReasoner, coder], enabledIds: ['reasoner', 'coder'] }
  await app.settle('/officeace/status', status)
  host.emit()
  app.render()
  const oldRead = app.pending.find(request => request.path === '/officeace/status')!
  app.postResponses.set('/officeace/test', { ok: true, id: officeNative.id, updatedAt: officeNative.updatedAt,
    modelCount: 2, compatibleCount: 2, elapsedMs: 1 })
  await app.click('测试连接')
  assert.equal(oldRead.options.signal?.aborted, true)
  assert.equal(app.pending.filter(request => request.path === '/officeace/status').length, 2)
  await app.settle('/officeace/status', status)
  await app.settle('/officeace/status', { ...status, models: [officeReasoner], enabledIds: ['reasoner'] })
  app.go('models')
  assert.equal(app.findAll(node => node.props['aria-label'] === 'Coder', app.panel()).length, 0)
  assert.deepEqual(app.writes.map(write => write.path), ['/officeace/test'])
  app.unmount()
})

test.each(['before', 'during'])('OfficeAce defers pushed catalog reads started %s a model test batch until it finishes', async timing => {
  const host = modelUpdateHost()
  const app = openOfficeSettings(host)
  const coder = { ...officeModel, id: 'coder', name: 'Coder' }
  const status = { ...officeSignedIn, models: [officeReasoner, coder], enabledIds: ['reasoner', 'coder'] }
  await app.settle('/officeace/status', status)
  app.go('models')
  const replies = new Map<string, (body: unknown) => void>()
  app.postResponses.set('/officeace/models/test', ({ modelId }) => new Promise(resolve => replies.set(modelId, resolve)))
  let oldRead: PendingRequest | undefined
  if (timing === 'before') {
    host.emit()
    app.render()
    oldRead = app.pending.find(request => request.path === '/officeace/status')
    assert.ok(oldRead)
  }
  await app.click('测试启用模型')
  const running = app.click('开始测试')
  await new Promise(setImmediate)
  app.render()
  if (oldRead) {
    assert.equal(oldRead.options.signal?.aborted, true)
    await app.settle('/officeace/status', { ...status, models: [coder], enabledIds: ['coder'] })
    assert.equal(app.posted[0].options.signal?.aborted, false, 'a late pushed response cannot cancel the reviewed batch')
  } else {
    host.emit()
    app.render()
  }
  assert.equal(app.pending.filter(request => request.path === '/officeace/status').length, 0)
  replies.get('reasoner')!({ ok: false, error: '果办模型不存在' })
  await new Promise(setImmediate)
  app.render()
  assert.deepEqual(app.writes.map(write => write.body.modelId), ['reasoner', 'coder'])
  assert.equal(app.pending.filter(request => request.path === '/officeace/status').length, 0)
  replies.get('coder')!({ ok: true, elapsedMs: 10 })
  await running
  assert.equal(app.pending.filter(request => request.path === '/officeace/status').length, 1)
  await app.settle('/officeace/status', { ...status, models: [coder], enabledIds: ['coder'] })
  assert.equal(app.findAll(node => node.props['aria-label'] === 'Reasoner', app.panel()).length, 0)
  assert.match(app.text(app.panel()), /Reasoner.*果办模型不存在/)
  assert.equal(app.input('Coder').props.checked, true)
  assert.equal(app.pending.filter(request => request.path === '/officeace/status').length, 0)
  app.unmount()
})

test('OfficeAce applies a newer catalog revision pushed during a model test batch', async () => {
  const host = modelUpdateHost()
  const app = openOfficeSettings(host)
  const coder = { ...officeModel, id: 'coder', name: 'Coder' }
  const status = { ...officeSignedIn, models: [officeReasoner, coder], enabledIds: ['reasoner', 'coder'] }
  await app.settle('/officeace/status', status)
  app.go('models')
  const replies = new Map<string, (body: unknown) => void>()
  app.postResponses.set('/officeace/models/test', ({ modelId }) => new Promise(resolve => replies.set(modelId, resolve)))
  await app.click('测试启用模型')
  const running = app.click('开始测试')
  await new Promise(setImmediate)
  host.emit()
  app.render()
  assert.equal(app.pending.filter(request => request.path === '/officeace/status').length, 0)
  replies.get('reasoner')!({ ok: false, error: '果办模型不存在' })
  await new Promise(setImmediate)
  replies.get('coder')!({ ok: true, elapsedMs: 10 })
  await running
  assert.equal(app.pending.filter(request => request.path === '/officeace/status').length, 1)
  await app.settle('/officeace/status', { ...status, accounts: [{ ...officeNative, updatedAt: 2, modelCount: 1 }],
    models: [coder], enabledIds: ['coder'] })
  assert.equal(app.findAll(node => node.props['aria-label'] === 'Reasoner', app.panel()).length, 0)
  assert.equal(app.input('Coder').props.checked, true)
  assert.equal(app.pending.filter(request => request.path === '/officeace/status').length, 0)
  app.unmount()
})

test('OfficeAce previews and retries batch tests with unsaved capabilities and saves only on request', async () => {
  const app = openOfficeSettings()
  const status = { ...officeSignedIn, models: [officeReasoner], enabledIds: ['reasoner'], selectionIsDefault: true }
  await app.settle('/officeace/status', status)
  app.go('models')
  const control = (label: string) => app.one(node => node.props['aria-label'] === label + ' — Reasoner', app.panel())
  const flags = () => app.findAll(node => node.type === 'input', app.one(node => node.props.className === 'dcad-model-controls', app.panel()))
  control('上下文长度').props.onChange({ target: { value: '262144' } })
  control('默认推理强度').props.onChange({ target: { value: 'max' } })
  flags()[0].props.onChange({ target: { checked: false } })
  flags()[1].props.onChange({ target: { checked: false } })
  app.render()
  const overrides = { context: 262144, defaultStrength: 'max', images: false, allowOff: false }
  const target = { id: officeNative.id, updatedAt: officeNative.updatedAt, modelId: 'reasoner', overrides }
  await app.click('测试启用模型')
  assert.match(app.text(app.one(node => node.type === 'dialog')), /果办 A.*Reasoner.*未保存.*1 次文本请求/)
  assert.deepEqual(app.writes, [])
  app.postResponses.set('/officeace/models/test', { ok: false, error: '模拟错误' })
  await app.click('开始测试')
  await app.settle('/officeace/status', status)
  assert.deepEqual(app.writes, [{ path: '/officeace/models/test', body: target }])
  await app.click('仅重试失败模型')
  assert.equal(app.writes.length, 1)
  app.postResponses.set('/officeace/models/test', { ok: true, elapsedMs: 321 })
  await app.click('开始测试')
  await app.settle('/officeace/status', status)
  assert.deepEqual(latest(app.writes), { path: '/officeace/models/test', body: target })
  assert.match(app.text(app.panel()), /可用（0.32s）/)
  app.postResponses.set('/officeace/models/select', { ...status, accounts: [{ ...officeNative, updatedAt: 2 }],
    models: [{ ...officeReasoner, ...overrides, supportsImages: false, strengths: ['high', 'max'], overrides }] })
  await app.click('保存模型配置')
  assert.deepEqual(latest(app.writes), { path: '/officeace/models/select',
    body: { id: officeNative.id, updatedAt: officeNative.updatedAt, enabledIds: null, overrides: { reasoner: overrides } } })
  assert.equal(app.button('保存模型配置').props.disabled, true)
  assert.equal(control('上下文长度').props.value, 262144)
  assert.equal(control('默认推理强度').props.value, 'max')
  assert.deepEqual(flags().map(node => node.props.checked), [false, false])
  await app.click('测试模型')
  assert.deepEqual(latest(app.writes), { path: '/officeace/models/test', body: { ...target, updatedAt: 2 } })
  app.unmount()
})

test('OfficeAce keeps batch failures after removed models disappear and retries only models still in the catalog', async () => {
  const app = openOfficeSettings()
  const coder = { ...officeModel, id: 'coder', name: 'Coder' }
  const status = { ...officeSignedIn, models: [officeReasoner, coder], enabledIds: [officeReasoner.id, coder.id], selectionIsDefault: true }
  await app.settle('/officeace/status', status)
  app.go('models')
  app.postResponses.set('/officeace/models/test', ({ modelId }) => Response.json({ ok: false,
    error: modelId === officeReasoner.id ? '果办模型不存在' : '果办网关限流' }, { status: 400 }))
  await app.click('测试启用模型')
  await app.click('开始测试')
  const filtered = { ...status, models: [coder], enabledIds: [coder.id] }
  await app.settle('/officeace/status', filtered)
  assert.match(app.text(app.panel()), /Reasoner.*模型不存在/)
  assert.equal(app.findAll(node => node.props['aria-label'] === 'Reasoner', app.panel()).length, 0)
  assert.equal(app.button('仅重试失败模型').props.disabled, false)
  await app.click('仅重试失败模型')
  const confirmation = app.text(app.one(node => node.type === 'dialog'))
  assert.match(confirmation, /Coder.*1 次文本请求/)
  assert.doesNotMatch(confirmation, /Reasoner/)
  app.postResponses.set('/officeace/models/test', { ok: true, elapsedMs: 21 })
  await app.click('开始测试')
  await app.settle('/officeace/status', filtered)
  assert.deepEqual(app.writes.map(write => write.body.modelId), [officeReasoner.id, coder.id, coder.id])
  assert.ok(app.writes.every(write => write.path === '/officeace/models/test' && write.body.updatedAt === officeNative.updatedAt))
  app.unmount()
})

test('OfficeAce tests an unsaved reset to the default context with other overrides intact', async () => {
  const app = openOfficeSettings()
  const overrides = { context: 262144, defaultStrength: 'max' }
  const status = {
    ...officeSignedIn, models: [{ ...officeReasoner, ...overrides, overrides }],
  }
  await app.settle('/officeace/status', status)
  app.go('models')
  const context = () => app.one(node => node.props['aria-label'] === '上下文长度 — Reasoner', app.panel())
  assert.equal(context().props.value, 262144)
  context().props.onChange({ target: { value: '' } })
  app.render()
  assert.equal(context().props.value, '')
  assert.equal(app.button('保存模型配置').props.disabled, false)

  app.postResponses.set('/officeace/models/test', { ok: true, elapsedMs: 50 })
  await app.click('测试模型')
  await app.settle('/officeace/status', status)
  assert.deepEqual(app.writes, [{
    path: '/officeace/models/test',
    body: { id: officeNative.id, updatedAt: officeNative.updatedAt, modelId: officeModel.id,
      overrides: { context: null, defaultStrength: 'max' } },
  }])
  assert.equal(app.button('保存模型配置').props.disabled, false)
  app.unmount()
})

test('OfficeAce linked accounts share the model panel but leave capability controls to the upstream provider', async () => {
  const app = openOfficeSettings()
  await app.settle('/officeace/status', { ...officeLinked, models: [officeReasoner] })
  app.go('models')
  const row = app.one(node => node.props.className === 'dcad-model', app.panel())
  assert.equal(app.input('Reasoner').props.disabled, false)
  assert.equal(app.button('测试模型').props.disabled, false)
  const settings = app.findAll(node => node.type === 'select' || node.type === 'input' && !node.props.className, row)
  assert.equal(settings.length, 4)
  assert.ok(settings.every(node => node.props.disabled))
  assert.match(app.text(app.panel()), /模型参数由原 Harness 提供方管理/)
  app.unmount()
})

test('OfficeAce saves an empty model selection and can restore the full catalog', async () => {
  const app = openOfficeSettings()
  const initial = { ...officeReady, enabledIds: [officeModel.id], selectionIsDefault: true }
  await app.settle('/officeace/status', initial)
  app.go('models')
  app.input(officeModel.name).props.onChange({ target: { checked: false } })
  app.render()
  assert.equal(app.button('保存模型配置').props.disabled, false)
  assert.equal(app.button('测试启用模型').props.disabled, true)
  assert.doesNotMatch(app.text(app.panel()), /至少启用一个模型/)

  const account = { ...officeGateway, updatedAt: 2 }
  app.postResponses.set('/officeace/models/select', {
    ...initial, accounts: [account], enabledIds: [], selectionIsDefault: false,
    models: [{ ...officeModel, enabled: false }],
  })
  await app.click('保存模型配置')
  assert.deepEqual(latest(app.writes), {
    path: '/officeace/models/select',
    body: { id: officeGateway.id, updatedAt: officeGateway.updatedAt, enabledIds: [], overrides: {} },
  })
  assert.equal(app.button('保存模型配置').props.disabled, true)
  assert.equal(app.input(officeModel.name).props.checked, false)

  app.input(officeModel.name).props.onChange({ target: { checked: true } })
  app.render()
  assert.equal(app.button('保存模型配置').props.disabled, false)
  app.postResponses.set('/officeace/models/select', { ...initial, accounts: [{ ...account, updatedAt: 3 }] })
  await app.click('保存模型配置')
  assert.deepEqual(latest(app.writes), {
    path: '/officeace/models/select',
    body: { id: account.id, updatedAt: account.updatedAt, enabledIds: null, overrides: {} },
  })
  assert.equal(app.input(officeModel.name).props.checked, true)
  assert.equal(app.button('保存模型配置').props.disabled, true)
  app.unmount()
})

test('OfficeAce switches accounts and keeps model tests, filters and selection scoped to the active account', async () => {
  const app = openOfficeSettings()
  const other = { ...officeGateway, label: 'B', id: 'api-2', modelCount: 3 }
  const pool = { ...officeReady, accounts: [officeGateway, other] }
  await app.settle('/officeace/status', pool)
  app.postResponses.set('/officeace/preferences', { ...pool, autoSwitch: true })
  await app.one(node => node.props.role === 'switch').props.onClick()
  app.render()
  assert.deepEqual(latest(app.writes), { path: '/officeace/preferences', body: { autoSwitch: true } })
  assert.equal(app.one(node => node.props.role === 'switch').props['aria-checked'], true)
  const second = { ...pool, activeId: other.id, autoSwitch: true, models: [
    officeModel,
    { ...officeModel, id: 'short', name: 'Short', compatible: false, enabled: false, context: 32768 },
    { ...officeModel, id: 'coder', name: 'Coder', enabled: false, context: null },
  ] }
  app.postResponses.set('/officeace/accounts/activate', second)
  await app.one(node => node.type === 'button' && app.text(node) === '切换' && !node.props.disabled, app.panel()).props.onClick()
  app.render()
  assert.deepEqual(latest(app.writes), { path: '/officeace/accounts/activate', body: { id: other.id, updatedAt: other.updatedAt } })
  app.go('models')
  assert.equal(app.text(app.tab('models')), '模型2')
  assert.match(app.text(app.panel()), /已勾选 1 \/ 2 个/)
  assert.doesNotMatch(app.text(app.panel()), /Short/)
  app.field('搜索模型名称或 ID', 'short')
  assert.equal(app.findAll(node => node.props.className === 'dcad-model-check', app.panel()).length, 0)
  app.field('搜索模型名称或 ID', '')
  assert.match(app.text(app.panel()), /每个模型发送一次简短文本请求，可能消耗积分或产生费用/)
  app.field('搜索模型名称或 ID', 'CODER')
  assert.doesNotMatch(app.text(app.render()), /Reasoner/)
  const selected = { ...second, models: second.models.map(model => model.id === 'coder' ? { ...model, enabled: true } : model) }
  app.postResponses.set('/officeace/models/select', selected)
  await app.input('Coder').props.onChange({ target: { checked: true } })
  app.render()
  assert.equal(latest(app.writes).path, '/officeace/accounts/activate', 'edits stay in a draft until saved')
  assert.match(app.text(app.panel()), /未保存/)
  await app.click('保存模型配置')
  assert.deepEqual(latest(app.writes), { path: '/officeace/models/select', body: { id: other.id, updatedAt: other.updatedAt, enabledIds: ['reasoner', 'coder'], overrides: {} } })
  assert.equal(app.input('Coder').props.checked, true)
  app.postResponses.set('/officeace/models/test', { ...selected, elapsedMs: 400 })
  await app.click('测试模型')
  assert.deepEqual(latest(app.writes), { path: '/officeace/models/test', body: { id: other.id, updatedAt: other.updatedAt, modelId: 'coder', overrides: {} } })
  assert.match(app.text(app.render()), /可用（0.40s）/)
  app.postResponses.set('/officeace/models/test', { ok: false, error: '该账号无权使用此模型' })
  await app.click('测试模型')
  assert.match(app.text(app.one(node => node.props.role === 'alert')), /该账号无权使用此模型/)
  assert.equal(app.input('Coder').props.checked, true)
  await app.click('码道 CodeArts')
  assert.equal(app.findAll(node => node.props.role === 'tab').length, 4)
  assert.ok(app.writes.every(write => write.path.startsWith('/officeace/')))
  app.unmount()
})

test('OfficeAce status retries after an error and cancels in-flight reads when switching channels', async () => {
  const app = openOfficeSettings()
  await app.fail('/officeace/status')
  const retry = app.click('重试')
  const request = latest(app.pending)
  assert.equal(request.path, '/officeace/status')
  await app.click('码道 CodeArts')
  assert.equal(request.options.signal?.aborted, true)
  request.resolve(officeReady)
  await retry
  assert.doesNotMatch(app.text(app.render()), /添加兼容网关/)
  app.unmount()
})

test.each(['codearts-dock', 'officeace-dock'])('host route startup retries recover the %s model card without caching the fallback', async provider => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const app = harness('provider-card', { provider: { provider, active: true } })
  const path = provider === 'officeace-dock' ? '/officeace/status' : '/models?view=summary'
  try {
    assert.equal(app.pending[0].options.cache, 'no-store')
    await app.settle(path, new Response('<!doctype html><html>PRIVATE_HOST_PAGE</html>', { headers: { 'content-type': 'text/html' } }))
    assert.doesNotMatch(app.text(app.render()), /暂时无法读取|PRIVATE_HOST_PAGE|无效响应/)
    assert.equal(app.pending.length, 0)
    await vi.advanceTimersByTimeAsync(249)
    assert.equal(app.pending.length, 0, 'startup retries use a delay rather than a request loop')
    await vi.advanceTimersByTimeAsync(1)
    assert.equal(app.pending.length, 1)
    assert.equal(app.pending[0].path, path)
    assert.equal(app.pending[0].options.cache, 'no-store')
    await app.settle(path, provider === 'officeace-dock' ? officeReady : {
      ok: true, source: 'cache', counts: { total: 2, enabled: 1, compatible: 1 },
    })
    assert.match(app.text(app.render()), /已启用 1 \/ [12] 个模型/)
    assert.doesNotMatch(app.text(app.render()), /暂时无法读取|PRIVATE_HOST_PAGE|无效响应/)
    assert.equal(app.pending.length, 0)
  } finally {
    app.unmount()
    await new Promise(setImmediate)
    try { assert.equal(vi.getTimerCount(), 0) } finally { vi.useRealTimers() }
  }
})

test.each([404, 502, 503, 504])('host route startup retries a non-JSON HTTP %s and recovers', async status => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const app = openOfficeSettings()
  try {
    await app.settle('/officeace/status', new Response(status === 404 ? null : 'PRIVATE_HOST_FAILURE', { status, headers: { 'content-type': 'text/plain' } }))
    assert.doesNotMatch(app.text(app.render()), /PRIVATE_HOST_FAILURE|无效响应|宿主连接暂未就绪/)
    assert.equal(app.pending.some(request => request.path === '/officeace/status'), false)
    await vi.advanceTimersByTimeAsync(250)
    assert.equal(app.pending.filter(request => request.path === '/officeace/status').length, 1)
    await app.settle('/officeace/status', officeReady)
    assert.match(app.text(app.panel()), /编辑账号/)
    assert.doesNotMatch(app.text(app.panel()), /PRIVATE_HOST_FAILURE|无效响应|宿主连接暂未就绪/)
  } finally { app.unmount(); vi.useRealTimers() }
})

test('host route startup retries are bounded and leave a manual retry after the final fallback', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const app = openOfficeSettings()
  const fallback = () => new Response('<html>PRIVATE_HOST_PAGE</html>', { headers: { 'content-type': 'text/html' } })
  try {
    for (const delay of [250, 750, 1500, 2500]) {
      await app.settle('/officeace/status', fallback())
      assert.doesNotMatch(app.text(app.render()), /宿主连接暂未就绪|PRIVATE_HOST_PAGE/)
      await vi.advanceTimersByTimeAsync(delay - 1)
      assert.equal(app.pending.some(request => request.path === '/officeace/status'), false)
      await vi.advanceTimersByTimeAsync(1)
      assert.equal(app.pending.filter(request => request.path === '/officeace/status').length, 1)
    }
    await app.settle('/officeace/status', fallback())
    assert.match(app.text(app.render()), /宿主连接暂未就绪/)
    assert.doesNotMatch(app.text(app.render()), /PRIVATE_HOST_PAGE|无效响应/)
    assert.equal(app.button('重试').props.disabled, undefined)
    await vi.advanceTimersByTimeAsync(60_000)
    assert.equal(app.pending.some(request => request.path === '/officeace/status'), false, 'the exhausted operation stops sending requests')
    const retry = app.click('重试')
    await app.settle('/officeace/status', officeReady)
    await retry
    assert.match(app.text(app.panel()), /编辑账号/)
  } finally { app.unmount(); vi.useRealTimers() }
})

test.each(['switch', 'unmount'])('host route startup backoff cancels its timer on %s', async action => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const app = openOfficeSettings()
  const request = app.pending.find(request => request.path === '/officeace/status')!
  try {
    await app.settle('/officeace/status', new Response('<html>not mounted</html>', { headers: { 'content-type': 'text/html' } }))
    if (action === 'switch') await app.click('码道 CodeArts')
    else app.unmount()
    await new Promise(setImmediate)
    assert.equal(request.options.signal?.aborted, true)
    await vi.advanceTimersByTimeAsync(10_000)
    assert.equal(app.pending.some(request => request.path === '/officeace/status'), false)
    if (action === 'switch') assert.doesNotMatch(app.text(app.render()), /添加兼容网关|宿主连接暂未就绪/)
  } finally {
    app.unmount()
    await new Promise(setImmediate)
    try { assert.equal(vi.getTimerCount(), 0) } finally { vi.useRealTimers() }
  }
})

test('host startup retries share the original request deadline instead of restarting the timeout', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const app = openOfficeSettings()
  try {
    await vi.advanceTimersByTimeAsync(59_000)
    await app.settle('/officeace/status', new Response(null, { status: 503 }))
    await vi.advanceTimersByTimeAsync(250)
    const retry = app.pending.find(request => request.path === '/officeace/status')!
    assert.ok(retry)
    assert.equal(retry.options.signal?.aborted, false)
    await vi.advanceTimersByTimeAsync(749)
    assert.equal(retry.options.signal?.aborted, false)
    await vi.advanceTimersByTimeAsync(1)
    assert.equal(retry.options.signal?.aborted, true)
    assert.match(app.text(app.render()), /请求超时/)
    await app.settle('/officeace/status', officeReady)
    assert.doesNotMatch(app.text(app.render()), /编辑账号/)
    await vi.advanceTimersByTimeAsync(10_000)
    assert.equal(app.pending.some(request => request.path === '/officeace/status'), false)
    assert.equal(vi.getTimerCount(), 0)
  } finally { app.unmount(); vi.useRealTimers() }
})

test.each([401, 403])('a non-JSON host HTTP %s reports access trouble without startup retries', async status => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const app = openOfficeSettings()
  try {
    await app.settle('/officeace/status', new Response('PRIVATE_AUTH_FAILURE', { status }))
    assert.match(app.text(app.render()), status === 401 ? /宿主会话/ : /访问/)
    assert.doesNotMatch(app.text(app.render()), /无效响应|PRIVATE_AUTH_FAILURE|宿主连接暂未就绪/)
    await vi.advanceTimersByTimeAsync(10_000)
    assert.equal(app.pending.some(request => request.path === '/officeace/status'), false)
    assert.ok(app.button('重试'))
  } finally { app.unmount(); vi.useRealTimers() }
})

test.each([
  { status: 200, body: { ok: false, error: '明确的业务失败' } },
  { status: 503, body: { ok: false, error: '明确的服务失败' } },
])('JSON host failures with HTTP $status are not retried as startup fallbacks', async ({ status, body }) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const app = openOfficeSettings()
  try {
    await app.settle('/officeace/status', Response.json(body, { status }))
    assert.match(app.text(app.render()), /明确的[业务服务]+失败/)
    await vi.advanceTimersByTimeAsync(10_000)
    assert.equal(app.pending.some(request => request.path === '/officeace/status'), false)
    assert.doesNotMatch(app.text(app.render()), /宿主连接暂未就绪/)
  } finally { app.unmount(); vi.useRealTimers() }
})

test('malformed JSON is reported once without retrying it as a host page', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const app = openOfficeSettings()
  try {
    await app.settle('/officeace/status', new Response('{"ok":', { headers: { 'content-type': 'application/json' } }))
    assert.match(app.text(app.render()), /无效响应/)
    await vi.advanceTimersByTimeAsync(10_000)
    assert.equal(app.pending.some(request => request.path === '/officeace/status'), false)
    assert.doesNotMatch(app.text(app.render()), /宿主连接暂未就绪/)
  } finally { app.unmount(); vi.useRealTimers() }
})

test('host startup fallback responses never replay a POST operation', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const app = openOfficeSettings()
  try {
    await app.settle('/officeace/status', officeReady)
    app.postResponses.set('/officeace/test', () => new Response('<html>PRIVATE_POST_FALLBACK</html>', { status: 503, headers: { 'content-type': 'text/html' } }))
    await app.click('测试连接')
    assert.deepEqual(app.writes.map(write => write.path), ['/officeace/test'])
    await vi.advanceTimersByTimeAsync(10_000)
    assert.deepEqual(app.writes.map(write => write.path), ['/officeace/test'], 'a probe or write may already have reached the host')
    assert.doesNotMatch(app.text(app.render()), /PRIVATE_POST_FALLBACK/)
    assert.equal(app.button('测试连接').props.disabled, false)
  } finally { app.unmount(); vi.useRealTimers() }
})

test('linked provider GET failures are isolated from this plugin startup retries', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const app = openOfficeSettings({ sections: () => [{ options: { id: 'officeace' } }] })
  try {
    await app.settle('/officeace/status', officeLinked)
    const refresh = app.click('刷新')
    await app.settle('/officeace/status', officeLinked)
    const path = '/api/officeace/credits'
    assert.equal(app.pending.filter(request => request.path === path).length, 1)
    await app.settle(path, new Response('<html>PRIVATE_PROVIDER_FALLBACK</html>', { status: 503, headers: { 'content-type': 'text/html' } }))
    await refresh
    assert.match(app.text(app.render()), /果办提供方未返回有效结果/)
    await vi.advanceTimersByTimeAsync(10_000)
    assert.equal(app.pending.some(request => request.path === path), false)
    assert.doesNotMatch(app.text(app.render()), /PRIVATE_PROVIDER_FALLBACK|宿主连接暂未就绪/)
  } finally { app.unmount(); vi.useRealTimers() }
})

test('OfficeAce keeps a disconnected host catalog visible without offering unavailable models for chat', async () => {
  const app = openOfficeSettings()
  const account = { ...officeGateway, id: 'officeace', label: 'Harness · OfficeAce', kind: 'host', baseUrl: '' }
  await app.settle('/officeace/status', { ...officeReady, activeId: account.id, accounts: [account] })
  assert.match(app.text(app.panel()), /原 Harness 果办提供方不可用/)
  app.go('models')
  assert.match(app.text(app.panel()), /聊天可选 0 个/)
  assert.equal(app.input(officeModel.name).props.disabled, true)
  assert.equal(app.button('测试模型').props.disabled, true)
  assert.equal(app.button('重读模型目录').props.disabled, true)
  app.go('account')
  assert.equal(app.button('断开连接').props.disabled, false)
  app.unmount()
})

test('OfficeAce model filters and sorting compose locally without changing the enabled models', async () => {
  const app = openOfficeSettings()
  const models = [officeModel, { ...officeModel, id: 'coder', name: 'Coder', enabled: false, supportsImages: true },
    { ...officeModel, id: 'vision', name: 'Vision', supportsImages: true }]
  await app.settle('/officeace/status', { ...officeReady, models })
  app.go('models')
  const rows = () => app.findAll(node => node.props.className === 'dcad-model-check', app.panel()).map(node => node.props.title)
  assert.deepEqual(rows(), ['reasoner', 'coder', 'vision'])
  const sort = app.one(node => node.type === 'select' && node.props['aria-label'] === '模型排序', app.panel())
  assert.equal(app.one(node => node.props.value === 'ratio', sort).props.disabled, true)
  sort.props.onChange({ target: { value: 'name' } })
  app.render()
  assert.deepEqual(rows(), ['coder', 'reasoner', 'vision'])
  await app.click('已启用')
  assert.deepEqual(rows(), ['reasoner', 'vision'])
  const images = app.one(node => node.type === 'label' && app.text(node) === '支持图片', app.panel())
  app.one(node => node.type === 'input', images).props.onChange({ target: { checked: true } })
  app.render()
  assert.deepEqual(rows(), ['vision'])
  app.go('account')
  app.go('models')
  assert.deepEqual(rows(), ['vision'])
  await app.click('全部')
  assert.deepEqual(rows(), ['coder', 'vision'])
  app.field('搜索模型名称或 ID', 'cod')
  assert.deepEqual(rows(), ['coder'])
  assert.equal(app.input('Coder').props.checked, false)
  assert.equal(app.writes.length, 0)
  app.unmount()
})

test('OfficeAce reload shows catalog changes, keeps valid edits and only sorts by published multipliers', async () => {
  const app = openOfficeSettings()
  const small = { ...officeModel, id: 'small', name: 'Small' }
  const coder = { ...officeModel, id: 'coder', name: 'Coder' }
  const status = { ...officeSignedIn, models: [officeReasoner, small, coder] }
  await app.settle('/officeace/status', status)
  app.go('models')
  const control = (label: string) => app.one(node => node.props['aria-label'] === label + ' — Reasoner', app.panel())
  control('上下文长度').props.onChange({ target: { value: '262144' } })
  control('默认推理强度').props.onChange({ target: { value: 'max' } })
  app.input('Coder').props.onChange({ target: { checked: false } })
  app.render()
  const added = { ...officeModel, id: 'extra', name: 'Extra', enabled: false, ratio: '0.5x' }
  const updated = { ...status, accounts: [{ ...officeNative, updatedAt: 2 }],
    models: [{ ...officeReasoner, strengths: ['high'], declaredStrengths: ['high'], ratio: '2x' },
      { ...small, compatible: false, enabled: false, context: 65536 }, coder, added],
    changes: { hasChanges: true, at: 2, added: [added], removed: [],
      changed: [{ ...officeReasoner, fields: [{ field: 'ratio', before: null, after: '2x' }] }] } }
  app.postResponses.set('/officeace/refresh', updated)
  await app.click('重读模型目录')
  assert.match(app.text(app.panel()), /目录变化：新增 1 · 移除 0 · 调整 1.*新增 · Extra.*积分倍率：— → 2x/)
  assert.equal(control('上下文长度').props.value, 262144)
  assert.equal(control('默认推理强度').props.value, 'high')
  assert.doesNotMatch(app.text(app.panel()), /Small/)
  assert.equal(app.text(app.tab('models')), '模型3')
  for (const name of ['Extra', 'Coder']) assert.equal(app.input(name).props.checked, false)
  const sort = app.one(node => node.props['aria-label'] === '模型排序', app.panel())
  assert.equal(app.one(node => node.props.value === 'ratio', sort).props.disabled, false)
  sort.props.onChange({ target: { value: 'ratio' } })
  app.render()
  assert.deepEqual(app.findAll(node => node.props.className === 'dcad-model-check', app.panel()).map(node => node.props.title),
    ['extra', 'reasoner', 'coder'])
  app.postResponses.set('/officeace/models/select', { ...updated, accounts: [{ ...officeNative, updatedAt: 3 }] })
  await app.click('保存模型配置')
  assert.deepEqual(latest(app.writes), { path: '/officeace/models/select',
    body: { id: officeNative.id, updatedAt: 2, enabledIds: ['reasoner'], overrides: { reasoner: { context: 262144 } } } })
  app.unmount()
})

test('OfficeAce follows new defaults for reverted controls while preserving unrelated drafts', async () => {
  const app = openOfficeSettings()
  await app.settle('/officeace/status', { ...officeSignedIn, models: [officeReasoner] })
  app.go('models')
  const control = (label: string) => app.one(node => node.props['aria-label'] === label + ' — Reasoner', app.panel())
  control('上下文长度').props.onChange({ target: { value: '262144' } })
  for (const value of ['max', 'high']) {
    control('默认推理强度').props.onChange({ target: { value } })
    app.render()
  }
  const updated = { ...officeSignedIn, accounts: [{ ...officeNative, updatedAt: 2 }],
    models: [{ ...officeReasoner, defaultStrength: 'max', declaredDefaultStrength: 'max' }] }
  app.postResponses.set('/officeace/refresh', updated)
  await app.click('重读模型目录')
  assert.equal(control('默认推理强度').props.value, 'max')
  assert.equal(control('上下文长度').props.value, 262144)
  app.postResponses.set('/officeace/models/select', updated)
  await app.click('保存模型配置')
  assert.deepEqual(latest(app.writes).body.overrides, { reasoner: { context: 262144 } })
  app.unmount()
})

test('OfficeAce keeps the original draft when the refreshed snapshot is incomplete', async () => {
  const app = openOfficeSettings()
  await app.settle('/officeace/status', { ...officeSignedIn, models: [officeReasoner] })
  app.go('models')
  const context = () => app.one(node => node.props['aria-label'] === '上下文长度 — Reasoner', app.panel())
  context().props.onChange({ target: { value: '262144' } })
  app.render()
  for (const invalid of [{ accounts: [] }, { models: [null] }, { enabledIds: {} }, { models: [officeModel, officeModel] }]) {
    app.postResponses.set('/officeace/refresh', { ...officeSignedIn, ...invalid })
    await app.click('重读模型目录')
    assert.match(app.text(app.panel()), /无效响应/)
    assert.equal(context().props.value, 262144)
    assert.equal(app.button('保存模型配置').props.disabled, false)
  }
  app.unmount()
})

test('OfficeAce stops a conflicting batch and keeps the warning across an account switch', async () => {
  const app = openOfficeSettings()
  await app.settle('/officeace/status', { ...officeSignedIn, models: [officeReasoner, { ...officeModel, id: 'other' }] })
  app.go('models')
  app.postResponses.set('/officeace/models/test', Response.json({ ok: false }, { status: 409 }))
  await app.click('测试启用模型')
  const batch = app.click('开始测试')
  await new Promise(setImmediate)
  await app.settle('/officeace/status', officeReady)
  await batch
  assert.match(app.text(app.panel()), /测试账号 · A.*测试已停止/)
  assert.equal(app.writes.length, 1)
  app.unmount()
})

test('OfficeAce reloads the local status on a conflicting edit without replaying stale requests', async () => {
  for (const [path, action] of [['/officeace/models/select', '保存模型配置'], ['/officeace/refresh', '重读模型目录']]) {
    const app = openOfficeSettings()
    const status = { ...officeSignedIn, models: [officeReasoner] }
    await app.settle('/officeace/status', status)
    app.go('models')
    const context = () => app.one(node => node.props['aria-label'] === '上下文长度 — Reasoner', app.panel())
    context().props.onChange({ target: { value: '262144' } })
    app.render()
    app.postResponses.set(path, Response.json({ ok: false, error: 'conflict' }, { status: 409 }))
    const pending = app.click(action)
    await new Promise(setImmediate)
    const latestStatus = { ...status, accounts: [{ ...officeNative, updatedAt: 4 }] }
    await app.settle('/officeace/status', latestStatus)
    await pending
    assert.match(app.text(app.panel()), /账号或目录已变更.*请核对后再操作/)
    assert.equal(app.writes.length, 1)
    assert.equal(context().props.value, '')
    assert.equal(app.button('保存模型配置').props.disabled, true)
    context().props.onChange({ target: { value: '131072' } })
    app.render()
    app.postResponses.set('/officeace/models/select', latestStatus)
    await app.click('保存模型配置')
    assert.equal(latest(app.writes).body.updatedAt, 4)
    app.unmount()
  }
})

test('OfficeAce keeps a conflict warning visible when a different account replaces the open catalog', async () => {
  const app = openOfficeSettings()
  await app.settle('/officeace/status', { ...officeSignedIn, models: [officeReasoner] })
  app.go('models')
  app.one(node => node.props['aria-label'] === '上下文长度 — Reasoner', app.panel()).props.onChange({ target: { value: '262144' } })
  app.render()
  app.postResponses.set('/officeace/models/select', Response.json({ ok: false }, { status: 409 }))
  const save = app.click('保存模型配置')
  await new Promise(setImmediate)
  await app.settle('/officeace/status', officeReady)
  await save
  assert.match(app.text(app.panel()), /测试账号 · A.*账号或目录已变更/)
  assert.equal(app.button('保存模型配置').props.disabled, true)
  assert.equal(app.writes.length, 1)
  app.unmount()
})

test('OfficeAce pages long catalogs, keeps a rejected draft for correction and can restore the saved selection', async () => {
  const app = openOfficeSettings()
  const models = Array.from({ length: 55 }, (_, i) => ({ ...officeModel, id: 'model-' + i, name: 'model-' + i }))
  await app.settle('/officeace/status', { ...officeReady, models })
  app.go('models')
  const checks = () => app.findAll(node => node.props.className === 'dcad-model-check', app.panel())
  assert.equal(checks().length, 50)
  await app.click('显示更多模型')
  assert.equal(checks().length, 55)
  app.postResponses.set('/officeace/models/select', { ok: false, error: '目录已变化，请刷新' })
  await app.input('model-54').props.onChange({ target: { checked: false } })
  app.render()
  assert.equal(app.writes.length, 0)
  await app.click('保存模型配置')
  assert.match(app.text(app.one(node => node.props.role === 'alert', app.panel())), /目录已变化/)
  assert.equal(app.input('model-54').props.checked, false)
  await app.click('放弃修改')
  assert.equal(app.input('model-54').props.checked, true)
  app.unmount()
})

test('the OfficeAce Models card opens the OfficeAce channel once without requesting CodeArts data', async () => {
  const openSection = vi.fn()
  let update: (id: string) => void
  const app = harness('provider-card', { provider: { provider: 'officeace-dock', active: true } }, {
    get(name) {
      if (name === 'slots') return { entries: () => [{ store: { create: () => ({ actions: { openSection } }) } }] }
      if (name === 'remote') return { $on: (_, handler) => { update = handler } }
    },
  })
  assert.deepEqual(app.pending.map(request => request.path), ['/officeace/status'])
  await app.settle('/officeace/status', officeReady)
  assert.match(app.text(app.render()), /已启用 1 \/ 1 个模型/)
  update!('codearts-dock')
  assert.equal(app.pending.length, 0)
  update!('officeace-dock')
  await app.settle('/officeace/status', { ...officeLinked, hostAvailable: false })
  assert.match(app.text(app.render()), /暂时无法读取模型目录/)
  app.one(node => node.type === 'button' && app.text(node) === '管理模型').props.onClick()
  assert.deepEqual(openSection.mock.calls, [['dsh-codearts-dock']])
  app.exposed.showSettings()
  assert.deepEqual(app.pending.map(request => request.path), ['/officeace/status'])
  await app.settle('/officeace/status', officeReady)
  const selected = app.one(node => node.props.role === 'tab' && node.props['aria-selected'])
  assert.equal(app.text(selected), '模型1')
  const panel = app.one(node => node.props.role === 'tabpanel' && !node.props.hidden)
  assert.equal(panel.props.id, selected.props['aria-controls'])
  assert.match(app.text(panel), /Reasoner/)
  assert.doesNotMatch(app.text(panel), /打开浏览器授权/)
  app.unmount()
  app.exposed.showSettings()
  assert.equal(app.one(node => node.type === 'button' && app.text(node) === '码道 CodeArts').props['aria-pressed'], true)
  app.unmount()
})

test('OfficeAce Models card finishes cache verification without a remote model update event', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const app = harness('provider-card', { provider: { provider: 'officeace-dock', active: true } })
  try {
    await app.settle('/officeace/status', { ...officeSignedIn, models: [], enabledIds: [], modelsLoading: true })
    assert.match(app.text(app.render()), /正在同步模型目录/)
    await vi.advanceTimersByTimeAsync(1199)
    assert.equal(app.pending.length, 0)
    await vi.advanceTimersByTimeAsync(1)
    assert.deepEqual(app.pending.map(request => request.path), ['/officeace/status'])
    await app.settle('/officeace/status', { ...officeSignedIn, modelsLoading: false })
    assert.match(app.text(app.render()), /已启用 1 \/ 1 个模型/)
    await vi.advanceTimersByTimeAsync(60_000)
    assert.equal(app.pending.length, 0)
    assert.equal(app.writes.length, 0, 'the card only reads verification status')
  } finally {
    app.unmount()
    await new Promise(setImmediate)
    try { assert.equal(vi.getTimerCount(), 0) } finally { vi.useRealTimers() }
  }
})

test.each(['waiting', 'reading'])('OfficeAce Models card cancels verification polling while %s on unmount', async phase => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const app = harness('provider-card', { provider: { provider: 'officeace-dock', active: true } })
  try {
    await app.settle('/officeace/status', { ...officeSignedIn, models: [], enabledIds: [], modelsLoading: true })
    if (phase === 'reading') await vi.advanceTimersByTimeAsync(1200)
    const pending = app.pending.find(request => request.path === '/officeace/status')
    app.unmount()
    if (pending) {
      assert.equal(pending.options.signal?.aborted, true)
      pending.resolve(officeSignedIn)
      await new Promise(setImmediate)
    }
    await vi.advanceTimersByTimeAsync(60_000)
    assert.equal(app.pending.length, pending ? 1 : 0, 'a cancelled read cannot schedule another poll')
    assert.equal(app.writes.length, 0)
  } finally {
    app.unmount()
    await new Promise(setImmediate)
    try { assert.equal(vi.getTimerCount(), 0) } finally { vi.useRealTimers() }
  }
})

test('native Models card follows Dock updates and opens its model tab once', async () => {
  const openSection = vi.fn()
  const unsubscribe = vi.fn()
  let update: (provider: string) => void
  const app = harness('provider-card', { provider: { provider: 'codearts-dock', active: true } }, {
    get(name) {
      if (name === 'slots') return { entries: slot => slot === 'sidebar.settings'
        ? [{ store: { create: () => ({ actions: { openSection } }) } }] : [] }
      if (name === 'remote') return { $on(event, listener) {
        assert.equal(event, 'llm/models-updated')
        update = listener
        return unsubscribe
      } }
    },
  })
  assert.deepEqual(app.pending.map(request => request.path), ['/models?view=summary'])
  await app.settle('/models?view=summary', { ok: true, source: 'cache', counts: { total: 2, enabled: 1, compatible: 1 } })
  assert.match(app.text(app.render()), /已启用 1 \/ 2 个模型 · 本地缓存/)
  update!('codearts')
  assert.equal(app.pending.length, 0)
  update!('codearts-dock')
  update!('codearts-dock')
  assert.equal(app.pending[0].options.signal?.aborted, true)
  await app.settle('/models?view=summary', initialModels)
  assert.match(app.text(app.render()), /正在同步模型目录/)
  await app.settle('/models?view=summary', { ...initialModels, source: 'gateway', enabledIds: [] })
  assert.match(app.text(app.render()), /已启用 0 \/ 2 个模型/)
  assert.doesNotMatch(app.text(app.render()), /本地缓存/)
  update!('codearts-dock')
  await app.settle('/models?view=summary', { ...initialModels, source: 'gateway', error: 'PRIVATE', models: [
    { id: 'short', context: 32768 }, { id: 'long', context: 262144 },
  ] })
  assert.match(app.text(app.render()), /已启用 2 \/ 2 个模型 · 聊天可选 1 个 · 刷新失败/)
  assert.doesNotMatch(app.text(app.render()), /PRIVATE|本地缓存/)
  assert.equal(app.writes.length, 0)
  app.one(node => node.type === 'button' && app.text(node) === '管理模型').props.onClick()
  assert.deepEqual(openSection.mock.calls, [['dsh-codearts-dock']])
  app.exposed.showSettings()
  assert.equal(unsubscribe.mock.calls.length, 1)
  const selectedTab = () => app.text(app.one(node => node.props.role === 'tab' && node.props['aria-selected']))
  assert.match(selectedTab(), /^模型/)
  app.unmount()
  app.exposed.showSettings()
  assert.match(selectedTab(), /^账号/)
  app.unmount()
})

test('native Models card isolates unrelated providers and stays usable offline', async () => {
  for (const provider of [{ provider: 'codearts' }, { provider: 'codearts-dock', active: false }, { provider: 'officeace' }, { provider: 'officeace-dock', active: false }]) {
    const other = harness('provider-card', { provider })
    assert.equal(other.render(), null)
    assert.equal(other.pending.length, 0)
    other.unmount()
  }
  const app = harness('provider-card', { provider: { provider: 'codearts-dock' } }, {
    get() { throw new Error('unavailable service') },
  })
  await app.fail('/models?view=summary')
  assert.match(app.text(app.render()), /暂时无法读取模型目录/)
  app.one(node => node.type === 'button' && app.text(node) === '管理模型').props.onClick()
  app.unmount()
})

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

const officeChipPath = '/officeace/status?view=accounts'
const officeSelection = { provider: 'officeace-dock', model: officeModel.id }
const secondNative = { ...officeNative, id: 'native-2', label: '果办 B', updatedAt: 8 }
const officeChipStatus = {
  ...officeEmpty, activeId: officeNative.id, accounts: [secondNative, officeNative, officeGateway, officeHost],
  refreshIntervalMs: 90000, lastRequest: { source: 'native', accountId: secondNative.id, at: Date.now() },
}

test('OfficeAce composer shows the selected account, switches with its revision and opens OfficeAce settings', async () => {
  const app = harness('composer', { modelDirectory: modelDirectoryStore(officeSelection), openSettings: () => app.exposed.showSettings() }, {
    localStorage: { getItem: key => key.includes('.officeace.') ? '10' : null, setItem() {} },
  })
  const trigger = () => app.one(node => node.props['aria-haspopup'] === 'dialog')
  const panel = () => app.one(node => node.props.role === 'dialog')
  const row = account => app.one(node => node.props['aria-label'] === '切换到 ' + account.label)
  assert.deepEqual(app.pending.map(request => request.path), [officeChipPath])
  app.postResponses.set('/officeace/credits', { ok: true, credits: 50 })
  await app.settle(officeChipPath, officeChipStatus)
  assert.equal(app.text(trigger()), '◈果办 A积分 50')
  assert.equal(latest(app.intervalDelays), 90000)
  trigger().props.onClick()
  app.render()
  await app.settle(officeChipPath, officeChipStatus)
  assert.deepEqual(app.backgroundCredits.map(request => request.body), [{ id: officeNative.id, background: true }])
  assert.match(app.text(panel()), /果办账号与积分.*全局最近请求 · 果办 B.*果办 A首选50.*切换后查看.*网关管理.*提供方不可用.*积分来自华为云果办.*更新于/)
  assert.doesNotMatch(app.text(panel()), /码道|自动切换|即将到期/)
  assert.equal(row(officeNative).props.disabled, true)
  assert.equal(row(officeHost).props.disabled, true)
  assert.equal(row(secondNative).props.disabled, false)
  app.postResponses.set('/officeace/accounts/activate', { ...officeChipStatus, activeId: secondNative.id })
  app.postResponses.set('/officeace/credits', { ok: true, credits: 0 })
  row(secondNative).props.onClick()
  await new Promise(setImmediate)
  app.render()
  assert.deepEqual(app.writes, [{ path: '/officeace/accounts/activate', body: { id: secondNative.id, updatedAt: 8 } }])
  assert.equal(app.text(trigger()), '◈果办 B积分 0')
  assert.equal(app.text(app.one(node => node.props.className === 'dcad-chip-low')), '积分 0')
  assert.equal(row(secondNative).props.disabled, true)
  assert.match(app.text(panel()), /已切换到「果办 B」.*余额偏低/)
  assert.doesNotMatch(app.text(panel()), /积分 50|首选50/)
  assert.equal(latest(app.backgroundCredits).body.id, secondNative.id)
  app.one(node => node.props.className === 'dcad-pop-settings').props.onClick()
  assert.equal(app.one(node => app.text(node) === '果办 OfficeAce' && node.type === 'button').props['aria-pressed'], true)
  assert.equal(app.one(node => node.props.role === 'tab' && node.props.id.endsWith('-tab-account')).props['aria-selected'], true)
  assert.deepEqual(app.pending.map(request => request.path), ['/officeace/status'])
  app.unmount()
})

test.each([false, true])('OfficeAce composer updates mounted gateway settings, pending status = %s', async pending => {
  const app = harness('settings', { useProjection: () => ({ next: officeSelection }) })
  const other = { ...officeGateway, id: 'gw2', label: 'B' }
  const before = { ...officeReady, accounts: [officeGateway, other] }
  const after = { ...before, activeId: other.id }
  app.one(node => node.type === 'button' && app.text(node) === '果办 OfficeAce').props.onClick()
  app.render()
  if (!pending) await app.settle('/officeace/status', before)
  app.mountComposer()
  await app.settle(officeChipPath, before)
  const trigger = () => app.one(node => node.props.className?.includes('dcad-chip-trigger'))
  trigger().props.onClick()
  app.render()
  await app.settle(officeChipPath, before)
  app.postResponses.set('/officeace/accounts/activate', after)
  app.one(node => node.props.className === 'dcad-pop-switch' && node.props['aria-label'] === '切换到 B').props.onClick()
  await new Promise(setImmediate)
  app.render()
  if (pending) await app.settle('/officeace/status', before)
  await app.settle('/officeace/status', after)
  app.one(node => node.props.className === 'dcad-pop-settings').props.onClick()
  app.render()
  const row = app.one(node => node.props.className?.includes('dcad-pool-row-current'))
  assert.equal(app.text(app.one(node => node.props.className === 'dcad-pool-account-name', row)), 'B')
  assert.equal(app.text(trigger()), '◈B网关管理')
  assert.ok(app.pending.every(request => request.options.signal?.aborted))
  assert.equal(app.backgroundCredits.length, 0)
  app.unmount()
})

test('OfficeAce check-in supersedes the pending balance from a completed composer switch', async () => {
  const app = harness('settings', { useProjection: () => ({ next: officeSelection }) })
  const before = { ...officeReady, accounts: [officeGateway, secondNative] }
  const after = { ...before, activeId: secondNative.id }
  app.mountComposer()
  await app.settle(officeChipPath, before)
  const trigger = () => app.one(node => node.props.className?.includes('dcad-chip-trigger'))
  trigger().props.onClick()
  app.render()
  await app.settle(officeChipPath, before)
  let release!: (result: unknown) => void
  app.postResponses.set('/officeace/accounts/activate', after)
  app.postResponses.set('/officeace/credits', new Promise(resolve => { release = resolve }))
  app.one(node => node.props['aria-label'] === '切换到 果办 B').props.onClick()
  await new Promise(setImmediate)
  app.render()
  app.one(node => node.props.className === 'dcad-pop-settings').props.onClick()
  app.render()
  await app.settle('/officeace/status', after)
  assert.equal(app.backgroundCredits.length, 1)
  app.postResponses.set('/officeace/claim', { ok: true, already: false, claimed: 20 })
  app.postResponses.set('/officeace/credits', { ok: true, credits: 29 })
  await app.one(node => node.type === 'button' && app.text(node) === '手动签到').props.onClick()
  assert.equal(app.backgroundCredits[0].signal?.aborted, true)
  await app.settle(officeChipPath, after)
  release({ ok: true, credits: 9 })
  await new Promise(setImmediate)
  app.render()
  assert.equal(app.text(trigger()), '◈果办 B积分 29')
  const row = app.one(node => node.props.className?.includes('dcad-pool-row-current'))
  assert.equal(app.text(app.one(node => node.props.className === 'dcad-account-credits', row)), '29')
  assert.deepEqual(app.writes.map(write => write.path), ['/officeace/accounts/activate', '/officeace/claim'])
  app.unmount()
})

test('OfficeAce only retains the last reading for the same account and recovers from a concurrent switch', async () => {
  const app = harness('composer', { useProjection: () => ({ lastUsed: officeSelection }) })
  const trigger = () => app.one(node => node.props['aria-haspopup'] === 'dialog')
  const refresh = () => app.one(node => node.props.className === 'dcad-pop-refresh')
  app.postResponses.set('/officeace/credits', { ok: true, credits: 17.5 })
  await app.settle(officeChipPath, officeChipStatus)
  trigger().props.onClick()
  app.render()
  await app.settle(officeChipPath, officeChipStatus)
  app.postResponses.set('/officeace/credits', { ok: false, error: 'PRIVATE' })
  const manual = refresh().props.onClick()
  await app.settle(officeChipPath, officeChipStatus)
  await manual
  assert.deepEqual(latest(app.writes), { path: '/officeace/credits', body: { id: officeNative.id } })
  assert.match(app.text(trigger()), /果办 A上次积分 17.5/)
  assert.match(app.text(refresh()), /重试/)
  assert.doesNotMatch(app.text(app.render()), /PRIVATE/)
  app.postResponses.set('/officeace/accounts/activate', Response.json({ ok: false }, { status: 409 }))
  app.one(node => node.props['aria-label'] === '切换到 果办 B').props.onClick()
  await new Promise(setImmediate)
  await app.settle(officeChipPath, { ...officeChipStatus, activeId: secondNative.id })
  assert.equal(app.writes.filter(item => item.path === '/officeace/accounts/activate').length, 1)
  assert.equal(app.text(trigger()), '◈果办 B积分暂不可用')
  assert.doesNotMatch(app.text(app.render()), /17\.5|PRIVATE/)
  app.postResponses.set('/officeace/credits', { ok: true, credits: 23 })
  const retry = refresh().props.onClick()
  await app.settle(officeChipPath, { ...officeChipStatus, activeId: secondNative.id })
  await retry
  assert.equal(app.text(trigger()), '◈果办 B积分 23')
  app.unmount()
})

test('OfficeAce composer skips unrelated providers, hidden chips, gateways and linked credit services', async () => {
  const store = modelDirectoryStore({ provider: 'officeace', model: officeModel.id })
  const app = harness('composer', { modelDirectory: store })
  assert.equal(app.pending.length, 0)
  store.select(officeSelection)
  await app.settle(officeChipPath, { ok: true, composerChip: false })
  assert.equal(app.render(), null)
  app.intervals[0]()
  await app.settle(officeChipPath, officeReady)
  assert.match(app.text(app.render()), /A网关管理/)
  app.intervals[0]()
  await app.settle(officeChipPath, officeLinked)
  assert.match(app.text(app.render()), /Harness · OfficeAce原提供方管理/)
  assert.equal(app.backgroundCredits.length, 0)
  assert.equal(app.writes.length, 0)
  assert.equal(app.pending.length, 0)
  let finish
  app.postResponses.set('/officeace/credits', () => new Promise(resolve => { finish = resolve }))
  app.intervals[0]()
  await app.settle(officeChipPath, officeSignedIn)
  store.select({ provider: 'codearts-dock', model: officeModel.id })
  assert.equal(latest(app.backgroundCredits).signal?.aborted, true)
  finish({ ok: true, credits: 999 })
  await app.settle('/account', { ok: true, credit: { remain: 5 } })
  await app.settle('/accounts', { ok: true, accounts: [] })
  assert.equal(app.text(app.render()), '◈积分 5')
  app.unmount()
})

test('OfficeAce composer opens the already mounted account tab and follows a manual check-in', async () => {
  const app = harness('settings', { useProjection: () => ({ next: officeSelection }) })
  app.mountComposer()
  app.postResponses.set('/officeace/credits', { ok: true, credits: 9 })
  await app.settle(officeChipPath, officeSignedIn)
  const trigger = () => app.one(node => node.props['aria-haspopup'] === 'dialog' && node.props.className?.includes('dcad-chip-trigger'))
  trigger().props.onClick()
  app.render()
  await app.settle(officeChipPath, officeSignedIn)
  app.one(node => node.props.className === 'dcad-pop-settings').props.onClick()
  app.render()
  await app.settle('/officeace/status', officeSignedIn)
  await new Promise(setImmediate)
  app.render()
  assert.equal(app.text(trigger()), '◈果办 A积分 9')
  assert.ok(app.pending.every(request => request.options.signal?.aborted))
  app.postResponses.set('/officeace/claim', { ok: true, already: false, claimed: 20 })
  app.postResponses.set('/officeace/credits', { ok: true, credits: 29 })
  await app.one(node => node.type === 'button' && app.text(node) === '手动签到').props.onClick()
  await app.settle(officeChipPath, officeSignedIn)
  assert.equal(app.text(trigger()), '◈果办 A积分 29')
  assert.equal(app.text(app.one(node => node.props.className === 'dcad-account-credits')), '29')
  assert.deepEqual(app.writes, [{ path: '/officeace/claim', body: { id: officeNative.id } }])
  app.unmount()
})

test('Dock promotions stay with their provider when both plugins expose the same model', async () => {
  const props = {
    provider: { id: 'codearts-dock', name: '码果驿站 Maguo Dock' },
    model: { id: 'reasoner', name: 'Shared Reasoner', badge: { text: 'Original badge', tone: 'info' } },
    placement: 'option',
    selected: true,
  }
  const app = harness('model-label', props)
  await app.settle('/models?view=promotions', {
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

test('a model switch hides the previous model promotion before the new lookup settles', async () => {
  const props = {
    provider: { id: 'codearts-dock', name: '码果驿站 Maguo Dock' },
    model: { id: 'reasoner', name: 'Reasoner' },
    placement: 'option',
    selected: true,
  }
  const app = harness('model-label', props)
  await app.settle('/models?view=promotions', {
    models: [
      { id: 'reasoner', promo: { shortLabel: 'Reasoner offer', label: 'Reasoner offer' } },
      { id: 'coder', promo: { shortLabel: 'Coder offer', label: 'Coder offer' } },
    ],
  })
  assert.match(app.text(app.render()), /Reasoner offer/)
  props.model = { id: 'coder', name: 'Coder' }
  assert.doesNotMatch(app.text(app.render(false)), /Reasoner offer/, 'the previous model promotion is gated by model id')
  await new Promise(setImmediate)
  app.render()
  await new Promise(setImmediate)
  assert.match(app.text(app.render()), /Coder offer/)
  app.unmount()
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
  assert.match(app.text(app.render()), /切换至码果驿站/)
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
  const routes = surface === 'settings' ? ['/account', '/accounts', '/models?view=summary', '/status'] : ['/account', '/accounts']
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

const firstAccount = {
  ok: true, source: 'file', accountId: 'a', creditIdentity: 'revision-a', credit: { remain: 17 },
  routingSnapshot: { activeId: 'a', routing: { enabled: true, environmentOverride: false,
    memberIds: ['a', 'b'], candidateIds: ['a', 'b'], cooldowns: [] } },
}

test('settings and composer share pending account reads and show the serving balance before the slowest backup', async () => {
  const app = harness('settings', { useProjection: () => ({ next: { provider: 'codearts-dock' } }) })
  app.mountComposer()
  assert.deepEqual(app.pending.map(r => r.path).sort(), ['/account', '/accounts', '/models?view=summary', '/status'])
  const trigger = () => app.one(node => node.props.className?.includes('dcad-chip-trigger'))
  const panel = () => app.one(node => node.props.role === 'tabpanel' && !node.props.hidden)
  await app.settle('/account', { ...firstAccount, credit: { remain: 0 } })
  assert.match(app.text(trigger()), /积分 0/)
  assert.match(app.text(panel()), /当前账号剩余 0 积分.*账号池.*加载中/)
  trigger().props.onClick()
  app.render()
  const dialog = () => app.one(node => node.props.className === 'dcad-pop')
  assert.match(app.text(dialog()), /账号池.*加载中/)
  assert.equal(app.pending.filter(r => r.path === '/accounts').length, 1)
  assert.equal(app.pending.some(r => r.path === '/accounts/routing'), false)
  // The active account changed before the complete pool arrived.
  await app.settle('/accounts', { ok: true, activeId: 'b', accounts: [
    { id: 'b', active: true, label: 'Backup', credit: { remain: 45 } },
  ] })
  assert.match(app.text(trigger()), /积分 45/)
  assert.doesNotMatch(app.text(dialog()), /加载中|积分 0/)
  assert.match(app.text(panel()), /Backup/)
  app.unmount()
})

test.each([
  { name: 'a default outside the pool', memberIds: ['b'], candidateIds: ['b'], cooldowns: [] },
  { name: 'a candidate that is cooling down', memberIds: ['a', 'b'], candidateIds: ['a', 'b'], cooldowns: [{ id: 'a', until: Number.MAX_SAFE_INTEGER }] },
  { name: 'a different first candidate', memberIds: ['a', 'b'], candidateIds: ['b', 'a'], cooldowns: [] },
])('the composer never reports the balance of $name as the serving balance', async routing => {
  const app = harness('composer', { useProjection: () => ({ next: { provider: 'codearts-dock' } }) })
  await app.settle('/account', { ...firstAccount, routingSnapshot: { activeId: 'a', routing: { ...routing, enabled: true, environmentOverride: false } } })
  assert.equal(app.render(), null)
  await app.fail('/accounts')
  assert.doesNotMatch(app.text(app.render()), /积分 17/)
  app.unmount()
})

test('a late credential replacement with the same id invalidates the initial composer reading', async () => {
  const app = harness('composer', { useProjection: () => ({ next: { provider: 'codearts-dock' } }) })
  await app.settle('/account', firstAccount)
  assert.match(app.text(app.render()), /积分 17/)
  await app.settle('/accounts', { ok: true, activeId: 'a', accounts: [
    { id: 'a', active: true, label: 'New', creditIdentity: 'revision-b', credit: { remain: 42 } },
  ] })
  assert.match(app.text(app.render()), /积分 42/)
  assert.doesNotMatch(app.text(app.render()), /积分 17/)
  app.unmount()
})

test('leaving one viewer keeps the shared read alive until its last viewer cancels', async () => {
  const selection = { provider: 'codearts-dock' }
  const app = harness('settings', { useProjection: () => ({ next: selection }) })
  app.mountComposer()
  const shared = app.pending.filter(r => r.path === '/accounts' || r.path === '/account')
  assert.equal(shared.length, 2)
  app.one(node => node.type === 'button' && app.text(node) === '果办 OfficeAce').props.onClick()
  app.render()
  assert.ok(shared.every(r => !r.options.signal?.aborted))
  await app.settle('/account', firstAccount)
  assert.match(app.text(app.render()), /积分 17/)
  selection.provider = 'deepseek'
  app.render()
  assert.equal(shared.find(r => r.path === '/accounts')?.options.signal?.aborted, true)
  await app.settle('/accounts', { ok: true, accounts: [] })
  selection.provider = 'codearts-dock'
  assert.doesNotMatch(app.text(app.render()), /积分 17/)
  assert.equal(app.pending.filter(r => r.path === '/accounts').length, 1)
  app.unmount()
})

test('a composer refresh after a mutation ignores a stale shared read still owned by settings', async () => {
  const app = harness('settings', { useProjection: () => ({ next: { provider: 'codearts-dock' } }) })
  app.mountComposer()
  const old = app.pending.splice(0)
  app.exposed.module.__credits.creditsChanged()
  assert.deepEqual(app.pending.map(r => r.path).sort(), ['/account', '/accounts'])
  await app.settle('/account', { ...firstAccount, credit: { remain: 39 } })
  await app.settle('/accounts', { ok: true, activeId: 'a', accounts: [{ id: 'a', active: true, label: 'A' }] })
  for (const read of old) {
    assert.equal(read.options.signal?.aborted, false)
    read.resolve(read.path === '/account' ? firstAccount : read.path === '/models?view=summary' ? initialModels : { ok: true, accounts: [] })
  }
  await new Promise(setImmediate)
  app.render()
  assert.match(app.text(app.one(node => node.props.className?.includes('dcad-chip-trigger'))), /积分 39/)
  app.unmount()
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

test('the header follows only confirmed compatible updates from the installed plugin manager', () => {
  const openBundle = vi.fn()
  const close = vi.fn()
  const unsubscribe = vi.fn()
  let notify!: () => void
  const stable = { version: '99.0.0', bundle: true, prerelease: false }
  const list = { status: 'listed', installed: packageVersion, versions: [stable] }
  const check = { phase: 'checking', list }
  const pluginManager = {
    getSnapshot: () => ({ versions: { 'dsh-codearts-dock': check } }),
    subscribe(listener) { notify = listener; return unsubscribe },
  }
  const app = harness('settings', { close }, {
    get: name => name === 'pluginNavigation' ? { openBundle } : undefined,
    panels: () => [{
      module: '@deepseek-ai/dsh-client-ui-plugin-manager', options: { key: 'plugins' },
      inject: () => ({ hooks: { pluginManager } }),
    }],
  })
  const notice = () => {
    notify()
    app.render()
    return app.findAll(node => node.props.className === 'dcad-brand-update', app.one(node => node.type === 'header' && node.props.className === 'dcad-brand'))
  }
  assert.equal(notice().length, 0)
  check.phase = 'done'
  list.installed = '0.0.1'
  assert.equal(notice().length, 0)
  list.installed = packageVersion
  const excluded = [
    { ...stable, prerelease: true }, { ...stable, deprecated: 'removed' }, { ...stable, incompatible: {} },
    { ...stable, bundle: false }, { ...stable, version: packageVersion }, { ...stable, version: '0.0.1' },
  ]
  list.versions = excluded
  assert.equal(notice().length, 0)
  list.versions = [...excluded, stable]
  const [button] = notice()
  assert.equal(app.text(button), '有新版本')
  assert.equal(button.props.title, 'v99.0.0')
  assert.deepEqual(app.pending.map(request => request.path).sort(), ['/account', '/accounts', '/models?view=summary', '/status'])
  assert.equal(app.writes.length, 0)
  button.props.onClick()
  assert.deepEqual(openBundle.mock.calls, [['dsh-codearts-dock']])
  assert.equal(close.mock.calls.length, 1)
  list.versions = []
  assert.equal(notice().length, 0)
  app.unmount()
  assert.equal(unsubscribe.mock.calls.length, 1)
})

test('diagnostics can identify the running plugin even when the first status request fails', async () => {
  const app = harness()
  app.one(node => node.props.role === 'tab' && node.props.id.endsWith('-tab-diagnostics')).props.onClick()
  app.render()
  await app.fail('/status')
  const panel = app.one(node => node.props.role === 'tabpanel' && !node.props.hidden)
  assert.ok(app.text(panel).includes(`插件版本 v${packageVersion}`))
  app.unmount()
})

test('client components preserve settings and composer interactions', async () => {
const app = harness()
assert.deepEqual(app.pending.map((request) => request.path).sort(), ['/account', '/accounts', '/models?view=summary', '/status'])
const tab = (id) => app.one((node) => node.props.role === 'tab' && node.props.id.endsWith(`-tab-${id}`))
const panel = (id) => app.one((node) => node.props.role === 'tabpanel' && node.props.id.endsWith(`-panel-${id}`))
const button = (label) => app.one((node) => node.type === 'button' && app.text(node) === label)

await app.settle('/models?view=summary', { ok: true, counts: { total: 2, enabled: 2, compatible: 2 } })
assert.match(app.text(panel('account')), /加载中/)
assert.doesNotMatch(app.text(panel('account')), /还没有账号/)
tab('models').props.onClick()
app.render()
assert.equal(panel('models').props.hidden, false)
await app.settle('/models', initialModels)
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
assert.ok(app.text(panel('diagnostics')).includes(`插件版本 v${packageVersion}`))
assert.equal(report.pluginVersion, packageVersion)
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
    await features.settle(path, fixtureResponse(fixtures, path))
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
assert.match(features.text(brand), /码果驿站.*华为云码道与果办.*账号、积分与模型管理/)
const brandActions = features.one((node) => node.props.className === 'dcad-brand-actions', brand)
const starLink = features.one((node) => node.props.className === 'dcad-brand-encourage')
assert.equal(starLink.type, 'a')
assert.equal(starLink.props.href, 'https://github.com/Jensen0925/dsh-codearts-dock')
assert.equal(features.text(starLink), '点个 Star')
const starIcons = features.findAll(node => node.type === 'svg', starLink)
assert.equal(starIcons.length, 2)
assert.ok(starIcons.every(icon => icon.props['aria-hidden'] === true))
assert.equal(starIcons[1].props.className, 'dcad-brand-star')
assert.equal(features.text(brandActions), features.text(starLink))
assert.ok(!features.text(brand).includes(packageVersion))
assert.deepEqual(
  features.findAll((node) => node.props.role === 'tab').map((node) => features.text(node)),
  ['账号1', '模型4', '活动记录', '诊断'],
  'tabs follow the reference order and show live account/model counts',
)
assert.match(features.text(fp('account')), /设置低余额提醒/)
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
await drain()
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
assert.equal(chip.text(chipRow('Primary')), 'Primary首选')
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
assert.equal(chip.text(chipRow('Backup')), 'Backup首选')
assert.equal(chipRow('Backup').props['aria-busy'], false)
assert.match(chip.text(dialog()), /已切换到「Backup」/)
chip.postResponses.set('/accounts/activate', { ok: false, error: 'Switch refused' })
chipRow('Primary').props.onClick()
await new Promise(setImmediate); chip.render()
assert.equal(chipRow('Primary').props.disabled, false, 'failed account switches can be retried')
assert.equal(chip.text(chipRow('Backup')), 'Backup首选', 'failed switches keep the current account')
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
names.one(node => node.type === 'button' && names.text(node) === 'AK / SK').props.onClick()
names.render()
names.one((node) => node.type === 'input' && node.props['aria-label'] === 'Access Key ID').props.onChange({ target: { value: 'OFFLINE_NEW_AK' } })
names.render()
names.one((node) => node.type === 'input' && node.props['aria-label'] === 'Secret Access Key').props.onChange({ target: { value: 'OFFLINE_NEW_SK' } })
names.render()
names.postResponses.set('/accounts/add', { ok: true, added: true })
names.one((node) => node.type === 'form' && node.props.className === 'dcad-form').props.onSubmit({ preventDefault() {} })
await flushSettings(names, fixtures)
assert.deepEqual(names.writes.at(-1), { path: '/accounts/add', body: { ak: 'OFFLINE_NEW_AK', sk: 'OFFLINE_NEW_SK' } })
assert.ok(names.writes.some((entry) => entry.path === '/accounts/rename'), 'the account name save uses the rename route')
console.log('✓ account names use a cancelable popup, retain failed drafts, prevent duplicate saves, and keep credentials separate')

// Account import is a read-only preview of the entire confirmed batch.
const imports = harness()
await flushSettings(imports, fixtures)
const importFile = () => imports.one((node) => node.type === 'input' && node.props.type === 'file' && node.props.accept.includes('.csv'))
const importDialog = () => imports.one((node) => node.type === 'dialog' && node.props['aria-modal'] === true)
const importButton = (label) => {
  const matches = imports.findAll((node) => node.type === 'button' && imports.text(node) === label, importDialog())
  assert.equal(matches.length, 1)
  return matches[0]
}
const importText = 'OFFLINE_AK_1,OFFLINE_SK_1\nOFFLINE_AK_2,OFFLINE_SK_2'
imports.postResponses.set('/accounts/preview', { ok: true, total: 2, skipped: 1, accounts: [
  { index: 0, label: '个人', akMasked: 'OFF…ONE' },
  { index: 1, akMasked: 'OFF…TWO', existing: true },
] })
const chooseImport = async () => {
  importFile().props.onChange({ target: { value: 'credentials.csv', files: [{ text: async () => importText }] } })
  await flushSettings(imports, fixtures)
}
await chooseImport()
assert.match(imports.text(importDialog()), /将导入以下 2 个账号/)
assert.equal(imports.findAll((node) => node.type === 'li', importDialog()).length, 2)
assert.equal(imports.findAll((node) => node.type === 'input' || node.type === 'label', importDialog()).length, 0, 'the preview must not imply per-account selection')
assert.match(imports.text(importDialog()), /个人OFF…TWO.*可能更新凭证/)
assert.match(imports.text(importDialog()), /1 条记录未识别/)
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

// A renewable backup remains confirmable, with no rotation before consent.
{
  const app = harness()
  await flushSettings(app, fixtures)
  const text = JSON.stringify({ accounts: [{ label: '已过期账号' }, { label: '正常账号' }] })
  const dialog = () => app.one(node => node.type === 'dialog' && node.props['aria-modal'] === true)
  const button = (label: string) => app.one(node => node.type === 'button' && app.text(node) === label, dialog())
  app.postResponses.set('/accounts/preview', { ok: true, total: 2, accounts: [
    { index: 0, label: '已过期账号', verificationPending: true },
    { index: 1, label: '正常账号', existing: false },
  ] })
  const choose = async () => {
    app.one(node => node.type === 'input' && node.props.type === 'file').props.onChange({
      target: { value: 'accounts.json', files: [{ text: async () => text }] },
    })
    await flushSettings(app, fixtures)
  }
  await choose()
  const rows = app.findAll(node => node.type === 'li', dialog())
  assert.match(app.text(rows[0]), /已过期账号.*待验证/)
  assert.equal(app.text(rows[1]), '正常账号')
  assert.match(app.text(dialog()), /确认后将尝试续期并验证身份/)
  button('取消').props.onClick()
  app.render()
  assert.ok(!app.writes.some(write => write.path === '/accounts/import'))
  await choose()
  app.postResponses.set('/accounts/import', Response.json({ error: '账号验证失败' }, { status: 400 }))
  const confirm = button('导入 2 个').props.onClick
  const pending = confirm()
  void confirm()
  app.render()
  assert.equal(button('取消').props.disabled, true)
  dialog().props.onCancel({ preventDefault() {}, stopPropagation() {} })
  await pending
  app.render()
  assert.match(app.text(app.one(node => node.props.role === 'alert', dialog())), /账号验证失败/)
  assert.deepEqual(app.writes.filter(write => write.path === '/accounts/import'), [{ path: '/accounts/import', body: { text } }])
  app.unmount()
}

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
  { id: 'primary', creditIdentity: 'primary-key', active: true, label: 'Primary', credit: { remain: 20, expiring: 5 }, creditCheckedAt: chipCheckedAt },
  { id: 'backup', creditIdentity: 'backup-key', active: false, label: 'Backup', credit: { remain: 0 }, creditCheckedAt: chipCheckedAt },
] }
await staleChip.settle('/account', currentAccount)
await staleChip.settle('/accounts', currentPool)
const chipTrigger = () => staleChip.one((node) => node.props['aria-haspopup'] === 'dialog')
const chipRefresh = () => staleChip.one((node) => node.props.className === 'dcad-pop-refresh')
chipTrigger().props.onClick(); staleChip.render()
const creditDialog = () => staleChip.one((node) => node.props.className === 'dcad-pop')
assert.match(staleChip.text(creditDialog()), /5 积分即将到期/)
const failedRefresh = chipRefresh().props.onClick()
await staleChip.fail('/account')
await staleChip.fail('/accounts')
await failedRefresh; staleChip.render()
assert.equal(staleChip.text(chipTrigger()), '◈Primary上次积分 20')
assert.match(staleChip.text(staleChip.render()), /积分刷新失败，显示上次结果/)
assert.doesNotMatch(staleChip.text(creditDialog()), /积分即将到期/)
assert.match(staleChip.text(staleChip.render()), /5 分钟前/)
assert.equal(staleChip.text(chipRefresh()).includes('重试'), true)
const nullRefresh = chipRefresh().props.onClick()
await staleChip.settle('/account', { ...currentAccount, credit: null, creditCheckedAt: null })
await staleChip.settle('/accounts', { ok: true, accounts: currentPool.accounts.map((account) => ({ ...account, credit: null, creditCheckedAt: null })) })
await nullRefresh; staleChip.render()
assert.equal(staleChip.text(chipTrigger()), '◈Primary上次积分 20', 'an HTTP success without credit data is still a failed credit read')
const gatewayError = chipRefresh().props.onClick()
await staleChip.settle('/account', { ok: false, stage: 'gateway', error: 'offline gateway error' })
await staleChip.settle('/accounts', { ok: false, error: 'offline gateway error' })
await gatewayError; staleChip.render()
assert.equal(staleChip.text(chipTrigger()), '◈Primary上次积分 20', 'HTTP-200 error payloads must retain last successful values too')
const recovery = chipRefresh().props.onClick()
await staleChip.settle('/account', { ...currentAccount, credit: { remain: 7 }, creditCheckedAt: staleChip.controls.now })
await staleChip.settle('/accounts', { ok: true, accounts: currentPool.accounts.map((account) => ({ ...account, credit: { remain: account.id === 'primary' ? 7 : 0 } })) })
await recovery; staleChip.render()
assert.equal(staleChip.text(chipTrigger()), '◈Primary积分 7')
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
assert.equal(staleChip.text(chipTrigger()), '◈Primary积分 9', 'late background responses cannot restore an older value')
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
  assert.match(app.text(details), /需手动重试/)
  const retry = node => node.type === 'button' && app.text(node) === '重试此账号'
  assert.equal(app.findAll(retry).length, 0, 'cooling rows offer no early retry')
  const toolbar = app.one(node => node.type === 'button' && app.text(node) === '一键签到')
  assert.equal(toolbar.props.disabled, true, 'a cooling retry is not sent early from the batch action')
  assert.equal(toolbar.props.title, `最早可于 ${new Date(retryAt).toLocaleString()} 重试`)
  app.controls.now = retryAt
  app.intervals[app.intervalDelays.indexOf(30_000)]()
  app.render()
  const button = app.one(retry)
  app.postResponses.set('/checkin/claim', { ok: true, claimed: true, summary: { claimed: 1, failed: 0, partial: 0, skipped: 0, creditAmount: 100 } })
  const pending = button.props.onClick()
  button.props.onClick()
  await flushSettings(app, { ...responses, '/accounts': { ok: true, activeId: 'retry', accounts: [{
    ...responses['/accounts'].accounts[0], checkin: { claimedToday: true, claimable: false, campaigns: [] },
  }] } })
  await pending
  app.render()
  assert.deepEqual(app.writes, [{ path: '/checkin/claim', body: { id: 'retry' } }])
  assert.match(app.text(app.render()), /本轮领取 100 积分/)
  assert.match(app.text(app.one(node => node.props.key === 'retry' && node.props.className?.startsWith('dcad-pool-row'))), /已领取/)
  assert.equal(app.findAll(retry).length, 0, 'a successful refresh retires the retry button')
})

test.each([
  { label: '重试此账号', route: '/checkin/claim', body: { id: 'retry' } },
  { label: '一键签到', route: '/checkin/claim-all', body: {} },
])('successful $label retires stale claims when the account refresh fails', async ({ label, route, body }) => {
  const app = harness()
  const retryAccount = {
    id: 'retry', label: '重试账号', active: true,
    checkin: { available: true, claimable: true, claimedToday: false, campaigns: [{
      key: '34', label: '每日签到', claimable: true, claimedToday: false, amount: 125, unit: 'CREDIT',
      daily: true, retryable: true, retryState: 'ready', attemptCount: 1, maxAttempts: 3,
    }] },
  }
  const responses = {
    '/status': { ok: true, settings: {} }, '/models': initialModels, '/account': { ok: true },
    '/accounts': { ok: true, accounts: [retryAccount] },
  }
  await flushSettings(app, responses)
  const row = () => app.one(node => node.props.key === 'retry' && node.props.className?.startsWith('dcad-pool-row'))
  const button = (text: string) => app.one(node => node.type === 'button' && app.text(node) === text)
  assert.match(app.text(row()), /可领 125 积分/)
  assert.equal(button(label).props.disabled, false)
  app.postResponses.set(route, { ok: true, summary: { claimed: 1, failed: 0, partial: 0, skipped: 0, creditAmount: 125 } })
  const action = button(label).props.onClick()
  await new Promise(setImmediate)
  await app.fail('/accounts')
  await flushSettings(app, responses)
  await action
  assert.match(app.text(app.render()), /本轮领取 125 积分/)
  assert.doesNotMatch(app.text(row()), /可领 125 积分|重试此账号|可重试/)
  assert.equal(button('一键签到').props.disabled, true)
  assert.match(app.text(app.render()), /先检查全部账号/)
  assert.deepEqual(app.writes, [{ path: route, body }])
  app.unmount()
})

test('check-in restores each retry button at its deadline without waiting for a polling tick or sending a claim', async () => {
  const { vi } = await import('vitest')
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const app = harness()
    const starts = app.controls.now
    await flushSettings(app, {
      '/status': { ok: true, settings: {} }, '/account': { ok: true }, '/models': initialModels,
      '/accounts': { ok: true, accounts: [2500, 4000].map(delay => ({
        id: String(delay), label: String(delay),
        checkin: { reason: '读取福利列表超时', retryState: 'cooling', nextRetryAt: starts + delay, attemptCount: 1, campaigns: [] },
      })) },
    })
    const arrived = (ms, expected) => {
      app.controls.now += ms
      vi.advanceTimersByTime(ms)
      app.render()
      assert.deepEqual(app.findAll(node => node.type === 'button' && app.text(node) === '重试此账号').map(node => node.props.title), expected)
    }
    arrived(2499, [])
    arrived(1, ['重试领取「2500」的可领福利'])
    arrived(1500, ['重试领取「2500」的可领福利', '重试领取「4000」的可领福利'])
    assert.deepEqual(app.writes, [])
    assert.deepEqual(app.pending, [])
    app.unmount()
  } finally {
    vi.useRealTimers()
  }
})

test('partial check-in progress and terminal failures remain explicit beside retry timing', async () => {
  const app = harness()
  const retryAt = Date.now() + 60_000
  const partial = {
    id: 'partial', label: '部分账号', active: true,
    checkin: { available: true, claimable: false, claimedToday: false, amount: 1000, campaigns: [
      { key: '34', campaignId: 34, label: '每日签到', claimable: false, claimedToday: true, amount: 100, unit: 'CREDIT', daily: true },
      { key: '40', campaignId: 40, label: 'Skill创新赛每日签到礼', claimable: false, claimedToday: false, amount: 1000, unit: 'CREDIT', daily: true,
        retryState: 'cooling', retryable: true, attemptCount: 1, maxAttempts: 3, nextRetryAt: retryAt, lastError: '上游暂时不可用' },
    ] },
  }
  const stopped = {
    id: 'stopped', label: '停止重试账号', active: false,
    checkin: { available: true, claimable: false, claimedToday: false, amount: 100, campaigns: [
      { key: '34', campaignId: 34, label: '每日签到', claimable: false, claimedToday: false, amount: 100, unit: 'CREDIT', daily: true,
        retryState: 'skipped', retryable: false, attemptCount: 1, maxAttempts: 3, lastError: '活动资格已结束' },
    ] },
  }
  const responses = {
    '/status': { ok: true, settings: { dailyCheckinEnabled: false, accountAutoSwitchEnabled: false, accountPoolIds: [] } },
    '/models': initialModels,
    '/account': { ok: true, credit: { remain: 10 } },
    '/accounts': { ok: true, accounts: [partial, stopped] },
  }
  await flushSettings(app, responses)
  const row = id => app.one(node => node.props.key === id && node.props.className?.startsWith('dcad-pool-row'))
  const badge = id => app.one(node => node.props.className?.includes('dcad-checkin-badge'), row(id))
  assert.match(app.text(badge('partial')), /已签 1\/2 · 等待重试/)
  assert.match(badge('partial').props.className, /dcad-checkin-progress/)
  assert.match(app.text(row('partial')), /上游暂时不可用/)
  assert.match(app.text(badge('stopped')), /已停止重试/)
  assert.match(app.text(row('stopped')), /活动资格已结束/)
  assert.equal(app.findAll(node => node.type === 'button' && app.text(node) === '重试此账号', row('partial')).length, 0)
  assert.equal(app.findAll(node => node.type === 'button' && app.text(node) === '重试此账号', row('stopped')).length, 0)
  assert.match(app.text(app.render()), /最早可于/)

  app.controls.now = retryAt
  app.intervals[app.intervalDelays.indexOf(30_000)]()
  app.render()
  const retry = app.one(node => node.type === 'button' && app.text(node) === '重试此账号', row('partial'))
  app.postResponses.set('/checkin/claim', {
    ok: true,
    claimed: false,
    summary: { claimed: 0, partial: 0, failed: 1, skipped: 0, creditAmount: 0, nextRetryAt: retryAt + 300_000,
      failures: [{ id: 'partial', reason: '服务限流', failureKind: 'rate_limited' }] },
  })
  const request = retry.props.onClick()
  Object.assign(partial.checkin.campaigns[1], { nextRetryAt: retryAt + 300_000, attemptCount: 2, lastError: '服务限流' })
  await flushSettings(app, responses)
  await request
  app.render()
  assert.deepEqual(app.writes, [{ path: '/checkin/claim', body: { id: 'partial' } }])
  const alert = app.one(node => node.props.role === 'alert', row('partial'))
  assert.match(app.text(alert), /签到失败 · 服务限流 · 下次可重试/)
  assert.match(app.text(badge('partial')), /已签 1\/2 · 等待重试/)
  assert.match(app.text(row('partial')), /已尝试 2\/3 次/)
  assert.equal(app.findAll(node => node.type === 'button' && app.text(node) === '重试此账号').length, 0)
})

test('batch check-in reports partial causes without exposing upstream text or claiming other accounts on retry', async () => {
  const app = harness()
  const responses = {
    '/status': { ok: true, settings: { dailyCheckinEnabled: true } },
    '/models': initialModels, '/account': { ok: true },
    '/accounts': { ok: true, accounts: [
      { id: 'daily', label: '每日账号', active: true, checkin: { claimable: true } },
      { id: 'other', label: '其他账号', checkin: { claimedToday: true } },
    ] },
  }
  await flushSettings(app, responses)
  const button = (label: string) => app.one(node => node.type === 'button' && app.text(node) === label)
  app.postResponses.set('/checkin/claim-all', { ok: true, summary: {
    claimed: 0, partial: 1, failed: 0, skipped: 1, creditAmount: 60, nextRetryAt: app.controls.now - 1,
    failures: [{ id: 'daily', failureKind: 'network', reason: 'RAW_ERROR' }, { id: 'daily', failureKind: 'network', reason: 'RAW_ERROR' }],
  } })
  const request = button('一键签到').props.onClick()
  const refreshed = { ...responses, '/accounts': { ok: true, accounts: [
    { ...responses['/accounts'].accounts[0], checkin: { claimable: true, campaigns: [
      { label: '每日签到', daily: true, retryState: 'ready', claimable: true, attemptCount: 1 },
      { label: '手动奖励', daily: false, retryState: 'ready', claimable: true, attemptCount: 1 },
    ] } },
    responses['/accounts'].accounts[1],
  ] } }
  await flushSettings(app, refreshed)
  await request
  const notice = app.one(node => node.props.role === 'status' && app.text(node).includes('本轮签到'))
  assert.match(app.text(notice), /部分完成 1 · 失败 0 · 跳过 1 · 本轮领取 60 积分 · 可重试 · 网络异常 · 展开账号的签到状态/)
  assert.doesNotMatch(app.text(notice), /RAW_ERROR|下次可重试/)
  const details = app.one(node => node.props.className === 'dcad-checkin-details')
  assert.match(app.text(details), /每日签到.*北京时间 09:00 起自动重试/)
  assert.match(app.text(details), /手动奖励.*需手动重试/)
  app.postResponses.set('/checkin/claim', { ok: true, summary: { claimed: 0, partial: 1, failed: 0, skipped: 0, creditAmount: 15 }, reason: '网络超时' })
  const retry = button('重试此账号').props.onClick()
  await flushSettings(app, refreshed)
  await retry
  assert.deepEqual(app.writes, [{ path: '/checkin/claim-all', body: {} }, { path: '/checkin/claim', body: { id: 'daily' } }])
  const feedback = app.one(node => node.props.className === 'dcad-pool-feedback')
  assert.match(app.text(feedback), /部分完成 · 本轮领取 15 积分 · 网络超时/)
})

test('low-credit alerts are opt-in, local and skip stale or unknown balances', async () => {
  const data = new Map<string, string>()
  const localStorage = { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => data.set(key, value) }
  const responses = {
    '/status': { ok: true, settings: {} }, '/models': initialModels, '/account': { ok: true },
    '/accounts': { ok: true, accounts: [
      { id: 'low', label: '低', active: true, credit: { remain: 9.99, expiring: 5 } },
      { id: 'limit', label: '边界', credit: { remain: 10, expiring: 4 } },
      { id: 'unknown', label: '未知', credit: null },
    ] },
  }
  const app = harness('settings', {}, { localStorage })
  await flushSettings(app, responses)
  const alerts = (instance = app) => instance.one(node => node.props.className === 'dcad-credit-alerts')
  const change = (value: string, instance = app) => {
    instance.one(node => node.type === 'input', alerts(instance)).props.onChange({ target: { value } })
    instance.render()
    instance.one(node => node.type === 'form', alerts(instance)).props.onSubmit({ preventDefault() {} })
    instance.render()
  }
  assert.match(app.text(alerts()), /2 个账号共 9 积分即将到期/)
  const lowRow = () => app.one(node => node.props.key === 'low' && node.props.className?.startsWith('dcad-pool-row'))
  assert.match(app.text(lowRow()), /5 积分即将到期/)
  assert.doesNotMatch(app.text(alerts()), /余额偏低/)
  change('-10')
  assert.match(app.text(alerts()), /请输入非负数/)
  assert.equal(data.size, 0)
  change('10')
  assert.match(app.text(alerts()), /1 个账号余额偏低/)
  assert.deepEqual([...data], [['dsh-codearts-dock.lowCreditThreshold', '10']])
  assert.equal(app.writes.length, 0)
  const restored = harness('settings', {}, { localStorage })
  await flushSettings(restored, responses)
  assert.match(restored.text(alerts(restored)), /1 个账号余额偏低/)
  app.intervals[0]()
  await app.fail('/accounts')
  assert.doesNotMatch(app.text(alerts()), /余额偏低|积分即将到期/)
  assert.match(app.text(lowRow()), /上次结果/)
  assert.doesNotMatch(app.text(lowRow()), /余额偏低|积分即将到期/)
  change('0', restored)
  assert.doesNotMatch(restored.text(alerts(restored)), /余额偏低/)
  const disabled = harness()
  await flushSettings(disabled, responses)
  change('10', disabled)
  assert.match(disabled.text(alerts(disabled)), /只在当前窗口有效/)
  assert.match(disabled.text(alerts(disabled)), /1 个账号余额偏低/)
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
  assert.match(latest(app.confirmations), /全部 2 条/, 'clearing affects all local records even when filtered')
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
  assert.equal(app.findAll(node => node.type === 'select', panel()).length, 0)
  const reload = button('刷新记录').props.onClick()
  await app.settle('/activities', { ok: true, records }); await reload
  assert.equal(filter('活动类型').props.value, 'all')
  assert.equal(filter('活动结果').props.value, 'all')
  app.unmount()
})

test('activity folds only consecutive events on the same local day and counts events before folding', async () => {
  const app = harness()
  app.one(node => node.props.role === 'tab' && node.props.id.endsWith('-tab-activity')).props.onClick()
  app.render()
  const at = new Date(2026, 11, 2, 0, 4).getTime()
  const failure = (minutes: number) => ({
    id: String(minutes), at: at - minutes * 60_000, action: 'models.request', category: 'models',
    status: 'error', details: { reason: 'network', phase: 'partial' },
  })
  const records = [
    failure(0), failure(1),
    { id: 'saved', at: at - 120_000, action: 'settings.save', category: 'system', status: 'success', details: {} },
    failure(3), failure(5),
    { id: 'checkin', at: at - 420_000, action: 'checkin.auto', category: 'checkin', status: 'warning', details: { failed: 1, skipped: 0 } },
  ]
  await app.settle('/activities', { ok: true, records })
  const panel = () => app.one(node => node.props.id?.endsWith('-panel-activity'))
  const select = (index: number, value: string) => {
    app.findAll(node => node.type === 'select', panel())[index].props.onChange({ target: { value } })
    app.render()
  }
  assert.match(app.text(panel()), /共 6 条/)
  assert.equal(app.one(node => node.props.role === 'region', panel()).props.tabIndex, 0)
  select(1, 'issues')
  assert.match(app.text(panel()), /显示 5 \/ 6 条/)
  const days = app.findAll(node => node.type === 'ol', panel())
  assert.equal(days.length, 2)
  assert.deepEqual(days.map(day => app.findAll(node => node.type === 'li', day).length), [2, 2])
  assert.match(app.text(days[0]), /共 2 次.*网络异常.*已收到部分输出/)
  assert.match(app.text(days[1]), /模型调用异常.*部分异常.*1 项失败/)
  assert.doesNotMatch(app.text(days[1]), /跳过 0/)
  const repeated = app.one(node => node.type === 'details', panel())
  assert.deepEqual(app.findAll(node => node.type === 'time', repeated).map(node => node.props.dateTime),
    records.slice(0, 2).map(record => new Date(record.at).toISOString()))
  select(0, 'models')
  assert.match(app.text(panel()), /显示 4 \/ 6 条/)
  assert.equal(app.findAll(node => node.type === 'li', panel()).length, 3)
  select(0, 'account')
  assert.match(app.text(panel()), /没有符合筛选条件/)
  app.one(node => node.type === 'button' && app.text(node) === '重置筛选', panel()).props.onClick()
  app.render()
  assert.match(app.text(panel()), /共 6 条.*保存偏好设置/)
  assert.equal(app.findAll(node => node.type === 'li', panel()).length, 5)
  assert.equal(app.writes.length, 0)
  app.unmount()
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
  openModelEditor(app)
  await app.settle('/models', modelContextFixture(context, contextLimit))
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

test('model rows keep switches, reasoning and tests directly accessible in three lines', async () => {
  const { app } = await modelContextHarness()
  const row = app.one(node => node.props.key === 'reasoner' && node.props.className === 'dcad-model')
  const [head, details, tools] = row.props.children
  assert.equal(app.findAll(node => node.type === 'details', row).length, 0)
  assert.equal(head.props.className, 'dcad-model-head')
  assert.deepEqual(app.findAll(node => node.type === 'label', head).map(app.text), ['图片', '可关闭思考'])
  assert.equal(details.props.className, 'dcad-model-details')
  assert.equal(app.one(node => node.type === 'select', details).props['aria-label'], '默认推理强度 — Reasoner')
  assert.equal(tools.props.className, 'dcad-model-tools')
  assert.equal(app.one(node => node.type === 'select', tools).props['aria-label'], '上下文长度 — Reasoner')
  assert.deepEqual(app.findAll(node => node.type === 'button', tools).map(app.text), ['测试模型'])
})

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
    body: { selectionRevision: 'rev-1', catalogRevision: 'roster-1', enabledIds: ['reasoner', 'coder'], overrides: {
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
  assert.equal(testButton().props['aria-haspopup'], undefined)
  let finishTest: (value: unknown) => void = () => {}
  app.postResponses.set('/models/test', new Promise((resolve) => { finishTest = resolve }))
  const testing = testButton().props.onClick()
  assert.equal(app.writes.length, 1, 'one click immediately starts a single availability request')
  app.render()
  assert.equal(app.findAll(node => node.type === 'dialog').length, 0)
  assert.equal(app.confirmations.length, 0)
  assert.match(app.text(testButton()), /测试中/)
  assert.equal(testButton().props.disabled, true, 'the in-flight test cannot be submitted twice')
  testButton().props.onClick()
  assert.equal(app.writes.length, 1, 'a repeated click cannot trigger a second request')
  assert.deepEqual(latest(app.writes), {
    path: '/models/test',
    body: { modelId: 'reasoner', overrides: { images: true, allowOff: false, defaultStrength: 'max', context: 131072 }, reviewedModel: { name: 'Reasoner', ratio: '0.7x' } },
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
  assert.match(app.text(app.render()), /✗ 测试失败（0\.06s）.*MODEL_UNAVAILABLE/)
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
  openModelEditor(app)
  await app.settle('/models', { ...initialModels, models: limits.map((limit) => ({
    id: `limit-${limit}`, name: `Limit ${limit}`, strengths: [], supportsImages: false,
    context: limit, maxOutput: 16384, defaults: { context: limit, maxOutput: 16384 }, overrides: null,
  })) })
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

test('a catalog of only short windows leaves an empty Models tab without test actions', async () => {
  const { app, button } = await modelContextHarness(undefined, 65536)
  assert.equal(app.findAll(node => node.props.className === 'dcad-model-check').length, 0)
  assert.match(app.text(app.render()), /已勾选 0 \/ 0 个.*当前目录暂无可用模型/)
  assert.equal(button('测试启用模型').props.disabled, true)
  assert.equal(button('重读模型目录').props.disabled, false)
  assert.equal(app.writes.length, 0)
  app.unmount()
})

test('CodeArts hides unavailable rows in the Models tab and preserves their saved choices', async () => {
  const app = harness()
  const fixture = modelContextFixture()
  const hidden = { ...fixture.models[1], id: 'hidden', name: 'Hidden', displayEnabled: false, overrides: { images: true } }
  const models = [...fixture.models, hidden]
  const tab = () => app.one(node => node.props.role === 'tab' && node.props.id.endsWith('-tab-models'))
  await app.settle('/models?view=summary', { ok: true, editorTotal: 2, counts: { total: 3, enabled: 2, compatible: 2 } })
  assert.equal(app.text(tab()), '模型2')
  openModelEditor(app)
  await app.settle('/models', { ...fixture, models, enabledIds: ['reasoner', 'hidden'], testSource: 'env' })
  assert.equal(app.text(tab()), '模型2')
  assert.match(app.text(app.render()), /已勾选 1 \/ 2 个/)
  assert.match(app.text(app.render()), /聊天可选 2 个/)
  assert.deepEqual(app.findAll(node => node.props.className === 'dcad-model-check').map(node => node.props.title), ['reasoner', 'coder'])
  const button = (label: string) => app.one(node => node.type === 'button' && app.text(node) === label)
  button('测试启用模型').props.onClick()
  app.render()
  const preview = app.text(app.one(node => node.type === 'dialog'))
  assert.match(preview, /Reasoner/)
  assert.doesNotMatch(preview, /Hidden|Coder/)
  button('取消').props.onClick()
  app.render()
  app.one(node => node.props['aria-label'] === 'Coder').props.onChange({ target: { checked: true } })
  app.render()
  const saving = button('保存模型配置').props.onClick()
  await new Promise(setImmediate)
  await app.settle('/models', { ...fixture, models })
  await saving
  assert.deepEqual(latest(app.writes).body.enabledIds, ['reasoner', 'coder', 'hidden'])
  assert.deepEqual(latest(app.writes).body.overrides.hidden, { images: true })
  app.unmount()
})

test('a hidden compatible CodeArts model counts for saving without becoming a batch target', async () => {
  const app = harness()
  const fixture = modelContextFixture()
  const models = [fixture.models[0], { ...fixture.models[1], displayEnabled: false }]
  openModelEditor(app)
  await app.settle('/models', { ...fixture, models, testSource: 'env' })
  app.one(node => node.props['aria-label'] === 'Reasoner').props.onChange({ target: { checked: false } })
  app.render()
  const button = (label: string) => app.one(node => node.type === 'button' && app.text(node) === label)
  assert.match(app.text(app.render()), /已勾选 0 \/ 1 个保存后可选 1 个/)
  assert.equal(button('测试启用模型').props.disabled, true)
  assert.equal(button('保存模型配置').props.disabled, false)
  const saving = button('保存模型配置').props.onClick()
  await new Promise(setImmediate)
  await app.settle('/models', { ...fixture, models, enabledIds: ['coder'] })
  await saving
  assert.deepEqual(latest(app.writes).body.enabledIds, ['coder'])
  app.unmount()
})

test('a visibility-only catalog refresh preserves the CodeArts draft until review or restoration', async () => {
  const { app, select, change, button } = await modelContextHarness()
  const before = modelContextFixture()
  change('131072')
  app.intervals[0]()
  await app.settle('/models', { ...before, catalogRevision: 'hidden',
    models: [{ ...before.models[0], displayEnabled: false }, before.models[1]] })
  app.render()
  assert.match(app.text(app.render()), /已保留草稿/)
  assert.equal(button('放弃修改').props.disabled, false)
  app.controls.confirmAnswer = false
  button('在最新配置上核对修改').props.onClick()
  assert.match(latest(app.confirmations), /1 个模型已隐藏或下架/)
  assert.match(app.text(app.render()), /已保留草稿/)
  app.intervals[0]()
  await app.settle('/models', before)
  assert.equal(select().props.value, 131072)
  assert.equal(button('保存模型配置').props.disabled, false)
  assert.equal(app.writes.length, 0)
  app.unmount()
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
    openModelEditor(app)
    await app.settle('/models', { ...initialModels, models: [{
      ...initialModels.models[0], strengths, declaredStrengths, defaultStrength: strengths[0] ?? null,
      declaredDefaultStrength: 'off', allowOff: false, overrides: { allowOff: false },
    }] })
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
      await app.settle(path, fixtureResponse(responses, path))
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
    'dcad-pool-card-head', 'dcad-pool-routing-hint', 'dcad-pool-modebar', 'dcad-credit-alerts', 'dcad-pool-toolbar', 'dcad-pool-table',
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
      await app.settle(path, fixtureResponse(responses, path))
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

  app.postResponses.set('/checkin/claim-all', { ok: true, summary: { claimed: 1, partial: 1, failed: 1, skipped: 0, creditAmount: 125, nextRetryAt: app.controls.now + 60_000, failures: [{ id: 'primary' }, { id: 'primary' }, { id: 'backup' }] } })
  await save(() => button('一键签到').props.onClick())
  assert.match(app.text(panel()), /全部完成 1 · 部分完成 1 · 失败 1 · 跳过 0 · 本轮领取 125 积分 · 下次可重试/)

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
  const switches = app.findAll(node => node.type === 'button' && app.text(node) === '切换', panel())
  assert.equal(switches.length, 2)
  assert.ok(switches.every(node => node.props.disabled))
  assert.equal(app.findAll(node => node.props.className?.includes('dcad-pool-row-current'), panel()).length, 0)
  assert.doesNotMatch(app.text(panel()), /并发与排队|本地并发/)
  assert.equal(app.writes.length, 0)
})

test('the account tab keeps switch and remove together and supports reversible enrollment', async () => {
  const { app, panel, button, responses, drain } = await routingHarness({
    settings: { accountAutoSwitchEnabled: true, accountPoolIds: ['primary'] },
  })
  const rows = () => app.findAll(node => node.props.className?.startsWith('dcad-pool-row'), panel())
  assert.match(app.text(panel()), /新请求首选 主账号 · 暂无备用/)
  for (const [index, label] of ['切换', '加入并切换'].entries()) {
    const actions = app.one(node => node.props.className === 'dcad-pool-actions', rows()[index])
    assert.deepEqual(actions.props.children.map(node => [node.type, app.text(node)]), [
      ['button', label], ['button', '移除'],
    ])
  }
  app.controls.confirmAnswer = false
  app.one(node => node.props['aria-label'] === '移除：备用账号', rows()[1]).props.onClick()
  assert.match(latest(app.confirmations), /移除/)
  assert.equal(app.writes.length, 0, 'canceling removal leaves the account untouched')
  app.controls.confirmAnswer = true
  const rules = app.one(node => node.props.id === 'dcad-pool-routing-description')
  assert.equal(rules.type, 'details')
  assert.ok(!rules.props.open)
  const update = (id: string, members: string[]) => {
    responses['/status'].settings.accountPoolIds = members
    responses['/accounts'].activeId = id
    responses['/accounts'].accounts = responses['/accounts'].accounts.map(account => ({ ...account, active: account.id === id }))
  }
  app.postResponses.set('/accounts/activate', { ok: true, activeId: 'backup', joined: true, undoToken: 'once' })
  const joining = button('加入并切换').props.onClick()
  update('backup', ['primary', 'backup'])
  await drain(); await joining; app.render()
  assert.deepEqual(latest(app.writes), { path: '/accounts/activate', body: { id: 'backup', joinPool: true } })
  assert.equal(rows()[0].props.key, 'backup')
  assert.match(app.text(panel()), /新请求首选 备用账号 · 1 个备用/)
  app.postResponses.set('/accounts/activate', { ok: true, activeId: 'primary', undone: true })
  const undoing = button('撤销切换').props.onClick()
  update('primary', ['primary'])
  await drain(); await undoing; app.render()
  assert.equal(rows()[0].props.key, 'primary')
  assert.deepEqual(latest(app.writes), { path: '/accounts/activate', body: { undoToken: 'once' } })
  assert.match(app.text(panel()), /已恢复切换前的选择/)
  assert.doesNotMatch(app.text(panel()), /撤销切换/)
})

test('the composer separates the default, preferred and last global request, and sends an explicit undo', async () => {
  const app = harness('composer', { useProjection: () => ({ next: { provider: 'codearts-dock' } }) })
  const at = app.controls.now - 12000
  const rows = [{ id: 'a', label: '个人', credit: { remain: 20 } }, { id: 'b', label: '工作', credit: { remain: 51 } }]
  const load = async (activeId: string, memberIds: string[], environmentOverride = false) => {
    const active = rows.find(row => row.id === activeId)!
    await app.settle('/account', environmentOverride ? { ok: true, source: 'env', credit: { remain: 99 } }
      : { ok: true, source: 'file', accountId: activeId, credit: active.credit })
    await app.settle('/accounts', { ok: true, activeId, accounts: rows.map(row => ({ ...row, active: row.id === activeId })),
      routing: { enabled: true, memberIds, environmentOverride,
        lastRequest: { source: 'file', accountId: 'a', at }, lastSwitch: { fromId: 'a', toId: 'b', reason: 'selection', at } } })
    app.render()
  }
  await load('a', ['b'])
  const trigger = () => app.one(node => node.props['aria-haspopup'] === 'dialog')
  assert.match(app.text(trigger()), /工作积分 51/)
  trigger().props.onClick(); app.render()
  const dialog = () => app.one(node => node.props.role === 'dialog')
  assert.deepEqual(app.pending.map(request => request.path), ['/accounts/routing'], 'opening the panel only asks for local routing state')
  assert.match(app.text(dialog()), /新请求首选 工作 · 暂无备用/)
  assert.match(app.text(dialog()), /全局最近请求 · 个人/)
  assert.match(app.text(dialog()), /个人 → 工作/)
  assert.doesNotMatch(app.text(dialog()), /当前选用|本次对话/)
  app.postResponses.set('/accounts/activate', { ok: true, activeId: 'a', joined: true, undoToken: 'revert' })
  app.one(node => node.props['aria-label'] === '将个人加入账号池并设为首选').props.onClick()
  await new Promise(setImmediate)
  assert.deepEqual(latest(app.writes).body, { id: 'a', joinPool: true })
  await load('a', ['a', 'b'])
  await app.settle('/accounts/routing', { ok: true, activeId: 'a', routing: { enabled: true, memberIds: ['b'] } })
  assert.match(app.text(trigger()), /个人积分 20/)
  app.postResponses.set('/accounts/activate', { ok: true, activeId: 'a', undone: true })
  const undo = app.one(node => node.type === 'button' && app.text(node) === '撤销切换').props.onClick()
  await new Promise(setImmediate)
  await load('a', ['b']); await undo
  assert.deepEqual(latest(app.writes).body, { undoToken: 'revert' })
  assert.match(app.text(trigger()), /工作积分 51/)
  const refresh = app.one(node => node.props.className === 'dcad-pop-refresh').props.onClick()
  await load('a', ['b'], true); await refresh
  assert.match(app.text(trigger()), /环境凭证积分 99/)
  assert.match(app.text(dialog()), /环境变量凭证优先/)
  assert.ok(app.findAll(node => node.props.className === 'dcad-pop-switch').every(node => node.props.disabled))
})

test('opening the panel refreshes the latest global request and observes temporary cooldowns without rechecking credits', async () => {
  const app = harness('composer', { useProjection: () => ({ next: { provider: 'codearts-dock' } }) })
  const routing = { enabled: true, memberIds: ['a', 'b'] }
  const accounts = [{ id: 'a', label: '个人', active: true, credit: { remain: 20 } }, { id: 'b', label: '工作', credit: { remain: 51 } }]
  await app.settle('/account', { ok: true, source: 'file', accountId: 'a', credit: accounts[0].credit })
  await app.settle('/accounts', { ok: true, activeId: 'a', accounts, routing })
  const trigger = () => app.one(node => node.props['aria-haspopup'] === 'dialog')
  trigger().props.onClick(); app.render()
  await app.settle('/accounts/routing', { ok: true, activeId: 'a', routing: { ...routing,
    lastRequest: { accountId: 'b', source: 'file', at: app.controls.now },
    cooldowns: [{ id: 'a', reason: 'rate_limited', until: app.controls.now + 30000 }],
  } })
  assert.equal(app.pending.length, 0)
  assert.match(app.text(trigger()), /工作积分 51/)
  assert.match(app.text(app.render()), /全局最近请求 · 工作/)
  assert.match(app.text(app.render()), /备用账号暂不可用/)
  app.controls.now += 30001
  app.intervals.at(-1)!(); app.render()
  assert.match(app.text(trigger()), /个人积分 20/)
})

test('the composer uses server candidate order even when cached account rows are sorted differently', async () => {
  const app = harness('composer', { useProjection: () => ({ next: { provider: 'codearts-dock' } }) })
  const accounts = ['a', 'b', 'c'].map((id, index) => ({ id, label: id, credit: { remain: index + 1 } }))
  await app.settle('/account', { ok: true, source: 'file', accountId: 'a', credit: accounts[0].credit })
  const routing = {
    enabled: true, memberIds: ['b', 'c'], candidateIds: ['c', 'b'],
    cooldowns: [{ id: 'c', until: app.controls.now + 30000 }],
  }
  await app.settle('/accounts', { ok: true, activeId: 'a', accounts, routing })
  const trigger = () => app.one(node => node.props['aria-haspopup'] === 'dialog')
  assert.match(app.text(trigger()), /b积分 2/)
  trigger().props.onClick(); app.render()
  await app.settle('/accounts/routing', { ok: true, activeId: 'a', routing })
  app.controls.now += 30001
  app.intervals.at(-1)!(); app.render()
  assert.match(app.text(trigger()), /c积分 3/)
  assert.match(app.text(app.render()), /新请求首选 c.*候选账号将在发送前核对模型和预算/)
  app.unmount()
})

test.each([true, false])('opening the composer follows a switch in another window (account cached: %s)', async cached => {
  const app = harness('composer', { useProjection: () => ({ next: { provider: 'codearts-dock' } }) })
  const first = { id: 'a', label: '甲', credit: { remain: 80 } }
  const second = { id: 'b', label: '乙', credit: { remain: 25 } }
  const routing = { enabled: false, memberIds: [], environmentOverride: false }
  await app.settle('/account', { ok: true, source: 'file', accountId: first.id, credit: first.credit })
  await app.settle('/accounts', { ok: true, activeId: first.id, accounts: cached ? [first, second] : [first], routing })
  const trigger = () => app.one(node => node.props.className?.includes('dcad-chip-trigger'))
  trigger().props.onClick(); app.render()
  const current = { ...routing, lastRequest: { accountId: second.id, source: 'file', at: app.controls.now } }
  await app.settle('/accounts/routing', { ok: true, activeId: second.id, routing: current })
  assert.deepEqual(app.pending.map(r => r.path), ['/account', '/accounts'])
  assert.doesNotMatch(app.text(trigger()), /甲|80/)
  if (cached) assert.match(app.text(app.render()), /新请求首选 乙.*全局最近请求 · 乙/)
  await app.settle('/account', { ok: true, source: 'file', accountId: second.id, credit: { remain: 19 } })
  await app.settle('/accounts', { ok: true, activeId: second.id, accounts: [first, second], routing: current })
  assert.match(app.text(trigger()), /乙积分 19/)
  assert.match(app.text(app.render()), /新请求首选 乙.*全局最近请求 · 乙/)
  assert.equal(app.pending.length, 0)
  app.unmount()
})

test.each([true, false])('opening the composer follows a newly enrolled account without a switch (default readable: %s)', async readable => {
  const app = harness('composer', { useProjection: () => ({ next: { provider: 'codearts-dock' } }) })
  const first = { id: 'a', label: '甲', credit: { remain: 80 } }
  const second = { id: 'b', label: '乙', credit: { remain: 25 } }
  const account = { ok: true, source: 'file', accountId: first.id, credit: first.credit }
  const routing = { enabled: true, memberIds: [second.id], cooldowns: [] }
  await app.settle('/account', account)
  await app.settle('/accounts', { ok: true, activeId: first.id, accounts: [first], routing: { enabled: true, memberIds: [first.id] } })
  const trigger = () => app.one(node => node.props['aria-haspopup'] === 'dialog')
  trigger().props.onClick(); app.render()
  await app.settle('/accounts/routing', { ok: true, activeId: first.id, routing })
  assert.deepEqual(app.pending.map(r => r.path), ['/account', '/accounts'])
  assert.doesNotMatch(app.text(app.render()), /均在冷却中|没有有效的入池账号|新请求首选 甲|积分 80/)
  await app.settle('/account', readable ? account : { ok: false, stage: 'credentials' })
  await app.fail('/accounts')
  assert.doesNotMatch(app.text(app.render()), /均在冷却中|没有有效的入池账号|新请求首选 甲|80/)
  const refresh = app.one(node => node.props.className === 'dcad-pop-refresh').props.onClick()
  await app.settle('/account', account)
  await app.settle('/accounts', { ok: true, activeId: first.id, accounts: [first, second], routing })
  await refresh
  assert.match(app.text(trigger()), /乙积分 25/)
  assert.match(app.text(app.render()), /新请求首选 乙/)
  assert.equal(app.pending.length, 0)
  app.unmount()
})

test('a newer full read or unmount prevents late composer routing from starting another read', async () => {
  const app = harness('composer', { useProjection: () => ({ next: { provider: 'codearts-dock' } }) })
  const account = { ok: true, source: 'file', accountId: 'a', credit: { remain: 80 } }
  const routing = { enabled: false, memberIds: [] }
  const pool = { ok: true, activeId: 'a', routing, accounts: [{ id: 'a', label: '甲', credit: account.credit }] }
  await app.settle('/account', account)
  await app.settle('/accounts', pool)
  const toggle = () => { app.one(node => node.props['aria-haspopup'] === 'dialog').props.onClick(); app.render() }
  toggle()
  const refresh = app.one(node => node.props.className === 'dcad-pop-refresh').props.onClick()
  await app.settle('/account', { ...account, credit: { remain: 71 } })
  await app.settle('/accounts', pool)
  await refresh
  await app.settle('/accounts/routing', { ok: true, activeId: 'b', routing })
  assert.match(app.text(app.render()), /积分 71.*新请求首选 甲/)
  assert.equal(app.pending.length, 0)
  toggle(); toggle()
  const pending = latest(app.pending)
  app.unmount()
  assert.equal(pending.options.signal?.aborted, true)
  pending.resolve({ ok: true, activeId: 'b', routing })
  await new Promise(setImmediate)
  assert.deepEqual(app.pending.map(r => r.path), ['/accounts/routing'])
})

test('composer uses the serving local pool row when the status read falls back to the desktop client', async () => {
  const app = harness('composer', { useProjection: () => ({ next: { provider: 'codearts-dock' } }) })
  const accounts = [
    { id: 'a', label: '个人', active: true, credit: { remain: 20 } },
    { id: 'b', label: '工作', credit: { remain: 51 } },
  ]
  await app.settle('/account', { ok: true, source: 'codearts', accountId: 'desktop', credit: { remain: 999 } })
  await app.settle('/accounts', { ok: true, activeId: 'a', accounts,
    routing: { enabled: true, memberIds: ['b'], environmentOverride: false } })
  const trigger = () => app.one(node => node.props['aria-haspopup'] === 'dialog')
  assert.match(app.text(trigger()), /工作积分 51/)
  assert.doesNotMatch(app.text(trigger()), /999|桌面客户端/)
  trigger().props.onClick(); app.render()
  assert.deepEqual(app.pending.map(request => request.path), ['/accounts/routing'])
  await app.settle('/accounts/routing', { ok: true, activeId: 'a', routing: { enabled: true, memberIds: ['b'], environmentOverride: false } })
  assert.match(app.text(app.render()), /新请求首选 工作/)
  assert.doesNotMatch(app.text(app.render()), /999/)
  app.unmount()
})

test('composer explains when environment credentials fall back to the selected local account', async () => {
  const app = harness('composer', { useProjection: () => ({ next: { provider: 'codearts-dock' } }) })
  const accounts = [
    { id: 'a', label: '个人', active: true, credit: { remain: 20 } },
    { id: 'b', label: '工作', credit: { remain: 51 } },
  ]
  const routing = { enabled: true, memberIds: ['b'], environmentOverride: true }
  await app.settle('/account', { ok: true, source: 'file', accountId: 'a', credit: { remain: 20 } })
  await app.settle('/accounts', { ok: true, activeId: 'a', accounts, routing })
  const trigger = () => app.one(node => node.props['aria-haspopup'] === 'dialog')
  assert.match(app.text(trigger()), /个人积分 20/)
  assert.doesNotMatch(app.text(trigger()), /工作积分 51/)
  trigger().props.onClick(); app.render()
  assert.deepEqual(app.pending.map(request => request.path), ['/accounts/routing'])
  await app.settle('/accounts/routing', { ok: true, activeId: 'a', routing })
  assert.match(app.text(app.render()), /环境变量凭证不可用，已回退到「个人」/)
  assert.match(app.text(app.render()), /本机账号切换仍暂停/)
  app.unmount()
})

test('the acknowledged enrollment is reversible even when the subsequent account reads both fail', async () => {
  const app = harness('composer', { useProjection: () => ({ next: { provider: 'codearts-dock' } }) })
  const routing = { enabled: true, memberIds: ['a'] }
  const accounts = [{ id: 'a', label: '甲', active: true, credit: { remain: 20 } }, { id: 'b', label: '乙', credit: { remain: 55 } }]
  await app.settle('/account', { ok: true, source: 'file', accountId: 'a', credit: accounts[0].credit })
  await app.settle('/accounts', { ok: true, activeId: 'a', accounts, routing })
  const trigger = () => app.one(node => node.props['aria-haspopup'] === 'dialog')
  trigger().props.onClick(); app.render()
  await app.settle('/accounts/routing', { ok: true, activeId: 'a', routing })
  app.postResponses.set('/accounts/activate', { ok: true, activeId: 'b', joined: true, undoToken: 'undo',
    routing: { enabled: true, memberIds: ['a', 'b'] } })
  app.one(node => node.props['aria-label'] === '将乙加入账号池并设为首选').props.onClick()
  await new Promise(setImmediate)
  await app.fail('/account')
  await app.fail('/accounts')
  assert.match(app.text(app.render()), /新请求首选 乙/)
  assert.doesNotMatch(app.text(trigger()), /20/)
  assert.match(app.text(app.render()), /撤销切换/)
})

test('availability tests send one plain request regardless of model capability settings', async () => {
  const { app, testButton } = await modelContextHarness()
  app.postResponses.set('/models/test', { ok: true, elapsedMs: 10 })
  await testButton().props.onClick()
  app.render()
  assert.equal(app.writes.length, 1)
  assert.equal(app.findAll((node) => node.props['data-capability-key'] || node.props.className?.startsWith('dcad-test')).length, 0)
  assert.doesNotMatch(app.text(app.render()), /逐项测试模型能力|文本回复|图片理解|工具结果回传|重新测试|项通过/)
  assert.deepEqual(Object.keys(latest(app.writes).body).sort(), ['modelId', 'overrides', 'reviewedModel'])
  const reasoner = app.one((node) => node.props.className?.startsWith('dcad-model') && node.props.key === 'reasoner')
  const images = app.one((node) => node.type === 'label' && node.props.className?.startsWith('dcad-model-flag') && app.text(node) === '图片', reasoner)
  app.one((node) => node.type === 'input', images).props.onChange({ target: { checked: false } })
  app.render(); app.render()
  await testButton().props.onClick()
  app.render()
  assert.equal(app.writes.length, 2, 'retesting sends exactly one additional request')
  assert.deepEqual(Object.keys(latest(app.writes).body).sort(), ['modelId', 'overrides', 'reviewedModel'])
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

test('reverted CodeArts controls follow newer saved settings without losing unrelated edits', async () => {
  const { app, button, change, select } = await modelContextHarness()
  change('131072')
  const coder = () => app.one(node => node.type === 'input' && node.props['aria-label'] === 'Coder')
  const effort = () => app.one(node => node.type === 'select' && node.props['aria-label'] === '默认推理强度 — Reasoner')
  for (const [checked, value] of [[false, 'high'], [true, 'max']] as const) {
    coder().props.onChange({ target: { checked } })
    effort().props.onChange({ target: { value } })
    app.render()
  }
  const fixture = modelContextFixture()
  const refreshing = button('重读模型目录').props.onClick()
  await app.settle('/refresh', { ok: true })
  await app.settle('/models', {
    ...fixture, enabledIds: ['reasoner'], models: fixture.models.map(model => model.id === 'reasoner'
      ? { ...model, defaultStrength: 'high', overrides: { ...model.overrides, defaultStrength: 'high' } }
      : model),
  })
  await refreshing
  app.render()
  assert.equal(effort().props.value, 'high')
  assert.equal(coder().props.checked, false)
  assert.equal(Number(select().props.value), 131072)
  assert.equal(button('保存模型配置').props.disabled, false)
  app.unmount()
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
  assert.deepEqual(app.pending.map(request => request.path).sort(), ['/account', '/accounts', '/models?view=summary', '/status'])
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
  assert.deepEqual(app.pending.map(request => request.path).sort(), ['/account', '/accounts', '/models?view=summary', '/status'])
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
  assert.deepEqual(app.pending.map(request => request.path).sort(), ['/account', '/accounts', '/models?view=summary', '/status'])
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
  assert.match(app.text(summary), /✗ 测试失败（0\.00s） · 未收到有效响应/)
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
  assert.match(app.text(summary), /^✗ 测试失败（0\.02s） · 服务暂不可用 · /)
  assert.equal(app.writes.length, 1)
})

function startBatch(app: ReturnType<typeof harness>, button, all = true) {
  const before = app.writes.length
  button('测试启用模型').props.onClick()
  app.render()
  assert.equal(app.writes.length, before, 'previewing a batch sends no requests')
  const dialog = app.one(node => node.type === 'dialog' && node.props.className.includes('dcad-model-preview'))
  const options = app.findAll(node => node.type === 'input' && node.props.type === 'radio', dialog)
  if (options.length) {
    assert.equal(options[0].props.checked, true, 'a filter narrows the default test scope')
    if (all) options[1].props.onChange()
    app.render()
  }
  assert.equal(button('开始测试').props.disabled, false)
  return button('开始测试').props.onClick()
}

test('batch preview defaults to visible enabled models, explains charges and cancels without a request', async () => {
  const { app, button, change } = await modelContextHarness()
  change('131072')
  app.one(node => node.type === 'input' && node.props.type === 'search').props.onChange({ target: { value: 'Reasoner' } })
  app.render()
  button('测试启用模型').props.onClick()
  app.render()
  const preview = app.one(node => node.type === 'dialog')
  assert.match(app.text(preview), /测试账号.*筛选内已启用 \(1\).*全部已启用 \(2\).*Reasoner.*未保存.*1 次文本请求.*可能消耗积分/)
  assert.doesNotMatch(app.text(preview), /Coder/)
  app.one(node => node.type === 'button' && app.text(node) === '取消', preview).props.onClick()
  app.render()
  assert.equal(app.writes.length, 0)
  app.postResponses.set('/models/test', { ok: true, elapsedMs: 100 })
  await startBatch(app, button, false)
  assert.deepEqual(app.writes.map(entry => entry.body.modelId), ['reasoner'])
})

test('a pending preview cannot submit after catalog capabilities change', async () => {
  const { app, button } = await modelContextHarness()
  button('测试启用模型').props.onClick()
  app.render()
  app.intervals[0]()
  await new Promise(setImmediate)
  await app.settle('/models', modelContextFixture(undefined, 131072))
  assert.match(app.text(app.render()), /账号或配置已变更/)
  assert.equal(button('开始测试').props.disabled, true)
  button('开始测试').props.onClick()
  assert.equal(app.writes.length, 0)
})

test.each([
  { field: 'name', value: 'Renamed Reasoner' },
  { field: 'ratio', value: '9.9x' },
])('a pending batch preview is blocked when the catalog %s changes', async ({ field, value }) => {
  const { app, button } = await modelContextHarness()
  button('测试启用模型').props.onClick()
  app.render()
  const preview = () => app.one(node => node.type === 'dialog')
  assert.equal(button('开始测试').props.disabled, false)

  app.intervals[0]()
  await new Promise(setImmediate)
  const fixture = modelContextFixture()
  await app.settle('/models', { ...fixture, models: fixture.models.map(model =>
    model.id === 'reasoner' ? { ...model, [field]: value } : model) })
  assert.match(app.text(preview()), /账号或配置已变更/)
  assert.equal(button('开始测试').props.disabled, true)
  button('开始测试').props.onClick()
  assert.equal(app.writes.filter(write => write.path === '/models/test').length, 0)
})

test.each([
  { field: 'name', value: 'Renamed Reasoner' },
  { field: 'ratio', value: '9.9x' },
])('an in-flight batch stops before its next model when the catalog %s changes', async ({ field, value }) => {
  const { app, button } = await modelContextHarness()
  let finish: (value: unknown) => void = () => {}
  app.postResponses.set('/models/test', new Promise(resolve => { finish = resolve }))
  const running = startBatch(app, button)
  app.render()
  const request = latest(app.posted)

  app.intervals[0]()
  await new Promise(setImmediate)
  const fixture = modelContextFixture()
  await app.settle('/models', { ...fixture, models: fixture.models.map(model =>
    model.id === 'reasoner' ? { ...model, [field]: value } : model) })
  assert.equal(request.options.signal?.aborted, true)
  finish({ ok: true, elapsedMs: 20 })
  await running
  assert.equal(app.writes.filter(write => write.path === '/models/test').length, 1)
  assert.match(app.text(app.render()), /已停止 · 已测试/)
})

test('model tests wait for an identifiable billing account when the account list is unavailable', async () => {
  const app = harness()
  const models = { ...modelContextFixture(), scope: 'account-scope', testSource: 'file', testAccountId: 'selected' }
  openModelEditor(app)
  await app.settle('/models', models)
  const batch = () => app.one(node => node.type === 'button' && app.text(node) === '测试启用模型')
  assert.equal(batch().props.disabled, true)
  await app.fail('/accounts')
  assert.equal(batch().props.disabled, true)
  assert.equal(app.one(node => node.props['aria-label'] === '测试模型 — Reasoner').props.disabled, true)
  assert.equal(app.writes.length, 0)

  // The catalog can identify the billed account without waiting for pool probes.
  app.intervals[0]()
  await app.settle('/models', { ...models, testAccountLabel: '测试账号甲',
    models: models.models.map(model => ({ ...model, testRevision: 'limits-v1' })) })
  assert.equal(batch().props.disabled, false)
  batch().props.onClick()
  app.render()
  assert.match(app.text(app.one(node => node.type === 'dialog')), /测试账号 · 测试账号甲/)
  await app.one(node => node.type === 'button' && app.text(node) === '开始测试').props.onClick()
  for (const request of app.writes) {
    assert.deepEqual(request.body.reviewedAccount, { source: 'file', accountId: 'selected' })
    assert.equal(request.body.reviewedModel.revision, 'limits-v1')
  }
  assert.equal(app.writes.length, 2)
  app.unmount()
})

test('batch preview shows the resolved test identity and blocks confirmation when account ids change even if labels match', async () => {
  const app = harness()
  const fixture = { ...modelContextFixture(), scope: 'account-scope', testSource: 'file', testAccountId: 'selected' }
  await app.settle('/accounts', { ok: true, accounts: [
    { id: 'primary', active: true, label: '主账号' },
    { id: 'selected', active: false, label: '测试账号乙' },
    { id: 'other', active: false, label: '测试账号乙' },
  ] })
  openModelEditor(app)
  await app.settle('/models', fixture)
  app.one(node => node.type === 'button' && app.text(node) === '测试启用模型').props.onClick()
  app.render()
  const preview = () => app.one(node => node.type === 'dialog')
  assert.match(app.text(preview()), /测试账号 · 测试账号乙/)
  assert.doesNotMatch(app.text(preview()), /主账号/)
  app.intervals[0]()
  await new Promise(setImmediate)
  await app.settle('/models', { ...fixture, testAccountId: 'other' })
  assert.match(app.text(preview()), /账号或配置已变更/)
  assert.equal(app.one(node => node.type === 'button' && app.text(node) === '开始测试').props.disabled, true)
  assert.equal(app.writes.length, 0)
})

test('image filters follow declaration, not user choice, while unsupported rows never empty the chat picker', async () => {
  const app = harness()
  const fixture = modelContextFixture()
  openModelEditor(app)
  await app.settle('/models', { ...fixture, models: [
    { ...fixture.models[0], declaredImages: true, supportsImages: false, overrides: { images: false } },
    { ...fixture.models[1], declaredImages: false, supportsImages: true, overrides: { images: true }, context: 65536, defaults: { context: 65536 } },
  ] })
  assert.match(app.text(app.render()), /聊天可选 1 个/)
  assert.doesNotMatch(app.text(app.render()), /图片已开启，目录未声明支持|Coder/)
  const imageFilter = app.one(node => node.type === 'label' && app.text(node) === '支持图片')
  app.one(node => node.type === 'input', imageFilter).props.onChange({ target: { checked: true } })
  app.render()
  assert.deepEqual(app.findAll(node => node.props.className === 'dcad-model-check').map(node => node.props['aria-label']), ['Reasoner'])
  assert.match(app.text(app.render()), /图片已关闭/)
  app.one(node => node.props.className === 'dcad-model-check').props.onChange({ target: { checked: false } })
  app.render()
  const save = app.one(node => node.type === 'button' && app.text(node) === '保存模型配置')
  assert.equal(save.props.disabled, true)
  assert.match(app.text(app.render()), /保存后可选 0 个.*请至少勾选一个上下文达到 128K 的模型/)
  await save.props.onClick()
  assert.equal(app.writes.length, 0)
})

test('profile model preferences wait for an identified account', async () => {
  const app = harness()
  openModelEditor(app)
  await app.settle('/models', { ...modelContextFixture(), scope: null, source: 'fallback', selectionNeedsAccount: true, loading: false })
  assert.match(app.text(app.render()), /请先连接码道账号/)
  assert.equal(app.one(node => node.props['aria-label'] === 'Coder').props.disabled, true)
  assert.equal(app.one(node => node.type === 'button' && app.text(node) === '保存模型配置').props.disabled, true)
  app.unmount()
})

test('catalog discovery keeps polling after transient errors and releases the timer and pending read', async () => {
  const app = harness()
  const models = { ...modelContextFixture(), scope: 'alpha', testSource: 'file', testAccountId: 'a' }
  const loading = { ...models, source: 'fallback', loading: true }
  await flushSettings(app, {
    '/status': { ok: true, settings: { refreshIntervalMs: 86_400_000 } }, '/account': { ok: true },
    '/accounts': { ok: true, accounts: [] }, '/models': loading,
  })
  const tick = () => {
    const timers = app.intervalDelays.flatMap((delay, i) => delay === 1200 && !app.clearedIntervals.includes(i + 1) ? [i] : [])
    assert.equal(timers.length, 1)
    app.intervals[timers[0]]()
    return timers[0] + 1
  }
  assert.equal(app.findAll(node => node.props.className === 'dcad-model').length, 0, 'a never-opened panel mounts no model rows')
  app.one(node => node.props.role === 'tab' && node.props.id.endsWith('-tab-models')).props.onClick()
  app.render()
  await app.settle('/models', loading)
  const context = () => app.one(node => node.props['aria-label'] === '上下文长度 — Reasoner')
  assert.equal(context().props.disabled, true)
  for (let attempt = 0; attempt < 2; attempt++) {
    tick(); tick()
    assert.deepEqual(app.pending.map(r => r.path), ['/models'])
    await app.fail('/models')
    assert.match(app.text(app.render()), /Offline refresh failure/)
  }
  const activeTimer = tick()
  await app.settle('/models', { ...models, source: 'gateway', loading: false })
  assert.ok(app.clearedIntervals.includes(activeTimer))
  assert.doesNotMatch(app.text(app.render()), /Offline refresh failure/)
  assert.equal(context().props.disabled, false)
  app.intervals[0]()
  await app.settle('/models', loading)
  const nextTimer = tick()
  const pending = latest(app.pending)
  assert.equal(pending.path, '/models')
  app.unmount()
  assert.equal(pending.options.signal?.aborted, true)
  assert.ok(app.clearedIntervals.includes(nextTimer))
})

test.each(['saved', 'draft'])('fallback locks edits for a hidden %s selection until the complete catalog returns', async mode => {
  const app = harness()
  const live = { ...modelContextFixture(), scope: 'alpha', source: 'gateway', selectionIncomplete: false }
  const fallback = { ...live, source: 'fallback', selectionIncomplete: mode === 'saved', models: live.models.slice(0, 1) }
  const reload = async models => {
    app.intervals[0]()
    await app.settle('/models', models)
    app.render()
  }
  openModelEditor(app)
  await app.settle('/models', live)
  const coder = () => app.one(node => node.props['aria-label'] === 'Coder')
  const button = (label: string) => app.one(node => node.type === 'button' && app.text(node) === label)
  if (mode === 'draft') {
    coder().props.onChange({ target: { checked: false } })
    app.render()
    assert.equal(button('保存模型配置').props.disabled, false)
  }
  await reload({ ...live, scope: 'beta' })
  await reload(fallback)
  assert.match(app.text(app.render()), /当前目录不完整/)
  const row = app.one(node => node.props.key === 'reasoner' && node.props.className?.startsWith('dcad-model'))
  const controls = app.findAll(node => node.type === 'input' || node.type === 'select', row)
  assert.ok(controls.length && controls.every(node => node.props.disabled))
  assert.equal(button('保存模型配置').props.disabled, true)
  assert.equal(button('放弃修改').props.disabled, true)
  await button('保存模型配置').props.onClick()
  assert.deepEqual(app.writes, [])
  await reload(live)
  assert.doesNotMatch(app.text(app.render()), /当前目录不完整/)
  assert.equal(coder().props.disabled, false)
  assert.equal(coder().props.checked, mode !== 'draft')
  assert.equal(button('保存模型配置').props.disabled, mode !== 'draft')
  app.unmount()
})

test('unsaved model settings follow their account in memory without favorites UI', async () => {
  const app = harness()
  const fixture = modelContextFixture()
  const changeScope = async (scope: string) => {
    app.intervals[0]()
    await new Promise(setImmediate)
    await app.settle('/models', { ...fixture, scope })
    app.render()
  }
  openModelEditor(app)
  await app.settle('/models', { ...fixture, scope: 'alpha' })
  assert.deepEqual(app.findAll(node => node.type === 'button' && node.props.className === 'dcad-filter').map(app.text), ['全部', '已启用'])
  assert.equal(app.findAll(node => node.props.className === 'dcad-model-favorite').length, 0)
  assert.doesNotMatch(app.text(app.render()), /收藏模型|取消收藏/)
  const context = () => app.one(node => node.type === 'select' && node.props['aria-label'] === '上下文长度 — Reasoner')
  const enabled = () => app.one(node => node.type === 'input' && node.props['aria-label'] === 'Coder')
  context().props.onChange({ target: { value: '131072' } })
  enabled().props.onChange({ target: { checked: false } })
  app.render()
  assert.match(app.text(app.render()), /有 2 个模型的修改未保存/)
  await changeScope('beta')
  assert.equal(context().props.value, '')
  assert.equal(enabled().props.checked, true)
  await changeScope('alpha')
  assert.equal(context().props.value, 131072)
  assert.equal(enabled().props.checked, false)
  app.one(node => node.type === 'button' && app.text(node) === '放弃修改').props.onClick()
  app.render()
  await changeScope('beta')
  await changeScope('alpha')
  assert.equal(context().props.value, '')
  assert.equal(enabled().props.checked, true)
  assert.deepEqual(app.findAll(node => node.props.className === 'dcad-model-check').map(node => node.props['aria-label']), ['Reasoner', 'Coder'])
  assert.equal(app.writes.length, 0)
})

test('a large model roster can be searched or expanded without losing hidden selections', async () => {
  const app = harness()
  const models = Array.from({ length: 120 }, (_, index) => ({ ...initialModels.models[1], id: `model-${index}`, name: `Model ${index}` }))
  openModelEditor(app)
  await app.settle('/models', { ...initialModels, models })
  const rows = () => app.findAll(node => node.props.className === 'dcad-model-check')
  assert.equal(rows().length, 50)
  app.one(node => node.type === 'button' && app.text(node) === '显示更多模型').props.onClick()
  app.render()
  assert.equal(rows().length, 100)
  app.one(node => node.type === 'input' && node.props.type === 'search').props.onChange({ target: { value: 'model-119' } })
  app.render()
  assert.equal(rows()[0].props['aria-label'], 'Model 119')
  assert.match(app.text(app.render()), /聊天可选 120 个/)
})

test('enabled model tests run sequentially with draft snapshots after explicitly selecting all', async () => {
  const app = harness()
  const fixture = modelContextFixture()
  openModelEditor(app)
  await app.settle('/models', { ...fixture, enabledIds: ['reasoner', 'coder'], models: [...fixture.models, { ...fixture.models[1], id: 'disabled-model', name: 'Disabled Model' }] })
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
  const running = startBatch(app, button)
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
  assert.ok(testWrites().every(write => JSON.stringify(Object.keys(write.body).sort()) === JSON.stringify(['modelId', 'overrides', 'reviewedModel'])), 'confirmed tests carry the reviewed model snapshot')
  assert.deepEqual(testWrites()[0].body.reviewedModel, { name: 'Reasoner', ratio: '0.7x' })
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
  await startBatch(app, button)
  app.render()
  assert.deepEqual(app.writes.map(write => write.body.modelId), ['reasoner', 'coder'])
  assert.match(app.text(app.render()), /已测试 2\/2/)
  const summaries = app.findAll(node => node.props.className?.startsWith('dcad-model-feedback')).map(node => app.text(node))
  assert.match(summaries[0], /^✗ 测试失败（0\.01s） · MODEL_UNAVAILABLE · /)
  assert.match(summaries[1], /^✓ 可用（0\.01s） · /)
  assert.match(app.text(app.render()), /成功 1 · 失败 1/)
  button('仅重试失败模型').props.onClick()
  app.render()
  assert.equal(app.writes.length, 2, 'a retry also requires confirmation')
  app.postResponses.set('/models/test', { ok: true, elapsedMs: 42 })
  await button('开始测试').props.onClick()
  app.render()
  assert.deepEqual(app.writes.map(write => write.body.modelId), ['reasoner', 'coder', 'reasoner'])
  assert.match(app.text(app.render()), /成功 1 · 失败 0/)
  assert.doesNotMatch(app.text(app.render()), /仅重试失败模型/)
  assert.equal(app.findAll(node => node.type === 'progress').length, 0, 'batch progress stays a single line')
  assert.equal(button('测试启用模型').props.disabled, false)
})

test.each(['stop', 'draft', 'selection', 'catalog', 'unmount'])('enabled model tests cancel the remaining queue on %s and ignore late results', async (cancel) => {
  const { app, button, change } = await modelContextHarness()
  let finish: (value: unknown) => void = () => {}
  app.postResponses.set('/models/test', new Promise(resolve => { finish = resolve }))
  const running = startBatch(app, button)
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
  const running = mode === 'batch' ? startBatch(app, button) : testButton().props.onClick()
  app.render()
  const request = latest(app.posted)
  assert.deepEqual(JSON.parse(request.options.body!), {
    modelId: 'reasoner',
    overrides: { images: true, allowOff: false, defaultStrength: 'max', context: 131072 },
    reviewedModel: { name: 'Reasoner', ratio: '0.7x' },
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
  await startBatch(app, button)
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
  const running = mode === 'batch' ? startBatch(app, button) : testButton().props.onClick()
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


test.each([0, 0.125, null, undefined, -1, '0'])('availability summaries show the status, duration and timestamp without inferring credits: %s', async (credit) => {
  const { app, testButton } = await modelContextHarness()
  app.postResponses.set('/models/test', { ok: true, elapsedMs: 2420, credit })
  await testButton().props.onClick()
  app.render()
  const summary = app.one(node => node.props.className?.startsWith('dcad-model-feedback'))
  assert.equal(app.text(summary), '✓ 可用（2.42s） · ' + new Date(app.controls.now).toLocaleString())
  assert.equal(app.one(node => node.type === 'time', summary).props.dateTime, new Date(app.controls.now).toISOString())
  assert.equal(app.writes.length, 1)
  const page = app.one(node => node.props.className === 'dcad-page dcad-model-page')
  assert.doesNotMatch(app.text(page), /上游网关/)
})

async function startAccountMutation(app: ReturnType<typeof harness>, action: string, response: unknown) {
  const button = (name: string) => app.one(node => node.type === 'button' && app.text(node) === name)
  if (action === 'add') {
    button('AK / SK').props.onClick()
    app.render()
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
  assert.deepEqual(app.pending.map(request => request.path).sort(), ['/account', '/accounts', '/models?view=summary', '/status'])
  for (const path of ['/account', '/accounts', '/models?view=summary', '/status']) await app.fail(path)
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

test.each([['env', '环境变量凭证'], ['codearts', '本机码道客户端']])('low-credit threshold stays accurate for %s and synchronizes account and composer panels', async (source, sourceLabel) => {
  const values = new Map<string, string>()
  const localStorage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  }
  const responses = {
    '/status': { ok: true, settings: {}, credential: { configured: true, source } },
    '/models': initialModels,
    '/account': { ok: true, source, accountId: source, credit: { remain: 10, expiringTotal: 3 } },
    '/accounts': { ok: true, accounts: [] },
  }
  const app = harness('settings', { useProjection: () => ({ next: { provider: 'codearts-dock' } }) }, { localStorage })
  app.mountComposer()
  await flushSettings(app, responses)
  const alerts = () => app.one(node => node.props.className === 'dcad-credit-alerts')
  const thresholdInput = () => app.one(node => node.type === 'input' && node.props['aria-label'] === '提醒阈值（积分）', alerts())
  const setThreshold = (value: string) => {
    thresholdInput().props.onChange({ target: { value } })
    app.render()
  }
  const saveThreshold = () => {
    app.one(node => node.type === 'form', alerts()).props.onSubmit({ preventDefault() {} })
    app.render()
  }
  const composerWarnings = () => app.findAll(node => node.props.className === 'dcad-chip-low')

  assert.ok(app.text(alerts()).includes(`${sourceLabel}剩余 10 积分`))
  assert.match(app.text(alerts()), /共 3 积分即将到期/)
  assert.doesNotMatch(app.text(alerts()), /余额偏低/)
  assert.equal(composerWarnings().length, 0)

  setThreshold('10')
  saveThreshold()
  assert.equal(values.get('dsh-codearts-dock.lowCreditThreshold'), '10')
  assert.doesNotMatch(app.text(alerts()), /余额偏低/, 'a balance equal to the threshold is not below it')
  assert.equal(composerWarnings().length, 0)

  setThreshold('12')
  assert.match(app.text(alerts()), /阈值有未保存的修改/)
  app.dispatchStorage('unrelated-setting')
  assert.match(app.text(alerts()), /低于 10 积分时提醒/, 'unrelated local settings do not change the threshold')
  values.set('dsh-codearts-dock.lowCreditThreshold', '11')
  app.dispatchStorage('dsh-codearts-dock.lowCreditThreshold')
  assert.match(app.text(alerts()), /低于 11 积分时提醒/)
  assert.match(app.text(alerts()), /阈值有未保存的修改/, 'remote updates keep an in-progress draft explicit')
  assert.equal(thresholdInput().props.value, '12')
  assert.match(app.text(alerts()), /1 个账号余额偏低/)
  assert.equal(composerWarnings().length, 1, 'the composer reflects the same active threshold')

  app.one(node => node.props.className === 'dcad-chip-trigger').props.onClick()
  app.render()
  const panel = () => app.one(node => node.props.className === 'dcad-pop')
  assert.match(app.text(panel()), /余额偏低/)
  values.clear()
  app.dispatchStorage(null)
  assert.match(app.text(alerts()), /设置低余额提醒/, 'clearing browser storage resets the threshold')
  assert.doesNotMatch(app.text(alerts()), /余额偏低/)
  assert.equal(composerWarnings().length, 0)
  assert.doesNotMatch(app.text(panel()), /余额偏低/)
  saveThreshold()
  assert.equal(composerWarnings().length, 1, 'saving locally updates the open composer')
  setThreshold('0')
  saveThreshold()
  assert.match(app.text(alerts()), /已关闭低余额提醒/)
  assert.equal(composerWarnings().length, 0)
  values.set('dsh-codearts-dock.lowCreditThreshold', '10.01')
  app.dispatchStorage('dsh-codearts-dock.lowCreditThreshold')
  assert.equal(thresholdInput().props.value, '10.01', 'untouched inputs follow the stored value')
  assert.equal(composerWarnings().length, 1)
  assert.doesNotMatch(app.text(alerts()), /已关闭低余额提醒/)
  assert.equal(app.writes.length, 0)
  app.unmount()
})

test('low-credit reminders pause when every balance is stale or unreadable', async () => {
  const values = new Map([['dsh-codearts-dock.lowCreditThreshold', '10']])
  const app = harness('settings', {}, { localStorage: {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  } })
  await flushSettings(app, {
    '/status': { ok: true, settings: {} }, '/models': initialModels, '/account': { ok: true },
    '/accounts': { ok: true, accounts: [
      { id: 'stale', label: '过期', credit: { remain: 1, expiring: 5 } },
      { id: 'unknown', label: '未知', credit: null },
    ] },
  })
  app.intervals[0]()
  await app.fail('/accounts')
  const alerts = app.one(node => node.props.className === 'dcad-credit-alerts')
  assert.match(app.text(alerts), /暂时读不到最新余额，更新后将恢复提醒/)
  assert.doesNotMatch(app.text(alerts), /余额偏低|积分即将到期/)
  app.unmount()
})

test('diagnostic account recovery only offers fresh alternatives and joins and undoes exactly once', async () => {
  const app = harness()
  const available = (id: string) => ({ id, label: id, credit: { remain: 25 }, health: { state: 'available' } })
  const rows = [
    available('余额读取账号'), { ...available('首选'), credit: { remain: 0 }, health: { state: 'insufficient' } }, available('池内冷却'), available('池外冷却'),
    { ...available('失效'), health: { state: 'credentials' } }, { ...available('已移除'), stale: true },
    { ...available('无余额'), credit: { remain: 0 } }, { ...available('未读取'), credit: null },
    available('旧余额'), available('可用账号'),
  ]
  const memberIds = ['首选', '池内冷却']
  const cooldowns = ['池内冷却', '池外冷却'].map(id => ({ id, until: app.controls.now + 60_000, reason: 'rate_limited' }))
  const responses = (joined = false) => {
    const activeId = joined ? '可用账号' : '余额读取账号'
    const routing = { enabled: true, memberIds: joined ? [...memberIds, activeId] : memberIds, cooldowns }
    return {
      '/status': { ok: true, credential: { configured: true, source: 'file' }, catalog: { source: 'gateway' }, settings: {} },
      '/models': initialModels,
      '/account': { ok: true, accountId: activeId, source: 'file', credit: { remain: 25 } },
      '/accounts': { ok: true, activeId, routing, accounts: rows.map(row => ({ ...row, active: row.id === activeId })) },
    }
  }
  await flushSettings(app, responses())
  // The previous balance is retained for display when the next read fails.
  rows.find(row => row.id === '旧余额')!.credit = null
  app.intervals[0]()
  await flushSettings(app, responses())
  app.one(node => node.props.role === 'tab' && node.props.id.endsWith('-tab-diagnostics')).props.onClick()
  app.render()
  await flushSettings(app, responses())
  const panel = () => app.one(node => node.props.role === 'tabpanel' && node.props.id.endsWith('-panel-diagnostics'))
  const button = (label: string) => app.one(node => node.type === 'button' && app.text(node) === label, panel())
  assert.match(app.text(panel()), /当前账号积分不足/)
  assert.match(app.text(panel()), /新请求首选 首选/)
  const alternatives = app.findAll(node => node.type === 'button' && ['切换', '加入并切换'].includes(app.text(node)), panel())
  assert.deepEqual(alternatives.map(node => node.props['aria-label']), ['将可用账号加入账号池并设为首选'])

  const joined = responses(true)
  app.postResponses.set('/accounts/activate', { ok: true, activeId: '可用账号', joined: true, undoToken: 'join-once', routing: joined['/accounts'].routing })
  const join = button('加入并切换').props.onClick
  const joining = join()
  await join()
  assert.deepEqual(app.writes, [{ path: '/accounts/activate', body: { id: '可用账号', joinPool: true } }])
  await flushSettings(app, joined)
  await joining
  app.render()
  assert.equal(panel().props.hidden, false)
  assert.match(app.text(panel()), /「可用账号」已入池并设为首选/)
  app.postResponses.set('/accounts/activate', { ok: true, activeId: '余额读取账号', undone: true, routing: responses()['/accounts'].routing })
  const undo = button('撤销切换').props.onClick
  const undoing = undo()
  await undo()
  await flushSettings(app, responses())
  await undoing
  app.render()
  assert.equal(app.writes.length, 2)
  assert.deepEqual(latest(app.writes), { path: '/accounts/activate', body: { undoToken: 'join-once' } })
  assert.match(app.text(panel()), /已恢复切换前的选择/)
  assert.doesNotMatch(app.text(panel()), /撤销切换/)
  app.unmount()
})

test('diagnostic account recovery keeps local actions unavailable under an environment override', async () => {
  const app = harness()
  const responses = {
    '/status': { ok: true, settings: {}, credential: { configured: true, source: 'env' }, catalog: { source: 'gateway' } },
    '/models': initialModels, '/account': { ok: true, source: 'env', credit: { remain: 0 } },
    '/accounts': { ok: true, routing: { environmentOverride: true }, accounts: [
      { id: 'local', label: '本机', health: { state: 'available' }, credit: { remain: 120 } },
    ] },
  }
  await flushSettings(app, responses)
  app.one(node => node.props.role === 'tab' && node.props.id.endsWith('-tab-diagnostics')).props.onClick()
  app.render()
  await flushSettings(app, responses)
  const recovery = app.one(node => node.props.className?.includes('dcad-diagnostic-recovery'))
  assert.match(app.text(recovery), /环境变量凭证优先，本机切换已暂停/)
  assert.equal(app.findAll(node => node.type === 'button' && !node.props.disabled, recovery).length, 0)
  assert.equal(app.writes.length, 0)
  app.unmount()
})

test('diagnostic account recovery isolates key drafts and cancels browser authorization when leaving the tab', async () => {
  const app = harness()
  const responses = {
    '/status': { ok: true, settings: {}, credential: { configured: true, source: 'file' }, catalog: { source: 'gateway' } },
    '/models': initialModels, '/account': { ok: false, accountId: 'keys', stage: 'credentials' },
    '/accounts': { ok: true, activeId: 'keys', accounts: [
      { id: 'keys', active: true, label: '密钥账号', health: { state: 'credentials' } },
      { id: 'browser', authType: 'browser', label: '浏览器账号', health: { state: 'credentials' } },
    ] },
  }
  await flushSettings(app, responses)
  const panel = (id: string) => app.one(node => node.props.role === 'tabpanel' && node.props.id.endsWith('-panel-' + id))
  const go = (id: string) => {
    app.one(node => node.props.role === 'tab' && node.props.id.endsWith('-tab-' + id)).props.onClick()
    app.render()
  }
  const button = (label: string, id = 'diagnostics') => app.one(node => node.type === 'button' && app.text(node) === label, panel(id))
  const field = (id: string, label: string) => app.one(node => node.type === 'input' && node.props['aria-label'] === label, panel(id))
  button('添加账号', 'account').props.onClick()
  app.render()
  button('AK / SK', 'account').props.onClick()
  app.render()
  field('account', 'Access Key ID').props.onChange({ target: { value: 'TEST_ACCOUNT_DRAFT' } })
  field('account', 'Secret Access Key').props.onChange({ target: { value: 'TEST_ACCOUNT_SECRET' } })
  go('diagnostics')
  await flushSettings(app, responses)
  button('更新凭证').props.onClick()
  app.render()
  assert.match(app.text(panel('diagnostics')), /更新「密钥账号」/)
  assert.equal(field('diagnostics', 'Access Key ID').props.value, '')
  assert.equal(field('diagnostics', 'Secret Access Key').props.value, '')
  field('diagnostics', 'Access Key ID').props.onChange({ target: { value: 'TEST_REPAIR_DRAFT' } })
  button('取消').props.onClick()
  app.render()
  button('重新授权').props.onClick()
  app.render()
  assert.match(app.text(panel('diagnostics')), /浏览器账号/)
  assert.match(app.text(panel('diagnostics')), /请使用原账号登录/)
  assert.equal(app.findAll(node => node.type === 'input' && node.props['aria-label'] === 'Access Key ID', panel('diagnostics')).length, 0)
  assert.equal(app.writes.length, 0, 'choosing a recovery method never starts a request')
  const sessionId = 'diagnostic-browser-session'
  app.postResponses.set('/auth/browser/start', {
    ok: true, sessionId, stage: 'waiting_browser', expiresAt: app.controls.now + 60_000,
    authorizeUrl: 'https://codearts.huaweicloud.com/portal/authorize?ticket_id=TEST',
  })
  await button('打开浏览器授权').props.onClick()
  app.render()
  const poll = app.pending.find(request => request.path === '/auth/browser/status?sessionId=' + sessionId)
  assert.ok(poll)
  go('account')
  assert.equal(poll.options.signal?.aborted, true)
  assert.deepEqual(latest(app.writes), { path: '/auth/browser/cancel', body: { sessionId } })
  await app.settle(poll.path, { ok: true, sessionId, stage: 'complete' })
  assert.equal(app.pending.length, 0, 'a late authorization cannot trigger an account reload')
  assert.equal(field('account', 'Access Key ID').props.value, 'TEST_ACCOUNT_DRAFT')
  assert.equal(field('account', 'Secret Access Key').props.value, 'TEST_ACCOUNT_SECRET')
  go('diagnostics')
  await flushSettings(app, responses)
  assert.doesNotMatch(app.text(panel('diagnostics')), /打开浏览器授权|取消授权/)
  assert.equal(button('重新授权').props.disabled, false)
  assert.deepEqual(app.writes.map(write => write.path), ['/auth/browser/start', '/auth/browser/cancel'])
  app.unmount()
})

async function openDiagnostics(overrides: Record<string, any> = {}, record?: Record<string, any>) {
  const app = harness()
  const responses: Record<string, any> = {
    '/status': { ok: true, settings: {}, credential: { configured: true, source: 'file' }, catalog: { source: 'gateway', models: 2 } },
    '/models': initialModels,
    '/account': { ok: true, source: 'file', accountId: 'current', credit: { remain: 10 } },
    '/accounts': { ok: true, activeId: 'current', accounts: [{ id: 'current', active: true, label: '主账号', credit: { remain: 10 } }] },
    ...overrides,
  }
  const panel = (id = 'diagnostics') => app.one(node => node.props.role === 'tabpanel' && node.props.id.endsWith('-panel-' + id))
  const button = (name: string, id?: string) => app.one(node => node.type === 'button' && app.text(node) === name, panel(id))
  const go = (id: string) => {
    app.one(node => node.props.role === 'tab' && node.props.id.endsWith('-tab-' + id)).props.onClick()
    app.render()
  }
  const drain = () => flushSettings(app, responses)
  await drain()
  if (record) {
    go('activity')
    await app.settle('/activities', { ok: true, records: [{ id: 'previous', at: 1234, status: 'warning', ...record }] })
    button('查看诊断', 'activity').props.onClick()
    app.render()
  } else go('diagnostics')
  await drain()
  assert.equal(panel().props.hidden, false)
  return { app, responses, button, go, panel, drain }
}

test('diagnostics keep current readings, history and collapsed reports separate', async () => {
  const { app, panel, button } = await openDiagnostics({
    '/status': { ok: true, credential: { configured: true, source: 'file' },
      catalog: { source: 'cache', models: 12, error: 'PRIVATE_CATALOG_ERROR' },
      lastFailure: { at: 5555, reason: 'network', phase: 'partial' } },
  })
  const rows = app.findAll(node => node.props.className === 'dcad-reading', panel())
  assert.equal(rows.length, 3)
  assert.match(app.text(rows[0]), /^当前连接.*模型目录需要检查/)
  assert.match(app.text(rows[1]), /凭证已配置.*账号池/)
  assert.match(app.text(rows[2]), /正在使用缓存目录.*12 个模型/)
  assert.equal(app.one(node => node.type === 'button', rows[0]), button('刷新积分'))
  assert.equal(app.one(node => node.type === 'button', rows[2]), button('重新同步目录'))
  const history = app.one(node => node.type === 'section' && node.props.className.includes('dcad-diag-history'), panel())
  assert.match(app.text(history), /最近一次模型调用异常.*网络异常.*已收到部分输出/)
  const files = app.one(node => node.props.className?.includes('dcad-diag-files'), panel())
  const [technical, redacted] = app.findAll(node => node.type === 'details', files)
  assert.ok(!technical.props.open && !redacted.props.open)
  assert.equal(app.text(technical).match(/PRIVATE_CATALOG_ERROR/g)?.length, 1)
  assert.doesNotMatch(app.text(redacted), /PRIVATE_CATALOG_ERROR/)
  assert.equal(app.one(node => node.type === 'pre', redacted).props.tabIndex, 0)
  app.unmount()
})

test('diagnostics report a failing local chat account even when desktop fallback is healthy', async () => {
  const { app, panel, button } = await openDiagnostics({
    '/status': { ok: true, credential: { configured: true, source: 'codearts' }, catalog: { source: 'gateway' },
      lastFailure: { at: 1234, reason: 'credentials', phase: 'credentials' } },
    '/account': { ok: true, source: 'codearts', accountId: 'codearts', credit: { remain: 90 }, health: { state: 'available' } },
    '/accounts': { ok: true, activeId: 'local-id', routing: { enabled: false, environmentOverride: false }, accounts: [
      { id: 'local-id', label: '本机甲', authType: 'browser', health: { state: 'credentials' }, error: 'PRIVATE_ERROR' },
    ] },
  })
  assert.match(app.text(panel()), /当前连接.*检查登录状态/)
  assert.match(app.text(panel()), /凭证需要检查.*新请求首选 本机甲/)
  assert.doesNotMatch(app.text(panel()), /凭证和目录正常|请在本机码道客户端重新登录/)
  assert.equal(button('重新授权').props.disabled, false)
  await button('复制脱敏诊断信息').props.onClick()
  const report = JSON.parse(latest(app.copied))
  assert.equal(report.credential.source, 'file')
  assert.equal(report.account.health, 'credentials')
  assert.equal(report.account.creditAvailable, false)
  assert.doesNotMatch(latest(app.copied), /本机甲|local-id|PRIVATE_ERROR/)
  app.unmount()
})

test('diagnostics follow pool cooldowns and refresh only the preferred local account', async () => {
  const until = Date.now() + 60_000
  const backup = { id: 'backup', label: '备用乙', credit: { remain: 34 }, health: { state: 'available' } }
  const { app, panel, button, responses, drain } = await openDiagnostics({
    '/account': { ok: true, source: 'file', accountId: 'default', credit: { remain: 0 }, health: { state: 'insufficient' } },
    '/accounts': { ok: true, activeId: 'default', routing: { enabled: true, memberIds: ['default', 'backup'],
      cooldowns: [{ id: 'default', until }, { id: 'backup', until: until - 30_000 }] },
      accounts: [{ id: 'default', label: '本机甲', credit: { remain: 0 }, health: { state: 'insufficient' } }, backup] },
  })
  assert.match(app.text(panel()), /入池账号均在冷却中/)
  assert.doesNotMatch(app.text(panel()), /凭证和目录正常|刷新积分|当前账号积分不足/)
  app.controls.now = until - 30_000
  app.render()
  assert.match(app.text(panel()), /凭证和目录正常/)
  assert.match(app.text(panel()), /新请求首选 备用乙/)
  assert.doesNotMatch(app.text(panel()), /当前账号积分不足/)
  app.postResponses.set('/accounts/check', { ok: false, error: 'Offline' })
  await button('刷新积分').props.onClick()
  app.render()
  assert.match(app.text(panel()), /积分暂不可读/)
  assert.doesNotMatch(app.text(panel()), /凭证和目录正常|已刷新积分/)
  app.postResponses.set('/accounts/check', { ok: true, account: { ...backup, credit: { remain: 0 }, health: { state: 'insufficient' } } })
  await button('刷新积分').props.onClick()
  app.render()
  assert.deepEqual(app.writes, Array(2).fill({ path: '/accounts/check', body: { id: 'backup' } }))
  assert.equal(app.pending.length, 0)
  assert.match(app.text(panel()), /已刷新积分.*当前账号积分不足/)
  responses['/account'].credit.remain = 25
  responses['/account'].health.state = 'available'
  app.controls.now = until
  const reload = button('刷新状态').props.onClick()
  await drain()
  await reload
  app.render()
  assert.match(app.text(panel()), /凭证和目录正常/)
  assert.doesNotMatch(app.text(panel()), /新请求首选 备用乙/)
  app.unmount()
})

test('a cooldown beyond the 32-bit timer limit still wakes diagnostics after its capped timer re-arms', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  try {
    const base = Date.now()
    const until = base + 3_000_000_000
    const { app, panel } = await openDiagnostics({
      '/accounts': { ok: true, activeId: 'current', routing: { enabled: true, memberIds: ['current'], cooldowns: [{ id: 'current', until }] },
        accounts: [{ id: 'current', label: '主账号', credit: { remain: 10 }, health: { state: 'available' } }] },
    })
    assert.match(app.text(panel()), /入池账号均在冷却中/)
    app.controls.now = base + 2147483647
    await vi.advanceTimersByTimeAsync(2147483647)
    app.render()
    assert.match(app.text(panel()), /入池账号均在冷却中/, 'the capped timer has not reached the deadline yet')
    app.controls.now = until
    await vi.advanceTimersByTimeAsync(3_000_000_000 - 2147483647)
    app.render()
    assert.doesNotMatch(app.text(panel()), /入池账号均在冷却中/)
    app.unmount()
  } finally { vi.useRealTimers() }
})

test.each([
  ['exhausted', '已达今日上限，请明天再试'],
  ['skipped', '已停止重试'],
  ['in_progress', '签到请求仍在处理中'],
  [null, '签到状态未确认'],
] as const)('check-in diagnostics explain %s without suggesting a chat or another claim', async (retryState, hint) => {
  const { app, panel } = await openDiagnostics({
    '/accounts': { ok: true, accounts: [{ id: 'a', label: '测试账号', checkin: { reason: '读取失败', retryState } }] },
  }, { category: 'checkin', action: 'checkin.auto', details: { reason: 'rate_limited' } })
  assert.match(app.text(panel()), /所选活动异常.*被限流.*当前签到状态/)
  assert.ok(app.text(panel()).includes(hint))
  assert.doesNotMatch(app.text(panel()), /对话仍在重试|可单独重试|重试此账号|管理模型/)
  assert.deepEqual(app.writes, [])
  app.unmount()
})

test.each(['account.check', 'models.test', 'models.request'])('rate-limit guidance fits the selected %s action', async action => {
  const { app, panel } = await openDiagnostics({}, {
    action, category: action.split('.')[0], details: { reason: 'rate_limited' },
  })
  assert.match(app.text(panel()), /被限流/)
  assert.equal(app.text(panel()).includes('对话仍在重试'), action === 'models.request')
  assert.equal(app.text(panel()).includes('请求过于频繁'), action !== 'models.request')
  app.unmount()
})

test('a verified switch keeps the old activity and undo but stops suggesting another switch', async () => {
  const rows = ['a', 'b', 'c'].map(id => ({ id, label: id, credit: { remain: id === 'a' ? 0 : 25 },
    health: { state: id === 'a' ? 'insufficient' : 'available' } }))
  const { app, panel, button, responses, drain } = await openDiagnostics({
    '/account': { ok: true, source: 'file', accountId: 'a', credit: { remain: 0 } },
    '/accounts': { ok: true, activeId: 'a', accounts: rows },
  }, { action: 'models.request', category: 'models', details: { reason: 'insufficient' } })
  const choices = () => app.findAll(node => node.type === 'button' && app.text(node) === '切换', panel())
  assert.equal(choices().length, 2)
  app.postResponses.set('/accounts/activate', { ok: true, activeId: 'b', undoToken: 'undo' })
  const pending = choices()[0].props.onClick()
  responses['/account'] = { ok: true, source: 'file', accountId: 'b', credit: { remain: 25 } }
  responses['/accounts'].activeId = 'b'
  await drain()
  await pending
  app.render()
  assert.match(app.text(panel()), /凭证和目录正常.*所选活动异常.*余额不足.*已切换到「b」.*撤销切换/)
  assert.doesNotMatch(app.text(panel()), /选择有足够额度的账号|暂无已确认可用|重新检查账号/)
  assert.equal(choices().length, 0)
  responses['/status'].lastFailure = { at: app.controls.now + 1, reason: 'insufficient', phase: 'before_output' }
  button('显示最近异常').props.onClick()
  app.render()
  const reload = button('刷新状态').props.onClick()
  await drain()
  await reload
  app.render()
  assert.equal(choices().length, 1)
  app.unmount()
})

test.each(['zero', 'unavailable', 'offline', 'changed'])('diagnostic credit refresh updates only the matching pool balance (%s)', async outcome => {
  const first = { id: 'current', label: '主账号', active: true, creditIdentity: 'v1',
    health: { state: 'available' }, credit: { remain: 10, expiring: 5 }, checkin: { claimedToday: true } }
  const { app, panel, button, go } = await openDiagnostics({
    '/account': { ok: true, source: 'file', accountId: first.id, creditIdentity: 'v1', credit: null },
    '/accounts': { ok: true, activeId: first.id, accounts: [first, { id: 'other', label: '备用', credit: { remain: 70 } }] },
  })
  const pending = button('刷新积分').props.onClick()
  if (outcome === 'offline') await app.fail('/account')
  else await app.settle('/account', {
    ok: true, source: 'file', accountId: first.id, creditIdentity: outcome === 'changed' ? 'v2' : 'v1',
    credit: outcome === 'unavailable' ? null : { remain: 0, expiringTotal: 0 },
    health: { state: outcome === 'unavailable' ? 'network' : 'insufficient' },
  })
  await pending
  go('account')
  const row = (id: string) => app.one(node => node.props.key === id && node.props.className?.includes('dcad-pool-row'), panel('account'))
  const primary = app.text(row(first.id))
  assert.doesNotMatch(app.text(panel('account')), /5 积分即将到期/)
  assert.match(app.text(row('other')), /积分70/)
  if (outcome === 'zero') {
    assert.match(primary, /余额不足积分0/)
    assert.doesNotMatch(primary, /上次结果/)
  } else if (outcome === 'changed') {
    assert.doesNotMatch(primary, /积分10|积分0/)
  } else {
    assert.match(primary, /积分10上次结果/)
    assert.doesNotMatch(primary, /可用/)
    if (outcome === 'offline') {
      assert.match(primary, /未读取/, 'a failed balance read invalidates the old check-in eligibility')
      assert.doesNotMatch(primary, /今日已签/)
    }
  }
  assert.equal(app.pending.length, 0)
  app.unmount()
})

test('diagnostics refresh only the current balance and keep both transport failures and zero actionable', async () => {
  const { app, panel, button, responses, drain } = await openDiagnostics({
    '/account': { ok: true, source: 'file', accountId: 'current', credit: null, health: { state: 'network' } },
  })
  assert.match(app.text(panel()), /请检查网络连接.*积分暂不可读/)
  const refresh = button('刷新积分').props.onClick
  const pending = refresh()
  await refresh()
  assert.deepEqual(app.pending.map(request => request.path), ['/account'])
  await app.fail('/account')
  await pending
  app.render()
  assert.match(app.text(panel()), /账号状态读取失败/)
  assert.doesNotMatch(app.text(panel()), /已刷新积分|凭证和目录正常/)
  const retry = button('刷新积分').props.onClick()
  await app.settle('/account', { ok: true, source: 'file', accountId: 'current', credit: { remain: 0 } })
  await retry
  app.render()
  assert.match(app.text(panel()), /已刷新积分.*当前账号积分不足.*暂无已确认可用的其他账号/)
  app.postResponses.set('/accounts/check-all', { ok: false, error: 'INTERNAL_ERROR' })
  await button('重新检查账号').props.onClick()
  app.render()
  assert.match(app.text(panel()), /账号检查失败，请重试/)
  assert.doesNotMatch(app.text(panel()), /INTERNAL_ERROR/)
  const other = { id: 'alt', label: '候选', health: { state: 'available' }, credit: { remain: 3 } }
  responses['/accounts'].accounts.push(other)
  responses['/account'] = { ok: true, accountId: 'current', credit: { remain: 0 }, health: { state: 'insufficient' } }
  app.postResponses.set('/accounts/check-all', responses['/accounts'])
  const check = button('重新检查账号').props.onClick()
  await drain()
  await check
  app.render()
  assert.match(app.text(panel()), /检查完成.*候选 · 3 积分/)
  assert.equal(button('切换').props.disabled, false)
  assert.deepEqual(app.writes.map(write => write.path), ['/accounts/check-all', '/accounts/check-all'])
  app.unmount()
})

test('diagnostics distinguish failed catalog sync, an unavailable snapshot and a verified recovery', async () => {
  const { app, panel, button, responses, drain } = await openDiagnostics({
    '/status': { ok: true, settings: {}, credential: { configured: true, source: 'file' },
      catalog: { source: 'cache', error: 'PRIVATE_GATEWAY', models: 2 } },
  })
  assert.match(app.text(panel()), /正在使用缓存目录/)
  for (const stale of [false, true]) {
    const sync = button('重新同步目录').props.onClick()
    await app.settle('/refresh', { ok: false, stale })
    await drain()
    await sync
    app.render()
    assert.match(app.text(panel()), stale ? /这次状态已过期/ : /刷新失败/)
    assert.doesNotMatch(app.text(panel()), /模型目录已同步|凭证和目录正常/)
  }
  responses['/status'].catalog = { source: 'gateway', models: 2 }
  const sync = button('重新同步目录').props.onClick()
  await app.settle('/refresh', { ok: true, source: 'gateway' })
  await app.fail('/status')
  await drain()
  await sync
  app.render()
  assert.match(app.text(panel()), /部分状态未能更新.*无法确认当前连接和目录状态/)
  assert.match(app.text(panel()), /最近一次模型调用异常.*上次读取的状态/)
  assert.doesNotMatch(app.text(panel()), /凭证和目录正常|模型目录已同步|本机暂无记录/)
  await button('复制脱敏诊断信息').props.onClick()
  assert.equal(JSON.parse(latest(app.copied)).statusStale, true)
  assert.doesNotMatch(latest(app.copied), /PRIVATE_GATEWAY|Offline refresh failure/)
  const reload = button('刷新状态').props.onClick()
  app.render()
  assert.match(app.text(panel()), /无法确认当前连接和目录状态/)
  await drain()
  await reload
  app.render()
  assert.match(app.text(panel()), /凭证和目录正常/)
  assert.match(app.text(panel()), /模型目录已同步/)
  assert.doesNotMatch(app.text(panel()), /无法确认当前连接/)
  assert.equal(button('重新同步目录').props.disabled, false)
  const resync = button('重新同步目录').props.onClick()
  await app.settle('/refresh', { ok: true, source: 'gateway' })
  await drain()
  await resync
  app.render()
  assert.match(app.text(panel()), /模型目录已同步.*凭证和目录正常/)
  assert.deepEqual(app.writes, [])
  app.unmount()
})

test('activity diagnostics keep the selected interruption separate from the latest request in a redacted report', async () => {
  const lastFailure = { at: 5555, reason: 'rate_limited', phase: 'before_output' }
  const { app, button, panel } = await openDiagnostics({
    '/status': { ok: true, settings: { gateway: 'PRIVATE_URL' }, credential: { configured: true }, catalog: { source: 'gateway' }, lastFailure },
  }, { action: 'models.request', category: 'models', details: { reason: 'network', phase: 'partial', raw: 'PRIVATE_PROMPT' } })
  assert.match(app.text(panel()), /凭证和目录正常.*所选活动异常.*网络异常.*已收到部分输出，插件未自动重发/)
  assert.doesNotMatch(app.text(panel()), /尚未收到回复|被限流/)
  await button('复制脱敏诊断信息').props.onClick()
  const report = JSON.parse(latest(app.copied))
  assert.deepEqual(report.selectedActivity, { action: 'models.request', reason: 'network', at: 1234, phase: 'partial' })
  assert.deepEqual(report.lastFailure, lastFailure)
  assert.doesNotMatch(latest(app.copied), /PRIVATE_|主账号|current/)
  button('显示最近异常').props.onClick()
  app.render()
  assert.match(app.text(panel()), /最近一次模型调用异常.*被限流.*尚未收到回复/)
  assert.doesNotMatch(app.text(panel()), /所选活动异常|已收到部分输出/)
  await button('复制脱敏诊断信息').props.onClick()
  assert.equal('selectedActivity' in JSON.parse(latest(app.copied)), false)
  assert.deepEqual(app.writes, [])
  app.unmount()
})

test('a check-in activity offers current retries in place and shares one submission across panels', async () => {
  const done = { id: 'done', label: '已完成的账号', checkin: { claimedToday: true, claimable: false } }
  const retry = { id: 'retry', label: '待重试账号', checkin: {
    reason: '福利列表读取失败', retryState: 'ready', attemptCount: 1, campaigns: [],
  } }
  const { app, panel, button, responses, drain, go } = await openDiagnostics({
    '/accounts': { ok: true, accounts: [done, retry] },
  }, { category: 'checkin', action: 'checkin.manual', details: { reason: 'gateway' } })
  assert.match(app.text(panel()), /所选活动异常.*手动签到.*待重试账号/)
  assert.match(app.text(panel()), /已尝试 1\/3 次/)
  const retryRows = app.findAll(node => node.props.className?.includes('dcad-checkin-row'), panel())
  assert.equal(retryRows.length, 1)
  assert.match(app.text(retryRows[0]), /待重试账号/)
  assert.doesNotMatch(app.text(retryRows[0]), /已完成的账号/)
  assert.doesNotMatch(app.text(panel()), /模型配置|管理模型/)
  assert.deepEqual(app.writes, [])
  let complete: (reply: unknown) => void = () => {}
  app.postResponses.set('/checkin/claim', new Promise(resolve => { complete = resolve }))
  const retryAction = button('重试此账号').props.onClick
  const pending = retryAction()
  await retryAction()
  go('account')
  assert.equal(button('一键签到', 'account').props.disabled, true)
  assert.equal(button('签到中…', 'account').props.disabled, true)
  complete({ ok: true, summary: { claimed: 1, failed: 0, creditAmount: 100 } })
  responses['/accounts'].accounts[1].checkin = done.checkin
  await drain()
  await pending
  app.render()
  assert.deepEqual(app.writes, [{ path: '/checkin/claim', body: { id: 'retry' } }])
  assert.doesNotMatch(app.text(panel('account')), /重试此账号|签到中…/)
  go('diagnostics')
  await drain()
  assert.doesNotMatch(app.text(panel()), /待重试账号 · 已领取|所选活动异常/)
  app.unmount()
})

test('a retry from diagnostics reports the affected account and removes its action during the next cooldown', async () => {
  const { app, panel, button, responses, drain } = await openDiagnostics({
    '/accounts': { ok: true, accounts: [{ id: 'retry', label: '测试账号', checkin: { retryState: 'ready', reason: '网络异常' } }] },
  }, { category: 'checkin', action: 'checkin.auto', details: { reason: 'network' } })
  const nextRetryAt = app.controls.now + 300000
  app.postResponses.set('/checkin/claim', { ok: false, reason: '临时网络故障', summary: { claimed: 0, failed: 1, nextRetryAt } })
  const pending = button('重试此账号').props.onClick()
  responses['/accounts'].accounts[0].checkin = { reason: '临时网络故障', retryState: 'cooling', attemptCount: 2, nextRetryAt }
  await drain()
  await pending
  app.render()
  assert.equal(panel().props.hidden, false)
  assert.match(app.text(panel()), /测试账号 · 签到失败 · 临时网络故障 · 下次可重试/)
  assert.match(app.text(panel()), /已尝试 2\/3 次/)
  assert.doesNotMatch(app.text(panel()), /重试此账号/)
  assert.deepEqual(app.writes, [{ path: '/checkin/claim', body: { id: 'retry' } }])
  app.unmount()
})

test.each([
  { scenario: 'another account was updated', savedId: 'other' },
  { scenario: 'the account list failed to refresh after saving', savedId: 'current' },
])('diagnostic key repair warns when $scenario', async ({ savedId }) => {
  const { app, panel, button, drain, responses } = await openDiagnostics({
    '/account': { ok: false, accountId: 'current', stage: 'credentials' },
    '/accounts': { ok: true, activeId: 'current', accounts: [
      { id: 'current', label: '主账号', active: true, health: { state: 'credentials' } },
      { id: 'other', label: '其他账号', health: { state: 'available' } },
    ] },
  })
  button('更新凭证').props.onClick()
  app.render()
  const field = (label: string) => app.one(node => node.type === 'input' && node.props['aria-label'] === label, panel())
  const body = { ak: 'TEST_REPAIR_AK', sk: 'TEST_REPAIR_SK' }
  field('Access Key ID').props.onChange({ target: { value: body.ak } })
  field('Secret Access Key').props.onChange({ target: { value: body.sk } })
  app.render()
  app.postResponses.set('/accounts/add', { ok: true, added: false, id: savedId })
  app.one(node => node.type === 'form', panel()).props.onSubmit({ preventDefault() {} })
  await new Promise(setImmediate)
  if (savedId === 'current') await app.fail('/accounts')
  await drain()
  assert.equal(panel().props.hidden, false)
  const warning = app.one(node => node.props.role === 'status' && node.props.className === 'dcad-msg dcad-msg-warn', panel())
  assert.doesNotMatch(app.text(panel()), /已更新该账号的密钥|TEST_REPAIR_/)
  if (savedId === 'other') {
    assert.match(app.text(warning), /更新了其他账号.*「主账号」仍需检查.*使用原账号重试/)
    assert.equal(field('Access Key ID').props.value, '')
    assert.equal(field('Secret Access Key').props.value, '')
    assert.equal(button('取消').props.disabled, false)
  } else {
    assert.match(app.text(warning), /账号已保存，暂时无法确认连接状态。请刷新状态/)
    assert.equal(app.findAll(node => node.type === 'form', panel()).length, 0)
    responses['/account'] = { ok: true, accountId: 'current', source: 'file', credit: { remain: 10 } }
    responses['/accounts'].accounts[0].health.state = 'available'
    const reload = button('刷新状态').props.onClick()
    await drain()
    await reload
    app.render()
    assert.match(app.text(panel()), /凭证和目录正常/)
    assert.doesNotMatch(app.text(panel()), /暂时无法确认连接状态/)
  }
  assert.deepEqual(app.writes, [{ path: '/accounts/add', body }])
  app.unmount()
})

test('a poll and A-B-A remount preserve the opening revision, 409 preserves edits until explicit review', async () => {
  const app = harness()
  const original = { ...modelContextFixture(), scope: 'A', source: 'gateway', enabledIds: ['reasoner', 'coder'] }
  const latestModels = { ...original, selectionRevision: 'rev-2', enabledIds: ['reasoner'] }
  const reload = async value => {
    app.intervals[0]()
    await app.settle('/models', value)
    app.render()
  }
  openModelEditor(app)
  await app.settle('/models', original)
  const context = () => app.one(node => node.props['aria-label'] === '上下文长度 — Reasoner')
  const button = label => app.one(node => node.type === 'button' && app.text(node) === label)
  context().props.onChange({ target: { value: '131072' } })
  app.render()
  await reload({ ...original, scope: 'B', selectionRevision: 'other-scope' })
  assert.equal(context().props.value, '')
  await reload(latestModels)
  await reload(latestModels)
  assert.equal(context().props.value, 131072)
  app.postResponses.set('/models/select', new Response(JSON.stringify({ error: '冲突' }), { status: 409 }))
  const conflict = button('保存模型配置').props.onClick()
  await new Promise(setImmediate)
  assert.equal(latest(app.writes).body.selectionRevision, 'rev-1')
  await app.settle('/models', latestModels)
  await conflict
  assert.match(app.text(app.render()), /已保留草稿/)
  assert.equal(context().props.value, 131072)
  button('在最新配置上核对修改').props.onClick()
  app.render()
  assert.equal(app.writes.length, 1, 'review itself never commits')
  assert.equal(app.one(node => node.props['aria-label'] === 'Coder').props.checked, false)
  app.postResponses.set('/models/select', { ok: true, enabled: 1 })
  const save = button('保存模型配置').props.onClick()
  await new Promise(setImmediate)
  assert.equal(latest(app.writes).body.selectionRevision, 'rev-2')
  assert.deepEqual(latest(app.writes).body.enabledIds, ['reasoner'])
  assert.equal(latest(app.writes).body.overrides.reasoner.context, 131072)
  await app.settle('/models', { ...latestModels, selectionRevision: 'rev-3' })
  await save
  assert.doesNotMatch(app.text(app.render()), /已保留草稿/)
  app.unmount()
})

test.each(['enabled', 'overrides'])('clearing withdrawn models at the %s limit needs explicit confirmation', async field => {
  const app = harness()
  const withdrawn = { enabled: 0, overrides: 0, total: 10500, limit: 10500, [field]: 10500 }
  const original = { ...modelContextFixture(), scope: 'A', source: 'gateway', enabledIds: [], withdrawn }
  openModelEditor(app)
  await app.settle('/models', original)
  const reasoner = () => app.one(node => node.props['aria-label'] === 'Reasoner')
  const save = () => app.one(node => node.type === 'button' && app.text(node) === '保存模型配置').props.onClick()
  reasoner().props.onChange({ target: { checked: true } })
  app.render()
  app.controls.confirmAnswer = false
  await save()
  app.render()
  assert.match(latest(app.confirmations), /已下架的 10500 个模型/)
  assert.equal(app.writes.length, 0)
  assert.equal(reasoner().props.checked, true)
  app.controls.confirmAnswer = true
  const saving = save()
  await new Promise(setImmediate)
  const { body } = latest(app.writes)
  assert.equal(body.discardWithdrawn, true)
  assert.equal(body.catalogRevision, original.catalogRevision)
  assert.deepEqual(body.enabledIds, ['reasoner'])
  await app.settle('/models', { ...original, withdrawn: undefined, enabledIds: ['reasoner'], selectionRevision: 'rev-2' })
  await saving
  app.unmount()
})

test.each([true, false])('review keeps explicit edits after a poll changes a checkbox from %s', async initial => {
  const app = harness()
  const both = ['reasoner', 'coder'], one = ['reasoner']
  const original = { ...modelContextFixture(), scope: 'A', source: 'gateway', enabledIds: initial ? both : one }
  const updated = { ...original, selectionRevision: 'rev-2', enabledIds: initial ? one : both }
  openModelEditor(app)
  await app.settle('/models', original)
  const coder = () => app.one(node => node.props['aria-label'] === 'Coder')
  const button = label => app.one(node => node.type === 'button' && app.text(node) === label)
  app.one(node => node.props['aria-label'] === '上下文长度 — Reasoner').props.onChange({ target: { value: '131072' } })
  app.render()
  app.intervals[0]()
  await app.settle('/models', updated)
  assert.equal(coder().props.checked, !initial)
  coder().props.onChange({ target: { checked: initial } })
  app.render()
  button('在最新配置上核对修改').props.onClick()
  app.render()
  assert.equal(coder().props.checked, initial)
  const saving = button('保存模型配置').props.onClick()
  await new Promise(setImmediate)
  const { enabledIds, selectionRevision, overrides } = latest(app.writes).body
  assert.deepEqual(enabledIds, original.enabledIds)
  assert.equal(selectionRevision, 'rev-2')
  assert.equal(overrides.reasoner.context, 131072)
  await app.settle('/models', { ...original, selectionRevision: 'rev-3' })
  await saving
  app.unmount()
})

test('conditional catalog polls reuse only this view and preserve edits, preview and initial revision', async () => {
  const app = harness()
  const fixture = { ...modelContextFixture(), scope: 'alpha' }
  const response = (value, tag) => Response.json(value, { headers: { ETag: tag } })
  const poll = () => {
    app.intervals[0]()
    return app.pending.find(entry => entry.path === '/models')?.options.headers?.['If-None-Match']
  }
  openModelEditor(app)
  await app.settle('/models', response(fixture, '"a"'))
  const button = (label: string) => app.one(node => node.type === 'button' && app.text(node) === label)
  const context = () => app.one(node => node.props['aria-label'] === '上下文长度 — Reasoner')
  context().props.onChange({ target: { value: '131072' } })
  app.render()
  button('测试启用模型').props.onClick()
  app.render()
  assert.equal(poll(), '"a"')
  await app.settle('/models', new Response(null, { status: 304 }))
  assert.equal(button('开始测试').props.disabled, false)
  assert.equal(context().props.value, 131072)
  assert.equal(poll(), '"a"')
  const changed = { ...fixture, models: fixture.models.map(model => ({ ...model, ratio: '2x' })) }
  await app.settle('/models', response(changed, '"b"'))
  assert.equal(button('开始测试').props.disabled, true)
  assert.equal(context().props.value, 131072)
  assert.equal(poll(), '"b"')
  await app.settle('/models', new Response(null, { status: 304 }))
  assert.equal(button('开始测试').props.disabled, true)
  assert.equal(app.writes.length, 0)
  app.unmount()
  const other = harness()
  openModelEditor(other)
  assert.equal(other.pending.find(entry => entry.path === '/models')?.options.headers?.['If-None-Match'], undefined)
  other.unmount()
})

test('a slow startup summary cannot replace the full editor or its draft', async () => {
  const app = harness()
  const summary = app.pending.find(entry => entry.path === '/models?view=summary')!
  assert.ok(summary)
  assert.ok(!app.pending.some(entry => entry.path === '/models'))
  openModelEditor(app)
  assert.ok(summary.options.signal?.aborted)
  await app.settle('/models', modelContextFixture())
  const context = () => app.one(node => node.props['aria-label'] === '上下文长度 — Reasoner')
  context().props.onChange({ target: { value: '131072' } })
  await app.settle('/models?view=summary', { ok: true, counts: { total: 0, enabled: 0, compatible: 0 } })
  assert.equal(context().props.value, 131072)
  app.one(node => node.props.role === 'tab' && node.props.id.endsWith('-tab-account')).props.onClick()
  app.render()
  openModelEditor(app)
  assert.equal(context().props.value, 131072)
  assert.ok(!app.pending.some(entry => entry.path.startsWith('/models')))
  app.unmount()
})
