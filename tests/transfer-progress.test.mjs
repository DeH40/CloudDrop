/**
 * CloudDrop - Transfer progress throttling & modal DOM caching tests
 *
 * Zero-dependency Node test suite verifying:
 * 1. Progress throttling across all transfer paths respects TRANSFER.PROGRESS_THROTTLE (100ms)
 *    while delivering initial and final (100%) ticks immediately.
 * 2. Single-chunk, zero-byte, elapsed === 0, sequential, cancelled, and destroyed transfers.
 * 3. Transfer modal DOM caching, detached-node refresh, unchanged write guards,
 *    SVG icon updates on mode changes, and text/tooltip refresh on locale changes.
 * 4. Quantitative reduction in DOM queries and modeIcon.innerHTML writes for a 100 MiB
 *    (1,626-chunk) transfer.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const HUNDRED_MIB = 100 * 1024 * 1024;

// ---- Minimal instrumented DOM stub (must be installed before importing ui.js) ----
class TrackedElement {
  constructor(id = '', tag = 'div', selectorMap = null) {
    this.id = id;
    this.tagName = tag.toUpperCase();
    this.isConnected = true;
    this._classes = new Set();
    this.dataset = {};
    this._title = '';
    this._textContent = '';
    this._innerHTML = '';
    this._selectorMap = selectorMap || new Map();
    this.writes = {
      textContent: 0,
      innerHTML: 0,
      width: 0,
      title: 0,
      classRemove: 0,
    };

    const writes = this.writes;
    let widthVal = '';
    this.style = {
      get width() { return widthVal; },
      set width(v) { widthVal = v; writes.width++; },
    };

    this.classList = {
      add: (c) => this._classes.add(c),
      remove: (c) => { this._classes.delete(c); writes.classRemove++; },
      contains: (c) => this._classes.has(c),
      toggle: (c, on) => (on ? this._classes.add(c) : this._classes.delete(c)),
    };
  }

  get textContent() { return this._textContent; }
  set textContent(v) { this._textContent = String(v); this.writes.textContent++; }

  get innerHTML() { return this._innerHTML; }
  set innerHTML(v) { this._innerHTML = String(v); this.writes.innerHTML++; }

  get title() { return this._title; }
  set title(v) { this._title = String(v); this.writes.title++; }

  querySelector(sel) {
    if (this._onQuery) this._onQuery(sel);
    return this._selectorMap.get(sel) || null;
  }
}

function createTransferModalDom() {
  const counts = {
    getElementById: 0,
    querySelector: 0,
    indicatorQuerySelector: 0,
  };

  const modeIcon = new TrackedElement('', 'span');
  const modeText = new TrackedElement('', 'span');
  const indicator = new TrackedElement('transferModeIndicator', 'div', new Map([
    ['.transfer-mode-icon', modeIcon],
    ['.transfer-mode-text', modeText],
  ]));
  indicator._onQuery = () => { counts.indicatorQuerySelector++; };

  const nodes = {
    transferModal: new TrackedElement('transferModal'),
    modalTitle: new TrackedElement('modalTitle', 'h3'),
    transferFileName: new TrackedElement('transferFileName', 'span'),
    transferFileSize: new TrackedElement('transferFileSize', 'span'),
    transferProgress: new TrackedElement('transferProgress', 'div'),
    transferPercent: new TrackedElement('transferPercent', 'span'),
    transferSpeed: new TrackedElement('transferSpeed', 'span'),
    transferModeIndicator: indicator,
    modeIcon,
    modeText,
    transferInfo: new TrackedElement('', 'div'),
    progressContainer: new TrackedElement('', 'div'),
    transferStats: new TrackedElement('', 'div'),
  };

  const byId = new Map([
    ['transferModal', nodes.transferModal],
    ['modalTitle', nodes.modalTitle],
    ['transferFileName', nodes.transferFileName],
    ['transferFileSize', nodes.transferFileSize],
    ['transferProgress', nodes.transferProgress],
    ['transferPercent', nodes.transferPercent],
    ['transferSpeed', nodes.transferSpeed],
    ['transferModeIndicator', nodes.transferModeIndicator],
  ]);

  const bySelector = new Map([
    ['.transfer-info', nodes.transferInfo],
    ['.progress-container', nodes.progressContainer],
    ['.transfer-stats', nodes.transferStats],
  ]);

  globalThis.document = {
    body: { style: {} },
    getElementById(id) {
      counts.getElementById++;
      return byId.get(id) || null;
    },
    querySelector(sel) {
      counts.querySelector++;
      return bySelector.get(sel) || null;
    },
    querySelectorAll() { return []; },
    createElement(tag) { return new TrackedElement('', tag); },
    addEventListener() {},
  };

  const totalDomQueries = () =>
    counts.getElementById + counts.querySelector + counts.indicatorQuerySelector;

  return { nodes, byId, bySelector, counts, totalDomQueries };
}

// Install initial DOM before importing modules
createTransferModalDom();

const { WEBRTC, TRANSFER } = await import('../public/js/config.js');
const { WebRTCManager } = await import('../public/js/webrtc.js');
const { cryptoManager } = await import('../public/js/crypto.js');
const { chunkStore } = await import('../public/js/chunkStore.js');
const ui = await import('../public/js/ui.js');
const { i18n } = ui;

// Seed minimal translations for deterministic locale switch tests
i18n.translations.zh = {
  transfer: {
    sending: '正在发送',
    receiving: '正在接收',
    waitingConfirm: '等待确认',
    modes: {
      p2p: 'P2P 直连',
      p2pTooltip: '点对点直连传输',
      relay: '服务器中继',
      relayTooltip: '通过服务器中继传输',
      waiting: '等待中',
    },
  },
};
i18n.translations.en = {
  transfer: {
    sending: 'Sending',
    receiving: 'Receiving',
    waitingConfirm: 'Waiting for confirmation',
    modes: {
      p2p: 'P2P Direct',
      p2pTooltip: 'Direct peer-to-peer transfer',
      relay: 'Server Relay',
      relayTooltip: 'Relayed through server',
      waiting: 'Waiting',
    },
  },
};
i18n.locale = 'zh';

function withMockedNow(initialMs, fn) {
  const realNow = Date.now;
  let now = initialMs;
  Date.now = () => now;
  const clock = {
    get now() { return now; },
    advance(ms) { now += ms; },
    set(ms) { now = ms; },
  };
  try {
    const res = fn(clock);
    if (res && typeof res.then === 'function') {
      return res.finally(() => { Date.now = realNow; });
    }
    Date.now = realNow;
    return res;
  } catch (err) {
    Date.now = realNow;
    throw err;
  }
}

test('100 MiB (1,626 chunks): throttles progress to TRANSFER.PROGRESS_THROTTLE and slashes DOM queries & SVG writes', () => {
  const env = createTransferModalDom();
  i18n.locale = 'zh';

  const totalChunks = Math.ceil(HUNDRED_MIB / WEBRTC.CHUNK_SIZE);
  assert.equal(totalChunks, 1626, '100 MiB at 63 KiB chunks should be 1,626 chunks');

  const manager = new WebRTCManager({ send() {} });
  const emissions = [];
  manager.onProgress = (p) => {
    emissions.push(p);
    ui.updateTransferProgress({
      fileName: p.fileName,
      fileSize: p.fileSize,
      percent: p.percent,
      speed: p.speed,
      mode: 'p2p',
    });
  };

  withMockedNow(10_000, (clock) => {
    const startTime = clock.now;
    let sent = 0;

    // Simulate a fast ~1.6s LAN transfer (~1ms per 63 KiB chunk)
    for (let i = 0; i < totalChunks; i++) {
      clock.advance(1);
      sent = Math.min(sent + WEBRTC.CHUNK_SIZE, HUNDRED_MIB);
      manager._emitProgress({
        peerId: 'peer-1',
        fileId: 'file-100m',
        fileName: 'archive.bin',
        fileSize: HUNDRED_MIB,
        sent,
        total: HUNDRED_MIB,
        startTime,
      });
    }
  });

  // First chunk emitted immediately, intermediate ticks at most every 100ms, final 100% emitted immediately
  assert.equal(emissions[0].sent, WEBRTC.CHUNK_SIZE, 'first chunk must emit immediately');
  assert.equal(emissions[emissions.length - 1].sent, HUNDRED_MIB, 'final chunk must emit immediately');
  assert.equal(emissions[emissions.length - 1].percent, 100, 'final tick must be 100%');
  assert.ok(
    emissions.length <= Math.ceil(totalChunks / TRANSFER.PROGRESS_THROTTLE) + 2,
    `expected <= ~19 throttled emissions, got ${emissions.length}`
  );
  assert.ok(emissions.length >= 16, `expected >= 16 emissions over 1626ms, got ${emissions.length}`);

  // Baseline comparison: before fix, 1,626 chunks * 11 DOM queries = 17,886 queries & 1,626 innerHTML writes
  const baselineDomQueries = totalChunks * 11;
  const baselineSvgWrites = totalChunks;
  const postFixDomQueries = env.totalDomQueries();
  const postFixSvgWrites = env.nodes.modeIcon.writes.innerHTML;

  assert.equal(postFixDomQueries, 11, `expected only initial 11 DOM queries to populate cache, got ${postFixDomQueries}`);
  assert.equal(postFixSvgWrites, 1, `expected modeIcon.innerHTML to be written once, got ${postFixSvgWrites}`);
  assert.equal(env.nodes.transferFileName.writes.textContent, 1, 'fileName should only be written once');
  assert.equal(env.nodes.transferFileSize.writes.textContent, 1, 'fileSize should only be written once');
  assert.equal(env.nodes.transferPercent.textContent, '100%');
  assert.equal(env.nodes.transferProgress.style.width, '100%');

  // Verify dramatic reduction vs baseline
  assert.ok(postFixDomQueries < baselineDomQueries * 0.01);
  assert.ok(postFixSvgWrites < baselineSvgWrites * 0.01);
});

test('Edge cases: single-chunk, zero-byte, and elapsed === 0 guard against Infinity/NaN speed', () => {
  const manager = new WebRTCManager({ send() {} });
  const emissions = [];
  manager.onProgress = (p) => emissions.push(p);

  withMockedNow(50_000, () => {
    // Single-chunk transfer completing at elapsed === 0
    manager._emitProgress({
      peerId: 'peer-1',
      fileId: 'single-chunk',
      fileName: 'small.txt',
      fileSize: 1024,
      sent: 1024,
      total: 1024,
      startTime: 50_000,
    });

    // Zero-byte transfer completing at elapsed === 0
    manager._emitProgress({
      peerId: 'peer-1',
      fileId: 'empty-file',
      fileName: 'empty.txt',
      fileSize: 0,
      sent: 0,
      total: 0,
      startTime: 50_000,
    });
  });

  assert.equal(emissions.length, 2);
  assert.equal(emissions[0].percent, 100);
  assert.equal(emissions[0].speed, 0);
  assert.ok(Number.isFinite(emissions[0].speed));

  assert.equal(emissions[1].percent, 100);
  assert.equal(emissions[1].sent, 0);
  assert.equal(emissions[1].total, 0);
  assert.equal(emissions[1].speed, 0);
  assert.ok(Number.isFinite(emissions[1].speed));
});

test('P2P send loop (_sendFileDataViaP2P) throttles progress, handles zero-byte, and cleans up timestamps', async () => {
  const origEncrypt = cryptoManager.encryptChunk.bind(cryptoManager);
  cryptoManager.encryptChunk = async (_peerId, buf) => buf;

  try {
    const manager = new WebRTCManager({ send() {} });
    manager._waitForFileEndAck = async () => true;

    const emissions = [];
    manager.onProgress = (p) => emissions.push(p);

    const dc = { bufferedAmount: 0, readyState: 'open', send() {} };

    // Multi-chunk P2P send (10 chunks, 10ms apart = 100ms total)
    const size = WEBRTC.CHUNK_SIZE * 10;
    const fakeFile = {
      name: 'ten-chunks.bin',
      size,
      type: 'application/octet-stream',
      slice(start, end) {
        const len = Math.max(0, Math.min(end, size) - start);
        return { arrayBuffer: async () => new ArrayBuffer(len) };
      },
    };

    await withMockedNow(20_000, async (clock) => {
      dc.send = (payload) => {
        if (payload instanceof ArrayBuffer) clock.advance(10);
      };
      await manager._sendFileDataViaP2P('peer-p2p', fakeFile, 'p2p-file-1', dc);
    });

    assert.equal(emissions[0].sent, WEBRTC.CHUNK_SIZE);
    assert.equal(emissions[emissions.length - 1].percent, 100);
    assert.ok(emissions.length < 10, `expected throttled P2P send emissions (< 10), got ${emissions.length}`);
    assert.equal(manager._lastProgressTime.has('p2p-file-1'), false, 'timestamp must be cleared after P2P send');

    // Zero-byte P2P send
    emissions.length = 0;
    const emptyFile = {
      name: 'empty.bin',
      size: 0,
      type: 'application/octet-stream',
      slice() { return { arrayBuffer: async () => new ArrayBuffer(0) }; },
    };
    await withMockedNow(30_000, async () => {
      await manager._sendFileDataViaP2P('peer-p2p', emptyFile, 'p2p-empty', dc);
    });
    assert.equal(emissions.length, 1, 'zero-byte P2P send must emit 100% immediately');
    assert.equal(emissions[0].percent, 100);
    assert.equal(emissions[0].speed, 0);
    assert.equal(manager._lastProgressTime.has('p2p-empty'), false);
  } finally {
    cryptoManager.encryptChunk = origEncrypt;
  }
});

test('P2P & relay receive handlers throttle progress and clean up timestamps on finish, cancel, and destroy', async () => {
  const origDecrypt = cryptoManager.decryptChunk.bind(cryptoManager);
  const origIsAvail = chunkStore.isAvailable.bind(chunkStore);
  cryptoManager.decryptChunk = async (_peerId, buf) => buf;
  chunkStore.isAvailable = async () => false;

  try {
    const manager = new WebRTCManager({ send() {} });
    const emissions = [];
    manager.onProgress = (p) => emissions.push(p);

    // P2P receive: 10 chunks arriving 5ms apart (50ms total) -> only chunk 1 and chunk 10 (100%) emit
    const totalChunks = 10;
    const chunkBytes = 1024;
    const totalSize = totalChunks * chunkBytes;
    manager.incomingTransfers.set('peer-rx', {
      fileId: 'rx-p2p-1',
      name: 'recv.bin',
      size: totalSize,
      totalChunks,
      chunks: [],
      chunkCount: 0,
      received: 0,
      startTime: 40_000,
      useIdb: false,
      confirmed: true,
    });

    await withMockedNow(40_000, async (clock) => {
      for (let i = 0; i < totalChunks; i++) {
        clock.advance(5);
        await manager.handleMessage('peer-rx', new ArrayBuffer(chunkBytes));
      }
      await manager.handleMessage('peer-rx', JSON.stringify({ type: 'file-end', fileId: 'rx-p2p-1' }));
    });

    assert.equal(emissions.length, 2, 'only first and final (100%) chunks should emit within 50ms');
    assert.equal(emissions[0].sent, chunkBytes);
    assert.equal(emissions[1].percent, 100);
    assert.equal(manager._lastProgressTime.has('rx-p2p-1'), false, 'timestamp cleared on P2P receive finish');

    // Relay receive: 10 chunks arriving 5ms apart -> only first and final emit
    emissions.length = 0;
    const b64Chunk = btoa('A'.repeat(64));
    const relayTotalSize = totalChunks * 64;
    manager.incomingTransfers.set('peer-relay', {
      fileId: 'rx-relay-1',
      name: 'relay.bin',
      size: relayTotalSize,
      totalChunks,
      chunks: [],
      receivedIndices: new Set(),
      pendingAcks: [],
      received: 0,
      startTime: 50_000,
      useIdb: false,
      confirmed: true,
    });

    await withMockedNow(50_000, async (clock) => {
      for (let i = 0; i < totalChunks; i++) {
        clock.advance(5);
        await manager.handleRelayData('peer-relay', {
          type: 'chunk',
          fileId: 'rx-relay-1',
          index: i,
          data: b64Chunk,
        });
      }
    });

    assert.equal(emissions.length, 2, 'relay receive should throttle intermediate chunks');
    assert.equal(emissions[1].percent, 100);

    // Cancel clears timestamp entry
    assert.equal(manager._lastProgressTime.has('rx-relay-1'), true);
    manager.cancelTransfer('rx-relay-1', 'peer-relay', 'user');
    assert.equal(manager._lastProgressTime.has('rx-relay-1'), false, 'cancelTransfer must clear timestamp');

    // destroy() clears all timestamp entries
    manager._lastProgressTime.set('stale-file', 12345);
    manager.destroy();
    assert.equal(manager._lastProgressTime.size, 0, 'destroy() must clear _lastProgressTime');
  } finally {
    cryptoManager.decryptChunk = origDecrypt;
    chunkStore.isAvailable = origIsAvail;
  }
});

test('UI modal caching: mode changes update SVG, locale switches update text without SVG rewrite, detached nodes refresh', () => {
  const env = createTransferModalDom();
  i18n.locale = 'zh';

  // Enter waiting state (simulating showWaitingForConfirmation)
  env.nodes.transferInfo.classList.add('waiting');
  env.nodes.progressContainer.classList.add('waiting');
  env.nodes.transferStats.classList.add('waiting');
  ui.updateTransferModeIndicator('waiting');

  assert.equal(env.nodes.transferModeIndicator.dataset.mode, 'waiting');
  assert.equal(env.nodes.modeIcon.writes.innerHTML, 1);
  assert.equal(env.nodes.modeText.textContent, '等待中');

  // Transition to p2p transfer
  ui.updateTransferProgress({
    fileName: 'photo.jpg',
    fileSize: 2048,
    percent: 25,
    speed: 1024,
    mode: 'p2p',
  });

  assert.equal(env.nodes.transferInfo.classList.contains('waiting'), false);
  assert.equal(env.nodes.progressContainer.classList.contains('waiting'), false);
  assert.equal(env.nodes.transferStats.classList.contains('waiting'), false);
  assert.equal(env.nodes.transferModeIndicator.dataset.mode, 'p2p');
  assert.equal(env.nodes.modeIcon.writes.innerHTML, 2);
  assert.equal(env.nodes.modeText.textContent, 'P2P 直连');
  assert.equal(env.nodes.transferModeIndicator.title, '点对点直连传输');

  const queriesAfterInit = env.totalDomQueries();

  // Locale change with same mode: text & title update, SVG innerHTML is NOT rewritten
  i18n.locale = 'en';
  ui.updateTransferModeIndicator(env.nodes.transferModeIndicator.dataset.mode);

  assert.equal(env.nodes.modeIcon.writes.innerHTML, 2, 'locale change must not rewrite modeIcon.innerHTML');
  assert.equal(env.nodes.modeText.textContent, 'P2P Direct');
  assert.equal(env.nodes.transferModeIndicator.title, 'Direct peer-to-peer transfer');
  assert.equal(env.totalDomQueries(), queriesAfterInit, 'cached mode indicator should perform zero extra DOM queries');

  // Live mode change to relay: SVG, text, and title all update
  ui.updateTransferProgress({
    fileName: 'photo.jpg',
    fileSize: 2048,
    percent: 50,
    speed: 1024,
    mode: 'relay',
  });

  assert.equal(env.nodes.transferModeIndicator.dataset.mode, 'relay');
  assert.equal(env.nodes.modeIcon.writes.innerHTML, 3);
  assert.equal(env.nodes.modeText.textContent, 'Server Relay');
  assert.equal(env.nodes.transferModeIndicator.title, 'Relayed through server');
  assert.equal(env.nodes.transferFileName.writes.textContent, 1, 'unchanged fileName skipped');
  assert.equal(env.nodes.transferFileSize.writes.textContent, 1, 'unchanged fileSize skipped');
  assert.equal(env.nodes.transferSpeed.writes.textContent, 1, 'unchanged speed skipped');

  // Detached node triggers cache refresh and re-writes to replacement node
  env.nodes.transferPercent.isConnected = false;
  const replacementPercent = new TrackedElement('transferPercent', 'span');
  env.byId.set('transferPercent', replacementPercent);

  ui.updateTransferProgress({
    fileName: 'photo.jpg',
    fileSize: 2048,
    percent: 50,
    speed: 1024,
    mode: 'relay',
  });

  assert.equal(replacementPercent.textContent, '50%', 'detached node must be refreshed and populated');

  // Sequential transfer after hideModal starts cleanly at 0% even with same fileName/fileSize
  ui.hideModal('transferModal');
  env.nodes.transferInfo.classList.add('waiting');
  ui.updateTransferProgress({
    fileName: 'photo.jpg',
    fileSize: 2048,
    percent: 0,
    speed: 0,
    mode: 'p2p',
  });

  assert.equal(env.nodes.transferInfo.classList.contains('waiting'), false);
  assert.equal(env.nodes.transferProgress.style.width, '0%');
  assert.equal(replacementPercent.textContent, '0%');
});
