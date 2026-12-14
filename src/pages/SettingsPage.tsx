import React, { useState } from 'react';
import { Activity, RotateCcw, Save } from 'lucide-react';
import { ConfirmDialog } from '../components/ConfirmDialog.tsx';
import { StatusBadge } from '../components/StatusBadge.tsx';
import {
  EXCHANGE_LABELS,
  SUPPORTED_EXCHANGES,
  type AlertType,
  type PrimaryTimeframe,
  type UserSettings,
} from '../types/market.ts';
import { api } from '../utils/api.ts';
import { DEFAULT_USER_SETTINGS } from '../utils/storage.ts';

interface SettingsPageProps {
  settings: UserSettings;
  onSave: (next: UserSettings) => void;
}

const TIMEZONES = ['Asia/Kolkata', 'UTC', 'America/New_York', 'Europe/London', 'Asia/Singapore', 'Asia/Tokyo'];
const PRIMARY_TFS: PrimaryTimeframe[] = ['5m', '15m', '1h', '4h', '1d'];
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
  const [draft, setDraft] = useState<UserSettings>(settings);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const [testingApi, setTestingApi] = useState(false);
  const [apiTestResult, setApiTestResult] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);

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

  const handleSave = (e: React.FormEvent) => {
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
    setSavedMsg('Settings saved to browser-local storage.');
    setTimeout(() => setSavedMsg(null), 3000);
  };

  return (
    <div className="space-y-5">
      <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-lg font-semibold text-slate-100">Platform Settings</h1>
          <p className="text-xs text-slate-400 mt-0.5">
            Configure research thresholds, scanner defaults, liquidity/funding tolerances, and display timezone (server timestamps remain UTC). Stored in browser-local storage.
          </p>
        </div>
        <button
          type="button"
          onClick={() => setConfirmReset(true)}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs bg-[#132038] hover:bg-[#1C2E52] border border-[#243656] text-slate-300 rounded cursor-pointer"
        >
          <RotateCcw className="w-3.5 h-3.5" /> Reset Defaults
        </button>
      </div>

      {error && (
        <div className="bg-rose-950/40 border border-rose-500/40 text-rose-200 rounded p-3 text-xs">{error}</div>
      )}
      {savedMsg && (
        <div className="bg-emerald-950/35 border border-emerald-500/40 text-emerald-200 rounded p-3 text-xs">{savedMsg}</div>
      )}

      <form onSubmit={handleSave} className="space-y-5 text-xs">
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
          {/* Core & Exchanges */}
          <section className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 space-y-3">
            <h2 className="text-sm font-semibold text-slate-100 border-b border-[#1A2844] pb-2">
              API, Timezone & Exchanges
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
                  {TIMEZONES.map((tz) => <option key={tz} value={tz}>{tz}</option>)}
                </select>
              </div>
              <div>
                <label className="block text-slate-400 mb-1">Default Primary Timeframe</label>
                <select
                  value={draft.defaultTimeframe}
                  onChange={(e) => setDraft((p) => ({ ...p, defaultTimeframe: e.target.value as PrimaryTimeframe }))}
                  className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100"
                >
                  {PRIMARY_TFS.map((tf) => <option key={tf} value={tf}>{tf}</option>)}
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

          {/* Scanner & Risk */}
          <section className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 space-y-3">
            <h2 className="text-sm font-semibold text-slate-100 border-b border-[#1A2844] pb-2">
              Scanner Universe & Risk Reference
            </h2>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-slate-400 mb-1">Min Market Cap (USD)</label>
                <input
                  type="number"
                  min={0}
                  value={draft.minMarketCapUsd}
                  onChange={(e) => setDraft((p) => ({ ...p, minMarketCapUsd: Number(e.target.value) }))}
                  className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                />
              </div>
              <div>
                <label className="block text-slate-400 mb-1">Max Market Cap (USD)</label>
                <input
                  type="number"
                  min={100000}
                  value={draft.maxMarketCapUsd}
                  onChange={(e) => setDraft((p) => ({ ...p, maxMarketCapUsd: Number(e.target.value) }))}
                  className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                />
              </div>
              <div>
                <label className="block text-slate-400 mb-1">Min Exchange Listings (1–4)</label>
                <input
                  type="number"
                  min={1}
                  max={4}
                  value={draft.minExchangeListings}
                  onChange={(e) => setDraft((p) => ({ ...p, minExchangeListings: Number(e.target.value) }))}
                  className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                />
              </div>
              <div>
                <label className="block text-slate-400 mb-1">Risk-Reward Reference (1:1–1:5)</label>
                <input
                  type="number"
                  step="0.5"
                  min={1}
                  max={5}
                  value={draft.riskRewardReference}
                  onChange={(e) => setDraft((p) => ({ ...p, riskRewardReference: Number(e.target.value) }))}
                  className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                />
              </div>
            </div>
          </section>

          {/* Liquidity & Funding Thresholds */}
          <section className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 space-y-3">
            <h2 className="text-sm font-semibold text-slate-100 border-b border-[#1A2844] pb-2">
              Liquidity, Slippage & Funding Thresholds
            </h2>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-slate-400 mb-1">Test Notional (USDT)</label>
                <input
                  type="number"
                  min={10}
                  value={draft.testNotionalUsdt}
                  onChange={(e) => setDraft((p) => ({ ...p, testNotionalUsdt: Number(e.target.value) }))}
                  className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                />
              </div>
              <div>
                <label className="block text-slate-400 mb-1">Min Visible Depth (USDT)</label>
                <input
                  type="number"
                  min={100}
                  value={draft.minVisibleDepthUsdt}
                  onChange={(e) => setDraft((p) => ({ ...p, minVisibleDepthUsdt: Number(e.target.value) }))}
                  className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                />
              </div>
              <div>
                <label className="block text-slate-400 mb-1">Max Spread (bps)</label>
                <input
                  type="number"
                  step="0.5"
                  min={0.5}
                  value={draft.maxSpreadBps}
                  onChange={(e) => setDraft((p) => ({ ...p, maxSpreadBps: Number(e.target.value) }))}
                  className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                />
              </div>
              <div>
                <label className="block text-slate-400 mb-1">Max Slippage (bps)</label>
                <input
                  type="number"
                  step="0.5"
                  min={0.5}
                  value={draft.maxSlippageBps}
                  onChange={(e) => setDraft((p) => ({ ...p, maxSlippageBps: Number(e.target.value) }))}
                  className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                />
              </div>
              <div>
                <label className="block text-slate-400 mb-1">Max Order-Book Age (sec)</label>
                <input
                  type="number"
                  min={1}
                  max={60}
                  value={draft.maxOrderBookAgeSec}
                  onChange={(e) => setDraft((p) => ({ ...p, maxOrderBookAgeSec: Number(e.target.value) }))}
                  className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                />
              </div>
              <div>
                <label className="block text-slate-400 mb-1">Max Adverse Funding (bps/interval)</label>
                <input
                  type="number"
                  step="0.5"
                  min={0.5}
                  value={draft.maxAdverseFundingBps}
                  onChange={(e) => setDraft((p) => ({ ...p, maxAdverseFundingBps: Number(e.target.value) }))}
                  className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                />
              </div>
            </div>
          </section>

          {/* Notification Preferences */}
          <section className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 space-y-3">
            <h2 className="text-sm font-semibold text-slate-100 border-b border-[#1A2844] pb-2">
              Notification Preferences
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
            <Save className="w-3.5 h-3.5" /> Save Settings
          </button>
        </div>
      </form>

      <ConfirmDialog
        open={confirmReset}
        title="Reset Settings to Defaults"
        message="Restore all CTAQuantTrading thresholds, scanner bounds ($1M–$50M, 4/4 exchanges), and Asia/Kolkata timezone to default values?"
        confirmLabel="Reset Defaults"
        destructive
        onCancel={() => setConfirmReset(false)}
        onConfirm={() => {
          setDraft(DEFAULT_USER_SETTINGS);
          onSave(DEFAULT_USER_SETTINGS);
          setConfirmReset(false);
        }}
      />
    </div>
  );
};
