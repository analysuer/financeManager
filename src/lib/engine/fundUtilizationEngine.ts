import type {
  BankAccount,
  Entity,
  FinancialClassification,
  FundAllocationMethod,
  LoanRecord,
  LoanRepayment,
  Transaction,
  TransactionType,
} from '../../types/finance';
import {
  computeAccountBalanceReconciliation,
  computeBorrowerConsolidatedLoans,
  getClassificationLabel,
  getClassificationMeta,
  getEffectiveClassification,
  isInternalTransferTx,
  type AccountBalanceReconciliation,
  type BalanceReconciliationSummary,
  type ReconciliationDuplicateCandidate,
  type ReconciliationMissingGap,
  type ReconciliationUnmatchedTx,
} from './accountingEngine';
import { resolveTransactionEntity } from './beneficiaryCore';
import { daysBetweenIso } from '../utils';

export const FUND_ALLOCATION_METHOD_STORAGE_KEY = 'banklens-fund-allocation-method-v1';

export function loadFundAllocationMethod(): FundAllocationMethod {
  if (typeof window === 'undefined' || !window.localStorage) return 'fifo';
  try {
    const saved = window.localStorage.getItem(FUND_ALLOCATION_METHOD_STORAGE_KEY);
    if (saved === 'proportional' || saved === 'fifo') return saved;
  } catch {
    // Ignore storage read errors
  }
  return 'fifo';
}

export function saveFundAllocationMethod(method: FundAllocationMethod): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.setItem(FUND_ALLOCATION_METHOD_STORAGE_KEY, method);
  } catch {
    // Ignore storage write errors
  }
}

function roundMoney(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

export type FundOriginKind = 'old' | 'new';

export type FundSourceBucketId =
  | 'opening_balance'
  | 'new_incoming'
  | 'family_contribution'
  | 'loan_principal_recovered'
  | 'loan_interest_received'
  | 'money_borrowed'
  | 'investment_redemption'
  | 'internal_transfer'
  | 'unclassified_inflow';

export type FundUtilizationDestinationId =
  | 'personal_expenses'
  | 'credit_card_bill_payments'
  | 'money_lent'
  | 'investments'
  | 'loan_repayments'
  | 'internal_transfers'
  | 'cash_withdrawals'
  | 'other_classified'
  | 'unclassified_outflow';

export interface FundBatchDestinationBreakdown {
  destination: FundUtilizationDestinationId;
  label: string;
  amount: number;
  count: number;
}

export interface FundBatchAllocationUsage {
  txId: string;
  date: string;
  accountId: string;
  accountName: string;
  bankName: string;
  beneficiary: string;
  entityId?: string;
  description: string;
  referenceNo?: string;
  transactionType?: TransactionType;
  categoryId?: string;
  classification: FinancialClassification;
  classificationLabel: string;
  destination: FundUtilizationDestinationId;
  amountAllocated: number;
  eventKind: 'external_outflow' | 'internal_transfer_out';
}

export interface FundBatch {
  id: string;
  sequence: number; // 0 for opening/pre-existing old funds, 1+ for incoming new batches
  origin: FundOriginKind;
  label: string;
  date: string;
  sourceTxId?: string;
  sourceReferenceNo?: string;
  sourceTransactionType?: TransactionType;
  sourceEntityId?: string;
  sourceCategoryId?: string;
  originAccountId: string;
  originAccountName: string;
  originBankName: string;
  sourceClassification: FinancialClassification | 'opening_balance' | 'internal_transfer_in';
  sourceClassificationLabel: string;
  sourceBucket: FundSourceBucketId;
  senderOrDescription: string;
  originalAmount: number;
  utilizedAmount: number; // Allocated to external outflows (or outflows leaving selected single account)
  transferredInternallyAmount: number; // Volume moved across own accounts (not consumed twice)
  remainingAmount: number; // Strictly >= 0
  remainingByAccount: Record<string, number>;
  destinationBreakdown: FundBatchDestinationBreakdown[];
  usages: FundBatchAllocationUsage[];
}

export interface AllocationSlice {
  batchId: string;
  batchLabel: string;
  origin: FundOriginKind;
  sourceClassificationLabel: string;
  amount: number;
}

export interface OutflowAllocationRecord {
  txId: string;
  date: string;
  accountId: string;
  accountName: string;
  bankName: string;
  beneficiary: string;
  entityId?: string;
  description: string;
  originalNarration: string;
  referenceNo?: string;
  transactionType: TransactionType;
  classification: FinancialClassification;
  classificationLabel: string;
  destination: FundUtilizationDestinationId;
  categoryId?: string;
  totalAmount: number;
  fromOldFunds: number;
  fromNewFunds: number;
  unfundedShortfall: number;
  isInternalTransferLeavingScope: boolean;
  slices: AllocationSlice[];
}

export interface BeneficiaryFundSourceSummary {
  key: string;
  entityId?: string;
  beneficiaryName: string;
  transactionCount: number;
  totalPaid: number;
  fromOldFunds: number;
  fromNewFunds: number;
  unfundedShortfall: number;
  sourceBreakdown: Array<{
    batchId: string;
    batchLabel: string;
    origin: FundOriginKind;
    amount: number;
  }>;
}

export interface InternalTransferCarryRecord {
  id: string;
  date: string;
  debitTxId: string;
  creditTxId?: string;
  referenceNo?: string;
  transactionType?: TransactionType;
  fromAccountId: string;
  fromAccountName: string;
  toAccountId?: string;
  toAccountName: string;
  amount: number;
  fromOldFunds: number;
  fromNewFunds: number;
  destinationInScope: boolean;
  slices: AllocationSlice[];
}

export interface FundTimelineEvent {
  id: string;
  date: string;
  eventType:
    | 'opening_pool'
    | 'new_credit_batch'
    | 'outgoing_payment'
    | 'internal_transfer'
    | 'internal_transfer_in';
  txId?: string;
  batchId?: string;
  accountId: string;
  accountName: string;
  bankName: string;
  counterpartyOrTitle: string;
  entityId?: string;
  categoryId?: string;
  referenceNo?: string;
  transactionType?: TransactionType;
  classification?: FinancialClassification | 'opening_balance' | 'internal_transfer_in';
  description: string;
  classificationLabel: string;
  amount: number;
  fromOldFunds: number;
  fromNewFunds: number;
  unfundedShortfall: number;
  slices: AllocationSlice[];
  oldFundsRemainingAfter: number;
  newFundsRemainingAfter: number;
  totalBalanceAfter: number;
}

export interface FundSourceCategorySummary {
  id: FundSourceBucketId;
  label: string;
  note: string;
  isIncome: boolean;
  isUnresolved: boolean;
  batchCount: number;
  originalAmount: number;
  utilizedAmount: number;
  remainingAmount: number;
  txIds: string[];
}

export interface FundUtilizationDestinationSummary {
  id: FundUtilizationDestinationId;
  label: string;
  note: string;
  isExpense: boolean;
  isUnresolved: boolean;
  transactionCount: number;
  totalAmount: number;
  fromOldFunds: number;
  fromNewFunds: number;
  unfundedShortfall: number;
  txIds: string[];
}

export interface PersonLendingHistoryEvent {
  id: string;
  date: string;
  kind: 'disbursement' | 'principal_recovery' | 'interest_credit';
  amount: number;
  accountId?: string;
  accountName: string;
  txId?: string;
  loanId?: string;
  referenceNo?: string;
  transactionType?: TransactionType;
  categoryId?: string;
  description: string;
  fromOldFunds: number;
  fromNewFunds: number;
  isLinkedLoanRecord: boolean;
}

export interface PersonLendingFlowSummary {
  key: string;
  borrowerName: string;
  entityId?: string;
  totalLent: number;
  principalRecovered: number;
  outstandingReceivables: number;
  interestCredits: number;
  fundedFromOld: number;
  fundedFromNew: number;
  unfundedShortfall: number;
  loanRecordCount: number;
  unlinkedTxCount: number;
  history: PersonLendingHistoryEvent[];
}

export interface FundLendingIntegration {
  totalLent: number; // Receivable asset — NEVER an expense
  principalRecovered: number; // Capital recovery — NEVER income
  outstandingReceivables: number;
  interestCredits: number; // Separate from principal recovery — counts as income
  fundedFromOld: number;
  fundedFromNew: number;
  personCount: number;
  persons: PersonLendingFlowSummary[];
}

export interface FundUnresolvedItem {
  id: string;
  kind:
    | 'unclassified_inflow'
    | 'unclassified_outflow'
    | 'unfunded_shortfall'
    | 'potential_duplicate'
    | 'possible_missing_gap'
    | 'opening_discrepancy'
    | 'unmatched_row';
  accountId: string;
  accountName: string;
  date?: string;
  amount: number;
  title: string;
  explanation: string;
  txId?: string;
}

export interface FundUnresolvedSummary {
  unclassifiedInflowCount: number;
  unclassifiedInflowAmount: number;
  unclassifiedOutflowCount: number;
  unclassifiedOutflowAmount: number;
  unfundedShortfall: number;
  potentialDuplicateCount: number;
  possibleMissingGapCount: number;
  unmatchedTransactionCount: number;
  unallocatedRemainingBalance: number;
  totalUnresolvedMovementVolume: number;
  items: FundUnresolvedItem[];
}

export interface MoneyFlowPipelineSummary {
  moneyReceived: {
    openingOldFunds: number;
    newExternalInflows: number;
    internalTransfersInFromOutside: number;
    totalPoolAvailable: number;
  };
  fundAllocation: {
    method: FundAllocationMethod;
    methodLabel: string;
    oldFundsAllocated: number;
    newFundsAllocated: number;
    totalAllocatedOutflows: number;
    internalTransfersCarried: number;
    unfundedShortfall: number;
  };
  moneyUsed: {
    personalExpenses: number;
    creditCardBillPayments: number;
    moneyLent: number;
    investments: number;
    loanRepayments: number;
    cashWithdrawals: number;
    otherClassified: number;
    internalTransfersLeavingScope: number;
    unclassifiedOutflows: number;
    totalExternalOutflows: number;
  };
  remainingBalance: {
    oldFundsRemaining: number;
    newFundsRemaining: number;
    allocatedRemainingTotal: number;
    expectedLedgerBalance: number;
    actualStatementBalance: number | null;
    statementDifference: number | null;
    statementStatus: 'reconciled' | 'mismatch' | 'unavailable';
  };
}

export interface AccountReconciliationRow {
  accountId: string;
  bankName: string;
  customName: string;
  openingBalance: number;
  previouslyAvailable: number;
  newExternalCredits: number;
  internalTransfersIn: number;
  internalTransfersOut: number;
  externalOutflows: number;
  oldFundsRemaining: number;
  newFundsRemaining: number;
  calculatedRemainingFunds: number;
  actualLedgerBalance: number;
  expectedClosingBalance: number;
  actualStatementBalance: number | null;
  latestStatementBalance?: number;
  latestStatementBalanceDate?: string;
  statementDifference: number | null;
  openingBalanceDiscrepancy: number | null;
  potentialDuplicates: ReconciliationDuplicateCandidate[];
  possibleMissingTransactions: ReconciliationMissingGap[];
  unmatchedTransactions: ReconciliationUnmatchedTx[];
  unresolvedAmount: number | null;
  statementStatus: 'reconciled' | 'mismatch' | 'unavailable';
  explanationLines: string[];
  unfundedShortfall: number;
  variance: number; // calculatedRemainingFunds - actualLedgerBalance
  isReconciled: boolean;
}

export interface FundUtilizationMetrics {
  previouslyAvailableFunds: number; // Opening + pre-cutoff balance (Old Funds)
  newFundsReceived: number; // External incoming credit batches in analysis window
  totalAvailablePool: number; // previouslyAvailableFunds + newFundsReceived
  oldFundsUtilized: number;
  newFundsUtilized: number;
  totalFundsUtilized: number;
  oldFundsRemaining: number;
  newFundsRemaining: number;
  totalUnallocatedFunds: number; // oldFundsRemaining + newFundsRemaining
  totalCurrentBankBalance: number; // Actual bank balance across scoped accounts
  internalTransfersMoved: number;
  internalTransfersLeavingScope: number;
  unfundedShortfall: number;
  reconciliationVariance: number;
  isFullyReconciled: boolean;
  statementReconciliationStatus: 'reconciled' | 'mismatch' | 'unavailable';
  actualStatementBalance: number | null;
  statementDifference: number | null;
  hasDuplicates: boolean;
  hasMissingGaps: boolean;
}

export interface FundUtilizationAnalysis {
  method: FundAllocationMethod;
  methodologyNote: string;
  scopeAccountId: string;
  isMultiAccountScope: boolean;
  cutoffDate?: string;
  dateTo?: string;
  anchorTxId?: string;
  metrics: FundUtilizationMetrics;
  pipeline: MoneyFlowPipelineSummary;
  sourceBreakdown: FundSourceCategorySummary[];
  utilizationBreakdown: FundUtilizationDestinationSummary[];
  unresolvedSummary: FundUnresolvedSummary;
  lendingIntegration: FundLendingIntegration;
  balanceAudit: BalanceReconciliationSummary;
  batches: FundBatch[];
  outflows: OutflowAllocationRecord[];
  beneficiarySummaries: BeneficiaryFundSourceSummary[];
  internalTransfers: InternalTransferCarryRecord[];
  timeline: FundTimelineEvent[];
  reconciliation: AccountReconciliationRow[];
}

export interface ComputeFundUtilizationParams {
  accounts: BankAccount[];
  transactions: Transaction[];
  entities?: Entity[];
  loans?: LoanRecord[];
  loanRepayments?: LoanRepayment[];
  method: FundAllocationMethod;
  selectedAccountId?: string; // 'all' or specific accountId
  cutoffDate?: string; // Optional YYYY-MM-DD: balance before this date is treated as Old Funds
  dateFrom?: string; // Optional YYYY-MM-DD alias for cutoffDate
  dateTo?: string; // Optional YYYY-MM-DD inclusive upper bound
  anchorTxId?: string; // Optional incoming credit txId: everything before this tx is Old Funds; this tx & later credits are New Funds
}

export interface FundFlowViewFilters {
  transactionType?: TransactionType | 'all';
  personKey?: string; // 'all' | 'ent:<id>' | 'name:<lower>'
  categoryId?: string; // 'all' | 'uncategorized' | categoryId
}

export interface FilteredFundFlowView {
  isFiltered: boolean;
  matchingBatchCount: number;
  matchingOutflowCount: number;
  matchingOutflowAmount: number;
  matchingFromOldFunds: number;
  matchingFromNewFunds: number;
  matchingUnfundedShortfall: number;
  batches: FundBatch[];
  outflows: OutflowAllocationRecord[];
  utilizationBreakdown: FundUtilizationDestinationSummary[];
  beneficiarySummaries: BeneficiaryFundSourceSummary[];
  timeline: FundTimelineEvent[];
  lendingPersons: PersonLendingFlowSummary[];
}

interface InternalBatchState {
  batch: FundBatch;
  balancesByAccount: Map<string, number>;
}

const SOURCE_BUCKET_META: Record<
  FundSourceBucketId,
  { label: string; note: string; isIncome: boolean; isUnresolved: boolean }
> = {
  opening_balance: {
    label: 'Opening / Previously Available Funds',
    note: 'Pre-existing Old Funds balance (never counted as income)',
    isIncome: false,
    isUnresolved: false,
  },
  new_incoming: {
    label: 'New Incoming Funds',
    note: 'Salary, business income, and owner capital receipts',
    isIncome: true,
    isUnresolved: false,
  },
  family_contribution: {
    label: 'Family Contributions',
    note: 'Support or contributions from family (tracked separately, not salary/business income)',
    isIncome: false,
    isUnresolved: false,
  },
  loan_principal_recovered: {
    label: 'Loan Principal Recovered',
    note: 'Returned principal from borrowers (reduces receivables, never counted as income)',
    isIncome: false,
    isUnresolved: false,
  },
  loan_interest_received: {
    label: 'Interest Credits',
    note: 'Loan & bank interest earned (separate from principal recovery, counts as income)',
    isIncome: true,
    isUnresolved: false,
  },
  money_borrowed: {
    label: 'Money Borrowed',
    note: 'Personal loans or borrowings received (liability, not income)',
    isIncome: false,
    isUnresolved: false,
  },
  investment_redemption: {
    label: 'Investment Redemptions',
    note: 'Maturity or redemption proceeds (not automatically counted as income)',
    isIncome: false,
    isUnresolved: false,
  },
  internal_transfer: {
    label: 'Internal Transfers (Own Accounts)',
    note: 'Own-account credits from outside selected account scope (not income)',
    isIncome: false,
    isUnresolved: false,
  },
  unclassified_inflow: {
    label: 'Unclassified Incoming Funds',
    note: 'Needs classification review — excluded from income until confirmed',
    isIncome: false,
    isUnresolved: true,
  },
};

const DESTINATION_META: Record<
  FundUtilizationDestinationId,
  { label: string; note: string; isExpense: boolean; isUnresolved: boolean }
> = {
  personal_expenses: {
    label: 'Personal Expenses & Bank Charges',
    note: 'Confirmed personal spending and bank fees',
    isExpense: true,
    isUnresolved: false,
  },
  credit_card_bill_payments: {
    label: 'Credit Card Bill Payments',
    note: 'Counted once as personal expense (underlying card EMIs not double-counted)',
    isExpense: true,
    isUnresolved: false,
  },
  money_lent: {
    label: 'Money Lent to People',
    note: 'Receivable asset — excluded from personal expenses',
    isExpense: false,
    isUnresolved: false,
  },
  investments: {
    label: 'Investments',
    note: 'Capital deployed into assets — excluded from personal expenses',
    isExpense: false,
    isUnresolved: false,
  },
  loan_repayments: {
    label: 'Loan Repayments & Personal Loan EMI',
    note: 'Reduces borrowing liabilities — distinct from ordinary personal expenses',
    isExpense: false,
    isUnresolved: false,
  },
  internal_transfers: {
    label: 'Internal Transfers (Own Accounts)',
    note: 'Own-account movement — carried without double-counting, not an expense',
    isExpense: false,
    isUnresolved: false,
  },
  cash_withdrawals: {
    label: 'ATM / Cash Withdrawals',
    note: 'Conversion from bank balance to cash — not automatically an expense',
    isExpense: false,
    isUnresolved: false,
  },
  other_classified: {
    label: 'Other Classified Movements',
    note: 'Credit card EMI schedule entries & other classified outflows',
    isExpense: false,
    isUnresolved: false,
  },
  unclassified_outflow: {
    label: 'Unclassified / Unresolved Outflows',
    note: 'Needs classification review — shown separately without guessing purpose',
    isExpense: false,
    isUnresolved: true,
  },
};

export function mapSourceClassificationToBucket(
  cls: FinancialClassification | 'opening_balance' | 'internal_transfer_in'
): FundSourceBucketId {
  switch (cls) {
    case 'opening_balance':
      return 'opening_balance';
    case 'internal_transfer_in':
    case 'internal_transfer':
      return 'internal_transfer';
    case 'family_contribution':
      return 'family_contribution';
    case 'loan_principal_recovered':
      return 'loan_principal_recovered';
    case 'loan_interest_received':
      return 'loan_interest_received';
    case 'money_borrowed':
      return 'money_borrowed';
    case 'investment_redemption':
      return 'investment_redemption';
    case 'actual_income':
    case 'capital_introduced':
      return 'new_incoming';
    case 'unclassified':
    default:
      return 'unclassified_inflow';
  }
}

export function mapOutflowClassificationToDestination(
  cls: FinancialClassification
): FundUtilizationDestinationId {
  switch (cls) {
    case 'actual_expense':
    case 'bank_charges':
      return 'personal_expenses';
    case 'credit_card_bill_payment':
      return 'credit_card_bill_payments';
    case 'money_lent':
      return 'money_lent';
    case 'investment':
      return 'investments';
    case 'loan_principal_repaid':
    case 'personal_loan_emi':
      return 'loan_repayments';
    case 'internal_transfer':
      return 'internal_transfers';
    case 'cash_withdrawal':
      return 'cash_withdrawals';
    case 'credit_card_emi':
    case 'capital_introduced':
    case 'actual_income':
    case 'family_contribution':
    case 'loan_principal_recovered':
    case 'loan_interest_received':
    case 'investment_redemption':
    case 'money_borrowed':
      return 'other_classified';
    case 'unclassified':
    default:
      return 'unclassified_outflow';
  }
}

/**
 * Matches paired internal transfer legs (debit leg -> credit leg) across accounts using:
 * 1. Direct `transferPairId === partner.id` links
 * 2. Shared `transferPairId` group IDs (created by `transferDetector.ts` confirmInternalTransfer)
 * 3. Conservative amount + date proximity fallback (<= 3 days)
 */
function buildInternalTransferPairs(
  allTransactions: Transaction[]
): {
  debitToCredit: Map<string, Transaction>;
  creditToDebit: Map<string, Transaction>;
} {
  const debitToCredit = new Map<string, Transaction>();
  const creditToDebit = new Map<string, Transaction>();

  const txById = new Map(allTransactions.map((t) => [t.id, t]));
  const transferTxs = allTransactions.filter((t) => isInternalTransferTx(t));

  // Pass 1a: Direct transferPairId -> partner tx.id links
  for (const tx of transferTxs) {
    if (!tx.transferPairId) continue;
    const partner = txById.get(tx.transferPairId);
    if (!partner || partner.accountId === tx.accountId) continue;
    if (tx.debit > 0 && partner.credit > 0 && !debitToCredit.has(tx.id) && !creditToDebit.has(partner.id)) {
      debitToCredit.set(tx.id, partner);
      creditToDebit.set(partner.id, tx);
    } else if (tx.credit > 0 && partner.debit > 0 && !debitToCredit.has(partner.id) && !creditToDebit.has(tx.id)) {
      debitToCredit.set(partner.id, tx);
      creditToDebit.set(tx.id, partner);
    }
  }

  // Pass 1b: Shared transferPairId group links (e.g. 'pair_xxx' assigned to both legs by transferDetector.ts)
  const sharedPairGroups = new Map<string, Transaction[]>();
  for (const tx of transferTxs) {
    if (!tx.transferPairId) continue;
    if (debitToCredit.has(tx.id) || creditToDebit.has(tx.id)) continue;
    const list = sharedPairGroups.get(tx.transferPairId) || [];
    list.push(tx);
    sharedPairGroups.set(tx.transferPairId, list);
  }
  for (const legs of sharedPairGroups.values()) {
    const debitLeg = legs.find((l) => l.debit > 0);
    const creditLeg = legs.find((l) => l.credit > 0 && debitLeg && l.accountId !== debitLeg.accountId);
    if (debitLeg && creditLeg && !debitToCredit.has(debitLeg.id) && !creditToDebit.has(creditLeg.id)) {
      debitToCredit.set(debitLeg.id, creditLeg);
      creditToDebit.set(creditLeg.id, debitLeg);
    }
  }

  // Pass 2: Fallback pairing for confirmed internal transfers missing explicit transferPairId
  const unpairedDebits = transferTxs
    .filter((t) => t.debit > 0 && !debitToCredit.has(t.id))
    .sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  const unpairedCredits = transferTxs
    .filter((t) => t.credit > 0 && !creditToDebit.has(t.id))
    .sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));

  for (const d of unpairedDebits) {
    let bestCredit: Transaction | null = null;
    let bestDays = Infinity;
    for (const c of unpairedCredits) {
      if (creditToDebit.has(c.id)) continue;
      if (c.accountId === d.accountId) continue;
      if (Math.abs(d.debit - c.credit) > 0.01) continue;
      const diff = daysBetweenIso(d.date, c.date);
      if (diff <= 3 && diff < bestDays) {
        bestDays = diff;
        bestCredit = c;
      }
    }
    if (bestCredit) {
      debitToCredit.set(d.id, bestCredit);
      creditToDebit.set(bestCredit.id, d);
    }
  }

  return { debitToCredit, creditToDebit };
}

/**
 * Deterministic chronological ordering for fund flow:
 * 1. Date ascending
 * 2. On the same date:
 *    - External credits (priority 0) become available first
 *    - Internal transfer debit legs (priority 1) execute before their paired credit legs (priority 2)
 *    - External debits (priority 3) spend after same-day credits & transfers settle
 * 3. Stable tie-break on createdAt then id (and anchorTxId comes before other credits on same date if anchored)
 */
function sortTransactionsChronologically(
  txs: Transaction[],
  anchorTxId?: string
): Transaction[] {
  const priorityOf = (tx: Transaction): number => {
    const isTransfer = isInternalTransferTx(tx);
    if (!isTransfer && tx.credit > 0) return 0;
    if (isTransfer && tx.debit > 0) return 1;
    if (isTransfer && tx.credit > 0) return 2;
    return 3;
  };

  return [...txs].sort((a, b) => {
    if (a.date !== b.date) return a.date.localeCompare(b.date);
    if (anchorTxId) {
      if (a.id === anchorTxId && b.id !== anchorTxId) return -1;
      if (b.id === anchorTxId && a.id !== anchorTxId) return 1;
    }
    const pa = priorityOf(a);
    const pb = priorityOf(b);
    if (pa !== pb) return pa - pb;
    const ca = a.createdAt || '';
    const cb = b.createdAt || '';
    if (ca !== cb) return ca.localeCompare(cb);
    return a.id.localeCompare(b.id);
  });
}

function getBatchAccountBalance(state: InternalBatchState, accountId: string): number {
  return roundMoney(Math.max(0, state.balancesByAccount.get(accountId) || 0));
}

function setBatchAccountBalance(state: InternalBatchState, accountId: string, amount: number): void {
  const clamped = roundMoney(Math.max(0, amount));
  if (clamped <= 0.0001) {
    state.balancesByAccount.delete(accountId);
  } else {
    state.balancesByAccount.set(accountId, clamped);
  }
}

function getBatchTotalRemaining(state: InternalBatchState): number {
  let sum = 0;
  for (const val of state.balancesByAccount.values()) {
    sum += Math.max(0, val);
  }
  return roundMoney(sum);
}

/**
 * Draws an amount from available batches sitting inside `accountId` using FIFO or Proportional method.
 * Guarantees NO batch balance ever goes negative and returns exact allocation slices + any unfunded shortfall.
 */
function drawFromAccountBatches(
  batchStates: InternalBatchState[],
  accountId: string,
  requestedAmount: number,
  method: FundAllocationMethod
): {
  slices: AllocationSlice[];
  drawnByState: Array<{ state: InternalBatchState; amount: number }>;
  totalDrawn: number;
  unfundedShortfall: number;
} {
  const amount = roundMoney(Math.max(0, requestedAmount));
  if (amount <= 0) {
    return { slices: [], drawnByState: [], totalDrawn: 0, unfundedShortfall: 0 };
  }

  const eligible = batchStates
    .filter((s) => getBatchAccountBalance(s, accountId) > 0.0001)
    .sort((a, b) => a.batch.sequence - b.batch.sequence);

  const totalAvailable = roundMoney(
    eligible.reduce((sum, s) => sum + getBatchAccountBalance(s, accountId), 0)
  );

  if (totalAvailable <= 0.0001) {
    return {
      slices: [],
      drawnByState: [],
      totalDrawn: 0,
      unfundedShortfall: amount,
    };
  }

  const targetDraw = roundMoney(Math.min(amount, totalAvailable));
  const unfundedShortfall = roundMoney(Math.max(0, amount - targetDraw));
  const drawnByState: Array<{ state: InternalBatchState; amount: number }> = [];

  if (method === 'fifo') {
    let remainingNeed = targetDraw;
    for (const state of eligible) {
      if (remainingNeed <= 0.0001) break;
      const avail = getBatchAccountBalance(state, accountId);
      const take = roundMoney(Math.min(avail, remainingNeed));
      if (take > 0) {
        setBatchAccountBalance(state, accountId, avail - take);
        drawnByState.push({ state, amount: take });
        remainingNeed = roundMoney(remainingNeed - take);
      }
    }
  } else {
    // Proportional allocation across all positive batches currently in this account
    const rawShares = eligible.map((state) => {
      const avail = getBatchAccountBalance(state, accountId);
      const exact = (targetDraw * avail) / totalAvailable;
      const rounded = roundMoney(Math.min(avail, exact));
      return { state, avail, take: rounded };
    });

    // Reconcile any +/- 0.01 rounding delta cleanly onto the largest eligible batch with capacity
    const sumRounded = roundMoney(rawShares.reduce((s, r) => s + r.take, 0));
    let residual = roundMoney(targetDraw - sumRounded);

    if (Math.abs(residual) >= 0.005) {
      const byCapacity = [...rawShares].sort((a, b) => b.avail - a.avail);
      for (const item of byCapacity) {
        if (Math.abs(residual) < 0.005) break;
        if (residual > 0) {
          const room = roundMoney(item.avail - item.take);
          const add = roundMoney(Math.min(room, residual));
          if (add > 0) {
            item.take = roundMoney(item.take + add);
            residual = roundMoney(residual - add);
          }
        } else {
          const sub = roundMoney(Math.min(item.take, Math.abs(residual)));
          if (sub > 0) {
            item.take = roundMoney(item.take - sub);
            residual = roundMoney(residual + sub);
          }
        }
      }
    }

    for (const item of rawShares) {
      if (item.take > 0.0001) {
        setBatchAccountBalance(item.state, accountId, item.avail - item.take);
        drawnByState.push({ state: item.state, amount: item.take });
      }
    }
  }

  const slices: AllocationSlice[] = drawnByState.map(({ state, amount: sliceAmt }) => ({
    batchId: state.batch.id,
    batchLabel: state.batch.label,
    origin: state.batch.origin,
    sourceClassificationLabel: state.batch.sourceClassificationLabel,
    amount: sliceAmt,
  }));

  const totalDrawn = roundMoney(drawnByState.reduce((s, d) => s + d.amount, 0));
  return { slices, drawnByState, totalDrawn, unfundedShortfall };
}

function summarizePoolTotals(batchStates: InternalBatchState[]): {
  oldRemaining: number;
  newRemaining: number;
  totalRemaining: number;
} {
  let oldRemaining = 0;
  let newRemaining = 0;
  for (const s of batchStates) {
    const rem = getBatchTotalRemaining(s);
    if (s.batch.origin === 'old') oldRemaining += rem;
    else newRemaining += rem;
  }
  oldRemaining = roundMoney(oldRemaining);
  newRemaining = roundMoney(newRemaining);
  return {
    oldRemaining,
    newRemaining,
    totalRemaining: roundMoney(oldRemaining + newRemaining),
  };
}

function buildBatchDestinationBreakdown(
  usages: FundBatchAllocationUsage[]
): FundBatchDestinationBreakdown[] {
  const agg = new Map<FundUtilizationDestinationId, { amount: number; count: number }>();
  for (const u of usages) {
    const cur = agg.get(u.destination) || { amount: 0, count: 0 };
    cur.amount = roundMoney(cur.amount + u.amountAllocated);
    cur.count += 1;
    agg.set(u.destination, cur);
  }
  return Array.from(agg.entries())
    .map(([destination, val]) => ({
      destination,
      label: DESTINATION_META[destination].label,
      amount: val.amount,
      count: val.count,
    }))
    .sort((a, b) => b.amount - a.amount);
}

function buildSourceBreakdown(batches: FundBatch[]): FundSourceCategorySummary[] {
  const order: FundSourceBucketId[] = [
    'opening_balance',
    'new_incoming',
    'family_contribution',
    'loan_principal_recovered',
    'loan_interest_received',
    'money_borrowed',
    'investment_redemption',
    'internal_transfer',
    'unclassified_inflow',
  ];
  const map = new Map<FundSourceBucketId, FundSourceCategorySummary>();
  for (const id of order) {
    const meta = SOURCE_BUCKET_META[id];
    map.set(id, {
      id,
      label: meta.label,
      note: meta.note,
      isIncome: meta.isIncome,
      isUnresolved: meta.isUnresolved,
      batchCount: 0,
      originalAmount: 0,
      utilizedAmount: 0,
      remainingAmount: 0,
      txIds: [],
    });
  }

  for (const b of batches) {
    const entry = map.get(b.sourceBucket)!;
    entry.batchCount += 1;
    entry.originalAmount = roundMoney(entry.originalAmount + b.originalAmount);
    entry.utilizedAmount = roundMoney(entry.utilizedAmount + b.utilizedAmount);
    entry.remainingAmount = roundMoney(entry.remainingAmount + b.remainingAmount);
    if (b.sourceTxId && !entry.txIds.includes(b.sourceTxId)) {
      entry.txIds.push(b.sourceTxId);
    }
  }

  return order.map((id) => map.get(id)!).filter((row) => row.batchCount > 0 || row.originalAmount > 0);
}

function buildUtilizationBreakdown(
  outflows: OutflowAllocationRecord[],
  inScopeInternalTransfers: InternalTransferCarryRecord[]
): FundUtilizationDestinationSummary[] {
  const order: FundUtilizationDestinationId[] = [
    'personal_expenses',
    'credit_card_bill_payments',
    'money_lent',
    'investments',
    'loan_repayments',
    'internal_transfers',
    'cash_withdrawals',
    'other_classified',
    'unclassified_outflow',
  ];

  const map = new Map<FundUtilizationDestinationId, FundUtilizationDestinationSummary>();
  for (const id of order) {
    const meta = DESTINATION_META[id];
    map.set(id, {
      id,
      label: meta.label,
      note: meta.note,
      isExpense: meta.isExpense,
      isUnresolved: meta.isUnresolved,
      transactionCount: 0,
      totalAmount: 0,
      fromOldFunds: 0,
      fromNewFunds: 0,
      unfundedShortfall: 0,
      txIds: [],
    });
  }

  for (const out of outflows) {
    const entry = map.get(out.destination)!;
    entry.transactionCount += 1;
    entry.totalAmount = roundMoney(entry.totalAmount + out.totalAmount);
    entry.fromOldFunds = roundMoney(entry.fromOldFunds + out.fromOldFunds);
    entry.fromNewFunds = roundMoney(entry.fromNewFunds + out.fromNewFunds);
    entry.unfundedShortfall = roundMoney(entry.unfundedShortfall + out.unfundedShortfall);
    entry.txIds.push(out.txId);
  }

  // Include carried in-scope internal transfers in the internal_transfers visibility row (clearly marked non-expense)
  const xferEntry = map.get('internal_transfers')!;
  for (const tr of inScopeInternalTransfers) {
    if (!tr.destinationInScope) continue;
    xferEntry.transactionCount += 1;
    xferEntry.totalAmount = roundMoney(xferEntry.totalAmount + tr.amount);
    xferEntry.fromOldFunds = roundMoney(xferEntry.fromOldFunds + tr.fromOldFunds);
    xferEntry.fromNewFunds = roundMoney(xferEntry.fromNewFunds + tr.fromNewFunds);
    xferEntry.txIds.push(tr.debitTxId);
  }

  return order
    .map((id) => map.get(id)!)
    .filter((row) => row.transactionCount > 0 || row.totalAmount > 0);
}

/**
 * Integrates existing LoanRecord + LoanRepayment records with any unlinked bank transactions
 * classified as money_lent, loan_principal_recovered, or loan_interest_received.
 * Guarantees:
 * - No double counting between linked LoanRecords/LoanRepayments and bank transactions.
 * - Money lent is NEVER treated as expense.
 * - Principal recovery is NEVER treated as income.
 * - Interest credits are tracked separately from principal recovery.
 */
function buildLendingIntegration(params: {
  accounts: BankAccount[];
  windowTxs: Transaction[];
  allScopedTxsUpToEnd: Transaction[];
  entities: Entity[];
  loans: LoanRecord[];
  loanRepayments: LoanRepayment[];
  outflowsByTxId: Map<string, OutflowAllocationRecord>;
  scopedAccountIds: Set<string>;
  effectiveCutoffDate?: string;
  dateTo?: string;
}): FundLendingIntegration {
  const {
    accounts,
    allScopedTxsUpToEnd,
    entities,
    loans,
    loanRepayments,
    outflowsByTxId,
    scopedAccountIds,
    effectiveCutoffDate,
    dateTo,
  } = params;

  const accountMap = new Map(accounts.map((a) => [a.id, a]));
  const entityMap = new Map(entities.map((e) => [e.id, e]));
  const txMap = new Map(allScopedTxsUpToEnd.map((t) => [t.id, t]));

  const inDateBounds = (date: string): boolean => {
    if (effectiveCutoffDate && date < effectiveCutoffDate) return false;
    if (dateTo && date > dateTo) return false;
    return true;
  };

  // Scope loans to selected accounts and dateTo
  const scopedLoans = loans.filter((l) => {
    if (l.sourceAccountId && !scopedAccountIds.has(l.sourceAccountId)) {
      // Allow if its disbursement tx is in scope
      if (!l.disbursementTxId || !txMap.has(l.disbursementTxId)) return false;
    }
    if (dateTo && l.dateLent > dateTo) return false;
    return true;
  });

  const scopedLoanIds = new Set(scopedLoans.map((l) => l.id));
  const scopedRepayments = loanRepayments.filter((r) => {
    if (!scopedLoanIds.has(r.loanId)) return false;
    if (dateTo && r.date > dateTo) return false;
    return true;
  });

  const linkedDisbTxIds = new Set(
    scopedLoans.map((l) => l.disbursementTxId).filter((id): id is string => Boolean(id))
  );
  const linkedRepayTxIds = new Set(
    scopedRepayments.map((r) => r.transactionId).filter((id): id is string => Boolean(id))
  );

  // Consolidate structured LoanRecords using existing accountingEngine helper
  const borrowerLoans = computeBorrowerConsolidatedLoans(
    scopedLoans,
    scopedRepayments,
    allScopedTxsUpToEnd,
    entities
  );

  const personMap = new Map<string, PersonLendingFlowSummary>();

  for (const b of borrowerLoans) {
    const history: PersonLendingHistoryEvent[] = [];
    let fundedFromOld = 0;
    let fundedFromNew = 0;
    let unfundedShortfall = 0;

    for (const loanSum of b.loans) {
      const disbOutflow = loanSum.loan.disbursementTxId
        ? outflowsByTxId.get(loanSum.loan.disbursementTxId)
        : undefined;
      const oldAmt = disbOutflow?.fromOldFunds || 0;
      const newAmt = disbOutflow?.fromNewFunds || 0;
      const shortAmt = disbOutflow?.unfundedShortfall || 0;
      fundedFromOld = roundMoney(fundedFromOld + oldAmt);
      fundedFromNew = roundMoney(fundedFromNew + newAmt);
      unfundedShortfall = roundMoney(unfundedShortfall + shortAmt);

      const acc = loanSum.loan.sourceAccountId
        ? accountMap.get(loanSum.loan.sourceAccountId)
        : undefined;
      history.push({
        id: `loan_${loanSum.loan.id}`,
        date: loanSum.loan.dateLent,
        kind: 'disbursement',
        amount: loanSum.principalLent,
        accountId: loanSum.loan.sourceAccountId,
        accountName: acc?.customName || loanSum.loan.sourceBankName || 'Manual Loan Record',
        txId: loanSum.loan.disbursementTxId,
        loanId: loanSum.loan.id,
        referenceNo: loanSum.loan.referenceNo || loanSum.disbursementTx?.referenceNo,
        transactionType: loanSum.disbursementTx?.transactionType,
        categoryId: loanSum.disbursementTx?.categoryId,
        description: loanSum.loan.notes || `Loan disbursed to ${b.borrowerName}`,
        fromOldFunds: oldAmt,
        fromNewFunds: newAmt,
        isLinkedLoanRecord: true,
      });

      for (const rep of loanSum.repayments) {
        const repTx = rep.transactionId ? txMap.get(rep.transactionId) : undefined;
        const repAcc = rep.accountId ? accountMap.get(rep.accountId) : undefined;
        if (rep.principalAmount > 0) {
          history.push({
            id: `rep_p_${rep.id}`,
            date: rep.date,
            kind: 'principal_recovery',
            amount: roundMoney(rep.principalAmount),
            accountId: rep.accountId,
            accountName: repAcc?.customName || repTx?.bankName || 'Manual Entry',
            txId: rep.transactionId,
            loanId: loanSum.loan.id,
            referenceNo: rep.referenceNo || repTx?.referenceNo,
            transactionType: repTx?.transactionType,
            categoryId: repTx?.categoryId,
            description: rep.notes || `Principal recovered from ${b.borrowerName}`,
            fromOldFunds: 0,
            fromNewFunds: 0,
            isLinkedLoanRecord: true,
          });
        }
        if (rep.interestAmount > 0) {
          history.push({
            id: `rep_i_${rep.id}`,
            date: rep.date,
            kind: 'interest_credit',
            amount: roundMoney(rep.interestAmount),
            accountId: rep.accountId,
            accountName: repAcc?.customName || repTx?.bankName || 'Manual Entry',
            txId: rep.transactionId,
            loanId: loanSum.loan.id,
            referenceNo: rep.referenceNo || repTx?.referenceNo,
            transactionType: repTx?.transactionType,
            categoryId: repTx?.categoryId,
            description: rep.notes || `Interest received from ${b.borrowerName}`,
            fromOldFunds: 0,
            fromNewFunds: 0,
            isLinkedLoanRecord: true,
          });
        }
      }
    }

    personMap.set(b.key, {
      key: b.key,
      borrowerName: b.borrowerName,
      entityId: b.entityId,
      totalLent: b.totalLent,
      principalRecovered: b.totalPrincipalRecovered,
      outstandingReceivables: b.totalOutstandingPrincipal,
      interestCredits: b.totalInterestReceived,
      fundedFromOld,
      fundedFromNew,
      unfundedShortfall,
      loanRecordCount: b.loanCount,
      unlinkedTxCount: 0,
      history,
    });
  }

  // Merge any unlinked bank transactions classified as lending / principal recovery / loan interest
  for (const tx of allScopedTxsUpToEnd) {
    if (isInternalTransferTx(tx)) continue;
    if (linkedDisbTxIds.has(tx.id) || linkedRepayTxIds.has(tx.id)) continue;

    const cls = getEffectiveClassification(tx);
    const hasSplit =
      tx.loanRepaymentPrincipal !== undefined || tx.loanRepaymentInterest !== undefined;
    const isLendingTx =
      cls === 'money_lent' ||
      cls === 'loan_principal_recovered' ||
      cls === 'loan_interest_received' ||
      hasSplit;
    if (!isLendingTx) continue;

    const resolvedEnt = resolveTransactionEntity(tx, entities, entityMap);
    const canonicalName = resolvedEnt?.name || tx.beneficiary || 'Counterparty';
    const key = resolvedEnt ? `ent:${resolvedEnt.id}` : `name:${canonicalName.trim().toLowerCase()}`;
    const acc = accountMap.get(tx.accountId);
    const accName = acc?.customName || tx.bankName;

    let person = personMap.get(key);
    if (!person) {
      person = {
        key,
        borrowerName: canonicalName,
        entityId: resolvedEnt?.id,
        totalLent: 0,
        principalRecovered: 0,
        outstandingReceivables: 0,
        interestCredits: 0,
        fundedFromOld: 0,
        fundedFromNew: 0,
        unfundedShortfall: 0,
        loanRecordCount: 0,
        unlinkedTxCount: 0,
        history: [],
      };
      personMap.set(key, person);
    }

    person.unlinkedTxCount += 1;

    if (cls === 'money_lent' && tx.debit > 0) {
      const amt = roundMoney(tx.debit);
      const outflow = outflowsByTxId.get(tx.id);
      const oldAmt = outflow?.fromOldFunds || 0;
      const newAmt = outflow?.fromNewFunds || 0;
      const shortAmt = outflow?.unfundedShortfall || 0;

      person.totalLent = roundMoney(person.totalLent + amt);
      person.fundedFromOld = roundMoney(person.fundedFromOld + oldAmt);
      person.fundedFromNew = roundMoney(person.fundedFromNew + newAmt);
      person.unfundedShortfall = roundMoney(person.unfundedShortfall + shortAmt);

      person.history.push({
        id: `tx_lent_${tx.id}`,
        date: tx.date,
        kind: 'disbursement',
        amount: amt,
        accountId: tx.accountId,
        accountName: accName,
        txId: tx.id,
        referenceNo: tx.referenceNo,
        transactionType: tx.transactionType,
        categoryId: tx.categoryId,
        description: tx.description || tx.originalNarration,
        fromOldFunds: oldAmt,
        fromNewFunds: newAmt,
        isLinkedLoanRecord: false,
      });
    } else if (tx.credit > 0) {
      const principalAmt = hasSplit
        ? roundMoney(Math.max(0, tx.loanRepaymentPrincipal || 0))
        : cls === 'loan_principal_recovered'
          ? roundMoney(tx.credit)
          : 0;
      const interestAmt = hasSplit
        ? roundMoney(Math.max(0, tx.loanRepaymentInterest || 0))
        : cls === 'loan_interest_received'
          ? roundMoney(tx.credit)
          : 0;

      if (principalAmt > 0) {
        person.principalRecovered = roundMoney(person.principalRecovered + principalAmt);
        person.history.push({
          id: `tx_rec_${tx.id}`,
          date: tx.date,
          kind: 'principal_recovery',
          amount: principalAmt,
          accountId: tx.accountId,
          accountName: accName,
          txId: tx.id,
          referenceNo: tx.referenceNo,
          transactionType: tx.transactionType,
          categoryId: tx.categoryId,
          description: tx.description || tx.originalNarration,
          fromOldFunds: 0,
          fromNewFunds: 0,
          isLinkedLoanRecord: false,
        });
      }
      if (interestAmt > 0) {
        person.interestCredits = roundMoney(person.interestCredits + interestAmt);
        person.history.push({
          id: `tx_int_${tx.id}`,
          date: tx.date,
          kind: 'interest_credit',
          amount: interestAmt,
          accountId: tx.accountId,
          accountName: accName,
          txId: tx.id,
          referenceNo: tx.referenceNo,
          transactionType: tx.transactionType,
          categoryId: tx.categoryId,
          description: tx.description || tx.originalNarration,
          fromOldFunds: 0,
          fromNewFunds: 0,
          isLinkedLoanRecord: false,
        });
      }
    }
  }

  // Finalize outstanding receivables per person (if unlinked transactions were merged, recompute cleanly)
  const persons = Array.from(personMap.values())
    .map((p) => {
      const computedOutstanding =
        p.unlinkedTxCount > 0
          ? roundMoney(Math.max(0, p.totalLent - p.principalRecovered))
          : p.outstandingReceivables;
      const sortedHistory = [...p.history]
        .filter((h) => inDateBounds(h.date) || p.loanRecordCount > 0 || !effectiveCutoffDate)
        .sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id));
      return {
        ...p,
        outstandingReceivables: computedOutstanding,
        history: sortedHistory,
      };
    })
    .sort((a, b) => b.outstandingReceivables - a.outstandingReceivables || b.totalLent - a.totalLent);

  const totalLent = roundMoney(persons.reduce((s, p) => s + p.totalLent, 0));
  const principalRecovered = roundMoney(persons.reduce((s, p) => s + p.principalRecovered, 0));
  const outstandingReceivables = roundMoney(
    persons.reduce((s, p) => s + p.outstandingReceivables, 0)
  );
  const interestCredits = roundMoney(persons.reduce((s, p) => s + p.interestCredits, 0));
  const fundedFromOld = roundMoney(persons.reduce((s, p) => s + p.fundedFromOld, 0));
  const fundedFromNew = roundMoney(persons.reduce((s, p) => s + p.fundedFromNew, 0));

  return {
    totalLent,
    principalRecovered,
    outstandingReceivables,
    interestCredits,
    fundedFromOld,
    fundedFromNew,
    personCount: persons.length,
    persons,
  };
}

function buildReconciliationExplanationLines(
  audit: AccountBalanceReconciliation,
  unfundedShortfall: number
): string[] {
  const lines: string[] = [];
  lines.push(
    `Expected closing = Opening ₹${audit.openingBalance.toLocaleString('en-IN')} + Credits ₹${audit.totalCredits.toLocaleString('en-IN')} − Debits ₹${audit.totalDebits.toLocaleString('en-IN')} = ₹${audit.expectedClosingBalance.toLocaleString('en-IN')}.`
  );

  if (audit.actualStatementBalance === null) {
    lines.push(
      'Actual statement closing balance is unavailable (no printed running balance found in imported rows; finTrack never invents missing balances).'
    );
  } else if (audit.difference !== null && Math.abs(audit.difference) <= 0.01 && audit.potentialDuplicates.length === 0 && audit.possibleMissingTransactions.length === 0) {
    lines.push(
      `Matches latest printed statement balance (₹${audit.actualStatementBalance.toLocaleString('en-IN')}${audit.latestStatementDate ? ` on ${audit.latestStatementDate}` : ''}) with ₹0 difference.`
    );
  } else if (audit.difference !== null) {
    const sign = audit.difference >= 0 ? '+' : '−';
    lines.push(
      `Difference vs statement balance (₹${audit.actualStatementBalance.toLocaleString('en-IN')}): ${sign}₹${Math.abs(audit.difference).toLocaleString('en-IN')}.`
    );
  }

  if (audit.openingBalanceDiscrepancy !== null && Math.abs(audit.openingBalanceDiscrepancy) > 0.01) {
    const sign = audit.openingBalanceDiscrepancy >= 0 ? '+' : '−';
    lines.push(
      `Opening balance differs from the first printed statement balance by ${sign}₹${Math.abs(audit.openingBalanceDiscrepancy).toLocaleString('en-IN')}.`
    );
  }

  for (const dup of audit.potentialDuplicates) {
    lines.push(
      `Potential duplicate (${dup.dateA}, ₹${dup.amount.toLocaleString('en-IN')} ${dup.direction}): ${dup.reason}.`
    );
  }

  for (const gap of audit.possibleMissingTransactions) {
    lines.push(gap.explanation);
  }

  if (unfundedShortfall > 0.01) {
    lines.push(
      `Unfunded outflow shortfall of ₹${unfundedShortfall.toLocaleString('en-IN')}: recorded debits exceeded tracked available funds (check opening balance or missing prior credit transactions).`
    );
  }

  if (audit.unresolvedAmount !== null && Math.abs(audit.unresolvedAmount) > 0.01) {
    const sign = audit.unresolvedAmount >= 0 ? '+' : '−';
    lines.push(
      `Remaining unresolved variance after identified gaps/duplicates: ${sign}₹${Math.abs(audit.unresolvedAmount).toLocaleString('en-IN')}.`
    );
  }

  return lines;
}

/**
 * Authoritative Old Funds vs New Funds Allocation & Money Flow Engine.
 *
 * Accounting guarantees:
 * - Opening / pre-existing balance is NEVER counted as income.
 * - New incoming credits retain their original financial classification (Salary, Family Contribution,
 *   Loan Principal Recovery, Interest Credit, Borrowed Funds, Investment Redemption, etc.).
 * - All source-to-usage links are explicitly modeled as accounting allocations / estimates
 *   (FIFO default or Proportional) because bank cash is fungible.
 * - Internal transfers between in-scope own accounts carry exact batch slices to the destination account
 *   without duplicating money or counting as expenses.
 * - No fund batch balance can ever become negative.
 * - Reconciles calculated remaining funds against actual ledger balances and evidence-backed statement audit.
 */
export function computeFundUtilization(
  params: ComputeFundUtilizationParams
): FundUtilizationAnalysis {
  const {
    accounts,
    transactions,
    entities = [],
    loans = [],
    loanRepayments = [],
    method,
    selectedAccountId = 'all',
    cutoffDate,
    dateFrom,
    dateTo,
    anchorTxId,
  } = params;

  const isMultiAccountScope = selectedAccountId === 'all';
  const scopedAccounts = isMultiAccountScope
    ? accounts
    : accounts.filter((a) => a.id === selectedAccountId);
  const scopedAccountIds = new Set(scopedAccounts.map((a) => a.id));
  const accountMap = new Map(accounts.map((a) => [a.id, a]));
  const entityMap = new Map(entities.map((e) => [e.id, e]));

  const scopedTxsUpToEnd = transactions.filter((tx) => {
    if (!scopedAccountIds.has(tx.accountId)) return false;
    if (dateTo && tx.date > dateTo) return false;
    return true;
  });
  const sortedScopedTxs = sortTransactionsChronologically(scopedTxsUpToEnd, anchorTxId);

  // Build internal transfer pairs across ALL transactions up to dateTo so we know the real counterparty account
  const allTxsUpToEnd = dateTo
    ? transactions.filter((tx) => tx.date <= dateTo)
    : transactions;
  const { debitToCredit, creditToDebit } = buildInternalTransferPairs(allTxsUpToEnd);

  // Determine which transactions occur BEFORE the analysis window (folded into "Previously Available Old Funds")
  // vs IN the analysis window (tracked batch-by-batch).
  let preWindowTxs: Transaction[] = [];
  let windowTxs: Transaction[] = sortedScopedTxs;
  let effectiveCutoffDate = cutoffDate || dateFrom;

  if (anchorTxId) {
    const anchorIdx = sortedScopedTxs.findIndex((t) => t.id === anchorTxId);
    if (anchorIdx >= 0) {
      preWindowTxs = sortedScopedTxs.slice(0, anchorIdx);
      windowTxs = sortedScopedTxs.slice(anchorIdx);
      effectiveCutoffDate = sortedScopedTxs[anchorIdx].date;
    }
  } else if (effectiveCutoffDate) {
    preWindowTxs = sortedScopedTxs.filter((t) => t.date < effectiveCutoffDate!);
    windowTxs = sortedScopedTxs.filter((t) => t.date >= effectiveCutoffDate!);
  }

  // Step 1: Compute exact per-account starting balance (Previously Available / Old Funds)
  const startingBalanceByAccount = new Map<string, number>();
  const actualLedgerBalanceByAccount = new Map<string, number>();
  const accountFlowStats = new Map<
    string,
    {
      openingBalance: number;
      previouslyAvailable: number;
      newExternalCredits: number;
      internalTransfersIn: number;
      internalTransfersOut: number;
      externalOutflows: number;
      unfundedShortfall: number;
      latestStatementBalance?: number;
      latestStatementBalanceDate?: string;
    }
  >();

  for (const acc of scopedAccounts) {
    const opening = roundMoney(Number(acc.openingBalance) || 0);
    startingBalanceByAccount.set(acc.id, opening);
    actualLedgerBalanceByAccount.set(acc.id, opening);
    accountFlowStats.set(acc.id, {
      openingBalance: opening,
      previouslyAvailable: opening,
      newExternalCredits: 0,
      internalTransfersIn: 0,
      internalTransfersOut: 0,
      externalOutflows: 0,
      unfundedShortfall: 0,
    });
  }

  // Fold pre-window transactions into each account's Previously Available Balance
  for (const tx of preWindowTxs) {
    const prev = startingBalanceByAccount.get(tx.accountId) || 0;
    const next = roundMoney(prev + (tx.credit || 0) - (tx.debit || 0));
    startingBalanceByAccount.set(tx.accountId, next);
    actualLedgerBalanceByAccount.set(tx.accountId, next);
    const stat = accountFlowStats.get(tx.accountId);
    if (stat) {
      stat.previouslyAvailable = next;
      if (tx.balance !== undefined && Number.isFinite(tx.balance)) {
        stat.latestStatementBalance = tx.balance;
        stat.latestStatementBalanceDate = tx.date;
      }
    }
  }

  // Create initial Old Funds batches (one per account with positive starting balance)
  const batchStates: InternalBatchState[] = [];
  const timeline: FundTimelineEvent[] = [];
  const earliestWindowDate = windowTxs[0]?.date || effectiveCutoffDate || '';

  let previouslyAvailableFunds = 0;
  for (const acc of scopedAccounts) {
    const rawStart = startingBalanceByAccount.get(acc.id) || 0;
    const positiveStart = roundMoney(Math.max(0, rawStart));
    previouslyAvailableFunds = roundMoney(previouslyAvailableFunds + positiveStart);

    if (positiveStart > 0) {
      const batchId = `old_opening_${acc.id}`;
      const label =
        preWindowTxs.length > 0
          ? `Previously Available (${acc.customName})`
          : `Opening Balance (${acc.customName})`;
      const batch: FundBatch = {
        id: batchId,
        sequence: 0,
        origin: 'old',
        label,
        date: effectiveCutoffDate || earliestWindowDate || 'Opening',
        originAccountId: acc.id,
        originAccountName: acc.customName,
        originBankName: acc.bankName,
        sourceClassification: 'opening_balance',
        sourceClassificationLabel: 'Opening Balance (Not Income)',
        sourceBucket: 'opening_balance',
        senderOrDescription:
          preWindowTxs.length > 0
            ? `Balance available in ${acc.customName} prior to ${effectiveCutoffDate}`
            : `Opening bank balance in ${acc.customName}`,
        originalAmount: positiveStart,
        utilizedAmount: 0,
        transferredInternallyAmount: 0,
        remainingAmount: positiveStart,
        remainingByAccount: { [acc.id]: positiveStart },
        destinationBreakdown: [],
        usages: [],
      };
      const balMap = new Map<string, number>([[acc.id, positiveStart]]);
      batchStates.push({ batch, balancesByAccount: balMap });
    }
  }

  if (previouslyAvailableFunds > 0) {
    timeline.push({
      id: 'timeline_opening_pool',
      date: effectiveCutoffDate || earliestWindowDate || 'Opening',
      eventType: 'opening_pool',
      accountId: isMultiAccountScope ? 'all' : scopedAccounts[0]?.id || 'all',
      accountName: isMultiAccountScope
        ? `${scopedAccounts.length} Bank Account${scopedAccounts.length === 1 ? '' : 's'}`
        : scopedAccounts[0]?.customName || 'Account',
      bankName: isMultiAccountScope ? 'Combined' : scopedAccounts[0]?.bankName || 'Bank',
      counterpartyOrTitle:
        preWindowTxs.length > 0 ? 'Previously Available Funds' : 'Opening Bank Balance',
      classification: 'opening_balance',
      description: 'Pre-existing funds available before new incoming receipts (not income)',
      classificationLabel: 'Opening Balance (Not Income)',
      amount: previouslyAvailableFunds,
      fromOldFunds: previouslyAvailableFunds,
      fromNewFunds: 0,
      unfundedShortfall: 0,
      slices: [],
      oldFundsRemainingAfter: previouslyAvailableFunds,
      newFundsRemainingAfter: 0,
      totalBalanceAfter: previouslyAvailableFunds,
    });
  }

  // Step 2: Process window transactions chronologically
  const outflows: OutflowAllocationRecord[] = [];
  const internalTransfers: InternalTransferCarryRecord[] = [];
  const windowTxIdSet = new Set(windowTxs.map((t) => t.id));
  const inScopePairedCreditIds = new Set<string>();
  for (const tx of windowTxs) {
    if (isInternalTransferTx(tx) && tx.debit > 0) {
      const pairedCredit = debitToCredit.get(tx.id);
      if (
        pairedCredit &&
        scopedAccountIds.has(pairedCredit.accountId) &&
        windowTxIdSet.has(pairedCredit.id)
      ) {
        inScopePairedCreditIds.add(pairedCredit.id);
      }
    }
  }
  const passedPairedCreditIds = new Set<string>();
  const inTransitByCreditTxId = new Map<
    string,
    {
      transferRecord: InternalTransferCarryRecord;
      carried: Array<{ state: InternalBatchState; amount: number }>;
    }
  >();

  let nextBatchSeq = 1;
  let newFundsReceived = 0;
  let newExternalInflowsOnly = 0;
  let internalTransfersInFromOutside = 0;
  let oldFundsUtilized = 0;
  let newFundsUtilized = 0;
  let internalTransfersMoved = 0;
  let internalTransfersLeavingScope = 0;
  let totalUnfundedShortfall = 0;

  for (const tx of windowTxs) {
    const acc = accountMap.get(tx.accountId);
    const accName = acc?.customName || tx.bankName;
    const accStat = accountFlowStats.get(tx.accountId);
    const cls = getEffectiveClassification(tx);
    const clsMeta = getClassificationMeta(cls);
    const isTransfer = isInternalTransferTx(tx);
    const resolvedEnt = resolveTransactionEntity(tx, entities, entityMap);
    const beneficiaryName = resolvedEnt?.name || tx.beneficiary || 'Counterparty';

    // Always keep actual ledger balance synced with raw transaction credits/debits
    const prevActual = actualLedgerBalanceByAccount.get(tx.accountId) || 0;
    actualLedgerBalanceByAccount.set(
      tx.accountId,
      roundMoney(prevActual + (tx.credit || 0) - (tx.debit || 0))
    );
    if (accStat && tx.balance !== undefined && Number.isFinite(tx.balance)) {
      accStat.latestStatementBalance = tx.balance;
      accStat.latestStatementBalanceDate = tx.date;
    }

    // --- CASE A: EXTERNAL INCOMING CREDIT (Creates a new trackable Fund Batch) ---
    if (!isTransfer && tx.credit > 0) {
      const creditAmt = roundMoney(tx.credit);
      newFundsReceived = roundMoney(newFundsReceived + creditAmt);
      newExternalInflowsOnly = roundMoney(newExternalInflowsOnly + creditAmt);
      if (accStat) accStat.newExternalCredits = roundMoney(accStat.newExternalCredits + creditAmt);

      // If this credit has an explicit Principal + Interest split (both > 0), create distinct batches
      // so principal recovery (non-income) and interest credit (income) stay strictly separated!
      const splitPrincipal = roundMoney(Math.max(0, tx.loanRepaymentPrincipal || 0));
      const splitInterest = roundMoney(Math.max(0, tx.loanRepaymentInterest || 0));
      const hasDualLoanSplit = splitPrincipal > 0 && splitInterest > 0;

      const batchParts: Array<{
        idSuffix: string;
        amount: number;
        partCls: FinancialClassification;
        partLabel: string;
      }> = [];

      if (hasDualLoanSplit) {
        const cappedPrincipal = roundMoney(Math.min(creditAmt, splitPrincipal));
        const cappedInterest = roundMoney(Math.min(roundMoney(creditAmt - cappedPrincipal), splitInterest));
        if (cappedPrincipal > 0) {
          batchParts.push({
            idSuffix: '_principal',
            amount: cappedPrincipal,
            partCls: 'loan_principal_recovered',
            partLabel: `${beneficiaryName} (Principal)`,
          });
        }
        if (cappedInterest > 0) {
          batchParts.push({
            idSuffix: '_interest',
            amount: cappedInterest,
            partCls: 'loan_interest_received',
            partLabel: `${beneficiaryName} (Interest)`,
          });
        }
        const remainder = roundMoney(creditAmt - cappedPrincipal - cappedInterest);
        if (remainder > 0.01) {
          batchParts.push({
            idSuffix: '_rem',
            amount: remainder,
            partCls: cls,
            partLabel: beneficiaryName,
          });
        }
      } else {
        batchParts.push({
          idSuffix: '',
          amount: creditAmt,
          partCls: cls,
          partLabel: beneficiaryName,
        });
      }

      const createdSlices: AllocationSlice[] = [];
      let primaryBatchId = '';

      for (const part of batchParts) {
        const seq = nextBatchSeq++;
        const partMeta = getClassificationMeta(part.partCls);
        const batchId = `new_batch_${tx.id}${part.idSuffix}`;
        if (!primaryBatchId) primaryBatchId = batchId;
        const batchLabel = `Batch #${seq} · ${part.partLabel}`;

        const batch: FundBatch = {
          id: batchId,
          sequence: seq,
          origin: 'new',
          label: batchLabel,
          date: tx.date,
          sourceTxId: tx.id,
          sourceReferenceNo: tx.referenceNo,
          sourceTransactionType: tx.transactionType,
          sourceEntityId: resolvedEnt?.id,
          sourceCategoryId: tx.categoryId,
          originAccountId: tx.accountId,
          originAccountName: accName,
          originBankName: tx.bankName,
          sourceClassification: part.partCls,
          sourceClassificationLabel: partMeta.label,
          sourceBucket: mapSourceClassificationToBucket(part.partCls),
          senderOrDescription: tx.description || tx.originalNarration,
          originalAmount: part.amount,
          utilizedAmount: 0,
          transferredInternallyAmount: 0,
          remainingAmount: part.amount,
          remainingByAccount: { [tx.accountId]: part.amount },
          destinationBreakdown: [],
          usages: [],
        };

        const state: InternalBatchState = {
          batch,
          balancesByAccount: new Map([[tx.accountId, part.amount]]),
        };
        batchStates.push(state);
        createdSlices.push({
          batchId,
          batchLabel,
          origin: 'new',
          sourceClassificationLabel: partMeta.label,
          amount: part.amount,
        });
      }

      const pool = summarizePoolTotals(batchStates);
      timeline.push({
        id: `tl_${tx.id}`,
        date: tx.date,
        eventType: 'new_credit_batch',
        txId: tx.id,
        batchId: primaryBatchId,
        accountId: tx.accountId,
        accountName: accName,
        bankName: tx.bankName,
        counterpartyOrTitle: beneficiaryName,
        entityId: resolvedEnt?.id,
        categoryId: tx.categoryId,
        referenceNo: tx.referenceNo,
        transactionType: tx.transactionType,
        classification: cls,
        description: tx.description || tx.originalNarration,
        classificationLabel: hasDualLoanSplit
          ? 'Loan Principal + Interest Split'
          : clsMeta.label,
        amount: creditAmt,
        fromOldFunds: 0,
        fromNewFunds: creditAmt,
        unfundedShortfall: 0,
        slices: createdSlices,
        oldFundsRemainingAfter: pool.oldRemaining,
        newFundsRemainingAfter: pool.newRemaining,
        totalBalanceAfter: pool.totalRemaining,
      });
      continue;
    }

    // --- CASE B: INTERNAL TRANSFER DEBIT LEG ---
    if (isTransfer && tx.debit > 0) {
      const transferAmt = roundMoney(tx.debit);
      if (accStat) accStat.internalTransfersOut = roundMoney(accStat.internalTransfersOut + transferAmt);

      const pairedCredit = debitToCredit.get(tx.id);
      const destinationInScope = Boolean(
        pairedCredit &&
          scopedAccountIds.has(pairedCredit.accountId) &&
          windowTxIdSet.has(pairedCredit.id)
      );
      const destAcc = pairedCredit ? accountMap.get(pairedCredit.accountId) : undefined;
      const destName = destAcc?.customName || pairedCredit?.bankName || 'Own Account (Outside Scope)';

      const draw = drawFromAccountBatches(batchStates, tx.accountId, transferAmt, method);

      let sliceOld = 0;
      let sliceNew = 0;
      for (const s of draw.slices) {
        if (s.origin === 'old') sliceOld = roundMoney(sliceOld + s.amount);
        else sliceNew = roundMoney(sliceNew + s.amount);
      }

      if (draw.unfundedShortfall > 0) {
        totalUnfundedShortfall = roundMoney(totalUnfundedShortfall + draw.unfundedShortfall);
        if (accStat) {
          accStat.unfundedShortfall = roundMoney(accStat.unfundedShortfall + draw.unfundedShortfall);
        }
      }

      const transferRec: InternalTransferCarryRecord = {
        id: `xfer_${tx.id}`,
        date: tx.date,
        debitTxId: tx.id,
        creditTxId: pairedCredit?.id,
        referenceNo: tx.referenceNo,
        transactionType: tx.transactionType,
        fromAccountId: tx.accountId,
        fromAccountName: accName,
        toAccountId: pairedCredit?.accountId,
        toAccountName: destName,
        amount: transferAmt,
        fromOldFunds: sliceOld,
        fromNewFunds: sliceNew,
        destinationInScope,
        slices: draw.slices,
      };
      internalTransfers.push(transferRec);

      if (destinationInScope && pairedCredit) {
        // Carry exact source slices to destination account WITHOUT counting as utilized/expense!
        internalTransfersMoved = roundMoney(internalTransfersMoved + transferAmt);
        for (const item of draw.drawnByState) {
          item.state.batch.transferredInternallyAmount = roundMoney(
            item.state.batch.transferredInternallyAmount + item.amount
          );
          item.state.batch.usages.push({
            txId: tx.id,
            date: tx.date,
            accountId: tx.accountId,
            accountName: accName,
            bankName: tx.bankName,
            beneficiary: `Own Account → ${destName}`,
            entityId: resolvedEnt?.id,
            description: tx.description || tx.originalNarration,
            referenceNo: tx.referenceNo,
            transactionType: tx.transactionType,
            categoryId: tx.categoryId,
            classification: 'internal_transfer',
            classificationLabel: 'Internal Transfer (Carried)',
            destination: 'internal_transfers',
            amountAllocated: item.amount,
            eventKind: 'internal_transfer_out',
          });
        }
        if (passedPairedCreditIds.has(pairedCredit.id)) {
          // Paired credit leg already appeared earlier in date order; deposit carried slices immediately
          for (const item of draw.drawnByState) {
            const existingInDest = getBatchAccountBalance(item.state, pairedCredit.accountId);
            setBatchAccountBalance(item.state, pairedCredit.accountId, existingInDest + item.amount);
          }
          passedPairedCreditIds.delete(pairedCredit.id);
        } else {
          inTransitByCreditTxId.set(pairedCredit.id, {
            transferRecord: transferRec,
            carried: draw.drawnByState,
          });
        }

        let inTransitOld = 0;
        let inTransitNew = 0;
        for (const pending of inTransitByCreditTxId.values()) {
          for (const c of pending.carried) {
            if (c.state.batch.origin === 'old') inTransitOld += c.amount;
            else inTransitNew += c.amount;
          }
        }
        const pool = summarizePoolTotals(batchStates);
        timeline.push({
          id: `tl_${tx.id}`,
          date: tx.date,
          eventType: 'internal_transfer',
          txId: tx.id,
          accountId: tx.accountId,
          accountName: `${accName} → ${destName}`,
          bankName: tx.bankName,
          counterpartyOrTitle: `Own Account Transfer → ${destName}`,
          entityId: resolvedEnt?.id,
          categoryId: tx.categoryId,
          referenceNo: tx.referenceNo,
          transactionType: tx.transactionType,
          classification: 'internal_transfer',
          description: `Carried source allocations without duplicating funds (${tx.description || tx.originalNarration})`,
          classificationLabel: 'Internal Transfer (Carried)',
          amount: transferAmt,
          fromOldFunds: sliceOld,
          fromNewFunds: sliceNew,
          unfundedShortfall: draw.unfundedShortfall,
          slices: draw.slices,
          oldFundsRemainingAfter: roundMoney(pool.oldRemaining + inTransitOld),
          newFundsRemainingAfter: roundMoney(pool.newRemaining + inTransitNew),
          totalBalanceAfter: roundMoney(pool.totalRemaining + inTransitOld + inTransitNew),
        });
      } else {
        // Destination account is NOT in the current view (e.g., single-account view or untracked own account).
        internalTransfersLeavingScope = roundMoney(internalTransfersLeavingScope + transferAmt);
        oldFundsUtilized = roundMoney(oldFundsUtilized + sliceOld);
        newFundsUtilized = roundMoney(newFundsUtilized + sliceNew);

        for (const item of draw.drawnByState) {
          item.state.batch.utilizedAmount = roundMoney(item.state.batch.utilizedAmount + item.amount);
          item.state.batch.transferredInternallyAmount = roundMoney(
            item.state.batch.transferredInternallyAmount + item.amount
          );
          item.state.batch.usages.push({
            txId: tx.id,
            date: tx.date,
            accountId: tx.accountId,
            accountName: accName,
            bankName: tx.bankName,
            beneficiary: `Own Account Transfer (${destName})`,
            entityId: resolvedEnt?.id,
            description: tx.description || tx.originalNarration,
            referenceNo: tx.referenceNo,
            transactionType: tx.transactionType,
            categoryId: tx.categoryId,
            classification: 'internal_transfer',
            classificationLabel: 'Internal Transfer',
            destination: 'internal_transfers',
            amountAllocated: item.amount,
            eventKind: 'internal_transfer_out',
          });
        }

        outflows.push({
          txId: tx.id,
          date: tx.date,
          accountId: tx.accountId,
          accountName: accName,
          bankName: tx.bankName,
          beneficiary: `Own Account Transfer (${destName})`,
          entityId: resolvedEnt?.id,
          description: tx.description || tx.originalNarration,
          originalNarration: tx.originalNarration,
          referenceNo: tx.referenceNo,
          transactionType: tx.transactionType,
          classification: 'internal_transfer',
          classificationLabel: 'Internal Transfer',
          destination: 'internal_transfers',
          categoryId: tx.categoryId,
          totalAmount: transferAmt,
          fromOldFunds: sliceOld,
          fromNewFunds: sliceNew,
          unfundedShortfall: draw.unfundedShortfall,
          isInternalTransferLeavingScope: true,
          slices: draw.slices,
        });

        const pool = summarizePoolTotals(batchStates);
        timeline.push({
          id: `tl_${tx.id}`,
          date: tx.date,
          eventType: 'internal_transfer',
          txId: tx.id,
          accountId: tx.accountId,
          accountName: accName,
          bankName: tx.bankName,
          counterpartyOrTitle: `Own Account Transfer → ${destName}`,
          entityId: resolvedEnt?.id,
          categoryId: tx.categoryId,
          referenceNo: tx.referenceNo,
          transactionType: tx.transactionType,
          classification: 'internal_transfer',
          description: tx.description || tx.originalNarration,
          classificationLabel: 'Internal Transfer (Left Selected Account)',
          amount: transferAmt,
          fromOldFunds: sliceOld,
          fromNewFunds: sliceNew,
          unfundedShortfall: draw.unfundedShortfall,
          slices: draw.slices,
          oldFundsRemainingAfter: pool.oldRemaining,
          newFundsRemainingAfter: pool.newRemaining,
          totalBalanceAfter: pool.totalRemaining,
        });
      }
      continue;
    }

    // --- CASE C: INTERNAL TRANSFER CREDIT LEG ---
    if (isTransfer && tx.credit > 0) {
      const creditAmt = roundMoney(tx.credit);
      if (accStat) accStat.internalTransfersIn = roundMoney(accStat.internalTransfersIn + creditAmt);

      const inTransit = inTransitByCreditTxId.get(tx.id);
      if (inTransit) {
        // Deposit the exact carried batch slices into the destination account (zero duplication!)
        for (const item of inTransit.carried) {
          const existingInDest = getBatchAccountBalance(item.state, tx.accountId);
          setBatchAccountBalance(item.state, tx.accountId, existingInDest + item.amount);
        }
        inTransitByCreditTxId.delete(tx.id);
        continue;
      }

      if (inScopePairedCreditIds.has(tx.id)) {
        passedPairedCreditIds.add(tx.id);
        continue;
      }

      // Transfer arrived from an own account outside the current scope (e.g., single-account view of destination)
      const pairedDebit = creditToDebit.get(tx.id);
      const srcAcc = pairedDebit ? accountMap.get(pairedDebit.accountId) : undefined;
      const srcLabel = srcAcc?.customName || pairedDebit?.bankName || 'Own Account';

      const seq = nextBatchSeq++;
      const batchId = `xfer_in_${tx.id}`;
      const batchLabel = `Transfer In #${seq} · From ${srcLabel}`;
      const batch: FundBatch = {
        id: batchId,
        sequence: seq,
        origin: 'new',
        label: batchLabel,
        date: tx.date,
        sourceTxId: tx.id,
        sourceReferenceNo: tx.referenceNo,
        sourceTransactionType: tx.transactionType,
        sourceEntityId: resolvedEnt?.id,
        sourceCategoryId: tx.categoryId,
        originAccountId: tx.accountId,
        originAccountName: accName,
        originBankName: tx.bankName,
        sourceClassification: 'internal_transfer_in',
        sourceClassificationLabel: 'Internal Transfer In (Not Income)',
        sourceBucket: 'internal_transfer',
        senderOrDescription: tx.description || `Transferred from ${srcLabel}`,
        originalAmount: creditAmt,
        utilizedAmount: 0,
        transferredInternallyAmount: creditAmt,
        remainingAmount: creditAmt,
        remainingByAccount: { [tx.accountId]: creditAmt },
        destinationBreakdown: [],
        usages: [],
      };
      batchStates.push({
        batch,
        balancesByAccount: new Map([[tx.accountId, creditAmt]]),
      });
      newFundsReceived = roundMoney(newFundsReceived + creditAmt);
      internalTransfersInFromOutside = roundMoney(internalTransfersInFromOutside + creditAmt);

      const pool = summarizePoolTotals(batchStates);
      timeline.push({
        id: `tl_${tx.id}`,
        date: tx.date,
        eventType: 'internal_transfer_in',
        txId: tx.id,
        batchId,
        accountId: tx.accountId,
        accountName: accName,
        bankName: tx.bankName,
        counterpartyOrTitle: `Transfer In ← ${srcLabel}`,
        entityId: resolvedEnt?.id,
        categoryId: tx.categoryId,
        referenceNo: tx.referenceNo,
        transactionType: tx.transactionType,
        classification: 'internal_transfer_in',
        description: tx.description || tx.originalNarration,
        classificationLabel: 'Internal Transfer In (Not Income)',
        amount: creditAmt,
        fromOldFunds: 0,
        fromNewFunds: creditAmt,
        unfundedShortfall: 0,
        slices: [
          {
            batchId,
            batchLabel,
            origin: 'new',
            sourceClassificationLabel: 'Internal Transfer In (Not Income)',
            amount: creditAmt,
          },
        ],
        oldFundsRemainingAfter: pool.oldRemaining,
        newFundsRemainingAfter: pool.newRemaining,
        totalBalanceAfter: pool.totalRemaining,
      });
      continue;
    }

    // --- CASE D: EXTERNAL OUTGOING PAYMENT (Debit) ---
    if (!isTransfer && tx.debit > 0) {
      const debitAmt = roundMoney(tx.debit);
      if (accStat) accStat.externalOutflows = roundMoney(accStat.externalOutflows + debitAmt);

      const destination = mapOutflowClassificationToDestination(cls);
      const draw = drawFromAccountBatches(batchStates, tx.accountId, debitAmt, method);

      let sliceOld = 0;
      let sliceNew = 0;
      for (const s of draw.slices) {
        if (s.origin === 'old') sliceOld = roundMoney(sliceOld + s.amount);
        else sliceNew = roundMoney(sliceNew + s.amount);
      }

      oldFundsUtilized = roundMoney(oldFundsUtilized + sliceOld);
      newFundsUtilized = roundMoney(newFundsUtilized + sliceNew);

      if (draw.unfundedShortfall > 0) {
        totalUnfundedShortfall = roundMoney(totalUnfundedShortfall + draw.unfundedShortfall);
        if (accStat) {
          accStat.unfundedShortfall = roundMoney(accStat.unfundedShortfall + draw.unfundedShortfall);
        }
      }

      for (const item of draw.drawnByState) {
        item.state.batch.utilizedAmount = roundMoney(item.state.batch.utilizedAmount + item.amount);
        item.state.batch.usages.push({
          txId: tx.id,
          date: tx.date,
          accountId: tx.accountId,
          accountName: accName,
          bankName: tx.bankName,
          beneficiary: beneficiaryName,
          entityId: resolvedEnt?.id,
          description: tx.description || tx.originalNarration,
          referenceNo: tx.referenceNo,
          transactionType: tx.transactionType,
          categoryId: tx.categoryId,
          classification: cls,
          classificationLabel: getClassificationLabel(cls),
          destination,
          amountAllocated: item.amount,
          eventKind: 'external_outflow',
        });
      }

      outflows.push({
        txId: tx.id,
        date: tx.date,
        accountId: tx.accountId,
        accountName: accName,
        bankName: tx.bankName,
        beneficiary: beneficiaryName,
        entityId: resolvedEnt?.id,
        description: tx.description || tx.originalNarration,
        originalNarration: tx.originalNarration,
        referenceNo: tx.referenceNo,
        transactionType: tx.transactionType,
        classification: cls,
        classificationLabel: clsMeta.label,
        destination,
        categoryId: tx.categoryId,
        totalAmount: debitAmt,
        fromOldFunds: sliceOld,
        fromNewFunds: sliceNew,
        unfundedShortfall: draw.unfundedShortfall,
        isInternalTransferLeavingScope: false,
        slices: draw.slices,
      });

      const pool = summarizePoolTotals(batchStates);
      timeline.push({
        id: `tl_${tx.id}`,
        date: tx.date,
        eventType: 'outgoing_payment',
        txId: tx.id,
        accountId: tx.accountId,
        accountName: accName,
        bankName: tx.bankName,
        counterpartyOrTitle: beneficiaryName,
        entityId: resolvedEnt?.id,
        categoryId: tx.categoryId,
        referenceNo: tx.referenceNo,
        transactionType: tx.transactionType,
        classification: cls,
        description: tx.description || tx.originalNarration,
        classificationLabel: clsMeta.label,
        amount: debitAmt,
        fromOldFunds: sliceOld,
        fromNewFunds: sliceNew,
        unfundedShortfall: draw.unfundedShortfall,
        slices: draw.slices,
        oldFundsRemainingAfter: pool.oldRemaining,
        newFundsRemainingAfter: pool.newRemaining,
        totalBalanceAfter: pool.totalRemaining,
      });
    }
  }

  // Finalize batch remaining amounts, destination breakdowns, and per-account map (strictly >= 0)
  const batches: FundBatch[] = batchStates.map((s) => {
    const remainingByAccount: Record<string, number> = {};
    let remTotal = 0;
    for (const [accId, val] of s.balancesByAccount.entries()) {
      const clamped = roundMoney(Math.max(0, val));
      if (clamped > 0.0001) {
        remainingByAccount[accId] = clamped;
        remTotal = roundMoney(remTotal + clamped);
      }
    }
    return {
      ...s.batch,
      remainingAmount: remTotal,
      remainingByAccount,
      destinationBreakdown: buildBatchDestinationBreakdown(s.batch.usages),
    };
  });

  // Aggregate beneficiary / merchant payments with allocated source amounts
  const beneficiaryMap = new Map<
    string,
    {
      key: string;
      entityId?: string;
      beneficiaryName: string;
      transactionCount: number;
      totalPaid: number;
      fromOldFunds: number;
      fromNewFunds: number;
      unfundedShortfall: number;
      sourceMap: Map<string, { batchId: string; batchLabel: string; origin: FundOriginKind; amount: number }>;
    }
  >();

  for (const out of outflows) {
    if (out.isInternalTransferLeavingScope) continue;
    const key = out.entityId ? `ent:${out.entityId}` : `name:${out.beneficiary.trim().toLowerCase()}`;
    let entry = beneficiaryMap.get(key);
    if (!entry) {
      entry = {
        key,
        entityId: out.entityId,
        beneficiaryName: out.beneficiary,
        transactionCount: 0,
        totalPaid: 0,
        fromOldFunds: 0,
        fromNewFunds: 0,
        unfundedShortfall: 0,
        sourceMap: new Map(),
      };
      beneficiaryMap.set(key, entry);
    }
    entry.transactionCount += 1;
    entry.totalPaid = roundMoney(entry.totalPaid + out.totalAmount);
    entry.fromOldFunds = roundMoney(entry.fromOldFunds + out.fromOldFunds);
    entry.fromNewFunds = roundMoney(entry.fromNewFunds + out.fromNewFunds);
    entry.unfundedShortfall = roundMoney(entry.unfundedShortfall + out.unfundedShortfall);
    for (const slice of out.slices) {
      const existing = entry.sourceMap.get(slice.batchId);
      if (existing) {
        existing.amount = roundMoney(existing.amount + slice.amount);
      } else {
        entry.sourceMap.set(slice.batchId, {
          batchId: slice.batchId,
          batchLabel: slice.batchLabel,
          origin: slice.origin,
          amount: slice.amount,
        });
      }
    }
  }

  const beneficiarySummaries: BeneficiaryFundSourceSummary[] = Array.from(beneficiaryMap.values())
    .map((e) => ({
      key: e.key,
      entityId: e.entityId,
      beneficiaryName: e.beneficiaryName,
      transactionCount: e.transactionCount,
      totalPaid: e.totalPaid,
      fromOldFunds: e.fromOldFunds,
      fromNewFunds: e.fromNewFunds,
      unfundedShortfall: e.unfundedShortfall,
      sourceBreakdown: Array.from(e.sourceMap.values()).sort((a, b) => b.amount - a.amount),
    }))
    .sort((a, b) => b.totalPaid - a.totalPaid);

  // Evidence-backed statement balance reconciliation (reuses Phase 2 accountingEngine audit)
  const balanceAudit = computeAccountBalanceReconciliation(scopedAccounts, scopedTxsUpToEnd);
  const auditByAccountId = new Map(balanceAudit.accounts.map((a) => [a.accountId, a]));

  // Per-account reconciliation combining fund-allocation check + statement audit
  const reconciliation: AccountReconciliationRow[] = scopedAccounts.map((acc) => {
    const stat = accountFlowStats.get(acc.id)!;
    const audit = auditByAccountId.get(acc.id);
    let accOldRem = 0;
    let accNewRem = 0;
    for (const b of batches) {
      const val = b.remainingByAccount[acc.id] || 0;
      if (b.origin === 'old') accOldRem = roundMoney(accOldRem + val);
      else accNewRem = roundMoney(accNewRem + val);
    }
    const calculatedRemainingFunds = roundMoney(accOldRem + accNewRem);
    const actualLedgerBalance = roundMoney(actualLedgerBalanceByAccount.get(acc.id) || 0);
    const variance = roundMoney(calculatedRemainingFunds - actualLedgerBalance);
    const statementStatus = audit?.status || 'unavailable';
    const isAllocationOk = Math.abs(variance) <= 0.01 && stat.unfundedShortfall <= 0.01;
    const explanationLines = audit
      ? buildReconciliationExplanationLines(audit, stat.unfundedShortfall)
      : [];

    return {
      accountId: acc.id,
      bankName: acc.bankName,
      customName: acc.customName,
      openingBalance: stat.openingBalance,
      previouslyAvailable: stat.previouslyAvailable,
      newExternalCredits: stat.newExternalCredits,
      internalTransfersIn: stat.internalTransfersIn,
      internalTransfersOut: stat.internalTransfersOut,
      externalOutflows: stat.externalOutflows,
      oldFundsRemaining: accOldRem,
      newFundsRemaining: accNewRem,
      calculatedRemainingFunds,
      actualLedgerBalance,
      expectedClosingBalance: audit?.expectedClosingBalance ?? actualLedgerBalance,
      actualStatementBalance: audit?.actualStatementBalance ?? null,
      latestStatementBalance:
        audit?.actualStatementBalance !== null && audit?.actualStatementBalance !== undefined
          ? audit.actualStatementBalance
          : stat.latestStatementBalance,
      latestStatementBalanceDate: audit?.latestStatementDate || stat.latestStatementBalanceDate,
      statementDifference: audit?.difference ?? null,
      openingBalanceDiscrepancy: audit?.openingBalanceDiscrepancy ?? null,
      potentialDuplicates: audit?.potentialDuplicates || [],
      possibleMissingTransactions: audit?.possibleMissingTransactions || [],
      unmatchedTransactions: audit?.unmatchedTransactions || [],
      unresolvedAmount: audit?.unresolvedAmount ?? null,
      statementStatus,
      explanationLines,
      unfundedShortfall: stat.unfundedShortfall,
      variance,
      isReconciled: isAllocationOk && statementStatus !== 'mismatch',
    };
  });

  const finalPool = summarizePoolTotals(batchStates);
  const totalCurrentBankBalance = roundMoney(
    reconciliation.reduce((s, r) => s + r.actualLedgerBalance, 0)
  );
  const reconciliationVariance = roundMoney(finalPool.totalRemaining - totalCurrentBankBalance);
  const hasStatementMismatch = reconciliation.some((r) => r.statementStatus === 'mismatch');
  const hasAnyStatementBalance = reconciliation.some((r) => r.actualStatementBalance !== null);
  const statementReconciliationStatus: 'reconciled' | 'mismatch' | 'unavailable' =
    !hasAnyStatementBalance ? 'unavailable' : hasStatementMismatch ? 'mismatch' : 'reconciled';
  const isFullyReconciled =
    Math.abs(reconciliationVariance) <= 0.01 &&
    totalUnfundedShortfall <= 0.01 &&
    !hasStatementMismatch;

  const sourceBreakdown = buildSourceBreakdown(batches);
  const utilizationBreakdown = buildUtilizationBreakdown(outflows, internalTransfers);

  // Lending & Recovery integration (reusing existing LoanRecords + unlinked loan-classified txs)
  const outflowsByTxId = new Map(outflows.map((o) => [o.txId, o]));
  const lendingIntegration = buildLendingIntegration({
    accounts,
    windowTxs,
    allScopedTxsUpToEnd: scopedTxsUpToEnd,
    entities,
    loans,
    loanRepayments,
    outflowsByTxId,
    scopedAccountIds,
    effectiveCutoffDate,
    dateTo,
  });

  // Unresolved & Unallocated Movements summary (never fabricates missing sources or destinations)
  const unresolvedItems: FundUnresolvedItem[] = [];
  let unclassifiedInflowCount = 0;
  let unclassifiedInflowAmount = 0;
  let unclassifiedOutflowCount = 0;
  let unclassifiedOutflowAmount = 0;

  for (const b of batches) {
    if (b.sourceBucket === 'unclassified_inflow') {
      unclassifiedInflowCount += 1;
      unclassifiedInflowAmount = roundMoney(unclassifiedInflowAmount + b.originalAmount);
      unresolvedItems.push({
        id: `unres_in_${b.id}`,
        kind: 'unclassified_inflow',
        accountId: b.originAccountId,
        accountName: b.originAccountName,
        date: b.date,
        amount: b.originalAmount,
        title: `Unclassified Credit: ${b.label}`,
        explanation:
          'Incoming credit requires financial classification so it is neither miscounted as income nor misattributed.',
        txId: b.sourceTxId,
      });
    }
  }

  for (const out of outflows) {
    if (out.destination === 'unclassified_outflow') {
      unclassifiedOutflowCount += 1;
      unclassifiedOutflowAmount = roundMoney(unclassifiedOutflowAmount + out.totalAmount);
      unresolvedItems.push({
        id: `unres_out_${out.txId}`,
        kind: 'unclassified_outflow',
        accountId: out.accountId,
        accountName: out.accountName,
        date: out.date,
        amount: out.totalAmount,
        title: `Unclassified Debit: ${out.beneficiary}`,
        explanation:
          'Outgoing payment requires classification (personal expense, lending, investment, transfer, etc.).',
        txId: out.txId,
      });
    }
    if (out.unfundedShortfall > 0.01) {
      unresolvedItems.push({
        id: `unres_short_${out.txId}`,
        kind: 'unfunded_shortfall',
        accountId: out.accountId,
        accountName: out.accountName,
        date: out.date,
        amount: out.unfundedShortfall,
        title: `Unfunded Shortfall on Payment to ${out.beneficiary}`,
        explanation: `Debit exceeded tracked available funds in ${out.accountName} by ₹${out.unfundedShortfall.toLocaleString('en-IN')}. finTrack does not invent historical fund sources—verify opening balance or missing prior credits.`,
        txId: out.txId,
      });
    }
  }

  for (const row of reconciliation) {
    if (row.openingBalanceDiscrepancy !== null && Math.abs(row.openingBalanceDiscrepancy) > 0.01) {
      unresolvedItems.push({
        id: `unres_open_${row.accountId}`,
        kind: 'opening_discrepancy',
        accountId: row.accountId,
        accountName: row.customName,
        amount: Math.abs(row.openingBalanceDiscrepancy),
        title: `Opening Balance Discrepancy (${row.customName})`,
        explanation: `Opening balance differs from first printed statement row by ${row.openingBalanceDiscrepancy >= 0 ? '+' : '−'}₹${Math.abs(row.openingBalanceDiscrepancy).toLocaleString('en-IN')}.`,
      });
    }
    for (const dup of row.potentialDuplicates) {
      unresolvedItems.push({
        id: `unres_dup_${dup.txAId}_${dup.txBId}`,
        kind: 'potential_duplicate',
        accountId: row.accountId,
        accountName: row.customName,
        date: dup.dateB,
        amount: dup.amount,
        title: `Potential Duplicate Import (${dup.direction})`,
        explanation: dup.reason,
        txId: dup.txBId,
      });
    }
    for (const gap of row.possibleMissingTransactions) {
      unresolvedItems.push({
        id: `unres_gap_${gap.beforeTxId}_${gap.afterTxId}`,
        kind: 'possible_missing_gap',
        accountId: row.accountId,
        accountName: row.customName,
        date: gap.afterDate,
        amount: Math.abs(gap.missingDelta),
        title:
          gap.direction === 'missing_credit'
            ? `Possible Missing Credit (${row.customName})`
            : `Possible Missing Debit (${row.customName})`,
        explanation: gap.explanation,
        txId: gap.afterTxId,
      });
    }
  }

  const unresolvedSummary: FundUnresolvedSummary = {
    unclassifiedInflowCount,
    unclassifiedInflowAmount,
    unclassifiedOutflowCount,
    unclassifiedOutflowAmount,
    unfundedShortfall: totalUnfundedShortfall,
    potentialDuplicateCount: balanceAudit.totalPotentialDuplicates,
    possibleMissingGapCount: balanceAudit.totalPossibleMissingGaps,
    unmatchedTransactionCount: balanceAudit.totalUnmatchedTransactions,
    unallocatedRemainingBalance: finalPool.totalRemaining,
    totalUnresolvedMovementVolume: roundMoney(
      unclassifiedInflowAmount + unclassifiedOutflowAmount + totalUnfundedShortfall
    ),
    items: unresolvedItems,
  };

  // 4-Stage Pipeline Summary: Money Received -> Fund Allocation -> Money Used -> Remaining Balance
  const destTotal = (id: FundUtilizationDestinationId) =>
    utilizationBreakdown.find((d) => d.id === id)?.totalAmount || 0;

  const pipeline: MoneyFlowPipelineSummary = {
    moneyReceived: {
      openingOldFunds: previouslyAvailableFunds,
      newExternalInflows: newExternalInflowsOnly,
      internalTransfersInFromOutside,
      totalPoolAvailable: roundMoney(previouslyAvailableFunds + newFundsReceived),
    },
    fundAllocation: {
      method,
      methodLabel:
        method === 'fifo'
          ? 'FIFO Accounting Allocation (Oldest First Estimate)'
          : 'Proportional Accounting Allocation (Pro-Rata Estimate)',
      oldFundsAllocated: oldFundsUtilized,
      newFundsAllocated: newFundsUtilized,
      totalAllocatedOutflows: roundMoney(oldFundsUtilized + newFundsUtilized),
      internalTransfersCarried: internalTransfersMoved,
      unfundedShortfall: totalUnfundedShortfall,
    },
    moneyUsed: {
      personalExpenses: destTotal('personal_expenses'),
      creditCardBillPayments: destTotal('credit_card_bill_payments'),
      moneyLent: destTotal('money_lent'),
      investments: destTotal('investments'),
      loanRepayments: destTotal('loan_repayments'),
      cashWithdrawals: destTotal('cash_withdrawals'),
      otherClassified: destTotal('other_classified'),
      internalTransfersLeavingScope,
      unclassifiedOutflows: destTotal('unclassified_outflow'),
      totalExternalOutflows: roundMoney(
        outflows
          .filter((o) => !o.isInternalTransferLeavingScope)
          .reduce((s, o) => s + o.totalAmount, 0)
      ),
    },
    remainingBalance: {
      oldFundsRemaining: finalPool.oldRemaining,
      newFundsRemaining: finalPool.newRemaining,
      allocatedRemainingTotal: finalPool.totalRemaining,
      expectedLedgerBalance: totalCurrentBankBalance,
      actualStatementBalance: balanceAudit.totalActualStatementBalance,
      statementDifference: balanceAudit.totalDifference,
      statementStatus: statementReconciliationStatus,
    },
  };

  return {
    method,
    methodologyNote:
      method === 'fifo'
        ? 'Accounting Allocation Estimate (FIFO — Oldest Funds First): Bank balances are fungible; physical rupees cannot be individually traced. Allocations estimate how older and newer fund batches cover subsequent outflows.'
        : 'Accounting Allocation Estimate (Proportional — Pro-Rata): Bank balances are fungible; physical rupees cannot be individually traced. Outflows are allocated proportionally across positive batches available in the account at transaction time.',
    scopeAccountId: selectedAccountId,
    isMultiAccountScope,
    cutoffDate: effectiveCutoffDate,
    dateTo,
    anchorTxId,
    metrics: {
      previouslyAvailableFunds,
      newFundsReceived,
      totalAvailablePool: roundMoney(previouslyAvailableFunds + newFundsReceived),
      oldFundsUtilized,
      newFundsUtilized,
      totalFundsUtilized: roundMoney(oldFundsUtilized + newFundsUtilized),
      oldFundsRemaining: finalPool.oldRemaining,
      newFundsRemaining: finalPool.newRemaining,
      totalUnallocatedFunds: finalPool.totalRemaining,
      totalCurrentBankBalance,
      internalTransfersMoved,
      internalTransfersLeavingScope,
      unfundedShortfall: totalUnfundedShortfall,
      reconciliationVariance,
      isFullyReconciled,
      statementReconciliationStatus,
      actualStatementBalance: balanceAudit.totalActualStatementBalance,
      statementDifference: balanceAudit.totalDifference,
      hasDuplicates: balanceAudit.totalPotentialDuplicates > 0,
      hasMissingGaps: balanceAudit.totalPossibleMissingGaps > 0,
    },
    pipeline,
    sourceBreakdown,
    utilizationBreakdown,
    unresolvedSummary,
    lendingIntegration,
    balanceAudit,
    batches,
    outflows,
    beneficiarySummaries,
    internalTransfers,
    timeline,
    reconciliation,
  };
}

/**
 * Applies analytical view filters (Transaction Type, Person, Category) over an already-computed
 * FundUtilizationAnalysis WITHOUT distorting the underlying FIFO/Proportional bank balance reconciliation.
 */
export function applyFundFlowViewFilters(
  analysis: FundUtilizationAnalysis,
  filters: FundFlowViewFilters
): FilteredFundFlowView {
  const txType = filters.transactionType && filters.transactionType !== 'all' ? filters.transactionType : null;
  const personKey = filters.personKey && filters.personKey !== 'all' ? filters.personKey : null;
  const categoryId = filters.categoryId && filters.categoryId !== 'all' ? filters.categoryId : null;
  const isFiltered = Boolean(txType || personKey || categoryId);

  if (!isFiltered) {
    return {
      isFiltered: false,
      matchingBatchCount: analysis.batches.length,
      matchingOutflowCount: analysis.outflows.length,
      matchingOutflowAmount: roundMoney(analysis.outflows.reduce((s, o) => s + o.totalAmount, 0)),
      matchingFromOldFunds: roundMoney(analysis.outflows.reduce((s, o) => s + o.fromOldFunds, 0)),
      matchingFromNewFunds: roundMoney(analysis.outflows.reduce((s, o) => s + o.fromNewFunds, 0)),
      matchingUnfundedShortfall: roundMoney(
        analysis.outflows.reduce((s, o) => s + o.unfundedShortfall, 0)
      ),
      batches: analysis.batches,
      outflows: analysis.outflows,
      utilizationBreakdown: analysis.utilizationBreakdown,
      beneficiarySummaries: analysis.beneficiarySummaries,
      timeline: analysis.timeline,
      lendingPersons: analysis.lendingIntegration.persons,
    };
  }

  const matchesPerson = (entityId?: string, name?: string): boolean => {
    if (!personKey) return true;
    if (personKey.startsWith('ent:')) {
      return entityId === personKey.slice(4);
    }
    if (personKey.startsWith('name:')) {
      return (name || '').trim().toLowerCase() === personKey.slice(5);
    }
    return true;
  };

  const matchesCategory = (catId?: string): boolean => {
    if (!categoryId) return true;
    if (categoryId === 'uncategorized') return !catId;
    return catId === categoryId;
  };

  const matchesTxType = (t?: TransactionType): boolean => {
    if (!txType) return true;
    return t === txType;
  };

  const filteredOutflows = analysis.outflows.filter(
    (o) =>
      matchesTxType(o.transactionType) &&
      matchesPerson(o.entityId, o.beneficiary) &&
      matchesCategory(o.categoryId)
  );

  const filteredBatches = analysis.batches
    .map((b) => {
      const sourceMatches =
        b.origin === 'new' &&
        matchesTxType(b.sourceTransactionType) &&
        matchesPerson(b.sourceEntityId, b.label) &&
        matchesCategory(b.sourceCategoryId);

      const matchingUsages = b.usages.filter(
        (u) =>
          matchesTxType(u.transactionType) &&
          matchesPerson(u.entityId, u.beneficiary) &&
          matchesCategory(u.categoryId)
      );

      if (!sourceMatches && matchingUsages.length === 0) return null;
      return {
        ...b,
        usages: matchingUsages.length > 0 ? matchingUsages : b.usages,
        destinationBreakdown: buildBatchDestinationBreakdown(
          matchingUsages.length > 0 ? matchingUsages : b.usages
        ),
      };
    })
    .filter((b): b is FundBatch => b !== null);

  const filteredTransfers = analysis.internalTransfers.filter(
    (tr) => matchesTxType(tr.transactionType) && !personKey && !categoryId
  );

  const filteredUtilization = buildUtilizationBreakdown(filteredOutflows, filteredTransfers);

  const filteredBeneficiaries = analysis.beneficiarySummaries.filter((b) => {
    if (personKey && b.key !== personKey) return false;
    // Keep only beneficiaries that have at least one matching outflow
    return filteredOutflows.some(
      (o) =>
        !o.isInternalTransferLeavingScope &&
        (o.entityId ? `ent:${o.entityId}` : `name:${o.beneficiary.trim().toLowerCase()}`) === b.key
    );
  });

  const filteredTimeline = analysis.timeline.filter((ev) => {
    if (ev.eventType === 'opening_pool') return false;
    return (
      matchesTxType(ev.transactionType) &&
      matchesPerson(ev.entityId, ev.counterpartyOrTitle) &&
      matchesCategory(ev.categoryId)
    );
  });

  const filteredLendingPersons = analysis.lendingIntegration.persons
    .map((p) => {
      if (personKey && p.key !== personKey) return null;
      const matchingHistory = p.history.filter(
        (h) => matchesTxType(h.transactionType) && matchesCategory(h.categoryId)
      );
      if ((txType || categoryId) && matchingHistory.length === 0) return null;
      return {
        ...p,
        history: matchingHistory.length > 0 || !(txType || categoryId) ? matchingHistory : p.history,
      };
    })
    .filter((p): p is PersonLendingFlowSummary => p !== null);

  return {
    isFiltered: true,
    matchingBatchCount: filteredBatches.length,
    matchingOutflowCount: filteredOutflows.length,
    matchingOutflowAmount: roundMoney(filteredOutflows.reduce((s, o) => s + o.totalAmount, 0)),
    matchingFromOldFunds: roundMoney(filteredOutflows.reduce((s, o) => s + o.fromOldFunds, 0)),
    matchingFromNewFunds: roundMoney(filteredOutflows.reduce((s, o) => s + o.fromNewFunds, 0)),
    matchingUnfundedShortfall: roundMoney(
      filteredOutflows.reduce((s, o) => s + o.unfundedShortfall, 0)
    ),
    batches: filteredBatches,
    outflows: filteredOutflows,
    utilizationBreakdown: filteredUtilization,
    beneficiarySummaries: filteredBeneficiaries,
    timeline: filteredTimeline,
    lendingPersons: filteredLendingPersons,
  };
}
