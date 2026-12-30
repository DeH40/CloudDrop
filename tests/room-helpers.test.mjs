/**
 * CloudDrop - Unit tests for consolidated Room helpers
 *
 * Covers:
 * - forwardToPeer: all 10 forwarded message types, missing target, unjoined sender, unknown target
 * - cleanupSocket: peerWsCache & tracking map cleanup on webSocketError/webSocketClose,
 *   stale socket eviction guard, and leaveNotified deduplication
 * - hasAuthenticatedPeer: alarm() and handleLeave() behavior with and without authenticated peers
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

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

const { Room } = await import(
  `data:text/javascript;base64,${Buffer.from(transpiled, 'utf8').toString('base64')}`
);

function createMockWebSocket(initialAttachment = null) {
  let attachment = initialAttachment
    ? structuredClone(initialAttachment)
    : null;
  const sent = [];
  const closeCalls = [];
  return {
    readyState: 1,
    sent,
    closeCalls,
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
      closeCalls.push({ code, reason });
    },
  };
}

async function createRoomWithSockets(
  sockets,
  { roomCode = 'TEST01', passwordHash = null } = {},
) {
  const storage = new Map();
  if (passwordHash !== null) {
    storage.set('passwordHash', passwordHash);
  }
  const alarms = [];
  let currentAlarm = null;
  const pendingInit = [];

  const state = {
    blockConcurrencyWhile(fn) {
      const p = Promise.resolve().then(fn);
      pendingInit.push(p);
      return p;
    },
    storage: {
      get: async (key) => storage.get(key),
      put: async (key, val) => storage.set(key, val),
      delete: async (key) => storage.delete(key),
      getAlarm: async () => currentAlarm,
      setAlarm: async (tsVal) => {
        currentAlarm = tsVal;
        alarms.push(tsVal);
      },
      deleteAlarm: async () => {
        currentAlarm = null;
      },
    },
    getWebSockets: () => sockets,
    getTags: () => [roomCode],
    setWebSocketAutoResponse: () => {},
  };

  const room = new Room(state, {});
  await Promise.all(pendingInit);
  return { room, storage, alarms, getAlarm: () => currentAlarm };
}

// ============================================================================
// 1. forwardToPeer tests
// ============================================================================

test('forwardToPeer forwards all ten peer-to-peer message types with sender peerId', async () => {
  const wsA = createMockWebSocket();
  const wsB = createMockWebSocket();
  const { room } = await createRoomWithSockets([wsA, wsB]);

  await room.webSocketMessage(
    wsA,
    JSON.stringify({ type: 'join', data: { name: 'Alice' } }),
  );
  await room.webSocketMessage(
    wsB,
    JSON.stringify({ type: 'join', data: { name: 'Bob' } }),
  );

  const peerAId = wsA.deserializeAttachment().id;
  const peerBId = wsB.deserializeAttachment().id;
  wsB.sent.length = 0;

  const forwardedTypes = [
    'offer',
    'answer',
    'ice-candidate',
    'identity-challenge',
    'identity-response',
    'relay-data',
    'key-exchange',
    'file-request',
    'file-response',
    'file-cancel',
  ];

  for (const type of forwardedTypes) {
    const payload = { sample: type };
    await room.webSocketMessage(
      wsA,
      JSON.stringify({ type, to: peerBId, data: payload }),
    );
  }

  assert.equal(wsB.sent.length, forwardedTypes.length);
  for (let i = 0; i < forwardedTypes.length; i++) {
    assert.deepEqual(wsB.sent[i], {
      type: forwardedTypes[i],
      from: peerAId,
      data: { sample: forwardedTypes[i] },
    });
  }
});

test('forwardToPeer ignores messages missing target, from unjoined sender, or targeting unknown peer', async () => {
  const wsUnjoined = createMockWebSocket();
  const wsA = createMockWebSocket();
  const wsB = createMockWebSocket();
  const { room } = await createRoomWithSockets([wsUnjoined, wsA, wsB]);

  await room.webSocketMessage(
    wsA,
    JSON.stringify({ type: 'join', data: { name: 'Alice' } }),
  );
  await room.webSocketMessage(
    wsB,
    JSON.stringify({ type: 'join', data: { name: 'Bob' } }),
  );
  const peerBId = wsB.deserializeAttachment().id;
  wsB.sent.length = 0;

  // Missing `to`
  await room.webSocketMessage(
    wsA,
    JSON.stringify({ type: 'offer', data: { sdp: 'x' } }),
  );
  // Unjoined sender (no attachment.id)
  await room.webSocketMessage(
    wsUnjoined,
    JSON.stringify({ type: 'offer', to: peerBId, data: { sdp: 'y' } }),
  );
  // Unknown target peer
  await room.webSocketMessage(
    wsA,
    JSON.stringify({
      type: 'file-request',
      to: 'nonexistent-peer',
      data: { fileId: '1' },
    }),
  );

  assert.equal(wsB.sent.length, 0);
});

// ============================================================================
// 2. cleanupSocket tests (webSocketError & webSocketClose)
// ============================================================================

test('webSocketError prunes peerWsCache, clears per-socket maps, and broadcasts peer-left once', async () => {
  const wsA = createMockWebSocket();
  const wsB = createMockWebSocket();
  const { room } = await createRoomWithSockets([wsA, wsB]);

  await room.webSocketMessage(
    wsA,
    JSON.stringify({ type: 'join', data: { name: 'Alice' } }),
  );
  await room.webSocketMessage(
    wsB,
    JSON.stringify({ type: 'join', data: { name: 'Bob' } }),
  );

  const peerAId = wsA.deserializeAttachment().id;
  const peerBId = wsB.deserializeAttachment().id;

  // Populate relayByteBudget and relayDropWarn on wsA
  await room.webSocketMessage(
    wsA,
    JSON.stringify({ type: 'relay-data', to: peerBId, data: 'chunk' }),
  );
  room.relayDropWarn.set(wsA, Date.now());
  assert.equal(room.messageRateLimits.has(wsA), true);
  assert.equal(room.relayByteBudget.has(wsA), true);
  assert.equal(room.relayDropWarn.has(wsA), true);
  assert.equal(room.peerWsCache.get(peerAId), wsA);

  wsA.sent.length = 0;
  wsB.sent.length = 0;

  // Trigger socket error on wsA
  wsA.readyState = 3;
  await room.webSocketError(wsA, new Error('connection reset'));

  // Per-socket maps and peerWsCache must be cleaned up
  assert.equal(room.messageRateLimits.has(wsA), false);
  assert.equal(room.relayByteBudget.has(wsA), false);
  assert.equal(room.relayDropWarn.has(wsA), false);
  assert.equal(room.peerWsCache.has(peerAId), false);

  // Forwarding to peerAId must not reach the errored socket
  await room.webSocketMessage(
    wsB,
    JSON.stringify({ type: 'offer', to: peerAId, data: { sdp: 'late' } }),
  );
  assert.equal(wsA.sent.length, 0);

  // peer-left was broadcast to wsB
  assert.deepEqual(
    wsB.sent.filter((m) => m.type === 'peer-left'),
    [{ type: 'peer-left', data: { id: peerAId } }],
  );

  // Subsequent webSocketClose on the same socket must not duplicate peer-left
  await room.webSocketClose(wsA, 1006, 'abnormal', false);
  assert.equal(wsB.sent.filter((m) => m.type === 'peer-left').length, 1);
});

test('cleanupSocket does not evict a newer socket bound to the same peerId in peerWsCache', async () => {
  const wsOld = createMockWebSocket();
  const wsNew = createMockWebSocket();
  const { room } = await createRoomWithSockets([wsOld, wsNew]);

  await room.webSocketMessage(
    wsOld,
    JSON.stringify({ type: 'join', data: { name: 'Alice' } }),
  );
  const sharedPeerId = wsOld.deserializeAttachment().id;

  // Simulate a newer socket taking ownership of the same peerId in cache
  wsNew.serializeAttachment({
    id: sharedPeerId,
    name: 'Alice',
    isAuthenticated: true,
  });
  room.peerWsCache.set(sharedPeerId, wsNew);

  wsOld.readyState = 3;
  await room.webSocketError(wsOld, new Error('stale socket error'));

  assert.equal(room.peerWsCache.get(sharedPeerId), wsNew);
});

// ============================================================================
// 3. hasAuthenticatedPeer tests (handleLeave & alarm)
// ============================================================================

test('handleLeave schedules inactivity alarm only when no authenticated peers remain in password-protected room', async () => {
  const wsAuth1 = createMockWebSocket({
    id: 'peer-auth-1',
    isAuthenticated: true,
  });
  const wsAuth2 = createMockWebSocket({
    id: 'peer-auth-2',
    isAuthenticated: true,
  });
  const wsUnauth = createMockWebSocket({
    id: 'peer-unauth',
    isAuthenticated: false,
  });
  const sockets = [wsAuth1, wsAuth2, wsUnauth];

  const { room, alarms } = await createRoomWithSockets(sockets, {
    passwordHash: 'a'.repeat(64),
  });
  // Clear initial alarm scheduled by constructor
  alarms.length = 0;

  // First authenticated peer leaves while wsAuth2 is still authenticated -> no alarm scheduled
  wsAuth1.readyState = 3;
  await room.webSocketClose(wsAuth1, 1000, 'bye', true);
  assert.equal(alarms.length, 0);

  // Second authenticated peer leaves; only wsUnauth remains -> alarm must be scheduled
  wsAuth2.readyState = 3;
  await room.webSocketClose(wsAuth2, 1000, 'bye', true);
  assert.equal(alarms.length, 1);
});

test('alarm destroys password-protected room when only unauthenticated peers remain, and preserves it when an authenticated peer is present', async () => {
  const passwordHash = 'b'.repeat(64);

  // Case 1: Authenticated peer is present -> room preserved
  const wsAuth = createMockWebSocket({
    id: 'peer-auth',
    isAuthenticated: true,
  });
  const wsUnauth1 = createMockWebSocket({
    id: 'peer-unauth-1',
    isAuthenticated: false,
  });
  const roomWithAuth = await createRoomWithSockets([wsAuth, wsUnauth1], {
    passwordHash,
  });

  await roomWithAuth.room.alarm();
  assert.equal(roomWithAuth.storage.get('passwordHash'), passwordHash);
  assert.equal(wsAuth.closeCalls.length, 0);
  assert.equal(wsUnauth1.closeCalls.length, 0);

  // Case 2: Only unauthenticated peer remains -> room destroyed and sockets closed with 4000
  const wsUnauth2 = createMockWebSocket({
    id: 'peer-unauth-2',
    isAuthenticated: false,
  });
  const roomWithoutAuth = await createRoomWithSockets([wsUnauth2], {
    passwordHash,
  });

  await roomWithoutAuth.room.alarm();
  assert.equal(roomWithoutAuth.storage.has('passwordHash'), false);
  assert.deepEqual(wsUnauth2.closeCalls, [
    { code: 4000, reason: 'Room destroyed due to inactivity' },
  ]);
});
