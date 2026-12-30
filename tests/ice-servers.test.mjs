/**
 * CloudDrop - ICE gathering, non-blocking STUN startup, and /api/ice-servers hardening tests
 *
 * Covers:
 * - Cold-tab fetchIceServers performs zero throwaway RTCPeerConnection STUN probes
 * - Regression guard against reintroducing blocking Promise.all STUN health checks
 * - Before-and-after benchmark simulating an unreachable STUN server (2,000ms timeout)
 * - createConnection starts RTCPeerConnection immediately and emits srflx from reachable STUN servers
 * - TURN-before-STUN ordering on both client and server (including Cloudflare TURN API)
 * - Regional STUN ordering in handleIceServers while preserving all 5 China + Global servers
 * - In-memory and sessionStorage caching (no localStorage) and FALLBACK_ICE_SERVERS fallback
 * - Manual window.debugStunServers diagnostics still invoke rankIceServers on demand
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

// Install minimal browser globals BEFORE importing public/js/webrtc.js so
// window.debugStunServers is registered during module initialization.
function createMemoryStorage() {
  const store = new Map();
  return {
    getItem(key) { return store.has(key) ? store.get(key) : null; },
    setItem(key, val) { store.set(key, String(val)); },
    removeItem(key) { store.delete(key); },
    clear() { store.clear(); },
    get size() { return store.size; },
    keys() { return Array.from(store.keys()); },
  };
}

const mockSessionStorage = createMemoryStorage();
const mockLocalStorage = createMemoryStorage();

globalThis.window = globalThis.window || {};
globalThis.sessionStorage = mockSessionStorage;
globalThis.localStorage = mockLocalStorage;

const { WEBRTC } = await import('../public/js/config.js');
const {
  WebRTCManager,
  fetchIceServers,
  normalizeAndOrderIceServers,
  rankIceServers,
  resetIceServersCache,
} = await import('../public/js/webrtc.js');

// ---- Transpile and load src/index.ts for direct server handleIceServers tests ----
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
const indexTsPath = fileURLToPath(new URL('../src/index.ts', import.meta.url));
const indexSource = readFileSync(indexTsPath, 'utf8');
const indexSourceRewritten = indexSource.replace(
  /from ['"]\.\/room['"]/g,
  `from '${roomDataUrl}'`
);

let instanceCounter = 0;
async function loadFreshWorker() {
  instanceCounter++;
  const mod = await import(transpileToDataUrl(`${indexSourceRewritten}\n// test-instance-${instanceCounter}`));
  return {
    worker: mod.default,
    handleIceServers: mod.handleIceServers,
    getDefaultIceServers: mod.getDefaultIceServers,
    orderIceServersTurnFirst: mod.orderIceServersTurnFirst,
    isAllowedIceServersRequest: mod.isAllowedIceServersRequest,
  };
}

const { handleIceServers, getDefaultIceServers, orderIceServersTurnFirst } = await loadFreshWorker();

const DEFAULT_FIVE_STUN = [
  { urls: 'stun:stun.miwifi.com:3478' },
  { urls: 'stun:stun.yy.com:3478' },
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.syncthing.net:3478' },
  { urls: 'stun:stun.nextcloud.com:3478' },
];

/**
 * Create a mock RTCPeerConnection that simulates native Trickle ICE:
 * - Unreachable STUN servers drop all UDP packets (never emit srflx)
 * - Reachable STUN servers emit a srflx candidate after `reachableLatencyMs`
 * - Tracks every instantiation so tests can assert zero throwaway probes
 */
function createMockRTCPeerConnectionClass({
  unreachableUrls = new Set(),
  reachableLatencyMs = 15,
} = {}) {
  const instances = [];

  class MockRTCPeerConnection {
    constructor(config = {}) {
      this.config = config;
      this.iceServers = config.iceServers || [];
      this.connectionState = 'new';
      this.iceConnectionState = 'new';
      this.iceGatheringState = 'new';
      this.signalingState = 'stable';
      this.onicecandidate = null;
      this.onicegatheringstatechange = null;
      this.oniceconnectionstatechange = null;
      this.onconnectionstatechange = null;
      this.ondatachannel = null;
      this.onnegotiationneeded = null;
      this.closed = false;
      this._timers = [];
      instances.push(this);
    }

    createDataChannel(label) {
      return { label, readyState: 'connecting', close() {} };
    }

    async createOffer() {
      return { type: 'offer', sdp: 'v=0\r\n' };
    }

    async setLocalDescription(desc) {
      this.localDescription = desc;
      this.iceGatheringState = 'gathering';

      const allUrls = this.iceServers.flatMap((s) =>
        Array.isArray(s.urls) ? s.urls : [s.urls]
      );
      const reachableStun = allUrls.filter(
        (u) => typeof u === 'string' && u.startsWith('stun:') && !unreachableUrls.has(u)
      );

      // Native Trickle ICE emits host + srflx from reachable servers concurrently
      // without waiting for unreachable STUN servers to time out.
      for (const url of reachableStun) {
        const t = setTimeout(() => {
          if (this.closed) return;
          this.onicecandidate?.({
            candidate: {
              type: 'srflx',
              candidate: `candidate:1 1 udp 1694498815 203.0.113.10 54321 typ srflx raddr 192.168.1.2 rport 54321`,
              serverUrl: url,
            },
          });
        }, reachableLatencyMs);
        this._timers.push(t);
      }
    }

    close() {
      this.closed = true;
      this.connectionState = 'closed';
      for (const t of this._timers) clearTimeout(t);
      this._timers = [];
    }
  }

  return { MockRTCPeerConnection, instances };
}

function withMockedGlobals({ fetchImpl, RTCPeerConnectionImpl }, fn) {
  const origFetch = globalThis.fetch;
  const origRTC = globalThis.RTCPeerConnection;
  if (fetchImpl !== undefined) globalThis.fetch = fetchImpl;
  if (RTCPeerConnectionImpl !== undefined) globalThis.RTCPeerConnection = RTCPeerConnectionImpl;

  return Promise.resolve()
    .then(fn)
    .finally(() => {
      globalThis.fetch = origFetch;
      globalThis.RTCPeerConnection = origRTC;
    });
}

function resetClientCaches() {
  resetIceServersCache();
  mockSessionStorage.clear();
  mockLocalStorage.clear();
}

test('cold-tab fetchIceServers resolves immediately without instantiating throwaway RTCPeerConnection probes', async () => {
  resetClientCaches();
  const { MockRTCPeerConnection, instances } = createMockRTCPeerConnectionClass();
  let fetchCalls = 0;

  await withMockedGlobals(
    {
      RTCPeerConnectionImpl: MockRTCPeerConnection,
      fetchImpl: async (url) => {
        fetchCalls++;
        assert.equal(url, '/api/ice-servers');
        return new Response(JSON.stringify({ iceServers: DEFAULT_FIVE_STUN }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    },
    async () => {
      const servers = await fetchIceServers();
      assert.equal(fetchCalls, 1);
      assert.equal(instances.length, 0, 'fetchIceServers must not create throwaway RTCPeerConnection probes');
      assert.equal(servers.length, 5);
      assert.deepEqual(servers, DEFAULT_FIVE_STUN);
      assert.equal(mockLocalStorage.size, 0, 'ICE servers must never be written to localStorage');
      assert.ok(mockSessionStorage.getItem('clouddrop_ice_servers'), 'sessionStorage cache should be populated');
    }
  );
});

test('regression guard: fetchIceServers startup path does not call rankIceServers or checkStunServerHealth', () => {
  const webrtcPath = fileURLToPath(new URL('../public/js/webrtc.js', import.meta.url));
  const src = readFileSync(webrtcPath, 'utf8');
  const match = src.match(/export async function fetchIceServers\([\s\S]*?\n\}/);
  assert.ok(match, 'fetchIceServers definition should exist');
  const body = match[0];
  assert.equal(body.includes('rankIceServers'), false, 'fetchIceServers must not call rankIceServers');
  assert.equal(body.includes('checkStunServerHealth'), false, 'fetchIceServers must not call checkStunServerHealth');
  assert.equal(body.includes('Promise.all'), false, 'fetchIceServers must not block on Promise.all STUN probes');
});

test('before-and-after benchmark: unreachable STUN server (2,000ms timeout) does not stall cold-start fetchIceServers', async () => {
  resetClientCaches();
  const unreachable = new Set(['stun:stun.miwifi.com:3478']);
  const { MockRTCPeerConnection, instances } = createMockRTCPeerConnectionClass({
    unreachableUrls: unreachable,
    reachableLatencyMs: 15,
  });

  const simulatedHttpLatencyMs = 20;

  await withMockedGlobals(
    {
      RTCPeerConnectionImpl: MockRTCPeerConnection,
      fetchImpl: async () => {
        await new Promise((r) => setTimeout(r, simulatedHttpLatencyMs));
        return new Response(JSON.stringify({ iceServers: DEFAULT_FIVE_STUN }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    },
    async () => {
      // "Before" path: HTTP fetch + blocking rankIceServers (Promise.all with 2,000ms timeout on unreachable STUN)
      const beforeStart = performance.now();
      const res = await fetch('/api/ice-servers');
      const data = await res.json();
      await rankIceServers(data.iceServers);
      const beforeMs = performance.now() - beforeStart;
      const beforeProbes = instances.length;

      // "After" path: cold-tab fetchIceServers (HTTP fetch + validation/ordering only)
      resetClientCaches();
      instances.length = 0;
      const afterStart = performance.now();
      const afterServers = await fetchIceServers();
      const afterMs = performance.now() - afterStart;
      const afterProbes = instances.length;

      assert.ok(beforeMs >= 1950, `Expected legacy blocking probe path >= 1950ms, got ${beforeMs.toFixed(1)}ms`);
      assert.equal(beforeProbes, 5, 'Legacy path spawned 5 throwaway RTCPeerConnections');

      assert.ok(afterMs < 200, `Expected non-blocking fetchIceServers < 200ms, got ${afterMs.toFixed(1)}ms`);
      assert.equal(afterProbes, 0, 'New path spawns 0 throwaway RTCPeerConnections');
      assert.equal(afterServers.length, 5, 'All 5 STUN servers are preserved for native Trickle ICE');
      assert.ok(beforeMs - afterMs >= 1800, `Expected >= 1,800ms speedup, got ${(beforeMs - afterMs).toFixed(1)}ms`);
    }
  );
});

test('createConnection starts RTCPeerConnection immediately and emits srflx candidates when some STUN servers drop UDP packets', async () => {
  resetClientCaches();
  // Two China STUN servers drop all UDP packets; Global STUN servers respond quickly
  const unreachable = new Set([
    'stun:stun.miwifi.com:3478',
    'stun:stun.yy.com:3478',
  ]);
  const { MockRTCPeerConnection, instances } = createMockRTCPeerConnectionClass({
    unreachableUrls: unreachable,
    reachableLatencyMs: 15,
  });

  const sentMessages = [];
  const signaling = { send: (msg) => sentMessages.push(msg) };

  await withMockedGlobals(
    {
      RTCPeerConnectionImpl: MockRTCPeerConnection,
      fetchImpl: async () => new Response(JSON.stringify({ iceServers: DEFAULT_FIVE_STUN }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    },
    async () => {
      const start = performance.now();
      const mgr = new WebRTCManager(signaling);
      const pc = await mgr.createConnection('peer-1');
      const createElapsed = performance.now() - start;

      assert.ok(createElapsed < 200, `createConnection should start immediately (<200ms), took ${createElapsed.toFixed(1)}ms`);
      assert.equal(instances.length, 1, 'Only the real RTCPeerConnection should be instantiated');
      assert.equal(pc.iceServers.length, 5, 'All 5 ICE servers passed directly to RTCPeerConnection');

      // Trigger ICE gathering as real offer creation does
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);

      // Wait briefly for Trickle ICE srflx candidates from reachable STUN servers
      await new Promise((r) => setTimeout(r, 60));

      assert.ok(mgr.candidateTypes.get('peer-1')?.has('srflx'), 'srflx candidate should be recorded from reachable STUN servers');
      const srflxSent = sentMessages.filter((m) => m.type === 'ice-candidate' && m.data?.type === 'srflx');
      assert.equal(srflxSent.length, 3, 'All 3 reachable STUN servers should emit srflx candidates without waiting for blocked servers');

      pc.close();
    }
  );
});

test('client normalizeAndOrderIceServers and fetchIceServers keep TURN before STUN and validate entries', async () => {
  resetClientCaches();
  const mixed = [
    null,
    { urls: 'http://invalid.example.com' },
    { urls: 'stun:stun.miwifi.com:3478' },
    { urls: ['stun:stun.cloudflare.com:3478'] },
    { urls: ['turn:turn.cloudflare.com:3478?transport=udp', 'turns:turn.cloudflare.com:5349?transport=tcp'], username: 'u', credential: 'c' },
    { urls: 'stun:stun.syncthing.net:3478' },
    { urls: 'turns:turn2.example.com:5349', username: 'u2', credential: 'c2' },
  ];

  const ordered = normalizeAndOrderIceServers(mixed);
  assert.equal(ordered.length, 5);
  assert.equal(ordered[0].username, 'u');
  assert.equal(ordered[1].username, 'u2');
  assert.equal(ordered[2].urls, 'stun:stun.miwifi.com:3478');
  assert.deepEqual(ordered[3].urls, ['stun:stun.cloudflare.com:3478']);
  assert.equal(ordered[4].urls, 'stun:stun.syncthing.net:3478');

  await withMockedGlobals(
    {
      fetchImpl: async () => new Response(JSON.stringify({ iceServers: mixed }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    },
    async () => {
      const fetched = await fetchIceServers();
      assert.deepEqual(fetched, ordered);
    }
  );
});

test('caching and fallback: reuses in-memory & sessionStorage within TTL and falls back to FALLBACK_ICE_SERVERS on error', async () => {
  resetClientCaches();
  let fetchCount = 0;

  await withMockedGlobals(
    {
      fetchImpl: async () => {
        fetchCount++;
        return new Response(JSON.stringify({ iceServers: DEFAULT_FIVE_STUN }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    },
    async () => {
      // 1. Cold fetch populates memory + sessionStorage
      const first = await fetchIceServers();
      assert.equal(fetchCount, 1);
      assert.equal(first.length, 5);

      // 2. Second call hits in-memory cache
      const second = await fetchIceServers();
      assert.equal(fetchCount, 1);
      assert.deepEqual(second, first);

      // 3. Clearing in-memory cache (simulating reload in same tab) hits sessionStorage
      resetIceServersCache();
      const fromSession = await fetchIceServers();
      assert.equal(fetchCount, 1, 'Should reuse sessionStorage without refetching');
      assert.deepEqual(fromSession, first);
      assert.equal(mockLocalStorage.size, 0, 'Must never persist to localStorage');
    }
  );

  // 4. Network error falls back to FALLBACK_ICE_SERVERS
  resetClientCaches();
  await withMockedGlobals(
    {
      fetchImpl: async () => { throw new Error('network down'); },
    },
    async () => {
      const fallback = await fetchIceServers();
      assert.deepEqual(fallback, WEBRTC.FALLBACK_ICE_SERVERS);
    }
  );
});

test('window.debugStunServers runs rankIceServers on demand without affecting normal fetchIceServers', async () => {
  resetClientCaches();
  const unreachable = new Set(['stun:stun.yy.com:3478']);
  const { MockRTCPeerConnection, instances } = createMockRTCPeerConnectionClass({
    unreachableUrls: unreachable,
    reachableLatencyMs: 10,
  });

  const origTable = console.table;
  console.table = () => {};

  try {
    await withMockedGlobals(
      {
        RTCPeerConnectionImpl: MockRTCPeerConnection,
        fetchImpl: async () => new Response(JSON.stringify({ iceServers: DEFAULT_FIVE_STUN }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      },
      async () => {
        // Normal startup does 0 probes
        const startupServers = await fetchIceServers();
        assert.equal(instances.length, 0);
        assert.equal(startupServers.length, 5);

        // Manual debugStunServers invokes rankIceServers on demand
        const ranked = await globalThis.window.debugStunServers();
        assert.equal(instances.length, 5, 'debugStunServers should probe all 5 STUN servers on demand');
        assert.equal(ranked.length, 4, 'Unreachable STUN server filtered in debugStunServers output');

        // Normal cached server list still preserves all 5 servers
        const cachedAfter = await fetchIceServers();
        assert.equal(cachedAfter.length, 5, 'Normal cache should remain unaffected by debugStunServers pruning');
      }
    );
  } finally {
    console.table = origTable;
  }
});

test('server handleIceServers preserves all 5 China + Global STUN servers and prioritizes by geography', async () => {
  const env = {};

  // 1. China request (request.cf.country = 'CN')
  const cnReq = new Request('https://example.com/api/ice-servers', {
    headers: { 'Sec-Fetch-Site': 'same-origin' },
  });
  Object.defineProperty(cnReq, 'cf', { value: { country: 'CN' } });
  const cnRes = await handleIceServers(cnReq, env);
  assert.equal(cnRes.status, 200);
  const cnData = await cnRes.json();
  assert.equal(cnData.iceServers.length, 5);
  assert.ok(cnData.iceServers.length <= 5);
  assert.equal(cnData.iceServers[0].urls, 'stun:stun.miwifi.com:3478');
  assert.equal(cnData.iceServers[1].urls, 'stun:stun.yy.com:3478');

  // 2. Global request (request.cf.country = 'US') -> Global STUN first, China STUN preserved after
  const usReq = new Request('https://example.com/api/ice-servers', {
    headers: { 'Sec-Fetch-Site': 'same-origin' },
  });
  Object.defineProperty(usReq, 'cf', { value: { country: 'US' } });
  const usRes = await handleIceServers(usReq, env);
  assert.equal(usRes.status, 200);
  const usData = await usRes.json();
  assert.equal(usData.iceServers.length, 5);
  assert.equal(usData.iceServers[0].urls, 'stun:stun.cloudflare.com:3478');
  assert.equal(usData.iceServers[1].urls, 'stun:stun.syncthing.net:3478');
  assert.equal(usData.iceServers[2].urls, 'stun:stun.nextcloud.com:3478');
  assert.equal(usData.iceServers[3].urls, 'stun:stun.miwifi.com:3478');
  assert.equal(usData.iceServers[4].urls, 'stun:stun.yy.com:3478');

  // 3. CF-IPCountry header fallback
  const deReq = new Request('https://example.com/api/ice-servers', {
    headers: { 'CF-IPCountry': 'DE' },
  });
  const deServers = getDefaultIceServers(deReq);
  assert.equal(deServers.length, 5);
  assert.equal(deServers[0].urls, 'stun:stun.cloudflare.com:3478');

  // 4. Missing geography -> default order (China first, all 5 preserved)
  const noGeoReq = new Request('https://example.com/api/ice-servers');
  const noGeoServers = getDefaultIceServers(noGeoReq);
  assert.equal(noGeoServers.length, 5);
  assert.equal(noGeoServers[0].urls, 'stun:stun.miwifi.com:3478');
});

test('server handleIceServers orders TURN before STUN and filters port 53 for dynamic Cloudflare TURN credentials', async () => {
  const cfResponse = {
    iceServers: [
      { urls: 'stun:stun.cloudflare.com:3478' },
      {
        urls: [
          'stun:stun.cloudflare.com:53',
          'turn:turn.cloudflare.com:3478?transport=udp',
          'turn:turn.cloudflare.com:53?transport=tcp',
          'turns:turn.cloudflare.com:5349?transport=tcp',
        ],
        username: 'cf-user',
        credential: 'cf-pass',
      },
    ],
  };

  await withMockedGlobals(
    {
      fetchImpl: async (url) => {
        assert.ok(String(url).includes('rtc.live.cloudflare.com'));
        return new Response(JSON.stringify(cfResponse), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    },
    async () => {
      const req = new Request('https://example.com/api/ice-servers', {
        headers: { 'Sec-Fetch-Site': 'same-origin', 'CF-Connecting-IP': '198.51.100.1' },
      });
      const res = await handleIceServers(req, {
        TURN_KEY_ID: 'key-123',
        TURN_KEY_API_TOKEN: 'token-456',
      });
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.iceServers.length, 2);
      // TURN entry must come before STUN-only entry
      assert.equal(data.iceServers[0].username, 'cf-user');
      assert.deepEqual(data.iceServers[0].urls, [
        'turn:turn.cloudflare.com:3478?transport=udp',
        'turns:turn.cloudflare.com:5349?transport=tcp',
      ]);
      assert.equal(data.iceServers[1].urls, 'stun:stun.cloudflare.com:3478');
    }
  );

  // Direct unit check on orderIceServersTurnFirst
  const ordered = orderIceServersTurnFirst([
    { urls: 'stun:a.example:3478' },
    { urls: 'turn:b.example:3478', username: 'u', credential: 'p' },
    { urls: 'stun:c.example:3478' },
  ]);
  assert.equal(ordered[0].urls, 'turn:b.example:3478');
  assert.equal(ordered[1].urls, 'stun:a.example:3478');
  assert.equal(ordered[2].urls, 'stun:c.example:3478');
});

test('guardrails: FAST_FALLBACK_TIMEOUT remains 5000ms and FALLBACK_ICE_SERVERS preserved', () => {
  assert.equal(WEBRTC.FAST_FALLBACK_TIMEOUT, 5000);
  assert.ok(Array.isArray(WEBRTC.FALLBACK_ICE_SERVERS));
  assert.ok(WEBRTC.FALLBACK_ICE_SERVERS.length >= 4 && WEBRTC.FALLBACK_ICE_SERVERS.length <= 5);
});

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
    { name: 'cross-site with foreign Origin', headers: { Origin: 'https://untrusted.example', 'Sec-Fetch-Site': 'cross-site' } },
    { name: 'cross-site without Origin', headers: { 'Sec-Fetch-Site': 'cross-site' } },
    { name: 'same-site subdomain', headers: { 'Sec-Fetch-Site': 'same-site', Origin: 'https://sub.clouddrop.example' } },
    { name: 'direct navigation (Sec-Fetch-Site: none)', headers: { 'Sec-Fetch-Site': 'none' } },
    { name: 'same-origin Sec-Fetch-Site with conflicting Origin', headers: { 'Sec-Fetch-Site': 'same-origin', Origin: 'https://untrusted.example' } },
    { name: 'same-origin Sec-Fetch-Site with conflicting Referer', headers: { 'Sec-Fetch-Site': 'same-origin', Referer: 'https://untrusted.example/page' } },
    { name: 'no Sec-Fetch-Site, Origin, or Referer', headers: {} },
    { name: 'foreign Origin without Sec-Fetch-Site', headers: { Origin: 'https://untrusted.example' } },
    { name: 'foreign Referer without Sec-Fetch-Site', headers: { Referer: 'https://untrusted.example/app' } },
    { name: 'null Origin', headers: { Origin: 'null' } },
    { name: 'malformed Origin with path', headers: { Origin: 'https://clouddrop.example/api' } },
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
    { name: 'Sec-Fetch-Site: same-origin only', headers: { 'Sec-Fetch-Site': 'same-origin' } },
    { name: 'Sec-Fetch-Site: same-origin with matching Referer', headers: { 'Sec-Fetch-Site': 'same-origin', Referer: 'https://clouddrop.example/' } },
    { name: 'absent Sec-Fetch-Site with matching Origin', headers: { Origin: 'https://clouddrop.example' } },
    { name: 'absent Sec-Fetch-Site with matching Referer', headers: { Referer: 'https://clouddrop.example/room?id=ABC123' } },
  ];

  for (const { name, headers } of allowedCases) {
    const req = new Request(BASE_URL, { method: 'GET', headers });
    const res = await worker.fetch(req, {}, {});
    assert.equal(res.status, 200, `expected 200 for case: ${name}`);
    assert.equal(res.headers.get('Cache-Control'), 'private, no-store');
    const body = await res.json();
    assert.ok(Array.isArray(body.iceServers) && body.iceServers.length > 0);
    assert.ok(body.iceServers.every((s) => typeof s.urls === 'string' && s.urls.startsWith('stun:')));
  }
});

test('TURN responses request ttl <= 3600, filter port 53, and set Cache-Control: private, no-store on fresh and cached responses', async () => {
  const { worker } = await loadFreshWorker();
  const prevFetch = globalThis.fetch;

  let turnApiCalls = 0;
  let capturedBody = null;
  globalThis.fetch = async (url, init) => {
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
      { status: 200, headers: { 'Content-Type': 'application/json' } }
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
        headers: { Origin: 'https://untrusted.example', 'Sec-Fetch-Site': 'cross-site' },
      }),
      env,
      {}
    );
    assert.equal(crossSiteRes.status, 403);
    assert.equal(turnApiCalls, 0, 'must not call Cloudflare TURN API for cross-site request');

    // First same-origin request (fresh TURN response)
    const freshRes = await worker.fetch(
      new Request(BASE_URL, {
        method: 'GET',
        headers: { 'Sec-Fetch-Site': 'same-origin', 'CF-Connecting-IP': '203.0.113.10' },
      }),
      env,
      {}
    );
    assert.equal(freshRes.status, 200);
    assert.equal(freshRes.headers.get('Cache-Control'), 'private, no-store');
    assert.equal(turnApiCalls, 1);
    assert.ok(typeof capturedBody?.ttl === 'number' && capturedBody.ttl > 0 && capturedBody.ttl <= 3600,
      `expected TURN ttl <= 3600, got ${capturedBody?.ttl}`);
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
        headers: { 'Sec-Fetch-Site': 'same-origin', 'CF-Connecting-IP': '203.0.113.11' },
      }),
      env,
      {}
    );
    assert.equal(cachedRes.status, 200);
    assert.equal(cachedRes.headers.get('Cache-Control'), 'private, no-store');
    assert.equal(turnApiCalls, 1, 'cached TURN response should not call TURN API again');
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
        iceServers: [{ urls: ['turn:turn.cloudflare.com:3478?transport=udp'], username: 'u', credential: 'c' }],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );

  try {
    const env = {
      TURN_KEY_ID: 'key-id-123',
      TURN_KEY_API_TOKEN: 'api-token-456',
    };

    // 15 requests with no IP headers (local dev) must not hit 429 on request 11
    for (let i = 0; i < 15; i++) {
      const res = await worker.fetch(
        new Request(BASE_URL, { method: 'GET', headers: { 'Sec-Fetch-Site': 'same-origin' } }),
        env,
        {}
      );
      assert.equal(res.status, 200, `expected 200 without IP headers on request ${i + 1}`);
    }

    // X-Forwarded-For fallback throttles per distinct client IP
    for (let i = 0; i < 10; i++) {
      const res = await worker.fetch(
        new Request(BASE_URL, {
          method: 'GET',
          headers: { 'Sec-Fetch-Site': 'same-origin', 'X-Forwarded-For': '198.51.100.5, 10.0.0.1' },
        }),
        env,
        {}
      );
      assert.equal(res.status, 200, `expected 200 for XFF client A request ${i + 1}`);
    }

    const throttledRes = await worker.fetch(
      new Request(BASE_URL, {
        method: 'GET',
        headers: { 'Sec-Fetch-Site': 'same-origin', 'X-Forwarded-For': '198.51.100.5, 10.0.0.1' },
      }),
      env,
      {}
    );
    assert.equal(throttledRes.status, 429);
    assert.equal(throttledRes.headers.get('Cache-Control'), 'private, no-store');

    // A different X-Forwarded-For IP is unaffected
    const otherClientRes = await worker.fetch(
      new Request(BASE_URL, {
        method: 'GET',
        headers: { 'Sec-Fetch-Site': 'same-origin', 'X-Forwarded-For': '198.51.100.6' },
      }),
      env,
      {}
    );
    assert.equal(otherClientRes.status, 200);
  } finally {
    globalThis.fetch = prevFetch;
  }
});
