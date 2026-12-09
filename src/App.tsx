import React, { useEffect, useMemo, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { Toaster, toast } from 'sonner';
import { Info, FileUp, RotateCcw } from 'lucide-react';
import { registerSW } from 'virtual:pwa-register';
import {
  clearDemoDataOnly,
  db,
  ensureFinTrackCategories,
  saveAmountSegmentationConfigToDb,
} from './db/database';
import { seedDemoDatasetIfFresh } from './db/demoData';
import type {
  AmountSegmentationConfig,
  NavPage,
  TransactionFilterState,
} from './types/finance';
import {
  AMOUNT_SEGMENTATION_META_KEY,
  loadAmountSegmentationConfig,
  sanitizeAmountSegmentationConfig,
} from './lib/engine/amountSegmentationEngine';
import { migrateExistingTransactionClassifications } from './lib/engine/loanEngine';
import { isReviewQueueTx, isUncategorizedTx } from './lib/utils';
import { Sidebar } from './components/layout/Sidebar';
import { Header } from './components/layout/Header';
import { OfflineNoticeBanner } from './components/PWAControls';
import { DashboardPage } from './pages/DashboardPage';
import { TransactionsPage } from './pages/TransactionsPage';
import { LoansPage } from './pages/LoansPage';
import { ImportPage } from './pages/ImportPage';
import { AccountsPage } from './pages/AccountsPage';
import { CategoriesRulesPage } from './pages/CategoriesRulesPage';
import { PeopleMerchantsPage } from './pages/PeopleMerchantsPage';
import { TransfersPage } from './pages/TransfersPage';
import { AnalyticsPage } from './pages/AnalyticsPage';
import { SettingsBackupPage } from './pages/SettingsBackupPage';
import { LoansEmisPage } from './pages/LoansEmisPage';
import { InvestmentsPage } from './pages/InvestmentsPage';
import { MoneyFlowAnalyzer } from './components/MoneyFlowAnalyzer';
import { Button } from './components/ui/button';

const DEFAULT_FILTERS: TransactionFilterState = {
  accountId: 'all',
  bankName: 'all',
  direction: 'all',
  categoryId: 'all',
  classification: 'all',
  search: '',
  entityId: 'all',
  groupId: 'all',
  dateFrom: '',
  dateTo: '',
  minAmount: '',
  maxAmount: '',
  amountRangeId: 'all',
  includeInternalTransfers: true,
  transactionType: 'all',
};

export default function App() {
  const [ready, setReady] = useState(false);
  const [activePage, setActivePage] = useState<NavPage>('dashboard');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [selectedAccountId, setSelectedAccountId] = useState<string>('all');
  const [txFilters, setTxFilters] = useState<TransactionFilterState>(DEFAULT_FILTERS);
  const [amountConfig, setAmountConfig] = useState<AmountSegmentationConfig>(() =>
    loadAmountSegmentationConfig()
  );
  const [importInitialMode, setImportInitialMode] = useState<'bulk' | 'audit' | 'single' | null>(null);
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    if (typeof window !== 'undefined') {
      const saved = window.localStorage.getItem('banklens-theme');
      if (saved === 'dark' || saved === 'light') return saved;
    }
    return 'light';
  });

  // Sync Tailwind dark class on <html>
  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'dark') root.classList.add('dark');
    else root.classList.remove('dark');
    window.localStorage.setItem('banklens-theme', theme);
  }, [theme]);

  // Register offline service worker (auto-caches app shell, PDF.js worker, and assets)
  useEffect(() => {
    try {
      registerSW({
        immediate: true,
        onOfflineReady() {
          // Silently cached and ready for offline operation
        },
      });
    } catch {
      // Service workers may be unavailable in restricted contexts; IndexedDB remains local-first
    }
  }, []);

  // Initialize IndexedDB, seed demo data if fresh, and safely migrate legacy classifications
  useEffect(() => {
    let mounted = true;
    seedDemoDatasetIfFresh()
      .then(() => ensureFinTrackCategories())
      .then(() => migrateExistingTransactionClassifications())
      .catch((err) => {
        console.error('Database initialization error:', err);
      })
      .finally(() => {
        if (mounted) setReady(true);
      });
    return () => {
      mounted = false;
    };
  }, []);

  // Reactive IndexedDB queries via Dexie
  const accounts = useLiveQuery(() => db.accounts.toArray(), [], []);
  const transactions = useLiveQuery(() => db.transactions.toArray(), [], []);
  const categories = useLiveQuery(() => db.categories.toArray(), [], []);
  const rules = useLiveQuery(() => db.rules.toArray(), [], []);
  const entities = useLiveQuery(() => db.entities.toArray(), [], []);
  const contactGroups = useLiveQuery(() => db.contactGroups.toArray(), [], []);
  const mergeHistory = useLiveQuery(() => db.entityMergeHistory.toArray(), [], []);
  const loans = useLiveQuery(() => db.loans.toArray(), [], []);
  const loanRepayments = useLiveQuery(() => db.loanRepayments.toArray(), [], []);
  const transferSuggestions = useLiveQuery(() => db.transferSuggestions.toArray(), [], []);
  const importBatches = useLiveQuery(() => db.importBatches.toArray(), [], []);
  const modeRecord = useLiveQuery(() => db.appMeta.get('mode'), []);
  const dismissedDupRecord = useLiveQuery(() => db.appMeta.get('dismissedDuplicatePairs'), []);
  const amountConfigMetaRecord = useLiveQuery(
    () => db.appMeta.get(AMOUNT_SEGMENTATION_META_KEY),
    []
  );

  useEffect(() => {
    if (amountConfigMetaRecord?.value) {
      const synced = sanitizeAmountSegmentationConfig(amountConfigMetaRecord.value);
      setAmountConfig((prev) =>
        prev.updatedAt === synced.updatedAt ? prev : synced
      );
    }
  }, [amountConfigMetaRecord]);

  const handleSaveAmountConfig = async (nextConfig: AmountSegmentationConfig) => {
    const saved = await saveAmountSegmentationConfigToDb(nextConfig);
    setAmountConfig(saved);
    toast.success('Amount ranges saved. All transactions and analytics recalculated.');
  };

  const dismissedDuplicatePairs = useMemo(
    () =>
      new Set<string>(
        Array.isArray(dismissedDupRecord?.value) ? (dismissedDupRecord.value as string[]) : []
      ),
    [dismissedDupRecord]
  );

  const isDemoMode = useMemo(() => {
    if (modeRecord?.value === 'live') return false;
    return transactions.some((t) => t.isDemo) || accounts.some((a) => a.isDemo);
  }, [modeRecord, transactions, accounts]);

  // Keep selectedAccountId valid if an account is deleted or demo data cleared
  useEffect(() => {
    if (selectedAccountId !== 'all' && !accounts.some((a) => a.id === selectedAccountId)) {
      setSelectedAccountId('all');
    }
  }, [accounts, selectedAccountId]);

  const sidebarCounts = useMemo(() => {
    let uncategorized = 0;
    let reviewQueue = 0;
    let classificationReview = 0;
    for (const tx of transactions) {
      if (isReviewQueueTx(tx)) reviewQueue++;
      else if (isUncategorizedTx(tx)) uncategorized++;
      if (tx.classificationStatus === 'review') classificationReview++;
    }
    const pendingTransfers = transferSuggestions.filter((s) => s.status === 'pending').length;
    const activeLoans = loans.filter(
      (l) => l.status === 'active' || l.status === 'partially_repaid'
    ).length;
    return {
      uncategorized,
      reviewQueue,
      pendingTransfers,
      accounts: accounts.length,
      activeLoans,
      classificationReview,
    };
  }, [transactions, transferSuggestions, loans, accounts.length]);

  const handleGlobalAccountChange = (accId: string) => {
    setSelectedAccountId(accId);
    setTxFilters((prev) => ({ ...prev, accountId: accId }));
  };

  const handleDrillDown = (partialFilter: Partial<TransactionFilterState>) => {
    setTxFilters({
      ...DEFAULT_FILTERS,
      accountId: selectedAccountId,
      ...partialFilter,
    });
    setActivePage('transactions');
  };

  const handleViewAccountTransactions = (accountId: string) => {
    setSelectedAccountId(accountId);
    setTxFilters({
      ...DEFAULT_FILTERS,
      accountId,
    });
    setActivePage('transactions');
  };

  const handleClearDemoQuick = async () => {
    await clearDemoDataOnly();
    setSelectedAccountId('all');
    setTxFilters(DEFAULT_FILTERS);
    toast.success('Sample demo data cleared. Ready for your bank statements.');
  };

  if (!ready) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background text-sm text-muted-foreground">
        Initializing finTrack local storage...
      </div>
    );
  }

  return (
    <div className="flex min-h-screen bg-background text-foreground">
      <Toaster position="bottom-right" richColors theme={theme} />

      <Sidebar
        activePage={activePage}
        onNavigate={setActivePage}
        counts={sidebarCounts}
        mobileOpen={mobileMenuOpen}
        onCloseMobile={() => setMobileMenuOpen(false)}
      />

      <div className="flex min-w-0 flex-1 flex-col">
        <Header
          activePage={activePage}
          accounts={accounts}
          selectedAccountId={selectedAccountId}
          onSelectAccount={handleGlobalAccountChange}
          onOpenImport={() => setActivePage('import')}
          theme={theme}
          onToggleTheme={() => setTheme((t) => (t === 'light' ? 'dark' : 'light'))}
          onOpenMobileMenu={() => setMobileMenuOpen(true)}
        />

        <OfflineNoticeBanner />

        {/* Distinct Demo Mode Banner (never confuses sample data with imported user data) */}
        {isDemoMode && (
          <div className="border-b border-border bg-secondary/60 px-4 py-2.5 sm:px-6">
            <div className="mx-auto flex max-w-[1440px] flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-center gap-2 text-xs text-foreground">
                <Info className="h-4 w-4 shrink-0 text-primary" />
                <span>
                  <strong>Sample Demo Data Active</strong> — Viewing realistic multi-bank sample statements (HDFC, SBI, ICICI). Importing your own statement automatically clears demo data first.
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  className="h-7 px-2.5 text-xs"
                  onClick={handleClearDemoQuick}
                >
                  <RotateCcw className="h-3 w-3" />
                  Clear Demo Data
                </Button>
                <Button
                  size="sm"
                  className="h-7 px-2.5 text-xs"
                  onClick={() => setActivePage('import')}
                >
                  <FileUp className="h-3 w-3" />
                  Import My Statement
                </Button>
              </div>
            </div>
          </div>
        )}

        <main className="flex-1 px-4 py-6 sm:px-6">
          <div className="mx-auto max-w-[1440px] space-y-5">
            {/* Grouped Section Sub-Navigation: Bank Accounts & Internal Transfers */}
            {(activePage === 'accounts' || activePage === 'transfers') && (
              <div
                className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-3"
                role="tablist"
                aria-label="Bank Accounts sections"
              >
                <div className="inline-flex items-center gap-1 rounded-lg border border-border bg-secondary/40 p-1 text-xs">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activePage === 'accounts'}
                    onClick={() => setActivePage('accounts')}
                    className={`rounded-md px-3.5 py-1.5 font-medium transition-colors cursor-pointer whitespace-nowrap ${
                      activePage === 'accounts'
                        ? 'bg-card text-foreground shadow-xs'
                        : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    Bank Accounts ({accounts.length})
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activePage === 'transfers'}
                    onClick={() => setActivePage('transfers')}
                    className={`rounded-md px-3.5 py-1.5 font-medium transition-colors cursor-pointer whitespace-nowrap ${
                      activePage === 'transfers'
                        ? 'bg-card text-foreground shadow-xs'
                        : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    Internal Transfers
                    {sidebarCounts.pendingTransfers > 0 && (
                      <span className="ml-1.5 font-mono tabular-nums text-amber-600 dark:text-amber-400">
                        ({sidebarCounts.pendingTransfers})
                      </span>
                    )}
                  </button>
                </div>
              </div>
            )}

            {/* Grouped Section Sub-Navigation: Transactions & Categories */}
            {(activePage === 'transactions' || activePage === 'categories') && (
              <div
                className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-3"
                role="tablist"
                aria-label="Transactions sections"
              >
                <div className="inline-flex items-center gap-1 rounded-lg border border-border bg-secondary/40 p-1 text-xs">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activePage === 'transactions'}
                    onClick={() => setActivePage('transactions')}
                    className={`rounded-md px-3.5 py-1.5 font-medium transition-colors cursor-pointer whitespace-nowrap ${
                      activePage === 'transactions'
                        ? 'bg-card text-foreground shadow-xs'
                        : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    All Transactions
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activePage === 'categories'}
                    onClick={() => setActivePage('categories')}
                    className={`rounded-md px-3.5 py-1.5 font-medium transition-colors cursor-pointer whitespace-nowrap ${
                      activePage === 'categories'
                        ? 'bg-card text-foreground shadow-xs'
                        : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    Categories &amp; Rules
                    {sidebarCounts.reviewQueue > 0 && (
                      <span className="ml-1.5 font-mono tabular-nums text-amber-600 dark:text-amber-400">
                        ({sidebarCounts.reviewQueue})
                      </span>
                    )}
                  </button>
                </div>
              </div>
            )}

            {/* Grouped Section Sub-Navigation: People & Lending */}
            {(activePage === 'people' || activePage === 'loans') && (
              <div
                className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-3"
                role="tablist"
                aria-label="People and Lending sections"
              >
                <div className="inline-flex items-center gap-1 rounded-lg border border-border bg-secondary/40 p-1 text-xs">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activePage === 'people'}
                    onClick={() => setActivePage('people')}
                    className={`rounded-md px-3.5 py-1.5 font-medium transition-colors cursor-pointer whitespace-nowrap ${
                      activePage === 'people'
                        ? 'bg-card text-foreground shadow-xs'
                        : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    People &amp; Merchants
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activePage === 'loans'}
                    onClick={() => setActivePage('loans')}
                    className={`rounded-md px-3.5 py-1.5 font-medium transition-colors cursor-pointer whitespace-nowrap ${
                      activePage === 'loans'
                        ? 'bg-card text-foreground shadow-xs'
                        : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    Lending &amp; Receivables
                    {sidebarCounts.activeLoans > 0 && (
                      <span className="ml-1.5 font-mono tabular-nums text-primary">
                        ({sidebarCounts.activeLoans})
                      </span>
                    )}
                  </button>
                </div>
              </div>
            )}

            {activePage === 'dashboard' && (
              <DashboardPage
                accounts={accounts}
                transactions={transactions}
                categories={categories}
                entities={entities}
                loans={loans}
                loanRepayments={loanRepayments}
                selectedAccountId={selectedAccountId}
                onNavigate={setActivePage}
                onDrillDown={handleDrillDown}
                onOpenValidationAudit={() => {
                  setImportInitialMode('audit');
                  setActivePage('import');
                }}
              />
            )}

            {activePage === 'transactions' && (
              <TransactionsPage
                accounts={accounts}
                transactions={transactions}
                categories={categories}
                entities={entities}
                contactGroups={contactGroups}
                loans={loans}
                amountConfig={amountConfig}
                onSaveAmountConfig={handleSaveAmountConfig}
                filters={txFilters}
                onChangeFilters={setTxFilters}
                onResetFilters={() =>
                  setTxFilters({ ...DEFAULT_FILTERS, accountId: selectedAccountId })
                }
              />
            )}

            {activePage === 'loans' && (
              <LoansPage
                accounts={accounts}
                transactions={transactions}
                entities={entities}
                loans={loans}
                loanRepayments={loanRepayments}
                isDemoMode={isDemoMode}
                onDrillDown={handleDrillDown}
              />
            )}

            {activePage === 'loans_emis' && (
              <LoansEmisPage
                accounts={accounts}
                transactions={transactions}
                entities={entities}
                selectedAccountId={selectedAccountId}
                onNavigate={setActivePage}
                onDrillDown={handleDrillDown}
              />
            )}

            {activePage === 'investments' && (
              <InvestmentsPage
                accounts={accounts}
                transactions={transactions}
                entities={entities}
                selectedAccountId={selectedAccountId}
                onNavigate={setActivePage}
                onDrillDown={handleDrillDown}
              />
            )}

            {activePage === 'import' && (
              <ImportPage
                accounts={accounts}
                transactions={transactions}
                categories={categories}
                rules={rules}
                entities={entities}
                loans={loans}
                loanRepayments={loanRepayments}
                isDemoMode={isDemoMode}
                initialMode={importInitialMode}
                onConsumedInitialMode={() => setImportInitialMode(null)}
                onNavigate={setActivePage}
                onDrillDown={handleDrillDown}
              />
            )}

            {activePage === 'accounts' && (
              <AccountsPage
                accounts={accounts}
                transactions={transactions}
                isDemoMode={isDemoMode}
                onViewAccountTransactions={handleViewAccountTransactions}
              />
            )}

            {activePage === 'categories' && (
              <CategoriesRulesPage
                categories={categories}
                rules={rules}
                transactions={transactions}
              />
            )}

            {activePage === 'people' && (
              <PeopleMerchantsPage
                accounts={accounts}
                transactions={transactions}
                categories={categories}
                entities={entities}
                contactGroups={contactGroups}
                mergeHistory={mergeHistory}
                dismissedDuplicatePairs={dismissedDuplicatePairs}
                loans={loans}
                loanRepayments={loanRepayments}
                isDemoMode={isDemoMode}
                onDrillDown={handleDrillDown}
              />
            )}

            {activePage === 'transfers' && (
              <TransfersPage
                accounts={accounts}
                transactions={transactions}
                suggestions={transferSuggestions}
              />
            )}

            {activePage === 'money_flow' && (
              <MoneyFlowAnalyzer
                accounts={accounts}
                transactions={transactions}
                categories={categories}
                entities={entities}
                loans={loans}
                loanRepayments={loanRepayments}
                selectedAccountId={selectedAccountId}
                onDrillDown={handleDrillDown}
              />
            )}

            {activePage === 'analytics' && (
              <AnalyticsPage
                accounts={accounts}
                transactions={transactions}
                categories={categories}
                entities={entities}
                contactGroups={contactGroups}
                loans={loans}
                loanRepayments={loanRepayments}
                selectedAccountId={selectedAccountId}
                amountConfig={amountConfig}
                onSaveAmountConfig={handleSaveAmountConfig}
                onDrillDown={handleDrillDown}
              />
            )}

            {activePage === 'settings' && (
              <SettingsBackupPage
                accounts={accounts}
                transactions={transactions}
                categories={categories}
                rules={rules}
                entities={entities}
                contactGroups={contactGroups}
                loans={loans}
                importBatches={importBatches}
                isDemoMode={isDemoMode}
                amountConfig={amountConfig}
                onSaveAmountConfig={handleSaveAmountConfig}
              />
            )}
          </div>
        </main>
      </div>
    </div>
  );
}
