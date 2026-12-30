/**
 * CloudDrop - Shared Configuration
 * Shared configuration constants used across frontend modules
 */

// =============================================================================
// LocalStorage Keys
// =============================================================================
export const STORAGE_KEYS = {
  DEVICE_NAME: 'clouddrop_device_name',
  TRUSTED_DEVICES: 'clouddrop_trusted_devices',
  SETTINGS: 'clouddrop_settings',
};

// =============================================================================
// SessionStorage Keys
// 只随当前标签页存活：刷新后可恢复，关闭标签页即清除。
// 房间密码是端到端加密的密钥材料，不放进 localStorage 长期落盘。
// =============================================================================
export const SESSION_KEYS = {
  SECURE_ROOM: 'clouddrop_secure_room',
};

// =============================================================================
// Theme Presets Registry
// =============================================================================
export const LEGACY_THEME_MAP = {
  dark: 'obsidian',
  light: 'daylight',
};

export const THEME_PRESETS = [
  {
    id: 'system',
    colorScheme: 'auto',
    themeColor: null,
    i18nKey: 'settings.theme.system',
    fallbackLabel: 'System',
    swatches: ['#1e293b', '#f8fafc'],
  },
  {
    id: 'obsidian',
    colorScheme: 'dark',
    themeColor: '#0f0f23',
    i18nKey: 'settings.theme.obsidian',
    fallbackLabel: 'Obsidian',
    swatches: ['#111827', '#475569'],
  },
  {
    id: 'daylight',
    colorScheme: 'light',
    themeColor: '#f4f6f8',
    i18nKey: 'settings.theme.daylight',
    fallbackLabel: 'Daylight',
    swatches: ['#ffffff', '#60a5fa'],
  },
  {
    id: 'warm-paper',
    colorScheme: 'light',
    themeColor: '#f7f1e3',
    i18nKey: 'settings.theme.warmPaper',
    fallbackLabel: 'Warm Paper',
    swatches: ['#fdf6e3', '#c26d53'],
  },
  {
    id: 'nordic-slate',
    colorScheme: 'dark',
    themeColor: '#16202c',
    i18nKey: 'settings.theme.nordicSlate',
    fallbackLabel: 'Nordic Slate',
    swatches: ['#475569', '#bae6fd'],
  },
  {
    id: 'forest',
    colorScheme: 'dark',
    themeColor: '#0d1f18',
    i18nKey: 'settings.theme.forest',
    fallbackLabel: 'Forest',
    swatches: ['#14362b', '#84a98c'],
  },
];

// =============================================================================
// Default Settings Configuration
// =============================================================================
export const DEFAULT_SETTINGS = {
  theme: 'system',               // 主题: system | obsidian | daylight | warm-paper | nordic-slate | forest
  allowRelayFallback: true,      // 是否允许中继降级
  relayFallbackTimeout: 5,       // 中继降级超时（秒）
  enablePrewarm: true,           // 是否启用连接预热
  enableNotifications: true,     // 是否启用浏览器通知（默认开启）
};

// =============================================================================
// WebRTC Connection Configuration
// =============================================================================
export const WEBRTC = {
  // File transfer chunk size（63KB：加密+AES-GCM tag+IV 后仍低于 SCTP 64KiB 上限）
  CHUNK_SIZE: 63 * 1024,

  // DataChannel backpressure watermarks (event-driven bufferedamountlow flow control)
  BUFFER_HIGH_WATERMARK: 1024 * 1024, // 1 MB: pause sending when bufferedAmount exceeds this
  BUFFER_LOW_THRESHOLD: 256 * 1024,   // 256 KB: resume sending when bufferedamountlow fires

  // Connection timeouts
  CONNECTION_TIMEOUT: 10000,        // 10 seconds ultimate timeout - only reached when
                                    // srflx/prflx evidence exists (slow but promising P2P)
  FAST_FALLBACK_TIMEOUT: 5000,      // 5 seconds fast fallback - fired when there is no
                                    // real NAT traversal evidence (STUN blocked, etc.)
  SLOW_CONNECTION_THRESHOLD: 3000,  // Show "slow connection" hint after 3 seconds
  DISCONNECTED_TIMEOUT: 3000,       // 3 seconds before switching to relay

  // ICE restart configuration
  ICE_RESTART_DELAY: 500,           // Fast restart delay in ms
  MAX_ICE_RESTARTS: 2,              // Allow 2 ICE restarts before switching to relay

  // ICE servers cache
  ICE_SERVERS_CACHE_TTL: 5 * 60 * 1000, // 5 minutes

  // Fallback STUN servers (only used if server is unreachable)
  // Prioritize China-accessible servers, with global fallbacks
  FALLBACK_ICE_SERVERS: [
    { urls: 'stun:stun.miwifi.com:3478' },       // Xiaomi - China
    { urls: 'stun:stun.yy.com:3478' },           // YY - China
    { urls: 'stun:stun.syncthing.net:3478' },    // Syncthing - Global
    { urls: 'stun:stun.cloudflare.com:3478' },   // Cloudflare - Global
  ],
};

// =============================================================================
// P2P Background Retry Configuration
// =============================================================================
export const P2P_RETRY = {
  INITIAL_DELAY: 10000,   // 10 seconds before first retry
  INTERVAL: 30000,        // Retry every 30 seconds
  MAX_ATTEMPTS: 10,       // Max retry attempts before giving up
};

// =============================================================================
// Error Codes (shared between webrtc.js and app.js)
// =============================================================================
export const ERROR_CODES = {
  FILE_DECLINED: 'FILE_DECLINED',
  FILE_TIMEOUT: 'FILE_TIMEOUT',
  FILE_CANCELLED: 'FILE_CANCELLED',
  MESSAGE_TOO_LARGE: 'MESSAGE_TOO_LARGE',
  TRANSFER_FAILED: 'TRANSFER_FAILED',
  PEER_DISCONNECTED: 'PEER_DISCONNECTED',
  CONNECTION_CLOSED: 'CONNECTION_CLOSED',
  TRANSFER_TIMEOUT: 'TRANSFER_TIMEOUT',
};

// 接收端安全上限：单文件最大 10GB，分块数上限与其对应
// （file-start 严格校验，防伪造 huge totalChunks 造成遍历/内存 DoS）
export const MAX_FILE_SIZE = 10 * 1024 * 1024 * 1024;

// =============================================================================
// File Transfer Configuration
// =============================================================================
export const TRANSFER = {
  // Incoming transfer inactivity timeout (no chunks/file-end received)
  INACTIVITY_TIMEOUT: 30000, // 30 seconds
};

// =============================================================================
// Relay Transfer Reliability Configuration
// =============================================================================
export const RELAY = {
  // Flow control: max unacknowledged chunks before waiting
  WINDOW_SIZE: 10,

  // ACK timeout before considering chunk lost
  ACK_TIMEOUT: 5000, // 5 seconds

  // Max retries for a single chunk
  MAX_CHUNK_RETRIES: 3,

  // Batch ACK: acknowledge every N chunks
  ACK_BATCH_SIZE: 5,

  // Chunk send interval (throttle) - 默认与服务端 2MB/s 字节预算匹配
  //（63KB / 40ms ≈ 1.6MB/s 净载荷，base64+JSON 后约 2.1MB/s）；
  // 收到服务端限流告警后发送端还会自适应翻倍
  CHUNK_INTERVAL: 40,

  // Transfer timeout (no progress)
  TRANSFER_TIMEOUT: 30000, // 30 seconds

  // Missing-chunk recovery (after file-end)
  RETRANSMIT_GRACE: 15000,   // Sender keeps chunk state 15s after file-end
  RETRANSMIT_ROUNDS: 2,      // Receiver requests retransmission up to 2 rounds
  RETRANSMIT_WAIT: 2500,     // Wait 2.5s per round for retransmitted chunks
};

// =============================================================================
// Room Configuration
// =============================================================================
export const ROOM = {
  // Room code format - fixed 6 digits
  CODE_LENGTH: 6,
  CODE_PATTERN: /^[a-zA-Z0-9]{6}$/,
  CODE_CHARS: 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789', // Exclude ambiguous chars (0,O,1,I)

  // Password requirements
  PASSWORD_MIN_LENGTH: 6,
};
