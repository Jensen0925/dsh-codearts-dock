import type { GenerateOptions, LlmRuntime, StreamChunk } from '@deepseek-ai/dsh-llm'
import { GatewayAdapter, cancellableEvents, waitWithSignal } from '../adapter.js'
import { GatewayError } from '../gateway.js'
import { CONTEXT_WINDOW_EXCEEDED_CODE } from '../provider-errors.js'
import { InputError } from '../preferences.js'
import { OfficeAceClient, canSwitchAccount } from './transport.js'
import type { OfficeAuthorization } from './auth.js'
import { HOST_PROVIDER, OFFICEACE, compatible, findVisibleModel, modelsFrom, visibleModels, type Account, type Model, type OfficeAceStore } from './store.js'

export type Host = Pick<LlmRuntime, 'listProviders' | 'listModels' | 'resolveModelInfo' | 'stream'>
export function hasHost(llm: Host) {
  return llm.listProviders?.().some(entry => entry.id === HOST_PROVIDER) ?? false
}

function unavailable() {
  return new InputError('未找到 Harness 的 officeace 提供方，请先启用并授权，或选择其他果办账号')
}

export async function loadHostCatalog(llm: Host, signal: AbortSignal, previous?: Model[]) {
  if (!hasHost(llm)) throw unavailable()
  const rows = await waitWithSignal(llm.listModels(HOST_PROVIDER), signal)
  signal.throwIfAborted()
  if (!rows.length) throw new InputError('果办尚未提供可用模型。请先用华为云账号授权果办，并在果办提供方启用至少一个模型')
  // Harness catalog rows omit context. Obtain it before admitting a model to
  // Dock's picker, but bound concurrency for providers that do remote lookups.
  const models = modelsFrom(rows, undefined, true)
  const resolved = new Set<string>()
  let cursor = 0
  await Promise.all(Array.from({ length: Math.min(6, models.length) }, async () => {
    while (cursor < models.length) {
      signal.throwIfAborted()
      const index = cursor++
      const row = models[index]
      try {
        const info = await waitWithSignal(llm.resolveModelInfo(HOST_PROVIDER, row.id, signal), signal)
        models[index] = modelsFrom([{
          ...row, ...info, id: row.id,
          supportsImages: info.inputModalities?.includes('image') ?? row.supportsImages,
          maxOutput: info.defaultMaxTokens ?? row.maxOutput,
          reasoning_efforts: info.reasoning?.efforts.map(level => level.id) ?? row.strengths,
          default_reasoning_effort: info.reasoning?.defaultEffort ?? row.defaultStrength,
        }], undefined, true)[0]
        resolved.add(row.id)
      } catch {
        // A single unavailable model does not invalidate the rest of the directory.
        signal.throwIfAborted()
      }
    }
  }))
  if (!resolved.size) throw new InputError('无法读取果办模型信息，请检查原提供方的模型权限')
  // A listed model that temporarily failed resolution was not removed. Keep
  // the last good snapshot until we can compare complete declarations.
  if (previous && resolved.size !== models.length) {
    const known = new Set(previous.map(model => model.id))
    if (models.some(model => known.has(model.id) && !resolved.has(model.id))) {
      throw new InputError('果办模型信息未完整返回，请稍后重读模型目录')
    }
  }
  return models.filter(model => resolved.has(model.id))
}

type GatewayAccount = Extract<Account, { kind: 'gateway' }>

/** Never send the same conversation to a different gateway or to the host
 * provider on failure. Only an explicit account-level rejection permits retry. */
function bindGateway(store: OfficeAceStore, signal: AbortSignal, model: string, auth: OfficeAuthorization, onSwitch?: (error: unknown) => void) {
  const snapshot = store.state
  const active = store.active
  if (active?.kind === 'native') {
    return {
      resolve: async () => {
        const { client } = await auth.access(active, signal)
        const token = active.grant.token
        return { source: 'officeace', accountId: active.id, client: {
          streamChat(request: Parameters<OfficeAceClient['streamChat']>[0]) {
            if (store.active !== active || active.grant.token !== token) throw routeError()
            return client.streamChat(request)
          },
        } }
      },
      next: () => undefined,
    }
  }
  if (active?.kind !== 'gateway') throw new InputError('未选择果办网关')
  const primary = findVisibleModel(active, model)
  const backups = snapshot.autoSwitch && primary ? snapshot.accounts.filter((account): account is GatewayAccount => {
    if (account.kind !== 'gateway' || account === active || account.baseUrl !== active.baseUrl) return false
    const item = findVisibleModel(account, model)
    return !!item && (item.context ?? 0) >= (primary.context ?? 0)
      && (item.maxOutput ?? 0) >= (primary.maxOutput ?? 0)
      && (!primary.supportsImages || item.supportsImages)
      && primary.strengths.every(level => item.strengths.includes(level))
  }) : []
  const connection = (account: GatewayAccount) => ({
    source: 'officeace', accountId: account.id,
    client: {
      streamChat(request: Parameters<OfficeAceClient['streamChat']>[0]) {
        // Image encoding may have yielded while this account was replaced.
        if (store.active !== active || !store.state.accounts.includes(account)) throw routeError()
        return new OfficeAceClient(account).streamChat(request)
      },
    },
  })
  return {
    resolve: () => connection(active),
    next(error: unknown) {
      if (signal.aborted || store.state !== snapshot || !canSwitchAccount(error)) return
      const next = backups.shift()
      if (next) onSwitch?.(error)
      return next && connection(next)
    },
  }
}

const routeError = () => new GatewayError('果办账号或模型已变化，请重新选择已启用的模型', { code: 'INVALID_REQUEST', status: 422 })

/** The host owns its authorization and native chunks. A gateway uses the same
 * message / tool / usage conversion as CodeArts, with an independent client. */
export class OfficeAceAdapter extends GatewayAdapter {
  private generation = 0
  invalidateHost() { this.generation++ }

  constructor(
    private readonly llm: Host,
    private readonly store: OfficeAceStore,
    private readonly owner: AbortSignal,
    attachments: () => unknown,
    private readonly report: (account: Account, error?: unknown, phase?: 'credentials' | 'before_output' | 'partial') => void,
    auth: OfficeAuthorization,
    onSwitch?: (error: unknown) => void,
    private readonly onRequest?: (accountId: string) => void,
  ) {
    const visible = () => store.active?.kind === 'host' && !hasHost(llm) ? [] : visibleModels(store.active)
    super({
      identity: OFFICEACE, signal: owner, attachments,
      catalog: { visible, find: (id: string) => findVisibleModel(store.active, id) },
      accountPool: { bind: (signal: AbortSignal, model: string) => bindGateway(store, signal, model, auth, onSwitch) },
      onRequest: ({ accountId }) => { if (accountId) onRequest?.(accountId) },
    })
  }

  override providerRetryPolicy() {
    // Do not amplify retries performed by another provider or a paid gateway.
    return { ...super.providerRetryPolicy(), mode: 'normal' as const, maxRetries: 0 }
  }

  private account(provider: string, id: string) {
    const current = this.store.active
    if (provider !== OFFICEACE.id || !current || !findVisibleModel(current, id)) throw routeError()
    if (current.kind === 'host' && !hasHost(this.llm)) throw unavailable()
    return current
  }

  override async resolveModel(provider: string, id: string, signal?: AbortSignal): Promise<any> {
    const account = this.account(provider, id)
    if (account.kind !== 'host') return super.resolveModel(provider, id)
    const current = this.generation
    const live = signal ? AbortSignal.any([signal, this.owner]) : this.owner
    live.throwIfAborted()
    let info
    try {
      info = await waitWithSignal(this.llm.resolveModelInfo(HOST_PROVIDER, id, live), live)
    } catch {
      live.throwIfAborted()
      throw routeError()
    }
    if (current !== this.generation || account !== this.store.active) throw routeError()
    if (!compatible(modelsFrom([{ ...info, id }])[0])) throw routeError()
    return { ...info, provider }
  }

  override async prepareCall(provider: string, id: string, signal?: AbortSignal) {
    const account = this.account(provider, id)
    const generation = this.generation
    const model = await this.resolveModel(provider, id, signal)
    return {
      model,
      stream: (options: GenerateOptions) => {
        if (this.store.active !== account || provider !== options.provider || id !== options.model) throw routeError()
        return this.dispatch(options, account, generation)
      },
    }
  }

  override stream(options: GenerateOptions) {
    const account = this.account(options.provider, options.model)
    return this.dispatch(options, account, this.generation)
  }

  private async *dispatch(options: GenerateOptions, account: Account, generation: number): AsyncGenerator<any> {
    const signal = options.signal ? AbortSignal.any([options.signal, this.owner]) : this.owner
    let hasOutput = false
    try {
      signal.throwIfAborted()
      if (account.kind === 'host') {
        if (generation !== this.generation || !hasHost(this.llm)) throw routeError()
        const live = await waitWithSignal(this.llm.listModels(HOST_PROVIDER), signal)
        if (generation !== this.generation || !live.some(m => m.id === options.model)) throw routeError()
      }
      signal.throwIfAborted()
      if (this.store.active !== account) throw routeError()
      const events = account.kind === 'host'
        ? cancellableEvents(this.llm.stream({ ...options, provider: HOST_PROVIDER, signal }), signal)
        : super.stream(options)
      if (account.kind === 'host') this.onRequest?.(account.id)
      for await (const chunk of events) {
        if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta' || chunk.type === 'tool-call-delta') hasOutput = true
        if (chunk.type === 'finish' && !signal.aborted) {
          if (chunk.reason.kind === 'error') this.report(account, chunk.reason.failure, hasOutput ? 'partial' : 'before_output')
          else if (chunk.reason.kind !== 'aborted') this.report(account)
          if (account.kind === 'host' && ['error', 'aborted'].includes(chunk.reason.kind)) {
            const cancelled = chunk.reason.kind === 'aborted'
            const overflow = !cancelled && chunk.reason.failure?.code === CONTEXT_WINDOW_EXCEEDED_CODE
            yield { type: 'finish', reason: { kind: chunk.reason.kind, failure: {
              code: cancelled ? 'ABORTED' : overflow ? CONTEXT_WINDOW_EXCEEDED_CODE : 'INVALID_RESPONSE',
              message: cancelled ? '已取消' : overflow ? '果办模型的上下文长度超出限制' : 'Harness 果办请求失败，请检查原提供方授权和模型权限',
            } } }
            return
          }
        }
        yield chunk
      }
    } catch (error) {
      if (!signal.aborted) this.report(account, error, hasOutput ? 'partial'
        : account.kind === 'native' && error instanceof InputError ? 'credentials' : 'before_output')
      if (account.kind !== 'host' || signal.aborted) throw error
      throw new GatewayError('Harness 果办调用失败，请检查提供方授权并刷新目录', { code: 'REQUEST_FAILED' })
    }
  }
}

/** Test exactly the selected account. No pool, fallback or automatic retry. */
export async function testOfficeModel(llm: Host, account: Account, model: Model, signal: AbortSignal, auth: OfficeAuthorization) {
  const { id } = model
  const messages = [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'Reply with OK.' }] }]
  let hasText = false
  let complete = false
  if (account.kind === 'host') {
    if (!hasHost(llm)) throw unavailable()
    if (!(await waitWithSignal(llm.listModels(HOST_PROVIDER), signal)).some(model => model.id === id)) throw routeError()
    signal.throwIfAborted()
    const events: AsyncIterable<StreamChunk> = llm.stream({ provider: HOST_PROVIDER, model: id, messages, signal, maxTokens: 128 })
    for await (const chunk of cancellableEvents(events, signal)) {
      if (chunk.type === 'text-delta' && chunk.text.trim()) hasText = true
      if (chunk.type === 'finish') {
        complete = chunk.reason.kind === 'stop' || chunk.reason.kind === 'max-tokens'
        break
      }
    }
  } else {
    const client = account.kind === 'native' ? (await auth.access(account, signal)).client : new OfficeAceClient(account)
    for await (const event of client.streamChat({
      model: id, messages: [{ role: 'user', content: 'Reply with OK.' }], maxTokens: Math.min(model.maxOutput ?? 128, 128),
      reasoningEffort: model.defaultStrength, signal,
    })) {
      if (event.text?.trim()) hasText = true
      if (event.done) complete = true
    }
  }
  signal.throwIfAborted()
  if (!hasText || !complete) throw new InputError('果办模型测试未收到完整文本回复，请检查模型权限与额度')
}
