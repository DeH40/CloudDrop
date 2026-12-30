/**
 * CloudDrop - Active Transfer Guard
 *
 * Reference-counted Screen Wake Lock + beforeunload guard that keeps the
 * device awake and warns before closing/reloading while any file transfer
 * is active, then cleans up immediately when all transfers end.
 */

export class TransferGuard {
  constructor({ win, doc, nav } = {}) {
    this._win = win !== undefined ? win : (typeof window !== 'undefined' ? window : null);
    this._doc = doc !== undefined ? doc : (typeof document !== 'undefined' ? document : null);
    this._nav = nav !== undefined ? nav : (typeof navigator !== 'undefined' ? navigator : null);

    this._activeCount = 0;
    this._wakeLock = null;
    this._wakeLockPending = false;
    this._listenersAttached = false;
    this._generation = 0;

    this._onBeforeUnload = (event) => {
      if (this._activeCount <= 0) return;
      if (event && typeof event.preventDefault === 'function') {
        event.preventDefault();
      }
      if (event) {
        event.returnValue = '';
      }
      return '';
    };

    this._onVisibilityChange = () => {
      if (this._activeCount <= 0) return;
      if (this._doc && this._doc.visibilityState === 'visible' && !this._wakeLock && !this._wakeLockPending) {
        this._requestWakeLock();
      }
    };
  }

  /**
   * Whether at least one transfer is currently guarded.
   * @returns {boolean}
   */
  isActive() {
    return this._activeCount > 0;
  }

  /**
   * Increment active transfer count. On 0 -> 1, attach unload/visibility
   * listeners and request a screen wake lock.
   */
  acquire() {
    this._activeCount += 1;
    if (this._activeCount === 1) {
      this._generation += 1;
      this._attachListeners();
      this._requestWakeLock();
    }
  }

  /**
   * Decrement active transfer count (clamped at 0). On 1 -> 0, detach
   * listeners and release any held wake lock.
   */
  release() {
    if (this._activeCount <= 0) {
      this._activeCount = 0;
      return;
    }
    this._activeCount -= 1;
    if (this._activeCount === 0) {
      this._generation += 1;
      this._detachListeners();
      this._releaseWakeLock();
    }
  }

  /**
   * Immediately clear all active transfer references, detach listeners,
   * and release any held wake lock.
   */
  reset() {
    this._activeCount = 0;
    this._generation += 1;
    this._wakeLockPending = false;
    this._detachListeners();
    this._releaseWakeLock();
  }

  _attachListeners() {
    if (this._listenersAttached) return;
    this._win?.addEventListener?.('beforeunload', this._onBeforeUnload);
    this._doc?.addEventListener?.('visibilitychange', this._onVisibilityChange);
    this._listenersAttached = true;
  }

  _detachListeners() {
    if (!this._listenersAttached) return;
    this._win?.removeEventListener?.('beforeunload', this._onBeforeUnload);
    this._doc?.removeEventListener?.('visibilitychange', this._onVisibilityChange);
    this._listenersAttached = false;
  }

  _requestWakeLock() {
    const wakeLockApi = this._nav?.wakeLock;
    if (!wakeLockApi || typeof wakeLockApi.request !== 'function') {
      return;
    }

    const generation = this._generation;
    this._wakeLockPending = true;

    let requestPromise;
    try {
      requestPromise = Promise.resolve(wakeLockApi.request('screen'));
    } catch (err) {
      this._wakeLockPending = false;
      console.warn('[TransferGuard] Failed to request screen wake lock:', err);
      return;
    }

    requestPromise.then((sentinel) => {
      if (generation === this._generation) {
        this._wakeLockPending = false;
      }

      if (!sentinel) return;

      // Guard was released or reset while request was in flight
      if (this._activeCount <= 0 || generation !== this._generation) {
        this._releaseSentinel(sentinel);
        return;
      }

      this._wakeLock = sentinel;
      if (typeof sentinel.addEventListener === 'function') {
        sentinel.addEventListener('release', () => {
          if (this._wakeLock === sentinel) {
            this._wakeLock = null;
          }
        });
      }
    }).catch((err) => {
      if (generation === this._generation) {
        this._wakeLockPending = false;
      }
      console.warn('[TransferGuard] Failed to acquire screen wake lock:', err);
    });
  }

  _releaseWakeLock() {
    const sentinel = this._wakeLock;
    this._wakeLock = null;
    this._wakeLockPending = false;
    if (sentinel) {
      this._releaseSentinel(sentinel);
    }
  }

  _releaseSentinel(sentinel) {
    if (!sentinel || typeof sentinel.release !== 'function') return;
    try {
      Promise.resolve(sentinel.release()).catch((err) => {
        console.warn('[TransferGuard] Failed to release screen wake lock:', err);
      });
    } catch (err) {
      console.warn('[TransferGuard] Failed to release screen wake lock:', err);
    }
  }
}
