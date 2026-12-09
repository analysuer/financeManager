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
import {
  approveReviewTransaction,
  learnRuleFromUserCorrection,
} from '../lib/engine/categorizationEngine';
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

type SortKey = 'date' | 'amount' | 'description';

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
  const [editSaveRule, setEditSaveRule] = useState(true);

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
        else if (sortKey === 'amount') {
          const amtA = a.credit > 0 ? a.credit : -a.debit;
          const amtB = b.credit > 0 ? b.credit : -b.debit;
          cmp = amtA - amtB;
        } else if (sortKey === 'description') {
          cmp = (a.description || a.beneficiary).localeCompare(b.description || b.beneficiary);
        }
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
      if (target && target !== 'unclassified') {
        await learnRuleFromUserCorrection(
          tx,
          {
            classification: target,
            categoryId: tx.categoryId || tx.suggestedCategoryId,
            subcategory: tx.subcategory,
          },
          entities
        );
      }
      toast.success(
        `Confirmed "${getClassificationMeta(target).label}" for ${tx.beneficiary} and updated reusable rule.`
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
    setEditSaveRule(true);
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

      let ruleSaved = false;
      if (editSaveRule && editClassification !== 'unclassified') {
        const updatedTxSnapshot: Transaction = {
          ...editingTx,
          description: editDesc.trim() || editingTx.description,
          beneficiary: editBenef.trim() || editingTx.beneficiary,
          debit: nextDebit,
          credit: nextCredit,
        };
        const learned = await learnRuleFromUserCorrection(
          updatedTxSnapshot,
          {
            classification: editClassification,
            categoryId: editCatId || undefined,
            subcategory: editCatId && editSubcat ? editSubcat : undefined,
          },
          entities
        );
        ruleSaved = Boolean(learned);
      }

      toast.success(
        ruleSaved
          ? 'Transaction saved and reusable classification rule updated.'
          : 'Transaction saved. Original bank narration preserved.'
      );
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
            Review Queue
            {reviewClassificationCount > 0 && (
              <span className="ml-1.5 font-mono tabular-nums text-amber-600 dark:text-amber-400">
                ({reviewClassificationCount})
              </span>
            )}
          </button>
        </div>
      </div>

      {/* Clean Filter Toolbar: Search, Date Range, Account, Category + More Filters */}
      <Card className="p-3.5">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-[210px] flex-1">
            <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-muted-foreground" />
            <Input
              value={filters.search}
              onChange={(e) => updateFilter('search', e.target.value)}
              placeholder="Search description, person, merchant, narration..."
              className="pl-9"
              aria-label="Search transactions"
            />
          </div>

          <Input
            type="date"
            value={filters.dateFrom}
            onChange={(e) => updateFilter('dateFrom', e.target.value)}
            className="h-9 w-36 text-xs"
            aria-label="From date"
            title="From date"
          />

          <Input
            type="date"
            value={filters.dateTo}
            onChange={(e) => updateFilter('dateTo', e.target.value)}
            className="h-9 w-36 text-xs"
            aria-label="To date"
            title="To date"
          />

          <SelectNative
            value={filters.accountId}
            onChange={(e) => updateFilter('accountId', e.target.value)}
            className="h-9 w-44 text-xs"
            aria-label="Filter by account"
          >
            <option value="all">All Accounts</option>
            {accounts.map((acc) => (
              <option key={acc.id} value={acc.id}>
                {acc.customName} ({acc.bankName})
              </option>
            ))}
          </SelectNative>

          {!isReviewQueueView && (
            <SelectNative
              value={filters.categoryId}
              onChange={(e) => updateFilter('categoryId', e.target.value)}
              className="h-9 w-40 text-xs"
              aria-label="Filter by category"
            >
              <option value="all">All Categories</option>
              <option value="uncategorized">Uncategorized</option>
              <option value="review">Suggested</option>
              {categories.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </SelectNative>
          )}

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

        {/* Collapsible Advanced Filters (Classification, Bank, Amount Ranges, Direction, Payment Mode, Transfers) */}
        {showAdvancedFilters && (
          <div className="mt-3 grid grid-cols-1 gap-3 border-t border-border pt-3 sm:grid-cols-2 lg:grid-cols-4">
            {!isReviewQueueView && (
              <div className="space-y-1">
                <Label>Financial Classification</Label>
                <SelectNative
                  value={filters.classification || 'all'}
                  onChange={(e) => updateFilter('classification', e.target.value)}
                  className="h-8 text-xs"
                  aria-label="Filter by financial classification"
                >
                  <option value="all">All Classifications</option>
                  <option value="review_classification">
                    Needs Review ({reviewClassificationCount})
                  </option>
                  {FINANCIAL_CLASSIFICATIONS.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.label}
                    </option>
                  ))}
                </SelectNative>
              </div>
            )}

            <div className="space-y-1">
              <Label>Amount (₹ Min / Max)</Label>
              <div className="flex items-center gap-1.5">
                <Input
                  type="number"
                  value={filters.minAmount}
                  onChange={(e) => updateFilter('minAmount', e.target.value)}
                  placeholder="Min"
                  className="h-8 font-mono text-xs"
                />
                <Input
                  type="number"
                  value={filters.maxAmount}
                  onChange={(e) => updateFilter('maxAmount', e.target.value)}
                  placeholder="Max"
                  className="h-8 font-mono text-xs"
                />
              </div>
            </div>

            <div className="space-y-1">
              <div className="flex items-center justify-between">
                <Label>Amount Range Tier</Label>
                <button
                  type="button"
                  onClick={() => setRangeConfigOpen(true)}
                  className="inline-flex items-center gap-1 text-[11px] text-primary hover:underline cursor-pointer"
                >
                  <SlidersHorizontal className="h-3 w-3" />
                  Configure
                </button>
              </div>
              <SelectNative
                value={filters.amountRangeId || 'all'}
                onChange={(e) => updateFilter('amountRangeId', e.target.value)}
                className="h-8 text-xs"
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
            </div>

            <div className="space-y-1">
              <Label>Direction &amp; Transaction Type</Label>
              <div className="flex items-center gap-1.5">
                <SelectNative
                  value={filters.direction}
                  onChange={(e) =>
                    updateFilter('direction', e.target.value as TransactionFilterState['direction'])
                  }
                  className="h-8 text-xs"
                  aria-label="Filter by debit or credit"
                >
                  <option value="all">All</option>
                  <option value="debit">Debits</option>
                  <option value="credit">Credits</option>
                </SelectNative>
                <SelectNative
                  value={filters.transactionType}
                  onChange={(e) => updateFilter('transactionType', e.target.value)}
                  className="h-8 text-xs"
                  aria-label="Filter by transaction type"
                >
                  <option value="all">All Types</option>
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
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 sm:col-span-2 lg:col-span-4">
              <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                <input
                  type="checkbox"
                  checked={filters.includeInternalTransfers}
                  onChange={(e) => updateFilter('includeInternalTransfers', e.target.checked)}
                  className="accent-primary"
                />
                <span>Include internal account transfers in list</span>
              </label>

              {uniqueBanks.length > 1 && (
                <div className="flex items-center gap-2">
                  <span className="text-xs text-muted-foreground">Bank:</span>
                  <SelectNative
                    value={filters.bankName}
                    onChange={(e) => updateFilter('bankName', e.target.value)}
                    className="h-8 w-36 text-xs"
                    aria-label="Filter by bank"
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

          {/* Clean 7-Column finTrack Transaction Table */}
          <Card className="overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-border bg-secondary/45 text-muted-foreground">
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
                    <th
                      className="cursor-pointer px-3 py-3 font-medium hover:text-foreground"
                      onClick={() => toggleSort('description')}
                    >
                      Description {renderSortIcon('description')}
                    </th>
                    <th className="whitespace-nowrap px-3 py-3 font-medium">Account</th>
                    <th
                      className="cursor-pointer whitespace-nowrap px-3 py-3 text-right font-medium hover:text-foreground"
                      onClick={() => toggleSort('amount')}
                    >
                      Amount {renderSortIcon('amount')}
                    </th>
                    <th className="whitespace-nowrap px-3 py-3 font-medium">Transaction Type</th>
                    <th className="whitespace-nowrap px-3 py-3 font-medium">Category</th>
                    <th className="whitespace-nowrap px-3 py-3 font-medium">
                      Classification Status
                    </th>
                    <th className="w-10 px-3 py-3 text-right font-medium">
                      <span className="sr-only">Edit</span>
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {pageItems.length === 0 ? (
                    <tr>
                      <td
                        colSpan={9}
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
                      const counterparty = ent?.name || tx.beneficiary;
                      const effectiveCls = getEffectiveClassification(tx);
                      const clsMeta = getClassificationMeta(effectiveCls);
                      const suggestedClsMeta = tx.suggestedClassification
                        ? getClassificationMeta(tx.suggestedClassification)
                        : undefined;
                      const categoryOptional = isCategoryOptionalForClassification(effectiveCls);
                      const isCredit = tx.credit > 0;

                      return (
                        <tr
                          key={tx.id}
                          className="transition-colors hover:bg-secondary/30"
                        >
                          <td className="px-3 py-2.5 align-middle">
                            <input
                              type="checkbox"
                              checked={selectedIds.has(tx.id)}
                              onChange={() => toggleSelectRow(tx.id)}
                              className="accent-primary"
                            />
                          </td>

                          {/* 1. Date */}
                          <td className="whitespace-nowrap px-3 py-2.5 align-middle font-mono tabular-nums text-foreground">
                            {formatDateDisplay(tx.date)}
                          </td>

                          {/* 2. Description (with subtle beneficiary subtitle when distinct) */}
                          <td className="max-w-xs px-3 py-2.5 align-middle">
                            <button
                              type="button"
                              onClick={() => openEditModal(tx)}
                              className="block max-w-full truncate text-left font-medium text-foreground hover:text-primary cursor-pointer"
                              title={tx.originalNarration}
                            >
                              {tx.description}
                            </button>
                            {counterparty &&
                              counterparty.toLowerCase() !== tx.description.toLowerCase() && (
                                <div className="truncate text-[11px] text-muted-foreground">
                                  {counterparty}
                                </div>
                              )}
                          </td>

                          {/* 3. Account */}
                          <td
                            className="max-w-[170px] truncate whitespace-nowrap px-3 py-2.5 align-middle text-muted-foreground"
                            title={acc ? `${acc.customName} (${acc.accountNumberMasked})` : tx.bankName}
                          >
                            {acc ? acc.customName : tx.bankName}
                          </td>

                          {/* 4. Amount */}
                          <td
                            className={`whitespace-nowrap px-3 py-2.5 text-right align-middle font-mono font-medium tabular-nums ${
                              isCredit
                                ? 'text-emerald-600 dark:text-emerald-400'
                                : 'text-red-600 dark:text-red-400'
                            }`}
                          >
                            {isCredit
                              ? `+${formatINR(tx.credit)}`
                              : tx.debit > 0
                                ? `−${formatINR(tx.debit)}`
                                : '—'}
                          </td>

                          {/* 5. Transaction Type */}
                          <td className="whitespace-nowrap px-3 py-2.5 align-middle text-muted-foreground">
                            {tx.transactionType}
                          </td>

                          {/* 6. Category */}
                          <td className="whitespace-nowrap px-3 py-2.5 align-middle">
                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => setSmartCatTx(tx)}
                                className="group text-left hover:underline cursor-pointer"
                              >
                                {cat ? (
                                  <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                                    <span
                                      className="h-2 w-2 shrink-0 rounded-xs"
                                      style={{ backgroundColor: cat.color }}
                                    />
                                    {cat.name}
                                  </span>
                                ) : tx.categoryConfidence === 'review' && suggestedCat ? (
                                  <span className="text-muted-foreground">
                                    {suggestedCat.name}?
                                  </span>
                                ) : categoryOptional ? (
                                  <span className="text-muted-foreground/60 group-hover:text-foreground">
                                    —
                                  </span>
                                ) : (
                                  <span className="text-muted-foreground group-hover:text-primary">
                                    Set
                                  </span>
                                )}
                              </button>
                              {!cat && tx.categoryConfidence === 'review' && suggestedCat && (
                                <button
                                  type="button"
                                  onClick={() => handleQuickApproveReview(tx)}
                                  className="rounded p-0.5 text-emerald-600 hover:bg-emerald-500/10 dark:text-emerald-400 cursor-pointer"
                                  title={`Accept "${suggestedCat.name}"`}
                                  aria-label={`Accept ${suggestedCat.name}`}
                                >
                                  <Check className="h-3.5 w-3.5" />
                                </button>
                              )}
                            </div>
                          </td>

                          {/* 7. Classification Status */}
                          <td className="whitespace-nowrap px-3 py-2.5 align-middle">
                            {tx.classificationStatus === 'review' ? (
                              <div className="flex items-center gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => openEditModal(tx)}
                                  className="text-left font-medium text-amber-600 hover:underline dark:text-amber-400 cursor-pointer"
                                  title={
                                    suggestedClsMeta
                                      ? `Needs Review · Suggested: ${suggestedClsMeta.label}`
                                      : 'Needs Review'
                                  }
                                >
                                  {suggestedClsMeta
                                    ? `Review · ${suggestedClsMeta.shortLabel}`
                                    : 'Needs Review'}
                                </button>
                                {suggestedClsMeta && (
                                  <button
                                    type="button"
                                    onClick={() => handleQuickApproveClassification(tx)}
                                    className="rounded p-0.5 text-emerald-600 hover:bg-emerald-500/10 dark:text-emerald-400 cursor-pointer"
                                    title={`Confirm as "${suggestedClsMeta.label}"`}
                                    aria-label={`Confirm ${suggestedClsMeta.label}`}
                                  >
                                    <Check className="h-3.5 w-3.5" />
                                  </button>
                                )}
                              </div>
                            ) : (
                              <button
                                type="button"
                                onClick={() => openEditModal(tx)}
                                className="text-left hover:underline cursor-pointer"
                                title={tx.classificationReason || clsMeta.description}
                              >
                                <span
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
                                </span>
                                <span className="ml-1.5 text-[11px] text-muted-foreground">
                                  · {tx.classificationStatus === 'manual' ? 'Confirmed' : 'Auto'}
                                </span>
                              </button>
                            )}
                          </td>

                          {/* Contextual Edit & Details Dialog Trigger */}
                          <td className="px-3 py-2.5 text-right align-middle">
                            <Button
                              variant="ghost"
                              size="icon"
                              className="h-7 w-7 text-muted-foreground hover:text-foreground"
                              onClick={() => openEditModal(tx)}
                              aria-label="Edit transaction and view details"
                              title="Edit transaction & view bank diagnostics"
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
              {/* Read-only Bank Context & Diagnostics */}
              <div className="rounded-md border border-border bg-secondary/40 p-3 text-xs">
                <div className="flex flex-wrap items-center gap-2 text-muted-foreground">
                  <span className="font-mono tabular-nums text-foreground">
                    {formatDateDisplay(editingTx.date)}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>
                    {editingTx.bankName}
                    {accountMap.get(editingTx.accountId)
                      ? ` (${accountMap.get(editingTx.accountId)?.customName})`
                      : ''}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono text-foreground">{editingTx.transactionType}</span>
                  {classifyTransactionAmountRange(editingTx, amountConfig.ranges) && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>
                        {getShortRangeName(
                          classifyTransactionAmountRange(editingTx, amountConfig.ranges)!.name
                        )}
                      </span>
                    </>
                  )}
                  {editingTx.upiId && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono">{editingTx.upiId}</span>
                    </>
                  )}
                  {editingTx.referenceNo && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono">Ref: {editingTx.referenceNo}</span>
                    </>
                  )}
                  {editingTx.sourceFileName && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono">{editingTx.sourceFileName}</span>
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
                  list="fintrack-entity-suggestions"
                  value={editBenef}
                  onChange={(e) => setEditBenef(e.target.value)}
                  placeholder="Who received or sent this money?"
                />
                {entitySuggestions.length > 0 && (
                  <datalist id="fintrack-entity-suggestions">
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

              {/* 7. Reusable Rule Learning */}
              {editClassification !== 'unclassified' && (
                <label className="flex items-start gap-2.5 rounded-md border border-border bg-secondary/25 px-3 py-2.5 text-xs cursor-pointer">
                  <input
                    type="checkbox"
                    checked={editSaveRule}
                    onChange={(e) => setEditSaveRule(e.target.checked)}
                    className="mt-0.5 h-3.5 w-3.5 rounded border-border accent-primary"
                  />
                  <span className="text-muted-foreground">
                    <strong className="font-medium text-foreground">
                      Remember for future transactions
                    </strong>{' '}
                    — create or update a reusable classification rule for this merchant or beneficiary.
                  </span>
                </label>
              )}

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
