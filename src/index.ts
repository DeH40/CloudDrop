/**
 * CloudDrop - Cloudflare Worker Entry Point
 * Routes requests to static assets or WebSocket signaling
 */

import { Room, isAllowedWebSocketOrigin } from './room';

export { Room, isAllowedWebSocketOrigin };

export interface Env {
  ROOM: DurableObjectNamespace;
  // Cloudflare TURN credentials (set in wrangler.toml or dashboard)
  TURN_KEY_ID?: string;
  TURN_KEY_API_TOKEN?: string;
  // Optional comma-separated list of allowed WebSocket origins (exact match, no wildcards)
  ALLOWED_ORIGINS?: string;
}

// =============================================================================
// ICE servers (TURN credentials) caching + per-IP rate limiting
// Each unique client previously triggered a fresh Cloudflare TURN API call -
// expensive and abusable. Cache at module scope and throttle by IP.
// =============================================================================
let cachedIceServers: { iceServers: unknown[]; expiresAt: number } | null = null;

const TURN_CREDENTIAL_TTL_SECONDS = 3600;       // 1 hour TURN credential lifetime
const TURN_CACHE_TTL_MS = 45 * 60 * 1000;       // Cache credentials for 45 minutes
const TURN_CACHE_MIN_REMAINING_MS = 15 * 60 * 1000; // Refresh when < 15 minutes remain

const iceServersRequestLimits = new Map<string, { count: number; resetAt: number }>();
const ICE_SERVERS_MAX_PER_IP = 10;         // 10 requests
const ICE_SERVERS_WINDOW_MS = 60 * 1000;   // per minute, per IP

function isSameHttpOrigin(originValue: string, expectedOrigin: string): boolean {
  if (!originValue || originValue === '*' || expectedOrigin === 'null') {
    return false;
  }
  try {
    const parsed = new URL(originValue);
    if (parsed.origin === 'null') {
      return false;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    return parsed.origin === originValue && parsed.origin === expectedOrigin;
  } catch {
    return false;
  }
}

function isSameHttpRefererOrigin(refererValue: string, expectedOrigin: string): boolean {
  if (!refererValue || expectedOrigin === 'null') {
    return false;
  }
  try {
    const parsed = new URL(refererValue);
    if (parsed.origin === 'null') {
      return false;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    return parsed.origin === expectedOrigin;
  } catch {
    return false;
  }
}

/**
 * Validate that an /api/ice-servers request comes from the same origin.
 * Allows Fetch Metadata `Sec-Fetch-Site: same-origin` (provided any present Origin/Referer
 * does not conflict), or matching Origin / Referer when Sec-Fetch-Site is absent.
 */
export function isAllowedIceServersRequest(request: Request, url: URL): boolean {
  const expectedOrigin = url.origin;
  if (expectedOrigin === 'null') {
    return false;
  }

  const secFetchSite = request.headers.get('Sec-Fetch-Site');
  const origin = request.headers.get('Origin');
  const referer = request.headers.get('Referer');

  if (secFetchSite !== null) {
    if (secFetchSite.trim() !== 'same-origin') {
      return false;
    }
    if (origin !== null && !isSameHttpOrigin(origin, expectedOrigin)) {
      return false;
    }
    if (referer !== null && !isSameHttpRefererOrigin(referer, expectedOrigin)) {
      return false;
    }
    return true;
  }

  if (origin !== null) {
    if (!isSameHttpOrigin(origin, expectedOrigin)) {
      return false;
    }
    if (referer !== null && !isSameHttpRefererOrigin(referer, expectedOrigin)) {
      return false;
    }
    return true;
  }

  if (referer !== null) {
    return isSameHttpRefererOrigin(referer, expectedOrigin);
  }

  return false;
}

function getRateLimitClientIP(request: Request): string | null {
  const cfIP = request.headers.get('CF-Connecting-IP')?.trim();
  if (cfIP) {
    return cfIP;
  }
  const forwardedFor = request.headers.get('X-Forwarded-For');
  if (forwardedFor) {
    const firstIP = forwardedFor.split(',')[0]?.trim();
    if (firstIP) {
      return firstIP;
    }
  }
  return null;
}

function isIceServersRateLimited(ip: string): boolean {
  const now = Date.now();
  let entry = iceServersRequestLimits.get(ip);

  if (!entry || now > entry.resetAt) {
    // Map 只增不删会无限增长：超过阈值时顺带清理过期条目
    if (iceServersRequestLimits.size > 500) {
      for (const [k, v] of iceServersRequestLimits) {
        if (now > v.resetAt) iceServersRequestLimits.delete(k);
      }
    }
    iceServersRequestLimits.set(ip, { count: 1, resetAt: now + ICE_SERVERS_WINDOW_MS });
    return false;
  }

  entry.count++;
  return entry.count > ICE_SERVERS_MAX_PER_IP;
}

const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), magnetometer=(), gyroscope=()',
};

/** 给 Worker 路由响应统一附加安全头（静态资源由 public/_headers 覆盖） */
function withSecurityHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
    if (!headers.has(k)) headers.set(k, v);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    // Handle WebSocket upgrade requests
    // 注意：101 升级响应不能经 withSecurityHeaders 重建（会破坏 WebSocket 配对）
    if (url.pathname === '/ws') {
      return handleWebSocket(request, env);
    }

    // Handle room password APIs
    if (url.pathname === '/api/room/check-password') {
      return withSecurityHeaders(await handleCheckRoomPassword(request, env));
    }

    // Handle ICE servers request (for TURN credentials)
    if (url.pathname === '/api/ice-servers') {
      return withSecurityHeaders(await handleIceServers(request, env));
    }

    // Static assets are handled automatically by Cloudflare
    // This is just a fallback for any unhandled routes
    return withSecurityHeaders(new Response('Not Found', { status: 404 }));
  },
};

/**
 * Handle WebSocket connections by routing to the appropriate room
 * Room is determined by: 1) explicit room param, or 2) client IP address
 */
async function handleWebSocket(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);

  if (!isAllowedWebSocketOrigin(request, url, env)) {
    return withSecurityHeaders(new Response('Forbidden origin', { status: 403 }));
  }

  // Check for explicit room parameter first
  const explicitRoom = url.searchParams.get('room');

  let roomId: string;
  let roomCode: string; // User-friendly room code to display

  if (explicitRoom && /^[a-zA-Z0-9]{6}$/.test(explicitRoom)) {
    // Explicit room code from URL parameter
    roomCode = explicitRoom.toUpperCase();
  } else {
    // Auto-assign room based on client IP
    const clientIP = request.headers.get('CF-Connecting-IP') ||
                     request.headers.get('X-Forwarded-For')?.split(',')[0] ||
                     'default';
    const ipHash = await generateRoomId(clientIP);
    roomCode = ipHash.substring(0, 6).toUpperCase();
  }

  // Unified: roomId is always derived from roomCode
  roomId = `room-${roomCode.toLowerCase()}`;

  // 客户端网段桶（IPv4 /24、IPv6 /64 哈希）：供房间内 per-IP 爆破计数。
  // 仅信任 Cloudflare 边缘注入的 CF-Connecting-IP；缺失时不合并到共享 'local-dev' 桶，
  // 避免非 Cloudflare 环境下 10 次失败锁死所有客户端，并清除客户端可能伪造的 X-Client-Bucket。
  const ipBucket = await resolveClientBucket(request);

  // Get or create the room Durable Object
  const roomObjectId = env.ROOM.idFromName(roomId);
  const roomStub = env.ROOM.get(roomObjectId);

  // Forward the WebSocket request to the room with room info
  const wsUrl = new URL(request.url);
  wsUrl.pathname = '/ws';
  // Pass room code via header so Room can include it in join response
  const headers = new Headers(request.headers);
  headers.set('X-Room-Code', roomCode);
  if (ipBucket) {
    headers.set('X-Client-Bucket', ipBucket);
  } else {
    headers.delete('X-Client-Bucket');
  }

  return roomStub.fetch(new Request(wsUrl.toString(), {
    headers,
    method: request.method,
  }));
}

function isLoopbackIP(ip: string): boolean {
  const lower = ip.toLowerCase();
  return (
    lower === '::1' ||
    lower === 'localhost' ||
    lower.startsWith('127.') ||
    lower.startsWith('::ffff:127.')
  );
}

/**
 * Derive a per-network client bucket hash from CF-Connecting-IP.
 * Returns null when CF-Connecting-IP is absent or loopback (e.g. local dev /
 * non-Cloudflare environments) so unrelated clients are not merged into a
 * single shared lockout bucket.
 */
export async function resolveClientBucket(request: Request): Promise<string | null> {
  const cfConnectingIP = request.headers.get('CF-Connecting-IP')?.trim();
  if (!cfConnectingIP || isLoopbackIP(cfConnectingIP)) {
    return null;
  }
  return generateRoomId(cfConnectingIP);
}

const CHINA_STUN_SERVERS = [
  { urls: 'stun:stun.miwifi.com:3478' },      // Xiaomi - China
  { urls: 'stun:stun.yy.com:3478' },          // YY - China
];

const GLOBAL_STUN_SERVERS = [
  { urls: 'stun:stun.cloudflare.com:3478' },  // Cloudflare
  { urls: 'stun:stun.syncthing.net:3478' },   // Syncthing
  { urls: 'stun:stun.nextcloud.com:3478' },   // Nextcloud
];

interface IceServerEntry {
  urls?: string | string[];
  username?: string;
  credential?: string;
}

function getRequestCountry(request: Request): string | null {
  const cfCountry = (request as Request & { cf?: { country?: unknown } }).cf?.country;
  if (typeof cfCountry === 'string' && cfCountry.trim()) {
    return cfCountry.trim().toUpperCase();
  }
  const headerCountry = request.headers.get('CF-IPCountry');
  if (headerCountry && headerCountry.trim()) {
    return headerCountry.trim().toUpperCase();
  }
  return null;
}

/**
 * Return the 5 default STUN servers (2 China + 3 Global), placing regional
 * servers first when request geography is available.
 */
export function getDefaultIceServers(request: Request): { urls: string }[] {
  const country = getRequestCountry(request);
  const isKnownNonChina = country !== null && country !== 'CN' && country !== 'XX' && country !== 'T1';
  if (isKnownNonChina) {
    return [...GLOBAL_STUN_SERVERS, ...CHINA_STUN_SERVERS];
  }
  return [...CHINA_STUN_SERVERS, ...GLOBAL_STUN_SERVERS];
}

/**
 * Order ICE servers so TURN entries precede STUN-only entries while preserving
 * relative order within each group.
 */
export function orderIceServersTurnFirst(iceServers: unknown[]): IceServerEntry[] {
  const turnServers: IceServerEntry[] = [];
  const stunServers: IceServerEntry[] = [];

  for (const server of iceServers) {
    if (!server || typeof server !== 'object') continue;
    const entry = server as IceServerEntry;
    const rawUrls = Array.isArray(entry.urls)
      ? entry.urls
      : typeof entry.urls === 'string'
        ? [entry.urls]
        : [];
    const urls = rawUrls.filter((u): u is string => typeof u === 'string' && u.trim().length > 0);
    if (urls.length === 0) continue;

    const isTurn = urls.some((url) => /^turns?:/i.test(url.trim()));
    const isStun = urls.some((url) => /^stuns?:/i.test(url.trim()));
    if (isTurn) {
      turnServers.push(entry);
    } else if (isStun) {
      stunServers.push(entry);
    }
  }

  return [...turnServers, ...stunServers];
}

/**
 * Return ICE servers configuration with TURN credentials
 */
export async function handleIceServers(request: Request, env: Env): Promise<Response> {
  const jsonHeaders = {
    'Content-Type': 'application/json',
    'Cache-Control': 'private, no-store',
  };

  if (request.method !== 'GET') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405,
      headers: { ...jsonHeaders, 'Allow': 'GET' },
    });
  }

  if (!isAllowedIceServersRequest(request, new URL(request.url))) {
    return new Response(JSON.stringify({ error: 'Forbidden' }), {
      status: 403,
      headers: jsonHeaders,
    });
  }
  // Default STUN-only configuration (fallback if TURN not configured)
  // Preserves all 5 China + Global STUN servers, ordered by request geography when available
  const defaultIceServers = getDefaultIceServers(request);

  // If TURN credentials are configured, fetch dynamic credentials
  if (env.TURN_KEY_ID && env.TURN_KEY_API_TOKEN) {
    // Throttle by IP so TURN credentials can't be scraped for bandwidth abuse.
    // Skip shared-key throttling when no client IP header is present (e.g. local dev).
    const clientIP = getRateLimitClientIP(request);
    if (clientIP && isIceServersRateLimited(clientIP)) {
      return new Response(JSON.stringify({ error: 'Too many requests' }), {
        status: 429,
        headers: jsonHeaders,
      });
    }

    try {
      // Serve from cache while at least 15m of cache lifetime remains (TTL is 1h, cached 45m)
      if (cachedIceServers && cachedIceServers.expiresAt - Date.now() > TURN_CACHE_MIN_REMAINING_MS) {
        return new Response(JSON.stringify({ iceServers: cachedIceServers.iceServers }), {
          headers: jsonHeaders,
        });
      }

      const response = await fetch(
        `https://rtc.live.cloudflare.com/v1/turn/keys/${env.TURN_KEY_ID}/credentials/generate-ice-servers`,
        {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${env.TURN_KEY_API_TOKEN}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ ttl: TURN_CREDENTIAL_TTL_SECONDS }), // 1 hour
        }
      );

      if (response.ok) {
        const data = await response.json() as { iceServers: unknown[] };
        // Filter out port 53 URLs (blocked by browsers) and keep TURN before STUN
        const filteredServers = orderIceServersTurnFirst(
          (Array.isArray(data.iceServers) ? data.iceServers : []).map((server: unknown) => {
            if (!server || typeof server !== 'object') return server;
            const s = server as IceServerEntry;
            if (Array.isArray(s.urls)) {
              return { ...s, urls: s.urls.filter((url: string) => typeof url === 'string' && !/:53(?:\?|$)/.test(url)) };
            }
            return s;
          })
        );

        if (filteredServers.length > 0) {
          // TTL 1h：缓存 45m，剩余 <15m 时刷新（保证返回给客户端的凭据至少有 30m 有效期）
          cachedIceServers = { iceServers: filteredServers, expiresAt: Date.now() + TURN_CACHE_TTL_MS };

          return new Response(JSON.stringify({ iceServers: filteredServers }), {
            headers: jsonHeaders,
          });
        }
      }
    } catch (error) {
      console.error('Failed to fetch TURN credentials:', error);
    }
  }

  // Return default STUN-only config
  return new Response(JSON.stringify({ iceServers: defaultIceServers }), {
    headers: jsonHeaders,
  });
}

/**
 * Generate a room ID from an IP address
 * IPv4: uses first 3 octets (/24 network)
 * IPv6: uses first 4 groups (/64 network prefix)
 * Local: uses 'localhost' as seed for consistent local room
 */
export async function generateRoomId(ip: string): Promise<string> {
  let networkPart: string;

  // For local development, use 'localhost' as seed
  // This generates a valid shareable room code instead of 'local-dev-room'
  if (ip === 'default' || ip === '127.0.0.1' || ip === '::1') {
    networkPart = 'localhost';
  } else if (ip.includes('.') && !ip.includes(':')) {
    // IPv4: use first 3 octets for /24 network
    const parts = ip.split('.');
    if (parts.length === 4) {
      networkPart = parts.slice(0, 3).join('.');
    } else {
      networkPart = ip;
    }
  } else {
    // IPv6 - extract network prefix (first 64 bits = first 4 groups)
    const expanded = expandIPv6(ip);
    const groups = expanded.split(':');
    networkPart = groups.slice(0, 4).join(':');
  }

  // Hash the network portion to generate room ID
  const encoder = new TextEncoder();
  const data = encoder.encode(networkPart);
  const hash = await crypto.subtle.digest('SHA-256', data);
  const hashArray = Array.from(new Uint8Array(hash));
  return hashArray.slice(0, 8).map(b => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Expand abbreviated IPv6 address to full form
 */
export function expandIPv6(ip: string): string {
  // Remove IPv4-mapped suffix if present
  if (ip.includes('.')) {
    const lastColon = ip.lastIndexOf(':');
    ip = ip.substring(0, lastColon);
  }

  // Handle :: abbreviation
  if (ip.includes('::')) {
    const parts = ip.split('::');
    const left = parts[0] ? parts[0].split(':') : [];
    const right = parts[1] ? parts[1].split(':') : [];
    const missing = 8 - left.length - right.length;
    const middle = Array(missing).fill('0000');
    const full = [...left, ...middle, ...right];
    return full.map(g => g.padStart(4, '0')).join(':');
  }

  // Already full, just pad each group
  return ip.split(':').map(g => g.padStart(4, '0')).join(':');
}

/**
 * Handle room password check
 * Forwards request to the appropriate Room Durable Object
 */
async function handleCheckRoomPassword(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const roomParam = url.searchParams.get('room');

  if (!roomParam || !/^[a-zA-Z0-9]{6}$/.test(roomParam)) {
    return new Response(JSON.stringify({
      success: false,
      error: 'Invalid room code format'
    }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  const roomId = `room-${roomParam.toLowerCase()}`;
  const roomObjectId = env.ROOM.idFromName(roomId);
  const roomStub = env.ROOM.get(roomObjectId);

  // Forward request to Room Durable Object
  const roomUrl = new URL(request.url);
  roomUrl.pathname = '/check-password';

  return roomStub.fetch(new Request(roomUrl.toString(), {
    method: 'GET',
    headers: request.headers,
  }));
}
