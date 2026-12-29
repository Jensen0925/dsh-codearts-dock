/** The account document owns routing. Old preferences are an input only until the first commit. */
import { readFileSync } from 'node:fs'
import { configCandidates } from './paths.js'
import { InputError } from './errors.js'
import type { AccountStore } from './accounts.js'

export type RoutingSettings = { accountPoolIds: string[]; accountAutoSwitchEnabled: boolean }
export type StoredRouting = RoutingSettings & { version: 1; revision?: string }
export const MAX_POOL_MEMBERS = 500
export function emptyRouting(): StoredRouting {
  return { version: 1, accountPoolIds: [], accountAutoSwitchEnabled: false }
}

export function isStoredRouting(value: unknown): value is StoredRouting {
  if (!value || typeof value !== 'object') return false
  const row = value as Partial<StoredRouting>
  return row.version === 1 && (row.revision === undefined || typeof row.revision === 'string') &&
    typeof row.accountAutoSwitchEnabled === 'boolean' && Array.isArray(row.accountPoolIds) &&
    row.accountPoolIds.length <= MAX_POOL_MEMBERS && row.accountPoolIds.every(id => typeof id === 'string')
}

/** Resolve aliases before filtering. A removed ID must never opt a later import back in. */
export function normalizedRouting(store: AccountStore, input: Partial<RoutingSettings>): RoutingSettings {
  const aliases = store.accountAliases ?? {}
  const available = new Set(store.accounts.map(account => account.id))
  const members = new Set<string>()
  const ids = Array.isArray(input.accountPoolIds) && input.accountPoolIds.length <= MAX_POOL_MEMBERS ? input.accountPoolIds : []
  for (let id of ids) {
    if (typeof id !== 'string') continue
    const seen = new Set<string>()
    while (Object.hasOwn(aliases, id) && !seen.has(id)) { seen.add(id); id = aliases[id] }
    if (available.has(id)) members.add(id)
  }
  return { accountPoolIds: [...members], accountAutoSwitchEnabled: members.size > 0 && input.accountAutoSwitchEnabled === true }
}

export function routingFor(store: AccountStore, legacy: Partial<RoutingSettings>): RoutingSettings {
  return normalizedRouting(store, store.routing ?? legacy)
}

/** Only a missing preference file means defaults. A transient read error cannot silently migrate an empty pool. */
export function legacyRouting(store: AccountStore, fallback: Partial<RoutingSettings> = {}): RoutingSettings {
  for (const path of configCandidates('preferences.json')) {
    try {
      const saved = JSON.parse(readFileSync(path, 'utf8'))
      if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw new SyntaxError()
      return normalizedRouting(store, { ...fallback, ...saved })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw new Error('旧偏好文件无法读取，请检查或修复后重试。账号和入池设置均未更改。')
    }
  }
  return normalizedRouting(store, fallback)
}

/** Reject stale IDs on explicit edits. Automatic reconciliation may drop them. */
export function editRouting(store: AccountStore, current: RoutingSettings, patch: Partial<RoutingSettings>): RoutingSettings {
  const existing = new Set(store.accounts.map(account => account.id))
  const members = [...new Set(patch.accountPoolIds ?? current.accountPoolIds)]
  if (members.length > MAX_POOL_MEMBERS) throw new InputError(`入池账号不能超过 ${MAX_POOL_MEMBERS} 个`)
  if (members.some(id => !existing.has(id))) throw new InputError('账号池包含不存在的账号，请刷新后重试')
  const enabled = patch.accountAutoSwitchEnabled ?? current.accountAutoSwitchEnabled
  if (enabled && !members.length) {
    if (patch.accountAutoSwitchEnabled !== true || current.accountAutoSwitchEnabled) throw new InputError('自动切换开启时至少保留一个入池账号')
    if (!store.activeId) throw new InputError('请先添加账号，再开启自动切换')
    members.push(store.activeId)
  }
  return { accountPoolIds: members, accountAutoSwitchEnabled: enabled }
}
