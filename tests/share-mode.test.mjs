/**
 * CloudDrop - Unit tests for per-peer drop targets, Share Mode staging bar,
 * global paste guardrails, clipboard payload extraction, and i18n completeness.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// ---- Minimal DOM stub (installed before importing ui.js) ----
class StubEl {
  constructor(tag = 'div', id = '') {
    this.tagName = tag.toUpperCase();
    this.id = id;
    this._classes = new Set();
    this.children = [];
    this.dataset = {};
    this.style = {};
    this.attrs = {};
    this.title = '';
    this.textContent = '';
    this.innerHTML = '';
    this.src = '';
    this.alt = '';
    this.isContentEditable = false;
    this._listeners = new Map();
    this._closestMap = new Map();
    this.classList = {
      add: (...cls) => cls.forEach((c) => this._classes.add(c)),
      remove: (...cls) => cls.forEach((c) => this._classes.delete(c)),
      contains: (c) => this._classes.has(c),
      toggle: (c, on) => (on ? this._classes.add(c) : this._classes.delete(c)),
    };
  }

  set className(val) {
    this._classes = new Set(String(val || '').trim().split(/\s+/).filter(Boolean));
  }

  get className() {
    return Array.from(this._classes).join(' ');
  }

  setAttribute(k, v) {
    this.attrs[k] = String(v);
  }

  getAttribute(k) {
    return Object.hasOwn(this.attrs, k) ? this.attrs[k] : null;
  }

  appendChild(child) {
    this.children.push(child);
    return child;
  }

  replaceChild(next, prev) {
    const idx = this.children.indexOf(prev);
    if (idx !== -1) this.children[idx] = next;
    return prev;
  }

  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  }

  dispatch(type, ev = {}) {
    for (const fn of this._listeners.get(type) || []) fn(ev);
  }

  closest(sel) {
    for (const [k, v] of this._closestMap.entries()) {
      if (sel.includes(k)) return v;
    }
    return null;
  }

  querySelector(sel) {
    if (sel.startsWith('.')) {
      const cls = sel.slice(1);
      for (const c of this.children) {
        if (c.classList.contains(cls)) return c;
        const found = c.querySelector(sel);
        if (found) return found;
      }
    }
    if (sel.startsWith('[data-peer-id="')) {
      const peerId = sel.slice('[data-peer-id="'.length, -2);
      for (const c of this.children) {
        if (c.dataset.peerId === peerId) return c;
      }
    }
    return null;
  }
}

const byId = new Map();
for (const id of [
  'shareModeBar',
  'shareModePreview',
  'shareModeTitle',
  'shareModeSnippet',
  'shareModeHint',
  'multiPeerDropHint',
  'peersGrid',
  'emptyState',
  'testModal',
]) {
  byId.set(id, new StubEl('div', id));
}
byId.get('shareModeBar').classList.add('hidden');

const bodyEl = new StubEl('body');
let activeCards = [];

globalThis.document = {
  body: bodyEl,
  createElement: (tag) => new StubEl(tag),
  getElementById: (id) => byId.get(id) || null,
  querySelector: () => null,
  querySelectorAll: (sel) => {
    if (sel === '.peer-card.drag-over') {
      return activeCards.filter((c) => c.classList.contains('drag-over'));
    }
    return [];
  },
  addEventListener: () => {},
};

const ui = await import('../public/js/ui.js');
const localesDir = fileURLToPath(new URL('../public/locales', import.meta.url));
const enLocale = JSON.parse(readFileSync(path.join(localesDir, 'en.json'), 'utf8'));
ui.i18n.locale = 'en';
ui.i18n.fallbackLocale = 'en';
ui.i18n.translations.en = enLocale;

// ============================================================================
// 1. Per-peer drop targets
// ============================================================================

test('peer-card highlights on dragenter/dragover, tracks nested dragleave, and stops propagation on drop', () => {
  const peer = { id: 'peer-1', name: 'Bright Tiger', deviceType: 'desktop', browserInfo: 'Safari on macOS' };
  const dropped = [];
  const card = ui.createPeerCard(peer, (p, files) => dropped.push({ peer: p, files }));
  activeCards = [card];

  const makeDragEvent = (overrides = {}) => ({
    preventDefaultCalled: false,
    stopPropagationCalled: false,
    preventDefault() { this.preventDefaultCalled = true; },
    stopPropagation() { this.stopPropagationCalled = true; },
    dataTransfer: { types: ['Files'], files: [], dropEffect: '' },
    ...overrides,
  });

  // Enter outer card + enter child element (depth = 2)
  const enter1 = makeDragEvent();
  card.dispatch('dragenter', enter1);
  assert.equal(enter1.preventDefaultCalled, true);
  assert.equal(card.classList.contains('drag-over'), true);

  card.dispatch('dragenter', makeDragEvent());
  card.dispatch('dragleave', makeDragEvent());
  // Still inside card (depth = 1), highlight must remain
  assert.equal(card.classList.contains('drag-over'), true);

  // Dragover sets copy dropEffect
  const over = makeDragEvent();
  card.dispatch('dragover', over);
  assert.equal(over.preventDefaultCalled, true);
  assert.equal(over.dataTransfer.dropEffect, 'copy');

  // Drop calls preventDefault + stopPropagation, clears highlight, invokes callback
  const fakeFile = { name: 'report.pdf', size: 2048, type: 'application/pdf' };
  const dropEv = makeDragEvent({
    dataTransfer: { types: ['Files'], files: [fakeFile] },
  });
  card.dispatch('drop', dropEv);
  assert.equal(dropEv.preventDefaultCalled, true);
  assert.equal(dropEv.stopPropagationCalled, true, 'drop must stopPropagation so #app does not double-process');
  assert.equal(card.classList.contains('drag-over'), false);
  assert.equal(dropped.length, 1);
  assert.equal(dropped[0].peer.id, 'peer-1');
  assert.deepEqual(dropped[0].files, [fakeFile]);
});

test('addPeerToGrid wires both click and file drop callbacks', () => {
  const grid = byId.get('peersGrid');
  grid.children = [];
  const peer = { id: 'peer-2', name: 'Steady Wolf', deviceType: 'tablet', browserInfo: 'Firefox' };
  const clicks = [];
  const drops = [];

  ui.addPeerToGrid(
    peer,
    grid,
    (p) => clicks.push(p.id),
    (p, files) => drops.push({ id: p.id, count: files.length })
  );

  const card = grid.querySelector('[data-peer-id="peer-2"]');
  assert.ok(card);
  card.dispatch('click', {});
  assert.deepEqual(clicks, ['peer-2']);

  card.dispatch('drop', {
    preventDefault() {},
    stopPropagation() {},
    dataTransfer: { files: [{ name: 'a.txt', size: 10 }] },
  });
  assert.deepEqual(drops, [{ id: 'peer-2', count: 1 }]);
});

// ============================================================================
// 2. Global paste guardrails
// ============================================================================

test('shouldIgnoreGlobalPaste ignores inputs, textareas, contenteditable, chatPanel, quickJoinInputs, and open modals', () => {
  ui.hideAllModals();

  assert.equal(ui.shouldIgnoreGlobalPaste(new StubEl('input')), true);
  assert.equal(ui.shouldIgnoreGlobalPaste(new StubEl('textarea')), true);
  assert.equal(ui.shouldIgnoreGlobalPaste(new StubEl('select')), true);

  const editable = new StubEl('div');
  editable.isContentEditable = true;
  assert.equal(ui.shouldIgnoreGlobalPaste(editable), true);

  const inChat = new StubEl('div');
  inChat._closestMap.set('#chatPanel', new StubEl('div', 'chatPanel'));
  assert.equal(ui.shouldIgnoreGlobalPaste(inChat), true);

  const inQuickJoin = new StubEl('div');
  inQuickJoin._closestMap.set('#quickJoinInputs', new StubEl('div', 'quickJoinInputs'));
  assert.equal(ui.shouldIgnoreGlobalPaste(inQuickJoin), true);

  const inModal = new StubEl('div');
  inModal._closestMap.set('.modal.active', new StubEl('div', 'editNameModal'));
  assert.equal(ui.shouldIgnoreGlobalPaste(inModal), true);

  // Main screen target is allowed when no modal is open
  const mainDiv = new StubEl('div');
  assert.equal(ui.shouldIgnoreGlobalPaste(mainDiv, bodyEl), false);

  // Open modal blocks global paste even if target is body
  ui.showModal('testModal');
  assert.equal(ui.shouldIgnoreGlobalPaste(mainDiv, bodyEl), true);
  ui.hideAllModals();
  assert.equal(ui.shouldIgnoreGlobalPaste(mainDiv, bodyEl), false);
});

// ============================================================================
// 3. Clipboard payload extraction
// ============================================================================

test('extractClipboardPayload extracts files first, items second, plain text third', () => {
  const fileA = { name: 'screenshot.png', size: 1024, type: 'image/png' };
  const both = {
    files: [fileA],
    getData: () => 'fallback text',
  };
  assert.deepEqual(ui.extractClipboardPayload(both), { type: 'files', files: [fileA] });

  const fromItems = {
    files: [],
    items: [{ kind: 'file', getAsFile: () => fileA }],
    getData: () => 'fallback text',
  };
  assert.deepEqual(ui.extractClipboardPayload(fromItems), { type: 'files', files: [fileA] });

  const textOnly = {
    files: [],
    items: [],
    getData: (t) => (t === 'text/plain' ? 'https://cloudrop.cc' : ''),
  };
  assert.deepEqual(ui.extractClipboardPayload(textOnly), { type: 'text', text: 'https://cloudrop.cc' });

  const whitespaceOnly = {
    files: [],
    items: [],
    getData: () => '   \n\t  ',
  };
  assert.equal(ui.extractClipboardPayload(whitespaceOnly), null);
  assert.equal(ui.extractClipboardPayload(null), null);
});

// ============================================================================
// 4. Share Mode bar rendering & multi-peer drag hint
// ============================================================================

test('renderShareModeBar renders file count+size, single image thumbnail, and text snippet, and hideShareModeBar clears state', () => {
  const bar = byId.get('shareModeBar');
  const title = byId.get('shareModeTitle');
  const snippet = byId.get('shareModeSnippet');
  const preview = byId.get('shareModePreview');

  // Multiple files
  ui.renderShareModeBar({
    type: 'files',
    files: [
      { name: 'a.pdf', size: 1024 * 1024 * 5, type: 'application/pdf' },
      { name: 'b.pdf', size: 1024 * 1024 * 9.2, type: 'application/pdf' },
      { name: 'c.pdf', size: 0, type: 'application/pdf' },
    ],
  });
  assert.equal(bar.classList.contains('hidden'), false);
  assert.equal(bodyEl.classList.contains('share-mode-active'), true);
  assert.equal(title.textContent, '3 files ready to share (14.2 MB)');
  assert.equal(snippet.classList.contains('hidden'), true);

  // Single pasted image with thumbnail
  ui.renderShareModeBar({
    type: 'files',
    files: [{ name: 'clip.png', size: 2048, type: 'image/png' }],
    previewUrl: 'blob:mock-image',
  });
  assert.equal(title.textContent, 'Image ready to share (2.0 KB)');
  assert.equal(snippet.textContent, 'clip.png');
  assert.equal(snippet.classList.contains('hidden'), false);
  assert.equal(preview.children.length, 1);
  assert.equal(preview.children[0].tagName, 'IMG');
  assert.equal(preview.children[0].src, 'blob:mock-image');

  // Text payload
  ui.renderShareModeBar({
    type: 'text',
    text: 'Hello CloudDrop\nhttps://example.com',
  });
  assert.equal(title.textContent, 'Text ready to share');
  assert.equal(snippet.textContent, 'Hello CloudDrop https://example.com');
  assert.equal(snippet.classList.contains('hidden'), false);

  // Hide
  ui.hideShareModeBar();
  assert.equal(bar.classList.contains('hidden'), true);
  assert.equal(bodyEl.classList.contains('share-mode-active'), false);
});

test('showMultiPeerDragHint and hideMultiPeerDragHint toggle body class and aria-hidden', () => {
  const hint = byId.get('multiPeerDropHint');
  ui.showMultiPeerDragHint();
  assert.equal(bodyEl.classList.contains('multi-peer-dragging'), true);
  assert.equal(hint.getAttribute('aria-hidden'), 'false');

  ui.hideMultiPeerDragHint();
  assert.equal(bodyEl.classList.contains('multi-peer-dragging'), false);
  assert.equal(hint.getAttribute('aria-hidden'), 'true');
});

// ============================================================================
// 5. All 9 locale files contain required shareMode keys
// ============================================================================

test('all locale JSON files are valid and define shareMode translations', () => {
  const files = readdirSync(localesDir).filter((f) => f.endsWith('.json'));
  assert.equal(files.length, 9);

  for (const file of files) {
    const data = JSON.parse(readFileSync(path.join(localesDir, file), 'utf8'));
    assert.ok(data.shareMode, `${file} missing shareMode section`);
    assert.ok(data.shareMode.filesReady?.other, `${file} missing shareMode.filesReady.other`);
    assert.ok(data.shareMode.imageReady, `${file} missing shareMode.imageReady`);
    assert.ok(data.shareMode.textReady, `${file} missing shareMode.textReady`);
    assert.ok(data.shareMode.hint, `${file} missing shareMode.hint`);
    assert.ok(data.shareMode.clickOrDropToSend, `${file} missing shareMode.clickOrDropToSend`);
    assert.ok(data.shareMode.dropHint, `${file} missing shareMode.dropHint`);
  }
});
