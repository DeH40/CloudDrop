/**
 * CloudDrop - Unit tests for /api/ice-servers hardening
 *
 * Covers:
 * - HTTP method restriction: non-GET requests return 405 with Allow: GET
 * - Same-origin validation: cross-site, same-site, none, foreign/malformed Origin or Referer,
 *   and headerless requests return 403; Sec-Fetch-Site: same-origin or matching Origin/Referer
 *   when Sec-Fetch-Site is absent are allowed
 * - Cache-Control: private, no-store on fresh TURN, cached TURN, STUN fallback, and error responses
 * - Shortened TURN credential TTL (<= 3600s) and port 53 filtering
 * - Missing-IP rate-limit fallback: requests without IP headers do not collide into a shared
 *   'unknown' bucket, while CF-Connecting-IP and X-Forwarded-For per-IP limits still apply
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
const indexSource = readFileSync(
  fileURLToPath(new URL('../src/index.ts', import.meta.url)),
  'utf8',
);
const indexSourceRewritten = indexSource.replace(
  /from ['"]\.\/room['"]/g,
  `from '${roomDataUrl}'`,
);

let instanceCounter = 0;
async function loadFreshWorker() {
  instanceCounter++;
  const mod = await import(
    transpileToDataUrl(
      `${indexSourceRewritten}\n// test-instance-${instanceCounter}`,
    )
  );
  return {
    worker: mod.default,
    isAllowedIceServersRequest: mod.isAllowedIceServersRequest,
  };
}

const BASE_URL = 'https://clouddrop.example/api/ice-servers';

test('non-GET requests to /api/ice-servers return 405 with Allow: GET and private, no-store', async () => {
  const { worker } = await loadFreshWorker();

  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS', 'HEAD']) {
    const req = new Request(BASE_URL, {
      method,
      headers: { 'Sec-Fetch-Site': 'same-origin' },
    });
    const res = await worker.fetch(req, {}, {});
    assert.equal(res.status, 405, `expected 405 for ${method}`);
    assert.equal(res.headers.get('Allow'), 'GET');
    assert.equal(res.headers.get('Cache-Control'), 'private, no-store');
    assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff');
  }
});

test('cross-site, untrusted, and headerless GET requests to /api/ice-servers return 403', async () => {
  const { worker } = await loadFreshWorker();

  const blockedCases = [
    {
      name: 'cross-site with foreign Origin',
      headers: {
        Origin: 'https://untrusted.example',
        'Sec-Fetch-Site': 'cross-site',
      },
    },
    {
      name: 'cross-site without Origin',
      headers: { 'Sec-Fetch-Site': 'cross-site' },
    },
    {
      name: 'same-site subdomain',
      headers: {
        'Sec-Fetch-Site': 'same-site',
        Origin: 'https://sub.clouddrop.example',
      },
    },
    {
      name: 'direct navigation (Sec-Fetch-Site: none)',
      headers: { 'Sec-Fetch-Site': 'none' },
    },
    {
      name: 'same-origin Sec-Fetch-Site with conflicting Origin',
      headers: {
        'Sec-Fetch-Site': 'same-origin',
        Origin: 'https://untrusted.example',
      },
    },
    {
      name: 'same-origin Sec-Fetch-Site with conflicting Referer',
      headers: {
        'Sec-Fetch-Site': 'same-origin',
        Referer: 'https://untrusted.example/page',
      },
    },
    { name: 'no Sec-Fetch-Site, Origin, or Referer', headers: {} },
    {
      name: 'foreign Origin without Sec-Fetch-Site',
      headers: { Origin: 'https://untrusted.example' },
    },
    {
      name: 'foreign Referer without Sec-Fetch-Site',
      headers: { Referer: 'https://untrusted.example/app' },
    },
    { name: 'null Origin', headers: { Origin: 'null' } },
    {
      name: 'malformed Origin with path',
      headers: { Origin: 'https://clouddrop.example/api' },
    },
    { name: 'malformed Referer', headers: { Referer: 'not-a-valid-url' } },
  ];

  for (const { name, headers } of blockedCases) {
    const req = new Request(BASE_URL, { method: 'GET', headers });
    const res = await worker.fetch(req, {}, {});
    assert.equal(res.status, 403, `expected 403 for case: ${name}`);
    assert.equal(res.headers.get('Cache-Control'), 'private, no-store');
    assert.equal(res.headers.get('X-Frame-Options'), 'DENY');
  }
});

test('same-origin GET requests (Sec-Fetch-Site or fallback Origin/Referer) return STUN fallback when TURN is unset', async () => {
  const { worker } = await loadFreshWorker();

  const allowedCases = [
    {
      name: 'Sec-Fetch-Site: same-origin only',
      headers: { 'Sec-Fetch-Site': 'same-origin' },
    },
    {
      name: 'Sec-Fetch-Site: same-origin with matching Referer',
      headers: {
        'Sec-Fetch-Site': 'same-origin',
        Referer: 'https://clouddrop.example/',
      },
    },
    {
      name: 'absent Sec-Fetch-Site with matching Origin',
      headers: { Origin: 'https://clouddrop.example' },
    },
    {
      name: 'absent Sec-Fetch-Site with matching Referer',
      headers: { Referer: 'https://clouddrop.example/room?id=ABC123' },
    },
  ];

  for (const { name, headers } of allowedCases) {
    const req = new Request(BASE_URL, { method: 'GET', headers });
    const res = await worker.fetch(req, {}, {});
    assert.equal(res.status, 200, `expected 200 for case: ${name}`);
    assert.equal(res.headers.get('Cache-Control'), 'private, no-store');
    const body = await res.json();
    assert.ok(Array.isArray(body.iceServers) && body.iceServers.length > 0);
    assert.ok(
      body.iceServers.every(
        (s) => typeof s.urls === 'string' && s.urls.startsWith('stun:'),
      ),
    );
  }
});

test('TURN responses request ttl <= 3600, filter port 53, and set Cache-Control: private, no-store on fresh and cached responses', async () => {
  const { worker } = await loadFreshWorker();
  const prevFetch = globalThis.fetch;

  let turnApiCalls = 0;
  let capturedBody = null;
  globalThis.fetch = async (_url, init) => {
    turnApiCalls++;
    capturedBody = JSON.parse(String(init?.body || '{}'));
    return new Response(
      JSON.stringify({
        iceServers: [
          {
            urls: [
              'stun:stun.cloudflare.com:3478',
              'turn:turn.cloudflare.com:3478?transport=udp',
              'turn:turn.cloudflare.com:53?transport=udp',
            ],
            username: 'test-user',
            credential: 'test-canary-secret',
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  try {
    const env = {
      TURN_KEY_ID: 'key-id-123',
      TURN_KEY_API_TOKEN: 'api-token-456',
    };

    // Cross-site request must be blocked BEFORE calling TURN API
    const crossSiteRes = await worker.fetch(
      new Request(BASE_URL, {
        method: 'GET',
        headers: {
          Origin: 'https://untrusted.example',
          'Sec-Fetch-Site': 'cross-site',
        },
      }),
      env,
      {},
    );
    assert.equal(crossSiteRes.status, 403);
    assert.equal(
      turnApiCalls,
      0,
      'must not call Cloudflare TURN API for cross-site request',
    );

    // First same-origin request (fresh TURN response)
    const freshRes = await worker.fetch(
      new Request(BASE_URL, {
        method: 'GET',
        headers: {
          'Sec-Fetch-Site': 'same-origin',
          'CF-Connecting-IP': '203.0.113.10',
        },
      }),
      env,
      {},
    );
    assert.equal(freshRes.status, 200);
    assert.equal(freshRes.headers.get('Cache-Control'), 'private, no-store');
    assert.equal(turnApiCalls, 1);
    assert.ok(
      typeof capturedBody?.ttl === 'number' &&
        capturedBody.ttl > 0 &&
        capturedBody.ttl <= 3600,
      `expected TURN ttl <= 3600, got ${capturedBody?.ttl}`,
    );
    assert.equal(capturedBody.ttl, 3600);

    const freshData = await freshRes.json();
    assert.equal(freshData.iceServers.length, 1);
    assert.deepEqual(freshData.iceServers[0].urls, [
      'stun:stun.cloudflare.com:3478',
      'turn:turn.cloudflare.com:3478?transport=udp',
    ]);

    // Second same-origin request (served from Worker module cache)
    const cachedRes = await worker.fetch(
      new Request(BASE_URL, {
        method: 'GET',
        headers: {
          'Sec-Fetch-Site': 'same-origin',
          'CF-Connecting-IP': '203.0.113.11',
        },
      }),
      env,
      {},
    );
    assert.equal(cachedRes.status, 200);
    assert.equal(cachedRes.headers.get('Cache-Control'), 'private, no-store');
    assert.equal(
      turnApiCalls,
      1,
      'cached TURN response should not call TURN API again',
    );
    const cachedData = await cachedRes.json();
    assert.deepEqual(cachedData, freshData);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('missing CF-Connecting-IP does not collapse callers into a shared unknown rate-limit bucket', async () => {
  const { worker } = await loadFreshWorker();
  const prevFetch = globalThis.fetch;

  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        iceServers: [
          {
            urls: ['turn:turn.cloudflare.com:3478?transport=udp'],
            username: 'u',
            credential: 'c',
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );

  try {
    const env = {
      TURN_KEY_ID: 'key-id-123',
      TURN_KEY_API_TOKEN: 'api-token-456',
    };

    // 15 requests with no IP headers (local dev) must not hit 429 on request 11
    for (let i = 0; i < 15; i++) {
      const res = await worker.fetch(
        new Request(BASE_URL, {
          method: 'GET',
          headers: { 'Sec-Fetch-Site': 'same-origin' },
        }),
        env,
        {},
      );
      assert.equal(
        res.status,
        200,
        `expected 200 without IP headers on request ${i + 1}`,
      );
    }

    // X-Forwarded-For fallback throttles per distinct client IP
    for (let i = 0; i < 10; i++) {
      const res = await worker.fetch(
        new Request(BASE_URL, {
          method: 'GET',
          headers: {
            'Sec-Fetch-Site': 'same-origin',
            'X-Forwarded-For': '198.51.100.5, 10.0.0.1',
          },
        }),
        env,
        {},
      );
      assert.equal(
        res.status,
        200,
        `expected 200 for XFF client A request ${i + 1}`,
      );
    }

    const throttledRes = await worker.fetch(
      new Request(BASE_URL, {
        method: 'GET',
        headers: {
          'Sec-Fetch-Site': 'same-origin',
          'X-Forwarded-For': '198.51.100.5, 10.0.0.1',
        },
      }),
      env,
      {},
    );
    assert.equal(throttledRes.status, 429);
    assert.equal(
      throttledRes.headers.get('Cache-Control'),
      'private, no-store',
    );

    // A different X-Forwarded-For IP is unaffected
    const otherClientRes = await worker.fetch(
      new Request(BASE_URL, {
        method: 'GET',
        headers: {
          'Sec-Fetch-Site': 'same-origin',
          'X-Forwarded-For': '198.51.100.6',
        },
      }),
      env,
      {},
    );
    assert.equal(otherClientRes.status, 200);
  } finally {
    globalThis.fetch = prevFetch;
  }
});
