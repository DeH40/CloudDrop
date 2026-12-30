/**
 * CloudDrop - Client-side Store-only ZIP Builder (Zero Dependencies)
 *
 * Builds valid PKZIP (method 0 / STORE, no compression) archives from Blobs
 * with UTF-8 filename support (bit 11) and duplicate filename deduplication.
 */

import { ERROR_CODES } from './config.js';

const LOCAL_FILE_HEADER_SIG = 0x04034b50;
const CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const ZIP_VERSION_NEEDED = 20; // 2.0
const ZIP_VERSION_MADE_BY = 20; // 2.0 (MS-DOS / standard)
const ZIP_UTF8_FLAG = 0x0800; // Language encoding flag (EFS) for UTF-8
const ZIP_METHOD_STORE = 0;
const MAX_ZIP32_SIZE = 0xffffffff;
const MAX_ZIP32_ENTRIES = 0xffff;

const textEncoder = new TextEncoder();

// Lazily initialized IEEE 802.3 CRC-32 lookup table
let crcTable = null;

function getCrcTable() {
  if (crcTable) return crcTable;
  crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    crcTable[i] = c >>> 0;
  }
  return crcTable;
}

/**
 * Compute IEEE 802.3 CRC-32 for a Uint8Array (supports incremental updates)
 * @param {Uint8Array} bytes
 * @param {number} [initialCrc=0]
 * @returns {number} unsigned 32-bit CRC
 */
export function crc32(bytes, initialCrc = 0) {
  const table = getCrcTable();
  let crc = (initialCrc ^ 0xffffffff) >>> 0;
  for (let i = 0; i < bytes.length; i++) {
    crc = table[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Compute CRC-32 of a Blob or binary buffer in bounded chunks to limit peak RAM
 * @param {Blob|Uint8Array|ArrayBuffer} source
 * @returns {Promise<{ crc: number, size: number, part: Blob|Uint8Array }>}
 */
async function measureEntryData(source) {
  if (source instanceof Uint8Array) {
    return { crc: crc32(source), size: source.byteLength, part: source };
  }
  if (source instanceof ArrayBuffer) {
    const bytes = new Uint8Array(source);
    return { crc: crc32(bytes), size: bytes.byteLength, part: bytes };
  }
  if (source && typeof source.size === 'number' && typeof source.slice === 'function') {
    const CHUNK = 2 * 1024 * 1024; // 2 MB slices for CRC-32 streaming
    let crc = 0;
    let offset = 0;
    while (offset < source.size) {
      const slice = source.slice(offset, Math.min(offset + CHUNK, source.size));
      const buf = await slice.arrayBuffer();
      crc = crc32(new Uint8Array(buf), crc);
      offset += CHUNK;
    }
    return { crc, size: source.size, part: source };
  }
  throw new TypeError('Unsupported ZIP entry data type');
}

/**
 * Sanitize a filename for safe inclusion as a flat ZIP entry
 * @param {string} name
 * @returns {string}
 */
export function sanitizeZipEntryName(name) {
  const raw = typeof name === 'string' ? name : '';
  // Strip path separators, drive prefixes, and control characters
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[\\/]+/g, '_')
    .replace(/^\.+$/, '')
    .replace(/^_+/, '')
    .trim();
  return cleaned || 'file';
}

/**
 * Split filename into base and extension (preserving dotfiles like .gitignore)
 * @param {string} filename
 * @returns {{ base: string, ext: string }}
 */
function splitFilename(filename) {
  const lastDot = filename.lastIndexOf('.');
  if (lastDot <= 0) {
    return { base: filename, ext: '' };
  }
  return {
    base: filename.slice(0, lastDot),
    ext: filename.slice(lastDot)
  };
}

/**
 * Deduplicate a filename against a set of already-used lowercase names.
 * Examples: photo.jpg -> photo (1).jpg -> photo (2).jpg
 * @param {string} name
 * @param {Set<string>} usedLowerNames - mutated in place to record chosen name
 * @returns {string}
 */
export function deduplicateFilename(name, usedLowerNames) {
  const safeName = sanitizeZipEntryName(name);
  if (!usedLowerNames.has(safeName.toLowerCase())) {
    usedLowerNames.add(safeName.toLowerCase());
    return safeName;
  }

  const { base, ext } = splitFilename(safeName);
  let counter = 1;
  while (true) {
    const candidate = `${base} (${counter})${ext}`;
    const key = candidate.toLowerCase();
    if (!usedLowerNames.has(key)) {
      usedLowerNames.add(key);
      return candidate;
    }
    counter++;
  }
}

/**
 * Encode a JS Date into MS-DOS 16-bit time & date fields
 * @param {Date} date
 * @returns {{ dosTime: number, dosDate: number }}
 */
function toDosDateTime(date) {
  const year = Math.max(1980, Math.min(2107, date.getFullYear()));
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);

  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

/**
 * Build a 30-byte Local File Header + UTF-8 filename
 */
function buildLocalFileHeader({ nameBytes, crc, size, dosTime, dosDate }) {
  const header = new Uint8Array(30 + nameBytes.length);
  const view = new DataView(header.buffer);

  view.setUint32(0, LOCAL_FILE_HEADER_SIG, true);
  view.setUint16(4, ZIP_VERSION_NEEDED, true);
  view.setUint16(6, ZIP_UTF8_FLAG, true);
  view.setUint16(8, ZIP_METHOD_STORE, true);
  view.setUint16(10, dosTime, true);
  view.setUint16(12, dosDate, true);
  view.setUint32(14, crc, true);
  view.setUint32(18, size, true); // compressed size (STORE == uncompressed)
  view.setUint32(22, size, true); // uncompressed size
  view.setUint16(26, nameBytes.length, true);
  view.setUint16(28, 0, true); // extra field length
  header.set(nameBytes, 30);

  return header;
}

/**
 * Build a 46-byte Central Directory File Header + UTF-8 filename
 */
function buildCentralDirHeader({ nameBytes, crc, size, dosTime, dosDate, localHeaderOffset }) {
  const header = new Uint8Array(46 + nameBytes.length);
  const view = new DataView(header.buffer);

  view.setUint32(0, CENTRAL_DIR_HEADER_SIG, true);
  view.setUint16(4, ZIP_VERSION_MADE_BY, true);
  view.setUint16(6, ZIP_VERSION_NEEDED, true);
  view.setUint16(8, ZIP_UTF8_FLAG, true);
  view.setUint16(10, ZIP_METHOD_STORE, true);
  view.setUint16(12, dosTime, true);
  view.setUint16(14, dosDate, true);
  view.setUint32(16, crc, true);
  view.setUint32(20, size, true);
  view.setUint32(24, size, true);
  view.setUint16(28, nameBytes.length, true);
  view.setUint16(30, 0, true); // extra field length
  view.setUint16(32, 0, true); // file comment length
  view.setUint16(34, 0, true); // disk number start
  view.setUint16(36, 0, true); // internal file attributes
  view.setUint32(38, 0, true); // external file attributes
  view.setUint32(42, localHeaderOffset, true);
  header.set(nameBytes, 46);

  return header;
}

/**
 * Build a 22-byte End of Central Directory Record
 */
function buildEocdRecord({ entryCount, centralDirSize, centralDirOffset }) {
  const record = new Uint8Array(22);
  const view = new DataView(record.buffer);

  view.setUint32(0, EOCD_SIG, true);
  view.setUint16(4, 0, true); // disk number
  view.setUint16(6, 0, true); // disk with central dir
  view.setUint16(8, entryCount, true);
  view.setUint16(10, entryCount, true);
  view.setUint32(12, centralDirSize, true);
  view.setUint32(16, centralDirOffset, true);
  view.setUint16(20, 0, true); // comment length

  return record;
}

/**
 * Create a store-only (uncompressed, method 0) ZIP archive Blob from received files.
 *
 * @param {Array<{ name: string, blob: Blob|Uint8Array|ArrayBuffer }>} files
 * @param {Object} [options]
 * @param {number} [options.maxTotalBytes] - Optional safe memory limit; throws ZIP_TOO_LARGE if exceeded
 * @param {string} [options.archiveName] - Optional output filename (default: CloudDrop-<N>-files.zip)
 * @param {Date} [options.timestamp] - Optional timestamp for DOS header fields
 * @returns {Promise<{ blob: Blob, fileName: string, totalSize: number, entries: Array<{ originalName: string, archiveName: string, size: number }> }>}
 */
export async function createStoreZip(files, options = {}) {
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error('ZIP archive requires at least one file');
  }
  if (files.length > MAX_ZIP32_ENTRIES) {
    throw new Error(ERROR_CODES.ZIP_TOO_LARGE);
  }

  const maxTotalBytes = options.maxTotalBytes;
  let declaredTotalBytes = 0;
  for (const f of files) {
    const data = f?.blob;
    const len = data instanceof Uint8Array
      ? data.byteLength
      : data instanceof ArrayBuffer
        ? data.byteLength
        : (typeof data?.size === 'number' ? data.size : 0);
    declaredTotalBytes += len;
  }

  if (typeof maxTotalBytes === 'number' && maxTotalBytes > 0 && declaredTotalBytes > maxTotalBytes) {
    throw new Error(ERROR_CODES.ZIP_TOO_LARGE);
  }

  const { dosTime, dosDate } = toDosDateTime(options.timestamp instanceof Date ? options.timestamp : new Date());
  const usedNames = new Set();
  const bodyParts = [];
  const centralDirParts = [];
  const manifest = [];

  let offset = 0;

  for (const item of files) {
    const originalName = item?.name || 'file';
    const archiveName = deduplicateFilename(originalName, usedNames);
    const nameBytes = textEncoder.encode(archiveName);

    const { crc, size, part } = await measureEntryData(item.blob);

    if (offset + 30 + nameBytes.length + size > MAX_ZIP32_SIZE) {
      throw new Error(ERROR_CODES.ZIP_TOO_LARGE);
    }

    const localHeader = buildLocalFileHeader({ nameBytes, crc, size, dosTime, dosDate });
    const centralHeader = buildCentralDirHeader({
      nameBytes,
      crc,
      size,
      dosTime,
      dosDate,
      localHeaderOffset: offset
    });

    bodyParts.push(localHeader, part);
    centralDirParts.push(centralHeader);
    manifest.push({ originalName, archiveName, size });

    offset += localHeader.byteLength + size;
  }

  const centralDirOffset = offset;
  let centralDirSize = 0;
  for (const cd of centralDirParts) {
    centralDirSize += cd.byteLength;
  }

  if (centralDirOffset + centralDirSize + 22 > MAX_ZIP32_SIZE) {
    throw new Error(ERROR_CODES.ZIP_TOO_LARGE);
  }

  const eocd = buildEocdRecord({
    entryCount: manifest.length,
    centralDirSize,
    centralDirOffset
  });

  const blob = new Blob([...bodyParts, ...centralDirParts, eocd], { type: 'application/zip' });
  const fileName = options.archiveName || `CloudDrop-${manifest.length}-files.zip`;

  return {
    blob,
    fileName,
    totalSize: blob.size,
    entries: manifest
  };
}
