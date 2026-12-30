/**
 * CloudDrop - Toast notifications unit tests
 *
 * Verifies:
 * 1. Every toast includes a dismiss button that immediately removes it before duration expires.
 * 2. On mobile viewports (<= 640px), simultaneous visible toasts are capped at 2.
 * 3. On desktop viewports (> 640px), multiple toasts can coexist without a 2-toast cap.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

class El {
  constructor(id = '', tag = 'div') {
    this.id = id;
    this.tagName = tag.toUpperCase();
    this._classes = new Set();
    this.children = [];
    this.parentNode = null;
    this.dataset = {};
    this.attributes = new Map();
    this.innerHTML = '';
    this._textContent = '';
    this._listeners = new Map();
    this.classList = {
      add: (c) => this._classes.add(c),
      remove: (c) => this._classes.delete(c),
      contains: (c) => this._classes.has(c),
      toggle: (c, on) => (on ? this._classes.add(c) : this._classes.delete(c))
    };
  }
  set textContent(val) {
    this._textContent = String(val);
    this.innerHTML = this._textContent
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }
  get textContent() {
    return this._textContent;
  }
  set className(val) {
    this._classes = new Set(String(val).split(/\s+/).filter(Boolean));
  }
  get className() {
    return [...this._classes].join(' ');
  }
  setAttribute(k, v) {
    this.attributes.set(k, String(v));
  }
  getAttribute(k) {
    return this.attributes.get(k) ?? null;
  }
  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx >= 0) this.parentNode.children.splice(idx, 1);
    this.parentNode = null;
  }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  }
  click() {
    const ev = { stopPropagation() {} };
    for (const fn of this._listeners.get('click') || []) fn(ev);
  }
  querySelector(sel) {
    if (sel === '.toast-close') {
      return this.children.find((c) => c.classList.contains('toast-close')) || null;
    }
    return null;
  }
}

const toastContainer = new El('toastContainer', 'div');

globalThis.document = {
  body: { style: {} },
  getElementById: (id) => (id === 'toastContainer' ? toastContainer : null),
  createElement: (tag) => new El('', tag),
  querySelectorAll: () => [],
  querySelector: () => null,
  addEventListener: () => {}
};

globalThis.window = { innerWidth: 1280 };

const { showToast } = await import('../public/js/ui.js');

function clearToasts() {
  for (const child of [...toastContainer.children]) {
    if (typeof child._dismissToast === 'function') {
      child._dismissToast(true);
    } else {
      child.remove();
    }
  }
}

test('showToast renders a dismiss button that immediately removes the toast before timeout', () => {
  clearToasts();
  globalThis.window.innerWidth = 1280;

  showToast('Hello CloudDrop', 'info', 30000);
  assert.equal(toastContainer.children.length, 1);

  const toast = toastContainer.children[0];
  const closeBtn = toast.querySelector('.toast-close');
  assert.ok(closeBtn, 'toast should include a .toast-close button');
  assert.equal(closeBtn.getAttribute('aria-label'), 'Close');

  closeBtn.click();
  assert.equal(toastContainer.children.length, 0, 'clicking dismiss should remove toast immediately');
});

test('showToast caps simultaneous visible toasts at 2 on mobile viewports', () => {
  clearToasts();
  globalThis.window.innerWidth = 390;

  showToast('First', 'info', 30000);
  showToast('Second', 'success', 30000);
  showToast('Third', 'warning', 30000);

  assert.equal(toastContainer.children.length, 2, 'mobile should cap visible toasts at 2');
  assert.ok(toastContainer.children[0].innerHTML.includes('Second'));
  assert.ok(toastContainer.children[1].innerHTML.includes('Third'));

  clearToasts();
});

test('showToast allows more than 2 simultaneous toasts on desktop viewports', () => {
  clearToasts();
  globalThis.window.innerWidth = 1280;

  showToast('First', 'info', 30000);
  showToast('Second', 'success', 30000);
  showToast('Third', 'warning', 30000);

  assert.equal(toastContainer.children.length, 3, 'desktop should not cap at 2 toasts');

  clearToasts();
});
