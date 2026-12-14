import type {
  CandidateDirection,
  CheckStatus,
  LiquidityAnalysisResult,
  LiquidityConfig,
  OrderBookLevel,
  OrderBookSnapshot,
} from '../../src/types/market.ts';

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
