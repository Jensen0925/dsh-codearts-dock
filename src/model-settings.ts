/** Profile-backed model choices. The catalog and account data stay outside Cordis. */
import { isDeepStrictEqual } from 'node:util'
import { PROVIDER_ID } from './identity.js'
import { normalizeSavedModelOverrides, serializePreferences, StateConflictError, validateSelection, type ModelSelection } from './preferences.js'

type Scopes = Record<string, ModelSelection>
type ProfileRow = { scope: string; enabledModelIds: string[]; modelOverrides: ModelSelection['modelOverrides'] }
const scopeKey = /^[a-f0-9]{64}$/

function readRows(rows: ProfileRow[]): Scopes {
  const scopes: Scopes = {}
  for (const row of rows) {
    if (typeof row.scope !== 'string' || !scopeKey.test(row.scope) || Object.hasOwn(scopes, row.scope)) {
      throw new StateConflictError('宿主模型配置中的账号范围无效或重复，请检查 modelSelections')
    }
    scopes[row.scope] = validateSelection({
      enabledModelIds: row.enabledModelIds?.length === 0 ? null : row.enabledModelIds,
      modelOverrides: normalizeSavedModelOverrides(row.modelOverrides ?? {}),
    })
  }
  return scopes
}

function toRows(scopes: Scopes): ProfileRow[] {
  // Whitelist model fields. Never copy the plugin settings object into the profile.
  return Object.entries(scopes).map(([scope, selection]) => {
    const { enabledModelIds, modelOverrides } = validateSelection(selection)
    return { scope, enabledModelIds: enabledModelIds ?? [], modelOverrides }
  })
}

/** Install one writer per plugin instance, using the entry id even for renamed bundles. */
export function installModelSettings({ ctx, config, settingsNs, settings, catalog, signal, logger }) {
  const ref = config.modelSelections
  const rows = () => (typeof ref?.get === 'function' ? ref.get() : ref) ?? []
  const explicit = rows().length > 0 || Object.hasOwn(ctx.fiber?.entry?.options?.config ?? {}, 'modelSelections')
  let baseline: Scopes = {}
  let managed = explicit
  let active = false
  let service = ctx.get?.('settings')
  let pending: 'migration' | 'selection' | undefined = explicit ? undefined : 'migration'

  if (explicit) {
    try { baseline = readRows(rows()) } catch {
      // Keep authentication and diagnostics available. The pre-write check
      // below will refuse to overwrite the invalid document.
      logger('宿主模型配置无效，请检查 modelSelections')
    }
    settings.modelSelectionScopes = baseline
    settings.modelSelectionScope = null
    settings.enabledModelIds = null
    settings.modelOverrides = {}
  }

  // Loader commits volatile snapshots before emitting. Queue behind the initiating
  // save so our own notification is a no-op, and external edits never write back.
  const sync = () => {
    if (signal.aborted) return
    const scopes = readRows(rows())
    baseline = scopes
    pending = undefined
    managed = true
    settings.modelSelectionScopes = scopes
    const scope = settings.modelSelectionScope
    if (!scope || catalog.scope !== scope) return
    const selection = scopes[scope] ?? { enabledModelIds: null, modelOverrides: {} }
    if (isDeepStrictEqual(selection.enabledModelIds, settings.enabledModelIds)
      && isDeepStrictEqual(selection.modelOverrides, settings.modelOverrides)) return
    Object.assign(settings, selection)
    catalog.configure({ enabledIds: selection.enabledModelIds, overrides: selection.modelOverrides })
    ctx.emit('llm/models-updated', PROVIDER_ID)
  }
  if (typeof ref?.get === 'function') {
    ctx.on?.('loader/volatile-update', paths => {
      if (!paths.some(path => path[0] === 'modelSelections')) return
      void serializePreferences(settings, sync).catch(() => logger('宿主模型配置无效，保留上次选择'))
    })
  }

  const write = async (scopes: Scopes, isCurrent?: () => boolean) => {
    signal.throwIfAborted()
    if (!active || !service?.update || service.writable === false) {
      throw new StateConflictError('宿主模型设置暂不可写，请稍后重试')
    }
    const selected = toRows(scopes)
    const descriptor = service.describe?.().find(row => row.ns === settingsNs)
    if (descriptor && !isDeepStrictEqual(readRows(descriptor.value?.modelSelections ?? []), baseline)) {
      throw new StateConflictError('宿主模型配置已变更，请刷新后重试')
    }
    if (isCurrent?.() === false) throw new StateConflictError('模型目录已变更，请刷新后重试')
    signal.throwIfAborted()
    try {
      await service.update(settingsNs, { modelSelections: selected }, descriptor?.revision)
    } catch (error) {
      if ((error as { code?: string })?.code === 'SETTINGS_CONFLICT') {
        throw new StateConflictError('宿主模型配置已变更，请刷新后重试')
      }
      throw new Error('宿主未能保存模型配置，请检查配置文件是否可写')
    }
    baseline = readRows(selected)
    pending = undefined
  }

  const save = async (scopes: Scopes, isCurrent?: () => boolean, userSave = false) => {
    if (userSave) return write(scopes, isCurrent)
    // New models must remain opt-in even if a profile is still activating
    // or temporarily read-only. Retry the automatic freeze on the next refresh.
    if (active) {
      try { return await write(scopes, isCurrent) } catch (error) {
        if (signal.aborted || isCurrent?.() === false) throw error
        // A revision conflict may concern an unrelated setting. If model choices
        // changed too, the queued volatile update supersedes this temporary set.
        logger('宿主暂未保存模型选择，本次仍沿用原列表，刷新时重试')
      }
    }
    pending = 'selection'
  }

  const migrate = () => {
    if (!active || !pending || signal.aborted) return
    void serializePreferences(settings, async () => {
      if (!pending || signal.aborted) return
      const scopes: Scopes = settings.modelSelectionScopes
      if (!Object.values(scopes).some(item => item.enabledModelIds !== null || Object.keys(item.modelOverrides).length)) return
      await write(scopes)
    }).catch(() => {
      if (!signal.aborted) logger('模型偏好暂未写入宿主，保留原配置，刷新时重试')
    })
  }

  const attach = (owner, provider) => {
    if (typeof provider?.update !== 'function') return
    service = provider
    managed = true
    if (provider.configure) owner.effect(() => provider.configure({ auto: false }, ctx.fiber))
    // Never await the parent fiber inside apply or the child injection callback.
    void Promise.resolve(ctx.fiber?.await?.()).then(() => {
      if (signal.aborted || service !== provider) return
      active = true
      migrate()
    }).catch(() => {})
    owner.effect(() => () => { active = false; service = undefined })
  }
  if (ctx.fiber?.entry) {
    if (service?.update) managed = true
    ctx.inject(['settings'], child => attach(child, child.get?.('settings') ?? service))
  }
  return {
    get managed() { return managed },
    // Keep the old on-disk baseline until the profile can exclude new models.
    get canCacheCatalog() { return pending !== 'selection' },
    migrate, save,
  }
}
