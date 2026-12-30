/**
 * CloudDrop - Accessibility, Document Outline, Landmarks & i18n Attribute Tests
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { I18n } from '../public/js/i18n.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(rootDir, 'public/index.html'), 'utf8');
const css = fs.readFileSync(path.join(rootDir, 'public/style.css'), 'utf8');

const LOCALES = ['zh', 'zh-HK', 'en', 'ja', 'ko', 'es', 'fr', 'de', 'ar'];

test('all 9 locale files contain required accessibility and image alt keys', () => {
  for (const locale of LOCALES) {
    const filePath = path.join(rootDir, 'public/locales', `${locale}.json`);
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    assert.ok(
      data.accessibility?.skipToMain,
      `${locale}: missing accessibility.skipToMain`,
    );
    assert.ok(
      data.accessibility?.mainHeading,
      `${locale}: missing accessibility.mainHeading`,
    );
    assert.ok(
      data.accessibility?.peersHeading,
      `${locale}: missing accessibility.peersHeading`,
    );
    assert.ok(
      data.navigation?.mobileNavLabel,
      `${locale}: missing navigation.mobileNavLabel`,
    );
    assert.ok(data.chat?.imagePreview, `${locale}: missing chat.imagePreview`);
    assert.ok(
      data.chat?.imageFullscreen,
      `${locale}: missing chat.imageFullscreen`,
    );
  }
});

test('public/index.html has skip link as first child of body targeting #main-content', () => {
  assert.match(
    html,
    /<body>\s*<a\s+class="skip-link"\s+href="#main-content"\s+data-i18n="accessibility\.skipToMain">/,
  );
  assert.match(
    html,
    /<main\s+class="main"\s+id="main-content"\s+tabindex="-1">/,
  );
});

test('public/index.html has exactly one h1 inside main, persistent peers h2, securitySection inside main, and no h4 skips', () => {
  const h1Matches = html.match(/<h1\b/g) || [];
  assert.equal(h1Matches.length, 1, 'Document should have exactly one h1');

  const h4Matches = html.match(/<h4\b/g) || [];
  assert.equal(h4Matches.length, 0, 'Document should not skip to h4 headings');

  const mainMatch = html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/);
  assert.ok(mainMatch, 'main element should exist');
  const mainContent = mainMatch[1];

  assert.match(
    mainContent,
    /<h1\s+class="sr-only"\s+data-i18n="accessibility\.mainHeading">/,
  );
  assert.match(
    mainContent,
    /<h2\s+class="sr-only"\s+id="peersHeading"\s+data-i18n="accessibility\.peersHeading">/,
  );
  assert.match(
    mainContent,
    /<section\s+class="security-section"\s+id="securitySection"\s+aria-labelledby="securityTitle">/,
  );
  assert.match(
    mainContent,
    /<h2\s+class="security-title"\s+id="securityTitle"/,
  );

  // Verify heading order has no skipped levels (h1 -> h2 -> h3 only)
  const headingLevels = [...html.matchAll(/<h([1-6])\b/g)].map((m) =>
    Number(m[1]),
  );
  assert.equal(headingLevels[0], 1, 'First heading in document must be h1');
  for (let i = 1; i < headingLevels.length; i++) {
    assert.ok(
      headingLevels[i] <= headingLevels[i - 1] + 1,
      `Heading level skipped from h${headingLevels[i - 1]} to h${headingLevels[i]} at index ${i}`,
    );
  }
});

test('public/index.html has native BCP 47 lang attributes on all 9 language menu items and dir="rtl" on Arabic', () => {
  const expectedLangs = [
    ['zh', 'zh-CN'],
    ['zh-HK', 'zh-HK'],
    ['en', 'en'],
    ['ja', 'ja'],
    ['ko', 'ko'],
    ['es', 'es'],
    ['fr', 'fr'],
    ['de', 'de'],
    ['ar', 'ar'],
  ];

  for (const [dataLang, bcp47] of expectedLangs) {
    const pattern = new RegExp(
      `<button[^>]*data-lang="${dataLang}"[^>]*lang="${bcp47}"[^>]*>`,
    );
    assert.match(
      html,
      pattern,
      `Missing lang="${bcp47}" on data-lang="${dataLang}"`,
    );
  }

  assert.match(
    html,
    /<button[^>]*data-lang="ar"[^>]*lang="ar"[^>]*dir="rtl"[^>]*>/,
    'Arabic language button must have dir="rtl"',
  );
});

test('public/index.html labels mobileBottomBar with data-i18n-aria-label', () => {
  assert.match(
    html,
    /<nav\s+class="mobile-bottom-bar"\s+id="mobileBottomBar"\s+data-i18n-aria-label="navigation\.mobileNavLabel"/,
  );
});

test('public/style.css defines .sr-only and RTL-compatible .skip-link with logical inset properties', () => {
  assert.match(css, /\.sr-only\s*\{/);
  assert.match(css, /\.skip-link\s*\{[\s\S]*?inset-inline-start:/);
  assert.match(css, /\.skip-link\s*\{[\s\S]*?inset-block-start:/);
});

test('I18n.translatePage() hydrates [data-i18n-alt] and [data-i18n-aria-label]', () => {
  const createEl = (attrs) => {
    const map = new Map(Object.entries(attrs));
    return {
      textContent: '',
      placeholder: '',
      title: '',
      innerHTML: '',
      getAttribute: (k) => map.get(k) ?? null,
      setAttribute: (k, v) => map.set(k, v),
    };
  };

  const previewImg = createEl({
    'data-i18n-alt': 'chat.imagePreview',
    alt: '预览',
  });
  const fullscreenImg = createEl({
    'data-i18n-alt': 'chat.imageFullscreen',
    alt: '全屏预览',
  });
  const mobileNav = createEl({
    'data-i18n-aria-label': 'navigation.mobileNavLabel',
    'aria-label': '主导航',
  });

  const prevDocument = globalThis.document;
  const prevWindow = globalThis.window;
  globalThis.window = {
    location: {
      href: 'http://localhost/',
      origin: 'http://localhost',
      pathname: '/',
    },
  };
  globalThis.document = {
    documentElement: { lang: '', dir: '' },
    head: { appendChild: () => {} },
    title: '',
    createElement: () => ({
      setAttribute: () => {},
      content: '',
      rel: '',
      href: '',
    }),
    querySelector: () => null,
    querySelectorAll: (selector) => {
      if (selector === '[data-i18n-alt]') return [previewImg, fullscreenImg];
      if (selector === '[data-i18n-aria-label]') return [mobileNav];
      return [];
    },
  };

  try {
    const instance = new I18n();
    const enData = JSON.parse(
      fs.readFileSync(path.join(rootDir, 'public/locales/en.json'), 'utf8'),
    );
    const arData = JSON.parse(
      fs.readFileSync(path.join(rootDir, 'public/locales/ar.json'), 'utf8'),
    );
    instance.translations.en = enData;
    instance.translations.ar = arData;

    instance.locale = 'en';
    instance.translatePage();
    assert.equal(previewImg.getAttribute('alt'), enData.chat.imagePreview);
    assert.equal(
      fullscreenImg.getAttribute('alt'),
      enData.chat.imageFullscreen,
    );
    assert.equal(
      mobileNav.getAttribute('aria-label'),
      enData.navigation.mobileNavLabel,
    );
    assert.equal(globalThis.document.documentElement.lang, 'en-US');
    assert.equal(globalThis.document.documentElement.dir, 'ltr');

    instance.locale = 'ar';
    instance.translatePage();
    assert.equal(previewImg.getAttribute('alt'), arData.chat.imagePreview);
    assert.equal(
      fullscreenImg.getAttribute('alt'),
      arData.chat.imageFullscreen,
    );
    assert.equal(
      mobileNav.getAttribute('aria-label'),
      arData.navigation.mobileNavLabel,
    );
    assert.equal(globalThis.document.documentElement.lang, 'ar-SA');
    assert.equal(globalThis.document.documentElement.dir, 'rtl');
  } finally {
    globalThis.document = prevDocument;
    globalThis.window = prevWindow;
  }
});
