/**
 * CloudDrop - Regression tests for native button semantics and decoupled peer card actions
 *
 * Covers:
 * - public/index.html renders #roomLockIcon and #roomCode as native <button type="button">
 * - createPeerCard renders .peer-card as a non-interactive container with sibling native buttons
 * - updatePeerSafetyCode hides [data-role="safety-code"] when empty and exposes aria-label when visible
 * - updateTrustedBadge renders .peer-trusted-badge as a native <button type="button"> with aria-label
 * - buildChatMessageElement wraps clickable chat images in a native button and renders an explicit retry button for failed text messages
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

class MockElement {
  constructor(tag = 'div', id = '') {
    this.tagName = tag.toUpperCase();
    this.id = id;
    this.type = '';
    this.hidden = false;
    this.title = '';
    this.style = {};
    this.dataset = {};
    this.attributes = new Map();
    this.listeners = new Map();
    this.children = [];
    this.parentElement = null;
    this._classes = new Set();
    this._textContent = '';
    this._innerHTML = '';
    this.classList = {
      add: (...cls) => { for (const c of cls) this._classes.add(c); },
      remove: (...cls) => { for (const c of cls) this._classes.delete(c); },
      contains: (c) => this._classes.has(c),
      toggle: (c, on) => (on ? this._classes.add(c) : this._classes.delete(c)),
    };
  }

  get className() {
    return Array.from(this._classes).join(' ');
  }

  set className(val) {
    this._classes = new Set(String(val || '').trim().split(/\s+/).filter(Boolean));
  }

  get textContent() {
    if (this.children.length > 0) return this.children.map((c) => c.textContent).join('');
    return this._textContent;
  }

  set textContent(val) {
    this.children = [];
    this._textContent = val === null || val === undefined ? '' : String(val);
  }

  get innerHTML() {
    return this._innerHTML;
  }

  set innerHTML(val) {
    this._innerHTML = String(val);
    this.children = [];
    if (this._innerHTML.includes('chat-bubble-wrapper')) {
      const wrapper = new MockElement('div');
      wrapper.className = 'chat-bubble-wrapper';
      const bubble = new MockElement('div');
      bubble.className = 'chat-bubble';
      const copyBtn = new MockElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'chat-copy-btn';
      wrapper.appendChild(bubble);
      wrapper.appendChild(copyBtn);
      this.appendChild(wrapper);
    }
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  removeAttribute(name) {
    this.attributes.delete(name);
  }

  addEventListener(event, handler) {
    if (!this.listeners.has(event)) this.listeners.set(event, []);
    this.listeners.get(event).push(handler);
  }

  dispatchClick(event = {}) {
    const handlers = this.listeners.get('click') || [];
    for (const h of handlers) h(event);
  }

  appendChild(child) {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  replaceChild(newChild, oldChild) {
    const idx = this.children.indexOf(oldChild);
    if (idx !== -1) {
      newChild.parentElement = this;
      this.children[idx] = newChild;
    }
  }

  remove() {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    if (idx !== -1) this.parentElement.children.splice(idx, 1);
    this.parentElement = null;
  }

  matches(selector) {
    if (selector.startsWith('.')) return this.classList.contains(selector.slice(1));
    const attrMatch = selector.match(/^\[([^=]+)="([^"]+)"\]$/);
    if (attrMatch) {
      const [, attr, val] = attrMatch;
      if (attr === 'data-peer-id') return this.dataset.peerId === val;
      if (attr === 'data-role') return this.dataset.role === val;
      return this.getAttribute(attr) === val;
    }
    return this.tagName === selector.toUpperCase();
  }

  querySelector(selector) {
    for (const child of this.children) {
      if (child.matches(selector)) return child;
      const found = child.querySelector(selector);
      if (found) return found;
    }
    return null;
  }

  querySelectorAll(selector, acc = []) {
    for (const child of this.children) {
      if (child.matches(selector)) acc.push(child);
      child.querySelectorAll(selector, acc);
    }
    return acc;
  }
}

const grid = new MockElement('div', 'peersGrid');
const emptyState = new MockElement('div', 'emptyState');

globalThis.document = {
  body: { style: {} },
  createElement: (tag) => new MockElement(tag),
  getElementById: (id) => {
    if (id === 'peersGrid') return grid;
    if (id === 'emptyState') return emptyState;
    return null;
  },
  querySelector: (selector) => grid.querySelector(selector),
  querySelectorAll: (selector) => grid.querySelectorAll(selector),
  addEventListener: () => {},
};

const ui = await import('../public/js/ui.js');
const { SettingsMixin } = await import('../public/js/settings.js');
const { ChatMixin } = await import('../public/js/chat.js');

test('index.html uses native button elements for #roomLockIcon and #roomCode', () => {
  const htmlPath = fileURLToPath(new URL('../public/index.html', import.meta.url));
  const html = readFileSync(htmlPath, 'utf8');

  assert.match(html, /<button\b[^>]*type="button"[^>]*id="roomLockIcon"/);
  assert.match(html, /<button\b[^>]*type="button"[^>]*id="roomCode"/);
  assert.doesNotMatch(html, /<span\b[^>]*id="roomLockIcon"/);
  assert.doesNotMatch(html, /<span\b[^>]*id="roomCode"/);
});

test('createPeerCard and addPeerToGrid decouple peer card actions with no nested buttons', () => {
  grid.children = [];
  const clicks = [];
  const peer = { id: 'peer-1', name: 'Alice', deviceType: 'desktop', browserInfo: 'Chrome' };

  ui.addPeerToGrid(peer, grid, (p, e) => clicks.push({ peerId: p.id, target: e.target }));

  const card = grid.querySelector('[data-peer-id="peer-1"]');
  assert.ok(card);
  assert.equal(card.tagName, 'DIV');
  assert.equal(card.listeners.has('click'), false, '.peer-card container must not bind click listener');

  const sendBtn = card.querySelector('.peer-card-main');
  const safetyBtn = card.querySelector('[data-role="safety-code"]');
  const actionBtn = card.querySelector('.peer-action-btn');

  assert.equal(sendBtn.tagName, 'BUTTON');
  assert.equal(sendBtn.type, 'button');
  assert.equal(safetyBtn.tagName, 'BUTTON');
  assert.equal(safetyBtn.type, 'button');
  assert.equal(safetyBtn.hidden, true);
  assert.equal(actionBtn.tagName, 'BUTTON');
  assert.equal(actionBtn.type, 'button');
  assert.ok(actionBtn.getAttribute('aria-label'));

  // No button nested inside another button
  assert.equal(sendBtn.querySelectorAll('button').length, 0);
  assert.equal(safetyBtn.querySelectorAll('button').length, 0);
  assert.equal(actionBtn.querySelectorAll('button').length, 0);

  // Clicking sendBtn and actionBtn dispatches onClick, while card itself does not
  sendBtn.dispatchClick({ target: sendBtn });
  actionBtn.dispatchClick({ target: actionBtn });
  assert.equal(clicks.length, 2);
});

test('updatePeerSafetyCode toggles hidden attribute and accessible label', () => {
  ui.updatePeerSafetyCode('peer-1', 'A1B2C3D4');
  const safetyBtn = grid.querySelector('[data-role="safety-code"]');
  assert.equal(safetyBtn.hidden, false);
  assert.equal(safetyBtn.classList.contains('visible'), true);
  assert.ok(safetyBtn.getAttribute('aria-label')?.includes('A1B2C3D4'));

  ui.updatePeerSafetyCode('peer-1', null);
  assert.equal(safetyBtn.hidden, true);
  assert.equal(safetyBtn.classList.contains('visible'), false);
  assert.equal(safetyBtn.textContent, '');
  assert.equal(safetyBtn.getAttribute('aria-label'), null);
});

test('updateTrustedBadge creates native button with aria-label and aria-hidden SVG', () => {
  const ctx = {
    ...SettingsMixin,
    peers: new Map([['peer-1', { id: 'peer-1', name: 'Alice' }]]),
  };

  ctx.updateTrustedBadge('peer-1', true);
  const badge = grid.querySelector('.peer-trusted-badge');
  assert.ok(badge);
  assert.equal(badge.tagName, 'BUTTON');
  assert.equal(badge.type, 'button');
  assert.ok(badge.getAttribute('aria-label'));
  assert.equal(badge.innerHTML.includes('aria-hidden="true"'), true);

  ctx.updateTrustedBadge('peer-1', false);
  assert.equal(grid.querySelector('.peer-trusted-badge'), null);
});

test('buildChatMessageElement wraps chat images in button and renders explicit retry button for failed messages', () => {
  const retried = [];
  const openedImages = [];
  const ctx = {
    ...ChatMixin,
    retryMessage: (peerId, idx) => retried.push([peerId, idx]),
    showImageFullscreen: (src) => openedImages.push(src),
    copyMessageText: () => {},
    copyImageToClipboard: () => {},
  };

  const imgMsg = ctx.buildChatMessageElement('peer-1', {
    type: 'received',
    messageType: 'image',
    imageData: 'data:image/png;base64,iVBORw0KGgo=',
    timestamp: Date.now(),
  }, 0);
  const imgBtn = imgMsg.querySelector('.chat-image-btn');
  assert.ok(imgBtn);
  assert.equal(imgBtn.tagName, 'BUTTON');
  assert.equal(imgBtn.type, 'button');
  assert.ok(imgBtn.getAttribute('aria-label'));
  imgBtn.dispatchClick();
  assert.deepEqual(openedImages, ['data:image/png;base64,iVBORw0KGgo=']);

  const failedMsg = ctx.buildChatMessageElement('peer-1', {
    type: 'sent',
    text: 'hello',
    failed: true,
    timestamp: Date.now(),
  }, 1);
  assert.equal(failedMsg.listeners.has('click'), false, 'div.chat-message.failed must not bind click listener');
  const retryBtn = failedMsg.querySelector('.chat-retry-btn');
  assert.ok(retryBtn);
  assert.equal(retryBtn.tagName, 'BUTTON');
  assert.equal(retryBtn.type, 'button');
  assert.ok(retryBtn.getAttribute('aria-label'));
  retryBtn.dispatchClick({ stopPropagation: () => {} });
  assert.deepEqual(retried, [['peer-1', 1]]);
});
