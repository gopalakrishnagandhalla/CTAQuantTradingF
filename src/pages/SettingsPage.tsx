import React, { useEffect, useState } from 'react';
import { Activity, Cloud, CloudOff, LogIn, LogOut, Plus, RefreshCw, RotateCcw, Save, Sliders, X } from 'lucide-react';
import { ConfirmDialog } from '../components/ConfirmDialog.tsx';
import { StatusBadge } from '../components/StatusBadge.tsx';
import { useAppState } from '../context/AppContext.tsx';
import { useFirebaseAuth } from '../context/FirebaseAuthContext.tsx';
import { saveCloudAutoSignalConfig } from '../services/cloudSync.ts';
import {
  EXCHANGE_LABELS,
  SUPPORTED_EXCHANGES,
  type AlertType,
  type AutoSignalConfig,
  type ExchangeId,
  type PrimaryTimeframe,
  type ScanIntervalSec,
  type ScanProfileMode,
  type SignalAlertEventType,
  type StoredAutoSignalConfig,
  type StructureConfirmationMode,
  type UserSettings,
} from '../types/market.ts';
import { api } from '../utils/api.ts';
import { formatTimestamp } from '../utils/format.ts';
import { DEFAULT_USER_SETTINGS } from '../utils/storage.ts';

interface SettingsPageProps {
  settings: UserSettings;
  onSave: (next: UserSettings) => void;
}

const TIMEZONES = ['Asia/Kolkata', 'UTC', 'America/New_York', 'Europe/London', 'Asia/Singapore', 'Asia/Tokyo'];
const PRIMARY_TFS: PrimaryTimeframe[] = ['5m', '15m', '1h', '4h', '1d'];
const MTF_STACK_LABELS: Record<PrimaryTimeframe, string> = {
  '5m': 'Lower 3m / Primary 5m / Higher 15m',
  '15m': 'Lower 5m / Primary 15m / Higher 1h',
  '1h': 'Lower 15m / Primary 1h / Higher 4h (Default)',
  '4h': 'Lower 1h / Primary 4h / Higher 1d',
  '1d': 'Lower 4h / Primary 1d / Higher 1w',
};
const INTERVAL_OPTIONS: Array<{ value: ScanIntervalSec; label: string }> = [
  { value: 60, label: '1 minute (60s default heartbeat)' },
  { value: 180, label: '3 minutes (180s)' },
  { value: 300, label: '5 minutes (300s)' },
  { value: 900, label: '15 minutes (900s)' },
];
const STRUCTURE_MODE_OPTIONS: Array<{ value: StructureConfirmationMode; label: string }> = [
  { value: 'RETEST_PREFERRED', label: 'Retest Preferred (BOS/CHOCH + retest bonus)' },
  { value: 'RETEST_REQUIRED', label: 'Retest Required (strict breakout + retest + reclaim/reject)' },
  { value: 'BOS_OR_CHOCH', label: 'BOS or CHOCH Confirmed (closed candles)' },
  { value: 'BOS_ONLY', label: 'BOS Only (strict trend-continuation break)' },
];
const SIGNAL_ALERT_EVENT_LABELS: Record<SignalAlertEventType, string> = {
  NEW_LONG_SIGNAL: 'New LONG research signal',
  NEW_SHORT_SIGNAL: 'New SHORT research signal',
  ENTRY_TRIGGER_OBSERVED: 'Entry trigger observed',
  TARGET_OBSERVED: 'Target observed (T1 / T2 / T3)',
  STOP_LOSS_OBSERVED: 'Stop loss observed',
  SIGNAL_INVALIDATED: 'Signal invalidated',
  SIGNAL_EXPIRED: 'Signal expired',
  SCANNER_FAILURE: 'Scanner failure',
  DATA_QUALITY_FAILURE: 'Data-quality failure',
  PERFORMANCE_DIGEST: 'Performance digest summary card',
};
const ALERT_TYPE_LABELS: Record<AlertType, string> = {
  NEW_RESEARCH_CANDIDATE: 'New research candidate',
  MTF_ALIGNMENT: 'MTF alignment',
  LIQUIDITY_FILTER_PASSED: 'Liquidity filter passed',
  FUNDING_FILTER_BLOCKED: 'Funding filter blocked',
  INDEPENDENT_VERIFICATION_PASSED: 'Independent verification passed',
  CANDIDATE_INVALIDATED: 'Candidate invalidated',
  RESEARCH_SETUP_CHANGED: 'Research setup changed',
};

export const SettingsPage: React.FC<SettingsPageProps> = ({ settings, onSave }) => {
  const [activeTab, setActiveTab] = useState<'SIGNAL_ENGINE' | 'WORKSPACE'>('SIGNAL_ENGINE');
  const { user, authReady, signingIn, cloudStatus, lastCloudSyncAt, signInWithGoogle, signOutCloud } =
    useFirebaseAuth();
  const {
    watchlist,
    journal,
    paperTrades,
    cloudSignals,
    cloudNotifications,
    lastSyncSummary,
    syncCloudNow,
  } = useAppState();

  // Workspace settings state
  const [draft, setDraft] = useState<UserSettings>(settings);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const [testingApi, setTestingApi] = useState(false);
  const [apiTestResult, setApiTestResult] = useState<{ ok: boolean; message: string } | null>(null);

  // Automated Signal Engine (server-persisted + cloud-backed) config state
  const [storedSignalCfg, setStoredSignalCfg] = useState<StoredAutoSignalConfig | null>(null);
  const [signalDraft, setSignalDraft] = useState<AutoSignalConfig | null>(null);
  const [signalLoading, setSignalLoading] = useState(false);
  const [signalSaving, setSignalSaving] = useState(false);
  const [signalSavedMsg, setSignalSavedMsg] = useState<string | null>(null);
  const [signalError, setSignalError] = useState<string | null>(null);
  const [newWatchlistCoin, setNewWatchlistCoin] = useState('');
  const [confirmSignalReset, setConfirmSignalReset] = useState(false);

  useEffect(() => {
    setDraft(settings);
  }, [settings]);

  const loadSignalConfig = async () => {
    setSignalLoading(true);
    setSignalError(null);
    try {
      const res = await api.getSignalConfig(settings.apiBaseUrl);
      setStoredSignalCfg(res);
      setSignalDraft(res.config);
    } catch (e: unknown) {
      setSignalError(e instanceof Error ? e.message : 'Failed to load automated signal configuration');
    } finally {
      setSignalLoading(false);
    }
  };

  useEffect(() => {
    loadSignalConfig();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleSaveSignalConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!signalDraft) return;
    setSignalSaving(true);
    setSignalError(null);
    setSignalSavedMsg(null);
    try {
      const updated = await api.saveSignalConfig(settings.apiBaseUrl, signalDraft);
      if (user?.uid) {
        void saveCloudAutoSignalConfig(user.uid, updated).catch(() => {});
      }
      setStoredSignalCfg(updated);
      setSignalDraft(updated.config);
      setSignalSavedMsg(
        `Automated Signal Engine configuration saved${user ? ' to server & cloud' : ' to server'} (v${updated.configVersion} · hash ${updated.configHash}).`
      );
      setTimeout(() => setSignalSavedMsg(null), 4000);
    } catch (err: unknown) {
      setSignalError(err instanceof Error ? err.message : 'Failed to save configuration');
    } finally {
      setSignalSaving(false);
    }
  };

  const handleResetSignalConfig = async () => {
    setConfirmSignalReset(false);
    setSignalSaving(true);
    setSignalError(null);
    try {
      const reset = await api.resetSignalConfig(settings.apiBaseUrl);
      if (user?.uid) {
        void saveCloudAutoSignalConfig(user.uid, reset).catch(() => {});
      }
      setStoredSignalCfg(reset);
      setSignalDraft(reset.config);
      setSignalSavedMsg(`Restored default signal engine configuration (v${reset.configVersion} · ${reset.configHash}).`);
      setTimeout(() => setSignalSavedMsg(null), 4000);
    } catch (err: unknown) {
      setSignalError(err instanceof Error ? err.message : 'Failed to reset signal configuration');
    } finally {
      setSignalSaving(false);
    }
  };

  const handleAddWatchlistCoin = () => {
    if (!signalDraft) return;
    const sym = newWatchlistCoin.toUpperCase().trim().replace(/[^A-Z0-9]/g, '');
    if (sym.length < 2 || sym.length > 15) return;
    if (signalDraft.scanning.majorWatchlist.includes(sym)) {
      setNewWatchlistCoin('');
      return;
    }
    setSignalDraft((prev) =>
      prev
        ? {
            ...prev,
            scanning: { ...prev.scanning, majorWatchlist: [...prev.scanning.majorWatchlist, sym] },
          }
        : prev
    );
    setNewWatchlistCoin('');
  };

  const handleRemoveWatchlistCoin = (sym: string) => {
    setSignalDraft((prev) =>
      prev
        ? {
            ...prev,
            scanning: {
              ...prev.scanning,
              majorWatchlist: prev.scanning.majorWatchlist.filter((c) => c !== sym),
            },
          }
        : prev
    );
  };

  const toggleSignalExchange = (ex: ExchangeId) => {
    setSignalDraft((prev) => {
      if (!prev) return prev;
      const exists = prev.scanning.selectedExchanges.includes(ex);
      if (exists && prev.scanning.selectedExchanges.length <= 1) return prev;
      const nextExchanges = exists
        ? prev.scanning.selectedExchanges.filter((item) => item !== ex)
        : [...prev.scanning.selectedExchanges, ex];
      const nextMinListings = Math.min(prev.scanning.minExchangeListings, nextExchanges.length);
      return {
        ...prev,
        scanning: {
          ...prev.scanning,
          selectedExchanges: nextExchanges,
          minExchangeListings: nextMinListings,
        },
      };
    });
  };

  const handleTestApi = async () => {
    setTestingApi(true);
    setApiTestResult(null);
    const start = performance.now();
    try {
      const res = await api.getSystemStatus(draft.apiBaseUrl);
      const ms = Math.round(performance.now() - start);
      setApiTestResult({
        ok: true,
        message: `Connected to ${res.service} (${ms} ms · UTC ${res.serverUtcTime})`,
      });
    } catch (err: unknown) {
      setApiTestResult({
        ok: false,
        message: err instanceof Error ? err.message : 'Unable to reach API endpoint',
      });
    } finally {
      setTestingApi(false);
    }
  };

  const handleSaveWorkspace = (e: React.FormEvent) => {
    e.preventDefault();
    if (draft.minMarketCapUsd > draft.maxMarketCapUsd) {
      setError('Minimum market cap cannot exceed maximum market cap.');
      return;
    }
    if (draft.riskRewardReference < 1 || draft.riskRewardReference > 5) {
      setError('Risk-reward reference must be between 1 and 5.');
      return;
    }
    setError(null);
    onSave(draft);
    setSavedMsg('Workspace settings saved to browser-local storage.');
    setTimeout(() => setSavedMsg(null), 3000);
  };

  return (
    <div className="space-y-5">
      <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold text-slate-100">Platform &amp; Automated Signal Engine Settings</h1>
          <p className="text-xs text-slate-400 mt-0.5">
            Configure validated signal strategy parameters (scanning, 10-condition strategy rules, execution-quality filters, risk &amp; notifications) and cross-device cloud sync preferences.
          </p>
        </div>
        <div className="flex items-center gap-2 text-xs">
          <div className="inline-flex bg-[#080E1A] border border-[#1E2E4A] rounded p-0.5">
            <button
              type="button"
              onClick={() => setActiveTab('SIGNAL_ENGINE')}
              className={`px-3 py-1.5 rounded cursor-pointer inline-flex items-center gap-1.5 ${
                activeTab === 'SIGNAL_ENGINE'
                  ? 'bg-teal-600 text-slate-950 font-semibold'
                  : 'text-slate-400 hover:text-slate-100'
              }`}
            >
              <Sliders className="w-3.5 h-3.5" />
              Automated Signal Config
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('WORKSPACE')}
              className={`px-3 py-1.5 rounded cursor-pointer ${
                activeTab === 'WORKSPACE'
                  ? 'bg-teal-600 text-slate-950 font-semibold'
                  : 'text-slate-400 hover:text-slate-100'
              }`}
            >
              Workspace Preferences
            </button>
          </div>
        </div>
      </div>

      {/* ALWAYS-ON CLOUD DATABASE & CROSS-DEVICE SYNC PANEL */}
      <section className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 flex flex-wrap items-center justify-between gap-4">
        <div className="space-y-1 min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            {cloudStatus === 'offline' || cloudStatus === 'error' ? (
              <CloudOff className="w-4 h-4 text-rose-400 shrink-0" />
            ) : (
              <Cloud className="w-4 h-4 text-teal-400 shrink-0" />
            )}
            <h2 className="text-sm font-semibold text-slate-100">Always-On Cloud Database &amp; Cross-Device Sync</h2>
            <StatusBadge
              label={
                user
                  ? cloudStatus === 'synced'
                    ? 'CLOUD SYNCED'
                    : cloudStatus === 'syncing'
                      ? 'SYNCING'
                      : cloudStatus === 'offline'
                        ? 'OFFLINE'
                        : 'SYNC READY'
                  : 'LOCAL ONLY'
              }
              tone={
                user
                  ? cloudStatus === 'error' || cloudStatus === 'offline'
                    ? 'fail'
                    : cloudStatus === 'syncing'
                      ? 'warn'
                      : 'pass'
                  : 'neutral'
              }
            />
          </div>
          {user ? (
            <p className="text-xs text-slate-300">
              Signed in as <span className="font-medium text-teal-300">{user.displayName ?? user.email}</span>
              {user.email ? ` (${user.email})` : ''} · Cloud records:{' '}
              <span className="font-mono text-slate-200">
                {cloudSignals.length} signals · {cloudNotifications.length} alerts · {watchlist.length} watchlist · {journal.length} journal · {paperTrades.length} paper trades
              </span>
              {lastCloudSyncAt ? ` · Last sync ${formatTimestamp(lastCloudSyncAt, settings.timezone)}` : ''}
              {lastSyncSummary ? ` · ${lastSyncSummary}` : ''}
            </p>
          ) : (
            <p className="text-xs text-slate-400">
              Sign in with Google to permanently sync automated signals, Telegram alert history, paper trades, watchlists, and research journals to Cloud Firestore across devices and server restarts.
            </p>
          )}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {user ? (
            <>
              <button
                type="button"
                onClick={() => void syncCloudNow()}
                disabled={cloudStatus === 'syncing'}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-[#132038] hover:bg-[#1C2E52] disabled:opacity-50 border border-[#243656] text-teal-300 rounded cursor-pointer whitespace-nowrap shrink-0"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${cloudStatus === 'syncing' ? 'animate-spin' : ''}`} />
                <span>{cloudStatus === 'syncing' ? 'Syncing...' : 'Sync Now'}</span>
              </button>
              <button
                type="button"
                onClick={() => void signOutCloud()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-[#132038] hover:bg-[#1C2E52] border border-[#243656] text-slate-300 rounded cursor-pointer whitespace-nowrap shrink-0"
              >
                <LogOut className="w-3.5 h-3.5" />
                <span>Sign Out</span>
              </button>
            </>
          ) : (
            <button
              type="button"
              disabled={!authReady || signingIn}
              onClick={() => void signInWithGoogle()}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold bg-teal-600 hover:bg-teal-500 disabled:opacity-50 text-slate-950 rounded cursor-pointer whitespace-nowrap shrink-0"
            >
              <LogIn className="w-3.5 h-3.5" />
              <span>{signingIn ? 'Signing In...' : 'Sign in with Google'}</span>
            </button>
          )}
        </div>
      </section>

      {/* TAB 1: SERVER-PERSISTED AUTOMATED SIGNAL ENGINE CONFIG (PHASE B) */}
      {activeTab === 'SIGNAL_ENGINE' && (
        <div className="space-y-5">
          <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3.5 flex flex-wrap items-center justify-between gap-3 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <StatusBadge label="SERVER PERSISTENT" tone="pass" />
              <StatusBadge label="EXECUTION DISABLED" tone="pass" />
              {storedSignalCfg && (
                <span className="font-mono text-slate-300">
                  v{storedSignalCfg.configVersion} · hash{' '}
                  <span className="text-teal-300">{storedSignalCfg.configHash}</span> · updated{' '}
                  {formatTimestamp(storedSignalCfg.updatedAt, settings.timezone)}
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={() => setConfirmSignalReset(true)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs bg-[#132038] hover:bg-[#1C2E52] border border-[#243656] text-slate-300 rounded cursor-pointer"
            >
              <RotateCcw className="w-3.5 h-3.5" /> Reset Signal Defaults
            </button>
          </div>

          {signalError && (
            <div className="bg-rose-950/40 border border-rose-500/40 text-rose-200 rounded p-3 text-xs">
              {signalError}
            </div>
          )}
          {signalSavedMsg && (
            <div className="bg-emerald-950/35 border border-emerald-500/40 text-emerald-200 rounded p-3 text-xs">
              {signalSavedMsg}
            </div>
          )}

          {signalLoading || !signalDraft ? (
            <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-8 text-center text-xs text-slate-400">
              Loading server-persisted Automated Signal Engine configuration...
            </div>
          ) : (
            <form onSubmit={handleSaveSignalConfig} className="space-y-5 text-xs">
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
                {/* 1. Scanning & Universe Profiles */}
                <section className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 space-y-3">
                  <div className="flex items-center justify-between border-b border-[#1A2844] pb-2">
                    <h2 className="text-sm font-semibold text-slate-100">1. Scanning &amp; Coin Universe</h2>
                    <label className="inline-flex items-center gap-2 text-slate-200 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={signalDraft.scanning.enabled}
                        onChange={(e) =>
                          setSignalDraft((p) =>
                            p ? { ...p, scanning: { ...p.scanning, enabled: e.target.checked } } : p
                          )
                        }
                        className="accent-teal-500"
                      />
                      <span>Scanner Enabled</span>
                    </label>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="block text-slate-400 mb-1">Scan Interval Heartbeat</label>
                      <select
                        value={signalDraft.scanning.intervalSec}
                        onChange={(e) =>
                          setSignalDraft((p) =>
                            p
                              ? {
                                  ...p,
                                  scanning: { ...p.scanning, intervalSec: Number(e.target.value) as ScanIntervalSec },
                                }
                              : p
                          )
                        }
                        className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100"
                      >
                        {INTERVAL_OPTIONS.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="block text-slate-400 mb-1">Scanning Profile</label>
                      <select
                        value={signalDraft.scanning.profile}
                        onChange={(e) =>
                          setSignalDraft((p) =>
                            p ? { ...p, scanning: { ...p.scanning, profile: e.target.value as ScanProfileMode } } : p
                          )
                        }
                        className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100"
                      >
                        <option value="ALL">All 3 Profiles (Major + Mid-Cap + Micro-Cap)</option>
                        <option value="MAJOR_COINS">Profile A: Major Coins Only</option>
                        <option value="MID_CAP">Profile B: Mid-Cap ($50M–$500M) Only</option>
                        <option value="MICRO_CAP">Profile C: Micro-Cap ($1M–$50M) Only</option>
                        <option value="BOTH">Legacy: Major + Small-Cap</option>
                        <option value="SMALL_CAP_FUTURES">Legacy: Small-Cap ($1M–$50M)</option>
                      </select>
                    </div>
                    <div>
                      <label className="block text-slate-400 mb-1">Primary Timeframe</label>
                      <select
                        value={signalDraft.scanning.primaryTimeframe}
                        onChange={(e) =>
                          setSignalDraft((p) =>
                            p
                              ? {
                                  ...p,
                                  scanning: { ...p.scanning, primaryTimeframe: e.target.value as PrimaryTimeframe },
                                }
                              : p
                          )
                        }
                        className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100"
                      >
                        {PRIMARY_TFS.map((tf) => (
                          <option key={tf} value={tf}>
                            {tf}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="block text-slate-400 mb-1">MTF Confirmation Stack</label>
                      <div className="px-2.5 py-1.5 bg-[#080E1A] border border-[#1A2844] rounded text-teal-300 font-mono text-[11px] truncate">
                        {MTF_STACK_LABELS[signalDraft.scanning.primaryTimeframe]}
                      </div>
                    </div>
                  </div>

                  {/* Selected Exchanges */}
                  <div>
                    <div className="text-slate-400 mb-1.5">Selected Exchanges (Min Listings: {signalDraft.scanning.minExchangeListings}/{signalDraft.scanning.selectedExchanges.length})</div>
                    <div className="flex flex-wrap gap-2">
                      {SUPPORTED_EXCHANGES.map((ex) => {
                        const checked = signalDraft.scanning.selectedExchanges.includes(ex);
                        return (
                          <label
                            key={ex}
                            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded border cursor-pointer ${
                              checked
                                ? 'bg-teal-500/10 border-teal-500/40 text-teal-300'
                                : 'bg-[#080E1A] border-[#1E2E4A] text-slate-500'
                            }`}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => toggleSignalExchange(ex)}
                              className="accent-teal-500"
                            />
                            <span className="uppercase font-medium">{ex}</span>
                          </label>
                        );
                      })}
                    </div>
                  </div>

                  {/* Profile A: Major Coins Watchlist */}
                  <div>
                    <label className="block text-slate-400 mb-1">Profile A: Major Coins Watchlist</label>
                    <div className="flex flex-wrap gap-1.5 mb-2">
                      {signalDraft.scanning.majorWatchlist.map((coin) => (
                        <span
                          key={coin}
                          className="inline-flex items-center gap-1 px-2 py-0.5 bg-[#132038] border border-[#243656] rounded text-slate-200 font-mono"
                        >
                          {coin}
                          <button
                            type="button"
                            onClick={() => handleRemoveWatchlistCoin(coin)}
                            className="text-slate-400 hover:text-rose-400 cursor-pointer"
                            aria-label={`Remove ${coin}`}
                          >
                            <X className="w-3 h-3" />
                          </button>
                        </span>
                      ))}
                    </div>
                    <div className="flex gap-2">
                      <input
                        type="text"
                        value={newWatchlistCoin}
                        onChange={(e) => setNewWatchlistCoin(e.target.value.toUpperCase())}
                        placeholder="Add ticker (e.g. AVAX)"
                        className="flex-1 px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 font-mono"
                      />
                      <button
                        type="button"
                        onClick={handleAddWatchlistCoin}
                        className="inline-flex items-center gap-1 px-3 py-1.5 bg-[#132038] hover:bg-[#1C2E52] border border-[#243656] text-teal-300 rounded cursor-pointer"
                      >
                        <Plus className="w-3.5 h-3.5" /> Add
                      </button>
                    </div>
                  </div>

                  {/* Profile B: Small-Cap Bounds */}
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 pt-1">
                    <div>
                      <label className="block text-slate-400 mb-1">Min MCap ($)</label>
                      <input
                        type="number"
                        min={0}
                        value={signalDraft.scanning.minMarketCapUsd}
                        onChange={(e) =>
                          setSignalDraft((p) =>
                            p ? { ...p, scanning: { ...p.scanning, minMarketCapUsd: Number(e.target.value) } } : p
                          )
                        }
                        className="w-full px-2 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                      />
                    </div>
                    <div>
                      <label className="block text-slate-400 mb-1">Max MCap ($)</label>
                      <input
                        type="number"
                        min={100000}
                        value={signalDraft.scanning.maxMarketCapUsd}
                        onChange={(e) =>
                          setSignalDraft((p) =>
                            p ? { ...p, scanning: { ...p.scanning, maxMarketCapUsd: Number(e.target.value) } } : p
                          )
                        }
                        className="w-full px-2 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                      />
                    </div>
                    <div>
                      <label className="block text-slate-400 mb-1">Min Listings</label>
                      <input
                        type="number"
                        min={1}
                        max={signalDraft.scanning.selectedExchanges.length}
                        value={signalDraft.scanning.minExchangeListings}
                        onChange={(e) =>
                          setSignalDraft((p) =>
                            p ? { ...p, scanning: { ...p.scanning, minExchangeListings: Number(e.target.value) } } : p
                          )
                        }
                        className="w-full px-2 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                      />
                    </div>
                    <div>
                      <label className="block text-slate-400 mb-1">Max/Scan (1–60)</label>
                      <input
                        type="number"
                        min={1}
                        max={60}
                        value={signalDraft.scanning.maxAssetsPerScan}
                        onChange={(e) =>
                          setSignalDraft((p) =>
                            p ? { ...p, scanning: { ...p.scanning, maxAssetsPerScan: Number(e.target.value) } } : p
                          )
                        }
                        className="w-full px-2 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                      />
                    </div>
                  </div>

                  {/* Per-Profile Fair Rotation Quotas & Capacity */}
                  <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5 pt-1">
                    <div>
                      <label className="block text-slate-400 mb-1">Major Quota</label>
                      <input
                        type="number"
                        min={0}
                        max={30}
                        value={signalDraft.scanning.profileQuotas?.major ?? 5}
                        onChange={(e) =>
                          setSignalDraft((p) =>
                            p
                              ? {
                                  ...p,
                                  scanning: {
                                    ...p.scanning,
                                    profileQuotas: {
                                      major: Number(e.target.value),
                                      midCap: p.scanning.profileQuotas?.midCap ?? 7,
                                      microCap: p.scanning.profileQuotas?.microCap ?? 6,
                                    },
                                  },
                                }
                              : p
                          )
                        }
                        className="w-full px-2 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                      />
                    </div>
                    <div>
                      <label className="block text-slate-400 mb-1">Mid-Cap Quota</label>
                      <input
                        type="number"
                        min={0}
                        max={30}
                        value={signalDraft.scanning.profileQuotas?.midCap ?? 7}
                        onChange={(e) =>
                          setSignalDraft((p) =>
                            p
                              ? {
                                  ...p,
                                  scanning: {
                                    ...p.scanning,
                                    profileQuotas: {
                                      major: p.scanning.profileQuotas?.major ?? 5,
                                      midCap: Number(e.target.value),
                                      microCap: p.scanning.profileQuotas?.microCap ?? 6,
                                    },
                                  },
                                }
                              : p
                          )
                        }
                        className="w-full px-2 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                      />
                    </div>
                    <div>
                      <label className="block text-slate-400 mb-1">Micro-Cap Quota</label>
                      <input
                        type="number"
                        min={0}
                        max={30}
                        value={signalDraft.scanning.profileQuotas?.microCap ?? 6}
                        onChange={(e) =>
                          setSignalDraft((p) =>
                            p
                              ? {
                                  ...p,
                                  scanning: {
                                    ...p.scanning,
                                    profileQuotas: {
                                      major: p.scanning.profileQuotas?.major ?? 5,
                                      midCap: p.scanning.profileQuotas?.midCap ?? 7,
                                      microCap: Number(e.target.value),
                                    },
                                  },
                                }
                              : p
                          )
                        }
                        className="w-full px-2 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                      />
                    </div>
                    <div>
                      <label className="block text-slate-400 mb-1">Concurrency (1–6)</label>
                      <input
                        type="number"
                        min={1}
                        max={6}
                        value={signalDraft.scanning.evaluationConcurrency ?? 3}
                        onChange={(e) =>
                          setSignalDraft((p) =>
                            p
                              ? {
                                  ...p,
                                  scanning: { ...p.scanning, evaluationConcurrency: Number(e.target.value) },
                                }
                              : p
                          )
                        }
                        className="w-full px-2 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                      />
                    </div>
                    <div>
                      <label className="block text-slate-400 mb-1">CG Pages (1–10)</label>
                      <input
                        type="number"
                        min={1}
                        max={10}
                        value={signalDraft.scanning.coingeckoPages ?? 6}
                        onChange={(e) =>
                          setSignalDraft((p) =>
                            p ? { ...p, scanning: { ...p.scanning, coingeckoPages: Number(e.target.value) } } : p
                          )
                        }
                        className="w-full px-2 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                      />
                    </div>
                  </div>
                </section>

                {/* 2. Strategy Rules (10-Condition Engine) */}
                <section className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 space-y-3">
                  <h2 className="text-sm font-semibold text-slate-100 border-b border-[#1A2844] pb-2">
                    2. Explainable Strategy Rules (10-Condition LONG/SHORT)
                  </h2>

                  <div className="grid grid-cols-3 gap-3">
                    <div>
                      <label className="block text-slate-400 mb-1">EMA Fast</label>
                      <input
                        type="number"
                        min={5}
                        max={100}
                        value={signalDraft.strategy.emaFast}
                        onChange={(e) =>
                          setSignalDraft((p) =>
                            p ? { ...p, strategy: { ...p.strategy, emaFast: Number(e.target.value) } } : p
                          )
                        }
                        className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                      />
                    </div>
                    <div>
                      <label className="block text-slate-400 mb-1">EMA Mid</label>
                      <input
                        type="number"
                        min={10}
                        max={200}
                        value={signalDraft.strategy.emaMid}
                        onChange={(e) =>
                          setSignalDraft((p) =>
                            p ? { ...p, strategy: { ...p.strategy, emaMid: Number(e.target.value) } } : p
                          )
                        }
                        className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                      />
                    </div>
                    <div>
                      <label className="block text-slate-400 mb-1">EMA Slow</label>
                      <input
                        type="number"
                        min={50}
                        max={400}
                        value={signalDraft.strategy.emaSlow}
                        onChange={(e) =>
                          setSignalDraft((p) =>
                            p ? { ...p, strategy: { ...p.strategy, emaSlow: Number(e.target.value) } } : p
                          )
                        }
                        className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                      />
                    </div>
                  </div>

                  <div className="bg-[#080E1A] border border-[#1A2844] rounded p-3 space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                      <span className="font-semibold text-slate-200">RSI (14) Pullback & Recovery Rules</span>
                      <span className="font-mono text-teal-300">LONG: dip &lt; {signalDraft.strategy.rsiLongMaxExclusive} then ≥ 50 · SHORT: rise &gt; {signalDraft.strategy.rsiShortMinExclusive} then ≤ 50</span>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      <div>
                        <label className="block text-slate-400 mb-1">LONG pullback level (RSI below)</label>
                        <input
                          type="number"
                          min={1}
                          max={99}
                          step={0.5}
                          value={signalDraft.strategy.rsiLongMaxExclusive}
                          onChange={(e) =>
                            setSignalDraft((p) =>
                              p ? { ...p, strategy: { ...p.strategy, rsiLongMaxExclusive: Number(e.target.value) } } : p
                            )
                          }
                          className="w-full px-2.5 py-1.5 bg-[#0C1425] border border-[#1E2E4A] rounded text-slate-100 tabular"
                        />
                        <div className="text-[10px] text-slate-500 mt-1">RSI must dip below this within the last 16 candles, then be back at 50+ and rising.</div>
                      </div>
                      <div>
                        <label className="block text-slate-400 mb-1">SHORT pullback level (RSI above)</label>
                        <input
                          type="number"
                          min={1}
                          max={99}
                          step={0.5}
                          value={signalDraft.strategy.rsiShortMinExclusive}
                          onChange={(e) =>
                            setSignalDraft((p) =>
                              p ? { ...p, strategy: { ...p.strategy, rsiShortMinExclusive: Number(e.target.value) } } : p
                            )
                          }
                          className="w-full px-2.5 py-1.5 bg-[#0C1425] border border-[#1E2E4A] rounded text-slate-100 tabular"
                        />
                        <div className="text-[10px] text-slate-500 mt-1">RSI must rise above this within the last 16 candles, then be back at 50 or lower and falling.</div>
                      </div>
                    </div>
                  </div>

                  <div className="grid grid-cols-3 gap-3">
                    <div>
                      <label className="block text-slate-400 mb-1">Min ADX</label>
                      <input
                        type="number"
                        min={5}
                        max={60}
                        value={signalDraft.strategy.minAdx}
                        onChange={(e) =>
                          setSignalDraft((p) =>
                            p ? { ...p, strategy: { ...p.strategy, minAdx: Number(e.target.value) } } : p
                          )
                        }
                        className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                      />
                    </div>
                    <div>
                      <label className="block text-slate-400 mb-1">Min Rel. Volume (x)</label>
                      <input
                        type="number"
                        step="0.1"
                        min={0.2}
                        max={10}
                        value={signalDraft.strategy.minRelativeVolume}
                        onChange={(e) =>
                          setSignalDraft((p) =>
                            p ? { ...p, strategy: { ...p.strategy, minRelativeVolume: Number(e.target.value) } } : p
                          )
                        }
                        className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                      />
                    </div>
                    <div>
                      <label className="block text-slate-400 mb-1">Min Confluence (of 6)</label>
                      <input
                        type="number"
                        min={2}
                        max={6}
                        value={signalDraft.strategy.minConfluenceFactors}
                        onChange={(e) =>
                          setSignalDraft((p) =>
                            p
                              ? { ...p, strategy: { ...p.strategy, minConfluenceFactors: Number(e.target.value) } }
                              : p
                          )
                        }
                        className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                      />
                    </div>
                  </div>

                  <div>
                    <label className="block text-slate-400 mb-1">Structure Confirmation Mode</label>
                    <select
                      value={signalDraft.strategy.structureConfirmationMode}
                      onChange={(e) =>
                        setSignalDraft((p) =>
                          p
                            ? {
                                ...p,
                                strategy: {
                                  ...p.strategy,
                                  structureConfirmationMode: e.target.value as StructureConfirmationMode,
                                },
                              }
                            : p
                        )
                      }
                      className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100"
                    >
                      {STRUCTURE_MODE_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </div>

                  {signalDraft.strategy.smc?.structuralExtension && (
                    <div>
                      <label className="block text-slate-400 mb-1">Late Signals (price already ran from structure)</label>
                      <select
                        value={signalDraft.strategy.smc.structuralExtension.mode}
                        onChange={(e) => {
                          const mode = e.target.value as 'WARN' | 'BLOCK';
                          setSignalDraft((p) =>
                            p?.strategy.smc?.structuralExtension
                              ? {
                                  ...p,
                                  strategy: {
                                    ...p.strategy,
                                    smc: {
                                      ...p.strategy.smc,
                                      structuralExtension: { ...p.strategy.smc.structuralExtension, mode },
                                    },
                                  },
                                }
                              : p
                          );
                        }}
                        className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100"
                      >
                        <option value="WARN">Warn on the signal (Default)</option>
                        <option value="BLOCK">Block the signal</option>
                      </select>
                      <div className="text-[10px] text-slate-500 mt-1">
                        Late = more than {signalDraft.strategy.smc.structuralExtension.maxBreakoutAtr} ATR past the breakout level or{' '}
                        {signalDraft.strategy.smc.structuralExtension.maxSwingAtr} ATR from the protective swing.
                      </div>
                    </div>
                  )}

                  <div className="flex flex-wrap gap-4 pt-1">
                    <label className="flex items-center gap-2 text-slate-200 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={signalDraft.strategy.requireEmaSlope}
                        onChange={(e) =>
                          setSignalDraft((p) =>
                            p ? { ...p, strategy: { ...p.strategy, requireEmaSlope: e.target.checked } } : p
                          )
                        }
                        className="accent-teal-500"
                      />
                      Require EMA Slope Alignment
                    </label>
                    <label className="flex items-center gap-2 text-slate-200 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={signalDraft.strategy.requireMacdAlignment}
                        onChange={(e) =>
                          setSignalDraft((p) =>
                            p ? { ...p, strategy: { ...p.strategy, requireMacdAlignment: e.target.checked } } : p
                          )
                        }
                        className="accent-teal-500"
                      />
                      Require MACD Directional Alignment
                    </label>
                  </div>
                </section>

                {/* 3. Execution-Quality Research Thresholds */}
                <section className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 space-y-3">
                  <h2 className="text-sm font-semibold text-slate-100 border-b border-[#1A2844] pb-2">
                    3. Execution-Quality Research (Liquidity, Slippage &amp; Funding)
                  </h2>
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                    <div>
                      <label className="block text-slate-400 mb-1">Test Notional (USDT)</label>
                      <input
                        type="number"
                        min={10}
                        value={signalDraft.executionQuality.testNotionalUsdt}
                        onChange={(e) =>
                          setSignalDraft((p) =>
                            p
                              ? {
                                  ...p,
                                  executionQuality: { ...p.executionQuality, testNotionalUsdt: Number(e.target.value) },
                                }
                              : p
                          )
                        }
                        className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                      />
                    </div>
                    <div>
                      <label className="block text-slate-400 mb-1">Max Spread (bps)</label>
                      <input
                        type="number"
                        step="0.5"
                        min={0.5}
                        value={signalDraft.executionQuality.maxSpreadBps}
                        onChange={(e) =>
                          setSignalDraft((p) =>
                            p
                              ? {
                                  ...p,
                                  executionQuality: { ...p.executionQuality, maxSpreadBps: Number(e.target.value) },
                                }
                              : p
                          )
                        }
                        className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                      />
                    </div>
                    <div>
                      <label className="block text-slate-400 mb-1">Max Slippage (bps)</label>
                      <input
                        type="number"
                        step="0.5"
                        min={0.5}
                        value={signalDraft.executionQuality.maxSlippageBps}
                        onChange={(e) =>
                          setSignalDraft((p) =>
                            p
                              ? {
                                  ...p,
                                  executionQuality: { ...p.executionQuality, maxSlippageBps: Number(e.target.value) },
                                }
                              : p
                          )
                        }
                        className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                      />
                    </div>
                    <div>
                      <label className="block text-slate-400 mb-1">Min Visible Depth ($)</label>
                      <input
                        type="number"
                        min={100}
                        value={signalDraft.executionQuality.minVisibleDepthUsdt}
                        onChange={(e) =>
                          setSignalDraft((p) =>
                            p
                              ? {
                                  ...p,
                                  executionQuality: {
                                    ...p.executionQuality,
                                    minVisibleDepthUsdt: Number(e.target.value),
                                  },
                                }
                              : p
                          )
                        }
                        className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                      />
                    </div>
                    <div>
                      <label className="block text-slate-400 mb-1">Max Book Age (sec)</label>
                      <input
                        type="number"
                        min={1}
                        max={60}
                        value={signalDraft.executionQuality.maxOrderBookAgeSec}
                        onChange={(e) =>
                          setSignalDraft((p) =>
                            p
                              ? {
                                  ...p,
                                  executionQuality: {
                                    ...p.executionQuality,
                                    maxOrderBookAgeSec: Number(e.target.value),
                                  },
                                }
                              : p
                          )
                        }
                        className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                      />
                    </div>
                    <div>
                      <label className="block text-slate-400 mb-1">Max Adv. Funding (bps)</label>
                      <input
                        type="number"
                        step="0.5"
                        min={0.5}
                        value={signalDraft.executionQuality.maxAdverseFundingBps}
                        onChange={(e) =>
                          setSignalDraft((p) =>
                            p
                              ? {
                                  ...p,
                                  executionQuality: {
                                    ...p.executionQuality,
                                    maxAdverseFundingBps: Number(e.target.value),
                                  },
                                }
                              : p
                          )
                        }
                        className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                      />
                    </div>
                  </div>
                </section>

                {/* 4. Risk, Cooldowns & Notifications */}
                <section className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 space-y-3">
                  <h2 className="text-sm font-semibold text-slate-100 border-b border-[#1A2844] pb-2">
                    4. Risk Geometry, Lifecycle &amp; Notifications
                  </h2>
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                    <div>
                      <label className="block text-slate-400 mb-1">Min R:R (1:1–1:5)</label>
                      <input
                        type="number"
                        step="0.5"
                        min={1}
                        max={5}
                        value={signalDraft.risk.minRiskReward}
                        onChange={(e) =>
                          setSignalDraft((p) =>
                            p ? { ...p, risk: { ...p.risk, minRiskReward: Number(e.target.value) } } : p
                          )
                        }
                        className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                      />
                    </div>
                    <div>
                      <label className="block text-slate-400 mb-1">Max Entry Dev (%)</label>
                      <input
                        type="number"
                        step="0.05"
                        min={0.05}
                        max={5}
                        value={signalDraft.risk.maxEntryDeviationPct}
                        onChange={(e) =>
                          setSignalDraft((p) =>
                            p ? { ...p, risk: { ...p.risk, maxEntryDeviationPct: Number(e.target.value) } } : p
                          )
                        }
                        className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                      />
                    </div>
                    <div>
                      <label className="block text-slate-400 mb-1">Max Stop Dist (%)</label>
                      <input
                        type="number"
                        step="0.5"
                        min={0.2}
                        max={20}
                        value={signalDraft.risk.maxStopDistancePct}
                        onChange={(e) =>
                          setSignalDraft((p) =>
                            p ? { ...p, risk: { ...p.risk, maxStopDistancePct: Number(e.target.value) } } : p
                          )
                        }
                        className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                      />
                    </div>
                    <div>
                      <label className="block text-slate-400 mb-1">Signal Expiry (min)</label>
                      <input
                        type="number"
                        min={15}
                        max={10080}
                        value={signalDraft.risk.signalExpiryMinutes}
                        onChange={(e) =>
                          setSignalDraft((p) =>
                            p ? { ...p, risk: { ...p.risk, signalExpiryMinutes: Number(e.target.value) } } : p
                          )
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
                        value={signalDraft.risk.cooldownMinutes}
                        onChange={(e) =>
                          setSignalDraft((p) =>
                            p ? { ...p, risk: { ...p.risk, cooldownMinutes: Number(e.target.value) } } : p
                          )
                        }
                        className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                      />
                    </div>
                  </div>

                  <div className="pt-2 border-t border-[#1A2844] space-y-2">
                    <div className="flex flex-wrap gap-4">
                      <label className="flex items-center gap-2 text-slate-200 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={signalDraft.notifications.telegramEnabled}
                          onChange={(e) =>
                            setSignalDraft((p) =>
                              p
                                ? {
                                    ...p,
                                    notifications: { ...p.notifications, telegramEnabled: e.target.checked },
                                  }
                                : p
                            )
                          }
                          className="accent-teal-500"
                        />
                        Enable Automated Telegram Signal Alerts (Server Secrets Only)
                      </label>
                      <label className="flex items-center gap-2 text-slate-200 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={signalDraft.notifications.duplicateSuppression}
                          onChange={(e) =>
                            setSignalDraft((p) =>
                              p
                                ? {
                                    ...p,
                                    notifications: { ...p.notifications, duplicateSuppression: e.target.checked },
                                  }
                                : p
                            )
                          }
                          className="accent-teal-500"
                        />
                        Duplicate Suppression
                      </label>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 pt-1">
                      {(Object.keys(SIGNAL_ALERT_EVENT_LABELS) as SignalAlertEventType[]).map((evKey) => (
                        <label key={evKey} className="flex items-center gap-2 text-slate-300 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={signalDraft.notifications.alertEvents[evKey]}
                            onChange={(e) =>
                              setSignalDraft((p) =>
                                p
                                  ? {
                                      ...p,
                                      notifications: {
                                        ...p.notifications,
                                        alertEvents: {
                                          ...p.notifications.alertEvents,
                                          [evKey]: e.target.checked,
                                        },
                                      },
                                    }
                                  : p
                              )
                            }
                            className="accent-teal-500"
                          />
                          {SIGNAL_ALERT_EVENT_LABELS[evKey]}
                        </label>
                      ))}
                    </div>
                  </div>
                </section>
              </div>

              <div className="flex justify-end">
                <button
                  type="submit"
                  disabled={signalSaving}
                  className="inline-flex items-center gap-1.5 px-5 py-2 bg-teal-600 hover:bg-teal-500 disabled:opacity-50 text-slate-950 font-semibold rounded cursor-pointer"
                >
                  <Save className="w-3.5 h-3.5" />
                  {signalSaving ? 'Validating & Saving...' : 'Save Automated Signal Config'}
                </button>
              </div>
            </form>
          )}
        </div>
      )}

      {/* TAB 2: EXISTING BROWSER-LOCAL WORKSPACE SETTINGS */}
      {activeTab === 'WORKSPACE' && (
        <div className="space-y-5">
          <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3.5 flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="text-slate-400">
              Browser-local display timezone, API endpoint override, and Analysis Lab defaults.
            </span>
            <button
              type="button"
              onClick={() => setConfirmReset(true)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs bg-[#132038] hover:bg-[#1C2E52] border border-[#243656] text-slate-300 rounded cursor-pointer"
            >
              <RotateCcw className="w-3.5 h-3.5" /> Reset Workspace Defaults
            </button>
          </div>

          {error && (
            <div className="bg-rose-950/40 border border-rose-500/40 text-rose-200 rounded p-3 text-xs">{error}</div>
          )}
          {savedMsg && (
            <div className="bg-emerald-950/35 border border-emerald-500/40 text-emerald-200 rounded p-3 text-xs">
              {savedMsg}
            </div>
          )}

          <form onSubmit={handleSaveWorkspace} className="space-y-5 text-xs">
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
              <section className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 space-y-3">
                <h2 className="text-sm font-semibold text-slate-100 border-b border-[#1A2844] pb-2">
                  API, Timezone &amp; Exchanges
                </h2>
                <div>
                  <label className="block text-slate-400 mb-1">API Base URL</label>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={draft.apiBaseUrl}
                      onChange={(e) => setDraft((p) => ({ ...p, apiBaseUrl: e.target.value }))}
                      className="flex-1 px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                    />
                    <button
                      type="button"
                      onClick={handleTestApi}
                      disabled={testingApi}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-[#132038] hover:bg-[#1C2E52] disabled:opacity-50 border border-[#243656] text-teal-300 rounded cursor-pointer whitespace-nowrap"
                    >
                      <Activity className="w-3.5 h-3.5" />
                      {testingApi ? 'Testing...' : 'Test Connection'}
                    </button>
                  </div>
                  {apiTestResult && (
                    <div className="mt-2 flex items-center gap-2 text-[11px]">
                      <StatusBadge label={apiTestResult.ok ? 'CONNECTED' : 'FAILED'} tone={apiTestResult.ok ? 'pass' : 'fail'} />
                      <span className={apiTestResult.ok ? 'text-emerald-300 tabular' : 'text-rose-300'}>
                        {apiTestResult.message}
                      </span>
                    </div>
                  )}
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-slate-400 mb-1">Display Timezone (Server UTC)</label>
                    <select
                      value={draft.timezone}
                      onChange={(e) => setDraft((p) => ({ ...p, timezone: e.target.value }))}
                      className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100"
                    >
                      {TIMEZONES.map((tz) => (
                        <option key={tz} value={tz}>
                          {tz}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-slate-400 mb-1">Default Primary Timeframe</label>
                    <select
                      value={draft.defaultTimeframe}
                      onChange={(e) => setDraft((p) => ({ ...p, defaultTimeframe: e.target.value as PrimaryTimeframe }))}
                      className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100"
                    >
                      {PRIMARY_TFS.map((tf) => (
                        <option key={tf} value={tf}>
                          {tf}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
                <div className="pt-2 space-y-1.5">
                  <div className="text-slate-400">Supported Public Market-Data Exchanges</div>
                  {SUPPORTED_EXCHANGES.map((ex) => (
                    <label key={ex} className="flex items-center gap-2 text-slate-200 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={draft.enabledExchanges[ex]}
                        onChange={(e) =>
                          setDraft((p) => ({
                            ...p,
                            enabledExchanges: { ...p.enabledExchanges, [ex]: e.target.checked },
                          }))
                        }
                        className="accent-teal-500"
                      />
                      {EXCHANGE_LABELS[ex]}
                    </label>
                  ))}
                </div>
              </section>

              <section className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 space-y-3">
                <h2 className="text-sm font-semibold text-slate-100 border-b border-[#1A2844] pb-2">
                  Legacy Manual Alert Preferences
                </h2>
                <div>
                  <label className="block text-slate-400 mb-1">Alert Duplicate Cooldown (seconds)</label>
                  <input
                    type="number"
                    min={10}
                    value={draft.alertCooldownSec}
                    onChange={(e) => setDraft((p) => ({ ...p, alertCooldownSec: Number(e.target.value) }))}
                    className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                  />
                </div>
                <div className="space-y-1.5 pt-1">
                  {(Object.keys(ALERT_TYPE_LABELS) as AlertType[]).map((key) => (
                    <label key={key} className="flex items-center gap-2 text-slate-200 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={draft.enabledAlertTypes[key]}
                        onChange={(e) =>
                          setDraft((p) => ({
                            ...p,
                            enabledAlertTypes: { ...p.enabledAlertTypes, [key]: e.target.checked },
                          }))
                        }
                        className="accent-teal-500"
                      />
                      {ALERT_TYPE_LABELS[key]}
                    </label>
                  ))}
                </div>
              </section>
            </div>

            <div className="flex justify-end">
              <button
                type="submit"
                className="inline-flex items-center gap-1.5 px-5 py-2 bg-teal-600 hover:bg-teal-500 text-slate-950 font-semibold rounded cursor-pointer"
              >
                <Save className="w-3.5 h-3.5" /> Save Workspace Preferences
              </button>
            </div>
          </form>
        </div>
      )}

      <ConfirmDialog
        open={confirmReset}
        title="Reset Workspace Preferences"
        message="Restore browser-local display timezone and Analysis Lab preferences to default values?"
        confirmLabel="Reset Defaults"
        destructive
        onCancel={() => setConfirmReset(false)}
        onConfirm={() => {
          setDraft(DEFAULT_USER_SETTINGS);
          onSave(DEFAULT_USER_SETTINGS);
          setConfirmReset(false);
        }}
      />

      <ConfirmDialog
        open={confirmSignalReset}
        title="Reset Automated Signal Engine Config"
        message="Restore all server-persisted Scanning, Strategy, Execution-Quality, Risk, and Notification settings to Master Defaults (1h primary, 60s heartbeat, BTC/ETH/XRP/SOL/BNB, $1M-$50M, 1:3 R:R)?"
        confirmLabel="Reset Signal Defaults"
        destructive
        onCancel={() => setConfirmSignalReset(false)}
        onConfirm={handleResetSignalConfig}
      />
    </div>
  );
};
