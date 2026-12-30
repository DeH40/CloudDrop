/**
 * CloudDrop - Accessibility, Document Outline, Landmarks, i18n Attributes,
 * Screen-Reader Announcer & Semantic ARIA Roles Tests
 *
 * Covers WCAG 2.2 SC 4.1.3 (Status Messages), SC 4.1.2 (Name, Role, Value),
 * document outline, landmarks, BCP 47 lang attributes, and i18n ARIA hydration.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { I18n, i18n } from '../public/js/i18n.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(repoRoot, 'public/index.html'), 'utf8');
const css = fs.readFileSync(path.join(repoRoot, 'public/style.css'), 'utf8');
const LOCALES = ['zh', 'zh-HK', 'en', 'ja', 'ko', 'es', 'fr', 'de', 'ar'];

// ---- Minimal DOM + rAF stub (installed before importing frontend modules) ----
class MockElement {
  constructor(id = '', tag = 'div') {
    this.id = id;
    this.tagName = tag.toUpperCase();
    this._classes = new Set();
    this.children = [];
    this.style = {};
    this.dataset = {};
    this.attributes = new Map();
    this._textContent = '';
    this.textMutations = 0;
    this._innerHTML = '';
    this.title = '';
    this.classList = {
      add: (c) => this._classes.add(c),
      remove: (c) => this._classes.delete(c),
      contains: (c) => this._classes.has(c),
      toggle: (c, on) => (on ? this._classes.add(c) : this._classes.delete(c))
    };
  }

  get className() {
    return [...this._classes].join(' ');
  }

  set className(val) {
    this._classes = new Set(String(val).split(/\s+/).filter(Boolean));
  }

  get textContent() {
    return this._textContent;
  }

  set textContent(val) {
    this._textContent = String(val);
    this.textMutations++;
  }

  get innerHTML() {
    return this._innerHTML;
  }

  set innerHTML(val) {
    this._innerHTML = String(val);
    if (this._innerHTML === '') {
      this.children = [];
    }
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  hasAttribute(name) {
    return this.attributes.has(name);
  }

  removeAttribute(name) {
    this.attributes.delete(name);
  }

  appendChild(child) {
    this.children.push(child);
    child.parentNode = this;
    return child;
  }

  remove() {
    if (this.parentNode) {
      this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
      this.parentNode = null;
    }
  }

  querySelector(selector) {
    if (selector.startsWith('.')) {
      const cls = selector.slice(1);
      for (const child of this.children) {
        if (child.classList?.contains(cls)) return child;
        const found = child.querySelector?.(selector);
        if (found) return found;
      }
      // Support mock toast sub-elements created via innerHTML
      if (cls === 'toast-icon') {
        if (!this._toastIcon) this._toastIcon = new MockElement('', 'div');
        return this._toastIcon;
      }
      if (cls === 'toast-message') {
        if (!this._toastMessage) this._toastMessage = new MockElement('', 'span');
        return this._toastMessage;
      }
    }
    return null;
  }
}

const byId = new Map();
const peerCards = new Map();

function ensureEl(id, tag = 'div') {
  const el = new MockElement(id, tag);
  byId.set(id, el);
  return el;
}

ensureEl('srAnnouncerPolite');
ensureEl('srAnnouncerAssertive');
ensureEl('toastContainer');
ensureEl('transferModal');
ensureEl('modalTitle', 'h3');
ensureEl('transferFileName', 'span');
ensureEl('transferFileSize', 'span');
ensureEl('transferProgress');
ensureEl('transferPercent', 'span');
ensureEl('transferSpeed', 'span');
const modeIndicator = ensureEl('transferModeIndicator');
const modeIcon = new MockElement('', 'span');
modeIcon.className = 'transfer-mode-icon';
const modeText = new MockElement('', 'span');
modeText.className = 'transfer-mode-text';
modeIndicator.appendChild(modeIcon);
modeIndicator.appendChild(modeText);

const connectionStatus = ensureEl('connectionStatus', 'span');
const statusText = new MockElement('', 'span');
statusText.className = 'status-text';
connectionStatus.appendChild(statusText);

ensureEl('passwordStrength');
ensureEl('passwordStrengthFill');
ensureEl('passwordStrengthText', 'span');
ensureEl('chatMessages');

// Controllable rAF queue
let rafIdSeq = 1;
const rafQueue = new Map();

globalThis.requestAnimationFrame = (cb) => {
  const id = rafIdSeq++;
  rafQueue.set(id, cb);
  return id;
};

globalThis.cancelAnimationFrame = (id) => {
  rafQueue.delete(id);
};

function flushRaf() {
  const entries = [...rafQueue.entries()];
  rafQueue.clear();
  for (const [, cb] of entries) {
    cb();
  }
}

globalThis.document = {
  body: { style: {} },
  getElementById: (id) => byId.get(id) || null,
  createElement: (tag) => new MockElement('', tag),
  querySelector: (selector) => {
    const match = selector.match(/^\[data-peer-id="(.+)"\]$/);
    if (match) return peerCards.get(match[1]) || null;
    return null;
  },
  querySelectorAll: () => [],
  addEventListener: () => {}
};

const ui = await import('../public/js/ui.js');
const { ChatMixin } = await import('../public/js/chat.js');

// ---- 1. HTML & CSS markup verification ----
test('index.html mounts semantic ARIA roles and live regions while keeping #toastContainer non-live', () => {
  const html = fs.readFileSync(path.join(repoRoot, 'public/index.html'), 'utf8');
  const css = fs.readFileSync(path.join(repoRoot, 'public/style.css'), 'utf8');

  assert.match(css, /\.sr-only\s*\{/, 'public/style.css must define .sr-only');

  assert.match(
    html,
    /<span[^>]*id="connectionStatus"[^>]*role="status"[^>]*aria-live="polite"[^>]*aria-atomic="true"/,
    '#connectionStatus must have role="status", aria-live="polite", aria-atomic="true"'
  );

  assert.match(
    html,
    /<div[^>]*id="transferProgress"[^>]*role="progressbar"[^>]*aria-valuemin="0"[^>]*aria-valuemax="100"[^>]*aria-valuenow="0"[^>]*aria-labelledby="modalTitle"/,
    '#transferProgress must expose progressbar ARIA attributes'
  );

  assert.match(
    html,
    /<input[^>]*id="secureRoomPassword"[^>]*aria-describedby="passwordStrengthText"/,
    '#secureRoomPassword must reference #passwordStrengthText via aria-describedby'
  );

  assert.match(
    html,
    /<span[^>]*id="passwordStrengthText"[^>]*role="status"[^>]*aria-live="polite"/,
    '#passwordStrengthText must have role="status" and aria-live="polite"'
  );

  assert.match(
    html,
    /<div[^>]*id="chatMessages"[^>]*role="log"[^>]*aria-live="polite"[^>]*aria-relevant="additions text"/,
    '#chatMessages must have role="log", aria-live="polite", aria-relevant="additions text"'
  );

  const toastTag = html.match(/<div[^>]*id="toastContainer"[^>]*>/)?.[0] || '';
  assert.ok(toastTag, '#toastContainer must exist');
  assert.doesNotMatch(toastTag, /aria-live/, '#toastContainer must not have aria-live');

  assert.match(
    html,
    /<div[^>]*id="srAnnouncerPolite"[^>]*class="sr-only"[^>]*role="status"[^>]*aria-live="polite"[^>]*aria-atomic="true"><\/div>/,
    '#srAnnouncerPolite must be mounted initially empty with polite status attributes'
  );

  assert.match(
    html,
    /<div[^>]*id="srAnnouncerAssertive"[^>]*class="sr-only"[^>]*role="alert"[^>]*aria-live="assertive"[^>]*aria-atomic="true"><\/div>/,
    '#srAnnouncerAssertive must be mounted initially empty with assertive alert attributes'
  );
});

// ---- 2. announce() helper ----
test('announce clears target live region immediately and writes text on next animation frame', () => {
  const polite = byId.get('srAnnouncerPolite');
  const assertive = byId.get('srAnnouncerAssertive');

  ui.announce('Connected');
  assert.equal(polite.textContent, '', 'should clear before rAF');
  flushRaf();
  assert.equal(polite.textContent, 'Connected');

  // Repeating identical message clears first and re-writes on next rAF
  ui.announce('Connected', 'polite');
  assert.equal(polite.textContent, '', 'identical repeat should clear before rAF');
  flushRaf();
  assert.equal(polite.textContent, 'Connected');

  ui.announce('Transfer failed', 'assertive');
  assert.equal(assertive.textContent, '');
  flushRaf();
  assert.equal(assertive.textContent, 'Transfer failed');
});

// ---- 3. Toast routing ----
test('showToast, showPersistentToast, and updatePersistentToast route politeness by type', () => {
  const polite = byId.get('srAnnouncerPolite');
  const assertive = byId.get('srAnnouncerAssertive');
  polite.textContent = '';
  assertive.textContent = '';

  ui.showToast('File sent', 'success', 0);
  flushRaf();
  assert.equal(polite.textContent, 'File sent');

  ui.showToast('Connection lost', 'error', 0);
  flushRaf();
  assert.equal(assertive.textContent, 'Connection lost');

  ui.showToast('Slow network', 'warning', 0);
  flushRaf();
  assert.equal(assertive.textContent, 'Slow network');

  ui.showPersistentToast('conn', 'Connecting...', 'loading');
  flushRaf();
  assert.equal(polite.textContent, 'Connecting...');

  ui.updatePersistentToast('conn', 'Switched to relay', 'warning');
  flushRaf();
  assert.equal(assertive.textContent, 'Switched to relay');

  // Updating without type retains previous persistent toast type ('warning' -> assertive)
  assertive.textContent = '';
  ui.updatePersistentToast('conn', 'Still using relay');
  flushRaf();
  assert.equal(assertive.textContent, 'Still using relay');
});

// ---- 4 & 5. Transfer progress ARIA + throttling ----
test('updateTransferProgress syncs ARIA values, throttles to 25% milestones / 3s, and resets between transfers', () => {
  const progress = byId.get('transferProgress');
  const polite = byId.get('srAnnouncerPolite');
  const origNow = Date.now;
  let fakeNow = 10_000;
  Date.now = () => fakeNow;

  try {
    ui.resetTransferProgressAnnouncer();
    ui.updateTransferProgress({ fileName: 'report.pdf', fileSize: 1024, percent: 0, speed: 0, mode: 'p2p' });
    flushRaf();
    assert.equal(progress.getAttribute('aria-valuenow'), '0');
    assert.equal(progress.getAttribute('aria-valuetext'), '0%');

    const announced = [];
    const recordIfChanged = () => {
      const before = polite.textMutations;
      flushRaf();
      if (polite.textMutations > before && polite.textContent) {
        announced.push(polite.textContent);
      }
    };

    // Rapid sub-milestone updates should not announce
    for (const pct of [5, 10, 15, 24]) {
      fakeNow += 100;
      ui.updateTransferProgress({ percent: pct });
      recordIfChanged();
    }
    assert.equal(announced.length, 0, 'rapid updates below 25% must not announce');
    assert.equal(progress.getAttribute('aria-valuenow'), '24');

    // Crossing 25%, 50%, 75%, 100% announces once per milestone
    for (const pct of [25, 26, 30, 50, 51, 75, 99, 100, 100]) {
      fakeNow += 50;
      ui.updateTransferProgress({ percent: pct });
      recordIfChanged();
    }
    assert.equal(announced.length, 4, 'must announce once each at 25%, 50%, 75%, 100%');
    assert.ok(announced[0].includes('25%'));
    assert.ok(announced[1].includes('50%'));
    assert.ok(announced[2].includes('75%'));
    assert.ok(announced[3].includes('100%'));

    // New transfer via showReceivingModal resets throttle cleanly
    announced.length = 0;
    ui.showReceivingModal('photo.png', 2048, 'relay');
    flushRaf();
    assert.equal(progress.getAttribute('aria-valuenow'), '0');

    // Slow transfer: after 3 seconds, announces intermediate progress once
    fakeNow += 3000;
    ui.updateTransferProgress({ percent: 12 });
    recordIfChanged();
    assert.equal(announced.length, 1);
    assert.ok(announced[0].includes('12%'));
  } finally {
    Date.now = origNow;
  }
});

// ---- 6. Waiting for confirmation indeterminate progressbar ----
test('showWaitingForConfirmation removes aria-valuenow and announces waiting state', () => {
  const appSource = fs.readFileSync(path.join(repoRoot, 'public/js/app.js'), 'utf8');
  const fnMatch = appSource.match(/  showWaitingForConfirmation\([^)]*\)\s*\{[\s\S]*?\n  \}/);
  assert.ok(fnMatch, 'showWaitingForConfirmation should exist in public/js/app.js');
  assert.match(fnMatch[0], /removeAttribute\(['"]aria-valuenow['"]\)/);
  assert.match(fnMatch[0], /ui\.announce\(waitingMessage/);
});

// ---- 7. Connection status deduplication ----
test('updateConnectionStatus updates DOM on state changes and skips redundant identical updates', () => {
  const el = byId.get('connectionStatus');
  const textEl = el.querySelector('.status-text');
  const prevReady = i18n.isReady;

  try {
    // Before i18n is ready, className updates without flashing raw translation keys
    i18n.isReady = false;
    textEl.textContent = '连接中...';
    const mutationsBeforeReady = textEl.textMutations;
    ui.updateConnectionStatus('connected');
    assert.equal(el.className, 'connection-status connected');
    assert.equal(textEl.textMutations, mutationsBeforeReady);

    // Once i18n is ready, text updates cleanly and redundant calls are skipped
    i18n.isReady = true;
    ui.updateConnectionStatus('connected');
    const mutationsAfterConnected = textEl.textMutations;
    assert.equal(el.className, 'connection-status connected');
    assert.equal(mutationsAfterConnected, mutationsBeforeReady + 1);

    // Repeated identical status must not re-mutate textContent
    ui.updateConnectionStatus('connected');
    ui.updateConnectionStatus('connected');
    assert.equal(textEl.textMutations, mutationsAfterConnected);

    // Transition to disconnected updates DOM
    ui.updateConnectionStatus('disconnected');
    assert.equal(el.className, 'connection-status disconnected');
    assert.equal(textEl.textMutations, mutationsAfterConnected + 1);
  } finally {
    i18n.isReady = prevReady;
  }
});

// ---- 8. Password strength tier transitions ----
test('showPasswordStrength announces only when strength tier changes and resets on hide', () => {
  const polite = byId.get('srAnnouncerPolite');
  ui.hidePasswordStrength();
  polite.textContent = '';

  const startMutations = polite.textMutations;
  ui.showPasswordStrength(0);
  flushRaf();
  assert.ok(polite.textMutations > startMutations, 'initial tier should announce');

  const afterWeak = polite.textMutations;
  ui.showPasswordStrength(0);
  ui.showPasswordStrength(0);
  flushRaf();
  assert.equal(polite.textMutations, afterWeak, 'same tier must not re-announce');

  ui.showPasswordStrength(2);
  flushRaf();
  assert.ok(polite.textMutations > afterWeak, 'tier change must announce');

  // Hide resets state so showing tier 2 again announces
  ui.hidePasswordStrength();
  const afterHide = polite.textMutations;
  ui.showPasswordStrength(2);
  flushRaf();
  assert.ok(polite.textMutations > afterHide, 're-showing after hide must announce');
});

// ---- 9. Peer key warning ----
test('updatePeerKeyWarning adds role="alert" and announces assertively once', () => {
  const assertive = byId.get('srAnnouncerAssertive');
  assertive.textContent = '';

  const card = new MockElement('peer-card-1');
  peerCards.set('peer-1', card);

  ui.updatePeerKeyWarning('peer-1', true);
  const badge = card.querySelector('.peer-key-warning');
  assert.ok(badge, 'warning badge should be inserted');
  assert.equal(badge.getAttribute('role'), 'alert');
  flushRaf();
  assert.ok(assertive.textContent.length > 0, 'warning should be announced assertively');

  // Calling again while already shown should not duplicate badge or speech
  const mutations = assertive.textMutations;
  ui.updatePeerKeyWarning('peer-1', true);
  flushRaf();
  assert.equal(assertive.textMutations, mutations);

  // Clearing removes badge
  ui.updatePeerKeyWarning('peer-1', false);
  assert.equal(card.querySelector('.peer-key-warning'), null);
});

// ---- 10. Chat history aria-busy during bulk rebuilds ----
test('renderChatHistory sets aria-busy during peer switch / forceRebuild and skips it on incremental appends', () => {
  const container = byId.get('chatMessages');
  container.innerHTML = '';
  container.removeAttribute('aria-busy');

  const history = new Map([
    ['peer-a', [{ type: 'received', content: 'hi', timestamp: Date.now() }]],
    ['peer-b', [{ type: 'received', content: 'hello from b', timestamp: Date.now() }]]
  ]);

  const ctx = {
    renderedChatCounts: new Map(),
    renderedChatPeer: null,
    getMessageHistory: (id) => history.get(id) || [],
    buildChatMessageElement: (peerId, msg) => {
      const el = new MockElement();
      el.className = `chat-message ${msg.type}`;
      el.textContent = msg.content;
      return el;
    },
    scrollChatToBottom: () => {}
  };

  // Initial render for peer-a is a peer switch -> aria-busy="true", then "false" on rAF
  ChatMixin.renderChatHistory.call(ctx, 'peer-a');
  assert.equal(container.getAttribute('aria-busy'), 'true');
  flushRaf();
  assert.equal(container.getAttribute('aria-busy'), 'false');
  assert.equal(container.children.length, 1);

  // Incremental append for same peer -> must NOT set aria-busy="true"
  history.get('peer-a').push({ type: 'received', content: 'second msg', timestamp: Date.now() });
  ChatMixin.renderChatHistory.call(ctx, 'peer-a');
  assert.equal(container.getAttribute('aria-busy'), 'false');
  flushRaf();
  assert.equal(container.children.length, 2);

  // Switching to peer-b -> sets aria-busy="true", then clears to "false" on rAF
  ChatMixin.renderChatHistory.call(ctx, 'peer-b');
  assert.equal(container.getAttribute('aria-busy'), 'true');
  flushRaf();
  assert.equal(container.getAttribute('aria-busy'), 'false');
  assert.equal(container.children.length, 1);

  // forceRebuild on same peer -> sets aria-busy="true", then clears to "false" on rAF
  ChatMixin.renderChatHistory.call(ctx, 'peer-b', true);
  assert.equal(container.getAttribute('aria-busy'), 'true');
  flushRaf();
  assert.equal(container.getAttribute('aria-busy'), 'false');
});

// ---- 11. Document Outline, Landmarks & i18n Attribute Tests (from main) ----
test('all 9 locale files contain required accessibility and image alt keys', () => {
  for (const locale of LOCALES) {
    const filePath = path.join(repoRoot, 'public/locales', `${locale}.json`);
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    assert.ok(data.accessibility?.skipToMain, `${locale}: missing accessibility.skipToMain`);
    assert.ok(data.accessibility?.mainHeading, `${locale}: missing accessibility.mainHeading`);
    assert.ok(data.accessibility?.peersHeading, `${locale}: missing accessibility.peersHeading`);
    assert.ok(data.navigation?.mobileNavLabel, `${locale}: missing navigation.mobileNavLabel`);
    assert.ok(data.chat?.imagePreview, `${locale}: missing chat.imagePreview`);
    assert.ok(data.chat?.imageFullscreen, `${locale}: missing chat.imageFullscreen`);
  }
});

test('public/index.html has skip link as first child of body targeting #main-content', () => {
  assert.match(
    html,
    /<body>\s*<a\s+class="skip-link"\s+href="#main-content"\s+data-i18n="accessibility\.skipToMain">/
  );
  assert.match(html, /<main\s+class="main"\s+id="main-content"\s+tabindex="-1">/);
});

test('public/index.html has exactly one h1 inside main, persistent peers h2, securitySection inside main, and no h4 skips', () => {
  const h1Matches = html.match(/<h1\b/g) || [];
  assert.equal(h1Matches.length, 1, 'Document should have exactly one h1');

  const h4Matches = html.match(/<h4\b/g) || [];
  assert.equal(h4Matches.length, 0, 'Document should not skip to h4 headings');

  const mainMatch = html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/);
  assert.ok(mainMatch, 'main element should exist');
  const mainContent = mainMatch[1];

  assert.match(mainContent, /<h1\s+class="sr-only"\s+data-i18n="accessibility\.mainHeading">/);
  assert.match(mainContent, /<h2\s+class="sr-only"\s+id="peersHeading"\s+data-i18n="accessibility\.peersHeading">/);
  assert.match(
    mainContent,
    /<section\s+class="security-section"\s+id="securitySection"\s+aria-labelledby="securityTitle">/
  );
  assert.match(mainContent, /<h2\s+class="security-title"\s+id="securityTitle"/);

  // Verify heading order has no skipped levels (h1 -> h2 -> h3 only)
  const headingLevels = [...html.matchAll(/<h([1-6])\b/g)].map(m => Number(m[1]));
  assert.equal(headingLevels[0], 1, 'First heading in document must be h1');
  for (let i = 1; i < headingLevels.length; i++) {
    assert.ok(
      headingLevels[i] <= headingLevels[i - 1] + 1,
      `Heading level skipped from h${headingLevels[i - 1]} to h${headingLevels[i]} at index ${i}`
    );
  }
});

test('public/index.html has native BCP 47 lang attributes on all 9 language menu items and dir="rtl" on Arabic', () => {
  const expectedLangs = [
    ['zh', 'zh-CN'],
    ['zh-HK', 'zh-HK'],
    ['en', 'en'],
    ['ja', 'ja'],
    ['ko', 'ko'],
    ['es', 'es'],
    ['fr', 'fr'],
    ['de', 'de'],
    ['ar', 'ar'],
  ];

  for (const [dataLang, bcp47] of expectedLangs) {
    const pattern = new RegExp(
      `<button[^>]*data-lang="${dataLang}"[^>]*lang="${bcp47}"[^>]*>`
    );
    assert.match(html, pattern, `Missing lang="${bcp47}" on data-lang="${dataLang}"`);
  }

  assert.match(
    html,
    /<button[^>]*data-lang="ar"[^>]*lang="ar"[^>]*dir="rtl"[^>]*>/,
    'Arabic language button must have dir="rtl"'
  );
});

test('public/index.html labels mobileBottomBar with data-i18n-aria-label', () => {
  assert.match(
    html,
    /<nav\s+class="mobile-bottom-bar"\s+id="mobileBottomBar"\s+data-i18n-aria-label="navigation\.mobileNavLabel"/
  );
});

test('public/style.css defines .sr-only and RTL-compatible .skip-link with logical inset properties', () => {
  assert.match(css, /\.sr-only\s*\{/);
  assert.match(css, /\.skip-link\s*\{[\s\S]*?inset-inline-start:/);
  assert.match(css, /\.skip-link\s*\{[\s\S]*?inset-block-start:/);
});

test('I18n.translatePage() hydrates [data-i18n-alt] and [data-i18n-aria-label]', () => {
  const createEl = (attrs) => {
    const map = new Map(Object.entries(attrs));
    return {
      textContent: '',
      placeholder: '',
      title: '',
      innerHTML: '',
      getAttribute: (k) => map.get(k) ?? null,
      setAttribute: (k, v) => map.set(k, v),
    };
  };

  const previewImg = createEl({ 'data-i18n-alt': 'chat.imagePreview', alt: '预览' });
  const fullscreenImg = createEl({ 'data-i18n-alt': 'chat.imageFullscreen', alt: '全屏预览' });
  const mobileNav = createEl({ 'data-i18n-aria-label': 'navigation.mobileNavLabel', 'aria-label': '主导航' });

  const prevDocument = globalThis.document;
  const prevWindow = globalThis.window;
  globalThis.window = { location: { href: 'http://localhost/', origin: 'http://localhost', pathname: '/' } };
  globalThis.document = {
    documentElement: { lang: '', dir: '' },
    head: { appendChild: () => {} },
    title: '',
    createElement: () => ({ setAttribute: () => {}, content: '', rel: '', href: '' }),
    querySelector: () => null,
    querySelectorAll: (selector) => {
      if (selector === '[data-i18n-alt]') return [previewImg, fullscreenImg];
      if (selector === '[data-i18n-aria-label]') return [mobileNav];
      return [];
    },
  };

  try {
    const instance = new I18n();
    const enData = JSON.parse(fs.readFileSync(path.join(repoRoot, 'public/locales/en.json'), 'utf8'));
    const arData = JSON.parse(fs.readFileSync(path.join(repoRoot, 'public/locales/ar.json'), 'utf8'));
    instance.translations.en = enData;
    instance.translations.ar = arData;

    instance.locale = 'en';
    instance.translatePage();
    assert.equal(previewImg.getAttribute('alt'), enData.chat.imagePreview);
    assert.equal(fullscreenImg.getAttribute('alt'), enData.chat.imageFullscreen);
    assert.equal(mobileNav.getAttribute('aria-label'), enData.navigation.mobileNavLabel);
    assert.equal(globalThis.document.documentElement.lang, 'en-US');
    assert.equal(globalThis.document.documentElement.dir, 'ltr');

    instance.locale = 'ar';
    instance.translatePage();
    assert.equal(previewImg.getAttribute('alt'), arData.chat.imagePreview);
    assert.equal(fullscreenImg.getAttribute('alt'), arData.chat.imageFullscreen);
    assert.equal(mobileNav.getAttribute('aria-label'), arData.navigation.mobileNavLabel);
    assert.equal(globalThis.document.documentElement.lang, 'ar-SA');
    assert.equal(globalThis.document.documentElement.dir, 'rtl');
  } finally {
    globalThis.document = prevDocument;
    globalThis.window = prevWindow;
  }
});
