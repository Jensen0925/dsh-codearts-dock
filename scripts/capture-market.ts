#!/usr/bin/env node
/** Capture the current client with in-memory demo data, then frame it for the marketplace.
 * Optional development tools: @playwright/test, esbuild, react and react-dom.
 * Resolve them from this checkout, or set DCA_MARKET_RUNTIME to their project root.
 * No live authentication, credentials, model calls or external browser requests.
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createMarketPreview } from './preview-market.ts'

const root = fileURLToPath(new URL('..', import.meta.url))
const runtimeRoot = resolve(process.env.DCA_MARKET_RUNTIME || root)
const runtime = createRequire(join(runtimeRoot, 'package.json'))
const { chromium } = runtime('@playwright/test')
const artifacts = mkdtempSync(join(tmpdir(), 'codearts-market-'))
const assets = join(root, 'docs', 'assets')
mkdirSync(assets, { recursive: true })
const png = buffer => `data:image/png;base64,${buffer.toString('base64')}`
const icon = png(readFileSync(join(root, 'icons', 'dsh-codearts-dock-128.png')))
const escape = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char])
const errors = []
let browser
let preview

function fit(source, area) {
  const width = Math.min(area.width, area.height * source.width / source.height)
  const height = width * source.height / source.width
  return `left:${area.x}px;top:${area.y + (area.height - height) / 2}px;width:${width}px`
}
// Layout outside the captured UI is promotional framing; the UI pixels remain unmodified.
function frame({ number, dark = false, body, note = '当前源码预览 · 演示数据 · 功能以实际安装版本为准' }) {
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>码果驿站 · 插件市场展示</title><style>
  *{box-sizing:border-box}body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;-webkit-font-smoothing:antialiased}
  .slide{position:relative;width:1600px;height:1000px;overflow:hidden;color:${dark ? '#f4f6fd' : '#17213b'};background:${dark ? '#111722' : '#f3f6fc'}}
  .slide:before{content:"";position:absolute;width:870px;height:870px;right:-240px;top:-240px;border-radius:50%;background:${dark ? '#1b2942' : '#e6edfd'};pointer-events:none}
  .brand{position:absolute;left:72px;top:48px;display:flex;gap:14px;align-items:center;font-size:23px;font-weight:650;letter-spacing:-.4px}
  .brand img{width:48px;height:48px;border-radius:13px}.brand span{color:${dark ? '#9aa9c2' : '#70809b'};font-size:17px;font-weight:450;margin-left:8px}
  .section{position:absolute;right:72px;top:64px;font-size:17px;letter-spacing:2px;color:${dark ? '#9eacc4' : '#71809b'}}
  h1{font-size:62px;line-height:1.22;letter-spacing:-2px;margin:0;font-weight:750}h1 em{font-style:normal;color:${dark ? '#88adff' : '#4979eb'}}
  .intro{position:absolute;left:72px;top:151px}.intro p{font-size:25px;line-height:1.65;color:${dark ? '#aebbd0' : '#66748b'};margin:20px 0 0}
  .foot{position:absolute;left:72px;right:72px;bottom:32px;display:flex;justify-content:space-between;font-size:15px;line-height:1.5;color:${dark ? '#93a1b8' : '#75819a'}}
  .foot b{font-weight:550;letter-spacing:2px}.screen{position:absolute;display:block;height:auto;border:1px solid ${dark ? '#3a465e' : '#dfe5f0'};border-radius:18px;box-shadow:0 24px 70px ${dark ? '#0006' : '#233e721b'}}
  .hero-copy{position:absolute;left:72px;top:221px;width:555px}.hero-copy h1{font-size:76px;line-height:1.22;letter-spacing:-3px}.hero-copy p{font-size:25px;color:#66748b;line-height:1.75;margin:28px 0 0}
  .tags{display:flex;gap:10px;flex-wrap:wrap;margin-top:33px;max-width:530px}.tags span{font-size:20px;padding:11px 17px;background:#fff;border:1px solid #dce4f4;border-radius:10px;color:#455574}
  .install{margin-top:38px;display:inline-flex;flex-direction:column;gap:10px;color:#75819a;font-size:16px}.install code{color:#2f4675;font-family:ui-monospace,SFMono-Regular,monospace;font-size:22px;font-weight:550;letter-spacing:-.5px}
  .steps{position:absolute;left:694px;top:817px;display:flex;align-items:center;gap:21px;font-size:20px;color:#5e6e89}.steps b{display:inline-flex;align-items:center;justify-content:center;width:29px;height:29px;background:#e3ebfc;color:#4979eb;border-radius:50%;font-size:15px;margin-right:8px}.steps i{font-style:normal;color:#a5b4cf}
  .aside{position:absolute;left:1243px;top:390px;right:60px;display:flex;flex-direction:column;gap:42px}.aside article{position:relative;padding-left:23px}.aside article:before{content:"";position:absolute;left:0;top:7px;width:4px;height:24px;background:#5686fe;border-radius:3px}.aside h2{margin:0;font-size:25px;font-weight:650;line-height:1.5}.aside p{margin:9px 0 0;color:#73819a;font-size:19px;line-height:1.7}
  .aside-models{left:1090px;top:360px;right:72px}
  .credit-copy{position:absolute;left:72px;top:235px;width:730px}.credit-copy h1{font-size:74px;line-height:1.25}.credit-copy p{font-size:25px;line-height:1.8;color:#aebbd0;margin:28px 0 0}
  .credits-points{position:absolute;left:73px;top:613px;display:grid;grid-template-columns:repeat(2,max-content);gap:15px}.credits-points span{font-size:20px;color:#bfcee7;background:#1a2436;border:1px solid #2e3d57;border-radius:9px;padding:11px 18px}
  </style><div class="slide"><div class="brand"><img src="${icon}">码果驿站<span>MAGUO DOCK</span></div><div class="section">DEEPSEEK HARNESS · ${String(number).padStart(2, '0')} / 04</div>${body}<div class="foot"><span>${escape(note)}</span><b>dsh-codearts-dock</b></div></div></html>`
}

try {
  preview = await createMarketPreview({ runtimeRoot })
  browser = await chromium.launch({ ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }), headless: true })
  const context = await browser.newContext({ viewport: { width: 1040, height: 1300 }, deviceScaleFactor: 2, locale: 'zh-CN', timezoneId: 'Asia/Shanghai', reducedMotion: 'reduce' })
  await context.route('**/*', route => {
    const target = new URL(route.request().url())
    if (target.origin === preview.url || target.protocol === 'data:') return route.continue()
    errors.push(`Unexpected external request: ${target.origin}`)
    return route.abort()
  })
  const page = await context.newPage()
  page.setDefaultTimeout(10000)
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(preview.url)
  await page.getByRole('heading', { name: '账号池', exact: true }).waitFor()
  await page.getByText('8,420', { exact: true }).first().waitFor()
  await page.evaluate(() => document.fonts.ready)
  assert.equal(await page.getByRole('switch', { name: '账号池自动切换', exact: true }).getAttribute('aria-checked'), 'false')
  const overviewBox = await page.locator('#root').boundingBox()
  const overview = png(await page.locator('#root').screenshot({ path: join(artifacts, 'source-overview.png') }))

  async function capturePanel(name) {
    const tabs = await page.locator('.dcad-tabs').boundingBox()
    const panel = await page.locator('[role="tabpanel"]:visible').boundingBox()
    assert.ok(tabs && panel, 'The current UI must have tabs and a visible panel')
    // Exclude only the model page's empty bottom padding from the crop.
    const contentBottom = name === 'models' ? await page.locator('.dcad-model-actions').boundingBox() : null
    const bottom = contentBottom ? contentBottom.y + contentBottom.height : panel.y + panel.height
    const clip = { x: tabs.x - 18, y: tabs.y - 12, width: tabs.width + 36, height: bottom - tabs.y + 30 }
    await page.evaluate(() => document.fonts.ready)
    return { src: png(await page.screenshot({ path: join(artifacts, `source-${name}.png`), clip })), width: clip.width, height: clip.height }
  }
  await page.getByRole('switch', { name: '账号池自动切换', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('.dcad-pool-auto-control button')?.getAttribute('aria-busy') === 'false')
  await page.getByRole('checkbox', { name: '将开发备用加入自动切换账号池', exact: true }).click()
  await page.waitForFunction(() => document.querySelector<HTMLInputElement>('input[aria-label="将开发备用加入自动切换账号池"]')?.checked === true)
  assert.equal(await page.getByRole('switch', { name: '账号池自动切换', exact: true }).getAttribute('aria-checked'), 'true')
  const accounts = await capturePanel('accounts')
  const accountDetail = await page.locator('#root').screenshot()
  await page.getByRole('tab', { name: /^模型/ }).click()
  await page.getByRole('button', { name: '已启用', exact: true }).click()
  assert.equal(await page.locator('.dcad-model').count(), 2)
  await page.getByRole('button', { name: '测试启用模型', exact: true }).click()
  await page.getByRole('button', { name: '开始测试', exact: true }).click()
  await page.getByText('已测试 2/2', { exact: true }).waitFor()
  await page.waitForFunction(() => [...document.querySelectorAll('.dcad-model')].every(model => model.getAttribute('aria-busy') === 'false'))
  const models = await capturePanel('models')

  // Include the actual OfficeAce settings alongside the framed CodeArts examples.
  await page.getByRole('button', { name: '果办 OfficeAce', exact: true }).click()
  await page.getByRole('button', { name: '果办 OfficeAce', pressed: true, exact: true }).waitFor()
  await page.getByRole('button', { name: '已启用', exact: true }).click()
  assert.equal(await page.locator('.dcad-model').count(), 2)
  const modelDetail = await page.locator('#root').screenshot()

  await page.getByRole('button', { name: '切换主题 ◐', exact: true }).click()
  // Hide only development-host elements; preserve the real plugin components and their styles.
  async function openComposer(name: string) {
    await page.addStyleTag({ content: '#root,.preview-bar,.preview-composer>h2,.preview-composer-note{display:none!important}.preview-composer{margin-top:390px!important}' })
    await page.locator('.preview-composer-box').scrollIntoViewIfNeeded()
    await page.locator('.dcad-chip-trigger').click()
    const popup = page.getByRole('dialog', { name, exact: true })
    await popup.waitFor()
    return popup
  }
  async function captureComposer(popup: Awaited<ReturnType<typeof openComposer>>) {
    await page.evaluate(() => document.fonts.ready)
    const composerBox = await page.locator('.preview-composer-box').boundingBox()
    const popupBox = await popup.boundingBox()
    assert.ok(composerBox && popupBox)
    const top = Math.min(composerBox.y, popupBox.y) - 24
    const clip = { x: popupBox.x - 24, y: top, width: composerBox.x + composerBox.width - popupBox.x + 48, height: composerBox.y + composerBox.height - top + 24 }
    return { bytes: await page.screenshot({ clip }), width: clip.width, height: clip.height }
  }
  const popup = await openComposer('码果驿站账号与积分')
  await popup.getByRole('button', { name: '重新读取所有账号的积分', exact: true }).click()
  await page.waitForFunction(() => document.querySelector<HTMLButtonElement>('.dcad-pop-refresh')?.disabled === false)
  assert.deepEqual(await popup.locator('.dcad-pop-balance').allTextContents(), ['8,420', '4,060'])
  const detail = await captureComposer(popup)
  const credits = { src: png(detail.bytes), width: detail.width, height: detail.height }
  await page.goto(preview.url + '?officeace')
  const officePopup = await openComposer('果办账号与积分')
  await officePopup.getByText('8,250', { exact: true }).waitFor()
  const officeDetail = await captureComposer(officePopup)

  const posterContext = await browser.newContext({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 1, locale: 'zh-CN', reducedMotion: 'reduce' })
  const poster = await posterContext.newPage()
  const slides = [
    { name: 'market-overview.png', number: 1, body: `<div class="hero-copy"><h1>码道与果办，<br>带进 <em>Harness。</em></h1><p>华为云授权，无需单独部署代理。<br>账号、模型与积分，一处管理。</p><div class="tags"><span>多账号管理</span><span>模型测试</span><span>一键签到</span></div><div class="install">在插件管理中搜索<code>dsh-codearts-dock</code></div></div><img class="screen" alt="码果驿站账号页" src="${overview}" style="${fit(overviewBox, { x: 668, y: 176, width: 860, height: 650 })}"><div class="steps" style="top:850px"><span><b>1</b>添加账号</span><i>→</i><span><b>2</b>选择模型</span><i>→</i><span><b>3</b>开始对话</span></div>` },
    { name: 'market-accounts.png', number: 2, body: `<div class="intro"><h1>多个账号，<em>一个面板就够。</em></h1><p>码道与果办的凭证状态、积分与签到集中查看，按需开启账号池自动切换。</p></div><img class="screen" alt="码道与果办账号池" src="${accounts.src}" style="${fit(accounts, { x: 72, y: 320, width: 960, height: 585 })}"><div class="aside aside-models"><article><h2>账号状态一眼看清</h2><p>凭证与连接是否正常<br>余额与签到集中查看</p></article><article><h2>参与账号由你决定</h2><p>手动选择当前账号<br>勾选参与切换的成员</p></article><article><h2>账号导入更方便</h2><p>浏览器授权或 AK / SK<br>支持 CSV / JSON 迁移</p></article></div>`, note: '当前源码演示 · 图中已手动开启账号池，默认关闭 · 凭证与账号导出含明文密钥' },
    { name: 'market-models.png', number: 3, body: `<div class="intro" style="top:122px"><h1 style="font-size:58px">想用的模型，<em>选好再开聊。</em></h1><p>同步码道与果办目录，按需启用与配置，一页完成可用性测试。</p></div><img class="screen" alt="码道与果办模型配置与测试" src="${models.src}" style="${fit(models, { x: 72, y: 280, width: 960, height: 650 })}"><div class="aside aside-models"><article><h2>模型列表更清爽</h2><p>按名称与能力筛选<br>只启用需要的模型</p></article><article><h2>参数配置按需调整</h2><p>图片开关、推理强度<br>与上下文长度</p></article><article><h2>测试结果清楚可见</h2><p>支持单项或批量测试<br>查看结果与耗时</p></article></div>`, note: '当前源码演示 · 模型、倍率与测试结果仅供展示 · 实际测试可能消耗码道或果办积分' },
    { name: 'market-credits.png', number: 4, dark: true, body: `<div class="credit-copy"><h1>账号积分，<br><em>聊天时随手看。</em></h1><p>输入框旁打开账号面板。<br>查余额、刷新积分、切换账号，顺手完成。</p></div><div class="credits-points"><span>各账号余额</span><span>到期积分提示</span><span>快捷切换账号</span><span>直达设置</span></div><img class="screen" alt="码道与果办账号积分浮层" src="${credits.src}" style="${fit(credits, { x: 870, y: 220, width: 658, height: 510 })};border-radius:22px">`, note: '当前源码演示 · 积分为查询快照，非实时账单 · 输入框为开发示意' },
  ]
  const captures = new Map<string, Buffer>()
  for (const slide of slides) {
    const html = frame(slide)
    assert.ok(!/豆包|DOUBAO|dsh-doubao/.test(html), `${slide.name}: stale branding`)
    await poster.setContent(html)
    await poster.evaluate(async () => { await document.fonts.ready; await Promise.all([...document.images].map(image => image.decode())) })
    const overflow = await poster.locator('.brand,.section,.intro,.aside,.steps,.screen,.credits-points,.hero-copy,.credit-copy').evaluateAll(elements => elements.map(element => {
      const rect = element.getBoundingClientRect()
      return { name: element.className, bottom: rect.bottom, right: rect.right }
    }).filter(rect => rect.bottom > 935 || rect.right > 1540))
    assert.deepEqual(overflow, [], `${slide.name}: content exceeds the safe area`)
    const bytes = await poster.screenshot()
    assert.equal(bytes.readUInt32BE(16), 1600)
    assert.equal(bytes.readUInt32BE(20), 1000)
    captures.set(slide.name, bytes)
  }
  captures.set('dsh-codearts-dock-account-pool.png', accountDetail)
  captures.set('dsh-codearts-dock-model-settings.png', modelDetail)
  captures.set('dsh-codearts-dock-officeace-credits.png', officeDetail.bytes)
  // The native Harness picker is captured separately.
  const outputs = [...captures].map(([name, bytes]) => ({
    path: `docs/assets/${name}`, width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20),
  }))
  const manifest = JSON.parse(readFileSync(join(root, 'screenshots.json'), 'utf8'))
  assert.deepEqual(manifest.slice(0, outputs.length), outputs.map(output => output.path), 'Marketplace must begin with these captures in order')
  assert.deepEqual(errors, [], 'Capture must not have browser errors or external requests')
  for (const [name, bytes] of captures) writeFileSync(join(assets, name), bytes)
  console.log(JSON.stringify({ source: 'current client.js + in-memory demo data', captures: outputs, demoOnly: true, errors }, null, 2))
} finally {
  await browser?.close()
  await preview?.close()
  rmSync(artifacts, { recursive: true, force: true })
}
