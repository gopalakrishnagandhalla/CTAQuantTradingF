import type { CrowdFadeAlert, CrowdFadeAssetState, CrowdFadeReport, CrowdFadeTrade } from '../../src/types/crowdFade.ts';
import { isTelegramConfigured } from '../engines/alerts.ts';
import {
  advanceCrowdFadeTrade,
  applyFunding,
  canOpenForAsset,
  CROWD_FADE_RULE,
  crowdZScore,
  detectCrowdExtreme,
  HOUR_MS,
  openCrowdFadeTrade,
  stopFraction,
  summarizeCrowdFade,
} from '../engines/crowdFade.ts';
import { deliverTelegramText } from '../engines/signalNotifier.ts';
import {
  fetchFundingRates,
  fetchHourlyLongShortRatio,
  fetchPriceBars,
} from '../providers/binancePositioning.ts';
import { redactSensitiveTokens } from '../providers/http.ts';
import {
  insertCrowdFadeTrade,
  listCrowdFadeTrades,
  saveCrowdFadeTrade,
} from '../storage/crowdFadeStore.ts';
import { loadAutoSignalConfig } from '../storage/signalConfigStore.ts';

const MINUTE_MS = 60_000;
const TICK_MS = MINUTE_MS;
/** A signal older than this is skipped, not entered late. */
const MAX_SIGNAL_AGE_MS = 2 * HOUR_MS;
/** Within this window after the hour the new reading is polled every tick, then less often. */
const FAST_POLL_MS = 15 * MINUTE_MS;
const SLOW_POLL_MS = 5 * MINUTE_MS;
const MAX_ALERT_ATTEMPTS = 5;
const OPEN_ALERT_TTL_MS = 30 * MINUTE_MS;
const CLOSE_ALERT_TTL_MS = 24 * HOUR_MS;
const RATIO_PAGE_HOURS = 499;
const MAX_PRICE_PAGES = 16;

const DEFAULT_DEPS = {
  now: () => Date.now(),
  fetchRatio: fetchHourlyLongShortRatio,
  fetchBars: fetchPriceBars,
  fetchFunding: fetchFundingRates,
  telegramEnabled: () => loadAutoSignalConfig().config.notifications.telegramEnabled && isTelegramConfigured(),
  sendTelegram: deliverTelegramText,
};
export type CrowdFadeDeps = typeof DEFAULT_DEPS;

interface AssetMemory {
  ratioByHour: Map<number, number>;
  evaluatedHourMs: number;
  nextPollMs: number;
  error: string | null;
}

function fmt(price: number): string {
  return String(Number(price.toPrecision(6)));
}

function signed(r: number): string {
  return `${r >= 0 ? '+' : ''}${r.toFixed(2)}R`;
}

export function formatOpenAlert(t: CrowdFadeTrade): string {
  const crowd = t.direction === 'SHORT' ? 'long' : 'short';
  return [
    `🧪 <b>PAPER ONLY · Crowd Fade</b>`,
    `<b>${t.direction} ${t.symbol}</b> (Binance)`,
    `Unusually many accounts are ${crowd}: long/short ratio ${t.longShortRatio.toFixed(2)}, z ${t.zScore.toFixed(1)}`,
    '',
    `Entry: ${fmt(t.entryPrice)}`,
    `Stop: ${fmt(t.stopPrice)} (${(t.riskFraction * 100).toFixed(1)}%)`,
    `Target 1:3: ${fmt(t.targetPrice)}`,
    `Closes after 10 days if neither is hit.`,
    '',
    `Unproven live. Do not use real money. No order was placed.`,
  ].join('\n');
}

export function formatCloseAlert(t: CrowdFadeTrade, all: CrowdFadeTrade[]): string {
  const label = { TARGET: '✅ Target hit', STOP: '❌ Stop hit', TIME: '⏱ 10 days over' }[t.exitReason ?? 'TIME'];
  const s = summarizeCrowdFade(all);
  return [
    `🧪 <b>PAPER ONLY · Crowd Fade result</b>`,
    `<b>${t.direction} ${t.symbol}</b> · ${label}`,
    `Entry ${fmt(t.entryPrice)} → exit ${fmt(t.exitPrice ?? t.lastPrice)}`,
    `Result after costs: ${signed(t.netR ?? 0)}`,
    '',
    `So far: ${s.closed} of ${s.reviewAfterTrades} trades · average ${signed(s.averageNetR ?? 0)} · ${(s.winRatePct ?? 0).toFixed(0)}% in profit`,
  ].join('\n');
}

export class CrowdFadeWorker {
  private readonly deps: CrowdFadeDeps;
  private readonly memory = new Map<string, AssetMemory>();
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private lastRunAtMs: number | null = null;

  constructor(deps: Partial<CrowdFadeDeps> = {}) {
    this.deps = { ...DEFAULT_DEPS, ...deps };
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      for (const asset of CROWD_FADE_RULE.assets) {
        const mem = this.assetMemory(asset);
        try {
          // Exits first, so a coin that just closed is judged on its real state.
          await this.settle(asset);
          await this.lookForSignal(asset, mem);
        } catch (err: unknown) {
          mem.error = redactSensitiveTokens(err instanceof Error ? err.message : 'Unexpected failure');
          mem.nextPollMs = this.deps.now() + SLOW_POLL_MS;
        }
      }
      await this.sendPendingAlerts();
      this.lastRunAtMs = this.deps.now();
    } catch (err: unknown) {
      console.warn(`[crowd-fade] ${redactSensitiveTokens(err instanceof Error ? err.message : 'tick failed')}`);
    } finally {
      this.running = false;
    }
  }

  report(): CrowdFadeReport {
    const trades = listCrowdFadeTrades();
    const assets: CrowdFadeAssetState[] = CROWD_FADE_RULE.assets.map((asset) => {
      const mem = this.memory.get(asset);
      const hour = mem && mem.ratioByHour.size > 0 ? Math.max(...mem.ratioByHour.keys()) : null;
      return {
        asset,
        readingHourMs: hour,
        longShortRatio: hour === null ? null : (mem?.ratioByHour.get(hour) ?? null),
        zScore: hour === null || !mem ? null : crowdZScore(mem.ratioByHour, hour),
        hoursOfHistory: mem?.ratioByHour.size ?? 0,
        error: mem?.error ?? null,
      };
    });
    return {
      enabled: this.timer !== null,
      telegramReady: this.deps.telegramEnabled(),
      lastRunAtMs: this.lastRunAtMs,
      assets,
      stats: summarizeCrowdFade(trades),
      trades: trades.reverse(),
      signal_approved: false,
      execution_enabled: false,
    };
  }

  private assetMemory(asset: string): AssetMemory {
    let mem = this.memory.get(asset);
    if (!mem) {
      mem = { ratioByHour: new Map(), evaluatedHourMs: 0, nextPollMs: 0, error: null };
      this.memory.set(asset, mem);
    }
    return mem;
  }

  private async settle(asset: string): Promise<void> {
    for (const stored of listCrowdFadeTrades().filter((t) => t.asset === asset)) {
      let trade = stored;
      if (trade.status === 'OPEN') {
        for (let page = 0; page < MAX_PRICE_PAGES && trade.status === 'OPEN'; page += 1) {
          const now = this.deps.now();
          const minutes = Math.floor((now - trade.checkedUntilMs) / MINUTE_MS);
          if (minutes < 1) break;
          const res = await this.deps.fetchBars(trade.symbol, '1m', trade.checkedUntilMs, Math.min(1000, minutes));
          if (res.error) throw new Error(res.error);
          const before = trade.checkedUntilMs;
          trade = advanceCrowdFadeTrade(trade, res.data.filter((b) => b.openTime + MINUTE_MS <= now));
          if (trade.checkedUntilMs === before) break;
        }
      }
      if (trade.status === 'CLOSED' && trade.fundingR === null && trade.closedAtMs !== null) {
        const res = await this.deps.fetchFunding(trade.symbol, trade.openedAtMs, trade.closedAtMs);
        if (!res.error) trade = applyFunding(trade, res.data);
      }
      if (trade !== stored) await saveCrowdFadeTrade(trade);
    }
  }

  private async lookForSignal(asset: string, mem: AssetMemory): Promise<void> {
    const now = this.deps.now();
    const thisHour = Math.floor(now / HOUR_MS) * HOUR_MS;
    if (mem.evaluatedHourMs >= thisHour || now < mem.nextPollMs) return;

    const symbol = `${asset}USDT`;
    await this.refreshRatios(symbol, mem, now, thisHour);
    const hour = Math.max(0, ...mem.ratioByHour.keys());
    mem.nextPollMs = now - thisHour < FAST_POLL_MS ? 0 : now + SLOW_POLL_MS;
    if (hour <= mem.evaluatedHourMs) return;

    const signal = detectCrowdExtreme(mem.ratioByHour, hour);
    const allowed = (trades: CrowdFadeTrade[]) => canOpenForAsset(trades, asset, hour);
    if (signal && now - hour <= MAX_SIGNAL_AGE_MS && allowed(listCrowdFadeTrades())) {
      const span = CROWD_FADE_RULE.lookbackHours + 2;
      const res = await this.deps.fetchBars(symbol, '1h', thisHour - span * HOUR_MS, 1000);
      if (res.error) throw new Error(res.error);
      const riskFraction = stopFraction(res.data.filter((b) => b.openTime + HOUR_MS <= hour));
      const live = res.data.at(-1);
      if (riskFraction === null || !live || live.openTime < thisHour) {
        throw new Error('Price history is incomplete, signal not opened yet');
      }
      await insertCrowdFadeTrade(
        openCrowdFadeTrade({
          asset,
          symbol,
          direction: signal.direction,
          signalHourMs: hour,
          longShortRatio: mem.ratioByHour.get(hour) ?? 0,
          zScore: signal.zScore,
          entryPrice: live.close,
          riskFraction,
          nowMs: this.deps.now(),
        }),
        allowed
      );
    }
    // Marked done only after everything above succeeded, so a failed fetch is retried.
    mem.evaluatedHourMs = hour;
    mem.error = null;
  }

  private async refreshRatios(symbol: string, mem: AssetMemory, now: number, thisHour: number): Promise<void> {
    // The exchange refuses start times older than 30 days, so stay one hour inside that.
    const oldest = thisHour - (CROWD_FADE_RULE.lookbackHours - 1) * HOUR_MS;
    const newest = Math.max(0, ...mem.ratioByHour.keys());
    let start = Math.max(oldest, newest - 2 * HOUR_MS);
    while (start <= now) {
      const end = Math.min(now, start + RATIO_PAGE_HOURS * HOUR_MS);
      const res = await this.deps.fetchRatio(symbol, start, end);
      if (res.error) throw new Error(res.error);
      for (const p of res.data) {
        if (p.timeMs <= now) mem.ratioByHour.set(Math.floor(p.timeMs / HOUR_MS) * HOUR_MS, p.ratio);
      }
      start = end + 1;
    }
    for (const hour of mem.ratioByHour.keys()) {
      if (hour < thisHour - (CROWD_FADE_RULE.lookbackHours + 2) * HOUR_MS) mem.ratioByHour.delete(hour);
    }
  }

  private async sendPendingAlerts(): Promise<void> {
    for (const trade of listCrowdFadeTrades()) {
      const openAlert = await this.deliver(trade.openAlert, trade.openedAtMs, OPEN_ALERT_TTL_MS, () =>
        formatOpenAlert(trade)
      );
      const closeAlert =
        trade.closeAlert &&
        (await this.deliver(trade.closeAlert, trade.closedAtMs ?? 0, CLOSE_ALERT_TTL_MS, () =>
          formatCloseAlert(trade, listCrowdFadeTrades())
        ));
      if (openAlert !== trade.openAlert || closeAlert !== trade.closeAlert) {
        await saveCrowdFadeTrade({ ...trade, openAlert, closeAlert });
      }
    }
  }

  private async deliver(
    alert: CrowdFadeAlert,
    eventMs: number,
    ttlMs: number,
    text: () => string
  ): Promise<CrowdFadeAlert> {
    if (alert.state !== 'PENDING') return alert;
    if (!this.deps.telegramEnabled()) return { ...alert, state: 'OFF' };
    if (this.deps.now() - eventMs > ttlMs) return { ...alert, state: 'EXPIRED' };
    const res = await this.deps.sendTelegram(text());
    const attempts = alert.attempts + 1;
    if (res.ok) return { state: 'SENT', attempts, error: null };
    return { state: attempts >= MAX_ALERT_ATTEMPTS ? 'FAILED' : 'PENDING', attempts, error: res.error };
  }
}

export const crowdFadeWorker = new CrowdFadeWorker();
