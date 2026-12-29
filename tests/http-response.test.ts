/** Bounded body reads use synthetic byte streams; no transport is contacted. */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { readResponseText, ResponseSizeError } from '../src/http-response.ts'

test('an already aborted read cancels its body before taking a lock', async () => {
  let cancelled = false
  const stream = new ReadableStream<Uint8Array>({ cancel() { cancelled = true } })
  await assert.rejects(readResponseText(new Response(stream), 100, AbortSignal.abort()), { name: 'AbortError' })
  assert.equal(cancelled, true)
  assert.equal(stream.locked, false)
})

test('body limits count UTF-8 bytes and preserve characters split between chunks', async () => {
  const bytes = new TextEncoder().encode('中文🙂')
  const response = () => new Response(ReadableStream.from(Array.from(bytes, byte => Uint8Array.of(byte))))
  assert.equal(await readResponseText(response(), bytes.length), '中文🙂')
  await assert.rejects(readResponseText(response(), bytes.length - 1), ResponseSizeError)
})

test('chunked oversized bodies cancel promptly even when cancellation never settles', async () => {
  let cancelled = false
  const stream = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new Uint8Array(8)); controller.enqueue(new Uint8Array(8)) },
    cancel() { cancelled = true; return new Promise(() => {}) },
  })
  await assert.rejects(readResponseText(new Response(stream), 12), ResponseSizeError)
  assert.equal(cancelled, true)
  assert.equal(stream.locked, false)
})

test('declared oversized bodies are rejected before reading and cancelled', async () => {
  let cancelled = false
  const stream = new ReadableStream<Uint8Array>({ cancel() { cancelled = true } })
  await assert.rejects(readResponseText(new Response(stream, { headers: { 'content-length': '1000' } }), 100), ResponseSizeError)
  assert.equal(cancelled, true)
})

test('caller cancellation releases a stalled body without waiting for cancel', async () => {
  const controller = new AbortController()
  let reading!: () => void
  const started = new Promise<void>(resolve => { reading = resolve })
  let cancelled = false
  const stream = new ReadableStream<Uint8Array>({
    pull() { reading(); return new Promise(() => {}) },
    cancel() { cancelled = true; return new Promise(() => {}) },
  })
  const pending = readResponseText(new Response(stream), 100, controller.signal)
  await started
  controller.abort(new Error('offline cancellation'))
  await assert.rejects(pending, /offline cancellation/)
  assert.equal(cancelled, true)
  assert.equal(stream.locked, false)
})

test('fragment batches preserve a split BOM, multibyte characters and a truncated final sequence', async () => {
  const input = '\uFEFF' + '中🙂'.repeat(1500) + '\uFEFF'
  const bytes = new TextEncoder().encode(input + '界').slice(0, -1)
  const response = new Response(ReadableStream.from(Array.from(bytes, byte => Uint8Array.of(byte))))
  const text = await readResponseText(response, bytes.length, new AbortController().signal)
  assert.equal(text, input.slice(1) + '\uFFFD')
  assert.equal(response.body!.locked, false)
})

test('abort cancels a pending reader exactly once even if its read and cancel never settle', async () => {
  const controller = new AbortController()
  let cancels = 0, releases = 0
  const reader = {
    read: () => new Promise(() => {}),
    cancel: () => { cancels++; return new Promise(() => {}) },
    releaseLock: () => { releases++ },
  }
  const response = { body: { getReader: () => reader } } as unknown as Response
  const operation = readResponseText(response, 100, controller.signal)
  controller.abort(new Error('cancelled by user'))
  await assert.rejects(operation, /cancelled by user/)
  assert.equal(cancels, 1)
  assert.equal(releases, 1)
})
