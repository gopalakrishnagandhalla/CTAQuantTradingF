# CTAQuantTradingF — Professional Quant System Engineering Upgrade Report

## 1. Architecture Summary & Non-Destructive Upgrade Scope
All existing working modules, routes, Firebase integrations, Telegram chart rendering, backtesting, paper trading, and historical stores were preserved. Upgrades were implemented strictly in place:

- **Phase 2A — Independent Verifier (`server/engines/verifier.ts`)**:
  - `Extended F. Exchange Instrument Identity` now fails closed (`BLOCKED`) when `rawContract` is missing, and validates `quoteCurrency === 'USDT'`, `settlementCurrency === 'USDT'`, `contractType === 'PERPETUAL'`, `active`, `verified`, `exchange`/`exchangeSymbol` match, `tickSize > 0`, `quantityStep > 0`, `minOrderQty > 0`, and positive `minNotional` when present.
  - `Extended G. Data Freshness Recency` no longer reports `UNAVAILABLE` order-book freshness as `PASS`.
  - Added `requireRawSnapshots` (`Extended I. Mandatory Raw Snapshot Evidence`) and enabled it in both `analyzer.ts` and `signalPipeline.ts`.
- **Phase 2B — Risk Geometry Engine (`server/engines/riskGeometryEngine.ts`)**:
  - Strict finite/positive input validation in `computePositionSizing`.
  - Optional enforcement of `maxLeverage`, `availableMarginUsdt`, fees/spread/slippage budget inclusion, estimated isolated liquidation buffer vs stop-loss, exchange `contractMultiplier` and `quantityStep` floor rounding, `minOrderQty`/`maxOrderQty`/`minNotional`, and safe cap resizing (`autoResizeToCaps`).
  - Portfolio exposure now enforces gross notional caps (`maxGrossNotionalPct`), BTC/ETH correlated cluster risk (`maxClusterRiskPct`), same-direction major position count (`maxCorrelatedPositions`), and returns `recommendedResizeFactor`.
- **Phase 2C — Backtesting Realism (`server/engines/backtest.ts`)**:
  - Adverse slippage and optional linear market impact (`marketImpactBpsPer100k`) now apply on entry, stop exits, **target exits**, and **forced EOF exits**.
  - Conservative gap-through stop fill (`Math.min(stopPrice, bar.open)` for LONG, `Math.max(stopPrice, bar.open)` for SHORT) with `gapThroughStopCount`.
  - Volatility-scaled variable spreads (`volatilitySpreadScale`), historical funding-rate series lookup (`historicalFundingRates`), exchange contract execution constraints (`lotSize`, `minQty`, `minNotional`, `contractMultiplier`, `maxLeverage`), minimum walk-forward training trades (`minTrainTrades`), untouched final holdout reservation (`holdoutRatio`), and cost-adjusted expectancy metrics (`totalExecutionCostsUsdt`, `executionCostRatioPct`, `costAdjustedExpectancyUsdt`, `costAdjustedExpectancyR`).
- **Phase 3 — Stop-Loss Failure Analysis (`server/engines/slFailureAnalysisEngine.ts`)**:
  - Classifies stop-loss signals across all 8 evidence-based categories (`TIGHT_STOP_DISTANCE`, `LIQUIDITY_SWEEP`, `INCORRECT_MARKET_STRUCTURE`, `LATE_ENTRY`, `WRONG_MARKET_REGIME`, `VOLATILITY_SHOCK`, `EXECUTION_COST`, `MARKET_DATA_ISSUE`).
  - Computes stop distance in ATR, MAE/MFE in R, stop-out frequency, net expectancy by category, and coin/exchange/timeframe/regime breakdowns.
  - Explicitly enforces `autoWidenStopsApplied: false` and `requiresOutOfSampleEvidence: true`.
- **Phase 4 — Realtime & Execution Reliability**:
  - `server/providers/streamManager.ts`: Rate-limited rotating REST fallback queue covers **all** subscribed assets instead of slicing only the first 6; added per-asset freshness and exchange-timestamp lag telemetry (`assetHealth`, `fallbackQueueCoveragePct`) plus `isAssetFeedFresh()`.
  - `server/engines/signalLifecycleMonitor.ts`: Bounded concurrency (max 4 workers), in-cycle request deduplication, and single transient error retry.
  - `server/engines/executionSimulator.ts`: Pure exchange-specific simulated order constraint & L2 VWAP fill validator (`execution_enabled: false`, `signal_approved: false`).
- **Phase 5 — Security & Persistence Hardening**:
  - `server/middleware/auth.ts`: Removed implicit first-login `ADMIN` promotion. Only explicit `ADMIN_EMAILS` or Firebase custom claims (`admin: true` / `role: 'ADMIN'`) grant `ADMIN`.
  - `server/realtime/wsHub.ts` & `POST /api/ws/ticket`: All `/ws` upgrades now require either a single-use 30-second ticket issued to an authenticated Firebase user or a verified Bearer token; unauthenticated upgrades fail with `401` and log `AUTH_REJECTED`.
  - `server/providers/http.ts`: Enforced 5 MiB maximum response size cap (`Content-Length` + actual UTF-8 byte length) prior to JSON parsing.
  - `server/storage/fileMutex.ts`: Added `readJsonFileSafe` to quarantine corrupt JSON files (`<file>.corrupt.<ts>.bak`) and expose warnings via `GET /api/system/feed-health` instead of silently overwriting historical data; wired into `signalPublicationStore.ts` and `researchStore.ts`.
- **Phase 6 — Modular Strategies & Meta-Strategy Selector (`server/engines/strategies/`)**:
  - Independently testable `trendContinuation.ts`, `liquiditySweepReversal.ts`, `breakoutRetest.ts`, `meanReversion.ts`, and `metaStrategySelector.ts` (selects strictly by historical out-of-sample expectancy and minimum trade sample size — zero unsupported confidence claims).
- **Phase 7 — Dashboard Analytics & Verified Regression Suite**:
  - `src/pages/SystemStatusPage.tsx`: Added **Live Feed Quality (Per-Asset)** card displaying rotating REST fallback queue coverage %, per-asset transport/freshness/age/lag/spread telemetry, and any quarantined corrupt-storage file warnings.
  - `src/pages/SignalAuditPage.tsx`: Added authenticated **Stop-Loss Failure Attribution (8 Categories)** card showing stop-out frequency, average stop distance in ATR, net expectancy in R, category share, and explicit non-auto-widen out-of-sample guardrails.
  - Executed `npm test`: **152/152 passed** (0 failed, 0 skipped, including `phase2Correctness.test.ts`, `slFailureAnalysis.test.ts`, `strategiesAndMeta.test.ts`, `realtimeWs.test.ts`, and `reliabilityAndSecurity.test.ts`).


## 2. Safety Locks
Every new and updated endpoint, engine, simulator, and report permanently preserves:
- `signal_approved: false`
- `execution_enabled: false`
- No live order placement or private exchange API key usage.

## 3. PostgreSQL & Multi-Instance Deployment Evaluation
The current deployment uses single-container atomic JSON files with `O_EXCL` file locking (`fileMutex.ts`) paired with Firebase Auth and user-scoped Firestore cloud sync. That is suitable for single-instance Starter/research deployments, **not** multi-replica horizontal scaling.

For production multi-instance 24/7 operation:
1. Migrate server-side signal history, audit logs, paper trades, and worker lease locks to hosted **PostgreSQL** (Cloud SQL) using advisory locks or `SELECT ... FOR UPDATE SKIP LOCKED` for distributed scan-worker coordination.
2. Replace in-memory single-use WS ticket maps with Redis / shared Postgres table TTL rows.
3. Configure `ADMIN_EMAILS` explicitly in server environment variables (or assign Firebase custom claims server-side) and run Firebase Emulator rules tests in CI prior to rule deployment.

## 4. Known Limitations
- Container runtime disk is ephemeral; cloud sync/Firestore backup remains essential until PostgreSQL persistence is provisioned.
- Exchange WebSockets/REST endpoints may rate-limit or geo-restrict cloud egress IPs; fallback polling handles degraded connectivity best-effort without fabricating prices.
- Historical OHLCV backtests cannot observe true intra-bar tick ordering (same-bar collisions remain conservatively flagged `AMBIGUOUS` or stop-first) and exclude delisted contracts (survivorship bias).
- Passing unit/integration tests validates software determinism only — it does **not** prove live trading profitability or production uptime.

## 5. RSI Pullback Strategy Conditions & Config Migration
Condition 6 (`id: 'rsi_momentum'`, renamed `'RSI 14 Pullback Trigger'`) was upgraded across the strategy engine, Entry Precision, Confluence, Settings UI, and Analysis Lab to enforce strict one-sided pullback thresholds while keeping all 9 other mandatory conditions, `RETEST_PREFERRED` mode, `minConfluenceFactors: 4`, and `signal_approved: false` / `execution_enabled: false` locks unchanged:

- **LONG**: `rsi14 !== null && Number.isFinite(rsi14) && rsi14 < rsiLongMaxExclusive` (default `45`; `44.99` passes; `45.00` fails; `null`/`NaN`/non-finite returns `BLOCKED`).
- **SHORT**: `rsi14 !== null && Number.isFinite(rsi14) && rsi14 > rsiShortMinExclusive` (default `55`; `55.01` passes; `55.00` fails; `null`/`NaN`/non-finite returns `BLOCKED`).
- **Confluence Pullback Methodology (`server/engines/confluence.ts`)**: RSI (14) is evaluated as a direction-specific pullback trigger rather than conventional directional momentum:
  - `rsi < longMax` → `BULLISH` (supports LONG pullback, conflicts SHORT)
  - `rsi > shortMin` → `BEARISH` (supports SHORT pullback, conflicts LONG)
  - `longMax <= rsi <= shortMin` → `NEUTRAL` (neither aligned nor conflicting)
  - `null` / non-finite → `UNAVAILABLE` (never counted toward alignment)
  Non-RSI factors (trend, swing structure, MACD, ADX, relative volume) still enforce real directional conflicts identically.
- **Entry Precision Alignment (`server/engines/entryPrecision.ts`)**: Uses the exact same strict inequality and fail-closed `BLOCKED` semantics as `signalStrategy.ts`.
- **Legacy Config Migration (`server/storage/signalConfigStore.ts`)**: Legacy keys `rsiMinLong`, `rsiMaxLong`, `rsiMinShort`, and `rsiMaxShort` are ignored on load (falling back safely to `rsiLongMaxExclusive: 45` and `rsiShortMinExclusive: 55`) and automatically stripped when saving updated configurations (`configVersion` incremented, `configHash` recomputed). Both thresholds must be finite numbers strictly between `0` and `100`.
- **Empirical Selectivity Note**: Requiring Wilder `RSI(14) < 45` (LONG) / `> 55` (SHORT) simultaneously with `EMA20 > EMA50`, positive `EMA20` slope, `MACD Histogram > 0`, and `+DI > -DI` is intentionally highly selective and rarely co-occurs in trending OHLCV series; live signal frequency may drop substantially unless thresholds are tuned via Settings.

