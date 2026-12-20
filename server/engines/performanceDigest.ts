import fs from 'fs';
import path from 'path';
import { Resvg } from '@resvg/resvg-js';
import type {
  AutoSignalConfig,
  AutoSignalDigestConfig,
  DigestDispatchResult,
  DigestPeriod,
  DigestScheduleState,
  PerformanceDigestReport,
  PublishedResearchSignal,
  SignalNotificationRecord,
  TelegramScorecardScope,
} from '../../src/types/market.ts';
import { atomicWriteJsonFile, withFileLock } from '../storage/fileMutex.ts';
import { loadAutoSignalConfig } from '../storage/signalConfigStore.ts';
import { listPublishedSignals } from '../storage/signalPublicationStore.ts';
import { isTelegramConfigured, resolveTelegramTarget } from './alerts.ts';
import {
  dispatchAutomatedSignalNotification,
  listSignalNotifications,
} from './signalNotifier.ts';
import { computeTelegramSignalScorecard } from './signalPerformanceEngine.ts';

const ACTIVE_STATE_SET = new Set([
  'PUBLISHED',
  'PENDING_ENTRY',
  'ACTIVE_MONITORING',
  'TARGET_1_OBSERVED',
  'TARGET_2_OBSERVED',
]);

const DEFAULT_SCHEDULE_STATE: DigestScheduleState = {
  lastDailySentDateUtc: null,
  lastDailySentAt: null,
  lastDailyNotificationId: null,
  lastWeeklySentWeekUtc: null,
  lastWeeklySentAt: null,
  lastWeeklyNotificationId: null,
};

let customDigestDataDir: string | null = null;
let schedulerTickInFlight = false;

export function setDigestDataDirForTests(dir: string | null): void {
  customDigestDataDir = dir;
}

function getDigestStateFilePath(): string {
  const baseDir = path.resolve(customDigestDataDir ?? path.join(process.cwd(), 'data'));
  const resolved = path.resolve(baseDir, 'digest-schedule-state.json');
  if (!resolved.startsWith(baseDir + path.sep)) {
    throw new Error('Invalid digest schedule storage path');
  }
  return resolved;
}

export function loadDigestScheduleState(): DigestScheduleState {
  try {
    const filePath = getDigestStateFilePath();
    if (!fs.existsSync(filePath)) {
      return { ...DEFAULT_SCHEDULE_STATE };
    }
    const raw = fs.readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<DigestScheduleState>;
    return {
      lastDailySentDateUtc:
        typeof parsed.lastDailySentDateUtc === 'string' ? parsed.lastDailySentDateUtc : null,
      lastDailySentAt: typeof parsed.lastDailySentAt === 'string' ? parsed.lastDailySentAt : null,
      lastDailyNotificationId:
        typeof parsed.lastDailyNotificationId === 'string' ? parsed.lastDailyNotificationId : null,
      lastWeeklySentWeekUtc:
        typeof parsed.lastWeeklySentWeekUtc === 'string' ? parsed.lastWeeklySentWeekUtc : null,
      lastWeeklySentAt: typeof parsed.lastWeeklySentAt === 'string' ? parsed.lastWeeklySentAt : null,
      lastWeeklyNotificationId:
        typeof parsed.lastWeeklyNotificationId === 'string' ? parsed.lastWeeklyNotificationId : null,
    };
  } catch {
    return { ...DEFAULT_SCHEDULE_STATE };
  }
}

function saveDigestScheduleState(state: DigestScheduleState): void {
  atomicWriteJsonFile(getDigestStateFilePath(), state, true);
}

async function updateDigestScheduleState(
  updater: (current: DigestScheduleState) => DigestScheduleState
): Promise<DigestScheduleState> {
  return withFileLock(getDigestStateFilePath(), () => {
    const next = updater(loadDigestScheduleState());
    saveDigestScheduleState(next);
    return next;
  });
}

export function getUtcDateKey(ms: number): string {
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function getUtcIsoWeekKey(ms: number): string {
  const date = new Date(Date.UTC(
    new Date(ms).getUTCFullYear(),
    new Date(ms).getUTCMonth(),
    new Date(ms).getUTCDate()
  ));
  const dayNum = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((date.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${date.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeTelegramHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function formatUtcShort(isoOrMs: string | number): string {
  const d = typeof isoOrMs === 'number' ? new Date(isoOrMs) : new Date(isoOrMs);
  if (Number.isNaN(d.getTime())) return '—';
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mi = String(d.getUTCMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}Z`;
}

function fmtSigned(val: number | null, suffix: string, digits = 2): string {
  if (val === null || !Number.isFinite(val)) return 'N/A';
  const sign = val >= 0 ? '+' : '';
  return `${sign}${val.toFixed(digits)}${suffix}`;
}

function fmtUsdSigned(val: number | null): string {
  if (val === null || !Number.isFinite(val)) return 'N/A';
  const sign = val >= 0 ? '+' : '-';
  return `${sign}$${Math.abs(val).toFixed(2)}`;
}

function fmtPct(val: number | null, digits = 1): string {
  if (val === null || !Number.isFinite(val)) return 'N/A';
  return `${val.toFixed(digits)}%`;
}

function fmtRR(val: number | null): string {
  if (val === null || !Number.isFinite(val)) return 'N/A';
  return `${val.toFixed(2)}R`;
}

export interface BuildDigestOptions {
  period?: DigestPeriod;
  scope?: TelegramScorecardScope;
  riskPerSignalUsdt?: number;
  config?: AutoSignalConfig;
  isTest?: boolean;
  nowMs?: number;
}

export function formatPerformanceDigestCaption(
  report: Omit<PerformanceDigestReport, 'captionHtml'>,
  options?: { isTest?: boolean }
): string {
  const { period, periodScorecard, allTimeScorecard, publishedInWindowCount, triggeredInWindowCount } =
    report;
  const h = periodScorecard.headline;
  const c = periodScorecard.counts;
  const ah = allTimeScorecard.headline;
  const ac = allTimeScorecard.counts;

  const badge = period === 'DAILY' ? '24H DAILY DIGEST' : '7D WEEKLY DIGEST';
  const testTag = options?.isTest ? ' [RESEARCH TEST]' : '';
  const scopeLabel = report.scope === 'TELEGRAM_DELIVERED' ? 'Telegram Sent' : 'All Automated';

  const hitStr =
    c.closedDecisiveTotal > 0
      ? `${fmtPct(h.hitRatePct)} (${c.targetHitTotal}/${c.closedDecisiveTotal} · T3:${c.target3Hits} T2:${c.target2PartialHits} T1:${c.target1PartialHits} SL:${c.pureStopLosses})`
      : 'N/A (0 closed in window)';

  const topLines =
    periodScorecard.recentClosedSignals.slice(0, 3).map((row) => {
      const outcomeShort =
        row.highestTargetHit !== 'NONE' ? row.highestTargetHit : 'SL';
      return `• <code>${escapeTelegramHtml(row.canonicalAssetId)}</code> ${escapeTelegramHtml(row.direction)} · ${outcomeShort} · <b>${escapeTelegramHtml(fmtSigned(row.realizedR, 'R'))}</b> (${escapeTelegramHtml(fmtUsdSigned(row.benchmarkPnlUsdt))})`;
    });

  const lines = [
    `📊 <b>CTAQuantTrading · ${escapeTelegramHtml(badge)}${escapeTelegramHtml(testTag)}</b>`,
    `🕒 <b>Window:</b> <code>${escapeTelegramHtml(formatUtcShort(report.windowStartIso))} → ${escapeTelegramHtml(formatUtcShort(report.windowEndIso))}</code>`,
    `🔎 <b>Scope:</b> ${escapeTelegramHtml(scopeLabel)} · 1R=$${report.riskPerSignalUsdt.toFixed(0)} · Pub: ${publishedInWindowCount} · Trig: ${triggeredInWindowCount}`,
    `━━━━━━━━━━━━━━━━━━━━━━`,
    `🎯 <b>Hit Rate:</b> <code>${escapeTelegramHtml(hitStr)}</code>`,
    `📐 <b>Avg R:R Achieved:</b> <code>${escapeTelegramHtml(fmtRR(h.avgAchievedTargetRR))}</code> (Planned: <code>${escapeTelegramHtml(fmtRR(h.avgPlannedRR))}</code>)`,
    `📈 <b>Net Realized R:</b> <code>${escapeTelegramHtml(fmtSigned(h.totalPnlR, 'R'))}</code> · <b>1x PnL:</b> <code>${escapeTelegramHtml(fmtSigned(h.totalPnlPct, '%'))}</code>`,
    `💵 <b>Benchmark PnL:</b> <code>${escapeTelegramHtml(fmtUsdSigned(h.totalBenchmarkPnlUsdt))}</code>`,
  ];

  if (topLines.length > 0) {
    lines.push(``, `<b>Recent Window Closes</b>`, ...topLines);
  }

  lines.push(
    ``,
    `🏛 <b>All-Time:</b> <code>${escapeTelegramHtml(fmtPct(ah.hitRatePct))}</code> Hit · <code>${escapeTelegramHtml(fmtSigned(ah.totalPnlR, 'R'))}</code> (${ac.closedDecisiveTotal} closed) · <b>${ac.activeSignals}</b> active`,
    `<i>Research telemetry only · signal_approved=false · execution_enabled=false · Not financial advice.</i>`
  );

  // Guard Telegram's strict 1024-character sendPhoto caption limit
  let joined = lines.join('\n');
  if (joined.length > 1015) {
    const compact = [
      `📊 <b>CTAQuantTrading · ${escapeTelegramHtml(badge)}${escapeTelegramHtml(testTag)}</b>`,
      `🕒 <code>${escapeTelegramHtml(formatUtcShort(report.windowStartIso))} → ${escapeTelegramHtml(formatUtcShort(report.windowEndIso))}</code>`,
      `🎯 <b>Hit Rate:</b> <code>${escapeTelegramHtml(hitStr)}</code>`,
      `📐 <b>Avg R:R Achieved:</b> <code>${escapeTelegramHtml(fmtRR(h.avgAchievedTargetRR))}</code>`,
      `📈 <b>Net R:</b> <code>${escapeTelegramHtml(fmtSigned(h.totalPnlR, 'R'))}</code> · <b>Benchmark:</b> <code>${escapeTelegramHtml(fmtUsdSigned(h.totalBenchmarkPnlUsdt))}</code>`,
      `🏛 <b>All-Time:</b> <code>${escapeTelegramHtml(fmtPct(ah.hitRatePct))}</code> (${ac.closedDecisiveTotal} closed)`,
      `<i>Research telemetry only · signal_approved=false · execution_enabled=false</i>`,
    ].join('\n');
    joined = compact.slice(0, 1015);
  }
  return joined;
}

export function buildPerformanceDigestReport(
  allSignals: PublishedResearchSignal[],
  notifications: SignalNotificationRecord[],
  options?: BuildDigestOptions
): PerformanceDigestReport {
  const nowMs = options?.nowMs ?? Date.now();
  const cfg = options?.config ?? loadAutoSignalConfig().config;
  const digestCfg: AutoSignalDigestConfig = cfg.notifications.digest;
  const period: DigestPeriod = options?.period === 'WEEKLY' ? 'WEEKLY' : 'DAILY';
  const scope: TelegramScorecardScope = options?.scope ?? digestCfg.scope;
  const rawRisk = Number(options?.riskPerSignalUsdt ?? digestCfg.riskPerSignalUsdt);
  const riskPerSignalUsdt =
    Number.isFinite(rawRisk) && rawRisk >= 10 && rawRisk <= 100_000
      ? Math.round(rawRisk * 100) / 100
      : 100;

  const windowMs = period === 'DAILY' ? 24 * 60 * 60 * 1000 : 7 * 24 * 60 * 60 * 1000;
  const windowStartMs = nowMs - windowMs;
  const periodKey = period === 'DAILY' ? getUtcDateKey(nowMs) : getUtcIsoWeekKey(nowMs);
  const periodLabel = period === 'DAILY' ? `24H Daily (${periodKey})` : `7D Weekly (${periodKey})`;

  // Include active signals (for active open count) + signals whose final transition occurred in window
  const windowSignals = allSignals.filter((sig) => {
    if (ACTIVE_STATE_SET.has(sig.state)) {
      return true;
    }
    const closedTs = Date.parse(sig.updatedAt ?? sig.lastMonitoredAt ?? sig.publishedAt);
    return Number.isFinite(closedTs) && closedTs >= windowStartMs && closedTs <= nowMs;
  });

  let publishedInWindowCount = 0;
  let triggeredInWindowCount = 0;
  for (const sig of allSignals) {
    const pubMs = Date.parse(sig.publishedAt);
    if (Number.isFinite(pubMs) && pubMs >= windowStartMs && pubMs <= nowMs) {
      publishedInWindowCount += 1;
    }
    if (sig.entryObservedAt) {
      const trigMs = Date.parse(sig.entryObservedAt);
      if (Number.isFinite(trigMs) && trigMs >= windowStartMs && trigMs <= nowMs) {
        triggeredInWindowCount += 1;
      }
    }
  }

  const periodScorecard = computeTelegramSignalScorecard(windowSignals, notifications, {
    scope,
    riskPerSignalUsdt,
    nowMs,
  });

  const allTimeScorecard = computeTelegramSignalScorecard(allSignals, notifications, {
    scope,
    riskPerSignalUsdt,
    nowMs,
  });

  const tgTarget = resolveTelegramTarget();
  const scheduleState = loadDigestScheduleState();

  const partialReport: Omit<PerformanceDigestReport, 'captionHtml'> = {
    period,
    periodKey,
    periodLabel,
    windowStartIso: new Date(windowStartMs).toISOString(),
    windowEndIso: new Date(nowMs).toISOString(),
    scope,
    riskPerSignalUsdt,
    periodScorecard,
    allTimeScorecard,
    publishedInWindowCount,
    triggeredInWindowCount,
    scheduleState,
    scheduleConfig: { ...digestCfg },
    telegramConfigured: isTelegramConfigured(),
    telegramTargetKind: tgTarget.kind,
    signal_approved: false,
    execution_enabled: false,
  };

  return {
    ...partialReport,
    captionHtml: formatPerformanceDigestCaption(partialReport, { isTest: options?.isTest }),
  };
}

export function computeStoredPerformanceDigestReport(
  options?: BuildDigestOptions
): PerformanceDigestReport {
  const nowMs = options?.nowMs ?? Date.now();
  const listed = listPublishedSignals({ limit: 1000, nowMs });
  const notifRes = listSignalNotifications({ limit: 1000 });
  return buildPerformanceDigestReport(listed.signals, notifRes.notifications, {
    ...options,
    nowMs,
  });
}

export interface RenderedDigestCard {
  pngBuffer: Buffer;
  svg: string;
  width: number;
  height: number;
}

export function renderPerformanceDigestCardSvg(
  report: PerformanceDigestReport,
  options?: { isTest?: boolean }
): string {
  const W = 1200;
  const H = 680;
  const p = report.periodScorecard;
  const ph = p.headline;
  const pc = p.counts;
  const ah = report.allTimeScorecard.headline;
  const ac = report.allTimeScorecard.counts;

  const accent = report.period === 'DAILY' ? '#2DD4BF' : '#38BDF8';
  const netPositive = (ph.totalPnlR ?? 0) >= 0;
  const netColor = ph.totalPnlR === null ? '#94A3B8' : netPositive ? '#34D399' : '#FB7185';
  const hitColor =
    ph.hitRatePct === null ? '#94A3B8' : ph.hitRatePct >= 50 ? '#34D399' : '#FBBF24';

  const badgeText = report.period === 'DAILY' ? '24H DAILY DIGEST' : '7D WEEKLY DIGEST';
  const scopeText =
    report.scope === 'TELEGRAM_DELIVERED' ? 'SCOPE: TELEGRAM DELIVERED' : 'SCOPE: ALL AUTOMATED';

  // Outcome Stacked Bar dimensions (inside left lower panel)
  const barX = 48;
  const barY = 398;
  const barW = 504;
  const barH = 18;
  const totalDec = Math.max(1, pc.closedDecisiveTotal);
  const wT3 = pc.closedDecisiveTotal > 0 ? Math.round((pc.target3Hits / totalDec) * barW) : 0;
  const wT2 = pc.closedDecisiveTotal > 0 ? Math.round((pc.target2PartialHits / totalDec) * barW) : 0;
  const wT1 = pc.closedDecisiveTotal > 0 ? Math.round((pc.target1PartialHits / totalDec) * barW) : 0;
  const wSL =
    pc.closedDecisiveTotal > 0
      ? Math.max(0, barW - (wT3 + wT2 + wT1))
      : 0;

  // Mini Cumulative R Equity Curve (right lower panel)
  const chartX = 632;
  const chartY = 312;
  const chartW = 516;
  const chartH = 132;
  const eq = p.equityCurve;

  let curveMarkup = '';
  if (eq.length === 0) {
    curveMarkup = `
      <rect x="${chartX}" y="${chartY}" width="${chartW}" height="${chartH}" rx="4" fill="#060B16" stroke="#16223B" />
      <text x="${chartX + chartW / 2}" y="${chartY + chartH / 2 + 4}" text-anchor="middle" fill="#64748B" font-size="13" font-family="Inter, Arial, Helvetica, sans-serif">
        No decisive target/SL closes recorded in this ${report.period.toLowerCase()} window
      </text>
    `;
  } else {
    const vals = [0, ...eq.map((pt) => pt.cumulativeR)];
    const minV = Math.min(...vals);
    const maxV = Math.max(...vals);
    const span = Math.max(0.5, maxV - minV);
    const padY = 14;
    const padX = 16;
    const innerW = chartW - padX * 2;
    const innerH = chartH - padY * 2;

    const mapX = (idx: number) =>
      chartX + padX + (vals.length === 1 ? innerW / 2 : (idx / (vals.length - 1)) * innerW);
    const mapY = (v: number) =>
      chartY + padY + innerH - ((v - minV) / span) * innerH;

    const zeroY = mapY(0);
    const pts = vals.map((v, i) => `${mapX(i).toFixed(1)},${mapY(v).toFixed(1)}`).join(' ');
    const lastPt = vals[vals.length - 1];
    const lineColor = lastPt >= 0 ? '#10B981' : '#F43F5E';

    curveMarkup = `
      <rect x="${chartX}" y="${chartY}" width="${chartW}" height="${chartH}" rx="4" fill="#060B16" stroke="#16223B" />
      <line x1="${chartX + padX}" y1="${zeroY.toFixed(1)}" x2="${chartX + chartW - padX}" y2="${zeroY.toFixed(1)}" stroke="#1E2E4A" stroke-dasharray="4 4" />
      <polyline fill="none" stroke="${lineColor}" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round" points="${pts}" />
      ${vals
        .map(
          (v, i) =>
            `<circle cx="${mapX(i).toFixed(1)}" cy="${mapY(v).toFixed(1)}" r="${i === vals.length - 1 ? 4.5 : 3}" fill="${v >= 0 ? '#34D399' : '#FB7185'}" stroke="#060B16" stroke-width="1.5" />`
        )
        .join('')}
      <text x="${chartX + 12}" y="${chartY + 18}" fill="#94A3B8" font-size="11" font-family="'DejaVu Sans Mono', monospace">Max: ${escapeXml(fmtSigned(maxV, 'R'))}</text>
      <text x="${chartX + chartW - 12}" y="${chartY + 18}" text-anchor="end" fill="${lineColor}" font-size="12" font-weight="700" font-family="'DejaVu Sans Mono', monospace">End: ${escapeXml(fmtSigned(lastPt, 'R'))}</text>
    `;
  }

  // Recent closes rows (up to 4)
  const closedRows = p.recentClosedSignals.slice(0, 4);
  const closedRowsSvg =
    closedRows.length === 0
      ? `<text x="${chartX}" y="492" fill="#64748B" font-size="12" font-family="Inter, Arial, Helvetica, sans-serif">Waiting for closed automated outcomes in current window.</text>`
      : closedRows
          .map((row, idx) => {
            const ry = 482 + idx * 34;
            const win = row.realizedR >= 0;
            const rColor = win ? '#34D399' : '#FB7185';
            const tagBg =
              row.highestTargetHit === 'T3'
                ? '#065F46'
                : row.highestTargetHit === 'NONE'
                  ? '#881337'
                  : '#115E59';
            const tagLabel = row.highestTargetHit !== 'NONE' ? row.highestTargetHit : 'SL';
            return `
              <rect x="${chartX}" y="${ry}" width="${chartW}" height="28" rx="4" fill="#080E1A" stroke="#182744" />
              <text x="${chartX + 12}" y="${ry + 18}" fill="#F1F5F9" font-size="12" font-weight="700" font-family="'DejaVu Sans Mono', monospace">${escapeXml(row.canonicalAssetId)}/USDT · ${escapeXml(row.direction)} (${escapeXml(row.timeframe)})</text>
              <rect x="${chartX + 245}" y="${ry + 5}" width="44" height="18" rx="3" fill="${tagBg}" />
              <text x="${chartX + 267}" y="${ry + 18}" text-anchor="middle" fill="#E2E8F0" font-size="11" font-weight="700" font-family="'DejaVu Sans Mono', monospace">${escapeXml(tagLabel)}</text>
              <text x="${chartX + 392}" y="${ry + 18}" text-anchor="end" fill="${rColor}" font-size="12" font-weight="700" font-family="'DejaVu Sans Mono', monospace">${escapeXml(fmtSigned(row.realizedR, 'R'))}</text>
              <text x="${chartX + chartW - 12}" y="${ry + 18}" text-anchor="end" fill="${rColor}" font-size="12" font-family="'DejaVu Sans Mono', monospace">${escapeXml(fmtUsdSigned(row.benchmarkPnlUsdt))}</text>
            `;
          })
          .join('');

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <rect width="${W}" height="${H}" fill="#080E1A" />
  <rect x="16" y="16" width="${W - 32}" height="${H - 32}" rx="8" fill="#0C1425" stroke="#1E2E4A" stroke-width="1.5" />

  <!-- Header -->
  <rect x="32" y="34" width="6" height="44" rx="2" fill="${accent}" />
  <text x="50" y="54" fill="#F8FAFC" font-size="22" font-weight="700" font-family="Inter, Arial, Helvetica, sans-serif">
    CTAQuantTrading · Telegram Signal Performance Digest
  </text>
  <text x="50" y="76" fill="#94A3B8" font-size="13" font-family="'DejaVu Sans Mono', monospace">
    Window: ${escapeXml(formatUtcShort(report.windowStartIso))} to ${escapeXml(formatUtcShort(report.windowEndIso))} · ${escapeXml(scopeText)} · 1R=$${report.riskPerSignalUsdt.toFixed(0)}
  </text>

  <rect x="930" y="36" width="238" height="32" rx="4" fill="#080E1A" stroke="${accent}" stroke-width="1.2" />
  <text x="1049" y="57" text-anchor="middle" fill="${accent}" font-size="13" font-weight="700" font-family="'DejaVu Sans Mono', monospace">
    ${escapeXml(badgeText)}${options?.isTest ? ' · TEST' : ''}
  </text>

  <!-- Top 4 KPI Cards -->
  <g>
    <!-- KPI 1: Hit Rate -->
    <rect x="32" y="102" width="272" height="122" rx="6" fill="#080E1A" stroke="#1E2E4A" />
    <text x="48" y="128" fill="#94A3B8" font-size="12" font-weight="600" font-family="Inter, Arial, Helvetica, sans-serif">PERIOD HIT RATE (>= T1)</text>
    <text x="48" y="176" fill="${hitColor}" font-size="36" font-weight="700" font-family="'DejaVu Sans Mono', monospace">${escapeXml(fmtPct(ph.hitRatePct))}</text>
    <text x="48" y="206" fill="#64748B" font-size="12" font-family="'DejaVu Sans Mono', monospace">${pc.targetHitTotal} / ${pc.closedDecisiveTotal} decisive closes</text>

    <!-- KPI 2: Avg R:R Achieved -->
    <rect x="320" y="102" width="272" height="122" rx="6" fill="#080E1A" stroke="#1E2E4A" />
    <text x="336" y="128" fill="#94A3B8" font-size="12" font-weight="600" font-family="Inter, Arial, Helvetica, sans-serif">AVG R:R ACHIEVED</text>
    <text x="336" y="176" fill="#2DD4BF" font-size="36" font-weight="700" font-family="'DejaVu Sans Mono', monospace">${escapeXml(fmtRR(ph.avgAchievedTargetRR))}</text>
    <text x="336" y="206" fill="#64748B" font-size="12" font-family="'DejaVu Sans Mono', monospace">Planned: ${escapeXml(fmtRR(ph.avgPlannedRR))} · Exp: ${escapeXml(fmtSigned(ph.avgRealizedR, 'R'))}</text>

    <!-- KPI 3: Net R -->
    <rect x="608" y="102" width="272" height="122" rx="6" fill="#080E1A" stroke="#1E2E4A" />
    <text x="624" y="128" fill="#94A3B8" font-size="12" font-weight="600" font-family="Inter, Arial, Helvetica, sans-serif">PERIOD NET R-MULTIPLE</text>
    <text x="624" y="176" fill="${netColor}" font-size="36" font-weight="700" font-family="'DejaVu Sans Mono', monospace">${escapeXml(fmtSigned(ph.totalPnlR, 'R'))}</text>
    <text x="624" y="206" fill="#64748B" font-size="12" font-family="'DejaVu Sans Mono', monospace">1x Price PnL: ${escapeXml(fmtSigned(ph.totalPnlPct, '%'))}</text>

    <!-- KPI 4: Benchmark PnL -->
    <rect x="896" y="102" width="272" height="122" rx="6" fill="#080E1A" stroke="#1E2E4A" />
    <text x="912" y="128" fill="#94A3B8" font-size="12" font-weight="600" font-family="Inter, Arial, Helvetica, sans-serif">BENCHMARK PNL (1R=${report.riskPerSignalUsdt.toFixed(0)})</text>
    <text x="912" y="176" fill="${netColor}" font-size="36" font-weight="700" font-family="'DejaVu Sans Mono', monospace">${escapeXml(fmtUsdSigned(ph.totalBenchmarkPnlUsdt))}</text>
    <text x="912" y="206" fill="#64748B" font-size="12" font-family="'DejaVu Sans Mono', monospace">Profit Factor: ${ph.profitFactorR !== null ? ph.profitFactorR.toFixed(2) : 'N/A'}</text>
  </g>

  <!-- Lower Left Panel: Outcome Distribution + Period Activity + All-Time -->
  <rect x="32" y="244" width="540" height="366" rx="6" fill="#091020" stroke="#1E2E4A" />
  <text x="48" y="274" fill="#E2E8F0" font-size="14" font-weight="700" font-family="Inter, Arial, Helvetica, sans-serif">
    Target &amp; Stop-Loss Attribution (${escapeXml(report.periodLabel)})
  </text>

  <!-- Counts grid -->
  <g font-family="'DejaVu Sans Mono', monospace">
    <text x="48" y="314" fill="#94A3B8" font-size="12">T3 Full Hit</text>
    <text x="48" y="340" fill="#34D399" font-size="22" font-weight="700">${pc.target3Hits}</text>

    <text x="176" y="314" fill="#94A3B8" font-size="12">T2 Partial</text>
    <text x="176" y="340" fill="#2DD4BF" font-size="22" font-weight="700">${pc.target2PartialHits}</text>

    <text x="304" y="314" fill="#94A3B8" font-size="12">T1 Partial</text>
    <text x="304" y="340" fill="#38BDF8" font-size="22" font-weight="700">${pc.target1PartialHits}</text>

    <text x="432" y="314" fill="#94A3B8" font-size="12">Stop-Loss</text>
    <text x="432" y="340" fill="#FB7185" font-size="22" font-weight="700">${pc.pureStopLosses}</text>
  </g>

  <text x="48" y="384" fill="#64748B" font-size="11" font-family="Inter, Arial, Helvetica, sans-serif">
    OUTCOME PROPORTION BAR
  </text>
  <rect x="${barX}" y="${barY}" width="${barW}" height="${barH}" rx="4" fill="#131E36" />
  ${wT3 > 0 ? `<rect x="${barX}" y="${barY}" width="${wT3}" height="${barH}" fill="#10B981" />` : ''}
  ${wT2 > 0 ? `<rect x="${barX + wT3}" y="${barY}" width="${wT2}" height="${barH}" fill="#14B8A6" />` : ''}
  ${wT1 > 0 ? `<rect x="${barX + wT3 + wT2}" y="${barY}" width="${wT1}" height="${barH}" fill="#0EA5E9" />` : ''}
  ${wSL > 0 ? `<rect x="${barX + wT3 + wT2 + wT1}" y="${barY}" width="${wSL}" height="${barH}" fill="#F43F5E" />` : ''}

  <!-- Window Activity Row -->
  <line x1="48" y1="440" x2="552" y2="440" stroke="#182744" />
  <g font-family="'DejaVu Sans Mono', monospace">
    <text x="48" y="470" fill="#94A3B8" font-size="11">PUBLISHED IN WINDOW</text>
    <text x="48" y="492" fill="#E2E8F0" font-size="18" font-weight="700">${report.publishedInWindowCount}</text>

    <text x="190" y="470" fill="#94A3B8" font-size="11">TRIGGERED</text>
    <text x="190" y="492" fill="#E2E8F0" font-size="18" font-weight="700">${report.triggeredInWindowCount}</text>

    <text x="312" y="470" fill="#94A3B8" font-size="11">ACTIVE OPEN</text>
    <text x="312" y="492" fill="#2DD4BF" font-size="18" font-weight="700">${pc.activeSignals}</text>

    <text x="434" y="470" fill="#94A3B8" font-size="11">EXCLUDED</text>
    <text x="434" y="492" fill="#FBBF24" font-size="18" font-weight="700">${pc.excludedNonDecisive}</text>
  </g>

  <!-- Cumulative All-Time Strip -->
  <rect x="48" y="520" width="504" height="72" rx="5" fill="#080E1A" stroke="#1A2945" />
  <text x="64" y="544" fill="#94A3B8" font-size="11" font-weight="700" font-family="Inter, Arial, Helvetica, sans-serif">
    CUMULATIVE ALL-TIME TRACK RECORD (${ac.closedDecisiveTotal} CLOSED)
  </text>
  <text x="64" y="574" fill="#F1F5F9" font-size="16" font-weight="700" font-family="'DejaVu Sans Mono', monospace">
    Hit ${escapeXml(fmtPct(ah.hitRatePct))} · Avg R:R ${escapeXml(fmtRR(ah.avgAchievedTargetRR))} · Net ${escapeXml(fmtSigned(ah.totalPnlR, 'R'))} · ${escapeXml(fmtUsdSigned(ah.totalBenchmarkPnlUsdt))}
  </text>

  <!-- Lower Right Panel: Cumulative R Curve + Recent Closed Outcomes -->
  <rect x="612" y="244" width="556" height="366" rx="6" fill="#091020" stroke="#1E2E4A" />
  <text x="${chartX}" y="274" fill="#E2E8F0" font-size="14" font-weight="700" font-family="Inter, Arial, Helvetica, sans-serif">
    Cumulative R Curve &amp; Recent Closed Targets
  </text>
  <text x="${chartX}" y="296" fill="#64748B" font-size="11" font-family="Inter, Arial, Helvetica, sans-serif">
    Conservative equal-thirds target scaling · Closed automated outcomes only
  </text>

  ${curveMarkup}
  ${closedRowsSvg}

  <!-- Compliance Footer -->
  <text x="32" y="644" fill="#64748B" font-size="12" font-family="'DejaVu Sans Mono', monospace">
    RESEARCH TELEMETRY ONLY · SEGREGATED FROM PAPER &amp; BACKTEST · signal_approved=false · execution_enabled=false
  </text>
  <text x="1168" y="644" text-anchor="end" fill="#475569" font-size="12" font-family="'DejaVu Sans Mono', monospace">
    Generated ${escapeXml(formatUtcShort(p.computedAt))}
  </text>
</svg>`;
}

export function renderPerformanceDigestCardPng(
  report: PerformanceDigestReport,
  options?: { isTest?: boolean }
): RenderedDigestCard {
  const svg = renderPerformanceDigestCardSvg(report, options);
  const resvg = new Resvg(svg, {
    fitTo: { mode: 'width', value: 1200 },
  });
  const pngBuffer = resvg.render().asPng();
  return {
    pngBuffer,
    svg,
    width: 1200,
    height: 680,
  };
}

export async function dispatchPerformanceDigest(params: {
  period: DigestPeriod;
  scope?: TelegramScorecardScope;
  riskPerSignalUsdt?: number;
  deliverTelegram?: boolean;
  isTest?: boolean;
  scheduled?: boolean;
  config?: AutoSignalConfig;
  nowMs?: number;
}): Promise<DigestDispatchResult> {
  const nowMs = params.nowMs ?? Date.now();
  const cfg = params.config ?? loadAutoSignalConfig().config;
  const digest = computeStoredPerformanceDigestReport({
    period: params.period,
    scope: params.scope,
    riskPerSignalUsdt: params.riskPerSignalUsdt,
    config: cfg,
    isTest: params.isTest,
    nowMs,
  });

  let photoPng: Buffer | null = null;
  let renderFallbackUsed = false;
  try {
    const rendered = renderPerformanceDigestCardPng(digest, { isTest: params.isTest });
    photoPng = rendered.pngBuffer && rendered.pngBuffer.length > 0 ? rendered.pngBuffer : null;
    if (!photoPng) {
      renderFallbackUsed = true;
    }
  } catch {
    photoPng = null;
    renderFallbackUsed = true;
  }

  const h = digest.periodScorecard.headline;
  const c = digest.periodScorecard.counts;

  const dedupeKey = params.isTest
    ? `TEST:PERFORMANCE_DIGEST:${digest.period}:${nowMs}`
    : params.scheduled
      ? `DIGEST:${digest.period}:${digest.periodKey}`
      : `MANUAL_DIGEST:${digest.period}:${nowMs}`;

  const dedupeWindowMs =
    digest.period === 'DAILY' ? 23 * 60 * 60 * 1000 : 6 * 24 * 60 * 60 * 1000;

  const record = await dispatchAutomatedSignalNotification({
    eventType: 'PERFORMANCE_DIGEST',
    visualEventKind:
      digest.period === 'WEEKLY' ? 'WEEKLY_PERFORMANCE_DIGEST' : 'DAILY_PERFORMANCE_DIGEST',
    dedupeKey,
    dedupeWindowMs,
    signalId: null,
    canonicalAssetId: digest.period,
    exchange: 'okx',
    exchangeSymbol: `DIGEST-${digest.period}`,
    timeframe: digest.period === 'DAILY' ? '1d' : '1d',
    direction: null,
    headline: `${digest.periodLabel} Scorecard Digest`,
    details: [
      `Hit Rate: ${fmtPct(h.hitRatePct)} (${c.targetHitTotal}/${c.closedDecisiveTotal})`,
      `Avg R:R Achieved: ${fmtRR(h.avgAchievedTargetRR)} | Net R: ${fmtSigned(h.totalPnlR, 'R')}`,
      `Benchmark PnL: ${fmtUsdSigned(h.totalBenchmarkPnlUsdt)} (1R=$${digest.riskPerSignalUsdt.toFixed(0)})`,
    ],
    formattedMessageOverride: digest.captionHtml,
    photoPng,
    photoFilename: `ctaquant-${digest.period.toLowerCase()}-digest-${digest.periodKey}.png`,
    renderFallbackUsed,
    isTest: Boolean(params.isTest),
    forceDeliverTelegram: params.deliverTelegram,
    config: cfg,
    nowMs,
  });

  let scheduleState = loadDigestScheduleState();
  if (
    !params.isTest &&
    record.deliveryStatus !== 'SUPPRESSED_DUPLICATE' &&
    record.deliveryStatus !== 'SKIPPED_EVENT_DISABLED' &&
    record.deliveryStatus !== 'FAILED'
  ) {
    const nowIso = new Date(nowMs).toISOString();
    scheduleState = await updateDigestScheduleState((current) =>
      digest.period === 'DAILY'
        ? {
            ...current,
            lastDailySentDateUtc: getUtcDateKey(nowMs),
            lastDailySentAt: nowIso,
            lastDailyNotificationId: record.notificationId,
          }
        : {
            ...current,
            lastWeeklySentWeekUtc: getUtcIsoWeekKey(nowMs),
            lastWeeklySentAt: nowIso,
            lastWeeklyNotificationId: record.notificationId,
          }
    );
  }

  return {
    record,
    digest: {
      ...digest,
      scheduleState,
    },
    scheduleState,
    signal_approved: false,
    execution_enabled: false,
  };
}

/**
 * Evaluates configured UTC Daily and Weekly digest schedules and dispatches due digests
 * with strict persistent deduplication (once per UTC day / ISO week).
 */
export async function checkAndDispatchScheduledDigests(
  nowMs = Date.now(),
  configOverride?: AutoSignalConfig
): Promise<{
  dailyDispatched: boolean;
  weeklyDispatched: boolean;
  results: DigestDispatchResult[];
}> {
  if (schedulerTickInFlight) {
    return { dailyDispatched: false, weeklyDispatched: false, results: [] };
  }
  schedulerTickInFlight = true;
  try {
    const cfg = configOverride ?? loadAutoSignalConfig().config;
    if (!cfg.notifications.alertEvents.PERFORMANCE_DIGEST) {
      return { dailyDispatched: false, weeklyDispatched: false, results: [] };
    }

    const digestCfg = cfg.notifications.digest;
    const nowDate = new Date(nowMs);
    const utcHour = nowDate.getUTCHours();
    const utcDay = nowDate.getUTCDay();
    const utcDateKey = getUtcDateKey(nowMs);
    const utcWeekKey = getUtcIsoWeekKey(nowMs);

    const state = loadDigestScheduleState();
    const results: DigestDispatchResult[] = [];
    let dailyDispatched = false;
    let weeklyDispatched = false;

    // 1. Daily UTC Digest Check
    if (
      digestCfg.dailyEnabled &&
      utcHour >= digestCfg.dailyHourUtc &&
      state.lastDailySentDateUtc !== utcDateKey
    ) {
      const preview = computeStoredPerformanceDigestReport({
        period: 'DAILY',
        scope: digestCfg.scope,
        riskPerSignalUsdt: digestCfg.riskPerSignalUsdt,
        config: cfg,
        nowMs,
      });

      if (
        !digestCfg.includeZeroActivity &&
        preview.periodScorecard.counts.closedDecisiveTotal === 0
      ) {
        await updateDigestScheduleState((current) => ({
          ...current,
          lastDailySentDateUtc: utcDateKey,
          lastDailySentAt: new Date(nowMs).toISOString(),
        }));
      } else {
        const res = await dispatchPerformanceDigest({
          period: 'DAILY',
          scope: digestCfg.scope,
          riskPerSignalUsdt: digestCfg.riskPerSignalUsdt,
          scheduled: true,
          config: cfg,
          nowMs,
        });
        results.push(res);
        dailyDispatched =
          res.record.deliveryStatus === 'DELIVERED' ||
          res.record.deliveryStatus === 'LOGGED_TELEGRAM_OFF' ||
          res.record.deliveryStatus === 'DISABLED_NO_CREDENTIALS';
      }
    }

    // 2. Weekly UTC Digest Check
    const refreshedState = loadDigestScheduleState();
    if (
      digestCfg.weeklyEnabled &&
      utcDay === digestCfg.weeklyDayUtc &&
      utcHour >= digestCfg.weeklyHourUtc &&
      refreshedState.lastWeeklySentWeekUtc !== utcWeekKey
    ) {
      const preview = computeStoredPerformanceDigestReport({
        period: 'WEEKLY',
        scope: digestCfg.scope,
        riskPerSignalUsdt: digestCfg.riskPerSignalUsdt,
        config: cfg,
        nowMs,
      });

      if (
        !digestCfg.includeZeroActivity &&
        preview.periodScorecard.counts.closedDecisiveTotal === 0
      ) {
        await updateDigestScheduleState((current) => ({
          ...current,
          lastWeeklySentWeekUtc: utcWeekKey,
          lastWeeklySentAt: new Date(nowMs).toISOString(),
        }));
      } else {
        const res = await dispatchPerformanceDigest({
          period: 'WEEKLY',
          scope: digestCfg.scope,
          riskPerSignalUsdt: digestCfg.riskPerSignalUsdt,
          scheduled: true,
          config: cfg,
          nowMs,
        });
        results.push(res);
        weeklyDispatched =
          res.record.deliveryStatus === 'DELIVERED' ||
          res.record.deliveryStatus === 'LOGGED_TELEGRAM_OFF' ||
          res.record.deliveryStatus === 'DISABLED_NO_CREDENTIALS';
      }
    }

    return { dailyDispatched, weeklyDispatched, results };
  } finally {
    schedulerTickInFlight = false;
  }
}
