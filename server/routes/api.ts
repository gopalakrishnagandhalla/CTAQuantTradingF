import fs from 'fs';
import path from 'path';
import { Router, type Request, type Response } from 'express';
import {
  SUPPORTED_EXCHANGES,
  type AlertType,
  type BacktestConfig,
  type CandidateProfileTag,
  type DigestPeriod,
  type ExchangeId,
  type PrimaryTimeframe,
  type RegimePolicyMode,
  type SignalAlertEventType,
  type SignalAuditOutcomeBucket,
  type SignalLossCauseLabel,
  type SignalNotificationDeliveryStatus,
  type TelegramScorecardScope,
  type TelegramVisualEventKind,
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
import {
  getCandidateDiscoveryHistory,
  getLatestCandidateDiscovery,
  runAutomatedCandidateDiscovery,
} from '../engines/candidateDiscovery.ts';
import { evaluateEntryPrecision } from '../engines/entryPrecision.ts';
import { evaluateMarketRegime } from '../engines/marketRegime.ts';
import {
  buildMultiTargetRiskPlan,
  DEFAULT_TAKER_FEE_BPS_PER_SIDE,
  derivePerSideSlippageFromMidQuote,
} from '../engines/riskGeometryEngine.ts';
import {
  getLatestLifecycleMonitorRun,
  getLifecycleMonitorHistory,
  runSignalLifecycleMonitorCycle,
} from '../engines/signalLifecycleMonitor.ts';
import {
  getLatestPipelineRun,
  getPipelineRunHistory,
  runAutomatedSignalPipeline,
} from '../engines/signalPipeline.ts';
import {
  buildLiveTestSignalAndChart,
  generateSignalChartPhoto,
  getAllSignalNotificationsForCloudSnapshot,
  listEarlySetupAlerts,
  listSignalNotifications,
  restoreSignalNotificationsFromCloudSnapshot,
  retrySignalNotification,
  sendTestSignalNotification,
  withSignalNotificationsLock,
} from '../engines/signalNotifier.ts';
import {
  computeStoredPerformanceDigestReport,
  dispatchPerformanceDigest,
  renderPerformanceDigestCardPng,
} from '../engines/performanceDigest.ts';
import {
  computeStoredSignalPerformance,
  computeStoredTelegramSignalScorecard,
} from '../engines/signalPerformanceEngine.ts';
import {
  ALL_SIGNAL_LOSS_CAUSES,
  getStoredSignalQualityAudit,
} from '../engines/signalAuditEngine.ts';
import { simulateExchangeOrderExecution } from '../engines/executionSimulator.ts';
import { buildSlFailureAnalysisReport } from '../engines/slFailureAnalysisEngine.ts';
import { selectMetaStrategy } from '../engines/strategies/metaStrategySelector.ts';
import { fetchSignalReplayReport } from '../engines/signalReplay.ts';
import { evaluateSignalStrategy } from '../engines/signalStrategy.ts';
import { selectBestVenueLive } from '../engines/venueSelector.ts';
import { attachOptionalAuth, requireAuth, requireRole } from '../middleware/auth.ts';
import { getApiHealthMetrics, recordRateLimitRejection } from '../monitoring/apiMetrics.ts';
import { getSecurityAuditLog, recordSecurityAuditEvent } from '../monitoring/securityAudit.ts';
import { fetchCoinGeckoDiscovery } from '../providers/coingecko.ts';
import { getProviderFailureLog, getProviderHealthSnapshot } from '../providers/http.ts';
import {
  fetchCandlesForExchange,
  fetchMarketDataBundle,
  fetchTickerForExchange,
  getAllExchangeContracts,
} from '../providers/index.ts';
import { marketStreamManager } from '../providers/streamManager.ts';
import { issueWsTicket } from '../realtime/wsHub.ts';
import { getCorruptStorageWarnings } from '../storage/fileMutex.ts';
import {
  ALL_SIGNAL_ALERT_EVENTS,
  buildScannerConfigMigrationPreview,
  hasCustomSavedAutoSignalConfig,
  inspectAutoSignalConfigConsistency,
  loadAutoSignalConfig,
  resetAutoSignalConfig,
  restoreAutoSignalConfigFromCloud,
  saveAutoSignalConfig,
} from '../storage/signalConfigStore.ts';
import {
  closePublishedSignalManually,
  expireStaleSignals,
  getAllSignalsForCloudSnapshot,
  getPublishedSignalById,
  getSignalPublicationAudit,
  getSignalStoreSummary,
  listPublishedSignals,
  restoreSignalsFromCloudSnapshot,
  withSignalPublicationLock,
} from '../storage/signalPublicationStore.ts';
import { crowdFadeWorker } from '../worker/crowdFadeWorker.ts';
import { scanWorker } from '../worker/scanWorker.ts';
import {
  deleteHistoricalDataset,
  getHistoricalStorageStats,
  listAllHistoricalArchivesSummary,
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
  restorePaperTradesFromCloudSnapshot,
  saveBacktestRun,
  updatePaperTradeJournal,
} from '../storage/researchStore.ts';

const VALID_EXCHANGES = new Set<string>(SUPPORTED_EXCHANGES);
const VALID_TIMEFRAMES = new Set<string>(['3m', '5m', '15m', '1h', '4h', '1d', '1w']);
const VALID_PRIMARY_TIMEFRAMES = new Set<string>(['5m', '15m', '1h', '4h', '1d']);
const VALID_REGIME_POLICIES = new Set<string>(['STRICT', 'BALANCED', 'ADAPTIVE']);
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

function validateRegimePolicy(raw: unknown): RegimePolicyMode | null {
  if (typeof raw !== 'string') return null;
  const upper = raw.trim().toUpperCase();
  return VALID_REGIME_POLICIES.has(upper) ? (upper as RegimePolicyMode) : null;
}

function createScopedRateLimiter(maxPerMinute: number, scopeLabel: string) {
  const hits = new Map<string, { count: number; windowStart: number }>();
  const windowMs = 60_000;
  return (req: Request, res: Response, next: () => void): void => {
    const key = `${req.authUser?.uid ?? req.ip ?? 'unknown'}:${scopeLabel}`;
    const now = Date.now();
    const entry = hits.get(key);
    if (!entry || now - entry.windowStart > windowMs) {
      hits.set(key, { count: 1, windowStart: now });
      next();
      return;
    }
    entry.count += 1;
    if (entry.count > maxPerMinute) {
      recordRateLimitRejection();
      recordSecurityAuditEvent({
        eventType: 'RATE_LIMIT_EXCEEDED',
        severity: 'WARN',
        actorUid: req.authUser?.uid ?? null,
        actorEmail: req.authUser?.email ?? null,
        actorRole: req.authUser?.role ?? null,
        ip: req.ip,
        method: req.method,
        path: req.originalUrl,
        outcome: 'BLOCKED',
        detail: `Scoped rate limit exceeded for ${scopeLabel} (${entry.count}/${maxPerMinute})`,
      });
      res.status(429).json({
        error: `Rate limit exceeded for ${scopeLabel}. Please wait before retrying.`,
        retryAfterSec: Math.ceil((entry.windowStart + windowMs - now) / 1000),
      });
      return;
    }
    next();
  };
}

function stripUnsafeObjectKeys<T>(input: T, depth = 0): T {
  if (depth > 8 || input === null || typeof input !== 'object') {
    return input;
  }
  if (Array.isArray(input)) {
    return input.map((item) => stripUnsafeObjectKeys(item, depth + 1)) as unknown as T;
  }
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') {
      continue;
    }
    clean[k] = stripUnsafeObjectKeys(v, depth + 1);
  }
  return clean as T;
}

export function createApiRouter(): Router {
  const router = Router();
  const serverStartedAt = new Date().toISOString();
  const requireOperator = requireRole(['OPERATOR', 'ADMIN']);
  const requireAdmin = requireRole(['ADMIN']);
  const heavyComputeLimiter = createScopedRateLimiter(25, 'heavy-analysis');
  const sensitiveControlLimiter = createScopedRateLimiter(15, 'sensitive-control');

  router.use(attachOptionalAuth);

  router.get('/auth/session', (req: Request, res: Response) => {
    res.json({
      authenticated: Boolean(req.authUser),
      user: req.authUser ?? null,
      execution_enabled: false,
      signal_approved: false,
    });
  });

  router.get('/security/audit', requireAdmin, (req: Request, res: Response) => {
    const limit = Math.round(parseBoundedNumber(req.query.limit, 100, 1, 250));
    res.json({
      events: getSecurityAuditLog(limit),
      requestedBy: req.authUser?.uid ?? null,
      execution_enabled: false,
      signal_approved: false,
    });
  });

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
      websocketStreaming: (() => {
        const s = marketStreamManager.getStatus();
        const connected = s.exchanges.filter((e) => e.state === 'CONNECTED').length;
        return s.active
          ? `ACTIVE (${connected}/${s.exchanges.length} WS connected, REST fallback enabled)`
          : 'STANDBY (Real-time /ws hub ready; exchange stream starts with worker or stream control)';
      })(),
      scheduledJobs: (() => {
        const w = scanWorker.getStatus();
        return w.schedulerActive
          ? `ACTIVE (${w.status}, interval=${w.intervalSec}s, profile=${w.threeProfileCoverage?.activeProfile ?? 'ALL'}, cycles=${w.totalCyclesRun})`
          : `PAUSED (Worker ${w.status}, manual trigger enabled)`;
      })(),
      threeProfileCoverage: scanWorker.getStatus().threeProfileCoverage ?? null,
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
  router.post('/system/probe', sensitiveControlLimiter, requireAdmin, async (req: Request, res: Response) => {
    try {
      await Promise.allSettled([
        getAllExchangeContracts(true),
        fetchCoinGeckoDiscovery({ pages: 1, forceRefresh: true }),
      ]);
      recordSecurityAuditEvent({
        eventType: 'WORKER_CONTROL',
        severity: 'INFO',
        actorUid: req.authUser?.uid ?? null,
        actorEmail: req.authUser?.email ?? null,
        actorRole: req.authUser?.role ?? null,
        ip: req.ip,
        method: req.method,
        path: req.originalUrl,
        outcome: 'ALLOWED',
        detail: 'Manual provider health probe executed',
      });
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

  // 5b. Paginated historical candles (for interactive chart left-scroll loading)
  router.get('/market-data/history', async (req: Request, res: Response) => {
    const exchange = validateExchange(req.query.exchange);
    const symbol = validateSymbol(req.query.symbol);
    const timeframe = validateTimeframe(req.query.timeframe ?? '1h');
    const limit = Math.round(parseBoundedNumber(req.query.limit, 150, 20, 300));
    const beforeRaw = req.query.before !== undefined ? Number(req.query.before) : undefined;
    const beforeMs =
      beforeRaw !== undefined && Number.isFinite(beforeRaw) && beforeRaw > 0 ? beforeRaw : undefined;

    if (!exchange || !symbol || !timeframe) {
      res.status(400).json({
        error: 'Invalid parameters. Provide valid exchange (binance|bybit|bitget|okx), symbol, and timeframe.',
      });
      return;
    }

    try {
      const candleRes = await fetchCandlesForExchange(exchange, symbol, timeframe, limit, beforeMs);
      res.json({
        exchange,
        exchangeSymbol: symbol,
        timeframe,
        beforeMs: beforeMs ?? null,
        candles: candleRes.candles,
        fetchedAt: candleRes.fetchedAt,
        error: candleRes.error,
        hasMore: candleRes.candles.length >= Math.min(limit, 20),
      });
    } catch {
      res.status(502).json({ error: 'Historical candle pagination request failed' });
    }
  });

  // 6. Full Analysis Lab (Data Quality + Indicators + Structure + MTF + Liquidity + Funding + Risk + Confluence + Verifier)
  router.post('/analysis/run', heavyComputeLimiter, requireOperator, async (req: Request, res: Response) => {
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

    const regimePolicy =
      body.regimePolicy !== undefined ? validateRegimePolicy(body.regimePolicy) : undefined;
    if (body.regimePolicy !== undefined && !regimePolicy) {
      res.status(400).json({ error: 'regimePolicy must be STRICT, BALANCED, or ADAPTIVE' });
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
        regimePolicy: regimePolicy ?? undefined,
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
  router.post('/scanner/run', heavyComputeLimiter, requireOperator, async (req: Request, res: Response) => {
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

  router.post('/historical/sync', heavyComputeLimiter, requireOperator, async (req: Request, res: Response) => {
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

  router.delete('/historical/dataset', sensitiveControlLimiter, requireOperator, (req: Request, res: Response) => {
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

  router.post('/paper-trades', requireOperator, (req: Request, res: Response) => {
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

  router.patch('/paper-trades/:id/close', requireOperator, (req: Request, res: Response) => {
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

  router.patch('/paper-trades/:id/journal', requireOperator, (req: Request, res: Response) => {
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

  router.post('/paper-trades/mark-to-market', requireOperator, async (_req: Request, res: Response) => {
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

  router.post('/backtest/run', heavyComputeLimiter, requireOperator, async (req: Request, res: Response) => {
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

  router.post('/alerts/verify-telegram', sensitiveControlLimiter, requireAdmin, async (req: Request, res: Response) => {
    const verification = await verifyTelegramCredentials();
    recordSecurityAuditEvent({
      eventType: 'TELEGRAM_ACTION',
      severity: 'INFO',
      actorUid: req.authUser?.uid ?? null,
      actorEmail: req.authUser?.email ?? null,
      actorRole: req.authUser?.role ?? null,
      ip: req.ip,
      method: req.method,
      path: req.originalUrl,
      outcome: 'ALLOWED',
      detail: `Telegram credentials verification (verified=${verification.verified})`,
    });
    res.json(verification);
  });

  router.post('/alerts/dispatch', sensitiveControlLimiter, requireOperator, async (req: Request, res: Response) => {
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

  router.post('/alerts/:id/retry', sensitiveControlLimiter, requireOperator, async (req: Request, res: Response) => {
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

  // 13. Automated Research Signal Engine — Phase B Configuration & Strategy Evaluation
  router.get('/signals/config', (_req: Request, res: Response) => {
    const stored = loadAutoSignalConfig();
    res.json({
      ...stored,
      configConsistency: inspectAutoSignalConfigConsistency(stored.config),
    });
  });

  router.put('/signals/config', sensitiveControlLimiter, requireAdmin, (req: Request, res: Response) => {
    const sanitizedBody = stripUnsafeObjectKeys(req.body);
    const result = saveAutoSignalConfig(sanitizedBody);
    if (!result.ok || !result.stored) {
      res.status(400).json({
        error: result.errors[0] ?? 'Invalid signal engine configuration',
        validationErrors: result.errors,
      });
      return;
    }
    recordSecurityAuditEvent({
      eventType: 'CONFIG_MODIFIED',
      severity: 'INFO',
      actorUid: req.authUser?.uid ?? null,
      actorEmail: req.authUser?.email ?? null,
      actorRole: req.authUser?.role ?? null,
      ip: req.ip,
      method: req.method,
      path: req.originalUrl,
      outcome: 'ALLOWED',
      detail: `Updated signal engine configuration v${result.stored.configVersion}`,
    });
    scanWorker.syncWithConfig();
    res.json(result.stored);
  });

  router.post('/signals/config/reset', sensitiveControlLimiter, requireAdmin, (req: Request, res: Response) => {
    const reset = resetAutoSignalConfig();
    recordSecurityAuditEvent({
      eventType: 'CONFIG_MODIFIED',
      severity: 'WARN',
      actorUid: req.authUser?.uid ?? null,
      actorEmail: req.authUser?.email ?? null,
      actorRole: req.authUser?.role ?? null,
      ip: req.ip,
      method: req.method,
      path: req.originalUrl,
      outcome: 'ALLOWED',
      detail: `Reset signal engine configuration to defaults (v${reset.configVersion})`,
    });
    scanWorker.syncWithConfig();
    res.json(reset);
  });

  router.post('/signals/strategy/evaluate', heavyComputeLimiter, requireOperator, async (req: Request, res: Response) => {
    const body = req.body ?? {};
    const stored = loadAutoSignalConfig();
    const exchange = validateExchange(body.exchange);
    const symbol = validateSymbol(body.exchangeSymbol ?? body.symbol);
    const timeframe = validatePrimaryTimeframe(body.timeframe ?? stored.config.scanning.primaryTimeframe);

    if (!exchange || !symbol || !timeframe) {
      res.status(400).json({
        error: 'Provide valid exchange (binance|bybit|bitget|okx), exchangeSymbol, and primary timeframe (5m|15m|1h|4h|1d).',
      });
      return;
    }

    const regimePolicy =
      body.regimePolicy !== undefined ? validateRegimePolicy(body.regimePolicy) : undefined;
    if (body.regimePolicy !== undefined && !regimePolicy) {
      res.status(400).json({ error: 'regimePolicy must be STRICT, BALANCED, or ADAPTIVE' });
      return;
    }

    try {
      const report = await runFullInstrumentAnalysis({
        exchange,
        exchangeSymbol: symbol,
        timeframe,
        regimePolicy: regimePolicy ?? stored.config.strategy.regimePolicy,
        riskRewardReference: stored.config.risk.minRiskReward,
        liquidityConfig: {
          testNotionalUsdt: stored.config.executionQuality.testNotionalUsdt,
          maxSpreadBps: stored.config.executionQuality.maxSpreadBps,
          maxSlippageBps: stored.config.executionQuality.maxSlippageBps,
          minVisibleDepthUsdt: stored.config.executionQuality.minVisibleDepthUsdt,
          maxOrderBookAgeSec: stored.config.executionQuality.maxOrderBookAgeSec,
        },
        fundingConfig: {
          maxAdverseFundingBps: stored.config.executionQuality.maxAdverseFundingBps,
        },
      });

      const closedCandles = report.marketData.candles.filter((c) => c.isClosed);
      const strategy = evaluateSignalStrategy({
        closedCandles,
        technical: report.technical,
        structure: report.structure,
        mtf: report.mtf,
        confluence: report.confluence,
        config: stored.config,
      });

      res.json({
        exchange,
        exchangeSymbol: symbol,
        canonicalAssetId: report.canonicalAssetId,
        timeframe,
        configVersion: stored.configVersion,
        configHash: stored.configHash,
        strategy,
        hierarchicalRegime: report.hierarchicalRegime,
        dataQualityPassed: report.dataQuality.passed,
        mtfStatus: report.mtf.status,
        liquidityStatus: report.liquidity.status,
        fundingStatus: report.funding.status,
        verifierStatus: report.verification.overallStatus,
        verificationId: report.verification.verificationId,
        analyzedAt: report.analyzedAt,
        signal_approved: false,
        execution_enabled: false,
      });
    } catch {
      res.status(502).json({ error: 'Strategy evaluation pipeline failed' });
    }
  });

  // 14. Automated Background Scan Worker, Streaming Feeds & Best-Venue Selector (Phase C)
  router.get('/worker/status', (_req: Request, res: Response) => {
    res.json(scanWorker.getStatus());
  });

  router.post('/worker/start', sensitiveControlLimiter, requireAdmin, (req: Request, res: Response) => {
    const body = req.body ?? {};
    const allowedIntervals = new Set<number>([60, 180, 300, 900]);
    let intervalSec: 60 | 180 | 300 | 900 | undefined;
    if (body.intervalSec !== undefined) {
      const n = Number(body.intervalSec);
      if (!Number.isFinite(n) || !allowedIntervals.has(n)) {
        res.status(400).json({ error: 'intervalSec must be one of 60, 180, 300, or 900 seconds' });
        return;
      }
      intervalSec = n as 60 | 180 | 300 | 900;
    }
    const startStreams = Boolean(body.startStreams);
    const runImmediately = body.runImmediately !== false;
    const snapshot = scanWorker.start({ intervalSec, startStreams, runImmediately });
    recordSecurityAuditEvent({
      eventType: 'WORKER_CONTROL',
      severity: 'INFO',
      actorUid: req.authUser?.uid ?? null,
      actorEmail: req.authUser?.email ?? null,
      actorRole: req.authUser?.role ?? null,
      ip: req.ip,
      method: req.method,
      path: req.originalUrl,
      outcome: 'ALLOWED',
      detail: `Worker started (interval=${snapshot.intervalSec}s, streams=${startStreams})`,
    });
    res.json(snapshot);
  });

  router.post('/worker/stop', sensitiveControlLimiter, requireAdmin, (req: Request, res: Response) => {
    const body = req.body ?? {};
    const stopStreams = Boolean(body.stopStreams);
    const snapshot = scanWorker.stop({ stopStreams });
    recordSecurityAuditEvent({
      eventType: 'WORKER_CONTROL',
      severity: 'INFO',
      actorUid: req.authUser?.uid ?? null,
      actorEmail: req.authUser?.email ?? null,
      actorRole: req.authUser?.role ?? null,
      ip: req.ip,
      method: req.method,
      path: req.originalUrl,
      outcome: 'ALLOWED',
      detail: `Worker stopped (stopStreams=${stopStreams})`,
    });
    res.json(snapshot);
  });

  router.post('/worker/trigger', sensitiveControlLimiter, requireAdmin, async (req: Request, res: Response) => {
    const outcome = await scanWorker.runCycle('MANUAL');
    recordSecurityAuditEvent({
      eventType: 'WORKER_CONTROL',
      severity: 'INFO',
      actorUid: req.authUser?.uid ?? null,
      actorEmail: req.authUser?.email ?? null,
      actorRole: req.authUser?.role ?? null,
      ip: req.ip,
      method: req.method,
      path: req.originalUrl,
      outcome: outcome.skippedLocked ? 'BLOCKED' : 'ALLOWED',
      detail: outcome.skippedLocked
        ? 'Manual worker trigger skipped due to active distributed scan lock'
        : `Manual worker trigger executed cycle ${outcome.cycle.cycleId}`,
    });
    if (outcome.skippedLocked) {
      res.status(409).json({
        error: 'Another scan cycle is already running; overlapping execution blocked by scan lock.',
        skippedLocked: true,
        cycle: outcome.cycle,
        worker: scanWorker.getStatus(),
      });
      return;
    }
    res.json({
      executed: outcome.executed,
      skippedLocked: false,
      cycle: outcome.cycle,
      worker: scanWorker.getStatus(),
    });
  });

  router.post('/worker/stream/start', sensitiveControlLimiter, requireAdmin, (req: Request, res: Response) => {
    const body = req.body ?? {};
    const stored = loadAutoSignalConfig().config;
    const rawAssets = Array.isArray(body.canonicalAssets) ? body.canonicalAssets : stored.scanning.majorWatchlist;
    const cleanAssets = rawAssets
      .filter((s: unknown): s is string => typeof s === 'string')
      .map((s: string) => s.toUpperCase().trim())
      .filter((s: string) => /^[A-Z0-9]{2,15}$/.test(s))
      .slice(0, 15);

    if (cleanAssets.length === 0) {
      res.status(400).json({ error: 'Provide at least one valid canonical asset symbol (e.g. BTC, ETH, SOL)' });
      return;
    }

    const rawExchanges = Array.isArray(body.exchanges) ? body.exchanges : stored.scanning.selectedExchanges;
    const cleanExchanges = rawExchanges
      .map((e: unknown) => validateExchange(e))
      .filter((e: ExchangeId | null): e is ExchangeId => e !== null);

    const status = marketStreamManager.start({
      exchanges: cleanExchanges.length > 0 ? cleanExchanges : stored.scanning.selectedExchanges,
      canonicalAssets: cleanAssets,
    });
    res.json(status);
  });

  router.post('/worker/stream/stop', sensitiveControlLimiter, requireAdmin, (_req: Request, res: Response) => {
    res.json(marketStreamManager.stop());
  });

  router.post('/market/best-venue', heavyComputeLimiter, requireOperator, async (req: Request, res: Response) => {
    const body = req.body ?? {};
    const rawAsset = typeof body.canonicalAssetId === 'string' ? body.canonicalAssetId.toUpperCase().trim() : '';
    if (!/^[A-Z0-9]{2,15}$/.test(rawAsset)) {
      res.status(400).json({ error: 'Provide a valid canonicalAssetId (e.g. BTC, ETH, SOL, XRP, BNB)' });
      return;
    }
    const direction = body.direction === 'SHORT' ? 'SHORT' : body.direction === 'LONG' ? 'LONG' : null;
    if (!direction) {
      res.status(400).json({ error: 'direction must be LONG or SHORT' });
      return;
    }

    const stored = loadAutoSignalConfig().config;
    const requestedExchanges = Array.isArray(body.exchanges)
      ? body.exchanges
          .map((e: unknown) => validateExchange(e))
          .filter((e: ExchangeId | null): e is ExchangeId => e !== null)
      : stored.scanning.selectedExchanges;

    const testNotionalUsdt =
      body.testNotionalUsdt !== undefined
        ? parseBoundedNumber(body.testNotionalUsdt, stored.executionQuality.testNotionalUsdt, 10, 1_000_000)
        : stored.executionQuality.testNotionalUsdt;

    try {
      const result = await selectBestVenueLive({
        canonicalAssetId: rawAsset,
        direction,
        exchanges: requestedExchanges.length > 0 ? requestedExchanges : [...SUPPORTED_EXCHANGES],
        executionQuality: {
          ...stored.executionQuality,
          testNotionalUsdt,
        },
      });
      res.json(result);
    } catch {
      res.status(502).json({ error: 'Multi-exchange venue ranking failed' });
    }
  });

  // 15. Automated Candidate Discovery Orchestrator — Profile A & Profile B (Phase D)
  router.get('/signals/candidates/latest', (_req: Request, res: Response) => {
    res.json({
      latest: getLatestCandidateDiscovery(),
      history: getCandidateDiscoveryHistory(),
      signal_approved: false,
      execution_enabled: false,
    });
  });

  router.post('/signals/candidates/discover', heavyComputeLimiter, requireOperator, async (req: Request, res: Response) => {
    const body = req.body ?? {};
    const validProfiles = new Set(['MAJOR_COINS', 'SMALL_CAP_FUTURES', 'BOTH', 'MID_CAP', 'MICRO_CAP', 'ALL']);
    const profile =
      body.profile !== undefined
        ? typeof body.profile === 'string' && validProfiles.has(body.profile)
          ? (body.profile as 'MAJOR_COINS' | 'SMALL_CAP_FUTURES' | 'BOTH' | 'MID_CAP' | 'MICRO_CAP' | 'ALL')
          : null
        : undefined;

    if (profile === null) {
      res.status(400).json({ error: 'profile must be MAJOR_COINS, MID_CAP, MICRO_CAP, SMALL_CAP_FUTURES, BOTH, or ALL' });
      return;
    }

    let majorWatchlist: string[] | undefined;
    if (body.majorWatchlist !== undefined) {
      if (!Array.isArray(body.majorWatchlist)) {
        res.status(400).json({ error: 'majorWatchlist must be an array of coin symbols' });
        return;
      }
      const cleanedWatchlist: string[] = (body.majorWatchlist as unknown[])
        .filter((s): s is string => typeof s === 'string')
        .map((s) => s.toUpperCase().trim())
        .filter((s) => /^[A-Z0-9]{2,15}$/.test(s));
      majorWatchlist = Array.from(new Set<string>(cleanedWatchlist)).slice(0, 40);
    }

    const minMarketCapUsd =
      body.minMarketCapUsd !== undefined
        ? parseBoundedNumber(body.minMarketCapUsd, 1_000_000, 0, 10_000_000_000_000)
        : undefined;
    const maxMarketCapUsd =
      body.maxMarketCapUsd !== undefined
        ? parseBoundedNumber(body.maxMarketCapUsd, 50_000_000, 100_000, 10_000_000_000_000)
        : undefined;

    if (minMarketCapUsd !== undefined && maxMarketCapUsd !== undefined && minMarketCapUsd > maxMarketCapUsd) {
      res.status(400).json({ error: 'minMarketCapUsd cannot exceed maxMarketCapUsd' });
      return;
    }

    const minExchangeListings =
      body.minExchangeListings !== undefined
        ? Math.round(parseBoundedNumber(body.minExchangeListings, 4, 1, 4))
        : undefined;
    const maxAssetsPerScan =
      body.maxAssetsPerScan !== undefined
        ? Math.round(parseBoundedNumber(body.maxAssetsPerScan, 18, 1, 60))
        : undefined;

    const selectedExchanges = Array.isArray(body.selectedExchanges)
      ? body.selectedExchanges
          .map((e: unknown) => validateExchange(e))
          .filter((e: ExchangeId | null): e is ExchangeId => e !== null)
      : undefined;

    const minVolume24hQuoteUsd =
      body.minVolume24hQuoteUsd !== undefined
        ? parseBoundedNumber(body.minVolume24hQuoteUsd, 5_000_000, 0, 100_000_000_000)
        : undefined;

    try {
      const result = await runAutomatedCandidateDiscovery({
        profile,
        majorWatchlist,
        minMarketCapUsd,
        maxMarketCapUsd,
        minVolume24hQuoteUsd,
        minExchangeListings,
        maxAssetsPerScan,
        selectedExchanges,
        forceRefresh: Boolean(body.forceRefresh),
      });
      res.json(result);
    } catch {
      res.status(502).json({ error: 'Automated candidate discovery failed' });
    }
  });

  // 16. Automated End-to-End Research Signal Pipeline (Phase E)
  router.get('/signals/pipeline/latest', (_req: Request, res: Response) => {
    res.json({
      latest: getLatestPipelineRun(),
      history: getPipelineRunHistory(),
      signal_approved: false,
      execution_enabled: false,
    });
  });

  router.post('/signals/pipeline/run', heavyComputeLimiter, requireOperator, async (req: Request, res: Response) => {
    const body = req.body ?? {};
    const validProfiles = new Set(['MAJOR_COINS', 'SMALL_CAP_FUTURES', 'BOTH', 'MID_CAP', 'MICRO_CAP', 'ALL']);
    const profile =
      body.profile !== undefined
        ? typeof body.profile === 'string' && validProfiles.has(body.profile)
          ? (body.profile as 'MAJOR_COINS' | 'SMALL_CAP_FUTURES' | 'BOTH' | 'MID_CAP' | 'MICRO_CAP' | 'ALL')
          : null
        : undefined;

    if (profile === null) {
      res.status(400).json({ error: 'profile must be MAJOR_COINS, MID_CAP, MICRO_CAP, SMALL_CAP_FUTURES, BOTH, or ALL' });
      return;
    }

    const timeframe =
      body.timeframe !== undefined ? validatePrimaryTimeframe(body.timeframe) : undefined;
    if (body.timeframe !== undefined && !timeframe) {
      res.status(400).json({ error: 'timeframe must be one of 5m, 15m, 1h, 4h, or 1d' });
      return;
    }

    const maxEvaluations =
      body.maxEvaluations !== undefined
        ? Math.round(parseBoundedNumber(body.maxEvaluations, 18, 1, 45))
        : undefined;

    const regimePolicy =
      body.regimePolicy !== undefined ? validateRegimePolicy(body.regimePolicy) : undefined;
    if (body.regimePolicy !== undefined && !regimePolicy) {
      res.status(400).json({ error: 'regimePolicy must be STRICT, BALANCED, or ADAPTIVE' });
      return;
    }

    try {
      const result = await runAutomatedSignalPipeline({
        profile,
        timeframe: timeframe ?? undefined,
        regimePolicy: regimePolicy ?? undefined,
        maxEvaluations,
        forceRefresh: Boolean(body.forceRefresh),
      });
      res.json(result);
    } catch {
      res.status(502).json({ error: 'Automated signal pipeline execution failed' });
    }
  });

  // 17. Phase F Deterministic Multi-Target Entry / SL / T1-T2-T3 Risk Plan Evaluation
  router.post('/signals/risk-plan/evaluate', heavyComputeLimiter, requireOperator, async (req: Request, res: Response) => {
    const body = req.body ?? {};
    const stored = loadAutoSignalConfig();
    const exchange = validateExchange(body.exchange);
    const symbol = validateSymbol(body.exchangeSymbol ?? body.symbol);
    const timeframe = validatePrimaryTimeframe(body.timeframe ?? stored.config.scanning.primaryTimeframe);

    if (!exchange || !symbol || !timeframe) {
      res.status(400).json({
        error: 'Provide valid exchange (binance|bybit|bitget|okx), exchangeSymbol, and primary timeframe (5m|15m|1h|4h|1d).',
      });
      return;
    }

    const riskOverrides: Partial<typeof stored.config.risk> = { ...stored.config.risk };
    if (body.minRiskReward !== undefined) {
      const v = Number(body.minRiskReward);
      if (!Number.isFinite(v) || v < 1 || v > 5) {
        res.status(400).json({ error: 'minRiskReward must be between 1 and 5' });
        return;
      }
      riskOverrides.minRiskReward = v;
    }
    if (body.maxEntryDeviationPct !== undefined) {
      const v = Number(body.maxEntryDeviationPct);
      if (!Number.isFinite(v) || v < 0.05 || v > 5) {
        res.status(400).json({ error: 'maxEntryDeviationPct must be between 0.05 and 5' });
        return;
      }
      riskOverrides.maxEntryDeviationPct = v;
    }
    if (body.maxStopDistancePct !== undefined) {
      const v = Number(body.maxStopDistancePct);
      if (!Number.isFinite(v) || v < 0.2 || v > 20) {
        res.status(400).json({ error: 'maxStopDistancePct must be between 0.2 and 20' });
        return;
      }
      riskOverrides.maxStopDistancePct = v;
    }
    if (body.signalExpiryMinutes !== undefined) {
      const v = Number(body.signalExpiryMinutes);
      if (!Number.isFinite(v) || !Number.isInteger(v) || v < 15 || v > 10080) {
        res.status(400).json({ error: 'signalExpiryMinutes must be an integer between 15 and 10080' });
        return;
      }
      riskOverrides.signalExpiryMinutes = v;
    }

    try {
      const report = await runFullInstrumentAnalysis({
        exchange,
        exchangeSymbol: symbol,
        timeframe,
        regimePolicy: stored.config.strategy.regimePolicy,
        riskRewardReference: riskOverrides.minRiskReward ?? stored.config.risk.minRiskReward,
        liquidityConfig: {
          testNotionalUsdt: stored.config.executionQuality.testNotionalUsdt,
          maxSpreadBps: stored.config.executionQuality.maxSpreadBps,
          maxSlippageBps: stored.config.executionQuality.maxSlippageBps,
          minVisibleDepthUsdt: stored.config.executionQuality.minVisibleDepthUsdt,
          maxOrderBookAgeSec: stored.config.executionQuality.maxOrderBookAgeSec,
        },
        fundingConfig: {
          maxAdverseFundingBps: stored.config.executionQuality.maxAdverseFundingBps,
        },
      });

      const closedCandles = report.marketData.candles.filter((c) => c.isClosed);
      const marketRegime =
        report.marketRegime ??
        evaluateMarketRegime({
          closedCandles,
          technical: report.technical,
          structure: report.structure,
          timeframe,
          enforceFreshness: false,
        });
      const direction =
        report.setup.direction !== 'NONE'
          ? report.setup.direction
          : report.technical && report.structure
            ? report.technical.trend.directionalBias === 'BULLISH' &&
              report.structure.structureBias === 'BULLISH'
              ? 'LONG'
              : report.technical.trend.directionalBias === 'BEARISH' &&
                  report.structure.structureBias === 'BEARISH'
                ? 'SHORT'
                : 'NONE'
            : 'NONE';

      const riskPlan = buildMultiTargetRiskPlan({
        direction,
        technical: report.dataQuality.passed ? report.technical : null,
        structure: report.dataQuality.passed ? report.structure : null,
        liquidityIntelligence: report.liquidityIntelligence ?? null,
        closedCandles,
        currentMarketPrice: report.liquidity.midPrice,
        riskConfig: riskOverrides,
        activeSignals: listPublishedSignals({ activeOnly: true, limit: 50 }).signals,
        candidateAssetId: report.canonicalAssetId ?? undefined,
        feeBpsPerSide: DEFAULT_TAKER_FEE_BPS_PER_SIDE,
        spreadBps: report.liquidity.spreadBps,
        slippageBps: derivePerSideSlippageFromMidQuote(
          report.liquidity.spreadBps,
          report.liquidity.estimatedSlippageBps
        ),
        contract: report.marketData.contract ?? null,
      });

      const entryPrecision =
        report.entryPrecision ??
        evaluateEntryPrecision({
          candidateDirection: direction,
          closedCandles,
          technical: report.dataQuality.passed ? report.technical : null,
          structure: report.dataQuality.passed ? report.structure : null,
          mtf: report.mtf,
          marketRegime,
          liquidityIntelligence: report.liquidityIntelligence ?? null,
          currentMarketPrice: report.liquidity.midPrice,
          timeframe,
          config: stored.config,
        });

      res.json({
        exchange,
        exchangeSymbol: symbol,
        canonicalAssetId: report.canonicalAssetId,
        timeframe,
        configVersion: stored.configVersion,
        configHash: stored.configHash,
        dataQualityPassed: report.dataQuality.passed,
        marketRegime,
        liquidityIntelligence: report.liquidityIntelligence ?? null,
        entryPrecision,
        riskPlan,
        analyzedAt: report.analyzedAt,
        signal_approved: false,
        execution_enabled: false,
      });
    } catch {
      res.status(502).json({ error: 'Multi-target risk plan evaluation failed' });
    }
  });

  // 18. Phase G Signal Publication Store, Cooldowns, Expiry & Audit Trail
  const VALID_SIGNAL_STATES = new Set([
    'PUBLISHED',
    'PENDING_ENTRY',
    'ACTIVE_MONITORING',
    'TARGET_1_OBSERVED',
    'TARGET_2_OBSERVED',
    'TARGET_3_OBSERVED',
    'STOP_LOSS_OBSERVED',
    'INVALIDATED',
    'EXPIRED',
    'AMBIGUOUS',
    'CLOSED',
  ]);
  const VALID_AUDIT_OUTCOMES = new Set([
    'PUBLISHED',
    'SUPPRESSED_DUPLICATE_ACTIVE',
    'SUPPRESSED_COOLDOWN',
    'SUPPRESSED_OPPOSITE_CONFLICT',
    'REJECTED_NOT_QUALIFIED',
    'NO_VALID_SIGNAL',
  ]);
  const SIGNAL_ID_RE = /^SIG-[A-Z0-9-]{6,40}$/;

  router.get('/signals/published', (req: Request, res: Response) => {
    const activeOnly = req.query.activeOnly === 'true' || req.query.activeOnly === '1';
    const rawDir = typeof req.query.direction === 'string' ? req.query.direction.toUpperCase() : undefined;
    if (rawDir && rawDir !== 'LONG' && rawDir !== 'SHORT') {
      res.status(400).json({ error: 'direction must be LONG or SHORT' });
      return;
    }

    const rawState = typeof req.query.state === 'string' ? req.query.state.toUpperCase() : undefined;
    if (rawState && !VALID_SIGNAL_STATES.has(rawState)) {
      res.status(400).json({ error: 'Invalid signal lifecycle state filter' });
      return;
    }

    const rawAsset = typeof req.query.asset === 'string' ? req.query.asset.toUpperCase().trim() : undefined;
    if (rawAsset && !/^[A-Z0-9]{2,15}$/.test(rawAsset)) {
      res.status(400).json({ error: 'Invalid asset symbol filter' });
      return;
    }

    const limit = Math.round(parseBoundedNumber(req.query.limit, 50, 1, 200));

    res.json(
      listPublishedSignals({
        activeOnly,
        direction: rawDir as 'LONG' | 'SHORT' | undefined,
        asset: rawAsset,
        state: rawState as
          | 'PUBLISHED'
          | 'PENDING_ENTRY'
          | 'ACTIVE_MONITORING'
          | 'TARGET_1_OBSERVED'
          | 'TARGET_2_OBSERVED'
          | 'TARGET_3_OBSERVED'
          | 'STOP_LOSS_OBSERVED'
          | 'INVALIDATED'
          | 'EXPIRED'
          | 'AMBIGUOUS'
          | 'CLOSED'
          | undefined,
        limit,
      })
    );
  });

  router.get('/signals/published/:signalId', (req: Request, res: Response) => {
    const signalId = String(req.params.signalId || '').trim().toUpperCase();
    if (!SIGNAL_ID_RE.test(signalId)) {
      res.status(400).json({ error: 'Invalid signalId format' });
      return;
    }
    const signal = getPublishedSignalById(signalId);
    if (!signal) {
      res.status(404).json({ error: `Published signal ${signalId} not found` });
      return;
    }
    res.json({
      signal,
      signal_approved: false,
      execution_enabled: false,
    });
  });

  router.get('/signals/published/:signalId/chart.png', async (req: Request, res: Response) => {
    const signalId = String(req.params.signalId || '').trim().toUpperCase();
    if (!SIGNAL_ID_RE.test(signalId)) {
      res.status(400).json({ error: 'Invalid signalId format' });
      return;
    }
    const signal = getPublishedSignalById(signalId);
    if (!signal) {
      res.status(404).json({ error: `Published signal ${signalId} not found` });
      return;
    }
    try {
      const png = await generateSignalChartPhoto(signal);
      if (!png) {
        res.status(503).json({ error: 'Unable to fetch closed candles to render signal chart' });
        return;
      }
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'no-store');
      res.send(png);
    } catch {
      res.status(502).json({ error: 'Signal chart rendering failed' });
    }
  });

  router.get('/signals/published/:signalId/replay', async (req: Request, res: Response) => {
    const signalId = String(req.params.signalId || '').trim().toUpperCase();
    if (!SIGNAL_ID_RE.test(signalId)) {
      res.status(400).json({ error: 'Invalid signalId format' });
      return;
    }
    try {
      const replay = await fetchSignalReplayReport(signalId);
      if (!replay) {
        res.status(404).json({ error: `Published signal ${signalId} not found` });
        return;
      }
      res.json(replay);
    } catch {
      res.status(502).json({ error: 'Signal replay fetch failed' });
    }
  });

  const VALID_TELEGRAM_VISUAL_EVENTS = new Set<TelegramVisualEventKind>([
    'NEW_LONG_SIGNAL',
    'NEW_SHORT_SIGNAL',
    'ENTRY_TRIGGER_OBSERVED',
    'TARGET_1_OBSERVED',
    'TARGET_2_OBSERVED',
    'TARGET_3_OBSERVED',
    'STOP_LOSS_OBSERVED',
    'SIGNAL_INVALIDATED',
    'SIGNAL_EXPIRED',
    'AMBIGUOUS_OUTCOME',
    'DAILY_PERFORMANCE_DIGEST',
    'WEEKLY_PERFORMANCE_DIGEST',
  ]);

  router.get('/signals/notifications/test-chart.png', async (req: Request, res: Response) => {
    const rawDir = typeof req.query.direction === 'string' ? req.query.direction.toUpperCase() : 'LONG';
    const rawVisual =
      typeof req.query.visualEvent === 'string' && req.query.visualEvent.trim() !== ''
        ? (req.query.visualEvent.trim().toUpperCase() as TelegramVisualEventKind)
        : undefined;
    if (rawVisual && !VALID_TELEGRAM_VISUAL_EVENTS.has(rawVisual)) {
      res.status(400).json({ error: 'Invalid visualEvent preview filter' });
      return;
    }
    const direction: 'LONG' | 'SHORT' =
      rawDir === 'SHORT' || rawVisual === 'NEW_SHORT_SIGNAL' ? 'SHORT' : 'LONG';
    try {
      const { photoPng } = await buildLiveTestSignalAndChart(direction, Date.now(), {
        visualEvent: rawVisual,
      });
      if (!photoPng) {
        res.status(503).json({ error: 'Unable to fetch live candles to render preview chart' });
        return;
      }
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'no-store');
      res.send(photoPng);
    } catch {
      res.status(502).json({ error: 'Preview chart rendering failed' });
    }
  });

  router.get('/signals/audit', (req: Request, res: Response) => {
    const rawOutcome = typeof req.query.outcome === 'string' ? req.query.outcome.toUpperCase() : undefined;
    if (rawOutcome && !VALID_AUDIT_OUTCOMES.has(rawOutcome)) {
      res.status(400).json({ error: 'Invalid publication audit outcome filter' });
      return;
    }
    const limit = Math.round(parseBoundedNumber(req.query.limit, 60, 1, 200));

    res.json(
      getSignalPublicationAudit({
        outcome: rawOutcome as
          | 'PUBLISHED'
          | 'SUPPRESSED_DUPLICATE_ACTIVE'
          | 'SUPPRESSED_COOLDOWN'
          | 'SUPPRESSED_OPPOSITE_CONFLICT'
          | 'REJECTED_NOT_QUALIFIED'
          | 'NO_VALID_SIGNAL'
          | undefined,
        limit,
      })
    );
  });

  router.post('/signals/expire-check', requireOperator, async (_req: Request, res: Response) => {
    const result = await withSignalPublicationLock(() => expireStaleSignals());
    res.json({
      ...result,
      checkedAt: new Date().toISOString(),
      signal_approved: false,
      execution_enabled: false,
    });
  });

  // 19. Phase H 11-State Signal Lifecycle Monitoring & Manual Archival Close
  router.get('/signals/lifecycle/latest', (_req: Request, res: Response) => {
    res.json({
      latest: getLatestLifecycleMonitorRun(),
      history: getLifecycleMonitorHistory(),
      summary: getSignalStoreSummary(),
      signal_approved: false,
      execution_enabled: false,
    });
  });

  router.post('/signals/lifecycle/run', heavyComputeLimiter, requireOperator, async (req: Request, res: Response) => {
    const body = req.body ?? {};
    let signalId: string | undefined;
    if (body.signalId !== undefined && body.signalId !== null && body.signalId !== '') {
      const candidate = String(body.signalId).trim().toUpperCase();
      if (!SIGNAL_ID_RE.test(candidate)) {
        res.status(400).json({ error: 'Invalid signalId format' });
        return;
      }
      signalId = candidate;
    }

    try {
      const run = await runSignalLifecycleMonitorCycle({ signalId });
      res.json(run);
    } catch {
      res.status(502).json({ error: 'Signal lifecycle monitoring cycle failed' });
    }
  });

  router.post('/signals/published/:signalId/close', sensitiveControlLimiter, requireOperator, async (req: Request, res: Response) => {
    const signalId = String(req.params.signalId || '').trim().toUpperCase();
    if (!SIGNAL_ID_RE.test(signalId)) {
      res.status(400).json({ error: 'Invalid signalId format' });
      return;
    }
    const rawReason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
    if (rawReason.length < 3 || rawReason.length > 240) {
      res.status(400).json({ error: 'reason must be between 3 and 240 characters' });
      return;
    }

    const result = await withSignalPublicationLock(() => closePublishedSignalManually(signalId, rawReason));
    if (!result.ok) {
      const status = result.error?.includes('not found') ? 404 : 400;
      res.status(status).json({ error: result.error });
      return;
    }

    res.json({
      signal: result.signal,
      summary: getSignalStoreSummary(),
      signal_approved: false,
      execution_enabled: false,
    });
  });

  // 20. Phase I 9-Event Automated Signal Telegram Notifications & Delivery Audit
  const VALID_SIGNAL_ALERT_EVENTS = new Set<string>(ALL_SIGNAL_ALERT_EVENTS);
  const VALID_NOTIFICATION_STATUSES = new Set<string>([
    'DELIVERED',
    'LOGGED_TELEGRAM_OFF',
    'SUPPRESSED_DUPLICATE',
    'SKIPPED_EVENT_DISABLED',
    'DISABLED_NO_CREDENTIALS',
    'FAILED',
  ]);
  const NOTIFICATION_ID_RE = /^NTF-[A-Z0-9-]{6,40}$/;

  router.get('/signals/notifications', (req: Request, res: Response) => {
    const rawEvent =
      typeof req.query.eventType === 'string' && req.query.eventType.trim() !== ''
        ? req.query.eventType.trim().toUpperCase()
        : undefined;
    if (rawEvent && !VALID_SIGNAL_ALERT_EVENTS.has(rawEvent)) {
      res.status(400).json({ error: 'Invalid signal notification eventType filter' });
      return;
    }

    const rawStatus =
      typeof req.query.status === 'string' && req.query.status.trim() !== ''
        ? req.query.status.trim().toUpperCase()
        : undefined;
    if (rawStatus && !VALID_NOTIFICATION_STATUSES.has(rawStatus)) {
      res.status(400).json({ error: 'Invalid signal notification delivery status filter' });
      return;
    }

    const rawSigId =
      typeof req.query.signalId === 'string' && req.query.signalId.trim() !== ''
        ? req.query.signalId.trim().toUpperCase()
        : undefined;
    if (rawSigId && !SIGNAL_ID_RE.test(rawSigId)) {
      res.status(400).json({ error: 'Invalid signalId filter format' });
      return;
    }

    const limit = Math.round(parseBoundedNumber(req.query.limit, 60, 1, 200));

    res.json(
      listSignalNotifications({
        eventType: rawEvent as SignalAlertEventType | undefined,
        status: rawStatus as SignalNotificationDeliveryStatus | undefined,
        signalId: rawSigId,
        limit,
      })
    );
  });

  router.post('/signals/notifications/test', sensitiveControlLimiter, requireOperator, async (req: Request, res: Response) => {
    const body = req.body ?? {};
    const rawEvent = typeof body.eventType === 'string' ? body.eventType.trim().toUpperCase() : '';
    if (!VALID_SIGNAL_ALERT_EVENTS.has(rawEvent)) {
      res.status(400).json({
        error: `eventType must be one of: ${ALL_SIGNAL_ALERT_EVENTS.join(', ')}`,
      });
      return;
    }

    const rawVisual =
      typeof body.visualEvent === 'string' && body.visualEvent.trim() !== ''
        ? (body.visualEvent.trim().toUpperCase() as TelegramVisualEventKind)
        : undefined;
    if (rawVisual && !VALID_TELEGRAM_VISUAL_EVENTS.has(rawVisual)) {
      res.status(400).json({ error: 'Invalid visualEvent override' });
      return;
    }

    const record = await sendTestSignalNotification({
      eventType: rawEvent as SignalAlertEventType,
      visualEvent: rawVisual,
      deliverTelegram: Boolean(body.deliverTelegram),
    });

    res.json({
      record,
      telegramConfigured: isTelegramConfigured(),
      signal_approved: false,
      execution_enabled: false,
    });
  });

  router.post('/signals/notifications/:notificationId/retry', sensitiveControlLimiter, requireOperator, async (req: Request, res: Response) => {
    const notificationId = String(req.params.notificationId || '').trim().toUpperCase();
    if (!NOTIFICATION_ID_RE.test(notificationId)) {
      res.status(400).json({ error: 'Invalid notificationId format' });
      return;
    }

    try {
      const updated = await retrySignalNotification(notificationId);
      if (!updated) {
        res.status(404).json({ error: `Signal notification ${notificationId} not found` });
        return;
      }
      res.json({
        record: updated,
        telegramConfigured: isTelegramConfigured(),
        signal_approved: false,
        execution_enabled: false,
      });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Unable to retry signal notification',
      });
    }
  });

  // Separated Early Setup Watchlist Alerts (Non-Signal Developing Setups Only)
  router.get('/signals/early-setups', (req: Request, res: Response) => {
    const rawAsset =
      typeof req.query.asset === 'string' && req.query.asset.trim() !== ''
        ? req.query.asset.trim().toUpperCase()
        : undefined;
    if (rawAsset && !/^[A-Z0-9]{2,15}$/.test(rawAsset)) {
      res.status(400).json({ error: 'Invalid asset symbol filter' });
      return;
    }
    const limit = Math.round(parseBoundedNumber(req.query.limit, 40, 1, 120));
    res.json(
      listEarlySetupAlerts({
        asset: rawAsset,
        limit,
      })
    );
  });

  // 21. Phase J Segregated Automated Research Signal Performance Tracking
  const VALID_PERFORMANCE_PROFILES = new Set<string>([
    'MAJOR_COINS',
    'MID_CAP',
    'MICRO_CAP',
    'SMALL_CAP_FUTURES',
  ]);

  router.get('/signals/performance', (req: Request, res: Response) => {
    const rawProfile =
      typeof req.query.profile === 'string' && req.query.profile.trim() !== ''
        ? req.query.profile.trim().toUpperCase()
        : undefined;
    if (rawProfile && !VALID_PERFORMANCE_PROFILES.has(rawProfile)) {
      res.status(400).json({ error: 'profile must be MAJOR_COINS, MID_CAP, MICRO_CAP, or SMALL_CAP_FUTURES' });
      return;
    }

    const rawDir =
      typeof req.query.direction === 'string' && req.query.direction.trim() !== ''
        ? req.query.direction.trim().toUpperCase()
        : undefined;
    if (rawDir && rawDir !== 'LONG' && rawDir !== 'SHORT') {
      res.status(400).json({ error: 'direction must be LONG or SHORT' });
      return;
    }

    const rawTf =
      typeof req.query.timeframe === 'string' && req.query.timeframe.trim() !== ''
        ? req.query.timeframe.trim()
        : undefined;
    const timeframe = rawTf ? validatePrimaryTimeframe(rawTf) : undefined;
    if (rawTf && !timeframe) {
      res.status(400).json({ error: 'timeframe must be 5m, 15m, 1h, 4h, or 1d' });
      return;
    }

    const rawEx =
      typeof req.query.exchange === 'string' && req.query.exchange.trim() !== ''
        ? req.query.exchange.trim().toLowerCase()
        : undefined;
    const exchange = rawEx ? validateExchange(rawEx) : undefined;
    if (rawEx && !exchange) {
      res.status(400).json({ error: 'exchange must be binance, bybit, bitget, or okx' });
      return;
    }

    res.json(
      computeStoredSignalPerformance({
        profile: rawProfile as CandidateProfileTag | undefined,
        direction: rawDir as 'LONG' | 'SHORT' | undefined,
        timeframe: timeframe ?? undefined,
        exchange: exchange ?? undefined,
      })
    );
  });

  // 21b. Phase 3 Historical Signal Quality Audit & Evidence-Based Loss Prevention
  const VALID_AUDIT_OUTCOME_BUCKETS = new Set<string>([
    'ALL',
    'WINNING_TARGETS',
    'STOP_LOSS',
    'INVALIDATED',
    'EXPIRED',
    'AMBIGUOUS',
    'ACTIVE_OR_OTHER',
  ]);
  const VALID_LOSS_CAUSE_SET = new Set<string>(ALL_SIGNAL_LOSS_CAUSES);

  router.get('/signals/quality-audit', (req: Request, res: Response) => {
    const rawBucket =
      typeof req.query.outcomeBucket === 'string' && req.query.outcomeBucket.trim() !== ''
        ? req.query.outcomeBucket.trim().toUpperCase()
        : 'ALL';
    if (!VALID_AUDIT_OUTCOME_BUCKETS.has(rawBucket)) {
      res.status(400).json({
        error:
          'outcomeBucket must be ALL, WINNING_TARGETS, STOP_LOSS, INVALIDATED, EXPIRED, AMBIGUOUS, or ACTIVE_OR_OTHER',
      });
      return;
    }

    const rawLossCause =
      typeof req.query.lossCause === 'string' && req.query.lossCause.trim() !== ''
        ? req.query.lossCause.trim().toUpperCase()
        : undefined;
    if (rawLossCause && !VALID_LOSS_CAUSE_SET.has(rawLossCause)) {
      res.status(400).json({
        error: `lossCause must be one of: ${ALL_SIGNAL_LOSS_CAUSES.join(', ')}`,
      });
      return;
    }

    const rawProfile =
      typeof req.query.profile === 'string' && req.query.profile.trim() !== ''
        ? req.query.profile.trim().toUpperCase()
        : undefined;
    if (rawProfile && !VALID_PERFORMANCE_PROFILES.has(rawProfile)) {
      res.status(400).json({ error: 'profile must be MAJOR_COINS, MID_CAP, MICRO_CAP, or SMALL_CAP_FUTURES' });
      return;
    }

    const rawDir =
      typeof req.query.direction === 'string' && req.query.direction.trim() !== ''
        ? req.query.direction.trim().toUpperCase()
        : undefined;
    if (rawDir && rawDir !== 'LONG' && rawDir !== 'SHORT') {
      res.status(400).json({ error: 'direction must be LONG or SHORT' });
      return;
    }

    const rawTf =
      typeof req.query.timeframe === 'string' && req.query.timeframe.trim() !== ''
        ? req.query.timeframe.trim()
        : undefined;
    const timeframe = rawTf ? validatePrimaryTimeframe(rawTf) : undefined;
    if (rawTf && !timeframe) {
      res.status(400).json({ error: 'timeframe must be 5m, 15m, 1h, 4h, or 1d' });
      return;
    }

    const rawEx =
      typeof req.query.exchange === 'string' && req.query.exchange.trim() !== ''
        ? req.query.exchange.trim().toLowerCase()
        : undefined;
    const exchange = rawEx ? validateExchange(rawEx) : undefined;
    if (rawEx && !exchange) {
      res.status(400).json({ error: 'exchange must be binance, bybit, bitget, or okx' });
      return;
    }

    const rawSearch =
      typeof req.query.search === 'string' && req.query.search.trim() !== ''
        ? req.query.search.trim().slice(0, 64)
        : undefined;

    const limit =
      req.query.limit !== undefined && String(req.query.limit).trim() !== ''
        ? Math.round(parseBoundedNumber(req.query.limit, 250, 1, 1000))
        : undefined;

    res.json(
      getStoredSignalQualityAudit({
        outcomeBucket: rawBucket as SignalAuditOutcomeBucket,
        lossCause: rawLossCause as SignalLossCauseLabel | undefined,
        profile: rawProfile as CandidateProfileTag | undefined,
        direction: rawDir as 'LONG' | 'SHORT' | undefined,
        timeframe: timeframe ?? undefined,
        exchange: exchange ?? undefined,
        search: rawSearch,
        limit,
      })
    );
  });

  // 22. Dedicated Telegram Signal Performance Scorecard (Hit Rate, Avg Achieved R:R, Total PnL across closed targets)
  const VALID_SCORECARD_SCOPES = new Set<string>(['ALL_AUTOMATED', 'TELEGRAM_DELIVERED']);

  router.get('/signals/scorecard', (req: Request, res: Response) => {
    const rawScope =
      typeof req.query.scope === 'string' && req.query.scope.trim() !== ''
        ? req.query.scope.trim().toUpperCase()
        : 'ALL_AUTOMATED';
    if (!VALID_SCORECARD_SCOPES.has(rawScope)) {
      res.status(400).json({ error: 'scope must be ALL_AUTOMATED or TELEGRAM_DELIVERED' });
      return;
    }

    let riskPerSignalUsdt = 100;
    if (req.query.riskPerSignalUsdt !== undefined && String(req.query.riskPerSignalUsdt).trim() !== '') {
      const parsedRisk = Number(req.query.riskPerSignalUsdt);
      if (!Number.isFinite(parsedRisk) || parsedRisk < 10 || parsedRisk > 100_000) {
        res.status(400).json({ error: 'riskPerSignalUsdt must be a number between 10 and 100000' });
        return;
      }
      riskPerSignalUsdt = parsedRisk;
    }

    const rawProfile =
      typeof req.query.profile === 'string' && req.query.profile.trim() !== ''
        ? req.query.profile.trim().toUpperCase()
        : undefined;
    if (rawProfile && !VALID_PERFORMANCE_PROFILES.has(rawProfile)) {
      res.status(400).json({ error: 'profile must be MAJOR_COINS, MID_CAP, MICRO_CAP, or SMALL_CAP_FUTURES' });
      return;
    }

    const rawDir =
      typeof req.query.direction === 'string' && req.query.direction.trim() !== ''
        ? req.query.direction.trim().toUpperCase()
        : undefined;
    if (rawDir && rawDir !== 'LONG' && rawDir !== 'SHORT') {
      res.status(400).json({ error: 'direction must be LONG or SHORT' });
      return;
    }

    const rawTf =
      typeof req.query.timeframe === 'string' && req.query.timeframe.trim() !== ''
        ? req.query.timeframe.trim()
        : undefined;
    const timeframe = rawTf ? validatePrimaryTimeframe(rawTf) : undefined;
    if (rawTf && !timeframe) {
      res.status(400).json({ error: 'timeframe must be 5m, 15m, 1h, 4h, or 1d' });
      return;
    }

    const rawEx =
      typeof req.query.exchange === 'string' && req.query.exchange.trim() !== ''
        ? req.query.exchange.trim().toLowerCase()
        : undefined;
    const exchange = rawEx ? validateExchange(rawEx) : undefined;
    if (rawEx && !exchange) {
      res.status(400).json({ error: 'exchange must be binance, bybit, bitget, or okx' });
      return;
    }

    res.json(
      computeStoredTelegramSignalScorecard({
        scope: rawScope as TelegramScorecardScope,
        riskPerSignalUsdt,
        profile: rawProfile as CandidateProfileTag | undefined,
        direction: rawDir as 'LONG' | 'SHORT' | undefined,
        timeframe: timeframe ?? undefined,
        exchange: exchange ?? undefined,
      })
    );
  });

  // 22b. Automated Daily / Weekly Telegram Performance Digest
  router.get('/signals/digest/preview', (req: Request, res: Response) => {
    const rawPeriod =
      typeof req.query.period === 'string' ? req.query.period.trim().toUpperCase() : 'DAILY';
    if (rawPeriod !== 'DAILY' && rawPeriod !== 'WEEKLY') {
      res.status(400).json({ error: 'period must be DAILY or WEEKLY' });
      return;
    }

    let scope: TelegramScorecardScope | undefined;
    if (typeof req.query.scope === 'string' && req.query.scope.trim() !== '') {
      const s = req.query.scope.trim().toUpperCase();
      if (s !== 'ALL_AUTOMATED' && s !== 'TELEGRAM_DELIVERED') {
        res.status(400).json({ error: 'scope must be ALL_AUTOMATED or TELEGRAM_DELIVERED' });
        return;
      }
      scope = s;
    }

    let riskPerSignalUsdt: number | undefined;
    if (req.query.riskPerSignalUsdt !== undefined) {
      const parsedRisk = Number(req.query.riskPerSignalUsdt);
      if (!Number.isFinite(parsedRisk) || parsedRisk < 10 || parsedRisk > 100_000) {
        res.status(400).json({ error: 'riskPerSignalUsdt must be between 10 and 100000' });
        return;
      }
      riskPerSignalUsdt = parsedRisk;
    }

    res.json(
      computeStoredPerformanceDigestReport({
        period: rawPeriod as DigestPeriod,
        scope,
        riskPerSignalUsdt,
      })
    );
  });

  router.get('/signals/digest/card.png', (req: Request, res: Response) => {
    const rawPeriod =
      typeof req.query.period === 'string' ? req.query.period.trim().toUpperCase() : 'DAILY';
    if (rawPeriod !== 'DAILY' && rawPeriod !== 'WEEKLY') {
      res.status(400).json({ error: 'period must be DAILY or WEEKLY' });
      return;
    }

    let scope: TelegramScorecardScope | undefined;
    if (typeof req.query.scope === 'string' && req.query.scope.trim() !== '') {
      const s = req.query.scope.trim().toUpperCase();
      if (s !== 'ALL_AUTOMATED' && s !== 'TELEGRAM_DELIVERED') {
        res.status(400).json({ error: 'scope must be ALL_AUTOMATED or TELEGRAM_DELIVERED' });
        return;
      }
      scope = s;
    }

    let riskPerSignalUsdt: number | undefined;
    if (req.query.riskPerSignalUsdt !== undefined) {
      const parsedRisk = Number(req.query.riskPerSignalUsdt);
      if (!Number.isFinite(parsedRisk) || parsedRisk < 10 || parsedRisk > 100_000) {
        res.status(400).json({ error: 'riskPerSignalUsdt must be between 10 and 100000' });
        return;
      }
      riskPerSignalUsdt = parsedRisk;
    }

    const isTest = String(req.query.isTest ?? 'false') === 'true';
    const report = computeStoredPerformanceDigestReport({
      period: rawPeriod as DigestPeriod,
      scope,
      riskPerSignalUsdt,
      isTest,
    });
    const rendered = renderPerformanceDigestCardPng(report, { isTest });
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'no-store');
    res.send(rendered.pngBuffer);
  });

  router.post('/signals/digest/send', sensitiveControlLimiter, requireAdmin, async (req: Request, res: Response) => {
    const body = req.body ?? {};
    const rawPeriod =
      typeof body.period === 'string' ? body.period.trim().toUpperCase() : 'DAILY';
    if (rawPeriod !== 'DAILY' && rawPeriod !== 'WEEKLY') {
      res.status(400).json({ error: 'period must be DAILY or WEEKLY' });
      return;
    }

    let scope: TelegramScorecardScope | undefined;
    if (body.scope !== undefined) {
      const s = String(body.scope).trim().toUpperCase();
      if (s !== 'ALL_AUTOMATED' && s !== 'TELEGRAM_DELIVERED') {
        res.status(400).json({ error: 'scope must be ALL_AUTOMATED or TELEGRAM_DELIVERED' });
        return;
      }
      scope = s;
    }

    let riskPerSignalUsdt: number | undefined;
    if (body.riskPerSignalUsdt !== undefined) {
      const parsedRisk = Number(body.riskPerSignalUsdt);
      if (!Number.isFinite(parsedRisk) || parsedRisk < 10 || parsedRisk > 100_000) {
        res.status(400).json({ error: 'riskPerSignalUsdt must be between 10 and 100000' });
        return;
      }
      riskPerSignalUsdt = parsedRisk;
    }

    const deliverTelegram =
      typeof body.deliverTelegram === 'boolean' ? body.deliverTelegram : undefined;
    const isTest = typeof body.isTest === 'boolean' ? body.isTest : false;

    const result = await dispatchPerformanceDigest({
      period: rawPeriod as DigestPeriod,
      scope,
      riskPerSignalUsdt,
      deliverTelegram,
      isTest,
      scheduled: false,
    });
    recordSecurityAuditEvent({
      eventType: 'TELEGRAM_ACTION',
      severity: 'INFO',
      actorUid: req.authUser?.uid ?? null,
      actorEmail: req.authUser?.email ?? null,
      actorRole: req.authUser?.role ?? null,
      ip: req.ip,
      method: req.method,
      path: req.originalUrl,
      outcome: 'ALLOWED',
      detail: `Dispatched ${rawPeriod} performance digest (deliverTelegram=${Boolean(deliverTelegram)}, isTest=${isTest})`,
    });
    res.json(result);
  });

  // 23. Cloud Database Snapshot & Non-Destructive Merge Restore
  function buildCloudSnapshot() {
    return {
      signals: getAllSignalsForCloudSnapshot(250),
      notifications: getAllSignalNotificationsForCloudSnapshot(200),
      paperTrades: listPaperTrades().slice(0, 200),
      autoSignalConfig: loadAutoSignalConfig(),
      hasCustomAutoSignalConfig: hasCustomSavedAutoSignalConfig(),
      serverSnapshotAt: new Date().toISOString(),
      signal_approved: false as const,
      execution_enabled: false as const,
    };
  }

  router.get('/cloud/snapshot', requireAuth, (_req: Request, res: Response) => {
    res.json(buildCloudSnapshot());
  });

  router.post('/cloud/restore', sensitiveControlLimiter, requireOperator, async (req: Request, res: Response) => {
    const rawBody = req.body;
    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      res.status(400).json({ error: 'Invalid cloud restore payload' });
      return;
    }

    const body = stripUnsafeObjectKeys(rawBody as Record<string, unknown>);

    const rawSignals = Array.isArray(body.signals)
      ? body.signals.slice(0, 250).map((s) =>
          s && typeof s === 'object'
            ? { ...(s as Record<string, unknown>), signal_approved: false, execution_enabled: false }
            : s
        )
      : [];
    const rawNotifications = Array.isArray(body.notifications)
      ? body.notifications.slice(0, 200).map((n) =>
          n && typeof n === 'object'
            ? { ...(n as Record<string, unknown>), signal_approved: false, execution_enabled: false }
            : n
        )
      : [];
    const rawTrades = Array.isArray(body.paperTrades)
      ? body.paperTrades.slice(0, 250).map((t) =>
          t && typeof t === 'object'
            ? { ...(t as Record<string, unknown>), execution_enabled: false }
            : t
        )
      : [];

    const signalsResult = await withSignalPublicationLock(() => restoreSignalsFromCloudSnapshot(rawSignals));
    const notificationsResult = await withSignalNotificationsLock(() =>
      restoreSignalNotificationsFromCloudSnapshot(rawNotifications)
    );
    const tradesResult = restorePaperTradesFromCloudSnapshot(rawTrades);
    const configResult = body.autoSignalConfig
      ? restoreAutoSignalConfigFromCloud(body.autoSignalConfig)
      : { restored: false, stored: loadAutoSignalConfig() };

    if (configResult.restored) {
      scanWorker.syncWithConfig();
    }

    recordSecurityAuditEvent({
      eventType: 'CLOUD_RESTORE_EXECUTED',
      severity: 'INFO',
      actorUid: req.authUser?.uid ?? null,
      actorEmail: req.authUser?.email ?? null,
      actorRole: req.authUser?.role ?? null,
      ip: req.ip,
      method: req.method,
      path: req.originalUrl,
      outcome: 'ALLOWED',
      detail: `Cloud snapshot restore: signals(+${signalsResult.restoredCount}/${signalsResult.upgradedCount}upd), notifications(+${notificationsResult.restoredCount}), trades(+${tradesResult.restoredCount}), config=${configResult.restored}`,
    });

    res.json({
      restored: {
        signals: signalsResult,
        notifications: notificationsResult,
        paperTrades: tradesResult,
        autoSignalConfigRestored: configResult.restored,
      },
      snapshot: buildCloudSnapshot(),
      signal_approved: false,
      execution_enabled: false,
    });
  });

  // ============================================================
  // Phase 3 / 4 / 5 / 6 — Quant Upgrade Routes
  // ============================================================

  router.post('/ws/ticket', requireAuth, (req: Request, res: Response) => {
    const uid = req.authUser?.uid;
    if (!uid) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    const issued = issueWsTicket(uid);
    res.json({
      ticket: issued.ticket,
      expiresAt: issued.expiresAt,
      signal_approved: false,
      execution_enabled: false,
    });
  });

  router.get('/system/feed-health', (_req: Request, res: Response) => {
    res.json({
      ...marketStreamManager.getStatus(),
      corruptStorageWarnings: getCorruptStorageWarnings(),
      signal_approved: false,
      execution_enabled: false,
    });
  });

  router.get('/signals/sl-failure-analysis', requireAuth, (_req: Request, res: Response) => {
    const allSignals = listPublishedSignals({ limit: 2000 }).signals;
    const report = buildSlFailureAnalysisReport(allSignals);
    res.json(report);
  });

  router.post('/execution/simulate', heavyComputeLimiter, requireOperator, (req: Request, res: Response) => {
    const body = req.body as Record<string, unknown>;
    const exchangeRaw = typeof body?.exchange === 'string' ? body.exchange.toLowerCase() : '';
    const isValidExchange = SUPPORTED_EXCHANGES.includes(exchangeRaw as ExchangeId);
    if (!body || !body.contract || !body.orderBook || !isValidExchange) {
      res.status(400).json({ error: 'Invalid simulation payload: exchange, contract, and orderBook required' });
      return;
    }
    const side = body.side === 'SHORT' ? 'SHORT' : 'LONG';
    const orderType = body.orderType === 'LIMIT' ? 'LIMIT' : 'MARKET';
    const requestedPrice = Number(body.requestedPrice);
    const requestedBaseQty = Number(body.requestedBaseQty);
    const result = simulateExchangeOrderExecution({
      exchange: exchangeRaw as ExchangeId,
      exchangeSymbol: typeof body.exchangeSymbol === 'string' ? body.exchangeSymbol.toUpperCase().trim() : '',
      side,
      orderType,
      requestedPrice,
      requestedBaseQty,
      orderBook: body.orderBook as Parameters<typeof simulateExchangeOrderExecution>[0]['orderBook'],
      contract: body.contract as Parameters<typeof simulateExchangeOrderExecution>[0]['contract'],
      leverage: typeof body.leverage === 'number' ? body.leverage : undefined,
      maxLeverage: typeof body.maxLeverage === 'number' ? body.maxLeverage : undefined,
      feeBps: typeof body.feeBps === 'number' ? body.feeBps : undefined,
      slippageBps: typeof body.slippageBps === 'number' ? body.slippageBps : undefined,
    });
    res.json(result);
  });

  router.post('/strategies/meta-select', requireOperator, (req: Request, res: Response) => {
    const body = req.body as Parameters<typeof selectMetaStrategy>[0];
    if (!body || !body.regime || !Array.isArray(body.evaluations) || !Array.isArray(body.oosRecords)) {
      res.status(400).json({ error: 'regime, evaluations[], and oosRecords[] are required' });
      return;
    }
    res.json(selectMetaStrategy(body));
  });

  // Phase 3B: strictly read-only scanner configuration migration preview (never mutates saved config)
  router.get('/config/migration-preview', (_req: Request, res: Response) => {
    res.json(buildScannerConfigMigrationPreview());
  });

  router.get('/crowd-fade', (_req: Request, res: Response) => {
    res.json(crowdFadeWorker.report());
  });

  // Phase 3B: read-only summary across OHLCV, funding, spread, order-book, metadata, and quality archives
  router.get('/historical/archives', (_req: Request, res: Response) => {
    res.json(listAllHistoricalArchivesSummary());
  });

  return router;
}
