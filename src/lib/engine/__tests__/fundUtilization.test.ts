import assert from 'node:assert/strict';
import type {
  BankAccount,
  Entity,
  LoanRecord,
  LoanRepayment,
  Transaction,
} from '../../../types/finance';
import {
  applyFundFlowViewFilters,
  computeFundUtilization,
} from '../fundUtilizationEngine';

function makeAccount(partial: Partial<BankAccount> & { id: string }): BankAccount {
  return {
    bankName: 'HDFC Bank',
    bankCode: 'HDFC',
    customName: 'HDFC Savings',
    accountNumberMasked: 'XXXX1234',
    accountType: 'savings',
    openingBalance: 0,
    color: '#0ea5e9',
    isDemo: false,
    createdAt: '2026-01-01T00:00:00Z',
    ...partial,
  };
}

function makeTx(partial: Partial<Transaction> & { id: string; accountId: string }): Transaction {
  return {
    bankName: 'HDFC Bank',
    date: '2026-09-01',
    originalNarration: 'UPI/TEST',
    description: 'Test',
    normalizedNarration: 'upi test',
    beneficiary: 'Counterparty',
    debit: 0,
    credit: 0,
    transactionType: 'UPI',
    classification: 'actual_expense',
    classificationStatus: 'manual',
    categoryConfidence: 'manual',
    isInternalTransfer: false,
    dedupeHash: `hash_${partial.id}`,
    isDemo: false,
    createdAt: '2026-09-01T00:00:00Z',
    ...partial,
  };
}

let passed = 0;

function test(name: string, fn: () => void) {
  try {
    fn();
    passed += 1;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    console.error(`  FAIL  ${name}`);
    throw err;
  }
}

console.log('Running Old Funds vs New Funds Utilization tests...');

test('1. Exact User Scenario (FIFO, single account): ₹1L old + ₹1.4L new - ₹1.1L outflow = ₹0 old + ₹1.3L new', () => {
  const accA = makeAccount({ id: 'acc_hdfc', customName: 'HDFC Primary', openingBalance: 100000 });
  const accB = makeAccount({ id: 'acc_sbi', bankName: 'SBI', bankCode: 'SBI', customName: 'SBI Secondary', openingBalance: 0 });

  const txs: Transaction[] = [
    makeTx({
      id: 'tx_in',
      accountId: 'acc_hdfc',
      date: '2026-09-02',
      beneficiary: 'Employer / Client',
      description: 'New Incoming Credit',
      credit: 140000,
      classification: 'actual_income',
    }),
    makeTx({
      id: 'tx_rahul',
      accountId: 'acc_hdfc',
      date: '2026-09-03',
      beneficiary: 'Rahul',
      description: 'Payment to Rahul',
      debit: 40000,
      classification: 'money_lent',
    }),
    makeTx({
      id: 'tx_mayank',
      accountId: 'acc_hdfc',
      date: '2026-09-04',
      beneficiary: 'Mayank',
      description: 'Payment to Mayank',
      debit: 30000,
      classification: 'money_lent',
    }),
    makeTx({
      id: 'tx_shop',
      accountId: 'acc_hdfc',
      date: '2026-09-05',
      beneficiary: 'Shopping Mall',
      description: 'Shopping',
      debit: 10000,
      classification: 'actual_expense',
    }),
    makeTx({
      id: 'tx_own_debit',
      accountId: 'acc_hdfc',
      date: '2026-09-06',
      beneficiary: 'Own Account Transfer',
      description: 'Transfer to SBI',
      debit: 25000,
      isInternalTransfer: true,
      classification: 'internal_transfer',
      transferPairId: 'tx_own_credit',
    }),
    makeTx({
      id: 'tx_own_credit',
      accountId: 'acc_sbi',
      bankName: 'SBI',
      date: '2026-09-06',
      beneficiary: 'Own Account Transfer',
      description: 'Transfer from HDFC',
      credit: 25000,
      isInternalTransfer: true,
      classification: 'internal_transfer',
      transferPairId: 'tx_own_debit',
    }),
    makeTx({
      id: 'tx_elec',
      accountId: 'acc_hdfc',
      date: '2026-09-07',
      beneficiary: 'Electricity Board',
      description: 'Electricity Bill',
      debit: 5000,
      classification: 'actual_expense',
    }),
  ];

  // Single account view of HDFC Primary matches user's exact example numbers
  const singleRes = computeFundUtilization({
    accounts: [accA, accB],
    transactions: txs,
    method: 'fifo',
    selectedAccountId: 'acc_hdfc',
  });

  assert.equal(singleRes.metrics.previouslyAvailableFunds, 100000);
  assert.equal(singleRes.metrics.newFundsReceived, 140000);
  assert.equal(singleRes.metrics.totalAvailablePool, 240000);
  assert.equal(singleRes.metrics.oldFundsUtilized, 100000);
  assert.equal(singleRes.metrics.newFundsUtilized, 10000);
  assert.equal(singleRes.metrics.oldFundsRemaining, 0);
  assert.equal(singleRes.metrics.newFundsRemaining, 130000);
  assert.equal(singleRes.metrics.totalUnallocatedFunds, 130000);
  assert.equal(singleRes.metrics.totalCurrentBankBalance, 130000);
  assert.equal(singleRes.metrics.isFullyReconciled, true);

  // Opening balance batch must explicitly be marked as Old / Not Income
  const oldBatch = singleRes.batches.find((b) => b.origin === 'old')!;
  assert.equal(oldBatch.sourceClassification, 'opening_balance');
  assert.equal(oldBatch.remainingAmount, 0);
  assert.equal(oldBatch.utilizedAmount, 100000);

  // New batch keeps its original source classification
  const newBatch = singleRes.batches.find((b) => b.origin === 'new')!;
  assert.equal(newBatch.sourceClassification, 'actual_income');
  assert.equal(newBatch.utilizedAmount, 10000);
  assert.equal(newBatch.remainingAmount, 130000);
});

test('2. Multi-account internal transfer carries exact Old/New slices to destination without double-counting', () => {
  const accA = makeAccount({ id: 'acc_hdfc', customName: 'HDFC Primary', openingBalance: 100000 });
  const accB = makeAccount({ id: 'acc_sbi', bankName: 'SBI', bankCode: 'SBI', customName: 'SBI Secondary', openingBalance: 0 });

  const txs: Transaction[] = [
    makeTx({ id: 'in1', accountId: 'acc_hdfc', date: '2026-09-02', beneficiary: 'Salary', credit: 140000, classification: 'actual_income' }),
    makeTx({ id: 'out1', accountId: 'acc_hdfc', date: '2026-09-03', beneficiary: 'Rahul', debit: 40000, classification: 'money_lent' }),
    makeTx({ id: 'out2', accountId: 'acc_hdfc', date: '2026-09-04', beneficiary: 'Mayank', debit: 30000, classification: 'money_lent' }),
    makeTx({ id: 'out3', accountId: 'acc_hdfc', date: '2026-09-05', beneficiary: 'Shopping', debit: 10000, classification: 'actual_expense' }),
    makeTx({
      id: 'xf_d',
      accountId: 'acc_hdfc',
      date: '2026-09-06',
      beneficiary: 'Own Account',
      debit: 25000,
      isInternalTransfer: true,
      classification: 'internal_transfer',
      transferPairId: 'xf_c',
    }),
    makeTx({
      id: 'xf_c',
      accountId: 'acc_sbi',
      bankName: 'SBI',
      date: '2026-09-06',
      beneficiary: 'Own Account',
      credit: 25000,
      isInternalTransfer: true,
      classification: 'internal_transfer',
      transferPairId: 'xf_d',
    }),
    makeTx({ id: 'out4', accountId: 'acc_hdfc', date: '2026-09-07', beneficiary: 'Electricity', debit: 5000, classification: 'actual_expense' }),
    makeTx({ id: 'out5', accountId: 'acc_sbi', bankName: 'SBI', date: '2026-09-08', beneficiary: 'House Rent', debit: 15000, classification: 'actual_expense' }),
  ];

  const allRes = computeFundUtilization({
    accounts: [accA, accB],
    transactions: txs,
    method: 'fifo',
    selectedAccountId: 'all',
  });

  // Transfer carried ₹20k Old + ₹5k New from HDFC into SBI without consuming or duplicating money!
  assert.equal(allRes.internalTransfers.length, 1);
  assert.equal(allRes.internalTransfers[0].fromOldFunds, 20000);
  assert.equal(allRes.internalTransfers[0].fromNewFunds, 5000);
  assert.equal(allRes.internalTransfers[0].destinationInScope, true);

  // New funds received should ONLY be ₹1,40,000 (transfer credit NOT counted as new funds!)
  assert.equal(allRes.metrics.newFundsReceived, 140000);
  // Rent (₹15k) in SBI consumed ₹15k of the carried Old Funds -> Old consumed = 40+30+10+15 = 95,000!
  assert.equal(allRes.metrics.oldFundsUtilized, 95000);
  assert.equal(allRes.metrics.newFundsUtilized, 5000);
  assert.equal(allRes.metrics.oldFundsRemaining, 5000); // Sitting in SBI!
  assert.equal(allRes.metrics.newFundsRemaining, 135000); // ₹1,30,000 in HDFC + ₹5,000 in SBI
  assert.equal(allRes.metrics.totalUnallocatedFunds, 140000);
  assert.equal(allRes.metrics.totalCurrentBankBalance, 140000); // HDFC 1,30,000 + SBI 10,000
  assert.equal(allRes.metrics.isFullyReconciled, true);

  // Per-account reconciliation verifies exact balances in both accounts
  const hdfcRecon = allRes.reconciliation.find((r) => r.accountId === 'acc_hdfc')!;
  const sbiRecon = allRes.reconciliation.find((r) => r.accountId === 'acc_sbi')!;
  assert.equal(hdfcRecon.calculatedRemainingFunds, 130000);
  assert.equal(hdfcRecon.isReconciled, true);
  assert.equal(sbiRecon.oldFundsRemaining, 5000);
  assert.equal(sbiRecon.newFundsRemaining, 5000);
  assert.equal(sbiRecon.calculatedRemainingFunds, 10000);
  assert.equal(sbiRecon.isReconciled, true);
});

test('3. Proportional allocation distributes outflows pro-rata with exact paise conservation', () => {
  const acc = makeAccount({ id: 'acc_1', openingBalance: 100000 });
  const txs: Transaction[] = [
    makeTx({ id: 'c1', accountId: 'acc_1', date: '2026-09-02', beneficiary: 'Loan Recovery', credit: 140000, classification: 'loan_principal_recovered' }),
    makeTx({ id: 'd1', accountId: 'acc_1', date: '2026-09-03', beneficiary: 'Vendor A', debit: 120000, classification: 'actual_expense' }),
  ];

  const propRes = computeFundUtilization({
    accounts: [acc],
    transactions: txs,
    method: 'proportional',
    selectedAccountId: 'acc_1',
  });

  // 100k / 240k * 120k = 50,000 Old; 140k / 240k * 120k = 70,000 New
  assert.equal(propRes.metrics.oldFundsUtilized, 50000);
  assert.equal(propRes.metrics.newFundsUtilized, 70000);
  assert.equal(propRes.metrics.oldFundsRemaining, 50000);
  assert.equal(propRes.metrics.newFundsRemaining, 70000);
  assert.equal(propRes.metrics.totalUnallocatedFunds, 120000);
  assert.equal(propRes.metrics.isFullyReconciled, true);

  // Odd 3-way split rounding stability check (3 equal batches of ₹10,000, spend ₹10,000)
  const accOdd = makeAccount({ id: 'acc_odd', openingBalance: 10000 });
  const oddRes = computeFundUtilization({
    accounts: [accOdd],
    transactions: [
      makeTx({ id: 'oc1', accountId: 'acc_odd', date: '2026-09-02', beneficiary: 'B1', credit: 10000, classification: 'actual_income' }),
      makeTx({ id: 'oc2', accountId: 'acc_odd', date: '2026-09-03', beneficiary: 'B2', credit: 10000, classification: 'capital_introduced' }),
      makeTx({ id: 'od1', accountId: 'acc_odd', date: '2026-09-04', beneficiary: 'Shop', debit: 10000, classification: 'actual_expense' }),
    ],
    method: 'proportional',
    selectedAccountId: 'acc_odd',
  });
  assert.equal(oddRes.metrics.totalFundsUtilized, 10000);
  assert.equal(oddRes.metrics.totalUnallocatedFunds, 20000);
  assert.equal(oddRes.metrics.isFullyReconciled, true);
});

test('4. Multiple incoming batches retain separate source classifications & individual remaining balances', () => {
  const acc = makeAccount({ id: 'acc_1', openingBalance: 20000 });
  const txs: Transaction[] = [
    makeTx({ id: 'c_loan', accountId: 'acc_1', date: '2026-09-02', beneficiary: 'Rajesh', credit: 50000, classification: 'loan_principal_recovered' }),
    makeTx({ id: 'c_sal', accountId: 'acc_1', date: '2026-09-05', beneficiary: 'Acme Corp', credit: 80000, classification: 'actual_income' }),
    makeTx({ id: 'c_cap', accountId: 'acc_1', date: '2026-09-08', beneficiary: 'Owner Savings', credit: 100000, classification: 'capital_introduced' }),
    makeTx({ id: 'd_pay', accountId: 'acc_1', date: '2026-09-10', beneficiary: 'Builder', debit: 90000, classification: 'investment' }),
  ];

  const res = computeFundUtilization({
    accounts: [acc],
    transactions: txs,
    method: 'fifo',
    selectedAccountId: 'acc_1',
  });

  assert.equal(res.batches.length, 4);
  // FIFO ₹90,000 consumes: Opening ₹20k (rem 0) + Loan Recovery ₹50k (rem 0) + Salary ₹20k (rem 60k) + Capital ₹0 (rem 100k)
  assert.equal(res.batches[0].sourceClassification, 'opening_balance');
  assert.equal(res.batches[0].remainingAmount, 0);
  assert.equal(res.batches[1].sourceClassification, 'loan_principal_recovered');
  assert.equal(res.batches[1].utilizedAmount, 50000);
  assert.equal(res.batches[1].remainingAmount, 0);
  assert.equal(res.batches[2].sourceClassification, 'actual_income');
  assert.equal(res.batches[2].utilizedAmount, 20000);
  assert.equal(res.batches[2].remainingAmount, 60000);
  assert.equal(res.batches[3].sourceClassification, 'capital_introduced');
  assert.equal(res.batches[3].utilizedAmount, 0);
  assert.equal(res.batches[3].remainingAmount, 100000);

  assert.equal(res.metrics.totalUnallocatedFunds, 160000);
  assert.equal(res.metrics.isFullyReconciled, true);
});

test('5. Anchoring on a specific incoming credit folds prior balance into Previously Available Old Funds', () => {
  const acc = makeAccount({ id: 'acc_1', openingBalance: 60000 });
  const txs: Transaction[] = [
    makeTx({ id: 'pre_c', accountId: 'acc_1', date: '2026-08-10', beneficiary: 'Old Salary', credit: 50000, classification: 'actual_income' }),
    makeTx({ id: 'pre_d', accountId: 'acc_1', date: '2026-08-20', beneficiary: 'Groceries', debit: 10000, classification: 'actual_expense' }),
    // Balance immediately before anchor = 60k + 50k - 10k = 1,00,000!
    makeTx({ id: 'anchor_c', accountId: 'acc_1', date: '2026-09-01', beneficiary: 'Client Invoice', credit: 140000, classification: 'actual_income' }),
    makeTx({ id: 'post_d', accountId: 'acc_1', date: '2026-09-05', beneficiary: 'Contractor', debit: 110000, classification: 'actual_expense' }),
  ];

  const res = computeFundUtilization({
    accounts: [acc],
    transactions: txs,
    method: 'fifo',
    selectedAccountId: 'acc_1',
    anchorTxId: 'anchor_c',
  });

  assert.equal(res.metrics.previouslyAvailableFunds, 100000);
  assert.equal(res.metrics.newFundsReceived, 140000);
  assert.equal(res.metrics.oldFundsUtilized, 100000);
  assert.equal(res.metrics.newFundsUtilized, 10000);
  assert.equal(res.metrics.oldFundsRemaining, 0);
  assert.equal(res.metrics.newFundsRemaining, 130000);
  assert.equal(res.metrics.totalCurrentBankBalance, 130000);
  assert.equal(res.metrics.isFullyReconciled, true);
});

test('6. Never allows negative fund-batch balances and flags unfunded shortfall cleanly', () => {
  const acc = makeAccount({ id: 'acc_1', openingBalance: 0 });
  const txs: Transaction[] = [
    makeTx({ id: 'c1', accountId: 'acc_1', date: '2026-09-01', beneficiary: 'Deposit', credit: 10000, classification: 'actual_income' }),
    makeTx({ id: 'd1', accountId: 'acc_1', date: '2026-09-02', beneficiary: 'Big Payment', debit: 15000, classification: 'actual_expense' }),
  ];

  const res = computeFundUtilization({
    accounts: [acc],
    transactions: txs,
    method: 'fifo',
    selectedAccountId: 'acc_1',
  });

  for (const b of res.batches) {
    assert.ok(b.remainingAmount >= 0, `Batch ${b.id} went negative: ${b.remainingAmount}`);
  }
  assert.equal(res.batches[0].remainingAmount, 0);
  assert.equal(res.metrics.unfundedShortfall, 5000);
  assert.equal(res.metrics.isFullyReconciled, false);
});

test('7. Out-of-order paired internal transfer dates (credit posted before debit) do not duplicate funds', () => {
  const accA = makeAccount({ id: 'acc_a', customName: 'Bank A', openingBalance: 50000 });
  const accB = makeAccount({ id: 'acc_b', bankName: 'SBI', bankCode: 'SBI', customName: 'Bank B', openingBalance: 0 });

  const txs: Transaction[] = [
    makeTx({
      id: 'xf_c_early',
      accountId: 'acc_b',
      bankName: 'SBI',
      date: '2026-09-04',
      beneficiary: 'Own Transfer',
      credit: 20000,
      isInternalTransfer: true,
      classification: 'internal_transfer',
      transferPairId: 'xf_d_late',
    }),
    makeTx({
      id: 'xf_d_late',
      accountId: 'acc_a',
      date: '2026-09-05',
      beneficiary: 'Own Transfer',
      debit: 20000,
      isInternalTransfer: true,
      classification: 'internal_transfer',
      transferPairId: 'xf_c_early',
    }),
  ];

  const res = computeFundUtilization({
    accounts: [accA, accB],
    transactions: txs,
    method: 'fifo',
    selectedAccountId: 'all',
  });

  assert.equal(res.metrics.newFundsReceived, 0);
  assert.equal(res.metrics.oldFundsRemaining, 50000);
  assert.equal(res.metrics.totalUnallocatedFunds, 50000);
  assert.equal(res.metrics.totalCurrentBankBalance, 50000);
  assert.equal(res.metrics.isFullyReconciled, true);
});

// ---------------------------------------------------------------------------
// Phase 3 — Comprehensive Money Flow, Fund Sources, Destinations, Lending & Audit Tests
// ---------------------------------------------------------------------------

test('8. Phase 3: Distinguishes all fund sources (Opening, New, Family, Interest, Borrowed, Redemption, Unclassified) and utilization destinations with partial utilization & references', () => {
  const acc = makeAccount({ id: 'acc_main', customName: 'HDFC Main', openingBalance: 30000 });
  const txs: Transaction[] = [
    makeTx({ id: 'c_sal', accountId: 'acc_main', date: '2026-10-01', beneficiary: 'TechCorp', credit: 50000, referenceNo: 'NEFT1001', classification: 'actual_income', transactionType: 'NEFT' }),
    makeTx({ id: 'c_fam', accountId: 'acc_main', date: '2026-10-02', beneficiary: 'Father', credit: 20000, referenceNo: 'UPI2002', classification: 'family_contribution', transactionType: 'UPI' }),
    makeTx({ id: 'c_int', accountId: 'acc_main', date: '2026-10-03', beneficiary: 'HDFC Interest', credit: 2000, referenceNo: 'INT3003', classification: 'loan_interest_received', transactionType: 'INTEREST' }),
    makeTx({ id: 'c_bor', accountId: 'acc_main', date: '2026-10-04', beneficiary: 'Bajaj Finance', credit: 40000, referenceNo: 'LOAN4004', classification: 'money_borrowed', transactionType: 'NEFT' }),
    makeTx({ id: 'c_red', accountId: 'acc_main', date: '2026-10-05', beneficiary: 'Nifty MF', credit: 15000, referenceNo: 'MF5005', classification: 'investment_redemption', transactionType: 'NEFT' }),
    makeTx({ id: 'c_unc', accountId: 'acc_main', date: '2026-10-06', beneficiary: 'Unknown Sender', credit: 3000, referenceNo: 'UPI6006', classification: 'unclassified', classificationStatus: 'review', transactionType: 'UPI' }),
    // Outflows covering all required destinations (total outflow = 1,00,000 from 1,60,000 pool -> 60,000 remaining)
    makeTx({ id: 'd_exp', accountId: 'acc_main', date: '2026-10-07', beneficiary: 'Swiggy', debit: 12000, referenceNo: 'UPI7001', classification: 'actual_expense', categoryId: 'cat_food', transactionType: 'UPI' }),
    makeTx({ id: 'd_lent', accountId: 'acc_main', date: '2026-10-08', beneficiary: 'Vikram', debit: 25000, referenceNo: 'IMPS7002', classification: 'money_lent', transactionType: 'IMPS' }),
    makeTx({ id: 'd_inv', accountId: 'acc_main', date: '2026-10-09', beneficiary: 'Zerodha', debit: 20000, referenceNo: 'UPI7003', classification: 'investment', transactionType: 'UPI' }),
    makeTx({ id: 'd_emi', accountId: 'acc_main', date: '2026-10-10', beneficiary: 'Bajaj EMI', debit: 15000, referenceNo: 'ECS7004', classification: 'personal_loan_emi', transactionType: 'AUTO_DEBIT' }),
    makeTx({ id: 'd_cc', accountId: 'acc_main', date: '2026-10-11', beneficiary: 'HDFC Card Bill', debit: 18000, referenceNo: 'CC7005', classification: 'credit_card_bill_payment', transactionType: 'CARD' }),
    makeTx({ id: 'd_atm', accountId: 'acc_main', date: '2026-10-12', beneficiary: 'ATM Cash', debit: 5000, referenceNo: 'ATM7006', classification: 'cash_withdrawal', transactionType: 'ATM' }),
    makeTx({ id: 'd_unc', accountId: 'acc_main', date: '2026-10-13', beneficiary: 'Mystery Transfer', debit: 5000, referenceNo: 'UPI7007', classification: 'unclassified', classificationStatus: 'review', transactionType: 'UPI' }),
  ];

  const res = computeFundUtilization({
    accounts: [acc],
    transactions: txs,
    method: 'fifo',
    selectedAccountId: 'acc_main',
  });

  // Verify methodology disclosure explicitly labels accounting estimates
  assert.ok(res.methodologyNote.toLowerCase().includes('estimate'));
  assert.ok(res.methodologyNote.toLowerCase().includes('fungible'));

  // Verify every distinct fund source bucket is separated
  const srcById = new Map(res.sourceBreakdown.map((s) => [s.id, s]));
  assert.equal(srcById.get('opening_balance')?.originalAmount, 30000);
  assert.equal(srcById.get('opening_balance')?.isIncome, false);
  assert.equal(srcById.get('new_incoming')?.originalAmount, 50000);
  assert.equal(srcById.get('family_contribution')?.originalAmount, 20000);
  assert.equal(srcById.get('family_contribution')?.isIncome, false);
  assert.equal(srcById.get('loan_interest_received')?.originalAmount, 2000);
  assert.equal(srcById.get('loan_interest_received')?.isIncome, true);
  assert.equal(srcById.get('money_borrowed')?.originalAmount, 40000);
  assert.equal(srcById.get('money_borrowed')?.isIncome, false);
  assert.equal(srcById.get('investment_redemption')?.originalAmount, 15000);
  assert.equal(srcById.get('investment_redemption')?.isIncome, false);
  assert.equal(srcById.get('unclassified_inflow')?.originalAmount, 3000);
  assert.equal(srcById.get('unclassified_inflow')?.isUnresolved, true);

  // Verify every utilization destination is tracked separately
  const destById = new Map(res.utilizationBreakdown.map((d) => [d.id, d]));
  assert.equal(destById.get('personal_expenses')?.totalAmount, 12000);
  assert.equal(destById.get('money_lent')?.totalAmount, 25000);
  assert.equal(destById.get('money_lent')?.isExpense, false);
  assert.equal(destById.get('investments')?.totalAmount, 20000);
  assert.equal(destById.get('investments')?.isExpense, false);
  assert.equal(destById.get('loan_repayments')?.totalAmount, 15000);
  assert.equal(destById.get('loan_repayments')?.isExpense, false);
  assert.equal(destById.get('credit_card_bill_payments')?.totalAmount, 18000);
  assert.equal(destById.get('credit_card_bill_payments')?.isExpense, true);
  assert.equal(destById.get('cash_withdrawals')?.totalAmount, 5000);
  assert.equal(destById.get('cash_withdrawals')?.isExpense, false);
  assert.equal(destById.get('unclassified_outflow')?.totalAmount, 5000);
  assert.equal(destById.get('unclassified_outflow')?.isUnresolved, true);

  // FIFO partial utilization: 100k spent consumes Opening (30k) + Salary (50k) + Family (20k);
  // Interest (2k), Borrowed (40k), Redemption (15k), Unclassified (3k) remain 100% unallocated (= 60k)
  assert.equal(res.metrics.totalFundsUtilized, 100000);
  assert.equal(res.metrics.totalUnallocatedFunds, 60000);
  assert.equal(res.metrics.isFullyReconciled, true);

  // Verify transaction references and destination breakdowns are attached to batches
  const salaryBatch = res.batches.find((b) => b.sourceTxId === 'c_sal')!;
  assert.equal(salaryBatch.sourceReferenceNo, 'NEFT1001');
  assert.equal(salaryBatch.utilizedAmount, 50000);
  assert.equal(salaryBatch.remainingAmount, 0);
  assert.ok(salaryBatch.usages.some((u) => u.referenceNo === 'IMPS7002'));
  assert.ok(salaryBatch.destinationBreakdown.length >= 2);

  // Verify unresolved summary surfaces unclassified inflows & outflows separately
  assert.equal(res.unresolvedSummary.unclassifiedInflowCount, 1);
  assert.equal(res.unresolvedSummary.unclassifiedInflowAmount, 3000);
  assert.equal(res.unresolvedSummary.unclassifiedOutflowCount, 1);
  assert.equal(res.unresolvedSummary.unclassifiedOutflowAmount, 5000);
});

test('9. Phase 3: Proportional allocation across multiple incoming batches with partial utilization', () => {
  const acc = makeAccount({ id: 'acc_prop', openingBalance: 50000 });
  const txs: Transaction[] = [
    makeTx({ id: 'p_fam', accountId: 'acc_prop', date: '2026-10-02', beneficiary: 'Parents', credit: 50000, classification: 'family_contribution' }),
    makeTx({ id: 'p_bor', accountId: 'acc_prop', date: '2026-10-03', beneficiary: 'Personal Loan', credit: 100000, classification: 'money_borrowed' }),
    // Total pool = 2,00,000 (25% Opening, 25% Family, 50% Borrowed). Spend 40,000 -> 10k Old, 10k Family, 20k Borrowed.
    makeTx({ id: 'p_out', accountId: 'acc_prop', date: '2026-10-05', beneficiary: 'Rent', debit: 40000, classification: 'actual_expense' }),
  ];

  const res = computeFundUtilization({
    accounts: [acc],
    transactions: txs,
    method: 'proportional',
    selectedAccountId: 'acc_prop',
  });

  const oldBatch = res.batches.find((b) => b.sourceBucket === 'opening_balance')!;
  const famBatch = res.batches.find((b) => b.sourceBucket === 'family_contribution')!;
  const borBatch = res.batches.find((b) => b.sourceBucket === 'money_borrowed')!;

  assert.equal(oldBatch.utilizedAmount, 10000);
  assert.equal(oldBatch.remainingAmount, 40000);
  assert.equal(famBatch.utilizedAmount, 10000);
  assert.equal(famBatch.remainingAmount, 40000);
  assert.equal(borBatch.utilizedAmount, 20000);
  assert.equal(borBatch.remainingAmount, 80000);
  assert.equal(res.metrics.totalUnallocatedFunds, 160000);
  assert.equal(res.metrics.isFullyReconciled, true);
});

test('10. Phase 3: Shared transferPairId (transferDetector format) across multiple bank accounts carries allocations without double-counting', () => {
  const hdfc = makeAccount({ id: 'acc_h', customName: 'HDFC', openingBalance: 40000 });
  const icici = makeAccount({ id: 'acc_i', bankName: 'ICICI Bank', bankCode: 'ICICI', customName: 'ICICI', openingBalance: 10000 });
  const sbi = makeAccount({ id: 'acc_s', bankName: 'SBI', bankCode: 'SBI', customName: 'SBI', openingBalance: 0 });

  const txs: Transaction[] = [
    makeTx({ id: 'h_in', accountId: 'acc_h', date: '2026-10-01', beneficiary: 'Salary', credit: 60000, classification: 'actual_income' }),
    // transferDetector.ts assigns the SAME shared pairId ('pair_901') to BOTH debit and credit legs
    makeTx({
      id: 'h_out_xf',
      accountId: 'acc_h',
      date: '2026-10-02',
      beneficiary: 'Own Account',
      debit: 50000,
      isInternalTransfer: true,
      classification: 'internal_transfer',
      transferPairId: 'pair_901',
    }),
    makeTx({
      id: 's_in_xf',
      accountId: 'acc_s',
      bankName: 'SBI',
      date: '2026-10-02',
      beneficiary: 'Own Account',
      credit: 50000,
      isInternalTransfer: true,
      classification: 'internal_transfer',
      transferPairId: 'pair_901',
    }),
    // Spend 45,000 from SBI: consumes carried 40k Old + 5k New from HDFC
    makeTx({ id: 's_spend', accountId: 'acc_s', bankName: 'SBI', date: '2026-10-04', beneficiary: 'Car Service', debit: 45000, classification: 'actual_expense' }),
  ];

  const res = computeFundUtilization({
    accounts: [hdfc, icici, sbi],
    transactions: txs,
    method: 'fifo',
    selectedAccountId: 'all',
  });

  // Shared pairId was matched accurately so internal transfer did NOT count as new income or expense
  assert.equal(res.internalTransfers.length, 1);
  assert.equal(res.internalTransfers[0].destinationInScope, true);
  assert.equal(res.internalTransfers[0].fromOldFunds, 40000);
  assert.equal(res.internalTransfers[0].fromNewFunds, 10000);
  assert.equal(res.metrics.newFundsReceived, 60000);
  assert.equal(res.metrics.oldFundsUtilized, 40000);
  assert.equal(res.metrics.newFundsUtilized, 5000);
  assert.equal(res.metrics.oldFundsRemaining, 10000); // ICICI opening balance untouched
  assert.equal(res.metrics.newFundsRemaining, 55000); // 50k in HDFC + 5k in SBI
  assert.equal(res.metrics.totalCurrentBankBalance, 65000);
  assert.equal(res.metrics.isFullyReconciled, true);
});

test('11. Phase 3: Person-wise lending integration tracks lent (not expense), principal recovery (not income), interest credit (income), and split repayments without double-counting', () => {
  const acc = makeAccount({ id: 'acc_1', openingBalance: 100000 });
  const rahulEntity: Entity = {
    id: 'ent_rahul',
    name: 'Rahul Verma',
    entityType: 'person',
    aliases: ['Rahul', 'Rahul Verma'],
    upiIds: ['rahul@okaxis'],
    isDemo: false,
    createdAt: '2026-01-01T00:00:00Z',
  };

  const txs: Transaction[] = [
    makeTx({ id: 'l_sal', accountId: 'acc_1', date: '2026-10-01', beneficiary: 'Employer', credit: 50000, classification: 'actual_income' }),
    // Linked loan disbursement to Rahul (₹60,000 from Old Funds)
    makeTx({ id: 'l_disb_rahul', accountId: 'acc_1', date: '2026-10-02', beneficiary: 'Rahul', entityId: 'ent_rahul', debit: 60000, referenceNo: 'UTR_L1', classification: 'money_lent', loanId: 'loan_rahul' }),
    // Split repayment credit from Rahul: ₹20,000 principal + ₹2,500 interest = ₹22,500 total credit
    makeTx({
      id: 'l_repay_rahul',
      accountId: 'acc_1',
      date: '2026-10-15',
      beneficiary: 'Rahul',
      entityId: 'ent_rahul',
      credit: 22500,
      referenceNo: 'UTR_R1',
      classification: 'loan_principal_recovered',
      loanId: 'loan_rahul',
      loanRepaymentPrincipal: 20000,
      loanRepaymentInterest: 2500,
    }),
    // Unlinked lending + recovery for Priya
    makeTx({ id: 'l_disb_priya', accountId: 'acc_1', date: '2026-10-05', beneficiary: 'Priya', debit: 50000, referenceNo: 'UTR_P1', classification: 'money_lent' }),
    makeTx({ id: 'l_rec_priya', accountId: 'acc_1', date: '2026-10-20', beneficiary: 'Priya', credit: 15000, referenceNo: 'UTR_P2', classification: 'loan_principal_recovered' }),
    makeTx({ id: 'l_int_priya', accountId: 'acc_1', date: '2026-10-21', beneficiary: 'Priya', credit: 1000, referenceNo: 'UTR_P3', classification: 'loan_interest_received' }),
  ];

  const loans: LoanRecord[] = [
    {
      id: 'loan_rahul',
      borrowerName: 'Rahul Verma',
      entityId: 'ent_rahul',
      principalAmount: 60000,
      dateLent: '2026-10-02',
      sourceAccountId: 'acc_1',
      sourceBankName: 'HDFC Bank',
      disbursementTxId: 'l_disb_rahul',
      status: 'partially_repaid',
      isDemo: false,
      createdAt: '2026-10-02T00:00:00Z',
      updatedAt: '2026-10-15T00:00:00Z',
    },
  ];
  const loanRepayments: LoanRepayment[] = [
    {
      id: 'rep_rahul_1',
      loanId: 'loan_rahul',
      transactionId: 'l_repay_rahul',
      date: '2026-10-15',
      principalAmount: 20000,
      interestAmount: 2500,
      accountId: 'acc_1',
      isDemo: false,
      createdAt: '2026-10-15T00:00:00Z',
    },
  ];

  const res = computeFundUtilization({
    accounts: [acc],
    transactions: txs,
    entities: [rahulEntity],
    loans,
    loanRepayments,
    method: 'fifo',
    selectedAccountId: 'acc_1',
  });

  // Verify split repayment created separate Principal Recovery (Not Income) and Interest Credit (Income) batches!
  const srcById = new Map(res.sourceBreakdown.map((s) => [s.id, s]));
  assert.equal(srcById.get('loan_principal_recovered')?.originalAmount, 35000); // 20k Rahul + 15k Priya
  assert.equal(srcById.get('loan_principal_recovered')?.isIncome, false);
  assert.equal(srcById.get('loan_interest_received')?.originalAmount, 3500); // 2.5k Rahul + 1k Priya
  assert.equal(srcById.get('loan_interest_received')?.isIncome, true);

  // Verify lending integration does NOT double-count Rahul's linked LoanRecord
  assert.equal(res.lendingIntegration.totalLent, 110000); // 60k + 50k
  assert.equal(res.lendingIntegration.principalRecovered, 35000); // 20k + 15k
  assert.equal(res.lendingIntegration.outstandingReceivables, 75000); // 40k + 35k
  assert.equal(res.lendingIntegration.interestCredits, 3500); // 2.5k + 1k
  assert.equal(res.lendingIntegration.persons.length, 2);

  const rahulSummary = res.lendingIntegration.persons.find((p) => p.entityId === 'ent_rahul')!;
  assert.equal(rahulSummary.totalLent, 60000);
  assert.equal(rahulSummary.principalRecovered, 20000);
  assert.equal(rahulSummary.outstandingReceivables, 40000);
  assert.equal(rahulSummary.interestCredits, 2500);
  assert.equal(rahulSummary.fundedFromOld, 60000);
  assert.equal(rahulSummary.fundedFromNew, 0);

  const priyaSummary = res.lendingIntegration.persons.find((p) => p.borrowerName === 'Priya')!;
  // Priya's ₹50k lent used remaining ₹40k Old + ₹10k New Salary under FIFO
  assert.equal(priyaSummary.fundedFromOld, 40000);
  assert.equal(priyaSummary.fundedFromNew, 10000);
  assert.equal(priyaSummary.outstandingReceivables, 35000);
});

test('12. Phase 3: Missing transactions detected in reconciliation with supporting math without fabricating fund sources', () => {
  const acc = makeAccount({ id: 'acc_gap', openingBalance: 50000 });
  const txs: Transaction[] = [
    makeTx({ id: 'g1', accountId: 'acc_gap', date: '2026-10-01', beneficiary: 'Grocery', debit: 5000, balance: 45000, classification: 'actual_expense' }),
    // Missing ₹10,000 debit occurred between Oct 1 (bal 45,000) and Oct 5!
    // Oct 5 row debits ₹2,000 and printed statement balance drops to ₹33,000 (expected ₹43,000 -> missing debit ₹10,000)
    makeTx({ id: 'g2', accountId: 'acc_gap', date: '2026-10-05', beneficiary: 'Fuel', debit: 2000, balance: 33000, classification: 'actual_expense' }),
  ];

  const res = computeFundUtilization({
    accounts: [acc],
    transactions: txs,
    method: 'fifo',
    selectedAccountId: 'acc_gap',
  });

  const recon = res.reconciliation[0];
  assert.equal(recon.expectedClosingBalance, 43000);
  assert.equal(recon.actualStatementBalance, 33000);
  assert.equal(recon.statementDifference, -10000);
  assert.equal(recon.possibleMissingTransactions.length, 1);
  assert.equal(recon.possibleMissingTransactions[0].missingDelta, -10000);
  assert.equal(recon.possibleMissingTransactions[0].direction, 'missing_debit');
  assert.equal(recon.unresolvedAmount, 0); // Gap fully explains the -10,000 difference
  assert.equal(recon.statementStatus, 'mismatch');
  assert.equal(recon.isReconciled, false);
  assert.equal(res.metrics.hasMissingGaps, true);
  // Ensure no fake fund batch was invented for the missing transaction
  assert.equal(res.batches.length, 1);
  assert.equal(res.unresolvedSummary.possibleMissingGapCount, 1);
});

test('13. Phase 3: Duplicate imports detected & explained in reconciliation without falsely reporting missing credits', () => {
  const acc = makeAccount({ id: 'acc_dup', openingBalance: 20000 });
  const txs: Transaction[] = [
    makeTx({
      id: 'dup_1',
      accountId: 'acc_dup',
      date: '2026-10-02',
      beneficiary: 'Amazon',
      originalNarration: 'UPI/DR/AMAZON/REF9911',
      normalizedNarration: 'upi dr amazon ref9911',
      debit: 3000,
      balance: 17000,
      dedupeHash: 'same_hash_amazon',
      classification: 'actual_expense',
    }),
    makeTx({
      id: 'dup_2',
      accountId: 'acc_dup',
      date: '2026-10-02',
      beneficiary: 'Amazon',
      originalNarration: 'UPI/DR/AMAZON/REF9911',
      normalizedNarration: 'upi dr amazon ref9911',
      debit: 3000,
      balance: 17000,
      dedupeHash: 'same_hash_amazon',
      classification: 'actual_expense',
    }),
  ];

  const res = computeFundUtilization({
    accounts: [acc],
    transactions: txs,
    method: 'fifo',
    selectedAccountId: 'acc_dup',
  });

  const recon = res.reconciliation[0];
  assert.equal(recon.expectedClosingBalance, 14000);
  assert.equal(recon.actualStatementBalance, 17000);
  assert.equal(recon.statementDifference, 3000);
  assert.equal(recon.potentialDuplicates.length, 1);
  assert.equal(recon.possibleMissingTransactions.length, 0); // Not misattributed as missing credit
  assert.equal(recon.unresolvedAmount, 0); // Fully explained by the duplicate
  assert.equal(recon.isReconciled, false);
  assert.equal(res.metrics.hasDuplicates, true);
  assert.equal(res.unresolvedSummary.potentialDuplicateCount, 1);
});

test('14. Phase 3: Date range bounds, unallocated balances, and analytical view filters preserve full-ledger reconciliation', () => {
  const acc = makeAccount({ id: 'acc_f', openingBalance: 25000 });
  const txs: Transaction[] = [
    // Pre-window transaction (folds into Old Funds when dateFrom = '2026-10-01')
    makeTx({ id: 'f_pre', accountId: 'acc_f', date: '2026-09-20', beneficiary: 'Old Bonus', credit: 15000, classification: 'actual_income', transactionType: 'NEFT' }),
    // Window transactions
    makeTx({ id: 'f_in', accountId: 'acc_f', date: '2026-10-02', beneficiary: 'Salary', credit: 60000, classification: 'actual_income', transactionType: 'NEFT' }),
    makeTx({ id: 'f_food', accountId: 'acc_f', date: '2026-10-05', beneficiary: 'Swiggy', debit: 8000, classification: 'actual_expense', categoryId: 'cat_food', transactionType: 'UPI' }),
    makeTx({ id: 'f_rent', accountId: 'acc_f', date: '2026-10-10', beneficiary: 'Landlord', debit: 22000, classification: 'actual_expense', categoryId: 'cat_rent_electricity', transactionType: 'IMPS' }),
    // Post-window transaction (excluded when dateTo = '2026-10-31')
    makeTx({ id: 'f_post', accountId: 'acc_f', date: '2026-11-05', beneficiary: 'Future Bill', debit: 5000, classification: 'actual_expense', transactionType: 'UPI' }),
  ];

  const analysis = computeFundUtilization({
    accounts: [acc],
    transactions: txs,
    method: 'fifo',
    selectedAccountId: 'acc_f',
    dateFrom: '2026-10-01',
    dateTo: '2026-10-31',
  });

  // Pre-window 25k + 15k = 40k Old Funds; Window +60k - 30k = 70k remaining (10k Old + 60k New); Future Nov tx excluded
  assert.equal(analysis.metrics.previouslyAvailableFunds, 40000);
  assert.equal(analysis.metrics.newFundsReceived, 60000);
  assert.equal(analysis.metrics.oldFundsRemaining, 10000);
  assert.equal(analysis.metrics.newFundsRemaining, 60000);
  assert.equal(analysis.metrics.totalUnallocatedFunds, 70000);
  assert.equal(analysis.metrics.isFullyReconciled, true);

  // Apply analytical view filters (Transaction Type = UPI, Category = cat_food)
  const filtered = applyFundFlowViewFilters(analysis, {
    transactionType: 'UPI',
    categoryId: 'cat_food',
  });
  assert.equal(filtered.isFiltered, true);
  assert.equal(filtered.matchingOutflowCount, 1);
  assert.equal(filtered.matchingOutflowAmount, 8000);
  assert.equal(filtered.matchingFromOldFunds, 8000);
  // Underlying ledger reconciliation remains exact and untouched
  assert.equal(analysis.metrics.totalUnallocatedFunds, 70000);
});

console.log(`\nAll ${passed} Old vs New Fund Utilization tests passed!`);
