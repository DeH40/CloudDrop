/**
 * CloudDrop - CSS Typography Regression Tests
 *
 * Enforces:
 * 1. Minimum 0.75rem (12px) text size via --font-size-* tokens or rem values.
 * 2. Single --font-mono token in :root with no hardcoded monospace font stacks outside :root.
 * 3. font-variant-numeric: tabular-nums on numeric and code displays.
 * 4. Preserved root scaling (html { font-size: 100% }) and iOS mobile zoom guard.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const stylePath = path.resolve(__dirname, '../public/style.css');
const rawCss = fs.readFileSync(stylePath, 'utf8');

function stripComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

/**
 * Minimal recursive CSS rule parser that handles nested at-rules (@media, @supports, etc.)
 * and returns flat { selector, body } records for all declaration blocks.
 */
function parseStyleRules(css) {
  const rules = [];
  let i = 0;
  const len = css.length;

  function parseBlock() {
    while (i < len) {
      // Skip whitespace
      while (i < len && /\s/.test(css[i])) i++;
      if (i >= len || css[i] === '}') {
        if (i < len && css[i] === '}') i++;
        return;
      }

      // Read prelude up to '{' or ';'
      const start = i;
      while (i < len && css[i] !== '{' && css[i] !== ';' && css[i] !== '}') {
        i++;
      }
      if (i >= len) return;
      if (css[i] === ';') {
        i++;
        continue;
      }
      if (css[i] === '}') {
        i++;
        return;
      }

      const prelude = css.slice(start, i).trim();
      i++; // consume '{'

      if (prelude.startsWith('@media') || prelude.startsWith('@supports') || prelude.startsWith('@layer')) {
        parseBlock();
      } else if (prelude.startsWith('@keyframes') || prelude.startsWith('@-webkit-keyframes')) {
        // Skip keyframes body with balanced braces
        let depth = 1;
        while (i < len && depth > 0) {
          if (css[i] === '{') depth++;
          else if (css[i] === '}') depth--;
          i++;
        }
      } else {
        const bodyStart = i;
        let depth = 1;
        while (i < len && depth > 0) {
          if (css[i] === '{') depth++;
          else if (css[i] === '}') depth--;
          i++;
        }
        const body = css.slice(bodyStart, i - 1);
        rules.push({ selector: prelude, body });
      }
    }
  }

  parseBlock();
  return rules;
}

function getDeclarations(body) {
  const decls = [];
  for (const part of body.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx === -1) continue;
    const prop = trimmed.slice(0, colonIdx).trim().toLowerCase();
    const value = trimmed.slice(colonIdx + 1).trim();
    decls.push({ prop, value });
  }
  return decls;
}

const css = stripComments(rawCss);
const rules = parseStyleRules(css);

test(':root defines --font-mono and --font-size-xs (0.75rem), and html keeps font-size: 100%', () => {
  const rootRules = rules.filter((r) => r.selector === ':root');
  assert.ok(rootRules.length > 0, 'Expected :root rule in public/style.css');

  const rootDecls = rootRules.flatMap((r) => getDeclarations(r.body));
  const fontMono = rootDecls.find((d) => d.prop === '--font-mono');
  assert.ok(fontMono, 'Expected --font-mono custom property in :root');
  assert.match(fontMono.value, /monospace/, '--font-mono must include monospace fallback');

  const fontSizeXs = rootDecls.find((d) => d.prop === '--font-size-xs');
  assert.ok(fontSizeXs, 'Expected --font-size-xs custom property in :root');
  assert.equal(fontSizeXs.value, '0.75rem', '--font-size-xs must be 0.75rem');

  const htmlRules = rules.filter((r) => r.selector === 'html');
  const htmlFontSize = htmlRules
    .flatMap((r) => getDeclarations(r.body))
    .find((d) => d.prop === 'font-size');
  assert.ok(htmlFontSize, 'Expected font-size declaration on html');
  assert.equal(htmlFontSize.value, '100%', 'html font-size must remain 100% for user root scaling');
});

test('public/style.css has zero sub-12px font-size rules and no standalone px font-size declarations', () => {
  const sub12Violations = [];
  const rawPxViolations = [];

  for (const rule of rules) {
    for (const decl of getDeclarations(rule.body)) {
      if (decl.prop !== 'font-size') continue;

      // Check pixel values
      const pxMatches = [...decl.value.matchAll(/(\d+(?:\.\d+)?)px\b/gi)];
      for (const m of pxMatches) {
        const px = Number.parseFloat(m[1]);
        if (px < 12) {
          sub12Violations.push(`${rule.selector} -> font-size: ${decl.value}`);
        }
      }

      // Check rem values (< 0.75rem is sub-12px at 16px root)
      const remMatches = [...decl.value.matchAll(/(\d+(?:\.\d+)?)rem\b/gi)];
      for (const m of remMatches) {
        const rem = Number.parseFloat(m[1]);
        if (rem < 0.75) {
          sub12Violations.push(`${rule.selector} -> font-size: ${decl.value}`);
        }
      }

      // Only allow px inside max(16px, var(--font-size-base)) mobile iOS zoom guard
      if (pxMatches.length > 0 && !/^max\(\s*16px\s*,\s*var\(--font-size-base\)\s*\)(?:\s*!important)?$/i.test(decl.value)) {
        rawPxViolations.push(`${rule.selector} -> font-size: ${decl.value}`);
      }
    }
  }

  assert.deepEqual(
    sub12Violations,
    [],
    `Found sub-12px font-size rules:\n${sub12Violations.join('\n')}`
  );
  assert.deepEqual(
    rawPxViolations,
    [],
    `Found hardcoded px font-size rules outside max(16px, var(--font-size-base)):\n${rawPxViolations.join('\n')}`
  );
});

test('public/style.css has zero hardcoded monospace font-family stacks outside :root', () => {
  const violations = [];

  for (const rule of rules) {
    if (rule.selector === ':root') continue;
    for (const decl of getDeclarations(rule.body)) {
      if (decl.prop !== 'font-family') continue;
      if (/monospace/i.test(decl.value)) {
        violations.push(`${rule.selector} -> font-family: ${decl.value}`);
      }
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Found hardcoded monospace font-family declarations outside :root:\n${violations.join('\n')}`
  );
});

test('numeric and code selectors enable font-variant-numeric: tabular-nums', () => {
  const requiredSelectors = [
    '.transfer-stats',
    '.file-size',
    '.file-size-large',
    '.download-file-size',
    '.unread-badge',
    '.chat-time',
    '.peer-safety-code',
    '.verify-fingerprint',
    '.room-code',
    '.room-input',
    '.share-room-code-value',
    '.code-digit',
    '.settings-room',
    '.share-room-code'
  ];

  const missing = [];
  for (const target of requiredSelectors) {
    const matchingRules = rules.filter((r) =>
      r.selector.split(',').map((s) => s.trim()).includes(target)
    );
    const hasTabularNums = matchingRules.some((r) =>
      getDeclarations(r.body).some(
        (d) => d.prop === 'font-variant-numeric' && /\btabular-nums\b/.test(d.value)
      )
    );
    if (!hasTabularNums) {
      missing.push(target);
    }
  }

  assert.deepEqual(
    missing,
    [],
    `Missing font-variant-numeric: tabular-nums on selectors: ${missing.join(', ')}`
  );
});

test('mobile iOS input zoom guard uses max(16px, var(--font-size-base)) !important', () => {
  const guardRule = rules.find((r) =>
    r.selector.includes('input[type="text"]') && r.selector.includes('textarea')
  );
  assert.ok(guardRule, 'Expected mobile input[type="text"], textarea rule');
  const fontSizeDecl = getDeclarations(guardRule.body).find((d) => d.prop === 'font-size');
  assert.ok(fontSizeDecl, 'Expected font-size on mobile input zoom guard');
  assert.equal(fontSizeDecl.value, 'max(16px, var(--font-size-base)) !important');
});
