import type {
  DirectionalBias,
  DisplacementEvent,
  FailedBreakoutEvent,
  FairValueGap,
  LiquidityObservation,
  MarketStructureResult,
  OhlcvCandle,
  OrderBlockCandidate,
  PremiumDiscountZone,
  SmcConfig,
  StructureEvent,
  SwingPoint,
} from '../../src/types/market.ts';
import { computeAtrSeries } from './indicators.ts';

export interface StructureAnalysisOptions {
  pivotLookback?: number;
  equalLevelTolerancePct?: number;
  displacementMinBodyAtr?: number;
  displacementMinBodyRatio?: number;
  displacementCloseStrengthMin?: number;
  sweepLookbackBars?: number;
}

export function smcConfigToStructureOptions(smc?: Partial<SmcConfig>): StructureAnalysisOptions {
  return {
    pivotLookback: smc?.pivotLookback ?? 3,
    equalLevelTolerancePct: smc?.equalLevelTolerancePct ?? 0.15,
    displacementMinBodyAtr: smc?.displacementMinBodyAtr ?? 1.0,
    displacementMinBodyRatio: smc?.displacementMinBodyRatio ?? 0.55,
    displacementCloseStrengthMin: 0.65,
    sweepLookbackBars: smc?.sweepLookbackBars ?? 12,
  };
}

function roundPx(v: number): number {
  if (!Number.isFinite(v)) return v;
  const decimals = v >= 1000 ? 2 : v >= 10 ? 4 : v >= 0.1 ? 6 : 8;
  return Number(v.toFixed(decimals));
}

export function analyzeMarketStructure(
  closedCandles: OhlcvCandle[],
  pivotLookbackOrOptions: number | StructureAnalysisOptions = 3
): MarketStructureResult {
  const opts: StructureAnalysisOptions =
    typeof pivotLookbackOrOptions === 'number'
      ? { pivotLookback: pivotLookbackOrOptions }
      : pivotLookbackOrOptions;

  const pivotLookback = opts.pivotLookback ?? 3;
  const equalTolerance = (opts.equalLevelTolerancePct ?? 0.15) / 100;
  const displacementMinBodyAtr = opts.displacementMinBodyAtr ?? 1.0;
  const displacementMinBodyRatio = opts.displacementMinBodyRatio ?? 0.55;
  const displacementCloseStrengthMin = opts.displacementCloseStrengthMin ?? 0.65;

  // Enforce completed candles strictly for all structural events & SMC calculations
  const closed = closedCandles.filter((c) => c.isClosed);
  const swingPoints: SwingPoint[] = [];
  const n = closed.length;

  let lastHighPrice: number | null = null;
  let lastLowPrice: number | null = null;

  for (let i = pivotLookback; i < n - pivotLookback; i += 1) {
    const cur = closed[i];
    let isSwingHigh = true;
    let isSwingLow = true;

    for (let k = 1; k <= pivotLookback; k += 1) {
      if (closed[i - k].high >= cur.high || closed[i + k].high > cur.high) {
        isSwingHigh = false;
      }
      if (closed[i - k].low <= cur.low || closed[i + k].low < cur.low) {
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

  // Track BOS and CHOCH chronologically across closed candles + failed breakouts
  const events: StructureEvent[] = [];
  const failedBreakouts: FailedBreakoutEvent[] = [];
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

    const c = closed[i];
    if (activeSwingHigh && c.close > activeSwingHigh.price) {
      const brokeLevel = activeSwingHigh.price;
      const isChoch = currentTrend === 'BEARISH';
      events.push({
        type: isChoch ? 'CHOCH' : 'BOS',
        direction: 'BULLISH',
        index: i,
        openTime: c.openTime,
        level: brokeLevel,
        breakClose: c.close,
        description: `${isChoch ? 'Change of Character (CHOCH)' : 'Break of Structure (BOS)'} above swing high ${brokeLevel}`,
      });
      // Detect rapid bull-trap failure: next 1..3 closed candles snap back cleanly below broken level
      const lookEnd = Math.min(n - 1, i + 3);
      for (let j = i + 1; j <= lookEnd; j += 1) {
        if (closed[j].close < brokeLevel) {
          failedBreakouts.push({
            direction: 'BULLISH',
            level: brokeLevel,
            candleIndex: j,
            openTime: closed[j].openTime,
            wickExtreme: Math.max(c.high, closed[j].high),
            closePrice: closed[j].close,
            reason: `Closed break above ${roundPx(brokeLevel)} failed back inside range at ${roundPx(closed[j].close)} within ${j - i} bar(s)`,
          });
          break;
        }
      }
      currentTrend = 'BULLISH';
      activeSwingHigh = null;
    } else if (activeSwingLow && c.close < activeSwingLow.price) {
      const brokeLevel = activeSwingLow.price;
      const isChoch = currentTrend === 'BULLISH';
      events.push({
        type: isChoch ? 'CHOCH' : 'BOS',
        direction: 'BEARISH',
        index: i,
        openTime: c.openTime,
        level: brokeLevel,
        breakClose: c.close,
        description: `${isChoch ? 'Change of Character (CHOCH)' : 'Break of Structure (BOS)'} below swing low ${brokeLevel}`,
      });
      // Detect rapid bear-trap failure: next 1..3 closed candles snap back cleanly above broken level
      const lookEnd = Math.min(n - 1, i + 3);
      for (let j = i + 1; j <= lookEnd; j += 1) {
        if (closed[j].close > brokeLevel) {
          failedBreakouts.push({
            direction: 'BEARISH',
            level: brokeLevel,
            candleIndex: j,
            openTime: closed[j].openTime,
            wickExtreme: Math.min(c.low, closed[j].low),
            closePrice: closed[j].close,
            reason: `Closed break below ${roundPx(brokeLevel)} failed back inside range at ${roundPx(closed[j].close)} within ${j - i} bar(s)`,
          });
          break;
        }
      }
      currentTrend = 'BEARISH';
      activeSwingLow = null;
    }
  }

  const highs = swingPoints.filter((s) => s.type === 'HIGH');
  const lows = swingPoints.filter((s) => s.type === 'LOW');
  const recentSwingHigh = highs.length > 0 ? highs[highs.length - 1] : null;
  const recentSwingLow = lows.length > 0 ? lows[lows.length - 1] : null;

  // Liquidity observations: Equal highs/lows, possible sweeps (wick-pierce false breakouts), S/R zones
  const liquidityObservations: LiquidityObservation[] = [];

  const recentHighs = highs.slice(-6);
  for (let i = 1; i < recentHighs.length; i += 1) {
    const a = recentHighs[i - 1];
    const b = recentHighs[i];
    if (a.price > 0 && Math.abs(a.price - b.price) / a.price <= equalTolerance) {
      liquidityObservations.push({
        type: 'EQUAL_HIGHS',
        priceLow: Math.min(a.price, b.price),
        priceHigh: Math.max(a.price, b.price),
        referenceTime: b.openTime,
        description: `Rule-based equal highs cluster near ${b.price} (<= ${opts.equalLevelTolerancePct ?? 0.15}% delta)`,
      });
    }
  }

  const recentLows = lows.slice(-6);
  for (let i = 1; i < recentLows.length; i += 1) {
    const a = recentLows[i - 1];
    const b = recentLows[i];
    if (a.price > 0 && Math.abs(a.price - b.price) / a.price <= equalTolerance) {
      liquidityObservations.push({
        type: 'EQUAL_LOWS',
        priceLow: Math.min(a.price, b.price),
        priceHigh: Math.max(a.price, b.price),
        referenceTime: b.openTime,
        description: `Rule-based equal lows cluster near ${b.price} (<= ${opts.equalLevelTolerancePct ?? 0.15}% delta)`,
      });
    }
  }

  // Possible liquidity sweeps & wick false breakouts in recent closed candles
  const tailStart = Math.max(0, n - Math.min(12, Math.max(8, opts.sweepLookbackBars ?? 8)));
  for (let i = tailStart; i < n; i += 1) {
    const c = closed[i];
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
      failedBreakouts.push({
        direction: 'BULLISH',
        level: priorHigh.price,
        candleIndex: i,
        openTime: c.openTime,
        wickExtreme: c.high,
        closePrice: c.close,
        reason: `Wick false breakout above swing high ${roundPx(priorHigh.price)} closed back below at ${roundPx(c.close)}`,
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
      failedBreakouts.push({
        direction: 'BEARISH',
        level: priorLow.price,
        candleIndex: i,
        openTime: c.openTime,
        wickExtreme: c.low,
        closePrice: c.close,
        reason: `Wick false breakdown below swing low ${roundPx(priorLow.price)} closed back above at ${roundPx(c.close)}`,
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
    const c0 = closed[i - 2];
    const c2 = closed[i];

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
        const bar = closed[j];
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
        const bar = closed[j];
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

  // Displacement detection (reuse computeAtrSeries from indicators.ts — no duplicate ATR calculation)
  const atrSeries = computeAtrSeries(closed, 14);
  const displacementEvents: DisplacementEvent[] = [];
  for (let i = 14; i < n; i += 1) {
    const atr = atrSeries[i];
    if (atr === null || atr <= 0) continue;
    const c = closed[i];
    const range = c.high - c.low;
    const bodySize = Math.abs(c.close - c.open);
    if (range <= 0 || bodySize <= 0) continue;

    const bodyToAtrRatio = bodySize / atr;
    const bodyToRangeRatio = bodySize / range;
    if (bodyToAtrRatio < displacementMinBodyAtr || bodyToRangeRatio < displacementMinBodyRatio) {
      continue;
    }

    const dir: 'BULLISH' | 'BEARISH' = c.close > c.open ? 'BULLISH' : 'BEARISH';
    const closeNearExtremeRatio =
      dir === 'BULLISH' ? (c.close - c.low) / range : (c.high - c.close) / range;
    if (closeNearExtremeRatio < displacementCloseStrengthMin) continue;

    const linkedFvg = fairValueGaps.find(
      (f) => f.direction === dir && f.createdIndex >= i && f.createdIndex <= i + 1
    );

    displacementEvents.push({
      id: `DISP-${dir === 'BULLISH' ? 'BULL' : 'BEAR'}-${i}`,
      direction: dir,
      candleIndex: i,
      openTime: c.openTime,
      open: c.open,
      close: c.close,
      bodySize: roundPx(bodySize),
      atr14: roundPx(atr),
      bodyToAtrRatio: Number(bodyToAtrRatio.toFixed(2)),
      bodyToRangeRatio: Number(bodyToRangeRatio.toFixed(2)),
      closeNearExtremeRatio: Number(closeNearExtremeRatio.toFixed(2)),
      createdFvgId: linkedFvg?.id ?? null,
      description: `${dir} displacement candle (${bodyToAtrRatio.toFixed(2)}x ATR, body ${(bodyToRangeRatio * 100).toFixed(0)}% range${linkedFvg ? `, created ${linkedFvg.id}` : ''})`,
    });
  }

  // Order Block candidates: last opposing closed candle preceding confirmed BOS/CHOCH + causal mitigation tracking
  const orderBlocks: OrderBlockCandidate[] = [];
  for (const ev of events) {
    let obIndex: number | null = null;
    const searchFloor = Math.max(0, ev.index - 6);
    for (let k = ev.index - 1; k >= searchFloor; k -= 1) {
      const bar = closed[k];
      const isOpposing = ev.direction === 'BULLISH' ? bar.close < bar.open : bar.close > bar.open;
      if (isOpposing) {
        obIndex = k;
        break;
      }
    }
    if (obIndex === null) continue;

    const obBar = closed[obIndex];
    const zoneLow = obBar.low;
    const zoneHigh = obBar.high;
    const midpoint = (zoneLow + zoneHigh) / 2;
    const hasDisplacement = displacementEvents.some(
      (d) => d.direction === ev.direction && d.candleIndex > obIndex! && d.candleIndex <= ev.index + 1
    );
    const hasFvgConfluence = fairValueGaps.some(
      (f) => f.direction === ev.direction && f.createdIndex > obIndex! && f.createdIndex <= ev.index + 2
    );

    let status: OrderBlockCandidate['status'] = 'UNMITIGATED';
    let touchedAtIndex: number | null = null;
    let invalidatedAtIndex: number | null = null;

    for (let j = ev.index + 1; j < n; j += 1) {
      const bar = closed[j];
      if (ev.direction === 'BULLISH') {
        if (bar.low <= zoneHigh) {
          if (touchedAtIndex === null) touchedAtIndex = j;
          if (bar.close < zoneLow) {
            status = 'INVALIDATED';
            invalidatedAtIndex = j;
            break;
          } else if (bar.low <= midpoint) {
            status = 'MITIGATED';
          } else if (status === 'UNMITIGATED') {
            status = 'RETESTED';
          }
        }
      } else {
        if (bar.high >= zoneLow) {
          if (touchedAtIndex === null) touchedAtIndex = j;
          if (bar.close > zoneHigh) {
            status = 'INVALIDATED';
            invalidatedAtIndex = j;
            break;
          } else if (bar.high >= midpoint) {
            status = 'MITIGATED';
          } else if (status === 'UNMITIGATED') {
            status = 'RETESTED';
          }
        }
      }
    }

    orderBlocks.push({
      id: `OB-${ev.direction === 'BULLISH' ? 'BULL' : 'BEAR'}-${obIndex}`,
      direction: ev.direction,
      candleIndex: obIndex,
      openTime: obBar.openTime,
      zoneLow: roundPx(zoneLow),
      zoneHigh: roundPx(zoneHigh),
      midpoint: roundPx(midpoint),
      linkedEventType: ev.type,
      linkedEventIndex: ev.index,
      hasDisplacement,
      hasFvgConfluence,
      status,
      touchedAtIndex,
      invalidatedAtIndex,
      description: `${ev.direction} Order Block [${roundPx(zoneLow)}–${roundPx(zoneHigh)}] before ${ev.type}${hasDisplacement ? ' + Displacement' : ''}${hasFvgConfluence ? ' + FVG' : ''} (${status})`,
    });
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

  // Premium & Discount Dealing Range analysis
  let premiumDiscount: PremiumDiscountZone | null = null;
  if (n >= 10) {
    const latestClose = closed[n - 1].close;
    let rangeLow = recentSwingLow?.price ?? Infinity;
    let rangeHigh = recentSwingHigh?.price ?? -Infinity;

    if (!Number.isFinite(rangeLow) || !Number.isFinite(rangeHigh) || rangeHigh <= rangeLow) {
      const lookWindow = closed.slice(-Math.min(30, n));
      rangeLow = Math.min(...lookWindow.map((c) => c.low));
      rangeHigh = Math.max(...lookWindow.map((c) => c.high));
    }

    const span = rangeHigh - rangeLow;
    if (span > 0 && Number.isFinite(span)) {
      const rawPct = ((latestClose - rangeLow) / span) * 100;
      const positionPct = Number(Math.max(0, Math.min(100, rawPct)).toFixed(1));
      const equilibriumPrice = roundPx(rangeLow + span * 0.5);
      const zone: PremiumDiscountZone['zone'] =
        positionPct < 45 ? 'DISCOUNT' : positionPct > 55 ? 'PREMIUM' : 'EQUILIBRIUM';
      const oteLow =
        structureBias === 'BEARISH'
          ? roundPx(rangeLow + span * 0.618)
          : roundPx(rangeLow + span * 0.214);
      const oteHigh =
        structureBias === 'BEARISH'
          ? roundPx(rangeLow + span * 0.786)
          : roundPx(rangeLow + span * 0.382);

      premiumDiscount = {
        dealingRangeLow: roundPx(rangeLow),
        dealingRangeHigh: roundPx(rangeHigh),
        equilibriumPrice,
        currentPrice: roundPx(latestClose),
        positionPct,
        zone,
        oteLow,
        oteHigh,
        alignedForLong: positionPct <= 50,
        alignedForShort: positionPct >= 50,
        description: `Price sits at ${positionPct.toFixed(1)}% (${zone}) within dealing range [${roundPx(rangeLow)}–${roundPx(rangeHigh)}] (EQ=${equilibriumPrice}).`,
      };
    }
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
    displacementEvents: displacementEvents.slice(-10),
    orderBlocks: orderBlocks.slice(-10),
    premiumDiscount,
    failedBreakouts: failedBreakouts.slice(-10),
    note: 'All swing, BOS/CHOCH, displacement, order block, premium/discount, liquidity, and FVG lifecycle labels are deterministic rule-based historical observations on completed candles and do not predict future price movements.',
  };
}
