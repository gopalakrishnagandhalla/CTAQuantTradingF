import fs from 'fs';
import path from 'path';
import {
  SUPPORTED_EXCHANGES,
  TIMEFRAME_MS,
  type ExchangeId,
  type HistoricalDatasetRecord,
  type HistoricalDatasetSummary,
  type OhlcvCandle,
  type Timeframe,
} from '../../src/types/market.ts';
import { atomicWriteJsonFile } from './fileMutex.ts';

const VALID_EXCHANGES = new Set<string>(SUPPORTED_EXCHANGES);
const VALID_TIMEFRAMES = new Set<string>(Object.keys(TIMEFRAME_MS));
const VALID_SYMBOL_RE = /^[A-Z0-9_-]{2,32}$/;

let customDataDir: string | null = null;

export function setHistoricalDataDirForTests(dir: string | null): void {
  customDataDir = dir;
}

function getHistoricalBaseDir(): string {
  return path.resolve(customDataDir ?? path.join(process.cwd(), 'data', 'historical'));
}

function ensureDirExists(dirPath: string): void {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

function buildDatasetId(exchange: ExchangeId, exchangeSymbol: string, timeframe: Timeframe): string {
  return `${exchange}_${exchangeSymbol.toUpperCase()}_${timeframe}`;
}

function resolveDatasetPath(exchange: ExchangeId, exchangeSymbol: string, timeframe: Timeframe): string {
  const sym = exchangeSymbol.toUpperCase().trim();
  if (!VALID_EXCHANGES.has(exchange) || !VALID_TIMEFRAMES.has(timeframe) || !VALID_SYMBOL_RE.test(sym)) {
    throw new Error('Invalid historical dataset identifier');
  }

  const baseDir = getHistoricalBaseDir();
  const filename = `${buildDatasetId(exchange, sym, timeframe)}.json`;
  const resolved = path.resolve(baseDir, filename);

  // Strict path-traversal confinement check
  if (!resolved.startsWith(baseDir + path.sep)) {
    throw new Error('Invalid historical dataset path');
  }
  return resolved;
}

function isValidClosedCandle(c: OhlcvCandle): boolean {
  if (!c || c.isClosed !== true) return false;
  if (
    !Number.isFinite(c.openTime) ||
    !Number.isFinite(c.closeTime) ||
    !Number.isFinite(c.open) ||
    !Number.isFinite(c.high) ||
    !Number.isFinite(c.low) ||
    !Number.isFinite(c.close) ||
    !Number.isFinite(c.volume)
  ) {
    return false;
  }
  if (c.open <= 0 || c.high <= 0 || c.low <= 0 || c.close <= 0 || c.volume < 0) {
    return false;
  }
  if (c.high < Math.max(c.open, c.close) || c.low > Math.min(c.open, c.close) || c.low > c.high) {
    return false;
  }
  return true;
}

export function detectHistoricalGaps(
  sortedCandles: OhlcvCandle[],
  timeframe: Timeframe
): { gapCount: number; missingIntervals: number } {
  const stepMs = TIMEFRAME_MS[timeframe];
  let gapCount = 0;
  let missingIntervals = 0;

  for (let i = 1; i < sortedCandles.length; i += 1) {
    const diff = sortedCandles[i].openTime - sortedCandles[i - 1].openTime;
    if (diff > stepMs * 1.1) {
      gapCount += 1;
      missingIntervals += Math.max(1, Math.round(diff / stepMs) - 1);
    }
  }
  return { gapCount, missingIntervals };
}

function atomicWriteJson(filePath: string, payload: unknown): void {
  atomicWriteJsonFile(filePath, payload, false);
}

function toSummary(record: HistoricalDatasetRecord): HistoricalDatasetSummary {
  return {
    datasetId: record.datasetId,
    exchange: record.exchange,
    exchangeSymbol: record.exchangeSymbol,
    timeframe: record.timeframe,
    candleCount: record.candleCount,
    firstOpenTime: record.firstOpenTime,
    lastCloseTime: record.lastCloseTime,
    gapCount: record.gapCount,
    missingIntervals: record.missingIntervals,
    lastSyncedAt: record.lastSyncedAt,
    source: record.source,
    storageType: 'SERVER_PERSISTENT',
  };
}

export function loadHistoricalDataset(
  exchange: ExchangeId,
  exchangeSymbol: string,
  timeframe: Timeframe
): HistoricalDatasetRecord | null {
  try {
    const filePath = resolveDatasetPath(exchange, exchangeSymbol, timeframe);
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(raw) as HistoricalDatasetRecord;
    if (!parsed || !Array.isArray(parsed.candles)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Merges incoming REAL exchange completed candles into persistent disk storage.
 * - Drops incomplete/forming candles and malformed OHLCV bars.
 * - Deduplicates strictly by openTime.
 * - Never fabricates or interpolates missing intervals.
 */
export function saveHistoricalCandles(params: {
  exchange: ExchangeId;
  exchangeSymbol: string;
  timeframe: Timeframe;
  incomingCandles: OhlcvCandle[];
  source: string;
  syncedAt?: string;
}): {
  summary: HistoricalDatasetSummary;
  addedCount: number;
  droppedInvalidOrFormingCount: number;
} {
  const sym = params.exchangeSymbol.toUpperCase().trim();
  const filePath = resolveDatasetPath(params.exchange, sym, params.timeframe);
  const existing = loadHistoricalDataset(params.exchange, sym, params.timeframe);

  const byOpenTime = new Map<number, OhlcvCandle>();
  if (existing) {
    for (const c of existing.candles) {
      if (isValidClosedCandle(c)) {
        byOpenTime.set(c.openTime, c);
      }
    }
  }
  const previousSize = byOpenTime.size;

  let droppedInvalidOrFormingCount = 0;
  for (const c of params.incomingCandles) {
    if (!isValidClosedCandle(c)) {
      droppedInvalidOrFormingCount += 1;
      continue;
    }
    byOpenTime.set(c.openTime, { ...c, isClosed: true });
  }

  const merged = Array.from(byOpenTime.values()).sort((a, b) => a.openTime - b.openTime);
  const { gapCount, missingIntervals } = detectHistoricalGaps(merged, params.timeframe);

  const record: HistoricalDatasetRecord = {
    datasetId: buildDatasetId(params.exchange, sym, params.timeframe),
    exchange: params.exchange,
    exchangeSymbol: sym,
    timeframe: params.timeframe,
    candleCount: merged.length,
    firstOpenTime: merged[0]?.openTime ?? null,
    lastCloseTime: merged[merged.length - 1]?.closeTime ?? null,
    gapCount,
    missingIntervals,
    lastSyncedAt: params.syncedAt ?? new Date().toISOString(),
    source: params.source,
    storageType: 'SERVER_PERSISTENT',
    candles: merged,
  };

  atomicWriteJson(filePath, record);

  return {
    summary: toSummary(record),
    addedCount: Math.max(0, merged.length - previousSize),
    droppedInvalidOrFormingCount,
  };
}

export function listHistoricalDatasets(): HistoricalDatasetSummary[] {
  const baseDir = getHistoricalBaseDir();
  if (!fs.existsSync(baseDir)) return [];

  const summaries: HistoricalDatasetSummary[] = [];
  const entries = fs.readdirSync(baseDir);
  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue;
    const full = path.resolve(baseDir, entry);
    if (!full.startsWith(baseDir + path.sep)) continue;
    try {
      const raw = fs.readFileSync(full, 'utf-8');
      const parsed = JSON.parse(raw) as HistoricalDatasetRecord;
      if (parsed && typeof parsed.datasetId === 'string' && Array.isArray(parsed.candles)) {
        summaries.push(toSummary(parsed));
      }
    } catch {
      // Skip unreadable/corrupted file safely
    }
  }

  summaries.sort((a, b) => Date.parse(b.lastSyncedAt) - Date.parse(a.lastSyncedAt));
  return summaries;
}

export function deleteHistoricalDataset(
  exchange: ExchangeId,
  exchangeSymbol: string,
  timeframe: Timeframe
): boolean {
  const filePath = resolveDatasetPath(exchange, exchangeSymbol, timeframe);
  if (!fs.existsSync(filePath)) return false;
  fs.unlinkSync(filePath);
  return true;
}

export function getHistoricalStorageStats(): {
  datasetCount: number;
  totalStoredCandles: number;
  datasetsWithGaps: number;
  exchangesCovered: ExchangeId[];
  lastSyncedAt: string | null;
} {
  const list = listHistoricalDatasets();
  const exchanges = new Set<ExchangeId>();
  let totalStoredCandles = 0;
  let datasetsWithGaps = 0;

  for (const item of list) {
    exchanges.add(item.exchange);
    totalStoredCandles += item.candleCount;
    if (item.gapCount > 0) datasetsWithGaps += 1;
  }

  return {
    datasetCount: list.length,
    totalStoredCandles,
    datasetsWithGaps,
    exchangesCovered: Array.from(exchanges),
    lastSyncedAt: list[0]?.lastSyncedAt ?? null,
  };
}

/* ============================================================
 * PHASE 3B — DURABLE MULTI-ARCHIVE HISTORICAL STORAGE
 * Separate timestamped datasets under data/historical/:
 *   - funding/     (historical 8h funding rates)
 *   - spreads/     (historical top-of-book spread observations)
 *   - orderbooks/  (forward-only L2 snapshots with retention policy)
 *   - metadata/    (versioned instrument/contract metadata)
 *   - quality/     (retrieval quality, gaps, failures, backfill logs)
 * ============================================================ */

export type HistoricalArchiveCategory = 'funding' | 'spreads' | 'orderbooks' | 'metadata' | 'quality';

export interface HistoricalFundingObservation {
  observationTimestamp: number;
  receivedTimestamp: number;
  fundingRate: number;
  fundingRateBpsPer8h: number;
  source: string;
  contractMetadataVersion: string;
}

export interface HistoricalSpreadObservation {
  observationTimestamp: number;
  receivedTimestamp: number;
  bestBid: number;
  bestAsk: number;
  spreadBps: number;
  midPrice: number;
  source: string;
  contractMetadataVersion: string;
}

export interface HistoricalOrderBookSnapshot {
  observationTimestamp: number;
  receivedTimestamp: number;
  bids: Array<[number, number]>;
  asks: Array<[number, number]>;
  bestBid: number;
  bestAsk: number;
  spreadBps: number;
  source: string;
  contractMetadataVersion: string;
}

export interface HistoricalContractMetadataEntry {
  metadataVersion: string;
  observationTimestamp: number;
  receivedTimestamp: number;
  contractMultiplier: number;
  quantityStep: number | null;
  minOrderQty: number | null;
  maxOrderQty: number | null;
  tickSize: number | null;
  minNotional: number | null;
  status: string;
  source: string;
}

export interface HistoricalRetrievalQualityEntry {
  exchange: ExchangeId;
  exchangeSymbol: string;
  canonicalAssetId: string;
  observationType: 'OHLCV' | 'FUNDING' | 'SPREAD' | 'ORDER_BOOK' | 'METADATA';
  timeframe?: Timeframe;
  observationTimestamp: number;
  receivedTimestamp: number;
  source: string;
  status: 'OK' | 'PARTIAL_WITH_GAPS' | 'FAILED' | 'UNSUPPORTED_BACKFILL';
  recordsAdded: number;
  gapsDetected: number;
  error: string | null;
  contractMetadataVersion: string;
}

export interface OrderBookRetentionPolicy {
  maxSnapshots: number;
  maxAgeMs?: number;
}

function resolveArchivePath(
  category: HistoricalArchiveCategory,
  exchange: ExchangeId,
  exchangeSymbol: string
): string {
  const sym = exchangeSymbol.toUpperCase().trim();
  if (!VALID_EXCHANGES.has(exchange) || !VALID_SYMBOL_RE.test(sym)) {
    throw new Error(`Invalid archive identifier for ${category}`);
  }
  const catDir = path.resolve(getHistoricalBaseDir(), category);
  ensureDirExists(catDir);
  const resolved = path.resolve(catDir, `${exchange}_${sym}.json`);
  if (!resolved.startsWith(catDir + path.sep)) {
    throw new Error(`Invalid archive path for ${category}`);
  }
  return resolved;
}

function readJsonOrNull<T>(filePath: string): T | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf-8')) as T;
  } catch {
    return null;
  }
}

export function appendFundingObservations(params: {
  exchange: ExchangeId;
  exchangeSymbol: string;
  canonicalAssetId: string;
  observations: HistoricalFundingObservation[];
  source: string;
}): { totalCount: number; addedCount: number; filePath: string } {
  const sym = params.exchangeSymbol.toUpperCase().trim();
  const filePath = resolveArchivePath('funding', params.exchange, sym);
  const existing = readJsonOrNull<{
    exchange: ExchangeId;
    exchangeSymbol: string;
    canonicalAssetId: string;
    source: string;
    dataCompleteness: string;
    observations: HistoricalFundingObservation[];
  }>(filePath);

  const byTs = new Map<number, HistoricalFundingObservation>();
  for (const o of existing?.observations ?? []) {
    if (Number.isFinite(o.observationTimestamp) && Number.isFinite(o.fundingRate)) {
      byTs.set(o.observationTimestamp, o);
    }
  }
  const prev = byTs.size;
  for (const o of params.observations) {
    if (Number.isFinite(o.observationTimestamp) && Number.isFinite(o.fundingRate)) {
      byTs.set(o.observationTimestamp, o);
    }
  }
  const merged = Array.from(byTs.values()).sort((a, b) => a.observationTimestamp - b.observationTimestamp);
  atomicWriteJson(filePath, {
    exchange: params.exchange,
    exchangeSymbol: sym,
    canonicalAssetId: params.canonicalAssetId,
    observationType: 'FUNDING',
    source: params.source,
    dataCompleteness: merged.length > 0 ? 'ARCHIVED_OBSERVATIONS' : 'EMPTY',
    updatedAt: new Date().toISOString(),
    observations: merged,
  });
  return { totalCount: merged.length, addedCount: Math.max(0, merged.length - prev), filePath };
}

export function loadFundingObservations(
  exchange: ExchangeId,
  exchangeSymbol: string
): HistoricalFundingObservation[] {
  const filePath = resolveArchivePath('funding', exchange, exchangeSymbol);
  const existing = readJsonOrNull<{ observations?: HistoricalFundingObservation[] }>(filePath);
  return Array.isArray(existing?.observations) ? existing.observations : [];
}

export function appendSpreadObservations(params: {
  exchange: ExchangeId;
  exchangeSymbol: string;
  canonicalAssetId: string;
  observations: HistoricalSpreadObservation[];
  source: string;
  maxObservations?: number;
}): { totalCount: number; addedCount: number } {
  const sym = params.exchangeSymbol.toUpperCase().trim();
  const filePath = resolveArchivePath('spreads', params.exchange, sym);
  const maxObs = Math.max(1, params.maxObservations ?? 5000);
  const existing = readJsonOrNull<{ observations?: HistoricalSpreadObservation[] }>(filePath);

  const byTs = new Map<number, HistoricalSpreadObservation>();
  for (const o of existing?.observations ?? []) {
    if (Number.isFinite(o.observationTimestamp) && Number.isFinite(o.spreadBps)) {
      byTs.set(o.observationTimestamp, o);
    }
  }
  const prev = byTs.size;
  for (const o of params.observations) {
    if (Number.isFinite(o.observationTimestamp) && Number.isFinite(o.spreadBps) && o.spreadBps >= 0) {
      byTs.set(o.observationTimestamp, o);
    }
  }
  const sorted = Array.from(byTs.values()).sort((a, b) => a.observationTimestamp - b.observationTimestamp);
  const retained = sorted.length > maxObs ? sorted.slice(sorted.length - maxObs) : sorted;
  atomicWriteJson(filePath, {
    exchange: params.exchange,
    exchangeSymbol: sym,
    canonicalAssetId: params.canonicalAssetId,
    observationType: 'SPREAD',
    source: params.source,
    retentionPolicy: { maxObservations: maxObs },
    dataCompleteness: retained.length > 0 ? 'FORWARD_RECORDED' : 'EMPTY',
    updatedAt: new Date().toISOString(),
    observations: retained,
  });
  return { totalCount: retained.length, addedCount: Math.max(0, byTs.size - prev) };
}

export function appendOrderBookSnapshot(params: {
  exchange: ExchangeId;
  exchangeSymbol: string;
  canonicalAssetId: string;
  snapshot: HistoricalOrderBookSnapshot;
  maxSnapshots?: number;
  maxAgeMs?: number;
  nowMs?: number;
}): { totalCount: number; prunedCount: number } {
  const sym = params.exchangeSymbol.toUpperCase().trim();
  const filePath = resolveArchivePath('orderbooks', params.exchange, sym);
  const maxSnapshots = Math.max(1, params.maxSnapshots ?? 500);
  const nowMs = params.nowMs ?? Date.now();
  const existing = readJsonOrNull<{ snapshots?: HistoricalOrderBookSnapshot[] }>(filePath);

  const byTs = new Map<number, HistoricalOrderBookSnapshot>();
  for (const s of existing?.snapshots ?? []) {
    if (Number.isFinite(s.observationTimestamp)) byTs.set(s.observationTimestamp, s);
  }
  byTs.set(params.snapshot.observationTimestamp, params.snapshot);

  let sorted = Array.from(byTs.values()).sort((a, b) => a.observationTimestamp - b.observationTimestamp);
  const prePruneCount = sorted.length;
  if (params.maxAgeMs && params.maxAgeMs > 0) {
    const cutoff = nowMs - params.maxAgeMs;
    sorted = sorted.filter((s) => s.observationTimestamp >= cutoff);
  }
  if (sorted.length > maxSnapshots) {
    sorted = sorted.slice(sorted.length - maxSnapshots);
  }
  const prunedCount = Math.max(0, prePruneCount - sorted.length);

  atomicWriteJson(filePath, {
    exchange: params.exchange,
    exchangeSymbol: sym,
    canonicalAssetId: params.canonicalAssetId,
    observationType: 'ORDER_BOOK',
    retentionPolicy: { maxSnapshots, maxAgeMs: params.maxAgeMs ?? null },
    backfillLimitation:
      'Forward-only snapshots; historical L2 order books cannot be reconstructed from past dates via REST.',
    updatedAt: new Date(nowMs).toISOString(),
    snapshots: sorted,
  });
  return { totalCount: sorted.length, prunedCount };
}

export function loadOrderBookSnapshots(
  exchange: ExchangeId,
  exchangeSymbol: string
): HistoricalOrderBookSnapshot[] {
  const filePath = resolveArchivePath('orderbooks', exchange, exchangeSymbol);
  const existing = readJsonOrNull<{ snapshots?: HistoricalOrderBookSnapshot[] }>(filePath);
  return Array.isArray(existing?.snapshots) ? existing.snapshots : [];
}

export function saveContractMetadataVersion(params: {
  exchange: ExchangeId;
  exchangeSymbol: string;
  canonicalAssetId: string;
  contractMultiplier: number;
  quantityStep: number | null;
  minOrderQty: number | null;
  maxOrderQty: number | null;
  tickSize: number | null;
  minNotional: number | null;
  status: string;
  source: string;
  observationTimestamp?: number;
}): HistoricalContractMetadataEntry {
  const sym = params.exchangeSymbol.toUpperCase().trim();
  const filePath = resolveArchivePath('metadata', params.exchange, sym);
  const existing = readJsonOrNull<{ versions?: HistoricalContractMetadataEntry[] }>(filePath);
  const versions = Array.isArray(existing?.versions) ? [...existing.versions] : [];
  const last = versions[versions.length - 1];

  const unchanged =
    last &&
    last.contractMultiplier === params.contractMultiplier &&
    last.quantityStep === params.quantityStep &&
    last.minOrderQty === params.minOrderQty &&
    last.maxOrderQty === params.maxOrderQty &&
    last.tickSize === params.tickSize &&
    last.minNotional === params.minNotional &&
    last.status === params.status;

  if (unchanged) {
    return last;
  }

  const nextEntry: HistoricalContractMetadataEntry = {
    metadataVersion: `v${versions.length + 1}`,
    observationTimestamp: params.observationTimestamp ?? Date.now(),
    receivedTimestamp: Date.now(),
    contractMultiplier: params.contractMultiplier,
    quantityStep: params.quantityStep,
    minOrderQty: params.minOrderQty,
    maxOrderQty: params.maxOrderQty,
    tickSize: params.tickSize,
    minNotional: params.minNotional,
    status: params.status,
    source: params.source,
  };
  versions.push(nextEntry);
  atomicWriteJson(filePath, {
    exchange: params.exchange,
    exchangeSymbol: sym,
    canonicalAssetId: params.canonicalAssetId,
    observationType: 'METADATA',
    latestVersion: nextEntry.metadataVersion,
    updatedAt: new Date().toISOString(),
    versions,
  });
  return nextEntry;
}

export function loadContractMetadataVersions(
  exchange: ExchangeId,
  exchangeSymbol: string
): HistoricalContractMetadataEntry[] {
  const filePath = resolveArchivePath('metadata', exchange, exchangeSymbol);
  const existing = readJsonOrNull<{ versions?: HistoricalContractMetadataEntry[] }>(filePath);
  return Array.isArray(existing?.versions) ? existing.versions : [];
}

export function appendRetrievalQualityRecord(
  entry: HistoricalRetrievalQualityEntry,
  maxRecords = 500
): void {
  const filePath = resolveArchivePath('quality', entry.exchange, entry.exchangeSymbol);
  const existing = readJsonOrNull<{ records?: HistoricalRetrievalQualityEntry[] }>(filePath);
  const records = Array.isArray(existing?.records) ? [...existing.records] : [];
  records.push(entry);
  const retained = records.length > maxRecords ? records.slice(records.length - maxRecords) : records;
  atomicWriteJson(filePath, {
    exchange: entry.exchange,
    exchangeSymbol: entry.exchangeSymbol.toUpperCase(),
    canonicalAssetId: entry.canonicalAssetId,
    observationType: 'QUALITY',
    updatedAt: new Date().toISOString(),
    records: retained,
  });
}

export function listAllHistoricalArchivesSummary(): {
  ohlcvDatasets: number;
  fundingFiles: number;
  spreadFiles: number;
  orderBookFiles: number;
  metadataFiles: number;
  qualityFiles: number;
  orderBookBackfillNote: string;
} {
  const countCategory = (cat: HistoricalArchiveCategory): number => {
    const dir = path.resolve(getHistoricalBaseDir(), cat);
    if (!fs.existsSync(dir)) return 0;
    return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).length;
  };
  return {
    ohlcvDatasets: listHistoricalDatasets().length,
    fundingFiles: countCategory('funding'),
    spreadFiles: countCategory('spreads'),
    orderBookFiles: countCategory('orderbooks'),
    metadataFiles: countCategory('metadata'),
    qualityFiles: countCategory('quality'),
    orderBookBackfillNote:
      'Historical L2 order-book archives are forward-only; REST APIs do not support retroactive L2 backfill.',
  };
}

