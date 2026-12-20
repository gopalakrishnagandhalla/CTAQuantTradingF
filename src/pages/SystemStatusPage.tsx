import React, { useCallback, useEffect, useState } from 'react';
import { Activity, AlertTriangle, Database, Radio, RefreshCw, ShieldCheck } from 'lucide-react';
import { StatusBadge } from '../components/StatusBadge.tsx';
import { WorkerOperationsPanel } from '../components/WorkerOperationsPanel.tsx';
import {
  ActionButton,
  CapabilityMatrixTable,
  ErrorBanner,
  SkeletonRows,
  TerminalCard,
} from '../components/ui.tsx';
import type { MarketStreamStatus, UserSettings } from '../types/market.ts';
import { api, type SystemStatusResponse } from '../utils/api.ts';
import { formatTimestamp, formatUtcIso } from '../utils/format.ts';

interface SystemStatusPageProps {
  status: SystemStatusResponse | null;
  loading: boolean;
  error: string | null;
  settings: UserSettings;
  onRefresh: () => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatUptime(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

export const SystemStatusPage: React.FC<SystemStatusPageProps> = ({
  status,
  loading,
  error,
  settings,
  onRefresh,
}) => {
  const [probing, setProbing] = useState(false);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [probedStatus, setProbedStatus] = useState<SystemStatusResponse | null>(null);
  const [feedHealth, setFeedHealth] = useState<
    | (MarketStreamStatus & {
        corruptStorageWarnings?: Array<{
          filePath: string;
          backupPath: string | null;
          error: string;
          detectedAt: string;
        }>;
      })
    | null
  >(null);

  const activeStatus = probedStatus ?? status;

  const fetchFeedHealth = useCallback(async () => {
    try {
      const data = await api.getFeedHealth(settings.apiBaseUrl);
      setFeedHealth(data);
    } catch {
      // Optional telemetry panel; ignore transient errors silently
    }
  }, [settings.apiBaseUrl]);

  useEffect(() => {
    void fetchFeedHealth();
  }, [fetchFeedHealth]);

  const handleRunProbe = async () => {
    setProbing(true);
    setProbeError(null);
    try {
      const fresh = await api.probeSystemHealth(settings.apiBaseUrl);
      setProbedStatus(fresh);
      onRefresh();
      void fetchFeedHealth();
    } catch (e: unknown) {
      setProbeError(e instanceof Error ? e.message : 'Live provider probe failed');
    } finally {
      setProbing(false);
    }
  };

  return (
    <div className="space-y-5">
      <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold text-slate-100">System Monitoring, API, Provider & Storage Health</h1>
          <p className="text-xs text-slate-400 mt-0.5">
            Live backend telemetry, API latency and error rates, external exchange failure monitoring, database read/write health checks, and deployment security posture.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <ActionButton variant="secondary" onClick={handleRunProbe} loading={probing}>
            {!probing && <Radio className="w-3.5 h-3.5" />}
            Probe All Providers
          </ActionButton>
          <ActionButton
            onClick={() => {
              setProbedStatus(null);
              onRefresh();
            }}
            loading={loading}
          >
            {!loading && <RefreshCw className="w-3.5 h-3.5" />}
            Refresh Telemetry
          </ActionButton>
        </div>
      </div>

      {error && <ErrorBanner title="Backend Health Check Failed" message={error} onRetry={onRefresh} />}
      {probeError && <ErrorBanner title="Live Provider Probe Failed" message={probeError} onRetry={handleRunProbe} />}

      {loading && !activeStatus && (
        <TerminalCard title="Loading System Telemetry" noPadding>
          <SkeletonRows rows={6} cols={5} />
        </TerminalCard>
      )}

      {activeStatus && (
        <>
          {/* Top Status Summary */}
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-4 text-xs">
            <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 space-y-1.5">
              <div className="text-slate-400">Backend Runtime</div>
              <div>
                <StatusBadge label={activeStatus.backendStatus} />
              </div>
              <div className="text-[11px] text-slate-500 tabular">UTC: {formatUtcIso(activeStatus.serverUtcTime)}</div>
              <div className="text-[11px] text-slate-500 tabular">
                Local: {formatTimestamp(activeStatus.serverUtcTime, settings.timezone)}
              </div>
              {activeStatus.apiHealth && (
                <div className="text-[11px] text-teal-300 tabular">
                  Uptime: {formatUptime(activeStatus.apiHealth.uptimeSec)}
                </div>
              )}
            </div>

            <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 space-y-1.5">
              <div className="text-slate-400">Execution & Safety Locks</div>
              <div>
                <StatusBadge label="EXECUTION DISABLED" tone="pass" />
              </div>
              <div className="text-[11px] text-slate-400 tabular">
                executionEnabled: {String(activeStatus.executionEnabled)}
              </div>
              <div className="text-[11px] text-slate-400 tabular">
                signalApproved: {String(activeStatus.signalApprovedDefault)}
              </div>
              <div className="text-[11px] text-emerald-300">Secrets isolated to server env</div>
            </div>

            <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 space-y-1.5">
              <div className="text-slate-400">Database & Storage Probe</div>
              <div>
                <StatusBadge
                  label={activeStatus.databaseHealth?.status ?? 'UNKNOWN'}
                  tone={
                    activeStatus.databaseHealth?.status === 'HEALTHY'
                      ? 'pass'
                      : activeStatus.databaseHealth?.status === 'DEGRADED'
                        ? 'warn'
                        : 'fail'
                  }
                />
              </div>
              {activeStatus.databaseHealth && (
                <>
                  <div className="text-[11px] text-slate-300 tabular">
                    R/W Probe: {activeStatus.databaseHealth.readWriteProbeOk ? 'PASS' : 'FAIL'} ({activeStatus.databaseHealth.probeLatencyMs} ms)
                  </div>
                  <div className="text-[11px] text-teal-300 tabular">
                    Disk: {formatBytes(activeStatus.databaseHealth.diskUsageBytes)} · {activeStatus.databaseHealth.totalStoredCandles.toLocaleString()} candles
                  </div>
                </>
              )}
            </div>

            <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 space-y-1.5">
              <div className="text-slate-400">API Request Telemetry</div>
              <div>
                <StatusBadge
                  label={
                    activeStatus.apiHealth && activeStatus.apiHealth.serverErrorCount === 0
                      ? 'ZERO 5XX ERRORS'
                      : `${activeStatus.apiHealth?.serverErrorCount ?? 0} SERVER ERRORS`
                  }
                  tone={activeStatus.apiHealth && activeStatus.apiHealth.serverErrorCount === 0 ? 'pass' : 'fail'}
                />
              </div>
              {activeStatus.apiHealth && (
                <>
                  <div className="text-[11px] text-slate-300 tabular">
                    Requests: {activeStatus.apiHealth.totalRequests} · Err Rate: {activeStatus.apiHealth.errorRatePct}%
                  </div>
                  <div className="text-[11px] text-slate-400 tabular">
                    Latency Avg/P95: {activeStatus.apiHealth.avgLatencyMs}ms / {activeStatus.apiHealth.p95LatencyMs}ms
                  </div>
                </>
              )}
            </div>
          </div>

          {/* API Health + Database Health Detailed Panels */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {activeStatus.apiHealth && (
              <TerminalCard
                title="API Health & Process Telemetry"
                subtitle="Live Express API request accounting, latency percentiles, rate-limit hits, and memory footprint"
                action={<Activity className="w-4 h-4 text-teal-400" />}
              >
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 text-xs">
                  <div className="bg-[#080E1A] border border-[#1A2844] rounded p-2.5">
                    <div className="text-slate-400 text-[11px]">Total /api Requests</div>
                    <div className="text-base font-semibold text-slate-100 tabular mt-0.5">
                      {activeStatus.apiHealth.totalRequests}
                    </div>
                  </div>
                  <div className="bg-[#080E1A] border border-[#1A2844] rounded p-2.5">
                    <div className="text-slate-400 text-[11px]">2xx/3xx Success</div>
                    <div className="text-base font-semibold text-emerald-300 tabular mt-0.5">
                      {activeStatus.apiHealth.successCount}
                    </div>
                  </div>
                  <div className="bg-[#080E1A] border border-[#1A2844] rounded p-2.5">
                    <div className="text-slate-400 text-[11px]">4xx / 5xx Errors</div>
                    <div className="text-base font-semibold text-amber-300 tabular mt-0.5">
                      {activeStatus.apiHealth.clientErrorCount} / {activeStatus.apiHealth.serverErrorCount}
                    </div>
                  </div>
                  <div className="bg-[#080E1A] border border-[#1A2844] rounded p-2.5">
                    <div className="text-slate-400 text-[11px]">Rate-Limit (429)</div>
                    <div className="text-base font-semibold text-slate-200 tabular mt-0.5">
                      {activeStatus.apiHealth.rateLimitedCount}
                    </div>
                  </div>
                  <div className="bg-[#080E1A] border border-[#1A2844] rounded p-2.5">
                    <div className="text-slate-400 text-[11px]">Avg / P95 Latency</div>
                    <div className="text-base font-semibold text-teal-300 tabular mt-0.5">
                      {activeStatus.apiHealth.avgLatencyMs} / {activeStatus.apiHealth.p95LatencyMs} ms
                    </div>
                  </div>
                  <div className="bg-[#080E1A] border border-[#1A2844] rounded p-2.5">
                    <div className="text-slate-400 text-[11px]">Heap / RSS Memory</div>
                    <div className="text-base font-semibold text-slate-200 tabular mt-0.5">
                      {activeStatus.apiHealth.memoryHeapUsedMb} / {activeStatus.apiHealth.memoryRssMb} MB
                    </div>
                  </div>
                </div>
              </TerminalCard>
            )}

            {activeStatus.databaseHealth && (
              <TerminalCard
                title="Database & Persistent Storage Health"
                subtitle={activeStatus.databaseHealth.storageEngine}
                action={<Database className="w-4 h-4 text-teal-400" />}
              >
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 text-xs">
                  <div className="bg-[#080E1A] border border-[#1A2844] rounded p-2.5">
                    <div className="text-slate-400 text-[11px]">Read/Write Probe</div>
                    <div className="mt-1">
                      <StatusBadge
                        label={activeStatus.databaseHealth.readWriteProbeOk ? 'HEALTHY' : 'FAILED'}
                        tone={activeStatus.databaseHealth.readWriteProbeOk ? 'pass' : 'fail'}
                      />
                    </div>
                  </div>
                  <div className="bg-[#080E1A] border border-[#1A2844] rounded p-2.5">
                    <div className="text-slate-400 text-[11px]">Historical Datasets</div>
                    <div className="text-base font-semibold text-slate-100 tabular mt-0.5">
                      {activeStatus.databaseHealth.historicalDatasetsCount}{' '}
                      <span className="text-[11px] text-slate-400">
                        ({activeStatus.databaseHealth.datasetsWithGaps} w/ gaps)
                      </span>
                    </div>
                  </div>
                  <div className="bg-[#080E1A] border border-[#1A2844] rounded p-2.5">
                    <div className="text-slate-400 text-[11px]">Stored Closed Candles</div>
                    <div className="text-base font-semibold text-teal-300 tabular mt-0.5">
                      {activeStatus.databaseHealth.totalStoredCandles.toLocaleString()}
                    </div>
                  </div>
                  <div className="bg-[#080E1A] border border-[#1A2844] rounded p-2.5">
                    <div className="text-slate-400 text-[11px]">Paper Trades</div>
                    <div className="text-base font-semibold text-slate-100 tabular mt-0.5">
                      {activeStatus.databaseHealth.paperTradeCount}
                    </div>
                  </div>
                  <div className="bg-[#080E1A] border border-[#1A2844] rounded p-2.5">
                    <div className="text-slate-400 text-[11px]">Backtest Runs</div>
                    <div className="text-base font-semibold text-slate-100 tabular mt-0.5">
                      {activeStatus.databaseHealth.backtestRunCount}
                    </div>
                  </div>
                  <div className="bg-[#080E1A] border border-[#1A2844] rounded p-2.5">
                    <div className="text-slate-400 text-[11px]">Persisted Alerts</div>
                    <div className="text-base font-semibold text-slate-100 tabular mt-0.5">
                      {activeStatus.databaseHealth.alertHistoryCount}
                    </div>
                  </div>
                </div>
                {activeStatus.databaseHealth.error && (
                  <div className="text-xs text-rose-300 mt-2">{activeStatus.databaseHealth.error}</div>
                )}
              </TerminalCard>
            )}
          </div>

          {/* External Market-Data & Notification Providers */}
          <TerminalCard title="External Market-Data & Notification Providers" noPadding>
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-[#1A2844] text-slate-400 text-left bg-[#0A1120]">
                    <th className="py-2.5 px-4 font-medium">Provider</th>
                    <th className="py-2.5 px-3 font-medium">Status</th>
                    <th className="py-2.5 px-3 font-medium text-right">Latency</th>
                    <th className="py-2.5 px-3 font-medium text-right">HTTP</th>
                    <th className="py-2.5 px-3 font-medium text-right">Total Req</th>
                    <th className="py-2.5 px-3 font-medium text-right">Failed</th>
                    <th className="py-2.5 px-3 font-medium text-right">Fail Rate</th>
                    <th className="py-2.5 px-3 font-medium text-right">429s</th>
                    <th className="py-2.5 px-3 font-medium">Last Success</th>
                    <th className="py-2.5 px-4 font-medium">Last Error (Sanitized)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#15223D]">
                  {activeStatus.providers.map((p) => {
                    const failRate =
                      p.totalRequests > 0 ? `${((p.failedRequests / p.totalRequests) * 100).toFixed(1)}%` : '—';
                    return (
                      <tr key={p.provider} className="hover:bg-[#111C33]">
                        <td className="py-2.5 px-4 font-semibold uppercase text-slate-100">{p.provider}</td>
                        <td className="py-2.5 px-3">
                          <StatusBadge label={p.status} />
                        </td>
                        <td className="py-2.5 px-3 tabular text-right text-slate-200">
                          {p.lastLatencyMs !== null ? `${p.lastLatencyMs} ms` : '—'}
                        </td>
                        <td className="py-2.5 px-3 tabular text-right text-slate-300">{p.lastHttpStatus ?? '—'}</td>
                        <td className="py-2.5 px-3 tabular text-right text-slate-300">{p.totalRequests}</td>
                        <td className="py-2.5 px-3 tabular text-right text-slate-300">{p.failedRequests}</td>
                        <td className="py-2.5 px-3 tabular text-right text-slate-300">{failRate}</td>
                        <td className="py-2.5 px-3 tabular text-right text-slate-300">{p.rateLimitErrors}</td>
                        <td className="py-2.5 px-3 tabular text-slate-400 whitespace-nowrap">
                          {formatTimestamp(p.lastSuccessAt, settings.timezone)}
                        </td>
                        <td className="py-2.5 px-4 text-rose-300 max-w-xs truncate" title={p.lastError ?? ''}>
                          {p.lastError ?? 'None'}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </TerminalCard>

          {/* Provider Failure Monitoring Log */}
          <TerminalCard
            title={`Provider Failure Event Monitor (${activeStatus.providerFailures?.length ?? 0})`}
            subtitle="Recent outbound API errors, rate limits, timeouts, and regional blocks (sensitive tokens redacted)"
            action={<AlertTriangle className="w-4 h-4 text-amber-400" />}
            noPadding
          >
            {!activeStatus.providerFailures || activeStatus.providerFailures.length === 0 ? (
              <div className="p-6 text-center text-xs text-slate-400">
                No provider failures recorded since server startup. Use &ldquo;Probe All Providers&rdquo; to test live upstream connectivity.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="border-b border-[#1A2844] text-slate-400 text-left bg-[#0A1120]">
                      <th className="py-2 px-4 font-medium">Timestamp</th>
                      <th className="py-2 px-3 font-medium">Provider</th>
                      <th className="py-2 px-3 font-medium text-right">HTTP</th>
                      <th className="py-2 px-3 font-medium text-right">Latency</th>
                      <th className="py-2 px-4 font-medium">Failure Detail</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#15223D]">
                    {activeStatus.providerFailures.map((ev) => (
                      <tr key={ev.id} className="hover:bg-[#111C33]">
                        <td className="py-2 px-4 tabular text-slate-400 whitespace-nowrap">
                          {formatTimestamp(ev.timestamp, settings.timezone)}
                        </td>
                        <td className="py-2 px-3 font-semibold uppercase text-slate-200">{ev.provider}</td>
                        <td className="py-2 px-3 tabular text-right text-amber-300">{ev.httpStatus ?? 'NET'}</td>
                        <td className="py-2 px-3 tabular text-right text-slate-300">{ev.latencyMs} ms</td>
                        <td className="py-2 px-4 text-rose-300">{ev.error}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </TerminalCard>

          {/* Deployment & Security Configuration Posture */}
          {activeStatus.deploymentConfig && (
            <TerminalCard
              title="Deployment & Security Configuration Posture"
              subtitle="Runtime verification of deployment settings, liveness probe, and credential isolation"
              action={<ShieldCheck className="w-4 h-4 text-emerald-400" />}
            >
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
                <div className="bg-[#080E1A] border border-[#1A2844] rounded p-3">
                  <div className="text-slate-400 text-[11px]">Runtime Mode / Port</div>
                  <div className="text-slate-100 font-mono mt-1">
                    {activeStatus.deploymentConfig.nodeEnv} · :{activeStatus.deploymentConfig.port}
                  </div>
                </div>
                <div className="bg-[#080E1A] border border-[#1A2844] rounded p-3">
                  <div className="text-slate-400 text-[11px]">Liveness Probe & Bundle</div>
                  <div className="text-slate-100 font-mono mt-1">
                    {activeStatus.deploymentConfig.healthEndpoint} ·{' '}
                    {activeStatus.deploymentConfig.distBundlePresent ? 'dist/ READY' : 'DEV MODE'}
                  </div>
                </div>
                <div className="bg-[#080E1A] border border-[#1A2844] rounded p-3">
                  <div className="text-slate-400 text-[11px]">Server Credentials</div>
                  <div className="text-slate-200 mt-1">
                    Telegram: {activeStatus.deploymentConfig.telegramCredentialsConfigured ? 'SET' : 'UNSET'} · CoinGecko:{' '}
                    {activeStatus.deploymentConfig.coingeckoKeyConfigured ? 'KEY SET' : 'PUBLIC TIER'}
                  </div>
                </div>
                <div className="bg-[#080E1A] border border-[#1A2844] rounded p-3">
                  <div className="text-slate-400 text-[11px]">Execution & Secret Policy</div>
                  <div className="text-emerald-300 mt-1">
                    execution_enabled=false · Server-only secrets
                  </div>
                </div>
              </div>
            </TerminalCard>
          )}

          {feedHealth && (
            <TerminalCard
              title="Live Feed Quality (Per-Asset)"
              subtitle={`Rotating REST fallback queue coverage: ${feedHealth.fallbackQueueCoveragePct ?? 0}% · Corrupt storage warnings: ${feedHealth.corruptStorageWarnings?.length ?? 0}`}
              action={<Radio className="w-4 h-4 text-teal-400" />}
              noPadding
            >
              {feedHealth.corruptStorageWarnings && feedHealth.corruptStorageWarnings.length > 0 && (
                <div className="p-3 bg-amber-950/30 border-b border-amber-500/30 text-xs text-amber-200 space-y-1">
                  <div className="font-semibold">Quarantined Corrupt Storage Files</div>
                  {feedHealth.corruptStorageWarnings.map((w) => (
                    <div key={`${w.filePath}-${w.detectedAt}`} className="font-mono text-[11px] text-amber-100/90">
                      {w.filePath} {w.backupPath ? `→ ${w.backupPath}` : ''} ({w.error})
                    </div>
                  ))}
                </div>
              )}
              {!feedHealth.assetHealth || feedHealth.assetHealth.length === 0 ? (
                <div className="p-5 text-center text-xs text-slate-400">
                  No per-asset feed telemetry recorded yet. Subscribe to live streams to populate freshness and exchange lag metrics.
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="border-b border-[#1A2844] text-slate-400 text-left bg-[#0A1120]">
                        <th className="py-2 px-4 font-medium">Asset</th>
                        <th className="py-2 px-3 font-medium">Exchange</th>
                        <th className="py-2 px-3 font-medium">Transport</th>
                        <th className="py-2 px-3 font-medium">Freshness</th>
                        <th className="py-2 px-3 font-medium text-right">Age</th>
                        <th className="py-2 px-3 font-medium text-right">Exch Lag</th>
                        <th className="py-2 px-4 font-medium text-right">Spread</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#15223D]">
                      {feedHealth.assetHealth.map((row) => (
                        <tr key={`${row.exchange}-${row.exchangeSymbol}`} className="hover:bg-[#111C33]">
                          <td className="py-2 px-4 font-semibold text-slate-100">{row.canonicalAssetId}</td>
                          <td className="py-2 px-3 uppercase text-slate-300">{row.exchange}</td>
                          <td className="py-2 px-3 font-mono text-[11px] text-slate-300">{row.transport}</td>
                          <td className="py-2 px-3">
                            <StatusBadge label={row.stale ? 'STALE' : 'FRESH'} tone={row.stale ? 'warn' : 'pass'} />
                          </td>
                          <td className="py-2 px-3 tabular text-right text-slate-200">
                            {row.ageMs !== null ? `${(row.ageMs / 1000).toFixed(1)}s` : '—'}
                          </td>
                          <td className="py-2 px-3 tabular text-right text-slate-300">
                            {row.exchangeLagMs !== null ? `${row.exchangeLagMs} ms` : '—'}
                          </td>
                          <td className="py-2 px-4 tabular text-right text-slate-300">
                            {row.spreadBps !== null ? `${row.spreadBps.toFixed(2)} bps` : '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </TerminalCard>
          )}

          <WorkerOperationsPanel settings={settings} />

          <TerminalCard
            title="Module Readiness & Planned Capabilities"
            subtitle="Explicit status labels distinguishing active modules from planned or permanently disabled capabilities"
            noPadding
          >
            <CapabilityMatrixTable />
          </TerminalCard>
        </>
      )}
    </div>
  );
};
