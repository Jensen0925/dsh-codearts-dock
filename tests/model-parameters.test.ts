/** Context selection updates the Host budget without modifying upstream data. */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { InputError, validatePreferences, validateSelection } from '../src/preferences.ts'
import { Catalog, validateContextOverrides } from '../src/catalog.ts'
import { createCodeArtsAdapter, PROVIDER_ID } from '../src/adapter.ts'
import { MIN_CONTEXT_WINDOW } from '../src/context-budget.ts'

const model = { id: 'model', name: 'Model', context: 1048576, maxOutput: 32768, supportsImages: false, strengths: [] }

test('selection can preserve a full enterprise roster while account pool limits stay independent', () => {
  const ids = Array.from({ length: 10500 }, (_, index) => 'model-' + index)
  const overrides = Object.fromEntries(ids.map(id => [id, { images: true }]))
  const selection = validateSelection({ enabledModelIds: ids, modelOverrides: overrides })
  assert.deepEqual(selection.enabledModelIds, ids)
  assert.deepEqual(selection.modelOverrides, overrides)
  assert.throws(() => validateSelection({ enabledModelIds: [...ids, 'more'], modelOverrides: {} }), InputError)
  assert.throws(() => validateSelection({ enabledModelIds: null, modelOverrides: { ...overrides, more: {} } }), InputError)
  assert.throws(() => validatePreferences({ accountPoolIds: ids.slice(0, 501) }), InputError)
})

test('context overrides validate without coercion and null restores defaults', () => {
  const selection = (context: unknown) => validateSelection({ enabledModelIds: null, modelOverrides: { model: { context } } })
  for (const context of [131072, 202752, 2097152]) {
    assert.deepEqual(selection(context).modelOverrides, { model: { context } })
  }
  assert.deepEqual(selection(null).modelOverrides, {})
  for (const context of [0, 1024, 32768, 65536, 104025, 131071, 2097153, 131072.5, '131072', NaN, Infinity, false]) {
    assert.throws(() => selection(context), String(context))
  }
})

test('selected context reaches Host metadata and leaves room for conversation', async () => {
  const catalog = new Catalog()
  catalog.current = [{ ...model }]
  const adapter = createCodeArtsAdapter({ catalog })
  catalog.configure({ overrides: { model: { context: 131072 } } })
  const resolved = await adapter.resolveModel(PROVIDER_ID, model.id)
  assert.ok('context' in resolved && 'defaultMaxTokens' in resolved)
  assert.deepEqual(resolved.context, { contextWindow: 131072 })
  assert.equal(resolved.defaultMaxTokens, 32768)
  assert.equal(catalog.find(model.id)?.context, model.context, 'upstream context remains available for reset')
  assert.equal(catalog.find(model.id)?.maxOutput, model.maxOutput)

  catalog.configure({ overrides: { model: { context: 262144 } } })
  assert.equal(catalog.effective(model).context, 262144)
  assert.equal(catalog.effective(model).maxOutput, model.maxOutput, 'larger contexts retain the upstream output limit')

  catalog.configure({ overrides: {} })
  assert.equal(catalog.effective(model).context, model.context)
  assert.equal(catalog.effective(model).maxOutput, model.maxOutput)
  catalog.configure({ overrides: { model: { context: -1 } } })
  assert.equal(catalog.effective(model).context, model.context, 'malformed saved values cannot change the Host budget')
  assert.equal(catalog.effective(model).maxOutput, model.maxOutput)
})

test('legacy small selections restore defaults and accepted contexts fit Host compaction reserves', () => {
  const catalog = new Catalog()
  for (const context of [32768, 65536, 104025]) {
    catalog.configure({ overrides: { model: { context, images: true } } })
    assert.equal(catalog.effective(model).context, model.context)
    assert.equal(catalog.effective(model).supportsImages, true)
    assert.throws(() => validateContextOverrides(catalog, { model: { context } }), /128K/)
  }
  // Installed compaction-basic defaults: 65536 headroom, 0.8 threshold,
  // 0.16 retained tail. Both budgets must fit, rather than just being positive.
  for (const context of [MIN_CONTEXT_WINDOW, 202752, 262144, 1048576, 2097152]) {
    catalog.configure({ overrides: { model: { context } } })
    const effective = catalog.effective({ ...model, context: 2097152 })
    const messageBudget = effective.context - effective.maxOutput
    const threshold = Math.min(Math.floor(effective.context * 0.8), messageBudget - 65536)
    assert.ok(threshold > 0)
    assert.ok(Math.floor(messageBudget * 0.16) < threshold)
  }
})

test('known models reject new context increases and clamp older saved increases', () => {
  const catalog = new Catalog()
  catalog.current = [{ ...model, context: 202752 }]
  assert.throws(() => validateContextOverrides(catalog, { model: { context: 262144 } }), InputError)
  assert.doesNotThrow(() => validateContextOverrides(catalog, { model: { context: 131072 } }))
  catalog.configure({ overrides: { model: { context: 2097152 } } })
  assert.equal(catalog.effective(catalog.find(model.id)).context, 202752)
  assert.equal(catalog.effective(catalog.find(model.id)).maxOutput, model.maxOutput)
  assert.equal(catalog.find(model.id)?.context, 202752, 'clamping does not overwrite the upstream ceiling')

  catalog.current = [{ ...model, context: 0 }]
  assert.doesNotThrow(() => validateContextOverrides(catalog, { model: { context: 262144 }, unavailable: { context: 262144 } }))
  assert.equal(catalog.effective(catalog.find(model.id)).context, 2097152, 'an unknown upstream ceiling cannot establish a smaller limit')
})
