import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { NAV_ITEMS, type NavSectionId } from '../components/Sidebar.tsx';
import {
  deleteCloudWatchlistItem,
  loadCloudAutoSignalConfig,
  saveCloudAutoSignalConfig,
  saveCloudJournalEntry,
  saveCloudPaperTrade,
  saveCloudPublishedSignal,
  saveCloudSettings,
  saveCloudSignalNotification,
  saveCloudWatchlistItem,
  subscribeCloudJournal,
  subscribeCloudPaperTrades,
  subscribeCloudPublishedSignals,
  subscribeCloudSettings,
  subscribeCloudSignalNotifications,
  subscribeCloudWatchlist,
} from '../services/cloudSync.ts';
import { RealtimeWsClient, resolveRealtimeWsUrl } from '../services/realtimeClient.ts';
import type {
  BacktestResult,
  CanonicalInstrumentMap,
  DiscoveredAsset,
  ExchangeId,
  FullAnalysisReport,
  HistoricalDatasetSummary,
  MarketStreamStatus,
  NormalizedContract,
  PaperTrade,
  PaperTradeUnrealizedSnapshot,
  PrimaryTimeframe,
  PublishedResearchSignal,
  ResearchJournalEntry,
  ScannerCandidateAudit,
  ScannerRunResult,
  SignalNotificationRecord,
  StoredAutoSignalConfig,
  StreamTickerTick,
  TelegramSignalScorecardReport,
  UserSettings,
  WatchlistItem,
  WorkerCycleSummary,
} from '../types/market.ts';
import type { WsConnectionState } from '../types/realtime.ts';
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
import { useFirebaseAuth } from './FirebaseAuthContext.tsx';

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
  cloudSignals: PublishedResearchSignal[];
  cloudNotifications: SignalNotificationRecord[];
  lastSyncSummary: string | null;
  syncCloudNow: () => Promise<void>;
  wsConnectionState: WsConnectionState;
  liveTicks: Record<string, StreamTickerTick>;
  liveStreamStatus: MarketStreamStatus | null;
  liveSignalsSnapshot: PublishedResearchSignal[] | null;
  liveScorecard: TelegramSignalScorecardReport | null;
  latestWorkerCycle: WorkerCycleSummary | null;
  latestPushNotification: SignalNotificationRecord | null;
  signalPushVersion: number;
  notificationPushVersion: number;
  lastWsPushAt: string | null;
  subscribeMarketFeed: (canonicalAssetId: string, exchange?: ExchangeId) => void;
}

const AppContext = createContext<AppContextValue | null>(null);

function hashSignalForSync(sig: PublishedResearchSignal): string {
  return `${sig.state}:${sig.stateHistory?.length ?? 0}:${sig.updatedAt}`;
}

function hashNotificationForSync(n: SignalNotificationRecord): string {
  return `${n.deliveryStatus}:${n.attempts}:${n.lastAttemptAt ?? ''}`;
}

function hashPaperTradeForSync(t: PaperTrade): string {
  return `${t.outcome}:${t.exitTimestamp ?? ''}:${t.reviewStatus}:${t.reviewedAt ?? ''}:${t.notes?.length ?? 0}:${t.reviewNotes?.length ?? 0}:${t.lessonsLearned?.length ?? 0}`;
}

export const AppProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { user, authReady, setCloudStatus, setLastCloudSyncAt } = useFirebaseAuth();
  const [activeSection, setActiveSection] = useState<NavSectionId>(() => readSectionFromHash());

  // Browser-local & Cloud-synced user state
  const [settings, setSettings] = useState<UserSettings>(() => loadSettings());
  const [watchlist, setWatchlist] = useState<WatchlistItem[]>(() => loadWatchlist());
  const [journal, setJournal] = useState<ResearchJournalEntry[]>(() => loadJournal());
  const [paperTrades, setPaperTrades] = useState<PaperTrade[]>(() => loadPaperTrades());
  const [cloudSignals, setCloudSignals] = useState<PublishedResearchSignal[]>([]);
  const [cloudNotifications, setCloudNotifications] = useState<SignalNotificationRecord[]>([]);
  const [lastSyncSummary, setLastSyncSummary] = useState<string | null>(null);

  const watchlistRef = useRef<WatchlistItem[]>(watchlist);
  const journalRef = useRef<ResearchJournalEntry[]>(journal);
  watchlistRef.current = watchlist;
  journalRef.current = journal;

  const cloudSettingsReceivedRef = useRef(false);
  const cloudWatchlistRef = useRef<WatchlistItem[] | null>(null);
  const cloudJournalRef = useRef<ResearchJournalEntry[] | null>(null);
  const cloudTradesRef = useRef<PaperTrade[] | null>(null);
  const cloudSignalsRef = useRef<PublishedResearchSignal[] | null>(null);
  const cloudNotificationsRef = useRef<SignalNotificationRecord[] | null>(null);
  const migratedUidRef = useRef<string | null>(null);
  const syncInFlightRef = useRef(false);
  const pushedHashesRef = useRef<{
    signals: Map<string, string>;
    notifications: Map<string, string>;
    trades: Map<string, string>;
    autoConfigHash: string | null;
  }>({
    signals: new Map(),
    notifications: new Map(),
    trades: new Map(),
    autoConfigHash: null,
  });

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

  // Real-time WebSocket push state
  const [wsConnectionState, setWsConnectionState] = useState<WsConnectionState>('connecting');
  const [liveTicks, setLiveTicks] = useState<Record<string, StreamTickerTick>>({});
  const [liveStreamStatus, setLiveStreamStatus] = useState<MarketStreamStatus | null>(null);
  const [liveSignalsSnapshot, setLiveSignalsSnapshot] = useState<PublishedResearchSignal[] | null>(null);
  const [liveScorecard, setLiveScorecard] = useState<TelegramSignalScorecardReport | null>(null);
  const [latestWorkerCycle, setLatestWorkerCycle] = useState<WorkerCycleSummary | null>(null);
  const [latestPushNotification, setLatestPushNotification] = useState<SignalNotificationRecord | null>(null);
  const [signalPushVersion, setSignalPushVersion] = useState(0);
  const [notificationPushVersion, setNotificationPushVersion] = useState(0);
  const [lastWsPushAt, setLastWsPushAt] = useState<string | null>(null);
  const realtimeClientRef = useRef<RealtimeWsClient | null>(null);
  const debouncedCloudSyncTimerRef = useRef<number | null>(null);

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

  // Cloud <-> Local <-> Server Bidirectional Sync Coordinator
  const runCloudReconciliation = useCallback(
    async (uid: string, apiBaseUrl: string) => {
      if (syncInFlightRef.current) return;
      syncInFlightRef.current = true;
      setCloudStatus('syncing');

      try {
        // 1. One-time initial migration of pre-login local workspace items without overwriting existing cloud records
        if (migratedUidRef.current !== uid) {
          migratedUidRef.current = uid;
          if (!cloudSettingsReceivedRef.current) {
            await saveCloudSettings(uid, loadSettings());
          }
          const existingCloudWl = cloudWatchlistRef.current ?? [];
          const existingWlKeys = new Set(
            existingCloudWl.map((w) => `${w.exchange}:${w.exchangeSymbol}`)
          );
          for (const localWl of loadWatchlist()) {
            const key = `${localWl.exchange}:${localWl.exchangeSymbol}`;
            if (!existingCloudWl.some((c) => c.id === localWl.id) && !existingWlKeys.has(key)) {
              await saveCloudWatchlistItem(uid, localWl);
            }
          }

          const existingCloudJournalIds = new Set((cloudJournalRef.current ?? []).map((j) => j.id));
          for (const localJ of loadJournal()) {
            if (!existingCloudJournalIds.has(localJ.id)) {
              await saveCloudJournalEntry(uid, localJ);
            }
          }

          const existingCloudTradeIds = new Set((cloudTradesRef.current ?? []).map((t) => t.id));
          for (const localT of loadPaperTrades()) {
            if (!existingCloudTradeIds.has(localT.id)) {
              await saveCloudPaperTrade(uid, localT);
            }
          }
        }

        // 2. Fetch live server snapshot & compare against Firestore collections
        let serverSnap = await api.getCloudSnapshot(apiBaseUrl);
        let cloudConfig: StoredAutoSignalConfig | null = null;
        if (pushedHashesRef.current.autoConfigHash === null) {
          cloudConfig = await loadCloudAutoSignalConfig(uid);
        }

        const cSignals = cloudSignalsRef.current ?? [];
        const cNotifs = cloudNotificationsRef.current ?? [];
        const cTrades = cloudTradesRef.current ?? [];

        const serverSigMap = new Map(serverSnap.signals.map((s) => [s.signalId, s]));
        const signalsToRestore = cSignals.filter((cs) => {
          const srv = serverSigMap.get(cs.signalId);
          if (!srv) return true;
          const cLen = cs.stateHistory?.length ?? 0;
          const sLen = srv.stateHistory?.length ?? 0;
          return (
            cLen > sLen ||
            (cLen === sLen && Date.parse(cs.updatedAt) > Date.parse(srv.updatedAt))
          );
        });

        const serverNotifMap = new Map(serverSnap.notifications.map((n) => [n.notificationId, n]));
        const notifsToRestore = cNotifs.filter((cn) => {
          const srv = serverNotifMap.get(cn.notificationId);
          if (!srv) return true;
          return (
            (cn.deliveryStatus === 'DELIVERED' && srv.deliveryStatus !== 'DELIVERED') ||
            (cn.attempts ?? 0) > (srv.attempts ?? 0)
          );
        });

        const serverTradeMap = new Map(serverSnap.paperTrades.map((t) => [t.id, t]));
        const tradesToRestore = cTrades.filter((ct) => {
          const srv = serverTradeMap.get(ct.id);
          if (!srv) return true;
          return (
            (srv.outcome === 'OPEN' && ct.outcome !== 'OPEN') ||
            (Boolean(ct.reviewedAt) &&
              (!srv.reviewedAt || Date.parse(ct.reviewedAt!) > Date.parse(srv.reviewedAt)))
          );
        });

        const shouldRestoreConfig =
          cloudConfig !== null &&
          ((!serverSnap.hasCustomAutoSignalConfig &&
            cloudConfig.configHash !== serverSnap.autoSignalConfig.configHash) ||
            (cloudConfig.configVersion > serverSnap.autoSignalConfig.configVersion &&
              cloudConfig.configHash !== serverSnap.autoSignalConfig.configHash));

        let restoredSummaryParts: string[] = [];
        if (
          signalsToRestore.length > 0 ||
          notifsToRestore.length > 0 ||
          tradesToRestore.length > 0 ||
          shouldRestoreConfig
        ) {
          const restoreRes = await api.restoreCloudSnapshot(apiBaseUrl, {
            signals: signalsToRestore,
            notifications: notifsToRestore,
            paperTrades: tradesToRestore,
            autoSignalConfig: shouldRestoreConfig ? cloudConfig : undefined,
          });
          serverSnap = restoreRes.snapshot;
          const r = restoreRes.restored;
          const totalRestored =
            r.signals.restoredCount +
            r.signals.upgradedCount +
            r.notifications.restoredCount +
            r.paperTrades.restoredCount;
          if (totalRestored > 0 || r.autoSignalConfigRestored) {
            restoredSummaryParts.push(`Restored ${totalRestored} cloud record(s) to live server`);
            refreshSystemStatus();
          }
        }

        // 3. Push any new/updated server records up to Cloud Firestore (hash-deduplicated)
        const cloudSigMap = new Map(cSignals.map((s) => [s.signalId, s]));
        let pushedCount = 0;

        for (const sig of serverSnap.signals) {
          const h = hashSignalForSync(sig);
          const cloudCounterpart = cloudSigMap.get(sig.signalId);
          const cloudHash = cloudCounterpart ? hashSignalForSync(cloudCounterpart) : null;
          if (pushedHashesRef.current.signals.get(sig.signalId) === h || cloudHash === h) {
            pushedHashesRef.current.signals.set(sig.signalId, h);
            continue;
          }
          // Only push if missing in cloud OR server version is strictly newer/equal length
          const sLen = sig.stateHistory?.length ?? 0;
          const cLen = cloudCounterpart?.stateHistory?.length ?? -1;
          if (
            !cloudCounterpart ||
            sLen > cLen ||
            (sLen === cLen && Date.parse(sig.updatedAt) >= Date.parse(cloudCounterpart.updatedAt))
          ) {
            await saveCloudPublishedSignal(uid, sig);
            pushedHashesRef.current.signals.set(sig.signalId, h);
            pushedCount += 1;
          }
        }

        const cloudNotifMap = new Map(cNotifs.map((n) => [n.notificationId, n]));
        for (const notif of serverSnap.notifications) {
          const h = hashNotificationForSync(notif);
          const cloudCounterpart = cloudNotifMap.get(notif.notificationId);
          const cloudHash = cloudCounterpart ? hashNotificationForSync(cloudCounterpart) : null;
          if (pushedHashesRef.current.notifications.get(notif.notificationId) === h || cloudHash === h) {
            pushedHashesRef.current.notifications.set(notif.notificationId, h);
            continue;
          }
          if (
            !cloudCounterpart ||
            (notif.deliveryStatus === 'DELIVERED' && cloudCounterpart.deliveryStatus !== 'DELIVERED') ||
            (notif.attempts ?? 0) > (cloudCounterpart.attempts ?? 0)
          ) {
            await saveCloudSignalNotification(uid, notif);
            pushedHashesRef.current.notifications.set(notif.notificationId, h);
            pushedCount += 1;
          }
        }

        const cloudTradeMap = new Map(cTrades.map((t) => [t.id, t]));
        for (const trade of serverSnap.paperTrades) {
          const h = hashPaperTradeForSync(trade);
          const cloudCounterpart = cloudTradeMap.get(trade.id);
          const cloudHash = cloudCounterpart ? hashPaperTradeForSync(cloudCounterpart) : null;
          if (pushedHashesRef.current.trades.get(trade.id) === h || cloudHash === h) {
            pushedHashesRef.current.trades.set(trade.id, h);
            continue;
          }
          if (
            !cloudCounterpart ||
            (cloudCounterpart.outcome === 'OPEN' && trade.outcome !== 'OPEN')
          ) {
            await saveCloudPaperTrade(uid, trade);
            pushedHashesRef.current.trades.set(trade.id, h);
            pushedCount += 1;
          }
        }

        const srvCfgKey = `${serverSnap.autoSignalConfig.configVersion}:${serverSnap.autoSignalConfig.configHash}`;
        if (
          pushedHashesRef.current.autoConfigHash !== srvCfgKey &&
          serverSnap.hasCustomAutoSignalConfig &&
          (!cloudConfig ||
            serverSnap.autoSignalConfig.configVersion > cloudConfig.configVersion ||
            serverSnap.autoSignalConfig.configHash !== cloudConfig.configHash)
        ) {
          await saveCloudAutoSignalConfig(uid, serverSnap.autoSignalConfig);
          pushedHashesRef.current.autoConfigHash = srvCfgKey;
        } else {
          pushedHashesRef.current.autoConfigHash = srvCfgKey;
        }

        // Merge local paperTrades view from server + cloud
        if (serverSnap.paperTrades.length > 0 && cTrades.length === 0) {
          setPaperTrades(serverSnap.paperTrades);
          savePaperTrades(serverSnap.paperTrades);
        }

        const nowIso = new Date().toISOString();
        setLastCloudSyncAt(nowIso);
        setCloudStatus('synced');
        if (pushedCount > 0) {
          restoredSummaryParts.push(`Backed up ${pushedCount} server record(s) to cloud`);
        }
        if (restoredSummaryParts.length > 0) {
          setLastSyncSummary(restoredSummaryParts.join(' · '));
        } else {
          setLastSyncSummary(`Synced ${serverSnap.signals.length} signals, ${serverSnap.notifications.length} alerts`);
        }
      } catch {
        setCloudStatus('error');
      } finally {
        syncInFlightRef.current = false;
      }
    },
    [refreshSystemStatus, setCloudStatus, setLastCloudSyncAt]
  );

  const syncCloudNow = useCallback(async () => {
    if (!authReady || !user?.uid) return;
    await runCloudReconciliation(user.uid, settings.apiBaseUrl);
  }, [authReady, user?.uid, settings.apiBaseUrl, runCloudReconciliation]);

  const scheduleCloudSyncAfterPush = useCallback(() => {
    if (!authReady || !user?.uid) return;
    if (debouncedCloudSyncTimerRef.current !== null) {
      window.clearTimeout(debouncedCloudSyncTimerRef.current);
    }
    debouncedCloudSyncTimerRef.current = window.setTimeout(() => {
      debouncedCloudSyncTimerRef.current = null;
      void runCloudReconciliation(user.uid, settings.apiBaseUrl);
    }, 2_200);
  }, [authReady, user?.uid, settings.apiBaseUrl, runCloudReconciliation]);

  const subscribeMarketFeed = useCallback((canonicalAssetId: string, exchange?: ExchangeId) => {
    realtimeClientRef.current?.subscribe(canonicalAssetId, exchange);
  }, []);

  // Connect & maintain authenticated live WebSocket feed to /ws on port 3000
  useEffect(() => {
    if (!authReady || !user) {
      setWsConnectionState('disconnected');
      return;
    }
    const wsUrl = resolveRealtimeWsUrl(settings.apiBaseUrl);
    const client = new RealtimeWsClient(wsUrl, {
      getWsTicket: async () => {
        try {
          const res = await api.createWsTicket(settings.apiBaseUrl);
          return res.ticket;
        } catch {
          return null;
        }
      },
      onStateChange: (nextState) => {
        setWsConnectionState(nextState);
      },
      onMessage: (msg) => {
        const nowIso = new Date().toISOString();
        setLastWsPushAt(nowIso);

        if (msg.type === 'init') {
          setLiveSignalsSnapshot(msg.data.signals);
          setLiveScorecard(msg.data.scorecard);
          setLiveStreamStatus(msg.data.streamStatus);
          if (msg.data.streamStatus?.liveTicks?.length) {
            setLiveTicks((prev) => {
              const next = { ...prev };
              for (const t of msg.data.streamStatus.liveTicks) {
                next[`${t.exchange}:${t.canonicalAssetId}`] = t;
              }
              return next;
            });
          }
          setSignalPushVersion((v) => v + 1);
          return;
        }

        if (msg.type === 'tick:update') {
          const tick = msg.data.tick;
          setLiveTicks((prev) => ({
            ...prev,
            [`${tick.exchange}:${tick.canonicalAssetId}`]: tick,
          }));
          return;
        }

        if (msg.type === 'stream:status') {
          setLiveStreamStatus(msg.data.streamStatus);
          if (msg.data.streamStatus?.liveTicks?.length) {
            setLiveTicks((prev) => {
              const next = { ...prev };
              for (const t of msg.data.streamStatus.liveTicks) {
                next[`${t.exchange}:${t.canonicalAssetId}`] = t;
              }
              return next;
            });
          }
          return;
        }

        if (msg.type === 'signal:published' || msg.type === 'signal:lifecycle') {
          const updatedSig = msg.data.signal;
          setLiveSignalsSnapshot((prev) => {
            const list = prev ?? [];
            const filtered = list.filter((s) => s.signalId !== updatedSig.signalId);
            return [updatedSig, ...filtered].sort(
              (a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt)
            );
          });
          setSignalPushVersion((v) => v + 1);
          scheduleCloudSyncAfterPush();
          return;
        }

        if (msg.type === 'scorecard:updated') {
          setLiveScorecard(msg.data.scorecard);
          setSignalPushVersion((v) => v + 1);
          return;
        }

        if (msg.type === 'notification:created') {
          setLatestPushNotification(msg.data.notification);
          setNotificationPushVersion((v) => v + 1);
          scheduleCloudSyncAfterPush();
          return;
        }

        if (msg.type === 'worker:cycle') {
          setLatestWorkerCycle(msg.data.cycle);
          setSignalPushVersion((v) => v + 1);
          return;
        }

        if (msg.type === 'paper:updated') {
          const incoming = msg.data.trade;
          setPaperTrades((prev) => {
            const exists = prev.some((t) => t.id === incoming.id);
            const next = exists
              ? prev.map((t) => (t.id === incoming.id ? incoming : t))
              : [incoming, ...prev];
            savePaperTrades(next);
            return next;
          });
        }
      },
    });

    realtimeClientRef.current = client;
    client.connect();

    return () => {
      if (debouncedCloudSyncTimerRef.current !== null) {
        window.clearTimeout(debouncedCloudSyncTimerRef.current);
        debouncedCloudSyncTimerRef.current = null;
      }
      client.destroy();
      if (realtimeClientRef.current === client) {
        realtimeClientRef.current = null;
      }
    };
  }, [authReady, user?.uid, settings.apiBaseUrl, scheduleCloudSyncAfterPush]);

  useEffect(() => {
    if (!authReady) return;
    const uid = user?.uid;

    if (!uid) {
      cloudSettingsReceivedRef.current = false;
      cloudWatchlistRef.current = null;
      cloudJournalRef.current = null;
      cloudTradesRef.current = null;
      cloudSignalsRef.current = null;
      cloudNotificationsRef.current = null;
      migratedUidRef.current = null;
      pushedHashesRef.current = {
        signals: new Map(),
        notifications: new Map(),
        trades: new Map(),
        autoConfigHash: null,
      };
      setCloudSignals([]);
      setCloudNotifications([]);
      setLastSyncSummary(null);
      return;
    }

    cloudSettingsReceivedRef.current = false;
    pushedHashesRef.current = {
      signals: new Map(),
      notifications: new Map(),
      trades: new Map(),
      autoConfigHash: null,
    };

    const unsubs = [
      subscribeCloudSettings(uid, loadSettings(), (nextSettings) => {
        cloudSettingsReceivedRef.current = true;
        setSettings(nextSettings);
        saveSettings(nextSettings);
      }),
      subscribeCloudWatchlist(uid, (items) => {
        cloudWatchlistRef.current = items;
        if (items.length > 0 || migratedUidRef.current === uid) {
          setWatchlist(items);
          saveWatchlist(items);
        }
      }),
      subscribeCloudJournal(uid, (entries) => {
        cloudJournalRef.current = entries;
        if (entries.length > 0 || migratedUidRef.current === uid) {
          setJournal(entries);
          saveJournal(entries);
        }
      }),
      subscribeCloudPaperTrades(uid, (trades) => {
        cloudTradesRef.current = trades;
        if (trades.length > 0 || migratedUidRef.current === uid) {
          setPaperTrades(trades);
          savePaperTrades(trades);
        }
      }),
      subscribeCloudPublishedSignals(uid, (signals) => {
        cloudSignalsRef.current = signals;
        setCloudSignals(signals);
      }),
      subscribeCloudSignalNotifications(uid, (notifs) => {
        cloudNotificationsRef.current = notifs;
        setCloudNotifications(notifs);
      }),
    ];

    const initialTimer = window.setTimeout(() => {
      void runCloudReconciliation(uid, settings.apiBaseUrl);
    }, 1200);

    const intervalId = window.setInterval(() => {
      void runCloudReconciliation(uid, settings.apiBaseUrl);
    }, 45_000);

    return () => {
      window.clearTimeout(initialTimer);
      window.clearInterval(intervalId);
      for (const unsub of unsubs) unsub();
    };
  }, [authReady, user?.uid, settings.apiBaseUrl, runCloudReconciliation]);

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

  const updateSettings = useCallback(
    (next: UserSettings) => {
      setSettings(next);
      saveSettings(next);
      if (user?.uid) {
        void saveCloudSettings(user.uid, next).catch(() => {});
      }
    },
    [user?.uid]
  );

  const addWatchlistItem = useCallback(
    (item: Omit<WatchlistItem, 'id' | 'addedAt' | 'storageType'>) => {
      const current = watchlistRef.current;
      if (current.some((w) => w.exchange === item.exchange && w.exchangeSymbol === item.exchangeSymbol)) {
        return;
      }
      const created: WatchlistItem = {
        ...item,
        id: `WL-${Date.now().toString(36).toUpperCase()}`,
        addedAt: new Date().toISOString(),
        storageType: user?.uid ? 'CLOUD_FIRESTORE' : 'BROWSER_LOCAL',
      };
      const next = [created, ...current];
      setWatchlist(next);
      saveWatchlist(next);
      if (user?.uid) {
        void saveCloudWatchlistItem(user.uid, created).catch(() => {});
      }
    },
    [user?.uid]
  );

  const removeWatchlistItem = useCallback(
    (id: string) => {
      const next = watchlistRef.current.filter((w) => w.id !== id);
      setWatchlist(next);
      saveWatchlist(next);
      if (user?.uid) {
        void deleteCloudWatchlistItem(user.uid, id).catch(() => {});
      }
    },
    [user?.uid]
  );

  const toggleWatchlistFavourite = useCallback(
    (id: string) => {
      let updatedItem: WatchlistItem | null = null;
      const next = watchlistRef.current.map((w) => {
        if (w.id !== id) return w;
        updatedItem = { ...w, favourite: !w.favourite };
        return updatedItem;
      });
      setWatchlist(next);
      saveWatchlist(next);
      if (user?.uid && updatedItem) {
        void saveCloudWatchlistItem(user.uid, updatedItem).catch(() => {});
      }
    },
    [user?.uid]
  );

  const updateWatchlistTimeframe = useCallback(
    (id: string, timeframe: PrimaryTimeframe) => {
      let updatedItem: WatchlistItem | null = null;
      const next = watchlistRef.current.map((w) => {
        if (w.id !== id) return w;
        updatedItem = { ...w, timeframe };
        return updatedItem;
      });
      setWatchlist(next);
      saveWatchlist(next);
      if (user?.uid && updatedItem) {
        void saveCloudWatchlistItem(user.uid, updatedItem).catch(() => {});
      }
    },
    [user?.uid]
  );

  const updateWatchlistExchange = useCallback(
    (id: string, exchange: ExchangeId) => {
      let updatedItem: WatchlistItem | null = null;
      const next = watchlistRef.current.map((w) => {
        if (w.id !== id) return w;
        const nextSymbol =
          exchange === 'okx' ? `${w.canonicalAssetId}-USDT-SWAP` : `${w.canonicalAssetId}USDT`;
        updatedItem = { ...w, exchange, exchangeSymbol: nextSymbol };
        return updatedItem;
      });
      setWatchlist(next);
      saveWatchlist(next);
      if (user?.uid && updatedItem) {
        void saveCloudWatchlistItem(user.uid, updatedItem).catch(() => {});
      }
    },
    [user?.uid]
  );

  const saveReportToJournal = useCallback(
    (report: FullAnalysisReport) => {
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
        storageType: user?.uid ? 'CLOUD_FIRESTORE' : 'BROWSER_LOCAL',
      };
      const next = [entry, ...journalRef.current];
      setJournal(next);
      saveJournal(next);
      if (user?.uid) {
        void saveCloudJournalEntry(user.uid, entry).catch(() => {});
      }
    },
    [user?.uid]
  );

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
        storageType: user?.uid ? 'CLOUD_FIRESTORE' : 'BROWSER_LOCAL',
      };
      const next = [entry, ...journalRef.current];
      setJournal(next);
      saveJournal(next);
      if (user?.uid) {
        void saveCloudJournalEntry(user.uid, entry).catch(() => {});
      }
    },
    [user?.uid]
  );

  const updateJournalEntry = useCallback(
    (id: string, patch: Partial<Pick<ResearchJournalEntry, 'notes' | 'reviewStatus' | 'reviewNotes'>>) => {
      let updatedEntry: ResearchJournalEntry | null = null;
      const next = journalRef.current.map((e) => {
        if (e.id !== id) return e;
        updatedEntry = {
          ...e,
          ...patch,
          reviewedAt:
            patch.reviewStatus && patch.reviewStatus !== 'UNREVIEWED'
              ? new Date().toISOString()
              : e.reviewedAt,
        };
        return updatedEntry;
      });
      setJournal(next);
      saveJournal(next);
      if (user?.uid && updatedEntry) {
        void saveCloudJournalEntry(user.uid, updatedEntry).catch(() => {});
      }
    },
    [user?.uid]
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
        if (user?.uid) {
          void saveCloudPaperTrade(user.uid, res.trade).catch(() => {});
        }
        refreshSystemStatus();
      } catch {
        // Offline browser-local / cloud fallback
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
          storageType: user?.uid ? 'CLOUD_FIRESTORE' : 'BROWSER_LOCAL',
          execution_enabled: false,
        };
        setPaperTrades((prev) => {
          const next = [record, ...prev];
          savePaperTrades(next);
          return next;
        });
        if (user?.uid) {
          void saveCloudPaperTrade(user.uid, record).catch(() => {});
        }
      }
    },
    [refreshSystemStatus, settings.apiBaseUrl, user?.uid]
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
        if (user?.uid) {
          void saveCloudPaperTrade(user.uid, res.trade).catch(() => {});
        }
        setPaperUnrealized((prev) => {
          const copy = { ...prev };
          delete copy[id];
          return copy;
        });
        refreshSystemStatus();
      } catch {
        const existing = paperTrades.find((t) => t.id === id);
        if (!existing) return;
        const baseQty =
          existing.baseQuantity > 0 ? existing.baseQuantity : existing.positionSizeUsdt / existing.entryPrice;
        const gross =
          existing.direction === 'LONG'
            ? (exitPrice - existing.entryPrice) * baseQty
            : (existing.entryPrice - exitPrice) * baseQty;
        const exitNotional = baseQty * exitPrice;
        const fees = ((existing.positionSizeUsdt + exitNotional) * (existing.feeBpsPerSide ?? 5)) / 10000;
        const net = gross - fees - existing.estimatedSlippageUsdt - fundingUsdt;
        const rMult = existing.riskAmountUsdt > 0 ? net / existing.riskAmountUsdt : null;
        const outcome: PaperTrade['outcome'] = net > 0.01 ? 'WIN' : net < -0.01 ? 'LOSS' : 'BREAKEVEN';
        const closedTrade: PaperTrade = {
          ...existing,
          exitPrice,
          exitTimestamp: new Date().toISOString(),
          exitReason,
          estimatedFeesUsdt: fees,
          estimatedFundingUsdt: fundingUsdt,
          grossPnlUsdt: gross,
          netPnlUsdt: net,
          realizedRMultiple: rMult,
          outcome,
          reviewNotes: reviewNotes ?? existing.reviewNotes,
        };
        setPaperTrades((prev) => {
          const next = prev.map((t) => (t.id === id ? closedTrade : t));
          savePaperTrades(next);
          return next;
        });
        if (user?.uid) {
          void saveCloudPaperTrade(user.uid, closedTrade).catch(() => {});
        }
      }
    },
    [paperTrades, refreshSystemStatus, settings.apiBaseUrl, user?.uid]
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
        if (user?.uid) {
          void saveCloudPaperTrade(user.uid, res.trade).catch(() => {});
        }
      } catch {
        const existing = paperTrades.find((t) => t.id === id);
        if (!existing) return;
        const updatedTrade: PaperTrade = {
          ...existing,
          notes: patch.notes ?? existing.notes,
          reviewStatus: patch.reviewStatus ?? existing.reviewStatus,
          reviewNotes: patch.reviewNotes ?? existing.reviewNotes,
          lessonsLearned: patch.lessonsLearned ?? existing.lessonsLearned,
          reviewedAt:
            patch.reviewStatus && patch.reviewStatus !== 'UNREVIEWED'
              ? new Date().toISOString()
              : existing.reviewedAt,
        };
        setPaperTrades((prev) => {
          const next = prev.map((t) => (t.id === id ? updatedTrade : t));
          savePaperTrades(next);
          return next;
        });
        if (user?.uid) {
          void saveCloudPaperTrade(user.uid, updatedTrade).catch(() => {});
        }
      }
    },
    [paperTrades, settings.apiBaseUrl, user?.uid]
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
        cloudSignals,
        cloudNotifications,
        lastSyncSummary,
        syncCloudNow,
        wsConnectionState,
        liveTicks,
        liveStreamStatus,
        liveSignalsSnapshot,
        liveScorecard,
        latestWorkerCycle,
        latestPushNotification,
        signalPushVersion,
        notificationPushVersion,
        lastWsPushAt,
        subscribeMarketFeed,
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
