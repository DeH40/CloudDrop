/**
 * CloudDrop - Optimistic chat status, retry, and unified send handler tests
 *
 * Uses a zero-dependency minimal DOM stub (matching tests/modal.test.mjs).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

// ---- Minimal DOM stub (installed before importing app.js / chat.js / ui.js) ----
class El {
  constructor(id = '', tag = 'div') {
    this.id = id;
    this.tagName = tag.toUpperCase();
    this._classes = new Set();
    this.children = [];
    this.parentNode = null;
    this.style = {};
    this.textContent = '';
    this._innerHTML = '';
    this.value = '';
    this.disabled = false;
    this.src = '';
    this.alt = '';
    this.title = '';
    this._attributes = new Map();
    this.scrollTop = 0;
    this.scrollHeight = 100;
    this._listeners = new Map();
    this.focused = false;
    this.classList = {
      add: (...cs) => { for (const c of cs) this._classes.add(c); },
      remove: (...cs) => { for (const c of cs) this._classes.delete(c); },
      contains: (c) => this._classes.has(c),
      toggle: (c, on) => (on ? this._classes.add(c) : this._classes.delete(c))
    };
  }

  get className() {
    return Array.from(this._classes).join(' ');
  }

  set className(val) {
    this._classes = new Set(String(val || '').trim().split(/\s+/).filter(Boolean));
  }

  get innerHTML() {
    return this._innerHTML;
  }

  set innerHTML(val) {
    this._innerHTML = String(val);
    if (val === '') {
      this.children = [];
    }
  }

  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  replaceChild(newChild, oldChild) {
    const idx = this.children.indexOf(oldChild);
    if (idx === -1) throw new Error('Node to replace is not a child of this node');
    oldChild.parentNode = null;
    newChild.parentNode = this;
    this.children[idx] = newChild;
    return oldChild;
  }

  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx !== -1) this.parentNode.children.splice(idx, 1);
    this.parentNode = null;
  }

  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  }

  removeEventListener(type, fn) {
    const list = this._listeners.get(type);
    if (list) this._listeners.set(type, list.filter((f) => f !== fn));
  }

  dispatch(type, ev = {}) {
    const event = {
      type,
      target: this,
      stopPropagation() { this._stopped = true; },
      preventDefault() { this._defaultPrevented = true; },
      ...ev
    };
    const results = [];
    for (const fn of this._listeners.get(type) || []) {
      results.push(fn(event));
    }
    if (!event._stopped && this.parentNode) {
      this.parentNode.dispatch(type, event);
    }
    return results;
  }

  click() {
    return this.dispatch('click', {});
  }

  focus() {
    this.focused = true;
  }

  setAttribute(name, value) {
    this._attributes.set(name, String(value));
  }

  getAttribute(name) {
    return this._attributes.has(name) ? this._attributes.get(name) : null;
  }

  querySelector(sel) {
    if (sel === '.chat-copy-btn') {
      if (!this._copyBtn) this._copyBtn = new El('', 'button');
      return this._copyBtn;
    }
    for (const child of this.children) {
      if (sel.startsWith('.') && child.classList.contains(sel.slice(1))) return child;
      if (child.tagName.toLowerCase() === sel.toLowerCase()) return child;
      const found = child.querySelector?.(sel);
      if (found) return found;
    }
    return null;
  }
}

const byId = new Map();
function setupDom() {
  byId.clear();
  const ids = [
    ['chatMessages', 'div'],
    ['chatInput', 'textarea'],
    ['sendChatMessage', 'button'],
    ['chatImagePreview', 'div'],
    ['previewImage', 'img'],
    ['chatTitle', 'div'],
    ['chatPanel', 'div'],
    ['imageFullscreenModal', 'div'],
    ['fullscreenImage', 'img'],
    ['toastContainer', 'div']
  ];
  for (const [id, tag] of ids) {
    byId.set(id, new El(id, tag));
  }

  globalThis.document = {
    body: { style: {} },
    getElementById: (id) => byId.get(id) || null,
    createElement: (tag) => new El('', tag),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {}
  };
  globalThis.requestAnimationFrame = (cb) => cb();
}

setupDom();

const { CloudDrop } = await import('../public/js/app.js');

function createAppInstance(sendTextImpl) {
  setupDom();
  const app = Object.create(CloudDrop.prototype);
  app.messageHistory = new Map();
  app.renderedChatCounts = new Map();
  app.renderedChatPeer = null;
  app.currentChatPeer = { id: 'peer-1', name: 'Alice' };
  app.unreadMessages = new Map();
  app.pendingImage = null;
  app.sentPayloads = [];
  app.fullscreenImages = [];
  app.showImageFullscreen = (url) => {
    app.fullscreenImages.push(url);
  };
  app.webrtc = {
    sendText: async (peerId, payload) => {
      app.sentPayloads.push({ peerId, payload });
      if (sendTextImpl) return await sendTextImpl(peerId, payload);
    }
  };
  // Render initial empty state for peer-1
  app.renderChatHistory('peer-1');
  return app;
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('text send success transitions optimistic node from .sending to sent in place', async () => {
  const gate = deferred();
  const app = createAppInstance(() => gate.promise);

  const input = byId.get('chatInput');
  const container = byId.get('chatMessages');
  input.value = 'Hello world';

  const sendPromise = app.handleSendChat();

  // Optimistic message rendered with .sending
  assert.equal(container.children.length, 1);
  const sendingEl = container.children[0];
  assert.equal(sendingEl.classList.contains('sending'), true);
  assert.equal(sendingEl.classList.contains('failed'), false);
  assert.equal(input.value, '');
  assert.equal(input.disabled, true);

  // Resolve transport
  gate.resolve();
  await sendPromise;

  // Node replaced in place with sent state
  assert.equal(container.children.length, 1);
  const sentEl = container.children[0];
  assert.notEqual(sentEl, sendingEl, 'refreshChatMessage should replace optimistic DOM node');
  assert.equal(sentEl.classList.contains('sending'), false);
  assert.equal(sentEl.classList.contains('failed'), false);
  assert.equal((sentEl._listeners.get('click') || []).length, 0);
  assert.equal(input.disabled, false);
  assert.equal(app.getMessageHistory('peer-1')[0].sending, false);
});

test('text send failure transitions to .failed and enables click-to-retry', async () => {
  let shouldFail = true;
  const app = createAppInstance(async () => {
    if (shouldFail) throw new Error('network down');
  });

  const input = byId.get('chatInput');
  const container = byId.get('chatMessages');
  input.value = 'Retry me';

  await app.handleSendChat();

  // DOM node should now be .failed with an explicit native retry button
  assert.equal(container.children.length, 1);
  const failedEl = container.children[0];
  assert.equal(failedEl.classList.contains('sending'), false);
  assert.equal(failedEl.classList.contains('failed'), true);
  assert.equal((failedEl._listeners.get('click') || []).length, 0);
  const retryBtn = failedEl.querySelector('.chat-retry-btn');
  assert.ok(retryBtn, 'failed text message should render explicit .chat-retry-btn');
  assert.equal(retryBtn.tagName, 'BUTTON');
  assert.equal(retryBtn.type, 'button');

  // Click retry button
  const retryGate = deferred();
  shouldFail = false;
  app.webrtc.sendText = async (peerId, payload) => {
    app.sentPayloads.push({ peerId, payload });
    return await retryGate.promise;
  };

  const retryResults = retryBtn.click();
  // Immediately transitions to .sending
  const retryingEl = container.children[0];
  assert.equal(retryingEl.classList.contains('sending'), true);
  assert.equal(retryingEl.classList.contains('failed'), false);

  retryGate.resolve();
  await Promise.all(retryResults);

  // After retry succeeds, transitions to sent
  const sentEl = container.children[0];
  assert.equal(sentEl.classList.contains('sending'), false);
  assert.equal(sentEl.classList.contains('failed'), false);
  assert.equal(app.sentPayloads.length, 2);
  assert.equal(app.sentPayloads[1].payload, 'Retry me');
});

test('queued image plus typed text sends only the image and leaves text untouched for next send', async () => {
  const app = createAppInstance();
  const input = byId.get('chatInput');
  const preview = byId.get('chatImagePreview');
  const previewImg = byId.get('previewImage');
  const sampleImage = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';

  app.pendingImage = { dataUrl: sampleImage, file: { name: 'photo.jpg' } };
  preview.style.display = 'block';
  previewImg.src = sampleImage;
  input.value = 'Caption for next message';

  // Wire unified click handler on #sendChatMessage
  const sendBtn = byId.get('sendChatMessage');
  sendBtn.addEventListener('click', () => app.handleSendChat());

  // First click sends only the queued image
  await Promise.all(sendBtn.click());

  assert.equal(app.sentPayloads.length, 1, 'must not double-send text alongside image');
  const parsed = JSON.parse(app.sentPayloads[0].payload);
  assert.equal(parsed.type, 'image');
  assert.equal(parsed.data, sampleImage);
  assert.equal(app.pendingImage, null);
  assert.equal(preview.style.display, 'none');
  assert.equal(input.value, 'Caption for next message', 'typed text must remain untouched');

  // Second send sends the remaining typed text
  await Promise.all(sendBtn.click());

  assert.equal(app.sentPayloads.length, 2);
  assert.equal(app.sentPayloads[1].payload, 'Caption for next message');
  assert.equal(input.value, '');
});

test('failed image message disables fullscreen click and supports click-to-retry', async () => {
  let failOnce = true;
  const app = createAppInstance(async () => {
    if (failOnce) {
      failOnce = false;
      throw new Error('datachannel closed');
    }
  });

  const container = byId.get('chatMessages');
  const sampleImage = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';
  app.pendingImage = { dataUrl: sampleImage, file: { name: 'shot.png' } };

  await app.handleSendChat();

  // Preview cleared, optimistic image saved and marked failed
  assert.equal(app.pendingImage, null);
  assert.equal(container.children.length, 1);
  const failedImgMsg = container.children[0];
  assert.equal(failedImgMsg.classList.contains('failed'), true);
  assert.equal(failedImgMsg.classList.contains('sending'), false);
  assert.equal((failedImgMsg._listeners.get('click') || []).length, 0);

  // Fullscreen preview button must be suppressed while failed
  const imgEl = failedImgMsg.querySelector('img');
  assert.ok(imgEl, 'image element should be rendered inside failed image message');
  assert.equal((imgEl._listeners.get('click') || []).length, 0, 'fullscreen click must be suppressed while failed');
  assert.equal(failedImgMsg.querySelector('.chat-image-btn'), null, 'fullscreen button must not render while failed');

  // Explicit native retry button triggers retry
  const retryBtn = failedImgMsg.querySelector('.chat-retry-btn');
  assert.ok(retryBtn, 'failed image message should render explicit .chat-retry-btn');
  assert.equal(retryBtn.tagName, 'BUTTON');
  assert.equal(retryBtn.type, 'button');
  await Promise.all(retryBtn.click());

  assert.equal(app.fullscreenImages.length, 0);
  assert.equal(app.sentPayloads.length, 2);
  const retriedPayload = JSON.parse(app.sentPayloads[1].payload);
  assert.deepEqual(retriedPayload, { type: 'image', data: sampleImage });

  // After retry succeeds, message is no longer failed and .chat-image-btn opens fullscreen
  const sentImgMsg = container.children[0];
  assert.equal(sentImgMsg.classList.contains('failed'), false);
  assert.equal(sentImgMsg.classList.contains('sending'), false);
  assert.equal(sentImgMsg.querySelector('.chat-retry-btn'), null);
  const sentImgBtn = sentImgMsg.querySelector('.chat-image-btn');
  assert.ok(sentImgBtn, 'sent image should be wrapped in .chat-image-btn');
  sentImgBtn.click();
  assert.deepEqual(app.fullscreenImages, [sampleImage]);
});

test('over-budget image shows error without saving a failed bubble or clearing preview', async () => {
  const app = createAppInstance();
  const container = byId.get('chatMessages');
  const oversized = 'data:image/jpeg;base64,' + 'A'.repeat(100001);
  app.pendingImage = { dataUrl: oversized, file: { name: 'huge.jpg' } };

  await app.handleSendChat();

  assert.equal(app.sentPayloads.length, 0);
  assert.equal(app.getMessageHistory('peer-1').length, 0);
  assert.equal(app.pendingImage.dataUrl, oversized, 'preview should not be cleared when budget check fails');
  // Container still shows empty state rather than a failed bubble
  assert.equal(container.children[0].classList.contains('chat-empty-state'), true);
});

test('switching peers during in-flight send updates stored state without clobbering active peer DOM', async () => {
  const gate = deferred();
  const app = createAppInstance(() => gate.promise);

  // Seed peer-2 with an existing message
  app.saveMessage('peer-2', { type: 'received', text: 'Hi from Bob', timestamp: Date.now() });

  const input = byId.get('chatInput');
  const container = byId.get('chatMessages');
  input.value = 'In-flight to Alice';

  const sendPromise = app.handleSendChat();
  assert.equal(app.getMessageHistory('peer-1')[0].sending, true);

  // Switch to peer-2 before peer-1 send settles
  app.openChatPanel({ id: 'peer-2', name: 'Bob' });
  assert.equal(app.renderedChatPeer, 'peer-2');
  assert.equal(container.children.length, 1);
  const bobEl = container.children[0];

  // Settle peer-1 send
  gate.resolve();
  await sendPromise;

  // peer-1 stored state updated, peer-2 DOM untouched
  assert.equal(app.getMessageHistory('peer-1')[0].sending, false);
  assert.equal(app.renderedChatPeer, 'peer-2');
  assert.equal(container.children[0], bobEl, 'peer-2 DOM must not be overwritten');

  // Switching back to peer-1 renders the updated sent state
  app.openChatPanel({ id: 'peer-1', name: 'Alice' });
  assert.equal(container.children.length, 1);
  assert.equal(container.children[0].classList.contains('sending'), false);
  assert.equal(container.children[0].classList.contains('failed'), false);
});
