import {
  SUPPORTED_EXCHANGES,
  type AutoSignalExecutionQualityConfig,
  type BestVenueSelectionResult,
  type CheckStatus,
  type ExchangeId,
  type FundingSnapshot,
  type NormalizedContract,
  type OrderBookSnapshot,
  type VenueQualityCandidate,
} from '../../src/types/market.ts';
import { fetchVenueExecutionSnapshot, getAllExchangeContracts } from '../providers/index.ts';
import { DEFAULT_AUTO_SIGNAL_CONFIG } from '../storage/signalConfigStore.ts';
import { evaluateFundingConfirmation } from './funding.ts';
import { evaluateLiquidityAndSlippage } from './liquidity.ts';
import { buildCanonicalInstrumentMapping } from './normalization.ts';

export interface VenueSnapshotInput {
  exchange: ExchangeId;
  contract: NormalizedContract | null;
  orderBook: OrderBookSnapshot | null;
  funding: FundingSnapshot | null;
  providerError?: string | null;
}

export interface RankVenuesOptions {
  canonicalAssetId: string;
  direction: 'LONG' | 'SHORT';
  venues: VenueSnapshotInput[];
  executionQuality?: Partial<AutoSignalExecutionQualityConfig>;
  nowMs?: number;
}

/**
 * Deterministically ranks eligible exchanges by real execution-quality research metrics:
 * - Must have a verified active USDT perpetual contract
 * - Must PASS liquidity/spread/slippage/depth/freshness checks
 * - Must PASS funding confirmation check
 * Lowest composite execution-cost penalty (spread + slippage + adverse funding + depth penalty) wins.
 * Missing or failed venues are retained with exact rejection/provider reasons and never fabricated.
 */
export function rankBestExecutionVenue(options: RankVenuesOptions): BestVenueSelectionResult {
  const nowMs = options.nowMs ?? Date.now();
  const evaluatedAt = new Date(nowMs).toISOString();
  const canonicalAssetId = options.canonicalAssetId.toUpperCase().trim();
  const eq: AutoSignalExecutionQualityConfig = {
    ...DEFAULT_AUTO_SIGNAL_CONFIG.executionQuality,
    ...(options.executionQuality ?? {}),
  };

  const candidates: VenueQualityCandidate[] = options.venues.map((v) => {
    const rejectionReasons: string[] = [];

    if (!v.contract || !v.contract.active || !v.contract.verified) {
      rejectionReasons.push(
        v.providerError
          ? `Contract verification failed: ${v.providerError}`
          : `No verified active USDT perpetual contract for ${canonicalAssetId} on ${v.exchange.toUpperCase()}`
      );
      return {
        exchange: v.exchange,
        exchangeSymbol: v.contract?.exchangeSymbol ?? null,
        contractVerified: false,
        eligible: false,
        rank: null,
        status: 'BLOCKED',
        spreadBps: null,
        estimatedSlippageBps: null,
        visibleDepthUsdt: null,
        orderBookAgeSec: null,
        fundingRate: v.funding?.fundingRate ?? null,
        adverseFundingCostBps: null,
        compositePenaltyScore: null,
        rejectionReasons,
        providerError: v.providerError ?? null,
        evaluatedAt,
      };
    }

    const liq = evaluateLiquidityAndSlippage(
      v.orderBook,
      options.direction,
      {
        testNotionalUsdt: eq.testNotionalUsdt,
        maxSpreadBps: eq.maxSpreadBps,
        maxSlippageBps: eq.maxSlippageBps,
        minVisibleDepthUsdt: eq.minVisibleDepthUsdt,
        maxOrderBookAgeSec: eq.maxOrderBookAgeSec,
      },
      nowMs
    );

    const fund = evaluateFundingConfirmation(
      v.funding,
      options.direction,
      { maxAdverseFundingBps: eq.maxAdverseFundingBps },
      nowMs
    );

    if (v.providerError) {
      rejectionReasons.push(`Provider notice: ${v.providerError}`);
    }
    if (liq.status !== 'PASS') {
      rejectionReasons.push(...liq.blockingReasons.map((r) => `Liquidity: ${r}`));
    }
    if (fund.status !== 'PASS') {
      rejectionReasons.push(...fund.blockingReasons.map((r) => `Funding: ${r}`));
    }

    const eligible = liq.status === 'PASS' && fund.status === 'PASS';
    let status: CheckStatus = 'FAIL';
    if (eligible) {
      status = 'PASS';
    } else if (liq.status === 'BLOCKED' || fund.status === 'BLOCKED') {
      status = 'BLOCKED';
    }

    let compositePenaltyScore: number | null = null;
    if (
      eligible &&
      liq.spreadBps !== null &&
      liq.estimatedSlippageBps !== null &&
      liq.visibleDepthUsdt !== null &&
      fund.adverseFundingCostBps !== null
    ) {
      // Lower score = superior execution quality: spread + slippage + adverse funding + shallow-depth penalty (0..2 bps eq)
      const depthSaturation = Math.min(liq.visibleDepthUsdt, 250_000) / 250_000;
      const depthPenalty = Number(((1 - depthSaturation) * 2).toFixed(4));
      compositePenaltyScore = Number(
        (liq.spreadBps + liq.estimatedSlippageBps + fund.adverseFundingCostBps + depthPenalty).toFixed(4)
      );
    }

    return {
      exchange: v.exchange,
      exchangeSymbol: v.contract.exchangeSymbol,
      contractVerified: true,
      eligible,
      rank: null,
      status,
      spreadBps: liq.spreadBps,
      estimatedSlippageBps: liq.estimatedSlippageBps,
      visibleDepthUsdt: liq.visibleDepthUsdt,
      orderBookAgeSec: liq.orderBookAgeSec,
      fundingRate: fund.fundingRate,
      adverseFundingCostBps: fund.adverseFundingCostBps,
      compositePenaltyScore,
      rejectionReasons,
      providerError: v.providerError ?? null,
      evaluatedAt,
    };
  });

  const eligibleCandidates = candidates
    .filter((c) => c.eligible && c.compositePenaltyScore !== null)
    .sort((a, b) => {
      const diff = (a.compositePenaltyScore ?? Infinity) - (b.compositePenaltyScore ?? Infinity);
      if (Math.abs(diff) > 1e-6) return diff;
      return a.exchange.localeCompare(b.exchange);
    });

  eligibleCandidates.forEach((c, idx) => {
    c.rank = idx + 1;
  });

  // Sort output: ranked eligible venues first, then FAIL, then BLOCKED
  const statusWeight: Record<CheckStatus, number> = {
    PASS: 0,
    FAIL: 1,
    BLOCKED: 2,
    UNAVAILABLE: 3,
  };
  candidates.sort((a, b) => {
    if (a.rank !== null && b.rank !== null) return a.rank - b.rank;
    if (a.rank !== null) return -1;
    if (b.rank !== null) return 1;
    return statusWeight[a.status] - statusWeight[b.status] || a.exchange.localeCompare(b.exchange);
  });

  const winner = eligibleCandidates[0] ?? null;
  const blockingReasons: string[] = [];

  let overallStatus: CheckStatus = 'PASS';
  let selectionRationale = '';

  if (winner) {
    overallStatus = 'PASS';
    selectionRationale =
      `Selected ${winner.exchange.toUpperCase()} (${winner.exchangeSymbol}) as preferred execution-quality venue for ${canonicalAssetId} ${options.direction}: ` +
      `spread ${winner.spreadBps?.toFixed(2)} bps, est. slippage ${winner.estimatedSlippageBps?.toFixed(2)} bps, ` +
      `adverse funding ${winner.adverseFundingCostBps?.toFixed(2)} bps, depth $${Math.round(winner.visibleDepthUsdt ?? 0).toLocaleString()} ` +
      `(${eligibleCandidates.length}/${candidates.length} venues passed all filters).`;
  } else {
    const anyBlocked = candidates.some((c) => c.status === 'BLOCKED');
    overallStatus = anyBlocked ? 'BLOCKED' : 'FAIL';
    selectionRationale = `No exchange passed all execution-quality & funding filters for ${canonicalAssetId} ${options.direction} (0/${candidates.length} eligible).`;
    for (const c of candidates) {
      if (c.rejectionReasons.length > 0) {
        blockingReasons.push(`${c.exchange.toUpperCase()}: ${c.rejectionReasons[0]}`);
      }
    }
  }

  return {
    canonicalAssetId,
    direction: options.direction,
    preferredExchange: winner?.exchange ?? null,
    preferredSymbol: winner?.exchangeSymbol ?? null,
    status: overallStatus,
    eligibleVenueCount: eligibleCandidates.length,
    totalVenuesChecked: candidates.length,
    venues: candidates,
    selectionRationale,
    blockingReasons,
    evaluatedAt,
    signal_approved: false,
    execution_enabled: false,
  };
}

/**
 * Fetches live public order books & funding snapshots across all selected exchanges
 * for a canonical asset (e.g. BTC, ETH, SOL) and deterministically picks the best venue.
 */
export async function selectBestVenueLive(params: {
  canonicalAssetId: string;
  direction: 'LONG' | 'SHORT';
  exchanges?: ExchangeId[];
  executionQuality?: Partial<AutoSignalExecutionQualityConfig>;
}): Promise<BestVenueSelectionResult> {
  const canonicalAssetId = params.canonicalAssetId.toUpperCase().trim();
  const targetExchanges =
    params.exchanges && params.exchanges.length > 0
      ? params.exchanges.filter((e) => SUPPORTED_EXCHANGES.includes(e))
      : [...SUPPORTED_EXCHANGES];

  const contractBundle = await getAllExchangeContracts(false, targetExchanges);
  const mappings = buildCanonicalInstrumentMapping(contractBundle.allContracts, 1);
  const mapping = mappings.find((m) => m.canonicalAssetId === canonicalAssetId) ?? null;

  const venueInputs: VenueSnapshotInput[] = await Promise.all(
    targetExchanges.map(async (exchange) => {
      const contractError = contractBundle.errors[exchange] ?? null;
      const contract = mapping?.exchanges[exchange] ?? null;
      if (!contract) {
        return {
          exchange,
          contract: null,
          orderBook: null,
          funding: null,
          providerError: contractError,
        };
      }
      const snap = await fetchVenueExecutionSnapshot(exchange, contract);
      return {
        exchange,
        contract,
        orderBook: snap.orderBook,
        funding: snap.funding,
        providerError: snap.error ?? contractError,
      };
    })
  );

  return rankBestExecutionVenue({
    canonicalAssetId,
    direction: params.direction,
    venues: venueInputs,
    executionQuality: params.executionQuality,
  });
}
