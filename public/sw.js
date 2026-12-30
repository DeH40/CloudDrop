/**
 * CloudDrop - Service Worker
 * Lightweight PWA service worker for Web Share Target (POST /share-target).
 * Does not intercept GET, API, or WebSocket traffic so signaling stays live.
 */

const SHARE_DB_NAME = 'clouddrop-share-target';
const SHARE_DB_VERSION = 1;
const SHARE_STORE_NAME = 'staged-files';

function openShareDb() {
  return new Promise((resolve, reject) => {
    try {
      const req = indexedDB.open(SHARE_DB_NAME, SHARE_DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(SHARE_STORE_NAME)) {
          db.createObjectStore(SHARE_STORE_NAME);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
    } catch (e) {
      reject(e);
    }
  });
}

async function storeSharedFiles(files) {
  const db = await openShareDb();
  const now = Date.now();
  return new Promise((resolve, reject) => {
    try {
      const tx = db.transaction(SHARE_STORE_NAME, 'readwrite');
      const store = tx.objectStore(SHARE_STORE_NAME);
      store.clear();
      files.forEach((file, index) => {
        store.put({ file, createdAt: now }, index);
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('Failed to store shared files'));
    } catch (e) {
      reject(e);
    }
  });
}

function isFileLike(value) {
  return Boolean(
    value &&
    typeof value === 'object' &&
    typeof value.arrayBuffer === 'function' &&
    typeof value.size === 'number'
  );
}

async function handleShareTarget(request) {
  try {
    const formData = await request.formData();
    let files = formData.getAll('files').filter(isFileLike);

    if (files.length === 0) {
      files = Array.from(formData.values()).filter(isFileLike);
    }

    if (files.length > 0) {
      await storeSharedFiles(files);
      return Response.redirect(new URL('/?share_target=files', self.location.origin).href, 303);
    }
  } catch (err) {
    console.error('[SW] Failed to handle share target:', err);
  }

  return Response.redirect(new URL('/', self.location.origin).href, 303);
}

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'POST') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.pathname !== '/share-target') return;

  event.respondWith(handleShareTarget(request));
});
