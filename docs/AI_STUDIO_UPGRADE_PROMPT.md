# Google AI Studio prompt: interactive chart + signal engine upgrade

Copy everything below the line into Google AI Studio.

---

You are upgrading my existing app **CTAQuantTrading** (React 19 + TypeScript + Tailwind 4 + Vite frontend, Express + `ws` backend, `lightweight-charts` v5.4). Read the files named below before editing. Modify the existing code; do not rebuild the app or replace working modules. If a file differs from my description, tell me and follow the actual code.

Work through the phases in order. After each phase run `npm run lint`, `npm test` and `npm run build`, fix what fails, then continue.

## Rules for every phase

- Research-only app: keep `signal_approved: false` and `execution_enabled: false` everywhere. Never add order placement.
- Never show made-up prices, candles or signals. If data is missing, show a clear empty or error state.
- Signals use closed candles only. Never evaluate the forming candle.
- Do not delete, skip or weaken existing tests. Add tests for new logic and register new test files in the `test` script in `package.json`.
- Do not overwrite saved user configuration or anything in `data/`.
- Keep the dark theme and current pages. Add no new chart library.

---

## PHASE 1: Fix bugs in `src/components/TradingViewChart.tsx`

I reproduced 1 to 4 in a browser or found them directly in the code.

1. **Chart goes blank.** Turning "Vol" off or opening full screen recreates the chart, but the effects that load candles, price lines and markers do not re-run. Create the chart once per mount. Change volume visibility, height, full screen and panes with `applyOptions`/resize, not by recreating it. If the series must be replaced (candles/line/area), reload all data, price lines and markers and keep the visible range.
2. **Wrong price precision.** STRK at 0.05503 shows as "0.06" on the price axis, and Entry and T1 both read 0.06. Set the series `priceFormat` (`precision`, `minMove`) from the contract `tickSize` when available, otherwise from price size, consistent with `formatPrice` in `src/utils/format.ts`. Test with prices near 90000, 3.2, 0.055 and 0.0000123.
3. **Axis time zone.** The axis shows UTC while the header shows the user's time zone. Use `localization.timeFormatter` and `timeScale.tickMarkFormatter` with the `timezone` prop (default Asia/Kolkata).
4. **RSI/MACD do not line up with the candles.** They are separate charts synced by logical index, but their warm-up bars are removed, so they are shifted. Use native v5 panes in one chart: `chart.addSeries(type, options, paneIndex)`. Use whitespace points (`{ time }`) for warm-up bars. The crosshair must run through all panes.
5. **Live updates.** On a live tick call `series.update()` for the last bar only. Use `setData()` only for a new symbol/timeframe or when older history is added. A tick must never move the user's zoom or scroll position.
6. **History is lost at each candle close.** In `src/pages/MarketDataPage.tsx`, `fetchBundle` clears `historicalCandles` even when it only refreshes the same symbol and timeframe. Clear it only when exchange, symbol or timeframe changes; otherwise merge.

## PHASE 2: One professional interactive chart everywhere

The Analysis Lab still uses `src/components/CandlestickChart.tsx`, a static SVG with no zoom, pan or touch support. Make `TradingViewChart` the main chart in `AnalysisLabPage.tsx` and `MarketDataPage.tsx`. It should feel like the charts on CoinMarketCap, CoinGecko and major exchanges.

**Interaction**
- Mouse-wheel zoom at the cursor, drag to pan, drag the price axis to scale, double-click the axis to reset.
- Touch: one-finger pan, pinch zoom, long-press crosshair. Vertical page scrolling must still work on mobile.
- Crosshair with price and time labels, plus an OHLC, change %, and volume legend that updates on hover.
- A "Go to latest" button when the user has scrolled back. Load older candles automatically when scrolling left, using `/api/market-data/history`.
- Keyboard: arrows pan, `+`/`-` zoom, `F` full screen, `Esc` exit. Ignore these while typing in an input.

**Toolbar**
- Timeframes on the chart: 5m, 15m, 1h, 4h, 1d, 1w. Quick ranges: 1D, 7D, 1M, 3M, 1Y, All loaded. A range picks a suitable timeframe and loads enough candles.
- Candles / Line / Area; linear, log and % price scale; reset; full screen; download PNG with `takeScreenshot()`.
- One "Indicators" menu for EMA 20/50/200, VWAP, Bollinger Bands, Volume, RSI, MACD.
- One "Smart Money" menu for swings, BOS/CHOCH, FVG zones and signal levels. Also move the ATR, volume-spike and ±σ markers from the old chart here (reuse `src/utils/chartEventMarkers.ts`).
- Default view: candles, volume, EMA20, EMA50. Everything else is off until selected. Remember choices in localStorage.

**Drawing tools**
- Horizontal line, trend line, rectangle, and a measure tool (price change, %, bars, time). Select, move, delete, clear all.
- Save drawings per exchange + symbol. Store time and price, not pixels, so they stay correct after zoom and timeframe changes. Implement with lightweight-charts primitives.

**Trade levels**
- Draw Entry, SL and TP as lines with readable axis labels, with light green (reward) and red (risk) zones.
- A far-away TP or SL must not squash the candles. Leave it out of auto-scaling and show a small edge label such as "TP 0.11718 ↑ +86%". Clicking it zooms out to include it.
- In the Analysis Lab, a setup whose stop is further than `risk.maxStopDistancePct` must be labelled "Reference only: stop too wide", not shown like a tradable setup.
- Draw FVGs as boxes that end where they are filled. Show only the nearest 3 unfilled zones per side by default. Labels must not overlap.

**Analysis Lab behaviour**
- Changing the chart timeframe loads candles from `/api/market-data` without re-running the full analysis. Show analysis overlays only when chart and report timeframes match; otherwise show a small "Run analysis for 4h" button.
- Put the chart near the top of the page, directly under the symbol controls. Height about 560px on desktop and 60vh on mobile.
- Show a skeleton while loading, and a retry button on error.

Once everything from the old chart is available in the new one, remove `CandlestickChart.tsx` and its imports.

## PHASE 3: Explain why there are no signals

Measured by running the real `evaluateCandidatePipelineFromSnapshot` with default settings on Binance USDT-M candles: 18 coins, 1h, 12 Aug to 23 Dec 2026, 57,906 evaluations. Order book and funding were simulated as always acceptable.

- Only **21** evaluations qualified.
- 8,169 (14%) passed the 1H/15M trend-regime gate.
- When exactly one of the 10 rules failed, it was the RSI pullback 2,034 times out of 3,027.
- 105 evaluations passed the full strategy stage. 71 of those failed the risk plan, almost all because no structural target reached 3R.

Build:

1. **Funnel.** For every scan store how many candidates reached and failed each gate: data quality, regime, each of the 10 rules, confluence, false breakout / late entry, MTF, venue, liquidity/spread, funding, risk plan, entry precision, verifier. Return it in the pipeline result and keep a rolling 7-day summary.
2. **"Why no signals?" panel** in the Signal Center: the funnel for the last scan and the last 7 days, with the top 3 blocking reasons in plain words.
3. **Near-miss list:** coins with 9/10 rules passed or stopped only at the risk plan, showing exactly what is missing. Label it "Not a signal". No signal alerts for these.
4. **Scanner health banner:** last successful scan time, next scan, coins evaluated, provider errors. Show a warning if there has been no successful scan for 3 intervals. If the server was asleep or restarted, say so.
5. **Fix a misleading reason.** In `signalPipeline.ts`, confluence is computed with direction `NONE` when the regime blocks a coin, so a 10/10 setup is reported as "Confluence aligned factors (0/6)". This happened 101 times, and in all 101 the regime gate was the real blocker. Compute confluence for the direction being evaluated and report the regime as the reason. This must not cause extra signals; add a test proving that.
6. **Dead setting.** `risk.requireStructuralTargets = false` has no effect, because `buildMultiTargetRiskPlan` always rejects missing structural targets and the verifier hard-codes `true`. Keep the structural requirement, mark the field deprecated, and make sure old saved configs still load.

## PHASE 4: Add an experimental "Balanced" signal profile

Results of the same test, one open trade per coin, 0.14% round-trip cost, stop assumed first if a candle touches both levels:

| Settings | Trades | Win rate | Average result | 95% range |
|---|---:|---:|---:|---|
| Current (3R, 5% max stop) | 19 | 21% | -0.18R | -0.84 to +0.61 |
| Max stop 8% | 30 | 37% | +0.38R | -0.28 to +1.06 |
| Min reward 2R | 33 | 36% | +0.16R | -0.36 to +0.71 |
| **2R and 8% max stop** | **54** | **43%** | **+0.31R** | **-0.11 to +0.74** |
| RSI pullback rule removed | 146 | 19% | -0.21R | -0.47 to +0.09 |

None of these is proven profitable: every range includes zero, and I compared several settings on the same data. So:

1. Keep the current rules as the **Strict** profile, unchanged.
2. Add **Balanced (Experimental)**: identical except `risk.minRiskReward = 2` and `risk.maxStopDistancePct = 8`. Position size must still come from the fixed risk % so a wider stop means a smaller position.
3. Evaluate both profiles on the same candle snapshot in each scan, without extra exchange requests.
4. Store Balanced results separately as paper signals. Show them in their own Signal Center tab with an "EXPERIMENTAL · PAPER" badge. Telegram for this profile is off by default with its own switch.
5. Track each profile separately: signals, open, closed, win rate, average R after costs, max drawdown, and a 95% range. Below 100 closed trades show "Not enough data yet". Never switch profiles automatically.
6. Do not remove or loosen the RSI, regime, structure, liquidity or verifier rules to get more signals. Removing the RSI rule gave many more signals and worse results.
7. Let the user choose 15m or 1h as the primary timeframe in Settings, and show the active timeframe and profile at the top of the Signal Center.

Add tests: Strict output is identical to before; a 2.4R setup with a 6% stop passes only Balanced; Balanced never appears in Strict statistics or Strict Telegram alerts; no duplicate signal for the same coin, direction and candle.

---

## Final check

Verify in the running app, on desktop width and at 390px:

- Toggle every indicator and full screen with no blank chart and no lost levels.
- Open a coin below $0.10: every axis label shows enough decimals.
- Zoom and scroll back, then wait for live ticks and a candle close: the view does not jump and history remains.
- Candles, RSI and MACD line up under the crosshair, and times match the selected time zone.
- The Signal Center explains an empty signal list, and Strict and Balanced are clearly separate.

Finish with: files changed, test results, and anything you could not complete or verify. Do not claim something works if you did not check it.
