import type {
  BankAccount,
  BankCode,
  CategorizationRule,
  Entity,
  ExtractionDiagnostics,
  ParsedRowPreview,
  PdfParserConfig,
  Transaction,
} from '../../types/finance';
import {
  clearDemoDataOnly,
  db,
  hasDemoRecords,
  setAppMode,
} from '../../db/database';
import {
  buildPreviewRowsFromTabularWithDiagnostics,
  inferColumnMapping,
  isNonTransactionRole,
  parseCsvFile,
  parseExcelFile,
  parsePdfFile,
  parsePdfWithManualConfig,
} from './statementParser';
import { parseNarration } from './narrationParser';
import {
  analyzeBulkDuplicates,
  BANK_CATALOG,
  buildAutoNewAccountGroupKey,
  detectBankFromFilename,
  detectFileFormatFromName,
  extractStatementMetadataFromLines,
  matchDetectedAccount,
  runIsolatedBulkBatch,
  type BulkDuplicateCandidate,
  type DuplicateScope,
  type DuplicateStatus,
  type StatementFileMetadata,
  type SupportedStatementFormat,
} from './bulkImportCore';
import {
  classifyAndCategorizeTransaction,
  evaluateRulesForTransaction,
} from '../engine/categorizationEngine';
import { doesTransactionMatchEntity } from '../engine/entityEngine';
import { detectInternalTransfers } from '../engine/transferDetector';
import { generateId } from '../utils';

export const BULK_BATCH_STORAGE_KEY = 'banklens-bulk-import-session-v1';

export type BulkFileStatus =
  | 'queued'
  | 'parsing'
  | 'parsed'
  | 'needs_password'
  | 'error'
  | 'excluded';

export interface BulkPreviewRow extends ParsedRowPreview {
  rowKey: string;
  statementId: string;
  sourceFileName: string;
  bankCode: BankCode;
  bankName: string;
  targetAccountLabel: string;
  duplicateStatus: DuplicateStatus;
  duplicateScope?: DuplicateScope;
  duplicateReason?: string;
  matchedSourceLabel?: string;
  /** True when user explicitly overrides checkbox on an uncertain/exact duplicate */
  userSelectionOverride?: boolean;
}

export interface BulkStatementFileItem {
  id: string;
  statementId: string;
  file: File;
  fileName: string;
  fileSize: number;
  fileFormat: SupportedStatementFormat;
  status: BulkFileStatus;
  progressPct: number;
  progressMessage: string;
  errorMessage?: string;
  warningMessage?: string;
  password?: string;
  /** 'AUTO' lets parser auto-detect; BankCode forces that strategy; 'custom:<id>' uses saved PdfParserConfig */
  bankOverride: 'AUTO' | BankCode | `custom:${string}`;
  /** Existing BankAccount.id OR 'auto_new' */
  targetAccountId: string;
  accountMatchConfidence: 'exact_last4' | 'bank_only' | 'none' | 'manual';
  newAccountName: string;
  newAccountMasked: string;
  metadata: StatementFileMetadata;
  pageCount: number;
  diagnostics?: ExtractionDiagnostics;
  rows: BulkPreviewRow[];
  isScannedLikely?: boolean;
  extractedAt?: string;
}

export interface BulkBatchSessionSnapshot {
  savedAt: string;
  totalFiles: number;
  files: Array<{
    fileName: string;
    fileSize: number;
    fileFormat: SupportedStatementFormat;
    status: BulkFileStatus;
    bankName: string;
    detectedBank: BankCode;
    accountNumberMasked?: string;
    pageCount: number;
    extractedCount: number;
    errorMessage?: string;
  }>;
}

export interface AccountReconciliationSummary {
  accountId: string;
  accountName: string;
  bankName: string;
  accountNumberMasked: string;
  isNewlyCreated: boolean;
  statementsImported: number;
  transactionsImported: number;
  openingBalance?: number;
  statementClosingBalance?: number;
  reconciliationStatus: 'matched' | 'mismatch' | 'unavailable';
  discrepancy?: number;
}

export interface BulkImportReport {
  completedAt: string;
  totalFilesUploaded: number;
  successfullyProcessedFiles: number;
  failedFiles: number;
  excludedFiles: number;
  totalPagesProcessed: number;
  totalTransactionsExtracted: number;
  totalTransactionsImported: number;
  exactDuplicatesSkipped: number;
  uncertainDuplicatesCount: number;
  uncertainDuplicatesImported: number;
  transactionsRequiringReview: number;
  autoCategorizedCount: number;
  internalTransfersDetected: number;
  accountReconciliations: AccountReconciliationSummary[];
}

export function saveBulkBatchSnapshot(items: BulkStatementFileItem[]): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    if (items.length === 0) {
      window.localStorage.removeItem(BULK_BATCH_STORAGE_KEY);
      return;
    }
    const snapshot: BulkBatchSessionSnapshot = {
      savedAt: new Date().toISOString(),
      totalFiles: items.length,
      files: items.map((item) => ({
        fileName: item.fileName,
        fileSize: item.fileSize,
        fileFormat: item.fileFormat,
        status: item.status,
        bankName: item.metadata.bankName,
        detectedBank: item.metadata.detectedBank,
        accountNumberMasked: item.metadata.accountNumberMasked,
        pageCount: item.pageCount,
        extractedCount: item.rows.filter((r) => !isNonTransactionRole(r.rowRole)).length,
        errorMessage: item.errorMessage,
      })),
    };
    window.localStorage.setItem(BULK_BATCH_STORAGE_KEY, JSON.stringify(snapshot));
  } catch {
    // Non-critical storage quota fallback
  }
}

export function loadBulkBatchSnapshot(): BulkBatchSessionSnapshot | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    const raw = window.localStorage.getItem(BULK_BATCH_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as BulkBatchSessionSnapshot;
    if (!parsed || !Array.isArray(parsed.files) || parsed.files.length === 0) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function clearBulkBatchSnapshot(): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.removeItem(BULK_BATCH_STORAGE_KEY);
  } catch {
    // Ignore
  }
}

export function createBulkFileItem(
  file: File,
  existingAccounts: BankAccount[]
): BulkStatementFileItem | null {
  const fmt = detectFileFormatFromName(file.name);
  if (!fmt) return null;

  const guessedBank = detectBankFromFilename(file.name) || 'GENERIC';
  const catalog = BANK_CATALOG[guessedBank] || BANK_CATALOG.GENERIC;
  const statementId = generateId('stmt');

  const initialMeta: StatementFileMetadata = {
    detectedBank: guessedBank,
    bankName: catalog.bankName,
    bankConfidence: guessedBank === 'GENERIC' ? 'low' : 'medium',
    fileFormat: fmt,
  };

  const match = matchDetectedAccount(initialMeta, existingAccounts);

  return {
    id: generateId('bulkfile'),
    statementId,
    file,
    fileName: file.name,
    fileSize: file.size,
    fileFormat: fmt,
    status: 'queued',
    progressPct: 0,
    progressMessage: 'Queued for local extraction',
    bankOverride: 'AUTO',
    targetAccountId: match.matchedAccountId || 'auto_new',
    accountMatchConfidence: match.confidence,
    newAccountName: match.suggestedNewAccountName,
    newAccountMasked: match.suggestedMaskedNumber,
    metadata: initialMeta,
    pageCount: fmt === 'pdf' ? 0 : 1,
    rows: [],
  };
}

export function resolveItemTargetAccountKey(item: BulkStatementFileItem): string {
  if (item.targetAccountId && item.targetAccountId !== 'auto_new') {
    return item.targetAccountId;
  }
  const effectiveBank =
    item.bankOverride !== 'AUTO' && !item.bankOverride.startsWith('custom:')
      ? (item.bankOverride as BankCode)
      : item.metadata.detectedBank;
  return buildAutoNewAccountGroupKey(
    effectiveBank,
    item.newAccountMasked || item.metadata.accountNumberMasked,
    item.statementId
  );
}

export function resolveItemAccountLabel(
  item: BulkStatementFileItem,
  accountsById: Map<string, BankAccount>
): string {
  if (item.targetAccountId && item.targetAccountId !== 'auto_new') {
    const acc = accountsById.get(item.targetAccountId);
    if (acc) return `${acc.customName} (${acc.accountNumberMasked})`;
  }
  return `${item.newAccountName} (${item.newAccountMasked}) [New]`;
}

function enrichRowWithRules(
  row: ParsedRowPreview,
  rules: CategorizationRule[]
): ParsedRowPreview {
  if (isNonTransactionRole(row.rowRole)) return row;
  const parsed = parseNarration(row.originalNarration);
  const evalRes = evaluateRulesForTransaction(
    {
      originalNarration: row.originalNarration,
      normalizedNarration: parsed.normalizedNarration,
      beneficiary: row.beneficiary,
      upiId: row.upiId,
      referenceNo: row.referenceNo,
      debit: row.debit,
      credit: row.credit,
    },
    rules
  );
  if (!evalRes.matchedRule) return row;
  if (evalRes.confidence === 'high' && evalRes.categoryId) {
    return {
      ...row,
      categoryId: evalRes.categoryId,
      suggestedCategoryId: evalRes.categoryId,
      suggestedRuleId: evalRes.matchedRule.id,
      categoryConfidence: 'high',
      confidenceScore: evalRes.confidenceScore,
      matchReason: evalRes.matchReason,
    };
  }
  return {
    ...row,
    suggestedCategoryId: evalRes.categoryId,
    suggestedRuleId: evalRes.matchedRule.id,
    categoryConfidence: 'review',
    confidenceScore: evalRes.confidenceScore,
    matchReason: evalRes.matchReason,
  };
}

/**
 * Parses one statement file completely independently (PDF, XLSX, XLS, or CSV),
 * reusing BankLens's existing parsers without modifying or breaking them.
 * Never throws uncaught errors — returns an updated item with clear status & diagnostics.
 */
export async function processSingleStatementFile(
  item: BulkStatementFileItem,
  options: {
    existingAccounts: BankAccount[];
    liveRules: CategorizationRule[];
    pdfParserConfigs: PdfParserConfig[];
  },
  onProgress?: (pct: number, message: string) => void
): Promise<BulkStatementFileItem> {
  const { existingAccounts, liveRules, pdfParserConfigs } = options;
  const accountsById = new Map(existingAccounts.map((a) => [a.id, a]));

  const customConfig = item.bankOverride.startsWith('custom:')
    ? pdfParserConfigs.find((c) => c.id === item.bankOverride.slice('custom:'.length))
    : undefined;

  const forcedBankCode: BankCode | undefined =
    item.bankOverride !== 'AUTO' && !item.bankOverride.startsWith('custom:')
      ? (item.bankOverride as BankCode)
      : customConfig?.bankCode;

  const bankHint: BankCode | undefined =
    forcedBankCode || detectBankFromFilename(item.fileName);

  const emptyHashes = new Set<string>(); // 3-level duplicate engine runs after extraction across all files + DB
  const tempAccountScope =
    item.targetAccountId !== 'auto_new' ? item.targetAccountId : item.statementId;

  try {
    if (item.fileFormat === 'pdf') {
      onProgress?.(20, 'Reading PDF text layer locally...');
      const pdfRes = await parsePdfFile(
        item.file,
        tempAccountScope,
        emptyHashes,
        item.password?.trim() || undefined,
        bankHint,
        Boolean(forcedBankCode && !customConfig)
      );

      if (pdfRes.isPasswordProtected) {
        return {
          ...item,
          status: 'needs_password',
          progressPct: 100,
          progressMessage: 'Password required to unlock PDF',
          errorMessage: pdfRes.warning || 'This PDF is password-protected.',
          pageCount: pdfRes.pageCount,
          diagnostics: pdfRes.diagnostics,
          rows: [],
        };
      }

      if (pdfRes.isScannedLikely) {
        return {
          ...item,
          status: 'error',
          progressPct: 100,
          progressMessage: 'Scanned image PDF detected',
          isScannedLikely: true,
          errorMessage:
            'Scanned PDF without selectable text. Open this file in Single Statement & PDF Debugger to run Local Browser OCR.',
          pageCount: pdfRes.pageCount,
          diagnostics: pdfRes.diagnostics,
          rows: [],
        };
      }

      onProgress?.(65, `Parsing ${pdfRes.pageCount} page(s) and detecting bank metadata...`);

      let parsedRows = pdfRes.parsedRows;
      let diagnostics = pdfRes.diagnostics;
      let openingBalance = pdfRes.openingBalance;
      let closingBalance = pdfRes.closingBalance;

      // Apply saved custom PDF column configuration if user selected one
      if (customConfig && pdfRes.positionedLines && pdfRes.positionedLines.length > 0) {
        const manualRes = parsePdfWithManualConfig({
          lines: pdfRes.positionedLines,
          config: customConfig,
          accountId: tempAccountScope,
          existingHashes: emptyHashes,
          pageCount: pdfRes.pageCount,
        });
        parsedRows = manualRes.rows;
        diagnostics = manualRes.diagnostics;
        openingBalance = manualRes.openingBalance ?? openingBalance;
        closingBalance = manualRes.closingBalance ?? closingBalance;
      }

      const detectedOverride =
        forcedBankCode ||
        (diagnostics.detectedBank !== 'GENERIC' ? diagnostics.detectedBank : undefined);

      const meta = extractStatementMetadataFromLines({
        lines: pdfRes.rawLines,
        fileName: item.fileName,
        fileFormat: 'pdf',
        parsedRows,
        detectedBankOverride: detectedOverride,
        knownOpeningBalance: openingBalance,
        knownClosingBalance: closingBalance,
      });

      const match =
        item.accountMatchConfidence === 'manual'
          ? {
              matchedAccountId:
                item.targetAccountId !== 'auto_new' ? item.targetAccountId : undefined,
              confidence: 'none' as const,
              suggestedNewAccountName: item.newAccountName,
              suggestedMaskedNumber: item.newAccountMasked,
            }
          : matchDetectedAccount(meta, existingAccounts);

      const nextTargetAccountId =
        item.accountMatchConfidence === 'manual'
          ? item.targetAccountId
          : match.matchedAccountId || 'auto_new';

      const nextItemBase: BulkStatementFileItem = {
        ...item,
        metadata: meta,
        targetAccountId: nextTargetAccountId,
        accountMatchConfidence:
          item.accountMatchConfidence === 'manual' ? 'manual' : match.confidence,
        newAccountName:
          item.accountMatchConfidence === 'manual'
            ? item.newAccountName
            : match.suggestedNewAccountName,
        newAccountMasked:
          item.accountMatchConfidence === 'manual'
            ? item.newAccountMasked
            : match.suggestedMaskedNumber,
        pageCount: pdfRes.pageCount,
        diagnostics,
        isScannedLikely: false,
      };

      const accountLabel = resolveItemAccountLabel(nextItemBase, accountsById);
      const bulkRows: BulkPreviewRow[] = parsedRows.map((rawRow, idx) => {
        const enriched = enrichRowWithRules(rawRow, liveRules);
        return {
          ...enriched,
          rowKey: `${item.statementId}::${enriched.tempId || idx}`,
          statementId: item.statementId,
          sourceFileName: item.fileName,
          bankCode: meta.detectedBank,
          bankName: meta.bankName,
          targetAccountLabel: accountLabel,
          duplicateStatus: 'none',
        };
      });

      const txRowsCount = bulkRows.filter((r) => !isNonTransactionRole(r.rowRole)).length;
      if (txRowsCount === 0) {
        return {
          ...nextItemBase,
          status: 'error',
          progressPct: 100,
          progressMessage: 'No transaction rows detected',
          errorMessage:
            pdfRes.warning ||
            'Selectable PDF text was extracted, but no transaction rows matched. Try switching the Bank Override or using Single Statement PDF Debugger.',
          rows: bulkRows,
          extractedAt: new Date().toISOString(),
        };
      }

      onProgress?.(100, `Extracted ${txRowsCount} rows from ${pdfRes.pageCount} page(s)`);
      return {
        ...nextItemBase,
        status: 'parsed',
        progressPct: 100,
        progressMessage: `Extracted ${txRowsCount} transactions (${pdfRes.pageCount} pages)`,
        errorMessage: undefined,
        warningMessage: pdfRes.warning,
        rows: bulkRows,
        extractedAt: new Date().toISOString(),
      };
    }

    // --- EXCEL / CSV ---
    onProgress?.(25, `Reading ${item.fileFormat.toUpperCase()} spreadsheet locally...`);
    const tabular =
      item.fileFormat === 'csv'
        ? await parseCsvFile(item.file)
        : await parseExcelFile(item.file);

    // Flatten preamble + headers + sample rows into lines for bank & account metadata detection
    const preambleLines = tabular.rawMatrix
      .slice(0, Math.min(tabular.rawMatrix.length, 45))
      .map((cells) => cells.filter(Boolean).join(' ').trim())
      .filter(Boolean);

    const preliminaryMeta = extractStatementMetadataFromLines({
      lines: preambleLines,
      fileName: item.fileName,
      fileFormat: item.fileFormat,
      detectedBankOverride: forcedBankCode,
    });

    const effectiveBankCode: BankCode =
      forcedBankCode || preliminaryMeta.detectedBank || 'GENERIC';

    onProgress?.(60, `Mapping columns for ${BANK_CATALOG[effectiveBankCode].bankName}...`);
    const mapping = inferColumnMapping(tabular.headers, effectiveBankCode);

    if (
      mapping.dateCol < 0 ||
      mapping.narrationCol < 0 ||
      (mapping.debitCol < 0 && mapping.creditCol < 0 && mapping.amountCol < 0)
    ) {
      return {
        ...item,
        status: 'error',
        progressPct: 100,
        progressMessage: 'Could not auto-detect columns',
        errorMessage:
          'Unable to detect Date, Description, and Amount/Debit/Credit columns automatically. Open this file in Single Statement mode to map columns manually.',
        metadata: preliminaryMeta,
        pageCount: 1,
        rows: [],
      };
    }

    const { rows: builtRows, diagnostics } = buildPreviewRowsFromTabularWithDiagnostics({
      rows: tabular.rows,
      mapping,
      accountId: tempAccountScope,
      existingHashes: emptyHashes,
      fileType: item.fileFormat,
      bankPreset: effectiveBankCode,
      printedOpeningBalance: preliminaryMeta.openingBalance,
      printedClosingBalance: preliminaryMeta.closingBalance,
    });

    const fullMeta = extractStatementMetadataFromLines({
      lines: preambleLines,
      fileName: item.fileName,
      fileFormat: item.fileFormat,
      parsedRows: builtRows,
      detectedBankOverride: forcedBankCode || preliminaryMeta.detectedBank,
      knownOpeningBalance: diagnostics.balanceReconciliation.openingBalance,
      knownClosingBalance: diagnostics.balanceReconciliation.closingBalance,
    });

    const match =
      item.accountMatchConfidence === 'manual'
        ? {
            matchedAccountId:
              item.targetAccountId !== 'auto_new' ? item.targetAccountId : undefined,
            confidence: 'none' as const,
            suggestedNewAccountName: item.newAccountName,
            suggestedMaskedNumber: item.newAccountMasked,
          }
        : matchDetectedAccount(fullMeta, existingAccounts);

    const nextTargetAccountId =
      item.accountMatchConfidence === 'manual'
        ? item.targetAccountId
        : match.matchedAccountId || 'auto_new';

    const nextItemBase: BulkStatementFileItem = {
      ...item,
      metadata: fullMeta,
      targetAccountId: nextTargetAccountId,
      accountMatchConfidence:
        item.accountMatchConfidence === 'manual' ? 'manual' : match.confidence,
      newAccountName:
        item.accountMatchConfidence === 'manual'
          ? item.newAccountName
          : match.suggestedNewAccountName,
      newAccountMasked:
        item.accountMatchConfidence === 'manual'
          ? item.newAccountMasked
          : match.suggestedMaskedNumber,
      pageCount: 1,
      diagnostics,
    };

    const accountLabel = resolveItemAccountLabel(nextItemBase, accountsById);
    const bulkRows: BulkPreviewRow[] = builtRows.map((rawRow, idx) => {
      const enriched = enrichRowWithRules(rawRow, liveRules);
      return {
        ...enriched,
        rowKey: `${item.statementId}::${enriched.tempId || idx}`,
        statementId: item.statementId,
        sourceFileName: item.fileName,
        bankCode: fullMeta.detectedBank,
        bankName: fullMeta.bankName,
        targetAccountLabel: accountLabel,
        duplicateStatus: 'none',
      };
    });

    const txRowsCount = bulkRows.filter((r) => !isNonTransactionRole(r.rowRole)).length;
    if (txRowsCount === 0) {
      return {
        ...nextItemBase,
        status: 'error',
        progressPct: 100,
        progressMessage: 'No valid rows extracted',
        errorMessage:
          'No transaction rows could be extracted from this spreadsheet. Open in Single Statement mode to verify header row and column mapping.',
        rows: [],
        extractedAt: new Date().toISOString(),
      };
    }

    onProgress?.(100, `Extracted ${txRowsCount} rows from ${item.fileFormat.toUpperCase()}`);
    return {
      ...nextItemBase,
      status: 'parsed',
      progressPct: 100,
      progressMessage: `Extracted ${txRowsCount} transactions`,
      errorMessage: undefined,
      warningMessage:
        diagnostics.balanceReconciliation.status === 'mismatch'
          ? `Balance reconciliation discrepancy of ₹${Math.abs(
              diagnostics.balanceReconciliation.discrepancy || 0
            ).toFixed(2)}`
          : undefined,
      rows: bulkRows,
      extractedAt: new Date().toISOString(),
    };
  } catch (err) {
    return {
      ...item,
      status: 'error',
      progressPct: 100,
      progressMessage: 'Extraction failed',
      errorMessage:
        err instanceof Error ? err.message : 'Unexpected error while parsing this file.',
      rows: [],
    };
  }
}

/**
 * Controlled concurrency worker pool so large multi-file batches process cleanly
 * without freezing the UI or exhausting browser memory.
 */
export async function processBulkFilesWithConcurrency(
  items: BulkStatementFileItem[],
  options: {
    existingAccounts: BankAccount[];
    liveRules: CategorizationRule[];
    pdfParserConfigs: PdfParserConfig[];
    concurrency?: number;
  },
  onItemUpdate: (updatedItem: BulkStatementFileItem) => void
): Promise<BulkStatementFileItem[]> {
  return runIsolatedBulkBatch(
    items,
    async (current) => {
      onItemUpdate({
        ...current,
        status: 'parsing',
        progressPct: 10,
        progressMessage: 'Starting local extraction...',
        errorMessage: undefined,
      });

      return processSingleStatementFile(current, options, (pct, msg) => {
        onItemUpdate({
          ...current,
          status: 'parsing',
          progressPct: pct,
          progressMessage: msg,
        });
      });
    },
    (current, err) => ({
      ...current,
      status: 'error',
      progressPct: 100,
      progressMessage: 'Extraction failed',
      errorMessage:
        err instanceof Error ? err.message : 'Unexpected error while parsing this file.',
      rows: [],
    }),
    {
      concurrency: options.concurrency ?? 2,
      yieldBetweenItems: true,
      onItemComplete: (processed) => onItemUpdate(processed),
    }
  );
}

/**
 * Re-runs 3-level duplicate detection across ALL active (non-excluded, parsed)
 * statements in the batch AND against previously imported DB transactions.
 * Preserves any explicit user checkbox overrides!
 */
export function applyThreeLevelDuplicateAnalysis(
  items: BulkStatementFileItem[],
  existingDbTxs: Transaction[],
  existingAccounts: BankAccount[]
): BulkStatementFileItem[] {
  const accountsById = new Map(existingAccounts.map((a) => [a.id, a]));
  const candidates: BulkDuplicateCandidate[] = [];

  for (const item of items) {
    if (item.status !== 'parsed') continue;
    const targetAccountKey = resolveItemTargetAccountKey(item);
    const resolvedAccountId =
      item.targetAccountId !== 'auto_new' ? item.targetAccountId : undefined;

    for (const row of item.rows) {
      candidates.push({
        rowKey: row.rowKey,
        statementId: item.statementId,
        fileName: item.fileName,
        targetAccountKey,
        resolvedAccountId,
        row,
      });
    }
  }

  const assessmentMap = analyzeBulkDuplicates(candidates, existingDbTxs);

  return items.map((item) => {
    if (item.status !== 'parsed') return item;
    const accountLabel = resolveItemAccountLabel(item, accountsById);

    const updatedRows = item.rows.map((row) => {
      const assess = assessmentMap.get(row.rowKey);
      if (!assess) return { ...row, targetAccountLabel: accountLabel };

      const isNonTx = isNonTransactionRole(row.rowRole);
      const isExactDup = assess.duplicateStatus === 'exact';
      const hasErrors = row.validationErrors.length > 0;

      // Never auto-delete uncertain duplicates! Keep uncertain duplicates visible & reviewable;
      // Exact duplicates default to unselected unless user explicitly overrode the checkbox.
      let nextSelected = row.selected;
      if (!row.userSelectionOverride) {
        nextSelected = !isNonTx && !hasErrors && !isExactDup;
      }

      return {
        ...row,
        bankCode: item.metadata.detectedBank,
        bankName: item.metadata.bankName,
        targetAccountLabel: accountLabel,
        dedupeHash: assess.dedupeHash || row.dedupeHash,
        isDuplicate: isExactDup,
        duplicateStatus: assess.duplicateStatus,
        duplicateScope: assess.duplicateScope,
        duplicateReason: assess.duplicateReason,
        matchedSourceLabel: assess.matchedSourceLabel,
        selected: nextSelected,
      };
    });

    return {
      ...item,
      rows: updatedRows,
    };
  });
}

/**
 * Commits all valid (or selected) statements from a bulk multi-bank batch
 * cleanly into IndexedDB while preserving account identity, source provenance,
 * categorization, beneficiary linking, financial classification, and internal transfer detection.
 */
export async function commitBulkImportBatch(params: {
  items: BulkStatementFileItem[];
  existingAccounts: BankAccount[];
  liveRules: CategorizationRule[];
  entities: Entity[];
  mode: 'all_valid' | 'selected_only';
}): Promise<BulkImportReport> {
  const { items, existingAccounts, liveRules, entities, mode } = params;

  // 1. Clear demo data cleanly if workspace still has demo records (never mixes demo + live)
  if (await hasDemoRecords()) {
    await clearDemoDataOnly();
  }

  const parsedActiveItems = items.filter((i) => i.status === 'parsed');
  const failedFiles = items.filter(
    (i) => i.status === 'error' || i.status === 'needs_password'
  ).length;
  const excludedFiles = items.filter((i) => i.status === 'excluded').length;

  const liveAccountsMap = new Map<string, BankAccount>(
    existingAccounts.filter((a) => !a.isDemo).map((a) => [a.id, a])
  );
  const createdGroupAccounts = new Map<string, BankAccount>();
  const newlyCreatedAccountIds = new Set<string>();
  const nonDemoEntities = entities.filter((e) => !e.isDemo);
  const existingHistoryTxs = await db.transactions.filter((t) => !t.isDemo).toArray();

  const nowIso = new Date().toISOString();
  const txsToInsert: Transaction[] = [];
  const batchesToInsert: Array<{
    id: string;
    fileName: string;
    fileType: SupportedStatementFormat;
    accountId: string;
    bankPreset: BankCode;
    totalRows: number;
    importedRows: number;
    duplicateRows: number;
    importedAt: string;
  }> = [];
  const ruleHitIncrements = new Map<string, number>();

  // Track per-account reconciliation metrics
  const accountStats = new Map<
    string,
    {
      account: BankAccount;
      statementsImported: number;
      transactionsImported: number;
      openingBalance?: number;
      statementClosingBalance?: number;
      reconciliationStatus: 'matched' | 'mismatch' | 'unavailable';
      discrepancy?: number;
    }
  >();

  let totalTransactionsExtracted = 0;
  let exactDuplicatesSkipped = 0;
  let uncertainDuplicatesCount = 0;
  let uncertainDuplicatesImported = 0;
  let transactionsRequiringReview = 0;
  let autoCategorizedCount = 0;

  for (const item of parsedActiveItems) {
    const txRows = item.rows.filter((r) => !isNonTransactionRole(r.rowRole));
    totalTransactionsExtracted += txRows.length;

    const rowsToCommit = txRows.filter((r) => {
      if (r.validationErrors.length > 0) return false;
      if (mode === 'all_valid') {
        // Include every valid non-exact-duplicate row (plus any explicitly user-selected exact duplicate)
        return r.duplicateStatus !== 'exact' || Boolean(r.userSelectionOverride && r.selected);
      }
      return r.selected;
    });

    const skippedExactForFile = txRows.filter(
      (r) => r.duplicateStatus === 'exact' && !rowsToCommit.includes(r)
    ).length;
    exactDuplicatesSkipped += skippedExactForFile;

    const uncertainForFile = txRows.filter((r) => r.duplicateStatus === 'uncertain');
    uncertainDuplicatesCount += uncertainForFile.length;
    uncertainDuplicatesImported += uncertainForFile.filter((r) =>
      rowsToCommit.includes(r)
    ).length;

    if (rowsToCommit.length === 0) continue;

    // Resolve or create destination BankAccount strictly per account identity
    let targetAccount: BankAccount | undefined;
    if (item.targetAccountId && item.targetAccountId !== 'auto_new') {
      targetAccount = liveAccountsMap.get(item.targetAccountId);
    }

    if (!targetAccount) {
      const groupKey = resolveItemTargetAccountKey(item);
      targetAccount = createdGroupAccounts.get(groupKey);
      if (!targetAccount) {
        const bankCode = item.metadata.detectedBank || 'GENERIC';
        const catalog = BANK_CATALOG[bankCode] || BANK_CATALOG.GENERIC;
        const created: BankAccount = {
          id: generateId('acc'),
          bankName: catalog.bankName,
          bankCode,
          customName:
            item.newAccountName.trim() || `${catalog.shortLabel} Savings Account`,
          accountNumberMasked:
            item.newAccountMasked.trim().toUpperCase() ||
            item.metadata.accountNumberMasked ||
            `XXXX${Math.floor(1000 + Math.random() * 9000)}`,
          accountType: 'savings',
          openingBalance: item.metadata.openingBalance ?? 0,
          color: catalog.color,
          isDemo: false,
          createdAt: nowIso,
        };
        await db.accounts.put(created);
        liveAccountsMap.set(created.id, created);
        createdGroupAccounts.set(groupKey, created);
        newlyCreatedAccountIds.add(created.id);
        targetAccount = created;
      }
    }

    const batchId = generateId('batch');
    let importedForFile = 0;
    const isDescendingStatement =
      item.diagnostics?.balanceReconciliation?.chronologicalOrder === 'descending';
    const baseCommitTimeMs = Date.now();

    for (let rowIdx = 0; rowIdx < rowsToCommit.length; rowIdx++) {
      const row = rowsToCommit[rowIdx];
      const chronologicalOffsetMs = isDescendingStatement
        ? rowsToCommit.length - 1 - rowIdx
        : rowIdx;
      const rowCreatedAt = new Date(baseCommitTimeMs + chronologicalOffsetMs).toISOString();
      const parsed = parseNarration(row.originalNarration);
      const resolvedConfidence: Transaction['categoryConfidence'] = row.categoryId
        ? row.categoryConfidence === 'manual'
          ? 'manual'
          : 'high'
        : row.suggestedCategoryId
          ? 'review'
          : 'uncategorized';

      const tx: Transaction = {
        id: generateId('tx'),
        accountId: targetAccount.id,
        bankName: targetAccount.bankName,
        date: row.date,
        originalNarration: row.originalNarration,
        description: row.description,
        normalizedNarration: parsed.normalizedNarration,
        beneficiary: row.beneficiary,
        upiId: row.upiId,
        referenceNo: row.referenceNo,
        debit: row.debit,
        credit: row.credit,
        balance: row.balance,
        transactionType: row.transactionType,
        categoryId: row.categoryId,
        suggestedCategoryId: row.suggestedCategoryId,
        suggestedRuleId: row.suggestedRuleId,
        categoryConfidence: resolvedConfidence,
        confidenceScore:
          resolvedConfidence === 'manual' ? 100 : row.confidenceScore,
        matchReason:
          resolvedConfidence === 'manual'
            ? 'Assigned during bulk import preview'
            : row.matchReason,
        isInternalTransfer: false,
        dedupeHash: row.dedupeHash,
        importBatchId: batchId,
        sourceFileName: item.fileName,
        statementId: item.statementId,
        isDemo: false,
        createdAt: rowCreatedAt,
      };

      // Link to consolidated beneficiary directory
      const matchedEntity = nonDemoEntities.find((ent) =>
        doesTransactionMatchEntity(tx, ent)
      );
      if (matchedEntity) {
        tx.entityId = matchedEntity.id;
        if (!tx.categoryId && matchedEntity.defaultCategoryId) {
          tx.categoryId = matchedEntity.defaultCategoryId;
          tx.categoryConfidence = 'high';
          tx.confidenceScore = 95;
          tx.matchReason = `Matched beneficiary "${matchedEntity.name}"`;
        }
      }

      // Apply financial classification conservatively (accounting ledger integrity + Phase 2 auto-classification)
      if (row.classificationEdited && row.classification) {
        tx.classification = row.classification;
        tx.classificationStatus = 'manual';
        tx.isInternalTransfer = row.classification === 'internal_transfer';
        tx.classificationReason = 'Assigned manually during bulk import preview';
      } else {
        const decision = classifyAndCategorizeTransaction(tx, {
          rules: liveRules,
          entities: nonDemoEntities,
          historyTxs: existingHistoryTxs,
        });
        tx.classification = decision.classification;
        tx.classificationStatus = decision.classificationStatus;
        tx.suggestedClassification = decision.suggestedClassification;
        tx.classificationReason = decision.reason;
        tx.isInternalTransfer = decision.classification === 'internal_transfer';

        if (tx.categoryConfidence !== 'manual') {
          if (decision.categoryId) {
            tx.categoryId = decision.categoryId;
            tx.categoryConfidence = 'high';
            tx.confidenceScore = decision.confidenceScore;
            tx.matchReason = decision.reason;
            tx.suggestedCategoryId = undefined;
          } else if (decision.suggestedCategoryId && !tx.categoryId) {
            tx.suggestedCategoryId = decision.suggestedCategoryId;
            tx.categoryConfidence = 'review';
            tx.confidenceScore = decision.confidenceScore;
            tx.matchReason = decision.reason;
          }
        }
        if (decision.matchedRuleId && !tx.suggestedRuleId) {
          tx.suggestedRuleId = decision.matchedRuleId;
        }
      }

      const effectiveRuleId = tx.suggestedRuleId || row.suggestedRuleId;
      if (
        effectiveRuleId &&
        (tx.categoryConfidence === 'high' ||
          tx.categoryConfidence === 'review' ||
          tx.classificationStatus === 'auto')
      ) {
        ruleHitIncrements.set(
          effectiveRuleId,
          (ruleHitIncrements.get(effectiveRuleId) || 0) + 1
        );
      }

      if (tx.categoryConfidence === 'high') autoCategorizedCount++;
      if (
        tx.categoryConfidence === 'review' ||
        tx.classificationStatus === 'review' ||
        tx.classification === 'unclassified' ||
        row.duplicateStatus === 'uncertain'
      ) {
        transactionsRequiringReview++;
      }

      txsToInsert.push(tx);
      importedForFile++;
    }

    batchesToInsert.push({
      id: batchId,
      fileName: item.fileName,
      fileType: item.fileFormat,
      accountId: targetAccount.id,
      bankPreset: item.metadata.detectedBank,
      totalRows: txRows.length,
      importedRows: importedForFile,
      duplicateRows: skippedExactForFile,
      importedAt: nowIso,
    });

    const prevAccStat = accountStats.get(targetAccount.id) || {
      account: targetAccount,
      statementsImported: 0,
      transactionsImported: 0,
      openingBalance: item.metadata.openingBalance,
      statementClosingBalance: item.metadata.closingBalance,
      reconciliationStatus:
        item.diagnostics?.balanceReconciliation.status || 'unavailable',
      discrepancy: item.diagnostics?.balanceReconciliation.discrepancy,
    };

    prevAccStat.statementsImported += 1;
    prevAccStat.transactionsImported += importedForFile;
    if (prevAccStat.openingBalance === undefined && item.metadata.openingBalance !== undefined) {
      prevAccStat.openingBalance = item.metadata.openingBalance;
    }
    if (item.metadata.closingBalance !== undefined) {
      prevAccStat.statementClosingBalance = item.metadata.closingBalance;
    }
    if (item.diagnostics?.balanceReconciliation.status === 'mismatch') {
      prevAccStat.reconciliationStatus = 'mismatch';
      prevAccStat.discrepancy = item.diagnostics.balanceReconciliation.discrepancy;
    } else if (
      prevAccStat.reconciliationStatus === 'unavailable' &&
      item.diagnostics?.balanceReconciliation.status === 'matched'
    ) {
      prevAccStat.reconciliationStatus = 'matched';
    }

    accountStats.set(targetAccount.id, prevAccStat);
  }

  // Persist everything atomically in IndexedDB
  await db.transaction('rw', [db.transactions, db.importBatches, db.rules], async () => {
    if (txsToInsert.length > 0) {
      await db.transactions.bulkPut(txsToInsert);
    }
    if (batchesToInsert.length > 0) {
      await db.importBatches.bulkPut(batchesToInsert);
    }
    for (const [ruleId, inc] of ruleHitIncrements.entries()) {
      const existingRule = await db.rules.get(ruleId);
      if (existingRule) {
        await db.rules.update(ruleId, { hitCount: (existingRule.hitCount || 0) + inc });
      }
    }
  });

  await setAppMode('live');

  // Run cross-account internal transfer detection across newly imported statements
  const transferRes = await detectInternalTransfers();

  // Clear local progress snapshot now that the batch is committed
  clearBulkBatchSnapshot();

  const totalPagesProcessed = parsedActiveItems.reduce(
    (sum, i) => sum + Math.max(i.pageCount || 0, 1),
    0
  );

  const accountReconciliations: AccountReconciliationSummary[] = Array.from(
    accountStats.values()
  ).map((st) => ({
    accountId: st.account.id,
    accountName: st.account.customName,
    bankName: st.account.bankName,
    accountNumberMasked: st.account.accountNumberMasked,
    isNewlyCreated: newlyCreatedAccountIds.has(st.account.id),
    statementsImported: st.statementsImported,
    transactionsImported: st.transactionsImported,
    openingBalance: st.openingBalance,
    statementClosingBalance: st.statementClosingBalance,
    reconciliationStatus: st.reconciliationStatus,
    discrepancy: st.discrepancy,
  }));

  return {
    completedAt: nowIso,
    totalFilesUploaded: items.length,
    successfullyProcessedFiles: parsedActiveItems.length,
    failedFiles,
    excludedFiles,
    totalPagesProcessed,
    totalTransactionsExtracted,
    totalTransactionsImported: txsToInsert.length,
    exactDuplicatesSkipped,
    uncertainDuplicatesCount,
    uncertainDuplicatesImported,
    transactionsRequiringReview,
    autoCategorizedCount,
    internalTransfersDetected: transferRes.newSuggestions,
    accountReconciliations,
  };
}
