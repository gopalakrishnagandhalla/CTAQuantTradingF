import React from 'react';
import {
  Activity,
  BarChart3,
  Bell,
  BookOpen,
  ChevronLeft,
  ChevronRight,
  Compass,
  Database,
  FileSearch2,
  FlaskConical,
  GitCompare,
  Layers,
  LayoutDashboard,
  LineChart,
  Radar,
  Radio,
  Server,
  Settings,
  Star,
  Target,
  Users,
  Wallet,
  X,
} from 'lucide-react';
import { useFirebaseAuth } from '../context/FirebaseAuthContext.tsx';

export type NavSectionId =
  | 'overview'
  | 'discovery'
  | 'futures-universe'
  | 'instrument-mapping'
  | 'market-data'
  | 'analysis-lab'
  | 'signal-center'
  | 'scanner'
  | 'multi-exchange'
  | 'watchlist'
  | 'journal'
  | 'paper-trading'
  | 'crowd-fade'
  | 'backtesting'
  | 'telegram-scorecard'
  | 'performance'
  | 'signal-audit'
  | 'alerts'
  | 'system-status'
  | 'settings';

export interface NavItem {
  id: NavSectionId;
  label: string;
  group: 'Intelligence' | 'Research Workflow' | 'Evaluation' | 'Operations';
  icon: React.ComponentType<{ className?: string }>;
}

export const NAV_ITEMS: NavItem[] = [
  { id: 'overview', label: 'Overview', group: 'Intelligence', icon: LayoutDashboard },
  { id: 'discovery', label: 'Coin Discovery', group: 'Intelligence', icon: Compass },
  { id: 'futures-universe', label: 'Futures Universe', group: 'Intelligence', icon: Layers },
  { id: 'instrument-mapping', label: 'Instrument Mapping', group: 'Intelligence', icon: Database },
  { id: 'market-data', label: 'Market Data', group: 'Intelligence', icon: Activity },
  { id: 'analysis-lab', label: 'Analysis Lab', group: 'Research Workflow', icon: FlaskConical },
  { id: 'signal-center', label: 'Signal Center', group: 'Research Workflow', icon: Radio },
  { id: 'scanner', label: 'Live Market Scanner', group: 'Research Workflow', icon: Radar },
  { id: 'multi-exchange', label: 'Multi-Exchange Intel', group: 'Research Workflow', icon: GitCompare },
  { id: 'watchlist', label: 'Watchlist', group: 'Research Workflow', icon: Star },
  { id: 'journal', label: 'Research Journal', group: 'Research Workflow', icon: BookOpen },
  { id: 'paper-trading', label: 'Paper Trading', group: 'Evaluation', icon: Wallet },
  { id: 'crowd-fade', label: 'Crowd Fade (Paper)', group: 'Evaluation', icon: Users },
  { id: 'backtesting', label: 'Backtesting', group: 'Evaluation', icon: LineChart },
  { id: 'telegram-scorecard', label: 'Telegram Scorecard', group: 'Evaluation', icon: Target },
  { id: 'performance', label: 'Performance Analytics', group: 'Evaluation', icon: BarChart3 },
  { id: 'signal-audit', label: 'Signal Quality Audit', group: 'Evaluation', icon: FileSearch2 },
  { id: 'alerts', label: 'Alerts', group: 'Operations', icon: Bell },
  { id: 'system-status', label: 'System Status', group: 'Operations', icon: Server },
  { id: 'settings', label: 'Settings', group: 'Operations', icon: Settings },
];

interface SidebarProps {
  activeSection: NavSectionId;
  onSelect: (id: NavSectionId) => void;
  collapsed: boolean;
  onToggleCollapse: () => void;
  mobileOpen: boolean;
  onCloseMobile: () => void;
}

const GROUPS: NavItem['group'][] = ['Intelligence', 'Research Workflow', 'Evaluation', 'Operations'];

export const Sidebar: React.FC<SidebarProps> = ({
  activeSection,
  onSelect,
  collapsed,
  onToggleCollapse,
  mobileOpen,
  onCloseMobile,
}) => {
  const { user, cloudStatus } = useFirebaseAuth();

  const renderNav = (isMobile: boolean) => (
    <div className="flex flex-col h-full bg-[#0A1120] border-r border-[#1A2844]">
      <div className="flex items-center justify-between px-4 h-14 border-b border-[#1A2844] shrink-0">
        {(!collapsed || isMobile) && (
          <div className="min-w-0">
            <div className="text-sm font-bold tracking-tight text-slate-100 truncate">CTAQuantTrading</div>
            <div className="text-[11px] text-slate-400 truncate">Research Terminal</div>
          </div>
        )}
        {isMobile ? (
          <button
            type="button"
            onClick={onCloseMobile}
            aria-label="Close navigation menu"
            className="p-1.5 text-slate-400 hover:text-slate-100 rounded cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        ) : (
          <button
            type="button"
            onClick={onToggleCollapse}
            aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            className="p-1.5 text-slate-400 hover:text-slate-100 rounded cursor-pointer ml-auto"
          >
            {collapsed ? <ChevronRight className="w-4 h-4" /> : <ChevronLeft className="w-4 h-4" />}
          </button>
        )}
      </div>

      <nav className="flex-1 overflow-y-auto py-3 px-2 space-y-4" aria-label="Primary navigation">
        {GROUPS.map((group) => {
          const items = NAV_ITEMS.filter((item) => item.group === group);
          return (
            <div key={group}>
              {(!collapsed || isMobile) && (
                <div className="px-2.5 pb-1.5 text-[11px] font-medium text-slate-500">{group}</div>
              )}
              <ul className="space-y-0.5">
                {items.map((item) => {
                  const Icon = item.icon;
                  const active = activeSection === item.id;
                  return (
                    <li key={item.id}>
                      <button
                        type="button"
                        onClick={() => {
                          onSelect(item.id);
                          if (isMobile) onCloseMobile();
                        }}
                        title={collapsed && !isMobile ? item.label : undefined}
                        className={`w-full flex items-center gap-2.5 px-2.5 py-2 text-[13px] rounded transition-colors cursor-pointer whitespace-nowrap ${
                          active
                            ? 'bg-teal-500/12 text-teal-300 font-medium border border-teal-500/25'
                            : 'text-slate-300 hover:bg-[#111C33] hover:text-slate-100 border border-transparent'
                        }`}
                      >
                        <Icon className={`w-4 h-4 shrink-0 ${active ? 'text-teal-400' : 'text-slate-400'}`} />
                        {(!collapsed || isMobile) && <span className="truncate">{item.label}</span>}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          );
        })}
      </nav>

      {(!collapsed || isMobile) && (
        <div className="px-4 py-3 border-t border-[#1A2844] text-[11px] text-slate-400 leading-snug shrink-0 space-y-1">
          <div className="font-medium text-slate-300">Research-Only Mode</div>
          <div className="text-slate-500">Live execution disabled · No trading keys</div>
          <div className="pt-1 border-t border-[#1A2844]/70 truncate">
            {user ? (
              <span className={cloudStatus === 'error' || cloudStatus === 'offline' ? 'text-rose-300' : 'text-emerald-300'}>
                Cloud Sync: {user.email ?? 'Signed In'}
              </span>
            ) : (
              <span className="text-slate-500">Local mode · Sign in for cloud sync</span>
            )}
          </div>
        </div>
      )}
    </div>
  );

  return (
    <>
      <aside
        className={`hidden lg:block shrink-0 transition-all duration-150 ${
          collapsed ? 'w-14' : 'w-60'
        }`}
      >
        <div className="sticky top-0 h-screen">{renderNav(false)}</div>
      </aside>

      {mobileOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div className="w-64 max-w-[82vw] h-full">{renderNav(true)}</div>
          <button
            type="button"
            aria-label="Dismiss navigation drawer"
            className="flex-1 bg-black/65"
            onClick={onCloseMobile}
          />
        </div>
      )}
    </>
  );
};
