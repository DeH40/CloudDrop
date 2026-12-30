/**
 * CloudDrop - Durable Object for room management
 * Manages WebSocket connections and signaling for P2P file sharing
 * Supports optional password protection for secure rooms
 */

// WebSocket readyState constants (may not be available in Workers environment)
const WS_READY_STATE = {
  CONNECTING: 0,
  OPEN: 1,
  CLOSING: 2,
  CLOSED: 3,
};

export interface Env {
  ROOM: DurableObjectNamespace;
  ALLOWED_ORIGINS?: string;
}

/**
 * Parse a strict canonical HTTP(S) origin string (no path, query, fragment, credentials, or wildcard).
 */
function parseStrictHttpOrigin(value: string): string | null {
  if (!value || value === '*') {
    return null;
  }
  try {
    const parsed = new URL(value);
    if (parsed.origin === 'null') {
      return null;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (parsed.origin !== value) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Validate the HTTP Origin header for WebSocket upgrade requests.
 * Requires exact match with the request URL origin or an explicit entry in env.ALLOWED_ORIGINS.
 */
export function isAllowedWebSocketOrigin(
  request: Request,
  url: URL,
  env?: Pick<Env, 'ALLOWED_ORIGINS'>
): boolean {
  const originHeader = request.headers.get('Origin');
  if (!originHeader) {
    return false;
  }

  const parsedOrigin = parseStrictHttpOrigin(originHeader);
  if (!parsedOrigin) {
    return false;
  }

  if (parsedOrigin === url.origin) {
    return true;
  }

  if (env?.ALLOWED_ORIGINS) {
    for (const rawEntry of env.ALLOWED_ORIGINS.split(',')) {
      const allowedOrigin = parseStrictHttpOrigin(rawEntry.trim());
      if (allowedOrigin && parsedOrigin === allowedOrigin) {
        return true;
      }
    }
  }

  return false;
}

interface SignalingMessage {
  type: 'join' | 'offer' | 'answer' | 'ice-candidate' | 'peer-joined' | 'peer-left' | 'relay-data' | 'name-changed' | 'key-exchange' | 'file-request' | 'file-response' | 'file-cancel' | 'identity-challenge' | 'identity-response' | 'set-password' | 'set-password-result' | 'room-locked' | 'auth' | 'auth-success' | 'challenge' | 'pair-init' | 'pair-join' | 'pair-confirm' | 'pair-reject' | 'unpair';
  from?: string;
  to?: string;
  data?: unknown;
}

export type RoomMode = 'standard' | 'paired' | 'pairing';
export type PairRole = 'initiator' | 'joiner';

export type DeviceType = 'desktop' | 'mobile' | 'tablet';

const ALLOWED_DEVICE_TYPES: ReadonlySet<string> = new Set<DeviceType>(['desktop', 'mobile', 'tablet']);
const BASE64_SPKI_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const MIN_DEVICE_KEY_LENGTH = 64;
const MAX_DEVICE_KEY_LENGTH = 500;

/**
 * Normalize untrusted deviceType input against the allowlist
 */
export function normalizeDeviceType(deviceType: unknown): DeviceType {
  return typeof deviceType === 'string' && ALLOWED_DEVICE_TYPES.has(deviceType)
    ? (deviceType as DeviceType)
    : 'desktop';
}

/**
 * Validate deviceKey is a plausible base64-encoded SPKI public key;
 * returns empty string for malformed or out-of-range values.
 */
export function normalizeDeviceKey(deviceKey: unknown): string {
  if (typeof deviceKey !== 'string') return '';
  if (deviceKey.length < MIN_DEVICE_KEY_LENGTH || deviceKey.length > MAX_DEVICE_KEY_LENGTH) return '';
  if (!BASE64_SPKI_PATTERN.test(deviceKey)) return '';
  return deviceKey;
}

/**
 * Peer attachment data stored with WebSocket (survives hibernation)
 */
interface PeerAttachment {
  id?: string;
  name?: string;
  deviceType?: DeviceType;
  browserInfo?: string;
  deviceKey?: string; // 持久设备身份公钥（防伪造信任）
  publicKey?: string; // 配对握手临时 ECDH 公钥
  isAuthenticated?: boolean;
  authChallenge?: string;
  authAttempts?: number; // Track failed attempts per connection
  clientBucket?: string; // 客户端网段桶（/24 或 /64 哈希），per-IP 爆破计数用
  connectedAt?: number; // WebSocket 建立连接时间戳（未认证连接超时回收用）
  joinedAt?: number; // 加入房间时间戳（设密在场要求）
  roomMode?: RoomMode;
  pairRole?: PairRole;
  pairCode?: string;
  pairExpiresAt?: number;
  pairConsumed?: boolean;
}

interface AuthFailureCounter {
  count: number;
  windowStart: number;
}

/**
 * Room Durable Object - handles WebSocket connections for a room (based on IP)
 * Uses WebSocket Hibernation API for cost efficiency
 * Peer data is stored in WebSocket attachments to survive hibernation
 * Supports optional password protection for secure rooms
 */
export class Room {
  private state: DurableObjectState;
  private env: Env;
  private passwordHash: string | null; // Password hash for secure rooms (null = no password)
  private inactivityDeadline: number | null = null; // Timestamp when an empty secure room should be destroyed
  private messageRateLimits: Map<WebSocket, { count: number; lastReset: number }> = new Map();
  private relayByteBudget: Map<WebSocket, { tokens: number; lastRefill: number }> = new Map();
  private relayDropWarn: Map<WebSocket, number> = new Map(); // ws -> last warning timestamp
  // peerId -> WebSocket cache to avoid getWebSockets()+JSON deserialization per message.
  // Lazily rebuilt (null on hibernation wake, stale entries pruned on close).
  private peerWsCache: Map<string, WebSocket> | null = null;
  private leaveNotified: WeakSet<WebSocket> = new WeakSet(); // peer-left 广播去重
  // In-memory cache for auth failure counters (lazily hydrated once per wake cycle
  // on first handleAuth call, persisted through a serialized non-blocking write chain).
  private authFailuresCache: AuthFailureCounter | null = null;
  private authFailuresByBucketCache: Record<string, AuthFailureCounter> = {};
  private authFailuresLoaded = false;
  private authFailuresLoadPromise: Promise<void> | null = null;
  private authFailuresPersistChain: Promise<void> = Promise.resolve();
  // Removed global passwordAttempts to prevent DoS

  // Connection caps & unauthenticated grace period
  static readonly MAX_CONNECTIONS_PER_ROOM = 50;
  static readonly MAX_CONNECTIONS_PER_BUCKET = 10;
  static readonly UNAUTHENTICATED_GRACE_MS = 30_000;

  // Constants
  private static readonly MAX_NAME_LENGTH = 50;
  private static readonly RATE_LIMIT_WINDOW = 1000; // 1 second
  private static readonly MAX_MSGS_PER_WINDOW = 10; // 10 messages per second (control messages)
  private static readonly RELAY_BYTES_PER_SEC = 2 * 1024 * 1024; // 2MB/s data budget for relay/ICE
  private static readonly RELAY_BURST_BYTES = 4 * 1024 * 1024; // 4MB burst allowance
  private static readonly MAX_PASSWORD_ATTEMPTS = 5; // 5 attempts per connection
  private static readonly MAX_ROOM_AUTH_FAILURES = 50; // Soft global throttle threshold per room within window
  private static readonly GLOBAL_AUTH_BASE_DELAY_MS = 250; // Initial delay once room-wide threshold is reached
  private static readonly GLOBAL_AUTH_STEP_DELAY_MS = 100; // Additional delay per failure above threshold
  private static readonly MAX_GLOBAL_AUTH_DELAY_MS = 2000; // Cap well below client 8s challenge timeout
  private static readonly MAX_IP_AUTH_FAILURES = 10; // Per network-bucket failures within window
  private static readonly AUTH_FAILURE_WINDOW = 10 * 60 * 1000; // 10 minutes
  private static readonly ROOM_CLAIM_MIN_PRESENCE = 3000; // 设密前需在房间内最短 3 秒
  private static readonly SECURE_ROOM_TTL = 600000; // 10 minutes
  private static readonly PAIRING_CODE_TTL = 5 * 60 * 1000; // 5 minutes
  private pairingConsumed = false; // Single-use guard for active pairing session

  constructor(state: DurableObjectState, env: Env) {
    this.state = state;
    this.env = env;
    this.passwordHash = null;

    // Load password hash and inactivity deadline from storage on initialization
    this.state.blockConcurrencyWhile(async () => {
      this.passwordHash = await this.state.storage.get<string>('passwordHash') || null;
      this.inactivityDeadline = await this.state.storage.get<number>('inactivityDeadline') || null;
      // If there's a password, set an alarm to check for inactivity
      if (this.passwordHash) {
        await this.scheduleInactivityCheck();
      }
    });
  }

  /**
   * Schedule inactivity check alarm
   */
  private async scheduleInactivityCheck(): Promise<void> {
    const currentAlarm = await this.state.storage.getAlarm();
    if (currentAlarm === null) {
      await this.state.storage.setAlarm(this.inactivityDeadline ?? (Date.now() + Room.SECURE_ROOM_TTL));
    }
  }

  /**
   * Safely read a WebSocket's serialized PeerAttachment
   */
  private readAttachment(ws: WebSocket): PeerAttachment | null {
    return typeof ws.deserializeAttachment === 'function'
      ? (ws.deserializeAttachment() as PeerAttachment | null)
      : null;
  }

  /**
   * Check whether a WebSocket is still active (not closing or closed)
   */
  private isSocketOpen(ws: WebSocket): boolean {
    return ws.readyState !== WS_READY_STATE.CLOSING && ws.readyState !== WS_READY_STATE.CLOSED;
  }

  /**
   * Check whether the room currently has any open authenticated sockets
   */
  private hasAuthenticatedSockets(exclude?: Set<WebSocket>): boolean {
    for (const ws of this.state.getWebSockets()) {
      if (exclude?.has(ws) || !this.isSocketOpen(ws)) continue;
      const attachment = this.readAttachment(ws);
      if (attachment?.isAuthenticated === true) {
        return true;
      }
    }
    return false;
  }

  /**
   * Sweep expired unauthenticated sockets (connected longer than UNAUTHENTICATED_GRACE_MS)
   * and compute the earliest expiry timestamp among any remaining unauthenticated sockets.
   */
  private sweepExpiredUnauthenticatedSockets(
    now: number = Date.now(),
    exclude?: Set<WebSocket>
  ): { closedSockets: Set<WebSocket>; earliestUnauthenticatedExpiry: number | null } {
    const closedSockets = new Set<WebSocket>();
    let earliestUnauthenticatedExpiry: number | null = null;

    for (const ws of this.state.getWebSockets()) {
      if (exclude?.has(ws) || !this.isSocketOpen(ws)) continue;

      const attachment = this.readAttachment(ws);
      if (!attachment || attachment.isAuthenticated === true) continue;

      if (typeof attachment.connectedAt === 'number') {
        if (now - attachment.connectedAt > Room.UNAUTHENTICATED_GRACE_MS) {
          try {
            ws.close(4003, 'Authentication timeout');
          } catch {
            // Ignore close errors on already-closing sockets
          }
          this.messageRateLimits.delete(ws);
          this.relayByteBudget.delete(ws);
          this.relayDropWarn.delete(ws);
          closedSockets.add(ws);
        } else {
          const expiry = attachment.connectedAt + Room.UNAUTHENTICATED_GRACE_MS + 1;
          earliestUnauthenticatedExpiry =
            earliestUnauthenticatedExpiry === null
              ? expiry
              : Math.min(earliestUnauthenticatedExpiry, expiry);
        }
      }
    }

    return { closedSockets, earliestUnauthenticatedExpiry };
  }

  /**
   * Find the earliest expiry timestamp among open unauthenticated sockets without closing any.
   */
  private getEarliestUnauthenticatedExpiry(exclude?: Set<WebSocket>): number | null {
    let earliest: number | null = null;
    for (const ws of this.state.getWebSockets()) {
      if (exclude?.has(ws) || !this.isSocketOpen(ws)) continue;
      const attachment = this.readAttachment(ws);
      if (!attachment || attachment.isAuthenticated === true) continue;
      if (typeof attachment.connectedAt === 'number') {
        const expiry = attachment.connectedAt + Room.UNAUTHENTICATED_GRACE_MS + 1;
        earliest = earliest === null ? expiry : Math.min(earliest, expiry);
      }
    }
    return earliest;
  }

  /**
   * Synchronize the single Durable Object alarm to fire at the earliest needed deadline:
   * either the next unauthenticated socket expiry or the secure room inactivity deadline.
   */
  private async syncAlarm(
    earliestUnauthenticatedExpiry?: number | null,
    exclude?: Set<WebSocket>
  ): Promise<void> {
    const unauthExpiry =
      earliestUnauthenticatedExpiry !== undefined
        ? earliestUnauthenticatedExpiry
        : this.getEarliestUnauthenticatedExpiry(exclude);

    const roomDeadline = this.passwordHash !== null ? this.inactivityDeadline : null;

    let pairingExpiry: number | null = null;
    for (const ws of this.state.getWebSockets()) {
      if (exclude?.has(ws) || !this.isSocketOpen(ws)) continue;
      const att = this.readAttachment(ws);
      if (att?.roomMode === 'pairing' && typeof att.pairExpiresAt === 'number') {
        pairingExpiry = pairingExpiry === null ? att.pairExpiresAt : Math.min(pairingExpiry, att.pairExpiresAt);
      }
    }

    let nextAlarm: number | null = null;
    for (const candidate of [unauthExpiry, roomDeadline, pairingExpiry]) {
      if (candidate !== null) {
        nextAlarm = nextAlarm === null ? candidate : Math.min(nextAlarm, candidate);
      }
    }

    if (nextAlarm !== null) {
      await this.state.storage.setAlarm(nextAlarm);
    } else {
      await this.state.storage.deleteAlarm();
    }
  }

  /**
   * Handle Durable Object Alarm
   * Prunes expired unauthenticated sockets and destroys inactive password-protected rooms.
   */
  async alarm(): Promise<void> {
    const now = Date.now();

    // 1. Always prune expired unauthenticated sockets without affecting authenticated peers
    const { closedSockets, earliestUnauthenticatedExpiry } =
      this.sweepExpiredUnauthenticatedSockets(now);

    // 1b. Expire any stale pairing sockets past PAIRING_CODE_TTL
    for (const ws of this.state.getWebSockets()) {
      if (closedSockets.has(ws) || !this.isSocketOpen(ws)) continue;
      const att = this.readAttachment(ws);
      if (att?.roomMode === 'pairing' && att.pairExpiresAt && now >= att.pairExpiresAt) {
        try {
          this.sendErrorFrame(ws, 'PAIR_CODE_EXPIRED', 'Pairing code expired');
          ws.close(4010, 'Pairing code expired');
        } catch (e) { /* ignore */ }
        closedSockets.add(ws);
      }
    }

    // 2. Check if room has any AUTHENTICATED peers remaining
    const hasAuthenticatedUsers = this.hasAuthenticatedSockets(closedSockets);

    if (!hasAuthenticatedUsers && this.passwordHash) {
      if (this.inactivityDeadline === null || now >= this.inactivityDeadline) {
        // Room is empty (or only has unauthenticated ghosts) past its TTL -> destroy it
        this.passwordHash = null;
        this.inactivityDeadline = null;
        await this.state.storage.delete('passwordHash');
        await this.state.storage.delete('inactivityDeadline');

        // Close ALL connections (authenticated or not) - the room is gone.
        // getActivePeers() only returns joined peers, so iterate sockets directly.
        for (const ws of this.state.getWebSockets()) {
          if (closedSockets.has(ws) || !this.isSocketOpen(ws)) continue;
          try { ws.close(4000, 'Room destroyed due to inactivity'); } catch (e) { /* ignore */ }
        }

        console.log('[Room] Secure room destroyed due to inactivity');
        return;
      }
    } else if (hasAuthenticatedUsers && this.inactivityDeadline !== null) {
      // Active authenticated peer present -> clear any stale inactivity deadline
      this.inactivityDeadline = null;
      await this.state.storage.delete('inactivityDeadline');
    }

    // 3. Keep scheduling the alarm if unauthenticated sockets or an inactivity deadline remain
    await this.syncAlarm(earliestUnauthenticatedExpiry, closedSockets);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/ws') {
      return this.handleWebSocket(request);
    }

    if (url.pathname === '/check-password') {
      // Check if room has password protection
      return this.handleCheckPassword(request);
    }

    return new Response('Not Found', { status: 404 });
  }

  /**
   * Check if room requires password
   */
  private handleCheckPassword(_request: Request): Response {
    return new Response(JSON.stringify({
      hasPassword: this.passwordHash !== null
    }), {
      headers: { 'Content-Type': 'application/json' }
    });
  }

  /**
   * 通过 WebSocket 在房间内设置密码（替代原 HTTP 端点）
   * 要求发送者已加入房间（持有 peerId），从根本封死任意房间抢注
   */
  private async handleSetPasswordViaWs(ws: WebSocket, msg: SignalingMessage): Promise<void> {
    const attachment = ws.deserializeAttachment() as PeerAttachment | null;

    if (attachment?.roomMode === 'paired' || attachment?.roomMode === 'pairing') {
      this.sendErrorFrame(ws, 'FORBIDDEN', 'Paired rooms do not support room passwords');
      return;
    }

    // 未加入房间的连接不能设置密码
    if (!attachment?.id) {
      this.sendErrorFrame(ws, 'FORBIDDEN', '需要先加入房间才能设置密码');
      return;
    }

    // 只允许首次设置；要求设置者已在房间内待满最短时间（提高抢注成本）
    if (this.passwordHash !== null) {
      this.sendErrorFrame(ws, 'PASSWORD_ALREADY_SET', '房间密码已设置');
      return;
    }

    if (!attachment.joinedAt || (Date.now() - attachment.joinedAt) < Room.ROOM_CLAIM_MIN_PRESENCE) {
      this.sendErrorFrame(ws, 'FORBIDDEN', '需要先在房间内停留片刻才能设置密码');
      return;
    }

    const body = msg.data as { passwordHash?: string };
    // 严格格式：64 位十六进制（SHA-256）
    if (!body?.passwordHash || typeof body.passwordHash !== 'string' || !/^[a-f0-9]{64}$/i.test(body.passwordHash)) {
      this.sendErrorFrame(ws, 'INVALID_PASSWORD_HASH', '无效的密码哈希');
      return;
    }

    this.passwordHash = body.passwordHash;
    this.inactivityDeadline = null;
    await this.state.storage.put('passwordHash', body.passwordHash);
    await this.state.storage.delete('inactivityDeadline');
    await this.state.storage.setAlarm(Date.now() + Room.SECURE_ROOM_TTL);

    ws.send(JSON.stringify({ type: 'set-password-result', success: true }));

    // 通知房间内其他设备：房间已被加密，需要密码重新加入
    this.broadcast({ type: 'room-locked', data: {} }, attachment.id);

    // 强制撤销旧成员：关闭除设密者外的所有连接（4001 = 需要密码）。
    // 仅广播不足以撤销权限——被忽略时旧连接仍可继续转发信令
    for (const otherWs of this.state.getWebSockets()) {
      if (otherWs === ws) continue;
      try {
        otherWs.close(4001, 'room locked');
      } catch (e) {
        // 忽略关闭失败
      }
    }
  }

  private async handleWebSocket(request: Request): Promise<Response> {
    // Check for WebSocket upgrade
    const upgradeHeader = request.headers.get('Upgrade');
    if (!upgradeHeader || upgradeHeader !== 'websocket') {
      return new Response('Expected WebSocket', { status: 426 });
    }

    // Defense-in-depth Origin validation to prevent CSWSH even on direct DO requests
    const url = new URL(request.url);
    if (!isAllowedWebSocketOrigin(request, url, this.env)) {
      return new Response('Forbidden origin', { status: 403 });
    }

    const now = Date.now();
    const clientBucket = this.sanitizeString(request.headers.get('X-Client-Bucket') || '', 64);

    // Sweep expired unauthenticated sockets before checking connection caps
    const { closedSockets, earliestUnauthenticatedExpiry } =
      this.sweepExpiredUnauthenticatedSockets(now);

    // Enforce per-room and per-bucket connection caps before allocating WebSocketPair
    let openConnections = 0;
    let bucketConnections = 0;

    for (const ws of this.state.getWebSockets()) {
      if (closedSockets.has(ws) || !this.isSocketOpen(ws)) {
        continue;
      }
      openConnections++;
      if (clientBucket) {
        const attachment = this.readAttachment(ws);
        if (attachment?.clientBucket === clientBucket) {
          bucketConnections++;
        }
      }
    }

    if (openConnections >= Room.MAX_CONNECTIONS_PER_ROOM) {
      return new Response('Room connection limit reached', { status: 503 });
    }

    if (clientBucket && bucketConnections >= Room.MAX_CONNECTIONS_PER_BUCKET) {
      return new Response('Too many connections from this network', { status: 429 });
    }

    // Get room code and mode from headers (passed by index.ts)
    const roomCode = request.headers.get('X-Room-Code') || '';
    const rawRoomMode = request.headers.get('X-Room-Mode');
    const roomMode: RoomMode = rawRoomMode === 'paired' || rawRoomMode === 'pairing' ? rawRoomMode : 'standard';
    const rawPairRole = request.headers.get('X-Pair-Role');
    const pairRole: PairRole | undefined = rawPairRole === 'initiator' || rawPairRole === 'joiner' ? rawPairRole : undefined;

    // Create WebSocket pair
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];

    // Accept the WebSocket with hibernation API
    // Use tag to store room code (survives hibernation)
    this.state.acceptWebSocket(server, [roomCode]);

    // Generate challenge nonce
    const nonce = crypto.randomUUID();
    const requiresPassword = roomMode === 'standard' && this.passwordHash !== null;

    // Initialize attachment with isAuthenticated: false if password is set
    // If no password (or paired/pairing room), they are implicitly authenticated
    server.serializeAttachment({
      isAuthenticated: !requiresPassword,
      authChallenge: nonce,
      authAttempts: 0,
      clientBucket,
      connectedAt: now,
      roomMode,
      pairRole,
      pairCode: roomMode === 'pairing' ? roomCode : undefined,
    });

    // Initialize rate limiter for this connection
    this.messageRateLimits.set(server, { count: 0, lastReset: now });

    // If password is required, send challenge immediately (携带房间号：
    // 无本地密码的客户端需要它来引导输入密码，自动分配房间此前拿不到 roomCode)
    if (requiresPassword) {
      server.send(JSON.stringify({
        type: 'challenge',
        data: { nonce, roomCode }
      }));

      // Preserve the room's inactivity TTL before scheduling an earlier sweep alarm
      if (!this.hasAuthenticatedSockets(closedSockets) && this.inactivityDeadline === null) {
        const currentAlarm = await this.state.storage.getAlarm();
        this.inactivityDeadline = currentAlarm ?? (now + Room.SECURE_ROOM_TTL);
        await this.state.storage.put('inactivityDeadline', this.inactivityDeadline);
      }

      const newSocketExpiry = now + Room.UNAUTHENTICATED_GRACE_MS + 1;
      const nextUnauthExpiry =
        earliestUnauthenticatedExpiry === null
          ? newSocketExpiry
          : Math.min(earliestUnauthenticatedExpiry, newSocketExpiry);
      await this.syncAlarm(nextUnauthExpiry, closedSockets);
    }

    return new Response(null, {
      status: 101,
      webSocket: client,
    });
  }

  /**
   * Get all active peers from WebSocket attachments (survives hibernation)
   * Only returns peers with OPEN WebSocket connections
   */
  private getActivePeers(): Map<string, { ws: WebSocket; attachment: PeerAttachment }> {
    const peers = new Map<string, { ws: WebSocket; attachment: PeerAttachment }>();
    const webSockets = this.state.getWebSockets();

    for (const ws of webSockets) {
      const attachment = ws.deserializeAttachment() as PeerAttachment | null;
      const readyState = ws.readyState;

      // Only include WebSockets that are OPEN (readyState === 1) and have valid attachment
      // Use explicit constant as WebSocket.OPEN may not be available in Workers
      if (attachment && attachment.id && readyState === WS_READY_STATE.OPEN) {
        peers.set(attachment.id, { ws, attachment });
      }
    }

    return peers;
  }

  /**
   * Get peer ID from WebSocket attachment
   */
  private getPeerIdFromWs(ws: WebSocket): string | undefined {
    const attachment = ws.deserializeAttachment() as PeerAttachment | null;
    return attachment?.id;
  }

  /**
   * WebSocket message handler (Hibernation API)
   */
  async webSocketMessage(ws: WebSocket, message: ArrayBuffer | string): Promise<void> {
    try {
      const data = typeof message === 'string' ? message : new TextDecoder().decode(message);

      // 1. Message Size Validation (Basic DoS protection)
      if (data.length > 262144) { 
         this.sendErrorFrame(ws, 'MESSAGE_TOO_LARGE', 'Message exceeds size limit (256KB)');
         return;
      }

      const msg: SignalingMessage = JSON.parse(data);

      // 2. Typed rate limiting:
      //    - relay-data / ice-candidate: byte-based token bucket (2MB/s) so file
      //      chunks and ICE candidates are NOT starved by the control limiter
      //    - all other (control) messages: low per-connection message quota,
      //      exceeded -> identifiable error frame instead of silent drop
      if (msg.type === 'relay-data' || msg.type === 'ice-candidate') {
        if (!this.consumeRelayBudget(ws, data.length)) {
          if (msg.type === 'ice-candidate') {
            // ICE 候选被丢会伤 P2P 协商，明确告知
            this.sendErrorFrame(ws, 'RATE_LIMIT_EXCEEDED', 'ICE candidate 发送过快');
          } else {
            // 分块丢弃由 ACK/重传自愈；限频告警（每秒最多一条）
            const now = Date.now();
            const lastWarn = this.relayDropWarn.get(ws) || 0;
            if (now - lastWarn > 1000) {
              this.relayDropWarn.set(ws, now);
              this.sendErrorFrame(ws, 'RATE_LIMIT_EXCEEDED', '中继数据超速，部分分块已丢弃（将自动重传）');
            }
          }
          return;
        }
      } else if (this.isRateLimited(ws)) {
        this.sendErrorFrame(ws, 'RATE_LIMIT_EXCEEDED', '消息发送过快，请稍后重试');
        return;
      }

      // Check authentication
      const attachment = ws.deserializeAttachment() as PeerAttachment | null;

      // Short-lived pairing handshake mode: only allow pairing control messages
      if (attachment?.roomMode === 'pairing') {
        await this.handlePairingMessage(ws, msg, attachment);
        return;
      }

      // If room has password and user is not authenticated yet
      if (attachment?.roomMode !== 'paired' && this.passwordHash !== null) {
        const isAuthenticated = attachment?.isAuthenticated === true;
        
        if (!isAuthenticated) {
          if (
            typeof attachment?.connectedAt === 'number' &&
            Date.now() - attachment.connectedAt > Room.UNAUTHENTICATED_GRACE_MS
          ) {
            try { ws.close(4003, 'Authentication timeout'); } catch { /* ignore */ }
            this.messageRateLimits.delete(ws);
            this.relayByteBudget.delete(ws);
            this.relayDropWarn.delete(ws);
            return;
          }

          if (msg.type === 'auth') {
             await this.handleAuth(ws, msg, attachment);
             return;
          }
          
          // Reject any other message type if not authenticated
          ws.send(JSON.stringify({
            type: 'error',
            error: 'PASSWORD_REQUIRED',
            message: '此房间需要密码'
          }));
          return;
        }
      }

      switch (msg.type) {
        case 'join':
          await this.handleJoin(ws, msg);
          break;
        case 'offer':
        case 'answer':
        case 'ice-candidate':
        case 'identity-challenge':
        case 'identity-response':
        case 'relay-data':
        case 'key-exchange':
        case 'file-request':
        case 'file-response':
        case 'file-cancel':
          this.forwardToPeer(ws, msg);
          break;
        case 'set-password':
          await this.handleSetPasswordViaWs(ws, msg);
          break;
        case 'name-changed':
          await this.handleNameChanged(ws, msg);
          break;
        case 'unpair':
          await this.handleUnpair(ws);
          break;
      }
    } catch (error) {
      console.error('WebSocket message error:', error);
    }
  }

  /**
   * Compute bounded progressive throttle delay (ms) for room-wide auth failures.
   * Stays well below the client's 8s challenge timeout so legitimate users on
   * unaffected networks can always authenticate.
   */
  public static getGlobalAuthThrottleDelayMs(failureCount: number): number {
    if (failureCount < Room.MAX_ROOM_AUTH_FAILURES) {
      return 0;
    }
    const excess = failureCount - Room.MAX_ROOM_AUTH_FAILURES;
    return Math.min(
      Room.MAX_GLOBAL_AUTH_DELAY_MS,
      Room.GLOBAL_AUTH_BASE_DELAY_MS + excess * Room.GLOBAL_AUTH_STEP_DELAY_MS
    );
  }

  /**
   * 懒加载认证失败计数（每次休眠唤醒周期最多读取存储一次，并发共享同一加载 Promise，
   * 不使用 blockConcurrencyWhile，避免阻塞其他连接的中继/信令/HTTP 请求）
   */
  private async ensureAuthFailuresLoaded(): Promise<void> {
    if (this.authFailuresLoaded) return;
    if (!this.authFailuresLoadPromise) {
      this.authFailuresLoadPromise = (async () => {
        const [roomFailures, bucketFailures] = await Promise.all([
          this.state.storage.get<AuthFailureCounter>('authFailures'),
          this.state.storage.get<Record<string, AuthFailureCounter>>('authFailuresByBucket'),
        ]);
        this.authFailuresCache = roomFailures
          ? { count: roomFailures.count, windowStart: roomFailures.windowStart }
          : null;
        this.authFailuresByBucketCache = {};
        if (bucketFailures) {
          for (const [k, v] of Object.entries(bucketFailures)) {
            this.authFailuresByBucketCache[k] = { count: v.count, windowStart: v.windowStart };
          }
        }
        this.authFailuresLoaded = true;
      })().catch((err) => {
        this.authFailuresLoadPromise = null;
        throw err;
      });
    }
    await this.authFailuresLoadPromise;
  }

  /**
   * 串行化持久化写链，保证并发认证失败/成功不会因乱序写入覆盖最新计数
   */
  private enqueueAuthFailurePersist(operation: () => Promise<void>): Promise<void> {
    const next = this.authFailuresPersistChain.then(operation, operation);
    this.authFailuresPersistChain = next.catch(() => {});
    return next;
  }

  /**
   * 复制网段桶失败计数快照（用于持久化写入）
   */
  private cloneBucketAuthFailures(): Record<string, AuthFailureCounter> {
    const snapshot: Record<string, AuthFailureCounter> = {};
    for (const [k, v] of Object.entries(this.authFailuresByBucketCache)) {
      snapshot[k] = { count: v.count, windowStart: v.windowStart };
    }
    return snapshot;
  }

  /**
   * 同步读取全局房间认证失败计数（过期自动视为清零）
   */
  private getRoomAuthFailures(now: number): AuthFailureCounter {
    if (this.authFailuresCache && (now - this.authFailuresCache.windowStart) < Room.AUTH_FAILURE_WINDOW) {
      return this.authFailuresCache;
    }
    return { count: 0, windowStart: now };
  }

  /**
   * 同步读取某网段桶的认证失败计数（过期自动视为清零）
   */
  private getBucketAuthFailures(bucket: string, now: number): AuthFailureCounter {
    if (Object.hasOwn(this.authFailuresByBucketCache, bucket)) {
      const entry = this.authFailuresByBucketCache[bucket];
      if (entry && (now - entry.windowStart) < Room.AUTH_FAILURE_WINDOW) {
        return entry;
      }
    }
    return { count: 0, windowStart: now };
  }

  /**
   * 同步检查网段桶级认证失败是否已触发硬限流
   */
  private isAuthRateLimited(clientBucket: string, now: number): boolean {
    if (clientBucket && this.getBucketAuthFailures(clientBucket, now).count >= Room.MAX_IP_AUTH_FAILURES) {
      return true;
    }
    return false;
  }

  /**
   * 同步递增某网段桶的认证失败计数（清理过期条目，防存储无限增长），返回持久化快照
   */
  private incrementBucketAuthFailures(bucket: string, now: number): Record<string, AuthFailureCounter> {
    for (const k of Object.keys(this.authFailuresByBucketCache)) {
      if (now - this.authFailuresByBucketCache[k].windowStart >= Room.AUTH_FAILURE_WINDOW) {
        delete this.authFailuresByBucketCache[k];
      }
    }

    const entry = Object.hasOwn(this.authFailuresByBucketCache, bucket)
      ? this.authFailuresByBucketCache[bucket]
      : { count: 0, windowStart: now };
    // 窗口起点只在过期重建时更新，失败只累加计数（防永久锁房 DoS）
    entry.count += 1;
    this.authFailuresByBucketCache[bucket] = entry;

    return this.cloneBucketAuthFailures();
  }

  /**
   * 认证成功后同步清除该网段桶的失败计数（不影响其他网段桶的封禁状态），返回持久化快照（若原本不存在则返回 null）
   */
  private clearBucketAuthFailures(bucket: string): Record<string, AuthFailureCounter> | null {
    if (!Object.hasOwn(this.authFailuresByBucketCache, bucket)) return null;
    delete this.authFailuresByBucketCache[bucket];
    return this.cloneBucketAuthFailures();
  }

  /**
   * Check if WebSocket is rate limited (control messages only)
   */
  private isRateLimited(ws: WebSocket): boolean {
    let limit = this.messageRateLimits.get(ws);
    const now = Date.now();

    if (!limit) {
      limit = { count: 0, lastReset: now };
      this.messageRateLimits.set(ws, limit);
    }

    if (now - limit.lastReset > Room.RATE_LIMIT_WINDOW) {
      limit.count = 0;
      limit.lastReset = now;
    }

    limit.count++;

    // If exceeded, we can block
    if (limit.count > Room.MAX_MSGS_PER_WINDOW) {
      return true;
    }

    return false;
  }

  /**
   * Byte-based token bucket for data-heavy messages (relay chunks, ICE candidates)
   * Allows ~2MB/s sustained with 4MB burst - file chunks recover from drops via
   * the ACK/retransmission protocol, so silent drop is safe here.
   */
  private consumeRelayBudget(ws: WebSocket, bytes: number): boolean {
    const now = Date.now();
    let budget = this.relayByteBudget.get(ws);

    if (!budget) {
      budget = { tokens: Room.RELAY_BURST_BYTES, lastRefill: now };
      this.relayByteBudget.set(ws, budget);
    }

    // Refill based on elapsed time
    const elapsed = (now - budget.lastRefill) / 1000;
    budget.tokens = Math.min(Room.RELAY_BURST_BYTES, budget.tokens + elapsed * Room.RELAY_BYTES_PER_SEC);
    budget.lastRefill = now;

    if (budget.tokens < bytes) {
      return false;
    }

    budget.tokens -= bytes;
    return true;
  }

  /**
   * Send an error frame to a client
   */
  private sendErrorFrame(ws: WebSocket, error: string, message: string): void {
    try {
      ws.send(JSON.stringify({ type: 'error', error, message }));
    } catch (e) {
      // Connection may be closing - ignore
    }
  }

  /**
   * Handle authentication request with brute-force protection
   */
  private async handleAuth(ws: WebSocket, msg: SignalingMessage, currentAttachment: PeerAttachment | null): Promise<void> {
    // Check per-connection attempts
    const attempts = currentAttachment?.authAttempts || 0;
    if (attempts >= Room.MAX_PASSWORD_ATTEMPTS) {
      this.sendErrorFrame(ws, 'RATE_LIMIT_EXCEEDED', '尝试次数过多，请重新连接');
      ws.close(4002, 'RATE_LIMIT_EXCEEDED');
      return;
    }

    // Hydrate room & per-bucket auth failure counters once per wake cycle
    await this.ensureAuthFailuresLoaded();

    // Per-network-bucket brute-force protection（CF-Connecting-IP 网段桶，
    // 换连接/换 IPv6 临时地址都无法绕过）
    const clientBucket = currentAttachment?.clientBucket || '';
    if (this.isAuthRateLimited(clientBucket, Date.now())) {
      this.sendErrorFrame(ws, 'RATE_LIMIT_EXCEEDED', '尝试次数过多，请稍后再试');
      ws.close(4002, 'RATE_LIMIT_EXCEEDED');
      return;
    }

    // Soft global room-level throttling: slow down distributed guessing across
    // buckets without hard-locking legitimate users on unaffected networks.
    const throttleDelayMs = Room.getGlobalAuthThrottleDelayMs(this.getRoomAuthFailures(Date.now()).count);
    if (throttleDelayMs > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, throttleDelayMs));
      if (ws.readyState !== WS_READY_STATE.OPEN) {
        return;
      }
    }

    const authData = msg.data as { response?: unknown };
    const expectedNonce = currentAttachment?.authChallenge;

    if (!expectedNonce || !this.passwordHash) {
       ws.close(4002, 'AUTH_ERROR');
       return;
    }

    // Verify response = SHA256(passwordHash + nonce)
    const encoder = new TextEncoder();
    const data = encoder.encode(this.passwordHash + expectedNonce);
    const hashBuffer = await crypto.subtle.digest('SHA-256', data);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    const expectedResponse = hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
    // Re-check limits synchronously in the same JS turn as counter mutations so
    // concurrent auth frames racing across throttle/digest cannot bypass bucket lockouts
    const now = Date.now();
    if (this.isAuthRateLimited(clientBucket, now)) {
      this.sendErrorFrame(ws, 'RATE_LIMIT_EXCEEDED', '尝试次数过多，请稍后再试');
      ws.close(4002, 'RATE_LIMIT_EXCEEDED');
      return;
    }

    if (typeof authData?.response === 'string' && authData.response === expectedResponse) {
      // Authentication successful - clear only the authenticating bucket's failure counter
      // (do not clear other buckets' lockouts or the room-wide throttle counter)
      const bucketSnapshot = clientBucket ? this.clearBucketAuthFailures(clientBucket) : null;

      if (bucketSnapshot !== null) {
        await this.enqueueAuthFailurePersist(async () => {
          await this.state.storage.put('authFailuresByBucket', bucketSnapshot);
        });
      }

      // Clear challenge and set authenticated
      ws.serializeAttachment({
        ...currentAttachment,
        isAuthenticated: true,
        authChallenge: undefined,
        authAttempts: 0
      });
      
      // Now that we have a verified user, clear room inactivity deadline,
      // but keep the alarm scheduled if other unauthenticated sockets remain.
      this.inactivityDeadline = null;
      await this.state.storage.delete('inactivityDeadline');
      await this.syncAlarm();

      ws.send(JSON.stringify({
        type: 'auth-success'
      }));
    } else {
      // Authentication failed - increment attempts
      const newAttempts = attempts + 1;
      const newNonce = crypto.randomUUID();

      // 失败窗口：只在窗口过期时重置起点；失败只累加计数。
      // （若每次失败都重置 windowStart，攻击者每 9 分钟失败一次即可永久延长限速）
      // Room & bucket updates execute synchronously in a single JS turn to prevent lost updates
      const roomFailures = this.getRoomAuthFailures(now);
      roomFailures.count += 1;
      this.authFailuresCache = roomFailures;
      const roomSnapshot: AuthFailureCounter = {
        count: roomFailures.count,
        windowStart: roomFailures.windowStart,
      };

      const bucketSnapshot = clientBucket
        ? this.incrementBucketAuthFailures(clientBucket, now)
        : null;

      // Persist via serialized write chain and await before replying for hibernation durability
      await this.enqueueAuthFailurePersist(async () => {
        const ops: Promise<unknown>[] = [
          this.state.storage.put('authFailures', roomSnapshot),
        ];
        if (bucketSnapshot !== null) {
          ops.push(this.state.storage.put('authFailuresByBucket', bucketSnapshot));
        }
        await Promise.all(ops);
      });

      ws.serializeAttachment({
        ...currentAttachment,
        authChallenge: newNonce,
        authAttempts: newAttempts
      });

      ws.send(JSON.stringify({
        type: 'error',
        error: 'PASSWORD_INCORRECT',
        message: '密码错误',
        data: { nonce: newNonce } // Send new nonce for retry
      }));
      
      // If max attempts reached, close
      if (newAttempts >= Room.MAX_PASSWORD_ATTEMPTS) {
        ws.close(4002, 'RATE_LIMIT_EXCEEDED');
      }
    }
  }

  /**
   * Clean up per-socket tracking maps, prune matching peerWsCache entry, and handle leave
   */
  private async cleanupSocket(ws: WebSocket): Promise<void> {
    this.messageRateLimits.delete(ws);
    this.relayByteBudget.delete(ws);
    this.relayDropWarn.delete(ws);

    // Prune the cache entry for this connection
    if (this.peerWsCache) {
      const attachment = ws.deserializeAttachment() as PeerAttachment | null;
      if (attachment?.id && this.peerWsCache.get(attachment.id) === ws) {
        this.peerWsCache.delete(attachment.id);
      }
    }

    await this.handleLeave(ws);
  }

  /**
   * WebSocket close handler (Hibernation API)
   */
  async webSocketClose(ws: WebSocket, _code: number, _reason: string, _wasClean: boolean): Promise<void> {
    await this.cleanupSocket(ws);
  }

  /**
   * WebSocket error handler (Hibernation API)
   * 异常断线（网络中断/超时）可能只触发 error 不触发 close——同样广播
   * peer-left，避免幽灵设备卡片；用 WeakSet 去重防止 close+error 双广播。
   */
  async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    await this.cleanupSocket(ws);
  }

  /**
   * Sanitize string input (truncate to max length)
   */
  private sanitizeString(str: unknown, maxLength: number): string {
    if (typeof str !== 'string' || !str) return '';
    return str.substring(0, maxLength);
  }

  /**
   * Handle peer joining the room
   */
  private async handleJoin(ws: WebSocket, msg: SignalingMessage): Promise<void> {
    const joinData = (msg.data && typeof msg.data === 'object' ? msg.data : {}) as {
      name?: unknown;
      deviceType?: unknown;
      browserInfo?: unknown;
      deviceKey?: unknown;
    };

    // 重复 join：记录旧 ID（缓存清理 + 通知其他设备旧 ID 离开）
    const oldAttachment = ws.deserializeAttachment() as PeerAttachment | null;
    const oldId = oldAttachment?.id || null;

    const peerId = crypto.randomUUID();

    // Sanitize name and validate deviceType against allowlist
    const rawName = typeof joinData.name === 'string' && joinData.name ? joinData.name : this.generateName();
    const sanitizedName = this.sanitizeString(rawName, Room.MAX_NAME_LENGTH);
    const normalizedDeviceType = normalizeDeviceType(joinData.deviceType);

    // Get room code from WebSocket tag
    const tags = this.state.getTags(ws);
    const roomCode = tags.length > 0 ? tags[0] : '';

    // Validate deviceKey format and reject duplicate deviceKey claims from other active connections
    const existingPeers = this.getActivePeers();
    const candidateDeviceKey = normalizeDeviceKey(joinData.deviceKey);
    const isDuplicateDeviceKey = candidateDeviceKey !== '' && Array.from(existingPeers.entries()).some(
      ([id, { ws: peerWs, attachment: p }]) =>
        peerWs !== ws && id !== oldId && p.deviceKey === candidateDeviceKey
    );
    const validatedDeviceKey = isDuplicateDeviceKey ? '' : candidateDeviceKey;

    // Create peer attachment data (preserve roomMode, clientBucket & connectedAt for cap enforcement)
    const attachment: PeerAttachment = {
      id: peerId,
      name: sanitizedName,
      deviceType: normalizedDeviceType,
      browserInfo: this.sanitizeString(joinData.browserInfo, 100), // Limit browser info length
      deviceKey: validatedDeviceKey, // 设备身份公钥（SPKI base64）
      isAuthenticated: true, // If they reached here, they are authenticated (or no password required)
      clientBucket: oldAttachment?.clientBucket,
      connectedAt: oldAttachment?.connectedAt,
      joinedAt: Date.now(),
      roomMode: oldAttachment?.roomMode || 'standard',
    };

    // 先更新附件，再同步缓存（休眠唤醒后缓存为 null 时从最新附件重建，
    // 旧 peerId 自然不在缓存中，不会留下脏条目）
    ws.serializeAttachment(attachment);
    if (!this.peerWsCache) {
      this.rebuildPeerCache();
    } else {
      if (oldId) this.peerWsCache.delete(oldId);
      this.peerWsCache.set(peerId, ws);
    }

    // 重复 join：通知其他设备旧 ID 已离开
    if (oldId) {
      this.broadcast({ type: 'peer-left', data: { id: oldId } });
    }

    // Setup auto-response for ping/pong
    this.state.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));

    // Get all other active peers from their WebSocket attachments
    const activePeers = this.getActivePeers();

    const otherPeers = Array.from(activePeers.entries())
      .filter(([id]) => id !== peerId)
      .map(([id, { attachment: p }]) => ({ id, name: p.name, deviceType: normalizeDeviceType(p.deviceType), browserInfo: p.browserInfo, deviceKey: p.deviceKey }));

    // Send peer their ID, room code, and list of other peers
    ws.send(JSON.stringify({
      type: 'joined',
      peerId,
      roomCode,
      peers: otherPeers,
    }));

    // Notify other peers about new peer
    this.broadcast({
      type: 'peer-joined',
      data: { id: peerId, name: attachment.name, deviceType: attachment.deviceType, browserInfo: attachment.browserInfo, deviceKey: attachment.deviceKey },
    }, peerId);
  }

  /**
   * Handle peer leaving the room（WeakSet 去重：close 与 error 可能都触发）
   */
  private async handleLeave(ws: WebSocket): Promise<void> {
    if (this.leaveNotified.has(ws)) return;
    this.leaveNotified.add(ws);

    const peerId = this.getPeerIdFromWs(ws);
    
    if (peerId) {
      // Notify other peers
      this.broadcast({
        type: 'peer-left',
        data: { id: peerId },
      });
    }

    // Check if any authenticated users remain (excluding the leaving socket)
    const exclude = new Set<WebSocket>([ws]);
    const hasAuthenticated = this.hasAuthenticatedSockets(exclude);

    if (!hasAuthenticated && this.passwordHash) {
      // No authenticated users left, start inactivity countdown
      this.inactivityDeadline = Date.now() + Room.SECURE_ROOM_TTL;
      await this.state.storage.put('inactivityDeadline', this.inactivityDeadline);
    }

    await this.syncAlarm(undefined, exclude);
  }

  /**
   * Rebuild the peerId -> WebSocket cache from hibernation state
   */
  private rebuildPeerCache(): void {
    this.peerWsCache = new Map();
    for (const ws of this.state.getWebSockets()) {
      const attachment = ws.deserializeAttachment() as PeerAttachment | null;
      if (attachment?.id) {
        this.peerWsCache.set(attachment.id, ws);
      }
    }
  }

  /**
   * Get the WebSocket for a peer ID using the cache (lazy rebuild on wake)
   */
  private getPeerWs(peerId: string): WebSocket | undefined {
    if (!this.peerWsCache) this.rebuildPeerCache();
    return this.peerWsCache?.get(peerId);
  }

  /**
   * Forward a peer-to-peer message (signaling, relay, key exchange, or file control) to a target peer
   */
  private forwardToPeer(ws: WebSocket, msg: SignalingMessage): void {
    if (!msg.to) return;

    const fromPeerId = this.getPeerIdFromWs(ws);
    if (!fromPeerId) return;

    // Reject self-addressed identity challenge/response messages
    if (
      (msg.type === 'identity-challenge' || msg.type === 'identity-response') &&
      msg.to === fromPeerId
    ) {
      return;
    }

    this.sendToPeer(msg.to, {
      type: msg.type,
      from: fromPeerId,
      data: msg.data,
    });
  }

  /**
   * Send message to a specific peer by ID (uses the peerId -> ws cache)
   */
  private sendToPeer(targetPeerId: string, message: object): boolean {
    const targetWs = this.getPeerWs(targetPeerId);
    if (!targetWs) return false;

    try {
      targetWs.send(JSON.stringify(message));
      return true;
    } catch (e) {
      console.error(`[Room] Failed to send to ${targetPeerId}:`, e);
      return false;
    }
  }

  /**
   * Broadcast message to all peers except excluded one (uses the cache)
   */
  private broadcast(msg: SignalingMessage, excludePeerId?: string): void {
    const message = JSON.stringify(msg);
    if (!this.peerWsCache) this.rebuildPeerCache();

    for (const [peerId, targetWs] of this.peerWsCache!.entries()) {
      if (peerId === excludePeerId) continue;

      try {
        // Try to send regardless of readyState - let the send fail if connection is bad
        targetWs.send(message);
      } catch (e) {
        // Silently ignore send failures - peer may have disconnected
      }
    }
  }

  /**
   * Generate a random device name
   */
  private generateName(): string {
    const adjectives = ['Swift', 'Bright', 'Cool', 'Fast', 'Sleek', 'Sharp', 'Bold', 'Calm'];
    const nouns = ['Phoenix', 'Dragon', 'Falcon', 'Tiger', 'Eagle', 'Panda', 'Wolf', 'Lion'];
    const adj = adjectives[Math.floor(Math.random() * adjectives.length)];
    const noun = nouns[Math.floor(Math.random() * nouns.length)];
    return `${adj} ${noun}`;
  }

  /**
   * Handle peer name change
   */
  private async handleNameChanged(ws: WebSocket, msg: SignalingMessage): Promise<void> {
    const senderId = (ws.deserializeAttachment() as PeerAttachment | null)?.id;
    if (!senderId) return;

    const nameData = msg.data as { name: string };
    const sanitizedName = this.sanitizeString(nameData.name, Room.MAX_NAME_LENGTH);
    
    // Update peer attachment with new name
    const attachment = ws.deserializeAttachment() as PeerAttachment | null;
    if (attachment) {
      attachment.name = sanitizedName;
      ws.serializeAttachment(attachment);
    }

    // Broadcast name change to all other peers
    this.broadcast({
      type: 'name-changed',
      from: senderId,
      data: { name: sanitizedName }
    }, senderId);
  }

  /**
   * Handle unpair notification in a paired secret room
   */
  private async handleUnpair(ws: WebSocket): Promise<void> {
    const attachment = ws.deserializeAttachment() as PeerAttachment | null;
    if (!attachment?.id || attachment.roomMode !== 'paired') return;

    this.broadcast({
      type: 'unpair',
      from: attachment.id,
      data: {}
    }, attachment.id);
  }

  /**
   * Find an active pairing WebSocket by role (survives hibernation via attachments)
   */
  private findPairingSocket(role: PairRole, excludeWs?: WebSocket): { ws: WebSocket; attachment: PeerAttachment } | null {
    for (const sock of this.state.getWebSockets()) {
      if (sock === excludeWs) continue;
      if (sock.readyState !== WS_READY_STATE.OPEN) continue;
      const att = sock.deserializeAttachment() as PeerAttachment | null;
      if (att?.roomMode === 'pairing' && att.pairRole === role && att.pairExpiresAt) {
        return { ws: sock, attachment: att };
      }
    }
    return null;
  }

  /**
   * Handle short-lived pairing handshake messages.
   * Ephemeral only: never persists plaintext pairing secrets in Durable Object storage.
   * Enforces 5-minute TTL and single-use completion.
   */
  private async handlePairingMessage(ws: WebSocket, msg: SignalingMessage, attachment: PeerAttachment): Promise<void> {
    const now = Date.now();

    if (msg.type === 'pair-init') {
      if (attachment.pairRole !== 'initiator') {
        this.sendErrorFrame(ws, 'FORBIDDEN', 'Only initiator can initialize pairing');
        return;
      }

      // Check if another active, non-expired initiator already holds this 6-digit code
      const existing = this.findPairingSocket('initiator', ws);
      if (existing && existing.attachment.pairExpiresAt && now < existing.attachment.pairExpiresAt && !existing.attachment.pairConsumed) {
        this.sendErrorFrame(ws, 'PAIR_CODE_IN_USE', 'Pairing code is already in use');
        ws.close(4011, 'PAIR_CODE_IN_USE');
        return;
      }

      const initData = (msg.data && typeof msg.data === 'object' ? msg.data : {}) as {
        name?: unknown;
        deviceType?: unknown;
        browserInfo?: unknown;
        deviceKey?: unknown;
        publicKey?: unknown;
      };

      const expiresAt = now + Room.PAIRING_CODE_TTL;
      this.pairingConsumed = false;

      const updated: PeerAttachment = {
        ...attachment,
        name: this.sanitizeString(initData.name, Room.MAX_NAME_LENGTH) || this.generateName(),
        deviceType: normalizeDeviceType(initData.deviceType),
        browserInfo: this.sanitizeString(initData.browserInfo, 100),
        deviceKey: this.sanitizeString(initData.deviceKey, 500),
        publicKey: this.sanitizeString(initData.publicKey, 500),
        pairExpiresAt: expiresAt,
        pairConsumed: false,
      };
      ws.serializeAttachment(updated);
      this.state.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));

      // Schedule expiration alarm (no secrets are written to storage)
      await this.state.storage.setAlarm(expiresAt);

      ws.send(JSON.stringify({
        type: 'pair-ready',
        data: { code: attachment.pairCode || '', expiresAt }
      }));
      return;
    }

    if (msg.type === 'pair-join') {
      if (attachment.pairRole !== 'joiner') {
        this.sendErrorFrame(ws, 'FORBIDDEN', 'Only joiner can join pairing');
        return;
      }

      const initiator = this.findPairingSocket('initiator', ws);
      if (!initiator || this.pairingConsumed || initiator.attachment.pairConsumed) {
        this.sendErrorFrame(ws, 'PAIR_CODE_INVALID', 'Invalid or already used pairing code');
        ws.close(4012, 'PAIR_CODE_INVALID');
        return;
      }

      if (!initiator.attachment.pairExpiresAt || now >= initiator.attachment.pairExpiresAt) {
        this.sendErrorFrame(ws, 'PAIR_CODE_EXPIRED', 'Pairing code expired');
        try {
          this.sendErrorFrame(initiator.ws, 'PAIR_CODE_EXPIRED', 'Pairing code expired');
          initiator.ws.close(4010, 'PAIR_CODE_EXPIRED');
        } catch (e) { /* ignore */ }
        ws.close(4010, 'PAIR_CODE_EXPIRED');
        return;
      }

      // Only one active joiner per code at a time
      const existingJoiner = this.findPairingSocket('joiner', ws);
      if (existingJoiner) {
        this.sendErrorFrame(ws, 'PAIR_CODE_IN_USE', 'Another device is already pairing with this code');
        ws.close(4011, 'PAIR_CODE_IN_USE');
        return;
      }

      const joinData = (msg.data && typeof msg.data === 'object' ? msg.data : {}) as {
        name?: unknown;
        deviceType?: unknown;
        browserInfo?: unknown;
        deviceKey?: unknown;
        publicKey?: unknown;
      };

      const joinerAtt: PeerAttachment = {
        ...attachment,
        name: this.sanitizeString(joinData.name, Room.MAX_NAME_LENGTH) || this.generateName(),
        deviceType: normalizeDeviceType(joinData.deviceType),
        browserInfo: this.sanitizeString(joinData.browserInfo, 100),
        deviceKey: this.sanitizeString(joinData.deviceKey, 500),
        publicKey: this.sanitizeString(joinData.publicKey, 500),
        pairExpiresAt: initiator.attachment.pairExpiresAt,
      };
      ws.serializeAttachment(joinerAtt);

      // Forward pairing request to initiator for confirmation
      try {
        initiator.ws.send(JSON.stringify({
          type: 'pair-request',
          data: {
            name: joinerAtt.name,
            deviceType: joinerAtt.deviceType,
            browserInfo: joinerAtt.browserInfo,
            deviceKey: joinerAtt.deviceKey,
            publicKey: joinerAtt.publicKey,
          }
        }));
      } catch (e) {
        this.sendErrorFrame(ws, 'PAIR_CODE_INVALID', 'Initiator disconnected');
        ws.close(4012, 'PAIR_CODE_INVALID');
      }
      return;
    }

    if (msg.type === 'pair-confirm') {
      if (attachment.pairRole !== 'initiator') {
        this.sendErrorFrame(ws, 'FORBIDDEN', 'Only initiator can confirm pairing');
        return;
      }

      if (this.pairingConsumed || attachment.pairConsumed) {
        this.sendErrorFrame(ws, 'PAIR_CODE_USED', 'Pairing code already used');
        ws.close(4012, 'PAIR_CODE_USED');
        return;
      }

      if (!attachment.pairExpiresAt || now >= attachment.pairExpiresAt) {
        this.sendErrorFrame(ws, 'PAIR_CODE_EXPIRED', 'Pairing code expired');
        ws.close(4010, 'PAIR_CODE_EXPIRED');
        return;
      }

      const joiner = this.findPairingSocket('joiner', ws);
      if (!joiner) {
        this.sendErrorFrame(ws, 'PAIR_PEER_GONE', 'Other device disconnected');
        return;
      }

      const confirmData = (msg.data && typeof msg.data === 'object' ? msg.data : {}) as {
        secret?: unknown;
        encryptedSecret?: unknown;
        iv?: unknown;
      };

      const secret = typeof confirmData.secret === 'string' && /^[a-f0-9]{64}$/i.test(confirmData.secret)
        ? confirmData.secret
        : undefined;
      const encryptedSecret = typeof confirmData.encryptedSecret === 'string' && confirmData.encryptedSecret.length <= 512
        ? confirmData.encryptedSecret
        : undefined;
      const iv = typeof confirmData.iv === 'string' && confirmData.iv.length <= 64
        ? confirmData.iv
        : undefined;

      if (!secret && (!encryptedSecret || !iv)) {
        this.sendErrorFrame(ws, 'INVALID_PAIR_SECRET', 'Invalid pairing secret payload');
        return;
      }

      // Mark single-use BEFORE forwarding so no second handshake can ever succeed
      this.pairingConsumed = true;
      ws.serializeAttachment({ ...attachment, pairConsumed: true });

      // Forward secret + initiator metadata directly to joiner (never persisted to DO storage)
      try {
        joiner.ws.send(JSON.stringify({
          type: 'pair-confirmed',
          data: {
            ...(secret ? { secret } : {}),
            ...(encryptedSecret && iv ? { encryptedSecret, iv } : {}),
            name: attachment.name,
            deviceType: attachment.deviceType,
            browserInfo: attachment.browserInfo,
            deviceKey: attachment.deviceKey,
            publicKey: attachment.publicKey,
          }
        }));
      } catch (e) {
        this.sendErrorFrame(ws, 'PAIR_PEER_GONE', 'Failed to deliver pairing confirmation');
        return;
      }

      ws.send(JSON.stringify({ type: 'pair-complete', data: {} }));

      // Close both ephemeral pairing sockets immediately after handoff
      try { joiner.ws.close(1000, 'Pairing complete'); } catch (e) { /* ignore */ }
      try { ws.close(1000, 'Pairing complete'); } catch (e) { /* ignore */ }
      return;
    }

    if (msg.type === 'pair-reject') {
      if (attachment.pairRole !== 'initiator') return;
      const joiner = this.findPairingSocket('joiner', ws);
      if (joiner) {
        try {
          joiner.ws.send(JSON.stringify({ type: 'pair-rejected', data: {} }));
          joiner.ws.close(4013, 'Pairing rejected');
        } catch (e) { /* ignore */ }
      }
      return;
    }
  }
}
