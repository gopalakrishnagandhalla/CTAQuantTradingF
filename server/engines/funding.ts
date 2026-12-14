import type {
  CandidateDirection,
  FundingConfig,
  FundingConfirmationResult,
  FundingSnapshot,
} from '../../src/types/market.ts';

export const DEFAULT_FUNDING_CONFIG: FundingConfig = {
  maxAdverseFundingBps: 5,
};

export function evaluateFundingConfirmation(
  funding: FundingSnapshot | null,
  candidateDirection: CandidateDirection,
  config: FundingConfig = DEFAULT_FUNDING_CONFIG,
  nowMs = Date.now()
): FundingConfirmationResult {
  const evaluatedAt = new Date(nowMs).toISOString();

  if (!Number.isFinite(config.maxAdverseFundingBps) || config.maxAdverseFundingBps < 0) {
    return {
      status: 'BLOCKED',
      fundingRate: funding?.fundingRate ?? null,
      fundingRateBps:
        funding && funding.fundingRate !== null && Number.isFinite(funding.fundingRate)
          ? funding.fundingRate * 10000
          : null,
      candidateDirection,
      adverseFundingCostBps: null,
      nextSettlementTime: funding?.nextFundingTime ?? null,
      maxAdverseFundingBps: config.maxAdverseFundingBps,
      blockingReasons: ['Invalid maximum adverse funding threshold configuration'],
      evaluatedAt,
    };
  }

  if (!funding || funding.fundingRate === null || !Number.isFinite(funding.fundingRate)) {
    return {
      status: 'BLOCKED',
      fundingRate: null,
      fundingRateBps: null,
      candidateDirection,
      adverseFundingCostBps: null,
      nextSettlementTime: funding?.nextFundingTime ?? null,
      maxAdverseFundingBps: config.maxAdverseFundingBps,
      blockingReasons: ['Latest funding rate is missing or unavailable from exchange provider'],
      evaluatedAt,
    };
  }

  const fundingRateBps = funding.fundingRate * 10000;

  if (candidateDirection === 'NONE') {
    return {
      status: 'UNAVAILABLE',
      fundingRate: funding.fundingRate,
      fundingRateBps,
      candidateDirection: 'NONE',
      adverseFundingCostBps: null,
      nextSettlementTime: funding.nextFundingTime,
      maxAdverseFundingBps: config.maxAdverseFundingBps,
      blockingReasons: ['No directional candidate selected for adverse funding calculation'],
      evaluatedAt,
    };
  }

  // For LONG: positive funding is adverse. For SHORT: negative funding is adverse.
  const adverseFundingCostBps =
    candidateDirection === 'LONG'
      ? Math.max(0, fundingRateBps)
      : Math.max(0, -fundingRateBps);

  const blockingReasons: string[] = [];
  if (adverseFundingCostBps > config.maxAdverseFundingBps) {
    blockingReasons.push(
      `Adverse funding cost (${adverseFundingCostBps.toFixed(2)} bps/interval) for ${candidateDirection} exceeds maximum threshold (${config.maxAdverseFundingBps} bps)`
    );
  }

  return {
    status: blockingReasons.length === 0 ? 'PASS' : 'FAIL',
    fundingRate: funding.fundingRate,
    fundingRateBps,
    candidateDirection,
    adverseFundingCostBps,
    nextSettlementTime: funding.nextFundingTime,
    maxAdverseFundingBps: config.maxAdverseFundingBps,
    blockingReasons,
    evaluatedAt,
  };
}
