/**
 * CloudDrop - Unit tests for per-room and per-bucket WebSocket connection caps
 * and idle unauthenticated socket expiration (CWE-400 mitigation).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { timingSafeEqual as nodeTimingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

// Shim Cloudflare Workers crypto.subtle.timingSafeEqual when running in Node
if (typeof crypto.subtle.timingSafeEqual !== 'function') {
  Object.defineProperty(crypto.subtle, 'timingSafeEqual', {
    configurable: true,
    writable: true,
    value(a, b) {
      const viewA = ArrayBuffer.isView(a) ? new Uint8Array(a.buffer, a.byteOffset, a.byteLength) : new Uint8Array(a);
      const viewB = ArrayBuffer.isView(b) ? new Uint8Array(b.buffer, b.byteOffset, b.byteLength) : new Uint8Array(b);
      return nodeTimingSafeEqual(viewA, viewB);
    },
  });
}

globalThis.WebSocketRequestResponsePair = class WebSocketRequestResponsePair {
  constructor(req, res) {
    this.request = req;
    this.response = res;
  }
};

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
const roomModule = await import(transpileToDataUrl(roomSource));
const { Room } = roomModule;

async function sha256Hex(input) {
  const hashBuffer = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function makeWsRequest(bucket, roomCode = 'CAP001') {
  const headers = new Headers({
    Upgrade: 'websocket',
    Origin: 'https://clouddrop.example',
    'X-Room-Code': roomCode,
  });
  if (bucket !== undefined) {
    headers.set('X-Client-Bucket', bucket);
  }
  return new Request(`https://clouddrop.example/ws?room=${roomCode}`, { headers });
}

function createRoomHarness({ passwordHash = null } = {}) {
  const storage = new Map();
  if (passwordHash !== null) {
    storage.set('passwordHash', passwordHash);
  }
  const sockets = [];
  let alarmAt = null;
  let pairCreations = 0;

  let initPromise = Promise.resolve();

  const state = {
    blockConcurrencyWhile: (fn) => {
      initPromise = Promise.resolve(fn());
      return initPromise;
    },
    storage: {
      get: async (key) => storage.get(key),
      put: async (key, val) => storage.set(key, val),
      delete: async (key) => storage.delete(key),
      getAlarm: async () => alarmAt,
      setAlarm: async (ts) => {
        alarmAt = ts;
      },
      deleteAlarm: async () => {
        alarmAt = null;
      },
    },
    acceptWebSocket: (ws) => {
      sockets.push(ws);
    },
    getWebSockets: () => sockets.filter((s) => s.readyState !== 3),
    getTags: () => ['CAP001'],
    setWebSocketAutoResponse: () => {},
  };

  const prevWebSocketPair = globalThis.WebSocketPair;
  const prevResponse = globalThis.Response;

  globalThis.WebSocketPair = class MockWebSocketPair {
    constructor() {
      pairCreations++;
      let attachment = null;
      const sent = [];
      const closeEvents = [];
      this[0] = { role: 'client' };
      this[1] = {
        role: 'server',
        readyState: 1,
        sent,
        closeEvents,
        serializeAttachment(data) {
          attachment = structuredClone(data);
        },
        deserializeAttachment() {
          return attachment ? structuredClone(attachment) : null;
        },
        send(payload) {
          sent.push(JSON.parse(payload));
        },
        close(code = 1000, reason = '') {
          this.readyState = 3;
          closeEvents.push({ code, reason });
        },
      };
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

  const room = new Room(state, {});

  return {
    room,
    ready: initPromise,
    storage,
    sockets,
    getAlarm: () => alarmAt,
    getPairCreations: () => pairCreations,
    restore() {
      globalThis.WebSocketPair = prevWebSocketPair;
      globalThis.Response = prevResponse;
    },
  };
}

function withMockedNow(initialNow) {
  let currentNow = initialNow;
  const realNow = Date.now;
  Date.now = () => currentNow;
  return {
    get now() {
      return currentNow;
    },
    advance(ms) {
      currentNow += ms;
    },
    restore() {
      Date.now = realNow;
    },
  };
}

test('Room.handleWebSocket enforces MAX_CONNECTIONS_PER_BUCKET (429) and preserves clientBucket across join', async () => {
  const harness = createRoomHarness();
  try {
    const bucketA = 'bucket-alpha';
    const bucketB = 'bucket-beta';

    // Accept up to MAX_CONNECTIONS_PER_BUCKET connections from bucketA and join each one
    for (let i = 0; i < Room.MAX_CONNECTIONS_PER_BUCKET; i++) {
      const res = await harness.room.fetch(makeWsRequest(bucketA));
      assert.equal(res.status, 101, `connection ${i + 1} from bucketA should succeed`);
      const serverWs = harness.sockets[harness.sockets.length - 1];
      await harness.room.webSocketMessage(
        serverWs,
        JSON.stringify({ type: 'join', data: { name: `peer-${i}`, deviceType: 'desktop' } })
      );
      const att = serverWs.deserializeAttachment();
      assert.equal(att.clientBucket, bucketA, 'handleJoin must preserve clientBucket');
      assert.equal(typeof att.connectedAt, 'number', 'handleJoin must preserve connectedAt');
    }

    const pairsBeforeReject = harness.getPairCreations();

    // 11th connection from bucketA must be rejected with 429 before allocating WebSocketPair
    const rejectedRes = await harness.room.fetch(makeWsRequest(bucketA));
    assert.equal(rejectedRes.status, 429);
    assert.equal(
      harness.getPairCreations(),
      pairsBeforeReject,
      'must reject before creating WebSocketPair'
    );

    // Another bucket can still connect
    const otherBucketRes = await harness.room.fetch(makeWsRequest(bucketB));
    assert.equal(otherBucketRes.status, 101);

    // Closing one socket from bucketA frees a slot for bucketA
    harness.sockets[0].close(1000, 'bye');
    const retryRes = await harness.room.fetch(makeWsRequest(bucketA));
    assert.equal(retryRes.status, 101);
  } finally {
    harness.restore();
  }
});

test('Room.handleWebSocket enforces MAX_CONNECTIONS_PER_ROOM (503) across buckets', async () => {
  const harness = createRoomHarness();
  try {
    // Fill room to MAX_CONNECTIONS_PER_ROOM using distinct buckets (MAX_CONNECTIONS_PER_BUCKET each)
    for (let i = 0; i < Room.MAX_CONNECTIONS_PER_ROOM; i++) {
      const bucket = `bucket-${Math.floor(i / Room.MAX_CONNECTIONS_PER_BUCKET)}`;
      const res = await harness.room.fetch(makeWsRequest(bucket));
      assert.equal(res.status, 101, `connection ${i + 1} should succeed`);
    }

    const pairsBeforeReject = harness.getPairCreations();

    // 51st connection from a brand new bucket must fail with 503 before allocating WebSocketPair
    const rejectedRes = await harness.room.fetch(makeWsRequest('bucket-overflow'));
    assert.equal(rejectedRes.status, 503);
    assert.equal(
      harness.getPairCreations(),
      pairsBeforeReject,
      'must reject with 503 before creating WebSocketPair'
    );

    // Closing one socket frees a room slot
    harness.sockets[0].close(1000, 'leaving');
    const retryRes = await harness.room.fetch(makeWsRequest('bucket-overflow'));
    assert.equal(retryRes.status, 101);
  } finally {
    harness.restore();
  }
});

test('Expired unauthenticated sockets are swept on handleWebSocket and alarm while preserving active authenticated peers', async () => {
  const clock = withMockedNow(1_000_000);
  const passwordHash = 'a'.repeat(64);
  const harness = createRoomHarness({ passwordHash });

  try {
    await harness.ready;

    // 1. Connect and authenticate peer 1
    const res1 = await harness.room.fetch(makeWsRequest('bucket-auth'));
    assert.equal(res1.status, 101);
    const authWs = harness.sockets[0];
    assert.equal(authWs.deserializeAttachment().connectedAt, clock.now);
    const challenge1 = authWs.sent.find((m) => m.type === 'challenge');
    assert.ok(challenge1);

    const authResp1 = await sha256Hex(passwordHash + challenge1.data.nonce);
    await harness.room.webSocketMessage(
      authWs,
      JSON.stringify({ type: 'auth', data: { response: authResp1 } })
    );
    assert.equal(authWs.deserializeAttachment().isAuthenticated, true);
    assert.equal(harness.getAlarm(), null, 'no alarm needed when all sockets are authenticated');

    // 2. Connect an unauthenticated socket (staleWs) while authenticated peer is active
    clock.advance(5_000);
    const res2 = await harness.room.fetch(makeWsRequest('bucket-flood'));
    assert.equal(res2.status, 101);
    const staleWs = harness.sockets[1];
    assert.equal(staleWs.deserializeAttachment().isAuthenticated, false);
    assert.equal(staleWs.deserializeAttachment().connectedAt, clock.now);

    const expectedExpiry1 = clock.now + Room.UNAUTHENTICATED_GRACE_MS + 1;
    assert.equal(
      harness.getAlarm(),
      expectedExpiry1,
      'alarm must be scheduled for unauthenticated socket even when authenticated peers exist'
    );

    // 3. Connect a second unauthenticated socket (freshWs) 10s later
    clock.advance(10_000);
    const res3 = await harness.room.fetch(makeWsRequest('bucket-flood'));
    assert.equal(res3.status, 101);
    const freshWs = harness.sockets[2];
    const expectedExpiry2 = clock.now + Room.UNAUTHENTICATED_GRACE_MS + 1;
    assert.equal(harness.getAlarm(), expectedExpiry1, 'alarm should keep earliest expiry');

    // 4. Advance past staleWs expiry (but before freshWs expiry) and trigger alarm
    clock.advance(Room.UNAUTHENTICATED_GRACE_MS - 10_000 + 1);
    await harness.room.alarm();

    assert.equal(staleWs.readyState, 3, 'expired unauthenticated socket must be closed');
    assert.equal(staleWs.closeEvents[0].code, 4003);
    assert.equal(freshWs.readyState, 1, 'non-expired unauthenticated socket must remain open');
    assert.equal(authWs.readyState, 1, 'authenticated peer must NOT be disconnected');
    assert.equal(harness.storage.get('passwordHash'), passwordHash, 'passwordHash must remain intact');
    assert.equal(harness.getAlarm(), expectedExpiry2, 'alarm must reschedule for remaining unauth socket');

    // 5. Fill bucket-flood with unauthenticated sockets, then expire them and verify handleWebSocket sweeps them
    for (let i = 1; i < Room.MAX_CONNECTIONS_PER_BUCKET; i++) {
      const r = await harness.room.fetch(makeWsRequest('bucket-flood'));
      assert.equal(r.status, 101);
    }
    // At cap now -> 429
    const cappedRes = await harness.room.fetch(makeWsRequest('bucket-flood'));
    assert.equal(cappedRes.status, 429);

    // Advance past UNAUTHENTICATED_GRACE_MS so all unauthenticated sockets in bucket-flood expire
    clock.advance(Room.UNAUTHENTICATED_GRACE_MS + 1);
    const afterSweepRes = await harness.room.fetch(makeWsRequest('bucket-flood'));
    assert.equal(
      afterSweepRes.status,
      101,
      'handleWebSocket must sweep expired unauthenticated sockets before enforcing caps'
    );
    assert.equal(freshWs.readyState, 3);
    assert.equal(freshWs.closeEvents[0].code, 4003);
    assert.equal(authWs.readyState, 1, 'authenticated peer must still be open');
  } finally {
    clock.restore();
    harness.restore();
  }
});

test('Room.alarm does not prematurely destroy an idle password-protected room when pruning unauthenticated sockets', async () => {
  const clock = withMockedNow(2_000_000);
  const passwordHash = 'b'.repeat(64);
  const harness = createRoomHarness({ passwordHash });

  try {
    await harness.ready;
    const initialInactivityAlarm = harness.getAlarm();
    assert.ok(initialInactivityAlarm > clock.now);

    // Unauthenticated socket connects 1s later -> shortens alarm to 30s sweep
    clock.advance(1_000);
    const res = await harness.room.fetch(makeWsRequest('bucket-probe'));
    assert.equal(res.status, 101);
    const probeWs = harness.sockets[0];
    assert.equal(harness.getAlarm(), clock.now + Room.UNAUTHENTICATED_GRACE_MS + 1);

    // Alarm fires after 30s -> closes probeWs (4003), preserves passwordHash, restores inactivity alarm
    clock.advance(Room.UNAUTHENTICATED_GRACE_MS + 1);
    await harness.room.alarm();
    assert.equal(probeWs.readyState, 3);
    assert.equal(probeWs.closeEvents[0].code, 4003);
    assert.equal(harness.storage.get('passwordHash'), passwordHash, 'room must not be destroyed before SECURE_ROOM_TTL');
    assert.equal(harness.getAlarm(), initialInactivityAlarm, 'inactivity alarm must be restored');

    // Advance to initialInactivityAlarm -> now the empty secure room is destroyed
    clock.advance(initialInactivityAlarm - clock.now);
    await harness.room.alarm();
    assert.equal(harness.storage.get('passwordHash'), undefined, 'room must be destroyed once SECURE_ROOM_TTL elapses');
  } finally {
    clock.restore();
    harness.restore();
  }
});

test('Expired unauthenticated socket is closed with 4003 if it sends a message after grace period', async () => {
  const clock = withMockedNow(3_000_000);
  const passwordHash = 'c'.repeat(64);
  const harness = createRoomHarness({ passwordHash });

  try {
    await harness.ready;
    const res = await harness.room.fetch(makeWsRequest('bucket-late'));
    assert.equal(res.status, 101);
    const lateWs = harness.sockets[0];
    const challenge = lateWs.sent.find((m) => m.type === 'challenge');
    assert.ok(challenge);

    // Advance past UNAUTHENTICATED_GRACE_MS without firing alarm
    clock.advance(Room.UNAUTHENTICATED_GRACE_MS + 1);
    const authResp = await sha256Hex(passwordHash + challenge.data.nonce);
    await harness.room.webSocketMessage(
      lateWs,
      JSON.stringify({ type: 'auth', data: { response: authResp } })
    );

    assert.equal(lateWs.readyState, 3, 'late unauthenticated socket must be closed');
    assert.equal(lateWs.closeEvents[0].code, 4003);
    assert.equal(
      lateWs.sent.some((m) => m.type === 'auth-success'),
      false,
      'must not authenticate after grace period'
    );
  } finally {
    clock.restore();
    harness.restore();
  }
});
