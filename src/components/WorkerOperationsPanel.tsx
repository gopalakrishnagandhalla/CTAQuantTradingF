import React, { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, Cpu, Layers, Lock, Pause, Play, Radio, RefreshCw, Zap } from 'lucide-react';
import { StatusBadge } from './StatusBadge.tsx';
import { ActionButton, ErrorBanner, TerminalCard } from './ui.tsx';
import type {
  BestVenueSelectionResult,
  ScanIntervalSec,
  UserSettings,
  WorkerStatusSnapshot,
} from '../types/market.ts';
import { api } from '../utils/api.ts';
import { formatTimestamp } from '../utils/format.ts';

interface WorkerOperationsPanelProps {
  settings: UserSettings;
}

const INTERVAL_OPTIONS: ScanIntervalSec[] = [60, 180, 300, 900];
const QUICK_ASSETS = ['BTC', 'ETH', 'XRP', 'SOL', 'BNB'];

export const WorkerOperationsPanel: React.FC<WorkerOperationsPanelProps> = ({ settings }) => {
  const [worker, setWorker] = useState<WorkerStatusSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selectedInterval, setSelectedInterval] = useState<ScanIntervalSec>(60);

  // Best-Venue Execution Quality Tester
  const [venueAsset, setVenueAsset] = useState('BTC');
  const [venueSide, setVenueSide] = useState<'LONG' | 'SHORT'>('LONG');
  const [venueResult, setVenueResult] = useState<BestVenueSelectionResult | null>(null);
  const [venueLoading, setVenueLoading] = useState(false);
  const [venueError, setVenueError] = useState<string | null>(null);

  const loadStatus = useCallback(async () => {
    setError(null);
    try {
      const snap = await api.getWorkerStatus(settings.apiBaseUrl);
      setWorker(snap);
      setSelectedInterval(snap.intervalSec);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Failed to load worker status');
    } finally {
      setLoading(false);
    }
  }, [settings.apiBaseUrl]);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  const handleStart = async () => {
    setBusyAction('start');
    setError(null);
    try {
      const snap = await api.startWorker(settings.apiBaseUrl, {
        intervalSec: selectedInterval,
        startStreams: false,
      });
      setWorker(snap);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Failed to start background worker');
    } finally {
      setBusyAction(null);
    }
  };

  const handleStop = async () => {
    setBusyAction('stop');
    setError(null);
    try {
      const snap = await api.stopWorker(settings.apiBaseUrl, { stopStreams: false });
      setWorker(snap);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Failed to pause background worker');
    } finally {
      setBusyAction(null);
    }
  };

  const handleTrigger = async () => {
    setBusyAction('trigger');
    setError(null);
    try {
      const res = await api.triggerWorkerCycle(settings.apiBaseUrl);
      setWorker(res.worker);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Manual scan cycle failed or locked');
      await loadStatus();
    } finally {
      setBusyAction(null);
    }
  };

  const handleToggleStream = async (start: boolean) => {
    setBusyAction('stream');
    setError(null);
    try {
      if (start) {
        await api.startMarketStream(settings.apiBaseUrl);
      } else {
        await api.stopMarketStream(settings.apiBaseUrl);
      }
      await loadStatus();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Failed to toggle market stream');
    } finally {
      setBusyAction(null);
    }
  };

  const handleRankVenues = async () => {
    setVenueLoading(true);
    setVenueError(null);
    try {
      const res = await api.selectBestVenue(settings.apiBaseUrl, {
        canonicalAssetId: venueAsset,
        direction: venueSide,
      });
      setVenueResult(res);
    } catch (e: unknown) {
      setVenueError(e instanceof Error ? e.message : 'Best-venue evaluation failed');
    } finally {
      setVenueLoading(false);
    }
  };

  const workerTone =
    worker?.status === 'RUNNING'
      ? 'warn'
      : worker?.schedulerActive
        ? 'pass'
        : worker?.status === 'ERROR'
          ? 'fail'
          : 'neutral';

  return (
    <div className="space-y-5">
      {/* Background Worker & Scheduler Control */}
      <TerminalCard
        title="Automated Background Scan Worker & Lock Recovery (Phase C)"
        subtitle="Configurable 60s–15m scheduler, atomic overlapping-scan lock, stale-lock recovery, and streaming feed supervision"
        action={
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="Scan interval"
              value={selectedInterval}
              onChange={(e) => setSelectedInterval(Number(e.target.value) as ScanIntervalSec)}
              className="bg-[#080E1A] border border-[#1E2E4A] text-slate-200 text-xs rounded px-2 py-1"
            >
              {INTERVAL_OPTIONS.map((iv) => (
                <option key={iv} value={iv}>
                  {iv < 60 ? `${iv}s` : `${iv / 60}m (${iv}s)`}
                </option>
              ))}
            </select>
            {worker?.schedulerActive ? (
              <ActionButton variant="secondary" onClick={handleStop} loading={busyAction === 'stop'}>
                <Pause className="w-3.5 h-3.5" />
                Pause Scheduler
              </ActionButton>
            ) : (
              <ActionButton onClick={handleStart} loading={busyAction === 'start'}>
                <Play className="w-3.5 h-3.5" />
                Start Scheduler
              </ActionButton>
            )}
            <ActionButton variant="secondary" onClick={handleTrigger} loading={busyAction === 'trigger'}>
              <Zap className="w-3.5 h-3.5" />
              Run Single Cycle
            </ActionButton>
            <ActionButton variant="ghost" onClick={loadStatus} loading={loading}>
              <RefreshCw className="w-3.5 h-3.5" />
            </ActionButton>
          </div>
        }
      >
        {error && (
          <div className="mb-3">
            <ErrorBanner title="Worker Action Notice" message={error} onRetry={loadStatus} />
          </div>
        )}

        {worker && (
          <div className="space-y-4">
            {/* Honest Deployment Limitation Banner */}
            <div className="bg-amber-950/30 border border-amber-800/60 rounded p-3 text-xs text-amber-200 flex items-start gap-2.5">
              <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
              <div className="space-y-1">
                <div className="font-semibold text-amber-300">
                  Hosting Limitation Notice (guarantees24x7: false · Ephemeral Container)
                </div>
                <p className="text-amber-100/90 leading-relaxed">{worker.deploymentLimitation.summary}</p>
                <div className="text-[11px] text-amber-200/80">
                  Production 24/7 path: {worker.deploymentLimitation.recommendedProductionArchitecture.join(' • ')}
                </div>
              </div>
            </div>

            {/* Worker Metric Strip */}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
              <div className="bg-[#080E1A] border border-[#1A2844] rounded p-3 space-y-1">
                <div className="text-slate-400 flex items-center gap-1.5">
                  <Cpu className="w-3.5 h-3.5 text-teal-400" />
                  Worker State
                </div>
                <div className="flex items-center gap-2">
                  <StatusBadge label={worker.status} tone={workerTone} />
                  <span className="text-[11px] text-slate-400 tabular">PID {worker.pid}</span>
                </div>
                <div className="text-[11px] text-slate-400 tabular">
                  Interval: {worker.intervalSec}s · Hash: <span className="font-mono">{worker.configHash}</span>
                </div>
              </div>

              <div className="bg-[#080E1A] border border-[#1A2844] rounded p-3 space-y-1">
                <div className="text-slate-400 flex items-center gap-1.5">
                  <Lock className="w-3.5 h-3.5 text-sky-400" />
                  Overlapping-Scan Lock
                </div>
                <div className="flex items-center gap-2">
                  <StatusBadge
                    label={worker.lock.locked ? 'LOCKED' : 'UNLOCKED'}
                    tone={worker.lock.locked ? 'warn' : 'pass'}
                  />
                  <span className="text-[11px] text-slate-400 tabular">
                    Stale Recovered: {worker.lock.staleRecoveredCount}
                  </span>
                </div>
                <div className="text-[11px] text-slate-400 tabular truncate">
                  {worker.lock.locked ? `Lock ${worker.lock.lockId} (PID ${worker.lock.ownerPid})` : 'No active scan lock'}
                </div>
              </div>

              <div className="bg-[#080E1A] border border-[#1A2844] rounded p-3 space-y-1">
                <div className="text-slate-400">Cycle Telemetry</div>
                <div className="text-slate-100 font-semibold tabular">
                  {worker.totalCyclesRun} run · {worker.totalCyclesSkippedLocked} skipped · {worker.totalCyclesFailed} failed
                </div>
                <div className="text-[11px] text-slate-400 tabular">
                  Last Cycle: {worker.lastCycleAt ? formatTimestamp(worker.lastCycleAt, settings.timezone) : 'Never'}
                </div>
              </div>

              <div className="bg-[#080E1A] border border-[#1A2844] rounded p-3 space-y-1">
                <div className="text-slate-400">Next Scheduled Tick</div>
                <div className="text-teal-300 font-mono text-[11px] tabular">
                  {worker.nextScheduledAt
                    ? formatTimestamp(worker.nextScheduledAt, settings.timezone)
                    : 'Scheduler paused'}
                </div>
                <div className="text-[11px] text-slate-400 tabular">
                  Last OK: {worker.lastSuccessfulScanAt ? formatTimestamp(worker.lastSuccessfulScanAt, settings.timezone) : 'Pending'}
                </div>
              </div>
            </div>

            {worker.threeProfileCoverage && (
              <div className="bg-[#080E1A] border border-[#1A2844] rounded p-3 text-xs flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-slate-300 font-medium">3-Profile Scanner Coverage:</span>
                  <StatusBadge
                    label={
                      worker.threeProfileCoverage.allThreeProfilesActive
                        ? 'ALL 3 PROFILES ACTIVE'
                        : `PROFILE: ${worker.threeProfileCoverage.activeProfile}`
                    }
                    tone={worker.threeProfileCoverage.allThreeProfilesActive ? 'pass' : 'warn'}
                  />
                  <StatusBadge
                    label={`MAJOR ${worker.threeProfileCoverage.majorActive ? 'ON' : 'OFF'}`}
                    tone={worker.threeProfileCoverage.majorActive ? 'pass' : 'neutral'}
                  />
                  <StatusBadge
                    label={`MID-CAP ${worker.threeProfileCoverage.midCapActive ? 'ON' : 'OFF'}`}
                    tone={worker.threeProfileCoverage.midCapActive ? 'pass' : 'neutral'}
                  />
                  <StatusBadge
                    label={`MICRO-CAP ${worker.threeProfileCoverage.microCapActive ? 'ON' : 'OFF'}`}
                    tone={worker.threeProfileCoverage.microCapActive ? 'pass' : 'neutral'}
                  />
                </div>
                <div className="text-[11px] text-slate-400 tabular">
                  Waiting Queues — Major: {worker.threeProfileCoverage.queuesWaiting.major} · Mid:{' '}
                  {worker.threeProfileCoverage.queuesWaiting.midCap} · Micro:{' '}
                  {worker.threeProfileCoverage.queuesWaiting.microCap}
                </div>
              </div>
            )}

            {/* Startup / Lock Recovery Notes */}
            {worker.recoveryNotes.length > 0 && (
              <div className="bg-[#080E1A] border border-[#1A2844] rounded p-3 text-xs space-y-1">
                <div className="text-slate-300 font-medium">Restart & Lock Recovery Audit</div>
                {worker.recoveryNotes.map((note, idx) => (
                  <div key={idx} className="text-[11px] text-sky-300">
                    • {note}
                  </div>
                ))}
              </div>
            )}

            {/* Recent Worker Cycles */}
            <div>
              <div className="text-xs font-medium text-slate-300 mb-2">
                Recent Worker Scan Cycles ({worker.recentCycles.length})
              </div>
              {worker.recentCycles.length === 0 ? (
                <div className="bg-[#080E1A] border border-[#1A2844] rounded p-4 text-xs text-slate-400 text-center">
                  No worker cycles recorded yet. Click &ldquo;Run Single Cycle&rdquo; or start the scheduler.
                </div>
              ) : (
                <div className="overflow-x-auto border border-[#1A2844] rounded">
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="bg-[#0A1120] border-b border-[#1A2844] text-slate-400 text-left">
                        <th className="py-2 px-3 font-medium">Cycle ID</th>
                        <th className="py-2 px-3 font-medium">Trigger</th>
                        <th className="py-2 px-3 font-medium">Status</th>
                        <th className="py-2 px-3 font-medium text-right">Duration</th>
                        <th className="py-2 px-3 font-medium text-right">Assets / Venues</th>
                        <th className="py-2 px-3 font-medium">Completed</th>
                        <th className="py-2 px-3 font-medium">Detail</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#15223D]">
                      {worker.recentCycles.slice(0, 8).map((c) => (
                        <tr key={c.cycleId} className="hover:bg-[#111C33]">
                          <td className="py-2 px-3 font-mono text-[11px] text-slate-300">{c.cycleId}</td>
                          <td className="py-2 px-3 text-slate-300">{c.trigger}</td>
                          <td className="py-2 px-3">
                            <StatusBadge
                              label={c.status}
                              tone={
                                c.status === 'SUCCESS'
                                  ? 'pass'
                                  : c.status === 'PARTIAL' || c.status === 'SKIPPED_LOCKED'
                                    ? 'warn'
                                    : 'fail'
                              }
                            />
                          </td>
                          <td className="py-2 px-3 text-right tabular text-slate-300">{c.durationMs} ms</td>
                          <td className="py-2 px-3 text-right tabular text-teal-300">
                            {c.evaluatedAssets} / {c.preferredVenuesResolved}
                          </td>
                          <td className="py-2 px-3 tabular text-slate-400 whitespace-nowrap">
                            {formatTimestamp(c.completedAt, settings.timezone)}
                          </td>
                          <td className="py-2 px-3 text-slate-300 max-w-xs truncate" title={[...c.errors, ...c.notes].join(' | ')}>
                            {c.errors[0] ?? c.notes[0] ?? '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        )}
      </TerminalCard>

      {/* Real-Time Exchange WebSocket Streaming Layer + REST Fallback */}
      {worker && (
        <TerminalCard
          title="Real-Time Exchange Streaming Layer (WebSocket + REST Fallback)"
          subtitle="Public futures bookTicker / ticker streams with strict host allowlist, exponential reconnect, and automatic REST fallback"
          action={
            <div className="flex items-center gap-2">
              {worker.streamStatus.active ? (
                <ActionButton
                  variant="secondary"
                  onClick={() => handleToggleStream(false)}
                  loading={busyAction === 'stream'}
                >
                  Stop Streams
                </ActionButton>
              ) : (
                <ActionButton
                  variant="secondary"
                  onClick={() => handleToggleStream(true)}
                  loading={busyAction === 'stream'}
                >
                  <Radio className="w-3.5 h-3.5" />
                  Connect Public Streams
                </ActionButton>
              )}
            </div>
          }
        >
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-3 text-xs">
            {worker.streamStatus.exchanges.map((ex) => (
              <div key={ex.exchange} className="bg-[#080E1A] border border-[#1A2844] rounded p-3 space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="font-semibold uppercase text-slate-100">{ex.exchange}</span>
                  <StatusBadge
                    label={ex.state}
                    tone={
                      ex.state === 'CONNECTED'
                        ? 'pass'
                        : ex.state === 'DEGRADED_REST_FALLBACK' || ex.state === 'CONNECTING'
                          ? 'warn'
                          : ex.state === 'ERROR'
                            ? 'fail'
                            : 'neutral'
                    }
                  />
                </div>
                <div className="text-[11px] text-slate-400 font-mono truncate" title={ex.endpoint}>
                  {ex.endpoint}
                </div>
                <div className="text-[11px] text-slate-300 tabular">
                  Transport: {ex.transport} · Msgs: {ex.messagesReceived.toLocaleString()}
                </div>
                <div className="text-[11px] text-slate-400 tabular">
                  Reconnects: {ex.reconnectAttempts} · Subscribed: {ex.subscribedSymbols.length}
                </div>
                {ex.lastError && (
                  <div className="text-[11px] text-rose-300 truncate" title={ex.lastError}>
                    {ex.lastError}
                  </div>
                )}
              </div>
            ))}
          </div>
        </TerminalCard>
      )}

      {/* Multi-Exchange Best-Venue Execution Quality Selector */}
      <TerminalCard
        title="Best-Venue Execution-Quality Selector (4-Exchange Ranking)"
        subtitle="Ranks Binance, Bybit, Bitget, and OKX live by verified contract, spread, VWAP slippage, visible depth, book age, and directional funding"
        action={
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="Canonical asset"
              value={venueAsset}
              onChange={(e) => setVenueAsset(e.target.value)}
              className="bg-[#080E1A] border border-[#1E2E4A] text-slate-200 text-xs rounded px-2 py-1"
            >
              {QUICK_ASSETS.map((a) => (
                <option key={a} value={a}>
                  {a}
                </option>
              ))}
            </select>
            <select
              aria-label="Direction"
              value={venueSide}
              onChange={(e) => setVenueSide(e.target.value as 'LONG' | 'SHORT')}
              className="bg-[#080E1A] border border-[#1E2E4A] text-slate-200 text-xs rounded px-2 py-1"
            >
              <option value="LONG">LONG</option>
              <option value="SHORT">SHORT</option>
            </select>
            <ActionButton onClick={handleRankVenues} loading={venueLoading}>
              <Layers className="w-3.5 h-3.5" />
              Rank Live Venues
            </ActionButton>
          </div>
        }
      >
        {venueError && (
          <div className="mb-3">
            <ErrorBanner title="Venue Ranking Failed" message={venueError} onRetry={handleRankVenues} />
          </div>
        )}

        {!venueResult ? (
          <div className="text-xs text-slate-400 py-3">
            Select a canonical asset and direction, then click &ldquo;Rank Live Venues&rdquo; to evaluate real-time execution quality across all 4 supported USDT perpetual exchanges.
          </div>
        ) : (
          <div className="space-y-3 text-xs">
            <div className="bg-[#080E1A] border border-[#1A2844] rounded p-3 flex flex-wrap items-center justify-between gap-2">
              <div className="space-y-0.5">
                <div className="text-slate-100 font-semibold">
                  Preferred Venue:{' '}
                  <span className="text-teal-300">
                    {venueResult.preferredExchange
                      ? `${venueResult.preferredExchange.toUpperCase()} (${venueResult.preferredSymbol})`
                      : 'NONE — ALL VENUES BLOCKED/FAILED'}
                  </span>
                </div>
                <div className="text-[11px] text-slate-400">{venueResult.selectionRationale}</div>
              </div>
              <StatusBadge
                label={`${venueResult.status} (${venueResult.eligibleVenueCount}/${venueResult.totalVenuesChecked})`}
                tone={venueResult.status === 'PASS' ? 'pass' : venueResult.status === 'BLOCKED' ? 'warn' : 'fail'}
              />
            </div>

            <div className="overflow-x-auto border border-[#1A2844] rounded">
              <table className="w-full text-xs">
                <thead>
                  <tr className="bg-[#0A1120] border-b border-[#1A2844] text-slate-400 text-left">
                    <th className="py-2 px-3 font-medium">Rank</th>
                    <th className="py-2 px-3 font-medium">Exchange</th>
                    <th className="py-2 px-3 font-medium">Symbol</th>
                    <th className="py-2 px-3 font-medium">Status</th>
                    <th className="py-2 px-3 font-medium text-right">Spread</th>
                    <th className="py-2 px-3 font-medium text-right">Slippage</th>
                    <th className="py-2 px-3 font-medium text-right">Visible Depth</th>
                    <th className="py-2 px-3 font-medium text-right">Adv. Funding</th>
                    <th className="py-2 px-3 font-medium text-right">Penalty</th>
                    <th className="py-2 px-3 font-medium">Notes / Failure</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#15223D]">
                  {venueResult.venues.map((v) => (
                    <tr key={v.exchange} className="hover:bg-[#111C33]">
                      <td className="py-2 px-3 tabular font-semibold text-teal-300">
                        {v.rank !== null ? `#${v.rank}` : '—'}
                      </td>
                      <td className="py-2 px-3 uppercase font-semibold text-slate-100">{v.exchange}</td>
                      <td className="py-2 px-3 font-mono text-slate-300">{v.exchangeSymbol ?? '—'}</td>
                      <td className="py-2 px-3">
                        <StatusBadge
                          label={v.status}
                          tone={v.status === 'PASS' ? 'pass' : v.status === 'BLOCKED' ? 'warn' : 'fail'}
                        />
                      </td>
                      <td className="py-2 px-3 text-right tabular text-slate-200">
                        {v.spreadBps !== null ? `${v.spreadBps.toFixed(2)} bps` : '—'}
                      </td>
                      <td className="py-2 px-3 text-right tabular text-slate-200">
                        {v.estimatedSlippageBps !== null ? `${v.estimatedSlippageBps.toFixed(2)} bps` : '—'}
                      </td>
                      <td className="py-2 px-3 text-right tabular text-slate-200">
                        {v.visibleDepthUsdt !== null ? `$${Math.round(v.visibleDepthUsdt).toLocaleString()}` : '—'}
                      </td>
                      <td className="py-2 px-3 text-right tabular text-slate-200">
                        {v.adverseFundingCostBps !== null ? `${v.adverseFundingCostBps.toFixed(2)} bps` : '—'}
                      </td>
                      <td className="py-2 px-3 text-right tabular font-mono text-teal-300">
                        {v.compositePenaltyScore !== null ? v.compositePenaltyScore.toFixed(2) : '—'}
                      </td>
                      <td
                        className="py-2 px-3 text-rose-300 max-w-xs truncate"
                        title={v.rejectionReasons.join(' | ')}
                      >
                        {v.rejectionReasons[0] ?? 'All checks passed'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </TerminalCard>
    </div>
  );
};
