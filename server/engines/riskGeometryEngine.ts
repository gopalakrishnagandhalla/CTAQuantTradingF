import type {
  AutoSignalRiskConfig,
  CandidateDirection,
  CheckStatus,
  MarketStructureResult,
  MultiTargetLevel,
  MultiTargetRiskChecks,
  MultiTargetRiskPlan,
  OhlcvCandle,
  RiskTargetBasis,
  TechnicalAnalysisResult,
} from '../../src/types/market.ts';
import { DEFAULT_AUTO_SIGNAL_CONFIG } from '../storage/signalConfigStore.ts';
import {
  MAX_RISK_REWARD_REFERENCE,
  MIN_RISK_REWARD_REFERENCE,
  validateRiskGeometryAndReward,
} from './riskSetup.ts';

export interface MultiTargetRiskPlanInput {
  direction: CandidateDirection;
  technical: TechnicalAnalysisResult | null;
  structure: MarketStructureResult | null;
  closedCandles?: OhlcvCandle[];
  /** Live mid-price / venue quote to check maxEntryDeviationPct; defaults to latest closed candle */
  currentMarketPrice?: number | null;
  riskConfig?: Partial<AutoSignalRiskConfig>;
  nowMs?: number;
}

export interface MultiTargetValidationResult {
  valid: boolean;
  overallStatus: CheckStatus;
  checks: MultiTargetRiskChecks;
  recomputedPrimaryRr: number | null;
  recomputedStopDistancePct: number | null;
  recomputedEntryDeviationPct: number | null;
  reasons: string[];
}

interface StructuralPriceCandidate {
  price: number;
  label: string;
}

function priceDecimals(v: number): number {
  if (v >= 1000) return 2;
  if (v >= 10) return 4;
  if (v >= 0.1) return 6;
  return 8;
}

function roundPrice(v: number): number {
  if (!Number.isFinite(v)) return v;
  return Number(v.toFixed(priceDecimals(v)));
}

function roundPriceAwayFromEntry(v: number, direction: 'LONG' | 'SHORT'): number {
  if (!Number.isFinite(v)) return v;
  const decimals = priceDecimals(v);
  const scale = 10 ** decimals;
  return direction === 'LONG' ? Math.ceil(v * scale) / scale : Math.floor(v * scale) / scale;
}

function resolveRiskConfig(overrides?: Partial<AutoSignalRiskConfig>): AutoSignalRiskConfig {
  const def = DEFAULT_AUTO_SIGNAL_CONFIG.risk;
  return {
    minRiskReward: overrides?.minRiskReward ?? def.minRiskReward,
    maxEntryDeviationPct: overrides?.maxEntryDeviationPct ?? def.maxEntryDeviationPct,
    maxStopDistancePct: overrides?.maxStopDistancePct ?? def.maxStopDistancePct,
    signalExpiryMinutes: overrides?.signalExpiryMinutes ?? def.signalExpiryMinutes,
    cooldownMinutes: overrides?.cooldownMinutes ?? def.cooldownMinutes,
  };
}

function isValidRiskConfig(cfg: AutoSignalRiskConfig): string[] {
  const errors: string[] = [];
  if (
    !Number.isFinite(cfg.minRiskReward) ||
    cfg.minRiskReward < MIN_RISK_REWARD_REFERENCE ||
    cfg.minRiskReward > MAX_RISK_REWARD_REFERENCE
  ) {
    errors.push(
      `minRiskReward (${cfg.minRiskReward}) must be between ${MIN_RISK_REWARD_REFERENCE} and ${MAX_RISK_REWARD_REFERENCE}`
    );
  }
  if (!Number.isFinite(cfg.maxEntryDeviationPct) || cfg.maxEntryDeviationPct < 0.05 || cfg.maxEntryDeviationPct > 5) {
    errors.push(`maxEntryDeviationPct (${cfg.maxEntryDeviationPct}) must be between 0.05% and 5%`);
  }
  if (!Number.isFinite(cfg.maxStopDistancePct) || cfg.maxStopDistancePct < 0.2 || cfg.maxStopDistancePct > 20) {
    errors.push(`maxStopDistancePct (${cfg.maxStopDistancePct}) must be between 0.2% and 20%`);
  }
  if (
    !Number.isFinite(cfg.signalExpiryMinutes) ||
    cfg.signalExpiryMinutes < 15 ||
    cfg.signalExpiryMinutes > 10080
  ) {
    errors.push(`signalExpiryMinutes (${cfg.signalExpiryMinutes}) must be between 15 and 10080`);
  }
  return errors;
}

function collectStructuralTargetCandidates(
  direction: 'LONG' | 'SHORT',
  entry: number,
  structure: MarketStructureResult
): StructuralPriceCandidate[] {
  const out: StructuralPriceCandidate[] = [];

  for (const sp of structure.swingPoints) {
    if (direction === 'LONG' && sp.type === 'HIGH' && sp.price > entry) {
      out.push({ price: sp.price, label: `Confirmed swing high (${sp.label}) @ ${roundPrice(sp.price)}` });
    } else if (direction === 'SHORT' && sp.type === 'LOW' && sp.price < entry && sp.price > 0) {
      out.push({ price: sp.price, label: `Confirmed swing low (${sp.label}) @ ${roundPrice(sp.price)}` });
    }
  }

  for (const obs of structure.liquidityObservations) {
    if (direction === 'LONG' && (obs.type === 'EQUAL_HIGHS' || obs.type === 'RESISTANCE_ZONE')) {
      if (obs.priceHigh > entry) {
        out.push({ price: obs.priceHigh, label: `${obs.type} @ ${roundPrice(obs.priceHigh)}` });
      }
    } else if (direction === 'SHORT' && (obs.type === 'EQUAL_LOWS' || obs.type === 'SUPPORT_ZONE')) {
      if (obs.priceLow < entry && obs.priceLow > 0) {
        out.push({ price: obs.priceLow, label: `${obs.type} @ ${roundPrice(obs.priceLow)}` });
      }
    }
  }

  return out;
}

/**
 * Finds the nearest real structural level within ±15% of the projected R-multiple distance
 * that respects strict monotonic lower/upper bounds. Never fabricates structure.
 */
function findConfluentStructuralTarget(params: {
  direction: 'LONG' | 'SHORT';
  entry: number;
  risk: number;
  projectedPrice: number;
  projectedRr: number;
  minAllowedRr: number;
  maxAllowedRr: number;
  candidates: StructuralPriceCandidate[];
}): { price: number; rrMultiple: number; basis: RiskTargetBasis; structuralRef: string | null } {
  const { direction, entry, risk, projectedPrice, projectedRr, minAllowedRr, maxAllowedRr, candidates } = params;
  const maxDriftPrice = Math.abs(projectedPrice - entry) * 0.15;

  let best: StructuralPriceCandidate | null = null;
  let bestDiff = Infinity;

  for (const cand of candidates) {
    const candRr =
      direction === 'LONG' ? (cand.price - entry) / risk : (entry - cand.price) / risk;
    if (candRr < minAllowedRr || candRr > maxAllowedRr) continue;
    if (cand.price <= 0) continue;

    const diff = Math.abs(cand.price - projectedPrice);
    if (diff <= maxDriftPrice && diff < bestDiff) {
      best = cand;
      bestDiff = diff;
    }
  }

  if (best) {
    const exactPrice = roundPrice(best.price);
    const exactRr =
      direction === 'LONG' ? (exactPrice - entry) / risk : (entry - exactPrice) / risk;
    return {
      price: exactPrice,
      rrMultiple: Number(exactRr.toFixed(3)),
      basis: 'STRUCTURAL_CONFLUENCE',
      structuralRef: best.label,
    };
  }

  const cleanPrice =
    projectedRr >= minAllowedRr
      ? roundPriceAwayFromEntry(projectedPrice, direction)
      : roundPrice(projectedPrice);
  const exactRr =
    direction === 'LONG' ? (cleanPrice - entry) / risk : (entry - cleanPrice) / risk;
  return {
    price: cleanPrice,
    rrMultiple: Number(exactRr.toFixed(3)),
    basis: 'RISK_MULTIPLE_PROJECTION',
    structuralRef: null,
  };
}

/**
 * Pure deterministic independent validator for a Phase F MultiTargetRiskPlan.
 * Recomputes ordering, entry zone bounds, live entry deviation, stop distance %,
 * monotonic T1/T2/T3 target ladder, and primary R:R against configured limits.
 * Shared by buildMultiTargetRiskPlan and the Independent Research Verifier.
 */
export function validateMultiTargetRiskGeometry(
  plan: {
    direction: CandidateDirection;
    referenceEntry: number | null;
    currentMarketPrice: number | null;
    entryZoneLow: number | null;
    entryZoneHigh: number | null;
    invalidationPrice: number | null;
    stopLossReference: number | null;
    targets: MultiTargetLevel[];
  },
  thresholds: {
    minRiskReward: number;
    maxEntryDeviationPct: number;
    maxStopDistancePct: number;
  }
): MultiTargetValidationResult {
  const reasons: string[] = [];

  if (plan.direction === 'NONE') {
    return {
      valid: false,
      overallStatus: 'UNAVAILABLE',
      checks: {
        entryZone: 'UNAVAILABLE',
        entryDeviation: 'UNAVAILABLE',
        stopGeometry: 'UNAVAILABLE',
        stopDistance: 'UNAVAILABLE',
        targetLadder: 'UNAVAILABLE',
        riskReward: 'UNAVAILABLE',
      },
      recomputedPrimaryRr: null,
      recomputedStopDistancePct: null,
      recomputedEntryDeviationPct: null,
      reasons: ['No directional candidate selected for multi-target risk geometry validation'],
    };
  }

  const {
    direction,
    referenceEntry: entry,
    currentMarketPrice,
    entryZoneLow,
    entryZoneHigh,
    invalidationPrice: inv,
    stopLossReference: stop,
    targets,
  } = plan;

  // 1. Entry Zone Check
  let entryZone: CheckStatus = 'PASS';
  if (
    entry === null ||
    entryZoneLow === null ||
    entryZoneHigh === null ||
    !Number.isFinite(entry) ||
    !Number.isFinite(entryZoneLow) ||
    !Number.isFinite(entryZoneHigh) ||
    entry <= 0 ||
    entryZoneLow <= 0 ||
    entryZoneHigh <= 0
  ) {
    entryZone = 'FAIL';
    reasons.push('Missing or non-positive reference entry or entry zone bounds');
  } else if (!(entryZoneLow <= entry && entry <= entryZoneHigh)) {
    entryZone = 'FAIL';
    reasons.push(
      `Reference entry (${entry}) falls outside entry zone [${entryZoneLow}, ${entryZoneHigh}]`
    );
  } else if (
    inv !== null &&
    Number.isFinite(inv) &&
    ((direction === 'LONG' && entryZoneLow <= inv) || (direction === 'SHORT' && entryZoneHigh >= inv))
  ) {
    entryZone = 'FAIL';
    reasons.push(
      `Entry zone [${entryZoneLow}, ${entryZoneHigh}] overlaps structural invalidation (${inv})`
    );
  }

  // 2. Entry Deviation Check (live/current quote vs reference entry)
  let entryDeviation: CheckStatus = 'PASS';
  let recomputedEntryDeviationPct: number | null = null;
  if (entry === null || !Number.isFinite(entry) || entry <= 0) {
    entryDeviation = 'UNAVAILABLE';
  } else {
    const comparePrice =
      currentMarketPrice !== null && Number.isFinite(currentMarketPrice) && currentMarketPrice > 0
        ? currentMarketPrice
        : entry;
    recomputedEntryDeviationPct = Number(((Math.abs(comparePrice - entry) / entry) * 100).toFixed(4));
    if (recomputedEntryDeviationPct > thresholds.maxEntryDeviationPct + 1e-6) {
      entryDeviation = 'FAIL';
      reasons.push(
        `Entry deviation ${recomputedEntryDeviationPct.toFixed(3)}% exceeds maximum ${thresholds.maxEntryDeviationPct}% (market=${comparePrice}, ref=${entry})`
      );
    }
  }

  // 3. Stop Geometry & Stop Distance Check
  let stopGeometry: CheckStatus = 'PASS';
  let stopDistance: CheckStatus = 'PASS';
  let recomputedStopDistancePct: number | null = null;

  if (
    entry === null ||
    stop === null ||
    !Number.isFinite(entry) ||
    !Number.isFinite(stop) ||
    entry <= 0 ||
    stop <= 0
  ) {
    stopGeometry = 'FAIL';
    stopDistance = 'UNAVAILABLE';
    reasons.push('Missing or non-positive entry/stop-loss price reference');
  } else {
    if (direction === 'LONG') {
      if (!(stop < entry)) {
        stopGeometry = 'FAIL';
        reasons.push(`Invalid LONG stop ordering: Stop (${stop}) must be strictly below Entry (${entry})`);
      }
      if (inv !== null && Number.isFinite(inv) && !(stop <= inv && inv < entry)) {
        stopGeometry = 'FAIL';
        reasons.push(
          `Invalid LONG invalidation ordering: expected Stop (${stop}) <= Invalidation (${inv}) < Entry (${entry})`
        );
      }
    } else {
      if (!(stop > entry)) {
        stopGeometry = 'FAIL';
        reasons.push(`Invalid SHORT stop ordering: Stop (${stop}) must be strictly above Entry (${entry})`);
      }
      if (inv !== null && Number.isFinite(inv) && !(entry < inv && inv <= stop)) {
        stopGeometry = 'FAIL';
        reasons.push(
          `Invalid SHORT invalidation ordering: expected Entry (${entry}) < Invalidation (${inv}) <= Stop (${stop})`
        );
      }
    }

    if (stopGeometry === 'PASS') {
      const risk = Math.abs(entry - stop);
      recomputedStopDistancePct = Number(((risk / entry) * 100).toFixed(4));
      if (recomputedStopDistancePct > thresholds.maxStopDistancePct + 1e-6) {
        stopDistance = 'FAIL';
        reasons.push(
          `Stop distance ${recomputedStopDistancePct.toFixed(2)}% exceeds maximum ${thresholds.maxStopDistancePct}%`
        );
      }
    } else {
      stopDistance = 'UNAVAILABLE';
    }
  }

  // 4. Target 1-2-3 Ladder Strict Ordering & Monotonicity Check
  let targetLadder: CheckStatus = 'PASS';
  let riskReward: CheckStatus = 'PASS';
  let recomputedPrimaryRr: number | null = null;

  const t1 = targets.find((t) => t.level === 'T1');
  const t2 = targets.find((t) => t.level === 'T2');
  const t3 = targets.find((t) => t.level === 'T3');

  if (targets.length !== 3 || !t1 || !t2 || !t3) {
    targetLadder = 'FAIL';
    riskReward = 'UNAVAILABLE';
    reasons.push(`Multi-target ladder requires exactly 3 targets (T1, T2, T3); found ${targets.length}`);
  } else if (
    !Number.isFinite(t1.price) ||
    !Number.isFinite(t2.price) ||
    !Number.isFinite(t3.price) ||
    t1.price <= 0 ||
    t2.price <= 0 ||
    t3.price <= 0
  ) {
    targetLadder = 'FAIL';
    riskReward = 'FAIL';
    reasons.push(
      `All target prices must be strictly positive finite numbers (T1=${t1.price}, T2=${t2.price}, T3=${t3.price})`
    );
  } else if (entry !== null && stop !== null && stopGeometry === 'PASS') {
    const ordered =
      direction === 'LONG'
        ? entryZoneHigh !== null && entryZoneHigh < t1.price && t1.price < t2.price && t2.price < t3.price
        : entryZoneLow !== null && t3.price < t2.price && t2.price < t1.price && t1.price < entryZoneLow;

    if (!ordered) {
      targetLadder = 'FAIL';
      reasons.push(
        direction === 'LONG'
          ? `Invalid LONG target progression: expected EntryZoneHigh (${entryZoneHigh}) < T1 (${t1.price}) < T2 (${t2.price}) < T3 (${t3.price})`
          : `Invalid SHORT target progression: expected 0 < T3 (${t3.price}) < T2 (${t2.price}) < T1 (${t1.price}) < EntryZoneLow (${entryZoneLow})`
      );
    }

    // Recompute exact R:R against primary target T3 using shared Phase 4 validator
    const baseValidation = validateRiskGeometryAndReward({
      direction,
      referenceEntry: entry,
      stopLossReference: stop,
      targetReference: t3.price,
      invalidationPrice: inv,
      requiredRiskReward: thresholds.minRiskReward,
    });
    recomputedPrimaryRr = baseValidation.riskRewardRatio;

    const risk = Math.abs(entry - stop);
    const rr1 = Math.abs(t1.price - entry) / risk;
    const rr2 = Math.abs(t2.price - entry) / risk;
    const rr3 = Math.abs(t3.price - entry) / risk;

    if (!(rr1 > 0 && rr1 < rr2 && rr2 < rr3)) {
      targetLadder = 'FAIL';
      reasons.push(
        `Non-monotonic target R:R multiples (T1=${rr1.toFixed(2)}R, T2=${rr2.toFixed(2)}R, T3=${rr3.toFixed(2)}R)`
      );
    }

    // Detect tampered reported R:R on individual targets
    if (
      Math.abs(rr1 - t1.rrMultiple) > 0.05 ||
      Math.abs(rr2 - t2.rrMultiple) > 0.05 ||
      Math.abs(rr3 - t3.rrMultiple) > 0.05
    ) {
      targetLadder = 'FAIL';
      reasons.push('Reported target R:R multiples do not match recomputed prices');
    }

    if (baseValidation.riskRewardStatus !== 'PASS') {
      riskReward = 'FAIL';
      reasons.push(...baseValidation.reasons);
    }
  } else {
    targetLadder = 'UNAVAILABLE';
    riskReward = 'UNAVAILABLE';
  }

  const checks: MultiTargetRiskChecks = {
    entryZone,
    entryDeviation,
    stopGeometry,
    stopDistance,
    targetLadder,
    riskReward,
  };

  const allStatuses = Object.values(checks);
  const overallStatus: CheckStatus = allStatuses.includes('BLOCKED')
    ? 'BLOCKED'
    : allStatuses.includes('FAIL')
      ? 'FAIL'
      : allStatuses.includes('UNAVAILABLE')
        ? 'UNAVAILABLE'
        : 'PASS';

  return {
    valid: overallStatus === 'PASS' && reasons.length === 0,
    overallStatus,
    checks,
    recomputedPrimaryRr,
    recomputedStopDistancePct,
    recomputedEntryDeviationPct,
    reasons,
  };
}

function emptyPlan(params: {
  direction: CandidateDirection;
  status: CheckStatus;
  cfg: AutoSignalRiskConfig;
  evaluatedAt: string;
  currentMarketPrice: number | null;
  checks: MultiTargetRiskChecks;
  rejectionReasons?: string[];
  blockingReasons?: string[];
}): MultiTargetRiskPlan {
  return {
    direction: params.direction,
    status: params.status,
    validGeometry: false,
    referenceEntry: null,
    currentMarketPrice: params.currentMarketPrice,
    entryZoneLow: null,
    entryZoneHigh: null,
    entryDeviationPct: null,
    maxEntryDeviationPct: params.cfg.maxEntryDeviationPct,
    entryTrigger: null,
    invalidationPrice: null,
    stopLossReference: null,
    stopDistancePrice: null,
    stopDistancePct: null,
    stopDistanceAtr: null,
    maxStopDistancePct: params.cfg.maxStopDistancePct,
    targets: [],
    primaryTargetPrice: null,
    riskRewardRatio: null,
    minRiskReward: params.cfg.minRiskReward,
    signalExpiryMinutes: params.cfg.signalExpiryMinutes,
    expiresAt: null,
    checks: params.checks,
    rationale: [],
    invalidationConditions: [],
    rejectionReasons: params.rejectionReasons ?? [],
    blockingReasons: params.blockingReasons ?? [],
    evaluatedAt: params.evaluatedAt,
    signal_approved: false,
    execution_enabled: false,
  };
}

/**
 * Phase F: Upgraded Deterministic Entry / Stop-Loss / Target 1-2-3 Engine.
 *
 * Computes:
 *  - Reference entry, bounded Entry Zone [low, high], deterministic entry trigger rule
 *  - Live entry deviation check against maxEntryDeviationPct
 *  - Swing-anchored structural invalidation & 0.25 ATR stop-loss buffer
 *  - Stop distance check against maxStopDistancePct
 *  - Strict 3-level Target Ladder (T1, T2, T3) with optional structural confluence snapping
 *  - Independent verification via validateMultiTargetRiskGeometry
 *
 * Missing data or invalid geometry always fails closed.
 * Never sets signal_approved = true or execution_enabled = true.
 */
export function buildMultiTargetRiskPlan(input: MultiTargetRiskPlanInput): MultiTargetRiskPlan {
  const nowMs = input.nowMs ?? Date.now();
  const evaluatedAt = new Date(nowMs).toISOString();
  const cfg = resolveRiskConfig(input.riskConfig);
  const currentMarketPrice =
    input.currentMarketPrice !== undefined &&
    input.currentMarketPrice !== null &&
    Number.isFinite(input.currentMarketPrice) &&
    input.currentMarketPrice > 0
      ? input.currentMarketPrice
      : null;

  const cfgErrors = isValidRiskConfig(cfg);
  if (cfgErrors.length > 0) {
    return emptyPlan({
      direction: input.direction,
      status: 'BLOCKED',
      cfg,
      evaluatedAt,
      currentMarketPrice,
      checks: {
        entryZone: 'BLOCKED',
        entryDeviation: 'BLOCKED',
        stopGeometry: 'BLOCKED',
        stopDistance: 'BLOCKED',
        targetLadder: 'BLOCKED',
        riskReward: 'BLOCKED',
      },
      blockingReasons: cfgErrors,
    });
  }

  if (input.direction === 'NONE') {
    return emptyPlan({
      direction: 'NONE',
      status: 'UNAVAILABLE',
      cfg,
      evaluatedAt,
      currentMarketPrice,
      checks: {
        entryZone: 'UNAVAILABLE',
        entryDeviation: 'UNAVAILABLE',
        stopGeometry: 'UNAVAILABLE',
        stopDistance: 'UNAVAILABLE',
        targetLadder: 'UNAVAILABLE',
        riskReward: 'UNAVAILABLE',
      },
      rejectionReasons: ['No directional candidate selected; refusing to construct synthetic Entry/SL/Target plan'],
    });
  }

  if (!input.technical || !input.structure) {
    return emptyPlan({
      direction: input.direction,
      status: 'BLOCKED',
      cfg,
      evaluatedAt,
      currentMarketPrice,
      checks: {
        entryZone: 'BLOCKED',
        entryDeviation: 'BLOCKED',
        stopGeometry: 'BLOCKED',
        stopDistance: 'BLOCKED',
        targetLadder: 'BLOCKED',
        riskReward: 'BLOCKED',
      },
      blockingReasons: ['Technical indicators or market structure unavailable for Entry/SL/Target calculation'],
    });
  }

  const { technical, structure, direction } = input;
  const atr = technical.volatility.atr14;
  const entry = technical.latestClose;

  if (atr === null || !Number.isFinite(atr) || atr <= 0 || !Number.isFinite(entry) || entry <= 0) {
    return emptyPlan({
      direction,
      status: 'BLOCKED',
      cfg,
      evaluatedAt,
      currentMarketPrice,
      checks: {
        entryZone: 'BLOCKED',
        entryDeviation: 'BLOCKED',
        stopGeometry: 'BLOCKED',
        stopDistance: 'BLOCKED',
        targetLadder: 'BLOCKED',
        riskReward: 'BLOCKED',
      },
      blockingReasons: ['ATR 14 or latest closed candle price unavailable for structural stop-loss calculation'],
    });
  }

  // Structural invalidation anchor (strictly confirmed swing low for LONG, swing high for SHORT)
  const anchorSwing = direction === 'LONG' ? structure.recentSwingLow : structure.recentSwingHigh;
  if (!anchorSwing || !Number.isFinite(anchorSwing.price) || anchorSwing.price <= 0) {
    return emptyPlan({
      direction,
      status: 'BLOCKED',
      cfg,
      evaluatedAt,
      currentMarketPrice,
      checks: {
        entryZone: 'UNAVAILABLE',
        entryDeviation: 'UNAVAILABLE',
        stopGeometry: 'BLOCKED',
        stopDistance: 'UNAVAILABLE',
        targetLadder: 'UNAVAILABLE',
        riskReward: 'UNAVAILABLE',
      },
      blockingReasons: [
        direction === 'LONG'
          ? 'No confirmed recent swing low available to anchor LONG structural invalidation'
          : 'No confirmed recent swing high available to anchor SHORT structural invalidation',
      ],
    });
  }

  const invalidationPrice = roundPrice(anchorSwing.price);
  const stopLossReference = roundPrice(
    direction === 'LONG' ? invalidationPrice - 0.25 * atr : invalidationPrice + 0.25 * atr
  );
  const referenceEntry = roundPrice(entry);

  // Entry Zone: half-width bounded by min(0.25 * ATR, 50% of maxEntryDeviationPct, 35% of invalidation cushion)
  const devBand = referenceEntry * (cfg.maxEntryDeviationPct / 100) * 0.5;
  const atrBand = atr * 0.25;
  const invCushion = Math.abs(referenceEntry - invalidationPrice) * 0.35;
  const halfZone = Math.max(0, Math.min(devBand, atrBand, invCushion));

  const entryZoneLow = roundPrice(referenceEntry - halfZone);
  const entryZoneHigh = roundPrice(referenceEntry + halfZone);

  const alignedEvent = [...structure.events]
    .reverse()
    .find((e) => e.direction === (direction === 'LONG' ? 'BULLISH' : 'BEARISH'));

  const entryTrigger =
    direction === 'LONG'
      ? `LONG entry zone [${entryZoneLow} – ${entryZoneHigh}]${
          alignedEvent ? ` holding above ${alignedEvent.type} level ${roundPrice(alignedEvent.level)}` : ''
        }; invalidated on closed bar below ${invalidationPrice}.`
      : `SHORT entry zone [${entryZoneLow} – ${entryZoneHigh}]${
          alignedEvent ? ` holding below ${alignedEvent.type} level ${roundPrice(alignedEvent.level)}` : ''
        }; invalidated on closed bar above ${invalidationPrice}.`;

  const riskDistance =
    direction === 'LONG' ? referenceEntry - stopLossReference : stopLossReference - referenceEntry;

  if (riskDistance <= 0 || stopLossReference <= 0) {
    return emptyPlan({
      direction,
      status: 'FAIL',
      cfg,
      evaluatedAt,
      currentMarketPrice,
      checks: {
        entryZone: 'FAIL',
        entryDeviation: 'UNAVAILABLE',
        stopGeometry: 'FAIL',
        stopDistance: 'UNAVAILABLE',
        targetLadder: 'UNAVAILABLE',
        riskReward: 'UNAVAILABLE',
      },
      rejectionReasons: [
        `Invalid ${direction} structural ordering: reference entry (${referenceEntry}), invalidation (${invalidationPrice}), stop (${stopLossReference})`,
      ],
    });
  }

  // Deterministic Target 1, Target 2, Target 3 R-multiples scaled monotonically to minRiskReward
  const reqRr = cfg.minRiskReward;
  const t1BaseRr = Number(Math.max(0.5, Math.min(reqRr * 0.5, reqRr - 0.5)).toFixed(3));
  const t2BaseRr = Number(Math.max(t1BaseRr + 0.25, Math.min(reqRr * 0.75, reqRr - 0.25)).toFixed(3));
  const t3BaseRr = Number(reqRr.toFixed(3));

  const structuralCandidates = collectStructuralTargetCandidates(direction, referenceEntry, structure);
  const sign = direction === 'LONG' ? 1 : -1;

  const t1Raw = findConfluentStructuralTarget({
    direction,
    entry: referenceEntry,
    risk: riskDistance,
    projectedPrice: referenceEntry + sign * riskDistance * t1BaseRr,
    projectedRr: t1BaseRr,
    minAllowedRr: Math.max(0.4, t1BaseRr * 0.85),
    maxAllowedRr: t2BaseRr - 0.15,
    candidates: structuralCandidates,
  });

  const t2Raw = findConfluentStructuralTarget({
    direction,
    entry: referenceEntry,
    risk: riskDistance,
    projectedPrice: referenceEntry + sign * riskDistance * t2BaseRr,
    projectedRr: t2BaseRr,
    minAllowedRr: Math.max(t1Raw.rrMultiple + 0.15, t2BaseRr * 0.85),
    maxAllowedRr: t3BaseRr - 0.15,
    candidates: structuralCandidates,
  });

  const t3Raw = findConfluentStructuralTarget({
    direction,
    entry: referenceEntry,
    risk: riskDistance,
    projectedPrice: referenceEntry + sign * riskDistance * t3BaseRr,
    projectedRr: t3BaseRr,
    minAllowedRr: t3BaseRr, // T3 must NEVER drop below configured minRiskReward
    maxAllowedRr: t3BaseRr * 1.15,
    candidates: structuralCandidates,
  });

  const makeTarget = (
    level: 'T1' | 'T2' | 'T3',
    label: string,
    raw: { price: number; rrMultiple: number; basis: RiskTargetBasis; structuralRef: string | null }
  ): MultiTargetLevel => ({
    level,
    label,
    price: raw.price,
    rrMultiple: raw.rrMultiple,
    distancePct: Number(((Math.abs(raw.price - referenceEntry) / referenceEntry) * 100).toFixed(3)),
    basis: raw.basis,
    structuralRef: raw.structuralRef,
    verified:
      raw.price > 0 &&
      (direction === 'LONG' ? raw.price > entryZoneHigh : raw.price < entryZoneLow) &&
      (level !== 'T3' || raw.rrMultiple + 1e-4 >= reqRr),
  });

  const targets: MultiTargetLevel[] = [
    makeTarget('T1', 'Target 1 (Initial Milestone)', t1Raw),
    makeTarget('T2', 'Target 2 (Intermediate Objective)', t2Raw),
    makeTarget('T3', `Target 3 (Full 1:${reqRr} Research Objective)`, t3Raw),
  ];

  // Independent self-validation of every invariant
  const validation = validateMultiTargetRiskGeometry(
    {
      direction,
      referenceEntry,
      currentMarketPrice: currentMarketPrice ?? referenceEntry,
      entryZoneLow,
      entryZoneHigh,
      invalidationPrice,
      stopLossReference,
      targets,
    },
    {
      minRiskReward: cfg.minRiskReward,
      maxEntryDeviationPct: cfg.maxEntryDeviationPct,
      maxStopDistancePct: cfg.maxStopDistancePct,
    }
  );

  const valid = validation.valid;
  const stopDistancePrice = Number(riskDistance.toFixed(8));
  const stopDistancePct = validation.recomputedStopDistancePct;
  const stopDistanceAtr = Number((riskDistance / atr).toFixed(3));
  const expiresAt = new Date(nowMs + cfg.signalExpiryMinutes * 60_000).toISOString();

  const rationale: string[] = valid
    ? [
        `${direction} reference entry ${referenceEntry} inside bounded zone [${entryZoneLow} – ${entryZoneHigh}] (deviation ${validation.recomputedEntryDeviationPct?.toFixed(3)}% <= ${cfg.maxEntryDeviationPct}%).`,
        `Structural invalidation anchored at confirmed ${anchorSwing.label} (${invalidationPrice}) with 0.25 ATR (${roundPrice(0.25 * atr)}) buffer -> SL ${stopLossReference} (${stopDistancePct?.toFixed(2)}% / ${stopDistanceAtr.toFixed(2)} ATR <= ${cfg.maxStopDistancePct}%).`,
        `Verified 3-target ladder: T1=${targets[0].price} (${targets[0].rrMultiple.toFixed(2)}R), T2=${targets[1].price} (${targets[1].rrMultiple.toFixed(2)}R), T3=${targets[2].price} (${targets[2].rrMultiple.toFixed(2)}R >= 1:${reqRr}).`,
      ]
    : [];

  const invalidationConditions: string[] = [
    direction === 'LONG'
      ? `Closed candle below structural swing-low invalidation (${invalidationPrice}) or stop-loss reference (${stopLossReference})`
      : `Closed candle above structural swing-high invalidation (${invalidationPrice}) or stop-loss reference (${stopLossReference})`,
    direction === 'LONG'
      ? 'Bearish CHOCH or fast EMA crossing below mid EMA before entry trigger'
      : 'Bullish CHOCH or fast EMA crossing above mid EMA before entry trigger',
    `Signal expires automatically if untriggered after ${cfg.signalExpiryMinutes} minutes (${expiresAt})`,
  ];

  return {
    direction,
    status: validation.overallStatus,
    validGeometry: valid,
    referenceEntry,
    currentMarketPrice: currentMarketPrice ?? referenceEntry,
    entryZoneLow,
    entryZoneHigh,
    entryDeviationPct: validation.recomputedEntryDeviationPct,
    maxEntryDeviationPct: cfg.maxEntryDeviationPct,
    entryTrigger,
    invalidationPrice,
    stopLossReference,
    stopDistancePrice,
    stopDistancePct,
    stopDistanceAtr,
    maxStopDistancePct: cfg.maxStopDistancePct,
    targets,
    primaryTargetPrice: targets[2]?.price ?? null,
    riskRewardRatio: validation.recomputedPrimaryRr,
    minRiskReward: cfg.minRiskReward,
    signalExpiryMinutes: cfg.signalExpiryMinutes,
    expiresAt: valid ? expiresAt : null,
    checks: validation.checks,
    rationale,
    invalidationConditions,
    rejectionReasons: validation.overallStatus === 'FAIL' ? validation.reasons : [],
    blockingReasons: validation.overallStatus === 'BLOCKED' ? validation.reasons : [],
    evaluatedAt,
    signal_approved: false,
    execution_enabled: false,
  };
}
