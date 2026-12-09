import React, { useMemo, useState } from 'react';
import {
  ArrowRight,
  Building2,
  RefreshCw,
  Store,
  User,
} from 'lucide-react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { toast } from 'sonner';
import { db } from '../db/database';
import type {
  BankAccount,
  Entity,
  NavPage,
  Transaction,
  TransactionFilterState,
} from '../types/finance';
import {
  computeSplitActualExpenseRankings,
  type SplitExpenseItem,
  type SplitActualExpenseResult,
} from '../lib/engine/expenseBreakdownEngine';
import { formatCompactINR, formatINR, formatMonthLabel, generateId } from '../lib/utils';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './ui/card';
import { Button } from './ui/button';
import { SelectNative } from './ui/input';

export { computeSplitActualExpenseRankings, type SplitExpenseItem, type SplitActualExpenseResult };

interface SplitActualExpenseChartsProps {
  accounts: BankAccount[];
  transactions: Transaction[];
  entities: Entity[];
  selectedAccountId: string;
  dateFrom?: string;
  dateTo?: string;
  onNavigate?: (page: NavPage) => void;
  onDrillDown: (partial: Partial<TransactionFilterState>) => void;
  showInternalFilters?: boolean;
}

type ComparisonMode = 'ranking' | 'monthly' | 'yearly';

const SERIES_COLORS_MERCHANT = ['#ea580c', '#d97706', '#0284c7', '#7c3aed', '#0d9488'];
const SERIES_COLORS_PERSON = ['#0ea5e9', '#10b981', '#6366f1', '#ec4899', '#f59e0b'];

export function SplitActualExpenseCharts({
  accounts,
  transactions,
  entities,
  selectedAccountId,
  dateFrom,
  dateTo,
  onNavigate,
  onDrillDown,
  showInternalFilters = false,
}: SplitActualExpenseChartsProps) {
  const [bankFilter, setBankFilter] = useState<string>('all');
  const [localPeriod, setLocalPeriod] = useState<'all' | '3m' | '6m' | '1y'>('all');
  const [merchantMode, setMerchantMode] = useState<ComparisonMode>('ranking');
  const [personMode, setPersonMode] = useState<ComparisonMode>('ranking');
  const [updatingKey, setUpdatingKey] = useState<string | null>(null);

  const uniqueBanks = useMemo(
    () =>
      Array.from(
        new Set(
          [...accounts.map((a) => a.bankName), ...transactions.map((t) => t.bankName)].filter(Boolean)
        )
      ).sort(),
    [accounts, transactions]
  );

  const effectiveDates = useMemo(() => {
    if (!showInternalFilters || localPeriod === 'all') {
      return { from: dateFrom, to: dateTo };
    }
    const now = new Date();
    const monthsBack = localPeriod === '3m' ? 3 : localPeriod === '6m' ? 6 : 12;
    const start = new Date(now.getFullYear(), now.getMonth() - monthsBack + 1, 1);
    const iso = (d: Date) =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    return { from: iso(start), to: iso(now) };
  }, [showInternalFilters, localPeriod, dateFrom, dateTo]);

  const { topMerchants, topPersons, allMerchantPeriods, allPersonPeriods } = useMemo(
    () =>
      computeSplitActualExpenseRankings(transactions, entities, {
        dateFrom: effectiveDates.from,
        dateTo: effectiveDates.to,
        bankName: bankFilter,
        accountId: selectedAccountId,
        limit: 10,
      }),
    [transactions, entities, effectiveDates.from, effectiveDates.to, bankFilter, selectedAccountId]
  );

  const handleToggleEntityType = async (item: SplitExpenseItem) => {
    const nextType: 'person' | 'merchant' = item.entityType === 'merchant' ? 'person' : 'merchant';
    setUpdatingKey(item.key);
    try {
      if (item.entityId) {
        await db.entities.update(item.entityId, {
          entityType: nextType,
          updatedAt: new Date().toISOString(),
        });
      } else {
        const isDemoWorkspace = transactions.length > 0 && transactions.every((t) => t.isDemo);
        const newEntity: Entity = {
          id: generateId('ent'),
          name: item.name,
          entityType: nextType,
          aliases: [item.name],
          upiIds: item.sampleUpiIds,
          isDemo: isDemoWorkspace,
          createdAt: new Date().toISOString(),
        };
        await db.entities.put(newEntity);
      }
      toast.success(
        `Updated "${item.name}" to ${nextType === 'person' ? 'Person' : 'Merchant'} in beneficiary directory.`
      );
    } catch {
      toast.error('Failed to update beneficiary type.');
    } finally {
      setUpdatingKey(null);
    }
  };

  const handleItemDrillDown = (item: SplitExpenseItem) => {
    const filter: Partial<TransactionFilterState> = {
      classification: 'actual_expense',
      accountId: selectedAccountId,
      bankName: bankFilter,
      dateFrom: effectiveDates.from || '',
      dateTo: effectiveDates.to || '',
    };
    if (item.entityId) {
      filter.entityId = item.entityId;
    } else {
      filter.search = item.name;
    }
    onDrillDown(filter);
  };

  const buildComparisonSeries = (
    items: SplitExpenseItem[],
    periods: string[],
    mode: 'monthly' | 'yearly'
  ) => {
    const topFive = items.slice(0, 5);
    return periods.map((p) => {
      const row: Record<string, string | number> = {
        period: p,
        label: mode === 'monthly' ? formatMonthLabel(p) : p,
      };
      for (const it of topFive) {
        row[it.key] = mode === 'monthly' ? it.monthlyTotals[p] || 0 : it.yearlyTotals[p] || 0;
      }
      return row;
    });
  };

  const renderExpenseCard = ({
    kind,
    title,
    subtitle,
    items,
    periods,
    mode,
    setMode,
    barColor,
    seriesColors,
    emptyText,
  }: {
    kind: 'merchant' | 'person';
    title: string;
    subtitle: string;
    items: SplitExpenseItem[];
    periods: { months: string[]; years: string[] };
    mode: ComparisonMode;
    setMode: (m: ComparisonMode) => void;
    barColor: string;
    seriesColors: string[];
    emptyText: string;
  }) => {
    const topFive = items.slice(0, 5);
    const activeSeries =
      mode === 'monthly'
        ? buildComparisonSeries(items, periods.months, 'monthly')
        : mode === 'yearly'
          ? buildComparisonSeries(items, periods.years, 'yearly')
          : [];

    const totalTopSpend = items.reduce((s, i) => s + i.amount, 0);
    const totalTopTxns = items.reduce((s, i) => s + i.count, 0);

    return (
      <Card className="flex flex-col">
        <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div>
            <div className="flex items-center gap-2">
              {kind === 'merchant' ? (
                <Store className="h-4 w-4 text-orange-600 dark:text-orange-400" />
              ) : (
                <User className="h-4 w-4 text-sky-600 dark:text-sky-400" />
              )}
              <CardTitle>{title}</CardTitle>
            </div>
            <CardDescription className="mt-0.5">
              {subtitle}
              {items.length > 0 && (
                <>
                  {' · '}
                  <span className="font-mono tabular-nums text-foreground">
                    {formatINR(totalTopSpend, false)}
                  </span>{' '}
                  across {totalTopTxns} txn{totalTopTxns === 1 ? '' : 's'}
                </>
              )}
            </CardDescription>
          </div>

          <div className="inline-flex shrink-0 rounded-md border border-border bg-secondary/40 p-0.5 text-[11px]">
            {(
              [
                { id: 'ranking', label: 'Top 10' },
                { id: 'monthly', label: 'Monthly' },
                { id: 'yearly', label: 'Yearly' },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setMode(opt.id)}
                className={`rounded px-2 py-1 font-medium whitespace-nowrap transition-colors cursor-pointer ${
                  mode === opt.id
                    ? 'bg-card text-foreground'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </CardHeader>

        <CardContent className="flex-1 space-y-4">
          {items.length === 0 ? (
            <div className="py-12 text-center text-sm text-muted-foreground">{emptyText}</div>
          ) : (
            <>
              <div className="h-72 w-full">
                {mode === 'ranking' ? (
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart
                      data={items}
                      layout="vertical"
                      margin={{ top: 4, right: 20, left: 6, bottom: 4 }}
                    >
                      <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" horizontal={false} />
                      <XAxis
                        type="number"
                        tickFormatter={(v) => formatCompactINR(Number(v))}
                        tick={{ fontSize: 11, fill: 'var(--muted-foreground)' }}
                        axisLine={false}
                        tickLine={false}
                      />
                      <YAxis
                        type="category"
                        dataKey="name"
                        width={136}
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
                        formatter={(val: unknown, _name: unknown, props: { payload?: SplitExpenseItem }) => [
                          `${formatINR(Number(val))} (${props?.payload?.count || 0} txns)`,
                          'Actual Expense',
                        ]}
                      />
                      <Bar
                        dataKey="amount"
                        fill={barColor}
                        radius={[0, 4, 4, 0]}
                        maxBarSize={20}
                        className="cursor-pointer"
                        onClick={(data) => {
                          const row = data?.payload as SplitExpenseItem | undefined;
                          if (row) handleItemDrillDown(row);
                        }}
                      />
                    </BarChart>
                  </ResponsiveContainer>
                ) : (
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart
                      data={activeSeries}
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
                        tickFormatter={(v) => formatCompactINR(Number(v))}
                        tick={{ fontSize: 11, fill: 'var(--muted-foreground)' }}
                        axisLine={false}
                        tickLine={false}
                        width={58}
                      />
                      <Tooltip
                        contentStyle={{
                          backgroundColor: 'var(--card)',
                          borderColor: 'var(--border)',
                          borderRadius: '6px',
                          fontSize: '12px',
                          color: 'var(--foreground)',
                        }}
                        formatter={(val: unknown, name: unknown) => [
                          formatINR(Number(val)),
                          String(name),
                        ]}
                      />
                      <Legend wrapperStyle={{ fontSize: '11px' }} />
                      {topFive.map((it, idx) => (
                        <Bar
                          key={it.key}
                          dataKey={it.key}
                          name={it.name}
                          stackId="cmp"
                          fill={seriesColors[idx % seriesColors.length]}
                        />
                      ))}
                    </BarChart>
                  </ResponsiveContainer>
                )}
              </div>

              {/* Ranked Detail List with Count, Total, Click-to-Drill-Down & Manual Type Correction */}
              <div className="divide-y divide-border border-t border-border text-xs">
                {items.map((item, idx) => (
                  <div
                    key={item.key}
                    className="flex items-center justify-between gap-2 py-2 transition-colors hover:bg-secondary/25"
                  >
                    <button
                      type="button"
                      onClick={() => handleItemDrillDown(item)}
                      className="flex min-w-0 flex-1 items-center gap-2 text-left cursor-pointer"
                      title={`View all confirmed Actual Expense transactions for ${item.name}`}
                    >
                      <span className="w-5 shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
                        {idx + 1}.
                      </span>
                      <div className="min-w-0">
                        <div className="truncate font-medium text-foreground hover:underline">
                          {item.name}
                        </div>
                        <div className="text-[11px] text-muted-foreground">
                          {item.count} txn{item.count === 1 ? '' : 's'}
                          {item.aliasCount > 1 ? ` · ${item.aliasCount} aliases consolidated` : ''}
                        </div>
                      </div>
                    </button>

                    <div className="flex shrink-0 items-center gap-2.5">
                      <button
                        type="button"
                        onClick={() => handleItemDrillDown(item)}
                        className="font-mono font-semibold tabular-nums text-foreground hover:underline cursor-pointer"
                      >
                        {formatINR(item.amount, false)}
                      </button>
                      <button
                        type="button"
                        disabled={updatingKey === item.key}
                        onClick={() => handleToggleEntityType(item)}
                        className="inline-flex items-center gap-1 rounded border border-border px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground transition-colors hover:border-foreground/30 hover:text-foreground cursor-pointer whitespace-nowrap"
                        title={
                          kind === 'merchant'
                            ? `Move "${item.name}" to Persons (update beneficiary type)`
                            : `Move "${item.name}" to Merchants (update beneficiary type)`
                        }
                      >
                        <RefreshCw className="h-2.5 w-2.5" />
                        {kind === 'merchant' ? 'Person' : 'Merchant'}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </>
          )}
        </CardContent>
      </Card>
    );
  };

  return (
    <div className="space-y-4">
      {/* Section Header & Optional Bank / Date Filters */}
      <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h3 className="font-display text-base font-semibold text-foreground">
            Top 10 Actual Expenses — Merchants vs Persons
          </h3>
          <p className="text-xs text-muted-foreground">
            Confirmed Actual Expenses only (excludes internal transfers, loans lent, loan repayments &amp; investments). Use the quick type toggle on any row to reclassify between Merchant and Person.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {showInternalFilters && (
            <SelectNative
              value={localPeriod}
              onChange={(e) => setLocalPeriod(e.target.value as 'all' | '3m' | '6m' | '1y')}
              className="h-8 w-36 text-xs"
              aria-label="Filter Top 10 charts by date range"
            >
              <option value="all">All Dates</option>
              <option value="3m">Last 3 Months</option>
              <option value="6m">Last 6 Months</option>
              <option value="1y">Last 12 Months</option>
            </SelectNative>
          )}

          {uniqueBanks.length > 1 && (
            <div className="flex items-center gap-1.5">
              <Building2 className="h-3.5 w-3.5 text-muted-foreground" />
              <SelectNative
                value={bankFilter}
                onChange={(e) => setBankFilter(e.target.value)}
                className="h-8 w-40 text-xs"
                aria-label="Filter Top 10 charts by bank"
              >
                <option value="all">All Banks</option>
                {uniqueBanks.map((b) => (
                  <option key={b} value={b}>
                    {b}
                  </option>
                ))}
              </SelectNative>
            </div>
          )}

          {onNavigate && (
            <Button variant="ghost" size="sm" onClick={() => onNavigate('people')}>
              Directory
              <ArrowRight className="h-3.5 w-3.5" />
            </Button>
          )}
        </div>
      </div>

      {/* Two Completely Separate Side-by-Side Charts */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        {renderExpenseCard({
          kind: 'merchant',
          title: 'Top 10 Merchants by Actual Expense',
          subtitle: 'Businesses, shops, utilities & service providers',
          items: topMerchants,
          periods: allMerchantPeriods,
          mode: merchantMode,
          setMode: setMerchantMode,
          barColor: '#ea580c',
          seriesColors: SERIES_COLORS_MERCHANT,
          emptyText: 'No confirmed merchant actual expenses in the selected filter.',
        })}

        {renderExpenseCard({
          kind: 'person',
          title: 'Top 10 Persons by Actual Expense',
          subtitle: 'Individual beneficiaries, friends, family & landlords',
          items: topPersons,
          periods: allPersonPeriods,
          mode: personMode,
          setMode: setPersonMode,
          barColor: '#0284c7',
          seriesColors: SERIES_COLORS_PERSON,
          emptyText: 'No confirmed person actual expenses in the selected filter.',
        })}
      </div>
    </div>
  );
}
