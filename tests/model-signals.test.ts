/** Model badges follow the real builtin metadata without a model-load probe. */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseWorkBuddyPromos, promosByModel, resolveModelPromo } from '../src/promo.ts'
import { discoverModels } from '../src/models.ts'
import { MODELS_PATH, TENANT_SETTINGS_PATH, THINKING_VARIANTS_PATH } from '../src/gateway.ts'
import { Catalog } from '../src/catalog.ts'

const check = (name: string, fn: () => void | Promise<void>) => test(name, fn)
const at = (value: string) => Date.parse(`2026-11-30T${value}+08:00`)
const offPeak = {
  timezone: 'Asia/Shanghai', schedule: '0 0 21 * * *', duration: 11, timeunit: 'hour',
  notice: { zh_cn: '错峰时段折扣优惠，积分消耗速度从0.18x降至0.12x（每晚21:00-次日7:59）', en_us: 'Off-peak discount: 0.18x to 0.12x' },
}
const liveModel = {
  id: 'deepseek-v4.1-flash-1017', description: '【限时体验】许愿式编程一键成真',
  time_slots: { off_peak: offPeak },
}

await check('promotion badges use the explicit upstream roster and daily schedule', () => {
  const inferredHints = { id: 'm1', description: '限时半价活动进行中', ratio: '0.5x', limited_time_half_price: true }
  assert.deepEqual(parseWorkBuddyPromos([inferredHints], []), [], 'model descriptions and prices do not declare a catalog badge')
  assert.equal(resolveModelPromo({}), undefined)

  const promoCandidates = parseWorkBuddyPromos([
    {
      modelIds: ['m1'],
      badge: { label: '错峰折扣', labelEn: 'Off-peak discount', shortLabel: '错峰' },
      schedule: { timezone: 'Asia/Shanghai', daily: [{ start: '21:00', end: '08:00' }] },
    },
  ], [
    { modelIds: ['m1'], badge: { label: '标准倍率', labelEn: 'Standard rate' } },
  ])
  assert.deepEqual(promoCandidates[0].daily, [{ start: '21:00', end: '08:00' }])
  const model = { promoCandidates }
  const active = resolveModelPromo(model, Date.parse('2026-11-29T14:00:00Z'))
  assert.equal(active?.label, '错峰折扣')
  assert.equal(active?.labelEn, 'Off-peak discount')
  assert.equal(active?.shortLabel, '错峰')
  assert.equal(resolveModelPromo(model, Date.parse('2026-11-29T23:30:00Z'))?.label, '错峰折扣', 'the daily window spans midnight')
  assert.equal(resolveModelPromo(model, Date.parse('2026-11-30T00:00:00Z'))?.label, '标准倍率', 'the tier resumes at the end of the daily window')
})

await check('literal builtin description tags work with absent or empty promotion candidates', () => {
  for (const label of ['限时体验', '限时特惠', '限时半价', '即将下线']) {
    const model = { description: `【${label}】上游模型说明` }
    assert.equal(resolveModelPromo(model)?.label, label)
    assert.equal(resolveModelPromo({ ...model, promoCandidates: [] })?.label, label)
    assert.equal(resolveModelPromo(model)?.source, 'description')
    assert.match(resolveModelPromo(model)!.tooltip.zh, /上游模型说明/)
  }
  assert.equal(resolveModelPromo({ description: '【限时体验】编程模型' })?.tone, 'info')
  assert.equal(resolveModelPromo({ description: '【限时特惠】编程模型' })?.tone, 'success')
})

await check('model ids, cheap ratios and narrative mentions do not manufacture promotions', () => {
  for (const model of [
    { id: 'other-cheap-model', ratio: '0.07x' },
    { id: 'openpangu-2.1-pro', ratio: '0.7x' },
    { id: 'openpangu-2.1-pro' },
    { id: 'speed' },
    { description: '可能参与限时体验，也可能有特惠' },
    { description: { label: '【限时体验】' } },
    { limitedTimeHalfPrice: true },
    {},
  ]) assert.equal(resolveModelPromo(model), undefined)
})

await check('the original OpenPangu offer is scoped to its known model and displayed rate', () => {
  const model = { id: 'openpangu-2.1-pro', ratio: '0.07x' }
  assert.equal(resolveModelPromo(model)?.label, '限时特惠')
  assert.equal(resolveModelPromo(model)?.source, 'compatibility')
  assert.equal(resolveModelPromo({ ...model, description: '【即将下线】模型' })?.label, '即将下线')
})

await check('builtin off-peak notices switch at the upstream daily window boundaries', () => {
  for (const [time, label] of [
    ['20:59:59', '夜间特惠'], ['21:00:00', '错峰折扣'],
    ['23:59:59', '错峰折扣'], ['00:00:00', '错峰折扣'],
    ['07:59:59', '错峰折扣'], ['08:00:00', '夜间特惠'],
  ]) assert.equal(resolveModelPromo(liveModel, at(time))?.label, label, time)
  const active = resolveModelPromo(liveModel, at('21:00:00'))!
  assert.equal(active.source, 'time_slot')
  assert.equal(active.tone, 'success')
  assert.match(active.tooltip.zh, /0.18x降至0.12x/)
  assert.match(active.tooltip.zh, /21:00–08:00.*Asia\/Shanghai/)
  assert.equal(resolveModelPromo(liveModel, at('12:00:00'))?.tone, 'info')
})

await check('builtin schedules use the declared timezone and accept daily minute durations', () => {
  const utc = { time_slots: { off_peak: { ...offPeak, timezone: 'UTC' } } }
  assert.equal(resolveModelPromo(utc, at('21:00:00'))?.label, '夜间特惠')
  assert.equal(resolveModelPromo(utc, at('05:00:00'))?.label, '错峰折扣')
  const minutes = { time_slots: { off_peak: { ...offPeak, schedule: '30 9 * * *', duration: 90, timeunit: 'minute' } } }
  assert.equal(resolveModelPromo(minutes, at('09:30:00'))?.label, '错峰折扣')
  assert.equal(resolveModelPromo(minutes, at('10:59:59'))?.label, '错峰折扣')
  assert.notEqual(resolveModelPromo(minutes, at('11:00:00'))?.label, '错峰折扣')
  const allDay = { time_slots: { off_peak: { ...offPeak, duration: 24 } } }
  assert.equal(resolveModelPromo(allDay, at('12:00:00'))?.label, '错峰折扣')
  assert.match(resolveModelPromo(allDay, at('12:00:00'))!.tooltip.zh, /00:00–24:00/)
})

await check('malformed or unsupported builtin schedules never claim a night discount', () => {
  for (const patch of [
    { schedule: '' }, { schedule: '0 0 21 * * 1' }, { schedule: '0 0 */2 * * *' },
    { schedule: '0 60 21 * * *' }, { schedule: '0 0 24 * * *' },
    { schedule: '1 0 21 * * *' }, { schedule: '0 0 21 * * * *' },
    { timezone: '' }, { timezone: 'invalid/timezone' }, { timezone: undefined },
    { duration: 0 }, { duration: -1 }, { duration: 25 }, { duration: Infinity },
    { duration: '11junk' }, { timeunit: 'week' }, { duration: undefined },
  ]) {
    const model = { time_slots: { off_peak: { ...offPeak, ...patch } } }
    assert.equal(resolveModelPromo(model, at('22:00:00')), undefined, JSON.stringify(patch))
    assert.equal(resolveModelPromo({ ...model, description: '【限时体验】模型' }, at('22:00:00'))?.label, '限时体验')
  }
})

await check('explicit activity state remains authoritative over builtin tags and time slots', () => {
  const promoCandidates = parseWorkBuddyPromos([{
    modelIds: [liveModel.id], badge: { label: '上游专属活动' },
    schedule: { validUntil: '2026-12-01T00:00:00Z' },
  }], [])
  assert.equal(resolveModelPromo({ ...liveModel, promoCandidates }, at('22:00:00'))?.label, '上游专属活动')
  assert.equal(resolveModelPromo({ ...liveModel, promoCandidates }, Date.parse('2026-12-02T00:00:00Z')), undefined)
})

await check('discovery restores builtin tags and reads tenant settings before thinking variants', async () => {
  const calls: string[] = []
  const result = await discoverModels({
    async getJson(path: string) {
      calls.push(path)
      if (path === TENANT_SETTINGS_PATH) return { third_party_model_enabled: false }
      assert.equal(path, MODELS_PATH)
      return { builtinModels: [
        { model_id: 'glm-5.3', model_name: 'GLM-5.3', model_desc: '【限时体验】面向复杂编程与长程任务' },
        { model_id: liveModel.id, model_desc: liveModel.description, time_slots: liveModel.time_slots },
      ] }
    },
    async postJson(path: string) { calls.push(path); assert.equal(path, THINKING_VARIANTS_PATH); return { variants: {} } },
  })
  assert.equal(result.source, 'gateway')
  assert.deepEqual(calls, [MODELS_PATH, TENANT_SETTINGS_PATH, THINKING_VARIANTS_PATH])
  assert.equal(resolveModelPromo(result.models[0])?.label, '限时体验')
  assert.equal(resolveModelPromo(result.models[1], at('22:00:00'))?.label, '错峰折扣')
  assert.ok(!('busyLevel' in result.models[0]))
  assert.ok(!('busyError' in result))
})

await check('old cached catalogs restore raw promotion metadata while dropping stale load levels', () => {
  const directory = mkdtempSync(join(tmpdir(), 'dca-model-signals-'))
  const path = join(directory, 'catalog.json')
  try {
    const model = {
      ...liveModel, name: 'DeepSeek', context: 1024, maxOutput: 256,
      supportsImages: false, strengths: [], busyLevel: 'congested',
    }
    writeFileSync(path, JSON.stringify({ models: [model] }))
    const restored = new Catalog()
    assert.equal(restored.loadPersisted(path), true)
    assert.ok(!('busyLevel' in restored.current[0]))
    assert.equal(resolveModelPromo(restored.current[0], at('22:00:00'))?.label, '错峰折扣')
    restored.persist(path)
    assert.ok(!('busyLevel' in JSON.parse(readFileSync(path, 'utf8')).models[0]))
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test('a malformed cached promotion cannot break other badges or appear outside its own roster', () => {
  const [candidate, fallback] = parseWorkBuddyPromos([{
    modelIds: ['m1'], badge: { label: '时段优惠' },
    schedule: { timezone: 'Asia/Shanghai', daily: [{ start: '21:00', end: '24:00' }] },
  }], [{ modelIds: ['m1'], badge: { label: '普通倍率' } }])
  for (const invalid of [null, { ...candidate, daily: null }, { ...candidate, daily: [{}, null] },
    { ...candidate, dailyDeclared: false }, { ...candidate, daily: [{ start: '09:00', end: '09:00' }] },
    { ...candidate, daily: [...candidate.daily!, null] }, { ...candidate, daily: [{ start: 'x', end: 'x' }] },
    { ...candidate, modelIds: ['m2'] }, { ...candidate, label: {} }]) {
    const promoCandidates = [invalid, fallback] as typeof candidate[]
    assert.equal(resolveModelPromo({ id: 'm1', promoCandidates }, at('21:00:00'))?.label, '普通倍率')
  }
  assert.equal(resolveModelPromo({ id: 'openpangu-2.1-pro', ratio: 7 as any }), undefined)
})

test('an invalid promotion schedule cannot turn a timed offer into an all-day badge', () => {
  const daily = { timezone: 'Asia/Shanghai', daily: [{ start: '21:00', end: '24:00' }] }
  const resolve = (schedule: unknown, time = '21:00:00') => resolveModelPromo({
    promoCandidates: parseWorkBuddyPromos([{ modelIds: ['m1'], badge: { label: '时段优惠' }, schedule }], []),
  }, at(time))
  for (const schedule of ['bad', [], { validFrom: 5 }, { validUntil: [] },
    { ...daily, daily: [{ start: '09:00', end: '09:00' }] },
    { ...daily, daily: [{ start: '24:00', end: '24:00' }] }]) {
    assert.equal(resolve(schedule), undefined)
  }
  assert.equal(resolve(daily)?.label, '时段优惠')
  assert.equal(resolve(daily, '00:00:00'), undefined)
})

test('shared offers keep only the matching membership on each row and preserve the original roster', () => {
  const ids = Array.from({ length: 1000 }, (_, index) => 'model-' + index)
  const offers = parseWorkBuddyPromos([{ modelIds: ids, badge: { label: '限时体验' } }], [])
  const index = promosByModel(offers)
  assert.equal(index.size, ids.length)
  for (const id of ids) {
    const promoCandidates = index.get(id)!
    assert.deepEqual(promoCandidates[0].modelIds, [id])
    assert.equal(resolveModelPromo({ id, promoCandidates })?.label, '限时体验')
    assert.equal(resolveModelPromo({ id: 'unrelated', promoCandidates }), undefined)
  }
  assert.deepEqual(offers[0].modelIds, ids)
})
