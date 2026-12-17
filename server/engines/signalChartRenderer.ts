import { Resvg } from '@resvg/resvg-js';
import type {
  OhlcvCandle,
  PublishedResearchSignal,
  SignalAlertEventType,
  SignalLifecycleState,
  TelegramVisualEventKind,
} from '../../src/types/market.ts';
import { computeEmaSeries } from './indicators.ts';
import { computeConservativeOutcomeR } from './signalPerformanceEngine.ts';

export interface SignalChartEventContext {
  visualEventKind?: TelegramVisualEventKind;
  eventLabel?: string;
  observedPrice?: number | null;
  observedAt?: string | null;
  candleTime?: number | null;
  rMultiple?: number | null;
  rMultipleDisplay?: string | null;
  fromState?: SignalLifecycleState | null;
  toState?: SignalLifecycleState | null;
  reason?: string | null;
}

export interface ResolvedSignalChartEventContext {
  visualEventKind: TelegramVisualEventKind;
  eventLabel: string;
  shortPinLabel: string;
  accentColor: string;
  badgeBg: string;
  badgeText: string;
  observedPrice: number | null;
  observedAt: string;
  candleTime: number | null;
  rMultiple: number | null;
  rMultipleDisplay: string;
  isLifecycleUpdate: boolean;
}

export interface SignalChartRenderInput {
  signal: PublishedResearchSignal;
  candles: OhlcvCandle[];
  isTest?: boolean;
  eventContext?: SignalChartEventContext;
}

export interface RenderedSignalChart {
  pngBuffer: Buffer;
  svg: string;
  width: number;
  height: number;
  candleCount: number;
  visualEventKind: TelegramVisualEventKind;
  observedPrice: number | null;
  rMultiple: number | null;
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function formatChartPrice(price: number): string {
  if (!Number.isFinite(price)) return '—';
  const abs = Math.abs(price);
  if (abs >= 10_000) return price.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  if (abs >= 100) return price.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (abs >= 1) return price.toLocaleString('en-US', { minimumFractionDigits: 4, maximumFractionDigits: 4 });
  if (abs >= 0.01) return price.toFixed(5);
  return price.toFixed(6);
}

function formatUtcShort(isoOrMs: string | number): string {
  const d = typeof isoOrMs === 'number' ? new Date(isoOrMs) : new Date(isoOrMs);
  if (Number.isNaN(d.getTime())) return '—';
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mi = String(d.getUTCMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}Z`;
}

export function resolveSignalVisualEventKind(
  eventType: SignalAlertEventType,
  toState?: SignalLifecycleState | null,
  direction?: 'LONG' | 'SHORT' | null
): TelegramVisualEventKind {
  switch (eventType) {
    case 'NEW_LONG_SIGNAL':
      return 'NEW_LONG_SIGNAL';
    case 'NEW_SHORT_SIGNAL':
      return 'NEW_SHORT_SIGNAL';
    case 'ENTRY_TRIGGER_OBSERVED':
      return 'ENTRY_TRIGGER_OBSERVED';
    case 'TARGET_OBSERVED':
      if (toState === 'TARGET_3_OBSERVED') return 'TARGET_3_OBSERVED';
      if (toState === 'TARGET_2_OBSERVED') return 'TARGET_2_OBSERVED';
      return 'TARGET_1_OBSERVED';
    case 'STOP_LOSS_OBSERVED':
      return 'STOP_LOSS_OBSERVED';
    case 'SIGNAL_INVALIDATED':
      return toState === 'AMBIGUOUS' ? 'AMBIGUOUS_OUTCOME' : 'SIGNAL_INVALIDATED';
    case 'SIGNAL_EXPIRED':
      return 'SIGNAL_EXPIRED';
    case 'PERFORMANCE_DIGEST':
      return 'DAILY_PERFORMANCE_DIGEST';
    default:
      return direction === 'SHORT' ? 'NEW_SHORT_SIGNAL' : 'NEW_LONG_SIGNAL';
  }
}

function inferVisualEventFromSignalState(signal: PublishedResearchSignal): TelegramVisualEventKind {
  switch (signal.state) {
    case 'ACTIVE_MONITORING':
      return 'ENTRY_TRIGGER_OBSERVED';
    case 'TARGET_1_OBSERVED':
      return 'TARGET_1_OBSERVED';
    case 'TARGET_2_OBSERVED':
      return 'TARGET_2_OBSERVED';
    case 'TARGET_3_OBSERVED':
      return 'TARGET_3_OBSERVED';
    case 'STOP_LOSS_OBSERVED':
      return 'STOP_LOSS_OBSERVED';
    case 'INVALIDATED':
      return 'SIGNAL_INVALIDATED';
    case 'EXPIRED':
      return 'SIGNAL_EXPIRED';
    case 'AMBIGUOUS':
      return 'AMBIGUOUS_OUTCOME';
    default:
      return signal.direction === 'SHORT' ? 'NEW_SHORT_SIGNAL' : 'NEW_LONG_SIGNAL';
  }
}

function visualThemeForKind(kind: TelegramVisualEventKind): {
  eventLabel: string;
  shortPinLabel: string;
  accentColor: string;
  badgeBg: string;
  badgeText: string;
  isLifecycleUpdate: boolean;
} {
  switch (kind) {
    case 'NEW_LONG_SIGNAL':
      return {
        eventLabel: 'NEW LONG SIGNAL',
        shortPinLabel: 'PUB',
        accentColor: '#10B981',
        badgeBg: '#093529',
        badgeText: '#6EE7B7',
        isLifecycleUpdate: false,
      };
    case 'NEW_SHORT_SIGNAL':
      return {
        eventLabel: 'NEW SHORT SIGNAL',
        shortPinLabel: 'PUB',
        accentColor: '#F43F5E',
        badgeBg: '#3E1122',
        badgeText: '#FDA4AF',
        isLifecycleUpdate: false,
      };
    case 'ENTRY_TRIGGER_OBSERVED':
      return {
        eventLabel: 'ENTRY TRIGGER OBSERVED',
        shortPinLabel: 'ENTRY',
        accentColor: '#2DD4BF',
        badgeBg: '#0D353C',
        badgeText: '#99F6E4',
        isLifecycleUpdate: true,
      };
    case 'TARGET_1_OBSERVED':
      return {
        eventLabel: 'TARGET 1 OBSERVED',
        shortPinLabel: 'T1 HIT',
        accentColor: '#10B981',
        badgeBg: '#0A3B2D',
        badgeText: '#6EE7B7',
        isLifecycleUpdate: true,
      };
    case 'TARGET_2_OBSERVED':
      return {
        eventLabel: 'TARGET 2 OBSERVED',
        shortPinLabel: 'T2 HIT',
        accentColor: '#34D399',
        badgeBg: '#0B4635',
        badgeText: '#A7F3D0',
        isLifecycleUpdate: true,
      };
    case 'TARGET_3_OBSERVED':
      return {
        eventLabel: 'TARGET 3 FULL HIT',
        shortPinLabel: 'T3 HIT',
        accentColor: '#2DD4BF',
        badgeBg: '#0A4B40',
        badgeText: '#CCFBF1',
        isLifecycleUpdate: true,
      };
    case 'STOP_LOSS_OBSERVED':
      return {
        eventLabel: 'STOP LOSS OBSERVED',
        shortPinLabel: 'SL HIT',
        accentColor: '#F43F5E',
        badgeBg: '#461023',
        badgeText: '#FECDD3',
        isLifecycleUpdate: true,
      };
    case 'SIGNAL_INVALIDATED':
      return {
        eventLabel: 'SIGNAL INVALIDATED',
        shortPinLabel: 'INVALID',
        accentColor: '#F59E0B',
        badgeBg: '#422809',
        badgeText: '#FDE68A',
        isLifecycleUpdate: true,
      };
    case 'SIGNAL_EXPIRED':
      return {
        eventLabel: 'SIGNAL EXPIRED',
        shortPinLabel: 'EXPIRED',
        accentColor: '#94A3B8',
        badgeBg: '#1E293B',
        badgeText: '#E2E8F0',
        isLifecycleUpdate: true,
      };
    case 'AMBIGUOUS_OUTCOME':
    default:
      return {
        eventLabel: 'AMBIGUOUS OUTCOME',
        shortPinLabel: 'AMBIG',
        accentColor: '#FBBF24',
        badgeBg: '#422909',
        badgeText: '#FEF08A',
        isLifecycleUpdate: true,
      };
  }
}

export function buildSignalChartEventContext(
  signal: PublishedResearchSignal,
  candles: OhlcvCandle[],
  overrides?: SignalChartEventContext
): ResolvedSignalChartEventContext {
  const visualEventKind = overrides?.visualEventKind ?? inferVisualEventFromSignalState(signal);
  const theme = visualThemeForKind(visualEventKind);
  const latestCandle = candles.length > 0 ? candles[candles.length - 1] : null;
  const latestHist = signal.stateHistory[signal.stateHistory.length - 1] ?? null;

  const observedPrice =
    typeof overrides?.observedPrice === 'number' && Number.isFinite(overrides.observedPrice)
      ? overrides.observedPrice
      : typeof latestHist?.observedPrice === 'number' && Number.isFinite(latestHist.observedPrice)
        ? latestHist.observedPrice
        : typeof signal.entryObservedPrice === 'number' && Number.isFinite(signal.entryObservedPrice)
          ? signal.entryObservedPrice
          : latestCandle?.close ?? signal.referenceEntry;

  const observedAt =
    overrides?.observedAt ??
    latestHist?.at ??
    signal.updatedAt ??
    signal.publishedAt;

  const candleTime =
    overrides?.candleTime ??
    latestHist?.candleTime ??
    null;

  let rMultiple: number | null =
    typeof overrides?.rMultiple === 'number' && Number.isFinite(overrides.rMultiple)
      ? overrides.rMultiple
      : null;
  let rMultipleDisplay = overrides?.rMultipleDisplay ?? '';

  if (!rMultipleDisplay) {
    const conservativeR = computeConservativeOutcomeR(signal);
    const t1 = signal.targets.find((t) => t.level === 'T1');
    const t2 = signal.targets.find((t) => t.level === 'T2');
    const t3 = signal.targets.find((t) => t.level === 'T3');

    if (
      visualEventKind === 'SIGNAL_INVALIDATED' ||
      visualEventKind === 'SIGNAL_EXPIRED' ||
      visualEventKind === 'AMBIGUOUS_OUTCOME'
    ) {
      rMultiple = null;
      rMultipleDisplay = 'N/A (Non-Decisive)';
    } else if (visualEventKind === 'STOP_LOSS_OBSERVED') {
      rMultiple = conservativeR ?? -1.0;
      rMultipleDisplay = `${rMultiple >= 0 ? '+' : ''}${rMultiple.toFixed(2)}R`;
    } else if (visualEventKind === 'TARGET_3_OBSERVED') {
      rMultiple = conservativeR ?? (t3?.rrMultiple ?? signal.riskRewardRatio);
      const peakR = t3?.rrMultiple ?? signal.riskRewardRatio;
      rMultipleDisplay = `+${rMultiple.toFixed(2)}R (Peak ${peakR.toFixed(2)}R)`;
    } else if (visualEventKind === 'TARGET_2_OBSERVED') {
      rMultiple = t2?.rrMultiple ?? 2.0;
      rMultipleDisplay = `+${rMultiple.toFixed(2)}R (T2)`;
    } else if (visualEventKind === 'TARGET_1_OBSERVED') {
      rMultiple = t1?.rrMultiple ?? 1.0;
      rMultipleDisplay = `+${rMultiple.toFixed(2)}R (T1)`;
    } else if (visualEventKind === 'ENTRY_TRIGGER_OBSERVED') {
      const refEntry = signal.entryObservedPrice ?? signal.referenceEntry;
      const risk = Math.abs(refEntry - signal.stopLossReference);
      if (observedPrice !== null && Number.isFinite(risk) && risk > 0) {
        const diff =
          signal.direction === 'LONG' ? observedPrice - refEntry : refEntry - observedPrice;
        rMultiple = Number((diff / risk).toFixed(2));
        rMultipleDisplay = `${rMultiple >= 0 ? '+' : ''}${rMultiple.toFixed(2)}R (Open)`;
      } else {
        rMultiple = 0;
        rMultipleDisplay = `0.00R (Open · 1:${signal.riskRewardRatio.toFixed(2)})`;
      }
    } else {
      rMultiple = null;
      rMultipleDisplay = `Plan 1:${signal.riskRewardRatio.toFixed(2)}`;
    }
  }

  return {
    visualEventKind,
    eventLabel: overrides?.eventLabel ?? theme.eventLabel,
    shortPinLabel: theme.shortPinLabel,
    accentColor: theme.accentColor,
    badgeBg: theme.badgeBg,
    badgeText: theme.badgeText,
    observedPrice,
    observedAt,
    candleTime,
    rMultiple,
    rMultipleDisplay,
    isLifecycleUpdate: theme.isLifecycleUpdate,
  };
}

interface PriceTag {
  id: string;
  price: number;
  rawY: number;
  y: number;
  label: string;
  sublabel: string;
  bg: string;
  border: string;
  text: string;
  priority: number;
}

/**
 * Separates overlapping right-axis price tags cleanly within [minY, maxY] while preserving order.
 */
function resolveTagCollisions(tags: PriceTag[], minY: number, maxY: number, minGap = 24): PriceTag[] {
  const sorted = [...tags].sort((a, b) => a.rawY - b.rawY);
  for (let i = 0; i < sorted.length; i += 1) {
    sorted[i].y = Math.max(minY, Math.min(maxY, sorted[i].rawY));
  }
  for (let i = 1; i < sorted.length; i += 1) {
    if (sorted[i].y - sorted[i - 1].y < minGap) {
      sorted[i].y = sorted[i - 1].y + minGap;
    }
  }
  if (sorted.length > 0 && sorted[sorted.length - 1].y > maxY) {
    sorted[sorted.length - 1].y = maxY;
    for (let i = sorted.length - 2; i >= 0; i -= 1) {
      if (sorted[i + 1].y - sorted[i].y < minGap) {
        sorted[i].y = Math.max(minY, sorted[i + 1].y - minGap);
      }
    }
  }
  return sorted;
}

function findNearestCandleIndex(candles: OhlcvCandle[], targetMs: number | null): number | null {
  if (targetMs === null || !Number.isFinite(targetMs) || candles.length === 0) return null;
  let bestIdx = 0;
  let bestDist = Infinity;
  for (let i = 0; i < candles.length; i += 1) {
    const dist = Math.abs(candles[i].openTime - targetMs);
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = i;
    }
  }
  return bestIdx;
}

/**
 * Builds a high-DPI institutional dark-mode candlestick SVG chart showing:
 * - CTAQuantTrading brand, asset symbol, exchange, direction, timeframe, signal ID & timestamps
 * - Real closed OHLCV candlesticks + volume histogram + EMA 20 / EMA 50
 * - Shaded Entry Zone, Stop-Loss Risk Band, and Target 1 / Target 2 / Target 3 Reward Ladder (with hit markers)
 * - Observed event banner, on-chart event pinpoint marker, current observed price, and valid R-multiple
 * - Research-only compliance footer
 */
export function buildSignalChartSvg(input: SignalChartRenderInput): {
  svg: string;
  width: number;
  height: number;
  candleCount: number;
  visualEventKind: TelegramVisualEventKind;
  observedPrice: number | null;
  rMultiple: number | null;
} {
  const width = 1200;
  const height = 720;
  const { signal, isTest } = input;

  const validCandles = input.candles.filter(
    (c) =>
      Number.isFinite(c.openTime) &&
      Number.isFinite(c.open) &&
      Number.isFinite(c.high) &&
      Number.isFinite(c.low) &&
      Number.isFinite(c.close) &&
      c.open > 0 &&
      c.high > 0 &&
      c.low > 0 &&
      c.close > 0 &&
      c.high >= c.low
  );
  const closed = validCandles.filter((c) => c.isClosed);
  const allCandles = closed.length >= 10 ? closed : validCandles;

  if (allCandles.length < 2) {
    throw new Error('Insufficient verified candles for chart rendering (minimum 2 valid bars required)');
  }

  const evCtx = buildSignalChartEventContext(signal, allCandles, input.eventContext);

  // Compute EMA 20/50 on full available candle history before slicing display window
  const fullCloses = allCandles.map((c) => c.close);
  const fullEma20 = computeEmaSeries(fullCloses, 20);
  const fullEma50 = computeEmaSeries(fullCloses, 50);

  const visibleCount = Math.min(allCandles.length, 68);
  const startIdx = Math.max(0, allCandles.length - visibleCount);
  const candles = allCandles.slice(startIdx);
  const ema20 = fullEma20.slice(startIdx);
  const ema50 = fullEma50.slice(startIdx);

  // Consistent institutional 1200x720 layout geometry
  const padLeft = 24;
  const padTop = 122; // Leaves room for 76px header + 34px event telemetry strip
  const plotRight = 968;
  const plotBottom = 618;
  const volHeight = 64;
  const priceTop = padTop + 12;
  const priceBottom = plotBottom - volHeight - 14;
  const plotWidth = plotRight - padLeft;
  const priceHeight = priceBottom - priceTop;

  const t1 = signal.targets.find((t) => t.level === 'T1') ?? null;
  const t2 = signal.targets.find((t) => t.level === 'T2') ?? null;
  const t3 = signal.targets.find((t) => t.level === 'T3') ?? null;
  const observedTargets = new Set<'T1' | 'T2' | 'T3'>(signal.targetsObserved ?? []);
  if (evCtx.visualEventKind === 'TARGET_1_OBSERVED') observedTargets.add('T1');
  if (evCtx.visualEventKind === 'TARGET_2_OBSERVED') {
    observedTargets.add('T1');
    observedTargets.add('T2');
  }
  if (evCtx.visualEventKind === 'TARGET_3_OBSERVED') {
    observedTargets.add('T1');
    observedTargets.add('T2');
    observedTargets.add('T3');
  }

  const pricePoints: number[] = [
    signal.referenceEntry,
    signal.entryZoneLow,
    signal.entryZoneHigh,
    signal.stopLossReference,
  ];
  if (t1) pricePoints.push(t1.price);
  if (t2) pricePoints.push(t2.price);
  if (t3) pricePoints.push(t3.price);
  if (evCtx.observedPrice !== null && Number.isFinite(evCtx.observedPrice)) {
    pricePoints.push(evCtx.observedPrice);
  }
  for (const c of candles) {
    pricePoints.push(c.high, c.low);
  }

  const finitePrices = pricePoints.filter((p) => Number.isFinite(p) && p > 0);
  const rawMin = finitePrices.length > 0 ? Math.min(...finitePrices) : signal.referenceEntry * 0.95;
  const rawMax = finitePrices.length > 0 ? Math.max(...finitePrices) : signal.referenceEntry * 1.05;
  const span = Math.max(rawMax - rawMin, rawMax * 0.005, 1e-8);
  const minP = rawMin - span * 0.09;
  const maxP = rawMax + span * 0.09;

  const yOf = (price: number): number => {
    const ratio = (price - minP) / (maxP - minP);
    return priceBottom - ratio * priceHeight;
  };

  const candleAreaWidth = plotWidth * 0.84;
  const stepX = candles.length > 1 ? candleAreaWidth / candles.length : candleAreaWidth;
  const xOf = (idx: number): number => padLeft + stepX * (idx + 0.5);
  const bodyW = Math.max(3, Math.min(10, stepX * 0.62));

  // Horizontal grid lines
  const gridTicks: string[] = [];
  const tickCount = 6;
  for (let i = 0; i <= tickCount; i += 1) {
    const ratio = i / tickCount;
    const price = minP + (maxP - minP) * ratio;
    const y = yOf(price);
    gridTicks.push(
      `<line x1="${padLeft}" y1="${y.toFixed(1)}" x2="${plotRight}" y2="${y.toFixed(1)}" stroke="#16233E" stroke-width="1" stroke-dasharray="3 4"/>`,
      `<text x="${plotRight + 8}" y="${(y + 4).toFixed(1)}" fill="#526487" font-size="10.5" font-family="JetBrains Mono, DejaVu Sans Mono, monospace">${escapeXml(formatChartPrice(price))}</text>`
    );
  }

  // Vertical time grid lines
  const timeTicks: string[] = [];
  if (candles.length >= 4) {
    const step = Math.max(1, Math.floor(candles.length / 5));
    for (let i = 0; i < candles.length; i += step) {
      const x = xOf(i);
      timeTicks.push(
        `<line x1="${x.toFixed(1)}" y1="${priceTop}" x2="${x.toFixed(1)}" y2="${plotBottom}" stroke="#121D35" stroke-width="1"/>`,
        `<text x="${x.toFixed(1)}" y="${plotBottom + 18}" text-anchor="middle" fill="#64748B" font-size="10.5" font-family="JetBrains Mono, DejaVu Sans Mono, monospace">${escapeXml(formatUtcShort(candles[i].openTime))}</text>`
      );
    }
  }

  // Shaded Risk & Reward Zones
  const zoneStartX = candles.length > 0 ? Math.max(padLeft, xOf(Math.max(0, candles.length - 10))) : padLeft;
  const zoneWidth = Math.max(40, plotRight - zoneStartX);

  const yEntryRef = yOf(signal.referenceEntry);
  const yEntryTop = Math.min(yOf(signal.entryZoneHigh), yOf(signal.entryZoneLow));
  const yEntryBot = Math.max(yOf(signal.entryZoneHigh), yOf(signal.entryZoneLow));
  const yStop = yOf(signal.stopLossReference);
  const yT3 = t3 ? yOf(t3.price) : yOf(signal.primaryTargetPrice);

  const riskTop = Math.min(yEntryRef, yStop);
  const riskHeight = Math.max(2, Math.abs(yStop - yEntryRef));
  const rewardTop = Math.min(yEntryRef, yT3);
  const rewardHeight = Math.max(2, Math.abs(yT3 - yEntryRef));

  // Volume bars
  const maxVol = candles.reduce((acc, c) => Math.max(acc, c.volume), 0) || 1;
  const volBars = candles
    .map((c, i) => {
      const x = xOf(i);
      const h = Math.max(1.5, (c.volume / maxVol) * (volHeight - 8));
      const y = plotBottom - h;
      const bull = c.close >= c.open;
      return `<rect x="${(x - bodyW / 2).toFixed(1)}" y="${y.toFixed(1)}" width="${bodyW.toFixed(1)}" height="${h.toFixed(1)}" fill="${bull ? '#10B981' : '#F43F5E'}" fill-opacity="0.28"/>`;
    })
    .join('');

  // Candlesticks
  const candleSvg = candles
    .map((c, i) => {
      const x = xOf(i);
      const bull = c.close >= c.open;
      const color = bull ? '#10B981' : '#F43F5E';
      const yH = yOf(c.high);
      const yL = yOf(c.low);
      const yO = yOf(c.open);
      const yC = yOf(c.close);
      const rectY = Math.min(yO, yC);
      const rectH = Math.max(1.6, Math.abs(yC - yO));
      return (
        `<line x1="${x.toFixed(1)}" y1="${yH.toFixed(1)}" x2="${x.toFixed(1)}" y2="${yL.toFixed(1)}" stroke="${color}" stroke-width="1.4"/>` +
        `<rect x="${(x - bodyW / 2).toFixed(1)}" y="${rectY.toFixed(1)}" width="${bodyW.toFixed(1)}" height="${rectH.toFixed(1)}" fill="${color}" rx="0.8"/>`
      );
    })
    .join('');

  // EMA 20 & EMA 50
  const buildPath = (series: Array<number | null>): string => {
    const pts: string[] = [];
    series.forEach((v, i) => {
      if (v !== null && Number.isFinite(v)) {
        pts.push(`${pts.length === 0 ? 'M' : 'L'}${xOf(i).toFixed(1)},${yOf(v).toFixed(1)}`);
      }
    });
    return pts.join(' ');
  };
  const ema20Path = buildPath(ema20);
  const ema50Path = buildPath(ema50);

  // Right-axis collision-free price tags (preserving T1/T2/T3/SL format)
  const slHit = evCtx.visualEventKind === 'STOP_LOSS_OBSERVED';
  const rawTags: PriceTag[] = [
    {
      id: 'SL',
      price: signal.stopLossReference,
      rawY: yStop,
      y: yStop,
      label: `SL ${formatChartPrice(signal.stopLossReference)}`,
      sublabel: slHit ? `HIT · -${signal.stopDistancePct.toFixed(1)}%` : `-${signal.stopDistancePct.toFixed(2)}%`,
      bg: slHit ? '#5B1028' : '#3B1020',
      border: '#F43F5E',
      text: '#FDA4AF',
      priority: 1,
    },
    {
      id: 'ENTRY',
      price: signal.referenceEntry,
      rawY: yEntryRef,
      y: yEntryRef,
      label: `ENTRY ${formatChartPrice(signal.referenceEntry)}`,
      sublabel: signal.entryObservedAt ? 'FILLED' : 'ZONE',
      bg: '#0E3138',
      border: '#2DD4BF',
      text: '#99F6E4',
      priority: 1,
    },
  ];

  const targetDefs: Array<{
    id: 'T1' | 'T2' | 'T3';
    item: typeof t1;
    bg: string;
    border: string;
    text: string;
  }> = [
    { id: 'T1', item: t1, bg: '#0D2E25', border: '#10B981', text: '#6EE7B7' },
    { id: 'T2', item: t2, bg: '#0C352A', border: '#34D399', text: '#A7F3D0' },
    { id: 'T3', item: t3, bg: '#0B3E31', border: '#2DD4BF', text: '#CCFBF1' },
  ];

  for (const td of targetDefs) {
    if (!td.item) continue;
    const hit = observedTargets.has(td.id);
    rawTags.push({
      id: td.id,
      price: td.item.price,
      rawY: yOf(td.item.price),
      y: yOf(td.item.price),
      label: `${td.id} ${formatChartPrice(td.item.price)}`,
      sublabel: `${hit ? '✓ ' : ''}${td.item.rrMultiple.toFixed(1)}R · +${td.item.distancePct.toFixed(1)}%`,
      bg: hit ? '#0B4A38' : td.bg,
      border: hit ? '#34D399' : td.border,
      text: td.text,
      priority: 2,
    });
  }

  if (evCtx.observedPrice !== null && Number.isFinite(evCtx.observedPrice)) {
    rawTags.push({
      id: 'OBS',
      price: evCtx.observedPrice,
      rawY: yOf(evCtx.observedPrice),
      y: yOf(evCtx.observedPrice),
      label: `OBS ${formatChartPrice(evCtx.observedPrice)}`,
      sublabel: evCtx.shortPinLabel,
      bg: evCtx.badgeBg,
      border: evCtx.accentColor,
      text: evCtx.badgeText,
      priority: 3,
    });
  }

  const placedTags = resolveTagCollisions(rawTags, priceTop + 12, priceBottom - 12, 24);

  const levelLinesSvg = rawTags
    .map((t) => {
      const dash =
        t.id === 'OBS'
          ? '2 3'
          : t.id === 'ENTRY'
            ? '6 4'
            : t.id === 'T3'
              ? ''
              : '5 4';
      const strokeW = t.id === 'T3' || t.id === 'SL' || t.id === 'ENTRY' ? '1.8' : '1.3';
      return `<line x1="${padLeft}" y1="${t.rawY.toFixed(1)}" x2="${plotRight}" y2="${t.rawY.toFixed(1)}" stroke="${t.border}" stroke-width="${strokeW}"${dash ? ` stroke-dasharray="${dash}"` : ''} stroke-opacity="0.88"/>`;
    })
    .join('');

  const inlineMarkersSvg = placedTags
    .map((t) => {
      const tagX = plotRight + 6;
      const tagW = width - tagX - 12;
      const tagH = 21;
      const rectY = t.y - tagH / 2;
      return (
        `<line x1="${plotRight}" y1="${t.rawY.toFixed(1)}" x2="${tagX}" y2="${t.y.toFixed(1)}" stroke="${t.border}" stroke-width="1" stroke-opacity="0.7"/>` +
        `<rect x="${tagX}" y="${rectY.toFixed(1)}" width="${tagW}" height="${tagH}" rx="4" fill="${t.bg}" stroke="${t.border}" stroke-width="1.2"/>` +
        `<text x="${tagX + 7}" y="${(t.y + 3.8).toFixed(1)}" fill="${t.text}" font-size="10.5" font-weight="700" font-family="JetBrains Mono, DejaVu Sans Mono, monospace">${escapeXml(t.label)}</text>` +
        `<text x="${tagX + tagW - 6}" y="${(t.y + 3.8).toFixed(1)}" text-anchor="end" fill="#CBD5E1" font-size="9" font-family="JetBrains Mono, DejaVu Sans Mono, monospace">${escapeXml(t.sublabel)}</text>`
      );
    })
    .join('');

  // On-chart pinpoint markers for Entry fill and Lifecycle Observed Event
  const eventMarkersParts: string[] = [];
  if (signal.entryObservedAt && signal.entryObservedPrice) {
    const entryMs = Date.parse(signal.entryObservedAt);
    const entryIdx = findNearestCandleIndex(candles, Number.isFinite(entryMs) ? entryMs : null);
    if (entryIdx !== null) {
      const ex = xOf(entryIdx);
      const ey = yOf(signal.entryObservedPrice);
      eventMarkersParts.push(
        `<circle cx="${ex.toFixed(1)}" cy="${ey.toFixed(1)}" r="5" fill="#0E3138" stroke="#2DD4BF" stroke-width="2"/>`
      );
    }
  }

  if (evCtx.isLifecycleUpdate && evCtx.observedPrice !== null && Number.isFinite(evCtx.observedPrice)) {
    const targetMs =
      evCtx.candleTime ??
      (Number.isFinite(Date.parse(evCtx.observedAt)) ? Date.parse(evCtx.observedAt) : null);
    const evIdx = findNearestCandleIndex(candles, targetMs) ?? candles.length - 1;
    const cx = xOf(evIdx);
    const cy = yOf(evCtx.observedPrice);
    const pillW = 68;
    const pillH = 20;
    const pillX = Math.max(padLeft + 8, Math.min(plotRight - pillW - 8, cx - pillW / 2));
    const pillY = cy > priceTop + 36 ? cy - 28 : cy + 12;
    eventMarkersParts.push(
      `<line x1="${cx.toFixed(1)}" y1="${priceTop}" x2="${cx.toFixed(1)}" y2="${priceBottom}" stroke="${evCtx.accentColor}" stroke-width="1" stroke-dasharray="3 3" stroke-opacity="0.65"/>`,
      `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="7" fill="${evCtx.accentColor}" fill-opacity="0.25"/>`,
      `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="4.2" fill="${evCtx.badgeBg}" stroke="${evCtx.accentColor}" stroke-width="2"/>`,
      `<rect x="${pillX.toFixed(1)}" y="${pillY.toFixed(1)}" width="${pillW}" height="${pillH}" rx="3" fill="${evCtx.badgeBg}" stroke="${evCtx.accentColor}" stroke-width="1.2"/>`,
      `<text x="${(pillX + pillW / 2).toFixed(1)}" y="${(pillY + 13.5).toFixed(1)}" text-anchor="middle" fill="${evCtx.badgeText}" font-size="10" font-weight="700" font-family="JetBrains Mono, DejaVu Sans Mono, monospace">${escapeXml(evCtx.shortPinLabel)}</text>`
    );
  }

  const isLong = signal.direction === 'LONG';
  const dirColor = isLong ? '#10B981' : '#F43F5E';
  const dirBg = isLong ? '#0B3529' : '#3E1122';
  const headerBadge = isTest ? 'RESEARCH TEST SNAPSHOT' : 'AUTOMATED RESEARCH SIGNAL';

  const spreadTxt = signal.spreadBps !== null ? `${signal.spreadBps.toFixed(2)}bps` : 'n/a';
  const slipTxt = signal.estimatedSlippageBps !== null ? `${signal.estimatedSlippageBps.toFixed(2)}bps` : 'n/a';
  const fundTxt = signal.adverseFundingCostBps !== null ? `${signal.adverseFundingCostBps.toFixed(2)}bps` : 'n/a';
  const obsPriceTxt = evCtx.observedPrice !== null ? formatChartPrice(evCtx.observedPrice) : '—';

  const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <defs>
    <linearGradient id="bgGrad" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#080F1F"/>
      <stop offset="100%" stop-color="#060B16"/>
    </linearGradient>
  </defs>

  <!-- Canvas -->
  <rect width="${width}" height="${height}" fill="url(#bgGrad)"/>

  <!-- Top Header Strip -->
  <rect x="0" y="0" width="${width}" height="74" fill="#0C1528"/>
  <line x1="0" y1="74" x2="${width}" y2="74" stroke="#1C2C4D" stroke-width="1.2"/>

  <!-- Brand & Asset -->
  <text x="24" y="26" fill="#2DD4BF" font-size="11.5" font-weight="700" letter-spacing="1.1" font-family="DejaVu Sans, sans-serif">CTAQUANTTRADING · ${escapeXml(headerBadge)}</text>
  <text x="24" y="57" fill="#F1F5F9" font-size="24" font-weight="700" font-family="DejaVu Sans, sans-serif">${escapeXml(signal.canonicalAssetId)}/USDT</text>

  <!-- Direction Pill -->
  <rect x="206" y="36" width="84" height="25" rx="4" fill="${dirBg}" stroke="${dirColor}" stroke-width="1.3"/>
  <text x="248" y="53" text-anchor="middle" fill="${dirColor}" font-size="12.5" font-weight="700" font-family="JetBrains Mono, DejaVu Sans Mono, monospace">${escapeXml(signal.direction)}</text>

  <!-- Timeframe & Venue Pill -->
  <rect x="300" y="36" width="248" height="25" rx="4" fill="#101D36" stroke="#24375C" stroke-width="1"/>
  <text x="424" y="53" text-anchor="middle" fill="#CBD5E1" font-size="11.5" font-weight="600" font-family="JetBrains Mono, DejaVu Sans Mono, monospace">${escapeXml(signal.timeframe.toUpperCase())} · ${escapeXml(signal.preferredExchange.toUpperCase())} ${escapeXml(signal.preferredSymbol)}</text>

  <!-- Observed Event Banner & KPIs -->
  <rect x="862" y="12" width="314" height="26" rx="4" fill="${evCtx.badgeBg}" stroke="${evCtx.accentColor}" stroke-width="1.3"/>
  <text x="1019" y="29" text-anchor="middle" fill="${evCtx.badgeText}" font-size="12" font-weight="700" font-family="JetBrains Mono, DejaVu Sans Mono, monospace">${escapeXml(evCtx.eventLabel)}</text>
  <text x="${width - 24}" y="58" text-anchor="end" fill="#F8FAFC" font-size="14" font-weight="700" font-family="JetBrains Mono, DejaVu Sans Mono, monospace">R:R 1:${signal.riskRewardRatio.toFixed(2)}  |  MTF ${escapeXml(signal.mtfStatus)}  |  CONF ${signal.confluenceAligned}/6  |  ${escapeXml(signal.verificationId)}</text>

  <!-- Live Lifecycle / Event Telemetry Bar -->
  <rect x="24" y="82" width="${width - 48}" height="32" rx="4" fill="#0B1426" stroke="#182744" stroke-width="1"/>
  <text x="38" y="102" fill="#94A3B8" font-size="11.5" font-family="JetBrains Mono, DejaVu Sans Mono, monospace">STATE: <tspan fill="#E2E8F0" font-weight="700">${escapeXml(signal.state)}</tspan></text>
  <text x="296" y="102" fill="#94A3B8" font-size="11.5" font-family="JetBrains Mono, DejaVu Sans Mono, monospace">OBS PRICE: <tspan fill="${evCtx.badgeText}" font-weight="700">${escapeXml(obsPriceTxt)}</tspan></text>
  <text x="560" y="102" fill="#94A3B8" font-size="11.5" font-family="JetBrains Mono, DejaVu Sans Mono, monospace">R MULTIPLE: <tspan fill="${evCtx.accentColor}" font-weight="700">${escapeXml(evCtx.rMultipleDisplay)}</tspan></text>
  <text x="${width - 38}" y="102" text-anchor="end" fill="#94A3B8" font-size="11.5" font-family="JetBrains Mono, DejaVu Sans Mono, monospace">EVENT TIME: <tspan fill="#CBD5E1" font-weight="700">${escapeXml(formatUtcShort(evCtx.observedAt))}</tspan></text>

  <!-- Chart Plot Frame -->
  <rect x="${padLeft}" y="${padTop}" width="${plotWidth}" height="${plotBottom - padTop}" fill="#070E1C" stroke="#182744" stroke-width="1.2" rx="4"/>

  <!-- Grid Lines -->
  ${gridTicks.join('\n  ')}
  ${timeTicks.join('\n  ')}

  <!-- Volume Divider -->
  <line x1="${padLeft}" y1="${priceBottom + 7}" x2="${plotRight}" y2="${priceBottom + 7}" stroke="#15233D" stroke-width="1"/>

  <!-- Shaded Risk & Reward Projection Zones -->
  <rect x="${zoneStartX.toFixed(1)}" y="${riskTop.toFixed(1)}" width="${zoneWidth.toFixed(1)}" height="${riskHeight.toFixed(1)}" fill="#F43F5E" fill-opacity="0.11"/>
  <rect x="${zoneStartX.toFixed(1)}" y="${rewardTop.toFixed(1)}" width="${zoneWidth.toFixed(1)}" height="${rewardHeight.toFixed(1)}" fill="#10B981" fill-opacity="0.10"/>

  <!-- Shaded Entry Zone Band -->
  <rect x="${padLeft}" y="${yEntryTop.toFixed(1)}" width="${plotWidth}" height="${Math.max(4, yEntryBot - yEntryTop).toFixed(1)}" fill="#2DD4BF" fill-opacity="0.18"/>

  <!-- Volume Bars & Candlesticks -->
  ${volBars}
  ${candleSvg}

  <!-- EMA 20 & EMA 50 Lines -->
  ${ema50Path ? `<path d="${ema50Path}" fill="none" stroke="#F59E0B" stroke-width="1.5" stroke-opacity="0.85"/>` : ''}
  ${ema20Path ? `<path d="${ema20Path}" fill="none" stroke="#2DD4BF" stroke-width="1.7" stroke-opacity="0.95"/>` : ''}

  <!-- Target / Entry / Stop / Observed Horizontal Guides -->
  ${levelLinesSvg}

  <!-- On-Chart Lifecycle / Entry Markers -->
  ${eventMarkersParts.join('\n  ')}

  <!-- Right-Axis Price Tags -->
  ${inlineMarkersSvg}

  <!-- Chart Top-Left Legend Overlay -->
  <rect x="${padLeft + 10}" y="${padTop + 10}" width="400" height="24" rx="4" fill="#0B1325" fill-opacity="0.88" stroke="#1E3052" stroke-width="1"/>
  <circle cx="${padLeft + 24}" cy="${padTop + 22}" r="4" fill="#2DD4BF"/>
  <text x="${padLeft + 34}" y="${padTop + 26}" fill="#CBD5E1" font-size="11" font-family="JetBrains Mono, DejaVu Sans Mono, monospace">EMA 20</text>
  <circle cx="${padLeft + 98}" cy="${padTop + 22}" r="4" fill="#F59E0B"/>
  <text x="${padLeft + 108}" y="${padTop + 26}" fill="#CBD5E1" font-size="11" font-family="JetBrains Mono, DejaVu Sans Mono, monospace">EMA 50</text>
  <text x="${padLeft + 174}" y="${padTop + 26}" fill="#94A3B8" font-size="11" font-family="JetBrains Mono, DejaVu Sans Mono, monospace">Bars: ${candles.length} · Zone [${escapeXml(formatChartPrice(signal.entryZoneLow))}–${escapeXml(formatChartPrice(signal.entryZoneHigh))}]</text>

  <!-- Bottom Footer Strip -->
  <rect x="0" y="654" width="${width}" height="66" fill="#0B1324"/>
  <line x1="0" y1="654" x2="${width}" y2="654" stroke="#1A2A48" stroke-width="1.2"/>
  <text x="24" y="678" fill="#CBD5E1" font-size="12" font-family="JetBrains Mono, DejaVu Sans Mono, monospace">ID: ${escapeXml(signal.signalId)}  ·  Published: ${escapeXml(formatUtcShort(signal.publishedAt))}  ·  Spread: ${escapeXml(spreadTxt)}  ·  Slip: ${escapeXml(slipTxt)}  ·  Funding: ${escapeXml(fundTxt)}</text>
  <text x="24" y="702" fill="#64748B" font-size="11" font-family="DejaVu Sans, sans-serif">RESEARCH ONLY | NO GUARANTEED OUTCOMES · Automated verification snapshot (signal_approved=false · execution_enabled=false · no live orders)</text>
  <text x="${width - 24}" y="702" text-anchor="end" fill="#2DD4BF" font-size="11" font-weight="700" font-family="JetBrains Mono, DejaVu Sans Mono, monospace">CTAQuantTrading Engine</text>
</svg>`;

  return {
    svg,
    width,
    height,
    candleCount: candles.length,
    visualEventKind: evCtx.visualEventKind,
    observedPrice: evCtx.observedPrice,
    rMultiple: evCtx.rMultiple,
  };
}

/**
 * Renders the institutional candlestick + Entry/SL/T1/T2/T3 + lifecycle event chart into a crisp PNG Buffer
 * suitable for Telegram sendPhoto multipart upload or browser preview.
 */
export function renderSignalChartPng(input: SignalChartRenderInput): RenderedSignalChart {
  const { svg, width, height, candleCount, visualEventKind, observedPrice, rMultiple } =
    buildSignalChartSvg(input);
  const resvg = new Resvg(svg, {
    fitTo: { mode: 'width', value: width },
    font: {
      loadSystemFonts: true,
      defaultFontFamily: 'DejaVu Sans',
    },
  });
  const rendered = resvg.render();
  const pngBuffer = Buffer.from(rendered.asPng());

  return {
    pngBuffer,
    svg,
    width,
    height,
    candleCount,
    visualEventKind,
    observedPrice,
    rMultiple,
  };
}
