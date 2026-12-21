import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type {
  AutoSignalConfig,
  ProfileQueueCounts,
  ProfileScanMetricsMap,
  ScanIntervalSec,
  ThreeProfileCoverageStatus,
  WorkerCycleSummary,
  WorkerDeploymentLimitation,
  WorkerLifecycleStatus,
  WorkerLockInfo,
  WorkerStatusSnapshot,
} from '../../src/types/market.ts';
import { checkAndDispatchScheduledDigests } from '../engines/performanceDigest.ts';
import { runSignalLifecycleMonitorCycle } from '../engines/signalLifecycleMonitor.ts';
import { dispatchSystemFailureAlert, retryFailedSignalNotifications } from '../engines/signalNotifier.ts';
import { runAutomatedSignalPipeline } from '../engines/signalPipeline.ts';
import { marketStreamManager } from '../providers/streamManager.ts';
import { realtimeEventBus } from '../realtime/eventBus.ts';
import { atomicWriteJsonFile } from '../storage/fileMutex.ts';
import {
  computeAutoSignalConfigHash,
  loadAutoSignalConfig,
  saveAutoSignalConfig,
} from '../storage/signalConfigStore.ts';
import { listPublishedSignals } from '../storage/signalPublicationStore.ts';

interface PersistedLockFile {
  lockId: string;
  ownerPid: number;
  acquiredAt: string;
  expiresAt: string;
  expiresAtMs: number;
}

interface PersistedWorkerState {
  desiredRunning: boolean;
  totalCyclesRun: number;
  totalCyclesSkippedLocked: number;
  totalCyclesFailed: number;
  staleRecoveredCount: number;
  lastCycleAt: string | null;
  lastSuccessfulScanAt?: string | null;
  recentCycles: WorkerCycleSummary[];
  updatedAt: string;
}

export interface CycleExecutionResult {
  status: 'SUCCESS' | 'PARTIAL' | 'FAILED';
  evaluatedAssets: number;
  preferredVenuesResolved: number;
  discoveryId?: string | null;
  profileAEligible?: number;
  profileBEligible?: number;
  profileMidCapEligible?: number;
  profileMicroCapEligible?: number;
  profileMetrics?: ProfileScanMetricsMap;
  queuesWaiting?: ProfileQueueCounts;
  allThreeProfilesScanned?: boolean;
  pipelineRunId?: string | null;
  qualifiedCandidates?: number;
  errors: string[];
  notes: string[];
}

export type WorkerCycleExecutor = (context: {
  cycleId: string;
  trigger: 'SCHEDULED' | 'MANUAL' | 'RECOVERY';
  config: AutoSignalConfig;
  configHash: string;
}) => Promise<CycleExecutionResult>;

const LOCK_TTL_MS = 180_000; // 3 minutes max lock lease before stale-lock recovery
const MAX_RECENT_CYCLES = 25;

export const WORKER_DEPLOYMENT_LIMITATION: WorkerDeploymentLimitation = {
  environment: 'CONTAINER_EPHEMERAL',
  guarantees24x7: false,
  scaleToZeroRisk: true,
  ephemeralDiskRisk: true,
  summary:
    'This server runs inside an ephemeral container that may scale to zero during idle periods. In-process scheduling operates continuously while the container is awake, but uninterrupted 24/7 scanning requires always-on hosting or an external managed scheduler plus durable external storage.',
  recommendedProductionArchitecture: [
    'Deploy with min-instances >= 1 (or a dedicated worker process) to prevent idle suspension.',
    'Alternatively trigger POST /api/worker/trigger via Cloud Scheduler behind an authenticated secret header.',
    'Migrate local data/ JSON persistence to Cloud SQL (PostgreSQL) or Firestore for cross-restart durability.',
  ],
};

let customWorkerDataDir: string | null = null;

export function setWorkerDataDirForTests(dir: string | null): void {
  customWorkerDataDir = dir;
}

function getWorkerBaseDir(): string {
  return path.resolve(customWorkerDataDir ?? path.join(process.cwd(), 'data'));
}

function resolveWorkerFile(fileName: string): string {
  const baseDir = getWorkerBaseDir();
  const resolved = path.resolve(baseDir, fileName);
  if (!resolved.startsWith(baseDir + path.sep)) {
    throw new Error(`Invalid worker storage path: ${fileName}`);
  }
  return resolved;
}

function atomicWriteJson(filePath: string, payload: unknown): void {
  atomicWriteJsonFile(filePath, payload, true);
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = err && typeof err === 'object' && 'code' in err ? (err as { code?: string }).code : undefined;
    // EPERM means process exists but owned by another user; ESRCH means dead
    return code === 'EPERM';
  }
}

async function defaultPhaseECycleExecutor(context: {
  cycleId: string;
  trigger: 'SCHEDULED' | 'MANUAL' | 'RECOVERY';
  config: AutoSignalConfig;
  configHash: string;
}): Promise<CycleExecutionResult> {
  const { config } = context;
  const errors: string[] = [];
  const notes: string[] = [];

  // Phase E: Execute full end-to-end 3-profile automated pipeline (Major + Mid-Cap + Micro-Cap)
  // Discovery (3 disjoint queues) -> Data Quality -> Strategy (10 rules) -> MTF -> Preferred Venue -> Liquidity/Slippage -> Funding -> Risk -> 13-Check Verifier
  const pipeline = await runAutomatedSignalPipeline({
    profile: config.scanning.profile,
    timeframe: config.scanning.primaryTimeframe,
    majorWatchlist: config.scanning.majorWatchlist,
    minMarketCapUsd: config.scanning.minMarketCapUsd,
    maxMarketCapUsd: config.scanning.maxMarketCapUsd,
    minExchangeListings: config.scanning.minExchangeListings,
    maxAssetsPerScan: config.scanning.maxAssetsPerScan,
    selectedExchanges: config.scanning.selectedExchanges,
    maxEvaluations: Math.min(config.scanning.maxAssetsPerScan, 45),
  });

  if (pipeline.providerErrors.length > 0) {
    errors.push(...pipeline.providerErrors);
  }

  const preferredVenuesResolved = pipeline.candidates.filter((c) => c.preferredExchange !== null).length;

  const pm = pipeline.profileMetrics;
  const profileSummaryText = pm
    ? `Major=${pm.MAJOR_COINS.evaluated}/${pm.MAJOR_COINS.eligible}(w:${pm.MAJOR_COINS.queueWaiting}), Mid=${pm.MID_CAP.evaluated}/${pm.MID_CAP.eligible}(w:${pm.MID_CAP.queueWaiting}), Micro=${pm.MICRO_CAP.evaluated}/${pm.MICRO_CAP.eligible}(w:${pm.MICRO_CAP.queueWaiting})`
    : `Profile A=${pipeline.profileAEligible}, Profile B=${pipeline.profileBEligible}`;

  notes.push(
    `Pipeline ${pipeline.pipelineRunId} (${pipeline.profile}, ${pipeline.timeframe}): evaluated ${pipeline.evaluatedCount} assets [${profileSummaryText}] -> ${pipeline.qualifiedCount} qualified, ${pipeline.rejectedCount} rejected, ${pipeline.blockedCount} blocked.`
  );

  if (pipeline.qualifiedCount > 0) {
    for (const q of pipeline.candidates.filter((c) => c.overallOutcome === 'QUALIFIED_RESEARCH_CANDIDATE')) {
      notes.push(
        `QUALIFIED ${q.canonicalAssetId} ${q.candidateDirection} on ${q.preferredExchange?.toUpperCase()} (${q.preferredSymbol}) · Verifier ${q.verificationId} PASS (signal_approved=false)`
      );
    }
  } else if (pipeline.noValidSignalNotice) {
    notes.push(pipeline.noValidSignalNotice);
  }

  if (pipeline.publication) {
    const pub = pipeline.publication;
    notes.push(
      `Signal Store: published=${pub.publishedCount}, dupSuppressed=${pub.suppressedDuplicateCount}, cooldownSuppressed=${pub.suppressedCooldownCount}, conflictSuppressed=${pub.suppressedConflictCount}, expired=${pub.expiredCount}`
    );
    for (const sig of pub.publishedSignals) {
      notes.push(
        `PUBLISHED ${sig.signalId}: ${sig.canonicalAssetId} ${sig.direction} (${sig.timeframe}) on ${sig.preferredExchange.toUpperCase()} · 1:${sig.riskRewardRatio.toFixed(2)} R:R (signal_approved=false)`
      );
    }
  }

  // Phase H: Monitor all active published research signals across 11 lifecycle states
  const lifecycleRun = await runSignalLifecycleMonitorCycle();
  if (lifecycleRun.providerErrors.length > 0) {
    errors.push(...lifecycleRun.providerErrors.slice(0, 4));
  }
  notes.push(
    `Lifecycle Monitor ${lifecycleRun.monitorRunId}: checked=${lifecycleRun.signalsChecked}, transitions=${lifecycleRun.transitionsCount}, ambiguous=${lifecycleRun.ambiguousCount}, expired=${lifecycleRun.expiredCount}`
  );
  for (const ev of lifecycleRun.events.slice(0, 6)) {
    notes.push(
      `LIFECYCLE ${ev.signalId}: ${ev.fromState} -> ${ev.toState} (${ev.eventType})`
    );
  }

  // Recover any previously failed Telegram deliveries using bounded retry batches
  const retryRes = await retryFailedSignalNotifications({ maxBatch: 3 }).catch(() => ({
    retried: 0,
    delivered: 0,
  }));
  if (retryRes.retried > 0) {
    notes.push(
      `Telegram Reliability Retry: retried=${retryRes.retried}, delivered=${retryRes.delivered}`
    );
  }

  // Ensure real-time market stream covers active published signals + candidate assets when active
  const streamBefore = marketStreamManager.getStatus();
  const activeSignals = listPublishedSignals({ activeOnly: true, limit: 15 }).signals;
  const activeSignalAssets = activeSignals.map((s) => s.canonicalAssetId);
  const candidateAssets = pipeline.candidates.slice(0, 4).map((c) => c.canonicalAssetId);
  if (streamBefore.active) {
    if (activeSignalAssets.length > 0) {
      marketStreamManager.ensureAssetsSubscribed(activeSignalAssets, config.scanning.selectedExchanges, {
        enableFallbackPoll: true,
      });
    }
    const fallback = await marketStreamManager.refreshRestFallbackTicks(
      config.scanning.selectedExchanges,
      Array.from(new Set([...activeSignalAssets, ...candidateAssets])).slice(0, 6)
    );
    if (fallback.updated > 0) {
      notes.push(`Refreshed ${fallback.updated} REST fallback ticker(s) for degraded WebSocket venues`);
    }
    if (fallback.errors.length > 0) {
      errors.push(...fallback.errors.slice(0, 4));
    }
  }

  const status: CycleExecutionResult['status'] =
    errors.length === 0 ? 'SUCCESS' : pipeline.evaluatedCount > 0 ? 'PARTIAL' : 'FAILED';

  return {
    status,
    evaluatedAssets: pipeline.evaluatedCount,
    preferredVenuesResolved,
    discoveryId: pipeline.discoveryId,
    profileAEligible: pipeline.profileAEligible,
    profileBEligible: pipeline.profileBEligible,
    profileMidCapEligible: pipeline.profileMidCapEligible,
    profileMicroCapEligible: pipeline.profileMicroCapEligible,
    profileMetrics: pipeline.profileMetrics,
    queuesWaiting: pipeline.queuesWaiting,
    allThreeProfilesScanned: pipeline.allThreeProfilesScanned,
    pipelineRunId: pipeline.pipelineRunId,
    qualifiedCandidates: pipeline.qualifiedCount,
    errors,
    notes,
  };
}

export class BackgroundScanWorker {
  private status: WorkerLifecycleStatus = 'STOPPED';
  private desiredRunning = false;
  private schedulerTimer: ReturnType<typeof setInterval> | null = null;
  private startedAt: string | null = null;
  private lastHeartbeatAt: string = new Date().toISOString();
  private lastCycleAt: string | null = null;
  private lastSuccessfulScanAt: string | null = null;
  private nextScheduledAt: string | null = null;
  private activeIntervalSec: ScanIntervalSec = 60;
  private totalCyclesRun = 0;
  private totalCyclesSkippedLocked = 0;
  private totalCyclesFailed = 0;
  private staleRecoveredCount = 0;
  private recoveredOnStartup = false;
  private recoveryNotes: string[] = [];
  private recentCycles: WorkerCycleSummary[] = [];
  private inMemoryLock: PersistedLockFile | null = null;
  private cycleExecutor: WorkerCycleExecutor = defaultPhaseECycleExecutor;

  public setCycleExecutor(executor: WorkerCycleExecutor | null): void {
    this.cycleExecutor = executor ?? defaultPhaseECycleExecutor;
  }

  private loadPersistedState(): PersistedWorkerState | null {
    try {
      const statePath = resolveWorkerFile('worker-state.json');
      if (!fs.existsSync(statePath)) return null;
      const parsed = JSON.parse(fs.readFileSync(statePath, 'utf-8')) as Partial<PersistedWorkerState>;
      return {
        desiredRunning: Boolean(parsed.desiredRunning),
        totalCyclesRun: Number.isFinite(Number(parsed.totalCyclesRun)) ? Number(parsed.totalCyclesRun) : 0,
        totalCyclesSkippedLocked: Number.isFinite(Number(parsed.totalCyclesSkippedLocked))
          ? Number(parsed.totalCyclesSkippedLocked)
          : 0,
        totalCyclesFailed: Number.isFinite(Number(parsed.totalCyclesFailed)) ? Number(parsed.totalCyclesFailed) : 0,
        staleRecoveredCount: Number.isFinite(Number(parsed.staleRecoveredCount))
          ? Number(parsed.staleRecoveredCount)
          : 0,
        lastCycleAt: typeof parsed.lastCycleAt === 'string' ? parsed.lastCycleAt : null,
        lastSuccessfulScanAt: typeof parsed.lastSuccessfulScanAt === 'string' ? parsed.lastSuccessfulScanAt : null,
        recentCycles: Array.isArray(parsed.recentCycles) ? parsed.recentCycles.slice(0, MAX_RECENT_CYCLES) : [],
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
      };
    } catch {
      return null;
    }
  }

  private persistState(): void {
    try {
      const statePath = resolveWorkerFile('worker-state.json');
      const payload: PersistedWorkerState = {
        desiredRunning: this.desiredRunning,
        totalCyclesRun: this.totalCyclesRun,
        totalCyclesSkippedLocked: this.totalCyclesSkippedLocked,
        totalCyclesFailed: this.totalCyclesFailed,
        staleRecoveredCount: this.staleRecoveredCount,
        lastCycleAt: this.lastCycleAt,
        lastSuccessfulScanAt: this.lastSuccessfulScanAt,
        recentCycles: this.recentCycles.slice(0, MAX_RECENT_CYCLES),
        updatedAt: new Date().toISOString(),
      };
      atomicWriteJson(statePath, payload);
    } catch {
      // Do not crash worker on non-fatal disk write error
    }
  }

  private readLockFile(): PersistedLockFile | null {
    try {
      const lockPath = resolveWorkerFile('worker-scan.lock');
      if (!fs.existsSync(lockPath)) return null;
      const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf-8')) as Partial<PersistedLockFile>;
      if (
        typeof parsed.lockId === 'string' &&
        typeof parsed.ownerPid === 'number' &&
        typeof parsed.acquiredAt === 'string' &&
        typeof parsed.expiresAt === 'string' &&
        typeof parsed.expiresAtMs === 'number'
      ) {
        return parsed as PersistedLockFile;
      }
      return null;
    } catch {
      return null;
    }
  }

  private removeLockFile(): void {
    try {
      const lockPath = resolveWorkerFile('worker-scan.lock');
      if (fs.existsSync(lockPath)) {
        fs.unlinkSync(lockPath);
      }
    } catch {
      // ignore cleanup errors
    }
  }

  private isLockStale(lock: PersistedLockFile, nowMs: number): boolean {
    if (
      lock.ownerPid === process.pid &&
      this.status === 'RUNNING' &&
      this.inMemoryLock?.lockId === lock.lockId
    ) {
      return false;
    }
    if (lock.expiresAtMs <= nowMs) return true;
    if (lock.ownerPid !== process.pid && !isProcessAlive(lock.ownerPid)) return true;
    return false;
  }

  public renewLock(lockId: string, nowMs = Date.now()): boolean {
    if (!this.inMemoryLock || this.inMemoryLock.lockId !== lockId) {
      return false;
    }
    const renewed: PersistedLockFile = {
      ...this.inMemoryLock,
      expiresAt: new Date(nowMs + LOCK_TTL_MS).toISOString(),
      expiresAtMs: nowMs + LOCK_TTL_MS,
    };
    try {
      atomicWriteJsonFile(resolveWorkerFile('worker-scan.lock'), renewed, true);
      this.inMemoryLock = renewed;
      return true;
    } catch {
      return false;
    }
  }

  public acquireLock(nowMs = Date.now()): { acquired: boolean; lock: PersistedLockFile | null; recoveredStale: boolean } {
    if (this.inMemoryLock && !this.isLockStale(this.inMemoryLock, nowMs)) {
      return { acquired: false, lock: this.inMemoryLock, recoveredStale: false };
    }

    let recoveredStale = false;
    const diskLock = this.readLockFile();
    if (diskLock) {
      if (!this.isLockStale(diskLock, nowMs)) {
        return { acquired: false, lock: diskLock, recoveredStale: false };
      }
      // Recover stale lock left behind by a crashed/restarted process or expired TTL
      this.removeLockFile();
      this.inMemoryLock = null;
      this.staleRecoveredCount += 1;
      recoveredStale = true;
      this.recoveryNotes.unshift(
        `Recovered stale scan lock ${diskLock.lockId} (PID ${diskLock.ownerPid}, acquired ${diskLock.acquiredAt}) at ${new Date(nowMs).toISOString()}`
      );
      if (this.recoveryNotes.length > 10) this.recoveryNotes.length = 10;
    }

    const lockPath = resolveWorkerFile('worker-scan.lock');
    const dir = path.dirname(lockPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const newLock: PersistedLockFile = {
      lockId: `LOCK-${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
      ownerPid: process.pid,
      acquiredAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + LOCK_TTL_MS).toISOString(),
      expiresAtMs: nowMs + LOCK_TTL_MS,
    };

    try {
      // O_EXCL ('wx') guarantees atomic cross-process lock creation
      fs.writeFileSync(lockPath, JSON.stringify(newLock, null, 2), { flag: 'wx', encoding: 'utf-8' });
      this.inMemoryLock = newLock;
      return { acquired: true, lock: newLock, recoveredStale };
    } catch {
      const existing = this.readLockFile();
      return { acquired: false, lock: existing, recoveredStale };
    }
  }

  public releaseLock(lockId: string): void {
    const diskLock = this.readLockFile();
    if (diskLock && diskLock.lockId === lockId) {
      this.removeLockFile();
    }
    if (this.inMemoryLock && this.inMemoryLock.lockId === lockId) {
      this.inMemoryLock = null;
    }
  }

  /**
   * Initializes the worker on server boot: loads persisted history, recovers any
   * orphaned/stale scan lock, and auto-resumes scheduler if previously enabled.
   */
  public initializeOnStartup(): WorkerStatusSnapshot {
    this.recoveryNotes = [];
    this.recoveredOnStartup = false;
    this.lastHeartbeatAt = new Date().toISOString();

    const persisted = this.loadPersistedState();
    if (persisted) {
      this.desiredRunning = persisted.desiredRunning;
      this.totalCyclesRun = persisted.totalCyclesRun;
      this.totalCyclesSkippedLocked = persisted.totalCyclesSkippedLocked;
      this.totalCyclesFailed = persisted.totalCyclesFailed;
      this.staleRecoveredCount = persisted.staleRecoveredCount;
      this.lastCycleAt = persisted.lastCycleAt;
      this.lastSuccessfulScanAt = persisted.lastSuccessfulScanAt ?? null;
      this.recentCycles = persisted.recentCycles;
    }

    // Check for orphaned lock file from a previous crash/restart
    const existingLock = this.readLockFile();
    if (existingLock && (existingLock.ownerPid !== process.pid || this.isLockStale(existingLock, Date.now()))) {
      this.removeLockFile();
      this.inMemoryLock = null;
      this.staleRecoveredCount += 1;
      this.recoveredOnStartup = true;
      this.recoveryNotes.push(
        `Startup recovery cleared orphaned lock ${existingLock.lockId} from PID ${existingLock.ownerPid}.`
      );
    }

    const storedCfg = loadAutoSignalConfig();
    this.activeIntervalSec = storedCfg.config.scanning.intervalSec;

    // Auto-start scheduler if:
    //  (a) previously running (crash/restart recovery), OR
    //  (b) fresh server boot with scanning.enabled=true and autoStartOnBoot !== false (unless operator explicitly stopped it)
    const shouldAutoStartOnFreshBoot =
      !persisted && storedCfg.config.scanning.enabled && storedCfg.config.scanning.autoStartOnBoot !== false;

    if ((this.desiredRunning && storedCfg.config.scanning.enabled) || shouldAutoStartOnFreshBoot) {
      this.desiredRunning = true;
      this.recoveredOnStartup = Boolean(persisted?.desiredRunning);
      this.recoveryNotes.push(
        shouldAutoStartOnFreshBoot
          ? `Startup auto-started continuous 3-profile scanner (interval=${storedCfg.config.scanning.intervalSec}s, profile=${storedCfg.config.scanning.profile}).`
          : `Startup recovery resumed background scheduler (interval=${storedCfg.config.scanning.intervalSec}s, profile=${storedCfg.config.scanning.profile}).`
      );
      this.startSchedulerLoop(storedCfg.config.scanning.intervalSec);
    } else {
      this.status = 'STOPPED';
    }

    this.persistState();
    return this.getStatus();
  }

  private startSchedulerLoop(intervalSec: ScanIntervalSec): void {
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
    this.activeIntervalSec = intervalSec;
    this.startedAt = this.startedAt ?? new Date().toISOString();
    this.status = 'IDLE';
    this.nextScheduledAt = new Date(Date.now() + intervalSec * 1000).toISOString();

    this.schedulerTimer = setInterval(() => {
      this.nextScheduledAt = new Date(Date.now() + this.activeIntervalSec * 1000).toISOString();
      void this.runCycle('SCHEDULED');
    }, intervalSec * 1000);

    if (typeof this.schedulerTimer.unref === 'function') {
      this.schedulerTimer.unref();
    }
  }

  public start(options?: {
    intervalSec?: ScanIntervalSec;
    startStreams?: boolean;
    runImmediately?: boolean;
  }): WorkerStatusSnapshot {
    const storedCfg = loadAutoSignalConfig();
    const intervalSec = options?.intervalSec ?? storedCfg.config.scanning.intervalSec;

    // Persist enabled=true + interval in AutoSignalConfig
    if (!storedCfg.config.scanning.enabled || storedCfg.config.scanning.intervalSec !== intervalSec) {
      saveAutoSignalConfig({
        scanning: {
          enabled: true,
          intervalSec,
        },
      });
    }

    this.desiredRunning = true;
    this.lastHeartbeatAt = new Date().toISOString();
    this.startSchedulerLoop(intervalSec);

    if (options?.startStreams) {
      const updatedCfg = loadAutoSignalConfig().config;
      const activeAssets = listPublishedSignals({ activeOnly: true, limit: 15 }).signals.map(
        (s) => s.canonicalAssetId
      );
      marketStreamManager.start({
        exchanges: updatedCfg.scanning.selectedExchanges,
        canonicalAssets: Array.from(new Set([...activeAssets, ...updatedCfg.scanning.majorWatchlist])).slice(0, 15),
        enableFallbackPoll: true,
      });
    }

    this.persistState();

    if (options?.runImmediately) {
      void this.runCycle('SCHEDULED');
    }

    return this.getStatus();
  }

  public stop(options?: { stopStreams?: boolean; syncConfig?: boolean }): WorkerStatusSnapshot {
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
    this.desiredRunning = false;
    this.nextScheduledAt = null;
    this.lastHeartbeatAt = new Date().toISOString();
    if (this.status !== 'RUNNING') {
      this.status = 'PAUSED';
    }

    if (options?.syncConfig !== false) {
      const storedCfg = loadAutoSignalConfig();
      if (storedCfg.config.scanning.enabled) {
        saveAutoSignalConfig({ scanning: { enabled: false } });
      }
    }

    if (options?.stopStreams) {
      marketStreamManager.stop();
    }

    this.persistState();
    return this.getStatus();
  }

  public syncWithConfig(): WorkerStatusSnapshot {
    const storedCfg = loadAutoSignalConfig();
    const desiredInterval = storedCfg.config.scanning.intervalSec;
    if (this.schedulerTimer && desiredInterval !== this.activeIntervalSec) {
      this.startSchedulerLoop(desiredInterval);
    }
    if (storedCfg.config.scanning.enabled && !this.schedulerTimer) {
      this.desiredRunning = true;
      this.startSchedulerLoop(desiredInterval);
      this.persistState();
    }
    if (!storedCfg.config.scanning.enabled && this.schedulerTimer) {
      this.stop({ syncConfig: false });
    }
    return this.getStatus();
  }

  public async runCycle(
    trigger: 'SCHEDULED' | 'MANUAL' | 'RECOVERY' = 'MANUAL'
  ): Promise<{ executed: boolean; skippedLocked: boolean; cycle: WorkerCycleSummary }> {
    const startedMs = Date.now();
    const startedAt = new Date(startedMs).toISOString();
    const cycleId = `CYC-${startedMs.toString(36).toUpperCase()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
    const storedCfg = loadAutoSignalConfig();
    const config = storedCfg.config;
    const configHash = computeAutoSignalConfigHash(config);

    this.lastHeartbeatAt = startedAt;
    const lockAttempt = this.acquireLock(startedMs);

    if (!lockAttempt.acquired || !lockAttempt.lock) {
      this.totalCyclesSkippedLocked += 1;
      const skippedSummary: WorkerCycleSummary = {
        cycleId,
        trigger,
        startedAt,
        completedAt: new Date().toISOString(),
        durationMs: Date.now() - startedMs,
        status: 'SKIPPED_LOCKED',
        configHash,
        intervalSec: config.scanning.intervalSec,
        profile: config.scanning.profile,
        primaryTimeframe: config.scanning.primaryTimeframe,
        evaluatedAssets: 0,
        preferredVenuesResolved: 0,
        streamingConnectedExchanges: marketStreamManager
          .getStatus()
          .exchanges.filter((e) => e.state === 'CONNECTED').length,
        errors: [],
        notes: [
          `Skipped overlapping scan cycle: lock ${lockAttempt.lock?.lockId ?? 'ACTIVE'} currently held by PID ${lockAttempt.lock?.ownerPid ?? 'unknown'}.`,
        ],
      };
      this.recordCycle(skippedSummary);
      this.persistState();
      return { executed: false, skippedLocked: true, cycle: skippedSummary };
    }

    const activeLockId = lockAttempt.lock.lockId;
    this.status = 'RUNNING';
    const leaseTimer = setInterval(() => {
      this.renewLock(activeLockId);
      this.lastHeartbeatAt = new Date().toISOString();
    }, 45_000);
    if (typeof leaseTimer.unref === 'function') {
      leaseTimer.unref();
    }
    try {
      const execResult = await this.cycleExecutor({
        cycleId,
        trigger,
        config,
        configHash,
      });

      const completedMs = Date.now();
      const summary: WorkerCycleSummary = {
        cycleId,
        trigger,
        startedAt,
        completedAt: new Date(completedMs).toISOString(),
        durationMs: completedMs - startedMs,
        status: execResult.status,
        configHash,
        intervalSec: config.scanning.intervalSec,
        profile: config.scanning.profile,
        primaryTimeframe: config.scanning.primaryTimeframe,
        evaluatedAssets: execResult.evaluatedAssets,
        preferredVenuesResolved: execResult.preferredVenuesResolved,
        streamingConnectedExchanges: marketStreamManager
          .getStatus()
          .exchanges.filter((e) => e.state === 'CONNECTED').length,
        discoveryId: execResult.discoveryId ?? null,
        profileAEligible: execResult.profileAEligible,
        profileBEligible: execResult.profileBEligible,
        profileMidCapEligible: execResult.profileMidCapEligible,
        profileMicroCapEligible: execResult.profileMicroCapEligible,
        profileMetrics: execResult.profileMetrics,
        queuesWaiting: execResult.queuesWaiting,
        allThreeProfilesScanned: execResult.allThreeProfilesScanned,
        pipelineRunId: execResult.pipelineRunId ?? null,
        qualifiedCandidates: execResult.qualifiedCandidates,
        errors: execResult.errors,
        notes: lockAttempt.recoveredStale
          ? ['Recovered stale scan lock before executing cycle.', ...execResult.notes]
          : execResult.notes,
      };

      this.totalCyclesRun += 1;
      if (execResult.status === 'SUCCESS' || execResult.status === 'PARTIAL') {
        this.lastSuccessfulScanAt = summary.completedAt;
      }
      if (execResult.status === 'FAILED') {
        this.totalCyclesFailed += 1;
        await dispatchSystemFailureAlert({
          eventType: 'SCANNER_FAILURE',
          scopeKey: `${config.scanning.profile}:${config.scanning.primaryTimeframe}`,
          timeframe: config.scanning.primaryTimeframe,
          headline: `Automated scanner cycle ${cycleId} failed (${config.scanning.profile})`,
          details: [
            `Trigger: ${trigger} | Evaluated Assets: ${execResult.evaluatedAssets}`,
            `Primary Error: ${execResult.errors[0] ?? 'All upstream market providers unavailable'}`,
          ],
          config,
          nowMs: completedMs,
        });
      }
      this.lastCycleAt = summary.completedAt;
      this.lastHeartbeatAt = summary.completedAt;
      this.recordCycle(summary);
      await checkAndDispatchScheduledDigests(completedMs, config).catch(() => undefined);
      realtimeEventBus.emit({
        type: 'worker:cycle',
        data: {
          workerStatus: this.getStatus(),
          cycle: summary,
          emittedAt: summary.completedAt,
        },
      });
      return { executed: true, skippedLocked: false, cycle: summary };
    } catch (err) {
      const completedMs = Date.now();
      const message = err instanceof Error ? err.message : 'Unexpected worker cycle error';
      this.totalCyclesRun += 1;
      this.totalCyclesFailed += 1;
      await dispatchSystemFailureAlert({
        eventType: 'SCANNER_FAILURE',
        scopeKey: `EXCEPTION:${config.scanning.profile}`,
        timeframe: config.scanning.primaryTimeframe,
        headline: `Automated scanner worker exception in cycle ${cycleId}`,
        details: [
          `Trigger: ${trigger} | Profile: ${config.scanning.profile}`,
          `Exception: ${message}`,
        ],
        config,
        nowMs: completedMs,
      });
      const failedSummary: WorkerCycleSummary = {
        cycleId,
        trigger,
        startedAt,
        completedAt: new Date(completedMs).toISOString(),
        durationMs: completedMs - startedMs,
        status: 'FAILED',
        configHash,
        intervalSec: config.scanning.intervalSec,
        profile: config.scanning.profile,
        primaryTimeframe: config.scanning.primaryTimeframe,
        evaluatedAssets: 0,
        preferredVenuesResolved: 0,
        streamingConnectedExchanges: marketStreamManager
          .getStatus()
          .exchanges.filter((e) => e.state === 'CONNECTED').length,
        errors: [message],
        notes: [],
      };
      this.lastCycleAt = failedSummary.completedAt;
      this.lastHeartbeatAt = failedSummary.completedAt;
      this.recordCycle(failedSummary);
      return { executed: true, skippedLocked: false, cycle: failedSummary };
    } finally {
      clearInterval(leaseTimer);
      this.releaseLock(activeLockId);
      this.status = this.schedulerTimer ? 'IDLE' : this.desiredRunning ? 'IDLE' : 'PAUSED';
      if (this.schedulerTimer) {
        this.nextScheduledAt = new Date(Date.now() + this.activeIntervalSec * 1000).toISOString();
      }
      this.persistState();
    }
  }

  private recordCycle(summary: WorkerCycleSummary): void {
    this.recentCycles.unshift(summary);
    if (this.recentCycles.length > MAX_RECENT_CYCLES) {
      this.recentCycles.length = MAX_RECENT_CYCLES;
    }
  }

  public getLockInfo(): WorkerLockInfo {
    const active = this.inMemoryLock ?? this.readLockFile();
    const valid = active && !this.isLockStale(active, Date.now()) ? active : null;
    return {
      locked: Boolean(valid),
      lockId: valid?.lockId ?? null,
      ownerPid: valid?.ownerPid ?? null,
      acquiredAt: valid?.acquiredAt ?? null,
      expiresAt: valid?.expiresAt ?? null,
      staleRecoveredCount: this.staleRecoveredCount,
    };
  }

  public getStatus(): WorkerStatusSnapshot {
    const storedCfg = loadAutoSignalConfig();
    const prof = storedCfg.config.scanning.profile;
    const majorActive = prof === 'MAJOR_COINS' || prof === 'BOTH' || prof === 'ALL';
    const midCapActive = prof === 'MID_CAP' || prof === 'ALL';
    const microCapActive = prof === 'MICRO_CAP' || prof === 'ALL';
    const latestWithMetrics = this.recentCycles.find((c) => Boolean(c.profileMetrics)) ?? null;
    const threeProfileCoverage: ThreeProfileCoverageStatus = {
      activeProfile: prof,
      scanningEnabled: storedCfg.config.scanning.enabled,
      allThreeProfilesActive: majorActive && midCapActive && microCapActive,
      majorActive,
      midCapActive,
      microCapActive,
      queuesWaiting: latestWithMetrics?.queuesWaiting ?? { major: 0, midCap: 0, microCap: 0 },
      lastSuccessfulScanAt: this.lastSuccessfulScanAt,
      lastProfileMetrics: latestWithMetrics?.profileMetrics ?? null,
    };

    return {
      status: this.status,
      desiredRunning: this.desiredRunning,
      schedulerActive: Boolean(this.schedulerTimer),
      intervalSec: this.schedulerTimer ? this.activeIntervalSec : storedCfg.config.scanning.intervalSec,
      configHash: storedCfg.configHash,
      pid: process.pid,
      startedAt: this.startedAt,
      lastHeartbeatAt: this.lastHeartbeatAt,
      lastCycleAt: this.lastCycleAt,
      lastSuccessfulScanAt: this.lastSuccessfulScanAt,
      nextScheduledAt: this.nextScheduledAt,
      totalCyclesRun: this.totalCyclesRun,
      totalCyclesSkippedLocked: this.totalCyclesSkippedLocked,
      totalCyclesFailed: this.totalCyclesFailed,
      recoveredOnStartup: this.recoveredOnStartup,
      recoveryNotes: [...this.recoveryNotes],
      lock: this.getLockInfo(),
      recentCycles: [...this.recentCycles],
      streamStatus: marketStreamManager.getStatus(),
      threeProfileCoverage,
      deploymentLimitation: WORKER_DEPLOYMENT_LIMITATION,
      executionEnabled: false,
      signalApprovedDefault: false,
    };
  }

  public shutdown(): void {
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
    if (this.inMemoryLock) {
      this.releaseLock(this.inMemoryLock.lockId);
    }
    marketStreamManager.stop();
    this.status = 'STOPPED';
    this.nextScheduledAt = null;
    this.persistState();
  }

  public resetForTests(): void {
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
    this.removeLockFile();
    this.inMemoryLock = null;
    this.status = 'STOPPED';
    this.desiredRunning = false;
    this.startedAt = null;
    this.lastCycleAt = null;
    this.lastSuccessfulScanAt = null;
    this.nextScheduledAt = null;
    this.totalCyclesRun = 0;
    this.totalCyclesSkippedLocked = 0;
    this.totalCyclesFailed = 0;
    this.staleRecoveredCount = 0;
    this.recoveredOnStartup = false;
    this.recoveryNotes = [];
    this.recentCycles = [];
    this.cycleExecutor = defaultPhaseECycleExecutor;
  }
}

export const scanWorker = new BackgroundScanWorker();
