/**
 * Decode boundary for the undocumented OfficeAce HTTP API.
 *
 * Every endpoint gets exactly one decoder here. Callers may only consume the
 * decoded value — never read a raw upstream payload again. That keeps the
 * "what did the server actually say" decision table in one auditable file.
 */

type UnknownRecord = Record<string, any>

export function asRecord(value: unknown): UnknownRecord | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as UnknownRecord : undefined
}

/** A business failure sent inside an HTTP 200 response of the subscription API. */
export function businessFailure(value: any): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.error || value.ok === false || value.success === false
    || [value.code, value.error_code].some(code => code != null && ![0, '0', 200, '200', 'SUCCESS', 'success'].includes(code))
    || typeof value.status === 'string' && /^(fail|failed|failure|error|partial_success)$/i.test(value.status.trim())) return true
  return false
}

function envelopeFailure(value: UnknownRecord, codeIsPayload = false): boolean {
  if (value.error || value.ok === false || value.success === false) return true
  if ([value.error_code, codeIsPayload ? undefined : value.code].some(code => code != null && code !== 0 && code !== 200 &&
    (typeof code !== 'string' || !['0', '200', '', 'SUCCESS'].includes(code.toUpperCase())))) return true
  return typeof value.status === 'string' && /^(fail|failed|failure|error|partial_success)$/i.test(value.status.trim())
}

/** A poll's inner code is the authorization result. A wrapper code is a status. */
export function authorizationFailure(value: unknown, poll: boolean): boolean {
  const dto = asRecord(value)
  if (!dto) return true
  if (!poll || !Object.hasOwn(dto, 'data')) return envelopeFailure(dto, poll)
  if (envelopeFailure(dto)) return true
  if (dto.data == null) return false
  const data = asRecord(dto.data)
  return !data || envelopeFailure(data, true)
}

/** A business failure sent inside an HTTP 200 catalog response. */
export function catalogFailure(value: unknown): boolean {
  const catalog = asRecord(value)
  return !!catalog && envelopeFailure(catalog)
}

/** The row array accepted from a catalog envelope: `data` always, `models` only for native. */
export function catalogRows(value: unknown, native: boolean): UnknownRecord[] | undefined {
  const catalog = asRecord(value)
  const rows = catalog?.data ?? (native ? catalog?.models : undefined)
  if (!Array.isArray(rows) || !rows.every(model => asRecord(model))) return undefined
  return rows
}

// Only the built-in subscription service assigns this meaning to status.
export function disabledVersion(row: UnknownRecord) {
  return typeof row.status === 'string' && row.status.trim().toLowerCase() === 'disabled'
}
