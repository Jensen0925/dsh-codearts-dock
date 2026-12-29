/** Parse and resolve promotional badges supplied with the upstream catalog. */

export type PromoSource = 'promotion' | 'tier' | 'description' | 'time_slot' | 'compatibility'
type PromoTone = 'success' | 'info' | 'warning' | 'neutral'

export interface PromoDailyWindow {
  start: string
  end: string
}

export interface ModelPromoCandidate {
  id?: string
  source: PromoSource
  modelIds: string[]
  priority: number
  enabled: boolean
  label: string
  labelEn?: string
  shortLabel: string
  shortLabelEn?: string
  color?: string
  tone?: PromoTone
  display?: string
  hoverTextZh?: string
  hoverTextEn?: string
  timezone?: string
  validFrom?: string
  validUntil?: string
  daily?: PromoDailyWindow[]
  scheduleDeclared: boolean
  dailyDeclared: boolean
  dailyUsable: boolean
}

export interface ModelPromoBadge {
  label: string
  labelEn: string
  shortLabel: string
  shortLabelEn: string
  color?: string
  tone: PromoTone
  tooltip: { zh: string; en: string }
  priority: number
  source: PromoSource
}

type RecordLike = Record<string, unknown>

function record(value: unknown): RecordLike | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as RecordLike
    : undefined
}

function text(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === 'string' && value.trim() !== '')
}

function colorValue(value: unknown): string | undefined {
  return typeof value === 'string' && /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(value)
    ? value
    : undefined
}

function parseClock(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined
  const match = /^(\d{1,2}):(\d{2})$/.exec(value)
  if (!match) return undefined
  const hour = Number(match[1])
  const minute = Number(match[2])
  if (minute > 59 || hour > 24 || (hour === 24 && minute !== 0)) return undefined
  return hour * 60 + minute
}

function parseDaily(value: unknown): PromoDailyWindow | undefined {
  const item = record(value)
  if (!item) return undefined
  const startText = text(item.start, item.from, item.startTime)
  const endText = text(item.end, item.to, item.endTime)
  const start = parseClock(startText)
  const end = parseClock(endText)
  return start === undefined || start === 1440 || end === undefined || start === end ? undefined : { start: startText!, end: endText! }
}

function parseCandidate(value: unknown, source: PromoSource): ModelPromoCandidate | undefined {
  const item = record(value)
  const badge = record(item?.badge)
  if (!item || !badge || item.enabled === false || !Array.isArray(item.modelIds)) return undefined
  const modelIds = [...new Set(item.modelIds.filter((id): id is string => typeof id === 'string' && id.trim() !== ''))]
  const label = text(badge.label, badge.labelZh, badge.labelEn)
  if (modelIds.length === 0 || !label) return undefined

  const shortLabel = text(badge.shortLabel, badge.labelShort, badge.compactLabel, badge.menuLabel, badge.short) ?? label
  const schedule = record(item.schedule)
  const invalidSchedule = (item.schedule != null && !schedule) ||
    [schedule?.validFrom, schedule?.validUntil].some(value => value != null && !text(value))
  const rawDaily = schedule?.daily
  const dailyDeclared = rawDaily !== undefined && rawDaily !== null && !(Array.isArray(rawDaily) && rawDaily.length === 0)
  const daily = Array.isArray(rawDaily) ? rawDaily.map(parseDaily).filter((window): window is PromoDailyWindow => window !== undefined) : []
  const hover = record(item.hover)
  const priority = typeof item.priority === 'number' && Number.isFinite(item.priority) ? item.priority : 0

  return {
    id: typeof item.id === 'string' ? item.id : undefined,
    source,
    modelIds,
    priority,
    enabled: !invalidSchedule,
    label,
    labelEn: text(badge.labelEn),
    shortLabel,
    shortLabelEn: text(badge.shortLabelEn, badge.labelShortEn, badge.compactLabelEn) ?? (shortLabel === label ? text(badge.labelEn) : undefined),
    color: colorValue(badge.color),
    tone: badge.tone === 'success' || badge.tone === 'info' || badge.tone === 'warning' ? badge.tone : 'neutral',
    display: text(badge.display, item.display),
    hoverTextZh: text(hover?.textZh),
    hoverTextEn: text(hover?.textEn),
    timezone: text(schedule?.timezone),
    validFrom: text(schedule?.validFrom),
    validUntil: text(schedule?.validUntil),
    daily,
    scheduleDeclared: Boolean(schedule),
    dailyDeclared,
    dailyUsable: !dailyDeclared || daily.length > 0,
  }
}

/**
 * Normalize only upstream entries that explicitly carry a model list and badge.
 * Catalog decorations and malformed entries are intentionally ignored.
 */
export function parseWorkBuddyPromos(promotions: unknown, tiers: unknown): ModelPromoCandidate[] {
  const parsed: ModelPromoCandidate[] = []
  for (const [source, entries] of [['promotion', promotions], ['tier', tiers]] as const) {
    for (const entry of Array.isArray(entries) ? entries : []) {
      const candidate = parseCandidate(entry, source)
      if (candidate) parsed.push(candidate)
    }
  }
  return parsed
}

/** Distribute the normalized roster entries to the models they name. */
export function promosByModel(candidates: readonly ModelPromoCandidate[]): Map<string, ModelPromoCandidate[]> {
  const result = new Map<string, ModelPromoCandidate[]>()
  for (const candidate of candidates) {
    for (const id of candidate.modelIds) {
      const entries = result.get(id) ?? []
      // Each row travels separately to disk and the settings view. Repeating
      // the full membership array for every model grows quadratically.
      entries.push({ ...candidate, modelIds: [id] })
      result.set(id, entries)
    }
  }
  return result
}

function withinLifetime(candidate: ModelPromoCandidate, nowMs: number): boolean {
  if (candidate.validFrom !== undefined) {
    if (typeof candidate.validFrom !== 'string') return false
    const from = Date.parse(candidate.validFrom)
    if (!Number.isFinite(from) || nowMs < from) return false
  }
  if (candidate.validUntil !== undefined) {
    if (typeof candidate.validUntil !== 'string') return false
    const until = Date.parse(candidate.validUntil)
    if (!Number.isFinite(until) || nowMs >= until) return false
  }
  return true
}

function currentMinute(timezone: string, nowMs: number): number | undefined {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(new Date(nowMs))
    const hour = Number(parts.find((part) => part.type === 'hour')?.value)
    const minute = Number(parts.find((part) => part.type === 'minute')?.value)
    return Number.isInteger(hour) && Number.isInteger(minute) ? hour * 60 + minute : undefined
  } catch {
    return undefined
  }
}

function scheduledNow(candidate: ModelPromoCandidate, nowMs: number): boolean {
  if (!candidate.dailyDeclared) return true
  if (!candidate.dailyUsable || typeof candidate.timezone !== 'string' || !Array.isArray(candidate.daily)) return false
  const minute = currentMinute(candidate.timezone, nowMs)
  if (minute === undefined) return false
  // Persisted candidates may predate the parser. Validate every window
  // because the tooltip also reads the windows outside the active one.
  let active = false
  for (const window of candidate.daily) {
    const start = parseClock(window?.start)
    const end = parseClock(window?.end)
    if (start === undefined || start === 1440 || end === undefined || start === end) return false
    if (end > start ? minute >= start && minute < end : minute >= start || minute < end) active = true
  }
  return active
}

function compareCandidates(left: ModelPromoCandidate, right: ModelPromoCandidate): number {
  return right.priority - left.priority ||
    (left.source === right.source ? 0 : left.source === 'promotion' ? -1 : 1)
}

function detailText(candidate: ModelPromoCandidate, language: 'zh' | 'en'): string {
  const lines = [language === 'zh'
    ? candidate.hoverTextZh ?? candidate.hoverTextEn
    : candidate.hoverTextEn ?? candidate.hoverTextZh]
  if (candidate.validFrom || candidate.validUntil) {
    lines.push(language === 'zh'
      ? `有效期：${candidate.validFrom ?? '—'} 至 ${candidate.validUntil ?? '—'}`
      : `Valid: ${candidate.validFrom ?? '—'} to ${candidate.validUntil ?? '—'}`)
  }
  if (candidate.dailyDeclared && candidate.dailyUsable && candidate.daily?.length) {
    const windows = candidate.daily.map((window) => `${window.start}–${window.end}`).join(' / ')
    const zone = candidate.timezone ? ` (${candidate.timezone})` : ''
    lines.push(language === 'zh' ? `每日时段：${windows}${zone}` : `Daily: ${windows}${zone}`)
  }
  return lines.filter((line): line is string => typeof line === 'string' && line !== '').join('\n')
}

/** The live builtin roster uses a daily cron plus a duration, not schedule.daily. */
function builtinOffPeak(model: PromoModel, nowMs: number): ModelPromoCandidate | undefined {
  const slot = record(record(model.time_slots)?.off_peak)
  if (!slot || !text(slot.timezone) || currentMinute(String(slot.timezone), nowMs) === undefined) return undefined
  const fields = typeof slot.schedule === 'string' ? slot.schedule.trim().split(/\s+/) : []
  if (fields.length === 6 && fields[0] === '0') fields.shift()
  if (fields.length !== 5 || fields.slice(2).some((part) => part !== '*')) return undefined
  if (!/^\d{1,2}$/.test(fields[0]) || !/^\d{1,2}$/.test(fields[1])) return undefined
  const minute = Number(fields[0])
  const hour = Number(fields[1])
  if (minute > 59 || hour > 23) return undefined
  const unit = slot.timeunit === 'hour' ? 60 : slot.timeunit === 'minute' ? 1 : 0
  const duration = typeof slot.duration === 'number' ? slot.duration * unit : NaN
  if (!Number.isSafeInteger(duration) || duration <= 0 || duration > 1440) return undefined
  const clock = (value: number) => `${String(Math.floor(value / 60)).padStart(2, '0')}:${String(value % 60).padStart(2, '0')}`
  const start = hour * 60 + minute
  // A full-day duration is explicit. Equal endpoints alone are ambiguous.
  const window = duration === 1440 ? { start: '00:00', end: '24:00' }
    : { start: clock(start), end: clock((start + duration) % 1440) }
  const notice = record(slot.notice)
  const candidate = parseCandidate({
    modelIds: ['builtin'],
    badge: { label: '错峰折扣', labelEn: 'Off-peak discount', color: '#10b981', tone: 'success' },
    hover: { textZh: text(notice?.zh_cn), textEn: text(notice?.en_us) },
    schedule: { timezone: slot.timezone, daily: [window] },
  }, 'time_slot')!
  // Outside the window, advertise the declared offer without claiming it is active.
  const night = start >= 18 * 60 && (start + duration) % 1440 <= 8 * 60
  return scheduledNow(candidate, nowMs) ? candidate : {
    ...candidate,
    label: night ? '夜间特惠' : '错峰优惠', labelEn: night ? 'Night offer' : 'Off-peak offer',
    shortLabel: night ? '夜间特惠' : '错峰优惠', shortLabelEn: night ? 'Night offer' : 'Off-peak offer',
    color: '#3b82f6', tone: 'info',
  }
}

type PromoModel = {
  id?: string
  ratio?: string
  description?: unknown
  time_slots?: unknown
  limitedTimeHalfPrice?: boolean
  promoCandidates?: readonly ModelPromoCandidate[]
}

/** Restore builtin tags and the original, narrowly scoped OpenPangu display rule. */
function builtinPromo(model: PromoModel, nowMs: number): ModelPromoCandidate | undefined {
  const marker = typeof model.description === 'string'
    ? /【\s*(限时半价|即将下线|限时体验|限时特惠)\s*】/.exec(model.description)?.[1]
    : undefined
  const offPeak = builtinOffPeak(model, nowMs)
  if (offPeak && marker !== '限时半价' && marker !== '即将下线') return offPeak
  if (!marker) {
    // Preserve the offer shown in the existing UI, only while that model's rate matches.
    // Do not apply this label to arbitrary low-price models.
    if (model.id !== 'openpangu-2.1-pro' || typeof model.ratio !== 'string' || model.ratio.trim().toLowerCase() !== '0.07x') return undefined
    return parseCandidate({
      modelIds: [model.id],
      badge: { label: '限时特惠', labelEn: 'Special offer', color: '#10b981', tone: 'success' },
      hover: { textZh: '当前积分消耗倍率：0.07x', textEn: 'Current credit multiplier: 0.07x' },
    }, 'compatibility')
  }
  const labels: Record<string, { labelEn: string; color: string; tone: PromoTone }> = {
    限时体验: { labelEn: 'Limited-time trial', color: '#3b82f6', tone: 'info' },
    限时特惠: { labelEn: 'Special offer', color: '#10b981', tone: 'success' },
    限时半价: { labelEn: 'Limited-time half price', color: '#ef4444', tone: 'success' },
    即将下线: { labelEn: 'Retiring soon', color: '#f59e0b', tone: 'warning' },
  }
  return parseCandidate({
    modelIds: ['builtin'],
    badge: { label: marker, ...labels[marker] },
    hover: { textZh: model.description },
  }, 'description')
}

/** Resolve one model's best live badge against an explicit clock reading. */
export function resolveModelPromo(
  model: PromoModel | undefined,
  nowMs: number = Date.now(),
): ModelPromoBadge | undefined {
  if (!model || !Number.isFinite(nowMs)) return undefined
  const candidates = Array.isArray(model.promoCandidates) ? model.promoCandidates : []
  const eligible = candidates.filter((candidate) =>
    candidate?.enabled === true && text(candidate.label) && text(candidate.shortLabel) &&
    Number.isFinite(candidate.priority) &&
    typeof candidate.scheduleDeclared === 'boolean' && typeof candidate.dailyDeclared === 'boolean' &&
    (candidate.dailyDeclared ? candidate.scheduleDeclared : candidate.daily === undefined || Array.isArray(candidate.daily) && !candidate.daily.length) &&
    (!model.id || Array.isArray(candidate.modelIds) && candidate.modelIds.includes(model.id)) &&
    withinLifetime(candidate, nowMs))
  const scheduled = eligible
    .filter((candidate) => candidate.scheduleDeclared && candidate.dailyUsable && scheduledNow(candidate, nowMs))
    .sort(compareCandidates)[0]
  const explicit = scheduled ?? eligible
    .filter((candidate) => !candidate.scheduleDeclared && candidate.display !== 'activeOnly')
    .sort(compareCandidates)[0]
  // A declared activity remains authoritative, even when expired or outside its window.
  // Resolve raw builtin metadata at read time so old persisted catalogs work too.
  const selected = explicit ?? (candidates.length === 0 ? builtinPromo(model, nowMs) : undefined)
  if (!selected) return undefined

  return {
    label: selected.label,
    labelEn: text(selected.labelEn) ?? selected.label,
    shortLabel: selected.shortLabel,
    shortLabelEn: text(selected.shortLabelEn) ?? selected.shortLabel,
    color: colorValue(selected.color),
    tone: selected.tone === 'success' || selected.tone === 'info' || selected.tone === 'warning' ? selected.tone : 'neutral',
    tooltip: {
      zh: detailText(selected, 'zh'),
      en: detailText(selected, 'en'),
    },
    priority: selected.priority,
    source: selected.source,
  }
}

/** Conservative deadline for reusing a badge. Lifetime bounds can be
 * sub-minute; daily and builtin schedules only inspect the local minute. */
export function nextPromoCheck(model: PromoModel, now: number): number {
  const minute = (Math.floor(now / 60000) + 1) * 60000
  let next = model.time_slots ? minute : Infinity
  if (Array.isArray(model.promoCandidates)) {
    for (const candidate of model.promoCandidates) {
      if (candidate?.dailyDeclared) next = Math.min(next, minute)
      for (const bound of [candidate?.validFrom, candidate?.validUntil]) {
        if (typeof bound !== 'string') continue
        const time = Date.parse(bound)
        if (time > now && time < next) next = time
      }
    }
  }
  return next
}
