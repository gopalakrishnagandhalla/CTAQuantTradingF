# PHASE 4 — Independent Integration, Execution-Safety & Quant Validation Audit

**Project:** CTAQuantTradingF  
**Audit Date:** 2026-12-21  
**Safety Locks:** `signal_approved: false` | `execution_enabled: false` (verified globally; live trading strictly disabled)

---

## A. Executive Summary

This Phase 4 independent audit inspected the actual codebase (not prior reports), reproduced and fixed **6 confirmed P1/P2 defects** with minimal surgical changes and regression tests, ran the full automated suite (**220/220 passed**, `tsc --noEmit` exit `0`, `vite build` exit `0`), and executed a **read-only real-data chronological In-Sample / Out-of-Sample validation** across 5 Binance USDT-M perpetuals (`BTCUSDT`, `ETHUSDT`, `SOLUSDT`, `XRPUSDT`, `BNBUSDT`, `1h`, 999 closed bars/symbol).

**Core Verdict:**
- **Software & safety locks** pass unit/integration checks with zero live order-execution code paths found in `server/` or `src/`.
- **Saved runtime configuration** (`data/auto-signal-config.json`, `v5`, hash `46052535b2a1`, `profile: "BOTH"`, `maxAssetsPerScan: 12`, `executionEnabled: false`, `signalApprovedDefault: false`) remains **completely unmutated**.
- **Quantitative evidence is NOT sufficient for live trading**: every strategy that was positive in-sample (`TREND_CONTINUATION`, `BREAKOUT_RETEST`, `COORDINATED_ALL`) turned **negative out-of-sample** (`-0.132R` to `-0.264R` mean OOS return per trade) over the ~41.6-day Binance `1h` window, with wide 95% bootstrap confidence intervals spanning zero. Historical funding/spread/L2 archives do not exist on disk yet (`data/historical/` is absent).

---

## B. Repository, Environment & Scope Verification

- **Git Metadata:** `.git` directory is **not present** in `/app/applet` (`fatal: not a git repository`). Exact commit SHA / branch cannot be verified locally inside this container; no Git history mutations (commit/push/reset) were performed.
- **Safety Keyword Audit (`server/` & `src/`):** Exhaustive grep for `createOrder|placeOrder|submitOrder|futuresOrder|newOrder|cancelOrder|execution_enabled\s*:\s*true|signal_approved\s*:\s*true|executionEnabled\s*:\s*true` returned **0 matches**.
- **Data Integrity Check:** `data/` contains `auto-signal-config.json`, `published-signals.json`, `signal-notifications.json`, and `worker-state.json`. `data/historical/` **does not exist**. No records, credentials, `.env`, or saved configuration files were altered.

---

## C. Actual Integration & Execution Dependency Map

1. **Live Automated Pipeline (`server/engines/signalPipeline.ts`)**
   - `selectFairThreeProfileQueue()` -> fetches OHLCV (240 bars) + venue snapshots -> `evaluateCandidatePipelineFromSnapshot()`:
     - Stage 1: `validateMarketDataQuality()` (closed bars >= 60)
     - Stage 2: `runTechnicalAnalysis()`, `analyzeMarketStructure()`, `evaluateMarketRegime()`, `evaluateHierarchicalMarketRegime()`, `evaluateMtfConfirmation()`, `evaluateConfluence()`
     - Stage 3: `evaluateSignalStrategy()` (legacy 10-rule engine, **still owns `resolvedDirection` in default `LEGACY` mode**) AND `coordinateStrategies()` (attached to result; **Phase 4 fix:** `AMBIGUOUS_CONFLICT` now always blocks `allMandatoryPassed`, and opt-in `strategyMode: 'COORDINATED'` makes the coordinator authoritative)
     - Stage 4: `rankBestExecutionVenue()` -> `evaluateLiquidityAndSlippage()`, `analyzeLiquidityIntelligence()`, `evaluateFundingConfirmation()`
     - Stage 5: `buildResearchSetup()`, `evaluatePortfolioCorrelation()`, `computeBtcDependency()`, `evaluateReversalIntelligence()`, `buildMultiTargetRiskPlan()` (`computePositionSizing()`), `evaluateEntryPrecision()`, `detectEarlySetupLayer()`
     - Stage 6: `runIndependentResearchVerification()` (13 checks, recomputed from raw snapshots)
2. **Unified Snapshot Evaluator (`server/engines/unifiedEvaluator.ts`)**
   - Accepts frozen `MarketSnapshot`, causally filters `lowerCandles` / `higherCandles` (`isClosed && closeTime <= latestClosedBarTime`), calls `coordinateStrategies()` and `computePositionSizing()`, explicitly records `dataCompleteness` and `missingFields`.
3. **Historical Backtest Engine (`server/engines/backtest.ts`)**
   - Supports `LEGACY_RESEARCH_SETUP`, `UNIFIED_LIVE_STRATEGY`, and `COORDINATED_STRATEGIES` (delegates directly to `evaluateMarketSnapshot()`).
   - Sizes trades using `computePositionSizing()` with `fundingReserveBps: 0` so realized interval funding is never double-counted.
4. **Exchange Providers (`server/providers/{binance,okx,bybit,bitget}.ts`)**
   - Binance & Bybit: `quantityUnit: 'BASE'`, `contractMultiplier: base ? 1 : null`.
   - OKX: `quantityUnit: 'CONTRACT'`, `contractMultiplier: ctVal * ctMult` only when `ctVal > 0 && ctMult > 0 && ctValCcy === baseFromUly`, else `verified: false`, `quantityNormalized: false`.
   - Binance `premiumIndex` honestly leaves `fundingIntervalHours: null`; Bybit parses `fundingIntervalHour`; OKX derives interval from `nextFundingTime - fundingTime`.

---

## D. Findings Table (Severity P0–P3)

| ID | Severity | Location | Finding | Status |
|---|---|---|---|---|
| F1 | **P1** | `server/engines/signalPipeline.ts` | Dual-gating bypass: `coordinateStrategies()` output was advisory only; `AMBIGUOUS_CONFLICT` did not block `allMandatoryPassed`. Legacy `evaluateSignalStrategy()` still controlled qualification by default. | **Fixed** (conflict always blocks; opt-in `strategyMode: 'COORDINATED'` added while preserving legacy test contracts) |
| F2 | **P1** | `server/engines/strategies/strategyCoordinator.ts` | Unsupported hard-coded `STRATEGY_SELECTION_PRIORITY` ranked `LIQUIDITY_SWEEP_REVERSAL: 1` above `TREND_CONTINUATION: 4` and silently picked winners with zero OOS evidence. | **Fixed** (defaults to `FAIL_CLOSED_WITHOUT_OOS` -> `UNCONFIRMED` / `AMBIGUOUS_MULTI_STRATEGY_NO_OOS`; legacy priority marked `@deprecated` opt-in only) |
| F3 | **P1** | `server/engines/strategies/metaStrategySelector.ts` | `oosNetExpectancyR === null || oosNetExpectancyR <= 0` let `NaN` and `Infinity` bypass validation (`NaN <= 0` is `false`). | **Fixed** (`!Number.isFinite(oosNetExpectancyR)` check added) |
| F4 | **P1** | `server/engines/riskGeometryEngine.ts` | Passing an explicit `contract` with invalid/null/zero/`NaN` `contractMultiplier` silently defaulted to `1` (risking 10x–100x contract sizing error on OKX-style instruments). | **Fixed** (fails closed `BLOCKED` on invalid explicit `contractMultiplier` or when `requireVerifiedContractMetadata: true`) |
| F5 | **P2** | `server/engines/backtest.ts` | `T1`/`T2` prices used `config.riskRewardRatio` instead of actual `targetPrice` R:R (`effectiveTargetRr`), causing inverted ladders (`T2` beyond `T3`) when a strategy's structural target was closer than config RR; invalid `contractConstraints.contractMultiplier` silently defaulted to `1`. | **Fixed** (`effectiveTargetRr` drives monotonic `T1 < T2 < T3` / `T1 > T2 > T3`; invalid `contractMultiplier` returns `BLOCKED`) |
| F6 | **P2** | `server/engines/unifiedEvaluator.ts` | `provisionalDir` only checked `STRONG_BULLISH_TREND`/`STRONG_BEARISH_TREND`, skipping MTF context in other directional regimes. | **Fixed** (derives from `allowedDirections` or `technical?.trend.directionalBias`) |
| F7 | **P2** | `server/engines/historicalCollector.ts` | Single-shot `fetch()` with no retry/backoff on transient HTTP 429/5xx/network errors and no `FAILED` retrieval quality entries for failed endpoints. | **Fixed** (`fetchWithRetry` bounded exponential backoff + `FAILED` quality logging) |
| F8 | **P3** | `server/storage/historicalStore.ts` | Corrupt JSON files in `loadHistoricalDataset()` / `listHistoricalDatasets()` return `null` / skip silently without logging to `corruptStorageWarnings`. | **Open (documented)** |
| F9 | **P3** | `server/engines/backtest.ts` | Funding is charged on elapsed 8h bar count rather than exact UTC `00:00/08:00/16:00` settlement timestamps, and favorable funding receipts are zeroed (`Math.max(0, signedRateBps)` — conservative). | **Open (documented)** |
| F10 | **P3** | `server/storage/signalConfigStore.ts` / `data/auto-signal-config.json` | Live config remains `profile: "BOTH"`, `maxAssetsPerScan: 12`, quotas `5/7/6` (sum `18`), so `MID_CAP` is inactive and quota sum > max. | **Intentional (read-only migration preview only; NOT auto-applied)** |
| F11 | **P3** | `server/engines/signalPipeline.ts` | `selectFairThreeProfileQueue()` enforces a minimum fairness floor of 1 slot per non-empty queue even when that profile's quota is `0` (`Math.max(quotaByKey[k], 1)`). | **Documented (anti-starvation floor behavior verified by test)** |

---

## E. Strategy-by-Strategy Logic Audit

- **`TREND_CONTINUATION` (Strategy A):** EMA20/50/(200), EMA slope, ADX, EMA20 value zone, continuation close, established structure, HTF compatibility. `rsiPolicy.mode = "NOT_REQUIRED"`. Coherent.
- **`BREAKOUT_RETEST` (Strategy B):** BOS, closed-candle break + retest hold, relVol, MACD histogram. `rsiPolicy.mode = "NOT_REQUIRED"`. Coherent.
- **`PULLBACK` (Strategy C):** Owns pullback RSI (`LONG < 45`, `SHORT > 55`), EMA20–50 value area, stabilization candle. Coherent, but produces `0` signals in trending sample because strict counter-momentum RSI gates rarely coincide with strong trend moves.
- **`LIQUIDITY_SWEEP_REVERSAL` (Strategy D):** Sweep + reclaim + CHOCH/BOS + 3-stage `ReversalIntelligenceResult` (blocks Stage 1 `REVERSAL_WARNING`). Shows severe directional skew (`31L/2S` OOS) and persistent negative PnL in both IS and OOS.
- **`MEAN_REVERSION` (Strategy E):** Strictly disabled outside `SIDEWAYS_RANGE` / `LOW_VOLATILITY`; BB extremes + RSI `<= 35` / `>= 65`. Produced `0` signals in tested window.
- **`strategyCoordinator.ts`:** Independently evaluates A–E, fails closed on `LONG` vs `SHORT` conflict (`AMBIGUOUS_CONFLICT`), suppresses duplicate `eventDedupeKey`, and (after Phase 4 fix) fails closed as `UNCONFIRMED` / `AMBIGUOUS_MULTI_STRATEGY_NO_OOS` when 2+ same-direction strategies qualify without validated OOS expectancy.

---

## F. Risk Geometry & Cost-Aware Sizing Formulas

In `server/engines/riskGeometryEngine.ts`:
- `priceRiskFraction = |entry - stop| / entry`
- `roundTripCostFraction = (feeBpsPerSide * 2 + spreadBps + slippageBps * 2 + fundingReserveBps) / 10_000`
- `rawPositionUsdt = targetRiskAmountUsdt / (priceRiskFraction + roundTripCostFraction)`
- `recommendedBaseQty = floorToStep(rawPositionUsdt / (entry * contractMultiplier), quantityStep)`
- Explicit outputs distinguish `contractQty`, `baseUnitQty` (`contractQty * contractMultiplier`), `quoteNotionalUsdt`, `quantityUnitLabel` (`'CONTRACTS'` vs `'BASE_UNITS'`), `fundingReserveBps`, and `fundingReserveUsdt`.
- **No double-counting with backtest:** `backtest.ts` passes `fundingReserveBps: 0` into `computePositionSizing()` and charges realized 8h interval funding separately during holding bars.
- **Stop-risk guarantee:** Total estimated stop loss (`estimatedPriceLossUsdt + estimatedExecutionCostUsdt`) never exceeds `targetRiskAmountUsdt` absent gap-through slippage past the stop price (which is tracked via `gapThroughStopCount`).
- **Contract-multiplier safety:** Invalid explicit `contractMultiplier` (`null`, `0`, `<0`, `NaN`, `Infinity`) now returns `sizingStatus: 'BLOCKED'`.

---

## G. Backtest Engine Audit

- **No look-ahead:** Signal evaluation strictly receives `candles.slice(0, i + 1)` and causally filtered HTF/LTF (`isClosed && closeTime <= currentCloseTime`). Entries fill at `candles[i + 1].open` with half-spread, slippage, and market impact.
- **Intrabar conflict:** Conservative stop-before-target resolution; ambiguous bars flagged via `intrabarAmbiguous`.
- **Gap-through stop:** Long uses `Math.min(stopPrice, bar.open)`, Short uses `Math.max(stopPrice, bar.open)`, counted in `gapThroughStopCount`.
- **Partial exits (T1/T2/T3):** **Fixed in Phase 4** to derive `t1Rr`/`t2Rr` from actual `effectiveTargetRr` so target ordering is strictly monotonic regardless of `config.riskRewardRatio`.
- **Walk-forward:** Expanding-window IS parameter selection (`selectBestTrainRr`) with optional untouched final holdout (`holdoutRatio`).
- **Known approximations:** Elapsed 8h bars vs UTC settlement timestamps; favorable funding credits ignored (`Math.max(0, signedRateBps)` — conservative); survivorship bias disclosed (`delistedContractsIncluded: false`).

---

## H. Real-Data Chronological IS/OOS & Bootstrap Validation

**Dataset:** Binance USD-M Futures public REST `1h` closed candles fetched in-memory (no writes to `data/`).  
**Window:** `2026-11-10T04:00:00.000Z` -> `2026-12-21T18:59:59.999Z` (`999` closed bars/symbol across `BTCUSDT`, `ETHUSDT`, `SOLUSDT`, `XRPUSDT`, `BNBUSDT`).  
**Split:** Chronological `70%` In-Sample / `30%` Out-of-Sample (`COORDINATED_STRATEGIES`, Phase 4 `FAIL_CLOSED_WITHOUT_OOS` default, `useCostAwareSizing: true`, `riskPerTradePct: 1%`, `initialCapitalUsdt: $10,000`/symbol).  
**Data Completeness:** `PARTIAL_HISTORICAL_OHLCV_ONLY` (no archived historical L2 order books or per-bar historical funding rates).

### Base Costs (`5 bps` fee/side, `2 bps` spread, `1 bps` slippage, `1 bps`/8h funding)

| Strategy | IS `n` | IS WR | IS Net PnL | IS Costs | OOS `n` (L/S) | OOS WR | OOS PF | OOS Net PnL | OOS Costs | OOS Mean R | OOS 95% Bootstrap CI (R) | Evidence Label |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---|
| `TREND_CONTINUATION` | 44 | 52.3% | +$720.73 | $287.28 | 16 (3/13) | 43.8% | 0.745 | -$220.52 | $95.62 | -0.1322R | `[-0.5939, +0.3928]` | `INSUFFICIENT_EVIDENCE` |
| `BREAKOUT_RETEST` | 41 | 53.7% | +$635.89 | $317.01 | 21 (5/16) | 38.1% | 0.519 | -$528.97 | $216.88 | -0.2486R | `[-0.5913, +0.1063]` | `INSUFFICIENT_EVIDENCE` |
| `PULLBACK` | 0 | N/A | $0.00 | $0.00 | 0 (0/0) | N/A | N/A | $0.00 | $0.00 | N/A | N/A | `INSUFFICIENT_EVIDENCE` |
| `LIQUIDITY_SWEEP_REVERSAL` | 81 | 33.3% | -$2,322.51 | $1,170.19 | 33 (31/2) | 39.4% | 0.592 | -$679.79 | $469.98 | -0.2141R | `[-0.5137, +0.1012]` | `NEGATIVE_IS_AND_OOS` |
| `MEAN_REVERSION` | 0 | N/A | $0.00 | $0.00 | 0 (0/0) | N/A | N/A | $0.00 | $0.00 | N/A | N/A | `INSUFFICIENT_EVIDENCE` |
| `COORDINATED_ALL` | 99 | 51.5% | +$530.39 | $1,071.04 | 45 (27/18) | 35.6% | 0.520 | -$1,254.28 | $514.18 | -0.2640R | `[-0.5019, +0.0096]` | `NEGATIVE_OOS` |

### Stress Costs (`10 bps` fee/side, `4 bps` spread, `2 bps` slippage, `2 bps`/8h funding)
- **`TREND_CONTINUATION`:** IS `n=44`, WR `52.3%`, Net PnL `+$465.05`, Costs `$527.60` | **OOS `n=16` (3L/13S)**, WR `43.8%`, PF `0.667`, Net PnL **`-$288.50`**, Costs `$177.62`, Mean R **`-0.1757R`**, 95% CI **`[-0.6150, +0.3177]`**.
- *(Note: stress-cost loop hit the 6-minute remote exec-stream timeout after completing `TREND_CONTINUATION`; remaining 5 stress-cost runs were not completed in that invocation and are NOT fabricated.)*

**Key Quantitative Takeaway:** Zero strategy demonstrates positive out-of-sample expectancy. `TREND_CONTINUATION` retains the smallest drawdown/loss of the active strategies, while `LIQUIDITY_SWEEP_REVERSAL` loses money in both IS and OOS with extreme directional skew (`31L/2S` OOS).

---

## I. Historical Data Archive Inventory

- `data/historical/` **does not exist** in the current workspace (0 OHLCV files, 0 funding archives, 0 spread archives, 0 L2 order-book snapshot files, 0 contract metadata version files, 0 quality log files).
- Collector (`server/engines/historicalCollector.ts`) now supports bounded retry/backoff on HTTP 429/5xx/network errors and logs `FAILED` quality entries, while explicitly documenting that historical L2 order books cannot be retroactively backfilled via public REST APIs.

---

## J. Automated Verification Summary

- **`tests/phase4IntegrationAudit.test.ts` (new, 8 tests, registered in `package.json`):** PASS (8/8)
- **Full `npm test` suite:** Exit `0` — **220/220 passed**, `0` failed, `0` skipped (`duration_ms: 134,201.46`)
- **`npm run lint` (`tsc --noEmit`):** Exit `0` — 0 TypeScript errors
- **`npm run build` (`vite build`):** Exit `0` — Build succeeded

---

## K. Saved Configuration Integrity

Verified unchanged in `data/auto-signal-config.json`:
- `configVersion`: `5`
- `configHash`: `"46052535b2a1"`
- `scanning.profile`: `"BOTH"` (NOT migrated to `"ALL"`)
- `scanning.maxAssetsPerScan`: `12` (NOT raised to `18`)
- `scanning.profileQuotas`: `{ major: 5, midCap: 7, microCap: 6 }`
- `executionEnabled`: `false`
- `signalApprovedDefault`: `false`

---

## L. Execution-Safety Verification

- No live order placement routes or SDK calls (`createOrder`, `placeOrder`, `submitOrder`, `futuresOrder`, `newOrder`, `cancelOrder`) exist anywhere in `server/` or `src/`.
- No code sets `signal_approved: true` or `execution_enabled: true`.
- API endpoints enforce strict input validation (`validateExchange`, `validateSymbol`, `validateTimeframe`, bounded numeric parsing), role middleware (`requireOperator` / `requireAdmin`), prototype-key stripping (`stripUnsafeObjectKeys`), and scoped rate limiters.

---

## M. Unresolved Issues & Recommended Next Steps (Research-Only)

1. **Multi-month historical archive collection** (6–12+ months of OHLCV + funding + forward L2 snapshots across bull/bear/range regimes) is required before any strategy can reach statistically credible OOS sample size (`n >= 100+` per strategy/regime).
2. **Audit `LIQUIDITY_SWEEP_REVERSAL`** directional skew (`31L/2S` OOS) and persistent negative expectancy before keeping it active in research evaluations.
3. **Complete stress-cost validation** across all 6 strategy modes once local historical archives are populated (avoids live REST latency / exec-stream timeouts).
4. **Add `readJsonFileSafe` corrupt-backup handling** to `historicalStore.ts` (`loadHistoricalDataset` / `listHistoricalDatasets`).
5. **Exact UTC 8h funding boundary simulation** in `backtest.ts` once historical funding timestamp archives exist on disk.
6. **Optional user-approved config migration** (`BOTH` -> `ALL`, `maxAssetsPerScan: 12` -> `18`) only if the operator explicitly confirms via UI/config review; not auto-applied here.

---

## N. Independent Readiness Ratings (Separated — Never Merged)

| Dimension | Rating | Basis |
|---|---|---|
| 1. Software Engineering Correctness | **PASS_WITH_CAVEATS** | 220/220 tests pass, `tsc --noEmit` 0 errors, `vite build` clean; 6 reproducible P1/P2 defects fixed |
| 2. Execution Safety & Locks | **PASS** | Zero order-execution code; `signal_approved: false` & `execution_enabled: false` verified everywhere |
| 3. Saved Configuration Integrity | **PASS** | `auto-signal-config.json` v5 (`46052535b2a1`) completely untouched |
| 4. Historical Data Completeness | **FAIL (INCOMPLETE)** | `data/historical/` absent; no archived OHLCV/funding/spread/L2 datasets on disk |
| 5. Strategy Logic Coherence | **PASS_WITH_CAVEATS** | Strategies decoupled; default multi-strategy without OOS now fails closed; `LIQUIDITY_SWEEP_REVERSAL` exhibits severe LONG skew |
| 6. Backtest Realism | **PASS_WITH_CAVEATS** | Causal slicing, cost-aware sizing, gap-through stops, monotonic target ladders fixed; elapsed-bar funding & ignored favorable credits remain conservative approximations |
| 7. Statistical OOS Evidence | **FAIL (INSUFFICIENT / NEGATIVE)** | All active strategies negative OOS (`-0.132R` to `-0.264R`); 95% bootstrap CIs span zero |
| 8. Paper-Trading Research Readiness | **READY_WITH_CAUTION** | Safe for read-only / paper-ledger data collection and forward validation with live execution off |
| 9. Live Trading / Real-Money Readiness | **NO (BLOCKED)** | Must remain strictly disabled until multi-regime OOS expectancy is statistically positive net of stress costs |
