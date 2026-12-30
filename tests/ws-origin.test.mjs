/**
 * CloudDrop - Unit tests for strict WebSocket Origin validation (CSWSH protection)
 *
 * Covers:
 * - isAllowedWebSocketOrigin helper: same-origin, foreign origin, malformed origin,
 *   missing origin, and optional ALLOWED_ORIGINS allowlist (no wildcard matching)
 * - Worker entry point (src/index.ts): rejects invalid Origin with 403 + security headers
 *   before routing to Durable Object, and forwards allowed Origin requests
 * - Durable Object defense-in-depth (src/room.ts): Room.handleWebSocket rejects invalid
 *   Origin with 403 and accepts matching / allowlisted origins
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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

const roomSource = readFileSync(
  fileURLToPath(new URL('../src/room.ts', import.meta.url)),
  'utf8',
);
const roomDataUrl = transpileToDataUrl(roomSource);
const roomModule = await import(roomDataUrl);
const { Room, isAllowedWebSocketOrigin } = roomModule;

const indexSource = readFileSync(
  fileURLToPath(new URL('../src/index.ts', import.meta.url)),
  'utf8',
);
const indexSourceRewritten = indexSource.replace(
  /from ['"]\.\/room['"]/g,
  `from '${roomDataUrl}'`,
);
const indexModule = await import(transpileToDataUrl(indexSourceRewritten));
const worker = indexModule.default;

function makeWsRequest(urlStr, origin) {
  const headers = new Headers({ Upgrade: 'websocket' });
  if (origin !== undefined) {
    headers.set('Origin', origin);
  }
  return new Request(urlStr, { headers });
}

function createMockRoomEnv(extraEnv = {}) {
  let forwardedRequest = null;
  const env = {
    ...extraEnv,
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

function createRoomInstance(env = {}) {
  const storage = new Map();
  let acceptedSocket = null;
  const state = {
    blockConcurrencyWhile: (fn) => fn(),
    storage: {
      get: async (key) => storage.get(key),
      put: async (key, val) => storage.set(key, val),
      delete: async (key) => storage.delete(key),
      getAlarm: async () => null,
      setAlarm: async () => {},
      deleteAlarm: async () => {},
    },
    acceptWebSocket: (ws) => {
      acceptedSocket = ws;
    },
    getWebSockets: () => (acceptedSocket ? [acceptedSocket] : []),
    getTags: () => ['TEST01'],
    setWebSocketAutoResponse: () => {},
  };
  return {
    room: new Room(state, env),
    getAcceptedSocket: () => acceptedSocket,
  };
}

// ============================================================================
// Helper tests: isAllowedWebSocketOrigin
// ============================================================================

test('isAllowedWebSocketOrigin accepts exact same-origin HTTP and HTTPS requests', () => {
  const cases = [
    ['https://clouddrop.example/ws', 'https://clouddrop.example'],
    [
      'https://clouddrop.example:8443/ws?room=ABC123',
      'https://clouddrop.example:8443',
    ],
    ['http://localhost:8787/ws', 'http://localhost:8787'],
    ['http://127.0.0.1:18801/ws', 'http://127.0.0.1:18801'],
  ];
  for (const [reqUrl, origin] of cases) {
    const req = makeWsRequest(reqUrl, origin);
    assert.equal(
      isAllowedWebSocketOrigin(req, new URL(reqUrl), {}),
      true,
      `expected ${origin} to be allowed for ${reqUrl}`,
    );
  }
});

test('isAllowedWebSocketOrigin rejects missing Origin header', () => {
  const reqUrl = 'https://clouddrop.example/ws';
  const req = makeWsRequest(reqUrl, undefined);
  assert.equal(isAllowedWebSocketOrigin(req, new URL(reqUrl), {}), false);
  assert.equal(
    isAllowedWebSocketOrigin(req, new URL(reqUrl), {
      ALLOWED_ORIGINS: 'https://clouddrop.example',
    }),
    false,
  );
});

test('isAllowedWebSocketOrigin rejects foreign Origin headers', () => {
  const reqUrl = 'https://clouddrop.example/ws';
  const foreignOrigins = [
    'https://untrusted.example',
    'http://clouddrop.example',
    'https://clouddrop.example:8443',
    'https://sub.clouddrop.example',
    'https://clouddrop.example.evil.com',
  ];
  for (const origin of foreignOrigins) {
    const req = makeWsRequest(reqUrl, origin);
    assert.equal(
      isAllowedWebSocketOrigin(req, new URL(reqUrl), {}),
      false,
      `expected foreign origin ${origin} to be rejected`,
    );
  }
});

test('isAllowedWebSocketOrigin rejects malformed and non-HTTP(S) Origin headers', () => {
  const reqUrl = 'https://clouddrop.example/ws';
  const malformedOrigins = [
    '',
    'null',
    'not-a-url',
    '*',
    'https://clouddrop.example/',
    'https://clouddrop.example/ws',
    'https://clouddrop.example?foo=bar',
    'https://clouddrop.example#hash',
    'https://user:pass@clouddrop.example',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'ws://clouddrop.example',
  ];
  for (const origin of malformedOrigins) {
    const req = makeWsRequest(reqUrl, origin);
    assert.equal(
      isAllowedWebSocketOrigin(req, new URL(reqUrl), {}),
      false,
      `expected malformed origin ${JSON.stringify(origin)} to be rejected`,
    );
  }
});

test('isAllowedWebSocketOrigin supports comma-separated ALLOWED_ORIGINS without wildcards', () => {
  const reqUrl = 'https://worker.internal/ws';
  const env = {
    ALLOWED_ORIGINS:
      ' https://app.example.com , https://staging.example.com:8443 , * , https://*.example.com , bad-entry ',
  };

  assert.equal(
    isAllowedWebSocketOrigin(
      makeWsRequest(reqUrl, 'https://app.example.com'),
      new URL(reqUrl),
      env,
    ),
    true,
  );
  assert.equal(
    isAllowedWebSocketOrigin(
      makeWsRequest(reqUrl, 'https://staging.example.com:8443'),
      new URL(reqUrl),
      env,
    ),
    true,
  );
  // Wildcard entries in ALLOWED_ORIGINS must never allow arbitrary origins
  assert.equal(
    isAllowedWebSocketOrigin(
      makeWsRequest(reqUrl, 'https://untrusted.example'),
      new URL(reqUrl),
      env,
    ),
    false,
  );
  assert.equal(
    isAllowedWebSocketOrigin(
      makeWsRequest(reqUrl, 'https://sub.example.com'),
      new URL(reqUrl),
      env,
    ),
    false,
  );
});

// ============================================================================
// Worker entry point tests (src/index.ts)
// ============================================================================

test('Worker /ws rejects missing, foreign, and malformed Origin with 403 and security headers without calling DO', async () => {
  for (const origin of [
    undefined,
    'https://untrusted.example',
    'null',
    'not-a-url',
  ]) {
    const { env, getForwardedRequest } = createMockRoomEnv();
    const res = await worker.fetch(
      makeWsRequest('https://clouddrop.example/ws', origin),
      env,
      {},
    );
    assert.equal(res.status, 403, `expected 403 for origin=${String(origin)}`);
    assert.equal(await res.text(), 'Forbidden origin');
    assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff');
    assert.equal(res.headers.get('X-Frame-Options'), 'DENY');
    assert.equal(
      getForwardedRequest(),
      null,
      'must not route rejected request to Durable Object',
    );
  }
});

test('Worker /ws forwards matching same-origin and ALLOWED_ORIGINS requests to Durable Object', async () => {
  const sameOriginCase = createMockRoomEnv();
  const res1 = await worker.fetch(
    makeWsRequest(
      'https://clouddrop.example/ws?room=ABC123',
      'https://clouddrop.example',
    ),
    sameOriginCase.env,
    {},
  );
  assert.equal(res1.status, 200);
  assert.ok(
    sameOriginCase.getForwardedRequest(),
    'same-origin request should be forwarded to DO',
  );

  const allowlistCase = createMockRoomEnv({
    ALLOWED_ORIGINS: 'https://custom.example',
  });
  const res2 = await worker.fetch(
    makeWsRequest(
      'https://clouddrop.example/ws?room=ABC123',
      'https://custom.example',
    ),
    allowlistCase.env,
    {},
  );
  assert.equal(res2.status, 200);
  assert.ok(
    allowlistCase.getForwardedRequest(),
    'allowlisted origin request should be forwarded to DO',
  );
});

// ============================================================================
// Durable Object defense-in-depth tests (src/room.ts)
// ============================================================================

test('Room.fetch /ws enforces Origin validation directly on Durable Object upgrades', async () => {
  const { room, getAcceptedSocket } = createRoomInstance();

  // Missing Upgrade header still returns 426
  const noUpgradeRes = await room.fetch(
    new Request('https://clouddrop.example/ws'),
  );
  assert.equal(noUpgradeRes.status, 426);

  // Missing Origin -> 403
  const missingOriginRes = await room.fetch(
    makeWsRequest('https://clouddrop.example/ws', undefined),
  );
  assert.equal(missingOriginRes.status, 403);
  assert.equal(getAcceptedSocket(), null);

  // Foreign Origin -> 403
  const foreignOriginRes = await room.fetch(
    makeWsRequest('https://clouddrop.example/ws', 'https://untrusted.example'),
  );
  assert.equal(foreignOriginRes.status, 403);
  assert.equal(getAcceptedSocket(), null);

  // Malformed Origin -> 403
  const malformedOriginRes = await room.fetch(
    makeWsRequest(
      'https://clouddrop.example/ws',
      'https://clouddrop.example/extra',
    ),
  );
  assert.equal(malformedOriginRes.status, 403);
  assert.equal(getAcceptedSocket(), null);
});

test('Room.fetch /ws accepts matching same-origin and ALLOWED_ORIGINS requests', async () => {
  const prevWebSocketPair = globalThis.WebSocketPair;
  const prevResponse = globalThis.Response;

  globalThis.WebSocketPair = class MockWebSocketPair {
    constructor() {
      this[0] = { role: 'client' };
      this[1] = {
        role: 'server',
        serializeAttachment() {},
        send() {},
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

  try {
    const sameOrigin = createRoomInstance();
    const res1 = await sameOrigin.room.fetch(
      makeWsRequest(
        'https://clouddrop.example/ws',
        'https://clouddrop.example',
      ),
    );
    assert.equal(res1.status, 101);
    assert.ok(
      sameOrigin.getAcceptedSocket(),
      'same-origin WebSocket should be accepted',
    );

    const allowlisted = createRoomInstance({
      ALLOWED_ORIGINS: 'https://custom.example',
    });
    const res2 = await allowlisted.room.fetch(
      makeWsRequest('https://clouddrop.example/ws', 'https://custom.example'),
    );
    assert.equal(res2.status, 101);
    assert.ok(
      allowlisted.getAcceptedSocket(),
      'allowlisted WebSocket should be accepted',
    );
  } finally {
    globalThis.WebSocketPair = prevWebSocketPair;
    globalThis.Response = prevResponse;
  }
});
