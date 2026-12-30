/**
 * CloudDrop - Client auth error classification, close handling, and modal feedback tests
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// Prevent app.js from auto-booting when imported
globalThis.__CLOUDDROP_NO_AUTO_INIT__ = true;

// ---- Minimal DOM + Browser stubs ----
class El {
  constructor(id = '', tag = 'div') {
    this.id = id;
    this.tagName = tag.toUpperCase();
    this._classes = new Set();
    this.children = [];
    this.style = {};
    this._textContent = '';
    this._innerHTML = '';
    this.value = '';
    this.disabled = false;
    this.readOnly = false;
    this.type = 'text';
    this.attributes = new Map();
    this._listeners = new Map();
    this.focused = false;
    this.classList = {
      add: (...cs) => cs.forEach((c) => this._classes.add(c)),
      remove: (...cs) => cs.forEach((c) => this._classes.delete(c)),
      contains: (c) => this._classes.has(c),
      toggle: (c, on) => {
        if (on === undefined) {
          if (this._classes.has(c)) this._classes.delete(c);
          else this._classes.add(c);
        } else if (on) {
          this._classes.add(c);
        } else {
          this._classes.delete(c);
        }
      }
    };
  }
  get textContent() { return this._textContent; }
  set textContent(v) {
    const s = String(v ?? '');
    this._textContent = s;
    this._innerHTML = s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  get innerHTML() { return this._innerHTML; }
  set innerHTML(v) { this._innerHTML = String(v ?? ''); }
  setAttribute(k, v) { this.attributes.set(k, String(v)); }
  getAttribute(k) { return this.attributes.get(k) ?? null; }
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
  click() { this.dispatch('click', {}); }
  focus() { this.focused = true; document.activeElement = this; }
  closest(sel) { return sel === '.modal' ? this._modal : null; }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  appendChild(child) { this.children.push(child); return child; }
  remove() {}
}

class MemoryStorage {
  constructor() { this.map = new Map(); }
  getItem(k) { return this.map.has(k) ? this.map.get(k) : null; }
  setItem(k, v) { this.map.set(k, String(v)); }
  removeItem(k) { this.map.delete(k); }
  clear() { this.map.clear(); }
}

const byId = new Map();
const backdrops = [];
const docListeners = new Map();

function ensureEl(id, tag = 'div') {
  if (!byId.has(id)) byId.set(id, new El(id, tag));
  return byId.get(id);
}

for (const modalId of ['joinRoomModal', 'createSecureRoomModal', 'receiveModal', 'transferModal', 'fileDownloadModal']) {
  const modal = ensureEl(modalId);
  const backdrop = new El(`${modalId}-backdrop`);
  backdrop._modal = modal;
  modal.backdrop = backdrop;
  backdrops.push(backdrop);
}

for (const id of [
  'roomInput', 'joinRoomPassword', 'joinRoomPasswordSection', 'joinRoomConfirm',
  'joinRoomCancel', 'joinRoomModalClose', 'joinPasswordToggle',
  'secureRoomCode', 'secureRoomPassword', 'createSecureRoomConfirm',
  'createSecureRoomCancel', 'createSecureRoomClose', 'createPasswordToggle',
  'createSecureRoomStatus', 'peersGrid', 'roomCode', 'mobileRoomCode',
  'roomLockIcon', 'connectionStatus', 'statusText', 'toastContainer',
  'deviceName', 'emptyState', 'quickJoinInputs'
]) {
  ensureEl(id);
}

const statusTextChild = new El('', 'span');
byId.get('connectionStatus').querySelector = (sel) => (sel === '.status-text' ? statusTextChild : null);

globalThis.localStorage = new MemoryStorage();
globalThis.sessionStorage = new MemoryStorage();
globalThis.document = {
  body: new El('body', 'body'),
  documentElement: {
    setAttribute() {},
    style: { setProperty() {} },
    classList: new El().classList
  },
  hidden: false,
  activeElement: null,
  getElementById: (id) => byId.get(id) || null,
  createElement: (tag) => new El('', tag),
  querySelectorAll: (sel) => {
    if (sel === '.modal-backdrop') return backdrops;
    if (sel === '.modal.active') {
      return [...byId.values()].filter((el) => el.classList.contains('active'));
    }
    return [];
  },
  querySelector: () => null,
  addEventListener: (type, fn) => {
    if (!docListeners.has(type)) docListeners.set(type, []);
    docListeners.get(type).push(fn);
  },
  dispatch: (type, ev) => { for (const fn of docListeners.get(type) || []) fn(ev); }
};
globalThis.window = {
  matchMedia: () => ({ matches: false, addEventListener() {} }),
  addEventListener() {},
  location: { protocol: 'http:', host: 'localhost:8787', href: 'http://localhost:8787/', search: '' }
};
globalThis.location = globalThis.window.location;
globalThis.history = { pushState() {}, replaceState() {} };
Object.defineProperty(globalThis, 'navigator', {
  value: { userAgent: 'Mozilla/5.0 NodeTest', language: 'en-US', languages: ['en-US'] },
  configurable: true
});

class MockWebSocket {
  static OPEN = 1;
  static CLOSED = 3;
  constructor(url) {
    this.url = url;
    this.readyState = MockWebSocket.OPEN;
    this.sent = [];
    this.closed = null;
    this.onopen = null;
    this.onmessage = null;
    this.onclose = null;
    this.onerror = null;
    MockWebSocket.instances.push(this);
  }
  send(data) { this.sent.push(JSON.parse(data)); }
  close(code, reason) {
    this.readyState = MockWebSocket.CLOSED;
    this.closed = { code, reason };
  }
}
MockWebSocket.instances = [];
globalThis.WebSocket = MockWebSocket;

const ui = await import('../public/js/ui.js');
const { i18n } = await import('../public/js/i18n.js');
const { SESSION_KEYS } = await import('../public/js/config.js');
const { CloudDrop } = await import('../public/js/app.js');

// Load English translations into i18n so i18n.t() returns real copy
const enTranslations = JSON.parse(
  fs.readFileSync(path.resolve('public/locales/en.json'), 'utf8')
);
i18n.translations = { en: enTranslations };
i18n.locale = 'en';
i18n.isReady = true;

async function waitForWs(prevCount) {
  const deadline = Date.now() + 3000;
  while (MockWebSocket.instances.length <= prevCount) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for WebSocket');
    await new Promise((r) => setTimeout(r, 15));
  }
  return MockWebSocket.instances[MockWebSocket.instances.length - 1];
}

ui.setupModalCloseHandlers();

function extractText(el) {
  return [el.textContent || '', el.innerHTML || '', ...(el.children || []).map(extractText)].join(' ');
}

function captureToasts() {
  const toasts = [];
  const container = byId.get('toastContainer');
  container.children = [];
  const origAppend = container.appendChild.bind(container);
  container.appendChild = (el) => {
    toasts.push(extractText(el));
    return origAppend(el);
  };
  return {
    toasts,
    restore: () => { container.appendChild = origAppend; }
  };
}

function resetDom() {
  ui.hideAllModals();
  for (const id of ['joinRoomModal', 'createSecureRoomModal', 'receiveModal', 'transferModal', 'fileDownloadModal']) {
    ui.unregisterModal(id);
  }
  byId.get('roomInput').value = '';
  byId.get('roomInput').disabled = false;
  byId.get('joinRoomPassword').value = '';
  byId.get('joinRoomPassword').disabled = false;
  byId.get('joinRoomPassword').focused = false;
  byId.get('joinRoomPasswordSection').style.display = 'none';
  byId.get('createSecureRoomStatus').style.display = 'none';
  sessionStorage.clear();
  MockWebSocket.instances = [];
}

// ---- Tests ----

test('all 9 locale files contain the new auth/modal i18n keys', () => {
  const localesDir = path.resolve('public/locales');
  const files = fs.readdirSync(localesDir).filter((f) => f.endsWith('.json'));
  assert.equal(files.length, 9);
  for (const file of files) {
    const data = JSON.parse(fs.readFileSync(path.join(localesDir, file), 'utf8'));
    assert.ok(data.room?.checkPasswordFailed, `${file} missing room.checkPasswordFailed`);
    assert.ok(data.room?.creatingSecureStatus, `${file} missing room.creatingSecureStatus`);
    assert.ok(data.room?.joining, `${file} missing room.joining`);
  }
});

test('checkRoomPassword distinguishes ok/hasPassword from HTTP 500, network, and JSON errors', async () => {
  const app = new CloudDrop();
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ hasPassword: true }) });
    assert.deepEqual(await app.checkRoomPassword('ABC123'), { ok: true, hasPassword: true });

    globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ hasPassword: false }) });
    assert.deepEqual(await app.checkRoomPassword('ABC123'), { ok: true, hasPassword: false });

    globalThis.fetch = async () => ({ ok: false, status: 500, json: async () => ({ error: 'boom' }) });
    assert.deepEqual(await app.checkRoomPassword('ABC123'), { ok: false, error: 'HTTP_500' });

    globalThis.fetch = async () => { throw new Error('offline'); };
    assert.deepEqual(await app.checkRoomPassword('ABC123'), { ok: false, error: 'offline' });

    globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('bad json'); } });
    const badJson = await app.checkRoomPassword('ABC123');
    assert.equal(badJson.ok, false);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('restoreSecureRoomSession preserves cached password when checkRoomPassword fails', async () => {
  resetDom();
  const app = new CloudDrop();
  app.rememberSecureRoomSession('ABC123', 'secret123');

  const restoredErr = await app.restoreSecureRoomSession('ABC123', { ok: false, error: 'HTTP_500' });
  assert.equal(restoredErr, false);
  assert.ok(sessionStorage.getItem(SESSION_KEYS.SECURE_ROOM), 'sessionStorage password must be preserved on network error');

  const restoredUnprotected = await app.restoreSecureRoomSession('ABC123', { ok: true, hasPassword: false });
  assert.equal(restoredUnprotected, false);
  assert.equal(sessionStorage.getItem(SESSION_KEYS.SECURE_ROOM), null, 'sessionStorage password should clear when room is confirmed unprotected');
});

test('init() on /api/room/check-password failure preserves sessionStorage and does not connect unprotected', async () => {
  resetDom();
  const app = new CloudDrop();
  app.rememberSecureRoomSession('ABC123', 'secret123');

  globalThis.location.search = '?room=ABC123';
  const origFetch = globalThis.fetch;
  const origI18nInit = i18n.init;
  let connected = false;
  app.connectWebSocket = () => { connected = true; };
  app.setupEventListeners = () => {};
  app.bootstrapUI = async () => {};
  app.setupLanguageSwitcher = () => {};
  i18n.init = async () => {};

  const { toasts, restore } = captureToasts();
  try {
    globalThis.fetch = async () => ({ ok: false, status: 500 });
    await app.init();

    assert.equal(connected, false, 'init must not connect as unprotected when checkRoomPassword fails');
    assert.ok(sessionStorage.getItem(SESSION_KEYS.SECURE_ROOM), 'init must preserve saved sessionStorage password');
    assert.equal(byId.get('joinRoomModal').classList.contains('active'), true, 'joinRoomModal should open for retry');
    assert.ok(toasts.some((t) => t.includes(enTranslations.room.checkPasswordFailed)), 'retryable error toast must appear');
  } finally {
    restore();
    globalThis.fetch = origFetch;
    i18n.init = origI18nInit;
    globalThis.location.search = '';
  }
});

test('handleJoinRoomSubmit and handleQuickJoin do not join unprotected on checkRoomPassword error', async () => {
  resetDom();
  const app = new CloudDrop();
  let joined = false;
  app.joinRoom = () => { joined = true; };

  const origFetch = globalThis.fetch;
  const { toasts, restore } = captureToasts();
  try {
    globalThis.fetch = async () => ({ ok: false, status: 500 });

    // 1. Join modal submit
    byId.get('roomInput').value = 'ABC123';
    byId.get('joinRoomPassword').value = '';
    ui.showModal('joinRoomModal');
    await app.handleJoinRoomSubmit();
    assert.equal(joined, false);
    assert.equal(byId.get('joinRoomModal').classList.contains('active'), true);

    // 2. Quick join
    app.getQuickJoinCode = () => 'ABC123';
    app.triggerHaptic = () => {};
    await app.handleQuickJoin();
    assert.equal(joined, false);

    assert.ok(toasts.length >= 2);
    assert.ok(toasts.every((t) => t.includes(enTranslations.room.checkPasswordFailed)));
  } finally {
    restore();
    globalThis.fetch = origFetch;
  }
});

test('createSecureRoom keeps create modal open on WS close/error during 3200ms delay and fails immediately', async () => {
  resetDom();
  const app = new CloudDrop();
  ui.showModal('createSecureRoomModal');
  const { toasts, restore } = captureToasts();

  try {
    const start = Date.now();
    const prevWs = MockWebSocket.instances.length;
    const createPromise = app.createSecureRoom('ABC123', 'secret123');

    const ws = await waitForWs(prevWs);
    assert.ok(ws, 'WebSocket should have been opened');

    // Simulate server sending joined -> starts 3200ms delay timer
    app.handleSignaling({ type: 'joined', peerId: 'p1', roomCode: 'ABC123', peers: [] });
    assert.ok(app._setPasswordDelayTimer, '3200ms delay timer should be active');

    // Drop WS mid-delay
    ws.onclose({ code: 1006, reason: 'abnormal' });

    const ok = await createPromise;
    const elapsed = Date.now() - start;

    assert.equal(ok, false);
    assert.ok(elapsed < 2000, `Expected immediate failure on WS close, took ${elapsed}ms`);
    assert.equal(app._setPasswordDelayTimer, null, '3200ms delay timer must be cleared');
    assert.equal(byId.get('createSecureRoomModal').classList.contains('active'), true, 'createSecureRoomModal must stay open on WS drop');
    assert.equal(byId.get('joinRoomModal').classList.contains('active'), false, 'joinRoomModal must NOT open on WS drop');
    assert.ok(toasts.some((t) => t.includes(enTranslations.errors.connectionFailed)), 'connection error toast must appear');
  } finally {
    restore();
  }
});

test('createSecureRoom closes create modal and opens joinRoomModal only for PASSWORD_ALREADY_SET / PASSWORD_REQUIRED', async () => {
  resetDom();
  const app = new CloudDrop();

  for (const errorCode of ['PASSWORD_ALREADY_SET', 'PASSWORD_REQUIRED']) {
    resetDom();
    ui.showModal('createSecureRoomModal');
    const prevWs = MockWebSocket.instances.length;
    const createPromise = app.createSecureRoom('ABC123', 'secret123');
    const ws = await waitForWs(prevWs);
    await ws.onmessage({ data: JSON.stringify({ type: 'error', error: errorCode }) });

    const ok = await createPromise;
    assert.equal(ok, false);
    assert.equal(byId.get('createSecureRoomModal').classList.contains('active'), false, `${errorCode} should close create modal`);
    assert.equal(byId.get('joinRoomModal').classList.contains('active'), true, `${errorCode} should open join modal`);
    assert.equal(byId.get('joinRoomPasswordSection').style.display, 'block', `${errorCode} should show password section`);
  }

  for (const errorCode of ['FORBIDDEN', 'INVALID_PASSWORD_HASH']) {
    resetDom();
    ui.showModal('createSecureRoomModal');
    const prevWs = MockWebSocket.instances.length;
    const createPromise = app.createSecureRoom('ABC123', 'secret123');
    const ws = await waitForWs(prevWs);
    await ws.onmessage({ data: JSON.stringify({ type: 'error', error: errorCode }) });

    const ok = await createPromise;
    assert.equal(ok, false);
    assert.equal(byId.get('createSecureRoomModal').classList.contains('active'), true, `${errorCode} should keep create modal open`);
    assert.equal(byId.get('joinRoomModal').classList.contains('active'), false, `${errorCode} should not open join modal`);
  }
});

test('unauthenticated challenge detaches onclose, shows one passwordRequired toast, and opens joinRoomModal focused', async () => {
  resetDom();
  const app = new CloudDrop();
  app.connectWebSocket();
  const ws = MockWebSocket.instances[MockWebSocket.instances.length - 1];
  const origOnClose = ws.onclose;
  assert.equal(typeof origOnClose, 'function');

  const { toasts, restore } = captureToasts();
  try {
    await ws.onmessage({
      data: JSON.stringify({ type: 'challenge', data: { nonce: 'n1', roomCode: 'XYZ789' } })
    });

    assert.equal(ws.onclose, null, 'ws.onclose must be detached before close');
    assert.equal(ws.onmessage, null, 'ws.onmessage must be detached before close');
    assert.deepEqual(ws.closed, { code: 4002, reason: 'password required' });
    assert.equal(byId.get('joinRoomModal').classList.contains('active'), true, 'joinRoomModal must open immediately');
    assert.equal(byId.get('joinRoomPasswordSection').style.display, 'block');
    assert.equal(byId.get('joinRoomPassword').focused, true, 'password input must be focused');
    assert.equal(toasts.length, 1, 'exactly one toast must be shown');
    assert.ok(toasts[0].includes(enTranslations.room.passwordRequired));
  } finally {
    restore();
  }
});

test('setSecureCreateBusy toggles localized 3-second verification status copy and disables controls', () => {
  resetDom();
  const app = new CloudDrop();

  app.setSecureCreateBusy(true);
  assert.equal(byId.get('createSecureRoomConfirm').disabled, true);
  assert.equal(byId.get('createSecureRoomConfirm').classList.contains('is-busy'), true);
  assert.equal(byId.get('createSecureRoomConfirm').getAttribute('aria-busy'), 'true');
  assert.equal(byId.get('createSecureRoomStatus').style.display, 'block');
  assert.equal(byId.get('createSecureRoomStatus').textContent, enTranslations.room.creatingSecureStatus);
  assert.equal(byId.get('secureRoomPassword').disabled, true);

  app.setSecureCreateBusy(false);
  assert.equal(byId.get('createSecureRoomConfirm').disabled, false);
  assert.equal(byId.get('createSecureRoomConfirm').classList.contains('is-busy'), false);
  assert.equal(byId.get('createSecureRoomConfirm').getAttribute('aria-busy'), 'false');
  assert.equal(byId.get('createSecureRoomStatus').style.display, 'none');
  assert.equal(byId.get('secureRoomPassword').disabled, false);
});

test('join modal busy state blocks duplicate submissions, supports Enter in #joinRoomPassword, and blocks backdrop/Esc dismiss', async () => {
  resetDom();
  const app = new CloudDrop();
  app.registerModalPolicies();

  let resolveJoin;
  let joinCalls = 0;
  app.joinSecureRoom = () => {
    joinCalls++;
    return new Promise((r) => { resolveJoin = r; });
  };
  let switchedTo = null;
  app.switchRoom = (c) => { switchedTo = c; };

  byId.get('roomInput').value = 'ABC123';
  byId.get('joinRoomPassword').value = 'secret123';
  ui.showModal('joinRoomModal');

  // Wire listeners on joinRoomPassword Enter + joinRoomConfirm click via handleJoinRoomSubmit
  const firstSubmit = app.handleJoinRoomSubmit();

  // While in flight: busy classes, disabled controls, duplicate submit blocked, backdrop/Esc blocked
  assert.equal(app._joinRoomPending, true);
  assert.equal(byId.get('joinRoomConfirm').classList.contains('is-busy'), true);
  assert.equal(byId.get('joinRoomConfirm').getAttribute('aria-busy'), 'true');
  assert.equal(byId.get('joinRoomConfirm').disabled, true);
  assert.equal(byId.get('roomInput').disabled, true);
  assert.equal(byId.get('joinRoomPassword').disabled, true);

  // Attempt duplicate submission
  await app.handleJoinRoomSubmit();
  assert.equal(joinCalls, 1, 'duplicate submission must be ignored while busy');

  // Attempt backdrop click and Escape dismiss
  byId.get('joinRoomModal').backdrop.click();
  document.dispatch('keydown', { key: 'Escape', preventDefault() {} });
  assert.equal(byId.get('joinRoomModal').classList.contains('active'), true, 'joinRoomModal must not dismiss while busy');

  // Complete submission
  resolveJoin(true);
  await firstSubmit;

  assert.equal(app._joinRoomPending, false);
  assert.equal(byId.get('joinRoomConfirm').classList.contains('is-busy'), false);
  assert.equal(byId.get('joinRoomConfirm').disabled, false);
  assert.equal(byId.get('joinRoomModal').classList.contains('active'), false);
  assert.equal(switchedTo, 'ABC123');
});

test('pressing Enter in #joinRoomPassword triggers shared handleJoinRoomSubmit', async () => {
  resetDom();
  const app = new CloudDrop();
  let calls = 0;
  app.handleJoinRoomSubmit = async () => { calls++; };

  const origGetById = document.getElementById;
  document.getElementById = (id) => ensureEl(id);
  try {
    app.setupEventListeners();
  } finally {
    document.getElementById = origGetById;
  }

  let prevented = false;
  byId.get('joinRoomPassword').dispatch('keydown', {
    key: 'Enter',
    preventDefault: () => { prevented = true; }
  });
  assert.equal(prevented, true);
  assert.equal(calls, 1, 'Enter in #joinRoomPassword must invoke handleJoinRoomSubmit');
});
