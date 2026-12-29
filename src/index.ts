/**
 * Host entry for Maguo Dock and its optional OfficeAce provider.
 *
 * Responsibilities, in order of importance:
 *
 *   1. Register a native LLM adapter for the `codearts-dock` provider route, so
 *      the 码道 models appear in the model selector and answer real traffic.
 *   2. Refresh the model catalog from the gateway, on a timer and on demand.
 *   3. Serve local settings and composer routes for accounts and models.
 *   4. Register officeace-dock on demand with its own accounts and catalog.
 *
 * There is no local bridge process: the adapter speaks the gateway's
 * encrypted protocol in-process, so a model selection takes effect without a
 * restart and no port is occupied.
 */

import { randomUUID, createHash } from 'node:crypto'
import { join } from 'node:path'
import { isIP } from 'node:net'
import { CredentialProvider, CredentialError, type ResolvedCredential } from './credentials.js'
import { Catalog, validateContextOverrides } from './catalog.js'
import { type SelectionView, currentSelection, readStoredSelection, reloadSelection, selectionIds, SelectionConflict } from './model-selection.js'
import { installModelSettings } from './model-settings.js'
import { MIN_CONTEXT_WINDOW } from './context-budget.js'
import { MadaoClient, CHAT_PATH, DEFAULT_GATEWAY } from './gateway.js'
import { verifyModelCatalog } from './models.js'
import { errorMessage } from './errors.js'
import { BrowserAuthorization, ProbeError } from './browser-auth.js'
import { launchIsolatedBrowser, IsolatedBrowserError } from './isolated-browser.js'
import { resolveBrowserAccount } from './browser-credentials.js'
import { prepareAccountEntries, previewAccountEntries, resolveExistingAccountIdentities } from './account-identity.js'
import { createCodeArtsAdapter, PROVIDER_ID, PROVIDER_NAME } from './adapter.js'
import { installOfficeAce, OFFICE_MUTATIONS } from './officeace/service.js'
import { OfficeLoginError } from './officeace/auth.js'
import { OFFICEACE } from './officeace/store.js'
import { chatLifetime } from './chat-lifecycle.js'
import { reasoningLevels } from './reasoning.js'
import { isFailureFinish } from './protocol/sse.js'
import { isTextProbeEvent } from './protocol/completion.js'
import {
  listBenefits,
  parseCampaignId,
  parseIdentity,
  readCredit,
  readRoles,
  readAccountIdentity,
} from './account.js'
import {
  CREDENTIAL_PATH,
  listCandidates,
  maskKey,
  readSavedCredentials,
} from './credentials.js'
import {
  STORE_VERSION,
  AccountStoreError,
  activeAccount,
  addAccount,
  addBrowserAccount,
  addAccounts,
  clearAccounts,
  defaultLabel,
  exportStore,
  parseImport,
  locateStore,
  migrateAccountRouting,
  publicAccount,
  readStore,
  rememberAccountName,
  rememberAccountIdentity,
  accountIdentityKey,
  renameAccount,
} from './accounts.js'
import {
  claimDaily,
  readCheckin,
  readCheckinState,
  readFailureToday,
  claimAllDaily,
  addCheckinResult,
  newCheckinSummary,
  todaySummary,
  todayKey,
  retryStatus,
  nextCheckinRetryAt,
  nextDailyCheckinAt,
  recordCheckinReadFailure,
  clearCheckinCredentialFailure,
} from './checkin.js'
import { getSts } from './sts.js'
import { CONFIG_DIR } from './paths.js'
import { FEATURE_DEFAULTS, InputError, readPreferences, validatePreferences, validateSelection, normalizeSavedModelOverrides, normalizeRefreshInterval } from './preferences.js'
import { registerFeatureRoutes, applyPreferences, canSaveModelSelection, activateCatalogScope, activateAccountWithPreferences, removeAccountWithPreferences, saveAccountsWithPreferences, recordActivity, recordOperation, activityReason } from './features.js'
import { accountHealth } from './health.js'
import { ACTIVITY_LIMIT, createActivityStore, type ActivityRecord } from './activity.js'
import { createModelReader, modelTestRevision } from './model-view.js'
import { candidateCatalogReader, type RouteOwner } from './candidate-catalog.js'
import { createAccountPool, orderedPoolMembers } from './pool.js'
import { routingFor, type RoutingSettings } from './account-routing.js'
import { CAPABILITY_TEST_MAX_TOKENS, CAPABILITY_THINKING_MAX_TOKENS, selectCapabilityTests, testModelCapabilities, unsupportedCapability } from './model-tests.js'
import { ENV_AK, ENV_SK, ENV_TOKEN } from './paths.js'

/** Plugin name; also the client module id. */
export const name = 'dsh-codearts-dock'

/** Services this plugin needs before it can activate. */
import z from '@deepseek-ai/schemastery'

const modelOverridesSchema = z.dict(z.object({
  images: z.boolean(),
  allowOff: z.boolean(),
  defaultStrength: z.string(),
  context: z.natural(),
}))

// The Host exposes volatile fields as editable settings without remounting
// the adapter. Arrays replace atomically on update, including removed overrides.
export const Config = z.object({
  enabled: z.boolean().default(true).description('关掉即禁用这个 provider，无需卸载插件'),
  gateway: z.string().description('网关地址，留空用内置地址'),
  refreshIntervalMs: z.number().min(60000).max(86400000).step(1).description('模型目录与积分的刷新间隔（毫秒）'),
  composerChip: z.boolean().default(true).description('在输入框旁显示积分'),
  dailyCheckinEnabled: z.boolean().default(false).description('开启后每天北京时间 09:00 起自动领取可领取的每日签到活动'),
  accountAutoSwitchEnabled: z.boolean().default(false).description('仅从勾选账号中自动选择，默认关闭'),
  accountPoolIds: z.array(z.string()).description('参与自动切换的本地账号 id；新增账号默认不入池'),
  registerProvider: z.boolean().default(true).description('是否注册码道这个 provider 路由'),
  enabledModelIds: z.array(z.string()).description('启用的模型；留空表示全部'),
  modelOverrides: modelOverridesSchema.description('按模型覆盖能力开关、上下文与默认推理强度'),
  modelSelections: z.array(z.object({
    scope: z.string().required(),
    confirmedEmpty: z.boolean(),
    selectionToken: z.string(),
    enabledModelIds: z.array(z.string()),
    modelOverrides: modelOverridesSchema,
  })).description('按网关和账号保存的模型选择与参数覆盖').volatile(),
})

export const inject = ['llm']

/** Route prefix for this plugin's HTTP surface. */
const ROUTE_PREFIX = '/plugins/dsh-codearts-dock'

/** Default refresh period for the catalog and the credit reading. */
const DEFAULT_REFRESH_MS = 5 * 60 * 1000
/** Bound profile activation, not the background discovery request. */
const CATALOG_STARTUP_MS = 5_000

type DockSettings = SelectionView['settings'] & RoutingSettings & {
  enabled: boolean
  gateway?: string
  refreshIntervalMs: number
  composerChip: boolean
  registerProvider: boolean
  dailyCheckinEnabled: boolean
}
type CheckinTarget = Awaited<ReturnType<typeof prepareCheckinTarget>>
type PreparationFailure = { id: string; ok: false; reason: string } & ReturnType<typeof retryStatus>
type CheckinView = Awaited<ReturnType<typeof readCheckin>>
type CheckinInspection = { signature: string; state: CheckinView | null; error: string | null }

/** Defaults also used by direct mounts without a Loader schema. */
export const DEFAULTS = {
  ...FEATURE_DEFAULTS,
  /** Turn the provider off without uninstalling the bundle. */
  enabled: true,
  /**
   * The user's model selection.
   *
   * An undiscovered scope starts at null. First complete discovery records
   * the exact IDs, including an explicit marker for an empty roster. Later
   * additions require opt-in, even when the cache has been evicted.
   */
  enabledModelIds: null,
  /** Per-model capability overrides: image input and whether "off" is offered. */
  modelOverrides: {},
  /** Gateway root, for a proxy or a regional deployment. */
  gateway: undefined,
  /** Catalog and credit refresh period, in milliseconds. */
  refreshIntervalMs: DEFAULT_REFRESH_MS,
  /** Show the credit reading beside the composer. */
  composerChip: true,
  /** Register the 码道 provider route at all. */
  registerProvider: true,
}

/**
 * Activate the plugin.
 * @param {any} ctx the Host plugin context.
 * @param {any} config the row's configuration.
 */
export function apply(ctx, config = {}) {
  /**
   * The settings namespace this plugin owns.
   *
   * Read from the Loader entry rather than hard-coded: the entry id is what the
   * profile patch names, and a hard-coded string silently stops matching the
   * moment a user renames the row. `ctx.fiber.entry` is added by the Loader, so
   * it is absent on a host that mounts the plugin directly — hence the probe
   * with a documented fallback, which mirrors the first-party plugins.
   */
  const settingsNs =
    typeof ctx?.fiber?.entry?.options?.id === 'string' && ctx.fiber.entry.options.id !== ''
      ? ctx.fiber.entry.options.id
      : name

  const settings: DockSettings = { ...DEFAULTS, ...config, modelSelectionScope: null, modelSelectionScopes: {} }
  // Schemastery materializes omitted arrays as []. For the host form, empty means all.
  if (Array.isArray(settings.enabledModelIds) && !settings.enabledModelIds.length) settings.enabledModelIds = null
  settings.gateway = settings.gateway?.trim() || undefined
  // Restore before timers and adapters start; preferences never include credentials.
  const savedPreferences = readPreferences()
  try { Object.assign(settings, validatePreferences(savedPreferences)) } catch {}
  settings.refreshIntervalMs = normalizeRefreshInterval(settings.refreshIntervalMs)
  if (savedPreferences.modelSelectionScopes && typeof savedPreferences.modelSelectionScopes === 'object') {
    for (const [scope, selection] of Object.entries(savedPreferences.modelSelectionScopes)) {
      if (!/^[a-f0-9]{64}$/.test(scope)) continue
      try { settings.modelSelectionScopes[scope] = readStoredSelection(selection) } catch {}
    }
  }
  settings.modelSelectionScope = Object.hasOwn(settings.modelSelectionScopes, savedPreferences.modelSelectionScope ?? '') ? savedPreferences.modelSelectionScope : null
  settings.modelOverrides = normalizeSavedModelOverrides(settings.modelOverrides)
  const locatedAtStartup = locateStore()
  Object.assign(settings, routingFor(locatedAtStartup.store, settings))
  const healthChecks = new Map()
  const healthCache = new Map()
  let checkinMutation = Promise.resolve()
  const serializeCheckin = <T>(operation: () => Promise<T>) => {
    const result = checkinMutation.then(operation)
    checkinMutation = result.then(() => {}, () => {})
    return result
  }
  let rescheduleCatalog = () => {}
  let rescheduleDailyCheckin: (runNow?: boolean) => void = () => {}
  if (settings.enabled === false) return

  const lifecycle = new AbortController()
  ctx.effect(() => () => lifecycle.abort(new DOMException('插件已卸载', 'AbortError')), 'codearts-dock: task lifecycle')
  const ownedFetch: typeof fetch = (input, init: RequestInit = {}) => fetch(input, { ...init, signal: init.signal ? AbortSignal.any([init.signal, lifecycle.signal]) : lifecycle.signal })

  const logger = createLogger()
  // Old files remain readable until a validated replacement is ready. A failed
  // migration retries on the next local write or startup without any remote work.
  if (!locatedAtStartup.error && !locatedAtStartup.store.routing &&
    (settings.accountPoolIds.length || 'accountPoolIds' in savedPreferences || 'accountAutoSwitchEnabled' in savedPreferences)) {
    void migrateAccountRouting(settings, lifecycle.signal).catch(() => {
      if (!lifecycle.signal.aborted) logger('账号池设置尚未迁移，暂时沿用旧偏好。请检查本机配置目录。')
    })
  }
  // Global to this plugin instance. Never attach an identifier to conversation
  // content or persist account names in the activity history.
  let lastRequest: { source: string; accountId: string | null; at: number } | null = null
  let lastFailure: { at: number; reason: string; phase: string } | null = null
  const pendingActivity = new Set()
  let activityDisposed = false
  function managedHistory(path?: string) {
    const store = createActivityStore({ path })
    const track = (operation) => {
      if (activityDisposed || lifecycle.signal.aborted) return Promise.resolve(false)
      const write = Promise.resolve().then(() => !activityDisposed && !lifecycle.signal.aborted && operation()).catch(() => false)
      pendingActivity.add(write)
      void write.finally(() => pendingActivity.delete(write))
      return write
    }
    return {
      read: store.read,
      record: (...args: Parameters<typeof store.record>) => track(() => store.record(...args)),
      clear: () => track(store.clear),
    }
  }
  const activity = managedHistory()
  const officeActivity = managedHistory(join(CONFIG_DIR, 'officeace-activity.json'))
  ctx.effect(() => async () => {
    activityDisposed = true
    await Promise.allSettled([...pendingActivity])
  }, 'codearts-dock: activity history')
  const credentials = new CredentialProvider()
  const catalog = new Catalog({ log: logger })
  ctx.effect(() => () => catalog.dispose(), 'codearts-dock: catalog lifecycle')
  const profileModels = installModelSettings({ ctx, config, settingsNs, settings, catalog, signal: lifecycle.signal, logger })
  catalog.deferFallback = true
  // Only unscoped defaults are safe before the current identity is known.
  if (!Object.keys(settings.modelSelectionScopes).length) {
    catalog.configure({ enabledIds: settings.enabledModelIds, overrides: settings.modelOverrides })
  }
  const CATALOG_CACHE = join(CONFIG_DIR, 'catalog.json')
  // Restore only after resolving the current gateway/principal scope.

  // One gateway client for the read-only endpoints, rebuilt when the
  // credential is renewed.
  let shared: (ResolvedCredential['key'] & { gateway?: string; client: MadaoClient }) | null = null
  const client = async () => {
    const resolved = await credentials.resolve()
    lifecycle.signal.throwIfAborted()
    const gateway = settings.gateway
    const key = { ...resolved.key }
    if (shared && shared.gateway === gateway && shared.ak === key.ak && shared.sk === key.sk && shared.securityToken === key.securityToken) {
      return { client: shared.client, resolved }
    }
    const next = new MadaoClient({
      credentials: key,
      gateway,
      fetch: ownedFetch,
    })
    shared = { client: next, gateway, ak: key.ak, sk: key.sk, securityToken: key.securityToken }
    return { client: next, resolved }
  }

  let catalogOwner: (RouteOwner & { input: string }) | undefined
  const accountPool = createAccountPool({
    owner: () => catalogOwner?.input === inputSignature() ? catalogOwner : undefined,
    inspect: candidateCatalogReader(),
    defaultRevision: () => inputSignature(),
    scopeOf: resolved => scopeOf(resolved),
    settings: () => settings,
    store: readStore,
    hasEnvironment: () => Boolean(process.env[ENV_AK]?.trim() && process.env[ENV_SK]?.trim()),
    resolveDefault: () => credentials.resolve(),
    resolveAccount: async (account, signal) => {
      const { credentials: key, expected } = await resolveAccountAccess(account, signal ?? lifecycle.signal)
      return { key, expected, accountId: account.id, source: 'file', label: account.label ?? defaultLabel(account.ak) }
    },
    onSwitch: (change) => recordActivity({ activity }, 'account.autoswitch', 'success', { reason: change.reason }),
  })

  const office = installOfficeAce(ctx, settingsNs, lifecycle.signal, settings.registerProvider !== false, officeActivity)
  // ── the LLM adapter ──────────────────────────────────────────────────────
  if (settings.registerProvider !== false) {
    const recordChatFailure = (reason, phase) => {
      lastFailure = { at: Date.now(), reason, phase }
      return recordActivity({ activity }, 'models.request', 'error', { reason, phase })
    }
    const adapter = createCodeArtsAdapter({
      credentials,
      accountPool,
      catalog,
      signal: lifecycle.signal,
      chats: chatLifetime(ctx, recordChatFailure),
      classifyError: activityReason,
      gateway: () => settings.gateway,
      attachments: () => ctx.get('attachments'),
      log: logger,
      onRequest: ({ source, accountId }) => {
        lastRequest = { source, accountId: accountId ?? null, at: Date.now() }
      },
      onError: (error, phase) => recordChatFailure(activityReason(error), phase),
    })
    ctx.effect(() => ctx.llm.registerAdapter([PROVIDER_ID], adapter), 'codearts-dock: llm adapter')

    // The adapter alone is NOT enough. Settings → Models builds its rows by
    // joining the registered routes with this directory and then rendering the
    // DIRECTORY: a provider with an adapter but no directory entry has no row
    // there at all, so the plugin looked half-installed — its models routable
    // from the picker yet invisible in the page where a user inspects and edits
    // providers. One registration, two surfaces.
    ctx.effect(
      () =>
        ctx.llm.registerConfigurableProviders([
          {
            provider: PROVIDER_ID,
            displayName: PROVIDER_NAME,
            settingsNs,
            settingsPath: [],
            declared: false,
          },
        ]),
      'codearts-dock: configurable provider directory',
    )

    // Offer model discovery in the shape that settings surface expects, so a
    // provider edited there can interrogate this plugin's catalog.
    ctx.effect(
      () =>
        ctx.llm.registerModelDiscovery(settingsNs, async (request) => {
          if (request?.provider === OFFICEACE.id) return office.discover()
          if (catalog.source !== 'gateway') return []
          return catalog.models().filter(model => model.context >= MIN_CONTEXT_WINDOW).map((model) => ({
            id: model.id,
            name: model.ratio ? `${model.name} · ${model.ratio}` : model.name,
            contextWindow: model.context,
            maxTokens: model.maxOutput,
            inputModalities: model.supportsImages ? ['text', 'image'] : ['text'],
          }))
        }),
      'codearts-dock: model discovery',
    )
  }

  // ── catalog refresh ──────────────────────────────────────────────────────
  let finishStartup: (() => void) | undefined
  const publishCatalog = (changed: boolean) => {
    const firstPublication = catalog.deferFallback
    catalog.deferFallback = false
    finishStartup?.()
    if (changed || firstPublication) ctx.emit('llm/models-updated', PROVIDER_ID)
  }
  let refreshing = null
  let refreshInput: string | null = null
  let refreshGeneration = 0
  const inputSignature = () => {
    const located = locateStore()
    const selected = activeAccount(located.store)
    // The desktop CodeArts credential is a lower-priority candidate, but it is
    // still an identity input. Read its candidate fingerprint so a sign-in
    // switch invalidates an in-flight catalog refresh even when no env/file
    // account changed.
    const candidateInputs = listCandidates().map(candidate => ({
      source: candidate.source, accountId: candidate.accountId ?? null,
      ak: candidate.key?.ak ?? null, sk: candidate.key?.sk ?? null, token: candidate.key?.securityToken ?? null,
      expiresAt: candidate.key?.expiresAt ?? null,
    }))
    return createHash('sha256')
      .update(JSON.stringify([settings.gateway ?? DEFAULT_GATEWAY,
        process.env[ENV_AK], process.env[ENV_SK], process.env[ENV_TOKEN],
        selected?.id, selected?.ak, selected?.sk, selected?.securityToken, selected?.identityKey, located.status]))
      .update(JSON.stringify(candidateInputs)).digest('hex')
  }
  const scopeOf = (resolved) => {
    const stored = resolved.accountId && locateStore().store.accounts.find(account => account.id === resolved.accountId)
    const identity = parseIdentity(resolved.key.securityToken)
    const candidate = listCandidates().find(entry => entry.source === resolved.source && entry.accountId === resolved.accountId)
    const confirmed = identity.domainId && identity.userId ? accountIdentityKey({ domainId: identity.domainId, userId: identity.userId }) : null
    if (stored?.identityKey && confirmed && stored.identityKey !== confirmed) throw new InputError('当前凭证与账号主体不一致，请重新登录')
    const principal = stored?.identityKey ?? confirmed
      ?? ['credential-source', resolved.source, stored?.ak ?? candidate?.key.ak ?? resolved.key.ak]
    return createHash('sha256').update(JSON.stringify([new URL(settings.gateway || DEFAULT_GATEWAY).href.replace(/\/$/, ''), principal, 1])).digest('hex')
  }
  // A failed local write must retry the original IDs, even across a scope switch.
  const pendingBaselines = new Map<string, string[]>()
  const baselineNotices = new Set<string>()
  let catalogFailed = false
  const catalogActivity = async (result, error?: unknown) => {
    const failed = Boolean(error || result.error || result.source !== 'gateway')
    if (failed && !catalogFailed) {
      await recordActivity({ activity }, 'catalog.refresh', 'error', { reason: activityReason(error ?? (result.error ? { message: result.error } : null)) })
    } else if (!failed && (catalogFailed || result.changed)) {
      await recordActivity({ activity }, 'catalog.update', 'success', { total: catalog.models().length, enabled: catalog.visible().length })
    }
    catalogFailed = failed
  }
  const refresh = async (retries = 1) => {
    if (lifecycle.signal.aborted) return { changed: false, source: catalog.source, stale: true }
    const input = inputSignature()
    if (refreshing && refreshInput === input) return refreshing
    if (refreshInput !== null && refreshInput !== input) {
      catalog.deferFallback = true
      catalog.activateScope(null)
      ctx.emit('llm/models-updated', PROVIDER_ID)
    }
    refreshInput = input
    const generation = ++refreshGeneration
    const isCurrent = () => !lifecycle.signal.aborted && generation === refreshGeneration && input === inputSignature()
    const staleResult = () => retries > 0 && !lifecycle.signal.aborted && generation === refreshGeneration && input !== inputSignature()
      ? refresh(retries - 1)
      : { changed: false, source: catalog.source, stale: true }
    catalog.invalidate()
    const pending = (async () => {
      try {
        const { client: gateway, resolved } = await client()
        if (!isCurrent()) return staleResult()
        const scope = scopeOf(resolved)
        const changedScope = catalog.scope !== scope
        const identity = parseIdentity(resolved.key.securityToken)
        catalogOwner = { input, scope, gateway: gateway.gateway, accountId: resolved.accountId,
          tenant: identity.domainId && identity.userId ? identity.domainId.trim() : undefined }
        if (changedScope) catalog.deferFallback = true
        const scopeDeps = { settings, catalog, ctx, profileModels, signal: lifecycle.signal }
        if (!await activateCatalogScope(scopeDeps, scope, isCurrent)) return staleResult()
        profileModels.migrate()
        reloadSelection(scopeDeps)
        const confirmBaseline = async () => {
          if (selectionIds(currentSelection(settings)) !== null) { pendingBaselines.delete(scope); return }
          const ids = pendingBaselines.get(scope) ?? catalog.models().map(model => model.id)
          pendingBaselines.set(scope, ids)
          catalog.configure({ enabledIds: ids, overrides: settings.modelOverrides })
          await applyPreferences({ ...scopeDeps, isCurrent, baseline: true, confirmedIds: ids }, current =>
            isCurrent() && catalog.scope === scope && selectionIds(currentSelection(current)) === null
              ? { enabledModelIds: ids.length ? ids : null } : {})
          if (selectionIds(currentSelection(settings)) !== null) pendingBaselines.delete(scope)
          if (isCurrent()) baselineNotices.add(scope)
        }
        // A matched v2 cache can supply legacy "all" IDs exactly once. The
        // authoritative scope survives both cache replacement and removal.
        if (changedScope && catalog.loadPersisted(CATALOG_CACHE, scope)) {
          await confirmBaseline()
          if (!isCurrent()) return staleResult()
          publishCatalog(true)
        }
        const result = await catalog.refresh(gateway, { scope, revision: healthSignature(resolved.key, settings.gateway), signal: lifecycle.signal, isCurrent })
        if (!isCurrent() || result.stale) return staleResult()
        if (result.source === 'gateway' && !result.error) await confirmBaseline()
        if (!isCurrent()) return staleResult()
        // A successful revalidation advances the cache timestamp even on an identical roster.
        if (result.source === 'gateway' && !result.error && profileModels.canCacheCatalog) catalog.persist(CATALOG_CACHE)
        publishCatalog(result.changed)
        await catalogActivity(result)
        return result
      } catch (error) {
        if (!isCurrent()) return staleResult()
        logger(`刷新失败：${errorMessage(error)}`)
        publishCatalog(false)
        await catalogActivity({ source: catalog.source }, error)
        return { changed: false, source: catalog.source, error: errorMessage(error) }
      } finally {
        if (refreshing === pending) refreshing = null
      }
    })()
    refreshing = pending
    return pending
  }

  // Recording a legacy principal can change both the credential fingerprint
  // and the model selection scope. Rebind before returning from the probe.
  const backfillIdentity = async (...args: Parameters<typeof rememberAccountIdentity>) => {
    if (await rememberAccountIdentity(...args) && catalogOwner && refreshInput !== inputSignature()) await refresh()
  }

  // Registration is synchronous. Await only a usable cache, the first discovery
  // outcome or a bounded wait, so slow credentials cannot block the profile.
  const startup = settings.registerProvider === false ? undefined : new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer)
      lifecycle.signal.removeEventListener('abort', done)
      finishStartup = undefined
      resolve()
    }
    const timer = setTimeout(done, CATALOG_STARTUP_MS)
    lifecycle.signal.addEventListener('abort', done, { once: true })
    finishStartup = done
  })
  void refresh().catch(error => {
    if (lifecycle.signal.aborted) return
    logger(`启动模型刷新失败：${errorMessage(error)}`)
    finishStartup?.()
  })

  ctx.effect(() => {
    let timer
    let disposed = false
    const schedule = () => {
      clearTimeout(timer)
      if (disposed) return
      timer = setTimeout(async () => { await refresh(); schedule() }, normalizeRefreshInterval(settings.refreshIntervalMs))
      timer.unref?.()
    }
    rescheduleCatalog = schedule
    schedule()
    return () => { disposed = true; clearTimeout(timer); rescheduleCatalog = () => {} }
  }, 'codearts-dock: catalog refresh timer')

  // Automatic check-in is opt-in and starts at 09:00 Beijing time. Both startup
  // catch-up and durable retries honour that boundary, regardless of host zone.
  ctx.effect(() => {
    let disposed = false
    let timer
    let running: Promise<ReturnType<typeof newCheckinSummary> | null> | null = null
    const enabled = () => !disposed && !lifecycle.signal.aborted && settings.dailyCheckinEnabled === true
    const canRun = () => {
      const now = new Date()
      return enabled() && nextDailyCheckinAt(now, now.getTime()) <= now.getTime()
    }
    const schedule = () => {
      clearTimeout(timer)
      timer = undefined
      if (!enabled() || running) return
      const now = new Date()
      let next
      try {
        const retryAt = nextCheckinRetryAt({ accountIds: readStore().accounts.map(account => account.id), dailyOnly: true, now })
        next = nextDailyCheckinAt(now, retryAt)
      } catch (error) {
        // A local read failure must not reject run().finally() or disable future runs.
        logger(`无法读取签到计划：${errorMessage(error)}`)
        next = nextDailyCheckinAt(now, now.getTime() + DEFAULT_REFRESH_MS)
      }
      timer = setTimeout(() => {
        timer = undefined
        void run()
      }, Math.max(1000, next - now.getTime()))
      timer.unref?.()
    }
    const run = () => {
      if (!enabled()) return Promise.resolve(null)
      if (running) return running
      if (!canRun()) {
        schedule()
        return Promise.resolve(null)
      }
      clearTimeout(timer)
      timer = undefined
      running = (async () => {
        const targets: CheckinTarget[] = []
        const credentialFailures: PreparationFailure[] = []
        for (const account of readStore().accounts) {
          if (!canRun()) break
          if (!hasAccount(account.id)) continue
          const now = new Date()
          const pendingRead = readFailureToday(readCheckinState(), account.id, now)
          if (pendingRead?.day === todayKey(now) && !['ready', 'not_attempted'].includes(retryStatus(pendingRead, now).retryState)) continue
          try {
            const target = await prepareCheckinTarget(account, settings.gateway, lifecycle.signal, ownedFetch, backfillIdentity)
            targets.push(target)
          } catch (error) {
            const shouldContinue = () => canRun() && matchesStoredAccount(account)
            if (!shouldContinue()) continue
            const failure = await recordCheckinReadFailure(account.id, error, { prefix: '准备签到凭证失败', phase: 'credentials', signal: lifecycle.signal, shouldContinue })
            credentialFailures.push({ id: account.id, ok: false, reason: errorMessage(error), ...retryStatus(failure) })
            logger(`每日自动签到跳过账号「${account.label ?? defaultLabel(account.ak)}」：${errorMessage(error)}`)
          }
        }
        if (!canRun()) return null
        const summary = await serializeCheckin(() => claimAllDaily({
          targets, dailyOnly: true, signal: lifecycle.signal, shouldContinue: canRun,
        }))
        if (!canRun()) return null
        for (const failure of credentialFailures) addCheckinResult(summary, failure.id, failure)
        // A retry state also changes after an unsuccessful write or a successful
        // eligibility re-read, so cached rows must not keep showing old counts.
        healthCache.clear()
        healthChecks.clear()
        logger(`每日自动签到完成，${summary.claimed} 个账号全部完成，${summary.partial} 个部分完成，${summary.failed} 个失败，${summary.skipped} 个跳过`)
        const outcome = checkinActivityOutcome(summary)
        await recordActivity({ activity }, 'checkin.auto', outcome.status, outcome.details)
        return summary
      })().catch((error) => {
        logger(`每日自动签到失败：${errorMessage(error)}`)
        void recordActivity({ activity }, 'checkin.auto', 'error', { reason: activityReason(error) })
        return null
      }).finally(() => { running = null; schedule() })
      return running
    }
    rescheduleDailyCheckin = (runNow = false) => {
      clearTimeout(timer)
      timer = undefined
      if (!enabled()) return
      if (runNow) void (running ? running.then(() => run()) : run())
      else schedule()
    }
    if (enabled()) void run()
    return () => {
      disposed = true
      clearTimeout(timer)
      rescheduleDailyCheckin = () => {}
    }
  }, 'codearts-dock: daily check-in timer')

  // ── HTTP surface for the settings page and the chip ──────────────────────
  ctx.inject(['webServer'], (webCtx) => {
    const route = (path, handler) => {
      webCtx.effect(
        () =>
          webCtx.webServer.register({
            // EXACT, not prefix: each of these is one path. A prefix registration
            // makes `/models` also claim `/models/select`, so a missing route
            // silently answers with a neighbour's payload instead of a 404 —
            // which is exactly how "saving the model selection did nothing"
            // looked like a save bug.
            kind: 'exact',
            path: `${ROUTE_PREFIX}${path}`,
            handler: (req, res) => {
              void handleRoute(req, res, handler, lifecycle.signal)
            },
          }),
        `codearts-dock: route ${path}`,
      )
    }

    const deps = {
      credentials, accountPool, catalog, scopeOf, client, refresh, backfillIdentity, logger, settings, ctx, settingsNs, profileModels,
      get lastRequest() { return lastRequest },
      get lastFailure() {
        if (lastFailure) return lastFailure
        const previous = activity.read().find(entry => entry.action === 'models.request' && entry.status === 'error')
        return previous ? { at: previous.at, reason: previous.details.reason, phase: previous.details.phase } : null
      },
      get catalogLoading() { return Boolean(refreshing) },
      get baselineAdopted() { return catalog.scope !== null && baselineNotices.has(catalog.scope) },
      get baselinePending() { return catalog.scope !== null && pendingBaselines.has(catalog.scope) || !profileModels.canCacheCatalog },
      get selectionIncomplete() {
        // A fallback roster can hide enabled models and overrides on disabled
        // models. Inspect the saved selection before /models filters it down.
        if (catalog.source !== 'fallback' || catalog.scope !== settings.modelSelectionScope) return false
        const ids = new Set(catalog.models().map(model => model.id))
        return (settings.enabledModelIds ?? []).some(id => !ids.has(id)) ||
          Object.keys(settings.modelOverrides ?? {}).some(id => !ids.has(id))
      },
      signal: lifecycle.signal, fetch: ownedFetch, activity, healthChecks, healthCache, serializeCheckin,
      isCatalogCurrent: () => !lifecycle.signal.aborted && catalog.scope === settings.modelSelectionScope && refreshInput === inputSignature(),
      rescheduleCatalog: () => rescheduleCatalog(),
      rescheduleDailyCheckin: (runNow) => rescheduleDailyCheckin(runNow),
      invalidateAccounts: () => { shared = null; healthCache.clear(); healthChecks.clear(); tripleCache.clear(); triplePending.clear() },
    }

    const browserAuth = new BrowserAuthorization({ onFinished: sessionId => { void closeIsolatedBrowser(sessionId) }, onAuthorized: async (grant, signal) => {
      signal.throwIfAborted()
      const temporary = { ak: grant.ak, sk: grant.sk, securityToken: grant.securityToken }
      const verifier = new MadaoClient({ credentials: temporary, gateway: settings.gateway,
        fetch: (input, init) => fetch(input, { ...init, redirect: 'error', signal }) })
      await verifyModelCatalog(verifier, { signal })
      signal.throwIfAborted()
      let identity
      try { identity = await readAccountIdentity(verifier) }
      catch { signal.throwIfAborted(); throw new ProbeError('identity_verification_failed') }
      const identityKey = accountIdentityKey(identity)
      const identified = await resolveExistingAccountIdentities([identityKey], { gateway: settings.gateway, signal })
      if (identified.unconfirmedDuplicate) throw new ProbeError('existing_identity_unavailable')
      signal.throwIfAborted()
      const saved = await saveAccountsWithPreferences(deps, () => addBrowserAccount(grant, { signal, identity }))
      rescheduleDailyCheckin(true)
      void refresh()
      return { id: saved.account.id, added: saved.added }
    } })
    const isolatedBrowsers = new Map()
    const isolatedCleanup = new Map()
    const closeIsolatedBrowser = (sessionId) => {
      if (isolatedCleanup.has(sessionId)) return isolatedCleanup.get(sessionId)
      const owned = isolatedBrowsers.get(sessionId)
      if (!owned) return Promise.resolve()
      isolatedBrowsers.delete(sessionId)
      const cleanup = owned.browser.close().catch(() => {}).finally(() => isolatedCleanup.delete(sessionId))
      isolatedCleanup.set(sessionId, cleanup)
      return cleanup
    }
    webCtx.effect(() => async () => {
      const active = [...isolatedBrowsers.keys()]
      browserAuth.dispose()
      await Promise.allSettled([...active.map(closeIsolatedBrowser), ...isolatedCleanup.values()])
    }, 'codearts-dock: browser authorization')
    route('/auth/browser/start', async (req) => {
      const body = await readJsonBody(req)
      if (body.mode !== undefined && body.mode !== 'isolated') throw new HttpError(400, '授权模式无效')
      if (body.mode !== 'isolated') return browserAuth.start()
      if (!isLocalBrowserOrigin(req)) return { ok: false, code: 'local_browser_required', error: '此方式需要在运行 Harness 的本机桌面打开。' }

      const session = await browserAuth.start()
      try {
        const browser = await launchIsolatedBrowser(session.authorizeUrl, { signal: req.codeartsSignal })
        if (['complete', 'failed', 'cancelled', 'timeout'].includes(browserAuth.status(session.sessionId).stage)) {
          await browser.close().catch(() => {})
          return { ok: false, code: 'isolated_browser_cancelled', error: '已取消本次授权。' }
        }
        const owned = { browser }
        isolatedBrowsers.set(session.sessionId, owned)
        void browser.closed.then(() => {
          if (isolatedBrowsers.get(session.sessionId) !== owned) return
          isolatedBrowsers.delete(session.sessionId)
          try {
            if (browserAuth.status(session.sessionId).stage === 'waiting_browser') browserAuth.cancel(session.sessionId)
          } catch { /* The authorization may have been disposed already. */ }
        }).catch(() => {})
        return { ...session, browser: browser.browser, isolated: true, opened: true }
      } catch (error) {
        try { browserAuth.cancel(session.sessionId) } catch {}
        if (error instanceof IsolatedBrowserError) {
          const code = error.reason === 'browser_not_found' || error.reason === 'unsupported_platform'
            ? 'isolated_browser_unavailable'
            : error.reason === 'cancelled' ? 'isolated_browser_cancelled' : 'browser_launch_failed'
          const messageText = code === 'isolated_browser_unavailable'
            ? '未找到可用的 Chrome 或 Edge，请改用普通浏览器授权。'
            : code === 'isolated_browser_cancelled' ? '已取消本次授权。' : '无法启动独立浏览器窗口，请重试。'
          return { ok: false, code, error: messageText }
        }
        return { ok: false, code: 'browser_launch_failed', error: '无法启动独立浏览器窗口，请重试。' }
      }
    })
    route('/auth/browser/status', (_req, url) => browserAuth.status(url.searchParams.get('sessionId') ?? ''))
    route('/auth/browser/cancel', async (req) => {
      const body = await readJsonBody(req)
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
      const status = browserAuth.cancel(sessionId)
      await closeIsolatedBrowser(sessionId)
      return status
    })

    registerFeatureRoutes(route, deps, req => readJsonBody(req, { modelPreferences: true }))
    route('/officeace/status', (_req, url) => {
      const display = { composerChip: settings.composerChip !== false, refreshIntervalMs: settings.refreshIntervalMs }
      if (url.searchParams.get('view') === 'accounts') {
        return display.composerChip ? { ...office.status('accounts'), ...display } : { ok: true, ...display }
      }
      // History is channel-wide. It survives successful requests, account
      // changes and restarts, unlike the active connection's lastError.
      const issue = officeActivity.read().find(row => row.status !== 'success')
      return {
        ...office.status(),
        ...display,
        lastFailure: issue && {
          action: issue.action, at: issue.at, reason: issue.details.reason, phase: issue.details.phase,
        },
      }
    })
    for (const path of OFFICE_MUTATIONS) {
      route(path, async req => office.mutate(path, await readJsonBody(req, {
        modelPreferences: path === '/officeace/models/select',
      }), req.codeartsSignal))
    }

    for (const [path, history] of [['/activities', activity], ['/officeace/activities', officeActivity]] as const) {
      route(path, () => ({ ok: true, records: history.read(), limit: ACTIVITY_LIMIT }))
      route(path + '/clear', async (req) => {
        await readJsonBody(req)
        const clearing = lastFailure
        if (!await history.clear()) throw new HttpError(500, '无法清空活动记录，请重试')
        if (history === activity && lastFailure === clearing) lastFailure = null
        return { ok: true }
      })
    }

    route('/status', () => buildStatus(deps))
    const readModels = createModelReader(deps)
    route('/models', (req, url) => readModels(url.searchParams.get('view'), req.method === 'GET' ? req.headers?.['if-none-match'] : undefined))
    // A legacy `codearts` selection is ambiguous when both plugins are installed.
    // Advertise whether the same model can be explicitly selected through Dock;
    // the Host selection API owns the actual session/default write.
    route('/models/migration', (_req, url) => {
      const requested = url.searchParams.get('model')
      const model = typeof requested === 'string' ? catalog.find(requested) : undefined
      const effective = catalog.effective(model)
      const available = settings.registerProvider !== false && Boolean(model
        && catalog.visible().some(candidate => candidate.id === model.id)
        && effective?.context >= MIN_CONTEXT_WINDOW)
      return { ok: true, provider: PROVIDER_ID, available }
    })
    route('/models/test', (req) => recordOperation(deps, 'models.test', () => handleModelTest(req, deps)))
    route('/account', () => buildAccount(deps))
    route('/save', (req) => recordOperation(deps, 'credentials.save', () => handleSave(req, deps)))
    route('/test', () => recordOperation(deps, 'connection.test', () => handleTest(deps), (result) =>
      result.warning ? { status: 'warning' } : result.ok ? {} : { details: { reason: activityReason({ message: result.steps.find((step) => !step.ok)?.detail ?? '' }) } }))
    route('/refresh', () => handleRefresh(deps))
    route('/benefits', () => handleBenefits(deps))
    route('/claim', (req) => recordOperation(deps, 'checkin.manual', () => handleClaim(req, deps)))
    route('/clear', (req) => recordOperation(deps, 'credentials.clear', () => handleClear(req, deps)))

    // The account pool.
    route('/accounts', () => handleAccounts(deps))
    route('/accounts/routing', () => {
      const store = readStore()
      return { ok: true, activeId: store.activeId, routing: accountRouting(deps, store) }
    })
    route('/accounts/add', (req) => recordOperation(deps, 'account.add', () => handleAccountAdd(req, deps), (result) => ({ action: result.added ? 'account.add' : 'account.update', details: { added: result.added ? 1 : 0, updated: result.added ? 0 : 1 } })))
    route('/accounts/preview', (req) => handleAccountPreview(req, deps))
    route('/accounts/import', (req) => recordOperation(deps, 'account.import', () => handleAccountImport(req, deps), (result) => ({ details: { added: result.added, updated: result.updated, skipped: result.skipped, total: result.total } })))
    route('/accounts/remove', (req) => recordOperation(deps, 'account.remove', () => handleAccountRemove(req, deps)))
    route('/accounts/activate', (req) => recordOperation(deps, 'account.activate', () => handleAccountActivate(req, deps)))
    route('/accounts/rename', (req) => recordOperation(deps, 'account.rename', () => handleAccountRename(req, deps)))
    route('/accounts/check', (req) => recordOperation(deps, 'account.check', () => handleAccountCheck(req, deps), (result) => result.account ? accountCheckActivityOutcome([result.account]) : {}))
    route('/accounts/check-all', (req) => recordOperation(deps, 'account.check', () => handleAccountCheckAll(req, deps), (result) => accountCheckActivityOutcome(result.accounts)))
    route('/accounts/export', (req) => recordOperation(deps, 'account.export', () => handleAccountExport(req), result => ({ details: { total: result.total } })))

    // Daily check-in.
    route('/models/select', (req) => recordOperation(deps, 'models.save', () => handleModelSelection(req, deps), (result) => ({ details: { enabled: result.enabled, total: result.total } })))
    route('/checkin', () => handleCheckinStatus(deps))
    route('/checkin/claim', (req) => recordOperation(deps, 'checkin.manual', () => handleCheckinClaim(req, deps), (result) => checkinActivityOutcome(result.summary)))
    route('/checkin/claim-all', (req) => recordOperation(deps, 'checkin.manual', () => handleCheckinClaimAll(req, deps), (result) => checkinActivityOutcome(result.summary)))
  })

  // Release the renewal timer when the plugin unloads.
  ctx.effect(() => () => credentials.dispose(), 'codearts-dock: credential renewal')

  logger(`已注册 provider "${PROVIDER_ID}"；目录来源：${catalog.source}`)
  return startup
}

// ── route handlers ─────────────────────────────────────────────────────────

/** Aggregate checks expose counts and a fixed cause without account identity. */
function accountCheckActivityOutcome(accounts): Pick<ActivityRecord, 'status' | 'details'> {
  const available = accounts.filter((account) => account.health?.state === 'available').length
  const unavailable = accounts.length - available
  const reason = accounts.find((account) => account.health?.state !== 'available')?.health?.state ?? 'unknown'
  return {
    status: unavailable === 0 ? 'success' : available > 0 ? 'warning' : 'error',
    details: { total: accounts.length, available, unavailable, ...(unavailable ? { reason } : {}) },
  }
}

/** Preserve the original fixed cause when cooldown text replaces an error. */
function checkinActivityReason(failure) {
  if (['credentials', 'network', 'rate_limited', 'gateway'].includes(failure?.failureKind)) return failure.failureKind
  return activityReason({ message: failure?.reason ?? failure?.lastError ?? '' })
}

/** No available welfare is a skipped action; several failures still count once. */
function checkinActivityOutcome(summary): Pick<ActivityRecord, 'status' | 'details'> {
  const { attempted, claimed, partial, skipped, failed, failures } = summary
  return {
    status: failed + partial === 0 ? 'success' : claimed + partial + skipped > 0 ? 'warning' : 'error',
    details: {
      attempted, claimed, ...(partial ? { partial } : {}), skipped, failed,
      ...(failed + partial ? { reason: checkinActivityReason(failures[0]) } : {}),
    },
  }
}

/**
 * A handler receives the parsed request and returns a JSON-serialisable value.
 * Throwing answers 500 with the message, so error reporting is one code path.
 */

async function buildStatus(deps) {
  const located = locateStore()
  const saved = readSavedCredentials()
  const candidates = listCandidates()
  return {
    ok: true,
    provider: PROVIDER_ID,
    providerName: PROVIDER_NAME,
    lastFailure: deps.lastFailure,
    catalog: {
      source: deps.catalog.source,
      models: deps.catalog.models().length,
      refreshedAt: deps.catalog.refreshedAt ?? null,
      error: deps.catalog.lastError ?? null,
    },
    credential: {
      configured: candidates.length > 0,
      // The file actually read, and where a save would go. They differ on an
      // install that predates the account store, and saying only the latter
      // makes a path-based diagnosis report a file that does not exist.
      pathInUse: located.path,
      path: CREDENTIAL_PATH,
      source: deps.credentials.source ?? null,
      sourceLabel: deps.credentials.sourceLabel ?? null,
      savedAk: saved ? maskKey(saved.ak) : null,
      savedSk: saved ? maskKey(saved.sk) : null,
      error: located.error?.message ?? deps.credentials.errorText ?? null,
      storageStatus: located.status,
      candidates: candidates.map((candidate) => ({
        source: candidate.source,
        label: candidate.label,
      })),
    },
    // What the settings page gates on, reported rather than guessed. A missing
    // model card has exactly two silent causes, and this answers both:
    // Settings → Models emits a namespace only for an entry whose
    // `fiber.runtime.Config` exists AND has `toJSON`, then hides any row whose
    // namespace did not resolve.
    registration: {
      provider: PROVIDER_ID,
      settingsNs: deps.settingsNs,
      // Gate 1: the Host's `schema(entry)` returns undefined without this.
      configSchema: typeof Config === 'function' && typeof Config.toJSON === 'function',
      // Gate 2: the row is skipped when its namespace is absent.
      settingsPath: [],
    },
    settings: {
      composerChip: deps.settings.composerChip !== false,
      dailyCheckinEnabled: deps.settings.dailyCheckinEnabled === true,
      ...routingFor(located.store, deps.settings),
      refreshIntervalMs: deps.settings.refreshIntervalMs ?? DEFAULT_REFRESH_MS,
      gateway: deps.settings.gateway ?? null,
    },
  }
}

// Ignore display-only metadata and lower priority accounts when comparing reads.
function accountInputSignature(source, gateway, snapshot?) {
  const candidates = listCandidates(source, snapshot).map(candidate => [
    candidate.source, candidate.accountId, healthSignature(candidate.key, gateway),
  ])
  return createHash('sha256').update(JSON.stringify(candidates)).digest('hex')
}

async function buildAccount(deps) {
  const display = { composerChip: deps.settings.composerChip !== false, refreshIntervalMs: deps.settings.refreshIntervalMs }
  try {
    const { client, resolved } = await deps.client()
    const before = resolved.source === 'file' ? locateStore() : undefined
    const signature = accountInputSignature(resolved.source, deps.settings.gateway, before)
    const identity = parseIdentity(resolved.key.securityToken)
    const accountId = resolved.accountId ?? deps.credentials.accountId ?? resolved.source
    // Compare the stored account revision rather than a rotating STS token.
    const stored = before && activeAccount(before.store)
    const localIdentity = stored && stored.id === accountId ? healthSignature(stored, deps.settings.gateway) : null
    const cached = localIdentity && deps.healthCache.get(accountId)
    let creditError
    const [credit, roles] = await Promise.all([
      readCredit(client, { strict: true }).catch(error => { creditError = error; return null }),
      readRoles(client),
    ])
    // Pair the balance with routing from the same revision used to validate it.
    // A pool edit may change the preferred member without changing the login.
    const after = locateStore()
    if (deps.signal.aborted || signature !== accountInputSignature(resolved.source, deps.settings.gateway, after)
      || (before && (!localIdentity || after.error))) {
      return { ...display, ok: false, stale: true, stage: 'gateway', health: accountHealth(), error: '账号已变更，请重新读取积分' }
    }
    // A subsequent pool read must not restore a superseded balance or error.
    // Keep the original check-in cache deadline and any newer probe intact.
    const health = accountHealth({ error: creditError, credit })
    if (cached && cached.creditIdentity === localIdentity && deps.healthCache.get(accountId) === cached &&
        (cached.health.state !== health.state || cached.credit?.remain !== credit?.remain ||
         cached.credit?.expiring !== credit?.expiringTotal || cached.credit?.total !== credit?.total)) {
      deps.healthCache.delete(accountId)
    }
    return {
      ...display,
      ok: true,
      account: identity.accountName ?? null,
      accountId,
      ...(!after.error && { routingSnapshot: { activeId: after.store.activeId, routing: accountRouting(deps, after.store) } }),
      userId: identity.userId ?? null,
      source: resolved.source,
      sourceLabel: resolved.label,
      temporary: resolved.source === 'codearts',
      expiresAt: resolved.expiresAtMs ?? null,
      credit,
      creditCheckedAt: credit ? Date.now() : null,
      creditIdentity: localIdentity ?? createHash('sha256').update(JSON.stringify([resolved.source, resolved.accountId ?? identity.userId ?? resolved.key.ak, signature])).digest('hex'),
      roles,
      health,
    }
  } catch (error) {
    return {
      ok: false,
      ...display,
      stage: error instanceof CredentialError || error instanceof AccountStoreError ? 'credentials' : 'gateway',
      health: accountHealth({ error }),
      error: errorMessage(error),
    }
  }
}

async function handleSave(req, deps) {
  const body = await readJsonBody(req)
  if (typeof body.ak !== 'string' || typeof body.sk !== 'string') {
    throw new HttpError(400, 'ak 和 sk 都必须是字符串')
  }
  const saved = await saveAccountInput({ ak: body.ak, sk: body.sk }, deps, req.codeartsSignal)
  return { ok: true, ak: maskKey(saved.account.ak), sk: maskKey(saved.account.sk) }
}

async function handleClear(req, deps) {
  await readJsonBody(req)
  await saveAccountsWithPreferences(deps, async () => ({ store: await clearAccounts(req.codeartsSignal) }))
  deps.accountPool.clear()
  deps.rescheduleDailyCheckin(false)
  void deps.refresh()
  return { ok: true }
}

// ── account pool ───────────────────────────────────────────────────────────

/** A removed account must not be included in a queued batch operation. */
function hasAccount(id) {
  return readStore().accounts.some((account) => account.id === id)
}

/** A stable row ID can survive an update. Queued work still belongs to the original account version. */
function matchesStoredAccount(account) {
  const current = readStore().accounts.find(entry => entry.id === account.id)
  return !!current && healthSignature(current) === healthSignature(account)
}

// Browser renewal updates the stored row. Compare with the version actually used.
async function resolveAccountAccess(account, signal) {
  if (account.authType !== 'browser') return { expected: account, credentials: await exchangeAccountKey(account, signal) }
  const expected = await resolveBrowserAccount(account, { signal })
  const { ak, sk, securityToken, expiresAt } = expected
  if (!securityToken || !expiresAt || !Number.isFinite(Date.parse(expiresAt))) throw new CredentialError('浏览器账号凭证不完整，请重新授权。')
  return { expected, credentials: { ak, sk, securityToken, expiresAt: Date.parse(expiresAt) } }
}

async function prepareCheckinTarget(account, gateway, signal, fetch, backfillIdentity) {
  const { credentials, expected } = await resolveAccountAccess(account, signal)
  const isCurrent = () => !signal.aborted && matchesStoredAccount(expected)
  const principal = parseIdentity(credentials.securityToken)
  if (principal.userId && principal.domainId && isCurrent()) {
    if (expected.identityKey && accountIdentityKey({ domainId: principal.domainId, userId: principal.userId }) !== expected.identityKey) {
      throw new Error('账号身份已变化，请重新登录后再签到')
    }
    if (!expected.identityKey) await backfillIdentity(account.id, { domainId: principal.domainId, userId: principal.userId }, expected, { signal, shouldContinue: isCurrent })
  }
  return { id: account.id, client: new MadaoClient({ credentials, gateway, fetch }), preparedAt: new Date(), isCurrent, expected }
}

/**
 * The pool, with per-account credit and check-in state.
 *
 * Credit and check-in are read per account, which costs one gateway round trip
 * each — so they are read only when this route is called (the settings page is
 * open), never on a timer.
 */
async function inspectAccount(account, deps, force = false) {
  const gateway = deps.settings.gateway
  const signature = healthSignature(account, gateway)
  const day = todayKey()
  const existing = deps.healthChecks.get(account.id)
  if (existing?.signature === signature && existing.day === day) return existing.promise
  const inspection = async () => {
    let expected = account
    const isCurrent = () => !deps.signal?.aborted && gateway === deps.settings.gateway && matchesStoredAccount(expected)
    if (force) tripleCache.delete(account.id)
    const entry: ReturnType<typeof publicAccount> & {
      credit: { remain: number; total: number | null; plan: string | null; expiring: number } | null
      creditCheckedAt: number | null
      creditIdentity: string
      checkin: Record<string, unknown> | null
      error: string | null
      health?: ReturnType<typeof accountHealth>
    } = { ...publicAccount(account, readStore()), credit: null, creditCheckedAt: null, creditIdentity: signature, checkin: null, error: null }
    let failure
    try {
      const access = await resolveAccountAccess(account, deps.signal)
      const triple = access.credentials
      expected = access.expected
      entry.creditIdentity = healthSignature(expected, gateway)
      const client = new MadaoClient({ credentials: triple, gateway, fetch: deps.fetch })
      // A statistics failure does not invalidate a separate welfare-list read.
      const credit = await readCredit(client, { strict: true }).catch(error => {
        failure = error
        entry.error = errorMessage(error)
        return null
      })
      if (credit) {
        entry.credit = { remain: credit.remain, total: credit.total, plan: credit.plan ?? null, expiring: credit.expiringTotal ?? 0 }
        entry.creditCheckedAt = Date.now()
      }
      const checkin: CheckinView & Partial<ReturnType<typeof retryStatus>> & { reason?: string } = await readCheckin(client, { now: new Date(), state: readCheckinState(), accountId: account.id })
      entry.checkin = {
        available: checkin.available,
        claimable: checkin.claimable,
        claimedToday: checkin.claimedToday,
        amount: checkin.amount,
        title: checkin.title,
        reason: checkin.reason ?? null,
        nextRetryAt: checkin.nextRetryAt ?? null,
        retryable: checkin.retryable === true,
        retryState: checkin.retryState ?? null,
        attemptCount: checkin.attemptCount ?? 0,
        maxAttempts: checkin.maxAttempts ?? 3,
        lastError: checkin.lastError ?? null,
        // The eligible campaigns, discovered from the upstream list rather than
        // hardcoded, are what the row expands into; the fields above stay as the
        // aggregate the compact row was built around.
        campaigns: checkin.campaigns.map(({ key, campaignId, label, claimable, claimedToday, amount, unit, daily, reason, description, attemptCount, maxAttempts, retryable, retryState, nextRetryAt, lastError }) => ({
          key,
          campaignId,
          label,
          claimable,
          claimedToday,
          amount,
          unit,
          daily,
          description: description ?? null,
          reason: reason ?? null,
          attemptCount, maxAttempts, retryable, retryState, nextRetryAt, lastError,
        })),
        // Campaigns that exist upstream but cannot be claimed by this account
        // (student certification, auto-grant) so the UI can explain the gap.
        unavailable: checkin.unavailable ?? [],
      }
      const identity = parseIdentity(triple.securityToken)
      if (!expected.accountName && identity.accountName && isCurrent()) {
        entry.accountName = identity.accountName
        await rememberAccountName(account.id, identity.accountName, expected, { signal: deps.signal, shouldContinue: isCurrent })
      }
      // Backfill both login kinds while their own authenticated triple is available.
      // A failed optional identity lookup must not hide a valid balance or check-in.
      if (!expected.identityKey && isCurrent()) {
        try {
          const principal = identity.domainId && identity.userId ? { domainId: identity.domainId, userId: identity.userId } : await readAccountIdentity(client)
          await deps.backfillIdentity(account.id, principal, expected, { signal: deps.signal, shouldContinue: isCurrent })
        } catch {}
      }
    } catch (error) {
      failure = error
      entry.error = errorMessage(error)
      const pending = readFailureToday(readCheckinState(), account.id, new Date())
      if (pending?.day === todayKey()) entry.checkin = { available: false, claimable: false, claimedToday: false, amount: 0, title: null, reason: pending.error, campaigns: [], unavailable: [], ...retryStatus(pending) }
    }
    entry.health = accountHealth({ error: failure, credit: entry.credit })
    const store = readStore()
    const current = store.accounts.find((item) => item.id === account.id)
    if (!current || deps.signal.aborted || entry.creditIdentity !== healthSignature(current, deps.settings.gateway)
      || deps.healthChecks.get(account.id)?.promise !== operation) return staleAccountInspection(current, store)
    Object.assign(entry, publicAccount(current, store))
    if (todayKey() === day) deps.healthCache.set(account.id, entry)
    else entry.checkin = null
    return entry
  }
  const operation = inspection()
  deps.healthChecks.set(account.id, { signature, day, promise: operation })
  try { return await operation } finally {
    if (deps.healthChecks.get(account.id)?.promise === operation) deps.healthChecks.delete(account.id)
  }
}

function staleAccountInspection(account, store) {
  return account ? { ...publicAccount(account, store), credit: null, creditCheckedAt: null, checkin: null,
    creditIdentity: null, health: accountHealth(), stale: true, error: '账号凭证已变更，请重新检查' } : null
}

function healthSignature(account, gateway?: string) {
  const expiresAt = account.authType === 'browser' ? Date.parse(account.expiresAt) : account.expiresAt
  return createHash('sha256').update(JSON.stringify([account.ak, account.sk, account.securityToken, account.authType, expiresAt, gateway])).digest('hex')
}
/** Keep pool reads responsive while limiting the burst sent to the upstream gateway. */
const READ_ONLY_ACCOUNT_CONCURRENCY = 3

async function mapAccountsWithConcurrency(accounts, worker) {
  const results = new Array(accounts.length)
  let next = 0
  const workers = Array.from({ length: Math.min(READ_ONLY_ACCOUNT_CONCURRENCY, accounts.length) }, async () => {
    while (true) {
      const index = next++
      if (index >= accounts.length) return
      results[index] = await worker(accounts[index])
    }
  })
  await Promise.all(workers)
  return results
}

/** Reconcile again after the slowest worker finishes, including rows already read from cache. */
function currentInspections(inspections, store, gateway) {
  const current = new Map(store.accounts.map(account => [account.id, account]))
  const day = todayKey()
  return inspections.flatMap(row => {
    const account = row && current.get(row.id)
    if (!account) return []
    if (row.creditIdentity !== healthSignature(account, gateway)) return [staleAccountInspection(account, store)]
    return [{ ...row, ...publicAccount(account, store),
      checkin: todayKey(new Date(row.health.checkedAt)) === day ? row.checkin : null }]
  })
}

/** A local snapshot for opening the composer. Never probe accounts or the gateway. */
function accountRouting(deps, store) {
  const ids = new Set(store.accounts.map(account => account.id))
  const routing = routingFor(store, deps.settings)
  return {
    enabled: routing.accountAutoSwitchEnabled,
    memberIds: routing.accountPoolIds,
    candidateIds: orderedPoolMembers(store.accounts, store.activeId, routing.accountPoolIds).map(account => account.id),
    environmentOverride: Boolean(process.env[ENV_AK]?.trim() && process.env[ENV_SK]?.trim()),
    cooldowns: deps.accountPool.cooldowns.filter(entry => ids.has(entry.id)),
    lastSwitch: deps.accountPool.lastSwitch,
    lastRequest: deps.lastRequest,
  }
}

async function handleAccounts(deps) {
  const store = readStore()
  const inspections = await mapAccountsWithConcurrency(store.accounts, async (account) => {
    const cached = deps.healthCache.get(account.id)
    const age = cached ? Date.now() - cached.health.checkedAt : Infinity
    return cached && age >= 0 && age < 60000 && todayKey(new Date(cached.health.checkedAt)) === todayKey()
      && cached.creditIdentity === healthSignature(account, deps.settings.gateway)
      ? cached : inspectAccount(account, deps)
  })
  // The user can switch or remove an account while the probes are running.
  const current = readStore()
  const rows = new Map<string, ReturnType<typeof publicAccount>>(
    currentInspections(inspections, current, deps.settings.gateway).map(row => [row.id, row]))
  const poolIds = new Set(routingFor(current, deps.settings).accountPoolIds)
  const accounts = current.accounts.map(account => ({
    ...(rows.get(account.id) ?? staleAccountInspection(account, current)), inPool: poolIds.has(account.id),
  }))
  return {
    ok: true, version: STORE_VERSION, activeId: current.activeId,
    routing: accountRouting(deps, current),
    accounts,
    today: todaySummary(accounts),
  }
}
async function handleAccountCheck(req, deps) {
  const { id } = await readJsonBody(req)
  const account = readStore().accounts.find((entry) => entry.id === id)
  if (!account) throw new HttpError(404, '账号不存在')
  const result = await inspectAccount(account, deps, true)
  // An accepted probe can lose its target. Preserve the asynchronous route's HTTP contract.
  if (!result) return { ok: false, stale: true, error: '账号已移除' }
  return { ok: true, account: result }
}
async function handleAccountCheckAll(req, deps) {
  await readJsonBody(req)
  const store = readStore()
  const accounts = await mapAccountsWithConcurrency(store.accounts, (account) =>
    hasAccount(account.id) ? inspectAccount(account, deps, true) : null)
  return { ok: true, accounts: currentInspections(accounts, readStore(), deps.settings.gateway) }
}

/**
 * Cached signed triples, keyed by account id.
 *
 * The pool reads credit and check-in for several accounts in one pass; without
 * a cache that is one STS exchange per account per refresh, which both wastes
 * requests and risks the IAM rate limit. Renewal is the provider's job for the
 * active account. Browser accounts have their own renewal logic.
 */
const tripleCache = new Map()
const triplePending = new Map()

/** Resolve a signed triple for one account, reusing it while it is fresh. */
async function exchangeAccountKey(account, signal) {
  signal?.throwIfAborted()
  const signature = createHash('sha256').update(JSON.stringify([account.ak, account.sk])).digest('hex')
  const cached = tripleCache.get(account.id)
  if (cached && cached.sourceSignature === signature && Date.now() < cached.expiresAt - 300_000) return cached
  let pending = triplePending.get(account.id)
  if (pending?.signature !== signature) {
    const exchange = async () => {
      const sts = await getSts(account.ak, account.sk)
      const triple = { sourceSignature: signature, ak: sts.ak, sk: sts.sk, securityToken: sts.securityToken, expiresAt: Date.parse(sts.expiresAt) }
      if (triplePending.get(account.id)?.promise === operation) tripleCache.set(account.id, triple)
      return triple
    }
    const operation = exchange().finally(() => { if (triplePending.get(account.id)?.promise === operation) triplePending.delete(account.id) })
    pending = { signature, promise: operation }
    triplePending.set(account.id, pending)
  }
  // A caller cancels only its wait; the exchange is shared by independent routes.
  if (!signal) return pending.promise
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    pending.promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

async function handleAccountAdd(req, deps) {
  const body = await readJsonBody(req)
  const result = await saveAccountInput({
    ak: typeof body.ak === 'string' ? body.ak : '',
    sk: typeof body.sk === 'string' ? body.sk : '',
    label: typeof body.label === 'string' ? body.label : undefined,
  }, deps, req.codeartsSignal)
  return { ok: true, added: result.added, id: result.account.id }
}

async function saveAccountInput(input, deps, signal) {
  let prepared
  try { prepared = await prepareAccountEntries([input], { gateway: deps.settings.gateway, signal }) }
  catch (error) { throw new HttpError(400, errorMessage(error)) }
  const result = await saveAccountsWithPreferences(deps, () => addAccount(prepared.entries[0], signal))
  deps.rescheduleDailyCheckin(true)
  void deps.refresh()
  return result
}

/**
 * Import accounts from pasted text or an uploaded file's contents.
 *
 * The browser sends the text; parsing lives on the Host so the same rules apply
 * to a CSV dropped in and to one pasted into the box.
 */
/**
 * Parse a picked file and report what it holds, writing nothing.
 *
 * The confirmation is what needs the user's attention, so the parsed entries are
 * shown before anything is written: an import that silently took a file the user
 * mis-clicked is worse than one that asks. Only display fields come back — the
 * secrets stay on the Host and never enter the browser.
 */
async function handleAccountPreview(req, deps) {
  const body = await readJsonBody(req, { accountImport: true })
  const text = typeof body.text === 'string' ? body.text : ''
  const parsed = parseImport(text)
  if (parsed.accounts.length === 0) {
    throw new HttpError(400, '没有从这段内容里认出任何 AK/SK 对。支持华为云 credentials.csv、每行 AK,SK、或本插件导出的 JSON。')
  }
  let accounts
  try { accounts = await previewAccountEntries(parsed.accounts, { gateway: deps.settings.gateway, signal: req.codeartsSignal }) }
  catch (error) { throw new HttpError(400, errorMessage(error)) }
  return { ok: true, total: accounts.length, skipped: parsed.skipped, accounts }
}

async function handleAccountImport(req, deps) {
  const body = await readJsonBody(req, { accountImport: true })
  const parsed = parseImport(typeof body.text === 'string' ? body.text : '')
  if (parsed.accounts.length === 0) {
    throw new HttpError(400, '没有从这段内容里认出任何 AK/SK 对。支持华为云 credentials.csv、每行 AK,SK、或导出过的 JSON。')
  }
  let prepared
  try { prepared = await prepareAccountEntries(parsed.accounts, { gateway: deps.settings.gateway, signal: req.codeartsSignal }) }
  catch (error) { throw new HttpError(400, errorMessage(error)) }
  const result = await saveAccountsWithPreferences(deps, () => addAccounts(prepared.entries, req.codeartsSignal, parsed.activeId))
  deps.rescheduleDailyCheckin(true)
  void deps.refresh()
  return {
    ok: true,
    added: result.added,
    updated: result.updated,
    skipped: result.skipped + parsed.skipped,
    total: result.store.accounts.length,
  }
}

async function handleAccountRemove(req, deps) {
  const body = await readJsonBody(req)
  if (typeof body.id !== 'string' || !body.id.trim()) throw new HttpError(400, '缺少账号 id')
  await removeAccountWithPreferences(deps, body.id)
  deps.rescheduleDailyCheckin(false)
  void deps.refresh()
  return { ok: true }
}

async function handleAccountActivate(req, deps) {
  const body = await readJsonBody(req)
  if ('undoToken' in body) {
    if (!body.undoToken || typeof body.undoToken !== 'string' || 'id' in body || 'joinPool' in body) throw new HttpError(400, '撤销请求无效')
  } else {
    if (typeof body.id !== 'string') throw new HttpError(400, '缺少账号 id')
    if (!readStore().accounts.some((account) => account.id === body.id)) throw new HttpError(404, '账号不存在')
  }
  const result = await activateAccountWithPreferences(deps, body,
    () => Boolean(process.env[ENV_AK]?.trim() && process.env[ENV_SK]?.trim()), store => accountRouting(deps, store))
  void deps.refresh()
  return result
}

async function handleAccountRename(req, deps) {
  const body = await readJsonBody(req)
  if (typeof body.id !== 'string' || !body.id.trim()) throw new HttpError(400, '缺少账号 id')
  if (typeof body.label !== 'string') throw new HttpError(400, '账号名称必须是字符串')
  if (!hasAccount(body.id)) throw new HttpError(404, '账号不存在')
  await renameAccount(body.id, body.label)
  return { ok: true }
}

/**
 * Export the store as text the user can paste into another install.
 *
 * Returns the real keys: an export that cannot be re-imported would be useless.
 * The route is loopback-only, like every other route here.
 */
async function handleAccountExport(req) {
  const { confirmedIds } = await readJsonBody(req)
  const store = readStore()
  if (!Array.isArray(confirmedIds) || !confirmedIds.length) throw new InputError('请先确认要导出的账号')
  if (confirmedIds.length !== store.accounts.length || store.accounts.some((account, i) => account.id !== confirmedIds[i])) {
    throw new HttpError(409, '账号列表已变化，请重新确认导出范围')
  }
  return { ok: true, total: store.accounts.length, text: exportStore(store) }
}

// ── daily check-in ─────────────────────────────────────────────────────────

/**
 * Save the model selection and apply it without a restart.
 *
 * `enabledIds: null` snapshots the current roster. An ordinary explicit
 * selection must still contain at least one usable model.
 */
async function handleModelSelection(req, deps) {
  const body = await readJsonBody(req, { modelPreferences: true })
  const scope = deps.catalog.scope
  const isCurrent = () => canSaveModelSelection(deps, scope)
  if (!isCurrent() || body.scope !== undefined && body.scope !== scope) throw new HttpError(409, '账号或模型目录已变更，请刷新后重试')
  const selection = { enabledModelIds: body.enabledIds, modelOverrides: body.overrides ?? {},
    scope: body.scope, selectionRevision: body.selectionRevision, catalogRevision: body.catalogRevision,
    discardWithdrawn: body.discardWithdrawn === true }
  const saved = await applyPreferences({ ...deps, isCurrent, userSave: true }, selection)
  if (saved?.stale || saved?.ok === false) throw new HttpError(409, '账号或模型目录已变更，请刷新后重试')
  if (deps.signal?.aborted || deps.catalog.scope !== scope) throw new HttpError(409, '账号或模型目录已变更，请刷新后重试')
  return { ok: true, scope, selectionRevision: saved.selectionRevision, catalogRevision: saved.catalogRevision,
    enabled: deps.catalog.visible().length, total: deps.catalog.models().length }
}

/** Probe a draft with an isolated session; never write it into preferences. */
async function handleModelTest(req, deps) {
  const body = await readJsonBody(req)
  const scope = deps.catalog.scope
  const { reviewedAccount, reviewedModel } = body
  if (reviewedAccount !== undefined) {
    if (!reviewedAccount || typeof reviewedAccount !== 'object' || Array.isArray(reviewedAccount) ||
        !['env', 'file', 'codearts'].includes(reviewedAccount.source) ||
        (reviewedAccount.source === 'file'
          ? typeof reviewedAccount.accountId !== 'string' || !reviewedAccount.accountId.trim()
          : reviewedAccount.accountId !== null)) {
      throw new InputError('已确认的账号信息格式不正确，请重新选择测试范围')
    }
  }
  if (reviewedModel !== undefined) {
    if (!reviewedModel || typeof reviewedModel !== 'object' || Array.isArray(reviewedModel) ||
        typeof reviewedModel.name !== 'string' ||
        (reviewedModel.revision !== undefined && typeof reviewedModel.revision !== 'string') ||
        !(reviewedModel.ratio === null || typeof reviewedModel.ratio === 'string')) {
      throw new InputError('已确认的模型信息格式不正确，请重新选择测试范围')
    }
  }
  // A refresh can replace the roster without changing the account's scope.
  // Older clients omit the revision. Still hold the first read through dispatch.
  let revision = reviewedModel?.revision
  const assertCurrent = (expected = reviewedModel) => {
    if (!deps.isCatalogCurrent() || deps.catalog.scope !== scope || body.scope !== undefined && body.scope !== scope) throw new HttpError(409, '账号或模型目录已变更，请刷新后重试')
    const current = typeof body.modelId === 'string' ? deps.catalog.find(body.modelId) : undefined
    if (!current) {
      if (expected) throw new HttpError(409, '模型已从目录移除，请重新确认测试范围')
      throw new HttpError(400, '请选择目录中的模型进行测试')
    }
    if (expected && (expected.name !== current.name || (expected.ratio ?? null) !== (current.ratio ?? null))) {
      throw new HttpError(409, '模型名称或积分倍率已变化，请重新确认测试范围')
    }
    const currentRevision = modelTestRevision(current, deps.catalog.overrides?.[current.id])
    revision ??= currentRevision
    if (revision !== currentRevision) throw new HttpError(409, '模型能力或配置已变化，请重新确认测试范围')
    return current
  }
  const model = assertCurrent()
  if (model.context < MIN_CONTEXT_WINDOW) throw new InputError('该模型的上下文不足 128K，无法满足当前宿主默认压缩预算，请选择更大上下文的模型')
  if (body.overrides !== undefined && (body.overrides === null || typeof body.overrides !== 'object' || Array.isArray(body.overrides))) {
    throw new InputError('模型覆盖配置格式不正确')
  }
  const { modelOverrides } = validateSelection({
    enabledModelIds: null,
    modelOverrides: { [model.id]: { ...deps.settings.modelOverrides?.[model.id], ...body.overrides } },
  })
  if (body.overrides && Object.hasOwn(body.overrides, 'context')) validateContextOverrides(deps.catalog, { [model.id]: modelOverrides[model.id] ?? {} })
  const preview = new Catalog()
  preview.configure({ overrides: modelOverrides })
  const effective = preview.effective(model)
  const { defaultStrength: defaultEffort } = reasoningLevels(effective)
  if (body.capabilities !== undefined && typeof body.capabilities !== 'boolean') throw new InputError('测试模式格式不正确')
  if (body.items !== undefined && (!Array.isArray(body.items) || body.items.length > 30 || !body.items.every(item => typeof item === 'string' && item.length > 0 && item.length <= 100))) throw new InputError('测试项目格式不正确')
  const probeModel = { ...effective, supportsImages: model.supportsImages === true && effective.supportsImages === true }
  if (body.capabilities === true) {
    let items
    try { items = selectCapabilityTests(probeModel, body.items) }
    catch (error) { throw new InputError(errorMessage(error)) }
    if (!items.some(item => item.supported)) return { ok: false, elapsedMs: 0, results: items.map(unsupportedCapability) }
  }
  const controller = new AbortController()
  const cancel = () => controller.abort()
  req.codeartsSignal?.addEventListener('abort', cancel, { once: true })
  if (req.codeartsSignal?.aborted) controller.abort()
  const started = Date.now()
  let timer
  const run = async () => {
    controller.signal.throwIfAborted()
    const resolved = await deps.credentials.resolve()
    controller.signal.throwIfAborted()
    // Renewal may fall back to a different account even with unchanged inputs.
    if (deps.scopeOf(resolved) !== scope || reviewedAccount &&
        (reviewedAccount.source !== resolved.source || reviewedAccount.accountId !== (resolved.accountId ?? null))) {
      throw new HttpError(409, '测试账号已变化，请刷新目录并重新确认测试范围')
    }
    const { source, accountId } = deps.credentials
    const assertDispatch = () => {
      controller.signal.throwIfAborted()
      try {
        if (source !== deps.credentials.source || accountId !== deps.credentials.accountId ||
            source && (source !== resolved.source || accountId !== resolved.accountId)) {
          throw new HttpError(409, '测试账号已变化，请刷新目录并重新确认测试范围')
        }
        assertCurrent(model)
      } catch (error) {
        // A capability test catches per-item errors and the transport wraps
        // fetch failures. Keep the original conflict and stop further probes.
        controller.abort(error)
        throw error
      }
    }
    assertDispatch()
    const sessionId = `codearts-test-${randomUUID()}`
    const client = new MadaoClient({
      credentials: resolved.key,
      gateway: deps.settings.gateway,
      sessionId,
      fetch: (input, init) => {
        // streamChat awaits session negotiation before reaching this boundary.
        if (new URL(input).pathname.endsWith(CHAT_PATH)) assertDispatch()
        return globalThis.fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal })
      },
    })
    let sawText = false
    try {
      await client.heartbeat('busy')
      assertDispatch()
      if (body.capabilities === true) {
        const checkedClient = {
          streamChat(request) {
            assertDispatch()
            return client.streamChat(request)
          },
        }
        const capabilities = await testModelCapabilities({ client: checkedClient, model: probeModel, items: body.items, signal: controller.signal })
        controller.signal.throwIfAborted()
        assertCurrent(model)
        return capabilities
      }
      const cap = defaultEffort && defaultEffort !== 'off' ? CAPABILITY_THINKING_MAX_TOKENS : CAPABILITY_TEST_MAX_TOKENS
      for await (const event of client.streamChat({
        model: model.id,
        messages: [{ role: 'user', content: '请只回复 OK。' }],
        maxTokens: Math.min(effective.maxOutput, cap),
        reasoningEffort: defaultEffort,
        signal: controller.signal,
      })) {
        if (event.text?.trim()) sawText = true
        if (event.error) throw new Error(event.error)
        if (isFailureFinish(event.finish) || isFailureFinish(event.stepFinish)) throw new Error('码道上游报告对话失败')
        if (!isTextProbeEvent(event)) throw new Error('模型测试未收到有效的纯文本回复')
        if (event.done) break
      }
      controller.signal.throwIfAborted()
      assertCurrent(model)
      if (!sawText) throw new Error('模型未返回正文，请稍后重试或检查推理设置')
    } finally {
      // Release only this probe's session, even when its main request timed out.
      client.fetch = (input, init) => globalThis.fetch(input, { ...init, signal: deps.signal ? AbortSignal.any([deps.signal, AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000) })
      void client.heartbeat('idle').catch(() => {})
    }
  }
  try {
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const error = new Error(body.capabilities === true ? '模型能力测试超时，请稍后重试' : '模型测试超时（30 秒），请稍后重试')
        reject(error)
        controller.abort(error)
      }, body.capabilities === true ? 180000 : 30000)
    })
    const result = await Promise.race([run(), deadline])
    // The current chat usage contract contains token counts, not per-request
    // credits. Keep an unavailable amount distinct from a real zero charge.
    return result ?? { ok: true, elapsedMs: Date.now() - started, credit: null }
  } catch (error) {
    if (controller.signal.reason instanceof HttpError) throw controller.signal.reason
    if (error instanceof HttpError) throw error
    return { ok: false, elapsedMs: Date.now() - started, error: errorMessage(error), ...(body.capabilities === true ? {} : { credit: null }) }
  } finally {
    clearTimeout(timer)
    req.codeartsSignal?.removeEventListener('abort', cancel)
    controller.abort()
  }
}

async function handleCheckinStatus(deps) {
  const store = readStore()
  const now = new Date()
  const state = readCheckinState()
  const results = await mapAccountsWithConcurrency(store.accounts, async (account) => {
    const entry: CheckinInspection = { signature: healthSignature(account), state: null, error: null }
    try {
      const target = await prepareCheckinTarget(account, deps.settings.gateway, deps.signal, deps.fetch, deps.backfillIdentity)
      entry.signature = healthSignature(target.expected)
      entry.state = await readCheckin(target.client, { now, state, accountId: account.id })
    } catch (error) {
      // Keep one account's gateway/credential failure isolated from the pool.
      entry.error = errorMessage(error)
    }
    return [account.id, entry] as const
  })
  const byId = new Map<string, CheckinInspection>(results)
  const current = readStore()
  const checkedAt = new Date()
  const sameDay = todayKey(now) === todayKey(checkedAt)
  const accounts = current.accounts.map(account => {
    const entry = byId.get(account.id)
    const row = { id: account.id, label: account.label ?? defaultLabel(account.ak) }
    if (!sameDay || !entry || entry.signature !== healthSignature(account)) {
      return { ...row, state: null, error: '账号或签到日期已变更，请重新读取' }
    }
    return { ...row, state: entry.state, error: entry.error }
  })
  return {
    ok: true,
    accounts,
    today: todaySummary(accounts, checkedAt),
  }
}

/** Claim the daily bonuses for one account, on an explicit click. */
async function handleCheckinClaim(req, deps) {
  const body = await readJsonBody(req)
  const expectedDay = todayKey()
  if ('id' in body && (typeof body.id !== 'string' || !body.id.trim())) throw new HttpError(400, '账号 id 无效')
  const id = body.id
  const store = readStore()
  const account = id ? store.accounts.find((entry) => entry.id === id) : activeAccount(store)
  if (!account) throw new HttpError(400, '没有这个账号')
  const withSummary = (result) => ({ ...result, summary: addCheckinResult(newCheckinSummary(), account.id, result) })
  let target
  try {
    target = await prepareCheckinTarget(account, deps.settings.gateway, deps.signal, deps.fetch, deps.backfillIdentity)
    const result = await deps.serializeCheckin(async () => {
      if (todayKey() !== expectedDay) throw new HttpError(409, '签到日期已变更，请重新签到')
      await clearCheckinCredentialFailure(account.id, { now: target.preparedAt, signal: deps.signal, shouldContinue: target.isCurrent })
      return claimDaily(target.client, { accountId: account.id, expectedDay, signal: deps.signal, shouldContinue: target.isCurrent })
    })
    if (!result.claimed && !target.isCurrent()) throw new HttpError(409, '账号已变更，请重新签到')
    deps.healthCache.delete(account.id)
    deps.healthChecks.delete(account.id)
    return withSummary({
      ok: true,
      ...result,
      // `reason` stays the single-line summary the one-campaign UI showed;
      // `reasons` carries every campaign that was not claimed.
      reason: result.reasons.join('；') || undefined,
      label: account.label ?? defaultLabel(account.ak),
    })
  } catch (error) {
    deps.healthCache.delete(account.id)
    deps.healthChecks.delete(account.id)
    if (todayKey() !== expectedDay) return withSummary({ ok: false, claimed: false, reason: '签到日期已变更，请重新签到' })
    if (!hasAccount(account.id)) return withSummary({ ok: false, claimed: false, reason: '账号已移除，不再执行签到' })
    const shouldContinue = target?.isCurrent ?? (() => matchesStoredAccount(account))
    if (!shouldContinue()) return withSummary({ ok: false, claimed: false, reason: '账号已变更，请重新签到' })
    const failure = await recordCheckinReadFailure(account.id, error, { signal: deps.signal, shouldContinue, ...(target
      ? { prefix: '执行签到失败', phase: 'benefits' }
      : { prefix: '准备签到凭证失败', phase: 'credentials' }) })
    return withSummary({ ok: false, claimed: false, reason: errorMessage(error), ...retryStatus(failure) })
  } finally {
    deps.rescheduleDailyCheckin(false)
  }
}

/** Claim the daily bonus for the pool, only on an explicit click. */
async function handleCheckinClaimAll(req, deps) {
  await readJsonBody(req)
  const expectedDay = todayKey()
  const store = readStore()
  const targets: CheckinTarget[] = []
  const credentialFailures: PreparationFailure[] = []
  for (const account of store.accounts) {
    if (todayKey() !== expectedDay) throw new HttpError(409, '签到日期已变更，请重新签到')
    if (!hasAccount(account.id)) continue
    try {
      const target = await prepareCheckinTarget(account, deps.settings.gateway, deps.signal, deps.fetch, deps.backfillIdentity)
      targets.push(target)
    } catch (error) {
      // An account whose key cannot be exchanged is skipped, not fatal.
      if (todayKey() !== expectedDay) throw new HttpError(409, '签到日期已变更，请重新签到')
      const shouldContinue = () => matchesStoredAccount(account)
      if (!shouldContinue()) continue
      const failure = await recordCheckinReadFailure(account.id, error, { prefix: '准备签到凭证失败', phase: 'credentials', signal: deps.signal, shouldContinue })
      credentialFailures.push({ id: account.id, ok: false, reason: errorMessage(error), ...retryStatus(failure) })
    }
  }
  const summary = await deps.serializeCheckin(async () => {
    if (todayKey() !== expectedDay) throw new HttpError(409, '签到日期已变更，请重新签到')
    for (const target of targets) {
      if (target.isCurrent()) await clearCheckinCredentialFailure(target.id, { now: target.preparedAt, signal: deps.signal, shouldContinue: target.isCurrent })
    }
    return claimAllDaily({ targets, expectedDay, signal: deps.signal, shouldContinue: () => !deps.signal?.aborted })
  })
  for (const failure of credentialFailures) addCheckinResult(summary, failure.id, failure)
  deps.healthCache.clear()
  deps.healthChecks.clear()
  deps.rescheduleDailyCheckin(false)
  return { ok: true, summary }
}

async function handleTest(deps) {
  const steps: Array<{ step: string; ok: boolean; detail: string }> = []
  try {
    const { client, resolved } = await deps.client()
    steps.push({ step: '凭证', ok: true, detail: resolved.label })

    try {
      const key = await client.ensureSessionKey()
      steps.push({
        step: '会话密钥',
        ok: true,
        detail: `keyId ${key.keyId}，剩余 ${Math.round((key.expiresAt - Date.now()) / 1000)} 秒`,
      })
    } catch (error) {
      steps.push({ step: '会话密钥', ok: false, detail: errorMessage(error) })
      return { ok: false, steps }
    }

    const refreshResult = await handleRefresh(deps)
    steps.push({
      step: '模型清单',
      ok: refreshResult.ok,
      detail:
        refreshResult.ok
          ? `${deps.catalog.models().length} 个模型`
          : (refreshResult.error ?? '退回兜底清单'),
    })

    const credit = await readCredit(client)
    steps.push({
      step: '积分',
      ok: credit !== null,
      detail: credit ? `剩余 ${credit.remain} / 共 ${credit.total ?? '—'}` : '积分暂时无法读取，仍可尝试对话',
    })

    const identity = parseIdentity(resolved.key.securityToken)
    if (identity.accountName) {
      steps.push({ step: '账号', ok: true, detail: identity.accountName })
    }

    const ok = steps.every((step) => step.ok || step.step === '积分')
    return { ok, warning: ok && credit === null, steps }
  } catch (error) {
    steps.push({
      step: '凭证',
      ok: false,
      detail: error instanceof CredentialError ? error.message : errorMessage(error),
    })
    return { ok: false, steps }
  }
}

async function handleRefresh(deps) {
  const result = await deps.refresh()
  if (result.stale) return { ok: false, stale: true, source: result.source, error: '账号或模型目录已变更，请刷新后重试' }
  return {
    ok: result.source === 'gateway' && !result.error,
    source: result.source,
    models: deps.catalog.models().length,
    error: result.error ?? null,
  }
}

async function handleBenefits(deps) {
  try {
    const { client, resolved } = await deps.client()
    const signature = accountInputSignature(resolved.source, deps.settings.gateway)
    const day = todayKey()
    const items = await listBenefits(client)
    if (day !== todayKey() || signature !== accountInputSignature(resolved.source, deps.settings.gateway)) {
      return { ok: false, stale: true, error: '账号或签到日期已变更，请重新读取', items: [] }
    }
    return { ok: true, items }
  } catch (error) {
    return { ok: false, error: errorMessage(error), items: [] }
  }
}

async function handleClaim(req, deps) {
  const body = await readJsonBody(req)
  const campaignId = parseCampaignId(body.campaignId)
  if (campaignId === undefined) throw new HttpError(400, 'campaignId 必须是有效的正整数')
  try {
    const expectedDay = todayKey()
    const { client, resolved } = await deps.client()
    const signature = accountInputSignature(resolved.source, deps.settings.gateway)
    const shouldContinue = () => !deps.signal.aborted && signature === accountInputSignature(resolved.source, deps.settings.gateway)
    // The older single-campaign route shares the exact same reservation as
    // the scheduler and the account page. Keep its original reply contract.
    const identity = parseIdentity(resolved.key.securityToken)
    const accountId = resolved.accountId ?? (identity.domainId && identity.userId
      ? 'subject-' + accountIdentityKey({ domainId: identity.domainId, userId: identity.userId })
      : 'source-' + createHash('sha256').update(JSON.stringify([resolved.source, resolved.key.ak])).digest('hex'))
    let reply
    const result = await deps.serializeCheckin(() => claimDaily(client, {
      accountId, campaignId, expectedDay, shouldContinue, signal: deps.signal,
      onReply(value) { reply = value },
    }))
    if (!result.claimed) return { ok: false, error: !shouldContinue() ? '领取已取消' :
      result.reasons[0] ?? result.campaigns[0]?.reason ?? '活动当前不可领取' }
    if (resolved.accountId) {
      deps.healthCache.delete(resolved.accountId)
      deps.healthChecks.delete(resolved.accountId)
    }
    return { ok: true, reply }
  } catch (error) {
    return { ok: false, error: errorMessage(error) }
  }
}

// ── plumbing ───────────────────────────────────────────────────────────────

/** An HTTP failure with an explicit status. */
class HttpError extends Error {
  constructor(readonly status: number, messageText: string) {
    super(messageText)
  }
}

/**
 * Whether a request came from this Host's own page rather than from another site.
 *
 * `isLoopback` alone does not answer this: a page on any site can send
 * `fetch('http://127.0.0.1:PORT/plugins/...')`, and the request then arrives over
 * loopback carrying that page's credentials — same loopback socket, someone
 * else's code. These routes read and can export credentials, so the browser has
 * to say where the request came from and it has to be this Host.
 *
 * The Host half ships no server-side authentication (DSH's webserver documents
 * that route owners enforce their own request policy), so this is the only fence
 * a plugin route has. It stops the cross-site case, which is the one that turns
 * "any page you have open" into "your exported AK/SK". It does not establish
 * identity and does not replace the Host's own authentication.
 *
 * Signals, in order of authority:
 *   - `Sec-Fetch-Site: cross-site` — a cross-site caller is refused outright.
 *   - `Host` — must name a loopback address or localhost and this listener's port.
 *   - `Origin` and `Referer` — must name that Host with the listener's scheme.
 *   - Neither header — allowed: a browser fetch always sends at least one, so
 *     this is a non-browser client (curl, a script), which is the user's own
 *     action on their own machine and outside what this fence covers.
 */
function isSameOrigin(req) {
  const site = String(req.headers?.['sec-fetch-site'] ?? '').toLowerCase()
  if (site === 'cross-site') return false

  /** Only a trusted local Host can establish this server's browser origin. */
  const originOf = (value) => {
    try {
      const parsed = new URL(value)
      if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return null
      return parsed.origin
    } catch {
      return null
    }
  }

  const host = String(req.headers?.host ?? '')
  const protocol = req.socket?.encrypted ? 'https:' : 'http:'
  let own: string | null = null
  if (host !== '') {
    // Host is client-controlled even when the TCP peer is loopback. Checking
    // only Host == Origin would let a DNS-rebound public domain export keys.
    if (/[\s\\/@?#]/.test(host)) return false
    try {
      const parsed = new URL(`${protocol}//${host}`)
      const hostname = parsed.hostname.toLowerCase()
      if (!(hostname === 'localhost' || hostname === '[::1]' || isIP(hostname) === 4 && hostname.startsWith('127.'))) return false
      if (req.socket?.localPort && Number(parsed.port || (protocol === 'https:' ? 443 : 80)) !== req.socket.localPort) return false
      own = parsed.origin
    } catch { return false }
  }

  for (const header of ['origin', 'referer']) {
    const value = req.headers?.[header]
    if (typeof value !== 'string' || value === '') continue
    // 'null' is the opaque origin of a sandboxed frame or a `file://` page.
    if (value === 'null') return false
    const seen = originOf(value)
    if (seen === null) return false
    // A browser always sends Host, so an absent Host plus an Origin is not a
    // same-page request; refuse it rather than skipping the comparison.
    if (own === null) return false
    if (seen !== own) return false
  }
  return true
}

/**
 * Run one handler and answer in JSON.
 *
 * Every route is loopback-only: the settings surface reads credentials and
 * the account balance, and a hostname resolving to 127.0.0.1 must not reach
 * it from a browser.
 */
async function handleRoute(req, res, handler, signal) {
  const controller = new AbortController()
  const closed = () => { if (!res.writableEnded) controller.abort() }
  req.codeartsSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
  res.once?.('close', closed)
  req.once?.('aborted', closed)
  if (req.aborted) controller.abort()
  try {
    req.codeartsSignal.throwIfAborted()
    const target = req.url ?? '/'
    if (!target.startsWith('/') || target.startsWith('//') || /[\\\u0000-\u0020\u007f]/.test(target)) throw new HttpError(400, '请求地址无效')
    const url = new URL(target, 'http://127.0.0.1')
    if (!isLoopback(req)) {
      return json(res, 403, { ok: false, error: '只接受本机请求' })
    }
    if (!isSameOrigin(req)) {
      return json(res, 403, { ok: false, error: '拒绝跨站请求' })
    }

    const path = resolveHandlerPath(url.pathname)
    if (path === null) return json(res, 404, { ok: false, error: 'unknown route' })

    // Mutating routes are POST-only: a read route may answer GET so a link in
    // the page still works, but nothing that changes state answers a GET, or a
    // prefetch or an accidental refresh could clear the saved credentials.
    const mutating = MUTATING_PATHS.has(path)
    if (mutating ? req.method === 'POST' : req.method === 'GET' || req.method === 'POST') {
      const value = await handler(req, url)
      if (path === '/models') {
        const { body, tag } = value
        if (req.method !== 'GET') return sendJson(res, 200, body)
        res.setHeader('ETag', tag)
        if (req.headers?.['if-none-match'] === tag) {
          res.writeHead(304, { 'Cache-Control': 'no-store' })
          return res.end()
        }
        return sendJson(res, 200, body)
      }
      return json(res, 200, value)
    }
    if (mutating) res.setHeader('Allow', 'POST')
    return json(res, 405, { ok: false, error: 'method not allowed' })
  } catch (error) {
    const status = error instanceof HttpError ? error.status : error instanceof InputError ? error.status ?? 400 : 500
    const code = error instanceof OfficeLoginError ? error.code : undefined
    return json(res, status, { ok: false, error: errorMessage(error), code, ...(error instanceof SelectionConflict ? error.snapshot : {}) })
  } finally {
    res.removeListener?.('close', closed)
    req.removeListener?.('aborted', closed)
  }
}

/** Routes that change state and therefore accept POST only. */
const MUTATING_PATHS = new Set([
  ...OFFICE_MUTATIONS,
  '/auth/browser/start', '/auth/browser/cancel',
  '/activities/clear', '/officeace/activities/clear',
  '/preferences/save', '/accounts/check', '/accounts/check-all',
  '/models/select',
  '/models/test',
  '/save',
  '/clear',
  '/claim',
  '/accounts/add',
  // Returns every account's plaintext AK/SK, so it must not answer a GET: a
  // link, a prefetch, or an <img src> must never be able to pull credentials.
  '/accounts/export',
  '/accounts/import',
  '/accounts/remove',
  '/accounts/activate',
  '/accounts/rename',
  '/checkin/claim',
  '/checkin/claim-all',
])

/** The exact sub-path of a plugin route, or null when it is not one. */
function resolveHandlerPath(pathname) {
  if (!pathname.startsWith(ROUTE_PREFIX)) return null
  const rest = pathname.slice(ROUTE_PREFIX.length)
  return rest === '' ? null : rest
}

/** Whether the request arrived over the loopback interface. */
function isLoopback(req) {
  const address = req.socket?.remoteAddress ?? ''
  return (
    address === '127.0.0.1' ||
    address === '::1' ||
    address === '::ffff:127.0.0.1' ||
    address.startsWith('127.')
  )
}

/** Only launch an isolated browser when the settings page is on this machine. */
function isLocalBrowserOrigin(req) {
  let origin = req.headers?.origin
  if (typeof origin !== 'string') {
    // Desktop custom-protocol fetches may omit Origin and Referer. The shared
    // route gate already rejects an explicit cross-site/foreign origin and
    // intentionally permits requests with neither header for local clients.
    if (typeof req.headers?.referer !== 'string' || req.headers.referer === '') return true
    origin = req.headers.referer
  }
  try {
    const url = new URL(origin)
    if (url.protocol === 'dsh-app:') return true
    return ['http:', 'https:'].includes(url.protocol) &&
      ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname.toLowerCase())
  } catch { return false }
}

/** Read and parse a JSON request body. */
async function readJsonBody(req, { modelPreferences = false, accountImport = false } = {}) {
  const chunks: Uint8Array[] = []
  let size = 0
  // Model lists can span many enterprise catalog pages. Other actions stay small.
  const ordinaryLimit = 64 * 1024
  // JSON wrapping can double quotes, backslashes, tabs and newlines in a
  // backup. Bound the transport separately from the decoded UTF-8 file.
  const accountFileLimit = 8 * 1024 * 1024
  const limit = modelPreferences ? 16 * 1024 * 1024 : accountImport ? 2 * accountFileLimit + ordinaryLimit : ordinaryLimit
  for await (const part of req) {
    req.codeartsSignal?.throwIfAborted()
    const chunk = typeof part === 'string' ? Buffer.from(part) : part
    size += chunk.byteLength
    if (size > limit) throw new HttpError(413, '请求体过大')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  let body
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new HttpError(400, '请求体不是合法 JSON')
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, '请求体必须为 JSON 对象')
  if (size > ordinaryLimit) {
    if (accountImport) {
      if (typeof body.text !== 'string' || Object.keys(body).length !== 1) throw new HttpError(413, '请求体过大')
      if (Buffer.byteLength(body.text) > accountFileLimit) throw new HttpError(413, '账号文件不能超过 8 MiB')
    } else if (!modelPreferences || !['enabledIds', 'enabledModelIds', 'modelOverrides', 'overrides'].some(key => Object.hasOwn(body, key))) {
      throw new HttpError(413, '请求体过大')
    }
  }
  return body
}

/** Answer with JSON. */
function json(res, status, value) {
  return sendJson(res, status, JSON.stringify(value))
}

function sendJson(res, status, body) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  res.end(body)
}

/**
 * A bounded diagnostic logger.
 *
 * Writes to the Host log only; the settings page reads state through the
 * routes, so nothing here is the source of truth.
 */
function createLogger() {
  const prefix = '[dsh-codearts-dock]'
  return (line) => {
    try {
      console.log(`${prefix} ${line}`)
    } catch {
      // A closed stdout must not break the plugin.
    }
  }
}

/** Expose a stable id for the client half's lazy factory. */
export const meta = {
  PROVIDER_ID,
  PROVIDER_NAME,
  credentialPath: CREDENTIAL_PATH,
  requestId: () => randomUUID(),
}
