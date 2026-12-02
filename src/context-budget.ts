/**
 * Supported context selections with the Host's default compaction policy.
 *
 * The Host reserves 65536 headroom tokens in addition to the output budget.
 * Its retained tail must also fit below the pressure threshold, so merely
 * leaving a positive message budget is insufficient. 128K is the first
 * standard context choice that satisfies both constraints with our output cap.
 * Never inflate a model's real context to satisfy this policy.
 */
export const MIN_CONTEXT_WINDOW = 131072
export const MAX_CONTEXT_WINDOW = 2097152

export function isSupportedContext(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= MIN_CONTEXT_WINDOW && Number(value) <= MAX_CONTEXT_WINDOW
}
