import assert from 'node:assert/strict';
import type { BankAccount, Transaction } from '../../../types/finance';
import { computeFundUtilization } from '../fundUtilizationEngine';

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

console.log(`\nAll ${passed} Old vs New Fund Utilization tests passed!`);
