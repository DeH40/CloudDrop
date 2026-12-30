/**
 * CloudDrop - Reconnect preservation, inline failed-transfer retry card,
 * and discovery troubleshooting drawer tests.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

class StubEl {
  constructor(id = '', tag = 'div') {
    this.id = id;
    this.tagName = tag.toUpperCase();
    this._classes = new Set();
    this._attrs = new Map();
    this.style = {};
    this.textContent = '';
    this.innerHTML = '';
    this.hidden = false;
    this.disabled = false;
    this.dataset = {};
    this._children = [];
    this._listeners = new Map();
    this.classList = {
      add: (c) => this._classes.add(c),
      remove: (c) => this._classes.delete(c),
      contains: (c) => this._classes.has(c),
      toggle: (c, on) => (on ? this._classes.add(c) : this._classes.delete(c))
    };
  }
  setAttribute(k, v) { this._attrs.set(k, String(v)); }
  getAttribute(k) { return this._attrs.has(k) ? this._attrs.get(k) : null; }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    const list = this._listeners.get(type);
    if (list) this._listeners.set(type, list.filter((f) => f !== fn));
  }
  focus() {
    globalThis.document.activeElement = this;
  }
  querySelectorAll() {
    return this._children;
  }
  querySelector() {
    return null;
  }
}

function setupDom() {
  const byId = new Map();
  const ids = [
    'transferModal',
    'modalTitle',
    'transferFailedSubtitle',
    'transferFailedCallout',
    'transferFailedFileName',
    'transferFailedFileSize',
    'transferFailedFileIcon',
    'transferFailedProgressText',
    'transferFailedProgressBar',
    'transferActiveView',
    'transferFailedView',
    'retryFailedTransfer',
    'dismissFailedTransfer',
    'transferFileName',
    'transferFileSize',
    'transferProgress',
    'transferPercent',
    'transferSpeed',
    'transferModeIndicator',
    'troubleshootDrawer',
    'troubleshootBackdrop',
    'deviceNotFoundBtn',
    'closeTroubleshootDrawer',
    'troubleshootShareRoomBtn'
  ];
  for (const id of ids) {
    byId.set(id, new StubEl(id, id.includes('Btn') || id.includes('Transfer') || id.includes('close') ? 'button' : 'div'));
  }

  // Drawer focusable children: close button and share button
  const drawer = byId.get('troubleshootDrawer');
  drawer._children = [
    byId.get('closeTroubleshootDrawer'),
    byId.get('troubleshootShareRoomBtn')
  ];

  const docListeners = new Map();
  globalThis.document = {
    body: { style: {} },
    activeElement: null,
    getElementById: (id) => byId.get(id) || null,
    createElement: (tag) => new StubEl('', tag),
    querySelectorAll: () => [],
    querySelector: () => null,
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener: (type, fn) => {
      const list = docListeners.get(type);
      if (list) docListeners.set(type, list.filter((f) => f !== fn));
    },
    dispatch: (type, ev) => {
      for (const fn of [...(docListeners.get(type) || [])]) fn(ev);
    }
  };
  return byId;
}

const byId = setupDom();
const ui = await import('../public/js/ui.js');
const { WebRTCManager } = await import('../public/js/webrtc.js');

test('WebRTCManager.setSignaling updates signaling callback in place without closing active connections', () => {
  const sentA = [];
  const sentB = [];
  const mgr = new WebRTCManager({ send: (m) => sentA.push(m) });

  let dcClosed = false;
  let pcClosed = false;
  mgr.dataChannels.set('peer-1', { readyState: 'open', close: () => { dcClosed = true; } });
  mgr.connections.set('peer-1', { close: () => { pcClosed = true; } });

  mgr.setSignaling({ send: (m) => sentB.push(m) });
  mgr.signaling.send({ type: 'ping' });

  assert.equal(sentA.length, 0);
  assert.equal(sentB.length, 1);
  assert.equal(dcClosed, false, 'active DataChannel must stay open');
  assert.equal(pcClosed, false, 'active RTCPeerConnection must stay open');
  assert.equal(mgr._destroyed, false);

  // Explicit destroy tears down connections
  mgr.destroy();
  assert.equal(dcClosed, true);
  assert.equal(pcClosed, true);
  assert.equal(mgr._destroyed, true);
});

test('showTransferFailedModal renders failed state and hides Retry only when canRetry is false', () => {
  ui.showTransferFailedModal({
    fileName: 'design-archive.zip',
    fileSize: 505413632,
    percent: 62,
    subtitle: 'Peer connection lost',
    guidance: 'Connection interrupted before transfer finished.',
    canRetry: true
  });

  const modal = byId.get('transferModal');
  assert.equal(modal.classList.contains('active'), true);
  assert.equal(modal.classList.contains('transfer-modal--failed'), true);
  assert.equal(byId.get('transferActiveView').hidden, true);
  assert.equal(byId.get('transferFailedView').hidden, false);
  assert.equal(byId.get('transferFailedFileName').textContent, 'design-archive.zip');
  assert.equal(byId.get('transferFailedSubtitle').textContent, 'Peer connection lost');
  assert.equal(byId.get('transferFailedCallout').textContent, 'Connection interrupted before transfer finished.');
  assert.equal(byId.get('transferFailedProgressBar').style.width, '62%');
  assert.equal(byId.get('retryFailedTransfer').hidden, false);

  // MESSAGE_TOO_LARGE omits Retry button
  ui.showTransferFailedModal({
    fileName: 'huge.bin',
    fileSize: 1024,
    percent: 0,
    subtitle: 'File exceeds size limit',
    guidance: 'Cannot send.',
    canRetry: false
  });
  assert.equal(byId.get('retryFailedTransfer').hidden, true);
  assert.equal(byId.get('transferFailedProgressText').hidden, true);

  // Resetting modal state restores active view
  ui.resetTransferModalState();
  assert.equal(modal.classList.contains('transfer-modal--failed'), false);
  assert.equal(byId.get('transferActiveView').hidden, false);
  assert.equal(byId.get('transferFailedView').hidden, true);
  assert.equal(byId.get('retryFailedTransfer').hidden, false);
});

test('troubleshoot drawer traps focus on Tab/Shift+Tab and dismisses on Escape with focus restoration', () => {
  const trigger = byId.get('deviceNotFoundBtn');
  const closeBtn = byId.get('closeTroubleshootDrawer');
  const shareBtn = byId.get('troubleshootShareRoomBtn');
  const drawer = byId.get('troubleshootDrawer');

  trigger.focus();
  ui.openTroubleshootDrawer(trigger);

  assert.equal(ui.isTroubleshootDrawerOpen(), true);
  assert.equal(drawer.getAttribute('aria-hidden'), 'false');
  assert.equal(document.activeElement, closeBtn, 'should focus first focusable element in drawer');

  // Shift+Tab from first element wraps to last
  let prevented = false;
  document.dispatch('keydown', {
    key: 'Tab',
    shiftKey: true,
    preventDefault: () => { prevented = true; }
  });
  assert.equal(prevented, true);
  assert.equal(document.activeElement, shareBtn);

  // Tab from last element wraps to first
  prevented = false;
  document.dispatch('keydown', {
    key: 'Tab',
    shiftKey: false,
    preventDefault: () => { prevented = true; }
  });
  assert.equal(prevented, true);
  assert.equal(document.activeElement, closeBtn);

  // Escape closes drawer and restores focus to trigger
  let stopped = false;
  document.dispatch('keydown', {
    key: 'Escape',
    preventDefault: () => {},
    stopPropagation: () => { stopped = true; }
  });
  assert.equal(stopped, true);
  assert.equal(ui.isTroubleshootDrawerOpen(), false);
  assert.equal(drawer.getAttribute('aria-hidden'), 'true');
  assert.equal(document.activeElement, trigger, 'focus must return to trigger button');
});

test('all 9 locale files define required retry card and troubleshooting keys', () => {
  const localesDir = path.resolve('public/locales');
  const files = fs.readdirSync(localesDir).filter((f) => f.endsWith('.json'));
  assert.equal(files.length, 9);

  for (const file of files) {
    const data = JSON.parse(fs.readFileSync(path.join(localesDir, file), 'utf8'));
    assert.ok(data.emptyState?.deviceNotFound, `${file}: missing emptyState.deviceNotFound`);
    assert.ok(data.transfer?.failed?.title, `${file}: missing transfer.failed.title`);
    assert.ok(data.transfer?.failed?.retryBtn, `${file}: missing transfer.failed.retryBtn`);
    assert.ok(data.transfer?.failed?.dismissBtn, `${file}: missing transfer.failed.dismissBtn`);
    assert.ok(data.transfer?.failed?.pausedAt, `${file}: missing transfer.failed.pausedAt`);
    for (const key of [
      'declinedTitle', 'declinedGuidance',
      'timeoutTitle', 'timeoutGuidance',
      'incompleteTitle', 'incompleteGuidance',
      'tooLargeTitle', 'tooLargeGuidance',
      'connectionLostTitle', 'connectionLostGuidance'
    ]) {
      assert.ok(data.transfer?.failed?.reasons?.[key], `${file}: missing transfer.failed.reasons.${key}`);
    }
    assert.ok(data.troubleshoot?.title, `${file}: missing troubleshoot.title`);
    assert.ok(data.troubleshoot?.shareRoomCode, `${file}: missing troubleshoot.shareRoomCode`);
    for (const item of ['vpn', 'subnet', 'apIsolation', 'natRelay']) {
      assert.ok(data.troubleshoot?.[item]?.title, `${file}: missing troubleshoot.${item}.title`);
      assert.ok(data.troubleshoot?.[item]?.desc, `${file}: missing troubleshoot.${item}.desc`);
    }
  }
});
