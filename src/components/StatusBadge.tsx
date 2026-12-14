import React from 'react';

export type SemanticTone = 'pass' | 'fail' | 'warn' | 'neutral';

const TONE_CLASSES: Record<SemanticTone, string> = {
  pass: 'text-emerald-400 border-emerald-500/30 bg-emerald-500/10',
  fail: 'text-rose-400 border-rose-500/30 bg-rose-500/10',
  warn: 'text-amber-400 border-amber-500/30 bg-amber-500/10',
  neutral: 'text-slate-400 border-slate-600/40 bg-slate-800/60',
};

export function inferTone(value: string): SemanticTone {
  const upper = value.toUpperCase();
  if (
    ['PASS', 'PASSED', 'MATCHED', 'ALIGNED', 'OPERATIONAL', 'FILTERS_PASSED', 'WIN', 'COMPLETED', 'DELIVERED', 'LOGGED', 'BULLISH', 'LONG', 'VERIFIED'].includes(
      upper
    )
  ) {
    return 'pass';
  }
  if (
    ['FAIL', 'FAILED', 'BLOCKED', 'REJECTED', 'LOSS', 'CONFLICTING', 'UNAVAILABLE', 'BEARISH', 'SHORT', 'EXCLUDED', 'UNVERIFIED'].includes(
      upper
    )
  ) {
    return upper === 'UNAVAILABLE' ? 'neutral' : 'fail';
  }
  if (
    ['AMBIGUOUS', 'DEGRADED', 'MIXED', 'NOT_ALIGNED', 'SUPPRESSED_COOLDOWN', 'WARNING', 'STALE', 'UNMATCHED', 'DISABLED_NO_CREDENTIALS'].includes(
      upper
    )
  ) {
    return 'warn';
  }
  return 'neutral';
}

interface StatusBadgeProps {
  label: string;
  tone?: SemanticTone;
  className?: string;
}

export const StatusBadge: React.FC<StatusBadgeProps> = ({ label, tone, className = '' }) => {
  const resolved = tone ?? inferTone(label);
  return (
    <span
      className={`inline-flex items-center px-2 py-0.5 text-[11px] font-mono font-medium tracking-wide border rounded ${TONE_CLASSES[resolved]} whitespace-nowrap shrink-0 ${className}`}
    >
      {label}
    </span>
  );
};
