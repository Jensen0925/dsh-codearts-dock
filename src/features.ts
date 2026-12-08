// @ts-nocheck
/** Feature routes kept separate from protocol/credential handling. */
import { InputError, StateConflictError, persistPreferences, portablePreferences, validatePreferences } from './preferences.js'
import { accountHealth } from './health.js'
import { validateContextOverrides } from './catalog.js'
import { readStore, removeAccount } from './accounts.js'
import { PROVIDER_ID } from './identity.js'

const preferenceMutations = new WeakMap()
function serializePreferences(settings, operation) {
  const result = (preferenceMutations.get(settings) ?? Promise.resolve()).then(operation)
  preferenceMutations.set(settings, result.catch(() => {}))
  return result
}

/** Store only a fixed failure category, never the exception or upstream text. */
export function activityReason(error) {
  if (!error || error instanceof InputError || [400, 404, 413].includes(error.status)) return 'unknown'
  const state = accountHealth({ error }).state
  return state === 'available' ? 'unknown' : state
}

/** History is best-effort and cannot change an operation's outcome. */
export async function recordActivity(deps, action, status = 'success', details = {}) {
  try { await deps.activity?.record(action, status, details) } catch {}
}

/** Apply only to explicit business actions after the route's access checks. */
export async function recordOperation(deps, action, operation, summarize = () => ({})) {
  let result
  try {
    result = await operation()
  } catch (error) {
    await recordActivity(deps, action, 'error', { reason: activityReason(error) })
    throw error
  }
  let outcome = {}
  try { outcome = summarize(result) } catch {}
  const status = outcome.status ?? (result?.ok === false ? 'error' : 'success')
  const details = outcome.details ?? (status === 'error' ? { reason: activityReason(result.error || result.reason ? { message: result.error ?? result.reason } : null) } : {})
  await recordActivity(deps, outcome.action ?? action, status, details)
  return result
}

export function applyPreferences(deps, patch) {
  // Conditional internal updates inspect the latest state inside the same queue
  // as explicit saves, rather than overwriting a selection made while waiting.
  return serializePreferences(deps.settings, () => applyPreferencesUnlocked(deps, typeof patch === 'function' ? patch(deps.settings) : patch))
}

/** Model choices belong to the gateway/principal that supplied the roster. */
export function activateCatalogScope(deps, scope, isCurrent = () => true) {
  return serializePreferences(deps.settings, async () => {
    deps.signal?.throwIfAborted()
    if (!isCurrent()) return false
    if (deps.catalog.scope === scope) return true
    const scopes = { ...deps.settings.modelSelectionScopes }
    const firstScope = !deps.settings.modelSelectionScope && Object.keys(scopes).length === 0
    const selection = scopes[scope] ?? (firstScope
      ? { enabledModelIds: deps.settings.enabledModelIds, modelOverrides: deps.settings.modelOverrides }
      : { enabledModelIds: null, modelOverrides: {} })
    scopes[scope] = selection
    await persistPreferences({ modelSelectionScopes: scopes, modelSelectionScope: scope }, { signal: deps.signal, isCurrent })
    if (!isCurrent() || deps.signal?.aborted) return false
    deps.settings.modelSelectionScopes = scopes
    deps.settings.modelSelectionScope = scope
    deps.settings.enabledModelIds = selection.enabledModelIds
    deps.settings.modelOverrides = selection.modelOverrides
    deps.catalog.activateScope(scope)
    deps.catalog.configure({ enabledIds: selection.enabledModelIds, overrides: selection.modelOverrides })
    return true
  })
}

/** Durable aliases repair a pool save interrupted after account consolidation. */
export function reconcileAccountPool(settings, store = readStore()) {
  const aliases = store.accountAliases ?? {}
  if (!Object.keys(aliases).length) return null
  const available = new Set(store.accounts.map(account => account.id))
  const members = [...new Set((settings.accountPoolIds ?? []).map(id => {
    const seen = new Set()
    while (aliases[id] && !seen.has(id)) { seen.add(id); id = aliases[id] }
    return id
  }))].filter(id => available.has(id))
  if (JSON.stringify(members) === JSON.stringify(settings.accountPoolIds ?? [])) return null
  return { accountPoolIds: members, ...(!members.length ? { accountAutoSwitchEnabled: false } : {}) }
}

/** Removal and membership saves share one queue, so deleted members cannot be re-enrolled. */
export function removeAccountWithPreferences(deps, id) {
  return serializePreferences(deps.settings, async () => {
    const store = await removeAccount(id)
    const restored = reconcileAccountPool(deps.settings, store)
    const accountPoolIds = (restored?.accountPoolIds ?? deps.settings.accountPoolIds ?? []).filter(member => store.accounts.some(account => account.id === member))
    if (restored || accountPoolIds.length !== (deps.settings.accountPoolIds ?? []).length) {
      // Never silently enroll an unchecked account after deleting the last member.
      await applyPreferencesUnlocked(deps, { accountPoolIds, ...(!accountPoolIds.length ? { accountAutoSwitchEnabled: false } : {}) })
    }
    return store
  })
}

/** Deduplication and pool membership edits share a queue so merged IDs stay selected. */
export function saveAccountsWithPreferences(deps, operation) {
  return serializePreferences(deps.settings, async () => {
    const result = await operation()
    const patch = reconcileAccountPool(deps.settings, { ...result.store,
      accountAliases: { ...result.store.accountAliases, ...result.mergedIdMap } })
    if (patch) await applyPreferencesUnlocked(deps, patch)
    return result
  })
}

async function applyPreferencesUnlocked(deps, patch) {
  deps.signal?.throwIfAborted()
  if (deps.isCurrent?.() === false) return { ok: false, stale: true }
  const validated = validatePreferences(patch)
  if ('modelOverrides' in validated) validateContextOverrides(deps.catalog, validated.modelOverrides)
  if ('accountAutoSwitchEnabled' in validated || 'accountPoolIds' in validated) {
    const store = readStore()
    const existing = new Set(store.accounts.map(account => account.id))
    if (validated.accountPoolIds?.some(id => !existing.has(id))) throw new InputError('账号池包含不存在的账号，请刷新后重试')
    const enabled = validated.accountAutoSwitchEnabled ?? deps.settings.accountAutoSwitchEnabled
    const members = (validated.accountPoolIds ?? deps.settings.accountPoolIds ?? []).filter(id => existing.has(id))
    if (enabled === true && !members.length) {
      // Enabling an empty pool starts with the current account. Later membership
      // edits cannot clear its final member while automatic routing is enabled.
      if (validated.accountAutoSwitchEnabled !== true || deps.settings.accountAutoSwitchEnabled === true) throw new InputError('自动切换开启时至少保留一个入池账号')
      const initial = store.accounts.find(account => account.id === store.activeId) ?? store.accounts[0]
      if (!initial) throw new InputError('请先添加账号，再开启自动切换')
      members.push(initial.id)
    }
    if ('accountPoolIds' in validated || validated.accountAutoSwitchEnabled === true) validated.accountPoolIds = [...new Set(members)]
  }
  const wasDailyCheckinEnabled = deps.settings.dailyCheckinEnabled === true
  if (('enabledModelIds' in validated || 'modelOverrides' in validated) && deps.settings.modelSelectionScope) {
    validated.modelSelectionScopes = { ...deps.settings.modelSelectionScopes,
      [deps.settings.modelSelectionScope]: {
        enabledModelIds: validated.enabledModelIds ?? deps.settings.enabledModelIds,
        modelOverrides: validated.modelOverrides ?? deps.settings.modelOverrides,
      } }
    // null explicitly means all models, and must survive the merge above.
    if ('enabledModelIds' in validated) validated.modelSelectionScopes[deps.settings.modelSelectionScope].enabledModelIds = validated.enabledModelIds
  }
  await persistPreferences(validated, { signal: deps.signal, isCurrent: deps.isCurrent })
  deps.signal?.throwIfAborted()
  if (deps.isCurrent?.() === false) return { ok: false, stale: true }
  Object.assign(deps.settings, validated)
  if ('accountAutoSwitchEnabled' in validated || 'accountPoolIds' in validated) deps.accountPool?.clear()
  if ('refreshIntervalMs' in validated) deps.rescheduleCatalog?.()
  if ('dailyCheckinEnabled' in validated && validated.dailyCheckinEnabled !== wasDailyCheckinEnabled) {
    deps.rescheduleDailyCheckin?.(validated.dailyCheckinEnabled)
  }
  if ('enabledModelIds' in validated || 'modelOverrides' in validated) {
    deps.catalog.configure({ enabledIds: deps.settings.enabledModelIds, overrides: deps.settings.modelOverrides })
    deps.ctx.emit('llm/models-updated', PROVIDER_ID)
  }
  return { ok: true, preferences: portablePreferences(deps.settings) }
}
export function registerFeatureRoutes(route, deps, readBody) {
  route('/preferences', () => ({ ok: true, preferences: portablePreferences(deps.settings) }))
  route('/preferences/save', async (req) => {
    const body = await readBody(req)
    if (deps.catalog.scope !== null && ('enabledModelIds' in body || 'modelOverrides' in body || 'scope' in body)
      && body.scope !== deps.catalog.scope) {
      throw new StateConflictError('账号或模型目录已变更，请刷新后重试')
    }
    const action = typeof body.dailyCheckinEnabled === 'boolean'
      ? (body.dailyCheckinEnabled ? 'checkin.enable' : 'checkin.disable')
      : ('enabledModelIds' in body || 'modelOverrides' in body) ? 'models.save' : 'settings.save'
    const scope = deps.catalog.scope
    const hasSelection = 'enabledModelIds' in body || 'modelOverrides' in body
    const result = await recordOperation(deps, action, () => applyPreferences({ ...deps, isCurrent: () => !hasSelection || scope === deps.catalog.scope }, body))
    if (result?.stale || result?.ok === false) throw new StateConflictError('账号或模型目录已变更，请刷新后重试')
    return result
  })
}
