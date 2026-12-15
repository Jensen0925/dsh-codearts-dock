/** Strict SemVer 2.0 parsing and precedence, shared by release tooling. */
const NUMERIC = '(?:0|[1-9][0-9]*)'
const IDENTIFIER = '[0-9A-Za-z-]+'
const VERSION = new RegExp(`^(${NUMERIC})\\.(${NUMERIC})\\.(${NUMERIC})(?:-(${IDENTIFIER}(?:\\.${IDENTIFIER})*))?(?:\\+(${IDENTIFIER}(?:\\.${IDENTIFIER})*))?$`)

export function parseVersion(value) {
  if (typeof value !== 'string') return null
  const match = VERSION.exec(value)
  if (!match) return null
  const prerelease = match[4]?.split('.')
  if (prerelease?.some(part => /^[0-9]+$/.test(part) && part.length > 1 && part[0] === '0')) return null
  return { major: match[1], minor: match[2], patch: match[3], prerelease, build: match[5]?.split('.') }
}

function numericCompare(a, b) {
  return a.length === b.length ? (a === b ? 0 : a < b ? -1 : 1) : a.length < b.length ? -1 : 1
}

/** Build metadata does not affect precedence; invalid input returns NaN. */
export function compareVersions(left, right) {
  const a = parseVersion(left)
  const b = parseVersion(right)
  if (!a || !b) return Number.NaN
  for (const key of ['major', 'minor', 'patch']) {
    const compared = numericCompare(a[key], b[key])
    if (compared) return compared
  }
  if (!a.prerelease) return b.prerelease ? 1 : 0
  if (!b.prerelease) return -1
  for (let i = 0; i < Math.max(a.prerelease.length, b.prerelease.length); i++) {
    const x = a.prerelease[i]
    const y = b.prerelease[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    const nx = /^[0-9]+$/.test(x)
    const ny = /^[0-9]+$/.test(y)
    if (nx && ny) return numericCompare(x, y)
    if (nx !== ny) return nx ? -1 : 1
    return x < y ? -1 : 1
  }
  return 0
}
