/**
 * CloudDrop - Room authentication hardening tests
 *
 * Covers:
 * - Client: CryptoManager.hashPasswordForServer uses PBKDF2-SHA256 (>= 100,000 iterations)
 *   with a domain-separated salt distinct from deriveRoomKeyFromPassword, and no longer
 *   matches single-round SHA-256.
 * - Server: Room.handleAuth validates 64-char hex responses and compares digests using
 *   crypto.subtle.timingSafeEqual, accepting valid digests and cleanly rejecting
 *   mismatched or malformed responses without throwing RangeError.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, pbkdf2Sync, timingSafeEqual as nodeTimingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

import { cryptoManager } from '../public/js/crypto.js';

// ---- Shim Cloudflare Workers crypto.subtle.timingSafeEqual in Node ----
let timingSafeEqualCalls = [];
const originalTimingSafeEqual = crypto.subtle.timingSafeEqual;

if (typeof crypto.subtle.timingSafeEqual !== 'function') {
  Object.defineProperty(crypto.subtle, 'timingSafeEqual', {
    configurable: true,
    writable: true,
    value(a, b) {
      const viewA = ArrayBuffer.isView(a) ? new Uint8Array(a.buffer, a.byteOffset, a.byteLength) : new Uint8Array(a);
      const viewB = ArrayBuffer.isView(b) ? new Uint8Array(b.buffer, b.byteOffset, b.byteLength) : new Uint8Array(b);
      timingSafeEqualCalls.push({ aLen: viewA.byteLength, bLen: viewB.byteLength });
      return nodeTimingSafeEqual(viewA, viewB);
    },
  });
} else {
  Object.defineProperty(crypto.subtle, 'timingSafeEqual', {
    configurable: true,
    writable: true,
    value(a, b) {
      const viewA = ArrayBuffer.isView(a) ? new Uint8Array(a.buffer, a.byteOffset, a.byteLength) : new Uint8Array(a);
      const viewB = ArrayBuffer.isView(b) ? new Uint8Array(b.buffer, b.byteOffset, b.byteLength) : new Uint8Array(b);
      timingSafeEqualCalls.push({ aLen: viewA.byteLength, bLen: viewB.byteLength });
      return originalTimingSafeEqual.call(crypto.subtle, a, b);
    },
  });
}

// ---- Transpile and load src/room.ts ----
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
  const closed = [];
  return {
    readyState: 1,
    sent,
    closed,
    serializeAttachment(data) {
      attachment = structuredClone(data);
    },
    deserializeAttachment() {
      return attachment ? structuredClone(attachment) : null;
    },
    send(payload) {
      sent.push(JSON.parse(payload));
    },
    close(code, reason) {
      this.readyState = 3;
      closed.push({ code, reason });
    },
  };
}

async function createSecuredRoom(passwordHash, sockets, roomCode = 'SEC001') {
  const storage = new Map([['passwordHash', passwordHash]]);
  let pendingInit = null;
  const state = {
    blockConcurrencyWhile: (fn) => {
      pendingInit = fn();
      return pendingInit;
    },
    storage: {
      get: async (key) => storage.get(key),
      put: async (key, val) => storage.set(key, val),
      delete: async (key) => storage.delete(key),
      getAlarm: async () => null,
      setAlarm: async () => {},
      deleteAlarm: async () => {},
    },
    getWebSockets: () => sockets,
    getTags: () => [roomCode],
    setWebSocketAutoResponse: () => {},
  };
  const room = new Room(state, {});
  await pendingInit;
  return { room, storage };
}

// ============================================================================
// Client tests (public/js/crypto.js)
// ============================================================================

test('hashPasswordForServer uses PBKDF2-SHA256 (100,000 iterations) and does not match single-round SHA-256', async () => {
  const password = 'testpass123';
  const roomCode = 'SEC001';

  const actualHash = await cryptoManager.hashPasswordForServer(password, roomCode);
  assert.match(actualHash, /^[a-f0-9]{64}$/);

  const singleRoundSha256 = createHash('sha256')
    .update(`${password}:${roomCode}:clouddrop`)
    .digest('hex');
  assert.notEqual(actualHash, singleRoundSha256);

  const expectedPbkdf2 = pbkdf2Sync(
    password,
    `clouddrop-auth-${roomCode}`,
    100000,
    32,
    'sha256'
  ).toString('hex');
  assert.equal(actualHash, expectedPbkdf2);

  // Deterministic for identical inputs
  assert.equal(await cryptoManager.hashPasswordForServer(password, roomCode), actualHash);
});

test('hashPasswordForServer uses a domain-separated salt distinct from deriveRoomKeyFromPassword', async () => {
  const password = 'testpass123';
  const roomCode = 'SEC001';

  const authHash = await cryptoManager.hashPasswordForServer(password, roomCode);
  const roomKeySaltDerived = pbkdf2Sync(
    password,
    `clouddrop-room-${roomCode}`,
    100000,
    32,
    'sha256'
  ).toString('hex');

  assert.notEqual(authHash, roomKeySaltDerived);

  // Distinct across room codes and passwords
  const otherRoomHash = await cryptoManager.hashPasswordForServer(password, 'SEC002');
  const otherPassHash = await cryptoManager.hashPasswordForServer('otherpass123', roomCode);
  assert.notEqual(authHash, otherRoomHash);
  assert.notEqual(authHash, otherPassHash);
});

// ============================================================================
// Server tests (src/room.ts)
// ============================================================================

test('Room.handleAuth accepts valid challenge response using crypto.subtle.timingSafeEqual', async () => {
  const passwordHash = await cryptoManager.hashPasswordForServer('testpass123', 'SEC001');
  const nonce = 'nonce-valid-1234';
  const ws = createMockWebSocket({
    isAuthenticated: false,
    authChallenge: nonce,
    authAttempts: 0,
  });
  const { room } = await createSecuredRoom(passwordHash, [ws], 'SEC001');

  const response = await cryptoManager.calculateChallengeResponse(passwordHash, nonce);
  timingSafeEqualCalls = [];

  await room.webSocketMessage(ws, JSON.stringify({
    type: 'auth',
    data: { response },
  }));

  assert.equal(timingSafeEqualCalls.length, 1);
  assert.deepEqual(timingSafeEqualCalls[0], { aLen: 32, bLen: 32 });
  assert.equal(ws.sent.length, 1);
  assert.equal(ws.sent[0].type, 'auth-success');
  assert.equal(ws.deserializeAttachment().isAuthenticated, true);
  assert.equal(ws.deserializeAttachment().authChallenge, undefined);
});

test('Room.handleAuth rejects mismatched 64-char hex response via timingSafeEqual and rotates nonce', async () => {
  const passwordHash = await cryptoManager.hashPasswordForServer('testpass123', 'SEC001');
  const nonce = 'nonce-wrong-1234';
  const ws = createMockWebSocket({
    isAuthenticated: false,
    authChallenge: nonce,
    authAttempts: 0,
  });
  const { room } = await createSecuredRoom(passwordHash, [ws], 'SEC001');

  const wrongResponse = '0'.repeat(64);
  timingSafeEqualCalls = [];

  await room.webSocketMessage(ws, JSON.stringify({
    type: 'auth',
    data: { response: wrongResponse },
  }));

  assert.equal(timingSafeEqualCalls.length, 1);
  assert.deepEqual(timingSafeEqualCalls[0], { aLen: 32, bLen: 32 });
  assert.equal(ws.sent.length, 1);
  assert.equal(ws.sent[0].type, 'error');
  assert.equal(ws.sent[0].error, 'PASSWORD_INCORRECT');
  assert.ok(ws.sent[0].data?.nonce);
  assert.notEqual(ws.sent[0].data.nonce, nonce);
  assert.equal(ws.deserializeAttachment().isAuthenticated, false);
  assert.equal(ws.deserializeAttachment().authAttempts, 1);
});

test('Room.handleAuth rejects malformed or wrong-length auth responses without throwing RangeError', async () => {
  const passwordHash = await cryptoManager.hashPasswordForServer('testpass123', 'SEC001');
  const malformedPayloads = [
    { response: '' },
    { response: 'abcd' },
    { response: 'a'.repeat(62) },
    { response: 'a'.repeat(66) },
    { response: 'z'.repeat(64) },
    { response: null },
    { response: 12345 },
    { response: {} },
    null,
    undefined,
  ];

  for (const data of malformedPayloads) {
    const nonce = 'nonce-malformed-1234';
    const ws = createMockWebSocket({
      isAuthenticated: false,
      authChallenge: nonce,
      authAttempts: 0,
    });
    const { room } = await createSecuredRoom(passwordHash, [ws], 'SEC001');

    timingSafeEqualCalls = [];
    await room.webSocketMessage(ws, JSON.stringify({
      type: 'auth',
      data,
    }));

    assert.equal(
      timingSafeEqualCalls.length,
      0,
      `timingSafeEqual must not be called for malformed payload ${JSON.stringify(data)}`
    );
    assert.equal(ws.sent.length, 1);
    assert.equal(ws.sent[0].type, 'error');
    assert.equal(ws.sent[0].error, 'PASSWORD_INCORRECT');
    assert.equal(ws.deserializeAttachment().isAuthenticated, false);
  }
});
