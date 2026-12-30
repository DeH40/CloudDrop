/**
 * CloudDrop - Unit tests for recursive folder batch transfer
 *
 * Covers:
 * - Path sanitization (traversal, slashes, backslashes, drive prefixes, control chars)
 * - Recursive drop traversal via webkitGetAsEntry() + multi-batch readEntries()
 * - Store-mode ZIP archive creation & integrity (CRC-32, UTF-8, nested paths, empty files)
 * - FolderBatchCollector accumulation & cancellation cleanup
 * - WebRTCManager.sendFiles / _requestFileTransferBatch metadata (folder vs flat)
 * - ui.createPeerCard (folder picker button) & ui.updateReceiveModal (folder summary + 50-entry cap)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// ---- Minimal DOM stub for ui.js / webrtc.js ----
function escapeText(str) {
  return String(str)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

class MockElement {
  constructor(tag = 'div', id = '') {
    this.tagName = tag.toUpperCase();
    this.id = id;
    this._classes = new Set();
    this.children = [];
    this.dataset = {};
    this.attributes = {};
    this.title = '';
    this.type = '';
    this.hidden = false;
    this.style = {};
    this._textContent = '';
    this._rawInnerHTML = null;
    this.classList = {
      add: (...cls) => { for (const c of cls) this._classes.add(c); },
      remove: (...cls) => { for (const c of cls) this._classes.delete(c); },
      contains: (c) => this._classes.has(c),
      toggle: (c, on) => {
        if (on === undefined) {
          if (this._classes.has(c)) { this._classes.delete(c); return false; }
          this._classes.add(c); return true;
        }
        on ? this._classes.add(c) : this._classes.delete(c);
        return Boolean(on);
      }
    };
  }

  setAttribute(k, v) { this.attributes[k] = String(v); }
  getAttribute(k) { return this.attributes[k] ?? null; }

  get className() { return Array.from(this._classes).join(' '); }
  set className(val) {
    this._classes = new Set(String(val || '').trim().split(/\s+/).filter(Boolean));
  }

  get textContent() {
    if (this.children.length > 0) return this.children.map(c => c.textContent).join('');
    return this._textContent;
  }
  set textContent(val) {
    this.children = [];
    this._rawInnerHTML = null;
    this._textContent = val == null ? '' : String(val);
  }

  get innerHTML() {
    if (this._rawInnerHTML !== null) return this._rawInnerHTML;
    if (this.children.length > 0) return this.children.map(c => c.outerHTML).join('');
    return escapeText(this._textContent);
  }
  set innerHTML(val) {
    this.children = [];
    this._textContent = '';
    this._rawInnerHTML = String(val);
  }

  get outerHTML() {
    const tag = this.tagName.toLowerCase();
    return `<${tag}>${this.innerHTML}</${tag}>`;
  }

  appendChild(child) {
    this._rawInnerHTML = null;
    this.children.push(child);
    return child;
  }

  querySelector(selector) {
    if (selector.startsWith('.')) {
      const cls = selector.slice(1);
      for (const child of this.children) {
        if (child.classList.contains(cls)) return child;
        const found = child.querySelector(selector);
        if (found) return found;
      }
    }
    const attrMatch = selector.match(/^\[data-([a-z-]+)="([^"]+)"\]$/);
    if (attrMatch) {
      const key = attrMatch[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      const val = attrMatch[2];
      for (const child of this.children) {
        if (child.dataset[key] === val) return child;
        const found = child.querySelector(selector);
        if (found) return found;
      }
    }
    return null;
  }

  querySelectorAll() { return []; }
}

const byId = new Map();
for (const id of [
  'receiveModalTitle',
  'senderName',
  'senderDeviceInfo',
  'senderAvatar',
  'receiveFileName',
  'receiveFileSize',
  'receiveFileType',
  'fileIconLarge',
  'receiveModeBadge',
  'receiveFolderTreeContainer',
  'receiveFolderTreeToggle',
  'receiveFolderTreeLabel',
  'receiveFolderTreeBody',
  'receiveFolderTreeList',
  'receiveFolderTreeMore'
]) {
  byId.set(id, new MockElement('div', id));
}

globalThis.document = {
  body: { style: {} },
  createElement: (tag) => new MockElement(tag),
  getElementById: (id) => byId.get(id) || null,
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener: () => {}
};

const {
  sanitizeRelativePath,
  sanitizeFolderName,
  attachRelativePath,
  getFileRelativePath,
  extractRootFolder,
  formatDisplayRelativePath,
  countSubfolders,
  extractDroppedFiles,
  createStoreZip,
  FolderBatchCollector
} = await import('../public/js/folder.js');

const ui = await import('../public/js/ui.js');
const { WebRTCManager } = await import('../public/js/webrtc.js');

// ============================================================================
// 1. Path Sanitization & Root Folder Extraction
// ============================================================================

test('sanitizeRelativePath strips traversal segments, slashes, backslashes, drive prefixes, and control chars', () => {
  assert.equal(sanitizeRelativePath('/design-assets/icons/logo.svg'), 'design-assets/icons/logo.svg');
  assert.equal(sanitizeRelativePath('design-assets\\icons\\logo.svg'), 'design-assets/icons/logo.svg');
  assert.equal(sanitizeRelativePath('../../etc/passwd'), 'etc/passwd');
  assert.equal(sanitizeRelativePath('a/./b/../c//d.txt'), 'a/b/c/d.txt');
  assert.equal(sanitizeRelativePath('C:\\Users\\demo\\file.txt'), 'Users/demo/file.txt');
  assert.equal(sanitizeRelativePath('foo\x00bar/baz\n.txt'), 'foobar/baz.txt');
  assert.equal(sanitizeRelativePath('/../../..'), '');
  assert.equal(sanitizeRelativePath(''), '');
  assert.equal(sanitizeRelativePath(null), '');
});

test('sanitizeFolderName produces a single safe directory name', () => {
  assert.equal(sanitizeFolderName('design-assets'), 'design-assets');
  assert.equal(sanitizeFolderName('../../evil/folder'), 'evil');
  assert.equal(sanitizeFolderName('/../..', 'fallback'), 'fallback');
});

test('extractRootFolder detects common root, mixed folders, and flat files', () => {
  assert.equal(
    extractRootFolder([
      { relativePath: 'design-assets/icons/logo.svg' },
      { relativePath: 'design-assets/photos/hero.png' }
    ]),
    'design-assets'
  );

  assert.equal(
    extractRootFolder([
      { relativePath: 'folder-a/a.txt' },
      { relativePath: 'folder-b/b.txt' }
    ]),
    'shared-folder'
  );

  assert.equal(
    extractRootFolder([{ name: 'a.txt' }, { name: 'b.txt' }]),
    null
  );
});

test('formatDisplayRelativePath and countSubfolders work cleanly', () => {
  assert.equal(formatDisplayRelativePath('design-assets/icons/logo.svg', 'design-assets'), 'icons/logo.svg');
  assert.equal(formatDisplayRelativePath('other/file.txt', 'design-assets'), 'other/file.txt');
  assert.equal(
    countSubfolders([
      { relativePath: 'design-assets/icons/a.svg' },
      { relativePath: 'design-assets/icons/b.svg' },
      { relativePath: 'design-assets/photos/hero.png' },
      { relativePath: 'design-assets/readme.md' }
    ], 'design-assets'),
    2
  );
});

// ============================================================================
// 2. Recursive Drag-and-Drop Traversal
// ============================================================================

function makeMockFile(name, content = 'hello') {
  const f = new Blob([content], { type: 'text/plain' });
  f.name = name;
  return f;
}

function makeFileEntry(name, fullPath, content = 'data') {
  return {
    isFile: true,
    isDirectory: false,
    name,
    fullPath,
    file: (cb) => cb(makeMockFile(name, content))
  };
}

function makeDirEntry(name, fullPath, children, batchSize = 2) {
  return {
    isFile: false,
    isDirectory: true,
    name,
    fullPath,
    createReader: () => {
      let idx = 0;
      return {
        readEntries: (cb) => {
          if (idx >= children.length) {
            cb([]);
          } else {
            const slice = children.slice(idx, idx + batchSize);
            idx += batchSize;
            cb(slice);
          }
        }
      };
    }
  };
}

test('extractDroppedFiles recursively scans nested directories across multiple readEntries batches', async () => {
  const nestedDir = makeDirEntry('icons', '/project/icons', [
    makeFileEntry('logo.svg', '/project/icons/logo.svg'),
    makeFileEntry('favicon.svg', '/project/icons/favicon.svg'),
    makeFileEntry('extra.svg', '/project/icons/extra.svg')
  ], 2); // force 2 readEntries() calls

  const rootDir = makeDirEntry('project', '/project', [
    nestedDir,
    makeFileEntry('README.md', '/project/README.md')
  ], 1);

  const looseFile = makeFileEntry('notes.txt', '/notes.txt');

  const dataTransfer = {
    items: [
      { kind: 'file', webkitGetAsEntry: () => rootDir },
      { kind: 'file', webkitGetAsEntry: () => looseFile }
    ]
  };

  const { files, hadDirectory } = await extractDroppedFiles(dataTransfer);
  assert.equal(hadDirectory, true);
  assert.equal(files.length, 5);

  const paths = files.map(f => getFileRelativePath(f));
  assert.deepEqual(paths, [
    'project/icons/logo.svg',
    'project/icons/favicon.svg',
    'project/icons/extra.svg',
    'project/README.md',
    '' // loose top-level file keeps empty relativePath
  ]);
});

test('extractDroppedFiles falls back to dataTransfer.files when webkitGetAsEntry is unavailable', async () => {
  const f1 = makeMockFile('a.txt');
  const f2 = makeMockFile('b.txt');
  const { files, hadDirectory } = await extractDroppedFiles({
    items: [{ kind: 'file' }],
    files: [f1, f2]
  });
  assert.equal(hadDirectory, false);
  assert.equal(files.length, 2);
  assert.equal(getFileRelativePath(files[0]), '');
});

// ============================================================================
// 3. Store-Mode ZIP Writer Integrity
// ============================================================================

test('createStoreZip builds a valid store-mode ZIP preserving nested paths, UTF-8 names, and empty files', async () => {
  const zipBlob = await createStoreZip([
    { path: 'design-assets/icons/logo.svg', data: new Blob(['<svg>logo</svg>']) },
    { path: 'design-assets/文档/说明.txt', data: new Blob(['你好 CloudDrop']) },
    { path: 'design-assets/empty.txt', data: new Blob([]) },
    { path: '../../evil/escape.txt', data: new Blob(['safe']) },
    { path: 'design-assets/icons/logo.svg', data: new Blob(['<svg>dup</svg>']) } // collision
  ]);

  assert.equal(zipBlob.type, 'application/zip');
  const buf = Buffer.from(await zipBlob.arrayBuffer());
  const tmpZip = join(tmpdir(), `clouddrop-test-${Date.now()}.zip`);
  writeFileSync(tmpZip, buf);

  try {
    // Verify with Python zipfile (checks local headers, central directory, CRC-32, UTF-8, extraction)
    const out = execFileSync('python3', [
      '-c',
      `import zipfile, json, sys
with zipfile.ZipFile(sys.argv[1], 'r') as zf:
    bad = zf.testzip()
    assert bad is None, f"Corrupt entry: {bad}"
    result = {info.filename: zf.read(info.filename).decode('utf-8') for info in zf.infolist()}
    print(json.dumps(result, ensure_ascii=False))`,
      tmpZip
    ], { encoding: 'utf8' });

    const extracted = JSON.parse(out);
    assert.deepEqual(extracted, {
      'design-assets/icons/logo.svg': '<svg>logo</svg>',
      'design-assets/文档/说明.txt': '你好 CloudDrop',
      'design-assets/empty.txt': '',
      'evil/escape.txt': 'safe',
      'design-assets/icons/logo (1).svg': '<svg>dup</svg>'
    });
  } finally {
    unlinkSync(tmpZip);
  }
});

// ============================================================================
// 4. FolderBatchCollector
// ============================================================================

test('FolderBatchCollector accumulates files until complete and cleans up on cancel', () => {
  const collector = new FolderBatchCollector();
  collector.registerBatch({
    batchId: 'b1',
    peerId: 'p1',
    rootFolder: 'design-assets',
    files: [
      { fileId: 'f1', name: 'logo.svg', relativePath: 'design-assets/icons/logo.svg' },
      { fileId: 'f2', name: 'readme.md', relativePath: 'design-assets/readme.md' }
    ]
  });

  assert.equal(collector.hasFile('f1'), true);
  assert.equal(collector.hasFile('unknown'), false);

  const r1 = collector.addReceivedFile('f1', 'logo.svg', new Blob(['1']));
  assert.equal(r1.handled, true);
  assert.equal(r1.done, false);

  const r2 = collector.addReceivedFile('f2', 'readme.md', new Blob(['2']));
  assert.equal(r2.handled, true);
  assert.equal(r2.done, true);
  assert.equal(r2.batch.rootFolder, 'design-assets');
  assert.equal(r2.batch.receivedFiles.length, 2);
  assert.equal(r2.batch.receivedFiles[0].path, 'design-assets/icons/logo.svg');
  assert.equal(collector.hasFile('f1'), false);

  // Register another batch and cancel by peer
  collector.registerBatch({
    batchId: 'b2',
    peerId: 'p2',
    rootFolder: 'album',
    files: [{ fileId: 'f3', name: 'a.jpg', relativePath: 'album/a.jpg' }]
  });
  assert.equal(collector.hasFile('f3'), true);
  collector.cancelByPeer('p2');
  assert.equal(collector.hasFile('f3'), false);
});

// ============================================================================
// 5. WebRTCManager batch metadata (folder vs flat)
// ============================================================================

test('WebRTCManager._requestFileTransferBatch sends rootFolder and relativePath for folder batches, omits for flat', () => {
  const sent = [];
  const webrtc = new WebRTCManager({ send: (msg) => sent.push(msg) });

  try {
    const folderMetas = [
      { fileId: 'f1', name: 'logo.svg', size: 10, mimeType: 'image/svg+xml', totalChunks: 1, transferMode: 'p2p', relativePath: 'design-assets/icons/logo.svg' }
    ];
    const p1 = webrtc._requestFileTransferBatch('peer-1', folderMetas, 'design-assets');
    p1.catch(() => {});

    assert.equal(sent.length, 1);
    assert.equal(sent[0].type, 'file-request');
    assert.equal(sent[0].data.rootFolder, 'design-assets');
    assert.equal(sent[0].data.files[0].relativePath, 'design-assets/icons/logo.svg');

    const flatMetas = [
      { fileId: 'f2', name: 'a.txt', size: 5, mimeType: 'text/plain', totalChunks: 1, transferMode: 'p2p' }
    ];
    const p2 = webrtc._requestFileTransferBatch('peer-2', flatMetas);
    p2.catch(() => {});

    assert.equal(sent.length, 2);
    assert.equal('rootFolder' in sent[1].data, false);
    assert.equal('relativePath' in sent[1].data.files[0], false);
  } finally {
    webrtc.destroy();
  }
});

// ============================================================================
// 6. UI: Peer Card Folder Action & Receive Modal Folder Tree
// ============================================================================

test('createPeerCard renders both folder picker and message action buttons', () => {
  const card = ui.createPeerCard({ id: 'peer-42', name: 'Elegant Phoenix', deviceType: 'desktop' });
  const folderBtn = card.querySelector('[data-action="folder"]');
  const msgBtn = card.querySelector('[data-action="message"]');
  assert.ok(folderBtn, 'expected folder action button on peer card');
  assert.ok(msgBtn, 'expected message action button on peer card');
  assert.equal(folderBtn.dataset.peerId, 'peer-42');
});

test('updateReceiveModal renders folder summary, caps preview at 50 entries, and escapes XSS safely', () => {
  const entries = [];
  for (let i = 0; i < 65; i++) {
    entries.push({
      name: `file-${i}.png`,
      size: 1024 * (i + 1),
      relativePath: i === 0
        ? 'design-assets/icons/<img src=x onerror=alert(1)>.svg'
        : `design-assets/sub-${i % 3}/file-${i}.png`
    });
  }

  ui.updateReceiveModal({
    senderName: 'Elegant Phoenix',
    senderDeviceType: 'desktop',
    fileName: 'design-assets',
    fileSize: 18400000,
    mode: 'p2p',
    isFolder: true,
    rootFolder: 'design-assets',
    fileCount: 65,
    folderEntries: entries
  });

  assert.equal(byId.get('receiveFileName').textContent, 'design-assets');
  assert.equal(byId.get('fileIconLarge').classList.contains('folder'), true);
  assert.equal(byId.get('receiveFolderTreeContainer').hidden, false);
  assert.equal(byId.get('receiveFolderTreeList').children.length, 50);
  assert.equal(byId.get('receiveFolderTreeMore').hidden, false);

  // Verify XSS payload is escaped as textContent (not raw HTML tag)
  const firstRowHtml = byId.get('receiveFolderTreeList').children[0].outerHTML;
  assert.ok(firstRowHtml.includes('&lt;img src=x onerror=alert(1)&gt;.svg'));
  assert.ok(!firstRowHtml.includes('<img src=x'));

  // Calling updateReceiveModal for a single file hides the folder tree again
  ui.updateReceiveModal({
    senderName: 'Elegant Phoenix',
    senderDeviceType: 'desktop',
    fileName: 'report.pdf',
    fileSize: 2048,
    mode: 'p2p',
    isFolder: false
  });
  assert.equal(byId.get('receiveFolderTreeContainer').hidden, true);
  assert.equal(byId.get('receiveFileName').textContent, 'report.pdf');
});
