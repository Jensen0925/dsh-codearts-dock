/** SM4-GCM for Electron/OpenSSL builds that provide SM4-CTR/ECB but no GCM. */
import { createCipheriv, timingSafeEqual } from 'node:crypto'

/**
 * GHASH uses four unsigned 32-bit words. Precompute H times each nibble at
 * each of the 32 positions, so hashing needs table lookups and XORs rather
 * than 128 BigInt shifts per block. The table is local to this operation.
 */
function ghash(h: Uint8Array, aad: Uint8Array, ciphertext: Uint8Array) {
  const table = new Uint32Array(32 * 16 * 4)
  const v = new Uint32Array(4)
  for (let word = 0; word < 4; word++) v[word] = readWord(h, word * 4)
  for (let position = 0; position < 32; position++) {
    const base = position * 64
    for (let bit = 8; bit > 0; bit >>= 1) {
      table.set(v, base + bit * 4)
      const low = v[3] & 1
      v[3] = (v[3] >>> 1) | (v[2] << 31)
      v[2] = (v[2] >>> 1) | (v[1] << 31)
      v[1] = (v[1] >>> 1) | (v[0] << 31)
      v[0] = (v[0] >>> 1) ^ (low ? 0xe1000000 : 0)
    }
    for (let nibble = 1; nibble < 16; nibble++) {
      const bit = nibble & -nibble
      if (bit === nibble) continue
      for (let word = 0; word < 4; word++) {
        table[base + nibble * 4 + word] = table[base + bit * 4 + word] ^ table[base + (nibble ^ bit) * 4 + word]
      }
    }
  }
  const y = new Uint32Array(4)
  const pushBlock = (words: ArrayLike<number>) => {
    let z0 = 0, z1 = 0, z2 = 0, z3 = 0
    for (let word = 0; word < 4; word++) {
      const value = y[word] ^ words[word]
      for (let nibble = 0; nibble < 8; nibble++) {
        const offset = (word * 8 + nibble) * 64 + ((value >>> (28 - nibble * 4)) & 15) * 4
        z0 ^= table[offset]
        z1 ^= table[offset + 1]
        z2 ^= table[offset + 2]
        z3 ^= table[offset + 3]
      }
    }
    y[0] = z0; y[1] = z1; y[2] = z2; y[3] = z3
  }
  const words = new Uint32Array(4)
  for (const data of [aad, ciphertext]) {
    for (let offset = 0; offset < data.length; offset += 16) {
      for (let word = 0; word < 4; word++) words[word] = readWord(data, offset + word * 4)
      pushBlock(words)
    }
  }
  // Encode the two 64-bit bit lengths without truncating at 2^32 bits.
  pushBlock([Math.floor(aad.length / 0x20000000), aad.length * 8, Math.floor(ciphertext.length / 0x20000000), ciphertext.length * 8])
  const result = Buffer.allocUnsafe(16)
  for (let word = 0; word < 4; word++) result.writeUInt32BE(y[word], word * 4)
  return result
}

/** Missing bytes zero-pad a final partial GHASH block. */
function readWord(bytes: Uint8Array, offset: number) {
  return (bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]
}

function parameters(key: Uint8Array, iv: Uint8Array) {
  // ECB computes H = E(K, 0) and E(K, J0) in one native call, no padding.
  const blocks = Buffer.alloc(32)
  blocks.set(iv, 16)
  blocks[31] = 1
  const cipher = createCipheriv('sm4-ecb', key, null).setAutoPadding(false)
  const masks = Buffer.concat([cipher.update(blocks), cipher.final()])
  const counter = blocks.subarray(16)
  counter[15] = 2
  return { h: masks.subarray(0, 16), mask: masks.subarray(16), counter }
}

function crypt(key: Uint8Array, counter: Uint8Array, input: Uint8Array) {
  const cipher = createCipheriv('sm4-ctr', key, counter)
  return Buffer.concat([cipher.update(input), cipher.final()])
}

export function encryptFallback(key: Uint8Array, iv: Uint8Array, plaintext: Uint8Array, aad: Uint8Array) {
  const { h, mask, counter } = parameters(key, iv)
  const ciphertext = crypt(key, counter, plaintext)
  const tag = ghash(h, aad, ciphertext)
  for (let i = 0; i < 16; i++) tag[i] ^= mask[i]
  return { ciphertext, tag }
}

export function decryptFallback(key: Uint8Array, iv: Uint8Array, ciphertext: Uint8Array, tag: Uint8Array, aad: Uint8Array) {
  if (key.length !== 16) throw new Error('SM4 key must be 16 bytes')
  if (iv.length !== 12) throw new Error('SM4-GCM IV must be 12 bytes')
  if (tag.length !== 16) throw new Error('SM4-GCM tag must be 16 bytes')
  const { h, mask, counter } = parameters(key, iv)
  const expected = ghash(h, aad, ciphertext)
  for (let i = 0; i < 16; i++) expected[i] ^= mask[i]
  if (!timingSafeEqual(expected, tag)) throw new Error('SM4-GCM authentication failed')
  // Authentication must succeed before any plaintext is returned.
  return crypt(key, counter, ciphertext)
}
