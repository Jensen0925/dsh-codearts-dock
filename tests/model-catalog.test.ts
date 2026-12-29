/** Catalog refreshes retain a good baseline and report stable metadata changes. */
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import { Catalog } from '../src/catalog.ts'
import { diffModels, discoverModels, FALLBACK_MODELS } from '../src/models.ts'
import { TENANT_SETTINGS_PATH, THINKING_VARIANTS_PATH } from '../src/gateway.ts'

const base = { id: 'm1', name: 'Model 1', context: 65536, maxOutput: 32768, supportsImages: true, strengths: ['high'], defaultStrength: 'high' }
const upstream = { model_id: base.id, model_name: base.name, context_window: base.context, max_tokens: base.maxOutput, supports_images: true }
const client = (variants: unknown = { variants: { m1: { strengths: ['high'], default_strength: 'high' } } }, models = [upstream]) => ({
  async getJson(path: string) { return path === TENANT_SETTINGS_PATH ? { third_party_model_enabled: false } : { builtinModels: models } },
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

test('thinking business failures preserve cached capabilities across error envelope shapes', async () => {
  const catalog = new Catalog()
  await catalog.refresh(client())
  for (const reply of [
    { status: 'ERROR', variants: {} },
    { status: 'FAIL', variants: {} },
    { error_code: 'MODEL_UNAVAILABLE', variants: {} },
    { data: { error_code: 503, variants: {} } },
    { error: { message: 'temporary failure' }, variants: {} },
    { data: { code: 503, variants: {} } },
    { code: 0, data: { status: 'PARTIAL_SUCCESS', variants: {} } },
  ]) {
    const result = await catalog.refresh(client(reply))
    assert.equal(result.source, 'gateway')
    assert.equal(result.error, undefined, 'an optional failure does not discard the primary roster')
    assert.equal(result.changed, false, JSON.stringify(reply))
    assert.deepEqual(catalog.find('m1')?.strengths, ['high'])
    assert.equal(catalog.find('m1')?.defaultStrength, 'high')
  }
  const removed = await catalog.refresh(client({ code: 'SUCCESS', data: { code: 200, variants: {} } }))
  assert.equal(removed.changed, true, 'a confirmed empty capability roster can still remove levels')
  assert.deepEqual(catalog.find('m1')?.strengths, [])
})

test('a malformed thinking entry preserves only its own last good levels', async () => {
  const catalog = new Catalog()
  const models = [upstream, { ...upstream, model_id: 'm2' }]
  await catalog.refresh(client({ variants: {
    m1: { strengths: ['high'], default_strength: 'high' },
    m2: { strengths: ['low'] },
  } }, models))
  for (const invalid of [null, [], {}, { strengths: 'high' }, { strengths: [false, ''] }]) {
    await catalog.refresh(client({ variants: { m1: invalid, m2: { strengths: ['max'] } } }, models))
    assert.deepEqual(catalog.find('m1')?.strengths, ['high'])
    assert.equal(catalog.find('m1')?.defaultStrength, 'high')
    assert.deepEqual(catalog.find('m2')?.strengths, ['max'])
  }
  await catalog.refresh(client({ variants: { m1: { strengths: [] } } }, models))
  assert.deepEqual(catalog.find('m1')?.strengths, [])
  assert.deepEqual(catalog.find('m2')?.strengths, [])
})

test('a partially invalid thinking entry preserves the last good levels instead of withdrawing the valid ones', async () => {
  const catalog = new Catalog()
  await catalog.refresh(client({ variants: { m1: { strengths: ['high', 'max'], default_strength: 'max' } } }))
  const invalid = await discoverModels(client({ variants: { m1: { strengths: ['high', null], default_strength: 'high' } } }))
  assert.ok(invalid.invalidVariants?.has('m1'), 'a mixed array is malformed, not a legitimate narrower roster')
  const result = await catalog.refresh(client({ variants: { m1: { strengths: ['high', null], default_strength: 'high' } } }))
  assert.deepEqual(catalog.find('m1')?.strengths, ['high', 'max'])
  assert.equal(catalog.find('m1')?.defaultStrength, 'max')
  assert.equal(result.changed, false)
  assert.equal(catalog.lastChanges, null)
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

test('an aborted same-revision refresh cannot swallow its replacement or keep requesting metadata', async () => {
  const catalog = new Catalog()
  const controller = new AbortController()
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const requests: string[] = []
  const old = catalog.refresh({
    async getJson(path: string) {
      requests.push(path)
      await gate
      return { builtinModels: [upstream] }
    },
  }, { revision: 'one', signal: controller.signal })
  controller.abort()
  const current = catalog.refresh(client(), { revision: 'one' })
  release()
  assert.equal((await old).stale, true)
  assert.equal((await current).source, 'gateway')
  assert.equal(requests.length, 1)
  assert.equal(catalog.models()[0].id, base.id)
})

test('an already stale caller cannot reset a working scope', async () => {
  const catalog = new Catalog()
  await catalog.refresh(client(), { scope: 'live' })
  const previous = catalog.models()
  const result = await catalog.refresh(client(), { scope: 'old', isCurrent: () => false })
  assert.equal(result.stale, true)
  assert.equal(catalog.scope, 'live')
  assert.equal(catalog.models(), previous)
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

test('discovery recovers known contexts without trusting malformed numeric metadata', async () => {
  const known = FALLBACK_MODELS[0]
  for (const context of [undefined, null, 0, -1, 1, 1.5, '1048576', NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    const result = await discoverModels(client(undefined, [{ ...upstream, model_id: known.id, context_window: context as number, max_tokens: 65536 }]))
    assert.equal(result.source, 'gateway')
    assert.equal(result.models[0].context, known.context, String(context))
    assert.equal(result.models[0].maxOutput, 32768)
  }
  for (const maxOutput of [undefined, null, 0, -1, 0.5, '8192', NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    const result = await discoverModels(client(undefined, [{ ...upstream, context_window: 1048576, max_tokens: maxOutput as number }]))
    assert.equal(result.models[0].maxOutput, 32768, String(maxOutput))
  }
})

test('valid small upstream contexts keep their real capacity and reserve conversation space by default', async () => {
  const result = await discoverModels(client(undefined, [{ ...upstream, context_window: 32768, max_tokens: 65536 }]))
  assert.equal(result.models[0].context, 32768, 'a real smaller window must not be replaced with a larger fallback')
  assert.equal(result.models[0].maxOutput, 8192)
  const catalog = new Catalog()
  const raw = { ...base, context: 32768, maxOutput: 65536 }
  assert.equal(catalog.effective(raw).maxOutput, 8192, 'default models use the same cap as overridden ones')
  catalog.configure({ overrides: { m1: { context: 32768 } } })
  assert.equal(catalog.effective(raw).maxOutput, 8192)
  assert.equal(raw.maxOutput, 65536, 'normalization does not modify the upstream entry')
})

test('unknown models without a confirmed context cannot replace a usable live catalog', async () => {
  const invalid = { ...upstream, model_id: 'unknown-context', context_window: 0 }
  const mixed = await discoverModels(client(undefined, [upstream, invalid]))
  assert.equal(mixed.source, 'gateway')
  assert.deepEqual(mixed.models.map(model => model.id), ['m1'])
  const catalog = new Catalog()
  await catalog.refresh(client())
  const previous = structuredClone(catalog.models())
  const result = await catalog.refresh(client(undefined, [invalid]))
  assert.equal(result.source, 'gateway', 'the previous good source remains active')
  assert.ok(result.error)
  assert.equal(result.changed, false)
  assert.deepEqual(catalog.models(), previous)
})

test('an explicitly disabled upstream roster remains an authoritative empty catalog', async () => {
  const disabled = { ...upstream, enable: false }
  const result = await discoverModels(client(undefined, [disabled]))
  assert.equal(result.source, 'gateway')
  assert.deepEqual(result.models, [])
  assert.equal(result.error, undefined)
})

test('a rejected HTTP 200 model list cannot withdraw the last usable catalog', async () => {
  const catalog = new Catalog()
  await catalog.refresh(client())
  for (const failure of [{ error_code: 'TM.123', code: 0 }, { error_code: 503 }, { code: [0] }]) {
    const result = await catalog.refresh({
      ...client(),
      async getJson(path: string) {
        if (path === TENANT_SETTINGS_PATH) return { third_party_model_enabled: false }
        return { data: { ...failure, builtinModels: [{ ...upstream, enable: false }] } }
      },
    })
    assert.ok(result.error)
    assert.deepEqual(catalog.visible().map(model => model.id), [upstream.model_id])
  }
})

test('an authoritative empty catalog survives restart and offline refreshes', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'codearts-empty-catalog-'))
  const path = join(directory, 'catalog.json')
  try {
    const live = new Catalog()
    const disabled = { ...upstream, enable: false }
    await live.refresh(client(undefined, [disabled]))
    live.persist(path)
    const restarted = new Catalog()
    assert.equal(restarted.loadPersisted(path), true)
    assert.equal(restarted.source, 'cache')
    assert.deepEqual(restarted.visible(), [])
    const failed = await restarted.refresh({ async getJson() { throw new Error('offline') } })
    assert.equal(failed.changed, false)
    assert.equal(failed.source, 'cache')
    assert.deepEqual(restarted.models(), [])
    restarted.persist(path)
    assert.equal(new Catalog().loadPersisted(path), true, 're-persisted empty caches retain their authority')

    for (const document of [
      {}, { models: null }, { version: 1, source: 'gateway' }, { models: [] },
      { version: 2, source: 'gateway', models: [] }, { version: 1, source: 'fallback', models: [] },
    ]) {
      writeFileSync(path, JSON.stringify(document))
      const invalid = new Catalog()
      const previous = invalid.models()
      assert.equal(invalid.loadPersisted(path), false, JSON.stringify(document))
      assert.equal(invalid.models(), previous)
    }
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test('exact route IDs win over case-insensitive aliases and ambiguous aliases stay unchanged', () => {
  const catalog = new Catalog()
  catalog.current = [
    { ...base, id: 'endpoint', name: 'Lower Deployment', ratio: '1x' },
    { ...base, id: 'Endpoint', name: 'Upper Deployment', ratio: '2x' },
  ]
  assert.equal(catalog.resolveId('endpoint'), 'endpoint')
  assert.equal(catalog.resolveId('Endpoint'), 'Endpoint')
  assert.equal(catalog.resolveId('ENDPOINT'), 'ENDPOINT', 'an ambiguous alias must not select the first deployment')
  assert.equal(catalog.resolveId('Upper Deployment · 2x'), 'Endpoint')
  assert.equal(catalog.resolveId('upper deployment'), 'Endpoint', 'a unique legacy name remains compatible')
  assert.equal(catalog.resolveId('Endpoint · old ratio'), 'Endpoint', 'stripping a stale ratio retains exact ID casing')
  assert.equal(catalog.resolveId('ENDPOINT · old ratio'), 'ENDPOINT · old ratio')
  assert.equal(catalog.resolveId('unknown-route'), 'unknown-route')
})

test('stale display ratios do not truncate names containing middle dots', () => {
  const catalog = new Catalog()
  catalog.current = [
    { ...base, id: 'base', name: 'Alpha' },
    { ...base, id: 'pro', name: 'Alpha · Pro', ratio: '1x' },
  ]
  assert.equal(catalog.resolveId('Alpha · Pro · 0.9x'), 'pro')
  assert.equal(catalog.resolveId('Alpha · Missing · 0.9x'), 'Alpha · Missing · 0.9x')
})

test('cached catalogs reject incomplete entries and normalize legacy output reservations', () => {
  const directory = mkdtempSync(join(tmpdir(), 'codearts-catalog-budget-'))
  const path = join(directory, 'catalog.json')
  try {
    const incomplete: unknown[] = [
      { id: base.id },
      { ...base, name: '' },
      { ...base, id: ' m1 ' },
      { ...base, ratio: { value: '1x' } },
      { ...base, description: ['not a string'] },
      { ...base, allowOff: 'false' },
      { ...base, context: undefined },
      { ...base, context: '65536' },
      { ...base, id: FALLBACK_MODELS[0].id, context: 0 },
      { ...base, maxOutput: undefined },
      { ...base, maxOutput: -1 },
      { ...base, supportsImages: undefined },
      { ...base, strengths: undefined },
    ]
    for (const entry of incomplete) {
      writeFileSync(path, JSON.stringify({ models: [entry] }))
      const catalog = new Catalog()
      const previous = catalog.models()
      assert.equal(catalog.loadPersisted(path), false, JSON.stringify(entry))
      assert.equal(catalog.models(), previous)
    }
    const legacy = { ...base, context: 1048576, maxOutput: 65536, busyLevel: 'congested', promotion: { raw: 'retained' } }
    for (const document of [
      { models: [base, base] },
      { version: 9, models: [base] },
      { version: 1, source: 'fallback', models: [base] },
    ]) {
      writeFileSync(path, JSON.stringify(document))
      assert.equal(new Catalog().loadPersisted(path), false)
    }
    writeFileSync(path, JSON.stringify({ models: [legacy] }))
    const catalog = new Catalog()
    assert.equal(catalog.loadPersisted(path), true)
    assert.equal(catalog.find(base.id)?.maxOutput, 32768)
    assert.equal(catalog.find(base.id)?.context, legacy.context)
    assert.deepEqual(catalog.find(base.id)?.promotion, legacy.promotion)
    assert.ok(!Object.hasOwn(catalog.find(base.id)!, 'busyLevel'))

    writeFileSync(path, JSON.stringify({ models: [{ ...legacy, context: 32768 }] }))
    assert.equal(catalog.loadPersisted(path), true)
    assert.equal(catalog.find(base.id)?.maxOutput, 8192, 'cache restore applies the same quarter-window budget')
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test('malformed neighbors cannot discard a valid model and duplicate IDs stay unique', async () => {
  const calls: unknown[] = []
  const result = await discoverModels({
    async getJson(path: string) { return path === TENANT_SETTINGS_PATH ? { third_party_model_enabled: false } : { builtinModels: [null, { model_id: 42 }, upstream, { ...upstream, model_name: 'latest name' }] } },
    async postJson(_path: string, body: unknown) { calls.push(body); return { variants: {} } },
  })
  assert.equal(result.source, 'gateway')
  assert.deepEqual(result.models.map(model => [model.id, model.name]), [['m1', 'latest name']])
  assert.deepEqual(calls, [{ model_names: ['m1'] }])
})

test('thinking metadata is normalized before it reaches consumers', async () => {
  const result = await discoverModels(client({ variants: { m1: { strengths: ['high', null, 2, '', 'high', 'max', '<script>'], default_strength: 'unavailable' } } }))
  assert.deepEqual(result.models[0].strengths, ['high', 'max'])
  assert.equal(result.models[0].defaultStrength, undefined)
})
