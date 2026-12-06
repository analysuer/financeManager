import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Check, ShieldAlert, Sparkles } from 'lucide-react';
import { toast } from 'sonner';
import type {
  Category,
  FinancialClassification,
  RuleMatchField,
  RuleMatchType,
  Transaction,
} from '../types/finance';
import {
  FINANCIAL_CLASSIFICATIONS,
  getClassificationMeta,
  getEffectiveClassification,
} from '../lib/engine/accountingEngine';
import {
  computeRuleConfidenceScore,
  createOrUpdateCategorizationRule,
  findSimilarTransactions,
  previewRuleMatches,
  suggestRuleDraftFromTransaction,
} from '../lib/engine/categorizationEngine';
import {
  bulkUpdateTransactionClassification,
  updateTransactionClassification,
} from '../lib/engine/loanEngine';
import { formatDateDisplay, formatINR } from '../lib/utils';
import { SmartCategoryPicker } from './SmartCategoryPicker';
import { Button } from './ui/button';
import { Input, Label, SelectNative } from './ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from './ui/dialog';

interface BulkClassifyModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  transaction: Transaction | null;
  initialClassification?: FinancialClassification;
  initialCategoryId?: string;
  categories: Category[];
  allTransactions: Transaction[];
  onComplete?: () => void;
}

export function BulkClassifyModal({
  open,
  onOpenChange,
  transaction,
  initialClassification,
  initialCategoryId,
  categories,
  allTransactions,
  onComplete,
}: BulkClassifyModalProps) {
  const [classification, setClassification] = useState<FinancialClassification>('actual_expense');
  const [categoryId, setCategoryId] = useState<string>('');
  const [applyBulkSimilar, setApplyBulkSimilar] = useState<boolean>(true);
  const [selectedMatchIds, setSelectedMatchIds] = useState<Set<string>>(new Set());
  const [saveRule, setSaveRule] = useState<boolean>(true);

  const [ruleField, setRuleField] = useState<RuleMatchField>('beneficiary');
  const [ruleMatchType, setRuleMatchType] = useState<RuleMatchType>('contains');
  const [rulePattern, setRulePattern] = useState<string>('');
  const [ruleDirection, setRuleDirection] = useState<'all' | 'debit' | 'credit'>('debit');
  const [ruleConfidence, setRuleConfidence] = useState<'high' | 'review'>('high');
  const [isPersonRule, setIsPersonRule] = useState<boolean>(false);
  const [saving, setSaving] = useState(false);

  const similarMatches = useMemo(() => {
    if (!transaction) return [];
    return findSimilarTransactions(transaction, allTransactions);
  }, [transaction, allTransactions]);

  const highMatches = useMemo(
    () => similarMatches.filter((m) => m.confidence === 'high'),
    [similarMatches]
  );
  const uncertainMatches = useMemo(
    () => similarMatches.filter((m) => m.confidence === 'review'),
    [similarMatches]
  );

  useEffect(() => {
    if (!transaction || !open) return;
    const defaultCls =
      initialClassification ||
      transaction.suggestedClassification ||
      getEffectiveClassification(transaction);
    const resolvedCls: FinancialClassification =
      defaultCls === 'unclassified'
        ? transaction.debit > 0
          ? 'actual_expense'
          : 'actual_income'
        : defaultCls;

    setClassification(resolvedCls);
    setCategoryId(initialCategoryId ?? transaction.categoryId ?? '');

    const highIds = new Set(
      similarMatches.filter((m) => m.confidence === 'high').map((m) => m.transaction.id)
    );
    setSelectedMatchIds(highIds);
    setApplyBulkSimilar(similarMatches.length > 0);
    setSaveRule(true);

    const draft = suggestRuleDraftFromTransaction(
      transaction,
      initialCategoryId ?? transaction.categoryId ?? '',
      undefined,
      resolvedCls
    );
    setRuleField(draft.matchField);
    setRuleMatchType(draft.matchType);
    setRulePattern(draft.pattern);
    setRuleDirection(draft.transactionDirection);
    setRuleConfidence(draft.confidence);
    setIsPersonRule(draft.isPersonRule);
  }, [transaction, initialClassification, initialCategoryId, open, similarMatches]);

  const liveRulePreview = useMemo(() => {
    if (!saveRule || !rulePattern.trim()) return null;
    const draft = {
      enabled: true,
      transactionDirection: ruleDirection,
      matchField: ruleField,
      matchType: ruleMatchType,
      pattern: rulePattern.trim(),
      confidence: ruleConfidence,
      isPersonRule,
    };
    const calibration = computeRuleConfidenceScore(draft);
    const preview = previewRuleMatches(draft, allTransactions);
    return {
      ...calibration,
      matchCount: preview.matches.length,
      banksMatched: preview.banksMatched,
    };
  }, [saveRule, rulePattern, ruleDirection, ruleField, ruleMatchType, ruleConfidence, isPersonRule, allTransactions]);

  if (!transaction) return null;

  const toggleMatchId = (id: string) => {
    setSelectedMatchIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleConfirm = async () => {
    if (!classification || classification === 'unclassified') {
      toast.error('Select a Financial Treatment to confirm.');
      return;
    }

    setSaving(true);
    try {
      await updateTransactionClassification(transaction.id, classification, {
        categoryId: categoryId || null,
        reason: 'Confirmed by user',
      });

      let bulkCount = 0;
      if (applyBulkSimilar && selectedMatchIds.size > 0) {
        bulkCount = await bulkUpdateTransactionClassification(
          Array.from(selectedMatchIds),
          classification,
          {
            categoryId: categoryId || undefined,
            reason: `Bulk confirmed with similar transaction (${transaction.beneficiary})`,
          }
        );
      }

      if (saveRule && rulePattern.trim()) {
        const { effectiveConfidence } = computeRuleConfidenceScore({
          matchField: ruleField,
          matchType: ruleMatchType,
          pattern: rulePattern.trim(),
          confidence: ruleConfidence,
          isPersonRule,
        });
        const clsLabel = getClassificationMeta(classification).shortLabel;
        await createOrUpdateCategorizationRule(
          {
            name: `${clsLabel}: ${rulePattern.trim()}`,
            matchField: ruleField,
            matchType: ruleMatchType,
            pattern: rulePattern.trim(),
            transactionDirection: ruleDirection,
            classification,
            categoryId: categoryId || '',
            confidence: effectiveConfidence,
            isPersonRule,
            enabled: true,
          },
          { initialHitIncrement: 1 + bulkCount }
        );
      }

      const clsLabel = getClassificationMeta(classification).label;
      const totalUpdated = 1 + bulkCount;
      const parts = [
        `Confirmed "${clsLabel}" on ${totalUpdated} transaction${totalUpdated === 1 ? '' : 's'}`,
      ];
      if (saveRule && rulePattern.trim()) {
        parts.push('saved automatic rule for future imports');
      }
      toast.success(`${parts.join(' · ')}.`);
      onOpenChange(false);
      onComplete?.();
    } catch {
      toast.error('Failed to save classification.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[88vh] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Bulk Classify Similar &amp; Create Rule</DialogTitle>
          <DialogDescription>
            Confirm Financial Treatment for this transaction, optionally apply it to matching historical records, and save a reusable rule. Category is optional.
          </DialogDescription>
        </DialogHeader>

        {/* Source Transaction Summary */}
        <div className="rounded-md border border-border bg-secondary/40 p-3.5 text-sm">
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0">
              <div className="font-medium text-foreground">{transaction.beneficiary}</div>
              <div className="mt-0.5 truncate font-mono text-xs text-muted-foreground">
                {transaction.originalNarration}
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <span className="font-mono tabular-nums">{formatDateDisplay(transaction.date)}</span>
                <span>·</span>
                <span>{transaction.bankName}</span>
                <span>·</span>
                <span>{transaction.transactionType}</span>
                {transaction.upiId && (
                  <>
                    <span>·</span>
                    <span className="font-mono text-foreground">{transaction.upiId}</span>
                  </>
                )}
              </div>
            </div>
            <div className="shrink-0 text-right font-mono text-sm font-semibold tabular-nums">
              {transaction.debit > 0 ? (
                <span className="text-foreground">-{formatINR(transaction.debit)}</span>
              ) : (
                <span className="text-emerald-600 dark:text-emerald-400">
                  +{formatINR(transaction.credit)}
                </span>
              )}
            </div>
          </div>
        </div>

        {/* Financial Treatment (Required) + Category (Optional) */}
        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="bulk-cls-select">Financial Treatment *</Label>
            <SelectNative
              id="bulk-cls-select"
              value={classification}
              onChange={(e) => setClassification(e.target.value as FinancialClassification)}
            >
              {FINANCIAL_CLASSIFICATIONS.filter((c) => c.id !== 'unclassified').map((c) => (
                <option key={c.id} value={c.id}>
                  {c.label}
                </option>
              ))}
            </SelectNative>
            <p className="text-[11px] text-muted-foreground">
              {getClassificationMeta(classification).description}
            </p>
          </div>

          <SmartCategoryPicker
            id="bulk-cls-category"
            classification={classification}
            categories={categories}
            value={categoryId}
            onChange={setCategoryId}
          />
        </div>

        {/* Similar Historical Transactions */}
        <div className="space-y-2 border-t border-border pt-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="flex cursor-pointer items-center gap-2 text-xs font-medium text-foreground">
              <input
                type="checkbox"
                checked={applyBulkSimilar}
                disabled={similarMatches.length === 0}
                onChange={(e) => setApplyBulkSimilar(e.target.checked)}
                className="accent-primary"
              />
              <span>
                Also classify similar historical transactions ({selectedMatchIds.size} of{' '}
                {similarMatches.length} selected)
              </span>
            </label>
            {applyBulkSimilar && similarMatches.length > 0 && (
              <div className="flex items-center gap-3 text-xs">
                <button
                  type="button"
                  className="text-primary hover:underline cursor-pointer"
                  onClick={() =>
                    setSelectedMatchIds(new Set(highMatches.map((m) => m.transaction.id)))
                  }
                >
                  High only ({highMatches.length})
                </button>
                <button
                  type="button"
                  className="text-muted-foreground hover:text-foreground hover:underline cursor-pointer"
                  onClick={() =>
                    setSelectedMatchIds(new Set(similarMatches.map((m) => m.transaction.id)))
                  }
                >
                  Select all
                </button>
                <button
                  type="button"
                  className="text-muted-foreground hover:text-foreground hover:underline cursor-pointer"
                  onClick={() => setSelectedMatchIds(new Set())}
                >
                  Clear
                </button>
              </div>
            )}
          </div>

          {similarMatches.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              No other similar historical transactions found across your accounts.
            </p>
          ) : (
            applyBulkSimilar && (
              <div className="max-h-48 divide-y divide-border overflow-y-auto rounded-md border border-border">
                {highMatches.map((m) => (
                  <label
                    key={m.transaction.id}
                    className="flex cursor-pointer items-center justify-between gap-3 px-3 py-2 text-xs hover:bg-secondary/40"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <input
                        type="checkbox"
                        checked={selectedMatchIds.has(m.transaction.id)}
                        onChange={() => toggleMatchId(m.transaction.id)}
                        className="accent-primary"
                      />
                      <div className="min-w-0">
                        <div className="truncate font-medium text-foreground">
                          {m.transaction.beneficiary}{' '}
                          <span className="font-normal text-muted-foreground">
                            · {formatDateDisplay(m.transaction.date)} · {m.transaction.bankName}
                          </span>
                        </div>
                        <div className="truncate text-[11px] text-muted-foreground">
                          <span className="font-mono font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
                            {m.confidenceScore}%
                          </span>{' '}
                          · {m.reason}
                        </div>
                      </div>
                    </div>
                    <span className="shrink-0 font-mono tabular-nums text-foreground">
                      {m.transaction.debit > 0
                        ? `-${formatINR(m.transaction.debit)}`
                        : `+${formatINR(m.transaction.credit)}`}
                    </span>
                  </label>
                ))}
                {uncertainMatches.map((m) => (
                  <label
                    key={m.transaction.id}
                    className="flex cursor-pointer items-center justify-between gap-3 px-3 py-2 text-xs hover:bg-secondary/40"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <input
                        type="checkbox"
                        checked={selectedMatchIds.has(m.transaction.id)}
                        onChange={() => toggleMatchId(m.transaction.id)}
                        className="accent-primary"
                      />
                      <div className="min-w-0">
                        <div className="truncate font-medium text-foreground">
                          {m.transaction.beneficiary}{' '}
                          <span className="font-normal text-muted-foreground">
                            · {formatDateDisplay(m.transaction.date)} · {m.transaction.bankName}
                          </span>
                        </div>
                        <div className="flex items-center gap-1 text-[11px] text-amber-700 dark:text-amber-400">
                          <AlertTriangle className="h-3 w-3 shrink-0" />
                          <span className="font-mono font-semibold tabular-nums">
                            {m.confidenceScore}%
                          </span>
                          <span>·</span>
                          <span className="truncate">{m.reason}</span>
                        </div>
                      </div>
                    </div>
                    <span className="shrink-0 font-mono tabular-nums text-foreground">
                      {m.transaction.debit > 0
                        ? `-${formatINR(m.transaction.debit)}`
                        : `+${formatINR(m.transaction.credit)}`}
                    </span>
                  </label>
                ))}
              </div>
            )
          )}
        </div>

        {/* Optional Automatic Rule for Future Imports */}
        <div className="space-y-3 border-t border-border pt-3.5">
          <div className="flex items-center justify-between gap-2">
            <label className="flex cursor-pointer items-center gap-2 text-xs font-medium text-foreground">
              <input
                type="checkbox"
                checked={saveRule}
                onChange={(e) => setSaveRule(e.target.checked)}
                className="accent-primary"
              />
              <Sparkles className="h-3.5 w-3.5 text-primary" />
              <span>Save automatic rule for future imports</span>
            </label>
            {liveRulePreview && (
              <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                Matches {liveRulePreview.matchCount} tx ·{' '}
                {liveRulePreview.effectiveConfidence === 'high' ? 'Auto-Apply' : 'Suggest for Review'}
              </span>
            )}
          </div>

          {saveRule && (
            <div className="space-y-3 rounded-md border border-border p-3">
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-4">
                <div className="space-y-1">
                  <Label htmlFor="brule-field" className="text-[11px]">
                    Match Field
                  </Label>
                  <SelectNative
                    id="brule-field"
                    value={ruleField}
                    onChange={(e) => setRuleField(e.target.value as RuleMatchField)}
                    className="h-8 text-xs"
                  >
                    <option value="upiId">UPI ID</option>
                    <option value="beneficiary">Person / Merchant</option>
                    <option value="normalizedNarration">Narration</option>
                    <option value="referenceNo">Reference Prefix</option>
                    <option value="any">Any Field</option>
                  </SelectNative>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="brule-type" className="text-[11px]">
                    Condition
                  </Label>
                  <SelectNative
                    id="brule-type"
                    value={ruleMatchType}
                    onChange={(e) => setRuleMatchType(e.target.value as RuleMatchType)}
                    className="h-8 text-xs"
                  >
                    <option value="exact">Exact match</option>
                    <option value="contains">Contains</option>
                    <option value="startsWith">Starts with</option>
                  </SelectNative>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="brule-pattern" className="text-[11px]">
                    Match Value
                  </Label>
                  <Input
                    id="brule-pattern"
                    value={rulePattern}
                    onChange={(e) => setRulePattern(e.target.value)}
                    className="h-8 text-xs"
                    placeholder="Pattern..."
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="brule-dir" className="text-[11px]">
                    Direction
                  </Label>
                  <SelectNative
                    id="brule-dir"
                    value={ruleDirection}
                    onChange={(e) =>
                      setRuleDirection(e.target.value as 'all' | 'debit' | 'credit')
                    }
                    className="h-8 text-xs"
                  >
                    <option value="debit">Debits only</option>
                    <option value="credit">Credits only</option>
                    <option value="all">Both Dr &amp; Cr</option>
                  </SelectNative>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <label className="flex cursor-pointer items-center gap-2 text-muted-foreground">
                  <input
                    type="checkbox"
                    checked={isPersonRule}
                    onChange={(e) => setIsPersonRule(e.target.checked)}
                    className="accent-primary"
                  />
                  <span>Person transfer (fuzzy names stay in review)</span>
                </label>
                <SelectNative
                  value={ruleConfidence}
                  onChange={(e) => setRuleConfidence(e.target.value as 'high' | 'review')}
                  className="h-7 w-44 text-xs"
                  aria-label="Rule action"
                >
                  <option value="high">Apply automatically</option>
                  <option value="review">Suggest in review queue</option>
                </SelectNative>
              </div>

              {isPersonRule && ruleField !== 'upiId' && ruleMatchType !== 'exact' && (
                <div className="flex items-center gap-1.5 text-[11px] text-amber-600 dark:text-amber-400">
                  <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
                  <span>
                    Person safety guard active: partial person-name rules will ask for confirmation.
                  </span>
                </div>
              )}
            </div>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button onClick={handleConfirm} disabled={saving}>
            <Check className="h-4 w-4" />
            {saving ? 'Saving...' : 'Confirm & Apply'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
