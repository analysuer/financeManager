import React, { useMemo, useState } from 'react';
import { Columns3, Play, Save, Trash2, X } from 'lucide-react';
import { toast } from 'sonner';
import type {
  BankCode,
  PdfColumnRange,
  PdfParserConfig,
  PdfVisualColumnCluster,
} from '../types/finance';
import {
  parsePdfWithManualConfig,
  type PdfPositionedLine,
} from '../lib/parser/statementParser';
import { formatINR, generateId } from '../lib/utils';
import { Button } from './ui/button';
import { Input, Label, SelectNative } from './ui/input';

interface PdfManualColumnMapperProps {
  positionedLines: PdfPositionedLine[];
  visualColumns: PdfVisualColumnCluster[];
  detectedBank: BankCode;
  pageCount: number;
  accountId: string;
  savedConfigs: PdfParserConfig[];
  activeConfigId: string | null;
  onApplyConfig: (config: PdfParserConfig) => void;
  onSaveConfig: (config: PdfParserConfig) => Promise<void>;
  onDeleteConfig: (id: string) => Promise<void>;
  onClose?: () => void;
}

type FieldKey =
  | 'date'
  | 'description'
  | 'reference'
  | 'debit'
  | 'credit'
  | 'amount'
  | 'drCr'
  | 'balance';

interface FieldRangeDraft {
  xMin: string;
  xMax: string;
}

const BANK_OPTIONS: Array<{ code: BankCode; label: string }> = [
  { code: 'SLICE', label: 'Slice Bank' },
  { code: 'BOI', label: 'Bank of India (BOI)' },
  { code: 'HDFC', label: 'HDFC Bank' },
  { code: 'SBI', label: 'SBI' },
  { code: 'ICICI', label: 'ICICI Bank' },
  { code: 'AXIS', label: 'Axis Bank' },
  { code: 'KOTAK', label: 'Kotak Mahindra' },
  { code: 'PNB', label: 'PNB' },
  { code: 'GENERIC', label: 'Generic / Other Bank' },
];

function rangeToDraft(r?: PdfColumnRange): FieldRangeDraft {
  if (!r) return { xMin: '', xMax: '' };
  return { xMin: String(r.xMin), xMax: String(r.xMax) };
}

function draftToRange(d: FieldRangeDraft): PdfColumnRange | undefined {
  const minStr = d.xMin.trim();
  const maxStr = d.xMax.trim();
  if (!minStr || !maxStr) return undefined;
  const xMin = Number(minStr);
  const xMax = Number(maxStr);
  if (!Number.isFinite(xMin) || !Number.isFinite(xMax) || xMax <= xMin) return undefined;
  return { xMin, xMax };
}

function guessInitialDrafts(
  visualColumns: PdfVisualColumnCluster[]
): Record<FieldKey, FieldRangeDraft> {
  const empty: Record<FieldKey, FieldRangeDraft> = {
    date: { xMin: '', xMax: '' },
    description: { xMin: '', xMax: '' },
    reference: { xMin: '', xMax: '' },
    debit: { xMin: '', xMax: '' },
    credit: { xMin: '', xMax: '' },
    amount: { xMin: '', xMax: '' },
    drCr: { xMin: '', xMax: '' },
    balance: { xMin: '', xMax: '' },
  };

  for (const col of visualColumns) {
    const h = (col.headerGuess || '').toLowerCase();
    const r = { xMin: String(col.xMin), xMax: String(col.xMax) };
    if (!empty.date.xMin && /\bdate\b/.test(h) && !/value/.test(h)) {
      empty.date = r;
    } else if (!empty.description.xMin && /(narration|particulars|description|remarks|details)/.test(h)) {
      empty.description = r;
    } else if (!empty.reference.xMin && /(ref|chq|cheque|utr|instrument|id)/.test(h)) {
      empty.reference = r;
    } else if (!empty.balance.xMin && /bal/.test(h) && !/opening/.test(h)) {
      empty.balance = r;
    } else if (!empty.debit.xMin && /(debit|withdrawal|\bdr\b)/.test(h) && !/cr/.test(h)) {
      empty.debit = r;
    } else if (!empty.credit.xMin && /(credit|deposit|\bcr\b)/.test(h) && !/dr/.test(h)) {
      empty.credit = r;
    } else if (!empty.amount.xMin && /amount|amt/.test(h)) {
      empty.amount = r;
    } else if (!empty.drCr.xMin && /(dr\/cr|cr\/dr|type)/.test(h)) {
      empty.drCr = r;
    }
  }

  return empty;
}

export function PdfManualColumnMapper({
  positionedLines,
  visualColumns,
  detectedBank,
  pageCount,
  accountId,
  savedConfigs,
  activeConfigId,
  onApplyConfig,
  onSaveConfig,
  onDeleteConfig,
  onClose,
}: PdfManualColumnMapperProps) {
  const activeExisting = useMemo(
    () => savedConfigs.find((c) => c.id === activeConfigId) || null,
    [savedConfigs, activeConfigId]
  );

  const [configName, setConfigName] = useState(
    activeExisting?.name || `${detectedBank} Custom PDF Layout`
  );
  const [configBank, setConfigBank] = useState<BankCode>(activeExisting?.bankCode || detectedBank);
  const [amountMode, setAmountMode] = useState<'separate' | 'combined'>(() =>
    activeExisting?.columns.amount && !activeExisting.columns.debit && !activeExisting.columns.credit
      ? 'combined'
      : 'separate'
  );
  const [invertDebitCredit, setInvertDebitCredit] = useState(
    Boolean(activeExisting?.invertDebitCredit)
  );
  const [skipPatternsText, setSkipPatternsText] = useState(
    (activeExisting?.skipPatterns || []).join(', ')
  );
  const [editingConfigId, setEditingConfigId] = useState<string | null>(activeExisting?.id || null);

  const [drafts, setDrafts] = useState<Record<FieldKey, FieldRangeDraft>>(() => {
    if (activeExisting) {
      return {
        date: rangeToDraft(activeExisting.columns.date),
        description: rangeToDraft(activeExisting.columns.description),
        reference: rangeToDraft(activeExisting.columns.reference),
        debit: rangeToDraft(activeExisting.columns.debit),
        credit: rangeToDraft(activeExisting.columns.credit),
        amount: rangeToDraft(activeExisting.columns.amount),
        drCr: rangeToDraft(activeExisting.columns.drCr),
        balance: rangeToDraft(activeExisting.columns.balance),
      };
    }
    return guessInitialDrafts(visualColumns);
  });

  const buildCurrentConfig = (): PdfParserConfig => {
    const now = new Date().toISOString();
    const skipPatterns = skipPatternsText
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    return {
      id: editingConfigId || generateId('pdfcfg'),
      name: configName.trim() || `${configBank} Custom Layout`,
      bankCode: configBank,
      columns: {
        date: draftToRange(drafts.date),
        description: draftToRange(drafts.description),
        reference: draftToRange(drafts.reference),
        debit: amountMode === 'separate' ? draftToRange(drafts.debit) : undefined,
        credit: amountMode === 'separate' ? draftToRange(drafts.credit) : undefined,
        amount: amountMode === 'combined' ? draftToRange(drafts.amount) : undefined,
        drCr: amountMode === 'combined' ? draftToRange(drafts.drCr) : undefined,
        balance: draftToRange(drafts.balance),
      },
      invertDebitCredit,
      skipPatterns: skipPatterns.length > 0 ? skipPatterns : undefined,
      createdAt: activeExisting?.createdAt || now,
      updatedAt: now,
    };
  };

  const liveDraftConfig = useMemo(
    () => buildCurrentConfig(),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [drafts, amountMode, invertDebitCredit, skipPatternsText, configName, configBank, editingConfigId]
  );

  const canPreview = Boolean(
    liveDraftConfig.columns.date &&
      (liveDraftConfig.columns.debit ||
        liveDraftConfig.columns.credit ||
        liveDraftConfig.columns.amount)
  );

  const sampleResult = useMemo(() => {
    if (!canPreview || positionedLines.length === 0) return null;
    return parsePdfWithManualConfig({
      lines: positionedLines,
      config: liveDraftConfig,
      accountId,
      existingHashes: new Set(),
      pageCount,
    });
  }, [canPreview, positionedLines, liveDraftConfig, accountId, pageCount]);

  const handleLoadSavedConfig = (cfg: PdfParserConfig) => {
    setEditingConfigId(cfg.id);
    setConfigName(cfg.name);
    setConfigBank(cfg.bankCode);
    setAmountMode(
      cfg.columns.amount && !cfg.columns.debit && !cfg.columns.credit ? 'combined' : 'separate'
    );
    setInvertDebitCredit(Boolean(cfg.invertDebitCredit));
    setSkipPatternsText((cfg.skipPatterns || []).join(', '));
    setDrafts({
      date: rangeToDraft(cfg.columns.date),
      description: rangeToDraft(cfg.columns.description),
      reference: rangeToDraft(cfg.columns.reference),
      debit: rangeToDraft(cfg.columns.debit),
      credit: rangeToDraft(cfg.columns.credit),
      amount: rangeToDraft(cfg.columns.amount),
      drCr: rangeToDraft(cfg.columns.drCr),
      balance: rangeToDraft(cfg.columns.balance),
    });
  };

  const assignClusterToField = (field: FieldKey, clusterIdxStr: string) => {
    if (clusterIdxStr === '') {
      setDrafts((prev) => ({ ...prev, [field]: { xMin: '', xMax: '' } }));
      return;
    }
    const col = visualColumns.find((c) => String(c.index) === clusterIdxStr);
    if (!col) return;
    setDrafts((prev) => ({
      ...prev,
      [field]: { xMin: String(col.xMin), xMax: String(col.xMax) },
    }));
  };

  const findMatchingClusterIdx = (d: FieldRangeDraft): string => {
    const match = visualColumns.find(
      (c) => String(c.xMin) === d.xMin.trim() && String(c.xMax) === d.xMax.trim()
    );
    return match ? String(match.index) : '';
  };

  const handleReprocessNow = () => {
    if (!liveDraftConfig.columns.date) {
      toast.error('Please map at least the Date column X-range.');
      return;
    }
    if (
      !liveDraftConfig.columns.debit &&
      !liveDraftConfig.columns.credit &&
      !liveDraftConfig.columns.amount
    ) {
      toast.error('Please map Debit/Credit columns or a Combined Amount column.');
      return;
    }
    onApplyConfig(liveDraftConfig);
  };

  const handleSaveAndApply = async () => {
    if (!configName.trim()) {
      toast.error('Enter a profile name to save this reusable bank parser configuration.');
      return;
    }
    if (!liveDraftConfig.columns.date) {
      toast.error('Please map the Date column before saving.');
      return;
    }
    if (
      !liveDraftConfig.columns.debit &&
      !liveDraftConfig.columns.credit &&
      !liveDraftConfig.columns.amount
    ) {
      toast.error('Please map Debit/Credit or Combined Amount before saving.');
      return;
    }
    const cfgToSave = buildCurrentConfig();
    await onSaveConfig(cfgToSave);
    setEditingConfigId(cfgToSave.id);
    onApplyConfig(cfgToSave);
  };

  const fieldSpecs: Array<{ key: FieldKey; label: string; required?: boolean }> =
    amountMode === 'separate'
      ? [
          { key: 'date', label: 'Date', required: true },
          { key: 'description', label: 'Description / Narration' },
          { key: 'reference', label: 'Reference No.' },
          { key: 'debit', label: 'Debit / Withdrawal', required: true },
          { key: 'credit', label: 'Credit / Deposit' },
          { key: 'balance', label: 'Running Balance' },
        ]
      : [
          { key: 'date', label: 'Date', required: true },
          { key: 'description', label: 'Description / Narration' },
          { key: 'reference', label: 'Reference No.' },
          { key: 'amount', label: 'Combined Amount', required: true },
          { key: 'drCr', label: 'Dr / Cr Indicator' },
          { key: 'balance', label: 'Running Balance' },
        ];

  return (
    <div className="rounded-md border border-border bg-card">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border bg-secondary/30 px-4 py-3">
        <div>
          <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
            <Columns3 className="h-4 w-4 text-primary" />
            <span>Manual PDF Column Mapping &amp; Reusable Bank Configs</span>
          </div>
          <p className="mt-0.5 text-[11px] text-muted-foreground">
            Map PDF columns by detected visual column cluster or exact X-coordinate range (in PDF points), preview live, and save for future statements from this bank.
          </p>
        </div>
        {onClose && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 w-7 p-0"
            onClick={onClose}
            aria-label="Close manual column mapper"
          >
            <X className="h-4 w-4" />
          </Button>
        )}
      </div>

      <div className="space-y-4 p-4 text-xs">
        {/* Saved Custom Bank Parser Configurations */}
        {savedConfigs.length > 0 && (
          <div className="space-y-2 border-b border-border pb-4">
            <div className="font-medium text-foreground">
              Saved Reusable Bank Parser Configurations ({savedConfigs.length})
            </div>
            <div className="divide-y divide-border rounded border border-border">
              {savedConfigs.map((cfg) => (
                <div
                  key={cfg.id}
                  className="flex flex-wrap items-center justify-between gap-2 px-3 py-2"
                >
                  <div className="min-w-0">
                    <span className="font-medium text-foreground">{cfg.name}</span>
                    <span className="mx-1.5 text-muted-foreground">·</span>
                    <span className="text-muted-foreground">{cfg.bankCode}</span>
                    {activeConfigId === cfg.id && (
                      <>
                        <span className="mx-1.5 text-muted-foreground">·</span>
                        <span className="font-medium text-emerald-600 dark:text-emerald-400">
                          Active
                        </span>
                      </>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-7 whitespace-nowrap px-2 text-[11px]"
                      onClick={() => handleLoadSavedConfig(cfg)}
                    >
                      Edit
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      className="h-7 whitespace-nowrap px-2 text-[11px]"
                      onClick={() => {
                        handleLoadSavedConfig(cfg);
                        onApplyConfig(cfg);
                      }}
                    >
                      Apply &amp; Reprocess
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-7 w-7 p-0 text-muted-foreground hover:text-red-600"
                      onClick={() => onDeleteConfig(cfg.id)}
                      aria-label={`Delete ${cfg.name}`}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Detected Visual Columns Quick Reference */}
        {visualColumns.length > 0 && (
          <div className="space-y-1.5">
            <div className="text-[11px] font-medium text-muted-foreground">
              Detected Visual Columns in this PDF (pick below or enter custom X-min / X-max from Debug Mode):
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
              {visualColumns.map((col) => (
                <div
                  key={col.index}
                  className="rounded border border-border bg-secondary/20 px-2.5 py-2"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-foreground">
                      Col {col.index + 1}
                      {col.headerGuess ? ` · ${col.headerGuess}` : ''}
                    </span>
                    <span className="font-mono text-[10px] tabular-nums text-primary">
                      x:{col.xMin}–{col.xMax}
                    </span>
                  </div>
                  <div className="mt-1 truncate font-mono text-[10px] text-muted-foreground">
                    {col.sampleValues.slice(0, 2).join(' | ') || 'No text samples'}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Amount Mode & Options */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-y border-border py-2.5">
          <div className="flex items-center gap-2">
            <span className="text-[11px] font-medium text-muted-foreground">Amount Layout:</span>
            <button
              type="button"
              onClick={() => setAmountMode('separate')}
              className={`rounded px-2.5 py-1 text-xs font-medium cursor-pointer ${
                amountMode === 'separate'
                  ? 'bg-primary text-primary-foreground'
                  : 'text-muted-foreground hover:bg-secondary hover:text-foreground'
              }`}
            >
              Separate Debit &amp; Credit
            </button>
            <button
              type="button"
              onClick={() => setAmountMode('combined')}
              className={`rounded px-2.5 py-1 text-xs font-medium cursor-pointer ${
                amountMode === 'combined'
                  ? 'bg-primary text-primary-foreground'
                  : 'text-muted-foreground hover:bg-secondary hover:text-foreground'
              }`}
            >
              Combined Amount + Dr/Cr
            </button>
          </div>

          <label className="inline-flex items-center gap-2 text-xs text-foreground cursor-pointer select-none">
            <input
              type="checkbox"
              checked={invertDebitCredit}
              onChange={(e) => setInvertDebitCredit(e.target.checked)}
              className="accent-primary"
            />
            Swap / Invert Debit &amp; Credit direction
          </label>
        </div>

        {/* 6-Field Mapping Grid */}
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3">
          {fieldSpecs.map((spec) => {
            const d = drafts[spec.key];
            return (
              <div
                key={spec.key}
                className="space-y-1.5 rounded border border-border bg-background/60 p-2.5"
              >
                <Label className="text-xs">
                  {spec.label}
                  {spec.required ? ' *' : ''}
                </Label>
                <SelectNative
                  value={findMatchingClusterIdx(d)}
                  onChange={(e) => assignClusterToField(spec.key, e.target.value)}
                  className="h-7 text-xs"
                  aria-label={`Select visual column for ${spec.label}`}
                >
                  <option value="">— Custom X-Range or Unmapped —</option>
                  {visualColumns.map((col) => (
                    <option key={col.index} value={String(col.index)}>
                      Col {col.index + 1} (x:{col.xMin}–{col.xMax})
                      {col.headerGuess ? ` · ${col.headerGuess}` : ''}
                      {col.sampleValues[0] ? ` · ${col.sampleValues[0].slice(0, 18)}` : ''}
                    </option>
                  ))}
                </SelectNative>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <span className="text-[10px] text-muted-foreground">X Min (pt)</span>
                    <Input
                      type="number"
                      value={d.xMin}
                      onChange={(e) =>
                        setDrafts((prev) => ({
                          ...prev,
                          [spec.key]: { ...prev[spec.key], xMin: e.target.value },
                        }))
                      }
                      placeholder="e.g. 24"
                      className="h-7 font-mono text-xs tabular-nums"
                    />
                  </div>
                  <div>
                    <span className="text-[10px] text-muted-foreground">X Max (pt)</span>
                    <Input
                      type="number"
                      value={d.xMax}
                      onChange={(e) =>
                        setDrafts((prev) => ({
                          ...prev,
                          [spec.key]: { ...prev[spec.key], xMax: e.target.value },
                        }))
                      }
                      placeholder="e.g. 92"
                      className="h-7 font-mono text-xs tabular-nums"
                    />
                  </div>
                </div>
              </div>
            );
          })}
        </div>

        {/* Optional Custom Skip Header/Footer Patterns */}
        <div className="space-y-1">
          <Label htmlFor="manual-skip-patterns" className="text-xs">
            Skip Header/Footer Lines Containing (optional, comma-separated)
          </Label>
          <Input
            id="manual-skip-patterns"
            value={skipPatternsText}
            onChange={(e) => setSkipPatternsText(e.target.value)}
            placeholder="e.g. Branch Address, Customer Care, Statement Total"
            className="h-8 text-xs"
          />
        </div>

        {/* Live Sample Extraction Preview */}
        {sampleResult && (
          <div className="space-y-2 rounded border border-border bg-secondary/20 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-medium text-foreground">
                Live Preview ({sampleResult.rows.length} rows detected ·{' '}
                {sampleResult.diagnostics.validCount} valid ·{' '}
                {sampleResult.diagnostics.balanceReconciliation.rowLevelMismatches} balance mismatches)
              </span>
              <span
                className={
                  sampleResult.diagnostics.balanceReconciliation.status === 'matched'
                    ? 'font-medium text-emerald-600 dark:text-emerald-400'
                    : sampleResult.diagnostics.balanceReconciliation.status === 'mismatch'
                      ? 'font-medium text-amber-600 dark:text-amber-400'
                      : 'text-muted-foreground'
                }
              >
                Reconciliation: {sampleResult.diagnostics.balanceReconciliation.status}
              </span>
            </div>

            {sampleResult.rows.length > 0 ? (
              <div className="overflow-x-auto rounded border border-border bg-card">
                <table className="w-full text-left text-[11px]">
                  <thead className="border-b border-border bg-secondary/40 text-muted-foreground">
                    <tr>
                      <th className="px-2.5 py-1.5 font-medium">Date</th>
                      <th className="px-2.5 py-1.5 font-medium">Original Narration</th>
                      <th className="px-2.5 py-1.5 font-medium">Ref</th>
                      <th className="px-2.5 py-1.5 text-right font-medium">Debit</th>
                      <th className="px-2.5 py-1.5 text-right font-medium">Credit</th>
                      <th className="px-2.5 py-1.5 text-right font-medium">Balance</th>
                      <th className="px-2.5 py-1.5 font-medium">Check</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border font-mono tabular-nums">
                    {sampleResult.rows.slice(0, 6).map((r) => (
                      <tr key={r.tempId}>
                        <td className="whitespace-nowrap px-2.5 py-1.5">{r.date}</td>
                        <td className="max-w-xs truncate px-2.5 py-1.5 font-sans text-foreground">
                          {r.originalNarration}
                        </td>
                        <td className="whitespace-nowrap px-2.5 py-1.5 text-muted-foreground">
                          {r.referenceNo || '—'}
                        </td>
                        <td className="whitespace-nowrap px-2.5 py-1.5 text-right">
                          {r.debit > 0 ? formatINR(r.debit) : '—'}
                        </td>
                        <td className="whitespace-nowrap px-2.5 py-1.5 text-right text-emerald-600 dark:text-emerald-400">
                          {r.credit > 0 ? formatINR(r.credit) : '—'}
                        </td>
                        <td className="whitespace-nowrap px-2.5 py-1.5 text-right">
                          {r.balance !== undefined ? formatINR(r.balance) : '—'}
                        </td>
                        <td className="whitespace-nowrap px-2.5 py-1.5 font-sans">
                          {r.rowRole && r.rowRole !== 'transaction' ? (
                            <span className="text-muted-foreground">
                              {r.rowRole.replace(/_/g, ' ')}
                            </span>
                          ) : r.reconciliation?.status === 'matched' ? (
                            <span className="text-emerald-600 dark:text-emerald-400">Matched</span>
                          ) : r.reconciliation?.status === 'mismatch' ? (
                            <span className="text-amber-600 dark:text-amber-400">Mismatch</span>
                          ) : (
                            <span className="text-muted-foreground">OK</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="text-[11px] text-amber-700 dark:text-amber-400">
                0 rows matched these X-ranges. Open PDF Debug Mode → Original Extracted Text (with X-coords) to verify the exact X-positions of dates and amounts.
              </div>
            )}
          </div>
        )}

        {/* Save Profile & Apply Footer */}
        <div className="grid grid-cols-1 gap-3 border-t border-border pt-3 sm:grid-cols-12 sm:items-end">
          <div className="space-y-1 sm:col-span-5">
            <Label htmlFor="pdf-cfg-name" className="text-xs">
              Reusable Parser Profile Name
            </Label>
            <Input
              id="pdf-cfg-name"
              value={configName}
              onChange={(e) => setConfigName(e.target.value)}
              placeholder="e.g. BOI Savings Statement 2026"
              className="h-8 text-xs"
            />
          </div>
          <div className="space-y-1 sm:col-span-3">
            <Label htmlFor="pdf-cfg-bank" className="text-xs">
              Bank Association
            </Label>
            <SelectNative
              id="pdf-cfg-bank"
              value={configBank}
              onChange={(e) => setConfigBank(e.target.value as BankCode)}
              className="h-8 text-xs"
            >
              {BANK_OPTIONS.map((b) => (
                <option key={b.code} value={b.code}>
                  {b.label}
                </option>
              ))}
            </SelectNative>
          </div>
          <div className="flex flex-wrap justify-end gap-2 sm:col-span-4">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 whitespace-nowrap"
              onClick={handleReprocessNow}
              disabled={!canPreview}
            >
              <Play className="h-3.5 w-3.5" />
              Reprocess Now
            </Button>
            <Button
              type="button"
              size="sm"
              className="h-8 whitespace-nowrap"
              onClick={handleSaveAndApply}
              disabled={!canPreview}
            >
              <Save className="h-3.5 w-3.5" />
              Save &amp; Apply
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
