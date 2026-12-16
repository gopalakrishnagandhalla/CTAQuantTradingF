import React from 'react';
import { SUPPORTED_EXCHANGES, type PublishedResearchSignal, type StreamTickerTick } from '../types/market.ts';
import { formatNumber, formatPrice } from '../utils/format.ts';

export function findLiveTickForSignal(
  sig: Pick<PublishedResearchSignal, 'preferredExchange' | 'canonicalAssetId'>,
  liveTicks: Record<string, StreamTickerTick>
): StreamTickerTick | null {
  const preferredKey = `${sig.preferredExchange}:${sig.canonicalAssetId.toUpperCase()}`;
  if (liveTicks[preferredKey]) return liveTicks[preferredKey];
  for (const ex of SUPPORTED_EXCHANGES) {
    const candidate = liveTicks[`${ex}:${sig.canonicalAssetId.toUpperCase()}`];
    if (candidate) return candidate;
  }
  return null;
}

interface LiveSignalProximityBarProps {
  signal: PublishedResearchSignal;
  liveTicks: Record<string, StreamTickerTick>;
  compact?: boolean;
}

export const LiveSignalProximityBar: React.FC<LiveSignalProximityBarProps> = ({
  signal,
  liveTicks,
  compact = false,
}) => {
  const tick = findLiveTickForSignal(signal, liveTicks);
  const entry = signal.entryObservedPrice ?? signal.referenceEntry;
  const sl = signal.stopLossReference;
  const t1 = signal.targets.find((t) => t.level === 'T1') ?? null;
  const t2 = signal.targets.find((t) => t.level === 'T2') ?? null;
  const t3 = signal.targets.find((t) => t.level === 'T3') ?? null;
  const observedSet = new Set(signal.targetsObserved ?? []);
  const nextTarget =
    signal.targets.find((t) => !observedSet.has(t.level)) ??
    t3 ??
    t2 ??
    t1 ??
    null;

  if (!tick) {
    return (
      <div className="text-[11px] font-mono text-slate-500 tabular-nums">
        Awaiting live {signal.preferredExchange.toUpperCase()} tick...
      </div>
    );
  }

  const price = tick.lastPrice;
  const isLong = signal.direction === 'LONG';
  const riskDist = Math.abs(entry - sl);
  const signedMove = isLong ? price - entry : entry - price;
  const liveR = riskDist > 0 ? signedMove / riskDist : null;

  const distToSlPct = isLong
    ? ((price - sl) / price) * 100
    : ((sl - price) / price) * 100;

  const distToNextTargetPct = nextTarget
    ? isLong
      ? ((nextTarget.price - price) / price) * 100
      : ((price - nextTarget.price) / price) * 100
    : null;

  const targetAnchor = t3?.price ?? nextTarget?.price ?? entry;
  // Map SL -> 0%, targetAnchor -> 100% along directional axis
  const totalSpan = Math.abs(targetAnchor - sl);
  const rawProgress =
    totalSpan > 0
      ? isLong
        ? ((price - sl) / totalSpan) * 100
        : ((sl - price) / totalSpan) * 100
      : 50;
  const clampedPct = Math.max(0, Math.min(100, rawProgress));
  const entryPct =
    totalSpan > 0
      ? Math.max(4, Math.min(92, (Math.abs(entry - sl) / totalSpan) * 100))
      : 25;

  const targetMarkerPct = (targetPrice: number | undefined) => {
    if (targetPrice === undefined || totalSpan <= 0) return null;
    const raw = isLong
      ? ((targetPrice - sl) / totalSpan) * 100
      : ((sl - targetPrice) / totalSpan) * 100;
    return Math.max(5, Math.min(100, raw));
  };

  const t1Pct = targetMarkerPct(t1?.price);
  const t2Pct = targetMarkerPct(t2?.price);

  const liveRColor =
    liveR === null
      ? 'text-slate-300'
      : liveR >= 0
        ? 'text-emerald-300'
        : 'text-rose-300';

  if (compact) {
    return (
      <div className="space-y-1 min-w-[175px]">
        <div className="flex items-center justify-between gap-2 text-[11px] font-mono tabular-nums">
          <span className="text-slate-100 font-semibold">{formatPrice(price)}</span>
          <span className={liveRColor}>
            {liveR !== null ? `${liveR >= 0 ? '+' : ''}${formatNumber(liveR, 2)}R` : '—'}
          </span>
        </div>
        <div className="relative h-1.5 rounded-full bg-[#111C33] overflow-hidden">
          <div
            className="absolute inset-y-0 left-0 bg-gradient-to-r from-rose-500/70 via-teal-400/80 to-emerald-400 transition-all duration-300"
            style={{ width: `${clampedPct}%` }}
          />
          <div
            className="absolute top-0 bottom-0 w-0.5 bg-slate-300/70"
            style={{ left: `${entryPct}%` }}
            title="Entry Reference"
          />
        </div>
        <div className="flex items-center justify-between gap-2 text-[10px] font-mono tabular-nums text-slate-400">
          <span className={distToSlPct <= 0 ? 'text-rose-300' : 'text-slate-400'}>
            SL {distToSlPct >= 0 ? `-${distToSlPct.toFixed(2)}%` : 'BREACHED'}
          </span>
          {nextTarget && distToNextTargetPct !== null && (
            <span className={distToNextTargetPct <= 0 ? 'text-emerald-300' : 'text-teal-300'}>
              {nextTarget.level} {distToNextTargetPct > 0 ? `+${distToNextTargetPct.toFixed(2)}%` : 'HIT'}
            </span>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="bg-[#080E1A] border border-[#1A2844] rounded p-3.5 space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex items-center gap-2">
          <span className="inline-block w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
          <span className="font-semibold text-slate-100">
            Live Target / Stop-Loss Proximity ({tick.exchange.toUpperCase()} {tick.transport === 'WEBSOCKET' ? 'WS' : 'REST'})
          </span>
        </div>
        <div className="flex items-center gap-3 font-mono tabular-nums text-xs">
          <span className="text-slate-100 font-semibold">Live: {formatPrice(price)}</span>
          <span className={liveRColor}>
            Unrealized {liveR !== null ? `${liveR >= 0 ? '+' : ''}${formatNumber(liveR, 2)}R` : '—'}
          </span>
        </div>
      </div>

      {/* Linear Track from SL -> Entry -> T1 -> T2 -> T3 */}
      <div className="relative pt-4 pb-1">
        <div className="relative h-2.5 rounded-full bg-[#111C33] border border-[#1E2E4A]">
          <div
            className={`absolute inset-y-0 left-0 rounded-full transition-all duration-300 ${
              liveR !== null && liveR >= 0
                ? 'bg-gradient-to-r from-teal-500/70 to-emerald-400/90'
                : 'bg-gradient-to-r from-rose-500/80 to-amber-400/70'
            }`}
            style={{ width: `${clampedPct}%` }}
          />
          <div
            className="absolute -top-1 bottom-[-4px] w-0.5 bg-slate-200/80"
            style={{ left: `${entryPct}%` }}
            title={`Entry ${formatPrice(entry)}`}
          />
          {t1Pct !== null && (
            <div
              className="absolute -top-1 bottom-[-4px] w-0.5 bg-sky-400/80"
              style={{ left: `${t1Pct}%` }}
              title={`T1 ${formatPrice(t1?.price)}`}
            />
          )}
          {t2Pct !== null && (
            <div
              className="absolute -top-1 bottom-[-4px] w-0.5 bg-teal-300/80"
              style={{ left: `${t2Pct}%` }}
              title={`T2 ${formatPrice(t2?.price)}`}
            />
          )}
          <div
            className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-3.5 h-3.5 rounded-full bg-white border-2 border-teal-400 shadow transition-all duration-300"
            style={{ left: `${clampedPct}%` }}
            title={`Live Price ${formatPrice(price)}`}
          />
        </div>
        <div className="flex items-center justify-between text-[10px] font-mono tabular-nums text-slate-400 mt-2">
          <span className="text-rose-300">
            SL {formatPrice(sl)} ({distToSlPct >= 0 ? `${distToSlPct.toFixed(2)}% away` : 'BREACHED'})
          </span>
          <span className="text-slate-300">Entry {formatPrice(entry)}</span>
          {nextTarget && distToNextTargetPct !== null ? (
            <span className={distToNextTargetPct <= 0 ? 'text-emerald-300 font-semibold' : 'text-teal-300'}>
              Next {nextTarget.level} {formatPrice(nextTarget.price)} (
              {distToNextTargetPct > 0 ? `${distToNextTargetPct.toFixed(2)}% away` : 'LEVEL TOUCHED'})
            </span>
          ) : (
            <span className="text-emerald-300">T3 {t3 ? formatPrice(t3.price) : '—'}</span>
          )}
        </div>
      </div>
    </div>
  );
};
