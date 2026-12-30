import { normalizeEffort } from '../reasoning.js'

/** Native OfficeAce gateways may accept efforts without advertising them in
 * /models. Keep compatibility entries exact and limited to the evidence in
 * https://github.com/Jensen0925/dsh-codearts-dock/issues/11. A successful none
 * request establishes parameter support, not a guarantee of zero reasoning tokens. */
export type ReasoningSource = 'catalog' | 'fallback'

const FALLBACKS = new Map<string, readonly string[]>([
  ['deepseek-v4.1-flash-1017', ['off', 'low', 'high', 'max']],
  ['deepseek-v4.1-flash-0930', ['off', 'high']],
  ['glm-5.2', ['off', 'high']],
  ['kimi-k3', ['off', 'high']],
  ['kimi-k3.1-pro-highspeed', ['off', 'high']],
  ['openpangu-2.1-pro', ['off', 'high']],
  // The gateway explicitly rejects none and lists low/high/max for these IDs.
  ['glm-5.4', ['low', 'high', 'max']],
  ['GLM-5.4', ['low', 'high', 'max']],
  ['glm-5.3', ['low', 'high', 'max']],
  ['glm-5.3-flash', ['low', 'high', 'max']],
])

/** Both HTTP catalogs and Host model info may declare reasoning. Explicit
 * denials narrow either shape, while allowOff alone never invents an effort. */
export function declaredReasoning(row: Record<string, any>): { efforts: unknown; preferred: unknown } {
  if (row.reasoning === false) return { efforts: [], preferred: undefined }
  const nested = row.reasoning && typeof row.reasoning === 'object' && !Array.isArray(row.reasoning)
    ? row.reasoning : undefined
  const flat = row.reasoning_efforts ?? row.strengths
  let efforts = flat ?? nested?.efforts
  if (flat == null && Array.isArray(efforts)) {
    efforts = efforts.map(level => level && typeof level === 'object' && !Array.isArray(level)
      ? Object.hasOwn(level, 'id') ? level.id : undefined : level)
  }
  let preferred = row.default_reasoning_effort ?? row.defaultStrength ?? nested?.defaultEffort
  if (row.allowOff === false) {
    if (Array.isArray(efforts)) efforts = efforts.filter(level => normalizeEffort(level) !== 'off')
    if (normalizeEffort(preferred) === 'off') preferred = undefined
  }
  return { efforts, preferred }
}

/** Saved models from before this compatibility table have strengths:[] even
 * when the gateway omitted the field. New snapshots retain the source so an
 * explicit empty declaration stays authoritative across restarts. */
export function nativeReasoning(row: Record<string, any>, saved: boolean): {
  efforts: unknown
  preferred: unknown
  source?: ReasoningSource
} {
  const { efforts, preferred } = declaredReasoning(row)
  const savedEfforts = row.reasoning_efforts ?? row.strengths
  const savedPreferred = row.default_reasoning_effort ?? row.defaultStrength
  const declared = saved
    ? row.reasoningSource === 'catalog' || row.reasoningSource !== 'fallback'
      && (Array.isArray(savedEfforts) && savedEfforts.length > 0 || savedPreferred != null || Object.hasOwn(row, 'reasoning'))
    : ['reasoning_efforts', 'strengths', 'default_reasoning_effort', 'defaultStrength', 'reasoning', 'allowOff']
      .some(key => Object.hasOwn(row, key))
  if (declared) return { efforts, preferred, source: 'catalog' }
  const fallback = FALLBACKS.get(row.id)
  // Recompute saved fallbacks against this version's table. A removed entry
  // must not continue to advertise capabilities from an older cache.
  return fallback ? { efforts: fallback, preferred: 'high', source: 'fallback' }
    : { efforts: [], preferred: undefined }
}
