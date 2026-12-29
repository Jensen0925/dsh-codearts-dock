import { createHash } from 'node:crypto'
import { defaultLabel, locateStore } from './accounts.js'
import type { ModelInfo, ModelOverride } from './catalog.js'
import { MIN_CONTEXT_WINDOW } from './context-budget.js'
import type { CredentialProvider } from './credentials.js'
import { MAX_MODEL_SELECTIONS } from './model-ids.js'
import { currentSelection, reloadSelection, selectionSnapshot, type SelectionView } from './model-selection.js'
import { nextPromoCheck, resolveModelPromo } from './promo.js'
import { normalizeEffort, reasoningLevels } from './reasoning.js'

type ModelView = SelectionView & {
  credentials: Pick<CredentialProvider, 'source' | 'accountId'>
  settings: { registerProvider?: boolean }
  baselineAdopted: boolean
  baselinePending: boolean
  catalogLoading: boolean
  selectionIncomplete: boolean
}

/** Bind a probe to the limits and settings used to build its request. */
export function modelTestRevision(model: ModelInfo, override?: ModelOverride) {
  return createHash('sha256').update(JSON.stringify([
    model.id, model.context, model.maxOutput, model.supportsImages, model.allowOff,
    model.strengths, model.defaultStrength, override?.context, override?.images,
    override?.allowOff, override?.defaultStrength, model.displayEnabled !== false,
  ])).digest('base64url')
}

function editorMetadata(deps: ModelView) {
  // The account roster may still be waiting for credit and check-in probes.
  const testAccountId = deps.credentials.accountId ?? null
  const testAccount = deps.credentials.source === 'file' && testAccountId
    ? locateStore().store.accounts.find(account => account.id === testAccountId) : null
  return {
    scope: deps.catalog.scope,
    baselineAdopted: deps.baselineAdopted,
    baselinePending: deps.baselinePending,
    testSource: deps.credentials.source ?? null,
    testAccountId,
    testAccountLabel: testAccount ? testAccount.label ?? defaultLabel(testAccount.ak) : null,
    changes: deps.catalog.lastChanges ?? null,
    error: deps.catalog.lastError ?? null,
  }
}

function encode(value: unknown) {
  const body = JSON.stringify(value)
  const tag = '"' + createHash('sha256').update(body).digest('base64url') + '"'
  return { tag, body }
}

function countModels({ catalog }: ModelView) {
  const enabled = catalog.enabledIds && new Set(catalog.enabledIds)
  const counts = { total: 0, enabled: 0, compatible: 0 }
  let editorTotal = 0
  for (const raw of catalog.models()) {
    const model = catalog.effective(raw)
    if (!model) continue
    counts.total++
    if (model.displayEnabled !== false && model.context >= MIN_CONTEXT_WINDOW) editorTotal++
    if (!enabled || enabled.has(model.id)) {
      counts.enabled++
      if (model.context >= MIN_CONTEXT_WINDOW) counts.compatible++
    }
  }
  return { counts, editorTotal }
}

function editorRows({ catalog }: ModelView, now: number) {
  const selection = catalog.enabledIds === null ? null : new Set(catalog.enabledIds)
  let until = Infinity
  const overrides = catalog.overrides
  const models = catalog.models().flatMap(upstream => {
    const model = catalog.effective(upstream)
    if (!model) return []
    until = Math.min(until, nextPromoCheck(upstream, now))
    const { strengths, defaultStrength } = reasoningLevels(model)
    return [{
      enabled: !selection || selection.has(model.id),
      ...(model.displayEnabled === false ? { displayEnabled: false } : {}),
      testRevision: modelTestRevision(upstream, overrides[model.id]),
      overrides: overrides[model.id] ?? null,
      id: model.id,
      name: model.name,
      context: model.context,
      maxOutput: model.maxOutput,
      minContextWindow: MIN_CONTEXT_WINDOW,
      defaults: {
        context: upstream.context,
      },
      ratio: model.ratio ?? null,
      supportsImages: model.supportsImages,
      declaredImages: upstream.supportsImages === true,
      allowOff: model.allowOff !== false,
      declaredStrengths: model.strengths,
      declaredDefaultStrength: normalizeEffort(upstream.defaultStrength) ?? null,
      strengths,
      defaultStrength: defaultStrength ?? null,
      description: model.description ?? null,
      promo: resolveModelPromo(model, now) ?? null,
      promoCandidates: model.promoCandidates ?? [],
    }]
  })
  const enabledIds = selection === null ? null : models.filter(model => model.enabled).map(model => model.id)
  // Return counts only. Withdrawn IDs and their overrides stay in the
  // persisted selection until the user confirms a cleanup against a live roster.
  let withdrawn
  if (catalog.source === 'gateway' && !catalog.lastError) {
    const visible = new Set(models.map(model => model.id))
    const ids = (catalog.enabledIds ?? []).filter(id => !visible.has(id))
    const patches = Object.keys(overrides).filter(id => !visible.has(id))
    if (ids.length || patches.length) withdrawn = {
      total: new Set([...ids, ...patches]).size, enabled: ids.length, overrides: patches.length, limit: MAX_MODEL_SELECTIONS,
    }
  }
  return { until, models, enabledIds, withdrawn }
}

// Catalog refreshes and configuration commits replace their arrays/maps.
// Compare these snapshots by identity, including the saved selection, which
// can differ from the visible one while a baseline is being persisted.
function sameInputs(before: unknown[], after: unknown[]) {
  return before.length === after.length && before.every((item, i) => item === after[i])
}

/** One reader per plugin instance. Keep only the last editor validator, never
 * the serialized catalog. Re-read external settings and account labels even
 * on a conditional request. The full representation still determines the ETag. */
export function createModelReader(deps: ModelView) {
  let editor: { inputs: unknown[]; tag: string; at: number; until: number } | undefined
  let summary: { inputs: unknown[]; value: ReturnType<typeof countModels> } | undefined
  return (view?: string | null, validator?: string) => {
    const { catalog } = deps
    if (view === 'promotions') {
      const now = Date.now()
      const models = catalog.models().flatMap(model => {
        const promo = resolveModelPromo(model, now)
        return promo ? [{ id: model.id, promo }] : []
      })
      return encode({ ok: true, models })
    }
    reloadSelection(deps)
    const status = {
      ok: true,
      loading: deps.catalogLoading,
      providerEnabled: deps.settings.registerProvider !== false,
      source: catalog.source,
      refreshedAt: catalog.refreshedAt ?? null,
      selectionNeedsAccount: catalog.scope === null,
      selectionIncomplete: deps.selectionIncomplete,
    }
    const roster = [catalog.models(), catalog.enabledIds, catalog.overrides]
    if (view === 'summary') {
      if (!summary || !sameInputs(summary.inputs, roster)) summary = { inputs: roster, value: countModels(deps) }
      return encode({ ...status, ...summary.value, error: Boolean(catalog.lastError) })
    }

    const metadata = editorMetadata(deps)
    const saved = currentSelection(deps.settings)
    const inputs = [...roster, saved.enabledModelIds, saved.modelOverrides, saved.confirmedEmpty, saved.selectionToken,
      ...Object.values(status), ...Object.values(metadata)]
    const now = Date.now()
    if (editor && validator === editor.tag && now >= editor.at && now < editor.until && sameInputs(editor.inputs, inputs)) {
      return { tag: editor.tag, body: null }
    }
    const { until, models, enabledIds, withdrawn } = editorRows(deps, now)
    const result = encode({ ...status, ...metadata, ...selectionSnapshot(deps), enabledIds, withdrawn, total: models.length, models })
    editor = { inputs, tag: result.tag, at: now, until }
    return result
  }
}
