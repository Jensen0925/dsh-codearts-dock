/** Shared Beijing calendar boundary for claim records and idempotency keys. */
export const BEIJING_UTC_OFFSET_MS = 8 * 60 * 60 * 1000

export function beijingDayKey(now = new Date()): string {
  return new Date(now.getTime() + BEIJING_UTC_OFFSET_MS).toISOString().slice(0, 10)
}
