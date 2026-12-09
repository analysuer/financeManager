import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronLeft,
  ChevronRight,
  Download,
  Edit3,
  FileSpreadsheet,
  Filter,
  Layers,
  RotateCcw,
  Search,
  SlidersHorizontal,
  Tags,
} from 'lucide-react';
import { toast } from 'sonner';
import { db } from '../db/database';
import type {
  AmountSegmentationConfig,
  BankAccount,
  Category,
  ContactGroup,
  Entity,
  FinancialClassification,
  LoanRecord,
  Transaction,
  TransactionFilterState,
} from '../types/finance';
import { approveReviewTransaction } from '../lib/engine/categorizationEngine';
import { resolveTransactionEntity } from '../lib/engine/beneficiaryCore';
import {
  FINANCIAL_CLASSIFICATIONS,
  getClassificationMeta,
  getEffectiveClassification,
  getTransactionActualExpense,
  getTransactionActualIncome,
  isInternalTransferTx,
} from '../lib/engine/accountingEngine';
import { isCategoryOptionalForClassification } from '../lib/engine/classificationCategories';
import {
  approveSuggestedClassification,
  bulkUpdateTransactionClassification,
  recordLoanRepayment,
  updateTransactionClassification,
} from '../lib/engine/loanEngine';
import { formatDateDisplay, formatINR, isReviewQueueTx, isUncategorizedTx } from '../lib/utils';
import { exportTransactionsToCsv, exportTransactionsToExcel } from '../lib/export/exporters';
import { Card } from '../components/ui/card';
import { Button } from '../components/ui/button';
import { Input, Label, SelectNative, Textarea } from '../components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../components/ui/dialog';
import { SmartCategorizeModal } from '../components/SmartCategorizeModal';
import { SmartCategoryPicker } from '../components/SmartCategoryPicker';
import { ClassificationReviewQueue } from '../components/ClassificationReviewQueue';
import { BulkClassifyModal } from '../components/BulkClassifyModal';
import { AmountRangeManager } from '../components/AmountRangeManager';
import {
  classifyTransactionAmountRange,
  formatRangeBounds,
  getShortRangeName,
  UNASSIGNED_AMOUNT_RANGE_ID,
} from '../lib/engine/amountSegmentationEngine';

interface TransactionsPageProps {
  accounts: BankAccount[];
  transactions: Transaction[];
  categories: Category[];
  entities: Entity[];
  contactGroups?: ContactGroup[];
  loans?: LoanRecord[];
  amountConfig: AmountSegmentationConfig;
  onSaveAmountConfig: (nextConfig: AmountSegmentationConfig) => void;
  filters: TransactionFilterState;
  onChangeFilters: (next: TransactionFilterState) => void;
  onResetFilters: () => void;
}

type SortKey = 'date' | 'debit' | 'credit' | 'beneficiary';

const PAGE_SIZE = 25;

export function TransactionsPage({
  accounts,
  transactions,
  categories,
  entities,
  contactGroups = [],
  loans = [],
  amountConfig,
  onSaveAmountConfig,
  filters,
  onChangeFilters,
  onResetFilters,
}: TransactionsPageProps) {
  const [showAdvancedFilters, setShowAdvancedFilters] = useState(false);
  const [rangeConfigOpen, setRangeConfigOpen] = useState(false);
  const [sortKey, setSortKey] = useState<SortKey>('date');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');
  const [page, setPage] = useState(1);

  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkCategoryId, setBulkCategoryId] = useState<string>('');
  const [bulkClassification, setBulkClassification] = useState<string>('');

  const [smartCatTx, setSmartCatTx] = useState<Transaction | null>(null);
  const [bulkClassifyTarget, setBulkClassifyTarget] = useState<{
    tx: Transaction;
    classification?: FinancialClassification;
    categoryId?: string;
  } | null>(null);

  const [editingTx, setEditingTx] = useState<Transaction | null>(null);
  const [editDesc, setEditDesc] = useState('');
  const [editDirection, setEditDirection] = useState<'debit' | 'credit'>('debit');
  const [editAmount, setEditAmount] = useState('');
  const [editBenef, setEditBenef] = useState('');
  const [editCatId, setEditCatId] = useState('');
  const [editSubcat, setEditSubcat] = useState('');
  const [editClassification, setEditClassification] = useState<FinancialClassification>('unclassified');
  const [editLoanId, setEditLoanId] = useState('');
  const [editRepayPrincipal, setEditRepayPrincipal] = useState('');
  const [editRepayInterest, setEditRepayInterest] = useState('');
  const [editNotes, setEditNotes] = useState('');

  const accountMap = useMemo(() => new Map(accounts.map((a) => [a.id, a])), [accounts]);
  const categoryMap = useMemo(() => new Map(categories.map((c) => [c.id, c])), [categories]);
  const entityMap = useMemo(() => new Map(entities.map((e) => [e.id, e])), [entities]);
  const groupMap = useMemo(() => new Map(contactGroups.map((g) => [g.id, g])), [contactGroups]);
  const loanMap = useMemo(() => new Map(loans.map((l) => [l.id, l])), [loans]);

  const isReviewQueueView = filters.classification === 'review_classification';

  // Reset pagination to page 1 when filters change (including external chart drill-downs)
  useEffect(() => {
    setPage(1);
  }, [filters]);

  // Prune any stale selected IDs if transactions are deleted or workspace is reset
  useEffect(() => {
    setSelectedIds((prev) => {
      if (prev.size === 0) return prev;
      const validIds = new Set(transactions.map((t) => t.id));
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (validIds.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [transactions]);

  const uniqueBanks = useMemo(
    () => Array.from(new Set(accounts.map((a) => a.bankName))).sort(),
    [accounts]
  );

  const entitySuggestions = useMemo(
    () => Array.from(new Set(entities.map((e) => e.name))).sort((a, b) => a.localeCompare(b)),
    [entities]
  );

  const filteredTransactions = useMemo(() => {
    const searchLower = filters.search.trim().toLowerCase();
    const minAmt = filters.minAmount ? Number(filters.minAmount) : null;
    const maxAmt = filters.maxAmount ? Number(filters.maxAmount) : null;

    return transactions
      .filter((tx) => {
        if (!filters.includeInternalTransfers && isInternalTransferTx(tx)) return false;
        if (filters.accountId !== 'all' && tx.accountId !== filters.accountId) return false;
        if (filters.bankName !== 'all' && tx.bankName !== filters.bankName) return false;
        if (filters.direction === 'debit' && tx.debit <= 0) return false;
        if (filters.direction === 'credit' && tx.credit <= 0) return false;
        if (filters.transactionType !== 'all' && tx.transactionType !== filters.transactionType) {
          return false;
        }

        if (filters.classification && filters.classification !== 'all') {
          if (filters.classification === 'review_classification') {
            if (tx.classificationStatus !== 'review') return false;
          } else if (getEffectiveClassification(tx) !== filters.classification) {
            return false;
          }
        }

        const resolvedEnt = resolveTransactionEntity(tx, entities, entityMap);
        if (filters.entityId !== 'all' && resolvedEnt?.id !== filters.entityId) return false;
        if (filters.groupId && filters.groupId !== 'all' && resolvedEnt?.groupId !== filters.groupId) {
          return false;
        }

        if (!isReviewQueueView) {
          if (filters.categoryId === 'uncategorized') {
            if (!isUncategorizedTx(tx)) return false;
          } else if (filters.categoryId === 'review') {
            if (!isReviewQueueTx(tx)) return false;
          } else if (filters.categoryId !== 'all') {
            if (tx.categoryId !== filters.categoryId) return false;
          }
        }

        if (filters.dateFrom && tx.date < filters.dateFrom) return false;
        if (filters.dateTo && tx.date > filters.dateTo) return false;

        const amount = tx.debit > 0 ? tx.debit : tx.credit;
        if (minAmt !== null && Number.isFinite(minAmt) && amount < minAmt) return false;
        if (maxAmt !== null && Number.isFinite(maxAmt) && amount > maxAmt) return false;

        const assignedRange = classifyTransactionAmountRange(tx, amountConfig.ranges);
        if (filters.amountRangeId && filters.amountRangeId !== 'all') {
          if (filters.amountRangeId === UNASSIGNED_AMOUNT_RANGE_ID) {
            if (assignedRange !== null) return false;
          } else if (assignedRange?.id !== filters.amountRangeId) {
            return false;
          }
        }

        if (searchLower) {
          const entName = resolvedEnt?.name || '';
          const groupName = resolvedEnt?.groupId ? groupMap.get(resolvedEnt.groupId)?.name || '' : '';
          const clsLabel = getClassificationMeta(getEffectiveClassification(tx)).label;
          const catName = tx.categoryId ? categoryMap.get(tx.categoryId)?.name || '' : '';
          const rangeName = assignedRange ? assignedRange.name : 'Outside Ranges';
          const haystack = [
            tx.beneficiary,
            entName,
            groupName,
            clsLabel,
            catName,
            rangeName,
            tx.description,
            tx.originalNarration,
            tx.upiId || '',
            tx.referenceNo || '',
            tx.notes || '',
          ]
            .join(' ')
            .toLowerCase();
          if (!haystack.includes(searchLower)) return false;
        }

        return true;
      })
      .sort((a, b) => {
        let cmp = 0;
        if (sortKey === 'date') cmp = a.date.localeCompare(b.date);
        else if (sortKey === 'debit') cmp = a.debit - b.debit;
        else if (sortKey === 'credit') cmp = a.credit - b.credit;
        else if (sortKey === 'beneficiary') cmp = a.beneficiary.localeCompare(b.beneficiary);
        return sortDir === 'asc' ? cmp : -cmp;
      });
  }, [
    transactions,
    filters,
    isReviewQueueView,
    sortKey,
    sortDir,
    entities,
    entityMap,
    groupMap,
    categoryMap,
    amountConfig.ranges,
  ]);

  const activeAmountRange = useMemo(() => {
    if (!filters.amountRangeId || filters.amountRangeId === 'all') return null;
    if (filters.amountRangeId === UNASSIGNED_AMOUNT_RANGE_ID) {
      return { id: UNASSIGNED_AMOUNT_RANGE_ID, name: 'Outside Ranges' };
    }
    const found = amountConfig.ranges.find((r) => r.id === filters.amountRangeId);
    return found ? { id: found.id, name: found.name } : null;
  }, [filters.amountRangeId, amountConfig.ranges]);

  const unassignedRangeCount = useMemo(
    () =>
      transactions.reduce(
        (acc, tx) => (classifyTransactionAmountRange(tx, amountConfig.ranges) === null ? acc + 1 : acc),
        0
      ),
    [transactions, amountConfig.ranges]
  );

  const reviewClassificationTransactions = useMemo(
    () =>
      transactions
        .filter(
          (tx) =>
            tx.classificationStatus === 'review' &&
            (filters.accountId === 'all' || tx.accountId === filters.accountId) &&
            (filters.bankName === 'all' || tx.bankName === filters.bankName)
        )
        .sort((a, b) => b.date.localeCompare(a.date)),
    [transactions, filters.accountId, filters.bankName]
  );

  const reviewClassificationCount = reviewClassificationTransactions.length;

  const totals = useMemo(() => {
    let debit = 0;
    let credit = 0;
    let actualIncome = 0;
    let actualExpenses = 0;
    for (const tx of filteredTransactions) {
      if (isInternalTransferTx(tx)) continue;
      debit += tx.debit;
      credit += tx.credit;
      actualIncome += getTransactionActualIncome(tx);
      actualExpenses += getTransactionActualExpense(tx);
    }
    return { debit, credit, net: credit - debit, actualIncome, actualExpenses };
  }, [filteredTransactions]);

  const totalPages = Math.max(1, Math.ceil(filteredTransactions.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pageItems = useMemo(() => {
    const start = (safePage - 1) * PAGE_SIZE;
    return filteredTransactions.slice(start, start + PAGE_SIZE);
  }, [filteredTransactions, safePage]);

  const updateFilter = <K extends keyof TransactionFilterState>(
    key: K,
    val: TransactionFilterState[K]
  ) => {
    setPage(1);
    onChangeFilters({ ...filters, [key]: val });
  };

  const switchToAllView = () => {
    setPage(1);
    onChangeFilters({
      ...filters,
      classification:
        filters.classification === 'review_classification' ? 'all' : filters.classification,
    });
  };

  const switchToReviewQueueView = () => {
    setPage(1);
    onChangeFilters({
      ...filters,
      classification: 'review_classification',
      categoryId: 'all',
    });
  };

  const toggleSort = (key: SortKey) => {
    if (sortKey === key) setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    else {
      setSortKey(key);
      setSortDir('desc');
    }
  };

  const toggleSelectRow = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleBulkAssignCategory = async () => {
    if (!bulkCategoryId || selectedIds.size === 0) return;
    try {
      await db.transaction('rw', [db.transactions], async () => {
        for (const id of selectedIds) {
          await db.transactions.update(id, {
            categoryId: bulkCategoryId,
            categoryConfidence: 'manual',
            confidenceScore: 100,
            matchReason: 'Bulk assigned manually',
            suggestedCategoryId: undefined,
            suggestedRuleId: undefined,
          });
        }
      });
      toast.success(`Assigned category to ${selectedIds.size} transactions.`);
      setSelectedIds(new Set());
      setBulkCategoryId('');
    } catch {
      toast.error('Bulk category update failed.');
    }
  };

  const handleBulkAssignClassification = async () => {
    if (!bulkClassification || selectedIds.size === 0) return;
    try {
      const count = await bulkUpdateTransactionClassification(
        Array.from(selectedIds),
        bulkClassification as FinancialClassification
      );
      toast.success(
        `Set Financial Treatment to "${getClassificationMeta(
          bulkClassification as FinancialClassification
        ).label}" for ${count} transactions.`
      );
      setSelectedIds(new Set());
      setBulkClassification('');
    } catch {
      toast.error('Bulk treatment update failed.');
    }
  };

  const handleQuickApproveClassification = async (tx: Transaction) => {
    const ok = await approveSuggestedClassification(tx);
    if (ok) {
      const target = tx.suggestedClassification || tx.classification;
      toast.success(
        `Confirmed "${getClassificationMeta(target).label}" for ${tx.beneficiary}.`
      );
    }
  };

  const handleQuickApproveReview = async (tx: Transaction) => {
    await approveReviewTransaction(tx);
    toast.success(`Approved category for ${tx.beneficiary}.`);
  };

  const openEditModal = (tx: Transaction) => {
    setEditingTx(tx);
    setEditDesc(tx.description);
    const isDebit = tx.debit > 0 || tx.credit === 0;
    setEditDirection(isDebit ? 'debit' : 'credit');
    setEditAmount(String(isDebit ? tx.debit : tx.credit));
    setEditBenef(tx.beneficiary);
    setEditCatId(tx.categoryId || '');
    setEditSubcat(tx.subcategory || '');
    const effective = getEffectiveClassification(tx);
    setEditClassification(
      effective === 'unclassified' && tx.suggestedClassification
        ? tx.suggestedClassification
        : effective
    );
    setEditLoanId(tx.loanId || '');
    setEditRepayPrincipal(
      tx.loanRepaymentPrincipal !== undefined
        ? String(tx.loanRepaymentPrincipal)
        : tx.credit > 0
          ? String(tx.credit)
          : ''
    );
    setEditRepayInterest(
      tx.loanRepaymentInterest !== undefined ? String(tx.loanRepaymentInterest) : '0'
    );
    setEditNotes(tx.notes || '');
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingTx) return;

    const parsedAmt = Number(editAmount);
    if (!Number.isFinite(parsedAmt) || parsedAmt < 0) {
      toast.error('Enter a valid non-negative amount.');
      return;
    }

    const nextDebit = editDirection === 'debit' ? Math.round(parsedAmt * 100) / 100 : 0;
    const nextCredit = editDirection === 'credit' ? Math.round(parsedAmt * 100) / 100 : 0;

    try {
      await db.transactions.update(editingTx.id, {
        description: editDesc.trim() || editingTx.description,
        beneficiary: editBenef.trim() || editingTx.beneficiary,
        debit: nextDebit,
        credit: nextCredit,
        categoryId: editCatId || undefined,
        subcategory: editCatId && editSubcat ? editSubcat : undefined,
        categoryConfidence: editCatId ? 'manual' : 'uncategorized',
        confidenceScore: editCatId ? 100 : undefined,
        matchReason: editCatId ? 'Edited manually' : undefined,
        suggestedCategoryId: undefined,
        suggestedRuleId: undefined,
        notes: editNotes.trim() || undefined,
      });

      const isRepaymentCls =
        editClassification === 'loan_principal_recovered' ||
        editClassification === 'loan_interest_received';

      if (isRepaymentCls && editLoanId && nextCredit > 0) {
        const principalNum =
          editClassification === 'loan_interest_received'
            ? 0
            : Math.max(0, Number(editRepayPrincipal) || 0);
        const interestNum =
          editClassification === 'loan_interest_received'
            ? nextCredit
            : Math.max(0, Number(editRepayInterest) || 0);
        await recordLoanRepayment({
          loanId: editLoanId,
          date: editingTx.date,
          principalAmount: principalNum,
          interestAmount: interestNum,
          transactionId: editingTx.id,
          accountId: editingTx.accountId,
          referenceNo: editingTx.referenceNo,
          notes: editNotes.trim() || undefined,
        });
      } else {
        await updateTransactionClassification(editingTx.id, editClassification, {
          loanId: editClassification === 'money_lent' ? editLoanId || null : null,
          loanRepaymentPrincipal: undefined,
          loanRepaymentInterest: undefined,
          categoryId: editCatId || null,
        });
      }

      toast.success('Transaction saved. Original bank narration preserved.');
      setEditingTx(null);
    } catch {
      toast.error('Failed to update transaction.');
    }
  };

  const renderSortIcon = (key: SortKey) => {
    if (sortKey !== key) return null;
    return sortDir === 'asc' ? (
      <ArrowUp className="ml-1 inline h-3 w-3" />
    ) : (
      <ArrowDown className="ml-1 inline h-3 w-3" />
    );
  };

  const editingCategoryObj = editCatId ? categoryMap.get(editCatId) : undefined;

  return (
    <div className="space-y-4">
      {/* Mode Switcher: All Transactions vs Simplified Classification Review Queue */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div
          className="inline-flex items-center gap-1 rounded-lg border border-border bg-secondary/40 p-1"
          role="tablist"
          aria-label="Transactions view mode"
        >
          <button
            type="button"
            role="tab"
            aria-selected={!isReviewQueueView}
            onClick={switchToAllView}
            className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer whitespace-nowrap ${
              !isReviewQueueView
                ? 'bg-card text-foreground shadow-xs'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            All Transactions
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={isReviewQueueView}
            onClick={switchToReviewQueueView}
            className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer whitespace-nowrap ${
              isReviewQueueView
                ? 'bg-card text-foreground shadow-xs'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            Classification Review Queue
            {reviewClassificationCount > 0 ? (
              <span className="ml-1.5 font-mono tabular-nums text-amber-600 dark:text-amber-400">
                ({reviewClassificationCount})
              </span>
            ) : (
              <span className="ml-1.5 font-mono tabular-nums text-muted-foreground">(0)</span>
            )}
          </button>
        </div>

        {/* Quiet 4-concept guide */}
        <div className="hidden items-center gap-2 text-[11px] text-muted-foreground xl:flex">
          <span>
            <strong className="font-medium text-foreground">Financial Treatment</strong> = accounting
            role
          </span>
          <span aria-hidden="true">·</span>
          <span>
            <strong className="font-medium text-foreground">Category</strong> = optional purpose
          </span>
          <span aria-hidden="true">·</span>
          <span>
            <strong className="font-medium text-foreground">Person / Merchant</strong> = counterparty
          </span>
          <span aria-hidden="true">·</span>
          <span>
            <strong className="font-medium text-foreground">Type</strong> = payment mode
          </span>
        </div>
      </div>

      {/* Filter Toolbar */}
      <Card className="p-4">
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="relative min-w-[220px] flex-1">
            <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-muted-foreground" />
            <Input
              value={filters.search}
              onChange={(e) => updateFilter('search', e.target.value)}
              placeholder="Search person, merchant, description, narration, notes..."
              className="pl-9"
              aria-label="Search transactions"
            />
          </div>

          <SelectNative
            value={filters.bankName}
            onChange={(e) => updateFilter('bankName', e.target.value)}
            className="w-40 text-xs"
            aria-label="Filter by bank"
          >
            <option value="all">All Banks</option>
            {uniqueBanks.map((b) => (
              <option key={b} value={b}>
                {b}
              </option>
            ))}
          </SelectNative>

          <SelectNative
            value={filters.direction}
            onChange={(e) =>
              updateFilter('direction', e.target.value as TransactionFilterState['direction'])
            }
            className="w-32 text-xs"
            aria-label="Filter by debit or credit"
          >
            <option value="all">Debit &amp; Credit</option>
            <option value="debit">Debits Only</option>
            <option value="credit">Credits Only</option>
          </SelectNative>

          {!isReviewQueueView && (
            <>
              <SelectNative
                value={filters.classification || 'all'}
                onChange={(e) => updateFilter('classification', e.target.value)}
                className="w-48 text-xs"
                aria-label="Filter by financial treatment"
              >
                <option value="all">All Financial Treatments</option>
                <option value="review_classification">
                  Needs Confirmation ({reviewClassificationCount})
                </option>
                {FINANCIAL_CLASSIFICATIONS.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.label}
                  </option>
                ))}
              </SelectNative>

              <SelectNative
                value={filters.categoryId}
                onChange={(e) => updateFilter('categoryId', e.target.value)}
                className="w-44 text-xs"
                aria-label="Filter by expense or income category"
              >
                <option value="all">All Categories</option>
                <option value="uncategorized">No Category Set</option>
                <option value="review">Suggested Categories</option>
                {categories.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </SelectNative>

              <SelectNative
                value={filters.amountRangeId || 'all'}
                onChange={(e) => updateFilter('amountRangeId', e.target.value)}
                className="w-48 text-xs"
                aria-label="Filter by amount range"
              >
                <option value="all">All Amount Ranges</option>
                {amountConfig.ranges.map((r) => (
                  <option key={r.id} value={r.id}>
                    {getShortRangeName(r.name)} ({formatRangeBounds(r, amountConfig.currencyCode)})
                  </option>
                ))}
                {unassignedRangeCount > 0 && (
                  <option value={UNASSIGNED_AMOUNT_RANGE_ID}>
                    Outside Ranges ({unassignedRangeCount})
                  </option>
                )}
              </SelectNative>
            </>
          )}

          <Button
            variant="outline"
            size="sm"
            onClick={() => setRangeConfigOpen(true)}
            className="h-9 whitespace-nowrap"
            title="Configure custom transaction amount ranges"
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
            Ranges
          </Button>

          <Button
            variant="outline"
            size="sm"
            onClick={() => setShowAdvancedFilters((v) => !v)}
            className="h-9 whitespace-nowrap"
          >
            <Filter className="h-3.5 w-3.5" />
            More Filters
          </Button>

          <Button variant="ghost" size="sm" onClick={onResetFilters} className="h-9 whitespace-nowrap">
            <RotateCcw className="h-3.5 w-3.5" />
            Reset
          </Button>
        </div>

        {/* Advanced Filters Row */}
        {showAdvancedFilters && (
          <div className="mt-3 grid grid-cols-1 gap-3 border-t border-border pt-3 sm:grid-cols-2 lg:grid-cols-6">
            <div className="space-y-1">
              <Label>Date From</Label>
              <Input
                type="date"
                value={filters.dateFrom}
                onChange={(e) => updateFilter('dateFrom', e.target.value)}
                className="h-8 text-xs"
              />
            </div>
            <div className="space-y-1">
              <Label>Date To</Label>
              <Input
                type="date"
                value={filters.dateTo}
                onChange={(e) => updateFilter('dateTo', e.target.value)}
                className="h-8 text-xs"
              />
            </div>
            <div className="space-y-1">
              <Label>Min Amount (₹)</Label>
              <Input
                type="number"
                value={filters.minAmount}
                onChange={(e) => updateFilter('minAmount', e.target.value)}
                placeholder="0"
                className="h-8 font-mono text-xs"
              />
            </div>
            <div className="space-y-1">
              <Label>Max Amount (₹)</Label>
              <Input
                type="number"
                value={filters.maxAmount}
                onChange={(e) => updateFilter('maxAmount', e.target.value)}
                placeholder="No limit"
                className="h-8 font-mono text-xs"
              />
            </div>
            <div className="space-y-1">
              <Label>Transaction Type</Label>
              <SelectNative
                value={filters.transactionType}
                onChange={(e) => updateFilter('transactionType', e.target.value)}
                className="h-8 text-xs"
              >
                <option value="all">All Payment Types</option>
                {[
                  'UPI',
                  'NEFT',
                  'IMPS',
                  'RTGS',
                  'CARD',
                  'ATM',
                  'CHEQUE',
                  'AUTO_DEBIT',
                  'INTEREST',
                  'CHARGES',
                  'OTHER',
                ].map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </SelectNative>
            </div>
            <div className="flex items-end pb-1">
              <label className="flex cursor-pointer items-center gap-2 text-xs text-foreground">
                <input
                  type="checkbox"
                  checked={filters.includeInternalTransfers}
                  onChange={(e) => updateFilter('includeInternalTransfers', e.target.checked)}
                  className="accent-primary"
                />
                <span>Show Internal Transfers</span>
              </label>
            </div>
          </div>
        )}
      </Card>

      {/* Dedicated Simplified Review Queue View */}
      {isReviewQueueView ? (
        <ClassificationReviewQueue
          reviewTransactions={filteredTransactions}
          accounts={accounts}
          categories={categories}
          entities={entities}
          contactGroups={contactGroups}
          onOpenBulkClassify={(tx, selectedCls, selectedCatId) =>
            setBulkClassifyTarget({
              tx,
              classification: selectedCls,
              categoryId: selectedCatId,
            })
          }
          onOpenEdit={openEditModal}
          onBackToAll={switchToAllView}
        />
      ) : (
        <>
          {/* Contextual Summary & Bulk Actions Bar */}
          <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
            <div className="flex flex-wrap items-center gap-2.5">
              <span className="font-medium text-foreground">
                {filteredTransactions.length.toLocaleString('en-IN')} transactions
              </span>
              {filters.entityId !== 'all' && entityMap.get(filters.entityId) && (
                <>
                  <span className="text-muted-foreground" aria-hidden="true">
                    ·
                  </span>
                  <span className="font-medium text-primary">
                    Person / Merchant: {entityMap.get(filters.entityId)?.name}{' '}
                    <button
                      type="button"
                      onClick={() => updateFilter('entityId', 'all')}
                      className="ml-1 text-muted-foreground hover:text-foreground cursor-pointer"
                      aria-label="Clear person or merchant filter"
                    >
                      ×
                    </button>
                  </span>
                </>
              )}
              {filters.groupId && filters.groupId !== 'all' && groupMap.get(filters.groupId) && (
                <>
                  <span className="text-muted-foreground" aria-hidden="true">
                    ·
                  </span>
                  <span className="font-medium text-primary">
                    Group: {groupMap.get(filters.groupId)?.name}{' '}
                    <button
                      type="button"
                      onClick={() => updateFilter('groupId', 'all')}
                      className="ml-1 text-muted-foreground hover:text-foreground cursor-pointer"
                      aria-label="Clear group filter"
                    >
                      ×
                    </button>
                  </span>
                </>
              )}
              {activeAmountRange && (
                <>
                  <span className="text-muted-foreground" aria-hidden="true">
                    ·
                  </span>
                  <span className="font-medium text-primary">
                    Amount Range: {activeAmountRange.name}{' '}
                    <button
                      type="button"
                      onClick={() => updateFilter('amountRangeId', 'all')}
                      className="ml-1 text-muted-foreground hover:text-foreground cursor-pointer"
                      aria-label="Clear amount range filter"
                    >
                      ×
                    </button>
                  </span>
                </>
              )}
              <span className="text-muted-foreground" aria-hidden="true">
                ·
              </span>
              <span className="text-muted-foreground">
                Actual Income:{' '}
                <strong className="font-mono tabular-nums text-emerald-600 dark:text-emerald-400">
                  {formatINR(totals.actualIncome)}
                </strong>
              </span>
              <span className="text-muted-foreground" aria-hidden="true">
                ·
              </span>
              <span className="text-muted-foreground">
                Actual Expenses:{' '}
                <strong className="font-mono tabular-nums text-foreground">
                  {formatINR(totals.actualExpenses)}
                </strong>
              </span>
              <span className="text-muted-foreground" aria-hidden="true">
                ·
              </span>
              <span className="text-muted-foreground">
                Raw Dr / Cr:{' '}
                <span className="font-mono tabular-nums">
                  {formatINR(totals.debit, false)} / {formatINR(totals.credit, false)}
                </span>
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {selectedIds.size > 0 && (
                <div className="flex flex-wrap items-center gap-2 rounded-md border border-primary/40 bg-accent/40 px-2.5 py-1">
                  <span className="font-medium text-foreground">{selectedIds.size} selected</span>
                  <SelectNative
                    value={bulkClassification}
                    onChange={(e) => setBulkClassification(e.target.value)}
                    className="h-7 w-48 text-xs"
                    aria-label="Bulk financial treatment"
                  >
                    <option value="">Set Financial Treatment...</option>
                    {FINANCIAL_CLASSIFICATIONS.filter((c) => c.id !== 'unclassified').map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.label}
                      </option>
                    ))}
                  </SelectNative>
                  <Button
                    size="sm"
                    className="h-7 px-2.5 text-xs whitespace-nowrap"
                    onClick={handleBulkAssignClassification}
                    disabled={!bulkClassification}
                  >
                    Apply Treatment
                  </Button>
                  <span className="text-muted-foreground/50">|</span>
                  <SelectNative
                    value={bulkCategoryId}
                    onChange={(e) => setBulkCategoryId(e.target.value)}
                    className="h-7 w-40 text-xs"
                    aria-label="Bulk optional category"
                  >
                    <option value="">Set Category (Optional)...</option>
                    {categories.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </SelectNative>
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-7 px-2.5 text-xs whitespace-nowrap"
                    onClick={handleBulkAssignCategory}
                    disabled={!bulkCategoryId}
                  >
                    <Tags className="h-3 w-3" />
                    Apply
                  </Button>
                </div>
              )}

              <Button
                variant="outline"
                size="sm"
                onClick={() =>
                  exportTransactionsToCsv(filteredTransactions, accounts, categories, entities)
                }
                disabled={filteredTransactions.length === 0}
                className="whitespace-nowrap"
              >
                <Download className="h-3.5 w-3.5" />
                CSV
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() =>
                  exportTransactionsToExcel(filteredTransactions, accounts, categories, entities)
                }
                disabled={filteredTransactions.length === 0}
                className="whitespace-nowrap"
              >
                <FileSpreadsheet className="h-3.5 w-3.5" />
                Excel
              </Button>
            </div>
          </div>

          {/* Main Financial Ledger Table — 4 Concepts Clearly Separated */}
          <Card className="overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-border bg-secondary/50 text-muted-foreground">
                  <tr>
                    <th className="w-9 px-3 py-3">
                      <input
                        type="checkbox"
                        aria-label="Select visible transactions"
                        checked={
                          pageItems.length > 0 && pageItems.every((tx) => selectedIds.has(tx.id))
                        }
                        onChange={(e) => {
                          if (e.target.checked) {
                            setSelectedIds(new Set(pageItems.map((t) => t.id)));
                          } else {
                            setSelectedIds(new Set());
                          }
                        }}
                        className="accent-primary"
                      />
                    </th>
                    <th
                      className="cursor-pointer whitespace-nowrap px-3 py-3 font-medium hover:text-foreground"
                      onClick={() => toggleSort('date')}
                    >
                      Date {renderSortIcon('date')}
                    </th>
                    <th className="whitespace-nowrap px-3 py-3 font-medium">Bank / Account</th>
                    <th className="px-3 py-3 font-medium">Description</th>
                    <th
                      className="cursor-pointer whitespace-nowrap px-3 py-3 font-medium hover:text-foreground"
                      onClick={() => toggleSort('beneficiary')}
                      title="Person or merchant involved in this transaction"
                    >
                      Person / Merchant {renderSortIcon('beneficiary')}
                    </th>
                    <th
                      className="cursor-pointer whitespace-nowrap px-3 py-3 text-right font-medium hover:text-foreground"
                      onClick={() => toggleSort('debit')}
                    >
                      Debit {renderSortIcon('debit')}
                    </th>
                    <th
                      className="cursor-pointer whitespace-nowrap px-3 py-3 text-right font-medium hover:text-foreground"
                      onClick={() => toggleSort('credit')}
                    >
                      Credit {renderSortIcon('credit')}
                    </th>
                    <th
                      className="whitespace-nowrap px-3 py-3 font-medium"
                      title="Automatic transaction size tier based on absolute amount (separate from Financial Treatment & Category)"
                    >
                      Amount Range
                    </th>
                    <th
                      className="whitespace-nowrap px-3 py-3 font-medium"
                      title="Accounting role of the money (Actual Expense, Money Lent, Actual Income, Capital, Internal Transfer, etc.)"
                    >
                      Financial Treatment
                    </th>
                    <th
                      className="whitespace-nowrap px-3 py-3 font-medium"
                      title="Optional purpose or nature (Food, Salary, Personal Loan, etc.)"
                    >
                      Expense / Income Category
                    </th>
                    <th
                      className="whitespace-nowrap px-3 py-3 font-medium"
                      title="Payment rail used (UPI, IMPS, NEFT, ATM, CARD, etc.)"
                    >
                      Type
                    </th>
                    <th className="w-12 px-3 py-3 text-right font-medium">Edit</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {pageItems.length === 0 ? (
                    <tr>
                      <td
                        colSpan={12}
                        className="px-6 py-12 text-center text-sm text-muted-foreground"
                      >
                        No transactions match the current filters.
                      </td>
                    </tr>
                  ) : (
                    pageItems.map((tx) => {
                      const acc = accountMap.get(tx.accountId);
                      const cat = tx.categoryId ? categoryMap.get(tx.categoryId) : undefined;
                      const suggestedCat = tx.suggestedCategoryId
                        ? categoryMap.get(tx.suggestedCategoryId)
                        : undefined;
                      const ent = resolveTransactionEntity(tx, entities, entityMap);
                      const entGroup = ent?.groupId ? groupMap.get(ent.groupId) : undefined;
                      const effectiveCls = getEffectiveClassification(tx);
                      const clsMeta = getClassificationMeta(effectiveCls);
                      const suggestedClsMeta = tx.suggestedClassification
                        ? getClassificationMeta(tx.suggestedClassification)
                        : undefined;
                      const linkedLoan = tx.loanId ? loanMap.get(tx.loanId) : undefined;
                      const categoryOptional = isCategoryOptionalForClassification(effectiveCls);
                      const amountRange = classifyTransactionAmountRange(tx, amountConfig.ranges);

                      return (
                        <tr
                          key={tx.id}
                          className="transition-colors hover:bg-secondary/35"
                        >
                          <td className="px-3 py-2.5 align-top">
                            <input
                              type="checkbox"
                              checked={selectedIds.has(tx.id)}
                              onChange={() => toggleSelectRow(tx.id)}
                              className="mt-0.5 accent-primary"
                            />
                          </td>

                          {/* Date */}
                          <td className="whitespace-nowrap px-3 py-2.5 align-top font-mono tabular-nums text-foreground">
                            {formatDateDisplay(tx.date)}
                          </td>

                          {/* Bank / Account */}
                          <td className="whitespace-nowrap px-3 py-2.5 align-top">
                            <div className="font-medium text-foreground">{tx.bankName}</div>
                            <div className="text-[11px] text-muted-foreground">
                              {acc?.customName || 'Account'}
                            </div>
                          </td>

                          {/* Description */}
                          <td className="max-w-xs px-3 py-2.5 align-top">
                            <div
                              className="truncate font-medium text-foreground"
                              title={tx.description}
                            >
                              {tx.description}
                            </div>
                            <div
                              className="truncate font-mono text-[11px] text-muted-foreground"
                              title={tx.originalNarration}
                            >
                              {tx.originalNarration}
                            </div>
                            {tx.notes && (
                              <div className="mt-0.5 truncate text-[11px] text-primary">
                                {tx.notes}
                              </div>
                            )}
                          </td>

                          {/* 1. Person / Merchant */}
                          <td className="whitespace-nowrap px-3 py-2.5 align-top">
                            <div className="font-medium text-foreground">
                              {ent?.name || tx.beneficiary}
                            </div>
                            {entGroup && (
                              <div className="text-[11px] text-muted-foreground">
                                {entGroup.name}
                              </div>
                            )}
                            {tx.upiId && (
                              <div className="font-mono text-[11px] text-muted-foreground">
                                {tx.upiId}
                              </div>
                            )}
                          </td>

                          {/* Debit */}
                          <td className="whitespace-nowrap px-3 py-2.5 text-right align-top font-mono font-medium tabular-nums text-foreground">
                            {tx.debit > 0 ? formatINR(tx.debit) : '—'}
                          </td>

                          {/* Credit */}
                          <td className="whitespace-nowrap px-3 py-2.5 text-right align-top font-mono font-medium tabular-nums text-emerald-600 dark:text-emerald-400">
                            {tx.credit > 0 ? formatINR(tx.credit) : '—'}
                          </td>

                          {/* Amount Range (Separate from Financial Treatment & Category) */}
                          <td className="whitespace-nowrap px-3 py-2.5 align-top">
                            {amountRange ? (
                              <button
                                type="button"
                                onClick={() => updateFilter('amountRangeId', amountRange.id)}
                                className="inline-flex items-center gap-1.5 text-left hover:underline cursor-pointer"
                                title={`${amountRange.name} (${formatRangeBounds(amountRange, amountConfig.currencyCode)}) — click to filter by this range`}
                              >
                                <span
                                  className="h-2 w-2 shrink-0 rounded-full"
                                  style={{ backgroundColor: amountRange.color }}
                                />
                                <span className="font-medium text-foreground">
                                  {getShortRangeName(amountRange.name)}
                                </span>
                              </button>
                            ) : (
                              <button
                                type="button"
                                onClick={() => updateFilter('amountRangeId', UNASSIGNED_AMOUNT_RANGE_ID)}
                                className="text-left text-muted-foreground hover:underline cursor-pointer"
                                title="Amount falls outside your configured ranges"
                              >
                                Outside Ranges
                              </button>
                            )}
                          </td>

                          {/* 2. Financial Treatment (Accounting Role) */}
                          <td className="whitespace-nowrap px-3 py-2.5 align-top">
                            {tx.classificationStatus === 'review' ? (
                              <div className="space-y-0.5">
                                <div className="flex items-center gap-1.5">
                                  <button
                                    type="button"
                                    onClick={() => openEditModal(tx)}
                                    className="text-left font-medium text-amber-600 hover:underline dark:text-amber-400 cursor-pointer"
                                    title={tx.classificationReason || 'Confirm financial treatment'}
                                  >
                                    Needs Confirmation
                                  </button>
                                  {suggestedClsMeta && (
                                    <button
                                      type="button"
                                      onClick={() => handleQuickApproveClassification(tx)}
                                      className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] font-medium text-emerald-700 hover:bg-emerald-500/10 dark:text-emerald-400 cursor-pointer"
                                      title={`Confirm as "${suggestedClsMeta.label}"`}
                                      aria-label={`Confirm ${suggestedClsMeta.label}`}
                                    >
                                      <Check className="h-3 w-3" />
                                      Confirm
                                    </button>
                                  )}
                                </div>
                                {suggestedClsMeta && (
                                  <div className="text-[11px] text-muted-foreground">
                                    Suggested: {suggestedClsMeta.shortLabel}
                                  </div>
                                )}
                              </div>
                            ) : (
                              <button
                                type="button"
                                onClick={() => openEditModal(tx)}
                                className="text-left hover:underline cursor-pointer"
                                title={tx.classificationReason || clsMeta.description}
                              >
                                <div
                                  className={`font-medium ${
                                    effectiveCls === 'actual_income' ||
                                    effectiveCls === 'loan_interest_received'
                                      ? 'text-emerald-600 dark:text-emerald-400'
                                      : effectiveCls === 'money_lent' ||
                                          effectiveCls === 'loan_principal_recovered'
                                        ? 'text-primary'
                                        : effectiveCls === 'unclassified'
                                          ? 'text-amber-600 dark:text-amber-400'
                                          : 'text-foreground'
                                  }`}
                                >
                                  {clsMeta.shortLabel}
                                </div>
                                {linkedLoan && (
                                  <div className="text-[11px] text-primary">
                                    Loan · {linkedLoan.borrowerName}
                                  </div>
                                )}
                                {tx.loanRepaymentInterest && tx.loanRepaymentInterest > 0 ? (
                                  <div className="font-mono text-[10px] tabular-nums text-emerald-600 dark:text-emerald-400">
                                    Int: {formatINR(tx.loanRepaymentInterest, false)}
                                  </div>
                                ) : null}
                              </button>
                            )}
                          </td>

                          {/* 3. Expense / Income Category (Optional Purpose) */}
                          <td className="whitespace-nowrap px-3 py-2.5 align-top">
                            <div className="flex items-start gap-1.5">
                              <button
                                type="button"
                                onClick={() => setSmartCatTx(tx)}
                                className="group text-left hover:underline cursor-pointer"
                                title={
                                  tx.matchReason ||
                                  'Optional category — click to assign or apply across similar transactions'
                                }
                              >
                                {cat ? (
                                  <div>
                                    <div className="flex items-center gap-1.5">
                                      <span
                                        className="h-2 w-2 shrink-0 rounded-xs"
                                        style={{ backgroundColor: cat.color }}
                                      />
                                      <span className="font-medium text-foreground">{cat.name}</span>
                                    </div>
                                    {tx.subcategory && (
                                      <div className="text-[11px] text-muted-foreground">
                                        {tx.subcategory}
                                      </div>
                                    )}
                                  </div>
                                ) : tx.categoryConfidence === 'review' && suggestedCat ? (
                                  <div className="text-muted-foreground">
                                    <span className="text-foreground">{suggestedCat.name}</span>
                                    <div className="text-[11px] text-muted-foreground">
                                      Suggested
                                    </div>
                                  </div>
                                ) : categoryOptional ? (
                                  <span className="text-muted-foreground/70 group-hover:text-foreground">
                                    —
                                  </span>
                                ) : (
                                  <span className="text-muted-foreground group-hover:text-primary">
                                    Add category
                                  </span>
                                )}
                              </button>
                              {!cat && tx.categoryConfidence === 'review' && suggestedCat && (
                                <button
                                  type="button"
                                  onClick={() => handleQuickApproveReview(tx)}
                                  className="mt-0.5 rounded p-0.5 text-emerald-600 hover:bg-emerald-500/10 dark:text-emerald-400 cursor-pointer"
                                  title={`Accept suggested category "${suggestedCat.name}"`}
                                  aria-label={`Accept ${suggestedCat.name}`}
                                >
                                  <Check className="h-3.5 w-3.5" />
                                </button>
                              )}
                            </div>
                          </td>

                          {/* 4. Transaction Type (Payment Rail Only — No Duplicate Labels) */}
                          <td className="whitespace-nowrap px-3 py-2.5 align-top font-mono text-[11px] text-muted-foreground">
                            {tx.transactionType}
                          </td>

                          {/* Edit */}
                          <td className="px-3 py-2.5 text-right align-top">
                            <Button
                              variant="ghost"
                              size="icon"
                              className="h-7 w-7"
                              onClick={() => openEditModal(tx)}
                              aria-label="Edit transaction"
                            >
                              <Edit3 className="h-3.5 w-3.5" />
                            </Button>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>

            {/* Pagination Footer */}
            <div className="flex items-center justify-between border-t border-border px-4 py-3 text-xs text-muted-foreground">
              <div>
                Showing {filteredTransactions.length === 0 ? 0 : (safePage - 1) * PAGE_SIZE + 1}–
                {Math.min(safePage * PAGE_SIZE, filteredTransactions.length)} of{' '}
                {filteredTransactions.length.toLocaleString('en-IN')}
              </div>
              <div className="flex items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  className="h-7 px-2"
                  disabled={safePage <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                >
                  <ChevronLeft className="h-3.5 w-3.5" />
                  Prev
                </Button>
                <span className="font-mono tabular-nums text-foreground">
                  Page {safePage} / {totalPages}
                </span>
                <Button
                  variant="outline"
                  size="sm"
                  className="h-7 px-2"
                  disabled={safePage >= totalPages}
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                >
                  Next
                  <ChevronRight className="h-3.5 w-3.5" />
                </Button>
              </div>
            </div>
          </Card>
        </>
      )}

      {/* Smart Categorization Modal */}
      <SmartCategorizeModal
        open={Boolean(smartCatTx)}
        onOpenChange={(o) => !o && setSmartCatTx(null)}
        transaction={smartCatTx}
        categories={categories}
        allTransactions={transactions}
      />

      {/* Bulk Classify Similar & Create Automatic Rule Modal */}
      <BulkClassifyModal
        open={Boolean(bulkClassifyTarget)}
        onOpenChange={(o) => !o && setBulkClassifyTarget(null)}
        transaction={bulkClassifyTarget?.tx || null}
        initialClassification={bulkClassifyTarget?.classification}
        initialCategoryId={bulkClassifyTarget?.categoryId}
        categories={categories}
        allTransactions={transactions}
      />

      {/* Simplified Edit Transaction Modal (Preserves originalNarration!) */}
      <Dialog open={Boolean(editingTx)} onOpenChange={(o) => !o && setEditingTx(null)}>
        <DialogContent className="max-h-[90vh] max-w-xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Edit Transaction</DialogTitle>
            <DialogDescription>
              Update description, amount, person or merchant, financial treatment, optional
              category, or notes. Original bank narration is never altered.
            </DialogDescription>
          </DialogHeader>

          {editingTx && (
            <form onSubmit={handleSaveEdit} className="space-y-4">
              {/* Read-only Bank Context */}
              <div className="rounded-md border border-border bg-secondary/40 p-3 text-xs">
                <div className="flex flex-wrap items-center gap-2 text-muted-foreground">
                  <span className="font-mono tabular-nums text-foreground">
                    {formatDateDisplay(editingTx.date)}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>{editingTx.bankName}</span>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono text-foreground">{editingTx.transactionType}</span>
                  {editingTx.referenceNo && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono">Ref: {editingTx.referenceNo}</span>
                    </>
                  )}
                </div>
                <div className="mt-1.5 break-all font-mono text-[11px] text-muted-foreground">
                  {editingTx.originalNarration}
                </div>
              </div>

              {/* 1. Transaction Description */}
              <div className="space-y-1.5">
                <Label htmlFor="edit-desc">Transaction Description</Label>
                <Input
                  id="edit-desc"
                  value={editDesc}
                  onChange={(e) => setEditDesc(e.target.value)}
                  placeholder="Short readable description"
                />
              </div>

              {/* 2. Debit / Credit Amount */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="edit-direction">Debit / Credit</Label>
                  <SelectNative
                    id="edit-direction"
                    value={editDirection}
                    onChange={(e) => setEditDirection(e.target.value as 'debit' | 'credit')}
                  >
                    <option value="debit">Debit (Money Out)</option>
                    <option value="credit">Credit (Money In)</option>
                  </SelectNative>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="edit-amount">Amount (₹)</Label>
                  <Input
                    id="edit-amount"
                    type="number"
                    step="0.01"
                    min="0"
                    value={editAmount}
                    onChange={(e) => setEditAmount(e.target.value)}
                    className="font-mono tabular-nums"
                    required
                  />
                </div>
              </div>

              {/* 3. Person / Merchant (Beneficiary) */}
              <div className="space-y-1.5">
                <Label htmlFor="edit-benef">Person / Merchant</Label>
                <Input
                  id="edit-benef"
                  list="banklens-entity-suggestions"
                  value={editBenef}
                  onChange={(e) => setEditBenef(e.target.value)}
                  placeholder="Who received or sent this money?"
                />
                {entitySuggestions.length > 0 && (
                  <datalist id="banklens-entity-suggestions">
                    {entitySuggestions.map((name) => (
                      <option key={name} value={name} />
                    ))}
                  </datalist>
                )}
              </div>

              {/* 4. Financial Treatment (Required) */}
              <div className="space-y-1.5">
                <Label htmlFor="edit-classification">Financial Treatment *</Label>
                <SelectNative
                  id="edit-classification"
                  value={editClassification}
                  onChange={(e) =>
                    setEditClassification(e.target.value as FinancialClassification)
                  }
                  required
                >
                  {FINANCIAL_CLASSIFICATIONS.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.label}
                    </option>
                  ))}
                </SelectNative>
                <p className="text-[11px] text-muted-foreground">
                  {getClassificationMeta(editClassification).description}
                </p>
              </div>

              {/* Optional Loan Link (shown only for loan classifications when loans exist) */}
              {(editClassification === 'money_lent' ||
                editClassification === 'loan_principal_recovered' ||
                editClassification === 'loan_interest_received') &&
                loans.length > 0 && (
                  <div className="space-y-3 rounded-md border border-border bg-secondary/25 p-3">
                    <div className="space-y-1.5">
                      <Label htmlFor="edit-loan-link" className="text-xs">
                        Link to Tracked Loan (Optional)
                      </Label>
                      <SelectNative
                        id="edit-loan-link"
                        value={editLoanId}
                        onChange={(e) => setEditLoanId(e.target.value)}
                        className="text-xs"
                      >
                        <option value="">Not linked to a specific loan record</option>
                        {loans.map((l) => (
                          <option key={l.id} value={l.id}>
                            {l.borrowerName} · Lent {formatINR(l.principalAmount, false)} (
                            {formatDateDisplay(l.dateLent)})
                          </option>
                        ))}
                      </SelectNative>
                    </div>
                    {editClassification === 'loan_principal_recovered' &&
                      editLoanId &&
                      editDirection === 'credit' && (
                        <div className="grid grid-cols-2 gap-3">
                          <div className="space-y-1">
                            <Label htmlFor="edit-repay-principal" className="text-xs">
                              Principal Part (₹)
                            </Label>
                            <Input
                              id="edit-repay-principal"
                              type="number"
                              step="0.01"
                              min="0"
                              value={editRepayPrincipal}
                              onChange={(e) => setEditRepayPrincipal(e.target.value)}
                              className="h-8 font-mono text-xs tabular-nums"
                            />
                          </div>
                          <div className="space-y-1">
                            <Label htmlFor="edit-repay-interest" className="text-xs">
                              Interest Part (₹ — Income)
                            </Label>
                            <Input
                              id="edit-repay-interest"
                              type="number"
                              step="0.01"
                              min="0"
                              value={editRepayInterest}
                              onChange={(e) => setEditRepayInterest(e.target.value)}
                              className="h-8 font-mono text-xs tabular-nums"
                            />
                          </div>
                        </div>
                      )}
                  </div>
                )}

              {/* 5. Expense / Income Category (Optional, Smart Suggestions driven by Financial Treatment) */}
              <div className="space-y-2.5">
                <SmartCategoryPicker
                  id="edit-cat"
                  label="Expense / Income Category (Optional)"
                  classification={editClassification}
                  categories={categories}
                  value={editCatId}
                  onChange={(nextId) => {
                    setEditCatId(nextId);
                    setEditSubcat('');
                  }}
                />
                {editingCategoryObj && editingCategoryObj.subcategories.length > 0 && (
                  <div className="space-y-1">
                    <Label htmlFor="edit-subcat" className="text-xs text-muted-foreground">
                      Subcategory (Optional)
                    </Label>
                    <SelectNative
                      id="edit-subcat"
                      value={editSubcat}
                      onChange={(e) => setEditSubcat(e.target.value)}
                      className="h-8 text-xs"
                    >
                      <option value="">None</option>
                      {editingCategoryObj.subcategories.map((s) => (
                        <option key={s} value={s}>
                          {s}
                        </option>
                      ))}
                    </SelectNative>
                  </div>
                )}
              </div>

              {/* 6. Notes */}
              <div className="space-y-1.5">
                <Label htmlFor="edit-notes">Notes (Optional)</Label>
                <Textarea
                  id="edit-notes"
                  value={editNotes}
                  onChange={(e) => setEditNotes(e.target.value)}
                  placeholder="Add personal memo, loan terms, or reimbursement detail..."
                />
              </div>

              <DialogFooter className="flex-wrap justify-between gap-2 sm:justify-between">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="whitespace-nowrap"
                  onClick={() => {
                    const target = editingTx;
                    const cls = editClassification;
                    const cat = editCatId;
                    setEditingTx(null);
                    if (target) {
                      setBulkClassifyTarget({
                        tx: target,
                        classification: cls,
                        categoryId: cat,
                      });
                    }
                  }}
                >
                  <Layers className="h-3.5 w-3.5" />
                  Bulk Similar &amp; Rule
                </Button>
                <div className="flex items-center gap-2">
                  <Button type="button" variant="outline" onClick={() => setEditingTx(null)}>
                    Cancel
                  </Button>
                  <Button type="submit">Save Changes</Button>
                </div>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>

      {/* Configure Custom Transaction Amount Ranges Dialog */}
      <Dialog open={rangeConfigOpen} onOpenChange={setRangeConfigOpen}>
        <DialogContent className="max-w-3xl">
          <DialogHeader>
            <DialogTitle>Configure Custom Transaction Amount Ranges</DialogTitle>
            <DialogDescription>
              Customize amount thresholds for automatic transaction segmentation. Changes save permanently in local storage and recalculate instantly.
            </DialogDescription>
          </DialogHeader>
          <AmountRangeManager
            config={amountConfig}
            onSave={(next) => {
              onSaveAmountConfig(next);
              setRangeConfigOpen(false);
            }}
            onCancel={() => setRangeConfigOpen(false)}
          />
        </DialogContent>
      </Dialog>
    </div>
  );
}
