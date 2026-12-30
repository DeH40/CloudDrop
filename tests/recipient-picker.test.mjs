/**
 * CloudDrop - Per-card drop target & recipient picker unit tests
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

class El {
  constructor(id = '', tag = 'div') {
    this.id = id;
    this.tagName = tag.toUpperCase();
    this._classes = new Set();
    this.children = [];
    this.dataset = {};
    this.attributes = {};
    this.style = {};
    this.textContent = '';
    this._innerHTML = '';
    this._listeners = new Map();
    this.classList = {
      add: (...cs) => cs.forEach((c) => this._classes.add(c)),
      remove: (...cs) => cs.forEach((c) => this._classes.delete(c)),
      contains: (c) => this._classes.has(c),
      toggle: (c, on) => (on ? this._classes.add(c) : this._classes.delete(c))
    };
  }
  get className() {
    return [...this._classes].join(' ');
  }
  set className(val) {
    this._classes = new Set(String(val || '').split(/\s+/).filter(Boolean));
  }
  get innerHTML() {
    return this._innerHTML;
  }
  set innerHTML(val) {
    this._innerHTML = String(val ?? '');
    if (this._innerHTML === '') this.children = [];
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }
  getAttribute(name) {
    return this.attributes[name] ?? null;
  }
  appendChild(child) {
    this.children.push(child);
    return child;
  }
  replaceChild(newChild, oldChild) {
    const idx = this.children.indexOf(oldChild);
    if (idx !== -1) this.children[idx] = newChild;
    return oldChild;
  }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    const l = this._listeners.get(type);
    if (l) this._listeners.set(type, l.filter((f) => f !== fn));
  }
  dispatch(type, ev = {}) {
    for (const fn of this._listeners.get(type) || []) fn(ev);
  }
  click() {
    this.dispatch('click', {});
  }
  closest(sel) {
    return sel === '.modal' ? this._modal : null;
  }
  querySelector(sel) {
    const m = sel.match(/^\[data-peer-id="(.+)"\]$/);
    if (m) return this.children.find((c) => c.dataset?.peerId === m[1]) || null;
    if (sel.startsWith('.')) {
      const cls = sel.slice(1);
      const search = (node) => {
        for (const c of node.children || []) {
          if (c.classList?.contains(cls)) return c;
          const found = search(c);
          if (found) return found;
        }
        return null;
      };
      return search(this);
    }
    return null;
  }
}

const byId = new Map();
const backdrops = [];
const docListeners = new Map();

function addModal(id) {
  const modal = new El(id);
  const backdrop = new El(`${id}-backdrop`);
  backdrop._modal = modal;
  modal.backdrop = backdrop;
  backdrops.push(backdrop);
  byId.set(id, modal);
  return modal;
}

byId.set('peersGrid', new El('peersGrid'));
byId.set('emptyState', new El('emptyState'));
byId.set('dropZone', new El('dropZone'));
byId.set('recipientPickerList', new El('recipientPickerList'));
addModal('recipientPickerModal');

globalThis.document = {
  body: { style: {} },
  getElementById: (id) => byId.get(id) || null,
  createElement: (tag) => new El('', tag),
  querySelectorAll: (sel) => (sel === '.modal-backdrop' ? backdrops : []),
  querySelector: () => null,
  addEventListener: (type, fn) => {
    if (!docListeners.has(type)) docListeners.set(type, []);
    docListeners.get(type).push(fn);
  },
  dispatch: (type, ev) => {
    for (const fn of docListeners.get(type) || []) fn(ev);
  }
};

const ui = await import('../public/js/ui.js');
ui.setupModalCloseHandlers();

// Load English translations for deterministic i18n assertions
const enLocale = JSON.parse(fs.readFileSync(path.join(__dirname, '../public/locales/en.json'), 'utf8'));
ui.i18n.locale = 'en';
ui.i18n.translations.en = enLocale;

function makeDragEvent(files = []) {
  const state = { defaultPrevented: false, propagationStopped: false };
  return {
    state,
    event: {
      preventDefault() { state.defaultPrevented = true; },
      stopPropagation() { state.propagationStopped = true; },
      dataTransfer: { files, dropEffect: '' }
    }
  };
}

test('peer-card dragenter/dragover/dragleave/drop highlights card, hides dropZone, and invokes onDrop', () => {
  const grid = byId.get('peersGrid');
  grid.innerHTML = '';
  const dropZone = byId.get('dropZone');
  const peer = { id: 'p1', name: 'Alice Laptop', deviceType: 'desktop', browserInfo: 'Chrome on Linux' };
  const dropped = [];

  ui.addPeerToGrid(peer, grid, () => {}, (p, files) => dropped.push({ p, files }));
  const card = grid.children[0];
  assert.ok(card, 'peer card should be added to grid');

  // Show global dropZone first, then drag onto card
  ui.showDropZone();
  assert.equal(dropZone.classList.contains('active'), true);

  const enter1 = makeDragEvent();
  card.dispatch('dragenter', enter1.event);
  assert.equal(enter1.state.defaultPrevented, true);
  assert.equal(card.classList.contains('drop-target'), true);
  assert.equal(dropZone.classList.contains('active'), false, '#dropZone must be suppressed while over a card');

  // Entering a nested child and leaving parent keeps highlight active
  card.dispatch('dragenter', makeDragEvent().event);
  card.dispatch('dragleave', makeDragEvent().event);
  assert.equal(card.classList.contains('drop-target'), true, 'highlight must remain while inside nested child');

  // Dragover sets copy dropEffect
  const over = makeDragEvent();
  card.dispatch('dragover', over.event);
  assert.equal(over.state.defaultPrevented, true);
  assert.equal(over.event.dataTransfer.dropEffect, 'copy');

  // Leaving card completely removes highlight
  card.dispatch('dragleave', makeDragEvent().event);
  assert.equal(card.classList.contains('drop-target'), false);

  // Drop invokes onDrop with peer and File[] and stops propagation
  const fakeFiles = [{ name: 'photo.png', size: 1024 }, { name: 'notes.txt', size: 256 }];
  card.dispatch('dragenter', makeDragEvent().event);
  const drop = makeDragEvent(fakeFiles);
  card.dispatch('drop', drop.event);

  assert.equal(drop.state.defaultPrevented, true);
  assert.equal(drop.state.propagationStopped, true);
  assert.equal(card.classList.contains('drop-target'), false);
  assert.equal(dropZone.classList.contains('active'), false);
  assert.equal(dropped.length, 1);
  assert.equal(dropped[0].p.id, 'p1');
  assert.deepEqual(dropped[0].files, fakeFiles);
});

test('renderRecipientPickerList renders peer metadata safely and triggers onSelect on click', () => {
  const listEl = byId.get('recipientPickerList');
  const peers = [
    { id: 'p1', name: 'Swift Phoenix', deviceType: 'desktop', browserInfo: 'Chrome on Linux' },
    { id: 'p2', name: 'Pocket Pixel', deviceType: 'mobile', browserInfo: 'Chrome on Android' },
    { id: 'p3', name: 'Injected <img onerror=1>', deviceType: '__proto__', browserInfo: '' }
  ];
  const selected = [];

  ui.renderRecipientPickerList(peers, (peer) => selected.push(peer), listEl);
  assert.equal(listEl.children.length, 3);

  const row1 = listEl.children[0];
  assert.equal(row1.dataset.peerId, 'p1');
  assert.equal(row1.querySelector('.recipient-picker-name').textContent, 'Swift Phoenix');
  assert.equal(row1.querySelector('.recipient-picker-meta').textContent, 'Desktop · Chrome on Linux');

  const row2 = listEl.children[1];
  assert.equal(row2.querySelector('.recipient-picker-avatar').classList.contains('mobile'), true);
  assert.equal(row2.querySelector('.recipient-picker-meta').textContent, 'Mobile · Chrome on Android');

  // Prototype/malicious deviceType falls back to desktop
  const row3 = listEl.children[2];
  assert.equal(row3.querySelector('.recipient-picker-avatar').classList.contains('desktop'), true);
  assert.equal(row3.querySelector('.recipient-picker-name').textContent, 'Injected <img onerror=1>');
  assert.equal(row3.querySelector('.recipient-picker-meta').textContent, 'Desktop');

  row2.click();
  assert.equal(selected.length, 1);
  assert.equal(selected[0].id, 'p2');
});

test('recipientPickerModal dismiss via backdrop or Escape clears pending dropped files', () => {
  let pendingDroppedFiles = [{ name: 'a.pdf', size: 512 }];
  ui.registerModal('recipientPickerModal', {
    onDismiss: () => {
      pendingDroppedFiles = null;
      ui.hideModal('recipientPickerModal');
    }
  });

  // Backdrop click
  ui.showModal('recipientPickerModal');
  assert.equal(byId.get('recipientPickerModal').classList.contains('active'), true);
  byId.get('recipientPickerModal').backdrop.click();
  assert.equal(byId.get('recipientPickerModal').classList.contains('active'), false);
  assert.equal(pendingDroppedFiles, null);

  // Escape key
  pendingDroppedFiles = [{ name: 'b.pdf', size: 1024 }];
  ui.showModal('recipientPickerModal');
  document.dispatch('keydown', { key: 'Escape', preventDefault() {} });
  assert.equal(byId.get('recipientPickerModal').classList.contains('active'), false);
  assert.equal(pendingDroppedFiles, null);

  ui.unregisterModal('recipientPickerModal');
});

test('all 9 locale files define required recipientPicker translation keys', () => {
  const localesDir = path.join(__dirname, '../public/locales');
  const files = fs.readdirSync(localesDir).filter((f) => f.endsWith('.json'));
  assert.equal(files.length, 9);

  for (const file of files) {
    const json = JSON.parse(fs.readFileSync(path.join(localesDir, file), 'utf8'));
    const rp = json.recipientPicker;
    assert.ok(rp, `${file} must define recipientPicker`);
    assert.equal(typeof rp.title, 'string', `${file} recipientPicker.title`);
    assert.equal(typeof rp.filesReady, 'object', `${file} recipientPicker.filesReady`);
    assert.equal(typeof rp.filesReady.other, 'string', `${file} recipientPicker.filesReady.other`);
    assert.equal(typeof rp.chooseForFile, 'string', `${file} recipientPicker.chooseForFile`);
    assert.equal(typeof rp.chooseForText, 'string', `${file} recipientPicker.chooseForText`);
    assert.equal(typeof rp.dropTip, 'string', `${file} recipientPicker.dropTip`);
    assert.equal(typeof rp.cancel, 'string', `${file} recipientPicker.cancel`);
  }
});
