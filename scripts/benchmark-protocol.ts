/**
 * Reproduce CPU-only protocol measurements with synthetic data, without a
 * gateway/account. Run via node --import tsx/esm scripts/benchmark-protocol.ts.
 * Override the immutable baseline with --baseline=<git commit containing the
 * original self-contained SM4 module>. Results are median wall-clock times,
 * not an assertion about end-to-end model latency.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { pathToFileURL } from 'node:url'
import { getCiphers } from 'node:crypto'
import { sm4GcmEncrypt, sm4GcmDecrypt } from '../src/protocol/sm4.ts'
import { encryptFallback, decryptFallback } from '../src/protocol/sm4-fallback.ts'
import { SseDecoder } from '../src/protocol/sse.ts'

const baselineRef = process.argv.find(value => value.startsWith('--baseline='))?.slice('--baseline='.length)
  ?? '0d3acfb026b3e6817e9dd79435c2a2b6a983dfe2'
const outputPath = process.argv.find(value => value.startsWith('--output='))?.slice('--output='.length)
const cryptoSamples = 7, sseSamples = 3
const minimumWarmupRuns = 2, warmupMilliseconds = 50, targetSampleMilliseconds = 30
type Measurement = { medianMs: number; iterationsPerSample: number; warmupRuns: number; sampleMs: number[] }
type CryptoRow = { path: string; encryptMs: number; decryptMs: number; encryptMeasurement: Measurement; decryptMeasurement: Measurement }
type CryptoResult = { bytes: number; samples: number; paths: Array<CryptoRow & { encryptSpeedup: number; decryptSpeedup: number }> }
type SseResult = { payloadCharacters: number; frameCharacters: number; chunkCharacters: number; chunks: number; samples: number; baselineMs: number; incrementalMs: number; speedup: number; baselineMeasurement: Measurement; incrementalMeasurement: Measurement }
const report = {
  generatedAt: new Date().toISOString(),
  node: process.version,
  platform: process.platform,
  arch: process.arch,
  nativeSm4Gcm: getCiphers().includes('sm4-gcm'),
  baseline: baselineRef,
  minimumWarmupRuns,
  warmupMilliseconds,
  targetSampleMilliseconds,
  statistic: 'median',
  scope: 'synthetic CPU-only protocol work; excludes network, model inference and user credentials',
  crypto: [] as CryptoResult[],
  sse: [] as SseResult[],
}
const root = new URL('../', import.meta.url)
const baselineSource = execFileSync('git', ['show', `${baselineRef}:src/protocol/sm4.ts`], { cwd: root, encoding: 'utf8' })
const sseSource = execFileSync('git', ['show', `${baselineRef}:src/protocol/sse.ts`], { cwd: root, encoding: 'utf8' })
// The original SSE module imports provider-errors, which is irrelevant to
// framing. Extract exactly the splitter function from the pinned revision.
const splitterSource = sseSource.match(/export function splitSseEvents\(buffer\) \{[\s\S]*?\n\}/)?.[0]
if (!splitterSource) throw new Error('Baseline must contain the original standalone SSE splitter')
const temporary = await mkdtemp(join(tmpdir(), 'codearts-protocol-benchmark-'))
try {
  await writeFile(join(temporary, 'baseline-sm4.mjs'), baselineSource)
  await writeFile(join(temporary, 'baseline-sse.mjs'), splitterSource)
  const baseline = await import(pathToFileURL(join(temporary, 'baseline-sm4.mjs')).href)
  const { splitSseEvents } = await import(pathToFileURL(join(temporary, 'baseline-sse.mjs')).href)
  const key = Buffer.alloc(16, 3), iv = Buffer.alloc(12, 5), aad = Buffer.from('synthetic-benchmark|1')
  const measure = (run: () => void, samples: number): Measurement => {
    // A few single calls let cold JIT compilation dominate small payloads.
    // Warm every case for a minimum time, then time batches of operations.
    const warmupStart = performance.now()
    let warmupRuns = 0
    do { run(); warmupRuns++ } while (warmupRuns < minimumWarmupRuns || performance.now() - warmupStart < warmupMilliseconds)
    const estimateMs = (performance.now() - warmupStart) / warmupRuns
    const iterationsPerSample = Math.max(1, Math.min(100_000, Math.ceil(targetSampleMilliseconds / estimateMs)))
    const sampleMs = Array.from({ length: samples }, () => {
      const start = performance.now()
      for (let i = 0; i < iterationsPerSample; i++) run()
      return (performance.now() - start) / iterationsPerSample
    })
    const sorted = [...sampleMs].sort((a, b) => a - b)
    return { medianMs: sorted[Math.floor(sorted.length / 2)], iterationsPerSample, warmupRuns, sampleMs }
  }
  console.log(`Node ${process.version}; native sm4-gcm=${getCiphers().includes('sm4-gcm')}; baseline=${baselineRef}`)
  for (const size of [128, 4096, 65536, 1048576]) {
    const plaintext = Buffer.alloc(size, 7)
    const expected = baseline.sm4GcmEncrypt(key, iv, plaintext, aad)
    const rows: CryptoRow[] = []
    for (const [name, encrypt, decrypt] of [
      ['baseline', baseline.sm4GcmEncrypt, baseline.sm4GcmDecrypt],
      ['selected', sm4GcmEncrypt, sm4GcmDecrypt],
      ['Electron fallback', encryptFallback, decryptFallback],
    ] as const) {
      const actual = encrypt(key, iv, plaintext, aad)
      assert.equal(Buffer.from(actual.ciphertext).toString('hex'), Buffer.from(expected.ciphertext).toString('hex'))
      assert.equal(Buffer.from(actual.tag).toString('hex'), Buffer.from(expected.tag).toString('hex'))
      assert.equal(Buffer.from(decrypt(key, iv, expected.ciphertext, expected.tag, aad)).toString('hex'), plaintext.toString('hex'))
      const encryptMeasurement = measure(() => { encrypt(key, iv, plaintext, aad) }, cryptoSamples)
      const decryptMeasurement = measure(() => { decrypt(key, iv, expected.ciphertext, expected.tag, aad) }, cryptoSamples)
      rows.push({ path: name, encryptMs: encryptMeasurement.medianMs, decryptMs: decryptMeasurement.medianMs, encryptMeasurement, decryptMeasurement })
    }
    report.crypto.push({ bytes: size, samples: cryptoSamples, paths: rows.map(row => ({ ...row, encryptSpeedup: rows[0].encryptMs / row.encryptMs, decryptSpeedup: rows[0].decryptMs / row.decryptMs })) })
    console.log(`\nSM4-GCM ${size} bytes (verified identical ciphertext, tag and plaintext)`)
    console.table(rows.map(row => ({ path: row.path, encryptMs: row.encryptMs.toFixed(3), encryptSpeedup: `${(rows[0].encryptMs / row.encryptMs).toFixed(1)}x`, decryptMs: row.decryptMs.toFixed(3), decryptSpeedup: `${(rows[0].decryptMs / row.decryptMs).toFixed(1)}x` })))
  }
  for (const [payloadCharacters, chunkCharacters] of [[4096, 64], [65536, 64], [1048576, 4096], [1048576, 64]]) {
    const frame = `data: ${'x'.repeat(payloadCharacters)}\r\n\r\n`
    const chunks = Array.from({ length: Math.ceil(frame.length / chunkCharacters) }, (_, index) => frame.slice(index * chunkCharacters, (index + 1) * chunkCharacters))
    const original = () => {
      let buffer = '', frames = 0
      for (const chunk of chunks) { const parsed = splitSseEvents(buffer + chunk); buffer = parsed.rest; frames += parsed.blocks.length }
      assert.equal(frames, 1); assert.equal(buffer, '')
    }
    const incremental = () => {
      const decoder = new SseDecoder(); let frames = 0
      for (const chunk of chunks) frames += decoder.push(chunk).length
      assert.equal(frames, 1); assert.equal(decoder.finish(), '')
    }
    const baselineMeasurement = measure(original, sseSamples), incrementalMeasurement = measure(incremental, sseSamples)
    const baselineMs = baselineMeasurement.medianMs, incrementalMs = incrementalMeasurement.medianMs
    const speedup = baselineMs / incrementalMs
    report.sse.push({ payloadCharacters, frameCharacters: frame.length, chunkCharacters, chunks: chunks.length, samples: sseSamples, baselineMs, incrementalMs, speedup, baselineMeasurement, incrementalMeasurement })
    console.log(`\nSSE ${payloadCharacters} character payload / ${chunkCharacters}-character chunks: baseline=${baselineMs.toFixed(3)}ms incremental=${incrementalMs.toFixed(3)}ms speedup=${speedup.toFixed(1)}x`)
  }
  if (outputPath) {
    await writeFile(outputPath, JSON.stringify(report, null, 2) + '\n')
    console.log(`\nMachine-readable results: ${outputPath}`)
  }
} finally {
  await rm(temporary, { recursive: true, force: true })
}
