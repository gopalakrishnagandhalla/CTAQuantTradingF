import { Resvg } from '@resvg/resvg-js';
import type { OhlcvCandle, PublishedResearchSignal } from '../../src/types/market.ts';
import { computeEmaSeries } from './indicators.ts';

export interface SignalChartRenderInput {
  signal: PublishedResearchSignal;
  candles: OhlcvCandle[];
  isTest?: boolean;
}

export interface RenderedSignalChart {
  pngBuffer: Buffer;
  svg: string;
  width: number;
  height: number;
  candleCount: number;
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function formatChartPrice(price: number): string {
  if (!Number.isFinite(price)) return '—';
  const abs = Math.abs(price);
  if (abs >= 10_000) return price.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  if (abs >= 100) return price.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (abs >= 1) return price.toLocaleString('en-US', { minimumFractionDigits: 4, maximumFractionDigits: 4 });
  if (abs >= 0.01) return price.toFixed(5);
  return price.toFixed(6);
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

interface PriceTag {
  id: string;
  price: number;
  rawY: number;
  y: number;
  label: string;
  sublabel: string;
  bg: string;
  border: string;
  text: string;
  priority: number;
}

/**
 * Separates overlapping right-axis price tags cleanly within [minY, maxY] while preserving order.
 */
function resolveTagCollisions(tags: PriceTag[], minY: number, maxY: number, minGap = 24): PriceTag[] {
  const sorted = [...tags].sort((a, b) => a.rawY - b.rawY);
  for (let i = 0; i < sorted.length; i += 1) {
    sorted[i].y = Math.max(minY, Math.min(maxY, sorted[i].rawY));
  }
  // Forward pass
  for (let i = 1; i < sorted.length; i += 1) {
    if (sorted[i].y - sorted[i - 1].y < minGap) {
      sorted[i].y = sorted[i - 1].y + minGap;
    }
  }
  // Backward clamp if pushed past bottom
  if (sorted.length > 0 && sorted[sorted.length - 1].y > maxY) {
    sorted[sorted.length - 1].y = maxY;
    for (let i = sorted.length - 2; i >= 0; i -= 1) {
      if (sorted[i + 1].y - sorted[i].y < minGap) {
        sorted[i].y = Math.max(minY, sorted[i + 1].y - minGap);
      }
    }
  }
  return sorted;
}

/**
 * Builds a high-DPI institutional dark-mode candlestick SVG chart showing:
 * - Closed OHLCV candlesticks + volume histogram
 * - EMA 20 & EMA 50 overlays
 * - Shaded Entry Zone, Stop-Loss Risk Band, and Target 1 / Target 2 / Target 3 Reward Ladder
 * - Right-axis price tags with exact prices, distances, and R-multiples
 * - Research-only header & safety lock footer
 */
export function buildSignalChartSvg(input: SignalChartRenderInput): {
  svg: string;
  width: number;
  height: number;
  candleCount: number;
} {
  const width = 1200;
  const height = 720;
  const { signal, isTest } = input;
  const closed = input.candles.filter((c) => c.isClosed);
  const allCandles = closed.length >= 10 ? closed : input.candles;

  // Compute EMA 20/50 on full available candle history before slicing display window
  const fullCloses = allCandles.map((c) => c.close);
  const fullEma20 = computeEmaSeries(fullCloses, 20);
  const fullEma50 = computeEmaSeries(fullCloses, 50);

  const visibleCount = Math.min(allCandles.length, 68);
  const startIdx = Math.max(0, allCandles.length - visibleCount);
  const candles = allCandles.slice(startIdx);
  const ema20 = fullEma20.slice(startIdx);
  const ema50 = fullEma50.slice(startIdx);

  // Layout geometry
  const padLeft = 24;
  const padTop = 92;
  const plotRight = 978; // leaves 222px for right price axis + target ladder pills
  const plotBottom = 616;
  const volHeight = 68;
  const priceTop = padTop + 12;
  const priceBottom = plotBottom - volHeight - 14;
  const plotWidth = plotRight - padLeft;
  const priceHeight = priceBottom - priceTop;

  const t1 = signal.targets.find((t) => t.level === 'T1') ?? null;
  const t2 = signal.targets.find((t) => t.level === 'T2') ?? null;
  const t3 = signal.targets.find((t) => t.level === 'T3') ?? null;

  // Compute Y scale encompassing both recent candles AND Entry/SL/T1/T2/T3 targets
  const pricePoints: number[] = [
    signal.referenceEntry,
    signal.entryZoneLow,
    signal.entryZoneHigh,
    signal.stopLossReference,
  ];
  if (t1) pricePoints.push(t1.price);
  if (t2) pricePoints.push(t2.price);
  if (t3) pricePoints.push(t3.price);
  for (const c of candles) {
    pricePoints.push(c.high, c.low);
  }
  const finitePrices = pricePoints.filter((p) => Number.isFinite(p) && p > 0);
  const rawMin = finitePrices.length > 0 ? Math.min(...finitePrices) : signal.referenceEntry * 0.95;
  const rawMax = finitePrices.length > 0 ? Math.max(...finitePrices) : signal.referenceEntry * 1.05;
  const span = Math.max(rawMax - rawMin, rawMax * 0.005, 1e-8);
  const minP = rawMin - span * 0.08;
  const maxP = rawMax + span * 0.08;

  const yOf = (price: number): number => {
    const ratio = (price - minP) / (maxP - minP);
    return priceBottom - ratio * priceHeight;
  };

  // X mapping: reserve 16% right-side projection area for clear target ladder visualization
  const candleAreaWidth = plotWidth * 0.84;
  const stepX = candles.length > 1 ? candleAreaWidth / candles.length : candleAreaWidth;
  const xOf = (idx: number): number => padLeft + stepX * (idx + 0.5);
  const bodyW = Math.max(3, Math.min(10, stepX * 0.62));

  // Grid lines (6 horizontal price ticks)
  const gridTicks: string[] = [];
  const tickCount = 6;
  for (let i = 0; i <= tickCount; i += 1) {
    const ratio = i / tickCount;
    const price = minP + (maxP - minP) * ratio;
    const y = yOf(price);
    gridTicks.push(
      `<line x1="${padLeft}" y1="${y.toFixed(1)}" x2="${plotRight}" y2="${y.toFixed(1)}" stroke="#16233E" stroke-width="1" stroke-dasharray="3 4"/>`,
      `<text x="${plotRight + 8}" y="${(y + 4).toFixed(1)}" fill="#526487" font-size="10.5" font-family="JetBrains Mono, DejaVu Sans Mono, monospace">${escapeXml(formatChartPrice(price))}</text>`
    );
  }

  // Vertical time grid lines
  const timeTicks: string[] = [];
  if (candles.length >= 4) {
    const step = Math.max(1, Math.floor(candles.length / 5));
    for (let i = 0; i < candles.length; i += step) {
      const x = xOf(i);
      timeTicks.push(
        `<line x1="${x.toFixed(1)}" y1="${priceTop}" x2="${x.toFixed(1)}" y2="${plotBottom}" stroke="#121D35" stroke-width="1"/>`,
        `<text x="${x.toFixed(1)}" y="${plotBottom + 18}" text-anchor="middle" fill="#64748B" font-size="10.5" font-family="JetBrains Mono, DejaVu Sans Mono, monospace">${escapeXml(formatUtcShort(candles[i].openTime))}</text>`
      );
    }
  }

  // Shaded Risk Zone (Entry -> SL) & Reward Zone (Entry -> T3) starting from last candle to plotRight
  const zoneStartX = candles.length > 0 ? Math.max(padLeft, xOf(Math.max(0, candles.length - 10))) : padLeft;
  const zoneWidth = Math.max(40, plotRight - zoneStartX);

  const yEntryRef = yOf(signal.referenceEntry);
  const yEntryTop = Math.min(yOf(signal.entryZoneHigh), yOf(signal.entryZoneLow));
  const yEntryBot = Math.max(yOf(signal.entryZoneHigh), yOf(signal.entryZoneLow));
  const yStop = yOf(signal.stopLossReference);
  const yT3 = t3 ? yOf(t3.price) : yOf(signal.primaryTargetPrice);

  const riskTop = Math.min(yEntryRef, yStop);
  const riskHeight = Math.max(2, Math.abs(yStop - yEntryRef));
  const rewardTop = Math.min(yEntryRef, yT3);
  const rewardHeight = Math.max(2, Math.abs(yT3 - yEntryRef));

  // Volume bars
  const maxVol = candles.reduce((acc, c) => Math.max(acc, c.volume), 0) || 1;
  const volBars = candles
    .map((c, i) => {
      const x = xOf(i);
      const h = Math.max(1.5, (c.volume / maxVol) * (volHeight - 8));
      const y = plotBottom - h;
      const bull = c.close >= c.open;
      return `<rect x="${(x - bodyW / 2).toFixed(1)}" y="${y.toFixed(1)}" width="${bodyW.toFixed(1)}" height="${h.toFixed(1)}" fill="${bull ? '#10B981' : '#F43F5E'}" fill-opacity="0.28"/>`;
    })
    .join('');

  // Candlesticks
  const candleSvg = candles
    .map((c, i) => {
      const x = xOf(i);
      const bull = c.close >= c.open;
      const color = bull ? '#10B981' : '#F43F5E';
      const yH = yOf(c.high);
      const yL = yOf(c.low);
      const yO = yOf(c.open);
      const yC = yOf(c.close);
      const rectY = Math.min(yO, yC);
      const rectH = Math.max(1.6, Math.abs(yC - yO));
      return (
        `<line x1="${x.toFixed(1)}" y1="${yH.toFixed(1)}" x2="${x.toFixed(1)}" y2="${yL.toFixed(1)}" stroke="${color}" stroke-width="1.4"/>` +
        `<rect x="${(x - bodyW / 2).toFixed(1)}" y="${rectY.toFixed(1)}" width="${bodyW.toFixed(1)}" height="${rectH.toFixed(1)}" fill="${color}" rx="0.8"/>`
      );
    })
    .join('');

  // EMA 20 & EMA 50 paths
  const buildPath = (series: Array<number | null>): string => {
    const pts: string[] = [];
    series.forEach((v, i) => {
      if (v !== null && Number.isFinite(v)) {
        pts.push(`${pts.length === 0 ? 'M' : 'L'}${xOf(i).toFixed(1)},${yOf(v).toFixed(1)}`);
      }
    });
    return pts.join(' ');
  };
  const ema20Path = buildPath(ema20);
  const ema50Path = buildPath(ema50);

  // Horizontal level lines + collision-free right-axis price pills
  const rawTags: PriceTag[] = [
    {
      id: 'SL',
      price: signal.stopLossReference,
      rawY: yStop,
      y: yStop,
      label: `SL ${formatChartPrice(signal.stopLossReference)}`,
      sublabel: `-${signal.stopDistancePct.toFixed(2)}%`,
      bg: '#3B1020',
      border: '#F43F5E',
      text: '#FDA4AF',
      priority: 1,
    },
    {
      id: 'ENTRY',
      price: signal.referenceEntry,
      rawY: yEntryRef,
      y: yEntryRef,
      label: `ENTRY ${formatChartPrice(signal.referenceEntry)}`,
      sublabel: 'ZONE',
      bg: '#0E3138',
      border: '#2DD4BF',
      text: '#99F6E4',
      priority: 1,
    },
  ];

  const targetDefs = [
    { id: 'T1', item: t1, bg: '#0D2E25', border: '#10B981', text: '#6EE7B7' },
    { id: 'T2', item: t2, bg: '#0C352A', border: '#34D399', text: '#A7F3D0' },
    { id: 'T3', item: t3, bg: '#0B3E31', border: '#2DD4BF', text: '#CCFBF1' },
  ];

  for (const td of targetDefs) {
    if (!td.item) continue;
    rawTags.push({
      id: td.id,
      price: td.item.price,
      rawY: yOf(td.item.price),
      y: yOf(td.item.price),
      label: `${td.id} ${formatChartPrice(td.item.price)}`,
      sublabel: `${td.item.rrMultiple.toFixed(1)}R · +${td.item.distancePct.toFixed(1)}%`,
      bg: td.bg,
      border: td.border,
      text: td.text,
      priority: 2,
    });
  }

  const placedTags = resolveTagCollisions(rawTags, priceTop + 12, priceBottom - 12, 26);

  const levelLinesSvg = rawTags
    .map((t) => {
      const dash = t.id === 'ENTRY' ? '6 4' : t.id === 'T3' ? '' : '5 4';
      const strokeW = t.id === 'T3' || t.id === 'SL' || t.id === 'ENTRY' ? '1.8' : '1.4';
      return `<line x1="${padLeft}" y1="${t.rawY.toFixed(1)}" x2="${plotRight}" y2="${t.rawY.toFixed(1)}" stroke="${t.border}" stroke-width="${strokeW}"${dash ? ` stroke-dasharray="${dash}"` : ''} stroke-opacity="0.92"/>`;
    })
    .join('');

  // Left inline subtle label markers inside chart for T1/T2/T3/SL/ENTRY
  const inlineMarkersSvg = placedTags
    .map((t) => {
      const tagX = plotRight + 6;
      const tagW = width - tagX - 14;
      const tagH = 22;
      const rectY = t.y - tagH / 2;
      return (
        `<line x1="${plotRight}" y1="${t.rawY.toFixed(1)}" x2="${tagX}" y2="${t.y.toFixed(1)}" stroke="${t.border}" stroke-width="1" stroke-opacity="0.7"/>` +
        `<rect x="${tagX}" y="${rectY.toFixed(1)}" width="${tagW}" height="${tagH}" rx="4" fill="${t.bg}" stroke="${t.border}" stroke-width="1.2"/>` +
        `<text x="${tagX + 8}" y="${(t.y + 3.8).toFixed(1)}" fill="${t.text}" font-size="11" font-weight="700" font-family="JetBrains Mono, DejaVu Sans Mono, monospace">${escapeXml(t.label)}</text>` +
        `<text x="${tagX + tagW - 7}" y="${(t.y + 3.8).toFixed(1)}" text-anchor="end" fill="#94A3B8" font-size="9.5" font-family="JetBrains Mono, DejaVu Sans Mono, monospace">${escapeXml(t.sublabel)}</text>`
      );
    })
    .join('');

  const isLong = signal.direction === 'LONG';
  const dirColor = isLong ? '#10B981' : '#F43F5E';
  const dirBg = isLong ? '#0B3529' : '#3E1122';
  const headerBadge = isTest ? 'RESEARCH TEST CHART' : 'AUTOMATED RESEARCH SIGNAL';

  const spreadTxt = signal.spreadBps !== null ? `${signal.spreadBps.toFixed(2)}bps` : 'n/a';
  const slipTxt = signal.estimatedSlippageBps !== null ? `${signal.estimatedSlippageBps.toFixed(2)}bps` : 'n/a';
  const fundTxt = signal.adverseFundingCostBps !== null ? `${signal.adverseFundingCostBps.toFixed(2)}bps` : 'n/a';

  const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <defs>
    <linearGradient id="bgGrad" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#080F1F"/>
      <stop offset="100%" stop-color="#060B16"/>
    </linearGradient>
  </defs>

  <!-- Canvas -->
  <rect width="${width}" height="${height}" fill="url(#bgGrad)"/>

  <!-- Top Header Strip -->
  <rect x="0" y="0" width="${width}" height="78" fill="#0C1528"/>
  <line x1="0" y1="78" x2="${width}" y2="78" stroke="#1C2C4D" stroke-width="1.2"/>

  <!-- Brand & Direction -->
  <text x="24" y="30" fill="#2DD4BF" font-size="12" font-weight="700" letter-spacing="1.2" font-family="DejaVu Sans, sans-serif">CTAQUANTTRADING · ${escapeXml(headerBadge)}</text>
  <text x="24" y="61" fill="#F1F5F9" font-size="25" font-weight="700" font-family="DejaVu Sans, sans-serif">${escapeXml(signal.canonicalAssetId)}/USDT</text>

  <!-- Direction Pill -->
  <rect x="206" y="39" width="88" height="26" rx="4" fill="${dirBg}" stroke="${dirColor}" stroke-width="1.3"/>
  <text x="250" y="56.5" text-anchor="middle" fill="${dirColor}" font-size="13" font-weight="700" font-family="JetBrains Mono, DejaVu Sans Mono, monospace">${escapeXml(signal.direction)}</text>

  <!-- Timeframe & Venue Pill -->
  <rect x="304" y="39" width="248" height="26" rx="4" fill="#101D36" stroke="#24375C" stroke-width="1"/>
  <text x="428" y="56.5" text-anchor="middle" fill="#CBD5E1" font-size="12" font-weight="600" font-family="JetBrains Mono, DejaVu Sans Mono, monospace">${escapeXml(signal.timeframe.toUpperCase())} · ${escapeXml(signal.preferredExchange.toUpperCase())} ${escapeXml(signal.preferredSymbol)}</text>

  <!-- Right Header KPIs -->
  <text x="${width - 24}" y="30" text-anchor="end" fill="#10B981" font-size="12" font-weight="700" font-family="JetBrains Mono, DejaVu Sans Mono, monospace">13/13 VERIFIED PASS · ${escapeXml(signal.verificationId)}</text>
  <text x="${width - 24}" y="58" text-anchor="end" fill="#F8FAFC" font-size="16" font-weight="700" font-family="JetBrains Mono, DejaVu Sans Mono, monospace">R:R 1:${signal.riskRewardRatio.toFixed(2)}  |  MTF ${escapeXml(signal.mtfStatus)}  |  CONF ${signal.confluenceAligned}/6</text>

  <!-- Chart Plot Frame -->
  <rect x="${padLeft}" y="${padTop}" width="${plotWidth}" height="${plotBottom - padTop}" fill="#070E1C" stroke="#182744" stroke-width="1.2" rx="4"/>

  <!-- Grid Lines -->
  ${gridTicks.join('\n  ')}
  ${timeTicks.join('\n  ')}

  <!-- Volume Divider -->
  <line x1="${padLeft}" y1="${priceBottom + 7}" x2="${plotRight}" y2="${priceBottom + 7}" stroke="#15233D" stroke-width="1"/>

  <!-- Shaded Risk & Reward Projection Zones -->
  <rect x="${zoneStartX.toFixed(1)}" y="${riskTop.toFixed(1)}" width="${zoneWidth.toFixed(1)}" height="${riskHeight.toFixed(1)}" fill="#F43F5E" fill-opacity="0.11"/>
  <rect x="${zoneStartX.toFixed(1)}" y="${rewardTop.toFixed(1)}" width="${zoneWidth.toFixed(1)}" height="${rewardHeight.toFixed(1)}" fill="#10B981" fill-opacity="0.10"/>

  <!-- Shaded Entry Zone Band -->
  <rect x="${padLeft}" y="${yEntryTop.toFixed(1)}" width="${plotWidth}" height="${Math.max(4, yEntryBot - yEntryTop).toFixed(1)}" fill="#2DD4BF" fill-opacity="0.18"/>

  <!-- Volume Bars & Candlesticks -->
  ${volBars}
  ${candleSvg}

  <!-- EMA 20 & EMA 50 Lines -->
  ${ema50Path ? `<path d="${ema50Path}" fill="none" stroke="#F59E0B" stroke-width="1.5" stroke-opacity="0.85"/>` : ''}
  ${ema20Path ? `<path d="${ema20Path}" fill="none" stroke="#2DD4BF" stroke-width="1.7" stroke-opacity="0.95"/>` : ''}

  <!-- Target / Entry / Stop Horizontal Guides -->
  ${levelLinesSvg}

  <!-- Right-Axis Price Tags -->
  ${inlineMarkersSvg}

  <!-- Chart Top-Left Legend Overlay -->
  <rect x="${padLeft + 10}" y="${padTop + 10}" width="376" height="24" rx="4" fill="#0B1325" fill-opacity="0.88" stroke="#1E3052" stroke-width="1"/>
  <circle cx="${padLeft + 24}" cy="${padTop + 22}" r="4" fill="#2DD4BF"/>
  <text x="${padLeft + 34}" y="${padTop + 26}" fill="#CBD5E1" font-size="11" font-family="JetBrains Mono, DejaVu Sans Mono, monospace">EMA 20</text>
  <circle cx="${padLeft + 98}" cy="${padTop + 22}" r="4" fill="#F59E0B"/>
  <text x="${padLeft + 108}" y="${padTop + 26}" fill="#CBD5E1" font-size="11" font-family="JetBrains Mono, DejaVu Sans Mono, monospace">EMA 50</text>
  <text x="${padLeft + 174}" y="${padTop + 26}" fill="#94A3B8" font-size="11" font-family="JetBrains Mono, DejaVu Sans Mono, monospace">Closed Bars: ${candles.length} · Entry [${escapeXml(formatChartPrice(signal.entryZoneLow))}–${escapeXml(formatChartPrice(signal.entryZoneHigh))}]</text>

  <!-- Bottom Footer Strip -->
  <rect x="0" y="654" width="${width}" height="66" fill="#0B1324"/>
  <line x1="0" y1="654" x2="${width}" y2="654" stroke="#1A2A48" stroke-width="1.2"/>
  <text x="24" y="678" fill="#CBD5E1" font-size="12" font-family="JetBrains Mono, DejaVu Sans Mono, monospace">ID: ${escapeXml(signal.signalId)}  ·  Spread: ${escapeXml(spreadTxt)}  ·  Slip: ${escapeXml(slipTxt)}  ·  Funding: ${escapeXml(fundTxt)}  ·  Published: ${escapeXml(formatUtcShort(signal.publishedAt))}</text>
  <text x="24" y="702" fill="#64748B" font-size="11" font-family="DejaVu Sans, sans-serif">RESEARCH ONLY | NO GUARANTEED OUTCOMES · Automated verification snapshot (signal_approved=false · execution_enabled=false · no live orders)</text>
  <text x="${width - 24}" y="702" text-anchor="end" fill="#2DD4BF" font-size="11" font-weight="700" font-family="JetBrains Mono, DejaVu Sans Mono, monospace">CTAQuantTrading Engine</text>
</svg>`;

  return {
    svg,
    width,
    height,
    candleCount: candles.length,
  };
}

/**
 * Renders the institutional candlestick + Entry/SL/T1/T2/T3 target chart into a crisp PNG Buffer
 * suitable for Telegram sendPhoto multipart upload or browser preview.
 */
export function renderSignalChartPng(input: SignalChartRenderInput): RenderedSignalChart {
  const { svg, width, height, candleCount } = buildSignalChartSvg(input);
  const resvg = new Resvg(svg, {
    fitTo: { mode: 'width', value: width },
    font: {
      loadSystemFonts: true,
      defaultFontFamily: 'DejaVu Sans',
    },
  });
  const rendered = resvg.render();
  const pngBuffer = Buffer.from(rendered.asPng());

  return {
    pngBuffer,
    svg,
    width,
    height,
    candleCount,
  };
}
