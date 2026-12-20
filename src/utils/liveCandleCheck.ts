import type {
  OhlcvCandle,
  ResearchSetupResult,
  StreamTickerTick,
  Timeframe,
} from '../types/market.ts';

export type LiveCandleFeedState = 'LIVE_WS' | 'LIVE_REST' | 'STALE' | 'SNAPSHOT';

export interface LiveSetupProximity {
  entryDeltaPct: number | null;
  entryDeltaBps: number | null;
  stopDeltaPct: number | null;
  stopBreached: boolean;
  targetDeltaPct: number | null;
  targetReached: boolean;
}

export interface LiveCandleCheckState {
  feedState: LiveCandleFeedState;
  livePrice: number | null;
  livePriceSource: 'WEBSOCKET' | 'REST_FALLBACK' | 'FORMING_CANDLE' | 'CLOSED_CANDLE' | 'NONE';
  tickAgeMs: number | null;
  formingCandle: OhlcvCandle | null;
  deltaFromClose: number | null;
  deltaFromClosePct: number | null;
  deltaFromCloseBps: number | null;
  barOpenTime: number | null;
  barCloseTime: number | null;
  countdownMs: number | null;
  barExpired: boolean;
  setupProximity: LiveSetupProximity | null;
}

export const TIMEFRAME_MS: Record<Timeframe, number> = {
  '3m': 3 * 60_000,
  '5m': 5 * 60_000,
  '15m': 15 * 60_000,
  '1h': 60 * 60_000,
  '4h': 4 * 60 * 60_000,
  '1d': 24 * 60 * 60_000,
  '1w': 7 * 24 * 60 * 60_000,
};

export function formatCountdown(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return '—';
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(totalSec / 86_400);
  const hours = Math.floor((totalSec % 86_400) / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  if (days > 0) return `${days}d ${pad(hours)}:${pad(mins)}:${pad(secs)}`;
  if (hours > 0) return `${pad(hours)}:${pad(mins)}:${pad(secs)}`;
  return `${pad(mins)}:${pad(secs)}`;
}

export function formatAxisTime(
  openTimeMs: number,
  timeframe: Timeframe | undefined,
  timezone: string
): string {
  const date = new Date(openTimeMs);
  if (Number.isNaN(date.getTime())) return '';
  try {
    const isMacro = timeframe === '1d' || timeframe === '1w';
    if (isMacro) {
      return new Intl.DateTimeFormat('en-GB', {
        timeZone: timezone,
        month: 'short',
        day: '2-digit',
      }).format(date);
    }
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone,
      month: timeframe === '4h' ? 'short' : undefined,
      day: timeframe === '4h' ? '2-digit' : undefined,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(date);
  } catch {
    return date.toISOString().slice(11, 16);
  }
}

export function computeLiveSetupProximity(
  livePrice: number | null,
  setup: ResearchSetupResult | null | undefined
): LiveSetupProximity | null {
  if (livePrice === null || !Number.isFinite(livePrice) || livePrice <= 0) return null;
  if (!setup || !setup.validGeometry) return null;
  if (setup.direction !== 'LONG' && setup.direction !== 'SHORT') return null;

  const isLong = setup.direction === 'LONG';
  const entry = setup.referenceEntry;
  const stop = setup.stopLossReference;
  const target = setup.targetReference;

  const entryDeltaPct =
    entry !== null && Number.isFinite(entry) && entry > 0
      ? ((livePrice - entry) / entry) * 100
      : null;
  const entryDeltaBps = entryDeltaPct !== null ? entryDeltaPct * 100 : null;

  let stopDeltaPct: number | null = null;
  let stopBreached = false;
  if (stop !== null && Number.isFinite(stop) && stop > 0) {
    stopDeltaPct = isLong
      ? ((livePrice - stop) / livePrice) * 100
      : ((stop - livePrice) / livePrice) * 100;
    stopBreached = isLong ? livePrice <= stop : livePrice >= stop;
  }

  let targetDeltaPct: number | null = null;
  let targetReached = false;
  if (target !== null && Number.isFinite(target) && target > 0) {
    targetDeltaPct = isLong
      ? ((target - livePrice) / livePrice) * 100
      : ((livePrice - target) / livePrice) * 100;
    targetReached = isLong ? livePrice >= target : livePrice <= target;
  }

  return {
    entryDeltaPct,
    entryDeltaBps,
    stopDeltaPct,
    stopBreached,
    targetDeltaPct,
    targetReached,
  };
}

/**
 * Computes a truthful, non-fabricated live candle check state.
 * Closed candles are never mutated; forming preview merges real live ticks only
 * when a genuine exchange forming candle is supplied.
 */
export function computeLiveCandleCheck(params: {
  closedCandles: OhlcvCandle[];
  formingCandle?: OhlcvCandle | null;
  liveTick?: StreamTickerTick | null;
  timeframe?: Timeframe;
  setup?: ResearchSetupResult | null;
  nowMs?: number;
  wsStaleThresholdMs?: number;
  restStaleThresholdMs?: number;
}): LiveCandleCheckState {
  const nowMs = params.nowMs ?? Date.now();
  const wsStaleMs = params.wsStaleThresholdMs ?? 15_000;
  const restStaleMs = params.restStaleThresholdMs ?? 30_000;
  const lastClosed =
    params.closedCandles.length > 0
      ? params.closedCandles[params.closedCandles.length - 1]
      : null;

  const tick =
    params.liveTick &&
    Number.isFinite(params.liveTick.lastPrice) &&
    params.liveTick.lastPrice > 0
      ? params.liveTick
      : null;

  let tickAgeMs: number | null = null;
  let feedState: LiveCandleFeedState = 'SNAPSHOT';
  if (tick) {
    const parsedReceived = Date.parse(tick.receivedAt);
    const refTs = Number.isFinite(parsedReceived)
      ? parsedReceived
      : tick.exchangeTimestamp && Number.isFinite(tick.exchangeTimestamp)
        ? tick.exchangeTimestamp
        : nowMs;
    tickAgeMs = Math.max(0, nowMs - refTs);
    if (tick.transport === 'WEBSOCKET') {
      feedState = tickAgeMs <= wsStaleMs ? 'LIVE_WS' : 'STALE';
    } else {
      feedState = tickAgeMs <= restStaleMs ? 'LIVE_REST' : 'STALE';
    }
  }

  // Only treat formingCandle as forming if it is genuinely unclosed and after (or equal to) lastClosed
  const rawForming =
    params.formingCandle &&
    !params.formingCandle.isClosed &&
    Number.isFinite(params.formingCandle.open) &&
    Number.isFinite(params.formingCandle.high) &&
    Number.isFinite(params.formingCandle.low) &&
    Number.isFinite(params.formingCandle.close) &&
    (!lastClosed || params.formingCandle.openTime > lastClosed.openTime)
      ? params.formingCandle
      : null;

  const tfDurationMs = params.timeframe ? TIMEFRAME_MS[params.timeframe] : null;
  let barOpenTime: number | null = null;
  let barCloseTime: number | null = null;
  if (rawForming) {
    barOpenTime = rawForming.openTime;
    barCloseTime = rawForming.closeTime;
  } else if (lastClosed && tfDurationMs) {
    barOpenTime = lastClosed.openTime + tfDurationMs;
    barCloseTime = lastClosed.openTime + tfDurationMs * 2 - 1;
  }

  const countdownMs = barCloseTime !== null ? Math.max(0, barCloseTime - nowMs) : null;
  const barExpired = barCloseTime !== null ? nowMs >= barCloseTime : false;

  // Build non-mutating forming preview ONLY from genuine forming candle data,
  // optionally extending its close/high/low with a live tick inside the bar window.
  let mergedForming: OhlcvCandle | null = null;
  if (rawForming) {
    const canApplyTick =
      tick !== null &&
      tick.lastPrice > 0 &&
      (tick.exchangeTimestamp === null || tick.exchangeTimestamp >= rawForming.openTime);
    if (canApplyTick && tick) {
      mergedForming = {
        ...rawForming,
        close: tick.lastPrice,
        high: Math.max(rawForming.high, tick.lastPrice),
        low: Math.min(rawForming.low, tick.lastPrice),
        isClosed: false,
      };
    } else {
      mergedForming = { ...rawForming, isClosed: false };
    }
  }

  let livePrice: number | null = null;
  let livePriceSource: LiveCandleCheckState['livePriceSource'] = 'NONE';
  if (tick) {
    livePrice = tick.lastPrice;
    livePriceSource = tick.transport;
  } else if (mergedForming) {
    livePrice = mergedForming.close;
    livePriceSource = 'FORMING_CANDLE';
  } else if (lastClosed) {
    livePrice = lastClosed.close;
    livePriceSource = 'CLOSED_CANDLE';
  }

  const hasDeltaRef =
    livePrice !== null && lastClosed !== null && Number.isFinite(lastClosed.close) && lastClosed.close > 0;
  const deltaFromClose = hasDeltaRef && livePrice !== null && lastClosed !== null
    ? livePrice - lastClosed.close
    : null;
  const deltaFromClosePct =
    deltaFromClose !== null && lastClosed !== null
      ? (deltaFromClose / lastClosed.close) * 100
      : null;
  const deltaFromCloseBps = deltaFromClosePct !== null ? deltaFromClosePct * 100 : null;

  return {
    feedState,
    livePrice,
    livePriceSource,
    tickAgeMs,
    formingCandle: mergedForming,
    deltaFromClose,
    deltaFromClosePct,
    deltaFromCloseBps,
    barOpenTime,
    barCloseTime,
    countdownMs,
    barExpired,
    setupProximity: computeLiveSetupProximity(livePrice, params.setup),
  };
}
