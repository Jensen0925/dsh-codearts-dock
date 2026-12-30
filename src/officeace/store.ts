/** Independent OfficeAce accounts. No CodeArts migration, export or credential fallback. */
import { randomUUID } from 'node:crypto'
import { closeSync, copyFileSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { CONFIG_DIR } from '../paths.js'
import { beijingDayKey } from '../checkin-time.js'
import { tryReserveLocalTask, withLocalWriteLock } from '../local-write-lock.js'
import { validateContextOverrides } from '../catalog.js'
import { MIN_CONTEXT_WINDOW, MAX_CONTEXT_WINDOW } from '../context-budget.js'
import { InputError, StateConflictError, validateSelection, type ModelSelection } from '../preferences.js'
import { normalizeEffort, reasoningLevels } from '../reasoning.js'
import { normalizeOfficeAceBaseUrl, validateOfficeAceApiKey } from './transport.js'
import { readGrant, type Grant } from './auth.js'
import { disabledVersion } from './contract.js'
import { declaredReasoning, nativeReasoning, type ReasoningSource } from './reasoning.js'

export const HOST_PROVIDER = 'officeace'
export const OFFICEACE = { id: 'officeace-dock', name: '果办 OfficeAce', channel: '果办' }
const FILE = join(CONFIG_DIR, 'officeace.json')
const BACKUP = FILE + '.bak'
const LIMIT_BYTES = 8 * 1024 * 1024
const MAX_MODELS = 2048

export type Model = {
  id: string
  name: string
  context: number | null
  maxOutput?: number
  ratio?: string
  supportsImages: boolean
  strengths: string[]
  defaultStrength?: string
  allowOff: boolean
  reasoningSource?: ReasoningSource
}

type Overrides = ModelSelection['modelOverrides']
export type ModelAvailability = {
  status: 'available' | 'unavailable' | 'unknown'
  reason?: 'not_found' | 'access_denied' | 'model_disabled' | 'transient'
  checkedAt: number
}
export type Account = {
  id: string
  label: string
  updatedAt: number
  // Selection edits change the account revision without reloading the catalog.
  refreshedAt?: number
  models: Model[]
  enabledIds: string[] | null
  overrides?: Overrides
} & ({ kind: 'host' } | { kind: 'gateway'; baseUrl: string; apiKey: string } | {
  kind: 'native'; grant: Grant; claimedAt?: number; availability?: Record<string, ModelAvailability>
})

export type NativeAccount = Extract<Account, { kind: 'native' }>

/** Pruning another model does not change the account's authorization or edits. */
export function sameNativeRevision(current: Account | undefined, previous: Account): current is NativeAccount {
  return current?.kind === 'native' && previous.kind === 'native' && current.id === previous.id
    && current.updatedAt === previous.updatedAt && current.grant === previous.grant
}

export type State = { version: 1; revision: number; activeId: string | null; accounts: Account[]; autoSwitch: boolean }
const empty = (): State => ({ version: 1, revision: 0, activeId: null, accounts: [], autoSwitch: false })
const validText = (value: unknown, max: number): value is string => typeof value === 'string'
  && value.trim().length > 0 && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value)
const validId = (id: unknown): id is string => validText(id, 256) && id.trim() === id
  && !['__proto__', 'constructor', 'prototype'].includes(id)

/** The invariants every persisted or in-memory OfficeAce state must satisfy. */
export function validState(state: State): boolean {
  if (!Number.isSafeInteger(state.revision) || state.revision < 0) return false
  const ids = new Set<string>()
  for (const account of state.accounts) {
    if (ids.has(account.id) || !Number.isSafeInteger(account.updatedAt)) return false
    ids.add(account.id)
    if (account.kind === 'native' && account.claimedAt !== undefined
      && (!Number.isSafeInteger(account.claimedAt) || account.claimedAt <= 0)) return false
  }
  return state.activeId === null ? state.accounts.length === 0 : ids.has(state.activeId)
}

function tokens(input: unknown) {
  if (typeof input === 'string' && /^\d+$/.test(input.trim())) input = Number(input)
  return Number.isSafeInteger(input) && Number(input) > 0 ? Number(input) : undefined
}
export const compatible = (model: Model) => model.context === null || model.context >= MIN_CONTEXT_WINDOW

export const modelAvailable = (account: Account, id: string) =>
  account.kind !== 'native' || account.availability?.[id]?.status === 'available'

/** Availability is local evidence, never catalog metadata. Drop malformed or
 * withdrawn entries without making an otherwise valid account unreadable. */
export function readAvailability(value: unknown, models: readonly Model[]) {
  const result: Record<string, ModelAvailability> = Object.create(null)
  if (!value || typeof value !== 'object' || Array.isArray(value)) return result
  const now = Date.now()
  for (const { id } of models) {
    if (!Object.hasOwn(value, id)) continue
    const entry = (value as Record<string, any>)[id]
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)
      || !Number.isSafeInteger(entry.checkedAt) || entry.checkedAt <= 0 || entry.checkedAt > now) continue
    const { status, reason, checkedAt } = entry
    if (status === 'available' && reason === undefined
      || status === 'unavailable' && ['not_found', 'access_denied', 'model_disabled'].includes(reason)
      || status === 'unknown' && (reason === undefined || reason === 'transient')) {
      result[id] = { status, ...(reason ? { reason } : {}), checkedAt }
    }
  }
  return result
}

export function accountLabel(input: unknown) {
  if (!validText(input, 64)) throw new InputError('果办账号名称须为 1 到 64 个字符')
  return input.trim()
}

/** An explicit withdrawal of every version is authoritative on refresh.
 * An empty or malformed response must still preserve the last good catalog. */
export function nativeModelsFrom(rows: readonly Record<string, unknown>[], refreshing = false): Model[] {
  const available = rows.filter(row => !disabledVersion(row))
  if (refreshing && !available.length && rows.length && rows.every(row => validId(row.id))) return []
  return parseModels(available, { native: 'catalog' })
}

/** Whitelist catalog metadata before it reaches the picker, status API or disk. */
export function modelsFrom(rows: readonly Record<string, any>[], key?: string, delegated = false): Model[] {
  return parseModels(rows, { key, delegated })
}

function parseModels(rows: readonly Record<string, any>[], {
  key, delegated = false, native,
}: { key?: string; delegated?: boolean; native?: 'catalog' | 'saved' }): Model[] {
  const result = new Map<string, Model>()
  const containsKey = (value: string) => key && (key.length >= 6 ? value.includes(key) : value === key)
  for (const row of rows) {
    const id = row?.id
    if (!validId(id) || result.has(id) || row.enabled === false || row.enable === false) continue
    if (containsKey(id)) continue
    const name = row.name ?? row.display_name
    const window = tokens(row.context_window ?? row.context_length ?? row.contextWindow ?? row.context?.contextWindow ?? row.context)
    const output = tokens(row.max_output_tokens ?? row.max_tokens ?? row.maxOutput ?? row.defaultMaxTokens)
    const modalities = row.input_modalities ?? row.inputModalities
    const reasoning: ReturnType<typeof nativeReasoning> = native ? nativeReasoning(row, native === 'saved') : declaredReasoning(row)
    const efforts = reasoning.efforts
    const strengths: string[] = Array.isArray(efforts)
      ? [...new Set(efforts.map(normalizeEffort).filter((level): level is string => !!level && !containsKey(level)))].slice(0, 16) : []
    const preferred = normalizeEffort(reasoning.preferred)
    // Only accept explicitly labelled multipliers. Raw prices, model names
    // and CodeArts prices cannot establish a cost for an OfficeAce model.
    const display = row.credit?.[0]?.ratio_display ?? row.ratio_display ?? row.ratio
    const ratio = typeof display === 'string' && !containsKey(display)
      ? /^(\d{1,6}(?:\.\d{1,8})?)\s*[x×]$/i.exec(display.trim())?.[1] : undefined
    result.set(id, {
      id, name: validText(name, 256) && !containsKey(name) ? name.trim() : id,
      context: window ? delegated ? window : Math.min(window, MAX_CONTEXT_WINDOW) : null,
      maxOutput: output ? delegated ? output : Math.min(output, 32768) : undefined,
      ...(ratio && !containsKey(ratio) ? { ratio: ratio + 'x' } : {}),
      supportsImages: row.supports_images === true || row.supportsImages === true || (Array.isArray(modalities) && modalities.includes('image')),
      strengths, defaultStrength: preferred && strengths.includes(preferred) ? preferred : undefined,
      allowOff: strengths.includes('off'),
      ...(reasoning.source ? { reasoningSource: reasoning.source } : {}),
    })
    if (result.size > MAX_MODELS) throw new InputError('果办目录超过 2048 个模型，请缩小网关返回的范围')
  }
  if (!result.size) throw new InputError('未发现可用的果办模型，请检查授权和模型访问权限')
  return [...result.values()]
}

/** A submitted setting may narrow a declared capability, never introduce one. */
export function validateOverrides(account: Account, value: unknown): Overrides {
  const { modelOverrides } = validateSelection({ enabledModelIds: null, modelOverrides: value }, validId)
  if (account.kind === 'host' && Object.keys(modelOverrides).length) {
    throw new InputError('请在原 Harness 果办提供方中调整模型能力')
  }
  const models = new Map(account.models.map(model => [model.id, model]))
  validateContextOverrides({ find: id => models.get(id) }, modelOverrides)
  for (const [id, patch] of Object.entries(modelOverrides)) {
    const model = models.get(id)
    if (!model || !compatible(model)) throw new InputError('只能配置当前目录中兼容的果办模型')
    if (patch.context !== undefined && model.context === null) throw new InputError('果办未声明该模型的上下文上限')
    if (patch.images && !model.supportsImages) throw new InputError('果办未声明该模型支持图片')
    if (patch.allowOff && !model.allowOff) throw new InputError('该模型不支持关闭思考')
    if (patch.defaultStrength && !model.strengths.includes(patch.defaultStrength)) throw new InputError('该模型不支持所选思考档位')
    if (patch.allowOff === false && patch.defaultStrength === 'off') delete patch.defaultStrength
  }
  return modelOverrides
}

/** Keep the original preference across refreshes, but expose only settings
 * still valid for the current declaration, including a reduced context limit. */
export function modelOverride(account: Account, model: Model): Overrides[string] | null {
  if (account.kind === 'host' || !account.overrides || !Object.hasOwn(account.overrides, model.id) || !compatible(model)) return null
  const patch = { ...account.overrides[model.id] }
  if (model.context === null) delete patch.context
  else if (patch.context !== undefined) patch.context = Math.min(patch.context, model.context)
  if (!model.supportsImages) delete patch.images
  if (!model.allowOff) delete patch.allowOff
  if (patch.defaultStrength && (!model.strengths.includes(patch.defaultStrength)
    || patch.defaultStrength === 'off' && patch.allowOff === false)) delete patch.defaultStrength
  return Object.keys(patch).length ? patch : null
}

export function effectiveModel(model: Model, patch?: Overrides[string] | null): Model {
  const allowOff = model.allowOff && patch?.allowOff !== false
  return {
    ...model,
    context: patch?.context ?? model.context,
    supportsImages: model.supportsImages && patch?.images !== false,
    allowOff,
    ...reasoningLevels({ strengths: model.strengths, defaultStrength: patch?.defaultStrength ?? model.defaultStrength, allowOff }),
  }
}

export function visibleModels(account?: Account) {
  if (!account) return []
  const enabled = account.enabledIds && new Set(account.enabledIds)
  return account.models.filter(model => compatible(model) && modelAvailable(account, model.id) && (!enabled || enabled.has(model.id)))
    .map(model => effectiveModel(model, modelOverride(account, model)))
}

export function findVisibleModel(account: Account | undefined, id: string) {
  if (!account || !modelAvailable(account, id) || account.enabledIds && !account.enabledIds.includes(id)) return
  const model = account.models.find(row => row.id === id)
  if (model && compatible(model)) return effectiveModel(model, modelOverride(account, model))
}

function readAccount(raw: any): Account {
  if (!validId(raw?.id) || !Array.isArray(raw.models) || !Number.isSafeInteger(raw.updatedAt)
    || raw.enabledIds !== null && (!Array.isArray(raw.enabledIds) || !raw.enabledIds.every(validId))) {
    throw new Error('Invalid OfficeAce account')
  }
  const fields = {
    id: raw.id, label: accountLabel(raw.label), enabledIds: raw.enabledIds, updatedAt: raw.updatedAt,
    refreshedAt: Number.isSafeInteger(raw.refreshedAt) ? raw.refreshedAt : raw.updatedAt,
  }
  if (raw.kind === 'host' && raw.id === HOST_PROVIDER) {
    return { ...fields, kind: 'host', models: modelsFrom(raw.models, undefined, true) }
  }
  const overrides = validateSelection({ enabledModelIds: null, modelOverrides: raw.overrides ?? {} }, validId).modelOverrides
  if (raw.kind === 'native' && raw.id !== HOST_PROVIDER) {
    const claimedAt = Number.isSafeInteger(raw.claimedAt) && raw.claimedAt > 0 && raw.claimedAt <= Date.now() ? raw.claimedAt : undefined
    const models = raw.models.length ? parseModels(raw.models, { native: 'saved' }) : []
    return { ...fields, kind: 'native', grant: readGrant(raw.grant), claimedAt, models, overrides,
      availability: readAvailability(raw.availability, models) }
  }
  if (raw.kind !== 'gateway' || raw.id === HOST_PROVIDER) throw new Error('Unknown OfficeAce source')
  const apiKey = validateOfficeAceApiKey(raw.apiKey)
  return { ...fields, kind: 'gateway', baseUrl: normalizeOfficeAceBaseUrl(raw.baseUrl), apiKey, models: modelsFrom(raw.models, apiKey), overrides }
}

// Atomic saves replace the inode. Include the modification time and size to
// also detect an external editor changing the same file in place.
function fileSignature(path: string) {
  const stat = statSync(path, { bigint: true, throwIfNoEntry: false })
  return stat && { size: stat.size, id: [stat.dev, stat.ino, stat.mtimeNs, stat.size].join(':') }
}

export class OfficeAceStore {
  #state = empty()
  #unreadable = false
  #fileSignature?: string
  #needsClaimMigration = false

  constructor() {
    try {
      const signature = fileSignature(FILE)
      if (!signature) return
      this.#fileSignature = signature.id
      if (signature.size > LIMIT_BYTES) throw new Error('OfficeAce store too large')
      const raw = JSON.parse(readFileSync(FILE, 'utf8'))
      if (raw?.version !== 1 || !Array.isArray(raw.accounts) || typeof raw.autoSwitch !== 'boolean') throw new Error()
      const accounts: Account[] = raw.accounts.map(readAccount)
      // Only pre-revision files lack per-account check-in ownership.
      const legacy = !Object.hasOwn(raw, 'revision')
      const state: State = { version: 1, revision: legacy ? 0 : raw.revision, accounts, activeId: raw.activeId, autoSwitch: raw.autoSwitch }
      if (!validState(state)) throw new Error()
      this.#state = state
      this.#needsClaimMigration = legacy
    } catch (error: any) {
      if (error?.code !== 'ENOENT') this.#unreadable = true
    }
  }

  get state() {
    if (this.#unreadable) throw new InputError('果办配置 officeace.json 无法读取，原文件未修改。请先备份并修复文件，再到果办诊断页刷新状态')
    return this.#state
  }

  get active() { return this.#state.accounts.find(a => a.id === this.#state.activeId) }
  get revision() { return this.#state.revision }
  get needsClaimMigration() { return this.#needsClaimMigration }

  /** Prepared calls and writes are bound to a snapshot. Never silently move a
   * request to a different account when another instance replaces the file. */
  isCurrent() {
    if (this.#unreadable) return false
    try { return fileSignature(FILE)?.id === this.#fileSignature }
    catch { return false }
  }

  #latest() {
    return this.isCurrent() ? this : new OfficeAceStore()
  }

  /** Only explicit status reads adopt an external snapshot. Replacing the
   * account objects also invalidates preparations using the previous document. */
  reload() {
    const latest = this.#latest()
    if (latest === this || (latest.#unreadable && this.#unreadable)) return false
    this.#state = latest.#state
    this.#unreadable = latest.#unreadable
    this.#fileSignature = latest.#fileSignature
    this.#needsClaimMigration = latest.#needsClaimMigration
    return true
  }

  /** Other instances may already have confirmed today's reward or replaced the grant. */
  checkClaimOwner(account: NativeAccount, day: string) {
    const latest = this.#latest()
    const active = latest.active
    if (!sameNativeRevision(this.active, account) || day !== beijingDayKey() || active?.kind !== 'native' ||
        active.id !== account.id || active.grant.subject !== account.grant.subject) {
      throw new StateConflictError('果办账号或签到日期已变化，请重新查询积分')
    }
    if (active.claimedAt && beijingDayKey(new Date(active.claimedAt)) === day) {
      account.claimedAt = active.claimedAt
      return active.claimedAt
    }
    if (latest !== this) throw new StateConflictError('果办配置已变化，请刷新后重试')
  }

  restoreClaim(account: NativeAccount, at: number) {
    if (!this.#needsClaimMigration || !this.state.accounts.includes(account)) return
    account.claimedAt = at
    this.#write(this.state)
  }

  // Only merge the receipt, never a stale grant, selection or active account.
  // An external switch can finish while the reward is in flight.
  async recordClaim(account: NativeAccount, at: number, signal: AbortSignal): Promise<{ conflict: boolean; claimedAt?: number }> {
    const saved = this.state.accounts.find(a => a.id === account.id)
    if (saved?.kind !== 'native' || saved.grant.subject !== account.grant.subject) return { conflict: true }
    saved.claimedAt = at
    try {
      return await withLocalWriteLock(FILE, async () => {
        const latest = this.#latest()
        const target = latest.state.accounts.find(a => a.id === account.id)
        if (target?.kind !== 'native' || target.grant.subject !== account.grant.subject) return { conflict: true }
        target.claimedAt = Math.max(target.claimedAt ?? 0, at)
        latest.#writeLocked(latest.state)
        return { conflict: target !== latest.active, claimedAt: target.claimedAt }
      }, signal)
    } catch {
      // Preserve the remote acknowledgement in memory if local I/O fails.
      return { conflict: saved !== this.active, claimedAt: at }
    }
  }

  // Persist rotation without invalidating prepared calls bound to this account.
  // A credential rotation is not a configuration change: keep State.revision
  // so the request that triggered the refresh still matches its snapshot.
  // Compare the original account ID and grant even after an external reload.
  async rotate(id: string, grant: Grant, previous: Grant['token'], token: Grant['token'], signal: AbortSignal) {
    await withLocalWriteLock(FILE, async () => {
      signal.throwIfAborted()
      const latest = this.#latest()
      const target = latest.state.accounts.find(a => a.id === id)
      // A concurrent rename, switch or receipt must not lose an already
      // completed rotation. Only patch the exact grant that was renewed.
      if (target?.kind !== 'native' || previous !== grant.token || !isDeepStrictEqual(target.grant, grant)) {
        throw new StateConflictError('果办授权已变化，请刷新后重试')
      }
      const accounts = latest.state.accounts.map(row => row === target ? { ...target, grant: { ...grant, token } } : row)
      latest.#writeLocked({ ...latest.state, accounts })
      target.grant.token = token
      if (latest !== this || target.grant !== grant) throw new StateConflictError('果办配置已变化，请刷新后重试')
    }, signal)
  }

  // Network work happens before this small synchronous commit. An old discovery
  // must never restore an account removed or replaced while the request was out.
  commit(previous: State, patch: Partial<State>, signal: AbortSignal) {
    signal.throwIfAborted()
    if (this.state !== previous || this.state.revision !== previous.revision) throw new StateConflictError('果办配置已变化，请刷新后重试')
    const next = { ...previous, ...patch, revision: previous.revision + 1 }
    this.#write(next)
    this.#state = next
  }

  #write(next: State) {
    const release = tryReserveLocalTask(FILE)
    if (!release) throw new StateConflictError('其他实例正在保存果办配置，请稍后重试')
    try { this.#writeLocked(next) } finally { release() }
  }

  #writeLocked(next: State) {
    if (!validState(next)) throw new InputError('果办配置状态无效，已拒绝写入')
    const text = JSON.stringify(next)
    if (Buffer.byteLength(text) > LIMIT_BYTES) throw new InputError('果办配置过大，请减少账号或模型数量')
    const tmp = FILE + '.' + randomUUID() + '.tmp'
    try {
      mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 })
      // Do not publish the replacement if flushing its contents failed.
      writeFileSync(tmp, text, { flag: 'wx', mode: 0o600, flush: true })
      const signature = fileSignature(tmp)
      if (!signature || fileSignature(FILE)?.id !== this.#fileSignature) {
        throw new StateConflictError('果办配置文件已在其他位置更改，请刷新后重试')
      }
      const retained = new Set(next.accounts.map(account => account.id))
      if (this.#state.accounts.some(account => !retained.has(account.id))) {
        // An account removal also applies to the managed backup. Fail the
        // removal before publishing the new state if cleanup is impossible.
        if (retained.size) copyFileSync(tmp, BACKUP)
        else rmSync(BACKUP, { force: true })
      } else if (this.#fileSignature) {
        try { copyFileSync(FILE, BACKUP) } catch { /* Ordinary backups are best effort. */ }
      }
      renameSync(tmp, FILE)
      try { const fd = openSync(CONFIG_DIR, 'r'); try { fsyncSync(fd) } finally { closeSync(fd) } } catch { /* Windows cannot fsync a directory. */ }
      this.#fileSignature = signature.id
      this.#needsClaimMigration = false
    } catch (error) {
      try { rmSync(tmp, { force: true }) } catch {}
      if (error instanceof InputError) throw error
      throw new InputError('果办配置保存失败，请检查本地配置目录的写入权限')
    }
  }
}
