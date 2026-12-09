import React, { useMemo, useState } from 'react';
import {
  ArrowUpRight,
  Building2,
  Calendar,
  ExternalLink,
  Search,
  SlidersHorizontal,
  Tag,
  X,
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
import type {
  AmountSegmentationConfig,
  Category,
  Entity,
  Transaction,
  TransactionFilterState,
} from '../types/finance';
import {
  computeAmountSegmentationAnalytics,
  type AmountRangeBucketStats,
} from '../lib/engine/amountSegmentationEngine';
import {
  getClassificationMeta,
  getEffectiveClassification,
} from '../lib/engine/accountingEngine';
import { resolveTransactionEntity } from '../lib/engine/beneficiaryCore';
import {
  formatCompactCurrencyAmount,
  formatCurrencyAmount,
  formatDateDisplay,
  formatMonthLabel,
} from '../lib/utils';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './ui/card';
import { Button } from './ui/button';
import { Input } from './ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from './ui/dialog';
import { AmountRangeManager } from './AmountRangeManager';

interface AmountSegmentationAnalyticsProps {
  transactions: Transaction[];
  categories: Category[];
  entities: Entity[];
  amountConfig: AmountSegmentationConfig;
  onSaveAmountConfig: (nextConfig: AmountSegmentationConfig) => void;
  onDrillDown: (partial: Partial<TransactionFilterState>) => void;
}

type SplitMetric = 'debit' | 'credit' | 'count';

interface SelectedSlice {
  rangeId: string;
  bankName?: string;
  month?: string;
  categoryId?: string;
}

export function AmountSegmentationAnalytics({
  transactions,
  categories,
  entities,
  amountConfig,
  onSaveAmountConfig,
  onDrillDown,
}: AmountSegmentationAnalyticsProps) {
  const [includeTransfers, setIncludeTransfers] = useState(false);
  const [configOpen, setConfigOpen] = useState(false);
  const [overviewMetric, setOverviewMetric] = useState<'amount' | 'count'>('amount');
  const [bankMetric, setBankMetric] = useState<SplitMetric>('debit');
  const [monthlyMetric, setMonthlyMetric] = useState<SplitMetric>('debit');
  const [categoryMetric, setCategoryMetric] = useState<SplitMetric>('debit');
  const [selectedSlice, setSelectedSlice] = useState<SelectedSlice | null>(null);
  const [historyDirection, setHistoryDirection] = useState<'all' | 'debit' | 'credit'>('all');
  const [historySearch, setHistorySearch] = useState('');

  const currency = amountConfig.currencyCode;

  const categoryMap = useMemo(() => new Map(categories.map((c) => [c.id, c])), [categories]);
  const entityMap = useMemo(() => new Map(entities.map((e) => [e.id, e])), [entities]);

  const analytics = useMemo(
    () =>
      computeAmountSegmentationAnalytics(transactions, amountConfig.ranges, {
        includeInternalTransfers: includeTransfers,
        currencyCode: currency,
        categories,
      }),
    [transactions, amountConfig.ranges, includeTransfers, currency, categories]
  );

  // Debit vs Credit comparison chart data per range
  const rangeComparisonData = useMemo(
    () =>
      analytics.buckets.map((b) => ({
        rangeId: b.rangeId,
        name: b.shortName,
        fullName: b.rangeName,
        bounds: b.boundsLabel,
        debitValue: overviewMetric === 'amount' ? b.debitTotal : b.debitCount,
        creditValue: overviewMetric === 'amount' ? b.creditTotal : b.creditCount,
      })),
    [analytics.buckets, overviewMetric]
  );

  // Bank-wise stacked chart data
  const bankChartData = useMemo(
    () =>
      analytics.bankBreakdown.map((bank) => {
        const row: Record<string, string | number> = { bankName: bank.bankName };
        for (const b of analytics.buckets) {
          const cell = bank.byRange[b.rangeId];
          row[b.rangeId] = cell
            ? bankMetric === 'debit'
              ? cell.debitTotal
              : bankMetric === 'credit'
                ? cell.creditTotal
                : cell.totalCount
            : 0;
        }
        return row;
      }),
    [analytics.bankBreakdown, analytics.buckets, bankMetric]
  );

  // Monthly stacked chart data
  const monthlyChartData = useMemo(
    () =>
      analytics.monthlyBreakdown.map((m) => {
        const row: Record<string, string | number> = {
          month: m.month,
          label: formatMonthLabel(m.month),
        };
        for (const b of analytics.buckets) {
          const cell = m.byRange[b.rangeId];
          row[b.rangeId] = cell
            ? monthlyMetric === 'debit'
              ? cell.debitTotal
              : monthlyMetric === 'credit'
                ? cell.creditTotal
                : cell.totalCount
            : 0;
        }
        return row;
      }),
    [analytics.monthlyBreakdown, analytics.buckets, monthlyMetric]
  );

  // Active drill-down transaction history for clicked range / bank / month
  const activeBucket: AmountRangeBucketStats | null = useMemo(() => {
    if (!selectedSlice) return null;
    return analytics.buckets.find((b) => b.rangeId === selectedSlice.rangeId) || null;
  }, [analytics.buckets, selectedSlice]);

  const activeTransactions = useMemo(() => {
    if (!activeBucket || !selectedSlice) return [];
    let list = activeBucket.transactions;
    if (selectedSlice.bankName) {
      list = list.filter((t) => (t.bankName || 'Other Bank') === selectedSlice.bankName);
    }
    if (selectedSlice.month) {
      list = list.filter((t) => t.date.startsWith(selectedSlice.month!));
    }
    if (selectedSlice.categoryId) {
      list = list.filter((t) => (t.categoryId || 'uncategorized') === selectedSlice.categoryId);
    }
    if (historyDirection === 'debit') {
      list = list.filter((t) => t.debit > 0);
    } else if (historyDirection === 'credit') {
      list = list.filter((t) => t.credit > 0);
    }
    const q = historySearch.trim().toLowerCase();
    if (q) {
      list = list.filter(
        (t) =>
          t.description.toLowerCase().includes(q) ||
          t.originalNarration.toLowerCase().includes(q) ||
          t.beneficiary.toLowerCase().includes(q) ||
          t.bankName.toLowerCase().includes(q) ||
          (t.upiId && t.upiId.toLowerCase().includes(q))
      );
    }
    return list;
  }, [activeBucket, selectedSlice, historyDirection, historySearch]);

  const activeSliceSummary = useMemo(() => {
    let debitCount = 0;
    let debitTotal = 0;
    let creditCount = 0;
    let creditTotal = 0;
    for (const tx of activeTransactions) {
      if (tx.debit > 0) {
        debitCount += 1;
        debitTotal += tx.debit;
      }
      if (tx.credit > 0) {
        creditCount += 1;
        creditTotal += tx.credit;
      }
    }
    return { debitCount, debitTotal, creditCount, creditTotal };
  }, [activeTransactions]);

  const selectRange = (
    rangeId: string,
    bankName?: string,
    month?: string,
    categoryId?: string
  ) => {
    setSelectedSlice({ rangeId, bankName, month, categoryId });
    setHistoryDirection('all');
    setHistorySearch('');
  };

  const openSelectedInAllTransactions = () => {
    if (!selectedSlice) return;
    const partial: Partial<TransactionFilterState> = {
      amountRangeId: selectedSlice.rangeId,
      includeInternalTransfers: includeTransfers,
    };
    if (selectedSlice.bankName) {
      partial.bankName = selectedSlice.bankName;
    }
    if (selectedSlice.categoryId) {
      partial.categoryId = selectedSlice.categoryId;
    }
    if (selectedSlice.month) {
      const [y, m] = selectedSlice.month.split('-').map(Number);
      const lastDay = new Date(y, m, 0).getDate();
      partial.dateFrom = `${selectedSlice.month}-01`;
      partial.dateTo = `${selectedSlice.month}-${String(lastDay).padStart(2, '0')}`;
    }
    if (historyDirection !== 'all') {
      partial.direction = historyDirection;
    }
    onDrillDown(partial);
  };

  const formatAmt = (val: number, decimals = false) =>
    formatCurrencyAmount(val, currency, decimals);
  const formatCompact = (val: number) => formatCompactCurrencyAmount(val, currency);

  return (
    <div className="space-y-6">
      {/* Top Control Strip */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-card px-4 py-3">
        <div>
          <div className="text-sm font-semibold text-foreground">
            Amount-Based Transaction Segmentation ({currency})
          </div>
          <p className="text-xs text-muted-foreground">
            Transactions grouped by absolute amount into your custom thresholds. Debits and credits are calculated separately. Click any tier to inspect its complete history.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-muted-foreground hover:text-foreground">
            <input
              type="checkbox"
              checked={includeTransfers}
              onChange={(e) => setIncludeTransfers(e.target.checked)}
              className="accent-primary"
            />
            <span>Include internal transfers</span>
          </label>
          <Button variant="outline" size="sm" onClick={() => setConfigOpen(true)}>
            <SlidersHorizontal className="h-3.5 w-3.5" />
            Configure Ranges ({amountConfig.ranges.length})
          </Button>
        </div>
      </div>

      {/* Clickable Range Summary Cards */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {analytics.buckets.map((bucket) => {
          const isSelected =
            selectedSlice?.rangeId === bucket.rangeId &&
            !selectedSlice.bankName &&
            !selectedSlice.month;
          return (
            <button
              key={bucket.rangeId}
              type="button"
              onClick={() => selectRange(bucket.rangeId)}
              className={`group rounded-lg border bg-card p-4 text-left transition-colors cursor-pointer ${
                isSelected
                  ? 'border-primary ring-1 ring-primary'
                  : 'border-border hover:border-foreground/30'
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span
                      className="h-2.5 w-2.5 shrink-0 rounded-full"
                      style={{ backgroundColor: bucket.color }}
                    />
                    <span className="truncate text-sm font-semibold text-foreground">
                      {bucket.rangeName}
                    </span>
                  </div>
                  <div className="mt-0.5 font-mono text-[11px] tabular-nums text-muted-foreground">
                    {bucket.boundsLabel}
                  </div>
                </div>
                <ArrowUpRight className="h-4 w-4 shrink-0 text-muted-foreground opacity-60 transition-opacity group-hover:opacity-100" />
              </div>

              <div className="mt-3 flex items-baseline justify-between border-b border-border/60 pb-2.5">
                <div>
                  <span className="font-mono text-xl font-semibold tabular-nums text-foreground">
                    {bucket.totalCount.toLocaleString('en-IN')}
                  </span>
                  <span className="ml-1.5 text-xs text-muted-foreground">
                    txns ({bucket.shareOfCountPct.toFixed(1)}%)
                  </span>
                </div>
                <div className="text-right">
                  <div className="text-[10px] uppercase tracking-wider text-muted-foreground">
                    Avg
                  </div>
                  <div className="font-mono text-xs font-medium tabular-nums text-foreground">
                    {formatAmt(bucket.averageAmount, false)}
                  </div>
                </div>
              </div>

              {/* Strictly separated Debit and Credit lines */}
              <div className="mt-2.5 space-y-1.5 text-xs">
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">
                    Debits ({bucket.debitCount})
                  </span>
                  <span className="font-mono font-medium tabular-nums text-foreground">
                    {formatAmt(bucket.debitTotal, false)}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">
                    Credits ({bucket.creditCount})
                  </span>
                  <span className="font-mono font-medium tabular-nums text-emerald-600 dark:text-emerald-400">
                    {formatAmt(bucket.creditTotal, false)}
                  </span>
                </div>
              </div>
            </button>
          );
        })}
      </div>

      {/* Inline Full Transaction History Drawer when a Range / Bank / Month is Clicked */}
      {selectedSlice && activeBucket && (
        <Card className="border-primary/40">
          <CardHeader className="flex flex-col gap-3 border-b border-border pb-4 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <span
                  className="h-2.5 w-2.5 rounded-full"
                  style={{ backgroundColor: activeBucket.color }}
                />
                <CardTitle className="text-base">
                  {activeBucket.rangeName}
                  {selectedSlice.bankName ? ` · ${selectedSlice.bankName}` : ''}
                  {selectedSlice.month ? ` · ${formatMonthLabel(selectedSlice.month)}` : ''}
                  {selectedSlice.categoryId
                    ? ` · ${categoryMap.get(selectedSlice.categoryId)?.name || (selectedSlice.categoryId === 'uncategorized' ? 'Uncategorized' : selectedSlice.categoryId)}`
                    : ''}
                </CardTitle>
                <span className="font-mono text-xs text-muted-foreground">
                  ({activeBucket.boundsLabel})
                </span>
              </div>
              <CardDescription className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1">
                <span>
                  <strong className="font-mono tabular-nums text-foreground">
                    {activeTransactions.length}
                  </strong>{' '}
                  transactions shown
                </span>
                <span>
                  Debits ({activeSliceSummary.debitCount}):{' '}
                  <strong className="font-mono tabular-nums text-foreground">
                    {formatAmt(activeSliceSummary.debitTotal, true)}
                  </strong>
                </span>
                <span>
                  Credits ({activeSliceSummary.creditCount}):{' '}
                  <strong className="font-mono tabular-nums text-emerald-600 dark:text-emerald-400">
                    {formatAmt(activeSliceSummary.creditTotal, true)}
                  </strong>
                </span>
              </CardDescription>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="outline" size="sm" onClick={openSelectedInAllTransactions}>
                <ExternalLink className="h-3.5 w-3.5" />
                Open in All Transactions
              </Button>
              <Button
                variant="ghost"
                size="icon"
                className="h-8 w-8"
                onClick={() => setSelectedSlice(null)}
                aria-label="Close transaction history"
              >
                <X className="h-4 w-4" />
              </Button>
            </div>
          </CardHeader>

          <CardContent className="pt-4">
            {/* Local filter bar inside history drawer */}
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div className="relative min-w-[220px] flex-1 sm:max-w-xs">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  value={historySearch}
                  onChange={(e) => setHistorySearch(e.target.value)}
                  placeholder="Filter narration, beneficiary, bank..."
                  className="h-8 pl-8 text-xs"
                />
              </div>
              <div className="inline-flex rounded-md border border-border bg-secondary/40 p-0.5 text-xs">
                {(['all', 'debit', 'credit'] as const).map((dir) => (
                  <button
                    key={dir}
                    type="button"
                    onClick={() => setHistoryDirection(dir)}
                    className={`rounded px-2.5 py-1 capitalize transition-colors cursor-pointer ${
                      historyDirection === dir
                        ? 'bg-card font-medium text-foreground'
                        : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    {dir === 'all' ? 'All' : dir === 'debit' ? 'Debits Only' : 'Credits Only'}
                  </button>
                ))}
              </div>
            </div>

            {activeTransactions.length === 0 ? (
              <div className="py-8 text-center text-xs text-muted-foreground">
                No transactions match this selection.
              </div>
            ) : (
              <div className="max-h-96 overflow-auto rounded-md border border-border">
                <table className="w-full text-left text-xs">
                  <thead className="sticky top-0 z-10 border-b border-border bg-secondary/90 text-muted-foreground backdrop-blur">
                    <tr>
                      <th className="whitespace-nowrap px-3 py-2 font-medium">Date</th>
                      <th className="whitespace-nowrap px-3 py-2 font-medium">Bank</th>
                      <th className="px-3 py-2 font-medium">Description</th>
                      <th className="whitespace-nowrap px-3 py-2 font-medium">Beneficiary</th>
                      <th className="whitespace-nowrap px-3 py-2 font-medium">Treatment</th>
                      <th className="whitespace-nowrap px-3 py-2 font-medium">Category</th>
                      <th className="whitespace-nowrap px-3 py-2 text-right font-medium">Debit</th>
                      <th className="whitespace-nowrap px-3 py-2 text-right font-medium">Credit</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {activeTransactions.map((tx) => {
                      const clsMeta = getClassificationMeta(getEffectiveClassification(tx));
                      const cat = tx.categoryId ? categoryMap.get(tx.categoryId) : undefined;
                      const ent = resolveTransactionEntity(tx, entities, entityMap);
                      return (
                        <tr key={tx.id} className="hover:bg-secondary/30">
                          <td className="whitespace-nowrap px-3 py-2 font-mono tabular-nums text-foreground">
                            {formatDateDisplay(tx.date)}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2 font-medium text-foreground">
                            {tx.bankName}
                          </td>
                          <td className="max-w-xs px-3 py-2">
                            <div className="truncate font-medium text-foreground" title={tx.description}>
                              {tx.description}
                            </div>
                            <div
                              className="truncate font-mono text-[10px] text-muted-foreground"
                              title={tx.originalNarration}
                            >
                              {tx.originalNarration}
                            </div>
                          </td>
                          <td className="whitespace-nowrap px-3 py-2 text-foreground">
                            {ent?.name || tx.beneficiary}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2 text-muted-foreground">
                            {clsMeta.shortLabel}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2 text-muted-foreground">
                            {cat?.name || '—'}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2 text-right font-mono font-medium tabular-nums text-foreground">
                            {tx.debit > 0 ? formatAmt(tx.debit, true) : '—'}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2 text-right font-mono font-medium tabular-nums text-emerald-600 dark:text-emerald-400">
                            {tx.credit > 0 ? formatAmt(tx.credit, true) : '—'}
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
      )}

      {/* Debit vs Credit Breakdown Chart & Complete Range Metrics Table */}
      <div className="grid grid-cols-1 gap-6 xl:grid-cols-12">
        <Card className="xl:col-span-5">
          <CardHeader className="flex flex-row items-start justify-between gap-2">
            <div>
              <CardTitle>Debit vs Credit by Range</CardTitle>
              <CardDescription>
                Strictly separated outflow and inflow across amount tiers
              </CardDescription>
            </div>
            <div className="inline-flex rounded-md border border-border bg-secondary/40 p-0.5 text-xs">
              {(['amount', 'count'] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => setOverviewMetric(mode)}
                  className={`rounded px-2 py-1 capitalize transition-colors cursor-pointer ${
                    overviewMetric === mode
                      ? 'bg-card font-medium text-foreground'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  {mode === 'amount' ? 'Amount' : 'Count'}
                </button>
              ))}
            </div>
          </CardHeader>
          <CardContent className="h-72">
            {analytics.totalTransactions === 0 ? (
              <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
                No transactions to segment yet.
              </div>
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart
                  data={rangeComparisonData}
                  margin={{ top: 8, right: 12, left: 0, bottom: 8 }}
                >
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--color-border)" vertical={false} />
                  <XAxis
                    dataKey="name"
                    tick={{ fontSize: 11, fill: 'var(--color-muted-foreground)' }}
                    axisLine={false}
                    tickLine={false}
                  />
                  <YAxis
                    tickFormatter={(v) =>
                      overviewMetric === 'amount' ? formatCompact(Number(v)) : String(v)
                    }
                    tick={{ fontSize: 11, fill: 'var(--color-muted-foreground)' }}
                    axisLine={false}
                    tickLine={false}
                    width={62}
                  />
                  <Tooltip
                    formatter={(value: unknown, name: unknown) => [
                      overviewMetric === 'amount'
                        ? formatAmt(Number(value), true)
                        : `${Number(value).toLocaleString('en-IN')} txns`,
                      String(name),
                    ]}
                    contentStyle={{
                      backgroundColor: 'var(--color-card)',
                      borderColor: 'var(--color-border)',
                      borderRadius: '0.5rem',
                      fontSize: '12px',
                    }}
                  />
                  <Legend wrapperStyle={{ fontSize: '12px' }} />
                  <Bar
                    dataKey="debitValue"
                    name="Debits"
                    fill="#334155"
                    radius={[4, 4, 0, 0]}
                    className="cursor-pointer"
                    onClick={(data) => {
                      const rid = (data as { rangeId?: string })?.rangeId;
                      if (rid) selectRange(rid);
                    }}
                  />
                  <Bar
                    dataKey="creditValue"
                    name="Credits"
                    fill="#10b981"
                    radius={[4, 4, 0, 0]}
                    className="cursor-pointer"
                    onClick={(data) => {
                      const rid = (data as { rangeId?: string })?.rangeId;
                      if (rid) selectRange(rid);
                    }}
                  />
                </BarChart>
              </ResponsiveContainer>
            )}
          </CardContent>
        </Card>

        <Card className="xl:col-span-7">
          <CardHeader>
            <CardTitle>Detailed Range Breakdown (Debits &amp; Credits Separate)</CardTitle>
            <CardDescription>
              Count, total volume, and average ticket size per tier — click any row for full transaction history
            </CardDescription>
          </CardHeader>
          <CardContent className="p-0">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-y border-border bg-secondary/50 text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2.5 font-medium">Amount Range</th>
                    <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">Dr Count</th>
                    <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">Debit Total</th>
                    <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">Debit Avg</th>
                    <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">Cr Count</th>
                    <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">Credit Total</th>
                    <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">Credit Avg</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {analytics.buckets.map((b) => (
                    <tr
                      key={b.rangeId}
                      onClick={() => selectRange(b.rangeId)}
                      className={`cursor-pointer transition-colors hover:bg-secondary/35 ${
                        selectedSlice?.rangeId === b.rangeId && !selectedSlice.bankName && !selectedSlice.month
                          ? 'bg-accent/40'
                          : ''
                      }`}
                    >
                      <td className="px-3 py-2.5">
                        <div className="flex items-center gap-2">
                          <span
                            className="h-2.5 w-2.5 shrink-0 rounded-full"
                            style={{ backgroundColor: b.color }}
                          />
                          <div>
                            <div className="font-medium text-foreground">{b.rangeName}</div>
                            <div className="font-mono text-[10px] text-muted-foreground">
                              {b.boundsLabel}
                            </div>
                          </div>
                        </div>
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-foreground">
                        {b.debitCount.toLocaleString('en-IN')}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono font-medium tabular-nums text-foreground">
                        {formatAmt(b.debitTotal, false)}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-muted-foreground">
                        {b.debitCount > 0 ? formatAmt(b.debitAverage, false) : '—'}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-emerald-600 dark:text-emerald-400">
                        {b.creditCount.toLocaleString('en-IN')}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono font-medium tabular-nums text-emerald-600 dark:text-emerald-400">
                        {formatAmt(b.creditTotal, false)}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-muted-foreground">
                        {b.creditCount > 0 ? formatAmt(b.creditAverage, false) : '—'}
                      </td>
                    </tr>
                  ))}
                  {/* Totals footer row */}
                  <tr className="bg-secondary/30 font-semibold">
                    <td className="px-3 py-2.5 text-foreground">
                      Total ({analytics.totalTransactions.toLocaleString('en-IN')} txns)
                    </td>
                    <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-foreground">
                      {analytics.totalDebitCount.toLocaleString('en-IN')}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-foreground">
                      {formatAmt(analytics.totalDebitAmount, false)}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-muted-foreground">
                      {analytics.totalDebitCount > 0
                        ? formatAmt(analytics.totalDebitAmount / analytics.totalDebitCount, false)
                        : '—'}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-emerald-600 dark:text-emerald-400">
                      {analytics.totalCreditCount.toLocaleString('en-IN')}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-emerald-600 dark:text-emerald-400">
                      {formatAmt(analytics.totalCreditAmount, false)}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-muted-foreground">
                      {analytics.totalCreditCount > 0
                        ? formatAmt(analytics.totalCreditAmount / analytics.totalCreditCount, false)
                        : '—'}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Bank-wise Amount Segmentation */}
      <Card>
        <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <div className="flex items-center gap-2">
              <Building2 className="h-4 w-4 text-muted-foreground" />
              <CardTitle>Bank-wise Amount Segmentation</CardTitle>
            </div>
            <CardDescription>
              Distribution of transaction tiers across each bank — click any cell to drill into that bank &amp; range
            </CardDescription>
          </div>
          <div className="inline-flex rounded-md border border-border bg-secondary/40 p-0.5 text-xs">
            {(
              [
                { id: 'debit', label: 'Debits' },
                { id: 'credit', label: 'Credits' },
                { id: 'count', label: 'Count' },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setBankMetric(opt.id)}
                className={`rounded px-2.5 py-1 transition-colors cursor-pointer ${
                  bankMetric === opt.id
                    ? 'bg-card font-medium text-foreground'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </CardHeader>
        <CardContent className="space-y-5">
          {analytics.bankBreakdown.length === 0 ? (
            <div className="py-8 text-center text-sm text-muted-foreground">
              No bank transaction data available.
            </div>
          ) : (
            <>
              <div className="h-64">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={bankChartData} margin={{ top: 8, right: 12, left: 0, bottom: 8 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="var(--color-border)" vertical={false} />
                    <XAxis
                      dataKey="bankName"
                      tick={{ fontSize: 11, fill: 'var(--color-muted-foreground)' }}
                      axisLine={false}
                      tickLine={false}
                    />
                    <YAxis
                      tickFormatter={(v) =>
                        bankMetric === 'count' ? String(v) : formatCompact(Number(v))
                      }
                      tick={{ fontSize: 11, fill: 'var(--color-muted-foreground)' }}
                      axisLine={false}
                      tickLine={false}
                      width={62}
                    />
                    <Tooltip
                      formatter={(value: unknown, name: unknown) => [
                        bankMetric === 'count'
                          ? `${Number(value).toLocaleString('en-IN')} txns`
                          : formatAmt(Number(value), true),
                        String(name),
                      ]}
                      contentStyle={{
                        backgroundColor: 'var(--color-card)',
                        borderColor: 'var(--color-border)',
                        borderRadius: '0.5rem',
                        fontSize: '12px',
                      }}
                    />
                    <Legend wrapperStyle={{ fontSize: '12px' }} />
                    {analytics.buckets.map((b) => (
                      <Bar
                        key={b.rangeId}
                        dataKey={b.rangeId}
                        name={b.shortName}
                        stackId="bankStack"
                        fill={b.color}
                      />
                    ))}
                  </BarChart>
                </ResponsiveContainer>
              </div>

              <div className="overflow-x-auto rounded-md border border-border">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-border bg-secondary/50 text-muted-foreground">
                    <tr>
                      <th className="px-3 py-2 font-medium">Bank</th>
                      {analytics.buckets.map((b) => (
                        <th key={b.rangeId} className="whitespace-nowrap px-3 py-2 text-right font-medium">
                          <span
                            className="mr-1.5 inline-block h-2 w-2 rounded-full"
                            style={{ backgroundColor: b.color }}
                          />
                          {b.shortName}
                        </th>
                      ))}
                      <th className="whitespace-nowrap px-3 py-2 text-right font-medium">
                        {bankMetric === 'debit'
                          ? 'Total Debit'
                          : bankMetric === 'credit'
                            ? 'Total Credit'
                            : 'Total Txns'}
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {analytics.bankBreakdown.map((bank) => (
                      <tr key={bank.bankName} className="hover:bg-secondary/20">
                        <td className="whitespace-nowrap px-3 py-2 font-medium text-foreground">
                          {bank.bankName}
                        </td>
                        {analytics.buckets.map((b) => {
                          const cell = bank.byRange[b.rangeId];
                          const val = cell
                            ? bankMetric === 'debit'
                              ? cell.debitTotal
                              : bankMetric === 'credit'
                                ? cell.creditTotal
                                : cell.totalCount
                            : 0;
                          const subCount = cell
                            ? bankMetric === 'debit'
                              ? cell.debitCount
                              : bankMetric === 'credit'
                                ? cell.creditCount
                                : cell.totalCount
                            : 0;
                          return (
                            <td
                              key={b.rangeId}
                              className="whitespace-nowrap px-3 py-2 text-right font-mono tabular-nums"
                            >
                              {val > 0 ? (
                                <button
                                  type="button"
                                  onClick={() => selectRange(b.rangeId, bank.bankName)}
                                  className="text-right hover:underline cursor-pointer"
                                  title={`View ${b.rangeName} transactions for ${bank.bankName}`}
                                >
                                  <div className="font-medium text-foreground">
                                    {bankMetric === 'count' ? val : formatAmt(val, false)}
                                  </div>
                                  {bankMetric !== 'count' && (
                                    <div className="text-[10px] text-muted-foreground">
                                      {subCount} txn{subCount === 1 ? '' : 's'}
                                    </div>
                                  )}
                                </button>
                              ) : (
                                <span className="text-muted-foreground/50">—</span>
                              )}
                            </td>
                          );
                        })}
                        <td className="whitespace-nowrap px-3 py-2 text-right font-mono font-semibold tabular-nums text-foreground">
                          {bankMetric === 'debit'
                            ? formatAmt(bank.totalDebit, false)
                            : bankMetric === 'credit'
                              ? formatAmt(bank.totalCredit, false)
                              : bank.totalCount.toLocaleString('en-IN')}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </CardContent>
      </Card>

      {/* Monthly Amount Segmentation */}
      <Card>
        <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <div className="flex items-center gap-2">
              <Calendar className="h-4 w-4 text-muted-foreground" />
              <CardTitle>Monthly Amount Segmentation</CardTitle>
            </div>
            <CardDescription>
              How Small, Medium, Large, and custom transaction tiers evolve month by month
            </CardDescription>
          </div>
          <div className="inline-flex rounded-md border border-border bg-secondary/40 p-0.5 text-xs">
            {(
              [
                { id: 'debit', label: 'Debits' },
                { id: 'credit', label: 'Credits' },
                { id: 'count', label: 'Count' },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setMonthlyMetric(opt.id)}
                className={`rounded px-2.5 py-1 transition-colors cursor-pointer ${
                  monthlyMetric === opt.id
                    ? 'bg-card font-medium text-foreground'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </CardHeader>
        <CardContent className="space-y-5">
          {monthlyChartData.length === 0 ? (
            <div className="py-8 text-center text-sm text-muted-foreground">
              No monthly transaction data available.
            </div>
          ) : (
            <>
              <div className="h-72">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart
                    data={monthlyChartData}
                    margin={{ top: 8, right: 12, left: 0, bottom: 8 }}
                  >
                    <CartesianGrid strokeDasharray="3 3" stroke="var(--color-border)" vertical={false} />
                    <XAxis
                      dataKey="label"
                      tick={{ fontSize: 11, fill: 'var(--color-muted-foreground)' }}
                      axisLine={false}
                      tickLine={false}
                    />
                    <YAxis
                      tickFormatter={(v) =>
                        monthlyMetric === 'count' ? String(v) : formatCompact(Number(v))
                      }
                      tick={{ fontSize: 11, fill: 'var(--color-muted-foreground)' }}
                      axisLine={false}
                      tickLine={false}
                      width={62}
                    />
                    <Tooltip
                      formatter={(value: unknown, name: unknown) => [
                        monthlyMetric === 'count'
                          ? `${Number(value).toLocaleString('en-IN')} txns`
                          : formatAmt(Number(value), true),
                        String(name),
                      ]}
                      contentStyle={{
                        backgroundColor: 'var(--color-card)',
                        borderColor: 'var(--color-border)',
                        borderRadius: '0.5rem',
                        fontSize: '12px',
                      }}
                    />
                    <Legend wrapperStyle={{ fontSize: '12px' }} />
                    {analytics.buckets.map((b) => (
                      <Bar
                        key={b.rangeId}
                        dataKey={b.rangeId}
                        name={b.shortName}
                        stackId="monthStack"
                        fill={b.color}
                      />
                    ))}
                  </BarChart>
                </ResponsiveContainer>
              </div>

              <div className="overflow-x-auto rounded-md border border-border">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-border bg-secondary/50 text-muted-foreground">
                    <tr>
                      <th className="px-3 py-2 font-medium">Month</th>
                      {analytics.buckets.map((b) => (
                        <th key={b.rangeId} className="whitespace-nowrap px-3 py-2 text-right font-medium">
                          <span
                            className="mr-1.5 inline-block h-2 w-2 rounded-full"
                            style={{ backgroundColor: b.color }}
                          />
                          {b.shortName}
                        </th>
                      ))}
                      <th className="whitespace-nowrap px-3 py-2 text-right font-medium">
                        {monthlyMetric === 'debit'
                          ? 'Month Debit'
                          : monthlyMetric === 'credit'
                            ? 'Month Credit'
                            : 'Month Txns'}
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {analytics.monthlyBreakdown
                      .slice()
                      .reverse()
                      .map((m) => (
                        <tr key={m.month} className="hover:bg-secondary/20">
                          <td className="whitespace-nowrap px-3 py-2 font-mono font-medium text-foreground">
                            {formatMonthLabel(m.month)}
                          </td>
                          {analytics.buckets.map((b) => {
                            const cell = m.byRange[b.rangeId];
                            const val = cell
                              ? monthlyMetric === 'debit'
                                ? cell.debitTotal
                                : monthlyMetric === 'credit'
                                  ? cell.creditTotal
                                  : cell.totalCount
                              : 0;
                            const subCount = cell
                              ? monthlyMetric === 'debit'
                                ? cell.debitCount
                                : monthlyMetric === 'credit'
                                  ? cell.creditCount
                                  : cell.totalCount
                              : 0;
                            return (
                              <td
                                key={b.rangeId}
                                className="whitespace-nowrap px-3 py-2 text-right font-mono tabular-nums"
                              >
                                {val > 0 ? (
                                  <button
                                    type="button"
                                    onClick={() => selectRange(b.rangeId, undefined, m.month)}
                                    className="text-right hover:underline cursor-pointer"
                                    title={`View ${b.rangeName} transactions in ${formatMonthLabel(m.month)}`}
                                  >
                                    <div className="font-medium text-foreground">
                                      {monthlyMetric === 'count' ? val : formatAmt(val, false)}
                                    </div>
                                    {monthlyMetric !== 'count' && (
                                      <div className="text-[10px] text-muted-foreground">
                                        {subCount} txn{subCount === 1 ? '' : 's'}
                                      </div>
                                    )}
                                  </button>
                                ) : (
                                  <span className="text-muted-foreground/50">—</span>
                                )}
                              </td>
                            );
                          })}
                          <td className="whitespace-nowrap px-3 py-2 text-right font-mono font-semibold tabular-nums text-foreground">
                            {monthlyMetric === 'debit'
                              ? formatAmt(m.totalDebit, false)
                              : monthlyMetric === 'credit'
                                ? formatAmt(m.totalCredit, false)
                                : m.totalCount.toLocaleString('en-IN')}
                          </td>
                        </tr>
                      ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </CardContent>
      </Card>

      {/* Category-wise Amount Distribution (Independent of Transaction Classification) */}
      <Card>
        <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <div className="flex items-center gap-2">
              <Tag className="h-4 w-4 text-muted-foreground" />
              <CardTitle>Category-wise Amount Distribution</CardTitle>
            </div>
            <CardDescription>
              How transaction amounts are distributed across categories · independent of financial classification
            </CardDescription>
          </div>
          <div className="inline-flex rounded-md border border-border bg-secondary/40 p-0.5 text-xs">
            {(
              [
                { id: 'debit', label: 'Debits' },
                { id: 'credit', label: 'Credits' },
                { id: 'count', label: 'Count' },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setCategoryMetric(opt.id)}
                className={`rounded px-2.5 py-1 transition-colors cursor-pointer ${
                  categoryMetric === opt.id
                    ? 'bg-card font-medium text-foreground'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </CardHeader>
        <CardContent>
          {analytics.categoryBreakdown.length === 0 ? (
            <div className="py-8 text-center text-sm text-muted-foreground">
              No categorized transaction data available.
            </div>
          ) : (
            <div className="overflow-x-auto rounded-md border border-border">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-border bg-secondary/50 text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2 font-medium">Category</th>
                    {analytics.buckets.map((b) => (
                      <th key={b.rangeId} className="whitespace-nowrap px-3 py-2 text-right font-medium">
                        <span
                          className="mr-1.5 inline-block h-2 w-2 rounded-full"
                          style={{ backgroundColor: b.color }}
                        />
                        {b.shortName}
                      </th>
                    ))}
                    <th className="whitespace-nowrap px-3 py-2 text-right font-medium">
                      {categoryMetric === 'debit'
                        ? 'Total Debit'
                        : categoryMetric === 'credit'
                          ? 'Total Credit'
                          : 'Total Txns'}
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {analytics.categoryBreakdown.map((cat) => (
                    <tr key={cat.categoryId} className="hover:bg-secondary/20">
                      <td className="whitespace-nowrap px-3 py-2 font-medium text-foreground">
                        <span
                          className="mr-2 inline-block h-2 w-2 rounded-xs"
                          style={{ backgroundColor: cat.color }}
                        />
                        {cat.categoryName}
                      </td>
                      {analytics.buckets.map((b) => {
                        const cell = cat.byRange[b.rangeId];
                        const val = cell
                          ? categoryMetric === 'debit'
                            ? cell.debitTotal
                            : categoryMetric === 'credit'
                              ? cell.creditTotal
                              : cell.totalCount
                          : 0;
                        const subCount = cell
                          ? categoryMetric === 'debit'
                            ? cell.debitCount
                            : categoryMetric === 'credit'
                              ? cell.creditCount
                              : cell.totalCount
                          : 0;
                        return (
                          <td
                            key={b.rangeId}
                            className="whitespace-nowrap px-3 py-2 text-right font-mono tabular-nums"
                          >
                            {val > 0 ? (
                              <button
                                type="button"
                                onClick={() =>
                                  selectRange(b.rangeId, undefined, undefined, cat.categoryId)
                                }
                                className="text-right hover:underline cursor-pointer"
                                title={`View ${b.rangeName} transactions in ${cat.categoryName}`}
                              >
                                <div className="font-medium text-foreground">
                                  {categoryMetric === 'count' ? val : formatAmt(val, false)}
                                </div>
                                {categoryMetric !== 'count' && (
                                  <div className="text-[10px] text-muted-foreground">
                                    {subCount} txn{subCount === 1 ? '' : 's'}
                                  </div>
                                )}
                              </button>
                            ) : (
                              <span className="text-muted-foreground/50">—</span>
                            )}
                          </td>
                        );
                      })}
                      <td className="whitespace-nowrap px-3 py-2 text-right font-mono font-semibold tabular-nums text-foreground">
                        {categoryMetric === 'debit'
                          ? formatAmt(cat.totalDebit, false)
                          : categoryMetric === 'credit'
                            ? formatAmt(cat.totalCredit, false)
                            : cat.totalCount.toLocaleString('en-IN')}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Configure Custom Ranges Dialog */}
      <Dialog open={configOpen} onOpenChange={setConfigOpen}>
        <DialogContent className="max-w-3xl">
          <DialogHeader>
            <DialogTitle>Configure Custom Transaction Amount Ranges</DialogTitle>
            <DialogDescription>
              Define your own amount thresholds. All analytics, charts, and All Transactions filters recalculate automatically when saved.
            </DialogDescription>
          </DialogHeader>
          <AmountRangeManager
            config={amountConfig}
            onSave={(next) => {
              onSaveAmountConfig(next);
              setConfigOpen(false);
            }}
            onCancel={() => setConfigOpen(false)}
          />
        </DialogContent>
      </Dialog>
    </div>
  );
}
