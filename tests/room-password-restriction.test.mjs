/**
 * CloudDrop - Unit tests for restricting room password setup to sole peer in explicit rooms
 *
 * Covers:
 * - Worker entry point (src/index.ts): propagates server-controlled X-Room-Explicit header
 *   ("true" for valid 6-char ?room=, "false" for auto-assigned/invalid room) and overwrites
 *   any client-supplied X-Room-Explicit header
 * - Room Durable Object (src/room.ts): persists isExplicitRoom across WebSocket setup,
 *   join, and duplicate join; rejects set-password on auto-assigned rooms (FORBIDDEN),
 *   rejects set-password on occupied explicit rooms including unjoined open sockets (ROOM_OCCUPIED),
 *   and allows set-password for a sole active peer on an explicit room
 * - Frontend & locales: ROOM_OCCUPIED is handled in SET_PASSWORD_REJECTIONS and
 *   secureCreateErrorMessage, and room.roomOccupied exists in all 9 locale files
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

function transpileToDataUrl(source) {
  const outputText = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  return `data:text/javascript;base64,${Buffer.from(outputText, 'utf8').toString('base64')}`;
}

const roomSource = readFileSync(fileURLToPath(new URL('../src/room.ts', import.meta.url)), 'utf8');
const roomDataUrl = transpileToDataUrl(roomSource);
const roomModule = await import(roomDataUrl);
const { Room } = roomModule;

const indexSource = readFileSync(fileURLToPath(new URL('../src/index.ts', import.meta.url)), 'utf8');
const indexSourceRewritten = indexSource.replace(/from ['"]\.\/room['"]/g, `from '${roomDataUrl}'`);
const indexModule = await import(transpileToDataUrl(indexSourceRewritten));
const worker = indexModule.default;

const VALID_PASSWORD_HASH = 'a'.repeat(64);

function makeWsRequest(urlStr, extraHeaders = {}) {
  const url = new URL(urlStr);
  const headers = new Headers({
    Upgrade: 'websocket',
    Origin: url.origin,
    ...extraHeaders,
  });
  return new Request(urlStr, { headers });
}

function createMockRoomEnv() {
  let forwardedRequest = null;
  const env = {
    ROOM: {
      idFromName(name) {
        return { name };
      },
      get() {
        return {
          async fetch(req) {
            forwardedRequest = req;
            return new Response('forwarded', { status: 200 });
          },
        };
      },
    },
  };
  return {
    env,
    getForwardedRequest: () => forwardedRequest,
  };
}

function createMockServerSocket() {
  let attachment = null;
  const sent = [];
  const closed = [];
  return {
    readyState: 1, // OPEN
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
      this.readyState = 3; // CLOSED
      closed.push({ code, reason });
    },
  };
}

function createRoomHarness() {
  const storage = new Map();
  const sockets = [];
  const socketTags = new WeakMap();
  let alarm = null;

  const state = {
    blockConcurrencyWhile: (fn) => fn(),
    storage: {
      get: async (key) => storage.get(key),
      put: async (key, val) => storage.set(key, val),
      delete: async (key) => storage.delete(key),
      getAlarm: async () => alarm,
      setAlarm: async (tsVal) => { alarm = tsVal; },
      deleteAlarm: async () => { alarm = null; },
    },
    acceptWebSocket: (ws, tags = []) => {
      sockets.push(ws);
      socketTags.set(ws, tags);
    },
    getWebSockets: () => sockets,
    getTags: (ws) => socketTags.get(ws) || [],
    setWebSocketAutoResponse: () => {},
  };

  const room = new Room(state, {});

  async function connectPeer({ roomCode = 'TEST01', explicitHeader } = {}) {
    const prevWebSocketPair = globalThis.WebSocketPair;
    const prevResponse = globalThis.Response;
    let serverSocket = null;

    globalThis.WebSocketPair = class MockWebSocketPair {
      constructor() {
        this[0] = { role: 'client' };
        serverSocket = createMockServerSocket();
        this[1] = serverSocket;
      }
    };
    globalThis.Response = class MockWorkerResponse extends prevResponse {
      constructor(body, init) {
        if (init?.status === 101) {
          super(null, { status: 200 });
          Object.defineProperty(this, 'status', { value: 101 });
          this.webSocket = init.webSocket;
          return;
        }
        super(body, init);
      }
    };

    try {
      const headers = { 'X-Room-Code': roomCode };
      if (explicitHeader !== undefined) {
        headers['X-Room-Explicit'] = explicitHeader;
      }
      const res = await room.fetch(makeWsRequest('https://clouddrop.example/ws', headers));
      assert.equal(res.status, 101);
      return serverSocket;
    } finally {
      globalThis.WebSocketPair = prevWebSocketPair;
      globalThis.Response = prevResponse;
    }
  }

  async function joinPeer(ws, name = 'Peer', { backdateJoinedMs = 0 } = {}) {
    await room.webSocketMessage(
      ws,
      JSON.stringify({ type: 'join', data: { name, deviceType: 'desktop' } })
    );
    if (backdateJoinedMs > 0) {
      const att = ws.deserializeAttachment();
      att.joinedAt = Date.now() - backdateJoinedMs;
      ws.serializeAttachment(att);
    }
  }

  return { room, storage, sockets, connectPeer, joinPeer };
}

// ============================================================================
// Worker header propagation tests (src/index.ts)
// ============================================================================

test('Worker /ws sets X-Room-Explicit: true for explicit 6-char room param', async () => {
  const { env, getForwardedRequest } = createMockRoomEnv();
  const res = await worker.fetch(
    makeWsRequest('https://clouddrop.example/ws?room=test01'),
    env,
    {}
  );
  assert.equal(res.status, 200);
  const forwarded = getForwardedRequest();
  assert.ok(forwarded);
  assert.equal(forwarded.headers.get('X-Room-Code'), 'TEST01');
  assert.equal(forwarded.headers.get('X-Room-Explicit'), 'true');
});

test('Worker /ws sets X-Room-Explicit: false for auto-assigned and invalid room params and overwrites spoofed header', async () => {
  const urls = [
    'https://clouddrop.example/ws',
    'https://clouddrop.example/ws?room=short',
    'https://clouddrop.example/ws?room=TOOLONG1',
    'https://clouddrop.example/ws?room=BAD_01',
  ];

  for (const url of urls) {
    const { env, getForwardedRequest } = createMockRoomEnv();
    const res = await worker.fetch(
      makeWsRequest(url, { 'X-Room-Explicit': 'true' }),
      env,
      {}
    );
    assert.equal(res.status, 200);
    const forwarded = getForwardedRequest();
    assert.ok(forwarded);
    assert.equal(
      forwarded.headers.get('X-Room-Explicit'),
      'false',
      `expected X-Room-Explicit to be overwritten to false for ${url}`
    );
  }
});

// ============================================================================
// Room Durable Object password restriction tests (src/room.ts)
// ============================================================================

test('Room rejects set-password with FORBIDDEN on auto-assigned rooms (explicit=false or omitted)', async () => {
  for (const explicitHeader of ['false', undefined]) {
    const { room, storage, connectPeer, joinPeer } = createRoomHarness();
    const peerA = await connectPeer({ roomCode: 'AUTO01', explicitHeader });
    const peerB = await connectPeer({ roomCode: 'AUTO01', explicitHeader });
    await joinPeer(peerA, 'Alice', { backdateJoinedMs: 4000 });
    await joinPeer(peerB, 'Bob', { backdateJoinedMs: 4000 });

    peerA.sent.length = 0;
    peerB.sent.length = 0;

    await room.webSocketMessage(
      peerB,
      JSON.stringify({ type: 'set-password', data: { passwordHash: VALID_PASSWORD_HASH } })
    );

    assert.equal(peerB.sent.length, 1);
    assert.equal(peerB.sent[0].type, 'error');
    assert.equal(peerB.sent[0].error, 'FORBIDDEN');
    assert.equal(storage.get('passwordHash'), undefined);
    assert.equal(peerA.sent.length, 0, 'Peer A must not receive room-locked');
    assert.equal(peerA.closed.length, 0, 'Peer A must remain connected');
  }
});

test('Room rejects set-password with ROOM_OCCUPIED on explicit room when another peer is joined', async () => {
  const { room, storage, connectPeer, joinPeer } = createRoomHarness();
  const peerA = await connectPeer({ roomCode: 'TEST01', explicitHeader: 'true' });
  const peerB = await connectPeer({ roomCode: 'TEST01', explicitHeader: 'true' });
  await joinPeer(peerA, 'Alice', { backdateJoinedMs: 4000 });
  await joinPeer(peerB, 'Bob', { backdateJoinedMs: 4000 });

  peerA.sent.length = 0;
  peerB.sent.length = 0;

  await room.webSocketMessage(
    peerB,
    JSON.stringify({ type: 'set-password', data: { passwordHash: VALID_PASSWORD_HASH } })
  );

  assert.equal(peerB.sent.length, 1);
  assert.equal(peerB.sent[0].type, 'error');
  assert.equal(peerB.sent[0].error, 'ROOM_OCCUPIED');
  assert.equal(storage.get('passwordHash'), undefined);
  assert.equal(peerA.sent.length, 0, 'Peer A must not receive room-locked');
  assert.equal(peerA.closed.length, 0, 'Peer A must not be closed');
});

test('Room rejects set-password with ROOM_OCCUPIED when another open WebSocket has not yet joined', async () => {
  const { room, storage, connectPeer, joinPeer } = createRoomHarness();
  const peerA = await connectPeer({ roomCode: 'TEST01', explicitHeader: 'true' });
  // Peer A connected but intentionally did NOT send join yet
  const peerB = await connectPeer({ roomCode: 'TEST01', explicitHeader: 'true' });
  await joinPeer(peerB, 'Bob', { backdateJoinedMs: 4000 });

  peerB.sent.length = 0;

  await room.webSocketMessage(
    peerB,
    JSON.stringify({ type: 'set-password', data: { passwordHash: VALID_PASSWORD_HASH } })
  );

  assert.equal(peerB.sent.length, 1);
  assert.equal(peerB.sent[0].type, 'error');
  assert.equal(peerB.sent[0].error, 'ROOM_OCCUPIED');
  assert.equal(storage.get('passwordHash'), undefined);
  assert.equal(peerA.closed.length, 0, 'Unjoined Peer A must not be silently evicted');
});

test('Room allows set-password for sole active peer in explicit room (survives join, duplicate join, and ignores closed peers)', async () => {
  const { room, storage, connectPeer, joinPeer } = createRoomHarness();

  // Earlier peer disconnected before sole peer sets password
  const stalePeer = await connectPeer({ roomCode: 'TEST02', explicitHeader: 'true' });
  stalePeer.readyState = 3; // CLOSED

  const solePeer = await connectPeer({ roomCode: 'TEST02', explicitHeader: 'true' });
  await joinPeer(solePeer, 'Alice');
  // Duplicate join must also preserve isExplicitRoom
  await joinPeer(solePeer, 'Alice', { backdateJoinedMs: 4000 });

  solePeer.sent.length = 0;

  await room.webSocketMessage(
    solePeer,
    JSON.stringify({ type: 'set-password', data: { passwordHash: VALID_PASSWORD_HASH } })
  );

  assert.equal(solePeer.sent.length, 1);
  assert.deepEqual(solePeer.sent[0], { type: 'set-password-result', success: true });
  assert.equal(storage.get('passwordHash'), VALID_PASSWORD_HASH);
});

// ============================================================================
// Frontend error mapping & locale coverage tests
// ============================================================================

test('Frontend handles ROOM_OCCUPIED in SET_PASSWORD_REJECTIONS, secureCreateErrorMessage, and all locales', () => {
  const appSource = readFileSync(fileURLToPath(new URL('../public/js/app.js', import.meta.url)), 'utf8');
  assert.match(appSource, /SET_PASSWORD_REJECTIONS[\s\S]*?'ROOM_OCCUPIED'/);
  assert.match(appSource, /case 'ROOM_OCCUPIED':[\s\S]*?i18n\.t\('room\.roomOccupied'\)/);

  const localesDir = fileURLToPath(new URL('../public/locales', import.meta.url));
  const localeFiles = readdirSync(localesDir).filter((f) => f.endsWith('.json'));
  assert.ok(localeFiles.length >= 9, 'expected at least 9 locale files');

  for (const file of localeFiles) {
    const json = JSON.parse(readFileSync(`${localesDir}/${file}`, 'utf8'));
    assert.equal(
      typeof json?.room?.roomOccupied,
      'string',
      `missing room.roomOccupied in ${file}`
    );
    assert.ok(
      json.room.roomOccupied.trim().length > 0,
      `empty room.roomOccupied in ${file}`
    );
  }
});
