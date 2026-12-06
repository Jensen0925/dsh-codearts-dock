// @ts-nocheck
/**
 * The 码道 (CodeArts Agent) gateway client.
 *
 * One chat request draws on all three layers:
 *
 *   1. `SDK-HMAC-SHA256` signing over the AK/SK/STS triple
 *   2. a P-256 agreement that yields the SM4 session key
 *   3. an SM4-GCM sealed request body with a per-chunk decrypted SSE stream
 *
 * The wire format is not a JSON envelope. The ciphertext travels in the raw
 * body as Base64 TEXT, and IV, tag, key id, and timestamp travel in
 * `X-Encrypt-*` headers:
 *
 *   Content-Type:      application/octet-stream
 *   X-Encrypt-Algo:    sm4-gcm
 *   X-Encrypt-Key-Id:  <keyId>
 *   X-Encrypt-Iv:      <base64>
 *   X-Encrypt-Tag:     <base64>
 *   X-Encrypt-Ts:      <epoch ms, also part of the request AAD>
 *   body:              <base64 ciphertext>
 *
 * The reply is an SSE stream whose frames are `iv:tag:ciphertext` triples,
 * each decrypted with AAD `${keyId}|${chunkIndex}`. The gateway signals that
 * by answering `x-encrypt-algo: sm4-gcm`; without that header the stream is
 * already plaintext.
 *
 * Base: https://snap-access.cn-north-4.myhuaweicloud.com
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { signRequest } from './protocol/sign.js'
import { completeKeyExchange, createEcdhPair, deriveRequestEnvelope, openChunk } from './protocol/crypto.js'
import { parseStreamEvent, SseDecoder } from './protocol/sse.js'
import { providerFailureCode, providerFailureSummary, readProviderFailure } from './provider-errors.js'

/** The gateway root used when configuration names none. */
export const DEFAULT_GATEWAY = 'https://snap-access.cn-north-4.myhuaweicloud.com'

/** Chat completions (sealed body, streamed and sealed response). */
export const CHAT_PATH = '/api/v2/chat/completions'
/** Session-key agreement. */
export const KEY_EXCHANGE_PATH = '/api/v1/security/key-exchange'
/** Plain (unsealed) JSON reads. */
export const MODELS_PATH = '/v1/model/builtin'
export const TENANT_SETTINGS_PATH = '/v1/llm/tenant/settings'
export const THIRD_PARTY_MODELS_PATH = '/v1/third-party-model/model/list'
export const THINKING_VARIANTS_PATH = '/v1/model/thinking-variants'
export const CREDIT_STATISTICS_PATH = '/snap-manager/v1/statistics/plugin'
export const ROLES_PATH = '/snap-manager/v1/member/roles'
/** Stable Huawei Cloud user identity, independent of temporary access keys. */
export const CURRENT_USER_PATH = '/snap-manager/v1/current/user'
export const BENEFITS_PATH = '/v1/ops/delivery?channel=IDE'
export const BENEFIT_CLAIM_PATH = '/v1/ops/claim'
export const HEARTBEAT_PATH = '/snap-manager/v1/chat-session/heartbeat'

/** Renew the session key this long before it expires. */
const REFRESH_MARGIN_MS = 300_000
/** Fail a provider stream after five minutes without response progress. */
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 300_000
/** Bound catalog, balance and other plain reads, including their response body. */
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000

/**
 * Headers every request to this gateway must carry. Each one is required:
 * omitting `Agent-Type` or `x-language` answers HTTP 400 with no explanation.
 */
const BUSINESS_HEADERS = {
  'Agent-Type': 'PromptCenter',
}

/**
 * The client identity asserted to the gateway. These mirror the official
 * CodeArts Agent extension — product names and version numbers, not secrets.
 */
const DEFAULT_IDENTITY = {
  pluginName: 'codemate_vscode',
  pluginVersion: '26.11.100',
  ideName: 'VSCode',
  ideVersion: '26.11.100',
  userAgent: 'ai-sdk/provider-utils/4.0.21 runtime/bun/1.3.14',
}

/** An upstream failure carrying the HTTP status and the gateway's own text. */
export class GatewayError extends Error {
  /** HTTP response status when one was received. */
  status?: number
  /** Upstream business code, when provided. */
  code?: string
  /** Original provider facts, retained when `code` is normalized for the Host. */
  providerCode?: string
  providerType?: string
  /** Whether retrying the failed operation could succeed. */
  retryable: boolean

  /**
   * @param {string} message human-readable failure.
   * @param {object} [details] failure facts.
   * @param {number} [details.status] HTTP status.
   * @param {string} [details.code] gateway business code.
   * @param {boolean} [details.retryable] whether a retry could succeed.
   */
  constructor(message: string, { status, code, providerCode, providerType, retryable = false }: { status?: number; code?: string; providerCode?: string; providerType?: string; retryable?: boolean } = {}) {
    super(message)
    this.name = 'GatewayError'
    this.status = status
    this.code = code
    this.providerCode = providerCode
    this.providerType = providerType
    this.retryable = retryable
  }
}

export class MadaoClient {
  /**
   * @param {object} options client options.
   * @param {{ak: string, sk: string, securityToken: string}} options.credentials the signed triple.
   * @param {string} [options.gateway] gateway root override.
   * @param {typeof fetch} [options.fetch] fetch implementation, for tests.
   * @param {object} [options.identity] client identity overrides.
   * @param {string} [options.language] language header value.
   * @param {string} [options.sessionId] fixed `user-session-id`.
   * @param {number} [options.streamIdleTimeoutMs] per-wait timeout while opening or reading a chat stream.
   * @param {number} [options.requestTimeoutMs] whole-operation deadline for plain JSON requests.
   */
  constructor(options) {
    this.gateway = (options.gateway ?? DEFAULT_GATEWAY).replace(/\/+$/, '')
    this.credentials = options.credentials
    this.fetch = options.fetch ?? globalThis.fetch.bind(globalThis)
    this.identity = { ...DEFAULT_IDENTITY, ...options.identity }
    this.language = options.language ?? 'zh-cn'
    this.streamIdleTimeoutMs = options.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS
    if (!Number.isFinite(this.streamIdleTimeoutMs) || this.streamIdleTimeoutMs <= 0 || this.streamIdleTimeoutMs > 2_147_483_647) {
      throw new RangeError('streamIdleTimeoutMs must be positive and at most 2147483647 milliseconds')
    }
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    if (!Number.isFinite(this.requestTimeoutMs) || this.requestTimeoutMs <= 0 || this.requestTimeoutMs > 2_147_483_647) {
      throw new RangeError('requestTimeoutMs must be positive and at most 2147483647 milliseconds')
    }
    this.sessionKey = null
    this.negotiating = null
    this.sessionId = options.sessionId ?? null

    // The gateway counts concurrent sessions per `user-session-id` with a
    // small ceiling (three). Without the header every request opens a new
    // session, and a handful of requests exhausts the quota permanently.
    // One stable value per credential keeps the plugin inside one session.
    this.defaultSessionId =
      this.sessionId ??
      `codearts-${createHash('sha256')
        .update(options.credentials.ak ?? 'default')
        .digest('hex')
        .slice(0, 16)}`
  }

  /** The identity headers the gateway requires on every call. */
  #identityHeaders() {
    return {
      ...BUSINESS_HEADERS,
      'x-language': this.language,
      'plugin-name': this.identity.pluginName,
      'plugin-version': this.identity.pluginVersion,
      'ide-name': this.identity.ideName,
      'ide-version': this.identity.ideVersion,
    }
  }

  // ── key agreement ────────────────────────────────────────────────────────

  /**
   * Return a usable session key, negotiating one when the cached key is
   * near expiry. Concurrent callers share a single negotiation.
   * @param {AbortSignal} [signal] cancel only this caller's wait.
   * @returns {Promise<{keyId: string, key: Buffer, expiresAt: number}>} the key.
   */
  async ensureSessionKey(signal?: AbortSignal) {
    signal?.throwIfAborted()
    if (this.sessionKey && Date.now() < this.sessionKey.expiresAt - REFRESH_MARGIN_MS) {
      return this.sessionKey
    }
    if (!this.negotiating) {
      this.negotiating = this.negotiate().finally(() => {
        this.negotiating = null
      })
    }
    // Each caller may stop waiting without cancelling an exchange shared by others.
    if (!signal) return this.negotiating
    let onAbort
    const cancelled = new Promise((_resolve, reject) => {
      onAbort = () => reject(Object.assign(new Error('已取消'), { name: 'AbortError' }))
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    })
    return Promise.race([this.negotiating, cancelled]).finally(() => signal.removeEventListener('abort', onAbort))
  }

  /** Run one P-256 agreement and cache its result. */
  async negotiate() {
    const controller = new AbortController()
    let timer
    const timeout = new Promise((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new GatewayError('等待码道会话密钥协商超时', { code: 'REQUEST_FAILED', retryable: true }))
        controller.abort()
      }, this.streamIdleTimeoutMs)
    })
    try {
      const session = await Promise.race([this.#exchangeSessionKey(controller.signal), timeout])
      this.sessionKey = session
      return session
    } finally {
      clearTimeout(timer)
    }
  }

  /** Fetch and derive one key; only a non-expired negotiation may update the cache. */
  async #exchangeSessionKey(signal) {
    const pathname = KEY_EXCHANGE_PATH
    const url = new URL(this.gateway + pathname)
    const pair = createEcdhPair()
    const body = JSON.stringify({
      clientPublicKey: pair.publicKeyB64,
      sessionId: randomBytes(16).toString('hex'),
      timestamp: Date.now(),
    })

    const headers = signRequest({
      method: 'POST',
      url,
      contentType: 'application/json',
      body,
      credentials: this.credentials,
    })

    const response = await this.fetch(url, {
      method: 'POST',
      headers: {
        ...headers,
        'Content-Type': 'application/json',
        'User-Agent': this.identity.userAgent,
        ...this.#identityHeaders(),
      },
      body,
      signal,
    })

    if (!response.ok) {
      const text = await response.text().catch(() => '')
      throw httpFailure(response.status, text, response.status >= 500)
    }

    const payload = await response.json()
    const serverKey = payload?.serverPublicKey ?? payload?.data?.serverPublicKey
    const keyId = payload?.keyId ?? payload?.data?.keyId
    const expiresInSec = payload?.expiresIn ?? payload?.data?.expiresIn ?? 7200

    if (!serverKey || !keyId) {
      throw new GatewayError(
        `key-exchange response missing fields: ${JSON.stringify(payload).slice(0, 300)}`,
      )
    }

    const sharedSecret = pair.ecdh.computeSecret(Buffer.from(serverKey, 'base64'))
    return {
      keyId: String(keyId),
      key: completeKeyExchange(sharedSecret),
      expiresAt: Date.now() + Number(expiresInSec) * 1000,
    }
  }

  // ── plain JSON reads ─────────────────────────────────────────────────────

  /**
   * GET a plain (unsealed) JSON endpoint.
   * @param {string} pathname request path, including any query string.
   * @returns {Promise<any>} the parsed body.
   */
  async getJson(pathname, options = {}) {
    return this.#requestJson('GET', pathname, undefined, options)
  }

  /**
   * POST a plain (unsealed) JSON body and read the JSON reply.
   * @param {string} pathname request path.
   * @param {unknown} body JSON-serialisable request body.
   * @returns {Promise<any>} the parsed body.
   */
  async postJson(pathname, body, options = {}) {
    return this.#requestJson('POST', pathname, body, options)
  }

  /** Shared implementation for the unsealed JSON endpoints. */
  async #requestJson(method, pathname, body, { signal } = {}) {
    if (signal?.aborted) throw Object.assign(new Error('已取消'), { name: 'AbortError' })
    // Sign the path and carry the query separately: the signature covers the
    // canonical path only.
    const [pathOnly, query] = pathname.split('?')
    const url = new URL(this.gateway + pathOnly)
    if (query) url.search = query

    const text = body === undefined ? '' : JSON.stringify(body)
    const headers = signRequest({
      method,
      url,
      contentType: body === undefined ? null : 'application/json',
      body: text,
      credentials: this.credentials,
    })

    const controller = new AbortController()
    const onAbort = () => controller.abort(Object.assign(new Error('已取消'), { name: 'AbortError' }))
    signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => controller.abort(new GatewayError('等待码道网关 JSON 响应超时', { code: 'REQUEST_FAILED', retryable: true })), this.requestTimeoutMs)
    let onCancelled
    const cancelled = new Promise((_resolve, reject) => {
      onCancelled = () => reject(controller.signal.reason)
      controller.signal.addEventListener('abort', onCancelled, { once: true })
    })
    try {
      const response = await Promise.race([this.fetch(url, {
        method,
        headers: {
          ...headers,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          'User-Agent': this.identity.userAgent,
          ...this.#identityHeaders(),
        },
        ...(body === undefined ? {} : { body: text }),
        signal: controller.signal,
      }), cancelled])

      const replyText = await Promise.race([response.text(), cancelled])
      if (!response.ok) {
        throw httpFailure(response.status, replyText, response.status === 429 || response.status >= 500)
      }
      try {
        return JSON.parse(replyText)
      } catch {
        throw new GatewayError(`non-JSON reply from ${pathOnly}: ${replyText.slice(0, 200)}`)
      }
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      controller.signal.removeEventListener('abort', onCancelled)
    }
  }

  /**
   * PUT the session heartbeat, marking this session busy or idle.
   *
   * The gateway counts concurrent sessions per `user-session-id`; declaring
   * idle releases the slot immediately instead of leaving it held for the
   * full timeout. Failure is ignored — this only optimises quota, and must
   * never break a conversation.
   *
   * @param {'busy'|'idle'} status current session state.
   * @returns {Promise<boolean>} whether the gateway accepted it.
   */
  async heartbeat(status) {
    try {
      const url = new URL(this.gateway + HEARTBEAT_PATH)
      url.search = `?status=${status}`
      const headers = signRequest({
        method: 'PUT',
        url,
        contentType: null,
        body: '',
        credentials: this.credentials,
      })
      const response = await this.fetch(url, {
        method: 'PUT',
        headers: {
          ...headers,
          'User-Agent': this.identity.userAgent,
          ...this.#identityHeaders(),
          'user-session-id': this.defaultSessionId,
        },
        signal: typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(5000) : undefined,
      })
      return response.ok
    } catch {
      return false
    }
  }

  // ── chat ─────────────────────────────────────────────────────────────────

  /**
   * Stream one chat completion.
   *
   * The reply is normally an encrypted SSE stream; this yields
   * already-decrypted parsed events and stops after the terminal frame.
   *
   * @param {object} request chat request.
   * @param {string} request.model model id.
   * @param {Array<object>} request.messages OpenAI-shaped messages.
   * @param {number} [request.maxTokens] output cap.
   * @param {number} [request.temperature] sampling temperature.
   * @param {string} [request.reasoningEffort] thinking level.
   * @param {Array<object>} [request.tools] tool schemas.
   * @param {string|string[]} [request.stop] stop sequences.
   * @param {AbortSignal} [request.signal] cancellation.
   * @returns {AsyncGenerator<import('./protocol/sse.js').ParsedEvent>} parsed events.
   */
  async *streamChat(request) {
    const session = await this.ensureSessionKey(request.signal)
    const pathname = CHAT_PATH
    const url = new URL(this.gateway + pathname)
    const timestamp = Date.now()

    const body = {
      model: request.model,
      messages: request.messages,
      max_tokens: request.maxTokens ?? 65536,
      stream: true,
      ...(typeof request.temperature === 'number' ? { temperature: request.temperature } : {}),
      ...(request.stop ? { stop: request.stop } : {}),
      ...(request.tools && request.tools.length > 0 ? { tools: request.tools } : {}),
      // The gateway reads `reasoning_effort`; it silently ignores `strength`,
      // which is why an earlier build appeared to change nothing.
      ...(request.reasoningEffort
        ? { reasoning_effort: request.reasoningEffort === 'off' ? 'none' : request.reasoningEffort }
        : {}),
    }

    const envelope = deriveRequestEnvelope({
      key: session.key,
      keyId: session.keyId,
      method: 'POST',
      pathname,
      timestamp,
      plaintext: JSON.stringify(body),
    })

    // The signature must cover the bytes actually sent — the Base64
    // ciphertext text, not the JSON request body.
    const signed = signRequest({
      method: 'POST',
      url,
      contentType: envelope.headers['Content-Type'],
      body: envelope.body,
      credentials: this.credentials,
    })

    const idleAbortController = new AbortController()
    const streamSignal = request.signal
      ? AbortSignal.any([request.signal, idleAbortController.signal])
      : idleAbortController.signal
    let idleTimedOut = false
    const waitForProgress = (operation) => {
      let timer
      let onAbort
      const callerAbort = request.signal
        ? new Promise((_resolve, reject) => {
            onAbort = () => reject(Object.assign(new Error('已取消'), { name: 'AbortError' }))
            if (request.signal.aborted) onAbort()
            else request.signal.addEventListener('abort', onAbort, { once: true })
          })
        : null
      const timeout = new Promise((_resolve, reject) => {
        timer = setTimeout(() => {
          idleTimedOut = true
          idleAbortController.abort()
          reject(new Error('stream idle timeout'))
        }, this.streamIdleTimeoutMs)
      })
      const pending = callerAbort ? [operation, timeout, callerAbort] : [operation, timeout]
      return Promise.race(pending).finally(() => {
        clearTimeout(timer)
        if (onAbort) request.signal.removeEventListener('abort', onAbort)
      })
    }

    let response
    try {
      response = await waitForProgress(Promise.resolve().then(() => this.fetch(url, {
        method: 'POST',
        headers: {
          ...signed,
          ...envelope.headers,
          Accept: 'text/event-stream',
          'X-Encrypt-Capable': 'sm4-gcm',
          'User-Agent': this.identity.userAgent,
          ...this.#identityHeaders(),
          'user-session-id': this.defaultSessionId,
          'user-msg-id': randomUUID(),
        },
        body: envelope.body,
        signal: streamSignal,
      })))
    } catch (error) {
      if (request.signal?.aborted) {
        throw Object.assign(new Error('已取消'), { name: 'AbortError' })
      }
      if (idleTimedOut) {
        throw new GatewayError('等待码道对话流响应超时', {
          code: 'REQUEST_FAILED',
          retryable: true,
        })
      }
      if (error?.name === 'AbortError') throw error
      throw new GatewayError(`无法连接码道网关：${error?.message ?? error}`, { retryable: true })
    }

    if (!response.ok) {
      let errorText = ''
      try {
        errorText = await waitForProgress(response.text())
      } catch (error) {
        if (request.signal?.aborted) {
          throw Object.assign(new Error('已取消'), { name: 'AbortError' })
        }
        if (idleTimedOut) {
          throw new GatewayError('读取码道网关错误响应超时', { code: 'REQUEST_FAILED', retryable: true })
        }
        // A failed error-body read still retains the received HTTP status.
      }
      // A 4xx body is also sealed, so it is unreadable until decrypted;
      // trying is what turns "HTTP 400" into something actionable.
      const detail = openSealedBody(errorText, session.key, session.keyId)
      throw httpFailure(response.status, detail, response.status === 429 || response.status >= 500)
    }

    const sealed = response.headers.get('x-encrypt-algo') === 'sm4-gcm'
    if (!response.body) {
      throw new GatewayError('码道网关未返回对话流', {
        code: 'REQUEST_FAILED',
        retryable: true,
      })
    }

    const decoder = new TextDecoder()
    const frames = new SseDecoder()
    let index = 0
    let sawFinish = false

    const reader = response.body.getReader()
    let bodyComplete = false
    try {
      while (true) {
        let item
        try {
          item = await waitForProgress(reader.read())
        } catch (error) {
          if (request.signal?.aborted) {
            throw Object.assign(new Error('已取消'), { name: 'AbortError' })
          }
          // The provider's finish reason is authoritative. The gateway may
          // still send a separate usage frame and [DONE], but losing either
          // after a finished answer must not trigger a replay of the request.
          if (sawFinish) break
          if (idleTimedOut) {
            throw new GatewayError('等待码道对话流数据超时', {
              code: 'REQUEST_FAILED',
              retryable: true,
            })
          }
          if (error?.name === 'AbortError') throw error
          throw new GatewayError(`读取码道对话流失败：${error?.message ?? error}`, {
            code: 'REQUEST_FAILED',
            retryable: true,
          })
        }
        // Only scan newly decoded bytes. At EOF, flush UTF-8 state and accept
        // a final payload even when the gateway omitted its blank delimiter.
        const blocks = frames.push(item.done ? decoder.decode() : decoder.decode(item.value, { stream: true }))
        if (item.done) {
          bodyComplete = true
          const tail = frames.finish()
          if (tail.trim()) blocks.push(tail)
        }

        for (const block of blocks) {
          // Decrypt first, then parse: a sealed block carries no `data:` prefix
          // until it is opened.
          const plaintext = sealed ? openChunk(block, session.key, session.keyId, index) : block
          index += 1
          if (plaintext === null) continue
          for (const event of parseFrames(plaintext)) {
            if (event.error) {
              throw streamFailure(event)
            }
            if (event.finish) sawFinish = true
            yield event
            if (event.done) return
          }
        }
        if (item.done) break
      }
    } finally {
      // Some transports never settle cancel(). Cleanup must release this
      // generator promptly even when the transport ignores cancellation.
      if (!bodyComplete) void reader.cancel().catch(() => {})
      reader.releaseLock()
    }

    // A clean HTTP EOF is not necessarily a completed model response. Without
    // a finish reason or the SSE terminal sentinel, the Host would otherwise
    // treat a truncated answer as a successful `stop` and leave the user to
    // notice the missing work and prompt again. A finish reason is sufficient
    // for gateways that omit [DONE] after a complete response.
    if (request.signal?.aborted) {
      throw Object.assign(new Error('已取消'), { name: 'AbortError' })
    }
    if (!sawFinish) {
      throw new GatewayError('码道对话流意外结束，未收到完成信号', {
        code: 'REQUEST_FAILED',
        retryable: true,
      })
    }
  }
}

/**
 * Split one decrypted block into SSE payloads.
 *
 * Standard SSE joins data lines with newlines. Older gateway frames also
 * combine independent JSON payloads in one block; retain that fallback.
 */
function parseFrames(plaintext) {
  const trimmed = plaintext.trim()
  if (trimmed === '') return []
  const lines = trimmed.split(/\r\n|[\r\n]/).filter((line) => line.startsWith('data:'))
  if (lines.length === 0) {
    // Not SSE-framed: a bare JSON object or the [DONE] sentinel.
    const event = parseStreamEvent(trimmed)
    return Object.keys(event).length > 0 ? [event] : []
  }
  const payloads = lines.map((line) => line.slice(5).replace(/^ /, ''))
  if (payloads.length === 1) return [parseStreamEvent(payloads[0])]
  const joined = payloads.join('\n')
  try {
    if (joined !== '[DONE]') JSON.parse(joined)
    return [parseStreamEvent(joined)]
  } catch {
    return payloads.map(parseStreamEvent)
  }
}

/**
 * Try to open a sealed error body, falling back to the raw text.
 * @returns {string} readable failure text.
 */
function openSealedBody(text, key, keyId) {
  const trimmed = (text ?? '').trim()
  if (trimmed === '') return '(空响应体)'
  try {
    return openChunk(trimmed, key, keyId, 0) ?? trimmed
  } catch {
    return trimmed
  }
}

/** Classify the complete HTTP body before truncating its displayed message. */
function httpFailure(status, text, retryable) {
  const failure = readProviderFailure(text)
  return new GatewayError(`码道网关返回 HTTP ${status}${providerFailureSummary(failure)}`, {
    status,
    code: providerFailureCode(failure),
    providerCode: failure.code,
    providerType: failure.type,
    retryable,
  })
}

/** HTTP errors and in-band SSE errors share the same Host-facing classifier. */
function streamFailure(event) {
  const failure = { message: event.error, code: event.errorCode, type: event.errorType }
  return new GatewayError(`码道上游返回错误${providerFailureSummary(failure)}`, {
    code: providerFailureCode(failure) ?? failure.message,
    providerCode: failure.code,
    providerType: failure.type,
  })
}
