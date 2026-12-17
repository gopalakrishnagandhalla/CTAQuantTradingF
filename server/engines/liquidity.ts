import type {
  CandidateDirection,
  CheckStatus,
  LiquidityAnalysisResult,
  LiquidityConfig,
  LiquidityIntelligenceResult,
  LiquidityPool,
  LiquiditySweepEvent,
  LiquidityZoneValidation,
  MarketStructureResult,
  OhlcvCandle,
  OrderBookAbsorptionMetrics,
  OrderBookImbalanceMetrics,
  OrderBookLevel,
  OrderBookSnapshot,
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

export interface AnalyzeLiquidityIntelligenceInput {
  closedCandles: OhlcvCandle[];
  structure?: MarketStructureResult | null;
  orderBook?: OrderBookSnapshot | null;
  candidateDirection?: CandidateDirection;
  nowMs?: number;
}

export function analyzeLiquidityIntelligence(
  input: AnalyzeLiquidityIntelligenceInput
): LiquidityIntelligenceResult {
  const evaluatedAt = new Date(input.nowMs ?? Date.now()).toISOString();
  const closedCandles = input.closedCandles.filter((c) => c.isClosed);
  const structure =
    input.structure ?? (closedCandles.length >= 10 ? analyzeMarketStructure(closedCandles) : null);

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

  const bslClustered = clusterSwingPools(structure.swingPoints, 'BUY_SIDE');
  const sslClustered = clusterSwingPools(structure.swingPoints, 'SELL_SIDE');

  const buySideLiquidity = [...bslClustered.equalPools, ...bslClustered.singlePools];
  const sellSideLiquidity = [...sslClustered.equalPools, ...sslClustered.singlePools];
  const allPools = [...buySideLiquidity, ...sellSideLiquidity];

  // Average volume over trailing 20 closed candles
  const volTail = closedCandles.slice(-20);
  const avgVol =
    volTail.length > 0
      ? volTail.reduce((acc, c) => acc + c.volume, 0) / volTail.length
      : 0;

  // Inspect recent 12 closed candles for liquidity sweeps & stop-hunt patterns
  const sweeps: LiquiditySweepEvent[] = [];
  const stopHunts: StopHuntPattern[] = [];
  const sweepStart = Math.max(0, closedCandles.length - 12);

  for (let i = sweepStart; i < closedCandles.length; i += 1) {
    const candle = closedCandles[i];
    const relVol = avgVol > 0 ? candle.volume / avgVol : 1;
    const body = Math.max(Math.abs(candle.close - candle.open), candle.close * 1e-6);

    for (const pool of buySideLiquidity) {
      // Only consider pools whose cluster originated before this candle
      const poolTime = Number(pool.id.split('-').pop() ?? 0);
      if (poolTime >= candle.openTime) continue;

      if (candle.high > pool.priceHigh && candle.close < pool.priceHigh) {
        pool.swept = true;
        pool.sweptAtTime = candle.openTime;
        const upperWick = candle.high - Math.max(candle.open, candle.close);
        const wickToBodyRatio = Number((upperWick / body).toFixed(2));
        sweeps.push({
          side: 'BUY_SIDE',
          poolId: pool.id,
          sweptLevel: pool.priceHigh,
          wickExtreme: candle.high,
          closePrice: candle.close,
          candleOpenTime: candle.openTime,
          reclaimed: true,
          volumeExpansion: relVol >= 1.2,
          description: `Candle pierced buy-side liquidity (${pool.priceHigh.toFixed(4)}) to ${candle.high.toFixed(4)} and closed back below at ${candle.close.toFixed(4)}`,
        });

        if (wickToBodyRatio >= 1.4 && relVol >= 1.1) {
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
      }
    }

    for (const pool of sellSideLiquidity) {
      const poolTime = Number(pool.id.split('-').pop() ?? 0);
      if (poolTime >= candle.openTime) continue;

      if (candle.low < pool.priceLow && candle.close > pool.priceLow) {
        pool.swept = true;
        pool.sweptAtTime = candle.openTime;
        const lowerWick = Math.min(candle.open, candle.close) - candle.low;
        const wickToBodyRatio = Number((lowerWick / body).toFixed(2));
        sweeps.push({
          side: 'SELL_SIDE',
          poolId: pool.id,
          sweptLevel: pool.priceLow,
          wickExtreme: candle.low,
          closePrice: candle.close,
          candleOpenTime: candle.openTime,
          reclaimed: true,
          volumeExpansion: relVol >= 1.2,
          description: `Candle pierced sell-side liquidity (${pool.priceLow.toFixed(4)}) to ${candle.low.toFixed(4)} and closed back above at ${candle.close.toFixed(4)}`,
        });

        if (wickToBodyRatio >= 1.4 && relVol >= 1.1) {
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

  const immediateOpposingConflict =
    (candidateDirection === 'LONG' &&
      buySideLiquidity.some(
        (p) =>
          !p.swept &&
          p.referencePrice > lastPrice &&
          (p.referencePrice - lastPrice) / lastPrice <= 0.0025 &&
          p.touchCount >= 2
      )) ||
    (candidateDirection === 'SHORT' &&
      sellSideLiquidity.some(
        (p) =>
          !p.swept &&
          p.referencePrice < lastPrice &&
          (lastPrice - p.referencePrice) / lastPrice <= 0.0025 &&
          p.touchCount >= 2
      ));

  const notes: string[] = [];
  if (bslClustered.equalPools.length > 0) {
    notes.push(`${bslClustered.equalPools.length} Equal Highs cluster(s) mapped.`);
  }
  if (sslClustered.equalPools.length > 0) {
    notes.push(`${sslClustered.equalPools.length} Equal Lows cluster(s) mapped.`);
  }
  if (sweeps.length > 0) {
    notes.push(`${sweeps.length} observable liquidity sweep(s) detected in recent bars.`);
  }
  if (immediateOpposingConflict) {
    notes.push('Opposing multi-touch liquidity pool sits within 0.25% ahead of current price.');
  }

  const zoneValidation: LiquidityZoneValidation = {
    status: immediateOpposingConflict ? 'FAIL' : 'PASS',
    nearbyPoolCount: nearbyPools.length,
    conflictingOpposingPoolNearby: immediateOpposingConflict,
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
    observableEvidenceOnly: true,
    hiddenOrdersDisclaimer: HIDDEN_ORDERS_DISCLAIMER,
    evaluatedAt,
  };
}

