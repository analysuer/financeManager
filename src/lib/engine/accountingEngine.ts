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
    id: 'family_contribution',
    label: 'Family Contribution',
    shortLabel: 'Family Contribution',
    group: 'capital',
    typicalDirection: 'credit',
    description: 'Funds received from family members (tracked separately, not salary or business income)',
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
    id: 'cash_withdrawal',
    label: 'Cash Withdrawal',
    shortLabel: 'Cash Withdrawal',
    group: 'transfer',
    typicalDirection: 'debit',
    description: 'ATM or branch cash withdrawal (cash movement, not a personal expense)',
    countsAsIncome: false,
    countsAsExpense: false,
  },
  {
    id: 'money_lent',
    label: 'Money Lent',
    shortLabel: 'Money Lent',
    group: 'loan_asset',
    typicalDirection: 'debit',
    description: 'Principal lent to another person (creates a receivable asset, not an expense)',
    countsAsIncome: false,
    countsAsExpense: false,
  },
  {
    id: 'loan_principal_recovered',
    label: 'Principal Recovered',
    shortLabel: 'Principal Recovered',
    group: 'loan_asset',
    typicalDirection: 'credit',
    description: 'Principal received back from a borrower (reduces receivable, not income)',
    countsAsIncome: false,
    countsAsExpense: false,
  },
  {
    id: 'loan_interest_received',
    label: 'Interest Credit',
    shortLabel: 'Interest Credit',
    group: 'income',
    typicalDirection: 'credit',
    description: 'Interest earned on loans given (tracked separately from principal recovery; counts as income)',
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
    label: 'Actual Personal Expense',
    shortLabel: 'Personal Expense',
    group: 'expense',
    typicalDirection: 'debit',
    description: 'Genuine personal consumption expense (water, food, rent, fuel, clothes, etc.)',
    countsAsIncome: false,
    countsAsExpense: true,
  },
  {
    id: 'credit_card_bill_payment',
    label: 'Credit Card Bill Payment',
    shortLabel: 'CC Bill Payment',
    group: 'expense',
    typicalDirection: 'debit',
    description: 'Credit card bill payment (counted ONCE as a personal expense; underlying card EMIs are not double-counted)',
    countsAsIncome: false,
    countsAsExpense: true,
  },
  {
    id: 'credit_card_emi',
    label: 'Credit Card EMI',
    shortLabel: 'Credit Card EMI',
    group: 'other',
    typicalDirection: 'debit',
    description: 'Underlying credit card EMI (tracked separately so it is not double-counted when the credit card bill is paid)',
    countsAsIncome: false,
    countsAsExpense: false,
  },
  {
    id: 'money_borrowed',
    label: 'Money Borrowed',
    shortLabel: 'Money Borrowed',
    group: 'liability',
    typicalDirection: 'credit',
    description: 'Personal loan disbursement or funds borrowed (creates a liability, not income)',
    countsAsIncome: false,
    countsAsExpense: false,
  },
  {
    id: 'personal_loan_emi',
    label: 'Personal Loan EMI',
    shortLabel: 'Personal Loan EMI',
    group: 'liability',
    typicalDirection: 'debit',
    description: 'Scheduled personal loan EMI payment (distinguished from ordinary personal expenses; reduces liabilities)',
    countsAsIncome: false,
    countsAsExpense: false,
  },
  {
    id: 'loan_principal_repaid',
    label: 'Loan Repayment',
    shortLabel: 'Loan Repayment',
    group: 'liability',
    typicalDirection: 'debit',
    description: 'Repayment of borrowed principal (reduces liability, not an ordinary personal expense)',
    countsAsIncome: false,
    countsAsExpense: false,
  },
  {
    id: 'investment',
    label: 'Investment',
    shortLabel: 'Investment',
    group: 'investment',
    typicalDirection: 'debit',
    description: 'Capital allocated into SIPs, mutual funds, stocks, FD, gold, or other assets (not an expense)',
    countsAsIncome: false,
    countsAsExpense: false,
  },
  {
    id: 'investment_redemption',
    label: 'Investment Redemption',
    shortLabel: 'Redemption',
    group: 'investment',
    typicalDirection: 'credit',
    description: 'Proceeds redeemed from existing investments back into bank account (not automatically income)',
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
    label: 'Unclassified',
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

const UNCLASSIFIED_META: ClassificationMeta =
  CLASSIFICATION_MAP.get('unclassified') || FINANCIAL_CLASSIFICATIONS[FINANCIAL_CLASSIFICATIONS.length - 1];

export function getClassificationMeta(cls?: FinancialClassification): ClassificationMeta {
  return CLASSIFICATION_MAP.get(cls || 'unclassified') || UNCLASSIFIED_META;
}

export function getClassificationLabel(cls?: FinancialClassification): string {
  return getClassificationMeta(cls).label;
}

export type CreditCardExpenseAccountingMode = 'bill_payment' | 'underlying_emi';

export interface InferredClassificationResult {
  classification: FinancialClassification;
  classificationStatus: ClassificationStatus;
  suggestedClassification?: FinancialClassification;
  classificationReason: string;
  confidenceScore: number; // 0-100 calibrated confidence
}

/**
 * Conservative, accounting-grade financial classification inference.
 * Strict rules:
 * - A transaction category NEVER automatically determines income vs expense.
 * - Never blindly assumes every credit is Actual Income.
 * - Never blindly assumes every debit is Actual Expense.
 * - Distinguishes ATM cash withdrawals, Credit Card Bill Payments, Credit Card EMIs,
 *   Personal Loan EMIs, Family Contributions, Investments, Loans, and Internal Transfers.
 * - Flags uncertain credits, peer debits, and ambiguous mandates for user review.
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

  // 1. Confirmed internal transfer (strictly from transfer flag, never from category alone)
  if (tx.isInternalTransfer) {
    return {
      classification: 'internal_transfer',
      classificationStatus: 'auto',
      classificationReason: 'Matched internal transfer between own accounts',
      confidenceScore: 95,
    };
  }

  // 2. ATM / Cash Withdrawal (cash movement — NEVER an expense)
  if (
    tx.debit > 0 &&
    (tx.transactionType === 'ATM' ||
      /\b(atm\s*(wdl|withdrawal|cash|txn|dr)?|cash\s*withdrawal|nfs\/cash|atw[-\s/]|cwdr|self\s*cheque\s*cash)\b/i.test(
        narr
      ))
  ) {
    return {
      classification: 'cash_withdrawal',
      classificationStatus: 'auto',
      classificationReason: 'ATM / cash withdrawal detected (cash movement, excluded from expenses)',
      confidenceScore: 94,
    };
  }

  // 3. Bank charges
  if (
    tx.debit > 0 &&
    (tx.transactionType === 'CHARGES' ||
      /\b(amc|sms\s*alert|min\s*bal|bank\s*charge|service\s*charge|debit\s*card\s*fee|cheque\s*bounce|folio\s*charge|penal\s*charge|gst\s*on\s*chg)\b/i.test(
        narr
      ))
  ) {
    return {
      classification: 'bank_charges',
      classificationStatus: 'auto',
      classificationReason: 'Bank fee or account charge detected',
      confidenceScore: 92,
    };
  }

  // 4. Credit Card EMI (must be checked BEFORE generic Credit Card Bill Payment & Personal Loan EMI)
  if (
    tx.debit > 0 &&
    /\b(credit\s*card\s*emi|cc\s*emi|card\s*emi|smart\s*emi\s*card|emi\s*on\s*card)\b/i.test(narr)
  ) {
    return {
      classification: 'credit_card_emi',
      classificationStatus: 'auto',
      classificationReason:
        'Credit Card EMI detected (tracked separately so it is not double-counted with Credit Card Bill Payment)',
      confidenceScore: 88,
    };
  }

  // 5. Credit Card Bill Payment (counted ONCE as personal expense in default bill-payment accounting view)
  if (
    tx.debit > 0 &&
    /\b(cred\s*(club|pay|bill)?|dreamplug|credit\s*card\s*(bill|payment|pay|auto\s*pay)|cc\s*bill|card\s*bill\s*pay|sbi\s*card|hdfc\s*cc\s*bill|icici\s*cc\s*bill|axis\s*cc\s*bill|amex\s*bill)\b/i.test(
      narr
    )
  ) {
    return {
      classification: 'credit_card_bill_payment',
      classificationStatus: 'auto',
      classificationReason: 'Credit Card Bill Payment detected (counted once as personal expense)',
      confidenceScore: 88,
    };
  }

  // 6. Personal Loan EMI (must be distinguished from ordinary personal expenses)
  if (
    tx.debit > 0 &&
    /\b(personal\s*loan\s*emi|pl\s*emi|loan\s*emi|emi\s*(debit|payment|auto)|bajaj\s*finserv|hdfc\s*bank\s*(personal\s*)?loan|icici\s*(personal\s*)?loan|idfc\s*first\s*loan|tata\s*capital\s*loan|home\s*loan\s*emi|auto\s*loan\s*emi|bike\s*loan\s*emi)\b/i.test(
      narr
    )
  ) {
    return {
      classification: 'personal_loan_emi',
      classificationStatus: 'auto',
      classificationReason:
        'Personal Loan EMI detected (tracked separately from ordinary personal expenses)',
      confidenceScore: 88,
    };
  }

  // 7. Well-known investment brokers, SIPs, mutual funds, FD, PPF, NPS
  if (
    /\b(groww|nextbillion|zerodha|kuvera|coin\s*zerodha|mutual\s*fund|iccl|clearing\s*corp|indian\s*clearing|sip\b|ppf|nps|fixed\s*deposit|fd\s*booking|fd\s*maturity|rd\s*installment)\b/i.test(
      narr
    )
  ) {
    if (tx.debit > 0) {
      return {
        classification: 'investment',
        classificationStatus: 'auto',
        classificationReason: 'Investment purchase (SIP / mutual fund / asset allocation — not an expense)',
        confidenceScore: 90,
      };
    }
    if (tx.credit > 0) {
      return {
        classification: 'investment_redemption',
        classificationStatus: 'auto',
        classificationReason: 'Investment redemption or maturity credit (not automatically income)',
        confidenceScore: 89,
      };
    }
  }

  // 8. Explicit Family Contribution hints on credits (never auto-treated as salary/business income)
  if (
    tx.credit > 0 &&
    /\b(family\s*contrib|family\s*support|parents\s*transfer|home\s*transfer|from\s*(dad|mom|father|mother|parents|papa|mummy|brother|sister))\b/i.test(
      narr
    )
  ) {
    return {
      classification: 'unclassified',
      classificationStatus: 'review',
      suggestedClassification: 'family_contribution',
      classificationReason:
        'Possible family contribution — confirm so it is not treated as salary or business income',
      confidenceScore: 74,
    };
  }

  // 9. Explicit Capital Introduced hints on credits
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
      confidenceScore: 75,
    };
  }

  // 10. Explicit Loan / Lending / Recovery / Interest / Borrowing hints
  if (tx.debit > 0 && /\b(loan\s*given|money\s*lent|lent\s*to|hand\s*loan|lending)\b/i.test(narr)) {
    return {
      classification: 'unclassified',
      classificationStatus: 'review',
      suggestedClassification: 'money_lent',
      classificationReason: 'Possible loan disbursement — confirm as Money Lent (Receivable)',
      confidenceScore: 76,
    };
  }
  if (
    tx.credit > 0 &&
    /\b(loan\s*interest|interest\s*on\s*loan|interest\s*received\s*from|interest\s*credit.*loan)\b/i.test(
      narr
    )
  ) {
    return {
      classification: 'unclassified',
      classificationStatus: 'review',
      suggestedClassification: 'loan_interest_received',
      classificationReason: 'Possible loan interest credit — confirm separately from principal recovery',
      confidenceScore: 76,
    };
  }
  if (
    tx.credit > 0 &&
    /\b(loan\s*repay|loan\s*return|loan\s*recovery|principal\s*return|principal\s*repay|principal\s*recover|repayment\s*from)\b/i.test(
      narr
    )
  ) {
    return {
      classification: 'unclassified',
      classificationStatus: 'review',
      suggestedClassification: 'loan_principal_recovered',
      classificationReason: 'Possible principal recovery — confirm so it is excluded from income',
      confidenceScore: 76,
    };
  }
  if (
    tx.credit > 0 &&
    /\b(money\s*borrowed|loan\s*borrowed|loan\s*disbursement|personal\s*loan\s*(cr|credit|disb)|pl\s*disb)\b/i.test(
      narr
    )
  ) {
    return {
      classification: 'unclassified',
      classificationStatus: 'review',
      suggestedClassification: 'money_borrowed',
      classificationReason: 'Possible personal loan disbursement or borrowing — confirm as Money Borrowed (not income)',
      confidenceScore: 78,
    };
  }
  if (
    tx.debit > 0 &&
    /\b(loan\s*principal\s*repaid|repay\s*borrowed|borrowed\s*repayment|loan\s*repayment)\b/i.test(
      narr
    )
  ) {
    return {
      classification: 'unclassified',
      classificationStatus: 'review',
      suggestedClassification: 'loan_principal_repaid',
      classificationReason: 'Possible loan repayment — confirm classification',
      confidenceScore: 76,
    };
  }

  // 11. Bank savings interest credit or explicit salary / business income narration
  if (
    tx.credit > 0 &&
    (tx.transactionType === 'INTEREST' ||
      /\b(salary|payroll|interest\s*cr|int\.?\s*pd|savings\s*interest|dividend|consulting\s*invoice|client\s*invoice)\b/i.test(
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
      confidenceScore: tx.transactionType === 'INTEREST' ? 94 : 90,
    };
  }

  // 12. Clear retail/merchant debit (POS/Card or recognized merchant name) -> Actual Personal Expense
  // Note: AUTO_DEBIT is intentionally NOT blindly assumed to be actual_expense (could be EMI or SIP).
  if (
    tx.debit > 0 &&
    (tx.transactionType === 'CARD' || isLikelyMerchantName(tx.beneficiary))
  ) {
    return {
      classification: 'actual_expense',
      classificationStatus: 'auto',
      classificationReason: 'Merchant or card spend classified as Actual Personal Expense',
      confidenceScore: 88,
    };
  }

  // 13. Generic AUTO_DEBIT / NACH mandate that wasn't clearly identified as EMI/SIP/Merchant -> review
  if (tx.debit > 0 && tx.transactionType === 'AUTO_DEBIT') {
    return {
      classification: 'unclassified',
      classificationStatus: 'review',
      suggestedClassification: 'personal_loan_emi',
      classificationReason:
        'Auto-debit / NACH mandate requires review — confirm whether Personal Loan EMI, Investment SIP, or Personal Expense',
      confidenceScore: 60,
    };
  }

  // 14. Any remaining Credit: DO NOT assume credit = income! Queue for review.
  if (tx.credit > 0) {
    return {
      classification: 'unclassified',
      classificationStatus: 'review',
      suggestedClassification: 'actual_income',
      classificationReason:
        'Credit entry requires review — confirm whether Actual Income, Family Contribution, Principal Recovered, or Money Borrowed',
      confidenceScore: 45,
    };
  }

  // 15. Remaining Debit (typically person-to-person transfer or uncategorized debit):
  // Do not assume peer transfer = expense (could be money lent, repayment, or personal expense).
  if (tx.debit > 0) {
    return {
      classification: 'unclassified',
      classificationStatus: 'review',
      suggestedClassification: 'actual_expense',
      classificationReason:
        'Peer or uncategorized debit requires review — confirm whether Actual Personal Expense, Money Lent, Loan Repayment, or Internal Transfer',
      confidenceScore: 45,
    };
  }

  return {
    classification: 'unclassified',
    classificationStatus: 'review',
    classificationReason: 'Transaction requires financial classification',
    confidenceScore: 0,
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

export function isActualExpenseClassification(
  cls: FinancialClassification,
  creditCardExpenseMode: CreditCardExpenseAccountingMode = 'bill_payment'
): boolean {
  if (cls === 'actual_expense' || cls === 'bank_charges') return true;
  if (creditCardExpenseMode === 'bill_payment') {
    return cls === 'credit_card_bill_payment';
  }
  return cls === 'credit_card_emi';
}

/**
 * Computes the genuine income contribution of a single transaction.
 * Supports split loan repayment transactions (interest portion counts as income, principal does NOT).
 * Family contributions, borrowings, principal recovery, and investment redemptions are strictly excluded.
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
 * Computes the genuine personal expense contribution of a single transaction.
 * - Excludes money lent, investments, internal transfers, cash withdrawals,
 *   loan repayments, and personal loan EMIs.
 * - Counts Credit Card spending strictly ONCE (by default via `credit_card_bill_payment`,
 *   never double-counting `credit_card_emi`).
 */
export function getTransactionActualExpense(
  tx: Transaction,
  options?: { creditCardExpenseMode?: CreditCardExpenseAccountingMode }
): number {
  const cls = getEffectiveClassification(tx);
  if (cls === 'internal_transfer' || tx.isInternalTransfer) return 0;

  const ccMode = options?.creditCardExpenseMode ?? 'bill_payment';
  if (isActualExpenseClassification(cls, ccMode)) {
    return tx.debit;
  }

  return 0;
}

/**
 * Maps an optional category selection to a non-binding classification HINT only for UI assistance.
 * Never auto-confirms income vs expense solely from a category.
 */
export function suggestClassificationForCategory(
  categoryId: string | undefined,
  tx: Pick<Transaction, 'debit' | 'credit'>
): FinancialClassification | undefined {
  if (!categoryId) return undefined;
  if (categoryId === 'cat_transfer') return 'internal_transfer';
  if (categoryId === 'cat_charges') return 'bank_charges';
  if (categoryId === 'cat_credit_card_bills') return 'credit_card_bill_payment';
  if (categoryId === 'cat_credit_card_emi') return 'credit_card_emi';
  if (categoryId === 'cat_emi' || categoryId === 'cat_personal_loan') {
    return tx.credit > 0 && tx.debit === 0 ? 'money_borrowed' : 'personal_loan_emi';
  }
  if (categoryId === 'cat_lending') {
    return tx.credit > 0 && tx.debit === 0 ? 'loan_principal_recovered' : 'money_lent';
  }
  if (categoryId === 'cat_borrowing') {
    return tx.credit > 0 && tx.debit === 0 ? 'money_borrowed' : 'loan_principal_repaid';
  }
  if (categoryId === 'cat_investment') {
    return tx.credit > 0 && tx.debit === 0 ? 'investment_redemption' : 'investment';
  }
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

  // 1. Paired transfers: support BOTH direct partner-ID links (`tx.transferPairId === partner.id`)
  //    AND shared pair group IDs (`txA.transferPairId === txB.transferPairId`, written by transferDetector.ts)
  const txById = new Map(transferTxs.map((t) => [t.id, t]));
  const consumedIds = new Set<string>();
  const pairedGroups = new Map<string, Transaction[]>();
  const unpaired: Transaction[] = [];

  // Pass 1a: Direct reciprocal partner-ID links
  for (const tx of transferTxs) {
    if (consumedIds.has(tx.id) || !tx.transferPairId) continue;
    const partner = txById.get(tx.transferPairId);
    if (partner && partner.id !== tx.id && !consumedIds.has(partner.id)) {
      consumedIds.add(tx.id);
      consumedIds.add(partner.id);
      const legAmt = Math.max(tx.debit, tx.credit, partner.debit, partner.credit, 0);
      volume += legAmt;
      transferCount += 1;
    }
  }

  // Pass 1b: Shared transferPairId group links
  for (const tx of transferTxs) {
    if (consumedIds.has(tx.id)) continue;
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
  periodFamilyContributions: number;
  genuineIncome: number;
  loanInterestReceived: number;
  actualIncome: number; // genuineIncome + loanInterestReceived
  genuineExpenses: number;
  bankCharges: number;
  periodCreditCardBillPayments: number;
  periodCreditCardEmis: number;
  actualExpenses: number; // genuineExpenses + bankCharges + credit card expense (counted strictly once)
  totalMoneyLent: number;
  totalLoanPrincipalRecovered: number;
  internalTransfersVolume: number;
  internalTransferCount: number;
  periodCashWithdrawals: number;
  externalCashInflows: number;
  externalCashOutflows: number;
  netCashFlow: number; // externalCashInflows - externalCashOutflows
  operatingSurplus: number; // actualIncome - actualExpenses
  periodInvestments: number;
  periodInvestmentRedemptions: number;
  periodMoneyBorrowed: number;
  periodPersonalLoanEmis: number;
  periodLoanPrincipalRepaid: number;

  // Balance Sheet / Cumulative Position Metrics (as of dateTo)
  totalBankBalances: number;
  cumulativeMoneyLent: number;
  cumulativeLoanPrincipalRecovered: number;
  outstandingLoanReceivables: number; // cumulativeMoneyLent - cumulativeLoanPrincipalRecovered
  otherAssetsInvestments: number; // max(0, cumulativeInvestments - cumulativeInvestmentRedemptions)
  totalLiabilities: number; // max(0, cumulativeBorrowed - cumulativePrincipalRepaid - cumulativePersonalLoanEmis)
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
  creditCardExpenseMode?: CreditCardExpenseAccountingMode;
}): FinancialLedgerMetrics {
  const {
    accounts,
    transactions,
    loans = [],
    loanRepayments = [],
    dateFrom,
    dateTo,
    selectedAccountId = 'all',
    creditCardExpenseMode = 'bill_payment',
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
  let periodFamilyContributions = 0;
  let genuineIncome = 0;
  let loanInterestReceived = 0;
  let genuineExpenses = 0;
  let bankCharges = 0;
  let periodCreditCardBillPayments = 0;
  let periodCreditCardEmis = 0;
  let periodCashWithdrawals = 0;
  let totalMoneyLent = 0;
  let totalLoanPrincipalRecovered = 0;
  let externalCashInflows = 0;
  let externalCashOutflows = 0;
  let periodInvestments = 0;
  let periodInvestmentRedemptions = 0;
  let periodMoneyBorrowed = 0;
  let periodPersonalLoanEmis = 0;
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
      case 'family_contribution':
        periodFamilyContributions += tx.credit;
        break;
      case 'cash_withdrawal':
        periodCashWithdrawals += tx.debit;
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
      case 'credit_card_bill_payment':
        periodCreditCardBillPayments += tx.debit;
        break;
      case 'credit_card_emi':
        periodCreditCardEmis += tx.debit;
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
      case 'personal_loan_emi':
        periodPersonalLoanEmis += tx.debit;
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
  const creditCardExpenseContribution =
    creditCardExpenseMode === 'underlying_emi'
      ? periodCreditCardEmis
      : periodCreditCardBillPayments;
  const actualExpenses = roundMoney(
    genuineExpenses + bankCharges + creditCardExpenseContribution
  );
  const netCashFlow = roundMoney(externalCashInflows - externalCashOutflows);
  const operatingSurplus = roundMoney(actualIncome - actualExpenses);

  // --- 2. Cumulative Balance Sheet & Position Metrics (as of dateTo) ---
  let cumulativeMoneyLent = 0;
  let cumulativeLoanPrincipalRecovered = 0;
  let cumulativeInvestments = 0;
  let cumulativeInvestmentRedemptions = 0;
  let cumulativeBorrowed = 0;
  let cumulativePrincipalRepaid = 0;
  let cumulativePersonalLoanEmis = 0;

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
          accEntry.actualExpenses +
            getTransactionActualExpense(tx, { creditCardExpenseMode })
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
      case 'personal_loan_emi':
        cumulativePersonalLoanEmis += tx.debit;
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
    roundMoney(cumulativeBorrowed - cumulativePrincipalRepaid - cumulativePersonalLoanEmis)
  );

  // Exact Accounting Formula:
  // Net Financial Position = Cash & Bank Balances + Outstanding Receivables + Other Assets - Liabilities
  const netFinancialPosition = roundMoney(
    totalBankBalances + outstandingLoanReceivables + otherAssetsInvestments - totalLiabilities
  );

  return {
    totalCapitalIntroduced: roundMoney(totalCapitalIntroduced),
    periodFamilyContributions: roundMoney(periodFamilyContributions),
    genuineIncome: roundMoney(genuineIncome),
    loanInterestReceived: roundMoney(loanInterestReceived),
    actualIncome,
    genuineExpenses: roundMoney(genuineExpenses),
    bankCharges: roundMoney(bankCharges),
    periodCreditCardBillPayments: roundMoney(periodCreditCardBillPayments),
    periodCreditCardEmis: roundMoney(periodCreditCardEmis),
    actualExpenses,
    totalMoneyLent: roundMoney(totalMoneyLent),
    totalLoanPrincipalRecovered: roundMoney(totalLoanPrincipalRecovered),
    internalTransfersVolume: internalTransferStats.volume,
    internalTransferCount: internalTransferStats.transferCount,
    periodCashWithdrawals: roundMoney(periodCashWithdrawals),
    externalCashInflows: roundMoney(externalCashInflows),
    externalCashOutflows: roundMoney(externalCashOutflows),
    netCashFlow,
    operatingSurplus,
    periodInvestments: roundMoney(periodInvestments),
    periodInvestmentRedemptions: roundMoney(periodInvestmentRedemptions),
    periodMoneyBorrowed: roundMoney(periodMoneyBorrowed),
    periodPersonalLoanEmis: roundMoney(periodPersonalLoanEmis),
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

// ---------------------------------------------------------------------------
// Per-Account Balance Reconciliation Audit Engine
// ---------------------------------------------------------------------------

export interface ReconciliationDuplicateCandidate {
  txAId: string;
  txBId: string;
  dateA: string;
  dateB: string;
  amount: number;
  direction: 'debit' | 'credit';
  narrationA: string;
  narrationB: string;
  /** Signed ledger impact of the extra duplicate entry (+amount if credit, -amount if debit) */
  netBalanceImpact: number;
  reason: string;
}

export interface ReconciliationMissingGap {
  beforeTxId: string;
  afterTxId: string;
  beforeDate: string;
  afterDate: string;
  previousBalance: number;
  expectedBalance: number;
  actualBalance: number;
  /** actualBalance - expectedBalance (+ = missing credit, - = missing debit) */
  missingDelta: number;
  direction: 'missing_credit' | 'missing_debit';
  explanation: string;
}

export interface ReconciliationUnmatchedTx {
  txId: string;
  date: string;
  beneficiary: string;
  debit: number;
  credit: number;
  reason: string;
}

export interface AccountBalanceReconciliation {
  accountId: string;
  bankName: string;
  customName: string;
  openingBalance: number;
  totalCredits: number;
  totalDebits: number;
  expectedClosingBalance: number;
  /** Latest printed statement closing/running balance, or null if unavailable (never invented) */
  actualStatementBalance: number | null;
  latestStatementDate: string | null;
  /** actualStatementBalance - expectedClosingBalance (null when statement balance unavailable) */
  difference: number | null;
  /** Opening balance discrepancy if first balance-anchored row does not match openingBalance */
  openingBalanceDiscrepancy: number | null;
  unmatchedTransactions: ReconciliationUnmatchedTx[];
  potentialDuplicates: ReconciliationDuplicateCandidate[];
  possibleMissingTransactions: ReconciliationMissingGap[];
  /** Remaining unexplained variance after accounting for identified missing gaps & duplicates */
  unresolvedAmount: number | null;
  status: 'reconciled' | 'mismatch' | 'unavailable';
  transactionCount: number;
}

export interface BalanceReconciliationSummary {
  accounts: AccountBalanceReconciliation[];
  totalExpectedBalance: number;
  totalActualStatementBalance: number | null;
  totalDifference: number | null;
  totalUnresolvedAmount: number | null;
  reconciledAccountCount: number;
  mismatchAccountCount: number;
  unavailableAccountCount: number;
  totalPotentialDuplicates: number;
  totalPossibleMissingGaps: number;
  totalUnmatchedTransactions: number;
}

function tokenizeNarrationForDup(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((tok) => tok.length >= 3)
  );
}

function areNarrationsSimilarForDuplicate(a: Transaction, b: Transaction): boolean {
  if (a.dedupeHash && b.dedupeHash && a.dedupeHash === b.dedupeHash) return true;
  if (
    a.referenceNo &&
    b.referenceNo &&
    a.referenceNo.trim().length >= 6 &&
    a.referenceNo.trim().toLowerCase() === b.referenceNo.trim().toLowerCase()
  ) {
    return true;
  }
  const benefA = a.beneficiary.trim().toLowerCase();
  const benefB = b.beneficiary.trim().toLowerCase();
  if (benefA && benefB && benefA !== 'unknown' && benefB !== 'unknown') {
    if (benefA === benefB) return true;
    // Distinct named beneficiaries on non-matching refs/hashes should not be flagged as duplicates
    return false;
  }

  const setA = tokenizeNarrationForDup(a.normalizedNarration || a.originalNarration);
  const setB = tokenizeNarrationForDup(b.normalizedNarration || b.originalNarration);
  if (setA.size === 0 || setB.size === 0) return false;
  let overlap = 0;
  for (const tok of setA) {
    if (setB.has(tok)) overlap++;
  }
  const union = setA.size + setB.size - overlap;
  return union > 0 && overlap / union >= 0.6;
}

/**
 * Scores how many balance-anchored transitions in a candidate same-day sequence satisfy
 * prevBalance + curr.credit - curr.debit === curr.balance (within ₹0.02).
 */
function scoreSameDayBalanceChain(
  group: Transaction[],
  priorKnownBalance: number | null
): number {
  let matches = 0;
  let runningPrev = priorKnownBalance;

  for (const tx of group) {
    const hasBal = typeof tx.balance === 'number' && Number.isFinite(tx.balance);
    if (runningPrev !== null && hasBal) {
      const expected = roundMoney(runningPrev + tx.credit - tx.debit);
      if (Math.abs(expected - tx.balance!) <= 0.02) {
        matches++;
      }
    }
    if (hasBal) {
      runningPrev = tx.balance!;
    } else if (runningPrev !== null) {
      runningPrev = roundMoney(runningPrev + tx.credit - tx.debit);
    }
  }
  return matches;
}

/**
 * Pure read-time chronological ordering for reconciliation.
 * Handles descending-order bank statements (e.g., ICICI, Kotak, Axis, Slice, newer HDFC)
 * where multiple same-day transactions share identical timestamps so reversing the same-day
 * group restores true running-balance continuity without mutating stored records.
 */
export function orderAccountTransactionsForReconciliation(
  accountTransactions: Transaction[],
  openingBalance: number
): Transaction[] {
  const baseSorted = accountTransactions
    .map((tx, idx) => ({ tx, idx }))
    .sort((a, b) => {
      const cmpDate = a.tx.date.localeCompare(b.tx.date);
      if (cmpDate !== 0) return cmpDate;
      const cmpCreated = (a.tx.createdAt || '').localeCompare(b.tx.createdAt || '');
      if (cmpCreated !== 0) return cmpCreated;
      return a.idx - b.idx;
    })
    .map((entry) => entry.tx);

  const ordered: Transaction[] = [];
  let priorKnownBalance: number | null = roundMoney(Number(openingBalance) || 0);

  let i = 0;
  while (i < baseSorted.length) {
    const day = baseSorted[i].date;
    let j = i + 1;
    while (j < baseSorted.length && baseSorted[j].date === day) {
      j++;
    }
    const group = baseSorted.slice(i, j);
    const anchoredInGroup = group.filter(
      (t) => typeof t.balance === 'number' && Number.isFinite(t.balance)
    );

    if (group.length >= 2 && anchoredInGroup.length >= 2) {
      const reversed = [...group].reverse();
      const forwardScore = scoreSameDayBalanceChain(group, priorKnownBalance);
      const reverseScore = scoreSameDayBalanceChain(reversed, priorKnownBalance);

      // Also check internal pair chain score independent of priorKnownBalance
      // (important when opening balance differs from statement's first opening balance)
      const forwardInternal = scoreSameDayBalanceChain(group, null);
      const reverseInternal = scoreSameDayBalanceChain(reversed, null);

      const chosen =
        reverseScore > forwardScore ||
        (reverseScore === forwardScore && reverseInternal > forwardInternal)
          ? reversed
          : group;
      ordered.push(...chosen);

      for (const tx of chosen) {
        if (typeof tx.balance === 'number' && Number.isFinite(tx.balance)) {
          priorKnownBalance = tx.balance;
        } else if (priorKnownBalance !== null) {
          priorKnownBalance = roundMoney(priorKnownBalance + tx.credit - tx.debit);
        }
      }
    } else {
      ordered.push(...group);
      for (const tx of group) {
        if (typeof tx.balance === 'number' && Number.isFinite(tx.balance)) {
          priorKnownBalance = tx.balance;
        } else if (priorKnownBalance !== null) {
          priorKnownBalance = roundMoney(priorKnownBalance + tx.credit - tx.debit);
        }
      }
    }

    i = j;
  }

  return ordered;
}

/**
 * Pure, evidence-backed balance reconciliation audit per account.
 * - Expected closing balance = Opening balance + Credits - Debits.
 * - Actual balance uses ONLY available printed statement balances (never invented).
 * - Flags potential duplicates, running-balance missing-transaction gaps (strictly with
 *   supporting before/after rows and exact delta math), unmatched rows, and unresolved variance.
 */
export function computeAccountBalanceReconciliation(
  accounts: BankAccount[],
  transactions: Transaction[]
): BalanceReconciliationSummary {
  const results: AccountBalanceReconciliation[] = [];

  for (const acc of accounts) {
    const openingBalance = roundMoney(Number(acc.openingBalance) || 0);
    const accTxs = orderAccountTransactionsForReconciliation(
      transactions.filter((t) => t.accountId === acc.id),
      openingBalance
    );
    let totalCredits = 0;
    let totalDebits = 0;
    for (const tx of accTxs) {
      totalCredits += tx.credit;
      totalDebits += tx.debit;
    }
    totalCredits = roundMoney(totalCredits);
    totalDebits = roundMoney(totalDebits);
    const expectedClosingBalance = roundMoney(openingBalance + totalCredits - totalDebits);

    // 1. Detect potential duplicate transactions within the same account
    const potentialDuplicates: ReconciliationDuplicateCandidate[] = [];
    const duplicateSecondaryIds = new Set<string>();
    const duplicatePairBySecondary = new Map<string, ReconciliationDuplicateCandidate>();

    for (let i = 0; i < accTxs.length; i++) {
      const a = accTxs[i];
      if (duplicateSecondaryIds.has(a.id)) continue;
      const amtA = a.debit > 0 ? a.debit : a.credit;
      const dirA: 'debit' | 'credit' = a.debit > 0 ? 'debit' : 'credit';
      if (amtA <= 0) continue;

      for (let j = i + 1; j < accTxs.length; j++) {
        const b = accTxs[j];
        if (duplicateSecondaryIds.has(b.id)) continue;
        const dayDiff = daysBetweenIso(a.date, b.date);
        if (dayDiff > 1) break; // sorted by date, so no further matches for i

        const amtB = b.debit > 0 ? b.debit : b.credit;
        const dirB: 'debit' | 'credit' = b.debit > 0 ? 'debit' : 'credit';
        if (dirA !== dirB || Math.abs(amtA - amtB) > 0.01) continue;

        if (areNarrationsSimilarForDuplicate(a, b)) {
          const dup: ReconciliationDuplicateCandidate = {
            txAId: a.id,
            txBId: b.id,
            dateA: a.date,
            dateB: b.date,
            amount: roundMoney(amtA),
            direction: dirA,
            narrationA: a.originalNarration,
            narrationB: b.originalNarration,
            netBalanceImpact: roundMoney(dirA === 'credit' ? amtA : -amtA),
            reason:
              a.dedupeHash === b.dedupeHash
                ? 'Identical transaction fingerprint (same account, date, amount, and narration)'
                : dayDiff === 0
                  ? 'Same date, exact amount, and matching beneficiary/narration'
                  : 'Adjacent date (±1 day), exact amount, and matching beneficiary/narration',
          };
          potentialDuplicates.push(dup);
          duplicateSecondaryIds.add(b.id);
          duplicatePairBySecondary.set(b.id, dup);
          break;
        }
      }
    }

    // 2. Locate available printed statement balances (NEVER invent if unavailable)
    const anchoredIndices: number[] = [];
    for (let i = 0; i < accTxs.length; i++) {
      if (typeof accTxs[i].balance === 'number' && Number.isFinite(accTxs[i].balance)) {
        anchoredIndices.push(i);
      }
    }

    const lastAnchorIdx = anchoredIndices.length > 0 ? anchoredIndices[anchoredIndices.length - 1] : -1;
    const actualStatementBalance =
      lastAnchorIdx >= 0 ? roundMoney(accTxs[lastAnchorIdx].balance!) : null;
    const latestStatementDate = lastAnchorIdx >= 0 ? accTxs[lastAnchorIdx].date : null;
    const difference =
      actualStatementBalance !== null
        ? roundMoney(actualStatementBalance - expectedClosingBalance)
        : null;

    // 3. Check running-balance continuity to detect possible missing transactions & unmatched rows
    const possibleMissingTransactions: ReconciliationMissingGap[] = [];
    const unmatchedTransactions: ReconciliationUnmatchedTx[] = [];
    const unmatchedIdSet = new Set<string>();
    let openingBalanceDiscrepancy: number | null = null;
    let duplicateExplainedDelta = 0;

    if (anchoredIndices.length > 0) {
      // Check opening balance alignment against the first printed running balance
      const firstIdx = anchoredIndices[0];
      let creditsUpToFirst = 0;
      let debitsUpToFirst = 0;
      for (let k = 0; k <= firstIdx; k++) {
        creditsUpToFirst += accTxs[k].credit;
        debitsUpToFirst += accTxs[k].debit;
      }
      const expectedFirstBal = roundMoney(openingBalance + creditsUpToFirst - debitsUpToFirst);
      const actualFirstBal = roundMoney(accTxs[firstIdx].balance!);
      const firstDelta = roundMoney(actualFirstBal - expectedFirstBal);
      if (Math.abs(firstDelta) > 0.01) {
        openingBalanceDiscrepancy = firstDelta;
      }

      // Check consecutive balance-anchored rows
      for (let aPos = 1; aPos < anchoredIndices.length; aPos++) {
        const prevIdx = anchoredIndices[aPos - 1];
        const currIdx = anchoredIndices[aPos];
        const prevTx = accTxs[prevIdx];
        const currTx = accTxs[currIdx];

        let spanCredits = 0;
        let spanDebits = 0;
        for (let k = prevIdx + 1; k <= currIdx; k++) {
          spanCredits += accTxs[k].credit;
          spanDebits += accTxs[k].debit;
        }

        const expectedCurrBal = roundMoney(prevTx.balance! + spanCredits - spanDebits);
        const actualCurrBal = roundMoney(currTx.balance!);
        const gapDelta = roundMoney(actualCurrBal - expectedCurrBal);

        if (Math.abs(gapDelta) > 0.01) {
          // Check if currTx is an already-detected duplicate whose extra amount explains this exact jump
          const dupEntry = duplicatePairBySecondary.get(currTx.id);
          if (
            dupEntry &&
            currIdx === prevIdx + 1 &&
            Math.abs(gapDelta - -dupEntry.netBalanceImpact) <= 0.01
          ) {
            duplicateExplainedDelta = roundMoney(duplicateExplainedDelta + gapDelta);
          } else {
            possibleMissingTransactions.push({
              beforeTxId: prevTx.id,
              afterTxId: currTx.id,
              beforeDate: prevTx.date,
              afterDate: currTx.date,
              previousBalance: roundMoney(prevTx.balance!),
              expectedBalance: expectedCurrBal,
              actualBalance: actualCurrBal,
              missingDelta: gapDelta,
              direction: gapDelta > 0 ? 'missing_credit' : 'missing_debit',
              explanation:
                gapDelta > 0
                  ? `Running balance jumped by +₹${Math.abs(gapDelta).toLocaleString('en-IN')} between ${prevTx.date} and ${currTx.date} (expected ₹${expectedCurrBal.toLocaleString('en-IN')}, statement shows ₹${actualCurrBal.toLocaleString('en-IN')}).`
                  : `Running balance dropped by ₹${Math.abs(gapDelta).toLocaleString('en-IN')} more than recorded between ${prevTx.date} and ${currTx.date} (expected ₹${expectedCurrBal.toLocaleString('en-IN')}, statement shows ₹${actualCurrBal.toLocaleString('en-IN')}).`,
            });
          }

          if (!unmatchedIdSet.has(currTx.id)) {
            unmatchedIdSet.add(currTx.id);
            unmatchedTransactions.push({
              txId: currTx.id,
              date: currTx.date,
              beneficiary: currTx.beneficiary,
              debit: currTx.debit,
              credit: currTx.credit,
              reason: dupEntry
                ? 'Potential duplicate transaction shifts ledger balance away from statement balance'
                : 'Running balance discontinuity detected at this statement row',
            });
          }
        }
      }

      // Flag any transactions without a printed statement balance when this account does have statement balances
      for (const tx of accTxs) {
        if (
          (tx.balance === undefined || !Number.isFinite(tx.balance)) &&
          !unmatchedIdSet.has(tx.id)
        ) {
          unmatchedIdSet.add(tx.id);
          unmatchedTransactions.push({
            txId: tx.id,
            date: tx.date,
            beneficiary: tx.beneficiary,
            debit: tx.debit,
            credit: tx.credit,
            reason: 'Missing printed running balance on transaction row',
          });
        }
      }
    } else if (potentialDuplicates.length > 0) {
      // No printed balances, still flag duplicate secondary rows as unmatched review items
      for (const dup of potentialDuplicates) {
        const dupTx = accTxs.find((t) => t.id === dup.txBId);
        if (dupTx && !unmatchedIdSet.has(dupTx.id)) {
          unmatchedIdSet.add(dupTx.id);
          unmatchedTransactions.push({
            txId: dupTx.id,
            date: dupTx.date,
            beneficiary: dupTx.beneficiary,
            debit: dupTx.debit,
            credit: dupTx.credit,
            reason: dup.reason,
          });
        }
      }
    }

    // Also handle duplicates that occur when printed balance wasn't duplicated on the duplicate row
    // (e.g., duplicate row has no balance, or occurs after last anchored row)
    if (difference !== null) {
      const missingDeltaSum = roundMoney(
        possibleMissingTransactions.reduce((s, g) => s + g.missingDelta, 0)
      );
      let remainingAfterGaps = roundMoney(difference - missingDeltaSum - duplicateExplainedDelta);
      for (const dup of potentialDuplicates) {
        const dupTx = accTxs.find((t) => t.id === dup.txBId);
        if (!dupTx || typeof dupTx.balance === 'number') continue;
        // If removing this unanchored duplicate reduces |remaining|, count it as explained by duplicate
        const candidateExplanation = -dup.netBalanceImpact;
        if (
          Math.abs(remainingAfterGaps - candidateExplanation) < Math.abs(remainingAfterGaps) - 0.01
        ) {
          duplicateExplainedDelta = roundMoney(duplicateExplainedDelta + candidateExplanation);
          remainingAfterGaps = roundMoney(remainingAfterGaps - candidateExplanation);
        }
      }
    }

    const totalMissingDelta = roundMoney(
      possibleMissingTransactions.reduce((s, g) => s + g.missingDelta, 0)
    );
    const openingExplainedDelta = openingBalanceDiscrepancy ?? 0;
    const unresolvedAmount =
      difference !== null
        ? roundMoney(
            difference - openingExplainedDelta - totalMissingDelta - duplicateExplainedDelta
          )
        : null;

    const status: AccountBalanceReconciliation['status'] =
      actualStatementBalance === null
        ? 'unavailable'
        : Math.abs(difference ?? 0) <= 0.01 &&
            possibleMissingTransactions.length === 0 &&
            potentialDuplicates.length === 0
          ? 'reconciled'
          : 'mismatch';

    results.push({
      accountId: acc.id,
      bankName: acc.bankName,
      customName: acc.customName,
      openingBalance,
      totalCredits,
      totalDebits,
      expectedClosingBalance,
      actualStatementBalance,
      latestStatementDate,
      difference,
      openingBalanceDiscrepancy,
      unmatchedTransactions,
      potentialDuplicates,
      possibleMissingTransactions,
      unresolvedAmount,
      status,
      transactionCount: accTxs.length,
    });
  }

  const totalExpectedBalance = roundMoney(
    results.reduce((s, a) => s + a.expectedClosingBalance, 0)
  );
  const withActual = results.filter((a) => a.actualStatementBalance !== null);
  const totalActualStatementBalance =
    withActual.length === results.length && results.length > 0
      ? roundMoney(withActual.reduce((s, a) => s + (a.actualStatementBalance || 0), 0))
      : withActual.length > 0
        ? roundMoney(withActual.reduce((s, a) => s + (a.actualStatementBalance || 0), 0))
        : null;
  const totalDifference =
    withActual.length > 0
      ? roundMoney(withActual.reduce((s, a) => s + (a.difference || 0), 0))
      : null;
  const totalUnresolvedAmount =
    withActual.length > 0
      ? roundMoney(withActual.reduce((s, a) => s + (a.unresolvedAmount || 0), 0))
      : null;

  return {
    accounts: results,
    totalExpectedBalance,
    totalActualStatementBalance,
    totalDifference,
    totalUnresolvedAmount,
    reconciledAccountCount: results.filter((a) => a.status === 'reconciled').length,
    mismatchAccountCount: results.filter((a) => a.status === 'mismatch').length,
    unavailableAccountCount: results.filter((a) => a.status === 'unavailable').length,
    totalPotentialDuplicates: results.reduce((s, a) => s + a.potentialDuplicates.length, 0),
    totalPossibleMissingGaps: results.reduce(
      (s, a) => s + a.possibleMissingTransactions.length,
      0
    ),
    totalUnmatchedTransactions: results.reduce((s, a) => s + a.unmatchedTransactions.length, 0),
  };
}
