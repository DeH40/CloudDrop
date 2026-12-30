/**
 * Static CSS motion regression tests for public/style.css.
 * Ensures calibrated easing tokens, zero `transition: all`,
 * zero duplicate `@keyframes`, and removal of idle icon loops.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const stylePath = path.resolve(__dirname, '..', 'public', 'style.css');
const rawCss = fs.readFileSync(stylePath, 'utf8');
const cssWithoutComments = rawCss.replace(/\/\*[\s\S]*?\*\//g, '');

test('public/style.css defines zero transition: all declarations', () => {
  const matches = [];
  const lines = cssWithoutComments.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (/\btransition(?:-property)?\s*:[^;]*\ball\b/i.test(lines[i])) {
      matches.push(`line ${i + 1}: ${lines[i].trim()}`);
    }
  }
  assert.deepEqual(matches, [], `Found broad transition: all declarations:\n${matches.join('\n')}`);
});

test('public/style.css defines zero duplicate @keyframes names', () => {
  const counts = new Map();
  const keyframeRe = /@(?:-webkit-|-moz-|-o-)?keyframes\s+([A-Za-z0-9_-]+)/g;
  let match;
  while ((match = keyframeRe.exec(cssWithoutComments)) !== null) {
    const name = match[1];
    counts.set(name, (counts.get(name) || 0) + 1);
  }

  const duplicates = [...counts.entries()]
    .filter(([, count]) => count > 1)
    .map(([name, count]) => `${name} (${count}x)`);

  assert.deepEqual(duplicates, [], `Found duplicate @keyframes names: ${duplicates.join(', ')}`);
});

test('public/style.css uses calibrated cubic-bezier easing tokens', () => {
  assert.match(
    cssWithoutComments,
    /--transition-fast:\s*150ms\s+cubic-bezier\(0\.2,\s*0,\s*0,\s*1\);/
  );
  assert.match(
    cssWithoutComments,
    /--transition-normal:\s*250ms\s+cubic-bezier\(0\.2,\s*0,\s*0,\s*1\);/
  );
  assert.match(
    cssWithoutComments,
    /--transition-slow:\s*400ms\s+cubic-bezier\(0\.2,\s*0,\s*0,\s*1\);/
  );
});

test('public/style.css deduplicates pulse and mobile toast keyframes and removes idle icon loops', () => {
  // Removed decorative idle icon keyframes
  for (const removed of ['float', 'lockPulse', 'secureIconFloat']) {
    assert.doesNotMatch(
      cssWithoutComments,
      new RegExp(`@keyframes\\s+${removed}\\b`),
      `Idle keyframe @keyframes ${removed} should be removed`
    );
  }

  // Required functional and deduplicated keyframes exist
  for (const required of [
    'pulse',
    'sendBtnPulse',
    'slideInFromTop',
    'slideOutToTop',
    'slideInFromBottom',
    'slideOutToBottom',
    'spin'
  ]) {
    assert.match(
      cssWithoutComments,
      new RegExp(`@keyframes\\s+${required}\\b`),
      `Expected @keyframes ${required} to exist`
    );
  }

  // Functional consumers reference the right keyframes
  assert.match(cssWithoutComments, /\.btn-send\.sending\s*\{[^}]*animation:\s*sendBtnPulse\b/);
  assert.match(cssWithoutComments, /\.toast\s*\{[^}]*animation:\s*slideInFromBottom\b/);
  assert.match(cssWithoutComments, /\.toast\.hiding\s*\{[^}]*animation:\s*slideOutToBottom\b/);

  // Reduced-motion override remains intact
  assert.match(cssWithoutComments, /@media\s*\(\s*prefers-reduced-motion:\s*reduce\s*\)/);
});
