/**
 * CloudDrop - IndexedDB storage for PWA Share Target staged files
 * Mirrors the lightweight IndexedDB pattern in chunkStore.js.
 */

const DB_NAME = 'clouddrop-share-target';
const DB_VERSION = 1;
const STORE = 'staged-files';

export const STAGED_SHARE_TTL_MS = 10 * 60 * 1000; // 10 minutes

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) {
          db.createObjectStore(STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => {
        dbPromise = null;
        reject(req.error || new Error('IndexedDB open failed'));
      };
    } catch (e) {
      dbPromise = null;
      reject(e);
    }
  });
  return dbPromise;
}

/** Reset cached DB promise (used in tests) */
export function _resetDbCache() {
  dbPromise = null;
}

function isFileRecord(record) {
  return Boolean(
    record?.file &&
      typeof record.file === 'object' &&
      typeof record.file.size === 'number',
  );
}

export const shareStore = {
  /** Save staged files (replaces any previously staged entries) */
  async saveFiles(files, now = Date.now()) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      try {
        const tx = db.transaction(STORE, 'readwrite');
        const store = tx.objectStore(STORE);
        store.clear();
        files.forEach((file, index) => {
          store.put({ file, createdAt: now }, index);
        });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error('share save failed'));
      } catch (e) {
        reject(e);
      }
    });
  },

  /** Read non-expired staged files from IndexedDB */
  async getFiles(now = Date.now(), ttlMs = STAGED_SHARE_TTL_MS) {
    try {
      const db = await openDb();
      const records = await new Promise((resolve, reject) => {
        try {
          const tx = db.transaction(STORE, 'readonly');
          const req = tx.objectStore(STORE).getAll();
          req.onsuccess = () => resolve(req.result || []);
          req.onerror = () =>
            reject(req.error || new Error('share getAll failed'));
        } catch (e) {
          reject(e);
        }
      });

      if (!records.length) return [];

      const valid = [];
      let hasExpired = false;
      for (const record of records) {
        if (!isFileRecord(record)) {
          hasExpired = true;
          continue;
        }
        const createdAt =
          typeof record.createdAt === 'number' ? record.createdAt : 0;
        if (now - createdAt > ttlMs) {
          hasExpired = true;
          continue;
        }
        valid.push(record.file);
      }

      if (hasExpired && valid.length === 0) {
        await this.clear();
      }

      return valid;
    } catch (_e) {
      return [];
    }
  },

  /** Delete all staged share entries (fire-and-forget safe) */
  async clear() {
    try {
      const db = await openDb();
      await new Promise((resolve) => {
        try {
          const tx = db.transaction(STORE, 'readwrite');
          tx.objectStore(STORE).clear();
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
        } catch (_e) {
          resolve();
        }
      });
    } catch (_e) {
      // Ignore if IndexedDB is unavailable
    }
  },

  /** Prune expired staged entries on startup to avoid mobile storage quota leaks */
  async pruneExpired(ttlMs = STAGED_SHARE_TTL_MS, now = Date.now()) {
    try {
      const db = await openDb();
      const records = await new Promise((resolve, reject) => {
        try {
          const tx = db.transaction(STORE, 'readonly');
          const req = tx.objectStore(STORE).getAll();
          req.onsuccess = () => resolve(req.result || []);
          req.onerror = () =>
            reject(req.error || new Error('share prune read failed'));
        } catch (e) {
          reject(e);
        }
      });

      if (!records.length) return false;

      const allExpired = records.every((record) => {
        if (!isFileRecord(record)) return true;
        const createdAt =
          typeof record.createdAt === 'number' ? record.createdAt : 0;
        return now - createdAt > ttlMs;
      });

      if (allExpired) {
        await this.clear();
        return true;
      }
      return false;
    } catch (_e) {
      return false;
    }
  },
};
