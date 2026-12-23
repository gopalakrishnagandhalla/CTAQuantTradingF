import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Clock,
  ExternalLink,
  Pause,
  Play,
  PlayCircle,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Send,
  ShieldCheck,
  X,
  XCircle,
} from 'lucide-react';
import { AutomatedSignalPerformancePanel } from '../components/AutomatedSignalPerformancePanel.tsx';
import { HierarchicalRegimeMatrix } from '../components/HierarchicalRegimeMatrix.tsx';
import { LiveSignalProximityBar } from '../components/LiveSignalProximityBar.tsx';
import { TelegramDigestPanel } from '../components/TelegramDigestPanel.tsx';
import { TelegramSignalScorecardWidget } from '../components/TelegramSignalScorecardWidget.tsx';
import { ActionButton, ErrorBanner, TerminalCard } from '../components/ui.tsx';
import { useAppState } from '../context/AppContext.tsx';
import { useFirebaseAuth } from '../context/FirebaseAuthContext.tsx';
import { saveCloudAutoSignalConfig } from '../services/cloudSync.ts';
import type {
  ActiveSignalCooldown,
  AutomatedPipelineRunResult,
  AutoSignalConfig,
  EarlySetupAlertRecord,
  ExchangeId,
  LifecycleMonitorRunResult,
  PrimaryTimeframe,
  PublishedResearchSignal,
  RegimePolicyMode,
  ScanIntervalSec,
  ScanProfileMode,
  SignalAlertEventType,
  SignalLifecycleState,
  SignalNotificationDeliveryStatus,
  SignalNotificationRecord,
  SignalNotificationsResponse,
  SignalPublicationAuditRecord,
  SignalStoreSummary,
  StoredAutoSignalConfig,
  UserSettings,
  WorkerStatusSnapshot,
} from '../types/market.ts';
import { api } from '../utils/api.ts';
import { formatBps, formatPrice, formatTimestamp } from '../utils/format.ts';

interface AutomatedSignalCenterPageProps {
  settings: UserSettings;
  onOpenAnalysis: (exchange: ExchangeId, symbol: string) => void;
  onCompareAsset: (canonicalAssetId: string) => void;
}

type CenterTab = 'signals' | 'notifications' | 'performance' | 'config' | 'audit';

const ALL_STATES: SignalLifecycleState[] = [
  'PUBLISHED',
  'PENDING_ENTRY',
  'ACTIVE_MONITORING',
  'TARGET_1_OBSERVED',
  'TARGET_2_OBSERVED',
  'TARGET_3_OBSERVED',
  'STOP_LOSS_OBSERVED',
  'INVALIDATED',
  'EXPIRED',
  'AMBIGUOUS',
  'CLOSED',
];

const ACTIVE_STATE_SET = new Set<SignalLifecycleState>([
  'PUBLISHED',
  'PENDING_ENTRY',
  'ACTIVE_MONITORING',
  'TARGET_1_OBSERVED',
  'TARGET_2_OBSERVED',
]);

const SIGNAL_ALERT_EVENT_META: Array<{
  id: SignalAlertEventType;
  label: string;
  description: string;
}> = [
  { id: 'NEW_LONG_SIGNAL', label: 'New LONG Signal', description: 'Published after passing all 8 stages & 13-check verifier' },
  { id: 'NEW_SHORT_SIGNAL', label: 'New SHORT Signal', description: 'Published after passing all 8 stages & 13-check verifier' },
  { id: 'ENTRY_TRIGGER_OBSERVED', label: 'Entry Trigger Observed', description: 'Closed candle entered the verified entry zone' },
  { id: 'TARGET_OBSERVED', label: 'Target Observed (T1 / T2 / T3)', description: 'Closed candle reached Target 1, Target 2, or Target 3' },
  { id: 'STOP_LOSS_OBSERVED', label: 'Stop-Loss Observed', description: 'Closed candle reached the stop-loss reference' },
  { id: 'SIGNAL_INVALIDATED', label: 'Signal Invalidated / Ambiguous', description: 'Pre-entry invalidation or same-candle SL/TP ambiguity' },
  { id: 'SIGNAL_EXPIRED', label: 'Signal Expired', description: 'Entry window elapsed without triggering entry' },
  { id: 'SCANNER_FAILURE', label: 'Scanner Failure', description: 'Background scan worker cycle failed or threw an exception' },
  { id: 'DATA_QUALITY_FAILURE', label: 'Data Quality Failure', description: 'Candidate blocked due to missing or stale closed candles' },
  { id: 'PERFORMANCE_DIGEST', label: 'Performance Digest Card', description: 'Scheduled daily / weekly Telegram Scorecard PNG summary card' },
];

const SCAN_INTERVALS: Array<{ sec: ScanIntervalSec; label: string }> = [
  { sec: 60, label: '1 min (60s)' },
  { sec: 180, label: '3 min (180s)' },
  { sec: 300, label: '5 min (300s)' },
  { sec: 900, label: '15 min (900s)' },
];

const TIMEFRAMES: PrimaryTimeframe[] = ['5m', '15m', '1h', '4h', '1d'];

function stateToneClass(state: SignalLifecycleState): string {
  switch (state) {
    case 'TARGET_1_OBSERVED':
    case 'TARGET_2_OBSERVED':
    case 'TARGET_3_OBSERVED':
    case 'ACTIVE_MONITORING':
      return 'text-emerald-300';
    case 'PUBLISHED':
    case 'PENDING_ENTRY':
      return 'text-teal-300';
    case 'STOP_LOSS_OBSERVED':
    case 'INVALIDATED':
      return 'text-rose-300';
    case 'AMBIGUOUS':
    case 'EXPIRED':
      return 'text-amber-300';
    case 'CLOSED':
    default:
      return 'text-slate-400';
  }
}

function deliveryToneClass(status: SignalNotificationDeliveryStatus): string {
  switch (status) {
    case 'DELIVERED':
      return 'text-emerald-300';
    case 'LOGGED_TELEGRAM_OFF':
      return 'text-teal-300';
    case 'SUPPRESSED_DUPLICATE':
    case 'DISABLED_NO_CREDENTIALS':
      return 'text-amber-300';
    case 'FAILED':
      return 'text-rose-300';
    case 'SKIPPED_EVENT_DISABLED':
    default:
      return 'text-slate-400';
  }
}

function stripTelegramHtml(raw: string): string {
  return raw
    .replace(/<\/?(b|i|code|pre|u|s)>/gi, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

export const AutomatedSignalCenterPage: React.FC<AutomatedSignalCenterPageProps> = ({
  settings,
  onOpenAnalysis,
  onCompareAsset,
}) => {
  const { user } = useFirebaseAuth();
  const {
    syncCloudNow,
    wsConnectionState,
    liveTicks,
    liveSignalsSnapshot,
    signalPushVersion,
    notificationPushVersion,
    latestWorkerCycle,
    subscribeMarketFeed,
  } = useAppState();
  const [activeTab, setActiveTab] = useState<CenterTab>('signals');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Core state
  const [signals, setSignals] = useState<PublishedResearchSignal[]>([]);
  const [summary, setSummary] = useState<SignalStoreSummary | null>(null);
  const [activeCooldowns, setActiveCooldowns] = useState<ActiveSignalCooldown[]>([]);
  const [auditRecords, setAuditRecords] = useState<SignalPublicationAuditRecord[]>([]);
  const [latestPipeline, setLatestPipeline] = useState<AutomatedPipelineRunResult | null>(null);
  const [latestMonitor, setLatestMonitor] = useState<LifecycleMonitorRunResult | null>(null);
  const [workerStatus, setWorkerStatus] = useState<WorkerStatusSnapshot | null>(null);
  const [storedConfig, setStoredConfig] = useState<StoredAutoSignalConfig | null>(null);
  const [draftConfig, setDraftConfig] = useState<AutoSignalConfig | null>(null);
  const [notificationsData, setNotificationsData] = useState<SignalNotificationsResponse | null>(null);
  const [earlySetupAlerts, setEarlySetupAlerts] = useState<EarlySetupAlertRecord[]>([]);

  // Signal filters & inspector
  const [activeOnly, setActiveOnly] = useState(false);
  const [directionFilter, setDirectionFilter] = useState<'ALL' | 'LONG' | 'SHORT'>('ALL');
  const [stateFilter, setStateFilter] = useState<'ALL' | SignalLifecycleState>('ALL');
  const [assetSearch, setAssetSearch] = useState('');
  const [selectedSignalId, setSelectedSignalId] = useState<string | null>(null);
  const [closeReason, setCloseReason] = useState('');
  const [closingSignalId, setClosingSignalId] = useState<string | null>(null);

  // Action loading flags
  const [scanTimeframe, setScanTimeframe] = useState<PrimaryTimeframe>('1h');
  const [scanRegimePolicy, setScanRegimePolicy] = useState<RegimePolicyMode>('BALANCED');
  const [inspectedCandidateAsset, setInspectedCandidateAsset] = useState<string | null>(null);
  const hasInitializedTfRef = useRef(false);
  const [runningPipeline, setRunningPipeline] = useState(false);
  const [runningMonitor, setRunningMonitor] = useState(false);
  const [triggeringWorker, setTriggeringWorker] = useState(false);
  const [togglingWorker, setTogglingWorker] = useState(false);
  const [savingConfig, setSavingConfig] = useState(false);
  const [newWatchCoin, setNewWatchCoin] = useState('');

  // Notification controls
  const [eventFilter, setEventFilter] = useState<'ALL' | SignalAlertEventType>('ALL');
  const [deliveryFilter, setDeliveryFilter] = useState<'ALL' | SignalNotificationDeliveryStatus>('ALL');
  const [testEventType, setTestEventType] = useState<SignalAlertEventType>('NEW_LONG_SIGNAL');
  const [testDeliverTelegram, setTestDeliverTelegram] = useState(false);
  const [sendingTest, setSendingTest] = useState(false);
  const [retryingNotifId, setRetryingNotifId] = useState<string | null>(null);
  const [verifyingTelegram, setVerifyingTelegram] = useState(false);
  const [verifyResult, setVerifyResult] = useState<{
    configured: boolean;
    verified: boolean;
    botUsername: string | null;
    chatIdMasked: string | null;
    targetEnvVar?: 'TELEGRAM_CHANNEL_ID' | 'TELEGRAM_CHAT_ID' | null;
    targetKind?: 'CHANNEL' | 'GROUP' | 'DIRECT_BOT_CHAT' | 'UNCONFIGURED';
    chatTitle?: string | null;
    chatType?: string | null;
    isChannel?: boolean;
    warning?: string | null;
    checkedAt: string;
    error: string | null;
  } | null>(null);
  const [auditFilter, setAuditFilter] = useState<'ALL' | SignalPublicationAuditRecord['outcome']>('ALL');

  const refreshAll = useCallback(async (silent = false) => {
    if (!silent) {
      setLoading(true);
    }
    try {
      const [pubRes, audRes, pipeRes, monRes, workRes, cfgRes, ntfRes, earlyRes] = await Promise.all([
        api.getPublishedSignals(settings.apiBaseUrl, { limit: 100 }),
        api.getSignalPublicationAudit(settings.apiBaseUrl, { limit: 80 }),
        api.getLatestPipelineRun(settings.apiBaseUrl),
        api.getLatestLifecycleMonitor(settings.apiBaseUrl),
        api.getWorkerStatus(settings.apiBaseUrl),
        api.getSignalConfig(settings.apiBaseUrl),
        api.getSignalNotifications(settings.apiBaseUrl, { limit: 100 }),
        api.getEarlySetupAlerts(settings.apiBaseUrl, { limit: 30 }).catch(() => ({ alerts: [] as EarlySetupAlertRecord[] })),
      ]);
      setSignals(pubRes.signals);
      setSummary(pubRes.summary);
      setActiveCooldowns(pubRes.activeCooldowns);
      setAuditRecords(audRes.records);
      setLatestPipeline(pipeRes.latest);
      setLatestMonitor(monRes.latest);
      setWorkerStatus(workRes);
      setStoredConfig(cfgRes);
      setDraftConfig(cfgRes.config);
      if (!hasInitializedTfRef.current) {
        hasInitializedTfRef.current = true;
        setScanTimeframe(cfgRes.config.scanning.primaryTimeframe);
        setScanRegimePolicy(cfgRes.config.strategy.regimePolicy ?? 'BALANCED');
      }
      setNotificationsData(ntfRes);
      setEarlySetupAlerts(earlyRes.alerts);
      setError(null);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Failed to load Automated Signal Center data');
    } finally {
      if (!silent) {
        setLoading(false);
      }
    }
  }, [settings.apiBaseUrl]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  // Subscribe live exchange tickers for all currently active signals
  useEffect(() => {
    for (const sig of signals) {
      if (ACTIVE_STATE_SET.has(sig.state)) {
        subscribeMarketFeed(sig.canonicalAssetId, sig.preferredExchange);
      }
    }
  }, [signals, subscribeMarketFeed]);

  // Apply instant WebSocket snapshot when signal lifecycle/publication pushes arrive
  useEffect(() => {
    if (liveSignalsSnapshot && liveSignalsSnapshot.length > 0) {
      setSignals(liveSignalsSnapshot);
    }
  }, [liveSignalsSnapshot]);

  // Auto-refresh seamlessly whenever the server pushes signal, notification, or worker cycle events
  const lastHandledPushRef = useRef<{ sig: number; notif: number; cycleAt: string | null }>({
    sig: signalPushVersion,
    notif: notificationPushVersion,
    cycleAt: latestWorkerCycle?.completedAt ?? null,
  });
  useEffect(() => {
    const cycleAt = latestWorkerCycle?.completedAt ?? null;
    if (
      signalPushVersion !== lastHandledPushRef.current.sig ||
      notificationPushVersion !== lastHandledPushRef.current.notif ||
      (cycleAt && cycleAt !== lastHandledPushRef.current.cycleAt)
    ) {
      lastHandledPushRef.current = {
        sig: signalPushVersion,
        notif: notificationPushVersion,
        cycleAt,
      };
      void refreshAll(true);
    }
  }, [signalPushVersion, notificationPushVersion, latestWorkerCycle, refreshAll]);

  // Fallback polling only when WebSocket is disconnected while scanner is active
  useEffect(() => {
    if (!workerStatus?.schedulerActive || wsConnectionState === 'connected') return;
    const id = window.setInterval(() => {
      void refreshAll(true);
    }, 20_000);
    return () => window.clearInterval(id);
  }, [workerStatus?.schedulerActive, wsConnectionState, refreshAll]);

  const filteredSignals = useMemo(() => {
    const query = assetSearch.trim().toUpperCase();
    return signals.filter((s) => {
      if (activeOnly && !ACTIVE_STATE_SET.has(s.state)) return false;
      if (directionFilter !== 'ALL' && s.direction !== directionFilter) return false;
      if (stateFilter !== 'ALL' && s.state !== stateFilter) return false;
      if (
        query &&
        !s.canonicalAssetId.toUpperCase().includes(query) &&
        !s.signalId.toUpperCase().includes(query) &&
        !s.preferredSymbol.toUpperCase().includes(query)
      ) {
        return false;
      }
      return true;
    });
  }, [signals, activeOnly, directionFilter, stateFilter, assetSearch]);

  const selectedSignal = useMemo(() => {
    if (selectedSignalId) {
      return signals.find((s) => s.signalId === selectedSignalId) ?? null;
    }
    return filteredSignals[0] ?? null;
  }, [signals, selectedSignalId, filteredSignals]);

  const filteredNotifications = useMemo(() => {
    const list = notificationsData?.notifications ?? [];
    return list.filter((n) => {
      if (eventFilter !== 'ALL' && n.eventType !== eventFilter) return false;
      if (deliveryFilter !== 'ALL' && n.deliveryStatus !== deliveryFilter) return false;
      return true;
    });
  }, [notificationsData, eventFilter, deliveryFilter]);

  const filteredAudit = useMemo(() => {
    if (auditFilter === 'ALL') return auditRecords;
    return auditRecords.filter((a) => a.outcome === auditFilter);
  }, [auditRecords, auditFilter]);

  const handleRunPipeline = async (overrideTf?: PrimaryTimeframe) => {
    const tf = overrideTf ?? scanTimeframe;
    setRunningPipeline(true);
    setError(null);
    setNotice(null);
    try {
      const run = await api.runAutomatedPipeline(settings.apiBaseUrl, {
        profile: draftConfig?.scanning.profile ?? 'BOTH',
        timeframe: tf,
        regimePolicy: scanRegimePolicy,
        maxEvaluations: draftConfig?.scanning.maxAssetsPerScan ?? 12,
      });
      setLatestPipeline(run);
      setNotice(
        `Pipeline ${run.pipelineRunId} (${tf}) completed: ${run.evaluatedCount} evaluated · ${run.qualifiedCount} qualified · ${run.publication?.publishedCount ?? 0} newly published.`
      );
      await refreshAll();
      void syncCloudNow();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Automated signal pipeline failed');
    } finally {
      setRunningPipeline(false);
    }
  };

  const handleRunMonitor = async (signalId?: string) => {
    setRunningMonitor(true);
    setError(null);
    setNotice(null);
    try {
      const mon = await api.runLifecycleMonitor(settings.apiBaseUrl, signalId);
      setLatestMonitor(mon);
      setNotice(
        `Lifecycle monitor ${mon.monitorRunId}: checked ${mon.signalsChecked} active · ${mon.transitionsCount} transition(s) · ${mon.ambiguousCount} ambiguous · ${mon.expiredCount} expired.`
      );
      await refreshAll();
      void syncCloudNow();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Signal lifecycle monitor failed');
    } finally {
      setRunningMonitor(false);
    }
  };

  const handleTriggerWorker = async () => {
    setTriggeringWorker(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.triggerWorkerCycle(settings.apiBaseUrl);
      setWorkerStatus(res.worker);
      setNotice(
        `Worker cycle ${res.cycle.cycleId} finished (${res.cycle.status}) · evaluated ${res.cycle.evaluatedAssets} assets.`
      );
      await refreshAll();
      void syncCloudNow();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Worker cycle trigger failed');
    } finally {
      setTriggeringWorker(false);
    }
  };

  const handleToggleWorker = async () => {
    if (!workerStatus) return;
    setTogglingWorker(true);
    setError(null);
    try {
      const next = workerStatus.schedulerActive
        ? await api.stopWorker(settings.apiBaseUrl)
        : await api.startWorker(settings.apiBaseUrl, {
            intervalSec: draftConfig?.scanning.intervalSec ?? 60,
          });
      setWorkerStatus(next);
      setNotice(
        next.schedulerActive
          ? `Background scan scheduler started (${next.intervalSec}s interval).`
          : 'Background scan scheduler paused.'
      );
      await refreshAll();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Unable to toggle background worker');
    } finally {
      setTogglingWorker(false);
    }
  };

  const handleManualClose = async (signalId: string) => {
    const trimmed = closeReason.trim();
    if (trimmed.length < 3) {
      setError('Provide a short archival close reason (at least 3 characters).');
      return;
    }
    setClosingSignalId(signalId);
    setError(null);
    try {
      await api.closePublishedSignal(settings.apiBaseUrl, signalId, trimmed);
      setCloseReason('');
      setNotice(`Signal ${signalId} archived cleanly to CLOSED.`);
      await refreshAll();
      void syncCloudNow();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Manual signal archival close failed');
    } finally {
      setClosingSignalId(null);
    }
  };

  const persistConfig = async (nextConfig: AutoSignalConfig, successMessage: string) => {
    setSavingConfig(true);
    setError(null);
    setNotice(null);
    try {
      const saved = await api.saveSignalConfig(settings.apiBaseUrl, nextConfig);
      if (user?.uid) {
        void saveCloudAutoSignalConfig(user.uid, saved).catch(() => {});
      }
      setStoredConfig(saved);
      setDraftConfig(saved.config);
      setNotice(successMessage);
      const [workRes, ntfRes] = await Promise.all([
        api.getWorkerStatus(settings.apiBaseUrl),
        api.getSignalNotifications(settings.apiBaseUrl, { limit: 100 }),
      ]);
      setWorkerStatus(workRes);
      setNotificationsData(ntfRes);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Failed to save configuration');
    } finally {
      setSavingConfig(false);
    }
  };

  const handleResetConfig = async () => {
    setSavingConfig(true);
    setError(null);
    try {
      const reset = await api.resetSignalConfig(settings.apiBaseUrl);
      if (user?.uid) {
        void saveCloudAutoSignalConfig(user.uid, reset).catch(() => {});
      }
      setStoredConfig(reset);
      setDraftConfig(reset.config);
      setNotice(`Configuration reset to safe defaults (version ${reset.configVersion}).`);
      await refreshAll();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Failed to reset configuration');
    } finally {
      setSavingConfig(false);
    }
  };

  const handleToggleNotificationFlag = async (
    patch: Partial<AutoSignalConfig['notifications']>,
    eventPatch?: Partial<Record<SignalAlertEventType, boolean>>
  ) => {
    if (!draftConfig) return;
    const updated: AutoSignalConfig = {
      ...draftConfig,
      notifications: {
        ...draftConfig.notifications,
        ...patch,
        alertEvents: {
          ...draftConfig.notifications.alertEvents,
          ...(eventPatch ?? {}),
        },
      },
    };
    setDraftConfig(updated);
    await persistConfig(updated, 'Automated signal notification settings updated.');
  };

  const handleVerifyTelegram = async () => {
    setVerifyingTelegram(true);
    setError(null);
    try {
      const res = await api.verifyTelegram(settings.apiBaseUrl);
      setVerifyResult(res);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Telegram verification check failed');
    } finally {
      setVerifyingTelegram(false);
    }
  };

  const handleSendTestNotification = async (e: React.FormEvent) => {
    e.preventDefault();
    setSendingTest(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.sendTestSignalNotification(settings.apiBaseUrl, {
        eventType: testEventType,
        deliverTelegram: testDeliverTelegram,
      });
      setNotice(
        `Research test notification ${res.record.notificationId} (${res.record.eventType}) recorded with status ${res.record.deliveryStatus}.`
      );
      const ntfRes = await api.getSignalNotifications(settings.apiBaseUrl, { limit: 100 });
      setNotificationsData(ntfRes);
      void syncCloudNow();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Failed to dispatch test signal notification');
    } finally {
      setSendingTest(false);
    }
  };

  const handleRetryNotification = async (notificationId: string) => {
    setRetryingNotifId(notificationId);
    setError(null);
    try {
      const res = await api.retrySignalNotification(settings.apiBaseUrl, notificationId);
      setNotice(`Retry for ${notificationId} completed: ${res.record.deliveryStatus}.`);
      const ntfRes = await api.getSignalNotifications(settings.apiBaseUrl, { limit: 100 });
      setNotificationsData(ntfRes);
      void syncCloudNow();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Retry failed');
    } finally {
      setRetryingNotifId(null);
    }
  };

  const handleExpiryCheck = async () => {
    setError(null);
    try {
      const res = await api.runSignalExpiryCheck(settings.apiBaseUrl);
      setNotice(`Expiry sweep completed: ${res.expiredCount} pre-entry signal(s) expired.`);
      await refreshAll();
      void syncCloudNow();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Signal expiry check failed');
    }
  };

  const handleAddWatchCoin = () => {
    if (!draftConfig) return;
    const clean = newWatchCoin.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (clean.length < 2 || clean.length > 15) return;
    if (draftConfig.scanning.majorWatchlist.includes(clean)) {
      setNewWatchCoin('');
      return;
    }
    setDraftConfig({
      ...draftConfig,
      scanning: {
        ...draftConfig.scanning,
        majorWatchlist: [...draftConfig.scanning.majorWatchlist, clean],
      },
    });
    setNewWatchCoin('');
  };

  const handleRemoveWatchCoin = (coin: string) => {
    if (!draftConfig || draftConfig.scanning.majorWatchlist.length <= 1) return;
    setDraftConfig({
      ...draftConfig,
      scanning: {
        ...draftConfig.scanning,
        majorWatchlist: draftConfig.scanning.majorWatchlist.filter((c) => c !== coin),
      },
    });
  };

  const ntfSummary = notificationsData?.summary;

  return (
    <div className="space-y-5">
      {/* Header Command Surface */}
      <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 lg:p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-1 max-w-3xl">
            <h1 className="text-lg font-semibold text-slate-100">Automated Signal Center</h1>
            <p className="text-xs text-slate-400 leading-relaxed">
              Multi-exchange automated research signal operations across Binance USD-M, Bybit Linear, Bitget USDT-FUTURES, and OKX SWAP. Every candidate must pass data quality, 10-rule strategy, MTF confirmation, best-venue execution quality, multi-target risk geometry, and the 13-check independent verifier.
            </p>
            <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400 pt-1">
              <span className="text-teal-300 font-medium">Research-Only Mode</span>
              <span aria-hidden="true">·</span>
              <span className="font-mono text-slate-300">signal_approved=false</span>
              <span aria-hidden="true">·</span>
              <span className="font-mono text-slate-300">execution_enabled=false</span>
              {storedConfig && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="tabular text-slate-400">
                    Config v{storedConfig.configVersion} ({storedConfig.configHash.slice(0, 8)})
                  </span>
                </>
              )}
              <span aria-hidden="true">·</span>
              <span
                className={`inline-flex items-center gap-1.5 font-mono ${
                  wsConnectionState === 'connected' ? 'text-emerald-300' : 'text-amber-300'
                }`}
              >
                <span
                  className={`w-1.5 h-1.5 rounded-full ${
                    wsConnectionState === 'connected' ? 'bg-emerald-400 animate-pulse' : 'bg-amber-400'
                  }`}
                />
                {wsConnectionState === 'connected' ? 'LIVE WS PUSH' : `WS ${wsConnectionState.toUpperCase()}`}
              </span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <select
              aria-label="Pipeline scan timeframe"
              value={scanTimeframe}
              onChange={(e) => setScanTimeframe(e.target.value as PrimaryTimeframe)}
              className="px-2.5 py-1.5 text-xs bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-200 font-mono"
            >
              {TIMEFRAMES.map((tf) => (
                <option key={tf} value={tf}>
                  TF: {tf}
                </option>
              ))}
            </select>
            <select
              aria-label="Hierarchical regime policy"
              value={scanRegimePolicy}
              onChange={(e) => setScanRegimePolicy(e.target.value as RegimePolicyMode)}
              className="px-2.5 py-1.5 text-xs bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-200 font-mono"
            >
              <option value="BALANCED">Policy: BALANCED</option>
              <option value="STRICT">Policy: STRICT</option>
              <option value="ADAPTIVE">Policy: ADAPTIVE</option>
            </select>
            <ActionButton onClick={() => handleRunPipeline()} loading={runningPipeline}>
              {!runningPipeline && <PlayCircle className="w-3.5 h-3.5" />}
              Run Full Pipeline
            </ActionButton>
            <ActionButton
              variant={workerStatus?.schedulerActive ? 'secondary' : 'primary'}
              onClick={handleToggleWorker}
              loading={togglingWorker}
            >
              {!togglingWorker &&
                (workerStatus?.schedulerActive ? (
                  <Pause className="w-3.5 h-3.5" />
                ) : (
                  <Play className="w-3.5 h-3.5" />
                ))}
              {workerStatus?.schedulerActive ? 'Pause Scanner' : 'Start 60s Scanner'}
            </ActionButton>
            <ActionButton variant="secondary" onClick={() => handleRunMonitor()} loading={runningMonitor}>
              {!runningMonitor && <Activity className="w-3.5 h-3.5" />}
              Monitor Lifecycle
            </ActionButton>
            <ActionButton variant="secondary" onClick={handleTriggerWorker} loading={triggeringWorker}>
              {!triggeringWorker && <Play className="w-3.5 h-3.5" />}
              Trigger Worker Cycle
            </ActionButton>
            <ActionButton variant="ghost" onClick={() => void refreshAll(false)} loading={loading}>
              {!loading && <RefreshCw className="w-3.5 h-3.5" />}
              Refresh
            </ActionButton>
          </div>
        </div>

        {/* High-Density KPI Strip */}
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-4 pt-3 border-t border-[#1A2844] text-xs">
          <div>
            <div className="text-slate-400">Active Signals</div>
            <div className="text-lg font-semibold text-teal-300 tabular mt-0.5">
              {summary?.activeSignalsCount ?? 0}
            </div>
            <div className="text-[11px] text-slate-500 tabular">
              {summary?.totalSignals ?? 0} total stored
            </div>
          </div>
          <div>
            <div className="text-slate-400">Active Cooldowns</div>
            <div className="text-lg font-semibold text-slate-100 tabular mt-0.5">
              {activeCooldowns.length}
            </div>
            <div className="text-[11px] text-slate-500 tabular">
              {draftConfig?.risk.cooldownMinutes ?? 60}m window
            </div>
          </div>
          <div>
            <div className="text-slate-400">Background Worker</div>
            <div
              className={`text-lg font-semibold mt-0.5 ${
                workerStatus?.schedulerActive ? 'text-emerald-300' : 'text-slate-300'
              }`}
            >
              {workerStatus?.schedulerActive ? 'Scheduled' : workerStatus?.status ?? 'Stopped'}
            </div>
            <div className="text-[11px] text-slate-500 tabular">
              {workerStatus?.intervalSec ?? 60}s · {workerStatus?.totalCyclesRun ?? 0} cycles
            </div>
          </div>
          <div>
            <div className="text-slate-400">Latest Pipeline</div>
            <div className="text-lg font-semibold text-slate-100 tabular mt-0.5">
              {latestPipeline ? `${latestPipeline.qualifiedCount} / ${latestPipeline.evaluatedCount}` : '—'}
            </div>
            <div className="text-[11px] text-slate-500 tabular">
              {latestPipeline ? `${latestPipeline.timeframe} · ${latestPipeline.profile}` : 'No run yet'}
            </div>
          </div>
          <div>
            <div className="text-slate-400">Lifecycle Monitor</div>
            <div className="text-lg font-semibold text-slate-100 tabular mt-0.5">
              {latestMonitor ? `${latestMonitor.transitionsCount} trans.` : '—'}
            </div>
            <div className="text-[11px] text-slate-500 tabular">
              {latestMonitor
                ? `Checked ${latestMonitor.signalsChecked} · Amb ${latestMonitor.ambiguousCount}`
                : 'No sweep yet'}
            </div>
          </div>
          <div>
            <div className="text-slate-400">9-Event Telegram</div>
            <div
              className={`text-lg font-semibold mt-0.5 ${
                notificationsData?.telegramConfigured && notificationsData?.telegramEnabled
                  ? 'text-emerald-300'
                  : 'text-amber-300'
              }`}
            >
              {notificationsData?.telegramEnabled
                ? notificationsData.telegramConfigured
                  ? 'Active'
                  : 'No Server Keys'
                : 'Log Only'}
            </div>
            <div className="text-[11px] text-slate-500 tabular">
              {ntfSummary ? `${ntfSummary.delivered} sent · ${ntfSummary.total} logged` : '0 logged'}
            </div>
          </div>
        </div>
      </div>

      {error && <ErrorBanner title="Signal Center Error" message={error} onRetry={() => void refreshAll(false)} />}
      {notice && (
        <div className="bg-[#0C1425] border border-teal-500/35 rounded px-4 py-2.5 text-xs text-teal-200 flex items-center justify-between gap-3">
          <span>{notice}</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            aria-label="Dismiss notice"
            className="text-slate-400 hover:text-slate-200 cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Segmented Navigation Bar */}
      <div className="flex flex-wrap items-center gap-1 p-1 bg-[#0C1425] border border-[#1A2844] rounded w-fit">
        {(
          [
            { id: 'signals', label: `Published Signals (${signals.length})` },
            { id: 'notifications', label: `9-Event Telegram Alerts (${ntfSummary?.total ?? 0})` },
            { id: 'performance', label: 'Signal Performance' },
            { id: 'config', label: 'Scanner Config & Worker' },
            { id: 'audit', label: `Audit & Cooldowns (${auditRecords.length})` },
          ] as Array<{ id: CenterTab; label: string }>
        ).map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => setActiveTab(tab.id)}
            className={`px-3 py-1.5 text-xs font-medium rounded transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
              activeTab === tab.id
                ? 'bg-teal-600 text-slate-950 font-semibold'
                : 'text-slate-300 hover:text-slate-100 hover:bg-[#13203A]'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* TAB 1: PUBLISHED SIGNALS & 11-STATE LIFECYCLE INSPECTOR */}
      {activeTab === 'signals' && (
        <div className="space-y-5">
          <TerminalCard
            title="Published Research Signals"
            subtitle="Deterministic 11-state lifecycle records backed by closed-candle evaluation and append-only state history"
            action={
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <input
                  type="text"
                  value={assetSearch}
                  onChange={(e) => setAssetSearch(e.target.value)}
                  placeholder="Filter asset or SIG ID..."
                  className="px-2.5 py-1 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-200 placeholder:text-slate-500 w-44"
                />
                <select
                  aria-label="Filter direction"
                  value={directionFilter}
                  onChange={(e) => setDirectionFilter(e.target.value as 'ALL' | 'LONG' | 'SHORT')}
                  className="px-2 py-1 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-200"
                >
                  <option value="ALL">All Directions</option>
                  <option value="LONG">LONG</option>
                  <option value="SHORT">SHORT</option>
                </select>
                <select
                  aria-label="Filter lifecycle state"
                  value={stateFilter}
                  onChange={(e) => setStateFilter(e.target.value as 'ALL' | SignalLifecycleState)}
                  className="px-2 py-1 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-200"
                >
                  <option value="ALL">All 11 States</option>
                  {ALL_STATES.map((st) => (
                    <option key={st} value={st}>
                      {st}
                    </option>
                  ))}
                </select>
                <label className="inline-flex items-center gap-1.5 text-slate-300 cursor-pointer whitespace-nowrap px-1">
                  <input
                    type="checkbox"
                    checked={activeOnly}
                    onChange={(e) => setActiveOnly(e.target.checked)}
                    className="accent-teal-500"
                  />
                  Active only
                </label>
              </div>
            }
            noPadding
          >
            {loading && signals.length === 0 ? (
              <div className="p-6 space-y-2">
                {[0, 1, 2].map((i) => (
                  <div key={i} className="h-9 bg-[#111C33] rounded animate-pulse" />
                ))}
              </div>
            ) : filteredSignals.length === 0 ? (
              <div className="p-8 text-center space-y-3">
                <div className="text-sm font-medium text-slate-200">
                  {signals.length === 0
                    ? 'No Published Research Signals Yet'
                    : 'No Signals Match Current Filters'}
                </div>
                <p className="text-xs text-slate-400 max-w-lg mx-auto">
                  {signals.length === 0
                    ? 'Signals are only published when a candidate passes all 10 strategy conditions, MTF alignment, preferred-venue liquidity/funding checks, multi-target risk geometry, and the 13-check independent verifier. Run the pipeline to evaluate live market data.'
                    : 'Clear or adjust the asset, direction, or lifecycle state filter to inspect stored signals.'}
                </p>
                {signals.length === 0 && (
                  <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                    {!workerStatus?.schedulerActive && (
                      <ActionButton onClick={handleToggleWorker} loading={togglingWorker}>
                        <Play className="w-3.5 h-3.5" />
                        Start Automated Scanner
                      </ActionButton>
                    )}
                    <ActionButton variant="secondary" onClick={() => handleRunPipeline()} loading={runningPipeline}>
                      <PlayCircle className="w-3.5 h-3.5" />
                      Run {scanTimeframe} Pipeline Now
                    </ActionButton>
                  </div>
                )}
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="border-b border-[#1A2844] text-slate-400 text-left bg-[#0A1120]">
                      <th className="py-2.5 px-3 font-medium">Signal / Asset</th>
                      <th className="py-2.5 px-3 font-medium">Venue</th>
                      <th className="py-2.5 px-3 font-medium">Lifecycle State</th>
                      <th className="py-2.5 px-3 font-medium text-right">Entry Zone</th>
                      <th className="py-2.5 px-3 font-medium text-right">Stop Ref</th>
                      <th className="py-2.5 px-3 font-medium text-right">T1 / T2 / T3</th>
                      <th className="py-2.5 px-3 font-medium">Live Price &amp; T1–T3 / SL</th>
                      <th className="py-2.5 px-3 font-medium text-right">R:R</th>
                      <th className="py-2.5 px-3 font-medium">Published</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#15223D]">
                    {filteredSignals.map((sig) => {
                      const isSelected = selectedSignal?.signalId === sig.signalId;
                      const isActive = ACTIVE_STATE_SET.has(sig.state);
                      const t1 = sig.targets.find((t) => t.level === 'T1')?.price;
                      const t2 = sig.targets.find((t) => t.level === 'T2')?.price;
                      const t3 = sig.targets.find((t) => t.level === 'T3')?.price;
                      return (
                        <tr
                          key={sig.signalId}
                          onClick={() => setSelectedSignalId(sig.signalId)}
                          className={`cursor-pointer transition-colors ${
                            isSelected ? 'bg-teal-500/10' : 'hover:bg-[#111C33]'
                          }`}
                        >
                          <td className="py-2.5 px-3 whitespace-nowrap">
                            <div className="font-semibold text-slate-100">
                              {sig.canonicalAssetId}{' '}
                              <span className={sig.direction === 'LONG' ? 'text-emerald-300' : 'text-rose-300'}>
                                {sig.direction}
                              </span>{' '}
                              <span className="text-slate-400 font-normal">· {sig.timeframe}</span>
                            </div>
                            <div className="text-[11px] font-mono text-slate-500">{sig.signalId}</div>
                          </td>
                          <td className="py-2.5 px-3 whitespace-nowrap text-slate-300">
                            {sig.preferredExchange.toUpperCase()}
                            <div className="text-[11px] font-mono text-slate-500">{sig.preferredSymbol}</div>
                          </td>
                          <td className="py-2.5 px-3 whitespace-nowrap">
                            <div className={`font-medium ${stateToneClass(sig.state)}`}>{sig.state}</div>
                            <div className="text-[11px] text-slate-500 tabular">
                              {sig.stateHistory.length} step(s)
                              {sig.targetsObserved && sig.targetsObserved.length > 0
                                ? ` · Hit ${sig.targetsObserved.join('/')}`
                                : ''}
                            </div>
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular text-slate-200 whitespace-nowrap">
                            {formatPrice(sig.entryZoneLow)} – {formatPrice(sig.entryZoneHigh)}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular text-rose-300 whitespace-nowrap">
                            {formatPrice(sig.stopLossReference)}
                            <div className="text-[11px] text-slate-500">{sig.stopDistancePct.toFixed(2)}%</div>
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular text-slate-300 whitespace-nowrap">
                            {t1 !== undefined ? formatPrice(t1) : '—'} / {t2 !== undefined ? formatPrice(t2) : '—'} /{' '}
                            {t3 !== undefined ? formatPrice(t3) : '—'}
                          </td>
                          <td className="py-2.5 px-3 whitespace-nowrap">
                            {isActive ? (
                              <LiveSignalProximityBar signal={sig} liveTicks={liveTicks} compact />
                            ) : (
                              <div className="text-[11px] font-mono text-slate-400 tabular-nums">
                                <div>{sig.resolvedOutcome ?? sig.state}</div>
                                <div className="text-slate-500">
                                  Obs{' '}
                                  {formatPrice(
                                    sig.highestObservedPrice ?? sig.entryObservedPrice ?? sig.referenceEntry
                                  )}
                                </div>
                              </div>
                            )}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular text-teal-300 whitespace-nowrap">
                            1:{sig.riskRewardRatio.toFixed(2)}
                          </td>
                          <td className="py-2.5 px-3 text-slate-400 tabular whitespace-nowrap">
                            {formatTimestamp(sig.publishedAt, settings.timezone)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </TerminalCard>

          {/* Selected Signal Detail & Append-Only Lifecycle Inspector */}
          {selectedSignal && (
            <TerminalCard
              title={`${selectedSignal.canonicalAssetId} ${selectedSignal.direction} (${selectedSignal.timeframe}) — Lifecycle & Risk Inspector`}
              subtitle={`${selectedSignal.signalId} · ${selectedSignal.preferredExchange.toUpperCase()} ${selectedSignal.preferredSymbol} · Verifier ${selectedSignal.verificationId} PASS`}
              action={
                <div className="flex flex-wrap items-center gap-2">
                  <ActionButton
                    variant="secondary"
                    onClick={() => onOpenAnalysis(selectedSignal.preferredExchange, selectedSignal.preferredSymbol)}
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    Analysis Lab
                  </ActionButton>
                  <ActionButton
                    variant="secondary"
                    onClick={() => onCompareAsset(selectedSignal.canonicalAssetId)}
                  >
                    Compare Venues
                  </ActionButton>
                  {ACTIVE_STATE_SET.has(selectedSignal.state) && (
                    <ActionButton
                      variant="secondary"
                      onClick={() => handleRunMonitor(selectedSignal.signalId)}
                      loading={runningMonitor}
                    >
                      <Activity className="w-3.5 h-3.5" />
                      Check Candles
                    </ActionButton>
                  )}
                </div>
              }
            >
              <div className="space-y-5 text-xs">
                {/* Key Risk & Execution Metrics */}
                <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-4 pb-4 border-b border-[#1A2844]">
                  <div>
                    <div className="text-slate-400">Current State</div>
                    <div className={`font-semibold mt-0.5 ${stateToneClass(selectedSignal.state)}`}>
                      {selectedSignal.state}
                    </div>
                    <div className="text-[11px] text-slate-500">
                      Outcome: {selectedSignal.resolvedOutcome ?? 'OPEN'}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-400">Reference Entry</div>
                    <div className="font-mono tabular text-slate-100 font-semibold mt-0.5">
                      {formatPrice(selectedSignal.referenceEntry)}
                    </div>
                    <div className="text-[11px] font-mono tabular text-slate-500">
                      Zone {formatPrice(selectedSignal.entryZoneLow)}–{formatPrice(selectedSignal.entryZoneHigh)}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-400">Invalidation / Stop</div>
                    <div className="font-mono tabular text-rose-300 font-semibold mt-0.5">
                      {formatPrice(selectedSignal.stopLossReference)}
                    </div>
                    <div className="text-[11px] font-mono tabular text-slate-500">
                      Inv {formatPrice(selectedSignal.invalidationPrice)} ({selectedSignal.stopDistancePct.toFixed(2)}%)
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-400">Observed MFE / MAE</div>
                    <div className="font-mono tabular text-slate-200 mt-0.5">
                      H: {selectedSignal.highestObservedPrice ? formatPrice(selectedSignal.highestObservedPrice) : '—'}
                    </div>
                    <div className="text-[11px] font-mono tabular text-slate-400">
                      L: {selectedSignal.lowestObservedPrice ? formatPrice(selectedSignal.lowestObservedPrice) : '—'}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-400">Execution Quality</div>
                    <div className="font-mono tabular text-slate-200 mt-0.5">
                      Sprd {formatBps(selectedSignal.spreadBps)}
                    </div>
                    <div className="text-[11px] font-mono tabular text-slate-400">
                      Slip {formatBps(selectedSignal.estimatedSlippageBps)} · Fund{' '}
                      {formatBps(selectedSignal.adverseFundingCostBps)}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-400">Expiry / Cooldown</div>
                    <div className="tabular text-slate-200 mt-0.5">
                      Exp {formatTimestamp(selectedSignal.expiresAt, settings.timezone)}
                    </div>
                    <div className="text-[11px] tabular text-slate-500">
                      CD {formatTimestamp(selectedSignal.cooldownUntil, settings.timezone)}
                    </div>
                  </div>
                </div>

                {selectedSignal.researchMeta?.hierarchicalRegimeDecision && (
                  <div className="pb-4 border-b border-[#1A2844] grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3 text-[11px]">
                    <div>
                      <div className="text-slate-400">Regime Policy</div>
                      <div className="font-mono text-slate-100 font-semibold mt-0.5">
                        {selectedSignal.researchMeta.hierarchicalRegimePolicy ?? 'BALANCED'}
                      </div>
                    </div>
                    <div>
                      <div className="text-slate-400">Hierarchical Decision</div>
                      <div className="font-mono text-teal-300 font-semibold mt-0.5">
                        {selectedSignal.researchMeta.hierarchicalRegimeDecision}
                      </div>
                    </div>
                    <div>
                      <div className="text-slate-400">HTF Alignment</div>
                      <div className="font-mono text-slate-200 mt-0.5">
                        {selectedSignal.researchMeta.htfAlignment ?? '—'}
                      </div>
                    </div>
                    <div>
                      <div className="text-slate-400">15M Regime</div>
                      <div className="font-mono text-slate-200 mt-0.5 truncate">
                        {selectedSignal.researchMeta.regime15m ?? '—'}
                      </div>
                    </div>
                    <div>
                      <div className="text-slate-400">1H Regime</div>
                      <div className="font-mono text-slate-200 mt-0.5 truncate">
                        {selectedSignal.researchMeta.regime1h ?? '—'}
                      </div>
                    </div>
                    <div>
                      <div className="text-slate-400">4H Regime</div>
                      <div className="font-mono text-slate-200 mt-0.5 truncate">
                        {selectedSignal.researchMeta.regime4h ?? '—'}
                        {selectedSignal.researchMeta.strictConfirmationRequired ? ' · Strict' : ''}
                      </div>
                    </div>
                  </div>
                )}

                {ACTIVE_STATE_SET.has(selectedSignal.state) && (
                  <LiveSignalProximityBar signal={selectedSignal} liveTicks={liveTicks} />
                )}

                {/* Live Telegram Channel Chart Photo Preview (Candles + Entry Zone + SL + T1/T2/T3) */}
                <div className="pb-4 border-b border-[#1A2844] space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-slate-200">
                      Telegram Channel Chart Photo (Entry · Stop-Loss · T1/T2/T3 Targets)
                    </span>
                    <span className="text-[11px] font-mono text-slate-400">
                      Rendered live via {selectedSignal.preferredExchange.toUpperCase()} closed {selectedSignal.timeframe} bars
                    </span>
                  </div>
                  <div className="rounded border border-[#1A2844] bg-[#060B16] overflow-hidden">
                    <img
                      src={`${api.getSignalChartUrl(settings.apiBaseUrl, selectedSignal.signalId)}?v=${encodeURIComponent(selectedSignal.updatedAt)}`}
                      alt={`${selectedSignal.canonicalAssetId} ${selectedSignal.direction} chart with Entry, Stop-Loss, and T1-T2-T3 targets`}
                      className="w-full h-auto block"
                      loading="lazy"
                    />
                  </div>
                </div>

                {/* Target Ladder */}
                <div className="grid grid-cols-1 md:grid-cols-3 gap-4 pb-4 border-b border-[#1A2844]">
                  {selectedSignal.targets.map((t) => {
                    const hit = selectedSignal.targetsObserved?.includes(t.level);
                    return (
                      <div key={t.level} className="space-y-1">
                        <div className="flex items-center justify-between">
                          <span className="font-semibold text-slate-200">{t.label}</span>
                          <span className={`font-medium ${hit ? 'text-emerald-300' : 'text-slate-500'}`}>
                            {hit ? 'OBSERVED' : 'PENDING'}
                          </span>
                        </div>
                        <div className="font-mono tabular text-sm text-teal-300">
                          {formatPrice(t.price)} · {t.rrMultiple.toFixed(2)}R ({t.distancePct.toFixed(2)}%)
                        </div>
                        <div className="text-[11px] text-slate-400">
                          {t.basis}
                          {t.structuralRef ? ` · ${t.structuralRef}` : ''}
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* Append-Only Lifecycle Timeline */}
                <div className="space-y-2">
                  <div className="font-semibold text-slate-200">
                    Immutable State History ({selectedSignal.stateHistory.length} transitions)
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs">
                      <thead>
                        <tr className="border-b border-[#1A2844] text-slate-400 text-left">
                          <th className="py-1.5 pr-3 font-medium">Timestamp</th>
                          <th className="py-1.5 px-3 font-medium">Transition</th>
                          <th className="py-1.5 px-3 font-medium text-right">Observed Price</th>
                          <th className="py-1.5 pl-3 font-medium">Audit Reason</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#15223D]">
                        {selectedSignal.stateHistory.map((h, idx) => (
                          <tr key={`${h.at}-${idx}`}>
                            <td className="py-2 pr-3 tabular text-slate-400 whitespace-nowrap">
                              {formatTimestamp(h.at, settings.timezone)}
                            </td>
                            <td className="py-2 px-3 whitespace-nowrap font-mono">
                              <span className="text-slate-500">{h.fromState ?? 'INIT'}</span>
                              <span className="text-slate-600 mx-1.5">-&gt;</span>
                              <span className={stateToneClass(h.toState)}>{h.toState}</span>
                            </td>
                            <td className="py-2 px-3 text-right font-mono tabular text-slate-300 whitespace-nowrap">
                              {h.observedPrice !== null && h.observedPrice !== undefined
                                ? formatPrice(h.observedPrice)
                                : '—'}
                            </td>
                            <td className="py-2 pl-3 text-slate-300">{h.reason}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>

                {/* Manual Archival Close (active signals only) */}
                {ACTIVE_STATE_SET.has(selectedSignal.state) && (
                  <div className="pt-4 border-t border-[#1A2844] flex flex-wrap items-center gap-3">
                    <span className="text-slate-300 font-medium whitespace-nowrap">Manual Archival Close:</span>
                    <input
                      type="text"
                      value={closeReason}
                      onChange={(e) => setCloseReason(e.target.value)}
                      placeholder="Enter research close reason (3–240 chars)..."
                      className="flex-1 min-w-[240px] px-3 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 placeholder:text-slate-500"
                    />
                    <ActionButton
                      variant="danger"
                      onClick={() => handleManualClose(selectedSignal.signalId)}
                      loading={closingSignalId === selectedSignal.signalId}
                    >
                      {closingSignalId !== selectedSignal.signalId && <XCircle className="w-3.5 h-3.5" />}
                      Archive to CLOSED
                    </ActionButton>
                  </div>
                )}
              </div>
            </TerminalCard>
          )}

          {/* Latest Scan Candidate Gate Diagnostics */}
          {latestPipeline && latestPipeline.candidates.length > 0 && (
            <TerminalCard
              title={`Latest Scan Candidate Diagnostics (${latestPipeline.timeframe} · ${latestPipeline.profile})`}
              subtitle={`Run ${latestPipeline.pipelineRunId} · Evaluated ${latestPipeline.evaluatedCount} assets (Profile A=${latestPipeline.profileAEligible}, Profile B=${latestPipeline.profileBEligible} rotating) · Qualified=${latestPipeline.qualifiedCount}`}
              noPadding
            >
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="border-b border-[#1A2844] text-slate-400 text-left bg-[#0A1120]">
                      <th className="py-2 px-3 font-medium">Asset</th>
                      <th className="py-2 px-3 font-medium">Outcome</th>
                      <th className="py-2 px-3 font-medium">Best 10-Rule Score</th>
                      <th className="py-2 px-3 font-medium">Early Setup / Quality</th>
                      <th className="py-2 px-3 font-medium">1H Trend · 15M Confirm · 4H Ctx</th>
                      <th className="py-2 px-3 font-medium">MTF Stack</th>
                      <th className="py-2 px-3 font-medium">Preferred Venue</th>
                      <th className="py-2 px-3 font-medium">Primary Gate Detail / Blocker</th>
                      <th className="py-2 px-3 font-medium text-right">Inspect</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#15223D]">
                    {latestPipeline.candidates.map((cand) => {
                      const bestSide =
                        cand.longConditionsPassed >= cand.shortConditionsPassed ? 'LONG' : 'SHORT';
                      const bestCount = Math.max(cand.longConditionsPassed, cand.shortConditionsPassed);
                      const mtfStage = cand.stages.find((s) => s.id === 'mtf_confirmation');
                      const hr = cand.hierarchicalRegime;
                      const topReason =
                        cand.overallOutcome === 'QUALIFIED_RESEARCH_CANDIDATE'
                          ? `Verified PASS (${cand.verificationId}) · R:R 1:${cand.riskRewardRatio?.toFixed(2) ?? '—'}`
                          : cand.blockingReasons[0] ?? cand.rejectionReasons[0] ?? 'Did not meet all mandatory filters';
                      const isMatrixOpen = inspectedCandidateAsset === cand.canonicalAssetId;
                      return (
                        <tr
                          key={`${latestPipeline.pipelineRunId}-${cand.canonicalAssetId}`}
                          className={isMatrixOpen ? 'bg-teal-500/10' : 'hover:bg-[#111C33]'}
                        >
                          <td className="py-2 px-3 whitespace-nowrap font-semibold text-slate-100">
                            {cand.canonicalAssetId}
                            <div className="text-[11px] font-normal text-slate-500">
                              {cand.profiles.join(', ')}
                            </div>
                          </td>
                          <td className="py-2 px-3 whitespace-nowrap font-medium">
                            <span
                              className={
                                cand.overallOutcome === 'QUALIFIED_RESEARCH_CANDIDATE'
                                  ? 'text-emerald-300'
                                  : cand.overallOutcome === 'BLOCKED'
                                    ? 'text-rose-300'
                                    : 'text-amber-300'
                              }
                            >
                              {cand.overallOutcome === 'QUALIFIED_RESEARCH_CANDIDATE'
                                ? `QUALIFIED ${cand.candidateDirection}`
                                : cand.overallOutcome}
                            </span>
                          </td>
                          <td className="py-2 px-3 whitespace-nowrap font-mono tabular text-slate-200">
                            <span className={bestSide === 'LONG' ? 'text-emerald-300' : 'text-rose-300'}>
                              {bestSide}
                            </span>{' '}
                            {bestCount}/10
                          </td>
                          <td className="py-2 px-3 whitespace-nowrap font-mono text-[11px]">
                            {cand.earlySetup ? (
                              <div>
                                <div
                                  className={
                                    cand.earlySetup.state === 'ENTRY_READY'
                                      ? 'text-emerald-300 font-semibold'
                                      : cand.earlySetup.state === 'INVALIDATED' || cand.earlySetup.state === 'EXPIRED'
                                        ? 'text-rose-300 font-semibold'
                                        : 'text-amber-300 font-semibold'
                                  }
                                >
                                  {cand.earlySetup.state}
                                </div>
                                <div className="text-[10px] text-slate-400">
                                  Score {cand.earlySetup.setupQuality.score}/100 ({cand.earlySetup.setupQuality.grade})
                                  {cand.earlySetup.lateEntry.isLateEntry
                                    ? ' · LATE BLOCKED'
                                    : cand.earlySetup.lateEntry.structurallyExtended
                                      ? ' · LATE WARNING'
                                      : ''}
                                </div>
                              </div>
                            ) : (
                              <span className="text-slate-500">N/A</span>
                            )}
                          </td>
                          <td className="py-2 px-3 whitespace-nowrap font-mono text-[11px]">
                            {cand.trendArchitecture ? (
                              <div>
                                <div
                                  className={
                                    cand.trendArchitecture.finalTrendDecision === 'LONG_CANDIDATE' ||
                                    cand.trendArchitecture.finalTrendDecision === 'SHORT_CANDIDATE'
                                      ? 'text-emerald-300 font-semibold'
                                      : cand.trendArchitecture.finalTrendDecision === 'NO_TRADE'
                                        ? 'text-slate-400 font-semibold'
                                        : 'text-amber-300 font-semibold'
                                  }
                                >
                                  {cand.trendArchitecture.finalTrendDecision}
                                </div>
                                <div className="text-[10px] text-slate-400">
                                  1H:{cand.trendArchitecture.primaryTrendDirection.replace('STRONG_', 'S_').replace('TREND', '')}{' '}
                                  · 15M:{cand.trendArchitecture.confirmationDirection.replace('STRONG_', 'S_').replace('TREND', '')}{' '}
                                  · 4H:{cand.trendArchitecture.optionalContextStatus}
                                </div>
                              </div>
                            ) : hr ? (
                              <div>
                                <div
                                  className={
                                    hr.decision === 'ALLOW_LONG' || hr.decision === 'ALLOW_SHORT'
                                      ? 'text-emerald-300 font-semibold'
                                      : 'text-rose-300 font-semibold'
                                  }
                                >
                                  {hr.decision} ({hr.policyMode})
                                </div>
                                <div className="text-[10px] text-slate-400">
                                  1H:{hr.tf1h.assessment.regime.replace('_TREND', '').replace('_RANGE', '')} /{' '}
                                  15M:{hr.tf15m.assessment.regime.replace('_TREND', '').replace('_RANGE', '')} /{' '}
                                  4H(opt):{hr.tf4h.assessment.regime.replace('_TREND', '').replace('_RANGE', '')}
                                </div>
                              </div>
                            ) : (
                              <span className="text-slate-500">N/A</span>
                            )}
                          </td>
                          <td className="py-2 px-3 whitespace-nowrap text-slate-300 font-mono text-[11px]">
                            {mtfStage?.summary ?? cand.mtfStatus}
                          </td>
                          <td className="py-2 px-3 whitespace-nowrap text-slate-300">
                            {cand.preferredExchange
                              ? `${cand.preferredExchange.toUpperCase()} (${cand.preferredSymbol})`
                              : `${cand.analysisExchange.toUpperCase()} (analysis)`}
                          </td>
                          <td className="py-2 px-3 text-slate-300 max-w-md">{topReason}</td>
                          <td className="py-2 px-3 text-right whitespace-nowrap space-x-2">
                            {hr && (
                              <button
                                type="button"
                                onClick={() =>
                                  setInspectedCandidateAsset(isMatrixOpen ? null : cand.canonicalAssetId)
                                }
                                className="text-amber-300 hover:text-amber-200 underline underline-offset-2 cursor-pointer"
                              >
                                {isMatrixOpen ? 'Hide Matrix' : 'Regime Matrix'}
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() =>
                                onOpenAnalysis(
                                  cand.preferredExchange ?? cand.analysisExchange,
                                  cand.preferredSymbol ?? cand.analysisSymbol
                                )
                              }
                              className="text-teal-300 hover:text-teal-200 underline underline-offset-2 cursor-pointer"
                            >
                              Analyze
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              {(() => {
                const targetCand =
                  latestPipeline.candidates.find((c) => c.canonicalAssetId === inspectedCandidateAsset) ??
                  latestPipeline.candidates[0];
                if (!targetCand?.hierarchicalRegime) return null;
                return (
                  <div className="p-4 border-t border-[#1A2844] bg-[#080E1A]">
                    <HierarchicalRegimeMatrix
                      hierarchical={targetCand.hierarchicalRegime}
                      timezone={settings.timezone}
                      title={`${targetCand.canonicalAssetId} — 15M / 1H / 4H Hierarchical Regime Matrix`}
                      compact
                    />
                  </div>
                );
              })()}
            </TerminalCard>
          )}

          {/* Separated Early Setup Watchlist (Non-Signal Developing Setups Only) */}
          <TerminalCard
            title={`Early Setup Watchlist — Non-Signal SMC Setups (${earlySetupAlerts.length})`}
            subtitle="Developing liquidity sweeps, CHOCH, BOS, and retests strictly separated from confirmed research signals · signal_approved=false · execution_enabled=false"
          >
            {earlySetupAlerts.length === 0 ? (
              <div className="text-xs text-slate-400 py-3">
                No developing early setups recorded yet. Confirmed setups flow into Published Research Signals above; incomplete SMC setups stay isolated here.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="border-b border-[#1A2844] text-slate-400 text-left bg-[#0A1120]">
                      <th className="py-2 px-3 font-medium">Asset</th>
                      <th className="py-2 px-3 font-medium">Early State</th>
                      <th className="py-2 px-3 font-medium">Quality</th>
                      <th className="py-2 px-3 font-medium">4H Regime / P&amp;D</th>
                      <th className="py-2 px-3 font-medium">Explanation</th>
                      <th className="py-2 px-3 font-medium text-right">Inspect</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#15223D]">
                    {earlySetupAlerts.slice(0, 15).map((ea) => (
                      <tr key={ea.alertId} className="hover:bg-[#111C33]">
                        <td className="py-2 px-3 whitespace-nowrap font-semibold text-slate-100">
                          {ea.canonicalAssetId}{' '}
                          <span className={ea.direction === 'LONG' ? 'text-emerald-300' : 'text-rose-300'}>
                            {ea.direction}
                          </span>
                          <div className="text-[10px] font-normal text-slate-500">
                            {ea.exchange.toUpperCase()} · {ea.timeframe} · WATCH ONLY
                          </div>
                        </td>
                        <td className="py-2 px-3 whitespace-nowrap font-mono text-amber-300">
                          {ea.earlySetupState}
                        </td>
                        <td className="py-2 px-3 whitespace-nowrap font-mono tabular text-slate-200">
                          {ea.setupQualityScore}/100 ({ea.setupQualityGrade})
                        </td>
                        <td className="py-2 px-3 whitespace-nowrap font-mono text-[11px] text-slate-300">
                          {ea.hierarchicalRegimeDecision} · {ea.premiumDiscountZone ?? 'N/A'}
                        </td>
                        <td className="py-2 px-3 text-slate-300 max-w-md">{ea.explanation}</td>
                        <td className="py-2 px-3 text-right whitespace-nowrap">
                          <button
                            type="button"
                            onClick={() => onOpenAnalysis(ea.exchange, ea.exchangeSymbol)}
                            className="text-teal-300 hover:text-teal-200 underline underline-offset-2 cursor-pointer"
                          >
                            Analyze
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </TerminalCard>
        </div>
      )}

      {/* TAB 2: 9-EVENT TELEGRAM ALERTS & PERSISTENT DELIVERY LOG */}
      {activeTab === 'notifications' && (
        <div className="space-y-5">
          <TelegramSignalScorecardWidget
            apiBaseUrl={settings.apiBaseUrl}
            compact
            onInspectSignal={(id) => {
              setSelectedSignalId(id);
              setActiveTab('signals');
            }}
          />
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
            {/* Master Controls & 9 Event Toggles */}
            <div className="lg:col-span-2">
              <TerminalCard
                title="9-Event Telegram Channel Signal Routing"
                subtitle="Broadcasts professional signal posts + candlestick target chart photos directly to your Telegram Channel (TELEGRAM_BOT_TOKEN & TELEGRAM_CHANNEL_ID — server-only)"
                action={
                  <ActionButton variant="secondary" onClick={handleVerifyTelegram} loading={verifyingTelegram}>
                    {!verifyingTelegram && <ShieldCheck className="w-3.5 h-3.5" />}
                    Verify Channel Access
                  </ActionButton>
                }
              >
                <div className="space-y-4 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-4 pb-3 border-b border-[#1A2844]">
                    <div className="flex flex-wrap items-center gap-5">
                      <label className="inline-flex items-center gap-2 text-slate-200 cursor-pointer font-medium">
                        <input
                          type="checkbox"
                          checked={Boolean(draftConfig?.notifications.telegramEnabled)}
                          disabled={savingConfig || !draftConfig}
                          onChange={(e) =>
                            void handleToggleNotificationFlag({ telegramEnabled: e.target.checked })
                          }
                          className="accent-teal-500"
                        />
                        Enable Automatic Telegram Channel Delivery
                      </label>
                      <label className="inline-flex items-center gap-2 text-slate-200 cursor-pointer font-medium">
                        <input
                          type="checkbox"
                          checked={Boolean(draftConfig?.notifications.duplicateSuppression)}
                          disabled={savingConfig || !draftConfig}
                          onChange={(e) =>
                            void handleToggleNotificationFlag({ duplicateSuppression: e.target.checked })
                          }
                          className="accent-teal-500"
                        />
                        Enforce Duplicate Suppression
                      </label>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 text-slate-400">
                      <span>Destination:</span>
                      <span
                        className={
                          notificationsData?.telegramTargetKind === 'CHANNEL'
                            ? 'text-emerald-300 font-medium'
                            : notificationsData?.telegramTargetKind === 'DIRECT_BOT_CHAT'
                              ? 'text-amber-300 font-medium'
                              : 'text-amber-300 font-medium'
                        }
                      >
                        {notificationsData?.telegramTargetKind === 'CHANNEL'
                          ? `TELEGRAM CHANNEL (${notificationsData.telegramTargetEnvVar ?? 'CHANNEL_ID'})`
                          : notificationsData?.telegramTargetKind === 'DIRECT_BOT_CHAT'
                            ? 'BOT DM (Switch to Channel ID)'
                            : notificationsData?.telegramConfigured
                              ? notificationsData.telegramTargetKind
                              : 'NOT CONFIGURED'}
                      </span>
                    </div>
                  </div>

                  {/* Concise Channel Setup Callout */}
                  <div className="p-3 rounded bg-[#080E1A] border border-[#1A2844] text-[11px] text-slate-300 space-y-1">
                    <div className="font-semibold text-teal-300">
                      How to post signals &amp; target chart photos directly to your Telegram Channel
                    </div>
                    <div className="text-slate-400 leading-relaxed">
                      1) Open your Telegram Channel → Administrators → Add your bot with <span className="text-slate-200 font-medium">Post Messages</span> permission. 2) Set server environment variables <span className="font-mono text-slate-200">TELEGRAM_BOT_TOKEN</span> and <span className="font-mono text-slate-200">TELEGRAM_CHANNEL_ID</span> (use <span className="font-mono text-slate-200">@YourChannelUsername</span> for public channels or <span className="font-mono text-slate-200">-100xxxxxxxxxx</span> for private channels). 3) Click <span className="text-slate-200 font-medium">Verify Channel Access</span>.
                    </div>
                  </div>

                  {verifyResult && (
                    <div className="pb-3 border-b border-[#1A2844] space-y-1.5 text-xs">
                      <div className="flex flex-wrap items-center gap-3">
                        <span
                          className={
                            verifyResult.verified && !verifyResult.warning
                              ? 'text-emerald-300 font-medium'
                              : 'text-amber-300 font-medium'
                          }
                        >
                          {verifyResult.verified
                            ? verifyResult.isChannel
                              ? 'Telegram Channel Verified'
                              : 'Telegram Bot Verified'
                            : verifyResult.configured
                              ? 'Channel Verification Failed'
                              : 'Credentials Not Configured'}
                        </span>
                        {verifyResult.chatTitle && (
                          <>
                            <span aria-hidden="true" className="text-slate-600">·</span>
                            <span className="font-semibold text-slate-100">
                              {verifyResult.chatTitle}
                              {verifyResult.chatType ? ` (${verifyResult.chatType})` : ''}
                            </span>
                          </>
                        )}
                        {verifyResult.botUsername && (
                          <>
                            <span aria-hidden="true" className="text-slate-600">·</span>
                            <span className="font-mono text-teal-300">Bot @{verifyResult.botUsername}</span>
                          </>
                        )}
                        {verifyResult.chatIdMasked && (
                          <>
                            <span aria-hidden="true" className="text-slate-600">·</span>
                            <span className="font-mono text-slate-400">
                              {verifyResult.targetEnvVar ?? 'Target'} {verifyResult.chatIdMasked}
                            </span>
                          </>
                        )}
                        {verifyResult.error && (
                          <>
                            <span aria-hidden="true" className="text-slate-600">·</span>
                            <span className="text-amber-300">{verifyResult.error}</span>
                          </>
                        )}
                      </div>
                      {verifyResult.warning && (
                        <div className="text-[11px] text-amber-300">{verifyResult.warning}</div>
                      )}
                    </div>
                  )}

                  {/* 9-Event Toggle Matrix */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                    {SIGNAL_ALERT_EVENT_META.map((ev) => {
                      const enabled = Boolean(draftConfig?.notifications.alertEvents[ev.id]);
                      const count = ntfSummary?.byEventType[ev.id] ?? 0;
                      return (
                        <label
                          key={ev.id}
                          className="flex items-start gap-2.5 p-2.5 rounded border border-[#1A2844] hover:border-[#2A4068] bg-[#080E1A] cursor-pointer"
                        >
                          <input
                            type="checkbox"
                            checked={enabled}
                            disabled={savingConfig || !draftConfig}
                            onChange={(e) =>
                              void handleToggleNotificationFlag({}, { [ev.id]: e.target.checked })
                            }
                            className="accent-teal-500 mt-0.5 shrink-0"
                          />
                          <div className="min-w-0">
                            <div className="font-medium text-slate-200 flex items-center justify-between gap-2">
                              <span className="truncate">{ev.label}</span>
                              <span className="text-[11px] font-mono tabular text-slate-500 shrink-0">
                                {count}
                              </span>
                            </div>
                            <div className="text-[11px] text-slate-400 mt-0.5 leading-snug">
                              {ev.description}
                            </div>
                          </div>
                        </label>
                      );
                    })}
                  </div>
                </div>
              </TerminalCard>
            </div>

            {/* Safe Research Test Dispatch + Delivery Counters */}
            <TerminalCard
              title="Send Research Test Alert"
              subtitle="Clearly marked synthetic test payload — zero live execution"
            >
              <form onSubmit={handleSendTestNotification} className="space-y-3 text-xs">
                <div>
                  <label className="block text-slate-400 mb-1">Event Type (1 of 10)</label>
                  <select
                    value={testEventType}
                    onChange={(e) => setTestEventType(e.target.value as SignalAlertEventType)}
                    className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100"
                  >
                    {SIGNAL_ALERT_EVENT_META.map((ev) => (
                      <option key={ev.id} value={ev.id}>
                        {ev.id}
                      </option>
                    ))}
                  </select>
                </div>

                <label className="flex items-center gap-2 text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={testDeliverTelegram}
                    onChange={(e) => setTestDeliverTelegram(e.target.checked)}
                    className="accent-teal-500"
                  />
                  Attempt live server Telegram delivery
                </label>

                <ActionButton type="submit" loading={sendingTest}>
                  {!sendingTest && <Send className="w-3.5 h-3.5" />}
                  Dispatch Test Channel Post
                </ActionButton>

                {(testEventType === 'NEW_LONG_SIGNAL' || testEventType === 'NEW_SHORT_SIGNAL') && (
                  <div className="pt-2 space-y-1.5">
                    <div className="text-[11px] text-slate-400">
                      Live Chart Photo Preview ({testEventType === 'NEW_SHORT_SIGNAL' ? 'SHORT' : 'LONG'} w/ T1–T3):
                    </div>
                    <div className="rounded border border-[#1A2844] bg-[#060B16] overflow-hidden">
                      <img
                        src={api.getTestChartUrl(
                          settings.apiBaseUrl,
                          testEventType === 'NEW_SHORT_SIGNAL' ? 'SHORT' : 'LONG'
                        )}
                        alt="Telegram Channel signal chart photo preview with Entry, Stop-Loss, and T1-T2-T3 targets"
                        className="w-full h-auto block"
                        loading="lazy"
                      />
                    </div>
                  </div>
                )}

                <div className="pt-3 border-t border-[#1A2844] grid grid-cols-2 gap-2.5 text-[11px]">
                  <div>
                    <div className="text-slate-500">Delivered</div>
                    <div className="text-sm font-semibold text-emerald-300 tabular">
                      {ntfSummary?.delivered ?? 0}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500">Logged (TG Off)</div>
                    <div className="text-sm font-semibold text-teal-300 tabular">
                      {ntfSummary?.loggedTelegramOff ?? 0}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500">Suppressed Dup.</div>
                    <div className="text-sm font-semibold text-amber-300 tabular">
                      {ntfSummary?.suppressedDuplicate ?? 0}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500">Failed / No Keys</div>
                    <div className="text-sm font-semibold text-rose-300 tabular">
                      {(ntfSummary?.failed ?? 0) + (ntfSummary?.disabledNoCredentials ?? 0)}
                    </div>
                  </div>
                </div>
              </form>
            </TerminalCard>
          </div>

          {/* Automated Daily / Weekly Telegram Performance Digest */}
          <TelegramDigestPanel
            apiBaseUrl={settings.apiBaseUrl}
            onDigestDispatched={() => void refreshAll(true)}
          />

          {/* Persistent Notification Delivery Audit Log */}
          <TerminalCard
            title={`Automated Signal Notification History (${filteredNotifications.length})`}
            subtitle="Persisted server-side (data/signal-notifications.json) with research-only compliance headers"
            action={
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <select
                  aria-label="Filter notification event"
                  value={eventFilter}
                  onChange={(e) => setEventFilter(e.target.value as 'ALL' | SignalAlertEventType)}
                  className="px-2 py-1 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-200"
                >
                  <option value="ALL">All 10 Events</option>
                  {SIGNAL_ALERT_EVENT_META.map((ev) => (
                    <option key={ev.id} value={ev.id}>
                      {ev.id}
                    </option>
                  ))}
                </select>
                <select
                  aria-label="Filter delivery status"
                  value={deliveryFilter}
                  onChange={(e) =>
                    setDeliveryFilter(e.target.value as 'ALL' | SignalNotificationDeliveryStatus)
                  }
                  className="px-2 py-1 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-200"
                >
                  <option value="ALL">All Statuses</option>
                  <option value="DELIVERED">DELIVERED</option>
                  <option value="LOGGED_TELEGRAM_OFF">LOGGED_TELEGRAM_OFF</option>
                  <option value="SUPPRESSED_DUPLICATE">SUPPRESSED_DUPLICATE</option>
                  <option value="SKIPPED_EVENT_DISABLED">SKIPPED_EVENT_DISABLED</option>
                  <option value="DISABLED_NO_CREDENTIALS">DISABLED_NO_CREDENTIALS</option>
                  <option value="FAILED">FAILED</option>
                </select>
              </div>
            }
            noPadding
          >
            {filteredNotifications.length === 0 ? (
              <div className="p-8 text-center text-xs text-slate-400">
                No automated signal notifications recorded yet. Dispatch a test alert above or run the pipeline.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="border-b border-[#1A2844] text-slate-400 text-left bg-[#0A1120]">
                      <th className="py-2.5 px-3 font-medium">Timestamp</th>
                      <th className="py-2.5 px-3 font-medium">Event</th>
                      <th className="py-2.5 px-3 font-medium">Signal / Asset</th>
                      <th className="py-2.5 px-3 font-medium">Channel · Status</th>
                      <th className="py-2.5 px-3 font-medium">Research-Only Message</th>
                      <th className="py-2.5 px-3 font-medium text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#15223D]">
                    {filteredNotifications.map((n: SignalNotificationRecord) => {
                      const canRetry =
                        n.deliveryChannel === 'TELEGRAM' &&
                        (n.deliveryStatus === 'FAILED' || n.deliveryStatus === 'DISABLED_NO_CREDENTIALS');
                      return (
                        <tr key={n.notificationId} className="hover:bg-[#111C33]">
                          <td className="py-2.5 px-3 tabular text-slate-400 whitespace-nowrap">
                            <div>{formatTimestamp(n.createdAt, settings.timezone)}</div>
                            <div className="text-[11px] font-mono text-slate-500">{n.notificationId}</div>
                          </td>
                          <td className="py-2.5 px-3 whitespace-nowrap">
                            <div className="font-medium text-slate-200">{n.eventType}</div>
                            {n.isTest && <div className="text-[11px] text-teal-400">RESEARCH TEST</div>}
                          </td>
                          <td className="py-2.5 px-3 whitespace-nowrap text-slate-300">
                            <div>
                              {n.canonicalAssetId ?? 'SYSTEM'}
                              {n.direction ? ` ${n.direction}` : ''}
                              {n.timeframe ? ` · ${n.timeframe}` : ''}
                            </div>
                            <div className="text-[11px] font-mono text-slate-500">
                              {n.signalId ?? n.exchangeSymbol ?? '—'}
                            </div>
                          </td>
                          <td className="py-2.5 px-3 whitespace-nowrap">
                            <div className={`font-medium ${deliveryToneClass(n.deliveryStatus)}`}>
                              {n.deliveryStatus}
                            </div>
                            <div className="text-[11px] text-slate-500 tabular">
                              {n.deliveryChannel}
                              {n.targetKind === 'CHANNEL' ? ' (Channel)' : ''} · {n.attempts} attempt(s)
                            </div>
                            {n.hasChartPhoto && (
                              <div className="text-[11px] text-teal-300 font-medium mt-0.5">
                                + Chart Photo (PNG)
                              </div>
                            )}
                          </td>
                          <td className="py-2.5 px-3 text-slate-300 max-w-md">
                            <div className="whitespace-pre-line font-mono text-[11px] leading-snug text-slate-300">
                              {stripTelegramHtml(n.message)}
                            </div>
                            {n.lastError && (
                              <div className="text-[11px] text-amber-300 mt-1">{n.lastError}</div>
                            )}
                          </td>
                          <td className="py-2.5 px-3 text-right whitespace-nowrap">
                            {canRetry ? (
                              <ActionButton
                                variant="secondary"
                                onClick={() => handleRetryNotification(n.notificationId)}
                                loading={retryingNotifId === n.notificationId}
                              >
                                {retryingNotifId !== n.notificationId && <RotateCcw className="w-3 h-3" />}
                                Retry
                              </ActionButton>
                            ) : (
                              <span className="text-slate-600">—</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </TerminalCard>
        </div>
      )}

      {/* TAB 3: SEGREGATED AUTOMATED SIGNAL PERFORMANCE */}
      {activeTab === 'performance' && (
        <AutomatedSignalPerformancePanel
          apiBaseUrl={settings.apiBaseUrl}
          heading="Automated Research Signal Performance (Strictly Segregated)"
          onInspectSignal={(id) => {
            setSelectedSignalId(id);
            setActiveTab('signals');
          }}
        />
      )}

      {/* TAB 4: SCANNER CONFIG & BACKGROUND WORKER */}
      {activeTab === 'config' && draftConfig && (
        <div className="space-y-5">
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
            {/* Background Scan Worker */}
            <TerminalCard
              title="Background Scan Worker"
              subtitle="Single-active lock · automatic recovery · runs pipeline + 11-state lifecycle monitor"
              action={
                <ActionButton
                  variant={workerStatus?.schedulerActive ? 'danger' : 'primary'}
                  onClick={handleToggleWorker}
                  loading={togglingWorker}
                >
                  {!togglingWorker &&
                    (workerStatus?.schedulerActive ? (
                      <Pause className="w-3.5 h-3.5" />
                    ) : (
                      <Play className="w-3.5 h-3.5" />
                    ))}
                  {workerStatus?.schedulerActive ? 'Pause Scheduler' : 'Start Scheduler'}
                </ActionButton>
              }
            >
              <div className="space-y-3 text-xs">
                <div className="grid grid-cols-2 gap-3 pb-3 border-b border-[#1A2844]">
                  <div>
                    <div className="text-slate-400">Worker Status</div>
                    <div className="font-semibold text-slate-100 mt-0.5">{workerStatus?.status ?? 'STOPPED'}</div>
                  </div>
                  <div>
                    <div className="text-slate-400">Lock Status</div>
                    <div className="font-mono text-slate-200 mt-0.5">
                      {workerStatus?.lock.locked ? `LOCKED (${workerStatus.lock.lockId})` : 'UNLOCKED'}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-400">Cycles Run / Failed</div>
                    <div className="font-mono tabular text-slate-200 mt-0.5">
                      {workerStatus?.totalCyclesRun ?? 0} / {workerStatus?.totalCyclesFailed ?? 0}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-400">Skipped (Overlap)</div>
                    <div className="font-mono tabular text-slate-200 mt-0.5">
                      {workerStatus?.totalCyclesSkippedLocked ?? 0}
                    </div>
                  </div>
                </div>

                {workerStatus?.deploymentLimitation && (
                  <div className="text-[11px] text-amber-200/90 leading-relaxed pb-3 border-b border-[#1A2844]">
                    <span className="font-semibold text-amber-300">Hosting Note: </span>
                    {workerStatus.deploymentLimitation.summary}
                  </div>
                )}

                <div className="space-y-1.5">
                  <div className="font-medium text-slate-300">Recent Worker Cycles</div>
                  {(workerStatus?.recentCycles ?? []).length === 0 ? (
                    <div className="text-slate-500">No worker cycles recorded yet.</div>
                  ) : (
                    <div className="space-y-2 max-h-56 overflow-y-auto pr-1">
                      {workerStatus!.recentCycles.slice(0, 5).map((cyc) => (
                        <div key={cyc.cycleId} className="py-1.5 border-b border-[#15223D] last:border-0">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-mono text-slate-200">{cyc.cycleId}</span>
                            <span
                              className={
                                cyc.status === 'SUCCESS'
                                  ? 'text-emerald-300 font-medium'
                                  : cyc.status === 'FAILED'
                                    ? 'text-rose-300 font-medium'
                                    : 'text-amber-300 font-medium'
                              }
                            >
                              {cyc.status}
                            </span>
                          </div>
                          <div className="text-[11px] text-slate-400 tabular">
                            {formatTimestamp(cyc.completedAt, settings.timezone)} · {cyc.durationMs}ms · Eval{' '}
                            {cyc.evaluatedAssets}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </TerminalCard>

            {/* Editable Automated Signal Configuration */}
            <div className="lg:col-span-2">
              <TerminalCard
                title="Automated Signal Engine Configuration"
                subtitle="Persisted server-side (data/signal-engine-config.json) with strict schema validation"
                action={
                  <div className="flex items-center gap-2">
                    <ActionButton variant="secondary" onClick={handleResetConfig} loading={savingConfig}>
                      <RotateCcw className="w-3.5 h-3.5" />
                      Reset Defaults
                    </ActionButton>
                    <ActionButton
                      onClick={() =>
                        void persistConfig(draftConfig, 'Automated Signal Engine configuration saved.')
                      }
                      loading={savingConfig}
                    >
                      {!savingConfig && <Save className="w-3.5 h-3.5" />}
                      Save Configuration
                    </ActionButton>
                  </div>
                }
              >
                <div className="space-y-4 text-xs">
                  {/* Scanning Universe & Schedule */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 pb-4 border-b border-[#1A2844]">
                    <div>
                      <label className="block text-slate-400 mb-1">Scanning Profile</label>
                      <select
                        value={draftConfig.scanning.profile}
                        onChange={(e) =>
                          setDraftConfig({
                            ...draftConfig,
                            scanning: { ...draftConfig.scanning, profile: e.target.value as ScanProfileMode },
                          })
                        }
                        className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100"
                      >
                        <option value="ALL">All 3 Profiles (Major + Mid-Cap + Micro-Cap)</option>
                        <option value="MAJOR_COINS">Profile A: Major Coins</option>
                        <option value="MID_CAP">Profile B: Mid-Cap ($50M–$500M)</option>
                        <option value="MICRO_CAP">Profile C: Micro-Cap ($1M–$50M)</option>
                        <option value="BOTH">Legacy: Both (Major + Small-Cap)</option>
                        <option value="SMALL_CAP_FUTURES">Legacy: Small-Cap ($1M–$50M)</option>
                      </select>
                    </div>
                    <div>
                      <label className="block text-slate-400 mb-1">Primary Timeframe</label>
                      <select
                        value={draftConfig.scanning.primaryTimeframe}
                        onChange={(e) =>
                          setDraftConfig({
                            ...draftConfig,
                            scanning: {
                              ...draftConfig.scanning,
                              primaryTimeframe: e.target.value as PrimaryTimeframe,
                            },
                          })
                        }
                        className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100"
                      >
                        {TIMEFRAMES.map((tf) => (
                          <option key={tf} value={tf}>
                            {tf}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="block text-slate-400 mb-1">Heartbeat Interval</label>
                      <select
                        value={draftConfig.scanning.intervalSec}
                        onChange={(e) =>
                          setDraftConfig({
                            ...draftConfig,
                            scanning: {
                              ...draftConfig.scanning,
                              intervalSec: Number(e.target.value) as ScanIntervalSec,
                            },
                          })
                        }
                        className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100"
                      >
                        {SCAN_INTERVALS.map((iv) => (
                          <option key={iv.sec} value={iv.sec}>
                            {iv.label}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="block text-slate-400 mb-1">Regime Policy (1H / 15M · 4H Opt.)</label>
                      <select
                        value={draftConfig.strategy.regimePolicy ?? 'BALANCED'}
                        onChange={(e) => {
                          const nextPolicy = e.target.value as RegimePolicyMode;
                          setScanRegimePolicy(nextPolicy);
                          setDraftConfig({
                            ...draftConfig,
                            strategy: {
                              ...draftConfig.strategy,
                              regimePolicy: nextPolicy,
                            },
                          });
                        }}
                        className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 font-mono"
                      >
                        <option value="BALANCED">BALANCED (Default)</option>
                        <option value="STRICT">STRICT (All 3 TFs Aligned)</option>
                        <option value="ADAPTIVE">ADAPTIVE (1H Mandatory)</option>
                      </select>
                    </div>
                  </div>

                  {/* Profile A Major Watchlist */}
                  <div className="space-y-2 pb-4 border-b border-[#1A2844]">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-medium text-slate-200">Profile A: Major Watchlist</span>
                      <div className="flex items-center gap-1.5">
                        <input
                          type="text"
                          value={newWatchCoin}
                          onChange={(e) => setNewWatchCoin(e.target.value.toUpperCase())}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              handleAddWatchCoin();
                            }
                          }}
                          placeholder="Add ticker (e.g. AVAX)"
                          className="px-2.5 py-1 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 w-36"
                        />
                        <ActionButton variant="secondary" onClick={handleAddWatchCoin}>
                          <Plus className="w-3.5 h-3.5" />
                          Add
                        </ActionButton>
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      {draftConfig.scanning.majorWatchlist.map((coin) => (
                        <button
                          key={coin}
                          type="button"
                          onClick={() => handleRemoveWatchCoin(coin)}
                          title={`Remove ${coin} from Profile A watchlist`}
                          className="inline-flex items-center gap-1.5 px-2.5 py-1 bg-[#111C33] hover:bg-[#1A2A4D] border border-[#24385E] rounded text-slate-200 font-mono cursor-pointer"
                        >
                          <span>{coin}</span>
                          <X className="w-3 h-3 text-slate-400" />
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Profile B Small-Cap & Risk Geometry Thresholds */}
                  <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
                    <div>
                      <label className="block text-slate-400 mb-1">Min Cap ($M)</label>
                      <input
                        type="number"
                        min={0.1}
                        step={0.5}
                        value={Number((draftConfig.scanning.minMarketCapUsd / 1_000_000).toFixed(2))}
                        onChange={(e) =>
                          setDraftConfig({
                            ...draftConfig,
                            scanning: {
                              ...draftConfig.scanning,
                              minMarketCapUsd: Math.max(100_000, Math.round(Number(e.target.value) * 1_000_000)),
                            },
                          })
                        }
                        className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                      />
                    </div>
                    <div>
                      <label className="block text-slate-400 mb-1">Max Cap ($M)</label>
                      <input
                        type="number"
                        min={1}
                        step={5}
                        value={Number((draftConfig.scanning.maxMarketCapUsd / 1_000_000).toFixed(2))}
                        onChange={(e) =>
                          setDraftConfig({
                            ...draftConfig,
                            scanning: {
                              ...draftConfig.scanning,
                              maxMarketCapUsd: Math.max(1_000_000, Math.round(Number(e.target.value) * 1_000_000)),
                            },
                          })
                        }
                        className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                      />
                    </div>
                    <div>
                      <label className="block text-slate-400 mb-1">Min R:R</label>
                      <input
                        type="number"
                        min={1.2}
                        max={10}
                        step={0.1}
                        value={draftConfig.risk.minRiskReward}
                        onChange={(e) =>
                          setDraftConfig({
                            ...draftConfig,
                            risk: { ...draftConfig.risk, minRiskReward: Number(e.target.value) },
                          })
                        }
                        className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                      />
                    </div>
                    <div>
                      <label className="block text-slate-400 mb-1">Expiry (min)</label>
                      <input
                        type="number"
                        min={15}
                        max={1440}
                        step={15}
                        value={draftConfig.risk.signalExpiryMinutes}
                        onChange={(e) =>
                          setDraftConfig({
                            ...draftConfig,
                            risk: { ...draftConfig.risk, signalExpiryMinutes: Number(e.target.value) },
                          })
                        }
                        className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                      />
                    </div>
                    <div>
                      <label className="block text-slate-400 mb-1">Cooldown (min)</label>
                      <input
                        type="number"
                        min={5}
                        max={1440}
                        step={5}
                        value={draftConfig.risk.cooldownMinutes}
                        onChange={(e) =>
                          setDraftConfig({
                            ...draftConfig,
                            risk: { ...draftConfig.risk, cooldownMinutes: Number(e.target.value) },
                          })
                        }
                        className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                      />
                    </div>
                  </div>
                </div>
              </TerminalCard>
            </div>
          </div>
        </div>
      )}

      {/* TAB 4: PUBLICATION AUDIT & ACTIVE COOLDOWNS */}
      {activeTab === 'audit' && (
        <div className="space-y-5">
          <TerminalCard
            title={`Active Signal Cooldowns (${activeCooldowns.length})`}
            subtitle="Per-(asset, timeframe, direction) anti-spam locks preventing duplicate or churning publications"
            action={
              <ActionButton variant="secondary" onClick={handleExpiryCheck}>
                <Clock className="w-3.5 h-3.5" />
                Run Expiry Sweep
              </ActionButton>
            }
            noPadding
          >
            {activeCooldowns.length === 0 ? (
              <div className="p-6 text-center text-xs text-slate-400">
                No active signal publication cooldowns.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="border-b border-[#1A2844] text-slate-400 text-left bg-[#0A1120]">
                      <th className="py-2 px-4 font-medium">Asset · Timeframe · Direction</th>
                      <th className="py-2 px-3 font-medium">Signal ID</th>
                      <th className="py-2 px-3 font-medium">Cooldown Until</th>
                      <th className="py-2 px-4 font-medium text-right">Remaining</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#15223D]">
                    {activeCooldowns.map((cd) => (
                      <tr key={`${cd.canonicalAssetId}:${cd.timeframe}:${cd.direction}`} className="hover:bg-[#111C33]">
                        <td className="py-2 px-4 font-medium text-slate-200">
                          {cd.canonicalAssetId} · {cd.timeframe} · {cd.direction}
                        </td>
                        <td className="py-2 px-3 font-mono text-slate-400">{cd.signalId}</td>
                        <td className="py-2 px-3 tabular text-slate-400">
                          {formatTimestamp(cd.cooldownUntil, settings.timezone)}
                        </td>
                        <td className="py-2 px-4 text-right tabular text-amber-300 font-medium">
                          {Math.ceil(cd.remainingSec / 60)}m ({cd.remainingSec}s)
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </TerminalCard>

          <TerminalCard
            title={`Signal Publication Audit Log (${filteredAudit.length})`}
            subtitle="Every published signal, duplicate suppression, conflict block, and explicit NO_VALID_SIGNAL run"
            action={
              <select
                aria-label="Filter audit outcome"
                value={auditFilter}
                onChange={(e) =>
                  setAuditFilter(e.target.value as 'ALL' | SignalPublicationAuditRecord['outcome'])
                }
                className="px-2 py-1 text-xs bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-200"
              >
                <option value="ALL">All Outcomes</option>
                <option value="PUBLISHED">PUBLISHED</option>
                <option value="NO_VALID_SIGNAL">NO_VALID_SIGNAL</option>
                <option value="SUPPRESSED_DUPLICATE_ACTIVE">SUPPRESSED_DUPLICATE_ACTIVE</option>
                <option value="SUPPRESSED_COOLDOWN">SUPPRESSED_COOLDOWN</option>
                <option value="SUPPRESSED_OPPOSITE_CONFLICT">SUPPRESSED_OPPOSITE_CONFLICT</option>
                <option value="REJECTED_NOT_QUALIFIED">REJECTED_NOT_QUALIFIED</option>
              </select>
            }
            noPadding
          >
            {filteredAudit.length === 0 ? (
              <div className="p-6 text-center text-xs text-slate-400">
                No publication audit entries match this filter.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="border-b border-[#1A2844] text-slate-400 text-left bg-[#0A1120]">
                      <th className="py-2.5 px-3 font-medium">Recorded At</th>
                      <th className="py-2.5 px-3 font-medium">Outcome</th>
                      <th className="py-2.5 px-3 font-medium">Asset / Direction</th>
                      <th className="py-2.5 px-3 font-medium">Pipeline Run</th>
                      <th className="py-2.5 px-3 font-medium">Reason</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#15223D]">
                    {filteredAudit.map((rec) => (
                      <tr key={rec.auditId} className="hover:bg-[#111C33]">
                        <td className="py-2.5 px-3 tabular text-slate-400 whitespace-nowrap">
                          {formatTimestamp(rec.recordedAt, settings.timezone)}
                        </td>
                        <td className="py-2.5 px-3 font-medium whitespace-nowrap">
                          <span
                            className={
                              rec.outcome === 'PUBLISHED'
                                ? 'text-emerald-300'
                                : rec.outcome === 'NO_VALID_SIGNAL'
                                  ? 'text-slate-300'
                                  : 'text-amber-300'
                            }
                          >
                            {rec.outcome}
                          </span>
                        </td>
                        <td className="py-2.5 px-3 text-slate-200 whitespace-nowrap">
                          {rec.canonicalAssetId ?? 'ALL'} · {rec.direction} · {rec.timeframe}
                        </td>
                        <td className="py-2.5 px-3 font-mono text-slate-400 whitespace-nowrap">
                          {rec.pipelineRunId}
                        </td>
                        <td className="py-2.5 px-3 text-slate-300">{rec.reason}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </TerminalCard>
        </div>
      )}
    </div>
  );
};
