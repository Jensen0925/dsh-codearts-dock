// @ts-nocheck
/** Validated, atomic, serialized preferences for account and model settings. */
import { readFileSync } from 'node:fs'
import { mkdir, writeFile, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { CONFIG_DIR, configCandidates } from './paths.js'
import { isSupportedContext, MIN_CONTEXT_WINDOW, MAX_CONTEXT_WINDOW } from './context-budget.js'
import { normalizeEffort } from './reasoning.js'

export class InputError extends Error {}
export class StateConflictError extends InputError { readonly status = 409 }
// Serialize local saves, profile changes, migrations and account switches together.
const preferenceMutations = new WeakMap()
export function serializePreferences(settings, operation) {
  const result = (preferenceMutations.get(settings) ?? Promise.resolve()).then(operation)
  preferenceMutations.set(settings, result.catch(() => {}))
  return result
}
export const FEATURE_DEFAULTS = Object.freeze({ dailyCheckinEnabled: false, accountAutoSwitchEnabled: false, accountPoolIds: [] })
const plain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const fail = (message) => { throw new InputError(message) }
const safeId = (id) => typeof id === 'string' && id.length > 0 && id.length <= 200 && id === id.trim() && !['__proto__', 'constructor', 'prototype'].includes(id)
// Enterprise discovery supports 100 pages of 100 routes, plus builtin models.
const MAX_MODEL_SELECTIONS = 10_500
export type ModelSelection = {
  enabledModelIds: string[] | null
  modelOverrides: Record<string, { images?: boolean; allowOff?: boolean; defaultStrength?: string; context?: number }>
}
export function validateSelection(value): ModelSelection {
  if (!plain(value)) fail('模型配置格式不正确')
  const ids = value.enabledModelIds
  if (ids !== null && (!Array.isArray(ids) || !ids.length)) fail('至少启用一个模型；全部启用请使用 null')
  if (!plain(value.modelOverrides)) fail('模型覆盖配置格式不正确')
  if (ids?.length > MAX_MODEL_SELECTIONS || Object.keys(value.modelOverrides).length > MAX_MODEL_SELECTIONS) fail(`最多支持配置 ${MAX_MODEL_SELECTIONS} 个模型`)
  if (ids !== null && !ids.every(safeId)) fail('模型 ID 格式不正确')
  const modelOverrides = {}
  for (const [id, patch] of Object.entries(value.modelOverrides)) {
    if (!safeId(id) || !plain(patch)) fail('模型覆盖配置格式不正确')
    const entry = {}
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
  return { enabledModelIds: ids === null ? null : [...new Set(ids)], modelOverrides }
}
export function validatePreferences(input) {
  if (!plain(input)) fail('偏好设置格式不正确')
  const out = {}
  if ('composerChip' in input) {
    if (typeof input.composerChip !== 'boolean') fail('composerChip 必须为布尔值')
    out.composerChip = input.composerChip
  }
  // This is intentionally a new preference name. An older, retired
  // `autoCheckin` field remains ignored so old preferences cannot silently opt a
  // user into automatic claims after upgrading.
  if ('dailyCheckinEnabled' in input) {
    if (typeof input.dailyCheckinEnabled !== 'boolean') fail('dailyCheckinEnabled 必须为布尔值')
    out.dailyCheckinEnabled = input.dailyCheckinEnabled
  }
  // New keys: retired accountPoolEnabled/accountPoolMemberIds must never opt users in.
  if ('accountAutoSwitchEnabled' in input) {
    if (typeof input.accountAutoSwitchEnabled !== 'boolean') fail('accountAutoSwitchEnabled 必须为布尔值')
    out.accountAutoSwitchEnabled = input.accountAutoSwitchEnabled
  }
  if ('accountPoolIds' in input) {
    if (!Array.isArray(input.accountPoolIds) || input.accountPoolIds.length > 500 || !input.accountPoolIds.every(safeId)) fail('账号池选择格式不正确')
    out.accountPoolIds = [...new Set(input.accountPoolIds)]
  }
  // Ignore retired account selection, model pinning and preset fields so old
  // preferences remain readable without carrying those features forward.
  if ('refreshIntervalMs' in input) {
    if (!Number.isInteger(input.refreshIntervalMs) || input.refreshIntervalMs < 60000 || input.refreshIntervalMs > 86400000) fail('刷新间隔必须在 1 分钟到 24 小时之间')
    out.refreshIntervalMs = input.refreshIntervalMs
  }
  // A preference save can change either half of the selection independently.
  if ('enabledModelIds' in input || 'modelOverrides' in input) {
    const selection = validateSelection({
      enabledModelIds: 'enabledModelIds' in input ? input.enabledModelIds : null,
      modelOverrides: 'modelOverrides' in input ? input.modelOverrides : {},
    })
    if ('enabledModelIds' in input) out.enabledModelIds = selection.enabledModelIds
    if ('modelOverrides' in input) out.modelOverrides = selection.modelOverrides
  }
  return out
}
export const PREFERENCES_PATH = join(CONFIG_DIR, 'preferences.json')
export const normalizeRefreshInterval = (value) => Number.isInteger(value) && value >= 60000 && value <= 86400000 ? value : 300000

/** Drop obsolete context selections without discarding unrelated saved settings. */
export function normalizeSavedModelOverrides(overrides) {
  if (!plain(overrides)) return overrides
  return Object.fromEntries(Object.entries(overrides).map(([id, patch]) => {
    if (!plain(patch) || !('context' in patch) || patch.context === null || isSupportedContext(patch.context)) return [id, patch]
    const { context: _context, ...rest } = patch
    return [id, rest]
  }))
}

export function readPreferences() {
  // The one-time snapshot preserves old model choices without following future
  // account or scheduler changes in the original plugin.
  for (const path of configCandidates('preferences.json')) {
    try {
      const value = JSON.parse(readFileSync(path, 'utf8'))
      if (!plain(value)) return {}
      if ('modelOverrides' in value) value.modelOverrides = normalizeSavedModelOverrides(value.modelOverrides)
      if (plain(value.modelSelectionScopes)) {
        for (const selection of Object.values(value.modelSelectionScopes)) {
          if (plain(selection) && 'modelOverrides' in selection) selection.modelOverrides = normalizeSavedModelOverrides(selection.modelOverrides)
        }
      }
      return value
    } catch {
      // Absent or corrupt Dock preferences use defaults, never another plugin.
    }
  }
  return {}
}
let pending = Promise.resolve()
export function persistPreferences(patch, options = {}) {
  const write = pending.then(async () => {
    const assertCurrent = () => {
      options.signal?.throwIfAborted()
      if (options.isCurrent?.() === false) throw new StateConflictError('设置操作已过期，请重试')
    }
    assertCurrent()
    await mkdir(CONFIG_DIR, { recursive: true })
    const path = `${PREFERENCES_PATH}.${randomUUID()}.tmp`
    const next = { ...readPreferences(), ...patch }
    delete next.favoriteModelIds
    delete next.modelPresets
    delete next.accountPoolEnabled
    delete next.accountPoolMemberIds
    try {
      await writeFile(path, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
      assertCurrent()
      await rename(path, PREFERENCES_PATH)
    } finally {
      const { rm } = await import('node:fs/promises')
      await rm(path, { force: true }).catch(() => {})
    }
    return next
  })
  pending = write.catch(() => {})
  return write
}
export function portablePreferences(settings) {
  return validatePreferences({
    composerChip: settings.composerChip !== false,
    dailyCheckinEnabled: settings.dailyCheckinEnabled === true,
    accountAutoSwitchEnabled: settings.accountAutoSwitchEnabled === true,
    accountPoolIds: settings.accountPoolIds ?? [],
    enabledModelIds: settings.enabledModelIds ?? null, modelOverrides: normalizeSavedModelOverrides(settings.modelOverrides ?? {}),
    refreshIntervalMs: normalizeRefreshInterval(settings.refreshIntervalMs),
  })
}
