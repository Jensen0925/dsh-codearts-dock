/**
 * Explicit, bounded capability probes. Call only in response to a user action.
 *
 * The caller owns account resolution, the isolated gateway session, heartbeat
 * and local concurrency. This module uses that one client for the entire run;
 * it never resolves credentials, switches accounts or executes a returned tool.
 */
import { randomUUID } from 'node:crypto'
import { reasoningLevels } from './reasoning.js'
import { isFailureFinish } from './protocol/sse.js'
import { isTokenLimit } from './protocol/completion.js'

export type CapabilityTestStatus = 'passed' | 'failed' | 'skipped'
export type CapabilityTestKey = 'text' | 'images' | 'tools' | 'tool-result' | 'thinking' | `thinking:${string}`
export type CapabilityTestModel = {
  id: string
  supportsImages?: boolean
  strengths?: readonly string[]
  maxOutput?: number
  defaultStrength?: string
  allowOff?: boolean
}
export type CapabilityTestItem = { key: CapabilityTestKey; label: string; supported: boolean }
export type CapabilityTestResult = Omit<CapabilityTestItem, 'supported'> & {
  status: CapabilityTestStatus
  /** Fixed, short descriptions only. Never an upstream body or model output. */
  reason: string
  elapsedMs: number
}
type ToolDelta = { index?: number; id?: string; type?: string; function?: { name?: string; arguments?: string } }
type ProbeEvent = { text?: string; reasoning?: string; toolCalls?: ToolDelta[]; error?: unknown; finish?: string; stepFinish?: string; done?: boolean }
export type CapabilityProbeRequest = {
  model: string
  messages: Array<Record<string, unknown>>
  maxTokens: number
  reasoningEffort?: string
  tools?: Array<Record<string, unknown>>
  signal: AbortSignal
}
export type CapabilityTestClient = { streamChat(request: CapabilityProbeRequest): AsyncIterable<ProbeEvent> }
export type CapabilityTestOptions = {
  client: CapabilityTestClient
  model: CapabilityTestModel
  /** Omit to test all listed items. An explicit empty selection sends nothing. */
  items?: readonly string[]
  signal?: AbortSignal
  /** Per-item deadline, default 30 seconds and capped at 30 seconds. */
  timeoutMs?: number
  /** Whole-run deadline, default/cap 120 seconds. */
  totalTimeoutMs?: number
}

export const CAPABILITY_TEST_MAX_TOKENS = 256
export const CAPABILITY_THINKING_MAX_TOKENS = 1024
const MAX_REPLY_CHARS = 8192
const MAX_STREAM_CHARS = 32768
const TOOL_NAME = 'codearts_capability_echo'
const TOOL_VALUE = 'codearts-probe'
// An 80-byte, 16 × 16 solid red PNG. No user image, external URL or attachment.
const RED_IMAGE = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAF0lEQVR4nGP4z8BAEiJN9aiGUQ1DSgMAkPn/Afnh+ngAAAAASUVORK5CYII='
const TOOL = {
  type: 'function',
  function: {
    name: TOOL_NAME,
    description: 'A capability test that echoes a fixed string. No external effects.',
    parameters: { type: 'object', properties: { value: { type: 'string', enum: [TOOL_VALUE] } }, required: ['value'], additionalProperties: false },
  },
}

/** Stable item keys shared by the API and the settings UI. */
export function capabilityTestItems(model: CapabilityTestModel): CapabilityTestItem[] {
  const { strengths } = reasoningLevels(model)
  return [
    { key: 'text', label: '文本回复', supported: true },
    { key: 'images', label: '图片理解', supported: model.supportsImages === true },
    { key: 'tools', label: '工具调用', supported: true },
    { key: 'tool-result', label: '工具结果回传', supported: true },
    ...(strengths.length ? strengths.map(level => ({ key: `thinking:${level}` as const, label: `思考档位 · ${level}`, supported: true })) : [{ key: 'thinking' as const, label: '思考档位', supported: false }]),
  ]
}

class ProbeFailure extends Error {
  constructor(readonly kind: 'validation' | 'timeout' | 'cancelled' | 'upstream', message: string) { super(message) }
}
type ToolCall = { id: string; type: 'function'; function: { name: string; arguments: string } }
type ProbeReply = { text: string; tools: ToolCall[] }

/** Race each iterator read as well: a broken client must not defeat cancellation. */
function abortable<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise((resolve, reject) => {
    const onAbort = () => { signal.removeEventListener('abort', onAbort); reject(signal.reason) }
    signal.addEventListener('abort', onAbort, { once: true })
    Promise.resolve().then(() => {
      signal.throwIfAborted()
      return operation()
    }).then(value => { signal.removeEventListener('abort', onAbort); resolve(value) }, error => { signal.removeEventListener('abort', onAbort); reject(error) })
  })
}

async function readProbe(client: CapabilityTestClient, request: CapabilityProbeRequest): Promise<ProbeReply> {
  request.signal.throwIfAborted()
  const iterator = client.streamChat(request)[Symbol.asyncIterator]()
  const tools = new Map<number, ToolCall>()
  let text = '', received = 0
  try {
    for (;;) {
      const step = await abortable(() => iterator.next(), request.signal)
      if (step.done) break
      request.signal.throwIfAborted()
      const event = step.value
      if (event.error !== undefined || isFailureFinish(event.finish) || isFailureFinish(event.stepFinish)) throw new ProbeFailure('upstream', '上游返回错误，详情已脱敏')
      if (isTokenLimit(event.finish) && (tools.size || event.toolCalls?.length)) throw new ProbeFailure('validation', '工具调用达到输出上限，未确认完成')
      if (typeof event.text === 'string') text += event.text
      received += (typeof event.text === 'string' ? event.text.length : 0) + (typeof event.reasoning === 'string' ? event.reasoning.length : 0)
      for (const delta of event.toolCalls ?? []) {
        const index = delta.index ?? 0
        if (!Number.isSafeInteger(index) || index < 0 || index > 3) throw new ProbeFailure('validation', '工具调用索引不符合测试要求')
        const call = tools.get(index) ?? { id: '', type: 'function', function: { name: '', arguments: '' } }
        if (delta.type != null && delta.type !== 'function') throw new ProbeFailure('validation', '工具调用类型不符合测试要求')
        if (delta.id != null && delta.id !== '') {
          if (typeof delta.id !== 'string' || (call.id && call.id !== delta.id)) throw new ProbeFailure('validation', '工具调用标识不一致')
          call.id = delta.id
          received += delta.id.length
        }
        if (typeof delta.function?.name === 'string') {
          if (call.function.name !== delta.function.name) call.function.name += delta.function.name
          received += delta.function.name.length
        }
        if (typeof delta.function?.arguments === 'string') { call.function.arguments += delta.function.arguments; received += delta.function.arguments.length }
        if (call.id.length > 128 || call.function.name.length > 128 || call.function.arguments.length > 2048) throw new ProbeFailure('validation', '工具调用超过测试大小限制')
        tools.set(index, call)
      }
      if (text.length > MAX_REPLY_CHARS || received > MAX_STREAM_CHARS) throw new ProbeFailure('validation', '测试响应超过大小限制')
      if (event.done) break
    }
    request.signal.throwIfAborted()
    return { text: text.trim(), tools: [...tools.values()] }
  } finally {
    // Do not await a return() queued behind an uncooperative pending next().
    try { void Promise.resolve(iterator.return?.()).catch(() => {}) } catch { /* cleanup is best effort */ }
  }
}

function validateText(reply: ProbeReply, expected: string, reason: string) {
  if (reply.tools.length || reply.text.toUpperCase().replace(/[。.!！]$/, '') !== expected.toUpperCase()) throw new ProbeFailure('validation', reason)
}

function validateTool(reply: ProbeReply): ToolCall {
  const call = reply.tools[0]
  if (reply.tools.length !== 1 || !call || call.function.name !== TOOL_NAME || !/^[a-zA-Z0-9_-]{1,128}$/.test(call.id)) {
    throw new ProbeFailure('validation', '未收到唯一、有效的固定测试工具调用')
  }
  let args: unknown
  try { args = JSON.parse(call.function.arguments) } catch { throw new ProbeFailure('validation', '工具参数不是完整 JSON') }
  if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length !== 1 || (args as Record<string, unknown>).value !== TOOL_VALUE) {
    throw new ProbeFailure('validation', '工具参数未匹配固定测试值')
  }
  // Construct a fresh safe envelope: no extra fields from the model are replayed.
  return { id: call.id, type: 'function', function: { name: TOOL_NAME, arguments: JSON.stringify({ value: TOOL_VALUE }) } }
}

function safeFailure(error: unknown, signal: AbortSignal): string {
  const failure = signal.aborted ? signal.reason : error
  if (failure instanceof ProbeFailure) return failure.message
  const value = failure && typeof failure === 'object' ? failure as { status?: unknown; name?: unknown } : {}
  if (value.name === 'AbortError') return '测试已取消'
  if (value.name === 'TimeoutError') return '测试超时，暂时无法确认此能力'
  if (value.status === 401 || value.status === 403) return '凭证无效或权限不足'
  if (value.status === 429) return '请求被限流，请稍后重试'
  if (typeof value.status === 'number' && Number.isInteger(value.status) && value.status >= 400 && value.status < 600) return `接口返回 HTTP ${value.status}`
  return '测试请求失败，详情已脱敏'
}

/** Validate the whole selection before resolving an account or opening a session. */
export function selectCapabilityTests(model: CapabilityTestModel, selection?: readonly string[]) {
  if (!model || typeof model.id !== 'string' || !model.id.trim()) throw new TypeError('请选择有效的模型')
  const available = capabilityTestItems(model)
  if (selection !== undefined && !Array.isArray(selection)) throw new TypeError('模型测试项不受支持')
  const keys = selection?.map(key => key === 'thinking:none' ? 'thinking:off' : key) ?? available.map(item => item.key)
  const known = new Set<string>(available.map(item => item.key))
  if (keys.some(key => !known.has(key))) throw new TypeError('模型测试项不受支持')
  const chosen = new Set(keys)
  if (chosen.has('tool-result')) chosen.add('tools')
  return available.filter(item => chosen.has(item.key))
}

export function unsupportedCapability({ key, label }: CapabilityTestItem): CapabilityTestResult {
  return { key, label, status: 'skipped', reason: key === 'images' ? '目录未声明支持图片输入' : '目录未声明可选思考档位', elapsedMs: 0 }
}

/** No retries or background execution. One selected item means at most one request. */
export async function testModelCapabilities(options: CapabilityTestOptions): Promise<{ ok: boolean; elapsedMs: number; results: CapabilityTestResult[] }> {
  const { client, model, signal } = options
  const items = selectCapabilityTests(model, options.items)
  const { defaultStrength } = reasoningLevels(model)
  const deadlineMs = (value: number | undefined, fallback: number) => typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.min(Math.max(1, value), fallback) : fallback
  const perItemMs = deadlineMs(options.timeoutMs, 30_000)
  const controller = new AbortController()
  const onAbort = () => controller.abort(new ProbeFailure('cancelled', '测试已取消'))
  if (signal?.aborted) onAbort()
  else signal?.addEventListener('abort', onAbort, { once: true })
  const totalTimer = setTimeout(() => controller.abort(new ProbeFailure('timeout', '整组测试超时，后续项目未执行')), deadlineMs(options.totalTimeoutMs, 120_000))
  const started = Date.now(), results: CapabilityTestResult[] = []
  let toolCall: ToolCall | undefined
  const toolPrompt = { role: 'user', content: `请调用唯一提供的 ${TOOL_NAME} 工具，参数 value 必须为 ${TOOL_VALUE}。不要回答正文。` }
  try {
    for (const item of items) {
      const result = (status: CapabilityTestStatus, reason: string, elapsedMs = 0) => results.push({ key: item.key, label: item.label, status, reason, elapsedMs })
      if (controller.signal.aborted) { result('skipped', safeFailure(controller.signal.reason, controller.signal)); continue }
      if (!item.supported) { results.push(unsupportedCapability(item)); continue }
      if (item.key === 'tool-result' && !toolCall) { result('skipped', '工具调用未通过，无法回传结果'); continue }
      const itemController = new AbortController()
      const itemSignal = AbortSignal.any([controller.signal, itemController.signal])
      const itemTimer = setTimeout(() => itemController.abort(new ProbeFailure('timeout', '测试超时，暂时无法确认此能力')), perItemMs)
      const itemStarted = Date.now()
      try {
        const thinking = item.key.startsWith('thinking:')
        const cap = thinking ? CAPABILITY_THINKING_MAX_TOKENS : CAPABILITY_TEST_MAX_TOKENS
        const request: CapabilityProbeRequest = {
          model: model.id,
          messages: [{ role: 'user', content: '请只回复 OK，不要附加其他内容。' }],
          maxTokens: Number.isSafeInteger(model.maxOutput) && model.maxOutput! > 0 ? Math.min(model.maxOutput!, cap) : cap,
          signal: itemSignal,
          ...(thinking ? { reasoningEffort: item.key.slice('thinking:'.length) } : defaultStrength ? { reasoningEffort: defaultStrength } : {}),
        }
        let expected = 'OK', failure = '模型未返回预期的简短正文'
        if (item.key === 'images') {
          request.messages = [{ role: 'user', content: [{ type: 'text', text: '这张纯色图片是什么颜色？请只回复英文大写颜色名。' }, { type: 'image_url', image_url: { url: RED_IMAGE } }] }]
          expected = 'RED'; failure = '图片识别结果未匹配测试图片'
        } else if (item.key === 'tools') {
          request.messages = [toolPrompt]; request.tools = [TOOL]
        } else if (item.key === 'tool-result') {
          // This value is known only from the fixed local result, not the prompt.
          expected = `RESULT_${randomUUID().replaceAll('-', '')}`
          request.messages = [toolPrompt, { role: 'assistant', content: null, tool_calls: [toolCall] }, { role: 'tool', tool_call_id: toolCall!.id, content: JSON.stringify({ value: expected }) }, { role: 'user', content: '只回复工具结果中的 value，不要附加其他内容，也不要再次调用工具。' }]
          failure = '未正确回传或使用固定工具结果'
        }
        const reply = await readProbe(client, request)
        if (item.key === 'tools') toolCall = validateTool(reply)
        else validateText(reply, expected, failure)
        result('passed', thinking ? '此档位已被接口接受并返回预期正文；不验证内部思考过程' : item.key === 'tools' ? '固定工具名称、调用 ID 与 JSON 参数均有效' : item.key === 'tool-result' ? '模型正确使用了固定工具结果' : item.key === 'images' ? '正确识别固定测试图片' : '返回预期的简短正文', Date.now() - itemStarted)
      } catch (error) {
        result(controller.signal.aborted && signal?.aborted ? 'skipped' : 'failed', safeFailure(error, itemSignal), Date.now() - itemStarted)
      } finally {
        clearTimeout(itemTimer)
        itemController.abort()
      }
    }
  } finally {
    clearTimeout(totalTimer)
    signal?.removeEventListener('abort', onAbort)
    controller.abort()
  }
  return { ok: !signal?.aborted && results.some(item => item.status === 'passed') && !results.some(item => item.status === 'failed'), elapsedMs: Date.now() - started, results }
}
