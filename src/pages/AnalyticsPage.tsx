import React, { useMemo, useState } from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { ArrowUpRight } from 'lucide-react';
import type {
  BankAccount,
  Category,
  Entity,
  Transaction,
  TransactionFilterState,
} from '../types/finance';
import { isLikelyMerchantName } from '../lib/parser/narrationParser';
import { resolveTransactionEntity } from '../lib/engine/beneficiaryCore';
import {
  getTransactionActualExpense,
  getTransactionActualIncome,
  isInternalTransferTx,
} from '../lib/engine/accountingEngine';
import {
  formatCompactINR,
  formatDateDisplay,
  formatINR,
  formatMonthLabel,
  isUncategorizedTx,
} from '../lib/utils';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';

interface AnalyticsPageProps {
  accounts: BankAccount[];
  transactions: Transaction[];
  categories: Category[];
  entities: Entity[];
  selectedAccountId: string;
  onDrillDown: (partialFilter: Partial<TransactionFilterState>) => void;
}

export function AnalyticsPage({
  transactions,
  categories,
  entities,
  selectedAccountId,
  onDrillDown,
}: AnalyticsPageProps) {
  const [granularity, setGranularity] = useState<'monthly' | 'yearly'>('monthly');

  const categoryMap = useMemo(() => new Map(categories.map((c) => [c.id, c])), [categories]);
  const entityMap = useMemo(() => new Map(entities.map((e) => [e.id, e])), [entities]);

  const externalTxs = useMemo(
    () =>
      transactions.filter(
        (tx) =>
          !isInternalTransferTx(tx) &&
          (selectedAccountId === 'all' || tx.accountId === selectedAccountId)
      ),
    [transactions, selectedAccountId]
  );

  // 1. Actual Income vs Actual Expense Trend (Monthly or Yearly)
  const trendData = useMemo(() => {
    const map = new Map<
      string,
      { period: string; label: string; income: number; expense: number; net: number }
    >();
    for (const tx of externalTxs) {
      const inc = getTransactionActualIncome(tx);
      const exp = getTransactionActualExpense(tx);
      if (inc === 0 && exp === 0) continue;
      const key = granularity === 'monthly' ? tx.date.slice(0, 7) : tx.date.slice(0, 4);
      const entry = map.get(key) || {
        period: key,
        label: granularity === 'monthly' ? formatMonthLabel(key) : key,
        income: 0,
        expense: 0,
        net: 0,
      };
      entry.income += inc;
      entry.expense += exp;
      entry.net = entry.income - entry.expense;
      map.set(key, entry);
    }
    return Array.from(map.values()).sort((a, b) => a.period.localeCompare(b.period));
  }, [externalTxs, granularity]);

  // 2. Category-wise Actual Expenses (excludes loans, investments, transfers)
  const categoryData = useMemo(() => {
    const map = new Map<
      string,
      { categoryId: string; name: string; color: string; spent: number; count: number }
    >();
    for (const tx of externalTxs) {
      const exp = getTransactionActualExpense(tx);
      if (exp <= 0) continue;
      const cid = tx.categoryId || 'uncategorized';
      const cat = tx.categoryId ? categoryMap.get(tx.categoryId) : undefined;
      const entry = map.get(cid) || {
        categoryId: cid,
        name: cat?.name || 'Uncategorized',
        color: cat?.color || '#94a3b8',
        spent: 0,
        count: 0,
      };
      entry.spent += exp;
      entry.count += 1;
      map.set(cid, entry);
    }
    return Array.from(map.values()).sort((a, b) => b.spent - a.spent);
  }, [externalTxs, categoryMap]);

  // 3. Person-wise Cash Flows & Merchant-wise Actual Spending
  const { personSpending, merchantSpending } = useMemo(() => {
    const peopleMap = new Map<
      string,
      { name: string; entityId?: string; paid: number; received: number; count: number }
    >();
    const merchantMap = new Map<
      string,
      { name: string; entityId?: string; paid: number; count: number }
    >();

    for (const tx of externalTxs) {
      const ent = resolveTransactionEntity(tx, entities, entityMap);
      const isPerson = ent ? ent.entityType === 'person' : !isLikelyMerchantName(tx.beneficiary);
      const label = ent?.name || tx.beneficiary || 'Unknown';
      const key = ent ? `ent:${ent.id}` : label.toLowerCase();

      if (isPerson) {
        const cur = peopleMap.get(key) || {
          name: label,
          entityId: ent?.id,
          paid: 0,
          received: 0,
          count: 0,
        };
        cur.paid += tx.debit;
        cur.received += tx.credit;
        cur.count += 1;
        peopleMap.set(key, cur);
      } else {
        const exp = getTransactionActualExpense(tx);
        if (exp > 0) {
          const cur = merchantMap.get(key) || {
            name: label,
            entityId: ent?.id,
            paid: 0,
            count: 0,
          };
          cur.paid += exp;
          cur.count += 1;
          merchantMap.set(key, cur);
        }
      }
    }

    return {
      personSpending: Array.from(peopleMap.values())
        .filter((p) => p.paid > 0 || p.received > 0)
        .sort((a, b) => b.paid - a.paid)
        .slice(0, 8),
      merchantSpending: Array.from(merchantMap.values())
        .sort((a, b) => b.paid - a.paid)
        .slice(0, 8),
    };
  }, [externalTxs, entities, entityMap]);

  // 4. Bank-wise Actual Expenses & Actual Income
  const bankSpending = useMemo(() => {
    const map = new Map<
      string,
      { bankName: string; spent: number; received: number; count: number }
    >();
    for (const tx of externalTxs) {
      const exp = getTransactionActualExpense(tx);
      const inc = getTransactionActualIncome(tx);
      if (exp === 0 && inc === 0) continue;
      const cur = map.get(tx.bankName) || {
        bankName: tx.bankName,
        spent: 0,
        received: 0,
        count: 0,
      };
      cur.spent += exp;
      cur.received += inc;
      cur.count += 1;
      map.set(tx.bankName, cur);
    }
    return Array.from(map.values()).sort((a, b) => b.spent - a.spent);
  }, [externalTxs]);

  // 5. Highest Actual Expenses & Uncategorized Spotlight
  const highestTransactions = useMemo(
    () =>
      [...externalTxs]
        .filter((t) => getTransactionActualExpense(t) > 0)
        .sort((a, b) => getTransactionActualExpense(b) - getTransactionActualExpense(a))
        .slice(0, 8),
    [externalTxs]
  );

  const uncategorizedTxs = useMemo(
    () =>
      externalTxs
        .filter((t) => isUncategorizedTx(t))
        .sort((a, b) => b.date.localeCompare(a.date))
        .slice(0, 8),
    [externalTxs]
  );

  const handlePeriodDrillDown = (period: string) => {
    if (granularity === 'monthly') {
      const [y, m] = period.split('-').map(Number);
      const lastDay = new Date(y, m, 0).getDate();
      onDrillDown({
        dateFrom: `${period}-01`,
        dateTo: `${period}-${String(lastDay).padStart(2, '0')}`,
        accountId: selectedAccountId,
      });
    } else {
      onDrillDown({
        dateFrom: `${period}-01-01`,
        dateTo: `${period}-12-31`,
        accountId: selectedAccountId,
      });
    }
  };

  if (externalTxs.length === 0) {
    return (
      <Card>
        <CardContent className="py-16 text-center text-sm text-muted-foreground">
          Import statements or select a different account to inspect interactive analytics.
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="space-y-6">
      {/* Header & Monthly/Yearly Toggle */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="font-display text-lg font-semibold text-foreground">
            Interactive Financial Analytics
          </h2>
          <p className="text-sm text-muted-foreground">
            Click any bar or data point in any chart to drill straight into its underlying transactions.
          </p>
        </div>
        <div className="inline-flex rounded-md border border-border bg-card p-1">
          <button
            type="button"
            onClick={() => setGranularity('monthly')}
            className={`rounded px-3 py-1 text-xs font-medium cursor-pointer transition-colors ${
              granularity === 'monthly'
                ? 'bg-primary text-primary-foreground'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            Monthly Trends
          </button>
          <button
            type="button"
            onClick={() => setGranularity('yearly')}
            className={`rounded px-3 py-1 text-xs font-medium cursor-pointer transition-colors ${
              granularity === 'yearly'
                ? 'bg-primary text-primary-foreground'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            Yearly Trends
          </button>
        </div>
      </div>

      {/* Income vs Expenses & Net Cash Flow Trend */}
      <Card>
        <CardHeader>
          <CardTitle>
            {granularity === 'monthly' ? 'Monthly' : 'Yearly'} Actual Income, Actual Expenses &amp; Operating Surplus
          </CardTitle>
          <CardDescription>
            Excludes capital, loan principal, investments, and internal transfers · Click a point to drill down
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="h-72 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={trendData} margin={{ top: 10, right: 16, left: 0, bottom: 4 }}>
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
                  formatter={(val: unknown, name: unknown) => [
                    formatINR(Number(val)),
                    String(name) === 'income'
                      ? 'Actual Income'
                      : String(name) === 'expense'
                        ? 'Actual Expenses'
                        : 'Operating Surplus',
                  ]}
                />
                <Line
                  type="monotone"
                  dataKey="income"
                  stroke="#00a878"
                  strokeWidth={2.2}
                  dot={{ r: 4, className: 'cursor-pointer' }}
                  activeDot={{
                    r: 6,
                    onClick: (_e, payload: unknown) => {
                      const p = payload as { payload?: { period?: string } };
                      if (p?.payload?.period) handlePeriodDrillDown(p.payload.period);
                    },
                  }}
                />
                <Line
                  type="monotone"
                  dataKey="expense"
                  stroke="#dc2626"
                  strokeWidth={2.2}
                  dot={{ r: 4 }}
                  activeDot={{
                    r: 6,
                    onClick: (_e, payload: unknown) => {
                      const p = payload as { payload?: { period?: string } };
                      if (p?.payload?.period) handlePeriodDrillDown(p.payload.period);
                    },
                  }}
                />
                <Line
                  type="monotone"
                  dataKey="net"
                  stroke="#2563eb"
                  strokeWidth={1.8}
                  strokeDasharray="4 4"
                  dot={{ r: 3 }}
                />
              </LineChart>
            </ResponsiveContainer>
          </div>
        </CardContent>
      </Card>

      {/* Category-wise Spending + Bank-wise Spending */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        <Card className="lg:col-span-7">
          <CardHeader>
            <CardTitle>Category-wise Spending</CardTitle>
            <CardDescription>Click any category bar to inspect its transactions</CardDescription>
          </CardHeader>
          <CardContent>
            <div className="h-72 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart
                  data={categoryData.slice(0, 10)}
                  layout="vertical"
                  margin={{ top: 4, right: 20, left: 10, bottom: 4 }}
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
                    formatter={(val: unknown) => [formatINR(Number(val)), 'Spent']}
                  />
                  <Bar
                    dataKey="spent"
                    radius={[0, 4, 4, 0]}
                    maxBarSize={22}
                    className="cursor-pointer"
                    onClick={(data) => {
                      const row = data?.payload as { categoryId?: string } | undefined;
                      if (row?.categoryId) {
                        onDrillDown({
                          categoryId: row.categoryId,
                          direction: 'debit',
                          accountId: selectedAccountId,
                        });
                      }
                    }}
                  >
                    {categoryData.slice(0, 10).map((entry) => (
                      <Cell key={entry.categoryId} fill={entry.color} />
                    ))}
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
            </div>
          </CardContent>
        </Card>

        <Card className="lg:col-span-5">
          <CardHeader>
            <CardTitle>Bank-wise Actual Expenses &amp; Income</CardTitle>
            <CardDescription>Genuine income &amp; expenses per bank (excludes loans &amp; transfers)</CardDescription>
          </CardHeader>
          <CardContent>
            <div className="h-72 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={bankSpending} margin={{ top: 8, right: 8, left: 0, bottom: 4 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" vertical={false} />
                  <XAxis
                    dataKey="bankName"
                    tick={{ fontSize: 11, fill: 'var(--muted-foreground)' }}
                    axisLine={false}
                    tickLine={false}
                  />
                  <YAxis
                    tickFormatter={(v) => formatCompactINR(v)}
                    tick={{ fontSize: 11, fill: 'var(--muted-foreground)' }}
                    axisLine={false}
                    tickLine={false}
                    width={58}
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
                    fill="#0f172a"
                    radius={[4, 4, 0, 0]}
                    maxBarSize={32}
                    className="cursor-pointer dark:fill-slate-300"
                    onClick={(data) => {
                      const row = data?.payload as { bankName?: string } | undefined;
                      if (row?.bankName) onDrillDown({ bankName: row.bankName });
                    }}
                  />
                  <Bar
                    dataKey="received"
                    fill="#00a878"
                    radius={[4, 4, 0, 0]}
                    maxBarSize={32}
                    className="cursor-pointer"
                    onClick={(data) => {
                      const row = data?.payload as { bankName?: string } | undefined;
                      if (row?.bankName) onDrillDown({ bankName: row.bankName });
                    }}
                  />
                </BarChart>
              </ResponsiveContainer>
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Person-wise Spending + Merchant-wise Spending */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Person-wise Payments &amp; Receipts</CardTitle>
            <CardDescription>Click any person bar to inspect all transfers with them</CardDescription>
          </CardHeader>
          <CardContent>
            {personSpending.length === 0 ? (
              <div className="py-10 text-center text-sm text-muted-foreground">
                No peer/person transfers recorded yet.
              </div>
            ) : (
              <div className="h-64 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart
                    data={personSpending}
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
                      dataKey="name"
                      width={130}
                      tick={{ fontSize: 12, fill: 'var(--foreground)' }}
                      axisLine={false}
                      tickLine={false}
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
                        String(name) === 'paid' ? 'Paid' : 'Received',
                      ]}
                    />
                    <Bar
                      dataKey="paid"
                      fill="#0284c7"
                      radius={[0, 4, 4, 0]}
                      maxBarSize={18}
                      className="cursor-pointer"
                      onClick={(data) => {
                        const row = data?.payload as { entityId?: string; name?: string } | undefined;
                        if (row?.entityId) onDrillDown({ entityId: row.entityId });
                        else if (row?.name) onDrillDown({ search: row.name });
                      }}
                    />
                    <Bar
                      dataKey="received"
                      fill="#00a878"
                      radius={[0, 4, 4, 0]}
                      maxBarSize={18}
                      className="cursor-pointer"
                      onClick={(data) => {
                        const row = data?.payload as { entityId?: string; name?: string } | undefined;
                        if (row?.entityId) onDrillDown({ entityId: row.entityId });
                        else if (row?.name) onDrillDown({ search: row.name });
                      }}
                    />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Merchant-wise Spending</CardTitle>
            <CardDescription>Click any merchant to filter matching expenses</CardDescription>
          </CardHeader>
          <CardContent>
            {merchantSpending.length === 0 ? (
              <div className="py-10 text-center text-sm text-muted-foreground">
                No merchant transactions recorded yet.
              </div>
            ) : (
              <div className="h-64 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart
                    data={merchantSpending}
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
                      dataKey="name"
                      width={140}
                      tick={{ fontSize: 12, fill: 'var(--foreground)' }}
                      axisLine={false}
                      tickLine={false}
                    />
                    <Tooltip
                      contentStyle={{
                        backgroundColor: 'var(--card)',
                        borderColor: 'var(--border)',
                        borderRadius: '6px',
                        fontSize: '12px',
                        color: 'var(--foreground)',
                      }}
                      formatter={(val: unknown) => [formatINR(Number(val)), 'Total Paid']}
                    />
                    <Bar
                      dataKey="paid"
                      fill="#ea580c"
                      radius={[0, 4, 4, 0]}
                      maxBarSize={18}
                      className="cursor-pointer"
                      onClick={(data) => {
                        const row = data?.payload as { entityId?: string; name?: string } | undefined;
                        if (row?.entityId) onDrillDown({ entityId: row.entityId });
                        else if (row?.name) onDrillDown({ search: row.name });
                      }}
                    />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      {/* Highest Transactions & Uncategorized Transactions */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Highest Single Actual Expenses</CardTitle>
            <CardDescription>Largest genuine expenses (excludes loans lent &amp; investments)</CardDescription>
          </CardHeader>
          <CardContent className="p-0">
            <div className="divide-y divide-border border-t border-border text-xs">
              {highestTransactions.map((tx) => {
                const cat = tx.categoryId ? categoryMap.get(tx.categoryId) : undefined;
                const ent = resolveTransactionEntity(tx, entities, entityMap);
                return (
                  <button
                    key={tx.id}
                    type="button"
                    onClick={() =>
                      ent ? onDrillDown({ entityId: ent.id }) : onDrillDown({ search: tx.beneficiary })
                    }
                    className="flex w-full items-center justify-between gap-3 px-5 py-3 text-left transition-colors hover:bg-secondary/35 cursor-pointer"
                  >
                    <div className="min-w-0">
                      <div className="truncate font-medium text-foreground">
                        {ent?.name || tx.beneficiary}
                      </div>
                      <div className="text-[11px] text-muted-foreground">
                        {formatDateDisplay(tx.date)} · {tx.bankName} · {cat?.name || 'Uncategorized'}
                      </div>
                    </div>
                    <div className="shrink-0 font-mono font-semibold tabular-nums text-foreground">
                      {formatINR(tx.debit)}
                    </div>
                  </button>
                );
              })}
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between">
            <div>
              <CardTitle>Uncategorized Transactions</CardTitle>
              <CardDescription>Assign categories to improve spending accuracy</CardDescription>
            </div>
            <button
              type="button"
              onClick={() => onDrillDown({ categoryId: 'uncategorized', accountId: selectedAccountId })}
              className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline cursor-pointer"
            >
              View All
              <ArrowUpRight className="h-3.5 w-3.5" />
            </button>
          </CardHeader>
          <CardContent className="p-0">
            {uncategorizedTxs.length === 0 ? (
              <div className="border-t border-border p-8 text-center text-sm text-muted-foreground">
                Every external transaction is categorized.
              </div>
            ) : (
              <div className="divide-y divide-border border-t border-border text-xs">
                {uncategorizedTxs.map((tx) => (
                  <button
                    key={tx.id}
                    type="button"
                    onClick={() =>
                      onDrillDown({ categoryId: 'uncategorized', search: tx.beneficiary })
                    }
                    className="flex w-full items-center justify-between gap-3 px-5 py-3 text-left transition-colors hover:bg-secondary/35 cursor-pointer"
                  >
                    <div className="min-w-0">
                      <div className="truncate font-medium text-foreground">{tx.beneficiary}</div>
                      <div className="truncate font-mono text-[11px] text-muted-foreground">
                        {formatDateDisplay(tx.date)} · {tx.bankName}
                      </div>
                    </div>
                    <div className="shrink-0 font-mono font-semibold tabular-nums text-foreground">
                      {tx.debit > 0 ? formatINR(tx.debit) : `+${formatINR(tx.credit)}`}
                    </div>
                  </button>
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
