import React, { useEffect, useMemo, useState } from 'react';
import { Bell, Clock, RefreshCw, RotateCcw, Send, ShieldCheck } from 'lucide-react';
import type { NavSectionId } from '../components/Sidebar.tsx';
import { StatusBadge } from '../components/StatusBadge.tsx';
import { TelegramSignalScorecardWidget } from '../components/TelegramSignalScorecardWidget.tsx';
import { ActionButton, ErrorBanner, TerminalCard } from '../components/ui.tsx';
import {
  SUPPORTED_EXCHANGES,
  type ActiveCooldownInfo,
  type AlertRecord,
  type AlertType,
  type ExchangeId,
  type UserSettings,
} from '../types/market.ts';
import { api } from '../utils/api.ts';
import { formatTimestamp } from '../utils/format.ts';

interface AlertsPageProps {
  settings: UserSettings;
  onNavigate?: (section: NavSectionId) => void;
}

const ALERT_TYPES: Array<{ id: AlertType; label: string }> = [
  { id: 'NEW_RESEARCH_CANDIDATE', label: 'New research candidate' },
  { id: 'MTF_ALIGNMENT', label: 'MTF alignment' },
  { id: 'LIQUIDITY_FILTER_PASSED', label: 'Liquidity filter passed' },
  { id: 'FUNDING_FILTER_BLOCKED', label: 'Funding filter blocked' },
  { id: 'INDEPENDENT_VERIFICATION_PASSED', label: 'Independent verification passed' },
  { id: 'CANDIDATE_INVALIDATED', label: 'Candidate invalidated' },
  { id: 'RESEARCH_SETUP_CHANGED', label: 'Research setup changed' },
];

export const AlertsPage: React.FC<AlertsPageProps> = ({ settings, onNavigate }) => {
  const [telegramConfigured, setTelegramConfigured] = useState(false);
  const [history, setHistory] = useState<AlertRecord[]>([]);
  const [activeCooldowns, setActiveCooldowns] = useState<ActiveCooldownInfo[]>([]);
  const [alertType, setAlertType] = useState<AlertType>('NEW_RESEARCH_CANDIDATE');
  const [exchange, setExchange] = useState<ExchangeId>('bybit');
  const [symbol, setSymbol] = useState('BTCUSDT');
  const [summary, setSummary] = useState('MTF and data-quality check evaluated for research log verification.');
  const [cooldownSec, setCooldownSec] = useState<number>(settings.alertCooldownSec);
  const [deliverTelegram, setDeliverTelegram] = useState(false);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<string>('ALL');
  const [channelFilter, setChannelFilter] = useState<string>('ALL');
  const [verifyResult, setVerifyResult] = useState<{
    configured: boolean;
    verified: boolean;
    botUsername: string | null;
    chatIdMasked: string | null;
    checkedAt: string;
    error: string | null;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setCooldownSec(settings.alertCooldownSec);
  }, [settings.alertCooldownSec]);

  const loadAlerts = async () => {
    setRefreshing(true);
    try {
      const res = await api.getAlerts(settings.apiBaseUrl);
      setTelegramConfigured(res.telegramConfigured);
      setHistory(res.history);
      setActiveCooldowns(res.activeCooldowns ?? []);
      setError(null);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Failed to load alert history');
    } finally {
      setRefreshing(false);
    }
  };

  useEffect(() => {
    loadAlerts();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleDispatch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!symbol.trim() || !summary.trim()) {
      setError('Symbol and research summary are required.');
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await api.dispatchAlert(settings.apiBaseUrl, {
        type: alertType,
        canonicalAssetId: symbol.trim().toUpperCase().replace(/-?USDT(-SWAP)?$/, ''),
        exchange,
        exchangeSymbol: symbol.trim().toUpperCase(),
        summary: summary.trim(),
        cooldownSec: Math.min(Math.max(Number(cooldownSec) || settings.alertCooldownSec, 10), 86400),
        deliverTelegram,
      });
      setTelegramConfigured(res.telegramConfigured);
      setActiveCooldowns(res.activeCooldowns ?? []);
      setHistory((prev) => [res.record, ...prev]);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Alert dispatch failed');
    } finally {
      setLoading(false);
    }
  };

  const handleRetry = async (id: string) => {
    setRetryingId(id);
    setError(null);
    try {
      const res = await api.retryAlert(settings.apiBaseUrl, id);
      setTelegramConfigured(res.telegramConfigured);
      setActiveCooldowns(res.activeCooldowns ?? []);
      setHistory((prev) => prev.map((item) => (item.id === id ? res.record : item)));
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Alert retry failed');
    } finally {
      setRetryingId(null);
    }
  };

  const handleVerifyTelegram = async () => {
    setVerifying(true);
    setError(null);
    try {
      const res = await api.verifyTelegram(settings.apiBaseUrl);
      setVerifyResult(res);
      setTelegramConfigured(res.configured);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Telegram verification check failed');
    } finally {
      setVerifying(false);
    }
  };

  const filteredHistory = useMemo(() => {
    return history.filter((item) => {
      if (statusFilter !== 'ALL' && item.deliveryStatus !== statusFilter) return false;
      if (channelFilter !== 'ALL' && item.deliveryChannel !== channelFilter) return false;
      return true;
    });
  }, [history, statusFilter, channelFilter]);

  const counts = useMemo(() => {
    return {
      total: history.length,
      delivered: history.filter((a) => a.deliveryStatus === 'DELIVERED').length,
      logged: history.filter((a) => a.deliveryStatus === 'LOGGED').length,
      suppressed: history.filter((a) => a.deliveryStatus === 'SUPPRESSED_COOLDOWN').length,
      failed: history.filter((a) => a.deliveryStatus === 'FAILED').length,
    };
  }, [history]);

  return (
    <div className="space-y-5">
      <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold text-slate-100">Research Alerts & Server-Side Telegram Delivery</h1>
          <p className="text-xs text-slate-400 mt-0.5">
            Persistent alert audit log, duplicate suppression with per-instrument cooldowns, retry support, and server-side Telegram dispatch. Credentials live strictly in server environment variables (`TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`) and are never entered or stored in the browser.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <StatusBadge
            label={telegramConfigured ? 'TELEGRAM CREDENTIALS SET' : 'TELEGRAM DISABLED (NO CREDENTIALS)'}
            tone={telegramConfigured ? 'pass' : 'warn'}
          />
          <ActionButton variant="secondary" onClick={handleVerifyTelegram} loading={verifying}>
            {!verifying && <ShieldCheck className="w-3.5 h-3.5" />}
            Verify Server Credentials
          </ActionButton>
          <ActionButton variant="secondary" onClick={loadAlerts} loading={refreshing}>
            {!refreshing && <RefreshCw className="w-3.5 h-3.5" />}
            Refresh
          </ActionButton>
        </div>
      </div>

      {/* Live Telegram Signal Performance Scorecard */}
      <TelegramSignalScorecardWidget
        apiBaseUrl={settings.apiBaseUrl}
        compact
        onOpenScorecardPage={onNavigate ? () => onNavigate('telegram-scorecard') : undefined}
        onOpenSignalCenter={onNavigate ? () => onNavigate('signal-center') : undefined}
      />

      {/* Research-only compliance & server-side credential status */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 text-xs">
        <div className="lg:col-span-2 bg-[#0C1425] border border-[#1E2E4A] rounded p-4 space-y-2">
          <div className="flex items-center justify-between">
            <span className="font-semibold text-slate-200">Research-Only Compliance Guard</span>
            <StatusBadge label="EXECUTION DISABLED" tone="pass" />
          </div>
          <p className="text-slate-400 leading-relaxed">
            Every alert generated by CTAQuantTrading is automatically prefixed with{' '}
            <span className="text-slate-200 font-mono">
              [CTAQuantTrading RESEARCH ONLY — NOT A TRADE SIGNAL | NO GUARANTEED OUTCOMES]
            </span>{' '}
            and explicitly marks <span className="text-slate-200 font-mono">signal_approved=false, execution_enabled=false</span>.
            Promotional or guaranteed-outcome phrases are filtered server-side before delivery.
          </p>
          {verifyResult && (
            <div className="mt-2 pt-2 border-t border-[#1A2844] flex flex-wrap items-center gap-3">
              <StatusBadge
                label={verifyResult.verified ? 'TELEGRAM BOT VERIFIED' : verifyResult.configured ? 'VERIFICATION FAILED' : 'NOT CONFIGURED'}
                tone={verifyResult.verified ? 'pass' : 'warn'}
              />
              {verifyResult.botUsername && (
                <span className="text-teal-300 font-mono">@{verifyResult.botUsername}</span>
              )}
              {verifyResult.chatIdMasked && (
                <span className="text-slate-400 font-mono">Chat: {verifyResult.chatIdMasked}</span>
              )}
              {verifyResult.error && <span className="text-amber-300">{verifyResult.error}</span>}
              <span className="text-slate-500 tabular ml-auto">
                Checked: {formatTimestamp(verifyResult.checkedAt, settings.timezone)}
              </span>
            </div>
          )}
        </div>

        <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 grid grid-cols-2 gap-3">
          <div>
            <div className="text-slate-400 text-[11px]">Persisted History</div>
            <div className="text-lg font-semibold text-slate-100 tabular">{counts.total}</div>
          </div>
          <div>
            <div className="text-slate-400 text-[11px]">Active Cooldowns</div>
            <div className="text-lg font-semibold text-teal-300 tabular">{activeCooldowns.length}</div>
          </div>
          <div>
            <div className="text-slate-400 text-[11px]">Delivered / Logged</div>
            <div className="text-sm font-semibold text-emerald-300 tabular">
              {counts.delivered} / {counts.logged}
            </div>
          </div>
          <div>
            <div className="text-slate-400 text-[11px]">Suppressed / Failed</div>
            <div className="text-sm font-semibold text-amber-300 tabular">
              {counts.suppressed} / {counts.failed}
            </div>
          </div>
        </div>
      </div>

      {error && <ErrorBanner title="Alert Operation Error" message={error} />}

      {/* Dispatch Research Alert */}
      <TerminalCard
        title="Dispatch Research Alert & Test Cooldown Deduplication"
        subtitle="Persists all records to server storage (data/alerts-history.json)"
      >
        <form onSubmit={handleDispatch} className="grid grid-cols-1 md:grid-cols-5 gap-3 items-end text-xs">
          <div>
            <label className="block text-slate-400 mb-1">Alert Type</label>
            <select
              value={alertType}
              onChange={(e) => setAlertType(e.target.value as AlertType)}
              className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100"
            >
              {ALERT_TYPES.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.label}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-slate-400 mb-1">Exchange</label>
            <select
              value={exchange}
              onChange={(e) => setExchange(e.target.value as ExchangeId)}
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
              onChange={(e) => setSymbol(e.target.value.toUpperCase())}
              className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
            />
          </div>
          <div>
            <label className="block text-slate-400 mb-1">Cooldown (sec)</label>
            <input
              type="number"
              min={10}
              max={86400}
              value={cooldownSec}
              onChange={(e) => setCooldownSec(Number(e.target.value))}
              className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
            />
          </div>
          <label className="flex items-center gap-2 text-slate-300 cursor-pointer pb-1.5">
            <input
              type="checkbox"
              checked={deliverTelegram}
              onChange={(e) => setDeliverTelegram(e.target.checked)}
              className="accent-teal-500"
            />
            Attempt Telegram Delivery
          </label>
          <div className="md:col-span-4">
            <label className="block text-slate-400 mb-1">Research Context Summary</label>
            <input
              type="text"
              value={summary}
              onChange={(e) => setSummary(e.target.value)}
              className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100"
            />
          </div>
          <button
            type="submit"
            disabled={loading}
            className="inline-flex items-center justify-center gap-1.5 px-4 py-1.5 bg-teal-600 hover:bg-teal-500 disabled:opacity-50 text-slate-950 font-semibold rounded cursor-pointer"
          >
            <Send className="w-3.5 h-3.5" />
            {loading ? 'Dispatching...' : 'Dispatch Alert'}
          </button>
        </form>
        <div className="text-[11px] text-slate-500 mt-3 flex items-center gap-1.5">
          <Bell className="w-3.5 h-3.5 text-teal-400" />
          Dedupe key: <span className="font-mono text-slate-300">{`${alertType}:${exchange}:${symbol || 'SYMBOL'}`}</span>. Sending the same key twice inside the cooldown window records a <span className="text-amber-300">SUPPRESSED_COOLDOWN</span> audit entry.
        </div>
      </TerminalCard>

      {/* Active Cooldowns */}
      {activeCooldowns.length > 0 && (
        <TerminalCard
          title={`Active Duplicate-Suppression Cooldowns (${activeCooldowns.length})`}
          subtitle="Keys currently blocked from duplicate alerts until cooldown expiration"
          noPadding
        >
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-[#1A2844] text-slate-400 text-left bg-[#0A1120]">
                  <th className="py-2 px-4 font-medium">Dedupe Key</th>
                  <th className="py-2 px-3 font-medium">Last Dispatched</th>
                  <th className="py-2 px-3 font-medium">Expires At</th>
                  <th className="py-2 px-4 font-medium text-right">Remaining</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#15223D]">
                {activeCooldowns.map((cd) => (
                  <tr key={cd.dedupeKey} className="hover:bg-[#111C33]">
                    <td className="py-2 px-4 font-mono text-slate-200">{cd.dedupeKey}</td>
                    <td className="py-2 px-3 tabular text-slate-400">
                      {formatTimestamp(cd.lastSentAt, settings.timezone)}
                    </td>
                    <td className="py-2 px-3 tabular text-slate-400">
                      {formatTimestamp(cd.expiresAt, settings.timezone)}
                    </td>
                    <td className="py-2 px-4 tabular text-right text-amber-300 font-medium inline-flex items-center justify-end gap-1 w-full">
                      <Clock className="w-3 h-3" /> {cd.remainingSec}s / {cd.cooldownSec}s
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </TerminalCard>
      )}

      {/* Persistent Alert History */}
      <TerminalCard
        title={`Persistent Alert Audit History (${filteredHistory.length} of ${history.length})`}
        subtitle="Server-persisted alert records with delivery attempts and retry control"
        action={
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <select
              value={channelFilter}
              onChange={(e) => setChannelFilter(e.target.value)}
              className="px-2 py-1 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-200"
            >
              <option value="ALL">All Channels</option>
              <option value="TELEGRAM">TELEGRAM</option>
              <option value="INTERNAL_LOG">INTERNAL_LOG</option>
            </select>
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="px-2 py-1 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-200"
            >
              <option value="ALL">All Statuses</option>
              <option value="DELIVERED">DELIVERED</option>
              <option value="LOGGED">LOGGED</option>
              <option value="SUPPRESSED_COOLDOWN">SUPPRESSED_COOLDOWN</option>
              <option value="FAILED">FAILED</option>
              <option value="DISABLED_NO_CREDENTIALS">DISABLED_NO_CREDENTIALS</option>
            </select>
          </div>
        }
        noPadding
      >
        {filteredHistory.length === 0 ? (
          <div className="p-8 text-center text-sm text-slate-400">
            No alerts match the current filter.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-[#1A2844] text-slate-400 text-left bg-[#0A1120]">
                  <th className="py-2.5 px-3 font-medium">Timestamp</th>
                  <th className="py-2.5 px-3 font-medium">Type</th>
                  <th className="py-2.5 px-3 font-medium">Instrument</th>
                  <th className="py-2.5 px-3 font-medium">Channel</th>
                  <th className="py-2.5 px-3 font-medium">Status</th>
                  <th className="py-2.5 px-3 font-medium text-right">Attempts</th>
                  <th className="py-2.5 px-3 font-medium">Message / Notes</th>
                  <th className="py-2.5 px-3 font-medium text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#15223D]">
                {filteredHistory.map((a) => {
                  const canRetry =
                    a.deliveryChannel === 'TELEGRAM' &&
                    (a.deliveryStatus === 'FAILED' || a.deliveryStatus === 'DISABLED_NO_CREDENTIALS');
                  return (
                    <tr key={a.id} className="hover:bg-[#111C33]">
                      <td className="py-2.5 px-3 tabular text-slate-400 whitespace-nowrap">
                        {formatTimestamp(a.createdAt, settings.timezone)}
                      </td>
                      <td className="py-2.5 px-3 font-medium text-slate-200">{a.type}</td>
                      <td className="py-2.5 px-3 tabular text-slate-300 whitespace-nowrap">
                        {a.exchange.toUpperCase()} {a.exchangeSymbol}
                      </td>
                      <td className="py-2.5 px-3 text-slate-300">{a.deliveryChannel}</td>
                      <td className="py-2.5 px-3">
                        <StatusBadge label={a.deliveryStatus} />
                      </td>
                      <td className="py-2.5 px-3 tabular text-right text-slate-300">{a.attempts}</td>
                      <td className="py-2.5 px-3 text-slate-400 max-w-md">
                        <div className="truncate" title={a.message}>
                          {a.message}
                        </div>
                        {a.lastError && <div className="text-[11px] text-amber-300 mt-0.5">{a.lastError}</div>}
                      </td>
                      <td className="py-2.5 px-3 text-right whitespace-nowrap">
                        {canRetry ? (
                          <button
                            type="button"
                            onClick={() => handleRetry(a.id)}
                            disabled={retryingId === a.id}
                            className="inline-flex items-center gap-1 px-2 py-1 text-[11px] bg-[#15223D] hover:bg-[#1E2E4A] text-teal-300 rounded cursor-pointer disabled:opacity-50"
                          >
                            <RotateCcw className="w-3 h-3" />
                            {retryingId === a.id ? 'Retrying...' : 'Retry'}
                          </button>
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
  );
};
