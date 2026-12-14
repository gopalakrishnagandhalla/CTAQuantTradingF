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
  const dir = path.dirname(filePath);
  ensureDirExists(dir);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(payload), 'utf-8');
  fs.renameSync(tmpPath, filePath);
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
