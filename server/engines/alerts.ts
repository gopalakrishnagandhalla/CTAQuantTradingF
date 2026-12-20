import fs from 'fs';
import path from 'path';
import type { ActiveCooldownInfo, AlertRecord, AlertType, ExchangeId } from '../../src/types/market.ts';
import { redactSensitiveTokens, safeFetchJson } from '../providers/http.ts';
import { atomicWriteJsonFile, withFileLock } from '../storage/fileMutex.ts';

interface PersistedAlertsState {
  history: AlertRecord[];
  cooldowns: Record<string, { lastSentMs: number; cooldownSec: number }>;
}

const MAX_ALERT_HISTORY = 200;

let customAlertsDir: string | null = null;

export function setAlertsDataDirForTests(dir: string | null): void {
  customAlertsDir = dir;
}

function getAlertsFilePath(): string {
  const baseDir = path.resolve(customAlertsDir ?? path.join(process.cwd(), 'data'));
  const resolved = path.resolve(baseDir, 'alerts-history.json');
  if (!resolved.startsWith(baseDir + path.sep)) {
    throw new Error('Invalid alerts storage path');
  }
  return resolved;
}

function ensureDirExists(dirPath: string): void {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

function readAlertsState(): PersistedAlertsState {
  try {
    const filePath = getAlertsFilePath();
    if (!fs.existsSync(filePath)) {
      return { history: [], cooldowns: {} };
    }
    const raw = fs.readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<PersistedAlertsState>;
    return {
      history: Array.isArray(parsed.history) ? parsed.history : [],
      cooldowns: parsed.cooldowns && typeof parsed.cooldowns === 'object' ? parsed.cooldowns : {},
    };
  } catch {
    return { history: [], cooldowns: {} };
  }
}

function writeAlertsState(state: PersistedAlertsState): void {
  atomicWriteJsonFile(getAlertsFilePath(), state, true);
}

export function resetAlertsForTests(): void {
  const filePath = getAlertsFilePath();
  if (fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
  }
}

export type TelegramTargetKind = 'CHANNEL' | 'GROUP' | 'DIRECT_BOT_CHAT' | 'UNCONFIGURED';

export interface ResolvedTelegramTarget {
  token: string | null;
  chatId: string | null;
  envVar: 'TELEGRAM_CHANNEL_ID' | 'TELEGRAM_CHAT_ID' | null;
  kind: TelegramTargetKind;
  maskedTarget: string | null;
}

function maskChatId(chatId: string): string {
  if (chatId.startsWith('@')) {
    if (chatId.length <= 5) return '@****';
    return `${chatId.slice(0, 3)}${'*'.repeat(Math.max(2, chatId.length - 5))}${chatId.slice(-2)}`;
  }
  if (chatId.length <= 4) return '****';
  return `${chatId.slice(0, 4)}${'*'.repeat(Math.max(2, chatId.length - 6))}${chatId.slice(-2)}`;
}

export function classifyTelegramTargetId(chatId: string | null): TelegramTargetKind {
  if (!chatId) return 'UNCONFIGURED';
  const trimmed = chatId.trim();
  if (!trimmed) return 'UNCONFIGURED';
  if (trimmed.startsWith('@') || /^-100\d{5,}$/.test(trimmed)) return 'CHANNEL';
  if (/^-\d+$/.test(trimmed)) return 'GROUP';
  return 'DIRECT_BOT_CHAT';
}

/**
 * Resolves server-side Telegram credentials, strictly preferring TELEGRAM_CHANNEL_ID
 * so automated research signals post directly to the user's Telegram Channel rather than a bot DM.
 */
export function resolveTelegramTarget(): ResolvedTelegramTarget {
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim() || null;
  const channelId = process.env.TELEGRAM_CHANNEL_ID?.trim() || null;
  const legacyChatId = process.env.TELEGRAM_CHAT_ID?.trim() || null;
  const chatId = channelId ?? legacyChatId;
  const envVar = channelId ? 'TELEGRAM_CHANNEL_ID' : legacyChatId ? 'TELEGRAM_CHAT_ID' : null;
  return {
    token,
    chatId,
    envVar,
    kind: classifyTelegramTargetId(chatId),
    maskedTarget: chatId ? maskChatId(chatId) : null,
  };
}

export function isTelegramConfigured(): boolean {
  const t = resolveTelegramTarget();
  return Boolean(t.token && t.chatId);
}

export function getAlertHistory(): AlertRecord[] {
  return readAlertsState().history;
}

export function getActiveCooldowns(nowMs = Date.now()): ActiveCooldownInfo[] {
  const state = readAlertsState();
  const active: ActiveCooldownInfo[] = [];
  for (const [dedupeKey, entry] of Object.entries(state.cooldowns)) {
    if (!entry || !Number.isFinite(entry.lastSentMs) || !Number.isFinite(entry.cooldownSec)) continue;
    const expiresMs = entry.lastSentMs + entry.cooldownSec * 1000;
    if (expiresMs > nowMs) {
      active.push({
        dedupeKey,
        lastSentAt: new Date(entry.lastSentMs).toISOString(),
        expiresAt: new Date(expiresMs).toISOString(),
        remainingSec: Math.ceil((expiresMs - nowMs) / 1000),
        cooldownSec: entry.cooldownSec,
      });
    }
  }
  active.sort((a, b) => b.remainingSec - a.remainingSec);
  return active;
}

/**
 * Enforces strictly research-only alert copy so outgoing Telegram notifications
 * never imply guaranteed profits, financial advice, or approved live execution.
 */
export function buildResearchOnlyAlertMessage(params: {
  type: AlertType;
  canonicalAssetId: string;
  exchange: ExchangeId;
  exchangeSymbol: string;
  summary: string;
}): string {
  const sanitizedSummary = params.summary
    .replace(/\b(guaranteed\s+profit|guaranteed\s+win|sure\s+win|risk[- ]?free|100%\s+win|buy\s+now|sell\s+now)\b/gi, '[filtered-claim]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 280);

  return [
    '[CTAQuantTrading RESEARCH ONLY — NOT A TRADE SIGNAL | NO GUARANTEED OUTCOMES]',
    `${params.type} | ${params.canonicalAssetId.toUpperCase()} (${params.exchange.toUpperCase()} ${params.exchangeSymbol.toUpperCase()})`,
    sanitizedSummary,
    'Execution Disabled (signal_approved=false, execution_enabled=false)',
  ].join(' | ');
}

async function sendTelegramPayload(message: string): Promise<{
  ok: boolean;
  error: string | null;
}> {
  const target = resolveTelegramTarget();
  if (!target.token || !target.chatId) {
    return {
      ok: false,
      error:
        'Telegram delivery disabled until TELEGRAM_BOT_TOKEN and TELEGRAM_CHANNEL_ID (or TELEGRAM_CHAT_ID) are configured on the server',
    };
  }

  const res = await safeFetchJson<{ ok: boolean; description?: string }>({
    provider: 'telegram',
    url: `https://api.telegram.org/bot${encodeURIComponent(target.token)}/sendMessage`,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: target.chatId,
      text: message,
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

export async function verifyTelegramCredentials(): Promise<{
  configured: boolean;
  verified: boolean;
  botUsername: string | null;
  chatIdMasked: string | null;
  targetEnvVar: 'TELEGRAM_CHANNEL_ID' | 'TELEGRAM_CHAT_ID' | null;
  targetKind: TelegramTargetKind;
  chatTitle: string | null;
  chatType: string | null;
  isChannel: boolean;
  warning: string | null;
  checkedAt: string;
  error: string | null;
}> {
  const checkedAt = new Date().toISOString();
  const target = resolveTelegramTarget();

  if (!target.token || !target.chatId) {
    return {
      configured: false,
      verified: false,
      botUsername: null,
      chatIdMasked: null,
      targetEnvVar: target.envVar,
      targetKind: target.kind,
      chatTitle: null,
      chatType: null,
      isChannel: false,
      warning: null,
      checkedAt,
      error:
        'Server environment variables TELEGRAM_BOT_TOKEN and TELEGRAM_CHANNEL_ID (e.g. -100... or @channel) are not both configured.',
    };
  }

  const res = await safeFetchJson<{ ok: boolean; result?: { username?: string }; description?: string }>({
    provider: 'telegram',
    url: `https://api.telegram.org/bot${encodeURIComponent(target.token)}/getMe`,
    method: 'GET',
    timeoutMs: 7000,
    retries: 1,
  });

  if (!res.ok || !res.data?.ok) {
    return {
      configured: true,
      verified: false,
      botUsername: null,
      chatIdMasked: target.maskedTarget,
      targetEnvVar: target.envVar,
      targetKind: target.kind,
      chatTitle: null,
      chatType: null,
      isChannel: false,
      warning: null,
      checkedAt,
      error: redactSensitiveTokens(res.error ?? res.data?.description ?? 'Telegram getMe verification failed'),
    };
  }

  const botUsername = res.data.result?.username ?? null;

  // Verify the destination Telegram Channel/Chat via getChat
  const chatRes = await safeFetchJson<{
    ok: boolean;
    result?: { id?: number; type?: string; title?: string; username?: string };
    description?: string;
  }>({
    provider: 'telegram',
    url: `https://api.telegram.org/bot${encodeURIComponent(target.token)}/getChat?chat_id=${encodeURIComponent(target.chatId)}`,
    method: 'GET',
    timeoutMs: 7000,
    retries: 1,
  });

  if (!chatRes.ok || !chatRes.data?.ok) {
    const channelErr = redactSensitiveTokens(
      chatRes.error ?? chatRes.data?.description ?? 'Telegram channel getChat check failed'
    );
    return {
      configured: true,
      verified: true,
      botUsername,
      chatIdMasked: target.maskedTarget,
      targetEnvVar: target.envVar,
      targetKind: target.kind,
      chatTitle: null,
      chatType: null,
      isChannel: target.kind === 'CHANNEL',
      warning: `Bot token verified, but channel access could not be confirmed (${channelErr}). Ensure the bot is added as an Administrator with "Post Messages" permission in your Telegram Channel.`,
      checkedAt,
      error: null,
    };
  }

  const chatType = chatRes.data.result?.type ?? null;
  const chatTitle =
    chatRes.data.result?.title ??
    (chatRes.data.result?.username ? `@${chatRes.data.result.username}` : null);
  const isChannel = chatType === 'channel';
  const warning =
    chatType === 'private'
      ? 'Current destination is a private bot DM, not a Telegram Channel. Set TELEGRAM_CHANNEL_ID to your channel (@YourChannel or -100xxxxxxxxxx) and add the bot as Channel Admin with "Post Messages" permission.'
      : null;

  return {
    configured: true,
    verified: true,
    botUsername,
    chatIdMasked: target.maskedTarget,
    targetEnvVar: target.envVar,
    targetKind: isChannel ? 'CHANNEL' : target.kind,
    chatTitle,
    chatType,
    isChannel,
    warning,
    checkedAt,
    error: null,
  };
}

export async function dispatchResearchAlert(params: {
  type: AlertType;
  canonicalAssetId: string;
  exchange: ExchangeId;
  exchangeSymbol: string;
  summary: string;
  cooldownSec?: number;
  deliverTelegram?: boolean;
  nowMs?: number;
}): Promise<AlertRecord> {
  const now = params.nowMs ?? Date.now();
  const cooldownSec = Math.min(Math.max(Number(params.cooldownSec ?? 300), 10), 86400);
  const cooldownMs = cooldownSec * 1000;
  const symbolUpper = params.exchangeSymbol.toUpperCase().trim();
  const assetUpper = params.canonicalAssetId.toUpperCase().trim();
  const dedupeKey = `${params.type}:${params.exchange}:${symbolUpper}`;

  const makeId = () =>
    `ALT-${now.toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 5).toUpperCase()}`;

  return withFileLock(getAlertsFilePath(), async () => {
    const state = readAlertsState();
    // Prune expired cooldown entries opportunistically
    for (const [key, entry] of Object.entries(state.cooldowns)) {
      if (!entry || entry.lastSentMs + entry.cooldownSec * 1000 <= now) {
        delete state.cooldowns[key];
      }
    }

    const existingCooldown = state.cooldowns[dedupeKey];
    const researchMessage = buildResearchOnlyAlertMessage({
      type: params.type,
      canonicalAssetId: assetUpper,
      exchange: params.exchange,
      exchangeSymbol: symbolUpper,
      summary: params.summary,
    });

    if (existingCooldown && now - existingCooldown.lastSentMs < cooldownMs) {
      const remaining = Math.ceil((existingCooldown.lastSentMs + cooldownMs - now) / 1000);
      const suppressed: AlertRecord = {
        id: makeId(),
        dedupeKey,
        type: params.type,
        canonicalAssetId: assetUpper,
        exchange: params.exchange,
        exchangeSymbol: symbolUpper,
        message: researchMessage,
        createdAt: new Date(now).toISOString(),
        lastAttemptAt: null,
        cooldownSec,
        deliveryChannel: params.deliverTelegram ? 'TELEGRAM' : 'INTERNAL_LOG',
        deliveryStatus: 'SUPPRESSED_COOLDOWN',
        attempts: 0,
        lastError: `Duplicate alert suppressed (${remaining}s remaining in ${cooldownSec}s cooldown)`,
        researchOnly: true,
        executionEnabled: false,
      };
      state.history.unshift(suppressed);
      if (state.history.length > MAX_ALERT_HISTORY) state.history.length = MAX_ALERT_HISTORY;
      writeAlertsState(state);
      return suppressed;
    }

    state.cooldowns[dedupeKey] = { lastSentMs: now, cooldownSec };

    if (!params.deliverTelegram) {
      const logged: AlertRecord = {
        id: makeId(),
        dedupeKey,
        type: params.type,
        canonicalAssetId: assetUpper,
        exchange: params.exchange,
        exchangeSymbol: symbolUpper,
        message: researchMessage,
        createdAt: new Date(now).toISOString(),
        lastAttemptAt: new Date(now).toISOString(),
        cooldownSec,
        deliveryChannel: 'INTERNAL_LOG',
        deliveryStatus: 'LOGGED',
        attempts: 1,
        lastError: null,
        researchOnly: true,
        executionEnabled: false,
      };
      state.history.unshift(logged);
      if (state.history.length > MAX_ALERT_HISTORY) state.history.length = MAX_ALERT_HISTORY;
      writeAlertsState(state);
      return logged;
    }

    if (!isTelegramConfigured()) {
      const disabled: AlertRecord = {
        id: makeId(),
        dedupeKey,
        type: params.type,
        canonicalAssetId: assetUpper,
        exchange: params.exchange,
        exchangeSymbol: symbolUpper,
        message: researchMessage,
        createdAt: new Date(now).toISOString(),
        lastAttemptAt: new Date(now).toISOString(),
        cooldownSec,
        deliveryChannel: 'TELEGRAM',
        deliveryStatus: 'DISABLED_NO_CREDENTIALS',
        attempts: 0,
        lastError: 'Telegram delivery disabled until TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are configured on the server',
        researchOnly: true,
        executionEnabled: false,
      };
      state.history.unshift(disabled);
      if (state.history.length > MAX_ALERT_HISTORY) state.history.length = MAX_ALERT_HISTORY;
      writeAlertsState(state);
      return disabled;
    }

    const sendResult = await sendTelegramPayload(researchMessage);
    const record: AlertRecord = {
      id: makeId(),
      dedupeKey,
      type: params.type,
      canonicalAssetId: assetUpper,
      exchange: params.exchange,
      exchangeSymbol: symbolUpper,
      message: researchMessage,
      createdAt: new Date(now).toISOString(),
      lastAttemptAt: new Date().toISOString(),
      cooldownSec,
      deliveryChannel: 'TELEGRAM',
      deliveryStatus: sendResult.ok ? 'DELIVERED' : 'FAILED',
      attempts: 1,
      lastError: sendResult.error,
      researchOnly: true,
      executionEnabled: false,
    };

    state.history.unshift(record);
    if (state.history.length > MAX_ALERT_HISTORY) state.history.length = MAX_ALERT_HISTORY;
    writeAlertsState(state);
    return record;
  });
}

export async function retryAlertDelivery(id: string): Promise<AlertRecord | null> {
  return withFileLock(getAlertsFilePath(), async () => {
    const state = readAlertsState();
    const idx = state.history.findIndex((a) => a.id === id);
    if (idx === -1) return null;

    const target = state.history[idx];
    if (target.deliveryChannel !== 'TELEGRAM') {
      throw new Error('Only Telegram alerts can be retried.');
    }
    if (target.deliveryStatus === 'DELIVERED') {
      return target;
    }

    if (!isTelegramConfigured()) {
      const updated: AlertRecord = {
        ...target,
        deliveryStatus: 'DISABLED_NO_CREDENTIALS',
        lastAttemptAt: new Date().toISOString(),
        lastError: 'Telegram delivery disabled until TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are configured on the server',
      };
      state.history[idx] = updated;
      writeAlertsState(state);
      return updated;
    }

    const sendResult = await sendTelegramPayload(target.message);
    const updated: AlertRecord = {
      ...target,
      attempts: target.attempts + 1,
      lastAttemptAt: new Date().toISOString(),
      deliveryStatus: sendResult.ok ? 'DELIVERED' : 'FAILED',
      lastError: sendResult.error,
    };
    state.history[idx] = updated;
    writeAlertsState(state);
    return updated;
  });
}
