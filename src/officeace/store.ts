/** Independent OfficeAce accounts. No CodeArts migration, export or credential fallback. */
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CONFIG_DIR } from '../paths.js'
import { validateContextOverrides } from '../catalog.js'
import { MIN_CONTEXT_WINDOW, MAX_CONTEXT_WINDOW } from '../context-budget.js'
import { InputError, StateConflictError, validateSelection, type ModelSelection } from '../preferences.js'
import { normalizeEffort, reasoningLevels } from '../reasoning.js'
import { normalizeOfficeAceBaseUrl, validateOfficeAceApiKey } from './transport.js'
import { readGrant, type Grant } from './auth.js'

export const HOST_PROVIDER = 'officeace'
export const OFFICEACE = { id: 'officeace-dock', name: '果办 OfficeAce', channel: '果办' }
const FILE = join(CONFIG_DIR, 'officeace.json')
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
}

type Overrides = ModelSelection['modelOverrides']
export type Account = {
  id: string
  label: string
  updatedAt: number
  // Selection edits change the account revision without reloading the catalog.
  refreshedAt?: number
  models: Model[]
  enabledIds: string[] | null
  overrides?: Overrides
} & ({ kind: 'host' } | { kind: 'gateway'; baseUrl: string; apiKey: string } | { kind: 'native'; grant: Grant })

export type NativeAccount = Extract<Account, { kind: 'native' }>

export type State = { version: 1; activeId: string | null; accounts: Account[]; autoSwitch: boolean }
const empty = (): State => ({ version: 1, activeId: null, accounts: [], autoSwitch: false })
const validText = (value: unknown, max: number): value is string => typeof value === 'string'
  && value.trim().length > 0 && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value)
const validId = (id: unknown): id is string => validText(id, 256) && id.trim() === id
  && !['__proto__', 'constructor', 'prototype'].includes(id)
const tokens = (input: unknown) => Number.isSafeInteger(input) && Number(input) > 0 ? Number(input) : undefined
export const compatible = (model: Model) => model.context === null || model.context >= MIN_CONTEXT_WINDOW

export function accountLabel(input: unknown) {
  if (!validText(input, 64)) throw new InputError('果办账号名称须为 1 到 64 个字符')
  return input.trim()
}

/** Whitelist catalog metadata before it reaches the picker, status API or disk. */
export function modelsFrom(rows: readonly Record<string, any>[], key?: string, delegated = false): Model[] {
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
    const efforts = row.reasoning_efforts ?? row.strengths
    const strengths: string[] = Array.isArray(efforts)
      ? [...new Set(efforts.map(normalizeEffort).filter((level): level is string => !!level && !containsKey(level)))].slice(0, 16) : []
    const preferred = normalizeEffort(row.default_reasoning_effort ?? row.defaultStrength)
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
    })
    if (result.size > MAX_MODELS) throw new InputError('果办目录超过 2048 个模型，请缩小网关返回的范围')
  }
  if (!result.size) throw new InputError('未发现可用的果办模型，请检查授权和模型访问权限')
  return [...result.values()]
}

/** A submitted setting may narrow a declared capability, never introduce one. */
export function validateOverrides(account: Account, value: unknown): Overrides {
  const { modelOverrides } = validateSelection({ enabledModelIds: null, modelOverrides: value })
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
  return account.models.filter(model => compatible(model) && (!enabled || enabled.has(model.id)))
    .map(model => effectiveModel(model, modelOverride(account, model)))
}

export function findVisibleModel(account: Account | undefined, id: string) {
  if (!account || account.enabledIds && !account.enabledIds.includes(id)) return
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
  const overrides = validateSelection({ enabledModelIds: null, modelOverrides: raw.overrides ?? {} }).modelOverrides
  if (raw.kind === 'native' && raw.id !== HOST_PROVIDER) {
    return { ...fields, kind: 'native', grant: readGrant(raw.grant), models: modelsFrom(raw.models), overrides }
  }
  if (raw.kind !== 'gateway' || raw.id === HOST_PROVIDER) throw new Error('Unknown OfficeAce source')
  const apiKey = validateOfficeAceApiKey(raw.apiKey)
  return { ...fields, kind: 'gateway', baseUrl: normalizeOfficeAceBaseUrl(raw.baseUrl), apiKey, models: modelsFrom(raw.models, apiKey), overrides }
}

export class OfficeAceStore {
  #state = empty()
  #unreadable = false

  constructor() {
    try {
      if (statSync(FILE).size > LIMIT_BYTES) throw new Error('OfficeAce store too large')
      const raw = JSON.parse(readFileSync(FILE, 'utf8'))
      if (raw?.version !== 1 || !Array.isArray(raw.accounts) || typeof raw.autoSwitch !== 'boolean') throw new Error()
      const accounts: Account[] = raw.accounts.map(readAccount)
      const ids = new Set(accounts.map(account => account.id))
      if (ids.size !== accounts.length || (ids.size ? !ids.has(raw.activeId) : raw.activeId !== null)) throw new Error()
      this.#state = { version: 1, accounts, activeId: raw.activeId, autoSwitch: raw.autoSwitch }
    } catch (error: any) {
      if (error?.code !== 'ENOENT') this.#unreadable = true
    }
  }

  get state() {
    if (this.#unreadable) throw new InputError('果办配置 officeace.json 无法读取。请备份并检查文件后重载插件，原文件未修改')
    return this.#state
  }

  get active() { return this.#state.accounts.find(a => a.id === this.#state.activeId) }

  // Persist rotation without invalidating prepared calls bound to this account.
  // Account replacement or deletion invalidates its grant by reference.
  rotate(grant: Grant, previous: Grant['token'], token: Grant['token'], signal: AbortSignal) {
    const current = this.state
    const account = current.accounts.find(a => a.kind === 'native' && a.grant === grant)
    if (!account || account.kind !== 'native' || previous !== grant.token) throw new StateConflictError('果办授权已变化，请重试')
    signal.throwIfAborted()
    this.#write({ ...current, accounts: current.accounts.map(a => a === account ? { ...account, grant: { ...grant, token } } : a) })
    grant.token = token
  }

  // Network work happens before this small synchronous commit. An old discovery
  // must never restore an account removed or replaced while the request was out.
  commit(previous: State, patch: Partial<State>, signal: AbortSignal) {
    signal.throwIfAborted()
    if (this.state !== previous) throw new StateConflictError('果办配置已变化，请刷新后重试')
    const next = { ...previous, ...patch }
    this.#write(next)
    this.#state = next
  }

  #write(next: State) {
    const text = JSON.stringify(next)
    if (Buffer.byteLength(text) > LIMIT_BYTES) throw new InputError('果办配置过大，请减少账号或模型数量')
    const tmp = FILE + '.' + randomUUID() + '.tmp'
    try {
      mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 })
      writeFileSync(tmp, text, { flag: 'wx', mode: 0o600 })
      renameSync(tmp, FILE)
    } catch {
      try { rmSync(tmp, { force: true }) } catch {}
      throw new InputError('果办配置保存失败，请检查本地配置目录的写入权限')
    }
  }
}
