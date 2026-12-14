import type {
  CandidateDirection,
  CheckStatus,
  MarketStructureResult,
  ResearchSetupResult,
  TechnicalAnalysisResult,
} from '../../src/types/market.ts';

export const DEFAULT_RISK_REWARD_REFERENCE = 3;
export const MIN_RISK_REWARD_REFERENCE = 1;
export const MAX_RISK_REWARD_REFERENCE = 5;

export interface RiskGeometryValidationInput {
  direction: CandidateDirection;
  referenceEntry: number | null;
  stopLossReference: number | null;
  targetReference: number | null;
  invalidationPrice?: number | null;
  requiredRiskReward: number;
}

export interface RiskGeometryValidationResult {
  validGeometry: boolean;
  geometryStatus: CheckStatus;
  riskRewardStatus: CheckStatus;
  riskDistance: number | null;
  rewardDistance: number | null;
  riskRewardRatio: number | null;
  reasons: string[];
}

/**
 * Pure deterministic validator for entry / stop-loss / target geometry and R:R ratio.
 * Shared by the Risk Setup engine and the Independent Research Verifier.
 */
export function validateRiskGeometryAndReward(
  input: RiskGeometryValidationInput
): RiskGeometryValidationResult {
  const reasons: string[] = [];

  if (input.direction === 'NONE') {
    return {
      validGeometry: false,
      geometryStatus: 'UNAVAILABLE',
      riskRewardStatus: 'UNAVAILABLE',
      riskDistance: null,
      rewardDistance: null,
      riskRewardRatio: null,
      reasons: ['No directional candidate selected for risk geometry validation'],
    };
  }

  const { referenceEntry: entry, stopLossReference: stop, targetReference: target } = input;
  const inv = input.invalidationPrice ?? null;

  if (
    entry === null ||
    stop === null ||
    target === null ||
    !Number.isFinite(entry) ||
    !Number.isFinite(stop) ||
    !Number.isFinite(target)
  ) {
    return {
      validGeometry: false,
      geometryStatus: 'FAIL',
      riskRewardStatus: 'UNAVAILABLE',
      riskDistance: null,
      rewardDistance: null,
      riskRewardRatio: null,
      reasons: ['Missing or non-finite entry, stop-loss, or target reference price'],
    };
  }

  if (entry <= 0 || stop <= 0 || target <= 0) {
    reasons.push(`Prices must be strictly positive (Entry=${entry}, Stop=${stop}, Target=${target})`);
  }

  if (input.direction === 'LONG') {
    if (!(stop < entry && target > entry)) {
      reasons.push(
        `Invalid LONG ordering: expected Stop (${stop}) < Entry (${entry}) < Target (${target})`
      );
    }
    if (inv !== null && Number.isFinite(inv) && !(stop <= inv && inv < entry)) {
      reasons.push(
        `Invalid LONG invalidation ordering: expected Stop (${stop}) <= Invalidation (${inv}) < Entry (${entry})`
      );
    }
  } else {
    if (!(target < entry && stop > entry)) {
      reasons.push(
        `Invalid SHORT ordering: expected Target (${target}) < Entry (${entry}) < Stop (${stop})`
      );
    }
    if (inv !== null && Number.isFinite(inv) && !(entry < inv && inv <= stop)) {
      reasons.push(
        `Invalid SHORT invalidation ordering: expected Entry (${entry}) < Invalidation (${inv}) <= Stop (${stop})`
      );
    }
  }

  if (reasons.length > 0) {
    return {
      validGeometry: false,
      geometryStatus: 'FAIL',
      riskRewardStatus: 'UNAVAILABLE',
      riskDistance: null,
      rewardDistance: null,
      riskRewardRatio: null,
      reasons,
    };
  }

  const riskDistance = Math.abs(entry - stop);
  const rewardDistance = Math.abs(target - entry);
  const riskRewardRatio = riskDistance > 0 ? rewardDistance / riskDistance : null;

  if (
    !Number.isFinite(input.requiredRiskReward) ||
    input.requiredRiskReward < MIN_RISK_REWARD_REFERENCE ||
    input.requiredRiskReward > MAX_RISK_REWARD_REFERENCE
  ) {
    return {
      validGeometry: true,
      geometryStatus: 'PASS',
      riskRewardStatus: 'FAIL',
      riskDistance,
      rewardDistance,
      riskRewardRatio,
      reasons: [
        `Configured risk-reward reference (${input.requiredRiskReward}) outside supported range 1:${MIN_RISK_REWARD_REFERENCE} to 1:${MAX_RISK_REWARD_REFERENCE}`,
      ],
    };
  }

  if (riskRewardRatio === null || !Number.isFinite(riskRewardRatio)) {
    return {
      validGeometry: true,
      geometryStatus: 'PASS',
      riskRewardStatus: 'FAIL',
      riskDistance,
      rewardDistance,
      riskRewardRatio: null,
      reasons: ['Unable to compute valid finite risk-reward ratio'],
    };
  }

  if (riskRewardRatio + 1e-4 < input.requiredRiskReward) {
    return {
      validGeometry: true,
      geometryStatus: 'PASS',
      riskRewardStatus: 'FAIL',
      riskDistance,
      rewardDistance,
      riskRewardRatio,
      reasons: [
        `Actual risk-reward ratio (1:${riskRewardRatio.toFixed(2)}) is below required minimum 1:${input.requiredRiskReward.toFixed(2)}`,
      ],
    };
  }

  return {
    validGeometry: true,
    geometryStatus: 'PASS',
    riskRewardStatus: 'PASS',
    riskDistance,
    rewardDistance,
    riskRewardRatio,
    reasons: [],
  };
}

export function buildResearchSetup(params: {
  technical: TechnicalAnalysisResult | null;
  structure: MarketStructureResult | null;
  riskRewardReference?: number;
}): ResearchSetupResult {
  const rawRr = params.riskRewardReference ?? DEFAULT_RISK_REWARD_REFERENCE;

  if (
    !Number.isFinite(rawRr) ||
    rawRr < MIN_RISK_REWARD_REFERENCE ||
    rawRr > MAX_RISK_REWARD_REFERENCE
  ) {
    return {
      exists: false,
      validGeometry: false,
      status: 'FAIL',
      geometryStatus: 'UNAVAILABLE',
      riskRewardStatus: 'FAIL',
      direction: 'NONE',
      referenceEntry: null,
      invalidationPrice: null,
      stopLossReference: null,
      targetReference: null,
      riskDistance: null,
      rewardDistance: null,
      riskRewardRatio: null,
      configuredRiskReward: rawRr,
      atrDistance: null,
      rationale: [],
      invalidationConditions: [],
      rejectionReasons: [
        `Configured risk-reward reference (${rawRr}) is outside allowed bounds 1:${MIN_RISK_REWARD_REFERENCE} to 1:${MAX_RISK_REWARD_REFERENCE}`,
      ],
    };
  }

  const configuredRiskReward = rawRr;

  if (!params.technical || !params.structure) {
    return {
      exists: false,
      validGeometry: false,
      status: 'BLOCKED',
      geometryStatus: 'BLOCKED',
      riskRewardStatus: 'BLOCKED',
      direction: 'NONE',
      referenceEntry: null,
      invalidationPrice: null,
      stopLossReference: null,
      targetReference: null,
      riskDistance: null,
      rewardDistance: null,
      riskRewardRatio: null,
      configuredRiskReward,
      atrDistance: null,
      rationale: [],
      invalidationConditions: [],
      rejectionReasons: ['Technical analysis or market structure data unavailable'],
    };
  }

  const { technical, structure } = params;
  const trendBias = technical.trend.directionalBias;
  const structBias = structure.structureBias;
  const atr = technical.volatility.atr14;
  const entry = technical.latestClose;

  let direction: CandidateDirection = 'NONE';
  if (trendBias === 'BULLISH' && structBias === 'BULLISH') {
    direction = 'LONG';
  } else if (trendBias === 'BEARISH' && structBias === 'BEARISH') {
    direction = 'SHORT';
  }

  if (direction === 'NONE') {
    return {
      exists: false,
      validGeometry: false,
      status: 'UNAVAILABLE',
      geometryStatus: 'UNAVAILABLE',
      riskRewardStatus: 'UNAVAILABLE',
      direction: 'NONE',
      referenceEntry: null,
      invalidationPrice: null,
      stopLossReference: null,
      targetReference: null,
      riskDistance: null,
      rewardDistance: null,
      riskRewardRatio: null,
      configuredRiskReward,
      atrDistance: null,
      rationale: [],
      invalidationConditions: [],
      rejectionReasons: [
        `Required aligned price structure absent: EMA trend=${trendBias}, swing structure=${structBias}. Refusing to force a setup.`,
      ],
    };
  }

  if (atr === null || !Number.isFinite(atr) || atr <= 0 || !Number.isFinite(entry) || entry <= 0) {
    return {
      exists: false,
      validGeometry: false,
      status: 'BLOCKED',
      geometryStatus: 'BLOCKED',
      riskRewardStatus: 'BLOCKED',
      direction,
      referenceEntry: null,
      invalidationPrice: null,
      stopLossReference: null,
      targetReference: null,
      riskDistance: null,
      rewardDistance: null,
      riskRewardRatio: null,
      configuredRiskReward,
      atrDistance: null,
      rationale: [],
      invalidationConditions: [],
      rejectionReasons: ['ATR 14 or reference close price unavailable for structural stop calculation'],
    };
  }

  const rejectionReasons: string[] = [];
  let missingAnchor = false;
  let invalidationPrice: number | null = null;
  let stopLossReference: number | null = null;
  let targetReference: number | null = null;
  const rationale: string[] = [];
  const invalidationConditions: string[] = [];

  if (direction === 'LONG') {
    if (!structure.recentSwingLow) {
      missingAnchor = true;
      rejectionReasons.push('No confirmed recent swing low available to anchor LONG invalidation');
    } else {
      invalidationPrice = structure.recentSwingLow.price;
      // Place stop reference 0.25 ATR beyond swing low invalidation
      stopLossReference = invalidationPrice - 0.25 * atr;
      const risk = entry - stopLossReference;
      if (risk <= 0 || invalidationPrice >= entry || stopLossReference <= 0) {
        rejectionReasons.push(
          `Invalid LONG geometry: reference entry (${entry}) must exceed swing low invalidation (${invalidationPrice}) and stop (${stopLossReference})`
        );
      } else {
        targetReference = entry + risk * configuredRiskReward;
        rationale.push(
          `EMA trend (${trendBias}) aligns with bullish swing structure (${structure.recentSwingHigh?.label ?? 'HIGH'}/${structure.recentSwingLow.label})`,
          `Structural invalidation anchored at recent swing low (${invalidationPrice}) with 0.25 ATR buffer`,
          `Target reference projected at 1:${configuredRiskReward} risk-reward multiple from reference close`
        );
        invalidationConditions.push(
          `Closed candle below swing low invalidation (${invalidationPrice})`,
          `Bearish CHOCH or EMA 20 crossing below EMA 50`
        );
      }
    }
  } else {
    if (!structure.recentSwingHigh) {
      missingAnchor = true;
      rejectionReasons.push('No confirmed recent swing high available to anchor SHORT invalidation');
    } else {
      invalidationPrice = structure.recentSwingHigh.price;
      stopLossReference = invalidationPrice + 0.25 * atr;
      const risk = stopLossReference - entry;
      if (risk <= 0 || invalidationPrice <= entry) {
        rejectionReasons.push(
          `Invalid SHORT geometry: reference entry (${entry}) is not below swing high invalidation (${invalidationPrice})`
        );
      } else {
        targetReference = entry - risk * configuredRiskReward;
        if (targetReference <= 0) {
          rejectionReasons.push(`Invalid SHORT target geometry: projected target (${targetReference}) <= 0`);
        } else {
          rationale.push(
            `EMA trend (${trendBias}) aligns with bearish swing structure (${structure.recentSwingHigh.label}/${structure.recentSwingLow?.label ?? 'LOW'})`,
            `Structural invalidation anchored at recent swing high (${invalidationPrice}) with 0.25 ATR buffer`,
            `Target reference projected at 1:${configuredRiskReward} risk-reward multiple from reference close`
          );
          invalidationConditions.push(
            `Closed candle above swing high invalidation (${invalidationPrice})`,
            `Bullish CHOCH or EMA 20 crossing above EMA 50`
          );
        }
      }
    }
  }

  if (missingAnchor) {
    return {
      exists: false,
      validGeometry: false,
      status: 'BLOCKED',
      geometryStatus: 'BLOCKED',
      riskRewardStatus: 'UNAVAILABLE',
      direction,
      referenceEntry: null,
      invalidationPrice: null,
      stopLossReference: null,
      targetReference: null,
      riskDistance: null,
      rewardDistance: null,
      riskRewardRatio: null,
      configuredRiskReward,
      atrDistance: null,
      rationale: [],
      invalidationConditions: [],
      rejectionReasons,
    };
  }

  const validation = validateRiskGeometryAndReward({
    direction,
    referenceEntry: entry,
    stopLossReference,
    targetReference,
    invalidationPrice,
    requiredRiskReward: configuredRiskReward,
  });

  if (rejectionReasons.length === 0 && validation.reasons.length > 0) {
    rejectionReasons.push(...validation.reasons);
  }

  const valid =
    rejectionReasons.length === 0 &&
    validation.validGeometry &&
    validation.geometryStatus === 'PASS' &&
    validation.riskRewardStatus === 'PASS';

  const atrDistance =
    valid && validation.riskDistance !== null && atr > 0 ? validation.riskDistance / atr : null;

  return {
    exists: valid,
    validGeometry: valid,
    status: valid ? 'PASS' : 'FAIL',
    geometryStatus: valid ? 'PASS' : validation.geometryStatus,
    riskRewardStatus: valid ? 'PASS' : validation.riskRewardStatus,
    direction,
    referenceEntry: valid ? entry : null,
    invalidationPrice: valid ? invalidationPrice : null,
    stopLossReference: valid ? stopLossReference : null,
    targetReference: valid ? targetReference : null,
    riskDistance: valid ? validation.riskDistance : null,
    rewardDistance: valid ? validation.rewardDistance : null,
    riskRewardRatio: valid ? validation.riskRewardRatio : null,
    configuredRiskReward,
    atrDistance,
    rationale: valid ? rationale : [],
    invalidationConditions: valid ? invalidationConditions : [],
    rejectionReasons,
  };
}
