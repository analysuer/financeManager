import React, { useMemo, useState } from 'react';
import { Check, CheckCircle2, Edit3, Layers } from 'lucide-react';
import { toast } from 'sonner';
import type {
  BankAccount,
  Category,
  ContactGroup,
  Entity,
  FinancialClassification,
  Transaction,
} from '../types/finance';
import {
  FINANCIAL_CLASSIFICATIONS,
  getClassificationMeta,
} from '../lib/engine/accountingEngine';
import { resolveTransactionEntity } from '../lib/engine/beneficiaryCore';
import { updateTransactionClassification } from '../lib/engine/loanEngine';
import { formatDateDisplay, formatINR } from '../lib/utils';
import { SmartCategoryPicker } from './SmartCategoryPicker';
import { Card } from './ui/card';
import { Button } from './ui/button';
import { SelectNative } from './ui/input';

interface ClassificationReviewQueueProps {
  reviewTransactions: Transaction[];
  accounts: BankAccount[];
  categories: Category[];
  entities: Entity[];
  contactGroups: ContactGroup[];
  onOpenBulkClassify: (
    tx: Transaction,
    selectedClassification: FinancialClassification,
    selectedCategoryId: string
  ) => void;
  onOpenEdit: (tx: Transaction) => void;
  onBackToAll: () => void;
}

export function ClassificationReviewQueue({
  reviewTransactions,
  accounts,
  categories,
  entities,
  contactGroups,
  onOpenBulkClassify,
  onOpenEdit,
  onBackToAll,
}: ClassificationReviewQueueProps) {
  const [draftClassifications, setDraftClassifications] = useState<
    Record<string, FinancialClassification>
  >({});
  const [draftCategories, setDraftCategories] = useState<Record<string, string>>({});
  const [confirmingId, setConfirmingId] = useState<string | null>(null);

  const accountMap = useMemo(() => new Map(accounts.map((a) => [a.id, a])), [accounts]);
  const entityMap = useMemo(() => new Map(entities.map((e) => [e.id, e])), [entities]);
  const groupMap = useMemo(() => new Map(contactGroups.map((g) => [g.id, g])), [contactGroups]);

  const getRowClassification = (tx: Transaction): FinancialClassification => {
    if (draftClassifications[tx.id]) return draftClassifications[tx.id];
    if (tx.suggestedClassification && tx.suggestedClassification !== 'unclassified') {
      return tx.suggestedClassification;
    }
    return tx.debit > 0 ? 'actual_expense' : 'actual_income';
  };

  const getRowCategoryId = (tx: Transaction): string => {
    if (draftCategories[tx.id] !== undefined) return draftCategories[tx.id];
    return tx.categoryId || '';
  };

  const handleConfirmSingle = async (tx: Transaction) => {
    const cls = getRowClassification(tx);
    const catId = getRowCategoryId(tx);
    setConfirmingId(tx.id);
    try {
      await updateTransactionClassification(tx.id, cls, {
        categoryId: catId || null,
        reason: 'Confirmed from classification review queue',
      });
      toast.success(
        `Confirmed "${getClassificationMeta(cls).label}" for ${tx.beneficiary}.`
      );
    } catch {
      toast.error('Failed to confirm classification.');
    } finally {
      setConfirmingId(null);
    }
  };

  if (reviewTransactions.length === 0) {
    return (
      <Card className="p-10 text-center">
        <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-full bg-emerald-500/10 text-emerald-600 dark:text-emerald-400">
          <CheckCircle2 className="h-5 w-5" />
        </div>
        <h3 className="mt-3 text-sm font-semibold text-foreground">
          All classifications are confirmed
        </h3>
        <p className="mx-auto mt-1 max-w-md text-xs text-muted-foreground">
          No transactions are waiting for financial treatment confirmation. Your Actual Income,
          Actual Expenses, Loans, and Capital calculations are up to date.
        </p>
        <div className="mt-4">
          <Button variant="outline" size="sm" onClick={onBackToAll}>
            View All Transactions
          </Button>
        </div>
      </Card>
    );
  }

  return (
    <Card className="overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-secondary/40 px-4 py-3">
        <div>
          <h2 className="text-sm font-semibold text-foreground">
            Classification Review Queue ({reviewTransactions.length})
          </h2>
          <p className="text-xs text-muted-foreground">
            Only transactions awaiting Financial Treatment confirmation appear here. Category is
            optional — confirm treatment directly or apply to similar transactions.
          </p>
        </div>
      </div>

      <div className="divide-y divide-border">
        {reviewTransactions.map((tx) => {
          const acc = accountMap.get(tx.accountId);
          const ent = resolveTransactionEntity(tx, entities, entityMap);
          const entGroup = ent?.groupId ? groupMap.get(ent.groupId) : undefined;
          const selectedCls = getRowClassification(tx);
          const selectedCatId = getRowCategoryId(tx);
          const suggestedMeta = tx.suggestedClassification
            ? getClassificationMeta(tx.suggestedClassification)
            : undefined;

          return (
            <div
              key={tx.id}
              className="grid grid-cols-1 gap-4 px-4 py-4 transition-colors hover:bg-secondary/20 lg:grid-cols-12 lg:items-start"
            >
              {/* Zone 1: Transaction Identity (Person / Merchant, Date, Bank, Type, Amount) */}
              <div className="space-y-1.5 lg:col-span-5">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-sm font-semibold text-foreground">
                      {ent?.name || tx.beneficiary}
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                      <span className="font-mono tabular-nums">{formatDateDisplay(tx.date)}</span>
                      <span aria-hidden="true">·</span>
                      <span>
                        {tx.bankName}
                        {acc?.customName ? ` (${acc.customName})` : ''}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span className="font-medium text-foreground">{tx.transactionType}</span>
                      {entGroup && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="text-primary">{entGroup.name}</span>
                        </>
                      )}
                    </div>
                  </div>
                  <div className="shrink-0 text-right font-mono text-sm font-semibold tabular-nums">
                    {tx.debit > 0 ? (
                      <span className="text-foreground">-{formatINR(tx.debit)}</span>
                    ) : (
                      <span className="text-emerald-600 dark:text-emerald-400">
                        +{formatINR(tx.credit)}
                      </span>
                    )}
                    <div className="text-[10px] font-normal text-muted-foreground">
                      {tx.debit > 0 ? 'Debit' : 'Credit'}
                    </div>
                  </div>
                </div>

                <div className="truncate text-xs text-foreground" title={tx.description}>
                  {tx.description}
                </div>
                <div
                  className="truncate font-mono text-[11px] text-muted-foreground"
                  title={tx.originalNarration}
                >
                  {tx.originalNarration}
                </div>
                {tx.classificationReason && (
                  <div className="text-[11px] text-amber-700 dark:text-amber-400">
                    {tx.classificationReason}
                  </div>
                )}
              </div>

              {/* Zone 2: Financial Treatment (Required) + Expense / Income Category (Optional) */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:col-span-5">
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <label
                      htmlFor={`rev-cls-${tx.id}`}
                      className="text-[11px] font-medium text-muted-foreground"
                    >
                      Financial Treatment *
                    </label>
                    {suggestedMeta && (
                      <span className="text-[11px] text-amber-700 dark:text-amber-400">
                        Suggested: {suggestedMeta.shortLabel}
                      </span>
                    )}
                  </div>
                  <SelectNative
                    id={`rev-cls-${tx.id}`}
                    value={selectedCls}
                    onChange={(e) =>
                      setDraftClassifications((prev) => ({
                        ...prev,
                        [tx.id]: e.target.value as FinancialClassification,
                      }))
                    }
                    className="h-8 text-xs"
                  >
                    {FINANCIAL_CLASSIFICATIONS.filter((c) => c.id !== 'unclassified').map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.label}
                      </option>
                    ))}
                  </SelectNative>
                  <p className="text-[11px] text-muted-foreground leading-snug">
                    {getClassificationMeta(selectedCls).description}
                  </p>
                </div>

                <div>
                  <SmartCategoryPicker
                    id={`rev-cat-${tx.id}`}
                    label="Expense / Income Category (Optional)"
                    classification={selectedCls}
                    categories={categories}
                    value={selectedCatId}
                    onChange={(nextCatId) =>
                      setDraftCategories((prev) => ({ ...prev, [tx.id]: nextCatId }))
                    }
                    compact
                    showHelper={false}
                  />
                </div>
              </div>

              {/* Zone 3: Direct Actions */}
              <div className="flex flex-wrap items-center justify-end gap-2 lg:col-span-2 lg:flex-col lg:items-stretch">
                <Button
                  size="sm"
                  className="h-8 text-xs whitespace-nowrap"
                  disabled={confirmingId === tx.id}
                  onClick={() => handleConfirmSingle(tx)}
                >
                  <Check className="h-3.5 w-3.5" />
                  {confirmingId === tx.id ? 'Confirming...' : 'Confirm'}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  className="h-8 text-xs whitespace-nowrap"
                  onClick={() => onOpenBulkClassify(tx, selectedCls, selectedCatId)}
                >
                  <Layers className="h-3.5 w-3.5" />
                  Similar &amp; Rule
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 text-xs text-muted-foreground whitespace-nowrap"
                  onClick={() => onOpenEdit(tx)}
                >
                  <Edit3 className="h-3 w-3" />
                  Full Edit
                </Button>
              </div>
            </div>
          );
        })}
      </div>
    </Card>
  );
}
