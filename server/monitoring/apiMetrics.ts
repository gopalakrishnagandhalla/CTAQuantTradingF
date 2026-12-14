import type { NextFunction, Request, Response } from 'express';
import type { ApiHealthMetrics } from '../../src/types/market.ts';

const MAX_LATENCY_SAMPLES = 200;

interface MetricsState {
  startedAtMs: number;
  totalRequests: number;
  successCount: number;
  clientErrorCount: number;
  serverErrorCount: number;
  rateLimitedCount: number;
  latencySamples: number[];
  lastRequestAt: string | null;
}

const state: MetricsState = {
  startedAtMs: Date.now(),
  totalRequests: 0,
  successCount: 0,
  clientErrorCount: 0,
  serverErrorCount: 0,
  rateLimitedCount: 0,
  latencySamples: [],
  lastRequestAt: null,
};

export function recordRateLimitRejection(): void {
  state.rateLimitedCount += 1;
}

export function apiHealthMiddleware(req: Request, res: Response, next: NextFunction): void {
  const start = Date.now();
  res.on('finish', () => {
    const elapsed = Math.max(0, Date.now() - start);
    state.totalRequests += 1;
    state.lastRequestAt = new Date().toISOString();

    if (res.statusCode >= 500) {
      state.serverErrorCount += 1;
    } else if (res.statusCode >= 400) {
      state.clientErrorCount += 1;
    } else {
      state.successCount += 1;
    }

    state.latencySamples.push(elapsed);
    if (state.latencySamples.length > MAX_LATENCY_SAMPLES) {
      state.latencySamples.shift();
    }
  });
  // Keep req referenced for Express signature clarity
  void req;
  next();
}

export function getApiHealthMetrics(): ApiHealthMetrics {
  const mem = process.memoryUsage();
  const samples = [...state.latencySamples].sort((a, b) => a - b);
  const avgLatencyMs =
    samples.length > 0
      ? Number((samples.reduce((sum, v) => sum + v, 0) / samples.length).toFixed(1))
      : 0;
  const p95Index = samples.length > 0 ? Math.min(samples.length - 1, Math.floor(samples.length * 0.95)) : 0;
  const p95LatencyMs = samples.length > 0 ? samples[p95Index] : 0;
  const errorCount = state.clientErrorCount + state.serverErrorCount;
  const errorRatePct =
    state.totalRequests > 0 ? Number(((errorCount / state.totalRequests) * 100).toFixed(2)) : 0;

  return {
    totalRequests: state.totalRequests,
    successCount: state.successCount,
    clientErrorCount: state.clientErrorCount,
    serverErrorCount: state.serverErrorCount,
    rateLimitedCount: state.rateLimitedCount,
    errorRatePct,
    avgLatencyMs,
    p95LatencyMs,
    uptimeSec: Math.floor((Date.now() - state.startedAtMs) / 1000),
    memoryRssMb: Number((mem.rss / (1024 * 1024)).toFixed(1)),
    memoryHeapUsedMb: Number((mem.heapUsed / (1024 * 1024)).toFixed(1)),
    memoryHeapTotalMb: Number((mem.heapTotal / (1024 * 1024)).toFixed(1)),
    lastRequestAt: state.lastRequestAt,
  };
}
