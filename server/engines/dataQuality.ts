import {
  TIMEFRAME_MS,
  type DataQualityCheckItem,
  type DataQualityReport,
  type OhlcvCandle,
  type OrderBookSnapshot,
  type TickerSnapshot,
  type Timeframe,
} from '../../src/types/market.ts';

export interface DataQualityOptions {
  timeframe: Timeframe;
  minClosedCandles?: number;
  maxOrderBookAgeSec?: number;
  providerErrors?: string[];
  ticker?: TickerSnapshot | null;
  orderBook?: OrderBookSnapshot | null;
  nowMs?: number;
  requireOrderBook?: boolean;
}

export function extractClosedCandles(candles: OhlcvCandle[], timeframe: Timeframe, nowMs = Date.now()): {
  closedCandles: OhlcvCandle[];
  formingCount: number;
  futureCount: number;
} {
  const tfMs = TIMEFRAME_MS[timeframe];
  const closedCandles: OhlcvCandle[] = [];
  let formingCount = 0;
  let futureCount = 0;

  for (const c of candles) {
    if (!Number.isFinite(c.openTime) || c.openTime > nowMs + 1000) {
      futureCount += 1;
      continue;
    }
    const closeDeadline = Math.max(c.closeTime, c.openTime + tfMs);
    if (c.isClosed && nowMs >= closeDeadline - 1000) {
      closedCandles.push(c);
    } else {
      formingCount += 1;
    }
  }

  return { closedCandles, formingCount, futureCount };
}

export function validateMarketDataQuality(
  rawCandles: OhlcvCandle[],
  options: DataQualityOptions
): { report: DataQualityReport; validClosedCandles: OhlcvCandle[] } {
  const nowMs = options.nowMs ?? Date.now();
  const minClosedCandles = options.minClosedCandles ?? 60;
  const maxOrderBookAgeSec = options.maxOrderBookAgeSec ?? 5;
  const tfMs = TIMEFRAME_MS[options.timeframe];
  const checks: DataQualityCheckItem[] = [];
  const blockingReasons: string[] = [];

  const providerErrors = options.providerErrors ?? [];
  if (providerErrors.length > 0) {
    checks.push({
      code: 'PROVIDER_ERRORS',
      label: 'Exchange Provider Errors',
      status: 'BLOCKED',
      detail: providerErrors.join(' | '),
    });
    blockingReasons.push(`Provider errors detected: ${providerErrors[0]}`);
  } else {
    checks.push({
      code: 'PROVIDER_ERRORS',
      label: 'Exchange Provider Errors',
      status: 'PASS',
      detail: 'No provider errors reported',
    });
  }

  // Separate forming and future-dated candles from completed candles
  const { closedCandles, formingCount, futureCount } = extractClosedCandles(rawCandles, options.timeframe, nowMs);
  checks.push({
    code: 'FORMING_CANDLE_EXCLUSION',
    label: 'Forming & Future Candle Exclusion',
    status: futureCount > 0 ? 'BLOCKED' : 'PASS',
    detail:
      futureCount > 0
        ? `Blocked: detected ${futureCount} future-dated candle(s) with openTime ahead of evaluation clock (excluded ${formingCount} forming candle(s))`
        : formingCount > 0
          ? `Excluded ${formingCount} incomplete/forming candle(s) from deterministic analysis`
          : 'All candles verified closed and strictly <= evaluation clock',
  });
  if (futureCount > 0) {
    blockingReasons.push(`Detected ${futureCount} future-dated candle timestamp(s) ahead of evaluation clock`);
  }

  // Sort closed candles ascending by openTime for gap/duplicate inspection
  const sorted = [...closedCandles].sort((a, b) => a.openTime - b.openTime);

  let duplicateTimestampsCount = 0;
  let missingIntervalsCount = 0;
  let invalidOhlcCount = 0;
  let invalidVolumeCount = 0;
  const validClosedCandles: OhlcvCandle[] = [];
  let prevOpenTime: number | null = null;

  for (const c of sorted) {
    const ohlcValid =
      Number.isFinite(c.open) &&
      Number.isFinite(c.high) &&
      Number.isFinite(c.low) &&
      Number.isFinite(c.close) &&
      c.open > 0 &&
      c.high > 0 &&
      c.low > 0 &&
      c.close > 0 &&
      c.high >= Math.max(c.open, c.close, c.low) &&
      c.low <= Math.min(c.open, c.close, c.high);

    if (!ohlcValid) {
      invalidOhlcCount += 1;
      continue;
    }

    if (!Number.isFinite(c.volume) || c.volume < 0) {
      invalidVolumeCount += 1;
      continue;
    }

    if (prevOpenTime !== null) {
      const diff = c.openTime - prevOpenTime;
      if (diff === 0) {
        duplicateTimestampsCount += 1;
        continue;
      }
      if (diff > tfMs * 1.5) {
        missingIntervalsCount += Math.round(diff / tfMs) - 1;
      }
    }

    prevOpenTime = c.openTime;
    validClosedCandles.push(c);
  }

  // Check 1: Minimum closed candles
  if (validClosedCandles.length < minClosedCandles) {
    const msg = `Insufficient closed candles: ${validClosedCandles.length} < minimum ${minClosedCandles}`;
    checks.push({ code: 'MIN_CLOSED_CANDLES', label: `Minimum ${minClosedCandles} Closed Candles`, status: 'BLOCKED', detail: msg });
    blockingReasons.push(msg);
  } else {
    checks.push({
      code: 'MIN_CLOSED_CANDLES',
      label: `Minimum ${minClosedCandles} Closed Candles`,
      status: 'PASS',
      detail: `${validClosedCandles.length} valid closed candles available`,
    });
  }

  // Check 2: Invalid OHLC values
  if (invalidOhlcCount > 0) {
    const msg = `Detected ${invalidOhlcCount} candle(s) with invalid OHLC relationships or non-positive prices`;
    checks.push({ code: 'INVALID_OHLC', label: 'OHLC Price Integrity', status: 'BLOCKED', detail: msg });
    blockingReasons.push(msg);
  } else {
    checks.push({ code: 'INVALID_OHLC', label: 'OHLC Price Integrity', status: 'PASS', detail: 'All candles pass OHLC bounds' });
  }

  // Check 3: Invalid volume
  if (invalidVolumeCount > 0) {
    const msg = `Detected ${invalidVolumeCount} candle(s) with negative or invalid volume`;
    checks.push({ code: 'INVALID_VOLUME', label: 'Volume Validity', status: 'BLOCKED', detail: msg });
    blockingReasons.push(msg);
  } else {
    checks.push({ code: 'INVALID_VOLUME', label: 'Volume Validity', status: 'PASS', detail: 'All candle volumes are finite and >= 0' });
  }

  // Check 4: Duplicate timestamps
  if (duplicateTimestampsCount > 0) {
    const msg = `Detected ${duplicateTimestampsCount} duplicate candle timestamp(s)`;
    checks.push({ code: 'DUPLICATE_TIMESTAMPS', label: 'Duplicate Timestamps', status: 'BLOCKED', detail: msg });
    blockingReasons.push(msg);
  } else {
    checks.push({ code: 'DUPLICATE_TIMESTAMPS', label: 'Duplicate Timestamps', status: 'PASS', detail: 'No duplicate timestamps' });
  }

  // Check 5: Missing candle intervals
  if (missingIntervalsCount > 0) {
    const msg = `Detected ${missingIntervalsCount} missing candle interval(s) in series`;
    checks.push({ code: 'MISSING_INTERVALS', label: 'Continuous Candle Intervals', status: 'BLOCKED', detail: msg });
    blockingReasons.push(msg);
  } else {
    checks.push({ code: 'MISSING_INTERVALS', label: 'Continuous Candle Intervals', status: 'PASS', detail: 'No interval gaps detected' });
  }

  // Check 6: Stale candles (latest closed candle closeTime must be within 2.5x timeframe + 60s grace)
  const latestClosed = validClosedCandles[validClosedCandles.length - 1];
  const latestClosedCandleAgeMs = latestClosed ? Math.max(0, nowMs - Math.max(latestClosed.closeTime, latestClosed.openTime + tfMs)) : null;
  const maxStaleMs = tfMs * 2 + 60_000;
  if (latestClosedCandleAgeMs === null) {
    const msg = 'No closed candle available to evaluate freshness';
    checks.push({ code: 'STALE_CANDLES', label: 'Candle Freshness', status: 'BLOCKED', detail: msg });
    blockingReasons.push(msg);
  } else if (latestClosedCandleAgeMs > maxStaleMs) {
    const msg = `Latest closed candle is stale (${Math.round(latestClosedCandleAgeMs / 1000)}s old > max ${Math.round(maxStaleMs / 1000)}s)`;
    checks.push({ code: 'STALE_CANDLES', label: 'Candle Freshness', status: 'BLOCKED', detail: msg });
    blockingReasons.push(msg);
  } else {
    checks.push({
      code: 'STALE_CANDLES',
      label: 'Candle Freshness',
      status: 'PASS',
      detail: `Latest closed candle settled ${Math.round(latestClosedCandleAgeMs / 1000)}s ago`,
    });
  }

  // Check 7: Core market data fields (ticker)
  if (options.ticker !== undefined) {
    const t = options.ticker;
    const hasCore = t !== null && t.lastPrice !== null && t.bidPrice !== null && t.askPrice !== null;
    if (!hasCore) {
      const msg = 'Missing core ticker fields (lastPrice, bidPrice, or askPrice)';
      checks.push({ code: 'CORE_MARKET_FIELDS', label: 'Core Ticker Fields', status: 'BLOCKED', detail: msg });
      blockingReasons.push(msg);
    } else {
      checks.push({
        code: 'CORE_MARKET_FIELDS',
        label: 'Core Ticker Fields',
        status: 'PASS',
        detail: `Last=${t.lastPrice}, Bid=${t.bidPrice}, Ask=${t.askPrice}`,
      });
    }
  }

  // Check 8: Order-book freshness
  let orderBookAgeMs: number | null = null;
  if (options.requireOrderBook || options.orderBook !== undefined) {
    const book = options.orderBook ?? null;
    if (!book || book.bids.length === 0 || book.asks.length === 0) {
      const msg = 'Order book snapshot unavailable or empty';
      checks.push({ code: 'ORDER_BOOK_FRESHNESS', label: 'Order-Book Freshness', status: 'BLOCKED', detail: msg });
      if (options.requireOrderBook) blockingReasons.push(msg);
    } else {
      orderBookAgeMs = book.exchangeTimestamp !== null ? Math.max(0, nowMs - book.exchangeTimestamp) : book.ageMs;
      if (orderBookAgeMs === null) {
        const msg = 'Order book exchange timestamp missing; freshness cannot be verified';
        checks.push({ code: 'ORDER_BOOK_FRESHNESS', label: 'Order-Book Freshness', status: 'BLOCKED', detail: msg });
        if (options.requireOrderBook) blockingReasons.push(msg);
      } else if (orderBookAgeMs > maxOrderBookAgeSec * 1000) {
        const msg = `Order book is stale (${(orderBookAgeMs / 1000).toFixed(2)}s > ${maxOrderBookAgeSec}s threshold)`;
        checks.push({ code: 'ORDER_BOOK_FRESHNESS', label: 'Order-Book Freshness', status: 'FAIL', detail: msg });
        if (options.requireOrderBook) blockingReasons.push(msg);
      } else {
        checks.push({
          code: 'ORDER_BOOK_FRESHNESS',
          label: 'Order-Book Freshness',
          status: 'PASS',
          detail: `Order book age ${(orderBookAgeMs / 1000).toFixed(2)}s <= ${maxOrderBookAgeSec}s`,
        });
      }
    }
  }

  const passed = blockingReasons.length === 0;
  return {
    report: {
      passed,
      status: passed ? 'PASS' : 'BLOCKED',
      totalCandlesReceived: rawCandles.length,
      closedCandlesCount: validClosedCandles.length,
      formingCandlesExcluded: formingCount,
      missingIntervalsCount,
      duplicateTimestampsCount,
      invalidOhlcCount,
      invalidVolumeCount,
      latestClosedCandleAgeMs,
      orderBookAgeMs,
      checks,
      blockingReasons,
      evaluatedAt: new Date(nowMs).toISOString(),
    },
    validClosedCandles,
  };
}
