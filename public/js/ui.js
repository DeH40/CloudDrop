/**
 * CloudDrop - UI Utilities Module
 */

// Import i18n for dynamic content translation
import { i18n } from './i18n.js';
import { debugLog } from './logger.js';

// Export i18n for use in other modules
export { i18n };

/**
 * Generate QR code and draw to canvas using qrcode-generator library
 * @param {HTMLCanvasElement} canvas - Canvas element
 * @param {string} text - Text to encode
 * @param {Object} options - Options
 */
export function generateQRCode(canvas, text, options = {}) {
  const {
    size = 160,
    darkColor = '#000000',
    lightColor = '#ffffff'
  } = options;
  
  // Use qrcode-generator library (self-hosted at /vendor/qrcode.min.js)
  // Type 0 = auto-detect version, 'M' = medium error correction
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  
  const ctx = canvas.getContext('2d');
  canvas.width = size;
  canvas.height = size;
  
  const moduleCount = qr.getModuleCount();
  const cellSize = size / moduleCount;
  
  // Draw background
  ctx.fillStyle = lightColor;
  ctx.fillRect(0, 0, size, size);
  
  // Draw modules
  ctx.fillStyle = darkColor;
  for (let row = 0; row < moduleCount; row++) {
    for (let col = 0; col < moduleCount; col++) {
      if (qr.isDark(row, col)) {
        ctx.fillRect(
          col * cellSize,
          row * cellSize,
          cellSize + 0.5,
          cellSize + 0.5
        );
      }
    }
  }
}

// Device Icons
export const deviceIcons = {
  desktop: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/></svg>`,
  mobile: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="5" y="2" width="14" height="20" rx="2"/><path d="M12 18h.01"/></svg>`,
  tablet: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="4" y="2" width="16" height="20" rx="2"/><path d="M12 18h.01"/></svg>`
};

const ALLOWED_DEVICE_TYPES = new Set(['desktop', 'mobile', 'tablet']);

/**
 * Normalize deviceType against the allowlist
 * @param {unknown} deviceType
 * @returns {'desktop' | 'mobile' | 'tablet'}
 */
export function normalizeDeviceType(deviceType) {
  return typeof deviceType === 'string' && ALLOWED_DEVICE_TYPES.has(deviceType)
    ? deviceType
    : 'desktop';
}

// Escape HTML
export function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

// Format file size
export function formatFileSize(bytes) {
  if (bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const k = 1024;
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${(bytes / Math.pow(k, i)).toFixed(i > 0 ? 1 : 0)} ${units[i]}`;
}

// Format speed
export function formatSpeed(bps) {
  if (bps === 0) return '0 B/s';
  const units = ['B/s', 'KB/s', 'MB/s', 'GB/s'];
  const k = 1024;
  const i = Math.floor(Math.log(bps) / Math.log(k));
  return `${(bps / Math.pow(k, i)).toFixed(1)} ${units[i]}`;
}

// Detect device type
export function detectDeviceType() {
  const ua = navigator.userAgent.toLowerCase();
  if (/(tablet|ipad|playbook|silk)|(android(?!.*mobi))/i.test(ua)) return 'tablet';
  if (/mobile|android|iphone|ipod|blackberry|opera mini|iemobile/i.test(ua)) return 'mobile';
  return 'desktop';
}

/**
 * Get detailed device and browser info from UserAgent
 */
export function getDetailedDeviceInfo() {
  const ua = navigator.userAgent;
  let browser = '未知浏览器';
  let os = '未知系统';

  // Detect OS
  if (ua.indexOf('Win') !== -1) os = 'Windows';
  else if (ua.indexOf('Mac') !== -1) os = 'macOS';
  else if (ua.indexOf('Linux') !== -1) os = 'Linux';
  else if (ua.indexOf('Android') !== -1) os = 'Android';
  else if (ua.indexOf('like Mac') !== -1) os = 'iOS';

  // Detect Browser
  if (ua.indexOf('Chrome') !== -1 && ua.indexOf('Edg') === -1) browser = 'Chrome';
  else if (ua.indexOf('Safari') !== -1 && ua.indexOf('Chrome') === -1) browser = 'Safari';
  else if (ua.indexOf('Firefox') !== -1) browser = 'Firefox';
  else if (ua.indexOf('Edg') !== -1) browser = 'Edge';
  else if (ua.indexOf('OPR') !== -1 || ua.indexOf('Opera') !== -1) browser = 'Opera';

  return `${browser} on ${os}`;
}

// Generate display name using i18n
export function generateDisplayName() {
  const adjectives = i18n.t('deviceNames.adjectives');
  const nouns = i18n.t('deviceNames.nouns');

  // Fallback if translations not loaded yet
  const defaultAdj = ['敏捷', '明亮', '酷炫', '迅速', '优雅', '飞速', '灵动', '沉稳'];
  const defaultNoun = ['凤凰', '麒麟', '玄武', '青龙', '朱雀', '天马', '神鹿', '白虎'];

  const adj = Array.isArray(adjectives) ? adjectives : defaultAdj;
  const noun = Array.isArray(nouns) ? nouns : defaultNoun;

  const randomAdj = adj[Math.floor(Math.random() * adj.length)];
  const randomNoun = noun[Math.floor(Math.random() * noun.length)];

  // For English, add space between words
  const locale = i18n.getCurrentLocale();
  return locale === 'en' ? `${randomAdj} ${randomNoun}` : `${randomAdj}${randomNoun}`;
}

// Connection mode icons
export const connectionModeIcons = {
  p2p: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="6" cy="12" r="3"/><circle cx="18" cy="12" r="3"/><path d="M9 12h6"/></svg>`,
  relay: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="5" cy="12" r="2"/><circle cx="19" cy="12" r="2"/><circle cx="12" cy="6" r="2"/><path d="M7 12h2M15 12h2M12 8v2"/></svg>`,
  connecting: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="spin"><circle cx="12" cy="12" r="10" stroke-dasharray="32" stroke-dashoffset="12"/></svg>`,
  waiting: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/></svg>`
};

// File type icons
export const fileTypeIcons = {
  image: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/></svg>`,
  video: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M23 7l-7 5 7 5V7z"/><rect x="1" y="5" width="15" height="14" rx="2"/></svg>`,
  audio: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>`,
  document: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/><line x1="10" y1="9" x2="8" y2="9"/></svg>`,
  archive: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M21 8v13H3V8"/><path d="M23 3H1v5h22V3z"/><path d="M10 12h4"/></svg>`,
  code: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>`,
  default: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>`
};

/**
 * Get file type category and label from filename
 * @param {string} filename - File name
 * @returns {{ type: string, label: string }} File type info
 */
export function getFileTypeInfo(filename) {
  const ext = filename.split('.').pop()?.toLowerCase() || '';

  const imageExts = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'svg', 'bmp', 'ico', 'heic', 'heif'];
  const videoExts = ['mp4', 'webm', 'avi', 'mov', 'mkv', 'flv', 'wmv', 'm4v'];
  const audioExts = ['mp3', 'wav', 'ogg', 'flac', 'aac', 'm4a', 'wma'];
  const documentExts = ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'rtf', 'odt'];
  const archiveExts = ['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz'];
  const codeExts = ['js', 'ts', 'py', 'java', 'cpp', 'c', 'h', 'css', 'html', 'json', 'xml', 'yml', 'yaml', 'sh', 'rb', 'go', 'rs', 'swift', 'kt'];

  if (imageExts.includes(ext)) return { type: 'image', label: i18n.t('fileTypes.image') };
  if (videoExts.includes(ext)) return { type: 'video', label: i18n.t('fileTypes.video') };
  if (audioExts.includes(ext)) return { type: 'audio', label: i18n.t('fileTypes.audio') };
  if (documentExts.includes(ext)) return { type: 'document', label: i18n.t('fileTypes.document') };
  if (archiveExts.includes(ext)) return { type: 'archive', label: i18n.t('fileTypes.archive') };
  if (codeExts.includes(ext)) return { type: 'code', label: i18n.t('fileTypes.code') };

  return { type: 'default', label: ext.toUpperCase() || i18n.t('fileTypes.file') };
}

/**
 * Update the receive confirmation modal with file and sender info
 * @param {Object} options - Options
 */
export function updateReceiveModal({ senderName, senderDeviceType, senderBrowserInfo, fileName, fileSize, mode, files = null }) {
  // Update sender info
  const senderNameEl = document.getElementById('senderName');
  const senderDeviceInfoEl = document.getElementById('senderDeviceInfo');
  const senderAvatarEl = document.getElementById('senderAvatar');

  const normalizedDeviceType = normalizeDeviceType(senderDeviceType);
  if (senderNameEl) senderNameEl.textContent = senderName || i18n.t('deviceTypes.unknown');
  if (senderDeviceInfoEl) senderDeviceInfoEl.textContent = senderBrowserInfo || getDeviceLabel(normalizedDeviceType);

  if (senderAvatarEl) {
    senderAvatarEl.className = `sender-avatar ${normalizedDeviceType}`;
    senderAvatarEl.innerHTML = Object.hasOwn(deviceIcons, normalizedDeviceType)
      ? deviceIcons[normalizedDeviceType]
      : deviceIcons.desktop;
  }

  // Update file info
  const fileNameEl = document.getElementById('receiveFileName');
  const fileSizeEl = document.getElementById('receiveFileSize');
  const fileTypeEl = document.getElementById('receiveFileType');
  const fileIconEl = document.getElementById('fileIconLarge');
  const isBatch = Array.isArray(files) && files.length > 1;

  if (fileNameEl) fileNameEl.textContent = fileName || i18n.t('fileTypes.file');
  if (fileSizeEl) fileSizeEl.textContent = formatFileSize(fileSize || 0);

  const fileTypeInfo = isBatch
    ? { type: 'archive', label: i18n.t('fileRequest.batchType') }
    : getFileTypeInfo(fileName || '');
  if (fileTypeEl) fileTypeEl.textContent = fileTypeInfo.label;

  if (fileIconEl) {
    fileIconEl.className = `file-icon-large ${fileTypeInfo.type}`;
    fileIconEl.innerHTML = fileTypeIcons[fileTypeInfo.type] || fileTypeIcons.default;
  }

  // Update batch incoming file preview list
  const fileListEl = document.getElementById('receiveFileList');
  const fileListTitleEl = document.getElementById('receiveFileListTitle');
  const fileItemsEl = document.getElementById('receiveFileItems');
  if (fileListEl && fileItemsEl) {
    if (isBatch) {
      fileListEl.classList.remove('hidden');
      if (fileListTitleEl) {
        fileListTitleEl.textContent = i18n.t('fileRequest.batchFiles', { count: files.length });
      }
      fileItemsEl.innerHTML = '';
      for (const f of files) {
        const li = document.createElement('li');
        li.className = 'receive-file-item';

        const left = document.createElement('div');
        left.className = 'receive-file-item-left';

        const typeInfo = getFileTypeInfo(f.name || '');
        const iconSpan = document.createElement('span');
        iconSpan.className = `receive-file-item-icon ${typeInfo.type}`;
        iconSpan.innerHTML = fileTypeIcons[typeInfo.type] || fileTypeIcons.default;

        const nameSpan = document.createElement('span');
        nameSpan.className = 'receive-file-item-name';
        nameSpan.textContent = f.name || i18n.t('fileTypes.file');
        nameSpan.title = f.name || '';

        const sizeSpan = document.createElement('span');
        sizeSpan.className = 'receive-file-item-size';
        sizeSpan.textContent = formatFileSize(f.size || 0);

        left.appendChild(iconSpan);
        left.appendChild(nameSpan);
        li.appendChild(left);
        li.appendChild(sizeSpan);
        fileItemsEl.appendChild(li);
      }
    } else {
      fileListEl.classList.add('hidden');
      fileItemsEl.innerHTML = '';
    }
  }

  // Update transfer mode badge
  const modeBadge = document.getElementById('receiveModeBadge');
  if (modeBadge) {
    modeBadge.dataset.mode = mode || 'p2p';
    const modeIcon = modeBadge.querySelector('.mode-icon');
    const modeText = modeBadge.querySelector('.mode-text');

    if (mode === 'relay') {
      if (modeIcon) modeIcon.innerHTML = connectionModeIcons.relay;
      if (modeText) modeText.textContent = i18n.t('transfer.modes.relay');
    } else {
      if (modeIcon) modeIcon.innerHTML = connectionModeIcons.p2p;
      if (modeText) modeText.textContent = i18n.t('transfer.modes.p2p');
    }
  }
}

/**
 * Get device label from device type
 */
export function getDeviceLabel(deviceType) {
  const normalizedType = normalizeDeviceType(deviceType);
  const key = `deviceTypes.${normalizedType}`;
  return i18n.t(key);
}

/**
 * Trigger notification (vibration and/or sound)
 * @param {'file' | 'message'} type - Notification type
 */
export function triggerNotification(type = 'file') {
  // Vibration
  if ('vibrate' in navigator) {
    if (type === 'file') {
      navigator.vibrate([100, 50, 100]); // Double pulse for file
    } else {
      navigator.vibrate(50); // Short pulse for message
    }
  }

  // Optional: Play sound (if we add audio assets later)
  // Could use Web Audio API or Audio element
}

/**
 * Request browser notification permission
 * @returns {Promise<'granted' | 'denied' | 'blocked' | 'unsupported'>}
 */
export async function requestNotificationPermission() {
  if (typeof window === 'undefined' || !('Notification' in window) || !window.Notification) {
    debugLog('[UI] Browser does not support notifications');
    return 'unsupported';
  }

  const NotificationAPI = window.Notification;

  if (NotificationAPI.permission === 'granted') {
    return 'granted';
  }

  if (NotificationAPI.permission === 'denied') {
    return 'blocked';
  }

  try {
    const permission = await NotificationAPI.requestPermission();
    return permission === 'granted' ? 'granted' : 'denied';
  } catch (e) {
    debugLog('[UI] Failed to request notification permission:', e);
    return 'denied';
  }
}

/**
 * Show browser notification for file or message
 * @param {Object} options - Notification options
 * @param {'file' | 'message'} options.type - Notification type
 * @param {string} options.title - Notification title
 * @param {string} options.body - Notification body
 * @param {string} options.senderName - Sender name (optional)
 * @param {string} options.fileName - File name (for file type, optional)
 */
export function showBrowserNotification(options = {}) {
  // Check if notifications are supported
  if (!('Notification' in window)) {
    debugLog('[UI] Browser does not support notifications');
    return;
  }

  // Check if permission is granted
  if (Notification.permission !== 'granted') {
    debugLog('[UI] Notification permission not granted');
    return;
  }

  const {
    type = 'file',
    title = 'CloudDrop',
    body = '',
    senderName = '',
    fileName = ''
  } = options;

  // Build notification title and body
  let notificationTitle = title;
  let notificationBody = body;

  if (type === 'file' && senderName && fileName) {
    notificationTitle = i18n.t('notification.fileReceived') || '收到新文件';
    notificationBody = i18n.t('notification.fileReceivedBody', { sender: senderName, file: fileName }) || `${senderName} 发送了文件：${fileName}`;
  } else if (type === 'message' && senderName) {
    notificationTitle = i18n.t('notification.messageReceived') || '收到新消息';
    notificationBody = i18n.t('notification.messageReceivedBody', { sender: senderName }) || `${senderName} 发送了一条消息`;
  }

  // Create notification
  try {
    const notification = new Notification(notificationTitle, {
      body: notificationBody,
      icon: '/favicon.svg',
      badge: '/favicon.svg',
      tag: `clouddrop-${type}`,
      requireInteraction: false,
      silent: false,
    });

    // Auto close after 5 seconds
    setTimeout(() => {
      notification.close();
    }, 5000);

    // Click to focus window
    notification.onclick = () => {
      window.focus();
      notification.close();
    };
  } catch (error) {
    console.error('[UI] Failed to show notification:', error);
  }
}

// Create peer card
export function createPeerCard(peer) {
  const card = document.createElement('div');
  card.className = 'peer-card';
  card.dataset.peerId = peer.id ?? '';

  const deviceType = normalizeDeviceType(peer.deviceType);
  const icon = Object.hasOwn(deviceIcons, deviceType) ? deviceIcons[deviceType] : deviceIcons.desktop;
  const deviceLabel = getDeviceLabel(deviceType);

  const avatar = document.createElement('div');
  avatar.classList.add('peer-avatar', deviceType);
  avatar.innerHTML = icon;

  const modeBadge = document.createElement('div');
  modeBadge.className = 'connection-mode-badge';
  modeBadge.dataset.mode = 'none';
  modeBadge.title = i18n.t('transfer.modes.waiting');

  const modeIcon = document.createElement('span');
  modeIcon.className = 'mode-icon';
  const modeText = document.createElement('span');
  modeText.className = 'mode-text';
  modeBadge.appendChild(modeIcon);
  modeBadge.appendChild(modeText);

  const nameEl = document.createElement('span');
  nameEl.className = 'peer-name';
  nameEl.textContent = peer.name ?? '';

  const deviceEl = document.createElement('span');
  deviceEl.className = 'peer-device';
  deviceEl.textContent = deviceLabel;

  const browserEl = document.createElement('span');
  browserEl.className = 'peer-browser';
  browserEl.textContent = peer.browserInfo || '';

  const safetyCodeEl = document.createElement('span');
  safetyCodeEl.className = 'peer-safety-code';
  safetyCodeEl.dataset.role = 'safety-code';

  const actionBtn = document.createElement('button');
  actionBtn.className = 'peer-action-btn';
  actionBtn.dataset.peerId = peer.id ?? '';
  actionBtn.dataset.action = 'message';
  actionBtn.title = i18n.t('chat.placeholder');
  actionBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15a2 2 0 01-2 2H7l-4 4V5a2 2 0 012-2h14a2 2 0 012 2z"/></svg>';

  card.appendChild(avatar);
  card.appendChild(modeBadge);
  card.appendChild(nameEl);
  card.appendChild(deviceEl);
  card.appendChild(browserEl);
  card.appendChild(safetyCodeEl);
  card.appendChild(actionBtn);

  return card;
}

/**
 * 更新设备卡片的短安全码（快速提示码，点击可打开完整验证）
 * @param {string} peerId - Peer ID
 * @param {string|null} code - 8 位十六进制快速码，null 时隐藏
 */
export function updatePeerSafetyCode(peerId, code) {
  const card = document.querySelector(`[data-peer-id="${peerId}"]`);
  if (!card) return;

  const el = card.querySelector('[data-role="safety-code"]');
  if (!el) return;

  if (!code) {
    el.classList.remove('visible');
    el.textContent = '';
    return;
  }

  el.textContent = `🔒 ${code}`;
  el.title = i18n.t('transfer.safetyCodeClickHint');
  el.classList.add('visible');
}

/**
 * 设备密钥变化红色警告（同名同 UA 但公钥指纹与已信任记录不一致）
 * @param {string} peerId - Peer ID
 * @param {boolean} warn - 是否显示警告
 */
export function updatePeerKeyWarning(peerId, warn) {
  const card = document.querySelector(`[data-peer-id="${peerId}"]`);
  if (!card) return;

  const existing = card.querySelector('.peer-key-warning');
  if (warn && !existing) {
    const badge = document.createElement('div');
    badge.className = 'peer-key-warning';
    badge.title = i18n.t('transfer.keyChangedTitle');
    badge.textContent = `⚠️ ${i18n.t('transfer.keyChanged')}`;
    card.appendChild(badge);
  } else if (!warn && existing) {
    existing.remove();
  }
}

/**
 * 填充完整验证弹窗（快速码、6 个中文词、完整指纹、二维码）
 */
export function fillVerificationModal(peerName, info) {
  const nameEl = document.getElementById('verifyPeerName');
  const quickEl = document.getElementById('verifyQuickCode');
  const wordsEl = document.getElementById('verifyWords');
  const fpEl = document.getElementById('verifyFingerprint');

  if (nameEl) nameEl.textContent = peerName;
  if (quickEl) quickEl.textContent = info.quick;
  if (wordsEl) {
    wordsEl.textContent = info.words.map((w, i) => `${i + 1}. ${w}`).join('  ');
  }
  if (fpEl) fpEl.textContent = info.fingerprint;

  // 二维码：编码完整公钥指纹，面对面扫码核对
  const canvas = document.getElementById('verifyQr');
  if (canvas) {
    generateQRCode(canvas, JSON.stringify({
      v: 1,
      app: 'clouddrop',
      type: 'peer-fingerprint',
      fingerprint: info.fingerprint
    }), { size: 200 });
  }
}

/**
 * Update connection mode indicator on peer card
 * @param {string} peerId - Peer ID
 * @param {'p2p'|'relay'|'connecting'|'none'} mode - Connection mode
 */
export function updatePeerConnectionMode(peerId, mode) {
  const card = document.querySelector(`[data-peer-id="${peerId}"]`);
  if (!card) return;
  
  const badge = card.querySelector('.connection-mode-badge');
  if (!badge) return;
  
  badge.dataset.mode = mode;
  
  const modeConfig = {
    p2p: {
      icon: connectionModeIcons.p2p,
      title: i18n.t('transfer.modes.p2pTooltip')
    },
    relay: {
      icon: connectionModeIcons.relay,
      title: i18n.t('transfer.modes.relayTooltip')
    },
    connecting: {
      icon: connectionModeIcons.connecting,
      title: i18n.t('common.connecting')
    },
    none: {
      icon: '',
      title: i18n.t('transfer.modes.waiting')
    }
  };
  
  const config = modeConfig[mode] || modeConfig.none;
  badge.querySelector('.mode-icon').innerHTML = config.icon;
  badge.title = config.title;
}

// Add peer to grid
// Add peer to grid
export function addPeerToGrid(peer, grid, onClick) {
  // Check if peer already exists
  const existingCard = grid.querySelector(`[data-peer-id="${peer.id}"]`);
  
  const card = createPeerCard(peer);
  card.addEventListener('click', (e) => onClick(peer, e));

  if (existingCard) {
    grid.replaceChild(card, existingCard);
  } else {
    grid.appendChild(card);
  }
  
  updateEmptyState();
}

// Remove peer from grid
export function removePeerFromGrid(peerId, grid) {
  const card = grid.querySelector(`[data-peer-id="${peerId}"]`);
  if (card) {
    card.style.animation = 'scaleIn 0.3s ease reverse';
    setTimeout(() => { card.remove(); updateEmptyState(); }, 300);
  }
}

// Clear all peers from grid (used on reconnect)
export function clearPeersGrid(grid) {
  grid.innerHTML = '';
  updateEmptyState();
}

// Update empty state
export function updateEmptyState() {
  const grid = document.getElementById('peersGrid');
  const empty = document.getElementById('emptyState');
  if (grid && empty) empty.classList.toggle('hidden', grid.children.length > 0);
}

// ============================================
// Modal manager
// 遮罩点击 / Esc 必须与 X 按钮走同一条业务路径。否则会出现：
//   - 接收弹窗被关掉但没发拒绝 → 发送方一直卡在「等待确认」直到超时
//   - 传输弹窗被关掉但传输继续 → 用户看不到进度也无法取消
//   - 下载弹窗被关掉但 Blob 未释放，且 downloadQueue 不推进 → 后续文件永不弹出
// ============================================

/**
 * id -> 关闭语义
 * @type {Map<string, {dismissible?: boolean|(() => boolean), onDismiss?: () => void}>}
 */
const modalPolicies = new Map();

/** 当前打开的弹窗 id 栈（后进先出），用于 Esc 只关顶层 + body 滚动锁计数 */
const modalStack = [];

/**
 * 注册弹窗的关闭语义
 * @param {string} id - 弹窗元素 id
 * @param {Object} [policy]
 * @param {boolean|Function} [policy.dismissible=true] - 是否允许遮罩/Esc 关闭；传函数可动态判断
 * @param {Function} [policy.onDismiss] - 遮罩/Esc 关闭时执行，需自行负责隐藏弹窗
 */
export function registerModal(id, policy = {}) {
  modalPolicies.set(id, policy);
}

export function unregisterModal(id) {
  modalPolicies.delete(id);
}

function isDismissible(id) {
  const policy = modalPolicies.get(id);
  if (!policy || policy.dismissible === undefined) return true;
  return typeof policy.dismissible === 'function' ? policy.dismissible() : policy.dismissible;
}

// 只有栈空时才解锁滚动，避免叠加弹窗时关掉上层就把底层的锁一起解掉
function syncBodyScrollLock() {
  document.body.style.overflow = modalStack.length > 0 ? 'hidden' : '';
}

// Modal functions
export function showModal(id) {
  const m = document.getElementById(id);
  if (!m) return;
  m.classList.add('active');
  const i = modalStack.indexOf(id);
  if (i !== -1) modalStack.splice(i, 1);
  modalStack.push(id);
  syncBodyScrollLock();
}

export function hideModal(id) {
  const m = document.getElementById(id);
  if (m) m.classList.remove('active');
  const i = modalStack.indexOf(id);
  if (i !== -1) modalStack.splice(i, 1);
  syncBodyScrollLock();
}

/**
 * 用户主动关闭（遮罩点击 / Esc）。走注册的关闭语义，而不是直接摘掉 .active。
 * @param {string} id
 * @returns {boolean} 是否真的关闭了
 */
export function dismissModal(id) {
  if (!id || !isDismissible(id)) return false;
  const onDismiss = modalPolicies.get(id)?.onDismiss;
  if (onDismiss) onDismiss();
  else hideModal(id);
  return true;
}

/** 栈顶（最上层）弹窗 id */
export function getTopModal() {
  return modalStack[modalStack.length - 1] || null;
}

/**
 * Show a styled confirm dialog
 * @param {Object} options - Dialog options
 * @param {string} options.title - Dialog title
 * @param {string} options.message - Dialog message
 * @param {string} options.confirmText - Confirm button text (default: '确定')
 * @param {string} options.cancelText - Cancel button text (default: '取消')
 * @param {string} options.type - Icon type: 'warning' | 'danger' | 'success' | 'info' (default: 'warning')
 * @param {string} options.icon - Custom SVG icon (optional)
 * @returns {Promise<boolean>} - Resolves true if confirmed, false if cancelled
 */
export function showConfirmDialog(options = {}) {
  const {
    title = '确认操作',
    message = '您确定要执行此操作吗？',
    confirmText = '确定',
    cancelText = '取消',
    type = 'warning',
    icon = null
  } = options;

  return new Promise((resolve) => {
    const dialog = document.getElementById('confirmDialog');
    const iconEl = document.getElementById('confirmIcon');
    const titleEl = document.getElementById('confirmTitle');
    const messageEl = document.getElementById('confirmMessage');
    const confirmBtn = document.getElementById('confirmOk');
    const cancelBtn = document.getElementById('confirmCancel');

    if (!dialog) {
      // Fallback to native confirm if dialog not found
      resolve(confirm(message));
      return;
    }

    // Set content
    titleEl.textContent = title;
    messageEl.innerHTML = message;
    confirmBtn.textContent = confirmText;
    cancelBtn.textContent = cancelText;

    // Set icon type
    iconEl.className = 'confirm-icon';
    if (type === 'danger') {
      iconEl.classList.add('danger');
      iconEl.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
        <circle cx="12" cy="12" r="10"/>
        <path d="M15 9l-6 6M9 9l6 6"/>
      </svg>`;
    } else if (type === 'success') {
      iconEl.classList.add('success');
      iconEl.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
        <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>
        <path d="M9 12l2 2 4-4"/>
      </svg>`;
    } else if (type === 'info') {
      iconEl.classList.add('info');
      iconEl.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
        <circle cx="12" cy="12" r="10"/>
        <path d="M12 16v-4M12 8h.01"/>
      </svg>`;
    } else {
      // warning (default)
      iconEl.innerHTML = icon || `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
        <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>
        <path d="M12 8v4M12 16h.01"/>
      </svg>`;
    }

    // Set button style based on type
    confirmBtn.className = 'btn';
    if (type === 'danger') {
      confirmBtn.classList.add('btn-danger');
    } else {
      confirmBtn.classList.add('btn-primary');
    }

    // Cleanup function
    const cleanup = () => {
      confirmBtn.removeEventListener('click', onConfirm);
      cancelBtn.removeEventListener('click', onCancel);
      unregisterModal('confirmDialog');
      hideModal('confirmDialog');
    };

    const onConfirm = () => {
      cleanup();
      resolve(true);
    };

    const onCancel = () => {
      cleanup();
      resolve(false);
    };

    // Attach event listeners
    confirmBtn.addEventListener('click', onConfirm);
    cancelBtn.addEventListener('click', onCancel);

    // 遮罩点击 / Esc 也必须走取消，否则 Promise 永不 settle 且监听器泄漏
    registerModal('confirmDialog', { onDismiss: onCancel });

    // Show dialog
    showModal('confirmDialog');
  });
}

export function hideAllModals() {
  document.querySelectorAll('.modal.active').forEach(m => m.classList.remove('active'));
  modalStack.length = 0;
  syncBodyScrollLock();
}

export function setupModalCloseHandlers() {
  document.querySelectorAll('.modal-backdrop').forEach(b => {
    b.addEventListener('click', () => {
      const modal = b.closest('.modal');
      if (!modal) return;
      if (modal.id) dismissModal(modal.id);
      else hideModal(modal.id);
    });
  });

  // Esc 只关闭最上层弹窗，且同样走关闭语义
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    const top = getTopModal();
    if (top && dismissModal(top)) e.preventDefault();
  });
}

// Transfer progress
export function resetTransferModalState() {
  const modal = document.getElementById('transferModal');
  if (modal) modal.classList.remove('is-error');
  document.querySelector('.progress-container')?.classList.remove('is-error');

  const errorBox = document.getElementById('transferError');
  if (errorBox) errorBox.hidden = true;
  const errorText = document.getElementById('transferErrorText');
  if (errorText) errorText.textContent = '';

  const cancelBtn = document.getElementById('cancelTransfer');
  if (cancelBtn) cancelBtn.hidden = false;
  const retryBtn = document.getElementById('retryTransfer');
  if (retryBtn) retryBtn.hidden = true;
  const closeBtn = document.getElementById('closeTransferError');
  if (closeBtn) closeBtn.hidden = true;
}

export function showTransferError({ title, message, fileName, canRetry = false } = {}) {
  const modal = document.getElementById('transferModal');
  if (modal) modal.classList.add('is-error');

  document.querySelector('.transfer-info')?.classList.remove('waiting');
  const progressContainer = document.querySelector('.progress-container');
  if (progressContainer) {
    progressContainer.classList.remove('waiting');
    progressContainer.classList.add('is-error');
  }
  document.querySelector('.transfer-stats')?.classList.remove('waiting');

  const titleEl = document.getElementById('modalTitle');
  if (titleEl) titleEl.textContent = title || i18n.t('transfer.failedTitle');

  if (fileName) {
    const fileNameEl = document.getElementById('transferFileName');
    if (fileNameEl) fileNameEl.textContent = fileName;
  }

  const speedEl = document.getElementById('transferSpeed');
  if (speedEl) speedEl.textContent = '-';

  const errorBox = document.getElementById('transferError');
  const errorText = document.getElementById('transferErrorText');
  if (errorText) errorText.textContent = message || i18n.t('transfer.errors.connectionLost');
  if (errorBox) errorBox.hidden = false;

  const cancelBtn = document.getElementById('cancelTransfer');
  if (cancelBtn) cancelBtn.hidden = true;
  const retryBtn = document.getElementById('retryTransfer');
  if (retryBtn) retryBtn.hidden = !canRetry;
  const closeBtn = document.getElementById('closeTransferError');
  if (closeBtn) closeBtn.hidden = false;

  showModal('transferModal');
}

export function updateTransferProgress({ fileName, fileSize, percent, speed, mode, batch = null }) {
  // Ensure error state is cleared when progress updates arrive
  resetTransferModalState();

  // Remove waiting state classes when actual transfer starts
  document.querySelector('.transfer-info')?.classList.remove('waiting');
  document.querySelector('.progress-container')?.classList.remove('waiting');
  document.querySelector('.transfer-stats')?.classList.remove('waiting');

  const batchMetaEl = document.getElementById('transferBatchMeta');
  const batchIndexEl = document.getElementById('transferBatchIndex');
  const batchBytesEl = document.getElementById('transferBatchBytes');
  const isBatch = batch && batch.totalFiles > 1;

  if (batchMetaEl) {
    if (isBatch) {
      batchMetaEl.classList.remove('hidden');
      if (batchIndexEl) {
        batchIndexEl.textContent = i18n.t('transfer.fileIndex', {
          current: batch.fileIndex,
          total: batch.totalFiles
        });
      }
      if (batchBytesEl) {
        batchBytesEl.textContent = `${formatFileSize(batch.sentBytes || 0)} / ${formatFileSize(batch.totalBytes || 0)}`;
      }
    } else {
      batchMetaEl.classList.add('hidden');
    }
  }

  if (fileName !== undefined) document.getElementById('transferFileName').textContent = fileName;
  if (fileSize !== undefined) document.getElementById('transferFileSize').textContent = formatFileSize(fileSize);

  const effectivePercent = isBatch && batch.percent !== undefined ? batch.percent : percent;
  if (effectivePercent !== undefined) {
    const clamped = Math.max(0, Math.min(100, effectivePercent));
    document.getElementById('transferProgress').style.width = `${clamped}%`;
    document.getElementById('transferPercent').textContent = `${Math.round(clamped)}%`;
  }
  if (speed !== undefined) document.getElementById('transferSpeed').textContent = formatSpeed(speed);

  // Update transfer mode indicator
  if (mode !== undefined) {
    updateTransferModeIndicator(mode);
  }
}

/**
 * Update transfer mode indicator in transfer modal
 * @param {'p2p'|'relay'|'waiting'} mode - Transfer mode
 */
export function updateTransferModeIndicator(mode) {
  const indicator = document.getElementById('transferModeIndicator');
  if (!indicator) return;

  indicator.dataset.mode = mode;
  const modeIcon = indicator.querySelector('.transfer-mode-icon');
  const modeText = indicator.querySelector('.transfer-mode-text');

  if (mode === 'p2p') {
    modeIcon.innerHTML = connectionModeIcons.p2p;
    modeText.textContent = i18n.t('transfer.modes.p2p');
    indicator.title = i18n.t('transfer.modes.p2pTooltip');
  } else if (mode === 'waiting') {
    modeIcon.innerHTML = connectionModeIcons.waiting;
    modeText.textContent = i18n.t('transfer.modes.waiting');
    indicator.title = i18n.t('transfer.modes.waiting');
  } else {
    modeIcon.innerHTML = connectionModeIcons.relay;
    modeText.textContent = i18n.t('transfer.modes.relay');
    indicator.title = i18n.t('transfer.modes.relayTooltip');
  }
}

export function showReceivingModal(fileName, fileSize, mode = 'p2p', batch = null) {
  document.getElementById('modalTitle').textContent = i18n.t('transfer.receiving');
  updateTransferProgress({ fileName, fileSize, percent: 0, speed: 0, mode, batch });
  showModal('transferModal');
}

const DOWNLOAD_ICONS = {
  single: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><path d="M14 2v6h6M12 18v-6M9 15l3 3 3-3"/></svg>`,
  zip: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2z"/><path d="M12 11v6M10 13h4M10 16h4"/></svg>`,
  itemDownload: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4M7 10l5 5 5-5M12 15V3"/></svg>`
};

/**
 * Render #fileDownloadModal for single-file or multi-file batch (ZIP or fallback)
 */
export function renderFileDownloadModal({
  isBatch = false,
  fileName = '-',
  fileSize = 0,
  downloadUrl = '#',
  mode = 'p2p',
  totalFiles = 1,
  zipUrl = null,
  fallbackReason = null,
  items = [],
  onItemDownload = null
}) {
  const titleEl = document.getElementById('downloadModalTitle');
  const modeBadgeEl = document.getElementById('downloadModeBadge');
  const iconEl = document.getElementById('downloadFileIcon');
  const nameEl = document.getElementById('downloadFileName');
  const sizeEl = document.getElementById('downloadFileSize');
  const batchProgressEl = document.getElementById('downloadBatchProgress');
  const batchProgressTextEl = document.getElementById('downloadBatchProgressText');
  const fallbackNoticeEl = document.getElementById('downloadFallbackNotice');
  const fallbackTextEl = document.getElementById('downloadFallbackText');
  const filesSectionEl = document.getElementById('downloadFilesSection');
  const filesToggleEl = document.getElementById('downloadFilesToggle');
  const filesHeaderEl = document.getElementById('downloadFilesHeader');
  const filesListEl = document.getElementById('downloadFilesList');
  const downloadBtn = document.getElementById('downloadFileBtn');
  const downloadBtnLabel = document.getElementById('downloadFileBtnLabel');
  const actionsEl = downloadBtn?.closest('.download-actions');

  if (titleEl) {
    titleEl.textContent = isBatch ? i18n.t('download.batchTitle') : i18n.t('download.title');
  }

  if (modeBadgeEl) {
    if (mode) {
      modeBadgeEl.classList.remove('hidden');
      modeBadgeEl.dataset.mode = mode === 'relay' ? 'relay' : 'p2p';
      modeBadgeEl.textContent = mode === 'relay'
        ? i18n.t('transfer.modes.relay')
        : i18n.t('transfer.modes.p2p');
    } else {
      modeBadgeEl.classList.add('hidden');
    }
  }

  if (!isBatch) {
    if (iconEl) iconEl.innerHTML = DOWNLOAD_ICONS.single;
    if (nameEl) {
      nameEl.textContent = fileName;
      nameEl.title = fileName;
    }
    if (sizeEl) sizeEl.textContent = formatFileSize(fileSize);

    batchProgressEl?.classList.add('hidden');
    fallbackNoticeEl?.classList.add('hidden');
    filesSectionEl?.classList.add('hidden');
    if (filesListEl) filesListEl.innerHTML = '';

    if (downloadBtn) {
      downloadBtn.classList.remove('hidden');
      downloadBtn.href = downloadUrl;
      downloadBtn.download = fileName;
    }
    if (downloadBtnLabel) downloadBtnLabel.textContent = i18n.t('download.saveFile');
    actionsEl?.classList.remove('fallback-only');
    return;
  }

  // Batch mode (ZIP archive or individual fallback)
  const hasZip = !!zipUrl;
  if (iconEl) iconEl.innerHTML = DOWNLOAD_ICONS.zip;
  if (nameEl) {
    const heading = hasZip ? fileName : i18n.t('transfer.fileCount', { count: totalFiles });
    nameEl.textContent = heading;
    nameEl.title = heading;
  }
  if (sizeEl) {
    sizeEl.textContent = hasZip
      ? i18n.t('download.batchSummary', { count: totalFiles, size: formatFileSize(fileSize) })
      : i18n.t('download.batchSummaryFallback', { count: totalFiles, size: formatFileSize(fileSize) });
  }

  if (batchProgressEl) {
    batchProgressEl.classList.remove('hidden');
    if (batchProgressTextEl) {
      batchProgressTextEl.textContent = i18n.t('transfer.batchProgress', {
        completed: totalFiles,
        total: totalFiles
      });
    }
  }

  if (fallbackNoticeEl) {
    if (fallbackReason) {
      fallbackNoticeEl.classList.remove('hidden');
      if (fallbackTextEl) {
        fallbackTextEl.textContent = fallbackReason === 'too_large'
          ? i18n.t('download.fallbackNoticeTooLarge')
          : i18n.t('download.fallbackNoticeError');
      }
    } else {
      fallbackNoticeEl.classList.add('hidden');
    }
  }

  if (filesSectionEl && filesListEl) {
    filesSectionEl.classList.remove('hidden');
    if (filesToggleEl) filesToggleEl.setAttribute('aria-expanded', 'true');
    filesListEl.classList.remove('collapsed');
    if (filesHeaderEl) {
      filesHeaderEl.textContent = i18n.t('download.includedFiles', { count: items.length });
    }
    filesListEl.innerHTML = '';

    for (const item of items) {
      const li = document.createElement('li');
      li.className = 'download-file-row';

      const info = document.createElement('div');
      info.className = 'download-file-row-info';

      const typeInfo = getFileTypeInfo(item.name || '');
      const iconSpan = document.createElement('span');
      iconSpan.className = `download-file-row-icon ${typeInfo.type}`;
      iconSpan.innerHTML = fileTypeIcons[typeInfo.type] || fileTypeIcons.default;

      const rowName = document.createElement('span');
      rowName.className = 'download-file-row-name';
      rowName.textContent = item.name || i18n.t('fileTypes.file');
      rowName.title = item.name || '';

      const rowSize = document.createElement('span');
      rowSize.className = 'download-file-row-size';
      rowSize.textContent = formatFileSize(item.size || 0);

      info.appendChild(iconSpan);
      info.appendChild(rowName);
      info.appendChild(rowSize);

      const link = document.createElement('a');
      link.className = 'download-item-btn';
      link.href = item.url;
      link.download = item.name || 'file';
      link.setAttribute('aria-label', i18n.t('download.downloadItem', { name: item.name || '' }));
      link.title = i18n.t('download.downloadItem', { name: item.name || '' });
      link.innerHTML = DOWNLOAD_ICONS.itemDownload;
      if (onItemDownload) {
        link.addEventListener('click', () => onItemDownload(item));
      }

      li.appendChild(info);
      li.appendChild(link);
      filesListEl.appendChild(li);
    }
  }

  if (downloadBtn) {
    if (hasZip) {
      downloadBtn.classList.remove('hidden');
      downloadBtn.href = zipUrl;
      downloadBtn.download = fileName;
      if (downloadBtnLabel) downloadBtnLabel.textContent = i18n.t('download.saveZip');
      actionsEl?.classList.remove('fallback-only');
    } else {
      downloadBtn.classList.add('hidden');
      downloadBtn.href = '#';
      downloadBtn.removeAttribute('download');
      actionsEl?.classList.add('fallback-only');
    }
  }
}

// Toast notifications
export function showToast(message, type = 'info', duration = 3000) {
  const container = document.getElementById('toastContainer');
  if (!container) return;
  const icons = {
    success: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg>',
    error: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>',
    warning: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>',
    info: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><circle cx="12" cy="8" r="1" fill="currentColor"/></svg>'
  };
  const toast = document.createElement('div');
  toast.className = `toast ${type}`;
  toast.innerHTML = `<div class="toast-icon">${icons[type] || icons.info}</div><span class="toast-message">${escapeHtml(message)}</span>`;
  container.appendChild(toast);
  setTimeout(() => { toast.classList.add('hiding'); setTimeout(() => toast.remove(), 300); }, duration);
}

// Connection status
// 存储当前连接状态，用于语言切换时重新应用
let currentConnectionStatus = 'connecting';

export function updateConnectionStatus(status) {
  currentConnectionStatus = status;
  const el = document.getElementById('connectionStatus');
  if (el) {
    el.className = `connection-status ${status}`;

    // 翻译尚未加载完时先保留已有文本，待 i18n.init 完成后统一重绘，避免闪现原始键名
    if (i18n.isReady) {
      // 使用 i18n 获取翻译文本
      const statusTextKey = `common.${status}`;
      const statusTextEl = el.querySelector('.status-text');
      if (statusTextEl) {
        statusTextEl.textContent = i18n.t(statusTextKey);
      }

      // 设置 hover 提示，说明是否已连接到主服务器
      el.title = i18n.t(`header.connectionStatus.${status}`);
    }
  }

  const reconnectBtn = document.getElementById('reconnectBtn');
  if (reconnectBtn) {
    reconnectBtn.hidden = status !== 'disconnected';
    reconnectBtn.disabled = status === 'connecting';
  }
}

// 获取当前连接状态（用于语言切换时重新应用）
export function getCurrentConnectionStatus() {
  return currentConnectionStatus;
}

// Drop zone
export function showDropZone() { document.getElementById('dropZone')?.classList.add('active'); }
export function hideDropZone() { document.getElementById('dropZone')?.classList.remove('active'); }

// Check if mobile device
export function isMobile() {
  return window.innerWidth <= 640 || /mobile|android|iphone|ipad/i.test(navigator.userAgent.toLowerCase());
}

// Persistent Toast (can be updated/removed manually)
const persistentToasts = new Map();

export function showPersistentToast(id, message, type = 'info') {
  const container = document.getElementById('toastContainer');
  if (!container) return;
  
  // If already exists, update it
  if (persistentToasts.has(id)) {
    updatePersistentToast(id, message, type);
    return;
  }
  
  const icons = {
    success: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg>',
    error: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>',
    warning: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>',
    info: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><circle cx="12" cy="8" r="1" fill="currentColor"/></svg>',
    loading: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="spin"><circle cx="12" cy="12" r="10" stroke-dasharray="32" stroke-dashoffset="12"/></svg>'
  };
  
  const toast = document.createElement('div');
  toast.className = `toast ${type}`;
  toast.dataset.persistentId = id;
  toast.innerHTML = `<div class="toast-icon">${icons[type] || icons.info}</div><span class="toast-message">${escapeHtml(message)}</span>`;
  container.appendChild(toast);
  persistentToasts.set(id, toast);
}

export function updatePersistentToast(id, message, type) {
  const toast = persistentToasts.get(id);
  if (!toast) return;
  
  const icons = {
    success: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg>',
    error: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>',
    warning: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>',
    info: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><circle cx="12" cy="8" r="1" fill="currentColor"/></svg>',
    loading: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="spin"><circle cx="12" cy="12" r="10" stroke-dasharray="32" stroke-dashoffset="12"/></svg>'
  };
  
  if (type) {
    toast.className = `toast ${type}`;
    toast.querySelector('.toast-icon').innerHTML = icons[type] || icons.info;
  }
  toast.querySelector('.toast-message').textContent = message;
}

export function hidePersistentToast(id) {
  const toast = persistentToasts.get(id);
  if (!toast) return;

  toast.classList.add('hiding');
  setTimeout(() => {
    toast.remove();
    persistentToasts.delete(id);
  }, 300);
}

// ============================================
// Secure Room UI Functions
// ============================================

/**
 * Show password strength indicator
 * @param {number} strength - Strength level (0-3): 0=weak, 1=fair, 2=good, 3=strong
 */
export function showPasswordStrength(strength) {
  const container = document.getElementById('passwordStrength');
  const fill = document.getElementById('passwordStrengthFill');
  const text = document.getElementById('passwordStrengthText');

  if (!container || !fill || !text) return;

  container.style.display = 'flex';

  // 走主题令牌 + i18n：原实现硬编码 hex（亮色主题下 #fbbf24 只有 1.54:1）
  // 且硬编码中文，而 room.passwordStrength.* 在 9 个语言包里本就齐备。
  const levels = [
    { width: '25%', token: 'var(--status-error)', key: 'room.passwordStrength.weak' },
    { width: '50%', token: 'var(--status-warning)', key: 'room.passwordStrength.fair' },
    { width: '75%', token: 'var(--status-success)', key: 'room.passwordStrength.good' },
    { width: '100%', token: 'var(--status-success)', key: 'room.passwordStrength.strong' }
  ];

  const level = levels[strength] || levels[0];

  fill.style.width = level.width;
  fill.style.background = level.token;
  text.textContent = i18n.t(level.key);
  text.style.color = level.token;
}

/**
 * Hide password strength indicator
 */
export function hidePasswordStrength() {
  const container = document.getElementById('passwordStrength');
  if (container) {
    container.style.display = 'none';
  }
}

/**
 * Show join room modal with optional pre-filled room code
 * @param {string} roomCode - Optional room code to pre-fill
 * @param {boolean} passwordRequired - Whether password input should be shown
 */
export function showJoinRoomModal(roomCode = '', passwordRequired = false) {
  const roomInput = document.getElementById('roomInput');
  const passwordSection = document.getElementById('joinRoomPasswordSection');
  const passwordInput = document.getElementById('joinRoomPassword');

  // Pre-fill room code if provided
  if (roomInput && roomCode) {
    roomInput.value = roomCode;
    roomInput.readOnly = true; // Make it read-only since we know the room
  } else if (roomInput) {
    roomInput.value = '';
    roomInput.readOnly = false;
  }

  // Show/hide password section
  if (passwordSection) {
    passwordSection.style.display = passwordRequired ? 'block' : 'none';
  }

  // Clear password input
  if (passwordInput) {
    passwordInput.value = '';
  }

  showModal('joinRoomModal');

  // Focus appropriate input
  if (passwordRequired && passwordInput) {
    passwordInput.focus();
  } else if (roomInput && !roomCode) {
    roomInput.focus();
  }
}

/**
 * Show password input section in join room modal
 */
export function showJoinRoomPasswordSection() {
  const passwordSection = document.getElementById('joinRoomPasswordSection');
  const passwordInput = document.getElementById('joinRoomPassword');

  if (passwordSection) {
    passwordSection.style.display = 'block';
    // Add animation
    passwordSection.style.animation = 'fadeSlideDown 0.3s ease';
  }

  if (passwordInput) {
    passwordInput.focus();
  }
}
