import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const STYLE_CSS_PATH = path.join(ROOT_DIR, 'public', 'style.css');
const INDEX_HTML_PATH = path.join(ROOT_DIR, 'public', 'index.html');

const COLOR_LITERAL_RE = /#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b|\brgba?\s*\([^)]*\)|\bhsla?\s*\([^)]*\)/gi;
const NAMED_COLOR_DECL_RE = /^\s*(?:color|background(?:-color|-image)?|border(?:-[a-z-]+)?-color|border|outline(?:-color)?|fill|stroke|stop-color|box-shadow|text-shadow)\s*:\s*([^;]+)/i;
const NAMED_COLORS_RE = /\b(?:white|black|red|blue|green|yellow|gray|grey|orange|purple|pink)\b/gi;

function stripCssCommentsPreserveLines(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ' '));
}

function parseTopLevelBlocks(strippedCss) {
  const lines = strippedCss.split('\n');
  const blocks = [];
  let depth = 0;
  let pendingSelector = '';
  let currentBlock = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let cur = '';
    for (let c = 0; c < line.length; c++) {
      const ch = line[c];
      if (ch === '{') {
        const selector = (pendingSelector + ' ' + cur).replace(/\s+/g, ' ').trim();
        if (depth === 0) {
          currentBlock = {
            selector,
            startLine: i + 1,
            endLine: i + 1,
          };
          blocks.push(currentBlock);
        }
        depth++;
        pendingSelector = '';
        cur = '';
      } else if (ch === '}') {
        depth = Math.max(0, depth - 1);
        if (depth === 0 && currentBlock) {
          currentBlock.endLine = i + 1;
          currentBlock = null;
        }
        pendingSelector = '';
        cur = '';
      } else if (ch === ';') {
        if (depth === 0) {
          pendingSelector = '';
        }
        cur = '';
      } else {
        cur += ch;
      }
    }
    if (depth === 0 && cur.trim()) {
      pendingSelector += ' ' + cur.trim();
    }
  }

  return blocks;
}

function isTokenRootSelector(selector) {
  return /^:root(?:\[data-theme=["'][a-z0-9-]+["']\])?$/i.test(selector);
}

test('public/style.css contains no hardcoded color literals outside :root token blocks', () => {
  const rawCss = fs.readFileSync(STYLE_CSS_PATH, 'utf8');
  const strippedCss = stripCssCommentsPreserveLines(rawCss);
  const rawLines = rawCss.split('\n');
  const strippedLines = strippedCss.split('\n');
  const topBlocks = parseTopLevelBlocks(strippedCss);

  const tokenLineRanges = topBlocks
    .filter((block) => isTokenRootSelector(block.selector))
    .map((block) => [block.startLine, block.endLine]);

  const inTokenBlock = (lineNumber) =>
    tokenLineRanges.some(([start, end]) => lineNumber >= start && lineNumber <= end);

  const violations = [];

  for (let i = 0; i < strippedLines.length; i++) {
    const lineNumber = i + 1;
    if (inTokenBlock(lineNumber)) continue;

    const line = strippedLines[i];
    const literalMatches = [...line.matchAll(COLOR_LITERAL_RE)];
    for (const match of literalMatches) {
      violations.push(`L${lineNumber}: hardcoded color "${match[0]}" in "${rawLines[i].trim()}"`);
    }

    const declMatch = line.match(NAMED_COLOR_DECL_RE);
    if (declMatch) {
      // Remove var(...) arguments so token names like --accent-blue do not false-positive
      const valueWithoutVars = declMatch[1].replace(/var\([^)]*\)/g, '');
      const namedMatches = [...valueWithoutVars.matchAll(NAMED_COLORS_RE)];
      for (const match of namedMatches) {
        violations.push(`L${lineNumber}: named color "${match[0]}" in "${rawLines[i].trim()}"`);
      }
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Found ${violations.length} hardcoded color literal(s) outside :root blocks:\n${violations.join('\n')}`
  );
});

test('public/style.css has no undefined CSS custom property references', () => {
  const rawCss = fs.readFileSync(STYLE_CSS_PATH, 'utf8');
  const strippedCss = stripCssCommentsPreserveLines(rawCss);
  const strippedLines = strippedCss.split('\n');

  const definedVars = new Set();
  for (const match of strippedCss.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)) {
    definedVars.add(match[1]);
  }

  const undefinedRefs = [];
  for (let i = 0; i < strippedLines.length; i++) {
    for (const match of strippedLines[i].matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)) {
      if (!definedVars.has(match[1])) {
        undefinedRefs.push(`L${i + 1}: undefined CSS variable "${match[1]}"`);
      }
    }
  }

  assert.deepEqual(
    undefinedRefs,
    [],
    `Found undefined CSS custom property references:\n${undefinedRefs.join('\n')}`
  );
});

test('public/style.css consolidates :root[data-theme="light"] into a single block directly after :root', () => {
  const rawCss = fs.readFileSync(STYLE_CSS_PATH, 'utf8');
  const strippedCss = stripCssCommentsPreserveLines(rawCss);
  const topBlocks = parseTopLevelBlocks(strippedCss);

  const lightSelectorOccurrences = [];
  const lines = strippedCss.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (/:root\[data-theme=["']light["']\]/.test(lines[i])) {
      lightSelectorOccurrences.push(`L${i + 1}: ${lines[i].trim()}`);
    }
  }

  assert.equal(
    lightSelectorOccurrences.length,
    1,
    `Expected exactly 1 :root[data-theme="light"] selector, found ${lightSelectorOccurrences.length}:\n${lightSelectorOccurrences.join('\n')}`
  );

  assert.ok(topBlocks.length >= 2, 'Expected at least :root and :root[data-theme="light"] blocks');
  assert.equal(topBlocks[0].selector, ':root', 'First CSS block must be the default :root token block');
  assert.match(
    topBlocks[1].selector,
    /^:root\[data-theme=["']light["']\]$/,
    `Second CSS block must be :root[data-theme="light"], found "${topBlocks[1].selector}"`
  );
});

test('public/index.html has no inline color styles or hardcoded SVG gradient stops', () => {
  const html = fs.readFileSync(INDEX_HTML_PATH, 'utf8');
  const lines = html.split('\n');

  const inlineColorViolations = [];
  const stopColorViolations = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNumber = i + 1;

    for (const styleMatch of line.matchAll(/\bstyle\s*=\s*"([^"]*)"/gi)) {
      const styleValue = styleMatch[1];
      const colorMatches = [...styleValue.matchAll(COLOR_LITERAL_RE)];
      if (colorMatches.length > 0) {
        inlineColorViolations.push(`L${lineNumber}: inline color in style="${styleValue}"`);
      }
    }

    for (const stopMatch of line.matchAll(/\bstop-color\s*=\s*"([^"]*)"/gi)) {
      const stopValue = stopMatch[1];
      if (COLOR_LITERAL_RE.test(stopValue)) {
        stopColorViolations.push(`L${lineNumber}: hardcoded stop-color="${stopValue}"`);
      }
      COLOR_LITERAL_RE.lastIndex = 0;
    }
  }

  assert.deepEqual(
    inlineColorViolations,
    [],
    `Found inline color styles in public/index.html:\n${inlineColorViolations.join('\n')}`
  );

  assert.deepEqual(
    stopColorViolations,
    [],
    `Found hardcoded SVG gradient stop colors in public/index.html:\n${stopColorViolations.join('\n')}`
  );

  for (const gradientId of ['emptyGradient', 'securityGradient', 'secureGradient']) {
    const gradientRe = new RegExp(
      `<linearGradient[^>]*id="${gradientId}"[^>]*>[\\s\\S]*?<\\/linearGradient>`,
      'i'
    );
    const match = html.match(gradientRe);
    assert.ok(match, `Expected linearGradient#${gradientId} in public/index.html`);
    assert.match(match[0], /class="[^"]*\bsvg-gradient-stop-start\b/, `#${gradientId} should bind start stop to semantic class`);
    assert.match(match[0], /class="[^"]*\bsvg-gradient-stop-end\b/, `#${gradientId} should bind end stop to semantic class`);
  }
});
