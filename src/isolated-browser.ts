/** A fresh browser profile for one authorization; never touches an existing profile. */
import { execFile as nodeExecFile, spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { constants, lstatSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { access, chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, win32 } from 'node:path'

export type IsolatedBrowserKind = 'chrome' | 'edge'
export type IsolatedBrowser = { browser: IsolatedBrowserKind; closed: Promise<void>; close(): Promise<void> }
export type IsolatedBrowserFailure = 'invalid_authorize_url' | 'unsupported_platform' | 'browser_not_found' | 'browser_launch_failed' | 'browser_profile_failed' | 'cancelled'
export class IsolatedBrowserError extends Error {
  constructor(readonly reason: IsolatedBrowserFailure) { super(reason); this.name = 'IsolatedBrowserError' }
}
type Installation = { browser: IsolatedBrowserKind; executable: string }
export type IsolatedBrowserDependencies = {
  platform?: NodeJS.Platform
  environment?: NodeJS.ProcessEnv
  homeDirectory?: string
  temporaryRoot?: string
  findBrowser?: () => Promise<Installation | undefined>
  executableAvailable?: (path: string) => Promise<boolean>
  spawn?: (executable: string, args: string[], options: SpawnOptions) => ChildProcess
  terminateProcessTree?: (child: ChildProcess, force: boolean, platform: NodeJS.Platform, environment: NodeJS.ProcessEnv) => void
  execFile?: typeof nodeExecFile
  terminationGraceMs?: number
  startupTimeoutMs?: number
}
const PROFILE_PREFIX = 'dca-browser-'
const PROFILE_MARKER = '.dca-browser-owner'

/** Remove only abandoned directories created by this launcher, never active profiles. */
export function cleanupStaleIsolatedBrowserProfiles(temporaryRoot = tmpdir()) {
  let entries: string[]
  try { entries = readdirSync(temporaryRoot) } catch { return }
  for (const name of entries) {
    if (!name.startsWith(PROFILE_PREFIX) || name.includes('/') || name.includes('\\')) continue
    const path = join(temporaryRoot, name)
    try {
      if (!lstatSync(path).isDirectory()) continue
      const markerPath = join(path, PROFILE_MARKER)
      if (!lstatSync(markerPath).isFile()) continue
      const marker = JSON.parse(readFileSync(markerPath, 'utf8'))
      if (marker?.owner !== 'dca-isolated-browser-v1' || !Number.isSafeInteger(marker.pid) || marker.pid <= 0 || marker.pid === process.pid) continue
      try { process.kill(marker.pid, 0) } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') rmSync(path, { recursive: true, force: true, maxRetries: 2 })
      }
    } catch { /* Ignore directories without a valid ownership marker. */ }
  }
}

function authorizationUrl(value: string): string {
  try {
    if (/[\\\u0000-\u0020\u007f]/.test(value)) throw new Error()
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.hostname !== 'codearts.huaweicloud.com' || url.port || url.username || url.password || url.pathname !== '/portal/authorize' || url.hash) throw new Error()
    return url.href
  } catch { throw new IsolatedBrowserError('invalid_authorize_url') }
}

async function installedBrowser(deps: IsolatedBrowserDependencies): Promise<Installation | undefined> {
  const platform = deps.platform ?? process.platform, environment = deps.environment ?? process.env
  const home = deps.homeDirectory ?? homedir()
  const paths: Installation[] = []
  const add = (browser: IsolatedBrowserKind, ...executables: string[]) => { for (const executable of executables) paths.push({ browser, executable }) }
  if (platform === 'darwin') {
    for (const base of ['/Applications', join(home, 'Applications')]) {
      add('chrome', join(base, 'Google Chrome.app/Contents/MacOS/Google Chrome'))
      add('edge', join(base, 'Microsoft Edge.app/Contents/MacOS/Microsoft Edge'))
    }
  } else if (platform === 'win32') {
    for (const base of [environment.PROGRAMFILES, environment['PROGRAMFILES(X86)'], environment.LOCALAPPDATA]) {
      if (!base || !win32.isAbsolute(base)) continue
      add('chrome', win32.join(base, 'Google/Chrome/Application/chrome.exe'))
      add('edge', win32.join(base, 'Microsoft/Edge/Application/msedge.exe'))
    }
  } else if (platform === 'linux') {
    add('chrome', '/opt/google/chrome/chrome', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser')
    add('edge', '/opt/microsoft/msedge/msedge', '/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable')
  } else throw new IsolatedBrowserError('unsupported_platform')
  const available = deps.executableAvailable ?? (async (path: string) => {
    try { await access(path, platform === 'win32' ? constants.F_OK : constants.X_OK); return true } catch { return false }
  })
  for (const installation of paths) if (await available(installation.executable)) return installation
  return undefined
}

/** Dependency injection keeps automated tests from launching a real browser. */
export function createIsolatedBrowserLauncher(dependencies: IsolatedBrowserDependencies = {}) {
  return async function launch(url: string, options: { signal: AbortSignal }): Promise<IsolatedBrowser> {
    const target = authorizationUrl(url), signal = options.signal
    const cancelled = () => { if (signal.aborted) throw new IsolatedBrowserError('cancelled') }
    cancelled()
    cleanupStaleIsolatedBrowserProfiles(dependencies.temporaryRoot ?? tmpdir())
    let installation: Installation | undefined
    try { installation = await (dependencies.findBrowser?.() ?? installedBrowser(dependencies)) }
    catch (error) {
      cancelled()
      if (error instanceof IsolatedBrowserError) throw error
      throw new IsolatedBrowserError('browser_not_found')
    }
    cancelled()
    if (!installation) throw new IsolatedBrowserError('browser_not_found')
    let profile: string | undefined
    try {
      profile = await mkdtemp(join(dependencies.temporaryRoot ?? tmpdir(), 'dca-browser-'))
      await chmod(profile, 0o700)
      await writeFile(join(profile, PROFILE_MARKER), JSON.stringify({ owner: 'dca-isolated-browser-v1', pid: process.pid }), { flag: 'wx', mode: 0o600 })
      cancelled()
    } catch (error) {
      if (profile) await rm(profile, { recursive: true, force: true }).catch(() => {})
      if (error instanceof IsolatedBrowserError) throw error
      throw new IsolatedBrowserError('browser_profile_failed')
    }
    const directory = profile
    const platform = dependencies.platform ?? process.platform
    let child: ChildProcess
    try {
      child = (dependencies.spawn ?? nodeSpawn)(installation.executable, [
        `--user-data-dir=${directory}`, '--incognito', '--no-first-run', '--no-default-browser-check', '--new-window', target,
      ], { detached: platform !== 'win32', stdio: 'ignore', windowsHide: true, shell: false })
    } catch {
      await rm(directory, { recursive: true, force: true }).catch(() => {})
      throw new IsolatedBrowserError(signal.aborted ? 'cancelled' : 'browser_launch_failed')
    }
    let exited = false, closing = false, finished = false
    let forceTimer: ReturnType<typeof setTimeout> | undefined
    let startupTimer: ReturnType<typeof setTimeout> | undefined
    let resolveClosed!: () => void
    let resolveStarted!: () => void
    let rejectStarted!: (error: IsolatedBrowserError) => void
    const closed = new Promise<void>(resolve => { resolveClosed = resolve })
    const started = new Promise<void>((resolve, reject) => { resolveStarted = resolve; rejectStarted = reject })
    const terminate = (force: boolean) => {
      if (!child.pid) return
      if (dependencies.terminateProcessTree) {
        try { dependencies.terminateProcessTree(child, force, platform, dependencies.environment ?? process.env) } catch { /* Cleanup must continue if signaling fails. */ }
        return
      }
      try {
        if (platform === 'win32') {
          const environment = dependencies.environment ?? process.env
          const root = environment.SystemRoot ?? environment.SYSTEMROOT
          const command = root && win32.isAbsolute(root) ? win32.join(root, 'System32/taskkill.exe') : 'taskkill.exe'
          const taskkill = (dependencies.execFile ?? nodeExecFile)(command, ['/pid', String(child.pid), '/t', ...(force ? ['/f'] : [])], {
            windowsHide: true, shell: false, timeout: 1500,
          }, () => {})
          taskkill.unref()
        } else process.kill(-child.pid, force ? 'SIGKILL' : 'SIGTERM')
      } catch { /* A process which has already exited needs no signal. */ }
    }
    const hostExit = () => {
      terminate(true)
      try { rmSync(directory, { recursive: true, force: true }) } catch { /* Host exit cannot await filesystem retries. */ }
    }
    const finish = () => {
      if (finished) return
      finished = true; exited = true
      clearTimeout(forceTimer); clearTimeout(startupTimer)
      signal.removeEventListener('abort', abort)
      process.removeListener('exit', hostExit)
      // Chromium helpers belong to this new process group, even after its parent exits.
      terminate(true)
      void rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(() => {}).then(resolveClosed)
    }
    const close = () => {
      if (!closing && !exited) {
        closing = true
        terminate(false)
        forceTimer = setTimeout(() => terminate(true), dependencies.terminationGraceMs ?? 1000)
        forceTimer.unref()
      }
      return closed
    }
    const abort = () => { rejectStarted(new IsolatedBrowserError('cancelled')); void close() }
    child.once('spawn', () => {
      clearTimeout(startupTimer)
      if (signal.aborted) abort()
      else resolveStarted()
    })
    child.on('error', () => {
      rejectStarted(new IsolatedBrowserError(signal.aborted ? 'cancelled' : 'browser_launch_failed'))
      if (!child.pid) finish()
      else void close()
    })
    child.once('exit', () => { rejectStarted(new IsolatedBrowserError(signal.aborted ? 'cancelled' : 'browser_launch_failed')); finish() })
    child.once('close', finish)
    startupTimer = setTimeout(() => { rejectStarted(new IsolatedBrowserError('browser_launch_failed')); void close() }, dependencies.startupTimeoutMs ?? 10_000)
    startupTimer.unref()
    process.once('exit', hostExit)
    signal.addEventListener('abort', abort, { once: true })
    child.unref?.()
    if (signal.aborted) abort()
    try { await started; cancelled() }
    catch (error) { await close(); throw error }
    return { browser: installation.browser, closed, close }
  }
}

export const launchIsolatedBrowser = createIsolatedBrowserLauncher()
