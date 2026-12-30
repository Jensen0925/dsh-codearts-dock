import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { LlmRuntime } from '@deepseek-ai/dsh-llm'
import type { createActivityStore } from '../activity.js'
import { beijingDayKey } from '../checkin-time.js'
import { tryReserveLocalTask } from '../local-write-lock.js'
import { CONFIG_DIR } from '../paths.js'
import { MIN_CONTEXT_WINDOW } from '../context-budget.js'
import { activityReason, recordActivity } from '../features.js'
import { GatewayError } from '../gateway.js'
import { diffModels, type CatalogChanges } from '../models.js'
import { InputError, StateConflictError } from '../preferences.js'
import { OfficeAceAdapter, hasHost, loadHostCatalog, testOfficeModel } from './adapter.js'
import { OfficeAuthorization, OfficeLoginError } from './auth.js'
import { availabilityFailure, checkNativeModels, modelRejection, ModelValidationError } from './availability.js'
import { disabledVersion } from './contract.js'
import { claimOfficeCredits, readOfficeCredits } from './credits.js'
import { MODEL_DISABLED_CODE, MODEL_DISABLED_MESSAGE, OfficeAceClient, normalizeOfficeAceBaseUrl, validateOfficeAceApiKey } from './transport.js'
import {
  OFFICEACE, HOST_PROVIDER, OfficeAceStore, accountLabel, compatible, effectiveModel, modelAvailable, modelOverride, modelsFrom, nativeModelsFrom, readAvailability, sameNativeRevision, validateOverrides, visibleModels,
  type Account, type Model, type ModelAvailability, type NativeAccount, type State,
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
type History = Pick<ReturnType<typeof createActivityStore>, 'record' | 'read'>
/** The claim landed on its original account before the active account moved. */
class ClaimedConflict extends StateConflictError {
  constructor(readonly claimed: number, readonly already: boolean) { super('果办账号已变化，请重新查询积分') }
}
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
    if (error && typeof error === 'object' && 'providerCode' in error && error.providerCode === MODEL_DISABLED_CODE) return 'model_disabled'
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

// Older clients do not send a revision. A rename alone keeps the catalog
// revision stable, so forms editing the label also include its original value.
function accountForEdit(state: State, body: Record<string, unknown>) {
  const account = state.accounts.find(a => a.id === body.id)
  if ((body.updatedAt !== undefined && account?.updatedAt !== body.updatedAt)
    || (body.previousLabel !== undefined && account?.label !== body.previousLabel)) {
    throw new StateConflictError('果办账号已变更，请刷新后重试')
  }
  return account
}

// Reauthorization and key replacement reload a catalog too. Never opt an
// existing connection into newly listed models, even on implicit selection.
function selectionAfterReload(account: Account | undefined, models: Model[]) {
  if (!account || account.enabledIds !== null) return account?.enabledIds ?? null
  const previous = new Map(account.models.map(model => [model.id, compatible(model)]))
  if (previous.size === models.length && models.every(model => previous.get(model.id) === compatible(model))) return null
  return account.models.filter(compatible).map(model => model.id)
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

// Older builds did not persist a check-in time on the OfficeAce account; a
// successful manual claim only survives in the private activity history.
// Restore it only when a single native account and no later account-changing
// event make the owner unambiguous, and only for today in Beijing.
const LEGACY_CLAIM_BARRIERS = new Set([
  'account.add', 'account.update', 'account.remove', 'account.import', 'credentials.save', 'credentials.clear',
])
function restoreLegacyClaim(store: OfficeAceStore, activity: History | undefined) {
  // Current history can include a late success for an already removed account.
  if (!activity || !store.needsClaimMigration) return
  try {
    const natives = store.state.accounts.filter(account => account.kind === 'native')
    if (natives.length !== 1 || natives[0].claimedAt !== undefined) return
    const now = Date.now()
    const today = beijingDayKey(new Date(now))
    const records = activity.read()
    const claims = records.filter(record => record.action === 'checkin.manual' && record.status === 'success'
      && record.details.claimed === 1 && record.at <= now && beijingDayKey(new Date(record.at)) === today)
    if (claims.length !== 1) return
    const [claim] = claims
    // Activity reads newest-first. Order, not a strict timestamp comparison,
    // decides which records came after the claim (same-millisecond records exist).
    if (records.slice(0, records.indexOf(claim)).some(record => LEGACY_CLAIM_BARRIERS.has(record.action))) return
    store.restoreClaim(natives[0], claim.at)
  } catch { /* Missing or unreadable history cannot block normal startup. */ }
}

export function installOfficeAce(ctx: Context, settingsNs: string, owner: AbortSignal, codeArtsRegistered: boolean, activity?: History) {
  const store = new OfficeAceStore()
  restoreLegacyClaim(store, activity)
  const auth = new OfficeAuthorization(store, owner)
  const errors = new Map<string, string>()
  // Selection edits keep the same declaration array. Reconfiguration, removal
  // and reauthorization replace it, so stale diffs cannot follow a reused ID.
  const changesByCatalog = new WeakMap<Account['models'], CatalogChanges & { at: number }>()
  const attemptedLegacy = new WeakSet<Account['models']>()
  const validatingLegacy = new WeakSet<Account['models']>()
  let lastRequest: { source: Account['kind']; accountId: string; at: number } | undefined
  let registrationError: string | undefined
  const adapter = new OfficeAceAdapter(ctx.llm, store, owner, () => ctx.get('attachments'), (account, error, phase, modelId) => {
    const current = store.active
    const sameNative = account.kind === 'native' && currentNativeAccount(account) === current
    if (owner.aborted || !current || current !== account && !sameNative) return
    if (!phase) {
      errors.delete(account.id)
      return
    }
    const reason = failureReason(error)
    void recordActivity({ activity }, 'models.request', 'error', { reason, phase })
    errors.set(account.id, account.kind === 'host'
      ? 'Harness 果办请求失败，请检查原提供方的授权与额度'
      : reason === 'model_disabled' ? MODEL_DISABLED_MESSAGE
      : account.kind === 'native' ? '果办请求失败，请刷新模型目录或重新登录，并检查订阅与积分'
      : '网关请求失败，请检查连接、模型权限与额度')
    if (current.kind === 'native' && modelId && error && typeof error === 'object' && 'providerCode' in error) {
      const rejected = modelRejection(error.providerCode)
      if (rejected && current.models.some(model => model.id === modelId)) {
        try { saveAvailability(store.state, current, { [modelId]: rejected }, owner) }
        catch { /* Keep the original request failure if local state changed or cannot be saved. */ }
      }
    }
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
  ctx.on?.('llm/adapters-updated', () => {
    adapter.invalidateHost()
    if (!owner.aborted && store.active?.kind === 'host') notify()
  })

  function readStatus(): ReturnType<typeof status>
  function readStatus(view: 'accounts'): ReturnType<typeof accountStatus>
  function readStatus(view?: 'accounts') {
    if (store.reload()) {
      errors.clear()
      lastRequest = undefined
      if (store.active) {
        try { register() } catch { /* Report registrationError in the status. */ }
      } else unregister()
      notify()
      validateLegacyCatalog()
    }
    return view === 'accounts' ? accountStatus() : status()
  }

  // Composer polls need the account order and revisions, not the model catalog.
  function accountStatus() {
    const { accounts, activeId, autoSwitch } = store.state
    return {
      ok: true, activeId, autoSwitch, hostAvailable: hasHost(ctx.llm), lastRequest,
      accounts: accounts.map(a => ({
        id: a.id, kind: a.kind, label: a.label, updatedAt: a.updatedAt, refreshedAt: a.refreshedAt ?? a.updatedAt,
        ...(a.kind === 'native' && a.claimedAt ? { claimedAt: a.claimedAt } : {}),
        baseUrl: a.kind === 'gateway' ? a.baseUrl : '', modelCount: a.models.filter(model => modelAvailable(a, model.id)).length,
      })),
    }
  }

  function status() {
    const active = store.active
    const selected = active?.enabledIds && new Set(active.enabledIds)
    const models = active ? active.models.filter(model => modelAvailable(active, model.id)).map(upstream => {
      const overrides = modelOverride(active, upstream)
      const model = active.kind === 'host' ? upstream : effectiveModel(upstream, overrides)
      return {
        ...model, defaultStrength: model.defaultStrength ?? null, maxOutput: model.maxOutput ?? null,
        enabled: compatible(model) && modelAvailable(active, model.id) && (!selected || selected.has(model.id)), compatible: compatible(model),
        ...(active.kind === 'native' && active.availability?.[model.id] ? { availability: active.availability[model.id] } : {}),
        overrides, defaults: { context: upstream.context }, minContextWindow: MIN_CONTEXT_WINDOW,
        declaredImages: upstream.supportsImages, declaredAllowOff: upstream.allowOff,
        declaredStrengths: upstream.strengths, declaredDefaultStrength: upstream.defaultStrength ?? null,
      }
    }) : []
    const enabledIds = models.filter(model => model.enabled).map(model => model.id)
    return {
      ...accountStatus(),
      models, enabledIds, selectionIsDefault: active?.enabledIds === null, enabled: enabledIds.length, total: models.length,
      modelsLoading: active !== undefined && validatingLegacy.has(active.models),
      changes: active ? changesByCatalog.get(active.models) ?? null : null,
      lastError: registrationError ?? (active && errors.get(active.id)),
    }
  }

  function commit(snapshot: State, patch: Partial<State>, signal: AbortSignal) {
    signal.throwIfAborted()
    if (store.revision !== snapshot.revision) throw new StateConflictError('果办配置已变化，请刷新后重试')
    if (patch.accounts?.length) register()
    try { store.commit(snapshot, patch, signal) }
    catch (error) {
      if (!store.active) unregister()
      throw error
    }
    if (!store.active) unregister()
  }

  function saveAvailability(snapshot: State, account: NativeAccount, entries: Record<string, ModelAvailability>, signal: AbortSignal) {
    if (!store.state.accounts.includes(account)) throw new StateConflictError('果办账号或模型已变化，请重新检查')
    // A definite single-model failure removes that row. Keep the selection
    // revision stable so the remaining items in an existing batch can continue.
    const evidence = { ...account.availability, ...entries }
    const models = account.models.filter(model => evidence[model.id]?.status === 'available')
    const availability = readAvailability(evidence, models)
    commit(snapshot, updated(snapshot, { ...account, models, availability }), signal)
    notify()
  }

  // Availability-only updates may merge across concurrent requests. Catalog,
  // selection and authorization changes invalidate their earlier evidence.
  function currentNativeAccount(account: NativeAccount) {
    const current = store.active
    return sameNativeRevision(current, account) ? current : undefined
  }

  async function validateNativeCatalog(rows: Record<string, unknown>[], client: OfficeAceClient, signal: AbortSignal,
    current: () => void, previous?: NativeAccount) {
    const candidates = nativeModelsFrom(rows, true).filter(compatible)
    try {
      const results = await checkNativeModels(candidates, client, signal, current)
      current()
      const models = candidates.filter(model => results[model.id]?.status === 'available')
      return { models, availability: readAvailability(results, models) }
    } catch (error) {
      current()
      if (previous && error instanceof ModelValidationError) {
        // Keep last-known-good entries for inconclusive requests, but never
        // restore a model the same round explicitly rejected or withdrew.
        const disabled = new Set(rows.filter(disabledVersion).map(row => row.id))
        const candidateIds = new Set(candidates.map(model => model.id))
        const entries: Record<string, ModelAvailability> = Object.create(null)
        for (const model of previous.models) {
          const result = error.results[model.id]
          if (disabled.has(model.id)) entries[model.id] = {
            status: 'unavailable', reason: 'model_disabled', checkedAt: Date.now(),
          }
          else if (result?.status === 'unavailable') entries[model.id] = result
          else if (!candidateIds.has(model.id)) entries[model.id] = {
            status: 'unavailable', reason: 'not_found', checkedAt: Date.now(),
          }
        }
        if (Object.keys(entries).length) {
          saveAvailability(store.state, previous, entries, signal)
          errors.set(previous.id, error.message)
        }
      }
      throw error
    }
  }

  async function change(path: Mutation, body: Record<string, any>, signal: AbortSignal) {
    const snapshot = store.state
    // A claim has its own ownership check so another instance's confirmed
    // receipt can be returned without posting again. Cancellation is local.
    if (path !== '/officeace/claim' && path !== '/officeace/auth/cancel' && !store.isCurrent()) {
      throw new StateConflictError('果办配置已变化，请刷新后重试')
    }
    // Only the upstream lookup belongs to this generation. Registering the new
    // Dock route itself synchronously emits llm/adapters-updated.
    const hostSignal = AbortSignal.any([signal, adapter.hostSignal])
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
        return auth.poll(body.sessionId, signal, async ({ previous, originalId, grant, label, rows, client, signal: live }) => {
          // Preserve unrelated settings saved during login, but never recreate
          // a removed account even when the login began without an explicit ID.
          const existing = store.state.accounts.find(a => a.kind === 'native' && a.grant.subject === grant.subject)
          const current = () => {
            live.throwIfAborted()
            const saved = store.state.accounts.find(a => a.kind === 'native' && a.grant.subject === grant.subject)
            if (!store.isCurrent() || saved !== existing || saved?.id !== originalId || (previous && previous !== saved)) {
              throw new StateConflictError('原果办账号已变化，请重新登录')
            }
          }
          current()
          const id = existing?.id ?? randomUUID()
          const { models, availability } = await validateNativeCatalog(rows, client, live, current,
            existing?.kind === 'native' ? existing : undefined)
          const latest = store.state
          const patch = updated(latest, {
            kind: 'native', id, grant, models, availability, label: existing?.label ?? label,
            claimedAt: existing?.kind === 'native' ? existing.claimedAt : undefined,
            updatedAt: Math.max(Date.now(), (existing?.updatedAt ?? 0) + 1), enabledIds: selectionAfterReload(existing, models),
            overrides: existing?.overrides,
          })
          commit(latest, { ...patch, activeId: previous ? latest.activeId : id }, live)
          if (lastRequest?.accountId === id) lastRequest = undefined
          errors.delete(id)
          notify()
        })
      case '/officeace/credits':
      case '/officeace/claim': {
        const account = activeFor(snapshot, body)
        if (account.kind !== 'native') throw new InputError('请先用华为云账号登录果办并选中该账号')
        const claim = path === '/officeace/claim'
        const day = beijingDayKey()
        const release = claim && tryReserveLocalTask(join(CONFIG_DIR,
          'officeace-claim-' + createHash('sha256').update(account.grant.subject).digest('hex')))
        if (claim && !release) throw new StateConflictError('当前果办账号正在签到，请勿重复提交')
        try {
          // Avoid renewing a stale grant if a peer has already claimed. Recheck
          // after renewal because the active account or Beijing date can change.
          const prior = claim && store.checkClaimOwner(account, day)
          if (prior) return { ok: true, already: true, claimed: 0, claimedAt: prior }
          const token = await auth.token(account, signal)
          const confirmed = claim && store.checkClaimOwner(account, day)
          if (confirmed) return { ok: true, already: true, claimed: 0, claimedAt: confirmed }
          const submittedAt = Date.now()
          const result = await (claim ? claimOfficeCredits : readOfficeCredits)(token, signal)
          // An empty claim also means no eligible campaign. Only a confirmed
          // reward establishes a new check-in for the original account.
          const receipt = 'already' in result && !result.already && !signal.aborted
            ? await store.recordClaim(account, submittedAt, signal) : undefined
          const claimedAt = receipt?.claimedAt ?? account.claimedAt
          if (!sameNativeRevision(store.active, account) || receipt?.conflict) {
            // The reward was confirmed upstream, even if its original account
            // has since been removed. History only records the outcome.
            if ('already' in result) throw new ClaimedConflict(result.claimed, result.already)
            throw new StateConflictError('果办账号已变化，请重新查询积分')
          }
          return { ok: true, ...result, ...(claimedAt ? { claimedAt } : {}) }
        } finally { if (release) release() }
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
        const old = accountForEdit(snapshot, body)
        if (body.id !== undefined && old?.kind !== 'gateway') throw new InputError('找不到可更新的网关账号')
        if (snapshot.accounts.some(a => a !== old && a.kind === 'gateway' && a.baseUrl === baseUrl && a.apiKey === apiKey)) {
          throw new InputError('该网关与 API Key 已添加')
        }
        const client = new OfficeAceClient({ baseUrl, apiKey })
        const models = modelsFrom(await client.listModels(signal), apiKey)
        const sameGateway = old?.kind === 'gateway' && old.baseUrl === baseUrl ? old : undefined
        patch = updated(snapshot, {
          id: old?.id ?? randomUUID(), kind: 'gateway', label, baseUrl, apiKey, models,
          enabledIds: selectionAfterReload(sameGateway, models), overrides: sameGateway?.overrides,
          updatedAt: Math.max(Date.now(), (old?.updatedAt ?? 0) + 1),
        })
        break
      }
      case '/officeace/accounts/rename': {
        const account = accountForEdit(snapshot, body)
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
        const account = accountForEdit(snapshot, body)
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
        let models: Model[]
        let availability: Record<string, ModelAvailability> | undefined
        if (account.kind === 'native') {
          const access = await auth.access(account, signal, true)
          const rows = await access.catalog(signal)
          if (path === '/officeace/refresh') {
            const current = () => {
              if (store.active !== account || store.revision !== snapshot.revision || !store.isCurrent()) {
                throw new StateConflictError('果办账号或目录已变化，请重读模型目录')
              }
            }
            ;({ models, availability } = await validateNativeCatalog(rows, access.client, signal, current, account))
          } else models = nativeModelsFrom(rows)
        } else models = account.kind === 'host' ? await loadHostCatalog(ctx.llm, hostSignal, account.models)
          : modelsFrom(await new OfficeAceClient(account).listModels(signal), account.apiKey)
        if (account.kind === 'host') hostSignal.throwIfAborted()
        if (path === '/officeace/test') {
          // A probe must not replace the user's catalog, selection or drafts.
          signal.throwIfAborted()
          if (store.revision !== snapshot.revision) throw new StateConflictError('果办账号或目录已变更，请重新测试连接')
          errors.delete(account.id)
          return {
            ok: true, id: account.id, updatedAt: account.updatedAt, modelCount: models.length,
            compatibleCount: models.filter(compatible).length, elapsedMs: Date.now() - started,
          }
        }
        const updatedAt = Math.max(account.updatedAt + 1, Date.now())
        const changes = diffModels(account.models, models)
        const latest = changes.hasChanges ? { ...changes, at: updatedAt } : changesByCatalog.get(account.models)
        if (latest) changesByCatalog.set(models, latest)
        const enabledIds = selectionAfterReload(account, models)
        patch = updated(snapshot, { ...account, models, enabledIds, updatedAt, refreshedAt: updatedAt,
          ...(account.kind === 'native' ? { availability } : {}),
        })
        break
      }
      case '/officeace/models/select': {
        const account = activeFor(snapshot, body)
        const ids = new Set(account.models.filter(model => compatible(model) && modelAvailable(account, model.id)).map(m => m.id))
        if (body.enabledIds !== null && (!Array.isArray(body.enabledIds) || !body.enabledIds.every((id: string) => ids.has(id)))) {
          throw new InputError('只能启用当前目录中兼容且未确认不可用的果办模型')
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
          // An explicit preview replaces the saved override for this call.
          // An empty object previews the upstream defaults without saving.
          preview = validateOverrides(account, { [model.id]: body.overrides })[model.id] ?? null
        }
        const started = Date.now()
        try {
          await testOfficeModel(ctx.llm, account, effectiveModel(model, preview), account.kind === 'host' ? hostSignal : signal, auth, store)
        } catch (error) {
          if (account.kind === 'native' && !signal.aborted) {
            const result = availabilityFailure(error)
            // Parameter errors, network failures and cancellation are not
            // grounds to erase an earlier model availability decision.
            if (result.status === 'unavailable') {
              const current = currentNativeAccount(account)
              if (current?.models.some(row => row.id === model.id)) {
                saveAvailability(store.state, current, { [model.id]: result }, signal)
                if (error instanceof GatewayError) errors.set(account.id, error.message)
              }
            }
          }
          throw error
        }
        if (account.kind === 'host') hostSignal.throwIfAborted()
        if (account.kind === 'native') {
          const current = currentNativeAccount(account)
          if (!current?.models.some(row => row.id === model.id)) throw new StateConflictError('果办账号或模型已变化，请重新测试')
          saveAvailability(store.state, current, {
            [model.id]: { status: 'available', checkedAt: Date.now() },
          }, signal)
        } else if (store.active !== account) throw new StateConflictError('果办账号或模型已变化，请重新测试')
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
    if (path === '/officeace/accounts/activate' || path === '/officeace/accounts/remove') validateLegacyCatalog()
    return status()
  }

  async function mutate(path: Mutation, body: Record<string, any>, caller: AbortSignal) {
    const signal = AbortSignal.any([caller, owner, AbortSignal.timeout(45_000)])
    const original = store.active
    // Automatic balance refreshes must not crowd manual actions out of history.
    const action = path === '/officeace/credits' && body.background === true ? null
      : path === '/officeace/accounts/save' && body.id !== undefined ? 'account.update' : OFFICE_ACTIONS[path]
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
      if (error instanceof ClaimedConflict) {
        if (!caller.aborted && !owner.aborted) {
          await recordActivity({ activity }, 'checkin.manual', 'success', error.already ? { skipped: 1 } : { claimed: 1 })
        }
        throw error
      }
      let failure = error
      if (!(error instanceof InputError)) {
        // Only the in-process gateway transport supplies safe error messages.
        const gateway = path === '/officeace/accounts/save' || path === '/officeace/auth/poll'
          || original?.kind !== 'host' && path !== '/officeace/accounts/connect'
        const message = gateway && error instanceof GatewayError ? error.message : '果办连接失败，请检查提供方授权或网关配置'
        if ((path === '/officeace/refresh' || path === '/officeace/models/test')
          && original && store.active === original && !signal.aborted) errors.set(original.id, message)
        failure = new InputError(message)
      }
      // An expired or cancelled session may still have an in-flight poll.
      if (action && !caller.aborted && !owner.aborted && !(error instanceof OfficeLoginError && error.code === 'timeout')) {
        await recordActivity({ activity }, action, 'error', { reason: failureReason(error) })
      }
      throw failure
    }
  }
  function validateLegacyCatalog() {
    const account = store.active
    if (owner.aborted || account?.kind !== 'native' || attemptedLegacy.has(account.models)
      || !account.models.some(model => !modelAvailable(account, model.id))) return
    const snapshot = store.state
    attemptedLegacy.add(account.models)
    validatingLegacy.add(account.models)
    // Older caches lacked request evidence. Validate each declaration once on
    // adoption, rather than making status polls repeatedly send model requests.
    queueMicrotask(async () => {
      let interrupted = false
      try {
        if (owner.aborted) return
        if (store.active !== account) { interrupted = true; return }
        await mutate('/officeace/refresh', { id: account.id, updatedAt: account.updatedAt }, owner)
      } catch (error) {
        interrupted = error instanceof StateConflictError
        if (!owner.aborted && store.active === account) {
          errors.set(account.id, '果办模型验证未完成，请稍后重读模型目录或重新授权')
        }
      } finally {
        validatingLegacy.delete(account.models)
        if (interrupted) attemptedLegacy.delete(account.models)
        if (!owner.aborted) {
          // Configuration edits can interrupt a valid probe. Retry only after
          // local state made progress; external changes wait for status reload,
          // and write-lock conflicts must not repeatedly send paid requests.
          if (interrupted && store.isCurrent() && store.state !== snapshot) validateLegacyCatalog()
          notify()
        }
      }
    })
  }
  validateLegacyCatalog()
  return { status: readStatus, mutate, discover }
}
