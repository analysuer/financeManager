import React, { useMemo, useState } from 'react';
import {
  Area,
  AreaChart,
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
  formatINR,
  formatMonthLabel,
  getDateRangeFromPreset,
  toIsoDate,
} from '../lib/utils';
import { computeConsolidatedTopBeneficiaries } from '../lib/engine/beneficiaryCore';
import {
  computeFinancialLedgerMetrics,
  getTransactionActualExpense,
  getTransactionActualIncome,
  isInternalTransferTx,
} from '../lib/engine/accountingEngine';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';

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
}

const DATE_PRESETS: Array<{ id: DateRangePreset; label: string }> = [
  { id: 'this_month', label: 'This Month' },
  { id: 'last_month', label: 'Last Month' },
  { id: '3_months', label: '3 Months' },
  { id: '6_months', label: '6 Months' },
  { id: 'this_year', label: 'This Year' },
  { id: 'all_time', label: 'All Time' },
  { id: 'custom', label: 'Custom Range' },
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
}: DashboardPageProps) {
  const [datePreset, setDatePreset] = useState<DateRangePreset>('6_months');
  const [customFrom, setCustomFrom] = useState<string>('');
  const [customTo, setCustomTo] = useState<string>('');

  const { from, to } = useMemo(
    () => getDateRangeFromPreset(datePreset, customFrom, customTo),
    [datePreset, customFrom, customTo]
  );

  const categoryMap = useMemo(() => new Map(categories.map((c) => [c.id, c])), [categories]);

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

  // Authoritative Personal Financial Ledger computation
  const ledger = useMemo(
    () =>
      computeFinancialLedgerMetrics({
        accounts,
        transactions,
        loans,
        loanRepayments,
        dateFrom: from,
        dateTo: to,
        selectedAccountId,
      }),
    [accounts, transactions, loans, loanRepayments, from, to, selectedAccountId]
  );

  // 1. Monthly Actual Income vs Actual Expenses & Spending Trend
  const monthlySeries = useMemo(() => {
    const map = new Map<string, { month: string; label: string; income: number; expense: number }>();
    for (const tx of externalTxs) {
      const inc = getTransactionActualIncome(tx);
      const exp = getTransactionActualExpense(tx);
      if (inc === 0 && exp === 0) continue;
      const month = tx.date.slice(0, 7);
      const entry = map.get(month) || {
        month,
        label: formatMonthLabel(month),
        income: 0,
        expense: 0,
      };
      entry.income += inc;
      entry.expense += exp;
      map.set(month, entry);
    }
    return Array.from(map.values()).sort((a, b) => a.month.localeCompare(b.month));
  }, [externalTxs]);

  // 2. Category-wise Actual Expenses (excludes loans, investments, transfers, and principal repayments)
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

  // 3. Bank-wise Distribution (Actual Expenses vs Actual Income aggregated per bank)
  const bankDistribution = useMemo(() => {
    const map = new Map<
      string,
      { bankName: string; spent: number; received: number; balance: number; count: number }
    >();
    for (const acc of ledger.accountBalances) {
      const entry = map.get(acc.bankName) || {
        bankName: acc.bankName,
        spent: 0,
        received: 0,
        balance: 0,
        count: 0,
      };
      entry.spent += acc.actualExpenses;
      entry.received += acc.actualIncome;
      entry.balance += acc.closingBalance;
      entry.count += acc.transactionCount;
      map.set(acc.bankName, entry);
    }
    return Array.from(map.values())
      .filter((b) => b.spent > 0 || b.received > 0 || b.count > 0)
      .sort((a, b) => b.spent - a.spent);
  }, [ledger.accountBalances]);

  // 4. Top 10 Merchants / Persons by Actual Expense Spend (excludes loan disbursements & investments)
  const topPayees = useMemo(() => {
    const expenseOnlyTxs = externalTxs.filter((tx) => getTransactionActualExpense(tx) > 0);
    return computeConsolidatedTopBeneficiaries(expenseOnlyTxs, entities, {
      direction: 'debit',
      entityTypeFilter: 'all',
      limit: 10,
    }).map((item) => ({
      name: item.name,
      entityId: item.entityId,
      amount: item.paid,
      count: item.count,
      aliasCount: item.aliasCount,
    }));
  }, [externalTxs, entities]);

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
      <Card className="mx-auto max-w-2xl">
        <CardContent className="flex flex-col items-center py-14 text-center">
          <FileUp className="h-10 w-10 text-muted-foreground" />
          <h2 className="mt-4 font-display text-lg font-semibold text-foreground">
            No bank statements imported yet
          </h2>
          <p className="mt-1.5 max-w-md text-sm text-muted-foreground">
            Import a CSV, Excel, or PDF statement from HDFC, SBI, ICICI, Axis, Kotak, Slice, BOI, or PNB to start analyzing your personal ledger locally in your browser.
          </p>
          <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
            <Button onClick={() => onNavigate('import')}>
              <FileUp className="h-4 w-4" />
              Import First Statement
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
      {/* Date Filter Bar */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-1 rounded-md border border-border bg-card p-1">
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
              className={`rounded px-3 py-1.5 text-xs font-medium whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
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

      {/* Classification Review Notice (only shown when uncertain transactions await confirmation) */}
      {ledger.reviewClassificationCount > 0 && (
        <div className="flex flex-col gap-2 rounded-lg border border-border bg-card px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-start gap-2.5 text-xs">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
            <div>
              <span className="font-semibold text-foreground">
                {ledger.reviewClassificationCount} transaction
                {ledger.reviewClassificationCount === 1 ? '' : 's'} pending financial classification
              </span>
              <span className="ml-1.5 text-muted-foreground">
                Unclassified entries stay out of Actual Income and Actual Expenses until you confirm whether they are income, expenses, capital, or loans.
              </span>
            </div>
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
            Review Queue
            <ArrowRight className="h-3.5 w-3.5" />
          </Button>
        </div>
      )}

      {/* 10 Separate Personal Financial Ledger KPIs — Hairline-Divided Two-Tier Overview */}
      <div className="space-y-3">
        {/* Tier 1: Cash Flow, Income & Expenses (Period Flow) */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between text-[11px] font-medium text-muted-foreground">
            <span>Income, Expenses &amp; Cash Flow (Selected Period)</span>
            <span>Capital, loans &amp; internal transfers strictly excluded from P&amp;L</span>
          </div>
          <div className="grid grid-cols-2 divide-y divide-border overflow-hidden rounded-lg border border-border bg-card sm:grid-cols-3 lg:grid-cols-5 lg:divide-x lg:divide-y-0">
            <button
              type="button"
              onClick={() =>
                onDrillDown({
                  classification: 'capital_introduced',
                  dateFrom: from,
                  dateTo: to,
                  accountId: selectedAccountId,
                })
              }
              className="p-4 text-left transition-colors hover:bg-secondary/40 cursor-pointer"
            >
              <div className="text-xs font-medium text-muted-foreground">Total Capital Introduced</div>
              <div className="mt-1.5 font-mono text-lg font-semibold tabular-nums text-foreground">
                {formatINR(ledger.totalCapitalIntroduced, false)}
              </div>
              <div className="mt-1 text-[11px] text-muted-foreground">
                Owner funds · Excluded from income
              </div>
            </button>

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
              className="p-4 text-left transition-colors hover:bg-secondary/40 cursor-pointer"
            >
              <div className="text-xs font-medium text-muted-foreground">Actual Income</div>
              <div className="mt-1.5 font-mono text-lg font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
                {formatINR(ledger.actualIncome, false)}
              </div>
              <div className="mt-1 text-[11px] text-muted-foreground">
                {ledger.loanInterestReceived > 0
                  ? `Incl. ${formatCompactINR(ledger.loanInterestReceived)} loan interest`
                  : 'Salary, business & interest only'}
              </div>
            </button>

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
              className="p-4 text-left transition-colors hover:bg-secondary/40 cursor-pointer"
            >
              <div className="text-xs font-medium text-muted-foreground">Actual Expenses</div>
              <div className="mt-1.5 font-mono text-lg font-semibold tabular-nums text-foreground">
                {formatINR(ledger.actualExpenses, false)}
              </div>
              <div className="mt-1 text-[11px] text-muted-foreground">
                {ledger.bankCharges > 0
                  ? `Incl. ${formatCompactINR(ledger.bankCharges)} bank charges`
                  : 'Genuine spend · Excl. loans'}
              </div>
            </button>

            <button
              type="button"
              onClick={() => onNavigate('transfers')}
              className="p-4 text-left transition-colors hover:bg-secondary/40 cursor-pointer"
            >
              <div className="text-xs font-medium text-muted-foreground">Internal Transfers</div>
              <div className="mt-1.5 font-mono text-lg font-semibold tabular-nums text-foreground">
                {formatINR(ledger.internalTransfersVolume, false)}
              </div>
              <div className="mt-1 text-[11px] text-muted-foreground">
                {ledger.internalTransferCount} transfer
                {ledger.internalTransferCount === 1 ? '' : 's'} · Excluded from P&amp;L
              </div>
            </button>

            <button
              type="button"
              onClick={() =>
                onDrillDown({
                  dateFrom: from,
                  dateTo: to,
                  accountId: selectedAccountId,
                })
              }
              className="p-4 text-left transition-colors hover:bg-secondary/40 cursor-pointer"
            >
              <div className="text-xs font-medium text-muted-foreground">Net Cash Flow</div>
              <div
                className={`mt-1.5 font-mono text-lg font-semibold tabular-nums ${
                  ledger.netCashFlow >= 0
                    ? 'text-emerald-600 dark:text-emerald-400'
                    : 'text-red-600 dark:text-red-400'
                }`}
              >
                {ledger.netCashFlow >= 0 ? '+' : ''}
                {formatINR(ledger.netCashFlow, false)}
              </div>
              <div className="mt-1 text-[11px] text-muted-foreground">
                External inflows minus outflows
              </div>
            </button>
          </div>
        </div>

        {/* Tier 2: Loans, Cash Balances & Net Financial Position (Balance Sheet) */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between text-[11px] font-medium text-muted-foreground">
            <span>Loans, Bank Balances &amp; Net Financial Position</span>
            <span>
              Assets (Cash + Receivables
              {ledger.otherAssetsInvestments > 0
                ? ` + ${formatCompactINR(ledger.otherAssetsInvestments)} Investments`
                : ''}
              )
              {ledger.totalLiabilities > 0
                ? ` − ${formatCompactINR(ledger.totalLiabilities)} Liabilities`
                : ''}
            </span>
          </div>
          <div className="grid grid-cols-2 divide-y divide-border overflow-hidden rounded-lg border border-border bg-card sm:grid-cols-3 lg:grid-cols-5 lg:divide-x lg:divide-y-0">
            <button
              type="button"
              onClick={() => onNavigate('loans')}
              className="p-4 text-left transition-colors hover:bg-secondary/40 cursor-pointer"
            >
              <div className="text-xs font-medium text-muted-foreground">Total Money Lent</div>
              <div className="mt-1.5 font-mono text-lg font-semibold tabular-nums text-foreground">
                {formatINR(ledger.totalMoneyLent, false)}
              </div>
              <div className="mt-1 text-[11px] text-muted-foreground">
                Period loans given · Not expense
              </div>
            </button>

            <button
              type="button"
              onClick={() => onNavigate('loans')}
              className="p-4 text-left transition-colors hover:bg-secondary/40 cursor-pointer"
            >
              <div className="text-xs font-medium text-muted-foreground">Total Loan Recoveries</div>
              <div className="mt-1.5 font-mono text-lg font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
                {formatINR(ledger.totalLoanPrincipalRecovered, false)}
              </div>
              <div className="mt-1 text-[11px] text-muted-foreground">
                Principal recovered · Not income
              </div>
            </button>

            <button
              type="button"
              onClick={() => onNavigate('loans')}
              className="p-4 text-left transition-colors hover:bg-secondary/40 cursor-pointer"
            >
              <div className="text-xs font-medium text-muted-foreground">
                Outstanding Loan Receivables
              </div>
              <div className="mt-1.5 font-mono text-lg font-semibold tabular-nums text-primary">
                {formatINR(ledger.outstandingLoanReceivables, false)}
              </div>
              <div className="mt-1 text-[11px] text-primary">Manage loans →</div>
            </button>

            <button
              type="button"
              onClick={() => onNavigate('accounts')}
              className="p-4 text-left transition-colors hover:bg-secondary/40 cursor-pointer"
            >
              <div className="text-xs font-medium text-muted-foreground">Total Bank Balances</div>
              <div className="mt-1.5 font-mono text-lg font-semibold tabular-nums text-foreground">
                {formatINR(ledger.totalBankBalances, false)}
              </div>
              <div className="mt-1 text-[11px] text-muted-foreground">
                Across {ledger.accountBalances.length} account
                {ledger.accountBalances.length === 1 ? '' : 's'}
              </div>
            </button>

            <div className="p-4">
              <div className="text-xs font-medium text-muted-foreground">
                Net Financial Position
              </div>
              <div
                className={`mt-1.5 font-mono text-lg font-semibold tabular-nums ${
                  ledger.netFinancialPosition >= 0
                    ? 'text-foreground'
                    : 'text-red-600 dark:text-red-400'
                }`}
              >
                {formatINR(ledger.netFinancialPosition, false)}
              </div>
              <div className="mt-1 text-[11px] text-muted-foreground">
                Bank + Receivables + Assets − Debt
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Row 1 Charts: Monthly Actual Income vs Actual Expenses + Category-wise Expenses */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        <Card className="lg:col-span-7">
          <CardHeader className="flex flex-row items-center justify-between">
            <div>
              <CardTitle>Monthly Actual Income vs Actual Expenses</CardTitle>
              <CardDescription>
                Excludes capital, loan principal, investments, and internal transfers · Click any month bar to inspect
              </CardDescription>
            </div>
            <div className="flex items-center gap-4 text-xs text-muted-foreground">
              <span className="flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded-xs bg-emerald-600" />
                Actual Income
              </span>
              <span className="flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded-xs bg-slate-700 dark:bg-slate-400" />
                Actual Expenses
              </span>
            </div>
          </CardHeader>
          <CardContent>
            {monthlySeries.length === 0 ? (
              <div className="flex h-64 items-center justify-center text-sm text-muted-foreground">
                No classified income or expense transactions in the selected date range.
              </div>
            ) : (
              <div className="h-72 w-full">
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
                      width={64}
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
                        String(name) === 'income' ? 'Actual Income' : 'Actual Expenses',
                      ]}
                    />
                    <Bar
                      dataKey="income"
                      name="income"
                      fill="#00a878"
                      radius={[4, 4, 0, 0]}
                      maxBarSize={28}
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
                      maxBarSize={28}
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
          <CardHeader>
            <CardTitle>Category-wise Actual Expenses</CardTitle>
            <CardDescription>
              Genuine expenses &amp; bank charges only · Click a category to inspect
            </CardDescription>
          </CardHeader>
          <CardContent>
            {categoryBreakdown.length === 0 ? (
              <div className="flex h-64 items-center justify-center text-sm text-muted-foreground">
                No actual expense data for this period.
              </div>
            ) : (
              <div className="grid grid-cols-1 items-center gap-4 sm:grid-cols-2">
                <div className="h-56 w-full">
                  <ResponsiveContainer width="100%" height="100%">
                    <PieChart>
                      <Pie
                        data={categoryBreakdown.slice(0, 8)}
                        dataKey="amount"
                        nameKey="name"
                        cx="50%"
                        cy="50%"
                        innerRadius={52}
                        outerRadius={82}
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
                        {categoryBreakdown.slice(0, 8).map((item) => (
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

                <div className="max-h-60 space-y-2 overflow-y-auto pr-1">
                  {categoryBreakdown.slice(0, 8).map((item) => {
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
      </div>

      {/* Row 2 Charts: Monthly Spending Trend + Bank-wise Distribution */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        <Card className="lg:col-span-6">
          <CardHeader>
            <CardTitle>Monthly Actual Expense Trend</CardTitle>
            <CardDescription>
              Genuine expense progression across months (excludes loans &amp; investments)
            </CardDescription>
          </CardHeader>
          <CardContent>
            {monthlySeries.length === 0 ? (
              <div className="flex h-60 items-center justify-center text-sm text-muted-foreground">
                No expense trend data available.
              </div>
            ) : (
              <div className="h-64 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <AreaChart data={monthlySeries} margin={{ top: 8, right: 12, left: 0, bottom: 4 }}>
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
                      width={64}
                    />
                    <Tooltip
                      contentStyle={{
                        backgroundColor: 'var(--card)',
                        borderColor: 'var(--border)',
                        borderRadius: '6px',
                        fontSize: '12px',
                        color: 'var(--foreground)',
                      }}
                      formatter={(val: unknown) => [formatINR(Number(val)), 'Actual Expenses']}
                    />
                    <Area
                      type="monotone"
                      dataKey="expense"
                      stroke="#00a878"
                      strokeWidth={2}
                      fill="#00a878"
                      fillOpacity={0.12}
                    />
                  </AreaChart>
                </ResponsiveContainer>
              </div>
            )}
          </CardContent>
        </Card>

        <Card className="lg:col-span-6">
          <CardHeader>
            <CardTitle>Bank-wise Actual Income &amp; Expenses</CardTitle>
            <CardDescription>Click a bank bar to view transactions from that bank</CardDescription>
          </CardHeader>
          <CardContent>
            {bankDistribution.length === 0 ? (
              <div className="flex h-60 items-center justify-center text-sm text-muted-foreground">
                No bank activity in selected period.
              </div>
            ) : (
              <div className="h-64 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart
                    data={bankDistribution}
                    layout="vertical"
                    margin={{ top: 4, right: 16, left: 10, bottom: 4 }}
                  >
                    <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" horizontal={false} />
                    <XAxis
                      type="number"
                      tickFormatter={(v) => formatCompactINR(v)}
                      tick={{ fontSize: 11, fill: 'var(--muted-foreground)' }}
                      axisLine={false}
                      tickLine={false}
                    />
                    <YAxis
                      type="category"
                      dataKey="bankName"
                      width={120}
                      tick={{ fontSize: 12, fill: 'var(--foreground)' }}
                      axisLine={false}
                      tickLine={false}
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
                      formatter={(val: unknown, name: unknown) => [
                        formatINR(Number(val)),
                        String(name) === 'spent' ? 'Actual Expenses' : 'Actual Income',
                      ]}
                    />
                    <Bar
                      dataKey="spent"
                      name="spent"
                      fill="#0f172a"
                      radius={[0, 4, 4, 0]}
                      maxBarSize={20}
                      className="cursor-pointer dark:fill-slate-300"
                      onClick={(data) => {
                        const row = data?.payload as { bankName?: string } | undefined;
                        if (row?.bankName) {
                          onDrillDown({
                            bankName: row.bankName,
                            dateFrom: from,
                            dateTo: to,
                          });
                        }
                      }}
                    />
                    <Bar
                      dataKey="received"
                      name="received"
                      fill="#00a878"
                      radius={[0, 4, 4, 0]}
                      maxBarSize={20}
                      className="cursor-pointer"
                      onClick={(data) => {
                        const row = data?.payload as { bankName?: string } | undefined;
                        if (row?.bankName) {
                          onDrillDown({
                            bankName: row.bankName,
                            dateFrom: from,
                            dateTo: to,
                          });
                        }
                      }}
                    />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      {/* Row 3: Top 10 Merchants / Persons by Actual Expense Spend */}
      <Card>
        <CardHeader className="flex flex-row items-center justify-between">
          <div>
            <CardTitle>Top 10 Merchants &amp; Persons by Actual Expense</CardTitle>
            <CardDescription>
              Consolidated across merged aliases and UPI IDs · Excludes loans lent and investments
            </CardDescription>
          </div>
          <Button variant="ghost" size="sm" onClick={() => onNavigate('people')}>
            People &amp; Merchants
            <ArrowRight className="h-3.5 w-3.5" />
          </Button>
        </CardHeader>
        <CardContent>
          {topPayees.length === 0 ? (
            <div className="py-10 text-center text-sm text-muted-foreground">
              No actual expense payments recorded in this date range.
            </div>
          ) : (
            <div className="h-80 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart
                  data={topPayees}
                  layout="vertical"
                  margin={{ top: 4, right: 24, left: 10, bottom: 4 }}
                >
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" horizontal={false} />
                  <XAxis
                    type="number"
                    tickFormatter={(v) => formatCompactINR(v)}
                    tick={{ fontSize: 11, fill: 'var(--muted-foreground)' }}
                    axisLine={false}
                    tickLine={false}
                  />
                  <YAxis
                    type="category"
                    dataKey="name"
                    width={165}
                    tick={{ fontSize: 12, fill: 'var(--foreground)' }}
                    axisLine={false}
                    tickLine={false}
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
                    formatter={(val: unknown) => [formatINR(Number(val)), 'Actual Expense']}
                  />
                  <Bar
                    dataKey="amount"
                    fill="#00a878"
                    radius={[0, 4, 4, 0]}
                    maxBarSize={22}
                    className="cursor-pointer"
                    onClick={(data) => {
                      const row = data?.payload as { entityId?: string; name?: string } | undefined;
                      if (row?.entityId) {
                        onDrillDown({
                          entityId: row.entityId,
                          classification: 'actual_expense',
                          dateFrom: from,
                          dateTo: to,
                        });
                      } else if (row?.name) {
                        onDrillDown({
                          search: row.name,
                          classification: 'actual_expense',
                          dateFrom: from,
                          dateTo: to,
                        });
                      }
                    }}
                  />
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
