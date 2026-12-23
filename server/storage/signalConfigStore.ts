import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import {
  SUPPORTED_EXCHANGES,
  type AutoSignalConfig,
  type ExchangeId,
  type PrimaryTimeframe,
  type RegimePolicyMode,
  type ScanIntervalSec,
  type ScanProfileMode,
  type SignalAlertEventType,
  type StoredAutoSignalConfig,
  type StructureConfirmationMode,
} from '../../src/types/market.ts';
import { atomicWriteJsonFile } from './fileMutex.ts';

const VALID_EXCHANGES = new Set<string>(SUPPORTED_EXCHANGES);
const VALID_INTERVALS = new Set<number>([60, 180, 300, 900]);
const VALID_PROFILES = new Set<string>(['MAJOR_COINS', 'SMALL_CAP_FUTURES', 'BOTH', 'MID_CAP', 'MICRO_CAP', 'ALL']);
const VALID_PRIMARY_TFS = new Set<string>(['5m', '15m', '1h', '4h', '1d']);
const VALID_REGIME_POLICIES = new Set<string>(['STRICT', 'BALANCED', 'ADAPTIVE']);
const VALID_STRUCTURE_MODES = new Set<string>([
  'BOS_OR_CHOCH',
  'BOS_ONLY',
  'RETEST_PREFERRED',
  'RETEST_REQUIRED',
]);
const WATCHLIST_SYMBOL_RE = /^[A-Z0-9]{2,15}$/;

export const ALL_SIGNAL_ALERT_EVENTS: SignalAlertEventType[] = [
  'NEW_LONG_SIGNAL',
  'NEW_SHORT_SIGNAL',
  'ENTRY_TRIGGER_OBSERVED',
  'TARGET_OBSERVED',
  'STOP_LOSS_OBSERVED',
  'SIGNAL_INVALIDATED',
  'SIGNAL_EXPIRED',
  'SCANNER_FAILURE',
  'DATA_QUALITY_FAILURE',
  'PERFORMANCE_DIGEST',
];

export const DEFAULT_AUTO_SIGNAL_CONFIG: AutoSignalConfig = {
  scanning: {
    enabled: true,
    intervalSec: 60,
    selectedExchanges: [...SUPPORTED_EXCHANGES],
    profile: 'ALL',
    majorWatchlist: ['BTC', 'ETH', 'XRP', 'SOL', 'BNB'],
    minMarketCapUsd: 1_000_000,
    maxMarketCapUsd: 50_000_000,
    minExchangeListings: 4,
    primaryTimeframe: '1h',
    maxAssetsPerScan: 18,
    profileQuotas: {
      major: 5,
      midCap: 7,
      microCap: 6,
    },
    evaluationConcurrency: 3,
    coingeckoPages: 6,
    autoStartOnBoot: true,
  },
  strategy: {
    emaFast: 20,
    emaMid: 50,
    emaSlow: 200,
    requireEmaSlope: true,
    rsiLongMaxExclusive: 45,
    rsiShortMinExclusive: 55,
    requireMacdAlignment: true,
    minAdx: 20,
    minRelativeVolume: 1.0,
    structureConfirmationMode: 'RETEST_PREFERRED',
    minConfluenceFactors: 4,
    regimePolicy: 'BALANCED',
    smc: {
      pivotLookback: 3,
      equalLevelTolerancePct: 0.15,
      displacementMinBodyAtr: 1.0,
      displacementMinBodyRatio: 0.55,
      sweepLookbackBars: 12,
      sweepMinWickToBodyRatio: 1.1,
      retestMaxWaitBars: 12,
      requirePremiumDiscountAlignment: false,
      requireDisplacementForChoch: true,
      minSetupQualityScore: 60,
      maxLateEntryChaseAtr: 1.5,
      earlySetupExpiryBars: 16,
      structuralExtension: { mode: 'WARN', maxBreakoutAtr: 3, maxSwingAtr: 6 },
    },
  },
  executionQuality: {
    testNotionalUsdt: 1000,
    maxSpreadBps: 8,
    maxSlippageBps: 10,
    minVisibleDepthUsdt: 10000,
    maxOrderBookAgeSec: 5,
    maxAdverseFundingBps: 5,
  },
  risk: {
    minRiskReward: 3,
    maxEntryDeviationPct: 0.75,
    maxStopDistancePct: 5.0,
    signalExpiryMinutes: 240,
    cooldownMinutes: 60,
    accountCapitalUsdt: 10000,
    riskPerTradePct: 1.0,
    maxPortfolioExposurePct: 5.0,
    maxConcurrentSignals: 5,
    requireStructuralTargets: true,
  },
  notifications: {
    telegramEnabled: false,
    duplicateSuppression: true,
    alertEvents: {
      NEW_LONG_SIGNAL: true,
      NEW_SHORT_SIGNAL: true,
      ENTRY_TRIGGER_OBSERVED: true,
      TARGET_OBSERVED: true,
      STOP_LOSS_OBSERVED: true,
      SIGNAL_INVALIDATED: true,
      SIGNAL_EXPIRED: true,
      SCANNER_FAILURE: true,
      DATA_QUALITY_FAILURE: true,
      PERFORMANCE_DIGEST: true,
    },
    digest: {
      dailyEnabled: false,
      dailyHourUtc: 0,
      weeklyEnabled: false,
      weeklyDayUtc: 1,
      weeklyHourUtc: 0,
      riskPerSignalUsdt: 100,
      scope: 'ALL_AUTOMATED',
      includeZeroActivity: true,
    },
  },
};

let customConfigDir: string | null = null;

export function setSignalConfigDataDirForTests(dir: string | null): void {
  customConfigDir = dir;
}

function getConfigFilePath(): string {
  const baseDir = path.resolve(customConfigDir ?? path.join(process.cwd(), 'data'));
  const resolved = path.resolve(baseDir, 'auto-signal-config.json');
  if (!resolved.startsWith(baseDir + path.sep)) {
    throw new Error('Invalid signal config storage path');
  }
  return resolved;
}

export function computeAutoSignalConfigHash(config: AutoSignalConfig): string {
  return crypto.createHash('sha256').update(JSON.stringify(config)).digest('hex').slice(0, 12);
}

function cloneDefaultConfig(): AutoSignalConfig {
  return JSON.parse(JSON.stringify(DEFAULT_AUTO_SIGNAL_CONFIG)) as AutoSignalConfig;
}

function asFiniteNumber(val: unknown): number | null {
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

export function validateAutoSignalConfig(raw: unknown): {
  valid: boolean;
  errors: string[];
  config: AutoSignalConfig;
} {
  const errors: string[] = [];
  const base = cloneDefaultConfig();

  if (!raw || typeof raw !== 'object') {
    return { valid: false, errors: ['Configuration payload must be a JSON object'], config: base };
  }

  const input = raw as Partial<Record<keyof AutoSignalConfig, Record<string, unknown>>>;

  // 1. Scanning
  const sc = input.scanning ?? {};
  if (sc.enabled !== undefined) {
    base.scanning.enabled = Boolean(sc.enabled);
  }
  if (sc.intervalSec !== undefined) {
    const iv = asFiniteNumber(sc.intervalSec);
    if (iv === null || !VALID_INTERVALS.has(iv)) {
      errors.push('scanning.intervalSec must be one of 60, 180, 300, or 900 seconds');
    } else {
      base.scanning.intervalSec = iv as ScanIntervalSec;
    }
  }
  if (sc.selectedExchanges !== undefined) {
    if (!Array.isArray(sc.selectedExchanges)) {
      errors.push('scanning.selectedExchanges must be an array');
    } else {
      const cleaned = Array.from(
        new Set(
          sc.selectedExchanges
            .map((e) => (typeof e === 'string' ? e.toLowerCase().trim() : ''))
            .filter((e) => VALID_EXCHANGES.has(e))
        )
      ) as ExchangeId[];
      if (cleaned.length === 0) {
        errors.push('scanning.selectedExchanges must include at least one supported exchange');
      } else {
        base.scanning.selectedExchanges = cleaned;
      }
    }
  }
  if (sc.profile !== undefined) {
    if (typeof sc.profile !== 'string' || !VALID_PROFILES.has(sc.profile)) {
      errors.push('scanning.profile must be MAJOR_COINS, MID_CAP, MICRO_CAP, SMALL_CAP_FUTURES, BOTH, or ALL');
    } else {
      base.scanning.profile = sc.profile as ScanProfileMode;
    }
  }
  if (sc.majorWatchlist !== undefined) {
    if (!Array.isArray(sc.majorWatchlist)) {
      errors.push('scanning.majorWatchlist must be an array of coin symbols');
    } else {
      const cleaned: string[] = [];
      for (const item of sc.majorWatchlist) {
        if (typeof item !== 'string') {
          errors.push('Each majorWatchlist entry must be a symbol string');
          continue;
        }
        const sym = item.toUpperCase().trim();
        if (!WATCHLIST_SYMBOL_RE.test(sym)) {
          errors.push(`Invalid watchlist symbol "${item}" (expected 2-15 alphanumeric characters)`);
          continue;
        }
        if (!cleaned.includes(sym)) cleaned.push(sym);
      }
      if (cleaned.length > 40) {
        errors.push('scanning.majorWatchlist cannot exceed 40 symbols');
      } else if (cleaned.length === 0 && (base.scanning.profile === 'MAJOR_COINS' || base.scanning.profile === 'BOTH' || base.scanning.profile === 'ALL')) {
        errors.push('scanning.majorWatchlist must contain at least 1 symbol when Major Coins profile is active');
      } else {
        base.scanning.majorWatchlist = cleaned;
      }
    }
  }
  if (sc.minMarketCapUsd !== undefined) {
    const v = asFiniteNumber(sc.minMarketCapUsd);
    if (v === null || v < 0 || v > 10_000_000_000_000) {
      errors.push('scanning.minMarketCapUsd must be between 0 and 10T USD');
    } else {
      base.scanning.minMarketCapUsd = v;
    }
  }
  if (sc.maxMarketCapUsd !== undefined) {
    const v = asFiniteNumber(sc.maxMarketCapUsd);
    if (v === null || v < 100_000 || v > 10_000_000_000_000) {
      errors.push('scanning.maxMarketCapUsd must be between 100,000 and 10T USD');
    } else {
      base.scanning.maxMarketCapUsd = v;
    }
  }
  if (base.scanning.minMarketCapUsd > base.scanning.maxMarketCapUsd) {
    errors.push('scanning.minMarketCapUsd cannot exceed scanning.maxMarketCapUsd');
  }
  if (sc.minExchangeListings !== undefined) {
    const v = asFiniteNumber(sc.minExchangeListings);
    if (v === null || !Number.isInteger(v) || v < 1 || v > 4) {
      errors.push('scanning.minExchangeListings must be an integer between 1 and 4');
    } else {
      base.scanning.minExchangeListings = v;
    }
  }
  if (base.scanning.minExchangeListings > base.scanning.selectedExchanges.length) {
    errors.push(
      `scanning.minExchangeListings (${base.scanning.minExchangeListings}) cannot exceed selectedExchanges count (${base.scanning.selectedExchanges.length})`
    );
  }
  if (sc.primaryTimeframe !== undefined) {
    if (typeof sc.primaryTimeframe !== 'string' || !VALID_PRIMARY_TFS.has(sc.primaryTimeframe)) {
      errors.push('scanning.primaryTimeframe must be one of 5m, 15m, 1h, 4h, or 1d');
    } else {
      base.scanning.primaryTimeframe = sc.primaryTimeframe as PrimaryTimeframe;
    }
  }
  if (sc.maxAssetsPerScan !== undefined) {
    const v = asFiniteNumber(sc.maxAssetsPerScan);
    if (v === null || !Number.isInteger(v) || v < 1 || v > 60) {
      errors.push('scanning.maxAssetsPerScan must be an integer between 1 and 60');
    } else {
      base.scanning.maxAssetsPerScan = v;
    }
  }
  if (sc.profileQuotas && typeof sc.profileQuotas === 'object') {
    const pq = sc.profileQuotas as Record<string, unknown>;
    const defaults = base.scanning.profileQuotas ?? { major: 5, midCap: 7, microCap: 6 };
    const next = { ...defaults };
    for (const key of ['major', 'midCap', 'microCap'] as const) {
      if (pq[key] !== undefined) {
        const v = asFiniteNumber(pq[key]);
        if (v === null || !Number.isInteger(v) || v < 0 || v > 30) {
          errors.push(`scanning.profileQuotas.${key} must be an integer between 0 and 30`);
        } else {
          next[key] = v;
        }
      }
    }
    if (next.major + next.midCap + next.microCap < 1) {
      errors.push('scanning.profileQuotas sum must be at least 1');
    }
    base.scanning.profileQuotas = next;
  }
  if (sc.evaluationConcurrency !== undefined) {
    const v = asFiniteNumber(sc.evaluationConcurrency);
    if (v === null || !Number.isInteger(v) || v < 1 || v > 6) {
      errors.push('scanning.evaluationConcurrency must be an integer between 1 and 6');
    } else {
      base.scanning.evaluationConcurrency = v;
    }
  }
  if (sc.coingeckoPages !== undefined) {
    const v = asFiniteNumber(sc.coingeckoPages);
    if (v === null || !Number.isInteger(v) || v < 1 || v > 10) {
      errors.push('scanning.coingeckoPages must be an integer between 1 and 10');
    } else {
      base.scanning.coingeckoPages = v;
    }
  }
  if (sc.autoStartOnBoot !== undefined) {
    base.scanning.autoStartOnBoot = Boolean(sc.autoStartOnBoot);
  }

  // 2. Strategy
  const st = input.strategy ?? {};
  if (st.emaFast !== undefined) {
    const v = asFiniteNumber(st.emaFast);
    if (v === null || !Number.isInteger(v) || v < 5 || v > 100) {
      errors.push('strategy.emaFast must be an integer between 5 and 100');
    } else {
      base.strategy.emaFast = v;
    }
  }
  if (st.emaMid !== undefined) {
    const v = asFiniteNumber(st.emaMid);
    if (v === null || !Number.isInteger(v) || v < 10 || v > 200) {
      errors.push('strategy.emaMid must be an integer between 10 and 200');
    } else {
      base.strategy.emaMid = v;
    }
  }
  if (st.emaSlow !== undefined) {
    const v = asFiniteNumber(st.emaSlow);
    if (v === null || !Number.isInteger(v) || v < 50 || v > 400) {
      errors.push('strategy.emaSlow must be an integer between 50 and 400');
    } else {
      base.strategy.emaSlow = v;
    }
  }
  if (!(base.strategy.emaFast < base.strategy.emaMid && base.strategy.emaMid < base.strategy.emaSlow)) {
    errors.push('EMA periods must satisfy emaFast < emaMid < emaSlow');
  }
  if (st.requireEmaSlope !== undefined) {
    base.strategy.requireEmaSlope = Boolean(st.requireEmaSlope);
  }
  if (st.rsiLongMaxExclusive !== undefined) {
    const v = asFiniteNumber(st.rsiLongMaxExclusive);
    if (v === null || v <= 0 || v >= 100) {
      errors.push('strategy.rsiLongMaxExclusive must be strictly between 0 and 100 (default 45)');
    } else {
      base.strategy.rsiLongMaxExclusive = v;
    }
  }
  if (st.rsiShortMinExclusive !== undefined) {
    const v = asFiniteNumber(st.rsiShortMinExclusive);
    if (v === null || v <= 0 || v >= 100) {
      errors.push('strategy.rsiShortMinExclusive must be strictly between 0 and 100 (default 55)');
    } else {
      base.strategy.rsiShortMinExclusive = v;
    }
  }
  if (st.requireMacdAlignment !== undefined) {
    base.strategy.requireMacdAlignment = Boolean(st.requireMacdAlignment);
  }
  if (st.minAdx !== undefined) {
    const v = asFiniteNumber(st.minAdx);
    if (v === null || v < 5 || v > 60) {
      errors.push('strategy.minAdx must be between 5 and 60');
    } else {
      base.strategy.minAdx = v;
    }
  }
  if (st.minRelativeVolume !== undefined) {
    const v = asFiniteNumber(st.minRelativeVolume);
    if (v === null || v < 0.2 || v > 10) {
      errors.push('strategy.minRelativeVolume must be between 0.2 and 10');
    } else {
      base.strategy.minRelativeVolume = v;
    }
  }
  if (st.structureConfirmationMode !== undefined) {
    if (typeof st.structureConfirmationMode !== 'string' || !VALID_STRUCTURE_MODES.has(st.structureConfirmationMode)) {
      errors.push('strategy.structureConfirmationMode must be BOS_OR_CHOCH, BOS_ONLY, RETEST_PREFERRED, or RETEST_REQUIRED');
    } else {
      base.strategy.structureConfirmationMode = st.structureConfirmationMode as StructureConfirmationMode;
    }
  }
  if (st.minConfluenceFactors !== undefined) {
    const v = asFiniteNumber(st.minConfluenceFactors);
    if (v === null || !Number.isInteger(v) || v < 2 || v > 6) {
      errors.push('strategy.minConfluenceFactors must be an integer between 2 and 6');
    } else {
      base.strategy.minConfluenceFactors = v;
    }
  }
  if (st.regimePolicy !== undefined) {
    if (typeof st.regimePolicy !== 'string' || !VALID_REGIME_POLICIES.has(st.regimePolicy)) {
      errors.push('strategy.regimePolicy must be STRICT, BALANCED, or ADAPTIVE');
    } else {
      base.strategy.regimePolicy = st.regimePolicy as RegimePolicyMode;
    }
  }
  if (st.smc && typeof st.smc === 'object' && base.strategy.smc) {
    const smcIn = st.smc as Record<string, unknown>;
    const smcOut = base.strategy.smc;
    if (smcIn.pivotLookback !== undefined) {
      const v = asFiniteNumber(smcIn.pivotLookback);
      if (v === null || !Number.isInteger(v) || v < 2 || v > 6) {
        errors.push('strategy.smc.pivotLookback must be an integer between 2 and 6');
      } else {
        smcOut.pivotLookback = v;
      }
    }
    if (smcIn.equalLevelTolerancePct !== undefined) {
      const v = asFiniteNumber(smcIn.equalLevelTolerancePct);
      if (v === null || v < 0.05 || v > 1.0) {
        errors.push('strategy.smc.equalLevelTolerancePct must be between 0.05 and 1.0');
      } else {
        smcOut.equalLevelTolerancePct = v;
      }
    }
    if (smcIn.displacementMinBodyAtr !== undefined) {
      const v = asFiniteNumber(smcIn.displacementMinBodyAtr);
      if (v === null || v < 0.6 || v > 4.0) {
        errors.push('strategy.smc.displacementMinBodyAtr must be between 0.6 and 4.0');
      } else {
        smcOut.displacementMinBodyAtr = v;
      }
    }
    if (smcIn.displacementMinBodyRatio !== undefined) {
      const v = asFiniteNumber(smcIn.displacementMinBodyRatio);
      if (v === null || v < 0.3 || v > 0.9) {
        errors.push('strategy.smc.displacementMinBodyRatio must be between 0.3 and 0.9');
      } else {
        smcOut.displacementMinBodyRatio = v;
      }
    }
    if (smcIn.sweepLookbackBars !== undefined) {
      const v = asFiniteNumber(smcIn.sweepLookbackBars);
      if (v === null || !Number.isInteger(v) || v < 4 || v > 30) {
        errors.push('strategy.smc.sweepLookbackBars must be an integer between 4 and 30');
      } else {
        smcOut.sweepLookbackBars = v;
      }
    }
    if (smcIn.sweepMinWickToBodyRatio !== undefined) {
      const v = asFiniteNumber(smcIn.sweepMinWickToBodyRatio);
      if (v === null || v < 0.5 || v > 5.0) {
        errors.push('strategy.smc.sweepMinWickToBodyRatio must be between 0.5 and 5.0');
      } else {
        smcOut.sweepMinWickToBodyRatio = v;
      }
    }
    if (smcIn.retestMaxWaitBars !== undefined) {
      const v = asFiniteNumber(smcIn.retestMaxWaitBars);
      if (v === null || !Number.isInteger(v) || v < 3 || v > 30) {
        errors.push('strategy.smc.retestMaxWaitBars must be an integer between 3 and 30');
      } else {
        smcOut.retestMaxWaitBars = v;
      }
    }
    if (smcIn.requirePremiumDiscountAlignment !== undefined) {
      smcOut.requirePremiumDiscountAlignment = Boolean(smcIn.requirePremiumDiscountAlignment);
    }
    if (smcIn.requireDisplacementForChoch !== undefined) {
      smcOut.requireDisplacementForChoch = Boolean(smcIn.requireDisplacementForChoch);
    }
    if (smcIn.minSetupQualityScore !== undefined) {
      const v = asFiniteNumber(smcIn.minSetupQualityScore);
      if (v === null || v < 30 || v > 95) {
        errors.push('strategy.smc.minSetupQualityScore must be between 30 and 95');
      } else {
        smcOut.minSetupQualityScore = v;
      }
    }
    if (smcIn.maxLateEntryChaseAtr !== undefined) {
      const v = asFiniteNumber(smcIn.maxLateEntryChaseAtr);
      if (v === null || v < 0.5 || v > 4.0) {
        errors.push('strategy.smc.maxLateEntryChaseAtr must be between 0.5 and 4.0');
      } else {
        smcOut.maxLateEntryChaseAtr = v;
      }
    }
    if (smcIn.earlySetupExpiryBars !== undefined) {
      const v = asFiniteNumber(smcIn.earlySetupExpiryBars);
      if (v === null || !Number.isInteger(v) || v < 4 || v > 48) {
        errors.push('strategy.smc.earlySetupExpiryBars must be an integer between 4 and 48');
      } else {
        smcOut.earlySetupExpiryBars = v;
      }
    }
    if (smcIn.structuralExtension !== undefined) {
      const se = (smcIn.structuralExtension ?? {}) as Record<string, unknown>;
      const cur = smcOut.structuralExtension ?? { mode: 'WARN' as const, maxBreakoutAtr: 3, maxSwingAtr: 6 };
      const mode = se.mode ?? cur.mode;
      const maxBreakoutAtr = asFiniteNumber(se.maxBreakoutAtr ?? cur.maxBreakoutAtr);
      const maxSwingAtr = asFiniteNumber(se.maxSwingAtr ?? cur.maxSwingAtr);
      if (mode !== 'WARN' && mode !== 'BLOCK') {
        errors.push('strategy.smc.structuralExtension.mode must be WARN or BLOCK');
      } else if (maxBreakoutAtr === null || maxBreakoutAtr < 0.5 || maxBreakoutAtr > 10) {
        errors.push('strategy.smc.structuralExtension.maxBreakoutAtr must be between 0.5 and 10');
      } else if (maxSwingAtr === null || maxSwingAtr < 1 || maxSwingAtr > 20) {
        errors.push('strategy.smc.structuralExtension.maxSwingAtr must be between 1 and 20');
      } else {
        smcOut.structuralExtension = { mode, maxBreakoutAtr, maxSwingAtr };
      }
    }
  }

  // 3. Execution Quality Research
  const eq = input.executionQuality ?? {};
  if (eq.testNotionalUsdt !== undefined) {
    const v = asFiniteNumber(eq.testNotionalUsdt);
    if (v === null || v < 10 || v > 1_000_000) {
      errors.push('executionQuality.testNotionalUsdt must be between 10 and 1,000,000 USDT');
    } else {
      base.executionQuality.testNotionalUsdt = v;
    }
  }
  if (eq.maxSpreadBps !== undefined) {
    const v = asFiniteNumber(eq.maxSpreadBps);
    if (v === null || v < 0.5 || v > 200) {
      errors.push('executionQuality.maxSpreadBps must be between 0.5 and 200 bps');
    } else {
      base.executionQuality.maxSpreadBps = v;
    }
  }
  if (eq.maxSlippageBps !== undefined) {
    const v = asFiniteNumber(eq.maxSlippageBps);
    if (v === null || v < 0.5 || v > 200) {
      errors.push('executionQuality.maxSlippageBps must be between 0.5 and 200 bps');
    } else {
      base.executionQuality.maxSlippageBps = v;
    }
  }
  if (eq.minVisibleDepthUsdt !== undefined) {
    const v = asFiniteNumber(eq.minVisibleDepthUsdt);
    if (v === null || v < 100 || v > 10_000_000) {
      errors.push('executionQuality.minVisibleDepthUsdt must be between 100 and 10,000,000 USDT');
    } else {
      base.executionQuality.minVisibleDepthUsdt = v;
    }
  }
  if (eq.maxOrderBookAgeSec !== undefined) {
    const v = asFiniteNumber(eq.maxOrderBookAgeSec);
    if (v === null || v < 1 || v > 60) {
      errors.push('executionQuality.maxOrderBookAgeSec must be between 1 and 60 seconds');
    } else {
      base.executionQuality.maxOrderBookAgeSec = v;
    }
  }
  if (eq.maxAdverseFundingBps !== undefined) {
    const v = asFiniteNumber(eq.maxAdverseFundingBps);
    if (v === null || v < 0.5 || v > 100) {
      errors.push('executionQuality.maxAdverseFundingBps must be between 0.5 and 100 bps');
    } else {
      base.executionQuality.maxAdverseFundingBps = v;
    }
  }

  // 4. Risk
  const rk = input.risk ?? {};
  if (rk.minRiskReward !== undefined) {
    const v = asFiniteNumber(rk.minRiskReward);
    if (v === null || v < 1 || v > 5) {
      errors.push('risk.minRiskReward must be between 1 and 5');
    } else {
      base.risk.minRiskReward = v;
    }
  }
  if (rk.maxEntryDeviationPct !== undefined) {
    const v = asFiniteNumber(rk.maxEntryDeviationPct);
    if (v === null || v < 0.05 || v > 5) {
      errors.push('risk.maxEntryDeviationPct must be between 0.05% and 5%');
    } else {
      base.risk.maxEntryDeviationPct = v;
    }
  }
  if (rk.maxStopDistancePct !== undefined) {
    const v = asFiniteNumber(rk.maxStopDistancePct);
    if (v === null || v < 0.2 || v > 20) {
      errors.push('risk.maxStopDistancePct must be between 0.2% and 20%');
    } else {
      base.risk.maxStopDistancePct = v;
    }
  }
  if (rk.signalExpiryMinutes !== undefined) {
    const v = asFiniteNumber(rk.signalExpiryMinutes);
    if (v === null || !Number.isInteger(v) || v < 15 || v > 10080) {
      errors.push('risk.signalExpiryMinutes must be an integer between 15 and 10080 (7 days)');
    } else {
      base.risk.signalExpiryMinutes = v;
    }
  }
  if (rk.cooldownMinutes !== undefined) {
    const v = asFiniteNumber(rk.cooldownMinutes);
    if (v === null || !Number.isInteger(v) || v < 5 || v > 1440) {
      errors.push('risk.cooldownMinutes must be an integer between 5 and 1440 minutes');
    } else {
      base.risk.cooldownMinutes = v;
    }
  }
  if (rk.accountCapitalUsdt !== undefined) {
    const v = asFiniteNumber(rk.accountCapitalUsdt);
    if (v === null || v < 100 || v > 100_000_000) {
      errors.push('risk.accountCapitalUsdt must be between 100 and 100,000,000 USDT');
    } else {
      base.risk.accountCapitalUsdt = v;
    }
  }
  if (rk.riskPerTradePct !== undefined) {
    const v = asFiniteNumber(rk.riskPerTradePct);
    if (v === null || v < 0.1 || v > 5.0) {
      errors.push('risk.riskPerTradePct must be between 0.1% and 5.0%');
    } else {
      base.risk.riskPerTradePct = v;
    }
  }
  if (rk.maxPortfolioExposurePct !== undefined) {
    const v = asFiniteNumber(rk.maxPortfolioExposurePct);
    if (v === null || v < 0.5 || v > 25.0) {
      errors.push('risk.maxPortfolioExposurePct must be between 0.5% and 25.0%');
    } else {
      base.risk.maxPortfolioExposurePct = v;
    }
  }
  if (rk.maxConcurrentSignals !== undefined) {
    const v = asFiniteNumber(rk.maxConcurrentSignals);
    if (v === null || !Number.isInteger(v) || v < 1 || v > 20) {
      errors.push('risk.maxConcurrentSignals must be an integer between 1 and 20');
    } else {
      base.risk.maxConcurrentSignals = v;
    }
  }
  if (rk.requireStructuralTargets !== undefined) {
    base.risk.requireStructuralTargets = Boolean(rk.requireStructuralTargets);
  }

  // 5. Notifications
  const nt = input.notifications ?? {};
  if (nt.telegramEnabled !== undefined) {
    base.notifications.telegramEnabled = Boolean(nt.telegramEnabled);
  }
  if (nt.duplicateSuppression !== undefined) {
    base.notifications.duplicateSuppression = Boolean(nt.duplicateSuppression);
  }
  if (nt.alertEvents && typeof nt.alertEvents === 'object') {
    const evObj = nt.alertEvents as Record<string, unknown>;
    for (const key of ALL_SIGNAL_ALERT_EVENTS) {
      if (evObj[key] !== undefined) {
        base.notifications.alertEvents[key] = Boolean(evObj[key]);
      }
    }
  }
  if (nt.digest && typeof nt.digest === 'object') {
    const dg = nt.digest as Record<string, unknown>;
    if (dg.dailyEnabled !== undefined) {
      base.notifications.digest.dailyEnabled = Boolean(dg.dailyEnabled);
    }
    if (dg.dailyHourUtc !== undefined) {
      const h = Number(dg.dailyHourUtc);
      if (!Number.isInteger(h) || h < 0 || h > 23) {
        errors.push('notifications.digest.dailyHourUtc must be an integer between 0 and 23');
      } else {
        base.notifications.digest.dailyHourUtc = h;
      }
    }
    if (dg.weeklyEnabled !== undefined) {
      base.notifications.digest.weeklyEnabled = Boolean(dg.weeklyEnabled);
    }
    if (dg.weeklyDayUtc !== undefined) {
      const d = Number(dg.weeklyDayUtc);
      if (!Number.isInteger(d) || d < 0 || d > 6) {
        errors.push('notifications.digest.weeklyDayUtc must be an integer between 0 (Sun) and 6 (Sat)');
      } else {
        base.notifications.digest.weeklyDayUtc = d;
      }
    }
    if (dg.weeklyHourUtc !== undefined) {
      const wh = Number(dg.weeklyHourUtc);
      if (!Number.isInteger(wh) || wh < 0 || wh > 23) {
        errors.push('notifications.digest.weeklyHourUtc must be an integer between 0 and 23');
      } else {
        base.notifications.digest.weeklyHourUtc = wh;
      }
    }
    if (dg.riskPerSignalUsdt !== undefined) {
      const risk = Number(dg.riskPerSignalUsdt);
      if (!Number.isFinite(risk) || risk < 10 || risk > 100_000) {
        errors.push('notifications.digest.riskPerSignalUsdt must be between 10 and 100000');
      } else {
        base.notifications.digest.riskPerSignalUsdt = Math.round(risk * 100) / 100;
      }
    }
    if (dg.scope !== undefined) {
      if (dg.scope !== 'ALL_AUTOMATED' && dg.scope !== 'TELEGRAM_DELIVERED') {
        errors.push('notifications.digest.scope must be ALL_AUTOMATED or TELEGRAM_DELIVERED');
      } else {
        base.notifications.digest.scope = dg.scope;
      }
    }
    if (dg.includeZeroActivity !== undefined) {
      base.notifications.digest.includeZeroActivity = Boolean(dg.includeZeroActivity);
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    config: base,
  };
}

function writeStoredConfig(stored: StoredAutoSignalConfig): void {
  atomicWriteJsonFile(getConfigFilePath(), stored, true);
}

export function loadAutoSignalConfig(): StoredAutoSignalConfig {
  try {
    const filePath = getConfigFilePath();
    if (fs.existsSync(filePath)) {
      const raw = fs.readFileSync(filePath, 'utf-8');
      const parsed = JSON.parse(raw) as Partial<StoredAutoSignalConfig>;
      if (parsed && parsed.config) {
        const checked = validateAutoSignalConfig(parsed.config);
        if (checked.valid) {
          return {
            config: checked.config,
            configVersion: typeof parsed.configVersion === 'number' && parsed.configVersion >= 1 ? parsed.configVersion : 1,
            configHash: computeAutoSignalConfigHash(checked.config),
            updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
            storageType: 'SERVER_PERSISTENT',
            executionEnabled: false,
            signalApprovedDefault: false,
          };
        }
      }
    }
  } catch {
    // Fall back safely to validated defaults
  }

  const defaults = cloneDefaultConfig();
  return {
    config: defaults,
    configVersion: 1,
    configHash: computeAutoSignalConfigHash(defaults),
    updatedAt: new Date().toISOString(),
    storageType: 'SERVER_PERSISTENT',
    executionEnabled: false,
    signalApprovedDefault: false,
  };
}

export function saveAutoSignalConfig(raw: unknown): {
  ok: boolean;
  errors: string[];
  stored?: StoredAutoSignalConfig;
} {
  const current = loadAutoSignalConfig();
  // Merge top-level partial sections with existing stored config so partial updates stay safe
  const incomingObj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
  if (!incomingObj) {
    return { ok: false, errors: ['Configuration payload must be a JSON object'] };
  }

  const incomingScanning =
    typeof incomingObj.scanning === 'object' && incomingObj.scanning
      ? (incomingObj.scanning as Record<string, unknown>)
      : {};
  const merged = {
    scanning: {
      ...current.config.scanning,
      ...incomingScanning,
      profileQuotas: {
        ...(DEFAULT_AUTO_SIGNAL_CONFIG.scanning.profileQuotas ?? { major: 5, midCap: 7, microCap: 6 }),
        ...(current.config.scanning.profileQuotas ?? {}),
        ...(typeof incomingScanning.profileQuotas === 'object' && incomingScanning.profileQuotas
          ? (incomingScanning.profileQuotas as Record<string, unknown>)
          : {}),
      },
    },
    strategy: {
      ...current.config.strategy,
      ...(typeof incomingObj.strategy === 'object' && incomingObj.strategy ? incomingObj.strategy : {}),
      // Strip deprecated range fields so legacy payloads never persist unused RSI overrides
      rsiMinLong: undefined,
      rsiMaxLong: undefined,
      rsiMinShort: undefined,
      rsiMaxShort: undefined,
      smc: {
        ...(DEFAULT_AUTO_SIGNAL_CONFIG.strategy.smc ?? {}),
        ...(current.config.strategy.smc ?? {}),
        ...(typeof incomingObj.strategy === 'object' &&
        incomingObj.strategy &&
        typeof (incomingObj.strategy as Record<string, unknown>).smc === 'object' &&
        (incomingObj.strategy as Record<string, unknown>).smc
          ? ((incomingObj.strategy as Record<string, unknown>).smc as Record<string, unknown>)
          : {}),
      },
    },
    executionQuality: {
      ...current.config.executionQuality,
      ...(typeof incomingObj.executionQuality === 'object' && incomingObj.executionQuality ? incomingObj.executionQuality : {}),
    },
    risk: { ...current.config.risk, ...(typeof incomingObj.risk === 'object' && incomingObj.risk ? incomingObj.risk : {}) },
    notifications: {
      ...current.config.notifications,
      ...(typeof incomingObj.notifications === 'object' && incomingObj.notifications ? incomingObj.notifications : {}),
      alertEvents: {
        ...current.config.notifications.alertEvents,
        ...(typeof incomingObj.notifications === 'object' &&
        incomingObj.notifications &&
        typeof (incomingObj.notifications as Record<string, unknown>).alertEvents === 'object' &&
        (incomingObj.notifications as Record<string, unknown>).alertEvents
          ? ((incomingObj.notifications as Record<string, unknown>).alertEvents as Record<string, unknown>)
          : {}),
      },
      digest: {
        ...current.config.notifications.digest,
        ...(typeof incomingObj.notifications === 'object' &&
        incomingObj.notifications &&
        typeof (incomingObj.notifications as Record<string, unknown>).digest === 'object' &&
        (incomingObj.notifications as Record<string, unknown>).digest
          ? ((incomingObj.notifications as Record<string, unknown>).digest as Record<string, unknown>)
          : {}),
      },
    },
  };

  const validated = validateAutoSignalConfig(merged);
  if (!validated.valid) {
    return { ok: false, errors: validated.errors };
  }

  const stored: StoredAutoSignalConfig = {
    config: validated.config,
    configVersion: current.configVersion + 1,
    configHash: computeAutoSignalConfigHash(validated.config),
    updatedAt: new Date().toISOString(),
    storageType: 'SERVER_PERSISTENT',
    executionEnabled: false,
    signalApprovedDefault: false,
  };

  writeStoredConfig(stored);
  return { ok: true, errors: [], stored };
}

export function resetAutoSignalConfig(): StoredAutoSignalConfig {
  const current = loadAutoSignalConfig();
  const defaults = cloneDefaultConfig();
  const stored: StoredAutoSignalConfig = {
    config: defaults,
    configVersion: current.configVersion + 1,
    configHash: computeAutoSignalConfigHash(defaults),
    updatedAt: new Date().toISOString(),
    storageType: 'SERVER_PERSISTENT',
    executionEnabled: false,
    signalApprovedDefault: false,
  };
  writeStoredConfig(stored);
  return stored;
}

export function hasCustomSavedAutoSignalConfig(): boolean {
  try {
    return fs.existsSync(getConfigFilePath());
  } catch {
    return false;
  }
}

export function restoreAutoSignalConfigFromCloud(incoming: unknown): {
  restored: boolean;
  stored: StoredAutoSignalConfig;
} {
  const current = loadAutoSignalConfig();
  const hasLocalFile = hasCustomSavedAutoSignalConfig();

  if (!incoming || typeof incoming !== 'object') {
    return { restored: false, stored: current };
  }

  const candidate = incoming as Partial<StoredAutoSignalConfig>;
  const rawConfig = candidate.config ?? incoming;
  const validated = validateAutoSignalConfig(rawConfig);
  if (!validated.valid) {
    return { restored: false, stored: current };
  }

  const cloudVersion =
    typeof candidate.configVersion === 'number' && Number.isFinite(candidate.configVersion)
      ? Math.max(1, Math.round(candidate.configVersion))
      : 1;
  const cloudHash = computeAutoSignalConfigHash(validated.config);

  const shouldRestore =
    (!hasLocalFile && cloudHash !== current.configHash) ||
    (cloudVersion > current.configVersion && cloudHash !== current.configHash);

  if (!shouldRestore) {
    return { restored: false, stored: current };
  }

  const stored: StoredAutoSignalConfig = {
    config: validated.config,
    configVersion: Math.max(cloudVersion, current.configVersion + 1),
    configHash: cloudHash,
    updatedAt: new Date().toISOString(),
    storageType: 'SERVER_PERSISTENT',
    executionEnabled: false,
    signalApprovedDefault: false,
  };
  writeStoredConfig(stored);
  return { restored: true, stored };
}

export interface AutoSignalConfigConsistencyReport {
  consistent: boolean;
  warnings: string[];
  quotaSum: number;
  maxAssetsPerScan: number;
  profile: ScanProfileMode;
  differsFromDefaultProfile: boolean;
  differsFromDefaultMaxAssets: boolean;
}

/**
 * Pure read-only consistency audit for an AutoSignalConfig. Never mutates persisted runtime state.
 */
export function inspectAutoSignalConfigConsistency(
  config: AutoSignalConfig
): AutoSignalConfigConsistencyReport {
  const warnings: string[] = [];
  const pq = config.scanning.profileQuotas ?? { major: 5, midCap: 7, microCap: 6 };
  const quotaSum = pq.major + pq.midCap + pq.microCap;
  const maxAssetsPerScan = config.scanning.maxAssetsPerScan;

  if (quotaSum > maxAssetsPerScan) {
    warnings.push(
      `scanning.profileQuotas sum (${quotaSum}) exceeds scanning.maxAssetsPerScan (${maxAssetsPerScan}); selection will cap at ${maxAssetsPerScan}.`
    );
  }
  if (config.scanning.profile === 'ALL' && (pq.major === 0 || pq.midCap === 0 || pq.microCap === 0)) {
    warnings.push(
      `scanning.profile is ALL but at least one profile quota is 0 (major=${pq.major}, midCap=${pq.midCap}, microCap=${pq.microCap}); zero-quota profiles will be skipped as configured.`
    );
  }
  const differsFromDefaultProfile = config.scanning.profile !== DEFAULT_AUTO_SIGNAL_CONFIG.scanning.profile;
  if (differsFromDefaultProfile) {
    warnings.push(
      `Saved scanning.profile (${config.scanning.profile}) differs from tracked default (${DEFAULT_AUTO_SIGNAL_CONFIG.scanning.profile}).`
    );
  }
  const differsFromDefaultMaxAssets =
    config.scanning.maxAssetsPerScan !== DEFAULT_AUTO_SIGNAL_CONFIG.scanning.maxAssetsPerScan;
  if (differsFromDefaultMaxAssets) {
    warnings.push(
      `Saved scanning.maxAssetsPerScan (${config.scanning.maxAssetsPerScan}) differs from tracked default (${DEFAULT_AUTO_SIGNAL_CONFIG.scanning.maxAssetsPerScan}).`
    );
  }

  return {
    consistent: warnings.length === 0,
    warnings,
    quotaSum,
    maxAssetsPerScan,
    profile: config.scanning.profile,
    differsFromDefaultProfile,
    differsFromDefaultMaxAssets,
  };
}

export interface ProfileActivationDescriptor {
  profile: ScanProfileMode;
  activatesMajor: boolean;
  activatesMidCap: boolean;
  activatesMicroCap: boolean;
  activatesLegacySmallCap: boolean;
  description: string;
}

export const SCAN_PROFILE_BEHAVIOR: Record<ScanProfileMode, ProfileActivationDescriptor> = {
  ALL: {
    profile: 'ALL',
    activatesMajor: true,
    activatesMidCap: true,
    activatesMicroCap: true,
    activatesLegacySmallCap: false,
    description: 'Scans all three profiles (MAJOR_COINS, MID_CAP $50M–$500M, MICRO_CAP $1M–$50M) using profileQuotas.',
  },
  BOTH: {
    profile: 'BOTH',
    activatesMajor: true,
    activatesMidCap: false,
    activatesMicroCap: true,
    activatesLegacySmallCap: true,
    description: 'Legacy mode: scans MAJOR_COINS + SMALL_CAP_FUTURES/MICRO_CAP ONLY. MID_CAP ($50M–$500M) is NOT activated.',
  },
  MAJOR_COINS: {
    profile: 'MAJOR_COINS',
    activatesMajor: true,
    activatesMidCap: false,
    activatesMicroCap: false,
    activatesLegacySmallCap: false,
    description: 'Scans MAJOR_COINS watchlist only.',
  },
  MID_CAP: {
    profile: 'MID_CAP',
    activatesMajor: false,
    activatesMidCap: true,
    activatesMicroCap: false,
    activatesLegacySmallCap: false,
    description: 'Scans MID_CAP ($50M–$500M) only.',
  },
  MICRO_CAP: {
    profile: 'MICRO_CAP',
    activatesMajor: false,
    activatesMidCap: false,
    activatesMicroCap: true,
    activatesLegacySmallCap: false,
    description: 'Scans MICRO_CAP ($1M–$50M) only.',
  },
  SMALL_CAP_FUTURES: {
    profile: 'SMALL_CAP_FUTURES',
    activatesMajor: false,
    activatesMidCap: false,
    activatesMicroCap: true,
    activatesLegacySmallCap: true,
    description: 'Legacy mode: scans SMALL_CAP_FUTURES only.',
  },
};

export interface ScannerConfigMigrationPreview {
  current: {
    profile: ScanProfileMode;
    maxAssetsPerScan: number;
    profileQuotas: { major: number; midCap: number; microCap: number };
    quotaSum: number;
    activatedProfiles: ProfileActivationDescriptor;
  };
  proposed: {
    profile: ScanProfileMode;
    maxAssetsPerScan: number;
    profileQuotas: { major: number; midCap: number; microCap: number };
    quotaSum: number;
    activatedProfiles: ProfileActivationDescriptor;
  };
  changes: Array<{ field: string; oldValue: string | number; proposedValue: string | number; reason: string }>;
  consistencyWarnings: string[];
  migrationRecommended: boolean;
  requiresUserConfirmation: true;
  applied: false;
  note: string;
}

/**
 * Pure read-only migration preview for saved scanner configuration.
 * NEVER modifies data/auto-signal-config.json on disk.
 */
export function buildScannerConfigMigrationPreview(
  config?: AutoSignalConfig
): ScannerConfigMigrationPreview {
  const effective = config ?? loadAutoSignalConfig().config;
  const pq = effective.scanning.profileQuotas ?? { major: 5, midCap: 7, microCap: 6 };
  const quotaSum = pq.major + pq.midCap + pq.microCap;
  const consistency = inspectAutoSignalConfigConsistency(effective);

  const proposedProfile: ScanProfileMode =
    effective.scanning.profile === 'BOTH' ? 'ALL' : effective.scanning.profile;
  const proposedMaxAssets = Math.max(effective.scanning.maxAssetsPerScan, quotaSum);
  const proposedQuotas = { ...pq };

  const changes: ScannerConfigMigrationPreview['changes'] = [];
  if (proposedProfile !== effective.scanning.profile) {
    changes.push({
      field: 'scanning.profile',
      oldValue: effective.scanning.profile,
      proposedValue: proposedProfile,
      reason: 'BOTH leaves MID_CAP ($50M–$500M) inactive; ALL activates MAJOR_COINS, MID_CAP, and MICRO_CAP together.',
    });
  }
  if (proposedMaxAssets !== effective.scanning.maxAssetsPerScan) {
    changes.push({
      field: 'scanning.maxAssetsPerScan',
      oldValue: effective.scanning.maxAssetsPerScan,
      proposedValue: proposedMaxAssets,
      reason: `profileQuotas sum (${quotaSum}) exceeds maxAssetsPerScan (${effective.scanning.maxAssetsPerScan}).`,
    });
  }

  return {
    current: {
      profile: effective.scanning.profile,
      maxAssetsPerScan: effective.scanning.maxAssetsPerScan,
      profileQuotas: { ...pq },
      quotaSum,
      activatedProfiles: SCAN_PROFILE_BEHAVIOR[effective.scanning.profile],
    },
    proposed: {
      profile: proposedProfile,
      maxAssetsPerScan: proposedMaxAssets,
      profileQuotas: proposedQuotas,
      quotaSum: proposedQuotas.major + proposedQuotas.midCap + proposedQuotas.microCap,
      activatedProfiles: SCAN_PROFILE_BEHAVIOR[proposedProfile],
    },
    changes,
    consistencyWarnings: consistency.warnings,
    migrationRecommended: changes.length > 0,
    requiresUserConfirmation: true,
    applied: false,
    note: 'Read-only preview only. Saved runtime configuration (data/auto-signal-config.json) has NOT been modified.',
  };
}



