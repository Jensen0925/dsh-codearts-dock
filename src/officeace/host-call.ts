import type { GenerateOptions, LlmRuntime, LlmResolvedModelInfo, PreparedLlmCall } from '@deepseek-ai/dsh-llm'
import { waitWithSignal } from '../adapter.js'
import { InputError } from '../preferences.js'
import { needsImages, satisfies, type Capabilities } from '../request-plan.js'
import { HOST_PROVIDER } from './store.js'

export class DelegationError extends InputError {
  readonly code = 'INVALID_REQUEST'
  readonly failure: { code: string; message: string; status: number }
  constructor(message = '果办委托模型的能力或预算已变化，请刷新目录并重新准备调用') {
    super(message)
    this.failure = Object.freeze({ status: 422, code: this.code, message })
  }
}

type HostCapabilities = Capabilities & { defaultEffort?: GenerateOptions['reasoningEffort'] }
export function hostCapabilities(info: LlmResolvedModelInfo): HostCapabilities {
  return {
    id: info.id, context: info.context?.contextWindow, maxOutput: info.defaultMaxTokens,
    strengths: info.reasoning?.efforts.map(level => level.id), defaultEffort: info.reasoning?.defaultEffort,
    supportsImages: info.inputModalities?.includes('image'),
  }
}

/** The callback sees the exact registration's model metadata, even if the
 * caller supplied maxTokens (in which case config alone cannot reveal a shrink).
 * Never forward messages until the checked handle is consumed. */
export async function prepareDelegation(llm: Partial<Pick<LlmRuntime, 'prepareCall'>>, expected: HostCapabilities,
  options: GenerateOptions, signal: AbortSignal) {
  signal.throwIfAborted()
  if (typeof llm.prepareCall !== 'function') {
    throw new DelegationError('当前 Harness 无法绑定果办委托调用，请更新宿主或使用其他果办账号')
  }
  const { model, temperature, stop } = options
  const maxTokens = options.maxTokens ?? expected.maxOutput
  const reasoningEffort = options.reasoningEffort ?? expected.defaultEffort
  const required = {
    id: model, context: expected.context, images: needsImages(options.messages),
    output: maxTokens, effort: reasoningEffort,
  }
  if (expected.id !== model || (maxTokens !== undefined && (!Number.isSafeInteger(maxTokens) || maxTokens <= 0))) throw new DelegationError()
  let captured: Capabilities | undefined
  const call: PreparedLlmCall = await waitWithSignal(llm.prepareCall({
    provider: HOST_PROVIDER, model, maxTokens, reasoningEffort, temperature, stop,
  }, signal, (controls, info) => {
    if (info.provider !== HOST_PROVIDER || info.id !== model) throw new DelegationError()
    // Validate before Harness applies its own effort checks. A withdrawn
    // level should retain the same safe contract error as a smaller window.
    captured = hostCapabilities(info)
    if (!satisfies(captured, required)) throw new DelegationError()
    return controls
  }), signal)
  signal.throwIfAborted()
  const config = call.config
  // A caller-supplied maxTokens echoed by config is not evidence of the
  // model's ceiling. Without an explicit budget both sides may omit it.
  if (config.provider !== HOST_PROVIDER || config.model !== model || config.temperature !== temperature
    || JSON.stringify(config.stop) !== JSON.stringify(stop)
    || (required.output != null && config.maxTokens !== required.output)
    || (reasoningEffort != null && config.reasoningEffort !== reasoningEffort)
    || (!captured && (required.output != null || reasoningEffort != null))
    || !satisfies({
      id: config.model, context: call.context?.contextWindow, maxOutput: config.maxTokens,
      supportsImages: call.inputModalities?.includes('image'), strengths: captured?.strengths,
    }, required)) throw new DelegationError()
  return () => call.stream({ ...options, ...config })
}
