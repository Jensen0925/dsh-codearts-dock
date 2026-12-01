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
    URLSearchParams,
    location: { search: '' },
    setTimeout(callback: () => void, delay: number) {
      const id = nextTimer++
      timers.set(id, { callback, delay })
      return id
    },
    clearTimeout: (id: number) => timers.delete(id),
  }
  runInNewContext(`${source}\nglobalThis.prototypeApi={state,runTests,stopTests,scenario,manageModal,removeModal,attemptCheckin,renderAccounts,renderModels,poolHint,runEnabledTests};`, context)
  const api = context.prototypeApi
  return {
    ...api,
    modelMarkup: () => nodes.get('#main').innerHTML as string,
    toast: () => nodes.get('#toast').innerHTML as string,
    async click(action: string, id?: string) {
      const button = { dataset: { action, id, ...(action === 'nav' ? { page: id } : {}) }, disabled: false, closest: () => null }
      for (const handler of listeners.get('click') ?? []) await handler({ target: { closest: () => button } })
    },
    async change(dataset: Record<string, string>, value: unknown, type = 'checkbox') {
      for (const handler of listeners.get('change') ?? []) await handler({ target: { id: '', dataset, type, value, checked: value } })
    },
    async finishTests() {
      for (let steps = 0; steps < 100; steps++) {
        const timer = [...timers].find(([, timer]) => timer.delay === 460)
        if (!timer) {
          for (let turn = 0; turn < 6; turn++) await Promise.resolve()
          if (![...timers.values()].some(timer => timer.delay === 460)) return
          continue
        }
        timers.delete(timer[0])
        timer[1].callback()
        for (let turn = 0; turn < 6; turn++) await Promise.resolve()
      }
      assert.fail('a cancelled or bounded test must not keep scheduling work')
    },
  }
}

test('duplicate clicks are ignored and stopped requests cannot overwrite a new test', async () => {
  const page = prototype()
  await page.click('test-model', 'deepseek-v4.1-flash')
  const previous = page.state.test
  await page.click('test-model', 'deepseek-v4.1-flash')
  assert.equal(page.state.test, previous)
  assert.equal(previous.running, true)
  page.stopTests()
  await page.click('test-model', 'glm-5.3')
  await page.finishTests()
  assert.equal(previous.running, false)
  assert.match(previous.summary, /测试已停止/)
  assert.equal(page.state.testResults['deepseek-v4.1-flash'], undefined)
  assert.equal(page.state.testResults['glm-5.3'].ok, true)
})

test('availability results follow the current draft without saving it', async () => {
  const page = prototype()
  const id = 'deepseek-v4.1-flash'
  await page.click('test-model', id)
  await page.finishTests()
  assert.equal(page.state.testResults[id].ok, true)
  await page.change({ config: 'images', id }, false)
  assert.equal(Object.hasOwn(page.state.testResults, id), false)
  await page.click('test-model', id)
  await page.finishTests()
  assert.equal(page.state.testResults[id].ok, true)
  assert.equal(page.state.configs[id].images, false)
  assert.equal(page.state.saved[id].images, true, 'testing never saves the draft')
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
  assert.match(previous.summary, /测试已停止/)
  assert.equal(page.state.test.running, false)
  assert.equal(page.state.test.summary, '')
  assert.equal(page.state.testResults[id], undefined)
})

test('the switch scenario reports the allocation of its own new request', async () => {
  const page = prototype()
  page.state.requests.push({ id: 'occupied-backup', model: 'glm-5.3', account: 'backup', status: 'running' })
  page.state.limit = 1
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
  assert.match(on, /id="pool-member-count">已入池 2 \/ 2/)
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
  page.state.accounts.push({ id: 'test', name: '测试账号', status: 'ready', credits: 0, inPool: false })
  await page.click('remove-direct', 'personal')
  assert.match(page.removeModal(), /data-action="confirm-remove" disabled/)
  await page.click('confirm-remove')
  assert.equal(page.state.accounts.length, 3, 'the handler also protects the current account')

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


test('one click checks availability and shows only a compact result', async () => {
  const page = prototype()
  await page.click('test-model', 'glm-5.3')
  assert.equal(page.state.test.running, true)
  assert.doesNotMatch(page.renderModels(), /inline-tests|逐项测试模型能力|test-item|test-scenario/)
  await page.finishTests()
  assert.equal(page.state.test.running, false)
  assert.equal(page.state.testResults['glm-5.3'].ok, true)
  assert.match(page.renderModels(), /✓ 可用（\d+\.\d{2}s）/)
  await page.click('test-model', 'glm-5.3')
  assert.equal(page.state.test.running, true)
  await page.finishTests()
  assert.equal(page.state.testResults['glm-5.3'].ok, true)
})

test('enabled-model tests use the enabled draft list regardless of visible filters', async () => {
  const page = prototype()
  page.state.search = 'glm'
  page.state.filter = 'enabled'
  const ids = page.state.models.filter((m: any) => page.state.configs[m.id].enabled).map((m: any) => m.id)
  await page.click('test-enabled-models')
  const batch = page.state.testBatch
  assert.equal(batch.running, true)
  await page.click('test-enabled-models')
  assert.equal(page.state.testBatch, batch, 'a second click cannot replace the running queue')
  await page.finishTests()
  assert.equal(batch.running, false)
  assert.equal(batch.completed, ids.length)
  assert.deepEqual(Object.keys(page.state.testResults), [...ids])
  assert.equal(page.state.testResults['glm-5.3-flash'], undefined)
  assert.match(page.renderModels(), /测试完成/)
})

test('stopping enabled-model tests cancels the remaining queue', async () => {
  const page = prototype()
  await page.click('test-enabled-models')
  const batch = page.state.testBatch
  page.stopTests()
  await page.finishTests()
  assert.equal(batch.running, false)
  assert.equal(batch.stopped, true)
  assert.equal(batch.completed, 0)
  assert.equal(Object.keys(page.state.testResults).length, 0)
})

test('draft edits cancel the enabled-model queue before later models start', async () => {
  const page = prototype()
  await page.click('test-enabled-models')
  await page.change({ config: 'images', id: 'glm-5.3' }, false)
  await page.finishTests()
  assert.equal(page.state.testBatch.running, false)
  assert.equal(page.state.testBatch.stopped, true)
  assert.equal(Object.keys(page.state.testResults).length, 0)
})

test('an unavailable model does not stop the remaining availability checks', async () => {
  const page = prototype()
  await page.click('test-enabled-models')
  page.state.test.scenario = 'fail'
  await page.finishTests()
  assert.equal(page.state.testResults['deepseek-v4.1-flash'].ok, false)
  assert.equal(page.state.testResults['glm-5.3'].ok, true)
  assert.equal(page.state.testBatch.completed, 3)
})

test('editing an earlier batch model invalidates its old result summary', async () => {
  const page = prototype()
  await page.click('test-enabled-models')
  await page.finishTests()
  const first = page.state.models[0].id
  assert.ok(page.state.testResults[first])
  await page.change({ config: 'images', id: first }, false)
  assert.equal(page.state.testResults[first], undefined)
  assert.ok(page.state.testResults['glm-5.3'], 'unchanged model results remain available')
})

test('leaving the models tab cancels the remaining models', async () => {
  const page = prototype()
  await page.click('test-enabled-models')
  await page.click('nav', 'accounts')
  await page.finishTests()
  assert.equal(page.state.testBatch.running, false)
  assert.equal(page.state.testBatch.stopped, true)
  assert.equal(Object.keys(page.state.testResults).length, 0)
})

test('an empty enabled list cannot start a batch', async () => {
  const page = prototype()
  Object.values(page.state.configs).forEach((config: any) => { config.enabled = false })
  await page.click('test-enabled-models')
  assert.equal(page.state.testBatch, null)
  assert.equal(page.state.test, null)
})


test('availability summary matches the requested compact format and omits the gateway badge', async () => {
  const page = prototype()
  const id = 'glm-5.3'
  await page.click('test-model', id)
  await page.finishTests()
  page.state.testResults[id].elapsedMs = 2420
  assert.match(page.renderModels(), /✓ 可用（2\.42s）/)
  assert.doesNotMatch(page.renderModels(), /credit/)
  assert.doesNotMatch(page.renderModels(), /上游网关/)
})
