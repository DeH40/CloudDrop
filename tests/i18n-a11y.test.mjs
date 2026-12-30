import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const SUPPORTED_LOCALES = ['en', 'zh', 'zh-HK', 'ja', 'ko', 'es', 'fr', 'de', 'ar'];

test('all 9 locale files define localized form label and ARIA keys', () => {
  for (const locale of SUPPORTED_LOCALES) {
    const filePath = path.join(rootDir, 'public', 'locales', `${locale}.json`);
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));

    assert.equal(typeof data.emptyState?.quickJoinDigit, 'string', `${locale}: missing emptyState.quickJoinDigit`);
    assert.ok(data.emptyState.quickJoinDigit.includes('{{index}}'), `${locale}: quickJoinDigit must include {{index}}`);
    assert.ok(data.emptyState.quickJoinDigit.includes('{{total}}'), `${locale}: quickJoinDigit must include {{total}}`);

    assert.equal(typeof data.chat?.messageLabel, 'string', `${locale}: missing chat.messageLabel`);
    assert.ok(data.chat.messageLabel.trim().length > 0, `${locale}: chat.messageLabel must be non-empty`);

    assert.equal(typeof data.settings?.relayFallback?.timeoutSliderLabel, 'string', `${locale}: missing timeoutSliderLabel`);
    assert.ok(data.settings.relayFallback.timeoutSliderLabel.trim().length > 0, `${locale}: timeoutSliderLabel must be non-empty`);

    assert.equal(typeof data.settings?.relayFallback?.timeoutInputLabel, 'string', `${locale}: missing timeoutInputLabel`);
    assert.ok(data.settings.relayFallback.timeoutInputLabel.trim().length > 0, `${locale}: timeoutInputLabel must be non-empty`);
    assert.notEqual(
      data.settings.relayFallback.timeoutSliderLabel,
      data.settings.relayFallback.timeoutInputLabel,
      `${locale}: slider and input labels must be distinct`
    );
  }
});

test('I18n.translatePage() translates data-i18n-aria-label with and without interpolation params', async () => {
  const { I18n } = await import('../public/js/i18n.js');

  const createMockElement = (attrs) => {
    const map = new Map(Object.entries(attrs));
    return {
      textContent: '',
      placeholder: '',
      title: '',
      innerHTML: '',
      getAttribute(name) {
        return map.has(name) ? map.get(name) : null;
      },
      setAttribute(name, value) {
        map.set(name, String(value));
      }
    };
  };

  const digitEl = createMockElement({
    'data-i18n-aria-label': 'emptyState.quickJoinDigit',
    'data-i18n-aria-label-params': '{"index":3,"total":6}'
  });
  const sliderEl = createMockElement({
    'data-i18n-aria-label': 'settings.relayFallback.timeoutSliderLabel'
  });

  const prevDocument = globalThis.document;
  const prevWindow = globalThis.window;

  globalThis.window = { location: { origin: 'https://example.com', pathname: '/' } };
  globalThis.document = {
    title: '',
    documentElement: { lang: '', dir: '' },
    head: { appendChild() {} },
    createElement() {
      return createMockElement({});
    },
    querySelector() {
      return null;
    },
    querySelectorAll(selector) {
      if (selector === '[data-i18n-aria-label]') {
        return [digitEl, sliderEl];
      }
      return [];
    }
  };

  try {
    const i18n = new I18n();
    i18n.translations.en = JSON.parse(fs.readFileSync(path.join(rootDir, 'public/locales/en.json'), 'utf8'));
    i18n.translations.ja = JSON.parse(fs.readFileSync(path.join(rootDir, 'public/locales/ja.json'), 'utf8'));

    i18n.locale = 'en';
    i18n.translatePage();
    assert.equal(digitEl.getAttribute('aria-label'), 'Room code digit 3 of 6');
    assert.equal(sliderEl.getAttribute('aria-label'), 'Fallback timeout slider (seconds)');

    i18n.locale = 'ja';
    i18n.translatePage();
    assert.equal(digitEl.getAttribute('aria-label'), 'ルームコード 3 文字目（全 6 文字）');
    assert.equal(sliderEl.getAttribute('aria-label'), 'フォールバックタイムアウトスライダー（秒）');
  } finally {
    globalThis.document = prevDocument;
    globalThis.window = prevWindow;
  }
});

test('public/index.html uses semantic labels, fieldset/legend, and localized ARIA references', () => {
  const html = fs.readFileSync(path.join(rootDir, 'public', 'index.html'), 'utf8');

  // No hardcoded English Theme radiogroup aria-label
  assert.ok(!html.includes('aria-label="Theme"'), 'Theme radiogroups must not hardcode aria-label="Theme"');
  assert.ok(html.includes('aria-labelledby="settingsThemeLabel"'));
  assert.ok(html.includes('aria-labelledby="popoverThemeLabel"'));

  // Quick join uses fieldset + legend
  assert.ok(html.includes('<fieldset class="quick-join-section">'));
  assert.ok(html.includes('<legend class="quick-join-label" data-i18n="emptyState.quickJoinLabel">'));

  // Toggle switches use span wrappers, not empty labels
  assert.ok(!html.includes('<label class="toggle-switch">'), 'toggle-switch must use <span> instead of empty <label>');
  const spanToggleMatches = html.match(/<span class="toggle-switch">/g) || [];
  assert.equal(spanToggleMatches.length, 6, 'Expected 6 span.toggle-switch wrappers');

  // Explicit for attributes on modal, chat, and settings labels
  for (const id of [
    'textInput',
    'nameInput',
    'roomInput',
    'joinRoomPassword',
    'secureRoomCode',
    'secureRoomPassword',
    'chatInput',
    'settingsRelayFallback',
    'settingsPrewarm',
    'settingsNotifications',
    'popoverRelayFallback',
    'popoverPrewarm',
    'popoverNotifications'
  ]) {
    assert.ok(html.includes(`for="${id}"`), `Missing <label for="${id}">`);
  }
});
