/**
 * CloudDrop - Local integration regression test for scoped auth lockouts
 *
 * Starts `wrangler dev` and verifies:
 * 1. After 50 failed auth attempts across 5 distinct /24 CF-Connecting-IP buckets,
 *    a legitimate client from a 6th bucket (203.0.113.10) with the valid password
 *    still receives `auth-success`, while offending buckets remain blocked with
 *    `RATE_LIMIT_EXCEEDED` and close code 4002.
 * 2. When CF-Connecting-IP is omitted, 10 failed attempts (across reconnects) do
 *    not block a fresh legitimate client with the valid password.
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';
import WebSocket from 'ws';

const PORT = 8799;
const BASE = `http://localhost:${PORT}`;

function sha256Hex(input) {
  return createHash('sha256').update(input).digest('hex');
}

function waitWsOpen(ws, timeout = 8000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('timeout opening WebSocket'));
    }, timeout);
    const cleanup = () => {
      clearTimeout(timer);
      ws.removeEventListener('open', handleOpen);
      ws.removeEventListener('error', handleError);
    };
    const handleOpen = () => {
      cleanup();
      resolve();
    };
    const handleError = (error) => {
      cleanup();
      reject(error.error || new Error('WebSocket open failed'));
    };
    ws.addEventListener('open', handleOpen);
    ws.addEventListener('error', handleError);
  });
}

function waitWsMessage(ws, predicate, timeout = 8000) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      ws.removeEventListener('message', handleMessage);
      ws.removeEventListener('close', handleClose);
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('timeout waiting WebSocket message'));
    }, timeout);
    const handleMessage = (event) => {
      try {
        const message = JSON.parse(String(event.data));
        if (predicate(message)) {
          cleanup();
          resolve(message);
        }
      } catch (error) {
        cleanup();
        reject(error);
      }
    };
    const handleClose = (event) => {
      cleanup();
      reject(
        new Error(
          `WebSocket closed before expected message (code=${event.code}, reason=${event.reason})`,
        ),
      );
    };
    ws.addEventListener('message', handleMessage);
    ws.addEventListener('close', handleClose);
  });
}

function waitWsClose(ws, timeout = 8000) {
  if (ws.readyState === WebSocket.CLOSED) {
    return Promise.resolve({ code: 1005, reason: '' });
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.removeEventListener('close', handleClose);
      reject(new Error('timeout waiting WebSocket close'));
    }, timeout);
    const handleClose = (event) => {
      clearTimeout(timer);
      ws.removeEventListener('close', handleClose);
      resolve({ code: event.code, reason: event.reason });
    };
    ws.addEventListener('close', handleClose);
  });
}

async function waitForServer(attempts = 40) {
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(`${BASE}/`);
      if (res.ok) return;
    } catch (_e) {
      /* not ready */
    }
    await sleep(1000);
  }
  throw new Error('wrangler dev 启动超时');
}

async function setupProtectedRoom(roomCode, passwordHash) {
  const ws = new WebSocket(`ws://localhost:${PORT}/ws?room=${roomCode}`, {
    headers: { Origin: BASE, 'CF-Connecting-IP': '192.0.2.1' },
  });
  await waitWsOpen(ws);

  const joinedPromise = waitWsMessage(ws, (m) => m.type === 'joined');
  ws.send(
    JSON.stringify({
      type: 'join',
      data: { name: 'owner', deviceType: 'desktop', deviceKey: 'OWNER1' },
    }),
  );
  await joinedPromise;

  // Room requires ROOM_CLAIM_MIN_PRESENCE (3000ms) before setting password
  await sleep(3100);

  const setPwPromise = waitWsMessage(
    ws,
    (m) => m.type === 'set-password-result',
  );
  ws.send(
    JSON.stringify({
      type: 'set-password',
      data: { passwordHash },
    }),
  );
  const res = await setPwPromise;
  assert.equal(res.success, true, `failed to set password on room ${roomCode}`);
  return ws;
}

async function sendFailedAuthBatch(roomCode, headers, totalFailures) {
  let remaining = totalFailures;
  while (remaining > 0) {
    const batch = Math.min(5, remaining);
    const ws = new WebSocket(`ws://localhost:${PORT}/ws?room=${roomCode}`, {
      headers: { Origin: BASE, ...headers },
    });
    const challengePromise = waitWsMessage(ws, (m) => m.type === 'challenge');
    await waitWsOpen(ws);
    await challengePromise;

    const closePromise = batch === 5 ? waitWsClose(ws) : null;

    for (let i = 0; i < batch; i++) {
      const errPromise = waitWsMessage(ws, (m) => m.type === 'error');
      ws.send(
        JSON.stringify({
          type: 'auth',
          data: { response: '0'.repeat(64) },
        }),
      );
      const errMsg = await errPromise;
      assert.equal(
        errMsg.error,
        'PASSWORD_INCORRECT',
        `expected PASSWORD_INCORRECT, got ${JSON.stringify(errMsg)}`,
      );
    }

    if (closePromise) {
      const closed = await closePromise;
      assert.equal(
        closed.code,
        4002,
        `expected close code 4002 after 5 attempts, got ${closed.code}`,
      );
    } else {
      ws.terminate();
    }
    remaining -= batch;
  }
}

async function attemptValidAuth(roomCode, passwordHash, headers = {}) {
  const ws = new WebSocket(`ws://localhost:${PORT}/ws?room=${roomCode}`, {
    headers: { Origin: BASE, ...headers },
  });
  const challengePromise = waitWsMessage(ws, (m) => m.type === 'challenge');
  await waitWsOpen(ws);
  const challenge = await challengePromise;

  const nonce = challenge.data.nonce;
  const response = sha256Hex(passwordHash + nonce);

  const startedAt = Date.now();
  const replyPromise = waitWsMessage(
    ws,
    (m) => m.type === 'auth-success' || m.type === 'error',
  );
  const closePromise = waitWsClose(ws);
  ws.send(JSON.stringify({ type: 'auth', data: { response } }));

  const reply = await replyPromise;
  const elapsedMs = Date.now() - startedAt;

  if (reply.type === 'auth-success') {
    ws.terminate();
    await closePromise.catch(() => {});
    return { reply, closeCode: null, elapsedMs };
  }

  const closed = await closePromise;
  return { reply, closeCode: closed.code, elapsedMs };
}

const persistDir = mkdtempSync(join(tmpdir(), 'clouddrop-auth-lockout-'));
const npxCommand = process.platform === 'win32' ? 'npx.cmd' : 'npx';
const wrangler = spawn(
  npxCommand,
  ['wrangler', 'dev', '--port', String(PORT), '--persist-to', persistDir],
  {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  },
);

let wranglerOutput = '';
wrangler.stdout.on('data', (d) => {
  wranglerOutput += d.toString();
});
wrangler.stderr.on('data', (d) => {
  wranglerOutput += d.toString();
});
wrangler.on('error', (error) => {
  wranglerOutput += `${error.stack || error}\n`;
});

async function stopWrangler() {
  const hasExited = () =>
    wrangler.exitCode !== null || wrangler.signalCode !== null;
  if (hasExited()) return;

  const gracefulExit = once(wrangler, 'exit');
  try {
    process.kill(-wrangler.pid, 'SIGTERM');
  } catch (_e) {
    /* already gone */
  }
  await Promise.race([gracefulExit, sleep(3000)]);

  if (!hasExited()) {
    const forcedExit = once(wrangler, 'exit');
    try {
      process.kill(-wrangler.pid, 'SIGKILL');
    } catch (_e) {
      /* already gone */
    }
    await Promise.race([forcedExit, sleep(1000)]);
  }
}

let exitCode = 0;
const ownerSockets = [];

try {
  await waitForServer();

  // =========================================================================
  // Scenario 1: 50 failures across 5 /24 buckets must NOT lock out 6th bucket
  // =========================================================================
  const passwordHash1 = sha256Hex('integration-secret-lock01');
  ownerSockets.push(await setupProtectedRoom('LOCK01', passwordHash1));

  const attackerIps = [
    '198.51.100.1',
    '198.51.101.1',
    '198.51.102.1',
    '198.51.103.1',
    '198.51.104.1',
  ];
  for (const ip of attackerIps) {
    await sendFailedAuthBatch('LOCK01', { 'CF-Connecting-IP': ip }, 10);
  }

  // Offending bucket must remain blocked with RATE_LIMIT_EXCEEDED + 4002
  const blockedRes = await attemptValidAuth('LOCK01', passwordHash1, {
    'CF-Connecting-IP': '198.51.100.99',
  });
  assert.equal(blockedRes.reply.type, 'error');
  assert.equal(blockedRes.reply.error, 'RATE_LIMIT_EXCEEDED');
  assert.equal(blockedRes.closeCode, 4002);

  // Legitimate client from 6th bucket must succeed well below 8s timeout
  const legitRes = await attemptValidAuth('LOCK01', passwordHash1, {
    'CF-Connecting-IP': '203.0.113.10',
  });
  assert.equal(legitRes.reply.type, 'auth-success');
  assert.ok(
    legitRes.elapsedMs < 8000,
    `auth took ${legitRes.elapsedMs}ms (>= 8000ms client timeout)`,
  );

  // Offending bucket must STILL remain blocked after bucket 6 authenticated
  const stillBlockedRes = await attemptValidAuth('LOCK01', passwordHash1, {
    'CF-Connecting-IP': '198.51.104.55',
  });
  assert.equal(stillBlockedRes.reply.type, 'error');
  assert.equal(stillBlockedRes.reply.error, 'RATE_LIMIT_EXCEEDED');
  assert.equal(stillBlockedRes.closeCode, 4002);
  console.log(
    'Scenario 1 PASS: 6th bucket authenticated after 50 failures; offending buckets stay blocked',
  );

  // =========================================================================
  // Scenario 2: Omitting CF-Connecting-IP must NOT merge clients into one bucket
  // =========================================================================
  const passwordHash2 = sha256Hex('integration-secret-lock02');
  ownerSockets.push(await setupProtectedRoom('LOCK02', passwordHash2));

  await sendFailedAuthBatch('LOCK02', {}, 10);

  const legitNoCfRes = await attemptValidAuth('LOCK02', passwordHash2, {});
  assert.equal(legitNoCfRes.reply.type, 'auth-success');
  console.log(
    'Scenario 2 PASS: fresh client without CF-Connecting-IP authenticated after 10 failures',
  );

  console.log('AUTH LOCKOUT INTEGRATION PASS');
} catch (e) {
  console.error(
    'AUTH LOCKOUT INTEGRATION FAIL:',
    e.stack || e.message || String(e),
  );
  console.error(wranglerOutput.slice(-2000));
  exitCode = 1;
} finally {
  for (const s of ownerSockets) {
    try {
      s.terminate();
    } catch (_e) {
      /* ignore */
    }
  }
  await stopWrangler();
  rmSync(persistDir, { recursive: true, force: true });
}

process.exitCode = exitCode;
