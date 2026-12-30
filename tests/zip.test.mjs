/**
 * CloudDrop - Store-only ZIP builder unit tests
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  crc32,
  deduplicateFilename,
  sanitizeZipEntryName,
  createStoreZip
} from '../public/js/zip.js';
import { ERROR_CODES } from '../public/js/config.js';

test('crc32 matches standard IEEE 802.3 vector', () => {
  const bytes = new TextEncoder().encode('123456789');
  assert.equal(crc32(bytes), 0xcbf43926);
});

test('deduplicateFilename deduplicates collisions case-insensitively and preserves extensions', () => {
  const used = new Set();
  assert.equal(deduplicateFilename('photo.jpg', used), 'photo.jpg');
  assert.equal(deduplicateFilename('photo.jpg', used), 'photo (1).jpg');
  assert.equal(deduplicateFilename('PHOTO.JPG', used), 'PHOTO (2).JPG');
  assert.equal(deduplicateFilename('README', used), 'README');
  assert.equal(deduplicateFilename('README', used), 'README (1)');
  assert.equal(deduplicateFilename('.gitignore', used), '.gitignore');
  assert.equal(deduplicateFilename('.gitignore', used), '.gitignore (1)');
});

test('sanitizeZipEntryName strips path traversal and control characters', () => {
  assert.equal(sanitizeZipEntryName('../secret.txt'), '.._secret.txt');
  assert.equal(sanitizeZipEntryName('a/b\\c.png'), 'a_b_c.png');
  assert.equal(sanitizeZipEntryName(''), 'file');
  assert.equal(sanitizeZipEntryName('...'), 'file');
});

test('createStoreZip produces a valid store-only ZIP archive with UTF-8 names and deduplication', async () => {
  const files = [
    { name: 'Q4-Design-Specs.txt', blob: new Blob(['Spec content v1\n']) },
    { name: '照片-风景.bin', blob: new Blob([new Uint8Array([0, 1, 2, 255, 128, 64])]) },
    { name: 'photo.jpg', blob: new Blob(['first photo bytes']) },
    { name: 'photo.jpg', blob: new Blob(['second photo bytes']) },
    { name: 'empty.txt', blob: new Blob([]) }
  ];

  const result = await createStoreZip(files);
  assert.equal(result.fileName, 'CloudDrop-5-files.zip');
  assert.equal(result.blob.type, 'application/zip');
  assert.equal(result.entries.length, 5);
  assert.deepEqual(
    result.entries.map((e) => e.archiveName),
    ['Q4-Design-Specs.txt', '照片-风景.bin', 'photo.jpg', 'photo (1).jpg', 'empty.txt']
  );

  // Write ZIP to temp file and verify extraction & CRC integrity with Python zipfile
  const zipPath = join(tmpdir(), `clouddrop-test-${Date.now()}.zip`);
  const zipBuffer = Buffer.from(await result.blob.arrayBuffer());
  writeFileSync(zipPath, zipBuffer);

  try {
    const pyScript = `
import json, sys, zipfile
with zipfile.ZipFile(sys.argv[1], 'r') as zf:
    bad = zf.testzip()
    assert bad is None, f"Corrupt entry: {bad}"
    infos = []
    for info in zf.infolist():
        assert info.compress_type == zipfile.ZIP_STORED, f"Expected STORE, got {info.compress_type}"
        infos.append({
            "filename": info.filename,
            "size": info.file_size,
            "data": list(zf.read(info.filename))
        })
    print(json.dumps(infos))
`;
    const out = execFileSync('python3', ['-c', pyScript, zipPath], { encoding: 'utf8' });
    const extracted = JSON.parse(out);
    assert.equal(extracted.length, 5);
    assert.deepEqual(
      extracted.map((e) => e.filename),
      ['Q4-Design-Specs.txt', '照片-风景.bin', 'photo.jpg', 'photo (1).jpg', 'empty.txt']
    );
    assert.equal(Buffer.from(extracted[0].data).toString('utf8'), 'Spec content v1\n');
    assert.deepEqual(extracted[1].data, [0, 1, 2, 255, 128, 64]);
    assert.equal(Buffer.from(extracted[2].data).toString('utf8'), 'first photo bytes');
    assert.equal(Buffer.from(extracted[3].data).toString('utf8'), 'second photo bytes');
    assert.equal(extracted[4].size, 0);
  } finally {
    unlinkSync(zipPath);
  }
});

test('createStoreZip enforces maxTotalBytes guardrail with ZIP_TOO_LARGE', async () => {
  const files = [
    { name: 'a.bin', blob: new Blob([new Uint8Array(100)]) },
    { name: 'b.bin', blob: new Blob([new Uint8Array(100)]) }
  ];

  await assert.rejects(
    () => createStoreZip(files, { maxTotalBytes: 150 }),
    (err) => err.message === ERROR_CODES.ZIP_TOO_LARGE
  );
});
