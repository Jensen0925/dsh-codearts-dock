import { GatewayError } from '../gateway.js'
import { readResponseText, ResponseSizeError } from '../http-response.js'
import { accountSwitchReason } from '../pool.js'
import { StreamCompletion } from '../protocol/completion.js'
import { parseStreamEvent, splitSseEvents, SseDecoder, type ParsedEvent } from '../protocol/sse.js'
import { CONTEXT_WINDOW_EXCEEDED_CODE, providerFailureCode, providerRetryCode, readProviderFailure } from '../provider-errors.js'
import { catalogFailure, catalogRows, disabledVersion } from './contract.js'

const MAX_CATALOG_BYTES = 8 * 1024 * 1024
const MAX_CHAT_BYTES = 32 * 1024 * 1024
const MAX_STREAM_BYTES = 64 * 1024 * 1024
export const MODEL_DISABLED_CODE = 'ModelArts.81004'
export const MODEL_DISABLED_MESSAGE = '果办未启用该模型服务，请重读模型目录并选择其他可用模型'
export const MODEL_NOT_FOUND_CODE = 'ModelArts.81009'
export const MODEL_NOT_FOUND_MESSAGE = '果办模型不存在，请检查模型可用性并选择其他模型'

// Older hosts and standalone probes may lack the optional LLM package.
// Resolve the helper once but let the host read its launcher suffix per call.
let attributionHeaders: (() => Record<string, string>) | undefined
try {
  ;({ attributionHeaders } = await import('@deepseek-ai/dsh-llm'))
} catch { /* Standalone fetch retains its own default user agent. */ }

// Only errors constructed here may cross the transport boundary. Even a Fetch
// implementation's error text can include a URL, credentials or request body.
class OfficeAceError extends GatewayError {
  switchAccount = false
}

// A redacted 402 or 429 alone cannot distinguish account limits from model limits.
export function canSwitchAccount(error: unknown) {
  return error instanceof OfficeAceError && error.switchAccount
}

function invalidResponse(message: string) {
  return new OfficeAceError(message, { code: 'INVALID_RESPONSE' })
}

/** The entered API root includes its version prefix, if one is required. */
export function normalizeOfficeAceBaseUrl(input: string): string {
  const value = typeof input === 'string' ? input.trim() : ''
  const url = value.length <= 2048 ? URL.parse(value) : null
  if (!url || !/^https?:\/\/[^/@]+(?:\/|$)/i.test(value) ||
    /[\\?#\s\u0000-\u001f\u007f]/.test(value) || url.username || url.password ||
    (url.protocol === 'http:' && !/^(?:localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(url.hostname))) {
    throw new OfficeAceError('请填写不含用户名、密码、查询参数或片段的 HTTPS API 根地址，只有本机回环地址可使用 HTTP', { code: 'INVALID_REQUEST' })
  }
  return url.href.replace(/\/+$/, '')
}

export function validateOfficeAceApiKey(input: string): string {
  const key = typeof input === 'string' ? input.trim() : ''
  if (!/^[\x21-\x7e]{1,8192}$/.test(key)) {
    throw new OfficeAceError('请填写有效的果办 API Key，无需附加 Bearer 前缀', { code: 'INVALID_REQUEST' })
  }
  return key
}

// The subscription service assigns a gateway per account. Native credentials
// must never be usable on the user-configurable OpenAI endpoint.
export function nativeModelRoot(value: unknown) {
  const raw = typeof value === 'string' ? value.trim() : ''
  if (!/^(?:https:\/\/)?(?:(?:modelgw-[a-z0-9-]+\.)?officeace\.cn-southwest-2\.huaweicloud-agentarts\.com|api\.modelarts-maas\.com)(?:\/v2)?\/?$/i.test(raw)) {
    throw new OfficeAceError('果办返回的模型服务地址不受支持，未发送模型授权信息', { code: 'INVALID_RESPONSE' })
  }
  return 'https://' + raw.toLowerCase().replace(/^https:\/\//, '').split('/')[0] + '/v2'
}

type ClientOptions = {
  baseUrl: string
  fetch?: typeof fetch
  requestTimeoutMs?: number
  streamTimeoutMs?: number
  streamIdleTimeoutMs?: number
  streamFinishTimeoutMs?: number
} & ({ apiKey: string } | { appKey: string; appSecret: string })

type ChatRequest = {
  model: string
  messages: readonly object[]
  maxTokens?: number
  temperature?: number
  stop?: string | string[]
  tools?: readonly object[]
  reasoningEffort?: string
  signal?: AbortSignal
}

/** Classify the original facts locally, then return only fixed diagnostics. */
function providerError(value: unknown, status?: number, native = false) {
  if (typeof value === 'string') {
    try { value = JSON.parse(value) } catch { /* Plain text error. */ }
  }
  const failure = readProviderFailure(value)
  const envelope = value as { scope?: unknown; error?: { scope?: unknown } } | null
  const scopes = [envelope?.error?.scope, envelope?.scope].filter(scope => scope != null)
    .map(scope => typeof scope === 'string' ? scope.trim().toLowerCase() : '')
  const http = status ? `（HTTP ${status}）` : ''
  const error = (message: string, code: string, retryable = false) =>
    new OfficeAceError(message + http, { status, code, retryable })
  const facts = [failure.code, failure.type].map(value => value?.trim().toLowerCase())
  // A disabled model can also have type "Forbidden". Keep only the known
  // business code, never an arbitrary code or message from the response.
  if (native && (status === 403 || status === undefined) && failure.code === MODEL_DISABLED_CODE) {
    return new OfficeAceError(MODEL_DISABLED_MESSAGE, { status, code: 'INVALID_REQUEST', providerCode: MODEL_DISABLED_CODE })
  }
  if (native && (status === 404 || status === undefined) && failure.code === MODEL_NOT_FOUND_CODE) {
    return new OfficeAceError(MODEL_NOT_FOUND_MESSAGE, { status, code: 'INVALID_REQUEST', providerCode: MODEL_NOT_FOUND_CODE })
  }
  if (status === 401 || status === 403 || facts.some(value => value && /^(authentication_error|unauthorized|invalid_api_key|permission_denied|forbidden)$/.test(value))) {
    if (native) return error(status === 403 ? '果办拒绝访问，请检查订阅和模型权限' : '果办模型授权无效，请重新登录', 'INVALID_API_KEY')
    return error('果办授权无效或权限不足，请检查 API Key 和服务权限', 'INVALID_API_KEY')
  }
  if (providerFailureCode(failure) === CONTEXT_WINDOW_EXCEEDED_CODE) {
    return error('果办模型的上下文长度超出限制', CONTEXT_WINDOW_EXCEEDED_CODE)
  }
  // Some gateways send "account_quota_exceeded" as separate scope and code fields.
  const scope = scopes[0]
  const accountScope = ['account', 'user', 'tenant'].includes(scope) && scopes.every(value => value === scope)
  const quota = facts.some(value => value && /^(insufficient_quota|payment_required|billing_hard_limit_reached)$/.test(value))
    || accountScope && facts.some(value => value === 'quota_exceeded' || value === 'quota_exhausted')
  const transient = providerRetryCode(failure)
  // A compatible gateway can require a paid plan for a particular model.
  // Do not let the shared pool's generic 402 fallback replay that request.
  const limitStatus = status ?? (transient === 'RATE_LIMITED' ? 429 : undefined)
  const reason = (!scopes.length || accountScope) && !facts.includes('subscription_required') && accountSwitchReason({
    ...failure, scope, status: limitStatus === 402 ? undefined : limitStatus,
    providerType: failure.type, providerCode: quota ? 'INSUFFICIENT_BALANCE' : undefined,
  })
  if (reason === 'insufficient' || reason === 'rate_limited') {
    const denied = reason === 'insufficient' ? error('果办账号额度不足', 'INSUFFICIENT_QUOTA')
      : error('果办账号请求频率过高', 'RATE_LIMITED', true)
    denied.switchAccount = true
    return denied
  }
  if (status === 402) return error('果办网关要求付费，请检查套餐与模型权限', 'INVALID_REQUEST')
  if (status === 429 || (status === undefined && transient === 'RATE_LIMITED')) return error('果办网关限流，请稍后重试', 'RATE_LIMITED', true)
  if (status === 404) return error('果办接口或模型不存在，请检查 API 根地址和模型名称', 'INVALID_REQUEST')
  if ((status ?? 0) >= 500 || transient === 'PROVIDER_ERROR') return error('果办服务暂时不可用', 'PROVIDER_ERROR', true)
  return error('果办网关拒绝请求，请检查模型与参数', 'INVALID_REQUEST')
}

/** Bound both the entire operation and each pending read, including injected
 * transports which do not implement AbortSignal or settle cancel(). */
function operation(caller: AbortSignal | undefined, timeout: number) {
  const controller = new AbortController()
  const signal = caller ? AbortSignal.any([caller, controller.signal]) : controller.signal
  const timer = setTimeout(() => controller.abort(), timeout)
  signal.addEventListener('abort', () => clearTimeout(timer), { once: true })
  return {
    signal,
    async wait<T>(work: Promise<T>, idle?: number, discard?: (value: T) => void): Promise<T> {
      let abort!: () => void
      const stopped = new Promise<never>((_resolve, reject) => {
        abort = () => reject(signal.reason)
        if (signal.aborted) abort()
        else signal.addEventListener('abort', abort, { once: true })
      })
      const limit = idle === undefined ? undefined : setTimeout(() => controller.abort(), idle)
      try {
        const value = await Promise.race([work, stopped])
        signal.throwIfAborted()
        return value
      } catch (error) {
        // A fetch may resolve before or after cancellation wins the race.
        if (discard) void work.then(discard).catch(() => {})
        throw error
      } finally {
        clearTimeout(limit)
        signal.removeEventListener('abort', abort)
      }
    },
    failure(error: unknown) {
      if (caller?.aborted) return new DOMException('已取消', 'AbortError')
      // The footer deadline may have closed the reader after a final choice.
      // A known invalid completion remains non-retryable in that case.
      if (error instanceof OfficeAceError) return error
      if (controller.signal.aborted) return new OfficeAceError('等待果办网关响应超时', { code: 'REQUEST_FAILED', retryable: true })
      if (error instanceof ResponseSizeError) return invalidResponse('果办网关响应超过大小限制')
      return new OfficeAceError('无法连接果办网关或连接意外中断', { code: 'REQUEST_FAILED', retryable: true })
    },
    close() { clearTimeout(timer); controller.abort() },
  }
}

function discardResponse(response: Response) {
  void response.body?.cancel().catch(() => {})
}

function frameData(lines: string[]) {
  return lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).replace(/^ /, '')).join('\n')
}

// Even a non-2xx chat response can contain ordinary SSE frames before its
// error. Only explicit error events may supply provider facts; ping, usage,
// content and [DONE] frames cannot establish model or account failures.
function errorPayload(text: string) {
  if (!/^(?:data:|event:|:)/m.test(text)) return text
  const { blocks, rest } = splitSseEvents(text)
  for (const block of [...blocks, rest]) {
    const lines = block.split(/\r\n|[\r\n]/)
    const data = frameData(lines)
    if (!data) continue
    const isError = lines.some(line => /^event:\s*error\s*$/.test(line))
    try {
      if (parseStreamEvent(data, isError ? 'error' : '').error) return data
    } catch { /* Malformed frames do not establish a provider classification. */ }
  }
  return undefined
}

function parseFrame(block: string, native: boolean): ParsedEvent {
  const lines = block.split(/\r\n|[\r\n]/)
  const payload = frameData(lines)
  const isError = lines.some(line => /^event:\s*error\s*$/.test(line))
  if (!payload && !isError && lines.every(line => /^(?::|event:|id:|retry:|data:|$)/.test(line))) return {}
  const data = payload || block.trim()
  let event: ParsedEvent
  try {
    event = parseStreamEvent(data, isError ? 'error' : '')
  } catch {
    throw invalidResponse('果办对话流包含无效的数据帧')
  }
  // Classify the original provider payload only on the error path.
  if (event.error) throw providerError(data, event.errorStatus, native)
  return event
}

function encodeChat(request: ChatRequest) {
  let body: string
  try {
    body = JSON.stringify({
      model: request.model, messages: request.messages, stream: true,
      stream_options: { include_usage: true },
      max_tokens: request.maxTokens, temperature: request.temperature, stop: request.stop,
      tools: request.tools?.length ? request.tools : undefined,
      reasoning_effort: request.reasoningEffort === 'off' ? 'none' : request.reasoningEffort,
    })
  } catch {
    throw new OfficeAceError('果办对话请求无法转换为 JSON', { code: 'INVALID_REQUEST', status: 400 })
  }
  if (Buffer.byteLength(body) > MAX_CHAT_BYTES) throw new OfficeAceError('果办对话请求超过大小限制', { code: 'INVALID_REQUEST', status: 413 })
  return body
}

/** User-supplied bearer gateway or an account-bound OfficeAce model service. */
export class OfficeAceClient {
  readonly #baseUrl: string
  readonly #authorization: string
  readonly #native: boolean
  readonly #fetch: typeof fetch
  readonly #requestTimeoutMs: number
  readonly #streamTimeoutMs: number
  readonly #streamIdleTimeoutMs: number
  readonly #streamFinishTimeoutMs: number

  constructor(options: ClientOptions) {
    if ('apiKey' in options) {
      this.#native = false
      this.#baseUrl = normalizeOfficeAceBaseUrl(options.baseUrl)
      this.#authorization = 'Bearer ' + validateOfficeAceApiKey(options.apiKey)
    } else {
      this.#native = true
      this.#baseUrl = nativeModelRoot(options.baseUrl)
      if (![options.appKey, options.appSecret].every(v => typeof v === 'string' && /^[\x21-\x7e]{1,8192}$/.test(v)) || options.appKey.includes(':')) {
        throw invalidResponse('果办模型授权信息无效，请重新登录')
      }
      this.#authorization = 'Basic ' + Buffer.from(options.appKey + ':' + options.appSecret).toString('base64')
    }
    this.#fetch = options.fetch ?? globalThis.fetch
    this.#requestTimeoutMs = options.requestTimeoutMs ?? 30_000
    this.#streamTimeoutMs = options.streamTimeoutMs ?? 900_000
    this.#streamIdleTimeoutMs = options.streamIdleTimeoutMs ?? 300_000
    this.#streamFinishTimeoutMs = options.streamFinishTimeoutMs ?? 1000
  }

  async #request(op: ReturnType<typeof operation>, body?: string) {
    const chat = body !== undefined
    const idle = chat ? this.#streamIdleTimeoutMs : undefined
    // Huawei Cloud MaaS publishes the catalog outside its OpenAI chat prefix.
    // Keep every custom endpoint on the exact API root the user authorized.
    const root = !chat && this.#baseUrl === 'https://api.modelarts-maas.com/openai/v1'
      ? 'https://api.modelarts-maas.com/v1' : this.#baseUrl
    op.signal.throwIfAborted()
    let attribution
    try { attribution = attributionHeaders?.() } catch {
      throw new OfficeAceError('Harness 的请求标识无效，请检查 DSH_USER_AGENT_SUFFIX', { code: 'INVALID_REQUEST' })
    }
    const response = await op.wait(this.#fetch(root + (chat ? '/chat/completions' : '/models'), {
      method: chat ? 'POST' : 'GET',
      headers: {
        ...attribution,
        Authorization: this.#authorization,
        Accept: chat ? 'text/event-stream' : 'application/json',
        ...(chat ? { 'Content-Type': 'application/json' } : {}),
      },
      body, signal: op.signal, redirect: 'error', credentials: 'omit',
    }), idle, discardResponse)
    if (response.redirected || response.status >= 300 && response.status < 400) {
      discardResponse(response)
      throw invalidResponse('果办网关不允许重定向，请直接填写目标 API 根地址')
    }
    if (response.status === 202 || response.status === 206) {
      discardResponse(response)
      throw invalidResponse('果办网关未返回完整结果，请稍后重试')
    }
    if (!response.ok) {
      if (this.#native && response.status === 401) {
        discardResponse(response)
        throw providerError(null, response.status, true)
      }
      let text = ''
      const signal = this.#native && response.status === 403 ? AbortSignal.any([op.signal, AbortSignal.timeout(3000)]) : op.signal
      try { text = await op.wait(readResponseText(response, 64 * 1024, signal), idle) }
      catch { op.signal.throwIfAborted() }
      throw providerError(chat ? errorPayload(text) : text, response.status, this.#native)
    }
    return response
  }

  async listModels(signal?: AbortSignal): Promise<Record<string, unknown>[]> {
    const rows = await this.catalogEntries(signal)
    return this.#native ? rows.filter(row => !disabledVersion(row)) : rows
  }

  /** Retain withdrawals until the account can distinguish them from an invalid empty catalog. */
  async catalogEntries(signal?: AbortSignal): Promise<Record<string, unknown>[]> {
    const op = operation(signal, this.#requestTimeoutMs)
    try {
      const response = await this.#request(op)
      const text = await readResponseText(response, MAX_CATALOG_BYTES, op.signal)
      let catalog
      try { catalog = JSON.parse(text) } catch { throw invalidResponse('果办模型目录不是有效的 JSON') }
      if (catalogFailure(catalog)) throw providerError(catalog, undefined, this.#native)
      const rows = catalogRows(catalog, this.#native)
      if (!rows) throw invalidResponse('果办网关未返回有效的模型目录')
      return rows
    } catch (error) {
      throw op.failure(error)
    } finally {
      op.close()
    }
  }

  async *streamChat(request: ChatRequest): AsyncGenerator<ParsedEvent> {
    const op = operation(request.signal, this.#streamTimeoutMs)
    try {
      op.signal.throwIfAborted()
      const response = await this.#request(op, encodeChat(request))
      if (!response.body) throw invalidResponse('果办网关未返回对话流')
      yield* this.#readStream(op, response.body.getReader(), request.signal)
    } catch (error) {
      throw op.failure(error)
    } finally {
      op.close()
    }
    // Release the reader and all deadlines before the consumer stops pulling.
    yield { done: true }
  }

  async *#readStream(op: ReturnType<typeof operation>, reader: ReadableStreamDefaultReader<Uint8Array>, caller?: AbortSignal): AsyncGenerator<ParsedEvent> {
    const decoder = new TextDecoder('utf-8', { fatal: true })
    const frames = new SseDecoder()
    let bytes = 0
    const completion = new StreamCompletion(detail => invalidResponse('果办' + detail))
    let drainUntil = Infinity
    let eof = false
    // The consumer may stop at a yielded chunk and never resume the generator.
    let released = false
    const release = () => {
      if (released) return
      released = true
      if (!eof) void reader.cancel().catch(() => {})
      reader.releaseLock()
    }
    op.signal.addEventListener('abort', release, { once: true })
    try {
      while (!eof) {
        op.signal.throwIfAborted()
        const remaining = drainUntil - performance.now()
        if (remaining <= 0) break
        let item
        try { item = await op.wait(reader.read(), Math.min(remaining, this.#streamIdleTimeoutMs)) }
        catch (error) {
          // Once finish_reason arrived a missing usage footer cannot justify a retry.
          if (completion.finished && !caller?.aborted) break
          throw error
        }
        eof = item.done
        bytes += item.value?.byteLength ?? 0
        if (bytes > MAX_STREAM_BYTES) throw invalidResponse('果办对话流超过大小限制')
        let blocks: string[]
        try { blocks = frames.push(eof ? decoder.decode() : decoder.decode(item.value, { stream: true })) }
        catch { throw invalidResponse('果办对话流编码无效或单帧过大') }
        if (eof) {
          const tail = frames.finish().trim()
          if (tail) blocks.push(tail)
        }
        for (const block of blocks) {
          op.signal.throwIfAborted()
          const event = parseFrame(block, this.#native)
          completion.observe(event)
          if (event.done) {
            completion.result()
            return
          }
          if (Object.keys(event).length) yield event
          if (event.finish) {
            drainUntil = performance.now() + this.#streamFinishTimeoutMs
          }
        }
      }
      caller?.throwIfAborted()
      if (!completion.finished) throw new OfficeAceError('果办对话流意外结束，未收到完成信号', { code: 'REQUEST_FAILED', retryable: true })
      completion.result()
    } finally {
      op.signal.removeEventListener('abort', release)
      release()
    }
  }
}
