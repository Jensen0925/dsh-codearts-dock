// @ts-nocheck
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

import { GatewayError, MadaoClient } from './gateway.js'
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
    return { kind: 'error', failure: { message: '码道驿站已卸载或重载，请确认插件启用后继续', code: 'PLUGIN_UNLOADED' } }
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
  const cancelled = new Promise((_resolve, reject) => {
    onAbort = () => reject(Object.assign(new Error('已取消'), { name: 'AbortError' }))
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  })
  return Promise.race([work, cancelled]).finally(() => signal.removeEventListener('abort', onAbort))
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

function assertHostContext(model) {
  if (supportsHostContext(model)) return
  const message = `${model.name}：当前宿主默认压缩预算至少需要 128K 上下文（${MIN_CONTEXT_WINDOW} tokens），当前仅为 ${model.context}。请恢复默认上下文或选择更大窗口模型。`
  const code = 'INVALID_MODEL_CONTEXT'
  // Host normalization accepts an adapter-owned data snapshot for thrown failures.
  throw Object.assign(new GatewayError(message, { status: 422, code }), {
    failure: Object.freeze({ message, code, status: 422 }),
  })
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
function acquireBusySession(client, ownerSignal, sessions = sessionHeartbeats) {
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
  return () => {
    if (released) return
    released = true
    if (--state.active === 0) enqueue('idle')
  }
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
  async resolveModel(provider, modelId) {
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

  /** Bind model metadata and dispatch to one adapter generation. */
  async prepareCall(provider, modelId) {
    const resolved = await this.resolveModel(provider, modelId)
    return {
      model: resolved,
      stream: (options) => this.stream(options),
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
  async *stream(options) {
    const caller = options.signal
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
    assertHostContext(this.#effective(this.deps.catalog.find(this.#canonicalId(options.model))))
    const binding = this.deps.accountPool?.bind(liveSignal, options.model)
    let resolved
    try {
      options.signal?.throwIfAborted()
      resolved = await waitWithSignal(binding ? binding.resolve() : this.deps.credentials.resolve(), options.signal)
      options.signal?.throwIfAborted()
    } catch (error) {
      const reason = interruption(options.signal, owner, this.channel)
      if (reason) { yield this.#finish(reason, 'credentials'); return }
      this.#reportError(error, 'credentials')
      // Credential resolution has always rejected stream acquisition directly.
      throw error
    }

    // Only retry before any observable output; a partially streamed reply is never replayed.
    while (true) {
      const client = await this.#client(resolved)
      let failure
      let finishChunk
      let emitted = false
      let hasOutput = false
      const onDispatch = () => {
        try { this.deps.onRequest?.({ source: resolved.source, accountId: resolved.accountId }) } catch {}
      }
      for await (const chunk of this.#streamAttempt(options, caller, client, error => { failure = error }, onDispatch)) {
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
      if (!emitted && !liveSignal?.aborted) {
        let next
        try { next = await waitWithSignal(Promise.resolve(binding?.next(failure)), liveSignal) } catch {
          // A failed backup credential exchange retains the original provider error.
        }
        const reason = interruption(liveSignal, lifetimeOwner, this.channel)
        if (reason) { yield this.#finish(reason, 'credentials'); return }
        if (next) { options = { ...options, signal: liveSignal }; resolved = next; continue }
      } else if (!liveSignal?.aborted) binding?.recordFailure?.(failure)
      // Keep usage attributed to its account, but usage alone is not reply
      // content and must not block the Host's independent retry policy.
      const detail = finishChunk.reason.failure
      if (hasOutput && RETRYABLE_CODES.includes(detail.code)) detail.code = 'STREAM_CLOSED'
      if (!caller?.aborted) this.#reportError(failure, phase)
      yield finishChunk
      return
    }
  }

  async *#streamAttempt(options, caller, client, onFailure, onDispatch) {
    const modelId = this.#canonicalId(options.model)
    const model = this.#effective(this.deps.catalog.find(modelId))
    assertHostContext(model)

    /** @type {number} */ let nextIndex = 0
    // Only contiguous deltas belong to the same text or reasoning block.
    let contentBlock
    let sawText = false
    let sawReasoning = false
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
    let sawToolCall = false
    /** Finish reason seen on the wire, emitted once the stream settles. */
    let pendingFinish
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

    const closeAll = function* () {
      yield* closeContent()
      for (const [callIndex, blockIndex] of toolBlocks) {
        const name = toolNames.get(callIndex)
        const args = toolArgs.get(callIndex)
        if (typeof name !== 'string' || name.trim() === '' || typeof args !== 'string' || args === '') continue
        if (parseToolArguments(args) === undefined) continue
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
        maxTokens: options.maxTokens ?? model?.maxOutput,
        temperature: options.temperature,
        ...(options.stop ? { stop: options.stop } : {}),
        ...(options.tools && options.tools.length > 0
          ? { tools: options.tools.map(toGatewayTool) }
          : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        signal: options.signal,
        onDispatch: () => {
          detachPreparation?.()
          onDispatch()
        },
      }

      // The heartbeat only optimises the gateway's session quota; it must not
      // hold a model request behind a slow or unreachable heartbeat endpoint.
      if (typeof client.heartbeat === 'function') releaseSession = acquireBusySession(client, this.deps.chats?.controller.signal ?? owner, this.deps.chats?.heartbeats)

      // Injected transports have no separate gateway negotiation phase.
      if (!(client instanceof MadaoClient)) request.onDispatch()
      for await (const event of cancellableEvents(client.streamChat(request), options.signal)) {
        options.signal?.throwIfAborted()

        const content = [event.text, event.reasoning, ...(event.toolCalls ?? []).flatMap(call => [call?.function?.name, call?.function?.arguments])]
        completionBytes += content.reduce((bytes, value) => bytes + (typeof value === 'string' ? Buffer.byteLength(value, 'utf8') : 0), 0)
        if (completionBytes > MAX_COMPLETION_BYTES) throw new GatewayError(`${this.channel}回复超过总大小限制`, { code: 'INVALID_RESPONSE' })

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
          if (type === 'text') sawText = true
          else sawReasoning = true
          contentBlock.text += text
          yield { type: `${type}-delta`, index: contentBlock.index, text }
        }

        if (event.toolCalls?.length) {
          sawToolCall = true
          for (const [position, delta] of event.toolCalls.entries()) {
            options.signal?.throwIfAborted()
            if (!delta || typeof delta !== 'object' || Array.isArray(delta) ||
              (delta.index !== undefined && (!Number.isSafeInteger(delta.index) || delta.index < 0))) {
              throw new GatewayError(`${this.channel}返回了无效的工具调用索引`, { code: 'INVALID_RESPONSE' })
            }
            if (delta.id != null && delta.id !== '' && (typeof delta.id !== 'string' || delta.id.trim() === '')) {
              throw new GatewayError(`${this.channel}返回了无效的工具调用标识`, { code: 'INVALID_RESPONSE' })
            }
            let callIndex = delta.index
            if (callIndex === undefined && delta.id) {
              callIndex = toolIndexes.get(delta.id)
              if (callIndex === undefined) {
                callIndex = position
                while (seenToolCalls.has(callIndex)) callIndex++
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

        // The gateway's own order is text/reasoning, then `finish`, then the
        // `usage` frame, then `[DONE]`. Returning on `finish` would therefore
        // discard the token counts, so the reason is recorded and the finish
        // chunk is emitted once the stream is actually over.
        if (event.finish) {
          pendingFinish = mapFinishReason(event.finish, sawToolCall, this.channel)
        }

        if (event.done) break
      }

      // Token exhaustion can cut through a name or JSON argument. Preserve that
      // finish reason so the Host assembler discards the truncated tool calls.
      if (pendingFinish?.kind !== 'max-tokens') {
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
      }

      // Reasoning alone does not establish why visible output is absent. Keep
      // diagnostics out of assistant text and preserve the provider's content.
      if (
        !sawText &&
        sawReasoning &&
        !sawToolCall &&
        (pendingFinish === undefined || pendingFinish.kind === 'stop')
      ) {
        throw new GatewayError(`${this.channel}回复仅包含思考，未收到正文或工具调用`, { code: 'INVALID_RESPONSE' })
      }

      // Settle: close open blocks, then finish with whatever reason arrived.
      yield* closeAll()
      options.signal?.throwIfAborted()
      yield {
        type: 'finish',
        reason: pendingFinish ?? (sawToolCall ? { kind: 'tool-calls' } : { kind: 'stop' }),
      }
    } catch (error) {
      const reason = interruption(options.signal, owner, this.channel)
      if (!reason) onFailure(error)
      yield* closeAll()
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
  async #client(resolved) {
    // A provider can bind its own transport directly, without a CodeArts session.
    if (resolved.client) return resolved.client
    const key = { ...resolved.key }
    const gateway = this.deps.gateway?.()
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
  /** @type {Array<object>} */
  const messages = []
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
            type: 'function',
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

  const parts = []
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
    if (error instanceof GatewayError || error?.name === 'AbortError') throw error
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
 * Map an upstream finish reason onto the Host vocabulary.
 * @param {string} finish upstream reason.
 * @param {boolean} sawToolCall whether any tool call was streamed.
 * @returns {any} Host finish reason.
 */
function mapFinishReason(finish, sawToolCall, channel) {
  switch (finish) {
    case 'tool_calls':
    case 'tool-calls':
    case 'function_call':
      if (!sawToolCall) throw new GatewayError(`${channel}声明了工具调用完成，但未返回工具调用`, { code: 'INVALID_RESPONSE' })
      return { kind: 'tool-calls' }
    case 'error':
      throw new GatewayError(`${channel}上游报告对话失败`, { code: 'INVALID_RESPONSE' })
    case 'length':
    case 'max-tokens':
    case 'max_tokens':
      return { kind: 'max-tokens' }
    case 'content_filter':
      return { kind: 'stop' }
    default:
      // Some gateways report `stop` even for a tool-call turn.
      return sawToolCall ? { kind: 'tool-calls' } : { kind: 'stop' }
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
    const dedicated = error.code === CONTEXT_WINDOW_EXCEEDED_CODE || (error.providerCode === undefined &&
      ['INVALID_MODEL_CONTEXT', 'INVALID_RESPONSE', 'ACCOUNT_POOL_EMPTY', 'ACCOUNT_POOL_UNAVAILABLE'].includes(error.code))
    const transientCode = providerRetryCode({ message: error.message, code: error.providerCode ?? error.code, type: error.providerType })
    const code = dedicated ? error.code
      : error.status === 429 ? 'RATE_LIMITED'
      : error.status >= 400 && error.status < 500 ? 'INVALID_REQUEST'
      : error.status >= 500 ? 'PROVIDER_ERROR'
      : transientCode ?? (error.retryable
        ? (['REQUEST_FAILED', 'PROVIDER_ERROR', 'RATE_LIMITED'].includes(error.code) ? error.code : 'REQUEST_FAILED')
        : ['REQUEST_FAILED', 'PROVIDER_ERROR', 'RATE_LIMITED'].includes(error.code) ? 'INVALID_RESPONSE'
        : error.code ?? 'INVALID_RESPONSE')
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
