import type {
  BankAccount,
  Category,
  ContactGroup,
  Entity,
  FundAllocationMethod,
  LoanRecord,
  LoanRepayment,
  Transaction,
} from '../../types/finance';
import {
  computeFinancialLedgerMetrics,
  computeDeduplicatedInternalTransfers,
  getEffectiveClassification,
  getTransactionActualExpense,
  isInternalTransferTx,
  type CreditCardExpenseAccountingMode,
  type FinancialLedgerMetrics,
} from './accountingEngine';
import { computeFundUtilization, type FundUtilizationAnalysis } from './fundUtilizationEngine';
import { resolveTransactionEntity } from './beneficiaryCore';
import { isLikelyMerchantName } from '../parser/narrationParser';

function roundMoney(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

const BANK_INTEREST_REGEX =
  /\b(interest\s*(cr|credit|pd|paid|credited)|int\.?\s*(pd|cr|paid|credited)|savings\s*interest|sb\s*int|fd\s*interest|rd\s*interest|bank\s*interest|quarterly\s*interest)\b/i;

/**
 * Returns true if a transaction represents bank savings / FD / RD interest credit
 * (classified under `actual_income` rather than `loan_interest_received`).
 */
export function isBankInterestCreditTx(tx: Transaction): boolean {
  if (isInternalTransferTx(tx)) return false;
  if (tx.credit <= 0) return false;
  const cls = getEffectiveClassification(tx);
  if (cls !== 'actual_income') return false;
  if (tx.transactionType === 'INTEREST') return true;
  const text = `${tx.beneficiary || ''} ${tx.description || ''} ${tx.originalNarration || ''}`;
  return BANK_INTEREST_REGEX.test(text);
}

/**
 * Returns the interest credit breakdown for a single transaction:
 * - loanInterest: `loan_interest_received` or split `loanRepaymentInterest`
 * - bankInterest: bank/FD/RD interest classified under `actual_income`
 * Never double-counts principal recovery or non-interest income.
 */
export function getTransactionInterestCredit(tx: Transaction): {
  loanInterest: number;
  bankInterest: number;
  totalInterest: number;
} {
  if (isInternalTransferTx(tx)) {
    return { loanInterest: 0, bankInterest: 0, totalInterest: 0 };
  }

  if (tx.loanRepaymentPrincipal !== undefined || tx.loanRepaymentInterest !== undefined) {
    const loanInterest = Math.max(0, roundMoney(tx.loanRepaymentInterest || 0));
    return { loanInterest, bankInterest: 0, totalInterest: loanInterest };
  }

  const cls = getEffectiveClassification(tx);
  if (cls === 'loan_interest_received') {
    const loanInterest = Math.max(0, roundMoney(tx.credit));
    return { loanInterest, bankInterest: 0, totalInterest: loanInterest };
  }

  if (isBankInterestCreditTx(tx)) {
    const bankInterest = Math.max(0, roundMoney(tx.credit));
    return { loanInterest: 0, bankInterest, totalInterest: bankInterest };
  }

  return { loanInterest: 0, bankInterest: 0, totalInterest: 0 };
}

// ---------------------------------------------------------------------------
// Date Helpers (Pure UTC ISO YYYY-MM-DD arithmetic — zero timezone drift)
// ---------------------------------------------------------------------------

function parseIsoDateUtc(iso: string): Date {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y || 1970, (m || 1) - 1, d || 1));
}

function formatIsoDateUtc(date: Date): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function addDaysIso(iso: string, deltaDays: number): string {
  const d = parseIsoDateUtc(iso);
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return formatIsoDateUtc(d);
}

export function inclusiveDayCount(fromIso: string, toIso: string): number {
  const a = parseIsoDateUtc(fromIso).getTime();
  const b = parseIsoDateUtc(toIso).getTime();
  if (b < a) return 0;
  return Math.round((b - a) / 86_400_000) + 1;
}

export function getMonthLastDayIso(ym: string): string {
  const [y, m] = ym.split('-').map(Number);
  const lastDay = new Date(Date.UTC(y, m, 0));
  return formatIsoDateUtc(lastDay);
}

export function getMonthFirstDayIso(ym: string): string {
  return `${ym}-01`;
}

export function getPreviousMonthIso(ym: string): string {
  const [y, m] = ym.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 2, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

export function getNextMonthIso(ym: string): string {
  const [y, m] = ym.split('-').map(Number);
  const d = new Date(Date.UTC(y, m, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

export function getIsoWeekStart(iso: string): string {
  const d = parseIsoDateUtc(iso);
  const day = d.getUTCDay(); // 0=Sun, 1=Mon, ...
  const diffToMonday = day === 0 ? -6 : 1 - day;
  d.setUTCDate(d.getUTCDate() + diffToMonday);
  return formatIsoDateUtc(d);
}

// ---------------------------------------------------------------------------
// 1. Net Worth Summary (Cash Strictly Excluded, Cost Basis Clearly Distinguished)
// ---------------------------------------------------------------------------

export interface NetWorthSummary {
  /** Sum of scoped bank account ledger balances as of dateTo */
  bankBalances: number;
  /** Recorded net investment cost basis = max(0, cumulativeInvestments - cumulativeRedemptions) */
  investmentCostBasis: number;
  /** Live/current market value — always null until an explicit market valuation source exists */
  investmentMarketValue: number | null;
  /** Explicit valuation disclosure so cost basis is never mistaken for live market value */
  investmentValuationBasis: 'cost_basis_only';
  /** Cumulative investments deployed as of dateTo */
  cumulativeInvestments: number;
  /** Cumulative investment redemptions received as of dateTo */
  cumulativeInvestmentRedemptions: number;
  /** Outstanding principal lent & not yet recovered */
  outstandingReceivables: number;
  /** Outstanding borrowing liabilities = max(0, borrowed - principalRepaid - personalLoanEmis) */
  outstandingLiabilities: number;
  /** True only when real borrowing/loan-liability records exist in scoped transactions */
  hasBorrowingData: boolean;
  /** Total cumulative borrowings received */
  cumulativeBorrowed: number;
  /** Total cumulative borrowing repayments + personal loan EMIs */
  cumulativeBorrowingRepayments: number;
  /** Informational only: cumulative ATM/cash withdrawals — strictly EXCLUDED from Net Worth */
  excludedCashWithdrawals: number;
  /** Exact formula: bankBalances + investmentCostBasis + outstandingReceivables - outstandingLiabilities */
  netWorth: number;
  /** Explicit flag confirming cash is excluded */
  cashExcluded: true;
}

export function computeNetWorthSummary(params: {
  accounts: BankAccount[];
  transactions: Transaction[];
  loans?: LoanRecord[];
  loanRepayments?: LoanRepayment[];
  dateTo?: string;
  selectedAccountId?: string;
  creditCardExpenseMode?: CreditCardExpenseAccountingMode;
}): NetWorthSummary {
  const {
    accounts,
    transactions,
    loans = [],
    loanRepayments = [],
    dateTo,
    selectedAccountId = 'all',
    creditCardExpenseMode = 'bill_payment',
  } = params;

  const ledger = computeFinancialLedgerMetrics({
    accounts,
    transactions,
    loans,
    loanRepayments,
    dateTo,
    selectedAccountId,
    creditCardExpenseMode,
  });

  const accountScopeMatch = (accountId?: string) =>
    selectedAccountId === 'all' || accountId === selectedAccountId;

  let cumulativeInvestments = 0;
  let cumulativeInvestmentRedemptions = 0;
  let cumulativeBorrowed = 0;
  let cumulativeBorrowingRepayments = 0;
  let excludedCashWithdrawals = 0;
  let borrowingRecordCount = 0;

  for (const tx of transactions) {
    if (!accountScopeMatch(tx.accountId)) continue;
    if (dateTo && tx.date > dateTo) continue;
    if (isInternalTransferTx(tx)) continue;

    const cls = getEffectiveClassification(tx);
    if (cls === 'investment') cumulativeInvestments += tx.debit;
    else if (cls === 'investment_redemption') cumulativeInvestmentRedemptions += tx.credit;
    else if (cls === 'money_borrowed') {
      cumulativeBorrowed += tx.credit;
      borrowingRecordCount++;
    } else if (cls === 'loan_principal_repaid' || cls === 'personal_loan_emi') {
      cumulativeBorrowingRepayments += tx.debit;
      borrowingRecordCount++;
    } else if (cls === 'cash_withdrawal') {
      excludedCashWithdrawals += tx.debit;
    }
  }

  const bankBalances = ledger.totalBankBalances;
  const investmentCostBasis = ledger.otherAssetsInvestments;
  const outstandingReceivables = ledger.outstandingLoanReceivables;
  const outstandingLiabilities = ledger.totalLiabilities;
  const netWorth = roundMoney(
    bankBalances + investmentCostBasis + outstandingReceivables - outstandingLiabilities
  );

  return {
    bankBalances,
    investmentCostBasis,
    investmentMarketValue: null,
    investmentValuationBasis: 'cost_basis_only',
    cumulativeInvestments: roundMoney(cumulativeInvestments),
    cumulativeInvestmentRedemptions: roundMoney(cumulativeInvestmentRedemptions),
    outstandingReceivables,
    outstandingLiabilities,
    hasBorrowingData: borrowingRecordCount > 0,
    cumulativeBorrowed: roundMoney(cumulativeBorrowed),
    cumulativeBorrowingRepayments: roundMoney(cumulativeBorrowingRepayments),
    excludedCashWithdrawals: roundMoney(excludedCashWithdrawals),
    netWorth,
    cashExcluded: true,
  };
}

// ---------------------------------------------------------------------------
// 2. Main Financial Dashboard Overview Metrics
// ---------------------------------------------------------------------------

export interface DashboardOverviewMetrics {
  // All 12 core Phase 5 metrics
  totalBankBalance: number;
  availableBankMoney: number;
  totalPersonalExpenses: number;
  totalMoneyLent: number;
  outstandingReceivables: number;
  totalInvestmentsCostBasis: number;
  periodInvestments: number;
  periodInvestmentRedemptions: number;
  familyContributions: number;
  totalInterestCredits: number;
  loanInterestCredits: number;
  bankInterestCredits: number;
  creditCardBillPayments: number;
  creditCardEmisExcluded: number;
  personalLoanEmiPayments: number;
  outstandingBorrowings: number | null; // null when no borrowing records exist
  hasBorrowingData: boolean;
  netWorth: number;
  netWorthSummary: NetWorthSummary;

  // Underlying reused engine outputs
  ledger: FinancialLedgerMetrics;
  fundUtilization: FundUtilizationAnalysis;
}

export function computeDashboardOverviewMetrics(params: {
  accounts: BankAccount[];
  transactions: Transaction[];
  entities?: Entity[];
  loans?: LoanRecord[];
  loanRepayments?: LoanRepayment[];
  dateFrom?: string;
  dateTo?: string;
  selectedAccountId?: string;
  fundAllocationMethod?: FundAllocationMethod;
  creditCardExpenseMode?: CreditCardExpenseAccountingMode;
}): DashboardOverviewMetrics {
  const {
    accounts,
    transactions,
    entities = [],
    loans = [],
    loanRepayments = [],
    dateFrom,
    dateTo,
    selectedAccountId = 'all',
    fundAllocationMethod = 'fifo',
    creditCardExpenseMode = 'bill_payment',
  } = params;

  const ledger = computeFinancialLedgerMetrics({
    accounts,
    transactions,
    loans,
    loanRepayments,
    dateFrom,
    dateTo,
    selectedAccountId,
    creditCardExpenseMode,
  });

  const fundUtilization = computeFundUtilization({
    accounts,
    transactions,
    entities,
    loans,
    loanRepayments,
    method: fundAllocationMethod,
    selectedAccountId,
    dateFrom,
    dateTo,
  });

  const netWorthSummary = computeNetWorthSummary({
    accounts,
    transactions,
    loans,
    loanRepayments,
    dateTo,
    selectedAccountId,
    creditCardExpenseMode,
  });

  // Compute period bank savings interest separately so totalInterestCredits = loan interest + bank savings interest
  const accountScopeMatch = (accountId?: string) =>
    selectedAccountId === 'all' || accountId === selectedAccountId;
  const inPeriod = (date: string) => {
    if (dateFrom && date < dateFrom) return false;
    if (dateTo && date > dateTo) return false;
    return true;
  };

  let bankInterestCredits = 0;
  for (const tx of transactions) {
    if (!accountScopeMatch(tx.accountId)) continue;
    if (!inPeriod(tx.date)) continue;
    if (isBankInterestCreditTx(tx)) {
      bankInterestCredits += tx.credit;
    }
  }
  bankInterestCredits = roundMoney(bankInterestCredits);
  const loanInterestCredits = ledger.loanInterestReceived;
  const totalInterestCredits = roundMoney(loanInterestCredits + bankInterestCredits);

  return {
    totalBankBalance: ledger.totalBankBalances,
    availableBankMoney: fundUtilization.metrics.totalUnallocatedFunds,
    totalPersonalExpenses: ledger.actualExpenses,
    totalMoneyLent: ledger.totalMoneyLent,
    outstandingReceivables: ledger.outstandingLoanReceivables,
    totalInvestmentsCostBasis: netWorthSummary.investmentCostBasis,
    periodInvestments: ledger.periodInvestments,
    periodInvestmentRedemptions: ledger.periodInvestmentRedemptions,
    familyContributions: ledger.periodFamilyContributions,
    totalInterestCredits,
    loanInterestCredits,
    bankInterestCredits,
    creditCardBillPayments: ledger.periodCreditCardBillPayments,
    creditCardEmisExcluded: ledger.periodCreditCardEmis,
    personalLoanEmiPayments: ledger.periodPersonalLoanEmis,
    outstandingBorrowings: netWorthSummary.hasBorrowingData
      ? netWorthSummary.outstandingLiabilities
      : null,
    hasBorrowingData: netWorthSummary.hasBorrowingData,
    netWorth: netWorthSummary.netWorth,
    netWorthSummary,
    ledger,
    fundUtilization,
  };
}

// ---------------------------------------------------------------------------
// 3. Expense Analytics (Daily / Weekly / Monthly / Custom + Prior Period)
// ---------------------------------------------------------------------------

export type ExpenseReportGranularity = 'daily' | 'weekly' | 'monthly' | 'custom';

export interface ExpenseCategoryRow {
  categoryId: string;
  name: string;
  color: string;
  amount: number;
  count: number;
  average: number;
  sharePct: number;
}

export interface ExpenseTrendPoint {
  periodKey: string; // YYYY-MM-DD (daily), YYYY-MM-DD week start (weekly), YYYY-MM (monthly)
  label: string;
  amount: number;
  count: number;
  average: number;
}

export interface ExpenseExcludedTotals {
  moneyLent: number;
  investments: number;
  personalLoanEmisAndRepayments: number;
  creditCardEmisExcluded: number;
  cashWithdrawals: number;
  internalTransfers: number;
  unclassifiedDebits: number;
  totalExcludedDebits: number;
}

export interface PreviousPeriodComparison {
  hasPriorData: boolean;
  priorDateFrom: string | null;
  priorDateTo: string | null;
  priorTotalExpenses: number | null;
  priorTransactionCount: number | null;
  deltaAmount: number | null;
  deltaPct: number | null;
  reason?: string;
}

export interface ExpenseAnalyticsReport {
  granularity: ExpenseReportGranularity;
  effectiveDateFrom: string | null;
  effectiveDateTo: string | null;
  totalExpenses: number;
  transactionCount: number;
  averageTransactionAmount: number;
  categoryBreakdown: ExpenseCategoryRow[];
  trendPoints: ExpenseTrendPoint[];
  excludedNonExpenseTotals: ExpenseExcludedTotals;
  previousPeriodComparison: PreviousPeriodComparison;
  creditCardBillPaymentsIncluded: number;
}

function formatTrendLabel(key: string, granularity: ExpenseReportGranularity): string {
  if (granularity === 'monthly') {
    const [y, m] = key.split('-');
    const names = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const idx = Math.max(0, Math.min(11, Number(m) - 1));
    return `${names[idx]} '${(y || '').slice(2)}`;
  }
  if (granularity === 'weekly') {
    const [, m, d] = key.split('-');
    const names = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const idx = Math.max(0, Math.min(11, Number(m) - 1));
    return `Wk ${Number(d)} ${names[idx]}`;
  }
  // Daily
  const [, m, d] = key.split('-');
  const names = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const idx = Math.max(0, Math.min(11, Number(m) - 1));
  return `${Number(d)} ${names[idx]}`;
}

export function computeExpenseAnalyticsReport(params: {
  transactions: Transaction[];
  categories: Category[];
  granularity: ExpenseReportGranularity;
  dateFrom?: string;
  dateTo?: string;
  selectedAccountId?: string;
  creditCardExpenseMode?: CreditCardExpenseAccountingMode;
}): ExpenseAnalyticsReport {
  const {
    transactions,
    categories,
    granularity,
    dateFrom,
    dateTo,
    selectedAccountId = 'all',
    creditCardExpenseMode = 'bill_payment',
  } = params;

  const accountScoped = transactions.filter(
    (tx) => selectedAccountId === 'all' || tx.accountId === selectedAccountId
  );

  // Determine effective date bounds (if open-ended, derive from actual data bounds)
  const validDates = accountScoped
    .map((t) => t.date)
    .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
    .sort();

  const effectiveDateFrom = dateFrom || (validDates.length > 0 ? validDates[0] : null);
  const effectiveDateTo =
    dateTo || (validDates.length > 0 ? validDates[validDates.length - 1] : null);

  const inPeriod = (d: string) => {
    if (dateFrom && d < dateFrom) return false;
    if (dateTo && d > dateTo) return false;
    return true;
  };

  const periodTxs = accountScoped.filter((t) => inPeriod(t.date));
  const categoryMap = new Map(categories.map((c) => [c.id, c]));

  let totalExpenses = 0;
  let transactionCount = 0;
  let creditCardBillPaymentsIncluded = 0;

  let moneyLent = 0;
  let investments = 0;
  let personalLoanEmisAndRepayments = 0;
  let creditCardEmisExcluded = 0;
  let cashWithdrawals = 0;
  let unclassifiedDebits = 0;

  const catTotals = new Map<string, { amount: number; count: number }>();
  const trendMap = new Map<string, { amount: number; count: number }>();

  // For custom ranges, pick an intelligent trend bucket resolution based on span length
  let effectiveTrendGranularity: 'daily' | 'weekly' | 'monthly' =
    granularity === 'custom' ? 'daily' : granularity;
  if (granularity === 'custom' && effectiveDateFrom && effectiveDateTo) {
    const spanDays = inclusiveDayCount(effectiveDateFrom, effectiveDateTo);
    if (spanDays > 120) effectiveTrendGranularity = 'monthly';
    else if (spanDays > 35) effectiveTrendGranularity = 'weekly';
    else effectiveTrendGranularity = 'daily';
  }

  for (const tx of periodTxs) {
    const cls = getEffectiveClassification(tx);
    if (cls === 'internal_transfer' || tx.isInternalTransfer) continue;

    const expenseAmt = getTransactionActualExpense(tx, { creditCardExpenseMode });
    if (expenseAmt > 0) {
      totalExpenses += expenseAmt;
      transactionCount += 1;
      if (cls === 'credit_card_bill_payment') {
        creditCardBillPaymentsIncluded += expenseAmt;
      }

      const catId = tx.categoryId || 'uncategorized';
      const curCat = catTotals.get(catId) || { amount: 0, count: 0 };
      curCat.amount += expenseAmt;
      curCat.count += 1;
      catTotals.set(catId, curCat);

      if (/^\d{4}-\d{2}-\d{2}$/.test(tx.date)) {
        const periodKey =
          effectiveTrendGranularity === 'monthly'
            ? tx.date.slice(0, 7)
            : effectiveTrendGranularity === 'weekly'
              ? getIsoWeekStart(tx.date)
              : tx.date;
        const curTrend = trendMap.get(periodKey) || { amount: 0, count: 0 };
        curTrend.amount += expenseAmt;
        curTrend.count += 1;
        trendMap.set(periodKey, curTrend);
      }
      continue;
    }

    // Track excluded non-expense debits transparently
    if (tx.debit > 0) {
      switch (cls) {
        case 'money_lent':
          moneyLent += tx.debit;
          break;
        case 'investment':
          investments += tx.debit;
          break;
        case 'personal_loan_emi':
        case 'loan_principal_repaid':
          personalLoanEmisAndRepayments += tx.debit;
          break;
        case 'credit_card_emi':
          creditCardEmisExcluded += tx.debit;
          break;
        case 'cash_withdrawal':
          cashWithdrawals += tx.debit;
          break;
        case 'unclassified':
          unclassifiedDebits += tx.debit;
          break;
        default:
          break;
      }
    }
  }

  const internalTransfers = computeDeduplicatedInternalTransfers(periodTxs).volume;
  totalExpenses = roundMoney(totalExpenses);
  const averageTransactionAmount =
    transactionCount > 0 ? roundMoney(totalExpenses / transactionCount) : 0;

  const categoryBreakdown: ExpenseCategoryRow[] = Array.from(catTotals.entries())
    .map(([categoryId, data]) => {
      const cat = categoryMap.get(categoryId);
      const amount = roundMoney(data.amount);
      return {
        categoryId,
        name: cat?.name || (categoryId === 'uncategorized' ? 'Uncategorized' : categoryId),
        color: cat?.color || '#64748b',
        amount,
        count: data.count,
        average: data.count > 0 ? roundMoney(amount / data.count) : 0,
        sharePct: totalExpenses > 0 ? roundMoney((amount / totalExpenses) * 100) : 0,
      };
    })
    .sort((a, b) => b.amount - a.amount);

  const trendPoints: ExpenseTrendPoint[] = Array.from(trendMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([periodKey, data]) => {
      const amount = roundMoney(data.amount);
      return {
        periodKey,
        label: formatTrendLabel(periodKey, effectiveTrendGranularity),
        amount,
        count: data.count,
        average: data.count > 0 ? roundMoney(amount / data.count) : 0,
      };
    });

  // Previous-period comparison (ONLY when explicit date window is selected or derivable and prior data exists)
  let previousPeriodComparison: PreviousPeriodComparison = {
    hasPriorData: false,
    priorDateFrom: null,
    priorDateTo: null,
    priorTotalExpenses: null,
    priorTransactionCount: null,
    deltaAmount: null,
    deltaPct: null,
    reason: 'Select a bounded period with prior transaction history to compare.',
  };

  if (dateFrom && dateTo && dateFrom <= dateTo) {
    const spanDays = inclusiveDayCount(dateFrom, dateTo);
    const priorDateTo = addDaysIso(dateFrom, -1);
    const priorDateFrom = addDaysIso(priorDateTo, -(spanDays - 1));

    const priorWindowTxs = accountScoped.filter(
      (t) => t.date >= priorDateFrom && t.date <= priorDateTo
    );

    if (priorWindowTxs.length > 0) {
      let priorTotalExpenses = 0;
      let priorTransactionCount = 0;
      for (const tx of priorWindowTxs) {
        const exp = getTransactionActualExpense(tx, { creditCardExpenseMode });
        if (exp > 0) {
          priorTotalExpenses += exp;
          priorTransactionCount += 1;
        }
      }
      priorTotalExpenses = roundMoney(priorTotalExpenses);
      const deltaAmount = roundMoney(totalExpenses - priorTotalExpenses);
      const deltaPct =
        priorTotalExpenses > 0 ? roundMoney((deltaAmount / priorTotalExpenses) * 100) : null;

      previousPeriodComparison = {
        hasPriorData: true,
        priorDateFrom,
        priorDateTo,
        priorTotalExpenses,
        priorTransactionCount,
        deltaAmount,
        deltaPct,
      };
    } else {
      previousPeriodComparison = {
        hasPriorData: false,
        priorDateFrom,
        priorDateTo,
        priorTotalExpenses: null,
        priorTransactionCount: null,
        deltaAmount: null,
        deltaPct: null,
        reason: `No recorded transactions between ${priorDateFrom} and ${priorDateTo}.`,
      };
    }
  } else if (!dateFrom && !dateTo && trendPoints.length >= 2) {
    // All-time view: compare latest period bucket against immediately preceding bucket
    const latest = trendPoints[trendPoints.length - 1];
    const prior = trendPoints[trendPoints.length - 2];
    const deltaAmount = roundMoney(latest.amount - prior.amount);
    const deltaPct = prior.amount > 0 ? roundMoney((deltaAmount / prior.amount) * 100) : null;
    previousPeriodComparison = {
      hasPriorData: true,
      priorDateFrom: prior.periodKey,
      priorDateTo: prior.periodKey,
      priorTotalExpenses: prior.amount,
      priorTransactionCount: prior.count,
      deltaAmount,
      deltaPct,
      reason: `Comparing ${latest.label} vs ${prior.label}`,
    };
  }

  const totalExcludedDebits = roundMoney(
    moneyLent +
      investments +
      personalLoanEmisAndRepayments +
      creditCardEmisExcluded +
      cashWithdrawals +
      internalTransfers +
      unclassifiedDebits
  );

  return {
    granularity,
    effectiveDateFrom,
    effectiveDateTo,
    totalExpenses,
    transactionCount,
    averageTransactionAmount,
    categoryBreakdown,
    trendPoints,
    excludedNonExpenseTotals: {
      moneyLent: roundMoney(moneyLent),
      investments: roundMoney(investments),
      personalLoanEmisAndRepayments: roundMoney(personalLoanEmisAndRepayments),
      creditCardEmisExcluded: roundMoney(creditCardEmisExcluded),
      cashWithdrawals: roundMoney(cashWithdrawals),
      internalTransfers: roundMoney(internalTransfers),
      unclassifiedDebits: roundMoney(unclassifiedDebits),
      totalExcludedDebits,
    },
    previousPeriodComparison,
    creditCardBillPaymentsIncluded: roundMoney(creditCardBillPaymentsIncluded),
  };
}

// ---------------------------------------------------------------------------
// 4. Monthly Financial Summary (All 14 Required Items, Zero Double-Counting)
// ---------------------------------------------------------------------------

export interface MonthlyFinancialSummaryRow {
  month: string; // YYYY-MM
  label: string; // e.g. "Apr 2025"
  openingBankBalance: number;
  totalMoneyReceived: number; // All external non-internal-transfer credits
  familyContributions: number;
  interestCredits: number; // Loan interest + bank savings interest
  loanInterestCredits: number;
  bankInterestCredits: number;
  actualPersonalExpenses: number; // actual_expense + bank_charges + CC bill payments (counted once)
  moneyLent: number;
  principalRecovered: number;
  investments: number;
  investmentRedemptions: number;
  loanRepaymentsAndEmis: number; // loan_principal_repaid + personal_loan_emi
  creditCardBillPayments: number; // Included once inside actualPersonalExpenses; shown separately for visibility
  creditCardEmisExcluded: number; // Excluded from actualPersonalExpenses to prevent double-counting
  internalTransfers: number; // Deduplicated transfer volume (paired legs counted once)
  closingBankBalance: number;
  openingNetWorth: number;
  closingNetWorth: number;
  netWorthChange: number; // closingNetWorth - openingNetWorth
  transactionCount: number;
}

export interface MonthlyFinancialSummaryReport {
  months: MonthlyFinancialSummaryRow[];
  totals: {
    totalMoneyReceived: number;
    familyContributions: number;
    interestCredits: number;
    actualPersonalExpenses: number;
    moneyLent: number;
    principalRecovered: number;
    investments: number;
    investmentRedemptions: number;
    loanRepaymentsAndEmis: number;
    creditCardBillPayments: number;
    internalTransfers: number;
    netWorthChange: number;
  };
}

function formatMonthLabel(ym: string): string {
  const [y, m] = ym.split('-');
  const names = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const idx = Math.max(0, Math.min(11, Number(m) - 1));
  return `${names[idx]} ${y}`;
}

export function computeMonthlyFinancialSummaries(params: {
  accounts: BankAccount[];
  transactions: Transaction[];
  loans?: LoanRecord[];
  loanRepayments?: LoanRepayment[];
  selectedAccountId?: string;
  dateFrom?: string;
  dateTo?: string;
  creditCardExpenseMode?: CreditCardExpenseAccountingMode;
}): MonthlyFinancialSummaryReport {
  const {
    accounts,
    transactions,
    loans = [],
    loanRepayments = [],
    selectedAccountId = 'all',
    dateFrom,
    dateTo,
    creditCardExpenseMode = 'bill_payment',
  } = params;

  const accountScopeMatch = (accountId?: string) =>
    selectedAccountId === 'all' || accountId === selectedAccountId;

  const scopedTxs = transactions.filter((tx) => accountScopeMatch(tx.accountId));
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

  // Collect all unique YYYY-MM months within scope & filter bounds
  const monthSet = new Set<string>();
  const fromMonth = dateFrom ? dateFrom.slice(0, 7) : undefined;
  const toMonth = dateTo ? dateTo.slice(0, 7) : undefined;

  const addIfInFilter = (dateStr: string) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return;
    const ym = dateStr.slice(0, 7);
    if (fromMonth && ym < fromMonth) return;
    if (toMonth && ym > toMonth) return;
    monthSet.add(ym);
  };

  for (const tx of scopedTxs) addIfInFilter(tx.date);
  for (const l of standaloneLoans) addIfInFilter(l.dateLent);
  for (const r of standaloneRepayments) addIfInFilter(r.date);

  const sortedMonths = Array.from(monthSet).sort();

  const rows: MonthlyFinancialSummaryRow[] = [];

  for (const ym of sortedMonths) {
    const monthStart = getMonthFirstDayIso(ym);
    const monthEnd = getMonthLastDayIso(ym);
    const dayBeforeMonth = addDaysIso(monthStart, -1);

    // Exact balance-sheet snapshots at start & end of month (guarantees exact balance & Net Worth continuity)
    const openingSnapshot = computeNetWorthSummary({
      accounts,
      transactions,
      loans,
      loanRepayments,
      dateTo: dayBeforeMonth,
      selectedAccountId,
      creditCardExpenseMode,
    });
    const closingSnapshot = computeNetWorthSummary({
      accounts,
      transactions,
      loans,
      loanRepayments,
      dateTo: monthEnd,
      selectedAccountId,
      creditCardExpenseMode,
    });

    const monthTxs = scopedTxs.filter((tx) => tx.date >= monthStart && tx.date <= monthEnd);

    let totalMoneyReceived = 0;
    let familyContributions = 0;
    let loanInterestCredits = 0;
    let bankInterestCredits = 0;
    let actualPersonalExpenses = 0;
    let moneyLent = 0;
    let principalRecovered = 0;
    let investments = 0;
    let investmentRedemptions = 0;
    let loanRepaymentsAndEmis = 0;
    let creditCardBillPayments = 0;
    let creditCardEmisExcluded = 0;

    for (const tx of monthTxs) {
      const cls = getEffectiveClassification(tx);
      if (cls === 'internal_transfer' || tx.isInternalTransfer) continue;

      if (tx.credit > 0) {
        totalMoneyReceived += tx.credit;
      }

      // Expense contribution (strictly once; CC bill payment counted once, CC EMI excluded by default)
      const exp = getTransactionActualExpense(tx, { creditCardExpenseMode });
      if (exp > 0) {
        actualPersonalExpenses += exp;
      }

      // Split repayment support
      if (tx.loanRepaymentPrincipal !== undefined || tx.loanRepaymentInterest !== undefined) {
        principalRecovered += Math.max(0, tx.loanRepaymentPrincipal || 0);
        loanInterestCredits += Math.max(0, tx.loanRepaymentInterest || 0);
        continue;
      }

      switch (cls) {
        case 'family_contribution':
          familyContributions += tx.credit;
          break;
        case 'loan_interest_received':
          loanInterestCredits += tx.credit;
          break;
        case 'actual_income':
          if (isBankInterestCreditTx(tx)) {
            bankInterestCredits += tx.credit;
          }
          break;
        case 'money_lent':
          moneyLent += tx.debit;
          break;
        case 'loan_principal_recovered':
          principalRecovered += tx.credit;
          break;
        case 'investment':
          investments += tx.debit;
          break;
        case 'investment_redemption':
          investmentRedemptions += tx.credit;
          break;
        case 'loan_principal_repaid':
        case 'personal_loan_emi':
          loanRepaymentsAndEmis += tx.debit;
          break;
        case 'credit_card_bill_payment':
          creditCardBillPayments += tx.debit;
          break;
        case 'credit_card_emi':
          creditCardEmisExcluded += tx.debit;
          break;
        default:
          break;
      }
    }

    // Include standalone loans & repayments in this month without double-counting bank-linked ones
    for (const l of standaloneLoans) {
      if (l.dateLent >= monthStart && l.dateLent <= monthEnd) {
        moneyLent += Math.max(0, l.principalAmount);
      }
    }
    for (const r of standaloneRepayments) {
      if (r.date >= monthStart && r.date <= monthEnd) {
        principalRecovered += Math.max(0, r.principalAmount);
        loanInterestCredits += Math.max(0, r.interestAmount);
      }
    }

    const internalTransfers = computeDeduplicatedInternalTransfers(monthTxs).volume;
    const interestCredits = roundMoney(loanInterestCredits + bankInterestCredits);
    const netWorthChange = roundMoney(closingSnapshot.netWorth - openingSnapshot.netWorth);

    rows.push({
      month: ym,
      label: formatMonthLabel(ym),
      openingBankBalance: openingSnapshot.bankBalances,
      totalMoneyReceived: roundMoney(totalMoneyReceived),
      familyContributions: roundMoney(familyContributions),
      interestCredits,
      loanInterestCredits: roundMoney(loanInterestCredits),
      bankInterestCredits: roundMoney(bankInterestCredits),
      actualPersonalExpenses: roundMoney(actualPersonalExpenses),
      moneyLent: roundMoney(moneyLent),
      principalRecovered: roundMoney(principalRecovered),
      investments: roundMoney(investments),
      investmentRedemptions: roundMoney(investmentRedemptions),
      loanRepaymentsAndEmis: roundMoney(loanRepaymentsAndEmis),
      creditCardBillPayments: roundMoney(creditCardBillPayments),
      creditCardEmisExcluded: roundMoney(creditCardEmisExcluded),
      internalTransfers: roundMoney(internalTransfers),
      closingBankBalance: closingSnapshot.bankBalances,
      openingNetWorth: openingSnapshot.netWorth,
      closingNetWorth: closingSnapshot.netWorth,
      netWorthChange,
      transactionCount: monthTxs.length,
    });
  }

  const totals = {
    totalMoneyReceived: roundMoney(rows.reduce((s, r) => s + r.totalMoneyReceived, 0)),
    familyContributions: roundMoney(rows.reduce((s, r) => s + r.familyContributions, 0)),
    interestCredits: roundMoney(rows.reduce((s, r) => s + r.interestCredits, 0)),
    actualPersonalExpenses: roundMoney(rows.reduce((s, r) => s + r.actualPersonalExpenses, 0)),
    moneyLent: roundMoney(rows.reduce((s, r) => s + r.moneyLent, 0)),
    principalRecovered: roundMoney(rows.reduce((s, r) => s + r.principalRecovered, 0)),
    investments: roundMoney(rows.reduce((s, r) => s + r.investments, 0)),
    investmentRedemptions: roundMoney(rows.reduce((s, r) => s + r.investmentRedemptions, 0)),
    loanRepaymentsAndEmis: roundMoney(rows.reduce((s, r) => s + r.loanRepaymentsAndEmis, 0)),
    creditCardBillPayments: roundMoney(rows.reduce((s, r) => s + r.creditCardBillPayments, 0)),
    internalTransfers: roundMoney(rows.reduce((s, r) => s + r.internalTransfers, 0)),
    netWorthChange: roundMoney(rows.reduce((s, r) => s + r.netWorthChange, 0)),
  };

  return { months: rows, totals };
}

// ---------------------------------------------------------------------------
// 5. People & Merchants Analytics Intelligence
// ---------------------------------------------------------------------------

export interface PersonLendingHistoryEntry {
  id: string;
  date: string;
  kind: 'lent' | 'principal_recovered' | 'interest_received';
  amount: number;
  description: string;
  txId?: string;
  loanId?: string;
  bankName?: string;
}

export interface PersonLendingAnalyticsRow {
  key: string;
  name: string;
  entityId?: string;
  groupId?: string;
  groupName?: string;
  totalLent: number;
  principalRecovered: number;
  interestReceived: number;
  outstandingReceivables: number;
  recoveryPct: number;
  entryCount: number;
  lastActivityDate: string;
  history: PersonLendingHistoryEntry[];
}

export interface FamilyGroupLendingSummary {
  groupId: string;
  groupName: string;
  groupType: ContactGroup['groupType'];
  memberCount: number;
  totalLent: number;
  principalRecovered: number;
  interestReceived: number;
  outstandingReceivables: number;
  /** Individual members kept strictly separate — never merged into a single financial record */
  members: PersonLendingAnalyticsRow[];
}

export interface MerchantMonthlySpendPoint {
  month: string;
  label: string;
  amount: number;
  count: number;
}

export interface MerchantAnalyticsRow {
  key: string;
  name: string;
  entityId?: string;
  isDirectoryConfirmed: boolean;
  totalActualSpending: number;
  transactionCount: number;
  averageTransactionAmount: number;
  shareOfMerchantSpendPct: number;
  monthlySpending: MerchantMonthlySpendPoint[];
  lastTransactionDate: string;
}

export interface PeopleAndMerchantsIntelligence {
  people: {
    totalLent: number;
    totalPrincipalRecovered: number;
    totalInterestReceived: number;
    totalOutstandingReceivables: number;
    rows: PersonLendingAnalyticsRow[];
    familyGroups: FamilyGroupLendingSummary[];
  };
  merchants: {
    totalActualSpending: number;
    totalTransactionCount: number;
    uniqueMerchantCount: number;
    topBySpend: MerchantAnalyticsRow[];
    mostFrequent: MerchantAnalyticsRow[];
    allMerchants: MerchantAnalyticsRow[];
    monthlyMerchantTotals: MerchantMonthlySpendPoint[];
  };
}

export function computePeopleAndMerchantsIntelligence(params: {
  transactions: Transaction[];
  entities: Entity[];
  contactGroups?: ContactGroup[];
  loans?: LoanRecord[];
  loanRepayments?: LoanRepayment[];
  dateFrom?: string;
  dateTo?: string;
  selectedAccountId?: string;
  creditCardExpenseMode?: CreditCardExpenseAccountingMode;
}): PeopleAndMerchantsIntelligence {
  const {
    transactions,
    entities,
    contactGroups = [],
    loans = [],
    loanRepayments = [],
    dateFrom,
    dateTo,
    selectedAccountId = 'all',
    creditCardExpenseMode = 'bill_payment',
  } = params;

  const entityMap = new Map(entities.map((e) => [e.id, e]));
  const groupMap = new Map(contactGroups.map((g) => [g.id, g]));
  const txMap = new Map(transactions.map((t) => [t.id, t]));

  const accountScopeMatch = (accountId?: string) =>
    selectedAccountId === 'all' || accountId === selectedAccountId;
  const inPeriod = (date: string) => {
    if (dateFrom && date < dateFrom) return false;
    if (dateTo && date > dateTo) return false;
    return true;
  };

  // --- A. People Lending & Receivables (merging LoanRecords/LoanRepayments + unlinked lending txs without double-counting) ---
  const personMap = new Map<string, PersonLendingAnalyticsRow>();

  const getOrCreatePerson = (
    ent: Entity | undefined,
    fallbackName: string
  ): PersonLendingAnalyticsRow => {
    const cleanName = (ent?.name || fallbackName || 'Unknown Person').trim();
    const key = ent ? `ent:${ent.id}` : `name:${cleanName.toLowerCase()}`;
    let row = personMap.get(key);
    if (!row) {
      const grp = ent?.groupId ? groupMap.get(ent.groupId) : undefined;
      row = {
        key,
        name: cleanName,
        entityId: ent?.id,
        groupId: grp?.id,
        groupName: grp?.name,
        totalLent: 0,
        principalRecovered: 0,
        interestReceived: 0,
        outstandingReceivables: 0,
        recoveryPct: 0,
        entryCount: 0,
        lastActivityDate: '',
        history: [],
      };
      personMap.set(key, row);
    }
    return row;
  };

  const linkedDisbursementTxIds = new Set<string>();
  const linkedRepaymentTxIds = new Set<string>();
  const loanById = new Map(loans.map((l) => [l.id, l]));

  // 1. Process explicit LoanRecords
  for (const loan of loans) {
    if (loan.disbursementTxId) linkedDisbursementTxIds.add(loan.disbursementTxId);
    const linkedTx = loan.disbursementTxId ? txMap.get(loan.disbursementTxId) : undefined;
    const effectiveAccountId = linkedTx?.accountId || loan.sourceAccountId;
    if (effectiveAccountId && !accountScopeMatch(effectiveAccountId)) continue;
    if (!inPeriod(loan.dateLent)) continue;

    const ent = loan.entityId
      ? entityMap.get(loan.entityId)
      : linkedTx
        ? resolveTransactionEntity(linkedTx, entities, entityMap)
        : undefined;
    const row = getOrCreatePerson(ent, loan.borrowerName);
    const amt = Math.max(0, Number(loan.principalAmount) || 0);
    if (amt <= 0) continue;

    row.totalLent = roundMoney(row.totalLent + amt);
    row.history.push({
      id: `loan:${loan.id}`,
      date: loan.dateLent,
      kind: 'lent',
      amount: roundMoney(amt),
      description: loan.notes || linkedTx?.description || `Loan to ${row.name}`,
      txId: linkedTx?.id,
      loanId: loan.id,
      bankName: linkedTx?.bankName,
    });
  }

  // 2. Process explicit LoanRepayments
  for (const rep of loanRepayments) {
    if (rep.transactionId) linkedRepaymentTxIds.add(rep.transactionId);
    const linkedTx = rep.transactionId ? txMap.get(rep.transactionId) : undefined;
    const parentLoan = loanById.get(rep.loanId);
    const effectiveAccountId = linkedTx?.accountId || rep.accountId || parentLoan?.sourceAccountId;
    if (effectiveAccountId && !accountScopeMatch(effectiveAccountId)) continue;
    if (!inPeriod(rep.date)) continue;

    const ent = parentLoan?.entityId
      ? entityMap.get(parentLoan.entityId)
      : linkedTx
        ? resolveTransactionEntity(linkedTx, entities, entityMap)
        : undefined;
    const row = getOrCreatePerson(ent, parentLoan?.borrowerName || linkedTx?.beneficiary || 'Borrower');

    const princ = Math.max(0, Number(rep.principalAmount) || 0);
    const intr = Math.max(0, Number(rep.interestAmount) || 0);

    if (princ > 0) {
      row.principalRecovered = roundMoney(row.principalRecovered + princ);
      row.history.push({
        id: `rep-p:${rep.id}`,
        date: rep.date,
        kind: 'principal_recovered',
        amount: roundMoney(princ),
        description: rep.notes || linkedTx?.description || 'Loan principal recovered',
        txId: linkedTx?.id,
        loanId: rep.loanId,
        bankName: linkedTx?.bankName,
      });
    }
    if (intr > 0) {
      row.interestReceived = roundMoney(row.interestReceived + intr);
      row.history.push({
        id: `rep-i:${rep.id}`,
        date: rep.date,
        kind: 'interest_received',
        amount: roundMoney(intr),
        description: rep.notes || linkedTx?.description || 'Loan interest received',
        txId: linkedTx?.id,
        loanId: rep.loanId,
        bankName: linkedTx?.bankName,
      });
    }
  }

  // 3. Process unlinked bank transactions classified as lending / principal recovery / loan interest
  for (const tx of transactions) {
    if (!accountScopeMatch(tx.accountId)) continue;
    if (!inPeriod(tx.date)) continue;
    if (isInternalTransferTx(tx)) continue;

    const cls = getEffectiveClassification(tx);
    const hasSplit = tx.loanRepaymentPrincipal !== undefined || tx.loanRepaymentInterest !== undefined;

    if (cls === 'money_lent' && !linkedDisbursementTxIds.has(tx.id) && tx.debit > 0) {
      const ent = resolveTransactionEntity(tx, entities, entityMap);
      const row = getOrCreatePerson(ent, tx.beneficiary);
      row.totalLent = roundMoney(row.totalLent + tx.debit);
      row.history.push({
        id: `tx-lent:${tx.id}`,
        date: tx.date,
        kind: 'lent',
        amount: roundMoney(tx.debit),
        description: tx.description || tx.originalNarration || 'Money lent',
        txId: tx.id,
        bankName: tx.bankName,
      });
      continue;
    }

    if (hasSplit && !linkedRepaymentTxIds.has(tx.id)) {
      const ent = resolveTransactionEntity(tx, entities, entityMap);
      const row = getOrCreatePerson(ent, tx.beneficiary);
      const princ = Math.max(0, tx.loanRepaymentPrincipal || 0);
      const intr = Math.max(0, tx.loanRepaymentInterest || 0);
      if (princ > 0) {
        row.principalRecovered = roundMoney(row.principalRecovered + princ);
        row.history.push({
          id: `tx-princ:${tx.id}`,
          date: tx.date,
          kind: 'principal_recovered',
          amount: roundMoney(princ),
          description: tx.description || tx.originalNarration || 'Principal recovered',
          txId: tx.id,
          bankName: tx.bankName,
        });
      }
      if (intr > 0) {
        row.interestReceived = roundMoney(row.interestReceived + intr);
        row.history.push({
          id: `tx-int:${tx.id}`,
          date: tx.date,
          kind: 'interest_received',
          amount: roundMoney(intr),
          description: tx.description || tx.originalNarration || 'Interest received',
          txId: tx.id,
          bankName: tx.bankName,
        });
      }
      continue;
    }

    if (cls === 'loan_principal_recovered' && !linkedRepaymentTxIds.has(tx.id) && tx.credit > 0) {
      const ent = resolveTransactionEntity(tx, entities, entityMap);
      const row = getOrCreatePerson(ent, tx.beneficiary);
      row.principalRecovered = roundMoney(row.principalRecovered + tx.credit);
      row.history.push({
        id: `tx-princ:${tx.id}`,
        date: tx.date,
        kind: 'principal_recovered',
        amount: roundMoney(tx.credit),
        description: tx.description || tx.originalNarration || 'Principal recovered',
        txId: tx.id,
        bankName: tx.bankName,
      });
    } else if (cls === 'loan_interest_received' && !linkedRepaymentTxIds.has(tx.id) && tx.credit > 0) {
      const ent = resolveTransactionEntity(tx, entities, entityMap);
      const row = getOrCreatePerson(ent, tx.beneficiary);
      row.interestReceived = roundMoney(row.interestReceived + tx.credit);
      row.history.push({
        id: `tx-int:${tx.id}`,
        date: tx.date,
        kind: 'interest_received',
        amount: roundMoney(tx.credit),
        description: tx.description || tx.originalNarration || 'Interest received',
        txId: tx.id,
        bankName: tx.bankName,
      });
    }
  }

  const peopleRows: PersonLendingAnalyticsRow[] = Array.from(personMap.values())
    .map((row) => {
      row.history.sort((a, b) => b.date.localeCompare(a.date));
      const outstandingReceivables = Math.max(0, roundMoney(row.totalLent - row.principalRecovered));
      const recoveryPct =
        row.totalLent > 0
          ? Math.min(100, Math.round((row.principalRecovered / row.totalLent) * 100))
          : 0;
      return {
        ...row,
        outstandingReceivables,
        recoveryPct,
        entryCount: row.history.length,
        lastActivityDate: row.history[0]?.date || '',
      };
    })
    .sort(
      (a, b) =>
        b.outstandingReceivables - a.outstandingReceivables ||
        b.totalLent - a.totalLent ||
        b.interestReceived - a.interestReceived
    );

  // Build Family Group summaries WITHOUT merging individual member records
  const familyGroupAcc = new Map<string, FamilyGroupLendingSummary>();
  for (const row of peopleRows) {
    if (!row.groupId) continue;
    const grp = groupMap.get(row.groupId);
    if (!grp) continue;
    let gSummary = familyGroupAcc.get(grp.id);
    if (!gSummary) {
      gSummary = {
        groupId: grp.id,
        groupName: grp.name,
        groupType: grp.groupType,
        memberCount: 0,
        totalLent: 0,
        principalRecovered: 0,
        interestReceived: 0,
        outstandingReceivables: 0,
        members: [],
      };
      familyGroupAcc.set(grp.id, gSummary);
    }
    gSummary.members.push(row);
    gSummary.memberCount = gSummary.members.length;
    gSummary.totalLent = roundMoney(gSummary.totalLent + row.totalLent);
    gSummary.principalRecovered = roundMoney(gSummary.principalRecovered + row.principalRecovered);
    gSummary.interestReceived = roundMoney(gSummary.interestReceived + row.interestReceived);
    gSummary.outstandingReceivables = roundMoney(
      gSummary.outstandingReceivables + row.outstandingReceivables
    );
  }
  const familyGroups = Array.from(familyGroupAcc.values()).sort(
    (a, b) => b.outstandingReceivables - a.outstandingReceivables || b.totalLent - a.totalLent
  );

  // --- B. Merchants Intelligence (Actual Expenses ONLY, strict person vs merchant separation) ---
  const merchantAcc = new Map<
    string,
    {
      key: string;
      name: string;
      entityId?: string;
      isDirectoryConfirmed: boolean;
      totalActualSpending: number;
      transactionCount: number;
      lastTransactionDate: string;
      monthlyMap: Map<string, { amount: number; count: number }>;
    }
  >();
  const overallMerchantMonthly = new Map<string, { amount: number; count: number }>();

  for (const tx of transactions) {
    if (!accountScopeMatch(tx.accountId)) continue;
    if (!inPeriod(tx.date)) continue;
    if (isInternalTransferTx(tx)) continue;

    const expenseAmt = getTransactionActualExpense(tx, { creditCardExpenseMode });
    if (expenseAmt <= 0) continue;

    const ent = resolveTransactionEntity(tx, entities, entityMap);
    const label = (ent?.name || tx.beneficiary || 'Unknown').trim();
    const isMerchant = ent
      ? ent.entityType !== 'person'
      : isLikelyMerchantName(label);
    if (!isMerchant) continue;

    const key = ent ? `ent:${ent.id}` : `unlinked:${label.toLowerCase()}`;
    let entry = merchantAcc.get(key);
    if (!entry) {
      entry = {
        key,
        name: label,
        entityId: ent?.id,
        isDirectoryConfirmed: Boolean(ent),
        totalActualSpending: 0,
        transactionCount: 0,
        lastTransactionDate: '',
        monthlyMap: new Map(),
      };
      merchantAcc.set(key, entry);
    }

    entry.totalActualSpending = roundMoney(entry.totalActualSpending + expenseAmt);
    entry.transactionCount += 1;
    if (tx.date > entry.lastTransactionDate) {
      entry.lastTransactionDate = tx.date;
    }

    const ym = tx.date.slice(0, 7);
    if (/^\d{4}-\d{2}$/.test(ym)) {
      const mCell = entry.monthlyMap.get(ym) || { amount: 0, count: 0 };
      mCell.amount = roundMoney(mCell.amount + expenseAmt);
      mCell.count += 1;
      entry.monthlyMap.set(ym, mCell);

      const overallCell = overallMerchantMonthly.get(ym) || { amount: 0, count: 0 };
      overallCell.amount = roundMoney(overallCell.amount + expenseAmt);
      overallCell.count += 1;
      overallMerchantMonthly.set(ym, overallCell);
    }
  }

  const totalMerchantSpend = roundMoney(
    Array.from(merchantAcc.values()).reduce((s, m) => s + m.totalActualSpending, 0)
  );
  const totalMerchantTxCount = Array.from(merchantAcc.values()).reduce(
    (s, m) => s + m.transactionCount,
    0
  );

  const allMerchants: MerchantAnalyticsRow[] = Array.from(merchantAcc.values()).map((m) => ({
    key: m.key,
    name: m.name,
    entityId: m.entityId,
    isDirectoryConfirmed: m.isDirectoryConfirmed,
    totalActualSpending: m.totalActualSpending,
    transactionCount: m.transactionCount,
    averageTransactionAmount:
      m.transactionCount > 0 ? roundMoney(m.totalActualSpending / m.transactionCount) : 0,
    shareOfMerchantSpendPct:
      totalMerchantSpend > 0 ? roundMoney((m.totalActualSpending / totalMerchantSpend) * 100) : 0,
    monthlySpending: Array.from(m.monthlyMap.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([month, d]) => ({
        month,
        label: formatMonthLabel(month),
        amount: d.amount,
        count: d.count,
      })),
    lastTransactionDate: m.lastTransactionDate,
  }));

  const topBySpend = [...allMerchants]
    .sort((a, b) => b.totalActualSpending - a.totalActualSpending || b.transactionCount - a.transactionCount)
    .slice(0, 10);

  const mostFrequent = [...allMerchants]
    .sort((a, b) => b.transactionCount - a.transactionCount || b.totalActualSpending - a.totalActualSpending)
    .slice(0, 10);

  const monthlyMerchantTotals: MerchantMonthlySpendPoint[] = Array.from(
    overallMerchantMonthly.entries()
  )
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([month, d]) => ({
      month,
      label: formatMonthLabel(month),
      amount: d.amount,
      count: d.count,
    }));

  return {
    people: {
      totalLent: roundMoney(peopleRows.reduce((s, r) => s + r.totalLent, 0)),
      totalPrincipalRecovered: roundMoney(
        peopleRows.reduce((s, r) => s + r.principalRecovered, 0)
      ),
      totalInterestReceived: roundMoney(
        peopleRows.reduce((s, r) => s + r.interestReceived, 0)
      ),
      totalOutstandingReceivables: roundMoney(
        peopleRows.reduce((s, r) => s + r.outstandingReceivables, 0)
      ),
      rows: peopleRows,
      familyGroups,
    },
    merchants: {
      totalActualSpending: totalMerchantSpend,
      totalTransactionCount: totalMerchantTxCount,
      uniqueMerchantCount: allMerchants.length,
      topBySpend,
      mostFrequent,
      allMerchants,
      monthlyMerchantTotals,
    },
  };
}
