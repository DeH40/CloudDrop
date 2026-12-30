/**
 * CloudDrop - Regression tests for scoped auth lockouts & client bucket derivation
 *
 * Covers:
 * - Room.getGlobalAuthThrottleDelayMs stays 0 below threshold and bounded (< 8s) above threshold
 * - Room.handleAuth enforces per-connection (5) and per-bucket (10) hard limits
 * - Room.handleAuth allows valid credentials from unaffected buckets after 50 room-wide failures
 * - Room.handleAuth only clears the authenticating bucket on success (preserving other buckets' lockouts)
 * - Room.handleAuth does not cross-client lock when clientBucket is empty
 * - src/index.ts resolveClientBucket & handleWebSocket do not fall back to shared 'local-dev'
 *   and strip spoofed X-Client-Bucket when CF-Connecting-IP is absent
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createHash, timingSafeEqual as nodeTimingSafeEqual } from 'node:crypto';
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

function transpileTs(relativePath, replacements = []) {
  const fullPath = fileURLToPath(new URL(relativePath, import.meta.url));
  let source = readFileSync(fullPath, 'utf8');
  for (const [from, to] of replacements) {
    source = source.replace(from, to);
  }
  return ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
}

const roomCode = transpileTs('../src/room.ts');
const roomUrl = `data:text/javascript;base64,${Buffer.from(roomCode, 'utf8').toString('base64')}`;
const { Room } = await import(roomUrl);

const indexCode = transpileTs('../src/index.ts', [
  [
    "import { Room, isAllowedWebSocketOrigin } from './room';",
    `import { Room, isAllowedWebSocketOrigin } from '${roomUrl}';`,
  ],
]);
const indexUrl = `data:text/javascript;base64,${Buffer.from(indexCode, 'utf8').toString('base64')}`;
const indexModule = await import(indexUrl);
const { resolveClientBucket, generateRoomId } = indexModule;
const worker = indexModule.default;

function sha256Hex(input) {
  return createHash('sha256').update(input).digest('hex');
}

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

async function createProtectedRoom(passwordHash, roomCode = 'LOCK01') {
  const storage = new Map([['passwordHash', passwordHash]]);
  const sockets = [];
  let blockConcurrencyCalls = 0;

  const state = {
    blockConcurrencyWhile: async (fn) => {
      blockConcurrencyCalls += 1;
      return fn();
    },
    storage: {
      get: async (key) => {
        const val = storage.get(key);
        return val === undefined ? undefined : structuredClone(val);
      },
      put: async (key, val) => {
        storage.set(key, structuredClone(val));
      },
      delete: async (key) => {
        storage.delete(key);
      },
      getAlarm: async () => null,
      setAlarm: async () => {},
      deleteAlarm: async () => {},
    },
    getWebSockets: () => sockets,
    getTags: () => [roomCode],
  };

  const room = new Room(state, {});
  // Wait for constructor's blockConcurrencyWhile to finish loading passwordHash
  await Promise.resolve();
  return {
    room,
    storage,
    sockets,
    getBlockConcurrencyCalls: () => blockConcurrencyCalls,
  };
}

function createUnauthSocket(clientBucket, nonce = 'nonce-initial') {
  return createMockWebSocket({
    isAuthenticated: false,
    authChallenge: nonce,
    authAttempts: 0,
    clientBucket,
  });
}

test('Room.getGlobalAuthThrottleDelayMs is 0 below 50 and bounded below 8s above 50', () => {
  assert.equal(Room.getGlobalAuthThrottleDelayMs(0), 0);
  assert.equal(Room.getGlobalAuthThrottleDelayMs(49), 0);

  const atThreshold = Room.getGlobalAuthThrottleDelayMs(50);
  const aboveThreshold = Room.getGlobalAuthThrottleDelayMs(60);
  const extreme = Room.getGlobalAuthThrottleDelayMs(10000);

  assert.ok(atThreshold > 0, 'delay should be > 0 at threshold');
  assert.ok(aboveThreshold > atThreshold, 'delay should increase progressively');
  assert.ok(extreme <= 2000, `delay ${extreme}ms must stay bounded well below 8s client timeout`);
  assert.ok(extreme < 8000, 'delay must stay strictly below client 8s challenge timeout');
});

test('50 failed attempts across 5 buckets do not lock out a 6th bucket with valid password', async () => {
  const passwordHash = sha256Hex('room-secret-1');
  const { room, storage, getBlockConcurrencyCalls } = await createProtectedRoom(passwordHash);

  const attackerBuckets = ['bucket-1', 'bucket-2', 'bucket-3', 'bucket-4', 'bucket-5'];

  // 5 buckets x 2 connections x 5 failed attempts = 50 total failures
  for (const bucket of attackerBuckets) {
    for (let conn = 0; conn < 2; conn++) {
      const ws = createUnauthSocket(bucket, `nonce-${bucket}-${conn}`);
      for (let attempt = 0; attempt < 5; attempt++) {
        await room.webSocketMessage(ws, JSON.stringify({
          type: 'auth',
          data: { response: '0'.repeat(64) },
        }));
      }
      assert.equal(ws.closed.length, 1, 'connection should close after 5 failed attempts');
      assert.equal(ws.closed[0].code, 4002);
    }
  }

  // Verify global counter reached 50 without runtime blockConcurrencyWhile calls
  assert.equal(storage.get('authFailures').count, 50);
  assert.equal(getBlockConcurrencyCalls(), 1, 'only constructor should call blockConcurrencyWhile');

  // Offending bucket must be rejected even with valid password
  const attackerWs = createUnauthSocket('bucket-1', 'nonce-attacker-retry');
  await room.webSocketMessage(attackerWs, JSON.stringify({
    type: 'auth',
    data: { response: sha256Hex(passwordHash + 'nonce-attacker-retry') },
  }));
  assert.equal(attackerWs.sent[0].type, 'error');
  assert.equal(attackerWs.sent[0].error, 'RATE_LIMIT_EXCEEDED');
  assert.equal(attackerWs.closed[0].code, 4002);

  // Legitimate client from 6th bucket with valid password must succeed
  const legitWs = createUnauthSocket('bucket-6', 'nonce-legit-6');
  await room.webSocketMessage(legitWs, JSON.stringify({
    type: 'auth',
    data: { response: sha256Hex(passwordHash + 'nonce-legit-6') },
  }));
  assert.equal(legitWs.sent[0].type, 'auth-success');
  assert.equal(legitWs.closed.length, 0);
  assert.equal(legitWs.deserializeAttachment().isAuthenticated, true);

  // Offending bucket must STILL be locked out after bucket-6 authenticated
  const attackerWsAfter = createUnauthSocket('bucket-1', 'nonce-attacker-after');
  await room.webSocketMessage(attackerWsAfter, JSON.stringify({
    type: 'auth',
    data: { response: sha256Hex(passwordHash + 'nonce-attacker-after') },
  }));
  assert.equal(attackerWsAfter.sent[0].type, 'error');
  assert.equal(attackerWsAfter.sent[0].error, 'RATE_LIMIT_EXCEEDED');
  assert.equal(attackerWsAfter.closed[0].code, 4002);
});

test('missing clientBucket does not cause cross-client lockout after 10 failures', async () => {
  const passwordHash = sha256Hex('room-secret-2');
  const { room } = await createProtectedRoom(passwordHash, 'LOCK02');

  // 10 failed attempts across 2 connections with empty clientBucket (missing CF-Connecting-IP)
  for (let conn = 0; conn < 2; conn++) {
    const ws = createUnauthSocket('', `nonce-empty-${conn}`);
    for (let attempt = 0; attempt < 5; attempt++) {
      await room.webSocketMessage(ws, JSON.stringify({
        type: 'auth',
        data: { response: 'f'.repeat(64) },
      }));
    }
    assert.equal(ws.closed.length, 1);
    assert.equal(ws.closed[0].code, 4002);
  }

  // Fresh legitimate client without clientBucket must succeed
  const legitWs = createUnauthSocket('', 'nonce-legit-empty');
  await room.webSocketMessage(legitWs, JSON.stringify({
    type: 'auth',
    data: { response: sha256Hex(passwordHash + 'nonce-legit-empty') },
  }));
  assert.equal(legitWs.sent[0].type, 'auth-success');
  assert.equal(legitWs.closed.length, 0);
});

test('resolveClientBucket hashes CF-Connecting-IP and returns null when absent', async () => {
  const withCf = new Request('https://example.com/ws?room=ABC123', {
    headers: { 'CF-Connecting-IP': '198.51.100.42' },
  });
  const sameSubnet = new Request('https://example.com/ws?room=ABC123', {
    headers: { 'CF-Connecting-IP': '198.51.100.99' },
  });
  const otherSubnet = new Request('https://example.com/ws?room=ABC123', {
    headers: { 'CF-Connecting-IP': '203.0.113.10' },
  });
  const withoutCf = new Request('https://example.com/ws?room=ABC123', {
    headers: {
      'X-Forwarded-For': '198.51.100.42',
      'X-Client-Bucket': 'spoofed-bucket',
    },
  });

  const b1 = await resolveClientBucket(withCf);
  const b2 = await resolveClientBucket(sameSubnet);
  const b3 = await resolveClientBucket(otherSubnet);
  const b4 = await resolveClientBucket(withoutCf);

  assert.equal(b1, await generateRoomId('198.51.100.42'));
  assert.equal(b1, b2, 'same /24 subnet should map to same bucket');
  assert.notEqual(b1, b3, 'different /24 subnets should map to different buckets');
  assert.equal(b4, null, 'missing CF-Connecting-IP must return null and ignore X-Forwarded-For');

  for (const loopback of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
    const req = new Request('https://example.com/ws?room=ABC123', {
      headers: { 'CF-Connecting-IP': loopback },
    });
    assert.equal(await resolveClientBucket(req), null, `loopback ${loopback} must not share a bucket`);
  }
});

test('worker handleWebSocket strips spoofed X-Client-Bucket when CF-Connecting-IP is absent', async () => {
  let forwardedHeaders = null;
  const fakeEnv = {
    ROOM: {
      idFromName: (name) => name,
      get: () => ({
        fetch: async (req) => {
          forwardedHeaders = req.headers;
          return new Response('ok', { status: 200 });
        },
      }),
    },
  };

  // Without CF-Connecting-IP: spoofed X-Client-Bucket must be stripped
  await worker.fetch(
    new Request('https://example.com/ws?room=LOCK01', {
      headers: {
        Upgrade: 'websocket',
        Origin: 'https://example.com',
        'X-Client-Bucket': 'spoofed-bucket',
      },
    }),
    fakeEnv,
    {}
  );
  assert.equal(forwardedHeaders.get('X-Client-Bucket'), null);

  // With CF-Connecting-IP: X-Client-Bucket must be set to hashed bucket
  await worker.fetch(
    new Request('https://example.com/ws?room=LOCK01', {
      headers: {
        Upgrade: 'websocket',
        Origin: 'https://example.com',
        'CF-Connecting-IP': '203.0.113.10',
        'X-Client-Bucket': 'spoofed-bucket',
      },
    }),
    fakeEnv,
    {}
  );
  assert.equal(forwardedHeaders.get('X-Client-Bucket'), await generateRoomId('203.0.113.10'));
});
