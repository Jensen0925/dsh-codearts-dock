/**
 * Model catalog discovery.
 *
 * The gateway publishes model and capability rosters that have to be merged:
 *
 *   1. `GET  /v1/model/builtin`          — id, name, context window, output
 *                                          cap, image support, credit ratio
 *   2. `GET  /v1/llm/tenant/settings`    — whether enterprise models are enabled
 *   3. `GET  /v1/third-party-model/model/list` — paginated enterprise models
 *   4. `POST /v1/model/thinking-variants` — the thinking levels each model
 *                                          accepts, and its default
 *
 * The merged result feeds three consumers: the adapter's catalog, the
 * settings page's model table, and the diagnostics view. Discovered fresh on
 * each refresh, because the upstream adds models and changes multipliers
 * without notice; the fallback table exists only for the case where the
 * gateway is unreachable on a first start.
 */

import { GatewayError, MODELS_PATH, TENANT_SETTINGS_PATH, THIRD_PARTY_MODELS_PATH, THINKING_VARIANTS_PATH } from './gateway.js'
import { MAX_MODEL_ID_LENGTH, MAX_MODEL_SELECTIONS, validModelId } from './model-ids.js'
import { errorMessage } from './errors.js'
import { isNegativeFlag, readBusinessFailure } from './provider-errors.js'
import { normalizeEffort, reasoningLevels } from './reasoning.js'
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

/** Untrusted upstream and persisted budgets must be positive safe integers. */
const positiveInteger = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0
// At the quarter-window output cap, a context must fit at least one output token.
const validContext = (value: unknown): value is number => positiveInteger(value) && value >= 4

/** Normalize discovery, cached metadata, and selected contexts through one budget. */
export function normalizeModelBudget<T extends { context?: unknown; maxOutput?: unknown }>(model: T, fallback?: { context?: unknown; maxOutput?: unknown }): (T & { context: number; maxOutput: number }) | undefined {
  const context = validContext(model.context) ? model.context : validContext(fallback?.context) ? fallback.context : undefined
  if (context === undefined) return undefined
  const output = positiveInteger(model.maxOutput) ? model.maxOutput : positiveInteger(fallback?.maxOutput) ? fallback.maxOutput : MAX_OUTPUT_CAP
  return { ...model, context, maxOutput: Math.min(output, MAX_OUTPUT_CAP, Math.floor(context / 4)) }
}

const THIRD_PARTY_PAGE_SIZE = 100
const MAX_THIRD_PARTY_PAGES = 100
type CatalogClient = { getJson: (path: string, options?: { signal?: AbortSignal }) => Promise<any> }

/** Never interpret an HTTP-200 business failure as an empty, authoritative roster. */
function catalogPayload(raw: any, path: string): any {
  for (const envelope of [raw, raw?.data]) {
    if (readBusinessFailure(envelope)) {
      throw new GatewayError(`模型目录接口返回失败：${path}`)
    }
  }
  return raw?.data ?? raw
}

function modelId(model: any, enterprise: boolean): string | undefined {
  const parameters = model?.model_parameters ?? model
  const candidates = [parameters?.model_id, parameters?.modelId, model?.model_id, model?.modelId,
    ...(enterprise ? [parameters?.service_name, model?.service_name, model?.model_alias, parameters?.third_party_model] : [model?.id])]
  return candidates.find(id => typeof id === 'string' && id.trim() !== '')?.trim()
}

function modelEnabled(model: any): boolean {
  return ![model?.enable, model?.enabled, model?.is_enabled, model?.isEnabled].some(isNegativeFlag)
}

/** Normalize wire aliases before deduplication, budgeting and capability discovery. */
function normalizeWireModel(model: any, enterprise: boolean) {
  const id = modelId(model, enterprise)
  if (!id) return undefined
  const parameters = model.model_parameters ?? model
  return {
    ...model,
    catalogSource: enterprise ? 'enterprise' : 'builtin',
    model_id: id,
    model_name: (enterprise ? model.service_name ?? parameters.service_name : undefined) ?? model.model_name ?? model.modelName ?? model.name,
    // Keep the original field precedence, skipping invalid aliases before falling back.
    context_window: [
      parameters.context_window, parameters.contextWindow, parameters.context_length, parameters.contextLength,
      model.context_window, model.contextWindow, model.context_length, model.contextLength, parameters.input_length, model.input_length,
    ].find(validContext),
    max_tokens: [
      parameters.max_tokens, parameters.maxTokens, parameters.max_output_tokens, parameters.maxOutputTokens, parameters.output_context_window,
      model.max_tokens, model.maxTokens, model.max_output_tokens, model.maxOutputTokens, model.output_context_window,
    ].find(positiveInteger),
    supports_images: parameters.supports_images ?? parameters.supportsImages ?? model.supports_images ?? model.supportsImages,
    model_desc: model.model_desc ?? model.modelDesc ?? model.description,
    enable: modelEnabled(model) && modelEnabled(parameters),
    // A deployment can remain routable while hidden from the model editor.
    displayEnabled: ![model.display_enabled, model.displayEnabled, parameters.display_enabled, parameters.displayEnabled].some(isNegativeFlag),
  }
}

/** Read complete enterprise pages, bounding broken or repeating upstream pagination. */
async function readEnterpriseModels(client: CatalogClient, options: { signal?: AbortSignal }) {
  const models: any[] = []
  const pages = new Set<string>()
  let total: number | undefined
  for (let page = 1; page <= MAX_THIRD_PARTY_PAGES; page++) {
    options.signal?.throwIfAborted()
    const path = `${THIRD_PARTY_MODELS_PATH}?page_num=${page}&page_size=${THIRD_PARTY_PAGE_SIZE}`
    const payload = catalogPayload(await client.getJson(path, options), THIRD_PARTY_MODELS_PATH)
    if (!Array.isArray(payload?.list)) throw new GatewayError('企业模型目录格式无效')
    const list = payload.list
    if (payload.total !== undefined) {
      if (!Number.isSafeInteger(payload.total) || payload.total < 0 || (total !== undefined && total !== payload.total)) {
        throw new GatewayError('企业模型目录分页总数无效或已变化，请重试')
      }
      total = payload.total
    }
    // Empty/short pages only establish completion without an advertised total.
    // With a total, do not silently accept a truncated last page.
    if (list.length > 0) {
      const fingerprint = JSON.stringify(list)
      if (pages.has(fingerprint)) throw new GatewayError('企业模型目录分页重复，请重试')
      pages.add(fingerprint)
    }
    models.push(...list)
    if (total !== undefined) {
      if (models.length === total) return models
      if (models.length > total || list.length === 0) throw new GatewayError('企业模型目录分页不完整，请重试')
    } else if (list.length < THIRD_PARTY_PAGE_SIZE) return models
  }
  throw new GatewayError('企业模型目录超出分页上限')
}

/** Shared real roster for discovery and authorization; never substitutes fallbacks. */
async function readModelRoster(client: CatalogClient, options: { signal?: AbortSignal; verificationOnly?: boolean } = {}) {
  options.signal?.throwIfAborted()
  const raw = await client.getJson(MODELS_PATH, options)
  options.signal?.throwIfAborted()
  const data = catalogPayload(raw, MODELS_PATH)
  const payload = { ...data, modelPromotions: data?.modelPromotions ?? raw?.modelPromotions, modelTiers: data?.modelTiers ?? raw?.modelTiers }
  const builtin = raw?.builtinModels ?? data?.builtinModels
  if (!Array.isArray(builtin)) throw new GatewayError('内置模型目录格式无效')
  const builtins = [...new Map(builtin.map(model => normalizeWireModel(model, false))
    .filter(model => model !== undefined).map(model => [model.model_id, model])).values()]
  if (options.verificationOnly && builtins.some(model => model.enable)) return { payload, models: builtins, count: builtin.length }

  let thirdPartyModelEnabled = false
  try {
    const settings = catalogPayload(await client.getJson(TENANT_SETTINGS_PATH, options), TENANT_SETTINGS_PATH)
    if (typeof settings?.third_party_model_enabled !== 'boolean') throw new GatewayError('租户模型设置格式无效')
    thirdPartyModelEnabled = settings.third_party_model_enabled
  } catch (error) {
    options.signal?.throwIfAborted()
    // Trial plans deny this enterprise-only endpoint while builtin chat remains available.
    // Other failures must still preserve the last complete enterprise catalog.
    if (!(error instanceof GatewayError) || error.status !== 403
      || (error.providerCode ?? error.code) !== 'TM.00001035') throw error
  }
  const enterprise = thirdPartyModelEnabled ? await readEnterpriseModels(client, options) : []
  const custom = enterprise.map(model => normalizeWireModel(model, true)).filter(model => model !== undefined)
  // Last record wins within each source. Builtin metadata wins a shared route ID;
  // disabled records stay in the map until after deduplication.
  const models = [...new Map([...custom, ...builtins].map(model => [model.model_id, model])).values()]
  options.signal?.throwIfAborted()
  return { payload, models, count: builtin.length + enterprise.length }
}

/** Validate access using real model IDs, even if an enterprise model has no budget metadata yet. */
export async function verifyModelCatalog(client: CatalogClient, options: { signal?: AbortSignal } = {}): Promise<void> {
  const roster = await readModelRoster(client, { ...options, verificationOnly: true })
  options.signal?.throwIfAborted()
  if (!roster.models.some(model => model.enable)) {
    throw new GatewayError('网关未返回可用模型', { code: 'catalog_empty_or_invalid' })
  }
}

/**
 * Read and merge the live catalog.
 *
 * The thinking roster is optional: when that call fails the models still
 * load and the catalog keeps previously known levels. Failing the whole
 * refresh because a secondary endpoint is down would hide every model.
 *
 * @param {import('./gateway.js').MadaoClient} client an authenticated client.
 * @returns {Promise<{models: ModelInfo[], source: 'gateway'|'fallback', error?: string, capabilitiesComplete?: boolean, invalidVariants?: Set<string>}>} the catalog.
 */
export async function discoverModels(client, options: { signal?: AbortSignal } = {}) {
  try {
    const { payload, models: list, count } = await readModelRoster(client, options)
    // An explicitly empty, complete response differs from a malformed roster.
    if (count === 0) return { models: [], source: 'gateway', capabilitiesComplete: true }
    // Validate before the optional capability request, and keep one record per
    // route. A malformed neighbor must not suppress valid thinking metadata.
    const available = list.filter(model => model.enable)
    // Dropping a row here would falsely record a withdrawal and change the baseline.
    if (available.length > MAX_MODEL_SELECTIONS) throw new GatewayError(`目录超过 ${MAX_MODEL_SELECTIONS} 个模型，已保留原清单`)
    if (available.some(model => !validModelId(model.model_id))) {
      throw new GatewayError(`目录中有无法保存的模型 ID（最长 ${MAX_MODEL_ID_LENGTH} 个字符），已保留原清单`)
    }

    let variants = {}
    let capabilitiesComplete = false
    try {
      const reply = await client.postJson(THINKING_VARIANTS_PATH, {
        model_names: available.map((model) => model.model_id),
      }, options)
      const payload = catalogPayload(reply, THINKING_VARIANTS_PATH)
      const roster = reply?.variants ?? payload?.variants
      if (roster && typeof roster === 'object' && !Array.isArray(roster)) {
        variants = roster
        capabilitiesComplete = true
      }
    } catch {
      options.signal?.throwIfAborted()
      // The optional thinking roster must not prevent catalog discovery.
    }
    options.signal?.throwIfAborted()

    const promoCandidates = parseWorkBuddyPromos(
      payload?.modelPromotions,
      payload?.modelTiers,
    )
    const promoMap = promosByModel(promoCandidates)
    const invalidVariants = new Set<string>()
    const models = available
      .map((model) => {
        const variant = variants[model.model_id]
        const { strengths } = reasoningLevels({ strengths: variant?.strengths })
        const defaultStrength = normalizeEffort(variant?.default_strength)
        // An absent entry or an explicit [] can withdraw levels. A malformed
        // entry cannot, but valid entries for other models still take effect.
        // A partially invalid array is malformed too: dropping only its bad
        // entries would silently withdraw the valid levels it happened to keep.
        const invalidStrength = Array.isArray(variant?.strengths)
          && variant.strengths.some((level) => normalizeEffort(level) === undefined)
        if (Object.hasOwn(variants, model.model_id)
          && (!Array.isArray(variant?.strengths) || invalidStrength)) {
          invalidVariants.add(model.model_id)
        }
        // A matching service ID does not establish an enterprise deployment's
        // context budget. Only builtin records may use the observed defaults.
        const fallback = model.catalogSource === 'builtin'
          ? FALLBACK_MODELS.find((entry) => entry.id === model.model_id)
          : undefined
        return normalizeModelBudget({
          id: model.model_id,
          // Fallback budgets may keep a direct route usable, but cannot
          // demonstrate another account's support for the same deployment.
          catalogSource: model.catalogSource,
          ...(!model.displayEnabled ? { displayEnabled: false } : {}),
          declaredBudget: validContext(model.context_window) && positiveInteger(model.max_tokens),
          name: typeof model.model_name === 'string' && model.model_name.trim() !== '' ? model.model_name : model.model_id,
          context: model.context_window,
          maxOutput: model.max_tokens,
          ratio: typeof model.credit?.[0]?.ratio_display === 'string' ? model.credit[0].ratio_display.trim() : undefined,
          supportsImages: model.supports_images === true,
          strengths,
          defaultStrength: defaultStrength && strengths.includes(defaultStrength) ? defaultStrength : undefined,
          description: typeof model.model_desc === 'string' ? model.model_desc : undefined,
          time_slots: model.time_slots,
          promotion: model.promotion ?? model.promo ?? model.promotion_text ?? model.promo_text,
          limitedTimeHalfPrice: model.limited_time_half_price === true || model.limitedTimeHalfPrice === true,
          promoCandidates: promoMap.get(model.model_id) ?? [],
        }, fallback)
      })
      .filter((model): model is NonNullable<typeof model> => model !== undefined)

    if (models.length === 0 && (available.length > 0 || list.length === 0)) {
      return { models: FALLBACK_MODELS, source: 'fallback', error: '网关未返回具有有效上下文长度的可用模型' }
    }

    return {
      models, source: 'gateway', capabilitiesComplete: capabilitiesComplete && !invalidVariants.size,
      invalidVariants: invalidVariants.size ? invalidVariants : undefined,
    }
  } catch (error) {
    return {
      models: FALLBACK_MODELS,
      source: 'fallback',
      error: errorMessage(error),
    }
  }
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
  context?: number | null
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
  const positive = (value: number | null | undefined) => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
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
 * cannot establish removals. Transient promotions are ignored.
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
