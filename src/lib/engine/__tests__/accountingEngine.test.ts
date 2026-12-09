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
  computeAccountBalanceReconciliation,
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
import {
  buildRuleDraftFromUserCorrection,
  classifyAndCategorizeTransaction,
  detectRecurringTransactionPattern,
  evaluateRulesForTransaction,
  HIGH_CONFIDENCE_THRESHOLD,
} from '../categorizationEngine';
import { FINTRACK_CORE_CATEGORIES } from '../../../db/database';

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
    balance: partial.balance,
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
    dedupeHash: partial.dedupeHash ?? `hash_${partial.id}`,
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

// =========================================================================
// PHASE 2 TESTS — Comprehensive Accounting, Categorization & Reconciliation
// =========================================================================

// Test 8: Family contribution is NOT salary/business income
test('Phase 2: Family contribution is tracked separately and never counted as salary or business income', () => {
  const acc = makeAccount('acc_fam', 'SBI Bank', 10000);
  const rawFamilyCredit = makeTx({
    id: 'fam_raw',
    accountId: 'acc_fam',
    date: '2026-07-01',
    credit: 25000,
    originalNarration: 'IMPS/CR/FROM DAD FAMILY SUPPORT',
    beneficiary: 'Father',
    classification: undefined,
    classificationStatus: undefined,
  });

  // Conservative inference must NOT auto-mark as actual_income; suggests family_contribution for review
  const inferred = inferTransactionClassification(rawFamilyCredit);
  assert.equal(inferred.classification, 'unclassified');
  assert.equal(inferred.classificationStatus, 'review');
  assert.equal(inferred.suggestedClassification, 'family_contribution');
  assert.ok(inferred.confidenceScore < HIGH_CONFIDENCE_THRESHOLD);

  // Confirmed family_contribution increases bank balance but contributes ₹0 to Actual Income
  const confirmedFam: Transaction = {
    ...rawFamilyCredit,
    classification: 'family_contribution',
    classificationStatus: 'manual',
  };
  const m = computeFinancialLedgerMetrics({ accounts: [acc], transactions: [confirmedFam] });
  assert.equal(m.periodFamilyContributions, 25000);
  assert.equal(m.actualIncome, 0);
  assert.equal(m.genuineIncome, 0);
  assert.equal(m.totalBankBalances, 35000);
  assert.equal(getTransactionActualIncome(confirmedFam), 0);
});

// Test 9: Credit Card Bill Payment counted ONCE; Credit Card EMI NEVER double-counted
test('Phase 2: Credit Card Bill Payment counts once as personal expense and underlying Credit Card EMI is not double-counted', () => {
  const acc = makeAccount('acc_cc', 'HDFC Bank', 100000);

  const ccBillRaw = makeTx({
    id: 'cc_bill',
    accountId: 'acc_cc',
    date: '2026-07-05',
    debit: 18500,
    originalNarration: 'UPI/DR/CRED CLUB/CREDIT CARD BILL PAYMENT',
    beneficiary: 'CRED',
    classification: undefined,
    classificationStatus: undefined,
  });
  const ccBillInf = inferTransactionClassification(ccBillRaw);
  assert.equal(ccBillInf.classification, 'credit_card_bill_payment');
  assert.equal(ccBillInf.classificationStatus, 'auto');

  const ccEmiRaw = makeTx({
    id: 'cc_emi',
    accountId: 'acc_cc',
    date: '2026-07-06',
    debit: 3500,
    originalNarration: 'AUTODEBIT CREDIT CARD EMI INSTALLMENT 3/6',
    beneficiary: 'HDFC Card EMI',
    transactionType: 'AUTO_DEBIT',
    classification: undefined,
    classificationStatus: undefined,
  });
  const ccEmiInf = inferTransactionClassification(ccEmiRaw);
  assert.equal(ccEmiInf.classification, 'credit_card_emi');
  assert.equal(ccEmiInf.classificationStatus, 'auto');

  const ccBillTx: Transaction = { ...ccBillRaw, ...ccBillInf };
  const ccEmiTx: Transaction = { ...ccEmiRaw, ...ccEmiInf };

  // Default accounting view ('bill_payment'): bill payment counts ONCE, card EMI = 0 in Actual Expenses
  assert.equal(getTransactionActualExpense(ccBillTx), 18500);
  assert.equal(getTransactionActualExpense(ccEmiTx), 0);

  const mBillView = computeFinancialLedgerMetrics({
    accounts: [acc],
    transactions: [ccBillTx, ccEmiTx],
  });
  assert.equal(mBillView.periodCreditCardBillPayments, 18500);
  assert.equal(mBillView.periodCreditCardEmis, 3500);
  assert.equal(mBillView.actualExpenses, 18500);

  // Alternate accounting view ('underlying_emi'): card EMI counts ONCE, bill payment = 0
  const mEmiView = computeFinancialLedgerMetrics({
    accounts: [acc],
    transactions: [ccBillTx, ccEmiTx],
    creditCardExpenseMode: 'underlying_emi',
  });
  assert.equal(mEmiView.actualExpenses, 3500);
});

// Test 10: Personal Loan Disbursement (Borrowing) & Personal Loan EMI distinguished from personal expenses
test('Phase 2: Personal loan disbursement is borrowing (not income) and Personal Loan EMI is distinct from ordinary personal expenses', () => {
  const acc = makeAccount('acc_pl', 'ICICI Bank', 50000);

  const disbRaw = makeTx({
    id: 'pl_disb',
    accountId: 'acc_pl',
    date: '2026-07-01',
    credit: 200000,
    originalNarration: 'NEFT CR PERSONAL LOAN DISBURSEMENT ICICI',
    beneficiary: 'ICICI Personal Loan',
    classification: undefined,
    classificationStatus: undefined,
  });
  const disbInf = inferTransactionClassification(disbRaw);
  assert.equal(disbInf.suggestedClassification, 'money_borrowed');
  assert.equal(disbInf.classificationStatus, 'review');

  const emiRaw = makeTx({
    id: 'pl_emi',
    accountId: 'acc_pl',
    date: '2026-08-01',
    debit: 12000,
    originalNarration: 'NACH/DR/ICICI PERSONAL LOAN EMI',
    beneficiary: 'ICICI Personal Loan',
    transactionType: 'AUTO_DEBIT',
    classification: undefined,
    classificationStatus: undefined,
  });
  const emiInf = inferTransactionClassification(emiRaw);
  assert.equal(emiInf.classification, 'personal_loan_emi');
  assert.equal(emiInf.classificationStatus, 'auto');

  const foodTx = makeTx({
    id: 'food_1',
    accountId: 'acc_pl',
    date: '2026-08-02',
    debit: 800,
    classification: 'actual_expense',
    categoryId: 'cat_food',
    beneficiary: 'Swiggy',
  });

  const disbTx: Transaction = { ...disbRaw, classification: 'money_borrowed', classificationStatus: 'manual' };
  const emiTx: Transaction = { ...emiRaw, ...emiInf };

  const m = computeFinancialLedgerMetrics({
    accounts: [acc],
    transactions: [disbTx, emiTx, foodTx],
  });

  assert.equal(m.actualIncome, 0); // Personal loan disbursement is NEVER income
  assert.equal(m.actualExpenses, 800); // Personal loan EMI is NEVER lumped into ordinary personal expenses
  assert.equal(m.periodMoneyBorrowed, 200000);
  assert.equal(m.periodPersonalLoanEmis, 12000);
  assert.equal(m.totalLiabilities, 188000); // 200,000 borrowed - 12,000 EMI
  assert.equal(m.totalBankBalances, 237200); // 50k + 200k - 12k - 800
  // Net Financial Position = 237,200 (bank) - 188,000 (liability) = 49,200 (= 50,000 opening - 800 food expense!)
  assert.equal(m.netFinancialPosition, 49200);
});

// Test 11: ATM Cash Withdrawals are cash movements, NOT personal expenses
test('Phase 2: ATM cash withdrawals are classified as cash_withdrawal and excluded from expenses', () => {
  const acc = makeAccount('acc_atm', 'SBI Bank', 30000);
  const atmTxRaw = makeTx({
    id: 'atm_1',
    accountId: 'acc_atm',
    date: '2026-07-10',
    debit: 5000,
    originalNarration: 'ATM WDL NFS/CASH/123456/MUMBAI',
    beneficiary: 'ATM Cash Withdrawal',
    transactionType: 'ATM',
    classification: undefined,
    classificationStatus: undefined,
  });

  const inf = inferTransactionClassification(atmTxRaw);
  assert.equal(inf.classification, 'cash_withdrawal');
  assert.equal(inf.classificationStatus, 'auto');

  const atmTx: Transaction = { ...atmTxRaw, ...inf };
  assert.equal(getTransactionActualExpense(atmTx), 0);

  const m = computeFinancialLedgerMetrics({ accounts: [acc], transactions: [atmTx] });
  assert.equal(m.actualExpenses, 0);
  assert.equal(m.periodCashWithdrawals, 5000);
  assert.equal(m.totalBankBalances, 25000);
});

// Test 12: Category NEVER automatically determines income vs expense + Incorrect classification correction creates reusable rule
test('Phase 2: Category does not auto-determine income/expense and user correction builds reusable rule', () => {
  // Peer credit tagged with Food category must NOT automatically become actual_income or actual_expense
  const trickyDebit = makeTx({
    id: 'cat_decouple_1',
    accountId: 'acc_1',
    date: '2026-07-11',
    debit: 15000,
    originalNarration: 'UPI/DR/987654/RAHUL SHARMA/rahul@okaxis',
    beneficiary: 'Rahul Sharma',
    upiId: 'rahul@okaxis',
    categoryId: 'cat_food',
    classification: undefined,
    classificationStatus: undefined,
  });
  const infDebit = inferTransactionClassification(trickyDebit);
  assert.equal(infDebit.classification, 'unclassified');
  assert.equal(infDebit.classificationStatus, 'review');

  const trickyCredit = makeTx({
    id: 'cat_decouple_2',
    accountId: 'acc_1',
    date: '2026-07-12',
    credit: 30000,
    originalNarration: 'IMPS/CR/888888/AMIT VERMA',
    beneficiary: 'Amit Verma',
    categoryId: 'cat_salary',
    classification: undefined,
    classificationStatus: undefined,
  });
  const infCredit = inferTransactionClassification(trickyCredit);
  assert.equal(infCredit.classification, 'unclassified');
  assert.equal(infCredit.classificationStatus, 'review');

  // Verify all 15 required finTrack editable categories are present in FINTRACK_CORE_CATEGORIES
  const coreNames = FINTRACK_CORE_CATEGORIES.map((c) => c.name);
  for (const required of [
    'Water',
    'Breakfast',
    'Food',
    'Lending',
    'Borrowing',
    'Credit Card Bills',
    'EMI',
    'Credit Card EMI',
    'Personal Loan',
    'Clothes',
    'Rent + Electricity',
    'Entertainment',
    'Bike Service',
    'Fuel',
    'Miscellaneous',
  ]) {
    assert.ok(coreNames.includes(required), `Missing required finTrack category: ${required}`);
  }

  // User corrects Rahul Sharma debit to Money Lent -> builds a reusable exact-UPI person rule
  const ruleDraft = buildRuleDraftFromUserCorrection(trickyDebit, {
    classification: 'money_lent',
    categoryId: 'cat_lending',
  });
  assert.equal(ruleDraft.matchField, 'upiId');
  assert.equal(ruleDraft.matchType, 'exact');
  assert.equal(ruleDraft.pattern, 'rahul@okaxis');
  assert.equal(ruleDraft.classification, 'money_lent');
  assert.equal(ruleDraft.categoryId, 'cat_lending');
  assert.equal(ruleDraft.isPersonRule, true);
});

// Test 13: Beneficiary aliases, person-vs-merchant distinction, recurring patterns & calibrated confidence
test('Phase 2: Auto-categorization resolves beneficiary aliases, distinguishes people vs merchants, detects recurring transactions, and never auto-confirms low confidence', () => {
  const entities: Entity[] = [
    {
      id: 'ent_rohit',
      name: 'Rohit Mehta',
      entityType: 'person',
      aliases: ['rohit', 'rohit m', 'rohit mehta'],
      upiIds: ['rohit@okhdfcbank', 'rohit.mehta@ybl'],
      isDemo: false,
      createdAt: '2026-01-01T00:00:00Z',
    },
    {
      id: 'ent_swiggy',
      name: 'Swiggy',
      entityType: 'merchant',
      aliases: ['bundl technologies', 'swiggy instamart'],
      upiIds: ['swiggy@icici'],
      isDemo: false,
      createdAt: '2026-01-01T00:00:00Z',
    },
  ];

  // Rule created on Rohit's first UPI ID must also match his second UPI ID via consolidated beneficiary aliases!
  const rohitRule: CategorizationRule = {
    id: 'rule_rohit_rent',
    name: 'Rohit Mehta (rohit@okhdfcbank)',
    matchField: 'upiId',
    matchType: 'exact',
    pattern: 'rohit@okhdfcbank',
    transactionDirection: 'debit',
    classification: 'actual_expense',
    categoryId: 'cat_rent_electricity',
    confidence: 'high',
    isPersonRule: true,
    enabled: true,
    hitCount: 3,
    createdAt: '2026-01-01T00:00:00Z',
  };

  const rohitHistory: Transaction[] = [
    makeTx({
      id: 'rent_m1',
      accountId: 'acc_1',
      date: '2026-04-05',
      debit: 14000,
      beneficiary: 'Rohit M',
      upiId: 'rohit@okhdfcbank',
      classification: 'actual_expense',
      classificationStatus: 'manual',
      categoryId: 'cat_rent_electricity',
    }),
    makeTx({
      id: 'rent_m2',
      accountId: 'acc_1',
      date: '2026-05-05',
      debit: 14000,
      beneficiary: 'Rohit Mehta',
      upiId: 'rohit@okhdfcbank',
      classification: 'actual_expense',
      classificationStatus: 'manual',
      categoryId: 'cat_rent_electricity',
    }),
  ];

  const newRohitTxViaAlias = makeTx({
    id: 'rent_m3',
    accountId: 'acc_1',
    date: '2026-06-05',
    debit: 14000,
    beneficiary: 'Rohit M',
    upiId: 'rohit.mehta@ybl',
    classification: undefined,
    classificationStatus: undefined,
  });

  // 1. Recurring detection across alias UPI IDs
  const recurring = detectRecurringTransactionPattern(newRohitTxViaAlias, rohitHistory, entities);
  assert.equal(recurring.isRecurring, true);
  assert.equal(recurring.occurrences, 3);
  assert.equal(recurring.matchedClassification, 'actual_expense');
  assert.equal(recurring.matchedCategoryId, 'cat_rent_electricity');

  // 2. Alias-aware rule evaluation
  const decisionViaAlias = classifyAndCategorizeTransaction(newRohitTxViaAlias, {
    rules: [rohitRule],
    entities,
    historyTxs: rohitHistory,
  });
  assert.equal(decisionViaAlias.classification, 'actual_expense');
  assert.equal(decisionViaAlias.classificationStatus, 'auto');
  assert.equal(decisionViaAlias.categoryId, 'cat_rent_electricity');
  assert.equal(decisionViaAlias.entityType, 'person');
  assert.equal(decisionViaAlias.isRecurring, true);
  assert.ok(decisionViaAlias.confidenceScore >= HIGH_CONFIDENCE_THRESHOLD);

  // 3. Previously classified merchant history auto-classifies with high confidence even without a rule
  const swiggyHist = makeTx({
    id: 'sw_1',
    accountId: 'acc_1',
    date: '2026-06-01',
    debit: 420,
    beneficiary: 'Swiggy',
    originalNarration: 'UPI/DR/SWIGGY/swiggy@icici',
    classification: 'actual_expense',
    classificationStatus: 'manual',
    categoryId: 'cat_food',
  });
  const newSwiggyTx = makeTx({
    id: 'sw_2',
    accountId: 'acc_1',
    date: '2026-06-12',
    debit: 350,
    beneficiary: 'Bundl Technologies',
    originalNarration: 'POS BUNDL TECHNOLOGIES PVT LTD',
    classification: undefined,
    classificationStatus: undefined,
  });
  const swiggyDecision = classifyAndCategorizeTransaction(newSwiggyTx, {
    rules: [],
    entities,
    historyTxs: [swiggyHist],
  });
  assert.equal(swiggyDecision.entityType, 'merchant');
  assert.equal(swiggyDecision.classification, 'actual_expense');
  assert.equal(swiggyDecision.classificationStatus, 'auto');
  assert.equal(swiggyDecision.categoryId, 'cat_food');
  assert.ok(swiggyDecision.confidenceScore >= HIGH_CONFIDENCE_THRESHOLD);

  // 4. Uncertain / single-occurrence person history with conflicting/weak signal NEVER auto-confirms
  const uncertainPeer = makeTx({
    id: 'peer_uncertain',
    accountId: 'acc_1',
    date: '2026-06-15',
    debit: 5000,
    beneficiary: 'Unknown Friend',
    originalNarration: 'UPI/DR/UNKNOWN FRIEND/friend@ybl',
    upiId: 'friend@ybl',
    classification: undefined,
    classificationStatus: undefined,
  });
  const uncertainDecision = classifyAndCategorizeTransaction(uncertainPeer, {
    rules: [],
    entities,
    historyTxs: [],
  });
  assert.equal(uncertainDecision.classification, 'unclassified');
  assert.equal(uncertainDecision.classificationStatus, 'review');
  assert.ok(uncertainDecision.confidenceScore < HIGH_CONFIDENCE_THRESHOLD);
});

// Test 14: Balance Reconciliation — matched, missing transaction gap, duplicate import & unavailable balance
test('Phase 2: Balance reconciliation accurately detects matched balances, missing gaps, duplicate imports, opening discrepancies, and unavailable balances', () => {
  // Scenario A: Cleanly reconciled account
  const accClean = makeAccount('acc_clean', 'HDFC Bank', 10000);
  const txsClean: Transaction[] = [
    makeTx({ id: 'c1', accountId: 'acc_clean', date: '2026-07-01', credit: 5000, balance: 15000, originalNarration: 'SALARY CR' }),
    makeTx({ id: 'c2', accountId: 'acc_clean', date: '2026-07-02', debit: 2000, balance: 13000, originalNarration: 'SWIGGY FOOD' }),
  ];
  const reconClean = computeAccountBalanceReconciliation([accClean], txsClean);
  assert.equal(reconClean.accounts[0].status, 'reconciled');
  assert.equal(reconClean.accounts[0].expectedClosingBalance, 13000);
  assert.equal(reconClean.accounts[0].actualStatementBalance, 13000);
  assert.equal(reconClean.accounts[0].difference, 0);
  assert.equal(reconClean.accounts[0].unresolvedAmount, 0);
  assert.equal(reconClean.accounts[0].potentialDuplicates.length, 0);
  assert.equal(reconClean.accounts[0].possibleMissingTransactions.length, 0);

  // Scenario B: Missing debit transaction of ₹2,500 between two statement rows
  const accGap = makeAccount('acc_gap', 'SBI Bank', 10000);
  const txsGap: Transaction[] = [
    makeTx({ id: 'g1', accountId: 'acc_gap', date: '2026-07-05', debit: 1000, balance: 9000, originalNarration: 'FUEL PUMP' }),
    // Missing ₹2,500 debit between Jul 5 and Jul 10!
    makeTx({ id: 'g2', accountId: 'acc_gap', date: '2026-07-10', debit: 500, balance: 6000, originalNarration: 'BREAKFAST CAFE' }),
  ];
  const reconGap = computeAccountBalanceReconciliation([accGap], txsGap);
  const gapAcc = reconGap.accounts[0];
  assert.equal(gapAcc.status, 'mismatch');
  assert.equal(gapAcc.expectedClosingBalance, 8500);
  assert.equal(gapAcc.actualStatementBalance, 6000);
  assert.equal(gapAcc.difference, -2500);
  assert.equal(gapAcc.possibleMissingTransactions.length, 1);
  assert.equal(gapAcc.possibleMissingTransactions[0].beforeTxId, 'g1');
  assert.equal(gapAcc.possibleMissingTransactions[0].afterTxId, 'g2');
  assert.equal(gapAcc.possibleMissingTransactions[0].missingDelta, -2500);
  assert.equal(gapAcc.possibleMissingTransactions[0].direction, 'missing_debit');
  assert.equal(gapAcc.unresolvedAmount, 0); // Fully explained by identified missing gap!

  // Scenario C: Duplicate import of ₹1,000 debit (detected as duplicate, NOT misreported as missing credit)
  const accDup = makeAccount('acc_dup', 'ICICI Bank', 10000);
  const txsDup: Transaction[] = [
    makeTx({
      id: 'd1',
      accountId: 'acc_dup',
      date: '2026-07-05',
      debit: 1000,
      balance: 9000,
      beneficiary: 'Zomato',
      originalNarration: 'UPI/DR/ZOMATO/ORDER 123',
      dedupeHash: 'dup_same_hash',
    }),
    makeTx({
      id: 'd2',
      accountId: 'acc_dup',
      date: '2026-07-05',
      debit: 1000,
      balance: 9000,
      beneficiary: 'Zomato',
      originalNarration: 'UPI/DR/ZOMATO/ORDER 123',
      dedupeHash: 'dup_same_hash',
    }),
  ];
  const reconDup = computeAccountBalanceReconciliation([accDup], txsDup);
  const dupAcc = reconDup.accounts[0];
  assert.equal(dupAcc.status, 'mismatch');
  assert.equal(dupAcc.expectedClosingBalance, 8000);
  assert.equal(dupAcc.actualStatementBalance, 9000);
  assert.equal(dupAcc.difference, 1000);
  assert.equal(dupAcc.potentialDuplicates.length, 1);
  assert.equal(dupAcc.potentialDuplicates[0].txAId, 'd1');
  assert.equal(dupAcc.potentialDuplicates[0].txBId, 'd2');
  assert.equal(dupAcc.possibleMissingTransactions.length, 0);
  assert.equal(dupAcc.unresolvedAmount, 0); // Fully explained by identified duplicate!

  // Scenario D: Statement balance unavailable (never invented!)
  const accNoBal = makeAccount('acc_nobal', 'Axis Bank', 20000);
  const txsNoBal: Transaction[] = [
    makeTx({ id: 'nb1', accountId: 'acc_nobal', date: '2026-07-01', debit: 1500, balance: undefined, originalNarration: 'BIKE SERVICE' }),
  ];
  const reconNoBal = computeAccountBalanceReconciliation([accNoBal], txsNoBal);
  assert.equal(reconNoBal.accounts[0].status, 'unavailable');
  assert.equal(reconNoBal.accounts[0].expectedClosingBalance, 18500);
  assert.equal(reconNoBal.accounts[0].actualStatementBalance, null);
  assert.equal(reconNoBal.accounts[0].difference, null);
  assert.equal(reconNoBal.accounts[0].unresolvedAmount, null);
});

console.log(`\nAll ${passed} personal ledger accounting tests passed!`);
