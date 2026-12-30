/**
 * CloudDrop - PairingMixin (persistent paired-device secret rooms via IndexedDB)
 * Mounted onto CloudDrop.prototype alongside ChatMixin and SettingsMixin.
 */
import { i18n } from './i18n.js';
import * as ui from './ui.js';
import { debugLog } from './logger.js';
import { PAIRING } from './config.js';
import {
  cryptoManager,
  generatePairingSecret,
  derivePairedRoomHash,
  getAllPairedDevices,
  savePairedDevice,
  updatePairedDevice,
  deletePairedDevice,
} from './crypto.js';

/**
 * Generate a 6-digit numeric pairing code using WebCrypto
 * @returns {string}
 */
export function generateSixDigitCode() {
  const arr = new Uint32Array(1);
  crypto.getRandomValues(arr);
  return String(arr[0] % 1000000).padStart(6, '0');
}

/**
 * Format 6-digit code as "XXX XXX"
 * @param {string} code
 * @returns {string}
 */
export function formatPairingCode(code) {
  const clean = String(code || '').replace(/\D/g, '').slice(0, 6);
  if (clean.length <= 3) return clean;
  return `${clean.slice(0, 3)} ${clean.slice(3)}`;
}

/**
 * Encrypt a 256-bit pairing secret using ephemeral ECDH + AES-256-GCM
 */
async function encryptSecretWithEcdh(privateKey, peerPublicKeyBase64, secret) {
  const peerPubKey = await crypto.subtle.importKey(
    'spki',
    cryptoManager.base64ToArrayBuffer(peerPublicKeyBase64),
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );
  const aesKey = await crypto.subtle.deriveKey(
    { name: 'ECDH', public: peerPubKey },
    privateKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt']
  );
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    aesKey,
    new TextEncoder().encode(secret)
  );
  return {
    encryptedSecret: cryptoManager.arrayBufferToBase64(ciphertext),
    iv: cryptoManager.arrayBufferToBase64(iv.buffer),
  };
}

/**
 * Decrypt a 256-bit pairing secret using ephemeral ECDH + AES-256-GCM
 */
async function decryptSecretWithEcdh(privateKey, peerPublicKeyBase64, encryptedSecret, ivBase64) {
  const peerPubKey = await crypto.subtle.importKey(
    'spki',
    cryptoManager.base64ToArrayBuffer(peerPublicKeyBase64),
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );
  const aesKey = await crypto.subtle.deriveKey(
    { name: 'ECDH', public: peerPubKey },
    privateKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt']
  );
  const iv = new Uint8Array(cryptoManager.base64ToArrayBuffer(ivBase64));
  const plaintext = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv },
    aesKey,
    cryptoManager.base64ToArrayBuffer(encryptedSecret)
  );
  return new TextDecoder().decode(plaintext);
}

export const PairingMixin = {
  /**
   * Initialize paired devices state from IndexedDB
   */
  async loadPairedDevices() {
    this.pairedDevices = new Map(); // secretHash -> record
    this.pairedSockets = new Map(); // secretHash -> { ws, peerId, reconnectAttempts, reconnectTimer, reconnectPending }
    this.pairingSession = null;     // Active modal pairing handshake session

    try {
      const records = await getAllPairedDevices();
      // Enforce concurrent paired room cap
      const sorted = records
        .filter(r => r && r.secretHash && r.secret)
        .sort((a, b) => (b.pairedAt || 0) - (a.pairedAt || 0))
        .slice(0, PAIRING.MAX_PAIRED_DEVICES);

      for (const rec of sorted) {
        this.pairedDevices.set(rec.secretHash, rec);
      }
      debugLog(`[Pairing] Loaded ${this.pairedDevices.size} paired devices from IndexedDB`);
    } catch (e) {
      console.warn('[Pairing] Failed to load paired devices from IndexedDB:', e);
    }
  },

  /**
   * Find the paired device record matching an online peer (by secretHash or deviceKey)
   */
  getPairedDeviceForPeer(peer) {
    if (!peer || !this.pairedDevices) return null;
    if (peer.secretHash && this.pairedDevices.has(peer.secretHash)) {
      return this.pairedDevices.get(peer.secretHash);
    }
    if (peer.deviceKey) {
      for (const rec of this.pairedDevices.values()) {
        if (rec.deviceKey && rec.deviceKey === peer.deviceKey) {
          return rec;
        }
      }
    }
    return null;
  },

  /**
   * Check whether a peer is paired with auto-accept enabled AND matches its pinned deviceKey.
   * Respects key-change protection: mismatched or missing deviceKey never auto-accepts.
   */
  isPairedAutoAccept(peer) {
    if (!peer || !peer.deviceKey) return false;
    const record = this.getPairedDeviceForPeer(peer);
    if (!record || !record.autoAccept) return false;
    if (!record.deviceKey || record.deviceKey !== peer.deviceKey) return false;
    return true;
  },

  /**
   * Connect to all persisted paired secret rooms in parallel (bounded by MAX_PAIRED_DEVICES)
   */
  connectAllPairedRooms() {
    if (!this.pairedDevices || this.pairedDevices.size === 0) return;
    this.ensureWebRTC?.();
    let count = 0;
    for (const secretHash of this.pairedDevices.keys()) {
      if (count >= PAIRING.MAX_PAIRED_DEVICES) break;
      this.connectPairedRoom(secretHash);
      count++;
    }
  },

  /**
   * Open a WebSocket connection to a specific paired secret room (pair-<secretHash>)
   */
  connectPairedRoom(secretHash) {
    if (!this.pairedDevices?.has(secretHash)) return;

    const existing = this.pairedSockets.get(secretHash);
    if (existing?.ws && (existing.ws.readyState === WebSocket.OPEN || existing.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    if (existing?.reconnectTimer) {
      clearTimeout(existing.reconnectTimer);
    }

    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${location.host}/ws?pairRoom=${encodeURIComponent(secretHash)}`;
    const ws = new WebSocket(wsUrl);
    const roomKey = `pair:${secretHash}`;

    const conn = {
      ws,
      secretHash,
      roomKey,
      peerId: null,
      reconnectAttempts: existing?.reconnectAttempts || 0,
      reconnectTimer: null,
      reconnectPending: false,
      closedByUser: false,
    };
    this.pairedSockets.set(secretHash, conn);

    ws.onopen = () => {
      if (this.pairedSockets.get(secretHash) !== conn) return;
      conn.reconnectAttempts = 0;
      conn.reconnectPending = false;
      this.clearRoomPeers(roomKey);

      cryptoManager.getDevicePublicKey().then((deviceKey) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        ws.send(JSON.stringify({
          type: 'join',
          data: {
            name: this.deviceName,
            deviceType: this.deviceType,
            browserInfo: this.browserInfo,
            deviceKey,
          }
        }));
      }).catch(() => {
        if (ws.readyState !== WebSocket.OPEN) return;
        ws.send(JSON.stringify({
          type: 'join',
          data: {
            name: this.deviceName,
            deviceType: this.deviceType,
            browserInfo: this.browserInfo,
          }
        }));
      });
    };

    ws.onmessage = (event) => {
      if (this.pairedSockets.get(secretHash) !== conn) return;
      try {
        const msg = JSON.parse(event.data);
        if (msg.type === 'error') {
          if (msg.error === 'RATE_LIMIT_EXCEEDED') {
            this.webrtc?.onServerRateLimit?.();
          }
          return;
        }
        if (msg.type === 'unpair') {
          this.handleRemoteUnpair(secretHash);
          return;
        }
        this.handleRoomSignaling(msg, {
          roomKey,
          ws,
          source: 'paired',
          secretHash,
          conn,
        });
      } catch (e) {
        console.warn('[Pairing] Failed to handle paired room message:', e);
      }
    };

    ws.onclose = () => {
      if (this.pairedSockets.get(secretHash) !== conn) return;
      this.clearRoomPeers(roomKey);
      if (conn.closedByUser || !this.pairedDevices.has(secretHash)) {
        this.pairedSockets.delete(secretHash);
        return;
      }
      this.schedulePairedReconnect(secretHash);
    };

    ws.onerror = () => {
      // onclose handles reconnect
    };
  },

  schedulePairedReconnect(secretHash) {
    const conn = this.pairedSockets.get(secretHash);
    if (!conn || conn.closedByUser || !this.pairedDevices.has(secretHash)) return;
    if (conn.reconnectTimer) clearTimeout(conn.reconnectTimer);
    conn.reconnectTimer = null;

    const delay = Math.min(3000 * Math.pow(2, conn.reconnectAttempts), 30000) + Math.random() * 1000;
    conn.reconnectAttempts++;

    if (document.hidden) {
      conn.reconnectPending = true;
      return;
    }

    conn.reconnectPending = false;
    conn.reconnectTimer = setTimeout(() => {
      conn.reconnectTimer = null;
      this.connectPairedRoom(secretHash);
    }, delay);
  },

  resumePairedReconnects() {
    if (!this.pairedSockets) return;
    for (const [secretHash, conn] of this.pairedSockets.entries()) {
      if (conn.reconnectPending && !conn.closedByUser) {
        conn.reconnectPending = false;
        if (conn.reconnectTimer) clearTimeout(conn.reconnectTimer);
        conn.reconnectTimer = setTimeout(() => {
          conn.reconnectTimer = null;
          this.connectPairedRoom(secretHash);
        }, 200);
      }
    }
  },

  disconnectPairedRoom(secretHash, notifyPeer = false) {
    const conn = this.pairedSockets?.get(secretHash);
    if (!conn) return;
    conn.closedByUser = true;
    if (conn.reconnectTimer) {
      clearTimeout(conn.reconnectTimer);
      conn.reconnectTimer = null;
    }
    if (notifyPeer && conn.ws && conn.ws.readyState === WebSocket.OPEN) {
      try {
        conn.ws.send(JSON.stringify({ type: 'unpair', data: {} }));
      } catch (e) { /* ignore */ }
    }
    try {
      conn.ws?.close(1000, 'Unpaired');
    } catch (e) { /* ignore */ }
    this.pairedSockets.delete(secretHash);
    this.clearRoomPeers(`pair:${secretHash}`);
  },

  /**
   * Handle remote peer unpairing us
   */
  async handleRemoteUnpair(secretHash) {
    const record = this.pairedDevices?.get(secretHash);
    if (!record) return;

    this.pairedDevices.delete(secretHash);
    try {
      await deletePairedDevice(secretHash);
    } catch (e) {
      console.warn('[Pairing] Failed to delete unpaired device from IndexedDB:', e);
    }
    this.disconnectPairedRoom(secretHash, false);
    this.refreshPeerPairedBadges();
    this.renderPairedDevicesLists();
    ui.showToast(i18n.t('pairing.remoteUnpaired', { name: record.name }), 'info');
  },

  /**
   * Save a newly paired device (deduplicating any older pairing for the same deviceKey)
   */
  async persistPairedDevice(record) {
    // Replace any existing pairing record for the same deviceKey
    if (record.deviceKey) {
      for (const [oldHash, existing] of this.pairedDevices.entries()) {
        if (existing.deviceKey && existing.deviceKey === record.deviceKey && oldHash !== record.secretHash) {
          this.pairedDevices.delete(oldHash);
          this.disconnectPairedRoom(oldHash, false);
          try { await deletePairedDevice(oldHash); } catch (e) { /* ignore */ }
        }
      }
    }

    if (!this.pairedDevices.has(record.secretHash) && this.pairedDevices.size >= PAIRING.MAX_PAIRED_DEVICES) {
      ui.showToast(i18n.t('pairing.limitReached', { max: PAIRING.MAX_PAIRED_DEVICES }), 'warning');
      return false;
    }

    await savePairedDevice(record);
    this.pairedDevices.set(record.secretHash, record);
    this.connectPairedRoom(record.secretHash);
    this.refreshPeerPairedBadges();
    this.renderPairedDevicesLists();
    return true;
  },

  /**
   * Toggle auto-accept for a paired device
   */
  async togglePairedAutoAccept(secretHash, enabled) {
    const rec = this.pairedDevices?.get(secretHash);
    if (!rec) return;
    rec.autoAccept = !!enabled;
    try {
      await updatePairedDevice(secretHash, { autoAccept: !!enabled });
    } catch (e) {
      console.warn('[Pairing] Failed to update autoAccept in IndexedDB:', e);
    }
    this.renderPairedDevicesLists();
  },

  /**
   * Unpair a device locally and notify the peer over the paired room
   */
  async unpairDevice(secretHash) {
    const rec = this.pairedDevices?.get(secretHash);
    if (!rec) return;

    this.pairedDevices.delete(secretHash);
    try {
      await deletePairedDevice(secretHash);
    } catch (e) {
      console.warn('[Pairing] Failed to delete paired device:', e);
    }

    this.disconnectPairedRoom(secretHash, true);
    this.refreshPeerPairedBadges();
    this.renderPairedDevicesLists();
    ui.showToast(i18n.t('pairing.unpaired', { name: rec.name }), 'info');
  },

  /**
   * Update paired badges on all currently visible peer cards
   */
  refreshPeerPairedBadges() {
    for (const [peerId, peer] of this.peers.entries()) {
      const rec = this.getPairedDeviceForPeer(peer);
      peer.isPaired = !!rec;
      peer.secretHash = rec?.secretHash || null;
      ui.updatePeerPairedBadge(peerId, !!rec);
    }
  },

  // ===========================================================================
  // Pair Device Modal & Handshake Controller
  // ===========================================================================

  setupPairingModal() {
    const openBtn = document.getElementById('pairDeviceBtn');
    const mobileNavPair = document.getElementById('navPair');
    const emptyPairBtn = document.getElementById('emptyPairDevice');
    const closeBtn = document.getElementById('pairDeviceModalClose');
    const tabShow = document.getElementById('pairTabShow');
    const tabEnter = document.getElementById('pairTabEnter');
    const copyCodeBtn = document.getElementById('pairCopyCodeBtn');
    const refreshCodeBtn = document.getElementById('pairRefreshCodeBtn');
    const codeInput = document.getElementById('pairCodeInput');
    const connectBtn = document.getElementById('pairConnectBtn');
    const confirmBtn = document.getElementById('pairRequestConfirm');
    const rejectBtn = document.getElementById('pairRequestReject');
    const settingsPairBtn = document.getElementById('settingsPairDeviceBtn');
    const popoverPairBtn = document.getElementById('popoverPairDeviceBtn');

    openBtn?.addEventListener('click', () => this.openPairDeviceModal('show'));
    mobileNavPair?.addEventListener('click', () => {
      this.triggerHaptic('light');
      this.openPairDeviceModal('show');
    });
    emptyPairBtn?.addEventListener('click', () => {
      this.triggerHaptic('light');
      this.openPairDeviceModal('show');
    });
    settingsPairBtn?.addEventListener('click', () => {
      ui.hideModal('mobileSettingsModal');
      this.openPairDeviceModal('show');
    });
    popoverPairBtn?.addEventListener('click', () => {
      document.getElementById('settingsPopover')?.classList.remove('active');
      this.openPairDeviceModal('show');
    });

    closeBtn?.addEventListener('click', () => this.closePairDeviceModal());

    tabShow?.addEventListener('click', () => this.switchPairingTab('show'));
    tabEnter?.addEventListener('click', () => this.switchPairingTab('enter'));

    copyCodeBtn?.addEventListener('click', () => {
      const code = this.pairingSession?.code;
      if (!code) return;
      navigator.clipboard?.writeText(code).catch(() => {});
      const label = document.getElementById('pairCopyCodeText');
      if (label) {
        label.textContent = i18n.t('common.copied');
        setTimeout(() => {
          label.textContent = i18n.t('pairing.copyCode');
        }, 1800);
      }
      ui.showToast(i18n.t('pairing.codeCopied'), 'success');
    });

    refreshCodeBtn?.addEventListener('click', () => {
      this.startInitiatorPairing();
    });

    // Format 6-digit code input as "XXX XXX"
    codeInput?.addEventListener('input', (e) => {
      const digits = e.target.value.replace(/\D/g, '').slice(0, 6);
      e.target.value = formatPairingCode(digits);
    });

    codeInput?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        this.submitJoinerPairingCode();
      }
    });

    connectBtn?.addEventListener('click', () => this.submitJoinerPairingCode());
    confirmBtn?.addEventListener('click', () => this.confirmIncomingPairing());
    rejectBtn?.addEventListener('click', () => this.rejectIncomingPairing());

    // Register modal dismiss policy so Esc / backdrop cleans up ephemeral pairing WS
    ui.registerModal('pairDeviceModal', {
      onDismiss: () => this.closePairDeviceModal(),
    });
  },

  /**
   * Check URL for ?pair=XXXXXX QR scan parameter on startup
   */
  checkPairingUrlParam() {
    const params = new URLSearchParams(location.search);
    const pairParam = params.get('pair');
    if (!pairParam || !PAIRING.CODE_PATTERN.test(pairParam)) return;

    // Clean ?pair= from URL so reload doesn't re-trigger
    const cleanUrl = new URL(location.href);
    cleanUrl.searchParams.delete('pair');
    history.replaceState({}, '', cleanUrl.toString());

    this.openPairDeviceModal('enter', pairParam);
  },

  openPairDeviceModal(tab = 'show', prefillCode = '') {
    this.renderPairedDevicesLists();
    ui.showModal('pairDeviceModal');

    if (tab === 'enter') {
      this.switchPairingTab('enter');
      const input = document.getElementById('pairCodeInput');
      if (input) {
        input.value = prefillCode ? formatPairingCode(prefillCode) : '';
        input.focus();
      }
    } else {
      this.switchPairingTab('show');
    }
  },

  closePairDeviceModal() {
    this.cleanupPairingSession();
    ui.hideModal('pairDeviceModal');
  },

  cleanupPairingSession() {
    if (!this.pairingSession) return;
    if (this.pairingSession.timer) {
      clearInterval(this.pairingSession.timer);
    }
    if (this.pairingSession.ws) {
      this.pairingSession.ws.onclose = null;
      this.pairingSession.ws.onmessage = null;
      try { this.pairingSession.ws.close(1000, 'Modal closed'); } catch (e) { /* ignore */ }
    }
    this.pairingSession = null;
    this.hideIncomingPairRequest();
    this.setJoinerStatus('');
  },

  switchPairingTab(tab) {
    const tabShow = document.getElementById('pairTabShow');
    const tabEnter = document.getElementById('pairTabEnter');
    const panelShow = document.getElementById('pairPanelShow');
    const panelEnter = document.getElementById('pairPanelEnter');

    const isShow = tab === 'show';
    tabShow?.classList.toggle('active', isShow);
    tabShow?.setAttribute('aria-selected', isShow ? 'true' : 'false');
    tabEnter?.classList.toggle('active', !isShow);
    tabEnter?.setAttribute('aria-selected', !isShow ? 'true' : 'false');

    if (panelShow) panelShow.style.display = isShow ? 'flex' : 'none';
    if (panelEnter) panelEnter.style.display = isShow ? 'none' : 'flex';

    if (isShow) {
      if (!this.pairingSession || this.pairingSession.role !== 'initiator') {
        this.startInitiatorPairing();
      }
    } else {
      if (this.pairingSession && this.pairingSession.role === 'initiator') {
        this.cleanupPairingSession();
      }
      document.getElementById('pairCodeInput')?.focus();
    }
  },

  async startInitiatorPairing(retryCount = 0) {
    this.cleanupPairingSession();

    if (this.pairedDevices.size >= PAIRING.MAX_PAIRED_DEVICES) {
      ui.showToast(i18n.t('pairing.limitReached', { max: PAIRING.MAX_PAIRED_DEVICES }), 'warning');
      return;
    }

    const code = generateSixDigitCode();
    const codeDisplay = document.getElementById('pairCodeDisplay');
    const countdownEl = document.getElementById('pairCodeCountdown');
    const refreshBtn = document.getElementById('pairRefreshCodeBtn');

    if (codeDisplay) codeDisplay.textContent = formatPairingCode(code);
    if (countdownEl) countdownEl.textContent = i18n.t('common.connecting');
    if (refreshBtn) refreshBtn.style.display = 'none';

    // Ephemeral ECDH keypair so the 256-bit secret is encrypted end-to-end during handoff
    const ephemeralKeys = await crypto.subtle.generateKey(
      { name: 'ECDH', namedCurve: 'P-256' },
      true,
      ['deriveKey']
    );
    const exportedPub = cryptoManager.arrayBufferToBase64(
      await crypto.subtle.exportKey('spki', ephemeralKeys.publicKey)
    );
    const deviceKey = await cryptoManager.getDevicePublicKey();

    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${protocol}//${location.host}/ws?pairCode=${code}&pairRole=initiator`);

    const session = {
      role: 'initiator',
      code,
      ws,
      ephemeralKeys,
      expiresAt: Date.now() + PAIRING.CODE_TTL_MS,
      timer: null,
      pendingPeer: null,
    };
    this.pairingSession = session;

    ws.onopen = () => {
      if (this.pairingSession !== session) return;
      ws.send(JSON.stringify({
        type: 'pair-init',
        data: {
          name: this.deviceName,
          deviceType: this.deviceType,
          browserInfo: this.browserInfo,
          deviceKey,
          publicKey: exportedPub,
        }
      }));
    };

    ws.onmessage = async (event) => {
      if (this.pairingSession !== session) return;
      const msg = JSON.parse(event.data);

      if (msg.type === 'pair-ready') {
        session.expiresAt = msg.data?.expiresAt || (Date.now() + PAIRING.CODE_TTL_MS);
        this.renderPairingQRCode(code);
        this.startPairingCountdown(session);
        return;
      }

      if (msg.type === 'pair-request') {
        session.pendingPeer = msg.data;
        this.showIncomingPairRequest(msg.data);
        return;
      }

      if (msg.type === 'pair-complete') {
        const peerName = session.pendingPeer?.name || '';
        this.closePairDeviceModal();
        ui.showToast(i18n.t('pairing.pairedSuccess', { name: peerName }), 'success');
        return;
      }

      if (msg.type === 'error') {
        if (msg.error === 'PAIR_CODE_IN_USE' && retryCount < 3) {
          this.startInitiatorPairing(retryCount + 1);
          return;
        }
        if (msg.error === 'PAIR_CODE_EXPIRED') {
          this.handlePairingExpired();
          return;
        }
        ui.showToast(msg.message || i18n.t('pairing.failed'), 'error');
      }
    };

    ws.onclose = (event) => {
      if (this.pairingSession !== session) return;
      if (event.code === 4010) {
        this.handlePairingExpired();
      }
    };
  },

  renderPairingQRCode(code) {
    const canvas = document.getElementById('pairQRCode');
    if (!canvas) return;
    const url = new URL(location.origin + location.pathname);
    url.searchParams.set('pair', code);
    try {
      ui.generateQRCode(canvas, url.toString(), { size: 156 });
    } catch (e) {
      console.warn('[Pairing] Failed to generate QR code:', e);
    }
  },

  startPairingCountdown(session) {
    const countdownEl = document.getElementById('pairCodeCountdown');
    const update = () => {
      const remainingMs = Math.max(0, session.expiresAt - Date.now());
      const totalSec = Math.ceil(remainingMs / 1000);
      const mins = Math.floor(totalSec / 60);
      const secs = String(totalSec % 60).padStart(2, '0');
      if (countdownEl) {
        countdownEl.textContent = i18n.t('pairing.expiresIn', { time: `${mins}:${secs}` });
      }
      if (remainingMs <= 0) {
        this.handlePairingExpired();
      }
    };
    update();
    if (session.timer) clearInterval(session.timer);
    session.timer = setInterval(update, 1000);
  },

  handlePairingExpired() {
    if (this.pairingSession?.timer) {
      clearInterval(this.pairingSession.timer);
      this.pairingSession.timer = null;
    }
    const countdownEl = document.getElementById('pairCodeCountdown');
    const refreshBtn = document.getElementById('pairRefreshCodeBtn');
    if (countdownEl) countdownEl.textContent = i18n.t('pairing.codeExpired');
    if (refreshBtn) refreshBtn.style.display = 'inline-flex';
  },

  showIncomingPairRequest(peerData) {
    const banner = document.getElementById('pairRequestBanner');
    const nameEl = document.getElementById('pairRequestPeerName');
    const metaEl = document.getElementById('pairRequestPeerMeta');
    if (nameEl) nameEl.textContent = peerData?.name || i18n.t('deviceTypes.unknown');
    if (metaEl) metaEl.textContent = peerData?.browserInfo || i18n.t(`deviceTypes.${ui.normalizeDeviceType(peerData?.deviceType)}`);
    if (banner) banner.style.display = 'flex';
  },

  hideIncomingPairRequest() {
    const banner = document.getElementById('pairRequestBanner');
    if (banner) banner.style.display = 'none';
  },

  async confirmIncomingPairing() {
    const session = this.pairingSession;
    if (!session || session.role !== 'initiator' || !session.pendingPeer) return;
    if (!session.ws || session.ws.readyState !== WebSocket.OPEN) {
      ui.showToast(i18n.t('pairing.codeExpired'), 'error');
      return;
    }

    const peer = session.pendingPeer;
    const secret = generatePairingSecret();
    const secretHash = await derivePairedRoomHash(secret);

    let payload;
    if (peer.publicKey && session.ephemeralKeys?.privateKey) {
      payload = await encryptSecretWithEcdh(session.ephemeralKeys.privateKey, peer.publicKey, secret);
    } else {
      payload = { secret };
    }

    const saved = await this.persistPairedDevice({
      secretHash,
      secret,
      name: peer.name || i18n.t('deviceTypes.unknown'),
      deviceType: ui.normalizeDeviceType(peer.deviceType),
      browserInfo: peer.browserInfo || '',
      deviceKey: peer.deviceKey || '',
      autoAccept: false,
      pairedAt: Date.now(),
    });

    if (!saved) return;

    session.ws.send(JSON.stringify({
      type: 'pair-confirm',
      data: payload,
    }));
  },

  rejectIncomingPairing() {
    const session = this.pairingSession;
    if (!session || session.role !== 'initiator') return;
    if (session.ws && session.ws.readyState === WebSocket.OPEN) {
      session.ws.send(JSON.stringify({ type: 'pair-reject', data: {} }));
    }
    session.pendingPeer = null;
    this.hideIncomingPairRequest();
  },

  setJoinerStatus(text, isError = false) {
    const statusEl = document.getElementById('pairEnterStatus');
    if (!statusEl) return;
    statusEl.textContent = text;
    statusEl.classList.toggle('is-error', isError);
    statusEl.style.display = text ? 'block' : 'none';
  },

  async submitJoinerPairingCode() {
    const input = document.getElementById('pairCodeInput');
    const code = (input?.value || '').replace(/\D/g, '');
    if (!PAIRING.CODE_PATTERN.test(code)) {
      this.setJoinerStatus(i18n.t('pairing.invalidCodeFormat'), true);
      return;
    }

    if (this.pairedDevices.size >= PAIRING.MAX_PAIRED_DEVICES) {
      ui.showToast(i18n.t('pairing.limitReached', { max: PAIRING.MAX_PAIRED_DEVICES }), 'warning');
      return;
    }

    this.cleanupPairingSession();
    this.setJoinerStatus(i18n.t('pairing.waitingConfirmation'));

    const connectBtn = document.getElementById('pairConnectBtn');
    if (connectBtn) connectBtn.disabled = true;

    const ephemeralKeys = await crypto.subtle.generateKey(
      { name: 'ECDH', namedCurve: 'P-256' },
      true,
      ['deriveKey']
    );
    const exportedPub = cryptoManager.arrayBufferToBase64(
      await crypto.subtle.exportKey('spki', ephemeralKeys.publicKey)
    );
    const deviceKey = await cryptoManager.getDevicePublicKey();

    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${protocol}//${location.host}/ws?pairCode=${code}&pairRole=joiner`);

    const session = {
      role: 'joiner',
      code,
      ws,
      ephemeralKeys,
    };
    this.pairingSession = session;

    const resetBtn = () => {
      if (connectBtn) connectBtn.disabled = false;
    };

    ws.onopen = () => {
      if (this.pairingSession !== session) return;
      ws.send(JSON.stringify({
        type: 'pair-join',
        data: {
          name: this.deviceName,
          deviceType: this.deviceType,
          browserInfo: this.browserInfo,
          deviceKey,
          publicKey: exportedPub,
        }
      }));
    };

    ws.onmessage = async (event) => {
      if (this.pairingSession !== session) return;
      const msg = JSON.parse(event.data);

      if (msg.type === 'pair-confirmed') {
        resetBtn();
        try {
          const data = msg.data || {};
          let secret = data.secret;
          if (!secret && data.encryptedSecret && data.iv && data.publicKey) {
            secret = await decryptSecretWithEcdh(
              session.ephemeralKeys.privateKey,
              data.publicKey,
              data.encryptedSecret,
              data.iv
            );
          }
          if (!secret || !/^[a-f0-9]{64}$/i.test(secret)) {
            throw new Error('Invalid pairing secret');
          }
          const secretHash = await derivePairedRoomHash(secret);
          const saved = await this.persistPairedDevice({
            secretHash,
            secret,
            name: data.name || i18n.t('deviceTypes.unknown'),
            deviceType: ui.normalizeDeviceType(data.deviceType),
            browserInfo: data.browserInfo || '',
            deviceKey: data.deviceKey || '',
            autoAccept: false,
            pairedAt: Date.now(),
          });
          if (saved) {
            this.closePairDeviceModal();
            ui.showToast(i18n.t('pairing.pairedSuccess', { name: data.name || '' }), 'success');
          }
        } catch (e) {
          console.error('[Pairing] Failed to complete pairing:', e);
          this.setJoinerStatus(i18n.t('pairing.failed'), true);
        }
        return;
      }

      if (msg.type === 'pair-rejected') {
        resetBtn();
        this.setJoinerStatus(i18n.t('pairing.rejected'), true);
        return;
      }

      if (msg.type === 'error') {
        resetBtn();
        const errText = msg.error === 'PAIR_CODE_EXPIRED'
          ? i18n.t('pairing.codeExpired')
          : i18n.t('pairing.codeInvalid');
        this.setJoinerStatus(errText, true);
      }
    };

    ws.onerror = () => {
      if (this.pairingSession !== session) return;
      resetBtn();
      this.setJoinerStatus(i18n.t('errors.connectionFailed'), true);
    };

    ws.onclose = () => {
      if (this.pairingSession !== session) return;
      resetBtn();
    };
  },

  // ===========================================================================
  // Paired Devices Management UI (Modal + Desktop Popover + Mobile Settings)
  // ===========================================================================

  getPairedDevicesList() {
    if (!this.pairedDevices) return [];
    return Array.from(this.pairedDevices.values())
      .sort((a, b) => (b.pairedAt || 0) - (a.pairedAt || 0));
  },

  renderPairedDevicesLists() {
    const devices = this.getPairedDevicesList();

    // Update count heading in Pair Device modal
    const modalCount = document.getElementById('pairModalDevicesCount');
    if (modalCount) {
      modalCount.textContent = i18n.t('pairing.pairedDevicesCount', { count: devices.length });
    }

    const targets = [
      { id: 'pairModalDevicesList', emptyClass: 'paired-empty', compact: false },
      { id: 'popoverPairedDevicesList', emptyClass: 'settings-popover-empty', compact: true },
      { id: 'mobilePairedDevicesList', emptyClass: 'trusted-empty', compact: false },
    ];

    for (const target of targets) {
      const container = document.getElementById(target.id);
      if (!container) continue;

      if (devices.length === 0) {
        container.innerHTML = `<p class="${target.emptyClass}" data-i18n="pairing.noPairedDevices">${i18n.t('pairing.noPairedDevices')}</p>`;
        continue;
      }

      container.innerHTML = devices.map((device) => {
        const dt = ui.normalizeDeviceType(device.deviceType);
        const icon = Object.hasOwn(ui.deviceIcons, dt) ? ui.deviceIcons[dt] : ui.deviceIcons.desktop;
        const meta = device.browserInfo ? ` (${ui.escapeHtml(device.browserInfo)})` : '';
        return `
          <div class="paired-device-row${target.compact ? ' compact' : ''}" data-secret-hash="${ui.escapeHtml(device.secretHash)}">
            <div class="paired-device-info">
              <span class="paired-device-icon ${dt}">${icon}</span>
              <span class="paired-device-label" title="${ui.escapeHtml(device.name)}${meta}">
                <span class="paired-device-name">${ui.escapeHtml(device.name)}</span>${meta ? `<span class="paired-device-meta">${meta}</span>` : ''}
              </span>
            </div>
            <div class="paired-device-controls">
              <label class="paired-auto-accept" title="${i18n.t('pairing.autoAcceptHint')}">
                <span class="paired-auto-accept-label">${i18n.t('pairing.autoAccept')}</span>
                <input type="checkbox" class="paired-auto-accept-input" data-secret-hash="${ui.escapeHtml(device.secretHash)}" ${device.autoAccept ? 'checked' : ''}>
                <span class="paired-toggle-track"></span>
              </label>
              <button type="button" class="btn-unpair" data-secret-hash="${ui.escapeHtml(device.secretHash)}" title="${i18n.t('pairing.unpair')}" aria-label="${i18n.t('pairing.unpair')}">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <path d="M18 6L6 18M6 6l12 12"/>
                </svg>
              </button>
            </div>
          </div>
        `;
      }).join('');

      container.querySelectorAll('.paired-auto-accept-input').forEach((input) => {
        input.addEventListener('change', (e) => {
          const hash = e.currentTarget.dataset.secretHash;
          this.togglePairedAutoAccept(hash, e.currentTarget.checked);
        });
      });

      container.querySelectorAll('.btn-unpair').forEach((btn) => {
        btn.addEventListener('click', async (e) => {
          const hash = e.currentTarget.dataset.secretHash;
          const dev = this.pairedDevices.get(hash);
          if (!dev) return;

          const confirmed = await ui.showConfirmDialog({
            title: i18n.t('pairing.unpair'),
            message: i18n.t('pairing.confirmUnpair', { name: ui.escapeHtml(dev.name) }),
            confirmText: i18n.t('pairing.unpair'),
            cancelText: i18n.t('common.cancel'),
            type: 'warning',
          });

          if (confirmed) {
            await this.unpairDevice(hash);
          }
        });
      });
    }
  },
};
