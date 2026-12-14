import React from 'react';
import { AlertTriangle, Info, Loader2 } from 'lucide-react';
import { StatusBadge, type SemanticTone } from './StatusBadge.tsx';

interface TerminalCardProps {
  title?: string;
  subtitle?: string;
  action?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
  noPadding?: boolean;
}

export const TerminalCard: React.FC<TerminalCardProps> = ({
  title,
  subtitle,
  action,
  children,
  className = '',
  noPadding = false,
}) => (
  <section className={`bg-[#0C1425] border border-[#1E2E4A] rounded ${className}`}>
    {(title || action) && (
      <div className="px-4 py-3 border-b border-[#1A2844] flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          {title && <h2 className="text-sm font-semibold text-slate-100 truncate">{title}</h2>}
          {subtitle && <p className="text-[11px] text-slate-400 mt-0.5">{subtitle}</p>}
        </div>
        {action && <div className="shrink-0">{action}</div>}
      </div>
    )}
    <div className={noPadding ? '' : 'p-4'}>{children}</div>
  </section>
);

interface MetricTileProps {
  label: string;
  value: string;
  detail?: string;
  tone?: 'default' | 'positive' | 'negative' | 'accent';
}

export const MetricTile: React.FC<MetricTileProps> = ({ label, value, detail, tone = 'default' }) => {
  const valColor =
    tone === 'positive'
      ? 'text-emerald-400'
      : tone === 'negative'
        ? 'text-rose-400'
        : tone === 'accent'
          ? 'text-teal-300'
          : 'text-slate-100';

  return (
    <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4">
      <div className="text-xs text-slate-400">{label}</div>
      <div className={`mt-2 text-2xl font-semibold tabular ${valColor}`}>{value}</div>
      {detail && <div className="mt-1.5 text-xs text-slate-500 truncate">{detail}</div>}
    </div>
  );
};

interface ActionButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'primary' | 'secondary' | 'danger' | 'ghost';
  loading?: boolean;
}

export const ActionButton: React.FC<ActionButtonProps> = ({
  variant = 'primary',
  loading = false,
  disabled,
  children,
  className = '',
  ...rest
}) => {
  const styles: Record<NonNullable<ActionButtonProps['variant']>, string> = {
    primary: 'bg-teal-600 hover:bg-teal-500 text-slate-950 font-semibold border border-transparent',
    secondary: 'bg-[#132038] hover:bg-[#1C2E52] text-slate-200 border border-[#243656]',
    danger: 'bg-rose-600 hover:bg-rose-500 text-white font-medium border border-transparent',
    ghost: 'bg-transparent hover:bg-[#111C33] text-slate-300 border border-transparent',
  };

  return (
    <button
      {...rest}
      disabled={disabled || loading}
      className={`inline-flex items-center justify-center gap-1.5 px-3.5 py-1.5 text-xs rounded transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-teal-400 ${styles[variant]} ${className}`}
    >
      {loading && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
      {children}
    </button>
  );
};

interface SkeletonRowsProps {
  rows?: number;
  cols?: number;
}

export const SkeletonRows: React.FC<SkeletonRowsProps> = ({ rows = 5, cols = 5 }) => (
  <div className="p-4 space-y-2.5" aria-busy="true" aria-label="Loading data">
    {Array.from({ length: rows }).map((_, r) => (
      <div key={r} className="grid gap-3" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}>
        {Array.from({ length: cols }).map((__, c) => (
          <div key={c} className="h-4 bg-[#15223D] rounded opacity-70" />
        ))}
      </div>
    ))}
  </div>
);

interface EmptyStateProps {
  title: string;
  description: string;
  action?: React.ReactNode;
}

export const EmptyState: React.FC<EmptyStateProps> = ({ title, description, action }) => (
  <div className="p-8 text-center space-y-2">
    <div className="text-sm font-medium text-slate-200">{title}</div>
    <p className="text-xs text-slate-400 max-w-lg mx-auto leading-relaxed">{description}</p>
    {action && <div className="pt-2">{action}</div>}
  </div>
);

interface ErrorBannerProps {
  title?: string;
  message: string;
  onRetry?: () => void;
}

export const ErrorBanner: React.FC<ErrorBannerProps> = ({ title = 'Error', message, onRetry }) => (
  <div className="bg-rose-950/35 border border-rose-500/40 rounded p-3.5 flex flex-wrap items-center justify-between gap-3 text-xs text-rose-200">
    <div className="flex items-start gap-2.5 min-w-0">
      <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
      <div className="min-w-0">
        <div className="font-semibold text-rose-100">{title}</div>
        <div className="text-rose-200/90 mt-0.5 break-words">{message}</div>
      </div>
    </div>
    {onRetry && (
      <ActionButton variant="secondary" onClick={onRetry}>
        Retry
      </ActionButton>
    )}
  </div>
);

interface TooltipProps {
  text: string;
  children: React.ReactNode;
}

export const Tooltip: React.FC<TooltipProps> = ({ text, children }) => (
  <span className="inline-flex items-center gap-1 group relative" title={text}>
    {children}
    <Info className="w-3 h-3 text-slate-500 group-hover:text-teal-400 shrink-0" />
  </span>
);

export interface CapabilityStatusRow {
  module: string;
  status: 'ACTIVE' | 'PLANNED' | 'DISABLED' | 'LOCAL_ONLY';
  tone: SemanticTone;
  detail: string;
}

export const PLATFORM_CAPABILITY_MATRIX: CapabilityStatusRow[] = [
  {
    module: 'Public Exchange REST Adapters (Binance, Bybit, Bitget, OKX)',
    status: 'ACTIVE',
    tone: 'pass',
    detail: 'On-demand public REST endpoints for contracts, tickers, OHLCV, order books, funding, and OI',
  },
  {
    module: 'Deterministic Analysis, MTF, Liquidity, Funding & 13-Check Verifier',
    status: 'ACTIVE',
    tone: 'pass',
    detail: 'Fail-closed closed-candle engines running server-side with unit test coverage',
  },
  {
    module: 'Persistent Historical OHLCV Storage, Paper Trading & Walk-Forward Backtesting',
    status: 'ACTIVE',
    tone: 'pass',
    detail: 'Server-persisted closed-candle archives, simulated paper ledger with mark-to-market unrealized P&L, and causal OOS/walk-forward testing',
  },
  {
    module: 'Research-Only Telegram Alerts, Cooldowns & System Health Monitoring',
    status: 'ACTIVE',
    tone: 'pass',
    detail: 'Server-persisted alert history, duplicate suppression, retry flow, API/provider/storage health probes, and server-only secret isolation',
  },
  {
    module: 'WebSocket Real-Time Market Streaming',
    status: 'PLANNED',
    tone: 'neutral',
    detail: 'Planned for a later phase after REST reliability validation; currently on-demand REST only',
  },
  {
    module: 'Scheduled Automated Background Scanner',
    status: 'DISABLED',
    tone: 'warn',
    detail: 'Disabled by default; manual on-demand 15-step scanning is active',
  },
  {
    module: 'Multi-User Cloud Database & Authentication',
    status: 'PLANNED',
    tone: 'neutral',
    detail: 'Single-workspace server-persistent disk storage active for historical candles, paper trades, backtests & alerts; watchlist/settings stored browser-locally',
  },
  {
    module: 'Live Exchange Order Execution & Trading Keys',
    status: 'DISABLED',
    tone: 'fail',
    detail: 'Permanently disabled (signal_approved=false, execution_enabled=false)',
  },
];

export const CapabilityMatrixTable: React.FC = () => (
  <div className="overflow-x-auto">
    <table className="w-full text-xs">
      <thead>
        <tr className="border-b border-[#1A2844] text-slate-400 text-left bg-[#0A1120]">
          <th className="py-2.5 px-4 font-medium">Module / Capability</th>
          <th className="py-2.5 px-3 font-medium">Status</th>
          <th className="py-2.5 px-4 font-medium">Operational Scope</th>
        </tr>
      </thead>
      <tbody className="divide-y divide-[#15223D]">
        {PLATFORM_CAPABILITY_MATRIX.map((row) => (
          <tr key={row.module} className="hover:bg-[#111C33]">
            <td className="py-2.5 px-4 font-medium text-slate-200">{row.module}</td>
            <td className="py-2.5 px-3">
              <StatusBadge label={row.status} tone={row.tone} />
            </td>
            <td className="py-2.5 px-4 text-slate-400">{row.detail}</td>
          </tr>
        ))}
      </tbody>
    </table>
  </div>
);
