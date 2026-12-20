import type {
  CandidateDirection,
  CandidateProfileTag,
  FundingSnapshot,
  MarketCapVerificationRecord,
  MarketQualityAssessment,
  MarketQualityFilterResult,
  MarketQualityRejectionCode,
  MarketQualityStatus,
  MarketQualityThresholds,
  NormalizedContract,
  OhlcvCandle,
  OrderBookSnapshot,
} from '../../src/types/market.ts';
import { evaluateFundingConfirmation } from './funding.ts';
import { evaluateLiquidityAndSlippage } from './liquidity.ts';

export const DEFAULT_MARKET_QUALITY_THRESHOLDS: MarketQualityThresholds = {
  minVolume24hQuoteUsd: 5_000_000,
  minExchangeListings: 4,
  maxSpreadBps: 8,
  minVisibleDepthUsdt: 10_000,
  maxOrderBookAgeSec: 5,
  maxSlippageBps: 10,
  maxAdverseFundingBps: 5,
  minHistoryDays: 90,
  maxVolumeToMcapRatio: 12,
  maxSingleBarVolumeSpikeRatio: 18,
  maxDailyMoveAbsPct: 85,
};

export interface MarketQualityInput {
  canonicalAssetId: string;
  profile: CandidateProfileTag;
  candidateDirection?: CandidateDirection;
  volume24hQuoteUsd: number | null;
  priceChange24hPct?: number | null;
  verifiedExchangeCount: number;
  requiredExchangeCount?: number;
  mappingOutcome?: 'MATCHED' | 'AMBIGUOUS' | 'UNMATCHED';
  primaryContract?: NormalizedContract | null;
  marketCapVerification?: MarketCapVerificationRecord | null;
  /** Optional market-cap band check (skipped for MAJOR_COINS which has no small-cap floor/ceiling) */
  mcapBand?: { minUsd: number; maxUsd: number } | null;
  excludedCategory?: boolean;
  exclusionReasons?: string[];
  orderBook?: OrderBookSnapshot | null;
  funding?: FundingSnapshot | null;
  /** Optional closed candle history length or explicit history days from provider */
  historyDays?: number | null;
  candles?: OhlcvCandle[];
  testNotionalUsdt?: number;
  thresholds?: Partial<MarketQualityThresholds>;
  source?: string;
  nowMs?: number;
  /** In discovery-only mode when live OB/funding/history aren't fetched yet, mark them UNAVAILABLE warning instead of blocking discovery */
  requireLiveExecutionFeeds?: boolean;
}

/**
 * Evaluates a candidate against the full 12-filter Market Quality suite and returns
 * a transparent score (0–100) + PASS | WARNING | BLOCKED status.
 *
 * CRITICAL INVARIANT: A high numeric qualityScore NEVER overrides a mandatory BLOCKED condition.
 */
export function evaluateMarketQuality(input: MarketQualityInput): MarketQualityAssessment {
  const nowMs = input.nowMs ?? Date.now();
  const evaluatedAt = new Date(nowMs).toISOString();
  const source = input.source ?? 'CTAQuant Market Quality Engine';
  const th: MarketQualityThresholds = {
    ...DEFAULT_MARKET_QUALITY_THRESHOLDS,
    ...(input.thresholds ?? {}),
  };
  const requiredExchanges = input.requiredExchangeCount ?? th.minExchangeListings;
  const requireLive = Boolean(input.requireLiveExecutionFeeds);
  const direction: CandidateDirection = input.candidateDirection ?? 'NONE';
  const isMajor = input.profile === 'MAJOR_COINS';
  const isMicro = input.profile === 'MICRO_CAP';

  const filters: MarketQualityFilterResult[] = [];
  const rejectionCodes: MarketQualityRejectionCode[] = [];
  const warningCodes: MarketQualityRejectionCode[] = [];

  const pushFilter = (f: MarketQualityFilterResult) => {
    filters.push(f);
    if ((f.status === 'BLOCKED' || f.status === 'FAIL') && f.mandatory && f.code !== 'OK_CHECK') {
      if (!rejectionCodes.includes(f.code)) rejectionCodes.push(f.code);
    } else if (f.status === 'WARNING' && f.code !== 'OK_CHECK') {
      if (!warningCodes.includes(f.code)) warningCodes.push(f.code);
    }
  };

  // 1. Active & tradable USDT perpetual contract check
  if (input.primaryContract) {
    const c = input.primaryContract;
    const isUsdtPerp =
      c.contractType === 'PERPETUAL' &&
      c.quoteCurrency.toUpperCase() === 'USDT';
    if (!c.active) {
      pushFilter({
        code: 'CONTRACT_INACTIVE',
        id: 'contract_active',
        label: 'Active Tradable Contract',
        mandatory: true,
        status: 'BLOCKED',
        observedValue: 'INACTIVE',
        threshold: 'ACTIVE',
        source: c.source,
        timestamp: c.fetchedAt,
        detail: `${c.exchange.toUpperCase()} ${c.exchangeSymbol} is not active/tradable`,
      });
    } else if (!isUsdtPerp) {
      pushFilter({
        code: 'NOT_USDT_PERPETUAL',
        id: 'usdt_perpetual',
        label: 'USDT Perpetual Contract',
        mandatory: true,
        status: 'BLOCKED',
        observedValue: `${c.quoteCurrency} ${c.contractType}`,
        threshold: 'USDT PERPETUAL',
        source: c.source,
        timestamp: c.fetchedAt,
        detail: `Only active linear USDT perpetual contracts qualify`,
      });
    } else if (!c.verified) {
      pushFilter({
        code: 'CONTRACT_UNVERIFIED',
        id: 'contract_verified',
        label: 'Verified Contract Spec',
        mandatory: true,
        status: 'BLOCKED',
        observedValue: 'UNVERIFIED',
        threshold: 'VERIFIED',
        source: c.source,
        timestamp: c.fetchedAt,
        detail: c.verificationIssues.join('; ') || 'Contract metadata failed verification',
      });
    } else {
      pushFilter({
        code: 'OK_CHECK',
        id: 'usdt_perpetual',
        label: 'Active Verified USDT Perpetual',
        mandatory: true,
        status: 'PASS',
        observedValue: `${c.exchange.toUpperCase()} ${c.exchangeSymbol}`,
        threshold: 'ACTIVE USDT PERP',
        source: c.source,
        timestamp: c.fetchedAt,
        detail: `Verified active linear USDT perpetual contract`,
      });
    }
  } else if (input.mappingOutcome === 'UNMATCHED') {
    pushFilter({
      code: 'CONTRACT_UNVERIFIED',
      id: 'usdt_perpetual',
      label: 'Active Verified USDT Perpetual',
      mandatory: true,
      status: 'BLOCKED',
      observedValue: 'UNMATCHED',
      threshold: 'ACTIVE USDT PERP',
      source,
      timestamp: evaluatedAt,
      detail: 'No active verified USDT perpetual contract found across selected exchanges',
    });
  }

  // 2. Excluded asset categories (stablecoins, wrapped, leveraged, RWA, synthetic)
  if (input.excludedCategory) {
    pushFilter({
      code: 'EXCLUDED_ASSET_CATEGORY',
      id: 'asset_category',
      label: 'Prohibited Asset Exclusion',
      mandatory: true,
      status: 'BLOCKED',
      observedValue: 'EXCLUDED',
      threshold: 'NON-EXCLUDED',
      source,
      timestamp: evaluatedAt,
      detail: input.exclusionReasons?.join('; ') || 'Excluded stablecoin/wrapped/leveraged/RWA/synthetic asset',
    });
  } else {
    pushFilter({
      code: 'OK_CHECK',
      id: 'asset_category',
      label: 'Prohibited Asset Exclusion',
      mandatory: true,
      status: 'PASS',
      observedValue: 'ALLOWED',
      threshold: 'NON-EXCLUDED',
      source,
      timestamp: evaluatedAt,
      detail: 'Not flagged as stablecoin, wrapped, leveraged, RWA, or synthetic',
    });
  }

  // 3. Cross-exchange mapping & listing count
  if (input.mappingOutcome === 'AMBIGUOUS') {
    pushFilter({
      code: 'AMBIGUOUS_MAPPING',
      id: 'mapping_outcome',
      label: 'Canonical Mapping Integrity',
      mandatory: true,
      status: 'BLOCKED',
      observedValue: 'AMBIGUOUS',
      threshold: 'MATCHED',
      source,
      timestamp: evaluatedAt,
      detail: 'Ambiguous or duplicate scaled contract mapping detected across exchanges',
    });
  } else if (input.verifiedExchangeCount < requiredExchanges) {
    pushFilter({
      code: 'INSUFFICIENT_EXCHANGES',
      id: 'exchange_listings',
      label: 'Minimum Verified Exchanges',
      mandatory: true,
      status: 'BLOCKED',
      observedValue: `${input.verifiedExchangeCount}`,
      threshold: `>= ${requiredExchanges}`,
      source,
      timestamp: evaluatedAt,
      detail: `Verified on ${input.verifiedExchangeCount}/${requiredExchanges} required exchanges`,
    });
  } else {
    pushFilter({
      code: 'OK_CHECK',
      id: 'exchange_listings',
      label: 'Minimum Verified Exchanges',
      mandatory: true,
      status: 'PASS',
      observedValue: `${input.verifiedExchangeCount}`,
      threshold: `>= ${requiredExchanges}`,
      source,
      timestamp: evaluatedAt,
      detail: `Verified on ${input.verifiedExchangeCount} exchanges (min ${requiredExchanges})`,
    });
  }

  // 4. Market-cap band verification (skipped for MAJOR_COINS — exempt from small-cap floor/ceiling)
  const mcapRec = input.marketCapVerification ?? null;
  if (!isMajor && input.mcapBand) {
    if (!mcapRec || mcapRec.status === 'UNVERIFIED' || mcapRec.marketCapUsd === null || !Number.isFinite(mcapRec.marketCapUsd) || mcapRec.marketCapUsd <= 0) {
      pushFilter({
        code: 'MCAP_UNVERIFIED',
        id: 'market_cap',
        label: 'Verified Market Cap',
        mandatory: true,
        status: 'BLOCKED',
        observedValue: 'UNVERIFIED',
        threshold: `$${(input.mcapBand.minUsd / 1e6).toFixed(0)}M–$${(input.mcapBand.maxUsd / 1e6).toFixed(0)}M`,
        source: mcapRec?.source ?? source,
        timestamp: mcapRec?.fetchedAt ?? evaluatedAt,
        detail: mcapRec?.notes[0] ?? 'Market cap unavailable or unverified (never coerced to 0)',
      });
    } else if (mcapRec.status === 'COLLISION') {
      pushFilter({
        code: 'MCAP_TICKER_COLLISION',
        id: 'market_cap',
        label: 'Verified Market Cap',
        mandatory: true,
        status: 'BLOCKED',
        observedValue: 'COLLISION',
        threshold: 'UNIQUE VERIFIED',
        source: mcapRec.source,
        timestamp: mcapRec.fetchedAt,
        detail: mcapRec.notes[0] ?? 'Unresolved ticker collision across provider assets',
      });
    } else if (mcapRec.marketCapUsd < input.mcapBand.minUsd || mcapRec.marketCapUsd > input.mcapBand.maxUsd) {
      pushFilter({
        code: 'MCAP_OUT_OF_RANGE',
        id: 'market_cap',
        label: 'Verified Market Cap Band',
        mandatory: true,
        status: 'BLOCKED',
        observedValue: `$${(mcapRec.marketCapUsd / 1e6).toFixed(2)}M`,
        threshold: `$${(input.mcapBand.minUsd / 1e6).toFixed(0)}M–$${(input.mcapBand.maxUsd / 1e6).toFixed(0)}M`,
        source: mcapRec.source,
        timestamp: mcapRec.fetchedAt,
        detail: `Market cap outside profile band`,
      });
    } else {
      pushFilter({
        code: 'OK_CHECK',
        id: 'market_cap',
        label: 'Verified Market Cap Band',
        mandatory: true,
        status: 'PASS',
        observedValue: `$${(mcapRec.marketCapUsd / 1e6).toFixed(2)}M (${mcapRec.confidence})`,
        threshold: `$${(input.mcapBand.minUsd / 1e6).toFixed(0)}M–$${(input.mcapBand.maxUsd / 1e6).toFixed(0)}M`,
        source: mcapRec.source,
        timestamp: mcapRec.fetchedAt,
        detail: 'Market cap verified within profile band',
      });
    }
  } else if (isMajor) {
    pushFilter({
      code: 'OK_CHECK',
      id: 'market_cap',
      label: 'Market Cap Policy (Major)',
      mandatory: false,
      status: 'PASS',
      observedValue:
        mcapRec && mcapRec.marketCapUsd !== null ? `$${(mcapRec.marketCapUsd / 1e9).toFixed(2)}B` : 'EXEMPT',
      threshold: 'No small-cap cap/floor',
      source: mcapRec?.source ?? source,
      timestamp: mcapRec?.fetchedAt ?? evaluatedAt,
      detail: 'Profile A (Major Coins) is exempt from small-cap market-cap ceiling and floor',
    });
  }

  // 5. 24h Quote Volume check (default >= $5M)
  const vol24 =
    input.volume24hQuoteUsd !== null && Number.isFinite(input.volume24hQuoteUsd)
      ? input.volume24hQuoteUsd
      : null;
  if (vol24 === null || vol24 < th.minVolume24hQuoteUsd) {
    pushFilter({
      code: 'LOW_24H_QUOTE_VOLUME',
      id: 'volume_24h',
      label: '24h Quote Volume',
      mandatory: true,
      status: 'BLOCKED',
      observedValue: vol24 !== null ? `$${(vol24 / 1e6).toFixed(2)}M` : 'UNAVAILABLE',
      threshold: `>= $${(th.minVolume24hQuoteUsd / 1e6).toFixed(1)}M`,
      source,
      timestamp: evaluatedAt,
      detail:
        vol24 === null
          ? '24h quote volume missing or invalid'
          : `24h quote volume $${(vol24 / 1e6).toFixed(2)}M below minimum $${(th.minVolume24hQuoteUsd / 1e6).toFixed(1)}M`,
    });
  } else {
    pushFilter({
      code: 'OK_CHECK',
      id: 'volume_24h',
      label: '24h Quote Volume',
      mandatory: true,
      status: 'PASS',
      observedValue: `$${(vol24 / 1e6).toFixed(2)}M`,
      threshold: `>= $${(th.minVolume24hQuoteUsd / 1e6).toFixed(1)}M`,
      source,
      timestamp: evaluatedAt,
      detail: 'Sufficient 24h quote volume',
    });
  }

  // 6. Order-book freshness, spread, visible depth, and slippage (reuses liquidity.ts)
  let spreadBps: number | null = null;
  let visibleDepthUsdt: number | null = null;
  let orderBookAgeSec: number | null = null;
  let estimatedSlippageBps: number | null = null;

  if (input.orderBook) {
    const liq = evaluateLiquidityAndSlippage(
      input.orderBook,
      direction === 'NONE' ? 'LONG' : direction,
      {
        testNotionalUsdt: input.testNotionalUsdt ?? 1000,
        maxSpreadBps: th.maxSpreadBps,
        maxSlippageBps: th.maxSlippageBps,
        minVisibleDepthUsdt: th.minVisibleDepthUsdt,
        maxOrderBookAgeSec: th.maxOrderBookAgeSec,
      },
      nowMs
    );
    spreadBps = liq.spreadBps;
    visibleDepthUsdt = liq.visibleDepthUsdt;
    orderBookAgeSec = liq.orderBookAgeSec;
    estimatedSlippageBps = liq.estimatedSlippageBps;

    // Freshness
    if (liq.checks.freshness !== 'PASS') {
      pushFilter({
        code: 'ORDER_BOOK_STALE',
        id: 'ob_freshness',
        label: 'Order-Book Freshness',
        mandatory: true,
        status: 'BLOCKED',
        observedValue: orderBookAgeSec !== null ? `${orderBookAgeSec.toFixed(2)}s` : 'MISSING_TS',
        threshold: `<= ${th.maxOrderBookAgeSec}s`,
        source: input.orderBook.source,
        timestamp: input.orderBook.fetchedAt,
        detail: `Order book age exceeds ${th.maxOrderBookAgeSec}s or timestamp missing`,
      });
    } else {
      pushFilter({
        code: 'OK_CHECK',
        id: 'ob_freshness',
        label: 'Order-Book Freshness',
        mandatory: true,
        status: 'PASS',
        observedValue: `${(orderBookAgeSec ?? 0).toFixed(2)}s`,
        threshold: `<= ${th.maxOrderBookAgeSec}s`,
        source: input.orderBook.source,
        timestamp: input.orderBook.fetchedAt,
        detail: 'Order-book snapshot is fresh',
      });
    }

    // Spread
    if (liq.checks.spread !== 'PASS') {
      pushFilter({
        code: 'SPREAD_TOO_WIDE',
        id: 'spread',
        label: 'Top-of-Book Spread',
        mandatory: true,
        status: 'BLOCKED',
        observedValue: spreadBps !== null ? `${spreadBps.toFixed(2)} bps` : 'INVALID',
        threshold: `<= ${th.maxSpreadBps} bps`,
        source: input.orderBook.source,
        timestamp: input.orderBook.fetchedAt,
        detail: spreadBps !== null ? `Spread ${spreadBps.toFixed(2)} bps exceeds ${th.maxSpreadBps} bps` : 'Invalid top-of-book spread',
      });
    } else {
      pushFilter({
        code: 'OK_CHECK',
        id: 'spread',
        label: 'Top-of-Book Spread',
        mandatory: true,
        status: 'PASS',
        observedValue: `${(spreadBps ?? 0).toFixed(2)} bps`,
        threshold: `<= ${th.maxSpreadBps} bps`,
        source: input.orderBook.source,
        timestamp: input.orderBook.fetchedAt,
        detail: 'Spread within execution-quality limit',
      });
    }

    // Depth
    if (liq.checks.visibleDepth !== 'PASS') {
      pushFilter({
        code: 'DEPTH_TOO_LOW',
        id: 'visible_depth',
        label: 'Visible Order-Book Depth',
        mandatory: true,
        status: 'BLOCKED',
        observedValue: visibleDepthUsdt !== null ? `$${Math.round(visibleDepthUsdt).toLocaleString()}` : 'UNAVAILABLE',
        threshold: `>= $${Math.round(th.minVisibleDepthUsdt).toLocaleString()}`,
        source: input.orderBook.source,
        timestamp: input.orderBook.fetchedAt,
        detail: `Visible depth below $${Math.round(th.minVisibleDepthUsdt).toLocaleString()} USDT`,
      });
    } else {
      pushFilter({
        code: 'OK_CHECK',
        id: 'visible_depth',
        label: 'Visible Order-Book Depth',
        mandatory: true,
        status: 'PASS',
        observedValue: `$${Math.round(visibleDepthUsdt ?? 0).toLocaleString()}`,
        threshold: `>= $${Math.round(th.minVisibleDepthUsdt).toLocaleString()}`,
        source: input.orderBook.source,
        timestamp: input.orderBook.fetchedAt,
        detail: 'Sufficient visible order-book depth',
      });
    }

    // Slippage
    if (liq.checks.slippage !== 'PASS') {
      pushFilter({
        code: 'SLIPPAGE_TOO_HIGH',
        id: 'slippage',
        label: 'Estimated VWAP Slippage',
        mandatory: isMicro || requireLive,
        status: isMicro || requireLive ? 'BLOCKED' : 'WARNING',
        observedValue: estimatedSlippageBps !== null ? `${estimatedSlippageBps.toFixed(2)} bps` : 'UNAVAILABLE',
        threshold: `<= ${th.maxSlippageBps} bps`,
        source: input.orderBook.source,
        timestamp: input.orderBook.fetchedAt,
        detail: `Slippage at test notional exceeds ${th.maxSlippageBps} bps`,
      });
    } else {
      pushFilter({
        code: 'OK_CHECK',
        id: 'slippage',
        label: 'Estimated VWAP Slippage',
        mandatory: true,
        status: 'PASS',
        observedValue: `${(estimatedSlippageBps ?? 0).toFixed(2)} bps`,
        threshold: `<= ${th.maxSlippageBps} bps`,
        source: input.orderBook.source,
        timestamp: input.orderBook.fetchedAt,
        detail: 'Estimated slippage within threshold',
      });
    }
  } else if (requireLive) {
    pushFilter({
      code: 'ORDER_BOOK_MISSING',
      id: 'order_book',
      label: 'Order-Book Snapshot',
      mandatory: true,
      status: 'BLOCKED',
      observedValue: 'MISSING',
      threshold: `AGE <= ${th.maxOrderBookAgeSec}s`,
      source,
      timestamp: evaluatedAt,
      detail: 'Live order-book snapshot missing; required for execution quality check',
    });
  } else {
    pushFilter({
      code: 'ORDER_BOOK_MISSING',
      id: 'order_book',
      label: 'Order-Book Snapshot',
      mandatory: false,
      status: 'WARNING',
      observedValue: 'PENDING_STAGE',
      threshold: `AGE <= ${th.maxOrderBookAgeSec}s`,
      source,
      timestamp: evaluatedAt,
      detail: 'Live order book will be strictly verified during pipeline stage',
    });
  }

  // 7. Adverse funding rate check (explicit direction & settlement interval)
  let fundingRateBps: number | null = null;
  let fundingIntervalHours: number | null = input.funding?.fundingIntervalHours ?? null;
  let adverseFundingBps: number | null = null;

  if (input.funding) {
    const evalDir: CandidateDirection = direction === 'NONE' ? 'LONG' : direction;
    const fundLong = evaluateFundingConfirmation(input.funding, 'LONG', { maxAdverseFundingBps: th.maxAdverseFundingBps }, nowMs);
    const fundShort = evaluateFundingConfirmation(input.funding, 'SHORT', { maxAdverseFundingBps: th.maxAdverseFundingBps }, nowMs);
    fundingRateBps = fundLong.fundingRateBps;

    const chosenFund = direction === 'SHORT' ? fundShort : direction === 'LONG' ? fundLong : null;
    // In neutral discovery mode, report worst absolute adverse funding magnitude
    const effectiveAdverse =
      chosenFund?.adverseFundingCostBps ??
      (fundingRateBps !== null ? Math.abs(fundingRateBps) : null);
    adverseFundingBps = effectiveAdverse;

    if (fundLong.status === 'BLOCKED') {
      pushFilter({
        code: 'FUNDING_MISSING',
        id: 'funding',
        label: 'Funding Rate Verification',
        mandatory: requireLive,
        status: requireLive ? 'BLOCKED' : 'WARNING',
        observedValue: 'MISSING',
        threshold: `<= ${th.maxAdverseFundingBps} bps/int`,
        source: input.funding.source,
        timestamp: input.funding.fetchedAt,
        detail: fundLong.blockingReasons[0] ?? 'Funding rate missing',
      });
    } else if (effectiveAdverse !== null && effectiveAdverse > th.maxAdverseFundingBps) {
      pushFilter({
        code: 'ADVERSE_FUNDING_TOO_HIGH',
        id: 'funding',
        label: `Adverse Funding (${evalDir === 'LONG' && direction === 'NONE' ? 'ABS' : direction})`,
        mandatory: true,
        status: 'BLOCKED',
        observedValue: `${effectiveAdverse.toFixed(2)} bps / ${fundingIntervalHours ?? '?'}h`,
        threshold: `<= ${th.maxAdverseFundingBps} bps`,
        source: input.funding.source,
        timestamp: input.funding.fetchedAt,
        detail: `Funding magnitude ${effectiveAdverse.toFixed(2)} bps exceeds max ${th.maxAdverseFundingBps} bps`,
      });
    } else {
      pushFilter({
        code: 'OK_CHECK',
        id: 'funding',
        label: 'Adverse Funding Rate',
        mandatory: true,
        status: 'PASS',
        observedValue: `${(fundingRateBps ?? 0).toFixed(2)} bps / ${fundingIntervalHours ?? '?'}h`,
        threshold: `<= ${th.maxAdverseFundingBps} bps`,
        source: input.funding.source,
        timestamp: input.funding.fetchedAt,
        detail: 'Funding within allowed adverse threshold',
      });
    }
  } else if (requireLive) {
    pushFilter({
      code: 'FUNDING_MISSING',
      id: 'funding',
      label: 'Funding Rate Verification',
      mandatory: true,
      status: 'BLOCKED',
      observedValue: 'MISSING',
      threshold: `<= ${th.maxAdverseFundingBps} bps`,
      source,
      timestamp: evaluatedAt,
      detail: 'Funding snapshot missing',
    });
  }

  // 8. Historical data availability (>= 90 days when measured)
  let historyDays: number | null = input.historyDays ?? null;
  if (historyDays === null && input.candles && input.candles.length >= 2) {
    const first = input.candles[0].openTime;
    const last = input.candles[input.candles.length - 1].closeTime;
    if (Number.isFinite(first) && Number.isFinite(last) && last > first) {
      historyDays = Number(((last - first) / (24 * 60 * 60 * 1000)).toFixed(1));
    }
  }

  if (historyDays !== null) {
    if (historyDays < th.minHistoryDays) {
      pushFilter({
        code: 'INSUFFICIENT_HISTORY_DAYS',
        id: 'history_days',
        label: 'Historical Candle Depth',
        mandatory: true,
        status: 'BLOCKED',
        observedValue: `${historyDays.toFixed(1)}d`,
        threshold: `>= ${th.minHistoryDays}d`,
        source,
        timestamp: evaluatedAt,
        detail: `Only ${historyDays.toFixed(1)} days of history available (< ${th.minHistoryDays}d required)`,
      });
    } else {
      pushFilter({
        code: 'OK_CHECK',
        id: 'history_days',
        label: 'Historical Candle Depth',
        mandatory: true,
        status: 'PASS',
        observedValue: `${historyDays.toFixed(1)}d`,
        threshold: `>= ${th.minHistoryDays}d`,
        source,
        timestamp: evaluatedAt,
        detail: 'Historical depth meets minimum requirement',
      });
    }
  } else {
    pushFilter({
      code: 'INSUFFICIENT_HISTORY_DAYS',
      id: 'history_days',
      label: 'Historical Candle Depth',
      mandatory: false,
      status: 'WARNING',
      observedValue: 'UNVERIFIED',
      threshold: `>= ${th.minHistoryDays}d`,
      source,
      timestamp: evaluatedAt,
      detail: '90-day listing history not yet fetched at discovery stage (verified before backtest/live)',
    });
  }

  // 9. Suspicious volume spike / wash-trading & excessive volatility heuristics
  const mcapVal = mcapRec?.marketCapUsd ?? null;
  const volumeToMcapRatio =
    vol24 !== null && mcapVal !== null && mcapVal > 0 ? Number((vol24 / mcapVal).toFixed(2)) : null;

  if (!isMajor && volumeToMcapRatio !== null && volumeToMcapRatio > th.maxVolumeToMcapRatio) {
    pushFilter({
      code: 'WASH_TRADING_RISK',
      id: 'wash_trading',
      label: 'Volume / Market-Cap Anomaly',
      mandatory: isMicro,
      status: isMicro ? 'BLOCKED' : 'WARNING',
      observedValue: `${volumeToMcapRatio.toFixed(2)}x`,
      threshold: `<= ${th.maxVolumeToMcapRatio}x`,
      source,
      timestamp: evaluatedAt,
      detail: `24h volume is ${volumeToMcapRatio.toFixed(2)}x market cap — potential wash-trading or abnormal churn`,
    });
  }

  if (input.candles && input.candles.length >= 25) {
    const closed = input.candles.filter((c) => c.isClosed);
    if (closed.length >= 25) {
      const recent = closed.slice(-20);
      const baseline = closed.slice(-25, -1);
      const avgBaseVol = baseline.reduce((s, c) => s + c.volume, 0) / baseline.length;
      const latestVol = recent[recent.length - 1]?.volume ?? 0;
      const ratio = avgBaseVol > 0 ? latestVol / avgBaseVol : 0;
      if (ratio > th.maxSingleBarVolumeSpikeRatio) {
        pushFilter({
          code: 'SUSPICIOUS_VOLUME_SPIKE',
          id: 'vol_spike_anomaly',
          label: 'Abnormal Single-Bar Volume Spike',
          mandatory: isMicro,
          status: isMicro ? 'BLOCKED' : 'WARNING',
          observedValue: `${ratio.toFixed(1)}x`,
          threshold: `<= ${th.maxSingleBarVolumeSpikeRatio}x`,
          source,
          timestamp: evaluatedAt,
          detail: `Latest bar volume ${ratio.toFixed(1)}x baseline — flagged for manipulation/news spike review`,
        });
      }
    }
  }

  const vol24hPct =
    input.priceChange24hPct !== undefined && input.priceChange24hPct !== null && Number.isFinite(input.priceChange24hPct)
      ? input.priceChange24hPct
      : null;
  if (!isMajor && vol24hPct !== null && Math.abs(vol24hPct) > th.maxDailyMoveAbsPct) {
    pushFilter({
      code: 'EXCESSIVE_VOLATILITY',
      id: 'volatility_24h',
      label: 'Abnormal 24h Price Swing',
      mandatory: isMicro,
      status: isMicro ? 'BLOCKED' : 'WARNING',
      observedValue: `${vol24hPct > 0 ? '+' : ''}${vol24hPct.toFixed(1)}%`,
      threshold: `|chg| <= ${th.maxDailyMoveAbsPct}%`,
      source,
      timestamp: evaluatedAt,
      detail: `Extreme 24h move (${vol24hPct.toFixed(1)}%) signals pump/dump or acute dislocation risk`,
    });
  }

  // Compute transparent Market Quality Score (0–100)
  // Components: Volume (25), Exchange Coverage (20), Liquidity/Spread/Depth (25), Funding (10), Data & Integrity (20)
  let score = 0;

  // Volume component (0–25)
  if (vol24 !== null && vol24 > 0) {
    const ratio = vol24 / Math.max(th.minVolume24hQuoteUsd, 1);
    score += Math.min(25, Math.round(10 + Math.log10(Math.max(ratio, 0.1) + 1) * 14));
  }

  // Exchange coverage (0–20)
  score += Math.min(20, Math.round((input.verifiedExchangeCount / Math.max(requiredExchanges, 1)) * 20));

  // Order book / spread / depth (0–25)
  if (spreadBps !== null && visibleDepthUsdt !== null) {
    const spreadScore = Math.max(0, 12 * (1 - spreadBps / Math.max(th.maxSpreadBps * 1.5, 1)));
    const depthScore = Math.min(13, (visibleDepthUsdt / Math.max(th.minVisibleDepthUsdt * 5, 1)) * 13);
    score += Math.round(spreadScore + depthScore);
  } else if (!requireLive) {
    // Neutral partial credit only when live OB isn't evaluated yet; never inflates past WARNING
    score += 12;
  }

  // Funding (0–10)
  if (adverseFundingBps !== null) {
    score += Math.max(0, Math.round(10 * (1 - adverseFundingBps / Math.max(th.maxAdverseFundingBps * 2, 1))));
  } else if (!requireLive) {
    score += 5;
  }

  // Data integrity & clean profile (0–20)
  let integrity = 20;
  if (input.excludedCategory) integrity -= 20;
  if (mcapRec?.collisionDetected) integrity -= 6;
  if (!isMajor && mcapRec?.status !== 'VERIFIED') integrity -= 10;
  if (warningCodes.includes('WASH_TRADING_RISK')) integrity -= 8;
  if (warningCodes.includes('EXCESSIVE_VOLATILITY')) integrity -= 6;
  if (warningCodes.includes('SUSPICIOUS_VOLUME_SPIKE')) integrity -= 6;
  score += Math.max(0, integrity);

  const clampedScore = Math.max(0, Math.min(100, score));

  // NON-OVERRIDE INVARIANT: Any mandatory rejection ALWAYS produces status = 'BLOCKED'
  const mandatoryBlocked = rejectionCodes.length > 0;
  const status: MarketQualityStatus = mandatoryBlocked
    ? 'BLOCKED'
    : warningCodes.length > 0
      ? 'WARNING'
      : 'PASS';

  return {
    canonicalAssetId: input.canonicalAssetId,
    profile: input.profile,
    status,
    qualityScore: clampedScore,
    mandatoryBlocked,
    rejectionCodes,
    warningCodes,
    filters,
    metrics: {
      volume24hQuoteUsd: vol24,
      spreadBps,
      visibleDepthUsdt,
      orderBookAgeSec,
      estimatedSlippageBps,
      fundingRateBps,
      fundingIntervalHours,
      adverseFundingBps,
      verifiedExchangeCount: input.verifiedExchangeCount,
      historyDays,
      volumeToMcapRatio,
      volatility24hPct: vol24hPct,
    },
    dataFreshnessMs: orderBookAgeSec !== null ? Math.round(orderBookAgeSec * 1000) : null,
    source,
    evaluatedAt,
    signal_approved: false,
    execution_enabled: false,
  };
}
