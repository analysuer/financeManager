import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';
import type { BankAccount, ExtractionDiagnostics, ParsedRowPreview, Transaction } from '../../../types/finance';
import {
  analyzeBulkDuplicates,
  buildAutoNewAccountGroupKey,
  extractStatementMetadataFromLines,
  matchDetectedAccount,
  runIsolatedBulkBatch,
  type BulkDuplicateCandidate,
} from '../bulkImportCore';
import {
  buildPreviewRowsFromTabularWithDiagnostics,
  inferColumnMapping,
  isNonTransactionRole,
  parseCsvText,
  parseExcelBuffer,
} from '../statementCore';

interface BulkTestCase {
  name: string;
  fn: () => Promise<void> | void;
}
const tests: BulkTestCase[] = [];
function test(name: string, fn: () => Promise<void> | void) {
  tests.push({ name, fn });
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

test('multi-file batch isolates corrupt/failing file without discarding valid CSV & Excel results and preserves per-file validation reports', async () => {
  const hdfcCsv = [
    'HDFC BANK STATEMENT,Account No: XXXX1122',
    'Opening Balance,50000.00',
    'Date,Narration,Chq./Ref.No.,Withdrawal Amt.,Deposit Amt.,Closing Balance',
    '01/10/2026,UPI/DR/627410011223/SWIGGY,627410011223,500.00,,49500.00',
    '02/10/2026,NEFT CR SALARY,NEFT20261002,,40000.00,89500.00',
    ',Available Balance,,,,89500.00',
  ].join('\n');

  const sbiSheet = [
    ['State Bank of India', '', '', '', '', ''],
    ['Account Number: 0000009988773344', '', '', '', '', ''],
    ['Txn Date', 'Description', 'Ref No.', 'Debit', 'Credit', 'Balance'],
    ['01/10/2026', 'Opening Balance', '', '', '', '12,000.00'],
    ['03/10/2026', 'TO TRANSFER UPI/627611223344/FUEL', '627611223344', '1,000.00', '', '11,000.00'],
    ['05/10/2026', 'BY TRANSFER INTEREST', 'INT001', '', '250.00', '11,250.00'],
  ];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(sbiSheet), 'SBI');
  const sbiXlsxBuffer = XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;

  interface SyntheticFileInput {
    id: string;
    fileName: string;
    kind: 'csv' | 'excel' | 'corrupt';
    csv?: string;
    xlsx?: ArrayBuffer;
  }
  interface SyntheticFileOutcome {
    id: string;
    fileName: string;
    status: 'parsed' | 'error';
    detectedBank?: string;
    rows: ParsedRowPreview[];
    diagnostics?: ExtractionDiagnostics;
    errorMessage?: string;
  }

  const batchInputs: SyntheticFileInput[] = [
    { id: 'f_hdfc', fileName: 'hdfc_oct.csv', kind: 'csv', csv: hdfcCsv },
    { id: 'f_corrupt', fileName: 'corrupt_broken.pdf', kind: 'corrupt' },
    { id: 'f_sbi', fileName: 'sbi_oct.xlsx', kind: 'excel', xlsx: sbiXlsxBuffer },
  ];

  const outcomes = await runIsolatedBulkBatch<SyntheticFileInput, SyntheticFileOutcome>(
    batchInputs,
    async (file) => {
      if (file.kind === 'corrupt') {
        throw new Error('Corrupt PDF header: unable to decode xref table');
      }
      if (file.kind === 'csv') {
        const tabular = parseCsvText(file.csv!);
        const preambleLines = tabular.rawMatrix
          .slice(0, tabular.headerRowIndex)
          .map((r) => r.join(' ').trim())
          .filter(Boolean);
        const meta = extractStatementMetadataFromLines({
          lines: preambleLines,
          fileName: file.fileName,
          fileFormat: 'csv',
        });
        const mapping = inferColumnMapping(tabular.headers, meta.detectedBank);
        const built = buildPreviewRowsFromTabularWithDiagnostics({
          rows: tabular.rows,
          mapping,
          accountId: 'acc_hdfc',
          existingHashes: new Set(),
          fileType: 'csv',
          bankPreset: meta.detectedBank,
          printedOpeningBalance: meta.openingBalance,
          printedClosingBalance: meta.closingBalance,
        });
        return {
          id: file.id,
          fileName: file.fileName,
          status: 'parsed',
          detectedBank: meta.detectedBank,
          rows: built.rows,
          diagnostics: built.diagnostics,
        };
      }
      const tabular = parseExcelBuffer(file.xlsx!);
      const preambleLines = tabular.rawMatrix
        .slice(0, tabular.headerRowIndex)
        .map((r) => r.join(' ').trim())
        .filter(Boolean);
      const meta = extractStatementMetadataFromLines({
        lines: preambleLines,
        fileName: file.fileName,
        fileFormat: 'xlsx',
      });
      const mapping = inferColumnMapping(tabular.headers, meta.detectedBank);
      const built = buildPreviewRowsFromTabularWithDiagnostics({
        rows: tabular.rows,
        mapping,
        accountId: 'acc_sbi',
        existingHashes: new Set(),
        fileType: 'xlsx',
        bankPreset: meta.detectedBank,
        printedOpeningBalance: meta.openingBalance,
        printedClosingBalance: meta.closingBalance,
      });
      return {
        id: file.id,
        fileName: file.fileName,
        status: 'parsed',
        detectedBank: meta.detectedBank,
        rows: built.rows,
        diagnostics: built.diagnostics,
      };
    },
    (file, err) => ({
      id: file.id,
      fileName: file.fileName,
      status: 'error',
      rows: [],
      errorMessage: err instanceof Error ? err.message : String(err),
    }),
    { concurrency: 2 }
  );

  // Order preserved & failure strictly isolated
  assert.equal(outcomes.length, 3);
  assert.equal(outcomes[0].status, 'parsed');
  assert.equal(outcomes[0].detectedBank, 'HDFC');
  assert.equal(outcomes[0].rows.filter((r) => !isNonTransactionRole(r.rowRole)).length, 2);
  assert.equal(outcomes[0].diagnostics?.balanceReconciliation.status, 'matched');
  assert.ok(
    (outcomes[0].diagnostics?.skippedRowDetails || []).some((s) => s.category === 'available_balance')
  );

  assert.equal(outcomes[1].status, 'error');
  assert.ok(outcomes[1].errorMessage?.includes('Corrupt PDF header'));
  assert.equal(outcomes[1].rows.length, 0);

  assert.equal(outcomes[2].status, 'parsed');
  assert.equal(outcomes[2].detectedBank, 'SBI');
  assert.equal(outcomes[2].rows.filter((r) => !isNonTransactionRole(r.rowRole)).length, 2);
  assert.equal(outcomes[2].diagnostics?.balanceReconciliation.status, 'matched');
});

test('never treats two legitimate same-date, same-amount transactions with distinct running balances and narrations as duplicates, while preserving original narrations & references', () => {
  const existingDbTxs: Transaction[] = [
    {
      id: 'db_legit_1',
      accountId: 'acc_hdfc',
      bankName: 'HDFC Bank',
      date: '2026-10-05',
      originalNarration: 'UPI/DR/MORNING COFFEE SHOP',
      description: 'Morning Coffee Shop',
      normalizedNarration: 'upi dr morning coffee shop',
      beneficiary: 'Morning Coffee Shop',
      debit: 250,
      credit: 0,
      balance: 19750,
      transactionType: 'UPI',
      categoryConfidence: 'high',
      isInternalTransfer: false,
      dedupeHash: 'hash_coffee_1',
      importBatchId: 'batch_prev',
      sourceFileName: 'hdfc_oct_part1.csv',
      isDemo: false,
      createdAt: '2026-10-06T00:00:00Z',
    },
  ];

  const candidates: BulkDuplicateCandidate[] = [
    // Legitimate second ₹250 transaction on SAME date with DIFFERENT narration & DIFFERENT running balance (no UTR)
    {
      rowKey: 'legit_second_same_day',
      statementId: 'stmt_oct_2',
      fileName: 'hdfc_oct_part2.csv',
      targetAccountKey: 'acc_hdfc',
      resolvedAccountId: 'acc_hdfc',
      row: makePreviewRow({
        date: '2026-10-05',
        debit: 250,
        originalNarration: 'UPI/DR/EVENING METRO RECHARGE',
        balance: 19500,
      }),
    },
    // Within-file repeated exact row with identical ref & narration -> within_file exact duplicate
    {
      rowKey: 'within_first',
      statementId: 'stmt_oct_2',
      fileName: 'hdfc_oct_part2.csv',
      targetAccountKey: 'acc_hdfc',
      resolvedAccountId: 'acc_hdfc',
      row: makePreviewRow({
        date: '2026-10-06',
        debit: 900,
        referenceNo: 'UTR627900112233',
        originalNarration: 'IMPS/DR/UTR627900112233/RENT WATER',
        balance: 18600,
      }),
    },
    {
      rowKey: 'within_repeat',
      statementId: 'stmt_oct_2',
      fileName: 'hdfc_oct_part2.csv',
      targetAccountKey: 'acc_hdfc',
      resolvedAccountId: 'acc_hdfc',
      row: makePreviewRow({
        date: '2026-10-06',
        debit: 900,
        referenceNo: 'UTR627900112233',
        originalNarration: 'IMPS/DR/UTR627900112233/RENT WATER',
        balance: 18600,
      }),
    },
    // Within-file two legitimate same-day, same-amount payments with distinct running balances -> NOT duplicate!
    {
      rowKey: 'within_legit_1',
      statementId: 'stmt_oct_2',
      fileName: 'hdfc_oct_part2.csv',
      targetAccountKey: 'acc_hdfc',
      resolvedAccountId: 'acc_hdfc',
      row: makePreviewRow({
        date: '2026-10-07',
        debit: 100,
        originalNarration: 'UPI BUS TICKET MORNING',
        balance: 18500,
      }),
    },
    {
      rowKey: 'within_legit_2',
      statementId: 'stmt_oct_2',
      fileName: 'hdfc_oct_part2.csv',
      targetAccountKey: 'acc_hdfc',
      resolvedAccountId: 'acc_hdfc',
      row: makePreviewRow({
        date: '2026-10-07',
        debit: 100,
        originalNarration: 'UPI BUS TICKET EVENING',
        balance: 18400,
      }),
    },
  ];

  const assessments = analyzeBulkDuplicates(candidates, existingDbTxs);

  assert.equal(assessments.get('legit_second_same_day')?.duplicateStatus, 'none');
  assert.equal(assessments.get('within_first')?.duplicateStatus, 'none');
  assert.equal(assessments.get('within_repeat')?.duplicateStatus, 'exact');
  assert.equal(assessments.get('within_repeat')?.duplicateScope, 'within_file');
  assert.equal(assessments.get('within_legit_1')?.duplicateStatus, 'none');
  assert.equal(assessments.get('within_legit_2')?.duplicateStatus, 'none');

  // Verify original narrations and references were never mutated
  assert.equal(candidates[0].row.originalNarration, 'UPI/DR/EVENING METRO RECHARGE');
  assert.equal(candidates[1].row.referenceNo, 'UTR627900112233');
  assert.equal(candidates[1].row.originalNarration, 'IMPS/DR/UTR627900112233/RENT WATER');
});

async function run() {
  let passed = 0;
  let failed = 0;
  for (const tc of tests) {
    try {
      await tc.fn();
      passed++;
      console.log(`  PASS: ${tc.name}`);
    } catch (err) {
      failed++;
      console.error(`  FAIL: ${tc.name}`);
      console.error(err);
    }
  }
  console.log(`All ${passed}/${tests.length} Bulk Multi-Bank Import tests passed!`);
  if (failed > 0) process.exit(1);
}

run();

