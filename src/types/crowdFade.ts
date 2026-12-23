export type CrowdFadeExitReason = 'TARGET' | 'STOP' | 'TIME';
export type CrowdFadeAlertState = 'PENDING' | 'SENT' | 'FAILED' | 'OFF' | 'EXPIRED';

export interface CrowdFadeAlert {
  state: CrowdFadeAlertState;
  attempts: number;
  error: string | null;
}

/** One simulated position. Nothing here is ever sent to an exchange. */
export interface CrowdFadeTrade {
  id: string;
  asset: string;
  symbol: string;
  direction: 'LONG' | 'SHORT';
  /** Hour stamp of the long/short reading that crossed the threshold. */
  signalHourMs: number;
  longShortRatio: number;
  zScore: number;
  openedAtMs: number;
  expiresAtMs: number;
  entryPrice: number;
  stopPrice: number;
  targetPrice: number;
  /** Entry-to-stop distance as a fraction of entry. */
  riskFraction: number;
  /** Price path has been checked up to this minute. */
  checkedUntilMs: number;
  lastPrice: number;
  status: 'OPEN' | 'CLOSED';
  exitReason: CrowdFadeExitReason | null;
  exitPrice: number | null;
  closedAtMs: number | null;
  grossR: number | null;
  costR: number;
  /** Funding received (+) or paid (-); null until it has been read from the exchange. */
  fundingR: number | null;
  netR: number | null;
  openAlert: CrowdFadeAlert;
  closeAlert: CrowdFadeAlert | null;
}

export interface CrowdFadeStats {
  closed: number;
  open: number;
  winRatePct: number | null;
  fullTargetPct: number | null;
  averageNetR: number | null;
  totalNetR: number;
  maxDrawdownR: number;
  longestLosingRun: number;
  /** Closed trades needed before the result is worth judging. */
  reviewAfterTrades: number;
}

export interface CrowdFadeAssetState {
  asset: string;
  readingHourMs: number | null;
  longShortRatio: number | null;
  zScore: number | null;
  hoursOfHistory: number;
  error: string | null;
}

export interface CrowdFadeReport {
  enabled: boolean;
  telegramReady: boolean;
  lastRunAtMs: number | null;
  assets: CrowdFadeAssetState[];
  stats: CrowdFadeStats;
  trades: CrowdFadeTrade[];
  signal_approved: false;
  execution_enabled: false;
}
