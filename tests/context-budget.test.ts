/** Restoring legacy preferences must not discard unrelated account/model choices. */
import assert from 'node:assert/strict'
import { afterAll, test } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const scratch = mkdtempSync(join(tmpdir(), 'dca-context-budget-'))
process.env.APPDATA = scratch
process.env.XDG_CONFIG_HOME = scratch
process.env.DSH_CONNECT_CODEARTS_LEGACY_CREDENTIAL = join(scratch, 'no-legacy.json')
const { PREFERENCES_PATH, readPreferences, validatePreferences, portablePreferences } = await import('../src/preferences.ts')
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

test('old small context preferences restore defaults while keeping all unrelated settings', () => {
  const saved = {
    composerChip: false, dailyCheckinEnabled: true,
    accountAutoSwitchEnabled: true, accountPoolIds: ['account-a'],
    enabledModelIds: ['small', 'valid'],
    modelOverrides: {
      small: { context: 32768, images: true, allowOff: false, defaultStrength: 'max' },
      another: { context: 65536 },
      valid: { context: 262144, images: false },
    },
  }
  mkdirSync(dirname(PREFERENCES_PATH), { recursive: true })
  writeFileSync(PREFERENCES_PATH, JSON.stringify(saved))
  const expected = { ...saved, modelOverrides: {
    small: { images: true, allowOff: false, defaultStrength: 'max' },
    another: {}, valid: saved.modelOverrides.valid,
  } }
  assert.deepEqual(readPreferences(), expected)
  const validated = validatePreferences(readPreferences()) as typeof expected
  assert.equal(validated.dailyCheckinEnabled, true)
  assert.deepEqual(validated.enabledModelIds, saved.enabledModelIds)
  assert.deepEqual(validated.modelOverrides.small, expected.modelOverrides.small)
  assert.deepEqual((portablePreferences(saved) as typeof expected).modelOverrides, validated.modelOverrides)
  assert.throws(() => validatePreferences({ modelOverrides: { small: { context: 32768 } } }), /128K/)
})

test('older context overrides are migrated independently in each saved model selection', () => {
  const first = 'a'.repeat(64), second = 'b'.repeat(64)
  const selection = { enabledModelIds: ['m'], modelOverrides: { m: { context: 65536, images: true } } }
  const other = { enabledModelIds: null, modelOverrides: { m: { context: 262144 } } }
  mkdirSync(dirname(PREFERENCES_PATH), { recursive: true })
  writeFileSync(PREFERENCES_PATH, JSON.stringify({ modelSelectionScopes: { [first]: selection, [second]: other } }))
  assert.deepEqual(readPreferences().modelSelectionScopes, {
    [first]: { enabledModelIds: ['m'], modelOverrides: { m: { images: true } } },
    [second]: other,
  })
})
