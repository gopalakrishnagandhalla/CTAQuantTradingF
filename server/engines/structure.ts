import type {
  DirectionalBias,
  FairValueGap,
  LiquidityObservation,
  MarketStructureResult,
  OhlcvCandle,
  StructureEvent,
  SwingPoint,
} from '../../src/types/market.ts';

export function analyzeMarketStructure(closedCandles: OhlcvCandle[], pivotLookback = 3): MarketStructureResult {
  const swingPoints: SwingPoint[] = [];
  const n = closedCandles.length;

  let lastHighPrice: number | null = null;
  let lastLowPrice: number | null = null;

  for (let i = pivotLookback; i < n - pivotLookback; i += 1) {
    const cur = closedCandles[i];
    let isSwingHigh = true;
    let isSwingLow = true;

    for (let k = 1; k <= pivotLookback; k += 1) {
      if (closedCandles[i - k].high >= cur.high || closedCandles[i + k].high > cur.high) {
        isSwingHigh = false;
      }
      if (closedCandles[i - k].low <= cur.low || closedCandles[i + k].low < cur.low) {
        isSwingLow = false;
      }
    }

    if (isSwingHigh) {
      const label = lastHighPrice === null ? 'INITIAL' : cur.high > lastHighPrice ? 'HH' : 'LH';
      lastHighPrice = cur.high;
      swingPoints.push({
        index: i,
        openTime: cur.openTime,
        price: cur.high,
        type: 'HIGH',
        label,
      });
    }

    if (isSwingLow) {
      const label = lastLowPrice === null ? 'INITIAL' : cur.low > lastLowPrice ? 'HL' : 'LL';
      lastLowPrice = cur.low;
      swingPoints.push({
        index: i,
        openTime: cur.openTime,
        price: cur.low,
        type: 'LOW',
        label,
      });
    }
  }

  // Track BOS and CHOCH chronologically across closed candles
  const events: StructureEvent[] = [];
  let currentTrend: 'BULLISH' | 'BEARISH' | null = null;
  let activeSwingHigh: SwingPoint | null = null;
  let activeSwingLow: SwingPoint | null = null;
  let swingPtr = 0;

  for (let i = 0; i < n; i += 1) {
    while (swingPtr < swingPoints.length && swingPoints[swingPtr].index + pivotLookback <= i) {
      const sp = swingPoints[swingPtr];
      if (sp.type === 'HIGH') activeSwingHigh = sp;
      if (sp.type === 'LOW') activeSwingLow = sp;
      swingPtr += 1;
    }

    const c = closedCandles[i];
    if (activeSwingHigh && c.close > activeSwingHigh.price) {
      const isChoch = currentTrend === 'BEARISH';
      events.push({
        type: isChoch ? 'CHOCH' : 'BOS',
        direction: 'BULLISH',
        index: i,
        openTime: c.openTime,
        level: activeSwingHigh.price,
        breakClose: c.close,
        description: `${isChoch ? 'Change of Character (CHOCH)' : 'Break of Structure (BOS)'} above swing high ${activeSwingHigh.price}`,
      });
      currentTrend = 'BULLISH';
      activeSwingHigh = null;
    } else if (activeSwingLow && c.close < activeSwingLow.price) {
      const isChoch = currentTrend === 'BULLISH';
      events.push({
        type: isChoch ? 'CHOCH' : 'BOS',
        direction: 'BEARISH',
        index: i,
        openTime: c.openTime,
        level: activeSwingLow.price,
        breakClose: c.close,
        description: `${isChoch ? 'Change of Character (CHOCH)' : 'Break of Structure (BOS)'} below swing low ${activeSwingLow.price}`,
      });
      currentTrend = 'BEARISH';
      activeSwingLow = null;
    }
  }

  const highs = swingPoints.filter((s) => s.type === 'HIGH');
  const lows = swingPoints.filter((s) => s.type === 'LOW');
  const recentSwingHigh = highs.length > 0 ? highs[highs.length - 1] : null;
  const recentSwingLow = lows.length > 0 ? lows[lows.length - 1] : null;

  // Liquidity observations: Equal highs/lows (within 0.15%), possible sweeps, S/R zones
  const liquidityObservations: LiquidityObservation[] = [];
  const equalTolerance = 0.0015;

  const recentHighs = highs.slice(-6);
  for (let i = 1; i < recentHighs.length; i += 1) {
    const a = recentHighs[i - 1];
    const b = recentHighs[i];
    if (Math.abs(a.price - b.price) / a.price <= equalTolerance) {
      liquidityObservations.push({
        type: 'EQUAL_HIGHS',
        priceLow: Math.min(a.price, b.price),
        priceHigh: Math.max(a.price, b.price),
        referenceTime: b.openTime,
        description: `Rule-based equal highs cluster near ${b.price} (<= 0.15% delta)`,
      });
    }
  }

  const recentLows = lows.slice(-6);
  for (let i = 1; i < recentLows.length; i += 1) {
    const a = recentLows[i - 1];
    const b = recentLows[i];
    if (Math.abs(a.price - b.price) / a.price <= equalTolerance) {
      liquidityObservations.push({
        type: 'EQUAL_LOWS',
        priceLow: Math.min(a.price, b.price),
        priceHigh: Math.max(a.price, b.price),
        referenceTime: b.openTime,
        description: `Rule-based equal lows cluster near ${b.price} (<= 0.15% delta)`,
      });
    }
  }

  // Possible liquidity sweeps in last 8 closed candles (compared strictly against prior confirmed swing pivots)
  const tailStart = Math.max(0, n - 8);
  for (let i = tailStart; i < n; i += 1) {
    const c = closedCandles[i];
    const priorHigh = highs.filter((h) => h.index + pivotLookback <= i).at(-1) ?? null;
    const priorLow = lows.filter((l) => l.index + pivotLookback <= i).at(-1) ?? null;

    if (priorHigh && c.high > priorHigh.price && c.close < priorHigh.price) {
      liquidityObservations.push({
        type: 'POSSIBLE_SWEEP_HIGH',
        priceLow: priorHigh.price,
        priceHigh: c.high,
        referenceTime: c.openTime,
        description: `Wick exceeded prior swing high (${priorHigh.price}) and closed back below`,
      });
    }
    if (priorLow && c.low < priorLow.price && c.close > priorLow.price) {
      liquidityObservations.push({
        type: 'POSSIBLE_SWEEP_LOW',
        priceLow: c.low,
        priceHigh: priorLow.price,
        referenceTime: c.openTime,
        description: `Wick pierced prior swing low (${priorLow.price}) and closed back above`,
      });
    }
  }

  if (recentSwingHigh) {
    liquidityObservations.push({
      type: 'RESISTANCE_ZONE',
      priceLow: recentSwingHigh.price * 0.9985,
      priceHigh: recentSwingHigh.price * 1.0015,
      referenceTime: recentSwingHigh.openTime,
      description: `Recent swing high resistance zone around ${recentSwingHigh.price}`,
    });
  }
  if (recentSwingLow) {
    liquidityObservations.push({
      type: 'SUPPORT_ZONE',
      priceLow: recentSwingLow.price * 0.9985,
      priceHigh: recentSwingLow.price * 1.0015,
      referenceTime: recentSwingLow.openTime,
      description: `Recent swing low support zone around ${recentSwingLow.price}`,
    });
  }

  // Fair Value Gaps (3-candle deterministic imbalance with full causal lifecycle)
  const fairValueGaps: FairValueGap[] = [];
  for (let i = 2; i < n; i += 1) {
    const c0 = closedCandles[i - 2];
    const c2 = closedCandles[i];

    // Bullish FVG: candle[i-2].high < candle[i].low -> gap zone is [c0.high, c2.low]
    if (c0.high < c2.low) {
      const gapLow = c0.high;
      const gapHigh = c2.low;
      const gapSize = gapHigh - gapLow;
      let maxFillPct = 0;
      let mitigatedAtIndex: number | null = null;
      let invalidatedAtIndex: number | null = null;
      let status: FairValueGap['status'] = 'UNMITIGATED';

      for (let j = i + 1; j < n; j += 1) {
        const bar = closedCandles[j];
        if (bar.low < gapHigh) {
          if (mitigatedAtIndex === null) mitigatedAtIndex = j;
          const penetration = Math.min(gapSize, Math.max(0, gapHigh - bar.low));
          const pct = gapSize > 0 ? Math.min(100, (penetration / gapSize) * 100) : 100;
          if (pct > maxFillPct) maxFillPct = pct;

          if (bar.close < gapLow) {
            status = 'INVALIDATED';
            invalidatedAtIndex = j;
            maxFillPct = 100;
            break;
          } else if (bar.low <= gapLow) {
            status = 'MITIGATED';
            maxFillPct = 100;
          } else if (status === 'UNMITIGATED') {
            status = 'PARTIALLY_FILLED';
          }
        }
      }

      fairValueGaps.push({
        id: `FVG-BULL-${i}`,
        direction: 'BULLISH',
        createdIndex: i,
        openTime: c2.openTime,
        low: gapLow,
        high: gapHigh,
        mitigated: status === 'MITIGATED' || status === 'INVALIDATED',
        mitigatedAtIndex,
        invalidatedAtIndex,
        fillPct: Number(maxFillPct.toFixed(1)),
        status,
      });
    }

    // Bearish FVG: candle[i-2].low > candle[i].high -> gap zone is [c2.high, c0.low]
    if (c0.low > c2.high) {
      const gapLow = c2.high;
      const gapHigh = c0.low;
      const gapSize = gapHigh - gapLow;
      let maxFillPct = 0;
      let mitigatedAtIndex: number | null = null;
      let invalidatedAtIndex: number | null = null;
      let status: FairValueGap['status'] = 'UNMITIGATED';

      for (let j = i + 1; j < n; j += 1) {
        const bar = closedCandles[j];
        if (bar.high > gapLow) {
          if (mitigatedAtIndex === null) mitigatedAtIndex = j;
          const penetration = Math.min(gapSize, Math.max(0, bar.high - gapLow));
          const pct = gapSize > 0 ? Math.min(100, (penetration / gapSize) * 100) : 100;
          if (pct > maxFillPct) maxFillPct = pct;

          if (bar.close > gapHigh) {
            status = 'INVALIDATED';
            invalidatedAtIndex = j;
            maxFillPct = 100;
            break;
          } else if (bar.high >= gapHigh) {
            status = 'MITIGATED';
            maxFillPct = 100;
          } else if (status === 'UNMITIGATED') {
            status = 'PARTIALLY_FILLED';
          }
        }
      }

      fairValueGaps.push({
        id: `FVG-BEAR-${i}`,
        direction: 'BEARISH',
        createdIndex: i,
        openTime: c2.openTime,
        low: gapLow,
        high: gapHigh,
        mitigated: status === 'MITIGATED' || status === 'INVALIDATED',
        mitigatedAtIndex,
        invalidatedAtIndex,
        fillPct: Number(maxFillPct.toFixed(1)),
        status,
      });
    }
  }

  // Determine deterministic structure bias from recent HH/HL vs LH/LL and latest event
  let structureBias: DirectionalBias = 'NEUTRAL';
  const latestEvent = events.length > 0 ? events[events.length - 1] : null;
  if (recentSwingHigh && recentSwingLow) {
    if (recentSwingHigh.label === 'HH' && recentSwingLow.label === 'HL') {
      structureBias = 'BULLISH';
    } else if (recentSwingHigh.label === 'LH' && recentSwingLow.label === 'LL') {
      structureBias = 'BEARISH';
    } else if (latestEvent) {
      structureBias = latestEvent.direction;
    }
  } else if (latestEvent) {
    structureBias = latestEvent.direction;
  }

  const recentFvgs = fairValueGaps.slice(-15);

  return {
    swingPoints: swingPoints.slice(-30),
    recentSwingHigh,
    recentSwingLow,
    structureBias,
    events: events.slice(-12),
    latestEvent,
    liquidityObservations: liquidityObservations.slice(-12),
    fairValueGaps: recentFvgs,
    unmitigatedFvgCount: recentFvgs.filter((f) => f.status === 'UNMITIGATED' || f.status === 'PARTIALLY_FILLED').length,
    note: 'All swing, BOS/CHOCH, liquidity, and FVG lifecycle labels are deterministic rule-based historical observations and do not predict future price movements.',
  };
}
