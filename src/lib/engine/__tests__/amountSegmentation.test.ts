import assert from 'node:assert/strict';
import type { AmountRangeDefinition, Transaction } from '../../../types/finance';
import {
  autoFixRangeGaps,
  classifyTransactionAmountRange,
  computeAmountSegmentationAnalytics,
  createDefaultAmountRanges,
  formatRangeBounds,
  getTransactionAbsoluteAmount,
  matchAmountToRange,
  validateAmountRanges,
} from '../amountSegmentationEngine';
import { formatCompactCurrencyAmount, formatCurrencyAmount } from '../../utils';

function makeTx(partial: Partial<Transaction> & { id: string }): Transaction {
  return {
    accountId: 'acc_1',
    bankName: 'HDFC Bank',
    date: '2026-09-10',
    originalNarration: 'UPI/TEST',
    description: 'Test Tx',
    normalizedNarration: 'upi test',
    beneficiary: 'Test User',
    debit: 0,
    credit: 0,
    transactionType: 'UPI',
    classification: 'actual_expense',
    classificationStatus: 'manual',
    categoryConfidence: 'manual',
    isInternalTransfer: false,
    dedupeHash: `hash_${partial.id}`,
    isDemo: false,
    createdAt: '2026-09-10T00:00:00Z',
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

console.log('Running Amount-Based Transaction Segmentation tests...');

test('1. Default ranges classify absolute transaction amounts without mutating original amounts', () => {
  const ranges = createDefaultAmountRanges('INR');
  const smallDebit = makeTx({ id: 't1', debit: 450, credit: 0 });
  const mediumCredit = makeTx({ id: 't2', debit: 0, credit: 5000, classification: 'actual_income' });
  const largeDebit = makeTx({ id: 't3', debit: 25000, credit: 0 });
  const veryLargeCredit = makeTx({ id: 't4', debit: 0, credit: 150000, classification: 'capital_introduced' });
  const fractionalBoundary = makeTx({ id: 't5', debit: 1000.5, credit: 0 });
  const subOneInterest = makeTx({ id: 't6', debit: 0, credit: 0.29, classification: 'actual_income' });

  assert.equal(getTransactionAbsoluteAmount(smallDebit), 450);
  assert.equal(classifyTransactionAmountRange(smallDebit, ranges)?.id, 'range_small');
  assert.equal(classifyTransactionAmountRange(mediumCredit, ranges)?.id, 'range_medium');
  assert.equal(classifyTransactionAmountRange(largeDebit, ranges)?.id, 'range_large');
  assert.equal(classifyTransactionAmountRange(veryLargeCredit, ranges)?.id, 'range_very_large');
  // Fractional rupee between 1000 and 1001 maps seamlessly to contiguous lower tier
  assert.equal(classifyTransactionAmountRange(fractionalBoundary, ranges)?.id, 'range_small');
  // Below min=1 resolves honestly to null (Outside Ranges)
  assert.equal(classifyTransactionAmountRange(subOneInterest, ranges), null);

  // Original amounts must remain untouched
  assert.equal(smallDebit.debit, 450);
  assert.equal(mediumCredit.credit, 5000);
  assert.equal(veryLargeCredit.credit, 150000);
});

test('2. Unlimited custom ranges & instant recalculation when thresholds change', () => {
  const customRanges: AmountRangeDefinition[] = [
    { id: 'r1', name: 'Micro', minAmount: 0, maxAmount: 100, color: '#111' },
    { id: 'r2', name: 'Daily', minAmount: 101, maxAmount: 500, color: '#222' },
    { id: 'r3', name: 'Weekly', minAmount: 501, maxAmount: 2500, color: '#333' },
    { id: 'r4', name: 'Monthly', minAmount: 2501, maxAmount: 25000, color: '#444' },
    { id: 'r5', name: 'Major', minAmount: 25001, maxAmount: 100000, color: '#555' },
    { id: 'r6', name: 'Whale', minAmount: 100001, maxAmount: null, color: '#666' },
  ];

  const tx = makeTx({ id: 't_dyn', debit: 300 });
  assert.equal(classifyTransactionAmountRange(tx, customRanges)?.name, 'Daily');

  // User tightens "Daily" max to 250 and "Weekly" min to 251 -> recalculates automatically
  const updatedRanges = customRanges.map((r) =>
    r.id === 'r2' ? { ...r, maxAmount: 250 } : r.id === 'r3' ? { ...r, minAmount: 251 } : r
  );
  assert.equal(classifyTransactionAmountRange(tx, updatedRanges)?.name, 'Weekly');
  assert.equal(matchAmountToRange(5000000, updatedRanges)?.name, 'Whale');
});

test('3. Validation blocks overlapping ranges, inverted bounds, and multiple unlimited ranges', () => {
  const overlapping: AmountRangeDefinition[] = [
    { id: 'a', name: 'Small', minAmount: 1, maxAmount: 1500, color: '#111' },
    { id: 'b', name: 'Medium', minAmount: 1000, maxAmount: 10000, color: '#222' },
  ];
  const resOverlap = validateAmountRanges(overlapping);
  assert.equal(resOverlap.isValid, false);
  assert.ok(resOverlap.errors.some((e) => e.code === 'overlap'));

  const inverted: AmountRangeDefinition[] = [
    { id: 'a', name: 'Broken', minAmount: 5000, maxAmount: 1000, color: '#111' },
  ];
  const resInverted = validateAmountRanges(inverted);
  assert.equal(resInverted.isValid, false);
  assert.ok(resInverted.errors.some((e) => e.code === 'max_below_min'));

  const doubleUnlimited: AmountRangeDefinition[] = [
    { id: 'a', name: 'High', minAmount: 1000, maxAmount: null, color: '#111' },
    { id: 'b', name: 'Very High', minAmount: 5000, maxAmount: null, color: '#222' },
  ];
  const resDouble = validateAmountRanges(doubleUnlimited);
  assert.equal(resDouble.isValid, false);
  assert.ok(resDouble.errors.some((e) => e.code === 'multiple_unlimited'));
});

test('4. Validation detects coverage gaps and autoFixRangeGaps closes them cleanly', () => {
  const withGap: AmountRangeDefinition[] = [
    { id: 'a', name: 'Small', minAmount: 1, maxAmount: 1000, color: '#111' },
    { id: 'b', name: 'Large', minAmount: 5000, maxAmount: null, color: '#222' },
  ];
  const res = validateAmountRanges(withGap);
  assert.equal(res.isValid, true); // Warnings are non-blocking
  assert.ok(res.warnings.some((w) => w.code === 'gap'));
  assert.equal(matchAmountToRange(2500, withGap), null); // Falls in gap

  const fixed = autoFixRangeGaps(withGap);
  const resAfter = validateAmountRanges(fixed);
  assert.equal(resAfter.warnings.filter((w) => w.code === 'gap').length, 0);
  assert.equal(fixed[0].maxAmount, 4999);
  assert.equal(matchAmountToRange(2500, fixed)?.id, 'a');
});

test('5. Analytics strictly separates Debits and Credits, plus accurate Bank-wise & Monthly breakdowns', () => {
  const ranges: AmountRangeDefinition[] = [
    { id: 'small', name: 'Small', minAmount: 1, maxAmount: 1000, color: '#0ea5e9' },
    { id: 'medium', name: 'Medium', minAmount: 1001, maxAmount: 10000, color: '#6366f1' },
    { id: 'large', name: 'Large', minAmount: 10001, maxAmount: null, color: '#e11d48' },
  ];

  const txs: Transaction[] = [
    makeTx({ id: '1', bankName: 'HDFC Bank', date: '2026-08-05', debit: 500, credit: 0 }),
    makeTx({ id: '2', bankName: 'HDFC Bank', date: '2026-08-12', debit: 0, credit: 800 }),
    makeTx({ id: '3', bankName: 'Slice Bank', date: '2026-08-20', debit: 4000, credit: 0 }),
    makeTx({ id: '4', bankName: 'Slice Bank', date: '2026-09-02', debit: 6000, credit: 0 }),
    makeTx({ id: '5', bankName: 'SBI', date: '2026-09-10', debit: 0, credit: 50000 }),
    makeTx({
      id: '6',
      bankName: 'HDFC Bank',
      date: '2026-09-15',
      debit: 20000,
      credit: 0,
      isInternalTransfer: true,
      classification: 'internal_transfer',
    }),
  ];

  // Default excludes internal transfers
  const result = computeAmountSegmentationAnalytics(txs, ranges, {
    includeInternalTransfers: false,
    currencyCode: 'INR',
  });

  assert.equal(result.totalTransactions, 5);
  assert.equal(result.totalDebitCount, 3);
  assert.equal(result.totalDebitAmount, 10500);
  assert.equal(result.totalCreditCount, 2);
  assert.equal(result.totalCreditAmount, 50800);

  const smallBucket = result.buckets.find((b) => b.rangeId === 'small')!;
  assert.equal(smallBucket.totalCount, 2);
  assert.equal(smallBucket.debitCount, 1);
  assert.equal(smallBucket.debitTotal, 500);
  assert.equal(smallBucket.debitAverage, 500);
  assert.equal(smallBucket.creditCount, 1);
  assert.equal(smallBucket.creditTotal, 800);
  assert.equal(smallBucket.creditAverage, 800);

  const mediumBucket = result.buckets.find((b) => b.rangeId === 'medium')!;
  assert.equal(mediumBucket.debitCount, 2);
  assert.equal(mediumBucket.debitTotal, 10000);
  assert.equal(mediumBucket.debitAverage, 5000);
  assert.equal(mediumBucket.creditCount, 0);
  assert.equal(mediumBucket.creditTotal, 0);

  // Bank-wise check
  const sliceRow = result.bankBreakdown.find((b) => b.bankName === 'Slice Bank')!;
  assert.equal(sliceRow.totalDebit, 10000);
  assert.equal(sliceRow.totalCredit, 0);
  assert.equal(sliceRow.byRange['medium'].debitCount, 2);

  // Monthly check
  assert.equal(result.monthlyBreakdown.length, 2);
  assert.equal(result.monthlyBreakdown[0].month, '2026-08');
  assert.equal(result.monthlyBreakdown[0].byRange['small'].debitTotal, 500);
  assert.equal(result.monthlyBreakdown[0].byRange['small'].creditTotal, 800);
  assert.equal(result.monthlyBreakdown[1].month, '2026-09');
  assert.equal(result.monthlyBreakdown[1].byRange['large'].creditTotal, 50000);

  // Include internal transfers check
  const withTransfers = computeAmountSegmentationAnalytics(txs, ranges, {
    includeInternalTransfers: true,
    currencyCode: 'INR',
  });
  assert.equal(withTransfers.totalTransactions, 6);
  assert.equal(withTransfers.buckets.find((b) => b.rangeId === 'large')!.debitTotal, 20000);
});

test('6. Multi-currency formatting supports INR and future currencies cleanly', () => {
  const range: AmountRangeDefinition = {
    id: 'r1',
    name: 'Medium',
    minAmount: 1001,
    maxAmount: 10000,
    color: '#6366f1',
  };
  assert.ok(formatRangeBounds(range, 'INR').includes('₹'));
  assert.ok(formatRangeBounds(range, 'USD').includes('$'));
  assert.ok(formatRangeBounds({ minAmount: 50001, maxAmount: null }, 'EUR').includes('onwards'));
  assert.ok(formatCurrencyAmount(125000, 'INR', false).includes('1,25,000'));
  assert.equal(formatCompactCurrencyAmount(150000, 'INR'), '₹1.50L');
  assert.equal(formatCompactCurrencyAmount(1500000, 'USD'), '$1.50M');
});

test('Category-wise amount distribution works independently of financial classification', () => {
  const ranges = createDefaultAmountRanges('INR');
  const txs: Transaction[] = [
    makeTx({
      id: 'c1',
      debit: 500,
      categoryId: 'cat_food',
      classification: 'actual_expense',
    }),
    makeTx({
      id: 'c2',
      debit: 25000,
      categoryId: 'cat_lending',
      classification: 'money_lent', // Non-expense classification still segmented purely by amount!
    }),
    makeTx({
      id: 'c3',
      credit: 75000,
      categoryId: 'cat_lending',
      classification: 'loan_principal_recovered',
    }),
  ];

  const result = computeAmountSegmentationAnalytics(txs, ranges, {
    currencyCode: 'INR',
    categories: [
      { id: 'cat_food', name: 'Food', subcategories: [], type: 'expense', color: '#f97316', isDefault: true },
      { id: 'cat_lending', name: 'Lending', subcategories: [], type: 'both', color: '#8b5cf6', isDefault: true },
    ],
  });

  assert.equal(result.categoryBreakdown.length, 2);
  const lendingCat = result.categoryBreakdown.find((c) => c.categoryId === 'cat_lending');
  const foodCat = result.categoryBreakdown.find((c) => c.categoryId === 'cat_food');
  assert.ok(lendingCat && foodCat);
  assert.equal(lendingCat.categoryName, 'Lending');
  assert.equal(lendingCat.totalCount, 2);
  assert.equal(lendingCat.byRange['range_large']?.debitTotal, 25000);
  assert.equal(lendingCat.byRange['range_very_large']?.creditTotal, 75000);
  assert.equal(foodCat.byRange['range_small']?.debitTotal, 500);
});

console.log(`\nAll ${passed} amount segmentation tests passed!`);
