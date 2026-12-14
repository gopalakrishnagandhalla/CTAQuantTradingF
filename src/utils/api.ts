import type {
  ActiveCooldownInfo,
  AlertRecord,
  AlertType,
  ApiHealthMetrics,
  BacktestConfig,
  BacktestResult,
  CanonicalInstrumentMap,
  DatabaseHealthReport,
  DeploymentConfigSummary,
  DiscoveredAsset,
  ExchangeId,
  FullAnalysisReport,
  HistoricalDatasetSummary,
  MarketDataBundle,
  MultiExchangeComparisonReport,
  NormalizedContract,
  PaperTrade,
  PaperTradeUnrealizedSnapshot,
  PrimaryTimeframe,
  ProviderFailureEvent,
  ProviderHealthMetric,
  ScannerRunResult,
  Timeframe,
  UserSettings,
} from '../types/market.ts';

function normalizeBaseUrl(rawBase: string): string {
  const trimmed = (rawBase || '/api').trim().replace(/\/+$/, '');
  return trimmed.startsWith('/') || trimmed.startsWith('http://') || trimmed.startsWith('https://')
    ? trimmed
    : '/api';
}

async function apiRequest<T>(baseUrl: string, path: string, init?: RequestInit): Promise<T> {
  const url = `${normalizeBaseUrl(baseUrl)}${path}`;
  const res = await fetch(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    throw new Error(`Invalid JSON response from ${path} (HTTP ${res.status})`);
  }
  if (!res.ok) {
    const errMsg =
      typeof json === 'object' && json !== null && 'error' in json && typeof (json as { error: unknown }).error === 'string'
        ? (json as { error: string }).error
        : `Request failed with HTTP ${res.status}`;
    throw new Error(errMsg);
  }
  return json as T;
}

export interface SystemStatusResponse {
  service: string;
  backendStatus: string;
  executionEnabled: boolean;
  signalApprovedDefault: boolean;
  serverUtcTime: string;
  serverStartedAt: string;
  storageMode: string;
  historicalStorage?: {
    datasetCount: number;
    totalStoredCandles: number;
    datasetsWithGaps: number;
    exchangesCovered: ExchangeId[];
    lastSyncedAt: string | null;
  };
  researchStorage?: {
    paperTradeCount: number;
    openPaperTradeCount: number;
    closedPaperTradeCount: number;
    backtestRunCount: number;
  };
  databaseHealth?: DatabaseHealthReport;
  apiHealth?: ApiHealthMetrics;
  providerFailures?: ProviderFailureEvent[];
  alertSummary?: {
    totalLogged: number;
    deliveredCount: number;
    failedCount: number;
    suppressedCount: number;
    activeCooldownsCount: number;
  };
  deploymentConfig?: DeploymentConfigSummary;
  websocketStreaming: string;
  scheduledJobs: string;
  telegramConfigured: boolean;
  providers: ProviderHealthMetric[];
  lastScannerRun: {
    runId: string;
    completedAt: string;
    evaluatedCount: number;
    passedFiltersCount: number;
    blockedCount: number;
  } | null;
  recentAnalysisCount: number;
}

export const api = {
  getSystemStatus: (baseUrl: string) => apiRequest<SystemStatusResponse>(baseUrl, '/system/status'),

  probeSystemHealth: (baseUrl: string) =>
    apiRequest<SystemStatusResponse>(baseUrl, '/system/probe', { method: 'POST' }),

  getDiscovery: (baseUrl: string, pages = 2, refresh = false) =>
    apiRequest<{ assets: DiscoveredAsset[]; fetchedAt: string; error: string | null; cached: boolean }>(
      baseUrl,
      `/discovery?pages=${pages}&refresh=${refresh}`
    ),

  getContracts: (baseUrl: string, refresh = false, exchange?: ExchangeId) =>
    apiRequest<{
      byExchange: Record<ExchangeId, NormalizedContract[]>;
      allContracts: NormalizedContract[];
      errors: Partial<Record<ExchangeId, string>>;
      fetchedAt: string;
    }>(baseUrl, `/futures/contracts?refresh=${refresh}${exchange ? `&exchange=${exchange}` : ''}`),

  getMapping: (baseUrl: string, minExchanges = 1, refresh = false) =>
    apiRequest<{
      mappings: CanonicalInstrumentMap[];
      summary: {
        totalCanonicalAssets: number;
        matched: number;
        ambiguous: number;
        unmatched: number;
        verifiedAllFour: number;
      };
      errors: Partial<Record<ExchangeId, string>>;
      fetchedAt: string;
    }>(baseUrl, `/futures/mapping?minExchanges=${minExchanges}&refresh=${refresh}`),

  getMarketData: (baseUrl: string, exchange: ExchangeId, symbol: string, timeframe: Timeframe, limit = 180) =>
    apiRequest<MarketDataBundle>(
      baseUrl,
      `/market-data?exchange=${encodeURIComponent(exchange)}&symbol=${encodeURIComponent(symbol)}&timeframe=${encodeURIComponent(timeframe)}&limit=${limit}`
    ),

  runAnalysis: (
    baseUrl: string,
    payload: {
      exchange: ExchangeId;
      exchangeSymbol: string;
      timeframe: PrimaryTimeframe;
      settings: UserSettings;
    }
  ) =>
    apiRequest<FullAnalysisReport>(baseUrl, '/analysis/run', {
      method: 'POST',
      body: JSON.stringify({
        exchange: payload.exchange,
        exchangeSymbol: payload.exchangeSymbol,
        timeframe: payload.timeframe,
        riskRewardReference: payload.settings.riskRewardReference,
        testNotionalUsdt: payload.settings.testNotionalUsdt,
        maxSpreadBps: payload.settings.maxSpreadBps,
        maxSlippageBps: payload.settings.maxSlippageBps,
        minVisibleDepthUsdt: payload.settings.minVisibleDepthUsdt,
        maxOrderBookAgeSec: payload.settings.maxOrderBookAgeSec,
        maxAdverseFundingBps: payload.settings.maxAdverseFundingBps,
      }),
    }),

  getRecentAnalyses: (baseUrl: string) =>
    apiRequest<{ analyses: FullAnalysisReport[] }>(baseUrl, '/analysis/recent'),

  runScanner: (
    baseUrl: string,
    payload: {
      enabledExchanges?: ExchangeId[];
      minMarketCapUsd: number;
      maxMarketCapUsd: number;
      minExchangeListings: number;
      primaryTimeframe: PrimaryTimeframe;
      preferredExchange: ExchangeId;
      riskRewardReference: number;
      maxAssetsToEvaluate: number;
      testNotionalUsdt: number;
      maxSpreadBps: number;
      maxSlippageBps: number;
      minVisibleDepthUsdt: number;
      maxOrderBookAgeSec: number;
      maxAdverseFundingBps: number;
    }
  ) =>
    apiRequest<ScannerRunResult>(baseUrl, '/scanner/run', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  getScannerHistory: (baseUrl: string) =>
    apiRequest<{ latest: ScannerRunResult | null; history: ScannerRunResult[] }>(baseUrl, '/scanner/history'),

  compareMultiExchange: (baseUrl: string, asset: string, maxBookAgeSec = 10) =>
    apiRequest<MultiExchangeComparisonReport>(
      baseUrl,
      `/multi-exchange/compare?asset=${encodeURIComponent(asset)}&maxBookAgeSec=${maxBookAgeSec}`
    ),

  // Persistent Historical Market-Data Storage
  listHistoricalDatasets: (baseUrl: string) =>
    apiRequest<{
      datasets: HistoricalDatasetSummary[];
      stats: {
        datasetCount: number;
        totalStoredCandles: number;
        datasetsWithGaps: number;
        exchangesCovered: ExchangeId[];
        lastSyncedAt: string | null;
      };
    }>(baseUrl, '/historical/datasets'),

  syncHistoricalDataset: (
    baseUrl: string,
    payload: { exchange: ExchangeId; exchangeSymbol: string; timeframe: Timeframe; limit?: number }
  ) =>
    apiRequest<{
      summary: HistoricalDatasetSummary;
      addedCount: number;
      droppedInvalidOrFormingCount: number;
      fetchedRawCount: number;
    }>(baseUrl, '/historical/sync', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  deleteHistoricalDataset: (baseUrl: string, exchange: ExchangeId, symbol: string, timeframe: Timeframe) =>
    apiRequest<{ deleted: boolean }>(
      baseUrl,
      `/historical/dataset?exchange=${encodeURIComponent(exchange)}&symbol=${encodeURIComponent(symbol)}&timeframe=${encodeURIComponent(timeframe)}`,
      { method: 'DELETE' }
    ),

  // Server-Persisted Paper Trading & Trade Journal
  getPaperTrades: (baseUrl: string) =>
    apiRequest<{ trades: PaperTrade[]; storageType: string; execution_enabled: false }>(baseUrl, '/paper-trades'),

  createPaperTrade: (
    baseUrl: string,
    payload: {
      canonicalAssetId: string;
      exchange: ExchangeId;
      exchangeSymbol: string;
      timeframe: PrimaryTimeframe;
      strategyTag: string;
      direction: 'LONG' | 'SHORT';
      entryPrice: number;
      stopLoss: number;
      targetPrice: number;
      positionSizeUsdt: number;
      accountCapitalRefUsdt?: number | null;
      riskPctUsed?: number | null;
      feeBpsPerSide?: number;
      slippageBps?: number;
      fundingBpsPer8h?: number;
      notes?: string;
    }
  ) =>
    apiRequest<{ trade: PaperTrade }>(baseUrl, '/paper-trades', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  closePaperTrade: (
    baseUrl: string,
    id: string,
    payload: {
      exitPrice: number;
      exitReason: NonNullable<PaperTrade['exitReason']>;
      fundingUsdt?: number;
      slippageUsdtOverride?: number;
      reviewNotes?: string;
    }
  ) =>
    apiRequest<{ trade: PaperTrade }>(baseUrl, `/paper-trades/${encodeURIComponent(id)}/close`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  updatePaperTradeJournal: (
    baseUrl: string,
    id: string,
    payload: {
      notes?: string;
      reviewStatus?: PaperTrade['reviewStatus'];
      reviewNotes?: string;
      lessonsLearned?: string;
    }
  ) =>
    apiRequest<{ trade: PaperTrade }>(baseUrl, `/paper-trades/${encodeURIComponent(id)}/journal`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  markToMarketPaperTrades: (baseUrl: string) =>
    apiRequest<{ snapshots: PaperTradeUnrealizedSnapshot[]; refreshedAt: string }>(
      baseUrl,
      '/paper-trades/mark-to-market',
      { method: 'POST' }
    ),

  // Backtesting & History
  runBacktest: (baseUrl: string, config: BacktestConfig) =>
    apiRequest<BacktestResult>(baseUrl, '/backtest/run', {
      method: 'POST',
      body: JSON.stringify(config),
    }),

  getBacktestHistory: (baseUrl: string) =>
    apiRequest<{ history: BacktestResult[] }>(baseUrl, '/backtest/history'),

  getAlerts: (baseUrl: string) =>
    apiRequest<{
      telegramConfigured: boolean;
      storageType: string;
      history: AlertRecord[];
      activeCooldowns: ActiveCooldownInfo[];
    }>(baseUrl, '/alerts'),

  verifyTelegram: (baseUrl: string) =>
    apiRequest<{
      configured: boolean;
      verified: boolean;
      botUsername: string | null;
      chatIdMasked: string | null;
      checkedAt: string;
      error: string | null;
    }>(baseUrl, '/alerts/verify-telegram', { method: 'POST' }),

  dispatchAlert: (
    baseUrl: string,
    payload: {
      type: AlertType;
      canonicalAssetId: string;
      exchange: ExchangeId;
      exchangeSymbol: string;
      summary: string;
      cooldownSec: number;
      deliverTelegram: boolean;
    }
  ) =>
    apiRequest<{
      record: AlertRecord;
      telegramConfigured: boolean;
      activeCooldowns: ActiveCooldownInfo[];
    }>(baseUrl, '/alerts/dispatch', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  retryAlert: (baseUrl: string, id: string) =>
    apiRequest<{
      record: AlertRecord;
      telegramConfigured: boolean;
      activeCooldowns: ActiveCooldownInfo[];
    }>(baseUrl, `/alerts/${encodeURIComponent(id)}/retry`, {
      method: 'POST',
    }),
};
