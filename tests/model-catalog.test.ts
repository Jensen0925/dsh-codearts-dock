/** Catalog refreshes retain a good baseline and report stable metadata changes. */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { Catalog } from '../src/catalog.ts'
import { diffModels, discoverModels } from '../src/models.ts'
import { THINKING_VARIANTS_PATH } from '../src/gateway.ts'

const base = { id: 'm1', name: 'Model 1', context: 65536, maxOutput: 32768, supportsImages: true, strengths: ['high'], defaultStrength: 'high' }
const upstream = { model_id: base.id, model_name: base.name, context_window: base.context, max_tokens: base.maxOutput, supports_images: true }
const client = (variants: unknown = { variants: { m1: { strengths: ['high'], default_strength: 'high' } } }, models = [upstream]) => ({
  async getJson() { return { builtinModels: models } },
  async postJson(path: string) {
    if (path !== THINKING_VARIANTS_PATH) return { data: [] }
    if (variants instanceof Error) throw variants
    return variants
  },
})

test('discovery distinguishes complete thinking metadata from failed or malformed replies', async () => {
  for (const variants of [new Error('offline'), {}, { variants: null }, { variants: [] }, { code: 500, variants: {} }]) {
    const result = await discoverModels(client(variants))
    assert.equal(result.source, 'gateway')
    assert.equal(result.capabilitiesComplete, false)
    assert.equal(result.models.length, 1)
  }
  for (const variants of [{ variants: {} }, { data: { variants: {} } }]) {
    assert.equal((await discoverModels(client(variants))).capabilitiesComplete, true, 'an explicit empty roster can remove old levels')
  }
})

test('a failed thinking probe retains known capabilities without reporting a false change', async () => {
  const catalog = new Catalog()
  await catalog.refresh(client())
  const result = await catalog.refresh(client(new Error('optional endpoint unavailable')))
  assert.deepEqual(catalog.find('m1')?.strengths, ['high'])
  assert.equal(catalog.find('m1')?.defaultStrength, 'high')
  assert.equal(result.changed, false)
  assert.equal(result.changes?.hasChanges, false)
  assert.equal(catalog.lastChanges, null)

  const removed = await catalog.refresh(client({ variants: {} }))
  assert.deepEqual(catalog.find('m1')?.strengths, [])
  assert.equal(removed.changed, true)
  assert.ok(removed.changes?.changed[0].fields.some(item => item.field === 'strengths'))
})

test('an offline refresh keeps cached models, selections, and overrides intact', async () => {
  const catalog = new Catalog()
  catalog.current = [{ ...base }]
  catalog.source = 'cache'
  catalog.refreshedAt = 123
  catalog.configure({ enabledIds: ['m1'], overrides: { m1: { context: 32768 } } })
  const result = await catalog.refresh({ async getJson() { throw new Error('offline') } })
  assert.equal(result.source, 'cache')
  assert.equal(result.changed, false)
  assert.equal(catalog.refreshedAt, 123)
  assert.deepEqual(catalog.models(), [base])
  assert.deepEqual(catalog.enabledIds, ['m1'])
  assert.deepEqual(catalog.overrides, { m1: { context: 32768 } })
  assert.equal(catalog.lastChanges, null)
})

test('changes in output caps and equal-length thinking rosters notify consumers', async () => {
  const catalog = new Catalog()
  await catalog.refresh(client())
  let notifications = 0
  catalog.onChange(() => { notifications++ })
  const changed = await catalog.refresh(client({ variants: { m1: { strengths: ['max'], default_strength: 'max' } } }, [{ ...upstream, max_tokens: 8192 }]))
  assert.equal(changed.changed, true)
  assert.equal(notifications, 1)
  assert.deepEqual(changed.changes?.changed[0].fields.map(item => item.field), ['maxOutput', 'strengths', 'defaultStrength'])
  assert.equal(catalog.find('m1')?.maxOutput, 8192)
  assert.equal(catalog.lastChanges?.changed[0].id, 'm1')
})

test('catalog diffs report additions, removals and stable fields without mutating inputs', () => {
  const before = [{ ...base, ratio: '0.70x', strengths: ['max', 'high'] }, { ...base, id: 'old' }]
  const after = [{ ...base, ratio: '0.7×', strengths: ['high', 'max'] }, { ...base, id: 'new' }]
  const original = structuredClone({ before, after })
  const diff = diffModels(before, after)
  assert.deepEqual(diff.added, [{ id: 'new', name: 'Model 1' }])
  assert.deepEqual(diff.removed, [{ id: 'old', name: 'Model 1' }])
  assert.deepEqual(diff.changed, [])
  assert.equal(diff.hasChanges, true)
  assert.deepEqual({ before, after }, original)
})

test('initial discovery sets no change baseline and a later refresh keeps saved draft inputs', async () => {
  const catalog = new Catalog()
  catalog.configure({ enabledIds: ['m1'], overrides: { m1: { context: 32768 } } })
  assert.equal((await catalog.refresh(client())).changes, undefined)
  const diff = await catalog.refresh(client(undefined, [upstream, { ...upstream, model_id: 'm2' }]))
  assert.deepEqual(diff.changes?.added, [{ id: 'm2', name: 'Model 1' }])
  assert.deepEqual(catalog.enabledIds, ['m1'])
  assert.deepEqual(catalog.overrides, { m1: { context: 32768 } })
  assert.deepEqual(catalog.visible().map(model => model.id), ['m1'])
})
