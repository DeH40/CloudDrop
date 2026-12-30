/**
 * CloudDrop - Accessibility target size (WCAG 2.2 SC 2.5.8) & mobile reflow (SC 1.4.10) regression tests
 *
 * Ensures shared CSS rules in public/style.css maintain >= 24x24 CSS px interactive targets
 * for header icon buttons, language switcher, and settings range sliders, and that the
 * mobile bottom navigation bar flexes cleanly inside a 320px viewport without clipping.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const styleCssPath = fileURLToPath(new URL('../public/style.css', import.meta.url));
const indexHtmlPath = fileURLToPath(new URL('../public/index.html', import.meta.url));

const css = readFileSync(styleCssPath, 'utf8');
const html = readFileSync(indexHtmlPath, 'utf8');

function extractRuleBlocks(source, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`(?:^|[\\n}])\\s*${escaped}\\s*\\{([^}]*)\\}`, 'g');
  const blocks = [];
  let match;
  while ((match = pattern.exec(source)) !== null) {
    blocks.push(match[1]);
  }
  return blocks;
}

function getPxValue(block, prop) {
  const match = block.match(new RegExp(`(?:^|;|\\s)${prop}\\s*:\\s*([0-9.]+)px\\b`));
  return match ? Number(match[1]) : null;
}

test('HTML contains expected header, slider, and mobile nav controls', () => {
  for (const id of [
    'languageBtn',
    'refreshRoomBtn',
    'shareRoomBtn',
    'joinRoomBtn',
    'editDeviceName',
    'popoverRelayTimeoutSlider',
    'settingsRelayTimeoutSlider',
    'mobileBottomBar',
    'navDevices',
    'navRoom',
    'navSend',
    'navShare',
    'navSettings',
  ]) {
    assert.match(html, new RegExp(`id="${id}"`), `Missing #${id} in public/index.html`);
  }
});

test('Header icon buttons and language switcher enforce >= 24x24px target size', () => {
  const languageBlocks = extractRuleBlocks(css, '.language-btn');
  assert.ok(languageBlocks.length > 0, '.language-btn rule should exist');
  assert.ok(
    languageBlocks.some((b) => (getPxValue(b, 'min-width') ?? 0) >= 24 && (getPxValue(b, 'min-height') ?? 0) >= 24),
    '.language-btn must enforce min-width >= 24px and min-height >= 24px'
  );

  const btnIconSmBlocks = extractRuleBlocks(css, '.btn-icon-sm');
  assert.ok(btnIconSmBlocks.length > 0, '.btn-icon-sm rule should exist');
  for (const block of btnIconSmBlocks) {
    assert.ok((getPxValue(block, 'width') ?? 0) >= 24, '.btn-icon-sm width must be >= 24px');
    assert.ok((getPxValue(block, 'height') ?? 0) >= 24, '.btn-icon-sm height must be >= 24px');
    assert.ok((getPxValue(block, 'min-width') ?? 0) >= 24, '.btn-icon-sm min-width must be >= 24px');
    assert.ok((getPxValue(block, 'min-height') ?? 0) >= 24, '.btn-icon-sm min-height must be >= 24px');
  }

  const mobileRoomBtnBlocks = extractRuleBlocks(css, '.room-info .btn-icon');
  assert.ok(mobileRoomBtnBlocks.length > 0, 'mobile .room-info .btn-icon rule should exist');
  for (const block of mobileRoomBtnBlocks) {
    assert.ok((getPxValue(block, 'width') ?? 0) >= 24, 'mobile .room-info .btn-icon width must be >= 24px');
    assert.ok((getPxValue(block, 'height') ?? 0) >= 24, 'mobile .room-info .btn-icon height must be >= 24px');
    assert.ok((getPxValue(block, 'min-width') ?? 0) >= 24, 'mobile .room-info .btn-icon min-width must be >= 24px');
    assert.ok((getPxValue(block, 'min-height') ?? 0) >= 24, 'mobile .room-info .btn-icon min-height must be >= 24px');
  }
});

test('Settings range sliders expose >= 24px hit areas and >= 24x24px thumbs across engines', () => {
  for (const sliderClass of ['.settings-popover-slider', '.settings-slider']) {
    const baseBlocks = extractRuleBlocks(css, sliderClass);
    assert.ok(baseBlocks.length > 0, `${sliderClass} rule should exist`);
    assert.ok(
      baseBlocks.some((b) => (getPxValue(b, 'min-height') ?? 0) >= 24 && (getPxValue(b, 'height') ?? 0) >= 24),
      `${sliderClass} must have height >= 24px and min-height >= 24px`
    );

    const webkitTrack = extractRuleBlocks(css, `${sliderClass}::-webkit-slider-runnable-track`);
    const mozTrack = extractRuleBlocks(css, `${sliderClass}::-moz-range-track`);
    assert.ok(webkitTrack.length > 0, `${sliderClass}::-webkit-slider-runnable-track should be styled`);
    assert.ok(mozTrack.length > 0, `${sliderClass}::-moz-range-track should be styled`);

    for (const thumbPseudo of ['::-webkit-slider-thumb', '::-moz-range-thumb']) {
      const thumbBlocks = extractRuleBlocks(css, `${sliderClass}${thumbPseudo}`);
      assert.ok(thumbBlocks.length > 0, `${sliderClass}${thumbPseudo} rule should exist`);
      for (const block of thumbBlocks) {
        assert.ok((getPxValue(block, 'width') ?? 0) >= 24, `${sliderClass}${thumbPseudo} width must be >= 24px`);
        assert.ok((getPxValue(block, 'height') ?? 0) >= 24, `${sliderClass}${thumbPseudo} height must be >= 24px`);
      }
    }
  }
});

test('Mobile bottom navigation uses flexible items that fit within 320px without clipping', () => {
  const navBtnBlocks = extractRuleBlocks(css, '.mobile-nav-btn');
  assert.ok(navBtnBlocks.length >= 2, 'base and landscape .mobile-nav-btn rules should exist');
  for (const block of navBtnBlocks) {
    assert.match(block, /flex\s*:\s*1\s+1\s+0/, '.mobile-nav-btn must use flex: 1 1 0');
    assert.match(block, /min-width\s*:\s*0\b/, '.mobile-nav-btn must use min-width: 0');
    assert.doesNotMatch(block, /min-width\s*:\s*(?:64|48)px/, '.mobile-nav-btn must not enforce fixed 64px/48px min-width');
  }

  const primaryBlocks = extractRuleBlocks(css, '.mobile-nav-btn.primary');
  assert.ok(primaryBlocks.length > 0, '.mobile-nav-btn.primary rule should exist');
  assert.ok(
    primaryBlocks.some((b) => /flex\s*:\s*0\s+0\s+56px/.test(b) && (getPxValue(b, 'min-width') ?? 0) === 56),
    '.mobile-nav-btn.primary must keep flex: 0 0 56px and min-width: 56px'
  );

  const labelBlocks = extractRuleBlocks(css, '.mobile-nav-label');
  assert.ok(
    labelBlocks.some((b) => /text-overflow\s*:\s*ellipsis/.test(b) && /white-space\s*:\s*nowrap/.test(b)),
    '.mobile-nav-label must truncate cleanly with ellipsis on narrow viewports'
  );
});
