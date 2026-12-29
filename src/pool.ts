/** Opt-in account routing. Bind once per request; never change the saved current account. */
import { acceptsTransfer, type CandidateCatalog, type RouteOwner } from './candidate-catalog.js'
import { satisfies, type RequestIntent } from './request-plan.js'
import type { StoredAccount as Account } from './accounts.js'
import { GatewayError } from './gateway.js'
import { failureHttpStatus, isAccountScope } from './provider-errors.js'

export type AccountSwitchReason = 'insufficient' | 'rate_limited' | 'selection'
type Resolved = { key: { ak: string; sk: string; securityToken: string }; accountId?: string; source?: string; label?: string; expected?: Account }
type Switch = { fromId: string | null; toId: string; reason: AccountSwitchReason; at: number }
type PoolSettings = { accountAutoSwitchEnabled?: boolean; accountPoolIds?: string[] }
type PoolDeps = {
  settings(): PoolSettings
  store(): { activeId: string | null; accounts: Account[]; routing?: PoolSettings }
  hasEnvironment(): boolean
  resolveDefault(): Promise<Resolved>
  resolveAccount(account: Account, signal?: AbortSignal): Promise<Resolved>
  owner?(): RouteOwner | undefined
  defaultRevision?(): string
  scopeOf?(resolved: Resolved): string
  inspect?(key: Resolved['key'], gateway: string): Promise<CandidateCatalog | undefined>
  onSwitch?(change: Switch): void | Promise<void>
  now?: () => number
}

/** A bare 429/model overload/transport failure is not evidence to charge another account. */
export function accountSwitchReason(error: any): Exclude<AccountSwitchReason, 'selection'> | null {
  if (!error || error.name === 'AbortError' || error.name === 'TimeoutError') return null
  const status = failureHttpStatus(error) ?? 0
  if ([401, 403, 408].includes(status) || status >= 500) return null
  if (error.scope !== undefined && !isAccountScope(error.scope)) return null
  // The gateway normalizes a provider's account-level code to a generic Host
  // retry code. Keep both originals and check exclusions before any fallback.
  const codes = [error.code, error.providerCode, error.providerType]
    .filter((value): value is string => typeof value === 'string')
    .map(value => value.trim().toUpperCase().replace(/[ -]+/g, '_'))
  if (codes.some(code =>
    /^(?:CONTEXT_(?:WINDOW|LENGTH)|MAX_TOKENS|(?:MODEL|GLOBAL|SERVER|SERVICE|REQUEST)_(?:BUSY|OVERLOAD|RATE_LIMIT|QUOTA|THROTTL))/.test(code) ||
    /^(?:(?:AUTHENTICATION|PERMISSION|AUTHORIZATION)_|ACCESS_DENIED|FORBIDDEN|UNAUTHORIZED|INVALID_(?:API_KEY|CREDENTIALS))/.test(code) ||
    /^(?:NETWORK_|ECONNRESET|ETIMEDOUT|ABORTED|SERVER_ERROR|SERVICE_UNAVAILABLE|GATEWAY_TIMEOUT)/.test(code),
  )) return null
  const text = String(error.message ?? '')
  if (/context.{0,20}(?:length|window|limit)|max.?tokens|上下文.{0,12}(?:长度|窗口|限制|过长)|模型.{0,12}(?:拥堵|繁忙|限流|额度不足)|model.{0,16}(?:busy|overload|rate.limit|quota)/i.test(text)) return null
  if (status === 402 || codes.some(code => /^(?:INSUFFICIENT_?(?:BALANCE|CREDITS?)|(?:ACCOUNT|USER|TENANT)_?(?:QUOTA_?(?:EXCEEDED|EXHAUSTED)|CREDITS?_?EXHAUSTED))$/.test(code)) ||
    /余额不足|积分不足|额度不足|(?:账号|账户|用户|租户).{0,20}(?:额度|积分|余额).{0,10}(?:不足|耗尽|用尽)|\b(?:insufficient|exhausted)\s+(?:credits?|balance)\b|\b(?:account|user|tenant)\s+quota\s+(?:exceeded|exhausted)\b/i.test(text)) return 'insufficient'
  if (codes.some(code => /^(?:ACCOUNT|USER|TENANT)_?(?:RATE_?LIMIT(?:ED|_?EXCEEDED|_?ERROR)?|THROTTL(?:ED|ING)(?:_?ERROR)?)$/.test(code)) ||
    (isAccountScope(error.scope) && status === 429) ||
    /(?:账号|账户|用户|租户).{0,16}(?:限流|请求频率.{0,8}(?:过高|超限)|并发.{0,8}(?:超限|上限))|\b(?:account|user|tenant)(?:[- ]level)?\s+(?:rate[- ]limit(?:ed)?|throttl(?:ed|ing))\b/i.test(text)) return 'rate_limited'
  return null
}

export class RouteUnavailable extends GatewayError {
  constructor(message = '账号、网关或模型能力已变化，请重新准备请求') {
    super(message, { code: 'INVALID_REQUEST', status: 422 })
  }
}

function sameAccount(current: Account | undefined, expected: Account) {
  return !!current && current.id === expected.id && current.addedAt === expected.addedAt && current.ak === expected.ak && current.sk === expected.sk
    && current.identityKey === expected.identityKey && current.authType === expected.authType
    && current.securityToken === expected.securityToken && current.expiresAt === expected.expiresAt
    && JSON.stringify(current.browserAuth) === JSON.stringify(expected.browserAuth)
}

/** Pre-verification order only. The clock and the request's own requirements still apply. */
export function orderedPoolMembers(accounts: readonly Account[], activeId: string | null, memberIds: readonly string[]) {
  const members = new Set(memberIds)
  const selected = accounts.filter(account => members.has(account.id))
  const preferred = selected.findIndex(account => account.id === activeId)
  if (preferred > 0) selected.unshift(...selected.splice(preferred, 1))
  return selected
}

export function createAccountPool(deps: PoolDeps) {
  const now = deps.now ?? Date.now
  const blocked = new Map<string, { until: number; reason: Exclude<AccountSwitchReason, 'selection'> }>()
  let lastSwitch: Switch | null = null
  // Preparation grants an upper bound. Live state may later revoke any
  // member, but neither changing the preferred account nor adding a member
  // may grant a new account access to this conversation.
  const snapshot = () => {
    const environment = deps.hasEnvironment()
    const store = environment ? { activeId: null, accounts: [] } : deps.store()
    const accounts = store.accounts.map(a => ({ ...a, ...(a.browserAuth ? { browserAuth: { ...a.browserAuth } } : {}) }))
    const active = accounts.find(a => a.id === store.activeId) ?? accounts[0]
    const settings = store.routing ?? deps.settings()
    const enabled = settings.accountAutoSwitchEnabled === true && !environment
    const selected = orderedPoolMembers(accounts, active?.id ?? null, settings.accountPoolIds ?? [])
    const owner = deps.owner?.()
    const defaultRevision = environment || !active ? deps.defaultRevision?.() : undefined
    return { active, environment, enabled, selected, owner: owner && { ...owner }, defaultRevision }
  }
  return {
    get lastSwitch() { return lastSwitch && { ...lastSwitch } },
    /** Read-only routing information for new requests. Never expose credentials. */
    get cooldowns() {
      const at = now()
      return [...blocked].flatMap(([id, value]) => value.until > at ? [{ id, ...value }] : [])
    },
    clear(id?: string) { if (id) blocked.delete(id); else blocked.clear() },
    snapshot,
    bind(signal?: AbortSignal, modelId?: string, intent?: RequestIntent, plan = snapshot()) {
      const { active, environment, enabled, selected, owner } = plan
      const used = new Set<string>()
      const bypass = environment || (!enabled && !active)
      let sourceAccount = active
      let bound: Account | undefined
      let result: Resolved | undefined
      let pending: Promise<Resolved | null> | undefined
      let skipped = false
      let pendingSwitch: Switch | undefined
      const recordDispatch = () => {
        if (!pendingSwitch) return
        const change = pendingSwitch
        pendingSwitch = undefined
        lastSwitch = change
        // The actual POST is synchronous after this point. History cannot
        // delay it or record a switch that never passed final validation.
        try { void Promise.resolve(deps.onSwitch?.(change)).catch(() => {}) } catch {}
      }
      const available = (a: Account) => !used.has(a.id) && (blocked.get(a.id)?.until ?? 0) <= now()
      const remember = (error: unknown) => {
        if (signal?.aborted) return null
        const reason = accountSwitchReason(error)
        if (enabled && bound && reason) blocked.set(bound.id, { until: now() + 60_000, reason })
        return reason
      }
      const current = (account: Account) => {
        if (deps.hasEnvironment() !== environment) return false
        const store = deps.store()
        if (intent && sourceAccount && account.id !== sourceAccount.id &&
          !sameAccount(store.accounts.find(row => row.id === sourceAccount.id), sourceAccount)) return false
        const settings = store.routing ?? deps.settings()
        if (enabled && !settings.accountAutoSwitchEnabled) return false
        if (settings.accountAutoSwitchEnabled && !settings.accountPoolIds?.includes(account.id)) return false
        return sameAccount(store.accounts.find(row => row.id === account.id), account)
      }
      const checkSource = (resolved: Resolved) => {
        if (!intent) return
        if (bypass && plan.defaultRevision !== deps.defaultRevision?.()) throw new RouteUnavailable()
        if (resolved.accountId !== active?.id || (intent.scope != null &&
          (deps.scopeOf ? deps.scopeOf(resolved) !== intent.scope : intent.scope !== active?.id))) throw new RouteUnavailable()
      }
      const assertCurrent = () => {
        signal?.throwIfAborted()
        if (!result) throw new RouteUnavailable()
        if (bound) {
          if (!current(bound)) throw new RouteUnavailable()
        } else {
          if (environment !== deps.hasEnvironment() || (!environment && deps.store().accounts.length)) throw new RouteUnavailable()
          checkSource(result)
        }
      }
      async function select(candidates: Account[], reason?: AccountSwitchReason): Promise<Resolved | null> {
        for (const target of candidates) {
          signal?.throwIfAborted()
          if (enabled && !available(target)) continue
          const transfer = target.id !== active?.id
          if (intent && transfer && (!intent.live || !owner || !deps.inspect || !intent.model?.declaredBudget)) {
            skipped = true
            continue
          }
          if (!current(target)) { skipped = true; continue }
          // Mark a candidate before any asynchronous checks so a failed
          // directory read cannot turn into a second attempt on this call.
          used.add(target.id)
          let resolved: Resolved
          let expected: Account
          try {
            resolved = await deps.resolveAccount(target, signal)
            signal?.throwIfAborted()
            expected = resolved.expected ?? target
            if ((resolved.accountId && resolved.accountId !== target.id) || expected.id !== target.id || !current(expected)) {
              skipped = true
              continue
            }
            if (intent && transfer) {
              const proof = await deps.inspect!(resolved.key, owner!.gateway)
              signal?.throwIfAborted()
              if (!current(expected) || !acceptsTransfer(intent, owner!, expected.identityKey, proof)) {
                skipped = true
                continue
              }
            } else checkSource({ ...resolved, accountId: target.id })
          } catch (error) {
            signal?.throwIfAborted()
            if (!intent || !transfer) { used.delete(target.id); throw error }
            skipped = true
            continue
          }
          const fromId = bound?.id ?? active?.id ?? null
          const changeReason: AccountSwitchReason = reason ?? (active ? blocked.get(active.id)?.reason : undefined) ?? 'selection'
          if (fromId !== target.id) {
            const change = { fromId, toId: target.id, reason: changeReason, at: now() }
            if (intent) pendingSwitch = change
            else {
              // Standalone credential consumers have no transport callback.
              lastSwitch = change
              try { await deps.onSwitch?.(change) } catch { /* Best-effort history. */ }
              signal?.throwIfAborted()
              if (!current(expected)) { skipped = true; continue }
            }
          }
          if (!transfer) sourceAccount = expected
          bound = expected
          result = { ...resolved, key: { ...resolved.key }, accountId: target.id }
          return result
        }
        return null
      }
      const initial = async (): Promise<Resolved> => {
        if (intent && (modelId !== intent.id || (intent.model && !satisfies(intent.model, intent))
          || (deps.owner && intent.scope != null && (owner
            ? owner.scope !== intent.scope || owner.accountId !== active?.id
            : !!intent.model)))) {
          throw new RouteUnavailable()
        }
        if (bypass) {
          const resolved = await deps.resolveDefault()
          signal?.throwIfAborted()
          checkSource(resolved)
          result = { ...resolved, key: { ...resolved.key } }
          return result
        }
        if (enabled && !selected.length) throw new GatewayError('自动切换账号池尚未选择账号，请先勾选参与账号或关闭自动切换', { code: 'ACCOUNT_POOL_EMPTY' })
        const first = await select(enabled ? selected : [active!])
        if (first) return first
        if (skipped) throw new RouteUnavailable('无法确认候选账号的模型权限、能力或预算，请检查账号池并刷新模型目录')
        throw new GatewayError('暂时没有可用的已入池账号，请检查余额或稍后重试', { code: 'ACCOUNT_POOL_UNAVAILABLE' })
      }
      const share = (operation: Promise<Resolved | null>) => {
        pending = operation.finally(() => { pending = undefined })
        return pending
      }
      return {
        assertCurrent, recordDispatch,
        get skipReason() { return skipped ? '部分候选账号的权限或模型能力无法确认，已跳过' : undefined },
        async resolve(): Promise<Resolved> {
          signal?.throwIfAborted()
          const resolved = await (pending ?? result ?? share(initial()))
          if (!resolved) throw new RouteUnavailable()
          return resolved
        },
        recordFailure: remember,
        async next(error: unknown): Promise<Resolved | null> {
          if (signal?.aborted || bypass || !enabled || !bound) return null
          if (pending) return accountSwitchReason(error) ? pending : null
          const reason = remember(error)
          return reason ? share(select(selected, reason)) : null
        },
      }
    },
  }
}
