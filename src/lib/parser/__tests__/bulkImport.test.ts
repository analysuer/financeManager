import assert from 'node:assert/strict';
import type { BankAccount, ParsedRowPreview, Transaction } from '../../../types/finance';
import {
  analyzeBulkDuplicates,
  buildAutoNewAccountGroupKey,
  extractStatementMetadataFromLines,
  matchDetectedAccount,
  type BulkDuplicateCandidate,
} from '../bulkImportCore';

let passed = 0;
function test(name: string, fn: () => void) {
  fn();
  passed++;
  console.log(`  PASS: ${name}`);
}

function makePreviewRow(partial: Partial<ParsedRowPreview>): ParsedRowPreview {
  return {
    tempId: partial.tempId || `row_${Math.random().toString(36).slice(2, 7)}`,
    date: partial.date || '2026-09-01',
    originalNarration: partial.originalNarration || 'UPI-Debit-Mayank',
    description: partial.description || 'UPI Debit Mayank',
    beneficiary: partial.beneficiary || 'Mayank',
    referenceNo: partial.referenceNo,
    debit: partial.debit ?? 0,
    credit: partial.credit ?? 0,
    balance: partial.balance,
    transactionType: partial.transactionType || 'UPI',
    dedupeHash: '',
    isDuplicate: false,
    selected: true,
    validationErrors: [],
    categoryConfidence: 'uncategorized',
  };
}

console.log('Running Bulk Multi-Bank Statement Import Tests...');

test('independently detects bank, masked account, holder name, period, and balances across banks', () => {
  const sbiMeta = extractStatementMetadataFromLines({
    fileName: 'statement_aug.pdf',
    fileFormat: 'pdf',
    lines: [
      'State Bank of India - Savings Account Statement',
      'Account Holder Name: Rajesh Sharma',
      'Account Number : 0000003847194821',
      'Statement Period: 01/08/2026 to 31/08/2026',
      'Opening Balance 1,25,000.00',
      'Closing Balance 98,450.50',
    ],
  });

  assert.equal(sbiMeta.detectedBank, 'SBI');
  assert.equal(sbiMeta.bankName, 'State Bank of India');
  assert.equal(sbiMeta.bankConfidence, 'high');
  assert.equal(sbiMeta.accountNumberMasked, 'XXXX4821');
  assert.equal(sbiMeta.accountLast4, '4821');
  assert.equal(sbiMeta.accountHolderName, 'Rajesh Sharma');
  assert.equal(sbiMeta.statementPeriodFrom, '2026-08-01');
  assert.equal(sbiMeta.statementPeriodTo, '2026-08-31');
  assert.equal(sbiMeta.openingBalance, 125000);
  assert.equal(sbiMeta.closingBalance, 98450.5);

  const sliceMeta = extractStatementMetadataFromLines({
    fileName: 'slice_sep_2026.pdf',
    fileFormat: 'pdf',
    lines: [
      'slice small finance bank',
      'Customer Name: Ananya Verma',
      'A/C No: XXXXXXXX7712',
      '01 Sep \'26 Interest Cr. for 31-Aug-2026 20260901133776201 ₹0.29 ₹2,009.12',
    ],
    parsedRows: [
      makePreviewRow({ date: '2026-09-01', credit: 0.29, balance: 2009.12 }),
      makePreviewRow({ date: '2026-09-30', debit: 500, balance: 1509.12 }),
    ],
  });

  assert.equal(sliceMeta.detectedBank, 'SLICE');
  assert.equal(sliceMeta.accountNumberMasked, 'XXXX7712');
  assert.equal(sliceMeta.accountHolderName, 'Ananya Verma');
  assert.equal(sliceMeta.statementPeriodFrom, '2026-09-01');
  assert.equal(sliceMeta.statementPeriodTo, '2026-09-30');
});

test('strictly preserves account separation when matching existing accounts', () => {
  const existingAccounts: BankAccount[] = [
    {
      id: 'acc_hdfc_1111',
      bankName: 'HDFC Bank',
      bankCode: 'HDFC',
      customName: 'HDFC Salary',
      accountNumberMasked: 'XXXX1111',
      accountType: 'savings',
      openingBalance: 0,
      color: '#004c8f',
      isDemo: false,
      createdAt: '2026-01-01T00:00:00Z',
    },
  ];

  // Same bank + same last4 -> matches existing account
  const matched = matchDetectedAccount(
    {
      detectedBank: 'HDFC',
      bankName: 'HDFC Bank',
      bankConfidence: 'high',
      accountNumberMasked: 'XXXX1111',
      accountLast4: '1111',
      fileFormat: 'pdf',
    },
    existingAccounts
  );
  assert.equal(matched.matchedAccountId, 'acc_hdfc_1111');
  assert.equal(matched.confidence, 'exact_last4');

  // Same bank + DIFFERENT last4 -> must NOT mix into acc_hdfc_1111!
  const separate = matchDetectedAccount(
    {
      detectedBank: 'HDFC',
      bankName: 'HDFC Bank',
      bankConfidence: 'high',
      accountNumberMasked: 'XXXX9999',
      accountLast4: '9999',
      fileFormat: 'pdf',
    },
    existingAccounts
  );
  assert.equal(separate.matchedAccountId, undefined);
  assert.equal(separate.suggestedMaskedNumber, 'XXXX9999');

  // Consecutive months of same new account share one logical group key
  const augKey = buildAutoNewAccountGroupKey('HDFC', 'XXXX9999', 'stmt_aug');
  const sepKey = buildAutoNewAccountGroupKey('HDFC', 'XXXX9999', 'stmt_sep');
  const otherKey = buildAutoNewAccountGroupKey('SBI', 'XXXX9999', 'stmt_sbi');
  assert.equal(augKey, sepKey);
  assert.notEqual(augKey, otherKey);
});

test('3-level duplicate detection distinguishes legitimate same-day payments, exact duplicates, and uncertain duplicates', () => {
  const existingDbTxs: Transaction[] = [
    {
      id: 'db_tx_1',
      accountId: 'acc_sbi',
      bankName: 'State Bank of India',
      date: '2026-09-01',
      originalNarration: 'UPI/DR/624454175813/Abhigyan Gupta',
      description: 'Abhigyan Gupta',
      normalizedNarration: 'upi dr 624454175813 abhigyan gupta',
      beneficiary: 'Abhigyan Gupta',
      referenceNo: '624454175813',
      debit: 2000,
      credit: 0,
      balance: 10000,
      transactionType: 'UPI',
      categoryConfidence: 'high',
      isInternalTransfer: false,
      dedupeHash: 'existing_hash_1',
      importBatchId: 'batch_old',
      sourceFileName: 'sbi_aug_sep.pdf',
      isDemo: false,
      createdAt: '2026-09-05T00:00:00Z',
    },
    {
      id: 'db_tx_2',
      accountId: 'acc_sbi',
      bankName: 'State Bank of India',
      date: '2026-09-02',
      originalNarration: 'POS PURCHASE GROCERY',
      description: 'Grocery',
      normalizedNarration: 'pos purchase grocery',
      beneficiary: 'Grocery',
      debit: 500,
      credit: 0,
      balance: 9500,
      transactionType: 'CARD',
      categoryConfidence: 'high',
      isInternalTransfer: false,
      dedupeHash: 'existing_hash_2',
      importBatchId: 'batch_old',
      sourceFileName: 'sbi_aug_sep.pdf',
      isDemo: false,
      createdAt: '2026-09-05T00:00:00Z',
    },
  ];

  const candidates: BulkDuplicateCandidate[] = [
    // 1. Exact duplicate against existing DB (same UTR + date + amount + account)
    {
      rowKey: 'c_db_exact',
      statementId: 'stmt_1',
      fileName: 'sbi_sep.pdf',
      targetAccountKey: 'acc_sbi',
      resolvedAccountId: 'acc_sbi',
      row: makePreviewRow({
        date: '2026-09-01',
        debit: 2000,
        referenceNo: '624454175813',
        originalNarration: 'UPI/DR/624454175813/Abhigyan Gupta',
        balance: 10000,
      }),
    },
    // 2. Legitimate separate payment on same day & same amount with DIFFERENT UTR -> NOT a duplicate!
    {
      rowKey: 'c_legit_diff_utr',
      statementId: 'stmt_1',
      fileName: 'sbi_sep.pdf',
      targetAccountKey: 'acc_sbi',
      resolvedAccountId: 'acc_sbi',
      row: makePreviewRow({
        date: '2026-09-01',
        debit: 2000,
        referenceNo: '999988887777',
        originalNarration: 'UPI/DR/999988887777/Abhigyan Gupta',
        balance: 8000,
      }),
    },
    // 3. Ambiguous match against DB (same account + date + amount, NO ref, different narration) -> UNCERTAIN (not auto-deleted!)
    {
      rowKey: 'c_db_uncertain',
      statementId: 'stmt_1',
      fileName: 'sbi_sep.pdf',
      targetAccountKey: 'acc_sbi',
      resolvedAccountId: 'acc_sbi',
      row: makePreviewRow({
        date: '2026-09-02',
        debit: 500,
        originalNarration: 'ATM / CARD RETAIL SHOP',
      }),
    },
    // 4. First occurrence of a new transaction in stmt_1
    {
      rowKey: 'c_batch_first',
      statementId: 'stmt_1',
      fileName: 'sbi_sep.pdf',
      targetAccountKey: 'acc_sbi',
      resolvedAccountId: 'acc_sbi',
      row: makePreviewRow({
        date: '2026-09-15',
        debit: 1400,
        referenceNo: '624540225534',
        originalNarration: 'UPI/DR/624540225534/Swiggy',
        balance: 6600,
      }),
    },
    // 5. Across-files exact duplicate in overlapping stmt_2 for the SAME account
    {
      rowKey: 'c_across_exact',
      statementId: 'stmt_2',
      fileName: 'sbi_sep_oct_overlap.pdf',
      targetAccountKey: 'acc_sbi',
      resolvedAccountId: 'acc_sbi',
      row: makePreviewRow({
        date: '2026-09-15',
        debit: 1400,
        referenceNo: '624540225534',
        originalNarration: 'UPI/DR/624540225534/Swiggy',
        balance: 6600,
      }),
    },
    // 6. Same date & amount on a DIFFERENT account (HDFC) -> NOT a duplicate!
    {
      rowKey: 'c_other_account',
      statementId: 'stmt_hdfc',
      fileName: 'hdfc_sep.csv',
      targetAccountKey: 'acc_hdfc',
      resolvedAccountId: 'acc_hdfc',
      row: makePreviewRow({
        date: '2026-09-15',
        debit: 1400,
        originalNarration: 'UPI Swiggy',
      }),
    },
  ];

  const assessments = analyzeBulkDuplicates(candidates, existingDbTxs);

  assert.equal(assessments.get('c_db_exact')?.duplicateStatus, 'exact');
  assert.equal(assessments.get('c_db_exact')?.duplicateScope, 'existing_db');

  assert.equal(assessments.get('c_legit_diff_utr')?.duplicateStatus, 'none');

  assert.equal(assessments.get('c_db_uncertain')?.duplicateStatus, 'uncertain');
  assert.equal(assessments.get('c_db_uncertain')?.duplicateScope, 'existing_db');

  assert.equal(assessments.get('c_batch_first')?.duplicateStatus, 'none');

  assert.equal(assessments.get('c_across_exact')?.duplicateStatus, 'exact');
  assert.equal(assessments.get('c_across_exact')?.duplicateScope, 'across_files');

  assert.equal(assessments.get('c_other_account')?.duplicateStatus, 'none');
});

console.log(`All ${passed} Bulk Multi-Bank Import tests passed!`);
