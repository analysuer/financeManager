import React, { useMemo, useState } from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { ChevronDown, ChevronRight, Users } from 'lucide-react';
import type {
  AmountSegmentationConfig,
  BankAccount,
  Category,
  ContactGroup,
  DateRangePreset,
  Entity,
  LoanRecord,
  LoanRepayment,
  Transaction,
  TransactionFilterState,
} from '../types/finance';
import {
  addDaysIso,
  computeExpenseAnalyticsReport,
  computeMonthlyFinancialSummaries,
  computePeopleAndMerchantsIntelligence,
  getMonthLastDayIso,
  type ExpenseReportGranularity,
} from '../lib/engine/financialIntelligenceEngine';
import {
  formatCompactINR,
  formatDateDisplay,
  formatINR,
  getDateRangeFromPreset,
  toIsoDate,
} from '../lib/utils';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Input } from '../components/ui/input';
import { AmountSegmentationAnalytics } from '../components/AmountSegmentationAnalytics';
import { MoneyFlowAnalyzer } from '../components/MoneyFlowAnalyzer';
import { SplitActualExpenseCharts } from '../components/SplitActualExpenseCharts';

interface AnalyticsPageProps {
  accounts: BankAccount[];
  transactions: Transaction[];
  categories: Category[];
  entities: Entity[];
  contactGroups?: ContactGroup[];
  loans?: LoanRecord[];
  loanRepayments?: LoanRepayment[];
  selectedAccountId: string;
  amountConfig: AmountSegmentationConfig;
  onSaveAmountConfig: (nextConfig: AmountSegmentationConfig) => void;
  onDrillDown: (partialFilter: Partial<TransactionFilterState>) => void;
}

type AnalyticsTab =
  | 'expenses'
  | 'monthly_summary'
  | 'people_merchants'
  | 'money_flow'
  | 'amount_segmentation';

const PERIOD_PRESETS: Array<{ id: DateRangePreset; label: string }> = [
  { id: 'this_month', label: 'This Month' },
  { id: 'last_month', label: 'Last Month' },
  { id: '3_months', label: '3M' },
  { id: '6_months', label: '6M' },
  { id: 'this_year', label: 'This Year' },
  { id: 'all_time', label: 'All Time' },
  { id: 'custom', label: 'Custom' },
];

export function AnalyticsPage({
  accounts,
  transactions,
  categories,
  entities,
  contactGroups = [],
  loans = [],
  loanRepayments = [],
  selectedAccountId,
  amountConfig,
  onSaveAmountConfig,
  onDrillDown,
}: AnalyticsPageProps) {
  const [activeTab, setActiveTab] = useState<AnalyticsTab>('expenses');
  const [expenseGranularity, setExpenseGranularity] = useState<ExpenseReportGranularity>('monthly');
  const [datePreset, setDatePreset] = useState<DateRangePreset>('all_time');
  const [customFrom, setCustomFrom] = useState<string>('');
  const [customTo, setCustomTo] = useState<string>('');
  const [merchantSortMode, setMerchantSortMode] = useState<'spend' | 'frequency'>('spend');
  const [expandedPersonKey, setExpandedPersonKey] = useState<string | null>(null);
  const [expandedMerchantKey, setExpandedMerchantKey] = useState<string | null>(null);

  const scopedTransactions = useMemo(
    () =>
      selectedAccountId === 'all'
        ? transactions
        : transactions.filter((tx) => tx.accountId === selectedAccountId),
    [transactions, selectedAccountId]
  );

  // Resolve effective filter bounds (undefined when All Time so engines show complete history)
  const { filterFrom, filterTo } = useMemo(() => {
    if (datePreset === 'all_time') {
      return { filterFrom: undefined as string | undefined, filterTo: undefined as string | undefined };
    }
    const { from, to } = getDateRangeFromPreset(datePreset, customFrom, customTo);
    return { filterFrom: from || undefined, filterTo: to || undefined };
  }, [datePreset, customFrom, customTo]);

  // 1. Expense Analytics Report (Daily / Weekly / Monthly / Custom + Previous-Period Comparison)
  const expenseReport = useMemo(
    () =>
      computeExpenseAnalyticsReport({
        transactions,
        categories,
        granularity: expenseGranularity,
        dateFrom: filterFrom,
        dateTo: filterTo,
        selectedAccountId,
      }),
    [transactions, categories, expenseGranularity, filterFrom, filterTo, selectedAccountId]
  );

  // 2. Complete 14-Column Monthly Financial Summary
  const monthlySummaryReport = useMemo(
    () =>
      computeMonthlyFinancialSummaries({
        accounts,
        transactions,
        loans,
        loanRepayments,
        selectedAccountId,
        dateFrom: filterFrom,
        dateTo: filterTo,
      }),
    [accounts, transactions, loans, loanRepayments, selectedAccountId, filterFrom, filterTo]
  );

  // 3. People (Lending, Recovery, Interest, Receivables, Family Groups) & Merchants (Spend, Frequency, Monthly)
  const peopleMerchants = useMemo(
    () =>
      computePeopleAndMerchantsIntelligence({
        transactions,
        entities,
        contactGroups,
        loans,
        loanRepayments,
        dateFrom: filterFrom,
        dateTo: filterTo,
        selectedAccountId,
      }),
    [
      transactions,
      entities,
      contactGroups,
      loans,
      loanRepayments,
      filterFrom,
      filterTo,
      selectedAccountId,
    ]
  );

  const handleSelectPreset = (presetId: DateRangePreset) => {
    if (presetId === 'custom' && (!customFrom || !customTo)) {
      const dates = scopedTransactions.map((t) => t.date).filter(Boolean).sort();
      const fallbackEnd = dates[dates.length - 1] || toIsoDate(new Date());
      const fallbackStart = dates[0] || addDaysIso(fallbackEnd, -30);
      if (!customFrom) setCustomFrom(fallbackStart);
      if (!customTo) setCustomTo(fallbackEnd);
    }
    setDatePreset(presetId);
    if (presetId === 'custom') {
      setExpenseGranularity('custom');
    }
  };

  const handleGranularityClick = (g: ExpenseReportGranularity) => {
    setExpenseGranularity(g);
    if (g === 'custom' && datePreset !== 'custom') {
      handleSelectPreset('custom');
    }
  };

  const handleTrendPointDrillDown = (periodKey: string) => {
    if (/^\d{4}-\d{2}$/.test(periodKey)) {
      onDrillDown({
        dateFrom: `${periodKey}-01`,
        dateTo: getMonthLastDayIso(periodKey),
        classification: 'actual_expense',
        accountId: selectedAccountId,
      });
    } else if (expenseGranularity === 'weekly') {
      onDrillDown({
        dateFrom: periodKey,
        dateTo: addDaysIso(periodKey, 6),
        classification: 'actual_expense',
        accountId: selectedAccountId,
      });
    } else {
      onDrillDown({
        dateFrom: periodKey,
        dateTo: periodKey,
        classification: 'actual_expense',
        accountId: selectedAccountId,
      });
    }
  };

  const handleMonthDrillDown = (ym: string) => {
    onDrillDown({
      dateFrom: `${ym}-01`,
      dateTo: getMonthLastDayIso(ym),
      accountId: selectedAccountId,
    });
  };

  if (scopedTransactions.length === 0) {
    return (
      <Card>
        <CardContent className="py-16 text-center text-sm text-muted-foreground">
          Import bank statements or select a different account to inspect financial analytics.
        </CardContent>
      </Card>
    );
  }

  const displayedMerchants =
    merchantSortMode === 'spend'
      ? peopleMerchants.merchants.topBySpend
      : peopleMerchants.merchants.mostFrequent;

  return (
    <div className="space-y-6">
      {/* Header & Navigation Tabs */}
      <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <div>
          <h2 className="font-display text-lg font-semibold text-foreground">
            Financial Analytics
          </h2>
          <p className="text-xs text-muted-foreground">
            {activeTab === 'expenses'
              ? 'Actual personal spending by period and category — strictly separated from lending, investments, EMIs, cash, and transfers.'
              : activeTab === 'monthly_summary'
                ? 'Month-by-month bank balances, inflows, personal expenses, lending, investments, repayments, and Net Worth change.'
                : activeTab === 'people_merchants'
                  ? 'Consolidated person-wise lending & receivables (with Family Group rollups) alongside merchant spending & frequency.'
                  : activeTab === 'money_flow'
                    ? 'Old Funds vs New Funds batch tracking, FIFO or Proportional utilization, and balance reconciliation.'
                    : 'Configurable transaction amount ranges across banks, months, and categories.'}
          </p>
        </div>

        <div className="inline-flex flex-wrap items-center gap-1 rounded-md border border-border bg-card p-1">
          {(
            [
              { id: 'expenses', label: 'Expense Analytics' },
              { id: 'monthly_summary', label: 'Monthly Summary' },
              { id: 'people_merchants', label: 'People & Merchants' },
              { id: 'money_flow', label: 'Money Flow' },
              { id: 'amount_segmentation', label: 'Amount Ranges' },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id)}
              className={`rounded px-3 py-1.5 text-xs font-medium whitespace-nowrap cursor-pointer transition-colors ${
                activeTab === tab.id
                  ? 'bg-primary text-primary-foreground'
                  : 'text-muted-foreground hover:bg-secondary hover:text-foreground'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {/* Shared Period Filter Bar for Expense Analytics, Monthly Summary & People/Merchants */}
      {(activeTab === 'expenses' ||
        activeTab === 'monthly_summary' ||
        activeTab === 'people_merchants') && (
        <div className="flex flex-col gap-2.5 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
          <div className="inline-flex flex-wrap items-center gap-1 rounded-md border border-border bg-card p-1">
            {PERIOD_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                onClick={() => handleSelectPreset(preset.id)}
                className={`rounded px-2.5 py-1 text-xs font-medium whitespace-nowrap cursor-pointer transition-colors ${
                  datePreset === preset.id
                    ? 'bg-primary text-primary-foreground'
                    : 'text-muted-foreground hover:bg-secondary hover:text-foreground'
                }`}
              >
                {preset.label}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2">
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

            {activeTab === 'expenses' && (
              <div className="inline-flex rounded-md border border-border bg-card p-1">
                {(
                  [
                    { id: 'daily', label: 'Daily' },
                    { id: 'weekly', label: 'Weekly' },
                    { id: 'monthly', label: 'Monthly' },
                    { id: 'custom', label: 'Custom Range' },
                  ] as const
                ).map((g) => (
                  <button
                    key={g.id}
                    type="button"
                    onClick={() => handleGranularityClick(g.id)}
                    className={`rounded px-2.5 py-1 text-xs font-medium whitespace-nowrap cursor-pointer transition-colors ${
                      expenseGranularity === g.id
                        ? 'bg-secondary font-semibold text-foreground'
                        : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    {g.label}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 1: EXPENSE ANALYTICS */}
      {activeTab === 'expenses' && (
        <div className="space-y-6">
          {/* Unified 4-Cell Hairline KPI Bar */}
          <div className="grid grid-cols-1 divide-y divide-border overflow-hidden rounded-lg border border-border bg-card sm:grid-cols-2 lg:grid-cols-4 sm:divide-x sm:divide-y-0">
            <div className="p-4">
              <div className="text-xs font-medium text-muted-foreground">
                Total Personal Expenses
              </div>
              <div className="mt-1.5 font-mono text-xl font-semibold tabular-nums text-red-600 dark:text-red-400">
                {formatINR(expenseReport.totalExpenses, false)}
              </div>
              <div className="mt-1 text-[11px] text-muted-foreground">
                {expenseReport.creditCardBillPaymentsIncluded > 0
                  ? `Includes ${formatCompactINR(expenseReport.creditCardBillPaymentsIncluded)} CC bills (counted once)`
                  : 'Confirmed personal spending & bank charges'}
              </div>
            </div>

            <div className="p-4">
              <div className="text-xs font-medium text-muted-foreground">Expense Transactions</div>
              <div className="mt-1.5 font-mono text-xl font-semibold tabular-nums text-foreground">
                {expenseReport.transactionCount.toLocaleString('en-IN')}
              </div>
              <div className="mt-1 text-[11px] text-muted-foreground">
                Across {expenseReport.categoryBreakdown.length} categor
                {expenseReport.categoryBreakdown.length === 1 ? 'y' : 'ies'}
              </div>
            </div>

            <div className="p-4">
              <div className="text-xs font-medium text-muted-foreground">
                Average Transaction Amount
              </div>
              <div className="mt-1.5 font-mono text-xl font-semibold tabular-nums text-foreground">
                {formatINR(expenseReport.averageTransactionAmount, false)}
              </div>
              <div className="mt-1 text-[11px] text-muted-foreground">
                Mean actual personal expense
              </div>
            </div>

            <div className="p-4">
              <div className="text-xs font-medium text-muted-foreground">
                Previous Period Comparison
              </div>
              {expenseReport.previousPeriodComparison.hasPriorData &&
              expenseReport.previousPeriodComparison.deltaAmount !== null ? (
                <>
                  <div
                    className={`mt-1.5 font-mono text-xl font-semibold tabular-nums ${
                      expenseReport.previousPeriodComparison.deltaAmount <= 0
                        ? 'text-emerald-600 dark:text-emerald-400'
                        : 'text-red-600 dark:text-red-400'
                    }`}
                  >
                    {expenseReport.previousPeriodComparison.deltaAmount > 0 ? '+' : '−'}
                    {formatINR(
                      Math.abs(expenseReport.previousPeriodComparison.deltaAmount),
                      false
                    )}
                    {expenseReport.previousPeriodComparison.deltaPct !== null && (
                      <span className="ml-1.5 text-xs font-medium">
                        ({expenseReport.previousPeriodComparison.deltaPct > 0 ? '+' : ''}
                        {expenseReport.previousPeriodComparison.deltaPct.toFixed(1)}%)
                      </span>
                    )}
                  </div>
                  <div className="mt-1 text-[11px] text-muted-foreground">
                    {expenseReport.previousPeriodComparison.reason ||
                      `Prior (${expenseReport.previousPeriodComparison.priorDateFrom} to ${expenseReport.previousPeriodComparison.priorDateTo}): ${formatCompactINR(expenseReport.previousPeriodComparison.priorTotalExpenses || 0)}`}
                  </div>
                </>
              ) : (
                <>
                  <div className="mt-1.5 font-mono text-lg font-medium text-muted-foreground">
                    No prior data
                  </div>
                  <div className="mt-1 text-[11px] text-muted-foreground">
                    {expenseReport.previousPeriodComparison.reason ||
                      'Prior period records unavailable'}
                  </div>
                </>
              )}
            </div>
          </div>

          {/* Spending Trend Chart */}
          <Card>
            <CardHeader className="pb-3">
              <CardTitle>
                {expenseGranularity === 'daily'
                  ? 'Daily'
                  : expenseGranularity === 'weekly'
                    ? 'Weekly'
                    : expenseGranularity === 'monthly'
                      ? 'Monthly'
                      : 'Custom Range'}{' '}
                Personal Spending Trend
              </CardTitle>
              <CardDescription>
                Click any bar to inspect underlying expense transactions
              </CardDescription>
            </CardHeader>
            <CardContent>
              {expenseReport.trendPoints.length === 0 ? (
                <div className="flex h-60 items-center justify-center text-sm text-muted-foreground">
                  No confirmed personal expenses in the selected date range.
                </div>
              ) : (
                <div className="h-68 w-full">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart
                      data={expenseReport.trendPoints}
                      margin={{ top: 8, right: 12, left: 0, bottom: 4 }}
                    >
                      <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" vertical={false} />
                      <XAxis
                        dataKey="label"
                        tick={{ fontSize: 11, fill: 'var(--muted-foreground)' }}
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
                        formatter={(val: unknown) => [formatINR(Number(val)), 'Personal Expenses']}
                      />
                      <Bar
                        dataKey="amount"
                        fill="#334155"
                        radius={[4, 4, 0, 0]}
                        maxBarSize={32}
                        className="cursor-pointer dark:fill-slate-300"
                        onClick={(data) => {
                          const row = data?.payload as { periodKey?: string } | undefined;
                          if (row?.periodKey) handleTrendPointDrillDown(row.periodKey);
                        }}
                      />
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              )}
            </CardContent>
          </Card>

          {/* Category-wise Spending Breakdown (Chart + Table) */}
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
            <Card className="lg:col-span-6">
              <CardHeader className="pb-3">
                <CardTitle>Category-wise Spending</CardTitle>
                <CardDescription>Top expense categories in the selected period</CardDescription>
              </CardHeader>
              <CardContent>
                {expenseReport.categoryBreakdown.length === 0 ? (
                  <div className="flex h-60 items-center justify-center text-sm text-muted-foreground">
                    No category expenses recorded in this period.
                  </div>
                ) : (
                  <div className="h-72 w-full">
                    <ResponsiveContainer width="100%" height="100%">
                      <BarChart
                        data={expenseReport.categoryBreakdown.slice(0, 10)}
                        layout="vertical"
                        margin={{ top: 4, right: 18, left: 8, bottom: 4 }}
                      >
                        <CartesianGrid
                          strokeDasharray="3 3"
                          stroke="var(--border)"
                          horizontal={false}
                        />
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
                          width={125}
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
                          formatter={(val: unknown) => [formatINR(Number(val)), 'Spent']}
                        />
                        <Bar
                          dataKey="amount"
                          radius={[0, 4, 4, 0]}
                          maxBarSize={20}
                          className="cursor-pointer"
                          onClick={(data) => {
                            const row = data?.payload as { categoryId?: string } | undefined;
                            if (row?.categoryId) {
                              onDrillDown({
                                categoryId: row.categoryId,
                                classification: 'actual_expense',
                                dateFrom: filterFrom,
                                dateTo: filterTo,
                                accountId: selectedAccountId,
                              });
                            }
                          }}
                        >
                          {expenseReport.categoryBreakdown.slice(0, 10).map((entry) => (
                            <Cell key={entry.categoryId} fill={entry.color} />
                          ))}
                        </Bar>
                      </BarChart>
                    </ResponsiveContainer>
                  </div>
                )}
              </CardContent>
            </Card>

            <Card className="overflow-hidden lg:col-span-6">
              <CardHeader className="border-b border-border pb-3">
                <CardTitle>Category Summary</CardTitle>
                <CardDescription>Amount, count, average, and share of spending</CardDescription>
              </CardHeader>
              <CardContent className="p-0">
                {expenseReport.categoryBreakdown.length === 0 ? (
                  <div className="py-12 text-center text-sm text-muted-foreground">
                    No personal expenses recorded.
                  </div>
                ) : (
                  <div className="max-h-80 overflow-y-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="sticky top-0 border-b border-border bg-secondary/40 text-muted-foreground">
                        <tr>
                          <th className="px-4 py-2 font-medium">Category</th>
                          <th className="px-3 py-2 text-right font-medium">Txns</th>
                          <th className="px-3 py-2 text-right font-medium">Avg</th>
                          <th className="px-3 py-2 text-right font-medium">Share</th>
                          <th className="px-4 py-2 text-right font-medium">Total</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-border">
                        {expenseReport.categoryBreakdown.map((cat) => (
                          <tr
                            key={cat.categoryId}
                            onClick={() =>
                              onDrillDown({
                                categoryId: cat.categoryId,
                                classification: 'actual_expense',
                                dateFrom: filterFrom,
                                dateTo: filterTo,
                                accountId: selectedAccountId,
                              })
                            }
                            className="cursor-pointer transition-colors hover:bg-secondary/35"
                          >
                            <td className="px-4 py-2.5 font-medium text-foreground">
                              <span
                                className="mr-2 inline-block h-2 w-2 rounded-xs"
                                style={{ backgroundColor: cat.color }}
                              />
                              {cat.name}
                            </td>
                            <td className="px-3 py-2.5 text-right font-mono tabular-nums text-muted-foreground">
                              {cat.count}
                            </td>
                            <td className="px-3 py-2.5 text-right font-mono tabular-nums text-muted-foreground">
                              {formatINR(cat.average, false)}
                            </td>
                            <td className="px-3 py-2.5 text-right font-mono tabular-nums text-muted-foreground">
                              {cat.sharePct.toFixed(1)}%
                            </td>
                            <td className="px-4 py-2.5 text-right font-mono font-semibold tabular-nums text-foreground">
                              {formatINR(cat.amount, false)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </CardContent>
            </Card>
          </div>

          {/* Excluded Non-Expense Transparency Strip */}
          <div className="rounded-lg border border-border bg-secondary/20 px-4 py-3 text-xs text-muted-foreground">
            <div className="font-medium text-foreground">
              Non-Expense Outflows Strictly Excluded from Expense Totals
            </div>
            <div className="mt-1.5 flex flex-wrap gap-x-5 gap-y-1">
              <span>
                Money Lent:{' '}
                <strong className="font-mono text-foreground">
                  {formatINR(expenseReport.excludedNonExpenseTotals.moneyLent, false)}
                </strong>
              </span>
              <span>
                Investments:{' '}
                <strong className="font-mono text-foreground">
                  {formatINR(expenseReport.excludedNonExpenseTotals.investments, false)}
                </strong>
              </span>
              <span>
                Personal Loan EMIs &amp; Repayments:{' '}
                <strong className="font-mono text-foreground">
                  {formatINR(
                    expenseReport.excludedNonExpenseTotals.personalLoanEmisAndRepayments,
                    false
                  )}
                </strong>
              </span>
              <span>
                CC EMIs (Preventing Double Count):{' '}
                <strong className="font-mono text-foreground">
                  {formatINR(expenseReport.excludedNonExpenseTotals.creditCardEmisExcluded, false)}
                </strong>
              </span>
              <span>
                Cash Withdrawals:{' '}
                <strong className="font-mono text-foreground">
                  {formatINR(expenseReport.excludedNonExpenseTotals.cashWithdrawals, false)}
                </strong>
              </span>
              <span>
                Internal Transfers:{' '}
                <strong className="font-mono text-foreground">
                  {formatINR(expenseReport.excludedNonExpenseTotals.internalTransfers, false)}
                </strong>
              </span>
            </div>
          </div>
        </div>
      )}

      {/* TAB 2: COMPLETE 14-COLUMN MONTHLY FINANCIAL SUMMARY */}
      {activeTab === 'monthly_summary' && (
        <Card className="overflow-hidden">
          <CardHeader className="border-b border-border pb-3">
            <CardTitle>Monthly Financial Summary</CardTitle>
            <CardDescription>
              All 14 monthly balance, inflow, expense, lending, investment, repayment, transfer, and Net Worth metrics without double counting · Click any month to inspect transactions
            </CardDescription>
          </CardHeader>
          <CardContent className="p-0">
            {monthlySummaryReport.months.length === 0 ? (
              <div className="py-14 text-center text-sm text-muted-foreground">
                No monthly records found in the selected period.
              </div>
            ) : (
              <>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-border bg-secondary/45 text-muted-foreground">
                      <tr>
                        <th className="sticky left-0 z-10 whitespace-nowrap bg-secondary/95 px-3 py-2.5 font-medium">
                          Month
                        </th>
                        <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">
                          Opening Bank
                        </th>
                        <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">
                          Money Received
                        </th>
                        <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">
                          Family Contrib.
                        </th>
                        <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">
                          Interest Credits
                        </th>
                        <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">
                          Personal Expenses
                        </th>
                        <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">
                          CC Bill Payments
                        </th>
                        <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">
                          Money Lent
                        </th>
                        <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">
                          Principal Recov.
                        </th>
                        <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">
                          Investments
                        </th>
                        <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">
                          Redemptions
                        </th>
                        <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">
                          Loan Repay &amp; EMI
                        </th>
                        <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">
                          Internal Transfers
                        </th>
                        <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">
                          Closing Bank
                        </th>
                        <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">
                          Net Worth Δ
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border font-mono tabular-nums">
                      {[...monthlySummaryReport.months].reverse().map((m) => (
                        <tr
                          key={m.month}
                          onClick={() => handleMonthDrillDown(m.month)}
                          className="cursor-pointer transition-colors hover:bg-secondary/35"
                        >
                          <td className="sticky left-0 z-10 whitespace-nowrap bg-card px-3 py-2.5 font-sans font-medium text-foreground">
                            {m.label}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2.5 text-right text-muted-foreground">
                            {formatINR(m.openingBankBalance, false)}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2.5 text-right text-emerald-600 dark:text-emerald-400">
                            {formatINR(m.totalMoneyReceived, false)}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2.5 text-right text-foreground">
                            {m.familyContributions > 0
                              ? formatINR(m.familyContributions, false)
                              : '—'}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2.5 text-right text-emerald-600 dark:text-emerald-400">
                            {m.interestCredits > 0 ? formatINR(m.interestCredits, false) : '—'}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2.5 text-right font-medium text-red-600 dark:text-red-400">
                            {formatINR(m.actualPersonalExpenses, false)}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2.5 text-right text-muted-foreground">
                            {m.creditCardBillPayments > 0
                              ? formatINR(m.creditCardBillPayments, false)
                              : '—'}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2.5 text-right text-foreground">
                            {m.moneyLent > 0 ? formatINR(m.moneyLent, false) : '—'}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2.5 text-right text-emerald-600 dark:text-emerald-400">
                            {m.principalRecovered > 0
                              ? formatINR(m.principalRecovered, false)
                              : '—'}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2.5 text-right text-foreground">
                            {m.investments > 0 ? formatINR(m.investments, false) : '—'}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2.5 text-right text-emerald-600 dark:text-emerald-400">
                            {m.investmentRedemptions > 0
                              ? formatINR(m.investmentRedemptions, false)
                              : '—'}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2.5 text-right text-foreground">
                            {m.loanRepaymentsAndEmis > 0
                              ? formatINR(m.loanRepaymentsAndEmis, false)
                              : '—'}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2.5 text-right text-muted-foreground">
                            {m.internalTransfers > 0 ? formatINR(m.internalTransfers, false) : '—'}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2.5 text-right font-semibold text-foreground">
                            {formatINR(m.closingBankBalance, false)}
                          </td>
                          <td
                            className={`whitespace-nowrap px-3 py-2.5 text-right font-semibold ${
                              m.netWorthChange >= 0
                                ? 'text-emerald-600 dark:text-emerald-400'
                                : 'text-red-600 dark:text-red-400'
                            }`}
                          >
                            {m.netWorthChange >= 0 ? '+' : '−'}
                            {formatINR(Math.abs(m.netWorthChange), false)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                    <tfoot className="border-t-2 border-border bg-secondary/35 font-mono text-xs font-semibold tabular-nums">
                      <tr>
                        <td className="sticky left-0 z-10 whitespace-nowrap bg-secondary/95 px-3 py-2.5 font-sans text-foreground">
                          Period Total ({monthlySummaryReport.months.length} mo)
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-right text-muted-foreground">
                          {formatINR(monthlySummaryReport.months[0].openingBankBalance, false)}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-right text-emerald-600 dark:text-emerald-400">
                          {formatINR(monthlySummaryReport.totals.totalMoneyReceived, false)}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-right text-foreground">
                          {formatINR(monthlySummaryReport.totals.familyContributions, false)}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-right text-emerald-600 dark:text-emerald-400">
                          {formatINR(monthlySummaryReport.totals.interestCredits, false)}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-right text-red-600 dark:text-red-400">
                          {formatINR(monthlySummaryReport.totals.actualPersonalExpenses, false)}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-right text-muted-foreground">
                          {formatINR(monthlySummaryReport.totals.creditCardBillPayments, false)}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-right text-foreground">
                          {formatINR(monthlySummaryReport.totals.moneyLent, false)}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-right text-emerald-600 dark:text-emerald-400">
                          {formatINR(monthlySummaryReport.totals.principalRecovered, false)}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-right text-foreground">
                          {formatINR(monthlySummaryReport.totals.investments, false)}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-right text-emerald-600 dark:text-emerald-400">
                          {formatINR(monthlySummaryReport.totals.investmentRedemptions, false)}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-right text-foreground">
                          {formatINR(monthlySummaryReport.totals.loanRepaymentsAndEmis, false)}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-right text-muted-foreground">
                          {formatINR(monthlySummaryReport.totals.internalTransfers, false)}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-right text-foreground">
                          {formatINR(
                            monthlySummaryReport.months[monthlySummaryReport.months.length - 1]
                              .closingBankBalance,
                            false
                          )}
                        </td>
                        <td
                          className={`whitespace-nowrap px-3 py-2.5 text-right ${
                            monthlySummaryReport.totals.netWorthChange >= 0
                              ? 'text-emerald-600 dark:text-emerald-400'
                              : 'text-red-600 dark:text-red-400'
                          }`}
                        >
                          {monthlySummaryReport.totals.netWorthChange >= 0 ? '+' : '−'}
                          {formatINR(Math.abs(monthlySummaryReport.totals.netWorthChange), false)}
                        </td>
                      </tr>
                    </tfoot>
                  </table>
                </div>

                <div className="border-t border-border bg-secondary/15 px-4 py-2.5 text-[11px] text-muted-foreground">
                  Notes: Credit Card Bill Payments are counted once inside Personal Expenses (underlying CC EMIs excluded to prevent double counting). Internal transfers show deduplicated transfer volume. Net Worth Δ is computed from Opening→Closing balance-sheet snapshots (Bank + Investment Cost Basis + Receivables − Liabilities; cash strictly excluded).
                </div>
              </>
            )}
          </CardContent>
        </Card>
      )}

      {/* TAB 3: PEOPLE & MERCHANTS ANALYTICS */}
      {activeTab === 'people_merchants' && (
        <div className="space-y-6">
          {/* People: Lending, Recovery, Interest & Receivables */}
          <Card className="overflow-hidden">
            <CardHeader className="border-b border-border pb-3">
              <CardTitle>People — Lending &amp; Receivables Analytics</CardTitle>
              <CardDescription>
                Money lent, principal recovered, interest received, outstanding receivables, and person-wise history
              </CardDescription>
            </CardHeader>
            <CardContent className="p-0">
              <div className="grid grid-cols-2 divide-y divide-border border-b border-border lg:grid-cols-4 lg:divide-x lg:divide-y-0">
                <div className="p-4">
                  <div className="text-xs text-muted-foreground">Total Money Lent</div>
                  <div className="mt-1 font-mono text-lg font-semibold tabular-nums text-foreground">
                    {formatINR(peopleMerchants.people.totalLent, false)}
                  </div>
                </div>
                <div className="p-4">
                  <div className="text-xs text-muted-foreground">Principal Recovered</div>
                  <div className="mt-1 font-mono text-lg font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
                    {formatINR(peopleMerchants.people.totalPrincipalRecovered, false)}
                  </div>
                </div>
                <div className="p-4">
                  <div className="text-xs text-muted-foreground">Interest Received</div>
                  <div className="mt-1 font-mono text-lg font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
                    {formatINR(peopleMerchants.people.totalInterestReceived, false)}
                  </div>
                </div>
                <div className="p-4">
                  <div className="text-xs text-muted-foreground">Outstanding Receivables</div>
                  <div className="mt-1 font-mono text-lg font-semibold tabular-nums text-primary">
                    {formatINR(peopleMerchants.people.totalOutstandingReceivables, false)}
                  </div>
                </div>
              </div>

              {peopleMerchants.people.rows.length === 0 ? (
                <div className="py-10 text-center text-sm text-muted-foreground">
                  No lending, principal recovery, or loan interest records in the selected period.
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-border bg-secondary/35 text-muted-foreground">
                      <tr>
                        <th className="px-4 py-2.5 font-medium">Person</th>
                        <th className="px-3 py-2.5 font-medium">Group</th>
                        <th className="px-3 py-2.5 text-right font-medium">Money Lent</th>
                        <th className="px-3 py-2.5 text-right font-medium">Principal Recovered</th>
                        <th className="px-3 py-2.5 text-right font-medium">Interest Received</th>
                        <th className="px-3 py-2.5 text-right font-medium">Outstanding</th>
                        <th className="px-4 py-2.5 text-right font-medium">Entries</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                      {peopleMerchants.people.rows.map((p) => {
                        const isExpanded = expandedPersonKey === p.key;
                        return (
                          <React.Fragment key={p.key}>
                            <tr
                              onClick={() => setExpandedPersonKey(isExpanded ? null : p.key)}
                              className="cursor-pointer transition-colors hover:bg-secondary/30"
                            >
                              <td className="px-4 py-2.5 font-medium text-foreground">
                                <span className="inline-flex items-center gap-1.5">
                                  {isExpanded ? (
                                    <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" />
                                  ) : (
                                    <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />
                                  )}
                                  {p.name}
                                </span>
                              </td>
                              <td className="px-3 py-2.5 text-muted-foreground">
                                {p.groupName || '—'}
                              </td>
                              <td className="px-3 py-2.5 text-right font-mono tabular-nums text-foreground">
                                {formatINR(p.totalLent, false)}
                              </td>
                              <td className="px-3 py-2.5 text-right font-mono tabular-nums text-emerald-600 dark:text-emerald-400">
                                {formatINR(p.principalRecovered, false)}
                              </td>
                              <td className="px-3 py-2.5 text-right font-mono tabular-nums text-emerald-600 dark:text-emerald-400">
                                {formatINR(p.interestReceived, false)}
                              </td>
                              <td className="px-3 py-2.5 text-right font-mono font-semibold tabular-nums text-primary">
                                {formatINR(p.outstandingReceivables, false)}
                              </td>
                              <td className="px-4 py-2.5 text-right font-mono tabular-nums text-muted-foreground">
                                {p.entryCount}
                              </td>
                            </tr>
                            {isExpanded && (
                              <tr className="bg-secondary/20">
                                <td colSpan={7} className="px-6 py-3">
                                  <div className="mb-2 flex items-center justify-between text-[11px]">
                                    <span className="font-medium text-foreground">
                                      Person-wise History — {p.name}
                                    </span>
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        onDrillDown(
                                          p.entityId
                                            ? { entityId: p.entityId, accountId: selectedAccountId }
                                            : { search: p.name, accountId: selectedAccountId }
                                        );
                                      }}
                                      className="font-medium text-primary hover:underline cursor-pointer"
                                    >
                                      Open in Transactions
                                    </button>
                                  </div>
                                  <div className="divide-y divide-border rounded border border-border bg-card">
                                    {p.history.map((h) => (
                                      <div
                                        key={h.id}
                                        className="flex items-center justify-between gap-3 px-3 py-2 text-[11px]"
                                      >
                                        <div className="min-w-0">
                                          <span className="font-mono text-muted-foreground">
                                            {formatDateDisplay(h.date)}
                                          </span>
                                          <span className="mx-2 font-medium text-foreground">
                                            {h.kind === 'lent'
                                              ? 'Money Lent'
                                              : h.kind === 'principal_recovered'
                                                ? 'Principal Recovered'
                                                : 'Interest Received'}
                                          </span>
                                          <span className="truncate text-muted-foreground">
                                            {h.description}
                                          </span>
                                        </div>
                                        <span
                                          className={`shrink-0 font-mono font-medium tabular-nums ${
                                            h.kind === 'lent'
                                              ? 'text-foreground'
                                              : 'text-emerald-600 dark:text-emerald-400'
                                          }`}
                                        >
                                          {h.kind === 'lent' ? '−' : '+'}
                                          {formatINR(h.amount, false)}
                                        </span>
                                      </div>
                                    ))}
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

              {/* Family Group Rollups (Preserving Individual Financial Records) */}
              {peopleMerchants.people.familyGroups.length > 0 && (
                <div className="border-t border-border bg-secondary/15 p-4">
                  <div className="mb-3 flex items-center gap-2 text-xs font-semibold text-foreground">
                    <Users className="h-3.5 w-3.5 text-muted-foreground" />
                    Family Group Rollups (Individual Records Preserved Separately)
                  </div>
                  <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                    {peopleMerchants.people.familyGroups.map((grp) => (
                      <div
                        key={grp.groupId}
                        className="rounded-md border border-border bg-card p-3 text-xs"
                      >
                        <div className="flex items-center justify-between border-b border-border pb-2">
                          <span className="font-medium text-foreground">
                            {grp.groupName}{' '}
                            <span className="text-[11px] font-normal text-muted-foreground">
                              ({grp.memberCount} member{grp.memberCount === 1 ? '' : 's'})
                            </span>
                          </span>
                          <span className="font-mono font-semibold text-primary">
                            Receivable: {formatINR(grp.outstandingReceivables, false)}
                          </span>
                        </div>
                        <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-muted-foreground">
                          <span>Lent: {formatINR(grp.totalLent, false)}</span>
                          <span>Recovered: {formatINR(grp.principalRecovered, false)}</span>
                          <span>Interest: {formatINR(grp.interestReceived, false)}</span>
                        </div>
                        <div className="mt-2 space-y-1 border-t border-border/70 pt-2">
                          {grp.members.map((m) => (
                            <div
                              key={m.key}
                              className="flex items-center justify-between text-[11px]"
                            >
                              <span className="text-foreground">{m.name}</span>
                              <span className="font-mono tabular-nums text-muted-foreground">
                                Lent {formatCompactINR(m.totalLent)} · Recov{' '}
                                {formatCompactINR(m.principalRecovered)} · Out{' '}
                                <strong className="text-foreground">
                                  {formatCompactINR(m.outstandingReceivables)}
                                </strong>
                              </span>
                            </div>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </CardContent>
          </Card>

          {/* Merchants: Actual Spending, Frequency Ranking & Monthly Spending */}
          <Card className="overflow-hidden">
            <CardHeader className="flex flex-col gap-3 border-b border-border pb-3 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <CardTitle>Merchants — Spending &amp; Frequency Analytics</CardTitle>
                <CardDescription>
                  Confirmed business &amp; merchant personal expenses · Click any merchant to inspect monthly spending
                </CardDescription>
              </div>
              <div className="inline-flex rounded-md border border-border bg-secondary/40 p-0.5 text-xs">
                <button
                  type="button"
                  onClick={() => setMerchantSortMode('spend')}
                  className={`rounded px-2.5 py-1 cursor-pointer transition-colors ${
                    merchantSortMode === 'spend'
                      ? 'bg-card font-medium text-foreground'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  Top by Spend
                </button>
                <button
                  type="button"
                  onClick={() => setMerchantSortMode('frequency')}
                  className={`rounded px-2.5 py-1 cursor-pointer transition-colors ${
                    merchantSortMode === 'frequency'
                      ? 'bg-card font-medium text-foreground'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  Most Frequently Used
                </button>
              </div>
            </CardHeader>
            <CardContent className="p-0">
              <div className="grid grid-cols-1 divide-y divide-border border-b border-border sm:grid-cols-3 sm:divide-x sm:divide-y-0">
                <div className="p-4">
                  <div className="text-xs text-muted-foreground">Total Merchant Spending</div>
                  <div className="mt-1 font-mono text-lg font-semibold tabular-nums text-foreground">
                    {formatINR(peopleMerchants.merchants.totalActualSpending, false)}
                  </div>
                </div>
                <div className="p-4">
                  <div className="text-xs text-muted-foreground">Merchant Transactions</div>
                  <div className="mt-1 font-mono text-lg font-semibold tabular-nums text-foreground">
                    {peopleMerchants.merchants.totalTransactionCount.toLocaleString('en-IN')}
                  </div>
                </div>
                <div className="p-4">
                  <div className="text-xs text-muted-foreground">Unique Merchants</div>
                  <div className="mt-1 font-mono text-lg font-semibold tabular-nums text-foreground">
                    {peopleMerchants.merchants.uniqueMerchantCount.toLocaleString('en-IN')}
                  </div>
                </div>
              </div>

              {displayedMerchants.length === 0 ? (
                <div className="py-10 text-center text-sm text-muted-foreground">
                  No merchant personal expenses in the selected period.
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-border bg-secondary/35 text-muted-foreground">
                      <tr>
                        <th className="px-4 py-2.5 font-medium">Merchant</th>
                        <th className="px-3 py-2.5 text-right font-medium">Transactions</th>
                        <th className="px-3 py-2.5 text-right font-medium">Avg / Txn</th>
                        <th className="px-3 py-2.5 text-right font-medium">Share</th>
                        <th className="px-4 py-2.5 text-right font-medium">Actual Spending</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                      {displayedMerchants.map((m) => {
                        const isExpanded = expandedMerchantKey === m.key;
                        return (
                          <React.Fragment key={m.key}>
                            <tr
                              onClick={() => setExpandedMerchantKey(isExpanded ? null : m.key)}
                              className="cursor-pointer transition-colors hover:bg-secondary/30"
                            >
                              <td className="px-4 py-2.5 font-medium text-foreground">
                                <span className="inline-flex items-center gap-1.5">
                                  {isExpanded ? (
                                    <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" />
                                  ) : (
                                    <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />
                                  )}
                                  {m.name}
                                </span>
                              </td>
                              <td className="px-3 py-2.5 text-right font-mono tabular-nums text-foreground">
                                {m.transactionCount}
                              </td>
                              <td className="px-3 py-2.5 text-right font-mono tabular-nums text-muted-foreground">
                                {formatINR(m.averageTransactionAmount, false)}
                              </td>
                              <td className="px-3 py-2.5 text-right font-mono tabular-nums text-muted-foreground">
                                {m.shareOfMerchantSpendPct.toFixed(1)}%
                              </td>
                              <td className="px-4 py-2.5 text-right font-mono font-semibold tabular-nums text-foreground">
                                {formatINR(m.totalActualSpending, false)}
                              </td>
                            </tr>
                            {isExpanded && (
                              <tr className="bg-secondary/20">
                                <td colSpan={5} className="px-6 py-3">
                                  <div className="mb-2 flex items-center justify-between text-[11px]">
                                    <span className="font-medium text-foreground">
                                      Monthly Spending — {m.name}
                                    </span>
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        onDrillDown(
                                          m.entityId
                                            ? {
                                                entityId: m.entityId,
                                                classification: 'actual_expense',
                                                accountId: selectedAccountId,
                                              }
                                            : {
                                                search: m.name,
                                                classification: 'actual_expense',
                                                accountId: selectedAccountId,
                                              }
                                        );
                                      }}
                                      className="font-medium text-primary hover:underline cursor-pointer"
                                    >
                                      Open in Transactions
                                    </button>
                                  </div>
                                  <div className="flex flex-wrap gap-2">
                                    {m.monthlySpending.map((pt) => (
                                      <div
                                        key={pt.month}
                                        className="rounded border border-border bg-card px-2.5 py-1.5 text-[11px]"
                                      >
                                        <div className="text-muted-foreground">{pt.label}</div>
                                        <div className="font-mono font-semibold text-foreground">
                                          {formatINR(pt.amount, false)}
                                        </div>
                                        <div className="text-[10px] text-muted-foreground">
                                          {pt.count} txn{pt.count === 1 ? '' : 's'}
                                        </div>
                                      </div>
                                    ))}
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

          {/* Preserved Separate Top 10 Merchants & Top 10 Persons Actual Expense Charts */}
          <SplitActualExpenseCharts
            accounts={accounts}
            transactions={transactions}
            entities={entities}
            selectedAccountId={selectedAccountId}
            dateFrom={filterFrom}
            dateTo={filterTo}
            onDrillDown={onDrillDown}
            showInternalFilters
          />
        </div>
      )}

      {/* TAB 4: MONEY FLOW */}
      {activeTab === 'money_flow' && (
        <MoneyFlowAnalyzer
          accounts={accounts}
          transactions={transactions}
          categories={categories}
          entities={entities}
          loans={loans}
          loanRepayments={loanRepayments}
          selectedAccountId={selectedAccountId}
          onDrillDown={onDrillDown}
        />
      )}

      {/* TAB 5: AMOUNT SEGMENTATION */}
      {activeTab === 'amount_segmentation' && (
        <AmountSegmentationAnalytics
          transactions={scopedTransactions}
          categories={categories}
          entities={entities}
          amountConfig={amountConfig}
          onSaveAmountConfig={onSaveAmountConfig}
          onDrillDown={onDrillDown}
        />
      )}
    </div>
  );
}
