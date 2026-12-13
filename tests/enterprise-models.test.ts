/** Enterprise catalogs use the real tenant switch and complete paginated rosters. */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { Catalog } from '../src/catalog.ts'
import { discoverModels, verifyModelCatalog } from '../src/models.ts'
import { GatewayError, MODELS_PATH, TENANT_SETTINGS_PATH, THIRD_PARTY_MODELS_PATH, THINKING_VARIANTS_PATH } from '../src/gateway.ts'

const builtin = { model_id: 'builtin', model_name: 'Builtin', context_window: 131072, max_tokens: 8192 }
const enterprise = { id: 'database-record-id', service_name: 'Enterprise Model', model_parameters: {
  model_id: 'enterprise-route', context_window: 262144, max_tokens: 16384, supports_images: true,
} }
const unsupportedPlan = () => new GatewayError('当前套餐不支持该功能,请升级套餐', { status: 403, code: 'TM.00001035' })
type Fixture = { builtin?: unknown[]; settings?: unknown; pages?: unknown[]; thinking?: unknown }
function client(fixture: Fixture = {}) {
  const calls: Array<{ path: string; body?: unknown }> = []
  return {
    calls,
    async getJson(path: string) {
      calls.push({ path })
      if (path === MODELS_PATH) return { data: { builtinModels: fixture.builtin ?? [builtin] } }
      if (path === TENANT_SETTINGS_PATH) {
        if (fixture.settings instanceof Error) throw fixture.settings
        return fixture.settings ?? { data: { third_party_model_enabled: true } }
      }
      const url = new URL(path, 'https://test.invalid')
      assert.equal(url.pathname, THIRD_PARTY_MODELS_PATH)
      assert.equal(url.searchParams.get('page_size'), '100')
      const page = Number(url.searchParams.get('page_num'))
      const payload = (fixture.pages ?? [{ list: [enterprise], total: 1 }])[page - 1]
      assert.notEqual(payload, undefined, `unexpected page ${page}`)
      if (payload instanceof Error) throw payload
      return payload
    },
    async postJson(path: string, body: unknown) {
      calls.push({ path, body })
      assert.equal(path, THINKING_VARIANTS_PATH)
      return fixture.thinking ?? { variants: {} }
    },
  }
}

test('enterprise-only accounts discover nested budgets and use the gateway route ID', async () => {
  const fixture = client({ builtin: [], thinking: { variants: { 'enterprise-route': { strengths: ['high'], default_strength: 'high' } } } })
  const result = await discoverModels(fixture)
  assert.equal(result.source, 'gateway')
  assert.equal(result.error, undefined)
  assert.equal(result.capabilitiesComplete, true)
  assert.deepEqual(result.models.map(model => ({ id: model.id, name: model.name, context: model.context, output: model.maxOutput,
    images: model.supportsImages, strengths: model.strengths })), [{ id: 'enterprise-route', name: 'Enterprise Model',
    context: 262144, output: 16384, images: true, strengths: ['high'] }])
  assert.deepEqual(fixture.calls.at(-1)?.body, { model_names: ['enterprise-route'] })
})

test('a disabled tenant switch suppresses enterprise requests', async () => {
  const fixture = client({ settings: { third_party_model_enabled: false } })
  const result = await discoverModels(fixture)
  assert.deepEqual(result.models.map(model => model.id), ['builtin'])
  assert.ok(!fixture.calls.some(call => call.path.startsWith(THIRD_PARTY_MODELS_PATH)))
})

test.each([
  { code: 'TM.00001035' },
  { code: 'OTHER_CODE', providerCode: 'TM.00001035' },
])('unsupported tenant plans retain the live builtin roster and thinking metadata (%j)', async details => {
  const fixture = client({
    builtin: [{ ...builtin, model_name: 'Live builtin', context_window: 262144 }],
    settings: new GatewayError('当前套餐不支持该功能,请升级套餐', { status: 403, ...details }),
    thinking: { variants: { builtin: { strengths: ['high'], default_strength: 'high' } } },
  })
  const result = await discoverModels(fixture)
  assert.equal(result.source, 'gateway')
  assert.equal(result.error, undefined)
  assert.equal(result.capabilitiesComplete, true)
  assert.deepEqual(result.models.map(model => ({ id: model.id, name: model.name, context: model.context,
    strengths: model.strengths, defaultStrength: model.defaultStrength })), [
    { id: 'builtin', name: 'Live builtin', context: 262144, strengths: ['high'], defaultStrength: 'high' },
  ])
  assert.ok(!fixture.calls.some(call => call.path.startsWith(THIRD_PARTY_MODELS_PATH)))
  assert.deepEqual(fixture.calls.at(-1), { path: THINKING_VARIANTS_PATH, body: { model_names: ['builtin'] } })
})

test('an unsupported tenant plan removes cached enterprise models while refreshing builtins', async () => {
  const catalog = new Catalog()
  await catalog.refresh(client())
  const fixture = client({ builtin: [{ ...builtin, model_name: 'Updated builtin' }], settings: unsupportedPlan() })
  const result = await catalog.refresh(fixture)
  assert.equal(result.source, 'gateway')
  assert.equal(result.error, undefined)
  assert.equal(result.changed, true)
  assert.equal(catalog.lastError, undefined)
  assert.deepEqual(catalog.models().map(model => [model.id, model.name]), [['builtin', 'Updated builtin']])
  assert.deepEqual(result.changes?.removed, [{ id: 'enterprise-route', name: 'Enterprise Model' }])
  assert.ok(!fixture.calls.some(call => call.path.startsWith(THIRD_PARTY_MODELS_PATH)))
})

test('all enterprise pages merge uniquely with builtin metadata taking precedence', async () => {
  const fixture = client({ pages: [
    { data: { list: [enterprise, { ...builtin, service_name: 'Enterprise collision' }], total: 4 } },
    { list: [null, { ...enterprise, service_name: 'Latest enterprise name' }], total: 4 },
  ] })
  const result = await discoverModels(fixture)
  assert.equal(result.source, 'gateway')
  assert.deepEqual(result.models.map(model => [model.id, model.name]), [['enterprise-route', 'Latest enterprise name'], ['builtin', 'Builtin']])
  assert.deepEqual(fixture.calls.at(-1)?.body, { model_names: ['enterprise-route', 'builtin'] })
  assert.equal(fixture.calls.filter(call => call.path.startsWith(THIRD_PARTY_MODELS_PATH)).length, 2)
})

test('enterprise aliases normalize without using database IDs as service routes', async () => {
  const variants = [
    { id: 'db', model_id: ' ', service_name: 'service-route', contextWindow: 131072, maxTokens: 4096, supportsImages: true },
    { model_alias: 'alias-route', model_parameters: { context_window: 131072, max_tokens: 8192 } },
    { model_parameters: { third_party_model: 'third-route', input_length: 65536, max_tokens: 65536 } },
    { modelId: 'camel-route', modelName: 'Camel', contextLength: 262144, maxOutputTokens: 8192 },
    { id: 'database-only', context_window: 131072 },
  ]
  const result = await discoverModels(client({ builtin: [], pages: [{ list: variants, total: variants.length }] }))
  assert.deepEqual(result.models.map(model => model.id), ['service-route', 'alias-route', 'third-route', 'camel-route'])
  assert.equal(result.models[0].supportsImages, true)
  assert.equal(result.models[2].maxOutput, 16384, 'output remains bounded by the real context window')
  assert.equal(result.models[3].name, 'Camel')
})

test.each(['flat', 'nested'])('enterprise %s output_context_window preserves the declared output limit', async shape => {
  const model = { model_id: 'enterprise-output-window', context_window: 262144, output_context_window: 4096 }
  const record = shape === 'nested' ? { model_parameters: model } : model
  const result = await discoverModels(client({ builtin: [], pages: [{ list: [record], total: 1 }] }))
  assert.equal(result.source, 'gateway')
  assert.equal(result.models.length, 1)
  assert.equal(result.models[0].context, 262144)
  assert.equal(result.models[0].maxOutput, 4096)
})

test('enterprise output windows preserve explicit token limits and nested metadata precedence', async () => {
  const result = await discoverModels(client({ builtin: [], pages: [{ list: [
    { model_id: 'flat', context_window: 262144, max_tokens: 8192, output_context_window: 4096 },
    { model_id: 'nested-window', context_window: 262144, max_tokens: 8192, model_parameters: { output_context_window: 4096 } },
    { model_parameters: { model_id: 'nested-tokens', context_window: 262144, max_tokens: 2048, output_context_window: 4096 } },
    { model_id: 'top-window', output_context_window: 4096, model_parameters: { context_window: 262144 } },
  ], total: 4 }] }))
  assert.equal(result.source, 'gateway')
  assert.deepEqual(result.models.map(model => [model.id, model.maxOutput]), [
    ['flat', 8192], ['nested-window', 4096], ['nested-tokens', 2048], ['top-window', 4096],
  ])
})

test('invalid nested token counts cannot hide valid alternate or top-level budgets', async () => {
  const list = [
    { model_id: 'nested', model_parameters: { context_window: -1, contextLength: 262144, max_tokens: 0, output_context_window: 2048 } },
    { model_id: 'top', context_length: 131072, max_output_tokens: 4096, model_parameters: { context_window: 'invalid', max_output_tokens: -1 } },
    { model_id: 'camel', contextLength: 524288, maxOutputTokens: 8192, model_parameters: { supportsImages: true } },
    { model_id: 'small', context_window: 32768, max_tokens: 1024, model_parameters: { context_window: 1, max_tokens: 0 } },
  ]
  const result = await discoverModels(client({ builtin: [], pages: [{ list, total: list.length }] }))
  assert.deepEqual(result.models.map(model => [model.id, model.context, model.maxOutput]), [
    ['nested', 262144, 2048], ['top', 131072, 4096], ['camel', 524288, 8192], ['small', 32768, 1024],
  ])
})

test.each([undefined, null, 0, -1, 1.5, '4096', '', false, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
  'invalid nested output window (%s) cannot mask a valid top-level output limit', async output => {
    const list = [
      { model_id: 'snake-tokens', max_tokens: 4096 },
      { model_id: 'camel-tokens', maxTokens: 4096 },
      { model_id: 'top-window', output_context_window: 4096 },
    ].map(model => ({ ...model, context_window: 262144, model_parameters: { output_context_window: output } }))
    const result = await discoverModels(client({ builtin: [], pages: [{ list, total: list.length }] }))
    assert.equal(result.source, 'gateway')
    assert.deepEqual(result.models.map(model => [model.id, model.maxOutput]), [
      ['snake-tokens', 4096], ['camel-tokens', 4096], ['top-window', 4096],
    ])
  },
)

test.each([
  { context: 262144, output: 65536, expected: 32768 },
  { context: 16384, output: 65536, expected: 4096 },
  { context: 262144, output: -1, expected: 32768 },
])('enterprise output window $output with context $context follows existing budget limits', async ({ context, output, expected }) => {
  const result = await discoverModels(client({ builtin: [], pages: [{ list: [{ model_parameters: {
    model_id: 'enterprise-output-window', context_window: context, output_context_window: output,
  } }], total: 1 }] }))
  assert.equal(result.source, 'gateway')
  assert.equal(result.models[0].maxOutput, expected)
})

test('disabled duplicate records stay disabled and unconfirmed budgets never become selectable', async () => {
  const result = await discoverModels(client({ builtin: [], pages: [{ list: [
    enterprise, { ...enterprise, enabled: false },
    { service_name: 'unknown-budget' }, { service_name: 'string-budget', context_window: '262144' },
    { ...builtin, enable: 0 },
  ], total: 5 }] }))
  assert.equal(result.source, 'fallback', 'only enabled records have invalid budgets')
  const disabled = await discoverModels(client({ builtin: [], pages: [{ list: [enterprise, { ...enterprise, enable: false }], total: 2 }] }))
  assert.equal(disabled.source, 'gateway')
  assert.deepEqual(disabled.models, [])
})

test.each([undefined, null, 0, -1, 1.5, '262144'])('enterprise routes sharing a builtin ID cannot borrow a missing or invalid context (%s)', async context => {
  const result = await discoverModels(client({ pages: [{ list: [
    { service_name: 'GLM-5.2', context_window: context },
    { model_parameters: { model_id: 'glm-5.3', context_window: context } },
  ], total: 2 }] }))
  assert.equal(result.source, 'gateway')
  assert.deepEqual(result.models.map(model => model.id), ['builtin'], 'valid neighbors remain available without fabricating enterprise budgets')
})

test('builtin budget recovery still wins when an enterprise route shares its ID', async () => {
  const result = await discoverModels(client({
    builtin: [{ model_id: 'GLM-5.2', model_name: 'Builtin GLM' }],
    pages: [{ list: [{ service_name: 'GLM-5.2', context_window: 131072 }], total: 1 }],
  }))
  assert.equal(result.source, 'gateway')
  assert.deepEqual(result.models.map(model => [model.id, model.name, model.context]), [['GLM-5.2', 'Builtin GLM', 202752]])
})

test('absent totals use page size and require a terminal page', async () => {
  const records = Array.from({ length: 100 }, (_, index) => ({ ...enterprise, model_parameters: { ...enterprise.model_parameters, model_id: `enterprise-${index}` } }))
  const fixture = client({ builtin: [], pages: [{ list: records }, { data: { list: [] } }] })
  const result = await discoverModels(fixture)
  assert.equal(result.source, 'gateway')
  assert.equal(result.models.length, 100)
  assert.equal(fixture.calls.filter(call => call.path.startsWith(THIRD_PARTY_MODELS_PATH)).length, 2)
})

test('failed, malformed or incomplete enterprise discovery retains the last full catalog', async () => {
  const failures: Fixture[] = [
    { settings: new Error('offline') },
    ...[401, 403, 500, 503].map(status => ({ settings: new GatewayError('permission or service failure', { status }) })),
    ...[400, 401, 429, 500].map(status => ({ settings: new GatewayError('plan code with another HTTP status', { status, code: 'TM.00001035' }) })),
    { settings: new GatewayError('another provider code', { status: 403, code: 'TM.00001035', providerCode: 'OTHER_CODE' }) },
    { settings: Object.assign(new Error('not a gateway error'), { status: 403, code: 'TM.00001035' }) },
    { settings: {} },
    { settings: { code: 403, data: { third_party_model_enabled: false } } },
    { settings: { success: false, data: { third_party_model_enabled: false } } },
    { settings: { data: { ok: false, third_party_model_enabled: false } } },
    { pages: [{ status: 'FAILED', list: [] }] },
    { pages: [unsupportedPlan()] },
    { pages: [{ error: 'permission denied', list: [] }] },
    { pages: [{ data: { status: 'PARTIAL_SUCCESS', list: [] } }] },
    { pages: [{ list: {} }] },
    { pages: [{ list: [enterprise], total: '1' }] },
    { pages: [{ list: [enterprise], total: 2 }, new Error('second page failed')] },
    { pages: [{ list: [enterprise], total: 2 }, { list: [], total: 2 }] },
    { pages: [{ list: [enterprise], total: 2 }, { list: [enterprise], total: 2 }] },
    { pages: [{ list: [enterprise], total: 2 }, { list: [{ ...enterprise, service_name: 'changed' }], total: 3 }] },
  ]
  for (const fixture of failures) {
    const catalog = new Catalog()
    await catalog.refresh(client())
    const before = structuredClone(catalog.models())
    const refreshedAt = catalog.refreshedAt
    const result = await catalog.refresh(client(fixture))
    assert.ok(result.error, JSON.stringify(fixture))
    assert.equal(result.changed, false)
    assert.equal(result.changes, undefined)
    assert.deepEqual(catalog.models(), before)
    assert.equal(catalog.refreshedAt, refreshedAt)
    assert.equal(catalog.lastChanges, null)
  }
})

test('catalog verification accepts an enterprise ID without fabricating its budget or using fallbacks', async () => {
  const fixture = client({ builtin: [], pages: [{ list: [{ service_name: 'enterprise-route' }], total: 1 }] })
  await verifyModelCatalog(fixture)
  assert.ok(!fixture.calls.some(call => call.path === THINKING_VARIANTS_PATH))
  for (const list of [[], [{}], [null], [{ id: 'database-only', context_window: 131072 }], [{ ...enterprise, enabled: false }]]) {
    await assert.rejects(verifyModelCatalog(client({ builtin: [], pages: [{ list, total: list.length }] })),
      (error: any) => error.code === 'catalog_empty_or_invalid')
  }
  await assert.rejects(verifyModelCatalog(client({ builtin: [builtin, { ...builtin, enable: false }], settings: { third_party_model_enabled: false } })),
    (error: any) => error.code === 'catalog_empty_or_invalid', 'a disabled duplicate cannot pass the builtin shortcut')
})

test.each([
  { label: 'empty', models: [] },
  { label: 'disabled', models: [{ ...builtin, enable: false }] },
])('an unsupported tenant plan cannot authorize an account with $label builtins', async ({ models }) => {
  const fixture = client({ builtin: models, settings: unsupportedPlan() })
  await assert.rejects(verifyModelCatalog(fixture), (error: any) => error.code === 'catalog_empty_or_invalid')
  assert.ok(!fixture.calls.some(call => call.path.startsWith(THIRD_PARTY_MODELS_PATH) || call.path === THINKING_VARIANTS_PATH))
})

test('tenant plan handling preserves cancellation while the settings request fails', async () => {
  const abort = new AbortController()
  const fixture = client({ builtin: [] })
  const getJson = fixture.getJson.bind(fixture)
  fixture.getJson = async path => {
    if (path === TENANT_SETTINGS_PATH) {
      abort.abort()
      throw unsupportedPlan()
    }
    return getJson(path)
  }
  await assert.rejects(verifyModelCatalog(fixture, { signal: abort.signal }), { name: 'AbortError' })
  assert.ok(!fixture.calls.some(call => call.path.startsWith(THIRD_PARTY_MODELS_PATH) || call.path === THINKING_VARIANTS_PATH))
})

test('verification propagates cancellation and never requests another page after abort', async () => {
  const abort = new AbortController()
  const fixture = client({ builtin: [], pages: [{ list: [enterprise], total: 2 }] })
  const getJson = fixture.getJson.bind(fixture)
  fixture.getJson = async path => {
    const result = await getJson(path)
    if (path.startsWith(THIRD_PARTY_MODELS_PATH)) abort.abort()
    return result
  }
  await assert.rejects(verifyModelCatalog(fixture, { signal: abort.signal }), { name: 'AbortError' })
  assert.equal(fixture.calls.filter(call => call.path.startsWith(THIRD_PARTY_MODELS_PATH)).length, 1)
})
