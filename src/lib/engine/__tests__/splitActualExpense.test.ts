import assert from 'node:assert/strict';
import type { Entity, Transaction } from '../../../types/finance';
import { computeSplitActualExpenseRankings } from '../expenseBreakdownEngine';

function makeTx(partial: Partial<Transaction>): Transaction {
  return {
    id: partial.id || `tx_${Math.random().toString(36).slice(2, 8)}`,
    accountId: partial.accountId || 'acc_hdfc',
    bankName: partial.bankName || 'HDFC Bank',
    date: partial.date || '2026-08-15',
    originalNarration: partial.originalNarration || 'UPI/TEST',
    description: partial.description || 'Test payment',
    normalizedNarration: partial.normalizedNarration || 'upi test',
    beneficiary: partial.beneficiary || 'Unknown',
    upiId: partial.upiId,
    referenceNo: partial.referenceNo,
    debit: partial.debit ?? 0,
    credit: partial.credit ?? 0,
    transactionType: partial.transactionType || 'UPI',
    categoryConfidence: 'high',
    classification: partial.classification ?? 'actual_expense',
    classificationStatus: partial.classificationStatus ?? 'manual',
    isInternalTransfer: partial.isInternalTransfer ?? false,
    dedupeHash: partial.dedupeHash || 'hash',
    importBatchId: 'batch_1',
    isDemo: false,
    createdAt: '2026-08-15T10:00:00Z',
    entityId: partial.entityId,
  };
}

let passed = 0;
function test(name: string, fn: () => void) {
  fn();
  passed++;
  console.log(`  PASS: ${name}`);
}

console.log('Running Split Top 10 Merchants vs Persons Actual Expense Tests...');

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
  {
    id: 'ent_landlord',
    name: 'Suresh Verma',
    entityType: 'person',
    aliases: ['Suresh Verma', 'Suresh House Rent'],
    upiIds: ['suresh@oksbi'],
    isDemo: false,
    createdAt: '2026-01-01T00:00:00Z',
  },
  {
    id: 'ent_amazon',
    name: 'Amazon',
    entityType: 'merchant',
    aliases: ['Amazon Pay', 'AMZN'],
    upiIds: ['amazonpay@apl'],
    isDemo: false,
    createdAt: '2026-01-01T00:00:00Z',
  },
  {
    id: 'ent_bescom',
    name: 'BESCOM Electricity',
    entityType: 'institution',
    aliases: ['BESCOM'],
    upiIds: [],
    isDemo: false,
    createdAt: '2026-01-01T00:00:00Z',
  },
];

test('separates Merchants and Persons strictly into two charts and consolidates aliases', () => {
  const txs: Transaction[] = [
    // Merchants
    makeTx({ id: 'm1', date: '2026-08-05', beneficiary: 'Amazon Pay', debit: 4500, entityId: 'ent_amazon' }),
    makeTx({ id: 'm2', date: '2026-09-10', beneficiary: 'AMZN', debit: 2500, entityId: 'ent_amazon' }),
    makeTx({ id: 'm3', date: '2026-08-12', beneficiary: 'Swiggy', debit: 1800 }),
    makeTx({ id: 'm4', date: '2026-08-20', beneficiary: 'BESCOM', debit: 3200, entityId: 'ent_bescom' }),
    // Persons (Mayank Jain across 3 aliases + Suresh Verma)
    makeTx({ id: 'p1', date: '2026-08-02', beneficiary: 'mayank jain', debit: 1200 }),
    makeTx({ id: 'p2', date: '2026-08-18', beneficiary: 'Mayank', debit: 800 }),
    makeTx({ id: 'p3', date: '2026-09-04', beneficiary: 'Maya Nk', debit: 500 }),
    makeTx({ id: 'p4', date: '2026-08-01', beneficiary: 'Suresh Verma', debit: 18000, entityId: 'ent_landlord' }),
  ];

  const res = computeSplitActualExpenseRankings(txs, entities);

  assert.deepEqual(
    res.topMerchants.map((m) => [m.name, m.amount, m.count]),
    [
      ['Amazon', 7000, 2],
      ['BESCOM Electricity', 3200, 1],
      ['Swiggy', 1800, 1],
    ]
  );

  assert.deepEqual(
    res.topPersons.map((p) => [p.name, p.amount, p.count]),
    [
      ['Suresh Verma', 18000, 1],
      ['Mayank Jain', 2500, 3],
    ]
  );
});

test('does NOT classify a person as a merchant even when narration contains business keywords', () => {
  const txs: Transaction[] = [
    makeTx({
      id: 'p_narration_trap',
      beneficiary: 'Ramesh Kumar',
      originalNarration: 'UPI/DR/62445512/Ramesh Kumar/electricity store mart shop telecom bill',
      debit: 3500,
    }),
  ];

  const res = computeSplitActualExpenseRankings(txs, entities);
  assert.equal(res.topMerchants.length, 0);
  assert.equal(res.topPersons.length, 1);
  assert.equal(res.topPersons[0].name, 'Ramesh Kumar');
  assert.equal(res.topPersons[0].amount, 3500);
});

test('respects manual directory entityType override (Person <-> Merchant correction)', () => {
  const overriddenEntities: Entity[] = [
    ...entities,
    {
      id: 'ent_ravi_store',
      name: 'Ravi Electricals',
      entityType: 'person', // User manually corrected to person
      aliases: ['Ravi Electricals'],
      upiIds: [],
      isDemo: false,
      createdAt: '2026-01-01T00:00:00Z',
    },
  ];
  const txs: Transaction[] = [
    makeTx({
      id: 'override_1',
      beneficiary: 'Ravi Electricals',
      entityId: 'ent_ravi_store',
      debit: 2200,
    }),
  ];

  const res = computeSplitActualExpenseRankings(txs, overriddenEntities);
  assert.equal(res.topMerchants.length, 0);
  assert.equal(res.topPersons.length, 1);
  assert.equal(res.topPersons[0].name, 'Ravi Electricals');
});

test('strictly excludes internal transfers, loans lent, loan repayments, investments, and unclassified entries', () => {
  const txs: Transaction[] = [
    makeTx({ id: 'ok', beneficiary: 'Zomato', debit: 950, classification: 'actual_expense' }),
    makeTx({ id: 'tr', beneficiary: 'Self SBI', debit: 50000, classification: 'internal_transfer', isInternalTransfer: true }),
    makeTx({ id: 'lent', beneficiary: 'Mayank Jain', debit: 100000, classification: 'money_lent', entityId: 'ent_mayank' }),
    makeTx({ id: 'repaid', beneficiary: 'Suresh Verma', debit: 25000, classification: 'loan_principal_repaid', entityId: 'ent_landlord' }),
    makeTx({ id: 'inv', beneficiary: 'Zerodha', debit: 40000, classification: 'investment' }),
    makeTx({ id: 'uncls', beneficiary: 'Unknown Friend', debit: 5000, classification: 'unclassified', classificationStatus: 'review' }),
  ];

  const res = computeSplitActualExpenseRankings(txs, entities);
  assert.equal(res.topMerchants.length, 1);
  assert.equal(res.topMerchants[0].name, 'Zomato');
  assert.equal(res.topMerchants[0].amount, 950);
  assert.equal(res.topPersons.length, 0);
});

test('supports date range, bank filter, and monthly/yearly comparison buckets', () => {
  const txs: Transaction[] = [
    makeTx({ id: 'b1', bankName: 'HDFC Bank', date: '2025-11-10', beneficiary: 'Amazon Pay', entityId: 'ent_amazon', debit: 1000 }),
    makeTx({ id: 'b2', bankName: 'HDFC Bank', date: '2026-08-10', beneficiary: 'Amazon Pay', entityId: 'ent_amazon', debit: 3000 }),
    makeTx({ id: 'b3', bankName: 'SBI', date: '2026-08-12', beneficiary: 'Swiggy', debit: 1500 }),
  ];

  const hdfcOnly = computeSplitActualExpenseRankings(txs, entities, { bankName: 'HDFC Bank' });
  assert.equal(hdfcOnly.topMerchants.length, 1);
  assert.equal(hdfcOnly.topMerchants[0].amount, 4000);
  assert.deepEqual(hdfcOnly.topMerchants[0].yearlyTotals, { '2025': 1000, '2026': 3000 });
  assert.deepEqual(hdfcOnly.allMerchantPeriods.months, ['2025-11', '2026-08']);

  const range2026 = computeSplitActualExpenseRankings(txs, entities, {
    dateFrom: '2026-01-01',
    dateTo: '2026-12-31',
  });
  assert.equal(range2026.topMerchants.length, 2);
  assert.equal(range2026.topMerchants[0].amount, 3000);
});

console.log(`All ${passed} Split Actual Expense tests passed!`);
