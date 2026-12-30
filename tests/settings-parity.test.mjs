import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// ---- Minimal DOM stubs for SettingsMixin / ChatMixin / ui ----
const byId = new Map();

function createMockElement(id = '') {
  const listeners = new Map();
  let _innerHTML = '';
  let _textContent = '';
  const el = {
    id,
    className: '',
    get textContent() { return _textContent; },
    set textContent(val) {
      _textContent = String(val);
      _innerHTML = _textContent
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    },
    value: '',
    style: {},
    dataset: {},
    hidden: false,
    children: [],
    classList: {
      _set: new Set(),
      add(c) { this._set.add(c); },
      remove(c) { this._set.delete(c); },
      toggle(c, force) {
        if (force === undefined) {
          if (this._set.has(c)) this._set.delete(c);
          else this._set.add(c);
        } else if (force) this._set.add(c);
        else this._set.delete(c);
      },
      contains(c) { return this._set.has(c); },
    },
    get innerHTML() {
      return _innerHTML;
    },
    set innerHTML(val) {
      _innerHTML = String(val);
      this._untrustButtons = [];
      const regex = /class="btn-untrust"[^>]*data-fingerprint="([^"]+)"/g;
      let match;
      while ((match = regex.exec(_innerHTML)) !== null) {
        const btn = createMockElement();
        btn.dataset.fingerprint = match[1];
        this._untrustButtons.push(btn);
      }
    },
    _untrustButtons: [],
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    getListenerCount(type) {
      return (listeners.get(type) || []).length;
    },
    async dispatchClick() {
      const list = [...(listeners.get('click') || [])];
      const event = {
        currentTarget: this,
        target: this,
        stopPropagation() {},
        preventDefault() {},
      };
      for (const fn of list) {
        await fn(event);
      }
    },
    querySelector(sel) {
      if (sel === '.modal-backdrop') return this._backdrop || (this._backdrop = createMockElement());
      return null;
    },
    querySelectorAll(sel) {
      if (sel === '.btn-untrust') return this._untrustButtons;
      return [];
    },
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    contains() { return false; },
    remove() {},
    focus() {},
  };
  return el;
}

const neededIds = [
  'trustedDevicesList',
  'popoverTrustedDevicesList',
  'navSettings',
  'confirmDialog',
  'confirmTitle',
  'confirmMessage',
  'confirmOk',
  'confirmCancel',
  'confirmIcon',
  'toastContainer',
];
for (const id of neededIds) {
  byId.set(id, createMockElement(id));
}

globalThis.document = {
  body: createMockElement('body'),
  documentElement: { setAttribute() {}, style: {} },
  getElementById(id) { return byId.get(id) || null; },
  querySelector() { return null; },
  querySelectorAll() { return []; },
  createElement() { return createMockElement(); },
  addEventListener() {},
  removeEventListener() {},
};
globalThis.window = {
  location: { search: '' },
  matchMedia: () => ({ matches: true, addEventListener() {} }),
  innerWidth: 1280,
};
globalThis.localStorage = {
  _data: new Map(),
  getItem(k) { return this._data.get(k) ?? null; },
  setItem(k, v) { this._data.set(k, String(v)); },
  removeItem(k) { this._data.delete(k); },
};

const { SettingsMixin } = await import('../public/js/settings.js');
const { ChatMixin } = await import('../public/js/chat.js');

test('syncTrustedDevicesToUI renders device icons in popover and prompts confirm dialog before untrusting', async () => {
  const popoverList = byId.get('popoverTrustedDevicesList');
  const modalList = byId.get('trustedDevicesList');

  const trustedMap = new Map([
    ['fp-abc', { name: 'Alice Phone', deviceType: 'mobile', browserInfo: 'Safari on iOS' }],
  ]);
  let removedFp = null;

  const ctx = {
    trustedDevices: trustedMap,
    peers: new Map(),
    getTrustedDevicesList: SettingsMixin.getTrustedDevicesList,
    renderTrustedDevicesList: SettingsMixin.renderTrustedDevicesList,
    syncTrustedDevicesToUI: SettingsMixin.syncTrustedDevicesToUI,
    async removeTrustedDevice(fp) {
      removedFp = fp;
      const info = this.trustedDevices.get(fp);
      this.trustedDevices.delete(fp);
      return info;
    },
  };

  ctx.syncTrustedDevicesToUI('popover');
  ctx.syncTrustedDevicesToUI('modal');

  // Both lists render the device-type SVG icon and device name
  assert.equal(popoverList.innerHTML.includes('trusted-device-icon'), true);
  assert.equal(popoverList.innerHTML.includes('<svg viewBox="0 0 24 24"'), true);
  assert.equal(popoverList.innerHTML.includes('Alice Phone'), true);
  assert.equal(modalList.innerHTML.includes('Alice Phone'), true);

  // 1. Clicking untrust then cancelling keeps the device
  const untrustBtn = popoverList.querySelectorAll('.btn-untrust')[0];
  assert.ok(untrustBtn, 'expected untrust button in popover');
  const clickPromiseCancel = untrustBtn.dispatchClick();
  await byId.get('confirmCancel').dispatchClick();
  await clickPromiseCancel;

  assert.equal(removedFp, null, 'device must not be removed when user cancels');
  assert.equal(trustedMap.has('fp-abc'), true);

  // 2. Clicking untrust then confirming removes device and refreshes both containers
  const clickPromiseConfirm = untrustBtn.dispatchClick();
  await byId.get('confirmOk').dispatchClick();
  await clickPromiseConfirm;

  assert.equal(removedFp, 'fp-abc');
  assert.equal(trustedMap.has('fp-abc'), false);
  assert.equal(popoverList.innerHTML.includes('Alice Phone'), false);
  assert.equal(modalList.innerHTML.includes('Alice Phone'), false);
  assert.equal(popoverList.innerHTML.includes('settings-popover-empty'), true);
  assert.equal(modalList.innerHTML.includes('trusted-empty'), true);
});

test('setupSettingsControls does not attach duplicate #navSettings click listener', () => {
  const navSettings = byId.get('navSettings');
  const before = navSettings.getListenerCount('click');
  SettingsMixin.setupSettingsControls.call({
    _bindThemeControls() {},
    _bindToggleSync() {},
    _bindTimeoutSync() {},
  });
  const after = navSettings.getListenerCount('click');
  assert.equal(after, before, 'setupSettingsControls must not add a duplicate #navSettings listener');
});

test('showTextInputForSend routes single peer to openChatPanel and 2+ peers to peer picker', () => {
  const openedPeers = [];
  const pickerModes = [];
  let hidQuickActions = false;

  const peer1 = { id: 'p1', name: 'Peer One', deviceType: 'desktop' };
  const peer2 = { id: 'p2', name: 'Peer Two', deviceType: 'mobile' };

  // Single peer -> openChatPanel
  ChatMixin.showTextInputForSend.call({
    peers: new Map([['p1', peer1]]),
    hideQuickActions() { hidQuickActions = true; },
    openChatPanel(p) { openedPeers.push(p); },
    showQuickSendPeerPicker(mode) { pickerModes.push(mode); },
  });
  assert.equal(hidQuickActions, true);
  assert.deepEqual(openedPeers, [peer1]);
  assert.deepEqual(pickerModes, []);

  // Two peers -> showQuickSendPeerPicker('text')
  ChatMixin.showTextInputForSend.call({
    peers: new Map([['p1', peer1], ['p2', peer2]]),
    hideQuickActions() {},
    openChatPanel(p) { openedPeers.push(p); },
    showQuickSendPeerPicker(mode) { pickerModes.push(mode); },
  });
  assert.deepEqual(pickerModes, ['text']);
});

test('all 9 locale files contain required translations for Advanced settings, Quick Send, Join Room, and Share', () => {
  const locales = ['en', 'zh', 'zh-HK', 'ja', 'ko', 'es', 'fr', 'de', 'ar'];
  for (const locale of locales) {
    const filePath = fileURLToPath(new URL(`../public/locales/${locale}.json`, import.meta.url));
    const json = JSON.parse(readFileSync(filePath, 'utf8'));
    assert.ok(json.settings?.advanced?.title, `${locale}: missing settings.advanced.title`);
    assert.ok(json.settings?.advanced?.description, `${locale}: missing settings.advanced.description`);
    assert.ok(json.quickActions?.selectPeer, `${locale}: missing quickActions.selectPeer`);
    assert.ok(json.room?.createSecureBtn, `${locale}: missing room.createSecureBtn`);
    assert.ok(json.share?.copyCode, `${locale}: missing share.copyCode`);
    assert.ok(json.share?.copyLink, `${locale}: missing share.copyLink`);
    assert.ok(json.share?.moreWays, `${locale}: missing share.moreWays`);
  }
});

test('index.html and style.css enforce Settings order, collapsed Advanced disclosure, Share parity, and theme variables', () => {
  const html = readFileSync(fileURLToPath(new URL('../public/index.html', import.meta.url)), 'utf8');
  const css = readFileSync(fileURLToPath(new URL('../public/style.css', import.meta.url)), 'utf8');

  // Desktop Settings Popover ordering: Theme < Notifications < Trusted Devices < collapsed Advanced
  const popoverStart = html.indexOf('id="settingsPopover"');
  const popoverEnd = html.indexOf('id="sharePopover"');
  const popoverHtml = html.slice(popoverStart, popoverEnd);
  const pTheme = popoverHtml.indexOf('name="theme-popover"');
  const pNotif = popoverHtml.indexOf('id="popoverNotifications"');
  const pTrusted = popoverHtml.indexOf('id="popoverTrustedDevicesList"');
  const pAdv = popoverHtml.indexOf('<details class="settings-popover-section settings-advanced" id="popoverAdvancedSection">');
  const pRelay = popoverHtml.indexOf('id="popoverRelayFallback"');
  const pPrewarm = popoverHtml.indexOf('id="popoverPrewarm"');
  assert.ok(pTheme > 0 && pTheme < pNotif && pNotif < pTrusted && pTrusted < pAdv, 'desktop settings order');
  assert.ok(pAdv < pRelay && pAdv < pPrewarm, 'desktop WebRTC controls inside collapsed Advanced');

  // Mobile Settings Modal ordering: Theme < Notifications < Trusted Devices < collapsed Advanced
  const mobileStart = html.indexOf('id="mobileSettingsModal"');
  const mobileHtml = html.slice(mobileStart, popoverStart);
  const mTheme = mobileHtml.indexOf('name="theme-modal"');
  const mNotif = mobileHtml.indexOf('id="settingsNotifications"');
  const mTrusted = mobileHtml.indexOf('id="trustedDevicesList"');
  const mAdv = mobileHtml.indexOf('<details class="settings-section settings-advanced" id="mobileAdvancedSection">');
  const mRelay = mobileHtml.indexOf('id="settingsRelayFallback"');
  const mPrewarm = mobileHtml.indexOf('id="settingsPrewarm"');
  assert.ok(mTheme > 0 && mTheme < mNotif && mNotif < mTrusted && mTrusted < mAdv, 'mobile settings order');
  assert.ok(mAdv < mRelay && mAdv < mPrewarm, 'mobile WebRTC controls inside collapsed Advanced');

  // Join Room modal encrypted room action & Share parity buttons
  assert.ok(html.includes('id="joinModalCreateSecureBtn"'), 'Join Room modal has Create Encrypted Room button');
  assert.ok(html.includes('id="shareCopyCode"'), 'mobileShareModal has Copy Room Code button');
  assert.ok(html.includes('id="sharePopoverNative"'), 'sharePopover has feature-detected Web Share button');

  // Hardcoded inline colors removed from index.html
  assert.equal(html.includes('rgba(255,255,255,0.1)'), false, 'header divider inline rgba removed');
  assert.equal(html.includes('#a78bfa 0%, #f472b6 100%'), false, '#quickSendText inline gradient removed');

  // Hardcoded colors removed from target CSS rules
  const keyWarningBlock = css.match(/\.peer-key-warning\s*\{[^}]+\}/)?.[0] || '';
  assert.equal(/#|rgba?\(/.test(keyWarningBlock), false, '.peer-key-warning uses theme variable');

  const unreadBadgeBlock = css.match(/\.unread-badge\s*\{[^}]+\}/)?.[0] || '';
  assert.equal(/#|rgba?\(/.test(unreadBadgeBlock), false, '.unread-badge uses theme variable');

  const qrHintBlocks = css.match(/\.share-qr-hint\s*\{[^}]+\}/g) || [];
  assert.ok(qrHintBlocks.length >= 2, 'found .share-qr-hint rules');
  for (const block of qrHintBlocks) {
    assert.equal(/#|rgba?\(/.test(block), false, '.share-qr-hint uses theme variable');
  }
});
