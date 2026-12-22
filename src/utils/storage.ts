import type {
  PaperTrade,
  ResearchJournalEntry,
  ScannerRunResult,
  UserSettings,
  WatchlistItem,
} from '../types/market.ts';

const KEYS = {
  settings: 'ctaquant_settings_v1',
  watchlist: 'ctaquant_watchlist_v1',
  journal: 'ctaquant_journal_v1',
  paperTrades: 'ctaquant_paper_trades_v1',
  scannerHistory: 'ctaquant_scanner_history_v1',
};

export const DEFAULT_USER_SETTINGS: UserSettings = {
  apiBaseUrl: '/api',
  enabledExchanges: {
    binance: true,
    bybit: true,
    bitget: true,
    okx: true,
  },
  defaultTimeframe: '1h',
  minMarketCapUsd: 1_000_000,
  maxMarketCapUsd: 50_000_000,
  minExchangeListings: 4,
  riskRewardReference: 3,
  testNotionalUsdt: 1000,
  maxSpreadBps: 8,
  maxSlippageBps: 10,
  minVisibleDepthUsdt: 10000,
  maxOrderBookAgeSec: 5,
  maxAdverseFundingBps: 5,
  alertCooldownSec: 300,
  enabledAlertTypes: {
    NEW_RESEARCH_CANDIDATE: true,
    MTF_ALIGNMENT: true,
    LIQUIDITY_FILTER_PASSED: true,
    FUNDING_FILTER_BLOCKED: true,
    INDEPENDENT_VERIFICATION_PASSED: true,
    CANDIDATE_INVALIDATED: true,
    RESEARCH_SETUP_CHANGED: true,
  },
  timezone: 'Asia/Kolkata',
};

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readArray<T>(key: string): T[] {
  const parsed = readJson<unknown>(key, []);
  return Array.isArray(parsed) ? (parsed as T[]) : [];
}

function writeJson<T>(key: string, value: T): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage quota errors gracefully
  }
}

export function loadSettings(): UserSettings {
  const raw = readJson<unknown>(KEYS.settings, {});
  const saved = isPlainObject(raw) ? (raw as Partial<UserSettings>) : {};
  const savedExchanges = isPlainObject(saved.enabledExchanges) ? saved.enabledExchanges : {};
  const savedAlerts = isPlainObject(saved.enabledAlertTypes) ? saved.enabledAlertTypes : {};
  return {
    ...DEFAULT_USER_SETTINGS,
    ...saved,
    enabledExchanges: {
      ...DEFAULT_USER_SETTINGS.enabledExchanges,
      ...savedExchanges,
    },
    enabledAlertTypes: {
      ...DEFAULT_USER_SETTINGS.enabledAlertTypes,
      ...savedAlerts,
    },
  };
}

export function saveSettings(settings: UserSettings): void {
  writeJson(KEYS.settings, settings);
}

export function loadWatchlist(): WatchlistItem[] {
  return readArray<WatchlistItem>(KEYS.watchlist);
}

export function saveWatchlist(items: WatchlistItem[]): void {
  writeJson(KEYS.watchlist, items);
}

export function loadJournal(): ResearchJournalEntry[] {
  return readArray<ResearchJournalEntry>(KEYS.journal);
}

export function saveJournal(entries: ResearchJournalEntry[]): void {
  writeJson(KEYS.journal, entries);
}

export function loadPaperTrades(): PaperTrade[] {
  return readArray<PaperTrade>(KEYS.paperTrades);
}

export function savePaperTrades(trades: PaperTrade[]): void {
  writeJson(KEYS.paperTrades, trades);
}

export function loadScannerHistory(): ScannerRunResult[] {
  return readArray<ScannerRunResult>(KEYS.scannerHistory);
}

export function saveScannerHistory(history: ScannerRunResult[]): void {
  writeJson(KEYS.scannerHistory, history.slice(0, 15));
}
