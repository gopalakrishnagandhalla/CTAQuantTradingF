import fs from 'fs';
import path from 'path';
import type {
  BacktestResult,
  ExchangeId,
  PaperTrade,
  PaperTradeUnrealizedSnapshot,
  PrimaryTimeframe,
} from '../../src/types/market.ts';
import { realtimeEventBus } from '../realtime/eventBus.ts';

let customResearchDir: string | null = null;

export function setResearchDataDirForTests(dir: string | null): void {
  customResearchDir = dir;
}

function getResearchBaseDir(): string {
  return path.resolve(customResearchDir ?? path.join(process.cwd(), 'data'));
}

function resolveStoreFile(filename: 'paper-trades.json' | 'backtest-history.json'): string {
  const baseDir = getResearchBaseDir();
  const resolved = path.resolve(baseDir, filename);
  if (!resolved.startsWith(baseDir + path.sep)) {
    throw new Error('Invalid research store file path');
  }
  return resolved;
}

function ensureDirExists(dirPath: string): void {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

function atomicWriteJson(filePath: string, payload: unknown): void {
  ensureDirExists(path.dirname(filePath));
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf-8');
  fs.renameSync(tmpPath, filePath);
}

function readJsonArray<T>(filePath: string): T[] {
  try {
    if (!fs.existsSync(filePath)) return [];
    const raw = fs.readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

/* ============================================================
 * PAPER TRADING LEDGER & TRADE JOURNAL (SERVER PERSISTENT)
 * ============================================================ */

export function listPaperTrades(): PaperTrade[] {
  const filePath = resolveStoreFile('paper-trades.json');
  const trades = readJsonArray<PaperTrade>(filePath);
  return trades
    .map((t) => ({
      ...t,
      baseQuantity: typeof t.baseQuantity === 'number' && Number.isFinite(t.baseQuantity)
        ? t.baseQuantity
        : t.entryPrice > 0
          ? t.positionSizeUsdt / t.entryPrice
          : 0,
      accountCapitalRefUsdt: t.accountCapitalRefUsdt ?? null,
      riskPctUsed: t.riskPctUsed ?? null,
      feeBpsPerSide: t.feeBpsPerSide ?? 5,
      slippageBps: t.slippageBps ?? 5,
      fundingBpsPer8h: t.fundingBpsPer8h ?? 1,
      realizedRMultiple: t.realizedRMultiple ?? null,
      reviewStatus: t.reviewStatus ?? 'UNREVIEWED',
      reviewNotes: t.reviewNotes ?? '',
      lessonsLearned: t.lessonsLearned ?? '',
      reviewedAt: t.reviewedAt ?? null,
      storageType: 'SERVER_PERSISTENT' as const,
      execution_enabled: false as const,
    }))
    .sort((a, b) => Date.parse(b.entryTimestamp) - Date.parse(a.entryTimestamp));
}

export interface CreatePaperTradeInput {
  canonicalAssetId: string;
  exchange: ExchangeId;
  exchangeSymbol: string;
  timeframe: PrimaryTimeframe;
  strategyTag: string;
  direction: 'LONG' | 'SHORT';
  entryPrice: number;
  stopLoss: number;
  targetPrice: number;
  positionSizeUsdt: number;
  accountCapitalRefUsdt?: number | null;
  riskPctUsed?: number | null;
  feeBpsPerSide?: number;
  slippageBps?: number;
  fundingBpsPer8h?: number;
  notes?: string;
}

export function createPaperTradeRecord(input: CreatePaperTradeInput): PaperTrade {
  const { entryPrice, stopLoss, targetPrice, direction, positionSizeUsdt } = input;

  if (
    !Number.isFinite(entryPrice) ||
    !Number.isFinite(stopLoss) ||
    !Number.isFinite(targetPrice) ||
    !Number.isFinite(positionSizeUsdt) ||
    entryPrice <= 0 ||
    stopLoss <= 0 ||
    targetPrice <= 0 ||
    positionSizeUsdt <= 0
  ) {
    throw new Error('Entry, stop loss, target, and position size must be positive numbers.');
  }

  if (direction === 'LONG' && !(stopLoss < entryPrice && targetPrice > entryPrice)) {
    throw new Error('Invalid LONG geometry: stop loss must be below entry and target must be above entry.');
  }
  if (direction === 'SHORT' && !(stopLoss > entryPrice && targetPrice < entryPrice)) {
    throw new Error('Invalid SHORT geometry: stop loss must be above entry and target must be below entry.');
  }

  const feeBpsPerSide = Math.min(Math.max(Number(input.feeBpsPerSide ?? 5), 0), 100);
  const slippageBps = Math.min(Math.max(Number(input.slippageBps ?? 5), 0), 200);
  const fundingBpsPer8h = Math.min(Math.max(Number(input.fundingBpsPer8h ?? 1), -50), 50);

  const baseQuantity = positionSizeUsdt / entryPrice;
  const riskDist = Math.abs(entryPrice - stopLoss);
  const rewardDist = Math.abs(targetPrice - entryPrice);
  const riskAmountUsdt = riskDist * baseQuantity;
  const riskRewardRatio = riskDist > 0 ? rewardDist / riskDist : 0;
  const estimatedFeesUsdt = (positionSizeUsdt * 2 * feeBpsPerSide) / 10000;
  const estimatedSlippageUsdt = (positionSizeUsdt * slippageBps) / 10000;

  const record: PaperTrade = {
    id: `PT-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 5).toUpperCase()}`,
    canonicalAssetId: input.canonicalAssetId.toUpperCase().trim(),
    exchange: input.exchange,
    exchangeSymbol: input.exchangeSymbol.toUpperCase().trim(),
    timeframe: input.timeframe,
    strategyTag: (input.strategyTag || 'Manual-Research').trim().slice(0, 64),
    direction,
    entryPrice,
    stopLoss,
    targetPrice,
    positionSizeUsdt,
    baseQuantity,
    accountCapitalRefUsdt:
      input.accountCapitalRefUsdt && Number.isFinite(input.accountCapitalRefUsdt) && input.accountCapitalRefUsdt > 0
        ? input.accountCapitalRefUsdt
        : null,
    riskPctUsed:
      input.riskPctUsed && Number.isFinite(input.riskPctUsed) && input.riskPctUsed > 0
        ? input.riskPctUsed
        : null,
    riskAmountUsdt,
    riskRewardRatio,
    feeBpsPerSide,
    slippageBps,
    fundingBpsPer8h,
    entryTimestamp: new Date().toISOString(),
    exitPrice: null,
    exitTimestamp: null,
    exitReason: null,
    grossPnlUsdt: null,
    estimatedFeesUsdt,
    estimatedFundingUsdt: 0,
    estimatedSlippageUsdt,
    netPnlUsdt: null,
    realizedRMultiple: null,
    outcome: 'OPEN',
    notes: (input.notes ?? '').trim().slice(0, 1200),
    reviewStatus: 'UNREVIEWED',
    reviewNotes: '',
    lessonsLearned: '',
    reviewedAt: null,
    storageType: 'SERVER_PERSISTENT',
    execution_enabled: false,
  };

  const existing = listPaperTrades();
  const next = [record, ...existing];
  atomicWriteJson(resolveStoreFile('paper-trades.json'), next);
  realtimeEventBus.emit({
    type: 'paper:updated',
    data: {
      trade: record,
      action: 'CREATED',
      emittedAt: new Date().toISOString(),
      execution_enabled: false,
    },
  });
  return record;
}

export function closePaperTradeRecord(params: {
  id: string;
  exitPrice: number;
  exitReason: NonNullable<PaperTrade['exitReason']>;
  fundingUsdt?: number;
  slippageUsdtOverride?: number;
  reviewNotes?: string;
}): PaperTrade | null {
  if (!Number.isFinite(params.exitPrice) || params.exitPrice <= 0) {
    throw new Error('Exit price must be a positive number.');
  }

  const trades = listPaperTrades();
  const idx = trades.findIndex((t) => t.id === params.id);
  if (idx === -1) return null;

  const target = trades[idx];
  if (target.outcome !== 'OPEN') {
    throw new Error(`Paper trade ${params.id} is already closed (${target.outcome}).`);
  }

  const nowIso = new Date().toISOString();
  const elapsedMs = Math.max(0, Date.parse(nowIso) - Date.parse(target.entryTimestamp));
  const elapsedIntervals = Math.floor(elapsedMs / (8 * 60 * 60 * 1000));
  const autoFunding =
    elapsedIntervals > 0 ? (target.positionSizeUsdt * target.fundingBpsPer8h * elapsedIntervals) / 10000 : 0;

  const fundingUsdt =
    params.fundingUsdt !== undefined && Number.isFinite(params.fundingUsdt) ? params.fundingUsdt : autoFunding;

  const baseQty = target.baseQuantity > 0 ? target.baseQuantity : target.positionSizeUsdt / target.entryPrice;
  const exitNotional = baseQty * params.exitPrice;
  const actualFeesUsdt = ((target.positionSizeUsdt + exitNotional) * target.feeBpsPerSide) / 10000;
  const actualSlippageUsdt =
    params.slippageUsdtOverride !== undefined && Number.isFinite(params.slippageUsdtOverride) && params.slippageUsdtOverride >= 0
      ? params.slippageUsdtOverride
      : target.estimatedSlippageUsdt;

  const grossPnlUsdt =
    target.direction === 'LONG'
      ? (params.exitPrice - target.entryPrice) * baseQty
      : (target.entryPrice - params.exitPrice) * baseQty;

  const netPnlUsdt = grossPnlUsdt - actualFeesUsdt - actualSlippageUsdt - fundingUsdt;
  const realizedRMultiple = target.riskAmountUsdt > 0 ? netPnlUsdt / target.riskAmountUsdt : null;
  const outcome: PaperTrade['outcome'] =
    netPnlUsdt > 0.01 ? 'WIN' : netPnlUsdt < -0.01 ? 'LOSS' : 'BREAKEVEN';

  const updated: PaperTrade = {
    ...target,
    exitPrice: params.exitPrice,
    exitTimestamp: nowIso,
    exitReason: params.exitReason,
    estimatedFeesUsdt: actualFeesUsdt,
    estimatedSlippageUsdt: actualSlippageUsdt,
    estimatedFundingUsdt: fundingUsdt,
    grossPnlUsdt,
    netPnlUsdt,
    realizedRMultiple,
    outcome,
    reviewNotes: params.reviewNotes ? params.reviewNotes.trim().slice(0, 1200) : target.reviewNotes,
  };

  trades[idx] = updated;
  atomicWriteJson(resolveStoreFile('paper-trades.json'), trades);
  realtimeEventBus.emit({
    type: 'paper:updated',
    data: {
      trade: updated,
      action: 'CLOSED',
      emittedAt: new Date().toISOString(),
      execution_enabled: false,
    },
  });
  return updated;
}

export function updatePaperTradeJournal(
  id: string,
  patch: {
    notes?: string;
    reviewStatus?: PaperTrade['reviewStatus'];
    reviewNotes?: string;
    lessonsLearned?: string;
  }
): PaperTrade | null {
  const trades = listPaperTrades();
  const idx = trades.findIndex((t) => t.id === id);
  if (idx === -1) return null;

  const current = trades[idx];
  const nextStatus = patch.reviewStatus ?? current.reviewStatus;
  const updated: PaperTrade = {
    ...current,
    notes: patch.notes !== undefined ? patch.notes.trim().slice(0, 1200) : current.notes,
    reviewStatus: nextStatus,
    reviewNotes: patch.reviewNotes !== undefined ? patch.reviewNotes.trim().slice(0, 1200) : current.reviewNotes,
    lessonsLearned:
      patch.lessonsLearned !== undefined ? patch.lessonsLearned.trim().slice(0, 1200) : current.lessonsLearned,
    reviewedAt:
      patch.reviewStatus && patch.reviewStatus !== 'UNREVIEWED'
        ? new Date().toISOString()
        : current.reviewedAt,
  };

  trades[idx] = updated;
  atomicWriteJson(resolveStoreFile('paper-trades.json'), trades);
  realtimeEventBus.emit({
    type: 'paper:updated',
    data: {
      trade: updated,
      action: 'JOURNAL_UPDATED',
      emittedAt: new Date().toISOString(),
      execution_enabled: false,
    },
  });
  return updated;
}

/**
 * Computes unrealized P&L strictly from a verified real exchange mark/last price.
 * Never fabricates prices when markPrice is null.
 */
export function computeUnrealizedSnapshot(params: {
  trade: PaperTrade;
  markPrice: number | null;
  priceSource: string | null;
  fetchedAt: string;
  error: string | null;
  nowMs?: number;
}): PaperTradeUnrealizedSnapshot {
  const { trade, markPrice, priceSource, fetchedAt, error } = params;
  const nowMs = params.nowMs ?? Date.now();
  const elapsedMs = Math.max(0, nowMs - Date.parse(trade.entryTimestamp));
  const elapsedFundingIntervals = Math.floor(elapsedMs / (8 * 60 * 60 * 1000));
  const accruedFundingUsdt =
    elapsedFundingIntervals > 0
      ? (trade.positionSizeUsdt * trade.fundingBpsPer8h * elapsedFundingIntervals) / 10000
      : 0;

  if (markPrice === null || !Number.isFinite(markPrice) || markPrice <= 0) {
    return {
      tradeId: trade.id,
      exchange: trade.exchange,
      exchangeSymbol: trade.exchangeSymbol,
      markPrice: null,
      priceSource,
      fetchedAt,
      elapsedFundingIntervals,
      accruedFundingUsdt,
      unrealizedGrossPnlUsdt: null,
      unrealizedNetPnlUsdt: null,
      unrealizedRMultiple: null,
      distanceToStopPct: null,
      distanceToTargetPct: null,
      error: error ?? 'Real exchange mark price unavailable',
    };
  }

  const baseQty = trade.baseQuantity > 0 ? trade.baseQuantity : trade.positionSizeUsdt / trade.entryPrice;
  const unrealizedGrossPnlUsdt =
    trade.direction === 'LONG'
      ? (markPrice - trade.entryPrice) * baseQty
      : (trade.entryPrice - markPrice) * baseQty;

  const estExitNotional = baseQty * markPrice;
  const estFees = ((trade.positionSizeUsdt + estExitNotional) * trade.feeBpsPerSide) / 10000;
  const unrealizedNetPnlUsdt =
    unrealizedGrossPnlUsdt - estFees - trade.estimatedSlippageUsdt - accruedFundingUsdt;
  const unrealizedRMultiple =
    trade.riskAmountUsdt > 0 ? unrealizedNetPnlUsdt / trade.riskAmountUsdt : null;

  const distanceToStopPct =
    trade.direction === 'LONG'
      ? ((markPrice - trade.stopLoss) / markPrice) * 100
      : ((trade.stopLoss - markPrice) / markPrice) * 100;

  const distanceToTargetPct =
    trade.direction === 'LONG'
      ? ((trade.targetPrice - markPrice) / markPrice) * 100
      : ((markPrice - trade.targetPrice) / markPrice) * 100;

  return {
    tradeId: trade.id,
    exchange: trade.exchange,
    exchangeSymbol: trade.exchangeSymbol,
    markPrice,
    priceSource,
    fetchedAt,
    elapsedFundingIntervals,
    accruedFundingUsdt,
    unrealizedGrossPnlUsdt,
    unrealizedNetPnlUsdt,
    unrealizedRMultiple,
    distanceToStopPct,
    distanceToTargetPct,
    error,
  };
}

/* ============================================================
 * BACKTEST RUN HISTORY (SERVER PERSISTENT)
 * ============================================================ */

const MAX_BACKTEST_HISTORY = 50;

export function listBacktestHistory(): BacktestResult[] {
  const filePath = resolveStoreFile('backtest-history.json');
  const runs = readJsonArray<BacktestResult>(filePath);
  return runs.sort((a, b) => Date.parse(b.evaluatedAt) - Date.parse(a.evaluatedAt));
}

export function saveBacktestRun(result: BacktestResult): void {
  const existing = listBacktestHistory().filter((r) => r.runId !== result.runId);
  const next = [result, ...existing].slice(0, MAX_BACKTEST_HISTORY);
  atomicWriteJson(resolveStoreFile('backtest-history.json'), next);
}

export function getResearchStorageSummary(): {
  paperTradeCount: number;
  openPaperTradeCount: number;
  closedPaperTradeCount: number;
  backtestRunCount: number;
} {
  const trades = listPaperTrades();
  const open = trades.filter((t) => t.outcome === 'OPEN').length;
  const runs = listBacktestHistory();
  return {
    paperTradeCount: trades.length,
    openPaperTradeCount: open,
    closedPaperTradeCount: trades.length - open,
    backtestRunCount: runs.length,
  };
}

function isValidCloudPaperTrade(raw: unknown): raw is PaperTrade {
  if (!raw || typeof raw !== 'object') return false;
  const t = raw as Partial<PaperTrade>;
  return (
    typeof t.id === 'string' &&
    t.id.length > 0 &&
    typeof t.canonicalAssetId === 'string' &&
    typeof t.exchange === 'string' &&
    typeof t.exchangeSymbol === 'string' &&
    typeof t.timeframe === 'string' &&
    (t.direction === 'LONG' || t.direction === 'SHORT') &&
    typeof t.entryPrice === 'number' &&
    Number.isFinite(t.entryPrice) &&
    t.entryPrice > 0 &&
    typeof t.stopLoss === 'number' &&
    Number.isFinite(t.stopLoss) &&
    t.stopLoss > 0 &&
    typeof t.targetPrice === 'number' &&
    Number.isFinite(t.targetPrice) &&
    t.targetPrice > 0 &&
    typeof t.positionSizeUsdt === 'number' &&
    Number.isFinite(t.positionSizeUsdt) &&
    t.positionSizeUsdt > 0 &&
    typeof t.entryTimestamp === 'string'
  );
}

export function restorePaperTradesFromCloudSnapshot(incoming: unknown[]): {
  restoredCount: number;
  upgradedCount: number;
  totalCount: number;
} {
  if (!Array.isArray(incoming) || incoming.length === 0) {
    const current = listPaperTrades();
    return { restoredCount: 0, upgradedCount: 0, totalCount: current.length };
  }

  const current = listPaperTrades();
  const byId = new Map<string, PaperTrade>();
  for (const t of current) {
    byId.set(t.id, t);
  }

  let restoredCount = 0;
  let upgradedCount = 0;

  for (const raw of incoming.slice(0, 250)) {
    if (!isValidCloudPaperTrade(raw)) continue;
    const normalized: PaperTrade = {
      ...raw,
      baseQuantity:
        typeof raw.baseQuantity === 'number' && Number.isFinite(raw.baseQuantity)
          ? raw.baseQuantity
          : raw.positionSizeUsdt / raw.entryPrice,
      storageType: 'SERVER_PERSISTENT',
      execution_enabled: false,
    };

    const existing = byId.get(normalized.id);
    if (!existing) {
      byId.set(normalized.id, normalized);
      restoredCount += 1;
      continue;
    }

    const cloudClosedUpgrade = existing.outcome === 'OPEN' && normalized.outcome !== 'OPEN';
    const cloudReviewedMs = normalized.reviewedAt ? Date.parse(normalized.reviewedAt) : 0;
    const localReviewedMs = existing.reviewedAt ? Date.parse(existing.reviewedAt) : 0;
    const cloudHasMoreJournal =
      cloudReviewedMs > localReviewedMs ||
      (!existing.reviewNotes && Boolean(normalized.reviewNotes)) ||
      (!existing.lessonsLearned && Boolean(normalized.lessonsLearned));

    if (cloudClosedUpgrade || cloudHasMoreJournal) {
      byId.set(normalized.id, normalized);
      upgradedCount += 1;
    }
  }

  const next = Array.from(byId.values()).sort(
    (a, b) => Date.parse(b.entryTimestamp) - Date.parse(a.entryTimestamp)
  );
  if (restoredCount > 0 || upgradedCount > 0) {
    atomicWriteJson(resolveStoreFile('paper-trades.json'), next);
  }

  return {
    restoredCount,
    upgradedCount,
    totalCount: next.length,
  };
}

