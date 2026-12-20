import {
  SUPPORTED_EXCHANGES,
  type ExchangeId,
  type ExchangeStreamHealth,
  type FeedAssetHealth,
  type MarketStreamStatus,
  type StreamTickerTick,
} from '../../src/types/market.ts';
import { realtimeEventBus } from '../realtime/eventBus.ts';
import { redactSensitiveTokens } from './http.ts';
import { fetchTickerForExchange } from './index.ts';

export const EXCHANGE_WS_ENDPOINTS: Record<ExchangeId, string> = {
  binance: 'wss://fstream.binance.com/ws',
  bybit: 'wss://stream.bybit.com/v5/public/linear',
  bitget: 'wss://ws.bitget.com/v2/ws/public',
  okx: 'wss://ws.okx.com/ws/v5/public',
};

const ALLOWED_WS_HOSTS = new Set<string>([
  'fstream.binance.com',
  'stream.bybit.com',
  'ws.bitget.com',
  'ws.okx.com',
]);

export function validateAllowedWsUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'wss:') {
    throw new Error(`Blocked non-TLS WebSocket protocol: ${parsed.protocol}`);
  }
  if (!ALLOWED_WS_HOSTS.has(parsed.hostname)) {
    throw new Error(`Blocked unauthorized WebSocket host: ${parsed.hostname}`);
  }
  return parsed.toString();
}

export interface MinimalWebSocket {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'open' | 'message' | 'error' | 'close', listener: (ev: unknown) => void): void;
}

export type WebSocketFactory = (url: string) => MinimalWebSocket;

export function toExchangeSymbolForStream(exchange: ExchangeId, canonicalAssetId: string): string {
  const base = canonicalAssetId.toUpperCase().trim();
  if (exchange === 'okx') return `${base}-USDT-SWAP`;
  return `${base}USDT`;
}

export function extractCanonicalFromStreamSymbol(exchange: ExchangeId, exchangeSymbol: string): string {
  const upper = exchangeSymbol.toUpperCase().trim();
  if (exchange === 'okx' && upper.endsWith('-USDT-SWAP')) {
    return upper.slice(0, -'-USDT-SWAP'.length);
  }
  if (upper.endsWith('USDT')) {
    return upper.slice(0, -'USDT'.length);
  }
  return upper;
}

function parseFinite(val: unknown): number | null {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function computeSpreadBps(bid: number | null, ask: number | null): number | null {
  if (bid === null || ask === null || bid <= 0 || ask <= 0 || ask < bid) return null;
  const mid = (bid + ask) / 2;
  return mid > 0 ? Number((((ask - bid) / mid) * 10_000).toFixed(4)) : null;
}

/**
 * Pure parser for official public WebSocket ticker/bookTicker messages from
 * Binance USD-M, Bybit Linear, Bitget USDT-FUTURES, and OKX SWAP.
 */
export function parseExchangeWsMessage(
  exchange: ExchangeId,
  rawPayload: string,
  nowMs = Date.now()
): StreamTickerTick | null {
  if (!rawPayload || rawPayload === 'pong' || rawPayload === 'PING') return null;

  let parsed: Record<string, unknown>;
  try {
    const obj = JSON.parse(rawPayload);
    if (!obj || typeof obj !== 'object') return null;
    parsed = obj as Record<string, unknown>;
  } catch {
    return null;
  }

  const receivedAt = new Date(nowMs).toISOString();

  if (exchange === 'binance') {
    // Binance USD-M bookTicker: { e: 'bookTicker', s: 'BTCUSDT', b: '...', a: '...', T: 1700... }
    const data = (parsed.data && typeof parsed.data === 'object' ? parsed.data : parsed) as Record<string, unknown>;
    const sym = typeof data.s === 'string' ? data.s.toUpperCase() : null;
    const bid = parseFinite(data.b);
    const ask = parseFinite(data.a);
    if (!sym || bid === null || ask === null) return null;
    const mid = Number(((bid + ask) / 2).toFixed(6));
    const ts = Number.isFinite(Number(data.T ?? data.E)) ? Number(data.T ?? data.E) : null;
    return {
      exchange,
      canonicalAssetId: extractCanonicalFromStreamSymbol(exchange, sym),
      exchangeSymbol: sym,
      lastPrice: mid,
      bidPrice: bid,
      askPrice: ask,
      spreadBps: computeSpreadBps(bid, ask),
      exchangeTimestamp: ts,
      receivedAt,
      transport: 'WEBSOCKET',
    };
  }

  if (exchange === 'bybit') {
    // Bybit v5 tickers: { topic: 'tickers.BTCUSDT', ts: 1700..., data: { symbol, lastPrice, bid1Price, ask1Price } }
    const data = parsed.data && typeof parsed.data === 'object' ? (parsed.data as Record<string, unknown>) : null;
    if (!data) return null;
    const sym = typeof data.symbol === 'string' ? data.symbol.toUpperCase() : null;
    const bid = parseFinite(data.bid1Price);
    const ask = parseFinite(data.ask1Price);
    const last = parseFinite(data.lastPrice) ?? (bid !== null && ask !== null ? (bid + ask) / 2 : null);
    if (!sym || last === null) return null;
    const ts = Number.isFinite(Number(parsed.ts)) ? Number(parsed.ts) : null;
    return {
      exchange,
      canonicalAssetId: extractCanonicalFromStreamSymbol(exchange, sym),
      exchangeSymbol: sym,
      lastPrice: last,
      bidPrice: bid,
      askPrice: ask,
      spreadBps: computeSpreadBps(bid, ask),
      exchangeTimestamp: ts,
      receivedAt,
      transport: 'WEBSOCKET',
    };
  }

  if (exchange === 'bitget') {
    // Bitget v2 public ticker: { arg: { instType: 'USDT-FUTURES', channel: 'ticker', instId: 'BTCUSDT' }, data: [{ instId, lastPr, bidPr, askPr, ts }] }
    const arr = Array.isArray(parsed.data) ? parsed.data : null;
    const row = arr && arr[0] && typeof arr[0] === 'object' ? (arr[0] as Record<string, unknown>) : null;
    if (!row) return null;
    const sym = typeof row.instId === 'string' ? row.instId.toUpperCase() : null;
    const bid = parseFinite(row.bidPr);
    const ask = parseFinite(row.askPr);
    const last = parseFinite(row.lastPr) ?? (bid !== null && ask !== null ? (bid + ask) / 2 : null);
    if (!sym || last === null) return null;
    const ts = Number.isFinite(Number(row.ts)) ? Number(row.ts) : null;
    return {
      exchange,
      canonicalAssetId: extractCanonicalFromStreamSymbol(exchange, sym),
      exchangeSymbol: sym,
      lastPrice: last,
      bidPrice: bid,
      askPrice: ask,
      spreadBps: computeSpreadBps(bid, ask),
      exchangeTimestamp: ts,
      receivedAt,
      transport: 'WEBSOCKET',
    };
  }

  if (exchange === 'okx') {
    // OKX v5 tickers: { arg: { channel: 'tickers', instId: 'BTC-USDT-SWAP' }, data: [{ instId, last, bidPx, askPx, ts }] }
    const arr = Array.isArray(parsed.data) ? parsed.data : null;
    const row = arr && arr[0] && typeof arr[0] === 'object' ? (arr[0] as Record<string, unknown>) : null;
    if (!row) return null;
    const sym = typeof row.instId === 'string' ? row.instId.toUpperCase() : null;
    const bid = parseFinite(row.bidPx);
    const ask = parseFinite(row.askPx);
    const last = parseFinite(row.last) ?? (bid !== null && ask !== null ? (bid + ask) / 2 : null);
    if (!sym || last === null) return null;
    const ts = Number.isFinite(Number(row.ts)) ? Number(row.ts) : null;
    return {
      exchange,
      canonicalAssetId: extractCanonicalFromStreamSymbol(exchange, sym),
      exchangeSymbol: sym,
      lastPrice: last,
      bidPrice: bid,
      askPrice: ask,
      spreadBps: computeSpreadBps(bid, ask),
      exchangeTimestamp: ts,
      receivedAt,
      transport: 'WEBSOCKET',
    };
  }

  return null;
}

function buildSubscribePayload(exchange: ExchangeId, symbols: string[], requestId = 1): string | null {
  if (symbols.length === 0) return null;
  if (exchange === 'binance') {
    return JSON.stringify({
      method: 'SUBSCRIBE',
      params: symbols.map((s) => `${s.toLowerCase()}@bookTicker`),
      id: requestId,
    });
  }
  if (exchange === 'bybit') {
    return JSON.stringify({
      op: 'subscribe',
      args: symbols.map((s) => `tickers.${s}`),
    });
  }
  if (exchange === 'bitget') {
    return JSON.stringify({
      op: 'subscribe',
      args: symbols.map((s) => ({
        instType: 'USDT-FUTURES',
        channel: 'ticker',
        instId: s,
      })),
    });
  }
  if (exchange === 'okx') {
    return JSON.stringify({
      op: 'subscribe',
      args: symbols.map((s) => ({
        channel: 'tickers',
        instId: s,
      })),
    });
  }
  return null;
}

function buildPingPayload(exchange: ExchangeId): string | null {
  if (exchange === 'bybit') return JSON.stringify({ op: 'ping' });
  if (exchange === 'bitget' || exchange === 'okx') return 'ping';
  return null;
}

const MAX_RECONNECT_BACKOFF_MS = 60_000;
const STALE_TICK_THRESHOLD_MS = 90_000;
const FRESHNESS_CHECK_INTERVAL_MS = 30_000;

export class MarketStreamManager {
  private active = false;
  private activeSymbols: string[] = [];
  private activeExchanges: ExchangeId[] = [];
  private sockets = new Map<ExchangeId, MinimalWebSocket>();
  private pingTimers = new Map<ExchangeId, ReturnType<typeof setInterval>>();
  private reconnectTimers = new Map<ExchangeId, ReturnType<typeof setTimeout>>();
  private health = new Map<ExchangeId, ExchangeStreamHealth>();
  private ticks = new Map<string, StreamTickerTick>();
  private wsFactory: WebSocketFactory;
  private fallbackPollTimer: ReturnType<typeof setInterval> | null = null;
  private initialFallbackTimer: ReturnType<typeof setTimeout> | null = null;
  private freshnessTimer: ReturnType<typeof setInterval> | null = null;
  private fallbackPollInFlight = false;
  private enableFallbackPoll = false;
  private subscribeSeq = 1;
  private fallbackCursor = 0;
  private fallbackBatchSize = 4;
  private fallbackCoveredAssets = new Set<string>();

  constructor(wsFactory?: WebSocketFactory) {
    this.wsFactory =
      wsFactory ??
      ((url: string) => {
        const WsCtor = globalThis.WebSocket;
        if (typeof WsCtor !== 'function') {
          throw new Error('Runtime WebSocket API unavailable');
        }
        return new WsCtor(url) as unknown as MinimalWebSocket;
      });
    this.initHealthEntries();
  }

  private initHealthEntries(): void {
    for (const ex of SUPPORTED_EXCHANGES) {
      this.health.set(ex, {
        exchange: ex,
        endpoint: EXCHANGE_WS_ENDPOINTS[ex],
        state: 'DISCONNECTED',
        transport: 'NONE',
        subscribedSymbols: [],
        messagesReceived: 0,
        reconnectAttempts: 0,
        lastMessageAt: null,
        lastError: null,
      });
    }
  }

  public setWebSocketFactoryForTests(factory: WebSocketFactory | null): void {
    this.wsFactory =
      factory ??
      ((url: string) => {
        const WsCtor = globalThis.WebSocket;
        if (typeof WsCtor !== 'function') {
          throw new Error('Runtime WebSocket API unavailable');
        }
        return new WsCtor(url) as unknown as MinimalWebSocket;
      });
  }

  private emitStatus(): void {
    realtimeEventBus.emit({
      type: 'stream:status',
      data: {
        streamStatus: this.getStatus(),
        emittedAt: new Date().toISOString(),
      },
    });
  }

  private clearFallbackTimers(): void {
    if (this.initialFallbackTimer) {
      clearTimeout(this.initialFallbackTimer);
      this.initialFallbackTimer = null;
    }
    if (this.fallbackPollTimer) {
      clearInterval(this.fallbackPollTimer);
      this.fallbackPollTimer = null;
    }
    if (this.freshnessTimer) {
      clearInterval(this.freshnessTimer);
      this.freshnessTimer = null;
    }
  }

  private startFreshnessWatchdog(): void {
    if (this.freshnessTimer) {
      clearInterval(this.freshnessTimer);
      this.freshnessTimer = null;
    }
    this.freshnessTimer = setInterval(() => {
      if (!this.active) return;
      const nowMs = Date.now();
      let changed = false;
      for (const ex of this.activeExchanges) {
        const entry = this.health.get(ex);
        if (!entry || entry.state !== 'CONNECTED') continue;
        const lastMs = entry.lastMessageAt ? Date.parse(entry.lastMessageAt) : 0;
        if (lastMs > 0 && nowMs - lastMs > STALE_TICK_THRESHOLD_MS) {
          entry.state = 'DEGRADED_REST_FALLBACK';
          entry.transport = 'REST_FALLBACK';
          entry.lastError = `Stream data stale (> ${Math.round(STALE_TICK_THRESHOLD_MS / 1000)}s without ticks); recycling connection`;
          changed = true;
          const sock = this.sockets.get(ex);
          if (sock) {
            try {
              sock.close(4000, 'Stale feed reconnect');
            } catch {
              // ignore close error
            }
          }
        }
      }
      if (changed) {
        this.emitStatus();
      }
    }, FRESHNESS_CHECK_INTERVAL_MS);
    if (typeof this.freshnessTimer.unref === 'function') {
      this.freshnessTimer.unref();
    }
  }

  private startFallbackPollingLoop(): void {
    this.clearFallbackTimers();
    if (!this.enableFallbackPoll || !this.active) return;

    const triggerIfNeeded = async () => {
      if (!this.active || this.fallbackPollInFlight) return;
      const hasDegraded = this.activeExchanges.some((ex) => this.health.get(ex)?.state !== 'CONNECTED');
      if (!hasDegraded) return;
      this.fallbackPollInFlight = true;
      try {
        // Rate-limited rotating queue: advances cursor each cycle so EVERY subscribed asset gets refreshed
        const total = this.activeSymbols.length;
        const batch: string[] = [];
        if (total > 0) {
          const count = Math.min(this.fallbackBatchSize, total);
          for (let k = 0; k < count; k += 1) {
            const sym = this.activeSymbols[(this.fallbackCursor + k) % total];
            batch.push(sym);
            this.fallbackCoveredAssets.add(sym);
          }
          this.fallbackCursor = (this.fallbackCursor + count) % total;
        }
        await this.refreshRestFallbackTicks(this.activeExchanges, batch);
      } catch {
        // Ignore transient network errors inside background poller
      } finally {
        this.fallbackPollInFlight = false;
      }
    };

    this.initialFallbackTimer = setTimeout(() => {
      void triggerIfNeeded();
    }, 2_200);
    if (typeof this.initialFallbackTimer.unref === 'function') {
      this.initialFallbackTimer.unref();
    }

    this.fallbackPollTimer = setInterval(() => {
      void triggerIfNeeded();
    }, 6_000);
    if (typeof this.fallbackPollTimer.unref === 'function') {
      this.fallbackPollTimer.unref();
    }
  }

  public start(params: {
    exchanges?: ExchangeId[];
    canonicalAssets: string[];
    enableFallbackPoll?: boolean;
  }): MarketStreamStatus {
    this.stop();

    const exchanges =
      params.exchanges && params.exchanges.length > 0
        ? Array.from(new Set(params.exchanges.filter((e) => SUPPORTED_EXCHANGES.includes(e))))
        : [...SUPPORTED_EXCHANGES];

    const assets = Array.from(
      new Set(
        params.canonicalAssets
          .map((s) => s.toUpperCase().trim())
          .filter((s) => /^[A-Z0-9]{2,15}$/.test(s))
      )
    ).slice(0, 15);

    this.active = true;
    this.activeExchanges = exchanges;
    this.activeSymbols = assets;
    this.enableFallbackPoll = Boolean(params.enableFallbackPoll);

    for (const ex of exchanges) {
      this.connectExchange(ex, assets);
    }

    if (this.enableFallbackPoll) {
      this.startFallbackPollingLoop();
    }
    this.startFreshnessWatchdog();

    this.emitStatus();
    return this.getStatus();
  }

  public ensureAssetsSubscribed(
    canonicalAssets: string[],
    exchanges?: ExchangeId[],
    options?: { enableFallbackPoll?: boolean }
  ): MarketStreamStatus {
    const cleanNewAssets = Array.from(
      new Set(
        canonicalAssets
          .map((s) => s.toUpperCase().trim())
          .filter((s) => /^[A-Z0-9]{2,15}$/.test(s))
      )
    );

    const requestedExchanges =
      exchanges && exchanges.length > 0
        ? Array.from(new Set(exchanges.filter((e) => SUPPORTED_EXCHANGES.includes(e))))
        : this.activeExchanges.length > 0
          ? [...this.activeExchanges]
          : [...SUPPORTED_EXCHANGES];

    if (cleanNewAssets.length === 0 && this.active) {
      if (options?.enableFallbackPoll && !this.enableFallbackPoll) {
        this.enableFallbackPoll = true;
        this.startFallbackPollingLoop();
      }
      return this.getStatus();
    }

    if (!this.active) {
      return this.start({
        exchanges: requestedExchanges,
        canonicalAssets: cleanNewAssets.length > 0 ? cleanNewAssets : ['BTC', 'ETH', 'SOL'],
        enableFallbackPoll: options?.enableFallbackPoll,
      });
    }

    const missingAsset = cleanNewAssets.some((a) => !this.activeSymbols.includes(a));
    const missingExchange = requestedExchanges.some((e) => !this.activeExchanges.includes(e));

    if (!missingAsset && !missingExchange) {
      if (options?.enableFallbackPoll && !this.enableFallbackPoll) {
        this.enableFallbackPoll = true;
        this.startFallbackPollingLoop();
      }
      return this.getStatus();
    }

    // Prioritize newly requested assets first so they sit within the REST fallback slice too
    const mergedAssets = Array.from(new Set([...cleanNewAssets, ...this.activeSymbols])).slice(0, 15);
    const mergedExchanges = Array.from(new Set([...this.activeExchanges, ...requestedExchanges]));
    this.activeSymbols = mergedAssets;
    this.activeExchanges = mergedExchanges;
    if (options?.enableFallbackPoll && !this.enableFallbackPoll) {
      this.enableFallbackPoll = true;
      this.startFallbackPollingLoop();
    }

    for (const ex of mergedExchanges) {
      const existingWs = this.sockets.get(ex);
      const entry = this.health.get(ex)!;
      const exchangeSymbols = mergedAssets.map((a) => toExchangeSymbolForStream(ex, a));

      if (existingWs && entry.state === 'CONNECTED' && existingWs.readyState === 1) {
        const prevSet = new Set(entry.subscribedSymbols);
        const addedSymbols = exchangeSymbols.filter((s) => !prevSet.has(s));
        entry.subscribedSymbols = exchangeSymbols;
        if (addedSymbols.length > 0) {
          this.subscribeSeq += 1;
          const sub = buildSubscribePayload(ex, addedSymbols, this.subscribeSeq);
          if (sub) {
            try {
              existingWs.send(sub);
            } catch (sendErr) {
              entry.lastError = redactSensitiveTokens(
                sendErr instanceof Error ? sendErr.message : 'Incremental subscribe payload failed'
              );
            }
          }
        }
      } else if (existingWs && entry.state === 'CONNECTING' && existingWs.readyState === 0) {
        entry.subscribedSymbols = exchangeSymbols;
      } else if (!this.reconnectTimers.has(ex)) {
        this.connectExchange(ex, mergedAssets);
      } else {
        entry.subscribedSymbols = exchangeSymbols;
      }
    }

    this.emitStatus();
    return this.getStatus();
  }

  private connectExchange(exchange: ExchangeId, canonicalAssets: string[]): void {
    if (!this.active) return;

    const exchangeSymbols = canonicalAssets.map((a) => toExchangeSymbolForStream(exchange, a));
    const entry = this.health.get(exchange)!;
    entry.state = 'CONNECTING';
    entry.subscribedSymbols = exchangeSymbols;

    let safeUrl: string;
    try {
      safeUrl = validateAllowedWsUrl(EXCHANGE_WS_ENDPOINTS[exchange]);
    } catch (err) {
      entry.state = 'ERROR';
      entry.transport = 'NONE';
      entry.lastError = redactSensitiveTokens(err instanceof Error ? err.message : 'Invalid WS URL');
      return;
    }

    let ws: MinimalWebSocket;
    try {
      ws = this.wsFactory(safeUrl);
    } catch (err) {
      entry.state = 'DEGRADED_REST_FALLBACK';
      entry.transport = 'REST_FALLBACK';
      entry.lastError = redactSensitiveTokens(err instanceof Error ? err.message : 'WebSocket initialization failed');
      return;
    }

    this.sockets.set(exchange, ws);

    ws.addEventListener('open', () => {
      if (!this.active || this.sockets.get(exchange) !== ws) return;
      entry.state = 'CONNECTED';
      entry.transport = 'WEBSOCKET';
      entry.reconnectAttempts = 0;
      entry.lastError = null;

      const currentExchangeSymbols =
        this.activeSymbols.length > 0
          ? this.activeSymbols.map((a) => toExchangeSymbolForStream(exchange, a))
          : exchangeSymbols;
      entry.subscribedSymbols = currentExchangeSymbols;
      this.subscribeSeq += 1;
      const sub = buildSubscribePayload(exchange, currentExchangeSymbols, this.subscribeSeq);
      if (sub) {
        try {
          ws.send(sub);
        } catch (sendErr) {
          entry.lastError = redactSensitiveTokens(
            sendErr instanceof Error ? sendErr.message : 'Subscribe payload failed'
          );
        }
      }

      const pingPayload = buildPingPayload(exchange);
      if (pingPayload) {
        const timer = setInterval(() => {
          if (ws.readyState === 1) {
            try {
              ws.send(pingPayload);
            } catch {
              // ignore ping send error; close event will handle fallback
            }
          }
        }, 20_000);
        if (typeof timer.unref === 'function') timer.unref();
        this.pingTimers.set(exchange, timer);
      }

      this.emitStatus();
    });

    ws.addEventListener('message', (ev: unknown) => {
      if (!this.active || this.sockets.get(exchange) !== ws) return;
      const rawData = (ev as { data?: unknown })?.data;
      const text = typeof rawData === 'string' ? rawData : rawData ? String(rawData) : '';
      const tick = parseExchangeWsMessage(exchange, text);
      if (tick) {
        entry.messagesReceived += 1;
        entry.lastMessageAt = tick.receivedAt;
        this.ticks.set(`${exchange}:${tick.canonicalAssetId}`, tick);
        realtimeEventBus.emit({
          type: 'tick:update',
          data: {
            tick,
            emittedAt: tick.receivedAt,
          },
        });
      }
    });

    ws.addEventListener('error', (ev: unknown) => {
      if (!this.active || this.sockets.get(exchange) !== ws) return;
      const errMsg =
        ev && typeof ev === 'object' && 'message' in ev && typeof (ev as { message: unknown }).message === 'string'
          ? (ev as { message: string }).message
          : 'WebSocket connection error (exchange may restrict region or reset connection)';
      entry.lastError = redactSensitiveTokens(errMsg);
      this.emitStatus();
    });

    ws.addEventListener('close', () => {
      this.clearExchangeTimers(exchange);
      if (this.sockets.get(exchange) === ws) {
        this.sockets.delete(exchange);
      }
      if (!this.active) {
        entry.state = 'DISCONNECTED';
        entry.transport = 'NONE';
        this.emitStatus();
        return;
      }

      entry.reconnectAttempts += 1;
      entry.state = 'DEGRADED_REST_FALLBACK';
      entry.transport = 'REST_FALLBACK';
      const exp = Math.min(entry.reconnectAttempts - 1, 5);
      const jitterMs = Math.round(Math.random() * 500);
      const delayMs = Math.min(MAX_RECONNECT_BACKOFF_MS, 1_500 * Math.pow(2, exp) + jitterMs);
      entry.lastError =
        entry.lastError ??
        `WebSocket closed; REST fallback active, reconnect attempt #${entry.reconnectAttempts} scheduled in ${Math.round(delayMs / 1000)}s`;
      const rTimer = setTimeout(() => {
        if (this.active) {
          this.connectExchange(exchange, this.activeSymbols);
        }
      }, delayMs);
      if (typeof rTimer.unref === 'function') rTimer.unref();
      this.reconnectTimers.set(exchange, rTimer);
      this.emitStatus();
    });
  }

  private clearExchangeTimers(exchange: ExchangeId): void {
    const p = this.pingTimers.get(exchange);
    if (p) {
      clearInterval(p);
      this.pingTimers.delete(exchange);
    }
    const r = this.reconnectTimers.get(exchange);
    if (r) {
      clearTimeout(r);
      this.reconnectTimers.delete(exchange);
    }
  }

  /**
   * Refreshes real REST ticker prices for any watched exchange currently degraded
   * or disconnected from WebSocket so monitoring stays accurate without fabricating ticks.
   */
  public async refreshRestFallbackTicks(
    exchanges?: ExchangeId[],
    canonicalAssets?: string[]
  ): Promise<{ updated: number; errors: string[] }> {
    const targetExchanges = exchanges && exchanges.length > 0 ? exchanges : this.activeExchanges;
    const targetAssets = canonicalAssets && canonicalAssets.length > 0 ? canonicalAssets : this.activeSymbols;
    const errors: string[] = [];
    let updated = 0;

    for (const ex of targetExchanges) {
      const entry = this.health.get(ex);
      if (!entry || entry.state === 'CONNECTED') continue;
      for (const asset of targetAssets) {
        const symbol = toExchangeSymbolForStream(ex, asset);
        const res = await fetchTickerForExchange(ex, symbol);
        if (res.lastPrice !== null) {
          const tick: StreamTickerTick = {
            exchange: ex,
            canonicalAssetId: asset,
            exchangeSymbol: symbol,
            lastPrice: res.lastPrice,
            bidPrice: res.bidPrice,
            askPrice: res.askPrice,
            spreadBps: res.spreadBps,
            exchangeTimestamp: res.exchangeTimestamp,
            receivedAt: res.fetchedAt,
            transport: 'REST_FALLBACK',
          };
          this.ticks.set(`${ex}:${asset}`, tick);
          this.fallbackCoveredAssets.add(asset);
          entry.state = 'DEGRADED_REST_FALLBACK';
          entry.transport = 'REST_FALLBACK';
          entry.lastMessageAt = res.fetchedAt;
          updated += 1;
          realtimeEventBus.emit({
            type: 'tick:update',
            data: {
              tick,
              emittedAt: res.fetchedAt,
            },
          });
        } else if (res.error) {
          errors.push(`${ex.toUpperCase()} ${symbol}: ${res.error}`);
        }
      }
    }

    if (updated > 0) {
      this.emitStatus();
    }

    return { updated, errors };
  }

  public stop(): MarketStreamStatus {
    this.active = false;
    this.clearFallbackTimers();
    for (const ex of SUPPORTED_EXCHANGES) {
      this.clearExchangeTimers(ex);
      const ws = this.sockets.get(ex);
      if (ws) {
        try {
          ws.close(1000, 'Stream stopped');
        } catch {
          // ignore close errors
        }
        this.sockets.delete(ex);
      }
      const entry = this.health.get(ex);
      if (entry) {
        entry.state = 'DISCONNECTED';
        entry.transport = 'NONE';
        entry.subscribedSymbols = [];
      }
    }
    const status = this.getStatus();
    this.emitStatus();
    return status;
  }

  public getLatestTick(exchange: ExchangeId, canonicalAssetId: string): StreamTickerTick | null {
    return this.ticks.get(`${exchange}:${canonicalAssetId.toUpperCase().trim()}`) ?? null;
  }

  public isAssetFeedFresh(
    exchange: ExchangeId,
    canonicalAssetId: string,
    maxAgeMs = STALE_TICK_THRESHOLD_MS,
    nowMs = Date.now()
  ): boolean {
    const tick = this.getLatestTick(exchange, canonicalAssetId);
    if (!tick) return false;
    const receivedMs = Date.parse(tick.receivedAt);
    if (!Number.isFinite(receivedMs) || nowMs - receivedMs > maxAgeMs) return false;
    if (tick.exchangeTimestamp !== null && Number.isFinite(tick.exchangeTimestamp)) {
      return nowMs - tick.exchangeTimestamp <= maxAgeMs * 2;
    }
    return true;
  }

  public getStatus(nowMs = Date.now()): MarketStreamStatus {
    const assetHealth: FeedAssetHealth[] = [];
    for (const ex of this.activeExchanges) {
      for (const asset of this.activeSymbols) {
        const tick = this.ticks.get(`${ex}:${asset}`) ?? null;
        const receivedMs = tick ? Date.parse(tick.receivedAt) : NaN;
        const ageMs = Number.isFinite(receivedMs) ? Math.max(0, nowMs - receivedMs) : null;
        const exchangeLagMs =
          tick?.exchangeTimestamp !== null && tick?.exchangeTimestamp !== undefined && Number.isFinite(receivedMs)
            ? Math.max(0, receivedMs - tick.exchangeTimestamp)
            : null;
        assetHealth.push({
          exchange: ex,
          canonicalAssetId: asset,
          exchangeSymbol: toExchangeSymbolForStream(ex, asset),
          transport: tick ? tick.transport : 'NONE',
          lastReceivedAt: tick?.receivedAt ?? null,
          exchangeTimestamp: tick?.exchangeTimestamp ?? null,
          ageMs,
          exchangeLagMs,
          stale: ageMs === null || ageMs > STALE_TICK_THRESHOLD_MS,
          spreadBps: tick?.spreadBps ?? null,
        });
      }
    }

    const totalAssets = this.activeSymbols.length;
    const coveredCount = this.activeSymbols.filter(
      (a) =>
        this.fallbackCoveredAssets.has(a) ||
        this.activeExchanges.some((ex) => this.ticks.has(`${ex}:${a}`))
    ).length;
    const fallbackQueueCoveragePct =
      totalAssets > 0 ? Number(((coveredCount / totalAssets) * 100).toFixed(1)) : 100;

    return {
      active: this.active,
      updatedAt: new Date(nowMs).toISOString(),
      exchanges: SUPPORTED_EXCHANGES.map((ex) => ({ ...this.health.get(ex)! })),
      liveTicks: Array.from(this.ticks.values()).sort((a, b) =>
        `${a.canonicalAssetId}:${a.exchange}`.localeCompare(`${b.canonicalAssetId}:${b.exchange}`)
      ),
      assetHealth,
      fallbackQueueCoveragePct,
    };
  }
}

export const marketStreamManager = new MarketStreamManager();
