/**
 * CloudDrop - IndexedDB 分块存储
 * 接收大文件时把分块写入 IndexedDB 而非驻留内存，避免手机 OOM。
 * 不支持 IndexedDB 的环境（如隐私模式异常）自动回退到内存数组。
 */

import { TRANSFER } from './config.js';

const DB_NAME = 'clouddrop-chunks';
const DB_VERSION = 1;
const STORE = 'chunks';

let dbPromise = null;
const pendingBatches = new Map(); // fileId -> { entries: Map<number, Uint8Array>, bytes: number }
const inFlightFlushes = new Map(); // fileId -> Promise<void>

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    try {
      if (typeof indexedDB === 'undefined') {
        reject(new Error('IndexedDB not supported'));
        return;
      }
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) {
          db.createObjectStore(STORE); // key: `${fileId}:${paddedIndex}`
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
    } catch (e) {
      reject(e);
    }
  }).catch((err) => {
    dbPromise = null;
    throw err;
  });
  return dbPromise;
}

/** 固定宽度索引，保证字符串排序与数字顺序一致 */
function chunkKey(fileId, index) {
  return `${fileId}:${String(index).padStart(10, '0')}`;
}

function getByteLength(data) {
  if (!data) return 0;
  if (typeof data.byteLength === 'number') return data.byteLength;
  if (typeof data.size === 'number') return data.size;
  return 0;
}

/** 打开 relaxed 持久化写事务，不支持 options 参数的环境自动降级为双参数调用 */
function openReadWriteTx(db) {
  try {
    return db.transaction(STORE, 'readwrite', { durability: 'relaxed' });
  } catch (e) {
    return db.transaction(STORE, 'readwrite');
  }
}

async function writeBatch(fileId, entries) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    try {
      const tx = openReadWriteTx(db);
      const store = tx.objectStore(STORE);
      for (const [index, data] of entries) {
        store.put(data, chunkKey(fileId, index));
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('chunk batch put failed'));
      tx.onabort = () => reject(tx.error || new Error('chunk batch put aborted'));
    } catch (e) {
      reject(e);
    }
  });
}

export const chunkStore = {
  /** 检测 IndexedDB 是否可用 */
  async isAvailable() {
    try {
      await openDb();
      return true;
    } catch (e) {
      console.warn('[ChunkStore] IndexedDB unavailable, falling back to memory:', e.message);
      return false;
    }
  },

  /** 缓冲写入一个分块，达到批次上限时单事务批量落盘 */
  async putChunk(fileId, index, data) {
    let batch = pendingBatches.get(fileId);
    if (!batch) {
      batch = { entries: new Map(), bytes: 0 };
      pendingBatches.set(fileId, batch);
    }
    const prev = batch.entries.get(index);
    if (prev) {
      batch.bytes -= getByteLength(prev);
    }
    batch.entries.set(index, data);
    batch.bytes += getByteLength(data);

    if (batch.entries.size >= TRANSFER.IDB_BATCH_CHUNKS || batch.bytes >= TRANSFER.IDB_BATCH_BYTES) {
      await this.flush(fileId);
    }
  },

  /** 将某文件尚未落盘的缓冲分块一次性提交到 IndexedDB */
  async flush(fileId) {
    const prev = inFlightFlushes.get(fileId);
    if (prev) {
      await prev;
    }

    const batch = pendingBatches.get(fileId);
    if (!batch || batch.entries.size === 0) {
      pendingBatches.delete(fileId);
      return;
    }
    pendingBatches.delete(fileId);

    const flushPromise = writeBatch(fileId, batch.entries);
    inFlightFlushes.set(fileId, flushPromise);
    try {
      await flushPromise;
    } finally {
      if (inFlightFlushes.get(fileId) === flushPromise) {
        inFlightFlushes.delete(fileId);
      }
    }
  },

  /** 按序读取全部已存分块（先落盘未提交缓冲，再单事务 range getAll） */
  async getAllChunks(fileId) {
    await this.flush(fileId);
    const db = await openDb();
    return new Promise((resolve, reject) => {
      try {
        const tx = db.transaction(STORE, 'readonly');
        const range = IDBKeyRange.bound(`${fileId}:`, `${fileId}:\uffff`);
        const req = tx.objectStore(STORE).getAll(range);
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => reject(req.error || new Error('chunk getAll failed'));
      } catch (e) {
        reject(e);
      }
    });
  },

  /** 删除某文件的全部分块（先丢弃未提交缓冲，完成/取消/失败后清理，fire-and-forget 安全） */
  async deleteFile(fileId) {
    pendingBatches.delete(fileId);
    const prev = inFlightFlushes.get(fileId);
    if (prev) {
      await prev.catch(() => {});
    }
    pendingBatches.delete(fileId);

    try {
      const db = await openDb();
      await new Promise((resolve) => {
        try {
          const tx = openReadWriteTx(db);
          const range = IDBKeyRange.bound(`${fileId}:`, `${fileId}:\uffff`);
          tx.objectStore(STORE).delete(range);
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve(); // 清理失败不影响主流程
          tx.onabort = () => resolve();
        } catch (e) {
          resolve();
        }
      });
    } catch (e) {
      // 忽略：数据库不可用
    }
  },

  /** 启动时清空整个分块库（上次会话中断的残留，防配额被反复中断吃满） */
  async pruneAll() {
    pendingBatches.clear();
    try {
      const db = await openDb();
      await new Promise((resolve) => {
        try {
          const tx = openReadWriteTx(db);
          tx.objectStore(STORE).clear();
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
          tx.onabort = () => resolve();
        } catch (e) {
          resolve();
        }
      });
    } catch (e) {
      // 忽略：数据库不可用
    }
  }
};
