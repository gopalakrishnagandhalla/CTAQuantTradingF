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

export interface DisplacementEvent {
  id: string;
  direction: 'BULLISH' | 'BEARISH';
  candleIndex: number;
  openTime: number;
  open: number;
  close: number;
  bodySize: number;
  atr14: number;
  bodyToAtrRatio: number;
  bodyToRangeRatio: number;
  closeNearExtremeRatio: number;
  createdFvgId: string | null;
  description: string;
}

export interface OrderBlockCandidate {
  id: string;
  direction: 'BULLISH' | 'BEARISH';
  candleIndex: number;
  openTime: number;
  zoneLow: number;
  zoneHigh: number;
  midpoint: number;
  linkedEventType: 'BOS' | 'CHOCH';
  linkedEventIndex: number;
  hasDisplacement: boolean;
  hasFvgConfluence: boolean;
  status: 'UNMITIGATED' | 'RETESTED' | 'MITIGATED' | 'INVALIDATED';
  touchedAtIndex: number | null;
  invalidatedAtIndex: number | null;
  description: string;
}

export interface PremiumDiscountZone {
  dealingRangeLow: number;
  dealingRangeHigh: number;
  equilibriumPrice: number;
  currentPrice: number;
  positionPct: number;
  zone: 'DISCOUNT' | 'EQUILIBRIUM' | 'PREMIUM';
  oteLow: number;
  oteHigh: number;
  alignedForLong: boolean;
  alignedForShort: boolean;
  description: string;
}

export interface FailedBreakoutEvent {
  direction: 'BULLISH' | 'BEARISH';
  level: number;
  candleIndex: number;
  openTime: number;
  wickExtreme: number;
  closePrice: number;
  reason: string;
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
  displacementEvents?: DisplacementEvent[];
  orderBlocks?: OrderBlockCandidate[];
  premiumDiscount?: PremiumDiscountZone | null;
  failedBreakouts?: FailedBreakoutEvent[];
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
  intelligence?: LiquidityIntelligenceResult;
}

export type MarketRegimeType =
  | 'STRONG_BULLISH_TREND'
  | 'STRONG_BEARISH_TREND'
  | 'SIDEWAYS_RANGE'
  | 'HIGH_VOLATILITY'
  | 'LOW_VOLATILITY'
  | 'TRANSITION_UNCERTAIN';

export type RegimePolicyMode = 'STRICT' | 'BALANCED' | 'ADAPTIVE';

export type HierarchicalRegimeDecision = 'ALLOW_LONG' | 'ALLOW_SHORT' | 'BLOCKED';

export type HigherTimeframeAlignment =
  | 'ALIGNED_BULLISH'
  | 'ALIGNED_BEARISH'
  | 'NEUTRAL_4H'
  | 'CONFLICTING_HTF'
  | 'NON_TRENDING_HTF'
  | 'UNAVAILABLE';

export interface MarketRegimeEvidence {
  adx14: number | null;
  plusDi14: number | null;
  minusDi14: number | null;
  atrRelativePct: number | null;
  atrPercentile: number | null;
  bbWidthPct: number | null;
  bbWidthPercentile: number | null;
  emaAlignment: 'BULLISH' | 'BEARISH' | 'MIXED' | 'UNAVAILABLE';
  ema20?: number | null;
  ema50?: number | null;
  ema200?: number | null;
  ema200Relation?: 'ABOVE_EMA200' | 'BELOW_EMA200' | 'AT_EMA200' | 'UNAVAILABLE';
  ema20SlopePct: number | null;
  ema50SlopePct: number | null;
  efficiencyRatio: number | null;
  structureBias: DirectionalBias;
  recentSwingCount: number;
}

export interface MarketRegimeAssessment {
  timeframe?: Timeframe;
  regime: MarketRegimeType;
  confidenceScore: number;
  directionalSuitable: boolean;
  allowedDirections: Array<'LONG' | 'SHORT'>;
  blocksDirectionalSignals: boolean;
  supportingEvidence: MarketRegimeEvidence;
  dataFreshness: {
    status: CheckStatus;
    latestCandleCloseTime: number | null;
    ageMs: number | null;
    closedCandleCount: number;
  };
  reason: string;
  evaluatedAt: string;
}

export type TrendDirectionLabel =
  | 'STRONG_UPTREND'
  | 'UPTREND'
  | 'NEUTRAL'
  | 'DOWNTREND'
  | 'STRONG_DOWNTREND'
  | 'UNAVAILABLE';

export type OptionalContextStatus = 'SUPPORTIVE' | 'OPPOSING' | 'NEUTRAL' | 'UNAVAILABLE';

export type TrendAlignmentStatus =
  | 'ALIGNED_BULLISH'
  | 'ALIGNED_BEARISH'
  | 'CONFLICT'
  | 'INSUFFICIENT_CONFIRMATION'
  | 'WEAK_CONFIRMATION'
  | 'NEUTRAL'
  | 'DATA_UNAVAILABLE';

export type FinalTrendDecision =
  | 'LONG_CANDIDATE'
  | 'SHORT_CANDIDATE'
  | 'WAIT_CONFLICT'
  | 'WAIT_INSUFFICIENT_CONFIRMATION'
  | 'WAIT_WEAK_CONFIRMATION'
  | 'NO_TRADE';

export type TrendPolicyMode = 'PRIMARY_1H_CONFIRM_15M_OPTIONAL_4H' | 'LEGACY_MANDATORY_4H';

export interface TrendArchitectureAssessment {
  trendPolicy: TrendPolicyMode;
  primaryTrendTimeframe: '1H';
  confirmationTimeframe: '15M';
  optionalContextTimeframe: '4H';
  primaryTrendDirection: TrendDirectionLabel;
  confirmationDirection: TrendDirectionLabel;
  optionalHigherTimeframeDirection: TrendDirectionLabel;
  optionalContextStatus: OptionalContextStatus;
  optionalContextNote: string;
  trendAlignmentStatus: TrendAlignmentStatus;
  trendConflictReason: string | null;
  candleCloseTimestamps: {
    tf15m: string | null;
    tf1h: string | null;
    tf4h: string | null;
  };
  dataFreshness: {
    tf15m: CheckStatus;
    tf1h: CheckStatus;
    tf4h: CheckStatus;
    tf15mAgeMs: number | null;
    tf1hAgeMs: number | null;
    tf4hAgeMs: number | null;
    tf15mClosedCount: number;
    tf1hClosedCount: number;
    tf4hClosedCount: number;
  };
  finalTrendDecision: FinalTrendDecision;
  candidateDirection: CandidateDirection;
  isMandatoryDataComplete: boolean;
  optionalContextAvailable: boolean;
  blockingReasons: string[];
  reason: string;
  evaluatedAt: string;
}

export interface HierarchicalTimeframeRegimeNode {
  timeframe: '15m' | '1h' | '4h';
  role: 'PRIMARY_EXECUTION' | 'CONFIRMATION' | 'MACRO_ANCHOR' | 'PRIMARY_TREND' | 'OPTIONAL_CONTEXT';
  isOptionalContext?: boolean;
  assessment: MarketRegimeAssessment;
  alignedWithDecision: boolean;
  blockingReasons: string[];
}

export interface HierarchicalMarketRegimeResult {
  primaryStrategyTimeframe: '15m';
  primaryTrendTimeframe?: '1h';
  confirmationTimeframe?: '15m';
  optionalContextTimeframe?: '4h';
  policyMode: RegimePolicyMode;
  trendPolicy?: TrendPolicyMode;
  decision: HierarchicalRegimeDecision;
  status: CheckStatus;
  dataStatus: 'PASS' | 'BLOCKED';
  effectiveAllowed: boolean;
  directionalSuitable: boolean;
  allowedDirections: Array<'LONG' | 'SHORT'>;
  strictConfirmationRequired: boolean;
  htfAlignment: HigherTimeframeAlignment;
  tf15m: HierarchicalTimeframeRegimeNode;
  tf1h: HierarchicalTimeframeRegimeNode;
  tf4h: HierarchicalTimeframeRegimeNode;
  trendArchitecture?: TrendArchitectureAssessment;
  blockingReasons: string[];
  evidenceSummary: string[];
  reason: string;
  evaluatedAt: string;
}

export interface LiquidityPool {
  id: string;
  side: 'BUY_SIDE' | 'SELL_SIDE';
  kind: 'EQUAL_HIGHS' | 'EQUAL_LOWS' | 'SWING_HIGH_POOL' | 'SWING_LOW_POOL';
  priceLow: number;
  priceHigh: number;
  referencePrice: number;
  touchCount: number;
  strength: number;
  swept: boolean;
  sweptAtTime: number | null;
  description: string;
}

export interface LiquiditySweepEvent {
  side: 'BUY_SIDE' | 'SELL_SIDE';
  poolId: string;
  sweptLevel: number;
  wickExtreme: number;
  closePrice: number;
  candleOpenTime: number;
  reclaimed: boolean;
  rejectionConfirmed?: boolean;
  sweepOutcome?: 'RECLAIMED' | 'REJECTED_AT_LEVEL' | 'FAILED_EXPANSION';
  wickToBodyRatio?: number;
  volumeExpansion: boolean;
  description: string;
}

export interface StopHuntPattern {
  detected: boolean;
  directionBias: 'BULLISH_REVERSAL' | 'BEARISH_REVERSAL' | 'NONE';
  sweptLevel: number | null;
  wickExtreme: number | null;
  reclaimClose: number | null;
  wickToBodyRatio: number | null;
  relativeVolume: number | null;
  confidenceScore: number;
  description: string;
}

export interface OrderBookImbalanceMetrics {
  available: boolean;
  bidDepthUsdt: number | null;
  askDepthUsdt: number | null;
  imbalanceRatio: number | null;
  topLevelsChecked: number;
  bias: 'BID_DOMINANT' | 'ASK_DOMINANT' | 'BALANCED' | 'UNAVAILABLE';
}

export interface OrderBookAbsorptionMetrics {
  detected: boolean;
  side: 'BID_ABSORPTION' | 'ASK_ABSORPTION' | 'NONE';
  evidence: string;
}

export interface LiquidityZoneValidation {
  status: CheckStatus;
  nearbyPoolCount: number;
  conflictingOpposingPoolNearby: boolean;
  alignedSweepPresent: boolean;
  notes: string[];
}

export interface MtfLiquidityTimeframeSummary {
  timeframe: '15m' | '1h' | '4h';
  dataStatus: 'PASS' | 'BLOCKED';
  closedCandleCount: number;
  equalHighsCount: number;
  equalLowsCount: number;
  nearestBuySidePool: number | null;
  nearestSellSidePool: number | null;
  recentAlignedSweep: boolean;
  recentOpposingSweep: boolean;
  bias: DirectionalBias;
  notes: string[];
}

export interface MtfLiquidityAlignmentResult {
  status: CheckStatus;
  candidateDirection: CandidateDirection;
  alignment:
    | 'ALIGNED_BULLISH'
    | 'ALIGNED_BEARISH'
    | 'PARTIAL_ALIGNMENT'
    | 'CONFLICTING_HTF_LIQUIDITY'
    | 'UNAVAILABLE';
  alignedForDirection: boolean;
  opposingHtfPoolAhead: boolean;
  htfSweepConfirmed: boolean;
  tf15m: MtfLiquidityTimeframeSummary;
  tf1h: MtfLiquidityTimeframeSummary;
  tf4h: MtfLiquidityTimeframeSummary;
  reasons: string[];
  evaluatedAt: string;
}

export interface LiquidityIntelligenceResult {
  equalHighs: LiquidityPool[];
  equalLows: LiquidityPool[];
  buySideLiquidity: LiquidityPool[];
  sellSideLiquidity: LiquidityPool[];
  sweeps: LiquiditySweepEvent[];
  stopHunts: StopHuntPattern[];
  orderBookImbalance: OrderBookImbalanceMetrics;
  orderBookAbsorption: OrderBookAbsorptionMetrics;
  zoneValidation: LiquidityZoneValidation;
  mtfLiquidity?: MtfLiquidityAlignmentResult;
  observableEvidenceOnly: true;
  hiddenOrdersDisclaimer: string;
  evaluatedAt: string;
}

export type EarlySetupState =
  | 'NO_SETUP'
  | 'LIQUIDITY_EVENT_DETECTED'
  | 'CHOCH_OBSERVED'
  | 'BOS_CONFIRMED'
  | 'BREAKOUT_CONFIRMED'
  | 'WAITING_FOR_RETEST'
  | 'RETEST_CONFIRMED'
  | 'WAITING_FOR_ENTRY_TRIGGER'
  | 'ENTRY_READY'
  | 'INVALIDATED'
  | 'EXPIRED';

export interface LateEntryDetectionResult {
  isLateEntry: boolean;
  priceMovedTooFarFromZone: boolean;
  entryDeviationExceeded: boolean;
  rewardRiskInvalid: boolean;
  structureInvalidated: boolean;
  distanceFromZonePct: number | null;
  distanceFromZoneAtr: number | null;
  /** ATRs travelled past the broken structure level. */
  breakoutExtensionAtr?: number | null;
  /** ATRs travelled from the protective swing. */
  swingExtensionAtr?: number | null;
  structurallyExtended?: boolean;
  projectedRiskReward: number | null;
  minRequiredRiskReward: number;
  reasons: string[];
}

export interface SetupQualityBreakdownItem {
  factor: string;
  passed: boolean;
  points: number;
  maxPoints: number;
  detail: string;
}

export interface SetupQualityAssessment {
  score: number;
  grade: 'A' | 'B' | 'C' | 'BLOCKED';
  tier:
    | 'HIGH_QUALITY_CONFIRMED'
    | 'DEVELOPING_EARLY_SETUP'
    | 'WEAK_INCOMPLETE'
    | 'INVALID_OR_BLOCKED';
  explanation: string;
  breakdown: SetupQualityBreakdownItem[];
}

export interface EarlySetupDetectionResult {
  state: EarlySetupState;
  candidateDirection: CandidateDirection;
  isEarlySetupOnly: boolean;
  isConfirmedSignalCandidate: boolean;
  earlySetupAlertEligible: boolean;
  triggerReasons: string[];
  missingConfirmations: string[];
  blockingReasons: string[];
  displacementObserved: boolean;
  failedBreakoutDetected: boolean;
  failedRetestDetected: boolean;
  orderBlockCandidate: OrderBlockCandidate | null;
  activeFvg: FairValueGap | null;
  premiumDiscount: PremiumDiscountZone | null;
  lateEntry: LateEntryDetectionResult;
  setupQuality: SetupQualityAssessment;
  hierarchicalRegimeDecision: HierarchicalRegimeDecision | 'UNAVAILABLE';
  explanation: string;
  evaluatedAt: string;
  signal_approved: false;
  execution_enabled: false;
}

export type EntryPrecisionState =
  | 'WAITING_FOR_SETUP'
  | 'WAITING_FOR_CONFIRMATION'
  | 'ENTRY_READY'
  | 'ENTRY_EXPIRED'
  | 'INVALIDATED';

export interface EntryConfirmationItem {
  id:
    | 'breakout'
    | 'retest'
    | 'bos'
    | 'choch'
    | 'volume'
    | 'momentum'
    | 'htf_bias'
    | 'entry_zone'
    | 'entry_deviation'
    | 'regime_suitability'
    | 'premium_discount'
    | 'late_entry_guard';
  label: string;
  passed: boolean;
  status: CheckStatus;
  detail: string;
}

export interface EntryPrecisionResult {
  state: EntryPrecisionState;
  earlySetupState?: EarlySetupState;
  candidateDirection: CandidateDirection;
  entryReady: boolean;
  status: CheckStatus;
  referenceEntry: number | null;
  entryZoneLow: number | null;
  entryZoneHigh: number | null;
  currentMarketPrice: number | null;
  entryDeviationPct: number | null;
  maxEntryDeviationPct: number;
  confirmations: EntryConfirmationItem[];
  breakoutConfirmed: boolean;
  retestConfirmed: boolean;
  bosConfirmed: boolean;
  chochConfirmed: boolean;
  volumeConfirmed: boolean;
  momentumConfirmed: boolean;
  htfBiasAligned: boolean;
  entryZoneValid: boolean;
  entryDeviationValid: boolean;
  lateEntry?: LateEntryDetectionResult;
  earlySetup?: EarlySetupDetectionResult;
  reasons: string[];
  evaluatedAt: string;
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
  extendedChecks?: VerificationCheck[];
  instrumentIdentityVerified?: boolean;
  dataFreshnessVerified?: boolean;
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
  marketRegime?: MarketRegimeAssessment;
  hierarchicalRegime?: HierarchicalMarketRegimeResult;
  trendArchitecture?: TrendArchitectureAssessment;
  liquidityIntelligence?: LiquidityIntelligenceResult;
  mtfLiquidity?: MtfLiquidityAlignmentResult;
  entryPrecision?: EntryPrecisionResult;
  earlySetup?: EarlySetupDetectionResult;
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
  storageType: 'BROWSER_LOCAL' | 'CLOUD_FIRESTORE';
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
  storageType: 'BROWSER_LOCAL' | 'CLOUD_FIRESTORE';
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
  storageType: 'SERVER_PERSISTENT' | 'BROWSER_LOCAL' | 'CLOUD_FIRESTORE';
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
  /** Optional evaluation logic selector (defaults to LEGACY_RESEARCH_SETUP for backward compatibility) */
  evaluationMode?: 'LEGACY_RESEARCH_SETUP' | 'UNIFIED_LIVE_STRATEGY' | 'COORDINATED_STRATEGIES';
  /** Trend architecture policy (defaults to PRIMARY_1H_CONFIRM_15M_OPTIONAL_4H; LEGACY_MANDATORY_4H is opt-in for A/B comparison) */
  trendPolicy?: TrendPolicyMode;
  /** Optional filter to backtest a single independent strategy in COORDINATED_STRATEGIES mode */
  strategyFilter?: ModularStrategyId;
  /** Optional flag to include Phase 2A cost-aware sizing in backtests (defaults to true) */
  useCostAwareSizing?: boolean;
  /** Optional market impact bps per $100k notional used in cost-aware sizing & fill simulation */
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
  /** Optional untouched final holdout fraction (e.g. 0.15) isolated strictly outside walk-forward selection */
  holdoutRatio?: number;
  /** Minimum training trade count required for a walk-forward parameter candidate to be eligible */
  minTrainTrades?: number;
  /** Optional historical funding rate observations (sorted or unsorted) used instead of constant fundingBpsPer8h */
  historicalFundingRates?: Array<{ timestamp: number; rateBpsPer8h: number }>;
  /** Optional linear market impact coefficient in bps per $100k notional */
  marketImpactBpsPer100k?: number;
  /** Optional volatility multiplier applied to spread during high-range bars */
  volatilitySpreadScale?: boolean;
  /** Optional exchange contract execution constraints */
  contractConstraints?: {
    contractMultiplier?: number;
    lotSize?: number;
    minQty?: number;
    minNotional?: number;
    tickSize?: number;
    maxLeverage?: number;
  };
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
  partialExits?: Array<{
    level: 'T1' | 'T2' | 'T3';
    share: number;
    price: number;
    time: number;
    realizedR: number;
  }>;
  maeR?: number | null;
  mfeR?: number | null;
  intrabarAmbiguous?: boolean;
  /** Phase 3B attribution & explicit contract-unit fields */
  strategyId?: ModularStrategyId | 'LEGACY_RESEARCH_SETUP' | 'UNIFIED_LIVE_STRATEGY';
  alternativeStrategies?: ModularStrategyId[];
  regimeAtEntry?: MarketRegimeType;
  contractQty?: number;
  baseUnitQty?: number;
  contractMultiplier?: number;
  quantityUnitLabel?: 'BASE_UNITS' | 'CONTRACTS';
  estimatedStopRiskUsdt?: number;
  sizingCostReserveUsdt?: number;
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
  averageR?: number | null;
  sharpeRatio?: number | null;
  sortinoRatio?: number | null;
  avgMaeR?: number | null;
  avgMfeR?: number | null;
  maxMaeR?: number | null;
  maxMfeR?: number | null;
  maxConsecutiveLosses?: number;
  maxConsecutiveWins?: number;
  recoveryFactor?: number | null;
  intrabarAmbiguityCount?: number;
  partialTargetExitCount?: number;
  totalExecutionCostsUsdt?: number;
  executionCostRatioPct?: number | null;
  costAdjustedExpectancyUsdt?: number | null;
  costAdjustedExpectancyR?: number | null;
  gapThroughStopCount?: number;
  rejectedConstraintTrades?: number;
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

export interface SurvivorshipBiasReport {
  selectionMethod: 'SINGLE_INSTRUMENT_HISTORICAL' | 'SURVIVOR_LIST_ONLY';
  delistedContractsIncluded: false;
  universeAgeBiasRisk: 'MODERATE' | 'HIGH';
  biasPenaltyNote: string;
  mitigationSteps: string[];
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
  survivorshipBias?: SurvivorshipBiasReport;
  lookAheadChecksPassed?: boolean;
  evaluationMode?: 'LEGACY_RESEARCH_SETUP' | 'UNIFIED_LIVE_STRATEGY' | 'COORDINATED_STRATEGIES';
  strategyFilter?: ModularStrategyId | null;
  strategyFunnel?: StrategyDiagnosticFunnel;
  selectedStrategyBreakdown?: Record<string, { trades: number; netPnlUsdt: number; winRatePct: number | null; expectancyR: number | null }>;
  dataCompleteness?: 'FULL_MULTI_SOURCE' | 'PARTIAL_HISTORICAL_OHLCV_ONLY';
  isSimulated?: true;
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

/* ============================================================
 * AUTOMATED RESEARCH SIGNAL ENGINE (PHASE B+: CONFIG & STRATEGY)
 * ============================================================ */

export type ScanProfileMode =
  | 'MAJOR_COINS'
  | 'SMALL_CAP_FUTURES'
  | 'BOTH'
  | 'MID_CAP'
  | 'MICRO_CAP'
  | 'ALL';
export type ScanIntervalSec = 60 | 180 | 300 | 900;
export type StructureConfirmationMode =
  | 'BOS_OR_CHOCH'
  | 'BOS_ONLY'
  | 'RETEST_PREFERRED'
  | 'RETEST_REQUIRED';

export type SignalAlertEventType =
  | 'NEW_LONG_SIGNAL'
  | 'NEW_SHORT_SIGNAL'
  | 'ENTRY_TRIGGER_OBSERVED'
  | 'TARGET_OBSERVED'
  | 'STOP_LOSS_OBSERVED'
  | 'SIGNAL_INVALIDATED'
  | 'SIGNAL_EXPIRED'
  | 'SCANNER_FAILURE'
  | 'DATA_QUALITY_FAILURE'
  | 'PERFORMANCE_DIGEST';

export type TelegramVisualEventKind =
  | 'NEW_LONG_SIGNAL'
  | 'NEW_SHORT_SIGNAL'
  | 'ENTRY_TRIGGER_OBSERVED'
  | 'TARGET_1_OBSERVED'
  | 'TARGET_2_OBSERVED'
  | 'TARGET_3_OBSERVED'
  | 'STOP_LOSS_OBSERVED'
  | 'SIGNAL_INVALIDATED'
  | 'SIGNAL_EXPIRED'
  | 'AMBIGUOUS_OUTCOME'
  | 'DAILY_PERFORMANCE_DIGEST'
  | 'WEEKLY_PERFORMANCE_DIGEST';

export interface ProfileEvaluationQuotas {
  major: number;
  midCap: number;
  microCap: number;
}

export interface AutoSignalScanningConfig {
  enabled: boolean;
  intervalSec: ScanIntervalSec;
  selectedExchanges: ExchangeId[];
  profile: ScanProfileMode;
  majorWatchlist: string[];
  minMarketCapUsd: number;
  maxMarketCapUsd: number;
  minExchangeListings: number;
  primaryTimeframe: PrimaryTimeframe;
  maxAssetsPerScan: number;
  /** Per-profile evaluation quotas per cycle so no profile starves another */
  profileQuotas?: ProfileEvaluationQuotas;
  /** Maximum concurrent candidate evaluations per batch (bounded for rate-limit safety) */
  evaluationConcurrency?: number;
  /** CoinGecko /coins/markets pagination depth (250 coins per page) */
  coingeckoPages?: number;
  /** Auto-start continuous scanning on server boot unless explicitly paused */
  autoStartOnBoot?: boolean;
}

export interface SmcConfig {
  pivotLookback: number;
  equalLevelTolerancePct: number;
  displacementMinBodyAtr: number;
  displacementMinBodyRatio: number;
  sweepLookbackBars: number;
  sweepMinWickToBodyRatio: number;
  retestMaxWaitBars: number;
  requirePremiumDiscountAlignment: boolean;
  requireDisplacementForChoch: boolean;
  minSetupQualityScore: number;
  maxLateEntryChaseAtr: number;
  earlySetupExpiryBars: number;
  /** Late-entry limits measured from structure. WARN reports, BLOCK rejects the setup. */
  structuralExtension?: { mode: 'WARN' | 'BLOCK'; maxBreakoutAtr: number; maxSwingAtr: number };
}

export interface AutoSignalStrategyConfig {
  emaFast: number;
  emaMid: number;
  emaSlow: number;
  requireEmaSlope: boolean;
  rsiLongMaxExclusive: number;
  rsiShortMinExclusive: number;
  requireMacdAlignment: boolean;
  minAdx: number;
  minRelativeVolume: number;
  structureConfirmationMode: StructureConfirmationMode;
  minConfluenceFactors: number;
  regimePolicy?: RegimePolicyMode;
  smc?: SmcConfig;
}

export interface AutoSignalExecutionQualityConfig {
  testNotionalUsdt: number;
  maxSpreadBps: number;
  maxSlippageBps: number;
  minVisibleDepthUsdt: number;
  maxOrderBookAgeSec: number;
  maxAdverseFundingBps: number;
}

export interface AutoSignalRiskConfig {
  minRiskReward: number;
  maxEntryDeviationPct: number;
  maxStopDistancePct: number;
  signalExpiryMinutes: number;
  cooldownMinutes: number;
  accountCapitalUsdt?: number;
  riskPerTradePct?: number;
  maxPortfolioExposurePct?: number;
  maxConcurrentSignals?: number;
  requireStructuralTargets?: boolean;
}

export interface AutoSignalDigestConfig {
  dailyEnabled: boolean;
  /** UTC hour (0-23) after which the daily digest sends once per UTC calendar day */
  dailyHourUtc: number;
  weeklyEnabled: boolean;
  /** UTC day of week (0 = Sun .. 6 = Sat) for weekly digest */
  weeklyDayUtc: number;
  /** UTC hour (0-23) on weeklyDayUtc after which the weekly digest sends once per ISO week */
  weeklyHourUtc: number;
  riskPerSignalUsdt: number;
  scope: TelegramScorecardScope;
  /** Whether to still post a period card when 0 decisive signals closed during the window */
  includeZeroActivity: boolean;
}

export interface AutoSignalNotificationsConfig {
  telegramEnabled: boolean;
  duplicateSuppression: boolean;
  alertEvents: Record<SignalAlertEventType, boolean>;
  digest: AutoSignalDigestConfig;
}

export interface AutoSignalConfig {
  scanning: AutoSignalScanningConfig;
  strategy: AutoSignalStrategyConfig;
  executionQuality: AutoSignalExecutionQualityConfig;
  risk: AutoSignalRiskConfig;
  notifications: AutoSignalNotificationsConfig;
}

export interface StoredAutoSignalConfig {
  config: AutoSignalConfig;
  configVersion: number;
  configHash: string;
  updatedAt: string;
  storageType: 'SERVER_PERSISTENT';
  executionEnabled: false;
  signalApprovedDefault: false;
}

export interface StrategyConditionCheck {
  index: number;
  id: string;
  name: string;
  status: CheckStatus;
  observedValue: string;
  threshold: string;
  rationale: string;
}

export interface DirectionalStrategyEvaluation {
  direction: 'LONG' | 'SHORT';
  status: CheckStatus;
  passedCount: number;
  totalConditions: number;
  retestObserved: boolean;
  invalidationLevel: number | null;
  failedConditions: string[];
  blockedConditions: string[];
  conditions: StrategyConditionCheck[];
}

export interface StrategyEvaluationResult {
  candidateDirection: CandidateDirection;
  status: CheckStatus;
  longEvaluation: DirectionalStrategyEvaluation;
  shortEvaluation: DirectionalStrategyEvaluation;
  selectedDirectionReason: string;
  retestObserved: boolean;
  invalidationReference: number | null;
  confluenceStatus: CheckStatus;
  confluenceAligned: number;
  minConfluenceRequired: number;
  blockingReasons: string[];
  rejectionReasons: string[];
  earlySetup?: EarlySetupDetectionResult;
  setupQuality?: SetupQualityAssessment;
  configHash: string;
  configSnapshot: AutoSignalStrategyConfig;
  evaluatedAt: string;
  signal_approved: false;
  execution_enabled: false;
}

/* ============================================================
 * PHASE C: BEST-VENUE SELECTOR, STREAMING LAYER & SCAN WORKER
 * ============================================================ */

export interface VenueQualityCandidate {
  exchange: ExchangeId;
  exchangeSymbol: string | null;
  contractVerified: boolean;
  eligible: boolean;
  rank: number | null;
  status: CheckStatus;
  spreadBps: number | null;
  estimatedSlippageBps: number | null;
  visibleDepthUsdt: number | null;
  orderBookAgeSec: number | null;
  fundingRate: number | null;
  adverseFundingCostBps: number | null;
  compositePenaltyScore: number | null;
  rejectionReasons: string[];
  providerError: string | null;
  evaluatedAt: string;
}

export interface BestVenueSelectionResult {
  canonicalAssetId: string;
  direction: 'LONG' | 'SHORT';
  preferredExchange: ExchangeId | null;
  preferredSymbol: string | null;
  status: CheckStatus;
  eligibleVenueCount: number;
  totalVenuesChecked: number;
  venues: VenueQualityCandidate[];
  selectionRationale: string;
  blockingReasons: string[];
  evaluatedAt: string;
  signal_approved: false;
  execution_enabled: false;
}

export type StreamConnectionState =
  | 'DISCONNECTED'
  | 'CONNECTING'
  | 'CONNECTED'
  | 'DEGRADED_REST_FALLBACK'
  | 'ERROR';

export interface StreamTickerTick {
  exchange: ExchangeId;
  canonicalAssetId: string;
  exchangeSymbol: string;
  lastPrice: number;
  bidPrice: number | null;
  askPrice: number | null;
  spreadBps: number | null;
  exchangeTimestamp: number | null;
  receivedAt: string;
  transport: 'WEBSOCKET' | 'REST_FALLBACK';
}

export interface ExchangeStreamHealth {
  exchange: ExchangeId;
  endpoint: string;
  state: StreamConnectionState;
  transport: 'WEBSOCKET' | 'REST_FALLBACK' | 'NONE';
  subscribedSymbols: string[];
  messagesReceived: number;
  reconnectAttempts: number;
  lastMessageAt: string | null;
  lastError: string | null;
}

export interface FeedAssetHealth {
  exchange: ExchangeId;
  canonicalAssetId: string;
  exchangeSymbol: string;
  transport: 'WEBSOCKET' | 'REST_FALLBACK' | 'NONE';
  lastReceivedAt: string | null;
  exchangeTimestamp: number | null;
  ageMs: number | null;
  exchangeLagMs: number | null;
  stale: boolean;
  spreadBps: number | null;
}

export interface MarketStreamStatus {
  active: boolean;
  updatedAt: string;
  exchanges: ExchangeStreamHealth[];
  liveTicks: StreamTickerTick[];
  assetHealth?: FeedAssetHealth[];
  fallbackQueueCoveragePct?: number;
}

export type WorkerLifecycleStatus = 'STOPPED' | 'IDLE' | 'RUNNING' | 'PAUSED' | 'ERROR';

export interface WorkerLockInfo {
  locked: boolean;
  lockId: string | null;
  ownerPid: number | null;
  acquiredAt: string | null;
  expiresAt: string | null;
  staleRecoveredCount: number;
}

export interface WorkerCycleSummary {
  cycleId: string;
  trigger: 'SCHEDULED' | 'MANUAL' | 'RECOVERY';
  startedAt: string;
  completedAt: string;
  durationMs: number;
  status: 'SUCCESS' | 'PARTIAL' | 'FAILED' | 'SKIPPED_LOCKED';
  configHash: string;
  intervalSec: number;
  profile: ScanProfileMode;
  primaryTimeframe: PrimaryTimeframe;
  evaluatedAssets: number;
  preferredVenuesResolved: number;
  streamingConnectedExchanges: number;
  discoveryId?: string | null;
  profileAEligible?: number;
  profileBEligible?: number;
  profileMidCapEligible?: number;
  profileMicroCapEligible?: number;
  profileMetrics?: ProfileScanMetricsMap;
  queuesWaiting?: ProfileQueueCounts;
  allThreeProfilesScanned?: boolean;
  pipelineRunId?: string | null;
  qualifiedCandidates?: number;
  errors: string[];
  notes: string[];
}

export interface WorkerDeploymentLimitation {
  environment: 'CONTAINER_EPHEMERAL';
  guarantees24x7: false;
  scaleToZeroRisk: true;
  ephemeralDiskRisk: true;
  summary: string;
  recommendedProductionArchitecture: string[];
}

export interface ThreeProfileCoverageStatus {
  activeProfile: ScanProfileMode;
  scanningEnabled: boolean;
  allThreeProfilesActive: boolean;
  majorActive: boolean;
  midCapActive: boolean;
  microCapActive: boolean;
  queuesWaiting: ProfileQueueCounts;
  lastSuccessfulScanAt: string | null;
  lastProfileMetrics: ProfileScanMetricsMap | null;
}

export interface WorkerStatusSnapshot {
  status: WorkerLifecycleStatus;
  desiredRunning: boolean;
  schedulerActive: boolean;
  intervalSec: ScanIntervalSec;
  configHash: string;
  pid: number;
  startedAt: string | null;
  lastHeartbeatAt: string;
  lastCycleAt: string | null;
  lastSuccessfulScanAt?: string | null;
  nextScheduledAt: string | null;
  totalCyclesRun: number;
  totalCyclesSkippedLocked: number;
  totalCyclesFailed: number;
  recoveredOnStartup: boolean;
  recoveryNotes: string[];
  lock: WorkerLockInfo;
  recentCycles: WorkerCycleSummary[];
  streamStatus: MarketStreamStatus;
  threeProfileCoverage?: ThreeProfileCoverageStatus;
  deploymentLimitation: WorkerDeploymentLimitation;
  executionEnabled: false;
  signalApprovedDefault: false;
}

/* ============================================================
 * PHASE D: AUTOMATED PROFILE A & B CANDIDATE ORCHESTRATOR
 * ============================================================ */

export type CandidateProfileTag = 'MAJOR_COINS' | 'MID_CAP' | 'MICRO_CAP' | 'SMALL_CAP_FUTURES';

export interface AutomatedCandidateDescriptor {
  canonicalAssetId: string;
  assetName: string;
  profiles: CandidateProfileTag[];
  eligible: boolean;
  marketCapUsd: number | null;
  marketCapVerification?: MarketCapVerificationRecord;
  volume24hUsd: number | null;
  currentPrice: number | null;
  priceChange24hPct: number | null;
  mappingOutcome: MappingOutcome;
  verifiedExchangeCount: number;
  requiredExchangeCount: number;
  verifiedExchanges: ExchangeId[];
  exchangeSymbols: Partial<Record<ExchangeId, string>>;
  category: string;
  rejectionReasons: string[];
  rejectionCodes?: MarketQualityRejectionCode[];
  marketQuality?: MarketQualityAssessment;
  ranking?: CoinRankingEntry;
  evaluatedAt: string;
}

export interface ProfileASummary {
  active: boolean;
  watchlist: string[];
  requestedCount: number;
  eligibleCount: number;
  rejectedCount: number;
}

export interface ProfileBSummary {
  active: boolean;
  discoveredCount: number;
  excludedCategoryCount: number;
  mcapEligibleCount: number;
  mappingEligibleCount: number;
  eligibleCount: number;
  rejectedCount: number;
}

export interface ProfileTierSummary {
  active: boolean;
  minMarketCapUsd: number;
  maxMarketCapUsd: number;
  discoveredCount: number;
  unverifiedMcapCount: number;
  excludedCategoryCount: number;
  mcapEligibleCount: number;
  mappingEligibleCount: number;
  eligibleCount: number;
  rejectedCount: number;
}

export type ScannerProfileKey = 'MAJOR_COINS' | 'MID_CAP' | 'MICRO_CAP';

export interface ProfileQueueCounts {
  major: number;
  midCap: number;
  microCap: number;
}

export interface ProfileScanMetrics {
  profile: ScannerProfileKey;
  active: boolean;
  discovered: number;
  eligible: number;
  rejected: number;
  queueWaiting: number;
  evaluated: number;
  qualified: number;
  published: number;
  failedValidations: number;
  blocked: number;
  skipped: number;
  topRejectionReasons: string[];
  errors: string[];
}

export type ProfileScanMetricsMap = Record<ScannerProfileKey, ProfileScanMetrics>;

export interface SkippedCandidateRecord {
  canonicalAssetId: string;
  profile: ScannerProfileKey;
  reason: 'QUEUE_ROTATION_WAITING' | 'QUOTA_FULL' | 'DEDUPED_ACROSS_PROFILES';
  detail: string;
}

export interface ProfileQueues {
  major: AutomatedCandidateDescriptor[];
  midCap: AutomatedCandidateDescriptor[];
  microCap: AutomatedCandidateDescriptor[];
}

export interface AutomatedCandidateUniverseResult {
  discoveryId: string;
  profile: ScanProfileMode;
  configHash: string;
  selectedExchanges: ExchangeId[];
  minExchangeListings: number;
  minMarketCapUsd: number;
  maxMarketCapUsd: number;
  maxAssetsPerScan: number;
  profileA: ProfileASummary;
  profileB: ProfileBSummary;
  profileMidCap?: ProfileTierSummary;
  profileMicroCap?: ProfileTierSummary;
  profileQueues?: ProfileQueues;
  profileQueueCounts?: ProfileQueueCounts;
  profileDiscoveryErrors?: Partial<Record<ScannerProfileKey, string[]>>;
  profileTopRejections?: Partial<Record<ScannerProfileKey, string[]>>;
  coingeckoPagesFetched?: number;
  unverifiedMcapCount?: number;
  tickerCollisionCount?: number;
  rejectionCodeCounts?: Partial<Record<MarketQualityRejectionCode, number>>;
  rankingWeights?: CoinRankingWeights;
  totalEligibleBeforeCap: number;
  eligibleCandidates: AutomatedCandidateDescriptor[];
  rejectedCandidates: AutomatedCandidateDescriptor[];
  excludedSample: Array<{
    symbol: string;
    name: string;
    category: string;
    reasons: string[];
  }>;
  providerErrors: string[];
  startedAt: string;
  completedAt: string;
  signal_approved: false;
  execution_enabled: false;
}

/* ============================================================
 * PHASE E: END-TO-END AUTOMATED SIGNAL PIPELINE
 * ============================================================ */

export type PipelineCandidateOutcome = 'QUALIFIED_RESEARCH_CANDIDATE' | 'REJECTED' | 'BLOCKED';

export interface PipelineStageCheck {
  stage: number;
  id: string;
  name: string;
  status: CheckStatus;
  summary: string;
}

export interface AutomatedPipelineCandidateResult {
  canonicalAssetId: string;
  assetName: string;
  profiles: CandidateProfileTag[];
  timeframe: PrimaryTimeframe;
  analysisExchange: ExchangeId;
  analysisSymbol: string;
  preferredExchange: ExchangeId | null;
  preferredSymbol: string | null;
  candidateDirection: CandidateDirection;
  overallOutcome: PipelineCandidateOutcome;
  stages: PipelineStageCheck[];
  dataQualityStatus: CheckStatus;
  strategyStatus: CheckStatus;
  longConditionsPassed: number;
  shortConditionsPassed: number;
  retestObserved: boolean;
  mtfStatus: MtfConfirmationResult['status'];
  mtfCheckStatus: CheckStatus;
  venueSelectionStatus: CheckStatus;
  eligibleVenueCount: number;
  liquidityStatus: CheckStatus;
  fundingStatus: CheckStatus;
  setupStatus: CheckStatus;
  confluenceStatus: CheckStatus;
  confluenceAligned: number;
  verifierStatus: CheckStatus;
  verificationId: string;
  referenceEntry: number | null;
  stopLossReference: number | null;
  targetReference: number | null;
  riskRewardRatio: number | null;
  spreadBps: number | null;
  estimatedSlippageBps: number | null;
  adverseFundingCostBps: number | null;
  blockingReasons: string[];
  rejectionReasons: string[];
  strategyEvaluation: StrategyEvaluationResult;
  marketRegime?: MarketRegimeAssessment;
  hierarchicalRegime?: HierarchicalMarketRegimeResult;
  trendArchitecture?: TrendArchitectureAssessment;
  liquidityIntelligence?: LiquidityIntelligenceResult;
  mtfLiquidity?: MtfLiquidityAlignmentResult;
  entryPrecision?: EntryPrecisionResult;
  earlySetup?: EarlySetupDetectionResult;
  bestVenue: BestVenueSelectionResult | null;
  riskPlan?: MultiTargetRiskPlan;
  correlation?: CorrelationFilterResult;
  btcDependency?: BtcDependencyResult;
  reversalIntelligence?: ReversalIntelligenceResult;
  strategyCoordination?: StrategyCoordinationResult;
  verification: IndependentVerificationResult;
  evaluatedAt: string;
  signal_approved: false;
  execution_enabled: false;
}

export interface AutomatedPipelineRunResult {
  pipelineRunId: string;
  discoveryId: string;
  profile: ScanProfileMode;
  timeframe: PrimaryTimeframe;
  configVersion: number;
  configHash: string;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  profileAEligible: number;
  profileBEligible: number;
  profileMidCapEligible?: number;
  profileMicroCapEligible?: number;
  profileMetrics?: ProfileScanMetricsMap;
  queuesWaiting?: ProfileQueueCounts;
  skippedCandidates?: SkippedCandidateRecord[];
  rotationCursors?: ProfileQueueCounts;
  evaluationConcurrency?: number;
  allThreeProfilesScanned?: boolean;
  evaluatedCount: number;
  qualifiedCount: number;
  rejectedCount: number;
  blockedCount: number;
  noValidSignalNotice: string | null;
  candidates: AutomatedPipelineCandidateResult[];
  providerErrors: string[];
  publication?: SignalPublicationBatchResult;
  signal_approved: false;
  execution_enabled: false;
}

/* ============================================================
 * PHASE F: UPGRADED DETERMINISTIC ENTRY / SL / TARGET 1-2-3 ENGINE
 * ============================================================ */

export type RiskTargetBasis =
  | 'STRUCTURAL_CONFLUENCE'
  | 'STRUCTURAL_SWING'
  | 'STRUCTURAL_LIQUIDITY_POOL'
  | 'STRUCTURAL_FVG'
  | 'MEASURED_SWING_EXTENSION'
  | 'RISK_MULTIPLE_PROJECTION';

export interface MultiTargetLevel {
  level: 'T1' | 'T2' | 'T3';
  label: string;
  price: number;
  rrMultiple: number;
  distancePct: number;
  basis: RiskTargetBasis;
  structuralRef: string | null;
  verified: boolean;
}

export interface MultiTargetRiskChecks {
  entryZone: CheckStatus;
  entryDeviation: CheckStatus;
  stopGeometry: CheckStatus;
  stopDistance: CheckStatus;
  targetLadder: CheckStatus;
  riskReward: CheckStatus;
}

export interface PositionSizingPlan {
  accountCapitalUsdt: number;
  riskPerTradePct: number;
  riskAmountUsdt: number;
  recommendedPositionUsdt: number;
  recommendedBaseQty: number;
  effectiveLeverage: number;
  portfolioExposureAfterPct: number;
  maxPortfolioExposurePct: number;
  withinExposureCap: boolean;
  activeSignalsCount: number;
  maxConcurrentSignals: number;
  /** Optional Phase 2B risk-hardening metadata */
  availableMarginUsdt?: number;
  requiredMarginUsdt?: number;
  maxLeverage?: number;
  estimatedExecutionCostUsdt?: number;
  estimatedPriceLossUsdt?: number;
  totalEstimatedStopRiskUsdt?: number;
  sizingStatus?: 'PASS' | 'FAIL' | 'BLOCKED';
  costInputsComplete?: boolean;
  feeBpsPerSide?: number | null;
  spreadBps?: number | null;
  slippageBps?: number | null;
  roundTripCostBps?: number | null;
  estimatedLiquidationPrice?: number | null;
  liquidationBufferPct?: number | null;
  liquidationBufferOk?: boolean;
  contractMultiplier?: number;
  roundedQtyStep?: number | null;
  resizedByCap?: boolean;
  resizeFactor?: number;
  blockingReasons?: string[];
  /** Phase 3B explicit unambiguous quantity-unit fields (recommendedBaseQty preserved for backward compatibility) */
  contractQty?: number;
  baseUnitQty?: number;
  quoteNotionalUsdt?: number;
  quantityUnitLabel?: 'BASE_UNITS' | 'CONTRACTS';
  fundingReserveBps?: number;
  fundingReserveUsdt?: number;
  estimatedHoldingHours?: number;
}

export interface PortfolioExposureSummary {
  accountCapitalUsdt: number;
  activeSignalsCount: number;
  maxConcurrentSignals: number;
  currentRiskExposurePct: number;
  maxPortfolioExposurePct: number;
  currentNotionalExposurePct: number;
  remainingRiskBudgetPct: number;
  canOpenNewSignal: boolean;
  blockingReasons: string[];
  maxGrossNotionalPct?: number;
  clusterRiskExposurePct?: number;
  maxClusterRiskPct?: number;
  btcEthCorrelatedCount?: number;
  maxCorrelatedPositions?: number;
  recommendedResizeFactor?: number;
}

export interface MultiTargetRiskPlan {
  direction: CandidateDirection;
  status: CheckStatus;
  validGeometry: boolean;
  referenceEntry: number | null;
  currentMarketPrice: number | null;
  entryZoneLow: number | null;
  entryZoneHigh: number | null;
  entryDeviationPct: number | null;
  maxEntryDeviationPct: number;
  entryTrigger: string | null;
  invalidationPrice: number | null;
  stopLossReference: number | null;
  stopDistancePrice: number | null;
  stopDistancePct: number | null;
  stopDistanceAtr: number | null;
  maxStopDistancePct: number;
  targets: MultiTargetLevel[];
  primaryTargetPrice: number | null;
  riskRewardRatio: number | null;
  minRiskReward: number;
  signalExpiryMinutes: number;
  expiresAt: string | null;
  checks: MultiTargetRiskChecks;
  stopPlacementBasis?: 'SWING_ATR_LIQUIDITY' | 'INFERRED_ATR';
  volatilityAdjustedStopMult?: number | null;
  structuralInvalidationRef?: string | null;
  positionSizing?: PositionSizingPlan | null;
  structuralTargetsOnly?: boolean;
  rationale: string[];
  invalidationConditions: string[];
  rejectionReasons: string[];
  blockingReasons: string[];
  evaluatedAt: string;
  signal_approved: false;
  execution_enabled: false;
}

export interface PublishedSignalResearchMeta {
  marketRegime?: MarketRegimeType;
  regimeConfidence?: number;
  hierarchicalRegimePolicy?: RegimePolicyMode;
  hierarchicalRegimeDecision?: HierarchicalRegimeDecision;
  regime15m?: MarketRegimeType;
  regime1h?: MarketRegimeType;
  regime4h?: MarketRegimeType;
  htfAlignment?: HigherTimeframeAlignment;
  strictConfirmationRequired?: boolean;
  entryPrecisionState?: EntryPrecisionState;
  earlySetupState?: EarlySetupState;
  setupQualityScore?: number;
  setupQualityGrade?: SetupQualityAssessment['grade'];
  entryStrategy?: string;
  liquiditySweepDetected?: boolean;
  stopHuntDetected?: boolean;
  orderBookBias?: OrderBookImbalanceMetrics['bias'];
  recommendedPositionUsdt?: number;
  riskPerTradePct?: number;
  instrumentVerified?: boolean;
  structuralTargetsOnly?: boolean;
  entryDeviationPct?: number | null;
  atrPct?: number | null;
  bbWidthPct?: number | null;
  visibleDepthUsdt?: number | null;
  bosConfirmed?: boolean;
  chochConfirmed?: boolean;
  lateEntryDetected?: boolean;
  /** Structural extension at publication: distance already travelled from breakout level / protective swing. */
  structurallyExtended?: boolean;
  breakoutExtensionAtr?: number | null;
  swingExtensionAtr?: number | null;
  failedBreakoutDetected?: boolean;
  failedRetestDetected?: boolean;
  opposingChochDetected?: boolean;
  structuralInvalidated?: boolean;
}

export interface EarlySetupAlertRecord {
  alertId: string;
  canonicalAssetId: string;
  exchange: ExchangeId;
  exchangeSymbol: string;
  timeframe: PrimaryTimeframe;
  direction: CandidateDirection;
  earlySetupState: EarlySetupState;
  setupQualityScore: number;
  setupQualityGrade: SetupQualityAssessment['grade'];
  explanation: string;
  triggerReasons: string[];
  missingConfirmations: string[];
  premiumDiscountZone: PremiumDiscountZone['zone'] | null;
  hierarchicalRegimeDecision: HierarchicalRegimeDecision | 'UNAVAILABLE';
  alertKind: 'EARLY_SETUP_WATCH_ONLY';
  confirmedResearchSignal: false;
  createdAt: string;
  signal_approved: false;
  execution_enabled: false;
}

/* ============================================================
 * PHASE G: SIGNAL PUBLICATION STORE & COOLDOWN / DUPLICATE PREVENTION
 * ============================================================ */

export type SignalLifecycleState =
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
  | 'CLOSED';

export interface SignalStateTransition {
  fromState: SignalLifecycleState | null;
  toState: SignalLifecycleState;
  at: string;
  reason: string;
  observedPrice?: number | null;
  candleTime?: number | null;
}

export interface PublishedResearchSignal {
  signalId: string;
  pipelineRunId: string;
  verificationId: string;
  configVersion: number;
  configHash: string;
  canonicalAssetId: string;
  assetName: string;
  profiles: CandidateProfileTag[];
  preferredExchange: ExchangeId;
  preferredSymbol: string;
  timeframe: PrimaryTimeframe;
  direction: 'LONG' | 'SHORT';
  state: SignalLifecycleState;
  publishedAt: string;
  expiresAt: string;
  cooldownUntil: string;
  updatedAt: string;
  referenceEntry: number;
  entryZoneLow: number;
  entryZoneHigh: number;
  entryTrigger: string;
  invalidationPrice: number;
  stopLossReference: number;
  stopDistancePct: number;
  targets: MultiTargetLevel[];
  primaryTargetPrice: number;
  riskRewardRatio: number;
  spreadBps: number | null;
  estimatedSlippageBps: number | null;
  adverseFundingCostBps: number | null;
  mtfStatus: MtfConfirmationResult['status'];
  confluenceAligned: number;
  retestObserved: boolean;
  rationale: string[];
  invalidationConditions: string[];
  stateHistory: SignalStateTransition[];
  entryObservedAt?: string | null;
  entryObservedPrice?: number | null;
  lastMonitoredAt?: string | null;
  lastEvaluatedCandleTime?: number | null;
  highestObservedPrice?: number | null;
  lowestObservedPrice?: number | null;
  targetsObserved?: Array<'T1' | 'T2' | 'T3'>;
  resolvedOutcome?: SignalResolvedOutcome | null;
  researchMeta?: PublishedSignalResearchMeta;
  disclaimer: string;
  signal_approved: false;
  execution_enabled: false;
}

export type SignalResolvedOutcome =
  | 'TARGET_3'
  | 'TARGET_2_PARTIAL_STOP'
  | 'TARGET_1_PARTIAL_STOP'
  | 'STOP_LOSS'
  | 'INVALIDATED'
  | 'EXPIRED'
  | 'AMBIGUOUS'
  | 'MANUAL_CLOSED';

export type SignalPublicationDecisionOutcome =
  | 'PUBLISHED'
  | 'SUPPRESSED_DUPLICATE_ACTIVE'
  | 'SUPPRESSED_COOLDOWN'
  | 'SUPPRESSED_OPPOSITE_CONFLICT'
  | 'REJECTED_NOT_QUALIFIED'
  | 'NO_VALID_SIGNAL';

export interface SignalPublicationAuditRecord {
  auditId: string;
  pipelineRunId: string;
  recordedAt: string;
  outcome: SignalPublicationDecisionOutcome;
  canonicalAssetId: string | null;
  direction: CandidateDirection;
  timeframe: PrimaryTimeframe;
  preferredExchange: ExchangeId | null;
  signalId: string | null;
  conflictingSignalId: string | null;
  cooldownUntil: string | null;
  reason: string;
  signal_approved: false;
  execution_enabled: false;
}

export interface SignalPublicationBatchResult {
  pipelineRunId: string;
  processedAt: string;
  publishedCount: number;
  suppressedDuplicateCount: number;
  suppressedCooldownCount: number;
  suppressedConflictCount: number;
  rejectedNotQualifiedCount: number;
  expiredCount: number;
  publishedSignals: PublishedResearchSignal[];
  auditRecords: SignalPublicationAuditRecord[];
  noValidSignalRecord: SignalPublicationAuditRecord | null;
  signal_approved: false;
  execution_enabled: false;
}

export interface ActiveSignalCooldown {
  canonicalAssetId: string;
  timeframe: PrimaryTimeframe;
  direction: 'LONG' | 'SHORT';
  signalId: string;
  cooldownUntil: string;
  remainingSec: number;
}

export interface SignalStoreSummary {
  totalSignals: number;
  activeSignalsCount: number;
  expiredSignalsCount: number;
  closedSignalsCount: number;
  activeCooldownsCount: number;
  noValidSignalAuditsCount: number;
  lastPublishedAt: string | null;
  storageType: 'SERVER_PERSISTENT';
  signal_approved: false;
  execution_enabled: false;
}

/* ============================================================
 * PHASE H: 11-STATE SIGNAL LIFECYCLE MONITORING WORKER
 * ============================================================ */

export interface LifecycleTransitionEvent {
  signalId: string;
  canonicalAssetId: string;
  preferredExchange: ExchangeId;
  preferredSymbol: string;
  timeframe: PrimaryTimeframe;
  direction: 'LONG' | 'SHORT';
  eventType: SignalAlertEventType;
  fromState: SignalLifecycleState;
  toState: SignalLifecycleState;
  at: string;
  observedPrice: number | null;
  candleTime: number | null;
  reason: string;
}

export interface SignalLifecycleCheckItem {
  signalId: string;
  canonicalAssetId: string;
  preferredExchange: ExchangeId;
  preferredSymbol: string;
  timeframe: PrimaryTimeframe;
  direction: 'LONG' | 'SHORT';
  previousState: SignalLifecycleState;
  newState: SignalLifecycleState;
  transitioned: boolean;
  transitionsApplied: number;
  candlesProcessed: number;
  events: LifecycleTransitionEvent[];
  providerError: string | null;
  checkedAt: string;
}

export interface LifecycleMonitorRunResult {
  monitorRunId: string;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  signalsChecked: number;
  transitionsCount: number;
  ambiguousCount: number;
  expiredCount: number;
  providerErrors: string[];
  results: SignalLifecycleCheckItem[];
  events: LifecycleTransitionEvent[];
  summary: SignalStoreSummary;
  signal_approved: false;
  execution_enabled: false;
}

/* ============================================================
 * PHASE I: 9-EVENT AUTOMATED SIGNAL TELEGRAM NOTIFIER
 * ============================================================ */

export type SignalNotificationDeliveryStatus =
  | 'DELIVERED'
  | 'LOGGED_TELEGRAM_OFF'
  | 'SUPPRESSED_DUPLICATE'
  | 'SKIPPED_EVENT_DISABLED'
  | 'DISABLED_NO_CREDENTIALS'
  | 'FAILED';

export interface SignalNotificationRecord {
  notificationId: string;
  eventType: SignalAlertEventType;
  dedupeKey: string;
  signalId: string | null;
  canonicalAssetId: string | null;
  exchange: ExchangeId | null;
  exchangeSymbol: string | null;
  timeframe: PrimaryTimeframe | null;
  direction: 'LONG' | 'SHORT' | null;
  fromState: SignalLifecycleState | null;
  toState: SignalLifecycleState | null;
  message: string;
  hasChartPhoto?: boolean;
  visualEventKind?: TelegramVisualEventKind | null;
  photoFallbackUsed?: boolean;
  observedPrice?: number | null;
  realizedR?: number | null;
  targetKind?: 'CHANNEL' | 'GROUP' | 'DIRECT_BOT_CHAT' | 'UNCONFIGURED';
  deliveryChannel: 'TELEGRAM' | 'INTERNAL_LOG';
  deliveryStatus: SignalNotificationDeliveryStatus;
  attempts: number;
  createdAt: string;
  lastAttemptAt: string | null;
  lastError: string | null;
  isTest: boolean;
  researchOnly: true;
  signal_approved: false;
  execution_enabled: false;
}

export interface SignalNotificationsSummary {
  total: number;
  delivered: number;
  loggedTelegramOff: number;
  suppressedDuplicate: number;
  skippedEventDisabled: number;
  disabledNoCredentials: number;
  failed: number;
  byEventType: Record<SignalAlertEventType, number>;
  lastNotificationAt: string | null;
  storageType: 'SERVER_PERSISTENT';
}

export interface SignalNotificationsResponse {
  notifications: SignalNotificationRecord[];
  summary: SignalNotificationsSummary;
  telegramConfigured: boolean;
  telegramTargetKind?: 'CHANNEL' | 'GROUP' | 'DIRECT_BOT_CHAT' | 'UNCONFIGURED';
  telegramTargetEnvVar?: 'TELEGRAM_CHANNEL_ID' | 'TELEGRAM_CHAT_ID' | null;
  telegramTargetMasked?: string | null;
  telegramEnabled: boolean;
  duplicateSuppression: boolean;
  alertEvents: Record<SignalAlertEventType, boolean>;
  signal_approved: false;
  execution_enabled: false;
}

/* ============================================================
 * PHASE J: SEGREGATED AUTOMATED SIGNAL PERFORMANCE TRACKING
 * ============================================================ */

export interface SignalPerformanceGroupRow {
  key: string;
  totalPublished: number;
  triggeredCount: number;
  activeCount: number;
  resolvedDecisiveCount: number;
  target3Count: number;
  target2PartialStopCount: number;
  target1PartialStopCount: number;
  pureStopLossCount: number;
  ambiguousCount: number;
  expiredCount: number;
  invalidatedCount: number;
  manualClosedCount: number;
  t1ObservedCount: number;
  t2ObservedCount: number;
  t3ObservedCount: number;
  targetReachedBeforeStopPct: number | null;
  avgConservativeR: number | null;
  avgMfeR: number | null;
  avgMaeR: number | null;
  sampleSufficiency?: 'SUFFICIENT' | 'INSUFFICIENT_SAMPLE';
  minRecommendedSample?: number;
}

export interface AutomatedSignalPerformanceSummary {
  totalPublished: number;
  activeCount: number;
  preEntryWaitingCount: number;
  triggeredCount: number;
  entryTriggerRatePct: number | null;
  resolvedDecisiveCount: number;
  target3Count: number;
  target2PartialStopCount: number;
  target1PartialStopCount: number;
  pureStopLossCount: number;
  ambiguousCount: number;
  expiredCount: number;
  invalidatedCount: number;
  manualClosedCount: number;
  t1ObservedCount: number;
  t2ObservedCount: number;
  t3ObservedCount: number;
  t1HitRateOfTriggeredPct: number | null;
  t2HitRateOfTriggeredPct: number | null;
  t3HitRateOfTriggeredPct: number | null;
  targetReachedBeforeStopPct: number | null;
  pureStopLossRatePct: number | null;
  ambiguousRateOfTriggeredPct: number | null;
  totalConservativeR: number | null;
  avgConservativeR: number | null;
  profitFactorR: number | null;
  avgPlannedRR: number | null;
  avgMfeR: number | null;
  avgMaeR: number | null;
  avgSpreadBps: number | null;
  avgSlippageBps: number | null;
  avgAdverseFundingBps: number | null;
}

export interface ConditionPerformanceInsight {
  dimension: 'REGIME' | 'HTF_ALIGNMENT' | 'REGIME_POLICY' | 'STRATEGY' | 'EXCHANGE' | 'TIMEFRAME' | 'DIRECTION' | 'COIN_TIER';
  key: string;
  resolvedDecisiveCount: number;
  avgConservativeR: number | null;
  targetReachedBeforeStopPct: number | null;
  rating: 'STRONGEST' | 'WEAKEST';
  sampleSufficiency?: 'SUFFICIENT' | 'INSUFFICIENT_SAMPLE';
  minRecommendedSample?: number;
}

export interface AutomatedSignalPerformanceReport {
  datasetType: 'AUTOMATED_RESEARCH_SIGNALS_ONLY';
  segregatedFromPaperAndBacktest: true;
  methodologyNote: string;
  computedAt: string;
  filtersApplied: {
    profile: CandidateProfileTag | null;
    direction: 'LONG' | 'SHORT' | null;
    timeframe: PrimaryTimeframe | null;
    exchange: ExchangeId | null;
  };
  summary: AutomatedSignalPerformanceSummary;
  byState: Record<SignalLifecycleState, number>;
  byDirection: SignalPerformanceGroupRow[];
  byExchange: SignalPerformanceGroupRow[];
  byTimeframe: SignalPerformanceGroupRow[];
  byProfile: SignalPerformanceGroupRow[];
  byRegime?: SignalPerformanceGroupRow[];
  byHierarchicalRegime?: SignalPerformanceGroupRow[];
  byRegimePolicy?: SignalPerformanceGroupRow[];
  byHigherTimeframeAlignment?: SignalPerformanceGroupRow[];
  byEntryStrategy?: SignalPerformanceGroupRow[];
  byCoinCapTier?: SignalPerformanceGroupRow[];
  strongestConditions?: ConditionPerformanceInsight[];
  weakestConditions?: ConditionPerformanceInsight[];
  datasetIsolation?: {
    optimizationScope: 'HISTORICAL_IN_SAMPLE_ONLY';
    validationScope: 'LIVE_PUBLISHED_AUTOMATED_SIGNALS_ONLY';
    sharedDatasetOptimizationBlocked: true;
    notes: string;
  };
  signal_approved: false;
  execution_enabled: false;
}

/* ============================================================
 * TELEGRAM SIGNAL PERFORMANCE SCORECARD WIDGET
 * ============================================================ */

export type TelegramScorecardScope = 'ALL_AUTOMATED' | 'TELEGRAM_DELIVERED';

export interface TelegramScorecardClosedEntry {
  signalId: string;
  canonicalAssetId: string;
  direction: 'LONG' | 'SHORT';
  timeframe: PrimaryTimeframe;
  preferredExchange: ExchangeId;
  preferredSymbol: string;
  outcome: 'TARGET_3' | 'TARGET_2_PARTIAL_STOP' | 'TARGET_1_PARTIAL_STOP' | 'STOP_LOSS';
  highestTargetHit: 'T3' | 'T2' | 'T1' | 'NONE';
  plannedRR: number;
  achievedTargetRR: number;
  realizedR: number;
  realizedPnlPct: number;
  benchmarkPnlUsdt: number;
  stopDistancePct: number;
  telegramDelivered: boolean;
  publishedAt: string;
  closedAt: string;
}

export interface TelegramScorecardEquityPoint {
  index: number;
  signalId: string;
  asset: string;
  closedAt: string;
  signalR: number;
  cumulativeR: number;
  cumulativePnlPct: number;
  cumulativeBenchmarkUsdt: number;
}

export interface TelegramSignalScorecardReport {
  datasetType: 'TELEGRAM_AUTOMATED_SIGNAL_SCORECARD';
  segregatedFromPaperAndBacktest: true;
  scope: TelegramScorecardScope;
  riskPerSignalUsdt: number;
  computedAt: string;
  filtersApplied: {
    profile: CandidateProfileTag | null;
    direction: 'LONG' | 'SHORT' | null;
    timeframe: PrimaryTimeframe | null;
    exchange: ExchangeId | null;
  };
  telegramCoverage: {
    totalPublishedInScope: number;
    telegramDeliveredSignalsCount: number;
    telegramDeliveredClosedCount: number;
    channelConfigured: boolean;
    targetKind: 'CHANNEL' | 'GROUP' | 'DIRECT_BOT_CHAT' | 'UNCONFIGURED';
  };
  headline: {
    /** % of cleanly closed decisive signals hitting >= T1 before Stop-Loss */
    hitRatePct: number | null;
    /** % of cleanly closed decisive signals finishing with net positive R (> 0) */
    netPositiveRatePct: number | null;
    /** % of cleanly closed decisive signals reaching full T3 */
    fullT3RatePct: number | null;
    /** % of cleanly closed decisive signals hitting pure Stop-Loss */
    stopLossRatePct: number | null;
    /** Mean achieved peak target R:R on target-hitting closed signals (e.g. 2.15R achieved vs 3.00R planned) */
    avgAchievedTargetRR: number | null;
    /** Mean conservative realized R across all closed decisive signals (expectancy per signal) */
    avgRealizedR: number | null;
    /** Mean planned R:R across closed decisive signals */
    avgPlannedRR: number | null;
    /** Total net R-multiples across all closed decisive automated targets */
    totalPnlR: number | null;
    /** Total unleveraged (1x) price-return PnL % across all closed decisive automated targets */
    totalPnlPct: number | null;
    /** Total simulated benchmark PnL in USDT at configured riskPerSignalUsdt (research-only benchmark) */
    totalBenchmarkPnlUsdt: number | null;
    grossProfitR: number | null;
    grossLossR: number | null;
    profitFactorR: number | null;
    bestSignalR: number | null;
    worstSignalR: number | null;
  };
  counts: {
    totalSignals: number;
    activeSignals: number;
    closedDecisiveTotal: number;
    targetHitTotal: number;
    target3Hits: number;
    target2PartialHits: number;
    target1PartialHits: number;
    pureStopLosses: number;
    excludedNonDecisive: number;
    ambiguous: number;
    expired: number;
    invalidated: number;
    manualClosed: number;
  };
  equityCurve: TelegramScorecardEquityPoint[];
  recentClosedSignals: TelegramScorecardClosedEntry[];
  methodologyNote: string;
  signal_approved: false;
  execution_enabled: false;
}

/* ============================================================
 * AUTOMATED DAILY / WEEKLY TELEGRAM PERFORMANCE DIGEST
 * ============================================================ */

export type DigestPeriod = 'DAILY' | 'WEEKLY';

export interface DigestScheduleState {
  lastDailySentDateUtc: string | null;
  lastDailySentAt: string | null;
  lastDailyNotificationId: string | null;
  lastWeeklySentWeekUtc: string | null;
  lastWeeklySentAt: string | null;
  lastWeeklyNotificationId: string | null;
}

export interface PerformanceDigestReport {
  period: DigestPeriod;
  periodKey: string;
  periodLabel: string;
  windowStartIso: string;
  windowEndIso: string;
  scope: TelegramScorecardScope;
  riskPerSignalUsdt: number;
  periodScorecard: TelegramSignalScorecardReport;
  allTimeScorecard: TelegramSignalScorecardReport;
  publishedInWindowCount: number;
  triggeredInWindowCount: number;
  captionHtml: string;
  scheduleState: DigestScheduleState;
  scheduleConfig: AutoSignalDigestConfig;
  telegramConfigured: boolean;
  telegramTargetKind: 'CHANNEL' | 'GROUP' | 'DIRECT_BOT_CHAT' | 'UNCONFIGURED';
  signal_approved: false;
  execution_enabled: false;
}

export interface DigestDispatchResult {
  record: SignalNotificationRecord;
  digest: PerformanceDigestReport;
  scheduleState: DigestScheduleState;
  signal_approved: false;
  execution_enabled: false;
}

export interface SignalReplayMarker {
  id: string;
  kind: 'PUBLISHED' | 'ENTRY' | 'T1' | 'T2' | 'T3' | 'STOP_LOSS' | 'OUTCOME';
  label: string;
  timestampIso: string;
  timestampMs: number;
  price: number | null;
  candleIndex: number | null;
  tone: 'teal' | 'emerald' | 'sky' | 'rose' | 'amber' | 'slate';
}

export interface SignalReplayReport {
  signal: PublishedResearchSignal;
  candles: OhlcvCandle[];
  markers: SignalReplayMarker[];
  candlesSource: 'LIVE_EXCHANGE' | 'HISTORICAL_CACHE' | 'UNAVAILABLE';
  realizedR: number | null;
  achievedTargetRR: number | null;
  fetchedAt: string;
  signal_approved: false;
  execution_enabled: false;
}

/* ============================================================
 * PHASE 3: HISTORICAL SIGNAL QUALITY AUDIT & LOSS PREVENTION
 * ============================================================ */

export type SignalLossCauseLabel =
  | 'HIGHER_TIMEFRAME_CONFLICT'
  | 'REGIME_TRANSITION'
  | 'LATE_ENTRY'
  | 'FAILED_BREAKOUT'
  | 'FAILED_RETEST'
  | 'LIQUIDITY_REVERSAL'
  | 'HIGH_VOLATILITY'
  | 'POOR_LIQUIDITY'
  | 'EXCESSIVE_SLIPPAGE'
  | 'ADVERSE_FUNDING'
  | 'STRUCTURAL_INVALIDATION'
  | 'UNCLASSIFIED';

export type SignalAuditOutcomeBucket =
  | 'ALL'
  | 'WINNING_TARGETS'
  | 'STOP_LOSS'
  | 'INVALIDATED'
  | 'EXPIRED'
  | 'AMBIGUOUS'
  | 'ACTIVE_OR_OTHER';

export type SignalAuditEntryTriggerStatus =
  | 'TRIGGERED'
  | 'EXPIRED_UNTRIGGERED'
  | 'INVALIDATED_PRE_ENTRY'
  | 'PENDING_TRIGGER';

export interface SignalLossCauseEvidence {
  cause: SignalLossCauseLabel;
  summary: string;
  evidence: string[];
}

export interface SignalAuditRecord {
  signalId: string;
  pipelineRunId: string;
  generationTimestamp: string;
  exchange: ExchangeId;
  symbol: string;
  canonicalAssetId: string;
  profiles: CandidateProfileTag[];
  direction: 'LONG' | 'SHORT';
  primaryTimeframe: PrimaryTimeframe;
  regime15m: MarketRegimeType | 'UNAVAILABLE';
  regime1h: MarketRegimeType | 'UNAVAILABLE';
  regime4h: MarketRegimeType | 'UNAVAILABLE';
  marketRegimeAtGeneration: MarketRegimeType | 'UNAVAILABLE';
  hierarchicalRegimeDecision: HierarchicalRegimeDecision | 'UNAVAILABLE';
  mtfAlignment: MtfConfirmationResult['status'];
  htfAlignment: HigherTimeframeAlignment | 'UNAVAILABLE';
  bosChochState: string;
  liquiditySweepStatus: 'DETECTED' | 'NONE_DETECTED' | 'STOP_HUNT_DETECTED' | 'UNAVAILABLE';
  entryZone: {
    low: number;
    high: number;
    referenceEntry: number;
  };
  entryTrigger: string;
  entryTriggerStatus: SignalAuditEntryTriggerStatus;
  stopLoss: number;
  invalidationPrice: number;
  stopDistancePct: number;
  targets: MultiTargetLevel[];
  primaryTargetPrice: number;
  targetsObserved: Array<'T1' | 'T2' | 'T3'>;
  plannedRiskReward: number;
  achievedTargetRR: number | null;
  realizedR: number | null;
  plannedEntryDeviationPct: number | null;
  observedFillDeviationPct: number | null;
  spreadBps: number | null;
  slippageBps: number | null;
  fundingBps: number | null;
  visibleDepthUsdt: number | null;
  verificationId: string;
  verificationResult: 'PASS' | 'LEGACY_VERIFIED_OR_UNRECORDED';
  entryObservedAt: string | null;
  entryObservedPrice: number | null;
  exitOutcome: SignalResolvedOutcome | null;
  lifecycleState: SignalLifecycleState;
  exitObservedAt: string | null;
  exitObservedPrice: number | null;
  maeR: number | null;
  mfeR: number | null;
  outcomeBucket: Exclude<SignalAuditOutcomeBucket, 'ALL'>;
  strategyKey: string;
  regimeKey: string;
  lossCauses: SignalLossCauseLabel[];
  lossCauseEvidence: SignalLossCauseEvidence[];
  evidenceCompleteness: 'FULL_TELEMETRY' | 'PARTIAL_TELEMETRY' | 'LEGACY_MINIMAL';
  auditNotes: string[];
  isValidationOnly: true;
  signal_approved: false;
  execution_enabled: false;
}

export interface LossCauseBreakdownRow {
  cause: SignalLossCauseLabel;
  count: number;
  pctOfAuditedLosses: number | null;
  avgMaeR: number | null;
  avgMfeR: number | null;
  avgConservativeR: number | null;
  exampleAssets: string[];
  evidenceCriteria: string;
}

export interface SignalAuditDatasetValidationInfo {
  validationCohortLabel: string;
  totalInputSignals: number;
  optimizationExcludedCount: number;
  overlapSignalIds: string[];
  validationSignalCount: number;
  splitMode: 'ISOLATED_LIVE_PUBLISHED_COHORT' | 'EXPLICIT_HOLDOUT_SPLIT';
  sharedDatasetOptimizationBlocked: true;
  notes: string;
}

export interface SignalQualityAuditReport {
  datasetType: 'HISTORICAL_SIGNAL_QUALITY_AUDIT';
  segregatedFromOptimization: true;
  computedAt: string;
  filtersApplied: {
    outcomeBucket: SignalAuditOutcomeBucket;
    lossCause: SignalLossCauseLabel | null;
    profile: CandidateProfileTag | null;
    direction: 'LONG' | 'SHORT' | null;
    timeframe: PrimaryTimeframe | null;
    exchange: ExchangeId | null;
    search: string | null;
  };
  counts: {
    totalPublished: number;
    winningResolvedTargets: number;
    stopLossOutcomes: number;
    invalidatedSignals: number;
    expiredSignals: number;
    ambiguousSignals: number;
    activeOrOtherSignals: number;
    triggeredSignals: number;
    filteredReturnedCount: number;
  };
  summary: {
    decisiveWinRatePct: number | null;
    stopLossRatePct: number | null;
    avgRealizedR: number | null;
    totalRealizedR: number | null;
    avgPlannedRR: number | null;
    avgMaeR: number | null;
    avgMfeR: number | null;
    avgSpreadBps: number | null;
    avgSlippageBps: number | null;
    avgFundingBps: number | null;
    unclassifiedLossRatePct: number | null;
  };
  lossCauseBreakdown: LossCauseBreakdownRow[];
  byRegime: SignalPerformanceGroupRow[];
  byExchange: SignalPerformanceGroupRow[];
  byTimeframe: SignalPerformanceGroupRow[];
  byStrategy: SignalPerformanceGroupRow[];
  records: SignalAuditRecord[];
  datasetValidation: SignalAuditDatasetValidationInfo;
  methodologyNote: string;
  signal_approved: false;
  execution_enabled: false;
}

// ============================================================
// Phase 3 — Dedicated Stop-Loss Failure Analysis Types
// ============================================================

export type SlFailureCategory =
  | 'TIGHT_STOP_DISTANCE'
  | 'LIQUIDITY_SWEEP'
  | 'INCORRECT_MARKET_STRUCTURE'
  | 'LATE_ENTRY'
  | 'WRONG_MARKET_REGIME'
  | 'VOLATILITY_SHOCK'
  | 'EXECUTION_COST'
  | 'MARKET_DATA_ISSUE';

export interface SlFailureCategoryStats {
  category: SlFailureCategory;
  count: number;
  shareOfLossesPct: number | null;
  avgMaeR: number | null;
  avgMfeR: number | null;
  avgStopDistanceAtr: number | null;
  netExpectancyR: number | null;
  totalRealizedR: number;
  sampleSignalIds: string[];
}

export interface SlFailureDimensionRow {
  key: string;
  triggeredCount: number;
  stopLossCount: number;
  stopOutFrequencyPct: number | null;
  winCount: number;
  netExpectancyR: number | null;
  avgStopDistanceAtr: number | null;
  avgMaeR: number | null;
  avgMfeR: number | null;
  topFailureCategory: SlFailureCategory | null;
}

export interface SlFailureSignalItem {
  signalId: string;
  canonicalAssetId: string;
  exchange: ExchangeId;
  timeframe: PrimaryTimeframe;
  direction: CandidateDirection;
  regimeAtEntry: string;
  stopDistanceAtr: number | null;
  stopDistancePct: number;
  maeR: number | null;
  mfeR: number | null;
  realizedR: number | null;
  executionCostBps: number | null;
  categories: SlFailureCategory[];
  evidence: string[];
}

export interface SlFailureAnalysisReport {
  generatedAt: string;
  totalEvaluatedSignals: number;
  triggeredSignalsCount: number;
  stopLossCount: number;
  stopOutFrequencyPct: number | null;
  avgStopDistanceAtr: number | null;
  avgMaeR: number | null;
  avgMfeR: number | null;
  netExpectancyR: number | null;
  categories: SlFailureCategoryStats[];
  byCoin: SlFailureDimensionRow[];
  byExchange: SlFailureDimensionRow[];
  byTimeframe: SlFailureDimensionRow[];
  byRegime: SlFailureDimensionRow[];
  stopLossRecords: SlFailureSignalItem[];
  recommendations: string[];
  autoWidenStopsApplied: false;
  requiresOutOfSampleEvidence: true;
  signal_approved: false;
  execution_enabled: false;
}

// ============================================================
// Phase 4 — Exchange-Specific Execution Simulator Types
// ============================================================

export interface SimulatedOrderRequest {
  exchange: ExchangeId;
  exchangeSymbol: string;
  side: 'LONG' | 'SHORT';
  orderType: 'MARKET' | 'LIMIT';
  requestedPrice: number;
  requestedBaseQty: number;
  orderBook: OrderBookSnapshot;
  contract: NormalizedContract;
  leverage?: number;
  maxLeverage?: number;
  feeBps?: number;
  slippageBps?: number;
}

export interface SimulatedOrderResult {
  accepted: boolean;
  exchange: ExchangeId;
  exchangeSymbol: string;
  side: 'LONG' | 'SHORT';
  orderType: 'MARKET' | 'LIMIT';
  normalizedPrice: number | null;
  normalizedBaseQty: number | null;
  notionalUsdt: number | null;
  estimatedFillPrice: number | null;
  spreadBps: number | null;
  estimatedSlippageBps: number | null;
  estimatedFeeUsdt: number | null;
  liquiditySufficient: boolean;
  rejectionReasons: string[];
  execution_enabled: false;
  signal_approved: false;
}

// ============================================================
// Phase 6 — Modular Strategies & Regime Meta-Strategy Selector
// ============================================================

export type ModularStrategyId =
  | 'TREND_CONTINUATION'
  | 'PULLBACK'
  | 'LIQUIDITY_SWEEP_REVERSAL'
  | 'BREAKOUT_RETEST'
  | 'MEAN_REVERSION';

export type ModularStrategyFamily =
  | 'CONTINUATION'
  | 'PULLBACK'
  | 'BREAKOUT'
  | 'REVERSAL'
  | 'MEAN_REVERSION';

export type SnapshotDataCompleteness =
  | 'FULL_MULTI_SOURCE'
  | 'PARTIAL_OHLCV_PLUS_HTF'
  | 'PARTIAL_OHLCV_ONLY'
  | 'INCOMPLETE';

export interface ModularStrategyEvaluation {
  strategyId: ModularStrategyId;
  strategyFamily?: ModularStrategyFamily;
  label: string;
  triggered: boolean;
  direction: CandidateDirection | 'NONE';
  referenceEntry: number | null;
  stopLossReference: number | null;
  targetPrice: number | null;
  targetCandidates?: number[];
  riskRewardRatio: number | null;
  reasons: string[];
  blockingReasons: string[];
  passedConditions?: string[];
  failedConditions?: string[];
  blockedConditions?: string[];
  suitableRegimes: MarketRegimeType[];
  regimeSuitable?: boolean;
  evidenceTimestamps?: {
    latestClosedBarTime: number | null;
    htfClosedBarTime?: number | null;
    ltfClosedBarTime?: number | null;
  };
  invalidationCondition?: string | null;
  dataCompleteness?: SnapshotDataCompleteness;
  rsiPolicy?: {
    mode: 'NOT_REQUIRED' | 'PULLBACK_COUNTERTREND' | 'EXTREME_REVERSION' | 'EXHAUSTION_CONFIRM';
    threshold?: string;
    observedRsi?: number | null;
  };
  reversalStage?: 'NONE' | 'NO_REVERSAL' | 'UNCONFIRMED' | 'REVERSAL_WARNING' | 'REVERSAL_CONFIRMED' | 'REVERSAL_ENTRY_QUALIFIED';
  explanation?: string;
  signal_approved: false;
  execution_enabled: false;
}

export interface StrategyCoordinationResult {
  status: 'SELECTED' | 'AMBIGUOUS_CONFLICT' | 'UNCONFIRMED' | 'NO_VALID_SIGNAL';
  selectedStrategyId: ModularStrategyId | null;
  selectedEvaluation: ModularStrategyEvaluation | null;
  candidateDirection: CandidateDirection | 'NONE';
  alternativeEligibleStrategies: ModularStrategyId[];
  selectionBasis:
    | 'OOS_EXPECTANCY'
    | 'AMBIGUOUS_MULTI_STRATEGY_NO_OOS'
    | 'DETERMINISTIC_PRIORITY_AND_RR'
    | 'SINGLE_ELIGIBLE'
    | 'CONFLICT_FAIL_CLOSED'
    | 'NONE';
  conflictingDirections: boolean;
  duplicateSuppressed: boolean;
  eventDedupeKey: string | null;
  evaluations: ModularStrategyEvaluation[];
  rationale: string[];
  signal_approved: false;
  execution_enabled: false;
}

export interface StrategyFunnelCounters {
  candidatesEvaluated: number;
  dataQualityEligible: number;
  marketRegimeEligible: number;
  strategySetupDetected: number;
  entryConditionsPassed: number;
  higherTimeframePassed: number;
  liquidityPassed: number;
  instrumentVerified: number;
  portfolioExposurePassed: number;
  costAwareSizingPassed: number;
  independentVerificationPassed: number;
  finalQualified: number;
  firstBlockingCounts: Record<string, number>;
  allFailedCounts: Record<string, number>;
}

export interface StrategyDiagnosticFunnel {
  overall: StrategyFunnelCounters;
  byStrategy: Record<string, StrategyFunnelCounters>;
  byRegime: Record<string, { evaluated: number; triggered: number; qualified: number }>;
  byTimeframe: Record<string, { evaluated: number; triggered: number; qualified: number }>;
}

export interface MarketSnapshot {
  exchange: ExchangeId;
  exchangeSymbol: string;
  canonicalAssetId: string;
  timeframe: Timeframe;
  closedCandles: OhlcvCandle[];
  lowerCandles?: OhlcvCandle[];
  higherCandles?: OhlcvCandle[];
  candles15m?: OhlcvCandle[];
  candles1h?: OhlcvCandle[];
  candles4h?: OhlcvCandle[];
  funding?: {
    fundingRate?: number | null;
    fundingTimestamp?: number | null;
    nextFundingTime?: number | null;
    source?: string;
  } | null;
  orderBook?: {
    bestBid?: number | null;
    bestAsk?: number | null;
    spreadBps?: number | null;
    visibleDepthUsdt?: number | null;
    estimatedSlippageBps?: number | null;
    timestamp?: number | null;
  } | null;
  contract?: {
    contractMultiplier?: number | null;
    quantityStep?: number | null;
    minOrderQty?: number | null;
    maxOrderQty?: number | null;
    minNotional?: number | null;
    maxLeverage?: number | null;
    verified?: boolean;
    metadataVersion?: string;
  } | null;
  nowMs: number;
  dataSource: 'LIVE_EXCHANGE' | 'HISTORICAL_ARCHIVE' | 'FROZEN_SNAPSHOT';
  dataCompleteness?: SnapshotDataCompleteness;
}

export interface StrategyOosPerformanceRecord {
  strategyId: ModularStrategyId;
  regime: MarketRegimeType | 'ALL';
  oosTradeCount: number;
  oosNetExpectancyR: number | null;
  oosProfitFactor: number | null;
  oosMaxDrawdownPct: number | null;
}

export interface MetaStrategySelectionResult {
  selectedStrategyId: ModularStrategyId | null;
  regime: MarketRegimeType;
  selectionBasis: 'OOS_EXPECTANCY' | 'NO_ELIGIBLE_STRATEGY';
  minRequiredOosTrades: number;
  selectedMetrics: StrategyOosPerformanceRecord | null;
  candidatesEvaluated: Array<{
    strategyId: ModularStrategyId;
    triggered: boolean;
    direction: CandidateDirection | 'NONE';
    eligibleByRegime: boolean;
    eligibleByOosSample: boolean;
    oosTradeCount: number;
    oosNetExpectancyR: number | null;
    rejectionReason: string | null;
  }>;
  rationale: string[];
  signal_approved: false;
  execution_enabled: false;
}

/* ============================================================
 * SMART COIN DISCOVERY, MARKET QUALITY, RANKING & CORRELATION
 * ============================================================ */

export type MarketCapVerificationStatus = 'VERIFIED' | 'UNVERIFIED' | 'COLLISION';
export type MarketCapConfidence = 'HIGH' | 'MEDIUM' | 'LOW' | 'UNVERIFIED';

export interface MarketCapVerificationRecord {
  symbol: string;
  providerAssetId: string | null;
  assetName: string;
  marketCapUsd: number | null;
  marketCapRank: number | null;
  volume24hUsd: number | null;
  chainPlatform: string | null;
  contractAddress: string | null;
  status: MarketCapVerificationStatus;
  confidence: MarketCapConfidence;
  collisionDetected: boolean;
  collisionCandidates: string[];
  source: string;
  fetchedAt: string;
  ttlMs: number;
  notes: string[];
}

export type MarketQualityStatus = 'PASS' | 'WARNING' | 'BLOCKED';

export type MarketQualityRejectionCode =
  | 'CONTRACT_INACTIVE'
  | 'NOT_USDT_PERPETUAL'
  | 'CONTRACT_UNVERIFIED'
  | 'AMBIGUOUS_MAPPING'
  | 'INSUFFICIENT_EXCHANGES'
  | 'MCAP_UNVERIFIED'
  | 'MCAP_OUT_OF_RANGE'
  | 'MCAP_TICKER_COLLISION'
  | 'LOW_24H_QUOTE_VOLUME'
  | 'SPREAD_TOO_WIDE'
  | 'DEPTH_TOO_LOW'
  | 'SLIPPAGE_TOO_HIGH'
  | 'ORDER_BOOK_STALE'
  | 'ORDER_BOOK_MISSING'
  | 'ADVERSE_FUNDING_TOO_HIGH'
  | 'FUNDING_MISSING'
  | 'INSUFFICIENT_HISTORY_DAYS'
  | 'EXCLUDED_ASSET_CATEGORY'
  | 'STALE_OR_INCOMPLETE_DATA'
  | 'SUSPICIOUS_VOLUME_SPIKE'
  | 'WASH_TRADING_RISK'
  | 'EXCESSIVE_VOLATILITY';

export interface MarketQualityFilterResult {
  code: MarketQualityRejectionCode | 'OK_CHECK';
  id: string;
  label: string;
  mandatory: boolean;
  status: CheckStatus | 'WARNING';
  observedValue: string;
  threshold: string;
  source: string;
  timestamp: string;
  detail: string;
}

export interface MarketQualityThresholds {
  minVolume24hQuoteUsd: number;
  minExchangeListings: number;
  maxSpreadBps: number;
  minVisibleDepthUsdt: number;
  maxOrderBookAgeSec: number;
  maxSlippageBps: number;
  maxAdverseFundingBps: number;
  minHistoryDays: number;
  maxVolumeToMcapRatio: number;
  maxSingleBarVolumeSpikeRatio: number;
  maxDailyMoveAbsPct: number;
}

export interface MarketQualityAssessment {
  canonicalAssetId: string;
  profile: CandidateProfileTag;
  status: MarketQualityStatus;
  qualityScore: number;
  mandatoryBlocked: boolean;
  rejectionCodes: MarketQualityRejectionCode[];
  warningCodes: MarketQualityRejectionCode[];
  filters: MarketQualityFilterResult[];
  metrics: {
    volume24hQuoteUsd: number | null;
    spreadBps: number | null;
    visibleDepthUsdt: number | null;
    orderBookAgeSec: number | null;
    estimatedSlippageBps: number | null;
    fundingRateBps: number | null;
    fundingIntervalHours: number | null;
    adverseFundingBps: number | null;
    verifiedExchangeCount: number;
    historyDays: number | null;
    volumeToMcapRatio: number | null;
    volatility24hPct: number | null;
  };
  dataFreshnessMs: number | null;
  source: string;
  evaluatedAt: string;
  signal_approved: false;
  execution_enabled: false;
}

export interface CoinRankingWeights {
  liquidity: number;
  relativeVolume: number;
  volatilitySuitability: number;
  trendQuality: number;
  structureQuality: number;
  funding: number;
  exchangeCoverage: number;
  dataQuality: number;
}

export interface CoinRankingFactorBreakdown {
  key: keyof CoinRankingWeights;
  label: string;
  rawScore: number;
  weight: number;
  weightedContribution: number;
  detail: string;
}

export interface CoinRankingEntry {
  rank: number;
  canonicalAssetId: string;
  profile: CandidateProfileTag;
  totalScore: number;
  eligibleForPipeline: boolean;
  marketQualityStatus: MarketQualityStatus;
  rankingReason: string;
  breakdown: CoinRankingFactorBreakdown[];
  computedAt: string;
  signal_approved: false;
  execution_enabled: false;
}

export interface CorrelationFilterResult {
  allowed: boolean;
  status: CheckStatus;
  correlationStatus?: 'VERIFIED' | 'PARTIAL' | 'UNAVAILABLE';
  candidateAsset: string;
  candidateDirection?: 'LONG' | 'SHORT';
  maxCorrelationThreshold: number;
  highestAbsCorrelation: number | null;
  correlatedWithAsset: string | null;
  lookbackBars: number;
  sameDirectionCount?: number;
  oppositeDirectionCount?: number;
  insufficientDataPairs?: number;
  staleDataPairs?: number;
  fallbackConcentrationCap?: number;
  fallbackTriggered?: boolean;
  pairsEvaluated: Array<{
    activeAsset: string;
    activeDirection: 'LONG' | 'SHORT';
    overlapBars: number;
    correlation: number | null;
    exceedsThreshold: boolean;
    dataStatus?: 'VERIFIED' | 'INSUFFICIENT_OVERLAP' | 'MISSING_CANDLES' | 'STALE_CANDLES';
  }>;
  reasons: string[];
  evaluatedAt: string;
}

export interface BtcDependencyResult {
  assetId: string;
  status: 'INDEPENDENT' | 'MODERATE_BTC_BETA' | 'HIGH_BTC_DEPENDENT' | 'UNAVAILABLE';
  btcCorrelation: number | null;
  btcBeta: number | null;
  overlapBars: number;
  lookbackBars: number;
  btcRegime?: MarketRegimeType | 'UNAVAILABLE';
  alignedWithBtcTrend?: boolean | null;
  reason: string;
  evaluatedAt: string;
}

export type ReversalStage =
  | 'NO_REVERSAL'
  | 'UNCONFIRMED'
  | 'REVERSAL_WARNING'
  | 'REVERSAL_CONFIRMED'
  | 'REVERSAL_ENTRY_QUALIFIED';

export interface ReversalEvidenceCheck {
  id: string;
  label: string;
  stage: 1 | 2 | 3;
  passed: boolean;
  detail: string;
}

export interface ReversalIntelligenceResult {
  direction: CandidateDirection;
  stage: ReversalStage;
  timeframe: PrimaryTimeframe | Timeframe;
  warningScore: number;
  confirmationScore: number;
  entryScore: number;
  checks: ReversalEvidenceCheck[];
  transitions: Array<{
    from: ReversalStage;
    to: ReversalStage;
    reason: string;
    candleTime: number | null;
  }>;
  invalidationPrice: number | null;
  expiryBars: number;
  evidenceTimestamp: number | null;
  reason: string;
  evaluatedAt: string;
  signal_approved: false;
  execution_enabled: false;
}

export interface SmartDiscoveryConfig {
  majorWatchlist: string[];
  midCapMinUsd: number;
  midCapMaxUsd: number;
  microCapMinUsd: number;
  microCapMaxUsd: number;
  minVolume24hQuoteUsd: number;
  minExchangeListings: number;
  maxSpreadBps: number;
  minVisibleDepthUsdt: number;
  maxOrderBookAgeSec: number;
  maxAdverseFundingBps: number;
  minHistoryDays: number;
  maxCorrelationThreshold: number;
  rankingWeights: CoinRankingWeights;
}







