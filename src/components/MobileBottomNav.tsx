import React from 'react';
import { LayoutDashboard, Menu, Radio, Target } from 'lucide-react';
import type { NavSectionId } from './Sidebar.tsx';

interface MobileBottomNavProps {
  activeSection: NavSectionId;
  onSelect: (section: NavSectionId) => void;
  onOpenMenu: () => void;
}

export const MobileBottomNav: React.FC<MobileBottomNavProps> = ({
  activeSection,
  onSelect,
  onOpenMenu,
}) => {
  const items: Array<{
    id: 'overview' | 'telegram-scorecard' | 'signal-center';
    label: string;
    icon: React.ComponentType<{ className?: string }>;
  }> = [
    { id: 'overview', label: 'Overview', icon: LayoutDashboard },
    { id: 'telegram-scorecard', label: 'Scorecard', icon: Target },
    { id: 'signal-center', label: 'Signals', icon: Radio },
  ];

  return (
    <nav
      aria-label="Mobile quick navigation"
      className="lg:hidden fixed bottom-0 left-0 right-0 z-40 h-12 bg-[#0A1120]/95 backdrop-blur border-t border-[#1A2844] grid grid-cols-4 items-center"
    >
      {items.map((item) => {
        const Icon = item.icon;
        const isActive = activeSection === item.id;
        return (
          <button
            key={item.id}
            type="button"
            onClick={() => onSelect(item.id)}
            className={`min-h-[44px] h-full flex flex-col items-center justify-center gap-0.5 text-[10px] font-medium leading-none transition-colors cursor-pointer ${
              isActive ? 'text-teal-300' : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <Icon className={`w-4 h-4 shrink-0 ${isActive ? 'text-teal-300' : 'text-slate-400'}`} />
            <span>{item.label}</span>
          </button>
        );
      })}
      <button
        type="button"
        onClick={onOpenMenu}
        className="min-h-[44px] h-full flex flex-col items-center justify-center gap-0.5 text-[10px] font-medium leading-none text-slate-400 hover:text-slate-200 transition-colors cursor-pointer"
      >
        <Menu className="w-4 h-4 shrink-0" />
        <span>More</span>
      </button>
    </nav>
  );
};
