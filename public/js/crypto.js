import { debugLog } from './logger.js';

/**
 * CloudDrop - End-to-End Encryption Module
 * Implements ECDH key exchange + AES-256-GCM encryption
 */

// =============================================================================
// 设备身份 IndexedDB 存储（CryptoKey 可结构化克隆且保持不可导出）
// =============================================================================
const IDENTITY_DB_NAME = 'clouddrop-identity';
const IDENTITY_DB_VERSION = 2;
const PAIRED_DEVICES_STORE = 'paired_devices';
let identityDbPromise = null;

// 复用单一 TextEncoder，避免每个分块重复分配实例
const textEncoder = new TextEncoder();

/**
 * 将 AAD 规范化为 WebCrypto 可接受的 BufferSource（或 undefined）。
 * - null / undefined -> undefined（调用方据此省略 additionalData 以兼容 Safari）
 * - string -> UTF-8 Uint8Array
 * - BufferSource -> 原样透传
 * @param {string | BufferSource | null | undefined} aad
 * @returns {BufferSource | undefined}
 */
function encodeAad(aad) {
  if (aad === undefined || aad === null) return undefined;
  return typeof aad === 'string' ? textEncoder.encode(aad) : aad;
}

function openIdentityDb() {
  if (identityDbPromise) return identityDbPromise;
  identityDbPromise = new Promise((resolve, reject) => {
    try {
      const req = indexedDB.open(IDENTITY_DB_NAME, IDENTITY_DB_VERSION);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains('keys')) {
          req.result.createObjectStore('keys');
        }
        if (!req.result.objectStoreNames.contains(PAIRED_DEVICES_STORE)) {
          req.result.createObjectStore(PAIRED_DEVICES_STORE, { keyPath: 'secretHash' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('identity db open failed'));
    } catch (e) {
      reject(e);
    }
  });
  return identityDbPromise;
}

async function idbGet(key) {
  const db = await openIdentityDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('keys', 'readonly');
    const req = tx.objectStore('keys').get(key);
    req.onsuccess = () => resolve(req.result ?? null);
    req.onerror = () => reject(req.error);
  });
}

async function idbPut(key, value) {
  const db = await openIdentityDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('keys', 'readwrite');
    tx.objectStore('keys').put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

// =============================================================================
// Paired Devices IndexedDB Storage (room_secrets model)
// =============================================================================

/**
 * Generate a 256-bit cryptographically random pairing secret (64 hex chars)
 * @returns {string}
 */
export function generatePairingSecret() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Derive a deterministic 32-char hex paired room hash from a 256-bit secret.
 * Sent as ?pairRoom=<hash> so the plaintext secret never leaves the paired devices.
 * @param {string} secret
 * @returns {Promise<string>}
 */
export async function derivePairedRoomHash(secret) {
  const data = new TextEncoder().encode(`clouddrop-pair:${secret}`);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hashBuffer))
    .slice(0, 16)
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Load all paired device records from IndexedDB
 * @returns {Promise<Array<object>>}
 */
export async function getAllPairedDevices() {
  const db = await openIdentityDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(PAIRED_DEVICES_STORE, 'readonly');
    const req = tx.objectStore(PAIRED_DEVICES_STORE).getAll();
    req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
    req.onerror = () => reject(req.error);
  });
}

/**
 * Save or overwrite a paired device record in IndexedDB
 * @param {object} record
 * @returns {Promise<void>}
 */
export async function savePairedDevice(record) {
  const db = await openIdentityDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(PAIRED_DEVICES_STORE, 'readwrite');
    tx.objectStore(PAIRED_DEVICES_STORE).put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/**
 * Partially update a paired device record in IndexedDB
 * @param {string} secretHash
 * @param {object} patch
 * @returns {Promise<object|null>}
 */
export async function updatePairedDevice(secretHash, patch) {
  const db = await openIdentityDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(PAIRED_DEVICES_STORE, 'readwrite');
    const store = tx.objectStore(PAIRED_DEVICES_STORE);
    const getReq = store.get(secretHash);
    let updated = null;
    getReq.onsuccess = () => {
      if (!getReq.result) return;
      updated = { ...getReq.result, ...patch, secretHash };
      store.put(updated);
    };
    tx.oncomplete = () => resolve(updated);
    tx.onerror = () => reject(tx.error);
  });
}

/**
 * Delete a paired device record from IndexedDB
 * @param {string} secretHash
 * @returns {Promise<void>}
 */
export async function deletePairedDevice(secretHash) {
  const db = await openIdentityDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(PAIRED_DEVICES_STORE, 'readwrite');
    tx.objectStore(PAIRED_DEVICES_STORE).delete(secretHash);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export const IDENTITY_CHALLENGE_DOMAIN = 'clouddrop-id-v2';
export const ECDH_KEY_SIGNATURE_DOMAIN = 'ecdh-key-v1';

/**
 * 构建带域分隔的临时 ECDH 公钥签名原文：
 * 绑定房间号、发送方 peerId 和 Base64 SPKI 格式的临时 ECDH 公钥。
 * 任一必填字段缺失或包含分隔符 ':' 时 fail-closed 返回 null。
 */
export function buildEcdhKeySignaturePayload(roomCode, senderPeerId, publicKeyBase64) {
  const fields = [roomCode, senderPeerId, publicKeyBase64];
  for (const field of fields) {
    if (typeof field !== 'string' || !field || field.includes(':')) {
      return null;
    }
  }
  return `${ECDH_KEY_SIGNATURE_DOMAIN}:${roomCode}:${senderPeerId}:${publicKeyBase64}`;
}

/**
 * 构建带域分隔的身份挑战签名原文：
 * 绑定双方服务端分配的 peerId、双方持久设备公钥、挑战 nonce，以及（建立后）双方 ECDH 会话公钥。
 * 任一必填字段缺失或包含分隔符 '|' 时 fail-closed 返回 null。
 */
export function buildIdentityChallengeTranscript({
  responderPeerId,
  challengerPeerId,
  responderDeviceKey,
  challengerDeviceKey,
  nonce,
  responderEcdhKey = '',
  challengerEcdhKey = '',
} = {}) {
  const required = [
    responderPeerId,
    challengerPeerId,
    responderDeviceKey,
    challengerDeviceKey,
    nonce,
  ];
  for (const field of required) {
    if (typeof field !== 'string' || !field || field.includes('|')) {
      return null;
    }
  }
  const optional = [responderEcdhKey, challengerEcdhKey];
  for (const field of optional) {
    if (typeof field !== 'string' || field.includes('|')) {
      return null;
    }
  }
  return [
    IDENTITY_CHALLENGE_DOMAIN,
    responderPeerId,
    challengerPeerId,
    responderDeviceKey,
    challengerDeviceKey,
    nonce,
    responderEcdhKey,
    challengerEcdhKey,
  ].join('|');
}

export class CryptoManager {
  constructor() {
    this.keyPair = null;
    this._keyPairPromise = null;
    this.sharedSecrets = new Map(); // peerId -> CryptoKey
    this.roomKey = null; // Room-level encryption key (derived from password)
    this.roomPasswordSet = false; // Flag to track if room password is set
    this.identityKeyPair = null; // 持久设备身份密钥（ECDSA，防伪造信任）
    this._identityKeyPairPromise = null;
    this._devicePublicKeyCache = null;
    this._devicePublicKeyPromise = null;
    this.identityPersistent = false; // 身份密钥是否成功持久化到 IndexedDB
    this.peerPublicKeys = new Map(); // peerId -> base64 SPKI（安全码计算）
    this.pairedRoomPeerIds = new Set(); // peerIds connected via paired secret rooms (no manual room password layer)
  }

  /**
   * Mark whether a peer is communicating over a paired secret room.
   * Paired rooms retain ECDH + AES-256-GCM encryption without applying an unrelated manual room password.
   */
  setPeerPairedRoom(peerId, isPairedRoom) {
    if (isPairedRoom) {
      this.pairedRoomPeerIds.add(peerId);
    } else {
      this.pairedRoomPeerIds.delete(peerId);
    }
  }

  /**
   * Generate ECDH key pair for this session
   */
  async generateKeyPair() {
    if (this.keyPair) return this.keyPair;
    if (this._keyPairPromise) return this._keyPairPromise;

    this._keyPairPromise = crypto.subtle.generateKey(
      {
        name: 'ECDH',
        namedCurve: 'P-256'
      },
      true, // extractable
      ['deriveKey', 'deriveBits']
    ).then((keyPair) => {
      this.keyPair = keyPair;
      return keyPair;
    }).finally(() => {
      this._keyPairPromise = null;
    });

    return this._keyPairPromise;
  }

  /**
   * Export public key for sharing with peers
   * @returns {Promise<string>} Base64-encoded public key
   */
  async exportPublicKey() {
    const keyPair = this.keyPair || await this.generateKeyPair();
    const exported = await crypto.subtle.exportKey('spki', keyPair.publicKey);
    return this.arrayBufferToBase64(exported);
  }

  /**
   * Import peer's public key and derive shared secret
   * @param {string} peerId - Peer identifier
   * @param {string} publicKeyBase64 - Base64-encoded public key
   * @param {{ reset?: boolean }} [options] - Set reset: true to explicitly replace an existing key
   */
  async importPeerPublicKey(peerId, publicKeyBase64, options = {}) {
    const reset = Boolean(options && options.reset);
    const existingKey = this.peerPublicKeys.get(peerId);

    if (existingKey && existingKey !== publicKeyBase64 && !reset) {
      throw new Error(`Refusing to overwrite existing ECDH public key for peer: ${peerId}`);
    }

    if (existingKey && existingKey === publicKeyBase64 && this.sharedSecrets.has(peerId) && !reset) {
      return this.sharedSecrets.get(peerId);
    }

    const keyPair = this.keyPair || await this.generateKeyPair();
    const publicKeyBuffer = this.base64ToArrayBuffer(publicKeyBase64);

    const peerPublicKey = await crypto.subtle.importKey(
      'spki',
      publicKeyBuffer,
      {
        name: 'ECDH',
        namedCurve: 'P-256'
      },
      false,
      []
    );

    // Derive shared secret using ECDH
    const sharedSecret = await crypto.subtle.deriveKey(
      {
        name: 'ECDH',
        public: peerPublicKey
      },
      keyPair.privateKey,
      {
        name: 'AES-GCM',
        length: 256
      },
      false,
      ['encrypt', 'decrypt']
    );

    // Re-check after async crypto ops to prevent concurrent overwrite races
    const currentKey = this.peerPublicKeys.get(peerId);
    if (currentKey && currentKey !== publicKeyBase64 && !reset) {
      throw new Error(`Refusing to overwrite existing ECDH public key for peer: ${peerId}`);
    }

    this.peerPublicKeys.set(peerId, publicKeyBase64);
    this.sharedSecrets.set(peerId, sharedSecret);
    return sharedSecret;
  }

  /**
   * 获取对端 ECDH 公钥（原始 base64，用于安全码计算）
   */
  getPeerPublicKey(peerId) {
    return this.peerPublicKeys.get(peerId) || null;
  }

  /**
   * 快速提示码（8 位十六进制，32 bit）：主界面展示，仅用于发现普通连接错误，
   * 不是强安全验证。强验证请用 computeFullVerification。
   * 与完整验证使用同一摘要（ECDH + 持久身份），保证两处展示一致。
   */
  async computeSafetyCode(peerId, peerDeviceKey = null) {
    const full = await this.computeFullVerification(peerId, peerDeviceKey);
    return full ? full.quick : null;
  }

  /**
   * 验证摘要：双方 ECDH 公钥 + 双方持久设备公钥 排序后 SHA-256。
   * 绑定持久身份：信令中间人即使保持 ECDH 一致，替换 deviceKey 也会破坏一致性。
   */
  async _computeVerificationDigest(peerId, peerDeviceKey = null) {
    const peerKey = this.peerPublicKeys.get(peerId);
    if (!peerKey) return null;

    const myKey = await this.exportPublicKey();
    const myDeviceKey = await this.getDevicePublicKey();

    // ECDH 与设备身份一起绑定：任一层被中间人替换都会破坏一致性
    const ecdhParts = [myKey, peerKey].sort();
    const identityParts = [myDeviceKey, peerDeviceKey || ''].sort();
    const hashBuffer = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(ecdhParts.join('|') + '||' + identityParts.join('|'))
    );
    return new Uint8Array(hashBuffer);
  }

  /**
   * 完整验证信息（快速码 + 完整指纹，不含安全词——词表按需动态加载）
   * - quick: 8 位快速码
   * - fingerprint: 完整 64 位十六进制指纹（扫码/精确核对 + pin 信任）
   * @param {string} peerId - ECDH 密钥对应的 peerId
   * @param {string|null} peerDeviceKey - 对端持久设备公钥（join 携带）
   */
  async computeFullVerification(peerId, peerDeviceKey = null) {
    const bytes = await this._computeVerificationDigest(peerId, peerDeviceKey);
    if (!bytes) return null;

    const fingerprint = Array.from(bytes)
      .map(x => x.toString(16).padStart(2, '0')).join('').toUpperCase();

    return {
      quick: fingerprint.slice(0, 8),
      fingerprint
    };
  }

  /**
   * 安全词（6 词 = 66 bit，多语言常用词，人工口头核对）。
   * 词表约 58KB(gzip)，动态加载不拖慢首屏。
   * @param {string} peerId - ECDH 密钥对应的 peerId
   * @param {string|null} peerDeviceKey - 对端持久设备公钥
   * @param {string} locale - 界面语言（无对应词表回退英文）
   */
  async computeSafetyWords(peerId, peerDeviceKey = null, locale = 'en') {
    const bytes = await this._computeVerificationDigest(peerId, peerDeviceKey);
    if (!bytes) return null;

    const { wordsFromDigest } = await import('./sasWords.js');
    return wordsFromDigest(bytes, 6, locale);
  }

  /**
   * Build Safari-safe AES-GCM algorithm parameters
   * @param {Uint8Array} iv - Initialization vector
   * @param {string|BufferSource} [additionalData] - Optional AAD
   * @returns {AesGcmParams}
   */
  _buildAesGcmParams(iv, additionalData) {
    // AAD 必须是 BufferSource；字符串统一转 UTF-8 字节
    const aad = encodeAad(additionalData);

    // Safari 兼容：additionalData 为 undefined 时不能出现在参数对象里，
    // 否则抛 "AeadParams: additionalData: Not a BufferSource"
    const params = { name: 'AES-GCM', iv };
    if (aad !== undefined) {
      params.additionalData = aad;
    }
    return params;
  }

  /**
   * Encrypt data for a specific peer
   * @param {string} peerId - Target peer ID
   * @param {ArrayBuffer} data - Data to encrypt
   * @returns {Promise<{encrypted: ArrayBuffer, iv: Uint8Array}>}
   */
  async encrypt(peerId, data, additionalData) {
    const sharedKey = this.sharedSecrets.get(peerId);
    if (!sharedKey) {
      throw new Error(`No shared key for peer: ${peerId}`);
    }

    // Generate random IV for each encryption
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const params = this._buildAesGcmParams(iv, additionalData);

    const encrypted = await crypto.subtle.encrypt(params, sharedKey, data);

    return { encrypted, iv };
  }

  /**
   * Decrypt data from a specific peer
   * @param {string} peerId - Source peer ID
   * @param {ArrayBuffer} encryptedData - Encrypted data
   * @param {Uint8Array} iv - Initialization vector
   * @returns {Promise<ArrayBuffer>}
   */
  async decrypt(peerId, encryptedData, iv, additionalData) {
    const sharedKey = this.sharedSecrets.get(peerId);
    if (!sharedKey) {
      throw new Error(`No shared key for peer: ${peerId}`);
    }

    const params = this._buildAesGcmParams(iv, additionalData);

    const decrypted = await crypto.subtle.decrypt(params, sharedKey, encryptedData);

    return decrypted;
  }

  /**
   * Encrypt a file chunk with metadata (dual-layer encryption)
   * Layer 1: Room key encryption (if password is set)
   * Layer 2: Peer-to-peer ECDH encryption
   * @param {string} peerId - Target peer ID
   * @param {ArrayBuffer} chunk - File chunk data
   * @returns {Promise<ArrayBuffer>} Encrypted chunk with IVs prepended
   */
  async encryptChunk(peerId, chunk, aad) {
    let data = chunk;
    let roomIv = null;
    const aadBytes = encodeAad(aad);

    // Layer 1: Room-level encryption (if password is set and peer is in the manual room)
    // AAD 同样绑定 room 层：主动信令 MITM 无法把内层密文换序重封装
    const useRoomLayer = this.hasRoomPassword() && !this.pairedRoomPeerIds.has(peerId);
    if (useRoomLayer) {
      const roomEncrypted = await this.encryptWithRoomKey(data, aadBytes);
      data = roomEncrypted.encrypted;
      roomIv = roomEncrypted.iv;
    }

    // Layer 2: Peer-to-peer encryption（AAD 绑定分块元数据，防换序/替换）
    const { encrypted, iv: peerIv } = await this.encrypt(peerId, data, aadBytes);

    // Format: [room_iv_length (1 byte)][room_iv (0 or 12 bytes)][peer_iv (12 bytes)][encrypted_data]
    const roomIvLength = roomIv ? roomIv.length : 0;
    const result = new Uint8Array(1 + roomIvLength + peerIv.length + encrypted.byteLength);

    result[0] = roomIvLength; // Store room IV length
    let offset = 1;

    if (roomIv) {
      result.set(roomIv, offset);
      offset += roomIv.length;
    }

    result.set(peerIv, offset);
    offset += peerIv.length;

    result.set(new Uint8Array(encrypted), offset);

    return result.buffer;
  }

  /**
   * Encrypt text message (E2EE)
   * @param {string} peerId - Target peer ID
   * @param {string} text - Text to encrypt
   * @returns {Promise<string>} Base64-encoded encrypted package
   */
  async encryptText(peerId, text) {
    const encoder = new TextEncoder();
    const buffer = encoder.encode(text);
    const encrypted = await this.encryptChunk(peerId, buffer);
    return this.arrayBufferToBase64(encrypted);
  }

  /**
   * Decrypt a file chunk with prepended IVs (dual-layer decryption)
   * Layer 1: Peer-to-peer ECDH decryption
   * Layer 2: Room key decryption (if password is set)
   * @param {string} peerId - Source peer ID
   * @param {ArrayBuffer} data - Data with IVs prepended
   * @returns {Promise<ArrayBuffer>} Decrypted chunk
   */
  async decryptChunk(peerId, data, aad) {
    const dataArray = ArrayBuffer.isView(data)
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : new Uint8Array(data);

    // Parse format: [room_iv_length (1 byte)][room_iv (0 or 12 bytes)][peer_iv (12 bytes)][encrypted_data (含 GCM tag)]
    if (dataArray.length < 1 + 12 + 16) {
      throw new Error('Invalid chunk frame');
    }

    const roomIvLength = dataArray[0];
    if (roomIvLength !== 0 && roomIvLength !== 12) {
      throw new Error('Invalid room IV length');
    }

    let offset = 1;
    let roomIv = null;
    if (roomIvLength > 0) {
      if (1 + roomIvLength + 12 + 16 > dataArray.length) {
        throw new Error('Invalid chunk frame');
      }
      roomIv = dataArray.subarray(offset, offset + roomIvLength);
      offset += roomIvLength;
    }

    const peerIv = dataArray.subarray(offset, offset + 12);
    offset += 12;

    const encrypted = dataArray.subarray(offset);
    if (encrypted.length < 16) {
      throw new Error('Invalid chunk frame');
    }

    // 加密降级防护：密码房间必须带 room 层，非密码房间（含配对房间）不得出现 room 层。
    // 否则信令中间人可注入仅 ECDH 层的数据绕过房间加密。
    const hasRoomKey = this.hasRoomPassword() && !this.pairedRoomPeerIds.has(peerId);
    if (hasRoomKey && roomIvLength !== 12) {
      throw new Error('Missing room encryption layer');
    }
    if (!hasRoomKey && roomIvLength !== 0) {
      throw new Error('Unexpected room encryption layer');
    }

    const aadBytes = encodeAad(aad);

    // Layer 1: Peer-to-peer decryption（AAD 绑定，防换序/替换）
    let decrypted = await this.decrypt(peerId, encrypted, peerIv, aadBytes);

    // Layer 2: Room-level decryption (if password is set)
    // 同一 AAD 绑定 room 层，换序/替换内层密文会解密失败
    if (hasRoomKey && roomIv) {
      decrypted = await this.decryptWithRoomKey(decrypted, roomIv, aadBytes);
    }

    return decrypted;
  }

  /**
   * Decrypt text message (E2EE)
   * @param {string} peerId - Source peer ID
   * @param {string} base64Data - Base64-encoded encrypted package
   * @returns {Promise<string>} Decrypted text
   */
  async decryptText(peerId, base64Data) {
    const buffer = this.base64ToArrayBuffer(base64Data);
    const decryptedBuffer = await this.decryptChunk(peerId, buffer);
    const decoder = new TextDecoder();
    return decoder.decode(decryptedBuffer);
  }

  /**
   * Remove peer's shared secret (cleanup)
   * @param {string} peerId - Peer identifier
   */
  removePeer(peerId) {
    this.sharedSecrets.delete(peerId);
    this.peerPublicKeys.delete(peerId);
    this.pairedRoomPeerIds.delete(peerId);
  }

  /**
   * Check if we have a shared secret with a peer
   * @param {string} peerId - Peer identifier
   * @returns {boolean}
   */
  hasSharedSecret(peerId) {
    return this.sharedSecrets.has(peerId);
  }

  // ============================================
  // 持久设备身份（防伪造信任）
  // ============================================

  /**
   * 获取或创建设备身份密钥对（ECDSA P-256，不可导出，持久化在 IndexedDB）
   */
  async getOrCreateIdentityKeyPair() {
    if (this.identityKeyPair) return this.identityKeyPair;
    if (this._identityKeyPairPromise) return this._identityKeyPairPromise;

    this._identityKeyPairPromise = (async () => {
      // 尝试从 IndexedDB 恢复持久身份
      try {
        const stored = await idbGet('device-identity');
        if (stored) {
          this.identityKeyPair = stored;
          this.identityPersistent = true;
          return this.identityKeyPair;
        }
      } catch (e) {
        // IndexedDB 不可用：使用会话级身份
      }

      const generated = await crypto.subtle.generateKey(
        { name: 'ECDSA', namedCurve: 'P-256' },
        false, // 不可导出
        ['sign', 'verify']
      );
      this.identityKeyPair = generated;

      try {
        await idbPut('device-identity', generated);
        this.identityPersistent = true;
      } catch (e) {
        // 持久化失败：身份随会话变化，信任回退到旧指纹
        console.warn('[Crypto] 设备身份无法持久化，信任验证回退到旧逻辑');
      }

      return this.identityKeyPair;
    })().finally(() => {
      this._identityKeyPairPromise = null;
    });

    return this._identityKeyPairPromise;
  }

  /**
   * 同步获取已预热缓存的设备公钥（若尚未完成预热返回 null）
   */
  getCachedDevicePublicKey() {
    return this._devicePublicKeyCache;
  }

  /**
   * 设备公钥（SPKI base64），随 join 消息广播给房间内其他设备
   */
  async getDevicePublicKey() {
    if (this._devicePublicKeyCache) return this._devicePublicKeyCache;
    if (this._devicePublicKeyPromise) return this._devicePublicKeyPromise;

    this._devicePublicKeyPromise = (async () => {
      const keyPair = await this.getOrCreateIdentityKeyPair();
      const exported = await crypto.subtle.exportKey('spki', keyPair.publicKey);
      this._devicePublicKeyCache = this.arrayBufferToBase64(exported);
      return this._devicePublicKeyCache;
    })().finally(() => {
      this._devicePublicKeyPromise = null;
    });

    return this._devicePublicKeyPromise;
  }

  /**
   * 对挑战 payload 签名（证明持有设备私钥）
   */
  async signIdentityChallenge(payload) {
    const keyPair = await this.getOrCreateIdentityKeyPair();
    const signature = await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      keyPair.privateKey,
      new TextEncoder().encode(payload)
    );
    return this.arrayBufferToBase64(signature);
  }

  /**
   * 用对方设备公钥验证签名
   */
  async verifyIdentityChallenge(publicKeyBase64, payload, signatureBase64) {
    const publicKey = await crypto.subtle.importKey(
      'spki',
      this.base64ToArrayBuffer(publicKeyBase64),
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify']
    );
    return crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      publicKey,
      this.base64ToArrayBuffer(signatureBase64),
      new TextEncoder().encode(payload)
    );
  }

  /**
   * 用持久设备身份私钥对临时 ECDH 公钥签名（绑定房间号与发送方 peerId）
   * @param {string} roomCode - 当前房间号
   * @param {string} senderPeerId - 发送方 peerId
   * @param {string|null} [publicKeyBase64] - 可选，默认导出本端 ECDH 公钥
   * @returns {Promise<string>} Base64 ECDSA 签名
   */
  async signEphemeralPublicKey(roomCode, senderPeerId, publicKeyBase64 = null) {
    const keyBase64 = publicKeyBase64 || await this.exportPublicKey();
    const payload = buildEcdhKeySignaturePayload(roomCode, senderPeerId, keyBase64);
    if (!payload) {
      throw new Error('Invalid parameters for ephemeral ECDH key signature');
    }
    return this.signIdentityChallenge(payload);
  }

  /**
   * 用对端持久设备公钥验证临时 ECDH 公钥签名（fail-closed）
   * @param {string} devicePublicKeyBase64 - 对端持久设备公钥（SPKI Base64）
   * @param {string} roomCode - 当前房间号
   * @param {string} senderPeerId - 发送方 peerId
   * @param {string} publicKeyBase64 - 对端临时 ECDH 公钥（SPKI Base64）
   * @param {string} signatureBase64 - Base64 ECDSA 签名
   * @returns {Promise<boolean>}
   */
  async verifyEphemeralPublicKey(
    devicePublicKeyBase64,
    roomCode,
    senderPeerId,
    publicKeyBase64,
    signatureBase64
  ) {
    if (
      typeof devicePublicKeyBase64 !== 'string' || !devicePublicKeyBase64 ||
      typeof signatureBase64 !== 'string' || !signatureBase64
    ) {
      return false;
    }

    const payload = buildEcdhKeySignaturePayload(roomCode, senderPeerId, publicKeyBase64);
    if (!payload) {
      return false;
    }

    try {
      return Boolean(await this.verifyIdentityChallenge(devicePublicKeyBase64, payload, signatureBase64));
    } catch (e) {
      return false;
    }
  }

  /**
   * 身份密钥是否已持久化（决定信任指纹策略）
   */
  isIdentityPersistent() {
    return this.identityPersistent;
  }

  // ============================================
  // Room-Level Encryption (Password-Based)
  // ============================================

  /**
   * Derive a room encryption key from password using PBKDF2
   * @param {string} password - Room password
   * @param {string} roomCode - Room code (used as salt)
   * @returns {Promise<CryptoKey>} Derived AES-GCM key
   */
  async deriveRoomKeyFromPassword(password, roomCode) {
    // Encode password and room code (room code acts as salt)
    const encoder = new TextEncoder();
    const passwordBuffer = encoder.encode(password);
    const saltBuffer = encoder.encode(`clouddrop-room-${roomCode}`);

    // Import password as key material
    const keyMaterial = await crypto.subtle.importKey(
      'raw',
      passwordBuffer,
      'PBKDF2',
      false,
      ['deriveKey']
    );

    // Derive AES-GCM key using PBKDF2 (100,000 iterations for security)
    const roomKey = await crypto.subtle.deriveKey(
      {
        name: 'PBKDF2',
        salt: saltBuffer,
        iterations: 100000,
        hash: 'SHA-256'
      },
      keyMaterial,
      {
        name: 'AES-GCM',
        length: 256
      },
      false,
      ['encrypt', 'decrypt']
    );

    return roomKey;
  }

  /**
   * Set room password and derive encryption key
   * @param {string} password - Room password
   * @param {string} roomCode - Room code
   */
  async setRoomPassword(password, roomCode) {
    if (!password || !roomCode) {
      throw new Error('Password and room code are required');
    }

    this.roomKey = await this.deriveRoomKeyFromPassword(password, roomCode);
    this.roomPasswordSet = true;
    debugLog('[Crypto] Room password set, encryption enabled');
  }

  /**
   * Clear room password and key
   */
  clearRoomPassword() {
    this.roomKey = null;
    this.roomPasswordSet = false;
    debugLog('[Crypto] Room password cleared');
  }

  /**
   * Check if room password is set
   * @returns {boolean}
   */
  hasRoomPassword() {
    return this.roomPasswordSet && this.roomKey !== null;
  }

  /**
   * Encrypt data with room key (first encryption layer)
   * @param {ArrayBuffer} data - Data to encrypt
   * @returns {Promise<{encrypted: ArrayBuffer, iv: Uint8Array}>}
   */
  async encryptWithRoomKey(data, aad) {
    if (!this.hasRoomPassword()) {
      // No room password, return data as-is
      return { encrypted: data, iv: null };
    }

    // Generate random IV
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const params = this._buildAesGcmParams(iv, aad);

    const encrypted = await crypto.subtle.encrypt(params, this.roomKey, data);

    return { encrypted, iv };
  }

  /**
   * Decrypt data with room key (first decryption layer)
   * @param {ArrayBuffer} encryptedData - Encrypted data
   * @param {Uint8Array} iv - Initialization vector
   * @returns {Promise<ArrayBuffer>}
   */
  async decryptWithRoomKey(encryptedData, iv, aad) {
    if (!this.hasRoomPassword()) {
      // No room password, return data as-is
      return encryptedData;
    }

    if (!iv) {
      throw new Error('IV is required for room key decryption');
    }

    const params = this._buildAesGcmParams(iv, aad);

    const decrypted = await crypto.subtle.decrypt(params, this.roomKey, encryptedData);

    return decrypted;
  }

  /**
   * Generate password hash for server verification (SHA-256)
   * @param {string} password - Room password
   * @param {string} roomCode - Room code (used as salt)
   * @returns {Promise<string>} Hex-encoded hash
   */
  async hashPasswordForServer(password, roomCode) {
    const data = new TextEncoder().encode(`${password}:${roomCode}:clouddrop`);
    return this.hash(data);
  }

  // ============================================
  // Utility Methods
  // ============================================

  /**
   * Convert ArrayBuffer to Base64 string (chunked for large payloads)
   */
  arrayBufferToBase64(buffer) {
    const bytes = new Uint8Array(buffer);
    const CHUNK_SIZE = 8192; // 8KB per chunk to avoid call-stack issues
    let binary = '';
    for (let i = 0; i < bytes.byteLength; i += CHUNK_SIZE) {
      const chunk = bytes.subarray(i, Math.min(i + CHUNK_SIZE, bytes.byteLength));
      binary += String.fromCharCode.apply(null, chunk);
    }
    return btoa(binary);
  }

  /**
   * Convert Base64 string to ArrayBuffer
   */
  base64ToArrayBuffer(base64) {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes.buffer;
  }

  /**
   * Calculate SHA-256 hash of data (for integrity verification)
   * @param {BufferSource} data
   * @returns {Promise<string>} Hex-encoded hash
   */
  async hash(data) {
    const hashBuffer = await crypto.subtle.digest('SHA-256', data);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
  }

  /**
   * Calculate challenge response for replay protection
   * Response = SHA-256(passwordHash + nonce)
   * @param {string} passwordHash
   * @param {string} nonce
   */
  async calculateChallengeResponse(passwordHash, nonce) {
    const data = new TextEncoder().encode(passwordHash + nonce);
    return this.hash(data);
  }
}

// Singleton instance
export const cryptoManager = new CryptoManager();
