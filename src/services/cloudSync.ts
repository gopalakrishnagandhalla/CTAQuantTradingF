import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  limit,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  type Unsubscribe,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../lib/firebase.ts';
import type {
  ExchangeId,
  PaperTrade,
  PrimaryTimeframe,
  PublishedResearchSignal,
  ResearchJournalEntry,
  SignalNotificationRecord,
  StoredAutoSignalConfig,
  UserSettings,
  WatchlistItem,
} from '../types/market.ts';

function sanitizeDocId(raw: string, fallbackPrefix: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
  return cleaned.length > 0 ? cleaned : `${fallbackPrefix}-${Date.now().toString(36)}`;
}

/**
 * Recursively strips `undefined` and non-finite numbers so Firestore writes never fail or inject bad values.
 */
function sanitizeFirestoreValue<T>(value: T): T {
  if (value === undefined) return null as unknown as T;
  if (typeof value === 'number') {
    return (Number.isFinite(value) ? value : null) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeFirestoreValue(item)) as unknown as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) {
        out[k] = sanitizeFirestoreValue(v);
      }
    }
    return out as T;
  }
  return value;
}

/* ============================================================
 * WORKSPACE SETTINGS SYNC (/users/{uid}/workspace/settings)
 * ============================================================ */

export async function saveCloudSettings(uid: string, settings: UserSettings): Promise<void> {
  const path = `users/${uid}/workspace/settings`;
  const ref = doc(db, 'users', uid, 'workspace', 'settings');
  const payload = {
    ownerId: uid,
    defaultTimeframe: settings.defaultTimeframe,
    minMarketCapUsd: Math.max(0, Number(settings.minMarketCapUsd) || 0),
    maxMarketCapUsd: Math.max(
      Math.max(0, Number(settings.minMarketCapUsd) || 0),
      Number(settings.maxMarketCapUsd) || 50_000_000
    ),
    minExchangeListings: Math.min(4, Math.max(1, Math.round(Number(settings.minExchangeListings) || 4))),
    riskRewardReference: Math.min(5, Math.max(1, Number(settings.riskRewardReference) || 3)),
    testNotionalUsdt: Math.min(10_000_000, Math.max(1, Number(settings.testNotionalUsdt) || 1000)),
    maxSpreadBps: Math.max(0, Number(settings.maxSpreadBps) || 8),
    maxSlippageBps: Math.max(0, Number(settings.maxSlippageBps) || 10),
    minVisibleDepthUsdt: Math.max(0, Number(settings.minVisibleDepthUsdt) || 10000),
    maxOrderBookAgeSec: Math.max(1, Number(settings.maxOrderBookAgeSec) || 5),
    maxAdverseFundingBps: Math.max(0, Number(settings.maxAdverseFundingBps) || 5),
    alertCooldownSec: Math.min(86400, Math.max(10, Math.round(Number(settings.alertCooldownSec) || 300))),
    timezone: (settings.timezone || 'UTC').slice(0, 64),
    enabledExchanges: sanitizeFirestoreValue(settings.enabledExchanges),
    enabledAlertTypes: sanitizeFirestoreValue(settings.enabledAlertTypes),
    updatedAt: serverTimestamp(),
  };

  try {
    const existing = await getDoc(ref);
    if (!existing.exists()) {
      await setDoc(ref, { ...payload, createdAt: serverTimestamp() });
    } else {
      const { ownerId: _o, ...updateFields } = payload;
      await updateDoc(ref, updateFields);
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export function subscribeCloudSettings(
  uid: string,
  baseSettings: UserSettings,
  onSettings: (settings: UserSettings) => void
): Unsubscribe {
  const path = `users/${uid}/workspace/settings`;
  const ref = doc(db, 'users', uid, 'workspace', 'settings');
  return onSnapshot(
    ref,
    (snap) => {
      if (!snap.exists()) return;
      const d = snap.data() as Record<string, unknown>;
      onSettings({
        ...baseSettings,
        defaultTimeframe: (d.defaultTimeframe as PrimaryTimeframe) ?? baseSettings.defaultTimeframe,
        minMarketCapUsd:
          typeof d.minMarketCapUsd === 'number' ? d.minMarketCapUsd : baseSettings.minMarketCapUsd,
        maxMarketCapUsd:
          typeof d.maxMarketCapUsd === 'number' ? d.maxMarketCapUsd : baseSettings.maxMarketCapUsd,
        minExchangeListings:
          typeof d.minExchangeListings === 'number'
            ? d.minExchangeListings
            : baseSettings.minExchangeListings,
        riskRewardReference:
          typeof d.riskRewardReference === 'number'
            ? d.riskRewardReference
            : baseSettings.riskRewardReference,
        testNotionalUsdt:
          typeof d.testNotionalUsdt === 'number'
            ? d.testNotionalUsdt
            : baseSettings.testNotionalUsdt,
        maxSpreadBps: typeof d.maxSpreadBps === 'number' ? d.maxSpreadBps : baseSettings.maxSpreadBps,
        maxSlippageBps:
          typeof d.maxSlippageBps === 'number' ? d.maxSlippageBps : baseSettings.maxSlippageBps,
        minVisibleDepthUsdt:
          typeof d.minVisibleDepthUsdt === 'number'
            ? d.minVisibleDepthUsdt
            : baseSettings.minVisibleDepthUsdt,
        maxOrderBookAgeSec:
          typeof d.maxOrderBookAgeSec === 'number'
            ? d.maxOrderBookAgeSec
            : baseSettings.maxOrderBookAgeSec,
        maxAdverseFundingBps:
          typeof d.maxAdverseFundingBps === 'number'
            ? d.maxAdverseFundingBps
            : baseSettings.maxAdverseFundingBps,
        alertCooldownSec:
          typeof d.alertCooldownSec === 'number' ? d.alertCooldownSec : baseSettings.alertCooldownSec,
        timezone: typeof d.timezone === 'string' ? d.timezone : baseSettings.timezone,
        enabledExchanges:
          (d.enabledExchanges as UserSettings['enabledExchanges']) ?? baseSettings.enabledExchanges,
        enabledAlertTypes:
          (d.enabledAlertTypes as UserSettings['enabledAlertTypes']) ?? baseSettings.enabledAlertTypes,
      });
    },
    (error) => {
      handleFirestoreError(error, OperationType.GET, path);
    }
  );
}

/* ============================================================
 * WATCHLIST SYNC (/users/{uid}/watchlist/{itemId})
 * ============================================================ */

export async function saveCloudWatchlistItem(uid: string, item: WatchlistItem): Promise<void> {
  const itemId = sanitizeDocId(item.id, 'WL');
  const path = `users/${uid}/watchlist/${itemId}`;
  const ref = doc(db, 'users', uid, 'watchlist', itemId);
  const payload = {
    ownerId: uid,
    id: itemId,
    canonicalAssetId: (item.canonicalAssetId || 'BTC').toUpperCase().slice(0, 24),
    exchange: item.exchange,
    exchangeSymbol: (item.exchangeSymbol || 'BTCUSDT').toUpperCase().slice(0, 40),
    timeframe: item.timeframe,
    favourite: Boolean(item.favourite),
    addedAt: (item.addedAt || new Date().toISOString()).slice(0, 40),
    updatedAt: serverTimestamp(),
  };

  try {
    const existing = await getDoc(ref);
    if (!existing.exists()) {
      await setDoc(ref, { ...payload, createdAt: serverTimestamp() });
    } else {
      await updateDoc(ref, {
        exchange: payload.exchange,
        exchangeSymbol: payload.exchangeSymbol,
        timeframe: payload.timeframe,
        favourite: payload.favourite,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function deleteCloudWatchlistItem(uid: string, itemId: string): Promise<void> {
  const safeId = sanitizeDocId(itemId, 'WL');
  const path = `users/${uid}/watchlist/${safeId}`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'watchlist', safeId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export function subscribeCloudWatchlist(
  uid: string,
  onItems: (items: WatchlistItem[]) => void
): Unsubscribe {
  const path = `users/${uid}/watchlist`;
  const q = query(
    collection(db, 'users', uid, 'watchlist'),
    where('ownerId', '==', uid),
    limit(150)
  );
  return onSnapshot(
    q,
    (snapshot) => {
      const items: WatchlistItem[] = snapshot.docs
        .map((snap) => {
          const d = snap.data() as Record<string, unknown>;
          return {
            id: String(d.id ?? snap.id),
            canonicalAssetId: String(d.canonicalAssetId ?? ''),
            exchange: d.exchange as ExchangeId,
            exchangeSymbol: String(d.exchangeSymbol ?? ''),
            timeframe: d.timeframe as PrimaryTimeframe,
            favourite: Boolean(d.favourite),
            addedAt: String(d.addedAt ?? new Date().toISOString()),
            storageType: 'CLOUD_FIRESTORE',
          } satisfies WatchlistItem;
        })
        .sort((a, b) => Date.parse(b.addedAt) - Date.parse(a.addedAt));
      onItems(items);
    },
    (error) => {
      handleFirestoreError(error, OperationType.LIST, path);
    }
  );
}

/* ============================================================
 * RESEARCH JOURNAL SYNC (/users/{uid}/journal/{entryId})
 * ============================================================ */

export async function saveCloudJournalEntry(
  uid: string,
  entry: ResearchJournalEntry
): Promise<void> {
  const entryId = sanitizeDocId(entry.id, 'JRN');
  const path = `users/${uid}/journal/${entryId}`;
  const ref = doc(db, 'users', uid, 'journal', entryId);

  const entryData = sanitizeFirestoreValue({
    marketPriceAtAnalysis: entry.marketPriceAtAnalysis,
    entryReference: entry.entryReference,
    stopReference: entry.stopReference,
    targetReference: entry.targetReference,
    riskRewardRatio: entry.riskRewardRatio,
    mtfResult: entry.mtfResult,
    liquidityResult: entry.liquidityResult,
    fundingResult: entry.fundingResult,
    blockingReasons: (entry.blockingReasons ?? []).slice(0, 20),
    reviewedAt: entry.reviewedAt,
  });

  const basePayload = {
    ownerId: uid,
    id: entryId,
    canonicalAssetId: (entry.canonicalAssetId || 'UNKNOWN').slice(0, 32),
    exchange: entry.exchange,
    exchangeSymbol: (entry.exchangeSymbol || 'UNKNOWN').slice(0, 40),
    timeframe: entry.timeframe,
    analysisTimestamp: (entry.analysisTimestamp || new Date().toISOString()).slice(0, 40),
    candidateSide: entry.candidateSide,
    verifierResult: (entry.verifierResult || 'PASS').slice(0, 32),
    verificationId: (entry.verificationId || 'CLOUD').slice(0, 128),
    notes: (entry.notes ?? '').slice(0, 2000),
    reviewStatus: entry.reviewStatus ?? 'UNREVIEWED',
    reviewNotes: (entry.reviewNotes ?? '').slice(0, 2000),
    entryData,
    updatedAt: serverTimestamp(),
  };

  try {
    const existing = await getDoc(ref);
    if (!existing.exists()) {
      await setDoc(ref, { ...basePayload, createdAt: serverTimestamp() });
    } else {
      await updateDoc(ref, {
        notes: basePayload.notes,
        reviewStatus: basePayload.reviewStatus,
        reviewNotes: basePayload.reviewNotes,
        entryData: basePayload.entryData,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export function subscribeCloudJournal(
  uid: string,
  onEntries: (entries: ResearchJournalEntry[]) => void
): Unsubscribe {
  const path = `users/${uid}/journal`;
  const q = query(
    collection(db, 'users', uid, 'journal'),
    where('ownerId', '==', uid),
    limit(200)
  );
  return onSnapshot(
    q,
    (snapshot) => {
      const entries: ResearchJournalEntry[] = snapshot.docs
        .map((snap) => {
          const d = snap.data() as Record<string, unknown>;
          const extra = (d.entryData as Record<string, unknown> | undefined) ?? {};
          return {
            id: String(d.id ?? snap.id),
            canonicalAssetId: String(d.canonicalAssetId ?? ''),
            exchange: d.exchange as ExchangeId,
            exchangeSymbol: String(d.exchangeSymbol ?? ''),
            timeframe: d.timeframe as PrimaryTimeframe,
            analysisTimestamp: String(d.analysisTimestamp ?? new Date().toISOString()),
            marketPriceAtAnalysis:
              typeof extra.marketPriceAtAnalysis === 'number' ? extra.marketPriceAtAnalysis : null,
            candidateSide: (d.candidateSide as 'LONG' | 'SHORT' | 'NONE') ?? 'NONE',
            entryReference: typeof extra.entryReference === 'number' ? extra.entryReference : null,
            stopReference: typeof extra.stopReference === 'number' ? extra.stopReference : null,
            targetReference: typeof extra.targetReference === 'number' ? extra.targetReference : null,
            riskRewardRatio: typeof extra.riskRewardRatio === 'number' ? extra.riskRewardRatio : null,
            mtfResult: String(extra.mtfResult ?? 'N/A'),
            liquidityResult: String(extra.liquidityResult ?? 'N/A'),
            fundingResult: String(extra.fundingResult ?? 'N/A'),
            verifierResult: String(d.verifierResult ?? 'PASS'),
            verificationId: String(d.verificationId ?? ''),
            blockingReasons: Array.isArray(extra.blockingReasons)
              ? (extra.blockingReasons as string[])
              : [],
            notes: String(d.notes ?? ''),
            reviewStatus:
              (d.reviewStatus as ResearchJournalEntry['reviewStatus']) ?? 'UNREVIEWED',
            reviewNotes: String(d.reviewNotes ?? ''),
            reviewedAt: typeof extra.reviewedAt === 'string' ? extra.reviewedAt : null,
            storageType: 'CLOUD_FIRESTORE',
          } satisfies ResearchJournalEntry;
        })
        .sort((a, b) => Date.parse(b.analysisTimestamp) - Date.parse(a.analysisTimestamp));
      onEntries(entries);
    },
    (error) => {
      handleFirestoreError(error, OperationType.LIST, path);
    }
  );
}

/* ============================================================
 * PAPER TRADING LEDGER SYNC (/users/{uid}/paperTrades/{tradeId})
 * ============================================================ */

export async function saveCloudPaperTrade(uid: string, trade: PaperTrade): Promise<void> {
  const tradeId = sanitizeDocId(trade.id, 'PT');
  const path = `users/${uid}/paperTrades/${tradeId}`;
  const ref = doc(db, 'users', uid, 'paperTrades', tradeId);

  const tradeData = sanitizeFirestoreValue({
    strategyTag: trade.strategyTag,
    entryPrice: trade.entryPrice,
    stopLoss: trade.stopLoss,
    targetPrice: trade.targetPrice,
    positionSizeUsdt: trade.positionSizeUsdt,
    baseQuantity: trade.baseQuantity,
    accountCapitalRefUsdt: trade.accountCapitalRefUsdt,
    riskPctUsed: trade.riskPctUsed,
    riskAmountUsdt: trade.riskAmountUsdt,
    riskRewardRatio: trade.riskRewardRatio,
    feeBpsPerSide: trade.feeBpsPerSide,
    slippageBps: trade.slippageBps,
    fundingBpsPer8h: trade.fundingBpsPer8h,
    entryTimestamp: trade.entryTimestamp,
    exitPrice: trade.exitPrice,
    exitTimestamp: trade.exitTimestamp,
    exitReason: trade.exitReason,
    grossPnlUsdt: trade.grossPnlUsdt,
    estimatedFeesUsdt: trade.estimatedFeesUsdt,
    estimatedFundingUsdt: trade.estimatedFundingUsdt,
    estimatedSlippageUsdt: trade.estimatedSlippageUsdt,
    netPnlUsdt: trade.netPnlUsdt,
    realizedRMultiple: trade.realizedRMultiple,
    notes: (trade.notes ?? '').slice(0, 2000),
    reviewStatus: trade.reviewStatus ?? 'UNREVIEWED',
    reviewNotes: (trade.reviewNotes ?? '').slice(0, 2000),
    lessonsLearned: (trade.lessonsLearned ?? '').slice(0, 2000),
    reviewedAt: trade.reviewedAt,
  });

  const payload = {
    ownerId: uid,
    id: tradeId,
    canonicalAssetId: (trade.canonicalAssetId || 'BTC').slice(0, 32),
    exchange: trade.exchange,
    exchangeSymbol: (trade.exchangeSymbol || 'BTCUSDT').slice(0, 40),
    timeframe: trade.timeframe,
    direction: trade.direction,
    outcome: trade.outcome,
    execution_enabled: false as const,
    tradeData,
    updatedAt: serverTimestamp(),
  };

  try {
    const existing = await getDoc(ref);
    if (!existing.exists()) {
      await setDoc(ref, { ...payload, createdAt: serverTimestamp() });
    } else {
      await updateDoc(ref, {
        outcome: payload.outcome,
        tradeData: payload.tradeData,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export function subscribeCloudPaperTrades(
  uid: string,
  onTrades: (trades: PaperTrade[]) => void
): Unsubscribe {
  const path = `users/${uid}/paperTrades`;
  const q = query(
    collection(db, 'users', uid, 'paperTrades'),
    where('ownerId', '==', uid),
    limit(200)
  );
  return onSnapshot(
    q,
    (snapshot) => {
      const trades: PaperTrade[] = snapshot.docs
        .map((snap) => {
          const d = snap.data() as Record<string, unknown>;
          const td = (d.tradeData as Record<string, unknown> | undefined) ?? {};
          return {
            id: String(d.id ?? snap.id),
            canonicalAssetId: String(d.canonicalAssetId ?? ''),
            exchange: d.exchange as ExchangeId,
            exchangeSymbol: String(d.exchangeSymbol ?? ''),
            timeframe: d.timeframe as PrimaryTimeframe,
            strategyTag: String(td.strategyTag ?? 'Cloud-Synced'),
            direction: (d.direction as 'LONG' | 'SHORT') ?? 'LONG',
            entryPrice: Number(td.entryPrice ?? 0),
            stopLoss: Number(td.stopLoss ?? 0),
            targetPrice: Number(td.targetPrice ?? 0),
            positionSizeUsdt: Number(td.positionSizeUsdt ?? 0),
            baseQuantity: Number(td.baseQuantity ?? 0),
            accountCapitalRefUsdt:
              typeof td.accountCapitalRefUsdt === 'number' ? td.accountCapitalRefUsdt : null,
            riskPctUsed: typeof td.riskPctUsed === 'number' ? td.riskPctUsed : null,
            riskAmountUsdt: Number(td.riskAmountUsdt ?? 0),
            riskRewardRatio: Number(td.riskRewardRatio ?? 0),
            feeBpsPerSide: Number(td.feeBpsPerSide ?? 5),
            slippageBps: Number(td.slippageBps ?? 5),
            fundingBpsPer8h: Number(td.fundingBpsPer8h ?? 1),
            entryTimestamp: String(td.entryTimestamp ?? new Date().toISOString()),
            exitPrice: typeof td.exitPrice === 'number' ? td.exitPrice : null,
            exitTimestamp: typeof td.exitTimestamp === 'string' ? td.exitTimestamp : null,
            exitReason: (td.exitReason as PaperTrade['exitReason']) ?? null,
            grossPnlUsdt: typeof td.grossPnlUsdt === 'number' ? td.grossPnlUsdt : null,
            estimatedFeesUsdt: Number(td.estimatedFeesUsdt ?? 0),
            estimatedFundingUsdt: Number(td.estimatedFundingUsdt ?? 0),
            estimatedSlippageUsdt: Number(td.estimatedSlippageUsdt ?? 0),
            netPnlUsdt: typeof td.netPnlUsdt === 'number' ? td.netPnlUsdt : null,
            realizedRMultiple:
              typeof td.realizedRMultiple === 'number' ? td.realizedRMultiple : null,
            outcome: (d.outcome as PaperTrade['outcome']) ?? 'OPEN',
            notes: String(td.notes ?? ''),
            reviewStatus: (td.reviewStatus as PaperTrade['reviewStatus']) ?? 'UNREVIEWED',
            reviewNotes: String(td.reviewNotes ?? ''),
            lessonsLearned: String(td.lessonsLearned ?? ''),
            reviewedAt: typeof td.reviewedAt === 'string' ? td.reviewedAt : null,
            storageType: 'CLOUD_FIRESTORE',
            execution_enabled: false,
          } satisfies PaperTrade;
        })
        .sort((a, b) => Date.parse(b.entryTimestamp) - Date.parse(a.entryTimestamp));
      onTrades(trades);
    },
    (error) => {
      handleFirestoreError(error, OperationType.LIST, path);
    }
  );
}

/* ============================================================
 * AUTOMATED SIGNALS & SCORECARD SYNC (/users/{uid}/signals/{signalId})
 * ============================================================ */

export async function saveCloudPublishedSignal(
  uid: string,
  signal: PublishedResearchSignal
): Promise<void> {
  const signalId = sanitizeDocId(signal.signalId, 'SIG');
  const path = `users/${uid}/signals/${signalId}`;
  const ref = doc(db, 'users', uid, 'signals', signalId);

  const signalData = sanitizeFirestoreValue({
    ...signal,
    signal_approved: false,
    execution_enabled: false,
  });

  const payload = {
    ownerId: uid,
    signalId,
    canonicalAssetId: (signal.canonicalAssetId || 'ASSET').slice(0, 24),
    preferredExchange: signal.preferredExchange,
    timeframe: signal.timeframe,
    direction: signal.direction,
    state: signal.state.slice(0, 32),
    publishedAt: (signal.publishedAt || new Date().toISOString()).slice(0, 40),
    signal_approved: false as const,
    execution_enabled: false as const,
    signalData,
    updatedAt: serverTimestamp(),
  };

  try {
    const existing = await getDoc(ref);
    if (!existing.exists()) {
      await setDoc(ref, { ...payload, createdAt: serverTimestamp() });
    } else {
      await updateDoc(ref, {
        state: payload.state,
        signalData: payload.signalData,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export function subscribeCloudPublishedSignals(
  uid: string,
  onSignals: (signals: PublishedResearchSignal[]) => void
): Unsubscribe {
  const path = `users/${uid}/signals`;
  const q = query(
    collection(db, 'users', uid, 'signals'),
    where('ownerId', '==', uid),
    limit(250)
  );
  return onSnapshot(
    q,
    (snapshot) => {
      const list: PublishedResearchSignal[] = [];
      for (const snap of snapshot.docs) {
        const d = snap.data() as Record<string, unknown>;
        const raw = d.signalData as PublishedResearchSignal | undefined;
        if (raw && typeof raw.signalId === 'string') {
          list.push({
            ...raw,
            signal_approved: false,
            execution_enabled: false,
          });
        }
      }
      list.sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt));
      onSignals(list);
    },
    (error) => {
      handleFirestoreError(error, OperationType.LIST, path);
    }
  );
}

/* ============================================================
 * TELEGRAM NOTIFICATION LOG SYNC (/users/{uid}/signalNotifications/{id})
 * ============================================================ */

export async function saveCloudSignalNotification(
  uid: string,
  notif: SignalNotificationRecord
): Promise<void> {
  const notificationId = sanitizeDocId(notif.notificationId, 'NTF');
  const path = `users/${uid}/signalNotifications/${notificationId}`;
  const ref = doc(db, 'users', uid, 'signalNotifications', notificationId);

  const notificationData = sanitizeFirestoreValue({
    ...notif,
    researchOnly: true,
    signal_approved: false,
    execution_enabled: false,
  });

  const payload = {
    ownerId: uid,
    notificationId,
    eventType: notif.eventType.slice(0, 40),
    signalId: (notif.signalId ?? '').slice(0, 128),
    deliveryChannel: notif.deliveryChannel,
    deliveryStatus: notif.deliveryStatus.slice(0, 40),
    isTest: Boolean(notif.isTest),
    signal_approved: false as const,
    execution_enabled: false as const,
    notificationData,
    updatedAt: serverTimestamp(),
  };

  try {
    const existing = await getDoc(ref);
    if (!existing.exists()) {
      await setDoc(ref, { ...payload, createdAt: serverTimestamp() });
    } else {
      await updateDoc(ref, {
        deliveryStatus: payload.deliveryStatus,
        notificationData: payload.notificationData,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export function subscribeCloudSignalNotifications(
  uid: string,
  onNotifications: (notifications: SignalNotificationRecord[]) => void
): Unsubscribe {
  const path = `users/${uid}/signalNotifications`;
  const q = query(
    collection(db, 'users', uid, 'signalNotifications'),
    where('ownerId', '==', uid),
    limit(200)
  );
  return onSnapshot(
    q,
    (snapshot) => {
      const list: SignalNotificationRecord[] = [];
      for (const snap of snapshot.docs) {
        const d = snap.data() as Record<string, unknown>;
        const raw = d.notificationData as SignalNotificationRecord | undefined;
        if (raw && typeof raw.notificationId === 'string') {
          list.push({
            ...raw,
            researchOnly: true,
            signal_approved: false,
            execution_enabled: false,
          });
        }
      }
      list.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
      onNotifications(list);
    },
    (error) => {
      handleFirestoreError(error, OperationType.LIST, path);
    }
  );
}

/* ============================================================
 * AUTOMATED SIGNAL CONFIG BACKUP (/users/{uid}/workspace/autoSignalConfig)
 * ============================================================ */

export async function saveCloudAutoSignalConfig(
  uid: string,
  stored: StoredAutoSignalConfig
): Promise<void> {
  const path = `users/${uid}/workspace/autoSignalConfig`;
  const ref = doc(db, 'users', uid, 'workspace', 'autoSignalConfig');
  const payload = {
    ownerId: uid,
    configVersion: Math.max(1, Number(stored.configVersion) || 1),
    configHash: (stored.configHash || 'v1').slice(0, 64),
    config: sanitizeFirestoreValue(stored.config),
    updatedAt: serverTimestamp(),
  };

  try {
    const existing = await getDoc(ref);
    if (!existing.exists()) {
      await setDoc(ref, { ...payload, createdAt: serverTimestamp() });
    } else {
      await updateDoc(ref, {
        configVersion: payload.configVersion,
        configHash: payload.configHash,
        config: payload.config,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function loadCloudAutoSignalConfig(
  uid: string
): Promise<StoredAutoSignalConfig | null> {
  const path = `users/${uid}/workspace/autoSignalConfig`;
  const ref = doc(db, 'users', uid, 'workspace', 'autoSignalConfig');
  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) return null;
    const d = snap.data() as Record<string, unknown>;
    if (!d.config || typeof d.config !== 'object') return null;
    return {
      config: d.config as StoredAutoSignalConfig['config'],
      configVersion: typeof d.configVersion === 'number' ? d.configVersion : 1,
      configHash: typeof d.configHash === 'string' ? d.configHash : 'cloud',
      updatedAt: new Date().toISOString(),
      storageType: 'SERVER_PERSISTENT',
      executionEnabled: false,
      signalApprovedDefault: false,
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}
