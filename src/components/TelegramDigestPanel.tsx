import React, { useCallback, useEffect, useState } from 'react';
import { CalendarClock, RefreshCw, Save, Send } from 'lucide-react';
import { useAppState } from '../context/AppContext.tsx';
import { useFirebaseAuth } from '../context/FirebaseAuthContext.tsx';
import { saveCloudAutoSignalConfig } from '../services/cloudSync.ts';
import type {
  AutoSignalDigestConfig,
  DigestPeriod,
  PerformanceDigestReport,
  TelegramScorecardScope,
} from '../types/market.ts';
import { api } from '../utils/api.ts';
import { formatTimestamp } from '../utils/format.ts';
import { ActionButton, TerminalCard } from './ui.tsx';

interface TelegramDigestPanelProps {
  apiBaseUrl: string;
  refreshKey?: number;
  onDigestDispatched?: () => void;
}

const UTC_WEEKDAYS: Array<{ value: number; label: string }> = [
  { value: 0, label: 'Sunday' },
  { value: 1, label: 'Monday' },
  { value: 2, label: 'Tuesday' },
  { value: 3, label: 'Wednesday' },
  { value: 4, label: 'Thursday' },
  { value: 5, label: 'Friday' },
  { value: 6, label: 'Saturday' },
];

const RISK_UNIT_PRESETS = [100, 250, 500, 1000];

const DEFAULT_DIGEST_DRAFT: AutoSignalDigestConfig = {
  dailyEnabled: false,
  dailyHourUtc: 0,
  weeklyEnabled: false,
  weeklyDayUtc: 1,
  weeklyHourUtc: 0,
  riskPerSignalUsdt: 100,
  scope: 'ALL_AUTOMATED',
  includeZeroActivity: true,
};

export const TelegramDigestPanel: React.FC<TelegramDigestPanelProps> = ({
  apiBaseUrl,
  refreshKey = 0,
  onDigestDispatched,
}) => {
  const { user } = useFirebaseAuth();
  const { signalPushVersion } = useAppState();

  const [period, setPeriod] = useState<DigestPeriod>('DAILY');
  const [draft, setDraft] = useState<AutoSignalDigestConfig>(DEFAULT_DIGEST_DRAFT);
  const [draftLoaded, setDraftLoaded] = useState(false);

  const [report, setReport] = useState<PerformanceDigestReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [sendingPeriod, setSendingPeriod] = useState<DigestPeriod | null>(null);
  const [deliverLive, setDeliverLive] = useState(true);
  const [cardCacheBust, setCardCacheBust] = useState<number>(() => Date.now());
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadDigestState = useCallback(async () => {
    setLoading(true);
    try {
      const data = await api.getPerformanceDigestPreview(apiBaseUrl, {
        period,
        scope: draftLoaded ? draft.scope : undefined,
        riskPerSignalUsdt: draftLoaded ? draft.riskPerSignalUsdt : undefined,
      });
      setReport(data);
      if (!draftLoaded) {
        setDraft(data.scheduleConfig);
        setDraftLoaded(true);
      }
      setError(null);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Failed to load Telegram digest preview');
    } finally {
      setLoading(false);
    }
  }, [apiBaseUrl, period, draftLoaded, draft.scope, draft.riskPerSignalUsdt]);

  useEffect(() => {
    void loadDigestState();
  }, [loadDigestState, refreshKey, signalPushVersion]);

  const handleSaveSchedule = async () => {
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const currentCfg = await api.getSignalConfig(apiBaseUrl);
      const saved = await api.saveSignalConfig(apiBaseUrl, {
        ...currentCfg.config,
        notifications: {
          ...currentCfg.config.notifications,
          digest: draft,
        },
      });
      if (user?.uid) {
        void saveCloudAutoSignalConfig(user.uid, saved).catch(() => undefined);
      }
      setNotice(
        `Saved Telegram Digest schedule (v${saved.configVersion}) — Daily ${
          draft.dailyEnabled ? `ON @ ${String(draft.dailyHourUtc).padStart(2, '0')}:00 UTC` : 'OFF'
        } · Weekly ${
          draft.weeklyEnabled
            ? `ON @ ${UTC_WEEKDAYS[draft.weeklyDayUtc]?.label ?? 'Mon'} ${String(draft.weeklyHourUtc).padStart(2, '0')}:00 UTC`
            : 'OFF'
        }.`
      );
      setCardCacheBust(Date.now());
      await loadDigestState();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Failed to save digest schedule');
    } finally {
      setSaving(false);
    }
  };

  const handleDispatchNow = async (targetPeriod: DigestPeriod) => {
    setSendingPeriod(targetPeriod);
    setError(null);
    setNotice(null);
    try {
      const res = await api.sendPerformanceDigest(apiBaseUrl, {
        period: targetPeriod,
        scope: draft.scope,
        riskPerSignalUsdt: draft.riskPerSignalUsdt,
        deliverTelegram: deliverLive,
        isTest: false,
      });
      setReport(res.digest);
      setCardCacheBust(Date.now());
      setNotice(
        `${targetPeriod === 'DAILY' ? '24H Daily' : '7D Weekly'} digest ${res.record.deliveryStatus} (${res.record.notificationId})${
          res.record.lastError ? ` — ${res.record.lastError}` : ''
        }`
      );
      onDigestDispatched?.();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Failed to dispatch performance digest');
    } finally {
      setSendingPeriod(null);
    }
  };

  const cardUrl = api.getPerformanceDigestCardUrl(apiBaseUrl, {
    period,
    scope: draft.scope,
    riskPerSignalUsdt: draft.riskPerSignalUsdt,
    cacheBust: cardCacheBust,
  });

  const scheduleState = report?.scheduleState;

  return (
    <TerminalCard
      title="Automated Daily / Weekly Telegram Digest"
      subtitle="Scheduled summary card (Hit Rate, Avg R:R Achieved, Net R & Benchmark PnL) delivered directly to Telegram"
      action={
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded border border-[#1E2E4A] overflow-hidden text-xs">
            {(['DAILY', 'WEEKLY'] as DigestPeriod[]).map((p) => (
              <button
                key={p}
                type="button"
                onClick={() => {
                  setPeriod(p);
                  setCardCacheBust(Date.now());
                }}
                className={`px-2.5 py-1 font-medium whitespace-nowrap cursor-pointer ${
                  period === p
                    ? 'bg-teal-500/20 text-teal-300'
                    : 'bg-[#080E1A] text-slate-400 hover:text-slate-200'
                }`}
              >
                {p === 'DAILY' ? '24H Daily Card' : '7D Weekly Card'}
              </button>
            ))}
          </div>
          <ActionButton
            variant="secondary"
            onClick={() => {
              setCardCacheBust(Date.now());
              void loadDigestState();
            }}
            loading={loading}
          >
            {!loading && <RefreshCw className="w-3.5 h-3.5" />}
            Refresh
          </ActionButton>
        </div>
      }
    >
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 text-xs">
        {/* Left: Schedule & Scope Controls */}
        <div className="lg:col-span-5 space-y-4">
          {error && (
            <div className="px-3 py-2 rounded bg-rose-950/50 border border-rose-500/40 text-rose-200">
              {error}
            </div>
          )}
          {notice && (
            <div className="px-3 py-2 rounded bg-[#080E1A] border border-teal-500/40 text-teal-200">
              {notice}
            </div>
          )}

          {/* Daily UTC Schedule */}
          <div className="p-3 rounded border border-[#1A2844] bg-[#080E1A] space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <label className="flex items-center gap-2 font-medium text-slate-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={draft.dailyEnabled}
                  onChange={(e) => setDraft({ ...draft, dailyEnabled: e.target.checked })}
                  className="accent-teal-500"
                />
                Automated 24H Daily Digest (UTC)
              </label>
              <CalendarClock className="w-4 h-4 text-teal-400 shrink-0" />
            </div>

            <div className="grid grid-cols-2 gap-2 items-center">
              <label className="text-slate-400">Send After (UTC Hour)</label>
              <select
                aria-label="Daily digest UTC hour"
                value={draft.dailyHourUtc}
                onChange={(e) => setDraft({ ...draft, dailyHourUtc: Number(e.target.value) })}
                className="px-2 py-1.5 bg-[#0C1425] border border-[#1E2E4A] rounded text-slate-100"
              >
                {Array.from({ length: 24 }, (_, h) => (
                  <option key={h} value={h}>
                    {String(h).padStart(2, '0')}:00 UTC
                  </option>
                ))}
              </select>
            </div>

            <div className="text-[11px] text-slate-500 font-mono">
              Last Daily:{' '}
              {scheduleState?.lastDailySentDateUtc
                ? `${scheduleState.lastDailySentDateUtc} (${formatTimestamp(scheduleState.lastDailySentAt)})`
                : 'Not sent yet'}
            </div>
          </div>

          {/* Weekly UTC Schedule */}
          <div className="p-3 rounded border border-[#1A2844] bg-[#080E1A] space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <label className="flex items-center gap-2 font-medium text-slate-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={draft.weeklyEnabled}
                  onChange={(e) => setDraft({ ...draft, weeklyEnabled: e.target.checked })}
                  className="accent-sky-400"
                />
                Automated 7D Weekly Digest (UTC)
              </label>
              <CalendarClock className="w-4 h-4 text-sky-400 shrink-0" />
            </div>

            <div className="grid grid-cols-2 gap-2">
              <select
                aria-label="Weekly digest UTC weekday"
                value={draft.weeklyDayUtc}
                onChange={(e) => setDraft({ ...draft, weeklyDayUtc: Number(e.target.value) })}
                className="px-2 py-1.5 bg-[#0C1425] border border-[#1E2E4A] rounded text-slate-100"
              >
                {UTC_WEEKDAYS.map((d) => (
                  <option key={d.value} value={d.value}>
                    {d.label}
                  </option>
                ))}
              </select>

              <select
                aria-label="Weekly digest UTC hour"
                value={draft.weeklyHourUtc}
                onChange={(e) => setDraft({ ...draft, weeklyHourUtc: Number(e.target.value) })}
                className="px-2 py-1.5 bg-[#0C1425] border border-[#1E2E4A] rounded text-slate-100"
              >
                {Array.from({ length: 24 }, (_, h) => (
                  <option key={h} value={h}>
                    {String(h).padStart(2, '0')}:00 UTC
                  </option>
                ))}
              </select>
            </div>

            <div className="text-[11px] text-slate-500 font-mono">
              Last Weekly:{' '}
              {scheduleState?.lastWeeklySentWeekUtc
                ? `${scheduleState.lastWeeklySentWeekUtc} (${formatTimestamp(scheduleState.lastWeeklySentAt)})`
                : 'Not sent yet'}
            </div>
          </div>

          {/* Scope & Benchmark Risk Unit */}
          <div className="p-3 rounded border border-[#1A2844] bg-[#080E1A] space-y-2.5">
            <div className="grid grid-cols-2 gap-2">
              <div>
                <div className="text-slate-400 mb-1">Signal Scope</div>
                <select
                  aria-label="Digest signal scope"
                  value={draft.scope}
                  onChange={(e) => {
                    setDraft({ ...draft, scope: e.target.value as TelegramScorecardScope });
                    setCardCacheBust(Date.now());
                  }}
                  className="w-full px-2 py-1.5 bg-[#0C1425] border border-[#1E2E4A] rounded text-slate-100"
                >
                  <option value="ALL_AUTOMATED">All Automated</option>
                  <option value="TELEGRAM_DELIVERED">Telegram Sent Only</option>
                </select>
              </div>
              <div>
                <div className="text-slate-400 mb-1">Benchmark 1R Unit</div>
                <select
                  aria-label="Digest benchmark risk unit"
                  value={draft.riskPerSignalUsdt}
                  onChange={(e) => {
                    setDraft({ ...draft, riskPerSignalUsdt: Number(e.target.value) });
                    setCardCacheBust(Date.now());
                  }}
                  className="w-full px-2 py-1.5 bg-[#0C1425] border border-[#1E2E4A] rounded text-slate-100"
                >
                  {RISK_UNIT_PRESETS.map((r) => (
                    <option key={r} value={r}>
                      1R = ${r}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <label className="flex items-center gap-2 text-slate-300 cursor-pointer pt-1">
              <input
                type="checkbox"
                checked={draft.includeZeroActivity}
                onChange={(e) => setDraft({ ...draft, includeZeroActivity: e.target.checked })}
                className="accent-teal-500"
              />
              Still send scheduled digest when 0 targets closed in window
            </label>
          </div>

          {/* Action Buttons */}
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <ActionButton variant="primary" onClick={handleSaveSchedule} loading={saving}>
                {!saving && <Save className="w-3.5 h-3.5" />}
                Save Schedule
              </ActionButton>
              <ActionButton
                variant="secondary"
                onClick={() => handleDispatchNow('DAILY')}
                loading={sendingPeriod === 'DAILY'}
              >
                {sendingPeriod !== 'DAILY' && <Send className="w-3.5 h-3.5" />}
                Send Daily Now
              </ActionButton>
              <ActionButton
                variant="secondary"
                onClick={() => handleDispatchNow('WEEKLY')}
                loading={sendingPeriod === 'WEEKLY'}
              >
                {sendingPeriod !== 'WEEKLY' && <Send className="w-3.5 h-3.5" />}
                Send Weekly Now
              </ActionButton>
            </div>

            <label className="flex items-center gap-2 text-slate-400 cursor-pointer">
              <input
                type="checkbox"
                checked={deliverLive}
                onChange={(e) => setDeliverLive(e.target.checked)}
                className="accent-teal-500"
              />
              Attempt live Telegram Channel delivery on manual send (
              {report?.telegramConfigured
                ? `Target: ${report.telegramTargetKind}`
                : 'Credentials missing — logs safely'}
              )
            </label>
          </div>
        </div>

        {/* Right: Rendered Summary Card Preview */}
        <div className="lg:col-span-7 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400">
            <span>
              Live Telegram Photo Card Preview ({period === 'DAILY' ? '24H Daily' : '7D Weekly'} · 1200×680 PNG)
            </span>
            <span className="font-mono text-slate-500">
              {report?.periodKey ?? '—'} · Pub: {report?.publishedInWindowCount ?? 0} · Closed:{' '}
              {report?.periodScorecard.counts.closedDecisiveTotal ?? 0}
            </span>
          </div>

          <div className="rounded border border-[#1E2E4A] bg-[#060B16] overflow-hidden">
            <img
              src={cardUrl}
              alt={`Telegram ${period === 'DAILY' ? 'Daily' : 'Weekly'} Signal Performance Digest PNG Summary Card`}
              className="w-full h-auto block"
              loading="lazy"
            />
          </div>

          {report && (
            <div className="p-2.5 rounded border border-[#1A2844] bg-[#080E1A] text-[11px] font-mono text-slate-400 flex flex-wrap items-center justify-between gap-2">
              <span>
                Period Key: <strong className="text-slate-200">{report.periodKey}</strong>
              </span>
              <span>
                Scope:{' '}
                <strong className="text-slate-200">
                  {report.scope === 'TELEGRAM_DELIVERED' ? 'Telegram Sent' : 'All Automated'}
                </strong>
              </span>
              <span>signal_approved=false · execution_enabled=false</span>
            </div>
          )}
        </div>
      </div>
    </TerminalCard>
  );
};
