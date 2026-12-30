/**
 * CloudDrop - 启动并行化与身份密钥预热回归测试（node --test）
 * 覆盖：
 * 1. 默认首页不等待 /locales/*.json 完成即启动 connectWebSocket
 * 2. ?room= 链接并发发起 /api/room/check-password 与 /locales/*.json
 * 3. 加密房间无缓存密码时等待 i18n 就绪后再弹密码框，并完整执行 setupEventListeners / bootstrapUI
 * 4. 加密房间有 sessionStorage 缓存密码时不等待 i18n 即自动恢复连接，提示 toast 等 i18n 就绪后展示
 * 5. sendJoinMessage 在身份密钥预热完成时于 ws.onopen 同步发送 join
 * 6. CryptoManager 并发去重（getOrCreateIdentityKeyPair 最多打开一次 IndexedDB、SPKI 缓存、ECDH 并发共享）
 * 7. IndexedDB 不可用时的临时 ECDSA 密钥回退
 * 8. 延迟加载翻译完成后重绘连接状态、房间占位符、安全徽章、语言切换器与首次访问设备名
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

function createDeferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class FakeClassList {
  constructor(initial = []) {
    this.set = new Set(initial);
  }
  add(...names) {
    names.forEach((n) => {
      this.set.add(n);
    });
  }
  remove(...names) {
    names.forEach((n) => {
      this.set.delete(n);
    });
  }
  contains(name) {
    return this.set.has(name);
  }
  toggle(name, force) {
    if (force === undefined) {
      if (this.set.has(name)) {
        this.set.delete(name);
        return false;
      }
      this.set.add(name);
      return true;
    }
    if (force) this.set.add(name);
    else this.set.delete(name);
    return !!force;
  }
}

class FakeElement {
  constructor(tag = 'div', id = '') {
    this.tagName = tag.toUpperCase();
    this.id = id;
    this.className = '';
    this.classList = new FakeClassList();
    this.dataset = {};
    this.style = {};
    this.attributes = new Map();
    this.children = [];
    this.parentNode = null;
    this._textContent = '';
    this._innerHTML = '';
    this.title = '';
    this.value = '';
    this.placeholder = '';
    this.readOnly = false;
    this.disabled = false;
    this.focused = false;
    this.listeners = new Map();
  }
  get textContent() {
    return this._textContent;
  }
  set textContent(val) {
    this._textContent = String(val ?? '');
    this._innerHTML = this._textContent
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }
  get innerHTML() {
    return this._innerHTML;
  }
  set innerHTML(val) {
    this._innerHTML = String(val ?? '');
  }
  setAttribute(k, v) {
    this.attributes.set(k, String(v));
    if (k === 'id') this.id = String(v);
  }
  getAttribute(k) {
    return this.attributes.get(k) ?? null;
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    const arr = this.listeners.get(type);
    if (!arr) return;
    const i = arr.indexOf(fn);
    if (i >= 0) arr.splice(i, 1);
  }
  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx >= 0) this.parentNode.children.splice(idx, 1);
    this.parentNode = null;
  }
  contains(node) {
    if (node === this) return true;
    return this.children.some((c) => c.contains?.(node));
  }
  focus() {
    this.focused = true;
  }
  querySelector(sel) {
    return this.querySelectorAll(sel)[0] || null;
  }
  querySelectorAll(sel) {
    const results = [];
    const match = (el) => {
      if (sel.startsWith('.')) {
        const cls = sel.slice(1);
        return (
          el.classList.contains(cls) || el.className.split(/\s+/).includes(cls)
        );
      }
      if (sel.startsWith('[') && sel.endsWith(']')) {
        const attr = sel.slice(1, -1);
        return el.attributes.has(attr);
      }
      return false;
    };
    const walk = (el) => {
      for (const c of el.children) {
        if (match(c)) results.push(c);
        walk(c);
      }
    };
    walk(this);
    return results;
  }
}

function createStorage() {
  const map = new Map();
  return {
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      map.set(k, String(v));
    },
    removeItem(k) {
      map.delete(k);
    },
    clear() {
      map.clear();
    },
  };
}

function createDomEnvironment(search = '') {
  const elementsById = new Map();
  const root = new FakeElement('html');
  const head = new FakeElement('head');
  const body = new FakeElement('body');
  root.appendChild(head);
  root.appendChild(body);

  const register = (id, tag = 'div') => {
    const el = new FakeElement(tag, id);
    elementsById.set(id, el);
    body.appendChild(el);
    return el;
  };

  // Header & status elements
  const connStatus = register('connectionStatus', 'span');
  const statusText = new FakeElement('span');
  statusText.classList.add('status-text');
  statusText.setAttribute('data-i18n', 'common.connecting');
  statusText.textContent = '连接中...';
  connStatus.appendChild(statusText);

  const roomCode = register('roomCode', 'span');
  roomCode.textContent = '-';
  register('roomLockIcon', 'span');
  register('deviceName', 'span');
  register('peersGrid', 'div');
  register('emptyState', 'div');
  register('toastContainer', 'div');

  // Language switcher
  register('languageBtn', 'button');
  const languageMenu = register('languageMenu', 'div');
  for (const lang of ['en', 'zh']) {
    const item = new FakeElement('button');
    item.classList.add('language-menu-item');
    item.setAttribute('data-lang', lang);
    languageMenu.appendChild(item);
  }
  register('currentLanguageCode', 'span');
  register('currentLanguageFlag', 'svg');

  // Join room modal
  const joinModal = register('joinRoomModal', 'div');
  const joinTitle = new FakeElement('h3');
  joinTitle.setAttribute('data-i18n', 'room.joinTitle');
  joinTitle.textContent = '加入房间';
  joinModal.appendChild(joinTitle);
  register('roomInput', 'input');
  register('joinRoomPasswordSection', 'div');
  register('joinRoomPassword', 'input');

  const doc = {
    documentElement: root,
    head,
    body,
    hidden: false,
    title: 'CloudDrop',
    getElementById(id) {
      return elementsById.get(id) || null;
    },
    createElement(tag) {
      return new FakeElement(tag);
    },
    querySelector(sel) {
      if (sel.startsWith('#')) return elementsById.get(sel.slice(1)) || null;
      return root.querySelector(sel);
    },
    querySelectorAll(sel) {
      return root.querySelectorAll(sel);
    },
    addEventListener() {},
    removeEventListener() {},
  };

  const url = `https://cloudrop.test/${search}`;
  const loc = {
    href: url,
    origin: 'https://cloudrop.test',
    pathname: '/',
    protocol: 'https:',
    host: 'cloudrop.test',
    search,
  };

  const winListeners = new Map();
  const win = {
    __CLOUDDROP_DISABLE_AUTO_INIT__: true,
    location: loc,
    innerWidth: 1280,
    innerHeight: 800,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    history: { replaceState() {}, pushState() {} },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener() {},
    dispatchEvent(evt) {
      (winListeners.get(evt.type) || []).forEach((fn) => {
        fn(evt);
      });
    },
  };

  return { doc, win, loc, elementsById };
}

class FakeWebSocket {
  static OPEN = 1;
  static CLOSED = 3;
  static instances = [];

  constructor(url) {
    this.url = url;
    this.readyState = 0; // CONNECTING
    this.sent = [];
    this.onopen = null;
    this.onmessage = null;
    this.onclose = null;
    this.onerror = null;
    FakeWebSocket.instances.push(this);
  }
  send(payload) {
    this.sent.push(JSON.parse(payload));
  }
  close(code = 1000, reason = '') {
    this.readyState = FakeWebSocket.CLOSED;
    if (this.onclose) this.onclose({ code, reason });
  }
  triggerOpen() {
    this.readyState = FakeWebSocket.OPEN;
    if (this.onopen) this.onopen();
  }
  triggerMessage(obj) {
    if (this.onmessage) this.onmessage({ data: JSON.stringify(obj) });
  }
}

const EN_LOCALE = {
  common: {
    connecting: 'Connecting...',
    connected: 'Connected',
    disconnected: 'Disconnected',
  },
  header: {
    connectionStatus: {
      connecting: 'Connecting to server',
      connected: 'Connected to server',
      disconnected: 'Disconnected from server',
    },
  },
  room: {
    autoAssigning: 'Auto-assigning...',
    autoAssigned: 'Joined room {{room}}',
    joinTitle: 'Join Room',
    secureRoomActive: 'Secure room active',
    clickToCreateSecure: 'Click to create secure room',
    secureSessionRestored: 'Secure room session restored',
    passwordError: 'Incorrect password',
    passwordRequired: 'Password required',
  },
  toast: {
    peerJoined: '{{name}} joined',
  },
  deviceNames: {
    adjectives: ['Swift'],
    nouns: ['Falcon'],
  },
  deviceTypes: {
    desktop: 'Desktop',
    mobile: 'Mobile',
    tablet: 'Tablet',
  },
  transfer: {
    modes: {
      waiting: 'Waiting',
    },
  },
  chat: {
    placeholder: 'Type a message',
  },
  seo: {
    title: 'CloudDrop EN',
  },
};

// Bootstrap minimal globals BEFORE importing app.js so auto-init stays disabled
const initialEnv = createDomEnvironment('');
globalThis.window = initialEnv.win;
globalThis.document = initialEnv.doc;
globalThis.location = initialEnv.loc;
globalThis.localStorage = createStorage();
globalThis.sessionStorage = createStorage();
Object.defineProperty(globalThis, 'navigator', {
  value: {
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/120.0.0.0',
    language: 'en-US',
    maxTouchPoints: 0,
  },
  configurable: true,
});
globalThis.WebSocket = FakeWebSocket;
globalThis.CustomEvent = class CustomEvent {
  constructor(type, init = {}) {
    this.type = type;
    this.detail = init.detail;
  }
};

const { CloudDrop } = await import('../public/js/app.js');
const { CryptoManager, cryptoManager } = await import('../public/js/crypto.js');
const { i18n } = await import('../public/js/i18n.js');

function setupTestEnv(search = '') {
  const env = createDomEnvironment(search);
  globalThis.window = env.win;
  globalThis.document = env.doc;
  globalThis.location = env.loc;
  globalThis.localStorage = createStorage();
  globalThis.sessionStorage = createStorage();
  FakeWebSocket.instances = [];
  i18n.translations = {};
  i18n.locale = 'zh';
  i18n.isReady = false;
  return env;
}

function stubAppUIHooks(app) {
  let setupListenersCalled = 0;
  let bootstrapUICalled = 0;
  app.setupEventListeners = () => {
    setupListenersCalled++;
  };
  const origBootstrap = app.bootstrapUI.bind(app);
  app.bootstrapUI = async () => {
    bootstrapUICalled++;
    app.setupKeyboardDetection = () => {};
    app.setupVisualViewport = () => {};
    app.checkNotificationPermission = async () => {};
    await origBootstrap();
  };
  return {
    get setupListenersCalled() {
      return setupListenersCalled;
    },
    get bootstrapUICalled() {
      return bootstrapUICalled;
    },
  };
}

test('默认首页（无 ?room=）：在 /locales/*.json 完成前即启动 connectWebSocket，翻译完成后重绘 UI 且不闪现原始键', async () => {
  const env = setupTestEnv('?lang=en');
  const localeDeferred = createDeferred();
  const fetchCalls = [];

  globalThis.fetch = (url) => {
    fetchCalls.push(String(url));
    if (String(url).startsWith('/locales/')) {
      return localeDeferred.promise.then(() => ({
        ok: true,
        json: async () => EN_LOCALE,
      }));
    }
    if (String(url) === '/api/ice-servers') {
      return Promise.resolve({
        ok: true,
        json: async () => ({ iceServers: [] }),
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  // Pre-seed cached device key to verify synchronous join on ws.onopen
  await cryptoManager.getDevicePublicKey();

  const app = new CloudDrop();
  const hooks = stubAppUIHooks(app);

  const initPromise = app.init();
  await initPromise;

  // 1. connectWebSocket MUST have started while /locales/en.json is still pending!
  assert.ok(fetchCalls.includes('/locales/en.json'));
  assert.equal(
    FakeWebSocket.instances.length,
    1,
    'WebSocket should open before locale JSON resolves',
  );
  assert.equal(hooks.setupListenersCalled, 1);
  assert.equal(hooks.bootstrapUICalled, 1);

  const ws = FakeWebSocket.instances[0];
  ws.triggerOpen();

  // 2. Prewarmed identity key -> join frame sent synchronously inside ws.onopen!
  assert.equal(
    ws.sent.length,
    1,
    'join frame should be sent synchronously when device key is prewarmed',
  );
  assert.equal(ws.sent[0].type, 'join');
  assert.ok(
    ws.sent[0].data.deviceKey,
    'join frame should include prewarmed deviceKey',
  );

  // 3. Before locale JSON resolves, connection status must NOT show raw key 'common.connected'
  const statusText = env.elementsById
    .get('connectionStatus')
    .querySelector('.status-text').textContent;
  assert.notEqual(statusText, 'common.connected');
  assert.notEqual(
    env.elementsById.get('roomCode').textContent,
    'room.autoAssigning',
  );

  // 4. Simulate server sending `joined` BEFORE locale JSON resolves
  ws.triggerMessage({
    type: 'joined',
    peerId: 'peer-self',
    roomCode: 'AUTO99',
    peers: [],
  });
  const toastContainer = env.elementsById.get('toastContainer');
  assert.equal(
    toastContainer.children.length,
    0,
    'startup autoAssigned toast should wait for i18n readiness',
  );

  // 5. Now resolve /locales/en.json
  localeDeferred.resolve();
  await app._i18nReady;
  await new Promise((r) => setTimeout(r, 10));

  // Verify localized UI re-applied cleanly
  assert.equal(
    env.elementsById.get('connectionStatus').querySelector('.status-text')
      .textContent,
    'Connected',
  );
  assert.equal(
    env.elementsById.get('connectionStatus').title,
    'Connected to server',
  );
  assert.equal(env.elementsById.get('roomCode').textContent, 'AUTO99');
  assert.equal(
    env.elementsById.get('roomLockIcon').title,
    'Click to create secure room',
  );
  assert.equal(env.elementsById.get('currentLanguageCode').textContent, 'EN');

  // First-visit auto-generated device name regenerated in English and broadcast via name-changed
  assert.equal(app.deviceName, 'Swift Falcon');
  assert.equal(env.elementsById.get('deviceName').textContent, 'Swift Falcon');
  assert.ok(
    ws.sent.some(
      (m) => m.type === 'name-changed' && m.data.name === 'Swift Falcon',
    ),
  );

  // Deferred autoAssigned toast rendered with localized text (no raw key)
  assert.equal(toastContainer.children.length, 1);
  assert.match(toastContainer.children[0].innerHTML, /Joined room AUTO99/);
  assert.doesNotMatch(
    toastContainer.children[0].innerHTML,
    /room\.autoAssigned/,
  );

  app.webrtc?.destroy();
});

test('分享 ?room= 链接（无密码）：check-password 与 locales 并发在途，且不等待 locales 完成即连 WebSocket', async () => {
  setupTestEnv('?room=abc123&lang=en');
  const localeDeferred = createDeferred();
  const pwDeferred = createDeferred();
  const fetchCalls = [];

  globalThis.fetch = (url) => {
    fetchCalls.push(String(url));
    if (String(url).startsWith('/locales/')) {
      return localeDeferred.promise.then(() => ({
        ok: true,
        json: async () => EN_LOCALE,
      }));
    }
    if (String(url).startsWith('/api/room/check-password')) {
      return pwDeferred.promise.then(() => ({
        ok: true,
        json: async () => ({ hasPassword: false }),
      }));
    }
    if (String(url) === '/api/ice-servers') {
      return Promise.resolve({
        ok: true,
        json: async () => ({ iceServers: [] }),
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const app = new CloudDrop();
  stubAppUIHooks(app);

  const initPromise = app.init();

  // Both fetches MUST be in flight before either resolves!
  assert.ok(
    fetchCalls.includes('/locales/en.json'),
    'locale fetch should start immediately',
  );
  assert.ok(
    fetchCalls.includes('/api/room/check-password?room=ABC123'),
    'check-password should start in parallel',
  );
  assert.equal(
    FakeWebSocket.instances.length,
    0,
    'WebSocket should wait for password check',
  );

  // Resolve password check while locale JSON is still pending
  pwDeferred.resolve();
  await initPromise;

  assert.equal(
    FakeWebSocket.instances.length,
    1,
    'WebSocket should connect right after password check confirms no password',
  );
  assert.equal(
    FakeWebSocket.instances[0].url,
    'wss://cloudrop.test/ws?room=ABC123',
  );

  // Cleanup pending locale fetch
  localeDeferred.resolve();
  await app._i18nReady;
  app.webrtc?.destroy();
});

test('加密 ?room= 链接（无缓存密码）：等待 i18n 就绪后才弹密码框，并完整执行 setupEventListeners 与 bootstrapUI', async () => {
  const env = setupTestEnv('?room=sec999&lang=en');
  const localeDeferred = createDeferred();
  const pwDeferred = createDeferred();

  globalThis.fetch = (url) => {
    if (String(url).startsWith('/locales/')) {
      return localeDeferred.promise.then(() => ({
        ok: true,
        json: async () => EN_LOCALE,
      }));
    }
    if (String(url).startsWith('/api/room/check-password')) {
      return pwDeferred.promise.then(() => ({
        ok: true,
        json: async () => ({ hasPassword: true }),
      }));
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const app = new CloudDrop();
  const hooks = stubAppUIHooks(app);

  const initPromise = app.init();
  pwDeferred.resolve();

  // Let microtasks run while locale is still pending
  await new Promise((r) => setTimeout(r, 10));

  const joinModal = env.elementsById.get('joinRoomModal');
  assert.equal(
    FakeWebSocket.instances.length,
    0,
    'must not connect WebSocket before password entry',
  );
  assert.equal(
    hooks.setupListenersCalled,
    1,
    'setupEventListeners must run on password-prompt path',
  );
  assert.equal(
    hooks.bootstrapUICalled,
    1,
    'bootstrapUI must run on password-prompt path',
  );
  assert.equal(
    joinModal.classList.contains('active'),
    false,
    'password modal must wait for i18n readiness',
  );

  // Now resolve locale JSON
  localeDeferred.resolve();
  await initPromise;

  assert.equal(
    joinModal.classList.contains('active'),
    true,
    'password modal should open once i18n is ready',
  );
  assert.equal(env.elementsById.get('roomInput').value, 'SEC999');
  assert.equal(
    env.elementsById.get('joinRoomPasswordSection').style.display,
    'block',
  );
  assert.equal(joinModal.querySelector('[data-i18n]').textContent, 'Join Room');
});

test('加密 ?room= 链接（sessionStorage 有缓存密码）：不等待 i18n 即自动恢复连接，恢复提示 toast 等 i18n 就绪后显示', async () => {
  const env = setupTestEnv('?room=sec888&lang=en');
  sessionStorage.setItem(
    'clouddrop_secure_room',
    JSON.stringify({ roomCode: 'SEC888', password: 'secret-password' }),
  );

  const localeDeferred = createDeferred();
  globalThis.fetch = (url) => {
    if (String(url).startsWith('/locales/')) {
      return localeDeferred.promise.then(() => ({
        ok: true,
        json: async () => EN_LOCALE,
      }));
    }
    if (String(url).startsWith('/api/room/check-password')) {
      return Promise.resolve({
        ok: true,
        json: async () => ({ hasPassword: true }),
      });
    }
    if (String(url) === '/api/ice-servers') {
      return Promise.resolve({
        ok: true,
        json: async () => ({ iceServers: [] }),
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const app = new CloudDrop();
  stubAppUIHooks(app);

  await app.init();

  // Connected without waiting for locale JSON
  assert.equal(FakeWebSocket.instances.length, 1);
  assert.equal(app.isSecureRoom, true);
  assert.equal(
    env.elementsById.get('roomLockIcon').classList.contains('locked'),
    true,
  );

  const ws = FakeWebSocket.instances[0];
  ws.triggerOpen();
  ws.triggerMessage({ type: 'auth-success' });
  ws.triggerMessage({
    type: 'joined',
    peerId: 'peer-sec',
    roomCode: 'SEC888',
    peers: [],
  });

  // Toast waits for i18n
  const toastContainer = env.elementsById.get('toastContainer');
  assert.equal(toastContainer.children.length, 0);

  localeDeferred.resolve();
  await app._i18nReady;
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(toastContainer.children.length, 1);
  assert.match(
    toastContainer.children[0].innerHTML,
    /Secure room session restored/,
  );
  assert.equal(
    env.elementsById.get('roomLockIcon').title,
    'Secure room active',
  );

  if (app._secureJoinTimeout) clearTimeout(app._secureJoinTimeout);
  cryptoManager.clearRoomPassword();
  app.webrtc?.destroy();
});

test('CryptoManager：并发 getOrCreateIdentityKeyPair / getDevicePublicKey 最多打开一次 IndexedDB 并缓存 SPKI', async () => {
  const cm = new CryptoManager();

  // Mock IndexedDB in a fresh check via getDevicePublicKey + getOrCreateIdentityKeyPair
  // Note: openIdentityDb caches its promise at module level, so we verify both:
  // 1) concurrent getOrCreateIdentityKeyPair() returns the exact same CryptoKeyPair instance
  // 2) concurrent getDevicePublicKey() returns the exact same SPKI string and caches it synchronously
  let generateCalls = 0;
  let exportCalls = 0;
  const origGenerate = crypto.subtle.generateKey.bind(crypto.subtle);
  const origExport = crypto.subtle.exportKey.bind(crypto.subtle);

  crypto.subtle.generateKey = async (...args) => {
    if (args[0]?.name === 'ECDSA') generateCalls++;
    await new Promise((r) => setTimeout(r, 15));
    return origGenerate(...args);
  };
  crypto.subtle.exportKey = async (...args) => {
    exportCalls++;
    return origExport(...args);
  };

  try {
    const [kp1, kp2, pk1, pk2] = await Promise.all([
      cm.getOrCreateIdentityKeyPair(),
      cm.getOrCreateIdentityKeyPair(),
      cm.getDevicePublicKey(),
      cm.getDevicePublicKey(),
    ]);

    assert.equal(
      kp1,
      kp2,
      'concurrent getOrCreateIdentityKeyPair must return same keypair',
    );
    assert.equal(
      pk1,
      pk2,
      'concurrent getDevicePublicKey must return same SPKI',
    );
    assert.equal(
      generateCalls,
      1,
      'ECDSA identity keypair should only be generated once',
    );
    assert.equal(
      exportCalls,
      1,
      'SPKI public key should only be exported once',
    );
    assert.equal(
      cm.getCachedDevicePublicKey(),
      pk1,
      'SPKI key should be cached synchronously',
    );

    // Subsequent call hits cache without re-exporting
    const pk3 = await cm.getDevicePublicKey();
    assert.equal(pk3, pk1);
    assert.equal(exportCalls, 1);
  } finally {
    crypto.subtle.generateKey = origGenerate;
    crypto.subtle.exportKey = origExport;
  }
});

test('CryptoManager：并发 generateKeyPair + exportPublicKey + importPeerPublicKey 共享同一 ECDH 密钥生成', async () => {
  const cm = new CryptoManager();
  const peerKp = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveKey', 'deriveBits'],
  );
  const peerSpki = cm.arrayBufferToBase64(
    await crypto.subtle.exportKey('spki', peerKp.publicKey),
  );

  let ecdhGenCalls = 0;
  const origGenerate = crypto.subtle.generateKey.bind(crypto.subtle);
  crypto.subtle.generateKey = async (...args) => {
    if (args[0]?.name === 'ECDH') ecdhGenCalls++;
    await new Promise((r) => setTimeout(r, 20));
    return origGenerate(...args);
  };

  try {
    const [kp, pubKey, sharedSecret] = await Promise.all([
      cm.generateKeyPair(),
      cm.exportPublicKey(),
      cm.importPeerPublicKey('early-peer', peerSpki),
    ]);

    assert.equal(
      ecdhGenCalls,
      1,
      'ECDH keypair should be generated only once even with concurrent signaling',
    );
    assert.ok(kp.privateKey && kp.publicKey);
    assert.ok(typeof pubKey === 'string' && pubKey.length > 0);
    assert.ok(
      sharedSecret,
      'importPeerPublicKey must succeed when called during in-flight generateKeyPair',
    );
    assert.equal(cm.hasSharedSecret('early-peer'), true);
  } finally {
    crypto.subtle.generateKey = origGenerate;
  }
});

test('性能回归：模拟网络延迟下并行启动从 init 到 join 发出明显快于串行门控', async () => {
  setupTestEnv('?room=perf01&lang=en');
  const LOCALE_DELAY_MS = 80;
  const PW_DELAY_MS = 50;

  globalThis.fetch = (url) => {
    if (String(url).startsWith('/locales/')) {
      return new Promise((resolve) =>
        setTimeout(
          () => resolve({ ok: true, json: async () => EN_LOCALE }),
          LOCALE_DELAY_MS,
        ),
      );
    }
    if (String(url).startsWith('/api/room/check-password')) {
      return new Promise((resolve) =>
        setTimeout(
          () =>
            resolve({ ok: true, json: async () => ({ hasPassword: false }) }),
          PW_DELAY_MS,
        ),
      );
    }
    if (String(url) === '/api/ice-servers') {
      return Promise.resolve({
        ok: true,
        json: async () => ({ iceServers: [] }),
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const app = new CloudDrop();
  stubAppUIHooks(app);

  const start = performance.now();
  await app.init();
  const ws = FakeWebSocket.instances[0];
  ws.triggerOpen();
  const elapsedToJoin = performance.now() - start;

  assert.equal(ws.sent.length, 1);
  assert.equal(ws.sent[0].type, 'join');
  // If serial, elapsed would be >= LOCALE_DELAY_MS + PW_DELAY_MS (130ms).
  // Parallel connects right after PW_DELAY_MS (~50ms), well below the serial sum.
  assert.ok(
    elapsedToJoin < LOCALE_DELAY_MS + PW_DELAY_MS - 15,
    `Expected parallel startup (${elapsedToJoin.toFixed(1)}ms) to beat serial sum (${LOCALE_DELAY_MS + PW_DELAY_MS}ms)`,
  );

  await app._i18nReady;
  app.webrtc?.destroy();
});
