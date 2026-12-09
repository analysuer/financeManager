import React, { useMemo, useState } from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { AlertCircle, ArrowRight, FileUp } from 'lucide-react';
import type {
  BankAccount,
  Category,
  DateRangePreset,
  Entity,
  LoanRecord,
  LoanRepayment,
  NavPage,
  Transaction,
  TransactionFilterState,
} from '../types/finance';
import {
  formatCompactINR,
  formatDateDisplay,
  formatINR,
  formatMonthLabel,
  getDateRangeFromPreset,
  toIsoDate,
} from '../lib/utils';
import {
  computeAccountBalanceReconciliation,
  getClassificationMeta,
  getEffectiveClassification,
  getTransactionActualExpense,
  getTransactionActualIncome,
  isInternalTransferTx,
} from '../lib/engine/accountingEngine';
import { loadFundAllocationMethod } from '../lib/engine/fundUtilizationEngine';
import { computeDashboardOverviewMetrics } from '../lib/engine/financialIntelligenceEngine';
import { resolveTransactionEntity } from '../lib/engine/beneficiaryCore';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { SplitActualExpenseCharts } from '../components/SplitActualExpenseCharts';

interface DashboardPageProps {
  accounts: BankAccount[];
  transactions: Transaction[];
  categories: Category[];
  entities: Entity[];
  loans?: LoanRecord[];
  loanRepayments?: LoanRepayment[];
  selectedAccountId: string;
  onNavigate: (page: NavPage) => void;
  onDrillDown: (partialFilter: Partial<TransactionFilterState>) => void;
  onOpenValidationAudit?: () => void;
}

const DATE_PRESETS: Array<{ id: DateRangePreset; label: string }> = [
  { id: 'this_month', label: 'This Month' },
  { id: 'last_month', label: 'Last Month' },
  { id: '3_months', label: '3M' },
  { id: '6_months', label: '6M' },
  { id: 'this_year', label: 'This Year' },
  { id: 'all_time', label: 'All Time' },
  { id: 'custom', label: 'Custom' },
];

export function DashboardPage({
  accounts,
  transactions,
  categories,
  entities,
  loans = [],
  loanRepayments = [],
  selectedAccountId,
  onNavigate,
  onDrillDown,
  onOpenValidationAudit,
}: DashboardPageProps) {
  const [datePreset, setDatePreset] = useState<DateRangePreset>('6_months');
  const [customFrom, setCustomFrom] = useState<string>('');
  const [customTo, setCustomTo] = useState<string>('');
  const [expandedReconAccountId, setExpandedReconAccountId] = useState<string | null>(null);

  const { from, to } = useMemo(
    () => getDateRangeFromPreset(datePreset, customFrom, customTo),
    [datePreset, customFrom, customTo]
  );

  const accountMap = useMemo(() => new Map(accounts.map((a) => [a.id, a])), [accounts]);
  const categoryMap = useMemo(() => new Map(categories.map((c) => [c.id, c])), [categories]);
  const entityMap = useMemo(() => new Map(entities.map((e) => [e.id, e])), [entities]);

  const scopedTxs = useMemo(() => {
    return transactions.filter((tx) => {
      if (selectedAccountId !== 'all' && tx.accountId !== selectedAccountId) return false;
      if (tx.date < from || tx.date > to) return false;
      return true;
    });
  }, [transactions, selectedAccountId, from, to]);

  const externalTxs = useMemo(
    () => scopedTxs.filter((tx) => !isInternalTransferTx(tx)),
    [scopedTxs]
  );

  // Authoritative Phase 5 Dashboard Overview (reuses accountingEngine + fundUtilizationEngine)
  const overview = useMemo(
    () =>
      computeDashboardOverviewMetrics({
        accounts,
        transactions,
        entities,
        loans,
        loanRepayments,
        dateFrom: from,
        dateTo: to,
        selectedAccountId,
        fundAllocationMethod: loadFundAllocationMethod(),
      }),
    [accounts, transactions, entities, loans, loanRepayments, from, to, selectedAccountId]
  );

  const ledger = overview.ledger;
  const fundAnalysis = overview.fundUtilization;
  const netWorthSummary = overview.netWorthSummary;

  // Phase 2 Evidence-Backed Account Balance Reconciliation (zero fabricated balances)
  const balanceReconciliation = useMemo(() => {
    const scopedAccounts =
      selectedAccountId === 'all'
        ? accounts
        : accounts.filter((a) => a.id === selectedAccountId);
    return computeAccountBalanceReconciliation(scopedAccounts, transactions);
  }, [accounts, transactions, selectedAccountId]);

  const reconciliationSummary = useMemo(() => {
    const rows = balanceReconciliation.accounts;
    const totalAccounts = rows.length;
    const coveredAccounts = rows.filter((r) => r.actualStatementBalance !== null).length;
    const expectedBalance = balanceReconciliation.totalExpectedBalance;

    if (totalAccounts === 0 || coveredAccounts === 0) {
      return {
        status: 'unavailable' as const,
        expectedBalance,
        actualBalance: null as number | null,
        difference: null as number | null,
        unresolvedAmount: null as number | null,
        coveredAccounts: 0,
        totalAccounts,
        rows,
      };
    }

    if (coveredAccounts < totalAccounts) {
      return {
        status: 'partial' as const,
        expectedBalance,
        actualBalance: null as number | null,
        difference: null as number | null,
        unresolvedAmount: balanceReconciliation.totalUnresolvedAmount,
        coveredAccounts,
        totalAccounts,
        rows,
      };
    }

    return {
      status: 'available' as const,
      expectedBalance,
      actualBalance: balanceReconciliation.totalActualStatementBalance,
      difference: balanceReconciliation.totalDifference,
      unresolvedAmount: balanceReconciliation.totalUnresolvedAmount,
      coveredAccounts: totalAccounts,
      totalAccounts,
      rows,
    };
  }, [balanceReconciliation]);

  // Monthly Money Received vs Monthly Expenses
  const monthlySeries = useMemo(() => {
    const map = new Map<
      string,
      { month: string; label: string; received: number; expense: number }
    >();
    for (const tx of externalTxs) {
      const received = getTransactionActualIncome(tx);
      const expense = getTransactionActualExpense(tx);
      if (received === 0 && expense === 0) continue;
      const month = tx.date.slice(0, 7);
      const entry = map.get(month) || {
        month,
        label: formatMonthLabel(month),
        received: 0,
        expense: 0,
      };
      entry.received += received;
      entry.expense += expense;
      map.set(month, entry);
    }
    return Array.from(map.values()).sort((a, b) => a.month.localeCompare(b.month));
  }, [externalTxs]);

  // Expense Category Breakdown
  const categoryBreakdown = useMemo(() => {
    const map = new Map<
      string,
      { categoryId: string; name: string; color: string; amount: number; count: number }
    >();
    for (const tx of externalTxs) {
      const exp = getTransactionActualExpense(tx);
      if (exp <= 0) continue;
      const catId = tx.categoryId || 'uncategorized';
      const cat = tx.categoryId ? categoryMap.get(tx.categoryId) : undefined;
      const entry = map.get(catId) || {
        categoryId: catId,
        name: cat?.name || 'Uncategorized',
        color: cat?.color || '#94a3b8',
        amount: 0,
        count: 0,
      };
      entry.amount += exp;
      entry.count += 1;
      map.set(catId, entry);
    }
    return Array.from(map.values()).sort((a, b) => b.amount - a.amount);
  }, [externalTxs, categoryMap]);

  // Recent Transactions (most recent 8 within selected scope)
  const recentTransactions = useMemo(() => {
    return [...scopedTxs]
      .sort((a, b) => b.date.localeCompare(a.date) || b.createdAt.localeCompare(a.createdAt))
      .slice(0, 8);
  }, [scopedTxs]);

  const handleMonthClick = (month: string) => {
    const [y, m] = month.split('-').map(Number);
    const lastDay = new Date(y, m, 0).getDate();
    onDrillDown({
      dateFrom: `${month}-01`,
      dateTo: `${month}-${String(lastDay).padStart(2, '0')}`,
      accountId: selectedAccountId,
    });
  };

  if (transactions.length === 0) {
    return (
      <Card className="mx-auto max-w-xl">
        <CardContent className="flex flex-col items-center py-14 text-center">
          <FileUp className="h-10 w-10 text-muted-foreground" />
          <h2 className="mt-4 font-display text-lg font-semibold text-foreground">
            Welcome to finTrack
          </h2>
          <p className="mt-1.5 max-w-md text-sm text-muted-foreground">
            Import PDF, Excel, or CSV bank statements from your Indian bank accounts to track balances, expenses, lending, investments, and reconciliation locally in your browser.
          </p>
          <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
            <Button onClick={() => onNavigate('import')}>
              <FileUp className="h-4 w-4" />
              Import Statements
            </Button>
            <Button variant="outline" onClick={() => onNavigate('accounts')}>
              Manage Bank Accounts
            </Button>
          </div>
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="space-y-6">
      {/* Period Selector Bar */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="inline-flex flex-wrap items-center gap-1 rounded-lg border border-border bg-card p-1">
          {DATE_PRESETS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              onClick={() => {
                if (preset.id === 'custom' && (!customFrom || !customTo)) {
                  const dates = transactions.map((t) => t.date).filter(Boolean).sort();
                  const fallbackEnd = dates[dates.length - 1] || toIsoDate(new Date());
                  const fallbackStart =
                    dates[0] ||
                    toIsoDate(new Date(new Date().getFullYear(), new Date().getMonth() - 2, 1));
                  if (!customFrom) setCustomFrom(fallbackStart);
                  if (!customTo) setCustomTo(fallbackEnd);
                }
                setDatePreset(preset.id);
              }}
              className={`rounded-md px-3 py-1.5 text-xs font-medium whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                datePreset === preset.id
                  ? 'bg-primary text-primary-foreground'
                  : 'text-muted-foreground hover:bg-secondary hover:text-foreground'
              }`}
            >
              {preset.label}
            </button>
          ))}
        </div>

        {datePreset === 'custom' && (
          <div className="flex items-center gap-2">
            <Input
              type="date"
              value={customFrom}
              onChange={(e) => setCustomFrom(e.target.value)}
              className="h-8 w-36 text-xs"
              aria-label="Start date"
            />
            <span className="text-xs text-muted-foreground">to</span>
            <Input
              type="date"
              value={customTo}
              onChange={(e) => setCustomTo(e.target.value)}
              className="h-8 w-36 text-xs"
              aria-label="End date"
            />
          </div>
        )}
      </div>

      {/* Classification Review Notice (only shown when transactions need confirmation) */}
      {ledger.reviewClassificationCount > 0 && (
        <div className="flex flex-col gap-2.5 rounded-lg border border-border bg-secondary/35 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-center gap-2.5 text-xs">
            <AlertCircle className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
            <span className="text-foreground">
              <strong className="font-semibold">
                {ledger.reviewClassificationCount} transaction
                {ledger.reviewClassificationCount === 1 ? '' : 's'}
              </strong>{' '}
              need classification review before counting toward income or personal expenses.
            </span>
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={() =>
              onDrillDown({
                classification: 'review_classification',
                dateFrom: from,
                dateTo: to,
                accountId: selectedAccountId,
              })
            }
            className="h-7 shrink-0 whitespace-nowrap text-xs"
          >
            Review Now
            <ArrowRight className="h-3.5 w-3.5" />
          </Button>
        </div>
      )}

      {/* Section 1: Unified Personal Financial Overview (12 Core Metrics, Minimal Hairline Grid) */}
      <div className="space-y-3">
        <div className="overflow-hidden rounded-lg border border-border bg-card divide-y divide-border">
          {/* Row 1: Net Worth & Liquid / Asset Position */}
          <div className="grid grid-cols-1 divide-y divide-border sm:grid-cols-2 lg:grid-cols-4 sm:divide-x sm:divide-y-0">
            <button
              type="button"
              onClick={() => onNavigate('analytics')}
              className="p-4 text-left transition-colors hover:bg-secondary/35 cursor-pointer"
            >
              <div className="text-xs font-medium text-muted-foreground">Net Worth</div>
              <div
                className={`mt-1.5 font-mono text-xl font-semibold tabular-nums ${
                  overview.netWorth < 0
                    ? 'text-red-600 dark:text-red-400'
                    : 'text-foreground'
                }`}
              >
                {formatINR(overview.netWorth, false)}
              </div>
              <div className="mt-1 text-[11px] text-muted-foreground">
                Cost basis · cash excluded
              </div>
            </button>

            <button
              type="button"
              onClick={() => onNavigate('accounts')}
              className="p-4 text-left transition-colors hover:bg-secondary/35 cursor-pointer"
            >
              <div className="text-xs font-medium text-muted-foreground">Total Bank Balance</div>
              <div
                className={`mt-1.5 font-mono text-xl font-semibold tabular-nums ${
                  overview.totalBankBalance < 0
                    ? 'text-red-600 dark:text-red-400'
                    : 'text-foreground'
                }`}
              >
                {formatINR(overview.totalBankBalance, false)}
              </div>
              <div className="mt-1 text-[11px] text-muted-foreground">
                Across {ledger.accountBalances.length} connected account
                {ledger.accountBalances.length === 1 ? '' : 's'}
              </div>
            </button>

            <button
              type="button"
              onClick={() => onNavigate('money_flow')}
              className="p-4 text-left transition-colors hover:bg-secondary/35 cursor-pointer"
            >
              <div className="text-xs font-medium text-muted-foreground">Available Bank Money</div>
              <div className="mt-1.5 font-mono text-xl font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
                {formatINR(overview.availableBankMoney, false)}
              </div>
              <div className="mt-1 text-[11px] text-muted-foreground">
                {formatCompactINR(fundAnalysis.metrics.oldFundsRemaining)} old ·{' '}
                {formatCompactINR(fundAnalysis.metrics.newFundsRemaining)} new funds
              </div>
            </button>

            <button
              type="button"
              onClick={() => onNavigate('investments')}
              className="p-4 text-left transition-colors hover:bg-secondary/35 cursor-pointer"
            >
              <div className="text-xs font-medium text-muted-foreground">Total Investments</div>
              <div className="mt-1.5 font-mono text-xl font-semibold tabular-nums text-foreground">
                {formatINR(overview.totalInvestmentsCostBasis, false)}
              </div>
              <div className="mt-1 text-[11px] text-muted-foreground">
                Cost basis only · market value unavailable
              </div>
            </button>
          </div>

          {/* Row 2: Lending, Receivables, Borrowings & Personal Loan EMIs */}
          <div className="grid grid-cols-2 divide-y divide-border lg:grid-cols-4 lg:divide-x lg:divide-y-0">
            <button
              type="button"
              onClick={() => onNavigate('loans')}
              className="p-4 text-left transition-colors hover:bg-secondary/35 cursor-pointer"
            >
              <div className="text-xs font-medium text-muted-foreground">Total Money Lent</div>
              <div className="mt-1.5 font-mono text-lg font-semibold tabular-nums text-foreground">
                {formatINR(ledger.cumulativeMoneyLent, false)}
              </div>
              <div className="mt-1 text-[11px] text-muted-foreground">
                {overview.totalMoneyLent > 0
                  ? `${formatCompactINR(overview.totalMoneyLent)} lent in period`
                  : 'Cumulative principal lent'}
              </div>
            </button>

            <button
              type="button"
              onClick={() => onNavigate('loans')}
              className="p-4 text-left transition-colors hover:bg-secondary/35 cursor-pointer"
            >
              <div className="text-xs font-medium text-muted-foreground">Outstanding Receivables</div>
              <div className="mt-1.5 font-mono text-lg font-semibold tabular-nums text-primary">
                {formatINR(overview.outstandingReceivables, false)}
              </div>
              <div className="mt-1 text-[11px] text-muted-foreground">
                {ledger.cumulativeLoanPrincipalRecovered > 0
                  ? `${formatCompactINR(ledger.cumulativeLoanPrincipalRecovered)} principal recovered`
                  : 'Pending recovery'}
              </div>
            </button>

            <button
              type="button"
              onClick={() => onNavigate('loans_emis')}
              className="p-4 text-left transition-colors hover:bg-secondary/35 cursor-pointer"
            >
              <div className="text-xs font-medium text-muted-foreground">Outstanding Borrowings</div>
              <div
                className={`mt-1.5 font-mono text-lg font-semibold tabular-nums ${
                  overview.hasBorrowingData
                    ? (overview.outstandingBorrowings || 0) > 0
                      ? 'text-red-600 dark:text-red-400'
                      : 'text-emerald-600 dark:text-emerald-400'
                    : 'text-muted-foreground'
                }`}
              >
                {overview.hasBorrowingData && overview.outstandingBorrowings !== null
                  ? formatINR(overview.outstandingBorrowings, false)
                  : 'Unavailable'}
              </div>
              <div className="mt-1 text-[11px] text-muted-foreground">
                {overview.hasBorrowingData
                  ? 'Borrowed minus principal & EMIs'
                  : 'No borrowing records found'}
              </div>
            </button>

            <button
              type="button"
              onClick={() =>
                onDrillDown({
                  classification: 'personal_loan_emi',
                  dateFrom: from,
                  dateTo: to,
                  accountId: selectedAccountId,
                })
              }
              className="p-4 text-left transition-colors hover:bg-secondary/35 cursor-pointer"
            >
              <div className="text-xs font-medium text-muted-foreground">Personal Loan EMI Payments</div>
              <div className="mt-1.5 font-mono text-lg font-semibold tabular-nums text-foreground">
                {formatINR(overview.personalLoanEmiPayments, false)}
              </div>
              <div className="mt-1 text-[11px] text-muted-foreground">
                Selected period · separate from expenses
              </div>
            </button>
          </div>

          {/* Row 3: Personal Expenses, Credit Card Bills, Family Contributions & Interest Credits */}
          <div className="grid grid-cols-2 divide-y divide-border lg:grid-cols-4 lg:divide-x lg:divide-y-0">
            <button
              type="button"
              onClick={() =>
                onDrillDown({
                  classification: 'actual_expense',
                  dateFrom: from,
                  dateTo: to,
                  accountId: selectedAccountId,
                })
              }
              className="p-4 text-left transition-colors hover:bg-secondary/35 cursor-pointer"
            >
              <div className="text-xs font-medium text-muted-foreground">Total Personal Expenses</div>
              <div className="mt-1.5 font-mono text-lg font-semibold tabular-nums text-red-600 dark:text-red-400">
                {formatINR(overview.totalPersonalExpenses, false)}
              </div>
              <div className="mt-1 text-[11px] text-muted-foreground">
                Period · excludes lending, investments &amp; transfers
              </div>
            </button>

            <button
              type="button"
              onClick={() =>
                onDrillDown({
                  classification: 'credit_card_bill_payment',
                  dateFrom: from,
                  dateTo: to,
                  accountId: selectedAccountId,
                })
              }
              className="p-4 text-left transition-colors hover:bg-secondary/35 cursor-pointer"
            >
              <div className="text-xs font-medium text-muted-foreground">Credit Card Bill Payments</div>
              <div className="mt-1.5 font-mono text-lg font-semibold tabular-nums text-foreground">
                {formatINR(overview.creditCardBillPayments, false)}
              </div>
              <div className="mt-1 text-[11px] text-muted-foreground">
                {overview.creditCardEmisExcluded > 0
                  ? `Counted once · ${formatCompactINR(overview.creditCardEmisExcluded)} CC EMIs excluded`
                  : 'Counted once in personal expenses'}
              </div>
            </button>

            <button
              type="button"
              onClick={() =>
                onDrillDown({
                  classification: 'family_contribution',
                  dateFrom: from,
                  dateTo: to,
                  accountId: selectedAccountId,
                })
              }
              className="p-4 text-left transition-colors hover:bg-secondary/35 cursor-pointer"
            >
              <div className="text-xs font-medium text-muted-foreground">Family Contributions</div>
              <div className="mt-1.5 font-mono text-lg font-semibold tabular-nums text-foreground">
                {formatINR(overview.familyContributions, false)}
              </div>
              <div className="mt-1 text-[11px] text-muted-foreground">
                Selected period · tracked separately (non-income)
              </div>
            </button>

            <button
              type="button"
              onClick={() =>
                onDrillDown({
                  classification: 'loan_interest_received',
                  dateFrom: from,
                  dateTo: to,
                  accountId: selectedAccountId,
                })
              }
              className="p-4 text-left transition-colors hover:bg-secondary/35 cursor-pointer"
            >
              <div className="text-xs font-medium text-muted-foreground">Interest Credits</div>
              <div className="mt-1.5 font-mono text-lg font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
                {formatINR(overview.totalInterestCredits, false)}
              </div>
              <div className="mt-1 text-[11px] text-muted-foreground">
                {formatCompactINR(overview.loanInterestCredits)} loan ·{' '}
                {formatCompactINR(overview.bankInterestCredits)} bank interest
              </div>
            </button>
          </div>
        </div>

        {/* Compact Net Worth Composition Bar */}
        <div className="flex flex-col gap-2 rounded-lg border border-border bg-secondary/20 px-4 py-2.5 text-xs lg:flex-row lg:items-center lg:justify-between">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-muted-foreground">
            <span className="font-medium text-foreground">Net Worth Formula:</span>
            <span>
              Bank{' '}
              <strong className="font-mono font-medium text-foreground">
                {formatINR(netWorthSummary.bankBalances, false)}
              </strong>
            </span>
            <span>+</span>
            <span>
              Investments (Cost Basis){' '}
              <strong className="font-mono font-medium text-foreground">
                {formatINR(netWorthSummary.investmentCostBasis, false)}
              </strong>
            </span>
            <span>+</span>
            <span>
              Receivables{' '}
              <strong className="font-mono font-medium text-foreground">
                {formatINR(netWorthSummary.outstandingReceivables, false)}
              </strong>
            </span>
            <span>−</span>
            <span>
              Liabilities{' '}
              <strong className="font-mono font-medium text-foreground">
                {formatINR(netWorthSummary.outstandingLiabilities, false)}
              </strong>
            </span>
            <span>=</span>
            <strong className="font-mono font-semibold text-foreground">
              {formatINR(netWorthSummary.netWorth, false)}
            </strong>
          </div>
          <div className="text-[11px] text-muted-foreground">
            Cash excluded
            {netWorthSummary.excludedCashWithdrawals > 0
              ? ` (${formatCompactINR(netWorthSummary.excludedCashWithdrawals)} ATM withdrawals not counted as cash asset)`
              : ''}{' '}
            · Live market value: Unavailable
          </div>
        </div>
      </div>

      {/* Section 2: Bank Balance Reconciliation (Expected vs Actual, Duplicates, Missing Gaps & Unresolved Variance) */}
      <Card>
        <CardHeader className="flex flex-col gap-2 border-b border-border pb-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <CardTitle>Bank Balance Reconciliation</CardTitle>
            <CardDescription>
              Expected closing balance (Opening + Credits − Debits) audited against statement balances, duplicates, and running-balance gaps
            </CardDescription>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {onOpenValidationAudit && (
              <Button variant="outline" size="sm" onClick={onOpenValidationAudit}>
                Validation &amp; Audit
              </Button>
            )}
            <Button variant="ghost" size="sm" onClick={() => onNavigate('accounts')}>
              Manage Accounts
              <ArrowRight className="h-3.5 w-3.5" />
            </Button>
          </div>
        </CardHeader>
        <CardContent className="space-y-4 pt-4">
          <div className="grid grid-cols-1 divide-y divide-border overflow-hidden rounded-md border border-border sm:grid-cols-2 lg:grid-cols-4 sm:divide-x sm:divide-y-0">
            <div className="p-3.5">
              <div className="text-xs text-muted-foreground">Expected Bank Balance</div>
              <div className="mt-1 font-mono text-base font-semibold tabular-nums text-foreground">
                {formatINR(reconciliationSummary.expectedBalance, false)}
              </div>
              <div className="mt-0.5 text-[11px] text-muted-foreground">
                Opening balance + credits − debits
              </div>
            </div>

            <div className="p-3.5">
              <div className="text-xs text-muted-foreground">Actual Statement Balance</div>
              <div
                className={`mt-1 font-mono text-base font-semibold tabular-nums ${
                  reconciliationSummary.status === 'available'
                    ? 'text-foreground'
                    : 'text-muted-foreground'
                }`}
              >
                {reconciliationSummary.status === 'available' &&
                reconciliationSummary.actualBalance !== null
                  ? formatINR(reconciliationSummary.actualBalance, false)
                  : reconciliationSummary.status === 'partial'
                    ? `Partial (${reconciliationSummary.coveredAccounts}/${reconciliationSummary.totalAccounts})`
                    : 'Unavailable'}
              </div>
              <div className="mt-0.5 text-[11px] text-muted-foreground">
                {reconciliationSummary.status === 'available'
                  ? 'Sum of latest printed statement balances'
                  : 'Never invented when statement balance is missing'}
              </div>
            </div>

            <div className="p-3.5">
              <div className="text-xs text-muted-foreground">Balance Difference</div>
              <div
                className={`mt-1 font-mono text-base font-semibold tabular-nums ${
                  reconciliationSummary.status !== 'available' ||
                  reconciliationSummary.difference === null
                    ? 'text-muted-foreground'
                    : Math.abs(reconciliationSummary.difference) <= 0.01
                      ? 'text-emerald-600 dark:text-emerald-400'
                      : 'text-red-600 dark:text-red-400'
                }`}
              >
                {reconciliationSummary.status === 'available' &&
                reconciliationSummary.difference !== null
                  ? Math.abs(reconciliationSummary.difference) <= 0.01
                    ? '₹0 (Matched)'
                    : `${reconciliationSummary.difference > 0 ? '+' : '−'}${formatINR(
                        Math.abs(reconciliationSummary.difference),
                        false
                      )}`
                  : 'Unavailable'}
              </div>
              <div className="mt-0.5 text-[11px] text-muted-foreground">
                {reconciliationSummary.status === 'available'
                  ? 'Actual statement minus expected balance'
                  : 'Requires statement balance across all accounts'}
              </div>
            </div>

            <div className="p-3.5">
              <div className="text-xs text-muted-foreground">Unresolved Variance &amp; Flags</div>
              <div
                className={`mt-1 font-mono text-base font-semibold tabular-nums ${
                  reconciliationSummary.unresolvedAmount === null
                    ? 'text-muted-foreground'
                    : Math.abs(reconciliationSummary.unresolvedAmount) <= 0.01
                      ? 'text-emerald-600 dark:text-emerald-400'
                      : 'text-amber-600 dark:text-amber-400'
                }`}
              >
                {reconciliationSummary.unresolvedAmount === null
                  ? 'Unavailable'
                  : Math.abs(reconciliationSummary.unresolvedAmount) <= 0.01
                    ? '₹0 Unresolved'
                    : `${reconciliationSummary.unresolvedAmount > 0 ? '+' : '−'}${formatINR(
                        Math.abs(reconciliationSummary.unresolvedAmount),
                        false
                      )}`}
              </div>
              <div className="mt-0.5 text-[11px] text-muted-foreground">
                {balanceReconciliation.totalPotentialDuplicates} dup ·{' '}
                {balanceReconciliation.totalPossibleMissingGaps} gap ·{' '}
                {balanceReconciliation.totalUnmatchedTransactions} unmatched
              </div>
            </div>
          </div>

          {reconciliationSummary.rows.length > 0 && (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-border text-muted-foreground">
                  <tr>
                    <th className="py-2 pr-3 font-medium">Bank Account</th>
                    <th className="px-3 py-2 text-right font-medium">Expected Balance</th>
                    <th className="px-3 py-2 text-right font-medium">Statement Balance</th>
                    <th className="px-3 py-2 text-right font-medium">Difference</th>
                    <th className="px-3 py-2 text-right font-medium">Duplicates / Gaps</th>
                    <th className="py-2 pl-3 text-right font-medium">Unresolved</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {reconciliationSummary.rows.map((row) => {
                    const hasIssues =
                      row.potentialDuplicates.length > 0 ||
                      row.possibleMissingTransactions.length > 0 ||
                      row.unmatchedTransactions.length > 0 ||
                      (row.openingBalanceDiscrepancy !== null &&
                        Math.abs(row.openingBalanceDiscrepancy) > 0.01);
                    const isExpanded = expandedReconAccountId === row.accountId;

                    return (
                      <React.Fragment key={row.accountId}>
                        <tr
                          onClick={() => {
                            if (hasIssues) {
                              setExpandedReconAccountId(isExpanded ? null : row.accountId);
                            } else {
                              onDrillDown({
                                accountId: row.accountId,
                                dateFrom: from,
                                dateTo: to,
                              });
                            }
                          }}
                          className="cursor-pointer transition-colors hover:bg-secondary/35"
                        >
                          <td className="py-2.5 pr-3">
                            <span className="font-medium text-foreground">
                              {row.customName || row.bankName}
                            </span>
                            {row.customName && row.customName !== row.bankName && (
                              <span className="ml-1.5 text-muted-foreground">· {row.bankName}</span>
                            )}
                            {hasIssues && (
                              <span className="ml-2 text-[10px] font-medium text-amber-600 dark:text-amber-400">
                                {isExpanded ? 'Hide audit' : 'Inspect audit'}
                              </span>
                            )}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-foreground">
                            {formatINR(row.expectedClosingBalance, false)}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-muted-foreground">
                            {row.actualStatementBalance !== null
                              ? formatINR(row.actualStatementBalance, false)
                              : 'Unavailable'}
                          </td>
                          <td
                            className={`whitespace-nowrap px-3 py-2.5 text-right font-mono font-medium tabular-nums ${
                              row.difference === null
                                ? 'text-muted-foreground'
                                : Math.abs(row.difference) <= 0.01
                                  ? 'text-emerald-600 dark:text-emerald-400'
                                  : 'text-red-600 dark:text-red-400'
                            }`}
                          >
                            {row.difference === null
                              ? '—'
                              : Math.abs(row.difference) <= 0.01
                                ? '₹0'
                                : `${row.difference > 0 ? '+' : '−'}${formatINR(Math.abs(row.difference), false)}`}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-muted-foreground">
                            {row.potentialDuplicates.length} dup /{' '}
                            {row.possibleMissingTransactions.length} gap
                          </td>
                          <td
                            className={`whitespace-nowrap py-2.5 pl-3 text-right font-mono font-medium tabular-nums ${
                              row.unresolvedAmount === null
                                ? 'text-muted-foreground'
                                : Math.abs(row.unresolvedAmount) <= 0.01
                                  ? 'text-emerald-600 dark:text-emerald-400'
                                  : 'text-amber-600 dark:text-amber-400'
                            }`}
                          >
                            {row.unresolvedAmount === null
                              ? '—'
                              : Math.abs(row.unresolvedAmount) <= 0.01
                                ? '₹0'
                                : `${row.unresolvedAmount > 0 ? '+' : '−'}${formatINR(Math.abs(row.unresolvedAmount), false)}`}
                          </td>
                        </tr>
                        {isExpanded && hasIssues && (
                          <tr className="bg-secondary/20">
                            <td colSpan={6} className="px-3 py-3 text-xs">
                              <div className="space-y-2">
                                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
                                  <span>
                                    Opening {formatINR(row.openingBalance, false)} + Credits{' '}
                                    {formatINR(row.totalCredits, false)} − Debits{' '}
                                    {formatINR(row.totalDebits, false)} = Expected{' '}
                                    {formatINR(row.expectedClosingBalance, false)}
                                  </span>
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      onDrillDown({ accountId: row.accountId });
                                    }}
                                    className="font-medium text-primary hover:underline cursor-pointer"
                                  >
                                    View account transactions
                                  </button>
                                </div>
                                {row.openingBalanceDiscrepancy !== null &&
                                  Math.abs(row.openingBalanceDiscrepancy) > 0.01 && (
                                    <div className="rounded border border-amber-500/30 bg-amber-500/5 px-2.5 py-1.5 text-[11px] text-foreground">
                                      Opening balance differs from first printed statement row by{' '}
                                      <strong className="font-mono">
                                        {row.openingBalanceDiscrepancy > 0 ? '+' : '−'}
                                        {formatINR(Math.abs(row.openingBalanceDiscrepancy), false)}
                                      </strong>
                                      . Verify the account&apos;s opening balance in Bank Accounts.
                                    </div>
                                  )}
                                {row.potentialDuplicates.length > 0 && (
                                  <div className="space-y-1">
                                    <div className="font-medium text-foreground">
                                      Potential Duplicate Transactions ({row.potentialDuplicates.length})
                                    </div>
                                    {row.potentialDuplicates.slice(0, 4).map((dup) => (
                                      <div
                                        key={`${dup.txAId}-${dup.txBId}`}
                                        className="rounded border border-border bg-card px-2.5 py-1.5 text-[11px] text-muted-foreground"
                                      >
                                        <span className="font-mono text-foreground">
                                          {formatDateDisplay(dup.dateA)} · {formatINR(dup.amount)} ({dup.direction})
                                        </span>{' '}
                                        — {dup.reason}
                                      </div>
                                    ))}
                                  </div>
                                )}
                                {row.possibleMissingTransactions.length > 0 && (
                                  <div className="space-y-1">
                                    <div className="font-medium text-foreground">
                                      Possible Missing Transactions ({row.possibleMissingTransactions.length})
                                    </div>
                                    {row.possibleMissingTransactions.slice(0, 4).map((gap) => (
                                      <div
                                        key={`${gap.beforeTxId}-${gap.afterTxId}`}
                                        className="rounded border border-border bg-card px-2.5 py-1.5 text-[11px] text-muted-foreground"
                                      >
                                        {gap.explanation}
                                      </div>
                                    ))}
                                  </div>
                                )}
                                {row.unmatchedTransactions.length > 0 && (
                                  <div className="text-[11px] text-muted-foreground">
                                    Unmatched / unanchored rows: {row.unmatchedTransactions.length}
                                  </div>
                                )}
                              </div>
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Section 3: Monthly Money Received vs Monthly Expenses + Financial Flow Breakdown */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        <Card className="lg:col-span-7">
          <CardHeader className="flex flex-row items-center justify-between pb-3">
            <div>
              <CardTitle>Monthly Money Received vs Monthly Expenses</CardTitle>
              <CardDescription>Click any month to inspect its transactions</CardDescription>
            </div>
            <div className="flex items-center gap-4 text-xs text-muted-foreground">
              <span className="flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded-xs bg-emerald-600" />
                Received
              </span>
              <span className="flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded-xs bg-slate-700 dark:bg-slate-400" />
                Expenses
              </span>
            </div>
          </CardHeader>
          <CardContent>
            {monthlySeries.length === 0 ? (
              <div className="flex h-64 items-center justify-center text-sm text-muted-foreground">
                No classified income or personal expenses in this period.
              </div>
            ) : (
              <div className="h-68 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={monthlySeries} margin={{ top: 8, right: 8, left: 0, bottom: 4 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" vertical={false} />
                    <XAxis
                      dataKey="label"
                      tick={{ fontSize: 12, fill: 'var(--muted-foreground)' }}
                      axisLine={false}
                      tickLine={false}
                    />
                    <YAxis
                      tickFormatter={(v) => formatCompactINR(v)}
                      tick={{ fontSize: 11, fill: 'var(--muted-foreground)' }}
                      axisLine={false}
                      tickLine={false}
                      width={60}
                    />
                    <Tooltip
                      cursor={{ fill: 'var(--secondary)', opacity: 0.45 }}
                      contentStyle={{
                        backgroundColor: 'var(--card)',
                        borderColor: 'var(--border)',
                        borderRadius: '6px',
                        fontSize: '12px',
                        color: 'var(--foreground)',
                      }}
                      formatter={(value: unknown, name: unknown) => [
                        formatINR(Number(value)),
                        String(name) === 'received' ? 'Monthly Money Received' : 'Monthly Expenses',
                      ]}
                    />
                    <Bar
                      dataKey="received"
                      name="received"
                      fill="#00a878"
                      radius={[4, 4, 0, 0]}
                      maxBarSize={26}
                      className="cursor-pointer"
                      onClick={(data) => {
                        const row = data?.payload as { month?: string } | undefined;
                        if (row?.month) handleMonthClick(row.month);
                      }}
                    />
                    <Bar
                      dataKey="expense"
                      name="expense"
                      fill="#475569"
                      radius={[4, 4, 0, 0]}
                      maxBarSize={26}
                      className="cursor-pointer"
                      onClick={(data) => {
                        const row = data?.payload as { month?: string } | undefined;
                        if (row?.month) handleMonthClick(row.month);
                      }}
                    />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            )}
          </CardContent>
        </Card>

        <Card className="lg:col-span-5">
          <CardHeader className="flex flex-row items-center justify-between pb-3">
            <div>
              <CardTitle>Period Cash Flow Summary</CardTitle>
              <CardDescription>
                Additional period flows not shown in the summary grid above
              </CardDescription>
            </div>
            <Button variant="ghost" size="sm" onClick={() => onNavigate('analytics')}>
              Monthly Report
              <ArrowRight className="h-3.5 w-3.5" />
            </Button>
          </CardHeader>
          <CardContent className="p-0">
            <div className="divide-y divide-border border-t border-border text-xs">
              <button
                type="button"
                onClick={() =>
                  onDrillDown({
                    classification: 'actual_income',
                    dateFrom: from,
                    dateTo: to,
                    accountId: selectedAccountId,
                  })
                }
                className="flex w-full items-center justify-between px-5 py-3 text-left transition-colors hover:bg-secondary/35 cursor-pointer"
              >
                <span className="text-muted-foreground">Actual Income (Earned)</span>
                <span className="font-mono font-medium tabular-nums text-emerald-600 dark:text-emerald-400">
                  +{formatINR(ledger.actualIncome, false)}
                </span>
              </button>

              <button
                type="button"
                onClick={() => onNavigate('loans')}
                className="flex w-full items-center justify-between px-5 py-3 text-left transition-colors hover:bg-secondary/35 cursor-pointer"
              >
                <span className="text-muted-foreground">Principal Recovered (Period)</span>
                <span className="font-mono font-medium tabular-nums text-emerald-600 dark:text-emerald-400">
                  +{formatINR(ledger.totalLoanPrincipalRecovered, false)}
                </span>
              </button>

              <button
                type="button"
                onClick={() => onNavigate('investments')}
                className="flex w-full items-center justify-between px-5 py-3 text-left transition-colors hover:bg-secondary/35 cursor-pointer"
              >
                <span className="text-muted-foreground">Investments (Deployed / Redeemed)</span>
                <span className="font-mono font-medium tabular-nums text-foreground">
                  {formatINR(ledger.periodInvestments, false)} /{' '}
                  <span className="text-emerald-600 dark:text-emerald-400">
                    {formatINR(ledger.periodInvestmentRedemptions, false)}
                  </span>
                </span>
              </button>

              <button
                type="button"
                onClick={() => onNavigate('loans_emis')}
                className="flex w-full items-center justify-between px-5 py-3 text-left transition-colors hover:bg-secondary/35 cursor-pointer"
              >
                <span className="text-muted-foreground">Borrowings (Received / Principal Repaid)</span>
                <span className="font-mono font-medium tabular-nums text-foreground">
                  {formatINR(ledger.periodMoneyBorrowed, false)} /{' '}
                  {formatINR(ledger.periodLoanPrincipalRepaid, false)}
                </span>
              </button>

              <button
                type="button"
                onClick={() =>
                  onDrillDown({
                    classification: 'cash_withdrawal',
                    dateFrom: from,
                    dateTo: to,
                    accountId: selectedAccountId,
                  })
                }
                className="flex w-full items-center justify-between px-5 py-3 text-left transition-colors hover:bg-secondary/35 cursor-pointer"
              >
                <span className="text-muted-foreground">ATM / Cash Withdrawals (Non-Expense)</span>
                <span className="font-mono font-medium tabular-nums text-muted-foreground">
                  {formatINR(ledger.periodCashWithdrawals, false)}
                </span>
              </button>

              <button
                type="button"
                onClick={() => onNavigate('transfers')}
                className="flex w-full items-center justify-between px-5 py-3 text-left transition-colors hover:bg-secondary/35 cursor-pointer"
              >
                <span className="text-muted-foreground">
                  Internal Transfers ({ledger.internalTransferCount})
                </span>
                <span className="font-mono font-medium tabular-nums text-muted-foreground">
                  {formatINR(ledger.internalTransfersVolume, false)}
                </span>
              </button>

              <div className="flex items-center justify-between bg-secondary/20 px-5 py-3">
                <span className="font-medium text-foreground">Operating Surplus (Income − Expense)</span>
                <span
                  className={`font-mono font-semibold tabular-nums ${
                    ledger.operatingSurplus >= 0
                      ? 'text-emerald-600 dark:text-emerald-400'
                      : 'text-red-600 dark:text-red-400'
                  }`}
                >
                  {ledger.operatingSurplus >= 0 ? '+' : '−'}
                  {formatINR(Math.abs(ledger.operatingSurplus), false)}
                </span>
              </div>
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Section 4: Expense Category Breakdown + Recent Transactions */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        <Card className="lg:col-span-5">
          <CardHeader className="pb-3">
            <CardTitle>Expense Category Breakdown</CardTitle>
            <CardDescription>Personal expenses grouped by category</CardDescription>
          </CardHeader>
          <CardContent>
            {categoryBreakdown.length === 0 ? (
              <div className="flex h-64 items-center justify-center text-sm text-muted-foreground">
                No personal expenses in this period.
              </div>
            ) : (
              <div className="grid grid-cols-1 items-center gap-4 sm:grid-cols-2">
                <div className="h-56 w-full">
                  <ResponsiveContainer width="100%" height="100%">
                    <PieChart>
                      <Pie
                        data={categoryBreakdown.slice(0, 7)}
                        dataKey="amount"
                        nameKey="name"
                        cx="50%"
                        cy="50%"
                        innerRadius={52}
                        outerRadius={80}
                        paddingAngle={2}
                        className="cursor-pointer"
                        onClick={(entry) => {
                          const row = entry?.payload as { categoryId?: string } | undefined;
                          if (row?.categoryId) {
                            onDrillDown({
                              categoryId: row.categoryId,
                              classification: 'actual_expense',
                              dateFrom: from,
                              dateTo: to,
                              accountId: selectedAccountId,
                            });
                          }
                        }}
                      >
                        {categoryBreakdown.slice(0, 7).map((item) => (
                          <Cell key={item.categoryId} fill={item.color} stroke="none" />
                        ))}
                      </Pie>
                      <Tooltip
                        contentStyle={{
                          backgroundColor: 'var(--card)',
                          borderColor: 'var(--border)',
                          borderRadius: '6px',
                          fontSize: '12px',
                          color: 'var(--foreground)',
                        }}
                        formatter={(val: unknown) => formatINR(Number(val))}
                      />
                    </PieChart>
                  </ResponsiveContainer>
                </div>

                <div className="max-h-56 space-y-2 overflow-y-auto pr-1">
                  {categoryBreakdown.slice(0, 7).map((item) => {
                    const pct =
                      ledger.actualExpenses > 0
                        ? Math.round((item.amount / ledger.actualExpenses) * 100)
                        : 0;
                    return (
                      <button
                        key={item.categoryId}
                        type="button"
                        onClick={() =>
                          onDrillDown({
                            categoryId: item.categoryId,
                            classification: 'actual_expense',
                            dateFrom: from,
                            dateTo: to,
                            accountId: selectedAccountId,
                          })
                        }
                        className="flex w-full items-center justify-between gap-2 rounded px-1.5 py-1 text-left text-xs transition-colors hover:bg-secondary cursor-pointer"
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <span
                            className="h-2.5 w-2.5 shrink-0 rounded-xs"
                            style={{ backgroundColor: item.color }}
                          />
                          <span className="truncate font-medium text-foreground">{item.name}</span>
                        </span>
                        <span className="shrink-0 font-mono tabular-nums text-muted-foreground">
                          {formatCompactINR(item.amount)} · {pct}%
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </CardContent>
        </Card>

        <Card className="overflow-hidden lg:col-span-7">
          <CardHeader className="flex flex-row items-center justify-between border-b border-border pb-3">
            <div>
              <CardTitle>Recent Transactions</CardTitle>
              <CardDescription>Latest bank activity in the selected period</CardDescription>
            </div>
            <Button variant="ghost" size="sm" onClick={() => onNavigate('transactions')}>
              View All
              <ArrowRight className="h-3.5 w-3.5" />
            </Button>
          </CardHeader>
          <CardContent className="p-0">
            {recentTransactions.length === 0 ? (
              <div className="flex h-64 items-center justify-center text-sm text-muted-foreground">
                No transactions in the selected period.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-border bg-secondary/35 text-muted-foreground">
                    <tr>
                      <th className="px-4 py-2.5 font-medium">Date</th>
                      <th className="px-4 py-2.5 font-medium">Description</th>
                      <th className="px-4 py-2.5 font-medium">Account</th>
                      <th className="px-4 py-2.5 font-medium">Status</th>
                      <th className="px-4 py-2.5 text-right font-medium">Amount</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {recentTransactions.map((tx) => {
                      const acc = accountMap.get(tx.accountId);
                      const ent = resolveTransactionEntity(tx, entities, entityMap);
                      const cls = getEffectiveClassification(tx);
                      const clsMeta = getClassificationMeta(cls);
                      const isCredit = tx.credit > 0;

                      return (
                        <tr
                          key={tx.id}
                          onClick={() =>
                            onDrillDown({
                              search: tx.beneficiary || tx.description,
                              accountId: selectedAccountId,
                            })
                          }
                          className="cursor-pointer transition-colors hover:bg-secondary/30"
                        >
                          <td className="whitespace-nowrap px-4 py-2.5 font-mono tabular-nums text-muted-foreground">
                            {formatDateDisplay(tx.date)}
                          </td>
                          <td className="max-w-[220px] px-4 py-2.5">
                            <div className="truncate font-medium text-foreground">
                              {tx.description}
                            </div>
                            {(ent?.name || tx.beneficiary) && (
                              <div className="truncate text-[11px] text-muted-foreground">
                                {ent?.name || tx.beneficiary}
                              </div>
                            )}
                          </td>
                          <td className="whitespace-nowrap px-4 py-2.5 text-muted-foreground">
                            {acc?.customName || tx.bankName}
                          </td>
                          <td className="whitespace-nowrap px-4 py-2.5">
                            {tx.classificationStatus === 'review' ? (
                              <span className="font-medium text-amber-600 dark:text-amber-400">
                                Needs Review
                              </span>
                            ) : (
                              <span className="text-muted-foreground">{clsMeta.shortLabel}</span>
                            )}
                          </td>
                          <td
                            className={`whitespace-nowrap px-4 py-2.5 text-right font-mono font-medium tabular-nums ${
                              isCredit
                                ? 'text-emerald-600 dark:text-emerald-400'
                                : 'text-red-600 dark:text-red-400'
                            }`}
                          >
                            {isCredit ? `+${formatINR(tx.credit)}` : `−${formatINR(tx.debit)}`}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      {/* Section 5: Top Merchants & Top Persons (Preserved Split Expense Charts) */}
      <SplitActualExpenseCharts
        accounts={accounts}
        transactions={transactions}
        entities={entities}
        selectedAccountId={selectedAccountId}
        dateFrom={from}
        dateTo={to}
        onNavigate={onNavigate}
        onDrillDown={onDrillDown}
      />
    </div>
  );
}
