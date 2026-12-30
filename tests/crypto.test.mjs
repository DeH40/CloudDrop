/**
 * CloudDrop - Unit tests for centralized crypto helpers
 *
 * Covers:
 * - 8KB-chunked Base64 round trips across empty, boundary, and multi-chunk payloads
 * - Safari-safe AES-GCM parameter construction (_buildAesGcmParams)
 * - AES-GCM encrypt/decrypt and room-key encrypt/decrypt with undefined and string AAD
 * - SHA-256 hex digest formatting (hash, hashPasswordForServer, calculateChallengeResponse, getDeviceFingerprint)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

// Minimal DOM stub required before importing settings.js (which imports ui.js)
if (!globalThis.document) {
  globalThis.document = {
    body: { style: {} },
    createElement: () => ({}),
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
  };
}

const { CryptoManager, cryptoManager } = await import('../public/js/crypto.js');
const { SettingsMixin } = await import('../public/js/settings.js');

function expectedSha256Hex(input) {
  return createHash('sha256').update(input).digest('hex');
}

// ============================================================================
// Base64 helpers (8KB chunked)
// ============================================================================

test('Base64 round trips handle empty, boundary, and multi-chunk (>8KB) payloads', () => {
  const cm = new CryptoManager();
  const sizes = [0, 1, 255, 8191, 8192, 8193, 16384, 25000];

  for (const size of sizes) {
    const input = new Uint8Array(size);
    for (let i = 0; i < size; i++) {
      input[i] = (i * 131 + 17) & 0xff;
    }

    const encoded = cm.arrayBufferToBase64(input.buffer);
    assert.equal(
      encoded,
      Buffer.from(input).toString('base64'),
      `base64 mismatch for size ${size}`,
    );

    const decoded = cm.base64ToArrayBuffer(encoded);
    assert.ok(
      decoded instanceof ArrayBuffer,
      `expected ArrayBuffer for size ${size}`,
    );
    assert.deepEqual(
      new Uint8Array(decoded),
      input,
      `round-trip mismatch for size ${size}`,
    );
  }
});

// ============================================================================
// AES-GCM parameter construction (_buildAesGcmParams)
// ============================================================================

test('_buildAesGcmParams omits additionalData when undefined or null (Safari-safe)', () => {
  const cm = new CryptoManager();
  const iv = new Uint8Array(12).fill(7);

  const paramsUndefined = cm._buildAesGcmParams(iv, undefined);
  assert.equal(paramsUndefined.name, 'AES-GCM');
  assert.equal(paramsUndefined.iv, iv);
  assert.equal('additionalData' in paramsUndefined, false);

  const paramsOmitted = cm._buildAesGcmParams(iv);
  assert.equal('additionalData' in paramsOmitted, false);

  const paramsNull = cm._buildAesGcmParams(iv, null);
  assert.equal(paramsNull.name, 'AES-GCM');
  assert.equal(paramsNull.iv, iv);
  assert.equal('additionalData' in paramsNull, false);
});

test('_buildAesGcmParams encodes string AAD as UTF-8 and preserves BufferSource AAD', () => {
  const cm = new CryptoManager();
  const iv = new Uint8Array(12).fill(3);

  const stringParams = cm._buildAesGcmParams(iv, 'file-1:0:4:中文');
  assert.equal(stringParams.name, 'AES-GCM');
  assert.equal(stringParams.iv, iv);
  assert.ok(stringParams.additionalData instanceof Uint8Array);
  assert.deepEqual(
    stringParams.additionalData,
    new TextEncoder().encode('file-1:0:4:中文'),
  );

  const rawAad = new Uint8Array([1, 2, 3, 4]);
  const bufferParams = cm._buildAesGcmParams(iv, rawAad);
  assert.equal(bufferParams.additionalData, rawAad);
});

test('encrypt/decrypt and room-key encrypt/decrypt work with undefined and string AAD', async () => {
  const cm = new CryptoManager();
  await cm.generateKeyPair();
  const peerKp = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveKey', 'deriveBits'],
  );
  const peerPub = await crypto.subtle.exportKey('spki', peerKp.publicKey);
  await cm.importPeerPublicKey('peer-1', cm.arrayBufferToBase64(peerPub));
  await cm.setRoomPassword('secret-pass', 'ABC123');

  const plaintext = new TextEncoder().encode('hello centralized aes-gcm');

  // Peer encrypt/decrypt without AAD
  const peerNoAad = await cm.encrypt('peer-1', plaintext);
  const peerNoAadDec = await cm.decrypt(
    'peer-1',
    peerNoAad.encrypted,
    peerNoAad.iv,
  );
  assert.deepEqual(new Uint8Array(peerNoAadDec), plaintext);

  // Peer encrypt/decrypt with string AAD
  const peerWithAad = await cm.encrypt('peer-1', plaintext, 'chunk:0:1');
  const peerWithAadDec = await cm.decrypt(
    'peer-1',
    peerWithAad.encrypted,
    peerWithAad.iv,
    'chunk:0:1',
  );
  assert.deepEqual(new Uint8Array(peerWithAadDec), plaintext);
  await assert.rejects(() =>
    cm.decrypt('peer-1', peerWithAad.encrypted, peerWithAad.iv, 'chunk:1:1'),
  );

  // Room-key encrypt/decrypt without AAD
  const roomNoAad = await cm.encryptWithRoomKey(plaintext);
  const roomNoAadDec = await cm.decryptWithRoomKey(
    roomNoAad.encrypted,
    roomNoAad.iv,
  );
  assert.deepEqual(new Uint8Array(roomNoAadDec), plaintext);

  // Room-key encrypt/decrypt with string AAD
  const roomWithAad = await cm.encryptWithRoomKey(plaintext, 'room:0:1');
  const roomWithAadDec = await cm.decryptWithRoomKey(
    roomWithAad.encrypted,
    roomWithAad.iv,
    'room:0:1',
  );
  assert.deepEqual(new Uint8Array(roomWithAadDec), plaintext);
  await assert.rejects(() =>
    cm.decryptWithRoomKey(roomWithAad.encrypted, roomWithAad.iv, 'room:1:1'),
  );
});

// ============================================================================
// SHA-256 hex digest helpers
// ============================================================================

test('hash, hashPasswordForServer, and calculateChallengeResponse produce lowercase 64-char SHA-256 hex', async () => {
  const cm = new CryptoManager();

  const rawInput = new TextEncoder().encode('clouddrop-integrity-check');
  const digest = await cm.hash(rawInput);
  assert.equal(digest, expectedSha256Hex('clouddrop-integrity-check'));
  assert.match(digest, /^[0-9a-f]{64}$/);

  const passwordHash = await cm.hashPasswordForServer('myPass!123', 'RM9988');
  assert.equal(passwordHash, expectedSha256Hex('myPass!123:RM9988:clouddrop'));
  assert.match(passwordHash, /^[0-9a-f]{64}$/);

  const challengeResp = await cm.calculateChallengeResponse(
    passwordHash,
    'nonce-xyz-42',
  );
  assert.equal(challengeResp, expectedSha256Hex(`${passwordHash}nonce-xyz-42`));
  assert.match(challengeResp, /^[0-9a-f]{64}$/);
});

test('SettingsMixin.getDeviceFingerprint delegates to cryptoManager.hash when identity is persistent', async () => {
  const originalPersistent = cryptoManager.identityPersistent;
  try {
    cryptoManager.identityPersistent = false;
    assert.equal(
      await SettingsMixin.getDeviceFingerprint({ deviceKey: 'DEVKEY123' }),
      null,
    );

    cryptoManager.identityPersistent = true;
    assert.equal(await SettingsMixin.getDeviceFingerprint({}), null);

    const fp = await SettingsMixin.getDeviceFingerprint({
      deviceKey: 'DEVKEY123',
    });
    assert.equal(fp, expectedSha256Hex('key:DEVKEY123'));
    assert.match(fp, /^[0-9a-f]{64}$/);
  } finally {
    cryptoManager.identityPersistent = originalPersistent;
  }
});
