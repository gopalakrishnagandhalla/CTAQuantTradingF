import React from 'react';
import { Cloud, CloudOff, LogIn, LogOut, Menu, RefreshCw } from 'lucide-react';
import { useAppState } from '../context/AppContext.tsx';
import { useFirebaseAuth } from '../context/FirebaseAuthContext.tsx';
import { PWAInstallButton } from './PWAControls.tsx';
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
  const { user, authReady, signingIn, cloudStatus, signInWithGoogle, signOutCloud } =
    useFirebaseAuth();
  const { syncCloudNow, wsConnectionState } = useAppState();

  const wsBadgeMeta =
    wsConnectionState === 'connected'
      ? { dot: 'bg-emerald-400', label: 'Live WS' }
      : wsConnectionState === 'connecting' || wsConnectionState === 'reconnecting'
        ? { dot: 'bg-amber-400 animate-pulse', label: wsConnectionState === 'reconnecting' ? 'WS Reconnecting' : 'WS Connecting' }
        : { dot: 'bg-rose-400', label: 'WS Offline' };

  const statusToneClass =
    cloudStatus === 'synced'
      ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-300'
      : cloudStatus === 'syncing'
        ? 'border-amber-500/35 bg-amber-500/10 text-amber-300'
        : cloudStatus === 'error' || cloudStatus === 'offline'
          ? 'border-rose-500/35 bg-rose-500/10 text-rose-300'
          : 'border-[#243656] bg-[#132038] text-slate-300';

  const statusLabel =
    cloudStatus === 'synced'
      ? 'Cloud Synced'
      : cloudStatus === 'syncing'
        ? 'Syncing...'
        : cloudStatus === 'offline'
          ? 'Cloud Offline'
          : cloudStatus === 'error'
            ? 'Sync Retry'
            : 'Checking...';

  return (
    <header className="sticky top-0 z-30 h-12 sm:h-14 bg-[#0A1120]/95 backdrop-blur border-b border-[#1A2844] px-3 sm:px-4 lg:px-6 flex items-center justify-between gap-2 sm:gap-3">
      <div className="flex items-center gap-2 sm:gap-3 min-w-0">
        <button
          type="button"
          onClick={onOpenMobileMenu}
          aria-label="Open navigation menu"
          className="lg:hidden min-h-[44px] min-w-[44px] -ml-2 flex items-center justify-center text-slate-300 hover:text-white rounded cursor-pointer shrink-0"
        >
          <Menu className="w-5 h-5" />
        </button>
        <div className="flex items-center gap-2 text-sm min-w-0">
          <span className="text-slate-500 hidden sm:inline whitespace-nowrap">CTAQuantTrading</span>
          <span className="text-slate-600 hidden sm:inline">/</span>
          <span className="font-semibold text-slate-100 truncate">{current?.label ?? 'Overview'}</span>
        </div>
      </div>

      <div className="flex items-center gap-1.5 sm:gap-2.5 shrink-0">
        <span className="hidden xl:inline-flex items-center gap-1.5 text-xs text-slate-400 tabular whitespace-nowrap mr-1">
          <span>Display TZ: {timezone}</span>
          <span aria-hidden="true">·</span>
          <span className={`inline-block w-1.5 h-1.5 rounded-full ${wsBadgeMeta.dot}`} />
          <span className={wsConnectionState === 'connected' ? 'text-emerald-300' : 'text-slate-300'}>
            {wsBadgeMeta.label}
          </span>
        </span>

        <PWAInstallButton />

        {user ? (
          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void syncCloudNow()}
              title={`Signed in as ${user.email ?? 'Google User'} · Click to sync now`}
              className={`inline-flex items-center gap-1.5 px-2 sm:px-2.5 py-1.5 min-h-[36px] text-xs font-medium border rounded transition-colors cursor-pointer whitespace-nowrap shrink-0 ${statusToneClass}`}
            >
              {cloudStatus === 'offline' || cloudStatus === 'error' ? (
                <CloudOff className="w-3.5 h-3.5 shrink-0" />
              ) : (
                <Cloud className={`w-3.5 h-3.5 shrink-0 ${cloudStatus === 'syncing' ? 'animate-pulse' : ''}`} />
              )}
              <span className="hidden sm:inline">{statusLabel}</span>
            </button>
            <button
              type="button"
              onClick={() => void signOutCloud()}
              title={`Sign out (${user.email ?? 'Google'})`}
              className="hidden sm:inline-flex items-center gap-1.5 px-2.5 py-1.5 min-h-[36px] text-xs font-medium bg-[#132038] hover:bg-[#1C2E52] border border-[#243656] text-slate-300 rounded transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span className="hidden md:inline">Sign Out</span>
            </button>
          </div>
        ) : (
          <button
            type="button"
            disabled={!authReady || signingIn}
            onClick={() => void signInWithGoogle()}
            title="Sign in with Google for Always-On Cloud Database & Cross-Device Sync"
            className="inline-flex items-center gap-1.5 px-2 sm:px-2.5 py-1.5 min-h-[36px] text-xs font-medium bg-[#132038] hover:bg-[#1C2E52] disabled:opacity-50 border border-[#243656] text-slate-200 rounded transition-colors cursor-pointer whitespace-nowrap shrink-0"
          >
            <LogIn className="w-3.5 h-3.5 text-teal-400 shrink-0" />
            <span className="hidden sm:inline">{signingIn ? 'Signing In...' : 'Cloud Sync Sign-In'}</span>
            <span className="sm:hidden">{signingIn ? '...' : 'Sync'}</span>
          </button>
        )}

        {onRefresh && (
          <button
            type="button"
            onClick={onRefresh}
            disabled={refreshing}
            aria-label="Refresh terminal data"
            className="inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 min-h-[36px] text-xs font-medium bg-teal-600 hover:bg-teal-500 disabled:opacity-50 text-slate-950 rounded transition-colors cursor-pointer whitespace-nowrap shrink-0"
          >
            <RefreshCw className={`w-3.5 h-3.5 shrink-0 ${refreshing ? 'animate-spin' : ''}`} />
            <span className="hidden sm:inline">{refreshing ? 'Refreshing' : 'Refresh Data'}</span>
            <span className="sm:hidden">{refreshing ? '...' : 'Refresh'}</span>
          </button>
        )}
      </div>
    </header>
  );
};

