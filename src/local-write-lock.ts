/**
 * Single-machine exclusion across plugin instances and processes. Publish a
 * populated directory atomically: rename cannot replace another non-empty
 * directory. The unique child fences release and orphan cleanup. Never evict a
 * live writer based on elapsed time (the host may have been suspended).
 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, renameSync, rmdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

export function processIsGone(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return false
  try { process.kill(pid, 0); return false }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH' }
}

function release(directory: string, owner: string) {
  try { rmdirSync(join(directory, owner)) } catch { return }
  // A concurrent waiter may already have replaced the empty directory.
  try { rmdirSync(directory) } catch {}
}

function cleanOrphan(directory: string) {
  try {
    const entries = readdirSync(directory)
    if (entries.length === 0) { rmdirSync(directory); return }
    const match = entries.length === 1 && /^(\d+)-[\da-f-]{36}$/.exec(entries[0])
    if (match && processIsGone(Number(match[1]))) release(directory, entries[0])
  } catch { /* The owner or another waiter can race cleanup. */ }
}

/** Non-waiting reservation for a particular task, independent of the store lock. */
export function tryReserveLocalTask(path: string): (() => void) | undefined {
  const directory = path + '.lock'
  const owner = process.pid + '-' + randomUUID()
  const candidate = directory + '.' + owner
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  mkdirSync(candidate, { mode: 0o700 })
  try {
    mkdirSync(join(candidate, owner), { mode: 0o700 })
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(candidate, directory)
        return () => release(directory, owner)
      } catch (error) {
        if (!['ENOTEMPTY', 'EEXIST', 'EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
        if (attempt || isLocalTaskRunning(path)) return
      }
    }
  } finally {
    if (existsSync(candidate)) release(candidate, owner)
  }
}

export function isLocalTaskRunning(path: string) {
  const directory = path + '.lock'
  cleanOrphan(directory)
  return existsSync(directory)
}

export async function withLocalWriteLock<T>(path: string, operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted()
    const unlock = tryReserveLocalTask(path)
    if (unlock) {
      try { return await operation() } finally { unlock() }
    }
    if (attempt >= 250) throw new Error('本机配置正在由其他实例写入，请稍后重试')
    await delay(Math.min(5 + attempt, 20), undefined, { signal })
  }
}
