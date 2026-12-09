import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Check,
  Infinity as InfinityIcon,
  Plus,
  RotateCcw,
  Trash2,
  Wand2,
} from 'lucide-react';
import type {
  AmountRangeDefinition,
  AmountSegmentationConfig,
  SupportedCurrencyCode,
} from '../types/finance';
import {
  autoFixRangeGaps,
  createDefaultAmountRanges,
  formatRangeBounds,
  RANGE_COLOR_PALETTE,
  sortAmountRanges,
  validateAmountRanges,
} from '../lib/engine/amountSegmentationEngine';
import { CURRENCY_META, generateId } from '../lib/utils';
import { Button } from './ui/button';
import { Input, SelectNative } from './ui/input';

interface AmountRangeManagerProps {
  config: AmountSegmentationConfig;
  onSave: (nextConfig: AmountSegmentationConfig) => void;
  onCancel?: () => void;
  compact?: boolean;
}

export function AmountRangeManager({
  config,
  onSave,
  onCancel,
  compact = false,
}: AmountRangeManagerProps) {
  const [currencyCode, setCurrencyCode] = useState<SupportedCurrencyCode>(config.currencyCode);
  const [draftRanges, setDraftRanges] = useState<AmountRangeDefinition[]>(() =>
    sortAmountRanges(config.ranges).map((r) => ({ ...r }))
  );

  // Sync draft when external config updates (e.g., backup restore)
  useEffect(() => {
    setCurrencyCode(config.currencyCode);
    setDraftRanges(sortAmountRanges(config.ranges).map((r) => ({ ...r })));
  }, [config]);

  const validation = useMemo(
    () => validateAmountRanges(draftRanges, currencyCode),
    [draftRanges, currencyCode]
  );

  const errorRangeIds = useMemo(() => {
    const ids = new Set<string>();
    for (const err of validation.errors) {
      for (const id of err.rangeIds || []) ids.add(id);
    }
    return ids;
  }, [validation.errors]);

  const hasGaps = validation.warnings.some((w) => w.code === 'gap');
  const currencyMeta = CURRENCY_META[currencyCode] || CURRENCY_META.INR;

  const isDirty = useMemo(() => {
    if (currencyCode !== config.currencyCode) return true;
    const sortedDraft = sortAmountRanges(draftRanges);
    const sortedOrig = sortAmountRanges(config.ranges);
    if (sortedDraft.length !== sortedOrig.length) return true;
    return sortedDraft.some((r, idx) => {
      const o = sortedOrig[idx];
      return (
        r.id !== o.id ||
        r.name.trim() !== o.name.trim() ||
        r.minAmount !== o.minAmount ||
        r.maxAmount !== o.maxAmount ||
        r.color !== o.color
      );
    });
  }, [currencyCode, draftRanges, config]);

  const handleUpdateRange = (id: string, patch: Partial<AmountRangeDefinition>) => {
    setDraftRanges((prev) => prev.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  };

  const handleAddRange = () => {
    const sorted = sortAmountRanges(draftRanges);
    const nextColor = RANGE_COLOR_PALETTE[draftRanges.length % RANGE_COLOR_PALETTE.length];

    if (sorted.length === 0) {
      setDraftRanges([
        {
          id: generateId('range'),
          name: 'Small Transactions',
          minAmount: 1,
          maxAmount: 1000,
          color: nextColor,
          currencyCode,
        },
      ]);
      return;
    }

    const last = sorted[sorted.length - 1];
    // If last range was unlimited, cap it cleanly and make the new highest range unlimited
    if (last.maxAmount === null) {
      const suggestedCap = last.minAmount > 0 ? Math.max(last.minAmount + 9999, last.minAmount * 2 - 1) : 10000;
      const updatedPrev = sorted.map((r) =>
        r.id === last.id ? { ...r, maxAmount: suggestedCap } : r
      );
      setDraftRanges([
        ...updatedPrev,
        {
          id: generateId('range'),
          name: `Tier ${sorted.length + 1}`,
          minAmount: suggestedCap + 1,
          maxAmount: null,
          color: nextColor,
          currencyCode,
        },
      ]);
      return;
    }

    const nextMin = Number.isInteger(last.maxAmount) ? last.maxAmount + 1 : Number((last.maxAmount + 0.01).toFixed(2));
    setDraftRanges([
      ...sorted,
      {
        id: generateId('range'),
        name: `Tier ${sorted.length + 1}`,
        minAmount: nextMin,
        maxAmount: null,
        color: nextColor,
        currencyCode,
      },
    ]);
  };

  const handleDeleteRange = (id: string) => {
    setDraftRanges((prev) => prev.filter((r) => r.id !== id));
  };

  const handleAutoFixGaps = () => {
    setDraftRanges((prev) => autoFixRangeGaps(prev));
  };

  const handleResetDefaults = () => {
    setDraftRanges(createDefaultAmountRanges(currencyCode));
  };

  const handleSortNow = () => {
    setDraftRanges((prev) => sortAmountRanges(prev));
  };

  const handleSave = () => {
    if (!validation.isValid) return;
    onSave({
      currencyCode,
      ranges: sortAmountRanges(
        draftRanges.map((r) => ({
          ...r,
          name: r.name.trim(),
          currencyCode,
        }))
      ),
      updatedAt: new Date().toISOString(),
    });
  };

  return (
    <div className="space-y-4">
      {/* Currency & Top Actions Bar */}
      <div className="flex flex-wrap items-end justify-between gap-3 rounded-md border border-border bg-secondary/20 px-3.5 py-3">
        <div className="min-w-[200px] flex-1">
          <label className="mb-1 block text-xs font-medium text-foreground">
            Display &amp; Threshold Currency
          </label>
          <SelectNative
            value={currencyCode}
            onChange={(e) => setCurrencyCode(e.target.value as SupportedCurrencyCode)}
            className="h-8 max-w-xs text-xs"
            aria-label="Segmentation currency"
          >
            {Object.values(CURRENCY_META).map((c) => (
              <option key={c.code} value={c.code}>
                {c.label}
              </option>
            ))}
          </SelectNative>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="outline" size="sm" onClick={handleSortNow}>
            Sort by Min
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={handleResetDefaults}>
            <RotateCcw className="h-3.5 w-3.5" />
            Reset Defaults
          </Button>
          <Button type="button" size="sm" onClick={handleAddRange}>
            <Plus className="h-3.5 w-3.5" />
            Add Range
          </Button>
        </div>
      </div>

      {/* Editable Range Rows */}
      <div className="overflow-x-auto rounded-md border border-border">
        <table className="w-full text-left text-xs">
          <thead className="border-b border-border bg-secondary/50 text-muted-foreground">
            <tr>
              <th className="w-10 px-3 py-2.5 font-medium">Color</th>
              <th className="min-w-[160px] px-3 py-2.5 font-medium">Range Name</th>
              <th className="min-w-[120px] px-3 py-2.5 font-medium">
                Min ({currencyMeta.symbol.trim()})
              </th>
              <th className="min-w-[130px] px-3 py-2.5 font-medium">
                Max ({currencyMeta.symbol.trim()})
              </th>
              <th className="whitespace-nowrap px-3 py-2.5 font-medium">Upper Limit</th>
              {!compact && (
                <th className="whitespace-nowrap px-3 py-2.5 font-medium">Preview</th>
              )}
              <th className="w-10 px-2 py-2.5 text-right font-medium">Del</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {draftRanges.map((range) => {
              const hasError = errorRangeIds.has(range.id);
              const isUnlimited = range.maxAmount === null;
              return (
                <tr
                  key={range.id}
                  className={hasError ? 'bg-destructive/5' : 'hover:bg-secondary/20'}
                >
                  <td className="px-3 py-2">
                    <input
                      type="color"
                      value={range.color}
                      onChange={(e) => handleUpdateRange(range.id, { color: e.target.value })}
                      aria-label={`Color for ${range.name}`}
                      className="h-7 w-7 cursor-pointer rounded border border-border bg-transparent p-0.5"
                    />
                  </td>
                  <td className="px-3 py-2">
                    <Input
                      value={range.name}
                      onChange={(e) => handleUpdateRange(range.id, { name: e.target.value })}
                      placeholder="e.g. Micro, Small, High Value..."
                      className="h-8 text-xs"
                    />
                  </td>
                  <td className="px-3 py-2">
                    <Input
                      type="number"
                      min={0}
                      step="any"
                      value={Number.isFinite(range.minAmount) ? range.minAmount : ''}
                      onChange={(e) => {
                        const val = e.target.value === '' ? 0 : Number(e.target.value);
                        handleUpdateRange(range.id, { minAmount: val });
                      }}
                      className="h-8 font-mono text-xs tabular-nums"
                    />
                  </td>
                  <td className="px-3 py-2">
                    {isUnlimited ? (
                      <div className="flex h-8 items-center gap-1.5 rounded-md border border-dashed border-border bg-secondary/40 px-2.5 font-mono text-[11px] text-muted-foreground">
                        <InfinityIcon className="h-3.5 w-3.5" />
                        Unlimited
                      </div>
                    ) : (
                      <Input
                        type="number"
                        min={0}
                        step="any"
                        value={range.maxAmount ?? ''}
                        onChange={(e) => {
                          const val = e.target.value === '' ? 0 : Number(e.target.value);
                          handleUpdateRange(range.id, { maxAmount: val });
                        }}
                        className="h-8 font-mono text-xs tabular-nums"
                      />
                    )}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2">
                    <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground">
                      <input
                        type="checkbox"
                        checked={isUnlimited}
                        onChange={(e) => {
                          if (e.target.checked) {
                            handleUpdateRange(range.id, { maxAmount: null });
                          } else {
                            handleUpdateRange(range.id, {
                              maxAmount: Math.max(range.minAmount + 999, range.minAmount * 2),
                            });
                          }
                        }}
                        className="accent-primary"
                      />
                      <span>No upper limit</span>
                    </label>
                  </td>
                  {!compact && (
                    <td className="whitespace-nowrap px-3 py-2 font-mono text-[11px] tabular-nums text-muted-foreground">
                      {formatRangeBounds(range, currencyCode)}
                    </td>
                  )}
                  <td className="px-2 py-2 text-right">
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="h-7 w-7 text-muted-foreground hover:text-destructive"
                      onClick={() => handleDeleteRange(range.id)}
                      disabled={draftRanges.length <= 1}
                      title={
                        draftRanges.length <= 1
                          ? 'At least one range is required'
                          : `Delete ${range.name}`
                      }
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* Validation Feedback: Blocking Errors */}
      {validation.errors.length > 0 && (
        <div className="space-y-1.5 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-xs text-destructive">
          <div className="flex items-center gap-1.5 font-semibold">
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span>Fix overlapping or invalid ranges before saving</span>
          </div>
          <ul className="list-disc space-y-0.5 pl-5">
            {validation.errors.map((err, i) => (
              <li key={`${err.code}_${i}`}>{err.message}</li>
            ))}
          </ul>
        </div>
      )}

      {/* Validation Feedback: Non-blocking Coverage Gap Warnings */}
      {validation.warnings.length > 0 && (
        <div className="flex flex-col gap-2 rounded-md border border-amber-500/40 bg-amber-500/5 p-3 text-xs text-amber-800 dark:text-amber-300 sm:flex-row sm:items-start sm:justify-between">
          <div className="space-y-1">
            <div className="flex items-center gap-1.5 font-semibold">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <span>Range coverage notice</span>
            </div>
            <ul className="list-disc space-y-0.5 pl-5">
              {validation.warnings.map((w, i) => (
                <li key={`${w.code}_${i}`}>{w.message}</li>
              ))}
            </ul>
          </div>
          {hasGaps && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="shrink-0 border-amber-500/40 text-xs"
              onClick={handleAutoFixGaps}
            >
              <Wand2 className="h-3.5 w-3.5" />
              Auto-Close Gaps
            </Button>
          )}
        </div>
      )}

      {/* Footer Note & Save Controls */}
      <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
        <p className="text-[11px] text-muted-foreground">
          Range assignment uses each transaction&apos;s absolute value, never alters original amounts, and stays separate from Financial Treatment and Category.
        </p>
        <div className="flex items-center gap-2">
          {onCancel && (
            <Button type="button" variant="outline" size="sm" onClick={onCancel}>
              Cancel
            </Button>
          )}
          <Button
            type="button"
            size="sm"
            onClick={handleSave}
            disabled={!validation.isValid || (!isDirty && !onCancel)}
          >
            <Check className="h-3.5 w-3.5" />
            Save &amp; Recalculate
          </Button>
        </div>
      </div>
    </div>
  );
}
