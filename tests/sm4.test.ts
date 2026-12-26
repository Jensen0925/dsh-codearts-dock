import assert from 'node:assert/strict';
import { test } from 'vitest';
import { sm4GcmEncrypt, sm4GcmDecrypt } from '../src/protocol/sm4.ts';
import { createCipheriv } from 'node:crypto';

const hex = (u8) => Buffer.from(u8).toString('hex');

test('SM4-GCM encryption and authentication', async () => {

// 1) round-trip over a UTF-8 payload longer than one block
{
  const key = Buffer.from('0123456789abcdeffedcba9876543210', 'hex');
  const iv = Buffer.alloc(12, 7);
  const pt = Buffer.from('hello 码道 SM4-GCM — a payload longer than sixteen bytes', 'utf8');
  const aad = Buffer.from('aad-header');
  const { ciphertext, tag } = sm4GcmEncrypt(key, iv, pt, aad);
  const back = Buffer.from(sm4GcmDecrypt(key, iv, ciphertext, tag, aad));
  assert.equal(back.toString('utf8'), pt.toString('utf8'));
  console.log('✓ round-trip');
}

// 2) byte-identical to OpenSSL's native sm4-gcm (skipped when absent)
{
  const key = Buffer.from('0123456789abcdeffedcba9876543210', 'hex');
  const iv = Buffer.alloc(12, 7);
  const pt = Buffer.from('cross-check against native', 'utf8');
  const aad = Buffer.from('aad');
  const mine = sm4GcmEncrypt(key, iv, pt, aad);
  try {
    const c = createCipheriv('sm4-gcm', key, iv) as ReturnType<typeof createCipheriv> & {
      setAAD(buffer: Uint8Array): void;
      getAuthTag(): Buffer;
    };
    c.setAAD(aad);
    const ct = Buffer.concat([c.update(pt), c.final()]);
    assert.equal(hex(ct), hex(mine.ciphertext), 'ciphertext');
    assert.equal(hex(c.getAuthTag()), hex(mine.tag), 'tag');
    console.log('✓ byte-identical to native sm4-gcm');
  } catch (e) {
    const error = e instanceof Error ? e : new Error(String(e));
    if (('code' in error && error.code === 'ERR_CRYPTO_UNKNOWN_CIPHER') || /Unknown cipher/.test(error.message)) {
      console.log('- native sm4-gcm unavailable, cross-check skipped');
    } else throw e;
  }
}

// 3) tampering and a wrong AAD both fail authentication
{
  const key = Buffer.alloc(16, 3);
  const iv = Buffer.alloc(12, 9);
  const pt = Buffer.from('payload');
  const { ciphertext, tag } = sm4GcmEncrypt(key, iv, pt, Buffer.from('aad'));
  assert.throws(() => sm4GcmDecrypt(key, iv, ciphertext, Buffer.alloc(16), Buffer.from('aad')), /authentication failed/);
  assert.throws(() => sm4GcmDecrypt(key, iv, ciphertext, tag, Buffer.from('other')), /authentication failed/);
  const bad = Uint8Array.from(ciphertext); bad[0] ^= 1;
  assert.throws(() => sm4GcmDecrypt(key, iv, bad, tag, Buffer.from('aad')), /authentication failed/);
  console.log('✓ tamper and wrong-AAD rejected');
}

// 4) the exact AAD shape 码道 uses on SSE chunks: `${keyId}|${chunkIndex}`
{
  const key = Buffer.alloc(16, 1);
  const iv = Buffer.alloc(12, 2);
  const aad = Buffer.from('abc123|7');
  const pt = Buffer.from('{"type":"text-delta"}');
  const { ciphertext, tag } = sm4GcmEncrypt(key, iv, pt, aad);
  const back = Buffer.from(sm4GcmDecrypt(key, iv, ciphertext, tag, aad));
  assert.equal(back.toString(), pt.toString());
  console.log('✓ 码道 AAD shape');
}
})

// Published, implementation-independent known-answer vector:
// https://www.rfc-editor.org/rfc/rfc8998.html#appendix-A.1
import { encryptFallback, decryptFallback } from '../src/protocol/sm4-fallback.ts';
import { randomBytes } from 'node:crypto';

test('native selection and Electron fallback both match RFC 8998 Appendix A.1', () => {
  const key = Buffer.from('0123456789ABCDEFFEDCBA9876543210', 'hex');
  const iv = Buffer.from('00001234567800000000ABCD', 'hex');
  const plaintext = Buffer.from(
    'AAAAAAAAAAAAAAAABBBBBBBBBBBBBBBBCCCCCCCCCCCCCCCCDDDDDDDDDDDDDDDD' +
    'EEEEEEEEEEEEEEEEFFFFFFFFFFFFFFFFEEEEEEEEEEEEEEEEAAAAAAAAAAAAAAAA', 'hex');
  const aad = Buffer.from('FEEDFACEDEADBEEFFEEDFACEDEADBEEFABADDAD2', 'hex');
  const expectedCiphertext = '17f399f08c67d5ee19d0dc9969c4bb7d5fd46fd3756489069157b282bb200735' +
    'd82710ca5c22f0ccfa7cbf93d496ac15a56834cbcf98c397b4024a2691233b8d';
  const expectedTag = '83de3541e4c2b58177e065a9bf7b62ec';
  for (const encrypt of [sm4GcmEncrypt, encryptFallback]) {
    const { ciphertext, tag } = encrypt(key, iv, plaintext, aad);
    assert.equal(hex(ciphertext), expectedCiphertext);
    assert.equal(hex(tag), expectedTag);
    for (const decrypt of [sm4GcmDecrypt, decryptFallback]) {
      assert.equal(hex(decrypt(key, iv, ciphertext, tag, aad)), hex(plaintext));
    }
  }
});

test('Electron fallback agrees with native selection across AAD and payload block boundaries', () => {
  for (const length of [0, 1, 7, 15, 16, 17, 31, 32, 33, 127, 1024, 4097]) {
    for (const aadLength of [0, 1, 15, 16, 17, 47]) {
      const key = randomBytes(16), iv = randomBytes(12);
      const plaintext = randomBytes(length), aad = randomBytes(aadLength);
      const selected = sm4GcmEncrypt(key, iv, plaintext, aad);
      const fallback = encryptFallback(key, iv, plaintext, aad);
      assert.equal(hex(fallback.ciphertext), hex(selected.ciphertext));
      assert.equal(hex(fallback.tag), hex(selected.tag));
      assert.equal(hex(decryptFallback(key, iv, selected.ciphertext, selected.tag, aad)), hex(plaintext));
    }
  }
});

test('both implementations reject a changed tag, key, IV, AAD, or ciphertext before returning plaintext', () => {
  const key = Buffer.alloc(16, 3), iv = Buffer.alloc(12, 5), plaintext = Buffer.from('authenticated bytes');
  const aad = Buffer.from('bound metadata');
  const encrypted = sm4GcmEncrypt(key, iv, plaintext, aad);
  const change = (value: Uint8Array) => { const copy = Buffer.from(value); copy[0] ^= 1; return copy; };
  for (const decrypt of [sm4GcmDecrypt, decryptFallback]) {
    assert.throws(() => decrypt(key, iv, encrypted.ciphertext, change(encrypted.tag), aad), /authentication failed/);
    assert.throws(() => decrypt(change(key), iv, encrypted.ciphertext, encrypted.tag, aad), /authentication failed/);
    assert.throws(() => decrypt(key, change(iv), encrypted.ciphertext, encrypted.tag, aad), /authentication failed/);
    assert.throws(() => decrypt(key, iv, change(encrypted.ciphertext), encrypted.tag, aad), /authentication failed/);
    assert.throws(() => decrypt(key, iv, encrypted.ciphertext, encrypted.tag, change(aad)), /authentication failed/);
  }
  assert.throws(() => sm4GcmEncrypt(Buffer.alloc(15), iv, plaintext), /key must be 16/);
  assert.throws(() => sm4GcmEncrypt(key, Buffer.alloc(13), plaintext), /IV must be 12/);
  assert.throws(() => sm4GcmDecrypt(key, iv, encrypted.ciphertext, Buffer.alloc(15)), /tag must be 16/);
  assert.throws(() => decryptFallback(key, iv, encrypted.ciphertext, Buffer.alloc(15), aad), /tag must be 16/);
  assert.throws(() => decryptFallback(Buffer.alloc(15), iv, encrypted.ciphertext, encrypted.tag, aad), /key must be 16/);
  assert.throws(() => decryptFallback(key, Buffer.alloc(13), encrypted.ciphertext, encrypted.tag, aad), /IV must be 12/);
});

test('rejects payloads that would wrap the GCM counter', () => {
  const key = Buffer.alloc(16, 3), iv = Buffer.alloc(12, 5);
  const oversized = { length: (2 ** 32 - 2) * 16 + 1 } as unknown as Uint8Array;
  assert.throws(() => sm4GcmEncrypt(key, iv, oversized), /counter limit/);
  assert.throws(() => sm4GcmDecrypt(key, iv, oversized, Buffer.alloc(16)), /counter limit/);
});
