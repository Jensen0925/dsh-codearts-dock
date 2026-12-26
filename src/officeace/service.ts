import { randomUUID } from 'node:crypto'
import type { LlmRuntime } from '@deepseek-ai/dsh-llm'
import type { createActivityStore } from '../activity.js'
import { MIN_CONTEXT_WINDOW } from '../context-budget.js'
import { activityReason, recordActivity } from '../features.js'
import { GatewayError } from '../gateway.js'
import { diffModels, type CatalogChanges } from '../models.js'
import { InputError, StateConflictError } from '../preferences.js'
import { OfficeAceAdapter, hasHost, loadHostCatalog, testOfficeModel } from './adapter.js'
import { OfficeAuthorization, OfficeLoginError } from './auth.js'
import { claimOfficeCredits, readOfficeCredits } from './credits.js'
import { OfficeAceClient, normalizeOfficeAceBaseUrl, validateOfficeAceApiKey } from './transport.js'
import {
  OFFICEACE, HOST_PROVIDER, OfficeAceStore, accountLabel, compatible, effectiveModel, modelOverride, modelsFrom, validateOverrides, visibleModels,
  type Account, type State,
} from './store.js'

const OFFICE_ACTIONS = {
  '/officeace/auth/start': 'credentials.save',
  '/officeace/auth/poll': 'credentials.save',
  '/officeace/auth/cancel': null,
  '/officeace/credits': 'account.check',
  '/officeace/claim': 'checkin.manual',
  '/officeace/accounts/connect': 'account.add',
  '/officeace/accounts/save': 'account.add',
  '/officeace/accounts/rename': 'account.rename',
  '/officeace/accounts/activate': 'account.activate',
  '/officeace/accounts/remove': 'account.remove',
  '/officeace/test': 'connection.test',
  '/officeace/refresh': 'catalog.refresh',
  '/officeace/models/select': 'models.save',
  '/officeace/models/test': 'models.test',
  '/officeace/preferences': 'settings.save',
} as const
type Mutation = keyof typeof OFFICE_ACTIONS
export const OFFICE_MUTATIONS = Object.keys(OFFICE_ACTIONS) as Mutation[]
type History = Pick<ReturnType<typeof createActivityStore>, 'record'>
type Context = {
  llm: LlmRuntime
  emit(name: string, provider: string): unknown
  get(name: string): unknown
  effect(setup: () => () => void, label: string): unknown
  on?(name: string, callback: (provider: string) => void): unknown
}

// A delegated provider can reject with any value. History must not replace
// its failure with a classification error or retain the provider's message.
function failureReason(error: unknown) {
  try {
    if (error instanceof OfficeLoginError) return error.code === 'unsupported_gateway' ? 'gateway' : 'credentials'
    return activityReason(error)
  } catch { return 'unknown' }
}

function activeFor(state: State, body: Record<string, unknown>) {
  const account = state.accounts.find(a => a.id === body.id)
  if (!account || account.id !== state.activeId || (body.updatedAt !== undefined && body.updatedAt !== account.updatedAt)) {
    throw new StateConflictError('当前果办账号或目录已变更，请刷新后重试')
  }
  return account
}

function updated(state: State, account: Account): Partial<State> {
  const present = state.accounts.some(a => a.id === account.id)
  return {
    accounts: present ? state.accounts.map(a => a.id === account.id ? account : a) : [...state.accounts, account],
    activeId: present ? state.activeId : account.id,
  }
}

/** Dispose of the wait even if a third-party provider ignores cancellation. */
async function bounded<T>(work: () => Promise<T>, signal: AbortSignal) {
  signal.throwIfAborted()
  let abort!: () => void
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(new InputError('果办操作超时或已取消'))
    signal.addEventListener('abort', abort, { once: true })
  })
  try { return await Promise.race([work(), cancelled]) }
  finally { signal.removeEventListener('abort', abort) }
}

export function installOfficeAce(ctx: Context, settingsNs: string, owner: AbortSignal, codeArtsRegistered: boolean, activity?: History) {
  const store = new OfficeAceStore()
  const auth = new OfficeAuthorization(store, owner)
  const claiming = new Set<string>()
  const errors = new Map<string, string>()
  // Selection edits keep the same declaration array. Reconfiguration, removal
  // and reauthorization replace it, so stale diffs cannot follow a reused ID.
  const changesByCatalog = new WeakMap<Account['models'], CatalogChanges & { at: number }>()
  let lastRequest: { source: Account['kind']; accountId: string; at: number } | undefined
  let registrationError: string | undefined
  const adapter = new OfficeAceAdapter(ctx.llm, store, owner, () => ctx.get('attachments'), (account, error, phase) => {
    if (owner.aborted || store.active !== account) return
    if (!phase) {
      errors.delete(account.id)
      return
    }
    void recordActivity({ activity }, 'models.request', 'error', { reason: failureReason(error), phase })
    errors.set(account.id, account.kind === 'host'
      ? 'Harness 果办请求失败，请检查原提供方的授权与额度'
      : account.kind === 'native' ? '果办请求失败，请刷新模型目录或重新登录，并检查订阅与积分'
      : '网关请求失败，请检查连接、模型权限与额度')
  }, auth, error => {
    void recordActivity({ activity }, 'account.autoswitch', 'success', { reason: failureReason(error) })
  }, accountId => {
    if (owner.aborted) return
    const account = store.state.accounts.find(row => row.id === accountId)
    if (account) lastRequest = { source: account.kind, accountId, at: Date.now() }
  })

  const available = () => store.active?.kind !== 'host' || hasHost(ctx.llm)
  const discover = () => !available() ? [] : visibleModels(store.active).map(model => ({
    id: model.id, name: model.name, contextWindow: model.context ?? undefined, maxTokens: model.maxOutput,
    inputModalities: model.supportsImages ? ['text' as const, 'image' as const] : ['text' as const],
  }))
  const notify = () => {
    try { ctx.emit('llm/models-updated', OFFICEACE.id) } catch { /* State is already committed. */ }
  }

  // Leave an existing CodeArts-only installation unchanged until the first
  // explicit connection. Both directory entries share the bundle's discovery.
  let release: (() => void) | undefined
  function register() {
    if (release) return
    const disposers: Array<() => void> = []
    const dispose = () => { for (const fn of disposers.splice(0).reverse()) fn?.() }
    try {
      disposers.push(ctx.llm.registerAdapter([OFFICEACE.id], adapter))
      disposers.push(ctx.llm.registerConfigurableProviders([{
        provider: OFFICEACE.id, displayName: OFFICEACE.name, settingsNs, settingsPath: [], declared: false,
      }]))
      if (!codeArtsRegistered) disposers.push(ctx.llm.registerModelDiscovery(settingsNs, async () => discover()))
      release = dispose
      registrationError = undefined
    } catch {
      dispose()
      registrationError = '无法注册 officeace-dock，请检查宿主版本或重复安装的提供方'
      throw new InputError(registrationError)
    }
  }
  function unregister() {
    release?.()
    release = undefined
  }
  ctx.effect(() => unregister, 'officeace-dock: registrations')
  if (store.active) {
    try { register() } catch { /* A conflict must not disable CodeArts. */ }
  }
  let hostGeneration = new AbortController()
  ctx.on?.('llm/adapters-updated', () => {
    hostGeneration.abort()
    hostGeneration = new AbortController()
    adapter.invalidateHost()
    if (!owner.aborted && store.active?.kind === 'host') notify()
  })

  function status() {
    const { accounts, activeId, autoSwitch } = store.state
    const active = store.active
    const selected = active?.enabledIds && new Set(active.enabledIds)
    const models = active ? active.models.map(upstream => {
      const overrides = modelOverride(active, upstream)
      const model = active.kind === 'host' ? upstream : effectiveModel(upstream, overrides)
      return {
        ...model, defaultStrength: model.defaultStrength ?? null, maxOutput: model.maxOutput ?? null,
        enabled: compatible(model) && (!selected || selected.has(model.id)), compatible: compatible(model),
        overrides, defaults: { context: upstream.context }, minContextWindow: MIN_CONTEXT_WINDOW,
        declaredImages: upstream.supportsImages, declaredAllowOff: upstream.allowOff,
        declaredStrengths: upstream.strengths, declaredDefaultStrength: upstream.defaultStrength ?? null,
      }
    }) : []
    const enabledIds = models.filter(model => model.enabled).map(model => model.id)
    return {
      ok: true, activeId, autoSwitch, hostAvailable: hasHost(ctx.llm),
      accounts: accounts.map(a => ({
        id: a.id, kind: a.kind, label: a.label, updatedAt: a.updatedAt, refreshedAt: a.refreshedAt ?? a.updatedAt,
        baseUrl: a.kind === 'gateway' ? a.baseUrl : '', modelCount: a.models.length,
      })),
      models, enabledIds, selectionIsDefault: active?.enabledIds === null, enabled: enabledIds.length, total: models.length,
      lastRequest, changes: active ? changesByCatalog.get(active.models) ?? null : null,
      lastError: registrationError ?? (active && errors.get(active.id)),
    }
  }

  function commit(snapshot: State, patch: Partial<State>, signal: AbortSignal) {
    signal.throwIfAborted()
    if (patch.accounts?.length) register()
    try { store.commit(snapshot, patch, signal) }
    catch (error) {
      if (!store.active) unregister()
      throw error
    }
    if (!store.active) unregister()
  }

  async function change(path: Mutation, body: Record<string, any>, signal: AbortSignal) {
    const snapshot = store.state
    // Only the upstream lookup belongs to this generation. Registering the new
    // Dock route itself synchronously emits llm/adapters-updated.
    const hostSignal = AbortSignal.any([signal, hostGeneration.signal])
    let patch: Partial<State>
    switch (path) {
      case '/officeace/auth/start': {
        const prior = snapshot.accounts.find(a => a.id === body.id)
        if (body.id !== undefined && prior?.kind !== 'native') throw new InputError('找不到可重新登录的果办账号')
        return auth.start(prior?.kind === 'native' ? prior : undefined, signal)
      }
      case '/officeace/auth/cancel':
        return auth.cancel(body.sessionId)
      case '/officeace/auth/poll':
        return auth.poll(body.sessionId, signal, ({ previous, grant, label, rows }) => {
          const existing = snapshot.accounts.find(a => a.kind === 'native' && a.grant.subject === grant.subject)
          if (previous && previous !== existing) throw new StateConflictError('原果办账号已变化，请重新登录')
          const id = existing?.id ?? randomUUID()
          const models = modelsFrom(rows)
          if (!models.some(compatible)) throw new InputError('当前果办账号没有兼容的模型，请检查订阅')
          const patch = updated(snapshot, {
            kind: 'native', id, grant, models, label: existing?.label ?? label,
            updatedAt: Math.max(Date.now(), (existing?.updatedAt ?? 0) + 1), enabledIds: existing?.enabledIds ?? null,
            overrides: existing?.overrides,
          })
          commit(snapshot, { ...patch, activeId: previous ? snapshot.activeId : id }, signal)
          if (lastRequest?.accountId === id) lastRequest = undefined
          errors.delete(id)
          notify()
        })
      case '/officeace/credits':
      case '/officeace/claim': {
        const account = activeFor(snapshot, body)
        if (account.kind !== 'native') throw new InputError('请先用华为云账号登录果办并选中该账号')
        const claim = path === '/officeace/claim'
        const key = account.grant.subject
        if (claim && claiming.has(key)) throw new StateConflictError('当前果办账号正在签到，请勿重复提交')
        if (claim) claiming.add(key)
        try {
          const token = await auth.token(account, signal)
          const result = await (claim ? claimOfficeCredits : readOfficeCredits)(token, signal)
          if (store.active !== account) throw new StateConflictError('果办账号已变化，请重新查询积分')
          return { ok: true, ...result }
        } finally { if (claim) claiming.delete(key) }
      }
      case '/officeace/accounts/connect': {
        if (snapshot.accounts.some(a => a.kind === 'host')) throw new InputError('Harness 果办已连接')
        const models = await loadHostCatalog(ctx.llm, hostSignal)
        hostSignal.throwIfAborted()
        patch = updated(snapshot, {
          id: HOST_PROVIDER, kind: 'host', label: 'Harness · OfficeAce', updatedAt: Date.now(), models, enabledIds: null,
        })
        break
      }
      case '/officeace/accounts/save': {
        const label = accountLabel(body.label)
        const apiKey = validateOfficeAceApiKey(body.apiKey)
        const baseUrl = normalizeOfficeAceBaseUrl(body.baseUrl)
        if (apiKey.length >= 6 && (baseUrl.includes(apiKey) || label.includes(apiKey))) {
          throw new InputError('请勿在地址或账号名称中填写 API Key')
        }
        const old = snapshot.accounts.find(a => a.id === body.id)
        if (body.id !== undefined && old?.kind !== 'gateway') throw new InputError('找不到可更新的网关账号')
        if (snapshot.accounts.some(a => a !== old && a.kind === 'gateway' && a.baseUrl === baseUrl && a.apiKey === apiKey)) {
          throw new InputError('该网关与 API Key 已添加')
        }
        const client = new OfficeAceClient({ baseUrl, apiKey })
        const models = modelsFrom(await client.listModels(signal), apiKey)
        const sameGateway = old?.kind === 'gateway' && old.baseUrl === baseUrl ? old : undefined
        patch = updated(snapshot, {
          id: old?.id ?? randomUUID(), kind: 'gateway', label, baseUrl, apiKey, models,
          enabledIds: sameGateway?.enabledIds ?? null, overrides: sameGateway?.overrides,
          updatedAt: Math.max(Date.now(), (old?.updatedAt ?? 0) + 1),
        })
        break
      }
      case '/officeace/accounts/rename': {
        const account = snapshot.accounts.find(item => item.id === body.id)
        if (!account || account.kind === 'host') throw new InputError('请选择驿站管理的果办账号')
        const label = accountLabel(body.label)
        if (account.kind === 'gateway' && account.apiKey.length >= 6 && label.includes(account.apiKey)) {
          throw new InputError('请勿在账号名称中填写 API Key')
        }
        patch = updated(snapshot, { ...account, label })
        break
      }
      case '/officeace/accounts/activate':
      case '/officeace/accounts/remove': {
        const account = snapshot.accounts.find(item => item.id === body.id)
        if (!account) throw new InputError('果办账号不存在，请刷新')
        if (path === '/officeace/accounts/activate') patch = { activeId: account.id }
        else {
          const accounts = snapshot.accounts.filter(a => a !== account)
          patch = {
            accounts, activeId: snapshot.activeId === account.id ? accounts[0]?.id ?? null : snapshot.activeId,
            autoSwitch: snapshot.autoSwitch && accounts.some(a => a.kind === 'gateway'),
          }
        }
        break
      }
      case '/officeace/preferences':
        if (typeof body.autoSwitch !== 'boolean') throw new InputError('果办自动切换设置无效')
        patch = { autoSwitch: body.autoSwitch }
        break
      case '/officeace/test':
      case '/officeace/refresh': {
        const account = activeFor(snapshot, body)
        if (path === '/officeace/test' && body.updatedAt !== account.updatedAt) {
          throw new StateConflictError('请刷新当前果办账号后再测试连接')
        }
        const started = Date.now()
        const models = account.kind === 'host' ? await loadHostCatalog(ctx.llm, hostSignal, account.models)
          : account.kind === 'native' ? modelsFrom(await (await auth.access(account, signal, true)).catalog(signal))
          : modelsFrom(await new OfficeAceClient(account).listModels(signal), account.apiKey)
        if (account.kind === 'host') hostSignal.throwIfAborted()
        if (path === '/officeace/test') {
          // A probe must not replace the user's catalog, selection or drafts.
          signal.throwIfAborted()
          if (snapshot !== store.state) throw new StateConflictError('果办账号或目录已变更，请重新测试连接')
          return {
            ok: true, id: account.id, updatedAt: account.updatedAt, modelCount: models.length,
            compatibleCount: models.filter(compatible).length, elapsedMs: Date.now() - started,
          }
        }
        const updatedAt = Math.max(account.updatedAt + 1, Date.now())
        const changes = diffModels(account.models, models)
        const latest = changes.hasChanges ? { ...changes, at: updatedAt } : changesByCatalog.get(account.models)
        if (latest) changesByCatalog.set(models, latest)
        // Pin the previous compatible set when the roster changes. Keep IDs
        // of missing selections so temporary removals are reversible.
        const enabledIds = account.enabledIds === null && (changes.added.length || changes.removed.length)
          ? account.models.filter(compatible).map(model => model.id) : account.enabledIds
        patch = updated(snapshot, { ...account, models, enabledIds, updatedAt, refreshedAt: updatedAt })
        break
      }
      case '/officeace/models/select': {
        const account = activeFor(snapshot, body)
        const ids = new Set(account.models.filter(compatible).map(m => m.id))
        if (body.enabledIds !== null && (!Array.isArray(body.enabledIds) || !body.enabledIds.every((id: string) => ids.has(id)))) {
          throw new InputError('只能启用当前目录中兼容的果办模型')
        }
        const enabledIds = body.enabledIds === null ? null : [...new Set<string>(body.enabledIds)]
        const overrides = body.overrides === undefined ? account.overrides : validateOverrides(account, body.overrides)
        patch = updated(snapshot, {
          ...account, enabledIds, overrides, refreshedAt: account.refreshedAt ?? account.updatedAt,
          updatedAt: Math.max(account.updatedAt + 1, Date.now()),
        })
        break
      }
      case '/officeace/models/test': {
        const account = activeFor(snapshot, body)
        const model = account.models.find(m => m.id === body.modelId)
        if (!model || !compatible(model)) throw new InputError('模型不存在或上下文过小')
        const saved = modelOverride(account, model)
        let preview = saved
        if (body.overrides !== undefined) {
          if (!body.overrides || typeof body.overrides !== 'object' || Array.isArray(body.overrides)) throw new InputError('模型覆盖配置格式不正确')
          preview = validateOverrides(account, { [model.id]: { ...saved, ...body.overrides } })[model.id] ?? null
        }
        const started = Date.now()
        await testOfficeModel(ctx.llm, account, effectiveModel(model, preview), account.kind === 'host' ? hostSignal : signal, auth)
        if (account.kind === 'host') hostSignal.throwIfAborted()
        if (store.active !== account) throw new StateConflictError('果办账号或模型已变化，请重新测试')
        errors.delete(account.id)
        return { ...status(), elapsedMs: Date.now() - started }
      }
    }
    commit(snapshot, patch, signal)
    if (lastRequest && body.id === lastRequest.accountId && (path === '/officeace/accounts/remove' || path === '/officeace/accounts/save')) {
      lastRequest = undefined
    }
    if (body.id && ['/officeace/accounts/save', '/officeace/accounts/remove', '/officeace/refresh'].includes(path)) errors.delete(body.id)
    if (path !== '/officeace/preferences' && path !== '/officeace/accounts/rename') notify()
    return status()
  }

  async function mutate(path: Mutation, body: Record<string, any>, caller: AbortSignal) {
    const signal = AbortSignal.any([caller, owner, AbortSignal.timeout(45_000)])
    const action = path === '/officeace/accounts/save' && body.id !== undefined ? 'account.update' : OFFICE_ACTIONS[path]
    try {
      const result = await bounded(() => change(path, body, signal), signal)
      // Record a login once, after its grant and catalog have both been saved.
      if (action && path !== '/officeace/auth/start' && !('stage' in result && result.stage === 'pending')) {
        let details = {}
        if ((action === 'catalog.refresh' || action === 'models.save') && 'models' in result && Array.isArray(result.models)) {
          details = { total: result.models.length, enabled: result.models.filter(model => model.enabled).length }
        } else if (action === 'connection.test' && 'modelCount' in result) {
          details = { total: result.modelCount }
        } else if (action === 'checkin.manual' && 'already' in result) {
          // History counts accounts, never points or balances.
          details = result.already ? { skipped: 1 } : { claimed: 1 }
        }
        await recordActivity({ activity }, action, 'success', details)
      }
      return result
    } catch (error) {
      let failure = error
      if (!(error instanceof InputError)) {
        // Only the in-process gateway transport supplies safe error messages.
        const gateway = path === '/officeace/accounts/save' || path === '/officeace/auth/poll'
          || store.active?.kind !== 'host' && path !== '/officeace/accounts/connect'
        const message = gateway && error instanceof GatewayError ? error.message : '果办连接失败，请检查提供方授权或网关配置'
        if (path !== '/officeace/test' && body.id && store.active?.id === body.id && !signal.aborted) errors.set(body.id, message)
        failure = new InputError(message)
      }
      // An expired or cancelled session may still have an in-flight poll.
      if (action && !caller.aborted && !owner.aborted && !(error instanceof OfficeLoginError && error.code === 'timeout')) {
        await recordActivity({ activity }, action, 'error', { reason: failureReason(error) })
      }
      throw failure
    }
  }
  return { status, mutate, discover }
}
