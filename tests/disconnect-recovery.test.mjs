/**
 * CloudDrop - Disconnect teardown, inactivity timeout, and reconnect recovery UI tests
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// ---- Minimal DOM stub (must be installed before importing ui.js) ----
class El {
  constructor(id = '', tag = 'div') {
    this.id = id;
    this.tagName = tag.toUpperCase();
    this._classes = new Set();
    this.children = [];
    this.style = {};
    this.textContent = '';
    this.innerHTML = '';
    this.hidden = false;
    this.disabled = false;
    this.title = '';
    this.dataset = {};
    this._listeners = new Map();
    this.classList = {
      add: (c) => this._classes.add(c),
      remove: (c) => this._classes.delete(c),
      contains: (c) => this._classes.has(c),
      toggle: (c, on) => (on ? this._classes.add(c) : this._classes.delete(c)),
    };
  }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    const l = this._listeners.get(type);
    if (l)
      this._listeners.set(
        type,
        l.filter((f) => f !== fn),
      );
  }
  dispatch(type, ev = {}) {
    for (const fn of this._listeners.get(type) || []) fn(ev);
  }
  click() {
    this.dispatch('click', {});
  }
  closest(sel) {
    return sel === '.modal' ? this._modal : null;
  }
  querySelector(sel) {
    if (sel === '.status-text') return this._statusText || null;
    return null;
  }
}

const byId = new Map();
const backdrops = [];
const docListeners = new Map();

for (const id of ['transferModal', 'receiveModal']) {
  const modal = new El(id);
  const backdrop = new El(`${id}-backdrop`);
  backdrop._modal = modal;
  modal.backdrop = backdrop;
  backdrops.push(backdrop);
  byId.set(id, modal);
}

for (const id of [
  'modalTitle',
  'transferFileName',
  'transferFileSize',
  'transferProgress',
  'transferPercent',
  'transferSpeed',
  'transferError',
  'transferErrorText',
  'cancelTransfer',
  'retryTransfer',
  'closeTransferError',
  'reconnectBtn',
]) {
  byId.set(id, new El(id));
}

const connStatus = new El('connectionStatus', 'span');
connStatus._statusText = new El('', 'span');
byId.set('connectionStatus', connStatus);

const progressContainer = new El('', 'div');
const transferInfo = new El('', 'div');
const transferStats = new El('', 'div');

globalThis.document = {
  body: { style: {} },
  getElementById: (id) => byId.get(id) || null,
  createElement: (tag) => new El('', tag),
  querySelectorAll: (sel) => (sel === '.modal-backdrop' ? backdrops : []),
  querySelector: (sel) => {
    if (sel === '.progress-container') return progressContainer;
    if (sel === '.transfer-info') return transferInfo;
    if (sel === '.transfer-stats') return transferStats;
    return null;
  },
  addEventListener: (type, fn) => {
    if (!docListeners.has(type)) docListeners.set(type, []);
    docListeners.get(type).push(fn);
  },
  dispatch: (type, ev) => {
    for (const fn of docListeners.get(type) || []) fn(ev);
  },
};

const { WebRTCManager } = await import('../public/js/webrtc.js');
const { chunkStore } = await import('../public/js/chunkStore.js');
const { cryptoManager } = await import('../public/js/crypto.js');
const { ERROR_CODES } = await import('../public/js/config.js');
const ui = await import('../public/js/ui.js');
ui.setupModalCloseHandlers();

function createManager() {
  const sent = [];
  const mgr = new WebRTCManager({ send: (m) => sent.push(m) });
  mgr._sent = sent;
  return mgr;
}

test('closeConnection(peerId, false) aborts active/incoming transfers, timers, waiters, pending requests, and IDB chunks', async () => {
  const mgr = createManager();
  const deletedFiles = [];
  const origDelete = chunkStore.deleteFile.bind(chunkStore);
  chunkStore.deleteFile = async (id) => {
    deletedFiles.push(id);
  };

  try {
    const failedEvents = [];
    mgr.onTransferFailed = (peerId, fileId, name, reason) => {
      failedEvents.push({ peerId, fileId, name, reason });
    };

    // Active outgoing transfer + fileEndAckWaiter
    mgr.activeTransfers.set('file-out', {
      peerId: 'peer1',
      direction: 'send',
      mode: 'p2p',
      cancelled: false,
      abortReason: null,
    });
    const ackPromise = mgr._waitForFileEndAck('file-out', 1024, 60000, {
      peerId: 'peer1',
      mode: 'p2p',
    });

    // Incoming transfer with IDB chunks, retransmitTimer, and inactivityTimer
    let retransmitFired = false;
    let inactivityFired = false;
    const retransmitTimer = setTimeout(() => {
      retransmitFired = true;
    }, 5000);
    const inactivityTimer = setTimeout(() => {
      inactivityFired = true;
    }, 5000);
    mgr.incomingTransfers.set('peer1', {
      fileId: 'file-in',
      name: 'photo.png',
      size: 1000,
      useIdb: true,
      mode: 'p2p',
      retransmitTimer,
      inactivityTimer,
    });
    mgr.authorizedIncoming.set('file-in', {
      peerId: 'peer1',
      name: 'photo.png',
      size: 1000,
      totalChunks: 1,
    });

    // Pending file request
    let pendingErr = null;
    mgr.pendingFileRequests.set('req-1', {
      peerId: 'peer1',
      reject: (err) => {
        mgr.pendingFileRequests.delete('req-1');
        pendingErr = err;
      },
    });

    const start = Date.now();
    mgr.closeConnection('peer1', false, 'peer_disconnected');
    const ackResult = await ackPromise;
    const elapsed = Date.now() - start;

    assert.equal(
      ackResult,
      false,
      'fileEndAckWaiter must resolve false immediately',
    );
    assert.ok(
      elapsed < 500,
      `must not wait for 60s timeout (took ${elapsed}ms)`,
    );
    assert.equal(mgr.fileEndAckWaiters.size, 0);
    assert.equal(mgr.activeTransfers.get('file-out').cancelled, true);
    assert.equal(
      mgr.activeTransfers.get('file-out').abortReason,
      'peer_disconnected',
    );
    assert.equal(mgr.incomingTransfers.has('peer1'), false);
    assert.equal(mgr.authorizedIncoming.has('file-in'), false);
    assert.equal(mgr.pendingFileRequests.size, 0);
    assert.equal(pendingErr?.message, ERROR_CODES.PEER_DISCONNECTED);
    assert.deepEqual(
      deletedFiles,
      ['file-in'],
      'must delete partial IndexedDB chunks',
    );
    assert.deepEqual(failedEvents, [
      {
        peerId: 'peer1',
        fileId: 'file-in',
        name: 'photo.png',
        reason: 'peer_disconnected',
      },
    ]);
    assert.equal(retransmitFired, false);
    assert.equal(inactivityFired, false);
  } finally {
    chunkStore.deleteFile = origDelete;
    mgr.destroy();
  }
});

test('closeConnection(peerId, true) preserves active relay transfers and waiters when relayMode is true', async () => {
  const mgr = createManager();
  const failedEvents = [];
  mgr.onTransferFailed = (...args) => failedEvents.push(args);

  mgr.relayMode.set('peer1', true);
  mgr.activeTransfers.set('relay-1', {
    peerId: 'peer1',
    direction: 'send',
    mode: 'relay',
    cancelled: false,
    abortReason: null,
  });
  const ackPromise = mgr._waitForFileEndAck('relay-1', 1024, 60000, {
    peerId: 'peer1',
    mode: 'relay',
  });
  mgr.incomingTransfers.set('peer1', {
    fileId: 'relay-in',
    name: 'doc.pdf',
    size: 100,
    mode: 'relay',
  });

  mgr.closeConnection('peer1', true);

  assert.equal(mgr.relayMode.get('peer1'), true);
  assert.equal(mgr.activeTransfers.get('relay-1').cancelled, false);
  assert.equal(mgr.incomingTransfers.has('peer1'), true);
  assert.equal(mgr.fileEndAckWaiters.has('relay-1'), true);
  assert.equal(failedEvents.length, 0);

  // Clean up waiter
  mgr._resolveFileEndAck('relay-1', true);
  assert.equal(await ackPromise, true);
  mgr.destroy();
});

test('channel.onclose fails P2P sends/receives immediately without disturbing relay transfers', async () => {
  const mgr = createManager();
  const failedEvents = [];
  mgr.onTransferFailed = (peerId, fileId, name, reason) => {
    failedEvents.push({ peerId, fileId, name, reason });
  };

  // Case 1: Active P2P transfer fails on channel close
  const dc = { readyState: 'open', close() {} };
  mgr.setupDataChannel('peerA', dc);
  mgr.activeTransfers.set('p2p-send', {
    peerId: 'peerA',
    direction: 'send',
    mode: 'p2p',
    cancelled: false,
    abortReason: null,
  });
  const ackPromise = mgr._waitForFileEndAck('p2p-send', 1024, 60000, {
    peerId: 'peerA',
    mode: 'p2p',
  });
  mgr.incomingTransfers.set('peerA', {
    fileId: 'p2p-recv',
    name: 'a.bin',
    size: 500,
    mode: 'p2p',
  });

  dc.readyState = 'closed';
  dc.onclose();

  assert.equal(await ackPromise, false);
  assert.equal(mgr.activeTransfers.get('p2p-send').cancelled, true);
  assert.equal(
    mgr.activeTransfers.get('p2p-send').abortReason,
    'channel_closed',
  );
  assert.equal(mgr.incomingTransfers.has('peerA'), false);
  assert.equal(failedEvents.length, 1);
  assert.equal(failedEvents[0].reason, 'channel_closed');

  // Case 2: Relay transfer is NOT disturbed when a P2P channel closes
  const dc2 = { readyState: 'open', close() {} };
  mgr.setupDataChannel('peerB', dc2);
  mgr.relayMode.set('peerB', true);
  mgr.activeTransfers.set('relay-send', {
    peerId: 'peerB',
    direction: 'send',
    mode: 'relay',
    cancelled: false,
    abortReason: null,
  });
  mgr.incomingTransfers.set('peerB', {
    fileId: 'relay-recv',
    name: 'b.bin',
    size: 500,
    mode: 'relay',
  });

  dc2.readyState = 'closed';
  dc2.onclose();

  assert.equal(mgr.activeTransfers.get('relay-send').cancelled, false);
  assert.equal(mgr.incomingTransfers.has('peerB'), true);
  assert.equal(failedEvents.length, 1);

  mgr.destroy();
});

test('_sendFileDataViaP2P exits immediately when dc closes during backpressure wait', async () => {
  const mgr = createManager();
  const origEncrypt = cryptoManager.encryptChunk.bind(cryptoManager);
  cryptoManager.encryptChunk = async (_peerId, buf) => buf;

  try {
    const listeners = new Map();
    const dc = {
      readyState: 'open',
      bufferedAmount: 2 * 1024 * 1024, // Trigger backpressure wait (> 1MB)
      bufferedAmountLowThreshold: 256 * 1024,
      send() {},
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
      dispatchEvent(type) {
        for (const fn of [...(listeners.get(type) || [])]) fn();
      },
    };
    const file = {
      name: 'big.bin',
      size: 64 * 1024,
      type: 'application/octet-stream',
      slice: () => ({ arrayBuffer: async () => new ArrayBuffer(64 * 1024) }),
    };

    // Close the channel after 30ms while sender is paused in backpressure wait
    setTimeout(() => {
      dc.readyState = 'closed';
      dc.dispatchEvent('close');
    }, 30);

    const start = Date.now();
    await assert.rejects(
      () => mgr._sendFileDataViaP2P('peer1', file, 'file-bp', dc),
      (err) =>
        err.message === ERROR_CODES.CONNECTION_CLOSED ||
        err.message === ERROR_CODES.TRANSFER_FAILED,
    );
    const elapsed = Date.now() - start;
    assert.ok(
      elapsed < 1000,
      `must exit immediately on channel close (took ${elapsed}ms)`,
    );
    assert.equal(mgr.activeTransfers.has('file-bp'), false);
    assert.equal(mgr.fileEndAckWaiters.has('file-bp'), false);
  } finally {
    cryptoManager.encryptChunk = origEncrypt;
    mgr.destroy();
  }
});

test('cancelTransfer clears retransmitTimer, inactivityTimer, IDB chunks, and resolves fileEndAckWaiters', async () => {
  const mgr = createManager();
  const deletedFiles = [];
  const origDelete = chunkStore.deleteFile.bind(chunkStore);
  chunkStore.deleteFile = async (id) => {
    deletedFiles.push(id);
  };

  try {
    const ackPromise = mgr._waitForFileEndAck('file-c', 2048, 60000, {
      peerId: 'peer1',
      mode: 'relay',
    });
    const retransmitTimer = setTimeout(() => {}, 10000);
    const inactivityTimer = setTimeout(() => {}, 10000);
    mgr.incomingTransfers.set('peer1', {
      fileId: 'file-c',
      name: 'c.zip',
      useIdb: true,
      retransmitTimer,
      inactivityTimer,
    });

    mgr.cancelTransfer('file-c', 'peer1', 'user');

    assert.equal(await ackPromise, false);
    assert.equal(mgr.fileEndAckWaiters.size, 0);
    assert.equal(mgr.incomingTransfers.has('peer1'), false);
    assert.deepEqual(deletedFiles, ['file-c']);
  } finally {
    chunkStore.deleteFile = origDelete;
    mgr.destroy();
  }
});

test('incoming transfer inactivity timeout aborts silent sender and cleans up IndexedDB chunks', async () => {
  const mgr = createManager();
  mgr.INCOMING_INACTIVITY_TIMEOUT = 40; // Fast timeout for test
  const deletedFiles = [];
  const origDelete = chunkStore.deleteFile.bind(chunkStore);
  chunkStore.deleteFile = async (id) => {
    deletedFiles.push(id);
  };

  try {
    let failed = null;
    mgr.onTransferFailed = (peerId, fileId, name, reason) => {
      failed = { peerId, fileId, name, reason };
    };

    mgr.incomingTransfers.set('peerSilent', {
      fileId: 'file-silent',
      name: 'stalled.mp4',
      size: 10000,
      useIdb: true,
      confirmed: true,
      mode: 'p2p',
    });
    mgr.startIncomingInactivityTimer('peerSilent');

    await new Promise((r) => setTimeout(r, 90));

    assert.deepEqual(failed, {
      peerId: 'peerSilent',
      fileId: 'file-silent',
      name: 'stalled.mp4',
      reason: 'timeout',
    });
    assert.equal(mgr.incomingTransfers.has('peerSilent'), false);
    assert.deepEqual(deletedFiles, ['file-silent']);
  } finally {
    chunkStore.deleteFile = origDelete;
    mgr.destroy();
  }
});

test('abortRelayTransfers aborts relay transfers and pending requests while preserving active P2P transfers', async () => {
  const mgr = createManager();
  const failedEvents = [];
  mgr.onTransferFailed = (peerId, fileId, name, reason) => {
    failedEvents.push({ peerId, fileId, name, reason });
  };

  mgr.activeTransfers.set('relay-send', {
    peerId: 'peerR',
    direction: 'send',
    mode: 'relay',
    cancelled: false,
    abortReason: null,
  });
  mgr.activeTransfers.set('p2p-send', {
    peerId: 'peerP',
    direction: 'send',
    mode: 'p2p',
    cancelled: false,
    abortReason: null,
  });
  const relayAck = mgr._waitForFileEndAck('relay-send', 1024, 60000, {
    peerId: 'peerR',
    mode: 'relay',
  });
  const p2pAck = mgr._waitForFileEndAck('p2p-send', 1024, 60000, {
    peerId: 'peerP',
    mode: 'p2p',
  });

  mgr.incomingTransfers.set('peerR', {
    fileId: 'relay-in',
    name: 'r.bin',
    mode: 'relay',
  });
  mgr.incomingTransfers.set('peerP', {
    fileId: 'p2p-in',
    name: 'p.bin',
    mode: 'p2p',
  });

  let rejectedReq = null;
  mgr.pendingFileRequests.set('req-ws', {
    peerId: 'peerP',
    reject: (err) => {
      mgr.pendingFileRequests.delete('req-ws');
      rejectedReq = err;
    },
  });

  mgr.abortRelayTransfers('ws_disconnected');

  assert.equal(await relayAck, false);
  assert.equal(mgr.activeTransfers.get('relay-send').cancelled, true);
  assert.equal(mgr.incomingTransfers.has('peerR'), false);
  assert.equal(rejectedReq?.message, ERROR_CODES.CONNECTION_CLOSED);
  assert.equal(failedEvents.length, 1);
  assert.equal(failedEvents[0].fileId, 'relay-in');

  // Active P2P transfer remains intact
  assert.equal(mgr.activeTransfers.get('p2p-send').cancelled, false);
  assert.equal(mgr.incomingTransfers.has('peerP'), true);
  assert.equal(mgr.fileEndAckWaiters.has('p2p-send'), true);

  mgr._resolveFileEndAck('p2p-send', true);
  assert.equal(await p2pAck, true);
  mgr.destroy();
});

test('UI: updateConnectionStatus toggles #reconnectBtn and showTransferError shows dismissible error state', () => {
  ui.hideAllModals();
  ui.unregisterModal('transferModal');

  const reconnectBtn = byId.get('reconnectBtn');
  ui.updateConnectionStatus('connecting');
  assert.equal(reconnectBtn.hidden, true);
  assert.equal(reconnectBtn.disabled, true);

  ui.updateConnectionStatus('disconnected');
  assert.equal(reconnectBtn.hidden, false);
  assert.equal(reconnectBtn.disabled, false);

  ui.updateConnectionStatus('connected');
  assert.equal(reconnectBtn.hidden, true);

  // Register transferModal policy matching app.js
  let currentTransfer = { peerId: 'peer1' };
  const pendingSend = null;
  ui.registerModal('transferModal', {
    dismissible: () => !currentTransfer && !pendingSend,
    onDismiss: () => {
      ui.resetTransferModalState();
      ui.hideModal('transferModal');
    },
  });

  // Simulate disconnect clearing transfer state and showing error UI
  currentTransfer = null;
  ui.showTransferError({
    title: 'Transfer Failed',
    message: 'The other device disconnected.',
    fileName: 'report.pdf',
    canRetry: true,
  });

  assert.equal(byId.get('transferModal').classList.contains('active'), true);
  assert.equal(byId.get('transferModal').classList.contains('is-error'), true);
  assert.equal(byId.get('transferError').hidden, false);
  assert.equal(
    byId.get('transferErrorText').textContent,
    'The other device disconnected.',
  );
  assert.equal(byId.get('cancelTransfer').hidden, true);
  assert.equal(byId.get('closeTransferError').hidden, false);
  assert.equal(byId.get('retryTransfer').hidden, false);

  // Dismiss via Escape works immediately
  document.dispatch('keydown', { key: 'Escape', preventDefault() {} });
  assert.equal(byId.get('transferModal').classList.contains('active'), false);
  assert.equal(byId.get('transferModal').classList.contains('is-error'), false);

  // Show again with canRetry: false and dismiss via backdrop click
  ui.showTransferError({
    title: 'Transfer Failed',
    message: 'The other device disconnected.',
    canRetry: false,
  });
  assert.equal(byId.get('retryTransfer').hidden, true);
  byId.get('transferModal').backdrop.click();
  assert.equal(byId.get('transferModal').classList.contains('active'), false);
});

test('Locales: all 9 locale files contain all new reconnect and transfer error keys', () => {
  const localesDir = path.resolve(process.cwd(), 'public/locales');
  const files = fs.readdirSync(localesDir).filter((f) => f.endsWith('.json'));
  assert.equal(files.length, 9, 'expected 9 locale files');

  for (const file of files) {
    const data = JSON.parse(
      fs.readFileSync(path.join(localesDir, file), 'utf8'),
    );
    assert.ok(data.header?.reconnect, `${file}: missing header.reconnect`);
    assert.ok(
      data.header?.reconnectTooltip,
      `${file}: missing header.reconnectTooltip`,
    );
    assert.ok(
      data.transfer?.failedTitle,
      `${file}: missing transfer.failedTitle`,
    );
    assert.ok(data.transfer?.retry, `${file}: missing transfer.retry`);
    assert.ok(
      data.transfer?.errors?.peerDisconnected,
      `${file}: missing transfer.errors.peerDisconnected`,
    );
    assert.ok(
      data.transfer?.errors?.channelClosed,
      `${file}: missing transfer.errors.channelClosed`,
    );
    assert.ok(
      data.transfer?.errors?.connectionLost,
      `${file}: missing transfer.errors.connectionLost`,
    );
    assert.ok(
      data.transfer?.errors?.timeout,
      `${file}: missing transfer.errors.timeout`,
    );
  }
});
