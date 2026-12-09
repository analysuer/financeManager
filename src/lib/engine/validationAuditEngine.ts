import type {
  BankAccount,
  BankCode,
  CategorizationRule,
  Category,
  Entity,
  ExtractionDiagnostics,
  FinancialClassification,
  ImportBatch,
  LoanRecord,
  LoanRepayment,
  ParsedRowPreview,
  SkippedRowDetail,
  Transaction,
  UnrecognizedRow,
} from '../../types/finance';
import {
  computeAccountBalanceReconciliation,
  computeDeduplicatedInternalTransfers,
  computeFinancialLedgerMetrics,
  getClassificationLabel,
  getEffectiveClassification,
  getTransactionActualExpense,
  isInternalTransferTx,
  orderAccountTransactionsForReconciliation,
  type AccountBalanceReconciliation,
  type ReconciliationDuplicateCandidate,
  type ReconciliationMissingGap,
  type ReconciliationUnmatchedTx,
} from './accountingEngine';
import { classifyAndCategorizeTransaction } from './categorizationEngine';
import { doesTransactionMatchEntity } from './entityEngine';
import {
  computeExpenseAnalyticsReport,
  computeMonthlyFinancialSummaries,
  computeNetWorthSummary,
  getTransactionInterestCredit,
  isBankInterestCreditTx,
} from './financialIntelligenceEngine';
import { computeFundUtilization } from './fundUtilizationEngine';
import {
  BANK_CATALOG,
  type DuplicateStatus,
  type SupportedStatementFormat,
} from '../parser/bulkImportCore';
import { daysBetweenIso } from '../utils';

export type ValidationFileStatus =
  | 'queued'
  | 'parsing'
  | 'parsed'
  | 'needs_password'
  | 'error'
  | 'excluded';

export type PreviewRowForValidation = ParsedRowPreview & {
  duplicateStatus?: DuplicateStatus;
};

function roundMoney(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

// ---------------------------------------------------------------------------
// Types: 11-Category Financial Accuracy Matrix
// ---------------------------------------------------------------------------

export type FinancialAccuracyCategoryKey =
  | 'actual_personal_expenses'
  | 'family_contributions'
  | 'money_lent'
  | 'principal_recovered'
  | 'interest_received'
  | 'money_borrowed'
  | 'personal_loan_emi'
  | 'credit_card_bill_payments'
  | 'investments_and_redemptions'
  | 'internal_transfers'
  | 'bank_charges';

export interface FinancialAccuracyCategoryRow {
  key: FinancialAccuracyCategoryKey;
  label: string;
  classificationFilter: string;
  transactionCount: number;
  totalDebits: number;
  totalCredits: number;
  /** Exact contribution to the domain metric (e.g., Actual Personal Expenses, Net Investment Flow, Interest Earned) */
  metricAmount: number;
  /** Exact net impact on bank balances (+credits - debits across matching rows) */
  bankBalanceImpact: number;
  note: string;
}

export interface FinancialAccuracySummary {
  categories: FinancialAccuracyCategoryRow[];
  /** Additional classifications outside the 11 core focus rows (e.g., non-interest income, cash withdrawals, CC EMIs, principal repaid, other, unclassified) */
  additionalBuckets: {
    otherIncomeCount: number;
    otherIncomeAmount: number;
    cashWithdrawalCount: number;
    cashWithdrawalAmount: number;
    creditCardEmiCount: number;
    creditCardEmiAmount: number;
    loanPrincipalRepaidCount: number;
    loanPrincipalRepaidAmount: number;
    loanInterestPaidCount: number;
    loanInterestPaidAmount: number;
    otherClassifiedCount: number;
    otherClassifiedAmount: number;
    unclassifiedCount: number;
    unclassifiedDebits: number;
    unclassifiedCredits: number;
    reviewPendingCount: number;
  };
  totalTransactionsAudited: number;
  totalAccountedTransactions: number;
  bankBalanceConservationPassed: boolean;
  expectedTotalBankBalance: number;
  ledgerTotalBankBalance: number;
}

// ---------------------------------------------------------------------------
// Types: Cross-Engine Consistency Audit
// ---------------------------------------------------------------------------

export interface CrossEngineCheckResult {
  id: string;
  label: string;
  passed: boolean;
  leftLabel: string;
  leftValue: number;
  rightLabel: string;
  rightValue: number;
  difference: number;
  detail: string;
}

// ---------------------------------------------------------------------------
// Types: Possible Classification Errors & Missing Relationships
// ---------------------------------------------------------------------------

export type ClassificationAuditIssueKind =
  | 'direction_mismatch'
  | 'split_repayment_mismatch'
  | 'unpaired_internal_transfer'
  | 'potential_unlinked_internal_transfer'
  | 'unlinked_loan_transaction';

export interface ClassificationAuditIssue {
  id: string;
  kind: ClassificationAuditIssueKind;
  severity: 'error' | 'warning';
  accountId: string;
  txId: string;
  relatedTxId?: string;
  date: string;
  beneficiary: string;
  debit: number;
  credit: number;
  classification: FinancialClassification;
  title: string;
  explanation: string;
}

// ---------------------------------------------------------------------------
// Types: Per-Account Reconciliation Investigation
// ---------------------------------------------------------------------------

export interface AccountReconciliationInvestigation {
  accountId: string;
  bankName: string;
  customName: string;
  accountNumberMasked: string;
  status: AccountBalanceReconciliation['status'];
  openingBalance: number;
  totalCredits: number;
  totalDebits: number;
  expectedClosingBalance: number;
  printedClosingBalance: number | null;
  latestStatementDate: string | null;
  balanceDifference: number | null;
  /** Variance decomposition — NEVER alters records to force a match */
  openingBalanceDiscrepancy: number | null;
  missingGapsDelta: number;
  duplicatesDelta: number;
  remainingUnexplainedDifference: number | null;
  transactionCount: number;
  /** Sum of skipped rows recorded across import batches for this account (null if unavailable) */
  skippedRowsFromImports: number | null;
  unclassifiedCount: number;
  reviewCount: number;
  supportingTransactions: {
    firstAnchored?: { id: string; date: string; beneficiary: string; debit: number; credit: number; balance: number };
    lastAnchored?: { id: string; date: string; beneficiary: string; debit: number; credit: number; balance: number };
    recentCount: number;
  };
  possibleMissingTransactions: ReconciliationMissingGap[];
  potentialDuplicates: ReconciliationDuplicateCandidate[];
  unmatchedTransactions: ReconciliationUnmatchedTx[];
  unclassifiedTransactions: Array<{
    txId: string;
    date: string;
    beneficiary: string;
    debit: number;
    credit: number;
    classificationStatus: string;
    suggestedClassification?: FinancialClassification;
    reason?: string;
  }>;
  possibleClassificationErrors: ClassificationAuditIssue[];
}

export interface FullSystemAccuracyAudit {
  auditedAt: string;
  totalAccounts: number;
  totalTransactions: number;
  reconciledAccountCount: number;
  mismatchedAccountCount: number;
  unavailableBalanceAccountCount: number;
  totalUnclassifiedCount: number;
  totalReviewPendingCount: number;
  totalPotentialDuplicates: number;
  totalPossibleMissingGaps: number;
  totalClassificationIssues: number;
  consistencyChecks: CrossEngineCheckResult[];
  allConsistencyChecksPassed: boolean;
  financialAccuracy: FinancialAccuracySummary;
  accountInvestigations: AccountReconciliationInvestigation[];
  globalClassificationIssues: ClassificationAuditIssue[];
}

// ---------------------------------------------------------------------------
// Types: Local Real Statement Dry-Run Validation
// ---------------------------------------------------------------------------

export interface LocalStatementValidationReport {
  id: string;
  fileName: string;
  fileFormat: SupportedStatementFormat;
  status: ValidationFileStatus;
  errorMessage?: string;
  warningMessage?: string;
  detectedBank: BankCode;
  bankName: string;
  strategyUsed: string;
  statementFormat?: string;
  chronologicalOrder: 'ascending' | 'descending' | 'unknown';
  accountNumberMasked?: string;
  accountHolderName?: string;
  matchedAccountId: string | null;
  matchedAccountName: string;
  periodFrom: string | null;
  periodTo: string | null;
  pageCount: number;
  /** Strictly null when not printed/inferred — never fabricated */
  openingBalance: number | null;
  openingBalanceSource: 'printed' | 'inferred' | 'row_marked' | 'unavailable';
  totalCredits: number;
  totalDebits: number;
  expectedClosingBalance: number | null;
  /** Strictly null when not present in statement — never fabricated */
  printedClosingBalance: number | null;
  closingBalanceSource: 'printed' | 'last_row' | 'unavailable';
  balanceDifference: number | null;
  reconciliationStatus: 'matched' | 'mismatch' | 'unavailable';
  transactionCount: number;
  validTransactionCount: number;
  invalidRowCount: number;
  skippedRowsCount: number;
  unrecognizedRowsCount: number;
  duplicateCount: number;
  unclassifiedCount: number;
  reviewCount: number;
  rowLevelMismatchCount: number;
  skippedRowDetails: SkippedRowDetail[];
  unrecognizedRows: UnrecognizedRow[];
  rowMismatchSamples: Array<{
    date: string;
    beneficiary: string;
    debit: number;
    credit: number;
    previousBalance?: number;
    expectedBalance?: number;
    actualBalance?: number;
    delta?: number;
    swapFixesBalance?: boolean;
  }>;
  unclassifiedSamples: Array<{
    date: string;
    beneficiary: string;
    narration: string;
    debit: number;
    credit: number;
    suggestedClassification?: FinancialClassification;
    reason?: string;
  }>;
  financialPreview: FinancialAccuracySummary;
}

// ---------------------------------------------------------------------------
// Direction Validation Rules (Strictly Read-Only Audit)
// ---------------------------------------------------------------------------

const DEBIT_ONLY_CLASSIFICATIONS = new Set<FinancialClassification>([
  'actual_expense',
  'money_lent',
  'investment',
  'personal_loan_emi',
  'credit_card_bill_payment',
  'credit_card_emi',
  'bank_charges',
  'cash_withdrawal',
  'loan_principal_repaid',
]);

const CREDIT_ONLY_CLASSIFICATIONS = new Set<FinancialClassification>([
  'actual_income',
  'family_contribution',
  'loan_principal_recovered',
  'loan_interest_received',
  'money_borrowed',
  'investment_redemption',
]);

// ---------------------------------------------------------------------------
// 1. 11-Category Financial Accuracy Verification
// ---------------------------------------------------------------------------

export function computeFinancialAccuracyBreakdown(params: {
  accounts: BankAccount[];
  transactions: Transaction[];
  loans?: LoanRecord[];
  loanRepayments?: LoanRepayment[];
}): FinancialAccuracySummary {
  const { accounts, transactions, loans = [], loanRepayments = [] } = params;
  const ledger = computeFinancialLedgerMetrics({
    accounts,
    transactions,
    loans,
    loanRepayments,
  });
  const dedupTransfers = computeDeduplicatedInternalTransfers(transactions);

  // Buckets for all 11 focus categories
  const stats = {
    actual_personal_expenses: { count: 0, debits: 0, credits: 0, metric: 0 },
    family_contributions: { count: 0, debits: 0, credits: 0, metric: 0 },
    money_lent: { count: 0, debits: 0, credits: 0, metric: 0 },
    principal_recovered: { count: 0, debits: 0, credits: 0, metric: 0 },
    interest_received: { count: 0, debits: 0, credits: 0, metric: 0 },
    money_borrowed: { count: 0, debits: 0, credits: 0, metric: 0 },
    personal_loan_emi: { count: 0, debits: 0, credits: 0, metric: 0 },
    credit_card_bill_payments: { count: 0, debits: 0, credits: 0, metric: 0 },
    investments_and_redemptions: { count: 0, debits: 0, credits: 0, metric: 0 },
    internal_transfers: { count: 0, debits: 0, credits: 0, metric: 0 },
    bank_charges: { count: 0, debits: 0, credits: 0, metric: 0 },
  };

  const additional = {
    otherIncomeCount: 0,
    otherIncomeAmount: 0,
    cashWithdrawalCount: 0,
    cashWithdrawalAmount: 0,
    creditCardEmiCount: 0,
    creditCardEmiAmount: 0,
    loanPrincipalRepaidCount: 0,
    loanPrincipalRepaidAmount: 0,
    loanInterestPaidCount: 0,
    loanInterestPaidAmount: 0,
    otherClassifiedCount: 0,
    otherClassifiedAmount: 0,
    unclassifiedCount: 0,
    unclassifiedDebits: 0,
    unclassifiedCredits: 0,
    reviewPendingCount: 0,
  };

  let accountedTxCount = 0;
  let totalTxNetBankDelta = 0;

  for (const tx of transactions) {
    totalTxNetBankDelta += tx.credit - tx.debit;

    if (isInternalTransferTx(tx)) {
      stats.internal_transfers.count++;
      stats.internal_transfers.debits += tx.debit;
      stats.internal_transfers.credits += tx.credit;
      accountedTxCount++;
      continue;
    }

    const cls = getEffectiveClassification(tx);
    if (tx.classificationStatus === 'review') {
      additional.reviewPendingCount++;
    }

    // Check split loan repayment first (contributes to both principal recovered & interest received)
    if (tx.loanRepaymentPrincipal !== undefined || tx.loanRepaymentInterest !== undefined) {
      const pAmt = Math.max(0, roundMoney(tx.loanRepaymentPrincipal || 0));
      const iAmt = Math.max(0, roundMoney(tx.loanRepaymentInterest || 0));
      if (pAmt > 0) {
        stats.principal_recovered.count++;
        stats.principal_recovered.credits += pAmt;
        stats.principal_recovered.metric += pAmt;
      }
      if (iAmt > 0) {
        stats.interest_received.count++;
        stats.interest_received.credits += iAmt;
        stats.interest_received.metric += iAmt;
      }
      if (pAmt === 0 && iAmt === 0) {
        stats.principal_recovered.count++;
        stats.principal_recovered.credits += tx.credit;
        stats.principal_recovered.debits += tx.debit;
      }
      accountedTxCount++;
      continue;
    }

    switch (cls) {
      case 'actual_expense': {
        stats.actual_personal_expenses.count++;
        stats.actual_personal_expenses.debits += tx.debit;
        stats.actual_personal_expenses.credits += tx.credit;
        stats.actual_personal_expenses.metric += getTransactionActualExpense(tx);
        accountedTxCount++;
        break;
      }
      case 'bank_charges': {
        stats.bank_charges.count++;
        stats.bank_charges.debits += tx.debit;
        stats.bank_charges.credits += tx.credit;
        stats.bank_charges.metric += tx.debit;
        accountedTxCount++;
        break;
      }
      case 'family_contribution': {
        stats.family_contributions.count++;
        stats.family_contributions.debits += tx.debit;
        stats.family_contributions.credits += tx.credit;
        stats.family_contributions.metric += tx.credit;
        accountedTxCount++;
        break;
      }
      case 'money_lent': {
        stats.money_lent.count++;
        stats.money_lent.debits += tx.debit;
        stats.money_lent.credits += tx.credit;
        stats.money_lent.metric += tx.debit;
        accountedTxCount++;
        break;
      }
      case 'loan_principal_recovered': {
        stats.principal_recovered.count++;
        stats.principal_recovered.debits += tx.debit;
        stats.principal_recovered.credits += tx.credit;
        stats.principal_recovered.metric += tx.credit;
        accountedTxCount++;
        break;
      }
      case 'loan_interest_received': {
        stats.interest_received.count++;
        stats.interest_received.debits += tx.debit;
        stats.interest_received.credits += tx.credit;
        stats.interest_received.metric += tx.credit;
        accountedTxCount++;
        break;
      }
      case 'actual_income': {
        if (isBankInterestCreditTx(tx)) {
          const intInfo = getTransactionInterestCredit(tx);
          stats.interest_received.count++;
          stats.interest_received.debits += tx.debit;
          stats.interest_received.credits += tx.credit;
          stats.interest_received.metric += intInfo.totalInterest;
        } else {
          additional.otherIncomeCount++;
          additional.otherIncomeAmount += tx.credit;
        }
        accountedTxCount++;
        break;
      }
      case 'money_borrowed': {
        stats.money_borrowed.count++;
        stats.money_borrowed.debits += tx.debit;
        stats.money_borrowed.credits += tx.credit;
        stats.money_borrowed.metric += tx.credit;
        accountedTxCount++;
        break;
      }
      case 'personal_loan_emi': {
        stats.personal_loan_emi.count++;
        stats.personal_loan_emi.debits += tx.debit;
        stats.personal_loan_emi.credits += tx.credit;
        stats.personal_loan_emi.metric += tx.debit;
        accountedTxCount++;
        break;
      }
      case 'credit_card_bill_payment': {
        stats.credit_card_bill_payments.count++;
        stats.credit_card_bill_payments.debits += tx.debit;
        stats.credit_card_bill_payments.credits += tx.credit;
        stats.credit_card_bill_payments.metric += tx.debit;
        accountedTxCount++;
        break;
      }
      case 'investment':
      case 'investment_redemption': {
        stats.investments_and_redemptions.count++;
        stats.investments_and_redemptions.debits += tx.debit;
        stats.investments_and_redemptions.credits += tx.credit;
        stats.investments_and_redemptions.metric +=
          cls === 'investment' ? tx.debit : -tx.credit;
        accountedTxCount++;
        break;
      }
      case 'cash_withdrawal': {
        additional.cashWithdrawalCount++;
        additional.cashWithdrawalAmount += tx.debit;
        accountedTxCount++;
        break;
      }
      case 'credit_card_emi': {
        additional.creditCardEmiCount++;
        additional.creditCardEmiAmount += tx.debit;
        accountedTxCount++;
        break;
      }
      case 'loan_principal_repaid': {
        additional.loanPrincipalRepaidCount++;
        additional.loanPrincipalRepaidAmount += tx.debit;
        accountedTxCount++;
        break;
      }
      case 'capital_introduced': {
        additional.otherClassifiedCount++;
        additional.otherClassifiedAmount += tx.debit + tx.credit;
        accountedTxCount++;
        break;
      }
      case 'unclassified':
      default: {
        additional.unclassifiedCount++;
        additional.unclassifiedDebits += tx.debit;
        additional.unclassifiedCredits += tx.credit;
        accountedTxCount++;
        break;
      }
    }
  }

  stats.internal_transfers.metric = dedupTransfers.volume;

  const categories: FinancialAccuracyCategoryRow[] = [
    {
      key: 'actual_personal_expenses',
      label: 'Actual Personal Expenses',
      classificationFilter: 'actual_expense',
      transactionCount: stats.actual_personal_expenses.count,
      totalDebits: roundMoney(stats.actual_personal_expenses.debits),
      totalCredits: roundMoney(stats.actual_personal_expenses.credits),
      metricAmount: roundMoney(stats.actual_personal_expenses.metric),
      bankBalanceImpact: roundMoney(
        stats.actual_personal_expenses.credits - stats.actual_personal_expenses.debits
      ),
      note: 'Excludes internal transfers, money lent, investments, CC bills & loan repayments (bank charges verified separately below).',
    },
    {
      key: 'family_contributions',
      label: 'Family Contributions',
      classificationFilter: 'family_contribution',
      transactionCount: stats.family_contributions.count,
      totalDebits: roundMoney(stats.family_contributions.debits),
      totalCredits: roundMoney(stats.family_contributions.credits),
      metricAmount: roundMoney(stats.family_contributions.metric),
      bankBalanceImpact: roundMoney(
        stats.family_contributions.credits - stats.family_contributions.debits
      ),
      note: 'Tracked separately from earned income; increases available bank funds.',
    },
    {
      key: 'money_lent',
      label: 'Money Lent',
      classificationFilter: 'money_lent',
      transactionCount: stats.money_lent.count,
      totalDebits: roundMoney(stats.money_lent.debits),
      totalCredits: roundMoney(stats.money_lent.credits),
      metricAmount: roundMoney(stats.money_lent.metric),
      bankBalanceImpact: roundMoney(stats.money_lent.credits - stats.money_lent.debits),
      note: 'Converts bank cash into receivable asset; excluded from personal expenses.',
    },
    {
      key: 'principal_recovered',
      label: 'Principal Recovered',
      classificationFilter: 'loan_principal_recovered',
      transactionCount: stats.principal_recovered.count,
      totalDebits: roundMoney(stats.principal_recovered.debits),
      totalCredits: roundMoney(stats.principal_recovered.credits),
      metricAmount: roundMoney(stats.principal_recovered.metric),
      bankBalanceImpact: roundMoney(
        stats.principal_recovered.credits - stats.principal_recovered.debits
      ),
      note: 'Reduces outstanding receivables & restores bank balance; never counted as income.',
    },
    {
      key: 'interest_received',
      label: 'Interest Received (Loan + Bank)',
      classificationFilter: 'loan_interest_received',
      transactionCount: stats.interest_received.count,
      totalDebits: roundMoney(stats.interest_received.debits),
      totalCredits: roundMoney(stats.interest_received.credits),
      metricAmount: roundMoney(stats.interest_received.metric),
      bankBalanceImpact: roundMoney(
        stats.interest_received.credits - stats.interest_received.debits
      ),
      note: 'Combines loan interest received (including split repayments) and bank savings/FD interest.',
    },
    {
      key: 'money_borrowed',
      label: 'Money Borrowed',
      classificationFilter: 'money_borrowed',
      transactionCount: stats.money_borrowed.count,
      totalDebits: roundMoney(stats.money_borrowed.debits),
      totalCredits: roundMoney(stats.money_borrowed.credits),
      metricAmount: roundMoney(stats.money_borrowed.metric),
      bankBalanceImpact: roundMoney(
        stats.money_borrowed.credits - stats.money_borrowed.debits
      ),
      note: 'Recorded as liability inflow; increases bank balance & liabilities with neutral net worth impact.',
    },
    {
      key: 'personal_loan_emi',
      label: 'Personal Loan EMI',
      classificationFilter: 'personal_loan_emi',
      transactionCount: stats.personal_loan_emi.count,
      totalDebits: roundMoney(stats.personal_loan_emi.debits),
      totalCredits: roundMoney(stats.personal_loan_emi.credits),
      metricAmount: roundMoney(stats.personal_loan_emi.metric),
      bankBalanceImpact: roundMoney(
        stats.personal_loan_emi.credits - stats.personal_loan_emi.debits
      ),
      note: 'Tracked separately from lifestyle spending and reduces borrowing obligations where tracked.',
    },
    {
      key: 'credit_card_bill_payments',
      label: 'Credit Card Bill Payments',
      classificationFilter: 'credit_card_bill_payment',
      transactionCount: stats.credit_card_bill_payments.count,
      totalDebits: roundMoney(stats.credit_card_bill_payments.debits),
      totalCredits: roundMoney(stats.credit_card_bill_payments.credits),
      metricAmount: roundMoney(stats.credit_card_bill_payments.metric),
      bankBalanceImpact: roundMoney(
        stats.credit_card_bill_payments.credits - stats.credit_card_bill_payments.debits
      ),
      note: 'Single-counted as credit card settlement outflow; CC EMI lines excluded from expense total to avoid double counting.',
    },
    {
      key: 'investments_and_redemptions',
      label: 'Investments & Redemptions (Net Cost Basis)',
      classificationFilter: 'investment',
      transactionCount: stats.investments_and_redemptions.count,
      totalDebits: roundMoney(stats.investments_and_redemptions.debits),
      totalCredits: roundMoney(stats.investments_and_redemptions.credits),
      metricAmount: roundMoney(stats.investments_and_redemptions.metric),
      bankBalanceImpact: roundMoney(
        stats.investments_and_redemptions.credits - stats.investments_and_redemptions.debits
      ),
      note: `Invested ₹${roundMoney(stats.investments_and_redemptions.debits).toLocaleString('en-IN')} − Redeemed ₹${roundMoney(stats.investments_and_redemptions.credits).toLocaleString('en-IN')}. Asset reallocation, never expense/income.`,
    },
    {
      key: 'internal_transfers',
      label: 'Internal Transfers (Deduplicated)',
      classificationFilter: 'internal_transfer',
      transactionCount: stats.internal_transfers.count,
      totalDebits: roundMoney(stats.internal_transfers.debits),
      totalCredits: roundMoney(stats.internal_transfers.credits),
      metricAmount: roundMoney(stats.internal_transfers.metric),
      bankBalanceImpact: roundMoney(
        stats.internal_transfers.credits - stats.internal_transfers.debits
      ),
      note: `${dedupTransfers.transferCount} deduplicated transfer(s) across ${dedupTransfers.legCount} ledger leg(s). Excluded from income & expenses.`,
    },
    {
      key: 'bank_charges',
      label: 'Bank Charges',
      classificationFilter: 'bank_charges',
      transactionCount: stats.bank_charges.count,
      totalDebits: roundMoney(stats.bank_charges.debits),
      totalCredits: roundMoney(stats.bank_charges.credits),
      metricAmount: roundMoney(stats.bank_charges.metric),
      bankBalanceImpact: roundMoney(stats.bank_charges.credits - stats.bank_charges.debits),
      note: 'Included in total actual expenses and verified independently here.',
    },
  ];

  const totalOpeningBalances = roundMoney(
    accounts.reduce((s, a) => s + (Number(a.openingBalance) || 0), 0)
  );
  const expectedTotalBankBalance = roundMoney(totalOpeningBalances + totalTxNetBankDelta);
  const bankBalanceConservationPassed =
    Math.abs(expectedTotalBankBalance - ledger.totalBankBalances) <= 0.02;

  return {
    categories,
    additionalBuckets: {
      otherIncomeCount: additional.otherIncomeCount,
      otherIncomeAmount: roundMoney(additional.otherIncomeAmount),
      cashWithdrawalCount: additional.cashWithdrawalCount,
      cashWithdrawalAmount: roundMoney(additional.cashWithdrawalAmount),
      creditCardEmiCount: additional.creditCardEmiCount,
      creditCardEmiAmount: roundMoney(additional.creditCardEmiAmount),
      loanPrincipalRepaidCount: additional.loanPrincipalRepaidCount,
      loanPrincipalRepaidAmount: roundMoney(additional.loanPrincipalRepaidAmount),
      loanInterestPaidCount: additional.loanInterestPaidCount,
      loanInterestPaidAmount: roundMoney(additional.loanInterestPaidAmount),
      otherClassifiedCount: additional.otherClassifiedCount,
      otherClassifiedAmount: roundMoney(additional.otherClassifiedAmount),
      unclassifiedCount: additional.unclassifiedCount,
      unclassifiedDebits: roundMoney(additional.unclassifiedDebits),
      unclassifiedCredits: roundMoney(additional.unclassifiedCredits),
      reviewPendingCount: additional.reviewPendingCount,
    },
    totalTransactionsAudited: transactions.length,
    totalAccountedTransactions: accountedTxCount,
    bankBalanceConservationPassed,
    expectedTotalBankBalance,
    ledgerTotalBankBalance: ledger.totalBankBalances,
  };
}

// ---------------------------------------------------------------------------
// 2. Classification Errors & Missing Transaction Relationships Audit
// ---------------------------------------------------------------------------

export function detectClassificationAndRelationshipIssues(params: {
  accounts: BankAccount[];
  transactions: Transaction[];
  loans?: LoanRecord[];
}): ClassificationAuditIssue[] {
  const { accounts, transactions, loans = [] } = params;
  const issues: ClassificationAuditIssue[] = [];
  const accountIdSet = new Set(accounts.map((a) => a.id));
  const loanIdSet = new Set(loans.map((l) => l.id));
  const txById = new Map(transactions.map((t) => [t.id, t]));

  const transferPairCounts = new Map<string, number>();
  for (const t of transactions) {
    if (isInternalTransferTx(t) && t.transferPairId) {
      transferPairCounts.set(t.transferPairId, (transferPairCounts.get(t.transferPairId) || 0) + 1);
    }
  }

  // 1. Per-transaction direction mismatch, split repayment mismatch, unpaired internal transfers, unlinked loans
  for (const tx of transactions) {
    const cls = getEffectiveClassification(tx);

    // Direction mismatch: debit-only classification assigned to a pure credit row
    if (DEBIT_ONLY_CLASSIFICATIONS.has(cls) && tx.debit <= 0 && tx.credit > 0) {
      issues.push({
        id: `dir_cr_${tx.id}`,
        kind: 'direction_mismatch',
        severity: 'error',
        accountId: tx.accountId,
        txId: tx.id,
        date: tx.date,
        beneficiary: tx.beneficiary,
        debit: tx.debit,
        credit: tx.credit,
        classification: cls,
        title: `Credit transaction classified as "${getClassificationLabel(cls)}"`,
        explanation: `₹${tx.credit.toLocaleString('en-IN')} is an incoming credit, but "${getClassificationLabel(cls)}" expects a debit outflow — so this row adds ₹0 to that metric while increasing bank balance.`,
      });
    }

    // Direction mismatch: credit-only classification assigned to a pure debit row
    if (CREDIT_ONLY_CLASSIFICATIONS.has(cls) && tx.credit <= 0 && tx.debit > 0) {
      issues.push({
        id: `dir_dr_${tx.id}`,
        kind: 'direction_mismatch',
        severity: 'error',
        accountId: tx.accountId,
        txId: tx.id,
        date: tx.date,
        beneficiary: tx.beneficiary,
        debit: tx.debit,
        credit: tx.credit,
        classification: cls,
        title: `Debit transaction classified as "${getClassificationLabel(cls)}"`,
        explanation: `₹${tx.debit.toLocaleString('en-IN')} is an outgoing debit, but "${getClassificationLabel(cls)}" expects an incoming credit — so this row adds ₹0 to that metric while reducing bank balance.`,
      });
    }

    // Split repayment sum mismatch
    if (tx.loanRepaymentPrincipal !== undefined || tx.loanRepaymentInterest !== undefined) {
      const splitSum = roundMoney(
        (tx.loanRepaymentPrincipal || 0) + (tx.loanRepaymentInterest || 0)
      );
      const diff = roundMoney(tx.credit - splitSum);
      if (Math.abs(diff) > 0.01) {
        issues.push({
          id: `split_${tx.id}`,
          kind: 'split_repayment_mismatch',
          severity: 'error',
          accountId: tx.accountId,
          txId: tx.id,
          date: tx.date,
          beneficiary: tx.beneficiary,
          debit: tx.debit,
          credit: tx.credit,
          classification: cls,
          title: 'Split principal + interest does not match transaction credit',
          explanation: `Principal (₹${(tx.loanRepaymentPrincipal || 0).toLocaleString('en-IN')}) + Interest (₹${(tx.loanRepaymentInterest || 0).toLocaleString('en-IN')}) = ₹${splitSum.toLocaleString('en-IN')}, but bank credit is ₹${tx.credit.toLocaleString('en-IN')} (difference ₹${Math.abs(diff).toLocaleString('en-IN')}).`,
        });
      }
    }

    // Unpaired internal transfer leg (supports both shared pair group IDs and direct partner tx IDs)
    if (isInternalTransferTx(tx)) {
      const hasDirectPartner = Boolean(tx.transferPairId && txById.has(tx.transferPairId));
      const hasSharedGroup = Boolean(
        tx.transferPairId && (transferPairCounts.get(tx.transferPairId) || 0) >= 2
      );
      if (!hasDirectPartner && !hasSharedGroup) {
        issues.push({
          id: `unpaired_tr_${tx.id}`,
          kind: 'unpaired_internal_transfer',
          severity: 'warning',
          accountId: tx.accountId,
          txId: tx.id,
          date: tx.date,
          beneficiary: tx.beneficiary,
          debit: tx.debit,
          credit: tx.credit,
          classification: 'internal_transfer',
          title: 'Internal transfer has no linked counterpart transaction',
          explanation:
            accounts.length > 1
              ? 'This row is marked as an Internal Transfer, but its opposite-account leg was not found or linked. Check if the counterpart bank statement is missing.'
              : 'This row is marked as an Internal Transfer, but only one bank account is currently imported.',
        });
      }
    }

    // Unlinked lending/recovery transaction when loans module has active loans or tx has dangling loanId
    if (
      (cls === 'money_lent' ||
        cls === 'loan_principal_recovered' ||
        cls === 'loan_interest_received') &&
      tx.loanId &&
      !loanIdSet.has(tx.loanId)
    ) {
      issues.push({
        id: `dangling_loan_${tx.id}`,
        kind: 'unlinked_loan_transaction',
        severity: 'warning',
        accountId: tx.accountId,
        txId: tx.id,
        date: tx.date,
        beneficiary: tx.beneficiary,
        debit: tx.debit,
        credit: tx.credit,
        classification: cls,
        title: 'Transaction references a missing Loan Record',
        explanation: `Linked loan ID "${tx.loanId}" was not found in the Loans register.`,
      });
    }
  }

  // 2. Detect potential unlinked internal transfers across different own accounts
  // (exact same amount, opposite direction, within 3 days, neither marked internal_transfer)
  if (accounts.length >= 2) {
    const candidateDebits = transactions.filter(
      (t) =>
        accountIdSet.has(t.accountId) &&
        !isInternalTransferTx(t) &&
        t.debit > 0 &&
        t.credit === 0
    );
    const candidateCredits = transactions.filter(
      (t) =>
        accountIdSet.has(t.accountId) &&
        !isInternalTransferTx(t) &&
        t.credit > 0 &&
        t.debit === 0
    );
    const matchedCreditIds = new Set<string>();

    for (const dr of candidateDebits) {
      const matchCr = candidateCredits.find(
        (cr) =>
          !matchedCreditIds.has(cr.id) &&
          cr.accountId !== dr.accountId &&
          Math.abs(cr.credit - dr.debit) <= 0.01 &&
          daysBetweenIso(dr.date, cr.date) <= 3
      );
      if (matchCr) {
        matchedCreditIds.add(matchCr.id);
        const drCls = getEffectiveClassification(dr);
        const crCls = getEffectiveClassification(matchCr);
        // Only flag when at least one side is unclassified or could distort income/expenses
        if (
          drCls === 'unclassified' ||
          crCls === 'unclassified' ||
          drCls === 'actual_expense' ||
          crCls === 'actual_income'
        ) {
          issues.push({
            id: `unlinked_tr_${dr.id}_${matchCr.id}`,
            kind: 'potential_unlinked_internal_transfer',
            severity: 'warning',
            accountId: dr.accountId,
            txId: dr.id,
            relatedTxId: matchCr.id,
            date: dr.date,
            beneficiary: dr.beneficiary,
            debit: dr.debit,
            credit: 0,
            classification: drCls,
            title: 'Possible unlinked self-transfer across your own accounts',
            explanation: `Debit of ₹${dr.debit.toLocaleString('en-IN')} on ${dr.date} (${dr.bankName}) matches credit of ₹${matchCr.credit.toLocaleString('en-IN')} on ${matchCr.date} (${matchCr.bankName}), but neither is linked as an Internal Transfer.`,
          });
        }
      }
    }
  }

  return issues;
}

// ---------------------------------------------------------------------------
// 3. Cross-Engine Consistency Audit
// ---------------------------------------------------------------------------

export function computeCrossEngineConsistencyChecks(params: {
  accounts: BankAccount[];
  transactions: Transaction[];
  categories?: Category[];
  entities?: Entity[];
  loans?: LoanRecord[];
  loanRepayments?: LoanRepayment[];
}): CrossEngineCheckResult[] {
  const {
    accounts,
    transactions,
    categories = [],
    entities = [],
    loans = [],
    loanRepayments = [],
  } = params;

  const ledger = computeFinancialLedgerMetrics({
    accounts,
    transactions,
    loans,
    loanRepayments,
  });

  const fundAnalysis = computeFundUtilization({
    accounts,
    transactions,
    entities,
    loans,
    loanRepayments,
    method: 'fifo',
  });

  const netWorth = computeNetWorthSummary({
    accounts,
    transactions,
    loans,
    loanRepayments,
  });

  const expenseReport = computeExpenseAnalyticsReport({
    transactions,
    categories,
    granularity: 'monthly',
  });

  const monthlyReport = computeMonthlyFinancialSummaries({
    accounts,
    transactions,
    loans,
    loanRepayments,
  });
  const monthlySummaries = monthlyReport.months;

  const checks: CrossEngineCheckResult[] = [];

  // Check 1: Total Bank Balance equality across Accounting Ledger vs Fund Utilization Engine
  const bankDiffFund = roundMoney(
    ledger.totalBankBalances - fundAnalysis.metrics.totalCurrentBankBalance
  );
  checks.push({
    id: 'bank_balance_ledger_vs_fund',
    label: 'Bank Balance: Accounting Engine vs Fund Utilization Engine',
    passed: Math.abs(bankDiffFund) <= 0.02,
    leftLabel: 'Accounting Ledger',
    leftValue: ledger.totalBankBalances,
    rightLabel: 'Fund Utilization',
    rightValue: fundAnalysis.metrics.totalCurrentBankBalance,
    difference: bankDiffFund,
    detail:
      Math.abs(bankDiffFund) <= 0.02
        ? 'Total bank balance matches exactly across both engines.'
        : 'Discrepancy detected between accounting ledger and fund utilization bank balances.',
  });

  // Check 2: Total Bank Balance equality across Accounting Ledger vs Net Worth Summary
  const bankDiffNw = roundMoney(ledger.totalBankBalances - netWorth.bankBalances);
  checks.push({
    id: 'bank_balance_ledger_vs_networth',
    label: 'Bank Balance: Accounting Engine vs Net Worth Engine',
    passed: Math.abs(bankDiffNw) <= 0.02,
    leftLabel: 'Accounting Ledger',
    leftValue: ledger.totalBankBalances,
    rightLabel: 'Net Worth Summary',
    rightValue: netWorth.bankBalances,
    difference: bankDiffNw,
    detail:
      Math.abs(bankDiffNw) <= 0.02
        ? 'Bank balances match exactly in Net Worth computation.'
        : 'Net Worth bank balances diverge from accounting ledger.',
  });

  // Check 3: Actual Personal Expenses equality across Ledger vs Expense Analytics Report
  const expDiffReport = roundMoney(ledger.actualExpenses - expenseReport.totalExpenses);
  checks.push({
    id: 'actual_expenses_ledger_vs_analytics',
    label: 'Actual Expenses: Accounting Ledger vs Expense Analytics',
    passed: Math.abs(expDiffReport) <= 0.02,
    leftLabel: 'Accounting Ledger',
    leftValue: ledger.actualExpenses,
    rightLabel: 'Expense Analytics',
    rightValue: expenseReport.totalExpenses,
    difference: expDiffReport,
    detail:
      Math.abs(expDiffReport) <= 0.02
        ? 'Personal expenses + bank charges + CC bill payments match exactly across ledger and analytics.'
        : 'Expense analytics total differs from accounting ledger actual expenses.',
  });

  // Check 4: Sum of Monthly Actual Expenses vs Full-Period Accounting Ledger
  const monthlyExpenseSum = roundMoney(
    monthlySummaries.reduce((s, m) => s + m.actualPersonalExpenses, 0)
  );
  const expDiffMonthly = roundMoney(ledger.actualExpenses - monthlyExpenseSum);
  checks.push({
    id: 'actual_expenses_ledger_vs_monthly_sum',
    label: 'Actual Expenses: Full-Period Ledger vs Sum of Monthly Summaries',
    passed: Math.abs(expDiffMonthly) <= 0.02,
    leftLabel: 'Full-Period Ledger',
    leftValue: ledger.actualExpenses,
    rightLabel: 'Sum of Monthly Expenses',
    rightValue: monthlyExpenseSum,
    difference: expDiffMonthly,
    detail:
      Math.abs(expDiffMonthly) <= 0.02
        ? 'Monthly expense rollups conserve full-period actual expenses exactly.'
        : 'Sum of monthly expenses does not equal full-period actual expenses.',
  });

  // Check 5: Balance Sheet Net Worth Identity
  const computedNetWorthIdentity = roundMoney(
    netWorth.bankBalances +
      netWorth.investmentCostBasis +
      netWorth.outstandingReceivables -
      netWorth.outstandingLiabilities
  );
  const nwIdentityDiff = roundMoney(netWorth.netWorth - computedNetWorthIdentity);
  checks.push({
    id: 'net_worth_balance_sheet_identity',
    label: 'Net Worth Balance Sheet Identity (Assets − Liabilities)',
    passed: Math.abs(nwIdentityDiff) <= 0.02,
    leftLabel: 'Reported Net Worth',
    leftValue: netWorth.netWorth,
    rightLabel: 'Bank + Invest + Receivables − Liabilities',
    rightValue: computedNetWorthIdentity,
    difference: nwIdentityDiff,
    detail:
      Math.abs(nwIdentityDiff) <= 0.02
        ? 'Assets minus Liabilities equals reported Net Worth to the paisa.'
        : 'Balance sheet identity mismatch in Net Worth summary.',
  });

  // Check 6: Monthly Net Worth Continuity
  if (monthlySummaries.length > 0) {
    const firstOpeningNw = monthlySummaries[0].openingNetWorth;
    const sumMonthlyNwChange = roundMoney(
      monthlySummaries.reduce((s, m) => s + m.netWorthChange, 0)
    );
    const reconstructedClosingNw = roundMoney(firstOpeningNw + sumMonthlyNwChange);
    const continuityDiff = roundMoney(netWorth.netWorth - reconstructedClosingNw);
    checks.push({
      id: 'monthly_net_worth_continuity',
      label: 'Monthly Net Worth Continuity (Opening + ∑Δ = Closing)',
      passed: Math.abs(continuityDiff) <= 0.02,
      leftLabel: 'Current Net Worth',
      leftValue: netWorth.netWorth,
      rightLabel: 'Opening + ∑Monthly Change',
      rightValue: reconstructedClosingNw,
      difference: continuityDiff,
      detail:
        Math.abs(continuityDiff) <= 0.02
          ? 'Monthly net worth trajectory reconciles end-to-end without drift.'
          : 'Gap found between cumulative monthly net worth changes and current net worth.',
    });
  }

  // Check 7: Zero Credit Card Double-Counting Verification
  const ccEmiExpenseContribution = roundMoney(
    transactions
      .filter((t) => getEffectiveClassification(t) === 'credit_card_emi')
      .reduce(
        (s, t) =>
          s + getTransactionActualExpense(t, { creditCardExpenseMode: 'bill_payment' }),
        0
      )
  );
  checks.push({
    id: 'credit_card_no_double_counting',
    label: 'Credit Card Double-Counting Prevention (CC EMI Excluded in Bill Mode)',
    passed: Math.abs(ccEmiExpenseContribution) <= 0.01,
    leftLabel: 'CC EMI Expense Leakage',
    leftValue: ccEmiExpenseContribution,
    rightLabel: 'Expected Leakage',
    rightValue: 0,
    difference: ccEmiExpenseContribution,
    detail:
      Math.abs(ccEmiExpenseContribution) <= 0.01
        ? 'Credit card EMI lines contribute ₹0 to personal expenses when card bill payments are tracked.'
        : 'Credit card EMI transactions leaked into personal expense totals.',
  });

  return checks;
}

// ---------------------------------------------------------------------------
// 4. Complete Full-System Accuracy & Per-Account Reconciliation Audit
// ---------------------------------------------------------------------------

export function computeFullSystemAccuracyAudit(params: {
  accounts: BankAccount[];
  transactions: Transaction[];
  categories?: Category[];
  entities?: Entity[];
  loans?: LoanRecord[];
  loanRepayments?: LoanRepayment[];
  importBatches?: ImportBatch[];
}): FullSystemAccuracyAudit {
  const {
    accounts,
    transactions,
    categories = [],
    entities = [],
    loans = [],
    loanRepayments = [],
    importBatches = [],
  } = params;

  const reconSummary = computeAccountBalanceReconciliation(accounts, transactions);
  const financialAccuracy = computeFinancialAccuracyBreakdown({
    accounts,
    transactions,
    loans,
    loanRepayments,
  });
  const consistencyChecks = computeCrossEngineConsistencyChecks({
    accounts,
    transactions,
    categories,
    entities,
    loans,
    loanRepayments,
  });
  const allIssues = detectClassificationAndRelationshipIssues({
    accounts,
    transactions,
    loans,
  });

  const issuesByAccount = new Map<string, ClassificationAuditIssue[]>();
  for (const issue of allIssues) {
    const list = issuesByAccount.get(issue.accountId) || [];
    list.push(issue);
    issuesByAccount.set(issue.accountId, list);
  }

  const batchesByAccount = new Map<string, ImportBatch[]>();
  for (const b of importBatches) {
    const list = batchesByAccount.get(b.accountId) || [];
    list.push(b);
    batchesByAccount.set(b.accountId, list);
  }

  const accountById = new Map(accounts.map((a) => [a.id, a]));
  const accountInvestigations: AccountReconciliationInvestigation[] = [];

  for (const accRecon of reconSummary.accounts) {
    const acc = accountById.get(accRecon.accountId);
    const orderedAccTxs = orderAccountTransactionsForReconciliation(
      transactions.filter((t) => t.accountId === accRecon.accountId),
      accRecon.openingBalance
    );

    const anchoredTxs = orderedAccTxs.filter(
      (t) => typeof t.balance === 'number' && Number.isFinite(t.balance)
    );
    const firstAnchoredTx = anchoredTxs[0];
    const lastAnchoredTx = anchoredTxs[anchoredTxs.length - 1];

    const accBatches = batchesByAccount.get(accRecon.accountId) || [];
    const skippedRowsFromImports =
      accBatches.length > 0
        ? accBatches.reduce(
            (s, b) =>
              s + Math.max(0, (b.totalRows || 0) - (b.importedRows || 0) - (b.duplicateRows || 0)),
            0
          )
        : null;

    const unclassifiedTxs = orderedAccTxs
      .filter(
        (t) =>
          !isInternalTransferTx(t) &&
          (getEffectiveClassification(t) === 'unclassified' ||
            t.classificationStatus === 'review')
      )
      .map((t) => ({
        txId: t.id,
        date: t.date,
        beneficiary: t.beneficiary,
        debit: t.debit,
        credit: t.credit,
        classificationStatus: t.classificationStatus || 'unclassified',
        suggestedClassification: t.suggestedClassification,
        reason: t.classificationReason || t.matchReason,
      }));

    const reviewCount = orderedAccTxs.filter(
      (t) => !isInternalTransferTx(t) && t.classificationStatus === 'review'
    ).length;

    const missingGapsDelta = roundMoney(
      accRecon.possibleMissingTransactions.reduce((s, g) => s + g.missingDelta, 0)
    );
    const openingDelta = accRecon.openingBalanceDiscrepancy ?? 0;
    const duplicatesDelta =
      accRecon.difference !== null && accRecon.unresolvedAmount !== null
        ? roundMoney(
            accRecon.difference - openingDelta - missingGapsDelta - accRecon.unresolvedAmount
          )
        : 0;

    accountInvestigations.push({
      accountId: accRecon.accountId,
      bankName: accRecon.bankName,
      customName: accRecon.customName,
      accountNumberMasked: acc?.accountNumberMasked || 'XXXX',
      status: accRecon.status,
      openingBalance: accRecon.openingBalance,
      totalCredits: accRecon.totalCredits,
      totalDebits: accRecon.totalDebits,
      expectedClosingBalance: accRecon.expectedClosingBalance,
      printedClosingBalance: accRecon.actualStatementBalance,
      latestStatementDate: accRecon.latestStatementDate,
      balanceDifference: accRecon.difference,
      openingBalanceDiscrepancy: accRecon.openingBalanceDiscrepancy,
      missingGapsDelta,
      duplicatesDelta,
      remainingUnexplainedDifference: accRecon.unresolvedAmount,
      transactionCount: accRecon.transactionCount,
      skippedRowsFromImports,
      unclassifiedCount: unclassifiedTxs.length,
      reviewCount,
      supportingTransactions: {
        firstAnchored: firstAnchoredTx
          ? {
              id: firstAnchoredTx.id,
              date: firstAnchoredTx.date,
              beneficiary: firstAnchoredTx.beneficiary,
              debit: firstAnchoredTx.debit,
              credit: firstAnchoredTx.credit,
              balance: firstAnchoredTx.balance!,
            }
          : undefined,
        lastAnchored: lastAnchoredTx
          ? {
              id: lastAnchoredTx.id,
              date: lastAnchoredTx.date,
              beneficiary: lastAnchoredTx.beneficiary,
              debit: lastAnchoredTx.debit,
              credit: lastAnchoredTx.credit,
              balance: lastAnchoredTx.balance!,
            }
          : undefined,
        recentCount: orderedAccTxs.length,
      },
      possibleMissingTransactions: accRecon.possibleMissingTransactions,
      potentialDuplicates: accRecon.potentialDuplicates,
      unmatchedTransactions: accRecon.unmatchedTransactions,
      unclassifiedTransactions: unclassifiedTxs,
      possibleClassificationErrors: issuesByAccount.get(accRecon.accountId) || [],
    });
  }

  return {
    auditedAt: new Date().toISOString(),
    totalAccounts: accounts.length,
    totalTransactions: transactions.length,
    reconciledAccountCount: reconSummary.reconciledAccountCount,
    mismatchedAccountCount: reconSummary.mismatchAccountCount,
    unavailableBalanceAccountCount: reconSummary.unavailableAccountCount,
    totalUnclassifiedCount: financialAccuracy.additionalBuckets.unclassifiedCount,
    totalReviewPendingCount: financialAccuracy.additionalBuckets.reviewPendingCount,
    totalPotentialDuplicates: accountInvestigations.reduce(
      (s, a) => s + a.potentialDuplicates.length,
      0
    ),
    totalPossibleMissingGaps: accountInvestigations.reduce(
      (s, a) => s + a.possibleMissingTransactions.length,
      0
    ),
    totalClassificationIssues: allIssues.length,
    consistencyChecks,
    allConsistencyChecksPassed: consistencyChecks.every((c) => c.passed),
    financialAccuracy,
    accountInvestigations,
    globalClassificationIssues: allIssues,
  };
}

// ---------------------------------------------------------------------------
// 5. Real Statement Local Dry-Run Validation (Zero IndexedDB Mutation)
// ---------------------------------------------------------------------------

/**
 * Pure core validator for a parsed statement preview (works identically in Browser & Node tests).
 * Evaluates opening balance, credits, debits, closing balance, balance difference, skipped rows,
 * unclassified rows, duplicates, and 11-category classification preview WITHOUT writing to DB
 * and WITHOUT fabricating missing balances.
 */
export function validateParsedStatementPreview(params: {
  id: string;
  fileName: string;
  fileFormat: SupportedStatementFormat;
  status: ValidationFileStatus;
  errorMessage?: string;
  warningMessage?: string;
  detectedBank: BankCode;
  accountNumberMasked?: string;
  accountHolderName?: string;
  matchedAccount?: BankAccount | null;
  pageCount: number;
  rows: PreviewRowForValidation[];
  diagnostics?: ExtractionDiagnostics;
  rules?: CategorizationRule[];
  entities?: Entity[];
  historyTxs?: Transaction[];
}): LocalStatementValidationReport {
  const {
    id,
    fileName,
    fileFormat,
    status,
    errorMessage,
    warningMessage,
    detectedBank,
    accountNumberMasked,
    accountHolderName,
    matchedAccount,
    pageCount,
    rows,
    diagnostics,
    rules = [],
    entities = [],
    historyTxs = [],
  } = params;

  const catalog = BANK_CATALOG[detectedBank] || BANK_CATALOG.GENERIC;
  const txRows = rows.filter(
    (r) => !r.rowRole || r.rowRole === 'transaction'
  );
  const validRows = txRows.filter((r) => r.validationErrors.length === 0);
  const invalidRowCount = txRows.length - validRows.length;

  const duplicateCount = validRows.filter((r) => {
    if (r.duplicateStatus) {
      return r.duplicateStatus !== 'none';
    }
    return Boolean(r.isDuplicate);
  }).length;

  const sortedDates = validRows
    .map((r) => r.date)
    .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
    .sort();
  const periodFrom = sortedDates.length > 0 ? sortedDates[0] : null;
  const periodTo = sortedDates.length > 0 ? sortedDates[sortedDates.length - 1] : null;

  let totalCredits = 0;
  let totalDebits = 0;
  for (const r of validRows) {
    totalCredits += r.credit || 0;
    totalDebits += r.debit || 0;
  }
  totalCredits = roundMoney(totalCredits);
  totalDebits = roundMoney(totalDebits);

  // Use ONLY extracted/inferred statement balances — NEVER invent a zero opening balance!
  const recon = diagnostics?.balanceReconciliation;
  const openingBalance =
    recon && typeof recon.openingBalance === 'number' && Number.isFinite(recon.openingBalance)
      ? roundMoney(recon.openingBalance)
      : null;
  const openingBalanceSource: LocalStatementValidationReport['openingBalanceSource'] =
    openingBalance !== null ? recon?.openingBalanceSource || 'inferred' : 'unavailable';

  const printedClosingBalance =
    recon && typeof recon.closingBalance === 'number' && Number.isFinite(recon.closingBalance)
      ? roundMoney(recon.closingBalance)
      : null;
  const closingBalanceSource: LocalStatementValidationReport['closingBalanceSource'] =
    printedClosingBalance !== null ? recon?.closingBalanceSource || 'last_row' : 'unavailable';

  const expectedClosingBalance =
    openingBalance !== null
      ? roundMoney(openingBalance + totalCredits - totalDebits)
      : null;

  const balanceDifference =
    printedClosingBalance !== null && expectedClosingBalance !== null
      ? roundMoney(printedClosingBalance - expectedClosingBalance)
      : null;

  const rowMismatchSamples: LocalStatementValidationReport['rowMismatchSamples'] = [];
  for (const r of validRows) {
    if (r.reconciliation?.status === 'mismatch') {
      rowMismatchSamples.push({
        date: r.date,
        beneficiary: r.beneficiary,
        debit: r.debit,
        credit: r.credit,
        previousBalance: r.reconciliation.previousBalance,
        expectedBalance: r.reconciliation.expectedBalance,
        actualBalance: r.reconciliation.actualBalance,
        delta: r.reconciliation.delta,
        swapFixesBalance: r.reconciliation.swapFixesBalance,
      });
    }
  }

  const rowLevelMismatchCount =
    recon?.rowLevelMismatches ?? rowMismatchSamples.length;

  const reconciliationStatus: LocalStatementValidationReport['reconciliationStatus'] =
    balanceDifference === null
      ? 'unavailable'
      : Math.abs(balanceDifference) <= 0.02 && rowLevelMismatchCount === 0
        ? 'matched'
        : 'mismatch';

  // Run the real classification engine (in-memory dry-run) on every valid row
  const simulatedAccount: BankAccount = matchedAccount || {
    id: `dryrun_${id}`,
    bankName: catalog.bankName,
    bankCode: detectedBank,
    customName: `${catalog.shortLabel} Statement`,
    accountNumberMasked: accountNumberMasked || 'XXXX',
    accountType: 'savings',
    openingBalance: openingBalance ?? 0,
    color: catalog.color,
    isDemo: false,
    createdAt: new Date().toISOString(),
  };

  const simulatedTxs: Transaction[] = [];
  const unclassifiedSamples: LocalStatementValidationReport['unclassifiedSamples'] = [];
  let unclassifiedCount = 0;
  let reviewCount = 0;

  for (let i = 0; i < validRows.length; i++) {
    const r = validRows[i];
    const simTx: Transaction = {
      id: `sim_${id}_${i}`,
      accountId: simulatedAccount.id,
      bankName: simulatedAccount.bankName,
      date: r.date,
      originalNarration: r.originalNarration,
      description: r.description,
      normalizedNarration: r.originalNarration.toLowerCase(),
      beneficiary: r.beneficiary,
      upiId: r.upiId,
      referenceNo: r.referenceNo,
      debit: r.debit,
      credit: r.credit,
      balance: r.balance,
      transactionType: r.transactionType,
      categoryId: r.categoryId,
      suggestedCategoryId: r.suggestedCategoryId,
      suggestedRuleId: r.suggestedRuleId,
      categoryConfidence: r.categoryConfidence,
      confidenceScore: r.confidenceScore,
      matchReason: r.matchReason,
      isInternalTransfer: false,
      dedupeHash: r.dedupeHash,
      importBatchId: `dryrun_${id}`,
      isDemo: false,
      createdAt: new Date().toISOString(),
    };

    const matchedEntity = entities.find((ent) => doesTransactionMatchEntity(simTx, ent));
    if (matchedEntity) {
      simTx.entityId = matchedEntity.id;
    }

    const decision = classifyAndCategorizeTransaction(simTx, {
      rules,
      entities,
      historyTxs,
    });

    simTx.classification = decision.classification;
    simTx.classificationStatus = decision.classificationStatus;
    simTx.suggestedClassification = decision.suggestedClassification;
    simTx.classificationReason = decision.reason;
    simTx.isInternalTransfer = decision.classification === 'internal_transfer';

    if (decision.classification === 'unclassified') {
      unclassifiedCount++;
      if (unclassifiedSamples.length < 50) {
        unclassifiedSamples.push({
          date: r.date,
          beneficiary: r.beneficiary,
          narration: r.originalNarration,
          debit: r.debit,
          credit: r.credit,
          suggestedClassification: decision.suggestedClassification,
          reason: decision.reason,
        });
      }
    }
    if (decision.classificationStatus === 'review') {
      reviewCount++;
    }

    simulatedTxs.push(simTx);
  }

  const financialPreview = computeFinancialAccuracyBreakdown({
    accounts: [simulatedAccount],
    transactions: simulatedTxs,
  });

  const excludedMarkerRows = rows.filter(
    (r) => r.rowRole && r.rowRole !== 'transaction'
  );
  const existingSkippedDetails = diagnostics?.skippedRowDetails || [];
  const existingSkipRawSet = new Set(existingSkippedDetails.map((d) => d.rawText));
  const markerSkippedDetails: SkippedRowDetail[] = excludedMarkerRows
    .filter((r) => !existingSkipRawSet.has(r.rawRowText || r.originalNarration))
    .map((r, idx) => ({
      pageNum: r.pageNum,
      rowIndex: idx + 1,
      rawText: r.rawRowText || r.originalNarration,
      category:
        r.rowRole === 'opening_balance'
          ? 'opening_balance'
          : r.rowRole === 'closing_balance'
            ? 'closing_balance'
            : r.rowRole === 'carried_forward'
              ? 'carried_forward'
              : 'footer_metadata',
      reason: `Excluded non-transaction ${r.rowRole?.replace(/_/g, ' ') || 'marker'} row`,
    }));

  const skippedRowDetails = [...existingSkippedDetails, ...markerSkippedDetails];
  const unrecognizedRows = diagnostics?.unrecognizedRows || [];
  const skippedRowsCount =
    (diagnostics?.skippedRows ?? existingSkippedDetails.length) + markerSkippedDetails.length;

  return {
    id,
    fileName,
    fileFormat,
    status,
    errorMessage,
    warningMessage,
    detectedBank,
    bankName: catalog.bankName,
    strategyUsed: diagnostics?.strategyUsed || 'tabular',
    statementFormat: diagnostics?.statementFormat,
    chronologicalOrder: recon?.chronologicalOrder || 'unknown',
    accountNumberMasked,
    accountHolderName,
    matchedAccountId: matchedAccount?.id || null,
    matchedAccountName: matchedAccount
      ? `${matchedAccount.customName} (${matchedAccount.accountNumberMasked})`
      : 'Unmatched (new statement account)',
    periodFrom,
    periodTo,
    pageCount,
    openingBalance,
    openingBalanceSource,
    totalCredits,
    totalDebits,
    expectedClosingBalance,
    printedClosingBalance,
    closingBalanceSource,
    balanceDifference,
    reconciliationStatus,
    transactionCount: txRows.length,
    validTransactionCount: validRows.length,
    invalidRowCount,
    skippedRowsCount,
    unrecognizedRowsCount: unrecognizedRows.length,
    duplicateCount,
    unclassifiedCount,
    reviewCount,
    rowLevelMismatchCount,
    skippedRowDetails,
    unrecognizedRows,
    rowMismatchSamples,
    unclassifiedSamples,
    financialPreview,
  };
}
