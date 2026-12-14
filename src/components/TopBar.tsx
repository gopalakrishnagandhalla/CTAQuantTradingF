import React from 'react';
import { Menu, RefreshCw } from 'lucide-react';
import type { NavSectionId } from './Sidebar.tsx';
import { NAV_ITEMS } from './Sidebar.tsx';

interface TopBarProps {
  activeSection: NavSectionId;
  timezone: string;
  onOpenMobileMenu: () => void;
  onRefresh?: () => void;
  refreshing?: boolean;
}

export const TopBar: React.FC<TopBarProps> = ({
  activeSection,
  timezone,
  onOpenMobileMenu,
  onRefresh,
  refreshing = false,
}) => {
  const current = NAV_ITEMS.find((n) => n.id === activeSection);

  return (
    <header className="sticky top-0 z-30 h-14 bg-[#0A1120]/95 backdrop-blur border-b border-[#1A2844] px-4 lg:px-6 flex items-center justify-between gap-4">
      <div className="flex items-center gap-3 min-w-0">
        <button
          type="button"
          onClick={onOpenMobileMenu}
          aria-label="Open navigation menu"
          className="lg:hidden p-2 -ml-1 text-slate-300 hover:text-white rounded cursor-pointer"
        >
          <Menu className="w-5 h-5" />
        </button>
        <div className="flex items-center gap-2 text-sm min-w-0">
          <span className="text-slate-500 hidden sm:inline whitespace-nowrap">CTAQuantTrading</span>
          <span className="text-slate-600 hidden sm:inline">/</span>
          <span className="font-semibold text-slate-100 truncate">{current?.label ?? 'Overview'}</span>
        </div>
      </div>

      <div className="flex items-center gap-4 shrink-0">
        <span className="hidden md:inline text-xs text-slate-400 tabular whitespace-nowrap">
          Display TZ: {timezone} · On-Demand REST
        </span>
        {onRefresh && (
          <button
            type="button"
            onClick={onRefresh}
            disabled={refreshing}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-teal-600 hover:bg-teal-500 disabled:opacity-50 text-slate-950 rounded transition-colors cursor-pointer whitespace-nowrap shrink-0"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            {refreshing ? 'Refreshing' : 'Refresh Data'}
          </button>
        )}
      </div>
    </header>
  );
};
