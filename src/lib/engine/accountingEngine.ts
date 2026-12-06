import type {
  BankAccount,
  ClassificationStatus,
  Entity,
  FinancialClassification,
  LoanRecord,
  LoanRepayment,
  LoanStatus,
  Transaction,
} from '../../types/finance';
import { isLikelyMerchantName } from '../parser/narrationParser';
import { resolveTransactionEntity } from './beneficiaryCore';
import { daysBetweenIso } from '../utils';

export interface ClassificationMeta {
  id: FinancialClassification;
  label: string;
  shortLabel: string;
  group:
    | 'capital'
    | 'transfer'
    | 'loan_asset'
    | 'income'
    | 'expense'
    | 'liability'
    | 'investment'
    | 'other';
  typicalDirection: 'debit' | 'credit' | 'both';
  description: string;
  countsAsIncome: boolean;
  countsAsExpense: boolean;
}

export const FINANCIAL_CLASSIFICATIONS: ClassificationMeta[] = [
  {
    id: 'capital_introduced',
    label: 'Capital Introduced',
    shortLabel: 'Capital',
    group: 'capital',
    typicalDirection: 'credit',
    description: 'Existing personal savings or owner capital introduced into accounts (not income)',
    countsAsIncome: false,
    countsAsExpense: false,
  },
  {
    id: 'internal_transfer',
    label: 'Internal Transfer',
    shortLabel: 'Internal Transfer',
    group: 'transfer',
    typicalDirection: 'both',
    description: 'Transfer between your own bank accounts (excluded from income & expenses)',
    countsAsIncome: false,
    countsAsExpense: false,
  },
  {
    id: 'money_lent',
    label: 'Money Lent (Loan Receivable)',
    shortLabel: 'Money Lent',
    group: 'loan_asset',
    typicalDirection: 'debit',
    description: 'Principal lent to another person (creates a receivable asset, not an expense)',
    countsAsIncome: false,
    countsAsExpense: false,
  },
  {
    id: 'loan_principal_recovered',
    label: 'Loan Principal Recovered',
    shortLabel: 'Loan Recovery',
    group: 'loan_asset',
    typicalDirection: 'credit',
    description: 'Principal received back from a borrower (reduces receivable, not income)',
    countsAsIncome: false,
    countsAsExpense: false,
  },
  {
    id: 'loan_interest_received',
    label: 'Loan Interest Received',
    shortLabel: 'Loan Interest',
    group: 'income',
    typicalDirection: 'credit',
    description: 'Interest earned on loans given (counts as Actual Income)',
    countsAsIncome: true,
    countsAsExpense: false,
  },
  {
    id: 'actual_income',
    label: 'Actual Income',
    shortLabel: 'Actual Income',
    group: 'income',
    typicalDirection: 'credit',
    description: 'Genuine earned income: salary, business revenue, dividends, or bank interest',
    countsAsIncome: true,
    countsAsExpense: false,
  },
  {
    id: 'actual_expense',
    label: 'Actual Expense',
    shortLabel: 'Actual Expense',
    group: 'expense',
    typicalDirection: 'debit',
    description: 'Genuine personal or business consumption expense',
    countsAsIncome: false,
    countsAsExpense: true,
  },
  {
    id: 'money_borrowed',
    label: 'Money Borrowed',
    shortLabel: 'Money Borrowed',
    group: 'liability',
    typicalDirection: 'credit',
    description: 'Loan or funds borrowed from someone (creates a liability, not income)',
    countsAsIncome: false,
    countsAsExpense: false,
  },
  {
    id: 'loan_principal_repaid',
    label: 'Loan Principal Repaid',
    shortLabel: 'Loan Repaid',
    group: 'liability',
    typicalDirection: 'debit',
    description: 'Repayment of borrowed principal (reduces liability, not an expense)',
    countsAsIncome: false,
    countsAsExpense: false,
  },
  {
    id: 'investment',
    label: 'Investment',
    shortLabel: 'Investment',
    group: 'investment',
    typicalDirection: 'debit',
    description: 'Capital allocated into SIPs, mutual funds, stocks, FD, gold, or other assets',
    countsAsIncome: false,
    countsAsExpense: false,
  },
  {
    id: 'investment_redemption',
    label: 'Investment Redemption',
    shortLabel: 'Redemption',
    group: 'investment',
    typicalDirection: 'credit',
    description: 'Proceeds redeemed from existing investments back into bank account',
    countsAsIncome: false,
    countsAsExpense: false,
  },
  {
    id: 'bank_charges',
    label: 'Bank Charges',
    shortLabel: 'Bank Charges',
    group: 'expense',
    typicalDirection: 'debit',
    description: 'Bank fees, AMC, SMS charges, forex markup, or penalty fees (counts as expense)',
    countsAsIncome: false,
    countsAsExpense: true,
  },
  {
    id: 'unclassified',
    label: 'Other / Unclassified',
    shortLabel: 'Unclassified',
    group: 'other',
    typicalDirection: 'both',
    description: 'Pending classification — excluded from income and expenses until confirmed',
    countsAsIncome: false,
    countsAsExpense: false,
  },
];

export const CLASSIFICATION_MAP = new Map<FinancialClassification, ClassificationMeta>(
  FINANCIAL_CLASSIFICATIONS.map((c) => [c.id, c])
);

export function getClassificationMeta(cls?: FinancialClassification): ClassificationMeta {
  return CLASSIFICATION_MAP.get(cls || 'unclassified') || FINANCIAL_CLASSIFICATIONS[12];
}

export function getClassificationLabel(cls?: FinancialClassification): string {
  return getClassificationMeta(cls).label;
}

const EXPENSE_CATEGORY_IDS = new Set([
  'cat_food',
  'cat_shopping',
  'cat_travel',
  'cat_bills',
  'cat_rent',
  'cat_fuel',
  'cat_healthcare',
  'cat_education',
  'cat_entertainment',
  'cat_emi',
]);

const INCOME_CATEGORY_IDS = new Set(['cat_salary', 'cat_business']);

export interface InferredClassificationResult {
  classification: FinancialClassification;
  classificationStatus: ClassificationStatus;
  suggestedClassification?: FinancialClassification;
  classificationReason: string;
}

/**
 * Conservative, accounting-grade financial classification inference.
 * Strict rules:
 * - Never blindly assumes every credit is Actual Income.
 * - Never blindly assumes every debit is Actual Expense.
 * - Flags uncertain credits, capital introductions, and peer transfers for user review.
 */
export function inferTransactionClassification(
  tx: Pick<
    Transaction,
    | 'debit'
    | 'credit'
    | 'categoryId'
    | 'transactionType'
    | 'isInternalTransfer'
    | 'originalNarration'
    | 'description'
    | 'beneficiary'
    | 'loanId'
  >
): InferredClassificationResult {
  const narr = `${tx.originalNarration} ${tx.description} ${tx.beneficiary}`.toLowerCase();

  // 1. Confirmed internal transfer
  if (tx.isInternalTransfer || tx.categoryId === 'cat_transfer') {
    return {
      classification: 'internal_transfer',
      classificationStatus: 'auto',
      classificationReason: 'Matched internal transfer between own accounts',
    };
  }

  // 2. Bank charges
  if (
    tx.transactionType === 'CHARGES' ||
    tx.categoryId === 'cat_charges' ||
    (tx.debit > 0 && /\b(amc|sms\s*alert|min\s*bal|bank\s*charge|service\s*charge|debit\s*card\s*fee|cheque\s*bounce|folio\s*charge)\b/i.test(narr))
  ) {
    return {
      classification: 'bank_charges',
      classificationStatus: 'auto',
      classificationReason: 'Bank fee or account charge detected',
    };
  }

  // 3. Explicit Investment category or well-known investment brokers/SIPs
  if (
    tx.categoryId === 'cat_investment' ||
    /\b(groww|zerodha|kuvera|coin\s*zerodha|mutual\s*fund|iccl|clearing\s*corp|sip\b|ppf|nps|fixed\s*deposit|fd\s*booking)\b/i.test(
      narr
    )
  ) {
    if (tx.debit > 0) {
      return {
        classification: 'investment',
        classificationStatus: 'auto',
        classificationReason: 'Investment allocation (SIP / mutual fund / asset purchase)',
      };
    }
    if (tx.credit > 0) {
      return {
        classification: 'investment_redemption',
        classificationStatus: 'auto',
        classificationReason: 'Investment redemption or maturity credit',
      };
    }
  }

  // 4. Explicit Capital Introduced hints on credits
  if (
    tx.credit > 0 &&
    /\b(capital\s*intro|existing\s*capital|initial\s*capital|opening\s*fund|owner\s*capital|personal\s*corpus|self\s*funding|brought\s*in\s*capital)\b/i.test(
      narr
    )
  ) {
    return {
      classification: 'unclassified',
      classificationStatus: 'review',
      suggestedClassification: 'capital_introduced',
      classificationReason: 'Possible capital introduction — confirm so it is not counted as income',
    };
  }

  // 5. Explicit Loan / Lending / Recovery / Interest / Borrowing hints
  if (tx.debit > 0 && /\b(loan\s*given|money\s*lent|lent\s*to|hand\s*loan|lending)\b/i.test(narr)) {
    return {
      classification: 'unclassified',
      classificationStatus: 'review',
      suggestedClassification: 'money_lent',
      classificationReason: 'Possible loan disbursement — confirm as Money Lent (Loan Receivable)',
    };
  }
  if (
    tx.credit > 0 &&
    /\b(loan\s*interest|interest\s*on\s*loan|interest\s*received\s*from)\b/i.test(narr)
  ) {
    return {
      classification: 'unclassified',
      classificationStatus: 'review',
      suggestedClassification: 'loan_interest_received',
      classificationReason: 'Possible loan interest earned — confirm as Loan Interest Received',
    };
  }
  if (
    tx.credit > 0 &&
    /\b(loan\s*repay|loan\s*return|loan\s*recovery|principal\s*return|principal\s*repay|repayment\s*from)\b/i.test(
      narr
    )
  ) {
    return {
      classification: 'unclassified',
      classificationStatus: 'review',
      suggestedClassification: 'loan_principal_recovered',
      classificationReason: 'Possible loan principal recovery — confirm so it is excluded from income',
    };
  }
  if (
    tx.credit > 0 &&
    /\b(money\s*borrowed|loan\s*borrowed|loan\s*disbursement|personal\s*loan\s*cr)\b/i.test(narr)
  ) {
    return {
      classification: 'unclassified',
      classificationStatus: 'review',
      suggestedClassification: 'money_borrowed',
      classificationReason: 'Possible borrowed funds — confirm as Money Borrowed (Liability)',
    };
  }
  if (
    tx.debit > 0 &&
    /\b(loan\s*principal\s*repaid|repay\s*borrowed|borrowed\s*repayment)\b/i.test(narr)
  ) {
    return {
      classification: 'unclassified',
      classificationStatus: 'review',
      suggestedClassification: 'loan_principal_repaid',
      classificationReason: 'Possible repayment of borrowed principal — confirm classification',
    };
  }

  // 6. Bank savings interest credit or confirmed salary / business income
  if (
    tx.credit > 0 &&
    (tx.transactionType === 'INTEREST' ||
      (tx.categoryId && INCOME_CATEGORY_IDS.has(tx.categoryId)) ||
      /\b(salary|payroll|interest\s*cr|int\.?\s*pd|dividend|consulting\s*invoice|client\s*invoice)\b/i.test(
        narr
      ))
  ) {
    return {
      classification: 'actual_income',
      classificationStatus: 'auto',
      classificationReason:
        tx.transactionType === 'INTEREST'
          ? 'Bank interest credit'
          : 'Salary, business, or earned income detected',
    };
  }

  // 7. Confirmed consumption expense category on debit
  if (tx.debit > 0 && tx.categoryId && EXPENSE_CATEGORY_IDS.has(tx.categoryId)) {
    return {
      classification: 'actual_expense',
      classificationStatus: 'auto',
      classificationReason: 'Categorized consumption expense',
    };
  }

  // 8. Clear retail/merchant debit (POS/Card/known merchant) -> Actual Expense
  if (
    tx.debit > 0 &&
    (tx.transactionType === 'CARD' ||
      tx.transactionType === 'AUTO_DEBIT' ||
      isLikelyMerchantName(tx.beneficiary))
  ) {
    return {
      classification: 'actual_expense',
      classificationStatus: 'auto',
      classificationReason: 'Merchant or card spend classified as Actual Expense',
    };
  }

  // 9. Any remaining Credit: DO NOT assume credit = income! Queue for review.
  if (tx.credit > 0) {
    return {
      classification: 'unclassified',
      classificationStatus: 'review',
      suggestedClassification: 'actual_income',
      classificationReason:
        'Credit entry requires review — confirm whether Actual Income, Capital Introduced, Loan Recovery, or Money Borrowed',
    };
  }

  // 10. Remaining Debit (typically person-to-person transfer or uncategorized debit):
  // Do not assume peer transfer = expense (could be money lent, repayment, or personal expense).
  if (tx.debit > 0) {
    return {
      classification: 'unclassified',
      classificationStatus: 'review',
      suggestedClassification: 'actual_expense',
      classificationReason:
        'Peer or uncategorized debit requires review — confirm whether Actual Expense, Money Lent, Loan Repaid, or Internal Transfer',
    };
  }

  return {
    classification: 'unclassified',
    classificationStatus: 'review',
    classificationReason: 'Transaction requires financial classification',
  };
}

/**
 * Returns the effective financial classification for any transaction, falling back
 * to conservative inference only if the legacy record has not been migrated yet.
 */
export function getEffectiveClassification(tx: Transaction): FinancialClassification {
  if (tx.classification) return tx.classification;
  if (tx.isInternalTransfer) return 'internal_transfer';
  return inferTransactionClassification(tx).classification;
}

export function isInternalTransferTx(tx: Transaction): boolean {
  return tx.isInternalTransfer || getEffectiveClassification(tx) === 'internal_transfer';
}

export function isActualIncomeClassification(cls: FinancialClassification): boolean {
  return cls === 'actual_income' || cls === 'loan_interest_received';
}

export function isActualExpenseClassification(cls: FinancialClassification): boolean {
  return cls === 'actual_expense' || cls === 'bank_charges';
}

/**
 * Computes the genuine income contribution of a single transaction.
 * Supports split loan repayment transactions (interest portion counts as income, principal does NOT).
 */
export function getTransactionActualIncome(tx: Transaction): number {
  const cls = getEffectiveClassification(tx);
  if (cls === 'internal_transfer' || tx.isInternalTransfer) return 0;

  if (
    tx.loanRepaymentInterest !== undefined &&
    tx.loanRepaymentInterest > 0
  ) {
    return tx.loanRepaymentInterest;
  }

  if (cls === 'actual_income' || cls === 'loan_interest_received') {
    return tx.credit;
  }

  return 0;
}

/**
 * Computes the genuine expense contribution of a single transaction.
 */
export function getTransactionActualExpense(tx: Transaction): number {
  const cls = getEffectiveClassification(tx);
  if (cls === 'internal_transfer' || tx.isInternalTransfer) return 0;

  if (cls === 'actual_expense' || cls === 'bank_charges') {
    return tx.debit;
  }

  return 0;
}

/**
 * Maps a category choice to a sensible default FinancialClassification suggestion
 * when the user categorizes a transaction.
 */
export function suggestClassificationForCategory(
  categoryId: string | undefined,
  tx: Pick<Transaction, 'debit' | 'credit'>
): FinancialClassification | undefined {
  if (!categoryId) return undefined;
  if (categoryId === 'cat_transfer') return 'internal_transfer';
  if (categoryId === 'cat_charges') return 'bank_charges';
  if (categoryId === 'cat_investment') {
    return tx.credit > 0 && tx.debit === 0 ? 'investment_redemption' : 'investment';
  }
  if (INCOME_CATEGORY_IDS.has(categoryId)) return 'actual_income';
  if (EXPENSE_CATEGORY_IDS.has(categoryId)) return 'actual_expense';
  return undefined;
}

// ---------------------------------------------------------------------------
// Loan Management & Consolidated Borrower Analytics
// ---------------------------------------------------------------------------

export interface EnrichedLoanSummary {
  loan: LoanRecord;
  principalLent: number;
  principalRecovered: number;
  outstandingPrincipal: number;
  interestReceived: number;
  effectiveStatus: LoanStatus;
  repaymentCount: number;
  recoveryPct: number;
  lastRepaymentDate: string;
  repayments: LoanRepayment[];
  disbursementTx?: Transaction;
}

export interface ConsolidatedBorrowerLoanSummary {
  key: string;
  borrowerName: string;
  entityId?: string;
  loanCount: number;
  activeLoanCount: number;
  totalLent: number;
  totalPrincipalRecovered: number;
  totalOutstandingPrincipal: number;
  totalInterestReceived: number;
  loans: EnrichedLoanSummary[];
}

export function computeLoanSummary(
  loan: LoanRecord,
  allRepayments: LoanRepayment[],
  txMap?: Map<string, Transaction>
): EnrichedLoanSummary {
  const repayments = allRepayments
    .filter((r) => r.loanId === loan.id)
    .sort((a, b) => b.date.localeCompare(a.date));

  let principalRecovered = 0;
  let interestReceived = 0;

  for (const r of repayments) {
    principalRecovered += Math.max(0, Number(r.principalAmount) || 0);
    interestReceived += Math.max(0, Number(r.interestAmount) || 0);
  }

  const principalLent = Math.max(0, Number(loan.principalAmount) || 0);
  const outstandingPrincipal = Math.max(0, roundMoney(principalLent - principalRecovered));
  const recoveryPct =
    principalLent > 0 ? Math.min(100, Math.round((principalRecovered / principalLent) * 100)) : 0;

  let effectiveStatus: LoanStatus = loan.status;
  if (loan.status !== 'written_off') {
    if (outstandingPrincipal <= 0.01 && principalLent > 0) {
      effectiveStatus = 'settled';
    } else if (principalRecovered > 0) {
      effectiveStatus = 'partially_repaid';
    } else {
      effectiveStatus = 'active';
    }
  }

  return {
    loan,
    principalLent,
    principalRecovered: roundMoney(principalRecovered),
    outstandingPrincipal,
    interestReceived: roundMoney(interestReceived),
    effectiveStatus,
    repaymentCount: repayments.length,
    recoveryPct,
    lastRepaymentDate: repayments[0]?.date || '',
    repayments,
    disbursementTx: loan.disbursementTxId && txMap ? txMap.get(loan.disbursementTxId) : undefined,
  };
}

export function computeBorrowerConsolidatedLoans(
  loans: LoanRecord[],
  repayments: LoanRepayment[],
  transactions: Transaction[],
  entities: Entity[]
): ConsolidatedBorrowerLoanSummary[] {
  const txMap = new Map(transactions.map((t) => [t.id, t]));
  const entityMap = new Map(entities.map((e) => [e.id, e]));
  const groups = new Map<string, ConsolidatedBorrowerLoanSummary>();

  for (const loan of loans) {
    const summary = computeLoanSummary(loan, repayments, txMap);
    const linkedEnt = loan.entityId
      ? entityMap.get(loan.entityId)
      : summary.disbursementTx
        ? resolveTransactionEntity(summary.disbursementTx, entities, entityMap)
        : undefined;

    const canonicalName = linkedEnt?.name || loan.borrowerName.trim();
    const key = linkedEnt ? `ent:${linkedEnt.id}` : `name:${canonicalName.toLowerCase()}`;

    const cur = groups.get(key) || {
      key,
      borrowerName: canonicalName,
      entityId: linkedEnt?.id || loan.entityId,
      loanCount: 0,
      activeLoanCount: 0,
      totalLent: 0,
      totalPrincipalRecovered: 0,
      totalOutstandingPrincipal: 0,
      totalInterestReceived: 0,
      loans: [],
    };

    cur.loanCount += 1;
    if (summary.effectiveStatus === 'active' || summary.effectiveStatus === 'partially_repaid') {
      cur.activeLoanCount += 1;
    }
    cur.totalLent = roundMoney(cur.totalLent + summary.principalLent);
    cur.totalPrincipalRecovered = roundMoney(
      cur.totalPrincipalRecovered + summary.principalRecovered
    );
    cur.totalOutstandingPrincipal = roundMoney(
      cur.totalOutstandingPrincipal + summary.outstandingPrincipal
    );
    cur.totalInterestReceived = roundMoney(cur.totalInterestReceived + summary.interestReceived);
    cur.loans.push(summary);
    groups.set(key, cur);
  }

  return Array.from(groups.values()).sort(
    (a, b) => b.totalOutstandingPrincipal - a.totalOutstandingPrincipal || b.totalLent - a.totalLent
  );
}

// ---------------------------------------------------------------------------
// Internal Transfer Deduplication Helper
// ---------------------------------------------------------------------------

export function computeDeduplicatedInternalTransfers(transactions: Transaction[]): {
  volume: number;
  transferCount: number;
  legCount: number;
} {
  const transferTxs = transactions.filter((tx) => isInternalTransferTx(tx));
  if (transferTxs.length === 0) {
    return { volume: 0, transferCount: 0, legCount: 0 };
  }

  let volume = 0;
  let transferCount = 0;

  // 1. Paired transfers (grouped by transferPairId so debit+credit count strictly ONCE)
  const pairedGroups = new Map<string, Transaction[]>();
  const unpaired: Transaction[] = [];

  for (const tx of transferTxs) {
    if (tx.transferPairId) {
      const list = pairedGroups.get(tx.transferPairId) || [];
      list.push(tx);
      pairedGroups.set(tx.transferPairId, list);
    } else {
      unpaired.push(tx);
    }
  }

  for (const legs of pairedGroups.values()) {
    const legAmt = Math.max(...legs.map((t) => Math.max(t.debit, t.credit)), 0);
    volume += legAmt;
    transferCount += 1;
  }

  // 2. Unpaired internal transfer legs: match opposite-account same-amount legs within 3 days to prevent double-counting
  const unpairedDebits = unpaired.filter((t) => t.debit > 0);
  const unpairedCredits = unpaired.filter((t) => t.credit > 0);
  const matchedCreditIds = new Set<string>();

  for (const dTx of unpairedDebits) {
    const match = unpairedCredits.find(
      (cTx) =>
        !matchedCreditIds.has(cTx.id) &&
        cTx.accountId !== dTx.accountId &&
        Math.abs(cTx.credit - dTx.debit) <= 0.01 &&
        daysBetweenIso(dTx.date, cTx.date) <= 3
    );
    if (match) {
      matchedCreditIds.add(match.id);
    }
    volume += dTx.debit;
    transferCount += 1;
  }

  for (const cTx of unpairedCredits) {
    if (matchedCreditIds.has(cTx.id)) continue;
    volume += cTx.credit;
    transferCount += 1;
  }

  return {
    volume: roundMoney(volume),
    transferCount,
    legCount: transferTxs.length,
  };
}

// ---------------------------------------------------------------------------
// Core Personal Financial Ledger Computation
// ---------------------------------------------------------------------------

export interface AccountBalanceSummary {
  accountId: string;
  bankName: string;
  customName: string;
  openingBalance: number;
  closingBalance: number;
  totalCredits: number;
  totalDebits: number;
  actualIncome: number;
  actualExpenses: number;
  moneyLent: number;
  loanRecovered: number;
  internalTransfersOut: number;
  internalTransfersIn: number;
  transactionCount: number;
}

export interface FinancialLedgerMetrics {
  // Period Flow Metrics (filtered by dateFrom..dateTo & account scope)
  totalCapitalIntroduced: number;
  genuineIncome: number;
  loanInterestReceived: number;
  actualIncome: number; // genuineIncome + loanInterestReceived
  genuineExpenses: number;
  bankCharges: number;
  actualExpenses: number; // genuineExpenses + bankCharges
  totalMoneyLent: number;
  totalLoanPrincipalRecovered: number;
  internalTransfersVolume: number;
  internalTransferCount: number;
  externalCashInflows: number;
  externalCashOutflows: number;
  netCashFlow: number; // externalCashInflows - externalCashOutflows
  operatingSurplus: number; // actualIncome - actualExpenses
  periodInvestments: number;
  periodInvestmentRedemptions: number;
  periodMoneyBorrowed: number;
  periodLoanPrincipalRepaid: number;

  // Balance Sheet / Cumulative Position Metrics (as of dateTo)
  totalBankBalances: number;
  cumulativeMoneyLent: number;
  cumulativeLoanPrincipalRecovered: number;
  outstandingLoanReceivables: number; // cumulativeMoneyLent - cumulativeLoanPrincipalRecovered
  otherAssetsInvestments: number; // max(0, cumulativeInvestments - cumulativeInvestmentRedemptions)
  totalLiabilities: number; // max(0, cumulativeBorrowed - cumulativePrincipalRepaid)
  netFinancialPosition: number; // totalBankBalances + outstandingLoanReceivables + otherAssetsInvestments - totalLiabilities

  // Operational Counts & Breakdowns
  totalTransactionsInScope: number;
  reviewClassificationCount: number;
  unclassifiedCount: number;
  accountBalances: AccountBalanceSummary[];
  classificationCounts: Record<FinancialClassification, number>;
  classificationTotals: Record<FinancialClassification, number>;
}

function roundMoney(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

export function computeFinancialLedgerMetrics(params: {
  accounts: BankAccount[];
  transactions: Transaction[];
  loans?: LoanRecord[];
  loanRepayments?: LoanRepayment[];
  dateFrom?: string;
  dateTo?: string;
  selectedAccountId?: string;
}): FinancialLedgerMetrics {
  const {
    accounts,
    transactions,
    loans = [],
    loanRepayments = [],
    dateFrom,
    dateTo,
    selectedAccountId = 'all',
  } = params;

  const scopedAccounts =
    selectedAccountId === 'all'
      ? accounts
      : accounts.filter((a) => a.id === selectedAccountId);

  const accountScopeMatch = (accountId?: string) =>
    selectedAccountId === 'all' || accountId === selectedAccountId;

  const inPeriod = (date: string) => {
    if (dateFrom && date < dateFrom) return false;
    if (dateTo && date > dateTo) return false;
    return true;
  };

  const upToEnd = (date: string) => {
    if (dateTo && date > dateTo) return false;
    return true;
  };

  const periodTxs = transactions.filter(
    (tx) => accountScopeMatch(tx.accountId) && inPeriod(tx.date)
  );
  const cumulativeTxs = transactions.filter(
    (tx) => accountScopeMatch(tx.accountId) && upToEnd(tx.date)
  );

  // Set of transaction IDs already in transactions so linked LoanRecords/LoanRepayments are NEVER double-counted
  const allTxIdSet = new Set(transactions.map((t) => t.id));
  const standaloneLoans = loans.filter(
    (l) =>
      (!l.disbursementTxId || !allTxIdSet.has(l.disbursementTxId)) &&
      (!l.sourceAccountId || accountScopeMatch(l.sourceAccountId))
  );
  const standaloneRepayments = loanRepayments.filter(
    (r) =>
      (!r.transactionId || !allTxIdSet.has(r.transactionId)) &&
      (!r.accountId || accountScopeMatch(r.accountId))
  );

  // --- 1. Period Flow Aggregates ---
  let totalCapitalIntroduced = 0;
  let genuineIncome = 0;
  let loanInterestReceived = 0;
  let genuineExpenses = 0;
  let bankCharges = 0;
  let totalMoneyLent = 0;
  let totalLoanPrincipalRecovered = 0;
  let externalCashInflows = 0;
  let externalCashOutflows = 0;
  let periodInvestments = 0;
  let periodInvestmentRedemptions = 0;
  let periodMoneyBorrowed = 0;
  let periodLoanPrincipalRepaid = 0;
  let reviewClassificationCount = 0;
  let unclassifiedCount = 0;

  const classificationCounts = {} as Record<FinancialClassification, number>;
  const classificationTotals = {} as Record<FinancialClassification, number>;
  for (const meta of FINANCIAL_CLASSIFICATIONS) {
    classificationCounts[meta.id] = 0;
    classificationTotals[meta.id] = 0;
  }

  for (const tx of periodTxs) {
    const cls = getEffectiveClassification(tx);
    classificationCounts[cls] = (classificationCounts[cls] || 0) + 1;
    classificationTotals[cls] = roundMoney(
      (classificationTotals[cls] || 0) + (tx.debit > 0 ? tx.debit : tx.credit)
    );

    if (tx.classificationStatus === 'review') reviewClassificationCount++;
    if (cls === 'unclassified') unclassifiedCount++;

    if (cls === 'internal_transfer' || tx.isInternalTransfer) {
      continue;
    }

    // External Cash Flow (excludes internal transfers)
    externalCashInflows += tx.credit;
    externalCashOutflows += tx.debit;

    // Split principal + interest support on linked repayment transactions
    const hasExplicitLoanSplit =
      tx.loanRepaymentPrincipal !== undefined || tx.loanRepaymentInterest !== undefined;

    if (hasExplicitLoanSplit) {
      totalLoanPrincipalRecovered += Math.max(0, tx.loanRepaymentPrincipal || 0);
      loanInterestReceived += Math.max(0, tx.loanRepaymentInterest || 0);
      continue;
    }

    switch (cls) {
      case 'capital_introduced':
        totalCapitalIntroduced += tx.credit;
        if (tx.debit > 0) totalCapitalIntroduced -= tx.debit;
        break;
      case 'actual_income':
        genuineIncome += tx.credit;
        break;
      case 'loan_interest_received':
        loanInterestReceived += tx.credit;
        break;
      case 'actual_expense':
        genuineExpenses += tx.debit;
        break;
      case 'bank_charges':
        bankCharges += tx.debit;
        break;
      case 'money_lent':
        totalMoneyLent += tx.debit;
        break;
      case 'loan_principal_recovered':
        totalLoanPrincipalRecovered += tx.credit;
        break;
      case 'investment':
        periodInvestments += tx.debit;
        break;
      case 'investment_redemption':
        periodInvestmentRedemptions += tx.credit;
        break;
      case 'money_borrowed':
        periodMoneyBorrowed += tx.credit;
        break;
      case 'loan_principal_repaid':
        periodLoanPrincipalRepaid += tx.debit;
        break;
      case 'unclassified':
      default:
        // Unclassified flows stay in external cash flow (so bank balances reconcile)
        // but NEVER falsely inflate Actual Income or Actual Expenses.
        break;
    }
  }

  // Add standalone (non-bank-linked) loans & repayments recorded in Loan Manager within period
  for (const l of standaloneLoans) {
    if (inPeriod(l.dateLent)) {
      totalMoneyLent += Math.max(0, l.principalAmount);
    }
  }
  for (const r of standaloneRepayments) {
    if (inPeriod(r.date)) {
      totalLoanPrincipalRecovered += Math.max(0, r.principalAmount);
      loanInterestReceived += Math.max(0, r.interestAmount);
    }
  }

  const internalTransferStats = computeDeduplicatedInternalTransfers(periodTxs);
  const actualIncome = roundMoney(genuineIncome + loanInterestReceived);
  const actualExpenses = roundMoney(genuineExpenses + bankCharges);
  const netCashFlow = roundMoney(externalCashInflows - externalCashOutflows);
  const operatingSurplus = roundMoney(actualIncome - actualExpenses);

  // --- 2. Cumulative Balance Sheet & Position Metrics (as of dateTo) ---
  let cumulativeMoneyLent = 0;
  let cumulativeLoanPrincipalRecovered = 0;
  let cumulativeInvestments = 0;
  let cumulativeInvestmentRedemptions = 0;
  let cumulativeBorrowed = 0;
  let cumulativePrincipalRepaid = 0;

  const perAccountMap = new Map<string, AccountBalanceSummary>();
  for (const acc of scopedAccounts) {
    perAccountMap.set(acc.id, {
      accountId: acc.id,
      bankName: acc.bankName,
      customName: acc.customName,
      openingBalance: Number(acc.openingBalance) || 0,
      closingBalance: Number(acc.openingBalance) || 0,
      totalCredits: 0,
      totalDebits: 0,
      actualIncome: 0,
      actualExpenses: 0,
      moneyLent: 0,
      loanRecovered: 0,
      internalTransfersOut: 0,
      internalTransfersIn: 0,
      transactionCount: 0,
    });
  }

  for (const tx of cumulativeTxs) {
    const cls = getEffectiveClassification(tx);

    // Update account closing balance using ALL transactions in that account (internal transfers move cash between accounts)
    const accEntry = perAccountMap.get(tx.accountId);
    if (accEntry) {
      accEntry.totalCredits = roundMoney(accEntry.totalCredits + tx.credit);
      accEntry.totalDebits = roundMoney(accEntry.totalDebits + tx.debit);
      accEntry.closingBalance = roundMoney(
        accEntry.openingBalance + accEntry.totalCredits - accEntry.totalDebits
      );
      if (inPeriod(tx.date)) {
        accEntry.transactionCount += 1;
        accEntry.actualIncome = roundMoney(accEntry.actualIncome + getTransactionActualIncome(tx));
        accEntry.actualExpenses = roundMoney(
          accEntry.actualExpenses + getTransactionActualExpense(tx)
        );
        if (cls === 'money_lent') accEntry.moneyLent = roundMoney(accEntry.moneyLent + tx.debit);
        if (cls === 'loan_principal_recovered') {
          accEntry.loanRecovered = roundMoney(
            accEntry.loanRecovered + (tx.loanRepaymentPrincipal ?? tx.credit)
          );
        }
        if (cls === 'internal_transfer' || tx.isInternalTransfer) {
          accEntry.internalTransfersOut = roundMoney(accEntry.internalTransfersOut + tx.debit);
          accEntry.internalTransfersIn = roundMoney(accEntry.internalTransfersIn + tx.credit);
        }
      }
    }

    if (cls === 'internal_transfer' || tx.isInternalTransfer) continue;

    if (tx.loanRepaymentPrincipal !== undefined || tx.loanRepaymentInterest !== undefined) {
      cumulativeLoanPrincipalRecovered += Math.max(0, tx.loanRepaymentPrincipal || 0);
      continue;
    }

    switch (cls) {
      case 'money_lent':
        cumulativeMoneyLent += tx.debit;
        break;
      case 'loan_principal_recovered':
        cumulativeLoanPrincipalRecovered += tx.credit;
        break;
      case 'investment':
        cumulativeInvestments += tx.debit;
        break;
      case 'investment_redemption':
        cumulativeInvestmentRedemptions += tx.credit;
        break;
      case 'money_borrowed':
        cumulativeBorrowed += tx.credit;
        break;
      case 'loan_principal_repaid':
        cumulativePrincipalRepaid += tx.debit;
        break;
      default:
        break;
    }
  }

  for (const l of standaloneLoans) {
    if (upToEnd(l.dateLent) && l.status !== 'written_off') {
      cumulativeMoneyLent += Math.max(0, l.principalAmount);
    }
  }
  for (const r of standaloneRepayments) {
    if (upToEnd(r.date)) {
      cumulativeLoanPrincipalRecovered += Math.max(0, r.principalAmount);
    }
  }

  const accountBalances = Array.from(perAccountMap.values());
  const totalBankBalances = roundMoney(
    accountBalances.reduce((sum, a) => sum + a.closingBalance, 0)
  );
  const outstandingLoanReceivables = Math.max(
    0,
    roundMoney(cumulativeMoneyLent - cumulativeLoanPrincipalRecovered)
  );
  const otherAssetsInvestments = Math.max(
    0,
    roundMoney(cumulativeInvestments - cumulativeInvestmentRedemptions)
  );
  const totalLiabilities = Math.max(
    0,
    roundMoney(cumulativeBorrowed - cumulativePrincipalRepaid)
  );

  // Exact Accounting Formula:
  // Net Financial Position = Cash & Bank Balances + Outstanding Receivables + Other Assets - Liabilities
  const netFinancialPosition = roundMoney(
    totalBankBalances + outstandingLoanReceivables + otherAssetsInvestments - totalLiabilities
  );

  return {
    totalCapitalIntroduced: roundMoney(totalCapitalIntroduced),
    genuineIncome: roundMoney(genuineIncome),
    loanInterestReceived: roundMoney(loanInterestReceived),
    actualIncome,
    genuineExpenses: roundMoney(genuineExpenses),
    bankCharges: roundMoney(bankCharges),
    actualExpenses,
    totalMoneyLent: roundMoney(totalMoneyLent),
    totalLoanPrincipalRecovered: roundMoney(totalLoanPrincipalRecovered),
    internalTransfersVolume: internalTransferStats.volume,
    internalTransferCount: internalTransferStats.transferCount,
    externalCashInflows: roundMoney(externalCashInflows),
    externalCashOutflows: roundMoney(externalCashOutflows),
    netCashFlow,
    operatingSurplus,
    periodInvestments: roundMoney(periodInvestments),
    periodInvestmentRedemptions: roundMoney(periodInvestmentRedemptions),
    periodMoneyBorrowed: roundMoney(periodMoneyBorrowed),
    periodLoanPrincipalRepaid: roundMoney(periodLoanPrincipalRepaid),

    totalBankBalances,
    cumulativeMoneyLent: roundMoney(cumulativeMoneyLent),
    cumulativeLoanPrincipalRecovered: roundMoney(cumulativeLoanPrincipalRecovered),
    outstandingLoanReceivables,
    otherAssetsInvestments,
    totalLiabilities,
    netFinancialPosition,

    totalTransactionsInScope: periodTxs.length,
    reviewClassificationCount,
    unclassifiedCount,
    accountBalances,
    classificationCounts,
    classificationTotals,
  };
}
