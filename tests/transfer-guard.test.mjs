/**
 * CloudDrop - TransferGuard & transfer lifecycle guard unit tests
 *
 * Uses node:test and minimal window/document/navigator.wakeLock stubs
 * matching tests/modal.test.mjs (zero dependencies).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TransferGuard } from '../public/js/transferGuard.js';
import { WebRTCManager } from '../public/js/webrtc.js';

function createEventTargetStub() {
  const listeners = new Map();
  return {
    listeners,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type);
      if (list) listeners.set(type, list.filter((f) => f !== fn));
    },
    listenerCount(type) {
      return (listeners.get(type) || []).length;
    },
    dispatch(type, event = {}) {
      for (const fn of [...(listeners.get(type) || [])]) {
        fn(event);
      }
      return event;
    }
  };
}

function createWakeLockStub({ failRequest = false, failRelease = false, deferred = false } = {}) {
  const requests = [];
  const sentinels = [];

  const createSentinel = () => {
    const target = createEventTargetStub();
    const sentinel = {
      released: false,
      releaseCalls: 0,
      addEventListener: target.addEventListener,
      removeEventListener: target.removeEventListener,
      triggerSystemRelease() {
        sentinel.released = true;
        target.dispatch('release', {});
      },
      async release() {
        sentinel.releaseCalls += 1;
        if (failRelease) {
          throw new Error('release failed');
        }
        sentinel.released = true;
        target.dispatch('release', {});
      }
    };
    sentinels.push(sentinel);
    return sentinel;
  };

  const wakeLock = {
    requests,
    sentinels,
    request(type) {
      requests.push(type);
      if (failRequest) {
        return Promise.reject(new Error('NotAllowedError'));
      }
      if (deferred) {
        let resolve;
        let reject;
        const promise = new Promise((res, rej) => {
          resolve = res;
          reject = rej;
        });
        wakeLock.pendingResolvers.push(() => {
          const s = createSentinel();
          resolve(s);
          return s;
        });
        wakeLock.pendingRejectors.push(reject);
        return promise;
      }
      return Promise.resolve(createSentinel());
    },
    pendingResolvers: [],
    pendingRejectors: []
  };

  return wakeLock;
}

function createEnv(wakeLockOptions) {
  const win = createEventTargetStub();
  const doc = {
    ...createEventTargetStub(),
    visibilityState: 'visible'
  };
  const wakeLock = wakeLockOptions === null ? undefined : createWakeLockStub(wakeLockOptions);
  const nav = wakeLock ? { wakeLock } : {};
  return { win, doc, nav, wakeLock };
}

const flushMicrotasks = () => new Promise((resolve) => setTimeout(resolve, 0));

test('reference counting: acquire/release toggles listeners and wake lock on 0<->1 and clamps at 0', async () => {
  const { win, doc, nav, wakeLock } = createEnv();
  const guard = new TransferGuard({ win, doc, nav });

  assert.equal(guard.isActive(), false);
  assert.equal(win.listenerCount('beforeunload'), 0);
  assert.equal(doc.listenerCount('visibilitychange'), 0);

  // First acquire (0 -> 1)
  guard.acquire();
  await flushMicrotasks();
  assert.equal(guard.isActive(), true);
  assert.equal(win.listenerCount('beforeunload'), 1);
  assert.equal(doc.listenerCount('visibilitychange'), 1);
  assert.deepEqual(wakeLock.requests, ['screen']);
  assert.equal(wakeLock.sentinels.length, 1);

  // Second acquire (1 -> 2) should not duplicate listeners or wake lock requests
  guard.acquire();
  await flushMicrotasks();
  assert.equal(guard.isActive(), true);
  assert.equal(win.listenerCount('beforeunload'), 1);
  assert.equal(doc.listenerCount('visibilitychange'), 1);
  assert.equal(wakeLock.requests.length, 1);

  // First release (2 -> 1) keeps guard active
  guard.release();
  await flushMicrotasks();
  assert.equal(guard.isActive(), true);
  assert.equal(win.listenerCount('beforeunload'), 1);
  assert.equal(wakeLock.sentinels[0].releaseCalls, 0);

  // Second release (1 -> 0) detaches listeners and releases sentinel
  guard.release();
  await flushMicrotasks();
  assert.equal(guard.isActive(), false);
  assert.equal(win.listenerCount('beforeunload'), 0);
  assert.equal(doc.listenerCount('visibilitychange'), 0);
  assert.equal(wakeLock.sentinels[0].releaseCalls, 1);

  // Duplicate release clamps at 0 without underflowing
  guard.release();
  guard.release();
  assert.equal(guard.isActive(), false);

  // Next acquire works cleanly from 0 -> 1 (not stuck negative)
  guard.acquire();
  await flushMicrotasks();
  assert.equal(guard.isActive(), true);
  assert.equal(win.listenerCount('beforeunload'), 1);
  assert.equal(wakeLock.requests.length, 2);
});

test('beforeunload calls preventDefault and sets returnValue while active', () => {
  const { win, doc, nav } = createEnv();
  const guard = new TransferGuard({ win, doc, nav });

  guard.acquire();

  let prevented = false;
  const event = {
    returnValue: undefined,
    preventDefault() {
      prevented = true;
    }
  };

  win.dispatch('beforeunload', event);
  assert.equal(prevented, true);
  assert.equal(event.returnValue, '');

  guard.release();
  assert.equal(win.listenerCount('beforeunload'), 0);
});

test('visibilitychange re-acquires wake lock when returning to visible while active', async () => {
  const { win, doc, nav, wakeLock } = createEnv();
  const guard = new TransferGuard({ win, doc, nav });

  guard.acquire();
  await flushMicrotasks();
  assert.equal(wakeLock.requests.length, 1);

  // Simulate OS/browser releasing wake lock when tab is hidden
  doc.visibilityState = 'hidden';
  wakeLock.sentinels[0].triggerSystemRelease();
  doc.dispatch('visibilitychange');
  await flushMicrotasks();
  assert.equal(wakeLock.requests.length, 1, 'should not re-acquire while hidden');

  // Returning to visible re-acquires wake lock
  doc.visibilityState = 'visible';
  doc.dispatch('visibilitychange');
  await flushMicrotasks();
  assert.equal(wakeLock.requests.length, 2);
  assert.equal(wakeLock.sentinels.length, 2);

  // Releasing guard releases the re-acquired sentinel
  guard.release();
  await flushMicrotasks();
  assert.equal(wakeLock.sentinels[1].releaseCalls, 1);
});

test('reset() cleans up immediately from any active count and releases late-resolving wake lock', async () => {
  const { win, doc, nav, wakeLock } = createEnv({ deferred: true });
  const guard = new TransferGuard({ win, doc, nav });

  guard.acquire();
  guard.acquire();
  assert.equal(guard.isActive(), true);
  assert.equal(wakeLock.pendingResolvers.length, 1);

  // Reset before the wakeLock.request promise settles
  guard.reset();
  assert.equal(guard.isActive(), false);
  assert.equal(win.listenerCount('beforeunload'), 0);
  assert.equal(doc.listenerCount('visibilitychange'), 0);

  // Now the deferred wakeLock.request resolves -> must be immediately released
  const lateSentinel = wakeLock.pendingResolvers[0]();
  await flushMicrotasks();
  assert.equal(lateSentinel.releaseCalls, 1, 'late-resolving sentinel must not leak');
});

test('fallback when navigator.wakeLock is unavailable keeps beforeunload active', () => {
  const { win, doc, nav } = createEnv(null);
  const guard = new TransferGuard({ win, doc, nav });

  guard.acquire();
  assert.equal(guard.isActive(), true);
  assert.equal(win.listenerCount('beforeunload'), 1);

  let prevented = false;
  const event = { returnValue: undefined, preventDefault() { prevented = true; } };
  win.dispatch('beforeunload', event);
  assert.equal(prevented, true);
  assert.equal(event.returnValue, '');

  guard.release();
  assert.equal(guard.isActive(), false);
  assert.equal(win.listenerCount('beforeunload'), 0);
});

test('fallback when wakeLock.request or sentinel.release rejects catches errors and keeps beforeunload active', async () => {
  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));

  try {
    // Case 1: wakeLock.request rejects
    const env1 = createEnv({ failRequest: true });
    const guard1 = new TransferGuard(env1);
    guard1.acquire();
    await flushMicrotasks();

    assert.equal(guard1.isActive(), true);
    assert.equal(env1.win.listenerCount('beforeunload'), 1);
    assert.ok(warnings.some((w) => w.includes('TransferGuard')), 'rejection should be logged');

    guard1.release();
    assert.equal(env1.win.listenerCount('beforeunload'), 0);

    // Case 2: sentinel.release rejects
    warnings.length = 0;
    const env2 = createEnv({ failRelease: true });
    const guard2 = new TransferGuard(env2);
    guard2.acquire();
    await flushMicrotasks();
    guard2.release();
    await flushMicrotasks();

    assert.equal(guard2.isActive(), false);
    assert.ok(warnings.some((w) => w.includes('TransferGuard')), 'release failure should be logged');
  } finally {
    console.warn = origWarn;
  }
});

test('default constructor uses globalThis window/document/navigator stubs', async () => {
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevNav = globalThis.navigator;
  const { win, doc, nav, wakeLock } = createEnv();

  globalThis.window = win;
  globalThis.document = doc;
  Object.defineProperty(globalThis, 'navigator', { value: nav, configurable: true, writable: true });

  try {
    const guard = new TransferGuard();
    guard.acquire();
    await flushMicrotasks();
    assert.equal(guard.isActive(), true);
    assert.equal(win.listenerCount('beforeunload'), 1);
    assert.deepEqual(wakeLock.requests, ['screen']);

    guard.release();
    await flushMicrotasks();
    assert.equal(guard.isActive(), false);
    assert.equal(win.listenerCount('beforeunload'), 0);
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    Object.defineProperty(globalThis, 'navigator', { value: prevNav, configurable: true, writable: true });
  }
});

test('WebRTCManager receive cancellation drains activeTransfers and peer authorizedIncoming', () => {
  const sent = [];
  const ctx = {
    activeTransfers: new Map([
      ['file-rx-1', { peerId: 'peerA', direction: 'receive', cancelled: false }],
      ['file-tx-1', { peerId: 'peerB', direction: 'send', cancelled: false }]
    ]),
    incomingTransfers: new Map([
      ['peerA', { fileId: 'file-rx-1', useIdb: false }]
    ]),
    authorizedIncoming: new Map([
      ['file-rx-2', { peerId: 'peerA', name: 'b.txt' }],
      ['file-other', { peerId: 'peerB', name: 'c.txt' }]
    ]),
    pendingFileRequests: new Map(),
    dataChannels: new Map(),
    signaling: { send: (m) => sent.push(m) },
    _clearAuthorizedIncomingForPeer: WebRTCManager.prototype._clearAuthorizedIncomingForPeer
  };

  WebRTCManager.prototype.cancelTransfer.call(ctx, 'file-rx-1', 'peerA', 'user');

  assert.equal(ctx.activeTransfers.has('file-rx-1'), false, 'cancelled receive should be removed from activeTransfers');
  assert.equal(ctx.activeTransfers.has('file-tx-1'), true, 'other peer transfer should remain');
  assert.equal(ctx.incomingTransfers.has('peerA'), false);
  assert.equal(ctx.authorizedIncoming.has('file-rx-2'), false, 'remaining batch items for cancelled peer should clear');
  assert.equal(ctx.authorizedIncoming.has('file-other'), true, 'other peer authorizations must remain');
});
