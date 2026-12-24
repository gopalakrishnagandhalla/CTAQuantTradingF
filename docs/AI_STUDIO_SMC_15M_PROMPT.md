# Google AI Studio prompt: 15m Smart Money signal engine

Copy everything below the line and paste it into Google AI Studio.

---

You are upgrading my existing app (React 19 + TypeScript + Tailwind frontend, Express + ws backend). Update the existing code. Do not rebuild the app, and do not remove pages I did not mention.

**Goal:** trading signals for USDT perpetual futures, based mainly on market structure and Smart Money Concepts on the **15-minute** chart, confirmed by the **1-hour** chart. Every signal must show its leverage, and its loss and profit in percent, in words a beginner understands.

## Rules for every phase

- Do the phases in order. After each one, run `npm run build` and `npm test`, fix what you broke, and list the files you changed.
- Use real exchange data only. Never invent prices, signals or results. If data is missing, say so on screen.
- Use closed candles only for every decision. A swing point counts only after its confirming candles have closed. A signal must never change or disappear because of later candles.
- This stays a signals and paper-tracking app. Keep `signal_approved: false` and `execution_enabled: false`. Do not add order placement or exchange API keys.
- Update a test only when it checks behaviour this prompt changes. Do not skip or delete tests to make them pass.
- Keep the Crowd Fade page and its paper test unchanged.
- **Check first, before changing anything:** confirm these files exist: `server/engines/crowdFade.ts`, `server/worker/crowdFadeWorker.ts`, `src/pages/CrowdFadePage.tsx`, `server/engines/rsiPullback.ts`, `tests/crowdFade.test.ts`. If any is missing, STOP, tell me which, and change nothing. It means this project is older than my GitHub `main` branch.

## PHASE 1: New signal engine `SMC_15M`

Create `server/engines/smcEngine.ts` as pure functions (candles in, decision out). Reuse the swing, BOS, CHOCH, sweep, order block and FVG code in `structure.ts` and `liquidity.ts`. Make `SMC_15M` the default engine in `signalPipeline.ts` and `scanWorker.ts`. Keep the old 10-rule engine in the code as `LEGACY`, switched off.

If the "Balanced" experimental paper profile from the earlier upgrade exists, switch it off for new signals too, and hide its tab when it has no signals. Keep its saved history. Keep the chart upgrades, the scanner health banner, "Why no signals?" and the Near-Miss list, but make them read the new engine's conditions instead of the old 10 rules.

The new engine must NOT pass through the old gates. In particular it must not use:

- the 10-rule check in `signalStrategy.ts`
- the regime gates in `marketRegime.ts` and `trendArchitecture.ts` (they need ADX 21 or more, so they would silently bring ADX back)
- the 6-factor confluence gate, or the old `entryPrecision.ts` gate
- the 5m and 4h timeframes. `mtf.ts` currently requires 5m when the primary timeframe is 15m; the new engine needs only 15m and 1h.

### 1.1 Structure definitions (same code for 15m and 1h)

- **Swing high / low:** a candle whose high (low) is beyond the 3 candles on each side. Usable only after the 3rd candle on the right has closed.
- **Break:** a candle **closes** beyond the latest unbroken swing high or low. A wick alone is not a break.
- **BOS:** a break in the same direction as the previous break. **CHOCH:** a break in the opposite direction.
- **Direction:** UP if the latest break was upward, DOWN if it was downward.
- **Market state shown to the user:**
  - Uptrend: direction UP, with a higher high and a higher low
  - Downtrend: direction DOWN, with a lower high and a lower low
  - Consolidation: anything else. Show the range high and range low.
- In consolidation, give no signal inside the range. Only a candle close outside it (breakout or breakdown) can start a setup.

### 1.2 Required conditions (LONG shown; SHORT is the exact mirror)

1. A bullish BOS or CHOCH on 15m within the last 16 closed 15m candles, and no candle has closed back below the broken level since.
2. The 1h direction is UP. If 1h is DOWN, there is no LONG signal.
3. 15m EMA20 is above 15m EMA50.
4. 15m MACD line is above its signal line.
5. The trigger candle's volume is at least the average of the last 20 candles.
6. The trigger is one of these two types:

| Type | Trigger | Extra condition |
|---|---|---|
| **EARLY** | The 15m candle that makes the break | Its body is at least 1.0 x ATR(14) |
| **CONFIRMED** | First pullback after the break: the low comes within 0.25 x ATR of the broken level, and the candle closes above the level and above its own open | 1h EMA20 is above 1h EMA50 |

7. The risk plan in 1.4 is valid.

An EARLY signal may later become CONFIRMED. Update the same signal and send one follow-up; do not create a second trade.

### 1.3 Removed or no longer required

- Remove the EMA20 slope rule, the ADX / DI rule, and the "swing low within 5%" rule. Do not leave them hidden inside another check.
- RSI is not required. Remove the 45 / 55 pullback rule. RSI(14) only adds to the quality score: supportive for LONG when it is between 50 and 70, for SHORT when it is between 30 and 50.

**Quality score (0-100), for display and sorting only. It must never block a signal:**

| Item | Points |
|---|---|
| CONFIRMED retest | 25 |
| 1h also has matching swings (higher high and higher low for LONG) | 15 |
| Liquidity sweep in the signal direction in the last 12 candles, before the break | 15 |
| Entry touches a fresh order block or an unfilled FVG in the signal direction | 15 |
| RSI supportive | 15 |
| Break candle body at least 1.0 x ATR | 10 |
| Entry in the discount half of the last 15m range (premium half for SHORT) | 5 |

### 1.4 Risk plan

- Reference entry: close of the trigger candle. If the live price has already moved more than 0.5 x ATR beyond it, skip the signal with the reason "price already moved too far".
- Stop loss: 0.25 x ATR beyond the latest confirmed 15m swing low (swing high for SHORT).
- Allowed stop distance: 1% to 8% of the entry price. Skip outside this range. Never move the stop just to make the numbers fit.
- Targets: T1 at 1 times the risk, T2 at 2 times, T3 at 3 times. T3 is the main target, so the risk-to-reward is always 1:3.
- If a strong 1h swing level sits before T2, still publish, but add the warning "1h resistance before Target 2" (support for SHORT).
- An unfilled signal expires after 4 hours. A filled trade is tracked until the stop, T3, or 96 hours. If one candle touches both the stop and a target, count it as the stop.
- The final result is decided by the original stop or T3. T1 and T2 are shown as progress only.

### 1.5 Verifier

Give `verifier.ts` a `SMC_15M` path that recomputes the structure, both directions, conditions 1-6 and the risk plan from the raw candles, and blocks on any mismatch. The old checks for order book, spread, depth, slippage, funding, regime and confluence must not run on this path.

## PHASE 2: Coins and filters

### 2.1 One coin list

- Remove the Major, Mid Cap, Micro Cap and Small Cap profiles, quotas and market-cap limits from the scan, Settings and every page (`candidateDiscovery.ts`, `signalConfigStore.ts`, `AutomatedUniversePanel.tsx`, `AutomatedSignalCenterPage.tsx`, `SettingsPage.tsx`, `TelegramScorecardPage.tsx` and others).
- New rule: scan **every** coin with an active USDT perpetual on at least **3 of the 4** exchanges (Binance, Bybit, Bitget, OKX). Make this a setting: 2, 3 or 4.
- A coin must not be rejected because its market cap is unknown. Keep excluding stablecoins and wrapped tokens, and keep the correct handling of scaled contracts such as 1000PEPE.
- Keep one liquidity rule: 24h futures volume of at least $5 million, taken from the exchanges, editable in Settings.
- Scan all eligible coins after each 15m candle closes. Load candles in batches, cache closed candles, respect each exchange's rate limits, and back off on HTTP 429 or 418. If a scan cannot finish before the next close, show how many coins were left out.
- Show on the scanner page: coins found, coins scanned, last scan time, and the number of coins stopped at each condition.

### 2.2 Remove slippage and funding

- Remove slippage, funding rate, spread and order-book depth as signal conditions, from Settings, from signal cards and from Telegram.
- `riskGeometryEngine.ts` rejects a plan when the spread, slippage or fee values are missing. The new engine must not depend on them, otherwise every signal will be blocked.
- Choose the exchange shown on a signal by highest 24h futures volume.
- Still subtract one fixed trading cost of 0.14% of the position (entry and exit together) in every loss and profit number, so results are not overstated. Make it a setting.

### 2.3 Active signals

- Allow one active signal per coin and a 60-minute cooldown.
- Maximum active signals: 10, editable. If the limit stops a signal, show that reason.
- Similar coins moving together must not block a signal. Show the warning "similar to active signal: COIN" instead.

### 2.4 Saved settings

My saved settings file overrides code defaults. Add a one-time, versioned migration that switches the engine to `SMC_15M`, the timeframe to 15m, and removes the deleted settings. Keep my Telegram settings and all signal history.

## PHASE 3: Leverage, percentages and simple words

### 3.1 Leverage

The money put into one trade (its margin) is always treated as **100%**. This is not 100% of the account. Settings: maximum loss per trade = 20% of the margin; maximum leverage = 10x.

```
stopPct   = distance from entry to stop, in %
costPct   = 0.14
leverage  = floor(min(maxLeverage, maxLossPct / (stopPct + costPct))), at least 1
lossPct   = (stopPct + costPct) * leverage
profitPct = (targetPct - costPct) * leverage        (for T1, T2 and T3)
approxLiquidationPct = 100 / leverage - 1
```

If `approxLiquidationPct` is less than 1.5 x `stopPct`, lower the leverage until it is not. Use isolated margin in the text.

**Use this example as a unit test:** entry 100, stop 98, targets 102 / 104 / 106 give leverage 9x, loss -19.3%, profit +16.7% / +34.7% / +52.7%.

### 3.2 Signal card (website)

Show, in this order: coin, LONG or SHORT, EARLY or CONFIRMED, market state, entry, stop loss, suggested leverage, then this table with real values:

| | Price | Price move | Result on your 100% |
|---|---|---|---|
| Stop loss | 98 | -2.0% | **-19.3%** |
| Target 1 | 102 | +2.0% | **+16.7%** |
| Target 2 | 104 | +4.0% | **+34.7%** |
| Target 3 | 106 | +6.0% | **+52.7%** |

Below it: "Risk-to-reward ratio 1:3. You risk 1 part to try to make 3 parts."

### 3.3 Wording everywhere (website, chart labels, Telegram)

- Never show "R", "3R", "2.0R", "Net R" or "R-multiple" to the user. Write "Risk-to-reward 1:3", "Target 3", or a percentage.
- Do not show profit, loss or position size in dollars or USDT. Show percentages. Coin prices and 24h volume stay as they are.
- Update at least: `AutomatedSignalCenterPage`, `AutomatedUniversePanel`, `AutomatedSignalPerformancePanel`, `SignalReplayDrawer`, `TradingViewChart`, `TelegramDigestPanel`, `TelegramSignalScorecardWidget`, `PaperTradingPage`, `PerformancePage`, and `signalNotifier.ts`.
- Add a small (i) explanation for BOS, CHOCH, order block, FVG, liquidity sweep, retest and leverage.
- The performance page shows: total signals, wins, losses, still open, win rate, average result per trade in %, and best and worst trade. Show EARLY and CONFIRMED separately, and LONG and SHORT separately. Below 30 closed trades show "too few trades to judge". Do not mix old-engine results with new ones.

### 3.4 Chart

On the signal chart, mark the BOS / CHOCH level, sweep, order block, FVG, entry, stop and targets. In consolidation, draw the range high and low.

### 3.5 Telegram message

Explain WHY before sending the numbers. Build the reasons only from conditions that were actually true. Update the text in `signalNotifier.ts` and the image in `signalChartRenderer.ts`. Example:

```
🟢 COIN/USDT - LONG (BUY)
Type: CONFIRMED (breakout + retest)
Timeframe: 15 min | 1 hour confirmation: UP

WHY THIS SIGNAL
• Breakout: 15m candle closed above 100.0 (BOS)
• Price came back to test 100.0 and held
• 1 hour trend is also UP
• Volume is 1.6x the average

Entry: 99.9 - 100.1
Stop loss: 98.0 (-2.0%)
Leverage: 9x (isolated)

ON YOUR 100% TRADE MONEY
Stop loss hit: -19.3%
Target 1 (102.0): +16.7%
Target 2 (104.0): +34.7%
Target 3 (106.0): +52.7%
Risk-to-reward: 1:3

Valid for 4 hours. Research signal, not financial advice. Losses are possible.
```

- Name the setup in plain words: "Breakout", "Breakdown", "Breakout + retest", "Breakdown + retest", "Trend change (CHOCH)".
- EARLY messages must say: "Early entry: retest not confirmed yet, higher risk."
- Send updates for: entry reached, Target 1, 2 and 3, stop loss, expired. Each result shows the % on the 100% trade money.
- Add separate on/off switches for EARLY and CONFIRMED messages. Do not change my current Telegram on/off setting.

## PHASE 4: Prove it works

1. Unit tests, for LONG and SHORT: BOS, CHOCH, wick-only break (no signal), EARLY, CONFIRMED, failed breakout, 1h opposite (no signal), consolidation (no signal inside the range), stop outside 1-8%, the leverage example, and the Telegram text.
2. No-future-data test: run the engine candle by candle and compare with running it on the full history cut at the same time. Decisions must be identical.
3. A signal must pass even when ADX is 10, when RSI never went below 45, and when order book, funding and market cap are all missing.
4. Add `SMC_15M` to the Backtesting page using the same engine code. Enter at the next candle's open, include the 0.14% cost, one trade per coin. Show EARLY and CONFIRMED separately, and results by month. Do not tune any number to make the backtest look better.
5. Search the user-facing text for leftover "3R", "slippage", "funding", "Micro Cap", "Mid Cap" and dollar profit/loss. Crowd Fade is the only exception.

Finish with: what changed, test results, the backtest table, and anything you could not complete. Do not claim the strategy is profitable.
