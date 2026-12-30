/**
 * CloudDrop - Theme Preset Registry, Bootstrap Script & Swatch Picker Tests
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const { DEFAULT_SETTINGS, THEME_PRESETS, LEGACY_THEME_MAP, STORAGE_KEYS } = await import('../public/js/config.js');
const { SettingsMixin } = await import('../public/js/settings.js');
const { i18n } = await import('../public/js/i18n.js');

function createMockRoot() {
  const attrs = new Map();
  const classes = new Set();
  return {
    attributes: attrs,
    style: {},
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c),
    },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => attrs.get(k) ?? null,
  };
}

function createMockMeta() {
  const attrs = new Map([['name', 'theme-color'], ['content', '#0f0f23']]);
  return {
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => attrs.get(k) ?? null,
  };
}

function createSettingsHost({ prefersDark = true, reducedMotion = false, initialTheme = 'system' } = {}) {
  const root = createMockRoot();
  const meta = createMockMeta();
  const storageMap = new Map();
  const containers = [
    { dataset: { themePicker: 'modal' }, innerHTML: '' },
    { dataset: { themePicker: 'popover' }, innerHTML: '' },
  ];
  const radioStates = new Map();

  globalThis.localStorage = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => storageMap.set(k, String(v)),
    removeItem: (k) => storageMap.delete(k),
  };

  globalThis.window = {
    matchMedia: (query) => {
      if (query === '(prefers-reduced-motion: reduce)') {
        return { matches: reducedMotion, addEventListener() {} };
      }
      if (query === '(prefers-color-scheme: dark)') {
        return { matches: prefersDark, addEventListener() {} };
      }
      return { matches: false, addEventListener() {} };
    },
  };

  globalThis.document = {
    documentElement: root,
    createElement: () => {
      let text = '';
      return {
        set textContent(v) {
          text = String(v ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;');
        },
        get innerHTML() {
          return text;
        },
      };
    },
    querySelector: (sel) => {
      if (sel === 'meta[name="theme-color"]') return meta;
      const m = sel.match(/^input\[name="([^"]+)"\]\[value="([^"]+)"\]$/);
      if (m) {
        const key = `${m[1]}::${m[2]}`;
        if (!radioStates.has(key)) radioStates.set(key, { checked: false });
        return radioStates.get(key);
      }
      return null;
    },
    querySelectorAll: (sel) => {
      if (sel === '[data-theme-picker]') return containers;
      return [];
    },
  };

  const host = Object.assign(Object.create(SettingsMixin), {
    settings: { ...DEFAULT_SETTINGS, theme: initialTheme },
    themeMediaQuery: { matches: prefersDark },
  });

  return { host, root, meta, containers, radioStates, storageMap };
}

test('THEME_PRESETS defines system plus 5 concrete presets and DEFAULT_SETTINGS defaults to system', () => {
  assert.equal(DEFAULT_SETTINGS.theme, 'system');

  const ids = THEME_PRESETS.map((p) => p.id);
  assert.deepEqual(ids, ['system', 'obsidian', 'daylight', 'warm-paper', 'nordic-slate', 'forest']);

  const concrete = THEME_PRESETS.filter((p) => p.id !== 'system');
  assert.equal(concrete.length, 5);

  for (const preset of THEME_PRESETS) {
    assert.ok(preset.id);
    assert.ok(preset.i18nKey.startsWith('settings.theme.'));
    assert.ok(Array.isArray(preset.swatches) && preset.swatches.length === 2);
    if (preset.id !== 'system') {
      assert.ok(preset.colorScheme === 'dark' || preset.colorScheme === 'light');
      assert.match(preset.themeColor, /^#[0-9a-f]{6}$/i);
    }
  }

  assert.equal(LEGACY_THEME_MAP.dark, 'obsidian');
  assert.equal(LEGACY_THEME_MAP.light, 'daylight');
});

test('resolveTheme maps legacy values, resolves system against OS preference, and falls back safely', () => {
  const { host } = createSettingsHost({ prefersDark: true });
  assert.equal(host.resolveTheme('dark'), 'obsidian');
  assert.equal(host.resolveTheme('light'), 'daylight');
  assert.equal(host.resolveTheme('system'), 'obsidian');
  assert.equal(host.resolveTheme('warm-paper'), 'warm-paper');
  assert.equal(host.resolveTheme('nordic-slate'), 'nordic-slate');
  assert.equal(host.resolveTheme('forest'), 'forest');
  assert.equal(host.resolveTheme('unknown-preset'), 'obsidian');

  host.themeMediaQuery.matches = false;
  assert.equal(host.resolveTheme('system'), 'daylight');
  assert.equal(host.resolveTheme('unknown-preset'), 'daylight');
});

test('applyTheme updates data-theme, colorScheme, theme-color meta, and respects transition/reduced-motion', async () => {
  const { host, root, meta } = createSettingsHost({ prefersDark: false, reducedMotion: false });

  // Initial paint: no transition class
  host.applyTheme('warm-paper', { animate: false });
  assert.equal(root.getAttribute('data-theme'), 'warm-paper');
  assert.equal(root.style.colorScheme, 'light');
  assert.equal(meta.getAttribute('content'), '#f7f1e3');
  assert.equal(root.classList.contains('theme-transitioning'), false);

  // Manual change: adds theme-transitioning class, then removes it after ~220ms
  host.updateSetting('theme', 'forest');
  assert.equal(root.getAttribute('data-theme'), 'forest');
  assert.equal(root.style.colorScheme, 'dark');
  assert.equal(meta.getAttribute('content'), '#0d1f18');
  assert.equal(root.classList.contains('theme-transitioning'), true);

  await new Promise((r) => setTimeout(r, 250));
  assert.equal(root.classList.contains('theme-transitioning'), false);

  // Reduced motion: skips theme-transitioning even on manual change
  const reduced = createSettingsHost({ prefersDark: true, reducedMotion: true });
  reduced.host.updateSetting('theme', 'nordic-slate');
  assert.equal(reduced.root.getAttribute('data-theme'), 'nordic-slate');
  assert.equal(reduced.meta.getAttribute('content'), '#16202c');
  assert.equal(reduced.root.classList.contains('theme-transitioning'), false);
});

test('renderThemePickers renders all 6 swatch tiles in both modal and popover and syncs state', () => {
  i18n.isReady = false;
  const { host, containers, radioStates } = createSettingsHost({ initialTheme: 'dark' });

  host.renderThemePickers();

  for (const [idx, groupName] of ['theme-modal', 'theme-popover'].entries()) {
    const html = containers[idx].innerHTML;
    assert.ok(html.includes(`name="${groupName}"`), `expected ${groupName} radio group`);
    for (const preset of THEME_PRESETS) {
      assert.ok(html.includes(`value="${preset.id}"`), `expected preset ${preset.id} in ${groupName}`);
      assert.ok(html.includes(`data-i18n="${preset.i18nKey}"`), `expected i18n key ${preset.i18nKey}`);
    }
    // Legacy 'dark' should pre-check 'obsidian'
    assert.ok(html.includes('value="obsidian" checked'), `legacy dark should pre-check obsidian in ${groupName}`);
  }

  host.updateSetting('theme', 'warm-paper');
  assert.equal(radioStates.get('theme-modal::warm-paper')?.checked, true);
  assert.equal(radioStates.get('theme-popover::warm-paper')?.checked, true);
});

test('index.html inline theme bootstrap script is <1.5KB, precedes /style.css, matches CSP hash, and executes safely', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
  const headers = fs.readFileSync(path.join(ROOT, 'public/_headers'), 'utf8');

  // No duplicated static theme radio inputs left in index.html
  assert.equal(html.includes('id="settingsThemeLight"'), false);
  assert.equal(html.includes('id="popoverThemeLight"'), false);
  assert.ok(html.includes('data-theme-picker="modal"'));
  assert.ok(html.includes('data-theme-picker="popover"'));

  const headMatch = html.match(/<head>([\s\S]*?)<\/head>/i);
  assert.ok(headMatch, 'expected <head> block');
  const headHtml = headMatch[1];

  const scriptMatch = headHtml.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'expected blocking inline <script> in <head>');
  const scriptBody = scriptMatch[1];

  const scriptIndex = headHtml.indexOf(scriptMatch[0]);
  const styleIndex = headHtml.indexOf('href="/style.css"');
  assert.ok(styleIndex > -1 && scriptIndex < styleIndex, 'inline script must appear before /style.css');

  const byteLen = Buffer.byteLength(scriptBody, 'utf8');
  assert.ok(byteLen < 1536, `inline script (${byteLen} bytes) must be under 1.5 KB`);

  const expectedHash = `sha256-${crypto.createHash('sha256').update(scriptBody, 'utf8').digest('base64')}`;
  assert.ok(headers.includes(`'${expectedHash}'`), `public/_headers CSP must allow '${expectedHash}'`);

  // Execute the inline script across all scenarios
  const runBootstrap = ({ savedValue, throwStorage = false, prefersDark = true }) => {
    const root = createMockRoot();
    const meta = createMockMeta();
    const sandbox = {
      localStorage: {
        getItem: (key) => {
          assert.equal(key, STORAGE_KEYS.SETTINGS);
          if (throwStorage) throw new Error('SecurityError');
          return savedValue ?? null;
        },
      },
      window: {
        matchMedia: () => ({ matches: prefersDark }),
      },
      document: {
        documentElement: root,
        querySelector: (sel) => (sel === 'meta[name="theme-color"]' ? meta : null),
      },
    };
    vm.runInNewContext(scriptBody, sandbox);
    return {
      theme: root.getAttribute('data-theme'),
      colorScheme: root.style.colorScheme,
      themeColor: meta.getAttribute('content'),
    };
  };

  assert.deepEqual(runBootstrap({ savedValue: JSON.stringify({ theme: 'daylight' }) }), {
    theme: 'daylight',
    colorScheme: 'light',
    themeColor: '#f4f6f8',
  });
  assert.deepEqual(runBootstrap({ savedValue: JSON.stringify({ theme: 'warm-paper' }) }), {
    theme: 'warm-paper',
    colorScheme: 'light',
    themeColor: '#f7f1e3',
  });
  assert.deepEqual(runBootstrap({ savedValue: JSON.stringify({ theme: 'nordic-slate' }) }), {
    theme: 'nordic-slate',
    colorScheme: 'dark',
    themeColor: '#16202c',
  });
  assert.deepEqual(runBootstrap({ savedValue: JSON.stringify({ theme: 'forest' }) }), {
    theme: 'forest',
    colorScheme: 'dark',
    themeColor: '#0d1f18',
  });
  assert.deepEqual(runBootstrap({ savedValue: JSON.stringify({ theme: 'dark' }) }), {
    theme: 'obsidian',
    colorScheme: 'dark',
    themeColor: '#0f0f23',
  });
  assert.deepEqual(runBootstrap({ savedValue: JSON.stringify({ theme: 'light' }) }), {
    theme: 'daylight',
    colorScheme: 'light',
    themeColor: '#f4f6f8',
  });
  assert.deepEqual(runBootstrap({ savedValue: '{corrupted json', prefersDark: false }), {
    theme: 'daylight',
    colorScheme: 'light',
    themeColor: '#f4f6f8',
  });
  assert.deepEqual(runBootstrap({ throwStorage: true, prefersDark: true }), {
    theme: 'obsidian',
    colorScheme: 'dark',
    themeColor: '#0f0f23',
  });
});

test('all locale files are valid JSON and include translations for every THEME_PRESETS i18nKey', () => {
  const localesDir = path.join(ROOT, 'public/locales');
  const files = fs.readdirSync(localesDir).filter((f) => f.endsWith('.json'));
  assert.ok(files.length >= 9);

  for (const file of files) {
    const data = JSON.parse(fs.readFileSync(path.join(localesDir, file), 'utf8'));
    for (const preset of THEME_PRESETS) {
      const parts = preset.i18nKey.split('.');
      let cur = data;
      for (const part of parts) cur = cur?.[part];
      assert.equal(typeof cur, 'string', `${file} missing ${preset.i18nKey}`);
      assert.ok(cur.trim().length > 0, `${file} empty ${preset.i18nKey}`);
    }
  }
});
