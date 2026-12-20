import type {
  PublishedResearchSignal,
  SignalAuditRecord,
  SlFailureAnalysisReport,
  SlFailureCategory,
  SlFailureCategoryStats,
  SlFailureDimensionRow,
  SlFailureSignalItem,
} from '../../src/types/market.ts';
import { evaluateSignalQualityAudit } from './signalAuditEngine.ts';

const ALL_SL_FAILURE_CATEGORIES: SlFailureCategory[] = [
  'TIGHT_STOP_DISTANCE',
  'LIQUIDITY_SWEEP',
  'INCORRECT_MARKET_STRUCTURE',
  'LATE_ENTRY',
  'WRONG_MARKET_REGIME',
  'VOLATILITY_SHOCK',
  'EXECUTION_COST',
  'MARKET_DATA_ISSUE',
];

function round3(v: number): number {
  return Number(v.toFixed(3));
}

function avg(nums: number[]): number | null {
  if (nums.length === 0) return null;
  return round3(nums.reduce((s, n) => s + n, 0) / nums.length);
}

/**
 * Computes stop distance expressed in ATR multiples strictly from recorded metadata.
 * Never fabricates ATR when missing.
 */
function resolveStopDistanceAtr(sig: PublishedResearchSignal): number | null {
  const meta = sig.researchMeta as Record<string, unknown> | undefined;
  const direct = meta?.stopDistanceAtr;
  if (typeof direct === 'number' && Number.isFinite(direct) && direct > 0) {
    return round3(direct);
  }
  const atrPct = meta?.atrPct;
  if (typeof atrPct === 'number' && Number.isFinite(atrPct) && atrPct > 0 && sig.stopDistancePct > 0) {
    return round3(sig.stopDistancePct / atrPct);
  }
  return null;
}

/**
 * Evidence-based mapping from a single audited stop-loss record to the 8 dedicated
 * Stop-Loss Failure Analysis categories. Never guesses when evidence is absent.
 */
function classifySlRecord(
  sig: PublishedResearchSignal,
  rec: SignalAuditRecord
): { categories: SlFailureCategory[]; evidence: string[]; stopDistanceAtr: number | null; executionCostBps: number | null } {
  const categories = new Set<SlFailureCategory>();
  const evidence: string[] = [];
  const stopDistanceAtr = resolveStopDistanceAtr(sig);
  const spread = typeof rec.spreadBps === 'number' && Number.isFinite(rec.spreadBps) ? rec.spreadBps : 0;
  const slip = typeof rec.slippageBps === 'number' && Number.isFinite(rec.slippageBps) ? rec.slippageBps : 0;
  const fund = typeof rec.fundingBps === 'number' && Number.isFinite(rec.fundingBps) ? Math.max(0, rec.fundingBps) : 0;
  const executionCostBps = round3(spread + slip + fund);

  // 1. Tight stop distance
  if ((stopDistanceAtr !== null && stopDistanceAtr < 1.0) || (rec.stopDistancePct > 0 && rec.stopDistancePct < 0.75)) {
    categories.add('TIGHT_STOP_DISTANCE');
    evidence.push(
      stopDistanceAtr !== null
        ? `Stop distance ${stopDistanceAtr} ATR (< 1.0 ATR threshold)`
        : `Stop distance ${rec.stopDistancePct.toFixed(2)}% (< 0.75% tight threshold)`
    );
  }

  // 2. Liquidity sweep
  if (
    rec.lossCauses.includes('LIQUIDITY_REVERSAL') ||
    rec.liquiditySweepStatus === 'DETECTED' ||
    rec.liquiditySweepStatus === 'STOP_HUNT_DETECTED'
  ) {
    categories.add('LIQUIDITY_SWEEP');
    evidence.push('Recorded liquidity sweep/reversal near entry or stop boundary');
  }

  // 3. Incorrect market structure
  if (
    rec.lossCauses.includes('FAILED_BREAKOUT') ||
    rec.lossCauses.includes('FAILED_RETEST') ||
    rec.lossCauses.includes('STRUCTURAL_INVALIDATION')
  ) {
    categories.add('INCORRECT_MARKET_STRUCTURE');
    evidence.push('Post-entry structural invalidation, failed breakout, or failed retest recorded');
  }

  // 4. Late entry
  const deviationPct =
    typeof rec.observedFillDeviationPct === 'number' && Number.isFinite(rec.observedFillDeviationPct)
      ? rec.observedFillDeviationPct
      : typeof rec.plannedEntryDeviationPct === 'number' && Number.isFinite(rec.plannedEntryDeviationPct)
        ? rec.plannedEntryDeviationPct
        : null;
  if (rec.lossCauses.includes('LATE_ENTRY') || (deviationPct !== null && Math.abs(deviationPct) > 0.8)) {
    categories.add('LATE_ENTRY');
    evidence.push(
      deviationPct !== null
        ? `Entry deviation ${deviationPct.toFixed(2)}% indicates chased entry`
        : 'Flagged as LATE_ENTRY in signal audit'
    );
  }

  // 5. Wrong market regime
  if (rec.lossCauses.includes('HIGHER_TIMEFRAME_CONFLICT') || rec.lossCauses.includes('REGIME_TRANSITION')) {
    categories.add('WRONG_MARKET_REGIME');
    evidence.push('Higher-timeframe conflict or transitional regime at signal generation');
  }

  // 6. Volatility shock
  if (rec.lossCauses.includes('HIGH_VOLATILITY') || (rec.maeR !== null && rec.maeR >= 1.5)) {
    categories.add('VOLATILITY_SHOCK');
    evidence.push(
      rec.maeR !== null && rec.maeR >= 1.5
        ? `Adverse excursion ${rec.maeR.toFixed(2)}R indicates overshoot/volatility shock beyond stop`
        : 'Elevated volatility regime recorded at generation'
    );
  }

  // 7. Execution cost
  if (
    rec.lossCauses.includes('EXCESSIVE_SLIPPAGE') ||
    rec.lossCauses.includes('ADVERSE_FUNDING') ||
    rec.lossCauses.includes('POOR_LIQUIDITY') ||
    executionCostBps >= 15
  ) {
    categories.add('EXECUTION_COST');
    evidence.push(`Combined recorded spread+slippage+adverseFunding cost ${executionCostBps} bps`);
  }

  // 8. Market data issue
  const vStatus = String(rec.verificationResult ?? '').toUpperCase();
  const hasDataNote = rec.auditNotes.some((n) => /stale|missing candle|corrupt|ambiguous|unverified/i.test(n));
  if (vStatus === 'BLOCKED' || vStatus === 'UNAVAILABLE' || rec.outcomeBucket === 'AMBIGUOUS' || hasDataNote) {
    categories.add('MARKET_DATA_ISSUE');
    evidence.push(`Verification/outcome state flagged data quality or intra-bar ambiguity (${vStatus || rec.outcomeBucket})`);
  }

  return {
    categories: Array.from(categories),
    evidence,
    stopDistanceAtr,
    executionCostBps,
  };
}

function buildDimensionRows(
  entries: Array<{
    key: string;
    isTriggered: boolean;
    isStopLoss: boolean;
    isWin: boolean;
    realizedR: number | null;
    stopDistanceAtr: number | null;
    maeR: number | null;
    mfeR: number | null;
    categories: SlFailureCategory[];
  }>
): SlFailureDimensionRow[] {
  const groups = new Map<string, typeof entries>();
  for (const e of entries) {
    const arr = groups.get(e.key) ?? [];
    arr.push(e);
    groups.set(e.key, arr);
  }

  const rows: SlFailureDimensionRow[] = [];
  for (const [key, list] of groups.entries()) {
    const triggered = list.filter((x) => x.isTriggered);
    const stops = list.filter((x) => x.isStopLoss);
    const wins = list.filter((x) => x.isWin);
    const realized = list.map((x) => x.realizedR).filter((v): v is number => v !== null && Number.isFinite(v));
    const stopAtrs = list.map((x) => x.stopDistanceAtr).filter((v): v is number => v !== null && Number.isFinite(v));
    const maes = list.map((x) => x.maeR).filter((v): v is number => v !== null && Number.isFinite(v));
    const mfes = list.map((x) => x.mfeR).filter((v): v is number => v !== null && Number.isFinite(v));

    const catCounts = new Map<SlFailureCategory, number>();
    for (const s of stops) {
      for (const c of s.categories) {
        catCounts.set(c, (catCounts.get(c) ?? 0) + 1);
      }
    }
    let topFailureCategory: SlFailureCategory | null = null;
    let topCount = 0;
    for (const [cat, cnt] of catCounts.entries()) {
      if (cnt > topCount) {
        topCount = cnt;
        topFailureCategory = cat;
      }
    }

    rows.push({
      key,
      triggeredCount: triggered.length,
      stopLossCount: stops.length,
      stopOutFrequencyPct: triggered.length > 0 ? round3((stops.length / triggered.length) * 100) : null,
      winCount: wins.length,
      netExpectancyR: avg(realized),
      avgStopDistanceAtr: avg(stopAtrs),
      avgMaeR: avg(maes),
      avgMfeR: avg(mfes),
      topFailureCategory,
    });
  }

  return rows.sort((a, b) => b.stopLossCount - a.stopLossCount || b.triggeredCount - a.triggeredCount);
}

/**
 * Dedicated Stop-Loss Failure Analysis Engine (Phase 3).
 *
 * Reuses the existing Signal Quality Audit Engine to preserve strict historical fidelity
 * and zero fabrication. NEVER auto-widens stops — any stop-placement change recommendation
 * explicitly requires out-of-sample evidence and preserves monetary risk limits.
 */
export function buildSlFailureAnalysisReport(
  signals: PublishedResearchSignal[],
  nowMs = Date.now()
): SlFailureAnalysisReport {
  const auditReport = evaluateSignalQualityAudit(signals, { nowMs });
  const byId = new Map<string, PublishedResearchSignal>(signals.map((s) => [s.signalId, s]));

  const stopLossRecords: SlFailureSignalItem[] = [];
  const enrichedRows: Array<{
    coin: string;
    exchange: string;
    timeframe: string;
    regime: string;
    isTriggered: boolean;
    isStopLoss: boolean;
    isWin: boolean;
    realizedR: number | null;
    stopDistanceAtr: number | null;
    maeR: number | null;
    mfeR: number | null;
    categories: SlFailureCategory[];
  }> = [];

  for (const rec of auditReport.records) {
    const sig = byId.get(rec.signalId);
    if (!sig) continue;
    const isTriggered = rec.entryObservedAt !== null;
    const isStopLoss = rec.outcomeBucket === 'STOP_LOSS';
    const isWin = rec.outcomeBucket === 'WINNING_TARGETS';
    const regimeAtEntry =
      rec.regime15m !== 'UNAVAILABLE'
        ? rec.regime15m
        : rec.regime1h !== 'UNAVAILABLE'
          ? rec.regime1h
          : rec.regime4h !== 'UNAVAILABLE'
            ? rec.regime4h
            : rec.marketRegimeAtGeneration;
    const stopDistanceAtr = resolveStopDistanceAtr(sig);

    let categories: SlFailureCategory[] = [];
    if (isStopLoss) {
      const classified = classifySlRecord(sig, rec);
      categories = classified.categories;
      stopLossRecords.push({
        signalId: rec.signalId,
        canonicalAssetId: rec.canonicalAssetId,
        exchange: rec.exchange,
        timeframe: rec.primaryTimeframe,
        direction: rec.direction,
        regimeAtEntry,
        stopDistanceAtr: classified.stopDistanceAtr,
        stopDistancePct: rec.stopDistancePct,
        maeR: rec.maeR,
        mfeR: rec.mfeR,
        realizedR: rec.realizedR,
        executionCostBps: classified.executionCostBps,
        categories: classified.categories,
        evidence: classified.evidence,
      });
    }

    enrichedRows.push({
      coin: rec.canonicalAssetId,
      exchange: rec.exchange,
      timeframe: rec.primaryTimeframe,
      regime: regimeAtEntry,
      isTriggered,
      isStopLoss,
      isWin,
      realizedR: rec.realizedR,
      stopDistanceAtr,
      maeR: rec.maeR,
      mfeR: rec.mfeR,
      categories,
    });
  }

  const triggeredCount = enrichedRows.filter((r) => r.isTriggered).length;
  const stopLossCount = stopLossRecords.length;

  const categories: SlFailureCategoryStats[] = ALL_SL_FAILURE_CATEGORIES.map((category) => {
    const matching = stopLossRecords.filter((r) => r.categories.includes(category));
    const realized = matching.map((m) => m.realizedR).filter((v): v is number => v !== null && Number.isFinite(v));
    const maes = matching.map((m) => m.maeR).filter((v): v is number => v !== null && Number.isFinite(v));
    const mfes = matching.map((m) => m.mfeR).filter((v): v is number => v !== null && Number.isFinite(v));
    const atrs = matching.map((m) => m.stopDistanceAtr).filter((v): v is number => v !== null && Number.isFinite(v));
    return {
      category,
      count: matching.length,
      shareOfLossesPct: stopLossCount > 0 ? round3((matching.length / stopLossCount) * 100) : null,
      avgMaeR: avg(maes),
      avgMfeR: avg(mfes),
      avgStopDistanceAtr: avg(atrs),
      netExpectancyR: avg(realized),
      totalRealizedR: round3(realized.reduce((s, v) => s + v, 0)),
      sampleSignalIds: matching.slice(0, 5).map((m) => m.signalId),
    };
  }).sort((a, b) => b.count - a.count);

  const recommendations: string[] = [];
  const top = categories.find((c) => c.count > 0);
  if (stopLossCount === 0) {
    recommendations.push('No stop-loss outcomes recorded yet; accumulate verified historical signals before tuning filters.');
  } else {
    if (top) {
      recommendations.push(
        `Top stop-loss contributor is ${top.category} (${top.count}/${stopLossCount} losses, ${top.shareOfLossesPct}%). Evaluate tighter entry/filter gates out-of-sample before modifying stop rules.`
      );
    }
    const tightStops = categories.find((c) => c.category === 'TIGHT_STOP_DISTANCE');
    if (tightStops && tightStops.count > 0) {
      recommendations.push(
        'Tight-stop losses observed. Do NOT auto-widen stops; any ATR stop adjustment requires positive out-of-sample expectancy with identical monetary risk-per-trade limits.'
      );
    }
    const lateEntries = categories.find((c) => c.category === 'LATE_ENTRY');
    if (lateEntries && lateEntries.count > 0) {
      recommendations.push('Late-entry losses detected; tighten maxEntryDeviationPct and test on untouched holdout data.');
    }
    const wrongRegime = categories.find((c) => c.category === 'WRONG_MARKET_REGIME');
    if (wrongRegime && wrongRegime.count > 0) {
      recommendations.push('Regime-conflict losses observed; enforce stricter 1H/4H regime alignment gating rather than altering stop width.');
    }
  }

  return {
    generatedAt: new Date(nowMs).toISOString(),
    totalEvaluatedSignals: enrichedRows.length,
    triggeredSignalsCount: triggeredCount,
    stopLossCount,
    stopOutFrequencyPct: triggeredCount > 0 ? round3((stopLossCount / triggeredCount) * 100) : null,
    avgStopDistanceAtr: avg(
      enrichedRows.map((r) => r.stopDistanceAtr).filter((v): v is number => v !== null && Number.isFinite(v))
    ),
    avgMaeR: avg(enrichedRows.map((r) => r.maeR).filter((v): v is number => v !== null && Number.isFinite(v))),
    avgMfeR: avg(enrichedRows.map((r) => r.mfeR).filter((v): v is number => v !== null && Number.isFinite(v))),
    netExpectancyR: avg(
      enrichedRows.map((r) => r.realizedR).filter((v): v is number => v !== null && Number.isFinite(v))
    ),
    categories,
    byCoin: buildDimensionRows(enrichedRows.map((r) => ({ ...r, key: r.coin }))),
    byExchange: buildDimensionRows(enrichedRows.map((r) => ({ ...r, key: r.exchange }))),
    byTimeframe: buildDimensionRows(enrichedRows.map((r) => ({ ...r, key: r.timeframe }))),
    byRegime: buildDimensionRows(enrichedRows.map((r) => ({ ...r, key: r.regime }))),
    stopLossRecords,
    recommendations,
    autoWidenStopsApplied: false,
    requiresOutOfSampleEvidence: true,
    signal_approved: false,
    execution_enabled: false,
  };
}
