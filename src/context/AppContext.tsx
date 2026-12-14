import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { NAV_ITEMS, type NavSectionId } from '../components/Sidebar.tsx';
import type {
  BacktestResult,
  CanonicalInstrumentMap,
  DiscoveredAsset,
  ExchangeId,
  FullAnalysisReport,
  HistoricalDatasetSummary,
  NormalizedContract,
  PaperTrade,
  PaperTradeUnrealizedSnapshot,
  PrimaryTimeframe,
  ResearchJournalEntry,
  ScannerCandidateAudit,
  ScannerRunResult,
  UserSettings,
  WatchlistItem,
} from '../types/market.ts';
import { api, type SystemStatusResponse } from '../utils/api.ts';
import {
  loadJournal,
  loadPaperTrades,
  loadScannerHistory,
  loadSettings,
  loadWatchlist,
  saveJournal,
  savePaperTrades,
  saveScannerHistory,
  saveSettings,
  saveWatchlist,
} from '../utils/storage.ts';

const VALID_SECTIONS = new Set<string>(NAV_ITEMS.map((i) => i.id));

function readSectionFromHash(): NavSectionId {
  const raw = window.location.hash.replace(/^#\/?/, '').split('?')[0].trim();
  return VALID_SECTIONS.has(raw) ? (raw as NavSectionId) : 'overview';
}

interface AppContextValue {
  activeSection: NavSectionId;
  navigate: (section: NavSectionId) => void;
  settings: UserSettings;
  updateSettings: (next: UserSettings) => void;
  watchlist: WatchlistItem[];
  addWatchlistItem: (item: Omit<WatchlistItem, 'id' | 'addedAt' | 'storageType'>) => void;
  removeWatchlistItem: (id: string) => void;
  toggleWatchlistFavourite: (id: string) => void;
  updateWatchlistTimeframe: (id: string, timeframe: PrimaryTimeframe) => void;
  updateWatchlistExchange: (id: string, exchange: ExchangeId) => void;
  journal: ResearchJournalEntry[];
  saveReportToJournal: (report: FullAnalysisReport) => void;
  saveScannerCandidateToJournal: (candidate: ScannerCandidateAudit, timeframe: PrimaryTimeframe) => void;
  updateJournalEntry: (
    id: string,
    patch: Partial<Pick<ResearchJournalEntry, 'notes' | 'reviewStatus' | 'reviewNotes'>>
  ) => void;
  paperTrades: PaperTrade[];
  paperUnrealized: Record<string, PaperTradeUnrealizedSnapshot>;
  paperMtmLoading: boolean;
  paperMtmRefreshedAt: string | null;
  refreshPaperMarkToMarket: () => Promise<void>;
  openPaperTrade: (trade: {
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
  closePaperTrade: (
    id: string,
    exitPrice: number,
    exitReason: NonNullable<PaperTrade['exitReason']>,
    fundingUsdt: number,
    reviewNotes?: string
  ) => Promise<void>;
  updatePaperTradeJournal: (
    id: string,
    patch: {
      notes?: string;
      reviewStatus?: PaperTrade['reviewStatus'];
      reviewNotes?: string;
      lessonsLearned?: string;
    }
  ) => Promise<void>;
  createPaperTradeFromReport: (report: FullAnalysisReport) => void;
  historicalDatasets: HistoricalDatasetSummary[];
  refreshHistoricalDatasets: () => Promise<void>;
  systemStatus: SystemStatusResponse | null;
  systemLoading: boolean;
  systemError: string | null;
  refreshSystemStatus: () => Promise<void>;
  discoveryAssets: DiscoveredAsset[] | null;
  discoveryFetchedAt: string | null;
  discoveryError: string | null;
  discoveryLoading: boolean;
  fetchDiscovery: (forceRefresh?: boolean) => Promise<void>;
  contracts: NormalizedContract[] | null;
  contractsErrors: Partial<Record<ExchangeId, string>>;
  contractsFetchedAt: string | null;
  contractsLoading: boolean;
  fetchContracts: (forceRefresh?: boolean) => Promise<void>;
  mappings: CanonicalInstrumentMap[] | null;
  mappingErrors: Partial<Record<ExchangeId, string>>;
  mappingFetchedAt: string | null;
  mappingLoading: boolean;
  fetchMappings: (minExchanges?: number, forceRefresh?: boolean) => Promise<void>;
  recentAnalyses: FullAnalysisReport[];
  recordAnalysisReport: (report: FullAnalysisReport) => void;
  lastScannerRun: ScannerRunResult | null;
  scannerHistory: ScannerRunResult[];
  recordScannerRun: (result: ScannerRunResult) => void;
  lastBacktest: BacktestResult | null;
  backtestHistory: BacktestResult[];
  setLastBacktest: (result: BacktestResult | null) => void;
  recordBacktestResult: (result: BacktestResult) => void;
  selectedExchange: ExchangeId;
  selectedSymbol: string;
  selectedCompareAsset: string;
  openInAnalysis: (exchange: ExchangeId, symbol: string) => void;
  openInMarketData: (exchange: ExchangeId, symbol: string) => void;
  openInCompare: (canonicalAssetId: string) => void;
}

const AppContext = createContext<AppContextValue | null>(null);

export const AppProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [activeSection, setActiveSection] = useState<NavSectionId>(() => readSectionFromHash());

  // Browser-local persisted user state
  const [settings, setSettings] = useState<UserSettings>(() => loadSettings());
  const [watchlist, setWatchlist] = useState<WatchlistItem[]>(() => loadWatchlist());
  const [journal, setJournal] = useState<ResearchJournalEntry[]>(() => loadJournal());
  const [paperTrades, setPaperTrades] = useState<PaperTrade[]>(() => loadPaperTrades());

  // Server-backed session caches
  const [systemStatus, setSystemStatus] = useState<SystemStatusResponse | null>(null);
  const [systemLoading, setSystemLoading] = useState(false);
  const [systemError, setSystemError] = useState<string | null>(null);

  const [discoveryAssets, setDiscoveryAssets] = useState<DiscoveredAsset[] | null>(null);
  const [discoveryFetchedAt, setDiscoveryFetchedAt] = useState<string | null>(null);
  const [discoveryError, setDiscoveryError] = useState<string | null>(null);
  const [discoveryLoading, setDiscoveryLoading] = useState(false);

  const [contracts, setContracts] = useState<NormalizedContract[] | null>(null);
  const [contractsErrors, setContractsErrors] = useState<Partial<Record<ExchangeId, string>>>({});
  const [contractsFetchedAt, setContractsFetchedAt] = useState<string | null>(null);
  const [contractsLoading, setContractsLoading] = useState(false);

  const [mappings, setMappings] = useState<CanonicalInstrumentMap[] | null>(null);
  const [mappingErrors, setMappingErrors] = useState<Partial<Record<ExchangeId, string>>>({});
  const [mappingFetchedAt, setMappingFetchedAt] = useState<string | null>(null);
  const [mappingLoading, setMappingLoading] = useState(false);

  const [recentAnalyses, setRecentAnalyses] = useState<FullAnalysisReport[]>([]);
  const [scannerHistory, setScannerHistory] = useState<ScannerRunResult[]>(() => loadScannerHistory());
  const [lastScannerRun, setLastScannerRun] = useState<ScannerRunResult | null>(() => loadScannerHistory()[0] ?? null);
  const [lastBacktest, setLastBacktest] = useState<BacktestResult | null>(null);
  const [backtestHistory, setBacktestHistory] = useState<BacktestResult[]>([]);
  const [historicalDatasets, setHistoricalDatasets] = useState<HistoricalDatasetSummary[]>([]);
  const [paperUnrealized, setPaperUnrealized] = useState<Record<string, PaperTradeUnrealizedSnapshot>>({});
  const [paperMtmLoading, setPaperMtmLoading] = useState(false);
  const [paperMtmRefreshedAt, setPaperMtmRefreshedAt] = useState<string | null>(null);

  const [selectedExchange, setSelectedExchange] = useState<ExchangeId>('bybit');
  const [selectedSymbol, setSelectedSymbol] = useState<string>('BTCUSDT');
  const [selectedCompareAsset, setSelectedCompareAsset] = useState<string>('BTC');

  // Sync URL hash routing so browser back/forward and deep links work cleanly
  const navigate = useCallback((section: NavSectionId) => {
    setActiveSection(section);
    const targetHash = `#/${section}`;
    if (window.location.hash !== targetHash) {
      window.history.pushState(null, '', targetHash);
    }
  }, []);

  useEffect(() => {
    const onHashChange = () => setActiveSection(readSectionFromHash());
    window.addEventListener('hashchange', onHashChange);
    window.addEventListener('popstate', onHashChange);
    return () => {
      window.removeEventListener('hashchange', onHashChange);
      window.removeEventListener('popstate', onHashChange);
    };
  }, []);

  const refreshSystemStatus = useCallback(async () => {
    setSystemLoading(true);
    setSystemError(null);
    try {
      const status = await api.getSystemStatus(settings.apiBaseUrl);
      setSystemStatus(status);
    } catch (err: unknown) {
      setSystemError(err instanceof Error ? err.message : 'Unable to reach backend API');
    } finally {
      setSystemLoading(false);
    }
  }, [settings.apiBaseUrl]);

  const fetchDiscovery = useCallback(
    async (forceRefresh = false) => {
      setDiscoveryLoading(true);
      setDiscoveryError(null);
      try {
        const res = await api.getDiscovery(settings.apiBaseUrl, 2, forceRefresh);
        setDiscoveryAssets(res.assets);
        setDiscoveryFetchedAt(res.fetchedAt);
        if (res.error) setDiscoveryError(res.error);
      } catch (err: unknown) {
        setDiscoveryError(err instanceof Error ? err.message : 'Discovery fetch failed');
      } finally {
        setDiscoveryLoading(false);
      }
    },
    [settings.apiBaseUrl]
  );

  const fetchContracts = useCallback(
    async (forceRefresh = false) => {
      setContractsLoading(true);
      try {
        const res = await api.getContracts(settings.apiBaseUrl, forceRefresh);
        setContracts(res.allContracts);
        setContractsErrors(res.errors);
        setContractsFetchedAt(res.fetchedAt);
      } catch (err: unknown) {
        setContractsErrors({ binance: err instanceof Error ? err.message : 'Contract sync failed' });
      } finally {
        setContractsLoading(false);
      }
    },
    [settings.apiBaseUrl]
  );

  const fetchMappings = useCallback(
    async (minExchanges = 1, forceRefresh = false) => {
      setMappingLoading(true);
      try {
        const res = await api.getMapping(settings.apiBaseUrl, minExchanges, forceRefresh);
        setMappings(res.mappings);
        setMappingErrors(res.errors);
        setMappingFetchedAt(res.fetchedAt);
      } catch (err: unknown) {
        setMappingErrors({ binance: err instanceof Error ? err.message : 'Mapping failed' });
      } finally {
        setMappingLoading(false);
      }
    },
    [settings.apiBaseUrl]
  );

  const refreshHistoricalDatasets = useCallback(async () => {
    try {
      const res = await api.listHistoricalDatasets(settings.apiBaseUrl);
      setHistoricalDatasets(res.datasets);
    } catch {
      // keep existing state
    }
  }, [settings.apiBaseUrl]);

  const refreshPaperMarkToMarket = useCallback(async () => {
    setPaperMtmLoading(true);
    try {
      const res = await api.markToMarketPaperTrades(settings.apiBaseUrl);
      const map: Record<string, PaperTradeUnrealizedSnapshot> = {};
      for (const snap of res.snapshots) {
        map[snap.tradeId] = snap;
      }
      setPaperUnrealized(map);
      setPaperMtmRefreshedAt(res.refreshedAt);
    } catch {
      // preserve prior state
    } finally {
      setPaperMtmLoading(false);
    }
  }, [settings.apiBaseUrl]);

  // Initial session hydration
  useEffect(() => {
    refreshSystemStatus();
    refreshHistoricalDatasets();
    api
      .getPaperTrades(settings.apiBaseUrl)
      .then((res) => {
        if (Array.isArray(res.trades)) {
          setPaperTrades(res.trades);
          savePaperTrades(res.trades);
        }
      })
      .catch(() => {});
    api
      .getBacktestHistory(settings.apiBaseUrl)
      .then((res) => {
        if (Array.isArray(res.history)) {
          setBacktestHistory(res.history);
          if (res.history[0]) setLastBacktest(res.history[0]);
        }
      })
      .catch(() => {});
    api
      .getRecentAnalyses(settings.apiBaseUrl)
      .then((res) => setRecentAnalyses(res.analyses))
      .catch(() => {});
    api
      .getScannerHistory(settings.apiBaseUrl)
      .then((res) => {
        if (res.history && res.history.length > 0) {
          setScannerHistory((prev) => {
            const byId = new Map<string, ScannerRunResult>();
            for (const run of [...res.history, ...prev]) {
              if (!byId.has(run.runId)) byId.set(run.runId, run);
            }
            const merged = Array.from(byId.values())
              .sort((a, b) => Date.parse(b.completedAt) - Date.parse(a.completedAt))
              .slice(0, 15);
            saveScannerHistory(merged);
            if (merged[0]) setLastScannerRun(merged[0]);
            return merged;
          });
        } else if (res.latest) {
          setLastScannerRun(res.latest);
        }
      })
      .catch(() => {});
  }, [refreshSystemStatus, refreshHistoricalDatasets, settings.apiBaseUrl]);

  // Lazy load section datasets when first visited
  useEffect(() => {
    if (activeSection === 'discovery' && discoveryAssets === null && !discoveryLoading) {
      fetchDiscovery(false);
    }
    if (activeSection === 'futures-universe' && contracts === null && !contractsLoading) {
      fetchContracts(false);
    }
    if (activeSection === 'instrument-mapping' && mappings === null && !mappingLoading) {
      fetchMappings(1, false);
    }
    if (activeSection === 'system-status') {
      refreshSystemStatus();
    }
  }, [
    activeSection,
    discoveryAssets,
    discoveryLoading,
    fetchDiscovery,
    contracts,
    contractsLoading,
    fetchContracts,
    mappings,
    mappingLoading,
    fetchMappings,
    refreshSystemStatus,
  ]);

  const updateSettings = useCallback((next: UserSettings) => {
    setSettings(next);
    saveSettings(next);
  }, []);

  const addWatchlistItem = useCallback((item: Omit<WatchlistItem, 'id' | 'addedAt' | 'storageType'>) => {
    setWatchlist((prev) => {
      if (prev.some((w) => w.exchange === item.exchange && w.exchangeSymbol === item.exchangeSymbol)) return prev;
      const next: WatchlistItem[] = [
        {
          ...item,
          id: `WL-${Date.now().toString(36).toUpperCase()}`,
          addedAt: new Date().toISOString(),
          storageType: 'BROWSER_LOCAL',
        },
        ...prev,
      ];
      saveWatchlist(next);
      return next;
    });
  }, []);

  const removeWatchlistItem = useCallback((id: string) => {
    setWatchlist((prev) => {
      const next = prev.filter((w) => w.id !== id);
      saveWatchlist(next);
      return next;
    });
  }, []);

  const toggleWatchlistFavourite = useCallback((id: string) => {
    setWatchlist((prev) => {
      const next = prev.map((w) => (w.id === id ? { ...w, favourite: !w.favourite } : w));
      saveWatchlist(next);
      return next;
    });
  }, []);

  const updateWatchlistTimeframe = useCallback((id: string, timeframe: PrimaryTimeframe) => {
    setWatchlist((prev) => {
      const next = prev.map((w) => (w.id === id ? { ...w, timeframe } : w));
      saveWatchlist(next);
      return next;
    });
  }, []);

  const updateWatchlistExchange = useCallback((id: string, exchange: ExchangeId) => {
    setWatchlist((prev) => {
      const next = prev.map((w) => {
        if (w.id !== id) return w;
        const nextSymbol =
          exchange === 'okx' ? `${w.canonicalAssetId}-USDT-SWAP` : `${w.canonicalAssetId}USDT`;
        return { ...w, exchange, exchangeSymbol: nextSymbol };
      });
      saveWatchlist(next);
      return next;
    });
  }, []);

  const saveReportToJournal = useCallback((report: FullAnalysisReport) => {
    const entry: ResearchJournalEntry = {
      id: `JRN-${Date.now().toString(36).toUpperCase()}`,
      canonicalAssetId: report.canonicalAssetId ?? report.exchangeSymbol,
      exchange: report.exchange,
      exchangeSymbol: report.exchangeSymbol,
      timeframe: report.timeframe,
      analysisTimestamp: report.analyzedAt,
      marketPriceAtAnalysis: report.marketData.ticker?.lastPrice ?? report.technical?.latestClose ?? null,
      candidateSide: report.setup.direction,
      entryReference: report.setup.referenceEntry,
      stopReference: report.setup.stopLossReference,
      targetReference: report.setup.targetReference,
      riskRewardRatio: report.setup.riskRewardRatio,
      mtfResult: report.mtf.status,
      liquidityResult: report.liquidity.status,
      fundingResult: report.funding.status,
      verifierResult: report.verification.overallStatus,
      verificationId: report.verification.verificationId,
      blockingReasons: report.verification.rejectionReasons,
      notes: '',
      reviewStatus: 'UNREVIEWED',
      reviewNotes: '',
      reviewedAt: null,
      storageType: 'BROWSER_LOCAL',
    };
    setJournal((prev) => {
      const next = [entry, ...prev];
      saveJournal(next);
      return next;
    });
  }, []);

  const saveScannerCandidateToJournal = useCallback(
    (candidate: ScannerCandidateAudit, timeframe: PrimaryTimeframe) => {
      const ex: ExchangeId = candidate.evaluatedExchange ?? 'bybit';
      const sym =
        candidate.exchangeSymbol ??
        (ex === 'okx' ? `${candidate.canonicalAssetId}-USDT-SWAP` : `${candidate.canonicalAssetId}USDT`);
      const entry: ResearchJournalEntry = {
        id: `JRN-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 4).toUpperCase()}`,
        canonicalAssetId: candidate.canonicalAssetId,
        exchange: ex,
        exchangeSymbol: sym,
        timeframe,
        analysisTimestamp: candidate.evaluatedAt,
        marketPriceAtAnalysis: candidate.marketPrice ?? candidate.referenceEntry ?? null,
        candidateSide: candidate.candidateDirection,
        entryReference: candidate.referenceEntry,
        stopReference: candidate.stopLossReference,
        targetReference: candidate.targetReference,
        riskRewardRatio: candidate.riskRewardRatio,
        mtfResult: candidate.mtfStatus,
        liquidityResult: candidate.liquidityStatus,
        fundingResult: candidate.fundingStatus,
        verifierResult: candidate.verificationStatus,
        verificationId: candidate.verificationId ?? 'SCANNER-PREFILTER',
        blockingReasons: candidate.blockingReasons,
        notes: `Captured from Scanner (${candidate.overallStatus})`,
        reviewStatus: 'UNREVIEWED',
        reviewNotes: '',
        reviewedAt: null,
        storageType: 'BROWSER_LOCAL',
      };
      setJournal((prev) => {
        const next = [entry, ...prev];
        saveJournal(next);
        return next;
      });
    },
    []
  );

  const updateJournalEntry = useCallback(
    (id: string, patch: Partial<Pick<ResearchJournalEntry, 'notes' | 'reviewStatus' | 'reviewNotes'>>) => {
      setJournal((prev) => {
        const next = prev.map((e) =>
          e.id === id
            ? {
                ...e,
                ...patch,
                reviewedAt:
                  patch.reviewStatus && patch.reviewStatus !== 'UNREVIEWED'
                    ? new Date().toISOString()
                    : e.reviewedAt,
              }
            : e
        );
        saveJournal(next);
        return next;
      });
    },
    []
  );

  const openPaperTrade = useCallback(
    async (trade: {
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
    }) => {
      try {
        const res = await api.createPaperTrade(settings.apiBaseUrl, trade);
        setPaperTrades((prev) => {
          const next = [res.trade, ...prev.filter((t) => t.id !== res.trade.id)];
          savePaperTrades(next);
          return next;
        });
        refreshSystemStatus();
      } catch {
        // Offline browser-local fallback (explicitly marked BROWSER_LOCAL)
        const baseQuantity = trade.positionSizeUsdt / trade.entryPrice;
        const riskDist = Math.abs(trade.entryPrice - trade.stopLoss);
        const rewardDist = Math.abs(trade.targetPrice - trade.entryPrice);
        const feeBps = trade.feeBpsPerSide ?? 5;
        const slipBps = trade.slippageBps ?? 5;
        const fundBps = trade.fundingBpsPer8h ?? 1;
        const record: PaperTrade = {
          id: `PT-${Date.now().toString(36).toUpperCase()}`,
          canonicalAssetId: trade.canonicalAssetId,
          exchange: trade.exchange,
          exchangeSymbol: trade.exchangeSymbol,
          timeframe: trade.timeframe,
          strategyTag: trade.strategyTag,
          direction: trade.direction,
          entryPrice: trade.entryPrice,
          stopLoss: trade.stopLoss,
          targetPrice: trade.targetPrice,
          positionSizeUsdt: trade.positionSizeUsdt,
          baseQuantity,
          accountCapitalRefUsdt: trade.accountCapitalRefUsdt ?? null,
          riskPctUsed: trade.riskPctUsed ?? null,
          riskAmountUsdt: riskDist * baseQuantity,
          riskRewardRatio: riskDist > 0 ? rewardDist / riskDist : 0,
          feeBpsPerSide: feeBps,
          slippageBps: slipBps,
          fundingBpsPer8h: fundBps,
          entryTimestamp: new Date().toISOString(),
          exitPrice: null,
          exitTimestamp: null,
          exitReason: null,
          grossPnlUsdt: null,
          estimatedFeesUsdt: (trade.positionSizeUsdt * 2 * feeBps) / 10000,
          estimatedFundingUsdt: 0,
          estimatedSlippageUsdt: (trade.positionSizeUsdt * slipBps) / 10000,
          netPnlUsdt: null,
          realizedRMultiple: null,
          outcome: 'OPEN',
          notes: trade.notes ?? '',
          reviewStatus: 'UNREVIEWED',
          reviewNotes: '',
          lessonsLearned: '',
          reviewedAt: null,
          storageType: 'BROWSER_LOCAL',
          execution_enabled: false,
        };
        setPaperTrades((prev) => {
          const next = [record, ...prev];
          savePaperTrades(next);
          return next;
        });
      }
    },
    [refreshSystemStatus, settings.apiBaseUrl]
  );

  const closePaperTrade = useCallback(
    async (
      id: string,
      exitPrice: number,
      exitReason: NonNullable<PaperTrade['exitReason']>,
      fundingUsdt: number,
      reviewNotes?: string
    ) => {
      try {
        const res = await api.closePaperTrade(settings.apiBaseUrl, id, {
          exitPrice,
          exitReason,
          fundingUsdt,
          reviewNotes,
        });
        setPaperTrades((prev) => {
          const next = prev.map((t) => (t.id === id ? res.trade : t));
          savePaperTrades(next);
          return next;
        });
        setPaperUnrealized((prev) => {
          const copy = { ...prev };
          delete copy[id];
          return copy;
        });
        refreshSystemStatus();
      } catch {
        setPaperTrades((prev) => {
          const next = prev.map((t) => {
            if (t.id !== id) return t;
            const baseQty = t.baseQuantity > 0 ? t.baseQuantity : t.positionSizeUsdt / t.entryPrice;
            const gross =
              t.direction === 'LONG' ? (exitPrice - t.entryPrice) * baseQty : (t.entryPrice - exitPrice) * baseQty;
            const exitNotional = baseQty * exitPrice;
            const fees = ((t.positionSizeUsdt + exitNotional) * (t.feeBpsPerSide ?? 5)) / 10000;
            const net = gross - fees - t.estimatedSlippageUsdt - fundingUsdt;
            const rMult = t.riskAmountUsdt > 0 ? net / t.riskAmountUsdt : null;
            const outcome: PaperTrade['outcome'] = net > 0.01 ? 'WIN' : net < -0.01 ? 'LOSS' : 'BREAKEVEN';
            return {
              ...t,
              exitPrice,
              exitTimestamp: new Date().toISOString(),
              exitReason,
              estimatedFeesUsdt: fees,
              estimatedFundingUsdt: fundingUsdt,
              grossPnlUsdt: gross,
              netPnlUsdt: net,
              realizedRMultiple: rMult,
              outcome,
              reviewNotes: reviewNotes ?? t.reviewNotes,
            };
          });
          savePaperTrades(next);
          return next;
        });
      }
    },
    [refreshSystemStatus, settings.apiBaseUrl]
  );

  const updatePaperTradeJournal = useCallback(
    async (
      id: string,
      patch: {
        notes?: string;
        reviewStatus?: PaperTrade['reviewStatus'];
        reviewNotes?: string;
        lessonsLearned?: string;
      }
    ) => {
      try {
        const res = await api.updatePaperTradeJournal(settings.apiBaseUrl, id, patch);
        setPaperTrades((prev) => {
          const next = prev.map((t) => (t.id === id ? res.trade : t));
          savePaperTrades(next);
          return next;
        });
      } catch {
        setPaperTrades((prev) => {
          const next = prev.map((t) =>
            t.id === id
              ? {
                  ...t,
                  notes: patch.notes ?? t.notes,
                  reviewStatus: patch.reviewStatus ?? t.reviewStatus,
                  reviewNotes: patch.reviewNotes ?? t.reviewNotes,
                  lessonsLearned: patch.lessonsLearned ?? t.lessonsLearned,
                  reviewedAt:
                    patch.reviewStatus && patch.reviewStatus !== 'UNREVIEWED'
                      ? new Date().toISOString()
                      : t.reviewedAt,
                }
              : t
          );
          savePaperTrades(next);
          return next;
        });
      }
    },
    [settings.apiBaseUrl]
  );

  const createPaperTradeFromReport = useCallback(
    (report: FullAnalysisReport) => {
      if (
        !report.setup.validGeometry ||
        report.setup.direction === 'NONE' ||
        report.setup.referenceEntry === null ||
        report.setup.stopLossReference === null ||
        report.setup.targetReference === null
      ) {
        return;
      }
      const entry = report.setup.referenceEntry;
      const sl = report.setup.stopLossReference;
      const tp = report.setup.targetReference;
      const notional = settings.testNotionalUsdt;
      const slipBps = report.liquidity.estimatedSlippageBps ?? 5;
      const fundBps = report.funding.adverseFundingCostBps ?? 1;
      void openPaperTrade({
        canonicalAssetId: report.canonicalAssetId ?? report.exchangeSymbol,
        exchange: report.exchange,
        exchangeSymbol: report.exchangeSymbol,
        timeframe: report.timeframe,
        strategyTag: `Lab-${report.verification.overallStatus}`,
        direction: report.setup.direction,
        entryPrice: entry,
        stopLoss: sl,
        targetPrice: tp,
        positionSizeUsdt: notional,
        feeBpsPerSide: 5,
        slippageBps: slipBps,
        fundingBpsPer8h: fundBps,
        notes: `Created from Analysis Lab (${report.verification.verificationId})`,
      });
    },
    [openPaperTrade, settings.testNotionalUsdt]
  );

  const openInAnalysis = useCallback(
    (exchange: ExchangeId, symbol: string) => {
      setSelectedExchange(exchange);
      setSelectedSymbol(symbol);
      navigate('analysis-lab');
    },
    [navigate]
  );

  const openInMarketData = useCallback(
    (exchange: ExchangeId, symbol: string) => {
      setSelectedExchange(exchange);
      setSelectedSymbol(symbol);
      navigate('market-data');
    },
    [navigate]
  );

  const openInCompare = useCallback(
    (canonicalAssetId: string) => {
      setSelectedCompareAsset(canonicalAssetId);
      navigate('multi-exchange');
    },
    [navigate]
  );

  const recordAnalysisReport = useCallback(
    (report: FullAnalysisReport) => {
      setRecentAnalyses((prev) => [report, ...prev.slice(0, 39)]);
      refreshSystemStatus();
    },
    [refreshSystemStatus]
  );

  const recordScannerRun = useCallback(
    (result: ScannerRunResult) => {
      setLastScannerRun(result);
      setScannerHistory((prev) => {
        const next = [result, ...prev.filter((r) => r.runId !== result.runId)].slice(0, 15);
        saveScannerHistory(next);
        return next;
      });
      refreshSystemStatus();
    },
    [refreshSystemStatus]
  );

  const recordBacktestResult = useCallback(
    (result: BacktestResult) => {
      setLastBacktest(result);
      if (result.status === 'COMPLETED') {
        setBacktestHistory((prev) => [result, ...prev.filter((r) => r.runId !== result.runId)].slice(0, 50));
      }
      refreshHistoricalDatasets();
      refreshSystemStatus();
    },
    [refreshHistoricalDatasets, refreshSystemStatus]
  );

  return (
    <AppContext.Provider
      value={{
        activeSection,
        navigate,
        settings,
        updateSettings,
        watchlist,
        addWatchlistItem,
        removeWatchlistItem,
        toggleWatchlistFavourite,
        updateWatchlistTimeframe,
        updateWatchlistExchange,
        journal,
        saveReportToJournal,
        saveScannerCandidateToJournal,
        updateJournalEntry,
        paperTrades,
        paperUnrealized,
        paperMtmLoading,
        paperMtmRefreshedAt,
        refreshPaperMarkToMarket,
        openPaperTrade,
        closePaperTrade,
        updatePaperTradeJournal,
        createPaperTradeFromReport,
        historicalDatasets,
        refreshHistoricalDatasets,
        systemStatus,
        systemLoading,
        systemError,
        refreshSystemStatus,
        discoveryAssets,
        discoveryFetchedAt,
        discoveryError,
        discoveryLoading,
        fetchDiscovery,
        contracts,
        contractsErrors,
        contractsFetchedAt,
        contractsLoading,
        fetchContracts,
        mappings,
        mappingErrors,
        mappingFetchedAt,
        mappingLoading,
        fetchMappings,
        recentAnalyses,
        recordAnalysisReport,
        lastScannerRun,
        scannerHistory,
        recordScannerRun,
        lastBacktest,
        backtestHistory,
        setLastBacktest,
        recordBacktestResult,
        selectedExchange,
        selectedSymbol,
        selectedCompareAsset,
        openInAnalysis,
        openInMarketData,
        openInCompare,
      }}
    >
      {children}
    </AppContext.Provider>
  );
};

export function useAppState(): AppContextValue {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error('useAppState must be used inside AppProvider');
  return ctx;
}
