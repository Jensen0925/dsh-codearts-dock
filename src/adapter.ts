/**
 * Shared LLM adapter for CodeArts and OpenAI-compatible OfficeAce gateways.
 *
 * This is a native `LlmAdapter`, not a local HTTP bridge. The Host registers
 * it against a provider route and calls `stream()` directly, which removes a
 * whole process, a port, a restart, and a rewrite of the model list on disk
 * from the design — the catalog is whatever the gateway said at the last
 * refresh.
 *
 * The adapter converts between two vocabularies:
 *
 *   Host messages (durable, role-tagged, block-structured)
 *     -> OpenAI chat-completions messages (what the gateway accepts)
 *
 *   gateway SSE events (text / reasoning / tool-call deltas)
 *     -> Host `StreamChunk`s (block-start, delta, block-end, usage, finish)
 */

import { needsImages, satisfies, type RequestIntent, type CodeArtsModel } from './request-plan.js'
import { accountSwitchReason, RouteUnavailable } from './pool.js'
import { DEFAULT_GATEWAY, GatewayError, MadaoClient } from './gateway.js'
import { StreamCompletion } from './protocol/completion.js'
import { completionByteLength } from './protocol/sse.js'
import { reportChatFailure } from './chat-lifecycle.js'
import { parseIdentity } from './account.js'
import { resolveModelPromo } from './promo.js'
import { MIN_CONTEXT_WINDOW } from './context-budget.js'
import { reasoningLevels } from './reasoning.js'
import { PROVIDER_ID, PROVIDER_NAME } from './identity.js'
import { CONTEXT_WINDOW_EXCEEDED_CODE, providerRetryCode } from './provider-errors.js'
export { PROVIDER_ID, PROVIDER_NAME } from './identity.js'

/** Unknown windows remain routable; known small windows cannot support Host compaction. */
const supportsHostContext = (model) => !model || !(model.context > 0) || model.context >= MIN_CONTEXT_WINDOW
const MAX_COMPLETION_BYTES = 16 * 1024 * 1024
const MAX_ATTACHMENT_BYTES = 16 * 1024 * 1024
const MAX_TOOL_CALLS = 256
const RETRYABLE_CODES = ['REQUEST_FAILED', 'PROVIDER_ERROR', 'RATE_LIMITED']

function withOwner(signal, owner) {
  return signal && owner ? AbortSignal.any([signal, owner]) : signal ?? owner
}

/** The combined signal retains the first reason even if both sources have since aborted. */
function interruption(signal, owner, channel) {
  if (!signal?.aborted) return
  if (owner?.aborted && signal.reason === owner.reason) {
    return { kind: 'error', failure: { message: '码果驿站已卸载或重载，请确认插件启用后继续', code: 'PLUGIN_UNLOADED' } }
  }
  // Harness deadlines can originate from a different copy of dsh-timeout.
  const reason = signal.reason
  if (reason?.name === 'TimeoutError' ||
      (reason?.name === 'TimeoutReason' && typeof reason.code === 'string' && Number.isFinite(reason.timeoutMs))) {
    return { kind: 'error', failure: { message: `宿主等待${channel}回复超时`, code: 'TIMEOUT' } }
  }
  return { kind: 'aborted', failure: { message: '已取消', code: 'ABORTED' } }
}

/** Keep the stored geometry. Harness 0.3 splits the old byte target into hard and preferred limits. */
function imageTarget(image, remaining = MAX_ATTACHMENT_BYTES, legacy = false) {
  const bytes = Number.isSafeInteger(image.bytes) && image.bytes > 0 ? Math.min(image.bytes, remaining) : remaining
  return legacy
    ? { width: image.width, height: image.height, maxBytes: bytes }
    : { width: image.width, height: image.height, maxImageBytes: bytes, imageTargetBytes: bytes }
}

function parseToolArguments(value) {
  try {
    const parsed = JSON.parse(value)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

/** Stop this waiter without cancelling shared credential or attachment work. */
export function waitWithSignal(work, signal) {
  if (!signal) return work
  let onAbort
  const abortError = () => Object.assign(new Error('已取消'), { name: 'AbortError' })
  const cancelled = new Promise((_resolve, reject) => {
    onAbort = () => reject(abortError())
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  })
  return Promise.race([cancelled, work]).finally(() => {
    signal.removeEventListener('abort', onAbort)
    if (signal.aborted) throw abortError()
  })
}

export async function* cancellableEvents(events, signal) {
  const iterator = events[Symbol.asyncIterator]()
  let complete = false
  try {
    while (true) {
      signal?.throwIfAborted()
      const item = await waitWithSignal(iterator.next(), signal)
      if (item.done) { complete = true; return }
      yield item.value
    }
  } finally {
    if (!complete && iterator.return) void Promise.resolve(iterator.return()).catch(() => {})
  }
}

function invalidRequest(message, code = 'INVALID_REQUEST') {
  // Host normalization accepts an adapter-owned data snapshot for thrown failures.
  return Object.assign(new GatewayError(message, { status: 422, code }), {
    failure: Object.freeze({ message, code, status: 422 }),
  })
}

function assertHostContext(model, required = 0) {
  if (!supportsHostContext(model)) {
    throw invalidRequest(`${model.name}：当前宿主默认压缩预算至少需要 128K 上下文（${MIN_CONTEXT_WINDOW} tokens），当前仅为 ${model.context}。请恢复默认上下文或选择更大窗口模型。`, 'INVALID_MODEL_CONTEXT')
  }
  if (required > (model?.context ?? 0)) throw invalidRequest('模型的上下文长度已变化，请重新选择模型', 'INVALID_MODEL_CONTEXT')
}

function limitOutput(requested, limit) {
  return limit == null ? requested : Math.min(requested ?? limit, limit)
}

type PreparedRoute = {
  id: string; scope?: string | null; context?: number; maxOutput?: number; known: boolean
  gateway?: string; model?: CodeArtsModel; live: boolean
  plan?: ReturnType<ReturnType<typeof import('./pool.js').createAccountPool>['snapshot']>
}

/**
 * @typedef {object} AdapterDeps
 * @property {import('./credentials.js').CredentialProvider} credentials resolves a signed triple.
 * @property {import('./catalog.js').Catalog} catalog the live model catalog.
 * @property {() => string|undefined} [gateway] gateway root override.
 * @property {() => any} [attachments] the Host attachment service, for image bytes.
 * @property {(key: any) => MadaoClient} [createClient] client factory, injected by tests.
 * @property {(line: string) => void} [log] diagnostic sink.
 * @property {(error: unknown, phase: string) => void|Promise<void>} [onError] best-effort request failure notification.
 * @property {(error: unknown) => string} [classifyError] fixed category for cross-generation diagnostics.
 * @property {(account: {source?: string, accountId?: string}) => void} [onRequest] last dispatch, without credentials.
 * @property {AbortSignal} [signal] owning plugin lifecycle.
 * @property {import('./chat-lifecycle.js').ChatLifetime} [chats] shared only across a live module replacement.
 */

/**
 * The Host's `LlmAdapter` base class, or a local stand-in with the same defaults.
 *
 * The Host provides `@deepseek-ai/dsh-llm` at runtime and resolves it for loaded
 * plugins; a checkout run on its own (tests, a probe script) has no such package.
 * Extending the base MATTERS — it carries `imageRequestPricing` and
 * `imageRequestTarget`, which the Host calls unconditionally. A plain class that
 * merely looks like an adapter registers and streams fine, then dies mid-session
 * the first time some other code path asks for one of them:
 *
 *   this.adapters.get(...)?.adapter.imageRequestPricing is not a function
 *
 * Hence: use the real base when it resolves, and fall back to an equivalent one
 * so the plugin still runs outside the Host. The two are interchangeable because
 * every method the fallback defines is the same default the Host's base defines.
 */
let LlmAdapter, offloadedImageText
try {
  ;({ LlmAdapter, offloadedImageText } = await import('@deepseek-ai/dsh-llm'))
} catch {
  /**
   * The Host base class's defaults, restated.
   *
   * A provider that prices no images and has no per-image target reports exactly
   * that, and a provider with no retry opinion defers to the Host's default.
   */
  LlmAdapter = class {
    providerInfo(provider) {
      return { id: provider, name: provider }
    }
    providerRetryPolicy() {
      return undefined
    }
    imageRequestPricing() {
      return undefined
    }
    listModels() {
      return []
    }
    resolveModel(provider, model) {
      return { provider, id: model, name: model }
    }
    prepareCall() {
      throw new Error('prepareCall must be implemented by the adapter')
    }
  }
}

/** Reasoning effort ids the Host offers, in display order. */
const HOST_EFFORT_ORDER = ['off', 'low', 'medium', 'high', 'max']

/**
 * Build the adapter.
 *
 * @param {AdapterDeps} deps adapter dependencies.
 * @returns {any} an `LlmAdapter`-compatible instance.
 */
export function createCodeArtsAdapter(deps) {
  return new GatewayAdapter(deps)
}

/** Credential switches can create several clients for the same gateway session. */
const sessionHeartbeats = new Map()
const clientHeartbeats = new WeakMap()
function acquireBusySession(client, ownerSignal, sessions = sessionHeartbeats, signal) {
  let sessionKey
  if (typeof client.gateway === 'string' && typeof client.defaultSessionId === 'string' && client.defaultSessionId !== '') {
    try { sessionKey = JSON.stringify([new URL(client.gateway).href.replace(/\/+$/, ''), client.defaultSessionId]) }
    catch { /* Injected clients without a URL still own their object-local session. */ }
  }
  const states = sessionKey === undefined ? clientHeartbeats : sessions
  const key = sessionKey ?? client
  let state = states.get(key)
  if (!state) {
    state = { active: 0, pending: Promise.resolve() }
    states.set(key, state)
  }
  const enqueue = (status) => {
    state.pending = state.pending.then(() => {
      if (ownerSignal?.aborted) return
      // A queued transition may be superseded before an earlier heartbeat ends.
      if ((status === 'idle') !== (state.active === 0)) return
      return client.heartbeat(status)
    }).catch(() => {})
    const pending = state.pending
    void pending.then(() => {
      if (sessionKey !== undefined && state.active === 0 && state.pending === pending && states.get(key) === state) states.delete(key)
    })
  }
  if (state.active++ === 0) enqueue('busy')
  let released = false
  const release = () => {
    if (released) return
    released = true
    signal?.removeEventListener('abort', cancel)
    if (--state.active === 0) enqueue('idle')
  }
  // Let a synchronously cancelled dispatch send its queued busy transition
  // before releasing the slot, even when the Host never pulls another chunk.
  const cancel = () => queueMicrotask(release)
  signal?.addEventListener('abort', cancel, { once: true })
  return release
}

/**
 * The adapter.
 *
 * EXTENDS `LlmAdapter`, and that is not decoration. The base carries methods the
 * Host calls unconditionally — `imageRequestPricing` and `imageRequestTarget`
 * among them — with sane defaults for a provider that prices no images. A plain
 * class that merely *looks* like an adapter passes registration and streams
 * fine, then dies mid-session the first time any other code path asks for one of
 * those methods: `this.adapters.get(...)?.adapter.imageRequestPricing is not a
 * function`.
 */
export class GatewayAdapter extends LlmAdapter {
  providerId: string
  providerName: string
  channel: string
  /**
   * @param {AdapterDeps} deps adapter dependencies.
   */
  constructor(deps) {
    // `super()` first: this class extends the Host's base, and a derived
    // constructor may not touch `this` before it runs.
    super()
    this.deps = deps
    this.providerId = deps.identity?.id ?? PROVIDER_ID
    this.providerName = deps.identity?.name ?? PROVIDER_NAME
    this.channel = deps.identity?.channel ?? '码道'
    this.clientBinding = null
  }

  /** Human-readable route metadata. */
  providerInfo(provider) {
    return { id: provider, name: this.providerName }
  }

  /**
   * Price for an image request; undefined means no separate image pricing.
   */
  imageRequestPricing(_provider, _model) {
    return undefined
  }

  /**
   * The target image geometry for this provider.
   */
  imageRequestTarget(provider, model, image) {
    const base = super.imageRequestTarget?.(provider, model, image)
    return imageTarget(image, MAX_ATTACHMENT_BYTES, base != null && Object.hasOwn(base, 'maxBytes'))
  }

  /**
   * The provider-owned retry policy.
   *
   * A rejected request body is never worth retrying: the same bytes produce
   * the same 400 whoever sends them. Transport failures, 5xx, and throttling
   * are retryable; nine backoff attempts give a one-minute gateway limit time
   * to clear even at the low end of the configured jitter range.
   */
  providerRetryPolicy() {
    return {
      mode: 'normal',
      maxRetries: 9,
      retryableCodes: [...RETRYABLE_CODES],
      initialDelayMs: 1000,
      maxDelayMs: 15_000,
      jitterRatio: 0.2,
    }
  }

  /** The catalog this route advertises. */
  async listModels(provider) {
    if (provider !== this.providerId) return []
    // The SELECTION, not the raw roster: a model the user unticked must leave
    // the picker, and one they ticked must appear even if the upstream added it
    // after the last refresh.
    const catalog = this.deps.catalog
    const models = typeof catalog.visible === 'function' ? catalog.visible() : catalog.models()
    return models.map((model) => this.#effective(model))
      .filter(Boolean)
      .filter(supportsHostContext)
      .map((model) => this.#modelInfo(provider, model))
  }

  /** Resolve one model's exact metadata. */
  async resolveModel(provider, modelId, signal?: AbortSignal) {
    signal?.throwIfAborted()
    if (provider !== this.providerId) {
      throw new GatewayError(`${this.channel}适配器不服务于 provider "${provider}"`)
    }
    const canonicalId = this.#canonicalId(modelId)
    const model = this.#effective(this.deps.catalog.find(canonicalId))
    if (!model) {
      // The Host accepts unlisted model ids for routing, but there is nothing
      // to declare about one, so answer with the bare identity rather than
      // inventing capabilities.
      return { provider, id: modelId, name: modelId }
    }
    assertHostContext(model)
    const reasoning = reasoningInfo(model)
    return {
      ...this.#modelInfo(provider, model),
      // The Host validates the requested route identity, including aliases.
      id: modelId,
      context: model.context > 0 ? { contextWindow: model.context } : undefined,
      defaultMaxTokens: model.maxOutput,
      ...(reasoning ? { reasoning } : {}),
    }
  }

  #snapshot(modelId): PreparedRoute {
    const id = this.#canonicalId(modelId)
    const model = this.#effective(this.deps.catalog.find(id))
    return {
      id, scope: this.deps.catalog.scope, plan: this.deps.accountPool?.snapshot?.(), gateway: this.deps.gateway?.(),
      model: model && { ...model, strengths: [...(model.strengths ?? [])] }, live: this.deps.catalog.source === 'gateway',
      context: model?.context, maxOutput: model?.maxOutput, known: !!model,
    }
  }

  /** Bind model metadata and dispatch to one adapter generation. */
  async prepareCall(provider, modelId, signal?: AbortSignal) {
    signal?.throwIfAborted()
    const route = this.#snapshot(modelId)
    const resolved = await this.resolveModel(provider, modelId, signal)
    signal?.throwIfAborted()
    return {
      model: resolved,
      stream: (options) => {
        if (options.provider !== provider || options.model !== modelId) {
          throw invalidRequest(`${this.channel}请求与准备调用的模型不一致`)
        }
        return this.#dispatch({ ...options }, route)
      },
    }
  }

  /**
   * Stream one call.
   *
   * Emits the block lifecycle explicitly: the Host's assembler is tolerant of
   * delta-only streams, but starting and closing each block keeps the
   * transcript correct when text and reasoning interleave.
   *
   * @param {any} options Host generation options.
   * @returns {AsyncGenerator<any>} Host stream chunks.
   */
  stream(options) {
    const route = this.deps.accountPool?.snapshot && !options.signal?.aborted ? this.#snapshot(options.model) : undefined
    return this.#dispatch({ ...options }, route)
  }

  async *#dispatch(options, prepared?: PreparedRoute) {
    const plan = prepared?.plan
    // All CodeArts candidates share the original overall streaming deadline.
    // An optional gateway's own independent lifetime remains untouched.
    const caller = plan ? withOwner(options.signal, AbortSignal.timeout(15 * 60_000)) : options.signal
    const owner = this.deps.signal
    options = { ...options, signal: withOwner(caller, owner) }
    // After a hot reload the old generation's owner signal is aborted while
    // its dispatched stream keeps the shared chat lifetime. Route the retry
    // loop through the same lifetime signal #streamAttempt adopts.
    const lifetimeOwner = this.deps.chats?.controller.signal ?? owner
    const liveSignal = this.deps.chats ? withOwner(caller, lifetimeOwner) : options.signal
    const stopped = interruption(options.signal, owner, this.channel)
    if (stopped) { yield this.#finish(stopped, 'before_output'); return }
    if (options.provider !== this.providerId) {
      throw new GatewayError(`${this.channel}适配器不服务于 provider "${options.provider}"`)
    }
    // Resolve once before asynchronous account work. A refresh must not
    // redirect a display alias or change the budget between retry attempts.
    const modelId = this.#canonicalId(options.model)
    const scope = this.deps.catalog.scope
    const model = this.#effective(this.deps.catalog.find(modelId))
    if (prepared && (prepared.id !== modelId || prepared.scope !== scope || (prepared.known && !model))) {
      throw invalidRequest(`${this.channel}账号或模型已变化，请重新选择模型`)
    }
    assertHostContext(model, prepared?.context)
    if (options.maxTokens != null && (!Number.isSafeInteger(options.maxTokens) || options.maxTokens <= 0)) {
      throw invalidRequest('最大输出长度必须为正整数')
    }
    const plannedOutput = limitOutput(options.maxTokens, prepared?.maxOutput)
    options.maxTokens = limitOutput(plannedOutput, model?.maxOutput)
    const route = { modelId, model, scope, context: prepared?.context ?? model?.context }
    const gateway = prepared ? prepared.gateway : this.deps.gateway?.()
    const source = prepared ? prepared.model : model
    const levels = reasoningInfo(source)
    const intent: RequestIntent = {
      id: modelId, scope, context: route.context, output: plan ? plannedOutput : options.maxTokens,
      live: (prepared?.live ?? true) && this.deps.catalog.source === 'gateway',
      model: source && { ...source, strengths: levels?.efforts.map(e => e.id) ?? [] },
      images: needsImages(options.messages),
      effort: options.reasoningEffort === 'none' ? 'off' : options.reasoningEffort ?? levels?.defaultEffort,
    }
    if (plan && intent.effort != null) options.reasoningEffort = intent.effort
    const binding = this.deps.accountPool?.bind(liveSignal, modelId, intent, plan)
    const assertGateway = () => {
      if (this.deps.gateway?.() !== gateway || (plan?.owner && plan.owner.gateway !== (gateway ?? DEFAULT_GATEWAY).replace(/\/+$/, ''))) {
        throw new RouteUnavailable()
      }
    }
    const assertRoute = () => {
      if (!binding?.assertCurrent) return
      assertGateway()
      if (source && this.deps.catalog.scope === scope) {
        const latest = this.#effective(this.deps.catalog.find(modelId))
        const abilities = latest && { ...latest, strengths: reasoningInfo(latest)?.efforts.map(e => e.id) ?? [] }
        if (!satisfies(abilities, intent) || source.catalogSource !== latest?.catalogSource) throw new RouteUnavailable()
      }
      binding.assertCurrent()
    }
    let resolved
    try {
      options.signal?.throwIfAborted()
      if (plan) assertGateway()
      resolved = await waitWithSignal(binding ? binding.resolve() : this.deps.credentials.resolve(), options.signal)
      options.signal?.throwIfAborted()
    } catch (error) {
      const reason = interruption(options.signal, owner, this.channel)
      if (reason) { yield this.#finish(reason, 'credentials'); return }
      this.#reportError(error, 'credentials')
      if (error instanceof RouteUnavailable) {
        yield this.#finish({ kind: 'error', failure: describeFailure(error, this.channel) }, 'credentials')
        return
      }
      // Credential resolution has always rejected stream acquisition directly.
      throw error
    }

    // A preflight rejection of an already selected backup should explain
    // the skip without masking the last actual provider failure.
    let previousAttempt
    // Only retry before any observable output; a partially streamed reply is never replayed.
    while (true) {
      const client = await this.#client(resolved, gateway)
      let failure
      let finishChunk
      let emitted = false
      let hasOutput = false
      const onDispatch = () => {
        assertRoute()
        binding?.recordDispatch?.()
        previousAttempt = undefined
        try { this.deps.onRequest?.({ source: resolved.source, accountId: resolved.accountId }) } catch {}
      }
      for await (const chunk of this.#streamAttempt(options, caller, client, route, error => { failure = error }, onDispatch, assertRoute)) {
        // Let the attempt's finally release the session before the Host stops
        // pulling at the terminal chunk.
        if (chunk.type === 'finish') finishChunk = chunk
        else {
          emitted = true
          if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta' || chunk.type === 'tool-call-delta') hasOutput = true
          yield chunk
        }
      }
      if (!finishChunk) return
      const phase = hasOutput ? 'partial' : 'before_output'
      if (!failure || finishChunk.reason?.kind !== 'error') { yield this.#finish(finishChunk.reason, phase); return }
      // Harness reserves ACCOUNT_QUOTA for its own billing service. Keep
      // providerCode and status, and use its provider-neutral balance code.
      if (binding?.assertCurrent && accountSwitchReason(failure) === 'insufficient') finishChunk.reason.failure.code = 'QUOTA'
      if (failure instanceof RouteUnavailable && previousAttempt && !emitted) {
        previousAttempt.finishChunk.reason.failure.message += '。备用账号或模型授权已变化，已跳过'
        this.#reportError(previousAttempt.failure, phase)
        yield previousAttempt.finishChunk
        return
      }
      if (!emitted && !liveSignal?.aborted) {
        let next
        try { next = await waitWithSignal(Promise.resolve(binding?.next(failure)), liveSignal) } catch {
          // A failed backup credential exchange retains the original provider error.
        }
        const reason = interruption(liveSignal, lifetimeOwner, this.channel)
        if (reason) { yield this.#finish(reason, 'credentials'); return }
        if (next) {
          previousAttempt = { failure, finishChunk }
          options = { ...options, signal: liveSignal }
          resolved = next
          continue
        }
      } else if (!liveSignal?.aborted) binding?.recordFailure?.(failure)
      // Keep usage attributed to its account, but usage alone is not reply
      // content and must not block the Host's independent retry policy.
      const detail = finishChunk.reason.failure
      if (binding?.skipReason) detail.message += '。' + binding.skipReason
      if (hasOutput && RETRYABLE_CODES.includes(detail.code)) detail.code = 'STREAM_CLOSED'
      if (!caller?.aborted) this.#reportError(failure, phase)
      yield finishChunk
      return
    }
  }

  async *#streamAttempt(options, caller, client, route, onFailure, onDispatch, assertRoute) {
    const { modelId, model } = route
    /** @type {number} */ let nextIndex = 0
    // Only contiguous deltas belong to the same text or reasoning block.
    let contentBlock
    const completion = new StreamCompletion(detail => new GatewayError(this.channel + detail, { code: 'INVALID_RESPONSE' }))
    /** Open tool-call blocks, keyed by the upstream call index. */
    const toolBlocks = new Map()
    /** Upstream calls seen, including index/id-only prefix fragments. */
    const seenToolCalls = new Set()
    /** Tool-call ids by upstream index, so later argument frames match. */
    const toolIds = new Map()
    const toolIndexes = new Map()
    /** Accumulated arguments and names, keyed by upstream call index. */
    const toolArgs = new Map()
    const toolNames = new Map()
    let completionBytes = 0
    /** Release only this stream's share of the client's session. */
    let releaseSession
    let owner = this.deps.signal
    let detachPreparation

    // The assembler replaces deltas with the authoritative block at close.
    const closeContent = function* () {
      if (!contentBlock) return
      const { index, type, text } = contentBlock
      contentBlock = undefined
      yield { type: 'block-end', index, block: { type, text } }
    }

    const closeAll = function* (validated = false) {
      yield* closeContent()
      // A malformed footer must not turn a truncated call into a complete one.
      if (completion.truncated) return
      for (const [callIndex, blockIndex] of toolBlocks) {
        const name = toolNames.get(callIndex)
        const args = toolArgs.get(callIndex)
        // On failure, only close blocks that were already complete. On the
        // success path every block has just passed validation as a group.
        if (!validated && (!name?.trim() || !args || parseToolArguments(args) === undefined)) continue
        yield {
          type: 'block-end',
          index: blockIndex,
          block: {
            type: 'tool-call',
            id: toolIds.get(callIndex) ?? `tool-${callIndex}`,
            name,
            arguments: args,
          },
        }
      }
      toolBlocks.clear()
    }

    try {
      const attachments = typeof this.deps.attachments === 'function'
        ? this.deps.attachments()
        : this.deps.attachments
      const reasoning = reasoningInfo(model)
      const reasoningEffort = options.reasoningEffort === 'none' ? 'off' : options.reasoningEffort ?? reasoning?.defaultEffort
      if (model && reasoningEffort != null && !reasoning?.efforts.some(effort => effort.id === reasoningEffort)) {
        throw new GatewayError('当前模型不支持所选的推理强度，请重新选择', { status: 422, code: 'INVALID_REQUEST' })
      }
      const target = this.imageRequestTarget(this.providerId, modelId, { width: 0, height: 0, bytes: 0 })
      const legacyImageTarget = Object.hasOwn(target, 'maxBytes')
      const messages = await toGatewayMessages(options, attachments, legacyImageTarget)
      options.signal?.throwIfAborted()
      // Credentials and attachments can outlive a same-account refresh. Only
      // the original route can tighten the budget of an in-flight attempt.
      if (this.deps.catalog.scope === route.scope) {
        const current = this.#effective(this.deps.catalog.find(modelId))
        if (model && !current) throw invalidRequest(`${this.channel}模型已变化，请重新选择模型`)
        if (current?.id === modelId) {
          assertHostContext(current, route.context)
          options.maxTokens = limitOutput(options.maxTokens, current.maxOutput)
        }
      }
      // Negotiation can await a shared exchange. Keep this waiter bound to the
      // old generation right up to the chat POST, then detach that owner only.
      if (this.deps.chats) {
        const preparation = new AbortController()
        const cancel = () => preparation.abort()
        this.deps.signal?.addEventListener('abort', cancel, { once: true })
        detachPreparation = () => this.deps.signal?.removeEventListener('abort', cancel)
        owner = AbortSignal.any([this.deps.chats.controller.signal, preparation.signal])
        options = { ...options, signal: withOwner(caller, owner) }
        options.signal.throwIfAborted()
      }
      const request = {
        // Never the display string: the gateway answers a `name · ratio` value
        // with HTTP 200 and an empty body, which surfaces only as "returned a
        // completed response with no content".
        model: modelId,
        messages,
        maxTokens: options.maxTokens,
        temperature: options.temperature,
        ...(options.stop ? { stop: options.stop } : {}),
        ...(options.tools && options.tools.length > 0
          ? { tools: options.tools.map(toGatewayTool) }
          : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        signal: options.signal,
        onDispatch: () => {
          onDispatch()
          detachPreparation?.()
        },
      }

      // An attachment read may race with a removal. Check here and again
      // after session negotiation at the actual POST boundary.
      assertRoute()
      // The heartbeat only optimises the gateway's session quota; it must not
      // hold a model request behind a slow or unreachable heartbeat endpoint.
      if (typeof client.heartbeat === 'function') {
        releaseSession = acquireBusySession(client, this.deps.chats?.controller.signal ?? owner, this.deps.chats?.heartbeats, options.signal)
      }

      // Injected transports have no separate gateway negotiation phase.
      if (!(client instanceof MadaoClient)) request.onDispatch()
      for await (const event of cancellableEvents(client.streamChat(request), options.signal)) {
        options.signal?.throwIfAborted()

        completionBytes += completionByteLength(event)
        if (completionBytes > MAX_COMPLETION_BYTES) throw new GatewayError(`${this.channel}回复超过总大小限制`, { code: 'INVALID_RESPONSE' })

        // Injected transports follow the same completion contract as both gateways.
        completion.observe(event)
        for (const type of ['reasoning', 'text']) {
          const text = event[type]
          if (!text) continue
          if (contentBlock?.type !== type) {
            yield* closeContent()
            options.signal?.throwIfAborted()
            contentBlock = { index: nextIndex++, type, text: '' }
            yield { type: 'block-start', index: contentBlock.index, blockType: type }
          }
          options.signal?.throwIfAborted()
          contentBlock.text += text
          yield { type: `${type}-delta`, index: contentBlock.index, text }
        }

        if (event.toolCalls?.length) {
          // A later parallel delta can already own the first free position.
          const reserved = new Set(event.toolCalls.map(call => call?.index))
          for (const [position, delta] of event.toolCalls.entries()) {
            options.signal?.throwIfAborted()
            if (!delta || typeof delta !== 'object' || Array.isArray(delta) ||
              (delta.index !== undefined && (!Number.isSafeInteger(delta.index) || delta.index < 0))) {
              throw new GatewayError(`${this.channel}返回了无效的工具调用索引`, { code: 'INVALID_RESPONSE' })
            }
            if (delta.id != null && delta.id !== '' && (typeof delta.id !== 'string' || delta.id.trim() === '')) {
              throw new GatewayError(`${this.channel}返回了无效的工具调用标识`, { code: 'INVALID_RESPONSE' })
            }
            if (delta.type != null && delta.type !== 'function') {
              throw new GatewayError(`${this.channel}返回了不支持的工具调用类型`, { code: 'INVALID_RESPONSE' })
            }
            let callIndex = delta.index
            if (callIndex === undefined && delta.id) {
              callIndex = toolIndexes.get(delta.id)
              if (callIndex === undefined) {
                callIndex = position
                while (seenToolCalls.has(callIndex) || reserved.has(callIndex)) callIndex++
              }
            }
            if (callIndex === undefined) {
              if (event.toolCalls.length !== 1 || seenToolCalls.size > 1) {
                throw new GatewayError(`${this.channel}工具调用分片缺少可关联的索引或标识`, { code: 'INVALID_RESPONSE' })
              }
              callIndex = seenToolCalls.size === 1 ? seenToolCalls.values().next().value : 0
            }
            if (!seenToolCalls.has(callIndex) && seenToolCalls.size >= MAX_TOOL_CALLS) throw new GatewayError(`${this.channel}回复的工具调用数量超过限制`, { code: 'INVALID_RESPONSE' })
            seenToolCalls.add(callIndex)
            const previousId = toolIds.get(callIndex)
            if (delta.id && previousId && previousId !== delta.id) throw new GatewayError(`${this.channel}工具调用索引对应了多个标识`, { code: 'INVALID_RESPONSE' })
            const id = delta.id || previousId || `tool-${callIndex}`
            if (toolIndexes.has(id) && toolIndexes.get(id) !== callIndex) throw new GatewayError(`${this.channel}工具调用标识对应了多个索引`, { code: 'INVALID_RESPONSE' })
            if (delta.id) {
              if (!previousId && toolIndexes.get(`tool-${callIndex}`) === callIndex) toolIndexes.delete(`tool-${callIndex}`)
              toolIds.set(callIndex, delta.id)
            }
            toolIndexes.set(id, callIndex)

            const fn = delta.function
            if (fn !== undefined && (!fn || typeof fn !== 'object' || Array.isArray(fn))) {
              throw new GatewayError(`${this.channel}工具调用函数数据无效`, { code: 'INVALID_RESPONSE' })
            }
            if (fn && (Object.hasOwn(fn, 'name') && typeof fn.name !== 'string' ||
              Object.hasOwn(fn, 'arguments') && typeof fn.arguments !== 'string')) {
              throw new GatewayError(`${this.channel}工具调用名称或参数增量无效`, { code: 'INVALID_RESPONSE' })
            }

            const nameDelta = fn?.name ?? ''
            const argumentsDelta = fn?.arguments ?? ''
            // Some providers send an index/id-only prefix frame. Keep its
            // identity, but do not expose an empty Host tool block unless a
            // name or argument fragment actually arrives.
            if (!nameDelta && !argumentsDelta) continue
            let blockIndex = toolBlocks.get(callIndex)
            if (blockIndex === undefined) {
              if (toolBlocks.size >= MAX_TOOL_CALLS) throw new GatewayError(`${this.channel}回复的工具调用数量超过限制`, { code: 'INVALID_RESPONSE' })
              blockIndex = nextIndex++
              toolBlocks.set(callIndex, blockIndex)
              yield* closeContent()
              options.signal?.throwIfAborted()
              yield { type: 'block-start', index: blockIndex, blockType: 'tool-call' }
            }
            options.signal?.throwIfAborted()
            if (nameDelta) toolNames.set(callIndex, (toolNames.get(callIndex) ?? '') + nameDelta)
            if (argumentsDelta) toolArgs.set(callIndex, (toolArgs.get(callIndex) ?? '') + argumentsDelta)
            if (nameDelta || argumentsDelta) {
              yield {
                type: 'tool-call-delta',
                index: blockIndex,
                id,
                // Host name fields replace the partial name, unlike upstream deltas.
                ...(nameDelta ? { name: toolNames.get(callIndex) } : {}),
                argumentsDelta,
              }
            }
          }
        }

        options.signal?.throwIfAborted()
        if (event.usage) {
          yield {
            type: 'usage',
            usage: {
              inputTokens: event.usage.inputTokens,
              outputTokens: event.usage.outputTokens,
              ...(event.usage.totalTokens === undefined ? {} : { totalTokens: event.usage.totalTokens }),
              // The parser has already split inclusive prompt totals into the
              // Host's uncached/read/write buckets. Preserve optional zeros.
              ...(event.usage.cacheReadTokens === undefined ? {} : { cacheReadTokens: event.usage.cacheReadTokens }),
              ...(event.usage.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: event.usage.cacheWriteTokens }),
              ...(event.usage.reasoningTokens === undefined ? {} : { reasoningTokens: event.usage.reasoningTokens }),
            },
          }
        }

        if (event.done) break
      }

      // Token exhaustion can cut through a name or JSON argument. Preserve that
      // finish reason so the Host assembler discards the truncated tool calls.
      const kind = completion.result()
      if (kind === 'max-tokens') {
        // Even syntactically complete arguments can be a prefix of the
        // intended request. Never publish an authoritative tool block here.
        yield* closeContent()
      } else {
        for (const callIndex of seenToolCalls) {
          const name = toolNames.get(callIndex)
          const args = toolArgs.get(callIndex)
          if (typeof name !== 'string' || name.trim() === '' || typeof args !== 'string' || args === '') {
            throw new GatewayError(`${this.channel}工具调用缺少完整名称或参数`, { code: 'INVALID_RESPONSE' })
          }
          if (parseToolArguments(args) === undefined) {
            throw new GatewayError(`${this.channel}工具调用参数必须是完整的 JSON 对象`, { code: 'INVALID_RESPONSE' })
          }
        }
        yield* closeAll(true)
      }
      options.signal?.throwIfAborted()
      yield { type: 'finish', reason: { kind } }
    } catch (error) {
      // Closing a partial block yields to the Host, which can stop the call.
      yield* closeAll()
      const reason = interruption(options.signal, owner, this.channel)
      if (!reason) onFailure(error)
      yield { type: 'finish', reason: reason ?? { kind: 'error', failure: describeFailure(error, this.channel) } }
    } finally {
      detachPreparation?.()
      // Releasing the concurrency slot matters even on failure: the gateway
      // allows only a few sessions, and a held slot blocks every new turn.
      releaseSession?.()
    }
  }

  /** A Host deadline is a failed call. User stops and plugin disposal are not. */
  #finish(reason, phase) {
    if (reason?.failure?.code === 'TIMEOUT') this.#reportError(reason.failure, phase)
    return { type: 'finish', reason }
  }

  /** Logging failures must not delay or replace the original model outcome. */
  #reportError(error, phase) {
    try {
      if (this.deps.signal?.aborted) {
        if (this.deps.chats) reportChatFailure(this.deps.chats, this.deps.classifyError?.(error) ?? 'unknown', phase)
        return
      }
      void Promise.resolve(this.deps.onError?.(error, phase)).catch(() => {})
    } catch {}
  }

  /** Build (or reuse) the gateway client for the current credential. */
  async #client(resolved, gateway) {
    // A provider can bind its own transport directly, without a CodeArts session.
    if (resolved.client) return resolved.client
    const key = { ...resolved.key }
    const previous = this.clientBinding
    if (previous && previous.gateway === gateway &&
      ['ak', 'sk', 'securityToken'].every(field => previous.key[field] === key[field])) return previous.client

    // Both identity and endpoint bind the negotiated session key. Snapshot
    // credentials so an in-place refresh cannot mutate an in-flight client.
    const client = this.deps.createClient
      ? this.deps.createClient(key)
      : new MadaoClient({ credentials: key, gateway })
    this.clientBinding = { key, gateway, client }
    return client
  }

  /**
   * Apply the user's capability overrides to one model, when the catalog can.
   *
   * Optional on purpose: `effective` is a later addition, and a catalog that
   * predates it (a test double, a downgraded host) must degrade to the plain
   * model rather than break every request.
   */
  #effective(model) {
    const catalog = this.deps.catalog
    return typeof catalog?.effective === 'function' ? catalog.effective(model) : model
  }

  /** Resolve aliases before either capability lookup or provider dispatch. */
  #canonicalId(modelId) {
    const catalog = this.deps.catalog
    return typeof catalog?.resolveId === 'function' ? catalog.resolveId(modelId) : modelId
  }

  /** Convert one catalog entry into Host model metadata. */
  #modelInfo(provider, model) {
    const promo = resolveModelPromo(model)
    const badge = promo
      ? { text: { zh: promo.label, en: promo.labelEn }, tone: promo.tone }
      : undefined

    return {
      provider,
      id: model.id,
      name: model.ratio ? `${model.name} · ${model.ratio}` : model.name,
      ...(model.description ? { description: model.description } : {}),
      ...(model.supportsImages ? { inputModalities: ['text', 'image'] } : { inputModalities: ['text'] }),
      ...(badge ? { badge } : {}),
    }
  }

}

/** The Host requires a nonempty effort list containing the advertised default. */
export function reasoningInfo(model) {
  if (!model) return undefined
  const { strengths, defaultStrength: defaultEffort } = reasoningLevels(model)
  if (!strengths.length) return undefined
  const levels = new Set(strengths)
  if (model.allowOff !== false) levels.add('off')
  const ids = [
    ...HOST_EFFORT_ORDER.filter(id => levels.has(id)),
    ...[...levels].filter(id => !HOST_EFFORT_ORDER.includes(id)),
  ]
  return {
    efforts: ids.map(id => ({ id, name: Object.hasOwn(REASONING_LABELS, id) ? REASONING_LABELS[id] : id })),
    defaultEffort,
  }
}

/** Display names for the reasoning levels. */
const REASONING_LABELS = {
  off: '关闭思考',
  low: '低',
  medium: '中',
  high: '高',
  max: '最高',
}

type GatewayPart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }
type GatewayMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string | GatewayPart[] }
  | { role: 'assistant'; content: string | null; tool_calls?: Array<{
    id: string; type: 'function'; function: { name: string; arguments: string }
  }> }
  | { role: 'tool'; content: string; tool_call_id: string }

/**
 * Convert Host messages into OpenAI chat messages.
 *
 * Three conversions are load-bearing:
 *
 *   • `developer` becomes `system`. The gateway accepts only
 *     system/user/assistant/tool; a `developer` message is answered with an
 *     empty 200 response, which the Host can only report as an empty reply.
 *   • Tool results attach to the tool call they answer, as `tool` messages.
 *   • Images become `image_url` parts carrying a data URL — the gateway
 *     recognises that OpenAI shape and not the client's internal `file` one.
 *     The bytes come from the attachment service, because a durable image
 *     block holds a reference, not a payload.
 *
 * @param {any} options Host generation options.
 * @param {any} [attachments] the Host attachment service, when mounted.
 * @returns {Promise<Array<object>>} gateway messages.
 */
async function toGatewayMessages(options, attachments, legacyImageTarget = false) {
  const messages: GatewayMessage[] = []
  const attachmentBudget = { bytes: 0 }

  if (typeof options.system === 'string' && options.system !== '') {
    messages.push({ role: 'system', content: options.system })
  }

  for (const message of options.messages ?? []) {
    switch (message.role) {
      case 'system':
      case 'developer':
        // The gateway silently ignores `developer`, so it must be downgraded
        // rather than dropped: it carries the system prompt.
        messages.push({ role: 'system', content: flattenText(message.content) })
        break

      case 'user': {
        const content = await toGatewayContent(message.content, attachments, options.signal, attachmentBudget, legacyImageTarget)
        if (content !== '') messages.push({ role: 'user', content })
        break
      }

      case 'assistant': {
        const text = flattenText(message.content)
        const toolCalls = (Array.isArray(message.content) ? message.content : [])
          .filter((block) => block?.type === 'tool-call')
          .map((block) => ({
            id: block.id,
            type: 'function' as const,
            function: { name: block.name, arguments: block.arguments },
          }))
        if (text === '' && toolCalls.length === 0) break
        messages.push({
          role: 'assistant',
          ...(text !== '' ? { content: text } : { content: null }),
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        })
        break
      }

      case 'tool':
        messages.push({
          role: 'tool',
          tool_call_id: message.toolCallId ?? message.source?.callId,
          content: flattenText(message.content),
        })
        break

      default:
        break
    }
  }

  return messages
}

/**
 * Flatten Host content blocks into plain text.
 * @param {Array<any>|string|undefined} content content blocks.
 * @returns {string} concatenated text.
 */
function flattenText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block?.type === 'text')
    .map((block) => block.text ?? '')
    .join('')
}

/**
 * Convert Host content into the gateway's content form.
 *
 * All-text content collapses to a plain string, which is both cheaper on the
 * wire and the only form some models accept.
 *
 * @param {Array<any>|string|undefined} content content blocks.
 * @param {any} [attachments] the Host attachment service.
 * @param {AbortSignal} [signal] cancellation.
 * @returns {Promise<string|Array<object>>} gateway content.
 */
async function toGatewayContent(content, attachments, signal, attachmentBudget, legacyImageTarget) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''

  const parts: GatewayPart[] = []
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') {
      parts.push({ type: 'text', text: block.text })
    } else if (block?.type === 'image') {
      if (block.offloaded === true && block.attachment) {
        parts.push({ type: 'text', text: offloadedImageText?.(block.attachment) ?? '（为满足请求大小限制，已省略此图片。）' })
        continue
      }
      // A durable image block carries a reference; the bytes come from the
      // attachment service as a data URL the gateway understands.
      const encoded = block.attachment && await encodeImage(block.attachment, attachments, signal, attachmentBudget, legacyImageTarget)
      if (encoded) parts.push({ type: 'image_url', image_url: { url: encoded } })
      else parts.push({ type: 'text', text: '（图片附件无法读取，请重新上传。）' })
    }
  }

  if (parts.length === 0) return ''
  if (parts.every((part) => part.type === 'text')) {
    return parts.map((part) => part.text).join('')
  }
  return parts
}

/**
 * Encode one durable image as a data URL.
 *
 * An image that cannot be read is reported to the model as a short text note
 * rather than silently dropped: a missing picture must not look like the
 * question was never sent with one.
 *
 * @param {any} ref the image attachment reference.
 * @param {any} source the Host attachment service or its lazy getter.
 * @param {AbortSignal} [signal] cancellation.
 * @returns {Promise<string|null>} the data URL, or null when unreadable.
 */
async function encodeImage(ref, source, signal, attachmentBudget, legacyImageTarget) {
  try {
    signal?.throwIfAborted()
    const remaining = MAX_ATTACHMENT_BYTES - attachmentBudget.bytes
    if (remaining <= 0 || (Number.isFinite(ref.bytes) && ref.bytes > remaining)) throw new GatewayError('图片附件总大小超过限制', { status: 413, code: 'INVALID_REQUEST' })
    // The plugin resolves the optional service lazily from the active Host context.
    const attachments = typeof source === 'function' ? source() : source
    const encode = (data, mediaType) => {
      const bytes = Buffer.from(data)
      if (!bytes.byteLength || typeof mediaType !== 'string' || !/^image\/\S+$/i.test(mediaType)) return null
      attachmentBudget.bytes += bytes.byteLength
      if (attachmentBudget.bytes > MAX_ATTACHMENT_BYTES) throw new GatewayError('图片附件总大小超过限制', { status: 413, code: 'INVALID_REQUEST' })
      return `data:${mediaType};base64,${bytes.toString('base64')}`
    }
    if (typeof attachments?.readImageRequest === 'function') {
      // Ask for the image at its stored size: the gateway does its own
      // resizing, and a second downscale here would only lose detail.
      const read = await waitWithSignal(attachments.readImageRequest(ref, imageTarget(ref, remaining, legacyImageTarget), signal), signal)
      return encode(read.data, read.mediaType ?? ref.mediaType)
    }
    if (typeof attachments?.readImage === 'function') {
      const read = await waitWithSignal(attachments.readImage(ref, signal), signal)
      return encode(read.data, read.mediaType ?? ref.mediaType)
    }
  } catch (error) {
    signal?.throwIfAborted()
    if (error instanceof GatewayError ||
        typeof error === 'object' && error !== null && 'name' in error && error.name === 'AbortError') throw error
    return null
  }
  return null
}

/**
 * Convert one Host tool schema into the gateway's function-tool form.
 * @param {any} tool Host tool schema.
 * @returns {object} gateway tool schema.
 */
function toGatewayTool(tool) {
  return {
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description ?? '',
      parameters: tool.parameters ?? { type: 'object', properties: {} },
    },
  }
}

/**
 * Turn a thrown error into a Host failure.
 *
 * The gateway's queue codes are translated rather than relayed, because the
 * upstream text names a business code and not what the user should do.
 * @param {any} error the thrown error.
 * @returns {{message: string, code: string, status?: number, providerCode?: string, providerType?: string}} Host failure facts.
 */
function describeFailure(error, channel) {
  if (error instanceof GatewayError) {
    const { code: original, status } = error
    const dedicated = original && (original === CONTEXT_WINDOW_EXCEEDED_CODE || (error.providerCode === undefined &&
      ['INVALID_MODEL_CONTEXT', 'INVALID_RESPONSE', 'ACCOUNT_POOL_EMPTY', 'ACCOUNT_POOL_UNAVAILABLE'].includes(original)))
    const retryCode = original && RETRYABLE_CODES.includes(original) ? original : undefined
    const transientCode = providerRetryCode({ message: error.message, code: error.providerCode ?? error.code, type: error.providerType })
    const code = dedicated ? original
      : status === 429 ? 'RATE_LIMITED'
      : status !== undefined && status >= 400 && status < 500 ? 'INVALID_REQUEST'
      : status !== undefined && status >= 500 ? 'PROVIDER_ERROR'
      : transientCode ?? (error.retryable
        ? retryCode ?? 'REQUEST_FAILED'
        : retryCode ? 'INVALID_RESPONSE' : original ?? 'INVALID_RESPONSE')
    const providerCode = error.providerCode ?? (error.providerType === undefined && error.code !== code ? error.code : undefined)
    return {
      message: error.message,
      code,
      ...(error.status ? { status: error.status } : {}),
      ...(providerCode === undefined ? {} : { providerCode }),
      ...(error.providerType === undefined ? {} : { providerType: error.providerType }),
    }
  }
  if (error?.name === 'AbortError') {
    return { message: `${channel}请求意外中断，请重试`, code: 'REQUEST_FAILED' }
  }
  return { message: error?.message ?? String(error), code: 'REQUEST_FAILED' }
}

/** Re-export so the Host half can name the identity helper without a second import. */
export { parseIdentity }
