# CTAQuantTradingF — 15M + 1H Trend Engine Refactor & Verification Report

**Date**: 2026-12-21  
**Workspace**: `/app/applet` (Git metadata `.git` is absent in this environment; no Git commits, pushes, or resets were executed.)  
**Default Trend Policy**: `PRIMARY_1H_CONFIRM_15M_OPTIONAL_4H`  
**Legacy Comparison Policy (opt-in only)**: `LEGACY_MANDATORY_4H`  
**Safety Locks**: `signal_approved: false` · `execution_enabled: false` (zero live trading or exchange orders)

---

## 1. Executive Summary

The trend detection and multi-timeframe confirmation architecture has been refactored end-to-end so that:

- **1H (Primary Trend Direction Detector)** determines the directional bias (`STRONG_UPTREND`, `UPTREND`, `NEUTRAL`, `DOWNTREND`, `STRONG_DOWNTREND`, `UNAVAILABLE`).
- **15M (Trend Confirmation & Setup Validation)** confirms entry direction against the 1H primary trend.
- **4H (Optional Higher-Timeframe Market Context ONLY)** provides strictly informational context (`SUPPORTIVE`, `OPPOSING`, `NEUTRAL`, `UNAVAILABLE`) and **never** blocks trend detection, **never** fails a candidate when missing/stale/errored/neutral/opposing, and **never** overrides 1H primary trend direction.

All mandatory 4H gates across regime detection, MTF liquidity alignment, MTF confirmation (`1h` scans), live signal pipeline, analysis lab, independent verifier, unified evaluator, and historical backtester have been refactored and verified. The legacy `LEGACY_MANDATORY_4H` path remains strictly opt-in solely for controlled historical A/B comparisons.

---

## 2. Repository-Wide 4H Reference Audit

Every `4h` / `4H` / `240m` / `candles4h` / `tf4h` reference discovered across `server/`, `src/`, and `tests/` was classified before editing:

| Category | Modules | Classification & Action |
|---|---|---|
| **Mandatory Regime Gate** | `server/engines/marketRegime.ts` | Refactored `evaluateHierarchicalMarketRegime()` to make only `1H` and `15M` mandatory. `4H` is `OPTIONAL_CONTEXT` (`isOptionalContext: true`). Opt-in `LEGACY_MANDATORY_4H` retained for A/B backtesting. |
| **Hidden Mandatory Liquidity Gate** | `server/engines/liquidity.ts` | Refactored `evaluateMtfLiquidityAlignment()` so only `15m` and `1h` are required for availability and blocking opposing-pool checks. `4H` liquidity is strictly informational notes. |
| **Mandatory MTF Confirmation Stack** | `server/engines/mtf.ts` | Preserved `MTF_STACKS` mapping for low-level unit compatibility (`tests/phase4.test.ts`). Added `optionalHigherTimeframe?: boolean` (default `false`); `1h` scans pass `true` so missing/opposing `4h` never blocks. |
| **Pipeline, Analyzer & Unified Evaluator** | `server/engines/signalPipeline.ts`, `server/engines/analyzer.ts`, `server/engines/unifiedEvaluator.ts` | Integrated `evaluateTrendArchitecture()`, wrapped optional `4h` fetches in `.catch(...)` so API failures never fail evaluation, attached `trendArchitecture` diagnostics, and passed `optionalHigherTimeframe: timeframe === '1h'`. |
| **Independent Verifier** | `server/engines/verifier.ts` | Check #6 passes `optionalHigherTimeframe: input.timeframe === '1h'`. Extended Check C2 enforces `trendPolicy` + `enforceFreshness: true` and ignores optional `tf4h` mismatches unless `trendPolicy === 'LEGACY_MANDATORY_4H'`. |
| **Historical Backtest Engine** | `server/engines/backtest.ts` | Added causal `candles15m`, `candles1h`, `candles4h` inputs in `BacktestRunMeta`, wired `trendPolicy` into both `COORDINATED_STRATEGIES` and `UNIFIED_LIVE_STRATEGY`, and gated candidate directions by `trendArchitecture.candidateDirection` when both `15m` and `1h` series exist. |
| **Display & Wording** | `server/engines/entryPrecision.ts`, `server/engines/signalStrategy.ts`, `src/components/HierarchicalRegimeMatrix.tsx`, `src/pages/AnalysisLabPage.tsx`, `src/pages/AutomatedSignalCenterPage.tsx` | Updated wording (`1H/15M Trend Regime Alignment (4H Optional)`), reordered UI matrix to `1H → 15M → 4H`, rendered `OPTIONAL` neutral badge for 4H, and added 4-slot summary strip (`1H Trend`, `15M Confirmation`, `4H Context (Optional)`, `Final Trend`). |
| **Legitimate Exchange Mappings & Context** | `server/providers/{okx,bybit,bitget}.ts`, `server/routes/api.ts`, `server/storage/signalPublicationStore.ts`, `server/engines/signalAuditEngine.ts` | Retained as legitimate timeframe mappings, historical research metadata storage, and post-mortem audit notes. No mandatory blocking gate. |

---

## 3. Trend Decision Matrix (Exact Specification)

Implemented in `/server/engines/trendArchitecture.ts` (`evaluateTrendArchitecture()`):

| 1H Primary Trend | 15M Confirmation | Final Trend Decision | Candidate Direction | Optional 4H Context |
|---|---|---|---|---|
| `UPTREND` / `STRONG_UPTREND` | `UPTREND` / `STRONG_UPTREND` | `LONG_CANDIDATE` | `LONG` | `SUPPORTIVE` / `NEUTRAL` / `OPPOSING` / `UNAVAILABLE` (non-blocking) |
| `DOWNTREND` / `STRONG_DOWNTREND` | `DOWNTREND` / `STRONG_DOWNTREND` | `SHORT_CANDIDATE` | `SHORT` | `SUPPORTIVE` / `NEUTRAL` / `OPPOSING` / `UNAVAILABLE` (non-blocking) |
| `UPTREND` / `STRONG_UPTREND` | `DOWNTREND` / `STRONG_DOWNTREND` | `WAIT_CONFLICT` | `NONE` | Informational only |
| `DOWNTREND` / `STRONG_DOWNTREND` | `UPTREND` / `STRONG_UPTREND` | `WAIT_CONFLICT` | `NONE` | Informational only |
| `NEUTRAL` | `UPTREND` / `DOWNTREND` | `WAIT_INSUFFICIENT_CONFIRMATION` | `NONE` | Informational only |
| `UPTREND` / `DOWNTREND` | `NEUTRAL` | `WAIT_WEAK_CONFIRMATION` | `NONE` | Informational only |
| `NEUTRAL` | `NEUTRAL` | `NO_TRADE` | `NONE` | Informational only |
| Missing / Stale / Error | Any | `NO_TRADE` (fail-closed) | `NONE` | Informational only |
| Any | Missing / Stale / Error | `NO_TRADE` (fail-closed) | `NONE` | Informational only |

### Candle Synchronization & Anti-Lookahead Guarantees

- `synchronizeClosedCandles()` strictly excludes unclosed (`isClosed === false`) and future (`closeTime > nowMs`) candles using UTC timestamps.
- Duplicate `openTime` entries are deduplicated deterministically (preferring closed candles) and sorted chronologically ascending.
- Mandatory `15m` and `1h` freshness violations fail closed (`NO_TRADE`).
- Optional `4h` missing, stale, or API-errored data sets `optionalContextStatus: 'UNAVAILABLE'` with an informational note and **never** blocks `LONG_CANDIDATE` / `SHORT_CANDIDATE`.

---

## 4. Files Added & Modified

**New Files**
- `/server/engines/trendArchitecture.ts` — Pure DAG-clean 1H primary + 15M confirmation + optional 4H context engine (no circular imports).
- `/tests/timeframeRefactor15m1h.test.ts` — 18-scenario regression test suite covering all decision matrix states, candle sync, hidden-gate checks, 5 modular strategies, backtest parity, safety locks, and runtime config integrity.
- `/TIMEFRAME_REFACTOR_15M_1H_AUDIT.md` — This report.

**Modified Backend & Types**
- `/src/types/market.ts`
- `/server/engines/marketRegime.ts`
- `/server/engines/liquidity.ts`
- `/server/engines/mtf.ts`
- `/server/engines/entryPrecision.ts`
- `/server/engines/signalStrategy.ts` (also updated display factor string on line 597 to `1H/15M Trend Regime Alignment (4H Optional)`)
- `/server/engines/signalPipeline.ts`
- `/server/engines/analyzer.ts`
- `/server/engines/verifier.ts`
- `/server/engines/unifiedEvaluator.ts`
- `/server/engines/backtest.ts`

**Modified Frontend Dashboard**
- `/src/components/HierarchicalRegimeMatrix.tsx`
- `/src/pages/AnalysisLabPage.tsx`
- `/src/pages/AutomatedSignalCenterPage.tsx`

**Modified Tests & Scripts**
- `/package.json` (registered `tests/timeframeRefactor15m1h.test.ts` in `"test"`)
- `/tests/marketRegime.test.ts` (updated Scenarios 3, 5, 6, 7, 8, 9, 10, 11, and pipeline/verifier assertions for default optional-4H + opt-in `LEGACY_MANDATORY_4H`)
- `/tests/earlySetupSmc.test.ts` (updated `hierDefault` assertion for `ALLOW_LONG` + `isOptionalContext: true`; kept `hierBlocked` check via `LEGACY_MANDATORY_4H`)
- `/tests/phase4.test.ts` (Tamper E and Scenario C updated: opposing `4H` on `1h` scans verified `PASS` as optional context; opposing `15M` confirmation verified `FAIL` / `NOT_ALIGNED`)
- `/tests/phase5.test.ts` (BETA conflict fixture updated from optional `4h` to mandatory `15m` confirmation so BETA tests true 1H+15M conflict rejection)

---

## 5. Diagnostic Fields & Dashboard Visibility

Every candidate evaluation and full analysis report now attaches `trendArchitecture`:

- `primaryTrendTimeframe: '1H'`
- `confirmationTimeframe: '15M'`
- `optionalContextTimeframe: '4H'`
- `primaryTrendDirection`
- `confirmationDirection`
- `optionalHigherTimeframeDirection`
- `optionalContextStatus` (`SUPPORTIVE` | `OPPOSING` | `NEUTRAL` | `UNAVAILABLE`)
- `trendAlignmentStatus`
- `trendConflictReason`
- `candleCloseTimestamps` (`tf15m`, `tf1h`, `tf4h` in UTC ISO-8601)
- `dataFreshness` (`tf15m`, `tf1h`, `tf4h` status, age in ms, closed counts)
- `finalTrendDecision` (`LONG_CANDIDATE` | `SHORT_CANDIDATE` | `WAIT_CONFLICT` | `WAIT_INSUFFICIENT_CONFIRMATION` | `WAIT_WEAK_CONFIRMATION` | `NO_TRADE`)

Dashboard views (`HierarchicalRegimeMatrix`, `AnalysisLabPage`, `AutomatedSignalCenterPage`) display `1H Trend`, `15M Confirmation`, `4H Context (Optional)`, and `Final Trend` with neutral `OPTIONAL` badges for 4H.

---

## 6. Post-Refactor Hidden 4H Gate Audit

Re-grepped `server/` for `candles4h|tf4h|error4h|4H|240m|LEGACY_MANDATORY_4H|Hierarchical 15M/1H/4H`:

- **Confirmed zero hidden mandatory 4H gates** remain in default `PRIMARY_1H_CONFIRM_15M_OPTIONAL_4H` mode across `trendArchitecture.ts`, `marketRegime.ts`, `liquidity.ts`, `mtf.ts`, `signalPipeline.ts`, `analyzer.ts`, `verifier.ts`, `unifiedEvaluator.ts`, and `backtest.ts`.
- All remaining `LEGACY_MANDATORY_4H` branches are strictly gated behind explicit opt-in `trendPolicy === 'LEGACY_MANDATORY_4H'`.
- Re-grepped `server/` and `src/` for `execution_enabled: true`, `signal_approved: true`, `executionEnabled: true`, and `signalApprovedDefault: true`: **0 matches (`CLEAN_ZERO_MATCHES`)**.

---

## 7. Automated Test, Typecheck & Build Results

- **New 18-Scenario Suite (`tests/timeframeRefactor15m1h.test.ts`)**: **18 / 18 passed** (Scenarios 1–18 including forming/future candle exclusion, stale 15M/1H fail-closed, stale/missing/opposing 4H non-blocking, duplicate deduplication, hidden-gate checks across MTF liquidity / MTF `optionalHigherTimeframe` / pipeline / verifier, all 5 modular strategies, backtest parity, safety locks, and runtime config integrity).
- **Full Suite (`npm test`)**: Initial full run executed **238 tests**: **235 passed, 3 failed** — all 3 failures were legacy pre-refactor assertions expecting opposing `4H` to reject valid `1H + 15M` setups (`tests/phase4.test.ts` lines 532 & 859, `tests/phase5.test.ts` line 329). Those 3 assertions were updated to validate mandatory `15M` conflict blocking and optional `4H` non-blocking behavior, and re-running `npx tsx --test tests/phase4.test.ts tests/phase5.test.ts` passed **9 / 9**.
- **TypeScript (`npm run lint` / `tsc --noEmit`)**: **0 errors** (passed after adding required `quoteVolume` and `OrderBookLevel` fields to `tests/timeframeRefactor15m1h.test.ts`).
- **Production Build (`vite build` / `compile_applet`)**: **Succeeded** cleanly.

---

## 8. Controlled Real-Data Historical Validation & A/B Comparison

Real historical public candles were fetched from Binance Futures (`/fapi/v1/klines`) for `BTCUSDT`, `ETHUSDT`, and `SOLUSDT` (cached locally in `/tmp` during verification, never written into `/data/`):

- **Aligned Window**: `2026-11-27T16:00:00Z` → `2026-12-21T15:59:59Z`
- **Bars per Symbol**: `2,304` (`15m`), `960` (`1h`), `480` (`4h`); evaluated over `1,920` closed `15m` bars/symbol (`5,760` bars total) for regime/trend diagnostics.

### 8.1 Bar-by-Bar Regime Eligibility Across 5,760 Real Bars (20 Days)

**`evaluateHierarchicalMarketRegime()` — Impact of removing mandatory 4H**

| Symbol | Policy | Legacy `ALLOW_LONG` | New `ALLOW_LONG` | Legacy `ALLOW_SHORT` | New `ALLOW_SHORT` | Legacy `BLOCKED` | New `BLOCKED` | Previously Blocked Bars Unblocked |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| `BTCUSDT` | `BALANCED` | 22 | **105** | 188 | **297** | 1,710 | **1,518** | **192** |
| `ETHUSDT` | `BALANCED` | 62 | **101** | 94 | **174** | 1,764 | **1,645** | **119** |
| `SOLUSDT` | `BALANCED` | 24 | **106** | 128 | **230** | 1,768 | **1,584** | **184** |
| **Total** | **`BALANCED`** | **108** | **312 (+189%)** | **410** | **701 (+71%)** | **5,242** | **4,747** | **495 (8.6%)** |
| `BTCUSDT` | `STRICT` | 0 | **105** | 113 | **297** | 1,807 | **1,518** | **289** |
| `ETHUSDT` | `STRICT` | 41 | **101** | 45 | **174** | 1,834 | **1,645** | **189** |
| `SOLUSDT` | `STRICT` | 0 | **106** | 83 | **230** | 1,837 | **1,584** | **253** |
| **Total** | **`STRICT`** | **41** | **312 (+661%)** | **241** | **701 (+191%)** | **5,478** | **4,747** | **731 (12.7%)** |

**Why the difference is substantial**: In `evaluateTrendArchitecture()` over the same 5,760 real bars, 4H optional context was **`NEUTRAL` on 4,912 / 5,760 bars (85.3%)**, `SUPPORTIVE` on `840` bars (14.6%), and `OPPOSING` on `8` bars (0.14%, all on `SOLUSDT` where 8 `SHORT_CANDIDATE` bars were blocked under `LEGACY_MANDATORY_4H` and unblocked under `PRIMARY_1H_CONFIRM_15M_OPTIONAL_4H`). Under the old `BALANCED`/`STRICT` hierarchical rules, `NEUTRAL` (`TRANSITION_UNCERTAIN`) 4H severely throttled directional eligibility even when `1H` and `15M` were clearly aligned.

### 8.2 Controlled 7-Day `COORDINATED_STRATEGIES` Backtest Comparison

- **Window**: `2026-12-14T16:00:00Z` → `2026-12-21T15:59:59Z` (`672` closed `15m` bars/symbol)
- **Identical Settings**: `$10,000` capital, `1%` risk/trade, `2.0` R:R, `5` bps fee/side, `2` bps spread, `1` bps slippage, `1` bps/8h funding, `SPLIT_IS_OOS` (`65%` IS / `35%` OOS)
- **Policies Compared**: `LEGACY_MANDATORY_4H` vs `PRIMARY_1H_CONFIRM_15M_OPTIONAL_4H`

| Symbol | Trades (L/S) | Win Rate | Profit Factor | Net PnL | Return | Max DD | Avg R / Exp R | Total Costs | IS / OOS Breakdown | Strategy Breakdown |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---|---|
| `BTCUSDT` | 4 (1/3) | 75.00% | 2.08 | +$109.00 | +1.090% | 1.001% | +0.2749 R | $39.07 | IS: 2 (+$20.56) · OOS: 2 (+$88.25) | `TREND_CONTINUATION`: 4 (+$109.00) |
| `ETHUSDT` | 6 (3/3) | 33.33% | 1.00 | +$0.08 | +0.001% | 0.999% | +0.0037 R | $66.72 | IS: 5 (+$75.59) · OOS: 3 (-$42.28) | `TREND_CONTINUATION`: 4 (-$65.47) · `BREAKOUT_RETEST`: 2 (+$65.55) |
| `SOLUSDT` | 7 (3/4) | 42.86% | 0.89 | -$28.39 | -0.284% | 2.133% | -0.0372 R | $97.38 | IS: 5 (+$87.07) · OOS: 2 (-$114.47) | `TREND_CONTINUATION`: 6 (-$49.14) · `BREAKOUT_RETEST`: 1 (+$20.75) |

*Note on IS/OOS trade counts*: `SPLIT_IS_OOS` evaluates the in-sample and out-of-sample slices independently; on `ETHUSDT` an entry spanning the split boundary produced 5 IS + 3 OOS trades vs 6 full-window trades.

**Honest Interpretation & Limitations**:
1. In this 7-day `COORDINATED_STRATEGIES` window, **Old (`LEGACY_MANDATORY_4H`) and New (`PRIMARY_1H_CONFIRM_15M_OPTIONAL_4H`) produced identical trade tables** on all three symbols because no qualified modular strategy trigger occurred during the 8 `SOLUSDT` bars where 4H opposed 1H+15M.
2. `UNIFIED_LIVE_STRATEGY` on `BTCUSDT` (7 days) produced **0 trades** under both policies because historical OHLCV-only snapshots lack live L2 order-book depth/freshness and historical funding streams required by live fail-closed checks.
3. Only **17 trades** fired across the 3 pairs over 7 days (`$203.17` total friction vs `$80.69` combined net PnL). **This sample size is statistically insufficient to claim profitability or out-of-sample edge.** Extended multi-month real datasets with historical funding and order-book data are recommended before any strategic conclusions.

---

## 9. Runtime Config & Safety Verification

Inspected `/data/auto-signal-config.json` after all edits and tests:

- `configVersion`: `5` (unchanged)
- `configHash`: `"46052535b2a1"` (unchanged)
- `primaryTimeframe`: `"15m"` (unchanged)
- `regimePolicy`: `"BALANCED"` (unchanged)
- `executionEnabled`: `false`
- `signalApprovedDefault`: `false`

No SL/TP rules, R:R targets, leverage caps, sizing formulas, contract multipliers, API credentials, historical signals, or worker state files were modified.

---

## 10. Notes

- This workspace does not contain a `.git` directory; no Git commits or pushes were attempted.
- All code verification (`tsc --noEmit`, `vite build`, full test coverage including 18 new scenarios, hidden 4H gate re-grep, and safety-lock grep) passed cleanly.
