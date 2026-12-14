import fs from 'fs';
import path from 'path';
import { Router, type Request, type Response } from 'express';
import {
  SUPPORTED_EXCHANGES,
  type AlertType,
  type BacktestConfig,
  type ExchangeId,
  type PrimaryTimeframe,
  type Timeframe,
} from '../../src/types/market.ts';
import {
  dispatchResearchAlert,
  getActiveCooldowns,
  getAlertHistory,
  isTelegramConfigured,
  retryAlertDelivery,
  verifyTelegramCredentials,
} from '../engines/alerts.ts';
import {
  getRecentAnalyses,
  runFullInstrumentAnalysis,
  runMultiExchangeComparison,
} from '../engines/analyzer.ts';
import { computeBacktestMetrics, runHistoricalBacktest } from '../engines/backtest.ts';
import { DEFAULT_FUNDING_CONFIG } from '../engines/funding.ts';
import { DEFAULT_LIQUIDITY_CONFIG } from '../engines/liquidity.ts';
import { buildCanonicalInstrumentMapping } from '../engines/normalization.ts';
import {
  DEFAULT_SCANNER_CONFIG,
  getLastScannerRun,
  getScannerHistory,
  runLiveMarketScanner,
} from '../engines/scanner.ts';
import { getApiHealthMetrics } from '../monitoring/apiMetrics.ts';
import { fetchCoinGeckoDiscovery } from '../providers/coingecko.ts';
import { getProviderFailureLog, getProviderHealthSnapshot } from '../providers/http.ts';
import {
  fetchCandlesForExchange,
  fetchMarketDataBundle,
  fetchTickerForExchange,
  getAllExchangeContracts,
} from '../providers/index.ts';
import {
  deleteHistoricalDataset,
  getHistoricalStorageStats,
  listHistoricalDatasets,
  loadHistoricalDataset,
  saveHistoricalCandles,
} from '../storage/historicalStore.ts';
import { checkDatabaseHealth } from '../storage/health.ts';
import {
  closePaperTradeRecord,
  computeUnrealizedSnapshot,
  createPaperTradeRecord,
  getResearchStorageSummary,
  listBacktestHistory,
  listPaperTrades,
  saveBacktestRun,
  updatePaperTradeJournal,
} from '../storage/researchStore.ts';

const VALID_EXCHANGES = new Set<string>(SUPPORTED_EXCHANGES);
const VALID_TIMEFRAMES = new Set<string>(['3m', '5m', '15m', '1h', '4h', '1d', '1w']);
const VALID_PRIMARY_TIMEFRAMES = new Set<string>(['5m', '15m', '1h', '4h', '1d']);
const VALID_SYMBOL_RE = /^[A-Z0-9_-]{2,32}$/;
const VALID_ALERT_TYPES = new Set<string>([
  'NEW_RESEARCH_CANDIDATE',
  'MTF_ALIGNMENT',
  'LIQUIDITY_FILTER_PASSED',
  'FUNDING_FILTER_BLOCKED',
  'INDEPENDENT_VERIFICATION_PASSED',
  'CANDIDATE_INVALIDATED',
  'RESEARCH_SETUP_CHANGED',
]);

function parseBoundedNumber(raw: unknown, fallback: number, min: number, max: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

function validateExchange(raw: unknown): ExchangeId | null {
  if (typeof raw !== 'string') return null;
  const lower = raw.toLowerCase().trim();
  return VALID_EXCHANGES.has(lower) ? (lower as ExchangeId) : null;
}

function validateSymbol(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const upper = raw.toUpperCase().trim();
  return VALID_SYMBOL_RE.test(upper) ? upper : null;
}

function validateTimeframe(raw: unknown): Timeframe | null {
  if (typeof raw !== 'string') return null;
  const tf = raw.trim();
  return VALID_TIMEFRAMES.has(tf) ? (tf as Timeframe) : null;
}

function validatePrimaryTimeframe(raw: unknown): PrimaryTimeframe | null {
  if (typeof raw !== 'string') return null;
  const tf = raw.trim();
  return VALID_PRIMARY_TIMEFRAMES.has(tf) ? (tf as PrimaryTimeframe) : null;
}

export function createApiRouter(): Router {
  const router = Router();
  const serverStartedAt = new Date().toISOString();

  function buildSystemStatusPayload() {
    const providers = getProviderHealthSnapshot();
    const providerFailures = getProviderFailureLog(30);
    const lastScan = getLastScannerRun();
    const historicalStorage = getHistoricalStorageStats();
    const researchStorage = getResearchStorageSummary();
    const databaseHealth = checkDatabaseHealth();
    const apiHealth = getApiHealthMetrics();
    const alertHistory = getAlertHistory();
    const activeCooldowns = getActiveCooldowns();
    const distBundlePresent = fs.existsSync(path.resolve(process.cwd(), 'dist', 'index.html'));

    return {
      service: 'CTAQuantTrading API',
      backendStatus: databaseHealth.status === 'ERROR' ? 'DEGRADED' : 'OPERATIONAL',
      executionEnabled: false as const,
      signalApprovedDefault: false as const,
      serverUtcTime: new Date().toISOString(),
      serverStartedAt,
      storageMode: 'SERVER_PERSISTENT_DISK (Historical OHLCV, Paper Ledger, Backtests, Alerts) + BROWSER_LOCAL (UI Prefs)',
      historicalStorage,
      researchStorage,
      databaseHealth,
      apiHealth,
      providerFailures,
      alertSummary: {
        totalLogged: alertHistory.length,
        deliveredCount: alertHistory.filter((a) => a.deliveryStatus === 'DELIVERED').length,
        failedCount: alertHistory.filter((a) => a.deliveryStatus === 'FAILED').length,
        suppressedCount: alertHistory.filter((a) => a.deliveryStatus === 'SUPPRESSED_COOLDOWN').length,
        activeCooldownsCount: activeCooldowns.length,
      },
      deploymentConfig: {
        nodeEnv: process.env.NODE_ENV || 'development',
        port: Number(process.env.PORT) || 3000,
        distBundlePresent,
        healthEndpoint: '/healthz',
        executionEnabled: false as const,
        signalApprovedDefault: false as const,
        telegramCredentialsConfigured: isTelegramConfigured(),
        coingeckoKeyConfigured: Boolean(process.env.COINGECKO_API_KEY?.trim()),
        secretsServerSideOnly: true as const,
      },
      websocketStreaming: 'PLANNED (Currently on-demand REST)',
      scheduledJobs: 'DISABLED (Manual on-demand scanning active)',
      telegramConfigured: isTelegramConfigured(),
      providers,
      lastScannerRun: lastScan
        ? {
            runId: lastScan.runId,
            completedAt: lastScan.completedAt,
            evaluatedCount: lastScan.evaluatedCount,
            passedFiltersCount: lastScan.passedFiltersCount,
            blockedCount: lastScan.blockedCount,
          }
        : null,
      recentAnalysisCount: getRecentAnalyses().length,
    };
  }

  // 1. System Health & Status
  router.get('/system/status', (_req: Request, res: Response) => {
    res.json(buildSystemStatusPayload());
  });

  // 1b. On-demand Live Provider & Database Health Probe
  router.post('/system/probe', async (_req: Request, res: Response) => {
    try {
      await Promise.allSettled([
        getAllExchangeContracts(true),
        fetchCoinGeckoDiscovery({ pages: 1, forceRefresh: true }),
      ]);
      res.json(buildSystemStatusPayload());
    } catch {
      res.status(502).json({ error: 'Provider health probe failed' });
    }
  });

  // 2. Coin Discovery (CoinGecko public API)
  router.get('/discovery', async (req: Request, res: Response) => {
    try {
      const pages = parseBoundedNumber(req.query.pages, 2, 1, 4);
      const forceRefresh = req.query.refresh === 'true';
      const data = await fetchCoinGeckoDiscovery({ pages, forceRefresh });
      res.json(data);
    } catch {
      res.status(502).json({ error: 'Coin discovery provider request failed' });
    }
  });

  // 3. Futures Universe & Verified Contracts
  router.get('/futures/contracts', async (req: Request, res: Response) => {
    try {
      const forceRefresh = req.query.refresh === 'true';
      const exchangeFilter = req.query.exchange ? validateExchange(req.query.exchange) : null;
      if (req.query.exchange && !exchangeFilter) {
        res.status(400).json({ error: 'Invalid exchange parameter' });
        return;
      }
      const exchanges = exchangeFilter ? [exchangeFilter] : SUPPORTED_EXCHANGES;
      const result = await getAllExchangeContracts(forceRefresh, exchanges);
      res.json(result);
    } catch {
      res.status(502).json({ error: 'Failed to retrieve futures contracts' });
    }
  });

  // 4. Canonical Instrument Mapping
  router.get('/futures/mapping', async (req: Request, res: Response) => {
    try {
      const forceRefresh = req.query.refresh === 'true';
      const minExchanges = parseBoundedNumber(req.query.minExchanges, 1, 1, 4);
      const contractData = await getAllExchangeContracts(forceRefresh);
      const mappings = buildCanonicalInstrumentMapping(contractData.allContracts, minExchanges);
      res.json({
        mappings,
        summary: {
          totalCanonicalAssets: mappings.length,
          matched: mappings.filter((m) => m.outcome === 'MATCHED').length,
          ambiguous: mappings.filter((m) => m.outcome === 'AMBIGUOUS').length,
          unmatched: mappings.filter((m) => m.outcome === 'UNMATCHED').length,
          verifiedAllFour: mappings.filter((m) => m.outcome === 'MATCHED' && m.verifiedExchangeCount === 4).length,
        },
        errors: contractData.errors,
        fetchedAt: contractData.fetchedAt,
      });
    } catch {
      res.status(502).json({ error: 'Failed to build canonical instrument mapping' });
    }
  });

  // 5. Raw Multi-Exchange Public Market Data Bundle
  router.get('/market-data', async (req: Request, res: Response) => {
    const exchange = validateExchange(req.query.exchange);
    const symbol = validateSymbol(req.query.symbol);
    const timeframe = validateTimeframe(req.query.timeframe ?? '1h');
    const limit = parseBoundedNumber(req.query.limit, 180, 20, 300);

    if (!exchange || !symbol || !timeframe) {
      res.status(400).json({
        error: 'Invalid parameters. Provide valid exchange (binance|bybit|bitget|okx), symbol, and timeframe.',
      });
      return;
    }

    try {
      const bundle = await fetchMarketDataBundle(exchange, symbol, timeframe, limit);
      res.json(bundle);
    } catch {
      res.status(502).json({ error: 'Market data request failed' });
    }
  });

  // 6. Full Analysis Lab (Data Quality + Indicators + Structure + MTF + Liquidity + Funding + Risk + Confluence + Verifier)
  router.post('/analysis/run', async (req: Request, res: Response) => {
    const body = req.body ?? {};
    const exchange = validateExchange(body.exchange);
    const symbol = validateSymbol(body.exchangeSymbol ?? body.symbol);
    const timeframe = validatePrimaryTimeframe(body.timeframe ?? '1h');

    if (!exchange || !symbol || !timeframe) {
      res.status(400).json({
        error: 'Invalid analysis request. Provide valid exchange, exchangeSymbol, and primary timeframe (5m|15m|1h|4h|1d).',
      });
      return;
    }

    const riskRewardReference = parseBoundedNumber(body.riskRewardReference, 3, 1, 5);
    const liquidityConfig = {
      testNotionalUsdt: parseBoundedNumber(body.testNotionalUsdt, DEFAULT_LIQUIDITY_CONFIG.testNotionalUsdt, 10, 1_000_000),
      maxSpreadBps: parseBoundedNumber(body.maxSpreadBps, DEFAULT_LIQUIDITY_CONFIG.maxSpreadBps, 0.5, 200),
      maxSlippageBps: parseBoundedNumber(body.maxSlippageBps, DEFAULT_LIQUIDITY_CONFIG.maxSlippageBps, 0.5, 200),
      minVisibleDepthUsdt: parseBoundedNumber(body.minVisibleDepthUsdt, DEFAULT_LIQUIDITY_CONFIG.minVisibleDepthUsdt, 100, 10_000_000),
      maxOrderBookAgeSec: parseBoundedNumber(body.maxOrderBookAgeSec, DEFAULT_LIQUIDITY_CONFIG.maxOrderBookAgeSec, 1, 60),
    };
    const fundingConfig = {
      maxAdverseFundingBps: parseBoundedNumber(body.maxAdverseFundingBps, DEFAULT_FUNDING_CONFIG.maxAdverseFundingBps, 0.5, 100),
    };

    try {
      const report = await runFullInstrumentAnalysis({
        exchange,
        exchangeSymbol: symbol,
        timeframe,
        riskRewardReference,
        liquidityConfig,
        fundingConfig,
      });
      res.json(report);
    } catch {
      res.status(502).json({ error: 'Analysis pipeline execution failed' });
    }
  });

  router.get('/analysis/recent', (_req: Request, res: Response) => {
    res.json({ analyses: getRecentAnalyses() });
  });

  // 7. Live Market Scanner (15-step on-demand scanner)
  router.post('/scanner/run', async (req: Request, res: Response) => {
    const body = req.body ?? {};
    const timeframe = validatePrimaryTimeframe(body.primaryTimeframe ?? '1h') ?? '1h';
    const preferredExchange = validateExchange(body.preferredExchange ?? 'bybit') ?? 'bybit';
    const rawEnabled = Array.isArray(body.enabledExchanges) ? body.enabledExchanges : SUPPORTED_EXCHANGES;
    const enabledExchanges = rawEnabled
      .map((ex: unknown) => validateExchange(ex))
      .filter((ex: ExchangeId | null): ex is ExchangeId => ex !== null);

    try {
      const result = await runLiveMarketScanner({
        enabledExchanges: enabledExchanges.length > 0 ? enabledExchanges : [...SUPPORTED_EXCHANGES],
        minMarketCapUsd: parseBoundedNumber(body.minMarketCapUsd, DEFAULT_SCANNER_CONFIG.minMarketCapUsd, 0, 1_000_000_000_000),
        maxMarketCapUsd: parseBoundedNumber(body.maxMarketCapUsd, DEFAULT_SCANNER_CONFIG.maxMarketCapUsd, 100_000, 10_000_000_000_000),
        minExchangeListings: parseBoundedNumber(body.minExchangeListings, DEFAULT_SCANNER_CONFIG.minExchangeListings, 1, 4),
        primaryTimeframe: timeframe,
        preferredExchange,
        riskRewardReference: parseBoundedNumber(body.riskRewardReference, 3, 1, 5),
        maxAssetsToEvaluate: parseBoundedNumber(body.maxAssetsToEvaluate, 8, 1, 25),
        liquidity: {
          testNotionalUsdt: parseBoundedNumber(body.testNotionalUsdt, DEFAULT_LIQUIDITY_CONFIG.testNotionalUsdt, 10, 1_000_000),
          maxSpreadBps: parseBoundedNumber(body.maxSpreadBps, DEFAULT_LIQUIDITY_CONFIG.maxSpreadBps, 0.5, 200),
          maxSlippageBps: parseBoundedNumber(body.maxSlippageBps, DEFAULT_LIQUIDITY_CONFIG.maxSlippageBps, 0.5, 200),
          minVisibleDepthUsdt: parseBoundedNumber(body.minVisibleDepthUsdt, DEFAULT_LIQUIDITY_CONFIG.minVisibleDepthUsdt, 100, 10_000_000),
          maxOrderBookAgeSec: parseBoundedNumber(body.maxOrderBookAgeSec, DEFAULT_LIQUIDITY_CONFIG.maxOrderBookAgeSec, 1, 60),
        },
        funding: {
          maxAdverseFundingBps: parseBoundedNumber(body.maxAdverseFundingBps, DEFAULT_FUNDING_CONFIG.maxAdverseFundingBps, 0.5, 100),
        },
      });
      res.json(result);
    } catch {
      res.status(502).json({ error: 'Scanner execution failed' });
    }
  });

  router.get('/scanner/history', (_req: Request, res: Response) => {
    res.json({
      latest: getLastScannerRun(),
      history: getScannerHistory(),
    });
  });

  // 8. Multi-Exchange Comparison
  router.get('/multi-exchange/compare', async (req: Request, res: Response) => {
    const asset = validateSymbol(req.query.asset);
    if (!asset) {
      res.status(400).json({ error: 'Provide a valid canonical asset symbol (e.g., BTC, ETH, SOL)' });
      return;
    }
    const maxBookAgeSec = parseBoundedNumber(req.query.maxBookAgeSec, 10, 1, 60);
    try {
      const report = await runMultiExchangeComparison(asset, maxBookAgeSec);
      res.json(report);
    } catch {
      res.status(502).json({ error: 'Multi-exchange comparison failed' });
    }
  });

  // 9. Persistent Historical Market-Data Storage
  router.get('/historical/datasets', (_req: Request, res: Response) => {
    res.json({
      datasets: listHistoricalDatasets(),
      stats: getHistoricalStorageStats(),
    });
  });

  router.get('/historical/dataset', (req: Request, res: Response) => {
    const exchange = validateExchange(req.query.exchange);
    const symbol = validateSymbol(req.query.symbol);
    const timeframe = validateTimeframe(req.query.timeframe);
    if (!exchange || !symbol || !timeframe) {
      res.status(400).json({ error: 'Provide valid exchange, symbol, and timeframe' });
      return;
    }
    const dataset = loadHistoricalDataset(exchange, symbol, timeframe);
    if (!dataset) {
      res.status(404).json({ error: 'Historical dataset not found in persistent store' });
      return;
    }
    res.json(dataset);
  });

  router.post('/historical/sync', async (req: Request, res: Response) => {
    const body = req.body ?? {};
    const exchange = validateExchange(body.exchange);
    const symbol = validateSymbol(body.exchangeSymbol ?? body.symbol);
    const timeframe = validateTimeframe(body.timeframe ?? '1h');
    const limit = parseBoundedNumber(body.limit, 500, 120, 1000);

    if (!exchange || !symbol || !timeframe) {
      res.status(400).json({
        error: 'Provide valid exchange (binance|bybit|bitget|okx), exchangeSymbol, and timeframe.',
      });
      return;
    }

    try {
      const fetched = await fetchCandlesForExchange(exchange, symbol, timeframe, limit);
      if (fetched.error) {
        res.status(502).json({
          error: `Historical sync failed for ${exchange.toUpperCase()} ${symbol} (${timeframe}): ${fetched.error}`,
        });
        return;
      }

      const saved = saveHistoricalCandles({
        exchange,
        exchangeSymbol: symbol,
        timeframe,
        incomingCandles: fetched.candles,
        source: `${exchange.toUpperCase()} Public Futures REST Klines`,
        syncedAt: fetched.fetchedAt,
      });

      res.json({
        ...saved,
        fetchedRawCount: fetched.candles.length,
      });
    } catch {
      res.status(502).json({ error: 'Historical market-data sync failed' });
    }
  });

  router.delete('/historical/dataset', (req: Request, res: Response) => {
    const exchange = validateExchange(req.query.exchange);
    const symbol = validateSymbol(req.query.symbol);
    const timeframe = validateTimeframe(req.query.timeframe);
    if (!exchange || !symbol || !timeframe) {
      res.status(400).json({ error: 'Provide valid exchange, symbol, and timeframe' });
      return;
    }
    const deleted = deleteHistoricalDataset(exchange, symbol, timeframe);
    res.json({ deleted });
  });

  // 10. Paper Trading & Trade Journal (Server-Persisted, execution_enabled = false)
  router.get('/paper-trades', (_req: Request, res: Response) => {
    res.json({
      trades: listPaperTrades(),
      storageType: 'SERVER_PERSISTENT',
      execution_enabled: false,
    });
  });

  router.post('/paper-trades', (req: Request, res: Response) => {
    const body = req.body ?? {};
    const exchange = validateExchange(body.exchange);
    const symbol = validateSymbol(body.exchangeSymbol ?? body.symbol);
    const canonicalAssetId = validateSymbol(body.canonicalAssetId ?? body.symbol);
    const timeframe = validatePrimaryTimeframe(body.timeframe ?? '1h');
    const direction = body.direction === 'LONG' || body.direction === 'SHORT' ? body.direction : null;

    if (!exchange || !symbol || !canonicalAssetId || !timeframe || !direction) {
      res.status(400).json({ error: 'Invalid paper trade fields (exchange, symbol, timeframe, or direction).' });
      return;
    }

    try {
      const trade = createPaperTradeRecord({
        canonicalAssetId,
        exchange,
        exchangeSymbol: symbol,
        timeframe,
        strategyTag: typeof body.strategyTag === 'string' ? body.strategyTag : 'Manual-Research',
        direction,
        entryPrice: Number(body.entryPrice),
        stopLoss: Number(body.stopLoss),
        targetPrice: Number(body.targetPrice),
        positionSizeUsdt: Number(body.positionSizeUsdt),
        accountCapitalRefUsdt: body.accountCapitalRefUsdt ? Number(body.accountCapitalRefUsdt) : null,
        riskPctUsed: body.riskPctUsed ? Number(body.riskPctUsed) : null,
        feeBpsPerSide: body.feeBpsPerSide !== undefined ? Number(body.feeBpsPerSide) : 5,
        slippageBps: body.slippageBps !== undefined ? Number(body.slippageBps) : 5,
        fundingBpsPer8h: body.fundingBpsPer8h !== undefined ? Number(body.fundingBpsPer8h) : 1,
        notes: typeof body.notes === 'string' ? body.notes : '',
      });
      res.status(201).json({ trade });
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid paper trade geometry' });
    }
  });

  router.patch('/paper-trades/:id/close', (req: Request, res: Response) => {
    const id = typeof req.params.id === 'string' ? req.params.id.trim() : '';
    const body = req.body ?? {};
    const validExitReasons = new Set([
      'MANUAL_CLOSE',
      'TARGET_REACHED',
      'STOP_TRIGGERED',
      'INVALIDATED',
      'TIME_EXIT',
    ]);
    const exitReason =
      typeof body.exitReason === 'string' && validExitReasons.has(body.exitReason)
        ? (body.exitReason as 'MANUAL_CLOSE' | 'TARGET_REACHED' | 'STOP_TRIGGERED' | 'INVALIDATED' | 'TIME_EXIT')
        : 'MANUAL_CLOSE';

    if (!id || !/^[A-Z0-9_-]{3,40}$/.test(id)) {
      res.status(400).json({ error: 'Invalid paper trade ID' });
      return;
    }

    try {
      const trade = closePaperTradeRecord({
        id,
        exitPrice: Number(body.exitPrice),
        exitReason,
        fundingUsdt: body.fundingUsdt !== undefined ? Number(body.fundingUsdt) : undefined,
        slippageUsdtOverride:
          body.slippageUsdtOverride !== undefined ? Number(body.slippageUsdtOverride) : undefined,
        reviewNotes: typeof body.reviewNotes === 'string' ? body.reviewNotes : undefined,
      });
      if (!trade) {
        res.status(404).json({ error: 'Paper trade not found' });
        return;
      }
      res.json({ trade });
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to close paper trade' });
    }
  });

  router.patch('/paper-trades/:id/journal', (req: Request, res: Response) => {
    const id = typeof req.params.id === 'string' ? req.params.id.trim() : '';
    const body = req.body ?? {};
    const validStatuses = new Set(['UNREVIEWED', 'FOLLOWED_PLAN', 'DEVIATED', 'ARCHIVED']);

    if (!id || !/^[A-Z0-9_-]{3,40}$/.test(id)) {
      res.status(400).json({ error: 'Invalid paper trade ID' });
      return;
    }

    const updated = updatePaperTradeJournal(id, {
      notes: typeof body.notes === 'string' ? body.notes : undefined,
      reviewStatus:
        typeof body.reviewStatus === 'string' && validStatuses.has(body.reviewStatus)
          ? (body.reviewStatus as 'UNREVIEWED' | 'FOLLOWED_PLAN' | 'DEVIATED' | 'ARCHIVED')
          : undefined,
      reviewNotes: typeof body.reviewNotes === 'string' ? body.reviewNotes : undefined,
      lessonsLearned: typeof body.lessonsLearned === 'string' ? body.lessonsLearned : undefined,
    });

    if (!updated) {
      res.status(404).json({ error: 'Paper trade not found' });
      return;
    }
    res.json({ trade: updated });
  });

  router.post('/paper-trades/mark-to-market', async (_req: Request, res: Response) => {
    const openTrades = listPaperTrades().filter((t) => t.outcome === 'OPEN');
    if (openTrades.length === 0) {
      res.json({ snapshots: [], refreshedAt: new Date().toISOString() });
      return;
    }

    // Deduplicate ticker calls by (exchange, symbol)
    const uniqueKeys = Array.from(
      new Set(openTrades.map((t) => `${t.exchange}::${t.exchangeSymbol}`))
    );
    const tickerMap = new Map<
      string,
      Awaited<ReturnType<typeof fetchTickerForExchange>>
    >();

    await Promise.all(
      uniqueKeys.map(async (key) => {
        const [ex, sym] = key.split('::');
        const ticker = await fetchTickerForExchange(ex as ExchangeId, sym);
        tickerMap.set(key, ticker);
      })
    );

    const snapshots = openTrades.map((trade) => {
      const ticker = tickerMap.get(`${trade.exchange}::${trade.exchangeSymbol}`);
      return computeUnrealizedSnapshot({
        trade,
        markPrice: ticker?.markPrice ?? ticker?.lastPrice ?? null,
        priceSource: ticker?.source ?? null,
        fetchedAt: ticker?.fetchedAt ?? new Date().toISOString(),
        error: ticker?.error ?? null,
      });
    });

    res.json({ snapshots, refreshedAt: new Date().toISOString() });
  });

  // 11. Historical Backtesting (Persistent Store + Zero Look-Ahead + OOS + Walk-Forward)
  router.get('/backtest/history', (_req: Request, res: Response) => {
    res.json({ history: listBacktestHistory() });
  });

  router.post('/backtest/run', async (req: Request, res: Response) => {
    const body = req.body ?? {};
    const exchange = validateExchange(body.exchange);
    const symbol = validateSymbol(body.exchangeSymbol ?? body.symbol);
    const timeframe = validateTimeframe(body.timeframe ?? '1h');
    const mode =
      body.mode === 'OUT_OF_SAMPLE' || body.mode === 'WALK_FORWARD' ? body.mode : 'IN_SAMPLE';
    const dataSource =
      body.dataSource === 'PERSISTENT_STORE' ? 'PERSISTENT_STORE' : 'SYNC_AND_STORE';

    if (!exchange || !symbol || !timeframe) {
      res.status(400).json({ error: 'Provide valid exchange, exchangeSymbol, and timeframe for backtesting' });
      return;
    }

    const startTime =
      body.startTime !== undefined && body.startTime !== null && Number.isFinite(Number(body.startTime))
        ? Number(body.startTime)
        : null;
    const endTime =
      body.endTime !== undefined && body.endTime !== null && Number.isFinite(Number(body.endTime))
        ? Number(body.endTime)
        : null;

    const config: BacktestConfig = {
      exchange,
      exchangeSymbol: symbol,
      timeframe,
      dataSource,
      startTime,
      endTime,
      initialCapitalUsdt: parseBoundedNumber(body.initialCapitalUsdt, 10000, 100, 10_000_000),
      riskPerTradePct: parseBoundedNumber(body.riskPerTradePct, 1, 0.1, 10),
      riskRewardRatio: parseBoundedNumber(body.riskRewardRatio, 3, 1, 5),
      feeBpsPerSide: parseBoundedNumber(body.feeBpsPerSide, 5, 0, 50),
      spreadBps: parseBoundedNumber(body.spreadBps, 4, 0, 100),
      slippageBps: parseBoundedNumber(body.slippageBps, 5, 0, 100),
      fundingBpsPer8h: parseBoundedNumber(body.fundingBpsPer8h, 1, -20, 50),
      mode,
      inSampleRatio: parseBoundedNumber(body.inSampleRatio, 0.7, 0.5, 0.85),
      walkForwardWindowsCount: parseBoundedNumber(body.walkForwardWindowsCount, 3, 2, 5),
    };

    try {
      let syncWarning: string | null = null;
      if (dataSource === 'SYNC_AND_STORE') {
        const candleRes = await fetchCandlesForExchange(exchange, symbol, timeframe, 500);
        if (candleRes.error) {
          syncWarning = `Live historical sync failed (${candleRes.error})`;
        } else if (candleRes.candles.length > 0) {
          saveHistoricalCandles({
            exchange,
            exchangeSymbol: symbol,
            timeframe,
            incomingCandles: candleRes.candles,
            source: `${exchange.toUpperCase()} Public Futures REST Klines`,
            syncedAt: candleRes.fetchedAt,
          });
        }
      }

      const stored = loadHistoricalDataset(exchange, symbol, timeframe);
      if (!stored || stored.candles.length === 0) {
        const empty = computeBacktestMetrics([], config.initialCapitalUsdt);
        res.json({
          runId: `BT-BLOCKED-${Date.now().toString(36).toUpperCase()}`,
          status: 'BLOCKED',
          blockingReasons: [
            ...(syncWarning ? [syncWarning] : []),
            `No persisted historical candles found for ${exchange.toUpperCase()} ${symbol} (${timeframe}). Sync historical market data first; missing data is never fabricated.`,
          ],
          config,
          dataSource,
          candlesUsed: 0,
          storedDatasetCandleCount: 0,
          datasetGapCount: 0,
          rangeRestricted: false,
          rangeRestrictionNote: null,
          startTimestamp: null,
          endTimestamp: null,
          overall: empty,
          inSample: null,
          outOfSample: null,
          walkForwardSummary: null,
          walkForwardWindows: [],
          equityCurve: [],
          trades: [],
          evaluatedAt: new Date().toISOString(),
          disclaimer: 'Historical backtest blocked due to missing persistent historical candles.',
        });
        return;
      }

      const result = runHistoricalBacktest(stored.candles, config, Date.now(), {
        dataSource,
        storedDatasetCandleCount: stored.candleCount,
      });

      if (result.status === 'COMPLETED') {
        saveBacktestRun(result);
      }

      res.json(result);
    } catch {
      res.status(502).json({ error: 'Backtesting request failed' });
    }
  });

  // 12. Alerts & Server-side Telegram Dispatch (Persistent History, Cooldowns, Retries)
  router.get('/alerts', (_req: Request, res: Response) => {
    res.json({
      telegramConfigured: isTelegramConfigured(),
      storageType: 'SERVER_PERSISTENT',
      history: getAlertHistory(),
      activeCooldowns: getActiveCooldowns(),
    });
  });

  router.post('/alerts/verify-telegram', async (_req: Request, res: Response) => {
    const verification = await verifyTelegramCredentials();
    res.json(verification);
  });

  router.post('/alerts/dispatch', async (req: Request, res: Response) => {
    const body = req.body ?? {};
    const type = typeof body.type === 'string' && VALID_ALERT_TYPES.has(body.type) ? (body.type as AlertType) : null;
    const exchange = validateExchange(body.exchange);
    const symbol = validateSymbol(body.exchangeSymbol ?? body.symbol);
    const canonicalAssetId = validateSymbol(body.canonicalAssetId ?? body.symbol);
    const summary = typeof body.summary === 'string' ? body.summary.trim().slice(0, 280) : '';

    if (!type || !exchange || !symbol || !canonicalAssetId || !summary) {
      res.status(400).json({ error: 'Invalid alert dispatch payload' });
      return;
    }

    const record = await dispatchResearchAlert({
      type,
      canonicalAssetId,
      exchange,
      exchangeSymbol: symbol,
      summary,
      cooldownSec: parseBoundedNumber(body.cooldownSec, 300, 10, 86400),
      deliverTelegram: Boolean(body.deliverTelegram),
    });

    res.json({
      record,
      telegramConfigured: isTelegramConfigured(),
      activeCooldowns: getActiveCooldowns(),
    });
  });

  router.post('/alerts/:id/retry', async (req: Request, res: Response) => {
    const id = typeof req.params.id === 'string' ? req.params.id.trim() : '';
    if (!id || !/^[A-Z0-9_-]{3,48}$/.test(id)) {
      res.status(400).json({ error: 'Invalid alert ID' });
      return;
    }

    try {
      const updated = await retryAlertDelivery(id);
      if (!updated) {
        res.status(404).json({ error: 'Alert record not found' });
        return;
      }
      res.json({
        record: updated,
        telegramConfigured: isTelegramConfigured(),
        activeCooldowns: getActiveCooldowns(),
      });
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Unable to retry alert delivery' });
    }
  });

  return router;
}
