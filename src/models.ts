/**
 * Model catalog discovery.
 *
 * The gateway publishes two rosters that have to be merged:
 *
 *   1. `GET  /v1/model/builtin`          — id, name, context window, output
 *                                          cap, image support, credit ratio
 *   2. `POST /v1/model/thinking-variants` — the thinking levels each model
 *                                          accepts, and its default
 *
 * The merged result feeds three consumers: the adapter's catalog, the
 * settings page's model table, and the diagnostics view. Discovered fresh on
 * each refresh, because the upstream adds models and changes multipliers
 * without notice; the fallback table exists only for the case where the
 * gateway is unreachable on a first start.
 */

import { MODEL_BUSY_PATH, MODELS_PATH, THINKING_VARIANTS_PATH } from './gateway.js'
import { errorMessage } from './errors.js'
import { batchModelIds, parseBusyLevels, type BusyLevel } from './busy.js'
import { parseWorkBuddyPromos, promosByModel } from './promo.js'

/**
 * How much of a model's output cap is reported to the Host.
 *
 * The gateway advertises 65536 for every model. The Host's compaction
 * reserves `maxTokens` out of the context window and subtracts a headroom
 * allowance on top, so reporting 65536 leaves a 202752-token model with only
 * about 71k of usable conversation — switching to it then fails with
 * `compaction still above threshold`. 32768 is roughly 24k Chinese
 * characters, ample for one reply, and hands the rest back to the context.
 */
const MAX_OUTPUT_CAP = 32768

/**
 * @typedef {object} ModelInfo
 * @property {string} id gateway model id.
 * @property {string} name display name.
 * @property {number} context context window in tokens.
 * @property {number} maxOutput output cap reported to the Host.
 * @property {string} [ratio] credit multiplier text, for display only.
 * @property {boolean} supportsImages whether the model accepts images.
 * @property {string[]} strengths accepted thinking levels; empty when none.
 * @property {string} [defaultStrength] the upstream default level.
 * @property {string} [description] one-line description.
 * @property {BusyLevel} [busyLevel] current upstream congestion; never persisted.
 * @property {import('./promo.js').ModelPromoCandidate[]} promoCandidates upstream promotion and tier entries for this model.
 */

/**
 * The fallback roster, used only when the gateway cannot be reached.
 *
 * These are the models observed on a live account; they carry no thinking
 * metadata, so a fallback model offers no level selection at all. A working
 * credential always replaces this table with the live one.
 * @type {ModelInfo[]}
 */
export const FALLBACK_MODELS = [
  { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', context: 1048576, maxOutput: 32768, ratio: '0.18x', supportsImages: true, strengths: [] },
  { id: 'deepseek-v4.1-flash-1017', name: 'DeepSeek-V4.1-Flash-1017', context: 1048576, maxOutput: 32768, ratio: '0.18x', supportsImages: true, strengths: [] },
  { id: 'glm-5.3', name: 'GLM-5.3', context: 1048576, maxOutput: 32768, ratio: '0.79x', supportsImages: false, strengths: [] },
  { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash', context: 1048576, maxOutput: 32768, ratio: '0.08x', supportsImages: true, strengths: [] },
  { id: 'GLM-5.2', name: 'GLM-5.2', context: 202752, maxOutput: 32768, ratio: '0.7x', supportsImages: false, strengths: ['high', 'max'], defaultStrength: 'high' },
  { id: 'glm-5.2-sft-harmony', name: 'GLM-5.2-ArkTS-SPARK', context: 202752, maxOutput: 32768, ratio: '0.7x', supportsImages: false, strengths: ['high', 'max'], defaultStrength: 'high' },
  { id: 'kimi-k3', name: 'Kimi-K3', context: 1048576, maxOutput: 32768, ratio: '2.38x', supportsImages: true, strengths: [] },
  { id: 'kimi-k3.1-pro', name: 'Kimi-K3.1-Pro', context: 1048576, maxOutput: 32768, ratio: '1.63x', supportsImages: true, strengths: [] },
  { id: 'openpangu-2.0-pro', name: 'OpenPangu-2.0-Pro', context: 524288, maxOutput: 32768, ratio: '0.7x', supportsImages: false, strengths: [] },
  { id: 'openpangu-2.0-flash', name: 'OpenPangu-2.0-Flash', context: 524288, maxOutput: 32768, ratio: '0.32x', supportsImages: false, strengths: [] },
  { id: 'speed', name: '智速模式', context: 1048576, maxOutput: 32768, ratio: '0.18x', supportsImages: false, strengths: [] },
]

/**
 * Clamp an advertised output cap to what the Host should reserve.
 * @param {number|undefined} fromGateway advertised value.
 * @param {number|undefined} fallback value to use when the gateway omits one.
 * @returns {number} the reported cap.
 */
function clampMaxOutput(fromGateway, fallback) {
  const base = fromGateway && fromGateway > 0 ? fromGateway : (fallback ?? MAX_OUTPUT_CAP)
  return Math.min(base, MAX_OUTPUT_CAP)
}

/**
 * Read and merge the live catalog.
 *
 * The thinking roster is optional: when that call fails the models still
 * load and the catalog keeps previously known levels. Failing the whole
 * refresh because a secondary endpoint is down would hide every model.
 *
 * @param {import('./gateway.js').MadaoClient} client an authenticated client.
 * @returns {Promise<{models: ModelInfo[], source: 'gateway'|'fallback', error?: string, capabilitiesComplete?: boolean}>} the catalog.
 */
export async function discoverModels(client) {
  try {
    const raw = await client.getJson(MODELS_PATH)
    const payload = raw?.data ?? raw
    const list = raw?.builtinModels ?? raw?.data?.builtinModels ?? []
    if (!Array.isArray(list) || list.length === 0) {
      return { models: FALLBACK_MODELS, source: 'fallback', error: '网关返回了空模型清单' }
    }

    let variants = {}
    let capabilitiesComplete = false
    let busyLevels = new Map()
    let busyError
    const [variantResult, busyResult] = await Promise.allSettled([
      client.postJson(THINKING_VARIANTS_PATH, {
        model_names: list.map((model) => model.model_id).filter(Boolean),
      }),
      fetchBusyLevels(client, list.map((model) => model?.model_id).filter(Boolean)),
    ])
    if (variantResult.status === 'fulfilled') {
      const reply = variantResult.value
      const roster = reply?.variants ?? reply?.data?.variants
      if ((reply?.code === undefined || Number(reply.code) === 0) && roster && typeof roster === 'object' && !Array.isArray(roster)) {
        variants = roster
        capabilitiesComplete = true
      }
    }
    if (busyResult.status === 'fulfilled') busyLevels = busyResult.value
    else busyError = describeBusyProbeFailure(busyResult.reason)

    const promoCandidates = parseWorkBuddyPromos(
      payload?.modelPromotions ?? raw?.modelPromotions,
      payload?.modelTiers ?? raw?.modelTiers,
    )
    const promoMap = promosByModel(promoCandidates)
    const models = list
      .filter((model) => model?.model_id && model.enable !== false)
      .map((model) => {
        const variant = variants[model.model_id]
        const fallback = FALLBACK_MODELS.find((entry) => entry.id === model.model_id)
        return {
          id: model.model_id,
          name: model.model_name || model.model_id,
          context: model.context_window ?? fallback?.context ?? 0,
          maxOutput: clampMaxOutput(model.max_tokens, fallback?.maxOutput),
          ratio: model.credit?.[0]?.ratio_display,
          supportsImages: model.supports_images === true,
          strengths: Array.isArray(variant?.strengths) ? variant.strengths : [],
          defaultStrength: variant?.default_strength || undefined,
          description: model.model_desc,
          time_slots: model.time_slots,
          promotion: model.promotion ?? model.promo ?? model.promotion_text ?? model.promo_text,
          limitedTimeHalfPrice: model.limited_time_half_price === true || model.limitedTimeHalfPrice === true,
          promoCandidates: promoMap.get(model.model_id) ?? [],
          busyLevel: busyLevels.get(model.model_id) ?? 'unknown',
        }
      })

    return { models, source: 'gateway', busyError, capabilitiesComplete }
  } catch (error) {
    return {
      models: FALLBACK_MODELS,
      source: 'fallback',
      error: errorMessage(error),
    }
  }
}

/** Keep the optional busy probe's failure visible without exposing response bodies. */
function describeBusyProbeFailure(error) {
  const status = error && typeof error === 'object' ? error.status : undefined
  const code = error && typeof error === 'object' ? error.code : undefined
  if (Number.isInteger(status)) return `HTTP ${status}${code === undefined ? '' : ` (${String(code).slice(0, 40)})`}`
  if (code !== undefined && code !== null) return `响应码 ${String(code).slice(0, 40)}`
  if (error && typeof error === 'object' && error.name === 'TimeoutError') return '请求超时'
  return '连接失败或响应异常'
}

/**
 * Read the live load probe without letting an optional endpoint hold catalog
 * discovery indefinitely. Failed, missing, or unrecognized answers stay
 * `unknown` at the model level.
 */
export async function fetchBusyLevels(client, modelIds: string[]): Promise<Map<string, BusyLevel>> {
  const levels = new Map<string, BusyLevel>()
  for (const batch of batchModelIds(modelIds)) {
    const options = typeof AbortSignal.timeout === 'function'
      ? { signal: AbortSignal.timeout(5000) }
      : {}
    const reply = await client.postJson(MODEL_BUSY_PATH, { models: batch }, options)
    if (reply?.code !== undefined && Number(reply.code) !== 0) {
      throw Object.assign(new Error('模型繁忙度探测失败'), { code: reply.code })
    }
    for (const [id, level] of parseBusyLevels(reply?.data ?? reply?.models ?? reply)) {
      levels.set(id, level)
    }
  }
  return levels
}

/**
 * Merge discovered metadata over the fallback table.
 *
 * Used when a refresh fails after a successful one: the previous live
 * catalog stays in service rather than being replaced by the stale static
 * table.
 * @param {ModelInfo[]} previous the catalog currently in use.
 * @param {ModelInfo[]} discovered the newest discovery result.
 * @returns {ModelInfo[]} the catalog to keep.
 */
export function preferLive(previous, discovered) {
  return discovered.length > 0 ? discovered : previous
}

export type CatalogDiffModel = {
  id: string
  name?: string
  ratio?: string
  context?: number
  maxOutput?: number
  supportsImages?: boolean
  strengths?: readonly string[]
  defaultStrength?: string
  allowOff?: boolean
}
export type CatalogDiffValue = string | number | boolean | string[] | null
export type CatalogDiffField = { field: string; before: CatalogDiffValue; after: CatalogDiffValue }
export type CatalogChanges = {
  added: Array<{ id: string; name: string }>
  removed: Array<{ id: string; name: string }>
  changed: Array<{ id: string; name: string; fields: CatalogDiffField[] }>
  hasChanges: boolean
}

function comparableModel(model: CatalogDiffModel): Record<string, CatalogDiffValue> {
  const ratio = typeof model.ratio === 'string' ? model.ratio.trim() : ''
  const match = /^(\d+(?:\.\d+)?)\s*[x×]$/i.exec(ratio)
  const positive = (value: number | undefined) => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
  return {
    name: model.name || model.id,
    ratio: match ? `${Number(match[1])}x` : ratio || null,
    context: positive(model.context),
    maxOutput: positive(model.maxOutput),
    supportsImages: model.supportsImages === true,
    strengths: [...new Set((model.strengths ?? []).filter(value => typeof value === 'string'))].sort(),
    defaultStrength: model.defaultStrength || null,
    allowOff: model.allowOff !== false,
  }
}

/**
 * Compare stable catalog metadata without mutating either input. Call only
 * after a successful, complete live discovery; cache/fallback/partial results
 * cannot establish removals. Busy levels and transient promotions are ignored.
 * Selection and overrides deliberately do not enter this function.
 */
export function diffModels(previous: readonly CatalogDiffModel[], current: readonly CatalogDiffModel[]): CatalogChanges {
  const index = (models: readonly CatalogDiffModel[]) => new Map(models.filter(model => model && typeof model.id === 'string' && model.id !== '').map(model => [model.id, model]))
  const before = index(previous), after = index(current)
  const identity = (model: CatalogDiffModel) => ({ id: model.id, name: model.name || model.id })
  const added = [...after.values()].filter(model => !before.has(model.id)).map(identity)
  const removed = [...before.values()].filter(model => !after.has(model.id)).map(identity)
  const changed: CatalogChanges['changed'] = []
  for (const model of after.values()) {
    const old = before.get(model.id)
    if (!old) continue
    const left = comparableModel(old), right = comparableModel(model)
    const fields = Object.keys(right).filter(field => JSON.stringify(left[field]) !== JSON.stringify(right[field])).map(field => ({ field, before: left[field], after: right[field] }))
    if (fields.length) changed.push({ ...identity(model), fields })
  }
  return { added, removed, changed, hasChanges: added.length > 0 || removed.length > 0 || changed.length > 0 }
}
