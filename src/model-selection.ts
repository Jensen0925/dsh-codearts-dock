/** Durable choices are keyed by gateway and principal. Catalogs are replaceable evidence. */
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Catalog } from './catalog.js'
import { PROVIDER_ID } from './identity.js'
import { StateConflictError, readPreferences, validateSelection, type ModelSelection } from './preferences.js'

export type StoredSelection = ModelSelection & {
  /** Legacy null and the Host's [] mean "all". Only a completed empty discovery sets this. */
  confirmedEmpty?: true
  /** Changes even on a user save that restores a previous value. */
  selectionToken?: string
}
type Settings = ModelSelection & {
  modelSelectionScope: string | null
  modelSelectionScopes: Record<string, StoredSelection>
}
export type SelectionView = {
  catalog: Catalog
  settings: Settings
  confirmedIds?: string[]
  profileModels?: { managed: boolean; reload?: () => void }
  ctx: { emit: (event: string, provider: string) => void }
}

export function readStoredSelection(raw: unknown): StoredSelection {
  const fields = raw as Record<string, unknown>
  // Only persisted legacy rows use [] for "all". New HTTP writes still reject [].
  const selection: StoredSelection = validateSelection(Array.isArray(fields?.enabledModelIds) && fields.enabledModelIds.length === 0
    ? { ...fields, enabledModelIds: null } : raw)
  if (fields.confirmedEmpty === true && selection.enabledModelIds === null) selection.confirmedEmpty = true
  if (typeof fields.selectionToken === 'string' && /^[0-9a-f-]{36}$/.test(fields.selectionToken)) selection.selectionToken = fields.selectionToken
  return selection
}

export const selectionIds = (value: StoredSelection) => value.confirmedEmpty ? [] : value.enabledModelIds
export function currentSelection(settings: Settings): StoredSelection {
  return settings.modelSelectionScopes?.[settings.modelSelectionScope ?? ''] ??
    { enabledModelIds: settings.enabledModelIds ?? null, modelOverrides: settings.modelOverrides ?? {} }
}

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('base64url')
function revision(scope: string | null, value: StoredSelection) {
  const ids = selectionIds(value)
  return digest([scope, value.selectionToken, ids && [...ids].sort(),
    Object.keys(value.modelOverrides).sort().map(id => {
      const patch = value.modelOverrides[id]
      return [id, patch.context, patch.images, patch.defaultStrength, patch.allowOff]
    })])
}

export function selectionSnapshot({ settings, catalog }: SelectionView) {
  const scope = catalog.scope
  const models = [...catalog.models()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  const catalogRevision = digest([scope, models.map(model => [model.id, model.name, model.ratio, model.context,
    model.maxOutput, model.supportsImages, model.allowOff, model.strengths, model.defaultStrength, model.catalogSource, model.declaredBudget,
    model.displayEnabled !== false])])
  const selection = currentSelection(settings)
  return { scope, selectionRevision: revision(scope, selection), catalogRevision,
    ...(selection.confirmedEmpty ? { confirmedEmpty: true } : {}) }
}

/** A different instance may already have committed this scope without a local event. */
export function reloadSelection(deps: SelectionView) {
  if (deps.profileModels?.managed) return deps.profileModels.reload?.()
  const { settings, catalog } = deps
  const scope = catalog.scope
  if (!scope || scope !== settings.modelSelectionScope) return
  const row = readPreferences().modelSelectionScopes?.[scope]
  if (!row) return
  const latest = readStoredSelection(row)
  if (isDeepStrictEqual(latest, currentSelection(settings))) return
  settings.modelSelectionScopes[scope] = latest
  settings.enabledModelIds = latest.enabledModelIds
  settings.modelOverrides = latest.modelOverrides
  catalog.configure({ enabledIds: selectionIds(latest), overrides: latest.modelOverrides })
  deps.ctx.emit('llm/models-updated', PROVIDER_ID)
}

export class SelectionConflict extends StateConflictError {
  constructor(message: string, readonly snapshot: ReturnType<typeof selectionSnapshot>) { super(message) }
}

/** Called inside the account/preference queue for both HTTP write paths. */
export function verifyDraft(deps: SelectionView, patch: Record<string, unknown>) {
  reloadSelection(deps)
  const latest = selectionSnapshot(deps)
  if (!patch.selectionRevision) throw new SelectionConflict('缺少模型选择版本，请刷新设置页或升级客户端后再保存', latest)
  if (patch.scope !== latest.scope || patch.selectionRevision !== latest.selectionRevision ||
      (patch.catalogRevision !== undefined && patch.catalogRevision !== latest.catalogRevision)) {
    throw new SelectionConflict('模型选择或目录已变更，请核对草稿后再保存', latest)
  }
}

export function buildScopedPatch(deps: SelectionView, patch: Partial<ModelSelection>, userSave: boolean, discardWithdrawn = false): StoredSelection {
  const prior = currentSelection(deps.settings)
  const roster = new Set(deps.catalog.models().map(model => model.id))
  const selected = deps.confirmedIds ?? (patch.enabledModelIds === undefined ? selectionIds(prior)
    : patch.enabledModelIds ?? [...roster])
  let modelOverrides = patch.modelOverrides ?? prior.modelOverrides
  let ids = selected
  if (userSave && !discardWithdrawn) {
    // Full-form saves only address rows visible to the editor. Preserve temporarily
    // withdrawn IDs and their parameters until the user can inspect them again.
    if (selected) ids = [...new Set([...selected, ...(selectionIds(prior) ?? []).filter(id => !roster.has(id))])]
    const hidden = Object.entries(prior.modelOverrides).filter(([id]) => !roster.has(id))
    modelOverrides = { ...Object.fromEntries(hidden), ...modelOverrides }
  }
  return {
    ...validateSelection({ enabledModelIds: ids?.length ? ids : null, modelOverrides }),
    ...(ids?.length === 0 ? { confirmedEmpty: true } : {}),
    ...(userSave ? { selectionToken: randomUUID() } : {}),
  }
}

/** Compare and merge under the local file lock, preserving all other scopes. */
export function localSelectionWrite(deps: SelectionView, patch: Record<string, any>) {
  const scope = deps.settings.modelSelectionScope
  if (!scope || !patch.modelSelectionScopes) return undefined
  const expected = revision(scope, currentSelection(deps.settings))
  const selected = patch.modelSelectionScopes[scope]
  return (current: Record<string, any>) => {
    const scopes = current.modelSelectionScopes ?? {}
    if (!scopes[scope] || revision(scope, readStoredSelection(scopes[scope])) !== expected) {
      reloadSelection(deps)
      throw new SelectionConflict('本机模型选择已变更，请核对草稿后再保存', selectionSnapshot(deps))
    }
    return { ...patch, modelSelectionScope: scope, modelSelectionScopes: { ...scopes, [scope]: selected } }
  }
}
