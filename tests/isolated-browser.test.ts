import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ChildProcess } from 'node:child_process'
import { test } from 'vitest'
import { createIsolatedBrowserLauncher, IsolatedBrowserError } from '../src/isolated-browser.ts'

const authorizeUrl = 'https://codearts.huaweicloud.com/portal/authorize?client_id=test'

function fakeProcess() {
  const process = new EventEmitter() as ChildProcess & { pid: number }
  process.pid = 424242
  return process
}

test('launches the verified authorization URL with an isolated private profile and removes it after close', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dca-isolated-test-'))
  const child = fakeProcess(), terminations: boolean[] = []
  let argumentsSeen: string[] = [], executableSeen = ''
  const launch = createIsolatedBrowserLauncher({
    platform: 'darwin', temporaryRoot: root,
    findBrowser: async () => ({ browser: 'chrome', executable: '/trusted/Google Chrome' }),
    spawn: (executable, args, options) => {
      executableSeen = executable; argumentsSeen = args
      assert.equal(options.shell, false); assert.equal(options.detached, true)
      queueMicrotask(() => child.emit('spawn'))
      return child
    },
    terminateProcessTree: (_child, force) => { terminations.push(force) },
  })
  const controller = new AbortController()
  try {
    const result = await launch(authorizeUrl, { signal: controller.signal })
    assert.equal(result.browser, 'chrome'); assert.equal(executableSeen, '/trusted/Google Chrome')
    assert.deepEqual(argumentsSeen.slice(1), ['--incognito', '--no-first-run', '--no-default-browser-check', '--new-window', authorizeUrl])
    const profileArg = argumentsSeen[0]
    assert.match(profileArg, /^--user-data-dir=/)
    const profile = profileArg.slice('--user-data-dir='.length)
    assert.equal((await stat(profile)).mode & 0o777, 0o700)
    assert.deepEqual((await readdir(profile)).sort(), ['.dca-browser-owner'])
    const closeA = result.close(), closeB = result.close()
    assert.equal(closeA, closeB, 'close returns the same completion promise')
    assert.deepEqual(terminations, [false])
    child.emit('exit', 0, null); child.emit('close', 0, null)
    await result.closed
    assert.deepEqual(terminations, [false, true], 'exit cleanup terminates remaining helper processes')
    await assert.rejects(stat(profile), { code: 'ENOENT' })
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('browser discovery checks standard Chrome and Edge installation locations only', async () => {
  const checked: string[] = []
  const root = await mkdtemp(join(tmpdir(), 'dca-isolated-path-'))
  const launch = createIsolatedBrowserLauncher({
    platform: 'linux', environment: { PATH: '/trusted/bin:/another/bin' }, temporaryRoot: root,
    executableAvailable: async path => { checked.push(path); return path === '/usr/bin/microsoft-edge' },
    spawn: (_executable, _args, _options) => {
      const child = fakeProcess()
      queueMicrotask(() => { child.emit('spawn'); child.emit('exit', 0, null); child.emit('close', 0, null) })
      return child
    },
    terminateProcessTree: () => {},
  })
  try {
    const result = await launch(authorizeUrl, { signal: new AbortController().signal })
    assert.equal(result.browser, 'edge')
    assert.ok(checked.includes('/opt/google/chrome/chrome'))
    assert.ok(checked.includes('/usr/bin/microsoft-edge'))
    assert.ok(!checked.includes('/trusted/bin/microsoft-edge'), 'arbitrary PATH commands are never used to handle the sign-in page')
    await result.closed
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('abort closes the spawned browser and removes its private profile', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dca-isolated-abort-'))
  const child = fakeProcess(), terminations: boolean[] = []
  const launch = createIsolatedBrowserLauncher({
    platform: 'darwin', temporaryRoot: root,
    findBrowser: async () => ({ browser: 'chrome', executable: '/trusted/Google Chrome' }),
    spawn: (_executable, _args, _options) => { queueMicrotask(() => child.emit('spawn')); return child },
    terminateProcessTree: (_child, force) => { terminations.push(force) },
  })
  const controller = new AbortController()
  const result = await launch(authorizeUrl, { signal: controller.signal })
  controller.abort()
  child.emit('exit', null, 'SIGTERM'); child.emit('close', null, 'SIGTERM')
  await result.closed
  await rm(root, { recursive: true, force: true })
  assert.deepEqual(terminations, [false, true])
})

test('rejects non-authorize URLs, missing browsers, and pre-aborted launches with fixed reasons', async () => {
  const missing = createIsolatedBrowserLauncher({ findBrowser: async () => undefined })
  const signal = new AbortController()
  await assert.rejects(missing('https://example.com/', { signal: signal.signal }), error => error instanceof IsolatedBrowserError && error.reason === 'invalid_authorize_url')
  await assert.rejects(missing(authorizeUrl, { signal: signal.signal }), error => error instanceof IsolatedBrowserError && error.reason === 'browser_not_found')
  const unsupported = createIsolatedBrowserLauncher({ platform: 'aix' })
  await assert.rejects(unsupported(authorizeUrl, { signal: signal.signal }), error => error instanceof IsolatedBrowserError && error.reason === 'unsupported_platform')
  signal.abort()
  await assert.rejects(missing(authorizeUrl, { signal: signal.signal }), error => error instanceof IsolatedBrowserError && error.reason === 'cancelled')
})

test('spawn failure closes the launch cleanly and removes the temporary profile', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dca-isolated-error-'))
  const child = fakeProcess()
  const launch = createIsolatedBrowserLauncher({
    platform: 'darwin', temporaryRoot: root,
    findBrowser: async () => ({ browser: 'edge', executable: '/trusted/Microsoft Edge' }),
    spawn: () => { queueMicrotask(() => { child.emit('error', new Error('private spawn details')); child.emit('close', 1, null) }); return child },
    terminateProcessTree: () => {},
  })
  try {
    await assert.rejects(launch(authorizeUrl, { signal: new AbortController().signal }), error => error instanceof IsolatedBrowserError && error.reason === 'browser_launch_failed')
    assert.deepEqual(await readdir(root), [])
  } finally { await rm(root, { recursive: true, force: true }) }
})
