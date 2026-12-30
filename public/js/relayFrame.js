/**
 * CloudDrop - Compact binary WebSocket relay frame codec
 *
 * Wire format (relay chunk frame):
 *   [0]                         versionType: (version << 4) | frameType  (0x11 = v1 chunk)
 *   [1]                         flags: bit 0 (0x01) = retry
 *   [2]                         peerIdLen (uint8, 1..128)
 *   [3 .. 3+peerIdLen-1]        peerId UTF-8 bytes (targetPeerId C->S, fromPeerId S->C)
 *   [3+peerIdLen]               fileIdLen (uint8, 1..128)
 *   [4+peerIdLen .. +fileIdLen] fileId UTF-8 bytes
 *   [next 4 bytes]              chunkIndex (uint32, big-endian)
 *   [remaining bytes]           raw encrypted chunk payload
 */

export const BINARY_RELAY_VERSION = 1;
export const BINARY_FRAME_TYPE_CHUNK = 1;
export const BINARY_HEADER_CHUNK = (BINARY_RELAY_VERSION << 4) | BINARY_FRAME_TYPE_CHUNK;
export const BINARY_FLAG_RETRY = 0x01;
export const MAX_BINARY_ID_LENGTH = 128;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/**
 * Encode an encrypted relay chunk into a compact binary WebSocket frame.
 * @param {object} params
 * @param {string} params.peerId - Target peer ID (client -> server) or sender peer ID
 * @param {string} params.fileId - Transfer file ID
 * @param {number} params.chunkIndex - Zero-based chunk index (uint32)
 * @param {ArrayBuffer|ArrayBufferView} params.payload - Raw encrypted chunk bytes
 * @param {boolean} [params.retry=false] - Whether this chunk is a retransmission
 * @returns {ArrayBuffer}
 */
export function encodeBinaryRelayChunk({ peerId, fileId, chunkIndex, payload, retry = false }) {
  if (typeof peerId !== 'string' || !peerId) {
    throw new RangeError('Invalid peerId for binary relay frame');
  }
  if (typeof fileId !== 'string' || !fileId) {
    throw new RangeError('Invalid fileId for binary relay frame');
  }
  if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex > 0xffffffff) {
    throw new RangeError('Invalid chunkIndex for binary relay frame');
  }

  const peerIdBytes = textEncoder.encode(peerId);
  const fileIdBytes = textEncoder.encode(fileId);
  if (peerIdBytes.byteLength === 0 || peerIdBytes.byteLength > MAX_BINARY_ID_LENGTH) {
    throw new RangeError(`peerId length out of range: ${peerIdBytes.byteLength}`);
  }
  if (fileIdBytes.byteLength === 0 || fileIdBytes.byteLength > MAX_BINARY_ID_LENGTH) {
    throw new RangeError(`fileId length out of range: ${fileIdBytes.byteLength}`);
  }

  let payloadBytes;
  if (payload instanceof ArrayBuffer) {
    payloadBytes = new Uint8Array(payload);
  } else if (ArrayBuffer.isView(payload)) {
    payloadBytes = new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength);
  } else {
    throw new TypeError('Invalid payload for binary relay frame');
  }

  const headerLength = 1 + 1 + 1 + peerIdBytes.byteLength + 1 + fileIdBytes.byteLength + 4;
  const frame = new Uint8Array(headerLength + payloadBytes.byteLength);
  const view = new DataView(frame.buffer);

  let offset = 0;
  frame[offset++] = BINARY_HEADER_CHUNK;
  frame[offset++] = retry ? BINARY_FLAG_RETRY : 0;
  frame[offset++] = peerIdBytes.byteLength;
  frame.set(peerIdBytes, offset);
  offset += peerIdBytes.byteLength;

  frame[offset++] = fileIdBytes.byteLength;
  frame.set(fileIdBytes, offset);
  offset += fileIdBytes.byteLength;

  view.setUint32(offset, chunkIndex, false);
  offset += 4;

  frame.set(payloadBytes, offset);
  return frame.buffer;
}

/**
 * Decode a binary WebSocket relay chunk frame.
 * Returns null if the frame is malformed or has an unsupported version/type.
 * @param {ArrayBuffer|ArrayBufferView} input
 * @returns {{
 *   version: number,
 *   frameType: number,
 *   flags: number,
 *   retry: boolean,
 *   peerId: string,
 *   fileId: string,
 *   chunkIndex: number,
 *   payload: ArrayBuffer,
 * } | null}
 */
export function decodeBinaryRelayChunk(input) {
  let buffer;
  let byteOffset = 0;
  let byteLength = 0;

  if (input instanceof ArrayBuffer) {
    buffer = input;
    byteLength = input.byteLength;
  } else if (ArrayBuffer.isView(input)) {
    buffer = input.buffer;
    byteOffset = input.byteOffset;
    byteLength = input.byteLength;
  } else {
    return null;
  }

  // Minimum header: versionType(1) + flags(1) + peerIdLen(1) + peerId(>=1) + fileIdLen(1) + fileId(>=1) + chunkIndex(4) = 10
  if (byteLength < 10) return null;

  const bytes = new Uint8Array(buffer, byteOffset, byteLength);
  const versionType = bytes[0];
  if (versionType !== BINARY_HEADER_CHUNK) return null;

  const version = (versionType >> 4) & 0x0f;
  const frameType = versionType & 0x0f;
  const flags = bytes[1];
  const retry = (flags & BINARY_FLAG_RETRY) !== 0;

  const peerIdLen = bytes[2];
  if (peerIdLen === 0 || peerIdLen > MAX_BINARY_ID_LENGTH) return null;

  const fileIdLenOffset = 3 + peerIdLen;
  if (fileIdLenOffset >= byteLength) return null;

  const fileIdLen = bytes[fileIdLenOffset];
  if (fileIdLen === 0 || fileIdLen > MAX_BINARY_ID_LENGTH) return null;

  const chunkIndexOffset = fileIdLenOffset + 1 + fileIdLen;
  const payloadOffset = chunkIndexOffset + 4;
  if (payloadOffset > byteLength) return null;

  const peerId = textDecoder.decode(bytes.subarray(3, fileIdLenOffset));
  const fileId = textDecoder.decode(bytes.subarray(fileIdLenOffset + 1, chunkIndexOffset));
  const view = new DataView(buffer, byteOffset, byteLength);
  const chunkIndex = view.getUint32(chunkIndexOffset, false);
  const payload = buffer.slice(byteOffset + payloadOffset, byteOffset + byteLength);

  return {
    version,
    frameType,
    flags,
    retry,
    peerId,
    fileId,
    chunkIndex,
    payload,
  };
}
