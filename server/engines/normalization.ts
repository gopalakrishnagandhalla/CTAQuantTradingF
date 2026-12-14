import {
  SUPPORTED_EXCHANGES,
  type CanonicalInstrumentMap,
  type ExchangeId,
  type MappingOutcome,
  type NormalizedContract,
} from '../../src/types/market.ts';

/**
 * Strips well-known scaled contract prefixes like "1000PEPE" -> flags as AMBIGUOUS unless
 * explicitly matching the exact base currency across exchanges so we never silently conflate
 * 1000PEPE with PEPE (1000x price/quantity mismatch).
 */
const SCALED_PREFIX_RE = /^(1000|10000|100000|1000000)([A-Z0-9]+)$/;

export function buildCanonicalInstrumentMapping(
  allContracts: NormalizedContract[],
  minVerifiedExchanges = 1
): CanonicalInstrumentMap[] {
  const now = new Date().toISOString();
  const grouped = new Map<string, NormalizedContract[]>();

  for (const contract of allContracts) {
    const rawBase = (contract.canonicalAssetId || contract.baseCurrency || '').toUpperCase().trim();
    if (!rawBase) continue;

    // Detect scaled contracts (e.g., 1000PEPE) and group under their unscaled underlying to surface ambiguity
    const scaledMatch = SCALED_PREFIX_RE.exec(rawBase);
    const groupKey = scaledMatch ? scaledMatch[2] : rawBase;

    const arr = grouped.get(groupKey) ?? [];
    arr.push(contract);
    grouped.set(groupKey, arr);
  }

  const results: CanonicalInstrumentMap[] = [];

  for (const [canonicalAssetId, contracts] of grouped.entries()) {
    const byExchange = new Map<ExchangeId, NormalizedContract[]>();
    for (const c of contracts) {
      const list = byExchange.get(c.exchange) ?? [];
      list.push(c);
      byExchange.set(c.exchange, list);
    }

    const mappedExchanges: Partial<Record<ExchangeId, NormalizedContract>> = {};
    const ambiguousContracts: NormalizedContract[] = [];
    const reasons: string[] = [];
    let hasAmbiguity = false;

    for (const ex of SUPPORTED_EXCHANGES) {
      const candidates = byExchange.get(ex) ?? [];
      if (candidates.length === 0) continue;

      // Filter to active, verified perpetual USDT-settled contracts
      const verified = candidates.filter(
        (c) =>
          c.active &&
          c.contractType === 'PERPETUAL' &&
          c.settlementCurrency === 'USDT' &&
          c.verified &&
          c.quantityNormalized
      );

      // Check if any candidate is a scaled variant (e.g. 1000SHIB) alongside or without unscaled
      const scaledVariants = candidates.filter((c) => SCALED_PREFIX_RE.test(c.baseCurrency));
      if (scaledVariants.length > 0 && verified.length > 0) {
        const unscaledVerified = verified.filter((c) => c.baseCurrency === canonicalAssetId);
        if (unscaledVerified.length === 0) {
          hasAmbiguity = true;
          ambiguousContracts.push(...scaledVariants);
          reasons.push(
            `${ex.toUpperCase()}: Only scaled contract (${scaledVariants.map((s) => s.exchangeSymbol).join(', ')}) found for ${canonicalAssetId}; cannot equate 1:1 without explicit scaling confirmation`
          );
          continue;
        }
      }

      const exactVerified = verified.filter((c) => c.baseCurrency === canonicalAssetId);
      if (exactVerified.length === 1) {
        mappedExchanges[ex] = exactVerified[0];
      } else if (exactVerified.length > 1) {
        hasAmbiguity = true;
        ambiguousContracts.push(...exactVerified);
        reasons.push(
          `${ex.toUpperCase()}: Multiple verified contracts match ${canonicalAssetId} (${exactVerified.map((e) => e.exchangeSymbol).join(', ')})`
        );
      } else {
        const issueList = candidates.flatMap((c) => c.verificationIssues);
        reasons.push(
          `${ex.toUpperCase()}: Contract unverified or inactive (${issueList.slice(0, 2).join('; ') || 'failed verification'})`
        );
      }
    }

    const verifiedExchangeCount = Object.keys(mappedExchanges).length;
    let outcome: MappingOutcome;
    if (hasAmbiguity) {
      outcome = 'AMBIGUOUS';
    } else if (verifiedExchangeCount >= minVerifiedExchanges && verifiedExchangeCount > 0) {
      outcome = 'MATCHED';
    } else {
      outcome = 'UNMATCHED';
      if (reasons.length === 0) {
        reasons.push(`Verified on ${verifiedExchangeCount} exchanges (minimum required: ${minVerifiedExchanges})`);
      }
    }

    const eligible = outcome === 'MATCHED' && !hasAmbiguity && verifiedExchangeCount >= minVerifiedExchanges;

    results.push({
      canonicalAssetId,
      outcome,
      eligible,
      verifiedExchangeCount,
      exchanges: mappedExchanges,
      ambiguousContracts,
      reasons,
      updatedAt: now,
    });
  }

  results.sort((a, b) => {
    if (b.verifiedExchangeCount !== a.verifiedExchangeCount) {
      return b.verifiedExchangeCount - a.verifiedExchangeCount;
    }
    return a.canonicalAssetId.localeCompare(b.canonicalAssetId);
  });

  return results;
}

export function convertContractQtyToBase(
  rawQty: number,
  contract: Pick<NormalizedContract, 'quantityUnit' | 'contractMultiplier' | 'quantityNormalized'>
): number | null {
  if (!Number.isFinite(rawQty) || rawQty < 0) return null;
  if (!contract.quantityNormalized) return null;
  if (contract.quantityUnit === 'BASE') return rawQty;
  if (contract.quantityUnit === 'CONTRACT') {
    if (contract.contractMultiplier === null || !Number.isFinite(contract.contractMultiplier) || contract.contractMultiplier <= 0) {
      return null;
    }
    return rawQty * contract.contractMultiplier;
  }
  return null;
}
