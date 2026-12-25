# Trading Journal: పూర్తి వివరాలు, ఖర్చు, build prompts

25 డిసెంబర్ 2026 న pnls.pro public pages చూసి రాసింది. Login లోపల ఏముందో నేను చూడలేదు. దాని గురించి ఇక్కడ రాసింది వాళ్ల features, help, terms pages లో ఉన్నదే.

## 1. ఆ website ఏంటి?

అది signals website కాదు. **Trading journal**. మీ exchange account నుంచి పూర్తయిన futures trades ని తెచ్చి, మీరు ఎక్కడ డబ్బు పోగొట్టుకుంటున్నారో చూపిస్తుంది.

| భాగం | ఏం చేస్తుంది |
|---|---|
| Journal | Trades, fees, funding, stop / target automatic గా వస్తాయి. ప్రతి trade కి chart, notes, tags |
| Dashboard | మొత్తం లాభం / నష్టం, win rate, drawdown, పోయిన నెలతో పోలిక |
| Reports | 17 భాగాలు: calendar, సమయం, coin, entry / exit, risk, అలవాట్లు, ఖర్చులు |
| Insights, Rules | "రాత్రి trades లో నష్టపోతున్నారు" లాంటి మాటలు, వాటి నుంచి rules |
| Scenarios | "Target 1:2 పెట్టి ఉంటే?" లాంటి 17 లెక్కలు |
| Screener | Trend / range లో ఉన్న coins, entry, stop, target, target చేరే అవకాశం % |
| Market | BTC, ETH trend, Fear and Greed, funding, పెరిగినవి / పడినవి |
| Charts, Simulator | Chart, పాత data మీద practice |
| Feed | ఇతరుల trades చూడటం. "Coming soon" అని ఉంది |
| Partner programme | Referral ద్వారా 40% commission |

**Exchanges:** Bybit, Binance, OKX, Bitget, Gate.io, KuCoin, BingX, MEXC, Kraken.
**ధర:** Free, 10 USDT, 25 USDT నెలకి. ఇప్పుడు connect చేస్తే 5 రోజులు reports ఉచితం.
**భాషలు:** 14. తెలుగు లేదు.

## 2. వాళ్లు వాడిన technology

| భాగం | Technology | ఎలా తెలిసింది |
|---|---|---|
| Website | Next.js 16.4.5, React | Page లోనే version ఉంది |
| Charts | TradingView Lightweight Charts (ఉచితం) | Terms page లో పేరు ఉంది. మీ site లో కూడా ఇదే ఉంది |
| Web server | Caddy | Server సమాధానంలో ఉంది |
| Login | Email, Google | Login page |
| Robot check | hCaptcha | Security settings లో ఉంది |
| Visitor లెక్క | Google Analytics + సొంత లెక్క | Privacy page |
| Payment | USDT (TRC20) | Terms, privacy pages |
| Backend, database, hosting కంపెనీ | **తెలియదు** | బయటికి కనిపించదు |

మీ site లో React, Express, Firebase, అదే chart library ఇప్పటికే ఉన్నాయి. అందుకే Next.js కి మారాల్సిన అవసరం లేదు.

## 3. 100% అదేలాగా చేయొచ్చా?

- **పనులు (features):** చేయొచ్చు. Journal, reports, rules లాంటి ఆలోచనలు చాలా sites లో ఉన్నాయి.
- **పేరు, logo, మాటలు, design, code:** వద్దు. వాళ్ల [Terms](https://pnls.pro/terms) 11.1 లో ఇవి తమవే అని రాసుకున్నారు. మనం సొంత పేరు, సొంత మాటలు, సొంత layout తో చేస్తాం.
- **కష్టమైనవి:** 9 exchanges, "target చేరే అవకాశం" model, ఇతరుల trades feed. ఇవి మొదట్లో వద్దు.

## 4. ఖర్చు

### మీ ఒక్కరి కోసం

| వస్తువు | ఖర్చు |
|---|---|
| AI Studio, publish | ఉచిత పరిమితిలో $0 |
| Exchange read-only API key | $0 |
| Price data, charts | $0 |
| Firebase database | ఒక్కరి వాడకానికి చిన్న మొత్తం లేదా $0. కింద గమనిక చూడండి |
| **మొత్తం** | **$0 లేదా database కి చిన్న మొత్తం** |

**Database గమనిక:** మీ project వాడే database కి `ai-studio-...` అనే ప్రత్యేక పేరు ఉంది. [Google నియమం](https://cloud.google.com/firestore/pricing) ప్రకారం ఇలా పేరు పెట్టిన database కి ఉచిత పరిమితి **వర్తించదు**, billing కూడా on ఉండాలి. AI Studio కి వేరే మినహాయింపు ఉందో లేదో నాకు దొరకలేదు. అందుకే J1 కి ముందు Google Cloud లో **Billing** page తెరిచి, billing on ఉందో లేదో, ఇప్పటివరకు ఎంత ఖర్చయిందో చూడండి. On ఉంటే చిన్న **budget alert** పెట్టుకోండి.

### అందరికీ ఇవ్వాలంటే

| వస్తువు | ఖర్చు |
|---|---|
| 24 గంటలూ నడిచే server | నెలకి సుమారు €6 + tax (Hetzner CX23, €5.49 + IPv4 €0.50) |
| Domain (.com) | సంవత్సరానికి సుమారు $11 |
| Database | అదే server లో పెడితే అదనపు ఖర్చు లేదు |
| Email పంపడం, backups | ఎంత వాడతారనే దాన్ని బట్టి. నేను ధర check చేయలేదు |

ఇతరుల API keys దాచడం పెద్ద బాధ్యత. డబ్బు వసూలు చేస్తే tax, terms, privacy policy కూడా కావాలి. దానికి ముందు security నిపుణుడితో, CA తో మాట్లాడండి.

ధరలు: [Hetzner](https://costgoat.com/pricing/hetzner), [domain](https://costgoat.com/pricing/cloudflare-domains), [Firestore](https://cloud.google.com/firestore/pricing). మొదటి రెండూ వేరే sites చెప్పినవి, కొనే ముందు అసలు site లో చూడండి.

## 5. మీరు ఏం సిద్ధం చేసుకోవాలి?

1. Bitget లో **కొత్త API key**. **Read-only** మాత్రమే. Trade, Transfer, Withdraw అన్నీ OFF.
2. ఆ key ని website Settings form లో మాత్రమే పెట్టండి. Chat లో, prompt లో, GitHub లో, screenshot లో **ఎప్పుడూ పెట్టకండి**.
3. `JOURNAL_ENCRYPTION_KEY` అనే secret ఒకటి కావాలి. Prompt J1 అయ్యాక దాన్ని AI Studio Secrets లో పెట్టాలి. అది పోతే keys మళ్లీ connect చేయాలి.

## 6. Build చేసే వరుస

ముందు `AI_STUDIO_PROMPTS_1_TO_10.md` లో **Prompt 1 నుంచి 6** పూర్తి చేయండి (check, pages తగ్గించడం, design, RSI, chart). తర్వాత ఇక్కడి J1 నుంచి J5. Signals prompts (7 నుంచి 10) చివర్లో చేయొచ్చు.

ఒక్కసారి ఒక్క prompt. J1 తర్వాత **10 trades ని Bitget తో పోల్చి చూడండి**. లెక్క తప్పితే J2 కి వెళ్లకండి.

## 7. Prompts

---

### Prompt J1: Trades ని import చేసే భాగం

మీ Bitget account నుంచి పూర్తయిన trades తెస్తుంది. Order పెట్టే అవకాశం ఉండదు.

````text
RULES
- Work on the existing app. Do only what this prompt asks. Do not start the next step.
- Everything must be our own work: our own name, texts, icons, layout and code. Do not copy the name, logo, texts, images or code of any other website.
- Use real data only. Never show sample, random or made-up trades or results. If data is missing, say so on screen.
- READ ONLY. Never write code that places, changes or cancels an exchange order, or moves money. Keep signal_approved: false and execution_enabled: false.
- API keys must never appear in the browser, the page code, logs, error messages, API responses, GitHub or this chat. Never ask me to paste a key in this chat.
- Do not delete anything in the data/ folder or in Firestore. Do not push to GitHub. I will do that myself.
- Before using an exchange endpoint, open its official documentation and use the field names written there. Tell me which ones you could not confirm.
- When finished, run tsc --noEmit, the production build and npm test. Report exact numbers, the changed files, and anything not done or not verified. If a test fails, give its name and error.

TASK: Build the import engine for a personal futures trading journal. Bitget USDT futures first. Backend plus a small connection form in Settings > Exchange connection.

1. Only a signed-in ADMIN can connect an exchange for now (reuse server/middleware/auth.ts).
2. Connection form: API key, secret, passphrase, a label. Above it, short instructions: create a new key on Bitget with READ-ONLY permission, with trading, transfer and withdrawal off.
3. Before saving, check the key's permissions with GET /api/v2/spot/account/info (field "authorities"). Refuse the key if it can trade, transfer or withdraw. If the permission codes are unclear, do not guess: say "Could not confirm this key is read-only" and do not save it.
4. Encrypt the secret and passphrase on the server with AES-256-GCM and a random IV for each value. The encryption key comes only from the environment variable JOURNAL_ENCRYPTION_KEY (32 random bytes, base64). If it is missing, turn the feature off with a clear message. Store the encrypted values in a collection that firestore.rules blocks for every browser client. "Disconnect" deletes them immediately and keeps the imported trades.
5. Signed Bitget requests are allowed only for GET, and only for a fixed list of read endpoints: closed positions (/api/v2/mix/position/history-position), fills, account bills for funding, open positions, open stop / target orders, and account info. Add a test proving that any other path or method is refused.
6. Import: closed positions in windows of at most 90 days, going back until Bitget returns nothing. Handle a null list, paging, rate limits and retries. Then fills and funding for these positions. A Bitget unified account may need the v3 API: detect this error and support it, or show a clear message.
7. Save each trade once, with a unique id from exchange + position id, so importing again never makes duplicates: coin, LONG / SHORT, leverage, margin mode, size, average entry, average exit, opened, closed, result before costs, fees, funding, net result, stop and target if known, partial closes. Unknown values are saved as "unknown", never as 0.
8. Store the trades under the signed-in user in Firestore, readable by that user only. Write in batches, and do not rewrite unchanged trades. Trades must survive a server restart.
9. Sync when I press "Sync now", when I open the Journal (at most every 5 minutes), and every 15 minutes while the server is awake.
10. For each closed trade, download exchange candles for its holding time and calculate: MFE (largest move in my favour, %), MAE (largest move against me, %), and the share of the best profit I kept. Use 1m candles for short trades and larger ones for long trades, and save which size was used.

Tests with a mocked exchange: encryption, refused trading key, duplicate import, partial close, funding sign, LONG and SHORT results, null list, 90-day windows, and that secrets never appear in logs or responses. Also test that user A cannot read user B's trades.
At the end, show me a check table: my last 10 trades with net result, fees and funding, so I can compare them with Bitget myself.
````

---

### Prompt J2: Journal page + ప్రతి trade review

మీ trades list, chart, notes.

````text
RULES
- Work on the existing app. Do only what this prompt asks. Do not start the next step.
- Everything must be our own work: our own name, texts, icons, layout and code. Do not copy the name, logo, texts, images or code of any other website.
- Use real data only. Never show sample, random or made-up trades or results. If data is missing, say so on screen.
- READ ONLY. Never write code that places, changes or cancels an exchange order, or moves money. Keep signal_approved: false and execution_enabled: false.
- API keys must never appear in the browser, the page code, logs, error messages, API responses, GitHub or this chat. Never ask me to paste a key in this chat.
- Do not delete anything in the data/ folder or in Firestore. Do not push to GitHub. I will do that myself.
- Before using an exchange endpoint, open its official documentation and use the field names written there. Tell me which ones you could not confirm.
- When finished, run tsc --noEmit, the production build and npm test. Report exact numbers, the changed files, and anything not done or not verified. If a test fails, give its name and error.

TASK: Add a "Journal" page (#/journal) to the main menu, using the imported trades.

1. If no exchange is connected, show one short explanation and a "Connect exchange" button.
2. Top line for the chosen period: net result, win rate, number of trades, fees, funding.
3. Two tabs: Open positions, Closed trades. Closed trades are grouped by day with a daily total.
4. Each row: coin, LONG / SHORT, leverage, net result in % of the margin used (margin = 100%), small USDT amount, a bar showing stop - entry - target - exit, holding time, tags. A switch hides all USDT amounts.
5. Filters: period, coin, LONG / SHORT, win / loss, tag, strategy. Search, and CSV export.
6. Clicking a trade opens its review:
   - Chart with entry, exit, stop, target, best price and worst price marked.
   - Net result, best move, worst move, share of the best profit kept, fees, funding, risk-to-reward in plain words such as 1:3.
   - Automatic notes, only when the data supports them: no stop loss, stop added late, closed early, price nearly reached the target, very large position, entered against the 1h trend.
   - My notes, tags and strategy, saved to my account.
7. If this app gave a signal for the same coin and direction within 2 hours before my entry, show "Matched signal" and compare the signal's result with mine.
8. On mobile, rows become cards without sideways scrolling. Lists of 5,000 trades must stay smooth.
````

---

### Prompt J3: Dashboard + Reports

ఎక్కడ లాభం, ఎక్కడ నష్టం.

````text
RULES
- Work on the existing app. Do only what this prompt asks. Do not start the next step.
- Everything must be our own work: our own name, texts, icons, layout and code. Do not copy the name, logo, texts, images or code of any other website.
- Use real data only. Never show sample, random or made-up trades or results. If data is missing, say so on screen.
- READ ONLY. Never write code that places, changes or cancels an exchange order, or moves money. Keep signal_approved: false and execution_enabled: false.
- API keys must never appear in the browser, the page code, logs, error messages, API responses, GitHub or this chat. Never ask me to paste a key in this chat.
- Do not delete anything in the data/ folder or in Firestore. Do not push to GitHub. I will do that myself.
- Before using an exchange endpoint, open its official documentation and use the field names written there. Tell me which ones you could not confirm.
- When finished, run tsc --noEmit, the production build and npm test. Report exact numbers, the changed files, and anything not done or not verified. If a test fails, give its name and error.

TASK: Add a "Reports" page (#/reports) for my imported trades. All calculations go in one tested file, server/engines/journalStats.ts. Shared filters at the top: period, coin, direction, tag.

Tabs:
1. Overview: net result, win rate, average win, average loss, profit factor, average result per trade, largest drawdown, cumulative result chart, comparison with the previous period.
2. Calendar: result for each day. Clicking a day lists its trades.
3. Time: result by hour and weekday as a heatmap, and by Asia / Europe / US session. Use the user's timezone.
4. Coins and direction: result by coin, LONG vs SHORT, tag and strategy.
5. Entry and exit: average best move, share of profit kept, trades that were in profit but closed in loss, price in the 24 hours after exit.
6. Risk: trades with and without a stop, result by leverage and by position size.
7. Behaviour: result after 1, 2 and 3 losses in a row, trades opened within 30 minutes after a loss, trades per day.
8. Costs: result before costs, fees, funding, net result.

Rules for honesty:
- Every number shows how many trades it is based on. Below 30 trades show "Too few trades to judge".
- Opening and closing fees, and funding, are always included in "net result". The parts must add up exactly to the total; test this.
- Clicking any group opens the Journal with that filter.
- A question mark next to each metric explains it in one simple sentence.
Also add a small "My trading" card to Home: this month's net result, win rate and the biggest cost.
````

---

### Prompt J4: Automatic insights + నా rules

నా తప్పులు ఏంటో, వాటి ఖర్చు ఎంతో చెబుతుంది.

````text
RULES
- Work on the existing app. Do only what this prompt asks. Do not start the next step.
- Everything must be our own work: our own name, texts, icons, layout and code. Do not copy the name, logo, texts, images or code of any other website.
- Use real data only. Never show sample, random or made-up trades or results. If data is missing, say so on screen.
- READ ONLY. Never write code that places, changes or cancels an exchange order, or moves money. Keep signal_approved: false and execution_enabled: false.
- API keys must never appear in the browser, the page code, logs, error messages, API responses, GitHub or this chat. Never ask me to paste a key in this chat.
- Do not delete anything in the data/ folder or in Firestore. Do not push to GitHub. I will do that myself.
- Before using an exchange endpoint, open its official documentation and use the field names written there. Tell me which ones you could not confirm.
- When finished, run tsc --noEmit, the production build and npm test. Report exact numbers, the changed files, and anything not done or not verified. If a test fails, give its name and error.

TASK: Add automatic insights and personal rules to Reports.

1. Insights tab with three groups: "Costs you money", "Works for you", "Not enough data". Start with these 12 checks: night hours, worst weekday, trades without a stop, trading soon after a loss, results after 3 losses in a row, very high leverage, unusually large positions, worst coin, best coin, LONG vs SHORT, closing winners early, fees and funding as a share of profit.
2. Each insight says in simple words: what happened, how many trades, how much it cost or earned, and one thing to try. It has a "Show trades" link.
3. Do not create false patterns. A check needs at least 30 trades in the group, and must point the same way in both the older half and the newer half of the trades. Otherwise put it under "Not enough data".
4. My rules: no trading in chosen hours, always set a stop, pause after N losses, maximum leverage, maximum trades per day, trade only with the 1h trend. Each can be turned on or off.
5. For each rule show: how many trades broke it, their total result, and the result of trades that followed it. Add the text: "This looks at past trades. It does not guarantee future results."
6. Calculate everything with normal code. Do not use Gemini or any paid AI service.
7. Optional weekly Telegram summary, OFF by default: net result in %, rules broken, the largest insight.
````

---

### Prompt J5: What-if + Practice mode

పాత trades మీద వేరే stop / target పరీక్ష, పాత chart మీద practice.

````text
RULES
- Work on the existing app. Do only what this prompt asks. Do not start the next step.
- Everything must be our own work: our own name, texts, icons, layout and code. Do not copy the name, logo, texts, images or code of any other website.
- Use real data only. Never show sample, random or made-up trades or results. If data is missing, say so on screen.
- READ ONLY. Never write code that places, changes or cancels an exchange order, or moves money. Keep signal_approved: false and execution_enabled: false.
- API keys must never appear in the browser, the page code, logs, error messages, API responses, GitHub or this chat. Never ask me to paste a key in this chat.
- Do not delete anything in the data/ folder or in Firestore. Do not push to GitHub. I will do that myself.
- Before using an exchange endpoint, open its official documentation and use the field names written there. Tell me which ones you could not confirm.
- When finished, run tsc --noEmit, the production build and npm test. Report exact numbers, the changed files, and anything not done or not verified. If a test fails, give its name and error.

TASK: Add two tools.

A. "What if" tab in Reports. Recalculate my past trades with ONE change at a time:
   fixed target %, target at 1:2 or 1:3, tighter stop, move stop to entry after +X%, close half at the target, trailing stop, close after N hours, half size after a loss, skip chosen hours, stop for the day after N losses.
   - Compare with the real result: net result, win rate, largest drawdown, number of changed trades.
   - If one candle touches both the stop and the target, count the stop. Mark such results "approximate".
   - A trade without candle data keeps its real result and is counted separately.
   - Choose settings on the first 70% of the trades and show the result on the last 30% separately. If the last part is not better than the real result, say "Did not work on newer trades".
   - Changed exits need new fee and funding estimates. State the assumption used.

B. "Practice" button on the Chart page. Choose a coin, timeframe and a past date. Hide all later candles. Next candle, play, pause, speed. Open a pretend LONG or SHORT with size, leverage, stop and target. Show the result in % of margin.
   - Later candles must not be sent to the browser before they are shown, and indicators must use only the visible candles.
   - Clearly label everything "Practice". Never mix practice trades with the journal, signals or paper results.
````

---

### Prompt J6: Bybit, Binance, OKX

Bitget సరిగ్గా పనిచేశాకే దీన్ని వాడండి.

````text
RULES
- Work on the existing app. Do only what this prompt asks. Do not start the next step.
- Everything must be our own work: our own name, texts, icons, layout and code. Do not copy the name, logo, texts, images or code of any other website.
- Use real data only. Never show sample, random or made-up trades or results. If data is missing, say so on screen.
- READ ONLY. Never write code that places, changes or cancels an exchange order, or moves money. Keep signal_approved: false and execution_enabled: false.
- API keys must never appear in the browser, the page code, logs, error messages, API responses, GitHub or this chat. Never ask me to paste a key in this chat.
- Do not delete anything in the data/ folder or in Firestore. Do not push to GitHub. I will do that myself.
- Before using an exchange endpoint, open its official documentation and use the field names written there. Tell me which ones you could not confirm.
- When finished, run tsc --noEmit, the production build and npm test. Report exact numbers, the changed files, and anything not done or not verified. If a test fails, give its name and error.

TASK: Add Bybit, Binance USD-M and OKX to the journal. Use one shared adapter interface, so all pages keep working without changes.

1. The same safety as Bitget: GET only, a fixed list of endpoints, permission check before saving, encrypted secrets. If an exchange does not let us confirm that a key is read-only, show a clear warning and require me to tick a box.
2. Read each exchange's official documentation for history length, time window per request, paging and rate limits. Bybit closed PnL allows at most 7 days per request. Show on screen how far back each exchange's history goes.
3. Binance does not return finished positions the way Bitget does. Build them from fills: position opened from zero until back to zero, with partial closes, one-way and hedge mode, and reversal from LONG to SHORT. Test each case.
4. Some exchanges block requests from certain countries. If the server is blocked, show that exact reason. Do not use a proxy to get around it.
5. Compare the total net result for each exchange with the exchange's own figure, and show any difference.
Do one exchange at a time, and stop after each one so I can check it against my account.
````

---

## 8. తర్వాత, అవసరమైతేనే

- ఇతరులకి ఇవ్వడం: సొంత server, security check, terms, privacy policy, account delete.
- Payment, referral: నిజమైన users వచ్చాక.
- Target చేరే అవకాశం %: మన signals, RSI ideas ఫలితాలు తగినన్ని చేరాక.
- ఇతరుల trades feed: చివర్లో.

ఈ journal మీ తప్పులు చూపిస్తుంది. అది లాభం వస్తుందని హామీ ఇవ్వదు.
