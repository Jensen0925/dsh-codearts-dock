// Feed adapter chunks through the installed Host's real BlockAssembler.
// Only machines without a Host installation skip this check.
import { afterAll, test } from 'vitest'
import { findInstalledHost, loadInstalledHost } from './helpers/installed-host.ts'

const location = findInstalledHost()
if (!location) {
  test.skip('BlockAssembler integration: no local Host; set DSH_INSTALL_DIR', () => {})
} else {
  const { BlockAssembler, version, cleanup } = await loadInstalledHost(location)
  afterAll(cleanup)
  test(`adapter chunks survive the installed Host BlockAssembler (${version})`, async () => {
    const { createCodeArtsAdapter } = await import(new URL('../src/adapter.ts', import.meta.url).href)
    const chunks = [
      { reasoning: '让我想想' },
      { text: '你好' },
      { text: '，世界' },
      { toolCalls: [{ index: 0, id: 'call_1', function: { name: 'get_weather', arguments: '' } }] },
      { toolCalls: [{ index: 0, function: { arguments: '{"city":"BJ"}' } }] },
      { finish: 'tool_calls' },
      { usage: { inputTokens: 5, outputTokens: 9, totalTokens: 14 } },
      { done: true },
    ]
    const adapter = createCodeArtsAdapter({
      credentials: { resolve: async () => ({ key: { ak: 'A', sk: 'S', securityToken: 'T' } }) },
      catalog: { models: () => [], find: () => undefined },
      createClient: () => ({ heartbeat: async () => true, streamChat: async function* () { yield* chunks } }),
    })
    const asm = new BlockAssembler()
    for await (const chunk of adapter.stream({ provider: 'codearts-dock', model: 'm', messages: [] })) asm.push(chunk)
    const blocks = asm.blocks()
    const text = blocks.filter((block) => block.type === 'text').map((block) => block.text).join('')
    const reasoning = blocks.filter((block) => block.type === 'reasoning').map((block) => block.text).join('')
    const call = blocks.find((block) => block.type === 'tool-call')
    if (text !== '你好，世界') throw new Error(`text mismatch: ${text}`)
    if (reasoning !== '让我想想') throw new Error(`reasoning mismatch: ${reasoning}`)
    if (!call || call.name !== 'get_weather' || call.arguments !== '{"city":"BJ"}') throw new Error('tool-call mismatch')
    if (asm.finish?.kind !== 'tool-calls') throw new Error('finish mismatch')

    const plainChunks = [
      { reasoning: '先想' },
      { text: '只有文字' },
      { text: '，没有工具调用' },
      { finish: 'stop' },
      { usage: { inputTokens: 3, outputTokens: 7, totalTokens: 10 } },
      { done: true },
    ]
    const plainAdapter = createCodeArtsAdapter({
      credentials: { resolve: async () => ({ key: { ak: 'A', sk: 'S', securityToken: 'T' } }) },
      catalog: { models: () => [], find: () => undefined, resolveId: (id) => id },
      createClient: () => ({ heartbeat: async () => true, streamChat: async function* () { yield* plainChunks } }),
    })
    const plainAsm = new BlockAssembler()
    for await (const chunk of plainAdapter.stream({ provider: 'codearts-dock', model: 'm', messages: [] })) plainAsm.push(chunk)
    const plainText = plainAsm.blocks().filter((block) => block.type === 'text').map((block) => block.text).join('')
    const plainReasoning = plainAsm.blocks().filter((block) => block.type === 'reasoning').map((block) => block.text).join('')
    if (plainText !== '只有文字，没有工具调用') throw new Error(`settle text mismatch: ${plainText}`)
    if (plainReasoning !== '先想') throw new Error(`settle reasoning mismatch: ${plainReasoning}`)
  })

  test.each(['length', 'max_tokens'])('the Host drops truncated tool calls after %s', async (finish) => {
    const { createCodeArtsAdapter } = await import(new URL('../src/adapter.ts', import.meta.url).href)
    const adapter = createCodeArtsAdapter({
      credentials: { resolve: async () => ({ key: { ak: 'A', sk: 'S', securityToken: 'T' } }) },
      catalog: { models: () => [], find: () => undefined },
      createClient: () => ({ heartbeat: async () => true, streamChat: async function* () {
        yield { text: '正在读取' }
        yield { toolCalls: [{ index: 0, id: 'truncated', function: { name: 'read', arguments: '{"path":"long' } }] }
        yield { finish }
      } }),
    })
    const asm = new BlockAssembler()
    for await (const chunk of adapter.stream({ provider: 'codearts-dock', model: 'm', messages: [] })) asm.push(chunk)
    if (asm.finish.kind !== 'max-tokens') throw new Error(`finish mismatch: ${asm.finish.kind}`)
    const blocks = asm.blocks()
    if (blocks.length !== 1 || blocks[0].type !== 'text' || blocks[0].text !== '正在读取') {
      throw new Error(`truncated blocks mismatch: ${JSON.stringify(blocks)}`)
    }
  })
}
