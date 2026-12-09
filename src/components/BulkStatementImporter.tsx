import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Eye,
  EyeOff,
  FileSpreadsheet,
  FileText,
  FileUp,
  Filter,
  Loader2,
  Lock,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import type {
  BankAccount,
  BankCode,
  CategorizationRule,
  Entity,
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
  | 'valid'
  | 'uncertain_dup'
  | 'exact_dup'
  | 'needs_review';

const PAGE_SIZE = 50;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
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
  const [previousSnapshot, setPreviousSnapshot] = useState<BulkBatchSessionSnapshot | null>(() =>
    loadBulkBatchSnapshot()
  );

  // Combined preview filters
  const [statementFilter, setStatementFilter] = useState<string>('all');
  const [bankFilter, setBankFilter] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<PreviewStatusFilter>('all');
  const [txTypeFilter, setTxTypeFilter] = useState<'all' | TransactionType>('all');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [dateFromFilter, setDateFromFilter] = useState<string>('');
  const [dateToFilter, setDateToFilter] = useState<string>('');
  const [minAmountFilter, setMinAmountFilter] = useState<string>('');
  const [maxAmountFilter, setMaxAmountFilter] = useState<string>('');
  const [previewPage, setPreviewPage] = useState<number>(1);

  const liveRules = useMemo(() => rules.filter((r) => !r.id.startsWith('rule_demo_')), [rules]);
  const liveAccounts = useMemo(() => accounts.filter((a) => !a.isDemo), [accounts]);

  // Load existing non-demo transactions once for 3-level duplicate checks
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

  // Persist lightweight local batch progress snapshot whenever queue updates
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
      const unsupportedNames: string[] = [];

      for (const f of fileList) {
        if (detectFileFormatFromName(f.name)) {
          supported.push(f);
        } else {
          unsupportedNames.push(f.name);
        }
      }

      if (unsupportedNames.length > 0) {
        toast.warning(
          `Skipped ${unsupportedNames.length} unsupported file${
            unsupportedNames.length === 1 ? '' : 's'
          } (only PDF, XLSX, XLS, and CSV are supported).`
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
        const lockCount = processedNew.filter((p) => p.status === 'needs_password').length;
        const errCount = processedNew.filter((p) => p.status === 'error').length;

        if (okCount > 0 && lockCount === 0 && errCount === 0) {
          toast.success(
            `Processed ${okCount} statement${okCount === 1 ? '' : 's'} locally. Review the combined preview below.`
          );
        } else {
          toast.info(
            `Batch complete: ${okCount} parsed${lockCount ? `, ${lockCount} password-locked` : ''}${
              errCount ? `, ${errCount} need attention` : ''
            }.`
          );
        }
      } finally {
        setIsBatchProcessing(false);
      }
    },
    [liveAccounts, liveRules, pdfParserConfigs]
  );

  // Consume multi-file drop forwarded from Single Statement page if any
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
            it.id === itemId ? { ...it, status: 'parsing', progressPct: pct, progressMessage: msg } : it
          )
        );
      }
    );

    setItems((prev) => {
      const merged = prev.map((it) => (it.id === itemId ? processed : it));
      return rerunDedupeOnItems(merged);
    });

    if (processed.status === 'parsed') {
      toast.success(`Parsed "${processed.fileName}" (${processed.rows.length} rows).`);
    } else if (processed.status === 'needs_password') {
      toast.error(`Incorrect or missing password for "${processed.fileName}".`);
    } else if (processed.status === 'error') {
      toast.error(processed.errorMessage || `Failed to parse "${processed.fileName}".`);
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

  const handleBulkSelectMode = (action: 'select_valid' | 'include_uncertain' | 'skip_uncertain') => {
    setItems((prev) =>
      prev.map((it) => {
        if (it.status !== 'parsed') return it;
        return {
          ...it,
          rows: it.rows.map((r) => {
            if (isNonTransactionRole(r.rowRole) || r.validationErrors.length > 0) return r;
            if (action === 'select_valid') {
              return {
                ...r,
                selected: r.duplicateStatus !== 'exact',
                userSelectionOverride: true,
              };
            }
            if (action === 'include_uncertain' && r.duplicateStatus === 'uncertain') {
              return { ...r, selected: true, userSelectionOverride: true };
            }
            if (action === 'skip_uncertain' && r.duplicateStatus === 'uncertain') {
              return { ...r, selected: false, userSelectionOverride: true };
            }
            return r;
          }),
        };
      })
    );
  };

  // Aggregate combined rows & summary counts across all parsed (non-excluded) files
  const { allTxRows, summaryMetrics, uniqueBanksInBatch } = useMemo(() => {
    const rows: BulkPreviewRow[] = [];
    const bankSet = new Set<string>();
    let totalValid = 0;
    let totalUncertainReview = 0;
    let exactDupCount = 0;
    let uncertainDupCount = 0;
    let selectedReadyCount = 0;

    for (const it of items) {
      if (it.status !== 'parsed') continue;
      bankSet.add(it.metadata.bankName);
      for (const r of it.rows) {
        if (isNonTransactionRole(r.rowRole)) continue;
        rows.push(r);
        const hasErrors = r.validationErrors.length > 0;
        if (r.duplicateStatus === 'exact') exactDupCount++;
        else if (r.duplicateStatus === 'uncertain') uncertainDupCount++;

        if (!hasErrors && r.duplicateStatus !== 'exact') totalValid++;
        if (
          hasErrors ||
          r.duplicateStatus === 'uncertain' ||
          r.categoryConfidence === 'review' ||
          r.reconciliation?.status === 'mismatch'
        ) {
          totalUncertainReview++;
        }
        if (r.selected && !hasErrors) selectedReadyCount++;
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
        totalUncertainReview,
        exactDupCount,
        uncertainDupCount,
        selectedReadyCount,
      },
    };
  }, [items]);

  // Filtered combined transaction preview
  const filteredRows = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const minAmt = minAmountFilter.trim() ? Number(minAmountFilter) : undefined;
    const maxAmt = maxAmountFilter.trim() ? Number(maxAmountFilter) : undefined;

    return allTxRows.filter((r) => {
      if (statementFilter !== 'all' && r.statementId !== statementFilter) return false;
      if (bankFilter !== 'all' && r.bankName !== bankFilter) return false;
      if (txTypeFilter !== 'all' && r.transactionType !== txTypeFilter) return false;
      if (dateFromFilter && r.date < dateFromFilter) return false;
      if (dateToFilter && r.date > dateToFilter) return false;

      const absAmt = Math.max(r.debit, r.credit);
      if (minAmt !== undefined && Number.isFinite(minAmt) && absAmt < minAmt) return false;
      if (maxAmt !== undefined && Number.isFinite(maxAmt) && absAmt > maxAmt) return false;

      if (statusFilter === 'valid') {
        if (r.validationErrors.length > 0 || r.duplicateStatus === 'exact') return false;
      } else if (statusFilter === 'exact_dup') {
        if (r.duplicateStatus !== 'exact') return false;
      } else if (statusFilter === 'uncertain_dup') {
        if (r.duplicateStatus !== 'uncertain') return false;
      } else if (statusFilter === 'needs_review') {
        const needsReview =
          r.validationErrors.length > 0 ||
          r.duplicateStatus === 'uncertain' ||
          r.reconciliation?.status === 'mismatch';
        if (!needsReview) return false;
      }

      if (q) {
        const hay = `${r.originalNarration} ${r.description} ${r.beneficiary} ${r.referenceNo || ''} ${r.sourceFileName} ${r.bankName} ${r.targetAccountLabel}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }

      return true;
    });
  }, [
    allTxRows,
    statementFilter,
    bankFilter,
    txTypeFilter,
    dateFromFilter,
    dateToFilter,
    minAmountFilter,
    maxAmountFilter,
    statusFilter,
    searchQuery,
  ]);

  useEffect(() => {
    setPreviewPage(1);
  }, [
    statementFilter,
    bankFilter,
    txTypeFilter,
    dateFromFilter,
    dateToFilter,
    minAmountFilter,
    maxAmountFilter,
    statusFilter,
    searchQuery,
  ]);

  const totalPagesPreview = Math.max(1, Math.ceil(filteredRows.length / PAGE_SIZE));
  const pagedRows = useMemo(() => {
    const start = (previewPage - 1) * PAGE_SIZE;
    return filteredRows.slice(start, start + PAGE_SIZE);
  }, [filteredRows, previewPage]);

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
        err instanceof Error ? `Bulk import failed: ${err.message}` : 'Bulk import failed.'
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
    setStatementFilter('all');
    setBankFilter('all');
    setStatusFilter('all');
    setTxTypeFilter('all');
    setSearchQuery('');
    setDateFromFilter('');
    setDateToFilter('');
    setMinAmountFilter('');
    setMaxAmountFilter('');
    clearBulkBatchSnapshot();
  };

  // --- FINAL BATCH IMPORT REPORT VIEW ---
  if (finalReport) {
    return (
      <div className="space-y-6">
        <Card>
          <CardHeader className="border-b border-border pb-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="flex items-start gap-3">
                <CheckCircle2 className="mt-0.5 h-6 w-6 shrink-0 text-emerald-600 dark:text-emerald-400" />
                <div>
                  <CardTitle className="text-lg">Bulk Multi-Bank Import Report</CardTitle>
                  <CardDescription>
                    All valid transactions were saved locally to IndexedDB with full account separation, categorization rules, beneficiary links, and internal transfer detection.
                  </CardDescription>
                </div>
              </div>
              <Button variant="outline" size="sm" onClick={handleResetBatch}>
                <RotateCcw className="h-3.5 w-3.5" />
                Import Another Batch
              </Button>
            </div>
          </CardHeader>
          <CardContent className="space-y-6 pt-5">
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
              <div className="rounded-md border border-border bg-secondary/20 p-3">
                <p className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                  Files Uploaded
                </p>
                <p className="mt-1 font-mono text-xl font-semibold tabular-nums text-foreground">
                  {finalReport.totalFilesUploaded}
                </p>
                <p className="mt-0.5 text-[11px] text-muted-foreground">
                  {finalReport.successfullyProcessedFiles} imported · {finalReport.failedFiles} failed
                  {finalReport.excludedFiles > 0 ? ` · ${finalReport.excludedFiles} excluded` : ''}
                </p>
              </div>
              <div className="rounded-md border border-border bg-secondary/20 p-3">
                <p className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                  Pages Processed
                </p>
                <p className="mt-1 font-mono text-xl font-semibold tabular-nums text-foreground">
                  {finalReport.totalPagesProcessed}
                </p>
                <p className="mt-0.5 text-[11px] text-muted-foreground">
                  100% local offline parsing
                </p>
              </div>
              <div className="rounded-md border border-border bg-secondary/20 p-3">
                <p className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                  Transactions Imported
                </p>
                <p className="mt-1 font-mono text-xl font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
                  {finalReport.totalTransactionsImported}
                </p>
                <p className="mt-0.5 text-[11px] text-muted-foreground">
                  of {finalReport.totalTransactionsExtracted} extracted
                </p>
              </div>
              <div className="rounded-md border border-border bg-secondary/20 p-3">
                <p className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                  Duplicates Skipped
                </p>
                <p className="mt-1 font-mono text-xl font-semibold tabular-nums text-foreground">
                  {finalReport.exactDuplicatesSkipped}
                </p>
                <p className="mt-0.5 text-[11px] text-muted-foreground">
                  {finalReport.uncertainDuplicatesCount > 0
                    ? `${finalReport.uncertainDuplicatesImported}/${finalReport.uncertainDuplicatesCount} uncertain included`
                    : '3-level dedupe applied'}
                </p>
              </div>
              <div className="rounded-md border border-border bg-secondary/20 p-3">
                <p className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                  Needs Review
                </p>
                <p className="mt-1 font-mono text-xl font-semibold tabular-nums text-amber-600 dark:text-amber-400">
                  {finalReport.transactionsRequiringReview}
                </p>
                <p className="mt-0.5 text-[11px] text-muted-foreground">
                  {finalReport.autoCategorizedCount} auto-categorized · {finalReport.internalTransfersDetected} transfer matches
                </p>
              </div>
            </div>

            {/* Per-Account Balance Reconciliation */}
            <div>
              <h3 className="text-sm font-semibold text-foreground">
                Per-Account Balance Reconciliation
              </h3>
              <p className="mt-0.5 text-xs text-muted-foreground">
                Each bank account was updated independently without mixing balances across accounts.
              </p>
              <div className="mt-3 overflow-x-auto rounded-md border border-border">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-border bg-secondary/35 text-[11px] uppercase tracking-wider text-muted-foreground">
                    <tr>
                      <th className="px-3 py-2.5">Account</th>
                      <th className="px-3 py-2.5">Bank</th>
                      <th className="px-3 py-2.5 text-right">Files</th>
                      <th className="px-3 py-2.5 text-right">Imported</th>
                      <th className="px-3 py-2.5 text-right">Opening Bal</th>
                      <th className="px-3 py-2.5 text-right">Closing Bal</th>
                      <th className="px-3 py-2.5">Reconciliation</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {finalReport.accountReconciliations.map((acc) => (
                      <tr key={acc.accountId}>
                        <td className="px-3 py-2.5 font-medium text-foreground">
                          {acc.accountName}{' '}
                          <span className="font-mono text-[11px] text-muted-foreground">
                            ({acc.accountNumberMasked})
                          </span>
                          {acc.isNewlyCreated && (
                            <span className="ml-1.5 text-[10px] font-semibold uppercase tracking-wide text-emerald-600 dark:text-emerald-400">
                              New
                            </span>
                          )}
                        </td>
                        <td className="px-3 py-2.5 text-muted-foreground">{acc.bankName}</td>
                        <td className="px-3 py-2.5 text-right font-mono tabular-nums">
                          {acc.statementsImported}
                        </td>
                        <td className="px-3 py-2.5 text-right font-mono font-semibold tabular-nums">
                          {acc.transactionsImported}
                        </td>
                        <td className="px-3 py-2.5 text-right font-mono tabular-nums text-muted-foreground">
                          {acc.openingBalance !== undefined ? formatINR(acc.openingBalance) : '—'}
                        </td>
                        <td className="px-3 py-2.5 text-right font-mono tabular-nums text-muted-foreground">
                          {acc.statementClosingBalance !== undefined
                            ? formatINR(acc.statementClosingBalance)
                            : '—'}
                        </td>
                        <td className="px-3 py-2.5">
                          {acc.reconciliationStatus === 'matched' ? (
                            <span className="font-medium text-emerald-600 dark:text-emerald-400">
                              Matched
                            </span>
                          ) : acc.reconciliationStatus === 'mismatch' ? (
                            <span className="font-medium text-amber-600 dark:text-amber-400">
                              Mismatch ({acc.discrepancy !== undefined ? formatINR(Math.abs(acc.discrepancy)) : 'Check'})
                            </span>
                          ) : (
                            <span className="text-muted-foreground">No printed balance</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 pt-2">
              <Button onClick={() => onNavigate('transactions')}>
                View All Transactions
                <ArrowRight className="h-4 w-4" />
              </Button>
              <Button variant="outline" onClick={() => onNavigate('dashboard')}>
                Open Financial Dashboard
              </Button>
              {finalReport.internalTransfersDetected > 0 && (
                <Button variant="outline" onClick={() => onNavigate('transfers')}>
                  Review {finalReport.internalTransfersDetected} Internal Transfer Match
                  {finalReport.internalTransfersDetected === 1 ? '' : 'es'}
                </Button>
              )}
              <Button variant="ghost" onClick={() => onNavigate('money_flow')}>
                Money Flow &amp; Fund Utilization
              </Button>
            </div>
          </CardContent>
        </Card>
      </div>
    );
  }

  const batchProgressPct =
    summaryMetrics.totalFiles > 0
      ? Math.round(
          items.reduce((acc, i) => acc + i.progressPct, 0) / summaryMetrics.totalFiles
        )
      : 0;

  return (
    <div className="space-y-6">
      {/* Previous Interrupted Batch Snapshot Notice */}
      {previousSnapshot && items.length === 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border bg-secondary/30 px-4 py-3 text-xs">
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
            <div>
              <p className="font-medium text-foreground">
                Previous local batch had {previousSnapshot.totalFiles} statement
                {previousSnapshot.totalFiles === 1 ? '' : 's'} queued (saved{' '}
                {new Date(previousSnapshot.savedAt).toLocaleString()}).
              </p>
              <p className="mt-0.5 text-muted-foreground">
                Browser privacy rules do not retain local file handles after refresh. Re-select those statements to resume ({previousSnapshot.files.map((f) => f.fileName).slice(0, 4).join(', ')}
                {previousSnapshot.files.length > 4 ? ` +${previousSnapshot.files.length - 4} more` : ''}).
              </p>
            </div>
          </div>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              clearBulkBatchSnapshot();
              setPreviousSnapshot(null);
            }}
          >
            Dismiss
          </Button>
        </div>
      )}

      {/* Demo mode notice */}
      {isDemoMode && (
        <div className="flex items-start gap-2.5 rounded-md border border-border bg-secondary/25 px-4 py-3 text-xs text-muted-foreground">
          <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
          <p>
            You are currently viewing demo data. When you commit this bulk import, BankLens will automatically clear the sample demo workspace and store only your real multi-bank statements locally in your browser.
          </p>
        </div>
      )}

      {/* Multi-File Upload Dropzone */}
      <Card>
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <CardTitle className="text-base">
                Upload Multiple Bank Statements Simultaneously
              </CardTitle>
              <CardDescription>
                Drag &amp; drop or select any number of PDF, Excel (.xlsx, .xls), and CSV statements across SBI, HDFC, ICICI, Axis, BOI, Kotak, Slice, PNB, or other banks.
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
                  Clear Batch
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
            className={`flex cursor-pointer flex-col items-center justify-center rounded-md border-2 border-dashed px-6 text-center transition-colors ${
              items.length > 0 ? 'py-5' : 'py-10'
            } ${
              isDragging
                ? 'border-primary bg-primary/5'
                : 'border-border bg-secondary/15 hover:border-foreground/30 hover:bg-secondary/30'
            }`}
          >
            <FileUp className="h-7 w-7 text-muted-foreground" />
            <p className="mt-2.5 text-sm font-medium text-foreground">
              {items.length > 0
                ? 'Drop additional bank statements here to append to this batch'
                : 'Drop multiple bank statements here, or click to browse'}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              Supports PDF, Excel (.xlsx / .xls), and CSV · Independent bank &amp; account detection per file · 100% offline processing
            </p>
          </div>
        </CardContent>
      </Card>

      {/* Batch Processing Queue & Independent Per-File Controls */}
      {items.length > 0 && (
        <Card>
          <CardHeader className="border-b border-border pb-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <CardTitle className="text-base">
                  Statement Processing Queue ({summaryMetrics.processedFiles}/{summaryMetrics.totalFiles} processed)
                </CardTitle>
                <CardDescription>
                  Each file is parsed independently with its own bank strategy, account mapping, and reconciliation check. One error never blocks other statements.
                </CardDescription>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {items.some((i) => i.status === 'error') && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={handleRetryAllFailed}
                    disabled={isBatchProcessing}
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    Retry All Failed
                  </Button>
                )}
              </div>
            </div>

            {/* Overall Batch Progress Bar */}
            <div className="mt-3 space-y-1.5">
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span className="flex items-center gap-1.5">
                  {isBatchProcessing && <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" />}
                  {isBatchProcessing
                    ? `Processing files concurrently (2 at a time to protect memory)...`
                    : `${summaryMetrics.parsedFiles} ready · ${summaryMetrics.failedStatements} need attention · ${summaryMetrics.totalPages} pages · ${summaryMetrics.totalExtracted} extracted rows`}
                </span>
                <span className="font-mono font-medium tabular-nums text-foreground">
                  {batchProgressPct}%
                </span>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-secondary">
                <div
                  className="h-full bg-primary transition-all duration-300"
                  style={{ width: `${batchProgressPct}%` }}
                />
              </div>
            </div>
          </CardHeader>

          <CardContent className="divide-y divide-border p-0">
            {items.map((item) => {
              const txRows = item.rows.filter((r) => !isNonTransactionRole(r.rowRole));
              const validInFile = txRows.filter(
                (r) => r.validationErrors.length === 0 && r.duplicateStatus !== 'exact'
              ).length;
              const exactDupsInFile = txRows.filter((r) => r.duplicateStatus === 'exact').length;
              const uncertainDupsInFile = txRows.filter(
                (r) => r.duplicateStatus === 'uncertain'
              ).length;
              const recon = item.diagnostics?.balanceReconciliation;
              const isExcluded = item.status === 'excluded';

              return (
                <div
                  key={item.id}
                  className={`p-4 transition-colors ${isExcluded ? 'bg-secondary/20 opacity-65' : ''}`}
                >
                  <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
                    {/* File Identity & Detected Metadata */}
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-2">
                        {item.fileFormat === 'pdf' ? (
                          <FileText className="h-4 w-4 shrink-0 text-rose-600 dark:text-rose-400" />
                        ) : (
                          <FileSpreadsheet className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                        )}
                        <span className="truncate text-sm font-semibold text-foreground">
                          {item.fileName}
                        </span>
                        <span className="font-mono text-[11px] uppercase text-muted-foreground">
                          {item.fileFormat} · {formatBytes(item.fileSize)}
                          {item.pageCount > 0 ? ` · ${item.pageCount}p` : ''}
                        </span>

                        {/* Status indicator */}
                        {item.status === 'parsing' && (
                          <span className="inline-flex items-center gap-1 text-xs font-medium text-primary">
                            <Loader2 className="h-3 w-3 animate-spin" />
                            {item.progressMessage}
                          </span>
                        )}
                        {item.status === 'parsed' && (
                          <span className="inline-flex items-center gap-1 text-xs font-medium text-emerald-600 dark:text-emerald-400">
                            <CheckCircle2 className="h-3.5 w-3.5" />
                            {validInFile} valid / {txRows.length} extracted
                            {exactDupsInFile > 0 ? ` · ${exactDupsInFile} exact dup` : ''}
                            {uncertainDupsInFile > 0 ? ` · ${uncertainDupsInFile} uncertain` : ''}
                          </span>
                        )}
                        {item.status === 'needs_password' && (
                          <span className="inline-flex items-center gap-1 text-xs font-medium text-amber-600 dark:text-amber-400">
                            <Lock className="h-3.5 w-3.5" />
                            Password Protected
                          </span>
                        )}
                        {item.status === 'error' && (
                          <span className="inline-flex items-center gap-1 text-xs font-medium text-rose-600 dark:text-rose-400">
                            <AlertCircle className="h-3.5 w-3.5" />
                            Failed
                          </span>
                        )}
                        {item.status === 'excluded' && (
                          <span className="text-xs font-medium text-muted-foreground">
                            Excluded from import
                          </span>
                        )}
                      </div>

                      {/* Detected Statement Metadata Row */}
                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
                        <span>
                          Bank:{' '}
                          <strong className="font-medium text-foreground">
                            {item.metadata.bankName}
                          </strong>
                          {item.metadata.bankConfidence === 'low' && (
                            <span className="ml-1 text-amber-600 dark:text-amber-400">
                              (uncertain — select bank)
                            </span>
                          )}
                        </span>
                        {item.metadata.accountNumberMasked && (
                          <span>
                            A/C:{' '}
                            <span className="font-mono text-foreground">
                              {item.metadata.accountNumberMasked}
                            </span>
                          </span>
                        )}
                        {item.metadata.accountHolderName && (
                          <span>
                            Holder:{' '}
                            <span className="text-foreground">{item.metadata.accountHolderName}</span>
                          </span>
                        )}
                        {(item.metadata.statementPeriodFrom || item.metadata.statementPeriodTo) && (
                          <span>
                            Period:{' '}
                            <span className="font-mono text-foreground">
                              {item.metadata.statementPeriodFrom
                                ? formatDateDisplay(item.metadata.statementPeriodFrom)
                                : '?'}{' '}
                              –{' '}
                              {item.metadata.statementPeriodTo
                                ? formatDateDisplay(item.metadata.statementPeriodTo)
                                : '?'}
                            </span>
                          </span>
                        )}
                        {item.metadata.openingBalance !== undefined && (
                          <span>
                            Opening:{' '}
                            <span className="font-mono tabular-nums text-foreground">
                              {formatINR(item.metadata.openingBalance)}
                            </span>
                          </span>
                        )}
                        {item.metadata.closingBalance !== undefined && (
                          <span>
                            Closing:{' '}
                            <span className="font-mono tabular-nums text-foreground">
                              {formatINR(item.metadata.closingBalance)}
                            </span>
                          </span>
                        )}
                        {recon && recon.status !== 'unavailable' && (
                          <span>
                            Balance Check:{' '}
                            <strong
                              className={
                                recon.status === 'matched'
                                  ? 'text-emerald-600 dark:text-emerald-400'
                                  : 'text-amber-600 dark:text-amber-400'
                              }
                            >
                              {recon.status === 'matched'
                                ? 'Matched'
                                : `Mismatch (${formatINR(Math.abs(recon.discrepancy || 0))})`}
                            </strong>
                          </span>
                        )}
                      </div>

                      {/* Error / Warning Message */}
                      {item.errorMessage && (
                        <p className="text-xs text-rose-600 dark:text-rose-400">
                          {item.errorMessage}
                        </p>
                      )}
                      {!item.errorMessage && item.warningMessage && (
                        <p className="text-xs text-amber-600 dark:text-amber-400">
                          {item.warningMessage}
                        </p>
                      )}

                      {/* Inline Password Unlock for Locked PDF */}
                      {item.status === 'needs_password' && (
                        <div className="mt-2 flex flex-wrap items-center gap-2">
                          <Input
                            type="password"
                            value={passwordInputs[item.id] || ''}
                            onChange={(e) =>
                              setPasswordInputs((prev) => ({ ...prev, [item.id]: e.target.value }))
                            }
                            placeholder="Enter PDF password (e.g. PAN / DOB)"
                            className="h-8 w-64 text-xs"
                          />
                          <Button
                            size="sm"
                            onClick={() =>
                              handleRetrySingleFile(item.id, {
                                password: passwordInputs[item.id] || '',
                              })
                            }
                          >
                            <Lock className="h-3.5 w-3.5" />
                            Unlock &amp; Parse
                          </Button>
                        </div>
                      )}
                    </div>

                    {/* Per-File Controls: Bank Override, Destination Account, Actions */}
                    <div className="flex flex-wrap items-center gap-2 lg:justify-end">
                      {/* Manual Bank Strategy Selector */}
                      <SelectNative
                        aria-label={`Bank strategy for ${item.fileName}`}
                        value={item.bankOverride}
                        disabled={item.status === 'parsing' || isExcluded}
                        onChange={(e) => {
                          const nextVal = e.target.value as BulkStatementFileItem['bankOverride'];
                          void handleRetrySingleFile(item.id, { bankOverride: nextVal });
                        }}
                        className="h-8 w-40 text-xs"
                      >
                        <option value="AUTO">
                          Auto ({BANK_CATALOG[item.metadata.detectedBank].shortLabel})
                        </option>
                        {BANK_OPTIONS.map((code) => (
                          <option key={code} value={code}>
                            Force: {BANK_CATALOG[code].bankName}
                          </option>
                        ))}
                        {item.fileFormat === 'pdf' && pdfParserConfigs.length > 0 && (
                          <optgroup label="Saved PDF Column Mappings">
                            {pdfParserConfigs.map((cfg) => (
                              <option key={cfg.id} value={`custom:${cfg.id}`}>
                                Custom: {cfg.name}
                              </option>
                            ))}
                          </optgroup>
                        )}
                      </SelectNative>

                      {/* Target Account Selector (Strict Account Separation) */}
                      <SelectNative
                        aria-label={`Target account for ${item.fileName}`}
                        value={item.targetAccountId}
                        disabled={item.status === 'parsing' || isExcluded}
                        onChange={(e) => handleTargetAccountChange(item.id, e.target.value)}
                        className="h-8 w-52 text-xs"
                      >
                        <option value="auto_new">
                          + Create New: {item.newAccountName}
                        </option>
                        {liveAccounts.map((acc) => (
                          <option key={acc.id} value={acc.id}>
                            {acc.customName} ({acc.accountNumberMasked})
                          </option>
                        ))}
                      </SelectNative>

                      {/* Actions */}
                      <Button
                        variant="outline"
                        size="sm"
                        className="h-8 px-2.5 text-xs"
                        disabled={item.status === 'parsing'}
                        onClick={() => handleRetrySingleFile(item.id)}
                        title="Re-parse this statement"
                      >
                        <RefreshCw className="h-3.5 w-3.5" />
                        Retry
                      </Button>

                      {item.diagnostics && (
                        <Button
                          variant="ghost"
                          size="sm"
                          className="h-8 px-2 text-xs"
                          onClick={() =>
                            setExpandedDiagId((prev) => (prev === item.id ? null : item.id))
                          }
                        >
                          {expandedDiagId === item.id ? 'Hide Info' : 'Diagnostics'}
                        </Button>
                      )}

                      {item.fileFormat === 'pdf' && onOpenInSingleDebugger && (
                        <Button
                          variant="ghost"
                          size="sm"
                          className="h-8 px-2 text-xs"
                          onClick={() => onOpenInSingleDebugger(item.file)}
                          title="Inspect side-by-side in Visual PDF Debugger"
                        >
                          Debug PDF
                        </Button>
                      )}

                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-8 px-2 text-xs"
                        onClick={() => handleToggleExcludeFile(item.id)}
                        title={isExcluded ? 'Include this file in batch' : 'Exclude this file'}
                      >
                        {isExcluded ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
                      </Button>

                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-8 px-2 text-xs text-muted-foreground hover:text-rose-600"
                        onClick={() => handleRemoveFile(item.id)}
                        title="Remove file from batch"
                      >
                        <X className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  </div>

                  {/* Optional New Account Inline Customization when auto_new is selected */}
                  {item.targetAccountId === 'auto_new' && !isExcluded && item.status === 'parsed' && (
                    <div className="mt-2.5 flex flex-wrap items-center gap-2 rounded border border-border bg-secondary/20 px-3 py-2 text-xs">
                      <span className="font-medium text-muted-foreground">New Account Details:</span>
                      <Input
                        value={item.newAccountName}
                        onChange={(e) =>
                          handleNewAccountMetaChange(item.id, { newAccountName: e.target.value })
                        }
                        placeholder="Account label"
                        className="h-7 w-52 text-xs"
                      />
                      <Input
                        value={item.newAccountMasked}
                        onChange={(e) =>
                          handleNewAccountMetaChange(item.id, {
                            newAccountMasked: e.target.value.toUpperCase(),
                          })
                        }
                        placeholder="XXXX1234"
                        className="h-7 w-28 font-mono text-xs"
                      />
                      <span className="text-[11px] text-muted-foreground">
                        Statements sharing the same bank + last 4 digits will merge into this single new account.
                      </span>
                    </div>
                  )}

                  {/* Per-File Diagnostics Drawer */}
                  {expandedDiagId === item.id && item.diagnostics && (
                    <div className="mt-3 rounded-md border border-border bg-secondary/20 p-3 text-xs">
                      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                        <div>
                          <span className="text-muted-foreground">Parser Strategy</span>
                          <p className="font-medium text-foreground">
                            {item.diagnostics.strategyUsed}
                          </p>
                        </div>
                        <div>
                          <span className="text-muted-foreground">Rows Detected / Parsed</span>
                          <p className="font-mono font-medium tabular-nums text-foreground">
                            {item.diagnostics.totalRowsDetected} / {item.diagnostics.successfullyParsed}
                          </p>
                        </div>
                        <div>
                          <span className="text-muted-foreground">Unrecognized Rows</span>
                          <p className="font-mono font-medium tabular-nums text-foreground">
                            {item.diagnostics.unrecognizedRows.length}
                          </p>
                        </div>
                        <div>
                          <span className="text-muted-foreground">Chronological Order</span>
                          <p className="font-medium capitalize text-foreground">
                            {item.diagnostics.balanceReconciliation.chronologicalOrder}
                          </p>
                        </div>
                      </div>
                      {item.diagnostics.parsingErrors.length > 0 && (
                        <div className="mt-2 border-t border-border pt-2 text-[11px] text-amber-600 dark:text-amber-400">
                          {item.diagnostics.parsingErrors.join(' · ')}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </CardContent>
        </Card>
      )}

      {/* Combined Transaction Preview & Import Controls */}
      {summaryMetrics.totalExtracted > 0 && (
        <Card>
          <CardHeader className="border-b border-border pb-4">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <CardTitle className="text-base">
                  Combined Multi-Bank Transaction Preview
                </CardTitle>
                <CardDescription>
                  3-level duplicate detection active (within file, across uploaded statements, and against existing ledger). Uncertain duplicates are flagged for your review and never auto-deleted.
                </CardDescription>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => handleCommitBatch('selected_only')}
                  disabled={
                    isBatchProcessing || isCommitting || summaryMetrics.selectedReadyCount === 0
                  }
                >
                  {isCommitting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
                  Import Selected ({summaryMetrics.selectedReadyCount})
                </Button>
                <Button
                  size="sm"
                  onClick={() => handleCommitBatch('all_valid')}
                  disabled={isBatchProcessing || isCommitting || summaryMetrics.totalValid === 0}
                >
                  {isCommitting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
                  Import All Valid Statements ({summaryMetrics.totalValid})
                </Button>
              </div>
            </div>

            {/* 6-Metric Summary Strip */}
            <div className="mt-4 grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-6">
              <button
                type="button"
                onClick={() => setStatusFilter('all')}
                className={`rounded-md border p-2.5 text-left transition-colors cursor-pointer ${
                  statusFilter === 'all'
                    ? 'border-primary bg-primary/5'
                    : 'border-border bg-secondary/15 hover:bg-secondary/35'
                }`}
              >
                <p className="text-[11px] text-muted-foreground">Total Extracted</p>
                <p className="mt-0.5 font-mono text-lg font-semibold tabular-nums text-foreground">
                  {summaryMetrics.totalExtracted}
                </p>
              </button>
              <button
                type="button"
                onClick={() => setStatusFilter('valid')}
                className={`rounded-md border p-2.5 text-left transition-colors cursor-pointer ${
                  statusFilter === 'valid'
                    ? 'border-primary bg-primary/5'
                    : 'border-border bg-secondary/15 hover:bg-secondary/35'
                }`}
              >
                <p className="text-[11px] text-muted-foreground">Total Valid</p>
                <p className="mt-0.5 font-mono text-lg font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
                  {summaryMetrics.totalValid}
                </p>
              </button>
              <button
                type="button"
                onClick={() => setStatusFilter('needs_review')}
                className={`rounded-md border p-2.5 text-left transition-colors cursor-pointer ${
                  statusFilter === 'needs_review'
                    ? 'border-primary bg-primary/5'
                    : 'border-border bg-secondary/15 hover:bg-secondary/35'
                }`}
              >
                <p className="text-[11px] text-muted-foreground">Uncertain / Review</p>
                <p className="mt-0.5 font-mono text-lg font-semibold tabular-nums text-amber-600 dark:text-amber-400">
                  {summaryMetrics.totalUncertainReview}
                </p>
              </button>
              <button
                type="button"
                onClick={() => setStatusFilter('exact_dup')}
                className={`rounded-md border p-2.5 text-left transition-colors cursor-pointer ${
                  statusFilter === 'exact_dup'
                    ? 'border-primary bg-primary/5'
                    : 'border-border bg-secondary/15 hover:bg-secondary/35'
                }`}
              >
                <p className="text-[11px] text-muted-foreground">Exact Duplicates</p>
                <p className="mt-0.5 font-mono text-lg font-semibold tabular-nums text-muted-foreground">
                  {summaryMetrics.exactDupCount}
                </p>
              </button>
              <button
                type="button"
                onClick={() => setStatusFilter('uncertain_dup')}
                className={`rounded-md border p-2.5 text-left transition-colors cursor-pointer ${
                  statusFilter === 'uncertain_dup'
                    ? 'border-primary bg-primary/5'
                    : 'border-border bg-secondary/15 hover:bg-secondary/35'
                }`}
              >
                <p className="text-[11px] text-muted-foreground">Uncertain Dups</p>
                <p className="mt-0.5 font-mono text-lg font-semibold tabular-nums text-amber-600 dark:text-amber-400">
                  {summaryMetrics.uncertainDupCount}
                </p>
              </button>
              <div className="rounded-md border border-border bg-secondary/15 p-2.5 text-left">
                <p className="text-[11px] text-muted-foreground">Failed Statements</p>
                <p
                  className={`mt-0.5 font-mono text-lg font-semibold tabular-nums ${
                    summaryMetrics.failedStatements > 0
                      ? 'text-rose-600 dark:text-rose-400'
                      : 'text-foreground'
                  }`}
                >
                  {summaryMetrics.failedStatements}
                </p>
              </div>
            </div>

            {/* Filter Toolbar */}
            <div className="mt-4 flex flex-wrap items-center gap-2">
              <div className="relative min-w-[190px] flex-1">
                <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-muted-foreground" />
                <Input
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search narration, beneficiary, UTR, file..."
                  className="h-8 pl-8 text-xs"
                />
              </div>

              <SelectNative
                aria-label="Filter by statement"
                value={statementFilter}
                onChange={(e) => setStatementFilter(e.target.value)}
                className="h-8 w-44 text-xs"
              >
                <option value="all">All Statements ({summaryMetrics.parsedFiles})</option>
                {items
                  .filter((i) => i.status === 'parsed')
                  .map((i) => (
                    <option key={i.statementId} value={i.statementId}>
                      {i.fileName}
                    </option>
                  ))}
              </SelectNative>

              <SelectNative
                aria-label="Filter by bank"
                value={bankFilter}
                onChange={(e) => setBankFilter(e.target.value)}
                className="h-8 w-40 text-xs"
              >
                <option value="all">All Banks</option>
                {uniqueBanksInBatch.map((b) => (
                  <option key={b} value={b}>
                    {b}
                  </option>
                ))}
              </SelectNative>

              <SelectNative
                aria-label="Filter by payment mode"
                value={txTypeFilter}
                onChange={(e) => setTxTypeFilter(e.target.value as 'all' | TransactionType)}
                className="h-8 w-36 text-xs"
              >
                {TX_TYPES.map((t) => (
                  <option key={t.value} value={t.value}>
                    {t.label}
                  </option>
                ))}
              </SelectNative>

              <Input
                type="date"
                aria-label="Date from"
                value={dateFromFilter}
                onChange={(e) => setDateFromFilter(e.target.value)}
                className="h-8 w-32 text-xs"
              />
              <Input
                type="date"
                aria-label="Date to"
                value={dateToFilter}
                onChange={(e) => setDateToFilter(e.target.value)}
                className="h-8 w-32 text-xs"
              />
              <Input
                type="number"
                aria-label="Minimum amount"
                value={minAmountFilter}
                onChange={(e) => setMinAmountFilter(e.target.value)}
                placeholder="Min ₹"
                className="h-8 w-24 text-xs"
              />
              <Input
                type="number"
                aria-label="Maximum amount"
                value={maxAmountFilter}
                onChange={(e) => setMaxAmountFilter(e.target.value)}
                placeholder="Max ₹"
                className="h-8 w-24 text-xs"
              />
            </div>

            {/* Uncertain Duplicate Quick Actions */}
            {summaryMetrics.uncertainDupCount > 0 && (
              <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-500/35 bg-amber-500/5 px-3 py-2 text-xs">
                <span className="flex items-center gap-1.5 text-amber-800 dark:text-amber-300">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                  {summaryMetrics.uncertainDupCount} uncertain duplicate
                  {summaryMetrics.uncertainDupCount === 1 ? '' : 's'} detected (same date &amp; amount without matching UTR). Included by default so nothing is lost — inspect or skip below.
                </span>
                <div className="flex items-center gap-1.5">
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-7 px-2 text-[11px]"
                    onClick={() => setStatusFilter('uncertain_dup')}
                  >
                    <Filter className="h-3 w-3" />
                    Inspect Uncertain
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-7 px-2 text-[11px]"
                    onClick={() => handleBulkSelectMode('skip_uncertain')}
                  >
                    Skip All Uncertain
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-7 px-2 text-[11px]"
                    onClick={() => handleBulkSelectMode('include_uncertain')}
                  >
                    Include All Uncertain
                  </Button>
                </div>
              </div>
            )}
          </CardHeader>

          <CardContent className="p-0">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-border bg-secondary/35 text-[11px] uppercase tracking-wider text-muted-foreground">
                  <tr>
                    <th className="w-9 px-3 py-2.5 text-center">Import</th>
                    <th className="px-3 py-2.5">Bank / Account / File</th>
                    <th className="w-24 px-3 py-2.5">Date</th>
                    <th className="px-3 py-2.5">Description &amp; Beneficiary</th>
                    <th className="px-3 py-2.5">Mode / Ref</th>
                    <th className="px-3 py-2.5 text-right">Debit</th>
                    <th className="px-3 py-2.5 text-right">Credit</th>
                    <th className="px-3 py-2.5 text-right">Balance</th>
                    <th className="px-3 py-2.5">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {pagedRows.length === 0 ? (
                    <tr>
                      <td colSpan={9} className="px-4 py-10 text-center text-muted-foreground">
                        No transactions match the current filters.
                      </td>
                    </tr>
                  ) : (
                    pagedRows.map((row) => {
                      const hasErrors = row.validationErrors.length > 0;
                      const isExactDup = row.duplicateStatus === 'exact';
                      const isUncertainDup = row.duplicateStatus === 'uncertain';

                      return (
                        <tr
                          key={row.rowKey}
                          className={`transition-colors ${
                            isExactDup
                              ? 'bg-secondary/25 opacity-65'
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
                              aria-label={`Select row ${row.description}`}
                              className="h-3.5 w-3.5 rounded border-border accent-primary cursor-pointer"
                            />
                          </td>
                          <td className="max-w-[210px] px-3 py-2.5">
                            <p className="truncate font-medium text-foreground">
                              {row.bankName}
                            </p>
                            <p className="truncate text-[11px] text-muted-foreground">
                              {row.targetAccountLabel}
                            </p>
                            <p className="truncate font-mono text-[10px] text-muted-foreground/80">
                              {row.sourceFileName}
                            </p>
                          </td>
                          <td className="whitespace-nowrap px-3 py-2.5 font-mono text-[11px] tabular-nums text-foreground">
                            {row.date ? formatDateDisplay(row.date) : 'Invalid'}
                          </td>
                          <td className="max-w-[300px] px-3 py-2.5">
                            <p className="truncate font-medium text-foreground">
                              {row.beneficiary || row.description}
                            </p>
                            <p
                              className="truncate text-[11px] text-muted-foreground"
                              title={row.originalNarration}
                            >
                              {row.originalNarration}
                            </p>
                            {row.duplicateReason && (
                              <p
                                className={`mt-0.5 text-[11px] ${
                                  isUncertainDup
                                    ? 'text-amber-700 dark:text-amber-300'
                                    : 'text-muted-foreground'
                                }`}
                              >
                                {row.duplicateReason}
                              </p>
                            )}
                            {hasErrors && (
                              <p className="mt-0.5 text-[11px] text-rose-600 dark:text-rose-400">
                                {row.validationErrors.join(' · ')}
                              </p>
                            )}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2.5">
                            <span className="font-mono text-[11px] font-medium text-foreground">
                              {row.transactionType}
                            </span>
                            {row.referenceNo && (
                              <p className="max-w-[120px] truncate font-mono text-[10px] text-muted-foreground">
                                {row.referenceNo}
                              </p>
                            )}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-rose-600 dark:text-rose-400">
                            {row.debit > 0 ? formatINR(row.debit) : '—'}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-emerald-600 dark:text-emerald-400">
                            {row.credit > 0 ? formatINR(row.credit) : '—'}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-muted-foreground">
                            {row.balance !== undefined ? formatINR(row.balance) : '—'}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2.5">
                            {hasErrors ? (
                              <span className="font-medium text-rose-600 dark:text-rose-400">
                                Invalid
                              </span>
                            ) : isExactDup ? (
                              <span className="text-muted-foreground">
                                Exact Dup (
                                {row.duplicateScope === 'existing_db'
                                  ? 'Existing'
                                  : row.duplicateScope === 'across_files'
                                    ? 'Cross-file'
                                    : 'In-file'}
                                )
                              </span>
                            ) : isUncertainDup ? (
                              <span className="font-medium text-amber-600 dark:text-amber-400">
                                Uncertain Dup
                              </span>
                            ) : (
                              <span className="font-medium text-emerald-600 dark:text-emerald-400">
                                Valid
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

            {/* Pagination Footer */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-4 py-3 text-xs text-muted-foreground">
              <span>
                Showing {filteredRows.length === 0 ? 0 : (previewPage - 1) * PAGE_SIZE + 1}–
                {Math.min(previewPage * PAGE_SIZE, filteredRows.length)} of {filteredRows.length}{' '}
                matching rows ({summaryMetrics.selectedReadyCount} selected for import)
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
          </CardContent>
        </Card>
      )}
    </div>
  );
}
