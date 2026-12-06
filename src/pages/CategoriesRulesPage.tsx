import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Edit3,
  FlaskConical,
  Play,
  Plus,
  ShieldAlert,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { db } from '../db/database';
import type {
  CategorizationRule,
  Category,
  RuleMatchField,
  RuleMatchType,
  Transaction,
} from '../types/finance';
import {
  approveReviewTransaction,
  bulkApproveReviewTransactions,
  computeRuleConfidenceScore,
  createOrUpdateCategorizationRule,
  evaluateRulesForTransaction,
  previewRuleMatches,
  runAllRulesOnUncategorized,
} from '../lib/engine/categorizationEngine';
import { parseNarration } from '../lib/parser/narrationParser';
import { getClassificationMeta } from '../lib/engine/accountingEngine';
import { formatDateDisplay, formatINR, generateId } from '../lib/utils';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Button } from '../components/ui/button';
import { Input, Label, SelectNative } from '../components/ui/input';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../components/ui/tabs';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../components/ui/dialog';
import { SmartCategorizeModal } from '../components/SmartCategorizeModal';

interface CategoriesRulesPageProps {
  categories: Category[];
  rules: CategorizationRule[];
  transactions: Transaction[];
}

export function CategoriesRulesPage({
  categories,
  rules,
  transactions,
}: CategoriesRulesPageProps) {
  const [runningRules, setRunningRules] = useState(false);
  const [ruleModalOpen, setRuleModalOpen] = useState(false);
  const [catModalOpen, setCatModalOpen] = useState(false);
  const [smartCatTx, setSmartCatTx] = useState<Transaction | null>(null);
  const [selectedReviewIds, setSelectedReviewIds] = useState<Set<string>>(new Set());

  // Rule Form State
  const [editingRuleId, setEditingRuleId] = useState<string | null>(null);
  const [rName, setRName] = useState('');
  const [rField, setRField] = useState<RuleMatchField>('any');
  const [rType, setRType] = useState<RuleMatchType>('contains');
  const [rPattern, setRPattern] = useState('');
  const [rDirection, setRDirection] = useState<'all' | 'debit' | 'credit'>('debit');
  const [rCategoryId, setRCategoryId] = useState(categories[0]?.id || 'cat_food');
  const [rConfidence, setRConfidence] = useState<'high' | 'review'>('high');
  const [rIsPerson, setRIsPerson] = useState(false);
  const [rApplyNow, setRApplyNow] = useState(true);

  // Rule Simulator State
  const [simNarration, setSimNarration] = useState('');
  const [simDirection, setSimDirection] = useState<'debit' | 'credit'>('debit');

  // Category Form State
  const [cName, setCName] = useState('');
  const [cType, setCType] = useState<Category['type']>('expense');
  const [cColor, setCColor] = useState('#00a878');
  const [cSubcatsText, setCSubcatsText] = useState('');
  const [newSubcatByCatId, setNewSubcatByCatId] = useState<Record<string, string>>({});

  const categoryMap = useMemo(() => new Map(categories.map((c) => [c.id, c])), [categories]);

  const reviewQueue = useMemo(
    () =>
      transactions
        .filter((t) => t.categoryConfidence === 'review' && !t.isInternalTransfer)
        .sort((a, b) => (b.confidenceScore || 0) - (a.confidenceScore || 0) || b.date.localeCompare(a.date)),
    [transactions]
  );

  const uncategorizedCount = useMemo(
    () =>
      transactions.filter(
        (t) => !t.isInternalTransfer && (!t.categoryId || t.categoryConfidence === 'uncategorized')
      ).length,
    [transactions]
  );

  const txCountByCategory = useMemo(() => {
    const map = new Map<string, { count: number; total: number }>();
    for (const tx of transactions) {
      if (!tx.categoryId) continue;
      const cur = map.get(tx.categoryId) || { count: 0, total: 0 };
      cur.count += 1;
      cur.total += tx.debit > 0 ? tx.debit : tx.credit;
      map.set(tx.categoryId, cur);
    }
    return map;
  }, [transactions]);

  const draftRulePreview = useMemo(() => {
    if (!ruleModalOpen || !rPattern.trim()) return null;
    const draft = {
      enabled: true,
      transactionDirection: rDirection,
      matchField: rField,
      matchType: rType,
      pattern: rPattern.trim(),
      confidence: rConfidence,
      isPersonRule: rIsPerson,
    };
    const calibration = computeRuleConfidenceScore(draft);
    const preview = previewRuleMatches(draft, transactions);
    return {
      ...calibration,
      matches: preview.matches,
      banksMatched: preview.banksMatched,
    };
  }, [ruleModalOpen, rPattern, rDirection, rField, rType, rConfidence, rIsPerson, transactions]);

  const simResult = useMemo(() => {
    const raw = simNarration.trim();
    if (!raw) return null;
    const parsed = parseNarration(raw);
    const evalRes = evaluateRulesForTransaction(
      {
        beneficiary: parsed.beneficiary,
        upiId: parsed.upiId,
        normalizedNarration: parsed.normalizedNarration,
        originalNarration: raw,
        referenceNo: parsed.referenceNo,
        debit: simDirection === 'debit' ? 500 : 0,
        credit: simDirection === 'credit' ? 500 : 0,
      },
      rules
    );
    return { parsed, evalRes };
  }, [simNarration, simDirection, rules]);

  const openNewRuleModal = () => {
    setEditingRuleId(null);
    setRName('');
    setRField('any');
    setRType('contains');
    setRPattern('');
    setRDirection('debit');
    setRCategoryId(categories[0]?.id || 'cat_food');
    setRConfidence('high');
    setRIsPerson(false);
    setRApplyNow(true);
    setRuleModalOpen(true);
  };

  const openEditRuleModal = (rule: CategorizationRule) => {
    setEditingRuleId(rule.id);
    setRName(rule.name);
    setRField(rule.matchField);
    setRType(rule.matchType);
    setRPattern(rule.pattern);
    setRDirection(rule.transactionDirection);
    setRCategoryId(rule.categoryId);
    setRConfidence(rule.confidence);
    setRIsPerson(rule.isPersonRule);
    setRApplyNow(false);
    setRuleModalOpen(true);
  };

  const handleRunRules = async () => {
    setRunningRules(true);
    try {
      const res = await runAllRulesOnUncategorized();
      toast.success(
        `Rules executed: ${res.autoCategorized} auto-categorized, ${res.queuedForReview} sent to review queue.`
      );
    } catch {
      toast.error('Failed to execute categorization rules.');
    } finally {
      setRunningRules(false);
    }
  };

  const handleApproveReview = async (tx: Transaction, createExactRule = false) => {
    if (!tx.suggestedCategoryId) return;
    const extra = await approveReviewTransaction(tx, { createExactRule });
    setSelectedReviewIds((prev) => {
      const next = new Set(prev);
      next.delete(tx.id);
      return next;
    });
    if (createExactRule) {
      const extraNote =
        extra.additionalAutoCategorized > 0
          ? ` (+${extra.additionalAutoCategorized} historical auto-matched)`
          : '';
      toast.success(`Approved ${tx.beneficiary} and saved reusable rule${extraNote}.`);
    } else {
      toast.success(`Approved category for ${tx.beneficiary}.`);
    }
  };

  const handleBulkApproveReview = async () => {
    const selectedTxs = reviewQueue.filter((tx) => selectedReviewIds.has(tx.id));
    if (selectedTxs.length === 0) return;
    const count = await bulkApproveReviewTransactions(selectedTxs);
    setSelectedReviewIds(new Set());
    toast.success(`Approved ${count} review queue transaction${count === 1 ? '' : 's'}.`);
  };

  const handleDismissReview = async (tx: Transaction) => {
    await db.transactions.update(tx.id, {
      categoryConfidence: 'uncategorized',
      confidenceScore: undefined,
      matchReason: undefined,
      suggestedCategoryId: undefined,
      suggestedRuleId: undefined,
    });
    setSelectedReviewIds((prev) => {
      const next = new Set(prev);
      next.delete(tx.id);
      return next;
    });
    toast.info('Suggestion dismissed.');
  };

  const toggleReviewSelect = (id: string) => {
    setSelectedReviewIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleCreateRule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!rPattern.trim() || !rCategoryId) {
      toast.error('Please enter a match pattern and target category.');
      return;
    }

    const { effectiveConfidence } = computeRuleConfidenceScore({
      matchField: rField,
      matchType: rType,
      pattern: rPattern.trim(),
      confidence: rConfidence,
      isPersonRule: rIsPerson,
    });

    await createOrUpdateCategorizationRule(
      {
        name: rName.trim() || `${categoryMap.get(rCategoryId)?.name}: ${rPattern.trim()}`,
        matchField: rField,
        matchType: rType,
        pattern: rPattern.trim(),
        transactionDirection: rDirection,
        categoryId: rCategoryId,
        confidence: effectiveConfidence,
        isPersonRule: rIsPerson,
        enabled: true,
      },
      editingRuleId ? { id: editingRuleId } : undefined
    );

    if (rApplyNow) {
      const res = await runAllRulesOnUncategorized();
      toast.success(
        `${editingRuleId ? 'Rule updated' : 'Rule saved'} · ${res.autoCategorized} auto-categorized, ${res.queuedForReview} queued for review.`
      );
    } else {
      toast.success(editingRuleId ? 'Categorization rule updated.' : 'Categorization rule saved for future imports.');
    }

    setRuleModalOpen(false);
    setEditingRuleId(null);
    setRName('');
    setRPattern('');
  };

  const toggleRuleEnabled = async (rule: CategorizationRule) => {
    await db.rules.update(rule.id, { enabled: !rule.enabled });
  };

  const deleteRule = async (ruleId: string) => {
    await db.rules.delete(ruleId);
    toast.success('Rule deleted.');
  };

  const handleCreateCategory = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!cName.trim()) return;
    const subcats = cSubcatsText
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    const newCat: Category = {
      id: generateId('cat'),
      name: cName.trim(),
      type: cType,
      color: cColor,
      subcategories: subcats,
      isDefault: false,
    };
    await db.categories.put(newCat);
    toast.success(`Category "${newCat.name}" created.`);
    setCatModalOpen(false);
    setCName('');
    setCSubcatsText('');
  };

  const handleAddSubcategory = async (cat: Category) => {
    const val = (newSubcatByCatId[cat.id] || '').trim();
    if (!val) return;
    if (cat.subcategories.includes(val)) {
      toast.info('Subcategory already exists.');
      return;
    }
    await db.categories.update(cat.id, {
      subcategories: [...cat.subcategories, val],
    });
    setNewSubcatByCatId((prev) => ({ ...prev, [cat.id]: '' }));
    toast.success(`Added subcategory "${val}" to ${cat.name}.`);
  };

  const handleRemoveSubcategory = async (cat: Category, sub: string) => {
    await db.categories.update(cat.id, {
      subcategories: cat.subcategories.filter((s) => s !== sub),
    });
  };

  return (
    <div className="space-y-6">
      {/* Header Actions */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="font-display text-lg font-semibold text-foreground">
            Smart Categorization &amp; Rules Engine
          </h2>
          <p className="text-sm text-muted-foreground">
            {rules.filter((r) => r.enabled).length} active rules · {reviewQueue.length} items in
            review queue · {uncategorizedCount} uncategorized
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" onClick={handleRunRules} disabled={runningRules}>
            <Play className="h-3.5 w-3.5" />
            {runningRules ? 'Running Rules...' : 'Run Rules Now'}
          </Button>
          <Button onClick={openNewRuleModal}>
            <Plus className="h-4 w-4" />
            New Rule
          </Button>
        </div>
      </div>

      <Tabs defaultValue={reviewQueue.length > 0 ? 'review' : 'rules'}>
        <TabsList>
          <TabsTrigger value="review">Review Queue ({reviewQueue.length})</TabsTrigger>
          <TabsTrigger value="rules">Reusable Rules ({rules.length})</TabsTrigger>
          <TabsTrigger value="categories">Categories ({categories.length})</TabsTrigger>
        </TabsList>

        {/* TAB 1: REVIEW QUEUE */}
        <TabsContent value="review">
          <Card>
            <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <CardTitle>Uncertain Matches Review Queue</CardTitle>
                <CardDescription>
                  Medium-confidence rule matches (50%–84%) and similar person names require manual approval so BankLens never wrongly assumes two similar names represent the same person.
                </CardDescription>
              </div>
              {reviewQueue.length > 0 && (
                <div className="flex shrink-0 items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      if (selectedReviewIds.size === reviewQueue.length) {
                        setSelectedReviewIds(new Set());
                      } else {
                        setSelectedReviewIds(new Set(reviewQueue.map((tx) => tx.id)));
                      }
                    }}
                    className="text-xs font-medium text-primary hover:underline cursor-pointer"
                  >
                    {selectedReviewIds.size === reviewQueue.length ? 'Clear all' : 'Select all'}
                  </button>
                  {selectedReviewIds.size > 0 && (
                    <Button size="sm" onClick={handleBulkApproveReview}>
                      <Check className="h-3.5 w-3.5" />
                      Approve Selected ({selectedReviewIds.size})
                    </Button>
                  )}
                </div>
              )}
            </CardHeader>
            <CardContent>
              {reviewQueue.length === 0 ? (
                <div className="py-10 text-center text-sm text-muted-foreground">
                  Review queue is clear. No uncertain categorization suggestions waiting for approval.
                </div>
              ) : (
                <div className="divide-y divide-border rounded-md border border-border">
                  {reviewQueue.map((tx) => {
                    const suggested = tx.suggestedCategoryId
                      ? categoryMap.get(tx.suggestedCategoryId)
                      : undefined;
                    const score = tx.confidenceScore ?? 62;
                    return (
                      <div
                        key={tx.id}
                        className="flex flex-col gap-3 p-4 lg:flex-row lg:items-center lg:justify-between"
                      >
                        <div className="flex min-w-0 items-start gap-3">
                          <input
                            type="checkbox"
                            checked={selectedReviewIds.has(tx.id)}
                            onChange={() => toggleReviewSelect(tx.id)}
                            className="mt-1 accent-primary"
                            aria-label={`Select ${tx.beneficiary} for approval`}
                          />
                          <div className="min-w-0 space-y-1">
                            <div className="flex flex-wrap items-center gap-2 text-sm">
                              <span className="font-semibold text-foreground">{tx.beneficiary}</span>
                              <span className="text-muted-foreground">·</span>
                              <span className="font-mono text-xs tabular-nums text-muted-foreground">
                                {formatDateDisplay(tx.date)}
                              </span>
                              <span className="text-muted-foreground">·</span>
                              <span className="text-xs text-muted-foreground">{tx.bankName}</span>
                              {tx.upiId && (
                                <>
                                  <span className="text-muted-foreground">·</span>
                                  <span className="font-mono text-xs text-foreground">{tx.upiId}</span>
                                </>
                              )}
                            </div>
                            <div className="truncate font-mono text-xs text-muted-foreground">
                              {tx.originalNarration}
                            </div>
                            <div className="flex flex-wrap items-center gap-1.5 text-xs text-amber-700 dark:text-amber-400">
                              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                              <span className="font-mono font-semibold tabular-nums">{score}%</span>
                              <span>·</span>
                              <span>
                                Suggested: <strong>{suggested?.name || 'Unknown'}</strong>
                              </span>
                              <span>·</span>
                              <span className="text-muted-foreground">
                                {tx.matchReason || 'Confirm identity before assigning'}
                              </span>
                            </div>
                          </div>
                        </div>

                        <div className="flex flex-wrap shrink-0 items-center gap-2 pl-6 lg:pl-0">
                          <span className="mr-1 font-mono text-sm font-semibold tabular-nums text-foreground">
                            {tx.debit > 0 ? `-${formatINR(tx.debit)}` : `+${formatINR(tx.credit)}`}
                          </span>
                          <Button size="sm" onClick={() => handleApproveReview(tx, false)}>
                            <Check className="h-3.5 w-3.5" />
                            Approve
                          </Button>
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => handleApproveReview(tx, true)}
                            title="Approve and create an exact reusable rule for future imports"
                          >
                            <Sparkles className="h-3.5 w-3.5" />
                            Approve &amp; Save Rule
                          </Button>
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => setSmartCatTx(tx)}
                          >
                            Change
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => handleDismissReview(tx)}
                            aria-label="Dismiss suggestion"
                          >
                            <X className="h-3.5 w-3.5" />
                          </Button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        {/* TAB 2: REUSABLE RULES */}
        <TabsContent value="rules">
          <Card>
            <CardHeader>
              <CardTitle>Active Categorization Rules</CardTitle>
              <CardDescription>
                High-confidence rules (≥85%) apply automatically across all banks. Lower-confidence or fuzzy person rules route to the Review Queue.
              </CardDescription>
            </CardHeader>
            <CardContent>
              {rules.length === 0 ? (
                <div className="py-10 text-center text-sm text-muted-foreground">
                  No rules yet. Categorize any transaction or click &ldquo;New Rule&rdquo; to automate future imports.
                </div>
              ) : (
                <div className="overflow-x-auto rounded-md border border-border">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-border bg-secondary/50 text-muted-foreground">
                      <tr>
                        <th className="px-3 py-2.5 font-medium">Rule Name</th>
                        <th className="px-3 py-2.5 font-medium">Match Condition</th>
                        <th className="px-3 py-2.5 font-medium">Target Category</th>
                        <th className="px-3 py-2.5 font-medium">Confidence &amp; Mode</th>
                        <th className="px-3 py-2.5 text-right font-medium">Hits</th>
                        <th className="px-3 py-2.5 text-right font-medium">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                      {rules.map((rule) => {
                        const cat = categoryMap.get(rule.categoryId);
                        const cal = computeRuleConfidenceScore(rule);
                        return (
                          <tr
                            key={rule.id}
                            className={!rule.enabled ? 'opacity-55' : 'hover:bg-secondary/30'}
                          >
                            <td className="px-3 py-2.5 font-medium text-foreground">
                              {rule.name}
                              {rule.isPersonRule && (
                                <div className="mt-0.5 flex items-center gap-1 text-[11px] text-amber-600 dark:text-amber-400">
                                  <ShieldAlert className="h-3 w-3" /> Person identity guard active
                                </div>
                              )}
                            </td>
                            <td className="px-3 py-2.5 font-mono text-[11px] text-muted-foreground">
                              {rule.matchField} {rule.matchType}{' '}
                              <span className="text-foreground">&ldquo;{rule.pattern}&rdquo;</span>
                              {rule.transactionDirection !== 'all' &&
                                ` (${rule.transactionDirection})`}
                            </td>
                            <td className="px-3 py-2.5">
                              {rule.classification && (
                                <div className="font-medium text-primary">
                                  {getClassificationMeta(rule.classification).shortLabel}
                                </div>
                              )}
                              {cat ? (
                                <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                                  <span
                                    className="h-2 w-2 rounded-xs"
                                    style={{ backgroundColor: cat.color || '#94a3b8' }}
                                  />
                                  {cat.name}
                                </span>
                              ) : rule.classification ? (
                                <span className="text-[11px] text-muted-foreground">
                                  No category (optional)
                                </span>
                              ) : (
                                <span className="text-muted-foreground">Deleted</span>
                              )}
                            </td>
                            <td className="px-3 py-2.5 font-mono tabular-nums">
                              <span
                                className={
                                  cal.effectiveConfidence === 'high'
                                    ? 'font-medium text-emerald-600 dark:text-emerald-400'
                                    : 'font-medium text-amber-600 dark:text-amber-400'
                                }
                              >
                                {cal.score}% ·{' '}
                                {cal.effectiveConfidence === 'high' ? 'Auto-Apply' : 'Review Queue'}
                              </span>
                            </td>
                            <td className="px-3 py-2.5 text-right font-mono tabular-nums text-foreground">
                              {rule.hitCount}
                            </td>
                            <td className="px-3 py-2.5 text-right">
                              <div className="inline-flex items-center gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => toggleRuleEnabled(rule)}
                                  className="text-xs font-medium text-primary hover:underline cursor-pointer"
                                >
                                  {rule.enabled ? 'Disable' : 'Enable'}
                                </button>
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  className="h-7 w-7 text-muted-foreground hover:text-foreground"
                                  onClick={() => openEditRuleModal(rule)}
                                  aria-label={`Edit rule ${rule.name}`}
                                  title="Edit rule"
                                >
                                  <Edit3 className="h-3.5 w-3.5" />
                                </Button>
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  className="h-7 w-7 text-muted-foreground hover:text-destructive"
                                  onClick={() => deleteRule(rule.id)}
                                  aria-label={`Delete rule ${rule.name}`}
                                  title="Delete rule"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </Button>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}

              {/* Interactive Multi-Bank Narration Rule Simulator */}
              <div className="mt-5 rounded-md border border-border bg-secondary/25 p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
                    <FlaskConical className="h-3.5 w-3.5 text-primary" />
                    Test Any Bank Narration Against Active Rules
                  </div>
                  <div className="flex flex-wrap items-center gap-2 text-[11px]">
                    <span className="text-muted-foreground">Try sample:</span>
                    {[
                      {
                        label: 'Axis Bundl/Swiggy',
                        dir: 'debit' as const,
                        text: 'UPI/P2M/630944556677/BUNDL TECHNOLOGIES PVT LTD/order',
                      },
                      {
                        label: 'Kotak POS Swiggy',
                        dir: 'debit' as const,
                        text: 'POS 524109XXXXXX8811 SWIGGY BANGALORE IN',
                      },
                      {
                        label: 'PNB Rahul Verma',
                        dir: 'debit' as const,
                        text: 'UPI/DR/631340404040/RAHUL VERMA/rahul.verma99@ybl/Cricket',
                      },
                      {
                        label: 'HDFC Salary NEFT',
                        dir: 'credit' as const,
                        text: 'NEFT CR-VERIDIAN SYSTEMS PVT LTD-SALARY-HDFCN2662500192',
                      },
                    ].map((ex) => (
                      <button
                        key={ex.label}
                        type="button"
                        onClick={() => {
                          setSimNarration(ex.text);
                          setSimDirection(ex.dir);
                        }}
                        className="text-primary hover:underline cursor-pointer whitespace-nowrap shrink-0"
                      >
                        {ex.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="flex flex-col gap-2 sm:flex-row">
                  <Input
                    value={simNarration}
                    onChange={(e) => setSimNarration(e.target.value)}
                    placeholder="Paste any HDFC, SBI, ICICI, Axis, Kotak, or PNB narration to test rule matching & confidence..."
                    className="h-8 flex-1 font-mono text-xs"
                  />
                  <SelectNative
                    value={simDirection}
                    onChange={(e) => setSimDirection(e.target.value as 'debit' | 'credit')}
                    className="h-8 w-28 text-xs"
                    aria-label="Simulated transaction direction"
                  >
                    <option value="debit">Debit</option>
                    <option value="credit">Credit</option>
                  </SelectNative>
                </div>

                {simResult && (
                  <div className="space-y-1.5 border-t border-border pt-2.5 text-xs">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-muted-foreground">
                      <span>
                        Parsed Beneficiary:{' '}
                        <strong className="text-foreground">{simResult.parsed.beneficiary}</strong>
                      </span>
                      <span>·</span>
                      <span>Type: {simResult.parsed.transactionType}</span>
                      {simResult.parsed.upiId && (
                        <>
                          <span>·</span>
                          <span className="font-mono text-foreground">
                            UPI: {simResult.parsed.upiId}
                          </span>
                        </>
                      )}
                    </div>
                    {simResult.evalRes.matchedRule ? (
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <span
                          className={
                            simResult.evalRes.confidence === 'high'
                              ? 'font-mono font-semibold tabular-nums text-emerald-600 dark:text-emerald-400'
                              : 'font-mono font-semibold tabular-nums text-amber-600 dark:text-amber-400'
                          }
                        >
                          {simResult.evalRes.confidenceScore}% ·{' '}
                          {simResult.evalRes.confidence === 'high'
                            ? 'Auto-Categorize'
                            : 'Send to Review Queue'}
                        </span>
                        <span className="text-muted-foreground">→</span>
                        <span className="font-semibold text-foreground">
                          {categoryMap.get(simResult.evalRes.categoryId || '')?.name || 'Category'}
                        </span>
                        <span className="text-muted-foreground">·</span>
                        <span className="text-muted-foreground">
                          {simResult.evalRes.matchReason}
                        </span>
                      </div>
                    ) : (
                      <div className="text-muted-foreground">
                        No active rule matched this narration (0% · stays Uncategorized).
                      </div>
                    )}
                  </div>
                )}
              </div>
            </CardContent>
          </Card>
        </TabsContent>

        {/* TAB 3: CATEGORIES & SUBCATEGORIES */}
        <TabsContent value="categories">
          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <div className="text-sm text-muted-foreground">
                Default &amp; custom categories with editable subcategories.
              </div>
              <Button size="sm" onClick={() => setCatModalOpen(true)}>
                <Plus className="h-3.5 w-3.5" />
                Add Custom Category
              </Button>
            </div>

            <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
              {categories.map((cat) => {
                const stats = txCountByCategory.get(cat.id) || { count: 0, total: 0 };
                return (
                  <Card key={cat.id}>
                    <CardHeader className="pb-2">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span
                            className="h-3 w-3 shrink-0 rounded-xs"
                            style={{ backgroundColor: cat.color }}
                          />
                          <CardTitle className="text-sm">{cat.name}</CardTitle>
                        </div>
                        <span className="font-mono text-xs tabular-nums text-muted-foreground">
                          {stats.count} txns
                        </span>
                      </div>
                      <CardDescription className="capitalize">
                        {cat.type} · Volume {formatINR(stats.total, false)}
                      </CardDescription>
                    </CardHeader>
                    <CardContent className="space-y-3">
                      <div className="flex flex-wrap gap-x-2.5 gap-y-1 text-xs text-muted-foreground">
                        {cat.subcategories.length === 0 ? (
                          <span>No subcategories</span>
                        ) : (
                          cat.subcategories.map((sub, idx) => (
                            <span key={sub} className="inline-flex items-center gap-1">
                              {idx > 0 && <span className="opacity-40">·</span>}
                              <span className="text-foreground">{sub}</span>
                              <button
                                type="button"
                                onClick={() => handleRemoveSubcategory(cat, sub)}
                                className="text-muted-foreground hover:text-destructive cursor-pointer"
                                title={`Remove ${sub}`}
                                aria-label={`Remove subcategory ${sub}`}
                              >
                                ×
                              </button>
                            </span>
                          ))
                        )}
                      </div>

                      <div className="flex items-center gap-1.5 pt-1">
                        <Input
                          value={newSubcatByCatId[cat.id] || ''}
                          onChange={(e) =>
                            setNewSubcatByCatId((prev) => ({ ...prev, [cat.id]: e.target.value }))
                          }
                          placeholder="Add subcategory..."
                          className="h-7 text-xs"
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              handleAddSubcategory(cat);
                            }
                          }}
                        />
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-7 px-2.5 text-xs"
                          onClick={() => handleAddSubcategory(cat)}
                        >
                          Add
                        </Button>
                      </div>
                    </CardContent>
                  </Card>
                );
              })}
            </div>
          </div>
        </TabsContent>
      </Tabs>

      {/* New Rule Modal with Live Multi-Bank Match Preview */}
      <Dialog open={ruleModalOpen} onOpenChange={setRuleModalOpen}>
        <DialogContent className="max-h-[88vh] max-w-xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>
              {editingRuleId ? 'Edit Categorization Rule' : 'Create Categorization Rule'}
            </DialogTitle>
            <DialogDescription>
              Automatically classify future imports and existing matching transactions across all bank accounts.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleCreateRule} className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="r-name">Rule Name</Label>
              <Input
                id="r-name"
                value={rName}
                onChange={(e) => setRName(e.target.value)}
                placeholder="e.g. Swiggy Food Delivery"
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor="r-field">Match Field</Label>
                <SelectNative
                  id="r-field"
                  value={rField}
                  onChange={(e) => setRField(e.target.value as RuleMatchField)}
                >
                  <option value="any">Any Field (Multi-Bank)</option>
                  <option value="upiId">UPI ID</option>
                  <option value="beneficiary">Beneficiary / Merchant</option>
                  <option value="normalizedNarration">Normalized Narration</option>
                  <option value="referenceNo">Reference / UTR</option>
                </SelectNative>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="r-type">Condition</Label>
                <SelectNative
                  id="r-type"
                  value={rType}
                  onChange={(e) => setRType(e.target.value as RuleMatchType)}
                >
                  <option value="contains">Contains</option>
                  <option value="exact">Exact Match</option>
                  <option value="startsWith">Starts With</option>
                  <option value="regex">Regex</option>
                </SelectNative>
              </div>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="r-pattern">Pattern / Value</Label>
              <Input
                id="r-pattern"
                value={rPattern}
                onChange={(e) => setRPattern(e.target.value)}
                placeholder="e.g. swiggy@icici or third wave or bescom"
                required
              />
            </div>

            <div className="grid grid-cols-3 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor="r-dir">Direction</Label>
                <SelectNative
                  id="r-dir"
                  value={rDirection}
                  onChange={(e) => setRDirection(e.target.value as 'all' | 'debit' | 'credit')}
                >
                  <option value="debit">Debits</option>
                  <option value="credit">Credits</option>
                  <option value="all">Both</option>
                </SelectNative>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="r-cat">Category</Label>
                <SelectNative
                  id="r-cat"
                  value={rCategoryId}
                  onChange={(e) => setRCategoryId(e.target.value)}
                >
                  {categories.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </SelectNative>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="r-conf">Action Mode</Label>
                <SelectNative
                  id="r-conf"
                  value={rConfidence}
                  onChange={(e) => setRConfidence(e.target.value as 'high' | 'review')}
                >
                  <option value="high">Auto-Apply</option>
                  <option value="review">Review Queue</option>
                </SelectNative>
              </div>
            </div>

            <div className="space-y-2">
              <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                <input
                  type="checkbox"
                  checked={rIsPerson}
                  onChange={(e) => setRIsPerson(e.target.checked)}
                  className="accent-primary"
                />
                <span>
                  This rule targets a person (fuzzy/partial name matches are capped at 62% and always route to Review Queue)
                </span>
              </label>

              <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                <input
                  type="checkbox"
                  checked={rApplyNow}
                  onChange={(e) => setRApplyNow(e.target.checked)}
                  className="accent-primary"
                />
                <span>Immediately apply to existing uncategorized transactions on save</span>
              </label>
            </div>

            {/* Live Multi-Bank Rule Preview */}
            {draftRulePreview && (
              <div className="space-y-2 rounded-md border border-border bg-secondary/30 p-3 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold text-foreground">
                    Live Preview: {draftRulePreview.matches.length} matching transaction
                    {draftRulePreview.matches.length === 1 ? '' : 's'}
                  </span>
                  <span
                    className={
                      draftRulePreview.effectiveConfidence === 'high'
                        ? 'font-mono font-semibold tabular-nums text-emerald-600 dark:text-emerald-400'
                        : 'font-mono font-semibold tabular-nums text-amber-600 dark:text-amber-400'
                    }
                  >
                    Calibrated {draftRulePreview.score}% ·{' '}
                    {draftRulePreview.effectiveConfidence === 'high'
                      ? 'Auto-Apply'
                      : 'Review Queue'}
                  </span>
                </div>
                {draftRulePreview.banksMatched.length > 0 && (
                  <div className="text-muted-foreground">
                    Banks covered: {draftRulePreview.banksMatched.join(', ')}
                  </div>
                )}
                {draftRulePreview.matches.slice(0, 3).map(({ transaction: mTx }) => (
                  <div
                    key={mTx.id}
                    className="flex items-center justify-between gap-2 border-t border-border/60 pt-1.5 text-[11px]"
                  >
                    <span className="truncate text-foreground">
                      {mTx.beneficiary}{' '}
                      <span className="text-muted-foreground">
                        · {mTx.bankName} · {formatDateDisplay(mTx.date)}
                      </span>
                    </span>
                    <span className="shrink-0 font-mono tabular-nums text-foreground">
                      {mTx.debit > 0 ? `-${formatINR(mTx.debit)}` : `+${formatINR(mTx.credit)}`}
                    </span>
                  </div>
                ))}
              </div>
            )}

            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setRuleModalOpen(false)}>
                Cancel
              </Button>
              <Button type="submit">{editingRuleId ? 'Update Rule' : 'Save Rule'}</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* New Category Modal */}
      <Dialog open={catModalOpen} onOpenChange={setCatModalOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Create Custom Category</DialogTitle>
            <DialogDescription>
              Add a new spending or income category with optional comma-separated subcategories.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleCreateCategory} className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="c-name">Category Name</Label>
              <Input
                id="c-name"
                value={cName}
                onChange={(e) => setCName(e.target.value)}
                placeholder="e.g. Pet Care, Home Office, Tax"
                required
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor="c-type">Type</Label>
                <SelectNative
                  id="c-type"
                  value={cType}
                  onChange={(e) => setCType(e.target.value as Category['type'])}
                >
                  <option value="expense">Expense</option>
                  <option value="income">Income</option>
                  <option value="both">Both</option>
                </SelectNative>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="c-color">Accent Color</Label>
                <Input
                  id="c-color"
                  type="color"
                  value={cColor}
                  onChange={(e) => setCColor(e.target.value)}
                  className="h-9 p-1"
                />
              </div>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="c-subs">Subcategories (comma separated)</Label>
              <Input
                id="c-subs"
                value={cSubcatsText}
                onChange={(e) => setCSubcatsText(e.target.value)}
                placeholder="e.g. Vet Visits, Food, Grooming"
              />
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setCatModalOpen(false)}>
                Cancel
              </Button>
              <Button type="submit">Create Category</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <SmartCategorizeModal
        open={Boolean(smartCatTx)}
        onOpenChange={(o) => !o && setSmartCatTx(null)}
        transaction={smartCatTx}
        categories={categories}
        allTransactions={transactions}
      />
    </div>
  );
}
