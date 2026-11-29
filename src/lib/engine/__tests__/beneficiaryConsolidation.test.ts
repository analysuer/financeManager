import assert from 'node:assert/strict';
import type { BankAccount, ContactGroup, Entity, Transaction } from '../../../types/finance';
import {
  computeConsolidatedTopBeneficiaries,
  computeContactGroupMetrics,
  computeEntityMetrics,
  doesTransactionMatchEntity,
  extractAccountIdentifiersFromText,
  findDuplicateBeneficiarySuggestions,
  makeCanonicalPairKey,
  resolveTransactionEntity,
} from '../beneficiaryCore';

const accounts: BankAccount[] = [
  {
    id: 'acc_hdfc',
    bankName: 'HDFC Bank',
    bankCode: 'HDFC',
    customName: 'HDFC Salary',
    accountNumberMasked: 'XXXX1111',
    accountType: 'savings',
    openingBalance: 100000,
    color: '#004c8f',
    isDemo: false,
    createdAt: '2025-01-01T00:00:00Z',
  },
  {
    id: 'acc_sbi',
    bankName: 'State Bank of India',
    bankCode: 'SBI',
    customName: 'SBI Primary',
    accountNumberMasked: 'XXXX2222',
    accountType: 'savings',
    openingBalance: 50000,
    color: '#2563eb',
    isDemo: false,
    createdAt: '2025-01-01T00:00:00Z',
  },
  {
    id: 'acc_slice',
    bankName: 'Slice Small Finance Bank',
    bankCode: 'SLICE',
    customName: 'Slice Everyday',
    accountNumberMasked: 'XXXX3333',
    accountType: 'savings',
    openingBalance: 20000,
    color: '#7c3aed',
    isDemo: false,
    createdAt: '2025-01-01T00:00:00Z',
  },
];

let seq = 1;
function makeTx(partial: Partial<Transaction> & { beneficiary: string; originalNarration: string }): Transaction {
  return {
    id: `tx_${seq++}`,
    accountId: partial.accountId || 'acc_hdfc',
    bankName: partial.bankName || 'HDFC Bank',
    date: partial.date || '2025-06-15',
    originalNarration: partial.originalNarration,
    description: partial.description || partial.beneficiary,
    normalizedNarration: partial.originalNarration.toLowerCase(),
    beneficiary: partial.beneficiary,
    upiId: partial.upiId,
    referenceNo: partial.referenceNo,
    entityId: partial.entityId,
    debit: partial.debit ?? 0,
    credit: partial.credit ?? 0,
    transactionType: partial.transactionType || 'UPI',
    categoryConfidence: 'uncategorized',
    isInternalTransfer: false,
    dedupeHash: `hash_${seq}`,
    isDemo: false,
    createdAt: '2025-06-15T00:00:00Z',
  };
}

let passed = 0;
function test(name: string, fn: () => void) {
  fn();
  passed++;
  console.log(`  PASS: ${name}`);
}

console.log('Running Smart Beneficiary Consolidation & Contact Grouping Tests...');

test('Detects duplicate cluster for "mayank jain", "Mayank", and "Maya Nk"', () => {
  const txs: Transaction[] = [
    makeTx({
      accountId: 'acc_hdfc',
      bankName: 'HDFC Bank',
      beneficiary: 'mayank jain',
      originalNarration: 'UPI-mayank jain-mayank.j@okaxis-621111111111-Dinner',
      upiId: 'mayank.j@okaxis',
      debit: 1500,
    }),
    makeTx({
      accountId: 'acc_sbi',
      bankName: 'State Bank of India',
      beneficiary: 'Mayank',
      originalNarration: 'TO TRANSFER-UPI/DR/622222222222/Mayank/YBL/mayank@ybl/Cab',
      upiId: 'mayank@ybl',
      debit: 900,
    }),
    makeTx({
      accountId: 'acc_slice',
      bankName: 'Slice Small Finance Bank',
      beneficiary: 'Maya Nk',
      originalNarration: 'UPI-Debit-623333333333-Maya Nk-SBI',
      debit: 2100,
    }),
  ];

  const suggestions = findDuplicateBeneficiarySuggestions(txs, []);
  assert.equal(suggestions.length, 1, 'Expected 1 consolidated duplicate cluster for Mayank variants');
  const cluster = suggestions[0];
  const labels = cluster.items.map((i) => i.label).sort();
  assert.deepEqual(labels, ['Maya Nk', 'Mayank', 'mayank jain']);
  assert.equal(cluster.suggestedName, 'Mayank Jain');
  assert.equal(cluster.combinedPaid, 4500);
  assert.ok(cluster.confidenceScore >= 85);
});

test('Detects duplicate cluster for "kavya" and "kavykirar"', () => {
  const txs: Transaction[] = [
    makeTx({
      beneficiary: 'kavya',
      originalNarration: 'UPI/624444444444/kavya/kavya@okicici/Snacks',
      upiId: 'kavya@okicici',
      debit: 450,
    }),
    makeTx({
      beneficiary: 'kavykirar',
      originalNarration: 'UPI/625555555555/kavykirar/kavykirar@ybl/Coffee',
      upiId: 'kavykirar@ybl',
      debit: 320,
    }),
  ];

  const suggestions = findDuplicateBeneficiarySuggestions(txs, []);
  assert.equal(suggestions.length, 1, 'Expected 1 duplicate cluster for kavya & kavykirar');
  const labels = suggestions[0].items.map((i) => i.label).sort();
  assert.deepEqual(labels, ['kavya', 'kavykirar']);
  assert.ok(suggestions[0].confidenceScore >= 80);
});

test('Detects duplicates by shared UPI ID and shared beneficiary account number', () => {
  const txs: Transaction[] = [
    makeTx({
      beneficiary: 'Suresh',
      originalNarration: 'UPI/626666666666/Suresh/suresh.landlord@hdfcbank/Rent',
      upiId: 'suresh.landlord@hdfcbank',
      debit: 25000,
    }),
    makeTx({
      beneficiary: 'Flat Owner',
      originalNarration: 'UPI/627777777777/Flat Owner/suresh.landlord@hdfcbank/Maintenance',
      upiId: 'suresh.landlord@hdfcbank',
      debit: 3000,
    }),
    makeTx({
      beneficiary: 'Ramesh Traders',
      originalNarration: 'NEFT DR-Ramesh Traders-A/C 004123456789-Invoice 11',
      debit: 12000,
      transactionType: 'NEFT',
    }),
    makeTx({
      beneficiary: 'RT Hardware',
      originalNarration: 'IMPS-RT Hardware-A/C 004123456789-Supply',
      debit: 8000,
      transactionType: 'IMPS',
    }),
  ];

  const extracted = extractAccountIdentifiersFromText('NEFT DR-Ramesh Traders-A/C 004123456789-Invoice 11');
  assert.ok(extracted.includes('004123456789'));

  const suggestions = findDuplicateBeneficiarySuggestions(txs, []);
  assert.equal(suggestions.length, 2, 'Expected 2 high-confidence identifier clusters');
  assert.ok(suggestions.every((s) => s.confidenceScore >= 95));
});

test('Never suggests merging people with conflicting surnames (Rahul Sharma vs Rahul Verma)', () => {
  const txs: Transaction[] = [
    makeTx({
      beneficiary: 'Rahul Sharma',
      originalNarration: 'UPI/628888888888/Rahul Sharma/rahul.sharma@okaxis/Dinner',
      upiId: 'rahul.sharma@okaxis',
      debit: 1200,
    }),
    makeTx({
      beneficiary: 'Rahul Verma',
      originalNarration: 'UPI/629999999999/Rahul Verma/rahul.verma@ybl/Turf',
      upiId: 'rahul.verma@ybl',
      debit: 850,
    }),
  ];

  const suggestions = findDuplicateBeneficiarySuggestions(txs, []);
  assert.equal(suggestions.length, 0, 'Different surnames must never be suggested as duplicates');
});

test('Respects dismissed duplicate pairs cleanly', () => {
  const txs: Transaction[] = [
    makeTx({
      beneficiary: 'kavya',
      originalNarration: 'UPI/630000000001/kavya/kavya@okicici/Snacks',
      upiId: 'kavya@okicici',
      debit: 450,
    }),
    makeTx({
      beneficiary: 'kavykirar',
      originalNarration: 'UPI/630000000002/kavykirar/kavykirar@ybl/Coffee',
      upiId: 'kavykirar@ybl',
      debit: 320,
    }),
  ];

  const dismissed = new Set([makeCanonicalPairKey('unlinked:kavya', 'unlinked:kavykirar')]);
  const suggestions = findDuplicateBeneficiarySuggestions(txs, [], dismissed);
  assert.equal(suggestions.length, 0);
});

test('Boundary-safe alias matching prevents "ram" from matching "instagram"', () => {
  const ramEntity: Entity = {
    id: 'ent_ram',
    name: 'Ram',
    entityType: 'person',
    aliases: ['Ram'],
    upiIds: [],
    isDemo: false,
    createdAt: '2025-01-01T00:00:00Z',
  };

  const instaTx = makeTx({
    beneficiary: 'Instagram Ads',
    originalNarration: 'POS/INSTAGRAM ADS META/9911223344',
    debit: 1000,
  });
  const ramTx = makeTx({
    beneficiary: 'Ram',
    originalNarration: 'UPI/DR/9911223345/RAM/OKAXIS/ram@okaxis/Transfer',
    debit: 500,
  });

  assert.equal(doesTransactionMatchEntity(instaTx, ramEntity), false);
  assert.equal(doesTransactionMatchEntity(ramTx, ramEntity), true);
});

test('Consolidated Beneficiary Profile aggregates all banks, monthly & yearly trends, and Dashboard Top 10', () => {
  const mayankEntity: Entity = {
    id: 'ent_mayank',
    name: 'Mayank Jain',
    entityType: 'person',
    aliases: ['mayank jain', 'Mayank', 'Maya Nk'],
    upiIds: ['mayank.j@okaxis', 'mayank@ybl'],
    accountIdentifiers: ['009988776655'],
    groupId: 'grp_mayank_family',
    isDemo: false,
    createdAt: '2025-01-01T00:00:00Z',
  };

  const txs: Transaction[] = [
    makeTx({
      accountId: 'acc_hdfc',
      bankName: 'HDFC Bank',
      date: '2025-11-10',
      beneficiary: 'mayank jain',
      originalNarration: 'UPI-mayank jain-mayank.j@okaxis-1111',
      upiId: 'mayank.j@okaxis',
      debit: 4000,
    }),
    makeTx({
      accountId: 'acc_sbi',
      bankName: 'State Bank of India',
      date: '2025-12-12',
      beneficiary: 'Mayank',
      originalNarration: 'UPI/DR/2222/Mayank/mayank@ybl',
      upiId: 'mayank@ybl',
      debit: 2500,
    }),
    makeTx({
      accountId: 'acc_slice',
      bankName: 'Slice Small Finance Bank',
      date: '2026-01-05',
      beneficiary: 'Maya Nk',
      originalNarration: 'UPI-Debit-3333-Maya Nk-SBI',
      debit: 3500,
    }),
    makeTx({
      accountId: 'acc_hdfc',
      bankName: 'HDFC Bank',
      date: '2026-02-02',
      beneficiary: 'NEFT Return',
      originalNarration: 'NEFT CR-A/C 009988776655-Refund',
      credit: 1500,
      transactionType: 'NEFT',
    }),
  ];

  const metrics = computeEntityMetrics(mayankEntity, txs, accounts);
  assert.equal(metrics.transactionCount, 4);
  assert.equal(metrics.totalPaid, 10000);
  assert.equal(metrics.totalReceived, 1500);
  assert.equal(metrics.netFlow, -8500);
  assert.equal(metrics.bankBreakdown.length, 3);
  assert.equal(metrics.monthlyTrend.length, 4);
  assert.deepEqual(
    metrics.yearlyTrend.map((y) => ({ year: y.year, paid: y.paid, received: y.received })),
    [
      { year: '2025', paid: 6500, received: 0 },
      { year: '2026', paid: 3500, received: 1500 },
    ]
  );

  // Dashboard Top 10 consolidates all 3 raw aliases into ONE canonical entry
  const top = computeConsolidatedTopBeneficiaries(txs, [mayankEntity], {
    direction: 'debit',
    limit: 10,
  });
  assert.equal(top.length, 1);
  assert.equal(top[0].name, 'Mayank Jain');
  assert.equal(top[0].entityId, 'ent_mayank');
  assert.equal(top[0].paid, 10000);
  assert.equal(top[0].count, 3);

  // Resolution works even if tx.entityId is not yet persisted
  assert.equal(resolveTransactionEntity(txs[2], [mayankEntity])?.id, 'ent_mayank');
});

test('Family / Contact Group combines totals while preserving individual member breakdown', () => {
  const group: ContactGroup = {
    id: 'grp_mayank_family',
    name: 'Mayank Jain Family',
    groupType: 'family',
    isDemo: false,
    createdAt: '2025-01-01T00:00:00Z',
  };

  const members: Entity[] = [
    {
      id: 'ent_mayank',
      name: 'Mayank Jain',
      entityType: 'person',
      aliases: ['mayank jain', 'Mayank', 'Maya Nk'],
      upiIds: ['mayank@ybl'],
      groupId: group.id,
      isDemo: false,
      createdAt: '2025-01-01T00:00:00Z',
    },
    {
      id: 'ent_father',
      name: "Mayank's Father",
      entityType: 'person',
      aliases: ['Rajesh Jain'],
      upiIds: ['rajesh.jain@oksbi'],
      groupId: group.id,
      isDemo: false,
      createdAt: '2025-01-01T00:00:00Z',
    },
    {
      id: 'ent_mother',
      name: "Mayank's Mother",
      entityType: 'person',
      aliases: ['Sunita Jain'],
      upiIds: ['sunita.jain@okhdfcbank'],
      groupId: group.id,
      isDemo: false,
      createdAt: '2025-01-01T00:00:00Z',
    },
  ];

  const txs: Transaction[] = [
    makeTx({
      accountId: 'acc_hdfc',
      bankName: 'HDFC Bank',
      date: '2026-01-10',
      beneficiary: 'Maya Nk',
      originalNarration: 'UPI-Maya Nk-mayank@ybl',
      upiId: 'mayank@ybl',
      debit: 5000,
    }),
    makeTx({
      accountId: 'acc_sbi',
      bankName: 'State Bank of India',
      date: '2026-01-12',
      beneficiary: 'Rajesh Jain',
      originalNarration: 'UPI-Rajesh Jain-rajesh.jain@oksbi',
      upiId: 'rajesh.jain@oksbi',
      debit: 15000,
    }),
    makeTx({
      accountId: 'acc_slice',
      bankName: 'Slice Small Finance Bank',
      date: '2026-02-05',
      beneficiary: 'Sunita Jain',
      originalNarration: 'UPI-Sunita Jain-sunita.jain@okhdfcbank',
      upiId: 'sunita.jain@okhdfcbank',
      debit: 3000,
    }),
    makeTx({
      accountId: 'acc_hdfc',
      bankName: 'HDFC Bank',
      date: '2026-02-10',
      beneficiary: 'Rajesh Jain',
      originalNarration: 'UPI-CR-Rajesh Jain-rajesh.jain@oksbi',
      upiId: 'rajesh.jain@oksbi',
      credit: 4000,
    }),
  ];

  const groupMetrics = computeContactGroupMetrics(group, members, txs, accounts);
  assert.equal(groupMetrics.totalPaid, 23000);
  assert.equal(groupMetrics.totalReceived, 4000);
  assert.equal(groupMetrics.netFlow, -19000);
  assert.equal(groupMetrics.transactionCount, 4);
  assert.equal(groupMetrics.memberBreakdown.length, 3);

  const fatherRow = groupMetrics.memberBreakdown.find((m) => m.entity.id === 'ent_father');
  const mayankRow = groupMetrics.memberBreakdown.find((m) => m.entity.id === 'ent_mayank');
  const motherRow = groupMetrics.memberBreakdown.find((m) => m.entity.id === 'ent_mother');

  assert.equal(fatherRow?.totalPaid, 15000);
  assert.equal(fatherRow?.totalReceived, 4000);
  assert.equal(mayankRow?.totalPaid, 5000);
  assert.equal(motherRow?.totalPaid, 3000);
});

console.log(`\nAll ${passed}/${passed} Smart Beneficiary Consolidation tests passed.`);
