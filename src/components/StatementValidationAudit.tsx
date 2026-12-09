import React, { useMemo, useRef, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  FileCheck2,
  FileSpreadsheet,
  FileText,
  FileUp,
  Lock,
  ShieldCheck,
  Trash2,
  XCircle,
} from 'lucide-react';
import { toast } from 'sonner';
import { db } from '../db/database';
import type {
  BankAccount,
  CategorizationRule,
  Category,
  Entity,
  LoanRecord,
  LoanRepayment,
  PdfParserConfig,
  Transaction,
  TransactionFilterState,
} from '../types/finance';
import {
  computeFullSystemAccuracyAudit,
  type AccountReconciliationInvestigation,
  type LocalStatementValidationReport,
} from '../lib/engine/validationAuditEngine';
import { validateLocalStatementFiles } from '../lib/engine/validationAuditRunner';
import { getClassificationLabel } from '../lib/engine/accountingEngine';
import { formatDateDisplay, formatINR } from '../lib/utils';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './ui/card';
import { Button } from './ui/button';
import { Input } from './ui/input';

interface StatementValidationAuditProps {
  accounts: BankAccount[];
  transactions: Transaction[];
  categories: Category[];
  rules: CategorizationRule[];
  entities: Entity[];
  loans: LoanRecord[];
  loanRepayments: LoanRepayment[];
  pdfParserConfigs: PdfParserConfig[];
  onDrillDown?: (partialFilter: Partial<TransactionFilterState>) => void;
}

function formatOptionalINR(val: number | null | undefined, showDecimals = true): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return 'Unavailable';
  return formatINR(val, showDecimals);
}

function formatSignedINR(val: number | null | undefined): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return 'Unavailable';
  if (Math.abs(val) <= 0.01) return '₹0.00';
  return `${val > 0 ? '+' : '−'}${formatINR(Math.abs(val), true)}`;
}

export function StatementValidationAudit({
  accounts,
  transactions,
  categories,
  rules,
  entities,
  loans,
  loanRepayments,
  pdfParserConfigs,
  onDrillDown,
}: StatementValidationAuditProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [uploadedFiles, setUploadedFiles] = useState<File[]>([]);
  const [passwordsByFile, setPasswordsByFile] = useState<Record<string, string>>({});
  const [reports, setReports] = useState<LocalStatementValidationReport[]>([]);
  const [isValidating, setIsValidating] = useState(false);
  const [progressText, setProgressText] = useState<string>('');
  const [expandedFileId, setExpandedFileId] = useState<string | null>(null);
  const [expandedAccountId, setExpandedAccountId] = useState<string | null>(null);
  const [showConsistencyDetails, setShowConsistencyDetails] = useState(true);

  const importBatches = useLiveQuery(() => db.importBatches.toArray(), []) ?? [];

  // Live full-system accuracy & reconciliation audit (read-only over IndexedDB state)
  const systemAudit = useMemo(() => {
    return computeFullSystemAccuracyAudit({
      accounts,
      transactions,
      categories,
      entities,
      loans,
      loanRepayments,
      importBatches,
    });
  }, [accounts, transactions, categories, entities, loans, loanRepayments, importBatches]);

  const runValidation = async (filesToValidate: File[], passwordsMap = passwordsByFile) => {
    if (filesToValidate.length === 0) return;
    setIsValidating(true);
    setProgressText(`Validating ${filesToValidate.length} statement file(s) locally...`);

    try {
      const results = await validateLocalStatementFiles({
        files: filesToValidate,
        existingAccounts: accounts,
        existingTransactions: transactions,
        rules,
        entities,
        pdfParserConfigs,
        passwordsByFileName: passwordsMap,
        onFileProgress: (fileName, pct, msg) => {
          setProgressText(`${fileName} (${pct}%): ${msg}`);
        },
      });
      setReports(results);
      if (results.length > 0 && !expandedFileId) {
        setExpandedFileId(results[0].id);
      }
      const matched = results.filter((r) => r.reconciliationStatus === 'matched').length;
      const mismatched = results.filter((r) => r.reconciliationStatus === 'mismatch').length;
      toast.success(
        `Validated ${results.length} file(s) locally (${matched} matched, ${mismatched} mismatch). Saved ledger unchanged.`
      );
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : 'Failed to validate selected statement files.'
      );
    } finally {
      setIsValidating(false);
      setProgressText('');
    }
  };

  const handleFilesAdded = (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    const incoming = Array.from(fileList).filter((f) =>
      /\.(pdf|csv|xlsx|xls)$/i.test(f.name)
    );
    if (incoming.length === 0) {
      toast.error('Please select PDF, Excel (.xlsx, .xls), or CSV bank statements.');
      return;
    }
    const existingNames = new Set(uploadedFiles.map((f) => `${f.name}:${f.size}`));
    const merged = [
      ...uploadedFiles,
      ...incoming.filter((f) => !existingNames.has(`${f.name}:${f.size}`)),
    ];
    setUploadedFiles(merged);
    void runValidation(merged);
  };

  const handleUnlockAndRevalidate = (fileName: string) => {
    void runValidation(uploadedFiles, passwordsByFile);
    toast.info(`Re-validating ${fileName} with provided password...`);
  };

  const handleClearValidationFiles = () => {
    setUploadedFiles([]);
    setReports([]);
    setPasswordsByFile({});
    setExpandedFileId(null);
  };

  const renderAccountInvestigationRow = (inv: AccountReconciliationInvestigation) => {
    const isExpanded = expandedAccountId === inv.accountId;
    const hasFlags =
      inv.status === 'mismatch' ||
      inv.possibleMissingTransactions.length > 0 ||
      inv.potentialDuplicates.length > 0 ||
      inv.possibleClassificationErrors.length > 0 ||
      inv.unclassifiedCount > 0;

    return (
      <React.Fragment key={inv.accountId}>
        <tr
          className={`border-b border-border/70 transition-colors hover:bg-secondary/30 ${
            inv.status === 'mismatch' ? 'bg-red-50/30 dark:bg-red-950/10' : ''
          }`}
        >
          <td className="px-3 py-2.5">
            <div className="font-medium text-foreground">{inv.customName}</div>
            <div className="text-[11px] text-muted-foreground">
              {inv.bankName} · {inv.accountNumberMasked}
            </div>
          </td>
          <td className="px-3 py-2.5 text-right font-mono text-xs tabular-nums">
            {formatINR(inv.openingBalance, true)}
          </td>
          <td className="px-3 py-2.5 text-right font-mono text-xs tabular-nums text-emerald-700 dark:text-emerald-400">
            {formatINR(inv.totalCredits, true)}
          </td>
          <td className="px-3 py-2.5 text-right font-mono text-xs tabular-nums text-foreground">
            {formatINR(inv.totalDebits, true)}
          </td>
          <td className="px-3 py-2.5 text-right font-mono text-xs font-medium tabular-nums">
            {formatINR(inv.expectedClosingBalance, true)}
          </td>
          <td className="px-3 py-2.5 text-right font-mono text-xs tabular-nums">
            {formatOptionalINR(inv.printedClosingBalance, true)}
          </td>
          <td
            className={`px-3 py-2.5 text-right font-mono text-xs font-semibold tabular-nums ${
              inv.balanceDifference === null
                ? 'text-muted-foreground'
                : Math.abs(inv.balanceDifference) <= 0.01
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : 'text-red-600 dark:text-red-400'
            }`}
          >
            {inv.balanceDifference === null
              ? 'Unavailable'
              : Math.abs(inv.balanceDifference) <= 0.01
                ? '₹0.00'
                : formatSignedINR(inv.balanceDifference)}
          </td>
          <td className="px-3 py-2.5 text-right font-mono text-xs tabular-nums text-muted-foreground">
            {inv.transactionCount}
            {inv.skippedRowsFromImports !== null && inv.skippedRowsFromImports > 0 && (
              <span className="block text-[10px]">
                {inv.skippedRowsFromImports} skipped
              </span>
            )}
          </td>
          <td className="px-3 py-2.5 text-right font-mono text-xs tabular-nums">
            <div className="flex flex-col items-end gap-0.5 text-[11px]">
              {inv.unclassifiedCount > 0 && (
                <span className="text-amber-600 dark:text-amber-400">
                  {inv.unclassifiedCount} unclassified
                </span>
              )}
              {inv.possibleMissingTransactions.length > 0 && (
                <span className="text-red-600 dark:text-red-400">
                  {inv.possibleMissingTransactions.length} gap(s)
                </span>
              )}
              {inv.potentialDuplicates.length > 0 && (
                <span className="text-amber-600 dark:text-amber-400">
                  {inv.potentialDuplicates.length} dup(s)
                </span>
              )}
              {inv.possibleClassificationErrors.length > 0 && (
                <span className="text-red-600 dark:text-red-400">
                  {inv.possibleClassificationErrors.length} cls flag(s)
                </span>
              )}
              {!hasFlags && (
                <span className="text-emerald-600 dark:text-emerald-400">Clean</span>
              )}
            </div>
          </td>
          <td className="px-3 py-2.5 text-right">
            <Button
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-xs"
              onClick={() => setExpandedAccountId(isExpanded ? null : inv.accountId)}
            >
              {isExpanded ? (
                <>
                  Hide <ChevronUp className="ml-1 h-3.5 w-3.5" />
                </>
              ) : (
                <>
                  Investigate <ChevronDown className="ml-1 h-3.5 w-3.5" />
                </>
              )}
            </Button>
          </td>
        </tr>

        {isExpanded && (
          <tr className="border-b border-border bg-secondary/20">
            <td colSpan={10} className="p-4">
              <div className="space-y-4 text-xs">
                {/* Variance Decomposition */}
                <div className="grid grid-cols-2 gap-3 rounded-md border border-border bg-card p-3 sm:grid-cols-4">
                  <div>
                    <div className="text-[11px] text-muted-foreground">Opening Balance Gap</div>
                    <div className="mt-0.5 font-mono font-semibold tabular-nums">
                      {inv.openingBalanceDiscrepancy !== null
                        ? formatSignedINR(inv.openingBalanceDiscrepancy)
                        : '₹0.00'}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-muted-foreground">Missing Tx Gaps Delta</div>
                    <div className="mt-0.5 font-mono font-semibold tabular-nums">
                      {formatSignedINR(inv.missingGapsDelta)}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-muted-foreground">Duplicate Impact Delta</div>
                    <div className="mt-0.5 font-mono font-semibold tabular-nums">
                      {formatSignedINR(inv.duplicatesDelta)}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-muted-foreground">
                      Unexplained Variance
                    </div>
                    <div
                      className={`mt-0.5 font-mono font-semibold tabular-nums ${
                        inv.remainingUnexplainedDifference !== null &&
                        Math.abs(inv.remainingUnexplainedDifference) > 0.01
                          ? 'text-red-600 dark:text-red-400'
                          : 'text-foreground'
                      }`}
                    >
                      {formatSignedINR(inv.remainingUnexplainedDifference)}
                    </div>
                  </div>
                </div>

                {/* Supporting Balance Anchors */}
                {(inv.supportingTransactions.firstAnchored ||
                  inv.supportingTransactions.lastAnchored) && (
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    {inv.supportingTransactions.firstAnchored && (
                      <div className="rounded-md border border-border bg-card p-3">
                        <div className="text-[11px] font-medium text-muted-foreground">
                          First Statement Balance Anchor
                        </div>
                        <div className="mt-1 flex items-center justify-between gap-2">
                          <span className="truncate font-medium text-foreground">
                            {formatDateDisplay(inv.supportingTransactions.firstAnchored.date)} ·{' '}
                            {inv.supportingTransactions.firstAnchored.beneficiary}
                          </span>
                          <span className="shrink-0 font-mono font-semibold tabular-nums">
                            Bal: {formatINR(inv.supportingTransactions.firstAnchored.balance, true)}
                          </span>
                        </div>
                      </div>
                    )}
                    {inv.supportingTransactions.lastAnchored && (
                      <div className="rounded-md border border-border bg-card p-3">
                        <div className="text-[11px] font-medium text-muted-foreground">
                          Latest Statement Balance Anchor
                        </div>
                        <div className="mt-1 flex items-center justify-between gap-2">
                          <span className="truncate font-medium text-foreground">
                            {formatDateDisplay(inv.supportingTransactions.lastAnchored.date)} ·{' '}
                            {inv.supportingTransactions.lastAnchored.beneficiary}
                          </span>
                          <span className="shrink-0 font-mono font-semibold tabular-nums">
                            Bal: {formatINR(inv.supportingTransactions.lastAnchored.balance, true)}
                          </span>
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* Possible Missing Transactions */}
                {inv.possibleMissingTransactions.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="font-semibold text-red-700 dark:text-red-400">
                      Possible Missing Transactions ({inv.possibleMissingTransactions.length})
                    </div>
                    <div className="divide-y divide-border rounded-md border border-border bg-card">
                      {inv.possibleMissingTransactions.map((gap, idx) => (
                        <div
                          key={`${gap.beforeTxId}_${gap.afterTxId}_${idx}`}
                          className="flex flex-col justify-between gap-1 px-3 py-2 sm:flex-row sm:items-center"
                        >
                          <div className="text-foreground">{gap.explanation}</div>
                          <div className="shrink-0 font-mono font-semibold tabular-nums text-red-600 dark:text-red-400">
                            {formatSignedINR(gap.missingDelta)}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Potential Duplicates */}
                {inv.potentialDuplicates.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="font-semibold text-amber-700 dark:text-amber-400">
                      Potential Duplicate Transactions ({inv.potentialDuplicates.length})
                    </div>
                    <div className="divide-y divide-border rounded-md border border-border bg-card">
                      {inv.potentialDuplicates.map((dup, idx) => (
                        <div
                          key={`${dup.txAId}_${dup.txBId}_${idx}`}
                          className="flex flex-col justify-between gap-1 px-3 py-2 sm:flex-row sm:items-center"
                        >
                          <div>
                            <span className="font-medium text-foreground">
                              {formatDateDisplay(dup.dateA)} · {dup.direction.toUpperCase()}{' '}
                              {formatINR(dup.amount, true)}
                            </span>
                            <span className="ml-2 text-muted-foreground">{dup.reason}</span>
                            <div className="mt-0.5 truncate text-[11px] text-muted-foreground">
                              {dup.narrationA}
                            </div>
                          </div>
                          {onDrillDown && (
                            <Button
                              variant="outline"
                              size="sm"
                              className="h-7 shrink-0 text-[11px]"
                              onClick={() =>
                                onDrillDown({
                                  accountId: inv.accountId,
                                  dateFrom: dup.dateA,
                                  dateTo: dup.dateB,
                                  includeInternalTransfers: true,
                                })
                              }
                            >
                              Inspect Rows
                            </Button>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Possible Classification & Relationship Errors */}
                {inv.possibleClassificationErrors.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="font-semibold text-red-700 dark:text-red-400">
                      Possible Classification &amp; Relationship Errors (
                      {inv.possibleClassificationErrors.length})
                    </div>
                    <div className="divide-y divide-border rounded-md border border-border bg-card">
                      {inv.possibleClassificationErrors.slice(0, 15).map((issue) => (
                        <div
                          key={issue.id}
                          className="flex flex-col justify-between gap-2 px-3 py-2 sm:flex-row sm:items-center"
                        >
                          <div>
                            <div className="font-medium text-foreground">
                              {formatDateDisplay(issue.date)} · {issue.beneficiary} — {issue.title}
                            </div>
                            <div className="mt-0.5 text-[11px] text-muted-foreground">
                              {issue.explanation}
                            </div>
                          </div>
                          {onDrillDown && (
                            <Button
                              variant="outline"
                              size="sm"
                              className="h-7 shrink-0 text-[11px]"
                              onClick={() =>
                                onDrillDown({
                                  accountId: inv.accountId,
                                  search: issue.beneficiary,
                                  dateFrom: issue.date,
                                  dateTo: issue.date,
                                  includeInternalTransfers: true,
                                })
                              }
                            >
                              Review
                            </Button>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Unclassified / Review Transactions */}
                {inv.unclassifiedTransactions.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-amber-700 dark:text-amber-400">
                        Unclassified / Pending Review ({inv.unclassifiedTransactions.length})
                      </span>
                      {onDrillDown && (
                        <Button
                          variant="outline"
                          size="sm"
                          className="h-7 text-[11px]"
                          onClick={() =>
                            onDrillDown({
                              accountId: inv.accountId,
                              classification: 'review_classification',
                              includeInternalTransfers: true,
                            })
                          }
                        >
                          Open Review Queue for Account
                          <ArrowRight className="ml-1 h-3 w-3" />
                        </Button>
                      )}
                    </div>
                    <div className="divide-y divide-border rounded-md border border-border bg-card">
                      {inv.unclassifiedTransactions.slice(0, 8).map((u) => (
                        <div
                          key={u.txId}
                          className="flex items-center justify-between gap-3 px-3 py-1.5"
                        >
                          <div className="min-w-0 truncate">
                            <span className="font-mono text-[11px] text-muted-foreground">
                              {formatDateDisplay(u.date)}
                            </span>{' '}
                            <span className="font-medium text-foreground">{u.beneficiary}</span>
                            {u.suggestedClassification && (
                              <span className="ml-2 text-[11px] text-muted-foreground">
                                Suggested: {getClassificationLabel(u.suggestedClassification)}
                              </span>
                            )}
                          </div>
                          <span className="shrink-0 font-mono tabular-nums">
                            {u.debit > 0
                              ? `−${formatINR(u.debit, true)}`
                              : `+${formatINR(u.credit, true)}`}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-2.5 text-[11px] text-muted-foreground">
                  <span>
                    Read-only forensic audit: finTrack never alters imported records automatically
                    to force a balance match.
                  </span>
                  {onDrillDown && (
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-7 text-xs"
                      onClick={() =>
                        onDrillDown({
                          accountId: inv.accountId,
                          includeInternalTransfers: true,
                        })
                      }
                    >
                      Inspect All Account Transactions
                      <ArrowRight className="ml-1 h-3 w-3" />
                    </Button>
                  )}
                </div>
              </div>
            </td>
          </tr>
        )}
      </React.Fragment>
    );
  };

  return (
    <div className="space-y-6">
      {/* SECTION 1: Local Real Statement Dry-Run Validation */}
      <Card>
        <CardHeader className="border-b border-border pb-4">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <CardTitle className="flex items-center gap-2">
                <FileCheck2 className="h-4 w-4 text-primary" />
                Local Statement Validation (Dry-Run)
              </CardTitle>
              <CardDescription>
                Validate your actual local PDF, Excel (.xlsx, .xls), or CSV bank statements before
                or after import. Runs 100% locally in your browser without modifying or resetting
                your saved database.
              </CardDescription>
            </div>
            {reports.length > 0 && (
              <Button
                variant="outline"
                size="sm"
                onClick={handleClearValidationFiles}
                disabled={isValidating}
              >
                <Trash2 className="mr-1.5 h-3.5 w-3.5" />
                Clear Files
              </Button>
            )}
          </div>
        </CardHeader>

        <CardContent className="space-y-4 pt-4">
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept=".pdf,.csv,.xlsx,.xls"
            className="hidden"
            onChange={(e) => {
              handleFilesAdded(e.target.files);
              e.target.value = '';
            }}
          />

          <div
            onDragOver={(e) => {
              e.preventDefault();
              e.stopPropagation();
            }}
            onDrop={(e) => {
              e.preventDefault();
              e.stopPropagation();
              handleFilesAdded(e.dataTransfer.files);
            }}
            className="flex flex-col items-center justify-center rounded-lg border border-dashed border-border bg-secondary/20 px-6 py-7 text-center transition-colors hover:border-primary/50"
          >
            <FileUp className="mb-2 h-6 w-6 text-muted-foreground" />
            <div className="text-sm font-medium text-foreground">
              Drop real bank statement files here to validate extraction &amp; balance accuracy
            </div>
            <div className="mt-1 text-xs text-muted-foreground">
              Supports multi-file PDF, Excel (.xlsx, .xls), and CSV · Validates opening balance,
              credits, debits, closing balance, skipped rows, unclassified rows &amp; 11 financial
              categories
            </div>
            <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
              <Button
                size="sm"
                onClick={() => fileInputRef.current?.click()}
                disabled={isValidating}
              >
                {isValidating ? 'Validating Locally...' : 'Select Local Statements'}
              </Button>
              {uploadedFiles.length > 0 && !isValidating && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => void runValidation(uploadedFiles)}
                >
                  Re-run Validation ({uploadedFiles.length})
                </Button>
              )}
            </div>
            {progressText && (
              <div className="mt-3 text-xs font-medium text-primary">{progressText}</div>
            )}
          </div>

          {/* Password-protected PDF prompts */}
          {reports
            .filter((r) => r.status === 'needs_password')
            .map((r) => (
              <div
                key={`pw_${r.id}`}
                className="flex flex-col gap-2 rounded-md border border-amber-300/70 bg-amber-50/50 p-3 text-xs sm:flex-row sm:items-center sm:justify-between dark:border-amber-800 dark:bg-amber-950/20"
              >
                <div className="flex items-center gap-2">
                  <Lock className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
                  <div>
                    <span className="font-medium text-foreground">{r.fileName}</span> is
                    password-protected. Enter the PDF password locally to validate:
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <Input
                    type="password"
                    placeholder="PDF password"
                    value={passwordsByFile[r.fileName] || ''}
                    onChange={(e) =>
                      setPasswordsByFile((prev) => ({
                        ...prev,
                        [r.fileName]: e.target.value,
                      }))
                    }
                    className="h-8 w-44 text-xs"
                  />
                  <Button
                    size="sm"
                    className="h-8"
                    onClick={() => handleUnlockAndRevalidate(r.fileName)}
                    disabled={isValidating}
                  >
                    Unlock &amp; Validate
                  </Button>
                </div>
              </div>
            ))}

          {/* Per-file validation results table */}
          {reports.length > 0 && (
            <div className="overflow-x-auto rounded-md border border-border">
              <table className="w-full min-w-[960px] text-left text-xs">
                <thead className="border-b border-border bg-secondary/40 text-[11px] uppercase tracking-wide text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2.5 font-medium">File / Bank / Account</th>
                    <th className="px-3 py-2.5 text-right font-medium">Opening</th>
                    <th className="px-3 py-2.5 text-right font-medium">Total Credits</th>
                    <th className="px-3 py-2.5 text-right font-medium">Total Debits</th>
                    <th className="px-3 py-2.5 text-right font-medium">Expected Closing</th>
                    <th className="px-3 py-2.5 text-right font-medium">Printed Closing</th>
                    <th className="px-3 py-2.5 text-right font-medium">Difference</th>
                    <th className="px-3 py-2.5 text-right font-medium">Rows</th>
                    <th className="px-3 py-2.5 text-right font-medium">Skipped / Uncls.</th>
                    <th className="px-3 py-2.5 text-right font-medium">Details</th>
                  </tr>
                </thead>
                <tbody>
                  {reports.map((rep) => {
                    const isOpen = expandedFileId === rep.id;
                    return (
                      <React.Fragment key={rep.id}>
                        <tr className="border-b border-border/70 hover:bg-secondary/20">
                          <td className="px-3 py-2.5">
                            <div className="flex items-center gap-1.5 font-medium text-foreground">
                              {rep.fileFormat === 'pdf' ? (
                                <FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                              ) : (
                                <FileSpreadsheet className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                              )}
                              <span className="max-w-[210px] truncate">{rep.fileName}</span>
                            </div>
                            <div className="mt-0.5 text-[11px] text-muted-foreground">
                              {rep.bankName} · {rep.fileFormat.toUpperCase()}
                              {rep.accountNumberMasked ? ` · ${rep.accountNumberMasked}` : ''}
                              {rep.periodFrom && rep.periodTo
                                ? ` · ${formatDateDisplay(rep.periodFrom)} – ${formatDateDisplay(rep.periodTo)}`
                                : ''}
                            </div>
                            {rep.errorMessage && (
                              <div className="mt-1 text-[11px] text-red-600 dark:text-red-400">
                                {rep.errorMessage}
                              </div>
                            )}
                          </td>
                          <td className="px-3 py-2.5 text-right font-mono tabular-nums">
                            <div>{formatOptionalINR(rep.openingBalance, true)}</div>
                            <div className="text-[10px] text-muted-foreground">
                              {rep.openingBalanceSource}
                            </div>
                          </td>
                          <td className="px-3 py-2.5 text-right font-mono tabular-nums text-emerald-700 dark:text-emerald-400">
                            {formatINR(rep.totalCredits, true)}
                          </td>
                          <td className="px-3 py-2.5 text-right font-mono tabular-nums">
                            {formatINR(rep.totalDebits, true)}
                          </td>
                          <td className="px-3 py-2.5 text-right font-mono font-medium tabular-nums">
                            {formatOptionalINR(rep.expectedClosingBalance, true)}
                          </td>
                          <td className="px-3 py-2.5 text-right font-mono tabular-nums">
                            <div>{formatOptionalINR(rep.printedClosingBalance, true)}</div>
                            <div className="text-[10px] text-muted-foreground">
                              {rep.closingBalanceSource}
                            </div>
                          </td>
                          <td
                            className={`px-3 py-2.5 text-right font-mono font-semibold tabular-nums ${
                              rep.reconciliationStatus === 'matched'
                                ? 'text-emerald-600 dark:text-emerald-400'
                                : rep.reconciliationStatus === 'mismatch'
                                  ? 'text-red-600 dark:text-red-400'
                                  : 'text-muted-foreground'
                            }`}
                          >
                            {rep.reconciliationStatus === 'matched'
                              ? '₹0.00 (Matched)'
                              : rep.balanceDifference !== null
                                ? formatSignedINR(rep.balanceDifference)
                                : 'Unavailable'}
                            {rep.rowLevelMismatchCount > 0 && (
                              <div className="text-[10px] font-normal text-red-600 dark:text-red-400">
                                {rep.rowLevelMismatchCount} row gap(s)
                              </div>
                            )}
                          </td>
                          <td className="px-3 py-2.5 text-right font-mono tabular-nums">
                            <div>{rep.validTransactionCount}</div>
                            {rep.duplicateCount > 0 && (
                              <div className="text-[10px] text-muted-foreground">
                                {rep.duplicateCount} dup
                              </div>
                            )}
                          </td>
                          <td className="px-3 py-2.5 text-right font-mono tabular-nums">
                            <div>{rep.skippedRowsCount} skipped</div>
                            <div
                              className={`text-[10px] ${
                                rep.unclassifiedCount > 0
                                  ? 'text-amber-600 dark:text-amber-400'
                                  : 'text-emerald-600 dark:text-emerald-400'
                              }`}
                            >
                              {rep.unclassifiedCount} unclassified
                            </div>
                          </td>
                          <td className="px-3 py-2.5 text-right">
                            <Button
                              variant="ghost"
                              size="sm"
                              className="h-7 px-2 text-xs"
                              onClick={() => setExpandedFileId(isOpen ? null : rep.id)}
                            >
                              {isOpen ? 'Hide' : 'Inspect'}
                            </Button>
                          </td>
                        </tr>

                        {isOpen && (
                          <tr className="border-b border-border bg-secondary/20">
                            <td colSpan={10} className="p-4">
                              <div className="space-y-4">
                                <div className="flex flex-wrap gap-x-6 gap-y-1 text-[11px] text-muted-foreground">
                                  <span>Strategy: {rep.strategyUsed}</span>
                                  <span>Order: {rep.chronologicalOrder}</span>
                                  <span>Pages: {rep.pageCount || 1}</span>
                                  <span>Matched Account: {rep.matchedAccountName}</span>
                                  <span>
                                    Review Queue: {rep.reviewCount} / {rep.validTransactionCount}
                                  </span>
                                </div>

                                {/* Row Mismatches */}
                                {rep.rowMismatchSamples.length > 0 && (
                                  <div className="space-y-1">
                                    <div className="font-semibold text-red-700 dark:text-red-400">
                                      Running-Balance Mismatches ({rep.rowMismatchSamples.length})
                                    </div>
                                    <div className="divide-y divide-border rounded-md border border-border bg-card">
                                      {rep.rowMismatchSamples.slice(0, 10).map((m, idx) => (
                                        <div
                                          key={idx}
                                          className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5"
                                        >
                                          <span>
                                            {formatDateDisplay(m.date)} · {m.beneficiary} (
                                            {m.debit > 0
                                              ? `Dr ${formatINR(m.debit, true)}`
                                              : `Cr ${formatINR(m.credit, true)}`}
                                            )
                                          </span>
                                          <span className="font-mono text-[11px] tabular-nums text-red-600 dark:text-red-400">
                                            Expected {formatOptionalINR(m.expectedBalance, true)} vs
                                            Printed {formatOptionalINR(m.actualBalance, true)} (Δ{' '}
                                            {formatSignedINR(m.delta)})
                                          </span>
                                        </div>
                                      ))}
                                    </div>
                                  </div>
                                )}

                                {/* Skipped & Unrecognized Rows */}
                                {(rep.skippedRowDetails.length > 0 ||
                                  rep.unrecognizedRows.length > 0) && (
                                  <div className="space-y-1">
                                    <div className="font-semibold text-foreground">
                                      Skipped / Excluded Rows ({rep.skippedRowDetails.length}) &amp;
                                      Unrecognized Rows ({rep.unrecognizedRows.length})
                                    </div>
                                    <div className="max-h-40 divide-y divide-border overflow-y-auto rounded-md border border-border bg-card">
                                      {rep.unrecognizedRows.slice(0, 12).map((u, idx) => (
                                        <div
                                          key={`unrec_${idx}`}
                                          className="flex items-center justify-between gap-2 px-3 py-1.5 text-[11px]"
                                        >
                                          <span className="truncate font-mono text-foreground">
                                            Row {u.rowIndex}: {u.rawText}
                                          </span>
                                          <span className="shrink-0 text-amber-600 dark:text-amber-400">
                                            {u.reason}
                                          </span>
                                        </div>
                                      ))}
                                      {rep.skippedRowDetails.slice(0, 12).map((s, idx) => (
                                        <div
                                          key={`skip_${idx}`}
                                          className="flex items-center justify-between gap-2 px-3 py-1.5 text-[11px]"
                                        >
                                          <span className="truncate font-mono text-muted-foreground">
                                            [{s.category}] {s.rawText}
                                          </span>
                                          <span className="shrink-0 text-muted-foreground">
                                            {s.reason}
                                          </span>
                                        </div>
                                      ))}
                                    </div>
                                  </div>
                                )}

                                {/* Unclassified Preview Rows */}
                                {rep.unclassifiedSamples.length > 0 && (
                                  <div className="space-y-1">
                                    <div className="font-semibold text-amber-700 dark:text-amber-400">
                                      Uncertain / Unclassified Preview Rows (
                                      {rep.unclassifiedCount})
                                    </div>
                                    <div className="max-h-44 divide-y divide-border overflow-y-auto rounded-md border border-border bg-card">
                                      {rep.unclassifiedSamples.slice(0, 12).map((u, idx) => (
                                        <div
                                          key={idx}
                                          className="flex items-center justify-between gap-3 px-3 py-1.5 text-[11px]"
                                        >
                                          <div className="min-w-0 truncate">
                                            <span className="font-mono text-muted-foreground">
                                              {formatDateDisplay(u.date)}
                                            </span>{' '}
                                            <span className="font-medium text-foreground">
                                              {u.beneficiary}
                                            </span>
                                            <span className="ml-2 text-muted-foreground">
                                              — {u.narration}
                                            </span>
                                          </div>
                                          <span className="shrink-0 font-mono tabular-nums">
                                            {u.debit > 0
                                              ? `−${formatINR(u.debit, true)}`
                                              : `+${formatINR(u.credit, true)}`}
                                          </span>
                                        </div>
                                      ))}
                                    </div>
                                  </div>
                                )}

                                {/* 11-Category Financial Preview for this file */}
                                <div className="space-y-1">
                                  <div className="font-semibold text-foreground">
                                    Predicted Financial Category Distribution
                                  </div>
                                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
                                    {rep.financialPreview.categories
                                      .filter((c) => c.transactionCount > 0)
                                      .map((c) => (
                                        <div
                                          key={c.key}
                                          className="rounded-md border border-border bg-card px-3 py-2"
                                        >
                                          <div className="truncate text-[11px] text-muted-foreground">
                                            {c.label}
                                          </div>
                                          <div className="mt-0.5 flex items-baseline justify-between gap-2">
                                            <span className="font-mono font-semibold tabular-nums text-foreground">
                                              {formatINR(c.metricAmount, false)}
                                            </span>
                                            <span className="font-mono text-[10px] text-muted-foreground">
                                              {c.transactionCount} tx
                                            </span>
                                          </div>
                                        </div>
                                      ))}
                                  </div>
                                </div>
                              </div>
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      {/* SECTION 2: Live Ledger Cross-Engine Consistency & 11-Category Financial Accuracy */}
      <Card>
        <CardHeader className="border-b border-border pb-4">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <CardTitle className="flex items-center gap-2">
                <ShieldCheck className="h-4 w-4 text-primary" />
                Live Ledger Financial Accuracy Audit
              </CardTitle>
              <CardDescription>
                Independent verification of all 11 financial categories and cross-engine accounting
                invariants across {systemAudit.totalAccounts} account(s) and{' '}
                {systemAudit.totalTransactions} saved transaction(s)
              </CardDescription>
            </div>
            <Button
              variant="ghost"
              size="sm"
              className="text-xs"
              onClick={() => setShowConsistencyDetails((v) => !v)}
            >
              {showConsistencyDetails ? 'Hide Invariants' : 'Show Invariants'}
            </Button>
          </div>
        </CardHeader>

        <CardContent className="space-y-5 pt-4">
          {/* Top Audit Summary Strip */}
          <div className="grid grid-cols-2 divide-y divide-border overflow-hidden rounded-md border border-border sm:grid-cols-5 sm:divide-x sm:divide-y-0">
            <div className="p-3">
              <div className="text-[11px] text-muted-foreground">Engine Invariants</div>
              <div
                className={`mt-1 font-mono text-base font-semibold tabular-nums ${
                  systemAudit.allConsistencyChecksPassed
                    ? 'text-emerald-600 dark:text-emerald-400'
                    : 'text-red-600 dark:text-red-400'
                }`}
              >
                {systemAudit.consistencyChecks.filter((c) => c.passed).length}/
                {systemAudit.consistencyChecks.length} Passed
              </div>
            </div>
            <div className="p-3">
              <div className="text-[11px] text-muted-foreground">Account Reconciliation</div>
              <div className="mt-1 font-mono text-base font-semibold tabular-nums text-foreground">
                {systemAudit.reconciledAccountCount} matched · {systemAudit.mismatchedAccountCount}{' '}
                diff
              </div>
              {systemAudit.unavailableBalanceAccountCount > 0 && (
                <div className="text-[10px] text-muted-foreground">
                  {systemAudit.unavailableBalanceAccountCount} without printed bal
                </div>
              )}
            </div>
            <div className="p-3">
              <div className="text-[11px] text-muted-foreground">Transactions Accounted</div>
              <div className="mt-1 font-mono text-base font-semibold tabular-nums text-foreground">
                {systemAudit.financialAccuracy.totalAccountedTransactions}/
                {systemAudit.financialAccuracy.totalTransactionsAudited}
              </div>
            </div>
            <div className="p-3">
              <div className="text-[11px] text-muted-foreground">Unclassified / Review</div>
              <div
                className={`mt-1 font-mono text-base font-semibold tabular-nums ${
                  systemAudit.totalUnclassifiedCount > 0
                    ? 'text-amber-600 dark:text-amber-400'
                    : 'text-emerald-600 dark:text-emerald-400'
                }`}
              >
                {systemAudit.totalUnclassifiedCount} ({systemAudit.totalReviewPendingCount} review)
              </div>
            </div>
            <div className="p-3">
              <div className="text-[11px] text-muted-foreground">Audit Flags</div>
              <div
                className={`mt-1 font-mono text-base font-semibold tabular-nums ${
                  systemAudit.totalClassificationIssues +
                    systemAudit.totalPotentialDuplicates +
                    systemAudit.totalPossibleMissingGaps >
                  0
                    ? 'text-red-600 dark:text-red-400'
                    : 'text-emerald-600 dark:text-emerald-400'
                }`}
              >
                {systemAudit.totalClassificationIssues +
                  systemAudit.totalPotentialDuplicates +
                  systemAudit.totalPossibleMissingGaps}
              </div>
              <div className="text-[10px] text-muted-foreground">
                {systemAudit.totalPossibleMissingGaps} gaps · {systemAudit.totalPotentialDuplicates}{' '}
                dups · {systemAudit.totalClassificationIssues} cls
              </div>
            </div>
          </div>

          {/* Cross-Engine Consistency Checks */}
          {showConsistencyDetails && (
            <div className="divide-y divide-border rounded-md border border-border">
              {systemAudit.consistencyChecks.map((chk) => (
                <div
                  key={chk.id}
                  className="flex flex-col justify-between gap-2 px-3.5 py-2.5 text-xs sm:flex-row sm:items-center"
                >
                  <div className="flex items-start gap-2">
                    {chk.passed ? (
                      <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                    ) : (
                      <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-600 dark:text-red-400" />
                    )}
                    <div>
                      <div className="font-medium text-foreground">{chk.label}</div>
                      <div className="text-[11px] text-muted-foreground">{chk.detail}</div>
                    </div>
                  </div>
                  <div className="shrink-0 text-right font-mono text-[11px] tabular-nums">
                    <div>
                      {chk.leftLabel}: {formatINR(chk.leftValue, true)}
                    </div>
                    <div className="text-muted-foreground">
                      {chk.rightLabel}: {formatINR(chk.rightValue, true)}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* 11-Category Financial Accuracy Table */}
          <div className="overflow-x-auto rounded-md border border-border">
            <table className="w-full min-w-[820px] text-left text-xs">
              <thead className="border-b border-border bg-secondary/40 text-[11px] uppercase tracking-wide text-muted-foreground">
                <tr>
                  <th className="px-3 py-2.5 font-medium">Financial Category</th>
                  <th className="px-3 py-2.5 text-right font-medium">Tx Count</th>
                  <th className="px-3 py-2.5 text-right font-medium">Total Debits</th>
                  <th className="px-3 py-2.5 text-right font-medium">Total Credits</th>
                  <th className="px-3 py-2.5 text-right font-medium">Metric Contribution</th>
                  <th className="px-3 py-2.5 text-right font-medium">Net Bank Impact</th>
                  <th className="px-3 py-2.5 text-right font-medium">Inspect</th>
                </tr>
              </thead>
              <tbody>
                {systemAudit.financialAccuracy.categories.map((cat) => (
                  <tr key={cat.key} className="border-b border-border/70 hover:bg-secondary/20">
                    <td className="px-3 py-2.5">
                      <div className="font-medium text-foreground">{cat.label}</div>
                      <div className="text-[11px] text-muted-foreground">{cat.note}</div>
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono tabular-nums">
                      {cat.transactionCount}
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono tabular-nums">
                      {formatINR(cat.totalDebits, true)}
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono tabular-nums">
                      {formatINR(cat.totalCredits, true)}
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono font-semibold tabular-nums text-foreground">
                      {formatINR(cat.metricAmount, true)}
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono tabular-nums text-muted-foreground">
                      {formatSignedINR(cat.bankBalanceImpact)}
                    </td>
                    <td className="px-3 py-2.5 text-right">
                      {onDrillDown && cat.transactionCount > 0 ? (
                        <Button
                          variant="ghost"
                          size="sm"
                          className="h-7 px-2 text-xs"
                          onClick={() =>
                            onDrillDown({
                              classification: cat.classificationFilter,
                              includeInternalTransfers: cat.key === 'internal_transfers',
                            })
                          }
                        >
                          View
                        </Button>
                      ) : (
                        <span className="text-muted-foreground">—</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Additional Accounting Buckets (complete conservation) */}
          <div className="grid grid-cols-2 gap-3 rounded-md border border-border bg-secondary/20 p-3 text-xs sm:grid-cols-3 lg:grid-cols-6">
            <div>
              <div className="text-[11px] text-muted-foreground">Other Earned Income</div>
              <div className="mt-0.5 font-mono font-medium tabular-nums">
                {formatINR(systemAudit.financialAccuracy.additionalBuckets.otherIncomeAmount, false)}{' '}
                <span className="text-[10px] text-muted-foreground">
                  ({systemAudit.financialAccuracy.additionalBuckets.otherIncomeCount})
                </span>
              </div>
            </div>
            <div>
              <div className="text-[11px] text-muted-foreground">ATM Cash Withdrawals</div>
              <div className="mt-0.5 font-mono font-medium tabular-nums">
                {formatINR(
                  systemAudit.financialAccuracy.additionalBuckets.cashWithdrawalAmount,
                  false
                )}{' '}
                <span className="text-[10px] text-muted-foreground">
                  ({systemAudit.financialAccuracy.additionalBuckets.cashWithdrawalCount})
                </span>
              </div>
            </div>
            <div>
              <div className="text-[11px] text-muted-foreground">CC EMI (Excluded)</div>
              <div className="mt-0.5 font-mono font-medium tabular-nums">
                {formatINR(
                  systemAudit.financialAccuracy.additionalBuckets.creditCardEmiAmount,
                  false
                )}{' '}
                <span className="text-[10px] text-muted-foreground">
                  ({systemAudit.financialAccuracy.additionalBuckets.creditCardEmiCount})
                </span>
              </div>
            </div>
            <div>
              <div className="text-[11px] text-muted-foreground">Borrowed Principal Repaid</div>
              <div className="mt-0.5 font-mono font-medium tabular-nums">
                {formatINR(
                  systemAudit.financialAccuracy.additionalBuckets.loanPrincipalRepaidAmount,
                  false
                )}{' '}
                <span className="text-[10px] text-muted-foreground">
                  ({systemAudit.financialAccuracy.additionalBuckets.loanPrincipalRepaidCount})
                </span>
              </div>
            </div>
            <div>
              <div className="text-[11px] text-muted-foreground">Interest Paid</div>
              <div className="mt-0.5 font-mono font-medium tabular-nums">
                {formatINR(
                  systemAudit.financialAccuracy.additionalBuckets.loanInterestPaidAmount,
                  false
                )}{' '}
                <span className="text-[10px] text-muted-foreground">
                  ({systemAudit.financialAccuracy.additionalBuckets.loanInterestPaidCount})
                </span>
              </div>
            </div>
            <div>
              <div className="text-[11px] text-muted-foreground">Unclassified Rows</div>
              <div className="mt-0.5 font-mono font-medium tabular-nums text-amber-700 dark:text-amber-400">
                {systemAudit.financialAccuracy.additionalBuckets.unclassifiedCount} rows
              </div>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* SECTION 3: Per-Account Reconciliation Investigation */}
      <Card>
        <CardHeader className="border-b border-border pb-4">
          <CardTitle className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 text-amber-600 dark:text-amber-400" />
            Per-Account Reconciliation Investigation
          </CardTitle>
          <CardDescription>
            Full evidence breakdown for every bank account — exact balance differences, missing
            running-balance gaps, duplicates, unclassified items, and possible classification errors
          </CardDescription>
        </CardHeader>
        <CardContent className="pt-4">
          {systemAudit.accountInvestigations.length === 0 ? (
            <div className="rounded-md border border-border bg-secondary/20 px-4 py-8 text-center text-xs text-muted-foreground">
              No bank accounts found in local storage yet. Import statements or run a dry-run
              validation above.
            </div>
          ) : (
            <div className="overflow-x-auto rounded-md border border-border">
              <table className="w-full min-w-[960px] text-left text-xs">
                <thead className="border-b border-border bg-secondary/40 text-[11px] uppercase tracking-wide text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2.5 font-medium">Account</th>
                    <th className="px-3 py-2.5 text-right font-medium">Opening</th>
                    <th className="px-3 py-2.5 text-right font-medium">Credits</th>
                    <th className="px-3 py-2.5 text-right font-medium">Debits</th>
                    <th className="px-3 py-2.5 text-right font-medium">Expected Closing</th>
                    <th className="px-3 py-2.5 text-right font-medium">Printed Closing</th>
                    <th className="px-3 py-2.5 text-right font-medium">Difference</th>
                    <th className="px-3 py-2.5 text-right font-medium">Tx / Skipped</th>
                    <th className="px-3 py-2.5 text-right font-medium">Flags</th>
                    <th className="px-3 py-2.5 text-right font-medium">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {systemAudit.accountInvestigations.map((inv) =>
                    renderAccountInvestigationRow(inv)
                  )}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
