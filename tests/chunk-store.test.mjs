/**
 * CloudDrop - Batched IndexedDB chunkStore & small-file bypass test suite
 *
 * Verifies:
 * - Config constants for IDB threshold and batch limits
 * - Small file bypass (<= TRANSFER.IDB_THRESHOLD) executes 0 IDB transactions in P2P and relay
 * - Large file (> TRANSFER.IDB_THRESHOLD) batches writes into relaxed-durability transactions
 *   (100 MB = 1,626 x 63 KB chunks -> <= 55 readwrite transactions)
 * - Automatic fallback to 2-arg db.transaction when options arg is unsupported
 * - Explicit flush and getAllChunks flush for partial final batches
 * - Cancellation / failure mid-batch cleanup leaves 0 records in IndexedDB
 * - Relay out-of-order & retransmitted chunks assemble in exact index order
 * - IndexedDB unavailable fallback to in-memory storage for both small and large files
 * - Before-and-after ingest throughput benchmark with identical assembled bytes
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

// ---- Lightweight in-memory IndexedDB mock ----
function createMockIndexedDB() {
  const storeData = new Map(); // key -> value
  const stats = {
    openCalls: 0,
    readwriteTxCount: 0,
    readonlyTxCount: 0,
    putOps: 0,
    deleteOps: 0,
    clearOps: 0,
    txOptionsHistory: [],
    fallbackUsed: false,
  };

  let rejectOptionsArg = false;
  let commitDelayMs = 0;
  let failOpen = false;
  let failNextWrite = false;

  function scheduleComplete(fn) {
    if (commitDelayMs > 0) {
      setTimeout(fn, commitDelayMs);
    } else {
      queueMicrotask(fn);
    }
  }

  function matchesRange(key, range) {
    if (!range) return true;
    return key >= range.lower && key <= range.upper;
  }

  const db = {
    objectStoreNames: {
      contains: () => true,
    },
    createObjectStore: () => {},
    transaction(storeName, mode, options) {
      if (arguments.length >= 3 && rejectOptionsArg) {
        stats.fallbackUsed = true;
        throw new TypeError('Options argument not supported');
      }
      if (mode === 'readwrite') {
        stats.readwriteTxCount++;
      } else {
        stats.readonlyTxCount++;
      }
      stats.txOptionsHistory.push({ mode, options });

      const pendingOps = [];
      let committed = false;
      const tx = {
        error: null,
        oncomplete: null,
        onerror: null,
        onabort: null,
        objectStore() {
          return {
            put(value, key) {
              stats.putOps++;
              pendingOps.push({ type: 'put', key, value });
            },
            getAll(range) {
              const req = { result: null, error: null, onsuccess: null, onerror: null };
              scheduleComplete(() => {
                const keys = Array.from(storeData.keys())
                  .filter((k) => matchesRange(k, range))
                  .sort();
                req.result = keys.map((k) => storeData.get(k));
                if (req.onsuccess) req.onsuccess();
                if (tx.oncomplete) tx.oncomplete();
              });
              return req;
            },
            delete(range) {
              stats.deleteOps++;
              pendingOps.push({ type: 'delete', range });
            },
            clear() {
              stats.clearOps++;
              pendingOps.push({ type: 'clear' });
            },
          };
        },
      };

      if (mode === 'readwrite') {
        const shouldFail = failNextWrite;
        if (shouldFail) failNextWrite = false;
        scheduleComplete(() => {
          if (committed) return;
          committed = true;
          if (shouldFail) {
            tx.error = new Error('Simulated IDB write failure');
            if (tx.onerror) tx.onerror();
            return;
          }
          for (const op of pendingOps) {
            if (op.type === 'put') {
              storeData.set(op.key, op.value);
            } else if (op.type === 'delete') {
              for (const k of Array.from(storeData.keys())) {
                if (matchesRange(k, op.range)) storeData.delete(k);
              }
            } else if (op.type === 'clear') {
              storeData.clear();
            }
          }
          if (tx.oncomplete) tx.oncomplete();
        });
      }

      return tx;
    },
  };

  const idb = {
    open() {
      stats.openCalls++;
      const req = { result: db, error: null, onupgradeneeded: null, onsuccess: null, onerror: null };
      queueMicrotask(() => {
        if (failOpen) {
          req.error = new Error('Simulated IndexedDB unavailable');
          if (req.onerror) req.onerror();
          return;
        }
        if (req.onupgradeneeded) req.onupgradeneeded();
        if (req.onsuccess) req.onsuccess();
      });
      return req;
    },
  };

  return {
    idb,
    db,
    storeData,
    stats,
    resetStats() {
      stats.openCalls = 0;
      stats.readwriteTxCount = 0;
      stats.readonlyTxCount = 0;
      stats.putOps = 0;
      stats.deleteOps = 0;
      stats.clearOps = 0;
      stats.txOptionsHistory = [];
      stats.fallbackUsed = false;
    },
    clearAll() {
      storeData.clear();
      this.resetStats();
    },
    setRejectOptionsArg(val) { rejectOptionsArg = val; },
    setCommitDelayMs(val) { commitDelayMs = val; },
    setFailOpen(val) { failOpen = val; },
    setFailNextWrite(val) { failNextWrite = val; },
    keysForFile(fileId) {
      return Array.from(storeData.keys()).filter((k) => k.startsWith(`${fileId}:`));
    },
  };
}

globalThis.IDBKeyRange = {
  bound: (lower, upper) => ({ lower, upper }),
};

const mockIdb = createMockIndexedDB();
globalThis.indexedDB = mockIdb.idb;

const { TRANSFER, WEBRTC } = await import('../public/js/config.js');
const { chunkStore } = await import('../public/js/chunkStore.js');
const { cryptoManager } = await import('../public/js/crypto.js');
const { WebRTCManager } = await import('../public/js/webrtc.js');

// Helper: set up a symmetric peer key in cryptoManager for real encrypt/decrypt tests
async function setupCryptoPeer(peerId) {
  await cryptoManager.generateKeyPair();
  const kpPeer = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveKey', 'deriveBits']
  );
  const pubPeer = await crypto.subtle.exportKey('spki', kpPeer.publicKey);
  await cryptoManager.importPeerPublicKey(peerId, cryptoManager.arrayBufferToBase64(pubPeer));
}

// Helper: build a lightweight WebRTCManager test harness without touching network/fetch
function createTestManager() {
  const sentSignaling = [];
  const sentDc = [];
  const receivedFiles = [];
  const failedTransfers = [];
  const cancelledTransfers = [];

  const mgr = Object.create(WebRTCManager.prototype);
  mgr._destroyed = false;
  mgr.signaling = { send: (msg) => sentSignaling.push(msg) };
  mgr.incomingTransfers = new Map();
  mgr.activeTransfers = new Map();
  mgr.authorizedIncoming = new Map();
  mgr.pendingFileRequests = new Map();
  mgr.fileEndAckWaiters = new Map();
  mgr.relayMode = new Map();
  mgr.dataChannels = new Map([
    ['peer-1', { readyState: 'open', send: (m) => sentDc.push(JSON.parse(m)) }],
  ]);
  mgr.onFileRequest = null;
  mgr.onProgress = null;
  mgr.onFileReceived = (peerId, name, blob) => receivedFiles.push({ peerId, name, blob });
  mgr.onTransferFailed = (peerId, fileId, name, reason) =>
    failedTransfers.push({ peerId, fileId, name, reason });
  mgr.onTransferCancelled = (peerId, fileId, reason) =>
    cancelledTransfers.push({ peerId, fileId, reason });
  mgr._notifyConnectionState = () => {};

  return { mgr, sentSignaling, sentDc, receivedFiles, failedTransfers, cancelledTransfers };
}

function makeChunkBytes(index, length) {
  const buf = new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    buf[i] = (index * 31 + i) & 0xff;
  }
  return buf;
}

// =============================================================================
// 1. Config constants
// =============================================================================
test('TRANSFER IndexedDB staging config is bounded and valid', () => {
  assert.ok(TRANSFER.IDB_THRESHOLD >= 16 * 1024 * 1024);
  assert.ok(TRANSFER.IDB_THRESHOLD <= 32 * 1024 * 1024);
  assert.ok(TRANSFER.IDB_BATCH_CHUNKS >= 32 && TRANSFER.IDB_BATCH_CHUNKS <= 64);
  assert.ok(TRANSFER.IDB_BATCH_BYTES >= 2 * 1024 * 1024 && TRANSFER.IDB_BATCH_BYTES <= 4 * 1024 * 1024);
  const txFor100MB = Math.ceil(Math.ceil((100 * 1024 * 1024) / WEBRTC.CHUNK_SIZE) / TRANSFER.IDB_BATCH_CHUNKS);
  assert.ok(txFor100MB <= 55, `Expected <= 55 tx for 100 MB, got ${txFor100MB}`);
});

// =============================================================================
// 2. chunkStore batching & 100 MB transaction count reduction
// =============================================================================
test('chunkStore batches 100 MB (1,626 x 63 KB chunks) into <= 55 relaxed-durability transactions', async () => {
  mockIdb.clearAll();
  const fileId = 'large-100mb';
  const totalChunks = Math.ceil((100 * 1024 * 1024) / WEBRTC.CHUNK_SIZE); // 1626
  assert.equal(totalChunks, 1626);

  // Use a compact 63 KB chunk template with unique first 4 bytes per chunk
  const template = new Uint8Array(WEBRTC.CHUNK_SIZE);
  for (let i = 0; i < totalChunks; i++) {
    const chunk = new Uint8Array(template);
    chunk[0] = i & 0xff;
    chunk[1] = (i >> 8) & 0xff;
    await chunkStore.putChunk(fileId, i, chunk);
  }
  await chunkStore.flush(fileId);

  assert.ok(
    mockIdb.stats.readwriteTxCount <= 55,
    `Expected <= 55 readwrite transactions, got ${mockIdb.stats.readwriteTxCount}`
  );
  assert.equal(mockIdb.stats.readwriteTxCount, Math.ceil(totalChunks / TRANSFER.IDB_BATCH_CHUNKS));
  assert.equal(mockIdb.stats.putOps, totalChunks);

  // Every write transaction requested relaxed durability
  const writeOptions = mockIdb.stats.txOptionsHistory.filter((t) => t.mode === 'readwrite');
  for (const entry of writeOptions) {
    assert.deepEqual(entry.options, { durability: 'relaxed' });
  }

  // Reassembled chunks match exact order and content
  const stored = await chunkStore.getAllChunks(fileId);
  assert.equal(stored.length, totalChunks);
  for (let i = 0; i < totalChunks; i++) {
    assert.equal(stored[i][0], i & 0xff);
    assert.equal(stored[i][1], (i >> 8) & 0xff);
  }

  await chunkStore.deleteFile(fileId);
  assert.equal(mockIdb.keysForFile(fileId).length, 0);
});

// =============================================================================
// 3. Relaxed durability 2-argument fallback
// =============================================================================
test('chunkStore falls back to 2-argument db.transaction when options arg throws', async () => {
  mockIdb.clearAll();
  mockIdb.setRejectOptionsArg(true);
  try {
    const fileId = 'fallback-2arg';
    await chunkStore.putChunk(fileId, 0, makeChunkBytes(0, 128));
    await chunkStore.putChunk(fileId, 1, makeChunkBytes(1, 128));
    await chunkStore.flush(fileId);

    assert.equal(mockIdb.stats.fallbackUsed, true);
    assert.equal(mockIdb.stats.readwriteTxCount, 1);

    const stored = await chunkStore.getAllChunks(fileId);
    assert.equal(stored.length, 2);
    assert.deepEqual(stored[0], makeChunkBytes(0, 128));
    assert.deepEqual(stored[1], makeChunkBytes(1, 128));

    await chunkStore.deleteFile(fileId);
  } finally {
    mockIdb.setRejectOptionsArg(false);
  }
});

// =============================================================================
// 4. Explicit flush & automatic flush on getAllChunks
// =============================================================================
test('chunkStore buffers partial batch until flush() or getAllChunks()', async () => {
  mockIdb.clearAll();
  const fileId = 'partial-batch';

  for (let i = 0; i < 5; i++) {
    await chunkStore.putChunk(fileId, i, makeChunkBytes(i, 64));
  }
  // Below batch threshold -> zero write transactions yet
  assert.equal(mockIdb.stats.readwriteTxCount, 0);

  // getAllChunks automatically flushes pending chunks before reading
  const stored = await chunkStore.getAllChunks(fileId);
  assert.equal(mockIdb.stats.readwriteTxCount, 1);
  assert.equal(stored.length, 5);
  for (let i = 0; i < 5; i++) {
    assert.deepEqual(stored[i], makeChunkBytes(i, 64));
  }

  // Calling flush again when nothing is buffered is a no-op (no extra transaction)
  await chunkStore.flush(fileId);
  assert.equal(mockIdb.stats.readwriteTxCount, 1);

  await chunkStore.deleteFile(fileId);
});

// =============================================================================
// 5. Cancellation / deleteFile mid-batch leaves zero records
// =============================================================================
test('chunkStore.deleteFile discards uncommitted buffer and cleans up flushed batches without affecting other files', async () => {
  mockIdb.clearAll();
  const fileA = 'cancel-file-a';
  const fileB = 'keep-file-b';

  // Keep another file intact
  await chunkStore.putChunk(fileB, 0, makeChunkBytes(0, 64));
  await chunkStore.flush(fileB);

  // Write > 1 batch for fileA so some chunks are flushed and some are still buffered
  const count = TRANSFER.IDB_BATCH_CHUNKS + 7;
  for (let i = 0; i < count; i++) {
    await chunkStore.putChunk(fileA, i, makeChunkBytes(i, 64));
  }
  assert.equal(mockIdb.keysForFile(fileA).length, TRANSFER.IDB_BATCH_CHUNKS);

  // Delete fileA mid-batch
  await chunkStore.deleteFile(fileA);
  assert.equal(mockIdb.keysForFile(fileA).length, 0);

  // Subsequent flush/getAllChunks for fileA must return empty (buffered 7 chunks were discarded)
  const afterDelete = await chunkStore.getAllChunks(fileA);
  assert.equal(afterDelete.length, 0);
  assert.equal(mockIdb.keysForFile(fileA).length, 0);

  // fileB must remain untouched
  const kept = await chunkStore.getAllChunks(fileB);
  assert.equal(kept.length, 1);
  assert.deepEqual(kept[0], makeChunkBytes(0, 64));

  await chunkStore.deleteFile(fileB);
});

// =============================================================================
// 6. Small files (<= IDB_THRESHOLD) bypass IndexedDB completely in P2P and relay
// =============================================================================
test('P2P receive bypasses IndexedDB for files at or below TRANSFER.IDB_THRESHOLD', async () => {
  mockIdb.clearAll();
  await setupCryptoPeer('peer-1');
  const { mgr, sentDc, receivedFiles } = createTestManager();

  const fileId = 'small-p2p';
  const c0 = makeChunkBytes(0, WEBRTC.CHUNK_SIZE);
  const c1 = makeChunkBytes(1, 512);
  const totalSize = c0.byteLength + c1.byteLength;
  const totalChunks = Math.ceil(totalSize / WEBRTC.CHUNK_SIZE);
  assert.equal(totalChunks, 2);

  const meta = {
    type: 'file-start',
    fileId,
    name: 'small.bin',
    size: totalSize,
    mimeType: 'application/octet-stream',
    totalChunks,
  };
  mgr.authorizedIncoming.set(fileId, {
    peerId: 'peer-1',
    name: meta.name,
    size: meta.size,
    mimeType: meta.mimeType,
    totalChunks: meta.totalChunks,
  });

  await mgr.handleMessage('peer-1', JSON.stringify(meta));
  const transfer = mgr.incomingTransfers.get('peer-1');
  assert.equal(transfer.useIdb, false);

  const enc0 = await cryptoManager.encryptChunk('peer-1', c0, `${fileId}:0:${totalChunks}`);
  const enc1 = await cryptoManager.encryptChunk('peer-1', c1, `${fileId}:1:${totalChunks}`);
  await mgr.handleMessage('peer-1', enc0);
  await mgr.handleMessage('peer-1', enc1);
  await mgr.handleMessage('peer-1', JSON.stringify({ type: 'file-end', fileId }));

  // Zero IndexedDB transactions!
  assert.equal(mockIdb.stats.readwriteTxCount, 0);
  assert.equal(mockIdb.stats.readonlyTxCount, 0);

  // Exact file delivered and acked
  assert.equal(receivedFiles.length, 1);
  const assembled = new Uint8Array(await receivedFiles[0].blob.arrayBuffer());
  const expected = new Uint8Array(totalSize);
  expected.set(c0, 0);
  expected.set(c1, c0.byteLength);
  assert.deepEqual(assembled, expected);
  assert.deepEqual(sentDc, [{ type: 'file-end-ack', fileId, ok: true }]);

  // Boundary check: size === TRANSFER.IDB_THRESHOLD also stays in memory
  const boundaryTransfer = { size: TRANSFER.IDB_THRESHOLD };
  await mgr._initTransferStorage(boundaryTransfer, 'boundary-file', Math.ceil(TRANSFER.IDB_THRESHOLD / WEBRTC.CHUNK_SIZE));
  assert.equal(boundaryTransfer.useIdb, false);
  assert.ok(Array.isArray(boundaryTransfer.chunks));

  cryptoManager.removePeer('peer-1');
});

test('Relay receive bypasses IndexedDB for small files and delivers exact bytes', async () => {
  mockIdb.clearAll();
  await setupCryptoPeer('peer-1');
  const { mgr, sentSignaling, receivedFiles } = createTestManager();

  const fileId = 'small-relay';
  const c0 = makeChunkBytes(0, WEBRTC.CHUNK_SIZE);
  const c1 = makeChunkBytes(1, 300);
  const totalSize = c0.byteLength + c1.byteLength;
  const totalChunks = Math.ceil(totalSize / WEBRTC.CHUNK_SIZE);
  assert.equal(totalChunks, 2);

  const meta = {
    type: 'file-start',
    fileId,
    name: 'small-relay.bin',
    size: totalSize,
    mimeType: 'application/octet-stream',
    totalChunks,
  };
  mgr.authorizedIncoming.set(fileId, {
    peerId: 'peer-1',
    name: meta.name,
    size: meta.size,
    mimeType: meta.mimeType,
    totalChunks: meta.totalChunks,
  });

  await mgr.handleRelayData('peer-1', meta);
  assert.equal(mgr.incomingTransfers.get('peer-1').useIdb, false);

  // Deliver chunks out of order
  const enc1 = await cryptoManager.encryptChunk('peer-1', c1, `${fileId}:1:${totalChunks}`);
  const enc0 = await cryptoManager.encryptChunk('peer-1', c0, `${fileId}:0:${totalChunks}`);
  await mgr.handleRelayData('peer-1', {
    type: 'chunk',
    fileId,
    index: 1,
    data: cryptoManager.arrayBufferToBase64(enc1),
  });
  await mgr.handleRelayData('peer-1', {
    type: 'chunk',
    fileId,
    index: 0,
    data: cryptoManager.arrayBufferToBase64(enc0),
  });
  await mgr.handleRelayData('peer-1', { type: 'file-end', fileId, totalChunks });

  assert.equal(mockIdb.stats.readwriteTxCount, 0);
  assert.equal(mockIdb.stats.readonlyTxCount, 0);
  assert.equal(receivedFiles.length, 1);

  const assembled = new Uint8Array(await receivedFiles[0].blob.arrayBuffer());
  const expected = new Uint8Array(totalSize);
  expected.set(c0, 0);
  expected.set(c1, c0.byteLength);
  assert.deepEqual(assembled, expected);
  assert.ok(
    sentSignaling.some((m) => m.data?.type === 'file-end-ack' && m.data.fileId === fileId && m.data.ok === true)
  );

  cryptoManager.removePeer('peer-1');
});

// =============================================================================
// 7. Large file (> IDB_THRESHOLD) P2P & Relay out-of-order + retransmission
// =============================================================================
test('Large file (> IDB_THRESHOLD) P2P receive batches IDB writes, flushes before assembly, and cleans up', async () => {
  mockIdb.clearAll();
  await setupCryptoPeer('peer-1');
  const { mgr, sentDc, receivedFiles } = createTestManager();

  const fileId = 'large-p2p';
  const totalSize = TRANSFER.IDB_THRESHOLD + 1024; // just over 16 MB
  const totalChunks = Math.ceil(totalSize / WEBRTC.CHUNK_SIZE); // 261 chunks

  const meta = {
    type: 'file-start',
    fileId,
    name: 'large-p2p.bin',
    size: totalSize,
    mimeType: 'application/octet-stream',
    totalChunks,
  };
  mgr.authorizedIncoming.set(fileId, {
    peerId: 'peer-1',
    name: meta.name,
    size: meta.size,
    mimeType: meta.mimeType,
    totalChunks: meta.totalChunks,
  });

  await mgr.handleMessage('peer-1', JSON.stringify(meta));
  const transfer = mgr.incomingTransfers.get('peer-1');
  assert.equal(transfer.useIdb, true);
  assert.equal(transfer.chunks, null);

  const fullTemplate = new Uint8Array(WEBRTC.CHUNK_SIZE);
  const lastSize = totalSize - (totalChunks - 1) * WEBRTC.CHUNK_SIZE;
  for (let i = 0; i < totalChunks; i++) {
    const chunk = i === totalChunks - 1 ? new Uint8Array(lastSize) : new Uint8Array(fullTemplate);
    chunk[0] = i & 0xff;
    chunk[1] = (i >> 8) & 0xff;
    const enc = await cryptoManager.encryptChunk('peer-1', chunk, `${fileId}:${i}:${totalChunks}`);
    await mgr.handleMessage('peer-1', enc);
  }

  // Batched commits before final flush
  const fullBatches = Math.floor(totalChunks / TRANSFER.IDB_BATCH_CHUNKS);
  assert.equal(mockIdb.stats.readwriteTxCount, fullBatches);

  await mgr.handleMessage('peer-1', JSON.stringify({ type: 'file-end', fileId }));

  assert.equal(receivedFiles.length, 1);
  assert.equal(receivedFiles[0].blob.size, totalSize);
  const assembled = new Uint8Array(await receivedFiles[0].blob.arrayBuffer());
  for (let i = 0; i < totalChunks; i++) {
    const offset = i * WEBRTC.CHUNK_SIZE;
    assert.equal(assembled[offset], i & 0xff);
    assert.equal(assembled[offset + 1], (i >> 8) & 0xff);
  }
  assert.deepEqual(sentDc, [{ type: 'file-end-ack', fileId, ok: true }]);

  await new Promise((r) => setTimeout(r, 10));
  assert.equal(mockIdb.keysForFile(fileId).length, 0);

  cryptoManager.removePeer('peer-1');
});

test('Large file (> IDB_THRESHOLD) relay receive batches out-of-order & duplicate chunks and assembles in exact index order', async () => {
  mockIdb.clearAll();
  await setupCryptoPeer('peer-1');
  const { mgr, sentSignaling, receivedFiles } = createTestManager();

  const fileId = 'large-relay-ooo';
  const totalSize = TRANSFER.IDB_THRESHOLD + 512;
  const totalChunks = Math.ceil(totalSize / WEBRTC.CHUNK_SIZE); // 261 chunks

  const meta = {
    type: 'file-start',
    fileId,
    name: 'large.bin',
    size: totalSize,
    mimeType: 'application/octet-stream',
    totalChunks,
  };
  mgr.authorizedIncoming.set(fileId, {
    peerId: 'peer-1',
    name: meta.name,
    size: meta.size,
    mimeType: meta.mimeType,
    totalChunks: meta.totalChunks,
  });

  await mgr.handleRelayData('peer-1', meta);
  const transfer = mgr.incomingTransfers.get('peer-1');
  assert.equal(transfer.useIdb, true);
  assert.equal(transfer.chunks, null);

  // Send chunks in reverse order + include duplicate retransmissions
  const order = [];
  for (let i = totalChunks - 1; i >= 0; i--) order.push(i);
  order.splice(10, 0, totalChunks - 1, totalChunks - 2); // duplicates

  const fullTemplate = new Uint8Array(WEBRTC.CHUNK_SIZE);
  const lastSize = totalSize - (totalChunks - 1) * WEBRTC.CHUNK_SIZE;
  for (const idx of order) {
    const chunk = idx === totalChunks - 1 ? new Uint8Array(lastSize) : new Uint8Array(fullTemplate);
    chunk[0] = idx & 0xff;
    chunk[1] = (idx >> 8) & 0xff;
    const enc = await cryptoManager.encryptChunk('peer-1', chunk, `${fileId}:${idx}:${totalChunks}`);
    await mgr.handleRelayData('peer-1', {
      type: 'chunk',
      fileId,
      index: idx,
      data: cryptoManager.arrayBufferToBase64(enc),
    });
  }

  // Only full batches flushed so far; partial tail remains buffered until file-end
  assert.equal(mockIdb.stats.readwriteTxCount, Math.floor(totalChunks / TRANSFER.IDB_BATCH_CHUNKS));
  assert.equal(transfer.receivedIndices.size, totalChunks);

  // file-end triggers flush + getAllChunks + Blob assembly + deleteFile
  await mgr.handleRelayData('peer-1', { type: 'file-end', fileId, totalChunks });

  assert.equal(receivedFiles.length, 1);
  assert.equal(receivedFiles[0].blob.size, totalSize);
  const assembled = new Uint8Array(await receivedFiles[0].blob.arrayBuffer());
  for (let i = 0; i < totalChunks; i++) {
    const offset = i * WEBRTC.CHUNK_SIZE;
    assert.equal(assembled[offset], i & 0xff);
    assert.equal(assembled[offset + 1], (i >> 8) & 0xff);
  }
  assert.ok(
    sentSignaling.some((m) => m.data?.type === 'file-end-ack' && m.data.fileId === fileId && m.data.ok === true)
  );
  // Cleanup removes staged records
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(mockIdb.keysForFile(fileId).length, 0);

  cryptoManager.removePeer('peer-1');
});

test('Relay staging failure does not add chunkIndex to receivedIndices', async () => {
  mockIdb.clearAll();
  await setupCryptoPeer('peer-1');
  const { mgr } = createTestManager();

  const fileId = 'relay-write-fail';
  const totalSize = TRANSFER.IDB_THRESHOLD + 512;
  const totalChunks = Math.ceil(totalSize / WEBRTC.CHUNK_SIZE);
  const meta = {
    type: 'file-start',
    fileId,
    name: 'fail.bin',
    size: totalSize,
    mimeType: 'application/octet-stream',
    totalChunks,
  };
  mgr.authorizedIncoming.set(fileId, {
    peerId: 'peer-1',
    name: meta.name,
    size: meta.size,
    mimeType: meta.mimeType,
    totalChunks: meta.totalChunks,
  });
  await mgr.handleRelayData('peer-1', meta);
  const transfer = mgr.incomingTransfers.get('peer-1');
  assert.equal(transfer.useIdb, true);

  // Queue BATCH_CHUNKS - 1 chunks (buffered)
  const batchLimit = TRANSFER.IDB_BATCH_CHUNKS;
  for (let i = 0; i < batchLimit - 1; i++) {
    const enc = await cryptoManager.encryptChunk('peer-1', makeChunkBytes(i, 32), `${fileId}:${i}:${totalChunks}`);
    await mgr.handleRelayData('peer-1', {
      type: 'chunk',
      fileId,
      index: i,
      data: cryptoManager.arrayBufferToBase64(enc),
    });
  }

  // Trigger a write failure on the batch-completing chunk
  mockIdb.setFailNextWrite(true);
  const lastIdx = batchLimit - 1;
  const encLast = await cryptoManager.encryptChunk('peer-1', makeChunkBytes(lastIdx, 32), `${fileId}:${lastIdx}:${totalChunks}`);
  await mgr.handleRelayData('peer-1', {
    type: 'chunk',
    fileId,
    index: lastIdx,
    data: cryptoManager.arrayBufferToBase64(encLast),
  });

  // Failed chunk must NOT be marked received
  assert.equal(transfer.receivedIndices.has(lastIdx), false);

  await chunkStore.deleteFile(fileId);
  cryptoManager.removePeer('peer-1');
});

// =============================================================================
// 8. Cancellation & failure paths in WebRTCManager discard buffered chunks
// =============================================================================
test('cancelTransfer and _failRelayTransfer discard mid-batch buffers and leave 0 IDB records', async () => {
  mockIdb.clearAll();
  const { mgr, failedTransfers } = createTestManager();

  // Case A: cancelTransfer mid-batch
  const fileA = 'cancel-mid-batch';
  const transferA = { fileId: fileA, size: TRANSFER.IDB_THRESHOLD + 1024, totalChunks: 100 };
  await mgr._initTransferStorage(transferA, fileA, 100);
  assert.equal(transferA.useIdb, true);
  mgr.incomingTransfers.set('peer-1', transferA);
  mgr.activeTransfers.set(fileA, { peerId: 'peer-1', direction: 'receive', cancelled: false });

  for (let i = 0; i < 10; i++) {
    await chunkStore.putChunk(fileA, i, makeChunkBytes(i, 64));
  }
  mgr.cancelTransfer(fileA, 'peer-1', 'user');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(mockIdb.keysForFile(fileA).length, 0);
  assert.equal((await chunkStore.getAllChunks(fileA)).length, 0);

  // Case B: _failRelayTransfer mid-batch
  const fileB = 'fail-mid-batch';
  const transferB = {
    fileId: fileB,
    name: 'broken.bin',
    size: TRANSFER.IDB_THRESHOLD + 1024,
    totalChunks: 100,
    received: 640,
    receivedIndices: new Set([0, 1, 2]),
  };
  await mgr._initTransferStorage(transferB, fileB, 100);
  assert.equal(transferB.useIdb, true);
  mgr.incomingTransfers.set('peer-1', transferB);
  for (let i = 0; i < 3; i++) {
    await chunkStore.putChunk(fileB, i, makeChunkBytes(i, 64));
  }
  mgr._failRelayTransfer('peer-1', transferB);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(failedTransfers.length, 1);
  assert.equal(mockIdb.keysForFile(fileB).length, 0);
  assert.equal((await chunkStore.getAllChunks(fileB)).length, 0);
});

// =============================================================================
// 9. IndexedDB unavailable fallback
// =============================================================================
test('Falls back to in-memory transfer.chunks when IndexedDB is unavailable', async () => {
  const prevIndexedDB = globalThis.indexedDB;
  globalThis.indexedDB = undefined;
  try {
    // Load a fresh module instance with indexedDB undefined
    const { chunkStore: freshStore } = await import(`../public/js/chunkStore.js?noIdb=${Date.now()}`);
    assert.equal(await freshStore.isAvailable(), false);

    // Verify _initTransferStorage behavior when chunkStore.isAvailable() returns false
    const origIsAvailable = chunkStore.isAvailable;
    chunkStore.isAvailable = async () => false;
    try {
      const { mgr } = createTestManager();
      const largeTransfer = { size: TRANSFER.IDB_THRESHOLD + 1024 * 1024 };
      await mgr._initTransferStorage(largeTransfer, 'no-idb-large', 300);
      assert.equal(largeTransfer.useIdb, false);
      assert.ok(Array.isArray(largeTransfer.chunks));

      const smallTransfer = { size: 1024 };
      await mgr._initTransferStorage(smallTransfer, 'no-idb-small', 1);
      assert.equal(smallTransfer.useIdb, false);
      assert.ok(Array.isArray(smallTransfer.chunks));
    } finally {
      chunkStore.isAvailable = origIsAvailable;
    }
  } finally {
    globalThis.indexedDB = prevIndexedDB;
  }
});

// =============================================================================
// 10. Before-and-after ingest latency benchmark
// =============================================================================
test('Benchmark: batched chunkStore significantly improves ingest throughput with identical assembled bytes', async () => {
  mockIdb.clearAll();
  mockIdb.setCommitDelayMs(1); // Simulate ~1 ms IndexedDB disk commit latency per transaction

  try {
    const chunkCount = 192; // 4 full batches of 48 chunks (~12 MB at 63 KB/chunk)
    const chunkSize = 1024;
    const chunks = Array.from({ length: chunkCount }, (_, i) => makeChunkBytes(i, chunkSize));

    // Baseline ("before"): 1 readwrite transaction per chunk
    const baselineFileId = 'bench-before';
    const tBeforeStart = performance.now();
    for (let i = 0; i < chunkCount; i++) {
      await new Promise((resolve, reject) => {
        const tx = mockIdb.db.transaction('chunks', 'readwrite');
        tx.objectStore('chunks').put(chunks[i], `${baselineFileId}:${String(i).padStart(10, '0')}`);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    }
    const beforeMs = performance.now() - tBeforeStart;
    const beforeTx = mockIdb.stats.readwriteTxCount;
    const beforeAssembled = await chunkStore.getAllChunks(baselineFileId);

    // Optimized ("after"): batched chunkStore.putChunk + flush
    mockIdb.resetStats();
    const batchedFileId = 'bench-after';
    const tAfterStart = performance.now();
    for (let i = 0; i < chunkCount; i++) {
      await chunkStore.putChunk(batchedFileId, i, chunks[i]);
    }
    await chunkStore.flush(batchedFileId);
    const afterMs = performance.now() - tAfterStart;
    const afterTx = mockIdb.stats.readwriteTxCount;
    const afterAssembled = await chunkStore.getAllChunks(batchedFileId);

    // Verify dramatic transaction & latency reduction
    assert.equal(beforeTx, chunkCount);
    assert.equal(afterTx, Math.ceil(chunkCount / TRANSFER.IDB_BATCH_CHUNKS));
    assert.ok(
      afterMs < beforeMs / 5,
      `Expected batched ingest (${afterMs.toFixed(1)}ms, ${afterTx} tx) to be >5x faster than unbatched (${beforeMs.toFixed(1)}ms, ${beforeTx} tx)`
    );

    // Verify identical byte-for-byte assembled output
    assert.equal(afterAssembled.length, beforeAssembled.length);
    for (let i = 0; i < chunkCount; i++) {
      assert.deepEqual(afterAssembled[i], beforeAssembled[i]);
    }

    await chunkStore.deleteFile(baselineFileId);
    await chunkStore.deleteFile(batchedFileId);
  } finally {
    mockIdb.setCommitDelayMs(0);
  }
});
