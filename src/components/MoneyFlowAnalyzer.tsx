import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeftRight,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  HandCoins,
  Info,
  RotateCcw,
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
  Category,
  Entity,
  FinancialClassification,
  FundAllocationMethod,
  LoanRecord,
  LoanRepayment,
  Transaction,
  TransactionFilterState,
  TransactionType,
} from '../types/finance';
import {
  applyFundFlowViewFilters,
  computeFundUtilization,
  loadFundAllocationMethod,
  saveFundAllocationMethod,
  type FundBatch,
  type FundUtilizationDestinationId,
  type PersonLendingFlowSummary,
} from '../lib/engine/fundUtilizationEngine';
import {
  getClassificationMeta,
  getEffectiveClassification,
  isInternalTransferTx,
} from '../lib/engine/accountingEngine';
import { formatCompactINR, formatDateDisplay, formatINR } from '../lib/utils';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './ui/card';
import { Button } from './ui/button';
import { Input, SelectNative } from './ui/input';

interface MoneyFlowAnalyzerProps {
  accounts: BankAccount[];
  transactions: Transaction[];
  categories?: Category[];
  entities: Entity[];
  loans?: LoanRecord[];
  loanRepayments?: LoanRepayment[];
  selectedAccountId: string;
  onDrillDown: (partial: Partial<TransactionFilterState>) => void;
}

type DetailTab =
  | 'batches'
  | 'destinations'
  | 'lending'
  | 'beneficiaries'
  | 'timeline'
  | 'transfers'
  | 'reconciliation';
type WindowMode = 'full_history' | 'from_credit' | 'date_range';

const TRANSACTION_TYPE_OPTIONS: Array<{ value: TransactionType | 'all'; label: string }> = [
  { value: 'all', label: 'All Txn Types' },
  { value: 'UPI', label: 'UPI' },
  { value: 'IMPS', label: 'IMPS' },
  { value: 'NEFT', label: 'NEFT' },
  { value: 'RTGS', label: 'RTGS' },
  { value: 'CARD', label: 'Card' },
  { value: 'ATM', label: 'ATM' },
  { value: 'AUTO_DEBIT', label: 'Auto Debit / ECS' },
  { value: 'CHEQUE', label: 'Cheque' },
  { value: 'CASH', label: 'Cash' },
  { value: 'INTEREST', label: 'Bank Interest' },
  { value: 'CHARGES', label: 'Bank Charges' },
  { value: 'OTHER', label: 'Other' },
];

function destinationToDrilldownClassification(
  id: FundUtilizationDestinationId
): FinancialClassification | 'all' {
  switch (id) {
    case 'personal_expenses':
      return 'actual_expense';
    case 'credit_card_bill_payments':
      return 'credit_card_bill_payment';
    case 'money_lent':
      return 'money_lent';
    case 'investments':
      return 'investment';
    case 'loan_repayments':
      return 'personal_loan_emi';
    case 'internal_transfers':
      return 'internal_transfer';
    case 'cash_withdrawals':
      return 'cash_withdrawal';
    case 'unclassified_outflow':
      return 'unclassified';
    default:
      return 'all';
  }
}

export function MoneyFlowAnalyzer({
  accounts,
  transactions,
  categories = [],
  entities,
  loans = [],
  loanRepayments = [],
  selectedAccountId,
  onDrillDown,
}: MoneyFlowAnalyzerProps) {
  const [method, setMethod] = useState<FundAllocationMethod>(() => loadFundAllocationMethod());
  const [windowMode, setWindowMode] = useState<WindowMode>('full_history');
  const [localAccountId, setLocalAccountId] = useState<string>(selectedAccountId);
  const [anchorTxId, setAnchorTxId] = useState<string>('');
  const [dateFrom, setDateFrom] = useState<string>('');
  const [dateTo, setDateTo] = useState<string>('');
  const [txTypeFilter, setTxTypeFilter] = useState<TransactionType | 'all'>('all');
  const [personFilter, setPersonFilter] = useState<string>('all');
  const [categoryFilter, setCategoryFilter] = useState<string>('all');

  const [activeTab, setActiveTab] = useState<DetailTab>('batches');
  const [expandedBatchId, setExpandedBatchId] = useState<string | null>(null);
  const [expandedPersonKey, setExpandedPersonKey] = useState<string | null>(null);
  const [expandedReconAccountId, setExpandedReconAccountId] = useState<string | null>(null);
  const [timelineFilter, setTimelineFilter] = useState<
    'all' | 'new_credit_batch' | 'outgoing_payment' | 'internal_transfer'
  >('all');
  const [timelineSearch, setTimelineSearch] = useState('');

  // Keep local bank account selector synced if the user switches the global header account selector
  useEffect(() => {
    setLocalAccountId(selectedAccountId);
  }, [selectedAccountId]);

  const handleChangeMethod = (next: FundAllocationMethod) => {
    setMethod(next);
    saveFundAllocationMethod(next);
  };

  // List of external incoming credits available as optional anchor receipts
  const candidateIncomingCredits = useMemo(() => {
    return transactions
      .filter(
        (tx) =>
          (localAccountId === 'all' || tx.accountId === localAccountId) &&
          !isInternalTransferTx(tx) &&
          tx.credit > 0
      )
      .sort((a, b) => b.date.localeCompare(a.date) || b.credit - a.credit);
  }, [transactions, localAccountId]);

  const effectiveAnchorTxId =
    windowMode === 'from_credit'
      ? anchorTxId || candidateIncomingCredits[0]?.id || undefined
      : undefined;
  const effectiveDateFrom =
    windowMode === 'date_range' && dateFrom ? dateFrom : undefined;
  const effectiveDateTo =
    windowMode === 'date_range' && dateTo ? dateTo : undefined;

  const analysis = useMemo(
    () =>
      computeFundUtilization({
        accounts,
        transactions,
        entities,
        loans,
        loanRepayments,
        method,
        selectedAccountId: localAccountId,
        dateFrom: effectiveDateFrom,
        dateTo: effectiveDateTo,
        anchorTxId: effectiveAnchorTxId,
      }),
    [
      accounts,
      transactions,
      entities,
      loans,
      loanRepayments,
      method,
      localAccountId,
      effectiveDateFrom,
      effectiveDateTo,
      effectiveAnchorTxId,
    ]
  );

  // Build Person / Counterparty filter options from beneficiaries + lending records + entities
  const personOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const ent of entities) {
      map.set(`ent:${ent.id}`, `${ent.name} (${ent.entityType === 'person' ? 'Person' : 'Merchant'})`);
    }
    for (const b of analysis.beneficiarySummaries) {
      if (!map.has(b.key)) {
        map.set(b.key, b.beneficiaryName);
      }
    }
    for (const p of analysis.lendingIntegration.persons) {
      if (!map.has(p.key)) {
        map.set(p.key, `${p.borrowerName} (Borrower)`);
      }
    }
    return Array.from(map.entries())
      .map(([value, label]) => ({ value, label }))
      .sort((a, b) => a.label.localeCompare(b.label));
  }, [entities, analysis.beneficiarySummaries, analysis.lendingIntegration.persons]);

  const filteredView = useMemo(
    () =>
      applyFundFlowViewFilters(analysis, {
        transactionType: txTypeFilter,
        personKey: personFilter,
        categoryId: categoryFilter,
      }),
    [analysis, txTypeFilter, personFilter, categoryFilter]
  );

  const hasAnyActiveFilter =
    windowMode !== 'full_history' ||
    localAccountId !== selectedAccountId ||
    txTypeFilter !== 'all' ||
    personFilter !== 'all' ||
    categoryFilter !== 'all';

  const handleResetFilters = () => {
    setWindowMode('full_history');
    setDateFrom('');
    setDateTo('');
    setAnchorTxId('');
    setLocalAccountId(selectedAccountId);
    setTxTypeFilter('all');
    setPersonFilter('all');
    setCategoryFilter('all');
  };

  const { metrics, pipeline, unresolvedSummary, lendingIntegration } = analysis;

  // Chart 1: Old vs New Batch Utilization Breakdown
  const batchChartData = useMemo(() => {
    const activeBatches = filteredView.batches;
    const oldBatchTotalOriginal = activeBatches
      .filter((b) => b.origin === 'old')
      .reduce((s, b) => s + b.originalAmount, 0);
    const oldBatchUtilized = activeBatches
      .filter((b) => b.origin === 'old')
      .reduce((s, b) => s + b.utilizedAmount, 0);
    const oldBatchRemaining = activeBatches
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

    const newBatches = activeBatches.filter((b) => b.origin === 'new');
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
  }, [filteredView.batches]);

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
    return filteredView.timeline.filter((ev) => {
      if (
        timelineFilter === 'new_credit_batch' &&
        ev.eventType !== 'new_credit_batch' &&
        ev.eventType !== 'opening_pool'
      ) {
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
        const hay =
          `${ev.counterpartyOrTitle} ${ev.description} ${ev.accountName} ${ev.classificationLabel} ${ev.referenceNo || ''} ${ev.date}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [filteredView.timeline, timelineFilter, timelineSearch]);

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
          Import bank statements or add an account with an opening balance to analyze Money Flow &amp; Fund Utilization.
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="space-y-6">
      {/* Header & Allocation Methodology Switcher */}
      <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <h2 className="font-display text-lg font-semibold text-foreground">
            Money Flow &amp; Fund Utilization
          </h2>
          <p className="mt-0.5 text-sm text-muted-foreground">
            Track Old Funds vs New Fund batches, estimated utilization across expenses, lending, investments, and statement balance reconciliation.
          </p>
        </div>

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
              FIFO (Default)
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

      {/* Unified Filter Bar (Date Range, Account, Transaction Type, Person, Category) */}
      <Card>
        <CardContent className="space-y-3 p-4">
          <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-medium text-muted-foreground">Window:</span>
              <div className="inline-flex rounded-md border border-border bg-secondary/40 p-0.5 text-xs">
                {(
                  [
                    { id: 'full_history', label: 'Opening Balance' },
                    { id: 'date_range', label: 'Date Range' },
                    { id: 'from_credit', label: 'From Incoming Credit' },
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

              {windowMode === 'date_range' && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <Input
                    type="date"
                    value={dateFrom}
                    onChange={(e) => setDateFrom(e.target.value)}
                    className="h-8 w-36 text-xs"
                    aria-label="Start date"
                  />
                  <span className="text-xs text-muted-foreground">to</span>
                  <Input
                    type="date"
                    value={dateTo}
                    onChange={(e) => setDateTo(e.target.value)}
                    className="h-8 w-36 text-xs"
                    aria-label="End date"
                  />
                </div>
              )}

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
            </div>

            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
              <span
                className={
                  metrics.isFullyReconciled
                    ? 'font-medium text-emerald-600 dark:text-emerald-400'
                    : 'font-medium text-amber-600 dark:text-amber-400'
                }
              >
                {metrics.isFullyReconciled
                  ? 'Ledger Reconciled'
                  : metrics.statementReconciliationStatus === 'mismatch'
                    ? 'Statement Mismatch Detected'
                    : `Unfunded / Variance: ${formatINR(Math.abs(metrics.reconciliationVariance || metrics.unfundedShortfall), false)}`}
              </span>
              {hasAnyActiveFilter && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={handleResetFilters}
                  className="h-7 px-2 text-xs"
                >
                  <RotateCcw className="h-3 w-3" />
                  Reset
                </Button>
              )}
            </div>
          </div>

          {/* Filter Dropdowns: Account, Transaction Type, Person, Category */}
          <div className="grid grid-cols-1 gap-2 border-t border-border pt-3 sm:grid-cols-2 lg:grid-cols-4">
            <SelectNative
              value={localAccountId}
              onChange={(e) => setLocalAccountId(e.target.value)}
              className="h-8 text-xs"
              aria-label="Filter by bank account"
            >
              <option value="all">All Bank Accounts ({accounts.length})</option>
              {accounts.map((acc) => (
                <option key={acc.id} value={acc.id}>
                  {acc.customName} ({acc.bankName})
                </option>
              ))}
            </SelectNative>

            <SelectNative
              value={txTypeFilter}
              onChange={(e) => setTxTypeFilter(e.target.value as TransactionType | 'all')}
              className="h-8 text-xs"
              aria-label="Filter by transaction type"
            >
              {TRANSACTION_TYPE_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </SelectNative>

            <SelectNative
              value={personFilter}
              onChange={(e) => setPersonFilter(e.target.value)}
              className="h-8 text-xs"
              aria-label="Filter by person or merchant"
            >
              <option value="all">All People &amp; Merchants</option>
              {personOptions.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </SelectNative>

            <SelectNative
              value={categoryFilter}
              onChange={(e) => setCategoryFilter(e.target.value)}
              className="h-8 text-xs"
              aria-label="Filter by category"
            >
              <option value="all">All Categories</option>
              <option value="uncategorized">Uncategorized Only</option>
              {categories.map((cat) => (
                <option key={cat.id} value={cat.id}>
                  {cat.name}
                </option>
              ))}
            </SelectNative>
          </div>

          {filteredView.isFiltered && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-border bg-secondary/35 px-3 py-2 text-xs">
              <span className="text-muted-foreground">
                <strong className="text-foreground">View Filter Active:</strong> Showing{' '}
                <span className="font-mono text-foreground">{filteredView.matchingOutflowCount}</span>{' '}
                matching outflow{filteredView.matchingOutflowCount === 1 ? '' : 's'} totaling{' '}
                <span className="font-mono font-semibold text-foreground">
                  {formatINR(filteredView.matchingOutflowAmount, false)}
                </span>{' '}
                (Est. Old: {formatINR(filteredView.matchingFromOldFunds, false)} · Est. New:{' '}
                {formatINR(filteredView.matchingFromNewFunds, false)}). Full-account bank balances remain unchanged so FIFO/Proportional reconciliation stays exact.
              </span>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Transparent Accounting Allocation Estimate Disclosure */}
      <div className="flex items-start gap-2.5 rounded-md border border-border bg-secondary/30 px-3.5 py-2.5 text-xs text-muted-foreground">
        <Info className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
        <p className="leading-relaxed">
          <strong className="text-foreground">Accounting Allocation Estimate:</strong>{' '}
          {analysis.methodologyNote} Opening balances, family contributions, principal recoveries, borrowings, and internal transfers are never misclassified as earned income, and lending/investments/transfers are never misclassified as expenses.
        </p>
      </div>

      {/* 4-Stage Visual Money Flow Pipeline: Money Received -> Fund Allocation -> Money Used -> Remaining Balance */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle>Money Flow Pipeline</CardTitle>
          <CardDescription>
            Money Received → Accounting Allocation ({method === 'fifo' ? 'FIFO Estimate' : 'Proportional Estimate'}) → Money Used → Remaining Balance
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-11 lg:items-stretch">
            {/* Stage 1: Money Received */}
            <div className="flex flex-col justify-between rounded-lg border border-border bg-secondary/20 p-4 lg:col-span-3">
              <div>
                <div className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                  1. Money Received &amp; Pool
                </div>
                <div className="mt-1 font-mono text-xl font-semibold tabular-nums text-foreground">
                  {formatINR(pipeline.moneyReceived.totalPoolAvailable, false)}
                </div>
                <div className="mt-3 space-y-1.5 border-t border-border pt-2.5 text-xs">
                  {analysis.sourceBreakdown.map((src) => (
                    <div key={src.id} className="flex items-center justify-between gap-2">
                      <span
                        className={`truncate ${
                          src.isUnresolved
                            ? 'font-medium text-amber-600 dark:text-amber-400'
                            : 'text-muted-foreground'
                        }`}
                        title={src.note}
                      >
                        {src.label}
                      </span>
                      <span className="shrink-0 font-mono tabular-nums text-foreground">
                        {formatINR(src.originalAmount, false)}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
              <div className="mt-3 border-t border-border pt-2 text-[11px] text-muted-foreground">
                Old Pool: {formatCompactINR(pipeline.moneyReceived.openingOldFunds)} · New Inflows:{' '}
                {formatCompactINR(pipeline.moneyReceived.newExternalInflows)}
              </div>
            </div>

            <div className="hidden items-center justify-center lg:flex">
              <ArrowRight className="h-4 w-4 text-muted-foreground" />
            </div>

            {/* Stage 2: Fund Allocation */}
            <div className="flex flex-col justify-between rounded-lg border border-border bg-secondary/20 p-4 lg:col-span-2">
              <div>
                <div className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                  2. Fund Allocation
                </div>
                <div className="mt-1 font-mono text-xl font-semibold tabular-nums text-foreground">
                  {formatINR(pipeline.fundAllocation.totalAllocatedOutflows, false)}
                </div>
                <div className="mt-0.5 text-[11px] text-muted-foreground">
                  {method === 'fifo' ? 'FIFO Estimate' : 'Proportional Estimate'}
                </div>
                <div className="mt-3 space-y-1.5 border-t border-border pt-2.5 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-muted-foreground">Est. From Old Funds</span>
                    <span className="font-mono tabular-nums text-foreground">
                      {formatINR(pipeline.fundAllocation.oldFundsAllocated, false)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-muted-foreground">Est. From New Funds</span>
                    <span className="font-mono tabular-nums text-primary">
                      {formatINR(pipeline.fundAllocation.newFundsAllocated, false)}
                    </span>
                  </div>
                  {pipeline.fundAllocation.internalTransfersCarried > 0 && (
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-muted-foreground">Carried (Own A/C)</span>
                      <span className="font-mono tabular-nums text-foreground">
                        {formatINR(pipeline.fundAllocation.internalTransfersCarried, false)}
                      </span>
                    </div>
                  )}
                  {pipeline.fundAllocation.unfundedShortfall > 0 && (
                    <div className="flex items-center justify-between gap-2 text-amber-600 dark:text-amber-400">
                      <span className="font-medium">Unfunded Shortfall</span>
                      <span className="font-mono font-medium tabular-nums">
                        {formatINR(pipeline.fundAllocation.unfundedShortfall, false)}
                      </span>
                    </div>
                  )}
                </div>
              </div>
              <div className="mt-3 border-t border-border pt-2 text-[11px] text-muted-foreground">
                Fungible estimate · Zero double-counting
              </div>
            </div>

            <div className="hidden items-center justify-center lg:flex">
              <ArrowRight className="h-4 w-4 text-muted-foreground" />
            </div>

            {/* Stage 3: Money Used */}
            <div className="flex flex-col justify-between rounded-lg border border-border bg-secondary/20 p-4 lg:col-span-2">
              <div>
                <div className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                  3. Money Used
                </div>
                <div className="mt-1 font-mono text-xl font-semibold tabular-nums text-foreground">
                  {formatINR(
                    pipeline.moneyUsed.totalExternalOutflows +
                      pipeline.moneyUsed.internalTransfersLeavingScope,
                    false
                  )}
                </div>
                <div className="mt-3 space-y-1.5 border-t border-border pt-2.5 text-xs">
                  {analysis.utilizationBreakdown
                    .filter((d) => d.id !== 'internal_transfers' || pipeline.moneyUsed.internalTransfersLeavingScope > 0)
                    .map((dest) => (
                      <div key={dest.id} className="flex items-center justify-between gap-2">
                        <span
                          className={`truncate ${
                            dest.isUnresolved
                              ? 'font-medium text-amber-600 dark:text-amber-400'
                              : 'text-muted-foreground'
                          }`}
                          title={dest.note}
                        >
                          {dest.label}
                        </span>
                        <span className="shrink-0 font-mono tabular-nums text-foreground">
                          {formatINR(dest.totalAmount, false)}
                        </span>
                      </div>
                    ))}
                </div>
              </div>
              <div className="mt-3 border-t border-border pt-2 text-[11px] text-muted-foreground">
                Expenses, lending &amp; investments separated
              </div>
            </div>

            <div className="hidden items-center justify-center lg:flex">
              <ArrowRight className="h-4 w-4 text-muted-foreground" />
            </div>

            {/* Stage 4: Remaining Balance */}
            <div className="flex flex-col justify-between rounded-lg border border-border bg-secondary/20 p-4 lg:col-span-2">
              <div>
                <div className="flex items-center justify-between gap-1">
                  <span className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                    4. Remaining Balance
                  </span>
                  {metrics.isFullyReconciled ? (
                    <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                  ) : (
                    <AlertTriangle className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400" />
                  )}
                </div>
                <div className="mt-1 font-mono text-xl font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
                  {formatINR(pipeline.remainingBalance.allocatedRemainingTotal, false)}
                </div>
                <div className="mt-3 space-y-1.5 border-t border-border pt-2.5 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-muted-foreground">Old Funds Left</span>
                    <span className="font-mono tabular-nums text-foreground">
                      {formatINR(pipeline.remainingBalance.oldFundsRemaining, false)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-muted-foreground">New Funds Left</span>
                    <span className="font-mono tabular-nums text-primary">
                      {formatINR(pipeline.remainingBalance.newFundsRemaining, false)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-muted-foreground">Expected Ledger</span>
                    <span className="font-mono tabular-nums text-foreground">
                      {formatINR(pipeline.remainingBalance.expectedLedgerBalance, false)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-muted-foreground">Statement Bal</span>
                    <span className="font-mono tabular-nums text-muted-foreground">
                      {pipeline.remainingBalance.actualStatementBalance !== null
                        ? formatINR(pipeline.remainingBalance.actualStatementBalance, false)
                        : 'Unavailable'}
                    </span>
                  </div>
                </div>
              </div>
              <div className="mt-3 border-t border-border pt-2 text-[11px] text-muted-foreground">
                {pipeline.remainingBalance.statementStatus === 'reconciled'
                  ? 'Matches printed statement balance'
                  : pipeline.remainingBalance.statementStatus === 'mismatch'
                    ? `Diff: ${formatINR(pipeline.remainingBalance.statementDifference || 0, false)} (see Reconciliation)`
                    : 'No printed statement balance available'}
              </div>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Separate Unresolved & Unallocated Movements Notice (Shown only when issues exist) */}
      {(unresolvedSummary.items.length > 0 || unresolvedSummary.unfundedShortfall > 0) && (
        <Card className="border-amber-500/35">
          <CardHeader className="flex flex-col gap-2 border-b border-border pb-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 text-amber-600 dark:text-amber-400" />
              <div>
                <CardTitle className="text-sm">
                  Unresolved &amp; Unallocated Movements ({unresolvedSummary.items.length})
                </CardTitle>
                <CardDescription className="text-xs">
                  Shown separately without fabricating missing fund sources or destinations
                </CardDescription>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-3 font-mono text-xs tabular-nums">
              {unresolvedSummary.unclassifiedInflowCount > 0 && (
                <span>
                  Unclassified In: {formatINR(unresolvedSummary.unclassifiedInflowAmount, false)} (
                  {unresolvedSummary.unclassifiedInflowCount})
                </span>
              )}
              {unresolvedSummary.unclassifiedOutflowCount > 0 && (
                <span>
                  Unclassified Out: {formatINR(unresolvedSummary.unclassifiedOutflowAmount, false)} (
                  {unresolvedSummary.unclassifiedOutflowCount})
                </span>
              )}
              {unresolvedSummary.unfundedShortfall > 0 && (
                <span className="font-semibold text-amber-600 dark:text-amber-400">
                  Shortfall: {formatINR(unresolvedSummary.unfundedShortfall, false)}
                </span>
              )}
            </div>
          </CardHeader>
          <CardContent className="divide-y divide-border p-0">
            {unresolvedSummary.items.slice(0, 6).map((item) => (
              <div
                key={item.id}
                className="flex flex-col gap-1 px-4 py-2.5 text-xs sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0">
                  <div className="font-medium text-foreground">
                    {item.title}{' '}
                    <span className="font-normal text-muted-foreground">
                      · {item.accountName}
                      {item.date ? ` · ${formatDateDisplay(item.date)}` : ''}
                    </span>
                  </div>
                  <div className="text-[11px] text-muted-foreground">{item.explanation}</div>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <span className="font-mono font-semibold tabular-nums text-amber-600 dark:text-amber-400">
                    {formatINR(item.amount, false)}
                  </span>
                  {(item.kind === 'unclassified_inflow' || item.kind === 'unclassified_outflow') && (
                    <button
                      type="button"
                      onClick={() =>
                        onDrillDown({
                          classification: 'unclassified',
                          accountId: item.accountId,
                        })
                      }
                      className="text-[11px] font-medium text-primary hover:underline cursor-pointer"
                    >
                      Classify
                    </button>
                  )}
                </div>
              </div>
            ))}
            {unresolvedSummary.items.length > 6 && (
              <div className="px-4 py-2 text-[11px] text-muted-foreground">
                +{unresolvedSummary.items.length - 6} additional unresolved items — inspect the Reconciliation tab for full audit details.
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {/* Visual Utilization Bars + Dual Charts */}
      <div className="grid grid-cols-1 gap-6 xl:grid-cols-12">
        <Card className="xl:col-span-6">
          <CardHeader>
            <CardTitle>Old Funds vs New Fund Batches Utilization</CardTitle>
            <CardDescription>
              Estimated allocated vs remaining unallocated balance per source pool ({method === 'fifo' ? 'FIFO' : 'Proportional'})
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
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
                    className="h-full bg-slate-600 transition-all dark:bg-slate-400"
                    style={{ width: `${oldUtilPct}%` }}
                  />
                </div>
                <div className="flex justify-between font-mono text-[11px] tabular-nums text-muted-foreground">
                  <span>Est. Used: {formatINR(metrics.oldFundsUtilized, false)}</span>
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
                    className="h-full bg-emerald-600 transition-all dark:bg-emerald-400"
                    style={{ width: `${newUtilPct}%` }}
                  />
                </div>
                <div className="flex justify-between font-mono text-[11px] tabular-nums text-muted-foreground">
                  <span>Est. Used: {formatINR(metrics.newFundsUtilized, false)}</span>
                  <span>Received: {formatINR(metrics.newFundsReceived, false)}</span>
                </div>
              </div>
            </div>

            <div className="h-60">
              {batchChartData.length === 0 ? (
                <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
                  No fund batches available in the selected filter.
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
                    <Bar dataKey="utilized" name="Allocated / Utilized (Est.)" stackId="a" fill="#475569" />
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
                    name="Old Funds Remaining (Est.)"
                    stackId="bal"
                    stroke="#64748b"
                    fill="#64748b"
                    fillOpacity={0.35}
                  />
                  <Area
                    type="monotone"
                    dataKey="newRemaining"
                    name="New Funds Remaining (Est.)"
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
            { id: 'batches', label: `Fund Batches (${filteredView.batches.length})` },
            {
              id: 'destinations',
              label: `Utilization Uses (${filteredView.utilizationBreakdown.length})`,
            },
            {
              id: 'lending',
              label: `Lending & Recovery (${filteredView.lendingPersons.length})`,
            },
            {
              id: 'beneficiaries',
              label: `Beneficiaries (${filteredView.beneficiarySummaries.length})`,
            },
            { id: 'timeline', label: `Timeline (${filteredView.timeline.length})` },
            { id: 'transfers', label: `Internal Transfers (${analysis.internalTransfers.length})` },
            { id: 'reconciliation', label: `Reconciliation (${analysis.reconciliation.length})` },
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

      {/* TAB 1: Fund Batches */}
      {activeTab === 'batches' && (
        <Card>
          <CardHeader>
            <CardTitle>Fund Batches (Opening Pool &amp; Incoming Sources)</CardTitle>
            <CardDescription>
              Opening balances, family contributions, principal recoveries, interest credits, borrowings, and investment redemptions are maintained as separate batches. Click any batch to inspect estimated utilization destinations and transaction references.
            </CardDescription>
          </CardHeader>
          <CardContent className="p-0">
            {filteredView.batches.length === 0 ? (
              <div className="py-12 text-center text-sm text-muted-foreground">
                No fund batches match the selected filters.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-y border-border bg-secondary/50 text-muted-foreground">
                    <tr>
                      <th className="w-8 px-3 py-2.5"></th>
                      <th className="whitespace-nowrap px-3 py-2.5 font-medium">Fund Pool / Batch</th>
                      <th className="whitespace-nowrap px-3 py-2.5 font-medium">Source Classification</th>
                      <th className="whitespace-nowrap px-3 py-2.5 font-medium">Origin Account &amp; Ref</th>
                      <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">Original</th>
                      <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">Allocated (Est.)</th>
                      <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">Moved (Own)</th>
                      <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">Remaining</th>
                      <th className="w-32 px-3 py-2.5 font-medium">Utilization</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {filteredView.batches.map((batch) => (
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

      {/* TAB 2: Fund Utilization Destinations */}
      {activeTab === 'destinations' && (
        <Card>
          <CardHeader>
            <CardTitle>Fund Utilization by Destination</CardTitle>
            <CardDescription>
              How funds were subsequently used across personal expenses, lending, investments, loan repayments, credit card bills, internal transfers, and unresolved movements ({method === 'fifo' ? 'FIFO' : 'Proportional'} estimate).
            </CardDescription>
          </CardHeader>
          <CardContent className="p-0">
            {filteredView.utilizationBreakdown.length === 0 ? (
              <div className="py-12 text-center text-sm text-muted-foreground">
                No fund outflows match the current filters.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-y border-border bg-secondary/50 text-muted-foreground">
                    <tr>
                      <th className="px-3 py-2.5 font-medium">Utilization Destination</th>
                      <th className="whitespace-nowrap px-3 py-2.5 font-medium">Accounting Treatment</th>
                      <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">Txns</th>
                      <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">Total Amount</th>
                      <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">Est. Old Funds</th>
                      <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">Est. New Funds</th>
                      <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">Unfunded</th>
                      <th className="w-10 px-3 py-2.5"></th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {filteredView.utilizationBreakdown.map((dest) => (
                      <tr key={dest.id} className="hover:bg-secondary/25">
                        <td className="px-3 py-2.5">
                          <div
                            className={`font-medium ${
                              dest.isUnresolved
                                ? 'text-amber-600 dark:text-amber-400'
                                : 'text-foreground'
                            }`}
                          >
                            {dest.label}
                          </div>
                          <div className="text-[11px] text-muted-foreground">{dest.note}</div>
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-muted-foreground">
                          {dest.isUnresolved
                            ? 'Unresolved · Review Required'
                            : dest.isExpense
                              ? 'Personal Expense'
                              : 'Non-Expense Movement'}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-muted-foreground">
                          {dest.transactionCount}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono font-semibold tabular-nums text-foreground">
                          {formatINR(dest.totalAmount)}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-muted-foreground">
                          {dest.fromOldFunds > 0 ? formatINR(dest.fromOldFunds) : '—'}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-primary">
                          {dest.fromNewFunds > 0 ? formatINR(dest.fromNewFunds) : '—'}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-amber-600 dark:text-amber-400">
                          {dest.unfundedShortfall > 0 ? formatINR(dest.unfundedShortfall) : '—'}
                        </td>
                        <td className="px-3 py-2.5 text-right">
                          <button
                            type="button"
                            onClick={() =>
                              onDrillDown({
                                classification: destinationToDrilldownClassification(dest.id),
                                accountId: localAccountId,
                                dateFrom: effectiveDateFrom || '',
                                dateTo: effectiveDateTo || '',
                              })
                            }
                            className="rounded p-1 text-muted-foreground hover:bg-secondary hover:text-foreground cursor-pointer"
                            title={`Inspect ${dest.label} transactions`}
                            aria-label={`Inspect ${dest.label} transactions`}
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

      {/* TAB 3: Integrated Person-Wise Lending & Recovery */}
      {activeTab === 'lending' && (
        <div className="space-y-4">
          <div className="grid grid-cols-2 divide-y divide-border overflow-hidden rounded-lg border border-border bg-card lg:grid-cols-4 lg:divide-x lg:divide-y-0">
            <div className="p-4">
              <div className="text-xs font-medium text-muted-foreground">Total Money Lent</div>
              <div className="mt-1 font-mono text-lg font-semibold tabular-nums text-foreground">
                {formatINR(lendingIntegration.totalLent, false)}
              </div>
              <div className="mt-0.5 text-[11px] text-muted-foreground">
                Receivable asset · Not an expense
              </div>
            </div>
            <div className="p-4">
              <div className="text-xs font-medium text-muted-foreground">Principal Recovered</div>
              <div className="mt-1 font-mono text-lg font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
                {formatINR(lendingIntegration.principalRecovered, false)}
              </div>
              <div className="mt-0.5 text-[11px] text-muted-foreground">
                Capital returned · Not income
              </div>
            </div>
            <div className="p-4">
              <div className="text-xs font-medium text-muted-foreground">Outstanding Receivables</div>
              <div className="mt-1 font-mono text-lg font-semibold tabular-nums text-primary">
                {formatINR(lendingIntegration.outstandingReceivables, false)}
              </div>
              <div className="mt-0.5 text-[11px] text-muted-foreground">
                Across {lendingIntegration.personCount} borrower
                {lendingIntegration.personCount === 1 ? '' : 's'}
              </div>
            </div>
            <div className="p-4">
              <div className="text-xs font-medium text-muted-foreground">Interest Credits</div>
              <div className="mt-1 font-mono text-lg font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
                {formatINR(lendingIntegration.interestCredits, false)}
              </div>
              <div className="mt-0.5 text-[11px] text-muted-foreground">
                Separate from principal · Counts as income
              </div>
            </div>
          </div>

          <Card>
            <CardHeader>
              <div className="flex items-center gap-2">
                <HandCoins className="h-4 w-4 text-primary" />
                <CardTitle>Person-Wise Lending, Recovery &amp; Fund Source History</CardTitle>
              </div>
              <CardDescription>
                Combines structured loan records and unlinked loan-classified bank transactions without double-counting. Click a person to inspect chronological disbursements, principal recoveries, interest credits, and estimated Old/New funding split.
              </CardDescription>
            </CardHeader>
            <CardContent className="p-0">
              {filteredView.lendingPersons.length === 0 ? (
                <div className="py-12 text-center text-sm text-muted-foreground">
                  No lending or recovery records match the current scope and filters.
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="border-y border-border bg-secondary/50 text-muted-foreground">
                      <tr>
                        <th className="w-8 px-3 py-2.5"></th>
                        <th className="px-3 py-2.5 font-medium">Person</th>
                        <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">Total Lent</th>
                        <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">Principal Recovered</th>
                        <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">Outstanding</th>
                        <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">Interest Credits</th>
                        <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">Est. Funded (Old / New)</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                      {filteredView.lendingPersons.map((person) => (
                        <PersonLendingRow
                          key={person.key}
                          person={person}
                          expanded={expandedPersonKey === person.key}
                          onToggle={() =>
                            setExpandedPersonKey((prev) => (prev === person.key ? null : person.key))
                          }
                          onDrillDown={onDrillDown}
                        />
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </CardContent>
          </Card>
        </div>
      )}

      {/* TAB 4: Beneficiaries & Merchants */}
      {activeTab === 'beneficiaries' && (
        <Card>
          <CardHeader>
            <CardTitle>Payments to Beneficiaries &amp; Merchants by Estimated Fund Source</CardTitle>
            <CardDescription>
              Estimated Old Funds vs New Funds supporting payments to each person or merchant ({method === 'fifo' ? 'FIFO' : 'Proportional'} allocation estimate). Internal transfers between own accounts are excluded.
            </CardDescription>
          </CardHeader>
          <CardContent className="p-0">
            {filteredView.beneficiarySummaries.length === 0 ? (
              <div className="py-12 text-center text-sm text-muted-foreground">
                No outgoing external payments match the current filters.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-y border-border bg-secondary/50 text-muted-foreground">
                    <tr>
                      <th className="px-3 py-2.5 font-medium">Beneficiary / Merchant</th>
                      <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">Txns</th>
                      <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">Total Paid</th>
                      <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">Est. Old Funds</th>
                      <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">Est. New Funds</th>
                      <th className="px-3 py-2.5 font-medium">Allocated Source Batches (Est.)</th>
                      <th className="w-10 px-3 py-2.5"></th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {filteredView.beneficiarySummaries.map((b) => (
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

      {/* TAB 5: Chronological Fund Utilization Timeline */}
      {activeTab === 'timeline' && (
        <Card>
          <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <CardTitle>Chronological Fund Utilization Timeline</CardTitle>
              <CardDescription>
                Step-by-step ledger showing receipts, internal transfers, outgoing payments, references, and running Old vs New remaining balances
              </CardDescription>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative w-52">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  value={timelineSearch}
                  onChange={(e) => setTimelineSearch(e.target.value)}
                  placeholder="Search counterparty, ref..."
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
                      <th className="px-3 py-2.5 font-medium">Counterparty, Classification &amp; Ref</th>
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
                              {ev.classificationLabel}
                              {ev.referenceNo ? ` · Ref: ${ev.referenceNo}` : ''}
                              {ev.description ? ` · ${ev.description}` : ''}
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

      {/* TAB 6: Cross-Account Internal Transfers */}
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
                      <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">Carried Old (Est.)</th>
                      <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">Carried New (Est.)</th>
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
                          {tr.referenceNo && (
                            <div className="font-mono text-[11px] font-normal text-muted-foreground">
                              Ref: {tr.referenceNo}
                            </div>
                          )}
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

      {/* TAB 7: Evidence-Backed Bank Balance Reconciliation */}
      {activeTab === 'reconciliation' && (
        <Card>
          <CardHeader>
            <CardTitle>Fund Allocation &amp; Statement Balance Reconciliation</CardTitle>
            <CardDescription>
              Compares Opening Funds, Total Inflows, Total Outflows, Internal Transfers, Expected Closing Balance, and Actual Statement Closing Balance (never invented when missing). Click any account to inspect supporting calculations, duplicate imports, and missing-transaction gaps.
            </CardDescription>
          </CardHeader>
          <CardContent className="p-0">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-y border-border bg-secondary/50 text-muted-foreground">
                  <tr>
                    <th className="w-8 px-3 py-2.5"></th>
                    <th className="whitespace-nowrap px-3 py-2.5 font-medium">Bank Account</th>
                    <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">Opening / Prev</th>
                    <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">Inflows</th>
                    <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">Outflows</th>
                    <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">Transfers Net</th>
                    <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">Expected Closing</th>
                    <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">Statement Bal</th>
                    <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">Difference</th>
                    <th className="whitespace-nowrap px-3 py-2.5 text-right font-medium">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {analysis.reconciliation.map((row) => {
                    const netTransfers = row.internalTransfersIn - row.internalTransfersOut;
                    const isExpanded = expandedReconAccountId === row.accountId;
                    return (
                      <React.Fragment key={row.accountId}>
                        <tr
                          onClick={() =>
                            setExpandedReconAccountId((prev) =>
                              prev === row.accountId ? null : row.accountId
                            )
                          }
                          className="cursor-pointer hover:bg-secondary/25"
                        >
                          <td className="px-3 py-2.5 text-muted-foreground">
                            {isExpanded ? (
                              <ChevronDown className="h-3.5 w-3.5" />
                            ) : (
                              <ChevronRight className="h-3.5 w-3.5" />
                            )}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2.5">
                            <div className="font-medium text-foreground">{row.customName}</div>
                            <div className="text-[11px] text-muted-foreground">
                              {row.bankName} · Old {formatCompactINR(row.oldFundsRemaining)} / New{' '}
                              {formatCompactINR(row.newFundsRemaining)}
                            </div>
                          </td>
                          <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums">
                            {formatINR(row.previouslyAvailable, false)}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-emerald-600 dark:text-emerald-400">
                            {formatINR(row.newExternalCredits, false)}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums">
                            {formatINR(row.externalOutflows, false)}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-primary">
                            {netTransfers === 0
                              ? '—'
                              : `${netTransfers > 0 ? '+' : ''}${formatINR(netTransfers, false)}`}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono font-semibold tabular-nums text-foreground">
                            {formatINR(row.expectedClosingBalance)}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-muted-foreground">
                            {row.actualStatementBalance !== null
                              ? formatINR(row.actualStatementBalance)
                              : 'Unavailable'}
                          </td>
                          <td
                            className={`whitespace-nowrap px-3 py-2.5 text-right font-mono font-medium tabular-nums ${
                              row.statementDifference === null
                                ? 'text-muted-foreground'
                                : Math.abs(row.statementDifference) <= 0.01
                                  ? 'text-emerald-600 dark:text-emerald-400'
                                  : 'text-red-600 dark:text-red-400'
                            }`}
                          >
                            {row.statementDifference === null
                              ? '—'
                              : Math.abs(row.statementDifference) <= 0.01
                                ? '₹0'
                                : `${row.statementDifference > 0 ? '+' : '−'}${formatINR(Math.abs(row.statementDifference), false)}`}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2.5 text-right">
                            {row.isReconciled ? (
                              <span className="font-medium text-emerald-600 dark:text-emerald-400">
                                {row.statementStatus === 'reconciled' ? 'Reconciled' : 'Ledger OK'}
                              </span>
                            ) : (
                              <span className="font-medium text-amber-600 dark:text-amber-400">
                                Audit Needed
                              </span>
                            )}
                          </td>
                        </tr>

                        {isExpanded && (
                          <tr className="bg-secondary/15">
                            <td colSpan={10} className="px-6 py-3">
                              <div className="space-y-2 text-xs">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <span className="font-semibold text-foreground">
                                    Supporting Reconciliation Calculation &amp; Audit Notes
                                  </span>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      onDrillDown({
                                        accountId: row.accountId,
                                        dateFrom: effectiveDateFrom || '',
                                        dateTo: effectiveDateTo || '',
                                      })
                                    }
                                    className="font-medium text-primary hover:underline cursor-pointer"
                                  >
                                    Inspect Account Transactions
                                  </button>
                                </div>
                                <ul className="list-disc space-y-1 pl-4 text-[11px] text-muted-foreground">
                                  {row.explanationLines.map((line, idx) => (
                                    <li key={idx}>{line}</li>
                                  ))}
                                </ul>
                                {(row.potentialDuplicates.length > 0 ||
                                  row.possibleMissingTransactions.length > 0 ||
                                  row.unmatchedTransactions.length > 0) && (
                                  <div className="flex flex-wrap gap-3 pt-1 font-mono text-[11px] text-muted-foreground">
                                    <span>Duplicates: {row.potentialDuplicates.length}</span>
                                    <span>Missing Gaps: {row.possibleMissingTransactions.length}</span>
                                    <span>Unmatched Rows: {row.unmatchedTransactions.length}</span>
                                    {row.unresolvedAmount !== null && (
                                      <span>
                                        Unresolved Amount:{' '}
                                        {formatINR(Math.abs(row.unresolvedAmount), false)}
                                      </span>
                                    )}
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
          <div className="font-semibold text-foreground">{batch.label}</div>
          <div className="mt-0.5 text-[11px] text-muted-foreground">
            {batch.origin === 'old' ? 'Old Funds' : 'New Funds'} ·{' '}
            {batch.date === 'Opening' ? 'Opening' : formatDateDisplay(batch.date)}
          </div>
        </td>
        <td className="px-3 py-2.5">
          <div className="font-medium text-foreground">{batch.sourceClassificationLabel}</div>
          <div className="max-w-[220px] truncate text-[11px] text-muted-foreground">
            {batch.senderOrDescription}
          </div>
        </td>
        <td className="whitespace-nowrap px-3 py-2.5 text-muted-foreground">
          <div>{batch.originAccountName}</div>
          {batch.sourceReferenceNo && (
            <div className="font-mono text-[10px]">Ref: {batch.sourceReferenceNo}</div>
          )}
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
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
                {remainingLocations.length > 0 ? (
                  <div>
                    <strong className="text-foreground">Currently held in:</strong>{' '}
                    {remainingLocations.join(' · ')}
                  </div>
                ) : (
                  <div>100% of this batch has been allocated (estimated).</div>
                )}
                {batch.destinationBreakdown.length > 0 && (
                  <div>
                    <strong className="text-foreground">Destinations (Est.):</strong>{' '}
                    {batch.destinationBreakdown
                      .map((d) => `${d.label}: ${formatINR(d.amount, false)}`)
                      .join(' · ')}
                  </div>
                )}
              </div>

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
                        <th className="px-2.5 py-1.5 font-medium">Allocated To &amp; Ref</th>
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
                            {u.referenceNo && (
                              <span className="ml-1.5 font-mono font-normal text-muted-foreground">
                                [Ref: {u.referenceNo}]
                              </span>
                            )}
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

function PersonLendingRow({
  person,
  expanded,
  onToggle,
  onDrillDown,
}: {
  person: PersonLendingFlowSummary;
  expanded: boolean;
  onToggle: () => void;
  onDrillDown: (partial: Partial<TransactionFilterState>) => void;
}) {
  return (
    <>
      <tr onClick={onToggle} className="cursor-pointer transition-colors hover:bg-secondary/30">
        <td className="px-3 py-2.5 text-muted-foreground">
          {expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
        </td>
        <td className="px-3 py-2.5">
          <div className="font-semibold text-foreground">{person.borrowerName}</div>
          <div className="text-[11px] text-muted-foreground">
            {person.history.length} lending event{person.history.length === 1 ? '' : 's'}
          </div>
        </td>
        <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-foreground">
          {formatINR(person.totalLent)}
        </td>
        <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-emerald-600 dark:text-emerald-400">
          {person.principalRecovered > 0 ? formatINR(person.principalRecovered) : '—'}
        </td>
        <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono font-semibold tabular-nums text-primary">
          {formatINR(person.outstandingReceivables)}
        </td>
        <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-emerald-600 dark:text-emerald-400">
          {person.interestCredits > 0 ? formatINR(person.interestCredits) : '—'}
        </td>
        <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono text-[11px] tabular-nums text-muted-foreground">
          Old {formatINR(person.fundedFromOld, false)} · New{' '}
          <span className="text-primary">{formatINR(person.fundedFromNew, false)}</span>
        </td>
      </tr>

      {expanded && (
        <tr className="bg-secondary/15">
          <td colSpan={7} className="px-6 py-3">
            <div className="space-y-2">
              <div className="flex items-center justify-between text-[11px]">
                <span className="font-medium text-foreground">
                  Lending &amp; Recovery History ({person.borrowerName})
                </span>
                <button
                  type="button"
                  onClick={() =>
                    onDrillDown(
                      person.entityId
                        ? { entityId: person.entityId }
                        : { search: person.borrowerName }
                    )
                  }
                  className="font-medium text-primary hover:underline cursor-pointer"
                >
                  Open in Transactions
                </button>
              </div>
              <div className="overflow-x-auto rounded border border-border bg-card">
                <table className="w-full text-left text-[11px]">
                  <thead className="border-b border-border bg-secondary/40 text-muted-foreground">
                    <tr>
                      <th className="px-2.5 py-1.5 font-medium">Date</th>
                      <th className="px-2.5 py-1.5 font-medium">Event</th>
                      <th className="px-2.5 py-1.5 font-medium">Account &amp; Ref</th>
                      <th className="px-2.5 py-1.5 font-medium">Notes / Description</th>
                      <th className="px-2.5 py-1.5 text-right font-medium">Amount</th>
                      <th className="px-2.5 py-1.5 text-right font-medium">Est. Source Split</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {person.history.map((ev) => (
                      <tr key={ev.id}>
                        <td className="whitespace-nowrap px-2.5 py-1.5 font-mono tabular-nums">
                          {formatDateDisplay(ev.date)}
                        </td>
                        <td className="whitespace-nowrap px-2.5 py-1.5 font-medium">
                          {ev.kind === 'disbursement' ? (
                            <span className="text-foreground">Money Lent (Receivable)</span>
                          ) : ev.kind === 'principal_recovery' ? (
                            <span className="text-primary">Principal Recovered (Not Income)</span>
                          ) : (
                            <span className="text-emerald-600 dark:text-emerald-400">
                              Interest Credit (Income)
                            </span>
                          )}
                        </td>
                        <td className="whitespace-nowrap px-2.5 py-1.5 text-muted-foreground">
                          {ev.accountName}
                          {ev.referenceNo ? ` · Ref: ${ev.referenceNo}` : ''}
                        </td>
                        <td className="px-2.5 py-1.5 text-muted-foreground">{ev.description}</td>
                        <td className="whitespace-nowrap px-2.5 py-1.5 text-right font-mono font-semibold tabular-nums text-foreground">
                          {formatINR(ev.amount)}
                        </td>
                        <td className="whitespace-nowrap px-2.5 py-1.5 text-right font-mono text-muted-foreground">
                          {ev.kind === 'disbursement'
                            ? `Old ${formatINR(ev.fromOldFunds, false)} / New ${formatINR(ev.fromNewFunds, false)}`
                            : '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </td>
        </tr>
      )}
    </>
  );
}
