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
  formatINR,
  formatMonthLabel,
  getDateRangeFromPreset,
  toIsoDate,
} from '../lib/utils';
import {
  computeFinancialLedgerMetrics,
  getTransactionActualExpense,
  getTransactionActualIncome,
  isInternalTransferTx,
} from '../lib/engine/accountingEngine';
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

  // Authoritative Personal Financial Ledger computation (unmodified accounting engine)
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

  // 1. Monthly Income vs Expenses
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

  // 2. Where Money Went (Category-wise Actual Expenses)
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

  // 3. Bank-wise Balances (sorted highest balance first)
  const bankBalances = useMemo(() => {
    const sorted = [...ledger.accountBalances].sort((a, b) => b.closingBalance - a.closingBalance);
    const maxAbs = Math.max(
      ...sorted.map((a) => Math.abs(a.closingBalance)),
      1
    );
    return { items: sorted, maxAbs };
  }, [ledger.accountBalances]);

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
            No bank statements imported yet
          </h2>
          <p className="mt-1.5 max-w-md text-sm text-muted-foreground">
            Import PDF, Excel, or CSV bank statements from any bank to view balances, income, expenses, loans, and money flow locally in your browser.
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
      {/* Compact Period Selector Bar */}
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

      {/* Subtle Classification Review Notice (only shown when items need confirmation) */}
      {ledger.reviewClassificationCount > 0 && (
        <div className="flex flex-col gap-2.5 rounded-lg border border-border bg-secondary/35 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-center gap-2.5 text-xs">
            <AlertCircle className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
            <span className="text-foreground">
              <strong className="font-semibold">
                {ledger.reviewClassificationCount} transaction
                {ledger.reviewClassificationCount === 1 ? '' : 's'}
              </strong>{' '}
              need classification review before counting toward income or expenses.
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

      {/* Primary 6 Financial KPIs — Clean Single-Elevation Hairline Strip */}
      <div className="grid grid-cols-2 divide-y divide-border overflow-hidden rounded-lg border border-border bg-card sm:grid-cols-3 lg:grid-cols-6 lg:divide-x lg:divide-y-0">
        <button
          type="button"
          onClick={() => onNavigate('accounts')}
          className="p-4 text-left transition-colors hover:bg-secondary/40 cursor-pointer"
        >
          <div className="text-xs font-medium text-muted-foreground">Total Bank Balance</div>
          <div className="mt-1.5 font-mono text-lg font-semibold tabular-nums text-foreground">
            {formatINR(ledger.totalBankBalances, false)}
          </div>
          <div className="mt-1 text-[11px] text-muted-foreground">
            {ledger.accountBalances.length} account{ledger.accountBalances.length === 1 ? '' : 's'}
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
              ? `Incl. ${formatCompactINR(ledger.loanInterestReceived)} interest`
              : 'Earned inflows'}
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
            Excludes loans &amp; transfers
          </div>
        </button>

        <button
          type="button"
          onClick={() => onNavigate('loans')}
          className="p-4 text-left transition-colors hover:bg-secondary/40 cursor-pointer"
        >
          <div className="text-xs font-medium text-muted-foreground">Outstanding Loans</div>
          <div className="mt-1.5 font-mono text-lg font-semibold tabular-nums text-primary">
            {formatINR(ledger.outstandingLoanReceivables, false)}
          </div>
          <div className="mt-1 text-[11px] text-muted-foreground">Receivable principal</div>
        </button>

        <button
          type="button"
          onClick={() => onNavigate('loans')}
          className="p-4 text-left transition-colors hover:bg-secondary/40 cursor-pointer"
        >
          <div className="text-xs font-medium text-muted-foreground">Money Lent</div>
          <div className="mt-1.5 font-mono text-lg font-semibold tabular-nums text-foreground">
            {formatINR(ledger.totalMoneyLent, false)}
          </div>
          <div className="mt-1 text-[11px] text-muted-foreground">
            {ledger.totalLoanPrincipalRecovered > 0
              ? `${formatCompactINR(ledger.totalLoanPrincipalRecovered)} recovered`
              : 'Selected period'}
          </div>
        </button>

        <div className="p-4 text-left">
          <div className="text-xs font-medium text-muted-foreground">Net Financial Position</div>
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
            Cash + Loans + Assets − Debt
          </div>
        </div>
      </div>

      {/* Row 1: Monthly Income vs Expenses + Where Money Went */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        <Card className="lg:col-span-7">
          <CardHeader className="flex flex-row items-center justify-between pb-3">
            <div>
              <CardTitle>Monthly Income vs Expenses</CardTitle>
              <CardDescription>Click any month to inspect transactions</CardDescription>
            </div>
            <div className="flex items-center gap-4 text-xs text-muted-foreground">
              <span className="flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded-xs bg-emerald-600" />
                Income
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
                No classified income or expenses in this period.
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
                        String(name) === 'income' ? 'Actual Income' : 'Actual Expenses',
                      ]}
                    />
                    <Bar
                      dataKey="income"
                      name="income"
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
          <CardHeader className="pb-3">
            <CardTitle>Where Money Went</CardTitle>
            <CardDescription>Actual expenses by category</CardDescription>
          </CardHeader>
          <CardContent>
            {categoryBreakdown.length === 0 ? (
              <div className="flex h-64 items-center justify-center text-sm text-muted-foreground">
                No actual expenses in this period.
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
      </div>

      {/* Row 2: Bank-wise Balances + Money Flow Summary */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        <Card className="lg:col-span-6">
          <CardHeader className="flex flex-row items-center justify-between pb-3">
            <div>
              <CardTitle>Bank-wise Balances</CardTitle>
              <CardDescription>Current balance per connected bank account</CardDescription>
            </div>
            <Button variant="ghost" size="sm" onClick={() => onNavigate('accounts')}>
              Manage
              <ArrowRight className="h-3.5 w-3.5" />
            </Button>
          </CardHeader>
          <CardContent>
            {bankBalances.items.length === 0 ? (
              <div className="py-10 text-center text-sm text-muted-foreground">
                No bank accounts configured yet.
              </div>
            ) : (
              <div className="space-y-3">
                {bankBalances.items.map((acc) => {
                  const widthPct = Math.min(
                    100,
                    Math.max(4, Math.round((Math.abs(acc.closingBalance) / bankBalances.maxAbs) * 100))
                  );
                  return (
                    <button
                      key={acc.accountId}
                      type="button"
                      onClick={() =>
                        onDrillDown({
                          accountId: acc.accountId,
                          dateFrom: from,
                          dateTo: to,
                        })
                      }
                      className="block w-full rounded-md px-2 py-1.5 text-left transition-colors hover:bg-secondary/50 cursor-pointer"
                    >
                      <div className="flex items-baseline justify-between gap-3 text-xs">
                        <div className="min-w-0 truncate">
                          <span className="font-medium text-foreground">
                            {acc.customName || acc.bankName}
                          </span>
                          {acc.customName && acc.customName !== acc.bankName && (
                            <span className="ml-1.5 text-muted-foreground">· {acc.bankName}</span>
                          )}
                        </div>
                        <span
                          className={`shrink-0 font-mono font-semibold tabular-nums ${
                            acc.closingBalance < 0
                              ? 'text-red-600 dark:text-red-400'
                              : 'text-foreground'
                          }`}
                        >
                          {formatINR(acc.closingBalance, false)}
                        </span>
                      </div>
                      <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-secondary">
                        <div
                          className="h-full rounded-full bg-primary/80"
                          style={{ width: `${widthPct}%` }}
                        />
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </CardContent>
        </Card>

        <Card className="lg:col-span-6">
          <CardHeader className="flex flex-row items-center justify-between pb-3">
            <div>
              <CardTitle>Money Flow Summary</CardTitle>
              <CardDescription>How money moved during the selected period</CardDescription>
            </div>
            <Button variant="ghost" size="sm" onClick={() => onNavigate('money_flow')}>
              Money Flow
              <ArrowRight className="h-3.5 w-3.5" />
            </Button>
          </CardHeader>
          <CardContent className="p-0">
            <div className="divide-y divide-border border-t border-border text-xs">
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
                className="flex w-full items-center justify-between px-5 py-3 text-left transition-colors hover:bg-secondary/35 cursor-pointer"
              >
                <span className="text-muted-foreground">Capital Introduced</span>
                <span className="font-mono font-medium tabular-nums text-foreground">
                  {formatINR(ledger.totalCapitalIntroduced, false)}
                </span>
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
                className="flex w-full items-center justify-between px-5 py-3 text-left transition-colors hover:bg-secondary/35 cursor-pointer"
              >
                <span className="text-muted-foreground">Actual Income Received</span>
                <span className="font-mono font-medium tabular-nums text-emerald-600 dark:text-emerald-400">
                  +{formatINR(ledger.actualIncome, false)}
                </span>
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
                className="flex w-full items-center justify-between px-5 py-3 text-left transition-colors hover:bg-secondary/35 cursor-pointer"
              >
                <span className="text-muted-foreground">Actual Expenses Spent</span>
                <span className="font-mono font-medium tabular-nums text-foreground">
                  −{formatINR(ledger.actualExpenses, false)}
                </span>
              </button>

              <button
                type="button"
                onClick={() => onNavigate('loans')}
                className="flex w-full items-center justify-between px-5 py-3 text-left transition-colors hover:bg-secondary/35 cursor-pointer"
              >
                <span className="text-muted-foreground">
                  Loans Lent / Principal Recovered
                </span>
                <span className="font-mono font-medium tabular-nums text-foreground">
                  {formatINR(ledger.totalMoneyLent, false)} /{' '}
                  <span className="text-emerald-600 dark:text-emerald-400">
                    {formatINR(ledger.totalLoanPrincipalRecovered, false)}
                  </span>
                </span>
              </button>

              <button
                type="button"
                onClick={() => onNavigate('transfers')}
                className="flex w-full items-center justify-between px-5 py-3 text-left transition-colors hover:bg-secondary/35 cursor-pointer"
              >
                <span className="text-muted-foreground">
                  Internal Account Transfers ({ledger.internalTransferCount})
                </span>
                <span className="font-mono font-medium tabular-nums text-muted-foreground">
                  {formatINR(ledger.internalTransfersVolume, false)}
                </span>
              </button>

              <div className="flex items-center justify-between bg-secondary/20 px-5 py-3">
                <span className="font-medium text-foreground">Net External Cash Flow</span>
                <span
                  className={`font-mono font-semibold tabular-nums ${
                    ledger.netCashFlow >= 0
                      ? 'text-emerald-600 dark:text-emerald-400'
                      : 'text-red-600 dark:text-red-400'
                  }`}
                >
                  {ledger.netCashFlow >= 0 ? '+' : ''}
                  {formatINR(ledger.netCashFlow, false)}
                </span>
              </div>
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Row 3: Top Merchants & Top Beneficiaries (Separate Charts) */}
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
