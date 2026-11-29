/** Parse and resolve promotional badges supplied with the upstream catalog. */

export type PromoSource = 'promotion' | 'tier'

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
  tone: 'neutral'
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
  return start === undefined || end === undefined ? undefined : { start: startText!, end: endText! }
}

function parseCandidate(value: unknown, source: PromoSource): ModelPromoCandidate | undefined {
  const item = record(value)
  const badge = record(item?.badge)
  if (!item || !badge || item.enabled === false || !Array.isArray(item.modelIds)) return undefined
  const modelIds = [...new Set(item.modelIds.filter((id): id is string => typeof id === 'string' && id !== ''))]
  const label = text(badge.label, badge.labelZh, badge.labelEn)
  if (modelIds.length === 0 || !label) return undefined

  const shortLabel = text(badge.shortLabel, badge.labelShort, badge.compactLabel, badge.menuLabel, badge.short) ?? label
  const schedule = record(item.schedule)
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
    enabled: item.enabled !== false,
    label,
    labelEn: text(badge.labelEn),
    shortLabel,
    shortLabelEn: text(badge.shortLabelEn, badge.labelShortEn, badge.compactLabelEn) ?? (shortLabel === label ? text(badge.labelEn) : undefined),
    color: colorValue(badge.color),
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
      entries.push(candidate)
      result.set(id, entries)
    }
  }
  return result
}

function withinLifetime(candidate: ModelPromoCandidate, nowMs: number): boolean {
  if (candidate.validFrom !== undefined) {
    const from = Date.parse(candidate.validFrom)
    if (!Number.isFinite(from) || nowMs < from) return false
  }
  if (candidate.validUntil !== undefined) {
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
  if (!candidate.dailyUsable || !candidate.timezone) return false
  const minute = currentMinute(candidate.timezone, nowMs)
  if (minute === undefined) return false
  return candidate.daily!.some((window) => {
    const start = parseClock(window.start)!
    const end = parseClock(window.end)!
    if (start === end) return true
    if (end === 1440) return minute >= start
    if (end > start) return minute >= start && minute < end
    return minute >= start || minute < end
  })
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

/** Resolve one model's best live badge against an explicit clock reading. */
export function resolveModelPromo(
  model: { promoCandidates?: readonly ModelPromoCandidate[] } | undefined,
  nowMs: number = Date.now(),
): ModelPromoBadge | undefined {
  if (!model || !Array.isArray(model.promoCandidates)) return undefined
  const eligible = model.promoCandidates.filter((candidate) => candidate.enabled && withinLifetime(candidate, nowMs))
  const scheduled = eligible
    .filter((candidate) => candidate.scheduleDeclared && candidate.dailyUsable && scheduledNow(candidate, nowMs))
    .sort(compareCandidates)[0]
  const selected = scheduled ?? eligible
    .filter((candidate) => !candidate.scheduleDeclared && candidate.display !== 'activeOnly')
    .sort(compareCandidates)[0]
  if (!selected) return undefined

  return {
    label: selected.label,
    labelEn: selected.labelEn ?? selected.label,
    shortLabel: selected.shortLabel,
    shortLabelEn: selected.shortLabelEn ?? selected.shortLabel,
    color: selected.color,
    tone: 'neutral',
    tooltip: {
      zh: detailText(selected, 'zh'),
      en: detailText(selected, 'en'),
    },
    priority: selected.priority,
    source: selected.source,
  }
}
