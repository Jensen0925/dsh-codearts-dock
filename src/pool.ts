/** Opt-in account routing. Bind once per request; never change the saved current account. */
import { GatewayError } from './gateway.js'

export type AccountSwitchReason = 'insufficient' | 'rate_limited' | 'selection'
type Account = { id: string; ak: string; sk: string; label?: string; accountName?: string }
type Resolved = { key: { ak: string; sk: string; securityToken: string }; accountId?: string; source?: string; label?: string }
type Switch = { fromId: string | null; toId: string; reason: AccountSwitchReason; at: number }
type PoolDeps = {
  settings(): { accountAutoSwitchEnabled?: boolean; accountPoolIds?: string[] }
  store(): { activeId: string | null; accounts: Account[] }
  hasEnvironment(): boolean
  resolveDefault(): Promise<Resolved>
  resolveAccount(account: Account): Promise<Resolved>
  onSwitch?(change: Switch): void | Promise<void>
  now?: () => number
}

/** A bare 429/model overload/transport failure is not evidence to charge another account. */
export function accountSwitchReason(error: any): Exclude<AccountSwitchReason, 'selection'> | null {
  if (!error || error.name === 'AbortError' || error.name === 'TimeoutError') return null
  const status = Number(error.status ?? error.statusCode)
  if ([401, 403, 408].includes(status) || status >= 500) return null
  const scope = typeof error.scope === 'string' ? error.scope.toLowerCase() : ''
  if (['model', 'global', 'server', 'service', 'request'].includes(scope)) return null
  // The gateway normalizes a provider's account-level code to a generic Host
  // retry code. Keep both originals and check exclusions before any fallback.
  const codes = [error.code, error.providerCode, error.providerType]
    .filter((value): value is string => typeof value === 'string')
    .map(value => value.trim().toUpperCase().replace(/[ -]+/g, '_'))
  if (codes.some(code =>
    /^(?:CONTEXT_(?:WINDOW|LENGTH)|MAX_TOKENS|MODEL_(?:BUSY|OVERLOAD|RATE_LIMIT|QUOTA))/.test(code) ||
    /^(?:(?:AUTHENTICATION|PERMISSION|AUTHORIZATION)_|ACCESS_DENIED|FORBIDDEN|UNAUTHORIZED|INVALID_(?:API_KEY|CREDENTIALS))/.test(code) ||
    /^(?:NETWORK_|ECONNRESET|ETIMEDOUT|ABORTED|SERVER_ERROR|SERVICE_UNAVAILABLE|GATEWAY_TIMEOUT)/.test(code),
  )) return null
  const text = String(error.message ?? '')
  if (/context.{0,20}(?:length|window|limit)|max.?tokens|上下文.{0,12}(?:长度|窗口|限制|过长)|模型.{0,12}(?:拥堵|繁忙|限流|额度不足)|model.{0,16}(?:busy|overload|rate.limit|quota)/i.test(text)) return null
  if (status === 402 || codes.some(code => /^(?:INSUFFICIENT_?(?:BALANCE|CREDITS?)|(?:ACCOUNT|USER|TENANT)_?(?:QUOTA_?(?:EXCEEDED|EXHAUSTED)|CREDITS?_?EXHAUSTED))$/.test(code)) ||
    /余额不足|积分不足|额度不足|(?:账号|账户|用户|租户).{0,20}(?:额度|积分|余额).{0,10}(?:不足|耗尽|用尽)|\b(?:insufficient|exhausted)\s+(?:credits?|balance)\b|\b(?:account|user|tenant)\s+quota\s+(?:exceeded|exhausted)\b/i.test(text)) return 'insufficient'
  if (codes.some(code => /^(?:ACCOUNT|USER|TENANT)_?(?:RATE_?LIMIT(?:ED|_?EXCEEDED|_?ERROR)?|THROTTL(?:ED|ING)(?:_?ERROR)?)$/.test(code)) ||
    (['account', 'user', 'tenant'].includes(scope) && status === 429) ||
    /(?:账号|账户|用户|租户).{0,16}(?:限流|请求频率.{0,8}(?:过高|超限)|并发.{0,8}(?:超限|上限))|\b(?:account|user|tenant)(?:[- ]level)?\s+(?:rate[- ]limit(?:ed)?|throttl(?:ed|ing))\b/i.test(text)) return 'rate_limited'
  return null
}

export function createAccountPool(deps: PoolDeps) {
  const now = deps.now ?? Date.now
  const blocked = new Map<string, { until: number; reason: Exclude<AccountSwitchReason, 'selection'> }>()
  let lastSwitch: Switch | null = null
  return {
    get lastSwitch() { return lastSwitch && { ...lastSwitch } },
    /** Read-only routing information for new requests. Never expose credentials. */
    get cooldowns() {
      const at = now()
      return [...blocked].flatMap(([id, value]) => value.until > at ? [{ id, ...value }] : [])
    },
    clear(id?: string) { if (id) blocked.delete(id); else blocked.clear() },
    bind(signal?: AbortSignal) {
      // Copy settings and credentials before any asynchronous IAM exchange.
      const store = deps.store()
      const accounts = store.accounts.map(a => ({ ...a }))
      const active = accounts.find(a => a.id === store.activeId) ?? accounts[0]
      const settings = deps.settings()
      const environment = deps.hasEnvironment()
      const enabled = settings.accountAutoSwitchEnabled === true && !environment
      const members = new Set(settings.accountPoolIds ?? [])
      const selected = accounts.filter(a => members.has(a.id))
      const used = new Set<string>()
      let bound: Account | undefined
      const bypass = environment || (!enabled && !active)
      let result: Resolved | undefined
      let pending: Promise<Resolved> | undefined
      const available = (a: Account) => !used.has(a.id) && (blocked.get(a.id)?.until ?? 0) <= now()
      const remember = (error: any) => {
        // Cancellation is local to this request, not evidence against its account.
        if (signal?.aborted) return null
        const reason = accountSwitchReason(error)
        if (enabled && bound && reason) blocked.set(bound.id, { until: now() + 60_000, reason })
        return reason
      }
      const resolve = async (target: Account, reason?: AccountSwitchReason): Promise<Resolved> => {
        signal?.throwIfAborted()
        const resolved = await deps.resolveAccount(target)
        signal?.throwIfAborted()
        used.add(target.id)
        const fromId = bound?.id ?? active?.id ?? null
        bound = target
        result = { ...resolved, key: { ...resolved.key }, accountId: target.id }
        if (reason && fromId !== target.id) {
          const change = { fromId, toId: target.id, reason, at: now() }
          lastSwitch = change
          try { await deps.onSwitch?.(change) } catch { /* Routing must not depend on history. */ }
          signal?.throwIfAborted()
        }
        return result
      }
      const initial = async (): Promise<Resolved> => {
        if (bypass) {
          const resolved = await deps.resolveDefault()
          signal?.throwIfAborted()
          result = { ...resolved, key: { ...resolved.key } }
          return result
        }
        if (!enabled) return resolve(active!)
        if (!selected.length) throw new GatewayError('自动切换账号池尚未选择账号，请先勾选参与账号或关闭自动切换', { code: 'ACCOUNT_POOL_EMPTY' })
        const preferred = selected.find(a => a.id === active?.id)
        const first = preferred && available(preferred) ? preferred : selected.find(available)
        if (!first) throw new GatewayError('暂时没有可用的已入池账号，请检查余额或稍后重试', { code: 'ACCOUNT_POOL_UNAVAILABLE' })
        const reason = preferred ? blocked.get(preferred.id)?.reason : 'selection'
        return resolve(first, first.id !== active?.id ? reason ?? 'selection' : undefined)
      }
      // A binding owns one selection at a time, including during a switch.
      const share = (operation: Promise<Resolved>) => {
        pending = operation.finally(() => { pending = undefined })
        return pending
      }
      return {
        async resolve(): Promise<Resolved> {
          signal?.throwIfAborted()
          return pending ?? result ?? share(initial())
        },
        recordFailure: remember,
        async next(error: any): Promise<Resolved | null> {
          if (signal?.aborted || bypass || !enabled || !bound) return null
          if (pending) return accountSwitchReason(error) ? pending : null
          const reason = remember(error)
          if (!reason) return null
          const target = selected.find(available)
          return target ? share(resolve(target, reason)) : null
        },
      }
    },
  }
}
