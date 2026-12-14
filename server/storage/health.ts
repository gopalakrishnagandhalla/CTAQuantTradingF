import fs from 'fs';
import path from 'path';
import type { DatabaseHealthReport } from '../../src/types/market.ts';
import { getAlertHistory } from '../engines/alerts.ts';
import { getHistoricalStorageStats } from './historicalStore.ts';
import { getResearchStorageSummary } from './researchStore.ts';

function computeDirectorySizeBytes(dirPath: string): number {
  if (!fs.existsSync(dirPath)) return 0;
  let total = 0;
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      total += computeDirectorySizeBytes(full);
    } else if (entry.isFile()) {
      try {
        total += fs.statSync(full).size;
      } catch {
        // Ignore transient file race
      }
    }
  }
  return total;
}

export function checkDatabaseHealth(customDir?: string): DatabaseHealthReport {
  const checkedAt = new Date().toISOString();
  const start = Date.now();
  const baseDir = path.resolve(customDir ?? path.join(process.cwd(), 'data'));

  let dataDirAccessible = false;
  let readWriteProbeOk = false;
  let error: string | null = null;

  try {
    if (!fs.existsSync(baseDir)) {
      fs.mkdirSync(baseDir, { recursive: true });
    }
    fs.accessSync(baseDir, fs.constants.R_OK | fs.constants.W_OK);
    dataDirAccessible = true;

    // Atomic read/write probe
    const probePath = path.resolve(baseDir, `.db-health-probe.${process.pid}.${Date.now()}.tmp`);
    if (!probePath.startsWith(baseDir + path.sep)) {
      throw new Error('Invalid probe path');
    }
    const token = `ok:${Date.now()}`;
    fs.writeFileSync(probePath, token, 'utf-8');
    const readBack = fs.readFileSync(probePath, 'utf-8');
    fs.unlinkSync(probePath);
    readWriteProbeOk = readBack === token;
    if (!readWriteProbeOk) {
      error = 'Database read/write probe verification mismatch';
    }
  } catch (err: unknown) {
    error = err instanceof Error ? err.message : 'Storage directory unavailable';
  }

  const historical = getHistoricalStorageStats();
  const research = getResearchStorageSummary();
  const alerts = getAlertHistory();
  const diskUsageBytes = dataDirAccessible ? computeDirectorySizeBytes(baseDir) : 0;
  const probeLatencyMs = Math.max(0, Date.now() - start);

  let status: DatabaseHealthReport['status'] = 'HEALTHY';
  if (!dataDirAccessible || !readWriteProbeOk) {
    status = 'ERROR';
  } else if (historical.datasetsWithGaps > 0) {
    status = 'DEGRADED';
  }

  return {
    status,
    storageEngine: 'Server-Side Atomic JSON Document Store (data/ + data/historical/)',
    dataDirAccessible,
    readWriteProbeOk,
    probeLatencyMs,
    diskUsageBytes,
    historicalDatasetsCount: historical.datasetCount,
    totalStoredCandles: historical.totalStoredCandles,
    datasetsWithGaps: historical.datasetsWithGaps,
    paperTradeCount: research.paperTradeCount,
    backtestRunCount: research.backtestRunCount,
    alertHistoryCount: alerts.length,
    checkedAt,
    error,
  };
}
