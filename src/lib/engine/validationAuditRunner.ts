import type {
  BankAccount,
  CategorizationRule,
  Entity,
  PdfParserConfig,
  Transaction,
} from '../../types/finance';
import {
  applyThreeLevelDuplicateAnalysis,
  createBulkFileItem,
  processSingleStatementFile,
  type BulkStatementFileItem,
} from '../parser/bulkImportEngine';
import {
  validateParsedStatementPreview,
  type LocalStatementValidationReport,
} from './validationAuditEngine';

/**
 * Browser dry-run validator: parses one or more real local PDF, CSV, or Excel bank statements
 * using the existing production parser (`processSingleStatementFile`) + 3-level duplicate check
 * WITHOUT modifying IndexedDB or altering existing accounts/transactions.
 */
export async function validateLocalStatementFiles(params: {
  files: File[];
  existingAccounts: BankAccount[];
  existingTransactions: Transaction[];
  rules: CategorizationRule[];
  entities: Entity[];
  pdfParserConfigs: PdfParserConfig[];
  passwordsByFileName?: Record<string, string>;
  onFileProgress?: (fileName: string, pct: number, message: string) => void;
}): Promise<LocalStatementValidationReport[]> {
  const {
    files,
    existingAccounts,
    existingTransactions,
    rules,
    entities,
    pdfParserConfigs,
    passwordsByFileName = {},
    onFileProgress,
  } = params;

  const rawItems: BulkStatementFileItem[] = [];
  for (const file of files) {
    const draft = createBulkFileItem(file, existingAccounts);
    if (!draft) continue;
    if (passwordsByFileName[file.name]) {
      draft.password = passwordsByFileName[file.name];
    }
    const processed = await processSingleStatementFile(
      draft,
      {
        existingAccounts,
        liveRules: rules,
        pdfParserConfigs,
      },
      (pct, msg) => onFileProgress?.(file.name, pct, msg)
    );
    rawItems.push(processed);
  }

  // Run read-only 3-level duplicate analysis against live IndexedDB transactions
  const dedupedItems = applyThreeLevelDuplicateAnalysis(
    rawItems,
    existingTransactions,
    existingAccounts
  );

  const accountById = new Map(existingAccounts.map((a) => [a.id, a]));

  return dedupedItems.map((item) =>
    validateParsedStatementPreview({
      id: item.id,
      fileName: item.fileName,
      fileFormat: item.fileFormat,
      status: item.status,
      errorMessage: item.errorMessage,
      warningMessage: item.warningMessage,
      detectedBank: item.metadata.detectedBank,
      accountNumberMasked: item.metadata.accountNumberMasked,
      accountHolderName: item.metadata.accountHolderName,
      matchedAccount:
        item.targetAccountId !== 'auto_new'
          ? accountById.get(item.targetAccountId) || null
          : null,
      pageCount: item.pageCount,
      rows: item.rows,
      diagnostics: item.diagnostics,
      rules,
      entities,
      historyTxs: existingTransactions,
    })
  );
}
