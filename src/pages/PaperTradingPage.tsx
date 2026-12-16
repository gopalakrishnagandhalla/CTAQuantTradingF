import React, { useEffect, useMemo, useState } from 'react';
import { BookOpen, Calculator, Plus, RefreshCw } from 'lucide-react';
import { StatusBadge } from '../components/StatusBadge.tsx';
import { useAppState } from '../context/AppContext.tsx';
import {
  SUPPORTED_EXCHANGES,
  type ExchangeId,
  type PaperTrade,
  type PaperTradeUnrealizedSnapshot,
  type PrimaryTimeframe,
  type UserSettings,
} from '../types/market.ts';
import { api } from '../utils/api.ts';
import { formatNumber, formatPrice, formatTimestamp, formatUsdCompact } from '../utils/format.ts';

interface PaperTradingPageProps {
  trades: PaperTrade[];
  unrealizedMap: Record<string, PaperTradeUnrealizedSnapshot>;
  mtmLoading: boolean;
  mtmRefreshedAt: string | null;
  settings: UserSettings;
  onRefreshMtm: () => Promise<void>;
  onOpenTrade: (trade: {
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
  }) => Promise<void>;
  onCloseTrade: (
    id: string,
    exitPrice: number,
    exitReason: NonNullable<PaperTrade['exitReason']>,
    fundingUsdt: number,
    reviewNotes?: string
  ) => Promise<void>;
  onUpdateJournal: (
    id: string,
    patch: {
      notes?: string;
      reviewStatus?: PaperTrade['reviewStatus'];
      reviewNotes?: string;
      lessonsLearned?: string;
    }
  ) => Promise<void>;
}

type SizingMode = 'RISK_PCT' | 'FIXED_RISK_USD' | 'FIXED_NOTIONAL';

export const PaperTradingPage: React.FC<PaperTradingPageProps> = ({
  trades,
  unrealizedMap,
  mtmLoading,
  mtmRefreshedAt,
  settings,
  onRefreshMtm,
  onOpenTrade,
  onCloseTrade,
  onUpdateJournal,
}) => {
  const { wsConnectionState, liveTicks, subscribeMarketFeed } = useAppState();
  const [activeTab, setActiveTab] = useState<'LEDGER' | 'JOURNAL'>('LEDGER');

  // New Paper Trade + Position Sizing State
  const [exchange, setExchange] = useState<ExchangeId>('bybit');
  const [symbol, setSymbol] = useState('BTCUSDT');
  const [canonicalAssetId, setCanonicalAssetId] = useState('BTC');
  const [timeframe, setTimeframe] = useState<PrimaryTimeframe>('1h');
  const [direction, setDirection] = useState<'LONG' | 'SHORT'>('LONG');
  const [entryPrice, setEntryPrice] = useState('');
  const [stopLoss, setStopLoss] = useState('');
  const [targetPrice, setTargetPrice] = useState('');
  const [sizingMode, setSizingMode] = useState<SizingMode>('RISK_PCT');
  const [accountCapital, setAccountCapital] = useState('10000');
  const [riskPct, setRiskPct] = useState('1');
  const [fixedRiskUsd, setFixedRiskUsd] = useState('100');
  const [fixedNotionalUsd, setFixedNotionalUsd] = useState(String(settings.testNotionalUsdt));
  const [feeBps, setFeeBps] = useState('5');
  const [slippageBps, setSlippageBps] = useState('5');
  const [fundingBps, setFundingBps] = useState('1');
  const [strategyTag, setStrategyTag] = useState('MTF-Structure');
  const [notes, setNotes] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [fetchingPrice, setFetchingPrice] = useState(false);
  const [priceHint, setPriceHint] = useState<string | null>(null);

  // Close Trade Dialog State
  const [closingId, setClosingId] = useState<string | null>(null);
  const [closePrice, setClosePrice] = useState('');
  const [closeReason, setCloseReason] = useState<NonNullable<PaperTrade['exitReason']>>('MANUAL_CLOSE');
  const [closeFunding, setCloseFunding] = useState('0');
  const [closeReviewNotes, setCloseReviewNotes] = useState('');
  const [closeError, setCloseError] = useState<string | null>(null);

  // Trade Journal Filter & Edit State
  const [filterOutcome, setFilterOutcome] = useState<'ALL' | 'OPEN' | 'WIN' | 'LOSS' | 'BREAKEVEN'>('ALL');
  const [filterExchange, setFilterExchange] = useState<'ALL' | ExchangeId>('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedJournalId, setSelectedJournalId] = useState<string | null>(null);
  const [editNotes, setEditNotes] = useState('');
  const [editReviewStatus, setEditReviewStatus] = useState<PaperTrade['reviewStatus']>('UNREVIEWED');
  const [editReviewNotes, setEditReviewNotes] = useState('');
  const [editLessons, setEditLessons] = useState('');
  const [journalSavedMsg, setJournalSavedMsg] = useState<string | null>(null);

  // Live Position Sizing Calculator
  const sizingPreview = useMemo(() => {
    const entry = Number(entryPrice);
    const sl = Number(stopLoss);
    const tp = Number(targetPrice);
    const cap = Number(accountCapital);
    const rPct = Number(riskPct);
    const fRisk = Number(fixedRiskUsd);
    const fNotional = Number(fixedNotionalUsd);
    const fee = Number(feeBps || 0);
    const slip = Number(slippageBps || 0);

    if (!Number.isFinite(entry) || !Number.isFinite(sl) || entry <= 0 || sl <= 0 || entry === sl) {
      return null;
    }

    const stopDist = Math.abs(entry - sl);
    const stopDistPct = (stopDist / entry) * 100;
    const rewardDist = Number.isFinite(tp) && tp > 0 ? Math.abs(tp - entry) : 0;
    const rr = rewardDist > 0 ? rewardDist / stopDist : null;

    let notional = 0;
    let riskUsd = 0;
    let baseQty = 0;
    let effectiveRiskPct: number | null = null;

    if (sizingMode === 'RISK_PCT') {
      if (!Number.isFinite(cap) || cap <= 0 || !Number.isFinite(rPct) || rPct <= 0) return null;
      riskUsd = cap * (rPct / 100);
      baseQty = riskUsd / stopDist;
      notional = baseQty * entry;
      effectiveRiskPct = rPct;
    } else if (sizingMode === 'FIXED_RISK_USD') {
      if (!Number.isFinite(fRisk) || fRisk <= 0) return null;
      riskUsd = fRisk;
      baseQty = riskUsd / stopDist;
      notional = baseQty * entry;
      effectiveRiskPct = Number.isFinite(cap) && cap > 0 ? (riskUsd / cap) * 100 : null;
    } else {
      if (!Number.isFinite(fNotional) || fNotional <= 0) return null;
      notional = fNotional;
      baseQty = notional / entry;
      riskUsd = stopDist * baseQty;
      effectiveRiskPct = Number.isFinite(cap) && cap > 0 ? (riskUsd / cap) * 100 : null;
    }

    const estFees = (notional * 2 * fee) / 10000;
    const estSlip = (notional * slip) / 10000;
    const projectedGrossReward = rewardDist > 0 ? rewardDist * baseQty : null;
    const projectedNetReward =
      projectedGrossReward !== null ? projectedGrossReward - estFees - estSlip : null;
    const impliedLeverage = Number.isFinite(cap) && cap > 0 ? notional / cap : null;

    return {
      notional,
      baseQty,
      riskUsd,
      stopDistPct,
      rr,
      estFees,
      estSlip,
      projectedNetReward,
      impliedLeverage,
      effectiveRiskPct,
      capitalRef: Number.isFinite(cap) && cap > 0 ? cap : null,
    };
  }, [
    entryPrice,
    stopLoss,
    targetPrice,
    sizingMode,
    accountCapital,
    riskPct,
    fixedRiskUsd,
    fixedNotionalUsd,
    feeBps,
    slippageBps,
  ]);

  const handleFetchLiveReference = async () => {
    setFetchingPrice(true);
    setPriceHint(null);
    try {
      const bundle = await api.getMarketData(settings.apiBaseUrl, exchange, symbol.trim().toUpperCase(), timeframe, 30);
      const px = bundle.ticker?.markPrice ?? bundle.ticker?.lastPrice ?? null;
      if (px === null) {
        setPriceHint(`Live price unavailable from ${exchange.toUpperCase()}: ${bundle.providerErrors.join('; ') || 'No ticker returned'}`);
        return;
      }
      setEntryPrice(String(px));
      if (bundle.funding?.fundingRate !== null && bundle.funding?.fundingRate !== undefined) {
        const bps = bundle.funding.fundingRate * 10000;
        const adverse = direction === 'LONG' ? bps : -bps;
        setFundingBps(adverse.toFixed(2));
      }
      setPriceHint(
        `Loaded live ${exchange.toUpperCase()} price ${formatPrice(px)} (${bundle.ticker?.source ?? 'Public REST'}) at ${formatTimestamp(bundle.requestTimestamp, settings.timezone)}`
      );
    } catch (err: unknown) {
      setPriceHint(err instanceof Error ? err.message : 'Unable to fetch live ticker price');
    } finally {
      setFetchingPrice(false);
    }
  };

  const handleOpen = async (e: React.FormEvent) => {
    e.preventDefault();
    const entry = Number(entryPrice);
    const sl = Number(stopLoss);
    const tp = Number(targetPrice);

    if (!Number.isFinite(entry) || !Number.isFinite(sl) || !Number.isFinite(tp) || entry <= 0) {
      setFormError('Enter valid positive numeric values for entry, stop loss, and target.');
      return;
    }
    if (direction === 'LONG' && !(sl < entry && tp > entry)) {
      setFormError('Invalid LONG geometry: Stop Loss must be below Entry and Target must be above Entry.');
      return;
    }
    if (direction === 'SHORT' && !(sl > entry && tp < entry && tp > 0)) {
      setFormError('Invalid SHORT geometry: Stop Loss must be above Entry and Target must be below Entry.');
      return;
    }
    if (!sizingPreview || sizingPreview.notional <= 0) {
      setFormError('Position sizing inputs must produce a positive USDT notional.');
      return;
    }

    setFormError(null);
    setSubmitting(true);
    try {
      await onOpenTrade({
        canonicalAssetId: canonicalAssetId.trim().toUpperCase() || symbol.trim().toUpperCase(),
        exchange,
        exchangeSymbol: symbol.trim().toUpperCase(),
        timeframe,
        strategyTag: strategyTag.trim() || 'Manual-Research',
        direction,
        entryPrice: entry,
        stopLoss: sl,
        targetPrice: tp,
        positionSizeUsdt: sizingPreview.notional,
        accountCapitalRefUsdt: sizingPreview.capitalRef,
        riskPctUsed: sizingPreview.effectiveRiskPct,
        feeBpsPerSide: Number(feeBps || 0),
        slippageBps: Number(slippageBps || 0),
        fundingBpsPer8h: Number(fundingBps || 0),
        notes: notes.trim(),
      });
      setEntryPrice('');
      setStopLoss('');
      setTargetPrice('');
      setNotes('');
      setPriceHint(null);
    } catch (err: unknown) {
      setFormError(err instanceof Error ? err.message : 'Failed to open paper trade');
    } finally {
      setSubmitting(false);
    }
  };

  const handleCloseSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!closingId) return;
    const px = Number(closePrice);
    const fund = Number(closeFunding || 0);
    if (!Number.isFinite(px) || px <= 0) {
      setCloseError('Enter a valid positive exit price.');
      return;
    }
    setCloseError(null);
    await onCloseTrade(
      closingId,
      px,
      closeReason,
      Number.isFinite(fund) ? fund : 0,
      closeReviewNotes.trim() || undefined
    );
    setClosingId(null);
    setClosePrice('');
    setCloseFunding('0');
    setCloseReviewNotes('');
  };

  const openJournalEditor = (t: PaperTrade) => {
    setSelectedJournalId(t.id);
    setEditNotes(t.notes || '');
    setEditReviewStatus(t.reviewStatus || 'UNREVIEWED');
    setEditReviewNotes(t.reviewNotes || '');
    setEditLessons(t.lessonsLearned || '');
    setJournalSavedMsg(null);
  };

  const handleSaveJournal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedJournalId) return;
    await onUpdateJournal(selectedJournalId, {
      notes: editNotes,
      reviewStatus: editReviewStatus,
      reviewNotes: editReviewNotes,
      lessonsLearned: editLessons,
    });
    setJournalSavedMsg('Trade journal entry saved.');
  };

  const closedTrades = trades.filter((t) => t.outcome !== 'OPEN');
  const openTrades = trades.filter((t) => t.outcome === 'OPEN');
  const wins = closedTrades.filter((t) => t.outcome === 'WIN');
  const losses = closedTrades.filter((t) => t.outcome === 'LOSS');
  const realizedNetPnl = closedTrades.reduce((s, t) => s + (t.netPnlUsdt ?? 0), 0);
  const grossProfit = wins.reduce((s, t) => s + (t.netPnlUsdt ?? 0), 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + (t.netPnlUsdt ?? 0), 0));
  const profitFactor = grossLoss > 0 ? grossProfit / grossLoss : null;
  const expectancy = closedTrades.length > 0 ? realizedNetPnl / closedTrades.length : null;

  // Keep live ticker streams active for all open paper trades
  useEffect(() => {
    for (const t of openTrades) {
      subscribeMarketFeed(t.canonicalAssetId, t.exchange);
    }
  }, [openTrades, subscribeMarketFeed]);

  // Merge REST mark-to-market snapshots with real-time WebSocket tick updates
  const effectiveUnrealizedMap = useMemo(() => {
    const merged: Record<string, PaperTradeUnrealizedSnapshot> = { ...unrealizedMap };
    const nowMs = Date.now();
    for (const t of openTrades) {
      const restSnap = unrealizedMap[t.id];
      const tick = liveTicks[`${t.exchange}:${t.canonicalAssetId.toUpperCase()}`];
      if (!tick || !Number.isFinite(tick.lastPrice) || tick.lastPrice <= 0) {
        continue;
      }
      const tickMs = Date.parse(tick.receivedAt);
      const restMs = restSnap?.fetchedAt ? Date.parse(restSnap.fetchedAt) : 0;
      if (Number.isFinite(restMs) && Number.isFinite(tickMs) && tickMs < restMs) {
        continue;
      }

      const markPrice = tick.lastPrice;
      const baseQty = t.baseQuantity > 0 ? t.baseQuantity : t.positionSizeUsdt / t.entryPrice;
      const unrealizedGrossPnlUsdt =
        t.direction === 'LONG'
          ? (markPrice - t.entryPrice) * baseQty
          : (t.entryPrice - markPrice) * baseQty;
      const estExitNotional = baseQty * markPrice;
      const estFees = ((t.positionSizeUsdt + estExitNotional) * t.feeBpsPerSide) / 10000;
      const entryMs = Date.parse(t.entryTimestamp);
      const elapsedFundingIntervals =
        Number.isFinite(entryMs) && nowMs > entryMs
          ? Math.floor((nowMs - entryMs) / (8 * 60 * 60 * 1000))
          : 0;
      const accruedFundingUsdt =
        restSnap && restSnap.elapsedFundingIntervals === elapsedFundingIntervals
          ? restSnap.accruedFundingUsdt
          : (t.positionSizeUsdt * (t.fundingBpsPer8h / 10000)) * elapsedFundingIntervals;

      const unrealizedNetPnlUsdt =
        unrealizedGrossPnlUsdt - estFees - t.estimatedSlippageUsdt - accruedFundingUsdt;
      const unrealizedRMultiple =
        t.riskAmountUsdt > 0 ? unrealizedNetPnlUsdt / t.riskAmountUsdt : null;
      const distanceToStopPct =
        t.direction === 'LONG'
          ? ((markPrice - t.stopLoss) / markPrice) * 100
          : ((t.stopLoss - markPrice) / markPrice) * 100;
      const distanceToTargetPct =
        t.direction === 'LONG'
          ? ((t.targetPrice - markPrice) / markPrice) * 100
          : ((markPrice - t.targetPrice) / markPrice) * 100;

      merged[t.id] = {
        tradeId: t.id,
        exchange: t.exchange,
        exchangeSymbol: t.exchangeSymbol,
        markPrice,
        priceSource: `${tick.exchange.toUpperCase()} ${tick.transport === 'WEBSOCKET' ? 'Live WS' : 'Live REST'}`,
        fetchedAt: tick.receivedAt,
        elapsedFundingIntervals,
        accruedFundingUsdt,
        unrealizedGrossPnlUsdt,
        unrealizedNetPnlUsdt,
        unrealizedRMultiple,
        distanceToStopPct,
        distanceToTargetPct,
        error: null,
      };
    }
    return merged;
  }, [openTrades, unrealizedMap, liveTicks]);

  const unrealizedStats = useMemo(() => {
    let totalUnrealizedNet = 0;
    let pricedCount = 0;
    for (const t of openTrades) {
      const snap = effectiveUnrealizedMap[t.id];
      if (snap && snap.unrealizedNetPnlUsdt !== null) {
        totalUnrealizedNet += snap.unrealizedNetPnlUsdt;
        pricedCount += 1;
      }
    }
    return { totalUnrealizedNet, pricedCount };
  }, [openTrades, effectiveUnrealizedMap]);

  const filteredTrades = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return trades.filter((t) => {
      if (filterOutcome !== 'ALL' && t.outcome !== filterOutcome) return false;
      if (filterExchange !== 'ALL' && t.exchange !== filterExchange) return false;
      if (q) {
        const hay = `${t.id} ${t.exchangeSymbol} ${t.canonicalAssetId} ${t.strategyTag} ${t.notes} ${t.reviewNotes}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [trades, filterOutcome, filterExchange, searchQuery]);

  const selectedJournalTrade = trades.find((t) => t.id === selectedJournalId) ?? null;

  return (
    <div className="space-y-5">
      {/* Header Banner */}
      <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold text-slate-100">Paper Trading & Trade Journal (Simulated Only)</h1>
          <p className="text-xs text-slate-400 mt-0.5">
            Isolated from live exchange execution. Supports risk-based position sizing, entry/exit records, fees, funding, slippage, realized P&L, real-exchange mark-to-market unrealized P&L, and post-trade journaling.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded border border-[#1E2E4A] bg-[#080E1A] p-0.5 text-xs">
            <button
              type="button"
              onClick={() => setActiveTab('LEDGER')}
              className={`px-3 py-1 rounded cursor-pointer ${
                activeTab === 'LEDGER' ? 'bg-teal-600 text-slate-950 font-semibold' : 'text-slate-300 hover:text-white'
              }`}
            >
              Ledger & Positions ({trades.length})
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('JOURNAL')}
              className={`inline-flex items-center gap-1 px-3 py-1 rounded cursor-pointer ${
                activeTab === 'JOURNAL' ? 'bg-teal-600 text-slate-950 font-semibold' : 'text-slate-300 hover:text-white'
              }`}
            >
              <BookOpen className="w-3.5 h-3.5" /> Trade Journal
            </button>
          </div>
          <span className="text-[11px] font-mono text-amber-300 border border-amber-500/30 bg-amber-950/20 px-2 py-1 rounded">
            execution_enabled=false · Server-Persisted
          </span>
        </div>
      </div>

      {/* Summary KPI Strip — Realized vs Unrealized strictly separated */}
      <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3 text-xs">
        <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3.5">
          <div className="text-slate-400">Open / Closed</div>
          <div className="mt-1 text-xl font-semibold tabular text-slate-100">
            {openTrades.length} <span className="text-xs text-slate-500">/ {closedTrades.length}</span>
          </div>
        </div>
        <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3.5">
          <div className="text-slate-400">Realized Net P&L</div>
          <div className={`mt-1 text-xl font-semibold tabular ${realizedNetPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
            {closedTrades.length > 0 ? formatUsdCompact(realizedNetPnl) : 'Not Available'}
          </div>
        </div>
        <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3.5">
          <div className="flex items-center justify-between">
            <span className="text-slate-400">Unrealized Net P&L</span>
            <button
              type="button"
              onClick={onRefreshMtm}
              disabled={mtmLoading || openTrades.length === 0}
              className="text-[10px] text-teal-400 hover:text-teal-300 disabled:opacity-40 inline-flex items-center gap-0.5 cursor-pointer"
              title="Fetch real exchange mark prices for open paper trades"
            >
              <RefreshCw className={`w-3 h-3 ${mtmLoading ? 'animate-spin' : ''}`} /> MTM
            </button>
          </div>
          <div
            className={`mt-1 text-xl font-semibold tabular ${
              unrealizedStats.pricedCount === 0
                ? 'text-slate-400'
                : unrealizedStats.totalUnrealizedNet >= 0
                  ? 'text-emerald-400'
                  : 'text-rose-400'
            }`}
          >
            {openTrades.length === 0
              ? 'No Open'
              : unrealizedStats.pricedCount > 0
                ? formatUsdCompact(unrealizedStats.totalUnrealizedNet)
                : 'Click MTM'}
          </div>
        </div>
        <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3.5">
          <div className="text-slate-400">Realized Win Rate</div>
          <div className="mt-1 text-xl font-semibold tabular text-slate-100">
            {closedTrades.length > 0 ? `${((wins.length / closedTrades.length) * 100).toFixed(1)}%` : 'Not Available'}
          </div>
        </div>
        <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3.5">
          <div className="text-slate-400">Profit Factor</div>
          <div className="mt-1 text-xl font-semibold tabular text-slate-100">
            {profitFactor !== null ? formatNumber(profitFactor, 2) : 'Not Available'}
          </div>
        </div>
        <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3.5">
          <div className="text-slate-400">Expectancy / Trade</div>
          <div className="mt-1 text-xl font-semibold tabular text-slate-100">
            {expectancy !== null ? `$${formatNumber(expectancy, 2)}` : 'Not Available'}
          </div>
        </div>
      </div>

      {activeTab === 'LEDGER' && (
        <>
          {/* Open New Paper Trade + Position Sizing Calculator */}
          <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Calculator className="w-4 h-4 text-teal-400" />
                <h2 className="text-sm font-semibold text-slate-100">
                  Record New Paper Trade & Position Sizing Calculator
                </h2>
              </div>
              <button
                type="button"
                onClick={handleFetchLiveReference}
                disabled={fetchingPrice}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs bg-[#111C33] hover:bg-[#172744] border border-[#1E2E4A] text-teal-300 rounded cursor-pointer disabled:opacity-50"
              >
                <RefreshCw className={`w-3 h-3 ${fetchingPrice ? 'animate-spin' : ''}`} />
                {fetchingPrice ? 'Fetching...' : 'Fetch Live Mark & Funding'}
              </button>
            </div>

            {priceHint && (
              <div className="text-[11px] text-teal-300 bg-teal-950/25 border border-teal-500/30 rounded px-3 py-1.5">
                {priceHint}
              </div>
            )}

            <form onSubmit={handleOpen} className="space-y-3 text-xs">
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
                <div>
                  <label className="block text-slate-400 mb-1">Exchange</label>
                  <select
                    value={exchange}
                    onChange={(e) => {
                      const ex = e.target.value as ExchangeId;
                      setExchange(ex);
                      const base = canonicalAssetId || 'BTC';
                      setSymbol(ex === 'okx' ? `${base}-USDT-SWAP` : `${base}USDT`);
                    }}
                    className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100"
                  >
                    {SUPPORTED_EXCHANGES.map((ex) => (
                      <option key={ex} value={ex}>
                        {ex.toUpperCase()}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-slate-400 mb-1">Symbol</label>
                  <input
                    type="text"
                    value={symbol}
                    onChange={(e) => {
                      const up = e.target.value.toUpperCase();
                      setSymbol(up);
                      setCanonicalAssetId(up.replace(/-?USDT(-SWAP)?$/, ''));
                    }}
                    className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                  />
                </div>
                <div>
                  <label className="block text-slate-400 mb-1">Direction</label>
                  <select
                    value={direction}
                    onChange={(e) => setDirection(e.target.value as 'LONG' | 'SHORT')}
                    className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100"
                  >
                    <option value="LONG">LONG</option>
                    <option value="SHORT">SHORT</option>
                  </select>
                </div>
                <div>
                  <label className="block text-slate-400 mb-1">Timeframe</label>
                  <select
                    value={timeframe}
                    onChange={(e) => setTimeframe(e.target.value as PrimaryTimeframe)}
                    className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100"
                  >
                    {(['5m', '15m', '1h', '4h', '1d'] as PrimaryTimeframe[]).map((tf) => (
                      <option key={tf} value={tf}>
                        {tf}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-slate-400 mb-1">Strategy Tag</label>
                  <input
                    type="text"
                    value={strategyTag}
                    onChange={(e) => setStrategyTag(e.target.value)}
                    className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100"
                  />
                </div>
                <div>
                  <label className="block text-slate-400 mb-1">Position Sizing Mode</label>
                  <select
                    value={sizingMode}
                    onChange={(e) => setSizingMode(e.target.value as SizingMode)}
                    className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100"
                  >
                    <option value="RISK_PCT">Risk % of Capital</option>
                    <option value="FIXED_RISK_USD">Fixed Risk (USDT)</option>
                    <option value="FIXED_NOTIONAL">Fixed Notional (USDT)</option>
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
                <div>
                  <label className="block text-slate-400 mb-1">Entry Price</label>
                  <input
                    type="number"
                    step="any"
                    value={entryPrice}
                    onChange={(e) => setEntryPrice(e.target.value)}
                    placeholder="e.g. 50000"
                    className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                  />
                </div>
                <div>
                  <label className="block text-slate-400 mb-1">Stop Loss</label>
                  <input
                    type="number"
                    step="any"
                    value={stopLoss}
                    onChange={(e) => setStopLoss(e.target.value)}
                    placeholder="e.g. 49000"
                    className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                  />
                </div>
                <div>
                  <label className="block text-slate-400 mb-1">Target Price</label>
                  <input
                    type="number"
                    step="any"
                    value={targetPrice}
                    onChange={(e) => setTargetPrice(e.target.value)}
                    placeholder="e.g. 53000"
                    className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                  />
                </div>

                {sizingMode === 'RISK_PCT' && (
                  <>
                    <div>
                      <label className="block text-slate-400 mb-1">Account Capital (USDT)</label>
                      <input
                        type="number"
                        step="any"
                        value={accountCapital}
                        onChange={(e) => setAccountCapital(e.target.value)}
                        className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                      />
                    </div>
                    <div>
                      <label className="block text-slate-400 mb-1">Risk / Trade (%)</label>
                      <input
                        type="number"
                        step="0.1"
                        value={riskPct}
                        onChange={(e) => setRiskPct(e.target.value)}
                        className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                      />
                    </div>
                  </>
                )}

                {sizingMode === 'FIXED_RISK_USD' && (
                  <div className="sm:col-span-2">
                    <label className="block text-slate-400 mb-1">Fixed Risk Amount (USDT)</label>
                    <input
                      type="number"
                      step="any"
                      value={fixedRiskUsd}
                      onChange={(e) => setFixedRiskUsd(e.target.value)}
                      className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                    />
                  </div>
                )}

                {sizingMode === 'FIXED_NOTIONAL' && (
                  <div className="sm:col-span-2">
                    <label className="block text-slate-400 mb-1">Position Size (USDT Notional)</label>
                    <input
                      type="number"
                      step="any"
                      value={fixedNotionalUsd}
                      onChange={(e) => setFixedNotionalUsd(e.target.value)}
                      className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                    />
                  </div>
                )}

                <div className="grid grid-cols-3 gap-1.5">
                  <div>
                    <label className="block text-slate-400 mb-1 text-[10px]">Fee bps</label>
                    <input
                      type="number"
                      step="any"
                      value={feeBps}
                      onChange={(e) => setFeeBps(e.target.value)}
                      className="w-full px-1.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                    />
                  </div>
                  <div>
                    <label className="block text-slate-400 mb-1 text-[10px]">Slip bps</label>
                    <input
                      type="number"
                      step="any"
                      value={slippageBps}
                      onChange={(e) => setSlippageBps(e.target.value)}
                      className="w-full px-1.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                    />
                  </div>
                  <div>
                    <label className="block text-slate-400 mb-1 text-[10px]">Fund/8h</label>
                    <input
                      type="number"
                      step="any"
                      value={fundingBps}
                      onChange={(e) => setFundingBps(e.target.value)}
                      className="w-full px-1.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                    />
                  </div>
                </div>
              </div>

              {/* Position Sizing Calculation Preview */}
              {sizingPreview && (
                <div className="bg-[#080E1A] border border-[#1A2844] rounded px-3 py-2 grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-7 gap-2 text-[11px] tabular">
                  <div>
                    <span className="text-slate-500 block">Computed Notional</span>
                    <span className="text-slate-100 font-semibold">${formatNumber(sizingPreview.notional, 2)}</span>
                  </div>
                  <div>
                    <span className="text-slate-500 block">Base Quantity</span>
                    <span className="text-slate-200">{formatNumber(sizingPreview.baseQty, 5)}</span>
                  </div>
                  <div>
                    <span className="text-slate-500 block">Dollar Risk (1R)</span>
                    <span className="text-amber-300 font-semibold">
                      ${formatNumber(sizingPreview.riskUsd, 2)} ({formatNumber(sizingPreview.stopDistPct, 2)}% SL)
                    </span>
                  </div>
                  <div>
                    <span className="text-slate-500 block">R:R Ratio</span>
                    <span className="text-teal-300 font-semibold">
                      {sizingPreview.rr !== null ? `1:${formatNumber(sizingPreview.rr, 2)}` : 'N/A'}
                    </span>
                  </div>
                  <div>
                    <span className="text-slate-500 block">Est. Fees + Slip</span>
                    <span className="text-slate-300">
                      ${formatNumber(sizingPreview.estFees + sizingPreview.estSlip, 2)}
                    </span>
                  </div>
                  <div>
                    <span className="text-slate-500 block">Net Reward @ TP</span>
                    <span className="text-emerald-400">
                      {sizingPreview.projectedNetReward !== null
                        ? `$${formatNumber(sizingPreview.projectedNetReward, 2)}`
                        : 'N/A'}
                    </span>
                  </div>
                  <div>
                    <span className="text-slate-500 block">Implied Leverage</span>
                    <span className="text-slate-300">
                      {sizingPreview.impliedLeverage !== null ? `${formatNumber(sizingPreview.impliedLeverage, 2)}x` : 'N/A'}
                    </span>
                  </div>
                </div>
              )}

              <div className="flex flex-col sm:flex-row gap-3 items-stretch sm:items-end">
                <div className="flex-1">
                  <label className="block text-slate-400 mb-1">Entry Thesis / Trade Journal Note</label>
                  <input
                    type="text"
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    placeholder="Document structural trigger, MTF context, invalidation thesis..."
                    className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100"
                  />
                </div>
                <button
                  type="submit"
                  disabled={submitting}
                  className="inline-flex items-center justify-center gap-1.5 px-4 py-1.5 bg-teal-600 hover:bg-teal-500 disabled:opacity-50 text-slate-950 font-semibold rounded cursor-pointer whitespace-nowrap"
                >
                  <Plus className="w-3.5 h-3.5" /> {submitting ? 'Saving...' : 'Open Paper Trade'}
                </button>
              </div>
            </form>
            {formError && <div className="text-xs text-rose-400">{formError}</div>}
          </div>

          {/* Close Paper Trade Panel */}
          {closingId && (
            <div className="bg-[#101A30] border border-teal-500/40 rounded p-4 space-y-3 text-xs">
              <div className="font-semibold text-slate-100">Close Paper Trade ({closingId})</div>
              <form onSubmit={handleCloseSubmit} className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3 items-end">
                <div>
                  <label className="block text-slate-400 mb-1">Actual Exit Price</label>
                  <input
                    type="number"
                    step="any"
                    value={closePrice}
                    onChange={(e) => setClosePrice(e.target.value)}
                    className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                  />
                </div>
                <div>
                  <label className="block text-slate-400 mb-1">Exit Reason</label>
                  <select
                    value={closeReason}
                    onChange={(e) => setCloseReason(e.target.value as NonNullable<PaperTrade['exitReason']>)}
                    className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100"
                  >
                    <option value="MANUAL_CLOSE">Manual Close</option>
                    <option value="TARGET_REACHED">Target Reached</option>
                    <option value="STOP_TRIGGERED">Stop Triggered</option>
                    <option value="INVALIDATED">Invalidated</option>
                    <option value="TIME_EXIT">Time Exit</option>
                  </select>
                </div>
                <div>
                  <label className="block text-slate-400 mb-1">Funding Paid/Rec (USDT)</label>
                  <input
                    type="number"
                    step="any"
                    value={closeFunding}
                    onChange={(e) => setCloseFunding(e.target.value)}
                    className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                  />
                </div>
                <div>
                  <label className="block text-slate-400 mb-1">Exit Review Note</label>
                  <input
                    type="text"
                    value={closeReviewNotes}
                    onChange={(e) => setCloseReviewNotes(e.target.value)}
                    placeholder="Optional exit context..."
                    className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100"
                  />
                </div>
                <div className="flex gap-2">
                  <button
                    type="submit"
                    className="flex-1 px-3 py-1.5 bg-teal-600 hover:bg-teal-500 text-slate-950 font-semibold rounded cursor-pointer"
                  >
                    Confirm Close
                  </button>
                  <button
                    type="button"
                    onClick={() => setClosingId(null)}
                    className="px-3 py-1.5 bg-[#15223D] text-slate-300 rounded cursor-pointer"
                  >
                    Cancel
                  </button>
                </div>
              </form>
              {closeError && <div className="text-rose-400">{closeError}</div>}
            </div>
          )}

          {/* Filter Strip + Mark-to-Market Timestamp */}
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search symbol, ID, strategy, note..."
                className="px-2.5 py-1.5 bg-[#0C1425] border border-[#1E2E4A] rounded text-slate-100 w-56"
              />
              <select
                value={filterOutcome}
                onChange={(e) => setFilterOutcome(e.target.value as typeof filterOutcome)}
                className="px-2.5 py-1.5 bg-[#0C1425] border border-[#1E2E4A] rounded text-slate-200"
              >
                <option value="ALL">All Outcomes</option>
                <option value="OPEN">Open Only</option>
                <option value="WIN">Wins</option>
                <option value="LOSS">Losses</option>
                <option value="BREAKEVEN">Breakeven</option>
              </select>
              <select
                value={filterExchange}
                onChange={(e) => setFilterExchange(e.target.value as typeof filterExchange)}
                className="px-2.5 py-1.5 bg-[#0C1425] border border-[#1E2E4A] rounded text-slate-200"
              >
                <option value="ALL">All Exchanges</option>
                {SUPPORTED_EXCHANGES.map((ex) => (
                  <option key={ex} value={ex}>
                    {ex.toUpperCase()}
                  </option>
                ))}
              </select>
            </div>
            <div className="flex items-center gap-2">
              <span
                className={`inline-flex items-center gap-1 text-[11px] font-mono ${
                  wsConnectionState === 'connected' ? 'text-emerald-300' : 'text-amber-300'
                }`}
              >
                <span
                  className={`w-1.5 h-1.5 rounded-full ${
                    wsConnectionState === 'connected' ? 'bg-emerald-400 animate-pulse' : 'bg-amber-400'
                  }`}
                />
                {wsConnectionState === 'connected' ? 'Live WS MTM' : `WS ${wsConnectionState.toUpperCase()}`}
              </span>
              {mtmRefreshedAt && (
                <span className="text-[11px] text-slate-500 tabular">
                  MTM Updated: {formatTimestamp(mtmRefreshedAt, settings.timezone)}
                </span>
              )}
              <button
                type="button"
                onClick={onRefreshMtm}
                disabled={mtmLoading || openTrades.length === 0}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-[#111C33] hover:bg-[#172744] border border-[#1E2E4A] text-teal-300 rounded cursor-pointer disabled:opacity-40"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${mtmLoading ? 'animate-spin' : ''}`} />
                Refresh Unrealized P&L
              </button>
            </div>
          </div>

          {/* Paper Trades Ledger Table */}
          <div className="bg-[#0C1425] border border-[#1E2E4A] rounded overflow-hidden">
            {filteredTrades.length === 0 ? (
              <div className="p-8 text-center text-sm text-slate-400">
                {trades.length === 0
                  ? 'No paper trades recorded yet. Open a paper trade above or from a valid setup in Analysis Lab.'
                  : 'No paper trades match the current filters.'}
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="border-b border-[#1A2844] text-slate-400 text-left bg-[#0A1120]">
                      <th className="py-2.5 px-3 font-medium">ID / Instrument</th>
                      <th className="py-2.5 px-3 font-medium">Side / TF</th>
                      <th className="py-2.5 px-3 font-medium text-right">Entry / SL / TP</th>
                      <th className="py-2.5 px-3 font-medium text-right">Notional / 1R</th>
                      <th className="py-2.5 px-3 font-medium text-right">Mark / Exit</th>
                      <th className="py-2.5 px-3 font-medium text-right">Costs (Fee+Slip+Fund)</th>
                      <th className="py-2.5 px-3 font-medium text-right">Unrealized / Realized Net P&L</th>
                      <th className="py-2.5 px-3 font-medium">Outcome</th>
                      <th className="py-2.5 px-3 font-medium text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#15223D]">
                    {filteredTrades.map((t) => {
                      const snap = t.outcome === 'OPEN' ? effectiveUnrealizedMap[t.id] : undefined;
                      const displayPnl =
                        t.outcome === 'OPEN' ? snap?.unrealizedNetPnlUsdt ?? null : t.netPnlUsdt;
                      const displayR =
                        t.outcome === 'OPEN' ? snap?.unrealizedRMultiple ?? null : t.realizedRMultiple;
                      const totalCosts =
                        t.estimatedFeesUsdt +
                        t.estimatedSlippageUsdt +
                        (t.outcome === 'OPEN' ? snap?.accruedFundingUsdt ?? 0 : t.estimatedFundingUsdt);

                      return (
                        <tr key={t.id} className="hover:bg-[#111C33]">
                          <td className="py-2.5 px-3 whitespace-nowrap">
                            <div className="font-semibold text-slate-100">
                              {t.exchangeSymbol}{' '}
                              <span className="text-slate-500 font-normal">· {t.exchange.toUpperCase()}</span>
                            </div>
                            <div className="text-[10px] text-slate-500 tabular">
                              {t.id} · {t.strategyTag} · {formatTimestamp(t.entryTimestamp, settings.timezone)}
                            </div>
                          </td>
                          <td className="py-2.5 px-3 whitespace-nowrap">
                            <div className="flex items-center gap-1.5">
                              <StatusBadge label={t.direction} />
                              <span className="text-slate-400 tabular">{t.timeframe}</span>
                            </div>
                          </td>
                          <td className="py-2.5 px-3 tabular text-right text-slate-200 whitespace-nowrap">
                            {formatPrice(t.entryPrice)} / {formatPrice(t.stopLoss)} / {formatPrice(t.targetPrice)}
                            <div className="text-[10px] text-slate-500">RR 1:{formatNumber(t.riskRewardRatio, 2)}</div>
                          </td>
                          <td className="py-2.5 px-3 tabular text-right text-slate-300 whitespace-nowrap">
                            ${formatNumber(t.positionSizeUsdt, 0)} / ${formatNumber(t.riskAmountUsdt, 2)}
                            <div className="text-[10px] text-slate-500">
                              Qty {formatNumber(t.baseQuantity || t.positionSizeUsdt / t.entryPrice, 4)}
                            </div>
                          </td>
                          <td className="py-2.5 px-3 tabular text-right text-slate-300 whitespace-nowrap">
                            {t.outcome === 'OPEN' ? (
                              snap?.markPrice ? (
                                <div>
                                  <span className="text-teal-300">{formatPrice(snap.markPrice)}</span>
                                  <div className="text-[10px] text-slate-500">
                                    {snap.priceSource ?? 'Live Mark'}
                                  </div>
                                </div>
                              ) : (
                                <span className="text-slate-500">{snap?.error ? 'Unavailable' : 'Open'}</span>
                              )
                            ) : (
                              <div>
                                <span>{t.exitPrice !== null ? formatPrice(t.exitPrice) : '—'}</span>
                                <div className="text-[10px] text-slate-500">{t.exitReason}</div>
                              </div>
                            )}
                          </td>
                          <td className="py-2.5 px-3 tabular text-right text-slate-400 whitespace-nowrap">
                            ${formatNumber(totalCosts, 2)}
                            <div className="text-[10px] text-slate-500">
                              F:${formatNumber(t.estimatedFeesUsdt, 2)} S:${formatNumber(t.estimatedSlippageUsdt, 2)}
                            </div>
                          </td>
                          <td className="py-2.5 px-3 tabular text-right whitespace-nowrap">
                            {displayPnl === null ? (
                              <span className="text-slate-500">—</span>
                            ) : (
                              <div>
                                <span className={`font-semibold ${displayPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                                  {displayPnl >= 0 ? '+' : ''}${formatNumber(displayPnl, 2)}
                                </span>
                                <div className="text-[10px] text-slate-500">
                                  {t.outcome === 'OPEN' ? 'Unrealized' : 'Realized'}
                                  {displayR !== null ? ` · ${displayR >= 0 ? '+' : ''}${formatNumber(displayR, 2)}R` : ''}
                                </div>
                              </div>
                            )}
                          </td>
                          <td className="py-2.5 px-3 whitespace-nowrap">
                            <StatusBadge label={t.outcome} />
                          </td>
                          <td className="py-2.5 px-3 text-right whitespace-nowrap space-x-1.5">
                            {t.outcome === 'OPEN' && (
                              <button
                                type="button"
                                onClick={() => {
                                  setClosingId(t.id);
                                  setClosePrice(String(snap?.markPrice ?? t.entryPrice));
                                  setCloseFunding(String(Number((snap?.accruedFundingUsdt ?? 0).toFixed(2))));
                                }}
                                className="px-2.5 py-1 text-[11px] bg-teal-600/20 hover:bg-teal-600/30 border border-teal-500/40 text-teal-300 rounded cursor-pointer"
                              >
                                Close
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => {
                                openJournalEditor(t);
                                setActiveTab('JOURNAL');
                              }}
                              className="px-2 py-1 text-[11px] bg-[#15223D] hover:bg-[#1E2E4A] text-slate-300 rounded cursor-pointer"
                            >
                              Journal
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      )}

      {/* Trade Journal Tab */}
      {activeTab === 'JOURNAL' && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
          <div className="lg:col-span-2 bg-[#0C1425] border border-[#1E2E4A] rounded overflow-hidden">
            <div className="px-4 py-3 border-b border-[#1A2844] flex items-center justify-between">
              <span className="text-sm font-semibold text-slate-100">Paper Trade Journal Entries ({trades.length})</span>
              <span className="text-[11px] text-slate-500">Select a trade to document entry thesis & post-trade review</span>
            </div>
            {trades.length === 0 ? (
              <div className="p-8 text-center text-xs text-slate-400">No paper trades recorded yet.</div>
            ) : (
              <div className="divide-y divide-[#15223D]">
                {trades.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => openJournalEditor(t)}
                    className={`w-full text-left p-3.5 hover:bg-[#111C33] cursor-pointer transition-colors ${
                      selectedJournalId === t.id ? 'bg-[#111C33] border-l-2 border-teal-400' : ''
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <div className="flex items-center gap-2">
                        <span className="font-semibold text-slate-100">
                          {t.exchangeSymbol} ({t.exchange.toUpperCase()} · {t.timeframe})
                        </span>
                        <StatusBadge label={t.direction} />
                        <StatusBadge label={t.outcome} />
                        <StatusBadge label={t.reviewStatus || 'UNREVIEWED'} tone="neutral" />
                      </div>
                      <span className="text-[11px] text-slate-500 tabular">
                        {formatTimestamp(t.entryTimestamp, settings.timezone)}
                      </span>
                    </div>
                    <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400 tabular">
                      <span>
                        Entry {formatPrice(t.entryPrice)} → {t.exitPrice !== null ? `Exit ${formatPrice(t.exitPrice)}` : 'Open'} · Strategy: {t.strategyTag}
                      </span>
                      {t.netPnlUsdt !== null && (
                        <span className={`font-semibold ${t.netPnlUsdt >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                          Net: {t.netPnlUsdt >= 0 ? '+' : ''}${formatNumber(t.netPnlUsdt, 2)}
                          {t.realizedRMultiple !== null ? ` (${formatNumber(t.realizedRMultiple, 2)}R)` : ''}
                        </span>
                      )}
                    </div>
                    {t.notes && <div className="mt-1 text-[11px] text-slate-300 truncate">Thesis: {t.notes}</div>}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 space-y-3 text-xs">
            <h2 className="text-sm font-semibold text-slate-100 border-b border-[#1A2844] pb-2">
              Trade Review Editor
            </h2>
            {!selectedJournalTrade ? (
              <div className="text-slate-400">Select a paper trade from the list to inspect or update its trade journal record.</div>
            ) : (
              <form onSubmit={handleSaveJournal} className="space-y-3">
                <div className="p-2.5 bg-[#080E1A] border border-[#1A2844] rounded space-y-1 tabular text-[11px]">
                  <div className="font-semibold text-slate-100">
                    {selectedJournalTrade.id} · {selectedJournalTrade.exchangeSymbol} ({selectedJournalTrade.direction})
                  </div>
                  <div className="text-slate-400">
                    Entry {formatPrice(selectedJournalTrade.entryPrice)} · SL {formatPrice(selectedJournalTrade.stopLoss)} · TP {formatPrice(selectedJournalTrade.targetPrice)}
                  </div>
                  <div className="text-slate-400">
                    Costs: Fees ${formatNumber(selectedJournalTrade.estimatedFeesUsdt, 2)} · Slip ${formatNumber(selectedJournalTrade.estimatedSlippageUsdt, 2)} · Fund ${formatNumber(selectedJournalTrade.estimatedFundingUsdt, 2)}
                  </div>
                  {selectedJournalTrade.reviewedAt && (
                    <div className="text-slate-500">
                      Last Reviewed: {formatTimestamp(selectedJournalTrade.reviewedAt, settings.timezone)}
                    </div>
                  )}
                </div>

                <div>
                  <label className="block text-slate-400 mb-1">Review Classification</label>
                  <select
                    value={editReviewStatus}
                    onChange={(e) => setEditReviewStatus(e.target.value as PaperTrade['reviewStatus'])}
                    className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100"
                  >
                    <option value="UNREVIEWED">Unreviewed</option>
                    <option value="FOLLOWED_PLAN">Followed Plan</option>
                    <option value="DEVIATED">Deviated from Rules</option>
                    <option value="ARCHIVED">Archived</option>
                  </select>
                </div>

                <div>
                  <label className="block text-slate-400 mb-1">Entry Thesis & Setup Context</label>
                  <textarea
                    rows={3}
                    value={editNotes}
                    onChange={(e) => setEditNotes(e.target.value)}
                    className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100"
                  />
                </div>

                <div>
                  <label className="block text-slate-400 mb-1">Exit Execution & Post-Trade Review</label>
                  <textarea
                    rows={3}
                    value={editReviewNotes}
                    onChange={(e) => setEditReviewNotes(e.target.value)}
                    className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100"
                  />
                </div>

                <div>
                  <label className="block text-slate-400 mb-1">Lessons Learned</label>
                  <textarea
                    rows={2}
                    value={editLessons}
                    onChange={(e) => setEditLessons(e.target.value)}
                    className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100"
                  />
                </div>

                <button
                  type="submit"
                  className="w-full py-2 bg-teal-600 hover:bg-teal-500 text-slate-950 font-semibold rounded cursor-pointer"
                >
                  Save Trade Journal
                </button>
                {journalSavedMsg && <div className="text-emerald-400 text-[11px]">{journalSavedMsg}</div>}
              </form>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
