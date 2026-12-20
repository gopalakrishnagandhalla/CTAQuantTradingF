import crypto from 'crypto';
import type {
  ExchangeId,
  LifecycleMonitorRunResult,
  LifecycleTransitionEvent,
  OhlcvCandle,
  PublishedResearchSignal,
  SignalAlertEventType,
  SignalLifecycleCheckItem,
  SignalLifecycleState,
  SignalResolvedOutcome,
  SignalStateTransition,
  Timeframe,
} from '../../src/types/market.ts';
import { fetchCandlesForExchange } from '../providers/index.ts';
import {
  applySignalLifecycleUpdate,
  expireStaleSignals,
  getPublishedSignalById,
  getSignalStoreSummary,
  isActiveSignalState,
  listPublishedSignals,
  PRE_ENTRY_SIGNAL_STATES,
  withSignalPublicationLock,
} from '../storage/signalPublicationStore.ts';
import { dispatchLifecycleTransitionAlerts } from './signalNotifier.ts';

export interface SignalLifecycleEvaluationOutput {
  signalId: string;
  previousState: SignalLifecycleState;
  newState: SignalLifecycleState;
  transitions: SignalStateTransition[];
  events: LifecycleTransitionEvent[];
  entryObservedAt: string | null;
  entryObservedPrice: number | null;
  lastEvaluatedCandleTime: number | null;
  highestObservedPrice: number | null;
  lowestObservedPrice: number | null;
  targetsObserved: Array<'T1' | 'T2' | 'T3'>;
  resolvedOutcome: SignalResolvedOutcome | null;
  candlesProcessed: number;
}

const monitorHistory: LifecycleMonitorRunResult[] = [];
const MAX_MONITOR_HISTORY = 25;

export function getLatestLifecycleMonitorRun(): LifecycleMonitorRunResult | null {
  return monitorHistory[0] ?? null;
}

export function getLifecycleMonitorHistory(): LifecycleMonitorRunResult[] {
  return [...monitorHistory];
}

export function clearLifecycleMonitorHistoryForTests(): void {
  monitorHistory.length = 0;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function makeEvent(params: {
  signal: PublishedResearchSignal;
  eventType: SignalAlertEventType;
  fromState: SignalLifecycleState;
  toState: SignalLifecycleState;
  at: string;
  observedPrice: number | null;
  candleTime: number | null;
  reason: string;
}): LifecycleTransitionEvent {
  return {
    signalId: params.signal.signalId,
    canonicalAssetId: params.signal.canonicalAssetId,
    preferredExchange: params.signal.preferredExchange,
    preferredSymbol: params.signal.preferredSymbol,
    timeframe: params.signal.timeframe,
    direction: params.signal.direction,
    eventType: params.eventType,
    fromState: params.fromState,
    toState: params.toState,
    at: params.at,
    observedPrice: params.observedPrice,
    candleTime: params.candleTime,
    reason: params.reason,
  };
}

/**
 * Pure deterministic 11-state lifecycle evaluator for a single PublishedResearchSignal.
 *
 * Strict integrity rules:
 *  - Evaluates ONLY verified closed candles strictly after publication & prior watermark (idempotent, no look-ahead).
 *  - Ignores forming (isClosed=false) or future-dated (closeTime > nowMs) candles.
 *  - Same-candle collision between SL and any unreached target (or entry + SL/target in the same bar)
 *    ALWAYS transitions fail-closed to AMBIGUOUS — never guesses intra-bar sequence.
 *  - Auto-expires pre-entry signals (PUBLISHED / PENDING_ENTRY) once expiresAt is reached, while
 *    preserving active triggered signals for ongoing target/stop monitoring.
 */
export function evaluateSignalLifecycleFromCandles(
  signal: PublishedResearchSignal,
  rawCandles: OhlcvCandle[],
  nowMs = Date.now()
): SignalLifecycleEvaluationOutput {
  const previousState = signal.state;
  let currentState: SignalLifecycleState = signal.state;
  let entryObservedAt: string | null = signal.entryObservedAt ?? null;
  let entryObservedPrice: number | null = signal.entryObservedPrice ?? null;
  let lastEvaluatedCandleTime: number | null = signal.lastEvaluatedCandleTime ?? null;
  let highestObservedPrice: number | null = signal.highestObservedPrice ?? null;
  let lowestObservedPrice: number | null = signal.lowestObservedPrice ?? null;
  const targetsObserved: Array<'T1' | 'T2' | 'T3'> = [...(signal.targetsObserved ?? [])];
  let resolvedOutcome: SignalResolvedOutcome | null = signal.resolvedOutcome ?? null;

  const transitions: SignalStateTransition[] = [];
  const events: LifecycleTransitionEvent[] = [];

  // Already terminal -> idempotent no-op
  if (!isActiveSignalState(currentState)) {
    return {
      signalId: signal.signalId,
      previousState,
      newState: currentState,
      transitions,
      events,
      entryObservedAt,
      entryObservedPrice,
      lastEvaluatedCandleTime,
      highestObservedPrice,
      lowestObservedPrice,
      targetsObserved,
      resolvedOutcome,
      candlesProcessed: 0,
    };
  }

  const publishedAtMs = Date.parse(signal.publishedAt);
  const expiresAtMs = Date.parse(signal.expiresAt);
  const isLong = signal.direction === 'LONG';

  const t1 = signal.targets.find((t) => t.level === 'T1') ?? null;
  const t2 = signal.targets.find((t) => t.level === 'T2') ?? null;
  const t3 = signal.targets.find((t) => t.level === 'T3') ?? null;

  // Filter strictly to valid, closed, non-future candles occurring after publication and prior watermark
  const byOpen = new Map<number, OhlcvCandle>();
  for (const c of rawCandles) {
    if (!c.isClosed) continue;
    if (!Number.isFinite(c.openTime) || !Number.isFinite(c.closeTime)) continue;
    if (c.closeTime > nowMs) continue;
    if (
      !Number.isFinite(c.open) ||
      !Number.isFinite(c.high) ||
      !Number.isFinite(c.low) ||
      !Number.isFinite(c.close) ||
      c.open <= 0 ||
      c.high <= 0 ||
      c.low <= 0 ||
      c.close <= 0 ||
      c.high < c.low
    ) {
      continue;
    }
    if (Number.isFinite(publishedAtMs) && c.closeTime <= publishedAtMs) continue;
    if (lastEvaluatedCandleTime !== null && c.openTime <= lastEvaluatedCandleTime) continue;
    byOpen.set(c.openTime, c);
  }

  const candles = Array.from(byOpen.values()).sort((a, b) => a.openTime - b.openTime);
  let candlesProcessed = 0;

  const pushTransition = (
    toState: SignalLifecycleState,
    atIso: string,
    reason: string,
    observedPrice: number | null,
    candleTime: number | null,
    eventType?: SignalAlertEventType
  ) => {
    const fromState = currentState;
    currentState = toState;
    transitions.push({
      fromState,
      toState,
      at: atIso,
      reason,
      observedPrice,
      candleTime,
    });
    if (eventType) {
      events.push(
        makeEvent({
          signal,
          eventType,
          fromState,
          toState,
          at: atIso,
          observedPrice,
          candleTime,
          reason,
        })
      );
    }
  };

  for (const candle of candles) {
    if (!isActiveSignalState(currentState)) break;
    candlesProcessed += 1;
    lastEvaluatedCandleTime = candle.openTime;
    const candleAtIso = new Date(candle.closeTime).toISOString();

    if (PRE_ENTRY_SIGNAL_STATES.has(currentState)) {
      // 1. Check expiry before entry
      if (Number.isFinite(expiresAtMs) && candle.openTime >= expiresAtMs) {
        resolvedOutcome = 'EXPIRED';
        pushTransition(
          'EXPIRED',
          candleAtIso,
          `Signal expired prior to entry trigger at candle ${candleAtIso} (expiry ${signal.expiresAt}).`,
          candle.close,
          candle.openTime,
          'SIGNAL_EXPIRED'
        );
        break;
      }

      const touchedEntryZone = candle.low <= signal.entryZoneHigh && candle.high >= signal.entryZoneLow;
      const hitInvalidation = isLong
        ? candle.low <= signal.stopLossReference || candle.close < signal.invalidationPrice
        : candle.high >= signal.stopLossReference || candle.close > signal.invalidationPrice;
      const hitTargetOnEntryBar =
        t1 !== null && (isLong ? candle.high >= t1.price : candle.low <= t1.price);

      // Same-candle collision: entry zone + invalidation/SL or target in the same bar -> AMBIGUOUS
      if (touchedEntryZone && (hitInvalidation || hitTargetOnEntryBar)) {
        resolvedOutcome = 'AMBIGUOUS';
        pushTransition(
          'AMBIGUOUS',
          candleAtIso,
          `Same-candle ambiguity on entry bar (openTime=${candle.openTime}, low=${candle.low}, high=${candle.high}): candle touched entry zone [${signal.entryZoneLow}-${signal.entryZoneHigh}] and simultaneously reached ${
            hitInvalidation ? `stop/invalidation (${signal.stopLossReference})` : `T1 (${t1?.price})`
          }; intra-bar chronological order cannot be verified from OHLCV.`,
          candle.close,
          candle.openTime,
          'SIGNAL_INVALIDATED'
        );
        break;
      }

      if (hitInvalidation) {
        resolvedOutcome = 'INVALIDATED';
        pushTransition(
          'INVALIDATED',
          candleAtIso,
          `Pre-entry structural invalidation observed before entry trigger (candle low=${candle.low}, high=${candle.high}, close=${candle.close} vs invalidation ${signal.invalidationPrice} / SL ${signal.stopLossReference}).`,
          candle.close,
          candle.openTime,
          'SIGNAL_INVALIDATED'
        );
        break;
      }

      if (touchedEntryZone) {
        entryObservedAt = candleAtIso;
        entryObservedPrice = clamp(signal.referenceEntry, candle.low, candle.high);
        highestObservedPrice = candle.high;
        lowestObservedPrice = candle.low;
        pushTransition(
          'ACTIVE_MONITORING',
          candleAtIso,
          `Entry trigger observed inside zone [${signal.entryZoneLow} – ${signal.entryZoneHigh}] (reference fill ${entryObservedPrice}, bar low=${candle.low}, high=${candle.high}).`,
          entryObservedPrice,
          candle.openTime,
          'ENTRY_TRIGGER_OBSERVED'
        );
        continue;
      }

      // No entry trigger or invalidation yet -> advance PUBLISHED -> PENDING_ENTRY
      if (currentState === 'PUBLISHED') {
        pushTransition(
          'PENDING_ENTRY',
          candleAtIso,
          `Awaiting entry trigger inside zone [${signal.entryZoneLow} – ${signal.entryZoneHigh}] (latest close ${candle.close}).`,
          candle.close,
          candle.openTime
        );
      }
      continue;
    }

    // Active post-entry monitoring states: ACTIVE_MONITORING, TARGET_1_OBSERVED, TARGET_2_OBSERVED
    highestObservedPrice =
      highestObservedPrice === null ? candle.high : Math.max(highestObservedPrice, candle.high);
    lowestObservedPrice =
      lowestObservedPrice === null ? candle.low : Math.min(lowestObservedPrice, candle.low);

    const hitStop = isLong
      ? candle.low <= signal.stopLossReference
      : candle.high >= signal.stopLossReference;

    const hitT1 =
      !targetsObserved.includes('T1') &&
      t1 !== null &&
      (isLong ? candle.high >= t1.price : candle.low <= t1.price);
    const hitT2 =
      !targetsObserved.includes('T2') &&
      t2 !== null &&
      (isLong ? candle.high >= t2.price : candle.low <= t2.price);
    const hitT3 =
      !targetsObserved.includes('T3') &&
      t3 !== null &&
      (isLong ? candle.high >= t3.price : candle.low <= t3.price);

    const hitAnyUnreachedTarget = hitT1 || hitT2 || hitT3;

    // CRITICAL: Same-candle SL + Target collision -> AMBIGUOUS (fail-closed, never fabricate outcome)
    if (hitStop && hitAnyUnreachedTarget) {
      const hitLabels = [hitT1 ? 'T1' : null, hitT2 ? 'T2' : null, hitT3 ? 'T3' : null].filter(Boolean);
      resolvedOutcome = 'AMBIGUOUS';
      pushTransition(
        'AMBIGUOUS',
        candleAtIso,
        `Same-candle SL/Target collision detected on candle ${candleAtIso} (low=${candle.low}, high=${candle.high}): both stop-loss (${signal.stopLossReference}) and ${hitLabels.join('/')} were touched within one closed bar; chronological sequence cannot be verified.`,
        candle.close,
        candle.openTime,
        'SIGNAL_INVALIDATED'
      );
      break;
    }

    if (hitStop) {
      resolvedOutcome = targetsObserved.includes('T2')
        ? 'TARGET_2_PARTIAL_STOP'
        : targetsObserved.includes('T1')
          ? 'TARGET_1_PARTIAL_STOP'
          : 'STOP_LOSS';
      pushTransition(
        'STOP_LOSS_OBSERVED',
        candleAtIso,
        `Stop-loss reference (${signal.stopLossReference}) observed on closed candle ${candleAtIso} (${
          isLong ? `low=${candle.low}` : `high=${candle.high}`
        })${targetsObserved.length > 0 ? ` after reaching ${targetsObserved.join(', ')}` : ''}.`,
        signal.stopLossReference,
        candle.openTime,
        'STOP_LOSS_OBSERVED'
      );
      break;
    }

    if (hitT1 && t1) {
      targetsObserved.push('T1');
      pushTransition(
        'TARGET_1_OBSERVED',
        candleAtIso,
        `Target 1 (${t1.price}, ${t1.rrMultiple.toFixed(2)}R) observed on closed candle ${candleAtIso}.`,
        t1.price,
        candle.openTime,
        'TARGET_OBSERVED'
      );
    }
    if (hitT2 && t2) {
      targetsObserved.push('T2');
      pushTransition(
        'TARGET_2_OBSERVED',
        candleAtIso,
        `Target 2 (${t2.price}, ${t2.rrMultiple.toFixed(2)}R) observed on closed candle ${candleAtIso}.`,
        t2.price,
        candle.openTime,
        'TARGET_OBSERVED'
      );
    }
    if (hitT3 && t3) {
      targetsObserved.push('T3');
      resolvedOutcome = 'TARGET_3';
      pushTransition(
        'TARGET_3_OBSERVED',
        candleAtIso,
        `Target 3 (${t3.price}, ${t3.rrMultiple.toFixed(2)}R) observed on closed candle ${candleAtIso}; full research objective reached.`,
        t3.price,
        candle.openTime,
        'TARGET_OBSERVED'
      );
      break;
    }
  }

  // Final wall-clock expiry check for pre-entry signals when no newer candle triggered entry
  if (
    PRE_ENTRY_SIGNAL_STATES.has(currentState) &&
    Number.isFinite(expiresAtMs) &&
    nowMs >= expiresAtMs
  ) {
    const nowIso = new Date(nowMs).toISOString();
    resolvedOutcome = 'EXPIRED';
    pushTransition(
      'EXPIRED',
      nowIso,
      `Signal expired at ${nowIso} after passing expiry window (${signal.expiresAt}) without entry trigger.`,
      null,
      lastEvaluatedCandleTime,
      'SIGNAL_EXPIRED'
    );
  }

  return {
    signalId: signal.signalId,
    previousState,
    newState: currentState,
    transitions,
    events,
    entryObservedAt,
    entryObservedPrice,
    lastEvaluatedCandleTime,
    highestObservedPrice,
    lowestObservedPrice,
    targetsObserved,
    resolvedOutcome,
    candlesProcessed,
  };
}

/**
 * Live monitoring sweep across all active published signals (or a single signalId).
 * Fetches closed candles from each signal's preferred exchange, runs the 11-state deterministic
 * evaluator, and atomically appends immutable state transitions to persistent disk storage.
 */
export async function runSignalLifecycleMonitorCycle(options?: {
  signalId?: string;
  nowMs?: number;
  candleFetcher?: (
    exchange: ExchangeId,
    symbol: string,
    timeframe: Timeframe,
    limit: number
  ) => Promise<{ candles: OhlcvCandle[]; error: string | null }>;
}): Promise<LifecycleMonitorRunResult> {
  const startedMs = options?.nowMs ?? Date.now();
  const startedAt = new Date(startedMs).toISOString();
  const rand = crypto.randomBytes(2).toString('hex').toUpperCase();
  const monitorRunId = `MON-${startedMs.toString(36).toUpperCase()}-${rand}`;
  const fetchCandles = options?.candleFetcher ?? fetchCandlesForExchange;

  // Load active targets BEFORE running stale-expiry sweep so valid closed candles inside the
  // pre-expiry entry window are evaluated before marking any remaining pre-entry signals expired.
  let targets: PublishedResearchSignal[] = [];
  if (options?.signalId) {
    const single = getPublishedSignalById(options.signalId, startedMs);
    if (single && isActiveSignalState(single.state)) {
      targets = [single];
    }
  } else {
    targets = listPublishedSignals({ activeOnly: true, limit: 500, nowMs: startedMs }).signals;
  }

  const results: SignalLifecycleCheckItem[] = [];
  const allEvents: LifecycleTransitionEvent[] = [];
  const updatedSignalsById: Record<string, PublishedResearchSignal> = {};
  const candlesBySignalId: Record<string, OhlcvCandle[]> = {};
  const providerErrors: string[] = [];
  let transitionsCount = 0;
  let ambiguousCount = 0;
  let expiredCount = 0;

  const concurrency = Math.max(1, Math.min(4, targets.length || 1));
  const candlePromiseCache = new Map<string, Promise<{ candles: OhlcvCandle[]; error: string | null }>>();

  const fetchCandlesDeduped = (
    exchange: ExchangeId,
    symbol: string,
    timeframe: Timeframe,
    limit: number
  ): Promise<{ candles: OhlcvCandle[]; error: string | null }> => {
    const key = `${exchange}:${symbol}:${timeframe}:${limit}`;
    const existing = candlePromiseCache.get(key);
    if (existing) return existing;
    const p = (async () => {
      const first = await fetchCandles(exchange, symbol, timeframe, limit);
      if (first.error && first.candles.length === 0) {
        await new Promise((r) => setTimeout(r, 150));
        return fetchCandles(exchange, symbol, timeframe, limit);
      }
      return first;
    })();
    candlePromiseCache.set(key, p);
    return p;
  };

  let cursor = 0;
  const processTarget = async (sig: PublishedResearchSignal): Promise<void> => {
    const checkNowMs = options?.nowMs ?? Date.now();
    const checkedAt = new Date(checkNowMs).toISOString();

    const candleRes = await fetchCandlesDeduped(
      sig.preferredExchange,
      sig.preferredSymbol,
      sig.timeframe,
      120
    );

    if (candleRes.error && candleRes.candles.length === 0) {
      const msg = `${sig.signalId} (${sig.preferredExchange.toUpperCase()} ${sig.preferredSymbol}): ${candleRes.error}`;
      providerErrors.push(msg);
      results.push({
        signalId: sig.signalId,
        canonicalAssetId: sig.canonicalAssetId,
        preferredExchange: sig.preferredExchange,
        preferredSymbol: sig.preferredSymbol,
        timeframe: sig.timeframe,
        direction: sig.direction,
        previousState: sig.state,
        newState: sig.state,
        transitioned: false,
        transitionsApplied: 0,
        candlesProcessed: 0,
        events: [],
        providerError: candleRes.error,
        checkedAt,
      });
      return;
    }

    if (candleRes.candles.length > 0) {
      candlesBySignalId[sig.signalId] = candleRes.candles;
    }

    const evalOut = evaluateSignalLifecycleFromCandles(sig, candleRes.candles, checkNowMs);

    if (
      evalOut.transitions.length > 0 ||
      evalOut.candlesProcessed > 0 ||
      evalOut.newState !== evalOut.previousState
    ) {
      const updatedSig = await withSignalPublicationLock(() =>
        applySignalLifecycleUpdate({
          signalId: sig.signalId,
          newState: evalOut.newState,
          transitions: evalOut.transitions,
          entryObservedAt: evalOut.entryObservedAt,
          entryObservedPrice: evalOut.entryObservedPrice,
          lastMonitoredAt: checkedAt,
          lastEvaluatedCandleTime: evalOut.lastEvaluatedCandleTime,
          highestObservedPrice: evalOut.highestObservedPrice,
          lowestObservedPrice: evalOut.lowestObservedPrice,
          targetsObserved: evalOut.targetsObserved,
          resolvedOutcome: evalOut.resolvedOutcome,
        })
      );
      if (updatedSig) {
        updatedSignalsById[sig.signalId] = updatedSig;
      }
    }

    transitionsCount += evalOut.transitions.length;
    if (evalOut.newState === 'AMBIGUOUS' && evalOut.previousState !== 'AMBIGUOUS') {
      ambiguousCount += 1;
    }
    if (evalOut.newState === 'EXPIRED' && evalOut.previousState !== 'EXPIRED') {
      expiredCount += 1;
    }
    allEvents.push(...evalOut.events);

    results.push({
      signalId: sig.signalId,
      canonicalAssetId: sig.canonicalAssetId,
      preferredExchange: sig.preferredExchange,
      preferredSymbol: sig.preferredSymbol,
      timeframe: sig.timeframe,
      direction: sig.direction,
      previousState: evalOut.previousState,
      newState: evalOut.newState,
      transitioned: evalOut.newState !== evalOut.previousState,
      transitionsApplied: evalOut.transitions.length,
      candlesProcessed: evalOut.candlesProcessed,
      events: evalOut.events,
      providerError: candleRes.error,
      checkedAt,
    });
  };

  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (cursor < targets.length) {
        const idx = cursor;
        cursor += 1;
        await processTarget(targets[idx]);
      }
    })
  );

  // Sweep any remaining pre-entry signals that have passed expiresAt without valid entry candles
  const postSweepNowMs = options?.nowMs ?? Date.now();
  const postSweep = await withSignalPublicationLock(() => expireStaleSignals(postSweepNowMs));
  for (const expiredSig of postSweep.expiredSignals ?? []) {
    if (options?.signalId && expiredSig.signalId !== options.signalId) continue;
    if (updatedSignalsById[expiredSig.signalId]) continue;
    expiredCount += 1;
    const lastHist = expiredSig.stateHistory[expiredSig.stateHistory.length - 1];
    updatedSignalsById[expiredSig.signalId] = expiredSig;
    allEvents.push({
      signalId: expiredSig.signalId,
      canonicalAssetId: expiredSig.canonicalAssetId,
      preferredExchange: expiredSig.preferredExchange,
      preferredSymbol: expiredSig.preferredSymbol,
      timeframe: expiredSig.timeframe,
      direction: expiredSig.direction,
      eventType: 'SIGNAL_EXPIRED',
      fromState: lastHist?.fromState ?? 'PUBLISHED',
      toState: 'EXPIRED',
      at: lastHist?.at ?? new Date(postSweepNowMs).toISOString(),
      observedPrice: lastHist?.observedPrice ?? null,
      candleTime: lastHist?.candleTime ?? null,
      reason:
        lastHist?.reason ??
        `Signal expired automatically after reaching expiry timestamp ${expiredSig.expiresAt} without entry trigger`,
    });
  }

  const completedMs = options?.nowMs ?? Date.now();
  if (allEvents.length > 0) {
    await dispatchLifecycleTransitionAlerts(allEvents, {
      nowMs: completedMs,
      signalsById: updatedSignalsById,
      candlesBySignalId,
    });
  }

  const runResult: LifecycleMonitorRunResult = {
    monitorRunId,
    startedAt,
    completedAt: new Date(completedMs).toISOString(),
    durationMs: Math.max(0, completedMs - startedMs),
    signalsChecked: targets.length,
    transitionsCount,
    ambiguousCount,
    expiredCount,
    providerErrors,
    results,
    events: allEvents,
    summary: getSignalStoreSummary(completedMs),
    signal_approved: false,
    execution_enabled: false,
  };

  monitorHistory.unshift(runResult);
  if (monitorHistory.length > MAX_MONITOR_HISTORY) {
    monitorHistory.length = MAX_MONITOR_HISTORY;
  }

  return runResult;
}
