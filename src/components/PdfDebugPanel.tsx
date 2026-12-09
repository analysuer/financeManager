import React, { useMemo, useState } from 'react';
import { Bug, Columns3, Copy, FileText, Search, Wrench } from 'lucide-react';
import { toast } from 'sonner';
import type {
  ExtractionDiagnostics,
  ParsedRowPreview,
  PdfColumnPositions,
  UnrecognizedRow,
} from '../types/finance';
import type { PdfExtractionResult } from '../lib/parser/statementParser';
import { formatINR } from '../lib/utils';
import { Button } from './ui/button';
import { Input, SelectNative } from './ui/input';

interface PdfDebugPanelProps {
  pdfResult: PdfExtractionResult;
  diagnostics: ExtractionDiagnostics | null;
  previewRows: ParsedRowPreview[];
  onPromoteUnrecognizedRow?: (row: UnrecognizedRow) => void;
  onOpenManualMapper?: () => void;
}

function formatColPositions(pos?: PdfColumnPositions): string {
  if (!pos) return '—';
  const parts: string[] = [];
  if (pos.dateX !== undefined) parts.push(`Dt:${pos.dateX}`);
  if (pos.descX !== undefined) parts.push(`Desc:${pos.descX}`);
  if (pos.refX !== undefined) parts.push(`Ref:${pos.refX}`);
  if (pos.debitX !== undefined) parts.push(`Dr:${pos.debitX}`);
  if (pos.creditX !== undefined) parts.push(`Cr:${pos.creditX}`);
  if (pos.amountX !== undefined && pos.debitX === undefined && pos.creditX === undefined) {
    parts.push(`Amt:${pos.amountX}`);
  }
  if (pos.balanceX !== undefined) parts.push(`Bal:${pos.balanceX}`);
  return parts.length > 0 ? parts.join(' · ') : '—';
}

export function PdfDebugPanel({
  pdfResult,
  diagnostics,
  previewRows,
  onPromoteUnrecognizedRow,
  onOpenManualMapper,
}: PdfDebugPanelProps) {
  const [activeTab, setActiveTab] = useState<'rows' | 'rejected_skipped' | 'raw_text' | 'geometry'>('rows');
  const [pageFilter, setPageFilter] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [showTokenCoords, setShowTokenCoords] = useState(true);
  const [onlyFlaggedRows, setOnlyFlaggedRows] = useState(false);

  const positionedLines = useMemo(() => pdfResult.positionedLines || [], [pdfResult.positionedLines]);
  const visualColumns = useMemo(() => pdfResult.visualColumns || [], [pdfResult.visualColumns]);
  const perPageGeometry = useMemo(() => pdfResult.perPageGeometry || [], [pdfResult.perPageGeometry]);
  const skippedDetails = useMemo(
    () => diagnostics?.skippedRowDetails || [],
    [diagnostics?.skippedRowDetails]
  );
  const skippedReasonEntries = useMemo(
    () =>
      Object.entries(diagnostics?.skippedReasonCounts || {}).sort((a, b) => b[1] - a[1]),
    [diagnostics?.skippedReasonCounts]
  );

  const pageNumbers = useMemo(() => {
    const set = new Set<number>();
    for (const l of positionedLines) set.add(l.pageNum);
    for (const r of previewRows) {
      if (r.pageNum) set.add(r.pageNum);
    }
    if (set.size === 0 && pdfResult.pageCount > 0) {
      for (let p = 1; p <= pdfResult.pageCount; p++) set.add(p);
    }
    return Array.from(set).sort((a, b) => a - b);
  }, [positionedLines, previewRows, pdfResult.pageCount]);

  const flaggedRowCount = useMemo(
    () =>
      previewRows.filter(
        (r) =>
          r.validationErrors.length > 0 ||
          r.needsManualReview ||
          r.isUncertainOcr ||
          r.reconciliation?.status === 'mismatch'
      ).length,
    [previewRows]
  );

  const filteredRows = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return previewRows.filter((r) => {
      if (pageFilter !== 'all' && String(r.pageNum ?? '') !== pageFilter) return false;
      if (
        onlyFlaggedRows &&
        r.validationErrors.length === 0 &&
        !r.needsManualReview &&
        !r.isUncertainOcr &&
        r.reconciliation?.status !== 'mismatch'
      ) {
        return false;
      }
      if (!q) return true;
      return (
        r.date.toLowerCase().includes(q) ||
        r.originalNarration.toLowerCase().includes(q) ||
        (r.referenceNo || '').toLowerCase().includes(q) ||
        (r.parserStrategy || '').toLowerCase().includes(q)
      );
    });
  }, [previewRows, pageFilter, searchQuery, onlyFlaggedRows]);

  const filteredSkipped = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return skippedDetails.filter((s) => {
      if (pageFilter !== 'all' && String(s.pageNum ?? '') !== pageFilter) return false;
      if (!q) return true;
      return (
        s.rawText.toLowerCase().includes(q) ||
        s.reason.toLowerCase().includes(q) ||
        s.category.toLowerCase().includes(q)
      );
    });
  }, [skippedDetails, pageFilter, searchQuery]);

  const filteredLines = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return positionedLines.filter((l) => {
      if (pageFilter !== 'all' && String(l.pageNum) !== pageFilter) return false;
      if (!q) return true;
      return l.text.toLowerCase().includes(q);
    });
  }, [positionedLines, pageFilter, searchQuery]);

  const handleCopyDebugJson = async () => {
    try {
      const payload = {
        strategy: diagnostics?.strategyUsed,
        detectedBank: diagnostics?.detectedBank,
        bankDetectionConfidence: diagnostics?.bankDetectionConfidence,
        bankDetectionReason: diagnostics?.bankDetectionReason,
        statementFormat: diagnostics?.statementFormat,
        extractionMethod: diagnostics?.extractionMethod,
        parsingConfidence: diagnostics?.parsingConfidence,
        ocrStatus: diagnostics?.ocrStatus,
        ocrFallbackError: diagnostics?.ocrFallbackError,
        pages: pdfResult.pageCount,
        extractedChars: pdfResult.extractedTextChars,
        visualColumns,
        perPageGeometry,
        reconciliation: diagnostics?.balanceReconciliation,
        skippedRows: diagnostics?.skippedRows ?? 0,
        skippedReasonCounts: diagnostics?.skippedReasonCounts,
        sampleSkippedRows: skippedDetails.slice(0, 30),
        sampleRows: previewRows.slice(0, 25).map((r) => ({
          pageNum: r.pageNum,
          date: r.date,
          originalNarration: r.originalNarration,
          debit: r.debit,
          credit: r.credit,
          balance: r.balance,
          rowRole: r.rowRole,
          confidence: r.extractionConfidence,
          columnPositions: r.columnPositions,
          reconciliation: r.reconciliation,
          validationErrors: r.validationErrors,
        })),
        unrecognizedCount: diagnostics?.unrecognizedRows.length ?? 0,
        parsingErrors: diagnostics?.parsingErrors ?? [],
      };
      await navigator.clipboard.writeText(JSON.stringify(payload, null, 2));
      toast.success('Copied PDF debug summary to clipboard (stays local).');
    } catch {
      toast.error('Clipboard access unavailable in this browser context.');
    }
  };

  return (
    <div className="rounded-md border border-border bg-card">
      {/* Header Strip */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border bg-secondary/30 px-4 py-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2 text-xs font-semibold text-foreground">
            <Bug className="h-4 w-4 text-primary shrink-0" />
            <span>PDF Extraction Debug Mode</span>
            <span className="text-muted-foreground">·</span>
            <span className="truncate font-normal text-muted-foreground">
              {diagnostics?.strategyUsed || 'Unknown Strategy'}
            </span>
            {diagnostics?.parsingConfidence !== undefined && diagnostics.parsingConfidence > 0 && (
              <>
                <span className="text-muted-foreground">·</span>
                <span className="font-mono text-[11px] font-medium tabular-nums text-foreground">
                  Confidence {diagnostics.parsingConfidence}%
                </span>
              </>
            )}
          </div>
          <div className="mt-0.5 font-mono text-[11px] tabular-nums text-muted-foreground">
            {pdfResult.pageCount}p · {diagnostics?.extractionMethod || 'digital_text'} ·{' '}
            {positionedLines.length} lines · {previewRows.length} rows ·{' '}
            {diagnostics?.skippedRows ?? 0} skipped · {diagnostics?.unrecognizedRows.length ?? 0}{' '}
            unrecognized · {flaggedRowCount} flagged
          </div>
          {diagnostics?.bankDetectionReason && (
            <div className="mt-0.5 text-[11px] text-muted-foreground">
              Detection ({diagnostics.bankDetectionConfidence || 'medium'}):{' '}
              {diagnostics.bankDetectionReason}
              {diagnostics.statementFormat ? ` · Format: ${diagnostics.statementFormat}` : ''}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {onOpenManualMapper && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 whitespace-nowrap px-2.5 text-xs"
              onClick={onOpenManualMapper}
            >
              <Wrench className="h-3.5 w-3.5" />
              Manual Column Mapping
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 whitespace-nowrap px-2.5 text-xs"
            onClick={handleCopyDebugJson}
          >
            <Copy className="h-3.5 w-3.5" />
            Copy Debug JSON
          </Button>
        </div>
      </div>

      {/* Balance Continuity Equation Strip */}
      {diagnostics?.balanceReconciliation &&
        diagnostics.balanceReconciliation.status !== 'unavailable' &&
        diagnostics.balanceReconciliation.openingBalance !== undefined &&
        diagnostics.balanceReconciliation.closingBalance !== undefined && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-secondary/15 px-4 py-2 font-mono text-[11px] tabular-nums">
            <div className="text-muted-foreground">
              Open <span className="text-foreground">{formatINR(diagnostics.balanceReconciliation.openingBalance)}</span>
              {' + '}Cr <span className="text-emerald-600 dark:text-emerald-400">{formatINR(diagnostics.balanceReconciliation.totalCredits)}</span>
              {' − '}Dr <span className="text-foreground">{formatINR(diagnostics.balanceReconciliation.totalDebits)}</span>
              {' = '}Exp <span className="text-foreground">{formatINR(diagnostics.balanceReconciliation.expectedClosingBalance ?? 0)}</span>
              {' vs '}Actual <span className="text-foreground">{formatINR(diagnostics.balanceReconciliation.closingBalance)}</span>
            </div>
            <div
              className={
                diagnostics.balanceReconciliation.status === 'matched'
                  ? 'font-sans font-medium text-emerald-600 dark:text-emerald-400'
                  : 'font-sans font-medium text-amber-600 dark:text-amber-400'
              }
            >
              {diagnostics.balanceReconciliation.status === 'matched'
                ? 'Running Balance Verified'
                : `Mismatch Δ ${formatINR(Math.abs(diagnostics.balanceReconciliation.discrepancy ?? 0))} (${diagnostics.balanceReconciliation.rowLevelMismatches} row transitions)`}
            </div>
          </div>
        )}

      {/* Sub-navigation & Filters */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-2.5 text-xs">
        <div className="flex flex-wrap items-center gap-1">
          <button
            type="button"
            onClick={() => setActiveTab('rows')}
            className={`inline-flex items-center gap-1.5 rounded px-2.5 py-1 text-xs font-medium cursor-pointer transition-colors ${
              activeTab === 'rows'
                ? 'bg-primary text-primary-foreground'
                : 'text-muted-foreground hover:bg-secondary hover:text-foreground'
            }`}
          >
            <FileText className="h-3.5 w-3.5" />
            Parsed Rows ({previewRows.length})
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('rejected_skipped')}
            className={`inline-flex items-center gap-1.5 rounded px-2.5 py-1 text-xs font-medium cursor-pointer transition-colors ${
              activeTab === 'rejected_skipped'
                ? 'bg-primary text-primary-foreground'
                : 'text-muted-foreground hover:bg-secondary hover:text-foreground'
            }`}
          >
            Rejected &amp; Skipped (
            {(diagnostics?.unrecognizedRows.length ?? 0) + (diagnostics?.skippedRows ?? 0)})
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('raw_text')}
            className={`inline-flex items-center gap-1.5 rounded px-2.5 py-1 text-xs font-medium cursor-pointer transition-colors ${
              activeTab === 'raw_text'
                ? 'bg-primary text-primary-foreground'
                : 'text-muted-foreground hover:bg-secondary hover:text-foreground'
            }`}
          >
            <Bug className="h-3.5 w-3.5" />
            Original Extracted Text ({positionedLines.length})
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('geometry')}
            className={`inline-flex items-center gap-1.5 rounded px-2.5 py-1 text-xs font-medium cursor-pointer transition-colors ${
              activeTab === 'geometry'
                ? 'bg-primary text-primary-foreground'
                : 'text-muted-foreground hover:bg-secondary hover:text-foreground'
            }`}
          >
            <Columns3 className="h-3.5 w-3.5" />
            Column Mapping ({visualColumns.length})
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {activeTab === 'rows' && flaggedRowCount > 0 && (
            <label className="inline-flex items-center gap-1.5 text-[11px] text-amber-700 dark:text-amber-400 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={onlyFlaggedRows}
                onChange={(e) => setOnlyFlaggedRows(e.target.checked)}
                className="accent-primary"
              />
              Issues only ({flaggedRowCount})
            </label>
          )}
          {pageNumbers.length > 0 && (
            <SelectNative
              value={pageFilter}
              onChange={(e) => setPageFilter(e.target.value)}
              className="h-7 w-28 text-xs"
              aria-label="Filter debug view by page"
            >
              <option value="all">All Pages</option>
              {pageNumbers.map((p) => (
                <option key={p} value={String(p)}>
                  Page {p}
                </option>
              ))}
            </SelectNative>
          )}
          {activeTab !== 'geometry' && (
            <div className="relative">
              <Search className="pointer-events-none absolute left-2 top-1.5 h-3.5 w-3.5 text-muted-foreground" />
              <Input
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Filter text or reason..."
                className="h-7 w-44 pl-7 text-xs"
              />
            </div>
          )}
          {activeTab === 'raw_text' && (
            <label className="inline-flex items-center gap-1.5 text-[11px] text-muted-foreground cursor-pointer select-none">
              <input
                type="checkbox"
                checked={showTokenCoords}
                onChange={(e) => setShowTokenCoords(e.target.checked)}
                className="accent-primary"
              />
              Show X-coords
            </label>
          )}
        </div>
      </div>

      {/* TAB 1: Extracted Rows & Per-Row Validation / Column Positions */}
      {activeTab === 'rows' && (
        <div className="max-h-96 overflow-auto">
          <table className="w-full text-left text-xs">
            <thead className="sticky top-0 z-10 border-b border-border bg-secondary text-muted-foreground">
              <tr>
                <th className="px-3 py-2 font-medium">Pg</th>
                <th className="px-2.5 py-2 font-medium">Date</th>
                <th className="px-2.5 py-2 font-medium">Original Narration &amp; Ref</th>
                <th className="px-2.5 py-2 text-right font-medium">Debit</th>
                <th className="px-2.5 py-2 text-right font-medium">Credit</th>
                <th className="px-2.5 py-2 text-right font-medium">Balance</th>
                <th className="px-2.5 py-2 font-medium">Column X (pt)</th>
                <th className="px-2.5 py-2 font-medium">Confidence &amp; Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {filteredRows.length === 0 ? (
                <tr>
                  <td colSpan={8} className="px-4 py-8 text-center text-muted-foreground">
                    No extracted rows match this filter. Switch to &quot;Original Extracted Text&quot;
                    to inspect raw PDF lines and X-coordinates, then open Manual Column Mapping.
                  </td>
                </tr>
              ) : (
                filteredRows.map((row) => {
                  const rec = row.reconciliation;
                  return (
                    <tr
                      key={row.tempId}
                      className={
                        row.validationErrors.length > 0
                          ? 'bg-red-50/40 dark:bg-red-950/20'
                          : rec?.status === 'mismatch'
                            ? 'bg-amber-50/50 dark:bg-amber-950/20'
                            : 'hover:bg-secondary/20'
                      }
                    >
                      <td className="whitespace-nowrap px-3 py-2 font-mono text-[11px] tabular-nums text-muted-foreground">
                        P{row.pageNum ?? '—'}
                      </td>
                      <td className="whitespace-nowrap px-2.5 py-2 font-mono text-[11px] tabular-nums text-foreground">
                        {row.date || '—'}
                      </td>
                      <td className="max-w-xs px-2.5 py-2">
                        <div className="truncate font-mono text-[11px] text-foreground" title={row.originalNarration}>
                          {row.originalNarration}
                        </div>
                        <div className="mt-0.5 text-[10px] text-muted-foreground">
                          {row.referenceNo ? `Ref: ${row.referenceNo} · ` : ''}
                          {row.parserStrategy || diagnostics?.strategyUsed || 'Default'}
                        </div>
                      </td>
                      <td className="whitespace-nowrap px-2.5 py-2 text-right font-mono text-[11px] tabular-nums text-foreground">
                        {row.debit > 0 ? formatINR(row.debit) : '—'}
                      </td>
                      <td className="whitespace-nowrap px-2.5 py-2 text-right font-mono text-[11px] tabular-nums text-emerald-600 dark:text-emerald-400">
                        {row.credit > 0 ? formatINR(row.credit) : '—'}
                      </td>
                      <td className="whitespace-nowrap px-2.5 py-2 text-right font-mono text-[11px] tabular-nums text-foreground">
                        {row.balance !== undefined ? formatINR(row.balance) : '—'}
                      </td>
                      <td className="whitespace-nowrap px-2.5 py-2 font-mono text-[10px] tabular-nums text-muted-foreground">
                        {formatColPositions(row.columnPositions)}
                      </td>
                      <td className="whitespace-nowrap px-2.5 py-2 text-[11px]">
                        <div className="font-mono tabular-nums">
                          {row.extractionConfidence !== undefined ? `${row.extractionConfidence}% · ` : ''}
                          {row.rowRole && row.rowRole !== 'transaction' ? (
                            <span className="text-muted-foreground">
                              {row.rowRole.replace(/_/g, ' ')}
                            </span>
                          ) : row.validationErrors.length > 0 ? (
                            <span className="font-medium text-red-600 dark:text-red-400">
                              {row.validationErrors[0]}
                            </span>
                          ) : rec?.status === 'mismatch' ? (
                            <span className="font-medium text-amber-600 dark:text-amber-400">
                              Bal Δ {formatINR(Math.abs(rec.delta ?? 0))}
                              {rec.swapFixesBalance ? ' (Swap fixes)' : ''}
                            </span>
                          ) : rec?.status === 'matched' ? (
                            <span className="text-emerald-600 dark:text-emerald-400">Reconciled</span>
                          ) : rec?.status === 'opening_anchor' ? (
                            <span className="text-primary">Anchor Bal</span>
                          ) : row.needsManualReview ? (
                            <span className="text-amber-600 dark:text-amber-400">Manual Review</span>
                          ) : (
                            <span className="text-muted-foreground">Parsed</span>
                          )}
                        </div>
                        {rec?.status === 'mismatch' && rec.expectedBalance !== undefined && (
                          <div className="font-mono text-[10px] tabular-nums text-muted-foreground">
                            Exp {formatINR(rec.expectedBalance)} vs Act {formatINR(rec.actualBalance ?? 0)}
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      )}

      {/* TAB 1B: Rejected Unrecognized Rows & Skipped Rows with Reasons */}
      {activeTab === 'rejected_skipped' && (
        <div className="space-y-4 p-4 text-xs">
          {skippedReasonEntries.length > 0 && (
            <div className="space-y-1.5">
              <div className="font-medium text-foreground">
                Skipped Row Reasons Summary ({diagnostics?.skippedRows ?? 0} total)
              </div>
              <div className="flex flex-wrap gap-2">
                {skippedReasonEntries.map(([reason, count]) => (
                  <div
                    key={reason}
                    className="rounded border border-border bg-secondary/25 px-2.5 py-1 text-[11px] text-foreground"
                  >
                    {reason}{' '}
                    <span className="font-mono font-semibold tabular-nums text-muted-foreground">
                      ({count})
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {diagnostics && diagnostics.unrecognizedRows.length > 0 && (
            <div className="space-y-1.5">
              <div className="font-medium text-amber-800 dark:text-amber-300">
                Unrecognized / Rejected Candidate Rows ({diagnostics.unrecognizedRows.length}) — Never Silently Discarded
              </div>
              <div className="max-h-52 divide-y divide-border overflow-auto rounded border border-border">
                {diagnostics.unrecognizedRows.map((u, idx) => (
                  <div
                    key={`rej-${u.rowIndex}-${idx}`}
                    className="flex items-start justify-between gap-3 px-3 py-2"
                  >
                    <div className="min-w-0">
                      <div className="break-all font-mono text-[11px] text-foreground">
                        {u.pageNum ? `[P${u.pageNum} · R${u.rowIndex}] ` : `[R${u.rowIndex}] `}
                        {u.rawText}
                      </div>
                      <div className="text-[11px] text-amber-700 dark:text-amber-400">
                        {u.reason}
                      </div>
                    </div>
                    {onPromoteUnrecognizedRow && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-7 shrink-0 whitespace-nowrap px-2 text-[11px]"
                        onClick={() => onPromoteUnrecognizedRow(u)}
                      >
                        + Add to Fix
                      </Button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="space-y-1.5">
            <div className="font-medium text-foreground">
              Skipped Non-Transaction Lines ({filteredSkipped.length}
              {skippedDetails.length < (diagnostics?.skippedRows ?? 0)
                ? ` shown of ${diagnostics?.skippedRows}`
                : ''}
              )
            </div>
            {filteredSkipped.length === 0 ? (
              <div className="rounded border border-border bg-secondary/20 px-3 py-4 text-center text-muted-foreground">
                No skipped non-transaction lines match this filter.
              </div>
            ) : (
              <div className="max-h-60 divide-y divide-border overflow-auto rounded border border-border">
                {filteredSkipped.slice(0, 150).map((item, idx) => (
                  <div key={`skip-${item.rowIndex}-${idx}`} className="px-3 py-2">
                    <div className="flex items-center justify-between gap-2 text-[10px] text-muted-foreground">
                      <span className="font-mono tabular-nums">
                        {item.pageNum ? `P${item.pageNum} · ` : ''}Row {item.rowIndex}
                      </span>
                      <span className="font-medium text-foreground">{item.reason}</span>
                    </div>
                    <div className="mt-0.5 break-all font-mono text-[11px] text-muted-foreground">
                      {item.rawText}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 2: Original Extracted Text Line-by-Line with Page # & Token X-Coordinates */}
      {activeTab === 'raw_text' && (
        <div className="max-h-96 divide-y divide-border overflow-auto font-mono text-[11px]">
          {filteredLines.length === 0 ? (
            <div className="px-4 py-8 text-center font-sans text-xs text-muted-foreground">
              {positionedLines.length === 0
                ? 'No positioned text lines available (PDF may be scanned or password-locked).'
                : 'No lines match the current page/search filter.'}
            </div>
          ) : (
            filteredLines.slice(0, 300).map((line, idx) => (
              <div key={`${line.pageNum}-${idx}`} className="px-3.5 py-2 hover:bg-secondary/20">
                <div className="flex items-start gap-3">
                  <span className="w-16 shrink-0 tabular-nums text-muted-foreground">
                    P{line.pageNum} y:{Math.round(line.y)}
                  </span>
                  <div className="min-w-0 flex-1 break-all text-foreground">{line.text}</div>
                </div>
                {showTokenCoords && line.items.length > 0 && (
                  <div className="mt-1 pl-19 text-[10px] leading-relaxed text-muted-foreground">
                    {line.items.map((it, tIdx) => (
                      <span key={tIdx} className="mr-2 inline-block">
                        <span className="text-primary/80">
                          [x:{Math.round(it.x)}–{Math.round(it.x + it.width)}]
                        </span>{' '}
                        {it.str}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            ))
          )}
          {filteredLines.length > 300 && (
            <div className="bg-secondary/20 px-3.5 py-2 font-sans text-[11px] text-muted-foreground">
              Showing first 300 of {filteredLines.length} lines. Use the Page filter or Search box to inspect specific pages.
            </div>
          )}
        </div>
      )}

      {/* TAB 3: Column Geometry, Auto-Clustered Visual Columns & Unrecognized Rows */}
      {activeTab === 'geometry' && (
        <div className="space-y-4 p-4 text-xs">
          {/* Detected Auto-Clustered Visual Columns */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <div className="font-medium text-foreground">
                Detected Visual Column Bands (PDF X-Coordinates in Points)
              </div>
              <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                {visualColumns.length} clusters
              </span>
            </div>
            {visualColumns.length === 0 ? (
              <div className="rounded border border-border bg-secondary/20 px-3 py-2 text-muted-foreground">
                No positioned visual columns detected (common on plain-text/OCR-only pages).
              </div>
            ) : (
              <div className="overflow-x-auto rounded border border-border">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-border bg-secondary/50 text-muted-foreground">
                    <tr>
                      <th className="px-3 py-1.5 font-medium">Column</th>
                      <th className="px-3 py-1.5 font-medium">X-Range (pt)</th>
                      <th className="px-3 py-1.5 font-medium">Header Guess</th>
                      <th className="px-3 py-1.5 font-medium">Items</th>
                      <th className="px-3 py-1.5 font-medium">Sample Values from PDF</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {visualColumns.map((col) => (
                      <tr key={col.index}>
                        <td className="whitespace-nowrap px-3 py-1.5 font-medium text-foreground">
                          Col {col.index + 1}
                        </td>
                        <td className="whitespace-nowrap px-3 py-1.5 font-mono text-[11px] tabular-nums text-primary">
                          {col.xMin}–{col.xMax}
                        </td>
                        <td className="whitespace-nowrap px-3 py-1.5 text-muted-foreground">
                          {col.headerGuess || '—'}
                        </td>
                        <td className="whitespace-nowrap px-3 py-1.5 font-mono tabular-nums text-muted-foreground">
                          {col.itemCount}
                        </td>
                        <td className="max-w-md truncate px-3 py-1.5 font-mono text-[11px] text-foreground">
                          {col.sampleValues.join('  |  ') || '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* Per-Page Strategy Header Geometry */}
          {perPageGeometry.length > 0 && (
            <div className="space-y-2">
              <div className="font-medium text-foreground">
                Built-In Parser Header Geometry by Page
              </div>
              <div className="overflow-x-auto rounded border border-border">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-border bg-secondary/50 text-muted-foreground">
                    <tr>
                      <th className="px-3 py-1.5 font-medium">Page</th>
                      <th className="px-3 py-1.5 font-medium">Mode</th>
                      <th className="px-3 py-1.5 font-medium">Date X</th>
                      <th className="px-3 py-1.5 font-medium">Narration X</th>
                      <th className="px-3 py-1.5 font-medium">Debit X</th>
                      <th className="px-3 py-1.5 font-medium">Credit X</th>
                      <th className="px-3 py-1.5 font-medium">Amount X</th>
                      <th className="px-3 py-1.5 font-medium">Balance X</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border font-mono text-[11px] tabular-nums">
                    {perPageGeometry.map(({ pageNum, geometry }) => (
                      <tr key={pageNum}>
                        <td className="px-3 py-1.5 text-foreground">P{pageNum}</td>
                        <td className="px-3 py-1.5 font-sans text-muted-foreground">{geometry.amountMode}</td>
                        <td className="px-3 py-1.5">{geometry.dateX !== undefined ? Math.round(geometry.dateX) : '—'}</td>
                        <td className="px-3 py-1.5">{geometry.narrationX !== undefined ? Math.round(geometry.narrationX) : '—'}</td>
                        <td className="px-3 py-1.5">{geometry.debitX !== undefined ? Math.round(geometry.debitX) : '—'}</td>
                        <td className="px-3 py-1.5">{geometry.creditX !== undefined ? Math.round(geometry.creditX) : '—'}</td>
                        <td className="px-3 py-1.5">{geometry.amountX !== undefined ? Math.round(geometry.amountX) : '—'}</td>
                        <td className="px-3 py-1.5">{geometry.balanceX !== undefined ? Math.round(geometry.balanceX) : '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Unrecognized Rows */}
          {diagnostics && diagnostics.unrecognizedRows.length > 0 && (
            <div className="space-y-2">
              <div className="font-medium text-foreground">
                Unrecognized Candidate Rows ({diagnostics.unrecognizedRows.length})
              </div>
              <div className="max-h-52 divide-y divide-border overflow-auto rounded border border-border">
                {diagnostics.unrecognizedRows.map((u, idx) => (
                  <div
                    key={`${u.rowIndex}-${idx}`}
                    className="flex items-start justify-between gap-3 px-3 py-2"
                  >
                    <div className="min-w-0">
                      <div className="break-all font-mono text-[11px] text-foreground">
                        {u.pageNum ? `[P${u.pageNum} · R${u.rowIndex}] ` : `[R${u.rowIndex}] `}
                        {u.rawText}
                      </div>
                      <div className="text-[11px] text-amber-700 dark:text-amber-400">
                        {u.reason}
                      </div>
                    </div>
                    {onPromoteUnrecognizedRow && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-7 shrink-0 whitespace-nowrap px-2 text-[11px]"
                        onClick={() => onPromoteUnrecognizedRow(u)}
                      >
                        + Add to Fix
                      </Button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
