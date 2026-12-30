/**
 * CloudDrop - 基础测试套件（node --test）
 * 覆盖：房间 ID 生成（IP 网段哈希）、IPv6 展开、错误码常量、SAS 安全码
 * Room Durable Object 的协议测试后续用 @cloudflare/vitest-pool-workers 补充
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

// src/index.ts 是 TS，用正则抽取纯逻辑不可靠；这里直接针对其行为规范做等价实现验证太弱。
// 实际方案：通过 tsx/tsc 编译后测试。为保持零依赖，此处测试可直接消费的 ESM 模块。
import { ERROR_CODES, ROOM, RELAY } from '../public/js/config.js';
import {
  CryptoManager,
  ECDH_KEY_SIGNATURE_DOMAIN,
  buildEcdhKeySignaturePayload,
  cryptoManager,
} from '../public/js/crypto.js';
import { WebRTCManager } from '../public/js/webrtc.js';

test('ERROR_CODES 常量完整', () => {
  const required = [
    'FILE_DECLINED',
    'FILE_TIMEOUT',
    'FILE_CANCELLED',
    'MESSAGE_TOO_LARGE',
    'TRANSFER_FAILED',
  ];
  for (const k of required) {
    assert.equal(typeof ERROR_CODES[k], 'string');
    assert.equal(ERROR_CODES[k], k); // 键值与常量一致，客户端跨模块可靠
  }
});

test('ROOM 房间号规则', () => {
  assert.equal(ROOM.CODE_LENGTH, 6);
  assert.match('ABC123', ROOM.CODE_PATTERN);
  assert.doesNotMatch('abc12', ROOM.CODE_PATTERN);
  assert.doesNotMatch('ABC1234', ROOM.CODE_PATTERN);
  assert.doesNotMatch('ABC 12', ROOM.CODE_PATTERN);
  // 排除易混淆字符
  for (const c of ['0', 'O', '1', 'I']) {
    assert.equal(ROOM.CODE_CHARS.includes(c), false);
  }
});

test('RELAY 配置合法性', () => {
  assert.ok(RELAY.WINDOW_SIZE > 0);
  assert.ok(RELAY.ACK_TIMEOUT > 0);
  assert.ok(
    RELAY.RETRANSMIT_GRACE >= RELAY.RETRANSMIT_WAIT * RELAY.RETRANSMIT_ROUNDS,
  );
});

test('SAS 快速码与完整验证：对称一致且格式正确', async () => {
  const a = cryptoManager;
  await a.generateKeyPair();
  // 生成两个独立密钥对模拟双方
  const kpB = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveKey', 'deriveBits'],
  );
  const pubB = await crypto.subtle.exportKey('spki', kpB.publicKey);
  const pubBB64 = a.arrayBufferToBase64(pubB);

  await a.importPeerPublicKey('peer-test', pubBB64);

  // 快速码：8 位十六进制（32 bit，仅提示用途），与完整验证同一摘要
  const quick = await a.computeSafetyCode('peer-test', 'PEERDEVKEY');
  assert.match(quick, /^[0-9A-F]{8}$/);

  // 完整验证：完整 64 hex 指纹（ECDH + 持久身份双绑定）
  const full = await a.computeFullVerification('peer-test', 'PEERDEVKEY');
  assert.equal(full.quick, quick);
  assert.match(full.fingerprint, /^[0-9A-F]{64}$/);

  // 安全词：6 个常用词（多语言词表，动态加载）
  const words = await a.computeSafetyWords('peer-test', 'PEERDEVKEY', 'zh');
  assert.equal(words.length, 6);
  const { SAS_WORDS } = await import('../public/js/sasWords.js');
  for (const w of words) assert.ok(SAS_WORDS.zh.includes(w));
  // 中文词必须是多字词（非 BIP39 单字）
  for (const w of words) assert.ok(w.length >= 2, `单字词: ${w}`);

  // 对称性：以 B 视角计算（ECDH 排序 + 身份排序后应一致）
  const pubA = await a.exportPublicKey();
  const myDevKey = await a.getDevicePublicKey();
  const ecdh = [pubA, pubBB64].sort().join('|');
  const identity = [myDevKey, 'PEERDEVKEY'].sort().join('|');
  const hash = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`${ecdh}||${identity}`),
  );
  const expected = Array.from(new Uint8Array(hash))
    .map((x) => x.toString(16).padStart(2, '0'))
    .join('')
    .toUpperCase();
  assert.equal(full.fingerprint, expected);

  // 身份绑定：替换 deviceKey 必须改变指纹（信令 MITM 换身份会被发现）
  const swapped = await a.computeFullVerification('peer-test', 'EVILDEVKEY');
  assert.notEqual(swapped.fingerprint, full.fingerprint);
  assert.notEqual(swapped.quick, full.quick);

  a.removePeer('peer-test');
});

test('安全词推导：多语言、确定性、词表范围', async () => {
  const { SAS_WORDS, wordsFromDigest } = await import(
    '../public/js/sasWords.js'
  );
  assert.equal(Object.keys(SAS_WORDS).length, 8);
  for (const lang of Object.keys(SAS_WORDS)) {
    assert.equal(SAS_WORDS[lang].length, 2048, lang);
    assert.equal(new Set(SAS_WORDS[lang]).size, 2048, lang);
  }
  // 中文词表（zh / zh-HK）全部必须为多字词（非 BIP39 单字）
  for (const lang of ['zh', 'zh-HK']) {
    for (const w of SAS_WORDS[lang]) {
      assert.ok(w.length >= 2, `单字词 (${lang}): ${w}`);
    }
  }

  const digest = new Uint8Array(32);
  for (let i = 0; i < 32; i++) digest[i] = (i * 37 + 11) & 0xff;
  const w1 = wordsFromDigest(digest, 6, 'zh');
  const w2 = wordsFromDigest(digest, 6, 'zh');
  assert.deepEqual(w1, w2); // 确定性
  assert.equal(w1.length, 6);
  for (const w of w1) assert.ok(SAS_WORDS.zh.includes(w));
  // 回退链：ar → en
  const ar = wordsFromDigest(digest, 6, 'ar');
  assert.deepEqual(ar, wordsFromDigest(digest, 6, 'en'));
  // zh-HK 用简中词表（多字词）
  const zhHK = wordsFromDigest(digest, 6, 'zh-HK');
  assert.deepEqual(zhHK, w1);
});

test('base64 往返一致（分块实现）', () => {
  const data = new Uint8Array(70000);
  for (let i = 0; i < data.length; i++) data[i] = i % 251;
  const b64 = cryptoManager.arrayBufferToBase64(data.buffer);
  const back = cryptoManager.base64ToArrayBuffer(b64);
  assert.deepEqual(new Uint8Array(back), data);
});

test('加密降级防护：密码房间缺 room 层被拒', async () => {
  const cm = cryptoManager;
  await cm.generateKeyPair();
  const kpB = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveKey', 'deriveBits'],
  );
  const pubB = await crypto.subtle.exportKey('spki', kpB.publicKey);
  await cm.importPeerPublicKey('peer-audit', cm.arrayBufferToBase64(pubB));
  await cm.setRoomPassword('testpassword', 'ROOM01');

  // 构造无 room 层的帧（模拟信令中间人注入）
  const plaintext = new TextEncoder().encode('injected');
  const { encrypted, iv } = await cm.encrypt('peer-audit', plaintext);
  const frame = new Uint8Array(1 + iv.length + encrypted.byteLength);
  frame[0] = 0; // roomIvLength = 0
  frame.set(iv, 1);
  frame.set(new Uint8Array(encrypted), 1 + iv.length);

  await assert.rejects(
    () => cm.decryptChunk('peer-audit', frame.buffer),
    /room encryption layer/i,
  );

  cm.clearRoomPassword();
  cm.removePeer('peer-audit');
});

test('AAD 绑定：分块元数据不符时解密失败（防换序/替换）', async () => {
  const cm = cryptoManager;
  await cm.generateKeyPair();
  const kpB = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveKey', 'deriveBits'],
  );
  const pubB = await crypto.subtle.exportKey('spki', kpB.publicKey);
  await cm.importPeerPublicKey('peer-aad', cm.arrayBufferToBase64(pubB));

  const enc = await cm.encryptChunk(
    'peer-aad',
    new TextEncoder().encode('chunk-data'),
    'fid:0:2',
  );

  // 错误 AAD（模拟换序分块）解密必须失败
  await assert.rejects(() => cm.decryptChunk('peer-aad', enc, 'fid:1:2'));

  // 正确 AAD 解密成功
  const dec = await cm.decryptChunk('peer-aad', enc, 'fid:0:2');
  assert.equal(new TextDecoder().decode(dec), 'chunk-data');

  cm.removePeer('peer-aad');
});

test('密码房间双层分块加解密往返与双层 AAD 校验', async () => {
  const cm = cryptoManager;
  await cm.generateKeyPair();
  const kpB = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveKey', 'deriveBits'],
  );
  const pubB = await crypto.subtle.exportKey('spki', kpB.publicKey);
  await cm.importPeerPublicKey('peer-dual', cm.arrayBufferToBase64(pubB));
  await cm.setRoomPassword('room-secret', 'ROOM02');

  try {
    const payload = new Uint8Array(64 * 1024);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 17 + 3) & 0xff;
    const aad = 'file-dual:3:10';

    const framed = await cm.encryptChunk('peer-dual', payload, aad);
    const decrypted = await cm.decryptChunk('peer-dual', framed, aad);
    assert.deepEqual(new Uint8Array(decrypted), payload);

    // 外层（peer ECDH 层）AAD 不符时必须拒绝
    await assert.rejects(() =>
      cm.decryptChunk('peer-dual', framed, 'file-dual:4:10'),
    );

    // 内层（room 层）AAD 不符时也必须拒绝：用不同 AAD 加密 room 层，再用期望 AAD 封装外层
    const { encrypted: roomEnc, iv: roomIv } = await cm.encryptWithRoomKey(
      payload,
      'file-dual:0:10',
    );
    const { encrypted: peerEnc, iv: peerIv } = await cm.encrypt(
      'peer-dual',
      roomEnc,
      aad,
    );
    const forged = new Uint8Array(
      1 + roomIv.length + peerIv.length + peerEnc.byteLength,
    );
    forged[0] = roomIv.length;
    forged.set(roomIv, 1);
    forged.set(peerIv, 1 + roomIv.length);
    forged.set(new Uint8Array(peerEnc), 1 + roomIv.length + peerIv.length);

    await assert.rejects(() =>
      cm.decryptChunk('peer-dual', forged.buffer, aad),
    );
  } finally {
    cm.clearRoomPassword();
    cm.removePeer('peer-dual');
  }
});

test('decryptChunk 支持非零 byteOffset 的 Uint8Array 视图且零拷贝传递', async () => {
  const cm = cryptoManager;
  await cm.generateKeyPair();
  const kpB = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveKey', 'deriveBits'],
  );
  const pubB = await crypto.subtle.exportKey('spki', kpB.publicKey);
  await cm.importPeerPublicKey('peer-offset', cm.arrayBufferToBase64(pubB));

  const checkWithOffset = async (aad) => {
    const plaintext = new TextEncoder().encode('offset-view-payload');
    const framed = new Uint8Array(
      await cm.encryptChunk('peer-offset', plaintext, aad),
    );

    // 在前后添加填充字节，构造非零 byteOffset 且短于 backing buffer 的视图
    const prefixLen = 19;
    const suffixLen = 23;
    const backing = new Uint8Array(prefixLen + framed.byteLength + suffixLen);
    backing.fill(0xaa);
    backing.set(framed, prefixLen);
    const slicedView = backing.subarray(
      prefixLen,
      prefixLen + framed.byteLength,
    );
    assert.equal(slicedView.byteOffset, prefixLen);
    assert.equal(slicedView.byteLength, framed.byteLength);

    // 验证 decryptChunk 传入底层 decrypt 的是共享同一 backing buffer 的零拷贝视图
    const origDecrypt = cm.decrypt.bind(cm);
    let capturedCiphertext = null;
    let capturedPeerIv = null;
    cm.decrypt = async (peerId, encryptedData, iv, additionalData) => {
      capturedCiphertext = encryptedData;
      capturedPeerIv = iv;
      return origDecrypt(peerId, encryptedData, iv, additionalData);
    };

    try {
      const dec = await cm.decryptChunk('peer-offset', slicedView, aad);
      assert.equal(new TextDecoder().decode(dec), 'offset-view-payload');
      assert.ok(ArrayBuffer.isView(capturedCiphertext));
      assert.equal(capturedCiphertext.buffer, backing.buffer);
      assert.equal(capturedPeerIv.buffer, backing.buffer);
    } finally {
      cm.decrypt = origDecrypt;
    }
  };

  try {
    // 单层（无房间密码）
    await checkWithOffset('fid-offset:0:1');
    // 双层（有房间密码）
    await cm.setRoomPassword('offset-pass', 'ROOM03');
    await checkWithOffset('fid-offset:1:2');
  } finally {
    cm.clearRoomPassword();
    cm.removePeer('peer-offset');
  }
});

test('encryptChunk / decryptChunk 正确处理空字符串、省略、null 与 BufferSource AAD', async () => {
  const cm = cryptoManager;
  await cm.generateKeyPair();
  const kpB = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveKey', 'deriveBits'],
  );
  const pubB = await crypto.subtle.exportKey('spki', kpB.publicKey);
  await cm.importPeerPublicKey('peer-aad-edge', cm.arrayBufferToBase64(pubB));
  await cm.setRoomPassword('edge-pass', 'ROOM04');

  try {
    const plaintext = new TextEncoder().encode('aad-edge-cases');

    // 省略 AAD（undefined）与 null AAD 互通，且不传 additionalData（Safari 兼容）
    const encUndefined = await cm.encryptChunk('peer-aad-edge', plaintext);
    const decUndefined = await cm.decryptChunk('peer-aad-edge', encUndefined);
    assert.equal(new TextDecoder().decode(decUndefined), 'aad-edge-cases');
    const decNull = await cm.decryptChunk('peer-aad-edge', encUndefined, null);
    assert.equal(new TextDecoder().decode(decNull), 'aad-edge-cases');

    // 空字符串 AAD（''）
    const encEmpty = await cm.encryptChunk('peer-aad-edge', plaintext, '');
    const decEmpty = await cm.decryptChunk('peer-aad-edge', encEmpty, '');
    assert.equal(new TextDecoder().decode(decEmpty), 'aad-edge-cases');

    // BufferSource（Uint8Array）AAD 与等价字符串 AAD 互通
    const aadStr = 'fid-bytes:0:1';
    const aadBytes = new TextEncoder().encode(aadStr);
    const encStr = await cm.encryptChunk('peer-aad-edge', plaintext, aadStr);
    const decBytes = await cm.decryptChunk('peer-aad-edge', encStr, aadBytes);
    assert.equal(new TextDecoder().decode(decBytes), 'aad-edge-cases');
  } finally {
    cm.clearRoomPassword();
    cm.removePeer('peer-aad-edge');
  }
});

test('buildEcdhKeySignaturePayload 域分隔且对非法输入 fail-closed', () => {
  assert.equal(
    buildEcdhKeySignaturePayload('ROOM42', 'peer-A', 'PUBKEY_B64'),
    `${ECDH_KEY_SIGNATURE_DOMAIN}:ROOM42:peer-A:PUBKEY_B64`,
  );
  assert.equal(buildEcdhKeySignaturePayload('', 'peer-A', 'PUBKEY_B64'), null);
  assert.equal(buildEcdhKeySignaturePayload('ROOM42', '', 'PUBKEY_B64'), null);
  assert.equal(buildEcdhKeySignaturePayload('ROOM42', 'peer-A', ''), null);
  assert.equal(
    buildEcdhKeySignaturePayload('ROOM:42', 'peer-A', 'PUBKEY_B64'),
    null,
  );
  assert.equal(
    buildEcdhKeySignaturePayload('ROOM42', 'peer:A', 'PUBKEY_B64'),
    null,
  );
  assert.equal(
    buildEcdhKeySignaturePayload('ROOM42', 'peer-A', 'PUB:KEY'),
    null,
  );
  assert.equal(
    buildEcdhKeySignaturePayload(null, 'peer-A', 'PUBKEY_B64'),
    null,
  );
});

test('CryptoManager 临时 ECDH 公钥签名验证与防静默覆盖', async () => {
  const peerA = new CryptoManager();
  const peerB = new CryptoManager();
  const peerB2 = new CryptoManager();

  const roomCode = 'SIGN01';
  const peerBId = 'peer-B';
  const deviceKeyB = await peerB.getDevicePublicKey();
  const otherDeviceKey = await peerB2.getDevicePublicKey();
  const pubB1 = await peerB.exportPublicKey();
  const pubB2 = await peerB2.exportPublicKey();

  const sigB1 = await peerB.signEphemeralPublicKey(roomCode, peerBId, pubB1);

  // 有效签名通过
  assert.equal(
    await peerA.verifyEphemeralPublicKey(
      deviceKeyB,
      roomCode,
      peerBId,
      pubB1,
      sigB1,
    ),
    true,
  );

  // 错房间、错 peerId、错公钥、错 deviceKey、缺失或损坏签名全部拒绝
  assert.equal(
    await peerA.verifyEphemeralPublicKey(
      deviceKeyB,
      'OTHER1',
      peerBId,
      pubB1,
      sigB1,
    ),
    false,
  );
  assert.equal(
    await peerA.verifyEphemeralPublicKey(
      deviceKeyB,
      roomCode,
      'peer-OTHER',
      pubB1,
      sigB1,
    ),
    false,
  );
  assert.equal(
    await peerA.verifyEphemeralPublicKey(
      deviceKeyB,
      roomCode,
      peerBId,
      pubB2,
      sigB1,
    ),
    false,
  );
  assert.equal(
    await peerA.verifyEphemeralPublicKey(
      otherDeviceKey,
      roomCode,
      peerBId,
      pubB1,
      sigB1,
    ),
    false,
  );
  assert.equal(
    await peerA.verifyEphemeralPublicKey(
      deviceKeyB,
      roomCode,
      peerBId,
      pubB1,
      '',
    ),
    false,
  );
  assert.equal(
    await peerA.verifyEphemeralPublicKey(
      deviceKeyB,
      roomCode,
      peerBId,
      pubB1,
      'not-valid-base64!!!',
    ),
    false,
  );

  // 初次导入成功，重复导入相同公钥幂等
  const secret1 = await peerA.importPeerPublicKey(peerBId, pubB1);
  const secret1Again = await peerA.importPeerPublicKey(peerBId, pubB1);
  assert.equal(secret1Again, secret1);
  assert.equal(peerA.getPeerPublicKey(peerBId), pubB1);

  // 未显式 reset 时拒绝用不同公钥覆盖
  await assert.rejects(
    () => peerA.importPeerPublicKey(peerBId, pubB2),
    /Refusing to overwrite existing ECDH public key/,
  );
  assert.equal(peerA.getPeerPublicKey(peerBId), pubB1);
  assert.equal(peerA.sharedSecrets.get(peerBId), secret1);

  // 显式 reset: true 后允许替换
  const secret2 = await peerA.importPeerPublicKey(peerBId, pubB2, {
    reset: true,
  });
  assert.notEqual(secret2, secret1);
  assert.equal(peerA.getPeerPublicKey(peerBId), pubB2);
});

test('WebRTCManager handleKeyExchange 校验设备签名并阻断会话中密钥覆盖', async () => {
  const roomCode = 'KEX001';
  const peerAId = 'peer-A';
  const peerBId = 'peer-B';

  const cryptoA = new CryptoManager();
  const cryptoB = new CryptoManager();
  const cryptoAttacker = new CryptoManager();

  const deviceKeyA = await cryptoA.getDevicePublicKey();
  const deviceKeyB = await cryptoB.getDevicePublicKey();
  const pubB1 = await cryptoB.exportPublicKey();
  const pubAttacker = await cryptoAttacker.exportPublicKey();

  const sentByA = [];
  const webrtcA = new WebRTCManager(
    { send: (msg) => sentByA.push(msg) },
    {
      cryptoManager: cryptoA,
      roomCode,
      getPeerDeviceKey: (id) => (id === peerBId ? deviceKeyB : null),
    },
  );
  webrtcA.setMyPeerId(peerAId);

  const sentByB = [];
  const webrtcB = new WebRTCManager(
    { send: (msg) => sentByB.push(msg) },
    {
      cryptoManager: cryptoB,
      roomCode,
      getPeerDeviceKey: (id) => (id === peerAId ? deviceKeyA : null),
    },
  );
  webrtcB.setMyPeerId(peerBId);

  try {
    // 1. 缺少签名的 key-exchange 必须被拒绝
    await webrtcA.handleKeyExchange(peerBId, { publicKey: pubB1 });
    assert.equal(cryptoA.getPeerPublicKey(peerBId), null);
    assert.equal(sentByA.length, 0);

    // 2. 绑定到其他房间或 peerId 的签名必须被拒绝
    const wrongRoomSig = await cryptoB.signEphemeralPublicKey(
      'WRONG1',
      peerBId,
      pubB1,
    );
    await webrtcA.handleKeyExchange(peerBId, {
      publicKey: pubB1,
      publicKeySignature: wrongRoomSig,
    });
    assert.equal(cryptoA.getPeerPublicKey(peerBId), null);

    const wrongPeerSig = await cryptoB.signEphemeralPublicKey(
      roomCode,
      'peer-SPOOF',
      pubB1,
    );
    await webrtcA.handleKeyExchange(peerBId, {
      publicKey: pubB1,
      publicKeySignature: wrongPeerSig,
    });
    assert.equal(cryptoA.getPeerPublicKey(peerBId), null);

    // 3. 合法签名导入成功，并回发已签名的 key-exchange
    const validSigB1 = await cryptoB.signEphemeralPublicKey(
      roomCode,
      peerBId,
      pubB1,
    );
    await webrtcA.handleKeyExchange(peerBId, {
      publicKey: pubB1,
      publicKeySignature: validSigB1,
    });
    assert.equal(cryptoA.getPeerPublicKey(peerBId), pubB1);
    assert.equal(sentByA.length, 1);
    assert.equal(sentByA[0].type, 'key-exchange');
    assert.ok(sentByA[0].data.publicKeySignature);

    // B 校验 A 回发的签名后成功建立相同会话密钥
    await webrtcB.handleKeyExchange(peerAId, sentByA[0].data);
    assert.equal(
      cryptoB.getPeerPublicKey(peerAId),
      await cryptoA.exportPublicKey(),
    );
    const ct = await cryptoA.encryptText(peerBId, 'signed-ecdh-ok');
    assert.equal(await cryptoB.decryptText(peerAId, ct), 'signed-ecdh-ok');

    // 4. 会话中尝试覆盖（无论无签名还是新有效签名）都必须被拒绝，原密钥不变
    await webrtcA.handleKeyExchange(peerBId, { publicKey: pubAttacker });
    assert.equal(cryptoA.getPeerPublicKey(peerBId), pubB1);

    const signedNewKeyByB = await cryptoB.signEphemeralPublicKey(
      roomCode,
      peerBId,
      pubAttacker,
    );
    await webrtcA.handleKeyExchange(peerBId, {
      publicKey: pubAttacker,
      publicKeySignature: signedNewKeyByB,
    });
    assert.equal(cryptoA.getPeerPublicKey(peerBId), pubB1);
  } finally {
    webrtcA.destroy();
    webrtcB.destroy();
  }
});

test('WebRTCManager handleOffer / handleAnswer 拒绝无效签名与静默覆盖', async () => {
  const roomCode = 'P2P001';
  const peerAId = 'peer-A';
  const peerBId = 'peer-B';

  const cryptoA = new CryptoManager();
  const cryptoB = new CryptoManager();
  const cryptoEvil = new CryptoManager();

  const deviceKeyB = await cryptoB.getDevicePublicKey();
  const pubB = await cryptoB.exportPublicKey();
  const pubEvil = await cryptoEvil.exportPublicKey();

  const prevRTCSessionDescription = globalThis.RTCSessionDescription;
  globalThis.RTCSessionDescription = class MockRTCSessionDescription {
    constructor(init) {
      Object.assign(this, init);
    }
  };

  const sentByA = [];
  const webrtcA = new WebRTCManager(
    { send: (msg) => sentByA.push(msg) },
    {
      cryptoManager: cryptoA,
      roomCode,
      getPeerDeviceKey: (id) => (id === peerBId ? deviceKeyB : null),
    },
  );
  webrtcA.setMyPeerId(peerAId);

  let remoteDescSetCount = 0;
  const mockPc = {
    signalingState: 'stable',
    connectionState: 'new',
    remoteDescription: null,
    async setLocalDescription() {},
    async setRemoteDescription(desc) {
      remoteDescSetCount += 1;
      this.remoteDescription = desc;
    },
    async createAnswer() {
      return { type: 'answer', sdp: 'v=0-answer' };
    },
    close() {},
  };
  webrtcA.connections.set(peerBId, mockPc);

  try {
    // 1. handleOffer 拒绝无签名公钥（不设置 remoteDescription，不回发 answer）
    await webrtcA.handleOffer(peerBId, {
      sdp: { type: 'offer', sdp: 'v=0-offer' },
      publicKey: pubB,
    });
    assert.equal(cryptoA.getPeerPublicKey(peerBId), null);
    assert.equal(remoteDescSetCount, 0);
    assert.equal(sentByA.length, 0);

    // 2. handleOffer 接受合法签名并回发带签名的 answer
    const validSigB = await cryptoB.signEphemeralPublicKey(
      roomCode,
      peerBId,
      pubB,
    );
    await webrtcA.handleOffer(peerBId, {
      sdp: { type: 'offer', sdp: 'v=0-offer' },
      publicKey: pubB,
      publicKeySignature: validSigB,
    });
    assert.equal(cryptoA.getPeerPublicKey(peerBId), pubB);
    assert.equal(remoteDescSetCount, 1);
    assert.equal(sentByA.length, 1);
    assert.equal(sentByA[0].type, 'answer');
    assert.ok(sentByA[0].data.publicKeySignature);

    // 3. handleAnswer 拒绝会话中用不同公钥覆盖
    mockPc.signalingState = 'have-local-offer';
    const evilSig = await cryptoB.signEphemeralPublicKey(
      roomCode,
      peerBId,
      pubEvil,
    );
    await webrtcA.handleAnswer(peerBId, {
      sdp: { type: 'answer', sdp: 'v=0-evil-answer' },
      publicKey: pubEvil,
      publicKeySignature: evilSig,
    });
    assert.equal(cryptoA.getPeerPublicKey(peerBId), pubB);
    assert.equal(remoteDescSetCount, 1);
  } finally {
    webrtcA.destroy();
    globalThis.RTCSessionDescription = prevRTCSessionDescription;
  }
});

test('无 deviceKey 的旧版对端：首次导入后仍拒绝无签名重协商，断线清理后可重新导入', async () => {
  const peerLegacyId = 'peer-legacy';
  const cryptoLocal = new CryptoManager();
  const cryptoLegacy1 = new CryptoManager();
  const cryptoLegacy2 = new CryptoManager();

  const key1 = await cryptoLegacy1.exportPublicKey();
  const key2 = await cryptoLegacy2.exportPublicKey();

  const webrtc = new WebRTCManager(
    { send: () => {} },
    {
      cryptoManager: cryptoLocal,
      roomCode: 'LEG001',
      getPeerDeviceKey: () => null,
    },
  );
  webrtc.setMyPeerId('peer-local');

  try {
    // 首次允许导入
    await webrtc.handleKeyExchange(peerLegacyId, { publicKey: key1 });
    assert.equal(cryptoLocal.getPeerPublicKey(peerLegacyId), key1);

    // 建立后拒绝静默覆盖
    await webrtc.handleKeyExchange(peerLegacyId, { publicKey: key2 });
    assert.equal(cryptoLocal.getPeerPublicKey(peerLegacyId), key1);

    // 断线清理后允许新会话重新导入
    webrtc.closeConnection(peerLegacyId);
    assert.equal(cryptoLocal.getPeerPublicKey(peerLegacyId), null);
    await webrtc.handleKeyExchange(peerLegacyId, { publicKey: key2 });
    assert.equal(cryptoLocal.getPeerPublicKey(peerLegacyId), key2);
  } finally {
    webrtc.destroy();
  }
});
