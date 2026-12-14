export type ExchangeId = 'binance' | 'bybit' | 'bitget' | 'okx';

export type Timeframe = '3m' | '5m' | '15m' | '1h' | '4h' | '1d' | '1w';

export type PrimaryTimeframe = '5m' | '15m' | '1h' | '4h' | '1d';

export type QuantityUnit = 'BASE' | 'CONTRACT' | 'UNKNOWN';

export type MappingOutcome = 'MATCHED' | 'AMBIGUOUS' | 'UNMATCHED';

export type CheckStatus = 'PASS' | 'FAIL' | 'BLOCKED' | 'UNAVAILABLE';

export type DirectionalBias = 'BULLISH' | 'BEARISH' | 'NEUTRAL' | 'BLOCKED';

export type CandidateDirection = 'LONG' | 'SHORT' | 'NONE';

export const SUPPORTED_EXCHANGES: ExchangeId[] = ['binance', 'bybit', 'bitget', 'okx'];

export const EXCHANGE_LABELS: Record<ExchangeId, string> = {
  binance: 'Binance USD-M Futures',
  bybit: 'Bybit Linear Futures',
  bitget: 'Bitget USDT-FUTURES',
  okx: 'OKX USDT-margined SWAP',
};

export const TIMEFRAME_MS: Record<Timeframe, number> = {
  '3m': 3 * 60 * 1000,
  '5m': 5 * 60 * 1000,
  '15m': 15 * 60 * 1000,
  '1h': 60 * 60 * 1000,
  '4h': 4 * 60 * 60 * 1000,
  '1d': 24 * 60 * 60 * 1000,
  '1w': 7 * 24 * 60 * 60 * 1000,
};

export interface ProviderHealthMetric {
  provider: string;
  status: 'OPERATIONAL' | 'DEGRADED' | 'UNAVAILABLE' | 'NOT_CHECKED';
  lastRequestAt: string | null;
  lastSuccessAt: string | null;
  lastLatencyMs: number | null;
  lastHttpStatus: number | null;
  lastError: string | null;
  rateLimitRemaining: string | null;
  rateLimitErrors: number;
  failedRequests: number;
  totalRequests: number;
}

export interface DiscoveredAsset {
  id: string;
  symbol: string;
  name: string;
  currentPrice: number | null;
  marketCap: number | null;
  volume24h: number | null;
  marketCapRank: number | null;
  priceChange24hPct: number | null;
  category: string;
  classificationConfidence: 'CONFIRMED' | 'UNAVAILABLE';
  excluded: boolean;
  exclusionReasons: string[];
  source: string;
  fetchedAt: string;
}

export interface NormalizedContract {
  exchange: ExchangeId;
  exchangeSymbol: string;
  canonicalAssetId: string | null;
  baseCurrency: string;
  quoteCurrency: string;
  settlementCurrency: string;
  contractType: 'PERPETUAL' | 'OTHER';
  active: boolean;
  contractMultiplier: number | null;
  contractValueCurrency: string | null;
  quantityUnit: QuantityUnit;
  quantityNormalized: boolean;
  tickSize: number | null;
  quantityStep: number | null;
  minOrderQty: number | null;
  maxOrderQty: number | null;
  minNotional: number | null;
  verified: boolean;
  verificationIssues: string[];
  source: string;
  fetchedAt: string;
}

export interface CanonicalInstrumentMap {
  canonicalAssetId: string;
  outcome: MappingOutcome;
  eligible: boolean;
  verifiedExchangeCount: number;
  exchanges: Partial<Record<ExchangeId, NormalizedContract>>;
  ambiguousContracts: NormalizedContract[];
  reasons: string[];
  updatedAt: string;
}

export interface OhlcvCandle {
  openTime: number;
  closeTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  quoteVolume: number | null;
  isClosed: boolean;
}

export interface OrderBookLevel {
  price: number;
  rawQuantity: number;
  baseQuantity: number | null;
  quoteNotional: number | null;
}

export interface OrderBookSnapshot {
  exchange: ExchangeId;
  exchangeSymbol: string;
  bids: OrderBookLevel[];
  asks: OrderBookLevel[];
  exchangeTimestamp: number | null;
  fetchedAt: string;
  ageMs: number | null;
  quantityUnit: QuantityUnit;
  contractMultiplier: number | null;
  quantityNormalized: boolean;
  source: string;
}

export interface TickerSnapshot {
  exchange: ExchangeId;
  exchangeSymbol: string;
  lastPrice: number | null;
  bidPrice: number | null;
  askPrice: number | null;
  spread: number | null;
  spreadBps: number | null;
  volume24hBase: number | null;
  volume24hQuote: number | null;
  markPrice: number | null;
  indexPrice: number | null;
  exchangeTimestamp: number | null;
  fetchedAt: string;
  source: string;
}

export interface FundingSnapshot {
  exchange: ExchangeId;
  exchangeSymbol: string;
  fundingRate: number | null;
  nextFundingTime: number | null;
  fundingIntervalHours: number | null;
  exchangeTimestamp: number | null;
  fetchedAt: string;
  source: string;
}

export interface OpenInterestSnapshot {
  exchange: ExchangeId;
  exchangeSymbol: string;
  openInterestBase: number | null;
  openInterestContracts: number | null;
  openInterestNotionalUsd: number | null;
  unit: QuantityUnit;
  comparableBase: boolean;
  exchangeTimestamp: number | null;
  fetchedAt: string;
  source: string;
}

export interface MarketDataBundle {
  exchange: ExchangeId;
  exchangeSymbol: string;
  canonicalAssetId: string | null;
  timeframe: Timeframe;
  contract: NormalizedContract | null;
  ticker: TickerSnapshot | null;
  candles: OhlcvCandle[];
  orderBook: OrderBookSnapshot | null;
  funding: FundingSnapshot | null;
  openInterest: OpenInterestSnapshot | null;
  requestTimestamp: string;
  dataFreshnessMs: number | null;
  providerErrors: string[];
  mode: 'ON_DEMAND_REST';
}

export interface DataQualityCheckItem {
  code: string;
  label: string;
  status: CheckStatus;
  detail: string;
}

export interface DataQualityReport {
  passed: boolean;
  status: 'PASS' | 'BLOCKED';
  totalCandlesReceived: number;
  closedCandlesCount: number;
  formingCandlesExcluded: number;
  missingIntervalsCount: number;
  duplicateTimestampsCount: number;
  invalidOhlcCount: number;
  invalidVolumeCount: number;
  latestClosedCandleAgeMs: number | null;
  orderBookAgeMs: number | null;
  checks: DataQualityCheckItem[];
  blockingReasons: string[];
  evaluatedAt: string;
}

export interface IndicatorSeriesPoint {
  openTime: number;
  ema20: number | null;
  ema50: number | null;
  ema200: number | null;
  bbUpper: number | null;
  bbMiddle: number | null;
  bbLower: number | null;
  rsi14: number | null;
  macd: number | null;
  macdSignal: number | null;
  macdHistogram: number | null;
  atr14: number | null;
}

export interface TechnicalAnalysisResult {
  evaluatedAt: string;
  closedCandleCount: number;
  latestClose: number;
  trend: {
    ema20: number | null;
    ema50: number | null;
    ema200: number | null;
    ema20SlopePct: number | null;
    ema50SlopePct: number | null;
    directionalBias: DirectionalBias;
    rationale: string;
  };
  momentum: {
    rsi14: number | null;
    macd: number | null;
    macdSignal: number | null;
    macdHistogram: number | null;
    adx14: number | null;
    plusDi14: number | null;
    minusDi14: number | null;
  };
  volatility: {
    atr14: number | null;
    atrRelativePct: number | null;
    bbUpper: number | null;
    bbMiddle: number | null;
    bbLower: number | null;
    bbWidthPct: number | null;
    lastCandleRange: number;
    lastCandleRangePct: number;
  };
  volume: {
    lastVolume: number;
    sma20Volume: number | null;
    relativeVolume: number | null;
    state: 'EXPANSION' | 'CONTRACTION' | 'NORMAL' | 'UNAVAILABLE';
  };
  series: IndicatorSeriesPoint[];
}

export interface SwingPoint {
  index: number;
  openTime: number;
  price: number;
  type: 'HIGH' | 'LOW';
  label: 'HH' | 'HL' | 'LH' | 'LL' | 'INITIAL';
}

export interface StructureEvent {
  type: 'BOS' | 'CHOCH';
  direction: 'BULLISH' | 'BEARISH';
  index: number;
  openTime: number;
  level: number;
  breakClose: number;
  description: string;
}

export interface LiquidityObservation {
  type: 'EQUAL_HIGHS' | 'EQUAL_LOWS' | 'POSSIBLE_SWEEP_HIGH' | 'POSSIBLE_SWEEP_LOW' | 'SUPPORT_ZONE' | 'RESISTANCE_ZONE';
  priceLow: number;
  priceHigh: number;
  referenceTime: number;
  description: string;
}

export interface FairValueGap {
  id: string;
  direction: 'BULLISH' | 'BEARISH';
  createdIndex: number;
  openTime: number;
  low: number;
  high: number;
  mitigated: boolean;
  mitigatedAtIndex: number | null;
  invalidatedAtIndex?: number | null;
  fillPct?: number;
  status: 'UNMITIGATED' | 'PARTIALLY_FILLED' | 'MITIGATED' | 'INVALIDATED';
}

export interface MarketStructureResult {
  swingPoints: SwingPoint[];
  recentSwingHigh: SwingPoint | null;
  recentSwingLow: SwingPoint | null;
  structureBias: DirectionalBias;
  events: StructureEvent[];
  latestEvent: StructureEvent | null;
  liquidityObservations: LiquidityObservation[];
  fairValueGaps: FairValueGap[];
  unmitigatedFvgCount: number;
  note: string;
}

export interface TimeframeBiasSummary {
  role: 'LOWER' | 'PRIMARY' | 'HIGHER';
  timeframe: Timeframe;
  bias: DirectionalBias;
  alignmentStatus: CheckStatus;
  closedCandleCount: number;
  dataQualityStatus: 'PASS' | 'BLOCKED';
  ema20: number | null;
  ema50: number | null;
  blockingReasons: string[];
}

export interface MtfConfirmationResult {
  primaryTimeframe: PrimaryTimeframe;
  candidateDirection: CandidateDirection;
  lower: TimeframeBiasSummary;
  primary: TimeframeBiasSummary;
  higher: TimeframeBiasSummary;
  status: 'ALIGNED' | 'NOT_ALIGNED' | 'BLOCKED';
  checkStatus: CheckStatus;
  blockingReasons: string[];
  evaluatedAt: string;
}

export interface LiquidityConfig {
  testNotionalUsdt: number;
  maxSpreadBps: number;
  maxSlippageBps: number;
  minVisibleDepthUsdt: number;
  maxOrderBookAgeSec: number;
}

export interface LiquidityAnalysisResult {
  candidateDirection: CandidateDirection;
  evaluatedSide: 'ASKS' | 'BIDS' | 'NONE';
  status: CheckStatus;
  midPrice: number | null;
  bestBid: number | null;
  bestAsk: number | null;
  spread: number | null;
  spreadBps: number | null;
  visibleDepthUsdt: number | null;
  estimatedVwap: number | null;
  estimatedAvgFillPrice: number | null;
  estimatedSlippageBps: number | null;
  levelsConsumed: number;
  orderBookTimestamp: number | null;
  orderBookAgeSec: number | null;
  quantityNormalized: boolean;
  config: LiquidityConfig;
  checks: {
    quantityNormalization: CheckStatus;
    spread: CheckStatus;
    visibleDepth: CheckStatus;
    freshness: CheckStatus;
    slippage: CheckStatus;
  };
  blockingReasons: string[];
  disclaimer: string;
}

export interface FundingConfig {
  maxAdverseFundingBps: number;
}

export interface FundingConfirmationResult {
  status: CheckStatus;
  fundingRate: number | null;
  fundingRateBps: number | null;
  candidateDirection: CandidateDirection;
  adverseFundingCostBps: number | null;
  nextSettlementTime: number | null;
  maxAdverseFundingBps: number;
  blockingReasons: string[];
  evaluatedAt: string;
}

export interface ResearchSetupResult {
  exists: boolean;
  validGeometry: boolean;
  status: CheckStatus;
  geometryStatus: CheckStatus;
  riskRewardStatus: CheckStatus;
  direction: CandidateDirection;
  referenceEntry: number | null;
  invalidationPrice: number | null;
  stopLossReference: number | null;
  targetReference: number | null;
  riskDistance: number | null;
  rewardDistance: number | null;
  riskRewardRatio: number | null;
  configuredRiskReward: number;
  atrDistance: number | null;
  rationale: string[];
  invalidationConditions: string[];
  rejectionReasons: string[];
}

export interface ConfluenceFactor {
  id: 'trend' | 'swing_structure' | 'rsi' | 'macd' | 'adx_direction' | 'relative_volume';
  label: string;
  observedValue: string;
  direction: DirectionalBias | 'UNAVAILABLE';
  bullishAligned: boolean;
  bearishAligned: boolean;
  conflict: boolean;
  available: boolean;
}

export interface ConfluenceResult {
  candidateDirection: CandidateDirection;
  factors: ConfluenceFactor[];
  availableFactors: number;
  alignedFactors: number;
  conflictingFactors: number;
  status: 'ALIGNED' | 'MIXED' | 'CONFLICTING' | 'UNAVAILABLE';
  note: string;
}

export interface VerificationCheck {
  id: string;
  label: string;
  status: CheckStatus;
  detail: string;
}

export interface IndependentVerificationResult {
  verificationId: string;
  timestamp: string;
  inputSnapshotRef: string;
  checks: VerificationCheck[];
  overallStatus: 'PASS' | 'FAIL' | 'BLOCKED';
  rejectionReasons: string[];
  signal_approved: false;
  execution_enabled: false;
  disclaimer: string;
}

export interface FullAnalysisReport {
  exchange: ExchangeId;
  exchangeSymbol: string;
  canonicalAssetId: string | null;
  timeframe: PrimaryTimeframe;
  analyzedAt: string;
  marketData: MarketDataBundle;
  dataQuality: DataQualityReport;
  technical: TechnicalAnalysisResult | null;
  structure: MarketStructureResult | null;
  mtf: MtfConfirmationResult;
  liquidity: LiquidityAnalysisResult;
  funding: FundingConfirmationResult;
  setup: ResearchSetupResult;
  confluence: ConfluenceResult;
  verification: IndependentVerificationResult;
}

export interface ScannerConfig {
  enabledExchanges?: ExchangeId[];
  minMarketCapUsd: number;
  maxMarketCapUsd: number;
  minExchangeListings: number;
  primaryTimeframe: PrimaryTimeframe;
  preferredExchange: ExchangeId;
  riskRewardReference: number;
  maxAssetsToEvaluate: number;
  liquidity: LiquidityConfig;
  funding: FundingConfig;
}

export interface ScannerStepStatus {
  step: number;
  name: string;
  status: 'PASS' | 'FAIL' | 'BLOCKED' | 'UNAVAILABLE' | 'SKIPPED';
  detail: string;
}

export interface ScannerCandidateAudit {
  canonicalAssetId: string;
  assetName: string;
  marketCapUsd: number | null;
  volume24hUsd: number | null;
  verifiedExchangeCount: number;
  evaluatedExchange: ExchangeId | null;
  exchangeSymbol: string | null;
  marketPrice: number | null;
  candidateDirection: CandidateDirection;
  overallStatus: 'FILTERS_PASSED' | 'BLOCKED' | 'REJECTED';
  verificationStatus: 'PASS' | 'FAIL' | 'BLOCKED' | 'UNAVAILABLE';
  verificationId: string | null;
  dataQualityStatus: CheckStatus;
  mtfStatus: string;
  mtfCheckStatus: CheckStatus;
  liquidityStatus: CheckStatus;
  fundingStatus: CheckStatus;
  setupStatus: CheckStatus;
  confluenceStatus: string;
  confluenceAligned: number | null;
  spreadBps: number | null;
  estimatedSlippageBps: number | null;
  adverseFundingCostBps: number | null;
  riskRewardRatio: number | null;
  referenceEntry: number | null;
  stopLossReference: number | null;
  targetReference: number | null;
  blockingReasons: string[];
  steps: ScannerStepStatus[];
  evaluatedAt: string;
  signal_approved: false;
  execution_enabled: false;
}

export interface ScannerRunResult {
  runId: string;
  scanMode: 'MANUAL_ON_DEMAND';
  startedAt: string;
  completedAt: string;
  config: ScannerConfig;
  discoveredCount: number;
  excludedAssetsCount: number;
  excludedSample: Array<{
    symbol: string;
    name: string;
    category: string;
    reasons: string[];
  }>;
  mcapEligibleCount: number;
  mappingEligibleCount: number;
  evaluatedCount: number;
  passedFiltersCount: number;
  blockedCount: number;
  rejectedCount: number;
  candidates: ScannerCandidateAudit[];
  errors: string[];
}

export interface MultiExchangeComparisonRow {
  exchange: ExchangeId;
  exchangeSymbol: string | null;
  contractVerified: boolean;
  lastPrice: number | null;
  bidPrice: number | null;
  askPrice: number | null;
  spreadBps: number | null;
  askDepthUsdt: number | null;
  bidDepthUsdt: number | null;
  volume24hQuote: number | null;
  openInterestBase: number | null;
  openInterestComparable: boolean;
  fundingRateBps: number | null;
  nextFundingTime: number | null;
  dataAgeMs: number | null;
  stale: boolean;
  error: string | null;
  fetchedAt: string | null;
}

export interface MultiExchangeComparisonReport {
  canonicalAssetId: string;
  comparedAt: string;
  rows: MultiExchangeComparisonRow[];
  minPrice: number | null;
  maxPrice: number | null;
  priceDispersionBps: number | null;
  highlights: string[];
}

export interface WatchlistItem {
  id: string;
  canonicalAssetId: string;
  exchange: ExchangeId;
  exchangeSymbol: string;
  timeframe: PrimaryTimeframe;
  favourite: boolean;
  addedAt: string;
  storageType: 'BROWSER_LOCAL';
}

export interface ResearchJournalEntry {
  id: string;
  canonicalAssetId: string;
  exchange: ExchangeId;
  exchangeSymbol: string;
  timeframe: PrimaryTimeframe;
  analysisTimestamp: string;
  marketPriceAtAnalysis: number | null;
  candidateSide: CandidateDirection;
  entryReference: number | null;
  stopReference: number | null;
  targetReference: number | null;
  riskRewardRatio: number | null;
  mtfResult: string;
  liquidityResult: string;
  fundingResult: string;
  verifierResult: string;
  verificationId: string;
  blockingReasons: string[];
  notes: string;
  reviewStatus: 'UNREVIEWED' | 'CONFIRMED_HYPOTHESIS' | 'INVALIDATED' | 'ARCHIVED';
  reviewNotes: string;
  reviewedAt: string | null;
  storageType: 'BROWSER_LOCAL';
}

export interface HistoricalDatasetSummary {
  datasetId: string;
  exchange: ExchangeId;
  exchangeSymbol: string;
  timeframe: Timeframe;
  candleCount: number;
  firstOpenTime: number | null;
  lastCloseTime: number | null;
  gapCount: number;
  missingIntervals: number;
  lastSyncedAt: string;
  source: string;
  storageType: 'SERVER_PERSISTENT';
}

export interface HistoricalDatasetRecord extends HistoricalDatasetSummary {
  candles: OhlcvCandle[];
}

export interface PaperTrade {
  id: string;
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
  baseQuantity: number;
  accountCapitalRefUsdt: number | null;
  riskPctUsed: number | null;
  riskAmountUsdt: number;
  riskRewardRatio: number;
  feeBpsPerSide: number;
  slippageBps: number;
  fundingBpsPer8h: number;
  entryTimestamp: string;
  exitPrice: number | null;
  exitTimestamp: string | null;
  exitReason: 'MANUAL_CLOSE' | 'TARGET_REACHED' | 'STOP_TRIGGERED' | 'INVALIDATED' | 'TIME_EXIT' | null;
  grossPnlUsdt: number | null;
  estimatedFeesUsdt: number;
  estimatedFundingUsdt: number;
  estimatedSlippageUsdt: number;
  netPnlUsdt: number | null;
  realizedRMultiple: number | null;
  outcome: 'OPEN' | 'WIN' | 'LOSS' | 'BREAKEVEN';
  notes: string;
  reviewStatus: 'UNREVIEWED' | 'FOLLOWED_PLAN' | 'DEVIATED' | 'ARCHIVED';
  reviewNotes: string;
  lessonsLearned: string;
  reviewedAt: string | null;
  storageType: 'SERVER_PERSISTENT' | 'BROWSER_LOCAL';
  execution_enabled: false;
}

export interface PaperTradeUnrealizedSnapshot {
  tradeId: string;
  exchange: ExchangeId;
  exchangeSymbol: string;
  markPrice: number | null;
  priceSource: string | null;
  fetchedAt: string;
  elapsedFundingIntervals: number;
  accruedFundingUsdt: number;
  unrealizedGrossPnlUsdt: number | null;
  unrealizedNetPnlUsdt: number | null;
  unrealizedRMultiple: number | null;
  distanceToStopPct: number | null;
  distanceToTargetPct: number | null;
  error: string | null;
}

export interface BacktestConfig {
  exchange: ExchangeId;
  exchangeSymbol: string;
  timeframe: Timeframe;
  dataSource?: 'PERSISTENT_STORE' | 'SYNC_AND_STORE';
  startTime?: number | null;
  endTime?: number | null;
  initialCapitalUsdt: number;
  riskPerTradePct: number;
  riskRewardRatio: number;
  feeBpsPerSide: number;
  spreadBps: number;
  slippageBps: number;
  fundingBpsPer8h: number;
  mode: 'IN_SAMPLE' | 'OUT_OF_SAMPLE' | 'WALK_FORWARD';
  inSampleRatio: number;
  walkForwardWindowsCount?: number;
}

export interface BacktestTradeRecord {
  index: number;
  direction: 'LONG' | 'SHORT';
  entryTime: number;
  exitTime: number;
  entryPrice: number;
  exitPrice: number;
  stopPrice: number;
  targetPrice: number;
  baseQuantity: number;
  notionalEntryUsdt: number;
  riskAmountUsdt: number;
  riskRewardTarget: number;
  exitReason: 'STOP' | 'TARGET' | 'END_OF_SAMPLE';
  holdingBars: number;
  holdingHours: number;
  grossPnlUsdt: number;
  spreadUsdt: number;
  feesUsdt: number;
  slippageUsdt: number;
  fundingUsdt: number;
  netPnlUsdt: number;
  rMultiple: number | null;
  segment: 'IN_SAMPLE' | 'OUT_OF_SAMPLE' | 'WALK_FORWARD_OOS';
  walkForwardWindow?: number;
}

export interface BacktestMetrics {
  tradeCount: number;
  winningTrades: number;
  losingTrades: number;
  breakevenTrades: number;
  winLossRatio: number | null;
  winRatePct: number | null;
  totalNetReturnPct: number;
  totalNetPnlUsdt: number;
  grossProfitUsdt: number;
  grossLossUsdt: number;
  avgWinUsdt: number | null;
  avgLossUsdt: number | null;
  profitFactor: number | null;
  expectancyUsdt: number | null;
  expectancyR: number | null;
  maxDrawdownPct: number;
  maxDrawdownUsdt: number;
  averageHoldingBars: number | null;
  averageHoldingHours: number | null;
  totalFeesUsdt: number;
  totalFundingUsdt: number;
  totalSlippageUsdt: number;
  totalSpreadUsdt: number;
}

export interface WalkForwardWindowResult {
  window: number;
  trainStartTime: number;
  trainEndTime: number;
  testStartTime: number;
  testEndTime: number;
  startTime: number;
  endTime: number;
  selectedRiskReward: number;
  inSampleMetrics: BacktestMetrics;
  outOfSampleMetrics: BacktestMetrics;
  metrics: BacktestMetrics;
}

export interface BacktestResult {
  runId: string;
  status: 'COMPLETED' | 'BLOCKED';
  blockingReasons: string[];
  config: BacktestConfig;
  dataSource: 'PERSISTENT_STORE' | 'SYNC_AND_STORE' | 'DIRECT_INPUT';
  candlesUsed: number;
  storedDatasetCandleCount: number;
  datasetGapCount: number;
  rangeRestricted: boolean;
  rangeRestrictionNote: string | null;
  startTimestamp: number | null;
  endTimestamp: number | null;
  overall: BacktestMetrics;
  inSample: BacktestMetrics | null;
  outOfSample: BacktestMetrics | null;
  walkForwardSummary: {
    windowsCount: number;
    combinedOosMetrics: BacktestMetrics;
    oosProfitableWindows: number;
    candidateRrGrid: number[];
  } | null;
  walkForwardWindows: WalkForwardWindowResult[];
  equityCurve: Array<{ time: number; equity: number; drawdownPct: number }>;
  trades: BacktestTradeRecord[];
  evaluatedAt: string;
  disclaimer: string;
}

export type AlertType =
  | 'NEW_RESEARCH_CANDIDATE'
  | 'MTF_ALIGNMENT'
  | 'LIQUIDITY_FILTER_PASSED'
  | 'FUNDING_FILTER_BLOCKED'
  | 'INDEPENDENT_VERIFICATION_PASSED'
  | 'CANDIDATE_INVALIDATED'
  | 'RESEARCH_SETUP_CHANGED';

export interface AlertRecord {
  id: string;
  dedupeKey: string;
  type: AlertType;
  canonicalAssetId: string;
  exchange: ExchangeId;
  exchangeSymbol: string;
  message: string;
  createdAt: string;
  lastAttemptAt?: string | null;
  cooldownSec?: number;
  deliveryChannel: 'INTERNAL_LOG' | 'TELEGRAM';
  deliveryStatus: 'LOGGED' | 'DELIVERED' | 'SUPPRESSED_COOLDOWN' | 'FAILED' | 'DISABLED_NO_CREDENTIALS';
  attempts: number;
  lastError: string | null;
  researchOnly?: true;
  executionEnabled?: false;
}

export interface ActiveCooldownInfo {
  dedupeKey: string;
  lastSentAt: string;
  expiresAt: string;
  remainingSec: number;
  cooldownSec: number;
}

export interface ProviderFailureEvent {
  id: string;
  timestamp: string;
  provider: string;
  httpStatus: number | null;
  latencyMs: number;
  error: string;
}

export interface ApiHealthMetrics {
  totalRequests: number;
  successCount: number;
  clientErrorCount: number;
  serverErrorCount: number;
  rateLimitedCount: number;
  errorRatePct: number;
  avgLatencyMs: number;
  p95LatencyMs: number;
  uptimeSec: number;
  memoryRssMb: number;
  memoryHeapUsedMb: number;
  memoryHeapTotalMb: number;
  lastRequestAt: string | null;
}

export interface DatabaseHealthReport {
  status: 'HEALTHY' | 'DEGRADED' | 'ERROR';
  storageEngine: string;
  dataDirAccessible: boolean;
  readWriteProbeOk: boolean;
  probeLatencyMs: number;
  diskUsageBytes: number;
  historicalDatasetsCount: number;
  totalStoredCandles: number;
  datasetsWithGaps: number;
  paperTradeCount: number;
  backtestRunCount: number;
  alertHistoryCount: number;
  checkedAt: string;
  error: string | null;
}

export interface DeploymentConfigSummary {
  nodeEnv: string;
  port: number;
  distBundlePresent: boolean;
  healthEndpoint: string;
  executionEnabled: false;
  signalApprovedDefault: false;
  telegramCredentialsConfigured: boolean;
  coingeckoKeyConfigured: boolean;
  secretsServerSideOnly: true;
}

export interface UserSettings {
  apiBaseUrl: string;
  enabledExchanges: Record<ExchangeId, boolean>;
  defaultTimeframe: PrimaryTimeframe;
  minMarketCapUsd: number;
  maxMarketCapUsd: number;
  minExchangeListings: number;
  riskRewardReference: number;
  testNotionalUsdt: number;
  maxSpreadBps: number;
  maxSlippageBps: number;
  minVisibleDepthUsdt: number;
  maxOrderBookAgeSec: number;
  maxAdverseFundingBps: number;
  alertCooldownSec: number;
  enabledAlertTypes: Record<AlertType, boolean>;
  timezone: string;
}
