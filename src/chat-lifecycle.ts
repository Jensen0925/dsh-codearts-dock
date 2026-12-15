type FailureSink = (reason: string, phase: string) => unknown

/** Only dispatched chats can outlive a plugin generation. */
export type ChatLifetime = {
  controller: AbortController
  heartbeats: Map<string, { active: number; pending: Promise<unknown> }>
  report?: FailureSink
  pendingFailures?: Map<string, string>
}

// The Loader keeps the same entry when it imports a new copy of this module.
// Never put request bodies, credentials or plugin contexts on the entry.
const handoff = Symbol.for('dsh-codearts-dock.chat-handoff.v1')
const HANDOFF_TIMEOUT_MS = 5000
type Entry = { [handoff]?: { lifetime: ChatLifetime; timer: NodeJS.Timeout } }
type Fiber = { uid: number | null; runtime?: { callback: unknown }; entry?: Entry }
type Host = {
  fiber?: Fiber
  registry?: { has(plugin: unknown): boolean }
  on?(event: 'internal/plugin', listener: (fiber: Fiber) => void): void
  effect(setup: () => () => void, name: string): void
}

/** Retain only the latest phase per fixed category until the next plugin attaches. */
export function reportChatFailure(lifetime: ChatLifetime, reason: string, phase: string) {
  if (lifetime.controller.signal.aborted) return
  if (lifetime.report) {
    try { void Promise.resolve(lifetime.report(reason, phase)).catch(() => {}) } catch {}
    return
  }
  const failures = lifetime.pendingFailures ??= new Map()
  failures.delete(reason)
  failures.set(reason, phase)
}

/** Preserve a running gateway stream across a Cordis module replacement. */
export function chatLifetime(ctx: Host, report?: FailureSink): ChatLifetime | undefined {
  const entry = ctx.fiber?.entry
  if (!entry || !ctx.on || !ctx.registry?.has || !Object.isExtensible(entry)) return
  const pending = entry[handoff]
  if (pending) {
    clearTimeout(pending.timer)
    delete entry[handoff]
  }
  const lifetime: ChatLifetime = pending?.lifetime ?? { controller: new AbortController(), heartbeats: new Map() }
  if (report) {
    lifetime.report = report
    const failures = lifetime.pendingFailures
    delete lifetime.pendingFailures
    failures?.forEach((phase, reason) => reportChatFailure(lifetime, reason, phase))
  }
  let replacing = false
  // Cordis HMR deletes the runtime before disposing its fibers. Ordinary
  // removal does the reverse. By the time effects run both look identical.
  ctx.on('internal/plugin', fiber => {
    if (fiber === ctx.fiber && fiber.uid === null && fiber.runtime?.callback) {
      replacing = ctx.registry?.has(fiber.runtime.callback) === false
    }
  })
  ctx.effect(() => () => {
    // Detach the plugin's activity store before exposing the handoff on the entry.
    delete lifetime.report
    const stop = () => lifetime.controller.abort(new DOMException('插件已卸载', 'AbortError'))
    if (!replacing || !Object.isExtensible(entry)) return stop()
    // The Loader awaits disposal before starting the replacement. Never await
    // its activation here. Bound the gap if the new module fails to start.
    const timer = setTimeout(() => {
      delete entry[handoff]
      stop()
    }, HANDOFF_TIMEOUT_MS)
    timer.unref?.()
    Object.defineProperty(entry, handoff, { configurable: true, value: { lifetime, timer } })
  }, 'codearts-dock: chat lifecycle')
  return lifetime
}
