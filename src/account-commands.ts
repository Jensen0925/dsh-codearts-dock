/** Commands keep runtime caches and account routing aligned with a single committed generation. */
import { randomUUID } from 'node:crypto'
import { readStore, removeAccount, updateAccountRouting, type AccountStore } from './accounts.js'
import { editRouting, normalizedRouting, routingFor, type RoutingSettings } from './account-routing.js'
import { StateConflictError } from './errors.js'
import { serializePreferences } from './preferences.js'

type AccountDeps = {
  settings: Partial<RoutingSettings>
  signal?: AbortSignal
  invalidateAccounts?: () => void
  credentials?: { invalidate(): void }
  accountPool?: { clear(id?: string): void }
}
type Activation = { id?: string; joinPool?: boolean; undoToken?: string }
type Undo = { token: string; previous: string; selected: string; joined: boolean; revision?: string }
// Each instance owns its own undo. The persisted generation also catches ABA
// changes from a second instance, even if it selected the same account again.
const pendingAccountUndo = new WeakMap<object, Undo>()

/** Legacy projection used during upgrades and diagnostics. */
export function reconcileAccountPool(settings: Partial<RoutingSettings>, store = readStore()) {
  const routing = normalizedRouting(store, settings)
  const changed = routing.accountAutoSwitchEnabled !== (settings.accountAutoSwitchEnabled === true)
  if (!changed && JSON.stringify(routing.accountPoolIds) === JSON.stringify(settings.accountPoolIds ?? [])) return null
  return { accountPoolIds: routing.accountPoolIds, ...(changed ? { accountAutoSwitchEnabled: routing.accountAutoSwitchEnabled } : {}) }
}

function syncAccountCommit(deps: AccountDeps, store: AccountStore) {
  pendingAccountUndo.delete(deps.settings)
  Object.assign(deps.settings, routingFor(store, deps.settings))
}

/** Already serialized by the enclosing preferences command. */
export async function commitRoutingPreferences(deps: AccountDeps, patch: Partial<RoutingSettings>) {
  const updated = await updateAccountRouting((store, current) => ({
    routing: editRouting(store, current, patch), result: null,
  }), deps.signal)
  syncAccountCommit(deps, updated.store)
  deps.accountPool?.clear()
}

export function removeAccountWithPreferences(deps: AccountDeps, id: string) {
  return serializePreferences(deps.settings, async () => {
    const store = await removeAccount(id, deps.signal)
    syncAccountCommit(deps, store)
    deps.accountPool?.clear(id)
    deps.invalidateAccounts?.()
    deps.credentials?.invalidate()
    return store
  })
}

export function saveAccountsWithPreferences<T extends { store: AccountStore; mergedIds?: string[] }>(deps: AccountDeps, operation: () => Promise<T>): Promise<T> {
  return serializePreferences(deps.settings, async () => {
    deps.signal?.throwIfAborted()
    const result = await operation()
    syncAccountCommit(deps, result.store)
    for (const id of result.mergedIds ?? []) deps.accountPool?.clear(id)
    deps.invalidateAccounts?.()
    deps.credentials?.invalidate()
    return result
  })
}

/** Selection, enrollment and an optional undo always publish in one rename. */
export function activateAccountWithPreferences(
  deps: AccountDeps, body: Activation, hasEnvironment: () => boolean,
  projectRouting?: (store: AccountStore) => unknown,
) {
  return serializePreferences(deps.settings, async () => {
    const { settings } = deps
    const undo = 'undoToken' in body
    const saved = undo ? pendingAccountUndo.get(settings) : undefined
    const checkEnvironment = () => {
      if (hasEnvironment()) throw new StateConflictError('环境变量凭证优先，暂时无法切换本机账号')
      return true
    }
    const { store, result: { previous, joined, target } } = await updateAccountRouting((current, routing) => {
      checkEnvironment()
      const previous = current.activeId
      if (undo && (!saved || saved.token !== body.undoToken || saved.selected !== previous || saved.revision !== current.routing?.revision)) {
        throw new StateConflictError('账号或入池选择已变化，无法撤销。请刷新后重试')
      }
      const target = saved?.previous ?? body.id
      if (!target || !current.accounts.some(account => account.id === target)) throw new StateConflictError('账号已移除，请刷新后重试')
      const members = routing.accountPoolIds
      const joined = !undo && routing.accountAutoSwitchEnabled && !members.includes(target)
      if (joined && body.joinPool !== true) throw new StateConflictError('该账号未入池，请选择“加入并切换”')
      if (!undo && body.joinPool === true && !routing.accountAutoSwitchEnabled) {
        throw new StateConflictError('自动切换已关闭，请刷新后重试')
      }
      const accountPoolIds = joined ? [...members, target] : saved?.joined ? members.filter(id => id !== saved.selected) : members
      return { activeId: target, routing: editRouting(current, routing, { accountPoolIds }), result: { previous, joined, target } }
    }, deps.signal, checkEnvironment)
    syncAccountCommit(deps, store)
    deps.accountPool?.clear(target)
    deps.invalidateAccounts?.()
    deps.credentials?.invalidate()
    // Return the exact committed routing. A second disk read could observe a different selection or fail after success.
    const result = { ok: true, activeId: target, joined, undone: undo, ...(projectRouting ? { routing: projectRouting(store) } : {}) }
    if (!undo && previous && (joined || previous !== target)) {
      const token = randomUUID()
      pendingAccountUndo.set(settings, { token, previous, selected: target, joined, revision: store.routing?.revision })
      return { ...result, undoToken: token }
    }
    return result
  })
}
