/**
 * CloudDrop - Batch transfer progress, cancellation, and download UI tests
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { WebRTCManager } from '../public/js/webrtc.js';
import { ERROR_CODES } from '../public/js/config.js';
import { cryptoManager } from '../public/js/crypto.js';

function createMockManager() {
  const sentSignaling = [];
  const sentChannel = [];
  const mgr = new WebRTCManager({ send: (m) => sentSignaling.push(m) });
  // Stub P2P data channel
  const dc = {
    readyState: 'open',
    bufferedAmount: 0,
    send: (payload) => sentChannel.push(payload),
    close: () => {}
  };
  mgr.dataChannels.set('peerB', dc);
  mgr.relayMode.set('peerB', false);
  mgr.ensureConnection = async () => {};
  return { mgr, sentSignaling, sentChannel, dc };
}

test('sendFiles emits batch metadata and continuous monotonic overall progress across 3 files', async () => {
  const { mgr, sentSignaling } = createMockManager();

  // Stub encryption & chunking to avoid needing real WebCrypto ECDH keypair in unit test
  const origEncrypt = cryptoManager.encryptChunk.bind(cryptoManager);
  cryptoManager.encryptChunk = async (_peerId, buf) => buf;

  const progressEvents = [];
  mgr.onProgress = (p) => progressEvents.push(p);

  const files = [
    new File([new Uint8Array(1000)], 'one.txt', { type: 'text/plain' }),
    new File([new Uint8Array(2000)], 'two.txt', { type: 'text/plain' }),
    new File([new Uint8Array(1000)], 'three.txt', { type: 'text/plain' })
  ];

  // Auto-accept batch request and auto-ack file-end
  const origSend = mgr.signaling.send;
  mgr.signaling.send = (msg) => {
    origSend(msg);
    if (msg.type === 'file-request' && msg.data.batchId) {
      queueMicrotask(() => {
        mgr.handleFileResponse('peerB', { fileId: msg.data.batchId, accepted: true });
      });
    }
  };
  const dc = mgr.dataChannels.get('peerB');
  const origDcSend = dc.send;
  dc.send = (payload) => {
    origDcSend(payload);
    if (typeof payload === 'string') {
      const parsed = JSON.parse(payload);
      if (parsed.type === 'file-end') {
        queueMicrotask(() => mgr._resolveFileEndAck(parsed.fileId, true));
      }
    }
  };

  try {
    await mgr.sendFiles('peerB', files);

    const reqMsg = sentSignaling.find((m) => m.type === 'file-request');
    assert.ok(reqMsg, 'Should send batch file-request');
    assert.equal(reqMsg.data.totalFiles, 3);
    assert.equal(reqMsg.data.totalBytes, 4000);
    assert.ok(reqMsg.data.batchId, 'Batch request must include batchId');
    assert.equal(reqMsg.data.files.length, 3);

    assert.ok(progressEvents.length >= 3, 'Should emit progress events across all files');
    let prevPercent = -1;
    for (const ev of progressEvents) {
      assert.ok(ev.batch, 'Progress event should include batch metadata');
      assert.equal(ev.batch.totalFiles, 3);
      assert.equal(ev.batch.totalBytes, 4000);
      assert.ok(ev.batch.percent >= prevPercent, `Overall percent must be monotonic (${ev.batch.percent} >= ${prevPercent})`);
      prevPercent = ev.batch.percent;
    }
    assert.equal(Math.round(progressEvents[progressEvents.length - 1].batch.percent), 100);
    assert.equal(mgr.activeBatches.size, 0, 'Active batch should be cleaned up after completion');
  } finally {
    cryptoManager.encryptChunk = origEncrypt;
    mgr.destroy();
  }
});

test('receiver batch progress stays continuous and triggers onBatchReceived once after all 3 files', async () => {
  const { mgr } = createMockManager();

  const origDecrypt = cryptoManager.decryptChunk.bind(cryptoManager);
  cryptoManager.decryptChunk = async (_peerId, buf) => buf;

  const progressEvents = [];
  const fileReceivedEvents = [];
  const batchReceivedEvents = [];

  mgr.onProgress = (p) => progressEvents.push(p);
  mgr.onFileReceived = (peerId, name, blob, batchMeta) => {
    fileReceivedEvents.push({ peerId, name, size: blob.size, batchMeta });
  };
  mgr.onBatchReceived = (peerId, payload) => {
    batchReceivedEvents.push({ peerId, payload });
  };

  const batchId = 'batch-recv-1';
  const metas = [
    { fileId: 'f1', name: 'a.txt', size: 5, mimeType: 'text/plain', totalChunks: 1 },
    { fileId: 'f2', name: 'b.txt', size: 10, mimeType: 'text/plain', totalChunks: 1 },
    { fileId: 'f3', name: 'c.txt', size: 5, mimeType: 'text/plain', totalChunks: 1 }
  ];

  mgr.registerIncomingBatch('peerB', batchId, metas, 20);

  try {
    for (const meta of metas) {
      await mgr.handleMessage('peerB', JSON.stringify({
        type: 'file-start',
        fileId: meta.fileId,
        name: meta.name,
        size: meta.size,
        mimeType: meta.mimeType,
        totalChunks: meta.totalChunks
      }));
      await mgr.handleMessage('peerB', new Uint8Array(meta.size).buffer);
      await mgr.handleMessage('peerB', JSON.stringify({
        type: 'file-end',
        fileId: meta.fileId
      }));
    }

    assert.equal(fileReceivedEvents.length, 3);
    assert.equal(fileReceivedEvents[0].batchMeta.completedFiles, 1);
    assert.equal(fileReceivedEvents[1].batchMeta.completedFiles, 2);
    assert.equal(fileReceivedEvents[2].batchMeta.completedFiles, 3);

    assert.equal(batchReceivedEvents.length, 1, 'onBatchReceived must fire exactly once');
    assert.equal(batchReceivedEvents[0].payload.batchId, batchId);
    assert.equal(batchReceivedEvents[0].payload.files.length, 3);
    assert.equal(batchReceivedEvents[0].payload.totalBytes, 20);

    // Check monotonic overall progress across the 3 files
    const percents = progressEvents.map((p) => p.batch.percent);
    assert.ok(percents[0] === 25, `Expected 25% after 5/20 bytes, got ${percents[0]}`);
    assert.ok(percents[percents.length - 1] === 100, 'Expected 100% at batch completion');
    assert.equal(mgr.activeBatches.size, 0);
  } finally {
    cryptoManager.decryptChunk = origDecrypt;
    mgr.destroy();
  }
});

test('cancelBatch stops active file, clears remaining authorizedIncoming files, and sends file-cancel with batchId', () => {
  const { mgr, sentSignaling, sentChannel } = createMockManager();

  const batchId = 'batch-cancel-1';
  const metas = [
    { fileId: 'f1', name: 'a.txt', size: 100, mimeType: 'text/plain', totalChunks: 1 },
    { fileId: 'f2', name: 'b.txt', size: 100, mimeType: 'text/plain', totalChunks: 1 },
    { fileId: 'f3', name: 'c.txt', size: 100, mimeType: 'text/plain', totalChunks: 1 }
  ];

  mgr.registerIncomingBatch('peerB', batchId, metas, 300);
  mgr.activeTransfers.set('f1', { peerId: 'peerB', direction: 'receive', cancelled: false, batchId });

  mgr.cancelBatch(batchId, 'peerB', 'user');

  assert.equal(mgr.activeBatches.size, 0, 'Batch should be removed from activeBatches');
  assert.equal(mgr.activeTransfers.get('f1').cancelled, true, 'Active file transfer must be marked cancelled');
  assert.equal(mgr.authorizedIncoming.has('f1'), false);
  assert.equal(mgr.authorizedIncoming.has('f2'), false, 'Queued file f2 authorization must be revoked');
  assert.equal(mgr.authorizedIncoming.has('f3'), false, 'Queued file f3 authorization must be revoked');

  const sigCancel = sentSignaling.find((m) => m.type === 'file-cancel');
  assert.ok(sigCancel, 'Should send file-cancel via signaling');
  assert.equal(sigCancel.data.batchId, batchId);
  assert.equal(sigCancel.data.fileId, 'f1');

  const dcCancel = sentChannel.map((s) => JSON.parse(s)).find((m) => m.type === 'file-cancel');
  assert.ok(dcCancel, 'Should also send file-cancel via open data channel');
  assert.equal(dcCancel.batchId, batchId);

  mgr.destroy();
});

test('sendFiles aborts remaining queued files when cancelled mid-batch', async () => {
  const { mgr } = createMockManager();

  const origEncrypt = cryptoManager.encryptChunk.bind(cryptoManager);
  cryptoManager.encryptChunk = async (_peerId, buf) => buf;

  const startedFiles = [];
  mgr.onTransferStart = ({ fileName }) => startedFiles.push(fileName);

  const files = [
    new File([new Uint8Array(100)], 'first.txt'),
    new File([new Uint8Array(100)], 'second.txt'),
    new File([new Uint8Array(100)], 'third.txt')
  ];

  let capturedBatchId = null;
  const origSend = mgr.signaling.send;
  mgr.signaling.send = (msg) => {
    origSend(msg);
    if (msg.type === 'file-request' && msg.data.batchId) {
      capturedBatchId = msg.data.batchId;
      queueMicrotask(() => {
        mgr.handleFileResponse('peerB', { fileId: msg.data.batchId, accepted: true });
      });
    }
  };

  const dc = mgr.dataChannels.get('peerB');
  const origDcSend = dc.send;
  dc.send = (payload) => {
    origDcSend(payload);
    if (typeof payload === 'string') {
      const parsed = JSON.parse(payload);
      if (parsed.type === 'file-end') {
        // Cancel the entire batch right when the first file finishes
        queueMicrotask(() => {
          mgr.handleFileCancel('peerB', { fileId: parsed.fileId, batchId: capturedBatchId, reason: 'user' });
        });
      }
    }
  };

  try {
    await assert.rejects(
      () => mgr.sendFiles('peerB', files),
      (err) => err.message === ERROR_CODES.FILE_CANCELLED
    );
    assert.deepEqual(startedFiles, ['first.txt'], 'Remaining queued files must not start after cancellation');
    assert.equal(mgr.activeBatches.size, 0);
  } finally {
    cryptoManager.encryptChunk = origEncrypt;
    mgr.destroy();
  }
});
