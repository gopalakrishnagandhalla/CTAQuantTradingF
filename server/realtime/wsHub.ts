import crypto from 'crypto';
import type http from 'http';
import { WebSocket, WebSocketServer } from 'ws';
import { SUPPORTED_EXCHANGES, type ExchangeId } from '../../src/types/market.ts';
import type { RealtimeClientMessage, RealtimeServerMessage } from '../../src/types/realtime.ts';
import { computeStoredTelegramSignalScorecard } from '../engines/signalPerformanceEngine.ts';
import { verifyBearerTokenHeader } from '../middleware/auth.ts';
import { recordSecurityAuditEvent } from '../monitoring/securityAudit.ts';
import { marketStreamManager } from '../providers/streamManager.ts';
import { loadAutoSignalConfig } from '../storage/signalConfigStore.ts';
import { listPublishedSignals } from '../storage/signalPublicationStore.ts';
import { scanWorker } from '../worker/scanWorker.ts';
import { realtimeEventBus, type ServerRealtimeEvent } from './eventBus.ts';

const WS_TICKET_TTL_MS = 30_000;
const MAX_WS_TICKETS = 500;
const wsTickets = new Map<string, { uid: string; expiresAtMs: number }>();

function pruneExpiredWsTickets(nowMs = Date.now()): void {
  for (const [k, v] of wsTickets.entries()) {
    if (v.expiresAtMs <= nowMs) {
      wsTickets.delete(k);
    }
  }
}

export function issueWsTicket(uid: string, ttlMs = WS_TICKET_TTL_MS): { ticket: string; expiresAt: string } {
  const nowMs = Date.now();
  pruneExpiredWsTickets(nowMs);
  if (wsTickets.size >= MAX_WS_TICKETS) {
    const oldest = wsTickets.keys().next().value;
    if (oldest) wsTickets.delete(oldest);
  }
  const ticket = crypto.randomBytes(24).toString('base64url');
  const expiresAtMs = nowMs + Math.max(5_000, Math.min(120_000, ttlMs));
  wsTickets.set(ticket, { uid, expiresAtMs });
  return { ticket, expiresAt: new Date(expiresAtMs).toISOString() };
}

export function consumeWsTicket(ticket: string): boolean {
  const nowMs = Date.now();
  pruneExpiredWsTickets(nowMs);
  const entry = wsTickets.get(ticket);
  if (!entry) return false;
  wsTickets.delete(ticket); // single-use
  return entry.expiresAtMs > nowMs;
}

function isAllowedWsOrigin(originHeader: string | undefined, hostHeader: string | undefined): boolean {
  if (!originHeader) return true; // Non-browser clients (CLI, integration tests) do not send Origin
  try {
    const parsedOrigin = new URL(originHeader);
    if (hostHeader && parsedOrigin.host === hostHeader) {
      return true;
    }
    if (parsedOrigin.hostname === 'localhost' || parsedOrigin.hostname === '127.0.0.1') {
      return true;
    }
    const appUrl = process.env.APP_URL?.trim();
    if (appUrl && !appUrl.includes('MY_APP_URL')) {
      try {
        if (parsedOrigin.origin === new URL(appUrl).origin) return true;
      } catch {
        // Ignore invalid APP_URL
      }
    }
    return false;
  } catch {
    return false;
  }
}

const MAX_WS_CLIENTS = 100;
const HEARTBEAT_INTERVAL_MS = 30_000;
const TICK_THROTTLE_MS = 250; // max ~4 tick broadcasts per sec per exchange:asset key

export interface AttachedWsHub {
  wss: WebSocketServer;
  broadcast: (message: RealtimeServerMessage) => void;
  getClientCount: () => number;
  close: () => void;
}

function sendJson(ws: WebSocket, payload: RealtimeServerMessage): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(JSON.stringify(payload));
  } catch {
    // Ignore transient send errors on closing sockets
  }
}

function buildInitMessage(): RealtimeServerMessage {
  const { signals } = listPublishedSignals({ limit: 100 });
  const scorecard = computeStoredTelegramSignalScorecard({ scope: 'ALL_AUTOMATED', riskPerSignalUsdt: 100 });
  const streamStatus = marketStreamManager.getStatus();
  const workerStatus = scanWorker.getStatus();
  return {
    type: 'init',
    data: {
      signals,
      scorecard,
      streamStatus,
      workerStatus,
      serverUtcTime: new Date().toISOString(),
      signal_approved: false,
      execution_enabled: false,
    },
  };
}

function ensureBaselineAndActiveStreams(): void {
  const cfg = loadAutoSignalConfig().config;
  const activeSignals = listPublishedSignals({ activeOnly: true, limit: 15 }).signals;
  const activeAssets = activeSignals.map((s) => s.canonicalAssetId);
  const targetAssets =
    activeAssets.length > 0
      ? Array.from(new Set([...activeAssets, ...cfg.scanning.majorWatchlist.slice(0, 3)])).slice(0, 15)
      : cfg.scanning.majorWatchlist.slice(0, 5);

  marketStreamManager.ensureAssetsSubscribed(targetAssets, cfg.scanning.selectedExchanges, {
    enableFallbackPoll: true,
  });
}

function validateExchangeInput(val: unknown): ExchangeId | undefined {
  if (typeof val !== 'string') return undefined;
  const lower = val.toLowerCase().trim() as ExchangeId;
  return SUPPORTED_EXCHANGES.includes(lower) ? lower : undefined;
}

export function attachRealtimeWsHub(
  httpServer: http.Server,
  options?: { autoStartMarketStreams?: boolean; path?: string }
): AttachedWsHub {
  const wsPath = options?.path ?? '/ws';
  const autoStartStreams = options?.autoStartMarketStreams ?? true;

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 16 * 1024,
  });

  const aliveMap = new WeakMap<WebSocket, boolean>();
  const lastTickSentAt = new Map<string, number>();

  const broadcast = (message: RealtimeServerMessage) => {
    const serialized = JSON.stringify(message);
    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        try {
          client.send(serialized);
        } catch {
          // Ignore write failures; heartbeat cleans up stale sockets
        }
      }
    }
  };

  const handleServerEvent = (event: ServerRealtimeEvent) => {
    if (wss.clients.size === 0) return;

    if (event.type === 'tick:update') {
      const key = `${event.data.tick.exchange}:${event.data.tick.canonicalAssetId}`;
      const now = Date.now();
      const prevSent = lastTickSentAt.get(key) ?? 0;
      if (now - prevSent < TICK_THROTTLE_MS) {
        return;
      }
      lastTickSentAt.set(key, now);
      broadcast(event);
      return;
    }

    if (event.type === 'scorecard:dirty') {
      try {
        const scorecard = computeStoredTelegramSignalScorecard({
          scope: 'ALL_AUTOMATED',
          riskPerSignalUsdt: 100,
        });
        broadcast({
          type: 'scorecard:updated',
          data: {
            scorecard,
            emittedAt: new Date().toISOString(),
            signal_approved: false,
            execution_enabled: false,
          },
        });
      } catch {
        // Ignore non-fatal scorecard calculation error
      }
      return;
    }

    broadcast(event);
  };

  const unsubBus = realtimeEventBus.subscribe(handleServerEvent);

  const onUpgrade = async (request: http.IncomingMessage, socket: import('stream').Duplex, head: Buffer) => {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(request.url ?? '/', 'http://localhost');
    } catch {
      socket.destroy();
      return;
    }

    if (parsedUrl.pathname !== wsPath) {
      return;
    }

    const originHeader =
      typeof request.headers.origin === 'string' ? request.headers.origin : undefined;
    const hostHeader =
      typeof request.headers.host === 'string' ? request.headers.host : undefined;

    if (!isAllowedWsOrigin(originHeader, hostHeader)) {
      recordSecurityAuditEvent({
        eventType: 'WS_ORIGIN_BLOCKED',
        severity: 'HIGH',
        ip: request.socket.remoteAddress ?? null,
        method: 'UPGRADE',
        path: wsPath,
        outcome: 'BLOCKED',
        detail: `Rejected cross-origin WebSocket upgrade from ${originHeader ?? 'unknown'}`,
      });
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    const queryTicket = parsedUrl.searchParams.get('ticket');
    const queryToken = parsedUrl.searchParams.get('token');
    let authenticated = false;

    if (queryTicket) {
      authenticated = consumeWsTicket(queryTicket);
    } else if (queryToken) {
      try {
        const verified = await verifyBearerTokenHeader(`Bearer ${queryToken}`);
        authenticated = Boolean(verified);
      } catch {
        authenticated = false;
      }
    }

    if (!authenticated) {
      recordSecurityAuditEvent({
        eventType: 'AUTH_REJECTED',
        severity: 'WARN',
        ip: request.socket.remoteAddress ?? null,
        method: 'UPGRADE',
        path: wsPath,
        outcome: 'BLOCKED',
        detail: 'Rejected unauthenticated WebSocket upgrade (missing or invalid ticket/token)',
      });
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    if (wss.clients.size >= MAX_WS_CLIENTS) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit('connection', ws, request);
    });
  };

  httpServer.on('upgrade', onUpgrade);

  wss.on('connection', (ws) => {
    aliveMap.set(ws, true);
    ws.on('pong', () => {
      aliveMap.set(ws, true);
    });

    if (autoStartStreams) {
      ensureBaselineAndActiveStreams();
    }

    try {
      sendJson(ws, buildInitMessage());
    } catch {
      // Ignore init build failure
    }

    ws.on('message', (raw) => {
      let msg: RealtimeClientMessage | null = null;
      try {
        const str = typeof raw === 'string' ? raw : raw.toString('utf-8');
        if (str.length > 4096) return;
        const parsed = JSON.parse(str) as Partial<RealtimeClientMessage>;
        if (!parsed || typeof parsed !== 'object' || typeof parsed.type !== 'string') return;
        msg = parsed as RealtimeClientMessage;
      } catch {
        return;
      }

      if (msg.type === 'ping') {
        sendJson(ws, { type: 'pong', data: { serverUtcTime: new Date().toISOString() } });
        return;
      }

      if (msg.type === 'request_sync') {
        try {
          sendJson(ws, buildInitMessage());
        } catch {
          // Ignore sync build failure
        }
        return;
      }

      if (msg.type === 'subscribe') {
        const asset =
          typeof msg.canonicalAssetId === 'string'
            ? msg.canonicalAssetId.toUpperCase().trim()
            : '';
        if (!/^[A-Z0-9]{2,15}$/.test(asset)) return;
        const ex = validateExchangeInput(msg.exchange);
        const targetExchanges = ex ? [ex] : undefined;

        if (autoStartStreams) {
          marketStreamManager.ensureAssetsSubscribed([asset], targetExchanges, {
            enableFallbackPoll: true,
          });
        }

        // Send immediate cached tick(s) for this asset if available
        const checkExchanges = targetExchanges ?? [...SUPPORTED_EXCHANGES];
        for (const candidateEx of checkExchanges) {
          const cached = marketStreamManager.getLatestTick(candidateEx, asset);
          if (cached) {
            sendJson(ws, {
              type: 'tick:update',
              data: { tick: cached, emittedAt: new Date().toISOString() },
            });
          }
        }
      }
    });
  });

  const heartbeatTimer = setInterval(() => {
    for (const client of wss.clients) {
      if (aliveMap.get(client) === false) {
        try {
          client.terminate();
        } catch {
          // ignore terminate error
        }
        continue;
      }
      aliveMap.set(client, false);
      try {
        client.ping();
      } catch {
        // ignore ping failure
      }
    }
  }, HEARTBEAT_INTERVAL_MS);
  if (typeof heartbeatTimer.unref === 'function') {
    heartbeatTimer.unref();
  }

  return {
    wss,
    broadcast,
    getClientCount: () => wss.clients.size,
    close: () => {
      clearInterval(heartbeatTimer);
      unsubBus();
      httpServer.off('upgrade', onUpgrade);
      for (const client of wss.clients) {
        try {
          client.close(1001, 'Server shutting down');
        } catch {
          // ignore
        }
      }
      wss.close();
    },
  };
}
