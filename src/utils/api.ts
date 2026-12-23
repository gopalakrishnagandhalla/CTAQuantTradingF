import type {
  ActiveCooldownInfo,
  ActiveSignalCooldown,
  AlertRecord,
  AlertType,
  ApiHealthMetrics,
  AutomatedCandidateUniverseResult,
  AutomatedPipelineRunResult,
  AutomatedSignalPerformanceReport,
  AutoSignalConfig,
  BacktestConfig,
  BacktestResult,
  BestVenueSelectionResult,
  CandidateProfileTag,
  CanonicalInstrumentMap,
  DatabaseHealthReport,
  DeploymentConfigSummary,
  DigestDispatchResult,
  DigestPeriod,
  DiscoveredAsset,
  EarlySetupAlertRecord,
  ExchangeId,
  FullAnalysisReport,
  HistoricalDatasetSummary,
  LifecycleMonitorRunResult,
  MarketDataBundle,
  MarketStreamStatus,
  MultiExchangeComparisonReport,
  MultiTargetRiskPlan,
  NormalizedContract,
  PaperTrade,
  PaperTradeUnrealizedSnapshot,
  PerformanceDigestReport,
  PrimaryTimeframe,
  ProviderFailureEvent,
  ProviderHealthMetric,
  PublishedResearchSignal,
  RegimePolicyMode,
  ScanIntervalSec,
  ScanProfileMode,
  ScannerRunResult,
  SignalAlertEventType,
  SignalAuditOutcomeBucket,
  SignalLifecycleState,
  SignalLossCauseLabel,
  SignalNotificationDeliveryStatus,
  SignalNotificationRecord,
  SignalNotificationsResponse,
  SignalPublicationAuditRecord,
  SignalQualityAuditReport,
  SignalReplayReport,
  SignalStoreSummary,
  SlFailureAnalysisReport,
  StoredAutoSignalConfig,
  StrategyEvaluationResult,
  TelegramScorecardScope,
  TelegramSignalScorecardReport,
  Timeframe,
  UserSettings,
  WorkerCycleSummary,
  WorkerStatusSnapshot,
} from '../types/market.ts';

import type { CrowdFadeReport } from '../types/crowdFade.ts';
import { auth } from '../lib/firebase.ts';

function normalizeBaseUrl(rawBase: string): string {
  const trimmed = (rawBase || '/api').trim().replace(/\/+$/, '');
  return trimmed.startsWith('/') || trimmed.startsWith('http://') || trimmed.startsWith('https://')
    ? trimmed
    : '/api';
}

async function getBearerAuthHeaders(): Promise<Record<string, string>> {
  try {
    const user = auth?.currentUser;
    if (!user) return {};
    const token = await user.getIdToken();
    return token ? { Authorization: `Bearer ${token}` } : {};
  } catch {
    return {};
  }
}

async function apiRequest<T>(baseUrl: string, path: string, init?: RequestInit): Promise<T> {
  const url = `${normalizeBaseUrl(baseUrl)}${path}`;
  const authHeaders = await getBearerAuthHeaders();
  const res = await fetch(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...authHeaders,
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

  getMarketDataHistory: (
    baseUrl: string,
    exchange: ExchangeId,
    symbol: string,
    timeframe: Timeframe,
    beforeMs: number,
    limit = 150
  ) =>
    apiRequest<{
      exchange: ExchangeId;
      exchangeSymbol: string;
      timeframe: Timeframe;
      beforeMs: number | null;
      candles: import('../types/market.ts').OhlcvCandle[];
      fetchedAt: string;
      error: string | null;
      hasMore: boolean;
    }>(
      baseUrl,
      `/market-data/history?exchange=${encodeURIComponent(exchange)}&symbol=${encodeURIComponent(symbol)}&timeframe=${encodeURIComponent(timeframe)}&before=${encodeURIComponent(String(Math.floor(beforeMs)))}&limit=${limit}`
    ),

  runAnalysis: (
    baseUrl: string,
    payload: {
      exchange: ExchangeId;
      exchangeSymbol: string;
      timeframe: PrimaryTimeframe;
      regimePolicy?: RegimePolicyMode;
      settings: UserSettings;
    }
  ) =>
    apiRequest<FullAnalysisReport>(baseUrl, '/analysis/run', {
      method: 'POST',
      body: JSON.stringify({
        exchange: payload.exchange,
        exchangeSymbol: payload.exchangeSymbol,
        timeframe: payload.timeframe,
        ...(payload.regimePolicy ? { regimePolicy: payload.regimePolicy } : {}),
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
      targetEnvVar?: 'TELEGRAM_CHANNEL_ID' | 'TELEGRAM_CHAT_ID' | null;
      targetKind?: 'CHANNEL' | 'GROUP' | 'DIRECT_BOT_CHAT' | 'UNCONFIGURED';
      chatTitle?: string | null;
      chatType?: string | null;
      isChannel?: boolean;
      warning?: string | null;
      checkedAt: string;
      error: string | null;
    }>(baseUrl, '/alerts/verify-telegram', { method: 'POST' }),

  getSignalChartUrl: (baseUrl: string, signalId: string) =>
    `${normalizeBaseUrl(baseUrl)}/signals/published/${encodeURIComponent(signalId)}/chart.png`,

  getTestChartUrl: (baseUrl: string, direction: 'LONG' | 'SHORT') =>
    `${normalizeBaseUrl(baseUrl)}/signals/notifications/test-chart.png?direction=${direction}`,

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

  // Automated Research Signal Engine — Phase B Config & Strategy
  getSignalConfig: (baseUrl: string) =>
    apiRequest<StoredAutoSignalConfig>(baseUrl, '/signals/config'),

  saveSignalConfig: (baseUrl: string, config: AutoSignalConfig) =>
    apiRequest<StoredAutoSignalConfig>(baseUrl, '/signals/config', {
      method: 'PUT',
      body: JSON.stringify(config),
    }),

  resetSignalConfig: (baseUrl: string) =>
    apiRequest<StoredAutoSignalConfig>(baseUrl, '/signals/config/reset', {
      method: 'POST',
    }),

  evaluateSignalStrategy: (
    baseUrl: string,
    payload: { exchange: ExchangeId; exchangeSymbol: string; timeframe?: PrimaryTimeframe }
  ) =>
    apiRequest<{
      exchange: ExchangeId;
      exchangeSymbol: string;
      canonicalAssetId: string;
      timeframe: PrimaryTimeframe;
      configVersion: number;
      configHash: string;
      strategy: StrategyEvaluationResult;
      dataQualityPassed: boolean;
      mtfStatus: string;
      liquidityStatus: string;
      fundingStatus: string;
      verifierStatus: string;
      verificationId: string;
      analyzedAt: string;
      signal_approved: false;
      execution_enabled: false;
    }>(baseUrl, '/signals/strategy/evaluate', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  // Phase C — Background Scan Worker, Streaming Feeds & Best-Venue Selector
  getWorkerStatus: (baseUrl: string) =>
    apiRequest<WorkerStatusSnapshot>(baseUrl, '/worker/status'),

  startWorker: (baseUrl: string, payload?: { intervalSec?: ScanIntervalSec; startStreams?: boolean }) =>
    apiRequest<WorkerStatusSnapshot>(baseUrl, '/worker/start', {
      method: 'POST',
      body: JSON.stringify(payload ?? {}),
    }),

  stopWorker: (baseUrl: string, payload?: { stopStreams?: boolean }) =>
    apiRequest<WorkerStatusSnapshot>(baseUrl, '/worker/stop', {
      method: 'POST',
      body: JSON.stringify(payload ?? {}),
    }),

  triggerWorkerCycle: (baseUrl: string) =>
    apiRequest<{
      executed: boolean;
      skippedLocked: boolean;
      cycle: WorkerCycleSummary;
      worker: WorkerStatusSnapshot;
    }>(baseUrl, '/worker/trigger', {
      method: 'POST',
    }),

  startMarketStream: (baseUrl: string, payload?: { exchanges?: ExchangeId[]; canonicalAssets?: string[] }) =>
    apiRequest<MarketStreamStatus>(baseUrl, '/worker/stream/start', {
      method: 'POST',
      body: JSON.stringify(payload ?? {}),
    }),

  stopMarketStream: (baseUrl: string) =>
    apiRequest<MarketStreamStatus>(baseUrl, '/worker/stream/stop', {
      method: 'POST',
    }),

  selectBestVenue: (
    baseUrl: string,
    payload: { canonicalAssetId: string; direction: 'LONG' | 'SHORT'; testNotionalUsdt?: number }
  ) =>
    apiRequest<BestVenueSelectionResult>(baseUrl, '/market/best-venue', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  // Phase D — Automated Profile A & B Candidate Discovery Orchestrator
  getLatestCandidateDiscovery: (baseUrl: string) =>
    apiRequest<{
      latest: AutomatedCandidateUniverseResult | null;
      history: AutomatedCandidateUniverseResult[];
      signal_approved: false;
      execution_enabled: false;
    }>(baseUrl, '/signals/candidates/latest'),

  discoverAutomatedCandidates: (
    baseUrl: string,
    payload?: {
      profile?: ScanProfileMode;
      majorWatchlist?: string[];
      minMarketCapUsd?: number;
      maxMarketCapUsd?: number;
      minExchangeListings?: number;
      maxAssetsPerScan?: number;
      selectedExchanges?: ExchangeId[];
      forceRefresh?: boolean;
    }
  ) =>
    apiRequest<AutomatedCandidateUniverseResult>(baseUrl, '/signals/candidates/discover', {
      method: 'POST',
      body: JSON.stringify(payload ?? {}),
    }),

  // Phase E — End-to-End Automated Signal Pipeline
  getLatestPipelineRun: (baseUrl: string) =>
    apiRequest<{
      latest: AutomatedPipelineRunResult | null;
      history: AutomatedPipelineRunResult[];
      signal_approved: false;
      execution_enabled: false;
    }>(baseUrl, '/signals/pipeline/latest'),

  runAutomatedPipeline: (
    baseUrl: string,
    payload?: {
      profile?: ScanProfileMode;
      timeframe?: PrimaryTimeframe;
      regimePolicy?: RegimePolicyMode;
      maxEvaluations?: number;
      forceRefresh?: boolean;
    }
  ) =>
    apiRequest<AutomatedPipelineRunResult>(baseUrl, '/signals/pipeline/run', {
      method: 'POST',
      body: JSON.stringify(payload ?? {}),
    }),

  // Phase F — Deterministic Multi-Target Entry / SL / T1-T2-T3 Risk Plan Evaluation
  evaluateMultiTargetRiskPlan: (
    baseUrl: string,
    payload: {
      exchange: ExchangeId;
      exchangeSymbol: string;
      timeframe?: PrimaryTimeframe;
      minRiskReward?: number;
      maxEntryDeviationPct?: number;
      maxStopDistancePct?: number;
      signalExpiryMinutes?: number;
    }
  ) =>
    apiRequest<{
      exchange: ExchangeId;
      exchangeSymbol: string;
      canonicalAssetId: string;
      timeframe: PrimaryTimeframe;
      configVersion: number;
      configHash: string;
      dataQualityPassed: boolean;
      riskPlan: MultiTargetRiskPlan;
      analyzedAt: string;
      signal_approved: false;
      execution_enabled: false;
    }>(baseUrl, '/signals/risk-plan/evaluate', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  // Phase G — Signal Publication Store, Cooldowns, Expiry & Audit Trail
  getPublishedSignals: (
    baseUrl: string,
    params?: {
      activeOnly?: boolean;
      direction?: 'LONG' | 'SHORT';
      asset?: string;
      state?: SignalLifecycleState;
      limit?: number;
    }
  ) => {
    const q = new URLSearchParams();
    if (params?.activeOnly) q.set('activeOnly', 'true');
    if (params?.direction) q.set('direction', params.direction);
    if (params?.asset) q.set('asset', params.asset);
    if (params?.state) q.set('state', params.state);
    if (params?.limit) q.set('limit', String(params.limit));
    const suffix = q.toString() ? `?${q.toString()}` : '';
    return apiRequest<{
      signals: PublishedResearchSignal[];
      summary: SignalStoreSummary;
      activeCooldowns: ActiveSignalCooldown[];
      signal_approved: false;
      execution_enabled: false;
    }>(baseUrl, `/signals/published${suffix}`);
  },

  getPublishedSignalDetail: (baseUrl: string, signalId: string) =>
    apiRequest<{
      signal: PublishedResearchSignal;
      signal_approved: false;
      execution_enabled: false;
    }>(baseUrl, `/signals/published/${encodeURIComponent(signalId)}`),

  getSignalReplay: (baseUrl: string, signalId: string) =>
    apiRequest<SignalReplayReport>(
      baseUrl,
      `/signals/published/${encodeURIComponent(signalId)}/replay`
    ),

  getSignalPublicationAudit: (
    baseUrl: string,
    params?: { outcome?: SignalPublicationAuditRecord['outcome']; limit?: number }
  ) => {
    const q = new URLSearchParams();
    if (params?.outcome) q.set('outcome', params.outcome);
    if (params?.limit) q.set('limit', String(params.limit));
    const suffix = q.toString() ? `?${q.toString()}` : '';
    return apiRequest<{
      records: SignalPublicationAuditRecord[];
      summary: SignalStoreSummary;
      signal_approved: false;
      execution_enabled: false;
    }>(baseUrl, `/signals/audit${suffix}`);
  },

  runSignalExpiryCheck: (baseUrl: string) =>
    apiRequest<{
      expiredCount: number;
      summary: SignalStoreSummary;
      checkedAt: string;
      signal_approved: false;
      execution_enabled: false;
    }>(baseUrl, '/signals/expire-check', {
      method: 'POST',
    }),

  // Phase H — 11-State Signal Lifecycle Monitor & Manual Close
  getLatestLifecycleMonitor: (baseUrl: string) =>
    apiRequest<{
      latest: LifecycleMonitorRunResult | null;
      history: LifecycleMonitorRunResult[];
      summary: SignalStoreSummary;
      signal_approved: false;
      execution_enabled: false;
    }>(baseUrl, '/signals/lifecycle/latest'),

  runLifecycleMonitor: (baseUrl: string, signalId?: string) =>
    apiRequest<LifecycleMonitorRunResult>(baseUrl, '/signals/lifecycle/run', {
      method: 'POST',
      body: JSON.stringify(signalId ? { signalId } : {}),
    }),

  closePublishedSignal: (baseUrl: string, signalId: string, reason: string) =>
    apiRequest<{
      signal: PublishedResearchSignal;
      summary: SignalStoreSummary;
      signal_approved: false;
      execution_enabled: false;
    }>(baseUrl, `/signals/published/${encodeURIComponent(signalId)}/close`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    }),

  // Phase I — 9-Event Automated Signal Telegram Notifications & Delivery Audit
  getSignalNotifications: (
    baseUrl: string,
    params?: {
      eventType?: SignalAlertEventType;
      status?: SignalNotificationDeliveryStatus;
      signalId?: string;
      limit?: number;
    }
  ) => {
    const q = new URLSearchParams();
    if (params?.eventType) q.set('eventType', params.eventType);
    if (params?.status) q.set('status', params.status);
    if (params?.signalId) q.set('signalId', params.signalId);
    if (params?.limit) q.set('limit', String(params.limit));
    const suffix = q.toString() ? `?${q.toString()}` : '';
    return apiRequest<SignalNotificationsResponse>(baseUrl, `/signals/notifications${suffix}`);
  },

  sendTestSignalNotification: (
    baseUrl: string,
    payload: { eventType: SignalAlertEventType; deliverTelegram: boolean }
  ) =>
    apiRequest<{
      record: SignalNotificationRecord;
      telegramConfigured: boolean;
      signal_approved: false;
      execution_enabled: false;
    }>(baseUrl, '/signals/notifications/test', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  retrySignalNotification: (baseUrl: string, notificationId: string) =>
    apiRequest<{
      record: SignalNotificationRecord;
      telegramConfigured: boolean;
      signal_approved: false;
      execution_enabled: false;
    }>(baseUrl, `/signals/notifications/${encodeURIComponent(notificationId)}/retry`, {
      method: 'POST',
    }),

  // Separated Early Setup Watchlist Alerts (non-signal watch only)
  getEarlySetupAlerts: (baseUrl: string, params?: { asset?: string; limit?: number }) => {
    const q = new URLSearchParams();
    if (params?.asset) q.set('asset', params.asset);
    if (params?.limit) q.set('limit', String(params.limit));
    const suffix = q.toString() ? `?${q.toString()}` : '';
    return apiRequest<{
      alerts: EarlySetupAlertRecord[];
      totalCount: number;
      separatedFromConfirmedSignals: true;
      signal_approved: false;
      execution_enabled: false;
    }>(baseUrl, `/signals/early-setups${suffix}`);
  },

  // Phase J — Segregated Automated Signal Performance Tracking
  getSignalPerformance: (
    baseUrl: string,
    params?: {
      profile?: CandidateProfileTag;
      direction?: 'LONG' | 'SHORT';
      timeframe?: PrimaryTimeframe;
      exchange?: ExchangeId;
    }
  ) => {
    const q = new URLSearchParams();
    if (params?.profile) q.set('profile', params.profile);
    if (params?.direction) q.set('direction', params.direction);
    if (params?.timeframe) q.set('timeframe', params.timeframe);
    if (params?.exchange) q.set('exchange', params.exchange);
    const suffix = q.toString() ? `?${q.toString()}` : '';
    return apiRequest<AutomatedSignalPerformanceReport>(baseUrl, `/signals/performance${suffix}`);
  },

  getSignalQualityAudit: (
    baseUrl: string,
    params?: {
      outcomeBucket?: SignalAuditOutcomeBucket;
      lossCause?: SignalLossCauseLabel;
      profile?: CandidateProfileTag;
      direction?: 'LONG' | 'SHORT';
      timeframe?: PrimaryTimeframe;
      exchange?: ExchangeId;
      search?: string;
      limit?: number;
    }
  ) => {
    const q = new URLSearchParams();
    if (params?.outcomeBucket) q.set('outcomeBucket', params.outcomeBucket);
    if (params?.lossCause) q.set('lossCause', params.lossCause);
    if (params?.profile) q.set('profile', params.profile);
    if (params?.direction) q.set('direction', params.direction);
    if (params?.timeframe) q.set('timeframe', params.timeframe);
    if (params?.exchange) q.set('exchange', params.exchange);
    if (params?.search) q.set('search', params.search);
    if (params?.limit !== undefined) q.set('limit', String(params.limit));
    const suffix = q.toString() ? `?${q.toString()}` : '';
    return apiRequest<SignalQualityAuditReport>(baseUrl, `/signals/quality-audit${suffix}`);
  },

  getTelegramSignalScorecard: (
    baseUrl: string,
    params?: {
      scope?: TelegramScorecardScope;
      riskPerSignalUsdt?: number;
      profile?: CandidateProfileTag;
      direction?: 'LONG' | 'SHORT';
      timeframe?: PrimaryTimeframe;
      exchange?: ExchangeId;
    }
  ) => {
    const q = new URLSearchParams();
    if (params?.scope) q.set('scope', params.scope);
    if (params?.riskPerSignalUsdt !== undefined) {
      q.set('riskPerSignalUsdt', String(params.riskPerSignalUsdt));
    }
    if (params?.profile) q.set('profile', params.profile);
    if (params?.direction) q.set('direction', params.direction);
    if (params?.timeframe) q.set('timeframe', params.timeframe);
    if (params?.exchange) q.set('exchange', params.exchange);
    const suffix = q.toString() ? `?${q.toString()}` : '';
    return apiRequest<TelegramSignalScorecardReport>(baseUrl, `/signals/scorecard${suffix}`);
  },

  getPerformanceDigestPreview: (
    baseUrl: string,
    params?: {
      period?: DigestPeriod;
      scope?: TelegramScorecardScope;
      riskPerSignalUsdt?: number;
    }
  ) => {
    const q = new URLSearchParams();
    if (params?.period) q.set('period', params.period);
    if (params?.scope) q.set('scope', params.scope);
    if (params?.riskPerSignalUsdt !== undefined) {
      q.set('riskPerSignalUsdt', String(params.riskPerSignalUsdt));
    }
    const suffix = q.toString() ? `?${q.toString()}` : '';
    return apiRequest<PerformanceDigestReport>(baseUrl, `/signals/digest/preview${suffix}`);
  },

  getPerformanceDigestCardUrl: (
    baseUrl: string,
    params?: {
      period?: DigestPeriod;
      scope?: TelegramScorecardScope;
      riskPerSignalUsdt?: number;
      isTest?: boolean;
      cacheBust?: number;
    }
  ) => {
    const cleanBase = normalizeBaseUrl(baseUrl);
    const q = new URLSearchParams();
    q.set('period', params?.period ?? 'DAILY');
    if (params?.scope) q.set('scope', params.scope);
    if (params?.riskPerSignalUsdt !== undefined) {
      q.set('riskPerSignalUsdt', String(params.riskPerSignalUsdt));
    }
    if (params?.isTest) q.set('isTest', 'true');
    if (params?.cacheBust !== undefined) q.set('_t', String(params.cacheBust));
    return `${cleanBase}/signals/digest/card.png?${q.toString()}`;
  },

  sendPerformanceDigest: (
    baseUrl: string,
    payload: {
      period: DigestPeriod;
      scope?: TelegramScorecardScope;
      riskPerSignalUsdt?: number;
      deliverTelegram?: boolean;
      isTest?: boolean;
    }
  ) =>
    apiRequest<DigestDispatchResult>(baseUrl, '/signals/digest/send', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  // Cloud Database Snapshot & Non-Destructive Restore
  getCloudSnapshot: (baseUrl: string) =>
    apiRequest<{
      signals: PublishedResearchSignal[];
      notifications: SignalNotificationRecord[];
      paperTrades: PaperTrade[];
      autoSignalConfig: StoredAutoSignalConfig;
      hasCustomAutoSignalConfig: boolean;
      serverSnapshotAt: string;
      signal_approved: false;
      execution_enabled: false;
    }>(baseUrl, '/cloud/snapshot'),

  restoreCloudSnapshot: (
    baseUrl: string,
    payload: {
      signals?: PublishedResearchSignal[];
      notifications?: SignalNotificationRecord[];
      paperTrades?: PaperTrade[];
      autoSignalConfig?: StoredAutoSignalConfig | null;
    }
  ) =>
    apiRequest<{
      restored: {
        signals: { restoredCount: number; upgradedCount: number; totalCount: number };
        notifications: { restoredCount: number; upgradedCount: number; totalCount: number };
        paperTrades: { restoredCount: number; upgradedCount: number; totalCount: number };
        autoSignalConfigRestored: boolean;
      };
      snapshot: {
        signals: PublishedResearchSignal[];
        notifications: SignalNotificationRecord[];
        paperTrades: PaperTrade[];
        autoSignalConfig: StoredAutoSignalConfig;
        hasCustomAutoSignalConfig: boolean;
        serverSnapshotAt: string;
        signal_approved: false;
        execution_enabled: false;
      };
      signal_approved: false;
      execution_enabled: false;
    }>(baseUrl, '/cloud/restore', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  createWsTicket: (baseUrl: string) =>
    apiRequest<{ ticket: string; expiresAt: string }>(baseUrl, '/ws/ticket', {
      method: 'POST',
    }),

  getFeedHealth: (baseUrl: string) =>
    apiRequest<MarketStreamStatus & { corruptStorageWarnings?: Array<{ filePath: string; backupPath: string | null; error: string; detectedAt: string }> }>(
      baseUrl,
      '/system/feed-health'
    ),

  getCrowdFade: (baseUrl: string) => apiRequest<CrowdFadeReport>(baseUrl, '/crowd-fade'),

  getSlFailureAnalysis: (baseUrl: string) =>
    apiRequest<SlFailureAnalysisReport>(baseUrl, '/signals/sl-failure-analysis'),
};

