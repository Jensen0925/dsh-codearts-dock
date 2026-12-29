/** Validated, atomic, serialized preferences for account and model settings. */
import { readFileSync, renameSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { CONFIG_DIR, configCandidates, configFileRevision } from './paths.js'
import { isSupportedContext, MIN_CONTEXT_WINDOW, MAX_CONTEXT_WINDOW } from './context-budget.js'
import { MAX_MODEL_SELECTIONS, validModelId as codeArtsModelId } from './model-ids.js'
import { withLocalWriteLock } from './local-write-lock.js'
import { normalizeEffort } from './reasoning.js'
import { locateStore, rollbackAccountRouting } from './accounts.js'
import { MAX_POOL_MEMBERS, routingFor } from './account-routing.js'

import { InputError, StateConflictError } from './errors.js'
export { InputError, StateConflictError }
// Serialize local saves, profile changes, migrations and account switches together.
const preferenceMutations = new WeakMap<object, Promise<unknown>>()
export function serializePreferences(settings: object, operation: () => any): Promise<any> {
  const result = (preferenceMutations.get(settings) ?? Promise.resolve()).then(operation)
  preferenceMutations.set(settings, result.catch(() => {}))
  return result
}
export const FEATURE_DEFAULTS = Object.freeze({ dailyCheckinEnabled: false, accountAutoSwitchEnabled: false, accountPoolIds: [] })
const plain = (value: unknown): value is Record<string, any> => value !== null && typeof value === 'object' && !Array.isArray(value)
const fail = (message: string): never => { throw new InputError(message) }
const safeId = (id: unknown): id is string => typeof id === 'string' && id.length > 0 && id.length <= 200 && id === id.trim() && !['__proto__', 'constructor', 'prototype'].includes(id)
export type ModelSelection = {
  enabledModelIds: string[] | null
  modelOverrides: Record<string, { images?: boolean; allowOff?: boolean; defaultStrength?: string; context?: number }>
}
export function validateSelection(value: unknown, validModelId: (id: unknown) => boolean = codeArtsModelId): ModelSelection {
  if (!plain(value)) fail('模型配置格式不正确')
  const input = value as Record<string, any>
  const ids = input.enabledModelIds
  if (ids !== null && (!Array.isArray(ids) || !ids.length)) fail('至少启用一个模型；全部启用请使用 null')
  if (!plain(input.modelOverrides)) fail('模型覆盖配置格式不正确')
  if (ids?.length > MAX_MODEL_SELECTIONS || Object.keys(input.modelOverrides).length > MAX_MODEL_SELECTIONS) fail(`最多支持配置 ${MAX_MODEL_SELECTIONS} 个模型`)
  if (ids !== null && !ids.every(validModelId)) fail('模型 ID 格式不正确')
  const modelOverrides: ModelSelection['modelOverrides'] = {}
  for (const [id, rawPatch] of Object.entries(input.modelOverrides)) {
    const patch = rawPatch as Record<string, any>
    if (!validModelId(id) || !plain(patch)) fail('模型覆盖配置格式不正确')
    const entry: ModelSelection['modelOverrides'][string] = {}
    for (const key of ['images', 'allowOff']) {
      if (key in patch) {
        if (typeof patch[key] !== 'boolean') fail('模型开关必须为布尔值')
        entry[key] = patch[key]
      }
    }
    if ('defaultStrength' in patch) {
      const defaultStrength = normalizeEffort(patch.defaultStrength)
      if (defaultStrength === undefined) fail('推理强度不正确')
      entry.defaultStrength = defaultStrength
    }
    if ('context' in patch && patch.context !== null) {
      if (!isSupportedContext(patch.context)) fail(`上下文长度必须为 ${MIN_CONTEXT_WINDOW} 到 ${MAX_CONTEXT_WINDOW} 之间的整数（宿主默认压缩至少需要 128K）`)
      entry.context = patch.context
    }
    if (Object.keys(entry).length) modelOverrides[id] = entry
  }
  return { enabledModelIds: ids === null ? null : [...new Set(ids as string[])], modelOverrides }
}
export function validatePreferences(input: unknown): Record<string, any> {
  if (!plain(input)) fail('偏好设置格式不正确')
  const source = input as Record<string, any>
  const out: Record<string, any> = {}
  if ('composerChip' in source) {
    if (typeof source.composerChip !== 'boolean') fail('composerChip 必须为布尔值')
    out.composerChip = source.composerChip
  }
  // This is intentionally a new preference name. An older, retired
  // `autoCheckin` field remains ignored so old preferences cannot silently opt a
  // user into automatic claims after upgrading.
  if ('dailyCheckinEnabled' in source) {
    if (typeof source.dailyCheckinEnabled !== 'boolean') fail('dailyCheckinEnabled 必须为布尔值')
    out.dailyCheckinEnabled = source.dailyCheckinEnabled
  }
  // New keys: retired accountPoolEnabled/accountPoolMemberIds must never opt users in.
  if ('accountAutoSwitchEnabled' in source) {
    if (typeof source.accountAutoSwitchEnabled !== 'boolean') fail('accountAutoSwitchEnabled 必须为布尔值')
    out.accountAutoSwitchEnabled = source.accountAutoSwitchEnabled
  }
  if ('accountPoolIds' in source) {
    if (!Array.isArray(source.accountPoolIds) || source.accountPoolIds.length > MAX_POOL_MEMBERS || !source.accountPoolIds.every(safeId)) fail('账号池选择格式不正确')
    out.accountPoolIds = [...new Set(source.accountPoolIds)]
  }
  // Ignore retired account selection, model pinning and preset fields so old
  // preferences remain readable without carrying those features forward.
  if ('refreshIntervalMs' in source) {
    if (!Number.isInteger(source.refreshIntervalMs) || source.refreshIntervalMs < 60000 || source.refreshIntervalMs > 86400000) fail('刷新间隔必须在 1 分钟到 24 小时之间')
    out.refreshIntervalMs = source.refreshIntervalMs
  }
  // A preference save can change either half of the selection independently.
  if ('enabledModelIds' in source || 'modelOverrides' in source) {
    const selection = validateSelection({
      enabledModelIds: 'enabledModelIds' in source ? source.enabledModelIds : null,
      modelOverrides: 'modelOverrides' in source ? source.modelOverrides : {},
    })
    if ('enabledModelIds' in source) out.enabledModelIds = selection.enabledModelIds
    if ('modelOverrides' in source) out.modelOverrides = selection.modelOverrides
  }
  return out
}
export const PREFERENCES_PATH = join(CONFIG_DIR, 'preferences.json')
export const normalizeRefreshInterval = (value) => Number.isInteger(value) && value >= 60000 && value <= 86400000 ? value : 300000

/** Drop obsolete context selections without discarding unrelated saved settings. */
export function normalizeSavedModelOverrides(overrides: ModelSelection['modelOverrides']): ModelSelection['modelOverrides']
export function normalizeSavedModelOverrides(overrides: unknown): unknown
export function normalizeSavedModelOverrides(overrides: unknown): unknown {
  if (!plain(overrides)) return overrides
  return Object.fromEntries(Object.entries(overrides).map(([id, patch]) => {
    if (!plain(patch) || !('context' in patch) || patch.context === null || isSupportedContext(patch.context)) return [id, patch]
    const { context: _context, ...rest } = patch
    return [id, rest]
  }))
}

export function readPreferences(): Record<string, any> {
  const value = readPreferenceFile()
  const { store, error } = locateStore()
  // Compatibility projection only. Ordinary saves never copy routing back to this file.
  return !error && store.routing ? { ...value, ...routingFor(store, {}) } : value
}

function readPreferenceFile(strict = false): Record<string, any> {
  // The one-time snapshot preserves old model choices without following future
  // account or scheduler changes in the original plugin.
  for (const path of configCandidates('preferences.json')) {
    try {
      const value = JSON.parse(readFileSync(path, 'utf8'))
      if (!plain(value)) throw new SyntaxError('偏好文件格式无效')
      if (Array.isArray(value.enabledModelIds) && !value.enabledModelIds.length) value.enabledModelIds = null
      if ('modelOverrides' in value) value.modelOverrides = normalizeSavedModelOverrides(value.modelOverrides)
      if (plain(value.modelSelectionScopes)) {
        for (const selection of Object.values(value.modelSelectionScopes)) {
          if (plain(selection) && 'modelOverrides' in selection) selection.modelOverrides = normalizeSavedModelOverrides(selection.modelOverrides)
        }
      }
      return value
    } catch (error) {
      if (strict && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      // Absent or corrupt Dock preferences use defaults, never another plugin.
    }
  }
  return {}
}
let pending: Promise<unknown> = Promise.resolve()
export function persistPreferences(patch: unknown, options: {
  signal?: AbortSignal
  isCurrent?: () => boolean
  legacyRollback?: boolean
  prepare?: (current: Record<string, any>) => Record<string, any>
} = {}) {
  const write = pending.then(() => withLocalWriteLock(PREFERENCES_PATH, async () => {
    const assertCurrent = () => {
      options.signal?.throwIfAborted()
      if (options.isCurrent?.() === false) throw new StateConflictError('设置操作已过期，请重试')
    }
    assertCurrent()
    await mkdir(CONFIG_DIR, { recursive: true })
    const path = `${PREFERENCES_PATH}.${randomUUID()}.tmp`
    // The one-time import may itself create preferences.json.
    configCandidates('preferences.json')
    const revision = configFileRevision(PREFERENCES_PATH)
    const current = readPreferenceFile(true)
    const next = { ...current, ...(options.prepare?.(current) ?? patch as Record<string, any>) }
    if (!options.legacyRollback && ('accountPoolIds' in next || 'accountAutoSwitchEnabled' in next)) {
      const located = locateStore()
      if (located.status === 'valid' && located.store.routing) {
        delete next.accountPoolIds
        delete next.accountAutoSwitchEnabled
      }
    }
    delete next.favoriteModelIds
    delete next.modelPresets
    delete next.accountPoolEnabled
    delete next.accountPoolMemberIds
    try {
      await writeFile(path, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, flag: 'wx', flush: true })
      assertCurrent()
      if (configFileRevision(PREFERENCES_PATH) !== revision) throw new StateConflictError('偏好文件已在其他位置更改，请刷新后重试')
      renameSync(path, PREFERENCES_PATH)
    } finally {
      await rm(path, { force: true }).catch(() => {})
    }
    return next
  }, options.signal))
  pending = write.catch(() => {})
  return write
}
export function restoreLegacyAccountFiles() {
  return rollbackAccountRouting(async routing => {
    await persistPreferences(routing, { legacyRollback: true })
    const saved = readPreferenceFile(true)
    if (saved.accountAutoSwitchEnabled !== routing.accountAutoSwitchEnabled || JSON.stringify(saved.accountPoolIds) !== JSON.stringify(routing.accountPoolIds)) {
      throw new Error('旧版入池设置写入校验失败，保留当前账号文件。')
    }
  })
}

export function portablePreferences(settings: Record<string, any>, includeModels = true) {
  return validatePreferences({
    composerChip: settings.composerChip !== false,
    dailyCheckinEnabled: settings.dailyCheckinEnabled === true,
    accountAutoSwitchEnabled: settings.accountAutoSwitchEnabled === true,
    accountPoolIds: settings.accountPoolIds ?? [],
    ...(includeModels ? { enabledModelIds: settings.enabledModelIds ?? null,
      modelOverrides: normalizeSavedModelOverrides(settings.modelOverrides ?? {}) } : {}),
    refreshIntervalMs: normalizeRefreshInterval(settings.refreshIntervalMs),
  })
}
