/**
 * The live model catalog.
 *
 * The adapter, the settings page, and the diagnostics view all read the same
 * catalog, so it is one object with one refresh path. A refresh that fails
 * keeps the previous live catalog in service rather than replacing it with
 * the static fallback table, which would silently downgrade a working
 * session to models with no thinking metadata.
 */

import { readFileSync, writeFileSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'
import { discoverModels, FALLBACK_MODELS, diffModels, normalizeModelBudget } from './models.js'
import { errorMessage } from './errors.js'
import { validModelId, MAX_MODEL_SELECTIONS } from './model-ids.js'
import { InputError } from './preferences.js'
import { MIN_CONTEXT_WINDOW, MAX_CONTEXT_WINDOW } from './context-budget.js'
import { normalizeEffort, reasoningLevels } from './reasoning.js'

export type ModelInfo = {
  catalogSource?: 'enterprise' | 'builtin'
  declaredBudget?: boolean
  displayEnabled?: boolean
  id: string
  name: string
  context: number
  maxOutput: number
  ratio?: string
  supportsImages: boolean
  strengths: string[]
  defaultStrength?: string
  allowOff?: boolean
  description?: string
  time_slots?: Record<string, unknown>
  promotion?: unknown
  limitedTimeHalfPrice?: boolean
  promoCandidates?: import('./promo.js').ModelPromoCandidate[]
}

export type ModelOverride = { images?: boolean; allowOff?: boolean; defaultStrength?: string; context?: number }
type RefreshResult = { changed: boolean; source: string; error?: string; changes?: ReturnType<typeof diffModels>; stale?: boolean }

/** Only a positive token count provides a known upstream context ceiling. */
const contextLimit = (model) => Number.isSafeInteger(model?.context) && model.context > 0 ? model.context : undefined

/** Validate newly submitted selections against each known model's own limit. */
export function validateContextOverrides(catalog, overrides: Record<string, ModelOverride>) {
  const entries = Object.entries(overrides)
  // A full enterprise selection can contain thousands of context overrides.
  const models = entries.length > 1 && typeof catalog.models === 'function'
    ? new Map<string, ModelInfo>(catalog.models().map(model => [model.id, model])) : undefined
  for (const [id, override] of entries) {
    if (override.context === undefined) continue
    if (!Number.isSafeInteger(override.context) || override.context < MIN_CONTEXT_WINDOW || override.context > MAX_CONTEXT_WINDOW) {
      throw new InputError('上下文长度至少需要 128K，以满足宿主默认压缩预算')
    }
    const model = models ? models.get(id) : catalog.find(id)
    const limit = contextLimit(model)
    if (limit !== undefined && override.context > limit) throw new InputError(`${model.name}：上下文长度不能超过模型上限 ${limit}`)
  }
}

export class Catalog {
  log: (line: string) => void
  current: ModelInfo[]
  source: string
  lastError: string | undefined
  refreshedAt: number | undefined
  pending: Promise<RefreshResult> | null
  enabledIds: string[] | null
  overrides: Record<string, ModelOverride>
  listeners: Set<() => void>
  lastChanges: (ReturnType<typeof diffModels> & { at: number }) | null
  scope: string | null = null
  /** Keep the static roster out of the picker during initial account discovery. */
  deferFallback = false
  private generation = 0
  private disposed = false
  private request: { revision: string; controller: AbortController; valid: () => boolean } | null = null

  constructor(options: { log?: (line: string) => void } = {}) {
    this.log = options.log ?? (() => {})
    this.current = FALLBACK_MODELS
    this.source = 'fallback'
    this.lastError = undefined
    this.refreshedAt = undefined
    this.pending = null
    this.lastChanges = null
    this.enabledIds = null
    this.overrides = {}
    this.listeners = new Set()
  }

  /**
   * Load the last catalog persisted on disk, if any.
   *
   * A restart otherwise begins on the static fallback table and shows a stale
   * model list (or none) until the first refresh lands. Persisting the last good
   * catalog means the picker is correct the moment the plugin loads, and the
   * refresh only confirms it.
   *
   * @param {string} path file to read.
   * @returns {boolean} whether a usable catalog was loaded.
   */
  loadPersisted(path, scope: string | null = this.scope) {
    if (this.disposed || scope !== this.scope) return false
    try {
      const saved = JSON.parse(readFileSync(path, 'utf8'))
      // Unscoped legacy caches cannot establish another account's baseline.
      if (scope !== null && (saved.version !== 2 || saved.scope !== scope)) return false
      if (scope === null && saved.scope != null) return false
      if (saved.version !== undefined && ![1, 2].includes(saved.version)) return false
      if (saved.source !== undefined && !['gateway', 'cache'].includes(saved.source)) return false
      if (!Array.isArray(saved?.models)) return false
      const models = saved.models
      // Only accept a shape the rest of the plugin can actually use: a partial
      // file must not replace a working catalog with something unreadable.
      // A complete gateway roster can legitimately contain no enabled models.
      // Only an identified persisted document establishes that empty baseline.
      if (models.length === 0 && (saved.version === undefined || saved.source === undefined)) return false
      if (saved.version === 2 && typeof saved.scope !== 'string') return false
      if (models.length > MAX_MODEL_SELECTIONS || !models.every((model) => validModelId(model?.id)
        && typeof model.name === 'string' && model.name.trim() !== ''
        && (model.ratio == null || typeof model.ratio === 'string')
        && (model.description == null || typeof model.description === 'string')
        && (model.allowOff == null || typeof model.allowOff === 'boolean')
        && Number.isSafeInteger(model.maxOutput) && model.maxOutput > 0
        && typeof model.supportsImages === 'boolean'
        && Array.isArray(model.strengths) && model.strengths.every((value) => typeof value === 'string'))) return false
      if (new Set(models.map(model => model.id)).size !== models.length) return false
      // Cached entries lack provenance. An enterprise model sharing a builtin
      // ID must never inherit that builtin's much larger context.
      const normalized = models.map(({ busyLevel: _busyLevel, ...model }) => normalizeModelBudget(model))
      if (normalized.some((model) => model === undefined)) return false
      this.current = normalized as ModelInfo[]
      this.source = 'cache'
      this.refreshedAt = typeof saved.refreshedAt === 'number' ? saved.refreshedAt : undefined
      this.#notify()
      return true
    } catch {
      return false
    }
  }

  /**
   * Persist the current catalog.
   *
   * Best-effort: a read-only profile must not break a working session, so a
   * failure here is logged and dropped rather than thrown.
   *
   * @param {string} path file to write.
   */
  persist(path) {
    if (this.disposed || this.source === 'fallback') return
    const temporary = `${path}.${randomUUID()}.tmp`
    try {
      mkdirSync(dirname(path), { recursive: true })
      const models = this.current.map((entry) => {
        const { busyLevel: _busyLevel, ...model } = entry as ModelInfo & { busyLevel?: unknown }
        return model
      })
      writeFileSync(
        temporary,
        `${JSON.stringify({ version: this.scope === null ? 1 : 2, ...(this.scope === null ? {} : { scope: this.scope }), source: this.source, refreshedAt: this.refreshedAt, models }, null, 2)}\n`,
        { encoding: 'utf8', mode: 0o600 },
      )
      renameSync(temporary, path)
    } catch (error) {
      this.log(`模型清单落盘失败（不影响使用）：${errorMessage(error)}`)
    } finally {
      try { rmSync(temporary, { force: true }) } catch {}
    }
  }

  /** Switch identity before any network wait; old results lose commit rights. */
  activateScope(scope: string | null) {
    if (this.disposed || this.scope === scope) return false
    this.invalidate()
    this.scope = scope
    this.current = FALLBACK_MODELS
    this.source = 'fallback'
    this.refreshedAt = undefined
    this.lastError = undefined
    this.lastChanges = null
    this.enabledIds = null
    this.overrides = {}
    this.#notify()
    return true
  }

  invalidate() {
    this.generation++
    this.request?.controller.abort()
    this.request = null
    this.pending = null
  }

  dispose() {
    this.disposed = true
    this.invalidate()
    this.listeners.clear()
  }

  /** The catalog the rest of the plugin reads. */
  models() {
    return this.current
  }

  /**
   * Apply the user's selection and capability overrides.
   *
   * `enabledIds` null means "everything" — a user who never opened the card must
   * see the whole catalog, not an empty picker. A non-null list is authoritative:
   * it keeps models the upstream withdrew (the user is still running them) and
   * withholds ones the upstream added (so a new upstream model appears only once
   * the user ticks it).
   *
   * @param {object} selection the saved selection.
   * @param {string[]|null} [selection.enabledIds] ids to offer, or null for all.
   * @param {Record<string, {images?: boolean, allowOff?: boolean, defaultStrength?: string}>} [selection.overrides] per-model overrides.
   */
  configure(selection) {
    this.enabledIds = selection?.enabledIds ?? null
    this.overrides = selection?.overrides ?? {}
    this.#notify()
  }

  /** The models the rest of the plugin may offer, after the selection. */
  visible() {
    if (this.deferFallback && this.source === 'fallback') return []
    const models = this.current
    if (this.enabledIds === null) return models
    const wanted = new Set(this.enabledIds)
    return models.filter((model) => wanted.has(model.id))
  }

  /** Whether a model is enabled under the current selection. */
  isEnabled(id) {
    return this.enabledIds === null || this.enabledIds.includes(id)
  }

  /** One model after capability and context overrides have been applied. */
  effective(model) {
    if (!model) return model
    const override = this.overrides?.[model.id] ?? {}
    const requestedContext = override.context
    const hasContextOverride = typeof requestedContext === 'number' && Number.isInteger(requestedContext) && requestedContext >= MIN_CONTEXT_WINDOW && requestedContext <= MAX_CONTEXT_WINDOW
    const limit = contextLimit(model)
    const context = hasContextOverride
      ? (limit === undefined ? requestedContext : Math.min(requestedContext, limit))
      : model.context
    const normalized = normalizeModelBudget({ ...model, context })
    if (!normalized) return undefined
    const { strengths } = reasoningLevels({ strengths: model.strengths })
    const preferred = normalizeEffort(override.defaultStrength)
    return {
      ...normalized,
      strengths,
      supportsImages: typeof override.images === 'boolean' ? override.images : model.supportsImages,
      allowOff: typeof override.allowOff === 'boolean' ? override.allowOff : model.allowOff,
      // Only honour a level the model actually offers: a stale or hand-edited
      // preference must not become a request the upstream will reject.
      defaultStrength: preferred && strengths.includes(preferred) ? preferred : normalizeEffort(model.defaultStrength),
    }
  }

  /** Look up one model by id. */
  find(id) {
    return this.current.find((model) => model.id === id)
  }

  /**
   * Resolve whatever a caller named into the gateway's model id.
   *
   * The selector displays `name · ratio` (for example `GLM-5.2 · 0.7x`), and a
   * surface can hand that display string back as the model. The gateway does
   * NOT recognise it: it answers HTTP 200 with an empty body and no error,
   * which the Host can only report as "returned a completed response with no
   * content". Verified against the live gateway.
   *
   * Falls back through id → display string → name → id/name with the ` · ratio`
   * tail stripped, and finally returns the input unchanged so a genuinely
   * unknown id still reaches the gateway rather than being silently dropped.
   *
   * @param {string} value the model as named by a caller.
   * @returns {string} the id to put on the wire.
   */
  resolveId(value) {
    const raw = String(value ?? '').trim()
    if (raw === '') return raw
    const display = (model) => (model.ratio ? `${model.name} · ${model.ratio}` : model.name)
    // Case-sensitive route IDs win. Compatibility aliases may ignore case only
    // when they identify one route; an ambiguous alias must reach the gateway
    // unchanged rather than silently selecting another deployment.
    const match = (query: string, select: (model: ModelInfo) => string): string | null | undefined => {
      const exact = this.current.filter(model => select(model) === query)
      if (exact.length) return exact.length === 1 ? exact[0].id : null
      const folded = this.current.filter(model => select(model).toLowerCase() === query.toLowerCase())
      return folded.length === 1 ? folded[0].id : folded.length > 1 ? null : undefined
    }
    for (const select of [(model: ModelInfo) => model.id, display, (model: ModelInfo) => model.name]) {
      const id = match(raw, select)
      if (id !== undefined) return id ?? raw
    }

    const separator = raw.lastIndexOf('·')
    const stripped = separator < 0 ? raw : raw.slice(0, separator).trim()
    if (stripped !== '' && stripped !== raw) {
      for (const select of [(model: ModelInfo) => model.id, (model: ModelInfo) => model.name]) {
        const id = match(stripped, select)
        if (id !== undefined) return id ?? raw
      }
    }

    // Unknown: pass it through so the gateway's own answer reaches the user.
    return raw
  }

  /**
   * Re-read the catalog from the gateway.
   *
   * Concurrent callers share one refresh: the settings page and the adapter
   * can ask at the same time without doubling the requests.
   *
   * @param {import('./gateway.js').MadaoClient} client an authenticated client.
   * @returns {Promise<{changed: boolean, source: string, error?: string}>} the outcome.
   */
  async refresh(client, options: { scope?: string; revision?: string; signal?: AbortSignal; isCurrent?: () => boolean } = {}): Promise<RefreshResult> {
    if (this.disposed || options.signal?.aborted || options.isCurrent?.() === false) return { changed: false, source: this.source, stale: true }
    if (options.scope !== undefined) this.activateScope(options.scope)
    const revision = options.revision ?? ''
    if (this.pending && this.request?.revision === revision && this.request.valid()) return this.pending
    this.invalidate()
    const generation = this.generation
    const controller = new AbortController()
    const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal
    const valid = () => !this.disposed && !signal.aborted && generation === this.generation && options.isCurrent?.() !== false
    this.request = { revision, controller, valid }
    const pending = this.#refresh(client, { signal, valid }).finally(() => {
      if (this.pending === pending) { this.pending = null; this.request = null }
    })
    this.pending = pending
    return pending
  }

  async #refresh(client, { signal, valid }) {
    const before = this.current
    const hadBaseline = this.source === 'gateway' || this.source === 'cache'
    let changes
    const result = await discoverModels(client, { signal })
    if (!valid()) return { changed: false, source: this.source, stale: true }

    if (result.error) {
      this.lastError = result.error
      this.log(`模型清单刷新失败：${result.error}`)
    } else {
      this.lastError = undefined
    }

    // A fallback result never replaces a live catalog: the static table is a
    // first-start courtesy, not a downgrade path.
    if (result.source === 'gateway') {
      const known = result.capabilitiesComplete === false ? new Map(before.map(item => [item.id, item])) : undefined
      this.current = result.models.map(model => {
        if (!known || (result.invalidVariants && !result.invalidVariants.has(model.id))) return model
        const previous = known.get(model.id)
        return previous ? { ...model, strengths: previous.strengths, defaultStrength: previous.defaultStrength, allowOff: previous.allowOff } : model
      })
      if (hadBaseline) {
        changes = diffModels(before, this.current)
        if (changes.hasChanges) this.lastChanges = { ...changes, at: Date.now() }
      }
      this.source = 'gateway'
      this.refreshedAt = Date.now()
    } else if (!hadBaseline) {
      this.current = result.models
      this.source = 'fallback'
    }

    const changed = !sameCatalog(before, this.current)
    if (changed) this.#notify()
    return { changed, source: this.source, error: this.lastError, ...(changes ? { changes } : {}) }
  }

  /** Subscribe to catalog changes; returns the disposer. */
  onChange(listener) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  #notify() {
    for (const listener of this.listeners) {
      try {
        listener()
      } catch (error) {
        this.log(`目录变更监听器抛错：${errorMessage(error)}`)
      }
    }
  }
}

/** Compare metadata used by the Host, settings page, and persisted catalog. */
function sameCatalog(a, b) {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const left = a[i]
    const right = b[i]
    if (left.id !== right.id || left.name !== right.name || left.catalogSource !== right.catalogSource || left.declaredBudget !== right.declaredBudget) return false
    if (left.ratio !== right.ratio || left.context !== right.context || left.maxOutput !== right.maxOutput) return false
    if (left.supportsImages !== right.supportsImages || left.displayEnabled !== right.displayEnabled) return false
    if (left.defaultStrength !== right.defaultStrength || left.allowOff !== right.allowOff) return false
    if (left.description !== right.description) return false
    if (JSON.stringify(left.time_slots) !== JSON.stringify(right.time_slots)) return false
    if (JSON.stringify(left.promotion) !== JSON.stringify(right.promotion)) return false
    if (left.limitedTimeHalfPrice !== right.limitedTimeHalfPrice) return false
    if (JSON.stringify(left.promoCandidates ?? []) !== JSON.stringify(right.promoCandidates ?? [])) return false
    if (JSON.stringify(left.strengths) !== JSON.stringify(right.strengths)) return false
  }
  return true
}
