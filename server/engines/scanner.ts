import type {
  CheckStatus,
  ExchangeId,
  ScannerCandidateAudit,
  ScannerConfig,
  ScannerRunResult,
  ScannerStepStatus,
} from '../../src/types/market.ts';
import { SUPPORTED_EXCHANGES } from '../../src/types/market.ts';
import { fetchCoinGeckoDiscovery } from '../providers/coingecko.ts';
import { getAllExchangeContracts } from '../providers/index.ts';
import { runFullInstrumentAnalysis } from './analyzer.ts';
import { DEFAULT_FUNDING_CONFIG } from './funding.ts';
import { DEFAULT_LIQUIDITY_CONFIG } from './liquidity.ts';
import { buildCanonicalInstrumentMapping } from './normalization.ts';

export const DEFAULT_SCANNER_CONFIG: ScannerConfig = {
  enabledExchanges: [...SUPPORTED_EXCHANGES],
  minMarketCapUsd: 1_000_000,
  maxMarketCapUsd: 50_000_000,
  minExchangeListings: 4,
  primaryTimeframe: '1h',
  preferredExchange: 'bybit',
  riskRewardReference: 3,
  maxAssetsToEvaluate: 12,
  liquidity: DEFAULT_LIQUIDITY_CONFIG,
  funding: DEFAULT_FUNDING_CONFIG,
};

let lastScannerRun: ScannerRunResult | null = null;
const scannerHistory: ScannerRunResult[] = [];
const MAX_SCANNER_HISTORY = 25;

export function getLastScannerRun(): ScannerRunResult | null {
  return lastScannerRun;
}

export function getScannerHistory(): ScannerRunResult[] {
  return [...scannerHistory];
}

export function clearScannerHistoryForTests(): void {
  lastScannerRun = null;
  scannerHistory.length = 0;
}

function mapCheckToStepStatus(status: CheckStatus): ScannerStepStatus['status'] {
  return status;
}

export async function runLiveMarketScanner(
  partialConfig?: Partial<ScannerConfig>
): Promise<ScannerRunResult> {
  const startedAt = new Date().toISOString();
  const runId = `SCAN-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 5).toUpperCase()}`;

  const requestedExchanges =
    Array.isArray(partialConfig?.enabledExchanges) && partialConfig.enabledExchanges.length > 0
      ? partialConfig.enabledExchanges.filter((ex): ex is ExchangeId => SUPPORTED_EXCHANGES.includes(ex))
      : [...SUPPORTED_EXCHANGES];

  const activeExchanges: ExchangeId[] =
    requestedExchanges.length > 0 ? Array.from(new Set(requestedExchanges)) : [...SUPPORTED_EXCHANGES];

  const config: ScannerConfig = {
    ...DEFAULT_SCANNER_CONFIG,
    ...partialConfig,
    enabledExchanges: activeExchanges,
    liquidity: {
      ...DEFAULT_LIQUIDITY_CONFIG,
      ...(partialConfig?.liquidity ?? {}),
    },
    funding: {
      ...DEFAULT_FUNDING_CONFIG,
      ...(partialConfig?.funding ?? {}),
    },
  };

  const errors: string[] = [];

  if (config.minMarketCapUsd > config.maxMarketCapUsd) {
    errors.push(
      `Invalid market-cap bounds: min ($${config.minMarketCapUsd.toLocaleString()}) exceeds max ($${config.maxMarketCapUsd.toLocaleString()})`
    );
  }

  // Step 1: Discover eligible assets from CoinGecko (up to 4 pages = 1,000 ranked assets to cover $1M-$50M band)
  const discovery = await fetchCoinGeckoDiscovery({ pages: 4, forceRefresh: false });
  if (discovery.error) errors.push(`Discovery warning: ${discovery.error}`);

  // Step 2-4: Retrieve active verified USDT perpetual contracts from enabled exchanges & build canonical mapping
  const contractBundle = await getAllExchangeContracts(false, activeExchanges);
  for (const [ex, err] of Object.entries(contractBundle.errors)) {
    if (err) errors.push(`${ex.toUpperCase()} contract fetch error: ${err}`);
  }

  const canonicalMaps = buildCanonicalInstrumentMapping(
    contractBundle.allContracts,
    config.minExchangeListings
  );
  const mapByCanonical = new Map(canonicalMaps.map((m) => [m.canonicalAssetId, m]));

  // Track explicitly excluded assets (stablecoins, USD-pegged, RWA, UP/DOWN, wrapped/staked)
  const excludedAssets = discovery.assets.filter((a) => a.excluded);
  const excludedSample = excludedAssets.slice(0, 50).map((a) => ({
    symbol: a.symbol,
    name: a.name,
    category: a.category,
    reasons: a.exclusionReasons,
  }));

  // Filter discovered assets by exclusion classifications & market cap bounds
  const mcapEligible = discovery.assets.filter((a) => {
    if (a.excluded) return false;
    if (a.marketCap === null) return false;
    return a.marketCap >= config.minMarketCapUsd && a.marketCap <= config.maxMarketCapUsd;
  });

  const candidates: ScannerCandidateAudit[] = [];
  const eligibleForDeepEval: Array<{
    asset: (typeof mcapEligible)[number];
    mapping: (typeof canonicalMaps)[number];
    exchange: ExchangeId;
    symbol: string;
  }> = [];

  const totalUniverseExchanges = activeExchanges.length;

  for (const asset of mcapEligible) {
    const mapping = mapByCanonical.get(asset.symbol);
    if (!mapping || !mapping.eligible) {
      const verifiedCount = mapping?.verifiedExchangeCount ?? 0;
      const isAmbiguous = mapping?.outcome === 'AMBIGUOUS';

      const steps: ScannerStepStatus[] = [
        {
          step: 1,
          name: 'Discover Eligible Asset',
          status: 'PASS',
          detail: `${asset.name} ($${asset.marketCap?.toLocaleString() ?? 'N/A'}) — not excluded`,
        },
        {
          step: 2,
          name: 'Verify Exchange Listings',
          status: verifiedCount >= config.minExchangeListings ? 'PASS' : 'FAIL',
          detail: `Verified on ${verifiedCount} of ${config.minExchangeListings} required exchanges (universe: ${totalUniverseExchanges})`,
        },
        {
          step: 3,
          name: 'Verify Active Futures Contracts',
          status: isAmbiguous ? 'BLOCKED' : verifiedCount === 0 ? 'FAIL' : 'FAIL',
          detail:
            mapping?.reasons.join('; ') ||
            `No active verified USDT perpetual contracts across ${config.minExchangeListings} required exchanges`,
        },
        {
          step: 4,
          name: 'Verify Canonical Instrument Identity',
          status: !mapping ? 'FAIL' : mapping.outcome === 'MATCHED' ? 'PASS' : 'BLOCKED',
          detail: mapping ? `Mapping outcome: ${mapping.outcome}` : 'UNMATCHED across supported futures universe',
        },
      ];

      candidates.push({
        canonicalAssetId: asset.symbol,
        assetName: asset.name,
        marketCapUsd: asset.marketCap,
        volume24hUsd: asset.volume24h,
        verifiedExchangeCount: verifiedCount,
        evaluatedExchange: null,
        exchangeSymbol: null,
        marketPrice: asset.currentPrice,
        candidateDirection: 'NONE',
        overallStatus: isAmbiguous ? 'BLOCKED' : 'REJECTED',
        verificationStatus: 'UNAVAILABLE',
        verificationId: null,
        dataQualityStatus: 'UNAVAILABLE',
        mtfStatus: 'SKIPPED',
        mtfCheckStatus: 'UNAVAILABLE',
        liquidityStatus: 'UNAVAILABLE',
        fundingStatus: 'UNAVAILABLE',
        setupStatus: 'UNAVAILABLE',
        confluenceStatus: 'UNAVAILABLE',
        confluenceAligned: null,
        spreadBps: null,
        estimatedSlippageBps: null,
        adverseFundingCostBps: null,
        riskRewardRatio: null,
        referenceEntry: null,
        stopLossReference: null,
        targetReference: null,
        blockingReasons: [
          mapping
            ? `Mapping outcome ${mapping.outcome}: verified on ${verifiedCount}/${config.minExchangeListings} required exchanges`
            : `Not listed as an active verified USDT perpetual on ${activeExchanges.map((e) => e.toUpperCase()).join(', ')}`,
          ...(mapping?.reasons ?? []),
        ],
        steps,
        evaluatedAt: new Date().toISOString(),
        signal_approved: false,
        execution_enabled: false,
      });
      continue;
    }

    // Choose preferred exchange if verified and enabled, otherwise first verified enabled exchange
    const chosenExchange: ExchangeId | undefined =
      activeExchanges.includes(config.preferredExchange) && mapping.exchanges[config.preferredExchange]
        ? config.preferredExchange
        : activeExchanges.find((ex) => Boolean(mapping.exchanges[ex]));

    const contract = chosenExchange ? mapping.exchanges[chosenExchange] : undefined;
    if (!chosenExchange || !contract) continue;

    eligibleForDeepEval.push({
      asset,
      mapping,
      exchange: chosenExchange,
      symbol: contract.exchangeSymbol,
    });
  }

  // Evaluate up to maxAssetsToEvaluate sequentially to respect exchange rate limits
  const batchLimit = Math.min(Math.max(config.maxAssetsToEvaluate, 1), 25);
  const toEvaluate = eligibleForDeepEval.slice(0, batchLimit);
  const deepAudits: ScannerCandidateAudit[] = [];

  for (const item of toEvaluate) {
    const analysis = await runFullInstrumentAnalysis({
      exchange: item.exchange,
      exchangeSymbol: item.symbol,
      timeframe: config.primaryTimeframe,
      riskRewardReference: config.riskRewardReference,
      liquidityConfig: config.liquidity,
      fundingConfig: config.funding,
    });

    const liqSpreadDepthStatus: CheckStatus =
      analysis.liquidity.checks.quantityNormalization === 'BLOCKED' ||
      analysis.liquidity.checks.freshness === 'BLOCKED' ||
      analysis.liquidity.checks.spread === 'BLOCKED' ||
      analysis.liquidity.checks.visibleDepth === 'BLOCKED'
        ? 'BLOCKED'
        : analysis.liquidity.checks.spread === 'FAIL' ||
            analysis.liquidity.checks.visibleDepth === 'FAIL' ||
            analysis.liquidity.checks.freshness === 'FAIL'
          ? 'FAIL'
          : analysis.liquidity.checks.visibleDepth === 'UNAVAILABLE'
            ? 'UNAVAILABLE'
            : 'PASS';

    const steps: ScannerStepStatus[] = [
      {
        step: 1,
        name: 'Discover Eligible Asset',
        status: 'PASS',
        detail: `${item.asset.name} ($${item.asset.marketCap?.toLocaleString() ?? 'N/A'})`,
      },
      {
        step: 2,
        name: 'Verify Exchange Listings',
        status: 'PASS',
        detail: `${item.mapping.verifiedExchangeCount}/${totalUniverseExchanges} verified listings`,
      },
      {
        step: 3,
        name: 'Verify Active Futures Contracts',
        status: 'PASS',
        detail: `${item.exchange.toUpperCase()} ${item.symbol} verified perpetual`,
      },
      {
        step: 4,
        name: 'Verify Canonical Instrument Identity',
        status: 'PASS',
        detail: `MATCHED -> ${item.asset.symbol}`,
      },
      {
        step: 5,
        name: 'Retrieve Market Data',
        status: analysis.marketData.providerErrors.length === 0 ? 'PASS' : 'BLOCKED',
        detail:
          analysis.marketData.providerErrors[0] ??
          `${analysis.marketData.candles.length} candles fetched via on-demand REST`,
      },
      {
        step: 6,
        name: 'Apply Data-Quality Checks',
        status: analysis.dataQuality.passed ? 'PASS' : 'BLOCKED',
        detail: analysis.dataQuality.passed
          ? `${analysis.dataQuality.closedCandlesCount} closed candles valid`
          : analysis.dataQuality.blockingReasons[0] ?? 'Blocked',
      },
      {
        step: 7,
        name: 'Evaluate Market Structure',
        status:
          !analysis.structure
            ? 'BLOCKED'
            : analysis.structure.structureBias === 'BULLISH' || analysis.structure.structureBias === 'BEARISH'
              ? 'PASS'
              : 'UNAVAILABLE',
        detail: analysis.structure ? `Structure bias: ${analysis.structure.structureBias}` : 'Blocked by data quality',
      },
      {
        step: 8,
        name: 'Evaluate MTF Alignment',
        status: mapCheckToStepStatus(analysis.mtf.checkStatus),
        detail: `${analysis.mtf.lower.timeframe}:${analysis.mtf.lower.bias} / ${analysis.mtf.primary.timeframe}:${analysis.mtf.primary.bias} / ${analysis.mtf.higher.timeframe}:${analysis.mtf.higher.bias}`,
      },
      {
        step: 9,
        name: 'Evaluate Liquidity & Spread',
        status: mapCheckToStepStatus(liqSpreadDepthStatus),
        detail:
          analysis.liquidity.spreadBps !== null
            ? `Spread ${analysis.liquidity.spreadBps.toFixed(2)} bps · Depth ${analysis.liquidity.visibleDepthUsdt !== null ? `${analysis.liquidity.visibleDepthUsdt.toFixed(0)} USDT` : 'N/A'} · Age ${analysis.liquidity.orderBookAgeSec !== null ? `${analysis.liquidity.orderBookAgeSec.toFixed(2)}s` : 'N/A'}`
            : analysis.liquidity.blockingReasons[0] ?? 'Unavailable',
      },
      {
        step: 10,
        name: 'Evaluate Slippage',
        status: mapCheckToStepStatus(analysis.liquidity.checks.slippage),
        detail:
          analysis.liquidity.estimatedSlippageBps !== null
            ? `Est. slippage ${analysis.liquidity.estimatedSlippageBps.toFixed(2)} bps (${analysis.liquidity.levelsConsumed} lvls)`
            : 'Unavailable or insufficient depth',
      },
      {
        step: 11,
        name: 'Evaluate Funding',
        status: mapCheckToStepStatus(analysis.funding.status),
        detail:
          analysis.funding.adverseFundingCostBps !== null
            ? `Adverse funding ${analysis.funding.adverseFundingCostBps.toFixed(2)} bps (max ${analysis.funding.maxAdverseFundingBps})`
            : analysis.funding.blockingReasons[0] ?? 'Unavailable',
      },
      {
        step: 12,
        name: 'Calculate Risk-Reward Geometry',
        status: mapCheckToStepStatus(analysis.setup.status),
        detail: analysis.setup.validGeometry
          ? `1:${analysis.setup.riskRewardRatio?.toFixed(2)} (${analysis.setup.direction})`
          : analysis.setup.rejectionReasons[0] ?? 'No setup geometry',
      },
      {
        step: 13,
        name: 'Calculate Confluence',
        status:
          analysis.confluence.status === 'UNAVAILABLE'
            ? 'UNAVAILABLE'
            : analysis.confluence.status === 'ALIGNED'
              ? 'PASS'
              : 'FAIL',
        detail: `${analysis.confluence.alignedFactors}/${analysis.confluence.availableFactors} aligned (${analysis.confluence.conflictingFactors} conflicts)`,
      },
      {
        step: 14,
        name: 'Run Independent Research Verification',
        status: analysis.verification.overallStatus,
        detail: `${analysis.verification.verificationId}: ${analysis.verification.overallStatus} (signal_approved=false)`,
      },
      {
        step: 15,
        name: 'Store Research Result',
        status: 'PASS',
        detail: `Recorded in scanner candidate history (${runId})`,
      },
    ];

    const overallStatus: ScannerCandidateAudit['overallStatus'] =
      analysis.verification.overallStatus === 'PASS'
        ? 'FILTERS_PASSED'
        : analysis.verification.overallStatus === 'BLOCKED'
          ? 'BLOCKED'
          : 'REJECTED';

    deepAudits.push({
      canonicalAssetId: item.asset.symbol,
      assetName: item.asset.name,
      marketCapUsd: item.asset.marketCap,
      volume24hUsd: item.asset.volume24h,
      verifiedExchangeCount: item.mapping.verifiedExchangeCount,
      evaluatedExchange: item.exchange,
      exchangeSymbol: item.symbol,
      marketPrice: analysis.marketData.ticker?.lastPrice ?? analysis.technical?.latestClose ?? item.asset.currentPrice,
      candidateDirection: analysis.setup.direction,
      overallStatus,
      verificationStatus: analysis.verification.overallStatus,
      verificationId: analysis.verification.verificationId,
      dataQualityStatus: analysis.dataQuality.passed ? 'PASS' : 'BLOCKED',
      mtfStatus: analysis.mtf.status,
      mtfCheckStatus: analysis.mtf.checkStatus,
      liquidityStatus: analysis.liquidity.status,
      fundingStatus: analysis.funding.status,
      setupStatus: analysis.setup.status,
      confluenceStatus: analysis.confluence.status,
      confluenceAligned: analysis.confluence.alignedFactors,
      spreadBps: analysis.liquidity.spreadBps,
      estimatedSlippageBps: analysis.liquidity.estimatedSlippageBps,
      adverseFundingCostBps: analysis.funding.adverseFundingCostBps,
      riskRewardRatio: analysis.setup.riskRewardRatio,
      referenceEntry: analysis.setup.referenceEntry,
      stopLossReference: analysis.setup.stopLossReference,
      targetReference: analysis.setup.targetReference,
      blockingReasons: analysis.verification.rejectionReasons,
      steps,
      evaluatedAt: analysis.analyzedAt,
      signal_approved: false,
      execution_enabled: false,
    });
  }

  // Deep-evaluated assets appear first (sorted FILTERS_PASSED -> REJECTED -> BLOCKED), followed by pre-filter audit trail
  const statusRank: Record<ScannerCandidateAudit['overallStatus'], number> = {
    FILTERS_PASSED: 0,
    REJECTED: 1,
    BLOCKED: 2,
  };
  deepAudits.sort((a, b) => statusRank[a.overallStatus] - statusRank[b.overallStatus]);

  const orderedCandidates = [...deepAudits, ...candidates];

  const passedFiltersCount = orderedCandidates.filter((c) => c.overallStatus === 'FILTERS_PASSED').length;
  const blockedCount = orderedCandidates.filter((c) => c.overallStatus === 'BLOCKED').length;
  const rejectedCount = orderedCandidates.filter((c) => c.overallStatus === 'REJECTED').length;

  const result: ScannerRunResult = {
    runId,
    scanMode: 'MANUAL_ON_DEMAND',
    startedAt,
    completedAt: new Date().toISOString(),
    config,
    discoveredCount: discovery.assets.length,
    excludedAssetsCount: excludedAssets.length,
    excludedSample,
    mcapEligibleCount: mcapEligible.length,
    mappingEligibleCount: eligibleForDeepEval.length,
    evaluatedCount: toEvaluate.length,
    passedFiltersCount,
    blockedCount,
    rejectedCount,
    candidates: orderedCandidates,
    errors,
  };

  lastScannerRun = result;
  scannerHistory.unshift(result);
  if (scannerHistory.length > MAX_SCANNER_HISTORY) {
    scannerHistory.pop();
  }

  return result;
}
