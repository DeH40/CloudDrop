/**
 * CloudDrop - Regression & concurrency tests for in-memory auth failure counter caching
 *
 * Covers:
 * - Zero blockConcurrencyWhile calls on runtime auth paths (incrementBucketAuthFailures / handleAuth)
 * - Non-blocking concurrent relay-data, signaling, and /check-password during slow auth storage I/O
 * - Failure response frame awaits serialized persistence before replying
 * - Single lazy hydration per wake cycle shared across concurrent handleAuth calls
 * - Concurrent wrong-password frames lock out at exact bucket (10) and room (50) thresholds with zero lost updates
 * - Serialized write chain prevents out-of-order storage writes from clobbering newer counts
 * - Hibernation wake / DO restart reloads persisted counters and enforces active 10-minute window
 * - Window start semantics (no extension on repeat failures, reset & expired-bucket cleanup after window)
 * - Successful authentication clears room & caller bucket counters in memory and storage
 * - Rooms without a password perform zero auth-failure storage reads
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

// Transpile and load src/room.ts directly (same pattern as tests/device-type.test.mjs)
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

const TEST_PASSWORD_HASH = 'a'.repeat(64);

async function computeAuthResponse(passwordHash, nonce) {
  const data = new TextEncoder().encode(passwordHash + nonce);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createMockWebSocket(initialAttachment = null) {
  let attachment = initialAttachment
    ? structuredClone(initialAttachment)
    : null;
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

/**
 * Create a Room instance backed by an inspectable DurableObjectState mock.
 * Waits for constructor blockConcurrencyWhile initialization to settle.
 */
async function createTestRoom(options = {}) {
  const {
    storageMap = new Map(),
    sockets = [],
    roomCode = 'AUTH01',
    passwordHash = TEST_PASSWORD_HASH,
    onGet = null,
    onPut = null,
    onDelete = null,
    failOnRuntimeBlockConcurrency = true,
  } = options;

  if (passwordHash !== null && !storageMap.has('passwordHash')) {
    storageMap.set('passwordHash', passwordHash);
  }

  let constructorDone = false;
  let initPromise = Promise.resolve();
  let runtimeBlockConcurrencyCalls = 0;
  const getCalls = [];
  const putCalls = [];
  const deleteCalls = [];

  const state = {
    blockConcurrencyWhile(fn) {
      if (constructorDone) {
        runtimeBlockConcurrencyCalls += 1;
        if (failOnRuntimeBlockConcurrency) {
          throw new Error('Unexpected runtime call to blockConcurrencyWhile');
        }
      }
      const p = Promise.resolve().then(() => fn());
      if (!constructorDone) {
        initPromise = p;
      }
      return p;
    },
    storage: {
      async get(key) {
        getCalls.push(key);
        if (onGet) await onGet(key);
        const val = storageMap.get(key);
        return val === undefined ? undefined : structuredClone(val);
      },
      async put(key, val) {
        const cloned = structuredClone(val);
        putCalls.push({ key, val: cloned });
        if (onPut) await onPut(key, cloned);
        storageMap.set(key, cloned);
      },
      async delete(key) {
        deleteCalls.push(key);
        if (onDelete) await onDelete(key);
        storageMap.delete(key);
      },
      async getAlarm() {
        return null;
      },
      async setAlarm() {},
      async deleteAlarm() {},
    },
    getWebSockets: () => sockets,
    getTags: () => [roomCode],
    setWebSocketAutoResponse: () => {},
  };

  const room = new Room(state, {});
  await initPromise;
  constructorDone = true;

  return {
    room,
    storageMap,
    sockets,
    getCalls,
    putCalls,
    deleteCalls,
    getRuntimeBlockConcurrencyCalls: () => runtimeBlockConcurrencyCalls,
  };
}

function createUnauthSocket(
  bucket = 'bucket-a',
  nonce = crypto.randomUUID(),
  attempts = 0,
) {
  return createMockWebSocket({
    isAuthenticated: false,
    authChallenge: nonce,
    authAttempts: attempts,
    clientBucket: bucket,
  });
}

// ============================================================================
// Tests
// ============================================================================

test('regression: incrementBucketAuthFailures and handleAuth never call blockConcurrencyWhile', async () => {
  // Source-level guardrail: only constructor may call blockConcurrencyWhile
  const callMatches = roomSource.match(/\.blockConcurrencyWhile\s*\(/g) || [];
  assert.equal(
    callMatches.length,
    1,
    'src/room.ts should only call blockConcurrencyWhile in constructor',
  );

  // Runtime guardrail: failOnRuntimeBlockConcurrency=true throws if called at runtime
  const ws = createUnauthSocket('bucket-reg');
  const { room, getRuntimeBlockConcurrencyCalls } = await createTestRoom({
    sockets: [ws],
    failOnRuntimeBlockConcurrency: true,
  });

  // Failed auth attempt
  await room.webSocketMessage(
    ws,
    JSON.stringify({
      type: 'auth',
      data: { response: 'wrong-password-hash' },
    }),
  );
  assert.equal(ws.sent[0].error, 'PASSWORD_INCORRECT');

  // Successful auth attempt using the refreshed nonce
  const nextNonce = ws.deserializeAttachment().authChallenge;
  const validResponse = await computeAuthResponse(
    TEST_PASSWORD_HASH,
    nextNonce,
  );
  await room.webSocketMessage(
    ws,
    JSON.stringify({
      type: 'auth',
      data: { response: validResponse },
    }),
  );
  assert.equal(ws.sent[1].type, 'auth-success');
  assert.equal(getRuntimeBlockConcurrencyCalls(), 0);
});

test('concurrent relay-data, signaling, and /check-password do not wait on slow auth-failure storage writes', async () => {
  const peerA = createMockWebSocket({ isAuthenticated: true });
  const peerB = createMockWebSocket({ isAuthenticated: true });
  const attacker = createUnauthSocket('bucket-slow');
  const sockets = [peerA, peerB, attacker];

  const authPutGate = createDeferred();
  const authPutStarted = createDeferred();

  const { room } = await createTestRoom({
    sockets,
    onPut: async (key) => {
      if (key === 'authFailures') {
        authPutStarted.resolve();
        await authPutGate.promise;
      }
    },
  });

  // Authenticated peers join first
  await room.webSocketMessage(
    peerA,
    JSON.stringify({ type: 'join', data: { name: 'PeerA' } }),
  );
  await room.webSocketMessage(
    peerB,
    JSON.stringify({ type: 'join', data: { name: 'PeerB' } }),
  );
  const peerAId = peerA.deserializeAttachment().id;
  const peerBId = peerB.deserializeAttachment().id;
  peerA.sent.length = 0;
  peerB.sent.length = 0;

  // Start a failed auth attempt whose storage.put will stall on authPutGate
  const failedAuthPromise = room.webSocketMessage(
    attacker,
    JSON.stringify({
      type: 'auth',
      data: { response: 'bad-response' },
    }),
  );

  // Wait until the auth persistence write is actively in-flight
  await authPutStarted.promise;

  // Failure frame must NOT be sent yet while persistence is still pending (Requirement 5)
  assert.equal(
    attacker.sent.length,
    0,
    'PASSWORD_INCORRECT must wait for persistence write',
  );

  // While auth storage write is stalled, relay-data, signaling, and /check-password must all complete immediately
  await room.webSocketMessage(
    peerA,
    JSON.stringify({
      type: 'relay-data',
      to: peerBId,
      data: { type: 'chunk', index: 0, payload: 'abc' },
    }),
  );
  await room.webSocketMessage(
    peerA,
    JSON.stringify({
      type: 'offer',
      to: peerBId,
      data: { sdp: { type: 'offer', sdp: 'v=0' } },
    }),
  );
  const checkRes = await room.fetch(
    new Request('https://example.com/check-password'),
  );
  const checkJson = await checkRes.json();

  assert.equal(checkRes.status, 200);
  assert.deepEqual(checkJson, { hasPassword: true });
  assert.equal(peerB.sent.length, 2);
  assert.equal(peerB.sent[0].type, 'relay-data');
  assert.equal(peerB.sent[0].from, peerAId);
  assert.equal(peerB.sent[1].type, 'offer');
  assert.equal(peerB.sent[1].from, peerAId);

  // Still no error frame for attacker until storage write resolves
  assert.equal(attacker.sent.length, 0);

  // Release storage write and verify attacker now receives PASSWORD_INCORRECT
  authPutGate.resolve();
  await failedAuthPromise;
  assert.equal(attacker.sent.length, 1);
  assert.equal(attacker.sent[0].type, 'error');
  assert.equal(attacker.sent[0].error, 'PASSWORD_INCORRECT');
});

test('lazy hydration loads authFailures and authFailuresByBucket at most once per wake cycle across concurrent auth frames', async () => {
  const getGate = createDeferred();
  let getInvocations = 0;

  const sockets = Array.from({ length: 5 }, (_, i) =>
    createUnauthSocket(`bucket-${i}`),
  );
  const { room, getCalls } = await createTestRoom({
    sockets,
    onGet: async (key) => {
      if (key === 'authFailures' || key === 'authFailuresByBucket') {
        getInvocations += 1;
        await getGate.promise;
      }
    },
  });

  // Fire 5 concurrent auth frames before initial hydration resolves
  const pending = sockets.map((ws) =>
    room.webSocketMessage(
      ws,
      JSON.stringify({ type: 'auth', data: { response: 'wrong' } }),
    ),
  );

  // Allow microtasks to kick off the shared hydration promise
  await Promise.resolve();
  assert.equal(
    getInvocations,
    2,
    'only one pair of storage.get calls should be in flight',
  );

  getGate.resolve();
  await Promise.all(pending);

  const authFailureGets = getCalls.filter((k) => k === 'authFailures');
  const bucketFailureGets = getCalls.filter(
    (k) => k === 'authFailuresByBucket',
  );
  assert.equal(
    authFailureGets.length,
    1,
    'authFailures should be read once per wake cycle',
  );
  assert.equal(
    bucketFailureGets.length,
    1,
    'authFailuresByBucket should be read once per wake cycle',
  );

  // Subsequent auth attempt should not hit storage.get again
  await room.webSocketMessage(
    sockets[0],
    JSON.stringify({ type: 'auth', data: { response: 'wrong-2' } }),
  );
  assert.equal(getCalls.filter((k) => k === 'authFailures').length, 1);
  assert.equal(getCalls.filter((k) => k === 'authFailuresByBucket').length, 1);
});

test('concurrent wrong-password frames in same bucket have zero lost updates and lock out at exactly 10 attempts', async () => {
  const sockets = Array.from({ length: 12 }, () =>
    createUnauthSocket('bucket-shared'),
  );
  const { room, storageMap } = await createTestRoom({ sockets });

  await Promise.all(
    sockets.map((ws) =>
      room.webSocketMessage(
        ws,
        JSON.stringify({ type: 'auth', data: { response: 'wrong' } }),
      ),
    ),
  );

  const incorrectCount = sockets.filter(
    (ws) => ws.sent[0]?.error === 'PASSWORD_INCORRECT',
  ).length;
  const rateLimitedSockets = sockets.filter(
    (ws) => ws.sent[0]?.error === 'RATE_LIMIT_EXCEEDED',
  );

  assert.equal(
    incorrectCount,
    10,
    'exactly 10 attempts should receive PASSWORD_INCORRECT',
  );
  assert.equal(
    rateLimitedSockets.length,
    2,
    'attempts 11 and 12 should receive RATE_LIMIT_EXCEEDED',
  );
  for (const ws of rateLimitedSockets) {
    assert.deepEqual(ws.closed[0], {
      code: 4002,
      reason: 'RATE_LIMIT_EXCEEDED',
    });
  }

  assert.equal(storageMap.get('authFailures').count, 10);
  assert.equal(
    storageMap.get('authFailuresByBucket')['bucket-shared'].count,
    10,
  );
});

test('concurrent wrong-password frames across buckets lock out at exactly 50 room attempts', async () => {
  // 6 buckets x 10 sockets = 60 concurrent attempts
  const sockets = [];
  for (let b = 0; b < 6; b++) {
    for (let i = 0; i < 10; i++) {
      sockets.push(createUnauthSocket(`bucket-${b}`));
    }
  }

  const { room, storageMap } = await createTestRoom({ sockets });

  await Promise.all(
    sockets.map((ws) =>
      room.webSocketMessage(
        ws,
        JSON.stringify({ type: 'auth', data: { response: 'wrong' } }),
      ),
    ),
  );

  const incorrectCount = sockets.filter(
    (ws) => ws.sent[0]?.error === 'PASSWORD_INCORRECT',
  ).length;
  const rateLimitedSockets = sockets.filter(
    (ws) => ws.sent[0]?.error === 'RATE_LIMIT_EXCEEDED',
  );

  assert.equal(
    incorrectCount,
    50,
    'room should allow exactly 50 failed attempts',
  );
  assert.equal(
    rateLimitedSockets.length,
    10,
    'remaining 10 attempts should be locked out',
  );
  for (const ws of rateLimitedSockets) {
    assert.deepEqual(ws.closed[0], {
      code: 4002,
      reason: 'RATE_LIMIT_EXCEEDED',
    });
  }

  assert.equal(storageMap.get('authFailures').count, 50);
});

test('serialized write chain prevents out-of-order storage writes from overwriting newer counter values', async () => {
  const firstWriteGate = createDeferred();
  const roomPutSequence = [];
  let inFlightRoomPuts = 0;
  let maxConcurrentRoomPuts = 0;

  const ws1 = createUnauthSocket('bucket-order');
  const ws2 = createUnauthSocket('bucket-order');
  const ws3 = createUnauthSocket('bucket-order');

  const { room, storageMap } = await createTestRoom({
    sockets: [ws1, ws2, ws3],
    onPut: async (key, val) => {
      if (key === 'authFailures') {
        inFlightRoomPuts += 1;
        maxConcurrentRoomPuts = Math.max(
          maxConcurrentRoomPuts,
          inFlightRoomPuts,
        );
        roomPutSequence.push(val.count);
        if (val.count === 1) {
          await firstWriteGate.promise;
        }
        inFlightRoomPuts -= 1;
      }
    },
  });

  const p1 = room.webSocketMessage(
    ws1,
    JSON.stringify({ type: 'auth', data: { response: 'bad1' } }),
  );
  const p2 = room.webSocketMessage(
    ws2,
    JSON.stringify({ type: 'auth', data: { response: 'bad2' } }),
  );
  const p3 = room.webSocketMessage(
    ws3,
    JSON.stringify({ type: 'auth', data: { response: 'bad3' } }),
  );

  // Give microtasks a chance to schedule all 3
  await new Promise((r) => setTimeout(r, 10));
  firstWriteGate.resolve();
  await Promise.all([p1, p2, p3]);

  assert.equal(
    maxConcurrentRoomPuts,
    1,
    'serialized write chain must never overlap storage writes',
  );
  assert.deepEqual(
    roomPutSequence,
    [1, 2, 3],
    'storage writes must execute strictly in order',
  );
  assert.equal(storageMap.get('authFailures').count, 3);
  assert.equal(storageMap.get('authFailuresByBucket')['bucket-order'].count, 3);
});

test('hibernation wake / DO restart reloads persisted counters and enforces active 10-minute lockout', async () => {
  const sharedStorage = new Map();

  // First DO lifecycle: record 9 failures in bucket-hib
  const firstSockets = Array.from({ length: 9 }, () =>
    createUnauthSocket('bucket-hib'),
  );
  const { room: roomBeforeSleep } = await createTestRoom({
    storageMap: sharedStorage,
    sockets: firstSockets,
  });

  for (const ws of firstSockets) {
    await roomBeforeSleep.webSocketMessage(
      ws,
      JSON.stringify({ type: 'auth', data: { response: 'wrong' } }),
    );
  }
  assert.equal(sharedStorage.get('authFailures').count, 9);
  assert.equal(
    sharedStorage.get('authFailuresByBucket')['bucket-hib'].count,
    9,
  );

  // Simulate hibernation wake by constructing a brand-new Room instance over the same storage
  const wakeWs1 = createUnauthSocket('bucket-hib');
  const wakeWs2 = createUnauthSocket('bucket-hib');
  const { room: roomAfterWake } = await createTestRoom({
    storageMap: sharedStorage,
    sockets: [wakeWs1, wakeWs2],
  });

  // 10th attempt fails and reaches the bucket limit
  await roomAfterWake.webSocketMessage(
    wakeWs1,
    JSON.stringify({ type: 'auth', data: { response: 'wrong' } }),
  );
  assert.equal(wakeWs1.sent[0].error, 'PASSWORD_INCORRECT');
  assert.equal(
    sharedStorage.get('authFailuresByBucket')['bucket-hib'].count,
    10,
  );

  // 11th attempt is immediately locked out with 4002
  await roomAfterWake.webSocketMessage(
    wakeWs2,
    JSON.stringify({ type: 'auth', data: { response: 'wrong' } }),
  );
  assert.equal(wakeWs2.sent[0].error, 'RATE_LIMIT_EXCEEDED');
  assert.deepEqual(wakeWs2.closed[0], {
    code: 4002,
    reason: 'RATE_LIMIT_EXCEEDED',
  });
});

test('windowStart is preserved within the 10-minute window and resets + prunes expired buckets after expiry', async () => {
  const originalNow = Date.now;
  let fakeNow = 1_700_000_000_000;
  Date.now = () => fakeNow;

  try {
    const ws1 = createUnauthSocket('bucket-win');
    const ws2 = createUnauthSocket('bucket-other');
    const { room, storageMap } = await createTestRoom({ sockets: [ws1, ws2] });

    // Failure 1 at t0
    await room.webSocketMessage(
      ws1,
      JSON.stringify({ type: 'auth', data: { response: 'wrong' } }),
    );
    const t0 = fakeNow;
    assert.deepEqual(storageMap.get('authFailures'), {
      count: 1,
      windowStart: t0,
    });
    assert.deepEqual(storageMap.get('authFailuresByBucket')['bucket-win'], {
      count: 1,
      windowStart: t0,
    });

    // Failure 2 at t0 + 5 minutes: windowStart must NOT advance
    fakeNow = t0 + 5 * 60 * 1000;
    await room.webSocketMessage(
      ws1,
      JSON.stringify({ type: 'auth', data: { response: 'wrong' } }),
    );
    assert.deepEqual(storageMap.get('authFailures'), {
      count: 2,
      windowStart: t0,
    });
    assert.deepEqual(storageMap.get('authFailuresByBucket')['bucket-win'], {
      count: 2,
      windowStart: t0,
    });

    // Advance past 10-minute window (t0 + 10m + 1ms): window resets and expired bucket-win is pruned
    fakeNow = t0 + 10 * 60 * 1000 + 1;
    await room.webSocketMessage(
      ws2,
      JSON.stringify({ type: 'auth', data: { response: 'wrong' } }),
    );
    assert.deepEqual(storageMap.get('authFailures'), {
      count: 1,
      windowStart: fakeNow,
    });
    assert.equal(
      'bucket-win' in storageMap.get('authFailuresByBucket'),
      false,
      'expired bucket should be pruned',
    );
    assert.deepEqual(storageMap.get('authFailuresByBucket')['bucket-other'], {
      count: 1,
      windowStart: fakeNow,
    });
  } finally {
    Date.now = originalNow;
  }
});

test('successful authentication clears room counter and caller bucket counter in memory and storage', async () => {
  const wsA = createUnauthSocket('bucket-a');
  const wsB = createUnauthSocket('bucket-b');
  const { room, storageMap } = await createTestRoom({ sockets: [wsA, wsB] });

  // Both buckets record a failure
  await room.webSocketMessage(
    wsA,
    JSON.stringify({ type: 'auth', data: { response: 'wrong' } }),
  );
  await room.webSocketMessage(
    wsB,
    JSON.stringify({ type: 'auth', data: { response: 'wrong' } }),
  );
  assert.equal(storageMap.get('authFailures').count, 2);
  assert.equal(storageMap.get('authFailuresByBucket')['bucket-a'].count, 1);
  assert.equal(storageMap.get('authFailuresByBucket')['bucket-b'].count, 1);

  // wsA authenticates successfully
  const nonceA = wsA.deserializeAttachment().authChallenge;
  const validA = await computeAuthResponse(TEST_PASSWORD_HASH, nonceA);
  await room.webSocketMessage(
    wsA,
    JSON.stringify({ type: 'auth', data: { response: validA } }),
  );

  assert.equal(wsA.sent.at(-1).type, 'auth-success');
  assert.equal(
    storageMap.has('authFailures'),
    false,
    'room authFailures should be deleted from storage',
  );
  assert.equal(
    'bucket-a' in storageMap.get('authFailuresByBucket'),
    false,
    'caller bucket should be cleared',
  );
  assert.equal(
    storageMap.get('authFailuresByBucket')['bucket-b'].count,
    1,
    'other buckets should remain intact',
  );

  // Next failure from a fresh socket in bucket-a should start from count 1 (in-memory cache was also cleared)
  const wsA2 = createUnauthSocket('bucket-a');
  await room.webSocketMessage(
    wsA2,
    JSON.stringify({ type: 'auth', data: { response: 'wrong' } }),
  );
  assert.equal(storageMap.get('authFailures').count, 1);
  assert.equal(storageMap.get('authFailuresByBucket')['bucket-a'].count, 1);
});

test('rooms without a password perform zero auth-failure storage reads', async () => {
  const ws = createMockWebSocket({ isAuthenticated: true });
  const { room, getCalls } = await createTestRoom({
    sockets: [ws],
    passwordHash: null,
  });

  await room.webSocketMessage(
    ws,
    JSON.stringify({ type: 'join', data: { name: 'OpenPeer' } }),
  );
  const checkRes = await room.fetch(
    new Request('https://example.com/check-password'),
  );
  assert.deepEqual(await checkRes.json(), { hasPassword: false });

  assert.equal(getCalls.includes('authFailures'), false);
  assert.equal(getCalls.includes('authFailuresByBucket'), false);
});
