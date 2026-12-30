/**
 * CloudDrop - Regression tests for mandatory E2EE text decryption
 * Covers WebRTCManager.handleMessage (P2P) and WebRTCManager.handleRelayData (relay)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { WebRTCManager } from '../public/js/webrtc.js';
import { cryptoManager } from '../public/js/crypto.js';
import { i18n } from '../public/js/i18n.js';

/**
 * Helper: set up a peer ECDH keypair and establish shared secret on cryptoManager
 */
async function setupPeerSharedSecret(peerId) {
  await cryptoManager.generateKeyPair();
  const peerKeyPair = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveKey', 'deriveBits'],
  );
  const peerPubSpki = await crypto.subtle.exportKey(
    'spki',
    peerKeyPair.publicKey,
  );
  await cryptoManager.importPeerPublicKey(
    peerId,
    cryptoManager.arrayBufferToBase64(peerPubSpki),
  );
}

function createWebRTCWithCollector() {
  const received = [];
  const webrtc = new WebRTCManager({ send: () => {} });
  webrtc.onTextReceived = (peerId, content) =>
    received.push({ peerId, content });
  return { webrtc, received };
}

test('drops unencrypted text frames (isEncrypted: false) on both P2P and relay with room password set', async () => {
  const senderPeerId = 'peer-unencrypted-room';
  try {
    await cryptoManager.generateKeyPair();
    await cryptoManager.setRoomPassword('test-room-secret', 'E2EET1');
    assert.equal(cryptoManager.hasSharedSecret(senderPeerId), false);
    assert.equal(cryptoManager.hasRoomPassword(), true);

    const { webrtc, received } = createWebRTCWithCollector();

    await webrtc.handleRelayData(senderPeerId, {
      type: 'text',
      isEncrypted: false,
      content: 'TEST_UNENCRYPTED_MARKER_RELAY',
    });
    await webrtc.handleMessage(
      senderPeerId,
      JSON.stringify({
        type: 'text',
        isEncrypted: false,
        content: 'TEST_UNENCRYPTED_MARKER_P2P',
      }),
    );

    assert.equal(received.length, 0);
  } finally {
    cryptoManager.clearRoomPassword();
    cryptoManager.removePeer(senderPeerId);
  }
});

test('drops text frames with omitted or non-boolean-true isEncrypted on P2P and relay', async () => {
  const peerId = 'peer-missing-flag';
  try {
    await setupPeerSharedSecret(peerId);
    const { webrtc, received } = createWebRTCWithCollector();

    const invalidPayloads = [
      { type: 'text', content: 'omitted-flag' },
      { type: 'text', isEncrypted: undefined, content: 'undefined-flag' },
      { type: 'text', isEncrypted: null, content: 'null-flag' },
      { type: 'text', isEncrypted: 1, content: 'numeric-truthy-flag' },
      { type: 'text', isEncrypted: 'true', content: 'string-truthy-flag' },
      { type: 'text', isEncrypted: {}, content: 'object-truthy-flag' },
    ];

    for (const payload of invalidPayloads) {
      await webrtc.handleMessage(peerId, JSON.stringify(payload));
      await webrtc.handleRelayData(peerId, payload);
    }

    assert.equal(received.length, 0);
  } finally {
    cryptoManager.removePeer(peerId);
  }
});

test('drops text frames with non-string content even when isEncrypted is true', async () => {
  const peerId = 'peer-non-string';
  try {
    await setupPeerSharedSecret(peerId);
    const { webrtc, received } = createWebRTCWithCollector();

    const nonStringContents = [
      null,
      undefined,
      42,
      true,
      { nested: 'obj' },
      ['arr'],
    ];
    for (const content of nonStringContents) {
      const payload = { type: 'text', isEncrypted: true, content };
      await webrtc.handleMessage(peerId, JSON.stringify(payload));
      await webrtc.handleRelayData(peerId, payload);
    }

    assert.equal(received.length, 0);
  } finally {
    cryptoManager.removePeer(peerId);
  }
});

test('decrypts valid E2EE text payloads without room password on P2P and relay', async () => {
  const peerId = 'peer-valid-ecdh';
  try {
    cryptoManager.clearRoomPassword();
    await setupPeerSharedSecret(peerId);
    const { webrtc, received } = createWebRTCWithCollector();

    const p2pPlaintext = 'Hello P2P E2EE';
    const p2pCiphertext = await cryptoManager.encryptText(peerId, p2pPlaintext);
    await webrtc.handleMessage(
      peerId,
      JSON.stringify({
        type: 'text',
        isEncrypted: true,
        content: p2pCiphertext,
      }),
    );

    const relayPlaintext = 'Hello Relay E2EE';
    const relayCiphertext = await cryptoManager.encryptText(
      peerId,
      relayPlaintext,
    );
    await webrtc.handleRelayData(peerId, {
      type: 'text',
      isEncrypted: true,
      content: relayCiphertext,
    });

    assert.deepEqual(received, [
      { peerId, content: p2pPlaintext },
      { peerId, content: relayPlaintext },
    ]);
  } finally {
    cryptoManager.clearRoomPassword();
    cryptoManager.removePeer(peerId);
  }
});

test('decrypts valid E2EE text payloads with room password on P2P and relay', async () => {
  const peerId = 'peer-valid-room-pw';
  try {
    await setupPeerSharedSecret(peerId);
    await cryptoManager.setRoomPassword('s3cr3t-room-pass', 'ROOM99');
    const { webrtc, received } = createWebRTCWithCollector();

    const p2pPlaintext = 'Dual-layer P2P message';
    const p2pCiphertext = await cryptoManager.encryptText(peerId, p2pPlaintext);
    await webrtc.handleMessage(
      peerId,
      JSON.stringify({
        type: 'text',
        isEncrypted: true,
        content: p2pCiphertext,
      }),
    );

    const relayPlaintext = 'Dual-layer Relay message';
    const relayCiphertext = await cryptoManager.encryptText(
      peerId,
      relayPlaintext,
    );
    await webrtc.handleRelayData(peerId, {
      type: 'text',
      isEncrypted: true,
      content: relayCiphertext,
    });

    assert.deepEqual(received, [
      { peerId, content: p2pPlaintext },
      { peerId, content: relayPlaintext },
    ]);
  } finally {
    cryptoManager.clearRoomPassword();
    cryptoManager.removePeer(peerId);
  }
});

test('preserves undecryptable fallback for isEncrypted: true frames that fail decryption', async () => {
  const peerId = 'peer-undecryptable';
  try {
    await setupPeerSharedSecret(peerId);
    await cryptoManager.setRoomPassword('room-secret', 'ROOM88');
    const { webrtc, received } = createWebRTCWithCollector();

    await webrtc.handleMessage(
      peerId,
      JSON.stringify({
        type: 'text',
        isEncrypted: true,
        content: 'not-valid-ciphertext-base64!!!',
      }),
    );

    await webrtc.handleRelayData(peerId, {
      type: 'text',
      isEncrypted: true,
      content: 'not-valid-ciphertext-base64!!!',
    });

    assert.deepEqual(received, [
      { peerId, content: i18n.t('chat.undecryptable') },
      { peerId, content: i18n.t('chat.undecryptableRelay') },
    ]);
  } finally {
    cryptoManager.clearRoomPassword();
    cryptoManager.removePeer(peerId);
  }
});

test('handles malformed JSON in handleMessage and null/non-object data in handleRelayData without rejecting', async () => {
  const peerId = 'peer-malformed';
  const { webrtc, received } = createWebRTCWithCollector();

  await assert.doesNotReject(() =>
    webrtc.handleMessage(peerId, '{invalid-json'),
  );
  await assert.doesNotReject(() => webrtc.handleMessage(peerId, 'null'));
  await assert.doesNotReject(() => webrtc.handleMessage(peerId, '123'));

  await assert.doesNotReject(() => webrtc.handleRelayData(peerId, null));
  await assert.doesNotReject(() => webrtc.handleRelayData(peerId, undefined));
  await assert.doesNotReject(() =>
    webrtc.handleRelayData(peerId, 'not-an-object'),
  );

  assert.equal(received.length, 0);
  assert.equal(webrtc.relayMode.get(peerId), undefined);
});
