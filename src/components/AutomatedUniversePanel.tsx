import React, { useCallback, useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, GitCompare, Layers, PlayCircle, Radar, RefreshCw, ShieldAlert } from 'lucide-react';
import { StatusBadge } from './StatusBadge.tsx';
import { ActionButton, ErrorBanner, TerminalCard } from './ui.tsx';
import type {
  ActiveSignalCooldown,
  AutomatedCandidateUniverseResult,
  AutomatedPipelineRunResult,
  ExchangeId,
  LifecycleMonitorRunResult,
  PrimaryTimeframe,
  PublishedResearchSignal,
  ScanProfileMode,
  SignalPublicationAuditRecord,
  SignalStoreSummary,
  UserSettings,
  WorkerStatusSnapshot,
} from '../types/market.ts';
import { api } from '../utils/api.ts';
import { formatBps, formatPrice, formatTimestamp, formatUsdCompact } from '../utils/format.ts';

interface AutomatedUniversePanelProps {
  settings: UserSettings;
  onOpenAnalysis: (exchange: ExchangeId, symbol: string) => void;
  onCompareAsset: (canonicalAssetId: string) => void;
}

const PROFILE_OPTIONS: Array<{ id: ScanProfileMode; label: string }> = [
  { id: 'ALL', label: 'All Profiles (Major + Mid + Micro)' },
  { id: 'MAJOR_COINS', label: 'Profile A: Major Coins' },
  { id: 'MID_CAP', label: 'Profile B: Mid-Cap ($50M–$500M)' },
  { id: 'MICRO_CAP', label: 'Profile C: Micro-Cap ($1M–$50M)' },
  { id: 'BOTH', label: 'Legacy: Major + Small-Cap' },
  { id: 'SMALL_CAP_FUTURES', label: 'Legacy: Small-Cap ($1M–$50M)' },
];

const TIMEFRAME_OPTIONS: PrimaryTimeframe[] = ['5m', '15m', '1h', '4h', '1d'];

export const AutomatedUniversePanel: React.FC<AutomatedUniversePanelProps> = ({
  settings,
  onOpenAnalysis,
  onCompareAsset,
}) => {
  const [result, setResult] = useState<AutomatedCandidateUniverseResult | null>(null);
  const [pipelineResult, setPipelineResult] = useState<AutomatedPipelineRunResult | null>(null);
  const [publishedSignals, setPublishedSignals] = useState<PublishedResearchSignal[]>([]);
  const [signalSummary, setSignalSummary] = useState<SignalStoreSummary | null>(null);
  const [activeCooldowns, setActiveCooldowns] = useState<ActiveSignalCooldown[]>([]);
  const [auditRecords, setAuditRecords] = useState<SignalPublicationAuditRecord[]>([]);
  const [lifecycleRun, setLifecycleRun] = useState<LifecycleMonitorRunResult | null>(null);
  const [workerStatus, setWorkerStatus] = useState<WorkerStatusSnapshot | null>(null);
  const [profile, setProfile] = useState<ScanProfileMode>('ALL');
  const [timeframe, setTimeframe] = useState<PrimaryTimeframe>('15m');
  const [maxEval, setMaxEval] = useState<number>(18);
  const [loading, setLoading] = useState(false);
  const [pipelineLoading, setPipelineLoading] = useState(false);
  const [monitorLoading, setMonitorLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showRejected, setShowRejected] = useState(false);
  const [expandedAsset, setExpandedAsset] = useState<string | null>(null);

  const loadLatest = useCallback(async () => {
    try {
      const [discRes, pipeRes, pubRes, audRes, monRes, workRes] = await Promise.all([
        api.getLatestCandidateDiscovery(settings.apiBaseUrl),
        api.getLatestPipelineRun(settings.apiBaseUrl),
        api.getPublishedSignals(settings.apiBaseUrl, { limit: 12 }),
        api.getSignalPublicationAudit(settings.apiBaseUrl, { limit: 10 }),
        api.getLatestLifecycleMonitor(settings.apiBaseUrl),
        api.getWorkerStatus(settings.apiBaseUrl).catch(() => null),
      ]);
      if (discRes.latest) {
        setResult(discRes.latest);
        setProfile(discRes.latest.profile);
      }
      if (pipeRes.latest) {
        setPipelineResult(pipeRes.latest);
        setTimeframe(pipeRes.latest.timeframe);
      }
      setPublishedSignals(pubRes.signals);
      setSignalSummary(pubRes.summary);
      setActiveCooldowns(pubRes.activeCooldowns);
      setAuditRecords(audRes.records);
      if (monRes.latest) setLifecycleRun(monRes.latest);
      if (workRes) setWorkerStatus(workRes);
    } catch {
      // Non-fatal on initial load
    }
  }, [settings.apiBaseUrl]);

  useEffect(() => {
    void loadLatest();
  }, [loadLatest]);

  const handleDiscover = async (forceRefresh = false) => {
    setLoading(true);
    setError(null);
    try {
      const fresh = await api.discoverAutomatedCandidates(settings.apiBaseUrl, {
        profile,
        forceRefresh,
      });
      setResult(fresh);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Automated candidate discovery failed');
    } finally {
      setLoading(false);
    }
  };

  const handleRunPipeline = async () => {
    setPipelineLoading(true);
    setError(null);
    try {
      const freshPipe = await api.runAutomatedPipeline(settings.apiBaseUrl, {
        profile,
        timeframe,
        maxEvaluations: maxEval,
      });
      setPipelineResult(freshPipe);
      const [latestDisc, pubRes, audRes] = await Promise.all([
        api.getLatestCandidateDiscovery(settings.apiBaseUrl),
        api.getPublishedSignals(settings.apiBaseUrl, { limit: 12 }),
        api.getSignalPublicationAudit(settings.apiBaseUrl, { limit: 10 }),
      ]);
      if (latestDisc.latest) setResult(latestDisc.latest);
      setPublishedSignals(pubRes.signals);
      setSignalSummary(pubRes.summary);
      setActiveCooldowns(pubRes.activeCooldowns);
      setAuditRecords(audRes.records);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Automated signal pipeline failed');
    } finally {
      setPipelineLoading(false);
    }
  };

  const handleRunLifecycleMonitor = async () => {
    setMonitorLoading(true);
    setError(null);
    try {
      const mon = await api.runLifecycleMonitor(settings.apiBaseUrl);
      setLifecycleRun(mon);
      const [pubRes, audRes] = await Promise.all([
        api.getPublishedSignals(settings.apiBaseUrl, { limit: 12 }),
        api.getSignalPublicationAudit(settings.apiBaseUrl, { limit: 10 }),
      ]);
      setPublishedSignals(pubRes.signals);
      setSignalSummary(pubRes.summary);
      setActiveCooldowns(pubRes.activeCooldowns);
      setAuditRecords(audRes.records);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Lifecycle monitoring cycle failed');
    } finally {
      setMonitorLoading(false);
    }
  };

  return (
    <div className="space-y-4">
      <TerminalCard
        title="Automated Candidate Universe, Pipeline & 11-State Signal Monitor (Phases D–H)"
        subtitle="Profile A & B → 10-Rule Strategy → MTF → Preferred Venue → T1-T2-T3 Risk → 13-Check Verifier → Publication Store → 11-State Lifecycle Monitor"
        action={
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="Automated scan profile"
              value={profile}
              onChange={(e) => setProfile(e.target.value as ScanProfileMode)}
              className="bg-[#080E1A] border border-[#1E2E4A] text-slate-200 text-xs rounded px-2 py-1"
            >
              {PROFILE_OPTIONS.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.label}
                </option>
              ))}
            </select>
            <select
              aria-label="Pipeline timeframe"
              value={timeframe}
              onChange={(e) => setTimeframe(e.target.value as PrimaryTimeframe)}
              className="bg-[#080E1A] border border-[#1E2E4A] text-slate-200 text-xs rounded px-2 py-1"
            >
              {TIMEFRAME_OPTIONS.map((tf) => (
                <option key={tf} value={tf}>
                  TF: {tf}
                </option>
              ))}
            </select>
            <select
              aria-label="Max pipeline evaluations"
              value={maxEval}
              onChange={(e) => setMaxEval(Number(e.target.value))}
              className="bg-[#080E1A] border border-[#1E2E4A] text-slate-200 text-xs rounded px-2 py-1"
            >
              {[6, 12, 18, 24, 30, 36].map((n) => (
                <option key={n} value={n}>
                  Max {n} assets
                </option>
              ))}
            </select>
            <ActionButton onClick={handleRunPipeline} loading={pipelineLoading}>
              <PlayCircle className="w-3.5 h-3.5" />
              Run Full Pipeline
            </ActionButton>
            <ActionButton variant="secondary" onClick={() => handleDiscover(false)} loading={loading}>
              <Radar className="w-3.5 h-3.5" />
              Discover Only
            </ActionButton>
            <ActionButton variant="ghost" onClick={() => handleDiscover(true)} loading={loading}>
              <RefreshCw className="w-3.5 h-3.5" />
            </ActionButton>
          </div>
        }
      >
        {error && (
          <div className="mb-3">
            <ErrorBanner title="Automated Pipeline Error" message={error} onRetry={handleRunPipeline} />
          </div>
        )}

        {/* 3-Profile Continuous Scanner Monitoring Matrix */}
        {(() => {
          const pm = pipelineResult?.profileMetrics ?? workerStatus?.threeProfileCoverage?.lastProfileMetrics ?? null;
          const cov = workerStatus?.threeProfileCoverage;
          const allThreeOn =
            Boolean(pipelineResult?.allThreeProfilesScanned) || Boolean(cov?.allThreeProfilesActive);
          const rows = [
            { label: 'Discovered coins', key: 'discovered' as const },
            { label: 'Eligible coins', key: 'eligible' as const },
            { label: 'Rejected coins', key: 'rejected' as const },
            { label: 'Queue waiting', key: 'queueWaiting' as const },
            { label: 'Evaluated coins', key: 'evaluated' as const },
            { label: 'Qualified setups', key: 'qualified' as const },
            { label: 'Published signals', key: 'published' as const },
            { label: 'Failed validations', key: 'failedValidations' as const },
            { label: 'Blocked (data/feed)', key: 'blocked' as const },
            { label: 'Skipped (rotated)', key: 'skipped' as const },
          ];
          const majorFallback = {
            active: result?.profileA.active ?? cov?.majorActive ?? true,
            discovered: result?.profileA.requestedCount ?? 0,
            eligible: result?.profileQueueCounts?.major ?? result?.profileA.eligibleCount ?? 0,
            rejected: result?.profileA.rejectedCount ?? 0,
            queueWaiting: cov?.queuesWaiting.major ?? 0,
            evaluated: 0,
            qualified: 0,
            published: 0,
            failedValidations: 0,
            blocked: 0,
            skipped: 0,
            topRejectionReasons: result?.profileTopRejections?.MAJOR_COINS ?? [],
            errors: result?.profileDiscoveryErrors?.MAJOR_COINS ?? [],
          };
          const midFallback = {
            active: result?.profileMidCap?.active ?? cov?.midCapActive ?? true,
            discovered: result?.profileMidCap?.discoveredCount ?? 0,
            eligible: result?.profileQueueCounts?.midCap ?? result?.profileMidCap?.eligibleCount ?? 0,
            rejected: result?.profileMidCap?.rejectedCount ?? 0,
            queueWaiting: cov?.queuesWaiting.midCap ?? 0,
            evaluated: 0,
            qualified: 0,
            published: 0,
            failedValidations: 0,
            blocked: 0,
            skipped: 0,
            topRejectionReasons: result?.profileTopRejections?.MID_CAP ?? [],
            errors: result?.profileDiscoveryErrors?.MID_CAP ?? [],
          };
          const microFallback = {
            active: result?.profileMicroCap?.active ?? cov?.microCapActive ?? true,
            discovered: result?.profileMicroCap?.discoveredCount ?? result?.profileB.discoveredCount ?? 0,
            eligible: result?.profileQueueCounts?.microCap ?? result?.profileMicroCap?.eligibleCount ?? 0,
            rejected: result?.profileMicroCap?.rejectedCount ?? result?.profileB.rejectedCount ?? 0,
            queueWaiting: cov?.queuesWaiting.microCap ?? 0,
            evaluated: 0,
            qualified: 0,
            published: 0,
            failedValidations: 0,
            blocked: 0,
            skipped: 0,
            topRejectionReasons: result?.profileTopRejections?.MICRO_CAP ?? [],
            errors: result?.profileDiscoveryErrors?.MICRO_CAP ?? [],
          };
          const mMajor = pm?.MAJOR_COINS ?? majorFallback;
          const mMid = pm?.MID_CAP ?? midFallback;
          const mMicro = pm?.MICRO_CAP ?? microFallback;
          const anyProfileErrs = [...mMajor.errors, ...mMid.errors, ...mMicro.errors];

          return (
            <div className="mb-4 pb-4 border-b border-[#1A2844] space-y-2.5 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-semibold text-slate-100">3-Profile Scanner Coverage Monitor</span>
                  <StatusBadge
                    label={allThreeOn ? 'ALL 3 PROFILES ACTIVE' : `PROFILE: ${cov?.activeProfile ?? profile}`}
                    tone={allThreeOn ? 'pass' : 'warn'}
                  />
                  {workerStatus && (
                    <StatusBadge
                      label={`WORKER: ${workerStatus.status}`}
                      tone={workerStatus.schedulerActive ? 'pass' : 'warn'}
                    />
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-400 tabular">
                  <span>
                    Last OK:{' '}
                    {workerStatus?.lastSuccessfulScanAt
                      ? formatTimestamp(workerStatus.lastSuccessfulScanAt, settings.timezone)
                      : pipelineResult
                        ? formatTimestamp(pipelineResult.completedAt, settings.timezone)
                        : 'Pending'}
                  </span>
                  <span>
                    Next:{' '}
                    {workerStatus?.nextScheduledAt
                      ? formatTimestamp(workerStatus.nextScheduledAt, settings.timezone)
                      : 'Paused'}
                  </span>
                  {pipelineResult && <span>Duration: {pipelineResult.durationMs} ms</span>}
                </div>
              </div>

              <div className="overflow-x-auto border border-[#1A2844] rounded">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="bg-[#0A1120] border-b border-[#1A2844] text-slate-400 text-left">
                      <th className="py-1.5 px-3 font-medium">Metric</th>
                      <th className="py-1.5 px-3 font-medium text-right">
                        Major Coins {mMajor.active ? '●' : '○'}
                      </th>
                      <th className="py-1.5 px-3 font-medium text-right">
                        Mid-Cap ($50M–$500M) {mMid.active ? '●' : '○'}
                      </th>
                      <th className="py-1.5 px-3 font-medium text-right">
                        Micro-Cap ($1M–$50M) {mMicro.active ? '●' : '○'}
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#15223D] tabular">
                    {rows.map((r) => (
                      <tr key={r.key} className="hover:bg-[#111C33]">
                        <td className="py-1.5 px-3 text-slate-300">{r.label}</td>
                        <td className="py-1.5 px-3 text-right text-slate-100">{mMajor[r.key]}</td>
                        <td className="py-1.5 px-3 text-right text-slate-100">{mMid[r.key]}</td>
                        <td className="py-1.5 px-3 text-right text-slate-100">{mMicro[r.key]}</td>
                      </tr>
                    ))}
                    <tr className="bg-[#080E1A]/60 text-[11px]">
                      <td className="py-1.5 px-3 text-slate-400">Top Rejection Reasons</td>
                      <td className="py-1.5 px-3 text-right text-slate-400">
                        {mMajor.topRejectionReasons.slice(0, 2).join(', ') || '—'}
                      </td>
                      <td className="py-1.5 px-3 text-right text-slate-400">
                        {mMid.topRejectionReasons.slice(0, 2).join(', ') || '—'}
                      </td>
                      <td className="py-1.5 px-3 text-right text-slate-400">
                        {mMicro.topRejectionReasons.slice(0, 2).join(', ') || '—'}
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>

              {anyProfileErrs.length > 0 && (
                <div className="text-[11px] text-amber-200 bg-amber-950/25 border border-amber-800/50 rounded px-2.5 py-1.5">
                  Scanner/Provider Notices: {anyProfileErrs.slice(0, 4).join(' • ')}
                </div>
              )}
            </div>
          );
        })()}

        {/* Phase G & H Persistent Signal Publication Store & 11-State Lifecycle Monitor Strip */}
        {signalSummary && (
          <div className="mb-4 pb-4 border-b border-[#1A2844] space-y-2.5 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="font-semibold text-slate-200">
                Published Research Signal Store &amp; 11-State Lifecycle Monitor
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <StatusBadge label={`ACTIVE: ${signalSummary.activeSignalsCount}`} tone={signalSummary.activeSignalsCount > 0 ? 'pass' : 'neutral'} />
                <StatusBadge label={`TOTAL: ${signalSummary.totalSignals}`} tone="neutral" />
                <StatusBadge label={`COOLDOWNS: ${signalSummary.activeCooldownsCount}`} tone={signalSummary.activeCooldownsCount > 0 ? 'warn' : 'neutral'} />
                <StatusBadge label={`EXPIRED: ${signalSummary.expiredSignalsCount}`} tone="neutral" />
                <StatusBadge label={`NO-SIGNAL AUDITS: ${signalSummary.noValidSignalAuditsCount}`} tone="neutral" />
                <ActionButton variant="secondary" onClick={handleRunLifecycleMonitor} loading={monitorLoading}>
                  <RefreshCw className="w-3 h-3" />
                  Monitor Lifecycle
                </ActionButton>
              </div>
            </div>

            {lifecycleRun && (
              <div className="text-[11px] text-slate-300 bg-[#080E1A] border border-[#1A2844] rounded px-2.5 py-1.5 flex flex-wrap items-center justify-between gap-2">
                <span>
                  Last Monitor <span className="font-mono text-teal-300">{lifecycleRun.monitorRunId}</span>: checked{' '}
                  {lifecycleRun.signalsChecked} active · transitions {lifecycleRun.transitionsCount} · ambiguous{' '}
                  {lifecycleRun.ambiguousCount} · expired {lifecycleRun.expiredCount}
                </span>
                <span className="text-slate-400 tabular">{formatTimestamp(lifecycleRun.completedAt, settings.timezone)}</span>
              </div>
            )}

            {publishedSignals.length > 0 && (
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2">
                {publishedSignals.slice(0, 6).map((sig) => (
                  <div key={sig.signalId} className="bg-[#080E1A] border border-[#1E3054] rounded p-2.5 space-y-1">
                    <div className="flex items-center justify-between gap-1">
                      <span className="font-semibold text-slate-100">
                        {sig.canonicalAssetId} {sig.direction} ({sig.timeframe})
                      </span>
                      <StatusBadge
                        label={sig.state}
                        tone={
                          sig.state === 'TARGET_1_OBSERVED' ||
                          sig.state === 'TARGET_2_OBSERVED' ||
                          sig.state === 'TARGET_3_OBSERVED' ||
                          sig.state === 'ACTIVE_MONITORING' ||
                          sig.state === 'PUBLISHED'
                            ? 'pass'
                            : sig.state === 'STOP_LOSS_OBSERVED' || sig.state === 'INVALIDATED'
                              ? 'fail'
                              : sig.state === 'AMBIGUOUS' || sig.state === 'EXPIRED'
                                ? 'warn'
                                : 'neutral'
                        }
                      />
                    </div>
                    <div className="text-[10px] font-mono text-teal-300">
                      {sig.signalId} · {sig.preferredExchange.toUpperCase()} ({sig.preferredSymbol})
                    </div>
                    <div className="text-[11px] text-slate-300 tabular">
                      Entry {formatPrice(sig.referenceEntry)} · SL {formatPrice(sig.stopLossReference)} · T3 {formatPrice(sig.primaryTargetPrice)} (1:{sig.riskRewardRatio.toFixed(2)})
                    </div>
                    <div className="text-[10px] text-slate-400">
                      History: {sig.stateHistory.length} transitions
                      {sig.targetsObserved && sig.targetsObserved.length > 0
                        ? ` · Hit: ${sig.targetsObserved.join(', ')}`
                        : ''}
                    </div>
                  </div>
                ))}
              </div>
            )}

            {activeCooldowns.length > 0 && (
              <div className="text-[11px] text-amber-200/90 bg-amber-950/20 border border-amber-800/40 rounded px-2.5 py-1.5">
                Active Cooldowns:{' '}
                {activeCooldowns
                  .slice(0, 5)
                  .map((c) => `${c.canonicalAssetId} ${c.direction} ${c.timeframe} (${Math.ceil(c.remainingSec / 60)}m left)`)
                  .join(' · ')}
              </div>
            )}

            {auditRecords.length > 0 && (
              <div className="text-[11px] text-slate-400 truncate" title={auditRecords[0].reason}>
                Latest Audit ({auditRecords[0].outcome}): {auditRecords[0].reason}
              </div>
            )}
          </div>
        )}

        {/* Phase E Pipeline Results */}
        {pipelineResult && (
          <div className="space-y-3 text-xs mb-5 pb-5 border-b border-[#1A2844]">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="font-semibold text-slate-100">
                Pipeline Run <span className="font-mono text-teal-300">{pipelineResult.pipelineRunId}</span> ({pipelineResult.timeframe} · {pipelineResult.durationMs} ms)
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <StatusBadge label={`QUALIFIED: ${pipelineResult.qualifiedCount}`} tone={pipelineResult.qualifiedCount > 0 ? 'pass' : 'neutral'} />
                {pipelineResult.publication && (
                  <StatusBadge
                    label={`PUBLISHED: ${pipelineResult.publication.publishedCount}`}
                    tone={pipelineResult.publication.publishedCount > 0 ? 'pass' : 'neutral'}
                  />
                )}
                <StatusBadge label={`REJECTED: ${pipelineResult.rejectedCount}`} tone="fail" />
                <StatusBadge label={`BLOCKED: ${pipelineResult.blockedCount}`} tone="warn" />
                <StatusBadge label="EXECUTION DISABLED" tone="pass" />
              </div>
            </div>

            {pipelineResult.noValidSignalNotice && (
              <div className="bg-[#080E1A] border border-[#1E2E4A] rounded p-3 text-slate-300">
                <span className="font-semibold text-amber-300">NO VALID RESEARCH SIGNAL:</span>{' '}
                {pipelineResult.noValidSignalNotice}
              </div>
            )}

            <div className="overflow-x-auto border border-[#1A2844] rounded">
              <table className="w-full text-xs">
                <thead>
                  <tr className="bg-[#0A1120] border-b border-[#1A2844] text-slate-400 text-left">
                    <th className="py-2 px-3 font-medium">Asset</th>
                    <th className="py-2 px-3 font-medium">Outcome</th>
                    <th className="py-2 px-3 font-medium">Direction</th>
                    <th className="py-2 px-3 font-medium">Strategy (L/S)</th>
                    <th className="py-2 px-3 font-medium">MTF</th>
                    <th className="py-2 px-3 font-medium">Preferred Venue</th>
                    <th className="py-2 px-3 font-medium">Liq / Fund</th>
                    <th className="py-2 px-3 font-medium">Verifier (13)</th>
                    <th className="py-2 px-3 font-medium">Primary Reason</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#15223D]">
                  {pipelineResult.candidates.map((cand) => {
                    const isOpen = expandedAsset === cand.canonicalAssetId;
                    const topReason = cand.blockingReasons[0] ?? cand.rejectionReasons[0] ?? 'All 8 pipeline stages passed';
                    return (
                      <React.Fragment key={cand.canonicalAssetId}>
                        <tr
                          onClick={() => setExpandedAsset(isOpen ? null : cand.canonicalAssetId)}
                          className="hover:bg-[#111C33] cursor-pointer"
                        >
                          <td className="py-2 px-3 whitespace-nowrap">
                            <div className="inline-flex items-center gap-1.5">
                              {isOpen ? (
                                <ChevronDown className="w-3.5 h-3.5 text-teal-400" />
                              ) : (
                                <ChevronRight className="w-3.5 h-3.5 text-slate-500" />
                              )}
                              <div>
                                <div className="font-semibold text-slate-100">{cand.canonicalAssetId}</div>
                                <div className="text-[10px] text-slate-400">{cand.profiles.join(' + ')}</div>
                              </div>
                            </div>
                          </td>
                          <td className="py-2 px-3">
                            <StatusBadge
                              label={cand.overallOutcome === 'QUALIFIED_RESEARCH_CANDIDATE' ? 'QUALIFIED' : cand.overallOutcome}
                              tone={
                                cand.overallOutcome === 'QUALIFIED_RESEARCH_CANDIDATE'
                                  ? 'pass'
                                  : cand.overallOutcome === 'BLOCKED'
                                    ? 'warn'
                                    : 'fail'
                              }
                            />
                          </td>
                          <td className="py-2 px-3 font-semibold text-slate-200">{cand.candidateDirection}</td>
                          <td className="py-2 px-3 tabular text-slate-300">
                            {cand.longConditionsPassed}/10 · {cand.shortConditionsPassed}/10
                          </td>
                          <td className="py-2 px-3">
                            <StatusBadge
                              label={cand.mtfCheckStatus}
                              tone={cand.mtfCheckStatus === 'PASS' ? 'pass' : cand.mtfCheckStatus === 'BLOCKED' ? 'warn' : cand.mtfCheckStatus === 'FAIL' ? 'fail' : 'neutral'}
                            />
                          </td>
                          <td className="py-2 px-3 font-mono text-[11px] text-teal-300">
                            {cand.preferredExchange ? `${cand.preferredExchange.toUpperCase()} (${cand.preferredSymbol})` : '—'}
                          </td>
                          <td className="py-2 px-3 tabular text-slate-300">
                            {cand.spreadBps !== null ? `${formatBps(cand.spreadBps)} / ${formatBps(cand.adverseFundingCostBps)}` : `${cand.liquidityStatus} / ${cand.fundingStatus}`}
                          </td>
                          <td className="py-2 px-3">
                            <StatusBadge
                              label={cand.verifierStatus}
                              tone={cand.verifierStatus === 'PASS' ? 'pass' : cand.verifierStatus === 'BLOCKED' ? 'warn' : 'fail'}
                            />
                          </td>
                          <td className="py-2 px-3 text-slate-300 max-w-xs truncate" title={topReason}>
                            {topReason}
                          </td>
                        </tr>
                        {isOpen && (
                          <tr className="bg-[#080E1A]">
                            <td colSpan={9} className="p-3 space-y-3">
                              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-2">
                                {cand.stages.map((st) => (
                                  <div key={st.id} className="bg-[#0C1425] border border-[#1A2844] rounded p-2.5 space-y-1">
                                    <div className="flex items-center justify-between gap-1">
                                      <span className="text-[11px] font-medium text-slate-200">
                                        {st.stage}. {st.name}
                                      </span>
                                      <StatusBadge
                                        label={st.status}
                                        tone={st.status === 'PASS' ? 'pass' : st.status === 'BLOCKED' ? 'warn' : st.status === 'FAIL' ? 'fail' : 'neutral'}
                                      />
                                    </div>
                                    <div className="text-[11px] text-slate-400">{st.summary}</div>
                                  </div>
                                ))}
                              </div>

                              {cand.riskPlan && (
                                <div className="bg-[#0C1425] border border-[#1E3054] rounded p-3 space-y-2.5">
                                  <div className="flex flex-wrap items-center justify-between gap-2">
                                    <div className="text-[11px] font-semibold text-slate-200">
                                      Phase F — Entry Zone, Structural Stop &amp; Target 1-2-3 Plan ({cand.riskPlan.direction})
                                    </div>
                                    <div className="flex flex-wrap items-center gap-1.5">
                                      <StatusBadge
                                        label={`Plan ${cand.riskPlan.status}`}
                                        tone={
                                          cand.riskPlan.status === 'PASS'
                                            ? 'pass'
                                            : cand.riskPlan.status === 'BLOCKED'
                                              ? 'warn'
                                              : cand.riskPlan.status === 'FAIL'
                                                ? 'fail'
                                                : 'neutral'
                                        }
                                      />
                                      <StatusBadge
                                        label={`Entry Dev ${cand.riskPlan.checks.entryDeviation}`}
                                        tone={cand.riskPlan.checks.entryDeviation === 'PASS' ? 'pass' : cand.riskPlan.checks.entryDeviation === 'FAIL' ? 'fail' : 'neutral'}
                                      />
                                      <StatusBadge
                                        label={`Stop Dist ${cand.riskPlan.checks.stopDistance}`}
                                        tone={cand.riskPlan.checks.stopDistance === 'PASS' ? 'pass' : cand.riskPlan.checks.stopDistance === 'FAIL' ? 'fail' : 'neutral'}
                                      />
                                      <StatusBadge
                                        label={`T1-T3 ${cand.riskPlan.checks.targetLadder}`}
                                        tone={cand.riskPlan.checks.targetLadder === 'PASS' ? 'pass' : cand.riskPlan.checks.targetLadder === 'FAIL' ? 'fail' : 'neutral'}
                                      />
                                      <StatusBadge
                                        label={`Min R:R ${cand.riskPlan.checks.riskReward}`}
                                        tone={cand.riskPlan.checks.riskReward === 'PASS' ? 'pass' : cand.riskPlan.checks.riskReward === 'FAIL' ? 'fail' : 'neutral'}
                                      />
                                    </div>
                                  </div>

                                  {cand.riskPlan.referenceEntry !== null ? (
                                    <>
                                      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2 text-[11px]">
                                        <div className="bg-[#080E1A] border border-[#1A2844] rounded p-2">
                                          <div className="text-slate-400">Reference Entry Zone</div>
                                          <div className="text-slate-100 font-semibold tabular">
                                            {cand.riskPlan.entryZoneLow !== null && cand.riskPlan.entryZoneHigh !== null
                                              ? `${formatPrice(cand.riskPlan.entryZoneLow)} – ${formatPrice(cand.riskPlan.entryZoneHigh)}`
                                              : formatPrice(cand.riskPlan.referenceEntry)}
                                          </div>
                                          <div className="text-slate-400 tabular">
                                            Ref {formatPrice(cand.riskPlan.referenceEntry)} · Dev{' '}
                                            {cand.riskPlan.entryDeviationPct !== null
                                              ? `${cand.riskPlan.entryDeviationPct.toFixed(3)}%`
                                              : '—'}{' '}
                                            (max {cand.riskPlan.maxEntryDeviationPct}%)
                                          </div>
                                        </div>

                                        <div className="bg-[#080E1A] border border-[#1A2844] rounded p-2">
                                          <div className="text-slate-400">Invalidation &amp; Stop-Loss</div>
                                          <div className="text-rose-300 font-semibold tabular">
                                            SL {cand.riskPlan.stopLossReference !== null ? formatPrice(cand.riskPlan.stopLossReference) : '—'}
                                          </div>
                                          <div className="text-slate-400 tabular">
                                            Inv {cand.riskPlan.invalidationPrice !== null ? formatPrice(cand.riskPlan.invalidationPrice) : '—'} ·{' '}
                                            {cand.riskPlan.stopDistancePct !== null
                                              ? `${cand.riskPlan.stopDistancePct.toFixed(2)}%`
                                              : '—'}{' '}
                                            ({cand.riskPlan.stopDistanceAtr !== null ? `${cand.riskPlan.stopDistanceAtr.toFixed(2)} ATR` : '—'})
                                          </div>
                                        </div>

                                        <div className="bg-[#080E1A] border border-[#1A2844] rounded p-2">
                                          <div className="text-slate-400">Primary R:R &amp; Expiry</div>
                                          <div className="text-teal-300 font-semibold tabular">
                                            {cand.riskPlan.riskRewardRatio !== null
                                              ? `1:${cand.riskPlan.riskRewardRatio.toFixed(2)}`
                                              : '—'}{' '}
                                            (min 1:{cand.riskPlan.minRiskReward})
                                          </div>
                                          <div className="text-slate-400 tabular">
                                            Expiry: {cand.riskPlan.signalExpiryMinutes}m
                                          </div>
                                        </div>

                                        <div className="bg-[#080E1A] border border-[#1A2844] rounded p-2">
                                          <div className="text-slate-400">Entry Trigger Rule</div>
                                          <div className="text-slate-200 leading-snug">
                                            {cand.riskPlan.entryTrigger ?? '—'}
                                          </div>
                                        </div>
                                      </div>

                                      {cand.riskPlan.targets.length > 0 && (
                                        <div className="grid grid-cols-1 md:grid-cols-3 gap-2 text-[11px]">
                                          {cand.riskPlan.targets.map((tgt) => (
                                            <div key={tgt.level} className="bg-[#080E1A] border border-[#1A2844] rounded p-2 space-y-0.5">
                                              <div className="flex items-center justify-between gap-1">
                                                <span className="font-semibold text-emerald-300">
                                                  {tgt.level} · {formatPrice(tgt.price)}
                                                </span>
                                                <StatusBadge
                                                  label={tgt.basis === 'STRUCTURAL_CONFLUENCE' ? 'STRUCTURAL' : 'R-MULTIPLE'}
                                                  tone={tgt.basis === 'STRUCTURAL_CONFLUENCE' ? 'pass' : 'neutral'}
                                                />
                                              </div>
                                              <div className="text-slate-300 tabular">
                                                {tgt.rrMultiple.toFixed(2)}R · {tgt.distancePct.toFixed(2)}% from ref
                                              </div>
                                              <div className="text-[10px] text-slate-400 truncate" title={tgt.structuralRef ?? tgt.label}>
                                                {tgt.structuralRef ?? tgt.label}
                                              </div>
                                            </div>
                                          ))}
                                        </div>
                                      )}
                                    </>
                                  ) : (
                                    <div className="text-[11px] text-slate-400">
                                      {cand.riskPlan.blockingReasons[0] ??
                                        cand.riskPlan.rejectionReasons[0] ??
                                        'No directional Entry/SL/Target 1-2-3 plan generated (fail-closed).'}
                                    </div>
                                  )}
                                </div>
                              )}
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {!result ? (
          <div className="py-6 text-center text-xs text-slate-400">
            Click &ldquo;Run Full Pipeline&rdquo; or &ldquo;Discover Only&rdquo; to evaluate the Profile A (Major Coins) and Profile B (Small-Cap Futures $1M–$50M) universe using live exchange market data.
          </div>
        ) : (
          <div className="space-y-4 text-xs">
            {/* Summary Metrics */}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              <div className="bg-[#080E1A] border border-[#1A2844] rounded p-3 space-y-1">
                <div className="text-slate-400">Profile A — Major Coins</div>
                <div className="text-slate-100 font-semibold tabular">
                  {result.profileA.active
                    ? `${result.profileA.eligibleCount} / ${result.profileA.requestedCount} Eligible`
                    : 'Disabled'}
                </div>
                <div className="text-[11px] text-slate-400 font-mono truncate">
                  Watchlist: {result.profileA.watchlist.join(', ') || 'None'}
                </div>
              </div>

              <div className="bg-[#080E1A] border border-[#1A2844] rounded p-3 space-y-1">
                <div className="text-slate-400">Mid-Cap / Micro-Cap / Small-Cap</div>
                <div className="text-slate-100 font-semibold tabular">
                  {result.profileMidCap?.active
                    ? `Mid ${result.profileMidCap.eligibleCount}`
                    : result.profileB.active
                      ? `${result.profileB.eligibleCount} Eligible`
                      : 'Disabled'}
                  {result.profileMicroCap?.active ? ` · Micro ${result.profileMicroCap.eligibleCount}` : ''}
                </div>
                <div className="text-[11px] text-slate-400 tabular">
                  Disc: {result.profileB.discoveredCount || result.profileMidCap?.discoveredCount || result.profileMicroCap?.discoveredCount || 0}
                  {result.unverifiedMcapCount !== undefined ? ` · Unver MCap: ${result.unverifiedMcapCount}` : ''}
                  {result.tickerCollisionCount !== undefined ? ` · Collisions: ${result.tickerCollisionCount}` : ''}
                </div>
              </div>

              <div className="bg-[#080E1A] border border-[#1A2844] rounded p-3 space-y-1">
                <div className="text-slate-400">Worker Queue (Capped)</div>
                <div className="text-teal-300 font-semibold tabular">
                  {result.eligibleCandidates.length} queued ({result.totalEligibleBeforeCap} total)
                </div>
                <div className="text-[11px] text-slate-400 tabular">
                  Min Listings: {result.minExchangeListings}/{result.selectedExchanges.length} · Cap: {result.maxAssetsPerScan}
                </div>
              </div>

              <div className="bg-[#080E1A] border border-[#1A2844] rounded p-3 space-y-1">
                <div className="text-slate-400">Discovery Audit</div>
                <div className="text-slate-200 font-mono text-[11px]">{result.discoveryId}</div>
                <div className="text-[11px] text-slate-400 tabular">
                  {formatTimestamp(result.completedAt, settings.timezone)}
                </div>
              </div>
            </div>

            {result.providerErrors.length > 0 && (
              <div className="bg-amber-950/30 border border-amber-800/60 rounded p-3 text-amber-200 flex items-start gap-2">
                <ShieldAlert className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                <div>
                  <div className="font-semibold">Provider Notices ({result.providerErrors.length})</div>
                  <div className="text-[11px] text-amber-100/90 mt-0.5">{result.providerErrors.join(' • ')}</div>
                </div>
              </div>
            )}

            {/* Eligible Candidates Table */}
            <div>
              <div className="flex items-center justify-between mb-2">
                <div className="font-medium text-slate-200 flex items-center gap-1.5">
                  <Layers className="w-3.5 h-3.5 text-teal-400" />
                  Verified Eligible Automated Candidates ({result.eligibleCandidates.length})
                </div>
                <button
                  type="button"
                  onClick={() => setShowRejected((v) => !v)}
                  className="text-[11px] text-teal-300 hover:text-teal-200 cursor-pointer"
                >
                  {showRejected
                    ? 'Hide Rejected / Excluded Audit'
                    : `Show Rejected Audit (${result.rejectedCandidates.length})`}
                </button>
              </div>

              {result.eligibleCandidates.length === 0 ? (
                <div className="bg-[#080E1A] border border-[#1A2844] rounded p-5 text-center text-slate-400">
                  Zero assets met all profile, exclusion, and {result.minExchangeListings}-exchange active contract requirements.
                </div>
              ) : (
                <div className="overflow-x-auto border border-[#1A2844] rounded">
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="bg-[#0A1120] border-b border-[#1A2844] text-slate-400 text-left">
                        <th className="py-2 px-3 font-medium">Asset</th>
                        <th className="py-2 px-3 font-medium">Profile(s)</th>
                        <th className="py-2 px-3 font-medium text-right">Price</th>
                        <th className="py-2 px-3 font-medium text-right">Market Cap</th>
                        <th className="py-2 px-3 font-medium text-right">24h Volume</th>
                        <th className="py-2 px-3 font-medium text-right">Quality / Rank</th>
                        <th className="py-2 px-3 font-medium">Verified Venues</th>
                        <th className="py-2 px-3 font-medium text-right">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#15223D]">
                      {result.eligibleCandidates.map((cand) => {
                        const firstEx = cand.verifiedExchanges[0];
                        const firstSym = firstEx ? cand.exchangeSymbols[firstEx] : undefined;
                        return (
                          <tr key={cand.canonicalAssetId} className="hover:bg-[#111C33]">
                            <td className="py-2 px-3">
                              <div className="font-semibold text-slate-100">{cand.canonicalAssetId}</div>
                              <div className="text-[11px] text-slate-400 truncate max-w-[140px]">{cand.assetName}</div>
                            </td>
                            <td className="py-2 px-3">
                              <div className="flex flex-wrap gap-1">
                                {cand.profiles.map((p) => (
                                  <StatusBadge
                                    key={p}
                                    label={
                                      p === 'MAJOR_COINS'
                                        ? 'MAJOR'
                                        : p === 'MID_CAP'
                                          ? 'MID-CAP'
                                          : p === 'MICRO_CAP'
                                            ? 'MICRO-CAP'
                                            : 'SMALL-CAP'
                                    }
                                    tone={p === 'MAJOR_COINS' ? 'pass' : p === 'MID_CAP' ? 'neutral' : 'warn'}
                                  />
                                ))}
                              </div>
                            </td>
                            <td className="py-2 px-3 text-right tabular text-slate-200">
                              {cand.currentPrice !== null ? formatPrice(cand.currentPrice) : '—'}
                            </td>
                            <td className="py-2 px-3 text-right tabular text-slate-300">
                              {cand.marketCapUsd !== null ? formatUsdCompact(cand.marketCapUsd) : 'UNVERIFIED'}
                            </td>
                            <td className="py-2 px-3 text-right tabular text-slate-300">
                              {cand.volume24hUsd !== null ? formatUsdCompact(cand.volume24hUsd) : '—'}
                            </td>
                            <td
                              className="py-2 px-3 text-right tabular"
                              title={cand.ranking?.rankingReason ?? undefined}
                            >
                              {cand.marketQuality ? (
                                <div className="flex flex-col items-end">
                                  <span
                                    className={
                                      cand.marketQuality.status === 'PASS'
                                        ? 'text-emerald-300 font-semibold'
                                        : cand.marketQuality.status === 'WARNING'
                                          ? 'text-amber-300 font-semibold'
                                          : 'text-rose-300 font-semibold'
                                    }
                                  >
                                    Q {cand.marketQuality.qualityScore} · {cand.marketQuality.status}
                                  </span>
                                  {cand.ranking && (
                                    <span className="text-[10px] text-slate-400">
                                      Rank {cand.ranking.totalScore.toFixed(1)}
                                    </span>
                                  )}
                                </div>
                              ) : (
                                <span className="text-slate-500">—</span>
                              )}
                            </td>
                            <td className="py-2 px-3">
                              <div className="flex flex-wrap gap-1">
                                {cand.verifiedExchanges.map((ex) => (
                                  <span
                                    key={ex}
                                    className="px-1.5 py-0.5 bg-[#101C32] border border-[#223557] rounded text-[10px] font-mono uppercase text-teal-300"
                                    title={cand.exchangeSymbols[ex]}
                                  >
                                    {ex}
                                  </span>
                                ))}
                              </div>
                            </td>
                            <td className="py-2 px-3 text-right whitespace-nowrap space-x-1.5">
                              {firstEx && firstSym && (
                                <button
                                  type="button"
                                  onClick={() => onOpenAnalysis(firstEx, firstSym)}
                                  className="px-2 py-1 bg-teal-600/20 hover:bg-teal-600/30 border border-teal-500/40 text-teal-200 rounded text-[11px] cursor-pointer"
                                >
                                  Analyze
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => onCompareAsset(cand.canonicalAssetId)}
                                className="inline-flex items-center gap-1 px-2 py-1 bg-[#132038] hover:bg-[#1B2C4D] border border-[#243656] text-slate-200 rounded text-[11px] cursor-pointer"
                              >
                                <GitCompare className="w-3 h-3" /> Compare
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

            {/* Rejected / Audit Trail Table */}
            {showRejected && result.rejectedCandidates.length > 0 && (
              <div>
                <div className="font-medium text-slate-300 mb-2">
                  Rejected / Under-Listed Candidates Audit ({result.rejectedCandidates.length})
                </div>
                <div className="overflow-x-auto border border-[#1A2844] rounded">
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="bg-[#0A1120] border-b border-[#1A2844] text-slate-400 text-left">
                        <th className="py-2 px-3 font-medium">Asset</th>
                        <th className="py-2 px-3 font-medium">Profile</th>
                        <th className="py-2 px-3 font-medium">Mapping</th>
                        <th className="py-2 px-3 font-medium">Exchanges</th>
                        <th className="py-2 px-3 font-medium">Rejection Reason</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#15223D]">
                      {result.rejectedCandidates.slice(0, 25).map((cand) => (
                        <tr key={`${cand.canonicalAssetId}:${cand.profiles.join(',')}`} className="hover:bg-[#111C33]">
                          <td className="py-2 px-3 font-semibold text-slate-200">{cand.canonicalAssetId}</td>
                          <td className="py-2 px-3 text-slate-400">{cand.profiles.join(', ')}</td>
                          <td className="py-2 px-3">
                            <StatusBadge
                              label={cand.mappingOutcome}
                              tone={cand.mappingOutcome === 'AMBIGUOUS' ? 'warn' : 'fail'}
                            />
                          </td>
                          <td className="py-2 px-3 tabular text-slate-300">
                            {cand.verifiedExchangeCount}/{cand.requiredExchangeCount}
                          </td>
                          <td className="py-2 px-3 text-rose-300">
                            {cand.rejectionCodes && cand.rejectionCodes.length > 0 && (
                              <span className="font-mono text-[10px] text-amber-300 mr-1.5">
                                [{cand.rejectionCodes.join(', ')}]
                              </span>
                            )}
                            {cand.rejectionReasons.join(' | ')}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        )}
      </TerminalCard>
    </div>
  );
};
