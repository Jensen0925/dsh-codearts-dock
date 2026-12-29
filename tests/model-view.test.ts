import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import { Catalog } from '../src/catalog.js'
import { createModelReader } from '../src/model-view.js'
import { parseWorkBuddyPromos } from '../src/promo.js'

afterEach(() => vi.restoreAllMocks())

function fixture() {
  const catalog = new Catalog()
  catalog.current = [{ id: 'alpha', name: 'Alpha', supportsImages: false, strengths: [], context: 262144, maxOutput: 8192 }]
  const deps = {
    catalog, settings: { modelSelectionScope: null, modelSelectionScopes: {}, enabledModelIds: null, modelOverrides: {} },
    credentials: { source: 'env' as const, accountId: undefined },
    profileModels: { managed: true, reload: vi.fn() },
    ctx: { emit: vi.fn() }, baselineAdopted: false, baselinePending: false, catalogLoading: false, selectionIncomplete: false,
  }
  const effective = vi.spyOn(catalog, 'effective')
  return { deps, catalog, effective, read: createModelReader(deps) }
}

test('conditional polls recheck settings without rebuilding unchanged editor rows, even after a summary read', () => {
  const { read, deps, effective, catalog } = fixture()
  const first = read()
  const card = read('summary')
  assert.equal(JSON.parse(card.body!).counts.compatible, 1)
  effective.mockClear()
  assert.equal(read('summary').tag, card.tag)
  assert.deepEqual(read(null, first.tag), { tag: first.tag, body: null })
  assert.equal(effective.mock.calls.length, 0)
  assert.equal(deps.profileModels.reload.mock.calls.length, 4)
  // No client validator means a full body, including for a second window.
  assert.deepEqual(read(), first)
  deps.catalogLoading = true
  const loading = read(null, first.tag)
  assert.equal(JSON.parse(loading.body!).loading, true)
  deps.profileModels.reload.mockImplementationOnce(() => catalog.configure({ enabledIds: [] }))
  const changed = read(null, loading.tag)
  assert.deepEqual(JSON.parse(changed.body!).enabledIds, [])
  assert.equal(JSON.parse(read('summary').body!).counts.compatible, 0)
  catalog.current = [{ ...catalog.current[0], name: 'Renamed' }]
  assert.equal(JSON.parse(read(null, changed.tag).body!).models[0].name, 'Renamed')
})

test('sub-minute promotions expire at the exact boundary and a backward clock invalidates the validator', () => {
  const { read, catalog, effective } = fixture()
  const start = Date.parse('2026-12-29T00:00:10.000Z')
  const now = vi.spyOn(Date, 'now').mockReturnValue(start - 2)
  catalog.current[0].promoCandidates = parseWorkBuddyPromos([{
    modelIds: ['alpha'], badge: { label: '优惠' },
    schedule: { validFrom: new Date(start).toISOString(), validUntil: new Date(start + 1500).toISOString() },
  }], [])
  const first = read()
  assert.equal(JSON.parse(first.body!).models[0].promo, null)
  now.mockReturnValue(start - 1)
  assert.equal(read(null, first.tag).body, null)
  assert.equal(effective.mock.calls.length, 1)
  now.mockReturnValue(start)
  const active = read(null, first.tag)
  assert.equal(JSON.parse(active.body!).models[0].promo.label, '优惠')
  now.mockReturnValue(start + 1500)
  const expired = read(null, active.tag)
  assert.equal(expired.tag, first.tag)
  now.mockReturnValue(start + 1)
  assert.equal(read(null, expired.tag).tag, active.tag)
})

test.each(['builtin', 'daily'])('%s schedules are re-evaluated on minute changes', source => {
  const { read, catalog } = fixture()
  const start = Date.parse('2026-12-29T16:00:00Z')
  const now = vi.spyOn(Date, 'now').mockReturnValue(start - 1)
  const model = catalog.current[0]
  if (source === 'builtin') {
    model.time_slots = { off_peak: { timezone: 'Asia/Shanghai', schedule: '0 0 * * *', timeunit: 'hour', duration: 1 } }
  } else {
    model.promoCandidates = parseWorkBuddyPromos([{
      modelIds: ['alpha'], badge: { label: '优惠' },
      schedule: { timezone: 'Asia/Shanghai', daily: [{ start: '00:00', end: '01:00' }] },
    }], [])
  }
  const first = read()
  now.mockReturnValue(start)
  const active = read(null, first.tag)
  assert.notEqual(active.tag, first.tag)
  assert.ok(JSON.parse(active.body!).models[0].promo)
})
