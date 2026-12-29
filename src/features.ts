/** Feature routes kept separate from protocol/credential handling. */
import { InputError, StateConflictError, persistPreferences, portablePreferences, serializePreferences, validatePreferences } from './preferences.js'
import { readStoredSelection, currentSelection, selectionIds, localSelectionWrite, buildScopedPatch, reloadSelection, selectionSnapshot, verifyDraft } from './model-selection.js'
import { accountHealth } from './health.js'
import { validateContextOverrides } from './catalog.js'
import { MIN_CONTEXT_WINDOW } from './context-budget.js'
import { locateStore, readStore } from './accounts.js'
import { editRouting, routingFor } from './account-routing.js'
import { commitRoutingPreferences } from './account-commands.js'
export { reconcileAccountPool, removeAccountWithPreferences, saveAccountsWithPreferences, activateAccountWithPreferences } from './account-commands.js'
import type { ActivityRecord } from './activity.js'
import { PROVIDER_ID } from './identity.js'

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
export async function recordOperation(deps, action: string, operation, summarize: (result: any) => Partial<ActivityRecord> = () => ({})) {
  let result
  try {
    result = await operation()
  } catch (error) {
    await recordActivity(deps, action, 'error', { reason: activityReason(error) })
    throw error
  }
  let outcome: Partial<ActivityRecord> = {}
  try { outcome = summarize(result) } catch {}
  const status = outcome.status ?? (result?.ok === false ? 'error' : 'success')
  const details = outcome.details ?? (status === 'error' ? { reason: activityReason(result.error || result.reason ? { message: result.error ?? result.reason } : null) } : {})
  await recordActivity(deps, outcome.action ?? action, status, details)
  return result
}

export function applyPreferences(deps, patch) {
  // Conditional internal updates inspect the latest state inside the same queue
  // as explicit saves, rather than overwriting a selection made while waiting.
  return serializePreferences(deps.settings, async () => {
    const input = typeof patch === 'function' ? patch(deps.settings) : patch
    if (!input || typeof input !== 'object' || !('accountPoolIds' in input || 'accountAutoSwitchEnabled' in input)) {
      return applyPreferencesUnlocked(deps, input)
    }
    deps.signal?.throwIfAborted()
    if (deps.isCurrent?.() === false) return { ok: false, stale: true }
    const { accountPoolIds, accountAutoSwitchEnabled, ...rest } = input
    const routing = validatePreferences({
      ...('accountPoolIds' in input ? { accountPoolIds } : {}),
      ...('accountAutoSwitchEnabled' in input ? { accountAutoSwitchEnabled } : {}),
    })
    // A mixed submission also targets a separate profile/preference document.
    // Validate both before the first commit and never hold an account lock across a host write.
    const mixed = Object.keys(validatePreferences(rest)).length > 0
    let saved
    if (mixed) {
      const before = readStore()
      editRouting(before, routingFor(before, deps.settings), routing)
      saved = await applyPreferencesUnlocked(deps, rest)
      if (!saved.ok) return saved
    }
    try {
      await commitRoutingPreferences(deps, routing)
    } catch (error) {
      if (mixed) throw new Error('其他偏好已保存，账号池设置未更改。请刷新账号后单独重试入池设置。')
      throw error
    }
    return { ...saved, ok: true, preferences: portablePreferences(deps.settings, 'enabledModelIds' in rest || 'modelOverrides' in rest) }
  })
}

/** Model choices belong to the gateway/principal that supplied the roster. */
export function activateCatalogScope(deps, scope, isCurrent = () => true) {
  return serializePreferences(deps.settings, async () => {
    deps.signal?.throwIfAborted()
    if (!isCurrent()) return false
    if (deps.catalog.scope === scope) return true
    const scopes = { ...deps.settings.modelSelectionScopes }
    const firstScope = !deps.settings.modelSelectionScope && Object.keys(scopes).length === 0
    let selection = scopes[scope] ?? (firstScope
      ? { enabledModelIds: deps.settings.enabledModelIds, modelOverrides: deps.settings.modelOverrides }
      : { enabledModelIds: null, modelOverrides: {} })
    scopes[scope] = selection
    if (!deps.profileModels?.managed) {
      await persistPreferences({}, { signal: deps.signal, isCurrent, prepare: current => {
        const latest = current.modelSelectionScopes ?? {}
        if (latest[scope]) selection = readStoredSelection(latest[scope])
        else if (firstScope && Object.keys(latest).length) selection = { enabledModelIds: null, modelOverrides: {} }
        scopes[scope] = selection
        return { enabledModelIds: selection.enabledModelIds, modelOverrides: selection.modelOverrides,
          modelSelectionScopes: { ...latest, [scope]: selection }, modelSelectionScope: scope }
      } })
    }
    if (!isCurrent() || deps.signal?.aborted) return false
    deps.settings.modelSelectionScopes = scopes
    deps.settings.modelSelectionScope = scope
    deps.settings.enabledModelIds = selection.enabledModelIds
    deps.settings.modelOverrides = selection.modelOverrides
    deps.catalog.activateScope(scope)
    deps.catalog.configure({ enabledIds: selectionIds(selection), overrides: selection.modelOverrides })
    return true
  })
}

async function applyPreferencesUnlocked(deps, patch) {
  deps.signal?.throwIfAborted()
  if (deps.isCurrent?.() === false) return { ok: false, stale: true }
  if (deps.userSave && ('enabledModelIds' in patch || 'modelOverrides' in patch)) verifyDraft(deps, patch)
  const validated = validatePreferences(patch)
  if (!Object.keys(validated).length) return { ok: true, preferences: portablePreferences(deps.settings, false) }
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
  if ('modelOverrides' in validated) {
    validateContextOverrides(deps.catalog, validated.modelOverrides)
    // A same-account refresh can lower the ceiling while a file write is pending.
    const roster = deps.catalog.models?.()
    const selectionCurrent = isCurrent
    isCurrent = () => {
      if (selectionCurrent?.() === false) return false
      if (roster === deps.catalog.models?.()) return true
      try { validateContextOverrides(deps.catalog, validated.modelOverrides) }
      catch (error) {
        if (error instanceof InputError) return false
        throw error
      }
      return true
    }
  }
  if (('enabledModelIds' in validated || 'modelOverrides' in validated) && deps.settings.modelSelectionScope) {
    const discardWithdrawn = deps.userSave && patch.discardWithdrawn === true
    if (discardWithdrawn) {
      const roster = deps.catalog.models()
      const current = isCurrent
      isCurrent = () => current?.() !== false && deps.catalog.source === 'gateway' && !deps.catalog.lastError &&
        deps.catalog.models() === roster
      if (!patch.catalogRevision || !isCurrent() || !('enabledModelIds' in validated && 'modelOverrides' in validated)) {
        throw new StateConflictError('请刷新完整模型目录后再确认清理已下架的配置')
      }
    }
    const next = buildScopedPatch(deps, validated, deps.userSave, discardWithdrawn)
    validated.enabledModelIds = next.enabledModelIds
    validated.modelOverrides = next.modelOverrides
    validated.modelSelectionScopes = { ...deps.settings.modelSelectionScopes, [deps.settings.modelSelectionScope]: next }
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
    await persistPreferences(validated, { signal: deps.signal, isCurrent, prepare: localSelectionWrite(deps, validated) })
  }
  applySavedPreferences(deps, validated)
  if (deps.userSave && validated.modelSelectionScopes && deps.isCurrent?.() === false) {
    throw new StateConflictError('原账号模型配置已保存，当前账号已变更，请重新核对')
  }
  // Ordinary preference acknowledgements must fit the client's small response
  // budget even when the model selection alone is close to 16 MiB.
  return { ok: true, ...(validated.modelSelectionScopes ? selectionSnapshot(deps) : {}),
    preferences: portablePreferences(deps.settings, 'enabledModelIds' in validated || 'modelOverrides' in validated) }
}

function applySavedPreferences(deps, validated) {
  deps.signal?.throwIfAborted()
  const wasDailyCheckinEnabled = deps.settings.dailyCheckinEnabled === true
  // A successful Host update or local rename has committed the selection.
  // Rechecking after that point could leave memory behind the stored document.
  Object.assign(deps.settings, validated)
  if ('refreshIntervalMs' in validated) deps.rescheduleCatalog?.()
  if ('dailyCheckinEnabled' in validated && validated.dailyCheckinEnabled !== wasDailyCheckinEnabled) {
    deps.rescheduleDailyCheckin?.(validated.dailyCheckinEnabled)
  }
  if ('enabledModelIds' in validated || 'modelOverrides' in validated) {
    if (validated.modelSelectionScopes && deps.settings.modelSelectionScope !== deps.catalog.scope) return
    deps.catalog.configure({ enabledIds: selectionIds(currentSelection(deps.settings)), overrides: deps.settings.modelOverrides })
    if (deps.baseline) return
    deps.ctx.emit('llm/models-updated', PROVIDER_ID)
  }
}
/** Recheck the live roster inside the preference queue and before the atomic write. */
export function canSaveModelSelection(deps, scope) {
  return scope === deps.catalog.scope && scope === (deps.settings.modelSelectionScope ?? null) &&
    scope !== null &&
    deps.isCatalogCurrent?.() !== false &&
    (deps.catalog.source !== 'fallback' || (!deps.catalogLoading && !deps.selectionIncomplete))
}

export function registerFeatureRoutes(route, deps, readBody) {
  route('/preferences', () => {
    reloadSelection(deps)
    return { ok: true, ...selectionSnapshot(deps), preferences: portablePreferences({ ...deps.settings, ...routingFor(locateStore().store, deps.settings) }) }
  })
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
