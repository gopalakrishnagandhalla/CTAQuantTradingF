import type {
  CandidateDirection,
  CheckStatus,
  DirectionalBias,
  LiquidityAnalysisResult,
  LiquidityConfig,
  LiquidityIntelligenceResult,
  LiquidityPool,
  LiquiditySweepEvent,
  LiquidityZoneValidation,
  MarketStructureResult,
  MtfLiquidityAlignmentResult,
  MtfLiquidityTimeframeSummary,
  OhlcvCandle,
  OrderBookAbsorptionMetrics,
  OrderBookImbalanceMetrics,
  OrderBookLevel,
  OrderBookSnapshot,
  SmcConfig,
  StopHuntPattern,
} from '../../src/types/market.ts';
import { analyzeMarketStructure } from './structure.ts';

export const DEFAULT_LIQUIDITY_CONFIG: LiquidityConfig = {
  testNotionalUsdt: 1000,
  maxSpreadBps: 8,
  maxSlippageBps: 10,
  minVisibleDepthUsdt: 10000,
  maxOrderBookAgeSec: 5,
};

const DISCLAIMER =
  'Hypothetical visible-order-book estimate only. Does not guarantee fills and excludes exchange fees, network latency, queue priority, hidden liquidity, or future price movement.';

const MAX_FUTURE_CLOCK_SKEW_MS = 60_000;

function isValidConfig(config: LiquidityConfig): boolean {
  return (
    Number.isFinite(config.testNotionalUsdt) &&
    config.testNotionalUsdt > 0 &&
    Number.isFinite(config.maxSpreadBps) &&
    config.maxSpreadBps >= 0 &&
    Number.isFinite(config.maxSlippageBps) &&
    config.maxSlippageBps >= 0 &&
    Number.isFinite(config.minVisibleDepthUsdt) &&
    config.minVisibleDepthUsdt >= 0 &&
    Number.isFinite(config.maxOrderBookAgeSec) &&
    config.maxOrderBookAgeSec > 0
  );
}

function validateOrderBookQuantityNormalization(
  orderBook: OrderBookSnapshot,
  levelsToCheck: OrderBookLevel[]
): { normalized: boolean; reason: string | null } {
  if (!orderBook.quantityNormalized) {
    return {
      normalized: false,
      reason: `Order-book quantity unit (${orderBook.quantityUnit}) is not normalized with verified contract specifications; refusing to compute quote notional`,
    };
  }

  if (orderBook.quantityUnit === 'UNKNOWN') {
    return {
      normalized: false,
      reason: 'Order-book quantity unit is UNKNOWN; refusing to compute quote notional',
    };
  }

  if (
    orderBook.quantityUnit === 'CONTRACT' &&
    (orderBook.contractMultiplier === null ||
      !Number.isFinite(orderBook.contractMultiplier) ||
      orderBook.contractMultiplier <= 0)
  ) {
    return {
      normalized: false,
      reason:
        'Contract-denominated order book is missing a valid positive contract multiplier; refusing to use unconverted contract quantities',
    };
  }

  for (const lvl of levelsToCheck) {
    if (!Number.isFinite(lvl.price) || lvl.price <= 0 || !Number.isFinite(lvl.rawQuantity) || lvl.rawQuantity <= 0) {
      return {
        normalized: false,
        reason: 'Order book contains invalid non-positive or non-finite price/quantity level',
      };
    }

    if (
      lvl.baseQuantity === null ||
      !Number.isFinite(lvl.baseQuantity) ||
      lvl.baseQuantity <= 0 ||
      lvl.quoteNotional === null ||
      !Number.isFinite(lvl.quoteNotional) ||
      lvl.quoteNotional <= 0
    ) {
      return {
        normalized: false,
        reason: 'Order-book level has unconverted baseQuantity or quoteNotional; failing closed',
      };
    }

    // Verify contract multiplier was actually applied for CONTRACT-denominated books
    if (orderBook.quantityUnit === 'CONTRACT' && orderBook.contractMultiplier !== null) {
      const expectedBase = lvl.rawQuantity * orderBook.contractMultiplier;
      const baseDrift = Math.abs(lvl.baseQuantity - expectedBase) / Math.max(expectedBase, 1e-12);
      if (baseDrift > 0.01) {
        return {
          normalized: false,
          reason: `Unconverted contract quantity detected (raw=${lvl.rawQuantity}, mult=${orderBook.contractMultiplier}, reported base=${lvl.baseQuantity})`,
        };
      }
    }

    // Verify quoteNotional matches price * baseQuantity (catches raw-contract * price errors)
    const expectedNotional = lvl.price * lvl.baseQuantity;
    const notionalDrift = Math.abs(lvl.quoteNotional - expectedNotional) / Math.max(expectedNotional, 1e-12);
    if (notionalDrift > 0.01) {
      return {
        normalized: false,
        reason: `Order-book quoteNotional (${lvl.quoteNotional}) inconsistent with price * baseQuantity (${expectedNotional.toFixed(4)})`,
      };
    }
  }

  return { normalized: true, reason: null };
}

export function evaluateLiquidityAndSlippage(
  orderBook: OrderBookSnapshot | null,
  candidateDirection: CandidateDirection,
  config: LiquidityConfig = DEFAULT_LIQUIDITY_CONFIG,
  nowMs = Date.now()
): LiquidityAnalysisResult {
  const evaluatedSide =
    candidateDirection === 'LONG' ? 'ASKS' : candidateDirection === 'SHORT' ? 'BIDS' : 'NONE';

  if (!isValidConfig(config)) {
    return {
      candidateDirection,
      evaluatedSide,
      status: 'BLOCKED',
      midPrice: null,
      bestBid: null,
      bestAsk: null,
      spread: null,
      spreadBps: null,
      visibleDepthUsdt: null,
      estimatedVwap: null,
      estimatedAvgFillPrice: null,
      estimatedSlippageBps: null,
      levelsConsumed: 0,
      orderBookTimestamp: orderBook?.exchangeTimestamp ?? null,
      orderBookAgeSec: null,
      quantityNormalized: false,
      config,
      checks: {
        quantityNormalization: 'BLOCKED',
        spread: 'BLOCKED',
        visibleDepth: 'BLOCKED',
        freshness: 'BLOCKED',
        slippage: 'BLOCKED',
      },
      blockingReasons: ['Invalid liquidity/slippage configuration thresholds'],
      disclaimer: DISCLAIMER,
    };
  }

  if (!orderBook || orderBook.bids.length === 0 || orderBook.asks.length === 0) {
    return {
      candidateDirection,
      evaluatedSide,
      status: 'BLOCKED',
      midPrice: null,
      bestBid: null,
      bestAsk: null,
      spread: null,
      spreadBps: null,
      visibleDepthUsdt: null,
      estimatedVwap: null,
      estimatedAvgFillPrice: null,
      estimatedSlippageBps: null,
      levelsConsumed: 0,
      orderBookTimestamp: orderBook?.exchangeTimestamp ?? null,
      orderBookAgeSec: null,
      quantityNormalized: Boolean(orderBook?.quantityNormalized),
      config,
      checks: {
        quantityNormalization: 'BLOCKED',
        spread: 'UNAVAILABLE',
        visibleDepth: 'UNAVAILABLE',
        freshness: 'BLOCKED',
        slippage: 'UNAVAILABLE',
      },
      blockingReasons: ['Order book snapshot is unavailable or empty'],
      disclaimer: DISCLAIMER,
    };
  }

  const blockingReasons: string[] = [];

  // Sort bids descending, asks ascending defensively
  const bids = [...orderBook.bids].sort((a, b) => b.price - a.price);
  const asks = [...orderBook.asks].sort((a, b) => a.price - b.price);

  const levelsToValidate =
    candidateDirection === 'LONG'
      ? asks
      : candidateDirection === 'SHORT'
        ? bids
        : [...bids.slice(0, 5), ...asks.slice(0, 5)];

  // 1. Quantity normalization check (fail closed if contract qty cannot be normalized or is inconsistent)
  const normCheck = validateOrderBookQuantityNormalization(orderBook, levelsToValidate);
  const qtyNormStatus: CheckStatus = normCheck.normalized ? 'PASS' : 'BLOCKED';
  if (!normCheck.normalized && normCheck.reason) {
    blockingReasons.push(normCheck.reason);
  }

  const bestBid = bids[0]?.price ?? null;
  const bestAsk = asks[0]?.price ?? null;
  const validTopOfBook =
    bestBid !== null &&
    bestAsk !== null &&
    Number.isFinite(bestBid) &&
    Number.isFinite(bestAsk) &&
    bestBid > 0 &&
    bestAsk > 0 &&
    bestAsk >= bestBid;

  const midPrice = validTopOfBook ? (bestBid + bestAsk) / 2 : null;
  const spread = validTopOfBook ? bestAsk - bestBid : null;
  const spreadBps =
    spread !== null && midPrice !== null && midPrice > 0 ? (spread / midPrice) * 10000 : null;

  // 2. Freshness check (reject missing timestamp, extreme future timestamp, or stale age)
  let orderBookAgeSec: number | null = null;
  let freshnessStatus: CheckStatus;

  if (orderBook.exchangeTimestamp !== null && Number.isFinite(orderBook.exchangeTimestamp)) {
    const rawAgeMs = nowMs - orderBook.exchangeTimestamp;
    if (rawAgeMs < -MAX_FUTURE_CLOCK_SKEW_MS) {
      freshnessStatus = 'BLOCKED';
      blockingReasons.push(
        `Order-book timestamp (${orderBook.exchangeTimestamp}) is anomalously ahead of reference clock`
      );
    } else {
      orderBookAgeSec = Math.max(0, rawAgeMs) / 1000;
      if (orderBookAgeSec > config.maxOrderBookAgeSec) {
        freshnessStatus = 'FAIL';
        blockingReasons.push(
          `Order book age ${orderBookAgeSec.toFixed(2)}s exceeds maximum ${config.maxOrderBookAgeSec}s`
        );
      } else {
        freshnessStatus = 'PASS';
      }
    }
  } else if (orderBook.ageMs !== null && Number.isFinite(orderBook.ageMs) && orderBook.ageMs >= 0) {
    orderBookAgeSec = orderBook.ageMs / 1000;
    if (orderBookAgeSec > config.maxOrderBookAgeSec) {
      freshnessStatus = 'FAIL';
      blockingReasons.push(
        `Order book age ${orderBookAgeSec.toFixed(2)}s exceeds maximum ${config.maxOrderBookAgeSec}s`
      );
    } else {
      freshnessStatus = 'PASS';
    }
  } else {
    freshnessStatus = 'BLOCKED';
    blockingReasons.push('Order-book exchange timestamp missing; cannot confirm freshness');
  }

  // 3. Spread check
  let spreadStatus: CheckStatus;
  if (spreadBps === null) {
    spreadStatus = 'BLOCKED';
    blockingReasons.push('Invalid or crossed top-of-book bid/ask quotes');
  } else if (spreadBps > config.maxSpreadBps) {
    spreadStatus = 'FAIL';
    blockingReasons.push(`Spread ${spreadBps.toFixed(2)} bps exceeds max ${config.maxSpreadBps} bps`);
  } else {
    spreadStatus = 'PASS';
  }

  // Fail closed if quantity normalization or top-of-book is invalid
  if (!normCheck.normalized || !validTopOfBook || midPrice === null) {
    return {
      candidateDirection,
      evaluatedSide,
      status: 'BLOCKED',
      midPrice,
      bestBid,
      bestAsk,
      spread,
      spreadBps,
      visibleDepthUsdt: null,
      estimatedVwap: null,
      estimatedAvgFillPrice: null,
      estimatedSlippageBps: null,
      levelsConsumed: 0,
      orderBookTimestamp: orderBook.exchangeTimestamp,
      orderBookAgeSec,
      quantityNormalized: normCheck.normalized,
      config,
      checks: {
        quantityNormalization: qtyNormStatus,
        spread: spreadStatus,
        visibleDepth: 'BLOCKED',
        freshness: freshnessStatus,
        slippage: 'BLOCKED',
      },
      blockingReasons,
      disclaimer: DISCLAIMER,
    };
  }

  // If no directional candidate exists, top-of-book checks run, but directional depth & slippage are UNAVAILABLE
  if (candidateDirection === 'NONE') {
    blockingReasons.push(
      'No directional candidate selected; cannot evaluate asks (LONG) or bids (SHORT) visible depth and slippage'
    );
    const nonDirectionalChecks: CheckStatus[] = [qtyNormStatus, spreadStatus, freshnessStatus];
    const overallStatus: CheckStatus = nonDirectionalChecks.includes('BLOCKED')
      ? 'BLOCKED'
      : nonDirectionalChecks.includes('FAIL')
        ? 'FAIL'
        : 'UNAVAILABLE';

    return {
      candidateDirection,
      evaluatedSide: 'NONE',
      status: overallStatus,
      midPrice,
      bestBid,
      bestAsk,
      spread,
      spreadBps,
      visibleDepthUsdt: null,
      estimatedVwap: null,
      estimatedAvgFillPrice: null,
      estimatedSlippageBps: null,
      levelsConsumed: 0,
      orderBookTimestamp: orderBook.exchangeTimestamp,
      orderBookAgeSec,
      quantityNormalized: normCheck.normalized,
      config,
      checks: {
        quantityNormalization: qtyNormStatus,
        spread: spreadStatus,
        visibleDepth: 'UNAVAILABLE',
        freshness: freshnessStatus,
        slippage: 'UNAVAILABLE',
      },
      blockingReasons,
      disclaimer: DISCLAIMER,
    };
  }

  // Evaluate candidate side strictly: LONG -> asks, SHORT -> bids
  const levels = candidateDirection === 'SHORT' ? bids : asks;
  const referenceBest = candidateDirection === 'SHORT' ? bestBid : bestAsk;

  let visibleDepthUsdt = 0;
  let remainingNotional = config.testNotionalUsdt;
  let filledNotional = 0;
  let filledBaseQty = 0;
  let levelsConsumed = 0;

  for (const lvl of levels) {
    if (
      lvl.baseQuantity === null ||
      lvl.quoteNotional === null ||
      lvl.price <= 0 ||
      lvl.baseQuantity <= 0 ||
      lvl.quoteNotional <= 0
    ) {
      continue;
    }
    visibleDepthUsdt += lvl.quoteNotional;

    if (remainingNotional > 1e-9) {
      const takeNotional = Math.min(remainingNotional, lvl.quoteNotional);
      const takeBase = takeNotional / lvl.price;
      filledNotional += takeNotional;
      filledBaseQty += takeBase;
      remainingNotional -= takeNotional;
      levelsConsumed += 1;
    }
  }

  // 4. Visible depth threshold
  let visibleDepthStatus: CheckStatus;
  if (visibleDepthUsdt < config.minVisibleDepthUsdt) {
    visibleDepthStatus = 'FAIL';
    blockingReasons.push(
      `Candidate-side (${evaluatedSide}) visible depth ${visibleDepthUsdt.toFixed(2)} USDT < minimum ${config.minVisibleDepthUsdt} USDT`
    );
  } else {
    visibleDepthStatus = 'PASS';
  }

  // 5. Hypothetical VWAP & slippage vs mid-price
  let estimatedVwap: number | null = null;
  let estimatedSlippageBps: number | null = null;
  let slippageStatus: CheckStatus;

  if (remainingNotional > 1e-6 || filledBaseQty <= 0) {
    slippageStatus = 'BLOCKED';
    blockingReasons.push(
      `Insufficient visible ${evaluatedSide} depth (${visibleDepthUsdt.toFixed(2)} USDT) to fill test notional ${config.testNotionalUsdt} USDT`
    );
  } else {
    estimatedVwap = filledNotional / filledBaseQty;
    const adverseDiff =
      candidateDirection === 'SHORT'
        ? Math.max(0, midPrice - estimatedVwap)
        : Math.max(0, estimatedVwap - midPrice);
    estimatedSlippageBps = midPrice > 0 ? (adverseDiff / midPrice) * 10000 : null;

    if (estimatedSlippageBps === null || !Number.isFinite(estimatedSlippageBps)) {
      slippageStatus = 'BLOCKED';
      blockingReasons.push('Unable to compute estimated slippage');
    } else if (estimatedSlippageBps > config.maxSlippageBps) {
      slippageStatus = 'FAIL';
      blockingReasons.push(
        `Estimated slippage ${estimatedSlippageBps.toFixed(2)} bps exceeds max ${config.maxSlippageBps} bps (reference best=${referenceBest})`
      );
    } else {
      slippageStatus = 'PASS';
    }
  }

  const checkStatuses: CheckStatus[] = [
    qtyNormStatus,
    spreadStatus,
    visibleDepthStatus,
    freshnessStatus,
    slippageStatus,
  ];
  const overallStatus: CheckStatus = checkStatuses.includes('BLOCKED')
    ? 'BLOCKED'
    : checkStatuses.includes('FAIL')
      ? 'FAIL'
      : checkStatuses.includes('UNAVAILABLE')
        ? 'UNAVAILABLE'
        : 'PASS';

  return {
    candidateDirection,
    evaluatedSide,
    status: overallStatus,
    midPrice,
    bestBid,
    bestAsk,
    spread,
    spreadBps,
    visibleDepthUsdt,
    estimatedVwap,
    estimatedAvgFillPrice: estimatedVwap,
    estimatedSlippageBps,
    levelsConsumed,
    orderBookTimestamp: orderBook.exchangeTimestamp,
    orderBookAgeSec,
    quantityNormalized: normCheck.normalized,
    config,
    checks: {
      quantityNormalization: qtyNormStatus,
      spread: spreadStatus,
      visibleDepth: visibleDepthStatus,
      freshness: freshnessStatus,
      slippage: slippageStatus,
    },
    blockingReasons,
    disclaimer: DISCLAIMER,
  };
}

const HIDDEN_ORDERS_DISCLAIMER =
  'Derived strictly from observable OHLCV candles and visible exchange L2 order book snapshots. This engine does not access or claim visibility into hidden exchange stop-loss orders.';

function clusterSwingPools(
  swings: MarketStructureResult['swingPoints'],
  side: 'BUY_SIDE' | 'SELL_SIDE',
  tolerancePct = 0.0018
): { equalPools: LiquidityPool[]; singlePools: LiquidityPool[] } {
  const filtered = swings
    .filter((s) => (side === 'BUY_SIDE' ? s.type === 'HIGH' : s.type === 'LOW'))
    .slice(-14);

  const visited = new Set<number>();
  const equalPools: LiquidityPool[] = [];
  const singlePools: LiquidityPool[] = [];

  for (let i = 0; i < filtered.length; i += 1) {
    if (visited.has(i)) continue;
    visited.add(i);
    const seed = filtered[i];
    const members = [seed];

    for (let j = i + 1; j < filtered.length; j += 1) {
      if (visited.has(j)) continue;
      const cand = filtered[j];
      if (seed.price > 0 && Math.abs(cand.price - seed.price) / seed.price <= tolerancePct) {
        members.push(cand);
        visited.add(j);
      }
    }

    const prices = members.map((m) => m.price);
    const priceLow = Math.min(...prices);
    const priceHigh = Math.max(...prices);
    const referencePrice =
      prices.reduce((acc, p) => acc + p, 0) / Math.max(1, prices.length);

    if (members.length >= 2) {
      const kind = side === 'BUY_SIDE' ? 'EQUAL_HIGHS' : 'EQUAL_LOWS';
      equalPools.push({
        id: `${kind}-${members[0].openTime}`,
        side,
        kind,
        priceLow,
        priceHigh,
        referencePrice,
        touchCount: members.length,
        strength: Math.min(100, 55 + (members.length - 1) * 18),
        swept: false,
        sweptAtTime: null,
        description: `${members.length} observable swing ${side === 'BUY_SIDE' ? 'highs' : 'lows'} clustered near ${referencePrice.toFixed(4)}`,
      });
    } else {
      const kind = side === 'BUY_SIDE' ? 'SWING_HIGH_POOL' : 'SWING_LOW_POOL';
      singlePools.push({
        id: `${kind}-${seed.openTime}`,
        side,
        kind,
        priceLow,
        priceHigh,
        referencePrice,
        touchCount: 1,
        strength: 45,
        swept: false,
        sweptAtTime: null,
        description: `Observable prior swing ${side === 'BUY_SIDE' ? 'high' : 'low'} resting liquidity zone near ${referencePrice.toFixed(4)}`,
      });
    }
  }

  return { equalPools, singlePools };
}

export function computeOrderBookImbalance(
  orderBook: OrderBookSnapshot | null,
  topLevels = 12
): OrderBookImbalanceMetrics {
  if (!orderBook || !orderBook.quantityNormalized || orderBook.bids.length === 0 || orderBook.asks.length === 0) {
    return {
      available: false,
      bidDepthUsdt: null,
      askDepthUsdt: null,
      imbalanceRatio: null,
      topLevelsChecked: 0,
      bias: 'UNAVAILABLE',
    };
  }

  const bids = [...orderBook.bids].sort((a, b) => b.price - a.price).slice(0, topLevels);
  const asks = [...orderBook.asks].sort((a, b) => a.price - b.price).slice(0, topLevels);

  const normCheck = validateOrderBookQuantityNormalization(orderBook, [...bids, ...asks]);
  if (!normCheck.normalized) {
    return {
      available: false,
      bidDepthUsdt: null,
      askDepthUsdt: null,
      imbalanceRatio: null,
      topLevelsChecked: 0,
      bias: 'UNAVAILABLE',
    };
  }

  const bidDepthUsdt = bids.reduce((acc, lvl) => acc + (lvl.quoteNotional ?? 0), 0);
  const askDepthUsdt = asks.reduce((acc, lvl) => acc + (lvl.quoteNotional ?? 0), 0);
  const totalDepth = bidDepthUsdt + askDepthUsdt;
  if (totalDepth <= 0) {
    return {
      available: false,
      bidDepthUsdt: null,
      askDepthUsdt: null,
      imbalanceRatio: null,
      topLevelsChecked: 0,
      bias: 'UNAVAILABLE',
    };
  }

  const imbalanceRatio = Number(((bidDepthUsdt - askDepthUsdt) / totalDepth).toFixed(4));
  const bias: OrderBookImbalanceMetrics['bias'] =
    imbalanceRatio >= 0.15
      ? 'BID_DOMINANT'
      : imbalanceRatio <= -0.15
        ? 'ASK_DOMINANT'
        : 'BALANCED';

  return {
    available: true,
    bidDepthUsdt: Number(bidDepthUsdt.toFixed(2)),
    askDepthUsdt: Number(askDepthUsdt.toFixed(2)),
    imbalanceRatio,
    topLevelsChecked: Math.max(bids.length, asks.length),
    bias,
  };
}

export interface LiquidityIntelligenceConfig {
  equalLevelTolerancePct: number;
  sweepLookbackBars: number;
  sweepMinWickToBodyRatio: number;
  opposingPoolMaxProximityPct: number;
}

export const DEFAULT_LIQUIDITY_INTEL_CONFIG: LiquidityIntelligenceConfig = {
  equalLevelTolerancePct: 0.18,
  sweepLookbackBars: 12,
  sweepMinWickToBodyRatio: 1.1,
  opposingPoolMaxProximityPct: 0.25,
};

export function smcConfigToLiquidityIntelConfig(smc?: Partial<SmcConfig>): LiquidityIntelligenceConfig {
  return {
    equalLevelTolerancePct: smc?.equalLevelTolerancePct ?? 0.18,
    sweepLookbackBars: smc?.sweepLookbackBars ?? 12,
    sweepMinWickToBodyRatio: smc?.sweepMinWickToBodyRatio ?? 1.1,
    opposingPoolMaxProximityPct: 0.25,
  };
}

export interface AnalyzeLiquidityIntelligenceInput {
  closedCandles: OhlcvCandle[];
  structure?: MarketStructureResult | null;
  orderBook?: OrderBookSnapshot | null;
  candidateDirection?: CandidateDirection;
  config?: Partial<LiquidityIntelligenceConfig>;
  candles15m?: OhlcvCandle[] | null;
  candles1h?: OhlcvCandle[] | null;
  candles4h?: OhlcvCandle[] | null;
  nowMs?: number;
}

function summarizeTimeframeLiquidity(params: {
  timeframe: '15m' | '1h' | '4h';
  candles?: OhlcvCandle[] | null;
  candidateDirection: CandidateDirection;
  equalTolerancePct: number;
  sweepLookbackBars: number;
}): MtfLiquidityTimeframeSummary {
  const closed = (params.candles ?? []).filter((c) => c.isClosed);
  if (closed.length < 20) {
    return {
      timeframe: params.timeframe,
      dataStatus: 'BLOCKED',
      closedCandleCount: closed.length,
      equalHighsCount: 0,
      equalLowsCount: 0,
      nearestBuySidePool: null,
      nearestSellSidePool: null,
      recentAlignedSweep: false,
      recentOpposingSweep: false,
      bias: 'BLOCKED',
      notes: [`${params.timeframe} liquidity blocked (${closed.length} closed bars < 20 required)`],
    };
  }

  const struct = analyzeMarketStructure(closed, {
    equalLevelTolerancePct: params.equalTolerancePct,
    sweepLookbackBars: params.sweepLookbackBars,
  });
  const bsl = clusterSwingPools(struct.swingPoints, 'BUY_SIDE', params.equalTolerancePct / 100);
  const ssl = clusterSwingPools(struct.swingPoints, 'SELL_SIDE', params.equalTolerancePct / 100);
  const lastPrice = closed[closed.length - 1].close;

  const nearestBuy =
    [...bsl.equalPools, ...bsl.singlePools]
      .filter((p) => p.referencePrice > lastPrice)
      .sort((a, b) => a.referencePrice - b.referencePrice)[0]?.referencePrice ?? null;
  const nearestSell =
    [...ssl.equalPools, ...ssl.singlePools]
      .filter((p) => p.referencePrice < lastPrice)
      .sort((a, b) => b.referencePrice - a.referencePrice)[0]?.referencePrice ?? null;

  const tail = closed.slice(-Math.min(closed.length, params.sweepLookbackBars));
  let sweptLowReclaimed = false;
  let sweptHighReclaimed = false;
  const allBsl = [...bsl.equalPools, ...bsl.singlePools];
  const allSsl = [...ssl.equalPools, ...ssl.singlePools];

  for (const bar of tail) {
    for (const p of allSsl) {
      const pTime = Number(p.id.split('-').pop() ?? 0);
      if (pTime < bar.openTime && bar.low < p.priceLow && bar.close > p.priceLow) {
        sweptLowReclaimed = true;
      }
    }
    for (const p of allBsl) {
      const pTime = Number(p.id.split('-').pop() ?? 0);
      if (pTime < bar.openTime && bar.high > p.priceHigh && bar.close < p.priceHigh) {
        sweptHighReclaimed = true;
      }
    }
  }

  const recentAlignedSweep =
    params.candidateDirection === 'LONG'
      ? sweptLowReclaimed
      : params.candidateDirection === 'SHORT'
        ? sweptHighReclaimed
        : false;
  const recentOpposingSweep =
    params.candidateDirection === 'LONG'
      ? sweptHighReclaimed
      : params.candidateDirection === 'SHORT'
        ? sweptLowReclaimed
        : false;

  const notes: string[] = [];
  if (bsl.equalPools.length > 0) notes.push(`${bsl.equalPools.length} EqH`);
  if (ssl.equalPools.length > 0) notes.push(`${ssl.equalPools.length} EqL`);
  if (sweptLowReclaimed) notes.push('SSL sweep reclaimed');
  if (sweptHighReclaimed) notes.push('BSL sweep reclaimed');
  if (notes.length === 0) notes.push(`Structure=${struct.structureBias}`);

  return {
    timeframe: params.timeframe,
    dataStatus: closed.length >= 60 ? 'PASS' : 'BLOCKED',
    closedCandleCount: closed.length,
    equalHighsCount: bsl.equalPools.length,
    equalLowsCount: ssl.equalPools.length,
    nearestBuySidePool: nearestBuy,
    nearestSellSidePool: nearestSell,
    recentAlignedSweep,
    recentOpposingSweep,
    bias: struct.structureBias,
    notes,
  };
}

export function evaluateMtfLiquidityAlignment(params: {
  candidateDirection: CandidateDirection;
  candles15m?: OhlcvCandle[] | null;
  candles1h?: OhlcvCandle[] | null;
  candles4h?: OhlcvCandle[] | null;
  equalLevelTolerancePct?: number;
  sweepLookbackBars?: number;
  nowMs?: number;
}): MtfLiquidityAlignmentResult {
  const evaluatedAt = new Date(params.nowMs ?? Date.now()).toISOString();
  const tol = params.equalLevelTolerancePct ?? 0.18;
  const look = params.sweepLookbackBars ?? 12;

  const tf15m = summarizeTimeframeLiquidity({
    timeframe: '15m',
    candles: params.candles15m,
    candidateDirection: params.candidateDirection,
    equalTolerancePct: tol,
    sweepLookbackBars: look,
  });
  const tf1h = summarizeTimeframeLiquidity({
    timeframe: '1h',
    candles: params.candles1h,
    candidateDirection: params.candidateDirection,
    equalTolerancePct: tol,
    sweepLookbackBars: look,
  });
  const tf4h = summarizeTimeframeLiquidity({
    timeframe: '4h',
    candles: params.candles4h,
    candidateDirection: params.candidateDirection,
    equalTolerancePct: tol,
    sweepLookbackBars: look,
  });

  // Only 15m (confirmation) and 1h (primary trend) are mandatory; 4h is strictly optional context.
  if (tf15m.dataStatus === 'BLOCKED' || tf1h.dataStatus === 'BLOCKED') {
    const blockedTfs = [tf15m, tf1h].filter((t) => t.dataStatus === 'BLOCKED').map((t) => t.timeframe);
    return {
      status: 'UNAVAILABLE',
      candidateDirection: params.candidateDirection,
      alignment: 'UNAVAILABLE',
      alignedForDirection: false,
      opposingHtfPoolAhead: false,
      htfSweepConfirmed: false,
      tf15m,
      tf1h,
      tf4h,
      reasons: [`Multi-timeframe liquidity unavailable for required timeframe(s): ${blockedTfs.join(', ')}`],
      evaluatedAt,
    };
  }

  const lastPrice15m =
    (params.candles15m ?? []).filter((c) => c.isClosed).slice(-1)[0]?.close ?? null;
  const checkProximityOpposing = (poolPrice: number | null, side: 'LONG' | 'SHORT'): boolean => {
    if (!lastPrice15m || !poolPrice) return false;
    const distPct = Math.abs(poolPrice - lastPrice15m) / lastPrice15m;
    return side === 'LONG'
      ? poolPrice > lastPrice15m && distPct <= 0.004
      : poolPrice < lastPrice15m && distPct <= 0.004;
  };

  // Blocking proximity check uses 1H primary trend pools only (4H pools are optional context notes)
  const opposingHtfPoolAhead =
    params.candidateDirection === 'LONG'
      ? checkProximityOpposing(tf1h.nearestBuySidePool, 'LONG')
      : params.candidateDirection === 'SHORT'
        ? checkProximityOpposing(tf1h.nearestSellSidePool, 'SHORT')
        : false;

  const opposing4hPoolNote =
    tf4h.dataStatus === 'PASS' &&
    (params.candidateDirection === 'LONG'
      ? checkProximityOpposing(tf4h.nearestBuySidePool, 'LONG')
      : params.candidateDirection === 'SHORT'
        ? checkProximityOpposing(tf4h.nearestSellSidePool, 'SHORT')
        : false);

  const expectedBias: DirectionalBias | null =
    params.candidateDirection === 'LONG'
      ? 'BULLISH'
      : params.candidateDirection === 'SHORT'
        ? 'BEARISH'
        : null;
  const opposingBias: DirectionalBias | null =
    params.candidateDirection === 'LONG'
      ? 'BEARISH'
      : params.candidateDirection === 'SHORT'
        ? 'BULLISH'
        : null;

  const tf4hOpposesContext = tf4h.dataStatus === 'PASS' && opposingBias !== null && tf4h.bias === opposingBias;
  const tf1hOpposes = opposingBias !== null && tf1h.bias === opposingBias;
  const htfSweepConfirmed = tf1h.recentAlignedSweep || (tf4h.dataStatus === 'PASS' && tf4h.recentAlignedSweep);

  const reasons: string[] = [];
  let alignment: MtfLiquidityAlignmentResult['alignment'] = 'PARTIAL_ALIGNMENT';
  let status: CheckStatus = 'PASS';

  if (!expectedBias) {
    alignment =
      tf15m.bias === 'BULLISH' && tf1h.bias === 'BULLISH'
        ? 'ALIGNED_BULLISH'
        : tf15m.bias === 'BEARISH' && tf1h.bias === 'BEARISH'
          ? 'ALIGNED_BEARISH'
          : 'PARTIAL_ALIGNMENT';
    status = 'UNAVAILABLE';
    reasons.push(`MTF Liquidity snapshot: 1h=${tf1h.bias}, 15m=${tf15m.bias}, 4h=${tf4h.dataStatus === 'PASS' ? tf4h.bias : 'UNAVAILABLE'} (optional)`);
  } else if (tf1hOpposes || opposingHtfPoolAhead) {
    alignment = 'CONFLICTING_HTF_LIQUIDITY';
    status = 'FAIL';
    if (tf1hOpposes) reasons.push(`1H liquidity structure bias (${tf1h.bias}) opposes ${params.candidateDirection}`);
    if (opposingHtfPoolAhead) reasons.push('Immediate opposing 1H liquidity pool sits within 0.40% ahead of entry');
  } else if (tf1h.bias === expectedBias && tf15m.bias === expectedBias) {
    alignment = expectedBias === 'BULLISH' ? 'ALIGNED_BULLISH' : 'ALIGNED_BEARISH';
    status = 'PASS';
    reasons.push(
      `1H/15M liquidity aligned ${expectedBias}${tf1h.recentAlignedSweep ? ' with 1H reclaimed sweep confirmation' : ''}`
    );
  } else {
    alignment = 'PARTIAL_ALIGNMENT';
    status = 'PASS';
    reasons.push(`Partial 1H/15M liquidity alignment (1h=${tf1h.bias}, 15m=${tf15m.bias}, no opposing 1H obstruction)`);
  }

  // Informational-only 4H context annotations (never change status or alignedForDirection)
  if (tf4h.dataStatus !== 'PASS') {
    reasons.push('4H optional liquidity context unavailable (non-blocking)');
  } else if (tf4hOpposesContext) {
    reasons.push(`4H optional liquidity bias (${tf4h.bias}) opposes ${params.candidateDirection} (non-blocking)`);
  } else if (opposing4hPoolNote) {
    reasons.push('4H optional liquidity pool nearby ahead of entry (non-blocking)');
  }

  return {
    status,
    candidateDirection: params.candidateDirection,
    alignment,
    alignedForDirection: status === 'PASS' && !tf1hOpposes && !opposingHtfPoolAhead,
    opposingHtfPoolAhead,
    htfSweepConfirmed,
    tf15m,
    tf1h,
    tf4h,
    reasons,
    evaluatedAt,
  };
}

export function analyzeLiquidityIntelligence(
  input: AnalyzeLiquidityIntelligenceInput
): LiquidityIntelligenceResult {
  const evaluatedAt = new Date(input.nowMs ?? Date.now()).toISOString();
  const closedCandles = input.closedCandles.filter((c) => c.isClosed);
  const liqCfg: LiquidityIntelligenceConfig = {
    equalLevelTolerancePct: input.config?.equalLevelTolerancePct ?? DEFAULT_LIQUIDITY_INTEL_CONFIG.equalLevelTolerancePct,
    sweepLookbackBars: input.config?.sweepLookbackBars ?? DEFAULT_LIQUIDITY_INTEL_CONFIG.sweepLookbackBars,
    sweepMinWickToBodyRatio: input.config?.sweepMinWickToBodyRatio ?? DEFAULT_LIQUIDITY_INTEL_CONFIG.sweepMinWickToBodyRatio,
    opposingPoolMaxProximityPct:
      input.config?.opposingPoolMaxProximityPct ?? DEFAULT_LIQUIDITY_INTEL_CONFIG.opposingPoolMaxProximityPct,
  };

  const structure =
    input.structure ??
    (closedCandles.length >= 10
      ? analyzeMarketStructure(closedCandles, {
          equalLevelTolerancePct: liqCfg.equalLevelTolerancePct,
          sweepLookbackBars: liqCfg.sweepLookbackBars,
        })
      : null);

  const imbalance = computeOrderBookImbalance(input.orderBook ?? null, 12);

  if (!structure || closedCandles.length < 15) {
    return {
      equalHighs: [],
      equalLows: [],
      buySideLiquidity: [],
      sellSideLiquidity: [],
      sweeps: [],
      stopHunts: [],
      orderBookImbalance: imbalance,
      orderBookAbsorption: {
        detected: false,
        side: 'NONE',
        evidence: 'Insufficient closed candles for absorption analysis.',
      },
      zoneValidation: {
        status: 'UNAVAILABLE',
        nearbyPoolCount: 0,
        conflictingOpposingPoolNearby: false,
        alignedSweepPresent: false,
        notes: ['Insufficient closed candle history to map liquidity pools.'],
      },
      observableEvidenceOnly: true,
      hiddenOrdersDisclaimer: HIDDEN_ORDERS_DISCLAIMER,
      evaluatedAt,
    };
  }

  const tolRatio = liqCfg.equalLevelTolerancePct / 100;
  const bslClustered = clusterSwingPools(structure.swingPoints, 'BUY_SIDE', tolRatio);
  const sslClustered = clusterSwingPools(structure.swingPoints, 'SELL_SIDE', tolRatio);

  const buySideLiquidity = [...bslClustered.equalPools, ...bslClustered.singlePools];
  const sellSideLiquidity = [...sslClustered.equalPools, ...sslClustered.singlePools];
  const allPools = [...buySideLiquidity, ...sellSideLiquidity];

  // Average volume over trailing 20 closed candles
  const volTail = closedCandles.slice(-20);
  const avgVol =
    volTail.length > 0
      ? volTail.reduce((acc, c) => acc + c.volume, 0) / volTail.length
      : 0;

  // Inspect recent configurable lookback closed candles for liquidity sweeps (reclaimed vs failed expansion) & stop hunts
  const sweeps: LiquiditySweepEvent[] = [];
  const stopHunts: StopHuntPattern[] = [];
  const sweepStart = Math.max(0, closedCandles.length - liqCfg.sweepLookbackBars);

  for (let i = sweepStart; i < closedCandles.length; i += 1) {
    const candle = closedCandles[i];
    const nextCandle = i + 1 < closedCandles.length ? closedCandles[i + 1] : null;
    const relVol = avgVol > 0 ? candle.volume / avgVol : 1;
    const body = Math.max(Math.abs(candle.close - candle.open), candle.close * 1e-6);

    for (const pool of buySideLiquidity) {
      // Only consider pools whose cluster originated before this candle
      const poolTime = Number(pool.id.split('-').pop() ?? 0);
      if (poolTime >= candle.openTime) continue;

      if (candle.high > pool.priceHigh && candle.close < pool.priceHigh) {
        const upperWick = candle.high - Math.max(candle.open, candle.close);
        const wickToBodyRatio = Number((upperWick / body).toFixed(2));
        // Invalidate reclaimed sweep if immediately following closed bar expanded cleanly above the swept extreme
        const invalidatedImmediately =
          nextCandle !== null && nextCandle.close > candle.high;
        const reclaimed = !invalidatedImmediately;
        const rejectionConfirmed =
          reclaimed && wickToBodyRatio >= liqCfg.sweepMinWickToBodyRatio && candle.close < pool.priceHigh;

        pool.swept = reclaimed;
        pool.sweptAtTime = reclaimed ? candle.openTime : null;

        sweeps.push({
          side: 'BUY_SIDE',
          poolId: pool.id,
          sweptLevel: pool.priceHigh,
          wickExtreme: candle.high,
          closePrice: candle.close,
          candleOpenTime: candle.openTime,
          reclaimed,
          rejectionConfirmed,
          sweepOutcome: reclaimed
            ? rejectionConfirmed
              ? 'RECLAIMED'
              : 'REJECTED_AT_LEVEL'
            : 'FAILED_EXPANSION',
          wickToBodyRatio,
          volumeExpansion: relVol >= 1.2,
          description: reclaimed
            ? `Candle pierced buy-side liquidity (${pool.priceHigh.toFixed(4)}) to ${candle.high.toFixed(4)} and closed back below at ${candle.close.toFixed(4)}`
            : `Buy-side sweep attempt at ${pool.priceHigh.toFixed(4)} invalidated by immediate expansion above wick extreme`,
        });

        if (reclaimed && wickToBodyRatio >= Math.max(1.4, liqCfg.sweepMinWickToBodyRatio) && relVol >= 1.1) {
          stopHunts.push({
            detected: true,
            directionBias: 'BEARISH_REVERSAL',
            sweptLevel: pool.priceHigh,
            wickExtreme: candle.high,
            reclaimClose: candle.close,
            wickToBodyRatio,
            relativeVolume: Number(relVol.toFixed(2)),
            confidenceScore: Math.min(95, Math.round(55 + wickToBodyRatio * 8 + relVol * 10)),
            description: `Observable bearish rejection after sweeping buy-side level ${pool.priceHigh.toFixed(4)} (wick/body ${wickToBodyRatio}x, rVol ${relVol.toFixed(2)}x).`,
          });
        }
      } else if (candle.high > pool.priceHigh && candle.close >= pool.priceHigh) {
        // Record un-reclaimed breakout / failed sweep for transparency without marking reclaimed=true
        const upperWick = candle.high - Math.max(candle.open, candle.close);
        const wickToBodyRatio = Number((upperWick / body).toFixed(2));
        sweeps.push({
          side: 'BUY_SIDE',
          poolId: pool.id,
          sweptLevel: pool.priceHigh,
          wickExtreme: candle.high,
          closePrice: candle.close,
          candleOpenTime: candle.openTime,
          reclaimed: false,
          rejectionConfirmed: false,
          sweepOutcome: 'FAILED_EXPANSION',
          wickToBodyRatio,
          volumeExpansion: relVol >= 1.2,
          description: `Candle expanded above buy-side level ${pool.priceHigh.toFixed(4)} and closed at ${candle.close.toFixed(4)} without reclaiming below.`,
        });
      }
    }

    for (const pool of sellSideLiquidity) {
      const poolTime = Number(pool.id.split('-').pop() ?? 0);
      if (poolTime >= candle.openTime) continue;

      if (candle.low < pool.priceLow && candle.close > pool.priceLow) {
        const lowerWick = Math.min(candle.open, candle.close) - candle.low;
        const wickToBodyRatio = Number((lowerWick / body).toFixed(2));
        const invalidatedImmediately =
          nextCandle !== null && nextCandle.close < candle.low;
        const reclaimed = !invalidatedImmediately;
        const rejectionConfirmed =
          reclaimed && wickToBodyRatio >= liqCfg.sweepMinWickToBodyRatio && candle.close > pool.priceLow;

        pool.swept = reclaimed;
        pool.sweptAtTime = reclaimed ? candle.openTime : null;

        sweeps.push({
          side: 'SELL_SIDE',
          poolId: pool.id,
          sweptLevel: pool.priceLow,
          wickExtreme: candle.low,
          closePrice: candle.close,
          candleOpenTime: candle.openTime,
          reclaimed,
          rejectionConfirmed,
          sweepOutcome: reclaimed
            ? rejectionConfirmed
              ? 'RECLAIMED'
              : 'REJECTED_AT_LEVEL'
            : 'FAILED_EXPANSION',
          wickToBodyRatio,
          volumeExpansion: relVol >= 1.2,
          description: reclaimed
            ? `Candle pierced sell-side liquidity (${pool.priceLow.toFixed(4)}) to ${candle.low.toFixed(4)} and closed back above at ${candle.close.toFixed(4)}`
            : `Sell-side sweep attempt at ${pool.priceLow.toFixed(4)} invalidated by immediate expansion below wick extreme`,
        });

        if (reclaimed && wickToBodyRatio >= Math.max(1.4, liqCfg.sweepMinWickToBodyRatio) && relVol >= 1.1) {
          stopHunts.push({
            detected: true,
            directionBias: 'BULLISH_REVERSAL',
            sweptLevel: pool.priceLow,
            wickExtreme: candle.low,
            reclaimClose: candle.close,
            wickToBodyRatio,
            relativeVolume: Number(relVol.toFixed(2)),
            confidenceScore: Math.min(95, Math.round(55 + wickToBodyRatio * 8 + relVol * 10)),
            description: `Observable bullish rejection after sweeping sell-side level ${pool.priceLow.toFixed(4)} (wick/body ${wickToBodyRatio}x, rVol ${relVol.toFixed(2)}x).`,
          });
        }
      } else if (candle.low < pool.priceLow && candle.close <= pool.priceLow) {
        const lowerWick = Math.min(candle.open, candle.close) - candle.low;
        const wickToBodyRatio = Number((lowerWick / body).toFixed(2));
        sweeps.push({
          side: 'SELL_SIDE',
          poolId: pool.id,
          sweptLevel: pool.priceLow,
          wickExtreme: candle.low,
          closePrice: candle.close,
          candleOpenTime: candle.openTime,
          reclaimed: false,
          rejectionConfirmed: false,
          sweepOutcome: 'FAILED_EXPANSION',
          wickToBodyRatio,
          volumeExpansion: relVol >= 1.2,
          description: `Candle expanded below sell-side level ${pool.priceLow.toFixed(4)} and closed at ${candle.close.toFixed(4)} without reclaiming above.`,
        });
      }
    }
  }

  // Order book absorption inference: elevated candle volume + tight net body/range near L2 imbalance
  const lastCandle = closedCandles[closedCandles.length - 1];
  const lastRelVol = avgVol > 0 ? lastCandle.volume / avgVol : 1;
  const lastBodyPct =
    lastCandle.close > 0
      ? Math.abs(lastCandle.close - lastCandle.open) / lastCandle.close
      : 0;
  const recentSslSweep = sweeps.some((s) => s.side === 'SELL_SIDE' && s.reclaimed);
  const recentBslSweep = sweeps.some((s) => s.side === 'BUY_SIDE' && s.reclaimed);

  let orderBookAbsorption: OrderBookAbsorptionMetrics = {
    detected: false,
    side: 'NONE',
    evidence: 'No measurable resting L2 absorption signature on latest closed candle.',
  };

  if (imbalance.available && imbalance.imbalanceRatio !== null) {
    if (imbalance.bias === 'BID_DOMINANT' && (lastRelVol >= 1.2 || recentSslSweep) && lastBodyPct < 0.015) {
      orderBookAbsorption = {
        detected: true,
        side: 'BID_ABSORPTION',
        evidence: `Visible bid-dominant order book (imbalance ${(imbalance.imbalanceRatio * 100).toFixed(1)}%) paired with elevated volume (${lastRelVol.toFixed(2)}x) and stabilized close.`,
      };
    } else if (
      imbalance.bias === 'ASK_DOMINANT' &&
      (lastRelVol >= 1.2 || recentBslSweep) &&
      lastBodyPct < 0.015
    ) {
      orderBookAbsorption = {
        detected: true,
        side: 'ASK_ABSORPTION',
        evidence: `Visible ask-dominant order book (imbalance ${(imbalance.imbalanceRatio * 100).toFixed(1)}%) paired with elevated volume (${lastRelVol.toFixed(2)}x) and rejected close.`,
      };
    }
  }

  // Zone validation against latest price and candidate direction
  const lastPrice = lastCandle.close;
  const nearbyPools = allPools.filter(
    (p) => !p.swept && lastPrice > 0 && Math.abs(p.referencePrice - lastPrice) / lastPrice <= 0.015
  );
  const candidateDirection = input.candidateDirection ?? 'NONE';
  const alignedSweepPresent =
    (candidateDirection === 'LONG' && sweeps.some((s) => s.side === 'SELL_SIDE' && s.reclaimed)) ||
    (candidateDirection === 'SHORT' && sweeps.some((s) => s.side === 'BUY_SIDE' && s.reclaimed));

  const maxProxRatio = liqCfg.opposingPoolMaxProximityPct / 100;
  const immediateOpposingConflict =
    (candidateDirection === 'LONG' &&
      buySideLiquidity.some(
        (p) =>
          !p.swept &&
          p.referencePrice > lastPrice &&
          (p.referencePrice - lastPrice) / lastPrice <= maxProxRatio &&
          p.touchCount >= 2
      )) ||
    (candidateDirection === 'SHORT' &&
      sellSideLiquidity.some(
        (p) =>
          !p.swept &&
          p.referencePrice < lastPrice &&
          (lastPrice - p.referencePrice) / lastPrice <= maxProxRatio &&
          p.touchCount >= 2
      ));

  const mtfLiquidity =
    input.candles15m || input.candles1h || input.candles4h
      ? evaluateMtfLiquidityAlignment({
          candidateDirection,
          candles15m: input.candles15m,
          candles1h: input.candles1h,
          candles4h: input.candles4h,
          equalLevelTolerancePct: liqCfg.equalLevelTolerancePct,
          sweepLookbackBars: liqCfg.sweepLookbackBars,
          nowMs: input.nowMs,
        })
      : undefined;

  const notes: string[] = [];
  if (bslClustered.equalPools.length > 0) {
    notes.push(`${bslClustered.equalPools.length} Equal Highs cluster(s) mapped.`);
  }
  if (sslClustered.equalPools.length > 0) {
    notes.push(`${sslClustered.equalPools.length} Equal Lows cluster(s) mapped.`);
  }
  const reclaimedCount = sweeps.filter((s) => s.reclaimed).length;
  if (reclaimedCount > 0) {
    notes.push(`${reclaimedCount} reclaimed liquidity sweep(s) detected in recent bars.`);
  }
  const failedCount = sweeps.filter((s) => !s.reclaimed).length;
  if (failedCount > 0) {
    notes.push(`${failedCount} un-reclaimed liquidity expansion(s) observed (not valid reversal sweeps).`);
  }
  if (immediateOpposingConflict) {
    notes.push(`Opposing multi-touch liquidity pool sits within ${liqCfg.opposingPoolMaxProximityPct}% ahead of current price.`);
  }
  if (mtfLiquidity?.status === 'FAIL') {
    notes.push(...mtfLiquidity.reasons);
  }

  const zoneValidation: LiquidityZoneValidation = {
    status: immediateOpposingConflict || mtfLiquidity?.opposingHtfPoolAhead ? 'FAIL' : 'PASS',
    nearbyPoolCount: nearbyPools.length,
    conflictingOpposingPoolNearby: immediateOpposingConflict || Boolean(mtfLiquidity?.opposingHtfPoolAhead),
    alignedSweepPresent,
    notes:
      notes.length > 0
        ? notes
        : ['No immediate opposing multi-touch liquidity obstruction near current price.'],
  };

  return {
    equalHighs: bslClustered.equalPools,
    equalLows: sslClustered.equalPools,
    buySideLiquidity,
    sellSideLiquidity,
    sweeps,
    stopHunts,
    orderBookImbalance: imbalance,
    orderBookAbsorption,
    zoneValidation,
    mtfLiquidity,
    observableEvidenceOnly: true,
    hiddenOrdersDisclaimer: HIDDEN_ORDERS_DISCLAIMER,
    evaluatedAt,
  };
}

