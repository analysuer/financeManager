export type NavPage =
  | 'dashboard'
  | 'transactions'
  | 'loans'
  | 'loans_emis'
  | 'investments'
  | 'import'
  | 'accounts'
  | 'categories'
  | 'people'
  | 'transfers'
  | 'money_flow'
  | 'analytics'
  | 'settings';

export type FundAllocationMethod = 'fifo' | 'proportional';

export type DateRangePreset =
  | 'this_month'
  | 'last_month'
  | '3_months'
  | '6_months'
  | 'this_year'
  | 'all_time'
  | 'custom';

export type BankCode =
  | 'HDFC'
  | 'SBI'
  | 'ICICI'
  | 'AXIS'
  | 'KOTAK'
  | 'PNB'
  | 'SLICE'
  | 'BOI'
  | 'GENERIC';

export type AccountType = 'savings' | 'current' | 'credit' | 'other';

export interface BankAccount {
  id: string;
  bankName: string;
  bankCode: BankCode;
  customName: string;
  accountNumberMasked: string;
  accountType: AccountType;
  openingBalance: number;
  color: string;
  isDemo: boolean;
  createdAt: string;
}

export type TransactionType =
  | 'UPI'
  | 'NEFT'
  | 'IMPS'
  | 'RTGS'
  | 'CARD'
  | 'ATM'
  | 'AUTO_DEBIT'
  | 'CHEQUE'
  | 'CASH'
  | 'INTEREST'
  | 'CHARGES'
  | 'OTHER';

export type CategoryConfidence = 'manual' | 'high' | 'review' | 'uncategorized';

export type FinancialClassification =
  | 'capital_introduced'
  | 'family_contribution'
  | 'internal_transfer'
  | 'cash_withdrawal'
  | 'money_lent'
  | 'loan_principal_recovered'
  | 'loan_interest_received'
  | 'actual_income'
  | 'actual_expense'
  | 'credit_card_bill_payment'
  | 'credit_card_emi'
  | 'money_borrowed'
  | 'personal_loan_emi'
  | 'loan_principal_repaid'
  | 'investment'
  | 'investment_redemption'
  | 'bank_charges'
  | 'unclassified';

export type ClassificationStatus = 'manual' | 'auto' | 'review';

export interface Transaction {
  id: string;
  accountId: string;
  bankName: string;
  date: string; // YYYY-MM-DD
  valueDate?: string;
  originalNarration: string; // Immutable original text from imported statement
  description: string; // User-editable display description
  normalizedNarration: string;
  beneficiary: string;
  upiId?: string;
  referenceNo?: string;
  entityId?: string;
  debit: number;
  credit: number;
  balance?: number;
  transactionType: TransactionType;
  classification?: FinancialClassification;
  classificationStatus?: ClassificationStatus;
  suggestedClassification?: FinancialClassification;
  classificationReason?: string;
  loanId?: string;
  loanRepaymentPrincipal?: number;
  loanRepaymentInterest?: number;
  categoryId?: string;
  subcategory?: string;
  categoryConfidence: CategoryConfidence;
  confidenceScore?: number; // 0-100 calibrated match confidence
  matchReason?: string;
  suggestedCategoryId?: string;
  suggestedRuleId?: string;
  isInternalTransfer: boolean;
  transferPairId?: string;
  notes?: string;
  dedupeHash: string;
  importBatchId?: string;
  sourceFileName?: string;
  statementId?: string;
  isDemo: boolean;
  createdAt: string;
}

export type LoanStatus = 'active' | 'partially_repaid' | 'settled' | 'written_off';

export interface LoanRecord {
  id: string;
  borrowerName: string;
  entityId?: string;
  principalAmount: number;
  dateLent: string; // YYYY-MM-DD
  sourceAccountId?: string;
  sourceBankName?: string;
  disbursementTxId?: string;
  referenceNo?: string;
  interestRatePct?: number;
  status: LoanStatus;
  notes?: string;
  isDemo: boolean;
  createdAt: string;
  updatedAt?: string;
}

export interface LoanRepayment {
  id: string;
  loanId: string;
  transactionId?: string;
  date: string; // YYYY-MM-DD
  principalAmount: number;
  interestAmount: number;
  accountId?: string;
  referenceNo?: string;
  notes?: string;
  isDemo: boolean;
  createdAt: string;
}

export interface Category {
  id: string;
  name: string;
  subcategories: string[];
  type: 'expense' | 'income' | 'transfer' | 'both';
  color: string;
  isDefault: boolean;
}

export type RuleMatchField =
  | 'beneficiary'
  | 'upiId'
  | 'normalizedNarration'
  | 'referenceNo'
  | 'any';

export type RuleMatchType = 'exact' | 'contains' | 'startsWith' | 'regex';

export interface CategorizationRule {
  id: string;
  name: string;
  matchField: RuleMatchField;
  matchType: RuleMatchType;
  pattern: string;
  transactionDirection: 'all' | 'debit' | 'credit';
  classification?: FinancialClassification;
  categoryId: string;
  subcategory?: string;
  confidence: 'high' | 'review';
  isPersonRule: boolean;
  enabled: boolean;
  hitCount: number;
  createdAt: string;
}

export interface Entity {
  id: string;
  name: string;
  entityType: 'person' | 'merchant' | 'institution';
  aliases: string[];
  upiIds: string[];
  accountIdentifiers?: string[];
  groupId?: string;
  defaultCategoryId?: string;
  notes?: string;
  isDemo: boolean;
  createdAt: string;
  updatedAt?: string;
}

export type ContactGroupType = 'family' | 'household' | 'business' | 'custom';

export interface ContactGroup {
  id: string;
  name: string;
  groupType: ContactGroupType;
  notes?: string;
  isDemo: boolean;
  createdAt: string;
  updatedAt?: string;
}

export interface EntityMergeRecord {
  id: string;
  targetEntityId: string;
  targetNameBefore: string;
  targetNameAfter: string;
  createdNewTarget: boolean;
  previousTargetSnapshot?: Entity;
  removedSourceEntities: Entity[];
  mergedUnlinkedLabels: string[];
  addedAliases: string[];
  addedUpiIds: string[];
  addedAccountIdentifiers: string[];
  affectedTransactions: Array<{ txId: string; previousEntityId?: string }>;
  mergedAt: string;
  undoneAt?: string;
  isDemo: boolean;
}

export interface TransferSuggestion {
  id: string;
  debitTxId: string;
  creditTxId: string;
  amount: number;
  dateDiffDays: number;
  matchScore: number;
  matchReasons: string[];
  status: 'pending' | 'confirmed' | 'rejected';
  createdAt: string;
}

export interface ImportBatch {
  id: string;
  fileName: string;
  fileType: 'pdf' | 'xlsx' | 'xls' | 'csv';
  accountId: string;
  bankPreset: BankCode;
  totalRows: number;
  importedRows: number;
  duplicateRows: number;
  importedAt: string;
}

export interface AppMetaRecord {
  key: string;
  value: unknown;
}

export interface TransactionFilterState {
  accountId: string; // 'all' or account id
  bankName: string; // 'all' or bankName
  direction: 'all' | 'debit' | 'credit';
  categoryId: string; // 'all' | 'uncategorized' | 'review' | categoryId
  classification?: string; // 'all' | 'review_classification' | FinancialClassification
  search: string;
  entityId: string; // 'all' or entityId
  groupId?: string; // 'all' or ContactGroup id
  dateFrom: string;
  dateTo: string;
  minAmount: string;
  maxAmount: string;
  amountRangeId?: string; // 'all' | 'unassigned' | AmountRangeDefinition.id
  includeInternalTransfers: boolean;
  transactionType: string; // 'all' or TransactionType
}

export type SupportedCurrencyCode = 'INR' | 'USD' | 'EUR' | 'GBP' | 'AED' | 'SGD';

export interface AmountRangeDefinition {
  id: string;
  name: string;
  minAmount: number; // Inclusive lower bound (>= 0)
  maxAmount: number | null; // Inclusive upper bound, or null for unlimited ("onwards")
  color: string;
  currencyCode?: SupportedCurrencyCode;
}

export interface AmountSegmentationConfig {
  currencyCode: SupportedCurrencyCode;
  ranges: AmountRangeDefinition[];
  updatedAt: string;
}

export interface AmountRangeValidationIssue {
  severity: 'error' | 'warning';
  code:
    | 'empty_ranges'
    | 'empty_name'
    | 'duplicate_name'
    | 'negative_min'
    | 'max_below_min'
    | 'multiple_unlimited'
    | 'unlimited_not_highest'
    | 'overlap'
    | 'gap'
    | 'min_above_zero';
  message: string;
  rangeIds?: string[];
  gapStart?: number;
  gapEnd?: number;
}

export interface AmountRangeValidationResult {
  isValid: boolean; // True when there are zero blocking errors (warnings allowed)
  errors: AmountRangeValidationIssue[];
  warnings: AmountRangeValidationIssue[];
}

export type ParsedRowRole =
  | 'transaction'
  | 'opening_balance'
  | 'closing_balance'
  | 'carried_forward'
  | 'excluded_header_footer';

export interface RowReconciliationResult {
  status: 'matched' | 'mismatch' | 'opening_anchor' | 'unavailable';
  previousBalance?: number;
  expectedBalance?: number;
  actualBalance?: number;
  delta?: number;
  swapFixesBalance?: boolean;
}

export interface PdfColumnPositions {
  dateX?: number;
  descX?: number;
  refX?: number;
  debitX?: number;
  creditX?: number;
  amountX?: number;
  balanceX?: number;
}

export interface PdfColumnRange {
  xMin: number;
  xMax: number;
  label?: string;
}

export interface PdfVisualColumnCluster {
  index: number;
  xMin: number;
  xMax: number;
  xCenter: number;
  sampleValues: string[];
  headerGuess?: string;
  itemCount: number;
}

export interface PdfParserConfig {
  id: string;
  name: string;
  bankCode: BankCode;
  headerMatchKeywords?: string[];
  columns: {
    date?: PdfColumnRange;
    description?: PdfColumnRange;
    reference?: PdfColumnRange;
    debit?: PdfColumnRange;
    credit?: PdfColumnRange;
    amount?: PdfColumnRange;
    drCr?: PdfColumnRange;
    balance?: PdfColumnRange;
  };
  invertDebitCredit?: boolean;
  skipPatterns?: string[];
  createdAt: string;
  updatedAt: string;
}

export interface PdfFieldBoundingBox {
  pageNum: number;
  x: number;
  y: number;
  width: number;
  height: number;
  text: string;
}

export interface PdfRowFieldBoxes {
  date?: PdfFieldBoundingBox;
  narration?: PdfFieldBoundingBox[];
  reference?: PdfFieldBoundingBox;
  debit?: PdfFieldBoundingBox;
  credit?: PdfFieldBoundingBox;
  balance?: PdfFieldBoundingBox;
}

export type FieldConfidenceLevel = 'high' | 'medium' | 'low' | 'missing';

export interface ExtractionFieldConfidence {
  date: FieldConfidenceLevel;
  description: FieldConfidenceLevel;
  debit: FieldConfidenceLevel;
  credit: FieldConfidenceLevel;
  balance: FieldConfidenceLevel;
  reasons?: Partial<Record<'date' | 'description' | 'debit' | 'credit' | 'balance', string>>;
}

export interface ParsedRowPreview {
  tempId: string;
  date: string;
  valueDate?: string;
  originalNarration: string;
  description: string;
  beneficiary: string;
  upiId?: string;
  referenceNo?: string;
  debit: number;
  credit: number;
  balance?: number;
  transactionType: TransactionType;
  classification?: FinancialClassification;
  classificationEdited?: boolean;
  dedupeHash: string;
  isDuplicate: boolean;
  selected: boolean;
  userConfirmed?: boolean;
  validationErrors: string[];
  categoryId?: string;
  suggestedCategoryId?: string;
  suggestedRuleId?: string;
  categoryConfidence: CategoryConfidence;
  confidenceScore?: number;
  matchReason?: string;
  pageNum?: number;
  rawRowText?: string;
  ocrConfidence?: number;
  isUncertainOcr?: boolean;
  rowRole?: ParsedRowRole;
  needsManualReview?: boolean;
  reviewReason?: string;
  extractionConfidence?: number;
  fieldConfidence?: ExtractionFieldConfidence;
  fieldBoxes?: PdfRowFieldBoxes;
  parserStrategy?: string;
  columnPositions?: PdfColumnPositions;
  reconciliation?: RowReconciliationResult;
}

export interface UnrecognizedRow {
  pageNum?: number;
  rowIndex: number;
  rawText: string;
  reason: string;
}

export type SkippedRowCategory =
  | 'header'
  | 'footer_metadata'
  | 'opening_balance'
  | 'closing_balance'
  | 'available_balance'
  | 'carried_forward'
  | 'summary'
  | 'separator'
  | 'custom_skip';

export interface SkippedRowDetail {
  pageNum?: number;
  rowIndex: number;
  rawText: string;
  category: SkippedRowCategory;
  reason: string;
}

export interface BalanceReconciliation {
  status: 'matched' | 'mismatch' | 'unavailable';
  openingBalance?: number;
  closingBalance?: number;
  expectedClosingBalance?: number;
  openingBalanceSource?: 'printed' | 'inferred' | 'row_marked';
  closingBalanceSource?: 'printed' | 'last_row';
  totalDebits: number;
  totalCredits: number;
  discrepancy?: number;
  rowLevelMismatches: number;
  chronologicalOrder: 'ascending' | 'descending' | 'unknown';
}

export interface ExtractionDiagnostics {
  fileType: 'pdf' | 'csv' | 'xlsx' | 'xls';
  detectedBank: BankCode;
  strategyUsed: string;
  statementFormat?: string;
  bankDetectionConfidence?: 'high' | 'medium' | 'low';
  bankDetectionReason?: string;
  strategyMismatchWarning?: string;
  extractionMethod?: 'digital_text' | 'hybrid_ocr' | 'ocr' | 'tabular';
  totalPages: number;
  pagesProcessed: number;
  rawLinesExtracted: number;
  totalRowsDetected: number;
  successfullyParsed: number;
  validCount: number;
  invalidCount: number;
  uncertainRowCount?: number;
  skippedRows: number;
  skippedRowDetails?: SkippedRowDetail[];
  skippedReasonCounts?: Record<string, number>;
  duplicateCount: number;
  parsingConfidence?: number;
  ocrPagesProcessed?: number;
  ocrAverageConfidence?: number;
  ocrStatus?: 'not_needed' | 'recommended' | 'succeeded' | 'blank_output' | 'failed';
  ocrFallbackError?: string;
  parsingErrors: string[];
  unrecognizedRows: UnrecognizedRow[];
  balanceReconciliation: BalanceReconciliation;
}

export interface BankLensBackup {
  app: 'BankLens';
  version: number;
  exportedAt: string;
  mode: 'demo' | 'live';
  data: {
    accounts: BankAccount[];
    transactions: Transaction[];
    categories: Category[];
    rules: CategorizationRule[];
    entities: Entity[];
    contactGroups?: ContactGroup[];
    entityMergeHistory?: EntityMergeRecord[];
    loans?: LoanRecord[];
    loanRepayments?: LoanRepayment[];
    pdfParserConfigs?: PdfParserConfig[];
    amountSegmentationConfig?: AmountSegmentationConfig;
    transferSuggestions: TransferSuggestion[];
    importBatches: ImportBatch[];
  };
}
