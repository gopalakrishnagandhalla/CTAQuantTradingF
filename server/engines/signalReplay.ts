import type {
  OhlcvCandle,
  PublishedResearchSignal,
  SignalReplayMarker,
  SignalReplayReport,
} from '../../src/types/market.ts';
import { fetchCandlesForExchange } from '../providers/index.ts';
import { loadHistoricalDataset } from '../storage/historicalStore.ts';
import { getPublishedSignalById } from '../storage/signalPublicationStore.ts';
import { computeConservativeOutcomeR } from './signalPerformanceEngine.ts';

function resolveCandleIndexForTimestamp(candles: OhlcvCandle[], tsMs: number): number | null {
  if (!Number.isFinite(tsMs) || candles.length === 0) return null;

  // Prefer candle containing the exact timestamp
  for (let i = 0; i < candles.length; i += 1) {
    if (tsMs >= candles[i].openTime && tsMs <= candles[i].closeTime) {
      return i;
    }
  }

  // Otherwise locate nearest candle within timeframe range
  let bestIdx = 0;
  let bestDist = Infinity;
  for (let i = 0; i < candles.length; i += 1) {
    const mid = (candles[i].openTime + candles[i].closeTime) / 2;
    const dist = Math.abs(tsMs - mid);
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = i;
    }
  }
  return bestIdx;
}

export function buildSignalReplayReport(params: {
  signal: PublishedResearchSignal;
  candles: OhlcvCandle[];
  candlesSource: SignalReplayReport['candlesSource'];
  fetchedAt?: string;
}): SignalReplayReport {
  const { signal } = params;
  const closedCandles = params.candles
    .filter((c) => c.isClosed !== false)
    .sort((a, b) => a.openTime - b.openTime);

  // Slice a focused replay window (~24 bars before publish through ~18 bars after close)
  const pubMs = Date.parse(signal.publishedAt);
  const closeMs = Date.parse(signal.updatedAt ?? signal.lastMonitoredAt ?? signal.publishedAt);
  let windowed = closedCandles;
  if (closedCandles.length > 140) {
    const pubIdx = Number.isFinite(pubMs) ? resolveCandleIndexForTimestamp(closedCandles, pubMs) ?? 0 : 0;
    const closeIdx = Number.isFinite(closeMs)
      ? resolveCandleIndexForTimestamp(closedCandles, closeMs) ?? closedCandles.length - 1
      : closedCandles.length - 1;
    const startIdx = Math.max(0, Math.min(pubIdx, closeIdx) - 24);
    const endIdx = Math.min(closedCandles.length, Math.max(pubIdx, closeIdx) + 18);
    windowed = closedCandles.slice(startIdx, Math.max(endIdx, startIdx + 90));
    if (windowed.length > 150) {
      windowed = windowed.slice(-150);
    }
  }

  const rawMarkers: Array<Omit<SignalReplayMarker, 'candleIndex'>> = [];

  if (Number.isFinite(pubMs)) {
    rawMarkers.push({
      id: 'PUBLISHED',
      kind: 'PUBLISHED',
      label: 'Signal Published',
      timestampIso: signal.publishedAt,
      timestampMs: pubMs,
      price: signal.referenceEntry,
      tone: 'teal',
    });
  }

  const entryIso =
    signal.entryObservedAt ??
    signal.stateHistory.find((h) => h.toState === 'ACTIVE_MONITORING')?.at ??
    null;
  if (entryIso) {
    const entryMs = Date.parse(entryIso);
    if (Number.isFinite(entryMs)) {
      rawMarkers.push({
        id: 'ENTRY',
        kind: 'ENTRY',
        label: 'Entry Triggered',
        timestampIso: entryIso,
        timestampMs: entryMs,
        price: signal.entryObservedPrice ?? signal.referenceEntry,
        tone: 'teal',
      });
    }
  }

  const t1Price = signal.targets.find((t) => t.level === 'T1')?.price ?? null;
  const t2Price = signal.targets.find((t) => t.level === 'T2')?.price ?? null;
  const t3Price = signal.targets.find((t) => t.level === 'T3')?.price ?? null;

  for (const h of signal.stateHistory) {
    const tsMs = Date.parse(h.at);
    if (!Number.isFinite(tsMs)) continue;

    if (h.toState === 'TARGET_1_OBSERVED') {
      rawMarkers.push({
        id: `T1-${h.at}`,
        kind: 'T1',
        label: 'T1 Reached',
        timestampIso: h.at,
        timestampMs: tsMs,
        price: h.observedPrice ?? t1Price,
        tone: 'sky',
      });
    } else if (h.toState === 'TARGET_2_OBSERVED') {
      rawMarkers.push({
        id: `T2-${h.at}`,
        kind: 'T2',
        label: 'T2 Reached',
        timestampIso: h.at,
        timestampMs: tsMs,
        price: h.observedPrice ?? t2Price,
        tone: 'teal',
      });
    } else if (h.toState === 'TARGET_3_OBSERVED') {
      rawMarkers.push({
        id: `T3-${h.at}`,
        kind: 'T3',
        label: 'T3 Full Target',
        timestampIso: h.at,
        timestampMs: tsMs,
        price: h.observedPrice ?? t3Price,
        tone: 'emerald',
      });
    } else if (h.toState === 'STOP_LOSS_OBSERVED') {
      rawMarkers.push({
        id: `SL-${h.at}`,
        kind: 'STOP_LOSS',
        label: 'Stop-Loss Hit',
        timestampIso: h.at,
        timestampMs: tsMs,
        price: h.observedPrice ?? signal.stopLossReference,
        tone: 'rose',
      });
    } else if (h.toState === 'AMBIGUOUS' || h.toState === 'EXPIRED' || h.toState === 'INVALIDATED') {
      rawMarkers.push({
        id: `${h.toState}-${h.at}`,
        kind: 'OUTCOME',
        label: h.toState,
        timestampIso: h.at,
        timestampMs: tsMs,
        price: h.observedPrice ?? null,
        tone: 'amber',
      });
    }
  }

  const markers: SignalReplayMarker[] = rawMarkers
    .sort((a, b) => a.timestampMs - b.timestampMs)
    .map((m) => ({
      ...m,
      candleIndex: resolveCandleIndexForTimestamp(windowed, m.timestampMs),
    }));

  const realizedR = computeConservativeOutcomeR(signal);
  const observedTargets = signal.targetsObserved ?? [];
  let achievedTargetRR: number | null = null;
  if (observedTargets.includes('T3')) {
    achievedTargetRR = signal.targets.find((t) => t.level === 'T3')?.rrMultiple ?? signal.riskRewardRatio;
  } else if (observedTargets.includes('T2')) {
    achievedTargetRR = signal.targets.find((t) => t.level === 'T2')?.rrMultiple ?? 2.0;
  } else if (observedTargets.includes('T1')) {
    achievedTargetRR = signal.targets.find((t) => t.level === 'T1')?.rrMultiple ?? 1.0;
  }

  return {
    signal,
    candles: windowed,
    markers,
    candlesSource: windowed.length > 0 ? params.candlesSource : 'UNAVAILABLE',
    realizedR,
    achievedTargetRR,
    fetchedAt: params.fetchedAt ?? new Date().toISOString(),
    signal_approved: false,
    execution_enabled: false,
  };
}

export async function fetchSignalReplayReport(signalId: string): Promise<SignalReplayReport | null> {
  const signal = getPublishedSignalById(signalId);
  if (!signal) return null;

  const candleByTime = new Map<number, OhlcvCandle>();
  let candlesSource: SignalReplayReport['candlesSource'] = 'UNAVAILABLE';

  const historical = loadHistoricalDataset(
    signal.preferredExchange,
    signal.preferredSymbol,
    signal.timeframe
  );
  if (historical && historical.candles.length > 0) {
    for (const c of historical.candles) {
      if (c.isClosed !== false) candleByTime.set(c.openTime, c);
    }
    candlesSource = 'HISTORICAL_CACHE';
  }

  try {
    const live = await fetchCandlesForExchange(
      signal.preferredExchange,
      signal.preferredSymbol,
      signal.timeframe,
      200
    );
    if (live.candles.length > 0) {
      for (const c of live.candles) {
        if (c.isClosed !== false) candleByTime.set(c.openTime, c);
      }
      candlesSource = 'LIVE_EXCHANGE';
    }
  } catch {
    // Graceful fallback to historical cache if available
  }

  const mergedCandles = [...candleByTime.values()].sort((a, b) => a.openTime - b.openTime);
  return buildSignalReplayReport({
    signal,
    candles: mergedCandles,
    candlesSource,
  });
}
