#!/usr/bin/env node
/** Run in a separate process with the optional capture-market runtime.
 * Real client, React, browser and registered HTTP handlers. No real credentials or upstream traffic.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import type { RequestListener } from 'node:http'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { mock } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createMarketPreview } from './preview-market.ts'

const runtimeRoot = resolve(process.env.DCA_MARKET_RUNTIME || fileURLToPath(new URL('../', import.meta.url)))
const { chromium, expect } = createRequire(join(runtimeRoot, 'package.json'))('@playwright/test')
const home = mkdtempSync(join(tmpdir(), 'dock-client-check-'))
const routes = new Map<string, RequestListener>()
const disposers: Array<() => unknown> = []
const issues: string[] = []
const effect = setup => {
  const cleanup = setup()
  if (typeof cleanup === 'function') disposers.push(cleanup)
  return () => {}
}
let browser, server: Awaited<ReturnType<typeof createMarketPreview>>
try {
  browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH
    ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }) })
  server = await createMarketPreview({ runtimeRoot, pluginRoutes: routes })
  Object.assign(process.env, {
    APPDATA: home, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home,
    DSH_CODEARTS_LEGACY_CONFIG_DIR: join(home, 'legacy'),
    DSH_CONNECT_CODEARTS_LEGACY_CREDENTIAL: join(home, 'unused.json'),
    CODEARTS_DOCK_AK: 'FAKE_ACCESS', CODEARTS_DOCK_SK: 'FAKE_SECRET', CODEARTS_DOCK_SECURITY_TOKEN: 'FAKE_TOKEN',
  })
  assert.equal(homedir(), home)
  const { CONFIG_DIR } = await import('../src/paths.ts')
  assert.equal(CONFIG_DIR, join(home, 'dsh-codearts-dock'))
  let renewals = 0
  let finishFirstAttempt: () => void
  const pending = new Promise<void>(resolve => { finishFirstAttempt = resolve })
  mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(String(input))
    if (url.pathname !== '/v1/oauth2/tokens' || new URLSearchParams(String(init?.body)).get('grant_type') !== 'refresh_token') {
      issues.push('unexpected outbound request')
      throw new Error('Offline check')
    }
    renewals++
    if (renewals === 1) {
      await pending
      return Response.json({ error: 'invalid_grant' }, { status: 401 })
    }
    return Response.json({ credentials: { access_key_id: 'FAKE_NEW_AK', secret_access_key: 'FAKE_NEW_SK',
      security_token: 'FAKE_NEW_TOKEN', expiration: new Date(Date.now() + 3600000).toISOString() }, refresh_token: 'FAKE_ROTATED' })
  })
  const { MadaoClient, MODELS_PATH, TENANT_SETTINGS_PATH, CURRENT_USER_PATH, CREDIT_STATISTICS_PATH } = await import('../src/gateway.ts')
  const { createDpopKey } = await import('../src/browser-auth.ts')
  const { readStore } = await import('../src/accounts.ts')
  const { apply } = await import('../src/index.ts')
  mock.method(MadaoClient.prototype, 'getJson', async path => {
    if (path === MODELS_PATH) return { builtinModels: ['alpha', 'beta', 'gamma'].map(id => ({
      model_id: id, model_name: id, context_window: 262144, max_tokens: 8192, enabled: true,
    })) }
    if (path === TENANT_SETTINGS_PATH) return { third_party_model_enabled: false }
    if (path === CURRENT_USER_PATH) return { domain_id: 'test-domain', user_id: 'test-user' }
    if (path === CREDIT_STATISTICS_PATH) return { metrics: [{ name: 'usageTotalPackageCredit',
      package_credit_amount: 100, package_credit_used: 10, package_credit_remain: 90 }] }
    return []
  })
  mock.method(MadaoClient.prototype, 'postJson', async () => ({ variants: {} }))
  const webServer = { register(route) { routes.set(route.path, route.handler); return () => routes.delete(route.path) } }
  const llm = { registerAdapter() {}, registerConfigurableProviders() {}, registerModelDiscovery() {} }
  await apply({ effect, get() {}, emit() {}, llm, inject: (_deps, fn) => fn({ effect, webServer }) })

  const context = await browser.newContext({ locale: 'zh-CN', reducedMotion: 'reduce', serviceWorkers: 'block' })
  context.setDefaultTimeout(6000)
  await context.route('**/*', route => {
    if (new URL(route.request().url()).origin === server.url) return route.continue()
    issues.push('unexpected browser request')
    return route.abort()
  })
  context.on('page', page => page.on('pageerror', error => issues.push(error.message)))
  const first = await context.newPage()
  const initialRequests: string[] = []
  first.on('request', request => initialRequests.push(request.url()))
  const summary = first.waitForResponse(r => r.url().endsWith('/models?view=summary'))
  await first.goto(server.url)
  const overview = await (await summary).json()
  assert.ok(overview.counts)
  assert.equal('models' in overview, false)
  const backup = Buffer.from(JSON.stringify({ version: 2, accounts: [{
    ak: 'FAKE_EXPIRED_AK', sk: 'FAKE_EXPIRED_SK', label: '待恢复账号', securityToken: 'FAKE_EXPIRED_TOKEN',
    authType: 'browser', expiresAt: new Date(Date.now() - 60000).toISOString(),
    browserAuth: { clientId: 'dsh-codearts-dock', authorizationMethod: 'code', refreshToken: 'FAKE_BACKUP',
      privateKeyPem: createDpopKey().export({ type: 'pkcs8', format: 'pem' }) },
  }] }))
  const dialog = first.getByRole('dialog', { name: '导入' })
  const button = (parent, name) => parent.getByRole('button', { name, exact: true })
  const preview = async () => {
    const [chooser] = await Promise.all([first.waitForEvent('filechooser'), button(first, '导入').click()])
    await chooser.setFiles({ name: 'test-backup.json', mimeType: 'application/json', buffer: backup })
    await expect(dialog).toContainText('授权已过期，待验证')
    await expect(dialog).not.toContainText('FAKE_BACKUP')
  }
  await preview()
  await expect(button(dialog, '取消')).toBeFocused()
  await first.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await expect(button(first, '导入')).toBeFocused()
  assert.equal(renewals, 0)
  assert.equal(readStore().accounts.length, 0)
  await first.setViewportSize({ width: 320, height: 640 })
  await preview()
  try {
    await button(dialog, '导入 1 个').click()
    await expect(dialog).toHaveAttribute('aria-busy', 'true')
    await expect(dialog.locator('button:enabled')).toHaveCount(0)
    await first.keyboard.press('Escape')
    await expect(dialog).toBeVisible()
  } finally { finishFirstAttempt() }
  await expect(dialog.getByRole('alert')).toContainText(/第 1 个账号续期或身份验证失败/)
  assert.ok(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth), 'import error must fit a narrow dialog')
  assert.equal(renewals, 1)
  assert.equal(readStore().accounts.length, 0)
  await button(dialog, '导入 1 个').click()
  await expect(dialog).toBeHidden()
  assert.equal(renewals, 2)
  assert.equal(readStore().accounts.length, 1)
  assert.equal(readStore().accounts[0].ak, 'FAKE_NEW_AK')
  assert.ok(!initialRequests.some(url => url.endsWith('/models')), 'account management must not download the editor')
  console.log('React: summary-only startup, Escape, focus restoration, busy state, rejected renewal and explicit retry passed')

  // Both clients edit the same initial revision through independent React roots.
  const second = await context.newPage()
  const editor = async page => {
    const initial = page.waitForResponse(r => r.url().endsWith('/models'))
    await page.goto(server.url)
    await page.locator('[role=tab][id$="-tab-models"]').click()
    await expect(page.getByRole('checkbox', { name: 'beta', exact: true })).toBeChecked()
    return (await initial).headerValue('etag')
  }
  const [tag, secondTag] = await Promise.all([editor(first), editor(second)])
  assert.ok(tag)
  assert.equal(secondTag, tag)
  const poll = () => second.evaluate(async (validator: string) => {
    const response = await fetch('/plugins/dsh-codearts-dock/models', { headers: { 'If-None-Match': validator } })
    return [response.status, (await response.text()).length]
  }, tag)
  assert.deepEqual(await poll(), [304, 0])
  const beta = page => page.getByRole('checkbox', { name: 'beta', exact: true })
  const limit = second.getByLabel('上下文长度 — alpha', { exact: true })
  await beta(first).uncheck()
  await limit.selectOption('131072')
  const save = async (page, status) => {
    const response = page.waitForResponse(r => r.url().endsWith('/models/select'))
    await button(page, '保存模型配置').click()
    assert.equal((await response).status(), status)
  }
  await save(first, 200)
  assert.equal((await poll())[0], 200)
  await save(second, 409)
  await expect(second.getByText(/已保留草稿/)).toBeVisible()
  await expect(limit).toHaveValue('131072')
  await button(second, '在最新配置上核对修改').click()
  await expect(beta(second)).not.toBeChecked()
  assert.equal(server.requests.filter(name => name === 'POST /models/select').length, 2)
  await save(second, 200)
  await first.reload()
  await first.locator('[role=tab][id$="-tab-models"]').click()
  await expect(first.getByLabel('上下文长度 — alpha', { exact: true })).toHaveValue('131072')
  await expect(beta(first)).not.toBeChecked()
  console.log('React: conditional reads returned 304 then 200, editors saved with 200, 409 and 200 after review, both changes survived reload')

  for (const width of [320, 390, 1080]) {
    await first.setViewportSize({ width, height: 900 })
    for (const tab of ['account', 'models', 'activity', 'diagnostics']) {
      await first.locator(`[role=tab][id$="-tab-${tab}"]`).click()
      const panel = first.locator(`[role=tabpanel][id$="-panel-${tab}"]`)
      await expect(panel).toBeVisible()
      const fits = await panel.evaluate(async node => {
        await document.fonts.ready
        return document.documentElement.scrollWidth <= innerWidth && node.scrollWidth <= node.clientWidth + 1
      })
      assert.ok(fits, `${tab} should fit a ${width}px viewport without horizontal scrolling`)
    }
  }
  console.log('React: all four settings tabs fit 320px, 390px and 1080px viewports')
  assert.deepEqual(issues, [])
} finally {
  await browser?.close()
  await server?.close()
  for (const dispose of disposers.reverse()) await dispose()
  mock.restoreAll()
  rmSync(home, { recursive: true, force: true })
}
