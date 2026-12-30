/**
 * CloudDrop - i18n parity, static reference coverage, and runtime regression tests
 *
 * Uses Node's built-in node:test runner with zero external dependencies.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = join(__dirname, '..');
const LOCALES_DIR = join(ROOT_DIR, 'public', 'locales');
const JS_DIR = join(ROOT_DIR, 'public', 'js');
const INDEX_HTML_PATH = join(ROOT_DIR, 'public', 'index.html');

const EXPECTED_LOCALES = ['ar', 'de', 'en', 'es', 'fr', 'ja', 'ko', 'zh', 'zh-HK'];
const SPACE_DELIMITED_LOCALES = ['en', 'es', 'fr', 'de', 'ar', 'ko'];
const NO_SPACE_LOCALES = ['zh', 'zh-HK', 'ja'];
const PLURAL_FORMS = new Set(['zero', 'one', 'two', 'few', 'many', 'other']);

// ---- Load all locale files ----
function loadAllLocales() {
  const files = readdirSync(LOCALES_DIR)
    .filter((f) => f.endsWith('.json'))
    .sort();
  const locales = {};
  for (const file of files) {
    const code = file.replace(/\.json$/, '');
    locales[code] = JSON.parse(readFileSync(join(LOCALES_DIR, file), 'utf8'));
  }
  return locales;
}

function isPluralObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length > 0 && keys.includes('other') && keys.every((k) => PLURAL_FORMS.has(k));
}

/**
 * Flatten a locale JSON tree into a Map of key -> kind ('string' | 'array' | 'plural')
 * Plural objects (e.g. transfer.fileCount) are treated as a single leaf key so
 * locale-specific plural subkeys (e.g. Arabic zero/one/two/few/many/other vs CJK other)
 * compare cleanly across all locales.
 */
function flattenSchema(obj, prefix = '', result = new Map()) {
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (Array.isArray(v)) {
      result.set(key, 'array');
    } else if (isPluralObject(v)) {
      result.set(key, 'plural');
    } else if (v && typeof v === 'object') {
      flattenSchema(v, key, result);
    } else {
      result.set(key, typeof v);
    }
  }
  return result;
}

function getNestedValue(obj, path) {
  if (!obj) return undefined;
  let current = obj;
  for (const key of path.split('.')) {
    if (current == null || !Object.hasOwn(current, key)) return undefined;
    current = current[key];
  }
  return current;
}

// ============================================================================
// 1. CI Parity & Static Reference Coverage Tests
// ============================================================================

test('all nine supported locale JSON files exist and parse cleanly', () => {
  const locales = loadAllLocales();
  assert.deepEqual(Object.keys(locales).sort(), [...EXPECTED_LOCALES].sort());
});

test('all nine locale files maintain structural key parity (accounting for plural subkeys)', () => {
  const locales = loadAllLocales();
  const referenceSchema = flattenSchema(locales.en);

  for (const [locale, data] of Object.entries(locales)) {
    const schema = flattenSchema(data);

    const missing = [...referenceSchema.keys()].filter((k) => !schema.has(k));
    const extra = [...schema.keys()].filter((k) => !referenceSchema.has(k));

    assert.deepEqual(missing, [], `${locale}.json is missing keys: ${missing.join(', ')}`);
    assert.deepEqual(extra, [], `${locale}.json has extra keys: ${extra.join(', ')}`);

    for (const [key, expectedKind] of referenceSchema.entries()) {
      const actualKind = schema.get(key);
      assert.equal(actualKind, expectedKind, `${locale}.json key "${key}" type mismatch`);

      const val = getNestedValue(data, key);
      if (expectedKind === 'string') {
        assert.ok(val.trim().length > 0, `${locale}.json key "${key}" must be non-empty string`);
      } else if (expectedKind === 'array') {
        assert.ok(val.length > 0, `${locale}.json key "${key}" must be non-empty array`);
        for (const item of val) {
          assert.equal(typeof item, 'string', `${locale}.json key "${key}" items must be strings`);
          assert.ok(item.trim().length > 0, `${locale}.json key "${key}" items must be non-empty`);
        }
      } else if (expectedKind === 'plural') {
        assert.equal(typeof val.other, 'string', `${locale}.json plural key "${key}" must have string "other"`);
        assert.ok(val.other.trim().length > 0, `${locale}.json plural key "${key}.other" must be non-empty`);
        for (const [form, text] of Object.entries(val)) {
          assert.ok(PLURAL_FORMS.has(form), `${locale}.json plural key "${key}" has invalid form "${form}"`);
          assert.equal(typeof text, 'string', `${locale}.json plural key "${key}.${form}" must be string`);
        }
      }
    }
  }
});

test('every static i18n.t() and data-i18n* reference exists in every locale', () => {
  const locales = loadAllLocales();
  const staticRefs = new Set();

  // Scan public/js/*.js for static i18n.t('...') calls
  const jsFiles = readdirSync(JS_DIR).filter((f) => f.endsWith('.js'));
  for (const file of jsFiles) {
    const content = readFileSync(join(JS_DIR, file), 'utf8');
    for (const match of content.matchAll(/\bi18n\.t\(\s*([`'"])([^`'"]+)\1/g)) {
      const key = match[2];
      if (!key.includes('${')) {
        staticRefs.add(key);
      }
    }
  }

  // Scan public/index.html for data-i18n* attributes
  const html = readFileSync(INDEX_HTML_PATH, 'utf8');
  for (const match of html.matchAll(/data-i18n(?:-[a-z]+)?="([^"]+)"/g)) {
    staticRefs.add(match[1]);
  }

  // Dynamic key families used in app.js and ui.js
  for (const status of ['connected', 'disconnected', 'connecting']) {
    staticRefs.add(`common.${status}`);
    staticRefs.add(`header.connectionStatus.${status}`);
  }
  for (const type of ['desktop', 'mobile', 'tablet', 'unknown']) {
    staticRefs.add(`deviceTypes.${type}`);
  }

  assert.ok(staticRefs.size > 200, `expected >200 static i18n references, found ${staticRefs.size}`);

  for (const [locale, data] of Object.entries(locales)) {
    const missing = [...staticRefs].filter((key) => getNestedValue(data, key) === undefined);
    assert.deepEqual(missing, [], `${locale}.json is missing referenced keys: ${missing.join(', ')}`);
  }
});

// ============================================================================
// 2. Runtime Behavior Regression Tests
// ============================================================================

class MockElement {
  constructor(tag = 'div', id = '') {
    this.tagName = tag.toUpperCase();
    this.id = id;
    this.attrs = new Map();
    this._classes = new Set();
    this.children = [];
    this.dataset = {};
    this.style = {};
    this._textContent = '';
    this._innerHTML = null;
    this.title = '';
    this.placeholder = '';
    this.alt = '';
    this._listeners = new Map();
    this.classList = {
      add: (...cls) => cls.forEach((c) => this._classes.add(c)),
      remove: (...cls) => cls.forEach((c) => this._classes.delete(c)),
      contains: (c) => this._classes.has(c),
      toggle: (c, on) => (on ? this._classes.add(c) : this._classes.delete(c)),
    };
  }
  get textContent() {
    return this._textContent;
  }
  set textContent(val) {
    this._textContent = val == null ? '' : String(val);
    this._innerHTML = null;
  }
  get innerHTML() {
    if (this._innerHTML !== null) return this._innerHTML;
    return this._textContent
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;');
  }
  set innerHTML(val) {
    this._innerHTML = val == null ? '' : String(val);
  }
  setAttribute(name, value) {
    this.attrs.set(name, String(value));
    if (name === 'alt') this.alt = String(value);
    if (name === 'title') this.title = String(value);
  }
  getAttribute(name) {
    return this.attrs.has(name) ? this.attrs.get(name) : null;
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
  removeEventListener(type, fn) {
    const list = this._listeners.get(type);
    if (list) this._listeners.set(type, list.filter((f) => f !== fn));
  }
  click() {
    for (const fn of this._listeners.get('click') || []) fn({});
  }
  querySelector() {
    return null;
  }
}

const byId = new Map();
const previewImage = new MockElement('img', 'previewImage');
previewImage.setAttribute('data-i18n-alt', 'chat.imagePreview');
const fullscreenImage = new MockElement('img', 'fullscreenImage');
fullscreenImage.setAttribute('data-i18n-alt', 'chat.imageFullscreen');
const roomLockIcon = new MockElement('span', 'roomLockIcon');
const toastContainer = new MockElement('div', 'toastContainer');

for (const el of [
  previewImage,
  fullscreenImage,
  roomLockIcon,
  toastContainer,
  new MockElement('div', 'confirmDialog'),
  new MockElement('div', 'confirmIcon'),
  new MockElement('h3', 'confirmTitle'),
  new MockElement('p', 'confirmMessage'),
  new MockElement('button', 'confirmOk'),
  new MockElement('button', 'confirmCancel'),
]) {
  byId.set(el.id, el);
}

globalThis.window = {
  location: { origin: 'http://localhost:8787', pathname: '/', search: '?lang=en' },
  history: { replaceState: () => {} },
  dispatchEvent: () => {},
  addEventListener: () => {},
};
globalThis.localStorage = {
  _store: new Map(),
  getItem(k) { return this._store.has(k) ? this._store.get(k) : null; },
  setItem(k, v) { this._store.set(k, String(v)); },
  removeItem(k) { this._store.delete(k); },
};
globalThis.document = {
  title: '',
  documentElement: { lang: '', dir: '' },
  head: { appendChild: () => {} },
  body: { style: {} },
  createElement: (tag) => new MockElement(tag),
  getElementById: (id) => byId.get(id) || null,
  querySelector: () => null,
  querySelectorAll: (selector) => {
    if (selector === '[data-i18n-alt]') return [previewImage, fullscreenImage];
    return [];
  },
  addEventListener: () => {},
};

const { I18n, i18n } = await import('../public/js/i18n.js');
const ui = await import('../public/js/ui.js');
const { SettingsMixin } = await import('../public/js/settings.js');

const allLocalesData = loadAllLocales();

test('I18n.init() loads fallbackLocale alongside active locale and translatePage() updates data-i18n-alt', async () => {
  const instance = new I18n();
  const fetchedUrls = [];
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async (url) => {
    fetchedUrls.push(url);
    const match = String(url).match(/\/locales\/([^/]+)\.json$/);
    const code = match?.[1];
    const data = structuredClone(allLocalesData[code]);
    // Remove a key from en to prove fallback lookup resolves from zh
    if (code === 'en') {
      delete data.common.github;
    }
    return { ok: true, json: async () => data };
  };

  try {
    await instance.init({ defaultLocale: 'zh', fallbackLocale: 'zh' });

    assert.equal(instance.locale, 'en');
    assert.ok(fetchedUrls.includes('/locales/en.json'), 'should fetch active locale');
    assert.ok(fetchedUrls.includes('/locales/zh.json'), 'should fetch fallback locale');
    assert.ok(instance.translations.zh, 'fallbackLocale translations should be loaded');

    // Missing key in en should fall back to zh instead of returning raw key
    assert.equal(instance.t('common.github'), allLocalesData.zh.common.github);

    // data-i18n-alt elements should receive localized alt attributes
    assert.equal(previewImage.alt, allLocalesData.en.chat.imagePreview);
    assert.equal(fullscreenImage.alt, allLocalesData.en.chat.imageFullscreen);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('generateDisplayName() inserts spaces for space-delimited locales and omits spaces for CJK locales', () => {
  for (const locale of EXPECTED_LOCALES) {
    i18n.translations[locale] = allLocalesData[locale];
    i18n.locale = locale;

    const name = ui.generateDisplayName();
    if (SPACE_DELIMITED_LOCALES.includes(locale)) {
      assert.ok(name.includes(' '), `expected space in generated name "${name}" for locale "${locale}"`);
    } else if (NO_SPACE_LOCALES.includes(locale)) {
      assert.equal(name.includes(' '), false, `expected no space in generated name "${name}" for locale "${locale}"`);
    }
  }
});

test('getDetailedDeviceInfo() localizes unknown browser/OS and template while keeping brand names untranslated', () => {
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  const setUserAgent = (ua) => {
    Object.defineProperty(globalThis, 'navigator', {
      value: { userAgent: ua },
      configurable: true,
    });
  };

  try {
    i18n.translations.en = allLocalesData.en;
    i18n.translations.fr = allLocalesData.fr;

    // Unknown UA in English
    setUserAgent('CustomAgent/1.0');
    i18n.locale = 'en';
    assert.equal(ui.getDetailedDeviceInfo(), 'Unknown browser on Unknown OS');

    // Known UA in French (brand names stay Chrome / Windows, template localized)
    setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0');
    i18n.locale = 'fr';
    assert.equal(ui.getDetailedDeviceInfo(), 'Chrome sur Windows');

    // Unknown UA in French
    setUserAgent('CustomAgent/1.0');
    assert.equal(ui.getDetailedDeviceInfo(), 'Navigateur inconnu sur Système inconnu');
  } finally {
    if (originalNavigator) {
      Object.defineProperty(globalThis, 'navigator', originalNavigator);
    }
  }
});

test('showConfirmDialog() defaults and updateRoomSecurityBadge() use active locale strings', async () => {
  i18n.translations.en = allLocalesData.en;
  i18n.locale = 'en';

  const confirmPromise = ui.showConfirmDialog();
  assert.equal(byId.get('confirmTitle').textContent, allLocalesData.en.common.confirmAction);
  assert.equal(byId.get('confirmMessage').innerHTML, allLocalesData.en.common.confirmMessage);
  assert.equal(byId.get('confirmOk').textContent, allLocalesData.en.common.ok);
  assert.equal(byId.get('confirmCancel').textContent, allLocalesData.en.common.cancel);
  byId.get('confirmCancel').click();
  assert.equal(await confirmPromise, false);

  ui.updateRoomSecurityBadge(true);
  assert.equal(roomLockIcon.title, allLocalesData.en.room.secureRoomActive);
  ui.updateRoomSecurityBadge(false);
  assert.equal(roomLockIcon.title, allLocalesData.en.room.clickToCreateSecure);
});

test('SettingsMixin.trustDevice() shows localized settings.trustRequiresDeviceKey in all nine locales', async () => {
  for (const locale of EXPECTED_LOCALES) {
    i18n.translations[locale] = allLocalesData[locale];
    i18n.locale = locale;
    toastContainer.children = [];

    const fakeApp = {
      getDeviceFingerprint: async () => null,
      trustedDevices: new Map(),
    };

    await SettingsMixin.trustDevice.call(fakeApp, { id: 'p1', name: 'Peer' });

    assert.equal(toastContainer.children.length, 1, `expected toast for locale ${locale}`);
    const toastHtml = toastContainer.children[0].innerHTML;
    assert.ok(
      toastHtml.includes(allLocalesData[locale].settings.trustRequiresDeviceKey),
      `expected localized trustRequiresDeviceKey toast for ${locale}, got: ${toastHtml}`
    );
    assert.equal(
      toastHtml.includes('settings.trustRequiresDeviceKey'),
      false,
      `raw key must not appear in toast for ${locale}`
    );
  }
});
