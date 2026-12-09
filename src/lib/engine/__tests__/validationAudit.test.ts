import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';
import type {
  BankAccount,
  CategorizationRule,
  Category,
  Entity,
  ImportBatch,
  LoanRecord,
  LoanRepayment,
  Transaction,
} from '../../../types/finance';
import { computeAccountBalanceReconciliation } from '../accountingEngine';
import {
  classifyAndCategorizeTransaction,
  computeSafeRuleApplicationPatches,
} from '../categorizationEngine';
import {
  computeFullSystemAccuracyAudit,
  validateParsedStatementPreview,
} from '../validationAuditEngine';
import {
  buildPreviewRowsFromTabularWithDiagnostics,
  inferColumnMapping,
  parseCsvText,
  parseExcelBuffer,
  parsePdfPositionedLines,
  type PdfPositionedItem,
  type PdfPositionedLine,
} from '../../parser/statementCore';

let passed = 0;

function test(name: string, fn: () => void) {
  try {
    fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    console.error(`  ✗ ${name}`);
    throw err;
  }
}

function makeAccount(
  id: string,
  bankName: string,
  openingBalance: number,
  customName = `${bankName} Savings`,
  accountNumberMasked = 'XXXX1234'
): BankAccount {
  return {
    id,
    bankName,
    bankCode: 'HDFC',
    customName,
    accountNumberMasked,
    accountType: 'savings',
    openingBalance,
    color: '#2563eb',
    isDemo: false,
    createdAt: '2026-01-01T00:00:00.000Z',
  };
}

function makeTx(
  overrides: Partial<Transaction> & { id: string; accountId: string; date: string }
): Transaction {
  return {
    bankName: 'HDFC Bank',
    originalNarration: overrides.originalNarration || 'UPI/DR/TEST/test@upi',
    description: overrides.description || 'Test Tx',
    normalizedNarration: (overrides.originalNarration || 'upi dr test').toLowerCase(),
    beneficiary: overrides.beneficiary || 'Test Beneficiary',
    debit: overrides.debit ?? 0,
    credit: overrides.credit ?? 0,
    transactionType: overrides.transactionType || 'UPI',
    categoryConfidence: overrides.categoryConfidence || 'uncategorized',
    isInternalTransfer: overrides.isInternalTransfer ?? false,
    dedupeHash: overrides.dedupeHash || `hash_${overrides.id}`,
    importBatchId: overrides.importBatchId || 'batch_1',
    isDemo: false,
    createdAt: overrides.createdAt || '2026-01-01T10:00:00.000Z',
    ...overrides,
  };
}

function makePdfLine(
  pageNum: number,
  y: number,
  cells: Array<{ x: number; str: string; width?: number }>
): PdfPositionedLine {
  const items: PdfPositionedItem[] = cells.map((c) => ({
    x: c.x,
    width: c.width ?? Math.max(12, c.str.length * 4.8),
    height: 9,
    str: c.str,
  }));
  const text = items.map((i) => i.str).join(' ').replace(/\s+/g, ' ').trim();
  return { pageNum, y, text, items };
}

console.log('Running Phase 6 Real-World Validation & Accuracy Audit Tests:\n');

// =========================================================================
// Test 1: Safe Rule Application NEVER Mutates Previously Confirmed Transactions
// =========================================================================
test('Bug #1 regression: computeSafeRuleApplicationPatches never overwrites manual or already-classified auto transactions', () => {
  const ruleReview: CategorizationRule = {
    id: 'rule_review_1',
    name: 'Generic Friend Transfer (Review)',
    matchField: 'beneficiary',
    matchType: 'contains',
    pattern: 'rahul',
    transactionDirection: 'debit',
    classification: 'money_lent',
    categoryId: 'cat_misc',
    confidence: 'review',
    isPersonRule: true,
    enabled: true,
    hitCount: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
  };

  const ruleHigh: CategorizationRule = {
    id: 'rule_high_1',
    name: 'Swiggy High Confidence',
    matchField: 'beneficiary',
    matchType: 'contains',
    pattern: 'swiggy',
    transactionDirection: 'debit',
    classification: 'actual_expense',
    categoryId: 'cat_food',
    confidence: 'high',
    isPersonRule: false,
    enabled: true,
    hitCount: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
  };

  const txs: Transaction[] = [
    // Already manually confirmed -> MUST NOT be touched
    makeTx({
      id: 'tx_manual',
      accountId: 'acc_1',
      date: '2026-06-01',
      debit: 5000,
      beneficiary: 'Rahul Sharma',
      classification: 'actual_expense',
      classificationStatus: 'manual',
      categoryId: 'cat_rent',
      categoryConfidence: 'manual',
    }),
    // Already auto-classified -> MUST NOT be downgraded to unclassified/review by review rule
    makeTx({
      id: 'tx_auto_confirmed',
      accountId: 'acc_1',
      date: '2026-06-02',
      debit: 2000,
      beneficiary: 'Rahul Electric Store',
      classification: 'actual_expense',
      classificationStatus: 'auto',
      categoryId: 'cat_utilities',
      categoryConfidence: 'high',
    }),
    // Genuinely unclassified -> SHOULD receive high-confidence auto classification
    makeTx({
      id: 'tx_unclassified',
      accountId: 'acc_1',
      date: '2026-06-03',
      debit: 420,
      beneficiary: 'Swiggy India',
      classification: 'unclassified',
      classificationStatus: 'review',
      categoryConfidence: 'uncategorized',
    }),
    // Genuinely unclassified peer -> SHOULD receive review suggestion
    makeTx({
      id: 'tx_peer_review',
      accountId: 'acc_1',
      date: '2026-06-04',
      debit: 10000,
      beneficiary: 'Rahul Verma',
      classification: 'unclassified',
      classificationStatus: 'review',
      categoryConfidence: 'uncategorized',
    }),
  ];

  const result = computeSafeRuleApplicationPatches(txs, [ruleReview, ruleHigh]);
  const patchedIds = new Set(result.patches.map((p) => p.txId));

  assert.equal(patchedIds.has('tx_manual'), false, 'Manual transaction must never be mutated');
  assert.equal(
    patchedIds.has('tx_auto_confirmed'),
    false,
    'Already-classified auto transaction must never be downgraded or overwritten'
  );
  assert.equal(patchedIds.has('tx_unclassified'), true, 'Unclassified Swiggy tx should update');
  assert.equal(patchedIds.has('tx_peer_review'), true, 'Unclassified peer tx should receive review suggestion');

  const swiggyPatch = result.patches.find((p) => p.txId === 'tx_unclassified')!.patch;
  assert.equal(swiggyPatch.classification, 'actual_expense');
  assert.equal(swiggyPatch.classificationStatus, 'auto');
  assert.equal(swiggyPatch.categoryId, 'cat_food');

  const peerPatch = result.patches.find((p) => p.txId === 'tx_peer_review')!.patch;
  assert.equal(peerPatch.classification, 'unclassified');
  assert.equal(peerPatch.classificationStatus, 'review');
  assert.equal(peerPatch.suggestedClassification, 'money_lent');
});

// =========================================================================
// Test 2: Descending-Order Multi-Same-Day Statement Reconciliation
// =========================================================================
test('Bug #2 regression: descending-order bank statement with multiple same-day transactions reconciles with zero false gaps', () => {
  const acc = makeAccount('acc_icici', 'ICICI Bank', 50000, 'ICICI Savings', 'XXXX9012');
  const sameTimestamp = '2026-06-15T12:00:00.000Z';

  // Stored in descending order (newest first on same day, identical createdAt — typical ICICI/Slice/HDFC export)
  // Chronological sequence on 2026-06-10:
  //   Opening: 50,000
  //   1) Credit +20,000 -> Bal 70,000
  //   2) Debit  -12,000 -> Bal 58,000
  //   3) Debit   -3,500 -> Bal 54,500 (true closing balance!)
  const txsDescending: Transaction[] = [
    makeTx({
      id: 'd_newest',
      accountId: 'acc_icici',
      date: '2026-06-10',
      debit: 3500,
      balance: 54500,
      beneficiary: 'Electricity Board',
      createdAt: sameTimestamp,
    }),
    makeTx({
      id: 'd_middle',
      accountId: 'acc_icici',
      date: '2026-06-10',
      debit: 12000,
      balance: 58000,
      beneficiary: 'Landlord Rent',
      createdAt: sameTimestamp,
    }),
    makeTx({
      id: 'd_oldest',
      accountId: 'acc_icici',
      date: '2026-06-10',
      credit: 20000,
      balance: 70000,
      beneficiary: 'Client Payout',
      createdAt: sameTimestamp,
    }),
  ];

  const recon = computeAccountBalanceReconciliation([acc], txsDescending);
  const res = recon.accounts[0];
  assert.equal(res.status, 'reconciled');
  assert.equal(res.expectedClosingBalance, 54500);
  assert.equal(res.actualStatementBalance, 54500);
  assert.equal(res.difference, 0);
  assert.equal(res.possibleMissingTransactions.length, 0);
  assert.equal(res.unresolvedAmount, 0);
});

// =========================================================================
// Test 3: Opening Balance Discrepancy Separated from Unresolved Variance
// =========================================================================
test('Bug #4 regression: opening balance discrepancy is reported separately and not double-counted in unresolvedAmount', () => {
  // User entered opening balance 0, but statement actually started at 50,000
  const acc = makeAccount('acc_open_gap', 'SBI Bank', 0, 'SBI Primary', 'XXXX4411');
  const txs: Transaction[] = [
    makeTx({
      id: 'og_1',
      accountId: 'acc_open_gap',
      date: '2026-07-01',
      credit: 10000,
      balance: 60000,
      beneficiary: 'Family Transfer',
    }),
    makeTx({
      id: 'og_2',
      accountId: 'acc_open_gap',
      date: '2026-07-02',
      debit: 2500,
      balance: 57500,
      beneficiary: 'Swiggy',
    }),
  ];

  const recon = computeAccountBalanceReconciliation([acc], txs);
  const res = recon.accounts[0];
  assert.equal(res.status, 'mismatch');
  assert.equal(res.expectedClosingBalance, 7500);
  assert.equal(res.actualStatementBalance, 57500);
  assert.equal(res.difference, 50000);
  assert.equal(res.openingBalanceDiscrepancy, 50000);
  assert.equal(res.possibleMissingTransactions.length, 0);
  assert.equal(res.unresolvedAmount, 0);
});

// =========================================================================
// Test 4: Real-Format CSV, Excel (.xlsx), and Multi-Page PDF Validation
// =========================================================================
test('Local dry-run statement validation accurately parses and reconciles CSV, Excel (.xlsx), and Multi-Page PDF formats', () => {
  // --- A. CSV (SBI-style with Opening Balance & Closing Balance summary rows) ---
  const csvContent = [
    'Txn Date,Description,Ref No./Cheque No.,Debit,Credit,Balance',
    '01/05/2026,OPENING BALANCE,,, ,100000.00',
    '02/05/2026,UPI/DR/123456/SWIGGY/swiggy@icici/Lunch,UTR1001,650.00,,99350.00',
    '05/05/2026,NEFT/CR/SALARY ACME CORP,NEFT9001,,75000.00,174350.00',
    '08/05/2026,SMS ALERT CHARGES,CHG001,17.70,,174332.30',
    '10/05/2026,UPI/DR/223456/RAHUL SHARMA/rahul@okaxis/Transfer,UTR1002,15000.00,,159332.30',
    '31/05/2026,CLOSING BALANCE,,, ,159332.30',
  ].join('\n');

  const csvTabular = parseCsvText(csvContent);
  const csvMapping = inferColumnMapping(csvTabular.headers, 'SBI');
  const csvBuilt = buildPreviewRowsFromTabularWithDiagnostics({
    rows: csvTabular.rows,
    mapping: csvMapping,
    accountId: 'dryrun_sbi',
    existingHashes: new Set(),
    fileType: 'csv',
    bankPreset: 'SBI',
  });
  const csvReport = validateParsedStatementPreview({
    id: 'rep_csv',
    fileName: 'SBI_May_2026.csv',
    fileFormat: 'csv',
    status: 'parsed',
    detectedBank: 'SBI',
    pageCount: 1,
    rows: csvBuilt.rows,
    diagnostics: csvBuilt.diagnostics,
  });

  assert.equal(csvReport.reconciliationStatus, 'matched');
  assert.equal(csvReport.openingBalance, 100000);
  assert.equal(csvReport.totalCredits, 75000);
  assert.equal(csvReport.totalDebits, 15667.7);
  assert.equal(csvReport.expectedClosingBalance, 159332.3);
  assert.equal(csvReport.printedClosingBalance, 159332.3);
  assert.equal(csvReport.balanceDifference, 0);
  assert.equal(csvReport.validTransactionCount, 4);
  assert.ok(csvReport.skippedRowsCount >= 2, 'Opening and closing balance marker rows must be skipped');
  assert.equal(csvReport.unclassifiedCount, 1, 'Only unknown peer Rahul Sharma should remain unclassified');

  // --- B. Excel (.xlsx, HDFC-style) ---
  const wb = XLSX.utils.book_new();
  const wsData = [
    ['Date', 'Narration', 'Chq./Ref.No.', 'Withdrawal Amt.', 'Deposit Amt.', 'Closing Balance'],
    ['01/06/2026', 'UPI-ZOMATO-zomato@hdfcbank-Dinner', 'REF01', 820, '', 49180],
    ['03/06/2026', 'HDFC BANK CREDIT CARD BILL PAYMENT', 'REF02', 12000, '', 37180],
    ['05/06/2026', 'SAVINGS INTEREST CREDITED', 'REF03', '', 420, 37600],
  ];
  const ws = XLSX.utils.aoa_to_sheet(wsData);
  XLSX.utils.book_append_sheet(wb, ws, 'Statement');
  const xlsxBuf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;

  const excelTabular = parseExcelBuffer(xlsxBuf);
  const excelMapping = inferColumnMapping(excelTabular.headers, 'HDFC');
  const excelBuilt = buildPreviewRowsFromTabularWithDiagnostics({
    rows: excelTabular.rows,
    mapping: excelMapping,
    accountId: 'dryrun_hdfc',
    existingHashes: new Set(),
    fileType: 'xlsx',
    bankPreset: 'HDFC',
  });
  const excelReport = validateParsedStatementPreview({
    id: 'rep_xlsx',
    fileName: 'HDFC_June_2026.xlsx',
    fileFormat: 'xlsx',
    status: 'parsed',
    detectedBank: 'HDFC',
    pageCount: 1,
    rows: excelBuilt.rows,
    diagnostics: excelBuilt.diagnostics,
  });

  assert.equal(excelReport.reconciliationStatus, 'matched');
  assert.equal(excelReport.openingBalance, 50000);
  assert.equal(excelReport.totalCredits, 420);
  assert.equal(excelReport.totalDebits, 12820);
  assert.equal(excelReport.expectedClosingBalance, 37600);
  assert.equal(excelReport.printedClosingBalance, 37600);
  assert.equal(excelReport.balanceDifference, 0);
  assert.equal(excelReport.validTransactionCount, 3);
  assert.equal(excelReport.unclassifiedCount, 0);

  // --- C. Multi-Page PDF (HDFC positioned lines across 2 pages) ---
  const pdfLines: PdfPositionedLine[] = [
    makePdfLine(1, 760, [{ x: 40, str: 'HDFC BANK LIMITED - Statement of Account' }]),
    makePdfLine(1, 730, [
      { x: 40, str: 'Date' },
      { x: 110, str: 'Narration' },
      { x: 310, str: 'Chq./Ref.No.' },
      { x: 390, str: 'Withdrawal Amt.' },
      { x: 470, str: 'Deposit Amt.' },
      { x: 540, str: 'Closing Balance' },
    ]),
    makePdfLine(1, 700, [
      { x: 40, str: '01/07/2026' },
      { x: 110, str: 'UPI-HPCL FUEL PUMP-hpcl@okicici' },
      { x: 310, str: 'UTR7001' },
      { x: 390, str: '1,500.00' },
      { x: 540, str: '28,500.00' },
    ]),
    makePdfLine(1, 60, [{ x: 40, str: 'Page 1 of 2 - Computer generated statement' }]),
    makePdfLine(2, 730, [
      { x: 40, str: 'Date' },
      { x: 110, str: 'Narration' },
      { x: 310, str: 'Chq./Ref.No.' },
      { x: 390, str: 'Withdrawal Amt.' },
      { x: 470, str: 'Deposit Amt.' },
      { x: 540, str: 'Closing Balance' },
    ]),
    makePdfLine(2, 700, [
      { x: 40, str: '04/07/2026' },
      { x: 110, str: 'ACH DR BAJAJ FINANCE PERSONAL LOAN EMI' },
      { x: 310, str: 'EMI7002' },
      { x: 390, str: '8,500.00' },
      { x: 540, str: '20,000.00' },
    ]),
  ];

  const pdfParsed = parsePdfPositionedLines(pdfLines, 'dryrun_pdf', new Set(), 'HDFC', 2, {
    forceBankStrategy: true,
  });
  const pdfReport = validateParsedStatementPreview({
    id: 'rep_pdf',
    fileName: 'HDFC_July_2026.pdf',
    fileFormat: 'pdf',
    status: 'parsed',
    detectedBank: pdfParsed.diagnostics.detectedBank,
    pageCount: 2,
    rows: pdfParsed.rows,
    diagnostics: pdfParsed.diagnostics,
  });

  assert.equal(pdfReport.reconciliationStatus, 'matched');
  assert.equal(pdfReport.openingBalance, 30000);
  assert.equal(pdfReport.totalDebits, 10000);
  assert.equal(pdfReport.totalCredits, 0);
  assert.equal(pdfReport.expectedClosingBalance, 20000);
  assert.equal(pdfReport.printedClosingBalance, 20000);
  assert.equal(pdfReport.balanceDifference, 0);
  assert.equal(pdfReport.validTransactionCount, 2);
});

// =========================================================================
// Test 5: Missing Printed Balances Must NEVER Be Fabricated
// =========================================================================
test('Validation reports unavailable balances honestly as null when statement lacks a running balance column', () => {
  const csvNoBal = [
    'Date,Description,Debit,Credit',
    '01/08/2026,SWIGGY ORDER,350,0',
    '02/08/2026,SALARY CREDIT,0,50000',
  ].join('\n');

  const tabular = parseCsvText(csvNoBal);
  const mapping = inferColumnMapping(tabular.headers, 'GENERIC');
  const built = buildPreviewRowsFromTabularWithDiagnostics({
    rows: tabular.rows,
    mapping,
    accountId: 'dryrun_nobal',
    existingHashes: new Set(),
    fileType: 'csv',
    bankPreset: 'GENERIC',
  });
  const report = validateParsedStatementPreview({
    id: 'rep_nobal',
    fileName: 'Generic_NoBalance.csv',
    fileFormat: 'csv',
    status: 'parsed',
    detectedBank: 'GENERIC',
    pageCount: 1,
    rows: built.rows,
    diagnostics: built.diagnostics,
  });

  assert.equal(report.openingBalance, null);
  assert.equal(report.openingBalanceSource, 'unavailable');
  assert.equal(report.expectedClosingBalance, null);
  assert.equal(report.printedClosingBalance, null);
  assert.equal(report.closingBalanceSource, 'unavailable');
  assert.equal(report.balanceDifference, null);
  assert.equal(report.reconciliationStatus, 'unavailable');
  assert.equal(report.totalCredits, 50000);
  assert.equal(report.totalDebits, 350);
});

// =========================================================================
// Test 6: All 11 Financial Accuracy Categories + Cross-Engine Invariants
// =========================================================================
test('Full-system accuracy audit verifies all 11 categories, 100% transaction conservation, and all 7 cross-engine invariants', () => {
  const acc1 = makeAccount('acc_hdfc', 'HDFC Bank', 100000, 'HDFC Main', 'XXXX1001');
  const acc2 = makeAccount('acc_sbi', 'SBI Bank', 50000, 'SBI Secondary', 'XXXX2002');
  const categories: Category[] = [
    { id: 'cat_food', name: 'Food', subcategories: [], type: 'expense', color: '#ea580c', isDefault: true },
  ];
  const entities: Entity[] = [];
  const loans: LoanRecord[] = [
    {
      id: 'loan_1',
      borrowerName: 'Mayank',
      principalAmount: 20000,
      dateLent: '2026-04-05',
      sourceAccountId: 'acc_hdfc',
      status: 'partially_repaid',
      isDemo: false,
      createdAt: '2026-04-05T00:00:00Z',
      updatedAt: '2026-04-05T00:00:00Z',
    },
  ];
  const loanRepayments: LoanRepayment[] = [
    {
      id: 'rep_1',
      loanId: 'loan_1',
      date: '2026-05-05',
      principalAmount: 8000,
      interestAmount: 1200,
      transactionId: 'tx_split_repay',
      accountId: 'acc_hdfc',
      isDemo: false,
      createdAt: '2026-05-05T00:00:00Z',
    },
  ];

  const txs: Transaction[] = [
    // 1. Actual personal expense: ₹4,000
    makeTx({
      id: 'tx_exp',
      accountId: 'acc_hdfc',
      date: '2026-04-02',
      debit: 4000,
      balance: 96000,
      beneficiary: 'Swiggy',
      classification: 'actual_expense',
      classificationStatus: 'manual',
      categoryId: 'cat_food',
    }),
    // 2. Family contribution: +₹30,000
    makeTx({
      id: 'tx_fam',
      accountId: 'acc_hdfc',
      date: '2026-04-03',
      credit: 30000,
      balance: 126000,
      beneficiary: 'Papa',
      classification: 'family_contribution',
      classificationStatus: 'manual',
    }),
    // 3. Money lent: -₹20,000
    makeTx({
      id: 'tx_lent',
      accountId: 'acc_hdfc',
      date: '2026-04-05',
      debit: 20000,
      balance: 106000,
      beneficiary: 'Mayank',
      classification: 'money_lent',
      classificationStatus: 'manual',
      loanId: 'loan_1',
    }),
    // 4 & 5a. Split recovery: Principal ₹8,000 + Interest ₹1,200 = ₹9,200
    makeTx({
      id: 'tx_split_repay',
      accountId: 'acc_hdfc',
      date: '2026-05-05',
      credit: 9200,
      balance: 115200,
      beneficiary: 'Mayank',
      classification: 'loan_principal_recovered',
      classificationStatus: 'manual',
      loanId: 'loan_1',
      loanRepaymentPrincipal: 8000,
      loanRepaymentInterest: 1200,
    }),
    // 5b. Bank interest credit: +₹500
    makeTx({
      id: 'tx_bank_int',
      accountId: 'acc_hdfc',
      date: '2026-05-06',
      credit: 500,
      balance: 115700,
      beneficiary: 'HDFC Interest',
      originalNarration: 'SAVINGS INTEREST CREDITED',
      transactionType: 'INTEREST',
      classification: 'actual_income',
      classificationStatus: 'auto',
    }),
    // 6. Money borrowed: +₹25,000
    makeTx({
      id: 'tx_borrow',
      accountId: 'acc_hdfc',
      date: '2026-05-08',
      credit: 25000,
      balance: 140700,
      beneficiary: 'Personal Loan Disbursal',
      classification: 'money_borrowed',
      classificationStatus: 'manual',
    }),
    // 7. Personal loan EMI: -₹6,000
    makeTx({
      id: 'tx_emi',
      accountId: 'acc_hdfc',
      date: '2026-05-10',
      debit: 6000,
      balance: 134700,
      beneficiary: 'HDFC Personal Loan EMI',
      classification: 'personal_loan_emi',
      classificationStatus: 'manual',
    }),
    // 8a. Credit card bill payment: -₹10,000
    makeTx({
      id: 'tx_cc_bill',
      accountId: 'acc_hdfc',
      date: '2026-05-12',
      debit: 10000,
      balance: 124700,
      beneficiary: 'HDFC Credit Card',
      classification: 'credit_card_bill_payment',
      classificationStatus: 'manual',
    }),
    // 8b. Credit card EMI line (excluded from personal expenses in bill mode): -₹2,000
    makeTx({
      id: 'tx_cc_emi',
      accountId: 'acc_hdfc',
      date: '2026-05-13',
      debit: 2000,
      balance: 122700,
      beneficiary: 'Amazon No Cost CC EMI',
      classification: 'credit_card_emi',
      classificationStatus: 'manual',
    }),
    // 9a. Investment: -₹15,000
    makeTx({
      id: 'tx_inv',
      accountId: 'acc_hdfc',
      date: '2026-05-14',
      debit: 15000,
      balance: 107700,
      beneficiary: 'Zerodha Coin SIP',
      classification: 'investment',
      classificationStatus: 'manual',
    }),
    // 9b. Investment redemption: +₹3,000
    makeTx({
      id: 'tx_inv_red',
      accountId: 'acc_hdfc',
      date: '2026-05-15',
      credit: 3000,
      balance: 110700,
      beneficiary: 'Zerodha Redemption',
      classification: 'investment_redemption',
      classificationStatus: 'manual',
    }),
    // 10. Paired Internal transfer: HDFC -> SBI ₹12,000
    makeTx({
      id: 'tx_tr_out',
      accountId: 'acc_hdfc',
      date: '2026-05-16',
      debit: 12000,
      balance: 98700,
      beneficiary: 'Self SBI',
      classification: 'internal_transfer',
      classificationStatus: 'manual',
      isInternalTransfer: true,
      transferPairId: 'tx_tr_in',
    }),
    makeTx({
      id: 'tx_tr_in',
      accountId: 'acc_sbi',
      bankName: 'SBI Bank',
      date: '2026-05-16',
      credit: 12000,
      balance: 62000,
      beneficiary: 'Self HDFC',
      classification: 'internal_transfer',
      classificationStatus: 'manual',
      isInternalTransfer: true,
      transferPairId: 'tx_tr_out',
    }),
    // 11. Bank charges: -₹118
    makeTx({
      id: 'tx_chg',
      accountId: 'acc_sbi',
      bankName: 'SBI Bank',
      date: '2026-05-18',
      debit: 118,
      balance: 61882,
      beneficiary: 'SBI SMS Charges',
      classification: 'bank_charges',
      classificationStatus: 'auto',
    }),
  ];

  const audit = computeFullSystemAccuracyAudit({
    accounts: [acc1, acc2],
    transactions: txs,
    categories,
    entities,
    loans,
    loanRepayments,
  });

  // Every single cross-engine invariant must pass!
  assert.equal(audit.allConsistencyChecksPassed, true, 'All cross-engine invariants must pass');
  assert.equal(audit.reconciledAccountCount, 2);
  assert.equal(audit.mismatchedAccountCount, 0);
  assert.equal(audit.financialAccuracy.totalAccountedTransactions, txs.length);
  assert.equal(audit.financialAccuracy.bankBalanceConservationPassed, true);

  const byKey = new Map(audit.financialAccuracy.categories.map((c) => [c.key, c]));
  assert.equal(byKey.get('actual_personal_expenses')!.metricAmount, 4000);
  assert.equal(byKey.get('family_contributions')!.metricAmount, 30000);
  assert.equal(byKey.get('money_lent')!.metricAmount, 20000);
  assert.equal(byKey.get('principal_recovered')!.metricAmount, 8000);
  assert.equal(byKey.get('interest_received')!.metricAmount, 1700); // 1200 loan + 500 bank
  assert.equal(byKey.get('money_borrowed')!.metricAmount, 25000);
  assert.equal(byKey.get('personal_loan_emi')!.metricAmount, 6000);
  assert.equal(byKey.get('credit_card_bill_payments')!.metricAmount, 10000);
  assert.equal(byKey.get('investments_and_redemptions')!.metricAmount, 12000); // 15k - 3k net
  assert.equal(byKey.get('internal_transfers')!.metricAmount, 12000); // deduplicated!
  assert.equal(byKey.get('bank_charges')!.metricAmount, 118);
  assert.equal(audit.totalClassificationIssues, 0);
});

// =========================================================================
// Test 7: Forensic Reconciliation Investigation & Classification Errors (Strictly Read-Only)
// =========================================================================
test('Reconciliation investigation surfaces missing gaps, duplicates, direction mismatches, split errors, and unlinked transfers without mutating data', () => {
  const acc1 = makeAccount('acc_a', 'HDFC Bank', 20000, 'HDFC A', 'XXXX1111');
  const acc2 = makeAccount('acc_b', 'SBI Bank', 10000, 'SBI B', 'XXXX2222');

  const txs: Transaction[] = [
    // Normal tx on acc_a
    makeTx({
      id: 't1',
      accountId: 'acc_a',
      date: '2026-06-01',
      debit: 1000,
      balance: 19000,
      beneficiary: 'Swiggy',
      classification: 'actual_expense',
      classificationStatus: 'manual',
    }),
    // Missing ₹3,000 debit gap before t2! (19,000 - 3,000 - 500 = 15,500)
    makeTx({
      id: 't2',
      accountId: 'acc_a',
      date: '2026-06-04',
      debit: 500,
      balance: 15500,
      beneficiary: 'Cafe',
      classification: 'actual_expense',
      classificationStatus: 'manual',
    }),
    // Duplicate debit of ₹750
    makeTx({
      id: 't3_dupA',
      accountId: 'acc_a',
      date: '2026-06-05',
      debit: 750,
      balance: 14750,
      beneficiary: 'Zomato',
      originalNarration: 'UPI/DR/ZOMATO/ORDER777',
      dedupeHash: 'dup_777',
      classification: 'actual_expense',
      classificationStatus: 'manual',
    }),
    makeTx({
      id: 't3_dupB',
      accountId: 'acc_a',
      date: '2026-06-05',
      debit: 750,
      balance: 14750,
      beneficiary: 'Zomato',
      originalNarration: 'UPI/DR/ZOMATO/ORDER777',
      dedupeHash: 'dup_777',
      classification: 'actual_expense',
      classificationStatus: 'manual',
    }),
    // Direction mismatch: Credit ₹2,000 wrongly marked as actual_expense
    makeTx({
      id: 't4_dir_err',
      accountId: 'acc_a',
      date: '2026-06-06',
      credit: 2000,
      balance: 16750,
      beneficiary: 'Refund Mistake',
      classification: 'actual_expense',
      classificationStatus: 'manual',
    }),
    // Split repayment mismatch: credit 5,000 != 3,000 + 1,000
    makeTx({
      id: 't5_split_err',
      accountId: 'acc_a',
      date: '2026-06-07',
      credit: 5000,
      balance: 21750,
      beneficiary: 'Borrower',
      classification: 'loan_principal_recovered',
      classificationStatus: 'manual',
      loanRepaymentPrincipal: 3000,
      loanRepaymentInterest: 1000,
    }),
    // Unpaired internal transfer leg
    makeTx({
      id: 't6_unpaired',
      accountId: 'acc_a',
      date: '2026-06-08',
      debit: 1000,
      balance: 20750,
      beneficiary: 'Other Own Bank',
      classification: 'internal_transfer',
      classificationStatus: 'manual',
      isInternalTransfer: true,
    }),
    // Potential unlinked internal transfer across acc_a -> acc_b (₹15,000, both unclassified)
    makeTx({
      id: 't7_unlinked_dr',
      accountId: 'acc_a',
      date: '2026-06-10',
      debit: 15000,
      balance: 5750,
      beneficiary: 'Self Transfer',
      classification: 'unclassified',
      classificationStatus: 'review',
    }),
    makeTx({
      id: 't7_unlinked_cr',
      accountId: 'acc_b',
      bankName: 'SBI Bank',
      date: '2026-06-11',
      credit: 15000,
      balance: 25000,
      beneficiary: 'Self Transfer',
      classification: 'unclassified',
      classificationStatus: 'review',
    }),
  ];

  const importBatches: ImportBatch[] = [
    {
      id: 'b_1',
      fileName: 'HDFC_June.pdf',
      fileType: 'pdf',
      accountId: 'acc_a',
      bankPreset: 'HDFC',
      totalRows: 12,
      importedRows: 8,
      duplicateRows: 1,
      importedAt: '2026-06-15T00:00:00Z',
    },
  ];

  const snapshotBefore = JSON.stringify({ accounts: [acc1, acc2], txs });
  const audit = computeFullSystemAccuracyAudit({
    accounts: [acc1, acc2],
    transactions: txs,
    importBatches,
  });
  const snapshotAfter = JSON.stringify({ accounts: [acc1, acc2], txs });

  // Strictly read-only: NEVER mutates records to force a balance match
  assert.equal(snapshotAfter, snapshotBefore);

  const invA = audit.accountInvestigations.find((a) => a.accountId === 'acc_a')!;
  assert.equal(invA.status, 'mismatch');
  assert.equal(invA.possibleMissingTransactions.length, 1);
  assert.equal(invA.possibleMissingTransactions[0].missingDelta, -3000);
  assert.equal(invA.potentialDuplicates.length, 1);
  assert.equal(invA.skippedRowsFromImports, 3); // 12 - 8 - 1

  const issueKinds = new Set(audit.globalClassificationIssues.map((i) => i.kind));
  assert.ok(issueKinds.has('direction_mismatch'), 'Must detect direction mismatch');
  assert.ok(issueKinds.has('split_repayment_mismatch'), 'Must detect split repayment sum mismatch');
  assert.ok(issueKinds.has('unpaired_internal_transfer'), 'Must detect unpaired internal transfer');
  assert.ok(
    issueKinds.has('potential_unlinked_internal_transfer'),
    'Must detect unlinked cross-account transfer'
  );
});

// =========================================================================
// Test 8: Review Queue Restraint (Only Genuinely Uncertain Rows Require Confirmation)
// =========================================================================
test('Classification engine auto-resolves clear patterns and queues only genuinely uncertain transactions for review', () => {
  const clearExpense = classifyAndCategorizeTransaction(
    makeTx({
      id: 'r1',
      accountId: 'acc_1',
      date: '2026-07-01',
      debit: 450,
      beneficiary: 'Swiggy',
      originalNarration: 'UPI/DR/SWIGGY/swiggy@icici/Food',
    }),
    { rules: [], entities: [], historyTxs: [] }
  );
  assert.equal(clearExpense.classification, 'actual_expense');
  assert.equal(clearExpense.classificationStatus, 'auto');

  const clearCharge = classifyAndCategorizeTransaction(
    makeTx({
      id: 'r2',
      accountId: 'acc_1',
      date: '2026-07-02',
      debit: 18,
      beneficiary: 'SMS Alert Charges',
      originalNarration: 'SMS ALERT CHARGES Q1',
    }),
    { rules: [], entities: [], historyTxs: [] }
  );
  assert.equal(clearCharge.classification, 'bank_charges');
  assert.equal(clearCharge.classificationStatus, 'auto');

  const uncertainPeer = classifyAndCategorizeTransaction(
    makeTx({
      id: 'r3',
      accountId: 'acc_1',
      date: '2026-07-03',
      debit: 25000,
      beneficiary: 'Amit Kumar',
      originalNarration: 'IMPS/6192837465/AMIT KUMAR/TRANSFER',
    }),
    { rules: [], entities: [], historyTxs: [] }
  );
  assert.equal(uncertainPeer.classification, 'unclassified');
  assert.equal(uncertainPeer.classificationStatus, 'review');
});

console.log(`\nAll ${passed} Phase 6 validation & accuracy audit tests passed!`);
