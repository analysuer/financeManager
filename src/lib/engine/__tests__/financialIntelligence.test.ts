import assert from 'node:assert/strict';
import type {
  BankAccount,
  Category,
  ContactGroup,
  Entity,
  LoanRecord,
  LoanRepayment,
  Transaction,
} from '../../../types/finance';
import {
  computeDashboardOverviewMetrics,
  computeExpenseAnalyticsReport,
  computeMonthlyFinancialSummaries,
  computeNetWorthSummary,
  computePeopleAndMerchantsIntelligence,
  getTransactionInterestCredit,
} from '../financialIntelligenceEngine';

function makeAccount(overrides: Partial<BankAccount> & { id: string }): BankAccount {
  return {
    bankName: 'HDFC Bank',
    bankCode: 'HDFC',
    customName: 'HDFC Main',
    accountNumberMasked: 'XXXX1234',
    accountType: 'savings',
    openingBalance: 0,
    color: '#2563eb',
    isDemo: false,
    createdAt: '2025-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeTx(
  overrides: Partial<Transaction> & { id: string; date: string; accountId: string }
): Transaction {
  return {
    bankName: 'HDFC Bank',
    originalNarration: overrides.description || 'TEST TX',
    normalizedNarration: overrides.description || 'TEST TX',
    description: overrides.description || 'Test Transaction',
    beneficiary: overrides.beneficiary || 'Counterparty',
    transactionType: 'UPI',
    debit: 0,
    credit: 0,
    categoryId: 'cat_food',
    classification: 'unclassified',
    classificationStatus: 'manual',
    categoryConfidence: 'high',
    isInternalTransfer: false,
    isDemo: false,
    dedupeHash: `hash_${overrides.id}`,
    createdAt: `${overrides.date}T10:00:00.000Z`,
    ...overrides,
  };
}

const CATEGORIES: Category[] = [
  { id: 'cat_food', name: 'Food', subcategories: [], type: 'expense', color: '#f97316', isDefault: true },
  { id: 'cat_rent', name: 'Rent + Electricity', subcategories: [], type: 'expense', color: '#2563eb', isDefault: true },
  { id: 'cat_fuel', name: 'Fuel', subcategories: [], type: 'expense', color: '#0ea5e9', isDefault: true },
  { id: 'cat_cc', name: 'Credit Card Bills', subcategories: [], type: 'expense', color: '#6366f1', isDefault: true },
  { id: 'cat_lending', name: 'Lending', subcategories: [], type: 'both', color: '#8b5cf6', isDefault: true },
  { id: 'cat_investment', name: 'Investment', subcategories: [], type: 'both', color: '#10b981', isDefault: true },
];

let passed = 0;
function test(name: string, fn: () => void) {
  try {
    fn();
    console.log(`  PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL: ${name}`);
    throw err;
  }
}

console.log('Running Phase 5 Financial Intelligence Tests...');

// 1. Expense calculations & strict exclusion of non-expenses + CC double-count prevention
test('1. Expense analytics excludes lending, borrowing, investments, cash, loan EMIs, CC EMIs & internal transfers', () => {
  const txs: Transaction[] = [
    // Actual personal expenses
    makeTx({ id: 'e1', accountId: 'acc1', date: '2025-04-02', debit: 500, beneficiary: 'Swiggy', categoryId: 'cat_food', classification: 'actual_expense' }),
    makeTx({ id: 'e2', accountId: 'acc1', date: '2025-04-05', debit: 15000, beneficiary: 'Landlord', categoryId: 'cat_rent', classification: 'actual_expense' }),
    makeTx({ id: 'e3', accountId: 'acc1', date: '2025-04-10', debit: 100, beneficiary: 'HDFC SMS Fee', categoryId: 'cat_food', classification: 'bank_charges' }),
    // Credit Card Bill Payment (counted ONCE) + Underlying CC EMI (MUST BE EXCLUDED to prevent double counting)
    makeTx({ id: 'cc1', accountId: 'acc1', date: '2025-04-12', debit: 8000, beneficiary: 'HDFC Credit Card', categoryId: 'cat_cc', classification: 'credit_card_bill_payment' }),
    makeTx({ id: 'ccemi', accountId: 'acc1', date: '2025-04-12', debit: 3000, beneficiary: 'HDFC CC EMI', categoryId: 'cat_cc', classification: 'credit_card_emi' }),
    // Non-expense outflows (MUST BE STRICTLY EXCLUDED)
    makeTx({ id: 'lent', accountId: 'acc1', date: '2025-04-14', debit: 20000, beneficiary: 'Rahul', categoryId: 'cat_lending', classification: 'money_lent' }),
    makeTx({ id: 'inv', accountId: 'acc1', date: '2025-04-15', debit: 10000, beneficiary: 'Zerodha SIP', categoryId: 'cat_investment', classification: 'investment' }),
    makeTx({ id: 'plemi', accountId: 'acc1', date: '2025-04-16', debit: 6500, beneficiary: 'Bajaj Finance EMI', categoryId: 'cat_lending', classification: 'personal_loan_emi' }),
    makeTx({ id: 'repay', accountId: 'acc1', date: '2025-04-17', debit: 4000, beneficiary: 'Friend Loan Repay', categoryId: 'cat_lending', classification: 'loan_principal_repaid' }),
    makeTx({ id: 'atm', accountId: 'acc1', date: '2025-04-18', debit: 5000, beneficiary: 'ATM Cash', categoryId: 'cat_food', classification: 'cash_withdrawal' }),
    makeTx({ id: 'tr_out', accountId: 'acc1', date: '2025-04-19', debit: 12000, beneficiary: 'Own SBI', isInternalTransfer: true, classification: 'internal_transfer', transferPairId: 'pair1' }),
    makeTx({ id: 'tr_in', accountId: 'acc2', date: '2025-04-19', credit: 12000, beneficiary: 'Own HDFC', isInternalTransfer: true, classification: 'internal_transfer', transferPairId: 'pair1' }),
  ];

  const report = computeExpenseAnalyticsReport({
    transactions: txs,
    categories: CATEGORIES,
    granularity: 'monthly',
    dateFrom: '2025-04-01',
    dateTo: '2025-04-30',
  });

  // 500 + 15000 + 100 + 8000 = 23600 (CC EMI 3000, lent 20000, inv 10000, plemi 6500, repay 4000, atm 5000, transfer 12000 ALL excluded)
  assert.equal(report.totalExpenses, 23600);
  assert.equal(report.transactionCount, 4);
  assert.equal(report.averageTransactionAmount, 5900);
  assert.equal(report.creditCardBillPaymentsIncluded, 8000);
  assert.equal(report.excludedNonExpenseTotals.moneyLent, 20000);
  assert.equal(report.excludedNonExpenseTotals.investments, 10000);
  assert.equal(report.excludedNonExpenseTotals.personalLoanEmisAndRepayments, 10500);
  assert.equal(report.excludedNonExpenseTotals.creditCardEmisExcluded, 3000);
  assert.equal(report.excludedNonExpenseTotals.cashWithdrawals, 5000);
  assert.equal(report.excludedNonExpenseTotals.internalTransfers, 12000);

  // Category breakdown verification
  const rentCat = report.categoryBreakdown.find((c) => c.categoryId === 'cat_rent');
  assert.ok(rentCat);
  assert.equal(rentCat.amount, 15000);
  assert.equal(rentCat.count, 1);
  assert.equal(rentCat.average, 15000);
});

// 2. Daily, Weekly, Monthly, Custom Date Filters & Previous-Period Comparison
test('2. Daily/Weekly/Monthly/Custom granularity and honest previous-period comparison', () => {
  const txs: Transaction[] = [
    // Prior period (March 1-31)
    makeTx({ id: 'm1', accountId: 'acc1', date: '2025-03-05', debit: 4000, categoryId: 'cat_food', classification: 'actual_expense' }),
    makeTx({ id: 'm2', accountId: 'acc1', date: '2025-03-20', debit: 6000, categoryId: 'cat_rent', classification: 'actual_expense' }),
    // Current period (April 1-30)
    makeTx({ id: 'a1', accountId: 'acc1', date: '2025-04-02', debit: 3000, categoryId: 'cat_food', classification: 'actual_expense' }),
    makeTx({ id: 'a2', accountId: 'acc1', date: '2025-04-02', debit: 1000, categoryId: 'cat_fuel', classification: 'actual_expense' }),
    makeTx({ id: 'a3', accountId: 'acc1', date: '2025-04-16', debit: 8000, categoryId: 'cat_rent', classification: 'actual_expense' }),
  ];

  // Bounded comparison with real prior data (April 1-30 = 30 days -> prior window = March 2-31)
  const aprilDaily = computeExpenseAnalyticsReport({
    transactions: txs,
    categories: CATEGORIES,
    granularity: 'daily',
    dateFrom: '2025-04-01',
    dateTo: '2025-04-30',
  });
  assert.equal(aprilDaily.totalExpenses, 12000);
  assert.equal(aprilDaily.trendPoints.length, 2); // 2025-04-02 (4000) & 2025-04-16 (8000)
  assert.equal(aprilDaily.trendPoints[0].amount, 4000);
  assert.equal(aprilDaily.previousPeriodComparison.hasPriorData, true);
  assert.equal(aprilDaily.previousPeriodComparison.priorTotalExpenses, 10000);
  assert.equal(aprilDaily.previousPeriodComparison.deltaAmount, 2000);
  assert.equal(aprilDaily.previousPeriodComparison.deltaPct, 20);

  // Weekly bucketing
  const aprilWeekly = computeExpenseAnalyticsReport({
    transactions: txs,
    categories: CATEGORIES,
    granularity: 'weekly',
    dateFrom: '2025-04-01',
    dateTo: '2025-04-30',
  });
  assert.equal(aprilWeekly.trendPoints.length, 2);

  // Missing prior period data (March 1-31 has no Feb transactions) -> NEVER fabricated
  const marchCustom = computeExpenseAnalyticsReport({
    transactions: txs,
    categories: CATEGORIES,
    granularity: 'custom',
    dateFrom: '2025-03-01',
    dateTo: '2025-03-31',
  });
  assert.equal(marchCustom.totalExpenses, 10000);
  assert.equal(marchCustom.previousPeriodComparison.hasPriorData, false);
  assert.equal(marchCustom.previousPeriodComparison.priorTotalExpenses, null);
  assert.equal(marchCustom.previousPeriodComparison.deltaAmount, null);
  assert.equal(marchCustom.previousPeriodComparison.deltaPct, null);
});

// 3. Complete 14-Column Monthly Financial Summary (Zero Double Counting + Exact Balance & Net Worth Continuity)
test('3. Monthly financial summary tracks all 14 metrics with exact Opening->Closing balance & Net Worth continuity', () => {
  const accounts: BankAccount[] = [
    makeAccount({ id: 'acc1', bankName: 'HDFC Bank', customName: 'HDFC', openingBalance: 100000 }),
    makeAccount({ id: 'acc2', bankName: 'SBI', customName: 'SBI', openingBalance: 20000 }),
  ];

  const txs: Transaction[] = [
    // Month 1: 2025-04
    makeTx({ id: 't1', accountId: 'acc1', date: '2025-04-01', credit: 80000, beneficiary: 'Employer Salary', classification: 'actual_income' }),
    makeTx({ id: 't2', accountId: 'acc1', date: '2025-04-03', credit: 15000, beneficiary: 'Father', classification: 'family_contribution' }),
    makeTx({ id: 't3', accountId: 'acc1', date: '2025-04-04', credit: 600, beneficiary: 'HDFC Quarterly Interest Cr', transactionType: 'INTEREST', classification: 'actual_income' }),
    makeTx({ id: 't4', accountId: 'acc1', date: '2025-04-05', debit: 12000, beneficiary: 'Swiggy & Rent', classification: 'actual_expense' }),
    makeTx({ id: 't5', accountId: 'acc1', date: '2025-04-08', debit: 5000, beneficiary: 'HDFC CC Bill', classification: 'credit_card_bill_payment' }),
    makeTx({ id: 't6', accountId: 'acc1', date: '2025-04-08', debit: 2000, beneficiary: 'CC EMI', classification: 'credit_card_emi' }),
    makeTx({ id: 't7', accountId: 'acc1', date: '2025-04-10', debit: 30000, beneficiary: 'Rahul', classification: 'money_lent' }),
    makeTx({ id: 't8', accountId: 'acc1', date: '2025-04-12', debit: 25000, beneficiary: 'Mutual Fund SIP', classification: 'investment' }),
    makeTx({ id: 't9', accountId: 'acc1', date: '2025-04-15', debit: 10000, beneficiary: 'Own SBI', isInternalTransfer: true, classification: 'internal_transfer', transferPairId: 'p1' }),
    makeTx({ id: 't10', accountId: 'acc2', date: '2025-04-15', credit: 10000, beneficiary: 'Own HDFC', isInternalTransfer: true, classification: 'internal_transfer', transferPairId: 'p1' }),
    // Month 2: 2025-05
    makeTx({ id: 't11', accountId: 'acc1', date: '2025-05-02', credit: 12000, beneficiary: 'Rahul Repayment', classification: 'loan_principal_recovered', loanRepaymentPrincipal: 10000, loanRepaymentInterest: 2000 }),
    makeTx({ id: 't12', accountId: 'acc1', date: '2025-05-05', credit: 10000, beneficiary: 'MF Redemption', classification: 'investment_redemption' }),
    makeTx({ id: 't13', accountId: 'acc1', date: '2025-05-10', credit: 50000, beneficiary: 'Personal Loan Disbursal', classification: 'money_borrowed' }),
    makeTx({ id: 't14', accountId: 'acc1', date: '2025-05-20', debit: 5000, beneficiary: 'Personal Loan EMI', classification: 'personal_loan_emi' }),
    makeTx({ id: 't15', accountId: 'acc1', date: '2025-05-22', debit: 3000, beneficiary: 'ATM Cash', classification: 'cash_withdrawal' }),
  ];

  const report = computeMonthlyFinancialSummaries({ accounts, transactions: txs });
  assert.equal(report.months.length, 2);

  const apr = report.months[0];
  const may = report.months[1];

  // April exact verification
  assert.equal(apr.openingBankBalance, 120000);
  assert.equal(apr.totalMoneyReceived, 95600); // 80000 + 15000 + 600 (internal transfer excluded!)
  assert.equal(apr.familyContributions, 15000);
  assert.equal(apr.interestCredits, 600); // bank savings interest
  assert.equal(apr.actualPersonalExpenses, 17000); // 12000 + 5000 CC bill (2000 CC EMI excluded!)
  assert.equal(apr.creditCardBillPayments, 5000);
  assert.equal(apr.creditCardEmisExcluded, 2000);
  assert.equal(apr.moneyLent, 30000);
  assert.equal(apr.investments, 25000);
  assert.equal(apr.internalTransfers, 10000); // Deduplicated once, not 20000
  // Closing bank = 120000 + 95600 - (12000+5000+2000+30000+25000) = 141600
  assert.equal(apr.closingBankBalance, 141600);
  // Opening NW = 120000; Closing NW = Bank 141600 + Inv 25000 + Recv 30000 - Liab 0 = 196600 -> Delta = +76600
  assert.equal(apr.openingNetWorth, 120000);
  assert.equal(apr.closingNetWorth, 196600);
  assert.equal(apr.netWorthChange, 76600);

  // Exact Month-to-Month Continuity
  assert.equal(may.openingBankBalance, apr.closingBankBalance);
  assert.equal(may.openingNetWorth, apr.closingNetWorth);

  // May exact verification
  assert.equal(may.principalRecovered, 10000);
  assert.equal(may.interestCredits, 2000);
  assert.equal(may.investmentRedemptions, 10000);
  assert.equal(may.loanRepaymentsAndEmis, 5000);
  // Closing Bank May = 141600 + (12000 + 10000 + 50000) - (5000 + 3000) = 205600
  assert.equal(may.closingBankBalance, 205600);
  // Closing NW May = Bank 205600 + Inv (25000-10000=15000) + Recv (30000-10000=20000) - Liab (50000-5000=45000) = 195600
  // Notice: ATM Cash 3000 reduced Bank Balance by 3000 and is NOT added back as cash!
  // And Interest +2000 increased NW by +2000, ATM -3000 decreased NW by -3000 => Net Worth Change = -1000!
  assert.equal(may.closingNetWorth, 195600);
  assert.equal(may.netWorthChange, -1000);
});

// 4. Net Worth: Cash Strictly Excluded, Cost Basis Distinguished from Unavailable Market Value, Borrowings Honesty
test('4. Net Worth excludes cash, distinguishes investment cost basis from null market value, and reports missing borrowings honestly', () => {
  const accounts: BankAccount[] = [
    makeAccount({ id: 'acc1', openingBalance: 50000 }),
  ];
  const txs: Transaction[] = [
    makeTx({ id: 'atm1', accountId: 'acc1', date: '2025-04-05', debit: 10000, classification: 'cash_withdrawal' }),
    makeTx({ id: 'inv1', accountId: 'acc1', date: '2025-04-06', debit: 15000, classification: 'investment' }),
    makeTx({ id: 'inv2', accountId: 'acc1', date: '2025-04-20', credit: 5000, classification: 'investment_redemption' }),
    makeTx({ id: 'lent1', accountId: 'acc1', date: '2025-04-10', debit: 8000, classification: 'money_lent' }),
  ];

  const nw = computeNetWorthSummary({ accounts, transactions: txs });
  // Bank = 50000 - 10000 - 15000 + 5000 - 8000 = 22000
  assert.equal(nw.bankBalances, 22000);
  assert.equal(nw.investmentCostBasis, 10000);
  assert.equal(nw.investmentMarketValue, null);
  assert.equal(nw.investmentValuationBasis, 'cost_basis_only');
  assert.equal(nw.outstandingReceivables, 8000);
  assert.equal(nw.outstandingLiabilities, 0);
  assert.equal(nw.hasBorrowingData, false);
  assert.equal(nw.excludedCashWithdrawals, 10000);
  assert.equal(nw.cashExcluded, true);
  // Net Worth = 22000 + 10000 + 8000 - 0 = 40000 (10000 ATM cash strictly excluded!)
  assert.equal(nw.netWorth, 40000);

  // Dashboard overview reports outstandingBorrowings as null when no borrowing records exist
  const overview = computeDashboardOverviewMetrics({ accounts, transactions: txs });
  assert.equal(overview.hasBorrowingData, false);
  assert.equal(overview.outstandingBorrowings, null);
  assert.equal(overview.netWorth, 40000);
  assert.equal(overview.totalInvestmentsCostBasis, 10000);
});

// 5. People Lending & Receivables + Family Group Rollups (Without Merging Individual Records) + Zero Double Counting
test('5. People analytics combines linked loans + unlinked lending txs without double counting and preserves individual records in Family Groups', () => {
  const groups: ContactGroup[] = [
    { id: 'grp_sharma', name: 'Sharma Family', groupType: 'family', isDemo: false, createdAt: '2025-01-01' },
  ];
  const entities: Entity[] = [
    { id: 'ent_rahul', name: 'Rahul Sharma', entityType: 'person', aliases: ['RAHUL S'], upiIds: ['rahul@okaxis'], groupId: 'grp_sharma', isDemo: false, createdAt: '2025-01-01' },
    { id: 'ent_neha', name: 'Neha Sharma', entityType: 'person', aliases: [], upiIds: ['neha@okhdfc'], groupId: 'grp_sharma', isDemo: false, createdAt: '2025-01-01' },
  ];

  const txs: Transaction[] = [
    // Linked to LoanRecord L1 (must NOT be double counted)
    makeTx({ id: 'tx_l1', accountId: 'acc1', date: '2025-04-01', debit: 50000, beneficiary: 'RAHUL S', entityId: 'ent_rahul', classification: 'money_lent' }),
    // Linked to LoanRepayment R1 (must NOT be double counted)
    makeTx({ id: 'tx_r1', accountId: 'acc1', date: '2025-04-20', credit: 22000, beneficiary: 'RAHUL S', entityId: 'ent_rahul', classification: 'loan_principal_recovered', loanRepaymentPrincipal: 20000, loanRepaymentInterest: 2000 }),
    // Unlinked lending tx to Neha (no LoanRecord created yet — must still be captured!)
    makeTx({ id: 'tx_neha_lent', accountId: 'acc1', date: '2025-04-05', debit: 15000, beneficiary: 'Neha Sharma', entityId: 'ent_neha', classification: 'money_lent' }),
    makeTx({ id: 'tx_neha_rec', accountId: 'acc1', date: '2025-04-25', credit: 5000, beneficiary: 'Neha Sharma', entityId: 'ent_neha', classification: 'loan_principal_recovered' }),
  ];

  const loans: LoanRecord[] = [
    {
      id: 'L1',
      borrowerName: 'Rahul Sharma',
      entityId: 'ent_rahul',
      principalAmount: 50000,
      dateLent: '2025-04-01',
      disbursementTxId: 'tx_l1',
      sourceAccountId: 'acc1',
      status: 'partially_repaid',
      isDemo: false,
      createdAt: '2025-04-01',
    },
  ];
  const repayments: LoanRepayment[] = [
    {
      id: 'R1',
      loanId: 'L1',
      transactionId: 'tx_r1',
      date: '2025-04-20',
      principalAmount: 20000,
      interestAmount: 2000,
      accountId: 'acc1',
      isDemo: false,
      createdAt: '2025-04-20',
    },
  ];

  const intel = computePeopleAndMerchantsIntelligence({
    transactions: txs,
    entities,
    contactGroups: groups,
    loans,
    loanRepayments: repayments,
  });

  // Total across both: Lent 65000, Recovered 25000, Interest 2000, Outstanding 40000
  assert.equal(intel.people.totalLent, 65000);
  assert.equal(intel.people.totalPrincipalRecovered, 25000);
  assert.equal(intel.people.totalInterestReceived, 2000);
  assert.equal(intel.people.totalOutstandingReceivables, 40000);
  assert.equal(intel.people.rows.length, 2);

  // Family Group rollup combines totals while keeping Rahul & Neha strictly separate
  assert.equal(intel.people.familyGroups.length, 1);
  const sharma = intel.people.familyGroups[0];
  assert.equal(sharma.groupName, 'Sharma Family');
  assert.equal(sharma.memberCount, 2);
  assert.equal(sharma.totalLent, 65000);
  assert.equal(sharma.outstandingReceivables, 40000);
  assert.equal(sharma.members.length, 2);
  const rahulRow = sharma.members.find((m) => m.entityId === 'ent_rahul');
  const nehaRow = sharma.members.find((m) => m.entityId === 'ent_neha');
  assert.ok(rahulRow && nehaRow);
  assert.equal(rahulRow.outstandingReceivables, 30000);
  assert.equal(rahulRow.interestReceived, 2000);
  assert.equal(nehaRow.outstandingReceivables, 10000);
});

// 6. Merchants Analytics: Actual Spend, Frequency Ranking, Monthly Spending & Person Separation
test('6. Merchants analytics ranks top by spend vs most frequently used, computes monthly spending, and excludes persons', () => {
  const entities: Entity[] = [
    { id: 'm_swiggy', name: 'Swiggy', entityType: 'merchant', aliases: ['SWIGGY INSTAMART'], upiIds: [], isDemo: false, createdAt: '2025-01-01' },
    { id: 'm_amazon', name: 'Amazon', entityType: 'merchant', aliases: [], upiIds: [], isDemo: false, createdAt: '2025-01-01' },
    { id: 'p_ramesh', name: 'Ramesh', entityType: 'person', aliases: [], upiIds: [], isDemo: false, createdAt: '2025-01-01' },
  ];

  const txs: Transaction[] = [
    // Swiggy: 4 small orders totaling 1600 across 2 months (highest frequency!)
    makeTx({ id: 's1', accountId: 'acc1', date: '2025-04-02', debit: 400, beneficiary: 'Swiggy', entityId: 'm_swiggy', classification: 'actual_expense' }),
    makeTx({ id: 's2', accountId: 'acc1', date: '2025-04-10', debit: 300, beneficiary: 'SWIGGY INSTAMART', entityId: 'm_swiggy', classification: 'actual_expense' }),
    makeTx({ id: 's3', accountId: 'acc1', date: '2025-05-03', debit: 500, beneficiary: 'Swiggy', entityId: 'm_swiggy', classification: 'actual_expense' }),
    makeTx({ id: 's4', accountId: 'acc1', date: '2025-05-12', debit: 400, beneficiary: 'Swiggy', entityId: 'm_swiggy', classification: 'actual_expense' }),
    // Amazon: 1 large order of 12000 (highest spend!)
    makeTx({ id: 'am1', accountId: 'acc1', date: '2025-04-15', debit: 12000, beneficiary: 'Amazon', entityId: 'm_amazon', classification: 'actual_expense' }),
    // Person Ramesh with "shop rent" in narration — MUST NOT appear in merchants!
    makeTx({ id: 'pr1', accountId: 'acc1', date: '2025-04-01', debit: 15000, beneficiary: 'Ramesh', entityId: 'p_ramesh', description: 'Shop rent', classification: 'actual_expense' }),
  ];

  const intel = computePeopleAndMerchantsIntelligence({ transactions: txs, entities });
  assert.equal(intel.merchants.uniqueMerchantCount, 2);
  assert.equal(intel.merchants.totalActualSpending, 13600);
  assert.equal(intel.merchants.totalTransactionCount, 5);
  // Top by Spend -> Amazon first
  assert.equal(intel.merchants.topBySpend[0].name, 'Amazon');
  assert.equal(intel.merchants.topBySpend[0].totalActualSpending, 12000);
  // Most Frequent -> Swiggy first (4 txns vs 1)
  assert.equal(intel.merchants.mostFrequent[0].name, 'Swiggy');
  assert.equal(intel.merchants.mostFrequent[0].transactionCount, 4);
  assert.equal(intel.merchants.mostFrequent[0].monthlySpending.length, 2);
  assert.equal(intel.merchants.mostFrequent[0].monthlySpending[0].amount, 700); // Apr
  assert.equal(intel.merchants.mostFrequent[0].monthlySpending[1].amount, 900); // May
});

// 7. Interest Credits & Family Contributions Separation
test('7. Interest credits combine loan interest and bank savings interest cleanly without inflating family contributions', () => {
  const accounts: BankAccount[] = [makeAccount({ id: 'acc1', openingBalance: 10000 })];
  const txs: Transaction[] = [
    makeTx({ id: 'i1', accountId: 'acc1', date: '2025-04-05', credit: 1500, beneficiary: 'Borrower Interest', classification: 'loan_interest_received' }),
    makeTx({ id: 'i2', accountId: 'acc1', date: '2025-04-10', credit: 450, beneficiary: 'HDFC SB Int Paid', transactionType: 'INTEREST', classification: 'actual_income' }),
    makeTx({ id: 'f1', accountId: 'acc1', date: '2025-04-12', credit: 25000, beneficiary: 'Mother', classification: 'family_contribution' }),
    makeTx({ id: 'sal', accountId: 'acc1', date: '2025-04-28', credit: 60000, beneficiary: 'Salary Credit', classification: 'actual_income' }),
  ];

  const ic1 = getTransactionInterestCredit(txs[0]);
  const ic2 = getTransactionInterestCredit(txs[1]);
  const ic3 = getTransactionInterestCredit(txs[2]);
  const ic4 = getTransactionInterestCredit(txs[3]);
  assert.equal(ic1.loanInterest, 1500);
  assert.equal(ic2.bankInterest, 450);
  assert.equal(ic3.totalInterest, 0);
  assert.equal(ic4.totalInterest, 0);

  const overview = computeDashboardOverviewMetrics({
    accounts,
    transactions: txs,
    dateFrom: '2025-04-01',
    dateTo: '2025-04-30',
  });
  assert.equal(overview.loanInterestCredits, 1500);
  assert.equal(overview.bankInterestCredits, 450);
  assert.equal(overview.totalInterestCredits, 1950);
  assert.equal(overview.familyContributions, 25000);
  // Family contribution must NOT inflate actualIncome (60000 + 450 + 1500 = 61950)
  assert.equal(overview.ledger.actualIncome, 61950);
});

// 8. Missing / Empty Data Handling (Zero NaN, Zero Fabricated Figures)
test('8. Empty / missing data returns safe zeros and null unavailable markers without NaN or fabricated insights', () => {
  const nw = computeNetWorthSummary({ accounts: [], transactions: [] });
  assert.equal(nw.netWorth, 0);
  assert.equal(nw.investmentMarketValue, null);
  assert.equal(nw.hasBorrowingData, false);

  const exp = computeExpenseAnalyticsReport({
    transactions: [],
    categories: CATEGORIES,
    granularity: 'monthly',
  });
  assert.equal(exp.totalExpenses, 0);
  assert.equal(exp.transactionCount, 0);
  assert.equal(exp.averageTransactionAmount, 0);
  assert.equal(exp.previousPeriodComparison.hasPriorData, false);
  assert.equal(exp.previousPeriodComparison.deltaPct, null);

  const monthly = computeMonthlyFinancialSummaries({ accounts: [], transactions: [] });
  assert.equal(monthly.months.length, 0);

  const pm = computePeopleAndMerchantsIntelligence({ transactions: [], entities: [] });
  assert.equal(pm.people.rows.length, 0);
  assert.equal(pm.merchants.allMerchants.length, 0);
});

console.log(`\nAll ${passed} Phase 5 financial intelligence tests passed!`);
