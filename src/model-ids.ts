/** Keep the worst case (IDs in both arrays and override keys) within a 16 MiB save. */
export const MAX_MODEL_SELECTIONS = 10_500
export const MAX_MODEL_ID_LENGTH = 240
export function validModelId(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0 && id.length <= MAX_MODEL_ID_LENGTH && id === id.trim()
    && !/[\u0000-\u001f\u007f\ud800-\udfff]/u.test(id)
    && !['__proto__', 'constructor', 'prototype'].includes(id)
}
