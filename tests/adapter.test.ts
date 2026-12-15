// Adapter-level checks against a fake gateway client: no network involved.
import assert from 'node:assert/strict'
import { test } from 'vitest';
import type { TokenUsage } from '@deepseek-ai/dsh-llm/types';
import { createCodeArtsAdapter, PROVIDER_ID } from '../src/adapter.ts';
import { Catalog } from '../src/catalog.ts';
import { parseWorkBuddyPromos, type ModelPromoCandidate } from '../src/promo.ts';
import { parseStreamEvent } from '../src/protocol/sse.ts';

type CatalogModel = {
  id: string;
  name: string;
  context: number;
  maxOutput: number;
  ratio: string;
  supportsImages: boolean;
  strengths: string[];
  defaultStrength?: string;
  limitedTimeHalfPrice?: boolean;
  promoCandidates?: ModelPromoCandidate[];
};

type GatewayEvent = {
  done?: boolean;
  text?: string;
  reasoning?: string;
  finish?: string;
  usage?: TokenUsage;
  toolCalls?: Array<{
    index: number;
    id?: string;
    function?: { name?: string; arguments?: string };
  }>;
};

type GatewayMessage = {
  role: string;
  content?: string;
  tool_calls?: Array<{ id: string }>;
  tool_call_id?: string;
};

type StreamChunk =
  | { type: 'block-start'; blockType: string }
  | { type: 'block-end'; index: number; block: { type: string; text?: string; name?: string; arguments?: string } }
  | { type: 'reasoning-delta'; text: string }
  | { type: 'text-delta'; text: string }
  | { type: 'tool-call-delta'; id: string; name: string; argumentsDelta: string }
  | { type: 'usage'; usage: TokenUsage }
  | { type: 'finish'; reason: { kind: string; failure?: { message: string; code?: string } } };

function fakeCatalog(models: CatalogModel[]) {
  const c = new Catalog();
  c.current = models; c.source = 'gateway';
  return c;
}

const models: CatalogModel[] = [
  { id:'m1', name:'Model One', context:131072, maxOutput:8192, ratio:'0.1x', supportsImages:true, strengths:[] },
  { id:'m2', name:'Model Two', context:200000, maxOutput:8192, ratio:'0.2x', supportsImages:false, strengths:['high','max'], defaultStrength:'high' },
];

// Build an adapter whose gateway client is a stub, so no request leaves the
// process while the real stream() logic runs.
function adapterWith(chunks: GatewayEvent[], credential = { key:{ ak:'AK', sk:'SK', securityToken:'TOKEN' } }) {
  const sent: unknown[] = [];
  const adapter = createCodeArtsAdapter({
    credentials: { resolve: async () => credential },
    catalog: fakeCatalog(models),
    createClient: () => ({
      heartbeat: async () => true,
      streamChat: async function* (req) { sent.push(req); yield* chunks; },
    }),
  });
  return { adapter, sent };
}

test('Dock never resolves or streams a model owned by the original codearts provider', async () => {
  const { adapter, sent } = adapterWith([{ text: 'Dock response' }, { done: true }]);
  assert.equal(PROVIDER_ID, 'codearts-dock');
  assert.deepEqual(await adapter.listModels('codearts'), []);
  await assert.rejects(adapter.resolveModel('codearts', 'm1'), /不服务于/);
  await assert.rejects(adapter.prepareCall('codearts', 'm1'), /不服务于/);
  await assert.rejects(async () => {
    for await (const _chunk of adapter.stream({ provider: 'codearts', model: 'm1', messages: [] })) {}
  }, /不服务于/);
  assert.deepEqual(sent, [], 'a foreign route cannot consume Dock credentials or reach its gateway');
});

function adapterWithPendingAccountSwitch() {
  const controller = new AbortController();
  const primary = { key: { ak: 'primary', sk: 'TEST_SK', securityToken: 'FAKE_PRIMARY_TOKEN' } };
  const backup = { key: { ak: 'backup', sk: 'TEST_SK', securityToken: 'FAKE_BACKUP_TOKEN' } };
  const failure = Object.assign(new Error('账号余额不足'), { status: 402 });
  const reported: unknown[] = [];
  const requested: string[] = [];
  let notifyStarted!: () => void;
  let resolveBackup!: (value: typeof backup) => void;
  let rejectBackup!: (error: unknown) => void;
  const started = new Promise<void>((resolve) => { notifyStarted = resolve; });
  const pending = new Promise<typeof backup>((resolve, reject) => { resolveBackup = resolve; rejectBackup = reject; });
  const adapter = createCodeArtsAdapter({
    credentials: { resolve: async () => primary },
    accountPool: {
      bind: (signal?: AbortSignal) => ({
        resolve: async () => primary,
        next: async (error) => {
          assert.equal(error, failure);
          notifyStarted();
          const credential = await pending;
          signal?.throwIfAborted();
          return credential;
        },
      }),
    },
    catalog: fakeCatalog(models),
    onError: (error) => { reported.push(error); },
    createClient: (key) => ({
      heartbeat: async () => true,
      streamChat: async function* () {
        requested.push(key.ak);
        if (key.ak === primary.key.ak) throw failure;
        yield { text: 'backup response' };
        yield { finish: 'stop' };
      },
    }),
  });
  return { adapter, controller, started, resolveBackup: () => resolveBackup(backup), rejectBackup, failure, reported, requested };
}

// The adapter caches clients behind #client; drive stream with a stubbed one.
async function collect(adapter: ReturnType<typeof createCodeArtsAdapter>, options: Record<string, unknown>): Promise<StreamChunk[]> {
  const out: StreamChunk[] = [];
  for await (const chunk of adapter.stream(options)) out.push(chunk as StreamChunk);
  return out;
}

function last<T>(items: readonly T[]): T {
  const item = items.at(-1);
  assert.ok(item, 'expected at least one item');
  return item;
}

function textDeltas(items: readonly StreamChunk[]): Extract<StreamChunk, { type: 'text-delta' }>[] {
  return items.filter((chunk): chunk is Extract<StreamChunk, { type: 'text-delta' }> => chunk.type === 'text-delta');
}

function finishChunk(items: readonly StreamChunk[]): Extract<StreamChunk, { type: 'finish' }> {
  const finish = items.find((chunk): chunk is Extract<StreamChunk, { type: 'finish' }> => chunk.type === 'finish');
  assert.ok(finish, 'expected a finish chunk');
  return finish;
}

function messagesFrom(request: unknown): GatewayMessage[] {
  assert.ok(request && typeof request === 'object' && 'messages' in request);
  const messages = request.messages;
  assert.ok(Array.isArray(messages));
  return messages as GatewayMessage[];
}

const check = (name: string, fn: () => void | Promise<void>) => test(name, fn);

await check('providerInfo names the route', async () => {
  const { adapter } = adapterWith([]);
  const info = adapter.providerInfo(PROVIDER_ID);
  assert.equal(info.id, PROVIDER_ID);
  assert.ok(info.name.length > 0);
});

await check('listModels renders the credit ratio into the name', async () => {
  const { adapter } = adapterWith([]);
  const list = await adapter.listModels(PROVIDER_ID);
  assert.equal(list.length, 2);
  assert.equal(list[0].name, 'Model One · 0.1x');
  assert.deepEqual(list[0].inputModalities, ['text','image']);
  assert.deepEqual(list[1].inputModalities, ['text']);
});

await check('image request targets use the 0.3 attachment contract', async () => {
  const { adapter } = adapterWith([]);
  assert.deepEqual(adapter.imageRequestTarget(PROVIDER_ID, 'm1', { width: 640, height: 480, bytes: 12345 }), {
    width: 640,
    height: 480,
    maxImageBytes: 12345,
    imageTargetBytes: 12345,
  });
});

await check('listModels keeps upstream promotions and ignores legacy congestion without inferring offers', async () => {
  const promoCandidates = parseWorkBuddyPromos([
    { modelIds: ['m1', 'm3'], badge: { label: '限时半价', labelEn: 'Limited-time half price' } },
  ], []);
  const legacyBusyModel = { ...models[0], busyLevel: 'congested' };
  const catalog = fakeCatalog([
    { ...legacyBusyModel, promoCandidates },
    { ...legacyBusyModel, id: 'm2' },
    { ...models[0], id: 'm3', promoCandidates },
    { ...models[0], id: 'm4', limitedTimeHalfPrice: true },
  ]);
  const adapter = createCodeArtsAdapter({
    credentials: { resolve: async () => ({ key: { ak: 'TEST_AK', sk: 'TEST_SK', securityToken: 'TEST_TOKEN' } }) },
    catalog,
  });
  const list = await adapter.listModels(PROVIDER_ID);
  assert.equal(list[0].badge.text.zh, '限时半价');
  assert.equal(list[0].badge.text.en, 'Limited-time half price');
  assert.equal('badge' in list[1], false, 'legacy model congestion never creates a badge');
  assert.equal(list[2].badge.text.zh, '限时半价');
  assert.equal('badge' in list[3], false, 'a legacy half-price flag does not create a promotion');
});

await check('resolveModel declares context, output cap, and reasoning', async () => {
  const { adapter } = adapterWith([]);
  const model = await adapter.resolveModel(PROVIDER_ID, 'm2');
  assert.ok('context' in model, 'known models include context metadata');
  assert.ok(model.context, 'known models expose their context window');
  assert.equal(model.context.contextWindow, 200000);
  assert.equal(model.defaultMaxTokens, 8192);
  assert.ok(model.reasoning, 'm2 declares thinking levels');
  assert.equal(model.reasoning.defaultEffort, 'high');
  const ids = model.reasoning.efforts.map(e => e.id);
  assert.deepEqual(ids, ['off','high','max']);
});

await check('a model with no levels declares no reasoning', async () => {
  const { adapter } = adapterWith([]);
  const model = await adapter.resolveModel(PROVIDER_ID, 'm1');
  assert.equal('reasoning' in model, false);
});

await check('text and reasoning deltas emit block lifecycle and a stop finish', async () => {
  const { adapter } = adapterWith([
    { reasoning:'think' },
    { text:'Hello' },
    { text:' world' },
    { usage:{ inputTokens:10, outputTokens:2, totalTokens:12 } },
    { finish:'stop' },
  ]);
  const out = await collect(adapter, { provider: PROVIDER_ID, model:'m1', messages:[{role:'user',content:[{type:'text',text:'hi'}]}] });
  const kinds = out.filter(c => c.type!=='block-end').map(c => c.type);
  assert.deepEqual(kinds, ['block-start','reasoning-delta','block-start','text-delta','text-delta','usage','finish']);
  const text = textDeltas(out).map((chunk) => chunk.text).join('');
  assert.equal(text, 'Hello world');
  const finish = finishChunk(out);
  assert.equal(finish.reason.kind, 'stop');
});

await check('tool-call deltas accumulate into one block and finish as tool-calls', async () => {
  const { adapter } = adapterWith([
    { toolCalls:[{ index:0, id:'call_1', function:{ name:'get_weather', arguments:'' } }] },
    { toolCalls:[{ index:0, function:{ arguments:'{"city":"BJ"}' } }] },
    { finish:'tool_calls' },
  ]);
  const out = await collect(adapter, { provider: PROVIDER_ID, model:'m1', messages:[{role:'user',content:[{type:'text',text:'weather'}]}] });
  const starts = out.filter((c): c is Extract<StreamChunk, { type: 'block-start' }> => c.type === 'block-start');
  assert.equal(starts.length, 1);
  assert.equal(last(starts).blockType, 'tool-call');
  const deltas = out.filter((c): c is Extract<StreamChunk, { type: 'tool-call-delta' }> => c.type === 'tool-call-delta');
  assert.equal(deltas.length, 2);
  assert.equal(deltas[0]?.id, 'call_1');
  assert.equal(deltas[0]?.name, 'get_weather');
  assert.equal(deltas[1]?.argumentsDelta, '{"city":"BJ"}');
  assert.equal(finishChunk(out).reason.kind, 'tool-calls');
});

await check('fragmented tool names accumulate for Host deltas and authoritative final blocks', async () => {
  const { adapter } = adapterWith([
    { toolCalls: [{ index: 0, id: 'call_1', function: { name: 'get_', arguments: '{"city":' } }] },
    { toolCalls: [{ index: 1, id: 'call_2', function: { name: 'read_', arguments: '{}' } }] },
    { toolCalls: [{ index: 0, function: { name: 'weather', arguments: '"BJ"}' } }] },
    { toolCalls: [{ index: 1, function: { name: 'file' } }] },
    { finish: 'tool_calls' },
  ]);
  const out = await collect(adapter, { provider: PROVIDER_ID, model: 'm1', messages: [] });
  const deltas = out.filter((c): c is Extract<StreamChunk, { type: 'tool-call-delta' }> => c.type === 'tool-call-delta');
  assert.deepEqual(deltas.map(c => c.name), ['get_', 'read_', 'get_weather', 'read_file']);
  const ends = out.filter((c): c is Extract<StreamChunk, { type: 'block-end' }> => c.type === 'block-end');
  assert.deepEqual(ends.map(c => [c.block.name, c.block.arguments]), [
    ['get_weather', '{"city":"BJ"}'], ['read_file', '{}'],
  ]);
});

await check('text resumed after a tool call closes with only the new block content', async () => {
  const { adapter } = adapterWith([
    { text: 'before' },
    { toolCalls: [{ index: 0, id: 'call_1', function: { name: 'tool', arguments: '{}' } }] },
    { text: 'after' },
    { text: ' tool' },
    { finish: 'tool_calls' },
  ]);
  const out = await collect(adapter, { provider: PROVIDER_ID, model: 'm1', messages: [] });
  const ends = out.filter((c): c is Extract<StreamChunk, { type: 'block-end' }> => c.type === 'block-end' && c.block.type === 'text');
  assert.deepEqual(ends.map(c => c.block.text), ['before', 'after tool']);
  assert.equal(ends.map(c => c.block.text).join(''), textDeltas(out).map(c => c.text).join(''));
});

await check('developer messages become system, and tool results become tool messages', async () => {
  const { adapter, sent } = adapterWith([{ text:'ok' }, { finish:'stop' }]);
  await collect(adapter, {
    provider: PROVIDER_ID, model:'m1',
    messages: [
      { role:'developer', content:[{type:'text',text:'be brief'}] },
      { role:'user', content:[{type:'text',text:'hi'}] },
      { role:'assistant', content:[
          {type:'text',text:'calling'},
          {type:'tool-call', id:'c1', name:'f', arguments:'{}'} ] },
      { role:'tool', toolCallId:'c1', content:[{type:'text',text:'result'}] },
    ],
  });
  const msgs = messagesFrom(sent[0]);
  assert.equal(msgs[0].role, 'system');
  assert.equal(msgs[0].content, 'be brief');
  assert.equal(msgs[1].role, 'user');
  assert.equal(msgs[2].role, 'assistant');
  assert.ok(msgs[2].tool_calls, 'assistant message includes tool calls');
  assert.equal(msgs[2].tool_calls[0]?.id, 'c1');
  assert.equal(msgs[3].role, 'tool');
  assert.equal(msgs[3].tool_call_id, 'c1');
  assert.equal(msgs[3].content, 'result');
});

await check('system prompt is sent as the leading system message', async () => {
  const { adapter, sent } = adapterWith([{ finish:'stop' }]);
  await collect(adapter, { provider: PROVIDER_ID, model:'m1', system:'SYS', messages:[] });
  const messages = messagesFrom(sent[0]);
  assert.equal(messages[0]?.role, 'system');
  assert.equal(messages[0]?.content, 'SYS');
});

await check('a gateway failure becomes an error finish, not a throw', async () => {
  const a = createCodeArtsAdapter({
    credentials: { resolve: async () => ({ key:{ ak:'A', sk:'S', securityToken:'T' } }) },
    catalog: fakeCatalog(models),
    createClient: () => ({
      heartbeat: async () => true,
      streamChat: async function* () { throw new Error('upstream exploded'); },
    }),
  });
  const out = await collect(a, { provider: PROVIDER_ID, model:'m1', messages:[] });
  const finish = finishChunk(out);
  assert.equal(finish.reason.kind, 'error');
  assert.ok(finish.reason.failure, 'error finish includes the upstream failure');
  assert.match(finish.reason.failure.message, /exploded/);
});

await check('request failures notify once and preserve error chunks, open-block closure and heartbeat release', async () => {
  const failure = Object.assign(new Error('upstream failed'), { status: 429 });
  const reported: unknown[] = [];
  const heartbeats: string[] = [];
  let requests = 0;
  const adapter = createCodeArtsAdapter({
    credentials: {
      resolve: async () => ({ key: { ak: 'TEST_AK', sk: 'TEST_SK', securityToken: 'TEST_TOKEN' } }),
    },
    catalog: fakeCatalog(models),
    onError: (error) => { reported.push(error); },
    createClient: () => ({
      heartbeat: async (state) => { heartbeats.push(state); },
      streamChat: async function* () { requests++; yield { text: 'partial' }; throw failure; },
    }),
  });
  const out = await collect(adapter, { provider: PROVIDER_ID, model: 'm1', messages: [] });
  assert.deepEqual(reported, [failure]);
  assert.equal(requests, 1, 'failure reporting never replays a partially emitted stream');
  assert.deepEqual(heartbeats, ['busy', 'idle']);
  assert.equal(out.at(-2)?.type, 'block-end');
  assert.equal(finishChunk(out).reason.kind, 'error');
});

await check('concurrent streams keep the client resolved for each request and notify their own failure', async () => {
  const reported: unknown[] = [];
  const failures = { first: new Error('first account failed'), second: new Error('second account failed') };
  let releaseFirst!: () => void;
  let releaseSecond!: () => void;
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const secondGate = new Promise<void>((resolve) => { releaseSecond = resolve; });
  let notifyStarted!: () => void;
  const bothStarted = new Promise<void>((resolve) => { notifyStarted = resolve; });
  let started = 0;
  let resolved = 0;
  const credentials = {
    accountId: '',
    resolve: async () => {
      const id = resolved++ === 0 ? 'first' : 'second';
      credentials.accountId = id;
      return { key: { ak: id, sk: 'TEST_SK', securityToken: id }, accountId: id };
    },
  };
  const adapter = createCodeArtsAdapter({
    credentials, catalog: fakeCatalog(models), onError: (error) => { reported.push(error); },
    createClient: (key) => ({
      heartbeat: async () => true,
      streamChat: async function* () {
        if (++started === 2) notifyStarted();
        await (key.ak === 'first' ? firstGate : secondGate);
        throw failures[key.ak as keyof typeof failures];
      },
    }),
  });
  const options = { provider: PROVIDER_ID, model: 'm1', messages: [] };
  const first = collect(adapter, options);
  const second = collect(adapter, options);
  await bothStarted;
  assert.equal(credentials.accountId, 'second', 'another resolution changed the provider current account');
  releaseFirst();
  assert.equal(finishChunk(await first).reason.failure?.message, failures.first.message);
  releaseSecond();
  assert.equal(finishChunk(await second).reason.failure?.message, failures.second.message);
  assert.deepEqual(reported, [failures.first, failures.second]);
});

await check('credential failures notify once and retain the original rejected stream', async () => {
  const failure = Object.assign(new Error('offline test credentials unavailable'), { name: 'CredentialError' });
  const reported: unknown[] = [];
  let created = false;
  const adapter = createCodeArtsAdapter({
    credentials: { resolve: async () => { throw failure; } },
    catalog: fakeCatalog(models),
    onError: (error) => { reported.push(error); },
    createClient: () => { created = true; },
  });
  await assert.rejects(collect(adapter, { provider: PROVIDER_ID, model: 'm1', messages: [] }), (error) => error === failure);
  assert.deepEqual(reported, [failure]);
  assert.equal(created, false, 'no heartbeat or stream client exists when credentials fail');
});

await check('throwing and rejecting failure callbacks cannot replace the model failure', async () => {
  for (const onError of [() => { throw new Error('test history unavailable'); }, async () => { throw new Error('test history write rejected'); }]) {
    const failure = new Error('original upstream test failure');
    const adapter = createCodeArtsAdapter({
      credentials: { resolve: async () => ({ key: { ak: 'TEST_AK', sk: 'TEST_SK', securityToken: 'TEST_TOKEN' } }) },
      catalog: fakeCatalog(models), onError,
      createClient: () => ({ heartbeat: async () => true, streamChat: async function* () { throw failure; } }),
    });
    const out = await collect(adapter, { provider: PROVIDER_ID, model: 'm1', messages: [] });
    assert.equal(finishChunk(out).reason.kind, 'error');
    assert.equal(finishChunk(out).reason.failure?.message, failure.message);
    const noCredential = createCodeArtsAdapter({ credentials: { resolve: async () => { throw failure; } }, catalog: fakeCatalog(models), onError });
    await assert.rejects(collect(noCredential, { provider: PROVIDER_ID, model: 'm1', messages: [] }), (error) => error === failure);
    await new Promise(setImmediate);
  }
});

await check('successful streams and user cancellations never notify request failure history', async () => {
  const reported: unknown[] = [];
  for (const mode of ['success', 'aborted-signal', 'aborted-signal-failure']) {
    const controller = new AbortController();
    const heartbeats: string[] = [];
    const adapter = createCodeArtsAdapter({
      credentials: {
        resolve: async () => ({ key: { ak: 'TEST_AK', sk: 'TEST_SK', securityToken: 'TEST_TOKEN' } }),
      },
      catalog: fakeCatalog(models),
      onError: (error) => { reported.push(error); },
      createClient: () => ({
        heartbeat: async (state) => { heartbeats.push(state); },
        streamChat: async function* () {
          if (mode.startsWith('aborted-signal')) controller.abort();
          if (mode === 'aborted-signal-failure') throw new Error('test transport ended after cancellation');
          yield { text: 'test response' };
          yield { finish: 'stop' };
        },
      }),
    });
    const out = await collect(adapter, { provider: PROVIDER_ID, model: 'm1', messages: [], signal: controller.signal });
    assert.equal(finishChunk(out).reason.kind, mode === 'success' ? 'stop' : 'aborted');
    assert.deepEqual(heartbeats, ['busy', 'idle']);
  }
  const caller = new AbortController();
  const cancelledCredential = createCodeArtsAdapter({
    credentials: { resolve: async () => { caller.abort(); throw caller.signal.reason; } },
    catalog: fakeCatalog(models), onError: (error) => { reported.push(error); },
  });
  const result = await collect(cancelledCredential, { provider: PROVIDER_ID, model: 'm1', messages: [], signal: caller.signal });
  assert.equal(finishChunk(result).reason.kind, 'aborted');
  assert.deepEqual(reported, []);
});

await check('an AbortError without a cancelled signal is reported instead of looking like a manual stop', async () => {
  const stages: string[] = [];
  const fail = () => { throw new DOMException('private transport detail', 'AbortError'); };
  const adapter = createCodeArtsAdapter({
    credentials: { resolve: async () => ({ key: {} }) }, catalog: fakeCatalog(models),
    onError: (_error, phase) => { stages.push(phase); },
    createClient: () => ({ heartbeat: async () => true, streamChat: async function* () { fail(); } }),
  });
  const opts = { provider: PROVIDER_ID, model: 'm1', messages: [] };
  const result = await collect(adapter, opts);
  assert.equal(finishChunk(result).reason.kind, 'error');
  assert.equal(finishChunk(result).reason.failure?.code, 'REQUEST_FAILED');
  assert.doesNotMatch(JSON.stringify(result), /private transport detail/);
  const credentialFailure = createCodeArtsAdapter({
    credentials: { resolve: async () => fail() }, catalog: fakeCatalog(models),
    onError: (_error, phase) => { stages.push(phase); },
  });
  await assert.rejects(collect(credentialFailure, opts), { name: 'AbortError' });
  assert.deepEqual(stages, ['before_output', 'credentials']);
});

await check('cancelling while backup credentials resolve finishes as aborted without reporting the original failure', async () => {
  const setup = adapterWithPendingAccountSwitch();
  const pending = collect(setup.adapter, { provider: PROVIDER_ID, model: 'm1', messages: [], signal: setup.controller.signal });
  await setup.started;
  setup.controller.abort();
  setup.resolveBackup();
  const out = await pending;
  assert.deepEqual(finishChunk(out).reason, { kind: 'aborted', failure: { message: '已取消', code: 'ABORTED' } });
  assert.equal(out.filter(chunk => chunk.type === 'finish').length, 1);
  assert.deepEqual(setup.reported, []);
  assert.deepEqual(setup.requested, ['primary'], 'cancellation must not start a backup model request');
});

await check('ordinary backup credential failures preserve and report the original upstream error', async () => {
  const setup = adapterWithPendingAccountSwitch();
  const pending = collect(setup.adapter, { provider: PROVIDER_ID, model: 'm1', messages: [], signal: setup.controller.signal });
  await setup.started;
  setup.rejectBackup(new Error('backup credential exchange unavailable'));
  const out = await pending;
  assert.equal(finishChunk(out).reason.kind, 'error');
  assert.equal(finishChunk(out).reason.failure?.message, setup.failure.message);
  assert.deepEqual(setup.reported, [setup.failure]);
  assert.deepEqual(setup.requested, ['primary']);
});

await check('successfully resolved backup credentials still retry before output', async () => {
  const setup = adapterWithPendingAccountSwitch();
  const pending = collect(setup.adapter, { provider: PROVIDER_ID, model: 'm1', messages: [], signal: setup.controller.signal });
  await setup.started;
  setup.resolveBackup();
  const out = await pending;
  assert.equal(finishChunk(out).reason.kind, 'stop');
  assert.equal(textDeltas(out).map(chunk => chunk.text).join(''), 'backup response');
  assert.deepEqual(setup.reported, []);
  assert.deepEqual(setup.requested, ['primary', 'backup']);
});

await check('a slow busy heartbeat cannot block starting the model stream', async () => {
  let requested = false;
  const adapter = createCodeArtsAdapter({
    credentials: { resolve: async () => ({ key: { ak: 'TEST_AK', sk: 'TEST_SK', securityToken: 'TEST_TOKEN' } }) },
    catalog: fakeCatalog(models),
    createClient: () => ({
      heartbeat: async (state) => state === 'busy' ? new Promise(() => {}) : true,
      streamChat: async function* () { requested = true; yield { finish: 'stop' }; },
    }),
  });
  const outcome = await Promise.race([
    collect(adapter, { provider: PROVIDER_ID, model: 'm1', messages: [] }).then(() => 'settled'),
    new Promise<string>((resolve) => setTimeout(() => resolve('blocked'), 100)),
  ]);
  assert.equal(outcome, 'settled');
  assert.equal(requested, true);
});

await check('max-tokens maps through', async () => {
  const { adapter } = adapterWith([{ finish:'length' }]);
  const out = await collect(adapter, { provider: PROVIDER_ID, model:'m1', messages:[] });
  assert.equal(finishChunk(out).reason.kind, 'max-tokens');
});

await check('usage arriving after finish is still reported, in stream order', async () => {
  // The gateway sends finish BEFORE usage and then [DONE]. Returning on
  // finish would silently drop the token counts.
  const { adapter } = adapterWith([
    { text:'hi' },
    { finish:'length' },
    { usage:{ inputTokens:17, outputTokens:600, totalTokens:617 } },
    { done:true },
  ]);
  const out = await collect(adapter, { provider: PROVIDER_ID, model:'m1', messages:[] });
  const types = out.map(c=>c.type);
  assert.ok(types.indexOf('usage') >= 0, 'usage must be emitted');
  assert.equal(types.at(-1), 'finish', 'finish is last');
  const usage = out.find((c): c is Extract<StreamChunk, { type: 'usage' }> => c.type === 'usage');
  assert.ok(usage, 'usage must be emitted');
  assert.equal(usage.usage.inputTokens, 17);
  assert.equal(usage.usage.outputTokens, 600);
  assert.equal(finishChunk(out).reason.kind, 'max-tokens');
});

await check('OpenAI prompt-cache usage reaches the Host as disjoint input buckets', async () => {
  const parsed = parseStreamEvent(JSON.stringify({ choices: [], usage: {
    prompt_tokens: 1952,
    completion_tokens: 3,
    total_tokens: 1955,
    prompt_tokens_details: { cached_tokens: 1920 },
    completion_tokens_details: { reasoning_tokens: 0 },
  } }));
  const { adapter } = adapterWith([{ finish: 'stop' }, parsed as GatewayEvent, { done: true }]);
  const out = await collect(adapter, { provider: PROVIDER_ID, model: 'm1', messages: [] });
  const usage = out.find((chunk): chunk is Extract<StreamChunk, { type: 'usage' }> => chunk.type === 'usage');
  assert.ok(usage, 'usage must be emitted');
  assert.deepEqual(usage.usage, {
    inputTokens: 32,
    outputTokens: 3,
    totalTokens: 1955,
    cacheReadTokens: 1920,
    reasoningTokens: 0,
  });
  assert.equal(usage.usage.inputTokens + (usage.usage.cacheReadTokens ?? 0), 1952);
  assert.equal(out.at(-1)?.type, 'finish');
});

await check('already disjoint cache and reasoning counters pass through without another subtraction', async () => {
  const expected: TokenUsage = {
    inputTokens: 4,
    outputTokens: 9,
    totalTokens: 333,
    cacheReadTokens: 300,
    cacheWriteTokens: 20,
    reasoningTokens: 7,
  };
  const { adapter } = adapterWith([{ usage: expected }, { done: true }]);
  const out = await collect(adapter, { provider: PROVIDER_ID, model: 'm1', messages: [] });
  const usage = out.find((chunk): chunk is Extract<StreamChunk, { type: 'usage' }> => chunk.type === 'usage');
  assert.ok(usage, 'usage must be emitted');
  assert.deepEqual(usage.usage, expected);
});

await check('usage preserves explicit zero counters and omits unreported optional counters', async () => {
  for (const expected of [
    { inputTokens: 0, outputTokens: 0, totalTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 },
    { inputTokens: 10, outputTokens: 2 },
  ] satisfies TokenUsage[]) {
    const { adapter } = adapterWith([{ usage: expected }, { done: true }]);
    const out = await collect(adapter, { provider: PROVIDER_ID, model: 'm1', messages: [] });
    const usage = out.find((chunk): chunk is Extract<StreamChunk, { type: 'usage' }> => chunk.type === 'usage');
    assert.ok(usage, 'usage must be emitted');
    assert.deepEqual(usage.usage, expected);
  }
});

await check('exactly one finish chunk is emitted', async () => {
  const { adapter } = adapterWith([{ text:'x' }, { finish:'stop' }, { done:true }]);
  const out = await collect(adapter, { provider: PROVIDER_ID, model:'m1', messages:[] });
  assert.equal(out.filter(c=>c.type==='finish').length, 1);
});

await check('a done frame without a finish reason still settles as stop', async () => {
  const { adapter } = adapterWith([{ text:'x' }, { done:true }]);
  const out = await collect(adapter, { provider: PROVIDER_ID, model:'m1', messages:[] });
  assert.equal(last(out).type, 'finish');
  assert.equal(finishChunk(out).reason.kind, 'stop');
});

await check('a display name is resolved to the gateway model id', async () => {
  // The gateway answers `GLM-5.2 · 0.7x` with HTTP 200 and an empty body, so a
  // display string must never reach the wire.
  const cat = new Catalog();
  cat.current = [{ id:'GLM-5.2', name:'GLM-5.2', context:1, maxOutput:1, ratio:'0.7x', supportsImages:false, strengths:[] }];
  cat.source = 'gateway';
  assert.equal(cat.resolveId('GLM-5.2'), 'GLM-5.2');
  assert.equal(cat.resolveId('GLM-5.2 · 0.7x'), 'GLM-5.2');
  assert.equal(cat.resolveId('glm-5.2'), 'GLM-5.2');
  assert.equal(cat.resolveId('  GLM-5.2  '), 'GLM-5.2');
  // An unknown value passes through unchanged rather than vanishing.
  assert.equal(cat.resolveId('not-a-model'), 'not-a-model');
});

await check('model aliases retain effective budgets and capabilities through adapter dispatch', async () => {
  const catalog = fakeCatalog([{
    id: 'GLM-5.2', name: 'GLM-5.2', context: 202752, maxOutput: 32768,
    ratio: '0.7x', supportsImages: true, strengths: ['high', 'max'], defaultStrength: 'high',
  }]);
  catalog.configure({ overrides: {
    'GLM-5.2': { context: 131072, images: false, allowOff: false, defaultStrength: 'max' },
  } });
  const sent: Array<{ model: string; maxTokens?: number; reasoningEffort?: string }> = [];
  const adapter = createCodeArtsAdapter({
    credentials: { resolve: async () => ({ key: { ak: 'TEST_AK', sk: 'TEST_SK', securityToken: 'TEST_TOKEN' } }) },
    catalog,
    createClient: () => ({
      heartbeat: async () => true,
      streamChat: async function* (request) { sent.push(request); yield { text: 'OK' }; yield { finish: 'stop' }; },
    }),
  });
  for (const alias of ['GLM-5.2', 'GLM-5.2 · 0.7x', 'glm-5.2', '  GLM-5.2  ']) {
    const prepared = await adapter.prepareCall(PROVIDER_ID, alias);
    const model = prepared.model;
    assert.equal(model.id, alias, 'Host metadata preserves the exact requested route identity');
    assert.ok('context' in model && 'defaultMaxTokens' in model && 'inputModalities' in model && 'reasoning' in model && model.reasoning);
    assert.deepEqual(model.context, { contextWindow: 131072 }, alias);
    assert.equal(model.defaultMaxTokens, 32768, alias);
    assert.deepEqual(model.inputModalities, ['text'], alias);
    assert.equal(model.reasoning.defaultEffort, 'max', alias);
    assert.deepEqual(model.reasoning.efforts.map(effort => effort.id), ['high', 'max'], alias);
    const out = await collect(adapter, {
      provider: PROVIDER_ID, model: alias, messages: [], reasoningEffort: model.reasoning.defaultEffort,
    });
    assert.equal(finishChunk(out).reason.kind, 'stop', alias);
    assert.equal(last(sent).model, 'GLM-5.2', alias);
    assert.equal(last(sent).maxTokens, model.defaultMaxTokens, alias);
    assert.equal(last(sent).reasoningEffort, 'max', alias);
  }
});

await check('known small-window models stay out of the picker and reject aliases before provider I/O', async () => {
  const catalog = fakeCatalog([
    { ...models[0], id: 'small-32k', name: 'Small 32K', context: 32768 },
    { ...models[0], id: 'small-64k', name: 'Small 64K', context: 65536 },
    { ...models[0], id: 'usable', name: 'Usable', context: 131072 },
  ]);
  let credentialReads = 0;
  let clientCreations = 0;
  const adapter = createCodeArtsAdapter({
    catalog,
    credentials: { resolve: async () => {
      credentialReads++;
      return { key: { ak: 'TEST_AK', sk: 'TEST_SK', securityToken: 'TEST_TOKEN' } };
    } },
    createClient: () => { clientCreations++; throw new Error('small windows must reject before client creation'); },
  });
  assert.deepEqual((await adapter.listModels(PROVIDER_ID)).map(model => model.id), ['usable']);
  const contextFailure = (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /128K/);
    assert.ok('code' in error && 'status' in error);
    assert.equal(error.code, 'INVALID_MODEL_CONTEXT');
    assert.equal(error.status, 422);
    const descriptor = Object.getOwnPropertyDescriptor(error, 'failure');
    assert.ok(descriptor && 'value' in descriptor, 'Host normalization needs an own data-backed failure');
    assert.deepEqual(descriptor.value, { message: error.message, code: error.code, status: error.status });
    return true;
  };
  for (const alias of ['small-32k', 'Small 32K · 0.1x', 'SMALL-64K', '  small-64k  ']) {
    await assert.rejects(adapter.resolveModel(PROVIDER_ID, alias), contextFailure);
    await assert.rejects(collect(adapter, { provider: PROVIDER_ID, model: alias, messages: [] }), contextFailure);
  }
  assert.equal(credentialReads, 0);
  assert.equal(clientCreations, 0);
  assert.equal(catalog.find('small-32k')?.context, 32768, 'the upstream model window remains truthful');
});

await check('unknown model ids keep bare metadata and pass through dispatch', async () => {
  const { adapter, sent } = adapterWith([{ text: 'OK' }, { finish: 'stop' }]);
  assert.deepEqual(await adapter.resolveModel(PROVIDER_ID, 'not-a-model'), {
    provider: PROVIDER_ID, id: 'not-a-model', name: 'not-a-model',
  });
  await collect(adapter, { provider: PROVIDER_ID, model: 'not-a-model', messages: [] });
  const request = last(sent);
  assert.ok(request && typeof request === 'object' && 'model' in request && 'maxTokens' in request);
  assert.equal(request.model, 'not-a-model');
  assert.equal(request.maxTokens, undefined);
});

await check('a reasoning-only reply reports missing content without inventing assistant text', async () => {
  const { adapter } = adapterWith([
    { reasoning: '想了很久但没有正文' },
    { finish: 'stop' },
    { done: true },
  ]);
  const out = await collect(adapter, { provider: PROVIDER_ID, model: 'm1', messages: [], maxTokens: 60 });
  const text = textDeltas(out).map((chunk) => chunk.text).join('');
  assert.equal(text, '');
  assert.equal(finishChunk(out).reason.kind, 'error');
  assert.match(finishChunk(out).reason.failure?.message ?? '', /未收到正文/);
});

await check('a normal reply is left alone by the reasoning-only guard', async () => {
  const { adapter } = adapterWith([{ text: '正常回复' }, { finish: 'stop' }, { done: true }]);
  const out = await collect(adapter, { provider: PROVIDER_ID, model: 'm1', messages: [] });
  const text = textDeltas(out).map((chunk) => chunk.text).join('');
  assert.equal(text, '正常回复');
});

await check('plain-string assistant history remains a valid chat message', async () => {
  const { adapter, sent } = adapterWith([{ text: 'ok' }, { finish: 'stop' }]);
  const out = await collect(adapter, { provider: PROVIDER_ID, model: 'm1', messages: [{ role: 'assistant', content: 'previous answer' }, { role: 'user', content: 'continue' }] });
  assert.equal(finishChunk(out).reason.kind, 'stop');
  assert.deepEqual(messagesFrom(sent[0]), [{ role: 'assistant', content: 'previous answer' }, { role: 'user', content: 'continue' }]);
});

await check('client cache follows secret-key rotation and a changed gateway', async () => {
  const key = { ak: 'offline-ak', sk: 'offline-sk-1', securityToken: 'offline-token' };
  let gateway = 'https://first.example.test';
  const created: string[] = [];
  const adapter = createCodeArtsAdapter({
    credentials: { resolve: async () => ({ key }) }, catalog: fakeCatalog(models), gateway: () => gateway,
    createClient: current => {
      created.push(current.sk);
      return { heartbeat: async () => true, streamChat: async function* () { yield { finish: 'stop' }; } };
    },
  });
  const options = { provider: PROVIDER_ID, model: 'm1', messages: [] };
  await collect(adapter, options);
  await collect(adapter, options);
  assert.deepEqual(created, ['offline-sk-1'], 'unchanged credentials reuse the negotiated client');
  key.sk = 'offline-sk-2';
  await collect(adapter, options);
  gateway = 'https://second.example.test';
  await collect(adapter, options);
  assert.deepEqual(created, ['offline-sk-1', 'offline-sk-2', 'offline-sk-2']);
});

await check('lazy attachment services and Host image budgets produce an image URL', async () => {
  let getterCalls = 0;
  let request: any;
  const imageData = Buffer.from('offline image bytes');
  const adapter = createCodeArtsAdapter({
    credentials: { resolve: async () => ({ key: { ak: 'AK', sk: 'SK', securityToken: 'TOKEN' } }) },
    catalog: fakeCatalog(models),
    attachments: () => {
      getterCalls++;
      return {
        readImageRequest: async (_ref: unknown, target: Record<string, number>) => {
          // Mirror the Host contract so missing or renamed budget fields fail this test.
          for (const field of ['width', 'height', 'maxImageBytes', 'imageTargetBytes']) {
            assert.ok(Number.isSafeInteger(target[field]), `expected integer ${field}`);
          }
          assert.deepEqual(target, { width: 120, height: 80, maxImageBytes: 1234, imageTargetBytes: 1234 });
          return { mediaType: 'image/png', data: imageData };
        },
      };
    },
    createClient: () => ({ heartbeat: async () => true, streamChat: async function* (value) { request = value; yield { finish: 'stop' }; } }),
  });
  await collect(adapter, {
    provider: PROVIDER_ID,
    model: 'm1',
    messages: [{ role: 'user', content: [{ type: 'image', attachment: { mediaType: 'image/png', width: 120, height: 80, bytes: 1234 } }] }],
  });
  assert.equal(getterCalls, 1);
  assert.deepEqual(request.messages[0].content, [
    { type: 'image_url', image_url: { url: `data:image/png;base64,${imageData.toString('base64')}` } },
  ]);
});

await check('unreadable image attachments leave an explicit note in the user message', async () => {
  let request: any;
  const adapter = createCodeArtsAdapter({
    credentials: { resolve: async () => ({ key: { ak: 'AK', sk: 'SK', securityToken: 'TOKEN' } }) },
    catalog: fakeCatalog(models), attachments: { readImageRequest: async () => { throw new Error('offline missing attachment'); } },
    createClient: () => ({ heartbeat: async () => true, streamChat: async function* (value) { request = value; yield { finish: 'stop' }; } }),
  });
  await collect(adapter, { provider: PROVIDER_ID, model: 'm1', messages: [{ role: 'user', content: [{ type: 'text', text: 'Describe this:' }, { type: 'image', attachment: { mediaType: 'image/png' } }] }] });
  assert.match(request.messages[0].content, /Describe this:.*图片.*无法读取/);
});

await check('the lazy Host attachment service receives the advertised target only for retained images', async () => {
  const image = { width: 640, height: 480, bytes: 3, mediaType: 'image/png' };
  const reads: unknown[] = [];
  const sent: unknown[] = [];
  const adapter = createCodeArtsAdapter({
    credentials: { resolve: async () => ({ key: { ak: 'AK', sk: 'SK', securityToken: 'TOKEN' } }) },
    catalog: fakeCatalog(models),
    attachments: () => ({
      readImageRequest: async (ref, target) => {
        reads.push({ ref, target });
        return { data: Uint8Array.of(1, 2, 3), mediaType: 'image/png' };
      },
    }),
    createClient: () => ({ heartbeat: async () => true, streamChat: async function* (value) { sent.push(value); yield { text: 'ok' }; yield { finish: 'stop' }; } }),
  });
  await collect(adapter, {
    provider: PROVIDER_ID,
    model: 'm1',
    messages: [{ role: 'user', content: [
      { type: 'image', attachment: { ...image, attachmentId: 'old-image' }, offloaded: true },
      { type: 'image', attachment: image },
    ] }],
  });
  assert.deepEqual(reads, [{ ref: image, target: adapter.imageRequestTarget(PROVIDER_ID, 'm1', image) }]);
  const parts = messagesFrom(sent[0])[0].content;
  assert.ok(Array.isArray(parts));
  assert.equal(parts.length, 2);
  assert.equal(parts[0].type, 'text');
  assert.match(parts[0].text, /old-image|省略/);
  assert.deepEqual(parts[1], { type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } });
});

await check('cancelling while reading an image never sends a model request', async () => {
  const controller = new AbortController();
  let requested = false;
  const adapter = createCodeArtsAdapter({
    credentials: { resolve: async () => ({ key: { ak: 'AK', sk: 'SK', securityToken: 'TOKEN' } }) }, catalog: fakeCatalog(models),
    attachments: { readImageRequest: async () => { controller.abort(new Error('offline custom reason')); throw new Error('image read interrupted'); } },
    createClient: () => ({ heartbeat: async () => true, streamChat: async function* () { requested = true; yield { finish: 'stop' }; } }),
  });
  const out = await collect(adapter, { provider: PROVIDER_ID, model: 'm1', signal: controller.signal, messages: [{ role: 'user', content: [{ type: 'image', attachment: { mediaType: 'image/png' } }] }] });
  assert.equal(requested, false);
  assert.equal(finishChunk(out).reason.kind, 'aborted');
});

await check('empty tool-call arrays do not invent a tool-call finish', async () => {
  const { adapter } = adapterWith([{ text: 'done' }, { toolCalls: [] }, { finish: 'stop' }]);
  const out = await collect(adapter, { provider: PROVIDER_ID, model: 'm1', messages: [] });
  assert.equal(finishChunk(out).reason.kind, 'stop');
});

await check('deterministic HTTP rejections are excluded from the provider retry policy', async () => {
  const { GatewayError } = await import('../src/gateway.ts');
  for (const status of [400, 401, 402, 403, 404, 413, 422, 429, 500, 503]) {
    const adapter = createCodeArtsAdapter({
      credentials: { resolve: async () => ({ key: { ak: 'A', sk: 'S', securityToken: 'T' } }) }, catalog: fakeCatalog(models),
      createClient: () => ({ heartbeat: async () => true, streamChat: async function* () { throw new GatewayError('offline HTTP rejection', { status, retryable: status === 429 || status >= 500 }); } }),
    });
    const out = await collect(adapter, { provider: PROVIDER_ID, model: 'm1', messages: [] });
    const failure = finishChunk(out).reason.failure;
    assert.ok(typeof failure?.code === 'string');
    assert.equal(adapter.providerRetryPolicy().retryableCodes.includes(failure.code), status === 429 || status >= 500, String(status));
  }
});
