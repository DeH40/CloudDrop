/**
 * CloudDrop - Security regression tests for identity challenge-response binding (CWE-294)
 *
 * Covers:
 * - Canonical domain-separated transcript builder (fail-closed on missing fields / delimiter injection)
 * - Legitimate challenge-response succeeds (with and without ECDH session keys)
 * - Challenge-reflection attack (peer A1/A2 reflecting V's challenge to T and replaying T's signature) fails
 * - ECDH key mismatch fails verification
 * - Server Room: normalizeDeviceKey, duplicate deviceKey rejection in handleJoin,
 *   self-addressed identity-challenge/response rejection and server-derived `from` in handleSignaling
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

import {
  CryptoManager,
  IDENTITY_CHALLENGE_DOMAIN,
  buildIdentityChallengeTranscript,
} from '../public/js/crypto.js';

// ---- Transpile and load src/room.ts for direct server Room tests ----
globalThis.WebSocketRequestResponsePair = class WebSocketRequestResponsePair {
  constructor(req, res) {
    this.request = req;
    this.response = res;
  }
};

const roomTsPath = fileURLToPath(new URL('../src/room.ts', import.meta.url));
const roomSource = readFileSync(roomTsPath, 'utf8');
const transpiled = ts.transpileModule(roomSource, {
  compilerOptions: {
    module: ts.ModuleKind.ESNext,
    target: ts.ScriptTarget.ES2022,
  },
}).outputText;

const roomModule = await import(
  `data:text/javascript;base64,${Buffer.from(transpiled, 'utf8').toString('base64')}`
);
const { Room, normalizeDeviceKey } = roomModule;

function createMockWebSocket() {
  let attachment = null;
  const sent = [];
  return {
    readyState: 1,
    sent,
    serializeAttachment(data) {
      attachment = structuredClone(data);
    },
    deserializeAttachment() {
      return attachment ? structuredClone(attachment) : null;
    },
    send(payload) {
      sent.push(JSON.parse(payload));
    },
    close() {
      this.readyState = 3;
    },
  };
}

function createRoomWithSockets(sockets, roomCode = 'IDTEST') {
  const storage = new Map();
  const state = {
    blockConcurrencyWhile: (fn) => fn(),
    storage: {
      get: async (key) => storage.get(key),
      put: async (key, val) => storage.set(key, val),
      delete: async (key) => storage.delete(key),
      getAlarm: async () => null,
      setAlarm: async () => {},
      deleteAlarm: async () => {},
    },
    getWebSockets: () => sockets,
    getTags: () => [roomCode],
    setWebSocketAutoResponse: () => {},
  };
  return new Room(state, {});
}

// ============================================================================
// Client transcript & cryptographic challenge-response tests
// ============================================================================

test('buildIdentityChallengeTranscript produces domain-separated transcript and fails closed on invalid input', () => {
  const valid = buildIdentityChallengeTranscript({
    responderPeerId: 'peer-T',
    challengerPeerId: 'peer-V',
    responderDeviceKey: 'KEY_T',
    challengerDeviceKey: 'KEY_V',
    nonce: 'nonce-123',
    responderEcdhKey: 'ECDH_T',
    challengerEcdhKey: 'ECDH_V',
  });
  assert.equal(
    valid,
    `${IDENTITY_CHALLENGE_DOMAIN}|peer-T|peer-V|KEY_T|KEY_V|nonce-123|ECDH_T|ECDH_V`,
  );

  // Missing required fields -> fail closed (null)
  assert.equal(buildIdentityChallengeTranscript({}), null);
  assert.equal(
    buildIdentityChallengeTranscript({
      responderPeerId: '',
      challengerPeerId: 'peer-V',
      responderDeviceKey: 'KEY_T',
      challengerDeviceKey: 'KEY_V',
      nonce: 'nonce-123',
    }),
    null,
  );
  assert.equal(
    buildIdentityChallengeTranscript({
      responderPeerId: 'peer-T',
      challengerPeerId: 'peer-V',
      responderDeviceKey: 'KEY_T',
      challengerDeviceKey: '',
      nonce: 'nonce-123',
    }),
    null,
  );

  // Delimiter injection ('|') in any field -> fail closed (null)
  assert.equal(
    buildIdentityChallengeTranscript({
      responderPeerId: 'peer-T',
      challengerPeerId: 'peer-V',
      responderDeviceKey: 'KEY_T',
      challengerDeviceKey: 'KEY_V',
      nonce: 'nonce|injected',
    }),
    null,
  );
  assert.equal(
    buildIdentityChallengeTranscript({
      responderPeerId: 'peer-T',
      challengerPeerId: 'peer-V',
      responderDeviceKey: 'KEY_T',
      challengerDeviceKey: 'KEY_V',
      nonce: 'nonce-123',
      responderEcdhKey: 'bad|key',
    }),
    null,
  );
});

test('legitimate identity challenge-response succeeds both without and with ECDH binding', async () => {
  const victim = new CryptoManager();
  const trusted = new CryptoManager();

  const victimId = 'peer-V';
  const trustedId = 'peer-T';
  const victimDeviceKey = await victim.getDevicePublicKey();
  const trustedDeviceKey = await trusted.getDevicePublicKey();

  // 1. Without ECDH keys established yet
  const nonce1 = crypto.randomUUID();
  const responderPayload1 = buildIdentityChallengeTranscript({
    responderPeerId: trustedId,
    challengerPeerId: victimId,
    responderDeviceKey: trustedDeviceKey,
    challengerDeviceKey: victimDeviceKey,
    nonce: nonce1,
  });
  const sig1 = await trusted.signIdentityChallenge(responderPayload1);

  const verifierPayload1 = buildIdentityChallengeTranscript({
    responderPeerId: trustedId,
    challengerPeerId: victimId,
    responderDeviceKey: trustedDeviceKey,
    challengerDeviceKey: victimDeviceKey,
    nonce: nonce1,
  });
  assert.equal(
    await victim.verifyIdentityChallenge(
      trustedDeviceKey,
      verifierPayload1,
      sig1,
    ),
    true,
  );

  // 2. With ECDH session keys established
  const victimEcdh = await victim.exportPublicKey();
  const trustedEcdh = await trusted.exportPublicKey();
  await victim.importPeerPublicKey(trustedId, trustedEcdh);
  await trusted.importPeerPublicKey(victimId, victimEcdh);

  const nonce2 = crypto.randomUUID();
  const responderPayload2 = buildIdentityChallengeTranscript({
    responderPeerId: trustedId,
    challengerPeerId: victimId,
    responderDeviceKey: trustedDeviceKey,
    challengerDeviceKey: victimDeviceKey,
    nonce: nonce2,
    responderEcdhKey: await trusted.exportPublicKey(),
    challengerEcdhKey: trusted.getPeerPublicKey(victimId),
  });
  const sig2 = await trusted.signIdentityChallenge(responderPayload2);

  const verifierPayload2 = buildIdentityChallengeTranscript({
    responderPeerId: trustedId,
    challengerPeerId: victimId,
    responderDeviceKey: trustedDeviceKey,
    challengerDeviceKey: victimDeviceKey,
    nonce: nonce2,
    responderEcdhKey: victim.getPeerPublicKey(trustedId),
    challengerEcdhKey: await victim.exportPublicKey(),
  });
  assert.equal(
    await victim.verifyIdentityChallenge(
      trustedDeviceKey,
      verifierPayload2,
      sig2,
    ),
    true,
  );
});

test('challenge-reflection attack: signature from T for challenger A2 fails when replayed by A1 to V', async () => {
  const victim = new CryptoManager();
  const trusted = new CryptoManager();

  const victimId = 'peer-V';
  const trustedId = 'peer-T';
  const attackerConn1Id = 'peer-A1'; // claims T's deviceKey to V
  const attackerConn2Id = 'peer-A2'; // claims V's deviceKey to T

  const victimDeviceKey = await victim.getDevicePublicKey();
  const trustedDeviceKey = await trusted.getDevicePublicKey();
  const nonce = crypto.randomUUID();

  // Attacker reflects V's nonce from A2 to T.
  // T sees fromPeerId = A2 (claiming V's deviceKey) and signs with (T, A2, ...).
  const reflectedPayload = buildIdentityChallengeTranscript({
    responderPeerId: trustedId,
    challengerPeerId: attackerConn2Id,
    responderDeviceKey: trustedDeviceKey,
    challengerDeviceKey: victimDeviceKey,
    nonce,
  });
  const reflectedSignature =
    await trusted.signIdentityChallenge(reflectedPayload);

  // Attacker replays T's signature from A1 back to V.
  // V verifies against (responderPeerId = A1, challengerPeerId = V, ...).
  const expectedVictimPayload = buildIdentityChallengeTranscript({
    responderPeerId: attackerConn1Id,
    challengerPeerId: victimId,
    responderDeviceKey: trustedDeviceKey,
    challengerDeviceKey: victimDeviceKey,
    nonce,
  });
  const verified = await victim.verifyIdentityChallenge(
    trustedDeviceKey,
    expectedVictimPayload,
    reflectedSignature,
  );
  assert.equal(
    verified,
    false,
    'reflected signature must fail verification when peer IDs differ',
  );
});

test('ECDH key mismatch fails identity verification even when peer IDs and device keys match', async () => {
  const victim = new CryptoManager();
  const trusted = new CryptoManager();
  const mitm = new CryptoManager();

  const victimId = 'peer-V';
  const trustedId = 'peer-T';
  const victimDeviceKey = await victim.getDevicePublicKey();
  const trustedDeviceKey = await trusted.getDevicePublicKey();

  const victimEcdh = await victim.exportPublicKey();
  const trustedEcdh = await trusted.exportPublicKey();
  const mitmEcdh = await mitm.exportPublicKey();

  // Victim believes peer's ECDH key is mitmEcdh, while trusted signs with trustedEcdh
  await victim.importPeerPublicKey(trustedId, mitmEcdh);
  await trusted.importPeerPublicKey(victimId, victimEcdh);

  const nonce = crypto.randomUUID();
  const responderPayload = buildIdentityChallengeTranscript({
    responderPeerId: trustedId,
    challengerPeerId: victimId,
    responderDeviceKey: trustedDeviceKey,
    challengerDeviceKey: victimDeviceKey,
    nonce,
    responderEcdhKey: trustedEcdh,
    challengerEcdhKey: trusted.getPeerPublicKey(victimId),
  });
  const sig = await trusted.signIdentityChallenge(responderPayload);

  const verifierPayload = buildIdentityChallengeTranscript({
    responderPeerId: trustedId,
    challengerPeerId: victimId,
    responderDeviceKey: trustedDeviceKey,
    challengerDeviceKey: victimDeviceKey,
    nonce,
    responderEcdhKey: victim.getPeerPublicKey(trustedId),
    challengerEcdhKey: await victim.exportPublicKey(),
  });
  assert.equal(
    await victim.verifyIdentityChallenge(
      trustedDeviceKey,
      verifierPayload,
      sig,
    ),
    false,
    'mismatched ECDH session key must fail identity verification',
  );
});

// ============================================================================
// Server-side Room hardening tests (src/room.ts)
// ============================================================================

test('normalizeDeviceKey accepts valid P-256 SPKI base64 keys and strips malformed values', async () => {
  const cm = new CryptoManager();
  const realKey = await cm.getDevicePublicKey();
  assert.equal(normalizeDeviceKey(realKey), realKey);

  const invalidKeys = [
    '',
    'SMK', // short placeholder (smoke-ci)
    'not-valid-base64!!!'.repeat(5),
    'A'.repeat(63), // too short
    'A'.repeat(504), // too long
    'A'.repeat(65), // invalid base64 length (not multiple of 4)
    null,
    undefined,
    12345,
    {},
  ];
  for (const bad of invalidKeys) {
    assert.equal(
      normalizeDeviceKey(bad),
      '',
      `expected empty string for ${JSON.stringify(bad)}`,
    );
  }
});

test('Room.handleJoin strips duplicate deviceKey claims from second connection while preserving same-socket rejoin', async () => {
  const cm = new CryptoManager();
  const trustedKey = await cm.getDevicePublicKey();

  const wsTrusted = createMockWebSocket();
  const wsAttacker = createMockWebSocket();
  const wsVictim = createMockWebSocket();
  const room = createRoomWithSockets([wsTrusted, wsAttacker, wsVictim]);

  // 1. Legitimate trusted peer joins with its real deviceKey
  await room.webSocketMessage(
    wsTrusted,
    JSON.stringify({
      type: 'join',
      data: { name: 'Trusted', deviceType: 'desktop', deviceKey: trustedKey },
    }),
  );
  assert.equal(wsTrusted.deserializeAttachment().deviceKey, trustedKey);

  // 2. Attacker opens a second connection and attempts to spoof Trusted's deviceKey
  await room.webSocketMessage(
    wsAttacker,
    JSON.stringify({
      type: 'join',
      data: { name: 'Attacker', deviceType: 'desktop', deviceKey: trustedKey },
    }),
  );
  assert.equal(
    wsAttacker.deserializeAttachment().deviceKey,
    '',
    'duplicate deviceKey on another connection must be stripped',
  );

  // Broadcast to Trusted must show empty deviceKey for Attacker
  const attackerBroadcast = wsTrusted.sent.find(
    (m) => m.type === 'peer-joined' && m.data.name === 'Attacker',
  );
  assert.ok(attackerBroadcast);
  assert.equal(attackerBroadcast.data.deviceKey, '');

  // 3. Victim joins with a malformed short deviceKey -> join still succeeds, deviceKey stripped to ''
  await room.webSocketMessage(
    wsVictim,
    JSON.stringify({
      type: 'join',
      data: { name: 'Victim', deviceType: 'mobile', deviceKey: 'SMK' },
    }),
  );
  assert.equal(wsVictim.deserializeAttachment().deviceKey, '');
  const victimJoined = wsVictim.sent.find((m) => m.type === 'joined');
  assert.ok(victimJoined);

  // 4. Same socket (wsTrusted) re-joins -> keeps its own deviceKey
  await room.webSocketMessage(
    wsTrusted,
    JSON.stringify({
      type: 'join',
      data: { name: 'Trusted', deviceType: 'desktop', deviceKey: trustedKey },
    }),
  );
  assert.equal(wsTrusted.deserializeAttachment().deviceKey, trustedKey);
});

test('Room.handleSignaling rejects self-addressed identity messages and enforces server-derived from', async () => {
  const wsA = createMockWebSocket();
  const wsB = createMockWebSocket();
  const room = createRoomWithSockets([wsA, wsB]);

  await room.webSocketMessage(
    wsA,
    JSON.stringify({ type: 'join', data: { name: 'PeerA' } }),
  );
  await room.webSocketMessage(
    wsB,
    JSON.stringify({ type: 'join', data: { name: 'PeerB' } }),
  );

  const idA = wsA.deserializeAttachment().id;
  const idB = wsB.deserializeAttachment().id;
  wsA.sent.length = 0;
  wsB.sent.length = 0;

  // Self-addressed identity-challenge and identity-response must be dropped
  await room.webSocketMessage(
    wsA,
    JSON.stringify({
      type: 'identity-challenge',
      to: idA,
      data: { nonce: 'self-nonce' },
    }),
  );
  await room.webSocketMessage(
    wsA,
    JSON.stringify({
      type: 'identity-response',
      to: idA,
      data: { nonce: 'self-nonce', signature: 'sig' },
    }),
  );
  assert.equal(
    wsA.sent.length,
    0,
    'self-addressed identity signaling must not be delivered',
  );

  // Peer-to-peer identity-challenge overwrites any spoofed `from` with server-derived idA
  await room.webSocketMessage(
    wsA,
    JSON.stringify({
      type: 'identity-challenge',
      from: 'spoofed-peer-id',
      to: idB,
      data: { nonce: 'n1', bindEcdh: false },
    }),
  );
  assert.equal(wsB.sent.length, 1);
  assert.equal(wsB.sent[0].type, 'identity-challenge');
  assert.equal(wsB.sent[0].from, idA);
  assert.deepEqual(wsB.sent[0].data, { nonce: 'n1', bindEcdh: false });
});
