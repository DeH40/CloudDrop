/**
 * CloudDrop - Relay file transfer regression tests
 *
 * Covers:
 * - Immediate file-end + file-end-ack completion for 1..4 chunk transfers (< 500ms, no 10.5s stall)
 * - 5-chunk transfer without the previous 500ms fixed post-ACK delay
 * - Wire compatibility with an unmodified receiver that flushes trailing ACKs only on file-end
 * - Multi-file sequential batch relay transfers via sendFiles
 * - Mid-transfer sliding-window timeout retransmission via _getOldestPendingChunk (no data.base64 TypeError)
 * - Dropped tail chunk recovery via retransmit-request
 * - Immediate event-driven wake & FILE_CANCELLED rejection on cancelTransfer / handleFileCancel
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

import { WebRTCManager } from '../public/js/webrtc.js';
import { cryptoManager } from '../public/js/crypto.js';
import { WEBRTC, RELAY, ERROR_CODES } from '../public/js/config.js';

await cryptoManager.generateKeyPair();
const sharedPubKey = await cryptoManager.exportPublicKey();

let peerCounter = 0;

function makeTestFile(name, chunkCount, tailOffset = 100) {
  const size = Math.max(1, chunkCount * WEBRTC.CHUNK_SIZE - tailOffset);
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i++) {
    bytes[i] = (i * 31 + chunkCount) & 0xff;
  }
  return {
    name,
    size,
    type: 'application/octet-stream',
    bytes,
    slice(start, end) {
      const sub = bytes.subarray(start, Math.min(end, bytes.length));
      return {
        async arrayBuffer() {
          return sub.buffer.slice(
            sub.byteOffset,
            sub.byteOffset + sub.byteLength,
          );
        },
      };
    },
  };
}

/**
 * Create a paired sender & receiver WebRTCManager harness with per-peer
 * serialized relay-data delivery (matching enqueuePeerMessage in public/js/app.js).
 */
async function createRelayPair(options = {}) {
  const id = ++peerCounter;
  const senderId = `sender-${id}`;
  const receiverId = `receiver-${id}`;

  await cryptoManager.importPeerPublicKey(senderId, sharedPubKey);
  await cryptoManager.importPeerPublicKey(receiverId, sharedPubKey);

  let sender;
  let receiver;
  let rxQueue = Promise.resolve();
  let txQueue = Promise.resolve();

  const senderMessages = [];
  const receiverMessages = [];
  const receivedFiles = [];

  const deliverToReceiver = (msg) => {
    senderMessages.push(msg);
    if (options.onSenderSend && options.onSenderSend(msg) === false) {
      return;
    }
    if (msg.type === 'relay-data') {
      rxQueue = rxQueue.then(() =>
        receiver.handleRelayData(senderId, msg.data),
      );
    } else if (msg.type === 'file-request') {
      if (
        options.autoAcceptBatch &&
        msg.data.batchId &&
        Array.isArray(msg.data.files)
      ) {
        for (const meta of msg.data.files) {
          receiver.authorizeIncomingTransfer(senderId, meta.fileId, meta);
        }
        txQueue = txQueue.then(() =>
          sender.handleFileResponse(receiverId, {
            fileId: msg.data.batchId,
            accepted: true,
          }),
        );
      }
    } else if (msg.type === 'file-cancel') {
      rxQueue = rxQueue.then(() =>
        receiver.handleFileCancel(senderId, msg.data),
      );
    }
  };

  const deliverToSender = (msg) => {
    receiverMessages.push(msg);
    if (options.onReceiverSend && options.onReceiverSend(msg) === false) {
      return;
    }
    if (msg.type === 'relay-data') {
      txQueue = txQueue.then(() =>
        sender.handleRelayData(receiverId, msg.data),
      );
    } else if (msg.type === 'file-cancel') {
      txQueue = txQueue.then(() =>
        sender.handleFileCancel(receiverId, msg.data),
      );
    }
  };

  sender = new WebRTCManager({ send: deliverToReceiver });
  receiver = new WebRTCManager({ send: deliverToSender });
  sender.relayMode.set(receiverId, true);
  receiver.relayMode.set(senderId, true);

  receiver.onFileReceived = (_peerId, name, blob) => {
    receivedFiles.push({ name, blob });
  };

  const cleanup = () => {
    sender.destroy();
    receiver.destroy();
    cryptoManager.removePeer(senderId);
    cryptoManager.removePeer(receiverId);
  };

  return {
    sender,
    receiver,
    senderId,
    receiverId,
    senderMessages,
    receiverMessages,
    receivedFiles,
    cleanup,
  };
}

test('1, 2, 3, and 4 chunk relay transfers complete under 500ms without 10.5s stall', async () => {
  for (const chunkCount of [1, 2, 3, 4]) {
    const pair = await createRelayPair();
    try {
      const file = makeTestFile(`small-${chunkCount}.bin`, chunkCount);
      const fileId = `file-${chunkCount}-${peerCounter}`;
      pair.receiver.authorizeIncomingTransfer(pair.senderId, fileId, {
        name: file.name,
        size: file.size,
        mimeType: file.type,
        totalChunks: chunkCount,
      });

      const t0 = performance.now();
      await pair.sender._sendFileDataViaRelay(pair.receiverId, file, fileId);
      const elapsedMs = performance.now() - t0;

      assert.ok(
        elapsedMs < 500,
        `${chunkCount}-chunk relay transfer took ${Math.round(elapsedMs)}ms (expected < 500ms)`,
      );
      assert.equal(pair.receivedFiles.length, 1);
      const delivered = new Uint8Array(
        await pair.receivedFiles[0].blob.arrayBuffer(),
      );
      assert.deepEqual(delivered, file.bytes);

      const fileEndAckSent = pair.receiverMessages.some(
        (m) =>
          m.type === 'relay-data' &&
          m.data.type === 'file-end-ack' &&
          m.data.fileId === fileId &&
          m.data.ok === true,
      );
      assert.equal(
        fileEndAckSent,
        true,
        'receiver must complete with file-end-ack',
      );
    } finally {
      pair.cleanup();
    }
  }
});

test('5-chunk relay transfer avoids previous 500ms fixed delay and completes right after file-end-ack', async () => {
  const pair = await createRelayPair();
  try {
    const file = makeTestFile('five-chunks.bin', 5);
    const fileId = `file-5-${peerCounter}`;
    pair.receiver.authorizeIncomingTransfer(pair.senderId, fileId, {
      name: file.name,
      size: file.size,
      mimeType: file.type,
      totalChunks: 5,
    });

    const t0 = performance.now();
    await pair.sender._sendFileDataViaRelay(pair.receiverId, file, fileId);
    const elapsedMs = performance.now() - t0;

    // 5 chunks * 40ms CHUNK_INTERVAL = ~200ms; previously took >700ms with the 500ms sleep
    assert.ok(
      elapsedMs < 500,
      `5-chunk relay transfer took ${Math.round(elapsedMs)}ms (expected < 500ms)`,
    );
    assert.equal(pair.receivedFiles.length, 1);
    const delivered = new Uint8Array(
      await pair.receivedFiles[0].blob.arrayBuffer(),
    );
    assert.deepEqual(delivered, file.bytes);
  } finally {
    pair.cleanup();
  }
});

test('new sender finishes immediately when paired with unmodified receiver that flushes trailing ACKs only on file-end', async () => {
  const id = ++peerCounter;
  const receiverId = `legacy-receiver-${id}`;
  await cryptoManager.importPeerPublicKey(receiverId, sharedPubKey);

  let sender;
  const pendingAcks = [];
  const receivedChunks = new Set();
  let flushedOnFileEnd = false;

  const legacyReceiverSignaling = {
    send(msg) {
      if (msg.type !== 'relay-data') return;
      const payload = msg.data;
      if (payload.type === 'chunk') {
        receivedChunks.add(payload.index);
        pendingAcks.push(payload.index);
        if (pendingAcks.length >= RELAY.ACK_BATCH_SIZE) {
          const batch = pendingAcks.splice(0, pendingAcks.length);
          queueMicrotask(() =>
            sender.handleRelayData(receiverId, {
              type: 'ack',
              fileId: payload.fileId,
              acks: batch,
            }),
          );
        }
      } else if (payload.type === 'file-end') {
        if (pendingAcks.length > 0) {
          flushedOnFileEnd = true;
          const batch = pendingAcks.splice(0, pendingAcks.length);
          queueMicrotask(() =>
            sender.handleRelayData(receiverId, {
              type: 'ack',
              fileId: payload.fileId,
              acks: batch,
            }),
          );
        }
        queueMicrotask(() =>
          sender.handleRelayData(receiverId, {
            type: 'file-end-ack',
            fileId: payload.fileId,
            ok: true,
          }),
        );
      }
    },
  };

  sender = new WebRTCManager(legacyReceiverSignaling);
  sender.relayMode.set(receiverId, true);

  try {
    const file = makeTestFile('legacy-3chunks.bin', 3);
    const fileId = `legacy-file-${id}`;

    const t0 = performance.now();
    await sender._sendFileDataViaRelay(receiverId, file, fileId);
    const elapsedMs = performance.now() - t0;

    assert.ok(
      elapsedMs < 500,
      `transfer with unmodified receiver took ${Math.round(elapsedMs)}ms`,
    );
    assert.equal(receivedChunks.size, 3);
    assert.equal(
      flushedOnFileEnd,
      true,
      'unmodified receiver should flush trailing ACKs only on file-end',
    );
  } finally {
    sender.destroy();
    cryptoManager.removePeer(receiverId);
  }
});

test('multi-file relay batch via sendFiles completes sequentially without per-file 10.5s stalls', async () => {
  const pair = await createRelayPair({ autoAcceptBatch: true });
  try {
    const files = [
      makeTestFile('batch-1.bin', 1),
      makeTestFile('batch-2.bin', 2),
      makeTestFile('batch-3.bin', 3),
      makeTestFile('batch-4.bin', 4),
    ];

    const t0 = performance.now();
    await pair.sender.sendFiles(pair.receiverId, files);
    const elapsedMs = performance.now() - t0;

    // 1+2+3+4 = 10 chunks * 40ms = ~400ms; previously 4 * 10.5s = ~42s
    assert.ok(
      elapsedMs < 1500,
      `4-file relay batch took ${Math.round(elapsedMs)}ms (expected < 1500ms)`,
    );
    assert.equal(pair.receivedFiles.length, files.length);
    for (let i = 0; i < files.length; i++) {
      assert.equal(pair.receivedFiles[i].name, files[i].name);
      const delivered = new Uint8Array(
        await pair.receivedFiles[i].blob.arrayBuffer(),
      );
      assert.deepEqual(delivered, files[i].bytes);
    }
  } finally {
    pair.cleanup();
  }
});

test('mid-transfer dropped chunk triggers _getOldestPendingChunk retransmission without TypeError and recovers', async () => {
  const origAckTimeout = RELAY.ACK_TIMEOUT;
  const origChunkInterval = RELAY.CHUNK_INTERVAL;
  RELAY.ACK_TIMEOUT = 120;
  RELAY.CHUNK_INTERVAL = 5;

  let suppressedFirstWindow = true;
  let retransmitCount = 0;

  const pair = await createRelayPair({
    onSenderSend(msg) {
      if (msg.type === 'relay-data' && msg.data.type === 'chunk') {
        if (msg.data.retry) {
          retransmitCount++;
          assert.equal(
            typeof msg.data.data,
            'string',
            'retransmitted chunk must carry base64 string',
          );
          assert.ok(
            msg.data.data.length > 0,
            'retransmitted chunk base64 must be non-empty',
          );
          // Allow retransmitted chunks and subsequent ACKs through
          suppressedFirstWindow = false;
          return true;
        }
        // Drop chunk 0 on initial transmission and suppress ACKs while window fills
        if (suppressedFirstWindow && msg.data.index === 0) {
          return false;
        }
      }
      return true;
    },
    onReceiverSend(msg) {
      // Hold back ACKs until the sender has hit ACK_TIMEOUT and retransmitted
      if (
        suppressedFirstWindow &&
        msg.type === 'relay-data' &&
        msg.data.type === 'ack'
      ) {
        return false;
      }
      return true;
    },
  });

  try {
    const chunkCount = RELAY.WINDOW_SIZE + 2; // 12 chunks -> fills window at chunk 10
    const file = makeTestFile('retransmit-mid.bin', chunkCount);
    const fileId = `retransmit-mid-${peerCounter}`;
    pair.receiver.authorizeIncomingTransfer(pair.senderId, fileId, {
      name: file.name,
      size: file.size,
      mimeType: file.type,
      totalChunks: chunkCount,
    });

    await pair.sender._sendFileDataViaRelay(pair.receiverId, file, fileId);

    assert.ok(
      retransmitCount >= 1,
      'sender must retransmit timed-out oldest pending chunk',
    );
    assert.equal(pair.receivedFiles.length, 1);
    const delivered = new Uint8Array(
      await pair.receivedFiles[0].blob.arrayBuffer(),
    );
    assert.deepEqual(delivered, file.bytes);
  } finally {
    RELAY.ACK_TIMEOUT = origAckTimeout;
    RELAY.CHUNK_INTERVAL = origChunkInterval;
    pair.cleanup();
  }
});

test('dropped tail chunk recovers via receiver retransmit-request before file-end-ack', async () => {
  let droppedTailOnce = false;
  let sawRetransmitRequest = false;

  const pair = await createRelayPair({
    onSenderSend(msg) {
      if (
        msg.type === 'relay-data' &&
        msg.data.type === 'chunk' &&
        msg.data.index === 3 &&
        !msg.data.retry &&
        !droppedTailOnce
      ) {
        droppedTailOnce = true;
        return false; // Drop final chunk on first send
      }
      return true;
    },
    onReceiverSend(msg) {
      if (msg.type === 'relay-data' && msg.data.type === 'retransmit-request') {
        sawRetransmitRequest = true;
        assert.deepEqual(msg.data.missing, [3]);
      }
      return true;
    },
  });

  try {
    const file = makeTestFile('tail-drop.bin', 4);
    const fileId = `tail-drop-${peerCounter}`;
    pair.receiver.authorizeIncomingTransfer(pair.senderId, fileId, {
      name: file.name,
      size: file.size,
      mimeType: file.type,
      totalChunks: 4,
    });

    await pair.sender._sendFileDataViaRelay(pair.receiverId, file, fileId);

    assert.equal(droppedTailOnce, true);
    assert.equal(
      sawRetransmitRequest,
      true,
      'receiver must request missing tail chunk on file-end',
    );
    assert.equal(pair.receivedFiles.length, 1);
    const delivered = new Uint8Array(
      await pair.receivedFiles[0].blob.arrayBuffer(),
    );
    assert.deepEqual(delivered, file.bytes);
  } finally {
    pair.cleanup();
  }
});

test('cancelling a relay transfer while sliding window is full wakes waiter immediately with FILE_CANCELLED', async () => {
  const origChunkInterval = RELAY.CHUNK_INTERVAL;
  RELAY.CHUNK_INTERVAL = 2;

  try {
    for (const cancelMode of ['cancelTransfer', 'handleFileCancel']) {
      let chunksSent = 0;
      let windowFilledResolve;
      const windowFilled = new Promise((r) => {
        windowFilledResolve = r;
      });

      const pair = await createRelayPair({
        onSenderSend(msg) {
          if (msg.type === 'relay-data' && msg.data.type === 'chunk') {
            chunksSent++;
            if (chunksSent === RELAY.WINDOW_SIZE) {
              // Give the sender loop one tick to enter _waitForRelayWindow
              setTimeout(windowFilledResolve, 15);
            }
          }
          return true;
        },
        onReceiverSend(msg) {
          // Drop all ACKs so sliding window fills and sender blocks on waiter
          if (msg.type === 'relay-data' && msg.data.type === 'ack') {
            return false;
          }
          return true;
        },
      });

      try {
        const chunkCount = RELAY.WINDOW_SIZE + 2;
        const file = makeTestFile(`cancel-${cancelMode}.bin`, chunkCount);
        const fileId = `cancel-${cancelMode}-${peerCounter}`;
        pair.receiver.authorizeIncomingTransfer(pair.senderId, fileId, {
          name: file.name,
          size: file.size,
          mimeType: file.type,
          totalChunks: chunkCount,
        });

        const sendPromise = pair.sender._sendFileDataViaRelay(
          pair.receiverId,
          file,
          fileId,
        );
        await windowFilled;

        const transfer = pair.sender.activeTransfers.get(fileId);
        assert.equal(
          typeof transfer?.wakeWaiter,
          'function',
          'sender must be blocked in event-driven waiter',
        );

        const tCancel = performance.now();
        if (cancelMode === 'cancelTransfer') {
          pair.sender.cancelTransfer(fileId, pair.receiverId);
        } else {
          pair.sender.handleFileCancel(pair.receiverId, {
            fileId,
            reason: 'user',
          });
        }

        await assert.rejects(sendPromise, {
          message: ERROR_CODES.FILE_CANCELLED,
        });
        const wakeElapsedMs = performance.now() - tCancel;
        assert.ok(
          wakeElapsedMs < 100,
          `${cancelMode} took ${Math.round(wakeElapsedMs)}ms to wake waiter (expected < 100ms)`,
        );
      } finally {
        pair.cleanup();
      }
    }
  } finally {
    RELAY.CHUNK_INTERVAL = origChunkInterval;
  }
});
