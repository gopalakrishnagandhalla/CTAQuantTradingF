import type {
  ExchangeId,
  FullAnalysisReport,
  FundingConfig,
  LiquidityConfig,
  MultiExchangeComparisonReport,
  MultiExchangeComparisonRow,
  PrimaryTimeframe,
  RegimePolicyMode,
} from '../../src/types/market.ts';
import { SUPPORTED_EXCHANGES } from '../../src/types/market.ts';
import {
  fetchCandlesForExchange,
  fetchMarketDataBundle,
  getAllExchangeContracts,
} from '../providers/index.ts';
import { loadAutoSignalConfig } from '../storage/signalConfigStore.ts';
import { evaluateConfluence } from './confluence.ts';
import { validateMarketDataQuality } from './dataQuality.ts';
import { evaluateEntryPrecision } from './entryPrecision.ts';
import { DEFAULT_FUNDING_CONFIG, evaluateFundingConfirmation } from './funding.ts';
import { runTechnicalAnalysis } from './indicators.ts';
import {
  analyzeLiquidityIntelligence,
  DEFAULT_LIQUIDITY_CONFIG,
  evaluateLiquidityAndSlippage,
  evaluateMtfLiquidityAlignment,
  smcConfigToLiquidityIntelConfig,
} from './liquidity.ts';
import { evaluateHierarchicalMarketRegime, evaluateMarketRegime } from './marketRegime.ts';
import { evaluateMtfConfirmation, MTF_STACKS } from './mtf.ts';
import { evaluateTrendArchitecture } from './trendArchitecture.ts';
import { buildCanonicalInstrumentMapping } from './normalization.ts';
import { buildResearchSetup } from './riskSetup.ts';
import { detectEarlySetupLayer } from './signalStrategy.ts';
import { analyzeMarketStructure, smcConfigToStructureOptions } from './structure.ts';
import { runIndependentResearchVerification } from './verifier.ts';

// In-memory recent analysis audit ring buffer (volatile server runtime memory, clearly labeled)
const recentAnalyses: FullAnalysisReport[] = [];
const MAX_RECENT_ANALYSES = 40;

export function getRecentAnalyses(): FullAnalysisReport[] {
  return [...recentAnalyses];
}

export async function runFullInstrumentAnalysis(params: {
  exchange: ExchangeId;
  exchangeSymbol: string;
  timeframe: PrimaryTimeframe;
  regimePolicy?: RegimePolicyMode;
  riskRewardReference?: number;
  liquidityConfig?: LiquidityConfig;
  fundingConfig?: FundingConfig;
}): Promise<FullAnalysisReport> {
  const config = loadAutoSignalConfig().config;
  const liquidityCfg = params.liquidityConfig ?? DEFAULT_LIQUIDITY_CONFIG;
  const fundingCfg = params.fundingConfig ?? DEFAULT_FUNDING_CONFIG;
  const stack = MTF_STACKS[params.timeframe];
  const policyMode: RegimePolicyMode =
    params.regimePolicy ?? config.strategy.regimePolicy ?? 'BALANCED';

  const fetchRegimeExtra = (tf: '15m' | '1h' | '4h') => {
    if (tf === params.timeframe || tf === stack.lower || tf === stack.higher) {
      return Promise.resolve(null);
    }
    if (tf === '4h') {
      return fetchCandlesForExchange(params.exchange, params.exchangeSymbol, '4h', 240).catch((err: unknown) => ({
        candles: [],
        error: err instanceof Error ? err.message : 'Optional 4H context unavailable',
        fetchedAt: new Date().toISOString(),
        source: params.exchange,
      }));
    }
    return fetchCandlesForExchange(params.exchange, params.exchangeSymbol, tf, 240);
  };

  const [bundle, lowerRes, higherRes, extra15m, extra1h, extra4h] = await Promise.all([
    fetchMarketDataBundle(params.exchange, params.exchangeSymbol, params.timeframe, 240),
    fetchCandlesForExchange(params.exchange, params.exchangeSymbol, stack.lower, 240),
    stack.higher === '4h'
      ? fetchCandlesForExchange(params.exchange, params.exchangeSymbol, stack.higher, 240).catch((err: unknown) => ({
          candles: [],
          error: err instanceof Error ? err.message : 'Optional 4H context unavailable',
          fetchedAt: new Date().toISOString(),
          source: params.exchange,
        }))
      : fetchCandlesForExchange(params.exchange, params.exchangeSymbol, stack.higher, 240),
    fetchRegimeExtra('15m'),
    fetchRegimeExtra('1h'),
    fetchRegimeExtra('4h'),
  ]);

  const primaryError = bundle.providerErrors.length > 0 ? bundle.providerErrors[0] : null;
  const resolveRegimeTf = (tf: '15m' | '1h' | '4h', extra: typeof extra15m) => {
    if (params.timeframe === tf) return { candles: bundle.candles, error: primaryError };
    if (stack.lower === tf) return { candles: lowerRes.candles, error: lowerRes.error };
    if (stack.higher === tf) return { candles: higherRes.candles, error: higherRes.error };
    return { candles: extra?.candles ?? [], error: extra?.error ?? null };
  };

  const regime15mInput = resolveRegimeTf('15m', extra15m);
  const regime1hInput = resolveRegimeTf('1h', extra1h);
  const regime4hInput = resolveRegimeTf('4h', extra4h);

  const nowMs = Date.now();
  const { report: dataQuality, validClosedCandles } = validateMarketDataQuality(bundle.candles, {
    timeframe: params.timeframe,
    minClosedCandles: 60,
    maxOrderBookAgeSec: liquidityCfg.maxOrderBookAgeSec,
    providerErrors: bundle.providerErrors,
    ticker: bundle.ticker,
    orderBook: bundle.orderBook,
    nowMs,
    requireOrderBook: false, // Order-book checks are evaluated explicitly in liquidity & verifier
  });

  // Fail closed: if primary candle data quality fails, do NOT run technical analysis or create a candidate
  const technical = dataQuality.passed ? runTechnicalAnalysis(validClosedCandles) : null;
  const structure = dataQuality.passed
    ? analyzeMarketStructure(validClosedCandles, smcConfigToStructureOptions(config.strategy.smc))
    : null;

  const marketRegime = evaluateMarketRegime({
    closedCandles: validClosedCandles,
    technical,
    structure,
    timeframe: params.timeframe,
    nowMs,
    enforceFreshness: false,
  });

  const trendArchitecture = evaluateTrendArchitecture({
    candles15m: regime15mInput.candles,
    candles1h: regime1hInput.candles,
    candles4h: regime4hInput.candles,
    error15m: regime15mInput.error,
    error1h: regime1hInput.error,
    error4h: regime4hInput.error,
    enforceFreshness: true,
    nowMs,
  });

  const hierarchicalRegime = evaluateHierarchicalMarketRegime({
    candles15m: regime15mInput.candles,
    candles1h: regime1hInput.candles,
    candles4h: regime4hInput.candles,
    error15m: regime15mInput.error,
    error1h: regime1hInput.error,
    error4h: regime4hInput.error,
    policyMode,
    enforceFreshness: true,
    nowMs,
  });
  hierarchicalRegime.trendArchitecture = trendArchitecture;

  const setup = buildResearchSetup({
    technical,
    structure,
    riskRewardReference: params.riskRewardReference ?? 3,
  });

  const candidateDirection =
    setup.exists && marketRegime.directionalSuitable && marketRegime.allowedDirections.includes(setup.direction as 'LONG' | 'SHORT')
      ? setup.direction
      : 'NONE';

  const mtf = evaluateMtfConfirmation({
    primaryTimeframe: params.timeframe,
    candidateDirection,
    lowerCandles: lowerRes.candles,
    primaryCandles: bundle.candles,
    higherCandles: higherRes.candles,
    lowerError: lowerRes.error,
    primaryError: bundle.providerErrors.length > 0 ? bundle.providerErrors[0] : null,
    higherError: higherRes.error,
    optionalHigherTimeframe: params.timeframe === '1h',
    nowMs,
  });

  const liquidity = evaluateLiquidityAndSlippage(bundle.orderBook, candidateDirection, liquidityCfg, nowMs);
  const liqIntelCfg = smcConfigToLiquidityIntelConfig(config.strategy.smc);
  const mtfLiquidity = evaluateMtfLiquidityAlignment({
    candidateDirection,
    candles15m: regime15mInput.candles,
    candles1h: regime1hInput.candles,
    candles4h: regime4hInput.candles,
    equalLevelTolerancePct: liqIntelCfg.equalLevelTolerancePct,
    sweepLookbackBars: liqIntelCfg.sweepLookbackBars,
    nowMs,
  });
  const liquidityIntelligence = analyzeLiquidityIntelligence({
    closedCandles: validClosedCandles,
    structure,
    orderBook: bundle.orderBook,
    candidateDirection,
    candles15m: regime15mInput.candles,
    candles1h: regime1hInput.candles,
    candles4h: regime4hInput.candles,
    config: liqIntelCfg,
    nowMs,
  });
  liquidity.intelligence = liquidityIntelligence;

  const entryPrecision = evaluateEntryPrecision({
    candidateDirection,
    closedCandles: validClosedCandles,
    technical,
    structure,
    mtf,
    marketRegime,
    hierarchicalRegime,
    liquidityIntelligence,
    mtfLiquidity,
    minRiskReward: params.riskRewardReference ?? 3,
    currentMarketPrice: liquidity.midPrice,
    timeframe: params.timeframe,
    config,
    nowMs,
  });

  const earlySetup = detectEarlySetupLayer({
    closedCandles: validClosedCandles,
    technical,
    structure,
    mtf,
    marketRegime,
    hierarchicalRegime,
    liquidityIntelligence,
    mtfLiquidity,
    entryPrecision,
    candidateDirection,
    strategyPassed: setup.status === 'PASS' && entryPrecision.entryReady,
    currentMarketPrice: liquidity.midPrice,
    minRiskReward: params.riskRewardReference ?? 3,
    config,
    nowMs,
  });

  const funding = evaluateFundingConfirmation(bundle.funding, candidateDirection, fundingCfg, nowMs);
  const confluence = evaluateConfluence(
    technical,
    structure,
    candidateDirection,
    {
      longMaxExclusive: config.strategy.rsiLongMaxExclusive,
      shortMinExclusive: config.strategy.rsiShortMinExclusive,
    },
    validClosedCandles
  );

  const verification = runIndependentResearchVerification(
    {
      exchange: params.exchange,
      exchangeSymbol: params.exchangeSymbol,
      timeframe: params.timeframe,
      closedCandles: validClosedCandles,
      dataQuality,
      technical,
      structure,
      marketRegime,
      hierarchicalRegime,
      regimePolicy: policyMode,
      liquidityIntelligence,
      mtfLiquidity,
      mtf,
      liquidity,
      funding,
      setup,
      confluence,
      minRiskReward: params.riskRewardReference ?? 3,
      rawPrimaryCandles: bundle.candles,
      rawContract: bundle.contract,
      rawMtfCandles: {
        lower: lowerRes.candles,
        primary: bundle.candles,
        higher: higherRes.candles,
        lowerError: lowerRes.error,
        primaryError: primaryError,
        higherError: higherRes.error,
      },
      rawRegimeCandles: {
        candles15m: regime15mInput.candles,
        candles1h: regime1hInput.candles,
        candles4h: regime4hInput.candles,
        error15m: regime15mInput.error,
        error1h: regime1hInput.error,
        error4h: regime4hInput.error,
      },
      rawOrderBook: bundle.orderBook,
      rawFunding: bundle.funding,
      liquidityConfig: liquidityCfg,
      fundingConfig: fundingCfg,
      requireRawSnapshots: true,
    },
    nowMs
  );

  const fullReport: FullAnalysisReport = {
    exchange: params.exchange,
    exchangeSymbol: params.exchangeSymbol,
    canonicalAssetId: bundle.canonicalAssetId,
    timeframe: params.timeframe,
    analyzedAt: new Date(nowMs).toISOString(),
    marketData: bundle,
    dataQuality,
    technical,
    structure,
    marketRegime,
    hierarchicalRegime,
    trendArchitecture,
    liquidityIntelligence,
    mtfLiquidity,
    entryPrecision,
    earlySetup,
    mtf,
    liquidity,
    funding,
    setup,
    confluence,
    verification,
  };

  recentAnalyses.unshift(fullReport);
  if (recentAnalyses.length > MAX_RECENT_ANALYSES) {
    recentAnalyses.pop();
  }

  return fullReport;
}

export async function runMultiExchangeComparison(
  canonicalAssetId: string,
  maxBookAgeSec = 10
): Promise<MultiExchangeComparisonReport> {
  const normalizedId = canonicalAssetId.toUpperCase().trim();
  const { allContracts, errors: contractErrors } = await getAllExchangeContracts(false);
  const mappings = buildCanonicalInstrumentMapping(allContracts, 1);
  const match = mappings.find((m) => m.canonicalAssetId === normalizedId);

  const rows: MultiExchangeComparisonRow[] = await Promise.all(
    SUPPORTED_EXCHANGES.map(async (ex) => {
      const contract = match?.exchanges[ex] ?? null;
      if (!contract) {
        return {
          exchange: ex,
          exchangeSymbol: null,
          contractVerified: false,
          lastPrice: null,
          bidPrice: null,
          askPrice: null,
          spreadBps: null,
          askDepthUsdt: null,
          bidDepthUsdt: null,
          volume24hQuote: null,
          openInterestBase: null,
          openInterestComparable: false,
          fundingRateBps: null,
          nextFundingTime: null,
          dataAgeMs: null,
          stale: false,
          error: contractErrors[ex] ?? `No verified USDT perpetual contract for ${normalizedId} on ${ex.toUpperCase()}`,
          fetchedAt: null,
        };
      }

      const bundle = await fetchMarketDataBundle(ex, contract.exchangeSymbol, '1h', 10);
      const book = bundle.orderBook;
      const askDepthUsdt =
        book && book.quantityNormalized
          ? book.asks.reduce((acc, l) => acc + (l.quoteNotional ?? 0), 0)
          : null;
      const bidDepthUsdt =
        book && book.quantityNormalized
          ? book.bids.reduce((acc, l) => acc + (l.quoteNotional ?? 0), 0)
          : null;
      const dataAgeMs = bundle.dataFreshnessMs;
      const stale = dataAgeMs !== null && dataAgeMs > maxBookAgeSec * 1000;

      return {
        exchange: ex,
        exchangeSymbol: contract.exchangeSymbol,
        contractVerified: contract.verified,
        lastPrice: bundle.ticker?.lastPrice ?? null,
        bidPrice: bundle.ticker?.bidPrice ?? null,
        askPrice: bundle.ticker?.askPrice ?? null,
        spreadBps: bundle.ticker?.spreadBps ?? null,
        askDepthUsdt,
        bidDepthUsdt,
        volume24hQuote: bundle.ticker?.volume24hQuote ?? null,
        openInterestBase: bundle.openInterest?.comparableBase ? bundle.openInterest.openInterestBase : null,
        openInterestComparable: Boolean(bundle.openInterest?.comparableBase),
        fundingRateBps:
          bundle.funding?.fundingRate !== null && bundle.funding?.fundingRate !== undefined
            ? bundle.funding.fundingRate * 10000
            : null,
        nextFundingTime: bundle.funding?.nextFundingTime ?? null,
        dataAgeMs,
        stale,
        error: bundle.providerErrors.length > 0 ? bundle.providerErrors.join('; ') : null,
        fetchedAt: bundle.requestTimestamp,
      };
    })
  );

  const validPrices = rows.map((r) => r.lastPrice).filter((p): p is number => p !== null && p > 0);
  const minPrice = validPrices.length > 0 ? Math.min(...validPrices) : null;
  const maxPrice = validPrices.length > 0 ? Math.max(...validPrices) : null;
  const priceDispersionBps =
    minPrice !== null && maxPrice !== null && minPrice > 0 ? ((maxPrice - minPrice) / minPrice) * 10000 : null;

  const highlights: string[] = [];
  if (priceDispersionBps !== null && priceDispersionBps > 15) {
    highlights.push(
      `Elevated cross-exchange price dispersion: ${priceDispersionBps.toFixed(2)} bps between min (${minPrice}) and max (${maxPrice})`
    );
  }
  const missingEx = rows.filter((r) => !r.contractVerified || r.lastPrice === null);
  if (missingEx.length > 0) {
    highlights.push(`Unavailable/unverified providers: ${missingEx.map((r) => r.exchange.toUpperCase()).join(', ')}`);
  }
  const staleEx = rows.filter((r) => r.stale);
  if (staleEx.length > 0) {
    highlights.push(`Stale snapshots (> ${maxBookAgeSec}s): ${staleEx.map((r) => r.exchange.toUpperCase()).join(', ')}`);
  }
  const depths = rows.filter((r) => r.askDepthUsdt !== null).sort((a, b) => (b.askDepthUsdt ?? 0) - (a.askDepthUsdt ?? 0));
  if (depths.length >= 2 && (depths[depths.length - 1].askDepthUsdt ?? 0) > 0) {
    const ratio = (depths[0].askDepthUsdt ?? 0) / (depths[depths.length - 1].askDepthUsdt ?? 1);
    if (ratio >= 3) {
      highlights.push(
        `Significant visible depth divergence: ${depths[0].exchange.toUpperCase()} has ${ratio.toFixed(1)}x visible ask depth vs ${depths[depths.length - 1].exchange.toUpperCase()}`
      );
    }
  }

  return {
    canonicalAssetId: normalizedId,
    comparedAt: new Date().toISOString(),
    rows,
    minPrice,
    maxPrice,
    priceDispersionBps,
    highlights,
  };
}
