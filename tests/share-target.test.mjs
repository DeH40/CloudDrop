/**
 * CloudDrop - PWA Share Target & OS File Sharing unit tests
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = path.resolve(import.meta.dirname, '..');

// ---- Minimal in-memory IndexedDB stub ----
function createIndexedDbStub() {
  const databases = new Map();

  return {
    _databases: databases,
    open(name) {
      const req = {
        result: null,
        error: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
      };
      queueMicrotask(() => {
        let isNew = false;
        let db = databases.get(name);
        if (!db) {
          isNew = true;
          const stores = new Map();
          db = {
            _stores: stores,
            objectStoreNames: {
              contains: (storeName) => stores.has(storeName),
            },
            createObjectStore(storeName) {
              const map = new Map();
              stores.set(storeName, map);
              return map;
            },
            transaction(storeName) {
              const map = stores.get(storeName);
              const tx = {
                error: null,
                oncomplete: null,
                onerror: null,
                objectStore() {
                  return {
                    clear() {
                      map.clear();
                    },
                    put(value, key) {
                      map.set(key, value);
                    },
                    getAll() {
                      const getReq = {
                        result: null,
                        error: null,
                        onsuccess: null,
                        onerror: null,
                      };
                      queueMicrotask(() => {
                        getReq.result = Array.from(map.values());
                        getReq.onsuccess?.();
                      });
                      return getReq;
                    },
                  };
                },
              };
              queueMicrotask(() => tx.oncomplete?.());
              return tx;
            },
          };
          databases.set(name, db);
        }
        req.result = db;
        if (isNew && typeof req.onupgradeneeded === 'function') {
          req.onupgradeneeded();
        }
        req.onsuccess?.();
      });
      return req;
    },
  };
}

test('manifest.json declares POST multipart/form-data share_target and focus-existing launch_handler', () => {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(ROOT, 'public/manifest.json'), 'utf8'),
  );
  assert.deepEqual(manifest.launch_handler, { client_mode: 'focus-existing' });
  assert.equal(manifest.share_target.action, '/share-target');
  assert.equal(manifest.share_target.method, 'POST');
  assert.equal(manifest.share_target.enctype, 'multipart/form-data');
  assert.deepEqual(manifest.share_target.params.files, [
    { name: 'files', accept: ['*/*'] },
  ]);
});

test('shareStore saves, retrieves, clears, and prunes expired staged files', async () => {
  const prevIdb = globalThis.indexedDB;
  globalThis.indexedDB = createIndexedDbStub();

  try {
    const { shareStore, STAGED_SHARE_TTL_MS, _resetDbCache } = await import(
      '../public/js/shareStore.js'
    );
    _resetDbCache();

    const fileA = new File(['hello'], 'report-q4.pdf', {
      type: 'application/pdf',
    });
    const fileB = new File(['img-bytes'], 'receipt.jpg', {
      type: 'image/jpeg',
    });
    const baseTime = 1_700_000_000_000;

    await shareStore.saveFiles([fileA, fileB], baseTime);
    const loaded = await shareStore.getFiles(baseTime + 1000);
    assert.equal(loaded.length, 2);
    assert.equal(loaded[0].name, 'report-q4.pdf');
    assert.equal(loaded[1].name, 'receipt.jpg');

    // Expired entries should be pruned and return empty
    const pruned = await shareStore.pruneExpired(
      STAGED_SHARE_TTL_MS,
      baseTime + STAGED_SHARE_TTL_MS + 1,
    );
    assert.equal(pruned, true);
    const afterPrune = await shareStore.getFiles(
      baseTime + STAGED_SHARE_TTL_MS + 2,
    );
    assert.deepEqual(afterPrune, []);

    // Save again and clear explicitly
    await shareStore.saveFiles([fileA], baseTime);
    await shareStore.clear();
    assert.deepEqual(await shareStore.getFiles(baseTime + 500), []);
  } finally {
    globalThis.indexedDB = prevIdb;
  }
});

test('sw.js intercepts POST /share-target, stages files in IndexedDB, and redirects 303 to /?share_target=files', async () => {
  const swSource = fs.readFileSync(path.join(ROOT, 'public/sw.js'), 'utf8');
  const idbStub = createIndexedDbStub();
  const listeners = new Map();

  const sandbox = {
    URL,
    Response,
    FormData,
    File,
    Blob,
    indexedDB: idbStub,
    console,
    self: {
      location: { origin: 'https://clouddrop.example' },
      skipWaiting() {},
      clients: { claim: () => Promise.resolve() },
      addEventListener(type, fn) {
        listeners.set(type, fn);
      },
    },
  };
  vm.runInNewContext(swSource, sandbox, { filename: 'public/sw.js' });

  const fetchHandler = listeners.get('fetch');
  assert.equal(typeof fetchHandler, 'function');

  // Non-share-target requests (GET, /api/*, /ws) must NOT be intercepted
  for (const req of [
    { method: 'GET', url: 'https://clouddrop.example/' },
    { method: 'GET', url: 'https://clouddrop.example/api/ice-servers' },
    { method: 'POST', url: 'https://clouddrop.example/api/other' },
  ]) {
    let responded = false;
    fetchHandler({
      request: req,
      respondWith() {
        responded = true;
      },
    });
    assert.equal(
      responded,
      false,
      `Should not intercept ${req.method} ${req.url}`,
    );
  }

  // POST /share-target with multipart files must stage them and return 303 redirect
  const form = new FormData();
  form.append(
    'files',
    new File(['pdf-content'], 'report-q4.pdf', { type: 'application/pdf' }),
  );
  form.append(
    'files',
    new File(['jpg-content'], 'receipt.jpg', { type: 'image/jpeg' }),
  );

  let responsePromise = null;
  fetchHandler({
    request: {
      method: 'POST',
      url: 'https://clouddrop.example/share-target',
      formData: async () => form,
    },
    respondWith(p) {
      responsePromise = p;
    },
  });

  assert.ok(responsePromise, 'POST /share-target must call event.respondWith');
  const res = await responsePromise;
  assert.equal(res.status, 303);
  assert.equal(
    res.headers.get('location'),
    'https://clouddrop.example/?share_target=files',
  );

  const db = idbStub._databases.get('clouddrop-share-target');
  assert.ok(db, 'IndexedDB database should be created');
  const records = Array.from(db._stores.get('staged-files').values());
  assert.equal(records.length, 2);
  assert.equal(records[0].file.name, 'report-q4.pdf');
  assert.equal(records[1].file.name, 'receipt.jpg');
});

test('all 9 locale files define download.shareFile and stagedShare keys', () => {
  const localesDir = path.join(ROOT, 'public/locales');
  const files = fs
    .readdirSync(localesDir)
    .filter((f) => f.endsWith('.json'))
    .sort();
  assert.equal(files.length, 9);

  for (const file of files) {
    const json = JSON.parse(
      fs.readFileSync(path.join(localesDir, file), 'utf8'),
    );
    assert.equal(
      typeof json.download?.shareFile,
      'string',
      `${file} missing download.shareFile`,
    );
    assert.ok(
      json.download.shareFile.length > 0,
      `${file} empty download.shareFile`,
    );
    assert.equal(
      typeof json.stagedShare?.ariaLabel,
      'string',
      `${file} missing stagedShare.ariaLabel`,
    );
    assert.equal(
      typeof json.stagedShare?.title?.other,
      'string',
      `${file} missing stagedShare.title.other`,
    );
    assert.equal(
      typeof json.stagedShare?.subtitle,
      'string',
      `${file} missing stagedShare.subtitle`,
    );
    assert.equal(
      typeof json.stagedShare?.clear,
      'string',
      `${file} missing stagedShare.clear`,
    );
    assert.equal(
      typeof json.stagedShare?.moreFiles,
      'string',
      `${file} missing stagedShare.moreFiles`,
    );
  }
});

test('index.html includes stagedFilesBanner and hidden shareFileBtn without inline handlers', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
  assert.match(html, /id="stagedFilesBanner"[^>]*hidden/);
  assert.match(html, /id="clearStagedFilesBtn"/);
  assert.match(html, /id="shareFileBtn"[^>]*hidden/);
  assert.doesNotMatch(
    html,
    /onclick=/i,
    'Must not introduce inline event handlers (CSP script-src self)',
  );
});
