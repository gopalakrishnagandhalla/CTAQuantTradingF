# Google AI Studio prompts: 1 నుంచి 10

## ఎలా వాడాలి

1. AI Studio లో మీ project open చేయండి. కింద ఎడమ వైపు "Make changes, add new features, ask for anything" box లోనే అన్నీ paste చేయాలి.
2. ఒక్కసారి **ఒక్క prompt** మాత్రమే. ప్రతి box పైన కుడి మూలలో copy button ఉంటుంది.
3. అది పూర్తయ్యి report ఇచ్చాక, Preview లో website తెరిచి చూడండి.
4. తప్పు కనిపిస్తే తర్వాతి prompt కి వెళ్లకండి. ముందు దాన్ని సరిచేయించండి.
5. మధ్యలో ఆగిపోతే ఇలా చెప్పండి: `Continue the same task from where you stopped. Do not start anything new.`
6. పాత prompts (`AI_STUDIO_UPGRADE_PROMPT.md`, `AI_STUDIO_SMC_15M_PROMPT.md`) ఇక వాడకండి. వాటిలో కావాల్సినవి ఇక్కడే ఉన్నాయి.

---

## Prompt 1: Check చేయడం (ఏమీ మార్చదు)

Project లో ఇప్పుడు ఏముందో తెలుస్తుంది. జవాబుని నాకు పంపండి, నేను OK అన్నాకే Prompt 2.

````text
Do not change any code. Only check and report.

1. Say EXISTS or MISSING for each file:
   - server/engines/crowdFade.ts
   - server/engines/rsiPullback.ts
   - server/storage/scanFunnelStore.ts
   - server/storage/balancedSignalStore.ts
   - src/components/ScannerDiagnosticsPanels.tsx
   - tests/phase4BalancedAndFunnel.test.ts
   - server/engines/smcEngine.ts
2. Does src/components/TradingViewChart.tsx have indicator on/off buttons, a full-screen mode, and separate RSI and MACD panes?
3. Run tsc --noEmit, the production build and npm test. Give exact totals and the name and error of every failing test.
4. Is GitHub sync connected? Which repository and branch? Are there changes here that are not on GitHub, or changes on GitHub that are not here? List the files.
````

---

## Prompt 2: అనవసరమైన pages తీసేయడం

20 pages నుంచి 5 కి తగ్గిస్తుంది. పాత data పోదు.

````text
RULES
- Work on the existing app. Do only what this prompt asks. Do not start the next step.
- Use real exchange data only. Never show sample, random or made-up prices, signals or results. If data is missing, say so on screen.
- Use free public APIs only. No paid service, no exchange API keys, no order placement. Keep signal_approved: false and execution_enabled: false.
- Do not delete anything in the data/ folder or in Firestore. Do not change my Telegram settings.
- Do not push to GitHub. I will do that myself.
- When finished, run tsc --noEmit, the production build and npm test. Report exact numbers, the changed files, and anything not done or not verified. If a test fails, give its name and error.

TASK: The app has 20 menu pages. Most repeat each other or show internal technical details. Reduce it to 5 pages plus Settings.

New menu, in this order (left sidebar on desktop, bottom bar on mobile):
1. Home (#/home)
2. RSI Scanner (#/rsi): for now, an empty page that says "Coming in the next step"
3. Signals (#/signals)
4. Chart (#/chart)
5. Results (#/results)
Settings (#/settings) is a gear icon in the top bar, not a menu item.

Where the old pages go:
| Old page | What to do |
|---|---|
| Overview | becomes Home |
| Signal Center | becomes Signals: only the list of active and past signals and the signal details. Move scanner controls to Settings > Advanced |
| Analysis Lab, Market Data | merge into Chart: pick a coin, exchange and timeframe, see the chart and a short analysis |
| Live Market Scanner | remove (Signals and RSI Scanner replace it) |
| Watchlist | becomes a star button on each coin, plus a "My coins" list on Home |
| Performance Analytics, Telegram Scorecard | merge into Results > Signals tab |
| Backtesting | Results > Backtest tab |
| Crowd Fade | Results > Paper tests tab. Keep how it works unchanged |
| Alerts | Settings > Telegram |
| System Status | Settings > System status |
| Coin Discovery, Futures Universe, Instrument Mapping, Multi-Exchange Intel, Signal Quality Audit | remove the pages |
| Research Journal, Paper Trading | remove the pages, but first add Settings > My data with a "Download my old journal and paper trades (JSON)" button. Keep the stored data |

Requirements:
- Old links such as #/overview or #/signal-center must open the matching new page.
- Remove UI components that nothing uses any more. Before deleting a file, search the whole project, tests included, to prove it is unused, and list the deleted files.
- Do not delete server files or API routes in this step. The signal engine still uses many of them.
- Keep Google sign-in, cloud sync and the admin / operator permission checks exactly as they are. A visitor who is not signed in can view Home, RSI Scanner, Signals, Chart and Results, and cannot change anything.
- Open every page at 1280x800 and 390x844. There must be no console errors and no sideways scrolling.
````

---

## Prompt 3: కొత్త design + Home page

మొత్తం website look మారుతుంది.

````text
RULES
- Work on the existing app. Do only what this prompt asks. Do not start the next step.
- Use real exchange data only. Never show sample, random or made-up prices, signals or results. If data is missing, say so on screen.
- Use free public APIs only. No paid service, no exchange API keys, no order placement. Keep signal_approved: false and execution_enabled: false.
- Do not delete anything in the data/ folder or in Firestore. Do not change my Telegram settings.
- Do not push to GitHub. I will do that myself.
- When finished, run tsc --noEmit, the production build and npm test. Report exact numbers, the changed files, and anything not done or not verified. If a test fails, give its name and error.

TASK: Redesign the interface so it looks and feels like a professional crypto product. A person with no trading background must understand each page within 5 seconds.

1. One design system. Put colours, spacing, font sizes and corner radius as tokens in src/index.css, and use shared components from src/components/ui.tsx: Button, Card, Table, Tabs, Badge, Select, Search, EmptyState, ErrorState, Skeleton, InfoTip.
   - Dark theme. Page #0B0E14, card #131722, border #232A38, text #E6E9EF, secondary text #9AA4B5.
   - One accent colour, #3B82F6, for buttons and links only. Green #16C784 only for LONG / up / profit. Red #EA3943 only for SHORT / down / loss. Amber #F5B301 only for warnings.
   - Always add a word or arrow with green and red, for colour-blind users.
   - Body text at least 14px, labels at least 12px, touch targets at least 44px on mobile. Numbers use tabular figures and are right-aligned in tables.
   - No gradients, glow, glass effects, large hero banners or decorative icons. Few borders, clear spacing.
2. Plain English everywhere. Remove internal wording from normal pages: "signal_approved=false", "fail-closed", "deterministic", "13-check verifier", "pipeline", "worker cycle", "WS DISCONNECTED", config hashes. Technical details stay only in Settings > Advanced. Show one status in the top bar instead: "Live", "Delayed" or "Offline", with the last update time.
3. Top bar: page title, coin search (type BTC, press Enter, opens Chart), status, Settings, sign in / profile. Remove the global "Refresh Data" button; pages refresh themselves.
4. Home page, in this order:
   a. A market line: BTC and ETH price and 24h change.
   b. Latest signals: up to 5 cards, with a "See all" link.
   c. RSI today: a placeholder card for now; a later step fills it.
   d. My coins: starred coins with price and 24h change.
   e. One result line: closed signals, win rate, average result. Show "Not enough data yet" below 30 closed signals.
   Do not show boxes that only say "Not Available" or "N/A". If a section has no data, show one short sentence that says why.
5. Every page has proper loading, empty and error states. An error says what happened and has a "Try again" button. If the server cannot be reached, show one banner, not an error in every box.
6. Footer on every page: "Research tool. Not financial advice. Futures trading can lose all your money."
7. Accessibility: visible keyboard focus, labels on all inputs and icon buttons, WCAG AA text contrast, reduced-motion support.

Do not change any signal logic. Check every page at 1280x800, 768x1024 and 390x844, with and without data, and show me screenshots.
````

---

## Prompt 4: Bitget RSI engine (data భాగం)

దీంట్లో screen మీద పెద్దగా ఏమీ కనిపించదు. లెక్కలు చేసే భాగం.

````text
RULES
- Work on the existing app. Do only what this prompt asks. Do not start the next step.
- Use real exchange data only. Never show sample, random or made-up prices, signals or results. If data is missing, say so on screen.
- Use free public APIs only. No paid service, no exchange API keys, no order placement. Keep signal_approved: false and execution_enabled: false.
- Do not delete anything in the data/ folder or in Firestore. Do not change my Telegram settings.
- Do not push to GitHub. I will do that myself.
- When finished, run tsc --noEmit, the production build and npm test. Report exact numbers, the changed files, and anything not done or not verified. If a test fails, give its name and error.

TASK: Build the data engine for a live RSI scanner of ALL active crypto USDT perpetual coins on BITGET. Backend only. The page comes in the next step.

Free public Bitget endpoints (no API key), base https://api.bitget.com:
- Coin list: /api/v2/mix/market/contracts?productType=USDT-FUTURES (reuse fetchBitgetContracts)
- All prices in ONE request: /api/v2/mix/market/tickers?productType=USDT-FUTURES
- Candles: /api/v2/mix/market/candles?productType=USDT-FUTURES&symbol=...&granularity=...&limit=200
Facts checked against the live Bitget API in December 2026. Follow them:
- The list has about 927 active contracts, and about half are STOCKS, ETFs or metals (contract field isRwa = "YES", for example NVDA, SPY, XAU). Only isRwa = "NO" (about 461) are crypto. The scanner uses crypto only.
- Daily candles return at most 90 rows per request, whatever the limit. Make a second request with endTime = the oldest openTime received, then merge and remove duplicates, to get about 180 days. The other timeframes return 200 rows in one request.
- For 1d use granularity 1Dutc (day starts 00:00 UTC, 5:30 AM in India), not 1D (starts 16:00 UTC). RSI differs by up to 9 points between them. In server/providers/bitget.ts also change the map from '1D' to '1Dutc' and '1W' to '1Wutc', so Bitget matches the other exchanges, and clear any cached Bitget daily and weekly candles.
- Granularity names are 15m, 1H, 4H, 1Dutc. "4Hutc" does not exist.
- A few symbols contain Chinese characters. Always use encodeURIComponent, and do not drop them with an A-Z filter.
- A first load of all crypto coins needs about 2,300 candle requests, roughly 5 minutes at 8 per second. Show 1d results as soon as they arrive, with progress such as "210 of 461 coins".

Create server/engines/rsiScanner.ts (pure calculations) and server/worker/rsiScannerWorker.ts (data loading).

1. Timeframes: 15m, 1h, 4h, 1d. Default 1d.
2. RSI: 14 periods, Wilder smoothing, on close prices. Reuse computeRsiSeries from server/engines/indicators.ts. Do not write a second RSI formula for closed candles.
3. Two RSI values for each coin and timeframe:
   - closedRsi: from closed candles only. All LONG / SHORT ideas use this.
   - liveRsi: moves with the current price. Do NOT download candles again for it. Keep the average gain G, average loss L and close C of the last closed candle, then for the current price P:
       change = P - C
       g = (13*G + max(change, 0)) / 14
       l = (13*L + max(-change, 0)) / 14
       liveRsi = 100 if l is 0, otherwise 100 - 100 / (1 + g/l)
     Unit test: this must equal computeRsiSeries run on the same candles plus the unfinished candle, to 6 decimals.
4. Loading plan, to stay inside Bitget's limits:
   - Get all prices with the single tickers request every 5 seconds and recalculate every liveRsi from it.
   - Download candles only at start and after a candle of that timeframe closes (wait 5 seconds after the close). Load 1d first, then 4h, 1h, 15m.
   - Use one shared queue for all Bitget candle requests: at most 8 per second and 4 at the same time. On HTTP 429, stop for 10 seconds, then slow down and retry.
   - After a candle closes and before its data arrives, mark that value "updating". Never mix the new price with an old candle.
   - Save the G / L / C state to data/ so a restart is fast, and discard it if a candle has closed since.
   - If nobody has opened the RSI page for 10 minutes, refresh only 1d and 4h.
5. MACD (12, 26, 9) on closed candles: return "rising" or "falling" from the last two histogram values. It is extra information only.
6. Status for each coin and timeframe, from closedRsi:
   - OVERSOLD: below 30. Text: "Oversold. Wait for RSI to come back above 30."
   - LONG_IDEA: came back from below 30 to 30 or higher within the last 3 closed candles
   - OVERBOUGHT: above 70. Text: "Overbought. Wait for RSI to come back below 70."
   - SHORT_IDEA: came back from above 70 to 70 or lower within the last 3 closed candles
   - NEUTRAL: everything else
   If two match, the most recent event wins.
7. A coin with fewer than 100 closed candles on a timeframe is marked "new coin" and gets no idea. Show no RSI below 15 candles.
8. Include all crypto coins. Mark coins with less than $1 million 24h volume (ticker field usdtVolume) as "low volume". On Bitget only about 77 crypto coins trade above $1 million a day, so do not hide the rest.
9. API: GET /api/rsi?tf=1d returns, for each coin: symbol, price, change24hPct, volume24h, liveRsi, closedRsi, liveRsi for all 4 timeframes, last 20 closedRsi values, status, candles since the event, macd, newCoin, updating, updatedAt. Add a market summary: average RSI, number of coins below 30, above 70, coins loaded / total, and a BTC line: is the BTC daily close above or below its 50-day EMA.
   Public and read-only, with rate limiting and a 5-second server cache. Visitors must never cause extra Bitget requests.
10. Paper record, so we learn if this works: when a new LONG_IDEA or SHORT_IDEA appears on 1d or 4h for a coin with at least $1 million 24h volume, save one simulated trade. Entry = next candle's open. Stop = 2 x ATR(14). Target = 6 x ATR (risk-to-reward 1:3). Close it at the stop, the target or after 30 candles. If one candle touches both, count the stop. Subtract 0.14% cost. One open trade per coin and timeframe. Never change saved results later.

Tests (use a mocked Bitget): the liveRsi test, every status change, candle rollover, 429 handling, a new coin, a coin with no trades, and missing data. Then run it once against the real Bitget API and report: number of coins, load time for each timeframe, number of requests, number of errors, and liveRsi for BTC, ETH and SOL on all 4 timeframes, so I can compare them with the Bitget chart.
````

---

## Prompt 5: RSI Scanner page

మీరు అడిగిన RSI 30/70 page. Default Day candle.

````text
RULES
- Work on the existing app. Do only what this prompt asks. Do not start the next step.
- Use real exchange data only. Never show sample, random or made-up prices, signals or results. If data is missing, say so on screen.
- Use free public APIs only. No paid service, no exchange API keys, no order placement. Keep signal_approved: false and execution_enabled: false.
- Do not delete anything in the data/ folder or in Firestore. Do not change my Telegram settings.
- Do not push to GitHub. I will do that myself.
- When finished, run tsc --noEmit, the production build and npm test. Report exact numbers, the changed files, and anything not done or not verified. If a test fails, give its name and error.

TASK: Build the RSI Scanner page (#/rsi) using GET /api/rsi. Also fill the "RSI today" card on Home.

1. Header: "RSI Scanner", then "Bitget USDT futures", then "Updated 3 seconds ago".
2. Large timeframe buttons: 15m | 1H | 4H | 1D. Default 1D. Changing it updates everything without a page reload. Keep the choice in the link, for example #/rsi?tf=4h.
3. Summary line: average RSI, coins oversold (below 30), coins overbought (above 70), BTC trend up or down.
4. Tabs with counts: All | LONG ideas | SHORT ideas | Below 30 | Above 70 | My coins.
5. Two views:
   a. Table (default). Columns: star, coin, price, 24h %, RSI (number plus a small 0-100 bar with marks at 30 and 70), small line of the last 20 RSI values, RSI on the other 3 timeframes, MACD rising / falling, status, 24h volume. Sort by any column. In the "Below 30" tab the lowest RSI comes first; in "Above 70" the highest comes first.
   b. Map. Each coin is a dot: up / down is RSI, left / right is 24h volume rank. Shade the areas below 30 and above 70. Label the 20 largest coins and all coins in the shaded areas, without overlapping text. Hover or tap shows the details. Use canvas or SVG and keep it smooth with 600 coins.
6. Controls: search, minimum volume (All coins | $1M | $5M, default All coins, with a "Low volume: hard to buy and sell" badge below $1M), and "RSI uses: Live | Last closed candle" (default Live). The status column always uses the last closed candle; explain this in an info tip.
7. Clicking a coin opens Chart with that coin, Bitget, the same timeframe and the RSI pane on.
8. Update every 5 seconds while the page is visible, and stop when the tab is hidden. Do not jump, flash or re-sort rows while the user is scrolling or pointing at the table.
9. A short "How to read this" box that can be closed:
   - "RSI below 30 means the price fell fast. It can keep falling. Below 30 alone is not a reason to buy."
   - "RSI above 70 means the price rose fast. It can keep rising. Above 70 alone is not a reason to sell."
   - "An idea appears only after RSI comes back out of the zone. These are ideas to study, not trade signals."
10. A small "How have these ideas done?" section from the paper record: number closed, win rate and average result, separately for LONG, SHORT, 1D and 4H. Below 30 closed trades show "Not enough data yet".
11. Optional Telegram summary in Settings, OFF by default: once after the daily candle closes, one message with the new 1D LONG and SHORT ideas, at most 10 each. Never one message per coin.
12. Home "RSI today" card: number of coins below 30 and above 70 on 1D, the 5 lowest and the 5 highest, and a link to this page.
13. On mobile, each row becomes a compact card: coin, price, 24h %, RSI bar, status. No sideways scrolling.

Test with real data at 1280x800 and 390x844 on all 4 timeframes and show screenshots.
````

---

## Prompt 6: Professional chart

CoinMarketCap / exchange లాంటి chart.

````text
RULES
- Work on the existing app. Do only what this prompt asks. Do not start the next step.
- Use real exchange data only. Never show sample, random or made-up prices, signals or results. If data is missing, say so on screen.
- Use free public APIs only. No paid service, no exchange API keys, no order placement. Keep signal_approved: false and execution_enabled: false.
- Do not delete anything in the data/ folder or in Firestore. Do not change my Telegram settings.
- Do not push to GitHub. I will do that myself.
- When finished, run tsc --noEmit, the production build and npm test. Report exact numbers, the changed files, and anything not done or not verified. If a test fails, give its name and error.

TASK: Make the Chart page (#/chart) feel like an exchange chart. Use one chart component for the whole app, built on the installed lightweight-charts. Remove CandlestickChart.tsx once nothing uses it. If parts of this already exist, keep and improve them; do not rebuild what works.

1. Top row: coin search with recent and starred coins, exchange (default Bitget), timeframes 15m | 1H | 4H | 1D | 1W, live price, 24h %, 24h volume.
2. Chart: candles and volume. Mouse-wheel and pinch zoom, drag to move, crosshair with open / high / low / close / volume, double-click to reset, full-screen button, and loading older candles when scrolling left.
3. Indicators, on or off, remembered: Volume, EMA 20, EMA 50, EMA 200, RSI (14) with lines at 30 and 70, MACD (12, 26, 9). RSI and MACD are panes below the candles, exactly aligned with them and sharing the crosshair. Default: Volume and RSI on, the others off.
4. The last candle updates live, and a new candle starts when the old one closes. Changing timeframe updates RSI and MACD too. The RSI on the chart must equal the RSI on the scanner page for the same coin, timeframe and moment.
5. Correct number of decimals for every coin, for example 0.003950, from the exchange tick size. Times in the user's timezone.
6. Known bugs to fix if they are still there: switching Volume off makes the chart blank; the price axis shows 0.06 for 0.05503; the axis is in UTC while the rest of the page is local time; the RSI pane is not aligned with the candles.
7. If the chart is opened from a signal, draw the entry, stop loss and target lines with their prices.
8. Below the chart, a short summary in plain words: trend, RSI, MACD, nearest support and resistance. No long technical report.
9. On mobile the chart uses at least 60% of the screen height, and its controls fit without sideways scrolling.

Test: toggle every indicator, change coin and timeframe quickly 10 times (an old response must not overwrite a newer one), watch one real 15m candle close, and check 390x844. Report which of these you really watched.
````

---

## Prompt 7: 15m + 1H Smart Money signal engine

BOS / CHOCH / retest ఆధారంగా signals. ఇది main engine.

````text
RULES
- Work on the existing app. Do only what this prompt asks. Do not start the next step.
- Use real exchange data only. Never show sample, random or made-up prices, signals or results. If data is missing, say so on screen.
- Use free public APIs only. No paid service, no exchange API keys, no order placement. Keep signal_approved: false and execution_enabled: false.
- Do not delete anything in the data/ folder or in Firestore. Do not change my Telegram settings.
- Do not push to GitHub. I will do that myself.
- When finished, run tsc --noEmit, the production build and npm test. Report exact numbers, the changed files, and anything not done or not verified. If a test fails, give its name and error.
- Use closed candles only for every decision. A signal must never change or disappear because of later candles.
- Update a test only when it checks behaviour this prompt changes. Do not skip or delete tests to make them pass.

TASK: New signal engine `SMC_15M`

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
````

---

## Prompt 8: Coins, filters, పాత settings

Micro/Mid cap groups, slippage, funding తీసేస్తుంది.

````text
RULES
- Work on the existing app. Do only what this prompt asks. Do not start the next step.
- Use real exchange data only. Never show sample, random or made-up prices, signals or results. If data is missing, say so on screen.
- Use free public APIs only. No paid service, no exchange API keys, no order placement. Keep signal_approved: false and execution_enabled: false.
- Do not delete anything in the data/ folder or in Firestore. Do not change my Telegram settings.
- Do not push to GitHub. I will do that myself.
- When finished, run tsc --noEmit, the production build and npm test. Report exact numbers, the changed files, and anything not done or not verified. If a test fails, give its name and error.

TASK: Coins and filters

### 2.1 One coin list

- Remove the Major, Mid Cap, Micro Cap and Small Cap profiles, quotas and market-cap limits from the scan, Settings and every remaining page (`candidateDiscovery.ts`, `signalConfigStore.ts` and the UI).
- New rule: scan **every** coin with an active USDT perpetual on at least **3 of the 4** exchanges (Binance, Bybit, Bitget, OKX). Make this a setting: 2, 3 or 4.
- A coin must not be rejected because its market cap is unknown. Keep excluding stablecoins and wrapped tokens, and keep the correct handling of scaled contracts such as 1000PEPE.
- Keep one liquidity rule: 24h futures volume of at least $5 million on at least one of the exchanges, editable in Settings.
- Crypto only. Exclude tokenised stocks, ETFs and metals, for example NVDA, SPY and XAU. On Bitget they have isRwa = "YES". Apply the exclusion to the same asset on every exchange.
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
````

---

## Prompt 9: Leverage, %, simple మాటలు, Telegram

100% margin మీద లాభం / నష్టం, 1:3 risk-reward, signal కి కారణం.

````text
RULES
- Work on the existing app. Do only what this prompt asks. Do not start the next step.
- Use real exchange data only. Never show sample, random or made-up prices, signals or results. If data is missing, say so on screen.
- Use free public APIs only. No paid service, no exchange API keys, no order placement. Keep signal_approved: false and execution_enabled: false.
- Do not delete anything in the data/ folder or in Firestore. Do not change my Telegram settings.
- Do not push to GitHub. I will do that myself.
- When finished, run tsc --noEmit, the production build and npm test. Report exact numbers, the changed files, and anything not done or not verified. If a test fails, give its name and error.

TASK: Leverage, percentages and simple words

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
- Apply this to every remaining page, chart label, exported file, `signalNotifier.ts` and `signalChartRenderer.ts`.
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
````

---

## Prompt 10: చివరి testing

అన్నీ పనిచేస్తున్నాయో లేదో చూస్తుంది.

````text
RULES
- Work on the existing app. Do only what this prompt asks. Do not start the next step.
- Use real exchange data only. Never show sample, random or made-up prices, signals or results. If data is missing, say so on screen.
- Use free public APIs only. No paid service, no exchange API keys, no order placement. Keep signal_approved: false and execution_enabled: false.
- Do not delete anything in the data/ folder or in Firestore. Do not change my Telegram settings.
- Do not push to GitHub. I will do that myself.
- When finished, run tsc --noEmit, the production build and npm test. Report exact numbers, the changed files, and anything not done or not verified. If a test fails, give its name and error.

TASK: Prove it works

1. Unit tests, for LONG and SHORT: BOS, CHOCH, wick-only break (no signal), EARLY, CONFIRMED, failed breakout, 1h opposite (no signal), consolidation (no signal inside the range), stop outside 1-8%, the leverage example, and the Telegram text.
2. No-future-data test: run the engine candle by candle and compare with running it on the full history cut at the same time. Decisions must be identical.
3. A signal must pass even when ADX is 10, when RSI never went below 45, and when order book, funding and market cap are all missing.
4. Add `SMC_15M` to the Backtesting page using the same engine code. Enter at the next candle's open, include the 0.14% cost, one trade per coin. Show EARLY and CONFIRMED separately, and results by month. Do not tune any number to make the backtest look better.
5. Search the user-facing text for leftover "3R", "slippage", "funding", "Micro Cap", "Mid Cap" and dollar profit/loss. Crowd Fade is the only exception.

6. Remove server files, API routes and packages that nothing uses any more. Prove each one is unused first, and list them. Keep everything used by the signal engine, RSI scanner, Crowd Fade, backtest, Telegram and cloud sync.
7. Speed: load each page's code only when it is opened. Report the JavaScript bundle size before and after.
8. Security: no secret may appear in the frontend bundle, logs or API responses. Settings, Telegram and scanner controls must return 401 or 403 for a visitor who is not signed in. Do not weaken firestore.rules.
9. Open all pages at 1280x800, 768x1024 and 390x844, signed out and signed in. Report console errors, sideways scrolling and broken links.
10. Tell me clearly in Settings > System status: when the scanner last ran, how many coins it scanned, and whether the server was asleep since the last scan.

Finish with: the test results, the backtest table, the RSI paper record so far, and a list of everything not finished or not verified. Do not claim that any strategy is profitable.
````

