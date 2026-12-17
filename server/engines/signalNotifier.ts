import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type {
  AutoSignalConfig,
  ExchangeId,
  LifecycleTransitionEvent,
  OhlcvCandle,
  PrimaryTimeframe,
  PublishedResearchSignal,
  SignalAlertEventType,
  SignalLifecycleState,
  SignalNotificationDeliveryStatus,
  SignalNotificationRecord,
  SignalNotificationsResponse,
  SignalNotificationsSummary,
} from '../../src/types/market.ts';
import { fetchCandlesForExchange } from '../providers/index.ts';
import { redactSensitiveTokens, safeFetchJson } from '../providers/http.ts';
import { realtimeEventBus } from '../realtime/eventBus.ts';
import { atomicWriteJsonFile } from '../storage/fileMutex.ts';
import {
  ALL_SIGNAL_ALERT_EVENTS,
  DEFAULT_AUTO_SIGNAL_CONFIG,
  loadAutoSignalConfig,
} from '../storage/signalConfigStore.ts';
import { isTelegramConfigured, resolveTelegramTarget } from './alerts.ts';
import { formatChartPrice, renderSignalChartPng } from './signalChartRenderer.ts';

interface PersistedSignalNotificationsStore {
  version: 1;
  updatedAt: string;
  notifications: SignalNotificationRecord[];
  dedupeLedger: Record<string, { sentAtMs: number; cooldownMs: number }>;
}

export interface TelegramTransportOptions {
  parseMode?: 'HTML';
  photoPng?: Buffer | null;
  photoFilename?: string;
}

export type TelegramTransportFn = (
  message: string,
  options?: TelegramTransportOptions
) => Promise<{ ok: boolean; error: string | null }>;

const MAX_SIGNAL_NOTIFICATIONS = 250;
const SYSTEM_ALERT_COOLDOWN_MS = 15 * 60_000; // 15m dedupe window for SCANNER_FAILURE & DATA_QUALITY_FAILURE
const SIGNAL_EVENT_DEDUPE_MS = 24 * 3600_000; // 24h dedupe window for immutable signal/lifecycle events
const TELEGRAM_CAPTION_LIMIT = 1020;

const PROMOTIONAL_CLAIM_RE =
  /\b(guaranteed\s+profit|guaranteed\s+win|guaranteed\s+return|sure\s+win|risk[- ]?free|100%\s+win|free\s+money|buy\s+now|sell\s+now|all[- ]?in)\b/gi;

let customNotificationsDir: string | null = null;
let customTransportForTests: TelegramTransportFn | null = null;

export function setSignalNotificationsDataDirForTests(dir: string | null): void {
  customNotificationsDir = dir;
}

export function setSignalTelegramTransportForTests(transport: TelegramTransportFn | null): void {
  customTransportForTests = transport;
}

function getStorePath(): string {
  const baseDir = path.resolve(customNotificationsDir ?? path.join(process.cwd(), 'data'));
  const resolved = path.resolve(baseDir, 'signal-notifications.json');
  if (!resolved.startsWith(baseDir + path.sep)) {
    throw new Error('Invalid signal notifications storage path');
  }
  return resolved;
}

function readStore(): PersistedSignalNotificationsStore {
  try {
    const filePath = getStorePath();
    if (!fs.existsSync(filePath)) {
      return {
        version: 1,
        updatedAt: new Date().toISOString(),
        notifications: [],
        dedupeLedger: {},
      };
    }
    const raw = fs.readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<PersistedSignalNotificationsStore>;
    return {
      version: 1,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
      notifications: Array.isArray(parsed.notifications) ? parsed.notifications : [],
      dedupeLedger:
        parsed.dedupeLedger && typeof parsed.dedupeLedger === 'object' ? parsed.dedupeLedger : {},
    };
  } catch {
    return {
      version: 1,
      updatedAt: new Date().toISOString(),
      notifications: [],
      dedupeLedger: {},
    };
  }
}

function writeStore(store: PersistedSignalNotificationsStore): void {
  store.notifications = store.notifications.slice(0, MAX_SIGNAL_NOTIFICATIONS);
  store.updatedAt = new Date().toISOString();
  atomicWriteJsonFile(getStorePath(), store, true);
}

function emitNotificationRealtime(
  notification: SignalNotificationRecord,
  notifications: SignalNotificationRecord[]
): void {
  realtimeEventBus.emit({
    type: 'notification:created',
    data: {
      notification,
      summary: buildSummary(notifications),
      emittedAt: new Date().toISOString(),
      signal_approved: false,
      execution_enabled: false,
    },
  });
}

export function clearSignalNotificationsForTests(): void {
  const filePath = getStorePath();
  if (fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
  }
}

function makeNotificationId(nowMs: number): string {
  const rand = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `NTF-${nowMs.toString(36).toUpperCase()}-${rand}`;
}

function sanitizeLine(input: string, maxLen = 360): string {
  return redactSensitiveTokens(input)
    .replace(PROMOTIONAL_CLAIM_RE, '[filtered-claim]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function escapeTelegramHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function formatUtcTimestamp(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mi = String(d.getUTCMinutes()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:${mi} UTC`;
}

function eventVisualBadge(eventType: SignalAlertEventType): { icon: string; label: string } {
  switch (eventType) {
    case 'NEW_LONG_SIGNAL':
      return { icon: '🟢', label: 'NEW LONG RESEARCH SIGNAL' };
    case 'NEW_SHORT_SIGNAL':
      return { icon: '🔴', label: 'NEW SHORT RESEARCH SIGNAL' };
    case 'ENTRY_TRIGGER_OBSERVED':
      return { icon: '⚡', label: 'ENTRY ZONE TRIGGERED' };
    case 'TARGET_OBSERVED':
      return { icon: '🎯', label: 'RESEARCH TARGET REACHED' };
    case 'STOP_LOSS_OBSERVED':
      return { icon: '🛑', label: 'STOP-LOSS REFERENCE HIT' };
    case 'SIGNAL_INVALIDATED':
      return { icon: '⚠️', label: 'SIGNAL INVALIDATED / AMBIGUOUS' };
    case 'SIGNAL_EXPIRED':
      return { icon: '⏳', label: 'SIGNAL ENTRY WINDOW EXPIRED' };
    case 'SCANNER_FAILURE':
      return { icon: '🚨', label: 'SCANNER WORKER ALERT' };
    case 'PERFORMANCE_DIGEST':
      return { icon: '📊', label: 'TELEGRAM PERFORMANCE DIGEST' };
    case 'DATA_QUALITY_FAILURE':
    default:
      return { icon: '🛡️', label: 'DATA QUALITY GATE ALERT' };
  }
}

/**
 * Formats a unified, institutional Telegram HTML post for a published research signal
 * (fits cleanly inside Telegram's 1024-char sendPhoto caption limit).
 */
export function formatProfessionalSignalPost(
  sig: PublishedResearchSignal,
  options?: { isTest?: boolean }
): string {
  const isLong = sig.direction === 'LONG';
  const icon = isLong ? '🟢' : '🔴';
  const t1 = sig.targets.find((t) => t.level === 'T1');
  const t2 = sig.targets.find((t) => t.level === 'T2');
  const t3 = sig.targets.find((t) => t.level === 'T3');
  const titleTag = options?.isTest
    ? 'CTAQuantTrading · RESEARCH TEST SIGNAL'
    : 'CTAQuantTrading · RESEARCH SIGNAL';

  const spreadTxt = sig.spreadBps !== null ? `${sig.spreadBps.toFixed(2)} bps` : 'n/a';
  const slipTxt = sig.estimatedSlippageBps !== null ? `${sig.estimatedSlippageBps.toFixed(2)} bps` : 'n/a';
  const fundTxt =
    sig.adverseFundingCostBps !== null ? `${sig.adverseFundingCostBps.toFixed(2)} bps` : 'n/a';

  const lines = [
    `${icon} <b>${escapeTelegramHtml(titleTag)}</b>`,
    `<b>${escapeTelegramHtml(sig.canonicalAssetId)}/USDT · ${escapeTelegramHtml(sig.direction)} · ${escapeTelegramHtml(sig.timeframe.toUpperCase())}</b>`,
    `━━━━━━━━━━━━━━━━━━━━━━`,
    `🏛 <b>Venue:</b> <code>${escapeTelegramHtml(sig.preferredExchange.toUpperCase())}</code> (${escapeTelegramHtml(sig.preferredSymbol)})`,
    `✅ <b>Verifier:</b> PASS · <code>${escapeTelegramHtml(sig.verificationId)}</code>${sig.researchMeta?.marketRegime ? ` · <i>${escapeTelegramHtml(sig.researchMeta.marketRegime)}</i>` : ''}`,
    ``,
    `📍 <b>Entry Zone:</b> <code>${formatChartPrice(sig.entryZoneLow)} – ${formatChartPrice(sig.entryZoneHigh)}</code>`,
    `📌 <b>Ref Entry:</b> <code>${formatChartPrice(sig.referenceEntry)}</code>`,
    `🛑 <b>Stop-Loss:</b> <code>${formatChartPrice(sig.stopLossReference)}</code> (-${sig.stopDistancePct.toFixed(2)}%)`,
    ``,
    `🎯 <b>Research Targets</b> (R:R <b>1:${sig.riskRewardRatio.toFixed(2)}</b>)`,
    `• <b>T1 (${t1 ? `${t1.rrMultiple.toFixed(1)}R` : '1.0R'}):</b> <code>${t1 ? formatChartPrice(t1.price) : 'n/a'}</code>${t1 ? ` (+${t1.distancePct.toFixed(2)}%)` : ''}`,
    `• <b>T2 (${t2 ? `${t2.rrMultiple.toFixed(1)}R` : '2.0R'}):</b> <code>${t2 ? formatChartPrice(t2.price) : 'n/a'}</code>${t2 ? ` (+${t2.distancePct.toFixed(2)}%)` : ''}`,
    `• <b>T3 (${t3 ? `${t3.rrMultiple.toFixed(1)}R` : '3.0R'}):</b> <code>${t3 ? formatChartPrice(t3.price) : 'n/a'}</code>${t3 ? ` (+${t3.distancePct.toFixed(2)}%)` : ''}`,
    ``,
    `📊 <b>Execution &amp; Structure</b>`,
    `• Spread <code>${spreadTxt}</code> · Slip <code>${slipTxt}</code> · Fund <code>${fundTxt}</code>`,
    `• MTF <b>${escapeTelegramHtml(sig.mtfStatus)}</b> · Confluence <b>${sig.confluenceAligned}/6</b> · ID <code>${escapeTelegramHtml(sig.signalId)}</code>`,
    `• Expires: <code>${escapeTelegramHtml(formatUtcTimestamp(sig.expiresAt))}</code>`,
    `━━━━━━━━━━━━━━━━━━━━━━`,
    `<i>RESEARCH ONLY | NO GUARANTEED OUTCOMES</i>`,
    `<code>signal_approved=false | execution_enabled=false</code>`,
  ];

  const text = lines.join('\n');
  return text.length <= TELEGRAM_CAPTION_LIMIT
    ? text
    : text.slice(0, TELEGRAM_CAPTION_LIMIT - 3) + '...';
}

/**
 * Formats strictly research-only Telegram notification copy for any of the 9 automated
 * signal & lifecycle events in a unified professional channel format.
 * Guarantees research disclaimer, filters prohibited claims, redacts tokens,
 * and explicitly locks signal_approved=false and execution_enabled=false.
 */
export function formatAutomatedSignalMessage(params: {
  eventType: SignalAlertEventType;
  headline: string;
  details: string[];
  isTest?: boolean;
}): string {
  const badge = eventVisualBadge(params.eventType);
  const title = params.isTest
    ? `CTAQuantTrading · RESEARCH TEST (${badge.label})`
    : `CTAQuantTrading · ${badge.label}`;

  const cleanHeadline = escapeTelegramHtml(sanitizeLine(params.headline, 180));
  const cleanDetails = params.details
    .map((line) => sanitizeLine(line, 240))
    .filter((line) => line.length > 0)
    .map((line) => `• ${escapeTelegramHtml(line)}`);

  const lines = [
    `${badge.icon} <b>${escapeTelegramHtml(title)}</b>`,
    `<b>${cleanHeadline}</b>`,
    `━━━━━━━━━━━━━━━━━━━━━━`,
    ...cleanDetails,
    `━━━━━━━━━━━━━━━━━━━━━━`,
    `<i>RESEARCH ONLY | NO GUARANTEED OUTCOMES</i>`,
    `<code>signal_approved=false | execution_enabled=false</code>`,
  ];

  return lines.join('\n');
}

async function sendTelegramPhotoDirect(params: {
  token: string;
  chatId: string;
  caption: string;
  photoPng: Buffer;
  filename: string;
}): Promise<{ ok: boolean; error: string | null }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12_000);
  try {
    const form = new FormData();
    form.append('chat_id', params.chatId);
    form.append('caption', params.caption.slice(0, TELEGRAM_CAPTION_LIMIT));
    form.append('parse_mode', 'HTML');
    const blob = new Blob([new Uint8Array(params.photoPng)], { type: 'image/png' });
    form.append('photo', blob, params.filename);

    const res = await fetch(
      `https://api.telegram.org/bot${encodeURIComponent(params.token)}/sendPhoto`,
      {
        method: 'POST',
        body: form,
        signal: controller.signal,
      }
    );

    const data = (await res.json().catch(() => null)) as { ok?: boolean; description?: string } | null;
    if (res.ok && data?.ok) {
      return { ok: true, error: null };
    }
    return {
      ok: false,
      error: redactSensitiveTokens(data?.description ?? `Telegram sendPhoto HTTP ${res.status}`),
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Telegram sendPhoto failed';
    return { ok: false, error: redactSensitiveTokens(msg) };
  } finally {
    clearTimeout(timeout);
  }
}

async function defaultTelegramTransport(
  message: string,
  options?: TelegramTransportOptions
): Promise<{ ok: boolean; error: string | null }> {
  const target = resolveTelegramTarget();
  if (!target.token || !target.chatId) {
    return {
      ok: false,
      error:
        'Telegram delivery disabled until TELEGRAM_BOT_TOKEN and TELEGRAM_CHANNEL_ID (or TELEGRAM_CHAT_ID) are configured on the server',
    };
  }

  // Prefer sendPhoto with candlestick + target overlay PNG when attached
  if (options?.photoPng && options.photoPng.length > 0 && message.length <= TELEGRAM_CAPTION_LIMIT) {
    const photoRes = await sendTelegramPhotoDirect({
      token: target.token,
      chatId: target.chatId,
      caption: message,
      photoPng: options.photoPng,
      filename: options.photoFilename ?? 'ctaquant-signal-chart.png',
    });
    if (photoRes.ok) {
      return photoRes;
    }
    // Fall back to sendMessage if photo upload fails so critical alerts are never silently dropped
  }

  const res = await safeFetchJson<{ ok: boolean; description?: string }>({
    provider: 'telegram',
    url: `https://api.telegram.org/bot${encodeURIComponent(target.token)}/sendMessage`,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: target.chatId,
      text: message,
      parse_mode: options?.parseMode ?? 'HTML',
      disable_web_page_preview: true,
    }),
    timeoutMs: 8000,
    retries: 2,
  });

  if (res.ok && res.data?.ok) {
    return { ok: true, error: null };
  }

  const rawErr = res.error ?? res.data?.description ?? 'Telegram delivery failed';
  return {
    ok: false,
    error: redactSensitiveTokens(rawErr),
  };
}

function getEffectiveTransport(): TelegramTransportFn {
  return customTransportForTests ?? defaultTelegramTransport;
}

function isTelegramTransportReady(): boolean {
  return customTransportForTests !== null || isTelegramConfigured();
}

export interface DispatchSignalEventInput {
  eventType: SignalAlertEventType;
  dedupeKey: string;
  dedupeWindowMs?: number;
  signalId?: string | null;
  canonicalAssetId?: string | null;
  exchange?: ExchangeId | null;
  exchangeSymbol?: string | null;
  timeframe?: PrimaryTimeframe | null;
  direction?: 'LONG' | 'SHORT' | null;
  fromState?: SignalLifecycleState | null;
  toState?: SignalLifecycleState | null;
  headline: string;
  details: string[];
  /** Optional pre-formatted institutional Telegram HTML caption/message */
  formattedMessageOverride?: string | null;
  /** Optional rendered candlestick + target chart PNG to deliver via sendPhoto */
  photoPng?: Buffer | null;
  photoFilename?: string;
  isTest?: boolean;
  forceDeliverTelegram?: boolean;
  config?: AutoSignalConfig;
  nowMs?: number;
}

/**
 * Core 9-event dispatcher: enforces event toggles, duplicate suppression, research-only copy,
 * Telegram Channel routing (with optional chart PNG upload), and atomic persistent audit logging.
 */
export async function dispatchAutomatedSignalNotification(
  input: DispatchSignalEventInput
): Promise<SignalNotificationRecord> {
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const cfg = input.config ?? loadAutoSignalConfig().config ?? DEFAULT_AUTO_SIGNAL_CONFIG;
  const isTest = Boolean(input.isTest);
  const message =
    input.formattedMessageOverride ??
    formatAutomatedSignalMessage({
      eventType: input.eventType,
      headline: input.headline,
      details: input.details,
      isTest,
    });

  const targetMeta = resolveTelegramTarget();
  const hasChartPhoto = Boolean(input.photoPng && input.photoPng.length > 0);

  const store = readStore();
  // Prune expired dedupe entries opportunistically
  for (const [key, entry] of Object.entries(store.dedupeLedger)) {
    if (!entry || entry.sentAtMs + entry.cooldownMs <= nowMs) {
      delete store.dedupeLedger[key];
    }
  }

  const makeBaseRecord = (
    deliveryChannel: 'TELEGRAM' | 'INTERNAL_LOG',
    deliveryStatus: SignalNotificationDeliveryStatus,
    attempts: number,
    lastAttemptAt: string | null,
    lastError: string | null
  ): SignalNotificationRecord => ({
    notificationId: makeNotificationId(nowMs),
    eventType: input.eventType,
    dedupeKey: input.dedupeKey,
    signalId: input.signalId ?? null,
    canonicalAssetId: input.canonicalAssetId ?? null,
    exchange: input.exchange ?? null,
    exchangeSymbol: input.exchangeSymbol ?? null,
    timeframe: input.timeframe ?? null,
    direction: input.direction ?? null,
    fromState: input.fromState ?? null,
    toState: input.toState ?? null,
    message,
    hasChartPhoto,
    targetKind: targetMeta.kind,
    deliveryChannel,
    deliveryStatus,
    attempts,
    createdAt: nowIso,
    lastAttemptAt,
    lastError,
    isTest,
    researchOnly: true,
    signal_approved: false,
    execution_enabled: false,
  });

  // 1. Respect per-event toggle unless explicit operator test
  if (!isTest && !cfg.notifications.alertEvents[input.eventType]) {
    const rec = makeBaseRecord(
      'INTERNAL_LOG',
      'SKIPPED_EVENT_DISABLED',
      0,
      null,
      `Notification event ${input.eventType} is disabled in Automated Signal configuration.`
    );
    store.notifications.unshift(rec);
    writeStore(store);
    emitNotificationRealtime(rec, store.notifications);
    return rec;
  }

  // 2. Duplicate suppression check (unless operator test)
  const dedupeWindowMs = input.dedupeWindowMs ?? SIGNAL_EVENT_DEDUPE_MS;
  if (!isTest && cfg.notifications.duplicateSuppression) {
    const existing = store.dedupeLedger[input.dedupeKey];
    if (existing && nowMs - existing.sentAtMs < existing.cooldownMs) {
      const remSec = Math.max(1, Math.ceil((existing.sentAtMs + existing.cooldownMs - nowMs) / 1000));
      const rec = makeBaseRecord(
        cfg.notifications.telegramEnabled ? 'TELEGRAM' : 'INTERNAL_LOG',
        'SUPPRESSED_DUPLICATE',
        0,
        null,
        `Duplicate signal notification suppressed for key ${input.dedupeKey} (${remSec}s remaining).`
      );
      store.notifications.unshift(rec);
      writeStore(store);
      emitNotificationRealtime(rec, store.notifications);
      return rec;
    }
    store.dedupeLedger[input.dedupeKey] = { sentAtMs: nowMs, cooldownMs: dedupeWindowMs };
  }

  const wantsTelegram = input.forceDeliverTelegram ?? cfg.notifications.telegramEnabled;

  // 3. Telegram disabled in config -> clean internal log
  if (!wantsTelegram) {
    const rec = makeBaseRecord('INTERNAL_LOG', 'LOGGED_TELEGRAM_OFF', 1, nowIso, null);
    store.notifications.unshift(rec);
    writeStore(store);
    emitNotificationRealtime(rec, store.notifications);
    return rec;
  }

  // 4. Server credentials missing -> fail gracefully with retryable record
  if (!isTelegramTransportReady()) {
    const rec = makeBaseRecord(
      'TELEGRAM',
      'DISABLED_NO_CREDENTIALS',
      0,
      nowIso,
      'Telegram delivery disabled until TELEGRAM_BOT_TOKEN and TELEGRAM_CHANNEL_ID (or TELEGRAM_CHAT_ID) are configured on the server'
    );
    store.notifications.unshift(rec);
    writeStore(store);
    emitNotificationRealtime(rec, store.notifications);
    return rec;
  }

  // 5. Deliver via server-side Telegram Channel transport (sendPhoto with targets chart if attached)
  const sendRes = await getEffectiveTransport()(message, {
    parseMode: 'HTML',
    photoPng: input.photoPng ?? null,
    photoFilename: input.photoFilename,
  });
  const rec = makeBaseRecord(
    'TELEGRAM',
    sendRes.ok ? 'DELIVERED' : 'FAILED',
    1,
    nowIso,
    sendRes.error ? redactSensitiveTokens(sendRes.error) : null
  );
  store.notifications.unshift(rec);
  writeStore(store);
  emitNotificationRealtime(rec, store.notifications);
  return rec;
}

/**
 * Generates a high-DPI PNG candlestick chart with Entry/SL/T1-T2-T3 overlays for a published signal
 * using real closed OHLCV candles from its preferred exchange.
 */
export async function generateSignalChartPhoto(
  sig: PublishedResearchSignal,
  options?: { candles?: OhlcvCandle[]; isTest?: boolean }
): Promise<Buffer | null> {
  try {
    let candles = options?.candles;
    if (!candles || candles.length === 0) {
      const fetched = await fetchCandlesForExchange(
        sig.preferredExchange,
        sig.preferredSymbol,
        sig.timeframe,
        120
      );
      candles = fetched.candles;
    }
    if (!candles || candles.length === 0) {
      return null;
    }
    const rendered = renderSignalChartPng({
      signal: sig,
      candles,
      isTest: options?.isTest,
    });
    return rendered.pngBuffer;
  } catch {
    return null;
  }
}

/**
 * Emits NEW_LONG_SIGNAL / NEW_SHORT_SIGNAL channel posts with professional HTML formatting
 * and an attached candlestick chart PNG showing Entry Zone, Stop-Loss, and T1/T2/T3 targets.
 */
export async function dispatchPublishedSignalAlerts(
  signals: PublishedResearchSignal[],
  options?: {
    config?: AutoSignalConfig;
    nowMs?: number;
    candlesBySignalId?: Record<string, OhlcvCandle[]>;
    skipLiveChartFetch?: boolean;
  }
): Promise<SignalNotificationRecord[]> {
  const results: SignalNotificationRecord[] = [];
  for (const sig of signals) {
    const eventType: SignalAlertEventType =
      sig.direction === 'LONG' ? 'NEW_LONG_SIGNAL' : 'NEW_SHORT_SIGNAL';
    const t1 = sig.targets.find((t) => t.level === 'T1')?.price;
    const t2 = sig.targets.find((t) => t.level === 'T2')?.price;
    const t3 = sig.targets.find((t) => t.level === 'T3')?.price;

    // Render chart PNG when candles are supplied OR when real Telegram delivery is active
    const suppliedCandles = options?.candlesBySignalId?.[sig.signalId];
    let photoPng: Buffer | null = null;
    if (suppliedCandles && suppliedCandles.length > 0) {
      photoPng = await generateSignalChartPhoto(sig, { candles: suppliedCandles });
    } else if (!options?.skipLiveChartFetch && customTransportForTests === null) {
      photoPng = await generateSignalChartPhoto(sig);
    }

    const formattedPost = formatProfessionalSignalPost(sig);

    const rec = await dispatchAutomatedSignalNotification({
      eventType,
      dedupeKey: `SIG_PUB:${sig.signalId}:${eventType}`,
      dedupeWindowMs: SIGNAL_EVENT_DEDUPE_MS,
      signalId: sig.signalId,
      canonicalAssetId: sig.canonicalAssetId,
      exchange: sig.preferredExchange,
      exchangeSymbol: sig.preferredSymbol,
      timeframe: sig.timeframe,
      direction: sig.direction,
      fromState: null,
      toState: sig.state,
      headline: `${sig.canonicalAssetId} ${sig.direction} (${sig.timeframe}) on ${sig.preferredExchange.toUpperCase()} ${sig.preferredSymbol}`,
      details: [
        `Signal ID: ${sig.signalId} | Verifier: ${sig.verificationId} (PASS)`,
        `Entry Zone: ${sig.entryZoneLow} - ${sig.entryZoneHigh} (Ref: ${sig.referenceEntry}) | Stop Ref: ${sig.stopLossReference} (${sig.stopDistancePct.toFixed(2)}%)`,
        `Targets: T1=${t1 ?? 'n/a'} | T2=${t2 ?? 'n/a'} | T3=${t3 ?? 'n/a'} | R:R 1:${sig.riskRewardRatio.toFixed(2)}`,
      ],
      formattedMessageOverride: formattedPost,
      photoPng,
      photoFilename: `${sig.canonicalAssetId.toLowerCase()}-${sig.direction.toLowerCase()}-${sig.timeframe}.png`,
      config: options?.config,
      nowMs: options?.nowMs,
    });
    results.push(rec);
  }
  return results;
}

/**
 * Emits lifecycle transition alerts (ENTRY_TRIGGER_OBSERVED, TARGET_OBSERVED,
 * STOP_LOSS_OBSERVED, SIGNAL_INVALIDATED, SIGNAL_EXPIRED) for Phase H monitor events.
 */
export async function dispatchLifecycleTransitionAlerts(
  events: LifecycleTransitionEvent[],
  options?: { config?: AutoSignalConfig; nowMs?: number }
): Promise<SignalNotificationRecord[]> {
  const results: SignalNotificationRecord[] = [];
  for (const ev of events) {
    const rec = await dispatchAutomatedSignalNotification({
      eventType: ev.eventType,
      dedupeKey: `SIG_LIFE:${ev.signalId}:${ev.toState}:${ev.eventType}`,
      dedupeWindowMs: SIGNAL_EVENT_DEDUPE_MS,
      signalId: ev.signalId,
      canonicalAssetId: ev.canonicalAssetId,
      exchange: ev.preferredExchange,
      exchangeSymbol: ev.preferredSymbol,
      timeframe: ev.timeframe,
      direction: ev.direction,
      fromState: ev.fromState,
      toState: ev.toState,
      headline: `${ev.canonicalAssetId}/USDT · ${ev.direction} · ${ev.timeframe.toUpperCase()} (${ev.fromState} -> ${ev.toState})`,
      details: [
        `Venue: ${ev.preferredExchange.toUpperCase()} (${ev.preferredSymbol}) | Signal ID: ${ev.signalId}`,
        `Observed Price: ${ev.observedPrice !== null ? formatChartPrice(ev.observedPrice) : 'n/a'} | Time: ${formatUtcTimestamp(ev.at)}`,
        `Audit: ${ev.reason}`,
      ],
      config: options?.config,
      nowMs: options?.nowMs,
    });
    results.push(rec);
  }
  return results;
}

/**
 * Emits operational failure notifications (SCANNER_FAILURE or DATA_QUALITY_FAILURE)
 * with built-in 15-minute duplicate suppression per failure scope.
 */
export async function dispatchSystemFailureAlert(params: {
  eventType: 'SCANNER_FAILURE' | 'DATA_QUALITY_FAILURE';
  scopeKey: string;
  headline: string;
  details: string[];
  canonicalAssetId?: string | null;
  exchange?: ExchangeId | null;
  exchangeSymbol?: string | null;
  timeframe?: PrimaryTimeframe | null;
  config?: AutoSignalConfig;
  nowMs?: number;
}): Promise<SignalNotificationRecord> {
  return dispatchAutomatedSignalNotification({
    eventType: params.eventType,
    dedupeKey: `SYS_FAIL:${params.eventType}:${params.scopeKey}`,
    dedupeWindowMs: SYSTEM_ALERT_COOLDOWN_MS,
    signalId: null,
    canonicalAssetId: params.canonicalAssetId ?? null,
    exchange: params.exchange ?? null,
    exchangeSymbol: params.exchangeSymbol ?? null,
    timeframe: params.timeframe ?? null,
    direction: null,
    fromState: null,
    toState: null,
    headline: params.headline,
    details: params.details,
    config: params.config,
    nowMs: params.nowMs,
  });
}

/**
 * Builds a realistic synthetic test PublishedResearchSignal anchored to real live BTC candles
 * (for previewing the exact Telegram Channel photo + targets format without touching the signal store).
 */
export async function buildLiveTestSignalAndChart(
  direction: 'LONG' | 'SHORT',
  nowMs = Date.now()
): Promise<{ signal: PublishedResearchSignal; photoPng: Buffer | null }> {
  const iso = new Date(nowMs).toISOString();
  const fetched = await fetchCandlesForExchange('okx', 'BTC-USDT-SWAP', '15m', 100).catch(() => ({
    candles: [] as OhlcvCandle[],
    error: 'unavailable',
  }));
  const closed = fetched.candles.filter((c) => c.isClosed);
  const lastPrice = closed.length > 0 ? closed[closed.length - 1].close : 50_000;
  const isLong = direction === 'LONG';
  const riskDist = lastPrice * 0.012;
  const sl = isLong ? lastPrice - riskDist : lastPrice + riskDist;
  const t1 = isLong ? lastPrice + riskDist : lastPrice - riskDist;
  const t2 = isLong ? lastPrice + riskDist * 2 : lastPrice - riskDist * 2;
  const t3 = isLong ? lastPrice + riskDist * 3 : lastPrice - riskDist * 3;

  const syntheticSignal: PublishedResearchSignal = {
    signalId: `SIG-TEST-${nowMs.toString(36).toUpperCase().slice(-6)}`,
    pipelineRunId: 'PIPE-TEST-PREVIEW',
    verificationId: 'VER-TEST-13OF13',
    configVersion: 1,
    configHash: 'testpreview',
    canonicalAssetId: 'BTC',
    assetName: 'Bitcoin',
    profiles: ['MAJOR_COINS'],
    preferredExchange: 'okx',
    preferredSymbol: 'BTC-USDT-SWAP',
    timeframe: '15m',
    direction,
    state: 'PUBLISHED',
    publishedAt: iso,
    expiresAt: new Date(nowMs + 4 * 3600_000).toISOString(),
    cooldownUntil: new Date(nowMs + 3600_000).toISOString(),
    updatedAt: iso,
    referenceEntry: lastPrice,
    entryZoneLow: lastPrice * 0.9985,
    entryZoneHigh: lastPrice * 1.0015,
    entryTrigger: 'Synthetic operator preview zone',
    invalidationPrice: sl,
    stopLossReference: sl,
    stopDistancePct: 1.2,
    targets: [
      {
        level: 'T1',
        label: 'Target 1 (1.0R)',
        price: t1,
        rrMultiple: 1.0,
        distancePct: 1.2,
        basis: 'RISK_MULTIPLE_PROJECTION',
        structuralRef: null,
        verified: true,
      },
      {
        level: 'T2',
        label: 'Target 2 (2.0R)',
        price: t2,
        rrMultiple: 2.0,
        distancePct: 2.4,
        basis: 'RISK_MULTIPLE_PROJECTION',
        structuralRef: null,
        verified: true,
      },
      {
        level: 'T3',
        label: 'Target 3 (3.0R)',
        price: t3,
        rrMultiple: 3.0,
        distancePct: 3.6,
        basis: 'RISK_MULTIPLE_PROJECTION',
        structuralRef: null,
        verified: true,
      },
    ],
    primaryTargetPrice: t3,
    riskRewardRatio: 3.0,
    spreadBps: 0.25,
    estimatedSlippageBps: 0.14,
    adverseFundingCostBps: 0.0,
    mtfStatus: 'ALIGNED',
    confluenceAligned: 5,
    retestObserved: true,
    rationale: ['Synthetic operator Telegram Channel chart & caption preview'],
    invalidationConditions: ['Synthetic test only'],
    stateHistory: [],
    disclaimer: 'SYNTHETIC OPERATOR TEST ONLY',
    signal_approved: false,
    execution_enabled: false,
  };

  let photoPng: Buffer | null = null;
  if (closed.length >= 10) {
    try {
      photoPng = renderSignalChartPng({
        signal: syntheticSignal,
        candles: closed,
        isTest: true,
      }).pngBuffer;
    } catch {
      photoPng = null;
    }
  }

  return { signal: syntheticSignal, photoPng };
}

/**
 * Sends a clearly marked synthetic RESEARCH TEST notification for any of the 9 event types.
 * For NEW_LONG_SIGNAL and NEW_SHORT_SIGNAL, attaches a live candlestick chart PNG with targets.
 */
export async function sendTestSignalNotification(params: {
  eventType: SignalAlertEventType;
  deliverTelegram: boolean;
  config?: AutoSignalConfig;
  nowMs?: number;
}): Promise<SignalNotificationRecord> {
  const nowMs = params.nowMs ?? Date.now();
  const isSignalCard =
    params.eventType === 'NEW_LONG_SIGNAL' || params.eventType === 'NEW_SHORT_SIGNAL';
  const direction: 'LONG' | 'SHORT' = params.eventType === 'NEW_SHORT_SIGNAL' ? 'SHORT' : 'LONG';

  let formattedMessageOverride: string | null = null;
  let photoPng: Buffer | null = null;

  if (isSignalCard && customTransportForTests === null) {
    const preview = await buildLiveTestSignalAndChart(direction, nowMs);
    formattedMessageOverride = formatProfessionalSignalPost(preview.signal, { isTest: true });
    photoPng = preview.photoPng;
  }

  return dispatchAutomatedSignalNotification({
    eventType: params.eventType,
    dedupeKey: `TEST:${params.eventType}:${nowMs}`,
    signalId: null,
    canonicalAssetId: 'BTC',
    exchange: 'okx',
    exchangeSymbol: 'BTC-USDT-SWAP',
    timeframe: '15m',
    direction,
    headline: `Operator verification test for ${params.eventType}`,
    details: [
      'Synthetic test payload triggered from Automated Signal Center.',
      'Verifies research-only copy enforcement, chart photo attachment, and Telegram Channel routing.',
    ],
    formattedMessageOverride,
    photoPng,
    photoFilename: `ctaquant-test-${direction.toLowerCase()}-chart.png`,
    isTest: true,
    forceDeliverTelegram: params.deliverTelegram,
    config: params.config,
    nowMs,
  });
}

export async function retrySignalNotification(
  notificationId: string,
  nowMs = Date.now()
): Promise<SignalNotificationRecord | null> {
  const store = readStore();
  const idx = store.notifications.findIndex((n) => n.notificationId === notificationId);
  if (idx === -1) return null;

  const target = store.notifications[idx];
  if (target.deliveryChannel !== 'TELEGRAM') {
    throw new Error('Only Telegram signal notifications can be retried.');
  }
  if (target.deliveryStatus === 'DELIVERED') {
    return target;
  }

  const nowIso = new Date(nowMs).toISOString();
  if (!isTelegramTransportReady()) {
    const updated: SignalNotificationRecord = {
      ...target,
      deliveryStatus: 'DISABLED_NO_CREDENTIALS',
      lastAttemptAt: nowIso,
      lastError:
        'Telegram delivery disabled until TELEGRAM_BOT_TOKEN and TELEGRAM_CHANNEL_ID (or TELEGRAM_CHAT_ID) are configured on the server',
    };
    store.notifications[idx] = updated;
    writeStore(store);
    return updated;
  }

  const sendRes = await getEffectiveTransport()(target.message, { parseMode: 'HTML' });
  const updated: SignalNotificationRecord = {
    ...target,
    attempts: target.attempts + 1,
    lastAttemptAt: nowIso,
    deliveryStatus: sendRes.ok ? 'DELIVERED' : 'FAILED',
    lastError: sendRes.error ? redactSensitiveTokens(sendRes.error) : null,
  };
  store.notifications[idx] = updated;
  writeStore(store);
  emitNotificationRealtime(updated, store.notifications);
  return updated;
}

export async function retryFailedSignalNotifications(options?: {
  maxAttempts?: number;
  maxBatch?: number;
  minRetryDelayMs?: number;
  nowMs?: number;
}): Promise<{ retried: number; delivered: number }> {
  const nowMs = options?.nowMs ?? Date.now();
  const maxAttempts = options?.maxAttempts ?? 3;
  const maxBatch = options?.maxBatch ?? 5;
  const minDelayMs = options?.minRetryDelayMs ?? 30_000;
  if (!isTelegramTransportReady()) return { retried: 0, delivered: 0 };

  const store = readStore();
  const candidates = store.notifications
    .filter((n) => {
      if (n.deliveryChannel !== 'TELEGRAM' || n.deliveryStatus !== 'FAILED') return false;
      if ((n.attempts ?? 0) >= maxAttempts) return false;
      const lastMs = n.lastAttemptAt ? Date.parse(n.lastAttemptAt) : Date.parse(n.createdAt);
      return !Number.isFinite(lastMs) || nowMs - lastMs >= minDelayMs;
    })
    .slice(0, maxBatch);

  let retried = 0;
  let delivered = 0;
  for (const item of candidates) {
    const res = await retrySignalNotification(item.notificationId, nowMs);
    if (res) {
      retried += 1;
      if (res.deliveryStatus === 'DELIVERED') delivered += 1;
    }
  }
  return { retried, delivered };
}

function buildSummary(notifications: SignalNotificationRecord[]): SignalNotificationsSummary {
  const byEventType = Object.fromEntries(
    ALL_SIGNAL_ALERT_EVENTS.map((ev) => [ev, 0])
  ) as Record<SignalAlertEventType, number>;

  let delivered = 0;
  let loggedTelegramOff = 0;
  let suppressedDuplicate = 0;
  let skippedEventDisabled = 0;
  let disabledNoCredentials = 0;
  let failed = 0;

  for (const n of notifications) {
    if (byEventType[n.eventType] !== undefined) {
      byEventType[n.eventType] += 1;
    }
    if (n.deliveryStatus === 'DELIVERED') delivered += 1;
    else if (n.deliveryStatus === 'LOGGED_TELEGRAM_OFF') loggedTelegramOff += 1;
    else if (n.deliveryStatus === 'SUPPRESSED_DUPLICATE') suppressedDuplicate += 1;
    else if (n.deliveryStatus === 'SKIPPED_EVENT_DISABLED') skippedEventDisabled += 1;
    else if (n.deliveryStatus === 'DISABLED_NO_CREDENTIALS') disabledNoCredentials += 1;
    else if (n.deliveryStatus === 'FAILED') failed += 1;
  }

  return {
    total: notifications.length,
    delivered,
    loggedTelegramOff,
    suppressedDuplicate,
    skippedEventDisabled,
    disabledNoCredentials,
    failed,
    byEventType,
    lastNotificationAt: notifications[0]?.createdAt ?? null,
    storageType: 'SERVER_PERSISTENT',
  };
}

export function listSignalNotifications(options?: {
  eventType?: SignalAlertEventType;
  status?: SignalNotificationDeliveryStatus;
  signalId?: string;
  limit?: number;
}): SignalNotificationsResponse {
  const store = readStore();
  const cfg = loadAutoSignalConfig().config ?? DEFAULT_AUTO_SIGNAL_CONFIG;
  const targetMeta = resolveTelegramTarget();
  let filtered = store.notifications;

  if (options?.eventType) {
    filtered = filtered.filter((n) => n.eventType === options.eventType);
  }
  if (options?.status) {
    filtered = filtered.filter((n) => n.deliveryStatus === options.status);
  }
  if (options?.signalId) {
    filtered = filtered.filter((n) => n.signalId === options.signalId);
  }

  const limit = Math.max(1, Math.min(200, options?.limit ?? 60));

  return {
    notifications: filtered.slice(0, limit),
    summary: buildSummary(store.notifications),
    telegramConfigured: isTelegramConfigured(),
    telegramTargetKind: targetMeta.kind,
    telegramTargetEnvVar: targetMeta.envVar,
    telegramTargetMasked: targetMeta.maskedTarget,
    telegramEnabled: cfg.notifications.telegramEnabled,
    duplicateSuppression: cfg.notifications.duplicateSuppression,
    alertEvents: { ...cfg.notifications.alertEvents },
    signal_approved: false,
    execution_enabled: false,
  };
}

export function getAllSignalNotificationsForCloudSnapshot(limit = 200): SignalNotificationRecord[] {
  const store = readStore();
  const clamped = Math.max(1, Math.min(MAX_SIGNAL_NOTIFICATIONS, Math.round(limit)));
  return store.notifications.slice(0, clamped);
}

function isValidCloudNotificationRecord(raw: unknown): raw is SignalNotificationRecord {
  if (!raw || typeof raw !== 'object') return false;
  const n = raw as Partial<SignalNotificationRecord>;
  return (
    typeof n.notificationId === 'string' &&
    n.notificationId.length > 0 &&
    typeof n.eventType === 'string' &&
    typeof n.dedupeKey === 'string' &&
    (n.deliveryChannel === 'TELEGRAM' || n.deliveryChannel === 'INTERNAL_LOG') &&
    typeof n.deliveryStatus === 'string' &&
    typeof n.createdAt === 'string' &&
    typeof n.message === 'string'
  );
}

export function restoreSignalNotificationsFromCloudSnapshot(incoming: unknown[]): {
  restoredCount: number;
  upgradedCount: number;
  totalCount: number;
} {
  if (!Array.isArray(incoming) || incoming.length === 0) {
    const existing = readStore();
    return { restoredCount: 0, upgradedCount: 0, totalCount: existing.notifications.length };
  }

  const store = readStore();
  const byId = new Map<string, SignalNotificationRecord>();
  for (const n of store.notifications) {
    byId.set(n.notificationId, n);
  }

  let restoredCount = 0;
  let upgradedCount = 0;
  const nowMs = Date.now();

  for (const raw of incoming.slice(0, MAX_SIGNAL_NOTIFICATIONS)) {
    if (!isValidCloudNotificationRecord(raw)) continue;

    const normalized: SignalNotificationRecord = {
      ...raw,
      researchOnly: true,
      signal_approved: false,
      execution_enabled: false,
    };

    const existing = byId.get(normalized.notificationId);
    if (!existing) {
      byId.set(normalized.notificationId, normalized);
      restoredCount += 1;
    } else {
      const cloudDeliveredUpgrade =
        normalized.deliveryStatus === 'DELIVERED' && existing.deliveryStatus !== 'DELIVERED';
      const cloudMoreAttempts = (normalized.attempts ?? 0) > (existing.attempts ?? 0);
      const cloudAttemptMs = normalized.lastAttemptAt ? Date.parse(normalized.lastAttemptAt) : 0;
      const localAttemptMs = existing.lastAttemptAt ? Date.parse(existing.lastAttemptAt) : 0;

      if (cloudDeliveredUpgrade || cloudMoreAttempts || cloudAttemptMs > localAttemptMs) {
        byId.set(normalized.notificationId, normalized);
        upgradedCount += 1;
      }
    }

    // Hydrate dedupe ledger for recent non-test notifications so restored events are not re-sent after server restart
    if (
      !normalized.isTest &&
      normalized.dedupeKey &&
      (normalized.deliveryStatus === 'DELIVERED' || normalized.deliveryStatus === 'LOGGED_TELEGRAM_OFF')
    ) {
      const createdMs = Date.parse(normalized.createdAt);
      if (Number.isFinite(createdMs) && nowMs - createdMs < SIGNAL_EVENT_DEDUPE_MS) {
        const currentDedupe = store.dedupeLedger[normalized.dedupeKey];
        if (!currentDedupe || currentDedupe.sentAtMs < createdMs) {
          store.dedupeLedger[normalized.dedupeKey] = {
            sentAtMs: createdMs,
            cooldownMs: SIGNAL_EVENT_DEDUPE_MS,
          };
        }
      }
    }
  }

  if (restoredCount > 0 || upgradedCount > 0) {
    store.notifications = Array.from(byId.values())
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      .slice(0, MAX_SIGNAL_NOTIFICATIONS);
    writeStore(store);
  }

  return {
    restoredCount,
    upgradedCount,
    totalCount: store.notifications.length,
  };
}

