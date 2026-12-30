/**
 * CloudDrop - Accessibility & i18n ARIA regression tests
 *
 * Covers:
 * - Locale key parity across all 9 locale JSON files (including aria.* keys)
 * - I18n.translatePage() hydrating data-i18n-aria-label and data-i18n-alt
 * - generateQRCode() setting role="img" and aria-label on canvases
 * - Static HTML/CSS/JS invariants: decorative SVGs aria-hidden="true",
 *   QR canvases role="img", .sr-only utility, no display:none on nav/lang labels
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const LOCALES_DIR = path.join(ROOT, 'public/locales');
const EXPECTED_LOCALES = ['ar', 'de', 'en', 'es', 'fr', 'ja', 'ko', 'zh-HK', 'zh'];

function flattenKeys(obj, prefix = '') {
  const keys = [];
  for (const [k, v] of Object.entries(obj)) {
    const fullKey = prefix ? `${prefix}.${k}` : k;
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...flattenKeys(v, fullKey));
    } else {
      keys.push(fullKey);
    }
  }
  return keys.sort();
}

function getNested(obj, keyPath) {
  return keyPath.split('.').reduce((acc, part) => (acc && acc[part] !== undefined ? acc[part] : undefined), obj);
}

test('all 9 locale files exist and have complete key parity for aria.* and referenced keys', () => {
  const files = readdirSync(LOCALES_DIR).filter((f) => f.endsWith('.json')).sort();
  assert.deepEqual(
    files,
    EXPECTED_LOCALES.map((l) => `${l}.json`).sort(),
    'expected exactly the 9 supported locale JSON files'
  );

  const locales = {};
  for (const code of EXPECTED_LOCALES) {
    locales[code] = JSON.parse(readFileSync(path.join(LOCALES_DIR, `${code}.json`), 'utf8'));
  }

  const requiredAriaKeys = [
    'aria.switchLanguage',
    'aria.showPassword',
    'aria.hidePassword',
    'aria.sendMessage',
    'aria.sendMessageToPeer',
    'aria.untrustDevice',
    'aria.verifyQrCode',
    'aria.shareRoomQrCode',
    'aria.shareRoomQrCodeGeneric',
  ];

  const html = readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
  const htmlAriaKeys = [...html.matchAll(/data-i18n-aria-label="([^"]+)"/g)].map((m) => m[1]);
  const htmlAltKeys = [...html.matchAll(/data-i18n-alt="([^"]+)"/g)].map((m) => m[1]);
  const allRequiredKeys = [...new Set([...requiredAriaKeys, ...htmlAriaKeys, ...htmlAltKeys])];

  for (const code of EXPECTED_LOCALES) {
    for (const key of allRequiredKeys) {
      const value = getNested(locales[code], key);
      assert.equal(typeof value, 'string', `${code}.json missing string key "${key}"`);
      assert.ok(value.trim().length > 0, `${code}.json has empty value for "${key}"`);
    }
    assert.ok(
      locales[code].aria.sendMessageToPeer.includes('{{name}}'),
      `${code}.json aria.sendMessageToPeer must include {{name}}`
    );
    assert.ok(
      locales[code].aria.untrustDevice.includes('{{name}}'),
      `${code}.json aria.untrustDevice must include {{name}}`
    );
    assert.ok(
      locales[code].aria.shareRoomQrCode.includes('{{room}}'),
      `${code}.json aria.shareRoomQrCode must include {{room}}`
    );
  }

  // Verify aria key sets match en.json across all 9 locales
  const enAriaKeys = flattenKeys(locales.en.aria, 'aria');
  for (const code of EXPECTED_LOCALES) {
    assert.deepEqual(
      flattenKeys(locales[code].aria, 'aria'),
      enAriaKeys,
      `${code}.json aria keys must match en.json`
    );
  }
});

test('I18n.translatePage() hydrates data-i18n-aria-label and data-i18n-alt on load and locale switch', async () => {
  class AttrEl {
    constructor(attrs = {}) {
      this.attrs = { ...attrs };
      this.textContent = '';
      this.placeholder = '';
      this.title = '';
      this.innerHTML = '';
    }
    getAttribute(name) {
      return this.attrs[name] ?? null;
    }
    setAttribute(name, value) {
      this.attrs[name] = String(value);
    }
  }

  const ariaBtn = new AttrEl({ 'data-i18n-aria-label': 'aria.switchLanguage' });
  const altImg = new AttrEl({ 'data-i18n-alt': 'chat.imagePreview' });

  const prevDocument = globalThis.document;
  const prevWindow = globalThis.window;
  globalThis.window = { location: { origin: 'https://clouddrop.app', pathname: '/' } };
  globalThis.document = {
    documentElement: { lang: '', dir: '' },
    head: { appendChild() {} },
    title: '',
    createElement: () => new AttrEl(),
    querySelector: () => null,
    querySelectorAll: (selector) => {
      if (selector === '[data-i18n-aria-label]') return [ariaBtn];
      if (selector === '[data-i18n-alt]') return [altImg];
      return [];
    },
  };

  try {
    const { I18n } = await import('../public/js/i18n.js');
    const instance = new I18n();
    instance.translations.en = JSON.parse(readFileSync(path.join(LOCALES_DIR, 'en.json'), 'utf8'));
    instance.translations.ja = JSON.parse(readFileSync(path.join(LOCALES_DIR, 'ja.json'), 'utf8'));

    instance.locale = 'en';
    instance.translatePage();
    assert.equal(ariaBtn.getAttribute('aria-label'), 'Switch language');
    assert.equal(altImg.getAttribute('alt'), 'Preview');

    instance.locale = 'ja';
    instance.translatePage();
    assert.equal(ariaBtn.getAttribute('aria-label'), '言語を切り替え');
    assert.equal(altImg.getAttribute('alt'), instance.translations.ja.chat.imagePreview);
  } finally {
    globalThis.document = prevDocument;
    globalThis.window = prevWindow;
  }
});

test('generateQRCode() sets role="img" and localized aria-label on canvas', async () => {
  const prevQrcode = globalThis.qrcode;
  globalThis.qrcode = () => ({
    addData() {},
    make() {},
    getModuleCount: () => 2,
    isDark: () => false,
  });

  try {
    const { generateQRCode } = await import('../public/js/ui.js');
    const attrs = {};
    const canvas = {
      width: 0,
      height: 0,
      getContext: () => ({ fillStyle: '', fillRect() {} }),
      setAttribute: (k, v) => { attrs[k] = v; },
      getAttribute: (k) => attrs[k] ?? null,
    };

    generateQRCode(canvas, 'https://example.com/?room=ABC123', {
      size: 160,
      ariaLabel: 'QR code to join room ABC123',
    });

    assert.equal(canvas.getAttribute('role'), 'img');
    assert.equal(canvas.getAttribute('aria-label'), 'QR code to join room ABC123');
  } finally {
    globalThis.qrcode = prevQrcode;
  }
});

test('static HTML audit: all inline SVGs have aria-hidden="true" and key controls/canvases have ARIA attributes', () => {
  const html = readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');

  const svgTags = html.match(/<svg\b[^>]*>/g) || [];
  assert.ok(svgTags.length > 50, 'expected inline SVGs in public/index.html');
  for (const tag of svgTags) {
    assert.match(tag, /\baria-hidden="true"/, `SVG missing aria-hidden="true": ${tag}`);
  }

  for (const canvasId of ['verifyQr', 'shareQRCode', 'mobileShareQRCode']) {
    const match = html.match(new RegExp(`<canvas[^>]*id="${canvasId}"[^>]*>`));
    assert.ok(match, `expected canvas #${canvasId}`);
    assert.match(match[0], /\brole="img"/, `#${canvasId} missing role="img"`);
    assert.match(match[0], /\bdata-i18n-aria-label="/, `#${canvasId} missing data-i18n-aria-label`);
    assert.match(match[0], /\baria-label="/, `#${canvasId} missing fallback aria-label`);
  }

  const langBtnMatch = html.match(/<button[^>]*id="languageBtn"[^>]*>/);
  assert.ok(langBtnMatch, 'expected #languageBtn');
  assert.match(langBtnMatch[0], /\baria-haspopup="true"/);
  assert.match(langBtnMatch[0], /\baria-expanded="false"/);
  assert.match(langBtnMatch[0], /\bdata-i18n-aria-label="aria\.switchLanguage"/);

  for (const toggleId of ['joinPasswordToggle', 'createPasswordToggle']) {
    const toggleMatch = html.match(new RegExp(`<button[^>]*id="${toggleId}"[^>]*>`));
    assert.ok(toggleMatch, `expected #${toggleId}`);
    assert.match(toggleMatch[0], /\baria-pressed="false"/);
    assert.match(toggleMatch[0], /\bdata-i18n-aria-label="aria\.showPassword"/);
  }
});

test('dynamic JS SVGs carry aria-hidden="true" and style.css uses .sr-only instead of display:none for button labels', () => {
  for (const relPath of ['public/js/ui.js', 'public/js/chat.js', 'public/js/settings.js']) {
    const src = readFileSync(path.join(ROOT, relPath), 'utf8');
    const svgTags = src.match(/<svg\b[^>]*>/g) || [];
    assert.ok(svgTags.length > 0, `expected SVGs in ${relPath}`);
    for (const tag of svgTags) {
      assert.match(tag, /\baria-hidden="true"/, `${relPath} SVG missing aria-hidden="true": ${tag}`);
    }
  }

  const css = readFileSync(path.join(ROOT, 'public/style.css'), 'utf8');
  assert.match(css, /\.sr-only\s*\{[^}]*clip-path:\s*inset\(50%\)/s, 'style.css must define .sr-only with clip-path: inset(50%)');
  assert.doesNotMatch(
    css,
    /\.language-btn\s+\.language-code\s*\{[^}]*display:\s*none/s,
    '.language-btn .language-code must not use display: none'
  );
  assert.doesNotMatch(
    css,
    /\.mobile-nav-btn\.primary\s+\.mobile-nav-label\s*\{[^}]*display:\s*none/s,
    '.mobile-nav-btn.primary .mobile-nav-label must not use display: none'
  );
  assert.doesNotMatch(
    css,
    /orientation:\s*landscape[\s\S]*?\.mobile-nav-label\s*\{[^}]*display:\s*none/s,
    'landscape .mobile-nav-label must not use display: none'
  );
});
