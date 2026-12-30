/**
 * CloudDrop - Notification permission & default-off regression tests
 *
 * Covers:
 * - Default-off config and HTML inputs (no hardcoded checked)
 * - No Notification.requestPermission() on startup
 * - Preservation of already-granted returning users
 * - Silent reset of stale enableNotifications: true when permission != granted or unsupported
 * - Explicit toggle behavior for default (grant/deny), granted, blocked (denied), and unsupported states
 * - Locale completeness for all 9 locale files
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = join(__dirname, '..');

// Avoid 3s toast cleanup timers keeping the test process alive
const origSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => {
  const handle = origSetTimeout(fn, ms, ...args);
  if (handle && typeof handle.unref === 'function') handle.unref();
  return handle;
};

// ---- Minimal DOM & Storage stubs (installed before importing ui.js / settings.js) ----
class StubElement {
  constructor(id = '', tag = 'div') {
    this.id = id;
    this.tagName = tag.toUpperCase();
    this.checked = false;
    this.value = '';
    this.className = '';
    this._innerHTML = '';
    this._textContent = '';
    this.style = {};
    this.children = [];
    this._classes = new Set();
    this._listeners = new Map();
    this.classList = {
      add: (c) => this._classes.add(c),
      remove: (c) => this._classes.delete(c),
      contains: (c) => this._classes.has(c),
      toggle: (c, on) => (on ? this._classes.add(c) : this._classes.delete(c)),
    };
  }
  get textContent() {
    return this._textContent;
  }
  set textContent(val) {
    this._textContent = val == null ? '' : String(val);
    this._innerHTML = this._textContent
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;');
  }
  get innerHTML() {
    return this._innerHTML;
  }
  set innerHTML(val) {
    this._innerHTML = String(val);
  }
  appendChild(child) {
    this.children.push(child);
    return child;
  }
  remove() {}
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  }
  async dispatchAsync(type, ev = {}) {
    const handlers = this._listeners.get(type) || [];
    for (const fn of handlers) {
      await fn(ev);
    }
  }
}

const byId = new Map();
const storageData = new Map();

globalThis.localStorage = {
  getItem: (k) => (storageData.has(k) ? storageData.get(k) : null),
  setItem: (k, v) => {
    storageData.set(k, String(v));
  },
  removeItem: (k) => {
    storageData.delete(k);
  },
  clear: () => {
    storageData.clear();
  },
};

globalThis.document = {
  body: { style: {} },
  documentElement: { setAttribute() {}, style: {} },
  getElementById: (id) => byId.get(id) || null,
  createElement: (tag) => new StubElement('', tag),
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener: () => {},
};

const { DEFAULT_SETTINGS, STORAGE_KEYS } = await import(
  '../public/js/config.js'
);
const ui = await import('../public/js/ui.js');
const { SettingsMixin } = await import('../public/js/settings.js');
const { i18n } = await import('../public/js/i18n.js');

// Load English translations into i18n so toast assertions verify real localized strings
const enLocale = JSON.parse(
  readFileSync(join(ROOT_DIR, 'public/locales/en.json'), 'utf8'),
);
i18n.locale = 'en';
i18n.fallbackLocale = 'en';
i18n.translations.en = enLocale;

function setWindowNotification(notificationMock) {
  if (notificationMock === undefined) {
    globalThis.window = {};
    delete globalThis.Notification;
  } else {
    globalThis.window = { Notification: notificationMock };
    globalThis.Notification = notificationMock;
  }
}

function createHost(initialSettings = {}) {
  storageData.clear();
  byId.clear();

  const toastContainer = new StubElement('toastContainer', 'div');
  const modalToggle = new StubElement('settingsNotifications', 'input');
  const popoverToggle = new StubElement('popoverNotifications', 'input');
  byId.set('toastContainer', toastContainer);
  byId.set('settingsNotifications', modalToggle);
  byId.set('popoverNotifications', popoverToggle);

  const host = Object.create(SettingsMixin);
  host.settings = { ...DEFAULT_SETTINGS, ...initialSettings };
  host.webrtc = null;
  host._bindToggleSync(
    'settingsNotifications',
    'popoverNotifications',
    'enableNotifications',
    null,
    true,
  );

  return { host, modalToggle, popoverToggle, toastContainer };
}

test('DEFAULT_SETTINGS disables notifications by default and index.html toggles are unchecked', () => {
  assert.equal(DEFAULT_SETTINGS.enableNotifications, false);

  const html = readFileSync(join(ROOT_DIR, 'public/index.html'), 'utf8');
  const settingsMatch = html.match(
    /<input[^>]*id="settingsNotifications"[^>]*>/,
  );
  const popoverMatch = html.match(/<input[^>]*id="popoverNotifications"[^>]*>/);

  assert.ok(
    settingsMatch,
    'settingsNotifications input should exist in index.html',
  );
  assert.ok(
    popoverMatch,
    'popoverNotifications input should exist in index.html',
  );
  assert.equal(
    /\bchecked\b/.test(settingsMatch[0]),
    false,
    'settingsNotifications must not be checked by default',
  );
  assert.equal(
    /\bchecked\b/.test(popoverMatch[0]),
    false,
    'popoverNotifications must not be checked by default',
  );
});

test('app.js checkNotificationPermission never calls requestNotificationPermission on startup', () => {
  const appSource = readFileSync(join(ROOT_DIR, 'public/js/app.js'), 'utf8');
  const methodMatch = appSource.match(
    /checkNotificationPermission\(\)\s*\{[\s\S]*?\n {2}\}/,
  );
  assert.ok(
    methodMatch,
    'checkNotificationPermission() should exist in app.js',
  );
  assert.equal(
    methodMatch[0].includes('requestNotificationPermission'),
    false,
    'checkNotificationPermission() must not request notification permission on startup',
  );
});

test('syncNotificationPermission does not prompt on startup and preserves already-granted users', () => {
  let requestCalls = 0;
  setWindowNotification({
    permission: 'granted',
    requestPermission: async () => {
      requestCalls++;
      return 'granted';
    },
  });

  const { host } = createHost({ enableNotifications: true });
  const result = host.syncNotificationPermission();

  assert.equal(result, true);
  assert.equal(requestCalls, 0);
  assert.equal(host.settings.enableNotifications, true);
});

test('syncNotificationPermission resets stale enableNotifications: true when permission is default, denied, or unsupported', () => {
  for (const state of ['default', 'denied', 'unsupported']) {
    let requestCalls = 0;
    if (state === 'unsupported') {
      setWindowNotification(undefined);
    } else {
      setWindowNotification({
        permission: state,
        requestPermission: async () => {
          requestCalls++;
          return 'granted';
        },
      });
    }

    const { host } = createHost({ enableNotifications: true });
    const result = host.syncNotificationPermission();

    assert.equal(result, false, `state=${state} should return false`);
    assert.equal(requestCalls, 0, `state=${state} must not prompt on startup`);
    assert.equal(
      host.settings.enableNotifications,
      false,
      `state=${state} should reset setting to false`,
    );

    const saved = JSON.parse(localStorage.getItem(STORAGE_KEYS.SETTINGS));
    assert.equal(
      saved.enableNotifications,
      false,
      `state=${state} should persist false to localStorage`,
    );
  }
});

test('requestNotificationPermission reports granted, denied, blocked, and unsupported accurately', async () => {
  // Unsupported
  setWindowNotification(undefined);
  assert.equal(await ui.requestNotificationPermission(), 'unsupported');

  // Already granted (must not re-prompt)
  let calls = 0;
  setWindowNotification({
    permission: 'granted',
    requestPermission: async () => {
      calls++;
      return 'granted';
    },
  });
  assert.equal(await ui.requestNotificationPermission(), 'granted');
  assert.equal(calls, 0);

  // Already denied -> blocked (must not call requestPermission)
  setWindowNotification({
    permission: 'denied',
    requestPermission: async () => {
      calls++;
      return 'denied';
    },
  });
  assert.equal(await ui.requestNotificationPermission(), 'blocked');
  assert.equal(calls, 0);

  // Default -> user grants
  setWindowNotification({
    permission: 'default',
    requestPermission: async () => {
      calls++;
      return 'granted';
    },
  });
  assert.equal(await ui.requestNotificationPermission(), 'granted');
  assert.equal(calls, 1);

  // Default -> user denies
  setWindowNotification({
    permission: 'default',
    requestPermission: async () => {
      calls++;
      return 'denied';
    },
  });
  assert.equal(await ui.requestNotificationPermission(), 'denied');
  assert.equal(calls, 2);
});

test('toggle enables notifications when default permission is granted on click', async () => {
  let calls = 0;
  setWindowNotification({
    permission: 'default',
    requestPermission: async () => {
      calls++;
      return 'granted';
    },
  });

  const { host, modalToggle, popoverToggle, toastContainer } = createHost({
    enableNotifications: false,
  });
  modalToggle.checked = true;
  await modalToggle.dispatchAsync('change', { target: modalToggle });

  assert.equal(calls, 1);
  assert.equal(host.settings.enableNotifications, true);
  assert.equal(modalToggle.checked, true);
  assert.equal(popoverToggle.checked, true);
  assert.equal(toastContainer.children.length, 0);
});

test('toggle keeps both checkboxes unchecked and shows denied toast when prompt is denied', async () => {
  let calls = 0;
  setWindowNotification({
    permission: 'default',
    requestPermission: async () => {
      calls++;
      return 'denied';
    },
  });

  const { host, modalToggle, popoverToggle, toastContainer } = createHost({
    enableNotifications: false,
  });
  popoverToggle.checked = true;
  modalToggle.checked = true;
  await popoverToggle.dispatchAsync('change', { target: popoverToggle });

  assert.equal(calls, 1);
  assert.equal(host.settings.enableNotifications, false);
  assert.equal(popoverToggle.checked, false);
  assert.equal(modalToggle.checked, false);
  assert.equal(toastContainer.children.length, 1);
  assert.equal(toastContainer.children[0].className, 'toast warning');
  assert.ok(
    toastContainer.children[0].innerHTML.includes(
      enLocale.toast.notificationPermissionDenied,
    ),
  );
});

test('toggle keeps both checkboxes unchecked and shows blocked guidance toast when permission is already denied', async () => {
  let calls = 0;
  setWindowNotification({
    permission: 'denied',
    requestPermission: async () => {
      calls++;
      return 'denied';
    },
  });

  const { host, modalToggle, popoverToggle, toastContainer } = createHost({
    enableNotifications: false,
  });
  modalToggle.checked = true;
  popoverToggle.checked = true;
  await modalToggle.dispatchAsync('change', { target: modalToggle });

  assert.equal(calls, 0);
  assert.equal(host.settings.enableNotifications, false);
  assert.equal(modalToggle.checked, false);
  assert.equal(popoverToggle.checked, false);
  assert.equal(toastContainer.children.length, 1);
  assert.equal(toastContainer.children[0].className, 'toast warning');
  assert.ok(
    toastContainer.children[0].innerHTML.includes(
      enLocale.toast.notificationPermissionBlocked,
    ),
  );
});

test('toggle keeps both checkboxes unchecked and shows unsupported toast when Notification API is missing', async () => {
  setWindowNotification(undefined);

  const { host, modalToggle, popoverToggle, toastContainer } = createHost({
    enableNotifications: false,
  });
  modalToggle.checked = true;
  await modalToggle.dispatchAsync('change', { target: modalToggle });

  assert.equal(host.settings.enableNotifications, false);
  assert.equal(modalToggle.checked, false);
  assert.equal(popoverToggle.checked, false);
  assert.equal(toastContainer.children.length, 1);
  assert.equal(toastContainer.children[0].className, 'toast warning');
  assert.ok(
    toastContainer.children[0].innerHTML.includes(
      enLocale.toast.notificationNotSupported,
    ),
  );
});

test('toggle enables immediately when permission is already granted and disables without prompting', async () => {
  let calls = 0;
  setWindowNotification({
    permission: 'granted',
    requestPermission: async () => {
      calls++;
      return 'granted';
    },
  });

  const { host, modalToggle, popoverToggle } = createHost({
    enableNotifications: false,
  });
  modalToggle.checked = true;
  await modalToggle.dispatchAsync('change', { target: modalToggle });

  assert.equal(calls, 0);
  assert.equal(host.settings.enableNotifications, true);
  assert.equal(modalToggle.checked, true);
  assert.equal(popoverToggle.checked, true);

  // Turning off must not prompt
  popoverToggle.checked = false;
  await popoverToggle.dispatchAsync('change', { target: popoverToggle });

  assert.equal(calls, 0);
  assert.equal(host.settings.enableNotifications, false);
  assert.equal(modalToggle.checked, false);
  assert.equal(popoverToggle.checked, false);
});

test('all locale files are valid JSON and include notification warning toast strings', () => {
  const localesDir = join(ROOT_DIR, 'public/locales');
  const files = readdirSync(localesDir).filter((f) => f.endsWith('.json'));
  assert.ok(files.length >= 9, 'expected at least 9 locale files');

  for (const file of files) {
    const data = JSON.parse(readFileSync(join(localesDir, file), 'utf8'));
    assert.ok(
      data.toast?.notificationPermissionDenied,
      `${file}: missing toast.notificationPermissionDenied`,
    );
    assert.ok(
      data.toast?.notificationPermissionBlocked,
      `${file}: missing toast.notificationPermissionBlocked`,
    );
    assert.ok(
      data.toast?.notificationNotSupported,
      `${file}: missing toast.notificationNotSupported`,
    );
  }
});
