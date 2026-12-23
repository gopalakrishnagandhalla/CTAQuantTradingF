import React, { useState } from 'react';
import { MobileBottomNav } from './components/MobileBottomNav.tsx';
import { OfflineIndicator } from './components/PWAControls.tsx';
import { Sidebar } from './components/Sidebar.tsx';
import { TopBar } from './components/TopBar.tsx';
import { AppProvider, useAppState } from './context/AppContext.tsx';
import { FirebaseAuthProvider, useFirebaseAuth } from './context/FirebaseAuthContext.tsx';
import { AnalysisLabPage } from './pages/AnalysisLabPage.tsx';
import { AlertsPage } from './pages/AlertsPage.tsx';
import { AutomatedSignalCenterPage } from './pages/AutomatedSignalCenterPage.tsx';
import { BacktestingPage } from './pages/BacktestingPage.tsx';
import { CrowdFadePage } from './pages/CrowdFadePage.tsx';
import { DiscoveryPage } from './pages/DiscoveryPage.tsx';
import { FuturesUniversePage } from './pages/FuturesUniversePage.tsx';
import { InstrumentMappingPage } from './pages/InstrumentMappingPage.tsx';
import { JournalPage } from './pages/JournalPage.tsx';
import { MarketDataPage } from './pages/MarketDataPage.tsx';
import { MultiExchangePage } from './pages/MultiExchangePage.tsx';
import { OverviewPage } from './pages/OverviewPage.tsx';
import { PaperTradingPage } from './pages/PaperTradingPage.tsx';
import { PerformancePage } from './pages/PerformancePage.tsx';
import { ScannerPage } from './pages/ScannerPage.tsx';
import { SettingsPage } from './pages/SettingsPage.tsx';
import { SignalAuditPage } from './pages/SignalAuditPage.tsx';
import { SystemStatusPage } from './pages/SystemStatusPage.tsx';
import { TelegramScorecardPage } from './pages/TelegramScorecardPage.tsx';
import { WatchlistPage } from './pages/WatchlistPage.tsx';

function formatBoundaryMessage(raw: string): string {
  try {
    const parsed = JSON.parse(raw) as { error?: string; operationType?: string; path?: string };
    if (parsed && typeof parsed.error === 'string') {
      const op = parsed.operationType ? ` (${parsed.operationType})` : '';
      const path = parsed.path ? ` on ${parsed.path}` : '';
      return `Cloud sync error${op}${path}: ${parsed.error}`;
    }
  } catch {
    // plain message
  }
  return raw || 'Unexpected interface error';
}

class AppErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { hasError: boolean; message: string }
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, message: '' };
  }

  static getDerivedStateFromError(error: Error) {
    return {
      hasError: true,
      message: formatBoundaryMessage(error.message || 'Unexpected interface error'),
    };
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-[#080E1A] text-slate-100 flex items-center justify-center p-6">
          <div className="max-w-md w-full bg-[#0C1425] border border-rose-500/40 rounded p-5 space-y-3">
            <h1 className="text-base font-semibold text-rose-300">Terminal View Error</h1>
            <p className="text-xs text-slate-300 leading-relaxed">{this.state.message}</p>
            <button
              type="button"
              onClick={() => this.setState({ hasError: false, message: '' })}
              className="px-3.5 py-1.5 text-xs font-semibold bg-teal-600 hover:bg-teal-500 text-slate-950 rounded cursor-pointer"
            >
              Recover View
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

function TerminalShell() {
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const { authError, clearAuthError } = useFirebaseAuth();

  const {
    activeSection,
    navigate,
    settings,
    updateSettings,
    watchlist,
    addWatchlistItem,
    removeWatchlistItem,
    toggleWatchlistFavourite,
    updateWatchlistTimeframe,
    updateWatchlistExchange,
    journal,
    saveReportToJournal,
    saveScannerCandidateToJournal,
    updateJournalEntry,
    paperTrades,
    paperUnrealized,
    paperMtmLoading,
    paperMtmRefreshedAt,
    refreshPaperMarkToMarket,
    openPaperTrade,
    closePaperTrade,
    updatePaperTradeJournal,
    createPaperTradeFromReport,
    historicalDatasets,
    refreshHistoricalDatasets,
    systemStatus,
    systemLoading,
    systemError,
    refreshSystemStatus,
    discoveryAssets,
    discoveryFetchedAt,
    discoveryError,
    discoveryLoading,
    fetchDiscovery,
    contracts,
    contractsErrors,
    contractsFetchedAt,
    contractsLoading,
    fetchContracts,
    mappings,
    mappingErrors,
    mappingFetchedAt,
    mappingLoading,
    fetchMappings,
    recentAnalyses,
    recordAnalysisReport,
    lastScannerRun,
    scannerHistory,
    recordScannerRun,
    lastBacktest,
    backtestHistory,
    setLastBacktest,
    recordBacktestResult,
    selectedExchange,
    selectedSymbol,
    selectedCompareAsset,
    openInAnalysis,
    openInMarketData,
    openInCompare,
    syncCloudNow,
  } = useAppState();

  const handleGlobalRefresh = () => {
    refreshSystemStatus();
    void syncCloudNow();
    if (activeSection === 'discovery') fetchDiscovery(true);
    if (activeSection === 'futures-universe') fetchContracts(true);
    if (activeSection === 'instrument-mapping') fetchMappings(1, true);
  };

  return (
    <div className="min-h-screen flex bg-[#080E1A] text-slate-100">
      <Sidebar
        activeSection={activeSection}
        onSelect={navigate}
        collapsed={sidebarCollapsed}
        onToggleCollapse={() => setSidebarCollapsed((v) => !v)}
        mobileOpen={mobileMenuOpen}
        onCloseMobile={() => setMobileMenuOpen(false)}
      />

      <div className="flex-1 min-w-0 flex flex-col">
        <TopBar
          activeSection={activeSection}
          timezone={settings.timezone}
          onOpenMobileMenu={() => setMobileMenuOpen(true)}
          onRefresh={handleGlobalRefresh}
          refreshing={systemLoading || discoveryLoading || contractsLoading || mappingLoading}
        />

        {authError && (
          <div className="bg-rose-950/50 border-b border-rose-500/40 px-4 lg:px-6 py-2 flex items-center justify-between gap-3 text-xs text-rose-200">
            <span>Cloud Authentication / Sync Notice: {authError}</span>
            <button
              type="button"
              onClick={clearAuthError}
              className="px-2 py-0.5 text-[11px] bg-rose-900/60 hover:bg-rose-800/70 border border-rose-500/40 rounded cursor-pointer whitespace-nowrap shrink-0"
            >
              Dismiss
            </button>
          </div>
        )}

        <main className="flex-1 p-4 pb-16 lg:p-6 lg:pb-6 max-w-[1600px] w-full mx-auto">
          {activeSection === 'overview' && (
            <OverviewPage
              systemStatus={systemStatus}
              discoveredAssets={discoveryAssets}
              contracts={contracts}
              recentAnalyses={recentAnalyses}
              lastScannerRun={lastScannerRun}
              watchlist={watchlist}
              journal={journal}
              paperTrades={paperTrades}
              settings={settings}
              onNavigate={navigate}
              onOpenInAnalysis={openInAnalysis}
            />
          )}

          {activeSection === 'discovery' && (
            <DiscoveryPage
              assets={discoveryAssets}
              fetchedAt={discoveryFetchedAt}
              error={discoveryError}
              loading={discoveryLoading}
              settings={settings}
              onFetch={fetchDiscovery}
              onSelectAssetForCompare={openInCompare}
            />
          )}

          {activeSection === 'futures-universe' && (
            <FuturesUniversePage
              contracts={contracts}
              errors={contractsErrors}
              fetchedAt={contractsFetchedAt}
              loading={contractsLoading}
              settings={settings}
              onFetch={fetchContracts}
              onInspectMarketData={openInMarketData}
              onOpenAnalysis={openInAnalysis}
            />
          )}

          {activeSection === 'instrument-mapping' && (
            <InstrumentMappingPage
              mappings={mappings}
              fetchedAt={mappingFetchedAt}
              errors={mappingErrors}
              loading={mappingLoading}
              settings={settings}
              onFetch={fetchMappings}
              onCompareAsset={openInCompare}
              onAnalyze={openInAnalysis}
            />
          )}

          {activeSection === 'market-data' && (
            <MarketDataPage
              initialExchange={selectedExchange}
              initialSymbol={selectedSymbol}
              settings={settings}
              onOpenAnalysis={openInAnalysis}
            />
          )}

          {activeSection === 'analysis-lab' && (
            <AnalysisLabPage
              initialExchange={selectedExchange}
              initialSymbol={selectedSymbol}
              settings={settings}
              onAnalysisCompleted={recordAnalysisReport}
              onSaveToJournal={saveReportToJournal}
              onAddToWatchlist={(ex, sym, canonical, tf) =>
                addWatchlistItem({
                  exchange: ex,
                  exchangeSymbol: sym,
                  canonicalAssetId: canonical,
                  timeframe: tf,
                  favourite: false,
                })
              }
              onCreatePaperTradeFromReport={createPaperTradeFromReport}
            />
          )}

          {activeSection === 'signal-center' && (
            <AutomatedSignalCenterPage
              settings={settings}
              onOpenAnalysis={openInAnalysis}
              onCompareAsset={openInCompare}
            />
          )}

          {activeSection === 'scanner' && (
            <ScannerPage
              lastRun={lastScannerRun}
              history={scannerHistory}
              settings={settings}
              onScanComplete={recordScannerRun}
              onOpenAnalysis={openInAnalysis}
              onCompareAsset={openInCompare}
              onAddToWatchlist={(ex, sym, canonical, tf) =>
                addWatchlistItem({
                  exchange: ex,
                  exchangeSymbol: sym,
                  canonicalAssetId: canonical,
                  timeframe: tf,
                  favourite: false,
                })
              }
              onSaveCandidateToJournal={saveScannerCandidateToJournal}
            />
          )}

          {activeSection === 'multi-exchange' && (
            <MultiExchangePage
              initialAsset={selectedCompareAsset}
              settings={settings}
              onOpenAnalysis={openInAnalysis}
              onAddToWatchlist={(ex, sym, canonical) =>
                addWatchlistItem({
                  exchange: ex,
                  exchangeSymbol: sym,
                  canonicalAssetId: canonical,
                  timeframe: settings.defaultTimeframe,
                  favourite: false,
                })
              }
            />
          )}

          {activeSection === 'watchlist' && (
            <WatchlistPage
              items={watchlist}
              settings={settings}
              onAdd={addWatchlistItem}
              onRemove={removeWatchlistItem}
              onToggleFavourite={toggleWatchlistFavourite}
              onUpdateTimeframe={updateWatchlistTimeframe}
              onUpdateExchange={updateWatchlistExchange}
              onOpenAnalysis={openInAnalysis}
              onOpenMarketData={openInMarketData}
              onCompareAsset={openInCompare}
            />
          )}

          {activeSection === 'journal' && (
            <JournalPage
              entries={journal}
              settings={settings}
              onUpdateEntry={updateJournalEntry}
              onOpenAnalysis={openInAnalysis}
            />
          )}

          {activeSection === 'paper-trading' && (
            <PaperTradingPage
              trades={paperTrades}
              unrealizedMap={paperUnrealized}
              mtmLoading={paperMtmLoading}
              mtmRefreshedAt={paperMtmRefreshedAt}
              settings={settings}
              onRefreshMtm={refreshPaperMarkToMarket}
              onOpenTrade={openPaperTrade}
              onCloseTrade={closePaperTrade}
              onUpdateJournal={updatePaperTradeJournal}
            />
          )}

          {activeSection === 'crowd-fade' && <CrowdFadePage settings={settings} />}

          {activeSection === 'backtesting' && (
            <BacktestingPage
              lastResult={lastBacktest}
              backtestHistory={backtestHistory}
              historicalDatasets={historicalDatasets}
              settings={settings}
              onResult={recordBacktestResult}
              onSelectHistoryRun={setLastBacktest}
              onRefreshDatasets={refreshHistoricalDatasets}
            />
          )}

          {activeSection === 'telegram-scorecard' && (
            <TelegramScorecardPage settings={settings} onNavigate={navigate} />
          )}

          {activeSection === 'performance' && (
            <PerformancePage
              apiBaseUrl={settings.apiBaseUrl}
              recentAnalyses={recentAnalyses}
              lastScannerRun={lastScannerRun}
              scannerHistory={scannerHistory}
              journal={journal}
              paperTrades={paperTrades}
              paperUnrealized={paperUnrealized}
              lastBacktest={lastBacktest}
              backtestHistory={backtestHistory}
            />
          )}

          {activeSection === 'signal-audit' && (
            <SignalAuditPage
              settings={settings}
              onInspectSignalCenter={() => navigate('signal-center')}
            />
          )}

          {activeSection === 'alerts' && <AlertsPage settings={settings} onNavigate={navigate} />}

          {activeSection === 'system-status' && (
            <SystemStatusPage
              status={systemStatus}
              loading={systemLoading}
              error={systemError}
              settings={settings}
              onRefresh={refreshSystemStatus}
            />
          )}

          {activeSection === 'settings' && (
            <SettingsPage settings={settings} onSave={updateSettings} />
          )}
        </main>
      </div>

      <OfflineIndicator />
      <MobileBottomNav
        activeSection={activeSection}
        onSelect={navigate}
        onOpenMenu={() => setMobileMenuOpen(true)}
      />
    </div>
  );
}

export default function App() {
  return (
    <AppErrorBoundary>
      <FirebaseAuthProvider>
        <AppProvider>
          <TerminalShell />
        </AppProvider>
      </FirebaseAuthProvider>
    </AppErrorBoundary>
  );
}
