/**
 * CloudDrop - Regression tests for WebSocket attachment caching and peerWsCache pruning
 *
 * Covers:
 * - Zero deserializeAttachment() calls on warm relay-data, signaling, key-exchange,
 *   file-*, name-changed, and join (including duplicate join)
 * - At most one deserializeAttachment() call per socket after hibernation wake
 * - Public room disconnect skips getActivePeers() / getWebSockets() scans
 * - webSocketError prunes peerWsCache and deduplicates peer-left with webSocketClose
 * - getActivePeers() prunes closed sockets from peerWsCache
 * - Secure room auth, warm messages, and inactivity alarm scheduling on leave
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

const roomModule = await import(
  `data:text/javascript;base64,${Buffer.from(transpiled, 'utf8').toString('base64')}`
);
const { Room } = roomModule;

function createMockWebSocket(initialAttachment = null) {
  let attachment = initialAttachment ? structuredClone(initialAttachment) : null;
  const sent = [];
  const ws = {
    readyState: 1,
    sent,
    deserializeCount: 0,
    serializeCount: 0,
    resetCounts() {
      this.deserializeCount = 0;
      this.serializeCount = 0;
    },
    peekAttachment() {
      return attachment ? structuredClone(attachment) : null;
    },
    serializeAttachment(data) {
      this.serializeCount += 1;
      attachment = structuredClone(data);
    },
    deserializeAttachment() {
      this.deserializeCount += 1;
      return attachment ? structuredClone(attachment) : null;
    },
    send(payload) {
      sent.push(JSON.parse(payload));
    },
    close() {
      this.readyState = 3;
    },
  };
  return ws;
}

async function createRoomWithSockets(sockets, { roomCode = 'TEST01', passwordHash = null } = {}) {
  const storage = new Map();
  if (passwordHash !== null) {
    storage.set('passwordHash', passwordHash);
  }
  let alarm = null;
  let initPromise = Promise.resolve();

  const state = {
    getWebSocketsCount: 0,
    setAlarmCount: 0,
    deleteAlarmCount: 0,
    resetCounts() {
      this.getWebSocketsCount = 0;
      this.setAlarmCount = 0;
      this.deleteAlarmCount = 0;
    },
    blockConcurrencyWhile(fn) {
      const p = Promise.resolve().then(fn);
      initPromise = p;
      return p;
    },
    storage: {
      get: async (key) => storage.get(key),
      put: async (key, val) => storage.set(key, val),
      delete: async (key) => storage.delete(key),
      getAlarm: async () => alarm,
      setAlarm: async (tsVal) => {
        state.setAlarmCount += 1;
        alarm = tsVal;
      },
      deleteAlarm: async () => {
        state.deleteAlarmCount += 1;
        alarm = null;
      },
    },
    getWebSockets() {
      state.getWebSocketsCount += 1;
      return sockets;
    },
    getTags: () => [roomCode],
    setWebSocketAutoResponse: () => {},
  };

  const room = new Room(state, {});
  await initPromise;
  return { room, state, storage };
}

async function sha256Hex(input) {
  const data = new TextEncoder().encode(input);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

test('warm relay-data, signaling, key-exchange, file-*, name-changed, and join trigger zero deserializations', async () => {
  const ws1 = createMockWebSocket();
  const ws2 = createMockWebSocket();
  const ws3 = createMockWebSocket();
  const { room } = await createRoomWithSockets([ws1, ws2, ws3]);

  await room.webSocketMessage(ws1, JSON.stringify({
    type: 'join',
    data: { name: 'Alice', deviceType: 'desktop', browserInfo: 'Chrome' },
  }));
  await room.webSocketMessage(ws2, JSON.stringify({
    type: 'join',
    data: { name: 'Bob', deviceType: 'mobile', browserInfo: 'Safari' },
  }));

  const peer1Id = ws1.sent.find((m) => m.type === 'joined').peerId;
  const peer2Id = ws2.sent.find((m) => m.type === 'joined').peerId;

  ws1.resetCounts();
  ws2.resetCounts();
  ws3.resetCounts();

  // 25 relay-data frames (simulating 1 second of relay transfer)
  for (let i = 0; i < 25; i++) {
    await room.webSocketMessage(ws1, JSON.stringify({
      type: 'relay-data',
      to: peer2Id,
      data: { type: 'chunk', index: i, data: 'AAAA' },
    }));
  }

  // Signaling, key-exchange, file-*, and name-changed
  await room.webSocketMessage(ws1, JSON.stringify({
    type: 'offer',
    to: peer2Id,
    data: { sdp: { type: 'offer', sdp: 'v=0' } },
  }));
  await room.webSocketMessage(ws1, JSON.stringify({
    type: 'ice-candidate',
    to: peer2Id,
    data: { candidate: 'candidate:1' },
  }));
  await room.webSocketMessage(ws1, JSON.stringify({
    type: 'key-exchange',
    to: peer2Id,
    data: { publicKey: 'pk-1' },
  }));
  await room.webSocketMessage(ws1, JSON.stringify({
    type: 'file-request',
    to: peer2Id,
    data: { fileId: 'f1', name: 'a.txt', size: 10 },
  }));
  await room.webSocketMessage(ws1, JSON.stringify({
    type: 'name-changed',
    data: { name: 'Alice Updated' },
  }));

  assert.equal(ws1.deserializeCount, 0, 'warm ws1 should have 0 deserializations across relay/signaling/name-changed');
  assert.equal(ws2.deserializeCount, 0, 'warm ws2 should have 0 deserializations');
  assert.equal(ws1.peekAttachment().name, 'Alice Updated');
  assert.equal(ws1.serializeCount, 1, 'name-changed should serialize once');

  const relayMsgs = ws2.sent.filter((m) => m.type === 'relay-data' && m.from === peer1Id);
  assert.equal(relayMsgs.length, 25);
  assert.ok(ws2.sent.some((m) => m.type === 'offer' && m.from === peer1Id));
  assert.ok(ws2.sent.some((m) => m.type === 'ice-candidate' && m.from === peer1Id));
  assert.ok(ws2.sent.some((m) => m.type === 'key-exchange' && m.from === peer1Id));
  assert.ok(ws2.sent.some((m) => m.type === 'file-request' && m.from === peer1Id));
  assert.ok(ws2.sent.some((m) => m.type === 'name-changed' && m.from === peer1Id && m.data.name === 'Alice Updated'));

  // Duplicate join on warm ws1: 0 deserializations, broadcasts peer-left for oldId and peer-joined for newId
  ws2.sent.length = 0;
  await room.webSocketMessage(ws1, JSON.stringify({
    type: 'join',
    data: { name: 'Alice Rejoined', deviceType: 'tablet' },
  }));

  assert.equal(ws1.deserializeCount, 0, 'duplicate join on warm ws1 should not deserialize');
  assert.equal(ws2.deserializeCount, 0, 'duplicate join should not deserialize other warm peers');
  const newPeer1Id = ws1.sent.filter((m) => m.type === 'joined').at(-1).peerId;
  assert.notEqual(newPeer1Id, peer1Id);
  assert.ok(ws2.sent.some((m) => m.type === 'peer-left' && m.data.id === peer1Id));
  assert.ok(ws2.sent.some((m) => m.type === 'peer-joined' && m.data.id === newPeer1Id && m.data.name === 'Alice Rejoined'));

  // Third peer joining should not deserialize warm ws1 or ws2
  ws1.resetCounts();
  ws2.resetCounts();
  await room.webSocketMessage(ws3, JSON.stringify({
    type: 'join',
    data: { name: 'Charlie', deviceType: 'desktop' },
  }));
  assert.equal(ws1.deserializeCount, 0, 'new peer join must not deserialize existing warm ws1');
  assert.equal(ws2.deserializeCount, 0, 'new peer join must not deserialize existing warm ws2');
  const ws3Joined = ws3.sent.find((m) => m.type === 'joined');
  assert.equal(ws3Joined.peers.length, 2);
});

test('hibernation wake deserializes each socket once across wake, join, and subsequent messages', async () => {
  const ws1 = createMockWebSocket({
    id: 'peer-1',
    name: 'Alice',
    deviceType: 'desktop',
    browserInfo: 'Chrome',
    deviceKey: 'dk1',
    isAuthenticated: true,
    joinedAt: Date.now() - 5000,
  });
  const ws2 = createMockWebSocket({
    id: 'peer-2',
    name: 'Bob',
    deviceType: 'mobile',
    browserInfo: 'Safari',
    deviceKey: 'dk2',
    isAuthenticated: true,
    joinedAt: Date.now() - 5000,
  });
  const ws3 = createMockWebSocket({
    isAuthenticated: true,
    authChallenge: 'nonce-3',
    authAttempts: 0,
    clientBucket: 'bucket-3',
  });

  // Fresh Room instance simulates Durable Object hibernation wake (empty caches)
  const { room } = await createRoomWithSockets([ws1, ws2, ws3]);

  // ws3 joins: triggers rebuildPeerCache() + getActivePeers()
  await room.webSocketMessage(ws3, JSON.stringify({
    type: 'join',
    data: { name: 'Charlie', deviceType: 'tablet' },
  }));

  assert.equal(ws1.deserializeCount, 1, 'ws1 should be deserialized exactly once after hibernation wake');
  assert.equal(ws2.deserializeCount, 1, 'ws2 should be deserialized exactly once after hibernation wake');
  assert.equal(ws3.deserializeCount, 1, 'ws3 should be deserialized exactly once on join after hibernation wake');

  const ws3Joined = ws3.sent.find((m) => m.type === 'joined');
  assert.equal(ws3Joined.peers.length, 2);
  assert.deepEqual(
    ws3Joined.peers.map((p) => p.id).sort(),
    ['peer-1', 'peer-2'],
  );

  // Subsequent messages on woken sockets hit the cache (0 additional deserializations)
  await room.webSocketMessage(ws1, JSON.stringify({
    type: 'relay-data',
    to: 'peer-2',
    data: { type: 'text', content: 'hello after wake' },
  }));
  await room.webSocketMessage(ws2, JSON.stringify({
    type: 'name-changed',
    data: { name: 'Bob Awake' },
  }));

  assert.equal(ws1.deserializeCount, 1);
  assert.equal(ws2.deserializeCount, 1);
  assert.ok(ws2.sent.some((m) => m.type === 'relay-data' && m.from === 'peer-1'));
  assert.ok(ws1.sent.some((m) => m.type === 'name-changed' && m.from === 'peer-2' && m.data.name === 'Bob Awake'));
});

test('public room leave skips getActivePeers() and getWebSockets() scans', async () => {
  const ws1 = createMockWebSocket();
  const ws2 = createMockWebSocket();
  const { room, state } = await createRoomWithSockets([ws1, ws2]);

  await room.webSocketMessage(ws1, JSON.stringify({ type: 'join', data: { name: 'Alice' } }));
  await room.webSocketMessage(ws2, JSON.stringify({ type: 'join', data: { name: 'Bob' } }));
  const peer1Id = ws1.sent.find((m) => m.type === 'joined').peerId;

  ws1.resetCounts();
  ws2.resetCounts();
  state.resetCounts();
  ws2.sent.length = 0;

  ws1.readyState = 3;
  await room.webSocketClose(ws1, 1000, 'normal', true);

  assert.equal(ws1.deserializeCount, 0, 'warm close should not deserialize ws1');
  assert.equal(ws2.deserializeCount, 0, 'public room close should not deserialize ws2');
  assert.equal(state.getWebSocketsCount, 0, 'public room leave should skip getActivePeers()/getWebSockets()');
  assert.equal(state.setAlarmCount, 0, 'public room leave should not schedule inactivity alarm');
  assert.ok(ws2.sent.some((m) => m.type === 'peer-left' && m.data.id === peer1Id));
});

test('webSocketError prunes peerWsCache and deduplicates peer-left when followed by webSocketClose', async () => {
  const ws1 = createMockWebSocket();
  const ws2 = createMockWebSocket();
  const { room } = await createRoomWithSockets([ws1, ws2]);

  await room.webSocketMessage(ws1, JSON.stringify({ type: 'join', data: { name: 'Alice' } }));
  await room.webSocketMessage(ws2, JSON.stringify({ type: 'join', data: { name: 'Bob' } }));
  const peer1Id = ws1.sent.find((m) => m.type === 'joined').peerId;

  ws1.resetCounts();
  ws2.resetCounts();
  ws1.sent.length = 0;
  ws2.sent.length = 0;

  // Error occurs on ws1
  await room.webSocketError(ws1, new Error('connection reset'));

  assert.equal(ws1.deserializeCount, 0, 'warm webSocketError should not deserialize ws1');
  assert.equal(ws2.sent.filter((m) => m.type === 'peer-left' && m.data.id === peer1Id).length, 1);

  // Subsequent broadcast from ws2 must NOT reach ws1 (proving peerWsCache was pruned)
  await room.webSocketMessage(ws2, JSON.stringify({
    type: 'name-changed',
    data: { name: 'Bob Solo' },
  }));
  assert.equal(ws1.sent.length, 0, 'pruned ws1 must not receive subsequent broadcasts');

  // Subsequent webSocketClose for the same ws1 must be a no-op (no extra deserialization or duplicate peer-left)
  await room.webSocketClose(ws1, 1006, 'abnormal', false);
  assert.equal(ws1.deserializeCount, 0, 'follow-up webSocketClose must not deserialize ws1');
  assert.equal(ws2.sent.filter((m) => m.type === 'peer-left' && m.data.id === peer1Id).length, 1);
});

test('hibernation wake directly into webSocketError deserializes disconnecting socket once and excludes it from peerWsCache', async () => {
  const ws1 = createMockWebSocket({ id: 'peer-1', name: 'Alice', deviceType: 'desktop', isAuthenticated: true });
  const ws2 = createMockWebSocket({ id: 'peer-2', name: 'Bob', deviceType: 'mobile', isAuthenticated: true });
  const { room } = await createRoomWithSockets([ws1, ws2]);

  await room.webSocketError(ws1, new Error('timeout'));

  assert.equal(ws1.deserializeCount, 1, 'disconnecting ws1 should be deserialized once even when broadcast rebuilds cache');
  assert.equal(ws2.deserializeCount, 1);
  assert.equal(ws1.sent.length, 0);
  assert.ok(ws2.sent.some((m) => m.type === 'peer-left' && m.data.id === 'peer-1'));

  // Subsequent broadcast must not reach ws1
  await room.webSocketMessage(ws2, JSON.stringify({
    type: 'name-changed',
    data: { name: 'Bob Only' },
  }));
  assert.equal(ws1.sent.length, 0);
});

test('getActivePeers prunes closed sockets from peerWsCache', async () => {
  const ws1 = createMockWebSocket();
  const ws2 = createMockWebSocket();
  const ws3 = createMockWebSocket();
  const { room } = await createRoomWithSockets([ws1, ws2, ws3]);

  await room.webSocketMessage(ws1, JSON.stringify({ type: 'join', data: { name: 'Alice' } }));
  await room.webSocketMessage(ws2, JSON.stringify({ type: 'join', data: { name: 'Bob' } }));

  // Mark ws1 closed without firing webSocketClose
  ws1.readyState = 3;
  ws1.sent.length = 0;

  await room.webSocketMessage(ws3, JSON.stringify({ type: 'join', data: { name: 'Charlie' } }));

  const ws3Joined = ws3.sent.find((m) => m.type === 'joined');
  assert.equal(ws3Joined.peers.length, 1);
  assert.equal(ws3Joined.peers[0].name, 'Bob');
  assert.equal(ws1.sent.length, 0, 'closed ws1 pruned by getActivePeers should not receive peer-joined');
});

test('secure room auth caches attachment and schedules inactivity alarm when last authenticated peer leaves', async () => {
  const passwordHash = 'a'.repeat(64);
  const nonce = 'test-nonce-123';
  const ws1 = createMockWebSocket({
    isAuthenticated: false,
    authChallenge: nonce,
    authAttempts: 0,
    clientBucket: 'bucket-1',
  });
  const { room, state } = await createRoomWithSockets([ws1], { passwordHash });

  // Unauthenticated join is rejected
  await room.webSocketMessage(ws1, JSON.stringify({ type: 'join', data: { name: 'Alice' } }));
  assert.ok(ws1.sent.some((m) => m.type === 'error' && m.error === 'PASSWORD_REQUIRED'));

  // Authenticate with valid response
  const response = await sha256Hex(passwordHash + nonce);
  await room.webSocketMessage(ws1, JSON.stringify({ type: 'auth', data: { response } }));
  assert.ok(ws1.sent.some((m) => m.type === 'auth-success'));
  assert.equal(state.deleteAlarmCount, 1);

  // Warm join & relay-data after auth should do 0 deserializations
  ws1.resetCounts();
  state.resetCounts();
  await room.webSocketMessage(ws1, JSON.stringify({ type: 'join', data: { name: 'Alice' } }));
  await room.webSocketMessage(ws1, JSON.stringify({ type: 'name-changed', data: { name: 'Alice Secure' } }));
  assert.equal(ws1.deserializeCount, 0, 'authenticated secure room messages should hit attachment cache');

  // Last authenticated peer leaves -> schedules inactivity alarm with 0 deserializations
  ws1.readyState = 3;
  await room.webSocketClose(ws1, 1000, 'bye', true);
  assert.equal(ws1.deserializeCount, 0);
  assert.equal(state.setAlarmCount, 1, 'secure room should schedule inactivity alarm when last authenticated peer leaves');
});
