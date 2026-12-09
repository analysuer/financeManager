import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeftRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Info,
  Search,
} from 'lucide-react';
import {
  Area,
  AreaChart,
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
  BankAccount,
  Entity,
  FundAllocationMethod,
  Transaction,
  TransactionFilterState,
} from '../types/finance';
import {
  computeFundUtilization,
  loadFundAllocationMethod,
  saveFundAllocationMethod,
  type FundBatch,
} from '../lib/engine/fundUtilizationEngine';
import { isInternalTransferTx, getClassificationMeta, getEffectiveClassification } from '../lib/engine/accountingEngine';
import { formatCompactINR, formatDateDisplay, formatINR } from '../lib/utils';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './ui/card';
import { Input, SelectNative } from './ui/input';

interface MoneyFlowAnalyzerProps {
  accounts: BankAccount[];
  transactions: Transaction[];
  entities: Entity[];
  selectedAccountId: string;
  onDrillDown: (partial: Partial<TransactionFilterState>) => void;
}

type DetailTab = 'batches' | 'beneficiaries' | 'timeline' | 'transfers' | 'reconciliation';
type WindowMode = 'full_history' | 'from_credit' | 'from_date';

export function MoneyFlowAnalyzer({
  accounts,
  transactions,
  entities,
  selectedAccountId,
  onDrillDown,
}: MoneyFlowAnalyzerProps) {
  const [method, setMethod] = useState<FundAllocationMethod>(() => loadFundAllocationMethod());
  const [windowMode, setWindowMode] = useState<WindowMode>('full_history');
  const [anchorTxId, setAnchorTxId] = useState<string>('');
  const [cutoffDate, setCutoffDate] = useState<string>('');
  const [activeTab, setActiveTab] = useState<DetailTab>('batches');
  const [expandedBatchId, setExpandedBatchId] = useState<string | null>(null);
  const [timelineFilter, setTimelineFilter] = useState<
    'all' | 'new_credit_batch' | 'outgoing_payment' | 'internal_transfer'
  >('all');
  const [timelineSearch, setTimelineSearch] = useState('');

  const handleChangeMethod = (next: FundAllocationMethod) => {
    setMethod(next);
    saveFundAllocationMethod(next);
  };

  // List of external incoming credits available as optional anchor receipts
  const candidateIncomingCredits = useMemo(() => {
    return transactions
      .filter(
        (tx) =>
          (selectedAccountId === 'all' || tx.accountId === selectedAccountId) &&
          !isInternalTransferTx(tx) &&
          tx.credit > 0
      )
      .sort((a, b) => b.date.localeCompare(a.date) || b.credit - a.credit);
  }, [transactions, selectedAccountId]);

  const effectiveAnchorTxId =
    windowMode === 'from_credit'
      ? anchorTxId || candidateIncomingCredits[0]?.id || undefined
      : undefined;
  const effectiveCutoffDate =
    windowMode === 'from_date' && cutoffDate ? cutoffDate : undefined;

  const analysis = useMemo(
    () =>
      computeFundUtilization({
        accounts,
        transactions,
        entities,
        method,
        selectedAccountId,
        cutoffDate: effectiveCutoffDate,
        anchorTxId: effectiveAnchorTxId,
      }),
    [accounts, transactions, entities, method, selectedAccountId, effectiveCutoffDate, effectiveAnchorTxId]
  );

  const { metrics } = analysis;

  // Chart 1: Old vs New Batch Utilization Breakdown
  const batchChartData = useMemo(() => {
    const oldBatchTotalOriginal = analysis.batches
      .filter((b) => b.origin === 'old')
      .reduce((s, b) => s + b.originalAmount, 0);
    const oldBatchUtilized = analysis.batches
      .filter((b) => b.origin === 'old')
      .reduce((s, b) => s + b.utilizedAmount, 0);
    const oldBatchRemaining = analysis.batches
      .filter((b) => b.origin === 'old')
      .reduce((s, b) => s + b.remainingAmount, 0);

    const rows: Array<{
      label: string;
      utilized: number;
      remaining: number;
      original: number;
    }> = [];

    if (oldBatchTotalOriginal > 0) {
      rows.push({
        label: 'Old Funds',
        utilized: oldBatchUtilized,
        remaining: oldBatchRemaining,
        original: oldBatchTotalOriginal,
      });
    }

    const newBatches = analysis.batches.filter((b) => b.origin === 'new');
    const topNew = newBatches.slice(0, 6);
    for (const b of topNew) {
      rows.push({
        label: `Batch #${b.sequence}`,
        utilized: b.utilizedAmount,
        remaining: b.remainingAmount,
        original: b.originalAmount,
      });
    }
    if (newBatches.length > 6) {
      const rest = newBatches.slice(6);
      rows.push({
        label: `+${rest.length} More`,
        utilized: rest.reduce((s, b) => s + b.utilizedAmount, 0),
        remaining: rest.reduce((s, b) => s + b.remainingAmount, 0),
        original: rest.reduce((s, b) => s + b.originalAmount, 0),
      });
    }

    return rows;
  }, [analysis.batches]);

  // Chart 2: Running Balance Split (Old Remaining vs New Remaining over time)
  const balanceTrendData = useMemo(() => {
    const byDate = new Map<
      string,
      { date: string; label: string; oldRemaining: number; newRemaining: number; total: number }
    >();
    for (const ev of analysis.timeline) {
      const key = ev.date || 'Opening';
      byDate.set(key, {
        date: key,
        label: key === 'Opening' ? 'Opening' : formatDateDisplay(key),
        oldRemaining: ev.oldFundsRemainingAfter,
        newRemaining: ev.newFundsRemainingAfter,
        total: ev.totalBalanceAfter,
      });
    }
    return Array.from(byDate.values());
  }, [analysis.timeline]);

  const filteredTimeline = useMemo(() => {
    const q = timelineSearch.trim().toLowerCase();
    return analysis.timeline.filter((ev) => {
      if (timelineFilter === 'new_credit_batch' && ev.eventType !== 'new_credit_batch' && ev.eventType !== 'opening_pool') {
        return false;
      }
      if (timelineFilter === 'outgoing_payment' && ev.eventType !== 'outgoing_payment') {
        return false;
      }
      if (
        timelineFilter === 'internal_transfer' &&
        ev.eventType !== 'internal_transfer' &&
        ev.eventType !== 'internal_transfer_in'
      ) {
        return false;
      }
      if (q) {
        const hay = `${ev.counterpartyOrTitle} ${ev.description} ${ev.accountName} ${ev.classificationLabel} ${ev.date}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [analysis.timeline, timelineFilter, timelineSearch]);

  const oldUtilPct =
    metrics.previouslyAvailableFunds > 0
      ? Math.min(100, (metrics.oldFundsUtilized / metrics.previouslyAvailableFunds) * 100)
      : 0;
  const newUtilPct =
    metrics.newFundsReceived > 0
      ? Math.min(100, (metrics.newFundsUtilized / metrics.newFundsReceived) * 100)
      : 0;

  if (accounts.length === 0 && transactions.length === 0) {
    return (
      <Card>
        <CardContent className="py-16 text-center text-sm text-muted-foreground">
          Import bank statements or add an account with an opening balance to analyze Old Funds vs New Funds utilization.
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="space-y-6">
      {/* Header & Controls */}
      <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <h2 className="font-display text-lg font-semibold text-foreground">
            Money Flow &amp; Fund Utilization Analyzer
          </h2>
          <p className="mt-0.5 text-sm text-muted-foreground">
            Track previously available Old Funds separately from newly received fund batches, cross-account transfers, and remaining bank balances.
          </p>
        </div>

        {/* Allocation Method Toggle */}
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-md border border-border bg-card p-1">
            <button
              type="button"
              onClick={() => handleChangeMethod('fifo')}
              className={`rounded px-3 py-1 text-xs font-medium whitespace-nowrap transition-colors cursor-pointer ${
                method === 'fifo'
                  ? 'bg-primary text-primary-foreground'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              FIFO (Oldest First)
            </button>
            <button
              type="button"
              onClick={() => handleChangeMethod('proportional')}
              className={`rounded px-3 py-1 text-xs font-medium whitespace-nowrap transition-colors cursor-pointer ${
                method === 'proportional'
                  ? 'bg-primary text-primary-foreground'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              Proportional (Pro-Rata)
            </button>
          </div>
        </div>
      </div>

      {/* Analysis Window & Scope Bar */}
      <Card>
        <CardContent className="flex flex-col gap-3 p-4 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-medium text-muted-foreground">Baseline:</span>
            <div className="inline-flex rounded-md border border-border bg-secondary/40 p-0.5 text-xs">
              {(
                [
                  { id: 'full_history', label: 'Opening Balance' },
                  { id: 'from_credit', label: 'From Incoming Credit' },
                  { id: 'from_date', label: 'From Cutoff Date' },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setWindowMode(opt.id)}
                  className={`rounded px-2.5 py-1 whitespace-nowrap transition-colors cursor-pointer ${
                    windowMode === opt.id
                      ? 'bg-card font-medium text-foreground'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            {windowMode === 'from_credit' && (
              <SelectNative
                value={effectiveAnchorTxId || ''}
                onChange={(e) => setAnchorTxId(e.target.value)}
                className="h-8 max-w-sm text-xs"
                aria-label="Select incoming credit to anchor Old vs New funds"
              >
                {candidateIncomingCredits.length === 0 ? (
                  <option value="">No incoming credits found</option>
                ) : (
                  candidateIncomingCredits.slice(0, 60).map((tx) => {
                    const clsLabel = getClassificationMeta(getEffectiveClassification(tx)).shortLabel;
                    return (
                      <option key={tx.id} value={tx.id}>
                        {formatDateDisplay(tx.date)} · {formatINR(tx.credit, false)} · {tx.beneficiary} ({clsLabel})
                      </option>
                    );
                  })
                )}
              </SelectNative>
            )}

            {windowMode === 'from_date' && (
              <Input
                type="date"
                value={cutoffDate}
                onChange={(e) => setCutoffDate(e.target.value)}
                className="h-8 w-40 text-xs"
                aria-label="Cutoff date separating Old Funds from New Funds"
              />
            )}
          </div>

          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            <span>
              Scope:{' '}
              <strong className="text-foreground">
                {analysis.isMultiAccountScope
                  ? `All ${accounts.length} Accounts (Internal transfers carried)`
                  : accounts.find((a) => a.id === selectedAccountId)?.customName || 'Single Account'}
              </strong>
            </span>
            <span aria-hidden="true">·</span>
            <span className={metrics.isFullyReconciled ? 'text-emerald-600 dark:text-emerald-400 font-medium' : 'text-amber-600 dark:text-amber-400 font-medium'}>
              {metrics.isFullyReconciled
                ? 'Reconciled with Bank Balances'
                : `Variance: ${formatINR(metrics.reconciliationVariance)}`}
            </span>
          </div>
        </CardContent>
      </Card>

      {/* Transparent Accounting Estimate Disclosure */}
      <div className="flex items-start gap-2.5 rounded-md border border-border bg-secondary/30 px-3.5 py-2.5 text-xs text-muted-foreground">
        <Info className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
        <p className="leading-relaxed">
          <strong className="text-foreground">Accounting Estimate ({method === 'fifo' ? 'FIFO' : 'Proportional'}):</strong>{' '}
          Cash in a bank account is fungible—these allocations estimate how Old Funds and New Fund batches cover outgoing payments under the selected method rather than tracking physical rupees. Opening balance is never counted as income, incoming batches preserve their original classification, and internal transfers carry allocations across your own accounts without double-counting.
        </p>
      </div>

      {/* 8 Required Dashboard Metrics (Clean 4x2 Hairline Grid) */}
      <div className="grid grid-cols-1 divide-y divide-border overflow-hidden rounded-lg border border-border bg-card sm:grid-cols-2 sm:divide-x sm:divide-y xl:grid-cols-4">
        <div className="p-4">
          <div className="text-xs font-medium text-muted-foreground">Previously Available Funds</div>
          <div className="mt-1.5 font-mono text-2xl font-semibold tabular-nums text-foreground">
            {formatINR(metrics.previouslyAvailableFunds, false)}
          </div>
          <div className="mt-1 text-[11px] text-muted-foreground">
            Old Funds pool · Not income
          </div>
        </div>

        <div className="p-4">
          <div className="text-xs font-medium text-muted-foreground">New Funds Received</div>
          <div className="mt-1.5 font-mono text-2xl font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
            {formatINR(metrics.newFundsReceived, false)}
          </div>
          <div className="mt-1 text-[11px] text-muted-foreground">
            {analysis.batches.filter((b) => b.origin === 'new').length} incoming credit batch
            {analysis.batches.filter((b) => b.origin === 'new').length === 1 ? '' : 'es'}
          </div>
        </div>

        <div className="p-4">
          <div className="text-xs font-medium text-muted-foreground">Old Funds Utilized</div>
          <div className="mt-1.5 font-mono text-2xl font-semibold tabular-nums text-foreground">
            {formatINR(metrics.oldFundsUtilized, false)}
          </div>
          <div className="mt-1 text-[11px] text-muted-foreground">
            {oldUtilPct.toFixed(1)}% of Old Funds ({method.toUpperCase()} estimate)
          </div>
        </div>

        <div className="p-4">
          <div className="text-xs font-medium text-muted-foreground">New Funds Utilized</div>
          <div className="mt-1.5 font-mono text-2xl font-semibold tabular-nums text-foreground">
            {formatINR(metrics.newFundsUtilized, false)}
          </div>
          <div className="mt-1 text-[11px] text-muted-foreground">
            {newUtilPct.toFixed(1)}% of New Funds ({method.toUpperCase()} estimate)
          </div>
        </div>

        <div className="p-4">
          <div className="text-xs font-medium text-muted-foreground">Old Funds Remaining</div>
          <div className="mt-1.5 font-mono text-2xl font-semibold tabular-nums text-slate-700 dark:text-slate-200">
            {formatINR(metrics.oldFundsRemaining, false)}
          </div>
          <div className="mt-1 text-[11px] text-muted-foreground">
            Unallocated pre-existing funds
          </div>
        </div>

        <div className="p-4">
          <div className="text-xs font-medium text-muted-foreground">New Funds Remaining</div>
          <div className="mt-1.5 font-mono text-2xl font-semibold tabular-nums text-primary">
            {formatINR(metrics.newFundsRemaining, false)}
          </div>
          <div className="mt-1 text-[11px] text-muted-foreground">
            Unallocated newly received funds
          </div>
        </div>

        <div className="p-4">
          <div className="text-xs font-medium text-muted-foreground">Total Unallocated Funds</div>
          <div className="mt-1.5 font-mono text-2xl font-semibold tabular-nums text-foreground">
            {formatINR(metrics.totalUnallocatedFunds, false)}
          </div>
          <div className="mt-1 text-[11px] text-muted-foreground">
            Old Remaining + New Remaining
          </div>
        </div>

        <div className="p-4">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-muted-foreground">
              Total Current Bank Balance
            </span>
            {metrics.isFullyReconciled ? (
              <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
            ) : (
              <AlertTriangle className="h-4 w-4 text-amber-600 dark:text-amber-400" />
            )}
          </div>
          <div className="mt-1.5 font-mono text-2xl font-semibold tabular-nums text-foreground">
            {formatINR(metrics.totalCurrentBankBalance, false)}
          </div>
          <div className="mt-1 text-[11px] text-muted-foreground">
            {metrics.isFullyReconciled
              ? 'Matches unallocated funds exactly'
              : metrics.unfundedShortfall > 0
                ? `Unfunded outflow shortfall: ${formatINR(metrics.unfundedShortfall, false)}`
                : `Reconciliation diff: ${formatINR(metrics.reconciliationVariance, false)}`}
          </div>
        </div>
      </div>

      {/* Visual Utilization Bars + Dual Charts */}
      <div className="grid grid-cols-1 gap-6 xl:grid-cols-12">
        <Card className="xl:col-span-6">
          <CardHeader>
            <CardTitle>Old Funds vs New Fund Batches Utilization</CardTitle>
            <CardDescription>
              Estimated consumed vs remaining unallocated balance per source pool ({method === 'fifo' ? 'FIFO' : 'Proportional'})
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            {/* Compact Old vs New Progress Summary */}
            <div className="grid grid-cols-1 gap-3 border-b border-border pb-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-medium text-foreground">Old Funds Pool</span>
                  <span className="font-mono tabular-nums text-muted-foreground">
                    {formatINR(metrics.oldFundsRemaining, false)} left
                  </span>
                </div>
                <div className="h-2 w-full overflow-hidden rounded-full bg-secondary">
                  <div
                    className="h-full bg-slate-600 dark:bg-slate-400 transition-all"
                    style={{ width: `${oldUtilPct}%` }}
                  />
                </div>
                <div className="flex justify-between font-mono text-[11px] tabular-nums text-muted-foreground">
                  <span>Used: {formatINR(metrics.oldFundsUtilized, false)}</span>
                  <span>Start: {formatINR(metrics.previouslyAvailableFunds, false)}</span>
                </div>
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-medium text-foreground">New Funds Pool</span>
                  <span className="font-mono tabular-nums text-primary">
                    {formatINR(metrics.newFundsRemaining, false)} left
                  </span>
                </div>
                <div className="h-2 w-full overflow-hidden rounded-full bg-secondary">
                  <div
                    className="h-full bg-emerald-600 dark:bg-emerald-400 transition-all"
                    style={{ width: `${newUtilPct}%` }}
                  />
                </div>
                <div className="flex justify-between font-mono text-[11px] tabular-nums text-muted-foreground">
                  <span>Used: {formatINR(metrics.newFundsUtilized, false)}</span>
                  <span>Received: {formatINR(metrics.newFundsReceived, false)}</span>
                </div>
              </div>
            </div>

            <div className="h-60">
              {batchChartData.length === 0 ? (
                <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
                  No fund batches available in the selected window.
                </div>
              ) : (
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={batchChartData} margin={{ top: 8, right: 12, left: 0, bottom: 4 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="var(--color-border)" vertical={false} />
                    <XAxis
                      dataKey="label"
                      tick={{ fontSize: 11, fill: 'var(--color-muted-foreground)' }}
                      axisLine={false}
                      tickLine={false}
                    />
                    <YAxis
                      tickFormatter={(v) => formatCompactINR(Number(v))}
                      tick={{ fontSize: 11, fill: 'var(--color-muted-foreground)' }}
                      axisLine={false}
                      tickLine={false}
                      width={62}
                    />
                    <Tooltip
                      formatter={(val: unknown, name: unknown) => [
                        formatINR(Number(val)),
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
                    <Bar dataKey="utilized" name="Allocated / Utilized" stackId="a" fill="#475569" />
                    <Bar
                      dataKey="remaining"
                      name="Remaining Unallocated"
                      stackId="a"
                      fill="#10b981"
                      radius={[4, 4, 0, 0]}
                    />
                  </BarChart>
                </ResponsiveContainer>
              )}
            </div>
          </CardContent>
        </Card>

        <Card className="xl:col-span-6">
          <CardHeader>
            <CardTitle>Remaining Balance Split Over Time</CardTitle>
            <CardDescription>
              How Old Funds and New Funds evolve chronologically across receipts, transfers, and payments
            </CardDescription>
          </CardHeader>
          <CardContent className="h-80">
            {balanceTrendData.length === 0 ? (
              <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
                No chronological fund events in this view.
              </div>
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={balanceTrendData} margin={{ top: 10, right: 12, left: 0, bottom: 4 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--color-border)" vertical={false} />
                  <XAxis
                    dataKey="label"
                    tick={{ fontSize: 11, fill: 'var(--color-muted-foreground)' }}
                    axisLine={false}
                    tickLine={false}
                  />
                  <YAxis
                    tickFormatter={(v) => formatCompactINR(Number(v))}
                    tick={{ fontSize: 11, fill: 'var(--color-muted-foreground)' }}
                    axisLine={false}
                    tickLine={false}
                    width={62}
                  />
                  <Tooltip
                    formatter={(val: unknown, name: unknown) => [
                      formatINR(Number(val)),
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
                  <Area
                    type="monotone"
                    dataKey="oldRemaining"
                    name="Old Funds Remaining"
                    stackId="bal"
                    stroke="#64748b"
                    fill="#64748b"
                    fillOpacity={0.35}
                  />
                  <Area
                    type="monotone"
                    dataKey="newRemaining"
                    name="New Funds Remaining"
                    stackId="bal"
                    stroke="#0ea5e9"
                    fill="#0ea5e9"
                    fillOpacity={0.35}
                  />
                </AreaChart>
              </ResponsiveContainer>
            )}
          </CardContent>
        </Card>
      </div>

      {/* Detailed Analysis Section Switcher */}
      <div className="flex flex-wrap items-center gap-1 rounded-md border border-border bg-card p-1">
        {(
          [
            { id: 'batches', label: `Fund Batches (${analysis.batches.length})` },
            {
              id: 'beneficiaries',
              label: `Beneficiaries & Merchants (${analysis.beneficiarySummaries.length})`,
            },
            { id: 'timeline', label: `Utilization Timeline (${analysis.timeline.length})` },
            { id: 'transfers', label: `Internal Transfers (${analysis.internalTransfers.length})` },
            { id: 'reconciliation', label: `Bank Reconciliation (${analysis.reconciliation.length})` },
          ] as const
        ).map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => setActiveTab(tab.id)}
            className={`rounded px-3 py-1.5 text-xs font-medium whitespace-nowrap transition-colors cursor-pointer ${
              activeTab === tab.id
                ? 'bg-primary text-primary-foreground'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* TAB 1: Fund Batches (Opening Balance + Separate Incoming Credit Batches) */}
      {activeTab === 'batches' && (
        <Card>
          <CardHeader>
            <CardTitle>Fund Batches (Opening Balance &amp; Incoming Receipts)</CardTitle>
            <CardDescription>
              Opening balances are tracked separately as Old Funds (never income). Every incoming credit is tracked as its own batch retaining original source classification. Click any batch to inspect allocated payments.
            </CardDescription>
          </CardHeader>
          <CardContent className="p-0">
            {analysis.batches.length === 0 ? (
              <div className="py-12 text-center text-sm text-muted-foreground">
                No fund batches found in the selected scope.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-y border-border bg-secondary/50 text-muted-foreground">
                    <tr>
                      <th className="w-8 px-3 py-2.5"></th>
                      <th className="whitespace-nowrap px-3 py-2.5 font-medium">Fund Pool / Batch</th>
                      <th className="whitespace-nowrap px-3 py-2.5 font-medium">Source Classification</th>
                      <th className="whitespace-nowrap px-3 py-2.5 font-medium">Origin Account</th>
                      <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">Original</th>
                      <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">Allocated</th>
                      <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">Moved (Own)</th>
                      <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">Remaining</th>
                      <th className="w-32 px-3 py-2.5 font-medium">Utilization</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {analysis.batches.map((batch) => (
                      <BatchRow
                        key={batch.id}
                        batch={batch}
                        accounts={accounts}
                        expanded={expandedBatchId === batch.id}
                        onToggle={() =>
                          setExpandedBatchId((prev) => (prev === batch.id ? null : batch.id))
                        }
                      />
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {/* TAB 2: Beneficiaries & Merchants with Allocated Source Breakdown */}
      {activeTab === 'beneficiaries' && (
        <Card>
          <CardHeader>
            <CardTitle>Payments to Beneficiaries &amp; Merchants by Estimated Fund Source</CardTitle>
            <CardDescription>
              Estimated Old Funds vs New Funds supporting payments to each person or merchant ({method === 'fifo' ? 'FIFO' : 'Proportional'} allocation). Internal transfers between own accounts are excluded.
            </CardDescription>
          </CardHeader>
          <CardContent className="p-0">
            {analysis.beneficiarySummaries.length === 0 ? (
              <div className="py-12 text-center text-sm text-muted-foreground">
                No outgoing external payments in the selected window.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-y border-border bg-secondary/50 text-muted-foreground">
                    <tr>
                      <th className="px-3 py-2.5 font-medium">Beneficiary / Merchant</th>
                      <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">Txns</th>
                      <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">Total Paid</th>
                      <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">From Old Funds</th>
                      <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">From New Funds</th>
                      <th className="px-3 py-2.5 font-medium">Allocated Source Batches</th>
                      <th className="w-10 px-3 py-2.5"></th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {analysis.beneficiarySummaries.map((b) => (
                      <tr key={b.key} className="hover:bg-secondary/30">
                        <td className="whitespace-nowrap px-3 py-2.5 font-medium text-foreground">
                          {b.beneficiaryName}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-muted-foreground">
                          {b.transactionCount}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono font-semibold tabular-nums text-foreground">
                          {formatINR(b.totalPaid)}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300">
                          {b.fromOldFunds > 0 ? formatINR(b.fromOldFunds) : '—'}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-primary">
                          {b.fromNewFunds > 0 ? formatINR(b.fromNewFunds) : '—'}
                        </td>
                        <td className="px-3 py-2.5 text-[11px] text-muted-foreground">
                          {b.sourceBreakdown.length === 0 ? (
                            <span className="text-amber-600 dark:text-amber-400">
                              Unfunded ({formatINR(b.unfundedShortfall)})
                            </span>
                          ) : (
                            <div className="flex flex-wrap gap-x-2 gap-y-0.5">
                              {b.sourceBreakdown.slice(0, 3).map((s) => (
                                <span key={s.batchId} className="whitespace-nowrap">
                                  <span className={s.origin === 'old' ? 'text-foreground' : 'text-primary'}>
                                    {s.batchLabel}
                                  </span>
                                  :{' '}
                                  <span className="font-mono tabular-nums">
                                    {formatINR(s.amount, false)}
                                  </span>
                                </span>
                              ))}
                              {b.sourceBreakdown.length > 3 && (
                                <span>+{b.sourceBreakdown.length - 3} more</span>
                              )}
                            </div>
                          )}
                        </td>
                        <td className="px-3 py-2.5 text-right">
                          <button
                            type="button"
                            onClick={() =>
                              onDrillDown(
                                b.entityId
                                  ? { entityId: b.entityId, direction: 'debit' }
                                  : { search: b.beneficiaryName, direction: 'debit' }
                              )
                            }
                            className="rounded p-1 text-muted-foreground hover:bg-secondary hover:text-foreground cursor-pointer"
                            title={`Open ${b.beneficiaryName} transactions`}
                            aria-label={`Open ${b.beneficiaryName} transactions`}
                          >
                            <ExternalLink className="h-3.5 w-3.5" />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {/* TAB 3: Chronological Fund Utilization Timeline */}
      {activeTab === 'timeline' && (
        <Card>
          <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <CardTitle>Chronological Fund Utilization Timeline</CardTitle>
              <CardDescription>
                Step-by-step ledger showing receipts, internal transfers, outgoing payments, and running Old vs New remaining balances
              </CardDescription>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative w-52">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  value={timelineSearch}
                  onChange={(e) => setTimelineSearch(e.target.value)}
                  placeholder="Search timeline..."
                  className="h-8 pl-8 text-xs"
                />
              </div>
              <SelectNative
                value={timelineFilter}
                onChange={(e) =>
                  setTimelineFilter(
                    e.target.value as 'all' | 'new_credit_batch' | 'outgoing_payment' | 'internal_transfer'
                  )
                }
                className="h-8 w-40 text-xs"
                aria-label="Filter timeline event types"
              >
                <option value="all">All Events</option>
                <option value="new_credit_batch">Receipts &amp; Opening</option>
                <option value="outgoing_payment">Outgoing Payments</option>
                <option value="internal_transfer">Internal Transfers</option>
              </SelectNative>
            </div>
          </CardHeader>
          <CardContent className="p-0">
            {filteredTimeline.length === 0 ? (
              <div className="py-12 text-center text-sm text-muted-foreground">
                No timeline events match the current filter.
              </div>
            ) : (
              <div className="max-h-[540px] overflow-auto">
                <table className="w-full text-left text-xs">
                  <thead className="sticky top-0 z-10 border-y border-border bg-secondary/95 text-muted-foreground backdrop-blur">
                    <tr>
                      <th className="whitespace-nowrap px-3 py-2.5 font-medium">Date</th>
                      <th className="whitespace-nowrap px-3 py-2.5 font-medium">Event / Account</th>
                      <th className="px-3 py-2.5 font-medium">Counterparty &amp; Classification</th>
                      <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">Amount</th>
                      <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">Est. Old / New Split</th>
                      <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">Old Rem</th>
                      <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">New Rem</th>
                      <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">Total Bal</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {filteredTimeline.map((ev) => {
                      const isInflow =
                        ev.eventType === 'opening_pool' ||
                        ev.eventType === 'new_credit_batch' ||
                        ev.eventType === 'internal_transfer_in';
                      const isTransfer =
                        ev.eventType === 'internal_transfer' ||
                        ev.eventType === 'internal_transfer_in';

                      return (
                        <tr key={ev.id} className="hover:bg-secondary/25">
                          <td className="whitespace-nowrap px-3 py-2.5 font-mono tabular-nums text-foreground">
                            {ev.date === 'Opening' ? 'Opening' : formatDateDisplay(ev.date)}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2.5">
                            <div
                              className={`font-medium ${
                                ev.eventType === 'new_credit_batch'
                                  ? 'text-emerald-600 dark:text-emerald-400'
                                  : isTransfer
                                    ? 'text-primary'
                                    : 'text-foreground'
                              }`}
                            >
                              {ev.eventType === 'opening_pool'
                                ? 'Opening Pool'
                                : ev.eventType === 'new_credit_batch'
                                  ? 'New Fund Batch'
                                  : ev.eventType === 'internal_transfer'
                                    ? 'Internal Transfer'
                                    : ev.eventType === 'internal_transfer_in'
                                      ? 'Transfer In'
                                      : 'Outgoing Payment'}
                            </div>
                            <div className="text-[11px] text-muted-foreground">{ev.accountName}</div>
                          </td>
                          <td className="max-w-xs px-3 py-2.5">
                            <div className="truncate font-medium text-foreground">
                              {ev.counterpartyOrTitle}
                            </div>
                            <div className="truncate text-[11px] text-muted-foreground">
                              {ev.classificationLabel} · {ev.description}
                            </div>
                          </td>
                          <td
                            className={`whitespace-nowrap px-3 py-2.5 text-right font-mono font-semibold tabular-nums ${
                              isInflow
                                ? 'text-emerald-600 dark:text-emerald-400'
                                : isTransfer
                                  ? 'text-primary'
                                  : 'text-foreground'
                            }`}
                          >
                            {isInflow ? '+' : isTransfer ? '' : '-'}
                            {formatINR(ev.amount)}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono text-[11px] tabular-nums">
                            {ev.eventType === 'opening_pool' ? (
                              <span className="text-muted-foreground">Old Pool Start</span>
                            ) : ev.eventType === 'new_credit_batch' ||
                              ev.eventType === 'internal_transfer_in' ? (
                              <span className="text-emerald-600 dark:text-emerald-400">
                                +New {formatINR(ev.amount, false)}
                              </span>
                            ) : (
                              <div className="space-y-0.5">
                                {ev.fromOldFunds > 0 && (
                                  <div className="text-foreground">
                                    Old: {formatINR(ev.fromOldFunds, false)}
                                  </div>
                                )}
                                {ev.fromNewFunds > 0 && (
                                  <div className="text-primary">
                                    New: {formatINR(ev.fromNewFunds, false)}
                                  </div>
                                )}
                                {ev.unfundedShortfall > 0 && (
                                  <div className="text-amber-600 dark:text-amber-400">
                                    Unfunded: {formatINR(ev.unfundedShortfall, false)}
                                  </div>
                                )}
                              </div>
                            )}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-muted-foreground">
                            {formatINR(ev.oldFundsRemainingAfter, false)}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-primary">
                            {formatINR(ev.newFundsRemainingAfter, false)}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono font-semibold tabular-nums text-foreground">
                            {formatINR(ev.totalBalanceAfter, false)}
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

      {/* TAB 4: Cross-Account Internal Transfer Movement */}
      {activeTab === 'transfers' && (
        <Card>
          <CardHeader>
            <div className="flex items-center gap-2">
              <ArrowLeftRight className="h-4 w-4 text-primary" />
              <CardTitle>Cross-Account Fund Movements (Internal Transfers)</CardTitle>
            </div>
            <CardDescription>
              Internal transfers between your own bank accounts carry their estimated Old/New source allocations to the destination account without counting as expenses or duplicating money.
            </CardDescription>
          </CardHeader>
          <CardContent className="p-0">
            {analysis.internalTransfers.length === 0 ? (
              <div className="py-12 text-center text-sm text-muted-foreground">
                No internal transfers detected in this scope.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-y border-border bg-secondary/50 text-muted-foreground">
                    <tr>
                      <th className="whitespace-nowrap px-3 py-2.5 font-medium">Date</th>
                      <th className="whitespace-nowrap px-3 py-2.5 font-medium">Route (From → To)</th>
                      <th className="whitespace-nowrap px-3 py-2.5 font-medium">Accounting Effect</th>
                      <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">Amount</th>
                      <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">Carried Old Funds</th>
                      <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">Carried New Funds</th>
                      <th className="px-3 py-2.5 font-medium">Source Batches Carried</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {analysis.internalTransfers.map((tr) => (
                      <tr key={tr.id} className="hover:bg-secondary/25">
                        <td className="whitespace-nowrap px-3 py-2.5 font-mono tabular-nums text-foreground">
                          {formatDateDisplay(tr.date)}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 font-medium text-foreground">
                          {tr.fromAccountName} → {tr.toAccountName}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-muted-foreground">
                          {tr.destinationInScope
                            ? 'Carried to destination (Not consumed)'
                            : 'Left selected account (Not an expense)'}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono font-semibold tabular-nums text-foreground">
                          {formatINR(tr.amount)}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-foreground">
                          {tr.fromOldFunds > 0 ? formatINR(tr.fromOldFunds) : '—'}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-primary">
                          {tr.fromNewFunds > 0 ? formatINR(tr.fromNewFunds) : '—'}
                        </td>
                        <td className="px-3 py-2.5 text-[11px] text-muted-foreground">
                          {tr.slices.map((s) => `${s.batchLabel}: ${formatINR(s.amount, false)}`).join(' · ') || '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {/* TAB 5: Bank Balance Reconciliation */}
      {activeTab === 'reconciliation' && (
        <Card>
          <CardHeader>
            <CardTitle>Fund Allocation vs Actual Bank Balance Reconciliation</CardTitle>
            <CardDescription>
              Verifies that Remaining Old Funds + Remaining New Funds match each account&apos;s actual ledger balance (and compares against the latest statement running balance when available).
            </CardDescription>
          </CardHeader>
          <CardContent className="p-0">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-y border-border bg-secondary/50 text-muted-foreground">
                  <tr>
                    <th className="whitespace-nowrap px-3 py-2.5 font-medium">Bank Account</th>
                    <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">Prev Available</th>
                    <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">New Credits</th>
                    <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">Transfers Net</th>
                    <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">External Outflows</th>
                    <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">Old Rem</th>
                    <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">New Rem</th>
                    <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">Calc. Remaining</th>
                    <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">Actual Balance</th>
                    <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {analysis.reconciliation.map((row) => {
                    const netTransfers = row.internalTransfersIn - row.internalTransfersOut;
                    return (
                      <tr key={row.accountId} className="hover:bg-secondary/25">
                        <td className="whitespace-nowrap px-3 py-2.5">
                          <div className="font-medium text-foreground">{row.customName}</div>
                          <div className="text-[11px] text-muted-foreground">
                            {row.bankName}
                            {row.latestStatementBalance !== undefined &&
                              ` · Stmt Bal: ${formatINR(row.latestStatementBalance, false)}`}
                          </div>
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums">
                          {formatINR(row.previouslyAvailable, false)}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-emerald-600 dark:text-emerald-400">
                          {formatINR(row.newExternalCredits, false)}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-primary">
                          {netTransfers === 0
                            ? '—'
                            : `${netTransfers > 0 ? '+' : ''}${formatINR(netTransfers, false)}`}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums">
                          {formatINR(row.externalOutflows, false)}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-muted-foreground">
                          {formatINR(row.oldFundsRemaining, false)}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-primary">
                          {formatINR(row.newFundsRemaining, false)}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono font-semibold tabular-nums text-foreground">
                          {formatINR(row.calculatedRemainingFunds)}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono font-semibold tabular-nums text-foreground">
                          {formatINR(row.actualLedgerBalance)}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-right">
                          {row.isReconciled ? (
                            <span className="font-medium text-emerald-600 dark:text-emerald-400">
                              Reconciled
                            </span>
                          ) : (
                            <span
                              className="font-mono font-medium text-amber-600 dark:text-amber-400"
                              title="Set an accurate Opening Balance in Bank Accounts if outflows exceeded tracked available funds"
                            >
                              Diff {formatINR(row.variance, false)}
                            </span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
}

function BatchRow({
  batch,
  accounts,
  expanded,
  onToggle,
}: {
  batch: FundBatch;
  accounts: BankAccount[];
  expanded: boolean;
  onToggle: () => void;
}) {
  const accountMap = useMemo(() => new Map(accounts.map((a) => [a.id, a])), [accounts]);
  const utilPct =
    batch.originalAmount > 0
      ? Math.min(100, (batch.utilizedAmount / batch.originalAmount) * 100)
      : 0;
  const remainingLocations = Object.entries(batch.remainingByAccount)
    .filter(([, amt]) => amt > 0.01)
    .map(([accId, amt]) => `${accountMap.get(accId)?.customName || accId}: ${formatINR(amt, false)}`);

  return (
    <>
      <tr onClick={onToggle} className="cursor-pointer transition-colors hover:bg-secondary/30">
        <td className="px-3 py-2.5 text-muted-foreground">
          {expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
        </td>
        <td className="px-3 py-2.5">
          <div className="flex items-center gap-2">
            <span
              className={`font-semibold ${
                batch.origin === 'old' ? 'text-slate-700 dark:text-slate-200' : 'text-foreground'
              }`}
            >
              {batch.label}
            </span>
          </div>
          <div className="mt-0.5 text-[11px] text-muted-foreground">
            {batch.origin === 'old' ? 'Old Funds' : 'New Funds'} ·{' '}
            {batch.date === 'Opening' ? 'Opening' : formatDateDisplay(batch.date)}
          </div>
        </td>
        <td className="whitespace-nowrap px-3 py-2.5">
          <div className="font-medium text-foreground">{batch.sourceClassificationLabel}</div>
          <div className="max-w-[200px] truncate text-[11px] text-muted-foreground">
            {batch.senderOrDescription}
          </div>
        </td>
        <td className="whitespace-nowrap px-3 py-2.5 text-muted-foreground">
          {batch.originAccountName}
        </td>
        <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono font-medium tabular-nums text-foreground">
          {formatINR(batch.originalAmount)}
        </td>
        <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-foreground">
          {batch.utilizedAmount > 0 ? formatINR(batch.utilizedAmount) : '—'}
        </td>
        <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-primary">
          {batch.transferredInternallyAmount > 0
            ? formatINR(batch.transferredInternallyAmount)
            : '—'}
        </td>
        <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
          {formatINR(batch.remainingAmount)}
        </td>
        <td className="px-3 py-2.5">
          <div className="flex items-center gap-2">
            <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-secondary">
              <div
                className={
                  batch.origin === 'old'
                    ? 'h-full bg-slate-600 dark:bg-slate-400'
                    : 'h-full bg-primary'
                }
                style={{ width: `${utilPct}%` }}
              />
            </div>
            <span className="w-9 text-right font-mono text-[10px] tabular-nums text-muted-foreground">
              {utilPct.toFixed(0)}%
            </span>
          </div>
        </td>
      </tr>

      {expanded && (
        <tr className="bg-secondary/15">
          <td colSpan={9} className="px-6 py-3">
            <div className="space-y-2.5">
              {remainingLocations.length > 0 && (
                <div className="text-[11px] text-muted-foreground">
                  <strong className="text-foreground">Currently held in:</strong>{' '}
                  {remainingLocations.join(' · ')}
                </div>
              )}

              {batch.usages.length === 0 ? (
                <div className="text-xs text-muted-foreground">
                  100% of this batch remains unallocated.
                </div>
              ) : (
                <div className="overflow-x-auto rounded border border-border bg-card">
                  <table className="w-full text-left text-[11px]">
                    <thead className="border-b border-border bg-secondary/40 text-muted-foreground">
                      <tr>
                        <th className="px-2.5 py-1.5 font-medium">Date</th>
                        <th className="px-2.5 py-1.5 font-medium">Account</th>
                        <th className="px-2.5 py-1.5 font-medium">Allocated To</th>
                        <th className="px-2.5 py-1.5 font-medium">Classification</th>
                        <th className="px-2.5 py-1.5 text-right font-medium">Est. Amount From Batch</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                      {batch.usages.map((u, idx) => (
                        <tr key={`${u.txId}_${idx}`}>
                          <td className="whitespace-nowrap px-2.5 py-1.5 font-mono tabular-nums">
                            {formatDateDisplay(u.date)}
                          </td>
                          <td className="whitespace-nowrap px-2.5 py-1.5 text-muted-foreground">
                            {u.accountName}
                          </td>
                          <td className="px-2.5 py-1.5 font-medium text-foreground">
                            {u.beneficiary}
                            <span className="ml-1.5 font-normal text-muted-foreground">
                              {u.description}
                            </span>
                          </td>
                          <td className="whitespace-nowrap px-2.5 py-1.5 text-muted-foreground">
                            {u.classificationLabel}
                          </td>
                          <td className="whitespace-nowrap px-2.5 py-1.5 text-right font-mono font-medium tabular-nums text-foreground">
                            {formatINR(u.amountAllocated)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </td>
        </tr>
      )}
    </>
  );
}
