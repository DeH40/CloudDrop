/**
 * CloudDrop - WebRTC Manager (Optimized v2)
 * Handles peer connections, data channels, and file transfer
 * with enhanced connection reliability and fast P2P-to-relay fallback
 *
 * Key optimizations:
 * - Happy Eyeballs style parallel connection racing
 * - Early ICE candidate type detection for smart fallback
 * - Aggressive timeouts for faster fallback
 * - Connection quality prediction
 */

import { cryptoManager } from './crypto.js';
import { chunkStore } from './chunkStore.js';
import { debugLog } from './logger.js';
import { WEBRTC, P2P_RETRY, RELAY, TRANSFER, ERROR_CODES, MAX_FILE_SIZE } from './config.js';
import { i18n } from './i18n.js';

// Destructure config for convenience
const {
  CHUNK_SIZE,
  BUFFER_HIGH_WATERMARK,
  BUFFER_LOW_THRESHOLD,
  CONNECTION_TIMEOUT,
  FAST_FALLBACK_TIMEOUT,
  SLOW_CONNECTION_THRESHOLD,
  ICE_RESTART_DELAY,
  MAX_ICE_RESTARTS,
  DISCONNECTED_TIMEOUT,
  ICE_SERVERS_CACHE_TTL,
  FALLBACK_ICE_SERVERS,
} = WEBRTC;

const {
  INITIAL_DELAY: P2P_RETRY_INITIAL_DELAY,
  INTERVAL: P2P_RETRY_INTERVAL,
  MAX_ATTEMPTS: P2P_RETRY_MAX_ATTEMPTS,
} = P2P_RETRY;

// Keep text/image messages well under the 256KB server relay limit
// (encrypted payload is base64-encoded again before hitting the wire)
const MAX_TEXT_PAYLOAD = 200 * 1024;

// Cache for ICE servers with health check results
let cachedIceServers = null;
let cachedIceServersTimestamp = 0;
let iceServersFetchPromise = null;

/**
 * Check a single STUN server's health by attempting to gather ICE candidates
 * @param {string} stunUrl - STUN server URL
 * @param {number} timeoutMs - Timeout in milliseconds
 * @returns {Promise<{url: string, latency: number} | null>}
 */
async function checkStunServerHealth(stunUrl, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const startTime = Date.now();
    let resolved = false;

    try {
      const pc = new RTCPeerConnection({ iceServers: [{ urls: stunUrl }] });

      const cleanup = () => {
        if (!resolved) {
          resolved = true;
          pc.close();
        }
      };

      const timeout = setTimeout(() => {
        cleanup();
        resolve(null); // Timeout = unreachable
      }, timeoutMs);

      // Create data channel to trigger ICE gathering
      pc.createDataChannel('stun-test');

      pc.onicecandidate = (e) => {
        if (e.candidate && e.candidate.type === 'srflx') {
          // Server Reflexive candidate = STUN server responded
          clearTimeout(timeout);
          const latency = Date.now() - startTime;
          cleanup();
          resolve({ url: stunUrl, latency });
        }
      };

      pc.onicegatheringstatechange = () => {
        if (pc.iceGatheringState === 'complete' && !resolved) {
          // Gathering complete but no srflx = STUN failed
          clearTimeout(timeout);
          cleanup();
          resolve(null);
        }
      };

      // Start gathering
      pc.createOffer().then(offer => pc.setLocalDescription(offer)).catch(() => {
        clearTimeout(timeout);
        cleanup();
        resolve(null);
      });

    } catch (error) {
      resolve(null);
    }
  });
}

/**
 * Rank ICE servers by performing health checks on STUN servers
 * TURN servers are preserved as-is (they require authentication)
 * @param {Array} iceServers - ICE servers from server
 * @returns {Promise<Array>} - Sorted ICE servers
 */
async function rankIceServers(iceServers) {
  const stunServers = [];
  const turnServers = [];

  // Separate STUN and TURN servers
  for (const server of iceServers) {
    const urls = Array.isArray(server.urls) ? server.urls : [server.urls];
    const isStun = urls.some(url => url.startsWith('stun:'));
    const isTurn = urls.some(url => url.startsWith('turn:') || url.startsWith('turns:'));

    if (isTurn) {
      turnServers.push(server);
    } else if (isStun) {
      stunServers.push(server);
    }
  }

  debugLog(`[WebRTC] Checking ${stunServers.length} STUN servers...`);

  // Check all STUN servers in parallel
  const healthChecks = stunServers.map(async (server) => {
    const url = Array.isArray(server.urls) ? server.urls[0] : server.urls;
    const result = await checkStunServerHealth(url);
    return { server, result };
  });

  const results = await Promise.all(healthChecks);

  // Filter and sort by latency
  const rankedStun = results
    .filter(r => r.result !== null)
    .sort((a, b) => a.result.latency - b.result.latency)
    .map(r => {
      debugLog(`[WebRTC] STUN ${r.result.url} responded in ${r.result.latency}ms`);
      return r.server;
    });

  const failedCount = results.filter(r => r.result === null).length;
  if (failedCount > 0) {
    debugLog(`[WebRTC] ${failedCount} STUN servers unreachable`);
  }

  // TURN servers come first (they're more reliable), then sorted STUN
  const ranked = [...turnServers, ...rankedStun];
  debugLog(`[WebRTC] ICE servers ranked: ${ranked.length} available`);

  return ranked.length > 0 ? ranked : FALLBACK_ICE_SERVERS;
}

/**
 * Fetch ICE servers configuration from the server with health check
 * Results are cached in memory for 5 minutes and in sessionStorage for
 * 15 minutes (avoids the cold-start cost of probing 5 STUN servers with
 * parallel RTCPeerConnections on every page load while staying well within
 * the shortened 1-hour TURN credential TTL).
 * @param {boolean} forceRefresh - Force refresh cache
 */
async function fetchIceServers(forceRefresh = false) {
  const now = Date.now();

  // Return cached if valid
  if (!forceRefresh && cachedIceServers && (now - cachedIceServersTimestamp) < ICE_SERVERS_CACHE_TTL) {
    return cachedIceServers;
  }

  // Try sessionStorage cache (survives reloads within the same session)
  if (!forceRefresh) {
    try {
      const stored = sessionStorage.getItem('clouddrop_ice_servers');
      if (stored) {
        const parsed = JSON.parse(stored);
        if (parsed && Array.isArray(parsed.servers) && (now - parsed.timestamp) < ICE_SERVERS_CACHE_TTL * 3) {
          cachedIceServers = parsed.servers;
          cachedIceServersTimestamp = parsed.timestamp;
          debugLog(`[WebRTC] Reusing ICE servers from sessionStorage (${parsed.servers.length} servers)`);
          return cachedIceServers;
        }
      }
    } catch (e) {
      // Corrupt sessionStorage entry - ignore and refetch
    }
  }

  // Return pending promise if already fetching
  if (iceServersFetchPromise) return iceServersFetchPromise;

  iceServersFetchPromise = (async () => {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 3000);

      const response = await fetch('/api/ice-servers', { signal: controller.signal });
      clearTimeout(timeoutId);

      if (response.ok) {
        const data = await response.json();
        debugLog(`[WebRTC] Fetched ${data.iceServers.length} ICE servers from server`);

        // Rank servers by health check
        const rankedServers = await rankIceServers(data.iceServers);

        // Update cache
        cachedIceServers = rankedServers;
        cachedIceServersTimestamp = Date.now();

        // Persist to sessionStorage so the next page load skips the probing
        try {
          sessionStorage.setItem('clouddrop_ice_servers', JSON.stringify({
            servers: rankedServers,
            timestamp: cachedIceServersTimestamp
          }));
        } catch (e) {
          // Storage full/unavailable - non-fatal
        }

        return cachedIceServers;
      }
    } catch (error) {
      console.warn('[WebRTC] Failed to fetch ICE servers:', error.message);
    } finally {
      iceServersFetchPromise = null;
    }

    // Use fallback if server unreachable
    console.warn('[WebRTC] Using fallback STUN server');
    return FALLBACK_ICE_SERVERS;
  })();

  return iceServersFetchPromise;
}

// Debug helper - expose for console access
if (typeof window !== 'undefined') {
  window.debugStunServers = async () => {
    const servers = await fetchIceServers(true);
    console.table(servers.map(s => ({
      urls: Array.isArray(s.urls) ? s.urls.join(', ') : s.urls,
      hasCredentials: !!s.credential
    })));
    return servers;
  };
}

export class WebRTCManager {
  constructor(signaling, options = {}) {
    this.signaling = signaling;
    this.crypto = options.cryptoManager || cryptoManager;
    this.getPeerDeviceKey = options.getPeerDeviceKey || null;
    this.getRoomCode = options.getRoomCode || null;
    this._roomCode = options.roomCode || null;
    this.connections = new Map(); // peerId -> RTCPeerConnection
    this.dataChannels = new Map(); // peerId -> RTCDataChannel
    this.incomingTransfers = new Map(); // peerId -> transfer state
    this.pendingConnections = new Map(); // peerId -> Promise
    this.pendingCandidates = new Map(); // peerId -> Array<RTCIceCandidate>
    this.iceRestartCounts = new Map(); // peerId -> number
    this.disconnectedTimers = new Map(); // peerId -> timeout id
    this.makingOffer = new Map(); // peerId -> boolean (for perfect negotiation)
    this.ignoreOffer = new Map(); // peerId -> boolean

    this.onFileReceived = null;
    this.onBatchReceived = null; // Called when all files in a multi-file batch have been received
    this.onFileRequest = null; // Called when file request needs user confirmation
    this.onTransferStart = null; // Called when file transfer starts (with fileId)
    this.onProgress = null;
    this.onTextReceived = null;
    this.onConnectionStateChange = null;

    this.relayMode = new Map(); // peerId -> boolean

    // Event-driven waiters (替代 100ms 轮询)
    this.channelWaiters = new Map(); // peerId -> { promise, resolve, reject, timer }
    this.keyWaiters = new Map(); // peerId -> { promise, resolve, reject, timer }
    this.fileEndAckWaiters = new Map(); // fileId -> { resolve, timer }（接收方组装完成确认）
    this.messageQueues = new Map(); // peerId -> Promise chain（P2P 消息顺序保障）
    this.authorizedIncoming = new Map(); // fileId -> { peerId, name, size, mimeType, totalChunks }（用户确认过的接收）
    this._destroyed = false; // 管理器销毁标记（拒绝迟到消息）

    // ICE candidate type tracking for smart fallback
    this.candidateTypes = new Map(); // peerId -> Set<'host'|'srflx'|'relay'>
    this.connectionQuality = new Map(); // peerId -> { p2pPossible: boolean, hasRelay: boolean }

    // Connection attempt tracking for racing
    this.connectionRacing = new Map(); // peerId -> { p2pPromise, resolved, winner }

    // File transfer request tracking
    this.pendingFileRequests = new Map(); // fileId -> { peerId, file, resolve, reject }
    this.FILE_REQUEST_TIMEOUT = TRANSFER.REQUEST_TIMEOUT; // 60 seconds to respond
    this.INCOMING_INACTIVITY_TIMEOUT = TRANSFER.INACTIVITY_TIMEOUT; // 30 seconds without chunks/file-end

    // Active transfer tracking for cancellation support
    this.activeTransfers = new Map(); // fileId -> { peerId, direction: 'send'|'receive', cancelled: boolean, batchId?: string }
    this.activeBatches = new Map(); // batchId -> batch transfer state
    this.onTransferCancelled = null; // Callback when transfer is cancelled by peer
    this.onTransferFailed = null; // Callback when a transfer fails (e.g. incomplete data)
    this.onPeerKeyReady = null; // Callback when peer ECDH key becomes available (SAS 安全码)

    // Pre-fetch ICE servers eagerly
    fetchIceServers();

    // 清理上次会话中断残留的落盘分块（配额防满）
    chunkStore.pruneAll().catch(() => {});

    // Track peers for prewarming
    this.knownPeers = new Set();
    this.prewarmEnabled = true;

    // 中继降级设置
    this.relayFallbackEnabled = true;
    this.relayFallbackTimeout = FAST_FALLBACK_TIMEOUT;

    // 中继发送自适应限速（收到服务端限流告警后递增，每文件传输重置）
    this.relayChunkInterval = null;

    // Background P2P retry tracking
    this.p2pRetryTimers = new Map(); // peerId -> timeout id
    this.p2pRetryAttempts = new Map(); // peerId -> number
  }

  /**
   * Prewarm connection to a peer (background, non-blocking, SILENT)
   * Called when a new peer is discovered to reduce latency for first transfer
   * Uses fast fallback - if P2P doesn't work quickly, switch to relay silently
   */
  prewarmConnection(peerId) {
    if (!this.prewarmEnabled || this.knownPeers.has(peerId)) {
      return;
    }

    this.knownPeers.add(peerId);

    // Delay prewarm slightly to avoid overwhelming on initial peer list
    setTimeout(async () => {
      // Only prewarm if no active connection/attempt exists
      if (!this.connections.has(peerId) && !this.pendingConnections.has(peerId) && !this.relayMode.get(peerId)) {
        debugLog(`[WebRTC] Prewarming connection to ${peerId}`);

        try {
          // Try P2P with fast timeout - if it fails, switch to relay SILENTLY
          // so the first message/file can go out instantly instead of re-racing
          const result = await this._raceP2PWithFallbackSilent(peerId);
          debugLog(`[WebRTC] Prewarm result for ${peerId}: ${result}`);
        } catch (err) {
          // Prewarm failure (e.g. relay fallback disabled) - just log
          // Actual file transfer will make its own decision
          debugLog(`[WebRTC] Prewarm failed for ${peerId}: ${err.message} (will retry on actual transfer)`);
        }
      }
    }, 300 + Math.random() * 300); // Stagger prewarm requests
  }

  /**
   * Enable/disable connection prewarming
   */
  setPrewarmEnabled(enabled) {
    this.prewarmEnabled = enabled;
  }

  /**
   * 设置是否允许中继降级
   * @param {boolean} enabled - 是否启用
   */
  /**
   * 服务端限流告警：主动降速（发送间隔翻倍，上限 320ms）
   * 配合服务端 2MB/s 字节预算，避免持续撞预算→丢弃→重传循环
   */
  onServerRateLimit() {
    const current = this.relayChunkInterval || RELAY.CHUNK_INTERVAL;
    this.relayChunkInterval = Math.min(current * 2, 320);
    debugLog(`[WebRTC] 中继发送降速: ${current}ms -> ${this.relayChunkInterval}ms`);
  }

  setRelayFallbackEnabled(enabled) {
    this.relayFallbackEnabled = enabled;
    debugLog(`[WebRTC] Relay fallback ${enabled ? 'enabled' : 'disabled'}`);
  }

  /**
   * 设置中继降级超时时间
   * @param {number} seconds - 超时秒数
   */
  setRelayFallbackTimeout(seconds) {
    // 更新配置中的快速降级超时
    this.relayFallbackTimeout = seconds * 1000; // 转换为毫秒
    debugLog(`[WebRTC] Relay fallback timeout set to ${seconds}s`);
  }

  /**
   * Determine if we are the "polite" peer (for Perfect Negotiation)
   * We use peerId comparison - the lexicographically smaller ID is polite
   */
  _isPolite(peerId) {
    // If we don't have our own ID yet, be polite by default
    if (!this._myPeerId) return true;
    return this._myPeerId < peerId;
  }

  /**
   * Set our own peer ID (called after joining room)
   */
  setMyPeerId(peerId) {
    this._myPeerId = peerId;
    debugLog(`[WebRTC] My peer ID set to: ${peerId}`);
  }

  /**
   * Set current room code (used for binding ephemeral ECDH key signatures)
   */
  setRoomCode(roomCode) {
    this._roomCode = roomCode || null;
    debugLog(`[WebRTC] Room code set to: ${this._roomCode}`);
  }

  /**
   * Resolve current room code from explicit state or callback
   */
  _getRoomCode() {
    if (this._roomCode) return this._roomCode;
    if (typeof this.getRoomCode === 'function') {
      return this.getRoomCode() || null;
    }
    return null;
  }

  /**
   * Export our ephemeral ECDH public key and sign it with our persistent deviceKey
   * when roomCode and peerId are available.
   */
  async _exportSignedPublicKey() {
    const publicKey = await this.crypto.exportPublicKey();
    const roomCode = this._getRoomCode();
    const myPeerId = this._myPeerId;
    if (!roomCode || !myPeerId) {
      return { publicKey, publicKeySignature: null };
    }
    const publicKeySignature = await this.crypto.signEphemeralPublicKey(
      roomCode,
      myPeerId,
      publicKey
    );
    return { publicKey, publicKeySignature };
  }

  /**
   * Verify incoming ephemeral ECDH public key signature (when peer has a deviceKey)
   * and block silent mid-session key replacement before importing.
   * @returns {Promise<boolean>} true if accepted and imported, false if rejected
   */
  async _verifyAndImportPeerPublicKey(peerId, data, source) {
    if (!data || typeof data.publicKey !== 'string' || !data.publicKey) {
      return false;
    }

    const incomingKey = data.publicKey;
    const existingKey = this.crypto.getPeerPublicKey(peerId);

    // Block silent mid-session key replacement even before touching crypto state
    if (existingKey && existingKey !== incomingKey) {
      console.warn(`[WebRTC] Rejected mid-session ECDH key overwrite from ${peerId} (${source})`);
      return false;
    }

    const peerDeviceKey = typeof this.getPeerDeviceKey === 'function'
      ? this.getPeerDeviceKey(peerId)
      : null;

    if (peerDeviceKey) {
      const roomCode = this._getRoomCode();
      if (!roomCode) {
        console.warn(`[WebRTC] Rejected ECDH key from ${peerId} (${source}): missing roomCode`);
        return false;
      }

      if (typeof data.publicKeySignature !== 'string' || !data.publicKeySignature) {
        console.warn(`[WebRTC] Rejected unsigned ECDH key from ${peerId} (${source})`);
        return false;
      }

      const valid = await this.crypto.verifyEphemeralPublicKey(
        peerDeviceKey,
        roomCode,
        peerId,
        incomingKey,
        data.publicKeySignature
      );
      if (!valid) {
        console.warn(`[WebRTC] Rejected invalid ECDH key signature from ${peerId} (${source})`);
        return false;
      }
    }

    try {
      await this.crypto.importPeerPublicKey(peerId, incomingKey);
    } catch (e) {
      console.warn(`[WebRTC] Failed to import ECDH key from ${peerId} (${source}):`, e);
      return false;
    }

    this._resolveKeyWaiters(peerId);
    if (this.onPeerKeyReady) this.onPeerKeyReady(peerId);
    return true;
  }

  // Create connection to peer with enhanced configuration
  async createConnection(peerId) {
    // Return existing connection if available and not failed
    const existing = this.connections.get(peerId);
    if (existing && existing.connectionState !== 'failed' && existing.connectionState !== 'closed') {
      return existing;
    }

    // Return pending connection promise if one is already in progress
    if (this.pendingConnections.has(peerId)) {
      debugLog(`[WebRTC] Connection to ${peerId} already in progress, waiting...`);
      return this.pendingConnections.get(peerId);
    }

    const connectionPromise = (async () => {
      try {
        const iceServers = await fetchIceServers();

        // Enhanced RTCPeerConnection configuration
        const pc = new RTCPeerConnection({
          iceServers,
          iceTransportPolicy: 'all', // Ensure we gather all candidates (host, srflx, relay)
          bundlePolicy: 'max-bundle',
          rtcpMuxPolicy: 'require'
        });

        this.connections.set(peerId, pc);
        this.makingOffer.set(peerId, false);
        this.ignoreOffer.set(peerId, false);

        // Initialize candidate type tracking
        if (!this.candidateTypes.has(peerId)) {
          this.candidateTypes.set(peerId, new Set());
        }

        // ICE candidate handler with type tracking
        pc.onicecandidate = (e) => {
          if (e.candidate) {
            // Track candidate types for smart fallback decisions
            const candidateType = e.candidate.type; // 'host', 'srflx', 'relay'
            this.candidateTypes.get(peerId)?.add(candidateType);
            debugLog(`[WebRTC] ICE candidate (${candidateType}) for ${peerId}`);

            // Update connection quality prediction
            this._updateConnectionQuality(peerId);

            this.signaling.send({ type: 'ice-candidate', to: peerId, data: e.candidate });
          } else {
            debugLog(`[WebRTC] ICE gathering completed for ${peerId}`);
            this._finalizeConnectionQuality(peerId);
          }
        };

        // ICE candidate error handler
        pc.onicecandidateerror = (e) => {
          console.warn(`[WebRTC] ICE candidate error with ${peerId}:`, e.url, e.errorCode, e.errorText);
        };

        // ICE gathering state
        pc.onicegatheringstatechange = () => {
          debugLog(`[WebRTC] ICE gathering state with ${peerId}: ${pc.iceGatheringState}`);
        };

        // ICE connection state - handle disconnected/failed with restart
        pc.oniceconnectionstatechange = () => {
          debugLog(`[WebRTC] ICE connection state with ${peerId}: ${pc.iceConnectionState}`);
          this._handleIceConnectionStateChange(peerId, pc);
        };

        // Connection state
        pc.onconnectionstatechange = () => {
          debugLog(`[WebRTC] Connection state with ${peerId}: ${pc.connectionState}`);
          this._handleConnectionStateChange(peerId, pc);
        };

        // Negotiation needed - log only, don't auto-handle
        // We manually control signaling via createOffer
        pc.onnegotiationneeded = () => {
          debugLog(`[WebRTC] Negotiation needed with ${peerId} (handled manually)`);
        };

        // Data channel received
        pc.ondatachannel = (e) => {
          debugLog(`[WebRTC] Received data channel from ${peerId}`);
          this.setupDataChannel(peerId, e.channel);
        };

        // Flush pending ICE candidates
        this._flushPendingCandidates(peerId, pc);

        return pc;
      } catch (e) {
        console.error(`[WebRTC] Failed to create connection to ${peerId}:`, e);
        this.pendingConnections.delete(peerId);
        throw e;
      }
    })();

    this.pendingConnections.set(peerId, connectionPromise);
    connectionPromise.finally(() => {
      if (this.connections.has(peerId)) {
        this.pendingConnections.delete(peerId);
      }
    });

    return connectionPromise;
  }

  /**
   * Update connection quality prediction based on gathered candidates
   */
  _updateConnectionQuality(peerId) {
    const types = this.candidateTypes.get(peerId);
    if (!types) return;

    const quality = {
      hasHost: types.has('host'),
      hasSrflx: types.has('srflx'),
      hasPrflx: types.has('prflx'),  // Peer reflexive - important for symmetric NAT
      hasRelay: types.has('relay'),
      // P2P is possible with host, srflx, or prflx candidates
      p2pPossible: types.has('host') || types.has('srflx') || types.has('prflx'),
      // P2P is likely with srflx or prflx (NAT traversal path exists)
      p2pLikely: types.has('srflx') || types.has('prflx'),
    };

    this.connectionQuality.set(peerId, quality);
    debugLog(`[WebRTC] Connection quality for ${peerId}:`, quality);
  }

  /**
   * Finalize connection quality after ICE gathering completes
   */
  _finalizeConnectionQuality(peerId) {
    const types = this.candidateTypes.get(peerId);
    const quality = this.connectionQuality.get(peerId);

    if (!types || types.size === 0) {
      console.warn(`[WebRTC] No ICE candidates gathered for ${peerId} - network issue`);
      this.connectionQuality.set(peerId, { p2pPossible: false, hasRelay: false, networkIssue: true });
    } else if (!quality?.p2pPossible && quality?.hasRelay) {
      debugLog(`[WebRTC] Only relay candidates for ${peerId} - will use relay`);
    }
  }

  /**
   * Check if we should fast-fallback to relay based on ICE candidate analysis
   */
  _shouldFastFallback(peerId) {
    const quality = this.connectionQuality.get(peerId);

    // If we only have relay candidates after gathering, P2P won't work
    if (quality && !quality.p2pPossible && quality.hasRelay) {
      return true;
    }

    // If we have a network issue (no candidates at all), use relay
    if (quality?.networkIssue) {
      return true;
    }

    return false;
  }

  /**
   * Handle ICE connection state changes with fast fallback logic
   */
  _handleIceConnectionStateChange(peerId, pc) {
    // Ignore events from connections retired by internal teardown (background retry)
    if (pc._retired) return;

    const state = pc.iceConnectionState;

    // Clear any disconnected timer
    if (this.disconnectedTimers.has(peerId)) {
      clearTimeout(this.disconnectedTimers.get(peerId));
      this.disconnectedTimers.delete(peerId);
    }

    // Check if this is a background recovery attempt (already in relay mode)
    const isBackgroundRecovery = this.relayMode.get(peerId);

    if (state === 'disconnected') {
      // Wait before treating as failed - may recover
      debugLog(`[WebRTC] ICE disconnected with ${peerId}, waiting for recovery...`);
      const timer = setTimeout(() => {
        if (pc.iceConnectionState === 'disconnected') {
          debugLog(`[WebRTC] ICE still disconnected, fast-switching to relay...`);
          // Silent switch if already in background recovery mode or during silent prewarm race
          const racing = this.connectionRacing.get(peerId);
          const isSilentRace = !!(racing && racing.silent && !racing.resolved);
          this._switchToRelay(peerId, 'P2P连接失败，已切换到中继传输', isBackgroundRecovery || isSilentRace, isSilentRace);
        }
      }, DISCONNECTED_TIMEOUT);
      this.disconnectedTimers.set(peerId, timer);
    } else if (state === 'failed') {
      // Check if we should attempt restart or just fallback to relay
      const restartCount = this.iceRestartCounts.get(peerId) || 0;
      const quality = this.connectionQuality.get(peerId);

      // Attempt ICE restart if P2P is possible (has any non-relay candidates) and we haven't exhausted restarts
      // Use p2pPossible instead of p2pLikely to give host-only connections (LAN) a chance too
      if (quality?.p2pPossible && restartCount < MAX_ICE_RESTARTS) {
        debugLog(`[WebRTC] ICE failed with ${peerId}, attempting restart ${restartCount + 1}/${MAX_ICE_RESTARTS}...`);
        this._attemptIceRestart(peerId, pc);
      } else {
        debugLog(`[WebRTC] ICE failed for ${peerId} (restarts: ${restartCount}/${MAX_ICE_RESTARTS}, p2pPossible: ${quality?.p2pPossible}), switching to relay`);
        // Silent switch if already in background recovery mode or during silent prewarm race
        const racing = this.connectionRacing.get(peerId);
        const isSilentRace = !!(racing && racing.silent && !racing.resolved);
        this._switchToRelay(peerId, 'P2P连接失败，已切换到中继传输', isBackgroundRecovery || isSilentRace, isSilentRace);
      }
    } else if (state === 'connected' || state === 'completed') {
      // Reset restart counter on successful connection
      this.iceRestartCounts.delete(peerId);
      // NOTE: do NOT clear relay mode here - only a fully opened data channel
      // (setupDataChannel.onopen) upgrades the connection back to P2P.
      // Clearing too early can strand the peer with neither P2P nor relay.
      debugLog(`[WebRTC] ICE connected with ${peerId}`);
    }
  }

  /**
   * Switch to relay mode for a peer
   * @param {string} peerId - Peer ID
   * @param {string} message - Message to display (null for silent switch)
   * @param {boolean} silent - If true, don't show notification even on first switch
   */
  _switchToRelay(peerId, message, silent = false, skipP2PRetry = false) {
    const wasAlreadyRelay = this.relayMode.get(peerId);

    if (!wasAlreadyRelay) {
      this.relayMode.set(peerId, true);
      // Always update the badge, but only show toast if not silent
      // Pass null message when silent to update badge without toast
      this._notifyConnectionState(peerId, 'relay', silent ? null : message);
      debugLog(`[WebRTC] Switched to relay mode for ${peerId}`);

      // Resolve any pending connection with relay mode
      const racing = this.connectionRacing.get(peerId);
      if (racing && !racing.resolved) {
        racing.resolved = true;
        racing.winner = 'relay';
      }

      // Start background P2P retry (skip when an in-flight attempt already covers it)
      if (!skipP2PRetry) {
        this._startBackgroundP2PRetry(peerId);
      }

      // Pre-exchange encryption keys (no-op if already done) so the first
      // relay message doesn't wait for the ECDH handshake
      this._prewarmEncryptionKeys(peerId);
    } else {
      // Already in relay mode - just log, no notification
      debugLog(`[WebRTC] Already in relay mode for ${peerId}, skipping notification`);
    }
  }

  /**
   * Start background P2P retry timer
   * Periodically attempts to re-establish P2P connection while in relay mode
   */
  _startBackgroundP2PRetry(peerId) {
    // Clear any existing timer
    this._stopBackgroundP2PRetry(peerId);

    // Reset attempt counter
    this.p2pRetryAttempts.set(peerId, 0);

    // Start first retry after initial delay
    const timerId = setTimeout(() => {
      this._attemptSilentP2PReconnect(peerId);
    }, P2P_RETRY_INITIAL_DELAY);

    this.p2pRetryTimers.set(peerId, timerId);
    debugLog(`[WebRTC] Started background P2P retry for ${peerId}`);
  }

  /**
   * Stop background P2P retry timer
   */
  _stopBackgroundP2PRetry(peerId) {
    const timerId = this.p2pRetryTimers.get(peerId);
    if (timerId) {
      clearTimeout(timerId);
      this.p2pRetryTimers.delete(peerId);
    }
    this.p2pRetryAttempts.delete(peerId);
  }

  /**
   * Attempt silent P2P reconnection in background
   * If successful, switch back to P2P mode
   * If failed, schedule another retry
   */
  async _attemptSilentP2PReconnect(peerId) {
    // Check if still in relay mode (peer might have left or P2P already restored)
    if (!this.relayMode.get(peerId)) {
      debugLog(`[WebRTC] P2P retry cancelled for ${peerId} - no longer in relay mode`);
      this._stopBackgroundP2PRetry(peerId);
      return;
    }

    const attempts = (this.p2pRetryAttempts.get(peerId) || 0) + 1;
    this.p2pRetryAttempts.set(peerId, attempts);

    // Check if exceeded max attempts
    if (attempts > P2P_RETRY_MAX_ATTEMPTS) {
      debugLog(`[WebRTC] P2P retry max attempts (${P2P_RETRY_MAX_ATTEMPTS}) reached for ${peerId}`);
      this._stopBackgroundP2PRetry(peerId);
      return;
    }

    debugLog(`[WebRTC] Attempting silent P2P reconnect for ${peerId} (attempt ${attempts}/${P2P_RETRY_MAX_ATTEMPTS})`);

    try {
      // Close existing connection if any
      const existingPc = this.connections.get(peerId);
      if (existingPc) {
        // Retire the old pc so its async state-change events are ignored
        // (close() fires 'closed' later, which must not wipe relay mode)
        existingPc._retired = true;
        existingPc.close();
        this.connections.delete(peerId);
      }

      const existingDc = this.dataChannels.get(peerId);
      if (existingDc) {
        existingDc.close();
        this.dataChannels.delete(peerId);
      }

      // Clear related state for fresh attempt
      this.pendingCandidates.delete(peerId);
      this.iceRestartCounts.delete(peerId);
      this.candidateTypes.delete(peerId);
      this.connectionQuality.delete(peerId);

      // Attempt P2P connection silently
      await this._attemptP2PConnectionSilent(peerId);

      // If we get here, P2P succeeded!
      debugLog(`[WebRTC] Background P2P reconnect succeeded for ${peerId}`);

      // Switch back to P2P mode
      this.relayMode.delete(peerId);
      this._stopBackgroundP2PRetry(peerId);

      // Notify UI silently (update badge without toast)
      this._notifyConnectionState(peerId, 'connected', null);

    } catch (err) {
      debugLog(`[WebRTC] Background P2P retry failed for ${peerId}: ${err.message}`);

      // Schedule next retry if still in relay mode
      if (this.relayMode.get(peerId)) {
        const timerId = setTimeout(() => {
          this._attemptSilentP2PReconnect(peerId);
        }, P2P_RETRY_INTERVAL);

        this.p2pRetryTimers.set(peerId, timerId);
        debugLog(`[WebRTC] Next P2P retry scheduled in ${P2P_RETRY_INTERVAL / 1000}s`);
      }
    }
  }

  /**
   * Handle connection state changes
   */
  _handleConnectionStateChange(peerId, pc) {
    // Ignore events from connections we retired internally (background retry teardown)
    if (pc._retired) return;

    const state = pc.connectionState;

    if (state === 'failed') {
      // Check if we should try ICE restart or give up
      const restartCount = this.iceRestartCounts.get(peerId) || 0;
      if (restartCount >= MAX_ICE_RESTARTS) {
        debugLog(`[WebRTC] Connection failed after ${restartCount} restarts, closing`);
        // If we're in relay mode, keep relay active - only clean up the dead P2P attempt
        this.closeConnection(peerId, this.relayMode.get(peerId), 'connection_closed');
      }
    } else if (state === 'closed') {
      // Preserve relay mode when the close came from an internal teardown
      this.closeConnection(peerId, this.relayMode.get(peerId), 'connection_closed');
    }
  }

  /**
   * Attempt ICE restart for failed/disconnected connections
   */
  async _attemptIceRestart(peerId, pc) {
    const restartCount = this.iceRestartCounts.get(peerId) || 0;

    if (restartCount >= MAX_ICE_RESTARTS) {
      debugLog(`[WebRTC] Max ICE restarts (${MAX_ICE_RESTARTS}) reached for ${peerId}`);
      return;
    }

    this.iceRestartCounts.set(peerId, restartCount + 1);
    debugLog(`[WebRTC] Attempting ICE restart ${restartCount + 1}/${MAX_ICE_RESTARTS} for ${peerId}`);

    try {
      // Wait a bit before restart
      await new Promise(r => setTimeout(r, ICE_RESTART_DELAY));

      // Create offer with ICE restart
      const offer = await pc.createOffer({ iceRestart: true });
      await pc.setLocalDescription(offer);

      const { publicKey, publicKeySignature } = await this._exportSignedPublicKey();
      const offerData = publicKeySignature
        ? { sdp: offer, publicKey, publicKeySignature, iceRestart: true }
        : { sdp: offer, publicKey, iceRestart: true };
      this.signaling.send({
        type: 'offer',
        to: peerId,
        data: offerData
      });

      debugLog(`[WebRTC] ICE restart offer sent to ${peerId}`);
    } catch (e) {
      console.error(`[WebRTC] ICE restart failed for ${peerId}:`, e);
    }
  }

  /**
   * Flush pending ICE candidates for a peer
   */
  async _flushPendingCandidates(peerId, pc) {
    const pending = this.pendingCandidates.get(peerId);
    if (pending && pending.length > 0) {
      debugLog(`[WebRTC] Flushing ${pending.length} pending ICE candidates for ${peerId}`);
      for (const candidate of pending) {
        try {
          await pc.addIceCandidate(new RTCIceCandidate(candidate));
        } catch (e) {
          console.warn(`[WebRTC] Failed to add buffered candidate: ${e.message}`);
        }
      }
      this.pendingCandidates.delete(peerId);
    }
  }

  // Setup data channel
  setupDataChannel(peerId, channel) {
    channel.binaryType = 'arraybuffer';
    channel.bufferedAmountLowThreshold = BUFFER_LOW_THRESHOLD;
    this.dataChannels.set(peerId, channel);

    channel.onopen = () => {
      debugLog(`[WebRTC] DataChannel opened with ${peerId}`);
      // Wake up any waitForChannel() waiters
      this._resolveChannelWaiters(peerId);
      // Reset relay mode when direct channel opens
      this.relayMode.delete(peerId);
      // Stop any background P2P retry since we're now connected
      this._stopBackgroundP2PRetry(peerId);
      // Notify UI that P2P connection is established (for both sender and receiver)
      this._notifyConnectionState(peerId, 'connected', null);
    };

    channel.onmessage = (e) => {
      // 按 peer 串行处理：chunk 解密/落盘完成后才处理 file-end，防并发竞态
      this._enqueueMessage(peerId, () => this.handleMessage(peerId, e.data));
    };

    channel.onclose = () => {
      debugLog(`[WebRTC] DataChannel closed with ${peerId}`);
      const current = this.dataChannels.get(peerId);
      if (current && current !== channel) {
        // Stale/retired channel closed after a newer channel replaced it
        return;
      }
      this.dataChannels.delete(peerId);
      // Fail active P2P sends/receives and file-end-ack waiters immediately
      // without disturbing relay transfers if the peer is in relay mode
      this.abortPeerTransfers(peerId, 'channel_closed', { mode: 'p2p' });
    };

    channel.onerror = (e) => console.error('[WebRTC] DataChannel error:', e);
  }

  // Create offer
  async createOffer(peerId) {
    // Set flag immediately to prevent race conditions during async setup
    this.makingOffer.set(peerId, true);

    try {
      // Check if we already have a working data channel - skip if so
      if (this.dataChannels.has(peerId)) {
        const dc = this.dataChannels.get(peerId);
        if (dc.readyState === 'open' || dc.readyState === 'connecting') {
          return; // Already have a working channel
        }
      }

      // Notify UI that we're connecting (only if we're actually creating new connection)
      this._notifyConnectionState(peerId, 'connecting', i18n.t('transfer.connection.establishing'));

      const pc = await this.createConnection(peerId);

      const channel = pc.createDataChannel('file-transfer', { ordered: true });
      this.setupDataChannel(peerId, channel);

      const { publicKey, publicKeySignature } = await this._exportSignedPublicKey();

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);

      debugLog(`[WebRTC] Sending offer to ${peerId}`);
      const offerData = publicKeySignature
        ? { sdp: offer, publicKey, publicKeySignature }
        : { sdp: offer, publicKey };
      this.signaling.send({
        type: 'offer',
        to: peerId,
        data: offerData
      });
    } catch (e) {
      console.error(`[WebRTC] Error creating offer for ${peerId}:`, e);
    } finally {
      // Only clear flag if we're done (stable) or failed
      // In perfect negotiation, we might want to keep it true until answer?
      // MDN says: "The makingOffer variable is true while the peer is in the process of generating an offer"
      // So resetting here is correct for generation phase.
      this.makingOffer.set(peerId, false);
    }
  }

  // Handle offer with Perfect Negotiation
  async handleOffer(peerId, data) {
    debugLog(`[WebRTC] Received offer from ${peerId}`);

    // Update badge only (no toast) for incoming offers
    // Toast is only shown when user actively initiates a transfer
    const existingChannel = this.dataChannels.get(peerId);
    const isInRelayMode = this.relayMode.get(peerId);
    if (!existingChannel || existingChannel.readyState !== 'open') {
      if (!isInRelayMode) {
        // Silent update - only badge, no toast
        this._notifyConnectionState(peerId, 'connecting', null);
      }
    }

    const pc = await this.createConnection(peerId);
    const isPolite = this._isPolite(peerId);

    // Perfect Negotiation: check for offer collision
    const offerCollision = this.makingOffer.get(peerId) ||
      (pc.signalingState !== 'stable' && pc.signalingState !== 'have-local-offer');

    this.ignoreOffer.set(peerId, !isPolite && offerCollision);

    if (this.ignoreOffer.get(peerId)) {
      debugLog(`[WebRTC] Ignoring offer from ${peerId} due to collision (impolite peer)`);
      return;
    }

    try {
      if (data?.publicKey) {
        const imported = await this._verifyAndImportPeerPublicKey(peerId, data, 'offer');
        if (!imported) {
          return;
        }
      }

      // If we're in have-local-offer state, we need to rollback first (polite peer)
      if (pc.signalingState === 'have-local-offer') {
        debugLog(`[WebRTC] Rolling back local offer for ${peerId}`);
        await pc.setLocalDescription({ type: 'rollback' });
      }

      await pc.setRemoteDescription(data.sdp);

      // Flush pending candidates after setting remote description
      await this._flushPendingCandidates(peerId, pc);

      const { publicKey, publicKeySignature } = await this._exportSignedPublicKey();
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);

      debugLog(`[WebRTC] Sending answer to ${peerId}`);
      const answerData = publicKeySignature
        ? { sdp: answer, publicKey, publicKeySignature }
        : { sdp: answer, publicKey };
      this.signaling.send({
        type: 'answer',
        to: peerId,
        data: answerData
      });
    } catch (e) {
      console.error(`[WebRTC] Error handling offer from ${peerId}:`, e);
    }
  }

  // Handle answer
  async handleAnswer(peerId, data) {
    debugLog(`[WebRTC] Received answer from ${peerId}`);
    const pc = this.connections.get(peerId);

    if (!pc) {
      console.error(`[WebRTC] No connection found for ${peerId} when receiving answer`);
      return;
    }

    // Check signaling state
    if (pc.signalingState !== 'have-local-offer') {
      console.warn(`[WebRTC] Received answer in wrong state: ${pc.signalingState} (ignoring)`);
      // This is expected if we rolled back an offer (polite peer) but the other peer still answered it.
      // We can safely ignore this answer as we should be using the new negotiation.
      return;
    }

    try {
      if (data?.publicKey) {
        const imported = await this._verifyAndImportPeerPublicKey(peerId, data, 'answer');
        if (!imported) {
          return;
        }
        debugLog(`[WebRTC] Imported public key from ${peerId}`);
      }

      await pc.setRemoteDescription(data.sdp);

      // Flush pending candidates after setting remote description
      await this._flushPendingCandidates(peerId, pc);
    } catch (e) {
      console.error(`[WebRTC] Error handling answer from ${peerId}:`, e);
    }
  }

  // Handle ICE candidate with improved buffering
  async handleIceCandidate(peerId, candidate) {
    const pc = this.connections.get(peerId);

    // Only add if we have a connection with remote description set
    if (pc && pc.remoteDescription && pc.remoteDescription.type) {
      try {
        await pc.addIceCandidate(new RTCIceCandidate(candidate));
        debugLog(`[WebRTC] Added ICE candidate from ${peerId}`);
        return;
      } catch (e) {
        console.warn(`[WebRTC] Error adding ICE candidate: ${e.message}`);
        // Don't buffer on error if remote desc is set - it's a real failure
        return;
      }
    }

    // Buffer candidate only if remote description not yet set
    debugLog(`[WebRTC] Buffering ICE candidate from ${peerId} (no remote desc yet)`);
    if (!this.pendingCandidates.has(peerId)) {
      this.pendingCandidates.set(peerId, []);
    }
    this.pendingCandidates.get(peerId).push(candidate);
  }

  // Send file - automatically uses best available method
  // Now with request/confirmation flow
  async sendFile(peerId, file) {
    // Try to establish connection (may result in P2P or relay)
    await this.ensureConnection(peerId);

    const fileId = crypto.randomUUID();
    const isRelayMode = this.relayMode.get(peerId);

    // Notify about transfer start (for tracking/cancellation)
    if (this.onTransferStart) {
      this.onTransferStart({ peerId, fileId, fileName: file.name, fileSize: file.size, direction: 'send' });
    }

    // Step 1: Send file request and wait for confirmation
    debugLog(`[WebRTC] Requesting file transfer permission from ${peerId}`);
    const accepted = await this._requestFileTransfer(peerId, file, fileId, isRelayMode);

    if (!accepted) {
      throw new Error(ERROR_CODES.FILE_DECLINED);
    }

    // Step 2: Actually transfer the file
    if (isRelayMode) {
      debugLog(`[WebRTC] Sending file to ${peerId} via relay`);
      return this._sendFileDataViaRelay(peerId, file, fileId);
    }

    // Verify we have a working P2P channel
    const dc = this.dataChannels.get(peerId);
    if (!dc || dc.readyState !== 'open') {
      debugLog(`[WebRTC] No P2P channel available, using relay for ${peerId}`);
      this._switchToRelay(peerId, null, true);
      return this._sendFileDataViaRelay(peerId, file, fileId);
    }

    debugLog(`[WebRTC] Sending file to ${peerId} via P2P`);
    return this._sendFileDataViaP2P(peerId, file, fileId, dc);
  }

  /**
   * 批量发送多个文件：只弹一次确认框，确认后逐个传输并上报整体进度
   * @param {string} peerId - Target peer ID
   * @param {File[]} files - Files to send
   */
  async sendFiles(peerId, files) {
    // Try to establish connection (may result in P2P or relay)
    await this.ensureConnection(peerId);

    const batchId = crypto.randomUUID();
    const initialRelayMode = this.relayMode.get(peerId);
    const totalFiles = files.length;
    const totalBytes = files.reduce((sum, f) => sum + (f.size || 0), 0);

    const metas = files.map(file => ({
      fileId: crypto.randomUUID(),
      name: file.name,
      size: file.size,
      mimeType: file.type || 'application/octet-stream',
      totalChunks: Math.ceil(file.size / CHUNK_SIZE),
      transferMode: initialRelayMode ? 'relay' : 'p2p'
    }));

    // Step 1: Send one batch request and wait for a single confirmation
    debugLog(`[WebRTC] Requesting batch transfer permission (${totalFiles} files, ${totalBytes} bytes) from ${peerId}`);
    const accepted = await this._requestFileTransferBatch(peerId, metas, batchId, totalBytes);

    if (!accepted) {
      throw new Error(ERROR_CODES.FILE_DECLINED);
    }

    const batch = {
      batchId,
      peerId,
      direction: 'send',
      totalFiles,
      totalBytes,
      completedBytes: 0,
      completedFiles: 0,
      fileIds: metas.map(m => m.fileId),
      startTime: Date.now(),
      cancelled: false
    };
    this.activeBatches.set(batchId, batch);

    // Step 2: Transfer each file sequentially
    try {
      for (let i = 0; i < files.length; i++) {
        if (batch.cancelled) {
          throw new Error(ERROR_CODES.FILE_CANCELLED);
        }

        const meta = metas[i];
        const batchContext = { batchId, fileIndex: i };

        // Notify about transfer start (for tracking/cancellation)
        if (this.onTransferStart) {
          this.onTransferStart({
            peerId,
            fileId: meta.fileId,
            fileName: meta.name,
            fileSize: meta.size,
            direction: 'send',
            batch: this._buildBatchProgress(batchId, i, 0, meta.size)
          });
        }

        const isRelayMode = this.relayMode.get(peerId);
        if (isRelayMode) {
          debugLog(`[WebRTC] Sending batch file ${i + 1}/${totalFiles} via relay: ${meta.name}`);
          await this._sendFileDataViaRelay(peerId, files[i], meta.fileId, batchContext);
        } else {
          // Verify we have a working P2P channel
          const dc = this.dataChannels.get(peerId);
          if (!dc || dc.readyState !== 'open') {
            debugLog(`[WebRTC] No P2P channel for batch, using relay for ${meta.name}`);
            this._switchToRelay(peerId, null, true);
            await this._sendFileDataViaRelay(peerId, files[i], meta.fileId, batchContext);
          } else {
            debugLog(`[WebRTC] Sending batch file ${i + 1}/${totalFiles} via P2P: ${meta.name}`);
            await this._sendFileDataViaP2P(peerId, files[i], meta.fileId, dc, batchContext);
          }
        }

        if (batch.cancelled) {
          throw new Error(ERROR_CODES.FILE_CANCELLED);
        }

        batch.completedBytes += files[i].size;
        batch.completedFiles += 1;

        if (this.onProgress) {
          const batchProgress = this._buildBatchProgress(batchId, i, 0, 0);
          this.onProgress({
            peerId,
            fileId: meta.fileId,
            fileName: meta.name,
            fileSize: meta.size,
            sent: meta.size,
            total: meta.size,
            percent: 100,
            speed: batchProgress ? batchProgress.speed : 0,
            batch: batchProgress
          });
        }
      }
    } finally {
      this.activeBatches.delete(batchId);
    }
  }

  /**
   * 批量文件请求：一个 file-request 携带全部文件元数据，
   * 接收方单次确认，响应 fileId 使用 batchId
   * @returns {Promise<boolean>} - true if accepted, false if declined
   */
  _requestFileTransferBatch(peerId, metas, batchId = crypto.randomUUID(), totalBytes = null) {
    const computedTotalBytes = totalBytes !== null
      ? totalBytes
      : metas.reduce((sum, m) => sum + (m.size || 0), 0);

    return new Promise((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        this.pendingFileRequests.delete(batchId);
        reject(new Error(ERROR_CODES.FILE_TIMEOUT));
      }, this.FILE_REQUEST_TIMEOUT);

      this.pendingFileRequests.set(batchId, {
        peerId,
        file: metas[0],
        isBatch: true,
        resolve: (accepted) => {
          clearTimeout(timeoutId);
          this.pendingFileRequests.delete(batchId);
          resolve(accepted);
        },
        reject: (error) => {
          clearTimeout(timeoutId);
          this.pendingFileRequests.delete(batchId);
          reject(error);
        }
      });

      // Batch request always goes through signaling
      this.signaling.send({
        type: 'file-request',
        to: peerId,
        data: {
          batchId,
          totalFiles: metas.length,
          totalBytes: computedTotalBytes,
          files: metas
        }
      });
    });
  }

  /**
   * Build cumulative batch progress snapshot for UI reporting
   */
  _buildBatchProgress(batchId, fileIndex, currentFileBytes, currentFileSize) {
    if (!batchId) return null;
    const batch = this.activeBatches.get(batchId);
    if (!batch) return null;

    const boundedCurrent = currentFileSize > 0
      ? Math.min(currentFileBytes, currentFileSize)
      : 0;
    const sentBytes = Math.min(batch.completedBytes + boundedCurrent, batch.totalBytes);
    const elapsed = Math.max((Date.now() - batch.startTime) / 1000, 0.001);
    const percent = batch.totalBytes > 0
      ? Math.min((sentBytes / batch.totalBytes) * 100, 100)
      : Math.min(((batch.completedFiles + (currentFileSize === 0 && currentFileBytes === 0 ? 0 : 1)) / Math.max(batch.totalFiles, 1)) * 100, 100);

    return {
      batchId: batch.batchId,
      fileIndex: (fileIndex ?? 0) + 1,
      totalFiles: batch.totalFiles,
      completedFiles: batch.completedFiles,
      sentBytes,
      totalBytes: batch.totalBytes,
      percent,
      speed: sentBytes / elapsed
    };
  }

  /**
   * Register an accepted multi-file batch on the receiver side
   */
  registerIncomingBatch(peerId, batchId, files, totalBytes = null) {
    const computedTotalBytes = totalBytes !== null
      ? totalBytes
      : files.reduce((sum, f) => sum + (f.size || 0), 0);

    const batch = {
      batchId,
      peerId,
      direction: 'receive',
      totalFiles: files.length,
      totalBytes: computedTotalBytes,
      completedBytes: 0,
      completedFiles: 0,
      fileIds: files.map(f => f.fileId),
      receivedFiles: [],
      startTime: Date.now(),
      cancelled: false
    };
    this.activeBatches.set(batchId, batch);

    for (let i = 0; i < files.length; i++) {
      this.authorizeIncomingTransfer(peerId, files[i].fileId, files[i], {
        batchId,
        fileIndex: i
      });
    }
    return batch;
  }

  /**
   * Request file transfer permission from recipient
   * @returns {Promise<boolean>} - true if accepted, false if declined
   */
  async _requestFileTransfer(peerId, file, fileId, isRelayMode) {
    return new Promise((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        this.pendingFileRequests.delete(fileId);
        reject(new Error(ERROR_CODES.FILE_TIMEOUT));
      }, this.FILE_REQUEST_TIMEOUT);

      this.pendingFileRequests.set(fileId, {
        peerId,
        file,
        resolve: (accepted) => {
          clearTimeout(timeoutId);
          this.pendingFileRequests.delete(fileId);
          resolve(accepted);
        },
        reject: (error) => {
          clearTimeout(timeoutId);
          this.pendingFileRequests.delete(fileId);
          reject(error);
        }
      });

      // Send file request via signaling (always goes through server)
      this.signaling.send({
        type: 'file-request',
        to: peerId,
        data: {
          fileId,
          name: file.name,
          size: file.size,
          mimeType: file.type || 'application/octet-stream', // Add MIME type
          totalChunks: Math.ceil(file.size / CHUNK_SIZE),
          transferMode: isRelayMode ? 'relay' : 'p2p'
        }
      });
    });
  }

  /**
   * Respond to a file request (called by app.js when user accepts/declines)
   * @param {string} peerId - Sender's peer ID
   * @param {string} fileId - File ID
   * @param {boolean} accept - true to accept, false to decline
   */
  respondToFileRequest(peerId, fileId, accept) {
    debugLog(`[WebRTC] Responding to file request ${fileId}: ${accept ? 'accept' : 'decline'}`);

    this.signaling.send({
      type: 'file-response',
      to: peerId,
      data: { fileId, accepted: accept }
    });
  }

  /**
   * 撤回本端所有「等待对方确认」的发送请求（用户在确认阶段主动取消）。
   * 除了 reject 本地 Promise，还必须发 file-cancel 通知对方，
   * 否则对方的「收到文件」确认框会一直挂着，本端请求也要等到
   * FILE_REQUEST_TIMEOUT 才结束。
   * @param {string} [peerId] - 只撤回发往该 peer 的请求；省略则全部撤回
   * @returns {number} 实际撤回的请求数
   */
  cancelPendingFileRequests(peerId) {
    let cancelled = 0;
    // 快照迭代：pending.reject() 内部会 clearTimeout 并从 Map 中删除自身
    for (const [requestId, pending] of Array.from(this.pendingFileRequests.entries())) {
      if (peerId && pending.peerId !== peerId) continue;
      cancelled++;

      // 先通知对方关掉确认框（批量请求时 requestId 即 batchId，与 file-response 一致）
      this.signaling.send({
        type: 'file-cancel',
        to: pending.peerId,
        data: { fileId: requestId, reason: 'user' }
      });

      pending.reject(new Error(ERROR_CODES.FILE_CANCELLED));
    }
    if (cancelled) {
      debugLog(`[WebRTC] Cancelled ${cancelled} pending file request(s)${peerId ? ` to ${peerId}` : ''}`);
    }
    return cancelled;
  }

  /**
   * Handle file response (accept/decline from recipient)
   */
  handleFileResponse(peerId, data) {
    debugLog(`[WebRTC] Received file response from ${peerId}:`, data);
    const pending = this.pendingFileRequests.get(data.fileId);

    if (pending) {
      pending.resolve(data.accepted);
    }
  }

  /**
   * Map an aborted/cancelled transfer state to its Error object
   */
  _getAbortError(transfer) {
    const reason = transfer?.abortReason;
    if (reason === 'peer_disconnected') return new Error(ERROR_CODES.PEER_DISCONNECTED);
    if (reason === 'channel_closed' || reason === 'ws_disconnected' || reason === 'connection_closed') {
      const err = new Error(ERROR_CODES.CONNECTION_CLOSED);
      err.reason = reason;
      return err;
    }
    if (reason === 'timeout') return new Error(ERROR_CODES.TRANSFER_TIMEOUT);
    return new Error(ERROR_CODES.FILE_CANCELLED);
  }

  /**
   * Clear retransmit and inactivity timers on an incoming transfer
   */
  _clearIncomingTransferTimers(transfer) {
    if (!transfer) return;
    if (transfer.retransmitTimer) {
      clearTimeout(transfer.retransmitTimer);
      transfer.retransmitTimer = null;
    }
    if (transfer.inactivityTimer) {
      clearTimeout(transfer.inactivityTimer);
      transfer.inactivityTimer = null;
    }
  }

  /**
   * Clean up an incoming transfer: timers, IndexedDB chunks, and tracking maps
   */
  _cleanupIncomingTransfer(peerId, transfer) {
    if (!transfer) return;
    this._clearIncomingTransferTimers(transfer);
    if (transfer.useIdb && transfer.fileId) {
      chunkStore.deleteFile(transfer.fileId).catch(() => {});
    }
    if (this.incomingTransfers.get(peerId) === transfer) {
      this.incomingTransfers.delete(peerId);
    }
    if (transfer.fileId) {
      this.activeTransfers.delete(transfer.fileId);
      this.authorizedIncoming.delete(transfer.fileId);
    }
  }

  /**
   * Start or reset the inactivity timeout for an incoming transfer before file-end arrives.
   * Prevents silent senders from freezing receivers indefinitely.
   */
  _resetIncomingInactivityTimer(peerId, transfer) {
    if (!transfer || this._destroyed || transfer.fileEndReceived || transfer.finalizing) return;
    if (transfer.inactivityTimer) {
      clearTimeout(transfer.inactivityTimer);
      transfer.inactivityTimer = null;
    }
    const timeoutMs = this.INCOMING_INACTIVITY_TIMEOUT;
    if (!timeoutMs || timeoutMs <= 0) return;

    transfer.inactivityTimer = setTimeout(() => {
      transfer.inactivityTimer = null;
      const current = this.incomingTransfers.get(peerId);
      if (!current || current !== transfer || current.fileEndReceived || current.finalizing) return;

      console.warn(`[WebRTC] Incoming transfer timed out due to inactivity: ${transfer.fileId} from ${peerId}`);
      this._cleanupIncomingTransfer(peerId, transfer);

      if (!this._destroyed && this.onTransferFailed) {
        this.onTransferFailed(peerId, transfer.fileId, transfer.name, 'timeout');
      }
    }, timeoutMs);
  }

  /**
   * Public hook to arm the inactivity timeout as soon as a receiver accepts a file request
   */
  startIncomingInactivityTimer(peerId) {
    const transfer = this.incomingTransfers.get(peerId);
    if (transfer) {
      this._resetIncomingInactivityTimer(peerId, transfer);
    }
  }

  /**
   * Abort all active transfers, incoming transfers, timers, waiters, and partial IndexedDB chunks
   * for a specific peer.
   * @param {string} peerId
   * @param {string} reason - 'peer_disconnected' | 'channel_closed' | 'connection_closed' | 'ws_disconnected'
   * @param {{ notify?: boolean, mode?: 'p2p'|'relay'|null }} [options]
   */
  abortPeerTransfers(peerId, reason = 'peer_disconnected', { notify = true, mode = null } = {}) {
    // 1. Mark matching active transfers as cancelled/aborted and resolve their file-end-ack waiters
    for (const [fileId, transfer] of Array.from(this.activeTransfers.entries())) {
      if (transfer.peerId !== peerId) continue;
      if (mode && transfer.mode && transfer.mode !== mode) continue;

      transfer.cancelled = true;
      transfer.abortReason = reason;
      this._wakeRelayWaiter(transfer);
      this._resolveFileEndAck(fileId, false);
      if (transfer.direction === 'receive') {
        this.activeTransfers.delete(fileId);
      }
    }

    // 2. Resolve any remaining fileEndAckWaiters associated with this peer/mode
    for (const [fileId, waiter] of Array.from(this.fileEndAckWaiters.entries())) {
      if (waiter.peerId !== peerId) continue;
      if (mode && waiter.mode && waiter.mode !== mode) continue;
      this._resolveFileEndAck(fileId, false);
    }

    // 3. Clean up matching incoming transfer (timers, IndexedDB chunks, map entries)
    const incoming = this.incomingTransfers.get(peerId);
    if (incoming) {
      const incomingMode = incoming.mode || (this.relayMode.get(peerId) ? 'relay' : 'p2p');
      if (!mode || incomingMode === mode) {
        const { fileId, name } = incoming;
        this._cleanupIncomingTransfer(peerId, incoming);
        if (notify && !this._destroyed && this.onTransferFailed) {
          this.onTransferFailed(peerId, fileId, name, reason);
        }
      }
    }

    // 4. Reject pending file requests and clear authorized incoming entries for full peer teardown
    if (mode !== 'p2p') {
      const errCode = reason === 'peer_disconnected'
        ? ERROR_CODES.PEER_DISCONNECTED
        : ERROR_CODES.CONNECTION_CLOSED;
      for (const [requestId, pending] of Array.from(this.pendingFileRequests.entries())) {
        if (pending.peerId !== peerId) continue;
        const err = new Error(errCode);
        err.reason = reason;
        try { pending.reject(err); } catch (e) { /* ignore */ }
      }
      for (const [fileId, auth] of Array.from(this.authorizedIncoming.entries())) {
        if (auth.peerId === peerId) {
          this.authorizedIncoming.delete(fileId);
        }
      }
    }
  }

  /**
   * Abort all active relay transfers and pending signaling file requests (e.g., on WebSocket close).
   * Leaves active P2P data-channel transfers unaffected.
   */
  abortRelayTransfers(reason = 'ws_disconnected') {
    const relayPeers = new Set();

    for (const transfer of this.activeTransfers.values()) {
      if (transfer.mode === 'relay') relayPeers.add(transfer.peerId);
    }
    for (const [peerId, transfer] of this.incomingTransfers.entries()) {
      const incomingMode = transfer.mode || (this.relayMode.get(peerId) ? 'relay' : 'p2p');
      if (incomingMode === 'relay') relayPeers.add(peerId);
    }
    for (const waiter of this.fileEndAckWaiters.values()) {
      if (waiter.mode === 'relay' && waiter.peerId) relayPeers.add(waiter.peerId);
    }

    for (const peerId of relayPeers) {
      this.abortPeerTransfers(peerId, reason, { notify: true, mode: 'relay' });
    }

    // Reject all remaining pending file requests (file-request handshake requires WebSocket)
    for (const [requestId, pending] of Array.from(this.pendingFileRequests.entries())) {
      const err = new Error(ERROR_CODES.CONNECTION_CLOSED);
      err.reason = reason;
      try { pending.reject(err); } catch (e) { /* ignore */ }
    }
  }

  /**
   * Abort local state for a batch transfer (both sender and receiver sides)
   * @returns {string|null} active fileId if one was in flight
   */
  _abortBatchLocal(batchId) {
    const batch = this.activeBatches.get(batchId);
    if (!batch) return null;

    batch.cancelled = true;
    let activeFileId = null;

    for (const fid of batch.fileIds) {
      const active = this.activeTransfers.get(fid);
      if (active) {
        active.cancelled = true;
        if (active.abortBufferWait) {
          active.abortBufferWait(new Error(ERROR_CODES.FILE_CANCELLED));
        }
        activeFileId = fid;
      }
      this.authorizedIncoming.delete(fid);
      this._resolveFileEndAck(fid, false);
    }

    const incoming = this.incomingTransfers.get(batch.peerId);
    if (incoming && (incoming.batchId === batchId || batch.fileIds.includes(incoming.fileId))) {
      activeFileId = activeFileId || incoming.fileId;
      if (incoming.retransmitTimer) {
        clearTimeout(incoming.retransmitTimer);
        incoming.retransmitTimer = null;
      }
      if (incoming.useIdb) {
        chunkStore.deleteFile(incoming.fileId).catch(() => {});
      }
      this.incomingTransfers.delete(batch.peerId);
    }

    if (Array.isArray(batch.receivedFiles)) {
      batch.receivedFiles.length = 0;
    }
    this.activeBatches.delete(batchId);
    return activeFileId;
  }

  /**
   * Find an active batch by batchId or contained fileId
   */
  _findActiveBatch(batchId, fileId) {
    if (batchId && this.activeBatches.has(batchId)) {
      return this.activeBatches.get(batchId);
    }
    if (fileId) {
      for (const batch of this.activeBatches.values()) {
        if (batch.fileIds.includes(fileId)) {
          return batch;
        }
      }
    }
    return null;
  }

  /**
   * Cancel an entire batch transfer (stops active file + aborts all remaining queued files)
   */
  cancelBatch(batchId, peerId, reason = 'user') {
    debugLog(`[WebRTC] Cancelling batch ${batchId} with ${peerId}, reason: ${reason}`);
    const activeFileId = this._abortBatchLocal(batchId);
    const cancelFileId = activeFileId || batchId;

    this.signaling.send({
      type: 'file-cancel',
      to: peerId,
      data: { fileId: cancelFileId, batchId, reason }
    });

    const dc = this.dataChannels.get(peerId);
    if (dc && dc.readyState === 'open') {
      try {
        dc.send(JSON.stringify({ type: 'file-cancel', fileId: cancelFileId, batchId, reason }));
      } catch (e) {
        console.warn('[WebRTC] Failed to send batch cancel via data channel:', e);
      }
    }
  }

  /**
   * Cancel an active transfer (either sending or receiving)
   * @param {string} fileId - File ID to cancel
   * @param {string} peerId - Peer ID involved in transfer
   * @param {string} reason - Optional reason for cancellation
   */
  cancelTransfer(fileId, peerId, reason = 'user') {
    const batch = this._findActiveBatch(null, fileId);
    if (batch) {
      this.cancelBatch(batch.batchId, peerId, reason);
      return;
    }

    debugLog(`[WebRTC] Cancelling transfer ${fileId} with ${peerId}, reason: ${reason}`);

    // Mark as cancelled in active transfers
    const transfer = this.activeTransfers.get(fileId);
    if (transfer) {
      transfer.cancelled = true;
      transfer.abortReason = reason;
      this._wakeRelayWaiter(transfer);
      if (transfer.abortBufferWait) {
        transfer.abortBufferWait(new Error(ERROR_CODES.FILE_CANCELLED));
      }
    }

    // Wake up any sender waiting on file-end-ack
    this._resolveFileEndAck(fileId, false);

    // Clean up incoming transfer state (including timers and IndexedDB chunks)
    const incomingTransfer = this.incomingTransfers.get(peerId);
    if (incomingTransfer && incomingTransfer.fileId === fileId) {
      this._cleanupIncomingTransfer(peerId, incomingTransfer);
    }

    // Notify the other peer
    this.signaling.send({
      type: 'file-cancel',
      to: peerId,
      data: { fileId, reason }
    });

    // Also send via data channel if available (faster)
    const dc = this.dataChannels.get(peerId);
    if (dc && dc.readyState === 'open') {
      try {
        dc.send(JSON.stringify({ type: 'file-cancel', fileId, reason }));
      } catch (e) {
        console.warn('[WebRTC] Failed to send cancel via data channel:', e);
      }
    }
  }

  /**
   * Handle incoming file cancel message
   */
  handleFileCancel(peerId, data) {
    debugLog(`[WebRTC] Received file cancel from ${peerId}:`, data);

    const { fileId, batchId, reason } = data;

    // Abort entire batch if this cancel targets an active batch
    const batch = this._findActiveBatch(batchId, fileId);
    if (batch) {
      this._abortBatchLocal(batch.batchId);
    }

    // Mark transfer as cancelled
    const transfer = this.activeTransfers.get(fileId);
    if (transfer) {
      transfer.cancelled = true;
      transfer.abortReason = reason || 'user';
      this._wakeRelayWaiter(transfer);
      if (transfer.abortBufferWait) {
        transfer.abortBufferWait(new Error(ERROR_CODES.FILE_CANCELLED));
      }
    }

    // Wake up any sender waiting on file-end-ack
    this._resolveFileEndAck(fileId, false);

    // Clean up incoming transfer state (including timers and IndexedDB chunks)
    const incomingTransfer = this.incomingTransfers.get(peerId);
    if (incomingTransfer && incomingTransfer.fileId === fileId) {
      this._cleanupIncomingTransfer(peerId, incomingTransfer);
    }
    this.authorizedIncoming.delete(fileId);

    // Also check pending file requests (cancel during confirmation wait)
    const pendingRequest = this.pendingFileRequests.get(fileId) || (batchId && this.pendingFileRequests.get(batchId));
    if (pendingRequest) {
      pendingRequest.reject(new Error(ERROR_CODES.FILE_CANCELLED));
    }

    // Notify via callback
    if (this.onTransferCancelled) {
      this.onTransferCancelled(peerId, fileId, reason);
    }
  }

  /**
   * Wait for RTCDataChannel send buffer to drain to bufferedAmountLowThreshold
   * using event-driven `bufferedamountlow` instead of timer polling.
   * Rejects immediately on transfer cancellation, channel close/error, or teardown.
   * @param {RTCDataChannel} dc
   * @param {string} fileId
   * @returns {Promise<void>}
   */
  _waitForBufferDrain(dc, fileId) {
    const transfer = this.activeTransfers.get(fileId);
    if (!transfer || transfer.cancelled) {
      return Promise.reject(new Error(ERROR_CODES.FILE_CANCELLED));
    }

    if (dc.readyState !== 'open') {
      return Promise.reject(new Error(ERROR_CODES.TRANSFER_FAILED));
    }

    const lowThreshold = typeof dc.bufferedAmountLowThreshold === 'number'
      ? dc.bufferedAmountLowThreshold
      : BUFFER_LOW_THRESHOLD;

    if (dc.bufferedAmount <= lowThreshold) {
      return Promise.resolve();
    }

    return new Promise((resolve, reject) => {
      let settled = false;

      const cleanup = () => {
        dc.removeEventListener('bufferedamountlow', onLow);
        dc.removeEventListener('close', onCloseOrError);
        dc.removeEventListener('error', onCloseOrError);
        const currentTransfer = this.activeTransfers.get(fileId);
        if (currentTransfer && currentTransfer.abortBufferWait === abort) {
          currentTransfer.abortBufferWait = null;
        }
      };

      const finishResolve = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };

      const finishReject = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const onLow = () => finishResolve();
      const onCloseOrError = () => finishReject(new Error(ERROR_CODES.TRANSFER_FAILED));
      const abort = (err = new Error(ERROR_CODES.FILE_CANCELLED)) => finishReject(err);

      transfer.abortBufferWait = abort;

      dc.addEventListener('bufferedamountlow', onLow);
      dc.addEventListener('close', onCloseOrError);
      dc.addEventListener('error', onCloseOrError);

      // Post-registration re-checks to prevent lost wakeups if state changed
      // between the initial check and listener attachment.
      if (dc.readyState !== 'open') {
        finishReject(new Error(ERROR_CODES.TRANSFER_FAILED));
        return;
      }
      const latestTransfer = this.activeTransfers.get(fileId);
      if (!latestTransfer || latestTransfer.cancelled) {
        finishReject(new Error(ERROR_CODES.FILE_CANCELLED));
        return;
      }
      if (dc.bufferedAmount <= lowThreshold) {
        finishResolve();
      }
    });
  }

  /**
   * Send file data via P2P (after confirmation)
   */
  async _sendFileDataViaP2P(peerId, file, fileId, dc, batchContext = null) {
    // Register active transfer
    this.activeTransfers.set(fileId, {
      peerId,
      direction: 'send',
      mode: 'p2p',
      cancelled: false,
      abortReason: null,
      batchId: batchContext?.batchId || null,
      abortBufferWait: null
    });

    const totalChunks = Math.ceil(file.size / CHUNK_SIZE);

    let offset = 0, chunkIndex = 0, startTime = Date.now();

    try {
      if (!dc || dc.readyState !== 'open') {
        const err = new Error(ERROR_CODES.CONNECTION_CLOSED);
        err.reason = 'channel_closed';
        throw err;
      }

      dc.send(JSON.stringify({
        type: 'file-start',
        fileId,
        name: file.name,
        size: file.size,
        mimeType: file.type || 'application/octet-stream', // Add MIME type
        totalChunks
      }));

      while (offset < file.size) {
        // Check if transfer was cancelled or aborted
        const transfer = this.activeTransfers.get(fileId);
        if (!transfer || transfer.cancelled) {
          debugLog(`[WebRTC] Transfer ${fileId} was cancelled/aborted`);
          throw this._getAbortError(transfer);
        }
        if (dc.readyState !== 'open') {
          const err = new Error(ERROR_CODES.CONNECTION_CLOSED);
          err.reason = 'channel_closed';
          throw err;
        }

        const chunk = file.slice(offset, offset + CHUNK_SIZE);
        const buffer = await chunk.arrayBuffer();
        // AAD 绑定分块元数据，防换序/替换
        const aad = `${fileId}:${chunkIndex}:${totalChunks}`;
        const encrypted = await cryptoManager.encryptChunk(peerId, buffer, aad);

        while (dc.bufferedAmount > BUFFER_HIGH_WATERMARK) {
          await this._waitForBufferDrain(dc, fileId);
        }

        // Re-check channel state after async encryption / backpressure wait
        const tAfter = this.activeTransfers.get(fileId);
        if (!tAfter || tAfter.cancelled) {
          throw this._getAbortError(tAfter);
        }
        if (dc.readyState !== 'open') {
          const err = new Error(ERROR_CODES.CONNECTION_CLOSED);
          err.reason = 'channel_closed';
          throw err;
        }

        dc.send(encrypted);
        offset += CHUNK_SIZE;
        chunkIndex++;

        if (this.onProgress) {
          const elapsed = Math.max((Date.now() - startTime) / 1000, 0.001);
          const sent = Math.min(offset, file.size);
          const batchProgress = batchContext
            ? this._buildBatchProgress(batchContext.batchId, batchContext.fileIndex, sent, file.size)
            : null;
          this.onProgress({
            peerId, fileId, fileName: file.name, fileSize: file.size,
            sent, total: file.size,
            percent: file.size > 0 ? Math.min((sent / file.size) * 100, 100) : 100,
            speed: batchProgress ? batchProgress.speed : (sent / elapsed),
            batch: batchProgress
          });
        }
      }

      const tEnd = this.activeTransfers.get(fileId);
      if (!tEnd || tEnd.cancelled) {
        throw this._getAbortError(tEnd);
      }
      if (dc.readyState !== 'open') {
        const err = new Error(ERROR_CODES.CONNECTION_CLOSED);
        err.reason = 'channel_closed';
        throw err;
      }

      dc.send(JSON.stringify({ type: 'file-end', fileId }));

      // 等待接收方确认组装完成（批量发送顺序保障；超时随文件大小伸缩）
      const ok = await this._waitForFileEndAck(fileId, file.size, 60000, { peerId, mode: 'p2p' });
      if (!ok) {
        const tAck = this.activeTransfers.get(fileId);
        if (tAck && tAck.cancelled) throw this._getAbortError(tAck);
        if (dc.readyState !== 'open') {
          const err = new Error(ERROR_CODES.CONNECTION_CLOSED);
          err.reason = 'channel_closed';
          throw err;
        }
        throw new Error(ERROR_CODES.TRANSFER_FAILED);
      }
    } finally {
      this.activeTransfers.delete(fileId);
    }
  }

  /**
   * Send file data via relay with reliability (after confirmation)
   * Features: flow control, ACK, retransmission, timeout handling
   */
  async _sendFileDataViaRelay(peerId, file, fileId, batchContext = null) {
    // 每个文件重置自适应限速状态
    this.relayChunkInterval = null;

    // Register active transfer with enhanced state
    const transferState = {
      peerId,
      direction: 'send',
      mode: 'relay',
      cancelled: false,
      abortReason: null,
      batchId: batchContext?.batchId || null,
      ackedChunks: new Set(),      // Chunks that have been acknowledged
      pendingChunks: new Map(),    // Chunks waiting for ACK: index -> {base64, retries, sentAt}
      lastAckTime: Date.now(),     // Last ACK received time
      wakeWaiter: null,            // Event-driven flow-control waiter callback
    };
    this.activeTransfers.set(fileId, transferState);

    // Ensure we have encryption key before sending
    if (!cryptoManager.hasSharedSecret(peerId)) {
      debugLog(`[WebRTC] No shared key for ${peerId}, exchanging keys via signaling...`);
      await this._exchangeKeysViaSignaling(peerId);
    }

    const totalChunks = Math.ceil(file.size / CHUNK_SIZE);

    // Send file-start with total chunks for integrity check
    this.signaling.send({
      type: 'relay-data',
      to: peerId,
      data: {
        type: 'file-start',
        fileId,
        name: file.name,
        size: file.size,
        mimeType: file.type || 'application/octet-stream',
        totalChunks
      }
    });

    let offset = 0, chunkIndex = 0, startTime = Date.now();

    try {
      while (offset < file.size) {
        // Check if transfer was cancelled
        const transfer = this.activeTransfers.get(fileId);
        if (!transfer || transfer.cancelled) {
          debugLog(`[WebRTC] Relay transfer ${fileId} was cancelled/aborted`);
          throw this._getAbortError(transfer);
        }

        // Flow control: wait if too many unacknowledged chunks
        while (transfer.pendingChunks.size >= RELAY.WINDOW_SIZE) {
          if (transfer.cancelled) {
            throw this._getAbortError(transfer);
          }

          const now = Date.now();
          const oldestPending = this._getOldestPendingChunk(transfer);
          let waitMs = RELAY.ACK_TIMEOUT;

          if (oldestPending) {
            const ackElapsed = now - transfer.lastAckTime;
            const chunkElapsed = now - oldestPending.sentAt;
            if (ackElapsed >= RELAY.ACK_TIMEOUT && chunkElapsed >= RELAY.ACK_TIMEOUT) {
              const { index, base64, retries } = oldestPending;
              if (retries >= RELAY.MAX_CHUNK_RETRIES) {
                console.error(`[WebRTC] Chunk ${index} failed after ${retries} retries`);
                throw new Error(ERROR_CODES.TRANSFER_FAILED);
              }
              debugLog(`[WebRTC] Retransmitting chunk ${index}, retry ${retries + 1}`);
              this._sendChunk(peerId, fileId, index, base64, retries + 1);
              const pendingEntry = transfer.pendingChunks.get(index);
              if (pendingEntry) {
                pendingEntry.retries = retries + 1;
                pendingEntry.sentAt = Date.now();
              }
              continue;
            }
            waitMs = Math.max(
              RELAY.ACK_TIMEOUT - ackElapsed,
              RELAY.ACK_TIMEOUT - chunkElapsed,
              1
            );
          }

          await this._waitForRelayWindow(transfer, waitMs);

          // Check cancellation immediately after waking
          if (transfer.cancelled) {
            throw this._getAbortError(transfer);
          }
        }

        // Check transfer timeout (no progress)
        if (Date.now() - transfer.lastAckTime > RELAY.TRANSFER_TIMEOUT && chunkIndex > 0) {
          throw new Error(ERROR_CODES.FILE_TIMEOUT);
        }

        const chunk = file.slice(offset, offset + CHUNK_SIZE);
        const buffer = await chunk.arrayBuffer();
        // AAD 绑定分块元数据，防换序/替换
        const aad = `${fileId}:${chunkIndex}:${totalChunks}`;
        const encrypted = await cryptoManager.encryptChunk(peerId, buffer, aad);

        const base64Data = cryptoManager.arrayBufferToBase64(encrypted);

        // Track pending chunk
        transfer.pendingChunks.set(chunkIndex, {
          base64: base64Data,
          retries: 0,
          sentAt: Date.now()
        });

        this._sendChunk(peerId, fileId, chunkIndex, base64Data, 0);

        offset += CHUNK_SIZE;
        chunkIndex++;

        if (this.onProgress) {
          const elapsed = Math.max((Date.now() - startTime) / 1000, 0.001);
          const sent = Math.min(offset, file.size);
          const batchProgress = batchContext
            ? this._buildBatchProgress(batchContext.batchId, batchContext.fileIndex, sent, file.size)
            : null;
          this.onProgress({
            peerId, fileId, fileName: file.name, fileSize: file.size,
            sent, total: file.size,
            percent: file.size > 0 ? Math.min((sent / file.size) * 100, 100) : 100,
            speed: batchProgress ? batchProgress.speed : (sent / elapsed),
            batch: batchProgress
          });
        }

        // 自适应限速：默认与 2MB/s 预算匹配，收到告警后翻倍
        await new Promise(r => setTimeout(r, this.relayChunkInterval || RELAY.CHUNK_INTERVAL));
      }

      if (transferState.cancelled) {
        throw this._getAbortError(transferState);
      }

      // Send file-end immediately after the final chunk; receiver serializes
      // relay-data per peer and triggers retransmit-request if any chunk is missing
      this.signaling.send({
        type: 'relay-data',
        to: peerId,
        data: { type: 'file-end', fileId, totalChunks }
      });

      debugLog(`[WebRTC] Relay transfer complete: ${totalChunks} chunks sent`);

      // 等待接收方确认组装完成（批量发送顺序保障；超时随文件大小伸缩）
      const ok = await this._waitForFileEndAck(fileId, file.size, 60000, { peerId, mode: 'relay' });
      if (!ok) {
        if (transferState.cancelled) throw this._getAbortError(transferState);
        throw new Error(ERROR_CODES.TRANSFER_FAILED);
      }
    } finally {
      this._wakeRelayWaiter(transferState);
      if (transferState.cancelled) {
        this.activeTransfers.delete(fileId);
      } else {
        // Keep transfer state for a grace period so the receiver can request
        // retransmission of chunks that were dropped in transit
        const graceTimer = setTimeout(() => {
          this.activeTransfers.delete(fileId);
        }, RELAY.RETRANSMIT_GRACE);
        if (typeof graceTimer === 'object' && typeof graceTimer.unref === 'function') {
          graceTimer.unref();
        }
      }
    }
  }

  /**
   * Send a single chunk via relay
   */
  _sendChunk(peerId, fileId, index, base64Data, retryCount) {
    this.signaling.send({
      type: 'relay-data',
      to: peerId,
      data: {
        type: 'chunk',
        fileId,
        index,
        data: base64Data,
        retry: retryCount > 0
      }
    });
  }

  /**
   * Get the oldest pending chunk for retransmission
   */
  _getOldestPendingChunk(transfer) {
    let oldest = null;
    let oldestTime = Infinity;
    for (const [index, info] of transfer.pendingChunks) {
      if (info.sentAt < oldestTime) {
        oldestTime = info.sentAt;
        oldest = { index, ...info };
      }
    }
    return oldest;
  }

  /**
   * Wake an active relay flow-control waiter immediately (on ACK, cancel, or teardown)
   */
  _wakeRelayWaiter(transfer) {
    if (transfer && transfer.wakeWaiter) {
      const wake = transfer.wakeWaiter;
      transfer.wakeWaiter = null;
      wake();
    }
  }

  /**
   * Event-driven wait for relay sliding window space, cancellation, or retry timeout
   */
  _waitForRelayWindow(transfer, timeoutMs) {
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (transfer.wakeWaiter === done) {
          transfer.wakeWaiter = null;
        }
        resolve();
      };
      const timer = setTimeout(done, Math.max(0, timeoutMs));
      transfer.wakeWaiter = done;
    });
  }

  /**
   * Handle ACK from receiver
   */
  handleRelayAck(peerId, data) {
    const { fileId, acks } = data;
    const transfer = this.activeTransfers.get(fileId);
    if (!transfer || transfer.direction !== 'send') return;

    // Process acknowledged chunks
    for (const index of acks) {
      transfer.ackedChunks.add(index);
      transfer.pendingChunks.delete(index);
    }
    transfer.lastAckTime = Date.now();
    this._wakeRelayWaiter(transfer);

    debugLog(`[WebRTC] Received ACK for chunks: ${acks.join(',')}, pending: ${transfer.pendingChunks.size}`);
  }

  /**
   * 按 peer 串行化 P2P 消息处理
   */
  _enqueueMessage(peerId, task) {
    const prev = this.messageQueues.get(peerId) || Promise.resolve();
    const next = prev.then(task).catch((err) => {
      debugLog(`[WebRTC] 消息处理失败 (${peerId}):`, err);
    });
    this.messageQueues.set(peerId, next);
  }

  /**
   * 等待接收方对 file-end 的确认（组装完成/失败）
   * 超时视为失败（不误报成功），避免把“接收方失联”报告为发送成功
   */
  _waitForFileEndAck(fileId, fileSize = 0, timeout = 60000, { peerId = null, mode = null } = {}) {
    // 超时随文件大小伸缩：接收端组装大文件（IDB 读回 + Blob 构造）耗时更长
    const scaledTimeout = Math.max(timeout, Math.ceil(fileSize / (5 * 1024 * 1024)) * 1000 + 15000);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.fileEndAckWaiters.delete(fileId);
        console.warn(`[WebRTC] file-end-ack 超时: ${fileId}`);
        resolve(false);
      }, scaledTimeout);
      this.fileEndAckWaiters.set(fileId, { resolve, timer, peerId, mode });
    });
  }

  /**
   * 接收方 file-end-ack 到达：唤醒发送方等待者
   */
  _resolveFileEndAck(fileId, ok) {
    const waiter = this.fileEndAckWaiters.get(fileId);
    if (waiter) {
      clearTimeout(waiter.timer);
      this.fileEndAckWaiters.delete(fileId);
      waiter.resolve(ok !== false);
    }
  }

  /**
   * 登记用户确认过的接收（单文件或批量每个文件都要登记）
   */
  authorizeIncomingTransfer(peerId, fileId, meta, batchMeta = null) {
    this.authorizedIncoming.set(fileId, {
      peerId,
      name: meta.name,
      size: meta.size,
      mimeType: meta.mimeType || 'application/octet-stream',
      totalChunks: meta.totalChunks,
      batchId: batchMeta?.batchId || null,
      fileIndex: batchMeta?.fileIndex ?? null
    });
    // 防无界增长：只保留最近 500 个授权
    while (this.authorizedIncoming.size > 500) {
      this.authorizedIncoming.delete(this.authorizedIncoming.keys().next().value);
    }
  }

  /**
   * Complete a received file (single-file or part of a multi-file batch)
   */
  _completeIncomingFile(peerId, transfer, blob) {
    const batch = transfer.batchId ? this.activeBatches.get(transfer.batchId) : null;
    if (batch) {
      batch.completedBytes += transfer.size;
      batch.completedFiles += 1;
      batch.receivedFiles.push({
        fileId: transfer.fileId,
        name: transfer.name,
        size: blob.size,
        mimeType: transfer.mimeType || 'application/octet-stream',
        blob
      });

      const batchProgress = this._buildBatchProgress(batch.batchId, transfer.fileIndex, 0, 0);
      if (this.onProgress && batchProgress) {
        this.onProgress({
          peerId,
          fileId: transfer.fileId,
          fileName: transfer.name,
          fileSize: transfer.size,
          sent: transfer.size,
          total: transfer.size,
          percent: 100,
          speed: batchProgress.speed,
          batch: batchProgress
        });
      }

      const batchMeta = {
        batchId: batch.batchId,
        fileIndex: (transfer.fileIndex ?? 0) + 1,
        completedFiles: batch.completedFiles,
        totalFiles: batch.totalFiles,
        totalBytes: batch.totalBytes
      };
      if (this.onFileReceived) this.onFileReceived(peerId, transfer.name, blob, batchMeta);

      if (batch.completedFiles >= batch.totalFiles) {
        const payload = {
          batchId: batch.batchId,
          files: batch.receivedFiles,
          totalFiles: batch.totalFiles,
          totalBytes: batch.totalBytes,
          mode: this.relayMode.get(peerId) ? 'relay' : 'p2p'
        };
        this.activeBatches.delete(batch.batchId);
        if (this.onBatchReceived) this.onBatchReceived(peerId, payload);
      }
      return;
    }

    if (this.onFileReceived) this.onFileReceived(peerId, transfer.name, blob);
  }

  /**
   * file-start 与授权记录逐字段匹配 + 大小/分块数一致性校验
   * （totalChunks 必须等于 ceil(size / CHUNK_SIZE)，防伪造计数 DoS）
   */
  _matchAuthorizedMeta(authorized, msg) {
    const { size, totalChunks } = msg;
    if (!Number.isInteger(size) || size < 0 || size > MAX_FILE_SIZE) return false;
    if (!Number.isInteger(totalChunks) || totalChunks < 0) return false;
    if (totalChunks > Math.ceil(MAX_FILE_SIZE / CHUNK_SIZE) + 1) return false;

    // 空文件：size=0 且 totalChunks=0（发送端 ceil(0/CHUNK_SIZE)=0）
    if (size === 0 && totalChunks !== 0) return false;
    if (size > 0 && totalChunks < 1) return false;

    // 与用户确认时展示的字段完全一致
    if (authorized.size !== size) return false;
    if (authorized.totalChunks !== totalChunks) return false;
    if (authorized.name !== msg.name) return false;
    if (String(authorized.mimeType || '') !== String(msg.mimeType || '')) return false;

    // 分块数必须与大小自洽
    if (totalChunks !== Math.ceil(size / CHUNK_SIZE)) return false;

    return true;
  }

  /** 分块是否已收齐 */
  _relayTransferComplete(transfer) {
    const expectedCount = transfer.expectedCount || transfer.totalChunks;
    const receivedCount = transfer.receivedIndices ? transfer.receivedIndices.size : 0;
    return receivedCount >= expectedCount && transfer.received >= transfer.size;
  }

  /**
   * 非阻塞缺块补发：发 retransmit-request 后立即返回（队列空闲，
   * chunk 可以正常进队列）；补满后由 chunk 分支调用 _finalizeRelayTransfer。
   * 轮次耗尽仍缺块则失败（绝不交付损坏文件）。
   */
  _scheduleRetransmit(peerId, transfer) {
    const round = (transfer.retransmitRound || 0) + 1;
    transfer.retransmitRound = round;

    const expectedCount = transfer.expectedCount || transfer.totalChunks;
    const missing = [];
    for (let i = 0; i < expectedCount; i++) {
      if (!transfer.receivedIndices || !transfer.receivedIndices.has(i)) {
        missing.push(i);
      }
    }

    if (missing.length === 0) {
      this._finalizeRelayTransfer(peerId, transfer);
      return;
    }

    debugLog(`[WebRTC] 补发请求 第${round}轮: ${missing.length} 个缺块 (${transfer.fileId})`);
    // 分批发送，单条消息远低于服务端 256KB 上限
    const BATCH = 2000;
    for (let i = 0; i < missing.length; i += BATCH) {
      this.signaling.send({
        type: 'relay-data',
        to: peerId,
        data: { type: 'retransmit-request', fileId: transfer.fileId, missing: missing.slice(i, i + BATCH) }
      });
    }

    if (transfer.retransmitTimer) clearTimeout(transfer.retransmitTimer);
    transfer.retransmitTimer = setTimeout(() => {
      const t = this.incomingTransfers.get(peerId);
      if (!t || t.fileId !== transfer.fileId || !t.fileEndReceived || t.finalizing) return;

      if (this._relayTransferComplete(t)) {
        this._finalizeRelayTransfer(peerId, t);
      } else if (round >= RELAY.RETRANSMIT_ROUNDS) {
        this._failRelayTransfer(peerId, t);
      } else {
        this._scheduleRetransmit(peerId, t);
      }
    }, RELAY.RETRANSMIT_WAIT);
  }

  /**
   * 完成中转传输组装（校验通过才交付）
   */
  async _finalizeRelayTransfer(peerId, transfer) {
    if (transfer.finalizing) return;
    transfer.finalizing = true;
    this._clearIncomingTransferTimers(transfer);

    const expectedCount = transfer.expectedCount || transfer.totalChunks;
    const receivedCount = transfer.receivedIndices ? transfer.receivedIndices.size : 0;

    // 双重校验，绝不交付不完整文件
    if (receivedCount !== expectedCount || transfer.received !== transfer.size) {
      transfer.finalizing = false;
      this._failRelayTransfer(peerId, transfer);
      return;
    }

    let blob;
    if (transfer.useIdb) {
      const stored = await chunkStore.getAllChunks(transfer.fileId);
      if (stored.length !== expectedCount) {
        transfer.finalizing = false;
        this._failRelayTransfer(peerId, transfer);
        return;
      }
      blob = new Blob(stored, { type: transfer.mimeType || 'application/octet-stream' });
      chunkStore.deleteFile(transfer.fileId).catch(() => {});
    } else {
      const orderedChunks = [];
      for (let i = 0; i < expectedCount; i++) {
        orderedChunks.push(transfer.chunks[i]);
      }
      blob = new Blob(orderedChunks, { type: transfer.mimeType || 'application/octet-stream' });
    }

    debugLog(`[WebRTC] Transfer complete: ${receivedCount}/${expectedCount} chunks, size: ${blob.size}`);

    // 告知发送方组装完成（批量顺序保障）
    this.signaling.send({
      type: 'relay-data',
      to: peerId,
      data: { type: 'file-end-ack', fileId: transfer.fileId, ok: true }
    });

    this.authorizedIncoming.delete(transfer.fileId);
    this.incomingTransfers.delete(peerId);
    this.activeTransfers.delete(transfer.fileId);
    this._completeIncomingFile(peerId, transfer, blob);
  }

  /**
   * 中转传输失败：清计时器、落盘、告知发送方、通知 UI，绝不交付
   */
  _failRelayTransfer(peerId, transfer) {
    this._clearIncomingTransferTimers(transfer);
    console.error(`[WebRTC] Transfer incomplete: expected ${transfer.expectedCount || transfer.totalChunks} chunks (${transfer.size} bytes), got ${transfer.receivedIndices?.size || 0} chunks (${transfer.received} bytes) - discarding`);
    if (transfer.useIdb) chunkStore.deleteFile(transfer.fileId).catch(() => {});
    this.signaling.send({
      type: 'relay-data',
      to: peerId,
      data: { type: 'file-end-ack', fileId: transfer.fileId, ok: false }
    });
    this.authorizedIncoming.delete(transfer.fileId);
    if (transfer.batchId) {
      this._abortBatchLocal(transfer.batchId);
    }
    if (this.onTransferFailed) {
      this.onTransferFailed(peerId, transfer.fileId, transfer.name, 'incomplete');
    }
    this.incomingTransfers.delete(peerId);
    this.activeTransfers.delete(transfer.fileId);
  }

  /**
   * Send chunk acknowledgment to sender
   */
  _sendChunkAck(peerId, fileId, acks) {
    this.signaling.send({
      type: 'relay-data',
      to: peerId,
      data: {
        type: 'ack',
        fileId,
        acks
      }
    });
  }

  /**
   * 初始化接收存储：IndexedDB 可用则分块落盘（大文件不占内存），
   * 否则回退到内存数组
   */
  async _initTransferStorage(transfer, fileId, totalChunks) {
    transfer.useIdb = await chunkStore.isAvailable();
    transfer.chunkCount = 0;
    if (transfer.useIdb) {
      transfer.chunks = null; // 不再驻留内存
      debugLog(`[WebRTC] 分块落盘已启用（IndexedDB）：${fileId}`);
    } else {
      transfer.chunks = [];
    }
  }

  // Handle incoming message
  async handleMessage(peerId, data) {
    if (this._destroyed) return;
    if (typeof data === 'string') {
      let msg;
      try {
        msg = JSON.parse(data);
      } catch (e) {
        console.warn('[WebRTC] Failed to parse incoming message JSON:', e);
        return;
      }
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'file-start') {
        // 授权校验：只接受用户确认过的传输（防未确认推送/DoS），
        // 并逐字段匹配用户确认的元数据（一次性授权，开始后消费）
        const authorized = this.authorizedIncoming.get(msg.fileId);
        if (!authorized || authorized.peerId !== peerId) {
          debugLog(`[WebRTC] 未授权的 P2P file-start 已拒绝: ${msg.fileId}`);
          return;
        }
        if (!this._matchAuthorizedMeta(authorized, msg)) {
          console.warn(`[WebRTC] file-start 与授权元数据不一致已拒绝: ${msg.fileId}`);
          return;
        }
        this.authorizedIncoming.delete(msg.fileId);

        // Check if we have a pre-confirmed transfer (from file-request flow)
        const existingTransfer = this.incomingTransfers.get(peerId);

        if (existingTransfer && existingTransfer.confirmed && existingTransfer.fileId === msg.fileId) {
          // Transfer was already confirmed, update with actual start time
          existingTransfer.startTime = Date.now();
          existingTransfer.mode = 'p2p';
          existingTransfer.batchId = authorized.batchId || null;
          existingTransfer.fileIndex = authorized.fileIndex ?? null;
          await this._initTransferStorage(existingTransfer, msg.fileId, msg.totalChunks);
          // Register as active transfer for cancellation support
          this.activeTransfers.set(msg.fileId, {
            peerId,
            direction: 'receive',
            mode: 'p2p',
            cancelled: false,
            abortReason: null,
            batchId: authorized.batchId || null
          });
          this._resetIncomingInactivityTimer(peerId, existingTransfer);
          debugLog(`[WebRTC] Starting confirmed file transfer: ${msg.name}`);
        } else {
          // Clean up any stale transfer first
          if (existingTransfer) {
            this._cleanupIncomingTransfer(peerId, existingTransfer);
          }
          // Legacy flow or direct P2P without confirmation (or batch file N)
          // Initialize new transfer
          const transfer = {
            fileId: msg.fileId, name: msg.name, size: msg.size,
            mimeType: msg.mimeType || 'application/octet-stream', // Save MIME type
            totalChunks: msg.totalChunks, chunks: [], received: 0, startTime: Date.now(),
            confirmed: true, // Mark as confirmed since it's already starting
            mode: 'p2p',
            batchId: authorized.batchId || null,
            fileIndex: authorized.fileIndex ?? null
          };
          this.incomingTransfers.set(peerId, transfer);
          await this._initTransferStorage(transfer, msg.fileId, msg.totalChunks);
          // Register as active transfer
          this.activeTransfers.set(msg.fileId, {
            peerId,
            direction: 'receive',
            mode: 'p2p',
            cancelled: false,
            abortReason: null,
            batchId: authorized.batchId || null
          });
          this._resetIncomingInactivityTimer(peerId, transfer);
          debugLog(`[WebRTC] File transfer started (direct): ${msg.name}`);
        }

        // Notify for progress modal update
        if (this.onFileRequest) {
          const batchProgress = authorized.batchId
            ? this._buildBatchProgress(authorized.batchId, authorized.fileIndex, 0, msg.size)
            : null;
          this.onFileRequest(peerId, batchProgress ? { ...msg, batch: batchProgress } : msg);
        }
      } else if (msg.type === 'file-end') {
        const transfer = this.incomingTransfers.get(peerId);
        if (transfer) {
          transfer.fileEndReceived = true;
          this._clearIncomingTransferTimers(transfer);
          // Integrity check: never deliver an incomplete file
          const expectedChunks = transfer.totalChunks || 0;
          const chunkCount = transfer.useIdb ? transfer.chunkCount : (transfer.chunks ? transfer.chunks.length : 0);

          let blob = null;
          if (chunkCount === expectedChunks && transfer.received === transfer.size) {
            if (transfer.useIdb) {
              const stored = await chunkStore.getAllChunks(transfer.fileId);
              if (stored.length === expectedChunks) {
                blob = new Blob(stored, { type: transfer.mimeType || 'application/octet-stream' });
              }
            } else {
              blob = new Blob(transfer.chunks, { type: transfer.mimeType || 'application/octet-stream' });
            }
          }

          // 无论成败都清理落盘分块
          if (transfer.useIdb) chunkStore.deleteFile(transfer.fileId).catch(() => {});

          // 告知发送方组装结果（批量顺序保障）
          const ackDc = this.dataChannels.get(peerId);
          if (ackDc && ackDc.readyState === 'open') {
            try {
              ackDc.send(JSON.stringify({ type: 'file-end-ack', fileId: transfer.fileId, ok: !!blob }));
            } catch (e) { /* 忽略 */ }
          }

          if (!blob) {
            console.error(`[WebRTC] P2P transfer incomplete: ${chunkCount}/${expectedChunks} chunks, ${transfer.received}/${transfer.size} bytes - discarding`);
            if (transfer.batchId) {
              this._abortBatchLocal(transfer.batchId);
            }
            if (this.onTransferFailed) {
              this.onTransferFailed(peerId, transfer.fileId, transfer.name, 'incomplete');
            }
            this.incomingTransfers.delete(peerId);
            this.activeTransfers.delete(transfer.fileId);
            return;
          }

          this.incomingTransfers.delete(peerId);
          this.activeTransfers.delete(transfer.fileId);
          this._completeIncomingFile(peerId, transfer, blob);
        }
      } else if (msg.type === 'file-cancel') {
        // Handle cancel message from data channel
        this.handleFileCancel(peerId, msg);
      } else if (msg.type === 'file-end-ack') {
        this._resolveFileEndAck(msg.fileId, msg.ok);
      } else if (msg.type === 'text') {
        await this._handleEncryptedText(peerId, msg, 'chat.undecryptable');
      }
    } else {
      const transfer = this.incomingTransfers.get(peerId);
      if (transfer) {
        // AAD 绑定（P2P 有序到达，接收序号与发送序号一致）
        const aad = `${transfer.fileId}:${transfer.chunkCount}:${transfer.totalChunks}`;
        let decrypted;
        try {
          decrypted = await cryptoManager.decryptChunk(peerId, data, aad);
        } catch (e) {
          console.error('[WebRTC] P2P 分块解密失败（AAD/完整性）:', e);
          return;
        }
        const bytes = new Uint8Array(decrypted);

        if (transfer.useIdb) {
          // 大文件：分块落盘，避免内存 OOM
          await chunkStore.putChunk(transfer.fileId, transfer.chunkCount, bytes);
        } else {
          transfer.chunks.push(bytes);
        }
        // 两个存储分支都统一递增（AAD 依赖正确的序号）
        transfer.chunkCount++;
        transfer.received += decrypted.byteLength;
        this._resetIncomingInactivityTimer(peerId, transfer);

        if (this.onProgress) {
          const elapsed = Math.max((Date.now() - transfer.startTime) / 1000, 0.001);
          const batchProgress = transfer.batchId
            ? this._buildBatchProgress(transfer.batchId, transfer.fileIndex, transfer.received, transfer.size)
            : null;
          this.onProgress({
            peerId, fileId: transfer.fileId, fileName: transfer.name, fileSize: transfer.size,
            sent: transfer.received, total: transfer.size,
            percent: transfer.size > 0 ? Math.min((transfer.received / transfer.size) * 100, 100) : 100,
            speed: batchProgress ? batchProgress.speed : (transfer.received / elapsed),
            batch: batchProgress
          });
        }
      }
    }
  }

  // Handle incoming relay data
  async handleRelayData(peerId, data) {
    if (this._destroyed) return;
    if (!data || typeof data !== 'object') return;
    if (!this.relayMode.get(peerId)) {
      debugLog(`[WebRTC] Received relay data from ${peerId}, switching to relay mode`);
      this.relayMode.set(peerId, true);
      // Notify UI that we're in relay mode (receiver side)
      // Update badge but no toast (null message)
      this._notifyConnectionState(peerId, 'relay', null);
    }

    if (data.type === 'file-start') {
      // 授权校验：只接受用户确认过的传输（防未确认推送/DoS），
      // 并逐字段匹配用户确认的元数据（一次性授权，开始后消费）
      const authorized = this.authorizedIncoming.get(data.fileId);
      if (!authorized || authorized.peerId !== peerId) {
        debugLog(`[WebRTC] 未授权的 relay file-start 已拒绝: ${data.fileId}`);
        return;
      }
      if (!this._matchAuthorizedMeta(authorized, data)) {
        console.warn(`[WebRTC] file-start 与授权元数据不一致已拒绝: ${data.fileId}`);
        return;
      }
      this.authorizedIncoming.delete(data.fileId);

      // Check if we have a pre-confirmed transfer (from file-request flow)
      const existingTransfer = this.incomingTransfers.get(peerId);

      if (existingTransfer && existingTransfer.confirmed && existingTransfer.fileId === data.fileId) {
        // Transfer was already confirmed - RESET chunk state to avoid stale data!
        existingTransfer.startTime = Date.now();
        existingTransfer.mode = 'relay';
        existingTransfer.batchId = authorized.batchId || null;
        existingTransfer.fileIndex = authorized.fileIndex ?? null;
        await this._initTransferStorage(existingTransfer, data.fileId, data.totalChunks);
        existingTransfer.received = 0;
        existingTransfer.totalChunks = data.totalChunks;
        existingTransfer.receivedIndices = new Set(); // Track received chunk indices
        // Register as active transfer for cancellation support
        this.activeTransfers.set(data.fileId, {
          peerId,
          direction: 'receive',
          mode: 'relay',
          cancelled: false,
          abortReason: null,
          batchId: authorized.batchId || null
        });
        this._resetIncomingInactivityTimer(peerId, existingTransfer);
        debugLog(`[WebRTC] Starting confirmed relay file transfer: ${data.name} (chunks reset)`);
      } else {
        // Clean up any stale transfer first
        if (existingTransfer) {
          debugLog(`[WebRTC] Cleaning up stale transfer for peer ${peerId}`);
          this._cleanupIncomingTransfer(peerId, existingTransfer);
        }

        // Initialize new transfer with fresh state
        const transfer = {
          fileId: data.fileId, name: data.name, size: data.size,
          mimeType: data.mimeType || 'application/octet-stream',
          totalChunks: data.totalChunks,
          chunks: [],           // Fresh empty array（useIdb 时置空）
          receivedIndices: new Set(), // Track received chunk indices
          received: 0,
          startTime: Date.now(),
          confirmed: true,
          mode: 'relay',
          batchId: authorized.batchId || null,
          fileIndex: authorized.fileIndex ?? null
        };
        this.incomingTransfers.set(peerId, transfer);
        await this._initTransferStorage(transfer, data.fileId, data.totalChunks);
        // Register as active transfer
        this.activeTransfers.set(data.fileId, {
          peerId,
          direction: 'receive',
          mode: 'relay',
          cancelled: false,
          abortReason: null,
          batchId: authorized.batchId || null
        });
        this._resetIncomingInactivityTimer(peerId, transfer);
        debugLog(`[WebRTC] Relay file transfer started (direct): ${data.name}`);
      }

      // Notify for progress modal update
      if (this.onFileRequest) {
        const batchProgress = authorized.batchId
          ? this._buildBatchProgress(authorized.batchId, authorized.fileIndex, 0, data.size)
          : null;
        this.onFileRequest(peerId, batchProgress ? { ...data, batch: batchProgress } : data);
      }
    } else if (data.type === 'file-cancel') {
      // Handle cancel message
      this.handleFileCancel(peerId, data);
    } else if (data.type === 'file-end') {
      const transfer = this.incomingTransfers.get(peerId);
      if (transfer && transfer.fileId === data.fileId) {
        // 非阻塞状态机：缺块时发起补发并立即返回，让后续 chunk 消息能进队列。
        // 完全忽略对端 file-end 携带的计数（防伪造 huge totalChunks 的 DoS），
        // 只信任已授权登记的 transfer.totalChunks
        transfer.fileEndReceived = true;
        if (transfer.inactivityTimer) {
          clearTimeout(transfer.inactivityTimer);
          transfer.inactivityTimer = null;
        }
        transfer.expectedCount = transfer.totalChunks;

        // Send any remaining ACKs immediately
        if (transfer.pendingAcks && transfer.pendingAcks.length > 0) {
          this._sendChunkAck(peerId, transfer.fileId, transfer.pendingAcks);
          transfer.pendingAcks = [];
        }

        if (this._relayTransferComplete(transfer)) {
          await this._finalizeRelayTransfer(peerId, transfer);
        } else {
          // 先等一小段时间让在途分块到达，再发起补发（非阻塞定时器）
          this._scheduleRetransmit(peerId, transfer);
        }
      }
    } else if (data.type === 'retransmit-request') {
      // Receiver asked for chunks missing at its end - resend if state still held
      const transfer = this.activeTransfers.get(data.fileId);
      if (transfer && transfer.direction === 'send' && transfer.pendingChunks) {
        const missing = Array.isArray(data.missing) ? data.missing : [];
        debugLog(`[WebRTC] Retransmitting ${missing.length} chunks for ${data.fileId}`);
        for (const index of missing) {
          const chunk = transfer.pendingChunks.get(index);
          if (chunk) {
            this._sendChunk(peerId, data.fileId, index, chunk.base64, chunk.retries + 1);
            chunk.retries += 1;
            chunk.sentAt = Date.now();
          }
        }
      }
    } else if (data.type === 'file-end-ack') {
      this._resolveFileEndAck(data.fileId, data.ok);
    } else if (data.type === 'chunk') {
      const transfer = this.incomingTransfers.get(peerId);
      if (transfer && transfer.fileId === data.fileId) {
        const chunkIndex = data.index;

        // 严格校验索引范围，防构造超大稀疏数组
        if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= transfer.totalChunks) {
          debugLog(`[WebRTC] 非法分块索引已丢弃: ${chunkIndex}`);
          return;
        }

        // Skip duplicate chunks (from retransmission)
        if (transfer.receivedIndices && transfer.receivedIndices.has(chunkIndex)) {
          debugLog(`[WebRTC] Skipping duplicate chunk ${chunkIndex}`);
          // Still send ACK for duplicate to confirm receipt
          this._sendChunkAck(peerId, data.fileId, [chunkIndex]);
          return;
        }

        try {
          const encryptedBuffer = cryptoManager.base64ToArrayBuffer(data.data);

          // AAD 绑定元数据：换序/替换分块会解密失败
          const aad = `${data.fileId}:${chunkIndex}:${transfer.totalChunks}`;
          const decrypted = await cryptoManager.decryptChunk(peerId, encryptedBuffer, aad);

          // Place chunk in correct position (IDB 落盘或内存数组)
          if (transfer.useIdb) {
            await chunkStore.putChunk(transfer.fileId, chunkIndex, new Uint8Array(decrypted));
            transfer.chunkCount = Math.max(transfer.chunkCount || 0, chunkIndex + 1);
          } else if (transfer.chunks) {
            transfer.chunks[chunkIndex] = new Uint8Array(decrypted);
          }
          transfer.received += decrypted.byteLength;

          // Mark as received
          if (!transfer.receivedIndices) transfer.receivedIndices = new Set();
          transfer.receivedIndices.add(chunkIndex);
          this._resetIncomingInactivityTimer(peerId, transfer);

          // Batch ACK: send ACK every N chunks
          if (!transfer.pendingAcks) transfer.pendingAcks = [];
          transfer.pendingAcks.push(chunkIndex);

          if (transfer.pendingAcks.length >= RELAY.ACK_BATCH_SIZE) {
            this._sendChunkAck(peerId, data.fileId, transfer.pendingAcks);
            transfer.pendingAcks = [];
          }

          if (this.onProgress) {
            const elapsed = Math.max((Date.now() - transfer.startTime) / 1000, 0.001);
            const batchProgress = transfer.batchId
              ? this._buildBatchProgress(transfer.batchId, transfer.fileIndex, transfer.received, transfer.size)
              : null;
            this.onProgress({
              peerId, fileId: transfer.fileId, fileName: transfer.name, fileSize: transfer.size,
              sent: transfer.received, total: transfer.size,
              percent: transfer.size > 0 ? Math.min((transfer.received / transfer.size) * 100, 100) : 100,
              speed: batchProgress ? batchProgress.speed : (transfer.received / elapsed),
              batch: batchProgress
            });
          }

          // file-end 已到且缺口补齐：在队列内直接完成组装（串行安全）
          if (transfer.fileEndReceived && this._relayTransferComplete(transfer)) {
            await this._finalizeRelayTransfer(peerId, transfer);
          }
        } catch (err) {
          console.error(`[WebRTC] Error processing chunk ${chunkIndex}:`, err);
          // Request retransmission by not sending ACK
        }
      }
    } else if (data.type === 'ack') {
      // Handle ACK from receiver
      this.handleRelayAck(peerId, data);
    } else if (data.type === 'text') {
      await this._handleEncryptedText(peerId, data, 'chat.undecryptableRelay');
    }
  }

  /**
   * Validate and decrypt an incoming E2EE text message (shared by P2P and relay paths)
   * @param {string} peerId - Source peer ID
   * @param {object} payload - Incoming text frame
   * @param {string} undecryptableKey - i18n key for decryption failures
   */
  async _handleEncryptedText(peerId, payload, undecryptableKey) {
    if (!payload || payload.isEncrypted !== true || typeof payload.content !== 'string') {
      console.warn(`[WebRTC] Dropped unencrypted or malformed text message from ${peerId}`);
      return;
    }

    let content;
    try {
      content = await cryptoManager.decryptText(peerId, payload.content);
    } catch (e) {
      const context = undecryptableKey === 'chat.undecryptableRelay' ? 'relay text' : 'text';
      console.error(`[WebRTC] Failed to decrypt ${context} message:`, e);
      content = i18n.t(undecryptableKey);
    }
    if (this._destroyed) return;
    if (this.onTextReceived) this.onTextReceived(peerId, content);
  }

  // Send text - automatically uses best available method
  async sendText(peerId, text) {
    // Try to establish connection (may result in P2P or relay)
    await this.ensureConnection(peerId);

    // Check if we're in relay mode after connection attempt
    if (this.relayMode.get(peerId)) {
      debugLog(`[WebRTC] Sending text to ${peerId} via relay`);
      return this._sendTextViaRelay(peerId, text);
    }

    // Verify we have a working P2P channel
    const dc = this.dataChannels.get(peerId);
    if (!dc || dc.readyState !== 'open') {
      debugLog(`[WebRTC] No P2P channel available for text, using relay for ${peerId}`);
      // Silent switch - already in usable state
      this._switchToRelay(peerId, null, true);
      return this._sendTextViaRelay(peerId, text);
    }

    debugLog(`[WebRTC] Sending text to ${peerId} via P2P`);
    const encrypted = await cryptoManager.encryptText(peerId, text);
    const payload = JSON.stringify({ type: 'text', content: encrypted, isEncrypted: true });

    // Pre-check: use the connection's SCTP max message size when available
    // (浏览器实现有差异，固定 200KB 在部分浏览器仍会发送失败)
    const pc = this.connections.get(peerId);
    const maxPayload = (pc && pc.sctp && pc.sctp.maxMessageSize)
      ? Math.floor(pc.sctp.maxMessageSize * 0.9)
      : MAX_TEXT_PAYLOAD;

    if (payload.length > maxPayload) {
      throw new Error(ERROR_CODES.MESSAGE_TOO_LARGE);
    }

    dc.send(payload);
  }

  async _sendTextViaRelay(peerId, text) {
    // Ensure we have encryption key before sending
    if (!cryptoManager.hasSharedSecret(peerId)) {
      debugLog(`[WebRTC] No shared key for ${peerId}, exchanging keys...`);
      await this._exchangeKeysViaSignaling(peerId);
    }

    const encrypted = await cryptoManager.encryptText(peerId, text);
    const relayPayload = { type: 'text', content: encrypted, isEncrypted: true };

    // Pre-check against the server 256KB limit - fail loudly instead of
    // letting the server drop the message silently
    if (JSON.stringify(relayPayload).length > MAX_TEXT_PAYLOAD) {
      throw new Error(ERROR_CODES.MESSAGE_TOO_LARGE);
    }

    this.signaling.send({
      type: 'relay-data',
      to: peerId,
      data: relayPayload
    });
  }

  /**
   * Exchange encryption keys via signaling server (for relay mode)
   */
  async _exchangeKeysViaSignaling(peerId) {
    const { publicKey, publicKeySignature } = await this._exportSignedPublicKey();
    const payload = publicKeySignature ? { publicKey, publicKeySignature } : { publicKey };

    // Send our public key
    this.signaling.send({
      type: 'key-exchange',
      to: peerId,
      data: payload
    });

    // Wait for peer's public key
    await this.waitForEncryptionKey(peerId, 5000);
    debugLog(`[WebRTC] Key exchange completed with ${peerId}`);
  }

  /**
   * Handle incoming key exchange request
   */
  async handleKeyExchange(peerId, data) {
    if (!data || !data.publicKey) {
      return;
    }

    const imported = await this._verifyAndImportPeerPublicKey(peerId, data, 'key-exchange');
    if (!imported) {
      return;
    }
    debugLog(`[WebRTC] Imported public key from ${peerId} via key-exchange`);

    // Send our public key back if they don't have it
    if (!this._keyExchangeSent?.has(peerId)) {
      if (!this._keyExchangeSent) this._keyExchangeSent = new Set();
      this._keyExchangeSent.add(peerId);

      const { publicKey, publicKeySignature } = await this._exportSignedPublicKey();
      const payload = publicKeySignature ? { publicKey, publicKeySignature } : { publicKey };
      this.signaling.send({
        type: 'key-exchange',
        to: peerId,
        data: payload
      });
    }
  }

  /**
   * Event-driven wait for the data channel to open (replaces 100ms polling)
   */
  waitForChannel(peerId, timeout = CONNECTION_TIMEOUT) {
    const ch = this.dataChannels.get(peerId);
    if (ch && ch.readyState === 'open') return Promise.resolve();

    // Fail fast if the connection is already dead
    const pc = this.connections.get(peerId);
    if (pc && (pc.connectionState === 'failed' || pc.connectionState === 'closed')) {
      return Promise.reject(new Error('Connection failed'));
    }

    return this._waitForEvent('channelWaiters', peerId, timeout, 'Channel timeout');
  }

  /**
   * Event-driven wait for the ECDH shared key (replaces 100ms polling)
   */
  waitForEncryptionKey(peerId, timeout = CONNECTION_TIMEOUT) {
    if (this.crypto.hasSharedSecret(peerId)) return Promise.resolve();
    return this._waitForEvent('keyWaiters', peerId, timeout, 'Encryption key timeout');
  }

  /**
   * 通用事件等待器：注册 resolve/reject 到 waiter map，超时自动清理
   */
  _waitForEvent(mapKey, peerId, timeout, timeoutError) {
    let waiter = this[mapKey].get(peerId);
    if (waiter) return waiter.promise;

    let resolveFn, rejectFn;
    const promise = new Promise((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });
    const timer = setTimeout(() => {
      this[mapKey].delete(peerId);
      rejectFn(new Error(timeoutError));
    }, timeout);
    waiter = { promise, resolve: resolveFn, reject: rejectFn, timer };
    this[mapKey].set(peerId, waiter);
    return promise;
  }

  /**
   * Wake channel waiters (data channel opened)
   */
  _resolveChannelWaiters(peerId) {
    const waiter = this.channelWaiters.get(peerId);
    if (waiter) {
      clearTimeout(waiter.timer);
      this.channelWaiters.delete(peerId);
      waiter.resolve();
    }
  }

  /**
   * Wake key waiters (ECDH shared secret ready)
   */
  _resolveKeyWaiters(peerId) {
    const waiter = this.keyWaiters.get(peerId);
    if (waiter) {
      clearTimeout(waiter.timer);
      this.keyWaiters.delete(peerId);
      waiter.resolve();
    }
  }

  /**
   * Reject all waiters across all peers (manager teardown)
   */
  _rejectAllWaiters(error) {
    for (const mapKey of ['channelWaiters', 'keyWaiters']) {
      for (const [key, waiter] of this[mapKey].entries()) {
        clearTimeout(waiter.timer);
        try { waiter.reject(error); } catch (e) { /* ignore */ }
      }
      this[mapKey].clear();
    }
    // 补发定时器与不活跃定时器
    for (const [peerId, transfer] of this.incomingTransfers.entries()) {
      this._clearIncomingTransferTimers(transfer);
    }
  }

  /**
   * Reject all waiters for a peer (connection closed/failed)
   */
  _rejectPeerWaiters(peerId, error) {
    for (const mapKey of ['channelWaiters', 'keyWaiters']) {
      const waiter = this[mapKey].get(peerId);
      if (waiter) {
        clearTimeout(waiter.timer);
        this[mapKey].delete(peerId);
        waiter.reject(error);
      }
    }
  }

  /**
   * Ensure connection is established - uses racing strategy for fast fallback
   * This is the main entry point for establishing connections
   */
  async ensureConnection(peerId) {
    // Already in relay mode? Skip P2P attempt
    if (this.relayMode.get(peerId)) {
      debugLog(`[WebRTC] Already in relay mode for ${peerId}`);
      return;
    }

    const channel = this.dataChannels.get(peerId);
    const hasKey = cryptoManager.hasSharedSecret(peerId);

    // Already have a working P2P connection?
    if (channel && channel.readyState === 'open' && hasKey) {
      debugLog(`[WebRTC] Reusing existing P2P connection to ${peerId}`);
      return;
    }

    // A race (e.g. silent prewarm) is already in progress for this peer - reuse
    // its outcome instead of starting a second, competing race
    const inFlightRace = this.connectionRacing.get(peerId);
    if (inFlightRace && inFlightRace.promise) {
      debugLog(`[WebRTC] Reusing in-flight race for ${peerId}`);
      const result = await inFlightRace.promise;
      if (result === 'p2p' || result === 'relay') {
        // Connection state already handled by the race (channel open or relay mode set)
        if (result === 'p2p') this._notifyConnectionState(peerId, 'connected', null);
        return;
      }
      // 'failed' - fall through and run our own race
      debugLog(`[WebRTC] In-flight race for ${peerId} failed, starting new attempt`);
    }

    // Already establishing connection?
    if (this.pendingConnections.has(peerId)) {
      debugLog(`[WebRTC] Waiting for pending connection to ${peerId}`);
      return this.pendingConnections.get(peerId);
    }

    debugLog(`[WebRTC] Starting connection with racing strategy to ${peerId}`);
    this._notifyConnectionState(peerId, 'connecting', '正在建立连接...');

    // Start racing between P2P and fast-fallback timer
    const connectionPromise = this._raceP2PWithFallback(peerId);
    this.pendingConnections.set(peerId, connectionPromise);

    try {
      const result = await connectionPromise;
      if (result === 'p2p') {
        this._notifyConnectionState(peerId, 'connected', null);
      }
      // If result is 'relay', notification was already sent
    } finally {
      this.pendingConnections.delete(peerId);
    }
  }

  /**
   * Race P2P connection establishment against a fast-fallback timer
   * Returns 'p2p' if P2P succeeds, or 'relay' if fallback triggered
   */
  async _raceP2PWithFallback(peerId) {
    // Initialize racing state
    const racingState = { resolved: false, winner: null };
    this.connectionRacing.set(peerId, racingState);

    // Create P2P connection attempt
    const p2pPromise = this._attemptP2PConnection(peerId).then(() => {
      if (!racingState.resolved) {
        racingState.resolved = true;
        racingState.winner = 'p2p';
        debugLog(`[WebRTC] P2P connection won the race for ${peerId}`);
      }
      return 'p2p';
    }).catch(err => {
      debugLog(`[WebRTC] P2P attempt failed for ${peerId}: ${err.message}`);
      // P2P 失败时自动切换到中继，而不是抛出错误导致整个流程失败
      if (!racingState.resolved) {
        racingState.resolved = true;
        racingState.winner = 'relay';
        this._switchToRelay(peerId, i18n.t('transfer.connection.failedSwitchRelay'));
        return 'relay';
      }
      // 如果已经 resolved（比如被 fallbackTimer 切换到中继），返回当前结果
      return racingState.winner || 'relay';
    });

    // Create fast-fallback timer
    const fallbackPromise = new Promise((resolve) => {
      // Show "slow connection" hint after threshold
      const slowTimer = setTimeout(() => {
        if (!racingState.resolved) {
          this._notifyConnectionState(peerId, 'slow', i18n.t('transfer.connection.slow'));
        }
      }, SLOW_CONNECTION_THRESHOLD);

      // Fast fallback timer
      const fallbackTimer = setTimeout(() => {
        clearTimeout(slowTimer);

        if (!racingState.resolved) {
          // Check if we should give up on P2P based on ICE candidates
          const shouldFallback = this._shouldFastFallback(peerId) ||
            !this._hasP2PProgress(peerId);

          if (shouldFallback) {
            debugLog(`[WebRTC] Fast-fallback triggered for ${peerId}`);
            this._switchToRelay(peerId, i18n.t('transfer.connection.switchedToRelay'));
            resolve('relay');
          } else {
            // P2P seems promising, give it more time
            debugLog(`[WebRTC] P2P showing progress for ${peerId}, extending timeout`);
          }
        }
      }, this.relayFallbackTimeout);

      // Ultimate timeout - switch to relay if P2P not established
      const ultimateTimer = setTimeout(() => {
        clearTimeout(slowTimer);
        clearTimeout(fallbackTimer);

        if (!racingState.resolved) {
          debugLog(`[WebRTC] Ultimate timeout for ${peerId}, switching to relay`);
          this._switchToRelay(peerId, i18n.t('transfer.connection.timeoutSwitchRelay'));
          resolve('relay');
        }
      }, CONNECTION_TIMEOUT);

      // Clean up timers when resolved
      p2pPromise.then(() => {
        clearTimeout(slowTimer);
        clearTimeout(fallbackTimer);
        clearTimeout(ultimateTimer);
      }).catch(() => {
        clearTimeout(slowTimer);
        clearTimeout(fallbackTimer);
        clearTimeout(ultimateTimer);
      });
    });

    // Race: P2P success vs fallback timer
    const racePromise = Promise.race([
      p2pPromise,
      fallbackPromise
    ]).finally(() => {
      this.connectionRacing.delete(peerId);
    });

    // Expose the promise so concurrent callers (e.g. ensureConnection) can
    // await the same race instead of starting a competing one
    racingState.promise = racePromise;
    return racePromise;
  }

  /**
   * Silent version of _raceP2PWithFallback for prewarming
   * No UI toasts. On fallback the peer is SILENTLY marked as relay (badge only)
   * and encryption keys are pre-exchanged, so the first message/file goes out
   * instantly instead of re-running the whole race. The in-flight P2P attempt
   * keeps running in the background - if it eventually opens a data channel,
   * setupDataChannel.onopen upgrades the connection back to P2P automatically.
   */
  async _raceP2PWithFallbackSilent(peerId) {
    const racingState = { resolved: false, winner: null, silent: true };
    this.connectionRacing.set(peerId, racingState);

    // Create P2P connection attempt (silent - no notification)
    const p2pPromise = this._attemptP2PConnectionSilent(peerId).then(() => {
      if (!racingState.resolved) {
        racingState.resolved = true;
        racingState.winner = 'p2p';
        debugLog(`[WebRTC] Prewarm P2P succeeded for ${peerId}`);
      }
      return 'p2p';
    }).catch(err => {
      debugLog(`[WebRTC] Prewarm P2P failed for ${peerId}: ${err.message}`);
      // If we already fell back to relay, take over background P2P retrying now
      // that the in-flight prewarm attempt has ended.
      if (this.relayMode.get(peerId) && !this.p2pRetryTimers.has(peerId)) {
        debugLog(`[WebRTC] In-flight prewarm attempt ended for ${peerId}, starting background P2P retry`);
        this._startBackgroundP2PRetry(peerId);
      }
      return racingState.winner || 'failed';
    });

    // Proactive fallback: if P2P isn't established quickly, switch to relay
    // silently (badge only) so subsequent sends are instant.
    const fallbackPromise = new Promise((resolve, reject) => {
      const fallbackToRelay = () => {
        if (racingState.resolved) return;
        racingState.resolved = true;
        racingState.winner = 'relay';
        debugLog(`[WebRTC] Prewarm falling back to relay for ${peerId} (proactive)`);
        // Silent switch + skip background retry (the in-flight attempt above is still running)
        this._switchToRelay(peerId, null, true, true);
        resolve('relay');
      };

      // Fast fallback timer (respects user's relay fallback setting)
      const fallbackTimer = setTimeout(() => {
        if (!racingState.resolved) {
          const shouldFallback = this.relayFallbackEnabled &&
            (this._shouldFastFallback(peerId) || !this._hasP2PProgress(peerId));
          if (shouldFallback) {
            fallbackToRelay();
          }
        }
      }, this.relayFallbackTimeout);

      // Ultimate timeout
      const ultimateTimer = setTimeout(() => {
        clearTimeout(fallbackTimer);
        if (!racingState.resolved) {
          if (this.relayFallbackEnabled) {
            fallbackToRelay();
          } else {
            reject(new Error('Prewarm ultimate timeout - will retry on actual transfer'));
          }
        }
      }, CONNECTION_TIMEOUT);

      p2pPromise.then((result) => {
        clearTimeout(fallbackTimer);
        clearTimeout(ultimateTimer);
        if (racingState.resolved) {
          resolve(racingState.winner);
        } else if (result === 'p2p') {
          resolve('p2p');
        } else if (this.relayFallbackEnabled) {
          // P2P attempt failed before any timer fired - fall back now
          fallbackToRelay();
        } else {
          resolve('failed');
        }
      });
    });

    const racePromise = Promise.race([p2pPromise, fallbackPromise]).finally(() => {
      this.connectionRacing.delete(peerId);
    });

    // Expose the promise so concurrent callers (e.g. ensureConnection) can
    // await the same race instead of starting a competing one
    racingState.promise = racePromise;
    return racePromise;
  }

  /**
   * Pre-exchange encryption keys for a peer (fire-and-forget)
   * Called when proactively switching to relay so the first relay message
   * doesn't have to wait for the ECDH handshake.
   */
  _prewarmEncryptionKeys(peerId) {
    if (this.crypto.hasSharedSecret(peerId)) return;

    debugLog(`[WebRTC] Pre-exchanging encryption keys with ${peerId} for relay mode`);
    this._exchangeKeysViaSignaling(peerId).catch(err => {
      // Non-fatal - the key exchange will be retried on first actual send
      console.warn(`[WebRTC] Prewarm key exchange failed for ${peerId}: ${err.message}`);
    });
  }

  /**
   * Silent P2P connection attempt (for prewarming)
   */
  async _attemptP2PConnectionSilent(peerId) {
    this.makingOffer.set(peerId, true);

    try {
      const pc = await this.createConnection(peerId);
      const channel = pc.createDataChannel('file-transfer', { ordered: true });
      this.setupDataChannel(peerId, channel);

      const { publicKey, publicKeySignature } = await this._exportSignedPublicKey();
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);

      const offerData = publicKeySignature
        ? { sdp: pc.localDescription, publicKey, publicKeySignature }
        : { sdp: pc.localDescription, publicKey };
      this.signaling.send({
        type: 'offer',
        to: peerId,
        data: offerData
      });
    } finally {
      this.makingOffer.set(peerId, false);
    }

    // Wait for channel and key
    await Promise.all([
      this.waitForChannel(peerId, CONNECTION_TIMEOUT),
      this.waitForEncryptionKey(peerId, CONNECTION_TIMEOUT)
    ]);
  }

  /**
   * Check if P2P connection is making REAL progress
   * A connection only gets the full ultimate timeout when there is actual NAT
   * traversal evidence (srflx = STUN reachable, prflx = connectivity already
   * worked). Host-only candidates with ICE stuck in 'checking' almost always
   * means STUN/UDP is blocked and P2P will never connect - those cases fall
   * back at the fast timeout instead of waiting the full 10s.
   */
  _hasP2PProgress(peerId) {
    const pc = this.connections.get(peerId);
    const types = this.candidateTypes.get(peerId);

    // Real NAT traversal evidence: srflx (STUN reachable) or prflx (symmetric NAT)
    const hasTraversalCandidates = types && (
      types.has('srflx') ||
      types.has('prflx')
    );

    // ICE already connected/completed = definitely progressing (channel about to open)
    const iceConnected = pc && ['connected', 'completed'].includes(pc.iceConnectionState);

    // ICE checking with traversal candidates = likely to succeed soon
    const iceChecking = pc && pc.iceConnectionState === 'checking';

    return iceConnected || (hasTraversalCandidates && iceChecking);
  }

  /**
   * Attempt P2P connection
   */
  async _attemptP2PConnection(peerId) {
    const channel = this.dataChannels.get(peerId);

    if (!channel || channel.readyState === 'closed') {
      await this.createOffer(peerId);
    }

    // Wait for channel and key with timeout
    await Promise.all([
      this.waitForChannel(peerId, CONNECTION_TIMEOUT),
      this.waitForEncryptionKey(peerId, CONNECTION_TIMEOUT)
    ]);

    debugLog(`[WebRTC] P2P connection established with ${peerId}`);
  }

  _notifyConnectionState(peerId, status, message) {
    if (this.onConnectionStateChange) {
      this.onConnectionStateChange({ peerId, status, message });
    }
  }

  // Close connection and cleanup all state
  closeConnection(peerId, preserveRelay = false, abortReason = 'peer_disconnected') {
    const wasRelay = this.relayMode.get(peerId);
    const keepingRelay = Boolean(preserveRelay && wasRelay);

    if (!keepingRelay) {
      // Full connection teardown: abort active/incoming transfers, timers, waiters,
      // pending file requests, and partial IndexedDB chunks for this peer
      this.abortPeerTransfers(peerId, abortReason, { notify: true });
    }

    // Reject pending waiters (connection is going away)
    this._rejectPeerWaiters(peerId, new Error('Connection closed'));
    for (const transfer of this.activeTransfers.values()) {
      if (transfer.peerId === peerId && transfer.abortBufferWait) {
        transfer.abortBufferWait(new Error(ERROR_CODES.TRANSFER_FAILED));
      }
    }
    this.messageQueues.delete(peerId);

    // Clear timers
    if (this.disconnectedTimers.has(peerId)) {
      clearTimeout(this.disconnectedTimers.get(peerId));
      this.disconnectedTimers.delete(peerId);
    }

    // Stop background P2P retry
    this._stopBackgroundP2PRetry(peerId);

    this.dataChannels.get(peerId)?.close();
    this.connections.get(peerId)?.close();
    this.dataChannels.delete(peerId);
    this.connections.delete(peerId);
    this.pendingCandidates.delete(peerId);
    this.pendingConnections.delete(peerId);
    this.iceRestartCounts.delete(peerId);
    this.makingOffer.delete(peerId);
    this.ignoreOffer.delete(peerId);

    // Clean up new tracking state
    this.candidateTypes.delete(peerId);
    this.connectionQuality.delete(peerId);
    this.connectionRacing.delete(peerId);
    this.relayMode.delete(peerId);
    if (keepingRelay) {
      // Internal teardown while in relay mode - keep relay active so background
      // P2P retry and relay messaging keep working
      this.relayMode.set(peerId, true);
      debugLog(`[WebRTC] Relay mode preserved for ${peerId} during connection cleanup`);
    }
    this.knownPeers?.delete(peerId);

    if (keepingRelay) {
      // Keep the shared encryption secret so relay messaging keeps working
      // without a new ECDH key exchange
    } else {
      this._keyExchangeSent?.delete(peerId);
      this.crypto.removePeer(peerId);
    }
  }

  // Close all
  closeAll() {
    const peerIds = new Set([
      ...this.connections.keys(),
      ...this.relayMode.keys(),
      ...(this.knownPeers || []),
      ...(this._keyExchangeSent || []),
    ]);
    for (const peerId of peerIds) {
      this.closeConnection(peerId);
    }
  }

  /**
   * Full teardown: stop all timers, close all connections, detach callbacks.
   * Called before replacing this manager (reconnect / room switch) so stale
   * timers and in-flight promises can't leak into the new instance's UI.
   */
  destroy() {
    this._destroyed = true; // 拒绝一切迟到消息

    // Stop pending timers
    for (const timer of this.disconnectedTimers.values()) clearTimeout(timer);
    for (const timer of this.p2pRetryTimers.values()) clearTimeout(timer);
    this.disconnectedTimers.clear();
    this.p2pRetryTimers.clear();
    this.p2pRetryAttempts.clear();

    // 所有等待者一律以失败结束，不误报成功
    for (const waiter of this.fileEndAckWaiters.values()) {
      clearTimeout(waiter.timer);
      waiter.resolve(false);
    }
    this.fileEndAckWaiters.clear();
    this._rejectAllWaiters(new Error('Manager destroyed'));
    for (const transfer of this.activeTransfers.values()) {
      if (transfer.abortBufferWait) {
        transfer.abortBufferWait(new Error(ERROR_CODES.TRANSFER_FAILED));
      }
    }

    // 未决的文件确认请求全部终止
    for (const [fileId, pending] of this.pendingFileRequests.entries()) {
      try { pending.reject(new Error(ERROR_CODES.FILE_CANCELLED)); } catch (e) { /* ignore */ }
    }
    this.pendingFileRequests.clear();
    this.authorizedIncoming.clear();

    // Close all connections and clean up state
    this.closeAll();

    // 清理未完成的接收传输及其落盘分块与计时器
    for (const [peerId, transfer] of this.incomingTransfers.entries()) {
      this._clearIncomingTransferTimers(transfer);
      if (transfer.useIdb && transfer.fileId) {
        chunkStore.deleteFile(transfer.fileId).catch(() => {});
      }
    }
    this.incomingTransfers.clear();
    for (const transfer of this.activeTransfers.values()) {
      transfer.cancelled = true;
      this._wakeRelayWaiter(transfer);
    }
    this.activeTransfers.clear();
    this.activeBatches.clear();

    // Detach callbacks so late async completions are ignored
    this.onFileReceived = null;
    this.onBatchReceived = null;
    this.onFileRequest = null;
    this.onTransferStart = null;
    this.onProgress = null;
    this.onTextReceived = null;
    this.onConnectionStateChange = null;
    this.onTransferCancelled = null;
    this.onTransferFailed = null;
    this.onPeerKeyReady = null;

    debugLog('[WebRTC] Manager destroyed');
  }
}
