/**
 * SM4-GCM with a 96-bit IV and a 128-bit tag. Prefer native authenticated
 * encryption when available; Electron builds without sm4-gcm use native
 * SM4-CTR/ECB plus GHASH. Both paths produce the same wire format.
 */
import { createCipheriv, createDecipheriv, getCiphers } from 'node:crypto'
import { decryptFallback, encryptFallback } from './sm4-fallback.js'

const nativeGcm = getCiphers().includes('sm4-gcm')
const EMPTY = new Uint8Array(0)

function validate(key: Uint8Array, iv: Uint8Array, input: Uint8Array) {
  if (key.length !== 16) throw new Error('SM4 key must be 16 bytes')
  if (iv.length !== 12) throw new Error('SM4-GCM IV must be 12 bytes')
  // GCM's inc32 counter must never wrap and reuse a keystream block.
  if (input.length > (2 ** 32 - 2) * 16) throw new Error('SM4-GCM payload exceeds the counter limit')
}

/** Encrypt and authenticate a payload, with optional additional data. */
export function sm4GcmEncrypt(key: Uint8Array, iv: Uint8Array, plaintext: Uint8Array, aad: Uint8Array = EMPTY) {
  validate(key, iv, plaintext)
  if (!nativeGcm) return encryptFallback(key, iv, plaintext, aad)
  const cipher = createCipheriv('sm4-gcm', key, iv)
  // Node's type declarations do not list SM4 as a GCM algorithm yet.
  const gcm = cipher as typeof cipher & { setAAD(aad: Uint8Array): void; getAuthTag(): Buffer }
  gcm.setAAD(aad)
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
  return { ciphertext, tag: gcm.getAuthTag() }
}

/** Verify the tag before returning any decrypted bytes. */
export function sm4GcmDecrypt(key: Uint8Array, iv: Uint8Array, ciphertext: Uint8Array, tag: Uint8Array, aad: Uint8Array = EMPTY) {
  validate(key, iv, ciphertext)
  if (tag.length !== 16) throw new Error('SM4-GCM tag must be 16 bytes')
  if (!nativeGcm) return decryptFallback(key, iv, ciphertext, tag, aad)
  const decipher = createDecipheriv('sm4-gcm', key, iv)
  const gcm = decipher as typeof decipher & { setAAD(aad: Uint8Array): void; setAuthTag(tag: Uint8Array): void }
  gcm.setAAD(aad)
  gcm.setAuthTag(tag)
  try {
    return Buffer.concat([decipher.update(ciphertext), decipher.final()])
  } catch {
    throw new Error('SM4-GCM authentication failed')
  }
}
