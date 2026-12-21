import type { ExchangeId, OhlcvCandle, Timeframe } from '../../src/types/market.ts';
import {
  appendFundingObservations,
  appendOrderBookSnapshot,
  appendRetrievalQualityRecord,
  appendSpreadObservations,
  saveContractMetadataVersion,
  saveHistoricalCandles,
  type HistoricalFundingObservation,
  type HistoricalOrderBookSnapshot,
  type HistoricalSpreadObservation,
} from '../storage/historicalStore.ts';

export interface HistoricalCollectionSummary {
  exchange: ExchangeId;
  exchangeSymbol: string;
  canonicalAssetId: string;
  timeframe: Timeframe;
  candlesAdded: number;
  candleGaps: number;
  fundingAdded: number;
  spreadRecorded: boolean;
  orderBookSnapshotRecorded: boolean;
  orderBookHistoricalBackfillNote: string;
  contractMetadataVersion: string | null;
  errors: string[];
  collectedAt: string;
}

const ORDER_BOOK_BACKFILL_LIMITATION =
  'Historical L2 order-book archives cannot be reconstructed retroactively via public exchange REST APIs; only forward timestamped snapshots are recorded.';

const lastExchangeCallMs = new Map<ExchangeId, number>();

async function enforceRateLimit(exchange: ExchangeId, minDelayMs: number): Promise<void> {
  const prev = lastExchangeCallMs.get(exchange) ?? 0;
  const elapsed = Date.now() - prev;
  if (elapsed < minDelayMs) {
    await new Promise((resolve) => setTimeout(resolve, minDelayMs - elapsed));
  }
  lastExchangeCallMs.set(exchange, Date.now());
}

/**
 * Controlled, rate-limited public historical archive collector (Phase 3B).
 * - Uses supported public REST endpoints ONLY (no private API keys).
 * - Respects provider rate limits, deduplicates on save, supports restart/resume.
 * - Explicitly logs retrieval quality, gaps, and REST order-book backfill limitations.
 * - Never fabricates missing OHLCV, funding, spread, or order-book history.
 */
export async function collectBinancePublicArchive(params: {
  exchangeSymbol: string;
  canonicalAssetId: string;
  timeframe: Timeframe;
  candleLimit?: number;
  fundingLimit?: number;
  minDelayMs?: number;
  maxOrderBookSnapshots?: number;
  fetchImpl?: typeof fetch;
}): Promise<HistoricalCollectionSummary> {
  const fetchFn = params.fetchImpl ?? fetch;
  const sym = params.exchangeSymbol.toUpperCase().trim();
  const minDelayMs = Math.max(0, params.minDelayMs ?? 300);
  const candleLimit = Math.min(1000, Math.max(50, params.candleLimit ?? 500));
  const fundingLimit = Math.min(500, Math.max(1, params.fundingLimit ?? 100));
  const receivedAt = Date.now();
  const collectedAt = new Date(receivedAt).toISOString();
  const errors: string[] = [];

  let candlesAdded = 0;
  let candleGaps = 0;
  let fundingAdded = 0;
  let spreadRecorded = false;
  let orderBookSnapshotRecorded = false;
  let metadataVersion: string | null = null;

  // 1. Instrument / contract metadata snapshot (versioned)
  try {
    await enforceRateLimit('binance', minDelayMs);
    const metaRes = await fetchFn(`https://fapi.binance.com/fapi/v1/exchangeInfo`);
    if (metaRes.ok) {
      const json = (await metaRes.json()) as {
        symbols?: Array<{
          symbol: string;
          status?: string;
          contractType?: string;
          quantityPrecision?: number;
          pricePrecision?: number;
          filters?: Array<{ filterType: string; stepSize?: string; minQty?: string; maxQty?: string; tickSize?: string; notional?: string }>;
        }>;
      };
      const entry = json.symbols?.find((s) => s.symbol === sym);
      if (entry) {
        const lot = entry.filters?.find((f) => f.filterType === 'LOT_SIZE');
        const price = entry.filters?.find((f) => f.filterType === 'PRICE_FILTER');
        const minNot = entry.filters?.find((f) => f.filterType === 'MIN_NOTIONAL');
        const ver = saveContractMetadataVersion({
          exchange: 'binance',
          exchangeSymbol: sym,
          canonicalAssetId: params.canonicalAssetId,
          contractMultiplier: 1,
          quantityStep: lot?.stepSize ? Number(lot.stepSize) : null,
          minOrderQty: lot?.minQty ? Number(lot.minQty) : null,
          maxOrderQty: lot?.maxQty ? Number(lot.maxQty) : null,
          tickSize: price?.tickSize ? Number(price.tickSize) : null,
          minNotional: minNot?.notional ? Number(minNot.notional) : null,
          status: entry.status ?? 'UNKNOWN',
          source: 'BINANCE_PUBLIC_EXCHANGE_INFO',
          observationTimestamp: receivedAt,
        });
        metadataVersion = ver.metadataVersion;
      }
    } else {
      errors.push(`exchangeInfo HTTP ${metaRes.status}`);
    }
  } catch (err) {
    errors.push(`exchangeInfo: ${err instanceof Error ? err.message : String(err)}`);
  }

  // 2. Closed OHLCV candles (paginated/restart-safe merge inside historicalStore)
  try {
    await enforceRateLimit('binance', minDelayMs);
    const kRes = await fetchFn(
      `https://fapi.binance.com/fapi/v1/klines?symbol=${encodeURIComponent(sym)}&interval=${params.timeframe}&limit=${candleLimit}`
    );
    if (kRes.ok) {
      const rows = (await kRes.json()) as unknown[][];
      const nowMs = Date.now();
      const candles: OhlcvCandle[] = rows.map((r) => ({
        openTime: Number(r[0]),
        open: Number(r[1]),
        high: Number(r[2]),
        low: Number(r[3]),
        close: Number(r[4]),
        volume: Number(r[5]),
        quoteVolume: Number(r[7] ?? 0),
        closeTime: Number(r[6]),
        isClosed: Number(r[6]) < nowMs,
      }));
      const saved = saveHistoricalCandles({
        exchange: 'binance',
        exchangeSymbol: sym,
        timeframe: params.timeframe,
        incomingCandles: candles,
        source: 'BINANCE_PUBLIC_KLINES',
        syncedAt: collectedAt,
      });
      candlesAdded = saved.addedCount;
      candleGaps = saved.summary.gapCount;
      appendRetrievalQualityRecord({
        exchange: 'binance',
        exchangeSymbol: sym,
        canonicalAssetId: params.canonicalAssetId,
        observationType: 'OHLCV',
        timeframe: params.timeframe,
        observationTimestamp: receivedAt,
        receivedTimestamp: Date.now(),
        source: 'BINANCE_PUBLIC_KLINES',
        status: saved.summary.gapCount > 0 ? 'PARTIAL_WITH_GAPS' : 'OK',
        recordsAdded: saved.addedCount,
        gapsDetected: saved.summary.gapCount,
        error: null,
        contractMetadataVersion: metadataVersion ?? 'v1',
      });
    } else {
      errors.push(`klines HTTP ${kRes.status}`);
    }
  } catch (err) {
    errors.push(`klines: ${err instanceof Error ? err.message : String(err)}`);
  }

  // 3. Historical funding rate observations
  try {
    await enforceRateLimit('binance', minDelayMs);
    const fRes = await fetchFn(
      `https://fapi.binance.com/fapi/v1/fundingRate?symbol=${encodeURIComponent(sym)}&limit=${fundingLimit}`
    );
    if (fRes.ok) {
      const rows = (await fRes.json()) as Array<{ fundingTime: number; fundingRate: string }>;
      const obs: HistoricalFundingObservation[] = rows.map((r) => ({
        observationTimestamp: Number(r.fundingTime),
        receivedTimestamp: Date.now(),
        fundingRate: Number(r.fundingRate),
        fundingRateBpsPer8h: Number(r.fundingRate) * 10_000,
        source: 'BINANCE_PUBLIC_FUNDING',
        contractMetadataVersion: metadataVersion ?? 'v1',
      }));
      const saved = appendFundingObservations({
        exchange: 'binance',
        exchangeSymbol: sym,
        canonicalAssetId: params.canonicalAssetId,
        observations: obs,
        source: 'BINANCE_PUBLIC_FUNDING',
      });
      fundingAdded = saved.addedCount;
    } else {
      errors.push(`fundingRate HTTP ${fRes.status}`);
    }
  } catch (err) {
    errors.push(`fundingRate: ${err instanceof Error ? err.message : String(err)}`);
  }

  // 4. Current forward-only L2 order-book + top-of-book spread snapshot (retention-capped)
  try {
    await enforceRateLimit('binance', minDelayMs);
    const dRes = await fetchFn(`https://fapi.binance.com/fapi/v1/depth?symbol=${encodeURIComponent(sym)}&limit=20`);
    if (dRes.ok) {
      const book = (await dRes.json()) as {
        T?: number;
        bids?: Array<[string, string]>;
        asks?: Array<[string, string]>;
      };
      const bids = (book.bids ?? []).slice(0, 10).map(([p, q]) => [Number(p), Number(q)] as [number, number]);
      const asks = (book.asks ?? []).slice(0, 10).map(([p, q]) => [Number(p), Number(q)] as [number, number]);
      const bestBid = bids[0]?.[0] ?? null;
      const bestAsk = asks[0]?.[0] ?? null;
      const obsTs = Number(book.T ?? Date.now());
      if (bestBid && bestAsk && bestBid > 0 && bestAsk >= bestBid) {
        const mid = (bestBid + bestAsk) / 2;
        const spreadBps = ((bestAsk - bestBid) / mid) * 10_000;
        const spreadObs: HistoricalSpreadObservation = {
          observationTimestamp: obsTs,
          receivedTimestamp: Date.now(),
          bestBid,
          bestAsk,
          spreadBps: Number(spreadBps.toFixed(4)),
          midPrice: mid,
          source: 'BINANCE_PUBLIC_DEPTH',
          contractMetadataVersion: metadataVersion ?? 'v1',
        };
        appendSpreadObservations({
          exchange: 'binance',
          exchangeSymbol: sym,
          canonicalAssetId: params.canonicalAssetId,
          observations: [spreadObs],
          source: 'BINANCE_PUBLIC_DEPTH',
        });
        spreadRecorded = true;

        const snap: HistoricalOrderBookSnapshot = {
          observationTimestamp: obsTs,
          receivedTimestamp: Date.now(),
          bids,
          asks,
          bestBid,
          bestAsk,
          spreadBps: Number(spreadBps.toFixed(4)),
          source: 'BINANCE_PUBLIC_DEPTH',
          contractMetadataVersion: metadataVersion ?? 'v1',
        };
        appendOrderBookSnapshot({
          exchange: 'binance',
          exchangeSymbol: sym,
          canonicalAssetId: params.canonicalAssetId,
          snapshot: snap,
          maxSnapshots: params.maxOrderBookSnapshots ?? 500,
        });
        orderBookSnapshotRecorded = true;
      }
    } else {
      errors.push(`depth HTTP ${dRes.status}`);
    }
  } catch (err) {
    errors.push(`depth: ${err instanceof Error ? err.message : String(err)}`);
  }

  return {
    exchange: 'binance',
    exchangeSymbol: sym,
    canonicalAssetId: params.canonicalAssetId,
    timeframe: params.timeframe,
    candlesAdded,
    candleGaps,
    fundingAdded,
    spreadRecorded,
    orderBookSnapshotRecorded,
    orderBookHistoricalBackfillNote: ORDER_BOOK_BACKFILL_LIMITATION,
    contractMetadataVersion: metadataVersion,
    errors,
    collectedAt,
  };
}
