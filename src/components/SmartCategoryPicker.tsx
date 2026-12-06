import React, { useMemo, useState } from 'react';
import { Check, Plus, X } from 'lucide-react';
import { toast } from 'sonner';
import type { Category, FinancialClassification } from '../types/finance';
import {
  ensureCategoryByName,
  getCategoryHelperForClassification,
  getSuggestedCategoriesForClassification,
  partitionCategoriesForClassification,
  type SmartCategorySuggestion,
} from '../lib/engine/classificationCategories';
import { getClassificationMeta } from '../lib/engine/accountingEngine';
import { Button } from './ui/button';
import { Input, Label, SelectNative } from './ui/input';

interface SmartCategoryPickerProps {
  classification: FinancialClassification;
  categories: Category[];
  value: string;
  onChange: (categoryId: string) => void;
  id?: string;
  label?: string;
  compact?: boolean;
  showHelper?: boolean;
}

export function SmartCategoryPicker({
  classification,
  categories,
  value,
  onChange,
  id = 'smart-category-picker',
  label = 'Expense / Income Category (Optional)',
  compact = false,
  showHelper = true,
}: SmartCategoryPickerProps) {
  const [creatingCustom, setCreatingCustom] = useState(false);
  const [customName, setCustomName] = useState('');
  const [busy, setBusy] = useState(false);

  const suggestions = useMemo(
    () => getSuggestedCategoriesForClassification(classification, categories),
    [classification, categories]
  );

  const { recommended, others } = useMemo(
    () => partitionCategoriesForClassification(classification, categories),
    [classification, categories]
  );

  const clsMeta = getClassificationMeta(classification);
  const helperText = getCategoryHelperForClassification(classification);

  const handlePickSuggestion = async (suggestion: SmartCategorySuggestion) => {
    if (suggestion.existingCategoryId) {
      onChange(suggestion.existingCategoryId === value ? '' : suggestion.existingCategoryId);
      return;
    }
    setBusy(true);
    try {
      const created = await ensureCategoryByName({
        name: suggestion.label,
        classification,
        existingCategories: categories,
        color: suggestion.color,
        type: suggestion.categoryType,
      });
      onChange(created.id);
      toast.success(`Added and selected "${created.name}".`);
    } catch {
      toast.error('Could not create category.');
    } finally {
      setBusy(false);
    }
  };

  const handleCreateCustom = async () => {
    const trimmed = customName.trim();
    if (!trimmed) return;
    setBusy(true);
    try {
      const created = await ensureCategoryByName({
        name: trimmed,
        classification,
        existingCategories: categories,
      });
      onChange(created.id);
      setCustomName('');
      setCreatingCustom(false);
      toast.success(`Category "${created.name}" ready.`);
    } catch {
      toast.error('Could not create custom category.');
    } finally {
      setBusy(false);
    }
  };

  const visibleSuggestions = compact ? suggestions.slice(0, 4) : suggestions.slice(0, 6);

  return (
    <div className={compact ? 'space-y-1.5' : 'space-y-2'}>
      {label && (
        <div className="flex items-center justify-between gap-2">
          <Label htmlFor={id} className={compact ? 'text-[11px] text-muted-foreground' : undefined}>
            {label}
          </Label>
          {!creatingCustom && (
            <button
              type="button"
              onClick={() => setCreatingCustom(true)}
              className="inline-flex items-center gap-1 text-[11px] font-medium text-primary hover:underline cursor-pointer whitespace-nowrap"
            >
              <Plus className="h-3 w-3" />
              New category
            </button>
          )}
        </div>
      )}

      <SelectNative
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className={compact ? 'h-8 text-xs' : undefined}
      >
        <option value="">None (Optional)</option>
        {recommended.length > 0 && (
          <optgroup label={`Suggested for ${clsMeta.shortLabel}`}>
            {recommended.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </optgroup>
        )}
        {others.length > 0 && (
          <optgroup label="All Other Categories">
            {others.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </optgroup>
        )}
      </SelectNative>

      {/* Quick Smart Suggestions relevant to selected Financial Treatment */}
      {visibleSuggestions.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] text-muted-foreground">Suggested:</span>
          {visibleSuggestions.map((s) => {
            const isSelected = Boolean(s.existingCategoryId && s.existingCategoryId === value);
            return (
              <button
                key={s.label}
                type="button"
                disabled={busy}
                onClick={() => handlePickSuggestion(s)}
                className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors cursor-pointer whitespace-nowrap ${
                  isSelected
                    ? 'border-primary bg-primary/10 text-primary'
                    : 'border-border bg-background text-muted-foreground hover:border-foreground/30 hover:text-foreground'
                }`}
                title={
                  s.existingCategoryId
                    ? `Select "${s.label}"`
                    : `Create and select "${s.label}"`
                }
              >
                {isSelected && <Check className="h-3 w-3 shrink-0" />}
                <span>{s.label}</span>
              </button>
            );
          })}
        </div>
      )}

      {/* Inline Custom Category Creator */}
      {creatingCustom && (
        <div className="flex items-center gap-1.5 pt-0.5">
          <Input
            value={customName}
            onChange={(e) => setCustomName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                void handleCreateCustom();
              }
            }}
            placeholder="Custom category name (e.g. Friend Loan, Freelance)"
            className="h-8 flex-1 text-xs"
            autoFocus
          />
          <Button
            type="button"
            size="sm"
            className="h-8 px-2.5 text-xs whitespace-nowrap"
            disabled={busy || !customName.trim()}
            onClick={handleCreateCustom}
          >
            Add
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-8 w-8 shrink-0"
            onClick={() => {
              setCreatingCustom(false);
              setCustomName('');
            }}
            aria-label="Cancel custom category"
          >
            <X className="h-3.5 w-3.5" />
          </Button>
        </div>
      )}

      {showHelper && !compact && (
        <p className="text-[11px] text-muted-foreground">{helperText}</p>
      )}
    </div>
  );
}
