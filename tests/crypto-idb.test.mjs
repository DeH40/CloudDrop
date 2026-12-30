/**
 * CloudDrop - CryptoManager IndexedDB 并发去重测试（独立进程确保 openIdentityDb 初始状态干净）
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

let openCalls = 0;
let getCalls = 0;
let putCalls = 0;
const store = new Map();

globalThis.indexedDB = {
  open() {
    openCalls++;
    const req = {};
    const db = {
      objectStoreNames: { contains: () => true },
      createObjectStore() {},
      transaction(_name, _mode) {
        const tx = {
          oncomplete: null,
          onerror: null,
          objectStore() {
            return {
              get(key) {
                getCalls++;
                const getReq = {};
                setTimeout(() => {
                  getReq.result = store.get(key) ?? null;
                  getReq.onsuccess?.();
                }, 15);
                return getReq;
              },
              put(val, key) {
                putCalls++;
                store.set(key, val);
                setTimeout(() => {
                  tx.oncomplete?.();
                }, 5);
              },
            };
          },
        };
        return tx;
      },
    };
    setTimeout(() => {
      req.result = db;
      req.onsuccess?.();
    }, 15);
    return req;
  },
};

const { CryptoManager } = await import('../public/js/crypto.js');

test('并发 getOrCreateIdentityKeyPair 与 getDevicePublicKey 仅打开一次 IndexedDB 并复用单次查询与 SPKI 缓存', async () => {
  const cm = new CryptoManager();

  const [kp1, kp2, pk1, pk2] = await Promise.all([
    cm.getOrCreateIdentityKeyPair(),
    cm.getOrCreateIdentityKeyPair(),
    cm.getDevicePublicKey(),
    cm.getDevicePublicKey(),
  ]);

  assert.equal(openCalls, 1, 'indexedDB.open must be called at most once');
  assert.equal(
    getCalls,
    1,
    'IndexedDB get must be called only once across concurrent callers',
  );
  assert.equal(
    putCalls,
    1,
    'IndexedDB put must be called only once when creating a new identity',
  );
  assert.equal(kp1, kp2);
  assert.equal(pk1, pk2);
  assert.equal(cm.getCachedDevicePublicKey(), pk1);
  assert.equal(cm.isIdentityPersistent(), true);

  // Subsequent instance reading the already-stored key still reuses openIdentityDb (no extra open)
  const cm2 = new CryptoManager();
  const [r1, r2] = await Promise.all([
    cm2.getDevicePublicKey(),
    cm2.getDevicePublicKey(),
  ]);
  assert.equal(openCalls, 1, 'indexedDB.open remains cached at 1 call');
  assert.equal(
    getCalls,
    2,
    'second instance performs only one get for concurrent callers',
  );
  assert.equal(putCalls, 1, 'existing stored key should not trigger put');
  assert.equal(r1, pk1);
  assert.equal(r2, pk1);
});
