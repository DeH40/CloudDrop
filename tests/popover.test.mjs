/**
 * CloudDrop - Popover positioning and RTL anchoring unit tests
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

class MockEl {
  constructor(id = '', { rect = null, offsetWidth = 0, arrow = null } = {}) {
    this.id = id;
    this.style = {};
    this._rect = rect || { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 };
    this.offsetWidth = offsetWidth;
    this._arrow = arrow;
    this._classes = new Set();
    this._listeners = new Map();
    this.classList = {
      add: (c) => this._classes.add(c),
      remove: (c) => this._classes.delete(c),
      contains: (c) => this._classes.has(c),
      toggle: (c, on) => {
        if (on === undefined) {
          if (this._classes.has(c)) {
            this._classes.delete(c);
            return false;
          }
          this._classes.add(c);
          return true;
        }
        if (on) this._classes.add(c);
        else this._classes.delete(c);
        return Boolean(on);
      }
    };
  }
  getBoundingClientRect() {
    return this._rect;
  }
  querySelector(sel) {
    if (this._arrow && (sel.includes('arrow') || sel === '.settings-popover-arrow, .share-popover-arrow')) {
      return this._arrow;
    }
    return null;
  }
  contains(target) {
    return target === this;
  }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  }
  dispatch(type, ev = { stopPropagation() {} }) {
    for (const fn of this._listeners.get(type) || []) fn(ev);
  }
}

const byId = new Map();
const winListeners = new Map();

globalThis.window = {
  innerWidth: 1280,
  addEventListener(type, fn) {
    if (!winListeners.has(type)) winListeners.set(type, []);
    winListeners.get(type).push(fn);
  },
  dispatch(type, ev = {}) {
    for (const fn of winListeners.get(type) || []) fn(ev);
  }
};

globalThis.document = {
  documentElement: { clientWidth: 1280, dir: 'ltr' },
  body: { style: {} },
  getElementById: (id) => byId.get(id) || null,
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener: () => {}
};

Object.defineProperty(globalThis, 'navigator', {
  value: { userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' },
  configurable: true,
  writable: true
});

const ui = await import('../public/js/ui.js');
const { SettingsMixin } = await import('../public/js/settings.js');

test('positionPopover centers popover and arrow beneath trigger when space allows', () => {
  window.innerWidth = 1280;
  const trigger = new MockEl('shareRoomBtn', {
    rect: { left: 960, right: 992, top: 20, bottom: 52, width: 32, height: 32 }
  });
  const arrow = new MockEl('arrow', { offsetWidth: 16 });
  const popover = new MockEl('sharePopover', { offsetWidth: 320, arrow });

  const pos = ui.positionPopover(trigger, popover);

  // Trigger center = 976; idealLeft = 976 - 160 = 816; maxLeft = 1280 - 320 - 12 = 948
  assert.deepEqual(pos, { top: 64, left: 816, arrowLeft: 152 });
  assert.equal(popover.style.top, '64px');
  assert.equal(popover.style.left, '816px');
  assert.equal(popover.style.right, 'auto');
  assert.equal(arrow.style.left, '152px');
  assert.equal(arrow.style.right, 'auto');
});

test('positionPopover clamps to right viewport padding in LTR near right edge', () => {
  window.innerWidth = 1280;
  const trigger = new MockEl('settingsBtn', {
    rect: { left: 1200, right: 1236, top: 20, bottom: 56, width: 36, height: 36 }
  });
  const arrow = new MockEl('arrow', { offsetWidth: 16 });
  const popover = new MockEl('settingsPopover', { offsetWidth: 360, arrow });

  const pos = ui.positionPopover(trigger, popover);

  // Trigger center = 1218; maxLeft = 1280 - 360 - 12 = 908; arrowLeft = 1218 - 908 - 8 = 302
  assert.deepEqual(pos, { top: 68, left: 908, arrowLeft: 302 });
  assert.equal(popover.style.left, '908px');
  assert.equal(arrow.style.left, '302px');
});

test('positionPopover clamps to left viewport padding (12px) in RTL near left edge', () => {
  window.innerWidth = 1280;
  const trigger = new MockEl('settingsBtn', {
    rect: { left: 44, right: 80, top: 20, bottom: 56, width: 36, height: 36 }
  });
  const arrow = new MockEl('arrow', { offsetWidth: 16 });
  const popover = new MockEl('settingsPopover', { offsetWidth: 360, arrow });

  const pos = ui.positionPopover(trigger, popover);

  // Trigger center = 62; clamped left = 12; arrowLeft = 62 - 12 - 8 = 42
  assert.deepEqual(pos, { top: 68, left: 12, arrowLeft: 42 });
  assert.equal(popover.style.left, '12px');
  assert.equal(arrow.style.left, '42px');
});

test('positionPopover clamps arrow inside popover bounds when trigger is at extreme edge', () => {
  window.innerWidth = 800;
  const trigger = new MockEl('edgeBtn', {
    rect: { left: 4, right: 24, top: 10, bottom: 40, width: 20, height: 30 }
  });
  const arrow = new MockEl('arrow', { offsetWidth: 16 });
  const popover = new MockEl('popover', { offsetWidth: 360, arrow });

  const pos = ui.positionPopover(trigger, popover);

  // Trigger center = 14; left = 12; idealArrowLeft = 14 - 12 - 8 = -6 -> clamped to arrowPadding 16
  assert.deepEqual(pos, { top: 52, left: 12, arrowLeft: 16 });
});

test('setupSettingsPopover anchors on open and repositions on resize and localeChanged', () => {
  window.innerWidth = 1280;
  const settingsBtn = new MockEl('settingsBtn', {
    rect: { left: 1200, right: 1236, top: 20, bottom: 56, width: 36, height: 36 }
  });
  const arrow = new MockEl('settingsArrow', { offsetWidth: 16 });
  const settingsPopover = new MockEl('settingsPopover', { offsetWidth: 360, arrow });
  const closeBtn = new MockEl('settingsPopoverClose');

  byId.set('settingsBtn', settingsBtn);
  byId.set('settingsPopover', settingsPopover);
  byId.set('settingsPopoverClose', closeBtn);

  const fakeApp = {
    syncSettingsToUI() {},
    syncTrustedDevicesToUI() {}
  };

  SettingsMixin.setupSettingsPopover.call(fakeApp);

  // Open in LTR
  settingsBtn.dispatch('click');
  assert.equal(settingsPopover.classList.contains('active'), true);
  assert.equal(settingsPopover.style.left, '908px');
  assert.equal(arrow.style.left, '302px');

  // Switch to RTL (trigger moves to top-left) and dispatch localeChanged
  settingsBtn._rect = { left: 44, right: 80, top: 20, bottom: 56, width: 36, height: 36 };
  window.dispatch('localeChanged');
  assert.equal(settingsPopover.style.left, '12px');
  assert.equal(arrow.style.left, '42px');

  // Resize window (trigger shifts) and dispatch resize
  window.innerWidth = 900;
  settingsBtn._rect = { left: 500, right: 536, top: 20, bottom: 56, width: 36, height: 36 };
  window.dispatch('resize');
  // center = 518; idealLeft = 518 - 180 = 338; maxLeft = 900 - 360 - 12 = 528
  assert.equal(settingsPopover.style.left, '338px');
  assert.equal(arrow.style.left, '172px');

  // Close popover
  closeBtn.dispatch('click');
  assert.equal(settingsPopover.classList.contains('active'), false);
});
