#!/usr/bin/env node
/** Isolated, in-memory screenshot host for the shipped client; no upstream services. */
import { createServer, type RequestListener } from 'node:http'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const prefix = '/plugins/dsh-codearts-dock'
const demoNow = Date.parse('2026-12-02T01:21:00.000Z')

/** Optional development dependencies resolve from the caller's chosen runtime. */
export async function createMarketPreview({ runtimeRoot = root, pluginRoutes }: {
  runtimeRoot?: string
  pluginRoutes?: ReadonlyMap<string, RequestListener>
} = {}) {
  const require = createRequire(resolve(runtimeRoot, 'package.json'))
  const { build } = require('esbuild')
  const runtime = await build({
    stdin: {
      contents: `import React from ${JSON.stringify(require.resolve('react'))};
import {createRoot} from ${JSON.stringify(require.resolve('react-dom/client'))};
const NativeDate=Date;
window.Date=class extends NativeDate{constructor(...args){super(...(args.length?args:[${demoNow}]))}static now(){return ${demoNow}}};
const mounts=new Map();
const officeComposer=location.search==='?officeace';
if(officeComposer)document.querySelector('.preview-model').textContent='果办 OfficeAce · 输入框示意';
const modelSnapshot={current:{provider:officeComposer?'officeace-dock':'codearts-dock',model:'GLM-5.2'}};
const modelDirectory={getSnapshot:()=>modelSnapshot,subscribe:()=>()=>{}};
const modelDirectories={directoryFor(sessionId){if(sessionId!=='demo-session')throw Error('Unknown demo session');return{store:modelDirectory}}};
const settingsStore={create:()=>({actions:{openSection(id){if(id!=='dsh-codearts-dock')return;document.querySelector('[role="tab"][id$="-tab-account"]')?.click();document.getElementById('root').scrollIntoView({block:'start'})}}})};
const slots={inject(name,fn){return fn()},entries(name){return name==='sidebar.settings'?[{store:settingsStore}]:[]},register(meta,Component){
 const target=meta.name==='settings.section'?'root':meta.name==='conversation.input.right'?'preview-composer-slot':null;
 if(!target||mounts.has(target))return()=>{};
 const mount=createRoot(document.getElementById(target));mounts.set(target,mount);
 mount.render(React.createElement(Component,{...meta.inject?.('demo-session'),useProjection:()=>({next:null,lastUsed:null})}));
 return()=>{mount.unmount();mounts.delete(target)};
}};
window.__ModuleLoader__={load(def){const plugin=def.factory(id=>{if(id==='react')return React;throw Error('Unknown preview module '+id)});const ctx={effect(fn){return fn()},slots,modelDirectories,get(name){return name==='slots'?slots:name==='modelDirectories'?modelDirectories:undefined},inject(deps,fn){if(deps.every(name=>this.get(name)!==undefined))return fn(this)}};plugin.apply(ctx)}};`,
      resolveDir: runtimeRoot,
    },
    bundle: true, write: false, format: 'iife', platform: 'browser',
    define: { 'process.env.NODE_ENV': '"development"' }, logLevel: 'silent',
  })
  const preferences = { dailyCheckinEnabled: false, accountAutoSwitchEnabled: false, accountPoolIds: [], refreshIntervalMs: 300000 }
  let activeId = 'demo-personal'
  let undo = null, undoSequence = 0
  const routing = () => ({
    enabled: preferences.accountAutoSwitchEnabled, memberIds: preferences.accountPoolIds,
    environmentOverride: false, cooldowns: [], lastSwitch: null,
    lastRequest: { source: 'file', accountId: 'demo-personal', at: demoNow - 120000 },
  })
  const accounts = [
    { id: 'demo-personal', label: '个人账号', akMasked: 'DEMO…A001', credit: { remain: 8420, total: 10000, expiring: 120, plan: '演示套餐' }, checkin: { claimable: false, claimedToday: true } },
    { id: 'demo-backup', label: '开发备用', akMasked: 'DEMO…B002', credit: { remain: 4060, total: 5000, expiring: 60, plan: '演示套餐' }, checkin: { claimable: true, claimedToday: false } },
  ].map(account => ({ ...account, renameable: true, authType: 'browser', creditIdentity: account.id, creditCheckedAt: demoNow, health: { state: 'available', checkedAt: demoNow } }))
  let enabledIds = ['deepseek-v4.1-flash', 'GLM-5.2']
  const models = [
    { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', context: 1048576, ratio: '0.18x', supportsImages: true, strengths: [], promo: { label: '夜间特惠', labelEn: 'Night offer', tone: 'info' } },
    { id: 'GLM-5.2', name: 'GLM-5.2', context: 202752, ratio: '0.7x', supportsImages: false, strengths: ['high', 'max'], defaultStrength: 'high', allowOff: true },
    { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash', context: 1048576, ratio: '0.08x', supportsImages: true, strengths: [] },
    { id: 'openpangu-2.0-pro', name: 'OpenPangu-2.0-Pro', context: 524288, ratio: '0.7x', supportsImages: false, strengths: [] },
  ].map(model => ({ ...model, maxOutput: 32768, declaredImages: model.supportsImages, defaults: { context: model.context }, overrides: {} }))
  const accountRows = () => accounts.map(account => ({ ...account, active: account.id === activeId }))
  let modelRevision = 0
  const modelData = () => ({ ok: true, source: 'gateway', scope: activeId, selectionRevision: String(modelRevision),
    catalogRevision: 'demo', refreshedAt: demoNow, enabledIds, models })

  // Match the catalog size while keeping the two providers' demo state independent.
  const officeModels = models.map(({ promo, ...model }) => ({ ...model, compatible: true, enabled: enabledIds.includes(model.id) }))
  const officeAccounts: { id: string; label: string; credits: number; claimedAt?: number }[] = [
    { id: 'office-personal', label: '个人账号', credits: 8250, claimedAt: demoNow - 600000 },
    { id: 'office-backup', label: '开发备用', credits: 4200 },
  ]
  let officeActive = officeAccounts[0]
  const officeStatus = () => ({
    ok: true, activeId: officeActive.id, autoSwitch: false, hostAvailable: false, models: officeModels,
    refreshIntervalMs: preferences.refreshIntervalMs,
    accounts: officeAccounts.map(({ id, label, claimedAt }) => ({ id, label, kind: 'native', baseUrl: '', updatedAt: demoNow, modelCount: officeModels.length, claimedAt })),
    lastRequest: { source: 'native', accountId: officeAccounts[0].id, at: demoNow - 120000 },
  })
  const routes = {
    'GET /officeace/status': officeStatus,
    'GET /officeace/activities': () => ({ ok: true, limit: 200, records: [] }),
    'POST /officeace/accounts/activate': body => {
      const account = officeAccounts.find(row => row.id === body.id)
      if (!account) return { ok: false, error: 'Unknown demo account' }
      officeActive = account
      return officeStatus()
    },
    'POST /officeace/credits': ({ id }) => id === officeActive.id
      ? { ok: true, credits: officeActive.credits, claimedAt: officeActive.claimedAt } : { ok: false, error: 'Unknown demo account' },
    'POST /officeace/claim': ({ id }) => {
      if (id !== officeActive.id) return { ok: false, error: 'Unknown demo account' }
      if (officeActive.claimedAt) return { ok: true, already: true, claimed: 0, claimedAt: officeActive.claimedAt }
      officeActive.claimedAt = demoNow
      officeActive.credits += 20
      return { ok: true, already: false, claimed: 20, claimedAt: officeActive.claimedAt }
    },
    'POST /officeace/test': () => ({ ok: true, id: officeActive.id, updatedAt: demoNow, modelCount: officeModels.length, compatibleCount: officeModels.length }),
    'POST /officeace/refresh': officeStatus,
    'GET /status': () => ({ ok: true, settings: preferences, credential: { configured: true, source: 'local', savedAk: true, savedSk: true }, catalog: { source: 'gateway', models: models.length, refreshedAt: demoNow }, registration: { configSchema: true } }),
    'GET /models': modelData,
    'GET /account': () => ({ ok: true, accountId: activeId, source: 'local', ...accountRows().find(account => account.active) }),
    'GET /accounts': () => ({ ok: true, activeId, accounts: accountRows(), routing: routing() }),
    'GET /accounts/routing': () => ({ ok: true, activeId, routing: routing() }),
    'GET /refresh': () => ({ ok: true, ...modelData() }),
    'GET /activities': () => ({ ok: true, limit: 200, records: [] }),
    'GET /test': () => ({ ok: true, steps: [{ ok: true, step: '演示连接', detail: '仅内存演示，未连接真实服务' }] }),
    'POST /preferences/save': body => {
      if ('accountAutoSwitchEnabled' in body || 'accountPoolIds' in body) undo = null
      for (const key of ['dailyCheckinEnabled', 'accountAutoSwitchEnabled']) if (typeof body[key] === 'boolean') preferences[key] = body[key]
      if (Array.isArray(body.accountPoolIds)) preferences.accountPoolIds = body.accountPoolIds.filter(id => accounts.some(account => account.id === id))
      if (preferences.accountAutoSwitchEnabled && preferences.accountPoolIds.length === 0) preferences.accountPoolIds = [activeId]
      return { ok: true, preferences }
    },
    'POST /accounts/activate': body => {
      if (body.undoToken) {
        if (body.undoToken !== undo?.token) return { ok: false, error: '演示账号选择已变化' }
        activeId = undo.previous
        preferences.accountPoolIds = undo.members
        undo = null
        return { ok: true, activeId, undone: true, routing: routing() }
      }
      if (!accounts.some(account => account.id === body.id)) return { ok: false, error: 'Unknown demo account' }
      const joined = preferences.accountAutoSwitchEnabled && !preferences.accountPoolIds.includes(body.id)
      if (joined && !body.joinPool) return { ok: false, error: '该演示账号未入池' }
      undo = { token: 'demo-' + ++undoSequence, previous: activeId, members: [...preferences.accountPoolIds] }
      if (joined) preferences.accountPoolIds.push(body.id)
      activeId = body.id
      return { ok: true, activeId, joined, undoToken: undo.token, routing: routing() }
    },
    'POST /accounts/check-all': () => ({ ok: true, accounts: accountRows() }),
    'POST /accounts/rename': body => {
      const account = accounts.find(account => account.id === body.id)
      if (!account || typeof body.label !== 'string') return { ok: false, error: 'Unknown demo account' }
      account.label = body.label.slice(0, 80)
      return { ok: true }
    },
    'POST /models/test': body => {
      if (!models.some(model => model.id === body.modelId)) return { ok: false, error: 'Unknown demo model', elapsedMs: 0 }
      return { ok: true, elapsedMs: body.modelId === 'GLM-5.2' ? 2420 : 1280, demo: true }
    },
    'POST /models/select': body => {
      if (body.scope !== activeId || body.selectionRevision !== String(modelRevision)) return { ok: false, error: '演示目录已变化' }
      modelRevision++
      if (body.enabledIds === null) enabledIds = null
      else if (Array.isArray(body.enabledIds)) enabledIds = body.enabledIds.filter(id => models.some(model => model.id === id))
      for (const model of models) if (body.overrides?.[model.id]) model.overrides = body.overrides[model.id]
      return { ok: true, enabled: enabledIds?.length ?? models.length }
    },
    'POST /checkin/claim-all': () => {
      let claimed = 0
      for (const account of accounts) if (!account.checkin.claimedToday) {
        account.checkin = { claimable: false, claimedToday: true }; account.credit.remain += 20; claimed++
      }
      return { ok: true, summary: { claimed, failures: [] } }
    },
    'POST /activities/clear': () => ({ ok: true }),
  }
  const html = `<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>码果驿站 · 市场演示预览</title><style>
*{box-sizing:border-box}html{color-scheme:light}body{margin:0;font:13px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);-webkit-font-smoothing:antialiased}
:root{--dsw-alias-label-primary:#111215;--dsw-alias-label-secondary:#646971;--dsw-alias-label-tertiary:#858a93;--dsw-alias-label-dimmed:#a9adb5;--dsw-alias-border-l2:#dedfe3;--dsw-alias-border-l1:#ededf0;--dsw-alias-bg-base:#fff;--dsw-alias-bg-l1:#f6f7f8;--dsw-alias-bg-secondary:#f6f7f8;--dsw-alias-bg-layer-1:#f6f7f8;--dsw-alias-bg-layer-2:#fff;--dsw-alias-bg-layer-3:#fff;--dsw-alias-bg-overlay:#fff;--dsw-alias-brand-primary:#5686fe;--dsw-alias-state-success-primary:#22a06b;--dsw-alias-state-warn-primary:#b97c0a;--dsw-alias-state-error-primary:#ef4444;--dsw-alias-interactive-bg-hover:rgba(15,23,42,.06);--dsw-alias-interactive-bg-pressed:rgba(15,23,42,.10);--dsw-radius-sm:8px;--dsw-radius-xl:16px}
:root[data-theme=dark]{color-scheme:dark;--dsw-alias-label-primary:#e6e6e6;--dsw-alias-label-secondary:#b6b8be;--dsw-alias-label-tertiary:#999;--dsw-alias-label-dimmed:#696e78;--dsw-alias-border-l2:#36373b;--dsw-alias-border-l1:#2c2d31;--dsw-alias-bg-base:#1c1d21;--dsw-alias-bg-l1:#202126;--dsw-alias-bg-secondary:#202126;--dsw-alias-bg-layer-1:#202126;--dsw-alias-bg-layer-2:#24262c;--dsw-alias-bg-layer-3:#202126;--dsw-alias-bg-overlay:#26282e;--dsw-alias-state-success-primary:#3fb950;--dsw-alias-state-warn-primary:#e8b34b;--dsw-alias-state-error-primary:#e5534b;--dsw-alias-interactive-bg-hover:rgba(127,127,127,.14);--dsw-alias-interactive-bg-pressed:rgba(127,127,127,.2)}
/* Mirror the host's monochrome brand and switch tokens, including its near-white dark track. */
:root{--dsw-alias-brand-primary:#0f1115;--dsw-alias-label-primary-foreground:#fff;--dsw-alias-switch-thumb:#fff}
:root[data-theme=dark]{--dsw-alias-brand-primary:#f9fafb;--dsw-alias-label-primary-foreground:#0f1115;--dsw-alias-switch-thumb:#adb2b8}
.preview-bar{max-width:1000px;margin:auto;display:flex;align-items:center;justify-content:space-between;padding:12px 24px;color:var(--dsw-alias-label-tertiary);font-size:11px}.preview-bar button{border:1px solid var(--dsw-alias-border-l2);border-radius:7px;background:var(--dsw-alias-bg-base);color:inherit;padding:4px 10px;cursor:pointer}
#root{width:calc(100% - 40px);max-width:1000px;margin:0 auto 24px;padding:24px;background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l2);border-radius:12px;min-width:0}
.preview-composer{max-width:1000px;width:calc(100% - 40px);margin:0 auto 28px}.preview-composer h2{font-size:13px;font-weight:500}.preview-composer-note{font-size:11px;color:var(--dsw-alias-label-tertiary)}.preview-composer-box{min-height:135px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);border-radius:16px;padding:16px}.preview-composer-placeholder{font-size:14px;min-height:66px;color:var(--dsw-alias-label-tertiary)}.preview-composer-controls{display:flex;justify-content:flex-end;gap:12px;align-items:center}.preview-model{font-size:11px;color:var(--dsw-alias-label-tertiary)}
@media(max-width:640px){#root{width:calc(100% - 24px);padding:16px}.preview-composer{width:calc(100% - 32px)}}
</style></head><body><div class="preview-bar"><span>DEEPSEEK HARNESS / 市场截图演示 · 不会连接真实服务</span><button id="theme" type="button">切换主题 ◐</button></div><main id="root"></main><section class="preview-composer" aria-label="输入框插件预览"><h2>输入框插件预览</h2><p class="preview-composer-note">真实插件组件 · 账号和积分均为内存演示数据</p><div class="preview-composer-box"><div class="preview-composer-placeholder">发送消息或创建任务…</div><div class="preview-composer-controls"><div id="preview-composer-slot"></div><span class="preview-model">码道 CodeArts · 输入框示意</span></div></div></section><script src="/runtime.js"></script><script src="/client.js"></script><script>document.getElementById('theme').onclick=()=>{const dark=document.documentElement.dataset.theme!=='dark';document.documentElement.dataset.theme=dark?'dark':'light';document.documentElement.classList.toggle('dark',dark)}</script></body></html>`
  const requests = []
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'")
    const path = new URL(req.url ?? '/', 'http://localhost').pathname
    if (path.startsWith(prefix + '/')) {
      const route = `${req.method} ${path.slice(prefix.length)}`
      requests.push(route)
      if (pluginRoutes) {
        const registered = pluginRoutes.get(path)
        if (registered) return registered(req, res)
        res.writeHead(404).end()
        return
      }
      const handler = routes[route]
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      if (!handler) { res.writeHead(404).end(JSON.stringify({ ok: false, error: 'Unsupported demo route' })); return }
      try {
        let text = ''
        for await (const chunk of req) { text += chunk; if (text.length > 65536) throw Error('Demo request too large') }
        res.end(JSON.stringify(handler(text ? JSON.parse(text) : {})))
      } catch { res.writeHead(400).end(JSON.stringify({ ok: false, error: 'Invalid demo request' })) }
      return
    }
    if (req.method !== 'GET') { res.writeHead(405).end(); return }
    if (path === '/') { res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(html) }
    else if (path === '/runtime.js') { res.setHeader('Content-Type', 'text/javascript'); res.end(runtime.outputFiles[0].text) }
    else if (path === '/client.js') { res.setHeader('Content-Type', 'text/javascript'); res.end(readFileSync(resolve(root, 'client.js'))) }
    else res.writeHead(404).end()
  })
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen({ port: 0, host: '127.0.0.1' }, resolve) })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('The preview server did not bind a TCP address')
  return { url: `http://127.0.0.1:${address.port}`, requests, close: () => new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections() }) }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const runtimeArg = process.argv.find(arg => arg.startsWith('--runtime-root='))
  const preview = await createMarketPreview({ runtimeRoot: runtimeArg ? resolve(runtimeArg.slice('--runtime-root='.length)) : root })
  console.log(`Maguo Dock demo preview: ${preview.url} (memory-only; no upstream calls)`)
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => { await preview.close(); process.exit(0) })
}
