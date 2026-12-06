import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Check, ShieldAlert, Sparkles } from 'lucide-react';
import { toast } from 'sonner';
import { db } from '../db/database';
import type { Category, RuleMatchField, RuleMatchType, Transaction } from '../types/finance';
import {
  computeRuleConfidenceScore,
  createOrUpdateCategorizationRule,
  detectCanonicalBrandFromPattern,
  findSimilarTransactions,
  previewRuleMatches,
  suggestRuleDraftFromTransaction,
} from '../lib/engine/categorizationEngine';
import { getEffectiveClassification } from '../lib/engine/accountingEngine';
import { formatDateDisplay, formatINR } from '../lib/utils';
import { SmartCategoryPicker } from './SmartCategoryPicker';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from './ui/dialog';
import { Button } from './ui/button';
import { Input, Label, SelectNative } from './ui/input';

interface SmartCategorizeModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  transaction: Transaction | null;
  initialCategoryId?: string;
  categories: Category[];
  allTransactions: Transaction[];
  onComplete?: () => void;
}

export function SmartCategorizeModal({
  open,
  onOpenChange,
  transaction,
  initialCategoryId,
  categories,
  allTransactions,
  onComplete,
}: SmartCategorizeModalProps) {
  const [categoryId, setCategoryId] = useState<string>('');
  const [subcategory, setSubcategory] = useState<string>('');
  const [applyMode, setApplyMode] = useState<'single' | 'historical' | 'historical_and_rule'>('single');
  const [selectedMatchIds, setSelectedMatchIds] = useState<Set<string>>(new Set());
  const [queueUncertainForReview, setQueueUncertainForReview] = useState<boolean>(true);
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

  const selectedCategory = useMemo(
    () => categories.find((c) => c.id === categoryId),
    [categories, categoryId]
  );

  useEffect(() => {
    if (!transaction || !open) return;
    const catId =
      initialCategoryId ||
      transaction.categoryId ||
      transaction.suggestedCategoryId ||
      categories[0]?.id ||
      '';
    setCategoryId(catId);
    setSubcategory(transaction.subcategory || '');

    // Pre-select ONLY high-confidence matches; uncertain/person-name matches stay unchecked by default!
    const highIds = new Set(
      similarMatches.filter((m) => m.confidence === 'high').map((m) => m.transaction.id)
    );
    setSelectedMatchIds(highIds);
    setQueueUncertainForReview(true);
    setApplyMode(similarMatches.length > 0 ? 'historical_and_rule' : 'single');

    const draft = suggestRuleDraftFromTransaction(transaction, catId);
    setRuleField(draft.matchField);
    setRuleMatchType(draft.matchType);
    setRulePattern(draft.pattern);
    setRuleDirection(draft.transactionDirection);
    setRuleConfidence(draft.confidence);
    setIsPersonRule(draft.isPersonRule);
  }, [transaction, initialCategoryId, open, categories, similarMatches]);

  const liveRulePreview = useMemo(() => {
    if (applyMode !== 'historical_and_rule' || !rulePattern.trim()) return null;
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
    const brandAlias =
      !isPersonRule &&
      ruleMatchType === 'contains' &&
      (ruleField === 'any' || ruleField === 'beneficiary' || ruleField === 'normalizedNarration')
        ? detectCanonicalBrandFromPattern(rulePattern.trim())
        : undefined;
    return {
      ...calibration,
      matchCount: preview.matches.length,
      banksMatched: preview.banksMatched,
      brandAlias,
    };
  }, [
    applyMode,
    rulePattern,
    ruleDirection,
    ruleField,
    ruleMatchType,
    ruleConfidence,
    isPersonRule,
    allTransactions,
  ]);

  if (!transaction) return null;

  const toggleMatchId = (id: string) => {
    setSelectedMatchIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const uncheckedUncertainCount = uncertainMatches.filter(
    (m) => !selectedMatchIds.has(m.transaction.id) && !m.transaction.categoryId
  ).length;

  const handleSave = async () => {
    if (!categoryId) {
      toast.error('Please choose a category first.');
      return;
    }

    setSaving(true);
    try {
      let updatedCount = 1;
      let queuedCount = 0;
      const matchLookup = new Map(similarMatches.map((m) => [m.transaction.id, m]));

      await db.transaction('rw', [db.transactions], async () => {
        await db.transactions.update(transaction.id, {
          categoryId,
          subcategory: subcategory || undefined,
          categoryConfidence: 'manual',
          confidenceScore: 100,
          matchReason: 'Manually categorized',
          suggestedCategoryId: undefined,
          suggestedRuleId: undefined,
        });

        if (applyMode === 'historical' || applyMode === 'historical_and_rule') {
          for (const matchId of selectedMatchIds) {
            const matchObj = matchLookup.get(matchId);
            await db.transactions.update(matchId, {
              categoryId,
              subcategory: subcategory || undefined,
              categoryConfidence: 'manual',
              confidenceScore: matchObj ? matchObj.confidenceScore : 100,
              matchReason: matchObj
                ? `Bulk categorized (${matchObj.confidenceScore}% · ${matchObj.reason})`
                : 'Bulk categorized',
              suggestedCategoryId: undefined,
              suggestedRuleId: undefined,
            });
            updatedCount++;
          }

          // Route unchecked uncertain uncategorized matches to Review Queue for explicit manual approval
          if (queueUncertainForReview) {
            for (const m of uncertainMatches) {
              if (selectedMatchIds.has(m.transaction.id)) continue;
              if (m.transaction.categoryId && m.transaction.categoryConfidence === 'manual') continue;
              if (m.transaction.categoryId && m.transaction.categoryConfidence === 'high') continue;
              await db.transactions.update(m.transaction.id, {
                categoryConfidence: 'review',
                confidenceScore: m.confidenceScore,
                matchReason: m.reason,
                suggestedCategoryId: categoryId,
              });
              queuedCount++;
            }
          }
        }
      });

      if (applyMode === 'historical_and_rule' && rulePattern.trim()) {
        const { effectiveConfidence } = computeRuleConfidenceScore({
          matchField: ruleField,
          matchType: ruleMatchType,
          pattern: rulePattern.trim(),
          confidence: ruleConfidence,
          isPersonRule,
        });

        await createOrUpdateCategorizationRule(
          {
            name: `${selectedCategory?.name || 'Rule'}: ${rulePattern.trim()}`,
            matchField: ruleField,
            matchType: ruleMatchType,
            pattern: rulePattern.trim(),
            transactionDirection: ruleDirection,
            categoryId,
            subcategory: subcategory || undefined,
            confidence: effectiveConfidence,
            isPersonRule,
            enabled: true,
          },
          { initialHitIncrement: updatedCount }
        );
      }

      const parts = [
        `Categorized ${updatedCount} transaction${updatedCount > 1 ? 's' : ''}`,
      ];
      if (queuedCount > 0) {
        parts.push(`${queuedCount} uncertain match${queuedCount > 1 ? 'es' : ''} sent to Review Queue`);
      }
      if (applyMode === 'historical_and_rule' && rulePattern.trim()) {
        parts.push('saved reusable rule');
      }

      toast.success(`${parts.join(' · ')}.`);
      onOpenChange(false);
      onComplete?.();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save categorization.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[88vh] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Smart Categorization</DialogTitle>
          <DialogDescription>
            Categorize this transaction, review similar multi-bank historical matches with confidence scores, and optionally save a reusable rule.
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
                <span className="text-red-600 dark:text-red-400">-{formatINR(transaction.debit)}</span>
              ) : (
                <span className="text-emerald-600 dark:text-emerald-400">+{formatINR(transaction.credit)}</span>
              )}
            </div>
          </div>
        </div>

        {/* Category & Subcategory Picker (Smart suggestions driven by Financial Treatment) */}
        <div className="space-y-3">
          <SmartCategoryPicker
            id="smart-cat-select"
            label="Expense / Income Category"
            classification={getEffectiveClassification(transaction)}
            categories={categories}
            value={categoryId}
            onChange={(nextId) => {
              setCategoryId(nextId);
              setSubcategory('');
            }}
          />
          {selectedCategory && selectedCategory.subcategories.length > 0 && (
            <div className="space-y-1">
              <Label htmlFor="smart-subcat-select" className="text-xs text-muted-foreground">
                Subcategory (Optional)
              </Label>
              <SelectNative
                id="smart-subcat-select"
                value={subcategory}
                onChange={(e) => setSubcategory(e.target.value)}
                className="h-8 text-xs"
              >
                <option value="">None</option>
                {selectedCategory.subcategories.map((sub) => (
                  <option key={sub} value={sub}>
                    {sub}
                  </option>
                ))}
              </SelectNative>
            </div>
          )}
        </div>

        {/* Scope Choice: 3 required options */}
        <div className="space-y-2">
          <Label>Apply Scope</Label>
          <div className="grid grid-cols-1 gap-2">
            <label className="flex cursor-pointer items-start gap-3 rounded-md border border-border p-3 hover:bg-secondary/40">
              <input
                type="radio"
                name="applyMode"
                checked={applyMode === 'single'}
                onChange={() => setApplyMode('single')}
                className="mt-1 accent-primary"
              />
              <div className="text-sm">
                <div className="font-medium text-foreground">Categorize only this transaction</div>
                <div className="text-xs text-muted-foreground">
                  No other historical records or future rules will be modified.
                </div>
              </div>
            </label>

            <label className="flex cursor-pointer items-start gap-3 rounded-md border border-border p-3 hover:bg-secondary/40">
              <input
                type="radio"
                name="applyMode"
                checked={applyMode === 'historical'}
                onChange={() => setApplyMode('historical')}
                className="mt-1 accent-primary"
              />
              <div className="text-sm">
                <div className="font-medium text-foreground">
                  Apply to matching historical transactions ({selectedMatchIds.size} selected ·{' '}
                  {highMatches.length} high-confidence, {uncertainMatches.length} uncertain)
                </div>
                <div className="text-xs text-muted-foreground">
                  Bulk-categorizes checked historical matches across all bank accounts.
                </div>
              </div>
            </label>

            <label className="flex cursor-pointer items-start gap-3 rounded-md border border-border p-3 hover:bg-secondary/40">
              <input
                type="radio"
                name="applyMode"
                checked={applyMode === 'historical_and_rule'}
                onChange={() => setApplyMode('historical_and_rule')}
                className="mt-1 accent-primary"
              />
              <div className="text-sm">
                <div className="flex items-center gap-1.5 font-medium text-foreground">
                  <Sparkles className="h-3.5 w-3.5 text-primary" />
                  Apply to historical matches &amp; automatically categorize future imports
                </div>
                <div className="text-xs text-muted-foreground">
                  Saves a reusable rule across all banks for future statement imports.
                </div>
              </div>
            </label>
          </div>
        </div>

        {/* Similar Historical Transactions Checklist Split by Confidence */}
        {(applyMode === 'historical' || applyMode === 'historical_and_rule') &&
          similarMatches.length > 0 && (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Label>
                  Similar Historical Transactions ({similarMatches.length} across{' '}
                  {new Set(similarMatches.map((m) => m.transaction.bankName)).size} bank
                  {new Set(similarMatches.map((m) => m.transaction.bankName)).size === 1 ? '' : 's'})
                </Label>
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
              </div>

              <div className="max-h-52 divide-y divide-border overflow-y-auto rounded-md border border-border">
                {highMatches.length > 0 && (
                  <div className="bg-secondary/40 px-3 py-1.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
                    High-Confidence Matches (85%–99% · Pre-selected)
                  </div>
                )}
                {highMatches.map((m) => {
                  const checked = selectedMatchIds.has(m.transaction.id);
                  return (
                    <label
                      key={m.transaction.id}
                      className="flex cursor-pointer items-center justify-between gap-3 px-3 py-2 text-xs hover:bg-secondary/40"
                    >
                      <div className="flex min-w-0 items-center gap-2.5">
                        <input
                          type="checkbox"
                          checked={checked}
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
                          <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                            <span className="font-mono font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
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
                  );
                })}

                {uncertainMatches.length > 0 && (
                  <div className="bg-amber-50/70 px-3 py-1.5 text-[11px] font-medium text-amber-800 dark:bg-amber-950/30 dark:text-amber-300">
                    Uncertain Matches (50%–84% · Manual Approval Required — Unchecked by Default)
                  </div>
                )}
                {uncertainMatches.map((m) => {
                  const checked = selectedMatchIds.has(m.transaction.id);
                  return (
                    <label
                      key={m.transaction.id}
                      className="flex cursor-pointer items-center justify-between gap-3 px-3 py-2 text-xs hover:bg-secondary/40"
                    >
                      <div className="flex min-w-0 items-center gap-2.5">
                        <input
                          type="checkbox"
                          checked={checked}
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
                          <div className="flex items-center gap-1.5 text-[11px] text-amber-700 dark:text-amber-400">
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
                  );
                })}
              </div>

              {uncheckedUncertainCount > 0 && (
                <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                  <input
                    type="checkbox"
                    checked={queueUncertainForReview}
                    onChange={(e) => setQueueUncertainForReview(e.target.checked)}
                    className="accent-primary"
                  />
                  <span>
                    Send {uncheckedUncertainCount} unchecked uncertain match
                    {uncheckedUncertainCount > 1 ? 'es' : ''} to the Review Queue for manual approval later
                  </span>
                </label>
              )}
            </div>
          )}

        {/* Future Rule Configuration + Live Multi-Bank Preview */}
        {applyMode === 'historical_and_rule' && (
          <div className="space-y-3 rounded-md border border-border p-3.5">
            <div className="flex items-center justify-between gap-2">
              <div className="text-xs font-semibold text-foreground">Reusable Rule Settings</div>
              {liveRulePreview && (
                <div className="font-mono text-xs tabular-nums">
                  <span
                    className={
                      liveRulePreview.effectiveConfidence === 'high'
                        ? 'font-semibold text-emerald-600 dark:text-emerald-400'
                        : 'font-semibold text-amber-600 dark:text-amber-400'
                    }
                  >
                    {liveRulePreview.score}% ·{' '}
                    {liveRulePreview.effectiveConfidence === 'high'
                      ? 'Auto-Apply'
                      : 'Review Queue'}
                  </span>
                </div>
              )}
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-4">
              <div className="space-y-1">
                <Label htmlFor="rule-field">Match Field</Label>
                <SelectNative
                  id="rule-field"
                  value={ruleField}
                  onChange={(e) => setRuleField(e.target.value as RuleMatchField)}
                >
                  <option value="upiId">UPI ID</option>
                  <option value="beneficiary">Beneficiary / Merchant</option>
                  <option value="normalizedNarration">Normalized Narration</option>
                  <option value="referenceNo">Reference Prefix</option>
                  <option value="any">Any Field (Multi-Bank)</option>
                </SelectNative>
              </div>
              <div className="space-y-1">
                <Label htmlFor="rule-match-type">Condition</Label>
                <SelectNative
                  id="rule-match-type"
                  value={ruleMatchType}
                  onChange={(e) => setRuleMatchType(e.target.value as RuleMatchType)}
                >
                  <option value="exact">Exact match</option>
                  <option value="contains">Contains</option>
                  <option value="startsWith">Starts with</option>
                </SelectNative>
              </div>
              <div className="space-y-1">
                <Label htmlFor="rule-pattern">Match Value</Label>
                <Input
                  id="rule-pattern"
                  value={rulePattern}
                  onChange={(e) => setRulePattern(e.target.value)}
                  placeholder="e.g. swiggy@icici"
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="rule-direction">Direction</Label>
                <SelectNative
                  id="rule-direction"
                  value={ruleDirection}
                  onChange={(e) =>
                    setRuleDirection(e.target.value as 'all' | 'debit' | 'credit')
                  }
                >
                  <option value="debit">Debits only</option>
                  <option value="credit">Credits only</option>
                  <option value="all">Both Dr &amp; Cr</option>
                </SelectNative>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 pt-1 text-xs">
              <label className="flex cursor-pointer items-center gap-2 text-muted-foreground">
                <input
                  type="checkbox"
                  checked={isPersonRule}
                  onChange={(e) => setIsPersonRule(e.target.checked)}
                  className="accent-primary"
                />
                <span>Person transfer (fuzzy names always route to Review Queue)</span>
              </label>

              <div className="flex items-center gap-2">
                <span className="text-muted-foreground">Action:</span>
                <SelectNative
                  value={ruleConfidence}
                  onChange={(e) => setRuleConfidence(e.target.value as 'high' | 'review')}
                  className="h-8 w-44 text-xs"
                >
                  <option value="high">Auto-categorize (High)</option>
                  <option value="review">Send to Review Queue</option>
                </SelectNative>
              </div>
            </div>

            {liveRulePreview && (
              <div className="border-t border-border pt-2.5 text-xs text-muted-foreground">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="font-medium text-foreground">
                    Rule preview: matches {liveRulePreview.matchCount} transaction
                    {liveRulePreview.matchCount === 1 ? '' : 's'}
                  </span>
                  {liveRulePreview.banksMatched.length > 0 && (
                    <>
                      <span>·</span>
                      <span>Banks: {liveRulePreview.banksMatched.join(', ')}</span>
                    </>
                  )}
                </div>
                {liveRulePreview.brandAlias && (
                  <div className="mt-1 text-emerald-700 dark:text-emerald-400">
                    Cross-bank merchant alias active for &ldquo;
                    {liveRulePreview.brandAlias.replace(/_/g, ' ')}&rdquo; — automatically catches alternate corporate names across banks.
                  </div>
                )}
                {isPersonRule && ruleField !== 'upiId' && ruleMatchType !== 'exact' && (
                  <div className="mt-1 flex items-center gap-1.5 text-amber-600 dark:text-amber-400">
                    <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
                    <span>
                      Person identity guard active: fuzzy person rules are capped at 62% and require manual approval.
                    </span>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button onClick={handleSave} disabled={saving}>
            <Check className="h-4 w-4" />
            {saving ? 'Applying...' : 'Confirm Categorization'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
