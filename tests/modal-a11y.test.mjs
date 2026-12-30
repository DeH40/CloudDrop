/**
 * CloudDrop - Accessible Modal Controller 单元测试
 *
 * 验证：
 * 1. public/index.html 中全部 13 个弹窗的 ARIA 语义与 12 个关闭按钮的可访问名称
 * 2. ui.js 集中式弹窗控制器的焦点进入、Tab 焦点锁定、背景 inert 隔离、堆叠弹窗与焦点恢复
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// ---- 带焦点与属性能力的最小 DOM stub ----
class A11yEl {
  constructor(id = '', tag = 'div') {
    this.id = id;
    this.tagName = tag.toUpperCase();
    this._classes = new Set();
    this._attrs = new Map();
    this.children = [];
    this.parentElement = null;
    this.style = {};
    this.disabled = false;
    this.hidden = false;
    this.inert = false;
    this.isConnected = true;
    this.textContent = '';
    this.innerHTML = '';
    this._listeners = new Map();
    this.classList = {
      add: (c) => this._classes.add(c),
      remove: (c) => this._classes.delete(c),
      contains: (c) => this._classes.has(c),
      toggle: (c, on) => (on ? this._classes.add(c) : this._classes.delete(c))
    };
  }
  appendChild(child) {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  setAttribute(name, value) {
    this._attrs.set(name, String(value));
    if (name === 'inert') this.inert = true;
  }
  getAttribute(name) {
    return this._attrs.has(name) ? this._attrs.get(name) : null;
  }
  hasAttribute(name) {
    return this._attrs.has(name);
  }
  removeAttribute(name) {
    this._attrs.delete(name);
    if (name === 'inert') this.inert = false;
  }
  focus() {
    if (this.disabled || this.inert || this.closest('[inert]') || this.style.display === 'none') return;
    globalThis.document.activeElement = this;
  }
  contains(node) {
    let cur = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentElement;
    }
    return false;
  }
  closest(sel) {
    let cur = this;
    while (cur) {
      if (sel === '.modal' && cur._classes.has('modal')) return cur;
      if (sel === '[hidden]' && cur.hidden) return cur;
      if (sel === '[inert]' && (cur.inert || cur._attrs.has('inert'))) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    const l = this._listeners.get(type);
    if (l) this._listeners.set(type, l.filter((f) => f !== fn));
  }
  querySelector(sel) {
    if (sel.startsWith('#')) {
      const targetId = sel.slice(1);
      const all = this._descendants();
      return all.find((el) => el.id === targetId) || null;
    }
    return null;
  }
  querySelectorAll(sel) {
    const all = this._descendants();
    if (sel.includes('button') || sel.includes('input')) {
      return all.filter((el) => {
        if (['BUTTON', 'INPUT', 'TEXTAREA', 'SELECT', 'A'].includes(el.tagName)) {
          return !el.disabled;
        }
        const ti = el.getAttribute('tabindex');
        return ti !== null && ti !== '-1';
      });
    }
    return [];
  }
  _descendants() {
    const result = [];
    const walk = (node) => {
      for (const ch of node.children) {
        result.push(ch);
        walk(ch);
      }
    };
    walk(this);
    return result;
  }
}

const byId = new Map();
const docListeners = new Map();
const rafQueue = [];

const app = new A11yEl('app', 'div');
const header = new A11yEl('header', 'header');
const main = new A11yEl('main', 'main');
const toastContainer = new A11yEl('toastContainer', 'div');
const openEditBtn = new A11yEl('editDeviceName', 'button');
const openSettingsBtn = new A11yEl('navSettings', 'button');
const openImageBtn = new A11yEl('chatImageTrigger', 'button');

header.appendChild(openEditBtn);
main.appendChild(openSettingsBtn);
main.appendChild(openImageBtn);

const editModal = new A11yEl('editNameModal', 'div');
editModal.classList.add('modal');
const editClose = new A11yEl('editNameModalClose', 'button');
const nameInput = new A11yEl('nameInput', 'input');
const editCancel = new A11yEl('editNameCancel', 'button');
const editConfirm = new A11yEl('editNameConfirm', 'button');
editModal.appendChild(editClose);
editModal.appendChild(nameInput);
editModal.appendChild(editCancel);
editModal.appendChild(editConfirm);

const settingsModal = new A11yEl('mobileSettingsModal', 'div');
settingsModal.classList.add('modal');
const settingsClose = new A11yEl('mobileSettingsClose', 'button');
const settingsEditBtn = new A11yEl('settingsEditName', 'button');
settingsModal.appendChild(settingsClose);
settingsModal.appendChild(settingsEditBtn);

const imageModal = new A11yEl('imageFullscreenModal', 'div');
imageModal.classList.add('image-fullscreen-modal');
const closeFullscreenBtn = new A11yEl('closeFullscreenImage', 'button');
imageModal.appendChild(closeFullscreenBtn);

const emptyModal = new A11yEl('emptyModal', 'div');
emptyModal.classList.add('modal');

for (const child of [header, main, toastContainer, editModal, settingsModal, imageModal, emptyModal]) {
  app.appendChild(child);
}

for (const el of [
  app, header, main, toastContainer, openEditBtn, openSettingsBtn, openImageBtn,
  editModal, editClose, nameInput, editCancel, editConfirm,
  settingsModal, settingsClose, settingsEditBtn,
  imageModal, closeFullscreenBtn, emptyModal
]) {
  if (el.id) byId.set(el.id, el);
}

const body = new A11yEl('', 'body');
globalThis.requestAnimationFrame = (cb) => {
  rafQueue.push(cb);
  return rafQueue.length;
};
const flushRaf = () => {
  while (rafQueue.length > 0) {
    const cb = rafQueue.shift();
    cb();
  }
};

globalThis.document = {
  body,
  documentElement: new A11yEl('', 'html'),
  activeElement: body,
  getElementById: (id) => byId.get(id) || null,
  querySelector: (sel) => (sel === 'main' ? main : null),
  querySelectorAll: (sel) => {
    if (sel.includes('.modal.active')) {
      return [editModal, settingsModal, imageModal, emptyModal].filter((m) => m.classList.contains('active'));
    }
    return [];
  },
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

const pressKey = (key, shiftKey = false) => {
  let prevented = false;
  document.dispatch('keydown', {
    key,
    shiftKey,
    preventDefault: () => { prevented = true; }
  });
  return prevented;
};

const reset = () => {
  ui.hideAllModals();
  flushRaf();
  openEditBtn.isConnected = true;
  openSettingsBtn.isConnected = true;
  openImageBtn.isConnected = true;
  editClose.disabled = false;
  nameInput.disabled = false;
  editCancel.disabled = false;
  editConfirm.disabled = false;
  document.activeElement = body;
};

test('HTML: 全部 13 个弹窗具备 ARIA dialog/alertdialog 语义与可访问名称', () => {
  const html = fs.readFileSync(path.resolve('public/index.html'), 'utf8');

  const standardModals = [
    ['peerVerifyModal', 'peerVerifyModalTitle'],
    ['transferModal', 'modalTitle'],
    ['receiveModal', 'receiveModalTitle'],
    ['textModal', 'textModalTitle'],
    ['receivedTextModal', 'receivedTextModalTitle'],
    ['fileDownloadModal', 'fileDownloadModalTitle'],
    ['editNameModal', 'editNameModalTitle'],
    ['joinRoomModal', 'joinRoomModalTitle'],
    ['createSecureRoomModal', 'createSecureRoomModalTitle'],
    ['mobileSettingsModal', 'mobileSettingsModalTitle'],
    ['mobileShareModal', 'mobileShareModalTitle']
  ];

  for (const [id, titleId] of standardModals) {
    const tagMatch = html.match(new RegExp(`<div[^>]*id="${id}"[^>]*>`));
    assert.ok(tagMatch, `应存在弹窗 #${id}`);
    assert.match(tagMatch[0], /role="dialog"/, `#${id} 应有 role="dialog"`);
    assert.match(tagMatch[0], /aria-modal="true"/, `#${id} 应有 aria-modal="true"`);
    assert.match(tagMatch[0], new RegExp(`aria-labelledby="${titleId}"`), `#${id} 应指向 #${titleId}`);
    assert.match(html, new RegExp(`id="${titleId}"`), `应存在标题元素 #${titleId}`);
  }

  const confirmTag = html.match(/<div[^>]*id="confirmDialog"[^>]*>/);
  assert.ok(confirmTag, '应存在 #confirmDialog');
  assert.match(confirmTag[0], /role="alertdialog"/);
  assert.match(confirmTag[0], /aria-modal="true"/);
  assert.match(confirmTag[0], /aria-labelledby="confirmTitle"/);
  assert.match(confirmTag[0], /aria-describedby="confirmMessage"/);

  const imageTag = html.match(/<div[^>]*id="imageFullscreenModal"[^>]*>/);
  assert.ok(imageTag, '应存在 #imageFullscreenModal');
  assert.match(imageTag[0], /role="dialog"/);
  assert.match(imageTag[0], /aria-modal="true"/);
  assert.match(imageTag[0], /data-i18n-aria-label="chat\.imageFullscreen"/);
  assert.match(imageTag[0], /aria-label="[^"]+"/);
});

test('HTML: 全部 12 个纯图标关闭按钮具备本地化 aria-label 且装饰 SVG 标记 aria-hidden', () => {
  const html = fs.readFileSync(path.resolve('public/index.html'), 'utf8');
  const closeButtonIds = [
    'peerVerifyClose',
    'modalClose',
    'receiveModalClose',
    'textModalClose',
    'receivedTextModalClose',
    'fileDownloadModalClose',
    'editNameModalClose',
    'joinRoomModalClose',
    'createSecureRoomClose',
    'closeFullscreenImage',
    'mobileSettingsClose',
    'mobileShareClose'
  ];

  for (const id of closeButtonIds) {
    const block = html.match(new RegExp(`<button[^>]*id="${id}"[^>]*>[\\s\\S]*?<\\/button>`));
    assert.ok(block, `应存在关闭按钮 #${id}`);
    assert.match(block[0], /data-i18n-aria-label="common\.close"/, `#${id} 应有 data-i18n-aria-label="common.close"`);
    assert.match(block[0], /aria-label="[^"]+"/, `#${id} 应有非空 aria-label`);
    assert.match(block[0], /<svg[^>]*aria-hidden="true"/, `#${id} 内的装饰 SVG 应有 aria-hidden="true"`);
  }
});

test('showModal: 通过 requestAnimationFrame 将焦点移入 initialFocus、首个可聚焦元素或弹窗容器', () => {
  reset();
  openEditBtn.focus();
  ui.showModal('editNameModal', { initialFocus: '#nameInput' });
  assert.equal(document.activeElement, openEditBtn, 'rAF 前不应过早同步聚焦');
  flushRaf();
  assert.equal(document.activeElement, nameInput, 'rAF 后应聚焦 initialFocus 指定的 #nameInput');
  ui.hideModal('editNameModal');

  // 无 initialFocus 时聚焦首个可见可聚焦元素
  ui.showModal('editNameModal');
  flushRaf();
  assert.equal(document.activeElement, editClose);
  ui.hideModal('editNameModal');

  // 无可聚焦子元素时回退到弹窗容器本身（tabindex="-1"）
  ui.showModal('emptyModal');
  flushRaf();
  assert.equal(document.activeElement, emptyModal);
  assert.equal(emptyModal.getAttribute('tabindex'), '-1');
});

test('背景 inert 与 aria-hidden 隔离：保留顶层弹窗与 #toastContainer 可交互，支持堆叠弹窗', () => {
  reset();
  openSettingsBtn.focus();
  ui.showModal('mobileSettingsModal');
  flushRaf();

  assert.equal(header.inert, true);
  assert.equal(header.getAttribute('aria-hidden'), 'true');
  assert.equal(main.inert, true);
  assert.equal(toastContainer.inert, false, '#toastContainer 不得被 inert 隔离');
  assert.equal(toastContainer.getAttribute('aria-hidden'), null);
  assert.equal(settingsModal.inert, false);
  assert.equal(settingsModal.getAttribute('aria-hidden'), null);

  // 在 #mobileSettingsModal 上堆叠打开 #editNameModal
  settingsEditBtn.focus();
  ui.showModal('editNameModal', { initialFocus: '#nameInput' });
  flushRaf();
  assert.equal(document.activeElement, nameInput);
  assert.equal(settingsModal.inert, true, '底层弹窗应被设为 inert');
  assert.equal(settingsModal.getAttribute('aria-hidden'), 'true');
  assert.equal(editModal.inert, false, '顶层弹窗必须可交互');
  assert.equal(toastContainer.inert, false);

  // 关闭顶层 #editNameModal → 恢复 #mobileSettingsModal 交互性与触发焦点
  ui.hideModal('editNameModal');
  assert.equal(settingsModal.inert, false);
  assert.equal(settingsModal.getAttribute('aria-hidden'), null);
  assert.equal(document.activeElement, settingsEditBtn);

  // 关闭 #mobileSettingsModal → 恢复主页面交互性与原始触发焦点
  ui.hideModal('mobileSettingsModal');
  assert.equal(header.inert, false);
  assert.equal(header.getAttribute('aria-hidden'), null);
  assert.equal(main.inert, false);
  assert.equal(document.activeElement, openSettingsBtn);
});

test('Tab / Shift+Tab 焦点锁定：在顶层弹窗内循环，并动态响应 disabled 状态变化', () => {
  reset();
  openEditBtn.focus();
  ui.showModal('editNameModal', { initialFocus: '#nameInput' });
  flushRaf();

  // 在最后一个元素上按 Tab → 回到第一个元素
  editConfirm.focus();
  assert.equal(pressKey('Tab', false), true);
  assert.equal(document.activeElement, editClose);

  // 在第一个元素上按 Shift+Tab → 跳到最后一个元素
  assert.equal(pressKey('Tab', true), true);
  assert.equal(document.activeElement, editConfirm);

  // 动态禁用末尾按钮（模拟 busy 状态）→ 重新查询并跳过禁用元素
  editConfirm.disabled = true;
  editCancel.focus();
  assert.equal(pressKey('Tab', false), true);
  assert.equal(document.activeElement, editClose);
  assert.equal(pressKey('Tab', true), true);
  assert.equal(document.activeElement, editCancel);

  // 全部控件被禁用时，焦点锁在弹窗容器上
  editClose.disabled = true;
  nameInput.disabled = true;
  editCancel.disabled = true;
  assert.equal(pressKey('Tab', false), true);
  assert.equal(document.activeElement, editModal);
});

test('焦点恢复回退：触发元素已从文档移除时聚焦安全回退容器 <main>', () => {
  reset();
  openEditBtn.focus();
  ui.showModal('editNameModal', { initialFocus: '#nameInput' });
  flushRaf();

  openEditBtn.isConnected = false;
  ui.hideModal('editNameModal');
  assert.equal(document.activeElement, main);
  assert.equal(main.getAttribute('tabindex'), '-1');
});

test('imageFullscreenModal 纳入 modalStack：打开聚焦关闭按钮，Esc 关闭并恢复焦点', () => {
  reset();
  openImageBtn.focus();
  ui.showModal('imageFullscreenModal', { initialFocus: '#closeFullscreenImage' });
  flushRaf();

  assert.equal(document.activeElement, closeFullscreenBtn);
  assert.equal(pressKey('Tab', false), true);
  assert.equal(document.activeElement, closeFullscreenBtn);

  assert.equal(pressKey('Escape', false), true);
  assert.equal(imageModal.classList.contains('active'), false);
  assert.equal(document.activeElement, openImageBtn);
});
