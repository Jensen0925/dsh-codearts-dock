// @ts-nocheck
/** Feature routes kept separate from protocol/credential handling. */
import { InputError, StateConflictError, persistPreferences, portablePreferences, serializePreferences, validatePreferences } from './preferences.js'
import { accountHealth } from './health.js'
import { validateContextOverrides } from './catalog.js'
import { MIN_CONTEXT_WINDOW } from './context-budget.js'
import { readStore, removeAccount, setActiveAccount } from './accounts.js'
import { randomUUID } from 'node:crypto'
import { PROVIDER_ID } from './identity.js'

// Exactly one reversible selection per plugin instance. An intervening change
// invalidates it even if a third operation later restores the same active ID.
const pendingAccountUndo = new WeakMap()

/** Store only a fixed failure category, never the exception or upstream text. */
export function activityReason(error) {
  if (!error || error instanceof InputError || [404, 413].includes(error.status)) return 'unknown'
  const state = accountHealth({ error }).state
  // Preserve explicit quota, throttling and authentication facts on HTTP 400.
  if (error.status === 400 && state === 'gateway') return 'unknown'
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
    if (!deps.profileModels?.managed) {
      await persistPreferences({ ...selection, modelSelectionScopes: scopes, modelSelectionScope: scope }, { signal: deps.signal, isCurrent })
    }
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
  const available = new Set(store.accounts.map(account => account.id))
  const members = [...new Set((settings.accountPoolIds ?? []).map(id => {
    const seen = new Set()
    while (aliases[id] && !seen.has(id)) { seen.add(id); id = aliases[id] }
    return id
  }))].filter(id => available.has(id))
  if (JSON.stringify(members) === JSON.stringify(settings.accountPoolIds ?? []) && (members.length || !settings.accountAutoSwitchEnabled)) return null
  return { accountPoolIds: members, ...(!members.length ? { accountAutoSwitchEnabled: false } : {}) }
}

/** Removal and membership saves share one queue, so deleted members cannot be re-enrolled. */
export function removeAccountWithPreferences(deps, id) {
  return serializePreferences(deps.settings, async () => {
    const store = await removeAccount(id)
    pendingAccountUndo.delete(deps.settings)
    const restored = reconcileAccountPool(deps.settings, store)
    if (restored) await applyPreferencesUnlocked(deps, restored)
    return store
  })
}

/** Deduplication and pool membership edits share a queue so merged IDs stay selected. */
export function saveAccountsWithPreferences(deps, operation) {
  return serializePreferences(deps.settings, async () => {
    const result = await operation()
    pendingAccountUndo.delete(deps.settings)
    const patch = reconcileAccountPool(deps.settings, { ...result.store,
      accountAliases: { ...result.store.accountAliases, ...result.mergedIdMap } })
    if (patch) await applyPreferencesUnlocked(deps, patch)
    return result
  })
}

/** The membership check and any undo share the queue with edits and removals. */
export function activateAccountWithPreferences(deps, body, hasEnvironment) {
  return serializePreferences(deps.settings, async () => {
    deps.signal?.throwIfAborted()
    if (hasEnvironment()) throw new StateConflictError('环境变量凭证优先，暂时无法切换本机账号')
    const { settings } = deps
    const { activeId, accounts } = readStore()
    const undo = 'undoToken' in body
    const saved = pendingAccountUndo.get(settings)
    if (undo && (!saved || saved.token !== body.undoToken || saved.selected !== activeId)) {
      throw new StateConflictError('账号或入池选择已变化，无法撤销。请刷新后重试')
    }
    const target = undo ? saved.previous : body.id
    if (!accounts.some(account => account.id === target)) throw new StateConflictError('账号已移除，请刷新后重试')
    const members = settings.accountPoolIds ?? []
    const join = !undo && settings.accountAutoSwitchEnabled === true && !members.includes(target)
    if (join && body.joinPool !== true) throw new StateConflictError('该账号未入池，请选择“加入并切换”')
    if (!undo && body.joinPool === true && !settings.accountAutoSwitchEnabled) {
      throw new StateConflictError('自动切换已关闭，请刷新后重试')
    }
    const next = join ? [...members, target] : undo && saved.joined ? members.filter(id => id !== saved.selected) : null
    // Select first. When joining, the new target is still excluded from the pool
    // until membership is saved. Roll back the selection if that write fails.
    if (activeId !== target) await setActiveAccount(target)
    try {
      if (next) await applyPreferencesUnlocked({ ...deps, preserveCooldowns: true }, { accountPoolIds: next })
    } catch (error) {
      if (activeId && activeId !== target) await setActiveAccount(activeId)
      throw error
    }
    pendingAccountUndo.delete(settings)
    // An undo is also a manual choice: the account it returns to must not stay
    // blocked by a cooldown, or the next request auto-switches straight back.
    deps.accountPool?.clear(target)
    const result = { ok: true, activeId: target, joined: join, undone: undo }
    if (!undo && activeId && (join || activeId !== target)) {
      const token = randomUUID()
      pendingAccountUndo.set(settings, { token, previous: activeId, selected: target, joined: join })
      return { ...result, undoToken: token }
    }
    return result
  })
}

async function applyPreferencesUnlocked(deps, patch) {
  deps.signal?.throwIfAborted()
  if (deps.isCurrent?.() === false) return { ok: false, stale: true }
  const validated = validatePreferences(patch)
  let isCurrent = deps.isCurrent
  // Only a user submitting an enabled list must choose a usable model. An
  // automatic freeze must keep newly discovered models disabled even if the
  // gateway removed every previously enabled model.
  if (deps.userSave && 'enabledModelIds' in validated) {
    const selected = validated.enabledModelIds && new Set(validated.enabledModelIds)
    const hasUsableModel = () => deps.catalog.models().some(model =>
      (!selected || selected.has(model.id)) && model.context >= MIN_CONTEXT_WINDOW)
    if (!hasUsableModel()) throw new InputError('至少选择一个目录中上下文达到 128K 的模型，才能在对话中使用')
    // A refresh can replace the roster without changing its scope.
    isCurrent = () => deps.isCurrent?.() !== false && hasUsableModel()
  }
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
  if (('enabledModelIds' in validated || 'modelOverrides' in validated) && deps.settings.modelSelectionScope) {
    validated.modelSelectionScopes = { ...deps.settings.modelSelectionScopes,
      [deps.settings.modelSelectionScope]: {
        enabledModelIds: 'enabledModelIds' in validated ? validated.enabledModelIds : deps.settings.enabledModelIds,
        modelOverrides: validated.modelOverrides ?? deps.settings.modelOverrides,
      } }
  }
  if (deps.profileModels?.managed && validated.modelSelectionScopes) {
    const { enabledModelIds, modelOverrides, modelSelectionScopes, ...local } = validated
    await deps.profileModels.save(modelSelectionScopes, isCurrent, deps.userSave)
    if (Object.keys(local).length) {
      try {
        await persistPreferences(local, { signal: deps.signal })
      } catch {
        // The profile has already committed. Reflect just that part of a
        // mixed request, even on hosts that don't echo their own writes.
        applySavedPreferences(deps, { modelSelectionScopes, ...modelSelectionScopes[deps.settings.modelSelectionScope] })
        throw new Error('模型配置已保存，其他偏好未能写入本机，请检查配置目录后重试')
      }
    }
  } else {
    await persistPreferences(validated, { signal: deps.signal, isCurrent })
  }
  applySavedPreferences(deps, validated)
  return { ok: true, preferences: portablePreferences(deps.settings) }
}

function applySavedPreferences(deps, validated) {
  deps.signal?.throwIfAborted()
  const wasDailyCheckinEnabled = deps.settings.dailyCheckinEnabled === true
  // A successful Host update or local rename has committed the selection.
  // Rechecking after that point could leave memory behind the stored document.
  Object.assign(deps.settings, validated)
  if ('accountAutoSwitchEnabled' in validated || 'accountPoolIds' in validated) {
    pendingAccountUndo.delete(deps.settings)
    if (!deps.preserveCooldowns) deps.accountPool?.clear()
  }
  if ('refreshIntervalMs' in validated) deps.rescheduleCatalog?.()
  if ('dailyCheckinEnabled' in validated && validated.dailyCheckinEnabled !== wasDailyCheckinEnabled) {
    deps.rescheduleDailyCheckin?.(validated.dailyCheckinEnabled)
  }
  if ('enabledModelIds' in validated || 'modelOverrides' in validated) {
    deps.catalog.configure({ enabledIds: deps.settings.enabledModelIds, overrides: deps.settings.modelOverrides })
    deps.ctx.emit('llm/models-updated', PROVIDER_ID)
  }
}
/** Recheck the live roster inside the preference queue and before the atomic write. */
export function canSaveModelSelection(deps, scope) {
  return scope === deps.catalog.scope && scope === (deps.settings.modelSelectionScope ?? null) &&
    (scope !== null || !deps.profileModels?.managed) &&
    deps.isCatalogCurrent?.() !== false &&
    (deps.catalog.source !== 'fallback' || (!deps.catalogLoading && !deps.selectionIncomplete))
}

export function registerFeatureRoutes(route, deps, readBody) {
  route('/preferences', () => ({ ok: true, preferences: portablePreferences(deps.settings) }))
  route('/preferences/save', async (req) => {
    const body = await readBody(req)
    const scope = deps.catalog.scope
    const hasSelection = 'enabledModelIds' in body || 'modelOverrides' in body
    const isCurrent = () => !hasSelection || canSaveModelSelection(deps, scope)
    const scoped = 'scope' in body || hasSelection && scope !== null
    if ((scoped && body.scope !== scope) || !isCurrent()) {
      throw new StateConflictError('账号或模型目录已变更，请刷新后重试')
    }
    const action = typeof body.dailyCheckinEnabled === 'boolean'
      ? (body.dailyCheckinEnabled ? 'checkin.enable' : 'checkin.disable')
      : ('enabledModelIds' in body || 'modelOverrides' in body) ? 'models.save' : 'settings.save'
    const result = await recordOperation(deps, action, () => applyPreferences({ ...deps, isCurrent, userSave: true }, body))
    if (result?.stale || result?.ok === false) throw new StateConflictError('账号或模型目录已变更，请刷新后重试')
    return result
  })
}
