/**
 * CloudDrop - Unit, integration, E2E, regression, and benchmark tests
 * for binary WebSocket relay frames with JSON fallback.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

// Minimal browser globals needed by webrtc.js / i18n.js in Node
if (!globalThis.window) globalThis.window = globalThis;
if (!globalThis.navigator) globalThis.navigator = { language: 'en' };
if (!globalThis.localStorage) {
  const store = new Map();
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
    clear: () => store.clear(),
  };
}
if (!globalThis.WebSocket) {
  globalThis.WebSocket = { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 };
}
globalThis.fetch = async () => ({
  ok: true,
  json: async () => ({ iceServers: [] }),
});
globalThis.WebSocketRequestResponsePair = class WebSocketRequestResponsePair {
  constructor(req, res) {
    this.request = req;
    this.response = res;
  }
};

// Load frontend modules
const { RELAY, WEBRTC } = await import('../public/js/config.js');
const {
  BINARY_RELAY_VERSION,
  BINARY_FRAME_TYPE_CHUNK,
  BINARY_HEADER_CHUNK,
  BINARY_FLAG_RETRY,
  encodeBinaryRelayChunk,
  decodeBinaryRelayChunk,
} = await import('../public/js/relayFrame.js');
const { cryptoManager } = await import('../public/js/crypto.js');
const { WebRTCManager } = await import('../public/js/webrtc.js');

// Transpile and load src/room.ts (same approach as tests/device-type.test.mjs)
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
const {
  Room,
  BINARY_RELAY_HEADER_CHUNK,
  parseBinaryRelayChunkHeader,
  rewriteBinaryRelayChunkPeerId,
} = roomModule;

// ---- Helpers ----

function createMockWebSocket() {
  let attachment = null;
  const sentText = [];
  const sentBinary = [];
  const sentAll = [];
  return {
    readyState: 1,
    sentText,
    sentBinary,
    sentAll,
    onSend: null,
    serializeAttachment(data) {
      attachment = structuredClone(data);
    },
    deserializeAttachment() {
      return attachment ? structuredClone(attachment) : null;
    },
    send(payload) {
      if (typeof payload === 'string') {
        const parsed = JSON.parse(payload);
        sentText.push(parsed);
        sentAll.push({ kind: 'text', data: parsed, bytes: Buffer.byteLength(payload, 'utf8') });
      } else if (payload instanceof ArrayBuffer) {
        sentBinary.push(payload);
        sentAll.push({ kind: 'binary', data: payload, bytes: payload.byteLength });
      } else if (ArrayBuffer.isView(payload)) {
        const ab = payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength);
        sentBinary.push(ab);
        sentAll.push({ kind: 'binary', data: ab, bytes: ab.byteLength });
      }
      if (this.onSend) this.onSend(payload);
    },
    close() {
      this.readyState = 3;
    },
  };
}

async function createRoomWithSockets(sockets, { roomCode = 'BIN001', passwordHash = null } = {}) {
  const storage = new Map();
  if (passwordHash) storage.set('passwordHash', passwordHash);
  const initPromises = [];
  const state = {
    blockConcurrencyWhile: (fn) => {
      const p = Promise.resolve().then(fn);
      initPromises.push(p);
      return p;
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
  await Promise.all(initPromises);
  return room;
}

async function sha256Hex(buffer) {
  const hash = await crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function setupSymmetricPeerKeys(peerAId, peerBId) {
  await cryptoManager.generateKeyPair();
  const kpB = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveKey', 'deriveBits']
  );
  const pubB = await crypto.subtle.exportKey('spki', kpB.publicKey);
  await cryptoManager.importPeerPublicKey(peerBId, cryptoManager.arrayBufferToBase64(pubB));

  // Derive the exact same AES-256-GCM key from B's side (ECDH(B.priv, A.pub))
  const pubA = await crypto.subtle.exportKey('spki', cryptoManager.keyPair.publicKey);
  const importedPubA = await crypto.subtle.importKey(
    'spki',
    pubA,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );
  const derivedFromB = await crypto.subtle.deriveKey(
    { name: 'ECDH', public: importedPubA },
    kpB.privateKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
  cryptoManager.sharedSecrets.set(peerAId, derivedFromB);
}

// ============================================================================
// 1. Binary frame codec unit tests
// ============================================================================

test('binary relay frame encode/decode roundtrip preserves header fields, retry flag, and payload', () => {
  const payload = new Uint8Array(1024);
  for (let i = 0; i < payload.length; i++) payload[i] = (i * 31 + 7) & 0xff;

  const encoded = encodeBinaryRelayChunk({
    peerId: 'peer-target-uuid-1234',
    fileId: 'file-uuid-5678',
    chunkIndex: 0x01020304,
    payload: payload.buffer,
    retry: true,
  });

  assert.ok(encoded instanceof ArrayBuffer);
  const bytes = new Uint8Array(encoded);
  assert.equal(bytes[0], BINARY_HEADER_CHUNK);
  assert.equal(bytes[0], BINARY_RELAY_HEADER_CHUNK);
  assert.equal(bytes[1], BINARY_FLAG_RETRY);

  const decoded = decodeBinaryRelayChunk(encoded);
  assert.ok(decoded);
  assert.equal(decoded.version, BINARY_RELAY_VERSION);
  assert.equal(decoded.frameType, BINARY_FRAME_TYPE_CHUNK);
  assert.equal(decoded.retry, true);
  assert.equal(decoded.peerId, 'peer-target-uuid-1234');
  assert.equal(decoded.fileId, 'file-uuid-5678');
  assert.equal(decoded.chunkIndex, 0x01020304);
  assert.ok(decoded.payload instanceof ArrayBuffer);
  assert.deepEqual(new Uint8Array(decoded.payload), payload);
});

test('binary relay frame decoder and server header parser reject malformed frames', () => {
  // Too short
  assert.equal(decodeBinaryRelayChunk(new ArrayBuffer(5)), null);
  assert.equal(parseBinaryRelayChunkHeader(new ArrayBuffer(5)), null);

  // Wrong version/type byte
  const badType = new Uint8Array(20);
  badType[0] = 0x21;
  badType[2] = 4;
  assert.equal(decodeBinaryRelayChunk(badType.buffer), null);
  assert.equal(parseBinaryRelayChunkHeader(badType.buffer), null);

  // Zero peerIdLen
  const zeroPeer = new Uint8Array(20);
  zeroPeer[0] = BINARY_HEADER_CHUNK;
  zeroPeer[2] = 0;
  assert.equal(decodeBinaryRelayChunk(zeroPeer.buffer), null);
  assert.equal(parseBinaryRelayChunkHeader(zeroPeer.buffer), null);

  // Truncated before chunkIndex
  const truncated = new Uint8Array(10);
  truncated[0] = BINARY_HEADER_CHUNK;
  truncated[2] = 4; // peerIdLen=4 -> fileIdLen at offset 7
  truncated[7] = 4; // needs 7+1+4+4 = 16 bytes
  assert.equal(decodeBinaryRelayChunk(truncated.buffer), null);
  assert.equal(parseBinaryRelayChunkHeader(truncated.buffer), null);
});

test('rewriteBinaryRelayChunkPeerId rewrites peerId of different length and preserves fileId, chunkIndex, and payload', () => {
  const payload = new Uint8Array([10, 20, 30, 40, 50]);
  const encoded = encodeBinaryRelayChunk({
    peerId: 'short-dst',
    fileId: 'file-abc',
    chunkIndex: 42,
    payload,
    retry: false,
  });

  const header = parseBinaryRelayChunkHeader(encoded);
  assert.ok(header);
  assert.equal(header.peerId, 'short-dst');

  const rewritten = rewriteBinaryRelayChunkPeerId(encoded, header, 'much-longer-authenticated-sender-uuid');
  assert.ok(rewritten instanceof ArrayBuffer);

  const decoded = decodeBinaryRelayChunk(rewritten);
  assert.ok(decoded);
  assert.equal(decoded.peerId, 'much-longer-authenticated-sender-uuid');
  assert.equal(decoded.fileId, 'file-abc');
  assert.equal(decoded.chunkIndex, 42);
  assert.equal(decoded.retry, false);
  assert.deepEqual(new Uint8Array(decoded.payload), payload);
});

// ============================================================================
// 2. Server Room capability negotiation & binary frame forwarding tests
// ============================================================================

test('Room.handleJoin persists binaryRelay capability in attachment and advertises it in joined and peer-joined', async () => {
  const wsA = createMockWebSocket();
  const wsB = createMockWebSocket();
  const room = await createRoomWithSockets([wsA, wsB]);

  // Peer A joins with binaryRelay capability
  await room.webSocketMessage(wsA, JSON.stringify({
    type: 'join',
    data: { name: 'Alice', deviceType: 'desktop', capabilities: { binaryRelay: true } },
  }));

  assert.deepEqual(wsA.deserializeAttachment().capabilities, { binaryRelay: true });
  const joinedA = wsA.sentText.find((m) => m.type === 'joined');
  assert.ok(joinedA);
  assert.deepEqual(joinedA.capabilities, { binaryRelay: true });
  assert.equal(joinedA.peers.length, 0);

  // Peer B joins as a legacy client (no capabilities field)
  await room.webSocketMessage(wsB, JSON.stringify({
    type: 'join',
    data: { name: 'LegacyBob', deviceType: 'mobile' },
  }));

  assert.deepEqual(wsB.deserializeAttachment().capabilities, { binaryRelay: false });
  const joinedB = wsB.sentText.find((m) => m.type === 'joined');
  assert.ok(joinedB);
  assert.deepEqual(joinedB.capabilities, { binaryRelay: true });
  assert.equal(joinedB.peers.length, 1);
  assert.deepEqual(joinedB.peers[0].capabilities, { binaryRelay: true });

  // Alice receives peer-joined for LegacyBob with binaryRelay: false
  const peerJoinedA = wsA.sentText.find((m) => m.type === 'peer-joined');
  assert.ok(peerJoinedA);
  assert.deepEqual(peerJoinedA.data.capabilities, { binaryRelay: false });
});

test('Room forwards binary relay frames with peerId rewritten to authenticated fromPeerId', async () => {
  const wsA = createMockWebSocket();
  const wsB = createMockWebSocket();
  const room = await createRoomWithSockets([wsA, wsB]);

  await room.webSocketMessage(wsA, JSON.stringify({
    type: 'join',
    data: { name: 'Alice', capabilities: { binaryRelay: true } },
  }));
  await room.webSocketMessage(wsB, JSON.stringify({
    type: 'join',
    data: { name: 'Bob', capabilities: { binaryRelay: true } },
  }));

  const idA = wsA.deserializeAttachment().id;
  const idB = wsB.deserializeAttachment().id;

  const payload = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
  const frame = encodeBinaryRelayChunk({
    peerId: idB,
    fileId: 'file-1',
    chunkIndex: 7,
    payload,
    retry: true,
  });

  await room.webSocketMessage(wsA, frame);

  assert.equal(wsB.sentBinary.length, 1);
  const received = decodeBinaryRelayChunk(wsB.sentBinary[0]);
  assert.ok(received);
  assert.equal(received.peerId, idA, 'Room must rewrite targetPeerId to authenticated fromPeerId');
  assert.equal(received.fileId, 'file-1');
  assert.equal(received.chunkIndex, 7);
  assert.equal(received.retry, true);
  assert.deepEqual(new Uint8Array(received.payload), payload);
});

test('Room rejects unauthenticated binary frames in password-protected rooms with PASSWORD_REQUIRED', async () => {
  const wsUnauth = createMockWebSocket();
  const wsAuthed = createMockWebSocket();
  const passwordHash = 'a'.repeat(64);
  const room = await createRoomWithSockets([wsUnauth, wsAuthed], { passwordHash });

  // Mark wsAuthed as authenticated and joined
  wsAuthed.serializeAttachment({
    id: 'peer-authed',
    name: 'Authed',
    deviceType: 'desktop',
    isAuthenticated: true,
    capabilities: { binaryRelay: true },
  });
  // Mark wsUnauth as unauthenticated
  wsUnauth.serializeAttachment({
    isAuthenticated: false,
    authChallenge: 'nonce-123',
    authAttempts: 0,
  });

  const frame = encodeBinaryRelayChunk({
    peerId: 'peer-authed',
    fileId: 'file-secret',
    chunkIndex: 0,
    payload: new Uint8Array([9, 9, 9]),
  });

  await room.webSocketMessage(wsUnauth, frame);

  assert.equal(wsAuthed.sentBinary.length, 0, 'Unauthenticated binary frame must not be forwarded');
  const errMsg = wsUnauth.sentText.find((m) => m.type === 'error' && m.error === 'PASSWORD_REQUIRED');
  assert.ok(errMsg, 'Unauthenticated binary frame must receive PASSWORD_REQUIRED');
});

test('Room rejects binary frames exceeding 256 KB with MESSAGE_TOO_LARGE', async () => {
  const wsA = createMockWebSocket();
  const wsB = createMockWebSocket();
  const room = await createRoomWithSockets([wsA, wsB]);

  await room.webSocketMessage(wsA, JSON.stringify({ type: 'join', data: { name: 'A', capabilities: { binaryRelay: true } } }));
  await room.webSocketMessage(wsB, JSON.stringify({ type: 'join', data: { name: 'B', capabilities: { binaryRelay: true } } }));
  const idB = wsB.deserializeAttachment().id;

  const oversized = new Uint8Array(262145);
  oversized[0] = BINARY_HEADER_CHUNK;
  await room.webSocketMessage(wsA, oversized.buffer);

  assert.equal(wsB.sentBinary.length, 0);
  const errMsg = wsA.sentText.find((m) => m.type === 'error' && m.error === 'MESSAGE_TOO_LARGE');
  assert.ok(errMsg, 'Oversized binary frame must receive MESSAGE_TOO_LARGE');

  // Verify frame exactly at 256 KB is accepted
  const headerOverhead = 1 + 1 + 1 + idB.length + 1 + 'file-max'.length + 4;
  const maxPayload = new Uint8Array(262144 - headerOverhead);
  const exactFrame = encodeBinaryRelayChunk({
    peerId: idB,
    fileId: 'file-max',
    chunkIndex: 0,
    payload: maxPayload,
  });
  assert.equal(exactFrame.byteLength, 262144);
  await room.webSocketMessage(wsA, exactFrame);
  assert.equal(wsB.sentBinary.length, 1);
});

test('Room enforces consumeRelayBudget on binary frames using byteLength and throttles RATE_LIMIT_EXCEEDED', async () => {
  const wsA = createMockWebSocket();
  const wsB = createMockWebSocket();
  const room = await createRoomWithSockets([wsA, wsB]);

  await room.webSocketMessage(wsA, JSON.stringify({ type: 'join', data: { name: 'A', capabilities: { binaryRelay: true } } }));
  await room.webSocketMessage(wsB, JSON.stringify({ type: 'join', data: { name: 'B', capabilities: { binaryRelay: true } } }));
  const idB = wsB.deserializeAttachment().id;

  // Burst allowance is 4 MB (4,194,304 bytes). Sending 25 frames of 200 KB = 5 MB exceeds burst.
  const chunkPayload = new Uint8Array(200 * 1024);
  for (let i = 0; i < 25; i++) {
    const frame = encodeBinaryRelayChunk({
      peerId: idB,
      fileId: 'file-burst',
      chunkIndex: i,
      payload: chunkPayload,
    });
    await room.webSocketMessage(wsA, frame);
  }

  assert.ok(wsB.sentBinary.length >= 20 && wsB.sentBinary.length < 25,
    `Expected ~20 frames forwarded within 4MB burst, got ${wsB.sentBinary.length}`);

  const rateLimitWarnings = wsA.sentText.filter((m) => m.type === 'error' && m.error === 'RATE_LIMIT_EXCEEDED');
  assert.equal(rateLimitWarnings.length, 1, 'RATE_LIMIT_EXCEEDED warning must be throttled to at most 1/sec');
});

// ============================================================================
// 3. End-to-end relay transfers (binary + loss recovery + legacy fallback)
// ============================================================================

test('E2E binary relay transfer preserves SHA-256, verifies AAD, recovers from dropped chunk, and skips Base64', async () => {
  const wsSender = createMockWebSocket();
  const wsReceiver = createMockWebSocket();
  const room = await createRoomWithSockets([wsSender, wsReceiver]);

  // Join both peers with binaryRelay capability
  await room.webSocketMessage(wsSender, JSON.stringify({
    type: 'join',
    data: { name: 'Sender', capabilities: { binaryRelay: true } },
  }));
  await room.webSocketMessage(wsReceiver, JSON.stringify({
    type: 'join',
    data: { name: 'Receiver', capabilities: { binaryRelay: true } },
  }));

  const joinedSender = wsSender.sentText.find((m) => m.type === 'joined');
  const joinedReceiver = wsReceiver.sentText.find((m) => m.type === 'joined');
  const senderId = joinedSender.peerId;
  const receiverId = joinedReceiver.peerId;

  await setupSymmetricPeerKeys(senderId, receiverId);

  // Per-peer serial queue on receiver (mirrors app.js enqueuePeerMessage)
  let receiverQueue = Promise.resolve();
  let senderQueue = Promise.resolve();

  const senderMgr = new WebRTCManager({
    send: (msg) => {
      void room.webSocketMessage(wsSender, JSON.stringify(msg));
    },
    sendBinary: (buf) => {
      void room.webSocketMessage(wsSender, buf);
    },
  });
  const receiverMgr = new WebRTCManager({
    send: (msg) => {
      void room.webSocketMessage(wsReceiver, JSON.stringify(msg));
    },
    sendBinary: (buf) => {
      void room.webSocketMessage(wsReceiver, buf);
    },
  });

  // Apply negotiated capabilities
  senderMgr.setServerCapabilities(joinedSender.capabilities);
  senderMgr.setPeerCapabilities(receiverId, { binaryRelay: true });
  receiverMgr.setServerCapabilities(joinedReceiver.capabilities);
  receiverMgr.setPeerCapabilities(senderId, { binaryRelay: true });

  // Simulate dropping chunk #2 on its first transmission to test retransmit-request recovery
  let droppedChunk2 = false;
  let retransmittedBinaryFrames = 0;

  wsReceiver.onSend = (payload) => {
    if (payload instanceof ArrayBuffer) {
      const frame = decodeBinaryRelayChunk(payload);
      assert.ok(frame);
      if (frame.chunkIndex === 2 && !droppedChunk2) {
        droppedChunk2 = true;
        return; // Simulate packet drop
      }
      if (frame.retry) retransmittedBinaryFrames++;
      receiverQueue = receiverQueue.then(() =>
        receiverMgr.handleRelayData(frame.peerId, {
          type: 'chunk',
          fileId: frame.fileId,
          index: frame.chunkIndex,
          data: frame.payload,
          retry: frame.retry,
          binary: true,
        })
      );
      return;
    }
    const msg = JSON.parse(payload);
    if (msg.type === 'relay-data') {
      receiverQueue = receiverQueue.then(() => receiverMgr.handleRelayData(msg.from, msg.data));
    }
  };

  wsSender.onSend = (payload) => {
    if (typeof payload !== 'string') return;
    const msg = JSON.parse(payload);
    if (msg.type === 'relay-data') {
      senderQueue = senderQueue.then(() => senderMgr.handleRelayData(msg.from, msg.data));
    }
  };

  let receivedBlob = null;
  const receivedPromise = new Promise((resolve, reject) => {
    receiverMgr.onFileReceived = (_peerId, _name, blob) => {
      receivedBlob = blob;
      resolve(blob);
    };
    receiverMgr.onTransferFailed = (_peerId, _fileId, _name, reason) => {
      reject(new Error(`Transfer failed: ${reason}`));
    };
  });

  // Build 4-chunk test file (~220 KB)
  const fileBytes = new Uint8Array(WEBRTC.CHUNK_SIZE * 3 + 25000);
  for (let i = 0; i < fileBytes.length; i++) fileBytes[i] = (i * 131 + 17) & 0xff;
  const expectedHash = await sha256Hex(fileBytes);
  const file = new Blob([fileBytes], { type: 'application/octet-stream' });
  file.name = 'binary-test.bin';
  const totalChunks = Math.ceil(fileBytes.byteLength / WEBRTC.CHUNK_SIZE);
  receiverMgr.authorizedIncoming.set('file-bin-e2e', {
    peerId: senderId,
    name: file.name,
    size: file.size,
    mimeType: file.type,
    totalChunks,
  });

  // Spy on global btoa/atob to confirm ZERO Base64 encode/decode calls during binary transfer
  const origBtoa = globalThis.btoa;
  const origAtob = globalThis.atob;
  let btoaCalls = 0;
  let atobCalls = 0;
  globalThis.btoa = (...args) => { btoaCalls++; return origBtoa(...args); };
  globalThis.atob = (...args) => { atobCalls++; return origAtob(...args); };

  try {
    await senderMgr._sendFileDataViaRelay(receiverId, file, 'file-bin-e2e');
    await receivedPromise;
  } finally {
    globalThis.btoa = origBtoa;
    globalThis.atob = origAtob;
    senderMgr.destroy();
    receiverMgr.destroy();
    cryptoManager.removePeer(senderId);
    cryptoManager.removePeer(receiverId);
  }

  assert.ok(receivedBlob, 'Receiver should assemble completed file');
  const receivedBytes = new Uint8Array(await receivedBlob.arrayBuffer());
  assert.equal(receivedBytes.byteLength, fileBytes.byteLength);
  assert.equal(await sha256Hex(receivedBytes), expectedHash, 'SHA-256 of received file must match original');
  assert.equal(droppedChunk2, true, 'Chunk #2 should have been dropped once');
  assert.ok(retransmittedBinaryFrames >= 1, 'Dropped chunk should be retransmitted as binary frame with retry flag');

  // Regression guard: binary-capable peers must NOT revert to Base64 JSON chunk framing
  const jsonChunksSent = wsReceiver.sentText.filter(
    (m) => m.type === 'relay-data' && m.data?.type === 'chunk'
  );
  assert.equal(jsonChunksSent.length, 0, 'Binary-capable peers must not send JSON chunk frames');
  assert.ok(wsReceiver.sentBinary.length >= 5, 'All chunks + retransmit should be binary frames');
  assert.equal(btoaCalls, 0, 'Binary chunk transfer must make zero btoa (arrayBufferToBase64) calls');
  assert.equal(atobCalls, 0, 'Binary chunk transfer must make zero atob (base64ToUint8Array) calls');
});

test('E2E relay transfer falls back to Base64 JSON when target peer does not advertise binaryRelay', async () => {
  const wsSender = createMockWebSocket();
  const wsLegacy = createMockWebSocket();
  const room = await createRoomWithSockets([wsSender, wsLegacy]);

  await room.webSocketMessage(wsSender, JSON.stringify({
    type: 'join',
    data: { name: 'ModernSender', capabilities: { binaryRelay: true } },
  }));
  await room.webSocketMessage(wsLegacy, JSON.stringify({
    type: 'join',
    data: { name: 'LegacyReceiver' }, // No capabilities
  }));

  const joinedSender = wsSender.sentText.find((m) => m.type === 'joined');
  const joinedLegacy = wsLegacy.sentText.find((m) => m.type === 'joined');
  const senderId = joinedSender.peerId;
  const legacyId = joinedLegacy.peerId;

  await setupSymmetricPeerKeys(senderId, legacyId);

  let legacyQueue = Promise.resolve();
  let senderQueue = Promise.resolve();

  const senderMgr = new WebRTCManager({
    send: (msg) => void room.webSocketMessage(wsSender, JSON.stringify(msg)),
    sendBinary: (buf) => void room.webSocketMessage(wsSender, buf),
  });
  const legacyMgr = new WebRTCManager({
    send: (msg) => void room.webSocketMessage(wsLegacy, JSON.stringify(msg)),
    // Legacy client has no sendBinary
  });

  senderMgr.setServerCapabilities(joinedSender.capabilities);
  // Server reported legacy peer has binaryRelay: false
  const legacyPeerJoined = wsSender.sentText.find((m) => m.type === 'peer-joined');
  senderMgr.setPeerCapabilities(legacyId, legacyPeerJoined.data.capabilities);
  assert.equal(senderMgr.canUseBinaryRelay(legacyId), false);

  wsLegacy.onSend = (payload) => {
    assert.equal(typeof payload, 'string', 'Legacy peer must only receive JSON text frames');
    const msg = JSON.parse(payload);
    if (msg.type === 'relay-data') {
      legacyQueue = legacyQueue.then(() => legacyMgr.handleRelayData(msg.from, msg.data));
    }
  };
  wsSender.onSend = (payload) => {
    if (typeof payload !== 'string') return;
    const msg = JSON.parse(payload);
    if (msg.type === 'relay-data') {
      senderQueue = senderQueue.then(() => senderMgr.handleRelayData(msg.from, msg.data));
    }
  };

  let receivedBlob = null;
  const receivedPromise = new Promise((resolve, reject) => {
    legacyMgr.onFileReceived = (_peerId, _name, blob) => {
      receivedBlob = blob;
      resolve(blob);
    };
    legacyMgr.onTransferFailed = (_peerId, _fileId, _name, reason) => reject(new Error(reason));
  });

  const fileBytes = new Uint8Array(WEBRTC.CHUNK_SIZE * 2 + 5000);
  for (let i = 0; i < fileBytes.length; i++) fileBytes[i] = (i * 53 + 3) & 0xff;
  const expectedHash = await sha256Hex(fileBytes);
  const file = new Blob([fileBytes], { type: 'application/octet-stream' });
  file.name = 'legacy-fallback.bin';
  const totalChunks = Math.ceil(fileBytes.byteLength / WEBRTC.CHUNK_SIZE);
  legacyMgr.authorizedIncoming.set('file-legacy-e2e', {
    peerId: senderId,
    name: file.name,
    size: file.size,
    mimeType: file.type,
    totalChunks,
  });

  try {
    await senderMgr._sendFileDataViaRelay(legacyId, file, 'file-legacy-e2e');
    await receivedPromise;
  } finally {
    senderMgr.destroy();
    legacyMgr.destroy();
    cryptoManager.removePeer(senderId);
    cryptoManager.removePeer(legacyId);
  }

  assert.ok(receivedBlob);
  assert.equal(await sha256Hex(await receivedBlob.arrayBuffer()), expectedHash);
  assert.equal(wsLegacy.sentBinary.length, 0);
  const jsonChunks = wsLegacy.sentText.filter((m) => m.type === 'relay-data' && m.data?.type === 'chunk');
  assert.equal(jsonChunks.length, 3);
});

test('RELAY.BINARY_CHUNK_INTERVAL is faster than CHUNK_INTERVAL and backs off adaptively on RATE_LIMIT_EXCEEDED', () => {
  assert.equal(RELAY.BINARY_CHUNK_INTERVAL, 32);
  assert.ok(RELAY.BINARY_CHUNK_INTERVAL < RELAY.CHUNK_INTERVAL);

  const mgr = new WebRTCManager({ send: () => {}, sendBinary: () => {} });
  mgr.relayBaseChunkInterval = RELAY.BINARY_CHUNK_INTERVAL;
  mgr.relayChunkInterval = null;

  mgr.onServerRateLimit();
  assert.equal(mgr.relayChunkInterval, 64);
  mgr.onServerRateLimit();
  assert.equal(mgr.relayChunkInterval, 128);
  mgr.onServerRateLimit();
  assert.equal(mgr.relayChunkInterval, 256);
  mgr.onServerRateLimit();
  assert.equal(mgr.relayChunkInterval, 320);

  mgr.destroy();
});

// ============================================================================
// 4. Multi-megabyte wire bytes & Base64 elimination benchmark
// ============================================================================

test('Benchmark: multi-megabyte binary relay reduces wire bytes by >= 24% with zero Base64 calls', async () => {
  const peerA = '11111111-1111-4111-8111-111111111111';
  const peerB = '22222222-2222-4222-8222-222222222222';
  const fileId = '33333333-3333-4333-8333-333333333333';
  await setupSymmetricPeerKeys(peerA, peerB);

  // 4 MB payload (~65 chunks of 63 KB)
  const payloadSize = 4 * 1024 * 1024;
  const totalChunks = Math.ceil(payloadSize / WEBRTC.CHUNK_SIZE);
  const rawChunk = new Uint8Array(WEBRTC.CHUNK_SIZE);
  for (let i = 0; i < rawChunk.length; i++) rawChunk[i] = i & 0xff;

  // Pre-encrypt chunks once with real AES-256-GCM + AAD
  const encryptedChunks = [];
  for (let i = 0; i < totalChunks; i++) {
    const len = i === totalChunks - 1
      ? payloadSize - i * WEBRTC.CHUNK_SIZE
      : WEBRTC.CHUNK_SIZE;
    const slice = rawChunk.subarray(0, len);
    const enc = await cryptoManager.encryptChunk(peerB, slice.buffer.slice(0, len), `${fileId}:${i}:${totalChunks}`);
    encryptedChunks.push(enc);
  }

  let legacyWireBytes = 0;
  let binaryWireBytes = 0;

  const origBtoa = globalThis.btoa;
  const origAtob = globalThis.atob;
  let binaryBtoaCalls = 0;
  let binaryAtobCalls = 0;

  const legacySender = new WebRTCManager({
    send: (msg) => {
      legacyWireBytes += Buffer.byteLength(JSON.stringify(msg), 'utf8');
    },
  });
  const binarySender = new WebRTCManager({
    send: (msg) => {
      binaryWireBytes += Buffer.byteLength(JSON.stringify(msg), 'utf8');
    },
    sendBinary: (buf) => {
      binaryWireBytes += buf.byteLength;
    },
  });

  // Measure legacy Base64 + JSON wire bytes
  for (let i = 0; i < totalChunks; i++) {
    const bytes = new Uint8Array(encryptedChunks[i]);
    let binStr = '';
    for (let j = 0; j < bytes.length; j += 8192) {
      binStr += String.fromCharCode.apply(null, bytes.subarray(j, Math.min(j + 8192, bytes.length)));
    }
    const b64 = origBtoa(binStr);
    legacySender._sendChunk(peerB, fileId, i, b64, 0, false);
  }

  // Measure binary wire bytes and confirm zero btoa/atob calls
  globalThis.btoa = (...args) => { binaryBtoaCalls++; return origBtoa(...args); };
  globalThis.atob = (...args) => { binaryAtobCalls++; return origAtob(...args); };

  try {
    for (let i = 0; i < totalChunks; i++) {
      binarySender._sendChunk(peerB, fileId, i, encryptedChunks[i], 0, true);
    }
  } finally {
    globalThis.btoa = origBtoa;
    globalThis.atob = origAtob;
    legacySender.destroy();
    binarySender.destroy();
    cryptoManager.removePeer(peerA);
    cryptoManager.removePeer(peerB);
  }

  const reductionPct = ((legacyWireBytes - binaryWireBytes) / legacyWireBytes) * 100;
  console.log(
    `[Benchmark 4MB] legacy=${legacyWireBytes}B, binary=${binaryWireBytes}B, reduction=${reductionPct.toFixed(2)}%`
  );

  assert.ok(reductionPct >= 24, `Expected >= 24% wire byte reduction, got ${reductionPct.toFixed(2)}%`);
  assert.equal(binaryBtoaCalls, 0, 'Binary mode must make zero btoa calls');
  assert.equal(binaryAtobCalls, 0, 'Binary mode must make zero atob calls');
});
