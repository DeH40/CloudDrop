/**
 * CloudDrop - Consolidated WebRTC transport helpers unit tests
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { WebRTCManager } from '../public/js/webrtc.js';
import { cryptoManager } from '../public/js/crypto.js';
import { chunkStore } from '../public/js/chunkStore.js';
import { ERROR_CODES } from '../public/js/config.js';
import { i18n } from '../public/js/i18n.js';

function createManager() {
  const sent = [];
  const signaling = { send: (msg) => sent.push(msg) };
  const mgr = new WebRTCManager(signaling);
  mgr._sent = sent;
  return mgr;
}

test('_resolveWaiters resolves channelWaiters and keyWaiters and clears timers', async () => {
  const mgr = createManager();

  const chPromise = mgr._waitForEvent('channelWaiters', 'peer-1', 5000, 'Channel timeout');
  const keyPromise = mgr._waitForEvent('keyWaiters', 'peer-1', 5000, 'Key timeout');

  assert.equal(mgr.channelWaiters.has('peer-1'), true);
  assert.equal(mgr.keyWaiters.has('peer-1'), true);

  mgr._resolveWaiters('channelWaiters', 'peer-1');
  await chPromise;
  assert.equal(mgr.channelWaiters.has('peer-1'), false);
  assert.equal(mgr.keyWaiters.has('peer-1'), true);

  mgr._resolveWaiters('keyWaiters', 'peer-1');
  await keyPromise;
  assert.equal(mgr.keyWaiters.has('peer-1'), false);

  // No-op for missing peer
  assert.doesNotThrow(() => mgr._resolveWaiters('channelWaiters', 'missing-peer'));
});

test('createOffer active vs silent preserves channel skip, UI state, sdp source, and error handling', async () => {
  const mgr = createManager();
  const origExport = cryptoManager.exportPublicKey;
  cryptoManager.exportPublicKey = async () => 'PUBKEY_B64';

  try {
    const notifications = [];
    mgr.onConnectionStateChange = (ev) => notifications.push(ev);

    // Active mode skips when an open channel already exists
    mgr.dataChannels.set('peer-open', { readyState: 'open' });
    let createConnCalled = 0;
    mgr.createConnection = async () => {
      createConnCalled++;
      throw new Error('should not be called');
    };
    await mgr.createOffer('peer-open');
    assert.equal(createConnCalled, 0);
    assert.equal(mgr.makingOffer.get('peer-open'), false);
    assert.equal(notifications.length, 0);

    // Active mode sends offer SDP and emits connecting notification
    const createdChannels = [];
    const fakePc = {
      localDescription: { type: 'offer', sdp: 'local-desc-sdp' },
      createDataChannel: (label, opts) => {
        const ch = { label, opts };
        createdChannels.push(ch);
        return ch;
      },
      createOffer: async () => ({ type: 'offer', sdp: 'created-offer-sdp' }),
      setLocalDescription: async () => {}
    };
    mgr.createConnection = async () => fakePc;
    mgr.setupDataChannel = () => {};

    await mgr.createOffer('peer-active');
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].status, 'connecting');
    assert.equal(mgr._sent.length, 1);
    assert.deepEqual(mgr._sent[0], {
      type: 'offer',
      to: 'peer-active',
      data: { sdp: { type: 'offer', sdp: 'created-offer-sdp' }, publicKey: 'PUBKEY_B64' }
    });
    assert.equal(mgr.makingOffer.get('peer-active'), false);

    // Silent mode does not skip existing channel, emits no UI notification, and sends pc.localDescription
    mgr.dataChannels.set('peer-silent', { readyState: 'open' });
    notifications.length = 0;
    mgr._sent.length = 0;

    await mgr.createOffer('peer-silent', { silent: true });
    assert.equal(notifications.length, 0);
    assert.equal(mgr._sent.length, 1);
    assert.deepEqual(mgr._sent[0], {
      type: 'offer',
      to: 'peer-silent',
      data: { sdp: { type: 'offer', sdp: 'local-desc-sdp' }, publicKey: 'PUBKEY_B64' }
    });
    assert.equal(mgr.makingOffer.get('peer-silent'), false);

    // Error handling: active swallows, silent rethrows
    mgr.createConnection = async () => {
      throw new Error('boom');
    };
    await assert.doesNotReject(() => mgr.createOffer('peer-err-active'));
    assert.equal(mgr.makingOffer.get('peer-err-active'), false);

    await assert.rejects(() => mgr.createOffer('peer-err-silent', { silent: true }), /boom/);
    assert.equal(mgr.makingOffer.get('peer-err-silent'), false);
  } finally {
    cryptoManager.exportPublicKey = origExport;
  }
});

test('_attemptP2PConnection routes active vs silent offer creation and waits for channel + key', async () => {
  const mgr = createManager();
  const offerCalls = [];
  mgr.createOffer = async (peerId, opts) => { offerCalls.push([peerId, opts]); };
  mgr.waitForChannel = async () => {};
  mgr.waitForEncryptionKey = async () => {};

  // Active with open channel skips createOffer
  mgr.dataChannels.set('peer-1', { readyState: 'open' });
  await mgr._attemptP2PConnection('peer-1');
  assert.equal(offerCalls.length, 0);

  // Active with closed channel calls createOffer(peerId)
  mgr.dataChannels.set('peer-1', { readyState: 'closed' });
  await mgr._attemptP2PConnection('peer-1');
  assert.deepEqual(offerCalls, [['peer-1', undefined]]);

  // Silent always calls createOffer(peerId, { silent: true })
  offerCalls.length = 0;
  mgr.dataChannels.set('peer-1', { readyState: 'open' });
  await mgr._attemptP2PConnection('peer-1', { silent: true });
  assert.deepEqual(offerCalls, [['peer-1', { silent: true }]]);
});

test('_raceP2PWithFallback active mode wins P2P and falls back ignoring relayFallbackEnabled', async () => {
  const mgr = createManager();
  mgr.relayFallbackTimeout = 20;

  // P2P wins
  mgr._attemptP2PConnection = async () => {};
  const winResult = await mgr._raceP2PWithFallback('peer-win');
  assert.equal(winResult, 'p2p');
  assert.equal(mgr.connectionRacing.has('peer-win'), false);

  // Active fast-fallback triggers even when relayFallbackEnabled is false (preserved behavior)
  mgr.relayFallbackEnabled = false;
  const switchCalls = [];
  mgr._switchToRelay = (...args) => switchCalls.push(args);
  mgr._shouldFastFallback = () => true;
  mgr._hasP2PProgress = () => false;
  let resolveP2P;
  mgr._attemptP2PConnection = () => new Promise((r) => { resolveP2P = r; });

  const fallbackResult = await mgr._raceP2PWithFallback('peer-active-fb');
  assert.equal(fallbackResult, 'relay');
  assert.equal(switchCalls.length, 1);
  assert.equal(switchCalls[0][0], 'peer-active-fb');
  assert.equal(switchCalls[0][1], i18n.t('transfer.connection.switchedToRelay'));
  assert.equal(switchCalls[0][2], undefined);
  // Settle background promise so no timers remain
  resolveP2P();
});

test('_raceP2PWithFallback silent mode respects relayFallbackEnabled and uses silent switch flags', async () => {
  const mgr = createManager();
  mgr.relayFallbackTimeout = 20;
  mgr._shouldFastFallback = () => true;
  mgr._hasP2PProgress = () => false;

  // Silent fallback enabled: switches silently with skipP2PRetry=true
  mgr.relayFallbackEnabled = true;
  const switchCalls = [];
  mgr._switchToRelay = (...args) => switchCalls.push(args);
  let rejectP2P;
  mgr._attemptP2PConnection = () => new Promise((_, rej) => { rejectP2P = rej; });

  const silentResult = await mgr._raceP2PWithFallback('peer-silent-fb', { silent: true });
  assert.equal(silentResult, 'relay');
  assert.deepEqual(switchCalls, [['peer-silent-fb', null, true, true]]);

  // When in-flight silent P2P fails after relay switch, starts background P2P retry
  mgr.relayMode.set('peer-silent-fb', true);
  let retryStarted = 0;
  mgr._startBackgroundP2PRetry = () => { retryStarted++; };
  rejectP2P(new Error('ice failed'));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(retryStarted, 1);

  // Silent fallback disabled + P2P failure: returns 'failed' without switching to relay
  mgr.relayFallbackEnabled = false;
  switchCalls.length = 0;
  mgr._attemptP2PConnection = async () => { throw new Error('p2p failed'); };
  const disabledResult = await mgr._raceP2PWithFallback('peer-silent-disabled', { silent: true });
  assert.equal(disabledResult, 'failed');
  assert.equal(switchCalls.length, 0);
});

test('_requestFileTransfer handles single/batch accept, decline, and timeout cleanup', async () => {
  const mgr = createManager();
  mgr.FILE_REQUEST_TIMEOUT = 30;

  // Single accept
  const p1 = mgr._requestFileTransfer('peer-1', 'file-1', { fileId: 'file-1', name: 'a.txt' }, { file: { name: 'a.txt' } });
  assert.equal(mgr.pendingFileRequests.has('file-1'), true);
  assert.deepEqual(mgr._sent[0], { type: 'file-request', to: 'peer-1', data: { fileId: 'file-1', name: 'a.txt' } });
  mgr.pendingFileRequests.get('file-1').resolve(true);
  assert.equal(await p1, true);
  assert.equal(mgr.pendingFileRequests.has('file-1'), false);

  // Batch decline
  const p2 = mgr._requestFileTransfer('peer-1', 'batch-1', { batchId: 'batch-1', files: [] }, { file: null, isBatch: true });
  assert.equal(mgr.pendingFileRequests.get('batch-1').isBatch, true);
  mgr.pendingFileRequests.get('batch-1').resolve(false);
  assert.equal(await p2, false);
  assert.equal(mgr.pendingFileRequests.has('batch-1'), false);

  // Timeout
  const p3 = mgr._requestFileTransfer('peer-1', 'file-timeout', { fileId: 'file-timeout' }, { file: null });
  await assert.rejects(() => p3, new Error(ERROR_CODES.FILE_TIMEOUT));
  assert.equal(mgr.pendingFileRequests.has('file-timeout'), false);
});

test('_dispatchFileData routes relay, open P2P channel, and closed-channel relay fallback', async () => {
  const mgr = createManager();
  const calls = [];
  mgr._sendFileDataViaRelay = async (peerId, file, fileId) => { calls.push(['relay', peerId, fileId]); };
  mgr._sendFileDataViaP2P = async (peerId, file, fileId, dc) => { calls.push(['p2p', peerId, fileId, dc]); };
  const switchCalls = [];
  mgr._switchToRelay = (...args) => switchCalls.push(args);

  const file = { name: 'demo.bin' };

  // Relay mode
  await mgr._dispatchFileData('peer-1', file, 'f1', true);
  assert.deepEqual(calls, [['relay', 'peer-1', 'f1']]);
  assert.equal(switchCalls.length, 0);

  // Open P2P channel
  calls.length = 0;
  const openDc = { readyState: 'open' };
  mgr.dataChannels.set('peer-1', openDc);
  await mgr._dispatchFileData('peer-1', file, 'f2', false);
  assert.deepEqual(calls, [['p2p', 'peer-1', 'f2', openDc]]);
  assert.equal(switchCalls.length, 0);

  // Missing/closed P2P channel falls back to silent relay
  calls.length = 0;
  mgr.dataChannels.set('peer-1', { readyState: 'closed' });
  await mgr._dispatchFileData('peer-1', file, 'f3', false);
  assert.deepEqual(switchCalls, [['peer-1', null, true]]);
  assert.deepEqual(calls, [['relay', 'peer-1', 'f3']]);
});

test('_handleIncomingFileStart enforces authorization and preserves relay chunk reset and stale cleanup', async () => {
  const mgr = createManager();
  const origIsAvailable = chunkStore.isAvailable;
  const origDeleteFile = chunkStore.deleteFile;
  chunkStore.isAvailable = async () => false;
  const deletedIdb = [];
  chunkStore.deleteFile = async (id) => { deletedIdb.push(id); };

  try {
    const fileRequests = [];
    mgr.onFileRequest = (peerId, msg) => fileRequests.push([peerId, msg.fileId]);

    const msg = {
      type: 'file-start',
      fileId: 'f-100',
      name: 'photo.png',
      size: 1024,
      mimeType: 'image/png',
      totalChunks: 1
    };

    // Unauthorized rejected
    await mgr._handleIncomingFileStart('peer-1', msg);
    assert.equal(mgr.incomingTransfers.has('peer-1'), false);
    assert.equal(fileRequests.length, 0);

    // Metadata mismatch rejected
    mgr.authorizedIncoming.set('f-100', { peerId: 'peer-1', name: 'other.png', size: 1024, mimeType: 'image/png', totalChunks: 1 });
    await mgr._handleIncomingFileStart('peer-1', msg);
    assert.equal(mgr.incomingTransfers.has('peer-1'), false);
    assert.equal(mgr.authorizedIncoming.has('f-100'), true);

    // Relay confirmed transfer resets chunk state and consumes one-time authorization
    mgr.authorizedIncoming.set('f-100', { peerId: 'peer-1', name: 'photo.png', size: 1024, mimeType: 'image/png', totalChunks: 1 });
    mgr.incomingTransfers.set('peer-1', {
      fileId: 'f-100',
      confirmed: true,
      received: 512,
      totalChunks: 99,
      receivedIndices: new Set([0])
    });
    await mgr._handleIncomingFileStart('peer-1', msg, { isRelay: true });
    assert.equal(mgr.authorizedIncoming.has('f-100'), false);
    const confirmed = mgr.incomingTransfers.get('peer-1');
    assert.equal(confirmed.received, 0);
    assert.equal(confirmed.totalChunks, 1);
    assert.equal(confirmed.receivedIndices.size, 0);
    assert.equal(confirmed.mode, 'relay');
    assert.deepEqual(mgr.activeTransfers.get('f-100'), {
      peerId: 'peer-1',
      direction: 'receive',
      mode: 'relay',
      cancelled: false,
      abortReason: null
    });
    assert.deepEqual(fileRequests, [['peer-1', 'f-100']]);

    // Relay direct transfer cleans up stale transfer (including IDB)
    const msg2 = { ...msg, fileId: 'f-200' };
    mgr.authorizedIncoming.set('f-200', { peerId: 'peer-1', name: 'photo.png', size: 1024, mimeType: 'image/png', totalChunks: 1 });
    mgr.incomingTransfers.set('peer-1', { fileId: 'stale-id', confirmed: false, useIdb: true });
    mgr.activeTransfers.set('stale-id', { peerId: 'peer-1', direction: 'receive', cancelled: false });

    await mgr._handleIncomingFileStart('peer-1', msg2, { isRelay: true });
    assert.deepEqual(deletedIdb, ['stale-id']);
    assert.equal(mgr.activeTransfers.has('stale-id'), false);
    assert.equal(mgr.activeTransfers.get('f-200').mode, 'relay');
    assert.ok(mgr.incomingTransfers.get('peer-1').receivedIndices instanceof Set);

    // P2P direct transfer does not add receivedIndices
    const msg3 = { ...msg, fileId: 'f-300' };
    mgr.authorizedIncoming.set('f-300', { peerId: 'peer-2', name: 'photo.png', size: 1024, mimeType: 'image/png', totalChunks: 1 });
    await mgr._handleIncomingFileStart('peer-2', msg3, { isRelay: false });
    assert.equal(mgr.activeTransfers.get('f-300').mode, 'p2p');
    assert.equal(mgr.incomingTransfers.get('peer-2').receivedIndices, undefined);
  } finally {
    mgr.destroy();
    chunkStore.isAvailable = origIsAvailable;
    chunkStore.deleteFile = origDeleteFile;
  }
});

test('_handleEncryptedText drops unencrypted messages and preserves P2P vs relay decryption fallback strings', async () => {
  const mgr = createManager();
  const origDecrypt = cryptoManager.decryptText;
  const received = [];
  mgr.onTextReceived = (peerId, content) => received.push([peerId, content]);

  try {
    // Unencrypted message is dropped
    await mgr._handleEncryptedText('peer-1', { content: 'hello', isEncrypted: false }, 'chat.undecryptable');
    assert.deepEqual(received, []);

    // Decryption success
    cryptoManager.decryptText = async () => 'secret';
    await mgr._handleEncryptedText('peer-1', { content: 'ciphertext', isEncrypted: true }, 'chat.undecryptable');
    assert.deepEqual(received, [['peer-1', 'secret']]);

    // Decryption failure: distinct fallback strings for P2P vs relay
    received.length = 0;
    cryptoManager.decryptText = async () => { throw new Error('bad key'); };
    await mgr._handleEncryptedText('peer-1', { content: 'bad', isEncrypted: true }, 'chat.undecryptable');
    await mgr._handleEncryptedText('peer-1', { content: 'bad', isEncrypted: true }, 'chat.undecryptableRelay');
    assert.deepEqual(received, [
      ['peer-1', i18n.t('chat.undecryptable')],
      ['peer-1', i18n.t('chat.undecryptableRelay')]
    ]);
  } finally {
    cryptoManager.decryptText = origDecrypt;
  }
});
