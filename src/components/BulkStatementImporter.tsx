import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Eye,
  EyeOff,
  FileSpreadsheet,
  FileText,
  FileUp,
  Loader2,
  Lock,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  Trash2,
  Wrench,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import type {
  BankAccount,
  BankCode,
  CategorizationRule,
  Entity,
  FinancialClassification,
  NavPage,
  PdfParserConfig,
  Transaction,
  TransactionType,
} from '../types/finance';
import { db } from '../db/database';
import { isNonTransactionRole } from '../lib/parser/statementParser';
import {
  BANK_CATALOG,
  detectFileFormatFromName,
} from '../lib/parser/bulkImportCore';
import {
  applyThreeLevelDuplicateAnalysis,
  clearBulkBatchSnapshot,
  commitBulkImportBatch,
  createBulkFileItem,
  loadBulkBatchSnapshot,
  processBulkFilesWithConcurrency,
  processSingleStatementFile,
  saveBulkBatchSnapshot,
  type BulkBatchSessionSnapshot,
  type BulkImportReport,
  type BulkPreviewRow,
  type BulkStatementFileItem,
} from '../lib/parser/bulkImportEngine';
import {
  FINANCIAL_CLASSIFICATIONS,
  getClassificationMeta,
  inferTransactionClassification,
} from '../lib/engine/accountingEngine';
import { formatDateDisplay, formatINR } from '../lib/utils';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './ui/card';
import { Button } from './ui/button';
import { Input, SelectNative } from './ui/input';

interface BulkStatementImporterProps {
  accounts: BankAccount[];
  rules: CategorizationRule[];
  entities: Entity[];
  pdfParserConfigs: PdfParserConfig[];
  isDemoMode: boolean;
  initialFiles?: File[];
  onConsumedInitialFiles?: () => void;
  onOpenInSingleDebugger?: (file: File) => void;
  onOpenAdvancedDiagnostics?: () => void;
  onNavigate: (page: NavPage) => void;
}

const BANK_OPTIONS: BankCode[] = [
  'SBI',
  'HDFC',
  'ICICI',
  'AXIS',
  'BOI',
  'KOTAK',
  'SLICE',
  'PNB',
  'GENERIC',
];

const TX_TYPES: Array<{ value: 'all' | TransactionType; label: string }> = [
  { value: 'all', label: 'All Payment Modes' },
  { value: 'UPI', label: 'UPI' },
  { value: 'IMPS', label: 'IMPS' },
  { value: 'NEFT', label: 'NEFT' },
  { value: 'RTGS', label: 'RTGS' },
  { value: 'CARD', label: 'Card' },
  { value: 'ATM', label: 'ATM' },
  { value: 'CASH', label: 'Cash' },
  { value: 'CHARGES', label: 'Bank Charges' },
  { value: 'OTHER', label: 'Other' },
];

type PreviewStatusFilter =
  | 'all'
  | 'uncertain_cls'
  | 'exceptions'
  | 'valid'
  | 'uncertain_dup'
  | 'exact_dup';

const GUIDED_STEPS = [
  { num: 1, label: 'Select files' },
  { num: 2, label: 'Detect bank & file type' },
  { num: 3, label: 'Process statements' },
  { num: 4, label: 'Preview transactions' },
  { num: 5, label: 'Review uncertain classifications' },
  { num: 6, label: 'Import confirmed transactions' },
];

const PAGE_SIZE = 40;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function isRowException(row: BulkPreviewRow): boolean {
  return (
    row.validationErrors.length > 0 ||
    row.duplicateStatus === 'uncertain' ||
    row.reconciliation?.status === 'mismatch'
  );
}

function getPreviewRowClassificationInfo(row: BulkPreviewRow): {
  classification: FinancialClassification;
  suggested?: FinancialClassification;
  needsReview: boolean;
} {
  if (row.classificationEdited && row.classification) {
    return {
      classification: row.classification,
      needsReview: false,
    };
  }
  const inferred = inferTransactionClassification({
    debit: row.debit,
    credit: row.credit,
    description: row.description,
    originalNarration: row.originalNarration,
    beneficiary: row.beneficiary,
    transactionType: row.transactionType,
    isInternalTransfer: false,
  });
  return {
    classification: inferred.classification,
    suggested: inferred.suggestedClassification,
    needsReview:
      inferred.classificationStatus === 'review' || inferred.classification === 'unclassified',
  };
}

export function BulkStatementImporter({
  accounts,
  rules,
  entities,
  pdfParserConfigs,
  isDemoMode,
  initialFiles,
  onConsumedInitialFiles,
  onOpenInSingleDebugger,
  onOpenAdvancedDiagnostics,
  onNavigate,
}: BulkStatementImporterProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [items, setItems] = useState<BulkStatementFileItem[]>([]);
  const [isBatchProcessing, setIsBatchProcessing] = useState(false);
  const [isCommitting, setIsCommitting] = useState(false);
  const [finalReport, setFinalReport] = useState<BulkImportReport | null>(null);
  const [existingDbTxs, setExistingDbTxs] = useState<Transaction[]>([]);
  const [passwordInputs, setPasswordInputs] = useState<Record<string, string>>({});
  const [expandedDiagId, setExpandedDiagId] = useState<string | null>(null);
  const [showAllPreviewTable, setShowAllPreviewTable] = useState(true);
  const [previousSnapshot, setPreviousSnapshot] = useState<BulkBatchSessionSnapshot | null>(() =>
    loadBulkBatchSnapshot()
  );

  // Filters for transaction preview & uncertain classification review
  const [statementFilter, setStatementFilter] = useState<string>('all');
  const [bankFilter, setBankFilter] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<PreviewStatusFilter>('all');
  const [txTypeFilter, setTxTypeFilter] = useState<'all' | TransactionType>('all');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [previewPage, setPreviewPage] = useState<number>(1);

  const liveRules = useMemo(() => rules.filter((r) => !r.id.startsWith('rule_demo_')), [rules]);
  const liveAccounts = useMemo(() => accounts.filter((a) => !a.isDemo), [accounts]);

  useEffect(() => {
    let active = true;
    db.transactions
      .filter((t) => !t.isDemo)
      .toArray()
      .then((txs) => {
        if (active) setExistingDbTxs(txs);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [finalReport]);

  useEffect(() => {
    if (finalReport) return;
    if (items.length > 0) {
      saveBulkBatchSnapshot(items);
    }
  }, [items, finalReport]);

  const rerunDedupeOnItems = useCallback(
    (nextItems: BulkStatementFileItem[], dbTxsOverride?: Transaction[]) => {
      return applyThreeLevelDuplicateAnalysis(
        nextItems,
        dbTxsOverride ?? existingDbTxs,
        liveAccounts
      );
    },
    [existingDbTxs, liveAccounts]
  );

  const enqueueAndProcessFiles = useCallback(
    async (fileList: File[]) => {
      if (fileList.length === 0) return;

      const supported: File[] = [];
      let unsupportedCount = 0;

      for (const f of fileList) {
        if (detectFileFormatFromName(f.name)) supported.push(f);
        else unsupportedCount++;
      }

      if (unsupportedCount > 0) {
        toast.warning(
          `Skipped ${unsupportedCount} unsupported file${unsupportedCount === 1 ? '' : 's'} (PDF, Excel, and CSV only).`
        );
      }

      if (supported.length === 0) return;

      setFinalReport(null);
      setPreviousSnapshot(null);

      const newItems = supported
        .map((f) => createBulkFileItem(f, liveAccounts))
        .filter((x): x is BulkStatementFileItem => x !== null);

      setItems((prev) => [...prev, ...newItems]);
      setIsBatchProcessing(true);

      try {
        const latestDbTxs = await db.transactions.filter((t) => !t.isDemo).toArray();
        setExistingDbTxs(latestDbTxs);

        const processedNew = await processBulkFilesWithConcurrency(
          newItems,
          {
            existingAccounts: liveAccounts,
            liveRules,
            pdfParserConfigs,
            concurrency: 2,
          },
          (updatedItem) => {
            setItems((prev) =>
              prev.map((it) => (it.id === updatedItem.id ? updatedItem : it))
            );
          }
        );

        const processedMap = new Map(processedNew.map((p) => [p.id, p]));
        setItems((prev) => {
          const merged = prev.map((it) => processedMap.get(it.id) || it);
          return applyThreeLevelDuplicateAnalysis(merged, latestDbTxs, liveAccounts);
        });

        const okCount = processedNew.filter((p) => p.status === 'parsed').length;
        const attentionCount = processedNew.filter(
          (p) => p.status === 'needs_password' || p.status === 'error'
        ).length;

        if (okCount > 0 && attentionCount === 0) {
          toast.success(
            `Validated ${okCount} statement${okCount === 1 ? '' : 's'}. Ready to confirm import.`
          );
        } else {
          toast.info(
            `Processed ${okCount} statement${okCount === 1 ? '' : 's'}${
              attentionCount > 0 ? ` · ${attentionCount} need attention` : ''
            }.`
          );
        }
      } finally {
        setIsBatchProcessing(false);
      }
    },
    [liveAccounts, liveRules, pdfParserConfigs]
  );

  useEffect(() => {
    if (initialFiles && initialFiles.length > 0) {
      const filesCopy = [...initialFiles];
      onConsumedInitialFiles?.();
      void enqueueAndProcessFiles(filesCopy);
    }
  }, [initialFiles, onConsumedInitialFiles, enqueueAndProcessFiles]);

  const handleRetrySingleFile = async (
    itemId: string,
    overrides?: {
      password?: string;
      bankOverride?: BulkStatementFileItem['bankOverride'];
    }
  ) => {
    const target = items.find((i) => i.id === itemId);
    if (!target) return;

    const updatedInput: BulkStatementFileItem = {
      ...target,
      password: overrides?.password !== undefined ? overrides.password : target.password,
      bankOverride:
        overrides?.bankOverride !== undefined ? overrides.bankOverride : target.bankOverride,
      status: 'parsing',
      progressPct: 10,
      progressMessage: 'Retrying local extraction...',
      errorMessage: undefined,
    };

    setItems((prev) => prev.map((it) => (it.id === itemId ? updatedInput : it)));

    const processed = await processSingleStatementFile(
      updatedInput,
      {
        existingAccounts: liveAccounts,
        liveRules,
        pdfParserConfigs,
      },
      (pct, msg) => {
        setItems((prev) =>
          prev.map((it) =>
            it.id === itemId
              ? { ...it, status: 'parsing', progressPct: pct, progressMessage: msg }
              : it
          )
        );
      }
    );

    setItems((prev) => {
      const merged = prev.map((it) => (it.id === itemId ? processed : it));
      return rerunDedupeOnItems(merged);
    });

    if (processed.status === 'parsed') {
      toast.success(`Parsed "${processed.fileName}".`);
    } else if (processed.status === 'needs_password') {
      toast.error(`Password required for "${processed.fileName}".`);
    } else if (processed.status === 'error') {
      toast.error(processed.errorMessage || `Could not parse "${processed.fileName}".`);
    }
  };

  const handleRetryAllFailed = async () => {
    const failedItems = items.filter((i) => i.status === 'error');
    if (failedItems.length === 0) return;

    setIsBatchProcessing(true);
    try {
      const processed = await processBulkFilesWithConcurrency(
        failedItems,
        {
          existingAccounts: liveAccounts,
          liveRules,
          pdfParserConfigs,
          concurrency: 2,
        },
        (updatedItem) => {
          setItems((prev) => prev.map((it) => (it.id === updatedItem.id ? updatedItem : it)));
        }
      );
      const map = new Map(processed.map((p) => [p.id, p]));
      setItems((prev) => {
        const merged = prev.map((it) => map.get(it.id) || it);
        return rerunDedupeOnItems(merged);
      });
    } finally {
      setIsBatchProcessing(false);
    }
  };

  const handleTargetAccountChange = (itemId: string, nextAccountId: string) => {
    setItems((prev) => {
      const next = prev.map((it) =>
        it.id === itemId
          ? {
              ...it,
              targetAccountId: nextAccountId,
              accountMatchConfidence: 'manual' as const,
            }
          : it
      );
      return rerunDedupeOnItems(next);
    });
  };

  const handleNewAccountMetaChange = (
    itemId: string,
    patch: { newAccountName?: string; newAccountMasked?: string }
  ) => {
    setItems((prev) => {
      const next = prev.map((it) => (it.id === itemId ? { ...it, ...patch } : it));
      return rerunDedupeOnItems(next);
    });
  };

  const handleToggleExcludeFile = (itemId: string) => {
    setItems((prev) => {
      const next = prev.map((it) => {
        if (it.id !== itemId) return it;
        if (it.status === 'excluded') {
          return {
            ...it,
            status: (it.rows.length > 0 ? 'parsed' : 'error') as BulkStatementFileItem['status'],
          };
        }
        return { ...it, status: 'excluded' as const };
      });
      return rerunDedupeOnItems(next);
    });
  };

  const handleRemoveFile = (itemId: string) => {
    setItems((prev) => {
      const next = prev.filter((it) => it.id !== itemId);
      if (next.length === 0) clearBulkBatchSnapshot();
      return rerunDedupeOnItems(next);
    });
  };

  const handleToggleRowSelection = (statementId: string, rowKey: string) => {
    setItems((prev) =>
      prev.map((it) => {
        if (it.statementId !== statementId) return it;
        return {
          ...it,
          rows: it.rows.map((r) =>
            r.rowKey === rowKey
              ? { ...r, selected: !r.selected, userSelectionOverride: true }
              : r
          ),
        };
      })
    );
  };

  const handleRowClassificationChange = (
    statementId: string,
    rowKey: string,
    classification: FinancialClassification
  ) => {
    setItems((prev) =>
      prev.map((it) => {
        if (it.statementId !== statementId) return it;
        return {
          ...it,
          rows: it.rows.map((r) =>
            r.rowKey === rowKey
              ? { ...r, classification, classificationEdited: true }
              : r
          ),
        };
      })
    );
  };

  const handleBulkSelectMode = (action: 'include_uncertain' | 'skip_uncertain') => {
    setItems((prev) =>
      prev.map((it) => {
        if (it.status !== 'parsed') return it;
        return {
          ...it,
          rows: it.rows.map((r) => {
            if (isNonTransactionRole(r.rowRole) || r.validationErrors.length > 0) return r;
            if (r.duplicateStatus === 'uncertain') {
              return {
                ...r,
                selected: action === 'include_uncertain',
                userSelectionOverride: true,
              };
            }
            return r;
          }),
        };
      })
    );
  };

  const { allTxRows, summaryMetrics, uniqueBanksInBatch } = useMemo(() => {
    const rows: BulkPreviewRow[] = [];
    const bankSet = new Set<string>();
    let totalValid = 0;
    let exceptionRowCount = 0;
    let uncertainClsCount = 0;
    let exactDupCount = 0;
    let uncertainDupCount = 0;
    let selectedReadyCount = 0;
    let hasCustomSelection = false;

    for (const it of items) {
      if (it.status !== 'parsed') continue;
      bankSet.add(it.metadata.bankName);
      for (const r of it.rows) {
        if (isNonTransactionRole(r.rowRole)) continue;
        rows.push(r);
        const hasErrors = r.validationErrors.length > 0;
        if (r.duplicateStatus === 'exact') exactDupCount++;
        else if (r.duplicateStatus === 'uncertain') uncertainDupCount++;
        if (!hasErrors && r.duplicateStatus !== 'exact') {
          totalValid++;
          if (getPreviewRowClassificationInfo(r).needsReview) {
            uncertainClsCount++;
          }
        }
        if (isRowException(r)) exceptionRowCount++;
        if (r.selected && !hasErrors) selectedReadyCount++;
        if (r.userSelectionOverride) hasCustomSelection = true;
      }
    }

    const failedStatements = items.filter(
      (i) => i.status === 'error' || i.status === 'needs_password'
    ).length;
    const processedFiles = items.filter(
      (i) => i.status !== 'queued' && i.status !== 'parsing'
    ).length;
    const totalPages = items.reduce((s, i) => s + (i.pageCount || 0), 0);

    return {
      allTxRows: rows,
      uniqueBanksInBatch: Array.from(bankSet).sort(),
      summaryMetrics: {
        totalFiles: items.length,
        processedFiles,
        parsedFiles: items.filter((i) => i.status === 'parsed').length,
        failedStatements,
        totalPages,
        totalExtracted: rows.length,
        totalValid,
        exceptionRowCount,
        uncertainClsCount,
        exactDupCount,
        uncertainDupCount,
        selectedReadyCount,
        hasCustomSelection,
      },
    };
  }, [items]);

  const filteredRows = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();

    return allTxRows.filter((r) => {
      if (statementFilter !== 'all' && r.statementId !== statementFilter) return false;
      if (bankFilter !== 'all' && r.bankName !== bankFilter) return false;
      if (txTypeFilter !== 'all' && r.transactionType !== txTypeFilter) return false;

      if (statusFilter === 'uncertain_cls') {
        if (r.validationErrors.length > 0 || r.duplicateStatus === 'exact') return false;
        if (!getPreviewRowClassificationInfo(r).needsReview) return false;
      } else if (statusFilter === 'exceptions') {
        if (!isRowException(r)) return false;
      } else if (statusFilter === 'valid') {
        if (r.validationErrors.length > 0 || r.duplicateStatus === 'exact') return false;
      } else if (statusFilter === 'exact_dup') {
        if (r.duplicateStatus !== 'exact') return false;
      } else if (statusFilter === 'uncertain_dup') {
        if (r.duplicateStatus !== 'uncertain') return false;
      }

      if (q) {
        const hay = `${r.originalNarration} ${r.description} ${r.beneficiary} ${r.referenceNo || ''} ${r.sourceFileName} ${r.bankName}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }

      return true;
    });
  }, [allTxRows, statementFilter, bankFilter, txTypeFilter, statusFilter, searchQuery]);

  useEffect(() => {
    setPreviewPage(1);
  }, [statementFilter, bankFilter, txTypeFilter, statusFilter, searchQuery]);

  const totalPagesPreview = Math.max(1, Math.ceil(filteredRows.length / PAGE_SIZE));
  const pagedRows = useMemo(() => {
    const start = (previewPage - 1) * PAGE_SIZE;
    return filteredRows.slice(start, start + PAGE_SIZE);
  }, [filteredRows, previewPage]);

  // Determine active step for the 6-step finTrack import workflow
  const activeStepNum = useMemo(() => {
    if (finalReport) return 6;
    if (items.length === 0) return 1;
    if (isBatchProcessing) return 3;
    if (
      summaryMetrics.uncertainClsCount > 0 ||
      summaryMetrics.exceptionRowCount > 0 ||
      summaryMetrics.failedStatements > 0
    ) {
      return 5;
    }
    if (summaryMetrics.totalValid > 0) return 6;
    return 2;
  }, [finalReport, items.length, isBatchProcessing, summaryMetrics]);

  const handleCommitBatch = async (mode: 'all_valid' | 'selected_only') => {
    if (isBatchProcessing || isCommitting) return;
    const readyCount =
      mode === 'all_valid' ? summaryMetrics.totalValid : summaryMetrics.selectedReadyCount;
    if (readyCount === 0) {
      toast.error('No valid transactions are ready to import.');
      return;
    }

    setIsCommitting(true);
    try {
      const report = await commitBulkImportBatch({
        items,
        existingAccounts: liveAccounts,
        liveRules,
        entities,
        mode,
      });
      setFinalReport(report);
      toast.success(
        `Imported ${report.totalTransactionsImported} transaction${
          report.totalTransactionsImported === 1 ? '' : 's'
        } across ${report.successfullyProcessedFiles} statement${
          report.successfullyProcessedFiles === 1 ? '' : 's'
        }.`
      );
    } catch (err) {
      toast.error(
        err instanceof Error ? `Import failed: ${err.message}` : 'Import failed.'
      );
    } finally {
      setIsCommitting(false);
    }
  };

  const handleResetBatch = () => {
    setItems([]);
    setFinalReport(null);
    setPasswordInputs({});
    setExpandedDiagId(null);
    setShowAllPreviewTable(true);
    setStatementFilter('all');
    setBankFilter('all');
    setStatusFilter('all');
    setTxTypeFilter('all');
    setSearchQuery('');
    clearBulkBatchSnapshot();
  };

  const renderStepper = () => (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-card px-4 py-3">
      <ol className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs">
        {GUIDED_STEPS.map((st, idx) => {
          const isCompleted = activeStepNum > st.num || Boolean(finalReport);
          const isCurrent = activeStepNum === st.num && !finalReport;
          return (
            <li key={st.num} className="flex items-center gap-2">
              {idx > 0 && <span className="text-muted-foreground/35">/</span>}
              <span
                className={
                  isCurrent
                    ? 'font-semibold text-primary'
                    : isCompleted
                      ? 'font-medium text-foreground'
                      : 'text-muted-foreground'
                }
              >
                {st.num}. {st.label}
              </span>
            </li>
          );
        })}
      </ol>

      {onOpenAdvancedDiagnostics && (
        <Button
          variant="ghost"
          size="sm"
          onClick={onOpenAdvancedDiagnostics}
          className="h-7 px-2.5 text-xs text-muted-foreground hover:text-foreground whitespace-nowrap"
        >
          <Wrench className="h-3.5 w-3.5" />
          Advanced Diagnostics
        </Button>
      )}
    </div>
  );

  // --- STEP 5 COMPLETE: FINAL IMPORT REPORT ---
  if (finalReport) {
    return (
      <div className="space-y-5">
        {renderStepper()}

        <Card>
          <CardHeader className="border-b border-border pb-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="flex items-start gap-3">
                <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                <div>
                  <CardTitle className="text-base">Import Completed</CardTitle>
                  <CardDescription>
                    Saved locally to IndexedDB with account separation, beneficiary matching, and transfer detection.
                  </CardDescription>
                </div>
              </div>
              <Button variant="outline" size="sm" onClick={handleResetBatch}>
                <RotateCcw className="h-3.5 w-3.5" />
                Import More Statements
              </Button>
            </div>
          </CardHeader>
          <CardContent className="space-y-6 pt-5">
            <div className="grid grid-cols-2 divide-y divide-border overflow-hidden rounded-lg border border-border sm:grid-cols-4 sm:divide-x sm:divide-y-0">
              <div className="p-4">
                <p className="text-xs text-muted-foreground">Statements Imported</p>
                <p className="mt-1 font-mono text-lg font-semibold tabular-nums text-foreground">
                  {finalReport.successfullyProcessedFiles} / {finalReport.totalFilesUploaded}
                </p>
                <p className="mt-0.5 text-[11px] text-muted-foreground">
                  {finalReport.totalPagesProcessed} pages processed
                </p>
              </div>
              <div className="p-4">
                <p className="text-xs text-muted-foreground">Transactions Added</p>
                <p className="mt-1 font-mono text-lg font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
                  {finalReport.totalTransactionsImported}
                </p>
                <p className="mt-0.5 text-[11px] text-muted-foreground">
                  of {finalReport.totalTransactionsExtracted} extracted
                </p>
              </div>
              <div className="p-4">
                <p className="text-xs text-muted-foreground">Duplicates Skipped</p>
                <p className="mt-1 font-mono text-lg font-semibold tabular-nums text-foreground">
                  {finalReport.exactDuplicatesSkipped}
                </p>
                <p className="mt-0.5 text-[11px] text-muted-foreground">
                  Protected against double-counting
                </p>
              </div>
              <div className="p-4">
                <p className="text-xs text-muted-foreground">Needs Review</p>
                <p className="mt-1 font-mono text-lg font-semibold tabular-nums text-amber-600 dark:text-amber-400">
                  {finalReport.transactionsRequiringReview}
                </p>
                <p className="mt-0.5 text-[11px] text-muted-foreground">
                  {finalReport.internalTransfersDetected} transfer matches found
                </p>
              </div>
            </div>

            {finalReport.accountReconciliations.length > 0 && (
              <div className="overflow-x-auto rounded-lg border border-border">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-border bg-secondary/35 text-muted-foreground">
                    <tr>
                      <th className="px-3.5 py-2.5 font-medium">Account</th>
                      <th className="px-3.5 py-2.5 font-medium">Bank</th>
                      <th className="px-3.5 py-2.5 text-right font-medium">Imported</th>
                      <th className="px-3.5 py-2.5 text-right font-medium">Closing Balance</th>
                      <th className="px-3.5 py-2.5 font-medium">Balance Check</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {finalReport.accountReconciliations.map((acc) => (
                      <tr key={acc.accountId}>
                        <td className="px-3.5 py-2.5 font-medium text-foreground">
                          {acc.accountName}{' '}
                          <span className="font-mono text-[11px] text-muted-foreground">
                            ({acc.accountNumberMasked})
                          </span>
                        </td>
                        <td className="px-3.5 py-2.5 text-muted-foreground">{acc.bankName}</td>
                        <td className="px-3.5 py-2.5 text-right font-mono font-semibold tabular-nums">
                          {acc.transactionsImported}
                        </td>
                        <td className="px-3.5 py-2.5 text-right font-mono tabular-nums text-muted-foreground">
                          {acc.statementClosingBalance !== undefined
                            ? formatINR(acc.statementClosingBalance)
                            : '—'}
                        </td>
                        <td className="px-3.5 py-2.5">
                          {acc.reconciliationStatus === 'matched' ? (
                            <span className="font-medium text-emerald-600 dark:text-emerald-400">
                              Matched
                            </span>
                          ) : acc.reconciliationStatus === 'mismatch' ? (
                            <span className="font-medium text-amber-600 dark:text-amber-400">
                              Mismatch ({acc.discrepancy !== undefined ? formatINR(Math.abs(acc.discrepancy)) : 'Check'})
                            </span>
                          ) : (
                            <span className="text-muted-foreground">—</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2">
              <Button onClick={() => onNavigate('transactions')}>
                View Transactions
                <ArrowRight className="h-4 w-4" />
              </Button>
              <Button variant="outline" onClick={() => onNavigate('dashboard')}>
                Go to Overview
              </Button>
              {finalReport.internalTransfersDetected > 0 && (
                <Button variant="outline" onClick={() => onNavigate('transfers')}>
                  Review {finalReport.internalTransfersDetected} Transfer Match
                  {finalReport.internalTransfersDetected === 1 ? '' : 'es'}
                </Button>
              )}
            </div>
          </CardContent>
        </Card>
      </div>
    );
  }

  const batchProgressPct =
    summaryMetrics.totalFiles > 0
      ? Math.round(items.reduce((acc, i) => acc + i.progressPct, 0) / summaryMetrics.totalFiles)
      : 0;

  const hasGenuineExceptions =
    summaryMetrics.exceptionRowCount > 0 || summaryMetrics.failedStatements > 0;

  return (
    <div className="space-y-5">
      {renderStepper()}

      {previousSnapshot && items.length === 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-secondary/30 px-4 py-3 text-xs">
          <div className="flex items-center gap-2.5">
            <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
            <span className="text-foreground">
              Previous session had {previousSnapshot.totalFiles} queued statement
              {previousSnapshot.totalFiles === 1 ? '' : 's'} ({previousSnapshot.files.map((f) => f.fileName).slice(0, 3).join(', ')}). Re-select those files to resume.
            </span>
          </div>
          <Button
            variant="ghost"
            size="sm"
            className="h-7 text-xs"
            onClick={() => {
              clearBulkBatchSnapshot();
              setPreviousSnapshot(null);
            }}
          >
            Dismiss
          </Button>
        </div>
      )}

      {isDemoMode && (
        <div className="flex items-center gap-2.5 rounded-lg border border-border bg-secondary/25 px-4 py-2.5 text-xs text-muted-foreground">
          <ShieldCheck className="h-4 w-4 shrink-0 text-primary" />
          <span>
            Confirming your import will automatically clear the sample demo data so only your real statements remain.
          </span>
        </div>
      )}

      {/* STEP 1: Select Statement Files */}
      <Card>
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <CardTitle className="text-base">Step 1. Select Bank Statement Files</CardTitle>
              <CardDescription>
                Select or drop one or more PDF, Excel (.xlsx, .xls), or CSV bank statements together. All processing stays local in your browser.
              </CardDescription>
            </div>
            {items.length > 0 && (
              <div className="flex items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={isBatchProcessing || isCommitting}
                >
                  <FileUp className="h-3.5 w-3.5" />
                  Add More Files
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={handleResetBatch}
                  disabled={isBatchProcessing || isCommitting}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  Clear
                </Button>
              </div>
            )}
          </div>
        </CardHeader>
        <CardContent>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept=".pdf,.xlsx,.xls,.csv"
            className="hidden"
            onChange={(e) => {
              const files = Array.from(e.target.files || []);
              e.target.value = '';
              if (files.length > 0) void enqueueAndProcessFiles(files);
            }}
          />

          <div
            onDragOver={(e) => {
              e.preventDefault();
              setIsDragging(true);
            }}
            onDragLeave={() => setIsDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setIsDragging(false);
              const dropped = Array.from(e.dataTransfer.files || []);
              if (dropped.length > 0) void enqueueAndProcessFiles(dropped);
            }}
            onClick={() => fileInputRef.current?.click()}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                fileInputRef.current?.click();
              }
            }}
            className={`flex cursor-pointer flex-col items-center justify-center rounded-lg border-2 border-dashed px-6 text-center transition-colors ${
              items.length > 0 ? 'py-4' : 'py-10'
            } ${
              isDragging
                ? 'border-primary bg-primary/5'
                : 'border-border bg-secondary/15 hover:border-foreground/30 hover:bg-secondary/30'
            }`}
          >
            <FileUp className="h-7 w-7 text-muted-foreground" />
            <p className="mt-2 text-sm font-medium text-foreground">
              {items.length > 0
                ? 'Drop additional statements here to add to this batch'
                : 'Drop bank statements here, or click to select files'}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              Supports PDF, Excel, and CSV across SBI, HDFC, ICICI, Axis, BOI, Kotak, Slice, PNB &amp; other banks
            </p>
          </div>
        </CardContent>
      </Card>

      {/* STEP 2 & 3: Detect Bank & File Type + Process Statements */}
      {items.length > 0 && (
        <Card>
          <CardHeader className="border-b border-border pb-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <CardTitle className="text-base">
                  Step 2 &amp; 3. Detect Bank, File Type &amp; Process Statements
                </CardTitle>
                <CardDescription>
                  {isBatchProcessing
                    ? `Processing statements locally (${summaryMetrics.processedFiles}/${summaryMetrics.totalFiles})...`
                    : `${summaryMetrics.parsedFiles} of ${summaryMetrics.totalFiles} statements processed · ${summaryMetrics.totalValid} valid transactions ready`}
                </CardDescription>
              </div>
              {items.some((i) => i.status === 'error') && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={handleRetryAllFailed}
                  disabled={isBatchProcessing}
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  Retry Failed
                </Button>
              )}
            </div>

            {isBatchProcessing && (
              <div className="mt-3 space-y-1">
                <div className="flex items-center justify-between text-xs text-muted-foreground">
                  <span className="flex items-center gap-1.5">
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" />
                    Extracting and validating transactions...
                  </span>
                  <span className="font-mono tabular-nums text-foreground">{batchProgressPct}%</span>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-secondary">
                  <div
                    className="h-full bg-primary transition-all duration-300"
                    style={{ width: `${batchProgressPct}%` }}
                  />
                </div>
              </div>
            )}
          </CardHeader>

          <CardContent className="divide-y divide-border p-0">
            {items.map((item) => {
              const txRows = item.rows.filter((r) => !isNonTransactionRole(r.rowRole));
              const validInFile = txRows.filter(
                (r) => r.validationErrors.length === 0 && r.duplicateStatus !== 'exact'
              ).length;
              const isExcluded = item.status === 'excluded';
              const recon = item.diagnostics?.balanceReconciliation;

              return (
                <div
                  key={item.id}
                  className={`p-4 transition-colors ${isExcluded ? 'bg-secondary/20 opacity-60' : ''}`}
                >
                  <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        {item.fileFormat === 'pdf' ? (
                          <FileText className="h-4 w-4 shrink-0 text-rose-600 dark:text-rose-400" />
                        ) : (
                          <FileSpreadsheet className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                        )}
                        <span className="truncate text-sm font-medium text-foreground">
                          {item.fileName}
                        </span>
                        <span className="font-mono text-[11px] text-muted-foreground">
                          {formatBytes(item.fileSize)}
                          {item.pageCount > 0 ? ` · ${item.pageCount}p` : ''}
                        </span>
                        {item.status === 'parsing' && (
                          <span className="inline-flex items-center gap-1 text-xs text-primary">
                            <Loader2 className="h-3 w-3 animate-spin" />
                            {item.progressMessage}
                          </span>
                        )}
                        {item.status === 'parsed' && (
                          <span className="inline-flex items-center gap-1 text-xs font-medium text-emerald-600 dark:text-emerald-400">
                            <CheckCircle2 className="h-3.5 w-3.5" />
                            {validInFile} valid
                          </span>
                        )}
                        {item.status === 'needs_password' && (
                          <span className="inline-flex items-center gap-1 text-xs font-medium text-amber-600 dark:text-amber-400">
                            <Lock className="h-3.5 w-3.5" />
                            Password needed
                          </span>
                        )}
                        {item.status === 'error' && (
                          <span className="inline-flex items-center gap-1 text-xs font-medium text-rose-600 dark:text-rose-400">
                            <AlertCircle className="h-3.5 w-3.5" />
                            Needs attention
                          </span>
                        )}
                        {item.status === 'excluded' && (
                          <span className="text-xs text-muted-foreground">Excluded</span>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                        <span>{item.metadata.bankName}</span>
                        {item.metadata.accountNumberMasked && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="font-mono">{item.metadata.accountNumberMasked}</span>
                          </>
                        )}
                        {item.metadata.statementPeriodFrom && item.metadata.statementPeriodTo && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="font-mono">
                              {formatDateDisplay(item.metadata.statementPeriodFrom)} –{' '}
                              {formatDateDisplay(item.metadata.statementPeriodTo)}
                            </span>
                          </>
                        )}
                        {recon && recon.status === 'matched' && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="text-emerald-600 dark:text-emerald-400">
                              Balance matched
                            </span>
                          </>
                        )}
                        {recon && recon.status === 'mismatch' && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="text-amber-600 dark:text-amber-400">
                              Balance diff {formatINR(Math.abs(recon.discrepancy || 0))}
                            </span>
                          </>
                        )}
                      </div>

                      {item.errorMessage && (
                        <p className="text-xs text-rose-600 dark:text-rose-400">
                          {item.errorMessage}
                        </p>
                      )}

                      {item.status === 'needs_password' && (
                        <div className="mt-2 flex flex-wrap items-center gap-2">
                          <Input
                            type="password"
                            value={passwordInputs[item.id] || ''}
                            onChange={(e) =>
                              setPasswordInputs((prev) => ({ ...prev, [item.id]: e.target.value }))
                            }
                            placeholder="Enter PDF password"
                            className="h-8 w-56 text-xs"
                          />
                          <Button
                            size="sm"
                            onClick={() =>
                              handleRetrySingleFile(item.id, {
                                password: passwordInputs[item.id] || '',
                              })
                            }
                          >
                            Unlock
                          </Button>
                        </div>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <SelectNative
                        aria-label={`Bank for ${item.fileName}`}
                        value={item.bankOverride}
                        disabled={item.status === 'parsing' || isExcluded}
                        onChange={(e) => {
                          const nextVal = e.target.value as BulkStatementFileItem['bankOverride'];
                          void handleRetrySingleFile(item.id, { bankOverride: nextVal });
                        }}
                        className="h-8 w-36 text-xs"
                      >
                        <option value="AUTO">
                          Auto ({BANK_CATALOG[item.metadata.detectedBank].shortLabel})
                        </option>
                        {BANK_OPTIONS.map((code) => (
                          <option key={code} value={code}>
                            {BANK_CATALOG[code].bankName}
                          </option>
                        ))}
                        {item.fileFormat === 'pdf' && pdfParserConfigs.length > 0 && (
                          <optgroup label="Saved PDF Mappings">
                            {pdfParserConfigs.map((cfg) => (
                              <option key={cfg.id} value={`custom:${cfg.id}`}>
                                {cfg.name}
                              </option>
                            ))}
                          </optgroup>
                        )}
                      </SelectNative>

                      <SelectNative
                        aria-label={`Account for ${item.fileName}`}
                        value={item.targetAccountId}
                        disabled={item.status === 'parsing' || isExcluded}
                        onChange={(e) => handleTargetAccountChange(item.id, e.target.value)}
                        className="h-8 w-48 text-xs"
                      >
                        <option value="auto_new">New: {item.newAccountName}</option>
                        {liveAccounts.map((acc) => (
                          <option key={acc.id} value={acc.id}>
                            {acc.customName} ({acc.accountNumberMasked})
                          </option>
                        ))}
                      </SelectNative>

                      {(item.status === 'error' || item.status === 'needs_password') && (
                        <Button
                          variant="outline"
                          size="sm"
                          className="h-8 px-2.5 text-xs"
                          onClick={() => handleRetrySingleFile(item.id)}
                        >
                          <RefreshCw className="h-3.5 w-3.5" />
                          Retry
                        </Button>
                      )}

                      {item.diagnostics && (
                        <Button
                          variant={expandedDiagId === item.id ? 'secondary' : 'ghost'}
                          size="sm"
                          className="h-8 px-2 text-xs text-muted-foreground"
                          onClick={() =>
                            setExpandedDiagId((prev) => (prev === item.id ? null : item.id))
                          }
                          title="View per-file extraction validation report"
                        >
                          Report
                          {expandedDiagId === item.id ? (
                            <ChevronUp className="h-3.5 w-3.5" />
                          ) : (
                            <ChevronDown className="h-3.5 w-3.5" />
                          )}
                        </Button>
                      )}

                      {item.fileFormat === 'pdf' && onOpenInSingleDebugger && (
                        <Button
                          variant="ghost"
                          size="sm"
                          className="h-8 px-2 text-xs text-muted-foreground"
                          onClick={() => onOpenInSingleDebugger(item.file)}
                          title="Inspect this PDF inside Advanced Diagnostics"
                        >
                          <Wrench className="h-3.5 w-3.5" />
                        </Button>
                      )}

                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-8 px-2 text-xs text-muted-foreground"
                        onClick={() => handleToggleExcludeFile(item.id)}
                        title={isExcluded ? 'Include file' : 'Exclude file'}
                      >
                        {isExcluded ? (
                          <Eye className="h-3.5 w-3.5" />
                        ) : (
                          <EyeOff className="h-3.5 w-3.5" />
                        )}
                      </Button>

                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-8 px-2 text-xs text-muted-foreground hover:text-rose-600"
                        onClick={() => handleRemoveFile(item.id)}
                        title="Remove file"
                      >
                        <X className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  </div>

                  {/* Compact new-account edit row only if user wants to rename auto-created account */}
                  {item.targetAccountId === 'auto_new' && !isExcluded && item.status === 'parsed' && (
                    <div className="mt-2.5 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                      <span>New account:</span>
                      <Input
                        value={item.newAccountName}
                        onChange={(e) =>
                          handleNewAccountMetaChange(item.id, { newAccountName: e.target.value })
                        }
                        className="h-7 w-48 text-xs"
                        aria-label="New account name"
                      />
                      <Input
                        value={item.newAccountMasked}
                        onChange={(e) =>
                          handleNewAccountMetaChange(item.id, {
                            newAccountMasked: e.target.value.toUpperCase(),
                          })
                        }
                        className="h-7 w-28 font-mono text-xs"
                        aria-label="Masked account number"
                      />
                    </div>
                  )}

                  {expandedDiagId === item.id && item.diagnostics && (
                    <div className="mt-2.5 space-y-2 border-t border-border pt-2.5 text-[11px] text-muted-foreground">
                      <div className="flex flex-wrap items-center gap-x-5 gap-y-1">
                        <span>
                          Strategy: <strong className="font-medium text-foreground">{item.diagnostics.strategyUsed}</strong>
                        </span>
                        <span>
                          Method:{' '}
                          <strong className="font-medium text-foreground">
                            {item.diagnostics.extractionMethod === 'hybrid_ocr'
                              ? 'Hybrid OCR'
                              : item.diagnostics.extractionMethod === 'ocr'
                                ? 'Local OCR'
                                : item.diagnostics.extractionMethod === 'tabular'
                                  ? `${item.fileFormat.toUpperCase()} Tabular`
                                  : 'Digital Text'}
                          </strong>
                        </span>
                        <span className="font-mono tabular-nums">
                          Pages: {item.diagnostics.pagesProcessed}/{item.diagnostics.totalPages}
                        </span>
                        <span className="font-mono tabular-nums">
                          Extracted: {item.diagnostics.totalRowsDetected} · Parsed:{' '}
                          {item.diagnostics.successfullyParsed} · Valid: {item.diagnostics.validCount}
                        </span>
                        <span className="font-mono tabular-nums">
                          Skipped: {item.diagnostics.skippedRows} · Uncertain:{' '}
                          {item.diagnostics.uncertainRowCount ?? 0} · Unrecognized:{' '}
                          {item.diagnostics.unrecognizedRows.length}
                        </span>
                        {item.diagnostics.parsingConfidence !== undefined &&
                          item.diagnostics.parsingConfidence > 0 && (
                            <span className="font-mono tabular-nums">
                              Confidence: {item.diagnostics.parsingConfidence}%
                            </span>
                          )}
                      </div>

                      {item.diagnostics.balanceReconciliation.status !== 'unavailable' &&
                        item.diagnostics.balanceReconciliation.openingBalance !== undefined &&
                        item.diagnostics.balanceReconciliation.closingBalance !== undefined && (
                          <div className="font-mono tabular-nums">
                            Balance Check: Open{' '}
                            {formatINR(item.diagnostics.balanceReconciliation.openingBalance)} + Cr{' '}
                            {formatINR(item.diagnostics.balanceReconciliation.totalCredits)} − Dr{' '}
                            {formatINR(item.diagnostics.balanceReconciliation.totalDebits)} = Exp{' '}
                            {formatINR(
                              item.diagnostics.balanceReconciliation.expectedClosingBalance ?? 0
                            )}{' '}
                            vs Actual{' '}
                            {formatINR(item.diagnostics.balanceReconciliation.closingBalance)}{' '}
                            <span
                              className={
                                item.diagnostics.balanceReconciliation.status === 'matched'
                                  ? 'font-sans font-medium text-emerald-600 dark:text-emerald-400'
                                  : 'font-sans font-medium text-amber-600 dark:text-amber-400'
                              }
                            >
                              (
                              {item.diagnostics.balanceReconciliation.status === 'matched'
                                ? 'Matched'
                                : `Diff ${formatINR(
                                    Math.abs(item.diagnostics.balanceReconciliation.discrepancy ?? 0)
                                  )}`}
                              )
                            </span>
                          </div>
                        )}

                      {item.diagnostics.skippedReasonCounts &&
                        Object.keys(item.diagnostics.skippedReasonCounts).length > 0 && (
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-medium text-foreground">Skipped reasons:</span>
                            {Object.entries(item.diagnostics.skippedReasonCounts)
                              .sort((a, b) => b[1] - a[1])
                              .slice(0, 6)
                              .map(([reason, count]) => (
                                <span
                                  key={reason}
                                  className="rounded border border-border bg-secondary/30 px-1.5 py-0.5 text-[10px] text-foreground"
                                >
                                  {reason} ({count})
                                </span>
                              ))}
                          </div>
                        )}

                      {item.diagnostics.parsingErrors.length > 0 && (
                        <ul className="list-disc space-y-0.5 pl-4 text-amber-700 dark:text-amber-300">
                          {item.diagnostics.parsingErrors.slice(0, 4).map((note, idx) => (
                            <li key={idx}>{note}</li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </CardContent>
        </Card>
      )}

      {/* STEP 4, 5 & 6: Preview Transactions, Review Uncertain Classifications & Import */}
      {summaryMetrics.totalExtracted > 0 && !isBatchProcessing && (
        <Card>
          <CardHeader className="border-b border-border pb-4">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <CardTitle className="text-base">
                  Step 4, 5 &amp; 6. Preview Transactions, Review Classifications &amp; Import
                </CardTitle>
                <CardDescription>
                  {summaryMetrics.uncertainClsCount > 0 || hasGenuineExceptions
                    ? `${summaryMetrics.totalValid} valid transactions ready · ${summaryMetrics.uncertainClsCount} uncertain classification${
                        summaryMetrics.uncertainClsCount === 1 ? '' : 's'
                      }${
                        summaryMetrics.exceptionRowCount > 0
                          ? ` · ${summaryMetrics.exceptionRowCount} exception${
                              summaryMetrics.exceptionRowCount === 1 ? '' : 's'
                            }`
                          : ''
                      }. ${summaryMetrics.exactDupCount} exact duplicate${
                        summaryMetrics.exactDupCount === 1 ? '' : 's'
                      } will be skipped automatically.`
                    : `All ${summaryMetrics.totalValid} valid transactions are ready to import. ${
                        summaryMetrics.exactDupCount > 0
                          ? `${summaryMetrics.exactDupCount} exact duplicates will be skipped automatically.`
                          : ''
                      }`}
                </CardDescription>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {summaryMetrics.hasCustomSelection && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => handleCommitBatch('selected_only')}
                    disabled={isCommitting || summaryMetrics.selectedReadyCount === 0}
                  >
                    Import Selected ({summaryMetrics.selectedReadyCount})
                  </Button>
                )}
                <Button
                  size="sm"
                  onClick={() => handleCommitBatch('all_valid')}
                  disabled={isCommitting || summaryMetrics.totalValid === 0}
                >
                  {isCommitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  Import Confirmed Transactions ({summaryMetrics.totalValid})
                </Button>
              </div>
            </div>

            {/* Clean status summary strip */}
            <div className="mt-4 flex flex-wrap items-center justify-between gap-3 text-xs">
              <div className="flex flex-wrap items-center gap-4 text-muted-foreground">
                <span>
                  Valid ready:{' '}
                  <strong className="font-mono tabular-nums text-emerald-600 dark:text-emerald-400">
                    {summaryMetrics.totalValid}
                  </strong>
                </span>
                <span>
                  Uncertain classifications:{' '}
                  <strong
                    className={`font-mono tabular-nums ${
                      summaryMetrics.uncertainClsCount > 0
                        ? 'text-amber-600 dark:text-amber-400'
                        : 'text-foreground'
                    }`}
                  >
                    {summaryMetrics.uncertainClsCount}
                  </strong>
                </span>
                <span>
                  Exceptions:{' '}
                  <strong
                    className={`font-mono tabular-nums ${
                      summaryMetrics.exceptionRowCount > 0
                        ? 'text-amber-600 dark:text-amber-400'
                        : 'text-foreground'
                    }`}
                  >
                    {summaryMetrics.exceptionRowCount}
                  </strong>
                </span>
                <span>
                  Exact duplicates skipped:{' '}
                  <strong className="font-mono tabular-nums text-foreground">
                    {summaryMetrics.exactDupCount}
                  </strong>
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {summaryMetrics.uncertainClsCount > 0 && (
                  <Button
                    variant={statusFilter === 'uncertain_cls' ? 'default' : 'outline'}
                    size="sm"
                    className="h-7 px-2.5 text-xs"
                    onClick={() => {
                      setShowAllPreviewTable(true);
                      setStatusFilter(statusFilter === 'uncertain_cls' ? 'all' : 'uncertain_cls');
                    }}
                  >
                    Review Uncertain ({summaryMetrics.uncertainClsCount})
                  </Button>
                )}

                {summaryMetrics.uncertainDupCount > 0 && (
                  <>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-7 px-2 text-xs"
                      onClick={() => handleBulkSelectMode('skip_uncertain')}
                    >
                      Skip Uncertain Dups ({summaryMetrics.uncertainDupCount})
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-7 px-2 text-xs"
                      onClick={() => handleBulkSelectMode('include_uncertain')}
                    >
                      Keep Uncertain Dups
                    </Button>
                  </>
                )}

                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2 text-xs text-muted-foreground"
                  onClick={() => setShowAllPreviewTable((v) => !v)}
                >
                  {showAllPreviewTable ? 'Hide Preview' : `Show Preview (${summaryMetrics.totalExtracted})`}
                </Button>
              </div>
            </div>
          </CardHeader>

          {!showAllPreviewTable ? (
            <CardContent className="flex items-center justify-between gap-4 py-5 text-xs">
              <div className="flex items-center gap-2.5 text-foreground">
                <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                <span>
                  {summaryMetrics.totalValid} transactions ready across {summaryMetrics.parsedFiles}{' '}
                  statement{summaryMetrics.parsedFiles === 1 ? '' : 's'}. Click{' '}
                  <strong>Import Confirmed Transactions</strong> above to save locally.
                </span>
              </div>
            </CardContent>
          ) : (
            <CardContent className="p-0">
              {/* Compact filter bar when viewing rows */}
              <div className="flex flex-wrap items-center gap-2 border-b border-border bg-secondary/20 px-4 py-2.5">
                <div className="relative min-w-[180px] flex-1">
                  <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-muted-foreground" />
                  <Input
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Filter narration, beneficiary, UTR..."
                    className="h-8 pl-8 text-xs"
                  />
                </div>

                <SelectNative
                  value={statusFilter}
                  onChange={(e) => setStatusFilter(e.target.value as PreviewStatusFilter)}
                  className="h-8 w-52 text-xs"
                  aria-label="Filter row status"
                >
                  <option value="all">All Rows ({summaryMetrics.totalExtracted})</option>
                  <option value="uncertain_cls">
                    Uncertain Classifications ({summaryMetrics.uncertainClsCount})
                  </option>
                  <option value="exceptions">
                    Exceptions ({summaryMetrics.exceptionRowCount})
                  </option>
                  <option value="valid">Valid Ready ({summaryMetrics.totalValid})</option>
                  <option value="uncertain_dup">
                    Uncertain Duplicates ({summaryMetrics.uncertainDupCount})
                  </option>
                  <option value="exact_dup">
                    Exact Duplicates ({summaryMetrics.exactDupCount})
                  </option>
                </SelectNative>

                {summaryMetrics.parsedFiles > 1 && (
                  <SelectNative
                    value={statementFilter}
                    onChange={(e) => setStatementFilter(e.target.value)}
                    className="h-8 w-44 text-xs"
                    aria-label="Filter by statement"
                  >
                    <option value="all">All Statements</option>
                    {items
                      .filter((i) => i.status === 'parsed')
                      .map((i) => (
                        <option key={i.statementId} value={i.statementId}>
                          {i.fileName}
                        </option>
                      ))}
                  </SelectNative>
                )}

                {uniqueBanksInBatch.length > 1 && (
                  <SelectNative
                    value={bankFilter}
                    onChange={(e) => setBankFilter(e.target.value)}
                    className="h-8 w-36 text-xs"
                    aria-label="Filter by bank"
                  >
                    <option value="all">All Banks</option>
                    {uniqueBanksInBatch.map((b) => (
                      <option key={b} value={b}>
                        {b}
                      </option>
                    ))}
                  </SelectNative>
                )}

                <SelectNative
                  value={txTypeFilter}
                  onChange={(e) => setTxTypeFilter(e.target.value as 'all' | TransactionType)}
                  className="h-8 w-36 text-xs"
                  aria-label="Filter by payment mode"
                >
                  {TX_TYPES.map((t) => (
                    <option key={t.value} value={t.value}>
                      {t.label}
                    </option>
                  ))}
                </SelectNative>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-border bg-secondary/35 text-muted-foreground">
                    <tr>
                      <th className="w-9 px-3 py-2.5 text-center font-medium">Keep</th>
                      <th className="px-3 py-2.5 font-medium">Date</th>
                      <th className="px-3 py-2.5 font-medium">Bank / Account</th>
                      <th className="px-3 py-2.5 font-medium">Description</th>
                      <th className="px-3 py-2.5 text-right font-medium">Amount</th>
                      <th className="px-3 py-2.5 font-medium">Classification</th>
                      <th className="px-3 py-2.5 font-medium">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {pagedRows.length === 0 ? (
                      <tr>
                        <td colSpan={7} className="px-4 py-8 text-center text-muted-foreground">
                          No matching rows for this filter.
                        </td>
                      </tr>
                    ) : (
                      pagedRows.map((row) => {
                        const hasErrors = row.validationErrors.length > 0;
                        const isExactDup = row.duplicateStatus === 'exact';
                        const isUncertainDup = row.duplicateStatus === 'uncertain';
                        const clsInfo = getPreviewRowClassificationInfo(row);
                        const isCredit = row.credit > 0;

                        return (
                          <tr
                            key={row.rowKey}
                            className={`transition-colors ${
                              isExactDup
                                ? 'bg-secondary/20 opacity-60'
                                : isUncertainDup
                                  ? 'bg-amber-500/5'
                                  : hasErrors
                                    ? 'bg-rose-500/5'
                                    : 'hover:bg-secondary/20'
                            }`}
                          >
                            <td className="px-3 py-2.5 text-center">
                              <input
                                type="checkbox"
                                checked={row.selected && !hasErrors}
                                disabled={hasErrors}
                                onChange={() =>
                                  handleToggleRowSelection(row.statementId, row.rowKey)
                                }
                                aria-label={`Include ${row.description}`}
                                className="h-3.5 w-3.5 rounded accent-primary cursor-pointer"
                              />
                            </td>
                            <td className="whitespace-nowrap px-3 py-2.5 font-mono text-[11px] tabular-nums text-foreground">
                              {row.date ? formatDateDisplay(row.date) : 'Invalid'}
                            </td>
                            <td className="max-w-[170px] px-3 py-2.5">
                              <div className="truncate font-medium text-foreground">
                                {row.bankName}
                              </div>
                              <div className="truncate text-[11px] text-muted-foreground">
                                {row.sourceFileName}
                              </div>
                            </td>
                            <td className="max-w-xs px-3 py-2.5">
                              <div className="truncate font-medium text-foreground">
                                {row.beneficiary || row.description}
                              </div>
                              <div
                                className="truncate text-[11px] text-muted-foreground"
                                title={row.originalNarration}
                              >
                                {row.originalNarration}
                              </div>
                              {row.duplicateReason && (
                                <div className="mt-0.5 text-[11px] text-amber-700 dark:text-amber-300">
                                  {row.duplicateReason}
                                </div>
                              )}
                              {hasErrors && (
                                <div className="mt-0.5 text-[11px] text-rose-600 dark:text-rose-400">
                                  {row.validationErrors.join(' · ')}
                                </div>
                              )}
                            </td>
                            <td
                              className={`whitespace-nowrap px-3 py-2.5 text-right font-mono font-medium tabular-nums ${
                                isCredit
                                  ? 'text-emerald-600 dark:text-emerald-400'
                                  : 'text-red-600 dark:text-red-400'
                              }`}
                            >
                              {isCredit
                                ? `+${formatINR(row.credit)}`
                                : row.debit > 0
                                  ? `−${formatINR(row.debit)}`
                                  : '—'}
                            </td>
                            <td className="whitespace-nowrap px-3 py-2.5">
                              {hasErrors || isExactDup ? (
                                <span className="text-muted-foreground">—</span>
                              ) : (
                                <SelectNative
                                  value={
                                    row.classificationEdited && row.classification
                                      ? row.classification
                                      : clsInfo.classification
                                  }
                                  onChange={(e) =>
                                    handleRowClassificationChange(
                                      row.statementId,
                                      row.rowKey,
                                      e.target.value as FinancialClassification
                                    )
                                  }
                                  aria-label={`Classification for ${row.description}`}
                                  className={`h-7 w-40 text-[11px] ${
                                    clsInfo.needsReview
                                      ? 'border-amber-400/70 text-amber-700 dark:text-amber-300'
                                      : ''
                                  }`}
                                >
                                  {FINANCIAL_CLASSIFICATIONS.map((c) => (
                                    <option key={c.id} value={c.id}>
                                      {c.id === clsInfo.suggested && clsInfo.needsReview
                                        ? `${c.shortLabel} (Suggested)`
                                        : c.shortLabel}
                                    </option>
                                  ))}
                                </SelectNative>
                              )}
                              {!hasErrors &&
                                !isExactDup &&
                                clsInfo.needsReview &&
                                clsInfo.suggested && (
                                  <div className="mt-0.5 text-[10px] text-amber-600 dark:text-amber-400">
                                    Suggested: {getClassificationMeta(clsInfo.suggested).shortLabel}
                                  </div>
                                )}
                            </td>
                            <td className="whitespace-nowrap px-3 py-2.5">
                              {hasErrors ? (
                                <span className="font-medium text-rose-600 dark:text-rose-400">
                                  Invalid
                                </span>
                              ) : isExactDup ? (
                                <span className="text-muted-foreground">Duplicate</span>
                              ) : isUncertainDup ? (
                                <span className="font-medium text-amber-600 dark:text-amber-400">
                                  Uncertain Dup
                                </span>
                              ) : row.reconciliation?.status === 'mismatch' ? (
                                <span className="font-medium text-amber-600 dark:text-amber-400">
                                  Balance Check
                                </span>
                              ) : clsInfo.needsReview ? (
                                <span className="font-medium text-amber-600 dark:text-amber-400">
                                  Review
                                </span>
                              ) : (
                                <span className="font-medium text-emerald-600 dark:text-emerald-400">
                                  Ready
                                </span>
                              )}
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>

              {filteredRows.length > PAGE_SIZE && (
                <div className="flex items-center justify-between border-t border-border px-4 py-2.5 text-xs text-muted-foreground">
                  <span>
                    Showing {(previewPage - 1) * PAGE_SIZE + 1}–
                    {Math.min(previewPage * PAGE_SIZE, filteredRows.length)} of{' '}
                    {filteredRows.length}
                  </span>
                  <div className="flex items-center gap-1.5">
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-7 px-2 text-xs"
                      disabled={previewPage <= 1}
                      onClick={() => setPreviewPage((p) => Math.max(1, p - 1))}
                    >
                      <ChevronLeft className="h-3.5 w-3.5" />
                      Prev
                    </Button>
                    <span className="px-2 font-mono tabular-nums text-foreground">
                      {previewPage} / {totalPagesPreview}
                    </span>
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-7 px-2 text-xs"
                      disabled={previewPage >= totalPagesPreview}
                      onClick={() => setPreviewPage((p) => Math.min(totalPagesPreview, p + 1))}
                    >
                      Next
                      <ChevronRight className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>
              )}
            </CardContent>
          )}
        </Card>
      )}
    </div>
  );
}
