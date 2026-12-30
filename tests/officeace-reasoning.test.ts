import assert from 'node:assert/strict'
import { test } from 'vitest'
import { modelsFrom, nativeModelsFrom } from '../src/officeace/store.ts'
import { declaredReasoning, nativeReasoning } from '../src/officeace/reasoning.ts'

test.each([
  { id: 'deepseek-v4.1-flash-1017', strengths: ['off', 'low', 'high', 'max'], allowOff: true },
  ...['deepseek-v4.1-flash-0930', 'glm-5.2', 'kimi-k3', 'kimi-k3.1-pro-highspeed', 'openpangu-2.1-pro']
    .map(id => ({ id, strengths: ['off', 'high'], allowOff: true })),
  ...['glm-5.4', 'GLM-5.4', 'glm-5.3', 'glm-5.3-flash']
    .map(id => ({ id, strengths: ['low', 'high', 'max'], allowOff: false })),
])('native compatibility efforts for $id keep the validated levels and default to high', expected => {
  const [model] = nativeModelsFrom([{ id: expected.id }])
  assert.deepEqual(model.strengths, expected.strengths)
  assert.equal(model.allowOff, expected.allowOff)
  assert.equal(model.defaultStrength, 'high')
  assert.equal(model.reasoningSource, 'fallback')
})

test.each(['deepseek-v4.1-flash', 'deepseek-v4.1-flash-1017-extra', 'GLM-5.3', 'glm-5.4-flash', 'unknown'])
  ('unverified native ID %s gets no inferred efforts', id => {
    const [model] = nativeModelsFrom([{ id }])
    assert.deepEqual(model.strengths, [])
    assert.equal(model.allowOff, false)
    assert.equal(model.defaultStrength, undefined)
    assert.equal(model.reasoningSource, undefined)
  })

test.each([
  { reasoning_efforts: ['none', 'medium'], default_reasoning_effort: 'medium' },
  { strengths: ['none', 'medium'], defaultStrength: 'medium' },
])('an explicit native declaration overrides compatibility and normalizes aliases: %o', declaration => {
  const [model] = nativeModelsFrom([{ id: 'glm-5.4', ...declaration }])
  assert.deepEqual(model.strengths, ['off', 'medium'])
  assert.equal(model.allowOff, true)
  assert.equal(model.defaultStrength, 'medium')
  assert.equal(model.reasoningSource, 'catalog')
})

test.each([
  { reasoning_efforts: [] }, { strengths: [] }, { reasoning_efforts: null },
  { reasoning_efforts: 'high' }, { reasoning_efforts: ['invalid level', null] },
  { default_reasoning_effort: 'high' },
  { strengths: [], reasoningSource: 'fallback' },
])('an empty or incomplete native declaration does not introduce compatibility efforts: %o', declaration => {
  const [model] = nativeModelsFrom([{ id: 'glm-5.4', ...declaration }])
  assert.deepEqual(model.strengths, [])
  assert.equal(model.defaultStrength, undefined)
  assert.equal(model.allowOff, false)
  assert.equal(model.reasoningSource, 'catalog')
})

test('gateway and delegated models never inherit native compatibility or source metadata', () => {
  for (const delegated of [false, true]) {
    const [model] = modelsFrom([{ id: 'glm-5.4', reasoningSource: 'fallback' }], undefined, delegated)
    assert.deepEqual(model.strengths, [])
    assert.equal(model.defaultStrength, undefined)
    assert.equal(model.reasoningSource, undefined)
  }
})

test('disabled native models remain filtered and normalization cannot mutate the compatibility table', () => {
  const id = 'deepseek-v4.1-flash-1017'
  const [first] = nativeModelsFrom([{ id: 'glm-5.4', status: 'disabled' }, { id }])
  assert.equal(first.id, id)
  first.strengths.splice(0)
  assert.deepEqual(nativeModelsFrom([{ id }])[0].strengths, ['off', 'low', 'high', 'max'])
  assert.deepEqual(nativeModelsFrom([{ id, status: 'disabled' }], true), [])
})

test('saved native compatibility is recomputed and a removed table entry loses its old capabilities', () => {
  assert.deepEqual(nativeReasoning({
    id: 'glm-5.4', strengths: ['off', 'medium'], defaultStrength: 'off', reasoningSource: 'fallback',
  }, true), { efforts: ['low', 'high', 'max'], preferred: 'high', source: 'fallback' })
  assert.deepEqual(nativeReasoning({
    id: 'removed-model', strengths: ['off', 'high'], defaultStrength: 'high', reasoningSource: 'fallback',
  }, true), { efforts: [], preferred: undefined })
})

test('structured Host efforts accept IDs and strings, normalize aliases and preserve the declared default', () => {
  const [model] = nativeModelsFrom([{
    id: 'glm-5.4', reasoning: { efforts: [{ id: 'none' }, 'low', { id: 'high' }], defaultEffort: 'high' },
  }])
  assert.deepEqual(model.strengths, ['off', 'low', 'high'])
  assert.equal(model.defaultStrength, 'high')
  assert.equal(model.allowOff, true)
  assert.equal(model.reasoningSource, 'catalog')
})

test.each([
  { reasoning_efforts: ['low'], strengths: ['max'], expected: ['low'] },
  { reasoning_efforts: [], strengths: ['max'], expected: [] },
  { reasoning_efforts: null, strengths: ['max'], expected: ['max'] },
  { reasoning_efforts: null, strengths: null, expected: ['high'] },
])('flat effort aliases keep nullish precedence over structured efforts: %o', ({ expected, ...flat }) => {
  const [model] = nativeModelsFrom([{
    id: 'glm-5.4', ...flat, reasoning: { efforts: [{ id: 'high' }], defaultEffort: 'high' },
  }])
  assert.deepEqual(model.strengths, expected)
  assert.equal(model.reasoningSource, 'catalog')
})

test('flat and structured default fields use their own nullish precedence', () => {
  const row = { reasoning: { efforts: ['low', 'high', 'max'], defaultEffort: 'max' } }
  assert.equal(declaredReasoning(row).preferred, 'max')
  assert.equal(declaredReasoning({ ...row, defaultStrength: 'high' }).preferred, 'high')
  assert.equal(declaredReasoning({ ...row, defaultStrength: 'high', default_reasoning_effort: 'low' }).preferred, 'low')
  assert.equal(declaredReasoning({ ...row, defaultStrength: 'high', default_reasoning_effort: null }).preferred, 'high')
  assert.equal(declaredReasoning({ ...row, default_reasoning_effort: '' }).preferred, '')
})

test.each([
  { reasoning: false },
  { reasoning: false, reasoning_efforts: ['off', 'high'], default_reasoning_effort: 'high' },
  { reasoning: { efforts: [] } },
  { allowOff: false },
  { allowOff: true },
  { reasoning: true },
])('an explicit native declaration cannot be replaced by the compatibility table: %o', declaration => {
  const [model] = nativeModelsFrom([{ id: 'deepseek-v4.1-flash-1017', ...declaration }])
  assert.deepEqual(model.strengths, [])
  assert.equal(model.allowOff, false)
  assert.equal(model.defaultStrength, undefined)
  assert.equal(model.reasoningSource, 'catalog')
})

test('explicit allowOff false removes every off alias and its default without mutating declarations', () => {
  const efforts = ['none', 'NONE', 'nOnE', 'off', 'OFF', 'Off', 'low', 'high']
  const row = { id: 'deepseek-v4.1-flash-1017', strengths: efforts, defaultStrength: 'NONE', allowOff: false }
  const [model] = nativeModelsFrom([row])
  assert.deepEqual(model.strengths, ['low', 'high'])
  assert.equal(model.allowOff, false)
  assert.equal(model.defaultStrength, undefined)
  assert.deepEqual(row.strengths, efforts)
  assert.equal(row.strengths.length, 8)
  assert.equal(row.defaultStrength, 'NONE')
  const structured = declaredReasoning({ reasoning: { efforts: [{ id: 'NoNe' }, { id: 'high' }], defaultEffort: 'NoNe' }, allowOff: false })
  assert.deepEqual(structured, { efforts: ['high'], preferred: undefined })
})

test('allowOff true does not synthesize an undeclared off effort', () => {
  const [model] = nativeModelsFrom([{ id: 'glm-5.4', strengths: ['high'], allowOff: true }])
  assert.deepEqual(model.strengths, ['high'])
  assert.equal(model.allowOff, false)
})

test.each([
  { reasoning: [] }, { reasoning: 'high' }, { reasoning: { efforts: 'high' } },
  { reasoning: { efforts: [null, {}, { name: 'high' }, ['high'], { id: 'invalid effort' }] } },
  { reasoning_efforts: [{ id: 'high' }], reasoning: { efforts: ['high'] } },
])('malformed explicit reasoning cannot invent efforts or fall through to compatibility: %o', declaration => {
  const [model] = nativeModelsFrom([{ id: 'glm-5.4', ...declaration }])
  assert.deepEqual(model.strengths, [])
  assert.equal(model.defaultStrength, undefined)
  assert.equal(model.reasoningSource, 'catalog')
})

test('structured gateway and Host metadata use the same safe parser without native fallback or source metadata', () => {
  const key = 'fixture-secret-effort'
  for (const delegated of [false, true]) {
    const [model] = modelsFrom([{
      id: 'glm-5.4', reasoningSource: 'fallback',
      reasoning: { efforts: [{ id: key }, { id: 'none' }, { id: 'high' }], defaultEffort: key }, allowOff: false,
    }], key, delegated)
    assert.deepEqual(model.strengths, ['high'])
    assert.equal(model.allowOff, false)
    assert.equal(model.defaultStrength, undefined)
    assert.equal(model.reasoningSource, undefined)
    assert.ok(!JSON.stringify(model).includes(key))
    assert.equal(Object.hasOwn(model, 'reasoning'), false)
  }
})

test('saved source provenance distinguishes explicit denials from normalized legacy defaults', () => {
  const id = 'deepseek-v4.1-flash-1017'
  assert.deepEqual(nativeReasoning({ id, strengths: [], allowOff: false }, true), {
    efforts: ['off', 'low', 'high', 'max'], preferred: 'high', source: 'fallback',
  })
  for (const declaration of [
    { strengths: [], allowOff: false, reasoningSource: 'catalog' },
    { strengths: ['none'], allowOff: false },
    { strengths: [], defaultStrength: 'none', allowOff: false },
    { reasoning: { efforts: [] } },
  ]) {
    const result = nativeReasoning({ id, ...declaration }, true)
    assert.deepEqual(result.efforts, [])
    assert.equal(result.preferred, undefined)
    assert.equal(result.source, 'catalog')
  }
})

test('saved fallback sources ignore old normalized flags and recalculate from the current table', () => {
  assert.deepEqual(nativeReasoning({
    id: 'deepseek-v4.1-flash-1017', strengths: [], allowOff: false, reasoning: false, reasoningSource: 'fallback',
  }, true), { efforts: ['off', 'low', 'high', 'max'], preferred: 'high', source: 'fallback' })
})
