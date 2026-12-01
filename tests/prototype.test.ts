import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { test } from 'vitest'

const html = readFileSync(new URL('../docs/prototypes/plugin-settings.html', import.meta.url), 'utf8')
const source = html.match(/<script>([\s\S]*?)<\/script>/)?.[1]
assert.ok(source, 'the standalone prototype has an executable script')

/** Execute the authored handlers with local DOM surfaces and manually advanced timers. */
function prototype() {
  const listeners = new Map<string, Array<(event: any) => unknown>>()
  const timers = new Map<number, { callback: () => void; delay: number }>()
  let nextTimer = 1
  const nodes = new Map<string, any>()
  for (const selector of ['#main', '#prototype-actions', '#nav-account-count', '#nav-model-count', '#overlay', '.dca-tabs', '.review-bar', '#toast']) {
    const node = {
      innerHTML: '', textContent: '', open: false,
      classList: { add() {}, remove() {}, toggle() {} },
      setAttribute() {}, removeAttribute() {}, addEventListener() {}, focus() {},
      querySelector: () => null, querySelectorAll: () => [],
      close() { this.open = false }, showModal() { this.open = true },
    }
    nodes.set(selector, node)
  }
  const document = {
    activeElement: null,
    querySelector: (selector: string) => nodes.get(selector) ?? null,
    querySelectorAll: () => [],
    getElementById: () => null,
    addEventListener(type: string, handler: (event: any) => unknown) {
      const handlers = listeners.get(type) ?? []
      handlers.push(handler)
      listeners.set(type, handlers)
    },
  }
  const context: any = {
    document,
    setTimeout(callback: () => void, delay: number) {
      const id = nextTimer++
      timers.set(id, { callback, delay })
      return id
    },
    clearTimeout: (id: number) => timers.delete(id),
  }
  runInNewContext(`${source}\nglobalThis.prototypeApi={state,runTests,stopTests,scenario,manageModal,removeModal,attemptCheckin,renderAccounts,poolHint};`, context)
  const api = context.prototypeApi
  return {
    ...api,
    toast: () => nodes.get('#toast').innerHTML as string,
    async click(action: string, id?: string) {
      const button = { dataset: { action, id }, disabled: false, closest: () => null }
      for (const handler of listeners.get('click') ?? []) await handler({ target: { closest: () => button } })
    },
    async change(dataset: Record<string, string>, value: unknown, type = 'checkbox') {
      for (const handler of listeners.get('change') ?? []) await handler({ target: { id: '', dataset, type, value, checked: value } })
    },
    async finishTests() {
      for (let steps = 0; steps < 30; steps++) {
        const timer = [...timers].find(([, timer]) => timer.delay === 460)
        if (!timer) return
        timers.delete(timer[0])
        timer[1].callback()
        await Promise.resolve()
        await Promise.resolve()
      }
      assert.fail('a cancelled or bounded test must not keep scheduling work')
    },
  }
}

test('switching model tests cancels the old task before replacing its state', async () => {
  const page = prototype()
  await page.click('test-model', 'deepseek-v4.1-flash')
  const previous = page.state.test
  const previousRun = page.runTests()
  assert.equal(previous.running, true)

  await page.click('test-model', 'glm-5.3')
  assert.equal(previous.running, false)
  assert.equal(previous.rows[0].status, 'cancelled')
  const nextRun = page.runTests()
  page.stopTests()
  await page.finishTests()
  await Promise.all([previousRun, nextRun])

  assert.equal(Object.keys(page.state.testResults).length, 0)
  assert.equal(page.state.activities.some((entry: any) => entry.title === '模型能力分项测试完成'), false)
  assert.equal(previous.rows.filter((row: any) => row.status === 'pass').length, 0)
})

test('an open image test follows draft changes and clears stale results', async () => {
  const page = prototype()
  const id = 'deepseek-v4.1-flash'
  await page.click('test-model', id)
  await page.change({ config: 'images', id }, false)
  const image = page.state.test.rows.find((row: any) => row.key === 'images')
  assert.equal(image.supported, false)
  assert.equal(image.selected, false)
  assert.equal(image.status, 'draft-disabled')

  const run = page.runTests()
  await page.finishTests()
  await run
  assert.equal(image.status, 'draft-disabled', 'a disabled capability is never run')
  assert.equal(page.state.testResults[id].total, 3)

  await page.change({ config: 'images', id }, true)
  const enabledImage = page.state.test.rows.find((row: any) => row.key === 'images')
  assert.equal(enabledImage.supported, true)
  assert.equal(enabledImage.selected, true)
  assert.equal(enabledImage.status, 'untested')
  assert.equal(page.state.testResults[id], undefined)
})

test('editing a draft during a test cancels the former configuration', async () => {
  const page = prototype()
  const id = 'deepseek-v4.1-flash'
  await page.click('test-model', id)
  const previous = page.state.test
  const run = page.runTests()
  await page.change({ config: 'context', id }, '64K', 'select-one')
  await page.finishTests()
  await run

  assert.equal(previous.running, false)
  assert.equal(previous.rows[0].status, 'cancelled')
  assert.equal(page.state.test.running, false)
  assert.equal(page.state.test.rows[0].status, 'untested')
  assert.equal(page.state.testResults[id], undefined)
})

test('the switch scenario reports the allocation of its own new request', async () => {
  const page = prototype()
  const fixed = page.state.requests.filter((request: any) => request.status === 'running').map((request: any) => [request.id, request.account])
  await page.click('auto-switch')
  page.scenario('quota')
  const request = page.state.requests.at(-1)
  assert.equal(request.status, 'waiting', 'the older waiting request takes the last backup slot')
  assert.equal(request.account, null)
  assert.equal(page.state.activities[0].status, 'warning')
  assert.equal(page.state.activities[0].title, '本次调用尚未分配账号')
  assert.match(page.toast(), /新请求正在等待可用账号/)
  for (const [id, account] of fixed) assert.equal(page.state.requests.find((item: any) => item.id === id).account, account)
})

test('account-pool checkboxes appear only after enabling, with a clear explanation and safe initial member', async () => {
  const page = prototype()
  const off = page.renderAccounts()
  assert.doesNotMatch(off, /data-pool-member=/)
  assert.doesNotMatch(off, /id="pool-member-count"/)
  assert.match(off, /仅当新请求明确遇到账号额度不足或账号级限流/)
  assert.match(off, /id="pool-routing-description">[^<]*<\/p>\s*<p [^>]*id="account-pool-hint"[^>]*>已关闭：新请求继续使用当前账号[^<]*<\/p>\s*<div class="dca-pool-modebar">/, 'automatic-switching guidance stays together above daily check-in')

  await page.click('auto-switch')
  const on = page.renderAccounts()
  assert.equal((on.match(/data-pool-member=/g) ?? []).length, page.state.accounts.length)
  assert.match(on, /id="pool-member-count">已入池 2 \/ 4/)
  assert.match(on, /建议再勾选至少一个备用账号/)

  await page.click('auto-switch')
  page.state.accounts.forEach((account: any) => { account.inPool = false })
  await page.click('auto-switch')
  assert.equal(page.state.accounts.find((account: any) => account.id === page.state.preferred).inPool, true, 'turning on an empty pool includes the current account first')
  assert.equal((page.renderAccounts().match(/data-pool-member=/g) ?? []).length, page.state.accounts.length)
  const preferred = page.state.accounts.find((account: any) => account.id === page.state.preferred)
  await page.change({ poolMember: preferred.id }, false)
  assert.equal(preferred.inPool, true, 'the last member cannot be removed while automatic switching is enabled')
  assert.match(page.toast(), /至少保留一个入池账号/)
})

test('the switch scenario reports success after assigning its own new request', async () => {
  const page = prototype()
  page.state.limit = 3
  await page.click('auto-switch')
  page.scenario('quota')
  assert.equal(page.state.requests.at(-1).status, 'running')
  assert.equal(page.state.requests.at(-1).account, 'backup')
  assert.equal(page.state.activities[0].status, 'success')
  assert.match(page.toast(), /个人账号 → 开发备用/)
})

test('account removal ignores hidden demo requests and still protects the current account', async () => {
  const page = prototype()
  await page.click('remove-direct', 'personal')
  assert.match(page.removeModal(), /data-action="confirm-remove" disabled/)
  await page.click('confirm-remove')
  assert.equal(page.state.accounts.length, 4, 'the handler also protects the current account')

  await page.click('manage-account', 'backup')
  assert.doesNotMatch(page.manageModal(), /data-action="remove-account" disabled/)
  await page.click('remove-account')
  assert.doesNotMatch(page.removeModal(), /data-action="confirm-remove" disabled/)
  await page.click('confirm-remove')
  assert.equal(page.state.accounts.some((account: any) => account.id === 'backup'), false)

  await page.click('prefer', 'test')
  await page.click('remove-direct', 'personal')
  await page.click('confirm-remove')
  assert.equal(page.state.accounts.some((account: any) => account.id === 'personal'), false)
  assert.equal(page.state.preferred, 'test')
})

test('check-in scenarios remain usable after removing the original demo backup', async () => {
  const page = prototype()
  await page.click('remove-direct', 'backup')
  await page.click('confirm-remove')
  page.scenario('checkin-limit')
  assert.equal(page.state.checkinTarget, 'personal')
  assert.equal(page.attemptCheckin('personal'), true)
  assert.equal(page.state.checkins.personal.status, 'exhausted')
  page.scenario('checkin')
  assert.equal(page.attemptCheckin('personal'), true)
  assert.equal(page.state.checkins.personal.status, 'claimed')
})
