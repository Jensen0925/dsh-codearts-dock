/** In-memory view generation only. No account store, network or browser work. */
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { Catalog } from '../src/catalog.ts'
import { createModelReader } from '../src/model-view.ts'

const catalog = new Catalog()
catalog.current = Array.from({ length: 10_000 }, (_, index) => {
  const id = 'model-' + index + '-' + '测'.repeat(120)
  return { id, name: id, context: 262144, maxOutput: 8192, strengths: ['high'], supportsImages: true }
})
catalog.source = 'gateway'
const settings = {
  modelSelectionScope: null, modelSelectionScopes: {},
  enabledModelIds: catalog.models().map(model => model.id), modelOverrides: {},
}
catalog.configure({ enabledIds: settings.enabledModelIds, overrides: settings.modelOverrides })
const read = createModelReader({
  catalog, settings, credentials: { source: 'env', accountId: undefined },
  profileModels: { managed: true }, ctx: { emit() {} }, baselineAdopted: false,
  baselinePending: false, catalogLoading: false, selectionIncomplete: false,
})

const first = read()
const summary = read('summary')
assert.equal(JSON.parse(summary.body!).counts.compatible, catalog.models().length)
const conditional = () => read(null, first.tag)
assert.deepEqual(conditional(), { tag: first.tag, body: null })

function medianMs(run: () => ReturnType<typeof read>, repetitions: number) {
  const samples: number[] = []
  for (let i = 0; i < 15; i++) {
    const start = performance.now()
    let last: ReturnType<typeof read>
    for (let j = 0; j < repetitions; j++) last = run()
    const elapsed = (performance.now() - start) / repetitions
    assert.equal(last.tag, first.tag)
    if (i >= 3) samples.push(elapsed)
  }
  samples.sort((a, b) => a - b)
  return (samples[5] + samples[6]) / 2
}

console.log(JSON.stringify({
  node: process.version, models: catalog.models().length,
  scope: 'in-memory model views, excluding profile I/O, HTTP and rendering',
  fullBytes: Buffer.byteLength(first.body!), summaryBytes: Buffer.byteLength(summary.body!),
  fullMedianMs: medianMs(() => read(), 1), conditionalMedianMs: medianMs(conditional, 1000),
}, null, 2))
