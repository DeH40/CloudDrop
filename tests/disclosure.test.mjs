/**
 * CloudDrop - Shared Disclosure Controller & Accessible Tooltip 单元测试
 *
 * 覆盖：
 *   - aria-expanded / aria-controls 同步
 *   - 打开时焦点移入（initialFocus 或首个可聚焦元素）与关闭时焦点恢复
 *   - Esc 关闭最上层 overlay，且优先级为 Modal > Tooltip > Disclosure
 *   - 点击外部关闭（不抢焦点）
 *   - 可访问 tooltip：hover / focus 显示、hover 到 tooltip 本体保持可见、Esc 关闭、aria-describedby 同步
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

class StubEl {
  constructor(id = '', tag = 'div') {
    this.id = id;
    this.tagName = tag.toUpperCase();
    this._classes = new Set();
    this._attrs = new Map();
    this._listeners = new Map();
    this.children = [];
    this.parentNode = null;
    this.style = {};
    this.textContent = '';
    this.isConnected = true;
    this.disabled = false;
    this.hidden = false;
    this.classList = {
      add: (c) => this._classes.add(c),
      remove: (c) => this._classes.delete(c),
      contains: (c) => this._classes.has(c),
      toggle: (c, on) => (on ? this._classes.add(c) : this._classes.delete(c))
    };
  }
  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    if (child.id) globalThis.__byId.set(child.id, child);
    return child;
  }
  setAttribute(k, v) {
    this._attrs.set(k, String(v));
  }
  getAttribute(k) {
    return this._attrs.has(k) ? this._attrs.get(k) : null;
  }
  removeAttribute(k) {
    this._attrs.delete(k);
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
  focus() {
    globalThis.document.activeElement = this;
  }
  contains(node) {
    if (!node) return false;
    if (node === this) return true;
    return this.children.some((c) => c.contains(node));
  }
  querySelector(sel) {
    if (sel.startsWith('#')) {
      const targetId = sel.slice(1);
      if (this.id === targetId) return this;
      for (const c of this.children) {
        const found = c.querySelector(sel);
        if (found) return found;
      }
      return null;
    }
    return this.querySelectorAll(sel)[0] || null;
  }
  querySelectorAll() {
    const result = [];
    const walk = (node) => {
      for (const c of node.children) {
        if (c.tagName === 'BUTTON' || c.tagName === 'INPUT') result.push(c);
        walk(c);
      }
    };
    walk(this);
    return result;
  }
  getBoundingClientRect() {
    return { left: 100, top: 120, width: 24, height: 24 };
  }
}

const byId = new Map();
globalThis.__byId = byId;

const body = new StubEl('body', 'body');
const docListeners = new Map();

function makeEl(id, tag = 'div', parent = body) {
  const el = new StubEl(id, tag);
  byId.set(id, el);
  if (parent) parent.appendChild(el);
  return el;
}

globalThis.window = { innerWidth: 1280 };
globalThis.document = {
  body,
  activeElement: body,
  getElementById: (id) => byId.get(id) || null,
  createElement: (tag) => new StubEl('', tag),
  querySelectorAll: () => [],
  querySelector: () => null,
  addEventListener: (type, fn) => {
    if (!docListeners.has(type)) docListeners.set(type, []);
    docListeners.get(type).push(fn);
  },
  dispatch: (type, ev) => {
    for (const fn of docListeners.get(type) || []) fn(ev);
  }
};

// Build test fixtures
const settingsBtn = makeEl('settingsBtn', 'button');
const settingsPopover = makeEl('settingsPopover', 'div');
const settingsClose = makeEl('settingsPopoverClose', 'button', settingsPopover);

const languageBtn = makeEl('languageBtn', 'button');
const languageMenu = makeEl('languageMenu', 'div');
const langZh = makeEl('langZh', 'button', languageMenu);

const chatTrigger = makeEl('peerMsgBtn', 'button');
const chatPanel = makeEl('chatPanel', 'div');
const chatInput = makeEl('chatInput', 'input', chatPanel);

const modal = makeEl('confirmDialog', 'div');
const outsideEl = makeEl('outsideArea', 'div');
const trustedBadge = makeEl('trustedBadge', 'button');

const ui = await import('../public/js/ui.js');
ui.setupModalCloseHandlers();

const pressEsc = () => {
  let prevented = false;
  document.dispatch('keydown', { key: 'Escape', preventDefault() { prevented = true; } });
  return prevented;
};

const clickAt = (target) => {
  document.dispatch('click', { target });
};

function resetAll() {
  ui.closeAllDisclosures({ restoreFocus: false });
  ui.dismissActiveTooltip();
  ui.hideAllModals();
  for (const id of ['settingsPopover', 'languageMenu', 'chatPanel']) {
    ui.unregisterDisclosure(id);
  }
  document.activeElement = body;
}

test('openDisclosure / closeDisclosure syncs aria-expanded, moves focus inside, and restores focus on Escape', () => {
  resetAll();
  ui.registerDisclosure('settingsPopover', { trigger: settingsBtn });
  assert.equal(settingsBtn.getAttribute('aria-expanded'), 'false');
  assert.equal(settingsBtn.getAttribute('aria-controls'), 'settingsPopover');

  settingsBtn.focus();
  ui.openDisclosure('settingsPopover', { trigger: settingsBtn });
  assert.equal(settingsPopover.classList.contains('active'), true);
  assert.equal(settingsBtn.getAttribute('aria-expanded'), 'true');
  assert.equal(document.activeElement, settingsClose, 'Focus should move to first focusable control');

  const prevented = pressEsc();
  assert.equal(prevented, true);
  assert.equal(settingsPopover.classList.contains('active'), false);
  assert.equal(settingsBtn.getAttribute('aria-expanded'), 'false');
  assert.equal(document.activeElement, settingsBtn, 'Focus should restore to trigger on Escape');
});

test('custom activeClass and initialFocus target work for languageMenu and chatPanel', () => {
  resetAll();
  ui.registerDisclosure('languageMenu', {
    trigger: languageBtn,
    activeClass: 'show',
    initialFocus: () => langZh
  });
  ui.registerDisclosure('chatPanel', {
    initialFocus: '#chatInput'
  });

  ui.openDisclosure('languageMenu', { trigger: languageBtn });
  assert.equal(languageMenu.classList.contains('show'), true);
  assert.equal(languageBtn.getAttribute('aria-expanded'), 'true');
  assert.equal(document.activeElement, langZh);

  ui.openDisclosure('chatPanel', { trigger: chatTrigger });
  assert.equal(chatPanel.classList.contains('active'), true);
  assert.equal(chatTrigger.getAttribute('aria-expanded'), 'true');
  assert.equal(document.activeElement, chatInput);

  // Escape closes topmost disclosure (#chatPanel) first, leaving #languageMenu open
  pressEsc();
  assert.equal(chatPanel.classList.contains('active'), false);
  assert.equal(document.activeElement, chatTrigger);
  assert.equal(languageMenu.classList.contains('show'), true);

  // Second Escape closes #languageMenu and restores focus to #languageBtn
  pressEsc();
  assert.equal(languageMenu.classList.contains('show'), false);
  assert.equal(document.activeElement, languageBtn);
});

test('outside click closes disclosure without stealing focus back to trigger', () => {
  resetAll();
  ui.registerDisclosure('settingsPopover', { trigger: settingsBtn });
  ui.openDisclosure('settingsPopover', { trigger: settingsBtn });

  outsideEl.focus();
  clickAt(outsideEl);
  assert.equal(settingsPopover.classList.contains('active'), false);
  assert.equal(settingsBtn.getAttribute('aria-expanded'), 'false');
  assert.equal(document.activeElement, outsideEl, 'Outside click should not yank focus back to trigger');
});

test('modal takes Escape precedence over stacked disclosure', () => {
  resetAll();
  ui.registerDisclosure('settingsPopover', { trigger: settingsBtn });
  ui.openDisclosure('settingsPopover', { trigger: settingsBtn });
  ui.showModal('confirmDialog');

  pressEsc();
  assert.equal(modal.classList.contains('active'), false, 'Topmost modal should close first');
  assert.equal(settingsPopover.classList.contains('active'), true, 'Underlying disclosure should remain open');

  pressEsc();
  assert.equal(settingsPopover.classList.contains('active'), false, 'Second Escape closes disclosure');
});

test('accessible tooltip opens on focus/hover, stays open when hovered, and closes on Escape', async () => {
  resetAll();
  ui.attachTooltip(trustedBadge, () => 'Untrust');

  // Focus opens tooltip and links aria-describedby
  trustedBadge.focus();
  trustedBadge.dispatch('focus');
  const tip = document.getElementById('accessibleTooltip');
  assert.ok(tip, 'Tooltip element should be created');
  assert.equal(tip.getAttribute('role'), 'tooltip');
  assert.equal(tip.textContent, 'Untrust');
  assert.equal(tip.classList.contains('visible'), true);
  assert.equal(trustedBadge.getAttribute('aria-describedby'), 'accessibleTooltip');

  // Escape dismisses tooltip immediately without moving focus
  pressEsc();
  assert.equal(tip.classList.contains('visible'), false);
  assert.equal(trustedBadge.getAttribute('aria-describedby'), null);
  assert.equal(document.activeElement, trustedBadge);

  // Hoverable: mouseleave on trigger followed by mouseenter on tooltip keeps tooltip visible
  document.activeElement = body;
  trustedBadge.dispatch('mouseenter');
  assert.equal(tip.classList.contains('visible'), true);
  trustedBadge.dispatch('mouseleave');
  tip.dispatch('mouseenter');
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(tip.classList.contains('visible'), true, 'Tooltip must remain visible while hovered');

  // Leaving tooltip hides it after grace period
  tip.dispatch('mouseleave');
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(tip.classList.contains('visible'), false);

  ui.detachTooltip(trustedBadge);
});
