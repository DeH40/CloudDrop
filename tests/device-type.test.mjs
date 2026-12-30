/**
 * CloudDrop - Regression tests for deviceType allowlist & safe DOM rendering
 *
 * Covers:
 * - Server: Room.handleJoin normalizes unknown/malformed/prototype deviceType to 'desktop'
 * - Client: createPeerCard & updateReceiveModal normalize deviceType and build DOM safely
 * - Settings: renderTrustedDevicesList guards icon lookup with Object.hasOwn
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

// ---- Minimal DOM stub with child serialization (must be installed before importing ui.js / settings.js) ----
function escapeText(str) {
  return String(str)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function escapeAttr(str) {
  return escapeText(str).replaceAll('"', '&quot;');
}

function camelToKebab(str) {
  return str.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
}

class MockElement {
  constructor(tag = 'div', id = '') {
    this.tagName = tag.toUpperCase();
    this.id = id;
    this._classes = new Set();
    this.children = [];
    this.dataset = {};
    this.title = '';
    this.style = {};
    this._textContent = '';
    this._rawInnerHTML = null;
    this._parsedButtons = null;
    this._listeners = new Map();
    this.classList = {
      add: (...cls) => {
        for (const c of cls) {
          if (/\s/.test(c)) throw new Error(`Invalid class token: ${c}`);
          this._classes.add(c);
        }
      },
      remove: (...cls) => {
        for (const c of cls) this._classes.delete(c);
      },
      contains: (c) => this._classes.has(c),
      toggle: (c, on) => (on ? this._classes.add(c) : this._classes.delete(c)),
    };
  }

  get className() {
    return Array.from(this._classes).join(' ');
  }

  set className(val) {
    this._classes = new Set(
      String(val || '')
        .trim()
        .split(/\s+/)
        .filter(Boolean),
    );
  }

  get textContent() {
    if (this.children.length > 0) {
      return this.children.map((c) => c.textContent).join('');
    }
    return this._textContent;
  }

  set textContent(val) {
    this.children = [];
    this._rawInnerHTML = null;
    this._textContent = val === null || val === undefined ? '' : String(val);
  }

  get innerHTML() {
    if (this._rawInnerHTML !== null) return this._rawInnerHTML;
    if (this.children.length > 0) {
      return this.children.map((c) => c.outerHTML).join('');
    }
    return escapeText(this._textContent);
  }

  set innerHTML(val) {
    this.children = [];
    this._textContent = '';
    this._rawInnerHTML = String(val);
    this._parsedButtons = null;
  }

  get outerHTML() {
    const tag = this.tagName.toLowerCase();
    const attrs = [];
    if (this.className) attrs.push(`class="${escapeAttr(this.className)}"`);
    if (this.title) attrs.push(`title="${escapeAttr(this.title)}"`);
    for (const [k, v] of Object.entries(this.dataset)) {
      attrs.push(`data-${camelToKebab(k)}="${escapeAttr(v)}"`);
    }
    const attrStr = attrs.length ? ` ${attrs.join(' ')}` : '';
    return `<${tag}${attrStr}>${this.innerHTML}</${tag}>`;
  }

  appendChild(child) {
    this._rawInnerHTML = null;
    this.children.push(child);
    return child;
  }

  querySelector(selector) {
    if (selector.startsWith('.')) {
      const cls = selector.slice(1);
      for (const child of this.children) {
        if (child.classList.contains(cls)) return child;
        const found = child.querySelector(selector);
        if (found) return found;
      }
    }
    return null;
  }

  addEventListener(event, handler) {
    if (!this._listeners.has(event)) this._listeners.set(event, []);
    this._listeners.get(event).push(handler);
  }

  async click() {
    const handlers = this._listeners.get('click') || [];
    for (const handler of handlers) {
      await handler({
        currentTarget: this,
        target: this,
        stopPropagation() {},
      });
    }
  }

  querySelectorAll(selector) {
    if (selector === '.btn-untrust' && this._rawInnerHTML) {
      if (!this._parsedButtons) {
        this._parsedButtons = [];
        const re =
          /<button\b[^>]*class="[^"]*\bbtn-untrust\b[^"]*"[^>]*data-fingerprint="([^"]*)"[^>]*>/g;
        let match = re.exec(this._rawInnerHTML);
        while (match !== null) {
          const btn = new MockElement('button');
          btn.className = 'btn-untrust';
          btn.dataset.fingerprint = match[1];
          this._parsedButtons.push(btn);
          match = re.exec(this._rawInnerHTML);
        }
      }
      return this._parsedButtons;
    }
    return [];
  }
}

const byId = new Map();
for (const id of [
  'senderName',
  'senderDeviceInfo',
  'senderAvatar',
  'receiveFileName',
  'receiveFileSize',
  'receiveFileType',
  'fileIconLarge',
  'receiveModeBadge',
  'trustedDevicesList',
  'popoverTrustedDevicesList',
]) {
  byId.set(id, new MockElement('div', id));
}

globalThis.document = {
  body: { style: {} },
  createElement: (tag) => new MockElement(tag),
  getElementById: (id) => byId.get(id) || null,
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener: () => {},
};

// Load frontend modules after installing DOM stub
const ui = await import('../public/js/ui.js');
const { SettingsMixin } = await import('../public/js/settings.js');

// ---- Transpile and load src/room.ts for direct server Room.handleJoin tests ----
globalThis.WebSocketRequestResponsePair = class WebSocketRequestResponsePair {
  constructor(req, res) {
    this.request = req;
    this.response = res;
  }
};

const roomTsPath = fileURLToPath(new URL('../src/room.ts', import.meta.url));
const roomSource = readFileSync(roomTsPath, 'utf8');
const transpiled = ts.transpileModule(roomSource, {
  compilerOptions: {
    module: ts.ModuleKind.ESNext,
    target: ts.ScriptTarget.ES2022,
  },
}).outputText;

const roomModule = await import(
  `data:text/javascript;base64,${Buffer.from(transpiled, 'utf8').toString('base64')}`
);
const { Room, normalizeDeviceType: serverNormalizeDeviceType } = roomModule;

function createMockWebSocket() {
  let attachment = null;
  const sent = [];
  return {
    readyState: 1,
    sent,
    serializeAttachment(data) {
      attachment = structuredClone(data);
    },
    deserializeAttachment() {
      return attachment ? structuredClone(attachment) : null;
    },
    send(payload) {
      sent.push(JSON.parse(payload));
    },
    close() {
      this.readyState = 3;
    },
  };
}

function createRoomWithSockets(sockets, roomCode = 'TEST01') {
  const storage = new Map();
  const state = {
    blockConcurrencyWhile: (fn) => fn(),
    storage: {
      get: async (key) => storage.get(key),
      put: async (key, val) => storage.set(key, val),
      delete: async (key) => storage.delete(key),
      getAlarm: async () => null,
      setAlarm: async () => {},
      deleteAlarm: async () => {},
    },
    getWebSockets: () => sockets,
    getTags: () => [roomCode],
    setWebSocketAutoResponse: () => {},
  };
  return new Room(state, {});
}

// ============================================================================
// Server tests (src/room.ts)
// ============================================================================

test('server normalizeDeviceType allows desktop/mobile/tablet and defaults others to desktop', () => {
  assert.equal(serverNormalizeDeviceType('desktop'), 'desktop');
  assert.equal(serverNormalizeDeviceType('mobile'), 'mobile');
  assert.equal(serverNormalizeDeviceType('tablet'), 'tablet');

  const invalidInputs = [
    '',
    'DESKTOP',
    'desktop"><span data-canary="1">marker</span><div class="x',
    'constructor',
    'toString',
    '__proto__',
    null,
    undefined,
    123,
    true,
    {},
    ['mobile'],
  ];
  for (const input of invalidInputs) {
    assert.equal(
      serverNormalizeDeviceType(input),
      'desktop',
      `expected desktop for ${JSON.stringify(input)}`,
    );
  }
});

test('Room.handleJoin normalizes malicious/unknown/non-string deviceType to desktop in attachment and broadcasts', async () => {
  const ws1 = createMockWebSocket();
  const ws2 = createMockWebSocket();
  const ws3 = createMockWebSocket();
  const room = createRoomWithSockets([ws1, ws2, ws3], 'TEST01');

  // Peer 1 joins with a valid deviceType ('mobile')
  await room.webSocketMessage(
    ws1,
    JSON.stringify({
      type: 'join',
      data: { name: 'PeerOne', deviceType: 'mobile' },
    }),
  );
  assert.equal(ws1.deserializeAttachment().deviceType, 'mobile');

  // Peer 2 joins with an HTML injection payload in deviceType
  const payload = 'desktop"><span data-canary="1">marker</span><div class="x';
  await room.webSocketMessage(
    ws2,
    JSON.stringify({
      type: 'join',
      data: { name: 'PeerTwo', deviceType: payload },
    }),
  );

  assert.equal(ws2.deserializeAttachment().deviceType, 'desktop');

  // Peer 1 should receive peer-joined with normalized deviceType 'desktop'
  const peer2JoinedMsg = ws1.sent.find(
    (m) => m.type === 'peer-joined' && m.data.name === 'PeerTwo',
  );
  assert.ok(peer2JoinedMsg, 'PeerOne should receive peer-joined for PeerTwo');
  assert.equal(peer2JoinedMsg.data.deviceType, 'desktop');

  // Peer 2's joined response should preserve PeerOne's valid 'mobile' deviceType
  const peer2JoinedSelf = ws2.sent.find((m) => m.type === 'joined');
  assert.ok(peer2JoinedSelf);
  assert.equal(peer2JoinedSelf.peers.length, 1);
  assert.equal(peer2JoinedSelf.peers[0].deviceType, 'mobile');

  // Peer 3 joins with prototype key and non-string values
  for (const badType of [
    'constructor',
    'toString',
    null,
    42,
    ['tablet'],
    { a: 1 },
  ]) {
    await room.webSocketMessage(
      ws3,
      JSON.stringify({
        type: 'join',
        data: { name: 'PeerThree', deviceType: badType },
      }),
    );
    assert.equal(ws3.deserializeAttachment().deviceType, 'desktop');
  }

  // Subsequent peer-joined messages must all carry 'desktop'
  const peer3Msgs = ws1.sent.filter(
    (m) => m.type === 'peer-joined' && m.data.name === 'PeerThree',
  );
  assert.equal(peer3Msgs.length, 6);
  for (const m of peer3Msgs) {
    assert.equal(m.data.deviceType, 'desktop');
  }
});

// ============================================================================
// Client tests (public/js/ui.js)
// ============================================================================

test('client normalizeDeviceType allows desktop/mobile/tablet and defaults others to desktop', () => {
  assert.equal(ui.normalizeDeviceType('desktop'), 'desktop');
  assert.equal(ui.normalizeDeviceType('mobile'), 'mobile');
  assert.equal(ui.normalizeDeviceType('tablet'), 'tablet');

  for (const bad of [
    'constructor',
    'toString',
    '__proto__',
    null,
    undefined,
    123,
    {},
    ['mobile'],
    'desktop"><img src=x>',
  ]) {
    assert.equal(ui.normalizeDeviceType(bad), 'desktop');
  }
});

test('createPeerCard preserves valid deviceType classes and icons', () => {
  for (const type of ['desktop', 'mobile', 'tablet']) {
    const card = ui.createPeerCard({
      id: `peer-${type}`,
      name: `User ${type}`,
      deviceType: type,
      browserInfo: 'Chrome',
    });
    const avatar = card.querySelector('.peer-avatar');
    assert.ok(avatar, 'avatar element should exist');
    assert.equal(
      avatar.classList.contains(type),
      true,
      `avatar should have class ${type}`,
    );
    assert.equal(avatar.innerHTML, ui.deviceIcons[type]);
  }
});

test('createPeerCard blocks HTML/attribute injection and prototype keys in deviceType', () => {
  const payload = 'desktop"><span data-canary="1">marker</span><div class="x';
  const card = ui.createPeerCard({
    id: 'peer-evil',
    name: '<b>PeerTwo</b>',
    deviceType: payload,
    browserInfo: '<img src=x>',
  });

  const avatar = card.querySelector('.peer-avatar');
  assert.ok(avatar);
  assert.equal(avatar.className, 'peer-avatar desktop');
  assert.equal(avatar.innerHTML, ui.deviceIcons.desktop);

  const deviceEl = card.querySelector('.peer-device');
  assert.ok(deviceEl);
  assert.equal(deviceEl.textContent, 'deviceTypes.desktop');

  const html = card.innerHTML;
  assert.equal(
    html.includes('<span data-canary="1">'),
    false,
    'injected span must not appear in card.innerHTML',
  );
  assert.equal(
    html.includes('<b>PeerTwo</b>'),
    false,
    'raw HTML in peer.name must be escaped',
  );
  assert.equal(
    html.includes('<img src=x>'),
    false,
    'raw HTML in browserInfo must be escaped',
  );

  // Prototype keys and non-strings must not throw or resolve inherited functions
  for (const badType of [
    'constructor',
    'toString',
    '__proto__',
    null,
    123,
    {},
    ['mobile'],
  ]) {
    const safeCard = ui.createPeerCard({
      id: 'peer-edge',
      name: 'EdgePeer',
      deviceType: badType,
      browserInfo: '',
    });
    const safeAvatar = safeCard.querySelector('.peer-avatar');
    assert.equal(safeAvatar.className, 'peer-avatar desktop');
    assert.equal(safeAvatar.innerHTML, ui.deviceIcons.desktop);
    assert.equal(safeCard.innerHTML.includes('function '), false);
  }
});

test('updateReceiveModal normalizes senderDeviceType and guards icon lookup', () => {
  ui.updateReceiveModal({
    senderName: 'Alice',
    senderDeviceType: 'toString',
    senderBrowserInfo: '',
    fileName: 'test.txt',
    fileSize: 100,
    mode: 'p2p',
  });
  const avatar = byId.get('senderAvatar');
  assert.equal(avatar.className, 'sender-avatar desktop');
  assert.equal(avatar.innerHTML, ui.deviceIcons.desktop);
  assert.equal(byId.get('senderDeviceInfo').textContent, 'deviceTypes.desktop');
});

// ============================================================================
// Settings tests (public/js/settings.js)
// ============================================================================

test('renderTrustedDevicesList guards deviceTypeIcons lookup against prototype keys and non-strings', () => {
  const container = byId.get('trustedDevicesList');
  const fakeSettings = {
    getTrustedDevicesList: () => [
      {
        fingerprint: 'fp1',
        name: 'ProtoDevice',
        deviceType: 'toString',
        browserInfo: 'Chrome',
      },
      {
        fingerprint: 'fp2',
        name: 'CtorDevice',
        deviceType: 'constructor',
        browserInfo: 'Firefox',
      },
      {
        fingerprint: 'fp3',
        name: 'ArrayDevice',
        deviceType: ['mobile'],
        browserInfo: 'Safari',
      },
      {
        fingerprint: 'fp4',
        name: 'ValidMobile',
        deviceType: 'mobile',
        browserInfo: 'iOS',
      },
    ],
    trustedDevices: new Map(),
  };

  SettingsMixin.renderTrustedDevicesList.call(fakeSettings);

  assert.equal(
    container.innerHTML.includes('function '),
    false,
    'must not render inherited prototype function',
  );
  assert.equal(
    container.innerHTML.includes('<svg viewBox="0 0 24 24"'),
    true,
    'should render desktop/mobile SVG icons',
  );
});

test('syncTrustedDevicesToUI("modal") produces identical markup to renderTrustedDevicesList()', () => {
  const modalContainer = byId.get('trustedDevicesList');
  const devices = [
    {
      fingerprint: 'fp-desk',
      name: '<b>Alice</b>',
      deviceType: 'desktop',
      browserInfo: '<img src=x>',
    },
    {
      fingerprint: 'fp-mob',
      name: 'Bob Phone',
      deviceType: 'mobile',
      browserInfo: 'Safari on iOS',
    },
    {
      fingerprint: 'fp-proto',
      name: 'Proto',
      deviceType: 'toString',
      browserInfo: '',
    },
  ];
  const fakeSettings = {
    getTrustedDevicesList: () => devices,
    trustedDevices: new Map(devices.map((d) => [d.fingerprint, d])),
  };

  SettingsMixin.renderTrustedDevicesList.call(fakeSettings);
  const modalViaRender = modalContainer.innerHTML;

  modalContainer.innerHTML = '';
  SettingsMixin.syncTrustedDevicesToUI.call(fakeSettings, 'modal');
  const modalViaSync = modalContainer.innerHTML;

  assert.equal(modalViaSync, modalViaRender);
  assert.equal(modalViaSync.includes('trusted-device-details'), true);
  assert.equal(modalViaSync.includes(ui.deviceIcons.desktop), true);
  assert.equal(modalViaSync.includes(ui.deviceIcons.mobile), true);
  assert.equal(
    modalViaSync.includes('<b>Alice</b>'),
    false,
    'device name must be HTML-escaped',
  );
  assert.equal(
    modalViaSync.includes('<img src=x>'),
    false,
    'browserInfo must be HTML-escaped',
  );
  assert.equal(modalViaSync.includes('function '), false);
});

test('syncTrustedDevicesToUI preserves modal and popover empty-state classes and renders popover items', () => {
  const modalContainer = byId.get('trustedDevicesList');
  const popoverContainer = byId.get('popoverTrustedDevicesList');
  const emptySettings = {
    getTrustedDevicesList: () => [],
    trustedDevices: new Map(),
  };

  SettingsMixin.syncTrustedDevicesToUI.call(emptySettings, 'modal');
  assert.equal(
    modalContainer.innerHTML.includes('class="trusted-empty"'),
    true,
  );

  SettingsMixin.syncTrustedDevicesToUI.call(emptySettings, 'popover');
  assert.equal(
    popoverContainer.innerHTML.includes('class="settings-popover-empty"'),
    true,
  );

  const devices = [
    {
      fingerprint: 'fp-tab',
      name: 'iPad Pro',
      deviceType: 'tablet',
      browserInfo: 'Safari',
    },
  ];
  const populatedSettings = {
    getTrustedDevicesList: () => devices,
    trustedDevices: new Map(devices.map((d) => [d.fingerprint, d])),
  };

  SettingsMixin.syncTrustedDevicesToUI.call(populatedSettings, 'popover');
  assert.equal(
    popoverContainer.innerHTML.includes('trusted-device-details'),
    true,
  );
  assert.equal(
    popoverContainer.innerHTML.includes(ui.deviceIcons.tablet),
    true,
  );
  assert.equal(popoverContainer.innerHTML.includes('iPad Pro'), true);
});

test('untrust click handler requires confirmation and refreshes both modal and popover lists', async () => {
  const modalContainer = byId.get('trustedDevicesList');
  const popoverContainer = byId.get('popoverTrustedDevicesList');

  const createSettingsState = (confirmResult) => {
    const trustedDevices = new Map([
      [
        'fp-1',
        {
          name: '<script>x</script>',
          deviceType: 'mobile',
          browserInfo: 'Chrome',
        },
      ],
    ]);
    const confirmCalls = [];
    const removed = [];
    return {
      trustedDevices,
      confirmCalls,
      removed,
      getTrustedDevicesList() {
        return Array.from(this.trustedDevices.entries()).map(
          ([fingerprint, info]) => ({
            fingerprint,
            ...info,
          }),
        );
      },
      async _confirmUntrustDevice(name) {
        confirmCalls.push(name);
        return confirmResult;
      },
      async removeTrustedDevice(fp) {
        removed.push(fp);
        const info = this.trustedDevices.get(fp);
        this.trustedDevices.delete(fp);
        return info;
      },
      syncTrustedDevicesToUI: SettingsMixin.syncTrustedDevicesToUI,
      _renderTrustedDevices: SettingsMixin._renderTrustedDevices,
    };
  };

  // 1. Cancelled confirmation via modal must NOT remove device
  const cancelledState = createSettingsState(false);
  SettingsMixin.syncTrustedDevicesToUI.call(cancelledState, 'modal');
  const modalBtns = modalContainer.querySelectorAll('.btn-untrust');
  assert.equal(modalBtns.length, 1);
  await modalBtns[0].click();
  assert.deepEqual(cancelledState.confirmCalls, ['<script>x</script>']);
  assert.deepEqual(cancelledState.removed, []);
  assert.equal(cancelledState.trustedDevices.size, 1);

  // 2. Confirmed untrust via popover removes device and refreshes BOTH popover and modal
  const confirmedState = createSettingsState(true);
  SettingsMixin.syncTrustedDevicesToUI.call(confirmedState, 'popover');
  SettingsMixin.syncTrustedDevicesToUI.call(confirmedState, 'modal');
  const popoverBtns = popoverContainer.querySelectorAll('.btn-untrust');
  assert.equal(popoverBtns.length, 1);
  await popoverBtns[0].click();
  assert.deepEqual(confirmedState.confirmCalls, ['<script>x</script>']);
  assert.deepEqual(confirmedState.removed, ['fp-1']);
  assert.equal(confirmedState.trustedDevices.size, 0);
  assert.equal(
    popoverContainer.innerHTML.includes('class="settings-popover-empty"'),
    true,
  );
  assert.equal(
    modalContainer.innerHTML.includes('class="trusted-empty"'),
    true,
  );
});

test('_confirmUntrustDevice delegates to ui.showConfirmDialog with escaped device name', async () => {
  const prevConfirm = globalThis.confirm;
  let capturedMessage = null;
  globalThis.confirm = (msg) => {
    capturedMessage = msg;
    return true;
  };
  try {
    const result = await SettingsMixin._confirmUntrustDevice('<b>Evil</b>');
    assert.equal(result, true);
    assert.ok(typeof capturedMessage === 'string');
    assert.equal(
      capturedMessage.includes('<b>Evil</b>'),
      false,
      'raw HTML must not be passed unescaped',
    );
  } finally {
    globalThis.confirm = prevConfirm;
  }
});
