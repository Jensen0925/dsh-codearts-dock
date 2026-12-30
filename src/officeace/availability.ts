import { GatewayError } from '../gateway.js'
import { InputError } from '../preferences.js'
import { effectiveModel, type Model, type ModelAvailability } from './store.js'
import { MODEL_DISABLED_CODE, MODEL_NOT_FOUND_CODE, type OfficeAceClient } from './transport.js'

/** Transport-owned business codes survive conversion to a stream failure. */
export function modelRejection(providerCode: unknown): ModelAvailability | undefined {
  const checkedAt = Date.now()
  if (providerCode === MODEL_NOT_FOUND_CODE) return { status: 'unavailable', reason: 'not_found', checkedAt }
  if (providerCode === MODEL_DISABLED_CODE) return { status: 'unavailable', reason: 'model_disabled', checkedAt }
}

/** Only account-bound, definite model rejections can remove a picker entry. */
export function availabilityFailure(error: unknown): ModelAvailability {
  const checkedAt = Date.now()
  if (error instanceof GatewayError) {
    const rejected = modelRejection(error.providerCode)
    if (rejected) return rejected
  }
  return { status: 'unknown', reason: 'transient', checkedAt }
}

/** An inconclusive round still carries authoritative model rejections. */
export class ModelValidationError extends InputError {
  constructor(readonly results: Record<string, ModelAvailability>) {
    super('果办模型验证未得到可用结果，请稍后重读模型目录或重新授权')
  }
}

/** Bounded directory validation, with no fallback account or automatic retry.
 * Eight output tokens are enough to prove a request was accepted;
 * a valid token-limit completion need not contain a visible text answer. */
export async function checkNativeModels(models: readonly Model[], client: OfficeAceClient, signal: AbortSignal,
  checkCurrent: () => void) {
  const stop = new AbortController()
  const budget = AbortSignal.any([signal, stop.signal, AbortSignal.timeout(30_000)])
  const results: Record<string, ModelAvailability> = Object.create(null)
  const current = () => {
    signal.throwIfAborted()
    checkCurrent()
  }
  try {
    current()
    if (!models.length) return results
    let cursor = 0
    await Promise.all(Array.from({ length: Math.min(4, models.length) }, async () => {
      while (cursor < models.length) {
        current()
        // Match conversation defaults when the catalog declares efforts but
        // omits its preferred level. Some models reject an omitted effort.
        const model = effectiveModel(models[cursor++])
        let next: ModelAvailability
        if (budget.aborted) next = availabilityFailure(undefined)
        else {
          const probe = AbortSignal.any([budget, AbortSignal.timeout(6000)])
          try {
            for await (const _event of client.streamChat({
              model: model.id, messages: [{ role: 'user', content: 'Reply OK.' }],
              maxTokens: Math.min(model.maxOutput ?? 8, 8), reasoningEffort: model.defaultStrength, signal: probe,
            })) { /* The transport validates the full completion, including errors. */ }
            next = { status: 'available', checkedAt: Date.now() }
          } catch (error) {
            current()
            next = availabilityFailure(error)
          }
        }
        current()
        results[model.id] = next
      }
    }))
    current()
    // Only this round's successful calls admit models. An inconclusive empty
    // round is a failed refresh, so callers can retain their last good snapshot.
    // A complete set of definite rejections is authoritative, including empty.
    if (models.length && !Object.values(results).some(result => result.status === 'available')
      && Object.values(results).some(result => result.status === 'unknown')) {
      throw new ModelValidationError(results)
    }
    return results
  } finally { stop.abort() }
}
