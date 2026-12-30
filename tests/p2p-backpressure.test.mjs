/**
 * CloudDrop - P2P DataChannel Backpressure Tests & Benchmark
 * Covers:
 * - WEBRTC watermark config & setupDataChannel bufferedAmountLowThreshold
 * - Event-driven bufferedamountlow resume without setTimeout polling or listener leaks
 * - Immediate rejection on cancelTransfer, handleFileCancel, dc close/error, closeConnection, destroy
 * - Lost-wakeup protection when bufferedAmount drains before/during listener registration
 * - Throughput benchmark under simulated 1,000ms background-tab timer clamping
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { WebRTCManager } from '../public/js/webrtc.js';
import { WEBRTC, ERROR_CODES } from '../public/js/config.js';
import { cryptoManager } from '../public/js/crypto.js';

class MockDataChannel {
  constructor({
    onSend = null,
    onAddEventListener = null,
    emitOnClose = true,
  } = {}) {
    this.binaryType = '';
    this.bufferedAmount = 0;
    this.bufferedAmountLowThreshold = 0;
    this.readyState = 'open';
    this.onopen = null;
    this.onmessage = null;
    this.onclose = null;
    this.onerror = null;
    this.sent = [];
    this._listeners = new Map();
    this._onSend = onSend;
    this._onAddEventListener = onAddEventListener;
    this._emitOnClose = emitOnClose;
  }

  addEventListener(type, fn) {
    if (!this._listeners.has(type)) {
      this._listeners.set(type, new Set());
    }
    this._listeners.get(type).add(fn);
    if (this._onAddEventListener) {
      this._onAddEventListener(type, fn, this);
    }
  }

  removeEventListener(type, fn) {
    this._listeners.get(type)?.delete(fn);
  }

  dispatchEvent(type, event = {}) {
    const handlers = [...(this._listeners.get(type) || [])];
    for (const fn of handlers) {
      fn(event);
    }
  }

  listenerCount(type) {
    return this._listeners.get(type)?.size || 0;
  }

  totalListenerCount() {
    let total = 0;
    for (const set of this._listeners.values()) {
      total += set.size;
    }
    return total;
  }

  send(data) {
    if (this.readyState !== 'open') {
      throw new Error('DataChannel is not open');
    }
    this.sent.push(data);
    const bytes =
      typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength || 0;
    this.bufferedAmount += bytes;
    if (this._onSend) {
      this._onSend(data, bytes, this);
    }
  }

  drainTo(amount = 0) {
    const prev = this.bufferedAmount;
    this.bufferedAmount = amount;
    if (
      prev > this.bufferedAmountLowThreshold &&
      amount <= this.bufferedAmountLowThreshold
    ) {
      this.dispatchEvent('bufferedamountlow');
    }
  }

  close() {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed';
    if (this._emitOnClose) {
      if (this.onclose) this.onclose();
      this.dispatchEvent('close');
    }
  }
}

async function setupPeerKey(peerId) {
  await cryptoManager.generateKeyPair();
  const peerKp = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveKey', 'deriveBits'],
  );
  const pub = await crypto.subtle.exportKey('spki', peerKp.publicKey);
  await cryptoManager.importPeerPublicKey(
    peerId,
    cryptoManager.arrayBufferToBase64(pub),
  );
}

function makeMockFile(sizeBytes, name = 'payload.bin') {
  const bytes = new Uint8Array(sizeBytes);
  for (let i = 0; i < sizeBytes; i += 4096) {
    bytes[i] = i & 0xff;
  }
  return {
    name,
    size: sizeBytes,
    type: 'application/octet-stream',
    slice(start, end) {
      const sub = bytes.subarray(start, end);
      return {
        arrayBuffer: async () =>
          sub.buffer.slice(sub.byteOffset, sub.byteOffset + sub.byteLength),
      };
    },
  };
}

function createManager() {
  const signalingMessages = [];
  const manager = new WebRTCManager({
    send: (msg) => signalingMessages.push(msg),
  });
  manager._waitForFileEndAck = async () => true;
  return { manager, signalingMessages };
}

async function waitForCondition(predicate, timeoutMs = 500) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((r) => setImmediate(r));
  }
}

async function expectRejectImmediate(
  promise,
  expectedMessage,
  timeoutMs = 200,
) {
  let caught = null;
  const result = await Promise.race([
    promise.then(
      () => 'RESOLVED',
      (err) => {
        caught = err;
        return 'REJECTED';
      },
    ),
    new Promise((r) => setTimeout(() => r('HUNG'), timeoutMs)),
  ]);
  assert.equal(
    result,
    'REJECTED',
    `Expected immediate rejection with ${expectedMessage}, got ${result}`,
  );
  assert.equal(caught?.message, expectedMessage);
}

test('WEBRTC watermarks and setupDataChannel threshold configuration', () => {
  assert.equal(WEBRTC.BUFFER_HIGH_WATERMARK, 1024 * 1024);
  assert.equal(WEBRTC.BUFFER_LOW_THRESHOLD, 256 * 1024);
  assert.ok(WEBRTC.BUFFER_LOW_THRESHOLD < WEBRTC.BUFFER_HIGH_WATERMARK);

  const { manager } = createManager();
  const dc = new MockDataChannel();
  manager.setupDataChannel('peer-threshold', dc);

  assert.equal(dc.binaryType, 'arraybuffer');
  assert.equal(dc.bufferedAmountLowThreshold, WEBRTC.BUFFER_LOW_THRESHOLD);
  assert.equal(typeof dc.onopen, 'function');
  assert.equal(typeof dc.onmessage, 'function');
  assert.equal(typeof dc.onclose, 'function');
  assert.equal(typeof dc.onerror, 'function');
  assert.equal(manager.dataChannels.get('peer-threshold'), dc);
});

test('event-driven bufferedamountlow resumes P2P transfer without setTimeout or listener leaks', async () => {
  const peerId = 'peer-event-driven';
  await setupPeerKey(peerId);
  const { manager } = createManager();

  let drainCount = 0;
  let drainScheduled = false;
  const dc = new MockDataChannel({
    onSend: (_data, _bytes, channel) => {
      if (
        channel.bufferedAmount > WEBRTC.BUFFER_HIGH_WATERMARK &&
        !drainScheduled
      ) {
        drainScheduled = true;
        queueMicrotask(() => {
          drainScheduled = false;
          drainCount++;
          channel.drainTo(WEBRTC.BUFFER_LOW_THRESHOLD);
        });
      }
    },
  });
  manager.setupDataChannel(peerId, dc);

  const origSetTimeout = globalThis.setTimeout;
  let setTimeoutCalls = 0;
  globalThis.setTimeout = (...args) => {
    setTimeoutCalls++;
    return origSetTimeout(...args);
  };

  try {
    const file = makeMockFile(2.5 * 1024 * 1024, 'sample.bin');
    await manager._sendFileDataViaP2P(peerId, file, 'file-event-1', dc);
  } finally {
    globalThis.setTimeout = origSetTimeout;
    cryptoManager.removePeer(peerId);
  }

  assert.ok(
    drainCount >= 2,
    `Expected multiple backpressure drain cycles, got ${drainCount}`,
  );
  assert.equal(setTimeoutCalls, 0, 'Backpressure must not invoke setTimeout');
  assert.equal(
    dc.totalListenerCount(),
    0,
    'All DataChannel listeners must be removed after transfer',
  );
  assert.equal(manager.activeTransfers.size, 0);
});

test('cancelTransfer immediately rejects paused P2P send with FILE_CANCELLED', async () => {
  const peerId = 'peer-cancel-local';
  await setupPeerKey(peerId);
  const { manager } = createManager();
  const dc = new MockDataChannel();
  manager.setupDataChannel(peerId, dc);

  const file = makeMockFile(2 * 1024 * 1024, 'cancel-local.bin');
  const fileId = 'file-cancel-local';

  try {
    const sendPromise = manager._sendFileDataViaP2P(peerId, file, fileId, dc);
    await waitForCondition(() => dc.listenerCount('bufferedamountlow') === 1);

    manager.cancelTransfer(fileId, peerId, 'user');
    await expectRejectImmediate(sendPromise, ERROR_CODES.FILE_CANCELLED);

    assert.equal(dc.totalListenerCount(), 0);
    assert.equal(manager.activeTransfers.size, 0);
  } finally {
    cryptoManager.removePeer(peerId);
  }
});

test('handleFileCancel immediately rejects paused P2P send with FILE_CANCELLED', async () => {
  const peerId = 'peer-cancel-remote';
  await setupPeerKey(peerId);
  const { manager } = createManager();
  const dc = new MockDataChannel();
  manager.setupDataChannel(peerId, dc);

  const file = makeMockFile(2 * 1024 * 1024, 'cancel-remote.bin');
  const fileId = 'file-cancel-remote';

  try {
    const sendPromise = manager._sendFileDataViaP2P(peerId, file, fileId, dc);
    await waitForCondition(() => dc.listenerCount('bufferedamountlow') === 1);

    manager.handleFileCancel(peerId, { fileId, reason: 'user' });
    await expectRejectImmediate(sendPromise, ERROR_CODES.FILE_CANCELLED);

    assert.equal(dc.totalListenerCount(), 0);
    assert.equal(manager.activeTransfers.size, 0);
  } finally {
    cryptoManager.removePeer(peerId);
  }
});

test('DataChannel close and error events immediately reject paused P2P send with TRANSFER_FAILED', async () => {
  for (const eventType of ['close', 'error']) {
    const peerId = `peer-dc-${eventType}`;
    await setupPeerKey(peerId);
    const { manager } = createManager();
    const dc = new MockDataChannel();
    manager.setupDataChannel(peerId, dc);

    const file = makeMockFile(2 * 1024 * 1024, `dc-${eventType}.bin`);
    const fileId = `file-dc-${eventType}`;

    try {
      const sendPromise = manager._sendFileDataViaP2P(peerId, file, fileId, dc);
      await waitForCondition(() => dc.listenerCount('bufferedamountlow') === 1);

      if (eventType === 'close') {
        dc.readyState = 'closed';
      }
      dc.dispatchEvent(eventType);

      await expectRejectImmediate(sendPromise, ERROR_CODES.TRANSFER_FAILED);
      assert.equal(dc.totalListenerCount(), 0);
      assert.equal(manager.activeTransfers.size, 0);
    } finally {
      cryptoManager.removePeer(peerId);
    }
  }
});

test('closeConnection rejects only the closed peer waiters with TRANSFER_FAILED', async () => {
  const peerA = 'peer-close-a';
  const peerB = 'peer-close-b';
  await setupPeerKey(peerA);
  await setupPeerKey(peerB);
  const { manager } = createManager();

  // emitOnClose: false verifies closeConnection rejects directly without relying on dc close event
  const dcA = new MockDataChannel({ emitOnClose: false });
  const dcB = new MockDataChannel({ emitOnClose: false });
  manager.setupDataChannel(peerA, dcA);
  manager.setupDataChannel(peerB, dcB);

  const file = makeMockFile(2 * 1024 * 1024, 'multi-peer.bin');

  try {
    const sendA = manager._sendFileDataViaP2P(peerA, file, 'file-a', dcA);
    const sendB = manager._sendFileDataViaP2P(peerB, file, 'file-b', dcB);

    await waitForCondition(
      () =>
        dcA.listenerCount('bufferedamountlow') === 1 &&
        dcB.listenerCount('bufferedamountlow') === 1,
    );

    manager.closeConnection(peerA);
    await expectRejectImmediate(sendA, ERROR_CODES.TRANSFER_FAILED);
    assert.equal(dcA.totalListenerCount(), 0);

    // peerB should still be paused and finish once drained
    assert.equal(dcB.listenerCount('bufferedamountlow'), 1);
    dcB._onSend = (_data, _bytes, ch) => {
      if (ch.bufferedAmount > WEBRTC.BUFFER_HIGH_WATERMARK) {
        queueMicrotask(() => ch.drainTo(0));
      }
    };
    dcB.drainTo(0);
    await sendB;
    assert.equal(dcB.totalListenerCount(), 0);
  } finally {
    cryptoManager.removePeer(peerA);
    cryptoManager.removePeer(peerB);
  }
});

test('destroy rejects all paused P2P waiters across peers with TRANSFER_FAILED', async () => {
  const peerA = 'peer-destroy-a';
  const peerB = 'peer-destroy-b';
  await setupPeerKey(peerA);
  await setupPeerKey(peerB);
  const { manager } = createManager();

  const dcA = new MockDataChannel({ emitOnClose: false });
  const dcB = new MockDataChannel({ emitOnClose: false });
  manager.setupDataChannel(peerA, dcA);
  manager.setupDataChannel(peerB, dcB);

  const file = makeMockFile(2 * 1024 * 1024, 'destroy.bin');

  try {
    const sendA = manager._sendFileDataViaP2P(
      peerA,
      file,
      'file-destroy-a',
      dcA,
    );
    const sendB = manager._sendFileDataViaP2P(
      peerB,
      file,
      'file-destroy-b',
      dcB,
    );

    await waitForCondition(
      () =>
        dcA.listenerCount('bufferedamountlow') === 1 &&
        dcB.listenerCount('bufferedamountlow') === 1,
    );

    manager.destroy();

    await expectRejectImmediate(sendA, ERROR_CODES.TRANSFER_FAILED);
    await expectRejectImmediate(sendB, ERROR_CODES.TRANSFER_FAILED);
    assert.equal(dcA.totalListenerCount(), 0);
    assert.equal(dcB.totalListenerCount(), 0);
    assert.equal(manager.activeTransfers.size, 0);
  } finally {
    cryptoManager.removePeer(peerA);
    cryptoManager.removePeer(peerB);
  }
});

test('lost-wakeup protection resolves when bufferedAmount drops before or during listener registration', async () => {
  const { manager } = createManager();
  const fileId = 'file-lost-wakeup';
  manager.activeTransfers.set(fileId, {
    peerId: 'peer-lw',
    direction: 'send',
    cancelled: false,
    abortBufferWait: null,
  });

  // Case 1: Already below threshold before _waitForBufferDrain is called
  const dcAlreadyLow = new MockDataChannel();
  dcAlreadyLow.bufferedAmountLowThreshold = WEBRTC.BUFFER_LOW_THRESHOLD;
  dcAlreadyLow.bufferedAmount = WEBRTC.BUFFER_LOW_THRESHOLD;

  await manager._waitForBufferDrain(dcAlreadyLow, fileId);
  assert.equal(dcAlreadyLow.totalListenerCount(), 0);

  // Case 2: Drops below threshold during addEventListener without dispatching bufferedamountlow
  const dcRace = new MockDataChannel({
    onAddEventListener: (type, _fn, channel) => {
      if (type === 'bufferedamountlow') {
        channel.bufferedAmount = 0; // Drains silently before event could fire
      }
    },
  });
  dcRace.bufferedAmountLowThreshold = WEBRTC.BUFFER_LOW_THRESHOLD;
  dcRace.bufferedAmount = WEBRTC.BUFFER_HIGH_WATERMARK + 1024;

  const raceResult = await Promise.race([
    manager._waitForBufferDrain(dcRace, fileId).then(() => 'RESOLVED'),
    new Promise((r) => setTimeout(() => r('HUNG'), 200)),
  ]);
  assert.equal(
    raceResult,
    'RESOLVED',
    'Post-registration re-check must prevent lost-wakeup hang',
  );
  assert.equal(
    dcRace.totalListenerCount(),
    0,
    'Cleanup must remove all listeners after immediate resolve',
  );
});

test('benchmark: P2P throughput stays fast under simulated 1,000ms background-tab timer clamping', async () => {
  const peerId = 'peer-bench';
  await setupPeerKey(peerId);
  const { manager } = createManager();

  let drainScheduled = false;
  let drainEvents = 0;
  const dc = new MockDataChannel({
    onSend: (_data, _bytes, channel) => {
      if (
        channel.bufferedAmount > WEBRTC.BUFFER_HIGH_WATERMARK &&
        !drainScheduled
      ) {
        drainScheduled = true;
        queueMicrotask(() => {
          drainScheduled = false;
          drainEvents++;
          channel.drainTo(0);
        });
      }
    },
  });
  manager.setupDataChannel(peerId, dc);

  // Simulate background browser tab clamping setTimeout to >= 1,000ms
  const origSetTimeout = globalThis.setTimeout;
  let clampedTimeoutCalls = 0;
  globalThis.setTimeout = (fn, delay = 0, ...args) => {
    clampedTimeoutCalls++;
    return origSetTimeout(fn, Math.max(delay, 1000), ...args);
  };

  const fileSize = 6 * 1024 * 1024; // 6 MB -> would take >= 5,000ms under 1,000ms polling clamp
  const file = makeMockFile(fileSize, 'benchmark-6mb.bin');
  const startMs = performance.now();

  try {
    await manager._sendFileDataViaP2P(peerId, file, 'file-bench', dc);
  } finally {
    globalThis.setTimeout = origSetTimeout;
    cryptoManager.removePeer(peerId);
  }

  const elapsedMs = performance.now() - startMs;
  const throughputMBps = fileSize / (1024 * 1024) / (elapsedMs / 1000);

  assert.equal(
    clampedTimeoutCalls,
    0,
    'Event-driven backpressure must not call setTimeout',
  );
  assert.ok(
    drainEvents >= 5,
    `Expected multiple backpressure drains for 6 MB file, got ${drainEvents}`,
  );
  assert.ok(
    elapsedMs < 1000,
    `Expected 6 MB transfer under 1,000ms timer clamping to finish well under 1s, took ${elapsedMs.toFixed(1)}ms (${throughputMBps.toFixed(1)} MB/s)`,
  );
  assert.ok(
    throughputMBps > 6,
    `Expected throughput well above 1 MB/s background polling ceiling, got ${throughputMBps.toFixed(1)} MB/s`,
  );
  assert.equal(dc.totalListenerCount(), 0);
});
