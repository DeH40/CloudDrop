/**
 * CloudDrop - Inline Media Previews & Desktop Auto-Download Unit Tests
 *
 * Modeled on tests/modal.test.mjs with minimal zero-dependency DOM stubs.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

globalThis.__CLOUDDROP_TEST__ = true;

class El {
  constructor(id = '', tag = 'div') {
    this.id = id;
    this.tagName = tag.toUpperCase();
    this._classes = new Set();
    this.children = [];
    this.style = {};
    this.attributes = new Map();
    this.textContent = '';
    this.innerHTML = '';
    this.hidden = false;
    this.checked = false;
    this.value = '';
    this.href = '';
    this.download = '';
    this.src = '';
    this.alt = '';
    this.controls = false;
    this.playsInline = false;
    this.preload = '';
    this.paused = false;
    this.pauseCalls = 0;
    this.loadCalls = 0;
    this.clickCalls = 0;
    this.removed = false;
    this._listeners = new Map();
    this.classList = {
      add: (c) => this._classes.add(c),
      remove: (c) => this._classes.delete(c),
      contains: (c) => this._classes.has(c),
      toggle: (c, on) => (on ? this._classes.add(c) : this._classes.delete(c))
    };
  }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    const l = this._listeners.get(type);
    if (l) this._listeners.set(type, l.filter((f) => f !== fn));
  }
  dispatch(type, ev = {}) {
    for (const fn of this._listeners.get(type) || []) fn(ev);
  }
  appendChild(child) {
    this.children.push(child);
    return child;
  }
  remove() {
    this.removed = true;
  }
  setAttribute(name, val) {
    this.attributes.set(name, String(val));
  }
  removeAttribute(name) {
    this.attributes.delete(name);
    if (name === 'src') this.src = '';
  }
  querySelectorAll(sel) {
    const tags = sel.split(',').map((s) => s.trim().toUpperCase());
    return this.children.filter((c) => tags.includes(c.tagName));
  }
  querySelector(sel) {
    return this.querySelectorAll(sel)[0] || null;
  }
  pause() {
    this.paused = true;
    this.pauseCalls++;
  }
  load() {
    this.loadCalls++;
  }
  click() {
    this.clickCalls++;
    this.dispatch('click', {});
  }
}

const byId = new Map();
const createdAnchors = [];
const toastContainer = new El('toastContainer');
byId.set('toastContainer', toastContainer);

for (const [id, tag] of [
  ['transferModal', 'div'],
  ['fileDownloadModal', 'div'],
  ['downloadMediaPreview', 'div'],
  ['downloadFileName', 'p'],
  ['downloadFileSize', 'p'],
  ['downloadAutoStatus', 'span'],
  ['downloadFileBtn', 'a'],
  ['settingsAutoDownload', 'input'],
  ['popoverAutoDownload', 'input'],
  ['settingsRelayFallback', 'input'],
  ['popoverRelayFallback', 'input'],
  ['settingsPrewarm', 'input'],
  ['popoverPrewarm', 'input'],
  ['settingsNotifications', 'input'],
  ['popoverNotifications', 'input']
]) {
  const el = new El(id, tag);
  if (id === 'downloadMediaPreview' || id === 'downloadAutoStatus') {
    el.hidden = true;
  }
  byId.set(id, el);
}

const storage = new Map();
globalThis.localStorage = {
  getItem: (k) => (storage.has(k) ? storage.get(k) : null),
  setItem: (k, v) => storage.set(k, String(v)),
  removeItem: (k) => storage.delete(k)
};

let mockInnerWidth = 1280;
let mockUserAgent = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36';

globalThis.window = {
  get innerWidth() { return mockInnerWidth; },
  addEventListener() {},
  matchMedia: () => ({ matches: true, addEventListener() {} })
};
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: {
    get userAgent() { return mockUserAgent; },
    maxTouchPoints: 0
  }
});

const body = new El('body', 'body');
globalThis.document = {
  body,
  documentElement: new El('html', 'html'),
  hidden: false,
  getElementById: (id) => byId.get(id) || null,
  createElement: (tag) => {
    const el = new El('', tag);
    if (tag.toLowerCase() === 'a') createdAnchors.push(el);
    return el;
  },
  querySelectorAll: () => [],
  querySelector: () => null,
  addEventListener() {}
};

// Track Object URLs
let urlSeq = 0;
const createdUrls = [];
const revokedUrls = [];
URL.createObjectURL = (blob) => {
  const url = `blob:clouddrop-test/${++urlSeq}`;
  createdUrls.push({ url, blob });
  return url;
};
URL.revokeObjectURL = (url) => {
  revokedUrls.push(url);
};

const { DEFAULT_SETTINGS } = await import('../public/js/config.js');
const { SettingsMixin } = await import('../public/js/settings.js');
const { CloudDrop, getMediaPreviewType } = await import('../public/js/app.js');
const ui = await import('../public/js/ui.js');

function resetState() {
  createdUrls.length = 0;
  revokedUrls.length = 0;
  createdAnchors.length = 0;
  toastContainer.children.length = 0;
  storage.clear();
  ui.hideAllModals();
  const preview = byId.get('downloadMediaPreview');
  preview.children.length = 0;
  preview.innerHTML = '';
  preview.hidden = true;
  preview.classList.remove('active');
  byId.get('downloadAutoStatus').hidden = true;
  byId.get('downloadFileName').textContent = '-';
  byId.get('downloadFileSize').textContent = '-';
  byId.get('downloadFileBtn').href = '#';
  byId.get('downloadFileBtn').download = '';
  mockInnerWidth = 1280;
  mockUserAgent = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36';
}

function createMockApp(overrides = {}) {
  const ctx = Object.create(CloudDrop.prototype);
  ctx.settings = { ...DEFAULT_SETTINGS, ...(overrides.settings || {}) };
  ctx.downloadQueue = [];
  ctx._pendingDownloadUrl = null;
  ctx._pendingDownloadName = null;
  ctx._downloadCleanupTimer = null;
  ctx._autoDownloadRevokeDelay = overrides.revokeDelay ?? 20;
  ctx.currentTransfer = { fileName: 'test' };
  ctx.webrtc = null;
  return ctx;
}

test('DEFAULT_SETTINGS enables autoDownload by default and SettingsMixin syncs both toggles', () => {
  resetState();
  assert.equal(DEFAULT_SETTINGS.autoDownload, true);

  const ctx = createMockApp();
  ctx.setupSettingsControls();
  ctx.syncSettingsToUI('modal');
  ctx.syncSettingsToUI('popover');

  assert.equal(byId.get('settingsAutoDownload').checked, true);
  assert.equal(byId.get('popoverAutoDownload').checked, true);

  // Toggle off from popover -> syncs to mobile modal & persists
  byId.get('popoverAutoDownload').checked = false;
  byId.get('popoverAutoDownload').dispatch('change', { target: byId.get('popoverAutoDownload') });

  assert.equal(ctx.settings.autoDownload, false);
  assert.equal(byId.get('settingsAutoDownload').checked, false);

  // Toggle back on from mobile modal -> syncs to popover
  byId.get('settingsAutoDownload').checked = true;
  byId.get('settingsAutoDownload').dispatch('change', { target: byId.get('settingsAutoDownload') });

  assert.equal(ctx.settings.autoDownload, true);
  assert.equal(byId.get('popoverAutoDownload').checked, true);
});

test('getMediaPreviewType detects MIME types, extension fallbacks, and non-media files', () => {
  assert.equal(getMediaPreviewType('photo.bin', { type: 'image/png' }), 'image');
  assert.equal(getMediaPreviewType('clip.bin', { type: 'video/mp4' }), 'video');
  assert.equal(getMediaPreviewType('song.bin', { type: 'audio/mpeg' }), 'audio');

  // Empty or generic MIME falls back to extension
  assert.equal(getMediaPreviewType('sunset.JPG', { type: '' }), 'image');
  assert.equal(getMediaPreviewType('demo.webm', { type: 'application/octet-stream' }), 'video');
  assert.equal(getMediaPreviewType('voice.m4a', { type: '' }), 'audio');

  // Non-media types return null
  assert.equal(getMediaPreviewType('report.pdf', { type: 'application/pdf' }), null);
  assert.equal(getMediaPreviewType('archive.zip', { type: 'application/octet-stream' }), null);
  assert.equal(getMediaPreviewType('photo.jpg', { type: 'text/plain' }), null);
});

test('showFileDownloadModal renders img, video, and audio previews and hides container for non-media', () => {
  resetState();
  const ctx = createMockApp();
  const preview = byId.get('downloadMediaPreview');

  // Image
  ctx.showFileDownloadModal('sunset.jpg', { type: 'image/jpeg', size: 2048 });
  assert.equal(preview.hidden, false);
  assert.equal(preview.children.length, 1);
  assert.equal(preview.children[0].tagName, 'IMG');
  assert.equal(preview.children[0].src, createdUrls[0].url);
  assert.equal(preview.children[0].alt, 'sunset.jpg');
  ctx.cleanupDownloadModal();

  // Video
  ctx.showFileDownloadModal('clip.mp4', { type: 'video/mp4', size: 4096 });
  assert.equal(preview.hidden, false);
  assert.equal(preview.children.length, 1);
  assert.equal(preview.children[0].tagName, 'VIDEO');
  assert.equal(preview.children[0].controls, true);
  assert.equal(preview.children[0].playsInline, true);
  assert.equal(preview.children[0].attributes.get('playsinline'), '');
  ctx.cleanupDownloadModal();

  // Audio
  ctx.showFileDownloadModal('track.mp3', { type: 'audio/mpeg', size: 1024 });
  assert.equal(preview.hidden, false);
  assert.equal(preview.children.length, 1);
  assert.equal(preview.children[0].tagName, 'AUDIO');
  assert.equal(preview.children[0].controls, true);
  ctx.cleanupDownloadModal();

  // Non-media
  ctx.showFileDownloadModal('doc.pdf', { type: 'application/pdf', size: 512 });
  assert.equal(preview.hidden, true);
  assert.equal(preview.children.length, 0);
  ctx.cleanupDownloadModal();
});

test('media preview falls back cleanly when media element emits an error', () => {
  resetState();
  const ctx = createMockApp();
  const preview = byId.get('downloadMediaPreview');

  ctx.showFileDownloadModal('corrupt.png', { type: 'image/png', size: 128 });
  assert.equal(preview.hidden, false);
  const img = preview.children[0];

  img.dispatch('error', {});
  assert.equal(preview.hidden, true);
  assert.equal(preview.children.length, 0);
  // Modal stays open with document icon fallback and valid download link
  assert.equal(byId.get('fileDownloadModal').classList.contains('active'), true);
  assert.equal(byId.get('downloadFileBtn').href, ctx._pendingDownloadUrl);
  ctx.cleanupDownloadModal();
});

test('cleanupDownloadModal pauses active media, clears preview, revokes Blob URL, and advances queue', async () => {
  resetState();
  const ctx = createMockApp();
  const preview = byId.get('downloadMediaPreview');

  ctx.showFileDownloadModal('clip.mp4', { type: 'video/mp4', size: 4096 });
  const videoEl = preview.children[0];
  const firstUrl = ctx._pendingDownloadUrl;

  // Enqueue a second file while modal is open
  ctx.showFileDownloadModal('second.png', { type: 'image/png', size: 512 });
  assert.equal(ctx.downloadQueue.length, 1);

  ctx.cleanupDownloadModal();
  assert.equal(videoEl.paused, true, 'active video must be paused on close');
  assert.equal(videoEl.pauseCalls, 1);
  assert.equal(preview.hidden, true);
  assert.equal(preview.children.length, 0);
  assert.deepEqual(revokedUrls, [firstUrl]);
  assert.equal(ctx._pendingDownloadUrl, null);
  assert.equal(byId.get('fileDownloadModal').classList.contains('active'), false);

  // Wait for queued file to open (300ms delay in cleanupDownloadModal)
  await new Promise((r) => setTimeout(r, 350));
  assert.equal(byId.get('fileDownloadModal').classList.contains('active'), true);
  assert.equal(byId.get('downloadFileName').textContent, 'second.png');
  assert.equal(preview.children[0].tagName, 'IMG');
  ctx.cleanupDownloadModal();
});

test('desktop autoDownload skips modal for non-media files, shows toast, and revokes Blob URL after delay', async () => {
  resetState();
  const ctx = createMockApp({ settings: { autoDownload: true }, revokeDelay: 20 });

  ctx.handleFileReceived('peer-1', 'notes.pdf', { type: 'application/pdf', size: 1024 });

  assert.equal(byId.get('fileDownloadModal').classList.contains('active'), false, 'non-media should skip modal');
  assert.equal(createdAnchors.length, 1);
  assert.equal(createdAnchors[0].download, 'notes.pdf');
  assert.equal(createdAnchors[0].clickCalls, 1);
  assert.equal(toastContainer.children.length, 1, 'should show saved toast');
  assert.equal(revokedUrls.length, 0, 'must not revoke Blob URL synchronously before download starts');

  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(revokedUrls, [createdUrls[0].url], 'should revoke Blob URL after short delay');
});

test('desktop autoDownload triggers download AND shows inline preview for media without premature revocation', async () => {
  resetState();
  const ctx = createMockApp({ settings: { autoDownload: true }, revokeDelay: 20 });

  ctx.handleFileReceived('peer-1', 'sunset.jpg', { type: 'image/jpeg', size: 2048 });

  assert.equal(byId.get('fileDownloadModal').classList.contains('active'), true);
  assert.equal(byId.get('downloadMediaPreview').hidden, false);
  assert.equal(byId.get('downloadMediaPreview').children[0].tagName, 'IMG');
  assert.equal(byId.get('downloadAutoStatus').hidden, false);
  assert.equal(createdAnchors.length, 1);
  assert.equal(createdAnchors[0].download, 'sunset.jpg');
  assert.equal(createdAnchors[0].clickCalls, 1);

  // Blob URL must remain alive for preview until modal closes
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(revokedUrls.length, 0, 'preview Blob URL must stay alive while modal is open');

  const previewUrl = ctx._pendingDownloadUrl;
  ctx.cleanupDownloadModal();
  assert.deepEqual(revokedUrls, [previewUrl]);
});

test('desktop with autoDownload disabled does not auto-download and keeps manual Save modal', () => {
  resetState();
  const ctx = createMockApp({ settings: { autoDownload: false } });

  ctx.handleFileReceived('peer-1', 'notes.pdf', { type: 'application/pdf', size: 1024 });

  assert.equal(createdAnchors.length, 0);
  assert.equal(byId.get('fileDownloadModal').classList.contains('active'), true);
  assert.equal(byId.get('downloadAutoStatus').hidden, true);
  ctx.cleanupDownloadModal();
});

test('mobile keeps manual Save in modal even when autoDownload is true', () => {
  resetState();
  mockInnerWidth = 390;
  mockUserAgent = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148';

  const ctx = createMockApp({ settings: { autoDownload: true } });

  // Non-media on mobile
  ctx.handleFileReceived('peer-1', 'notes.pdf', { type: 'application/pdf', size: 1024 });
  assert.equal(createdAnchors.length, 0, 'mobile must not auto-download');
  assert.equal(byId.get('fileDownloadModal').classList.contains('active'), true);
  assert.equal(byId.get('downloadAutoStatus').hidden, true);
  ctx.cleanupDownloadModal();

  // Media on mobile still gets inline preview without auto-download
  ctx.handleFileReceived('peer-1', 'photo.png', { type: 'image/png', size: 2048 });
  assert.equal(createdAnchors.length, 0, 'mobile must not auto-download media');
  assert.equal(byId.get('fileDownloadModal').classList.contains('active'), true);
  assert.equal(byId.get('downloadMediaPreview').hidden, false);
  assert.equal(byId.get('downloadAutoStatus').hidden, true);
  ctx.cleanupDownloadModal();
});
