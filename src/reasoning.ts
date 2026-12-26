/** The gateway spells the disabled effort "none", the Host calls it "off". */
export function normalizeEffort(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,48}$/.test(value)) return undefined
  const normalized = value.toLowerCase()
  return normalized === 'none' || normalized === 'off' ? 'off' : value
}

/** Preserve declared order for the default. Only the Host picker adds a synthetic off switch. */
export function reasoningLevels(model: { strengths?: readonly string[]; defaultStrength?: string; allowOff?: boolean }) {
  const strengths = [...new Set((Array.isArray(model.strengths) ? model.strengths : [])
    .map(normalizeEffort)
    .filter((level): level is string => level !== undefined && (level !== 'off' || model.allowOff !== false)))]
  const preferred = normalizeEffort(model.defaultStrength)
  return { strengths, defaultStrength: preferred && strengths.includes(preferred) ? preferred : strengths[0] }
}
