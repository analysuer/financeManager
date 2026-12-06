import assert from 'node:assert/strict';
import type {
  BankAccount,
  CategorizationRule,
  Category,
  Entity,
  LoanRecord,
  LoanRepayment,
  Transaction,
} from '../../../types/finance';
import {
  computeBorrowerConsolidatedLoans,
  computeDeduplicatedInternalTransfers,
  computeFinancialLedgerMetrics,
  computeLoanSummary,
  getTransactionActualExpense,
  getTransactionActualIncome,
  inferTransactionClassification,
} from '../accountingEngine';
import {
  getSuggestedCategoriesForClassification,
  isCategoryOptionalForClassification,
} from '../classificationCategories';
import { evaluateRulesForTransaction } from '../categorizationEngine';

function makeAccount(id: string, bankName: string, openingBalance = 0): BankAccount {
  return {
    id,
    bankName,
    bankCode: 'HDFC',
    customName: `${bankName} Savings`,
    accountNumberMasked: 'XXXX1111',
    accountType: 'savings',
    openingBalance,
    color: '#004c8f',
    isDemo: false,
    createdAt: '2026-01-01T00:00:00Z',
  };
}

function makeTx(partial: Partial<Transaction> & Pick<Transaction, 'id' | 'accountId' | 'date'>): Transaction {
  const narr = partial.originalNarration || 'TEST TX';
  return {
    id: partial.id,
    accountId: partial.accountId,
    bankName: partial.bankName || 'HDFC Bank',
    date: partial.date,
    originalNarration: narr,
    description: partial.description || narr,
    normalizedNarration: narr.toLowerCase(),
    beneficiary: partial.beneficiary || 'Counterparty',
    upiId: partial.upiId,
    debit: partial.debit ?? 0,
    credit: partial.credit ?? 0,
    transactionType: partial.transactionType || 'UPI',
    categoryId: partial.categoryId,
    categoryConfidence: partial.categoryConfidence || 'manual',
    classification: partial.classification,
    classificationStatus: partial.classificationStatus || 'manual',
    suggestedClassification: partial.suggestedClassification,
    isInternalTransfer: partial.isInternalTransfer ?? false,
    transferPairId: partial.transferPairId,
    loanId: partial.loanId,
    loanRepaymentPrincipal: partial.loanRepaymentPrincipal,
    loanRepaymentInterest: partial.loanRepaymentInterest,
    dedupeHash: `hash_${partial.id}`,
    isDemo: false,
    createdAt: '2026-01-01T00:00:00Z',
  };
}

let passed = 0;
function test(name: string, fn: () => void) {
  fn();
  passed++;
  console.log(`✓ ${name}`);
}

// =========================================================================
// Test 1: Exact ₹5,00,000 User Personal Ledger Scenario
// =========================================================================
test('User ₹5,00,000 capital / ₹4,00,000 lent / ₹50,000 transfer / ₹1,00,000 recovery / ₹20,000 expense scenario', () => {
  const accA = makeAccount('acc_a', 'HDFC Bank', 0);
  const accB = makeAccount('acc_b', 'SBI Bank', 0);

  const txs: Transaction[] = [
    // 1. Introduce ₹5,00,000 existing capital into Account A
    makeTx({
      id: 't1',
      accountId: 'acc_a',
      date: '2026-04-01',
      credit: 500000,
      classification: 'capital_introduced',
      beneficiary: 'Self Capital',
    }),
    // 2. Lend ₹4,00,000 across multiple people from Account A
    makeTx({
      id: 't2',
      accountId: 'acc_a',
      date: '2026-04-05',
      debit: 250000,
      classification: 'money_lent',
      beneficiary: 'Person A',
    }),
    makeTx({
      id: 't3',
      accountId: 'acc_a',
      date: '2026-04-06',
      debit: 150000,
      classification: 'money_lent',
      beneficiary: 'Person B',
    }),
    // 3. Transfer ₹50,000 between own accounts (Acc A -> Acc B)
    makeTx({
      id: 't4_d',
      accountId: 'acc_a',
      date: '2026-04-10',
      debit: 50000,
      classification: 'internal_transfer',
      isInternalTransfer: true,
      transferPairId: 'pair_50k',
      beneficiary: 'Self SBI',
    }),
    makeTx({
      id: 't4_c',
      accountId: 'acc_b',
      bankName: 'SBI Bank',
      date: '2026-04-10',
      credit: 50000,
      classification: 'internal_transfer',
      isInternalTransfer: true,
      transferPairId: 'pair_50k',
      beneficiary: 'Self HDFC',
    }),
    // 4. Receive ₹1,00,000 back as loan principal repayment into Account A
    makeTx({
      id: 't5',
      accountId: 'acc_a',
      date: '2026-04-15',
      credit: 100000,
      classification: 'loan_principal_recovered',
      beneficiary: 'Person A',
    }),
    // 5. Spend ₹20,000 on actual personal expenses from Account A
    makeTx({
      id: 't6',
      accountId: 'acc_a',
      date: '2026-04-20',
      debit: 20000,
      classification: 'actual_expense',
      beneficiary: 'Groceries & Rent',
    }),
  ];

  const m = computeFinancialLedgerMetrics({
    accounts: [accA, accB],
    transactions: txs,
    dateFrom: '2026-04-01',
    dateTo: '2026-04-30',
  });

  assert.equal(m.totalCapitalIntroduced, 500000);
  assert.equal(m.totalMoneyLent, 400000);
  assert.equal(m.totalLoanPrincipalRecovered, 100000);
  assert.equal(m.outstandingLoanReceivables, 300000);
  assert.equal(m.internalTransfersVolume, 50000);
  assert.equal(m.internalTransferCount, 1);
  assert.equal(m.actualExpenses, 20000);
  assert.equal(m.actualIncome, 0);
  // Acc A = 500k - 400k - 50k + 100k - 20k = 130k; Acc B = 50k -> Total Bank = 180k
  assert.equal(m.totalBankBalances, 180000);
  // External Cash Inflows (500k + 100k) - External Cash Outflows (400k + 20k) = +180k
  assert.equal(m.netCashFlow, 180000);
  // Net Financial Position = 180k (Bank) + 300k (Receivables) = 480k (= 500k capital - 20k expense!)
  assert.equal(m.netFinancialPosition, 480000);
});

// =========================================================================
// Test 2: Partial Loan Repayments + Split Principal & Interest Income
// =========================================================================
test('Partial repayments (₹50k lent -> ₹10k + ₹15k principal + ₹2k interest -> ₹25k outstanding, ₹2k income)', () => {
  const acc = makeAccount('acc_1', 'HDFC Bank', 100000);
  const loan: LoanRecord = {
    id: 'loan_1',
    borrowerName: 'Mayank Jain',
    principalAmount: 50000,
    dateLent: '2026-01-10',
    sourceAccountId: 'acc_1',
    disbursementTxId: 'tx_disb',
    status: 'partially_repaid',
    isDemo: false,
    createdAt: '2026-01-10T00:00:00Z',
    updatedAt: '2026-03-10T00:00:00Z',
  };

  const repayments: LoanRepayment[] = [
    {
      id: 'rep_1',
      loanId: 'loan_1',
      transactionId: 'tx_rep1',
      date: '2026-02-10',
      principalAmount: 10000,
      interestAmount: 0,
      accountId: 'acc_1',
      isDemo: false,
      createdAt: '2026-02-10T00:00:00Z',
    },
    {
      id: 'rep_2',
      loanId: 'loan_1',
      transactionId: 'tx_rep2',
      date: '2026-03-10',
      principalAmount: 15000,
      interestAmount: 2000,
      accountId: 'acc_1',
      isDemo: false,
      createdAt: '2026-03-10T00:00:00Z',
    },
  ];

  const txs: Transaction[] = [
    makeTx({
      id: 'tx_disb',
      accountId: 'acc_1',
      date: '2026-01-10',
      debit: 50000,
      classification: 'money_lent',
      loanId: 'loan_1',
      beneficiary: 'Mayank Jain',
    }),
    makeTx({
      id: 'tx_rep1',
      accountId: 'acc_1',
      date: '2026-02-10',
      credit: 10000,
      classification: 'loan_principal_recovered',
      loanId: 'loan_1',
      loanRepaymentPrincipal: 10000,
      loanRepaymentInterest: 0,
      beneficiary: 'Mayank Jain',
    }),
    makeTx({
      id: 'tx_rep2',
      accountId: 'acc_1',
      date: '2026-03-10',
      credit: 17000,
      classification: 'loan_principal_recovered',
      loanId: 'loan_1',
      loanRepaymentPrincipal: 15000,
      loanRepaymentInterest: 2000,
      beneficiary: 'Mayank Jain',
    }),
  ];

  const summary = computeLoanSummary(loan, repayments);
  assert.equal(summary.principalLent, 50000);
  assert.equal(summary.principalRecovered, 25000);
  assert.equal(summary.outstandingPrincipal, 25000);
  assert.equal(summary.interestReceived, 2000);
  assert.equal(summary.effectiveStatus, 'partially_repaid');

  // Verify NO double counting between linked LoanRecord/LoanRepayments and bank transactions
  const ledger = computeFinancialLedgerMetrics({
    accounts: [acc],
    transactions: txs,
    loans: [loan],
    loanRepayments: repayments,
  });

  assert.equal(ledger.totalMoneyLent, 50000);
  assert.equal(ledger.totalLoanPrincipalRecovered, 25000);
  assert.equal(ledger.outstandingLoanReceivables, 25000);
  assert.equal(ledger.loanInterestReceived, 2000);
  assert.equal(ledger.actualIncome, 2000);
  assert.equal(ledger.actualExpenses, 0);
  // Bank balance: 100k - 50k + 10k + 17k = 77k; Receivables = 25k; Net Position = 102k (= 100k opening + 2k interest)
  assert.equal(ledger.totalBankBalances, 77000);
  assert.equal(ledger.netFinancialPosition, 102000);
});

// =========================================================================
// Test 3: Multiple Loans to the Same Person Consolidated Properly
// =========================================================================
test('Multiple loans to the same borrower consolidate outstanding principal & interest', () => {
  const entities: Entity[] = [
    {
      id: 'ent_mayank',
      name: 'Mayank Jain',
      entityType: 'person',
      aliases: ['mayank jain', 'Mayank', 'Maya Nk'],
      upiIds: ['mayank@okaxis'],
      isDemo: false,
      createdAt: '2026-01-01T00:00:00Z',
    },
  ];
  const loans: LoanRecord[] = [
    {
      id: 'l1',
      borrowerName: 'Mayank Jain',
      entityId: 'ent_mayank',
      principalAmount: 50000,
      dateLent: '2026-01-01',
      status: 'partially_repaid',
      isDemo: false,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    },
    {
      id: 'l2',
      borrowerName: 'Maya Nk',
      entityId: 'ent_mayank',
      principalAmount: 30000,
      dateLent: '2026-02-01',
      status: 'active',
      isDemo: false,
      createdAt: '2026-02-01T00:00:00Z',
      updatedAt: '2026-02-01T00:00:00Z',
    },
  ];
  const repayments: LoanRepayment[] = [
    {
      id: 'r1',
      loanId: 'l1',
      date: '2026-02-15',
      principalAmount: 20000,
      interestAmount: 1000,
      isDemo: false,
      createdAt: '2026-02-15T00:00:00Z',
    },
  ];

  const consolidated = computeBorrowerConsolidatedLoans(loans, repayments, [], entities);
  assert.equal(consolidated.length, 1);
  assert.equal(consolidated[0].borrowerName, 'Mayank Jain');
  assert.equal(consolidated[0].loanCount, 2);
  assert.equal(consolidated[0].activeLoanCount, 2);
  assert.equal(consolidated[0].totalLent, 80000);
  assert.equal(consolidated[0].totalPrincipalRecovered, 20000);
  assert.equal(consolidated[0].totalOutstandingPrincipal, 60000);
  assert.equal(consolidated[0].totalInterestReceived, 1000);
});

// =========================================================================
// Test 4: Internal Transfer Deduplication (Paired & Unpaired Opposite Legs)
// =========================================================================
test('Internal transfers deduplicate paired AND unpaired opposite-account legs', () => {
  const txs: Transaction[] = [
    makeTx({
      id: 'd1',
      accountId: 'acc_a',
      date: '2026-05-01',
      debit: 25000,
      classification: 'internal_transfer',
      isInternalTransfer: true,
    }),
    makeTx({
      id: 'c1',
      accountId: 'acc_b',
      date: '2026-05-02',
      credit: 25000,
      classification: 'internal_transfer',
      isInternalTransfer: true,
    }),
  ];

  const stats = computeDeduplicatedInternalTransfers(txs);
  assert.equal(stats.volume, 25000);
  assert.equal(stats.transferCount, 1);
  assert.equal(stats.legCount, 2);
  assert.equal(getTransactionActualIncome(txs[1]), 0);
  assert.equal(getTransactionActualExpense(txs[0]), 0);
});

// =========================================================================
// Test 5: Borrowings (Liabilities), Investments, Bank Charges & Opening Balance
// =========================================================================
test('Borrowings create liabilities, investments create assets, bank charges count as expense, opening balance is not income', () => {
  const acc = makeAccount('acc_1', 'ICICI Bank', 200000);
  const txs: Transaction[] = [
    // Borrow ₹1,00,000 -> Liability +100k, NOT income
    makeTx({
      id: 'b1',
      accountId: 'acc_1',
      date: '2026-05-01',
      credit: 100000,
      classification: 'money_borrowed',
    }),
    // Repay ₹40,000 borrowed principal -> Liability becomes 60k, NOT expense
    makeTx({
      id: 'b2',
      accountId: 'acc_1',
      date: '2026-05-05',
      debit: 40000,
      classification: 'loan_principal_repaid',
    }),
    // Invest ₹50,000 in Mutual Fund -> Investment asset +50k, NOT expense
    makeTx({
      id: 'i1',
      accountId: 'acc_1',
      date: '2026-05-10',
      debit: 50000,
      classification: 'investment',
    }),
    // Redeem ₹10,000 -> Investment asset becomes 40k, NOT income
    makeTx({
      id: 'i2',
      accountId: 'acc_1',
      date: '2026-05-12',
      credit: 10000,
      classification: 'investment_redemption',
    }),
    // Bank charges ₹500 -> Counts as Actual Expense
    makeTx({
      id: 'c1',
      accountId: 'acc_1',
      date: '2026-05-15',
      debit: 500,
      classification: 'bank_charges',
    }),
  ];

  const m = computeFinancialLedgerMetrics({
    accounts: [acc],
    transactions: txs,
  });

  // Opening balance ₹2,00,000 must NEVER count as Actual Income
  assert.equal(m.actualIncome, 0);
  assert.equal(m.bankCharges, 500);
  assert.equal(m.actualExpenses, 500);
  assert.equal(m.otherAssetsInvestments, 40000);
  assert.equal(m.totalLiabilities, 60000);
  // Bank balance: 200k + 100k - 40k - 50k + 10k - 0.5k = 219,500
  assert.equal(m.totalBankBalances, 219500);
  // Net Financial Position: 219,500 (bank) + 0 (receivables) + 40,000 (investments) - 60,000 (liabilities) = 199,500 (= 200k opening - 500 bank charges!)
  assert.equal(m.netFinancialPosition, 199500);
});

// =========================================================================
// Test 6: Conservative Inference Never Blindly Treats Unknown Credit as Income or Peer Debit as Expense
// =========================================================================
test('Conservative inference queues unknown credits and peer debits for review instead of distorting P&L', () => {
  const mysteryCredit = makeTx({
    id: 'mc1',
    accountId: 'acc_1',
    date: '2026-06-01',
    credit: 75000,
    originalNarration: 'IMPS-612345678901-RAJESH KUMAR-TRANSFER',
    beneficiary: 'Rajesh Kumar',
    classification: undefined,
    classificationStatus: undefined,
  });
  const inferredCredit = inferTransactionClassification(mysteryCredit);
  assert.equal(inferredCredit.classification, 'unclassified');
  assert.equal(inferredCredit.classificationStatus, 'review');

  const peerDebit = makeTx({
    id: 'pd1',
    accountId: 'acc_1',
    date: '2026-06-02',
    debit: 60000,
    originalNarration: 'UPI/612345678902/MAYANK JAIN/mayank@okaxis/Transfer',
    beneficiary: 'Mayank Jain',
    classification: undefined,
    classificationStatus: undefined,
  });
  const inferredDebit = inferTransactionClassification(peerDebit);
  assert.equal(inferredDebit.classification, 'unclassified');
  assert.equal(inferredDebit.classificationStatus, 'review');

  // Verify neither inflates Actual Income or Actual Expenses
  const m = computeFinancialLedgerMetrics({
    accounts: [makeAccount('acc_1', 'HDFC Bank', 0)],
    transactions: [
      { ...mysteryCredit, ...inferredCredit },
      { ...peerDebit, ...inferredDebit },
    ],
  });
  assert.equal(m.actualIncome, 0);
  assert.equal(m.actualExpenses, 0);
  assert.equal(m.reviewClassificationCount, 2);
});

// =========================================================================
// Test 7: Smart Category Suggestions per Financial Treatment & Classification-Only Rules
// =========================================================================
test('Smart category suggestions adapt to Financial Treatment and automatic rules work without forcing a category', () => {
  const sampleCategories: Category[] = [
    { id: 'cat_food', name: 'Food', subcategories: [], type: 'expense', color: '#ea580c', isDefault: true },
    { id: 'cat_shopping', name: 'Shopping', subcategories: [], type: 'expense', color: '#7c3aed', isDefault: true },
    { id: 'cat_travel', name: 'Travel', subcategories: [], type: 'expense', color: '#0284c7', isDefault: true },
    { id: 'cat_bills', name: 'Bills', subcategories: [], type: 'expense', color: '#0d9488', isDefault: true },
    { id: 'cat_salary', name: 'Salary', subcategories: [], type: 'income', color: '#16a34a', isDefault: true },
    { id: 'cat_business', name: 'Business Income', subcategories: [], type: 'income', color: '#15803d', isDefault: true },
    { id: 'cat_transfer', name: 'Internal Transfer', subcategories: [], type: 'transfer', color: '#475569', isDefault: true },
  ];

  const lentLabels = getSuggestedCategoriesForClassification('money_lent', sampleCategories).map((s) => s.label);
  assert.ok(lentLabels.includes('Personal Loan'));
  assert.ok(lentLabels.includes('Family Loan'));
  assert.ok(lentLabels.includes('Friend Loan'));
  assert.equal(isCategoryOptionalForClassification('money_lent'), true);

  const expSuggestions = getSuggestedCategoriesForClassification('actual_expense', sampleCategories);
  assert.ok(expSuggestions.some((s) => s.label === 'Food' && s.existingCategoryId === 'cat_food'));
  assert.ok(expSuggestions.some((s) => s.label === 'Shopping' && s.existingCategoryId === 'cat_shopping'));
  assert.ok(expSuggestions.some((s) => s.label === 'Travel' && s.existingCategoryId === 'cat_travel'));
  assert.ok(expSuggestions.some((s) => s.label === 'Bills' && s.existingCategoryId === 'cat_bills'));

  const incLabels = getSuggestedCategoriesForClassification('actual_income', sampleCategories).map((s) => s.label);
  assert.ok(incLabels.includes('Salary'));
  assert.ok(incLabels.includes('Business Income'));
  assert.ok(incLabels.includes('Interest'));

  const transferSuggestions = getSuggestedCategoriesForClassification('internal_transfer', sampleCategories);
  assert.ok(transferSuggestions.some((s) => s.label === 'Own Account Transfer' && s.existingCategoryId === 'cat_transfer'));
  assert.equal(isCategoryOptionalForClassification('internal_transfer'), true);

  const recoveryLabels = getSuggestedCategoriesForClassification('loan_principal_recovered', sampleCategories).map((s) => s.label);
  assert.ok(recoveryLabels.includes('Loan Recovery'));
  assert.equal(isCategoryOptionalForClassification('loan_principal_recovered'), true);

  // Classification-only automatic rule (no categoryId required)
  const clsRule: CategorizationRule = {
    id: 'rule_loan_mayank',
    name: 'Money Lent: mayank@okaxis',
    matchField: 'upiId',
    matchType: 'exact',
    pattern: 'mayank@okaxis',
    transactionDirection: 'debit',
    classification: 'money_lent',
    categoryId: '',
    confidence: 'high',
    isPersonRule: true,
    enabled: true,
    hitCount: 1,
    createdAt: '2026-06-01T00:00:00Z',
  };

  const sampleTx = makeTx({
    id: 'tx_rule_test',
    accountId: 'acc_1',
    date: '2026-06-10',
    debit: 25000,
    beneficiary: 'Mayank Jain',
    upiId: 'mayank@okaxis',
    originalNarration: 'UPI/DR/123456/MAYANK/mayank@okaxis',
  });

  const evalRes = evaluateRulesForTransaction(sampleTx, [clsRule]);
  assert.equal(evalRes.classification, 'money_lent');
  assert.equal(evalRes.categoryId, undefined);
  assert.equal(evalRes.confidence, 'high');
});

console.log(`\nAll ${passed} personal ledger accounting tests passed!`);
