/** Resolve old local IDs at every transaction, including a merge during a POST. */
import type { AccountStore } from './accounts.js'

export type Attempt = {
  day: string; at: number; claimed: boolean
  amount?: number; daily?: boolean; error?: string; failureKind?: string
  attemptCount?: number; retryable?: boolean; nextRetryAt?: number
  phase?: string; inProgress?: boolean; reservationId?: string
}
export type CheckinState = {
  accounts: Record<string, Record<string, Attempt>>
  readFailures: Record<string, Attempt>
  identityKeys?: Record<string, string>
}
type RetrySummary = {
  retryState: string; attemptCount: number; maxAttempts: number; nextRetryAt: number | null
}
const resolved = new WeakMap<CheckinState, Map<string, string>>()
export function checkinAccountId(state: CheckinState, id: string): string {
  return resolved.get(state)?.get(id) ?? id
}

function combine(a: Attempt | undefined, b: Attempt, status: (entry: Attempt) => RetrySummary): Attempt {
  if (!a || a.day < b.day) return b
  if (a.day > b.day) return a
  const left = status(a), right = status(b)
  // An acknowledgement always wins. A terminal refusal cannot be made
  // retryable merely by rotating credentials. Independent attempts add up.
  const rank = (entry: Attempt, retry: RetrySummary) => entry.claimed ? 4
    : retry.retryState === 'claimed' ? 3 : retry.retryState === 'skipped' ? 2 : entry.inProgress ? 1 : 0
  const delta = rank(a, left) - rank(b, right)
  const winner = delta > 0 || delta === 0 && a.at > b.at ? a : b
  const attemptCount = Math.min(left.maxAttempts, left.attemptCount + right.attemptCount)
  const merged = { ...winner, attemptCount }
  const cooldown = Math.max(left.nextRetryAt ?? 0, right.nextRetryAt ?? 0)
  if (cooldown && !merged.claimed) merged.nextRetryAt = cooldown
  const listFailure = (entry: Attempt) => entry.phase === 'benefits' ||
    (!entry.phase && entry.error?.startsWith('读取福利列表失败：'))
  if (listFailure(a) || listFailure(b)) merged.phase = 'benefits'
  return merged
}

/**
 * Fold each raw row exactly once. Only current aliases and verified identity
 * hashes can join records. Preserve the local-ID layout for older readers.
 * A hash saved with history also survives deletion and a later new login.
 */
export function reconcileCheckinHistory(
  raw: CheckinState, store: AccountStore, status: (entry: Attempt) => RetrySummary,
): CheckinState {
  const ids = new Map<string, string>()
  const owners = new Map<string, string>()
  const current = new Map<string, string | undefined>()
  for (const { id, identityKey } of store.accounts) {
    current.set(id, identityKey)
    if (!identityKey) continue
    if (!owners.has(identityKey)) owners.set(identityKey, id)
    ids.set(id, owners.get(identityKey)!)
  }
  for (const [alias, id] of Object.entries(store.accountAliases ?? {})) ids.set(alias, ids.get(id) ?? id)
  for (const [key, id] of owners) ids.set('subject-' + key, id)

  const next: CheckinState = { accounts: {}, readFailures: {} }
  for (const id of new Set([...Object.keys(raw.accounts), ...Object.keys(raw.readFailures)])) {
    if (id in Object.prototype) continue
    const target = ids.get(id) ?? id
    const saved = raw.identityKeys?.[id] ?? /^subject-([a-f0-9]{64})$/.exec(id)?.[1]
    const key = typeof saved === 'string' && /^[a-f0-9]{64}$/.test(saved) ? saved : current.get(target)
    // A reused local ID with a different verified owner starts separately.
    const reassigned = key && current.get(target) && current.get(target) !== key
    const owner = key ? owners.get(key) ?? (reassigned ? 'subject-' + key : target) : target
    if (!current.has(id) && !reassigned) ids.set(id, owner)
    if (key) (next.identityKeys ??= {})[owner] = key
    for (const [campaign, attempt] of Object.entries(raw.accounts[id] ?? {})) {
      if (campaign in Object.prototype) continue
      const entries = next.accounts[owner] ??= {}
      entries[campaign] = combine(entries[campaign], attempt, status)
    }
    if (raw.readFailures[id]) next.readFailures[owner] = combine(next.readFailures[owner], raw.readFailures[id], status)
  }
  // Bind newly attempted IDs too, even on the first write of an empty file.
  for (const [key, id] of owners) (next.identityKeys ??= {})[id] = key
  resolved.set(next, ids)
  return next
}
