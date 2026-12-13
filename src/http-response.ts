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
  const cancel = () => {
    if (reader) void reader.cancel().catch(() => {})
    else if (response.body) void response.body.cancel().catch(() => {})
  }
  const cancelled = signal ? new Promise<never>((_resolve, reject) => {
    onAbort = () => { reject(signal.reason ?? new DOMException('已取消', 'AbortError')); cancel() }
    signal.addEventListener('abort', onAbort, { once: true })
  }) : undefined
  const wait = async <T>(work: Promise<T>): Promise<T> => {
    const result = await (cancelled ? Promise.race([work, cancelled]) : work)
    signal?.throwIfAborted()
    return result
  }
  try {
    signal?.throwIfAborted()
    const declared = response.headers?.get('content-length')
    if (declared && /^\d+$/.test(declared) && Number(declared) > maxBytes) throw new ResponseSizeError(maxBytes)
    // Native empty responses have no body. Retain support for injected Fetch
    // implementations that provide text() without a ReadableStream.
    if (!response.body) {
      const text = await wait(response.text())
      if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new ResponseSizeError(maxBytes)
      complete = true
      return text
    }
    reader = response.body.getReader()
    const chunks: Buffer[] = []
    let size = 0
    while (true) {
      const item = await wait(reader.read())
      if (item.done) { complete = true; break }
      size += item.value.byteLength
      if (size > maxBytes) throw new ResponseSizeError(maxBytes)
      chunks.push(Buffer.from(item.value))
    }
    return Buffer.concat(chunks, size).toString('utf8')
  } finally {
    if (!complete) cancel()
    if (onAbort) signal?.removeEventListener('abort', onAbort)
    reader?.releaseLock()
  }
}
