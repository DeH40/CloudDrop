/**
 * CloudDrop - Unit tests for persistent paired-device secret rooms
 *
 * Covers:
 * - Server (src/room.ts):
 *   - Short-lived pairing handshake (pair-init -> pair-join -> pair-confirm)
 *   - Zero Durable Object storage writes of plaintext secrets
 *   - Single-use enforcement (second joiner rejected after consumption)
 *   - 5-minute TTL expiry and alarm cleanup
 *   - Paired secret room forbids set-password and forwards unpair notifications
 * - Client (public/js/crypto.js, public/js/pairing.js, public/js/settings.js):
 *   - 256-bit secret generation & deterministic room hash derivation
 *   - Paired-room peers use ECDH + AES-256-GCM independent of manual room password
 *   - Paired auto-accept requires matching deviceKey + autoAccept=true
 *   - Key-change detection checks pinned paired device keys
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

// Minimal DOM stub for importing frontend modules
globalThis.document = globalThis.document || {
  body: { style: {} },
  createElement: () => ({
    classList: { add() {}, remove() {}, contains: () => false, toggle() {} },
    appendChild() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    dataset: {},
    style: {},
  }),
  getElementById: () => null,
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener: () => {},
};

const cryptoMod = await import('../public/js/crypto.js');
const { PairingMixin } = await import('../public/js/pairing.js');
const { SettingsMixin } = await import('../public/js/settings.js');
const { PAIRING } = await import('../public/js/config.js');

// Transpile and load src/room.ts
globalThis.WebSocketRequestResponsePair = class WebSocketRequestResponsePair {
  constructor(req, res) {
    this.request = req;
    this.response = res;
  }
};

const roomTsPath = fileURLToPath(new URL('../src/room.ts', import.meta.url));
const roomSource = readFileSync(roomTsPath, 'utf8');
const transpiled = ts.transpileModule(roomSource, {
  compilerOptions: {
    module: ts.ModuleKind.ESNext,
    target: ts.ScriptTarget.ES2022,
  },
}).outputText;

const roomModule = await import(
  `data:text/javascript;base64,${Buffer.from(transpiled, 'utf8').toString('base64')}`
);
const { Room } = roomModule;

function createMockWebSocket(initialAttachment = null) {
  let attachment = initialAttachment ? structuredClone(initialAttachment) : null;
  const sent = [];
  let closed = false;
  let closeCode = null;
  return {
    readyState: 1,
    sent,
    get closed() { return closed; },
    get closeCode() { return closeCode; },
    serializeAttachment(data) {
      attachment = structuredClone(data);
    },
    deserializeAttachment() {
      return attachment ? structuredClone(attachment) : null;
    },
    send(payload) {
      sent.push(JSON.parse(payload));
    },
    close(code = 1000) {
      closed = true;
      closeCode = code;
      this.readyState = 3;
    },
  };
}

function createRoomWithSockets(sockets, roomCode = 'pair-code-123456') {
  const storage = new Map();
  const putCalls = [];
  const alarmCalls = [];
  const state = {
    blockConcurrencyWhile: (fn) => fn(),
    storage: {
      get: async (key) => storage.get(key),
      put: async (key, val) => {
        putCalls.push({ key, val });
        storage.set(key, val);
      },
      delete: async (key) => storage.delete(key),
      getAlarm: async () => null,
      setAlarm: async (tsVal) => { alarmCalls.push(tsVal); },
      deleteAlarm: async () => {},
    },
    getWebSockets: () => sockets.filter((s) => s.readyState === 1),
    getTags: () => [roomCode],
    setWebSocketAutoResponse: () => {},
  };
  return { room: new Room(state, {}), storage, putCalls, alarmCalls };
}

// ============================================================================
// Server Room Pairing & Secret Room Tests
// ============================================================================

test('Room pairing handshake succeeds once, relays encrypted payload, and never writes secrets to DO storage', async () => {
  const wsInit = createMockWebSocket({
    id: 'init-1',
    name: '',
    deviceType: 'desktop',
    browserInfo: '',
    deviceKey: '',
    joined: false,
    msgCount: 0,
    msgResetAt: Date.now(),
    roomMode: 'pairing',
    pairRole: 'initiator',
  });
  const wsJoin = createMockWebSocket({
    id: 'join-1',
    name: '',
    deviceType: 'mobile',
    browserInfo: '',
    deviceKey: '',
    joined: false,
    msgCount: 0,
    msgResetAt: Date.now(),
    roomMode: 'pairing',
    pairRole: 'joiner',
  });

  const { room, putCalls, alarmCalls } = createRoomWithSockets([wsInit, wsJoin], 'pair-code-482910');

  // 1. Initiator registers pairing session
  await room.webSocketMessage(wsInit, JSON.stringify({
    type: 'pair-init',
    data: { name: 'MacBook Pro', deviceType: 'desktop', browserInfo: 'Chrome', deviceKey: 'KEY_INIT' },
  }));

  const readyMsg = wsInit.sent.find((m) => m.type === 'pair-ready');
  assert.ok(readyMsg, 'initiator should receive pair-ready');
  assert.ok(readyMsg.data.expiresAt > Date.now(), 'expiresAt should be in the future');
  assert.equal(alarmCalls.length, 1, 'expiry alarm should be scheduled');

  // 2. Joiner connects with ephemeral public key
  await room.webSocketMessage(wsJoin, JSON.stringify({
    type: 'pair-join',
    data: {
      name: 'iPhone 16',
      deviceType: 'mobile',
      browserInfo: 'Safari',
      deviceKey: 'KEY_JOIN',
      publicKey: 'SPKI_JOIN',
    },
  }));

  const reqMsg = wsInit.sent.find((m) => m.type === 'pair-request');
  assert.ok(reqMsg, 'initiator should receive pair-request');
  assert.equal(reqMsg.data.name, 'iPhone 16');
  assert.equal(reqMsg.data.deviceType, 'mobile');
  assert.equal(reqMsg.data.deviceKey, 'KEY_JOIN');

  // 3. Initiator confirms with encrypted secret payload
  await room.webSocketMessage(wsInit, JSON.stringify({
    type: 'pair-confirm',
    data: {
      encryptedSecret: 'base64ciphertext==',
      iv: 'base64iv==',
    },
  }));

  const confirmedMsg = wsJoin.sent.find((m) => m.type === 'pair-confirmed');
  assert.ok(confirmedMsg, 'joiner should receive pair-confirmed');
  assert.equal(confirmedMsg.data.encryptedSecret, 'base64ciphertext==');
  assert.equal(confirmedMsg.data.iv, 'base64iv==');

  const completeMsg = wsInit.sent.find((m) => m.type === 'pair-complete');
  assert.ok(completeMsg, 'initiator should receive pair-complete');

  // Sockets should be closed immediately after single-use handoff
  assert.equal(wsInit.closed, true, 'initiator pairing socket should close after handoff');
  assert.equal(wsJoin.closed, true, 'joiner pairing socket should close after handoff');

  // Critical security invariant: NO plaintext or encrypted secrets persisted in DO storage
  assert.equal(putCalls.length, 0, 'DO storage.put must NEVER be called during pairing handshake');

  // 4. Single-use enforcement: another joiner trying the same code must be rejected
  const wsJoin2 = createMockWebSocket({
    id: 'join-2',
    name: '',
    deviceType: 'desktop',
    browserInfo: '',
    deviceKey: '',
    joined: false,
    msgCount: 0,
    msgResetAt: Date.now(),
    roomMode: 'pairing',
    pairRole: 'joiner',
  });
  await room.webSocketMessage(wsJoin2, JSON.stringify({
    type: 'pair-join',
    data: { name: 'Attacker', deviceType: 'desktop', deviceKey: 'KEY_BAD' },
  }));
  const errMsg = wsJoin2.sent.find((m) => m.type === 'error');
  assert.ok(errMsg, 'second joiner must receive error');
  assert.equal(errMsg.error, 'PAIR_CODE_INVALID');
});

test('Room pairing expires after 5-minute TTL and rejects late joins', async () => {
  const wsInit = createMockWebSocket({
    id: 'init-exp',
    name: 'Laptop',
    deviceType: 'desktop',
    browserInfo: 'Chrome',
    deviceKey: 'KEY_A',
    joined: false,
    msgCount: 0,
    msgResetAt: Date.now(),
    roomMode: 'pairing',
    pairRole: 'initiator',
    pairExpiresAt: Date.now() - 1000, // already expired
  });
  const wsJoin = createMockWebSocket({
    id: 'join-exp',
    name: '',
    deviceType: 'mobile',
    browserInfo: '',
    deviceKey: '',
    joined: false,
    msgCount: 0,
    msgResetAt: Date.now(),
    roomMode: 'pairing',
    pairRole: 'joiner',
  });

  const { room } = createRoomWithSockets([wsInit, wsJoin], 'pair-code-999999');

  await room.webSocketMessage(wsJoin, JSON.stringify({
    type: 'pair-join',
    data: { name: 'LatePhone', deviceType: 'mobile', deviceKey: 'KEY_B' },
  }));

  const errMsg = wsJoin.sent.find((m) => m.type === 'error');
  assert.ok(errMsg, 'late joiner should receive error');
  assert.equal(errMsg.error, 'PAIR_CODE_EXPIRED');
  assert.equal(wsJoin.closed, true);
});

test('Room paired secret mode forbids set-password and relays unpair notifications', async () => {
  const wsA = createMockWebSocket({
    id: 'peer-a',
    name: '',
    deviceType: 'desktop',
    browserInfo: '',
    deviceKey: '',
    joined: false,
    msgCount: 0,
    msgResetAt: Date.now(),
    roomMode: 'paired',
  });
  const wsB = createMockWebSocket({
    id: 'peer-b',
    name: '',
    deviceType: 'mobile',
    browserInfo: '',
    deviceKey: '',
    joined: false,
    msgCount: 0,
    msgResetAt: Date.now(),
    roomMode: 'paired',
  });

  const { room } = createRoomWithSockets([wsA, wsB], 'pair-abcdef0123456789abcdef0123456789');

  await room.webSocketMessage(wsA, JSON.stringify({
    type: 'join',
    data: { name: 'DeviceA', deviceType: 'desktop', deviceKey: 'KEY_A' },
  }));
  await room.webSocketMessage(wsB, JSON.stringify({
    type: 'join',
    data: { name: 'DeviceB', deviceType: 'mobile', deviceKey: 'KEY_B' },
  }));

  // Attempting set-password in a paired room must fail
  await room.webSocketMessage(wsA, JSON.stringify({
    type: 'set-password',
    data: { passwordHash: 'a'.repeat(64) },
  }));
  const pwdErr = wsA.sent.find((m) => m.type === 'error');
  assert.ok(pwdErr);
  assert.equal(pwdErr.error, 'FORBIDDEN');

  // Unpair broadcast reaches peer B
  await room.webSocketMessage(wsA, JSON.stringify({
    type: 'unpair',
    data: {},
  }));
  const unpairMsg = wsB.sent.find((m) => m.type === 'unpair');
  assert.ok(unpairMsg, 'peer B should receive unpair message');
  assert.equal(unpairMsg.from, wsA.deserializeAttachment().id);
});

// ============================================================================
// Client Crypto, Pairing & Verification Tests
// ============================================================================

test('generatePairingSecret and derivePairedRoomHash produce valid, deterministic formats', async () => {
  const secret1 = cryptoMod.generatePairingSecret();
  const secret2 = cryptoMod.generatePairingSecret();

  assert.match(secret1, /^[0-9a-f]{64}$/, 'secret must be 256-bit (64 hex chars)');
  assert.notEqual(secret1, secret2, 'generated secrets must be unique');

  const hash1a = await cryptoMod.derivePairedRoomHash(secret1);
  const hash1b = await cryptoMod.derivePairedRoomHash(secret1);
  const hash2 = await cryptoMod.derivePairedRoomHash(secret2);

  assert.match(hash1a, /^[0-9a-f]{32}$/, 'room hash must be 32 lowercase hex chars');
  assert.equal(hash1a, hash1b, 'room hash derivation must be deterministic');
  assert.notEqual(hash1a, hash2, 'distinct secrets must derive distinct room hashes');
  assert.equal(PAIRING.MAX_PAIRED_DEVICES, 10);
});

test('CryptoManager paired-room peer uses ECDH + AES-256-GCM independently of manual room password', async () => {
  const alice = new cryptoMod.CryptoManager();
  const bob = new cryptoMod.CryptoManager();
  const alicePub = await alice.exportPublicKey();
  const bobPub = await bob.exportPublicKey();

  // Alice is also in a password-protected manual room, while Bob is on a paired secret room
  await alice.setRoomPassword('manual-room-secret', 'MAN123');
  alice.setPeerPairedRoom('bob', true);

  await alice.importPeerPublicKey('bob', bobPub);
  await bob.importPeerPublicKey('alice', alicePub);

  const encrypted = await alice.encryptText('bob', 'hello paired peer');
  // Bob has NO manual room password, yet decryption succeeds because paired-room peers use ECDH+AES-256-GCM directly
  const decrypted = await bob.decryptText('alice', encrypted);
  assert.equal(decrypted, 'hello paired peer');
});

test('isPairedAutoAccept requires autoAccept=true AND matching deviceKey', () => {
  const ctx = {
    pairedDevices: new Map([
      ['hash1', { secretHash: 'hash1', name: 'Phone', deviceKey: 'KEY_MATCH', autoAccept: true }],
      ['hash2', { secretHash: 'hash2', name: 'Tablet', deviceKey: 'KEY_OFF', autoAccept: false }],
    ]),
    getPairedDeviceForPeer: PairingMixin.getPairedDeviceForPeer,
  };

  assert.equal(
    PairingMixin.isPairedAutoAccept.call(ctx, { deviceKey: 'KEY_MATCH' }),
    true,
    'should auto-accept when paired record has autoAccept=true and matching deviceKey'
  );
  assert.equal(
    PairingMixin.isPairedAutoAccept.call(ctx, { deviceKey: 'KEY_OFF' }),
    false,
    'should not auto-accept when autoAccept is false'
  );
  assert.equal(
    PairingMixin.isPairedAutoAccept.call(ctx, { deviceKey: 'KEY_UNKNOWN' }),
    false,
    'should not auto-accept unknown deviceKey'
  );
});

test('detectKeyChange flags mismatched deviceKey on paired devices', async () => {
  const ctx = {
    trustedDevices: new Map(),
    pairedDevices: new Map([
      ['hash1', { secretHash: 'hash1', name: 'My iPad', deviceKey: 'PINNED_KEY_123', autoAccept: true }],
    ]),
    getDeviceFingerprint: async (peer) => peer.deviceKey || null,
  };

  // Same key -> no change
  assert.equal(
    await SettingsMixin.detectKeyChange.call(ctx, { name: 'My iPad', deviceKey: 'PINNED_KEY_123', secretHash: 'hash1' }),
    false
  );
  // Different key on same paired secret room -> key change detected!
  assert.equal(
    await SettingsMixin.detectKeyChange.call(ctx, { name: 'My iPad', deviceKey: 'SPOOFED_KEY_999', secretHash: 'hash1' }),
    true
  );
});
