import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { WebSocket } from 'ws';
import { resetAuthStateForTests, setAuthTokenVerifierForTests } from '../server/middleware/auth.ts';
import { getSecurityAuditLog, resetSecurityAuditForTests } from '../server/monitoring/securityAudit.ts';
import { resetProviderHealthForTests, safeFetchJson, setFetchImplementation } from '../server/providers/http.ts';
import { MarketStreamManager, type MinimalWebSocket } from '../server/providers/streamManager.ts';
import { attachRealtimeWsHub } from '../server/realtime/wsHub.ts';
import { createApiRouter } from '../server/routes/api.ts';
import { atomicWriteJsonFile, withFileLock } from '../server/storage/fileMutex.ts';
import { setResearchDataDirForTests } from '../server/storage/researchStore.ts';
import { DEFAULT_AUTO_SIGNAL_CONFIG, saveAutoSignalConfig, setSignalConfigDataDirForTests } from '../server/storage/signalConfigStore.ts';
import { clearSignalPublicationStoreForTests, setSignalPublicationDataDirForTests } from '../server/storage/signalPublicationStore.ts';
import { clearSignalNotificationsForTests, setSignalNotificationsDataDirForTests } from '../server/engines/signalNotifier.ts';

test('Phase 9 Reliability: withFileLock + atomicWriteJsonFile prevents lost updates across concurrent writes', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctaquant-mutex-'));
  const targetFile = path.join(tmpDir, 'counter.json');

  try {
    atomicWriteJsonFile(targetFile, { count: 0 }, true);

    await Promise.all(
      Array.from({ length: 12 }, async () => {
        await withFileLock(targetFile, async () => {
          const current = JSON.parse(fs.readFileSync(targetFile, 'utf-8')) as { count: number };
          await new Promise((r) => setTimeout(r, 5));
          atomicWriteJsonFile(targetFile, { count: current.count + 1 }, true);
        });
      })
    );

    const finalState = JSON.parse(fs.readFileSync(targetFile, 'utf-8')) as { count: number };
    assert.equal(finalState.count, 12);
    const remainingFiles = fs.readdirSync(tmpDir);
    assert.deepEqual(remainingFiles, ['counter.json']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 9 HTTP Retry: recovers cleanly from HTTP 418 and 429 rate-limit responses', async () => {
  resetProviderHealthForTests();
  let calls = 0;

  setFetchImplementation(async () => {
    calls += 1;
    if (calls === 1) {
      return new Response(JSON.stringify({ code: -1003, msg: 'Way too much weight' }), {
        status: 418,
        headers: { 'content-type': 'application/json', 'retry-after': '0' },
      });
    }
    if (calls === 2) {
      return new Response(JSON.stringify({ code: -1003, msg: 'Too many requests' }), {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '0' },
      });
    }
    return new Response(JSON.stringify({ serverTime: 1720000000000 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });

  try {
    const res = await safeFetchJson<{ serverTime: number }>({
      provider: 'binance',
      url: 'https://fapi.binance.com/fapi/v1/time',
      retries: 3,
      retryBaseDelayMs: 5,
    });
    assert.equal(res.ok, true);
    assert.equal(res.data?.serverTime, 1720000000000);
    assert.equal(calls, 3);
  } finally {
    setFetchImplementation(null);
    resetProviderHealthForTests();
  }
});

test('Phase 9 Stream Reconnection: continues bounded reconnection beyond 3 disconnects instead of permanently stopping', async () => {
  const listeners = new Map<string, Array<(ev: unknown) => void>>();
  let connectCount = 0;
  const manager = new MarketStreamManager(() => {
    connectCount += 1;
    const map = new Map<string, Array<(ev: unknown) => void>>();
    listeners.clear();
    const sock: MinimalWebSocket = {
      readyState: 1,
      send: () => undefined,
      close: () => {
        sock.readyState = 3;
      },
      addEventListener: (type, fn) => {
        const arr = map.get(type) ?? [];
        arr.push(fn);
        map.set(type, arr);
        listeners.set(type, arr);
      },
    };
    return sock;
  });

  try {
    manager.start({ exchanges: ['binance'], canonicalAssets: ['BTC'] });
    assert.equal(connectCount, 1);

    // Simulate 4 disconnects; verify reconnectAttempts increments to 4 (beyond old cap of 3) and schedules recovery
    for (let i = 0; i < 4; i += 1) {
      for (const fn of listeners.get('close') ?? []) fn({});
    }
    const status = manager.getStatus().exchanges.find((e) => e.exchange === 'binance');
    assert.ok(status);
    assert.equal(status.reconnectAttempts, 4);
    assert.equal(status.state, 'DEGRADED_REST_FALLBACK');
    assert.equal(status.transport, 'REST_FALLBACK');
  } finally {
    manager.stop();
  }
});

test('Phase 10 Security: enforces Firebase Bearer auth, RBAC, prototype-pollution stripping, execution locks, WS origin allowlist, and audit logging', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctaquant-sec-'));
  setSignalConfigDataDirForTests(tmpDir);
  setSignalPublicationDataDirForTests(tmpDir);
  setSignalNotificationsDataDirForTests(tmpDir);
  setResearchDataDirForTests(tmpDir);
  resetAuthStateForTests();
  resetSecurityAuditForTests();
  saveAutoSignalConfig(DEFAULT_AUTO_SIGNAL_CONFIG);

  setAuthTokenVerifierForTests(async (token) => {
    if (token === 'admin-valid-token-123456') {
      return { uid: 'uid-admin-1', email: 'admin@ctaquant.test', email_verified: true };
    }
    if (token === 'operator-valid-token-123456') {
      return { uid: 'uid-op-2', email: 'operator@ctaquant.test', email_verified: true };
    }
    if (token === 'unverified-token-123456') {
      return { uid: 'uid-unver-3', email: 'unverified@ctaquant.test', email_verified: false };
    }
    throw new Error('Invalid Firebase ID token');
  });

  const app = express();
  app.use(express.json({ limit: '512kb' }));
  app.use('/api', createApiRouter());
  const httpServer = http.createServer(app);
  const wsHub = attachRealtimeWsHub(httpServer, { autoStartMarketStreams: false, path: '/ws' });

  const prevAdminEmails = process.env.ADMIN_EMAILS;

  try {
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = httpServer.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}/api`;
    const wsUrl = `ws://127.0.0.1:${addr.port}/ws`;

    // 1. Public telemetry succeeds without auth & keeps execution disabled
    const statusRes = await fetch(`${baseUrl}/system/status`);
    assert.equal(statusRes.status, 200);
    const statusJson = (await statusRes.json()) as { executionEnabled: boolean; signalApprovedDefault: boolean };
    assert.equal(statusJson.executionEnabled, false);
    assert.equal(statusJson.signalApprovedDefault, false);

    // 2. Spoofed x-user-id headers without Bearer token must still fail closed with 401
    const unauthConfig = await fetch(`${baseUrl}/signals/config`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'x-user-id': 'spoof-admin',
        'x-role': 'ADMIN',
      },
      body: JSON.stringify({ scanning: { intervalSec: 300 } }),
    });
    assert.equal(unauthConfig.status, 401);

    // 3. Unverified email token must fail with 403
    const unverifiedAudit = await fetch(`${baseUrl}/security/audit`, {
      headers: { Authorization: 'Bearer unverified-token-123456' },
    });
    assert.equal(unverifiedAudit.status, 403);

    // 4. First verified Google user MUST NOT be implicitly promoted to ADMIN when ADMIN_EMAILS is unset
    delete process.env.ADMIN_EMAILS;
    const implicitAdminDenied = await fetch(`${baseUrl}/signals/config`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer admin-valid-token-123456',
      },
      body: JSON.stringify({ scanning: { intervalSec: 180 } }),
    });
    assert.equal(implicitAdminDenied.status, 403);

    // Explicit ADMIN_EMAILS grants ADMIN role
    process.env.ADMIN_EMAILS = 'admin@ctaquant.test';
    const adminPut = await fetch(`${baseUrl}/signals/config`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer admin-valid-token-123456',
      },
      body: JSON.stringify({ scanning: { intervalSec: 180 } }),
    });
    assert.equal(adminPut.status, 200);

    // OPERATOR can call cloud/restore and expire-check, but receives 403 on ADMIN routes (/signals/config & /security/audit)
    const opForbiddenConfig = await fetch(`${baseUrl}/signals/config`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer operator-valid-token-123456',
      },
      body: JSON.stringify({ scanning: { intervalSec: 300 } }),
    });
    assert.equal(opForbiddenConfig.status, 403);

    const opForbiddenAudit = await fetch(`${baseUrl}/security/audit`, {
      headers: { Authorization: 'Bearer operator-valid-token-123456' },
    });
    assert.equal(opForbiddenAudit.status, 403);

    // 5. Cloud restore sanitizes prototype pollution keys and forces safety locks (execution_enabled=false, signal_approved=false)
    const restoreRes = await fetch(`${baseUrl}/cloud/restore`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer operator-valid-token-123456',
      },
      body: JSON.stringify({
        __proto__: { polluted: true },
        signals: [
          {
            signalId: 'SIG-SEC-100',
            canonicalAssetId: 'BTC',
            preferredExchange: 'okx',
            preferredSymbol: 'BTC-USDT-SWAP',
            timeframe: '1h',
            direction: 'LONG',
            state: 'PUBLISHED',
            publishedAt: '2026-07-01T10:00:00.000Z',
            expiresAt: '2026-07-01T18:00:00.000Z',
            updatedAt: '2026-07-01T10:00:00.000Z',
            referenceEntry: 60000,
            entryZoneLow: 59900,
            entryZoneHigh: 60100,
            invalidationPrice: 59000,
            stopLossReference: 59000,
            stopDistancePct: 1.67,
            targets: [],
            primaryTargetPrice: 63000,
            riskRewardRatio: 3,
            signal_approved: true,
            execution_enabled: true,
          },
        ],
      }),
    });
    assert.equal(restoreRes.status, 200);
    const restoreJson = (await restoreRes.json()) as {
      signal_approved: boolean;
      execution_enabled: boolean;
      snapshot: { signals: Array<{ signal_approved: boolean; execution_enabled: boolean }> };
    };
    assert.equal(restoreJson.signal_approved, false);
    assert.equal(restoreJson.execution_enabled, false);
    assert.equal(restoreJson.snapshot.signals[0].signal_approved, false);
    assert.equal(restoreJson.snapshot.signals[0].execution_enabled, false);
    assert.equal(({} as Record<string, unknown>).polluted, undefined);

    // 6. Cross-origin /ws upgrade is rejected with 403 and audited
    await assert.rejects(
      () =>
        new Promise<void>((resolve, reject) => {
          const badWs = new WebSocket(wsUrl, { headers: { Origin: 'https://evil-attacker.example' } });
          badWs.once('open', () => {
            badWs.close();
            resolve();
          });
          badWs.once('error', reject);
        })
    );

    // 7. ADMIN can read sanitized security audit log (emails masked, forbidden/rejected/restore events recorded)
    const adminAuditRes = await fetch(`${baseUrl}/security/audit`, {
      headers: { Authorization: 'Bearer admin-valid-token-123456' },
    });
    assert.equal(adminAuditRes.status, 200);
    const auditJson = (await adminAuditRes.json()) as { events: ReturnType<typeof getSecurityAuditLog> };
    assert.ok(auditJson.events.some((e) => e.eventType === 'AUTH_REJECTED'));
    assert.ok(auditJson.events.some((e) => e.eventType === 'RBAC_DENIED'));
    assert.ok(auditJson.events.some((e) => e.eventType === 'CLOUD_RESTORE_EXECUTED'));
    assert.ok(auditJson.events.some((e) => e.eventType === 'WS_ORIGIN_BLOCKED'));
    assert.ok(auditJson.events.every((e) => e.actorEmail === null || e.actorEmail.includes('***@')));
  } finally {
    if (prevAdminEmails === undefined) {
      delete process.env.ADMIN_EMAILS;
    } else {
      process.env.ADMIN_EMAILS = prevAdminEmails;
    }
    wsHub.close();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    resetAuthStateForTests();
    resetSecurityAuditForTests();
    clearSignalPublicationStoreForTests();
    clearSignalNotificationsForTests();
    setSignalConfigDataDirForTests(null);
    setSignalPublicationDataDirForTests(null);
    setSignalNotificationsDataDirForTests(null);
    setResearchDataDirForTests(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
