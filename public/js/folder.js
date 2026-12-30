/**
 * CloudDrop - Recursive Folder Transfer Utilities & Store-Mode ZIP Writer
 * Zero-dependency vanilla JS module for path sanitization, recursive drop traversal,
 * folder batch collection, and uncompressed (STORE) ZIP archive assembly.
 */

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/g;
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:$/;

/**
 * Sanitize a relative file path to prevent path traversal and invalid archive entries.
 * Strips null bytes/control characters, normalizes backslashes, removes drive letters,
 * leading slashes, '.' and '..' segments.
 *
 * @param {unknown} rawPath
 * @returns {string} Safe POSIX-style relative path (or '' if empty/invalid)
 */
export function sanitizeRelativePath(rawPath) {
  if (typeof rawPath !== 'string') return '';

  const cleaned = rawPath
    .replace(CONTROL_CHARS_RE, '')
    .replace(/\\/g, '/')
    .trim();

  if (!cleaned) return '';

  const rawSegments = cleaned.split('/');
  const safeSegments = [];

  for (let i = 0; i < rawSegments.length; i++) {
    const seg = rawSegments[i].trim();
    if (!seg || seg === '.' || seg === '..') continue;
    // Strip Windows drive prefix like "C:" if it appears as the leading segment
    if (safeSegments.length === 0 && WINDOWS_DRIVE_RE.test(seg)) continue;
    safeSegments.push(seg);
  }

  return safeSegments.join('/');
}

/**
 * Sanitize a root folder name into a single safe directory/archive base name.
 *
 * @param {unknown} rawName
 * @param {string} [fallback='folder']
 * @returns {string}
 */
export function sanitizeFolderName(rawName, fallback = 'folder') {
  const sanitized = sanitizeRelativePath(rawName);
  if (!sanitized) return fallback;
  const firstSegment = sanitized.split('/')[0];
  return firstSegment || fallback;
}

/**
 * Attach a sanitized relativePath onto a File object without mutating read-only webkitRelativePath.
 *
 * @param {File} file
 * @param {string} relativePath
 * @returns {File}
 */
export function attachRelativePath(file, relativePath) {
  if (!file) return file;
  const safe = sanitizeRelativePath(relativePath);
  if (safe) {
    try {
      Object.defineProperty(file, '_relativePath', {
        value: safe,
        configurable: true,
        writable: true,
        enumerable: false
      });
    } catch {
      file._relativePath = safe;
    }
  }
  return file;
}

/**
 * Read the sanitized relative path for a File (or file metadata object).
 *
 * @param {File | { _relativePath?: string, webkitRelativePath?: string, relativePath?: string }} file
 * @returns {string}
 */
export function getFileRelativePath(file) {
  if (!file) return '';
  const raw = file._relativePath || file.relativePath || file.webkitRelativePath || '';
  return sanitizeRelativePath(raw);
}

/**
 * Extract the common root folder name from a list of files/metadata entries.
 * Returns null if no entry has a relativePath (i.e. flat file selection).
 *
 * @param {Array<{ relativePath?: string, _relativePath?: string, webkitRelativePath?: string }>} entries
 * @returns {string | null}
 */
export function extractRootFolder(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return null;

  const rootCandidates = new Set();
  let hasAnyRelativePath = false;

  for (const entry of entries) {
    const rel = getFileRelativePath(entry);
    if (!rel) continue;
    hasAnyRelativePath = true;
    const parts = rel.split('/');
    if (parts.length >= 2 && parts[0]) {
      rootCandidates.add(parts[0]);
    }
  }

  if (!hasAnyRelativePath) return null;
  if (rootCandidates.size === 1) {
    return sanitizeFolderName(Array.from(rootCandidates)[0]);
  }
  // Mixed multiple root folders or folders + loose files
  return 'shared-folder';
}

/**
 * Strip the redundant leading "<rootFolder>/" prefix from a relative path for clean UI display.
 *
 * @param {string} relativePath
 * @param {string | null} rootFolder
 * @returns {string}
 */
export function formatDisplayRelativePath(relativePath, rootFolder) {
  const safePath = sanitizeRelativePath(relativePath);
  if (!safePath) return '';
  if (rootFolder) {
    const prefix = `${sanitizeFolderName(rootFolder)}/`;
    if (safePath.startsWith(prefix) && safePath.length > prefix.length) {
      return safePath.slice(prefix.length);
    }
  }
  return safePath;
}

/**
 * Count unique nested subfolders across a list of folder entries (relative to rootFolder).
 *
 * @param {Array<{ relativePath?: string }>} entries
 * @param {string | null} rootFolder
 * @returns {number}
 */
export function countSubfolders(entries, rootFolder) {
  if (!Array.isArray(entries)) return 0;
  const dirs = new Set();
  for (const entry of entries) {
    const displayPath = formatDisplayRelativePath(entry.relativePath || '', rootFolder);
    const slashIdx = displayPath.lastIndexOf('/');
    if (slashIdx > 0) {
      dirs.add(displayPath.slice(0, slashIdx));
    }
  }
  return dirs.size;
}

/**
 * Read all child entries from a FileSystemDirectoryEntry, looping readEntries()
 * until an empty batch is returned (browsers cap each call at ~100 entries).
 *
 * @param {FileSystemDirectoryEntry} dirEntry
 * @returns {Promise<FileSystemEntry[]>}
 */
function readAllDirectoryEntries(dirEntry) {
  return new Promise((resolve, reject) => {
    const reader = dirEntry.createReader();
    const allEntries = [];

    const readBatch = () => {
      reader.readEntries(
        (batch) => {
          if (!batch || batch.length === 0) {
            resolve(allEntries);
          } else {
            allEntries.push(...batch);
            readBatch();
          }
        },
        (err) => reject(err)
      );
    };

    readBatch();
  });
}

/**
 * Recursively traverse a FileSystemEntry (file or directory) and collect File objects.
 * Files inside directories receive a sanitized `_relativePath`; loose top-level files
 * keep an empty `_relativePath` so single-file and flat multi-file flows remain unchanged.
 *
 * @param {FileSystemEntry} entry
 * @param {string} parentPath
 * @param {boolean} insideDirectory
 * @returns {Promise<File[]>}
 */
async function scanEntry(entry, parentPath = '', insideDirectory = false) {
  if (!entry) return [];

  if (entry.isFile) {
    return new Promise((resolve) => {
      entry.file(
        (file) => {
          if (insideDirectory) {
            const rawFull = entry.fullPath || (parentPath ? `${parentPath}/${file.name}` : file.name);
            attachRelativePath(file, rawFull);
          }
          resolve([file]);
        },
        () => resolve([])
      );
    });
  }

  if (entry.isDirectory) {
    const dirName = entry.name || '';
    const nextParent = parentPath ? `${parentPath}/${dirName}` : dirName;
    let children = [];
    try {
      children = await readAllDirectoryEntries(entry);
    } catch {
      return [];
    }
    const collected = [];
    for (const child of children) {
      const nested = await scanEntry(child, nextParent, true);
      collected.push(...nested);
    }
    return collected;
  }

  return [];
}

/**
 * Extract files (recursively traversing dropped folders via webkitGetAsEntry)
 * from a DragEvent's DataTransfer object.
 *
 * NOTE: Synchronously captures all webkitGetAsEntry() handles before any await,
 * because browsers clear DataTransferItemList after the synchronous drop tick.
 *
 * @param {DataTransfer | null | undefined} dataTransfer
 * @returns {Promise<{ files: File[], hadDirectory: boolean }>}
 */
export async function extractDroppedFiles(dataTransfer) {
  if (!dataTransfer) return { files: [], hadDirectory: false };

  const items = dataTransfer.items ? Array.from(dataTransfer.items) : [];
  const entries = [];
  let supportsEntries = false;
  let hadDirectory = false;

  for (const item of items) {
    if (item && item.kind === 'file') {
      const getter = typeof item.webkitGetAsEntry === 'function'
        ? () => item.webkitGetAsEntry()
        : (typeof item.getAsEntry === 'function' ? () => item.getAsEntry() : null);

      if (getter) {
        supportsEntries = true;
        const entry = getter();
        if (entry) {
          if (entry.isDirectory) hadDirectory = true;
          entries.push(entry);
        }
      }
    }
  }

  if (supportsEntries && entries.length > 0) {
    const files = [];
    for (const entry of entries) {
      const scanned = await scanEntry(entry, '', false);
      files.push(...scanned);
    }
    return { files, hadDirectory };
  }

  const fallbackFiles = dataTransfer.files ? Array.from(dataTransfer.files) : [];
  return { files: fallbackFiles, hadDirectory: false };
}

// ============================================================================
// Store-Mode ZIP Writer (Zero-Dependency, PKZIP APPNOTE Compliant)
// ============================================================================

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

/**
 * Compute standard IEEE 802.3 CRC-32 checksum over a Uint8Array.
 *
 * @param {Uint8Array} bytes
 * @returns {number} Unsigned 32-bit CRC
 */
export function computeCrc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Convert a timestamp (ms) into DOS time & date fields for ZIP headers.
 *
 * @param {number} timestampMs
 * @returns {{ dosTime: number, dosDate: number }}
 */
function toDosDateTime(timestampMs) {
  const d = new Date(timestampMs || Date.now());
  const year = Math.max(1980, Math.min(2107, d.getFullYear()));
  const dosTime =
    ((d.getHours() & 0x1f) << 11) |
    ((d.getMinutes() & 0x3f) << 5) |
    ((d.getSeconds() >> 1) & 0x1f);
  const dosDate =
    (((year - 1980) & 0x7f) << 9) |
    (((d.getMonth() + 1) & 0x0f) << 5) |
    (d.getDate() & 0x1f);
  return { dosTime, dosDate };
}

/**
 * Deduplicate sanitized archive paths so two entries never collide inside a ZIP.
 *
 * @param {string} basePath
 * @param {Set<string>} usedPaths
 * @returns {string}
 */
function deduplicatePath(basePath, usedPaths) {
  if (!usedPaths.has(basePath)) {
    usedPaths.add(basePath);
    return basePath;
  }
  const slashIdx = basePath.lastIndexOf('/');
  const dir = slashIdx >= 0 ? basePath.slice(0, slashIdx + 1) : '';
  const filename = slashIdx >= 0 ? basePath.slice(slashIdx + 1) : basePath;
  const dotIdx = filename.lastIndexOf('.');
  const stem = dotIdx > 0 ? filename.slice(0, dotIdx) : filename;
  const ext = dotIdx > 0 ? filename.slice(dotIdx) : '';

  let counter = 1;
  let candidate = `${dir}${stem} (${counter})${ext}`;
  while (usedPaths.has(candidate)) {
    counter++;
    candidate = `${dir}${stem} (${counter})${ext}`;
  }
  usedPaths.add(candidate);
  return candidate;
}

/**
 * Convert Blob / ArrayBuffer / Uint8Array to Uint8Array.
 *
 * @param {Blob | ArrayBuffer | Uint8Array} data
 * @returns {Promise<Uint8Array>}
 */
async function toUint8Array(data) {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (data && typeof data.arrayBuffer === 'function') {
    const buf = await data.arrayBuffer();
    return new Uint8Array(buf);
  }
  return new Uint8Array(0);
}

/**
 * Assemble an uncompressed (STORE, method 0) ZIP archive Blob from a list of entries.
 * Every entry path is sanitized before writing so extraction cannot trigger path traversal.
 *
 * @param {Array<{ path: string, data: Blob | ArrayBuffer | Uint8Array, lastModified?: number }>} entries
 * @returns {Promise<Blob>}
 */
export async function createStoreZip(entries) {
  const encoder = new TextEncoder();
  const localParts = [];
  const centralParts = [];
  const usedPaths = new Set();

  let offset = 0;
  let entryCount = 0;

  for (let i = 0; i < entries.length; i++) {
    const rawEntry = entries[i];
    if (!rawEntry) continue;

    const sanitized = sanitizeRelativePath(rawEntry.path) || `file-${i + 1}`;
    const entryPath = deduplicatePath(sanitized, usedPaths);
    const nameBytes = encoder.encode(entryPath);
    const fileBytes = await toUint8Array(rawEntry.data);
    const crc = computeCrc32(fileBytes);
    const size = fileBytes.length;
    const { dosTime, dosDate } = toDosDateTime(rawEntry.lastModified);

    // Local File Header (30 bytes + filename)
    const localHeader = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true); // Local file header signature
    lv.setUint16(4, 20, true);         // Version needed to extract (2.0)
    lv.setUint16(6, 0x0800, true);     // General purpose bit flag (UTF-8 filename)
    lv.setUint16(8, 0, true);          // Compression method: 0 (STORE)
    lv.setUint16(10, dosTime, true);   // Last mod file time
    lv.setUint16(12, dosDate, true);   // Last mod file date
    lv.setUint32(14, crc, true);       // CRC-32
    lv.setUint32(18, size, true);      // Compressed size
    lv.setUint32(22, size, true);      // Uncompressed size
    lv.setUint16(26, nameBytes.length, true); // File name length
    lv.setUint16(28, 0, true);         // Extra field length
    localHeader.set(nameBytes, 30);

    // Central Directory File Header (46 bytes + filename)
    const centralHeader = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(centralHeader.buffer);
    cv.setUint32(0, 0x02014b50, true); // Central directory file header signature
    cv.setUint16(4, 20, true);         // Version made by
    cv.setUint16(6, 20, true);         // Version needed to extract
    cv.setUint16(8, 0x0800, true);     // General purpose bit flag (UTF-8 filename)
    cv.setUint16(10, 0, true);         // Compression method: 0 (STORE)
    cv.setUint16(12, dosTime, true);   // Last mod file time
    cv.setUint16(14, dosDate, true);   // Last mod file date
    cv.setUint32(16, crc, true);       // CRC-32
    cv.setUint32(20, size, true);      // Compressed size
    cv.setUint32(24, size, true);      // Uncompressed size
    cv.setUint16(28, nameBytes.length, true); // File name length
    cv.setUint16(30, 0, true);         // Extra field length
    cv.setUint16(32, 0, true);         // File comment length
    cv.setUint16(34, 0, true);         // Disk number start
    cv.setUint16(36, 0, true);         // Internal file attributes
    cv.setUint32(38, 0, true);         // External file attributes
    cv.setUint32(42, offset, true);    // Relative offset of local header
    centralHeader.set(nameBytes, 46);

    localParts.push(localHeader, fileBytes);
    centralParts.push(centralHeader);

    offset += localHeader.length + fileBytes.length;
    entryCount++;
  }

  let centralSize = 0;
  for (const part of centralParts) {
    centralSize += part.length;
  }

  // End of Central Directory Record (22 bytes)
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);    // EOCD signature
  ev.setUint16(4, 0, true);             // Number of this disk
  ev.setUint16(6, 0, true);             // Disk where central directory starts
  ev.setUint16(8, entryCount, true);    // Entries on this disk
  ev.setUint16(10, entryCount, true);   // Total entries
  ev.setUint32(12, centralSize, true);  // Size of central directory
  ev.setUint32(16, offset, true);       // Offset of start of central directory
  ev.setUint16(20, 0, true);            // ZIP file comment length

  return new Blob([...localParts, ...centralParts, eocd], { type: 'application/zip' });
}

// ============================================================================
// Receiver-Side Folder Batch Collector
// ============================================================================

export class FolderBatchCollector {
  constructor() {
    /** @type {Map<string, { batchId: string, peerId: string, rootFolder: string, expectedCount: number, fileIds: Set<string>, receivedFiles: Array<{ path: string, data: Blob }> }>} */
    this.batches = new Map();
    /** @type {Map<string, { batchId: string, relativePath: string, name: string }>} */
    this.fileIndex = new Map();
  }

  /**
   * Register an accepted incoming folder batch.
   *
   * @param {{ batchId: string, peerId: string, rootFolder: string, files: Array<{ fileId: string, name: string, relativePath?: string }> }} params
   */
  registerBatch({ batchId, peerId, rootFolder, files }) {
    if (!batchId || !Array.isArray(files) || files.length === 0) return;

    const safeRoot = sanitizeFolderName(rootFolder, 'folder');
    const fileIds = new Set();

    for (const f of files) {
      if (!f || !f.fileId) continue;
      const safeRel = sanitizeRelativePath(f.relativePath) || sanitizeRelativePath(f.name) || 'file';
      fileIds.add(f.fileId);
      this.fileIndex.set(f.fileId, {
        batchId,
        relativePath: safeRel,
        name: f.name || safeRel
      });
    }

    if (fileIds.size === 0) return;

    this.batches.set(batchId, {
      batchId,
      peerId,
      rootFolder: safeRoot,
      expectedCount: fileIds.size,
      fileIds,
      receivedFiles: []
    });
  }

  /**
   * Check whether a received fileId belongs to an active folder batch.
   *
   * @param {string | undefined} fileId
   * @returns {boolean}
   */
  hasFile(fileId) {
    return Boolean(fileId && this.fileIndex.has(fileId));
  }

  /**
   * Record a completed file belonging to a folder batch.
   * Returns `{ handled: false }` if fileId is not part of a folder batch,
   * or `{ handled: true, done: boolean, batch }` otherwise.
   *
   * @param {string} fileId
   * @param {string} name
   * @param {Blob} blob
   */
  addReceivedFile(fileId, name, blob) {
    const entry = this.fileIndex.get(fileId);
    if (!entry) return { handled: false, done: false, batch: null };

    const batch = this.batches.get(entry.batchId);
    this.fileIndex.delete(fileId);
    if (!batch) return { handled: false, done: false, batch: null };

    batch.fileIds.delete(fileId);
    batch.receivedFiles.push({
      path: entry.relativePath || sanitizeRelativePath(name) || 'file',
      data: blob
    });

    if (batch.receivedFiles.length >= batch.expectedCount || batch.fileIds.size === 0) {
      this.batches.delete(batch.batchId);
      return { handled: true, done: true, batch };
    }

    return { handled: true, done: false, batch };
  }

  /**
   * Remove a batch by fileId (on transfer failure/cancel).
   *
   * @param {string | undefined} fileId
   */
  cancelByFileId(fileId) {
    if (!fileId) return;
    const entry = this.fileIndex.get(fileId);
    if (entry) {
      this._deleteBatch(entry.batchId);
      return;
    }
    if (this.batches.has(fileId)) {
      this._deleteBatch(fileId);
    }
  }

  /**
   * Remove all pending folder batches for a disconnected/cancelled peer.
   *
   * @param {string | undefined} peerId
   */
  cancelByPeer(peerId) {
    if (!peerId) return;
    for (const [batchId, batch] of Array.from(this.batches.entries())) {
      if (batch.peerId === peerId) {
        this._deleteBatch(batchId);
      }
    }
  }

  _deleteBatch(batchId) {
    const batch = this.batches.get(batchId);
    if (!batch) return;
    for (const fid of batch.fileIds) {
      this.fileIndex.delete(fid);
    }
    this.batches.delete(batchId);
  }
}
