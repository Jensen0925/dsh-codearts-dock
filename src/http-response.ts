/** Read gateway/IAM bodies with a byte ceiling, including chunked responses. */
export class ResponseSizeError extends Error {
  readonly code = 'RESPONSE_TOO_LARGE'
  constructor(readonly maxBytes: number) {
    super(`上游响应超过大小限制（${maxBytes} 字节）`)
    this.name = 'ResponseSizeError'
  }
}

/** Cancellation never waits for a transport's cancel implementation to settle. */
export async function readResponseText(response: Response, maxBytes: number, signal?: AbortSignal): Promise<string> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new RangeError('maxBytes must be a positive safe integer')
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  let complete = false
  let onAbort: (() => void) | undefined
  // Race the whole body once. Racing every chunk against one pending abort
  // promise would retain one handler per chunk until the response finishes.
  const cancelled = signal ? new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason ?? new DOMException('已取消', 'AbortError'))
    signal.addEventListener('abort', onAbort, { once: true })
  }) : undefined
  const read = async () => {
    signal?.throwIfAborted()
    const declared = response.headers?.get('content-length')
    if (declared && /^\d+$/.test(declared) && Number(declared) > maxBytes) throw new ResponseSizeError(maxBytes)
    // Native empty responses have no body. Some injected Fetch implementations
    // provide text() without a ReadableStream.
    if (!response.body) {
      const text = await response.text()
      if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new ResponseSizeError(maxBytes)
      return text
    }
    reader = response.body.getReader()
    // Decode incrementally, retaining neither the transport's buffers nor an
    // unbounded list of tiny fragments. A split BOM is consumed only once.
    const decoder = new TextDecoder()
    const parts: string[] = []
    let text = ''
    let size = 0
    while (true) {
      const item = await reader.read()
      signal?.throwIfAborted()
      if (item.done) { complete = true; break }
      size += item.value.byteLength
      if (size > maxBytes) throw new ResponseSizeError(maxBytes)
      parts.push(decoder.decode(item.value, { stream: true }))
      if (parts.length === 1024) { text += parts.join(''); parts.length = 0 }
    }
    return text + parts.join('') + decoder.decode()
  }
  try {
    const text = await (cancelled ? Promise.race([read(), cancelled]) : read())
    signal?.throwIfAborted()
    return text
  } finally {
    if (onAbort) signal?.removeEventListener('abort', onAbort)
    if (!complete) {
      if (reader) void reader.cancel().catch(() => {})
      else void response.body?.cancel().catch(() => {})
    }
    reader?.releaseLock()
  }
}
