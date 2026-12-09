import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';
import {
  buildPreviewRowsFromTabularWithDiagnostics,
  detectBalanceMarkerRole,
  detectBankFromPdfLines,
  detectBankWithEvidence,
  detectPdfVisualColumns,
  evaluateOcrFallbackResult,
  inferColumnMapping,
  isNonTransactionRole,
  isUsableOcrLine,
  normalizeOcrLineText,
  parseCsvText,
  parseExcelBuffer,
  parseFlexibleDate,
  parsePdfPositionedLines,
  parsePdfWithManualConfig,
  recomputePreviewDuplicates,
  reconcilePreviewRows,
  reconstructPdfPositionedLines,
  type PdfPositionedItem,
  type PdfPositionedLine,
  type RawPdfTextItem,
} from '../statementCore';
import type { PdfParserConfig } from '../../../types/finance';

interface TestCase {
  name: string;
  fn: () => Promise<void> | void;
}

const tests: TestCase[] = [];
function test(name: string, fn: () => Promise<void> | void) {
  tests.push({ name, fn });
}

function makeLine(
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

/**
 * Generates a minimal, valid multi-page binary PDF document with positioned text operators
 * so we can test the real pdfjs-dist extraction pipeline end-to-end without external files.
 */
function buildMinimalMultiPagePdf(
  pages: Array<Array<{ x: number; y: number; size?: number; text: string }>>
): Uint8Array {
  const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  const objects: string[] = [];

  // 1: Catalog, 2: Pages, 3: Font (Helvetica)
  const pageObjNums: number[] = [];
  let nextObj = 4;
  const pageEntries: Array<{ pageObj: number; contentObj: number; stream: string }> = [];

  for (const pageItems of pages) {
    const pageObj = nextObj++;
    const contentObj = nextObj++;
    pageObjNums.push(pageObj);
    const cmds = ['BT'];
    for (const it of pageItems) {
      cmds.push(`/F1 ${it.size ?? 9} Tf`);
      cmds.push(`1 0 0 1 ${it.x} ${it.y} Tm`);
      cmds.push(`(${esc(it.text)}) Tj`);
    }
    cmds.push('ET');
    pageEntries.push({ pageObj, contentObj, stream: cmds.join('\n') });
  }

  objects[1] = '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n';
  objects[2] = `2 0 obj\n<< /Type /Pages /Kids [${pageObjNums
    .map((n) => `${n} 0 R`)
    .join(' ')}] /Count ${pageObjNums.length} >>\nendobj\n`;
  objects[3] =
    '3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n';

  for (const entry of pageEntries) {
    objects[entry.pageObj] = `${entry.pageObj} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${entry.contentObj} 0 R >>\nendobj\n`;
    objects[entry.contentObj] = `${entry.contentObj} 0 obj\n<< /Length ${Buffer.byteLength(
      entry.stream,
      'utf8'
    )} >>\nstream\n${entry.stream}\nendstream\nendobj\n`;
  }

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (let i = 1; i < objects.length; i++) {
    offsets[i] = Buffer.byteLength(pdf, 'utf8');
    pdf += objects[i];
  }
  const xrefPos = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let i = 1; i < objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF`;
  return new Uint8Array(Buffer.from(pdf, 'utf8'));
}

// ---------------------------------------------------------------------------
// 1. HDFC Multi-Page PDF: 2-line headers, variable row heights, multi-line narrations,
//    all Indian payment modes (UPI, NEFT, IMPS, RTGS, ATM, POS, Cheque), HDFC summary block
// ---------------------------------------------------------------------------
test('HDFC multi-page PDF extracts all 8 transactions across 2 pages with variable row heights and balance reconciliation', () => {
  const lines: PdfPositionedLine[] = [
    // Page 1 metadata & 2-line wrapped column header
    makeLine(1, 770, [{ x: 30, str: 'HDFC BANK LIMITED' }]),
    makeLine(1, 755, [{ x: 30, str: 'Statement of Account   Period : 01/11/2026 to 30/11/2026' }]),
    makeLine(1, 740, [{ x: 30, str: 'Account No : 50100239481209   IFSC : HDFC0000240' }]),
    makeLine(1, 710, [
      { x: 30, str: 'Date', width: 42 },
      { x: 85, str: 'Narration', width: 170 },
      { x: 270, str: 'Chq./Ref.No.', width: 65 },
      { x: 345, str: 'Value Dt', width: 42 },
      { x: 400, str: 'Withdrawal', width: 55 },
      { x: 468, str: 'Deposit', width: 55 },
      { x: 535, str: 'Closing', width: 60 },
    ]),
    makeLine(1, 700, [
      { x: 400, str: 'Amt.', width: 55 },
      { x: 468, str: 'Amt.', width: 55 },
      { x: 535, str: 'Balance', width: 60 },
    ]),

    // Tx 1 (NEFT Salary Credit, 2-line narration)
    makeLine(1, 680, [
      { x: 30, str: '01/11/2026' },
      { x: 85, str: 'NEFT CR-INFOSYS TECHNOLOGIES LTD-SALARY' },
      { x: 270, str: 'HDFCN26305001122' },
      { x: 345, str: '01/11/2026' },
      { x: 468, str: '1,35,000.00' },
      { x: 535, str: '3,18,450.00' },
    ]),
    makeLine(1, 670, [{ x: 85, str: 'NOV 2026 EMP ID 88421' }]),

    // Tx 2 (UPI Debit, 3-line narration)
    makeLine(1, 650, [
      { x: 30, str: '03/11/2026' },
      { x: 85, str: 'UPI-SWIGGY INSTAMART-swiggy@icici' },
      { x: 270, str: '630719283746' },
      { x: 345, str: '03/11/2026' },
      { x: 400, str: '1,450.50' },
      { x: 535, str: '3,16,999.50' },
    ]),
    makeLine(1, 640, [{ x: 85, str: 'ICIC0000104-630719283746-Groceries' }]),
    makeLine(1, 630, [{ x: 85, str: 'Koramangala Order #9921' }]),

    // Tx 3 (IMPS Debit, 1-line)
    makeLine(1, 610, [
      { x: 30, str: '05/11/2026' },
      { x: 85, str: 'IMPS-630911223344-RAHUL SHARMA-SBIN0004321' },
      { x: 270, str: '630911223344' },
      { x: 345, str: '05/11/2026' },
      { x: 400, str: '25,000.00' },
      { x: 535, str: '2,91,999.50' },
    ]),

    // Tx 4 (ATM Withdrawal, 2-line)
    makeLine(1, 590, [
      { x: 30, str: '08/11/2026' },
      { x: 85, str: 'ATW-438628XXXXXX9012-HDFC ATM' },
      { x: 270, str: '000000004512' },
      { x: 345, str: '08/11/2026' },
      { x: 400, str: '10,000.00' },
      { x: 535, str: '2,81,999.50' },
    ]),
    makeLine(1, 580, [{ x: 85, str: 'INDIRANAGAR 100FT RD BENGALURU' }]),
    makeLine(1, 40, [{ x: 260, str: 'Page 1 of 2' }]),

    // Page 2 repeated headers & 4 more transactions
    makeLine(2, 770, [{ x: 30, str: 'HDFC BANK LIMITED' }]),
    makeLine(2, 755, [{ x: 30, str: 'Statement of Account   Period : 01/11/2026 to 30/11/2026' }]),
    makeLine(2, 710, [
      { x: 30, str: 'Date', width: 42 },
      { x: 85, str: 'Narration', width: 170 },
      { x: 270, str: 'Chq./Ref.No.', width: 65 },
      { x: 345, str: 'Value Dt', width: 42 },
      { x: 400, str: 'Withdrawal Amt.', width: 55 },
      { x: 468, str: 'Deposit Amt.', width: 55 },
      { x: 535, str: 'Closing Balance', width: 60 },
    ]),

    // Tx 5 (POS Card Debit)
    makeLine(2, 680, [
      { x: 30, str: '12/11/2026' },
      { x: 85, str: 'POS 438628XXXXXX9012 DECATHLON SPORTS INDIA' },
      { x: 270, str: 'POS99881122' },
      { x: 345, str: '12/11/2026' },
      { x: 400, str: '3,499.50' },
      { x: 535, str: '2,78,500.00' },
    ]),

    // Tx 6 (RTGS Credit)
    makeLine(2, 660, [
      { x: 30, str: '15/11/2026' },
      { x: 85, str: 'RTGS CR-HDFCR52026111599887766-ACME CONSULTING LLP' },
      { x: 270, str: 'HDFCR52026111599887766' },
      { x: 345, str: '15/11/2026' },
      { x: 468, str: '2,10,000.00' },
      { x: 535, str: '4,88,500.00' },
    ]),

    // Tx 7 (Cheque Clearing Debit)
    makeLine(2, 640, [
      { x: 30, str: '19/11/2026' },
      { x: 85, str: 'IW CLG-CHQ NO 000412-PRESTIGE ESTATES MAINTENANCE' },
      { x: 270, str: '000412' },
      { x: 345, str: '19/11/2026' },
      { x: 400, str: '18,500.00' },
      { x: 535, str: '4,70,000.00' },
    ]),

    // Tx 8 (UPI Debit with very long >180 char wrapped narration)
    makeLine(2, 620, [
      { x: 30, str: '25/11/2026' },
      { x: 85, str: 'UPI-AMAZON SELLER SERVICES PRIVATE LIMITED-amazonpay@apl' },
      { x: 270, str: '632988776655' },
      { x: 345, str: '25/11/2026' },
      { x: 400, str: '12,000.00' },
      { x: 535, str: '4,58,000.00' },
    ]),
    makeLine(2, 610, [
      {
        x: 85,
        str: 'UTIB0000100-632988776655-Annual Home Office Monitor Stand Ergonomic Desk Setup Order Reference AMZ-IND-2026-8837192837192837192837192837192837192837192837',
      },
    ]),

    // HDFC 2-line Statement Summary Block
    makeLine(2, 560, [{ x: 30, str: 'STATEMENT SUMMARY :-' }]),
    makeLine(2, 545, [
      { x: 30, str: 'Opening Balance' },
      { x: 130, str: 'Dr Count' },
      { x: 190, str: 'Cr Count' },
      { x: 250, str: 'Debits' },
      { x: 350, str: 'Credits' },
      { x: 450, str: 'Closing Bal' },
    ]),
    makeLine(2, 532, [
      { x: 30, str: '1,83,450.00' },
      { x: 130, str: '6' },
      { x: 190, str: '2' },
      { x: 250, str: '70,450.00' },
      { x: 350, str: '3,45,000.00' },
      { x: 450, str: '4,58,000.00' },
    ]),
    makeLine(2, 40, [{ x: 260, str: 'Page 2 of 2' }]),
  ];

  const res = parsePdfPositionedLines(lines, 'acc_hdfc', new Set(), undefined, 2);

  assert.equal(res.diagnostics.detectedBank, 'HDFC');
  assert.equal(res.diagnostics.totalPages, 2);
  assert.equal(res.rows.length, 8);
  assert.equal(res.diagnostics.validCount, 8);
  assert.equal(res.diagnostics.invalidCount, 0);
  assert.equal(res.diagnostics.unrecognizedRows.length, 0);

  // Verify transaction types across all payment channels
  assert.equal(res.rows[0].transactionType, 'NEFT');
  assert.equal(res.rows[0].credit, 135000);
  assert.equal(res.rows[1].transactionType, 'UPI');
  assert.equal(res.rows[1].debit, 1450.5);
  assert.ok(res.rows[1].originalNarration.includes('Koramangala Order #9921'));
  assert.equal(res.rows[2].transactionType, 'IMPS');
  assert.equal(res.rows[3].transactionType, 'ATM');
  assert.equal(res.rows[4].transactionType, 'CARD');
  assert.equal(res.rows[5].transactionType, 'RTGS');
  assert.equal(res.rows[5].credit, 210000);
  assert.equal(res.rows[6].transactionType, 'CHEQUE');
  assert.equal(res.rows[6].debit, 18500);
  assert.ok(res.rows[7].originalNarration.includes('AMZ-IND-2026-'));

  // Verify HDFC summary balance reconciliation
  assert.equal(res.diagnostics.balanceReconciliation.status, 'matched');
  assert.equal(res.diagnostics.balanceReconciliation.openingBalance, 183450);
  assert.equal(res.diagnostics.balanceReconciliation.closingBalance, 458000);
  assert.equal(res.diagnostics.balanceReconciliation.totalDebits, 70450);
  assert.equal(res.diagnostics.balanceReconciliation.totalCredits, 345000);
  assert.equal(res.diagnostics.balanceReconciliation.discrepancy, 0);
});

// ---------------------------------------------------------------------------
// 2. SBI Multi-Page PDF: Fragmented PDF.js text chunks + compact 7pt rows + 2-line wrapped date
// ---------------------------------------------------------------------------
test('SBI multi-page PDF reconstructs split numeric/date chunks, 2-line wrapped dates, and compact rows without merging adjacent rows', () => {
  const rawPages: Array<{ pageNum: number; items: RawPdfTextItem[] }> = [
    {
      pageNum: 1,
      items: [
        { x: 30, y: 760, width: 120, height: 10, str: 'STATE BANK OF INDIA' },
        { x: 30, y: 745, width: 140, height: 8, str: 'IFSC : SBIN0004321' },
        { x: 30, y: 730, width: 180, height: 8, str: 'Opening Balance : 1,43,000.00' },
        // Header
        { x: 30, y: 710, width: 42, height: 7, str: 'Txn Date' },
        { x: 82, y: 710, width: 45, height: 7, str: 'Value Date' },
        { x: 138, y: 710, width: 150, height: 7, str: 'Description' },
        { x: 310, y: 710, width: 60, height: 7, str: 'Ref No.' },
        { x: 390, y: 710, width: 48, height: 7, str: 'Debit' },
        { x: 455, y: 710, width: 48, height: 7, str: 'Credit' },
        { x: 520, y: 710, width: 55, height: 7, str: 'Balance' },

        // Row 1 (split number tokens: "645" + ".00" and "1," + "42," + "355.00")
        { x: 30, y: 696, width: 10, height: 7, str: '01' },
        { x: 42, y: 696, width: 14, height: 7, str: 'Nov' },
        { x: 58, y: 696, width: 18, height: 7, str: '2026' },
        { x: 82, y: 696, width: 42, height: 7, str: '01 Nov 2026' },
        { x: 138, y: 696, width: 150, height: 7, str: 'TO TRANSFER-UPI/DR/630519284011/SWIGGY' },
        { x: 390, y: 696, width: 14, height: 7, str: '645' },
        { x: 404.5, y: 696, width: 11, height: 7, str: '.00' },
        { x: 520, y: 696, width: 7, height: 7, str: '1,' },
        { x: 527.5, y: 696, width: 11, height: 7, str: '42,' },
        { x: 539, y: 696, width: 22, height: 7, str: '355.00' },

        // Row 2 very close vertically (6pt below row 1 — tests adaptive Y-tolerance!)
        { x: 30, y: 689.5, width: 42, height: 7, str: '03 Nov 2026' },
        { x: 82, y: 689.5, width: 42, height: 7, str: '03 Nov 2026' },
        { x: 138, y: 689.5, width: 150, height: 7, str: 'TO TRANSFER-UPI/DR/630784129304/BESCOM' },
        { x: 390, y: 689.5, width: 32, height: 7, str: '2,480.00' },
        { x: 520, y: 689.5, width: 40, height: 7, str: '1,39,875.00' },

        // Row 3 with 2-line wrapped date ("05 Nov" on y=678, "2026" on y=670)
        { x: 30, y: 678, width: 26, height: 7, str: '05 Nov' },
        { x: 138, y: 678, width: 160, height: 7, str: 'BY TRANSFER-IMPS/630911223344/SELF TRANSFER' },
        { x: 455, y: 678, width: 38, height: 7, str: '25,000.00' },
        { x: 520, y: 678, width: 40, height: 7, str: '1,64,875.00' },
        { x: 30, y: 670, width: 18, height: 7, str: '2026' },
        { x: 138, y: 670, width: 120, height: 7, str: 'HDFC SAVINGS ACCOUNT' },
      ],
    },
    {
      pageNum: 2,
      items: [
        { x: 30, y: 760, width: 120, height: 10, str: 'STATE BANK OF INDIA' },
        { x: 30, y: 740, width: 80, height: 7, str: 'Page 2 of 2' },
        // Row 4 on Page 2 (no repeated header — tests geometry carryover!)
        { x: 30, y: 710, width: 42, height: 7, str: '09 Nov 2026' },
        { x: 82, y: 710, width: 42, height: 7, str: '09 Nov 2026' },
        { x: 138, y: 710, width: 150, height: 7, str: 'ATM WDL-ATM CASH SBI KORAMANGALA' },
        { x: 390, y: 710, width: 32, height: 7, str: '5,000.00' },
        { x: 520, y: 710, width: 40, height: 7, str: '1,59,875.00' },
        // Row 5 on Page 2
        { x: 30, y: 698, width: 42, height: 7, str: '14 Nov 2026' },
        { x: 82, y: 698, width: 42, height: 7, str: '14 Nov 2026' },
        { x: 138, y: 698, width: 150, height: 7, str: 'TO CLG-CHQ NO 112233-SCHOOL FEES' },
        { x: 390, y: 698, width: 35, height: 7, str: '15,000.00' },
        { x: 520, y: 698, width: 40, height: 7, str: '1,44,875.00' },
        { x: 30, y: 660, width: 160, height: 8, str: 'Closing Balance : 1,44,875.00' },
      ],
    },
  ];

  const lines = reconstructPdfPositionedLines(rawPages);
  const res = parsePdfPositionedLines(lines, 'acc_sbi', new Set(), undefined, 2);

  assert.equal(res.diagnostics.detectedBank, 'SBI');
  assert.equal(res.rows.length, 5);
  assert.deepEqual(
    res.rows.map((r) => r.date),
    ['2026-11-01', '2026-11-03', '2026-11-05', '2026-11-09', '2026-11-14']
  );
  assert.equal(res.rows[0].debit, 645);
  assert.equal(res.rows[0].balance, 142355);
  assert.equal(res.rows[1].debit, 2480);
  assert.equal(res.rows[2].credit, 25000);
  assert.ok(res.rows[2].originalNarration.includes('HDFC SAVINGS ACCOUNT'));
  assert.equal(res.rows[3].debit, 5000);
  assert.equal(res.rows[3].transactionType, 'ATM');
  assert.equal(res.rows[4].debit, 15000);
  assert.equal(res.rows[4].transactionType, 'CHEQUE');
  assert.equal(res.diagnostics.balanceReconciliation.status, 'matched');
});

// ---------------------------------------------------------------------------
// 3. ICICI Multi-Page PDF: Leading S No. column BEFORE dates + Reverse-Chronological +
//    Deposit column BEFORE Withdrawal column
// ---------------------------------------------------------------------------
test('ICICI multi-page PDF handles leading S No. column, reversed Deposit/Withdrawal column order, and descending dates', () => {
  const lines: PdfPositionedLine[] = [
    makeLine(1, 770, [{ x: 30, str: 'ICICI BANK LIMITED' }]),
    makeLine(1, 755, [{ x: 30, str: 'Account Number: 004201559812   IFSC: ICIC0000042' }]),
    makeLine(1, 730, [
      { x: 25, str: 'S No.', width: 22 },
      { x: 55, str: 'Value Date', width: 48 },
      { x: 112, str: 'Transaction Date', width: 52 },
      { x: 172, str: 'Cheque Number', width: 48 },
      { x: 228, str: 'Transaction Remarks', width: 150 },
      { x: 392, str: 'Deposit Amount (INR)', width: 65 },
      { x: 465, str: 'Withdrawal Amount (INR)', width: 65 },
      { x: 540, str: 'Balance (INR)', width: 55 },
    ]),
    // Reverse chronological (newest first: Nov 18 -> Nov 02)
    makeLine(1, 705, [
      { x: 25, str: '1' },
      { x: 55, str: '18-11-2026' },
      { x: 112, str: '18-11-2026' },
      { x: 172, str: '-' },
      { x: 228, str: 'UPI/632211009988/ZOMATO/zomato@icici' },
      { x: 392, str: '0.00' },
      { x: 465, str: '720.00' },
      { x: 540, str: '1,18,280.00' },
    ]),
    makeLine(1, 685, [
      { x: 25, str: '2' },
      { x: 55, str: '15-11-2026' },
      { x: 112, str: '15-11-2026' },
      { x: 172, str: '-' },
      { x: 228, str: 'MMT/IMPS/631944556677/CLIENT PAYMENT/HDFC' },
      { x: 392, str: '45,000.00' },
      { x: 465, str: '0.00' },
      { x: 540, str: '1,19,000.00' },
    ]),
    makeLine(1, 665, [
      { x: 25, str: '3' },
      { x: 55, str: '10-11-2026' },
      { x: 112, str: '10-11-2026' },
      { x: 172, str: '-' },
      { x: 228, str: 'VPS/FLIPKART INTERNET/BANGALORE' },
      { x: 392, str: '0.00' },
      { x: 465, str: '4,200.00' },
      { x: 540, str: '74,000.00' },
    ]),
    makeLine(1, 40, [{ x: 260, str: 'Page 1 of 2' }]),

    // Page 2
    makeLine(2, 760, [{ x: 30, str: 'ICICI BANK LIMITED' }]),
    makeLine(2, 720, [
      { x: 25, str: '4' },
      { x: 55, str: '06-11-2026' },
      { x: 112, str: '06-11-2026' },
      { x: 172, str: '440198' },
      { x: 228, str: 'CLG/CHQ 440198/RENT LANDLORD' },
      { x: 392, str: '0.00' },
      { x: 465, str: '28,000.00' },
      { x: 540, str: '78,200.00' },
    ]),
    makeLine(2, 700, [
      { x: 25, str: '5' },
      { x: 55, str: '02-11-2026' },
      { x: 112, str: '02-11-2026' },
      { x: 172, str: '-' },
      { x: 228, str: 'NEFT/UTIB26306019284/DIVIDEND CREDIT' },
      { x: 392, str: '6,200.00' },
      { x: 465, str: '0.00' },
      { x: 540, str: '1,06,200.00' },
    ]),
    makeLine(2, 670, [{ x: 30, str: 'Opening Balance : 1,00,000.00' }]),
  ];

  const res = parsePdfPositionedLines(lines, 'acc_icici', new Set(), undefined, 2);

  assert.equal(res.diagnostics.detectedBank, 'ICICI');
  assert.equal(res.rows.length, 5);
  assert.equal(res.diagnostics.balanceReconciliation.chronologicalOrder, 'descending');
  assert.equal(res.rows[0].debit, 720);
  assert.equal(res.rows[0].credit, 0);
  assert.equal(res.rows[1].credit, 45000);
  assert.equal(res.rows[1].debit, 0);
  assert.equal(res.rows[2].debit, 4200);
  assert.equal(res.rows[2].transactionType, 'CARD');
  assert.equal(res.rows[3].debit, 28000);
  assert.equal(res.rows[3].transactionType, 'CHEQUE');
  assert.equal(res.rows[4].credit, 6200);
  assert.equal(res.diagnostics.balanceReconciliation.status, 'matched');
  assert.equal(res.diagnostics.balanceReconciliation.discrepancy, 0);
});

// ---------------------------------------------------------------------------
// 4. Axis Bank PDF: Extra trailing "Init. Br" column AFTER Balance + multi-line narrations
// ---------------------------------------------------------------------------
test('Axis Bank PDF ignores trailing Init. Br column after Balance and extracts all multi-page transactions', () => {
  const lines: PdfPositionedLine[] = [
    makeLine(1, 770, [{ x: 30, str: 'AXIS BANK LIMITED' }]),
    makeLine(1, 755, [{ x: 30, str: 'IFSC : UTIB0000100   Branch: MG ROAD' }]),
    makeLine(1, 735, [{ x: 30, str: 'OPENING BALANCE   80,000.00' }]),
    makeLine(1, 715, [
      { x: 25, str: 'Tran Date', width: 52 },
      { x: 84, str: 'Chq No', width: 40 },
      { x: 132, str: 'Particulars', width: 175 },
      { x: 330, str: 'Debit', width: 55 },
      { x: 398, str: 'Credit', width: 55 },
      { x: 468, str: 'Balance', width: 65 },
      { x: 548, str: 'Init. Br', width: 35 },
    ]),
    makeLine(1, 692, [
      { x: 25, str: '02-11-2026' },
      { x: 84, str: '-' },
      { x: 132, str: 'UPI/P2M/630612345678/AIRTEL BROADBAND' },
      { x: 330, str: '1,179.00' },
      { x: 468, str: '78,821.00' },
      { x: 548, str: '0100' },
    ]),
    makeLine(1, 682, [{ x: 132, str: 'airtel@axisbank Fiber Plan Nov 2026' }]),
    makeLine(1, 662, [
      { x: 25, str: '05-11-2026' },
      { x: 84, str: '-' },
      { x: 132, str: 'NEFT/CR/UTIB26309887766/FREELANCE RETAINER' },
      { x: 398, str: '32,000.00' },
      { x: 468, str: '1,10,821.00' },
      { x: 548, str: '0042' },
    ]),
    makeLine(2, 740, [{ x: 30, str: 'AXIS BANK LIMITED' }]),
    makeLine(2, 715, [
      { x: 25, str: '11-11-2026' },
      { x: 84, str: '-' },
      { x: 132, str: 'POS/UBER INDIA SYSTEMS/BENGALURU' },
      { x: 330, str: '821.00' },
      { x: 468, str: '1,10,000.00' },
      { x: 548, str: '0100' },
    ]),
    makeLine(2, 680, [{ x: 30, str: 'CLOSING BALANCE   1,10,000.00' }]),
  ];

  const res = parsePdfPositionedLines(lines, 'acc_axis', new Set(), undefined, 2);

  assert.equal(res.diagnostics.detectedBank, 'AXIS');
  assert.equal(res.rows.length, 3);
  assert.equal(res.rows[0].debit, 1179);
  assert.equal(res.rows[0].balance, 78821);
  assert.ok(res.rows[0].originalNarration.includes('Fiber Plan Nov 2026'));
  assert.equal(res.rows[1].credit, 32000);
  assert.equal(res.rows[1].balance, 110821);
  assert.equal(res.rows[2].debit, 821);
  assert.equal(res.rows[2].balance, 110000);
  assert.equal(res.diagnostics.balanceReconciliation.status, 'matched');
});

// ---------------------------------------------------------------------------
// 5. Kotak Mahindra Bank PDF: Combined Amount column with (Dr)/(Cr) & Balance Cr suffix
// ---------------------------------------------------------------------------
test('Kotak Mahindra Bank PDF parses combined Withdrawal(Dr)/Deposit(Cr) column accurately', () => {
  const lines: PdfPositionedLine[] = [
    makeLine(1, 770, [{ x: 30, str: 'KOTAK MAHINDRA BANK LIMITED' }]),
    makeLine(1, 755, [{ x: 30, str: 'IFSC: KKBK0000421   Account No: 9812345678' }]),
    makeLine(1, 735, [{ x: 30, str: 'Opening Balance 50,000.00 Cr' }]),
    makeLine(1, 715, [
      { x: 25, str: 'Date', width: 50 },
      { x: 85, str: 'Narration', width: 200 },
      { x: 295, str: 'Chq/Ref No', width: 65 },
      { x: 375, str: 'Withdrawal (Dr)/ Deposit (Cr)', width: 110 },
      { x: 500, str: 'Balance', width: 75 },
    ]),
    makeLine(1, 692, [
      { x: 25, str: '04-11-2026' },
      { x: 85, str: 'UPI/BLINKIT/630811223344/Groceries' },
      { x: 295, str: '630811223344' },
      { x: 395, str: '1,250.00(Dr)' },
      { x: 505, str: '48,750.00(Cr)' },
    ]),
    makeLine(1, 672, [
      { x: 25, str: '08-11-2026' },
      { x: 85, str: 'IMPS/631299887766/PRIYA NAIR/Refund' },
      { x: 295, str: '631299887766' },
      { x: 395, str: '6,250.00(Cr)' },
      { x: 505, str: '55,000.00(Cr)' },
    ]),
    makeLine(2, 740, [{ x: 30, str: 'KOTAK MAHINDRA BANK LIMITED' }]),
    makeLine(2, 715, [
      { x: 25, str: '14-11-2026' },
      { x: 85, str: 'UPI/APOLLO PHARMACY/631844556677' },
      { x: 295, str: '631844556677' },
      { x: 395, str: '950.00' },
      { x: 445, str: 'DR' },
      { x: 505, str: '54,050.00 Cr' },
    ]),
    makeLine(2, 680, [{ x: 30, str: 'Closing Balance 54,050.00 Cr' }]),
  ];

  const res = parsePdfPositionedLines(lines, 'acc_kotak', new Set(), undefined, 2);

  assert.equal(res.diagnostics.detectedBank, 'KOTAK');
  assert.equal(res.rows.length, 3);
  assert.equal(res.rows[0].debit, 1250);
  assert.equal(res.rows[0].credit, 0);
  assert.equal(res.rows[1].credit, 6250);
  assert.equal(res.rows[1].debit, 0);
  assert.equal(res.rows[2].debit, 950);
  assert.equal(res.rows[2].credit, 0);
  assert.equal(res.diagnostics.balanceReconciliation.status, 'matched');
});

// ---------------------------------------------------------------------------
// 6. Generic / Unknown Bank Fallback: ISO & US-month dates, signed amounts,
//    embedded narration decimal numbers ("INV 12.50"), amounts on line 2
// ---------------------------------------------------------------------------
test('Generic fallback parser handles unfamiliar layouts, signed amounts, embedded narration decimals, and second-line amounts', () => {
  const lines: PdfPositionedLine[] = [
    { pageNum: 1, y: 770, text: 'HORIZON COOPERATIVE BANK', items: [] },
    { pageNum: 1, y: 750, text: 'Opening Balance: 10,000.00', items: [] },
    { pageNum: 1, y: 730, text: 'Date Description Amount Balance', items: [] },
    // ISO date + embedded narration decimal number ("INV 12.50") + negative signed debit
    {
      pageNum: 1,
      y: 705,
      text: '2026-11-01 POS ACME CAFE INV 12.50 -450.00 9,550.00',
      items: [],
    },
    // Month-first date + positive signed credit
    {
      pageNum: 1,
      y: 685,
      text: 'Nov 04, 2026 NEFT CR PAYROLL BONUS +25,000.00 34,550.00',
      items: [],
    },
    // Multi-line row where amounts appear ONLY on line 2 (parenthesized debit)
    {
      pageNum: 1,
      y: 665,
      text: '09 Nov, 2026 UPI/DR/631344556677/ZEPTOMART GROCERIES',
      items: [],
    },
    {
      pageNum: 1,
      y: 653,
      text: 'Indiranagar Delivery (1,550.00) 33,000.00',
      items: [],
    },
    { pageNum: 1, y: 620, text: 'Closing Balance: 33,000.00', items: [] },
  ];

  const res = parsePdfPositionedLines(lines, 'acc_generic', new Set(), undefined, 1);

  assert.equal(res.diagnostics.detectedBank, 'GENERIC');
  assert.equal(res.rows.length, 3);
  assert.equal(res.rows[0].date, '2026-11-01');
  assert.equal(res.rows[0].debit, 450);
  assert.equal(res.rows[0].credit, 0);
  assert.ok(res.rows[0].originalNarration.includes('INV 12.50'));
  assert.equal(res.rows[1].date, '2026-11-04');
  assert.equal(res.rows[1].credit, 25000);
  assert.equal(res.rows[2].date, '2026-11-09');
  assert.equal(res.rows[2].debit, 1550);
  assert.ok(res.rows[2].originalNarration.includes('Indiranagar Delivery'));
  assert.equal(res.diagnostics.balanceReconciliation.status, 'matched');
});

// ---------------------------------------------------------------------------
// 7. Validation, Unrecognized Row Capture & Balance Reconciliation Mismatch
// ---------------------------------------------------------------------------
test('Parser never silently discards unrecognized rows, flags dual debit+credit, and detects balance mismatch', () => {
  const lines: PdfPositionedLine[] = [
    makeLine(1, 760, [{ x: 30, str: 'HDFC BANK LIMITED' }]),
    makeLine(1, 740, [{ x: 30, str: 'Opening Balance 50,000.00' }]),
    makeLine(1, 720, [
      { x: 30, str: 'Date', width: 45 },
      { x: 85, str: 'Narration', width: 170 },
      { x: 380, str: 'Debit', width: 55 },
      { x: 450, str: 'Credit', width: 55 },
      { x: 520, str: 'Balance', width: 65 },
    ]),
    // Valid row 1
    makeLine(1, 695, [
      { x: 30, str: '01/11/2026' },
      { x: 85, str: 'UPI-SWIGGY-swiggy@icici' },
      { x: 380, str: '1,000.00' },
      { x: 520, str: '49,000.00' },
    ]),
    // Corrupted row: BOTH debit and credit positive!
    makeLine(1, 675, [
      { x: 30, str: '02/11/2026' },
      { x: 85, str: 'CORRUPTED DUAL AMOUNT ROW' },
      { x: 380, str: '500.00' },
      { x: 450, str: '200.00' },
      { x: 520, str: '48,700.00' },
    ]),
    // Unrecognized row A: valid date, missing amount completely
    makeLine(1, 655, [
      { x: 30, str: '03/11/2026' },
      { x: 85, str: 'UPI-BROKEN-ROW-WITH-NO-AMOUNT' },
    ]),
    // Valid row 3 (with balance jump of ₹2,000 simulating a missing transaction)
    makeLine(1, 635, [
      { x: 30, str: '05/11/2026' },
      { x: 85, str: 'UPI-ZOMATO-zomato@hdfcbank' },
      { x: 380, str: '500.00' },
      { x: 520, str: '46,500.00' },
    ]),
    // Unrecognized row B: has monetary amounts after an already-complete row, but NO date
    makeLine(1, 615, [
      { x: 85, str: 'ORPHAN UNDATED DEBIT ENTRY' },
      { x: 380, str: '750.00' },
      { x: 520, str: '45,750.00' },
    ]),
    makeLine(1, 585, [{ x: 30, str: 'Closing Balance 46,500.00' }]),
  ];

  const res = parsePdfPositionedLines(lines, 'acc_val', new Set(), undefined, 1);

  assert.equal(res.rows.length, 3);
  assert.equal(res.diagnostics.validCount, 2);
  assert.equal(res.diagnostics.invalidCount, 1);

  // Dual debit + credit caught & deselected
  const badRow = res.rows[1];
  assert.ok(badRow.validationErrors.includes('Both debit and credit populated'));
  assert.equal(badRow.selected, false);

  // Neither unrecognized row was silently discarded!
  assert.equal(res.diagnostics.unrecognizedRows.length, 2);
  assert.ok(
    res.diagnostics.unrecognizedRows.some((u) =>
      u.rawText.includes('UPI-BROKEN-ROW-WITH-NO-AMOUNT')
    )
  );
  assert.ok(
    res.diagnostics.unrecognizedRows.some((u) =>
      u.rawText.includes('ORPHAN UNDATED DEBIT ENTRY')
    )
  );

  // Balance mismatch detected
  assert.equal(res.diagnostics.balanceReconciliation.status, 'mismatch');
  assert.ok(Math.abs(res.diagnostics.balanceReconciliation.discrepancy ?? 0) > 1);

  // Fixing inline via recomputePreviewDuplicates clears validation error when credit set to 0
  const fixed = recomputePreviewDuplicates(
    [{ ...badRow, credit: 0, selected: true }],
    'acc_val',
    new Set()
  );
  assert.equal(fixed[0].validationErrors.length, 0);
  assert.equal(fixed[0].selected, true);
});

// ---------------------------------------------------------------------------
// 8. CSV & Excel (.xlsx + TSV .xls) Regression & Exact Narration Preservation
// ---------------------------------------------------------------------------
test('CSV and Excel (.xlsx & SBI TSV .xls) imports remain intact, preserve exact originalNarration, and compute diagnostics', () => {
  // 8A. HDFC CSV with metadata header rows + exact originalNarration check
  const hdfcCsv = [
    'Account Statement',
    'Account No,50100239481209',
    '',
    'Date,Narration,Chq./Ref.No.,Value Dt,Withdrawal Amt.,Deposit Amt.,Closing Balance',
    '02/11/2026,NEFT CR-INFOSYS LTD-SALARY,HDFCN26306019284,02/11/2026,,135000.00,318450.00',
    '03/11/2026,UPI-ZOMATO-zomato@hdfcbank,630719283746,03/11/2026,540.00,,317910.00',
    '05/11/2026,IMPS-SELF TRANSFER,630911223344,05/11/2026,25000.00,,292910.00',
    ',UNRECOGNIZED GARBAGE LINE,,,,',
  ].join('\n');

  const csvTab = parseCsvText(hdfcCsv);
  const csvMap = inferColumnMapping(csvTab.headers, 'HDFC');
  const csvRes = buildPreviewRowsFromTabularWithDiagnostics({
    rows: csvTab.rows,
    mapping: csvMap,
    accountId: 'acc_csv',
    existingHashes: new Set(),
    fileType: 'csv',
    bankPreset: 'HDFC',
  });

  assert.equal(csvRes.rows.length, 3);
  assert.equal(csvRes.rows[0].originalNarration, 'NEFT CR-INFOSYS LTD-SALARY');
  assert.equal(csvRes.rows[0].referenceNo, 'HDFCN26306019284');
  assert.equal(csvRes.diagnostics.balanceReconciliation.status, 'matched');
  assert.equal(csvRes.diagnostics.unrecognizedRows.length, 1);

  // Duplicate detection on re-import
  const existingHashes = new Set(csvRes.rows.map((r) => r.dedupeHash));
  const csvReimport = buildPreviewRowsFromTabularWithDiagnostics({
    rows: csvTab.rows,
    mapping: csvMap,
    accountId: 'acc_csv',
    existingHashes,
    fileType: 'csv',
    bankPreset: 'HDFC',
  });
  assert.equal(csvReimport.diagnostics.duplicateCount, 3);
  assert.ok(csvReimport.rows.every((r) => r.isDuplicate && !r.selected));

  // 8B. Real .xlsx Workbook (Kotak combined Amount + Dr/Cr column + Excel Date objects)
  const wb = XLSX.utils.book_new();
  const wsData = [
    ['Kotak Mahindra Bank Statement'],
    ['Sl No', 'Transaction Date', 'Description', 'Chq / Ref No', 'Amount', 'Dr / Cr', 'Balance', 'Dr / Cr'],
    [1, new Date(Date.UTC(2026, 10, 1)), 'UPI/SWIGGY/630519284011', '630519284011', 650, 'DR', 49350, 'CR'],
    [2, new Date(Date.UTC(2026, 10, 4)), 'NEFT/SALARY CREDIT', 'KKBKN26308001122', 85000, 'CR', 134350, 'CR'],
    [3, '07-11-2026', 'POS/INDIAN OIL FUEL', '', '2,350.00', 'DR', '1,32,000.00', 'CR'],
  ];
  const ws = XLSX.utils.aoa_to_sheet(wsData);
  XLSX.utils.book_append_sheet(wb, ws, 'Statement');
  const xlsxOut = XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;

  const xlsxTab = parseExcelBuffer(xlsxOut);
  const xlsxMap = inferColumnMapping(xlsxTab.headers, 'KOTAK');
  const xlsxRes = buildPreviewRowsFromTabularWithDiagnostics({
    rows: xlsxTab.rows,
    mapping: xlsxMap,
    accountId: 'acc_xlsx',
    existingHashes: new Set(),
    fileType: 'xlsx',
    bankPreset: 'KOTAK',
  });

  assert.equal(xlsxRes.rows.length, 3);
  assert.equal(xlsxRes.rows[0].date, '2026-11-01');
  assert.equal(xlsxRes.rows[0].debit, 650);
  assert.equal(xlsxRes.rows[0].originalNarration, 'UPI/SWIGGY/630519284011');
  assert.equal(xlsxRes.rows[1].credit, 85000);
  assert.equal(xlsxRes.rows[2].debit, 2350);
  assert.equal(xlsxRes.diagnostics.balanceReconciliation.status, 'matched');

  // 8C. SBI TSV saved with .xls extension
  const sbiTsv = [
    'Account Name\tSavings Account',
    'Txn Date\tValue Date\tDescription\tRef No./Cheque No.\tDebit\tCredit\tBalance',
    '01 Nov 2026\t01 Nov 2026\tTO TRANSFER-UPI/DR/630519284011/SWIGGY\t630519284011\t1,250.00\t\t1,63,025.00',
    '04 Nov 2026\t04 Nov 2026\tBY TRANSFER-IMPS/630811223344/REFUND\t630811223344\t\t5,000.00\t1,68,025.00',
  ].join('\n');
  const tsvBuf = new TextEncoder().encode(sbiTsv).buffer;
  const tsvTab = parseExcelBuffer(tsvBuf);
  const tsvMap = inferColumnMapping(tsvTab.headers, 'SBI');
  const tsvRes = buildPreviewRowsFromTabularWithDiagnostics({
    rows: tsvTab.rows,
    mapping: tsvMap,
    accountId: 'acc_tsv',
    existingHashes: new Set(),
    fileType: 'xls',
    bankPreset: 'SBI',
  });

  assert.equal(tsvRes.rows.length, 2);
  assert.equal(tsvRes.rows[0].debit, 1250);
  assert.equal(tsvRes.rows[1].credit, 5000);
  assert.equal(tsvRes.diagnostics.balanceReconciliation.status, 'matched');
});

// ---------------------------------------------------------------------------
// 9. Real Binary Multi-Page PDF via pdfjs-dist End-to-End Test
// ---------------------------------------------------------------------------
test('Real binary 2-page PDF extracts every transaction end-to-end through pdfjs-dist + spatial reconstructor', async () => {
  const pdfBytes = buildMinimalMultiPagePdf([
    // Page 1
    [
      { x: 30, y: 760, size: 11, text: 'HDFC BANK LIMITED' },
      { x: 30, y: 744, size: 9, text: 'Account No: 50100239481209   IFSC: HDFC0000240' },
      { x: 30, y: 728, size: 9, text: 'Opening Balance 1,00,000.00' },
      { x: 30, y: 706, size: 9, text: 'Date' },
      { x: 95, y: 706, size: 9, text: 'Narration' },
      { x: 360, y: 706, size: 9, text: 'Withdrawal Amt.' },
      { x: 445, y: 706, size: 9, text: 'Deposit Amt.' },
      { x: 525, y: 706, size: 9, text: 'Closing Balance' },
      // Row 1
      { x: 30, y: 686, size: 9, text: '01/11/2026' },
      { x: 95, y: 686, size: 9, text: 'UPI-SWIGGY-swiggy@icici-630519284011' },
      { x: 365, y: 686, size: 9, text: '750.00' },
      { x: 525, y: 686, size: 9, text: '99,250.00' },
      // Row 2 (multi-line)
      { x: 30, y: 666, size: 9, text: '03/11/2026' },
      { x: 95, y: 666, size: 9, text: 'NEFT CR-ACME TECH PVT LTD-SALARY' },
      { x: 445, y: 666, size: 9, text: '90,000.00' },
      { x: 525, y: 666, size: 9, text: '1,89,250.00' },
      { x: 95, y: 655, size: 9, text: 'UTR HDFCN26307019284 NOV PAYROLL' },
      // Row 3
      { x: 30, y: 635, size: 9, text: '06/11/2026' },
      { x: 95, y: 635, size: 9, text: 'ATW-438628XXXXXX9012-HDFC ATM' },
      { x: 365, y: 635, size: 9, text: '5,000.00' },
      { x: 525, y: 635, size: 9, text: '1,84,250.00' },
      { x: 260, y: 40, size: 8, text: 'Page 1 of 2' },
    ],
    // Page 2
    [
      { x: 30, y: 760, size: 11, text: 'HDFC BANK LIMITED' },
      { x: 30, y: 736, size: 9, text: 'Date' },
      { x: 95, y: 736, size: 9, text: 'Narration' },
      { x: 360, y: 736, size: 9, text: 'Withdrawal Amt.' },
      { x: 445, y: 736, size: 9, text: 'Deposit Amt.' },
      { x: 525, y: 736, size: 9, text: 'Closing Balance' },
      // Row 4
      { x: 30, y: 716, size: 9, text: '11/11/2026' },
      { x: 95, y: 716, size: 9, text: 'POS 438628XXXXXX9012 CROMA RETAIL' },
      { x: 365, y: 716, size: 9, text: '14,250.00' },
      { x: 525, y: 716, size: 9, text: '1,70,000.00' },
      // Row 5
      { x: 30, y: 696, size: 9, text: '18/11/2026' },
      { x: 95, y: 696, size: 9, text: 'IW CLG-CHQ NO 000981-SOCIETY DUES' },
      { x: 365, y: 696, size: 9, text: '10,000.00' },
      { x: 525, y: 696, size: 9, text: '1,60,000.00' },
      { x: 30, y: 660, size: 9, text: 'Closing Balance 1,60,000.00' },
      { x: 260, y: 40, size: 8, text: 'Page 2 of 2' },
    ],
  ]);

  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const pdf = await pdfjs.getDocument({
    data: pdfBytes,
    useWorkerFetch: false,
  }).promise;

  const rawPages: Array<{ pageNum: number; items: RawPdfTextItem[] }> = [];
  for (let p = 1; p <= pdf.numPages; p++) {
    const page = await pdf.getPage(p);
    const tc = await page.getTextContent();
    const pageItems: RawPdfTextItem[] = [];
    for (const item of tc.items) {
      if (!('str' in item) || !item.str.trim()) continue;
      const tx = item.transform;
      const height =
        (typeof item.height === 'number' && item.height > 1 ? item.height : 0) ||
        Math.hypot(tx[2], tx[3]) ||
        Math.abs(tx[3]) ||
        9;
      pageItems.push({
        x: tx[4],
        y: tx[5],
        width: typeof item.width === 'number' && item.width > 0 ? item.width : item.str.length * 5,
        height,
        str: item.str,
      });
    }
    rawPages.push({ pageNum: p, items: pageItems });
  }

  const lines = reconstructPdfPositionedLines(rawPages);
  const res = parsePdfPositionedLines(lines, 'acc_real_pdf', new Set(), undefined, pdf.numPages);

  assert.equal(pdf.numPages, 2);
  assert.equal(res.diagnostics.totalPages, 2);
  assert.equal(res.diagnostics.detectedBank, 'HDFC');
  assert.equal(res.rows.length, 5);
  assert.deepEqual(
    res.rows.map((r) => ({ date: r.date, debit: r.debit, credit: r.credit, balance: r.balance })),
    [
      { date: '2026-11-01', debit: 750, credit: 0, balance: 99250 },
      { date: '2026-11-03', debit: 0, credit: 90000, balance: 189250 },
      { date: '2026-11-06', debit: 5000, credit: 0, balance: 184250 },
      { date: '2026-11-11', debit: 14250, credit: 0, balance: 170000 },
      { date: '2026-11-18', debit: 10000, credit: 0, balance: 160000 },
    ]
  );
  assert.ok(res.rows[1].originalNarration.includes('UTR HDFCN26307019284 NOV PAYROLL'));
  assert.equal(res.diagnostics.balanceReconciliation.status, 'matched');
});

// ---------------------------------------------------------------------------
// 10. Flexible Date Parsing Coverage
// ---------------------------------------------------------------------------
test('parseFlexibleDate supports Indian, ISO, US-month, compact, timestamped, and Excel serial dates', () => {
  assert.equal(parseFlexibleDate('05/11/2026'), '2026-11-05');
  assert.equal(parseFlexibleDate('05-11-26'), '2026-11-05');
  assert.equal(parseFlexibleDate('2026-11-05'), '2026-11-05');
  assert.equal(parseFlexibleDate('05 Nov 2026'), '2026-11-05');
  assert.equal(parseFlexibleDate('05Nov2026'), '2026-11-05');
  assert.equal(parseFlexibleDate('Nov 05, 2026'), '2026-11-05');
  assert.equal(parseFlexibleDate('05/11/2026 14:32:10'), '2026-11-05');
  assert.equal(parseFlexibleDate(46331), '2026-11-05');
  assert.equal(parseFlexibleDate('31/02/2026'), null);
  assert.equal(parseFlexibleDate('not-a-date'), null);
});

// ---------------------------------------------------------------------------
// 11. PNB Multi-Page PDF: Leading Sr No, Dr/Cr BEFORE Amount, Particulars AFTER Balance
// ---------------------------------------------------------------------------
test('PNB multi-page PDF handles Dr/Cr column before Amount and Particulars positioned to the right of Balance', () => {
  const lines: PdfPositionedLine[] = [
    makeLine(1, 770, [{ x: 30, str: 'PUNJAB NATIONAL BANK' }]),
    makeLine(1, 755, [{ x: 30, str: 'IFSC: PUNB0012300   Account No: 0123000100998877' }]),
    makeLine(1, 735, [{ x: 30, str: 'Opening Balance : 60,000.00 Cr.' }]),
    makeLine(1, 715, [
      { x: 25, str: 'Sr No', width: 25 },
      { x: 58, str: 'Date', width: 52 },
      { x: 118, str: 'Instrument ID', width: 65 },
      { x: 195, str: 'Dr/Cr', width: 32 },
      { x: 240, str: 'Amount', width: 60 },
      { x: 315, str: 'Balance', width: 70 },
      { x: 405, str: 'Particulars', width: 170 },
    ]),
    makeLine(1, 692, [
      { x: 25, str: '1' },
      { x: 58, str: '02/11/2026' },
      { x: 118, str: '630611223344' },
      { x: 195, str: 'DR' },
      { x: 240, str: '2,500.00' },
      { x: 315, str: '57,500.00 Cr.' },
      { x: 405, str: 'UPI/DR/630611223344/DMART SUPERMARKET' },
    ]),
    makeLine(1, 672, [
      { x: 25, str: '2' },
      { x: 58, str: '06/11/2026' },
      { x: 118, str: 'PUNBN26310001122' },
      { x: 195, str: 'CR' },
      { x: 240, str: '12,500.00' },
      { x: 315, str: '70,000.00 Cr.' },
      { x: 405, str: 'NEFT/CR/DIVIDEND PAYOUT' },
    ]),
    makeLine(2, 740, [{ x: 30, str: 'PUNJAB NATIONAL BANK' }]),
    makeLine(2, 715, [
      { x: 25, str: '3' },
      { x: 58, str: '12/11/2026' },
      { x: 118, str: '000721' },
      { x: 195, str: 'DR' },
      { x: 240, str: '4,000.00' },
      { x: 315, str: '66,000.00 Cr.' },
      { x: 405, str: 'BY CLG CHQ NO 000721 ELECTRICITY' },
    ]),
    makeLine(2, 680, [{ x: 30, str: 'Closing Balance : 66,000.00 Cr.' }]),
  ];

  const res = parsePdfPositionedLines(lines, 'acc_pnb', new Set(), undefined, 2);

  assert.equal(res.diagnostics.detectedBank, 'PNB');
  assert.equal(res.rows.length, 3);
  assert.equal(res.rows[0].debit, 2500);
  assert.equal(res.rows[0].credit, 0);
  assert.equal(res.rows[0].originalNarration, 'UPI/DR/630611223344/DMART SUPERMARKET');
  assert.equal(res.rows[1].credit, 12500);
  assert.equal(res.rows[1].debit, 0);
  assert.equal(res.rows[1].originalNarration, 'NEFT/CR/DIVIDEND PAYOUT');
  assert.equal(res.rows[2].debit, 4000);
  assert.equal(res.rows[2].transactionType, 'CHEQUE');
  assert.equal(res.diagnostics.balanceReconciliation.status, 'matched');
});

// ---------------------------------------------------------------------------
// 12. 3-Page High-Volume Statement (12 Transactions) + Vertically-Centered Pre-Date Prefix
// ---------------------------------------------------------------------------
test('3-page PDF extracts all 12 transactions without stopping early and stitches pre-date vertically-centered narration', () => {
  const lines: PdfPositionedLine[] = [
    makeLine(1, 770, [{ x: 30, str: 'HDFC BANK LIMITED' }]),
    makeLine(1, 750, [{ x: 30, str: 'Opening Balance 2,00,000.00' }]),
    makeLine(1, 730, [
      { x: 30, str: 'Date', width: 45 },
      { x: 85, str: 'Narration', width: 220 },
      { x: 360, str: 'Withdrawal Amt.', width: 65 },
      { x: 440, str: 'Deposit Amt.', width: 65 },
      { x: 520, str: 'Closing Balance', width: 65 },
    ]),
  ];

  let runningBal = 200000;
  for (let i = 1; i <= 12; i++) {
    const pageNum = Math.ceil(i / 4);
    const slotInPage = (i - 1) % 4;
    if (pageNum > 1 && slotInPage === 0) {
      lines.push(makeLine(pageNum, 770, [{ x: 30, str: 'HDFC BANK LIMITED' }]));
      lines.push(makeLine(pageNum, 750, [{ x: 30, str: `Page ${pageNum} of 3` }]));
    }
    const baseY = 700 - slotInPage * 45;
    const day = String(i * 2).padStart(2, '0');
    const isCredit = i % 4 === 0;
    const amt = isCredit ? 10000 : 1000 + i * 100;
    runningBal = isCredit ? runningBal + amt : runningBal - amt;

    if (i === 2) {
      // Vertically-centered row: narration prefix appears 1 line ABOVE the date!
      lines.push(makeLine(pageNum, baseY + 10, [{ x: 85, str: 'UPI-STARBUCKS COFFEE INDIA' }]));
      lines.push(
        makeLine(pageNum, baseY, [
          { x: 30, str: `${day}/11/2026` },
          { x: 85, str: 'starbucks@hdfcbank-630411223344' },
          { x: 360, str: amt.toFixed(2) },
          { x: 520, str: runningBal.toFixed(2) },
        ])
      );
      lines.push(makeLine(pageNum, baseY - 10, [{ x: 85, str: 'MG ROAD BENGALURU' }]));
    } else {
      lines.push(
        makeLine(pageNum, baseY, [
          { x: 30, str: `${day}/11/2026` },
          {
            x: 85,
            str: isCredit
              ? `NEFT CR-CLIENT MILESTONE ${i}-HDFCN26300000${i}`
              : `UPI-MERCHANT ${i}-merchant${i}@icici-6300000000${String(i).padStart(2, '0')}`,
          },
          ...(isCredit
            ? [{ x: 440, str: amt.toFixed(2) }]
            : [{ x: 360, str: amt.toFixed(2) }]),
          { x: 520, str: runningBal.toFixed(2) },
        ])
      );
    }
  }
  lines.push(makeLine(3, 450, [{ x: 30, str: `Closing Balance ${runningBal.toFixed(2)}` }]));

  const res = parsePdfPositionedLines(lines, 'acc_3page', new Set(), undefined, 3);

  assert.equal(res.diagnostics.totalPages, 3);
  assert.equal(res.rows.length, 12);
  assert.equal(res.diagnostics.validCount, 12);
  assert.ok(res.rows[1].originalNarration.includes('UPI-STARBUCKS COFFEE INDIA'));
  assert.ok(res.rows[1].originalNarration.includes('MG ROAD BENGALURU'));
  assert.equal(res.diagnostics.balanceReconciliation.status, 'matched');
  assert.equal(res.diagnostics.balanceReconciliation.discrepancy, 0);
});

// ---------------------------------------------------------------------------
// 13. Slice Bank Multi-Page PDF: Exact User Examples, Apostrophe Dates, -₹ Debits,
//     Indian Lakh Currency, Split PDF.js Tokens, Multi-line Wrapping & Non-HDFC Detection
// ---------------------------------------------------------------------------
test('Slice Bank multi-page PDF detects SLICE (not HDFC), parses all exact examples, negative -₹ debits, ₹1,67,410.80 formatting, and reconciles balance', () => {
  // Also test raw PDF.js split tokens ("-" + "₹" + "2,000") via reconstructPdfPositionedLines
  const rawPages: Array<{ pageNum: number; items: RawPdfTextItem[] }> = [
    {
      pageNum: 1,
      items: [
        { x: 30, y: 775, width: 120, height: 11, str: 'slice savings account' },
        { x: 30, y: 760, width: 220, height: 8, str: 'North East Small Finance Bank Ltd. · Account Statement' },
        { x: 30, y: 745, width: 190, height: 8, str: 'Opening Balance ₹2,008.83' },
        // Column headers
        { x: 30, y: 720, width: 45, height: 8, str: 'Date' },
        { x: 92, y: 720, width: 170, height: 8, str: 'Description' },
        { x: 295, y: 720, width: 85, height: 8, str: 'Transaction ID' },
        { x: 410, y: 720, width: 65, height: 8, str: 'Amount' },
        { x: 500, y: 720, width: 65, height: 8, str: 'Balance' },

        // Exact User Example 1: Interest Credit
        { x: 30, y: 695, width: 42, height: 8, str: "01 Sep '26" },
        { x: 92, y: 695, width: 165, height: 8, str: 'Interest Cr. for 31-Aug-2026' },
        { x: 295, y: 695, width: 85, height: 8, str: '20260901133776201' },
        { x: 415, y: 695, width: 30, height: 8, str: '₹0.29' },
        { x: 505, y: 695, width: 48, height: 8, str: '₹2,009.12' },

        // Exact User Example 2: UPI-Debit with split "-", "₹", "2,000" chunks & counterparty "-SBI"
        { x: 30, y: 672, width: 42, height: 8, str: "01 Sep '26" },
        { x: 92, y: 672, width: 185, height: 8, str: 'UPI-Debit-624454175813-Abhigyan Gupta-SBI' },
        { x: 295, y: 672, width: 85, height: 8, str: '20260901775423301' },
        { x: 412, y: 672, width: 4, height: 8, str: '-' },
        { x: 416.5, y: 672, width: 5, height: 8, str: '₹' },
        { x: 422, y: 672, width: 24, height: 8, str: '2,000' },
        { x: 505, y: 672, width: 32, height: 8, str: '₹9.12' },

        // Exact User Example 3: UPI-Credit with counterparty "-BKID0" & whole rupee ₹1,400
        { x: 30, y: 649, width: 42, height: 8, str: "02 Sep '26" },
        { x: 92, y: 649, width: 185, height: 8, str: 'UPI-Credit-624540225534-RAJAT SONI-BKID0' },
        { x: 295, y: 649, width: 80, height: 8, str: '2026090216667301' },
        { x: 415, y: 649, width: 34, height: 8, str: '₹1,400' },
        { x: 505, y: 649, width: 48, height: 8, str: '₹1,409.12' },

        { x: 260, y: 38, width: 55, height: 7, str: 'Page 1 of 2' },
      ],
    },
    {
      pageNum: 2,
      items: [
        { x: 30, y: 775, width: 120, height: 11, str: 'slice savings account' },
        { x: 30, y: 745, width: 45, height: 8, str: 'Date' },
        { x: 92, y: 745, width: 170, height: 8, str: 'Description' },
        { x: 295, y: 745, width: 85, height: 8, str: 'Transaction ID' },
        { x: 410, y: 745, width: 65, height: 8, str: 'Amount' },
        { x: 500, y: 745, width: 65, height: 8, str: 'Balance' },

        // Row 4: Large Indian lakh credit ₹1,67,410.80 with HDFC counterparty in narration + multi-line wrap
        { x: 30, y: 718, width: 42, height: 8, str: "05 Sep '26" },
        { x: 92, y: 718, width: 185, height: 8, str: 'NEFT-Credit-ACME TECHNOLOGIES-HDFC0000240' },
        { x: 295, y: 718, width: 85, height: 8, str: '20260905998811223' },
        { x: 410, y: 718, width: 58, height: 8, str: '₹1,67,410.80' },
        { x: 500, y: 718, width: 60, height: 8, str: '₹1,68,819.92' },
        { x: 92, y: 707, width: 145, height: 8, str: 'Monthly Retainer Payout Sep 2026' },

        // Row 5: Multi-line UPI debit with missing reference ID
        { x: 30, y: 684, width: 42, height: 8, str: "08 Sep '26" },
        { x: 92, y: 684, width: 175, height: 8, str: 'UPI-Debit-625112349876-SWIGGY INSTAMART' },
        { x: 412, y: 684, width: 42, height: 8, str: '-₹1,409.12' },
        { x: 500, y: 684, width: 60, height: 8, str: '₹1,67,410.80' },
        { x: 92, y: 673, width: 130, height: 8, str: 'HDFC0000123 Groceries Order' },

        { x: 30, y: 640, width: 165, height: 8, str: 'Closing Balance ₹1,67,410.80' },
        { x: 260, y: 38, width: 55, height: 7, str: 'Page 2 of 2' },
      ],
    },
  ];

  const lines = reconstructPdfPositionedLines(rawPages);
  // Even with NO bank hint (or a stale filename), Slice must be detected as SLICE (NEVER HDFC!)
  const res = parsePdfPositionedLines(lines, 'acc_slice', new Set(), undefined, 2);

  assert.equal(res.diagnostics.detectedBank, 'SLICE');
  assert.equal(res.diagnostics.totalPages, 2);
  assert.equal(res.diagnostics.pagesProcessed, 2);
  assert.equal(res.rows.length, 5);
  assert.equal(res.diagnostics.validCount, 5);
  assert.equal(res.diagnostics.invalidCount, 0);
  assert.equal(res.diagnostics.unrecognizedRows.length, 0);
  assert.equal(
    res.diagnostics.totalRowsDetected,
    res.diagnostics.successfullyParsed + res.diagnostics.unrecognizedRows.length
  );

  // Example 1: Interest Cr. ₹0.29 -> credit, balance ₹2,009.12
  assert.equal(res.rows[0].date, '2026-09-01');
  assert.equal(res.rows[0].credit, 0.29);
  assert.equal(res.rows[0].debit, 0);
  assert.equal(res.rows[0].balance, 2009.12);
  assert.equal(res.rows[0].referenceNo, '20260901133776201');
  assert.equal(res.rows[0].beneficiary, 'Interest Credit');

  // Example 2: UPI-Debit -₹2,000 -> debit, balance ₹9.12
  assert.equal(res.rows[1].date, '2026-09-01');
  assert.equal(res.rows[1].debit, 2000);
  assert.equal(res.rows[1].credit, 0);
  assert.equal(res.rows[1].balance, 9.12);
  assert.equal(res.rows[1].referenceNo, '20260901775423301');
  assert.equal(res.rows[1].beneficiary, 'Abhigyan Gupta');
  assert.equal(res.rows[1].transactionType, 'UPI');

  // Example 3: UPI-Credit ₹1,400 -> credit, balance ₹1,409.12
  assert.equal(res.rows[2].date, '2026-09-02');
  assert.equal(res.rows[2].credit, 1400);
  assert.equal(res.rows[2].debit, 0);
  assert.equal(res.rows[2].balance, 1409.12);
  assert.equal(res.rows[2].referenceNo, '2026090216667301');
  assert.equal(res.rows[2].beneficiary, 'Rajat Soni');
  assert.equal(res.rows[2].transactionType, 'UPI');

  // Example 4: ₹1,67,410.80 Indian lakh formatting + wrapped narration
  assert.equal(res.rows[3].date, '2026-09-05');
  assert.equal(res.rows[3].credit, 167410.8);
  assert.equal(res.rows[3].balance, 168819.92);
  assert.ok(res.rows[3].originalNarration.includes('Monthly Retainer Payout Sep 2026'));

  // Example 5: Wrapped debit without ref ID
  assert.equal(res.rows[4].date, '2026-09-08');
  assert.equal(res.rows[4].debit, 1409.12);
  assert.equal(res.rows[4].balance, 167410.8);
  assert.ok(res.rows[4].originalNarration.includes('Groceries Order'));

  // Balance reconciliation matches ₹2,008.83 -> ₹1,67,410.80
  assert.equal(res.diagnostics.balanceReconciliation.status, 'matched');
  assert.equal(res.diagnostics.balanceReconciliation.discrepancy, 0);

  // Also test Slice raw text-only lines (no X-items) for all 3 exact supplied lines!
  const sliceTextOnly: PdfPositionedLine[] = [
    { pageNum: 1, y: 780, text: 'Statement Period: 01 Sep 2026 to 30 Sep 2026', items: [] },
    {
      pageNum: 1,
      y: 740,
      text: "01 Sep '26 Interest Cr. for 31-Aug-2026 20260901133776201 ₹0.29 ₹2,009.12",
      items: [],
    },
    {
      pageNum: 1,
      y: 720,
      text: "01 Sep '26 UPI-Debit-624454175813-Abhigyan Gupta-SBI 20260901775423301 -₹2,000 ₹9.12",
      items: [],
    },
    {
      pageNum: 1,
      y: 700,
      text: "02 Sep '26 UPI-Credit-624540225534-RAJAT SONI-BKID0 2026090216667301 ₹1,400 ₹1,409.12",
      items: [],
    },
  ];
  const textOnlyRes = parsePdfPositionedLines(sliceTextOnly, 'acc_slice_txt', new Set(), undefined, 1);
  assert.equal(textOnlyRes.diagnostics.detectedBank, 'SLICE');
  assert.equal(textOnlyRes.rows.length, 3);
  assert.equal(textOnlyRes.rows[0].credit, 0.29);
  assert.equal(textOnlyRes.rows[0].balance, 2009.12);
  assert.equal(textOnlyRes.rows[1].debit, 2000);
  assert.equal(textOnlyRes.rows[1].balance, 9.12);
  assert.equal(textOnlyRes.rows[2].credit, 1400);
  assert.equal(textOnlyRes.rows[2].balance, 1409.12);
  assert.equal(textOnlyRes.diagnostics.balanceReconciliation.status, 'matched');
});

// ---------------------------------------------------------------------------
// 14. Bank of India (BOI) Multi-Page PDF: Separate Debit/Credit, Leading Sr No,
//     Carried/Brought Forward Page Breaks, Variable Spacing & Multi-Line Wrapping
// ---------------------------------------------------------------------------
test('Bank of India (BOI) multi-page PDF extracts every transaction across 3 pages with Carried/Brought Forward breaks and reconciles balance', () => {
  const lines: PdfPositionedLine[] = [
    // Page 1
    makeLine(1, 775, [{ x: 30, str: 'BANK OF INDIA' }]),
    makeLine(1, 760, [{ x: 30, str: 'Star Connect Internet Banking · IFSC : BKID0004501' }]),
    makeLine(1, 745, [{ x: 30, str: 'Opening Balance : 45,000.00 Cr' }]),
    makeLine(1, 722, [
      { x: 24, str: 'Sr No', width: 26 },
      { x: 56, str: 'Txn Date', width: 52 },
      { x: 118, str: 'Particulars', width: 175 },
      { x: 305, str: 'Chq/Ref No', width: 55 },
      { x: 372, str: 'Debit', width: 55 },
      { x: 438, str: 'Credit', width: 55 },
      { x: 505, str: 'Balance', width: 70 },
    ]),
    // Row 1 (leading Sr No with dot "1.", multi-line wrapped UPI)
    makeLine(1, 698, [
      { x: 24, str: '1.' },
      { x: 56, str: '02-09-2026' },
      { x: 118, str: 'UPI/DR/624501928374/BIGBASKET GROCERIES' },
      { x: 305, str: '624501928374' },
      { x: 372, str: '2,450.50' },
      { x: 505, str: '42,549.50 Cr' },
    ]),
    makeLine(1, 687, [{ x: 118, str: 'bigbasket@icici HDFC0000104 Order #4421' }]),
    // Row 2 (credit with missing ref no, wider gap)
    makeLine(1, 655, [
      { x: 24, str: '2.' },
      { x: 56, str: '04-09-2026' },
      { x: 118, str: 'BY NEFT BKIDN26247001122 SALARY CREDIT' },
      { x: 438, str: '78,000.00' },
      { x: 505, str: '1,20,549.50 Cr' },
    ]),
    // Row 3 (ATM withdrawal)
    makeLine(1, 632, [
      { x: 24, str: '3.' },
      { x: 56, str: '07-09-2026' },
      { x: 118, str: 'ATM WDL BOI LINK ROAD MUMBAI' },
      { x: 305, str: 'ATM009912' },
      { x: 372, str: '10,000.00' },
      { x: 505, str: '1,10,549.50 Cr' },
    ]),
    // Intermediate page break Carried Forward (must NOT become a transaction or clobber final closing balance!)
    makeLine(1, 80, [{ x: 118, str: 'Carried Forward   1,10,549.50 Cr' }]),
    makeLine(1, 40, [{ x: 260, str: 'Page 1 of 3' }]),

    // Page 2
    makeLine(2, 775, [{ x: 30, str: 'BANK OF INDIA' }]),
    makeLine(2, 750, [{ x: 118, str: 'Brought Forward   1,10,549.50 Cr' }]),
    // Row 4 (no repeated table header on Page 2, vertically-centered pre-date narration)
    makeLine(2, 725, [{ x: 118, str: 'IMPS/P2A/625388776655/LANDLORD RENT' }]),
    makeLine(2, 714, [
      { x: 24, str: '4.' },
      { x: 56, str: '10-09-2026' },
      { x: 118, str: 'SBIN0001122 SEP 2026 FLAT 402' },
      { x: 305, str: '625388776655' },
      { x: 372, str: '24,000.00' },
      { x: 505, str: '86,549.50 Cr' },
    ]),
    // Row 5 (Cheque debit)
    makeLine(2, 686, [
      { x: 24, str: '5.' },
      { x: 56, str: '14-09-2026' },
      { x: 118, str: 'TO CLG CHQ NO 018824 ELECTRICITY BOARD' },
      { x: 305, str: '018824' },
      { x: 372, str: '3,549.50' },
      { x: 505, str: '83,000.00 Cr' },
    ]),
    makeLine(2, 80, [{ x: 118, str: 'Carried Forward   83,000.00 Cr' }]),
    makeLine(2, 40, [{ x: 260, str: 'Page 2 of 3' }]),

    // Page 3
    makeLine(3, 775, [{ x: 30, str: 'BANK OF INDIA' }]),
    makeLine(3, 750, [{ x: 118, str: 'Brought Forward   83,000.00 Cr' }]),
    // Row 6 (POS debit)
    makeLine(3, 720, [
      { x: 24, str: '6.' },
      { x: 56, str: '19-09-2026' },
      { x: 118, str: 'POS/RELIANCE FRESH SUPERMARKET' },
      { x: 372, str: '1,850.00' },
      { x: 505, str: '81,150.00 Cr' },
    ]),
    // Row 7 (RTGS credit)
    makeLine(3, 695, [
      { x: 24, str: '7.' },
      { x: 56, str: '24-09-2026' },
      { x: 118, str: 'RTGS CR BKIDR520260924001122 CONSULTING FEE' },
      { x: 305, str: 'BKIDR520260924001122' },
      { x: 438, str: '25,000.00' },
      { x: 505, str: '1,06,150.00 Cr' },
    ]),
    makeLine(3, 655, [{ x: 30, str: 'Closing Balance : 1,06,150.00 Cr' }]),
    makeLine(3, 40, [{ x: 260, str: 'Page 3 of 3' }]),
  ];

  const res = parsePdfPositionedLines(lines, 'acc_boi', new Set(), undefined, 3);

  assert.equal(res.diagnostics.detectedBank, 'BOI');
  assert.equal(res.diagnostics.totalPages, 3);
  assert.equal(res.diagnostics.pagesProcessed, 3);
  assert.equal(res.rows.length, 7);
  assert.equal(res.diagnostics.validCount, 7);
  assert.equal(res.diagnostics.invalidCount, 0);
  assert.equal(res.diagnostics.unrecognizedRows.length, 0);
  assert.equal(
    res.diagnostics.totalRowsDetected,
    res.diagnostics.successfullyParsed + res.diagnostics.unrecognizedRows.length
  );

  assert.equal(res.rows[0].debit, 2450.5);
  assert.ok(res.rows[0].originalNarration.includes('Order #4421'));
  assert.equal(res.rows[1].credit, 78000);
  assert.equal(res.rows[2].transactionType, 'ATM');
  assert.equal(res.rows[3].debit, 24000);
  assert.ok(res.rows[3].originalNarration.includes('LANDLORD RENT'));
  assert.equal(res.rows[4].transactionType, 'CHEQUE');
  assert.equal(res.rows[5].debit, 1850);
  assert.equal(res.rows[6].credit, 25000);
  assert.equal(res.rows[6].transactionType, 'RTGS');
  assert.equal(res.diagnostics.balanceReconciliation.status, 'matched');
  assert.equal(res.diagnostics.balanceReconciliation.closingBalance, 106150);
  assert.equal(res.diagnostics.balanceReconciliation.discrepancy, 0);
});

// ---------------------------------------------------------------------------
// 15. Bank of India (BOI) Mobile / Passbook Variant: Combined Amount + Dr/Cr
// ---------------------------------------------------------------------------
test('Bank of India (BOI) combined Amount + Dr/Cr PDF layout parses all rows accurately', () => {
  const lines: PdfPositionedLine[] = [
    makeLine(1, 770, [{ x: 30, str: 'BOI Mobile Passbook · BANK OF INDIA' }]),
    makeLine(1, 755, [{ x: 30, str: 'IFSC: BKID0001024   Opening Balance 20,000.00 Cr' }]),
    makeLine(1, 730, [
      { x: 25, str: 'Date', width: 52 },
      { x: 88, str: 'Particulars', width: 220 },
      { x: 330, str: 'Amount', width: 65 },
      { x: 405, str: 'Dr/Cr', width: 32 },
      { x: 455, str: 'Balance', width: 75 },
    ]),
    makeLine(1, 705, [
      { x: 25, str: '03/09/2026' },
      { x: 88, str: 'UPI/624611223344/ZOMATO MEDIA' },
      { x: 330, str: '620.00' },
      { x: 405, str: 'DR' },
      { x: 455, str: '19,380.00 Cr' },
    ]),
    makeLine(1, 685, [
      { x: 25, str: '06/09/2026' },
      { x: 88, str: 'IMPS/624999887766/CASHBACK CREDIT' },
      { x: 330, str: '1,620.00' },
      { x: 405, str: 'CR' },
      { x: 455, str: '21,000.00 Cr' },
    ]),
    makeLine(1, 650, [{ x: 30, str: 'Closing Balance 21,000.00 Cr' }]),
  ];

  const res = parsePdfPositionedLines(lines, 'acc_boi_mob', new Set(), undefined, 1);

  assert.equal(res.diagnostics.detectedBank, 'BOI');
  assert.equal(res.rows.length, 2);
  assert.equal(res.rows[0].debit, 620);
  assert.equal(res.rows[1].credit, 1620);
  assert.equal(res.diagnostics.balanceReconciliation.status, 'matched');
});

// ---------------------------------------------------------------------------
// 16. Bank Detection Isolation (No Counterparty Pollution, Never Defaults to HDFC)
//     & Manual Strategy Override
// ---------------------------------------------------------------------------
test('Bank detection ignores counterparty IFSCs in narrations, never defaults to HDFC, and respects manual override', () => {
  const unknownBankLines: PdfPositionedLine[] = [
    { pageNum: 1, y: 780, text: 'METRO URBAN COOPERATIVE BANK', items: [] },
    { pageNum: 1, y: 760, text: 'Date Description Amount Balance', items: [] },
    // Transaction narrations contain HDFC, SBI, and BOI counterparty IFSCs!
    {
      pageNum: 1,
      y: 730,
      text: '02/09/2026 UPI-HDFC BANK CREDIT CARD-HDFC0000240 -5,000.00 45,000.00',
      items: [],
    },
    {
      pageNum: 1,
      y: 710,
      text: '04/09/2026 UPI-RAJAT SONI-BKID0001024 +2,500.00 47,500.00',
      items: [],
    },
    {
      pageNum: 1,
      y: 690,
      text: '06/09/2026 UPI-ABHIGYAN-SBIN0004321 -1,500.00 46,000.00',
      items: [],
    },
  ];

  // Auto-detect must stay GENERIC — never misclassified as HDFC, SBI, or BOI!
  const autoDetected = detectBankFromPdfLines(unknownBankLines);
  assert.equal(autoDetected.bankCode, 'GENERIC');

  // Even when parsed with no hint, detectedBank must be GENERIC (not HDFC)
  const autoRes = parsePdfPositionedLines(unknownBankLines, 'acc_coop', new Set(), undefined, 1);
  assert.equal(autoRes.diagnostics.detectedBank, 'GENERIC');
  assert.equal(autoRes.rows.length, 3);

  // Manual override (forceBankStrategy: true) must strictly honor user choice
  const forcedRes = parsePdfPositionedLines(unknownBankLines, 'acc_coop', new Set(), 'BOI', 1, {
    forceBankStrategy: true,
  });
  assert.equal(forcedRes.diagnostics.detectedBank, 'BOI');
  assert.ok(forcedRes.diagnostics.strategyUsed.includes('Manual Override'));
});

// ---------------------------------------------------------------------------
// 17. Balance-Only Guard: Running Balance Alone Is Never Mistaken for Txn Amount
// ---------------------------------------------------------------------------
test('Row containing only a running balance in balanceX is routed to unrecognizedRows instead of fabricating a transaction amount', () => {
  const lines: PdfPositionedLine[] = [
    makeLine(1, 770, [{ x: 30, str: 'BANK OF INDIA' }]),
    makeLine(1, 745, [
      { x: 25, str: 'Date', width: 52 },
      { x: 90, str: 'Particulars', width: 200 },
      { x: 350, str: 'Debit', width: 55 },
      { x: 420, str: 'Credit', width: 55 },
      { x: 500, str: 'Balance', width: 65 },
    ]),
    // Valid row 1
    makeLine(1, 715, [
      { x: 25, str: '01/09/2026' },
      { x: 90, str: 'UPI/SWIGGY' },
      { x: 350, str: '500.00' },
      { x: 500, str: '19,500.00' },
    ]),
    // Broken row 2: has ONLY balance in balanceX (missing transaction amount!)
    makeLine(1, 690, [
      { x: 25, str: '02/09/2026' },
      { x: 90, str: 'TRUNCATED ROW MISSING AMOUNT' },
      { x: 500, str: '19,000.00' },
    ]),
  ];

  const res = parsePdfPositionedLines(lines, 'acc_guard', new Set(), undefined, 1);
  assert.equal(res.rows.length, 1);
  assert.equal(res.rows[0].debit, 500);
  assert.equal(res.diagnostics.unrecognizedRows.length, 1);
  assert.equal(res.diagnostics.unrecognizedRows[0].pageNum, 1);
  assert.ok(res.diagnostics.unrecognizedRows[0].rawText.includes('TRUNCATED ROW MISSING AMOUNT'));
  assert.equal(
    res.diagnostics.totalRowsDetected,
    res.diagnostics.successfullyParsed + res.diagnostics.unrecognizedRows.length
  );
});

// ---------------------------------------------------------------------------
// 18. OCR Output Normalization, Garbage Filtering & Low-Confidence Review Flagging
// ---------------------------------------------------------------------------
test('OCR normalization strips table borders without mutating amounts, rejects blank/garbage output, and flags low-confidence OCR rows for manual review', () => {
  // Border glyphs stripped, Unicode apostrophe & minus normalized, amounts preserved intact
  const cleaned = normalizeOcrLineText("│ 01 Sep ’26 │ UPI-Debit-624454175813-Abhigyan │ −₹2,000 │ ₹9.12 │");
  assert.equal(cleaned, "01 Sep '26 UPI-Debit-624454175813-Abhigyan -₹2,000 ₹9.12");

  // Blank / noise-only lines rejected
  assert.equal(isUsableOcrLine(normalizeOcrLineText('│ ─────── │   |  '), 90), false);
  assert.equal(isUsableOcrLine(normalizeOcrLineText('  a  '), 40), false);
  assert.equal(isUsableOcrLine(normalizeOcrLineText('garbled noise'), 15), false);
  assert.equal(isUsableOcrLine(cleaned, 82), true);

  // Blank/garbage OCR output produces 0 transactions (never fabricates rows)
  const emptyOcrRes = parsePdfPositionedLines([], 'acc_ocr_empty', new Set(), undefined, 2, {
    extractionMethod: 'ocr',
    pagesProcessed: 2,
    ocrPagesProcessed: 2,
    ocrAverageConfidence: 18,
  });
  assert.equal(emptyOcrRes.rows.length, 0);
  assert.equal(emptyOcrRes.diagnostics.extractionMethod, 'ocr');
  assert.ok(emptyOcrRes.diagnostics.parsingErrors.length > 0);

  // Low-confidence OCR row (< 75) is flagged isUncertainOcr and deselected for manual review;
  // high-confidence OCR row (>= 75) remains selected
  const ocrLines: PdfPositionedLine[] = [
    { pageNum: 1, y: 780, text: 'BANK OF INDIA', items: [], ocrConfidence: 92 },
    { pageNum: 1, y: 750, text: 'Opening Balance 10,000.00 Cr', items: [], ocrConfidence: 90 },
    {
      pageNum: 1,
      y: 720,
      text: normalizeOcrLineText('│ 01/09/2026 │ UPI/DR/SWIGGY │ 500.00 DR │ 9,500.00 Cr │'),
      items: [],
      ocrConfidence: 88,
    },
    {
      pageNum: 1,
      y: 695,
      text: normalizeOcrLineText('│ 03/09/2026 │ UPI/CR/REFUND │ 1,500.00 CR │ 11,000.00 Cr │'),
      items: [],
      ocrConfidence: 61,
    },
  ];
  const ocrRes = parsePdfPositionedLines(ocrLines, 'acc_ocr', new Set(), undefined, 1, {
    extractionMethod: 'ocr',
    pagesProcessed: 1,
    ocrPagesProcessed: 1,
    ocrAverageConfidence: 83,
  });

  assert.equal(ocrRes.diagnostics.detectedBank, 'BOI');
  assert.equal(ocrRes.diagnostics.extractionMethod, 'ocr');
  assert.equal(ocrRes.diagnostics.ocrAverageConfidence, 83);
  assert.equal(ocrRes.rows.length, 2);
  assert.equal(ocrRes.rows[0].debit, 500);
  assert.equal(ocrRes.rows[0].isUncertainOcr, false);
  assert.equal(ocrRes.rows[0].selected, true);
  assert.equal(ocrRes.rows[1].credit, 1500);
  assert.equal(ocrRes.rows[1].ocrConfidence, 61);
  assert.equal(ocrRes.rows[1].isUncertainOcr, true);
  assert.equal(ocrRes.rows[1].selected, false);
  assert.equal(ocrRes.diagnostics.balanceReconciliation.status, 'matched');

  // Apostrophe date coverage in parseFlexibleDate
  assert.equal(parseFlexibleDate("01 Sep '26"), '2026-09-01');
  assert.equal(parseFlexibleDate("02 Sep ’26"), '2026-09-02');
});

// ---------------------------------------------------------------------------
// 19. Visual Column Clustering & Manual Column Mapping (Separate + Combined)
// ---------------------------------------------------------------------------
test('Visual column clustering detects X-bands and parsePdfWithManualConfig extracts multi-page custom layouts accurately', () => {
  // Synthetic 2-page PDF with an unconventional column layout (Ref before Date, Credit before Debit)
  const lines: PdfPositionedLine[] = [
    makeLine(1, 770, [{ x: 30, str: 'REGIONAL CO-OP BANK STATEMENT' }]),
    makeLine(1, 745, [
      { x: 25, str: 'REF CODE', width: 55 },
      { x: 95, str: 'POST DT', width: 55 },
      { x: 165, str: 'NARRATIVE', width: 170 },
      { x: 350, str: 'INFLOW', width: 55 },
      { x: 420, str: 'OUTFLOW', width: 55 },
      { x: 495, str: 'NET BAL', width: 65 },
    ]),
    makeLine(1, 720, [
      { x: 25, str: 'OPEN-00' },
      { x: 95, str: '01/10/2026' },
      { x: 165, str: 'OPENING BALANCE B/F' },
      { x: 495, str: '25,000.00' },
    ]),
    makeLine(1, 700, [
      { x: 25, str: 'TXN-101' },
      { x: 95, str: '02/10/2026' },
      { x: 165, str: 'UPI PAYMENT GROCERY MART' },
      { x: 420, str: '1,250.00' },
      { x: 495, str: '23,750.00' },
    ]),
    makeLine(1, 690, [{ x: 165, str: 'ORDER REF 99182' }]),
    makeLine(1, 670, [
      { x: 25, str: 'TXN-102' },
      { x: 95, str: '04/10/2026' },
      { x: 165, str: 'NEFT CLIENT RETAINER' },
      { x: 350, str: '15,000.00' },
      { x: 495, str: '38,750.00' },
    ]),
    makeLine(1, 50, [{ x: 30, str: 'INTERNAL AUDIT FOOTER DO NOT IMPORT' }]),
    // Page 2
    makeLine(2, 720, [
      { x: 25, str: 'TXN-103' },
      { x: 95, str: '08/10/2026' },
      { x: 165, str: 'ATM CASH WITHDRAWAL' },
      { x: 420, str: '3,750.00' },
      { x: 495, str: '35,000.00' },
    ]),
    makeLine(2, 695, [
      { x: 25, str: 'CLOSE-00' },
      { x: 95, str: '31/10/2026' },
      { x: 165, str: 'CLOSING BALANCE C/F' },
      { x: 495, str: '35,000.00' },
    ]),
  ];

  // Visual columns should cluster cleanly into 6 distinct X-bands
  const clusters = detectPdfVisualColumns(lines);
  assert.ok(clusters.length >= 5, `Expected >=5 visual column clusters, got ${clusters.length}`);

  const config: PdfParserConfig = {
    id: 'cfg_custom_test',
    name: 'Regional Co-op Custom Layout',
    bankCode: 'GENERIC',
    columns: {
      reference: { xMin: 15, xMax: 85 },
      date: { xMin: 88, xMax: 158 },
      description: { xMin: 160, xMax: 342 },
      credit: { xMin: 345, xMax: 412 },
      debit: { xMin: 415, xMax: 488 },
      balance: { xMin: 490, xMax: 580 },
    },
    skipPatterns: ['INTERNAL AUDIT FOOTER'],
    createdAt: '2026-10-31T00:00:00.000Z',
    updatedAt: '2026-10-31T00:00:00.000Z',
  };

  const res = parsePdfWithManualConfig({
    lines,
    config,
    accountId: 'acc_manual',
    existingHashes: new Set(),
    pageCount: 2,
  });

  // 3 actual transactions + 1 opening balance + 1 closing balance = 5 rows total
  assert.equal(res.rows.length, 5);
  assert.equal(res.rows[0].rowRole, 'opening_balance');
  assert.equal(res.rows[0].debit, 0);
  assert.equal(res.rows[0].credit, 0);
  assert.equal(res.rows[0].balance, 25000);
  assert.equal(res.rows[0].selected, false);

  assert.equal(res.rows[1].rowRole, 'transaction');
  assert.equal(res.rows[1].date, '2026-10-02');
  assert.equal(res.rows[1].referenceNo, 'TXN-101');
  assert.equal(res.rows[1].debit, 1250);
  assert.equal(res.rows[1].credit, 0);
  assert.ok(res.rows[1].originalNarration.includes('ORDER REF 99182'));
  assert.ok(res.rows[1].columnPositions?.dateX !== undefined);
  assert.equal(res.rows[1].reconciliation?.status, 'matched');

  assert.equal(res.rows[2].credit, 15000);
  assert.equal(res.rows[2].debit, 0);
  assert.equal(res.rows[2].reconciliation?.status, 'matched');

  assert.equal(res.rows[3].debit, 3750);
  assert.equal(res.rows[3].balance, 35000);
  assert.equal(res.rows[3].reconciliation?.status, 'matched');

  assert.equal(res.rows[4].rowRole, 'closing_balance');
  assert.equal(res.rows[4].selected, false);

  assert.equal(res.diagnostics.balanceReconciliation.status, 'matched');
  assert.equal(res.diagnostics.balanceReconciliation.openingBalance, 25000);
  assert.equal(res.diagnostics.balanceReconciliation.closingBalance, 35000);
  assert.equal(res.diagnostics.balanceReconciliation.discrepancy, 0);
});

// ---------------------------------------------------------------------------
// 20. Opening Balance / Brought-Forward / Closing Balance Protection & Review Routing
// ---------------------------------------------------------------------------
test('Opening balance, B/F, C/F, and closing balance rows are never treated as income/expenses; uncertain balance rows go to manual review while real bank fees remain transactions', () => {
  // Unit checks on detectBalanceMarkerRole
  assert.equal(detectBalanceMarkerRole('OPENING BALANCE').role, 'opening_balance');
  assert.equal(detectBalanceMarkerRole('BALANCE B/F').role, 'opening_balance');
  assert.equal(detectBalanceMarkerRole('Brought Forward from prev page').role, 'opening_balance');
  assert.equal(detectBalanceMarkerRole('CARRIED FORWARD C/F').role, 'carried_forward');
  assert.equal(detectBalanceMarkerRole('CLOSING BALANCE').role, 'closing_balance');

  // Ambiguous balance row must be routed to manual review, NOT silently accepted as income/expense
  const uncertain = detectBalanceMarkerRole('BALANCE ADJUSTMENT ENTRY');
  assert.equal(uncertain.role, 'transaction');
  assert.equal(uncertain.isUncertain, true);

  // Genuine bank fee containing "balance" must remain a normal transaction
  const minBalFee = detectBalanceMarkerRole('NON MAINTENANCE OF MINIMUM BALANCE CHARGES');
  assert.equal(minBalFee.role, 'transaction');
  assert.equal(minBalFee.isUncertain, false);

  // End-to-end CSV test ensuring opening/closing/ambiguous/real-fee behave properly
  const csv = [
    'Date,Narration,Debit,Credit,Balance',
    '01/11/2026,BALANCE BROUGHT FORWARD,,50000.00,50000.00',
    '03/11/2026,MINIMUM BALANCE FEE,295.00,,49705.00',
    '05/11/2026,BALANCE ADJUSTMENT,100.00,,49605.00',
    '10/11/2026,UPI-LOCAL BAKERY,405.00,,49200.00',
    '30/11/2026,CLOSING BALANCE,,49200.00,49200.00',
  ].join('\n');

  const tab = parseCsvText(csv);
  const map = inferColumnMapping(tab.headers, 'GENERIC');
  const res = buildPreviewRowsFromTabularWithDiagnostics({
    rows: tab.rows,
    mapping: map,
    accountId: 'acc_open_guard',
    existingHashes: new Set(),
    fileType: 'csv',
    bankPreset: 'GENERIC',
  });

  assert.equal(res.rows.length, 5);
  // Row 0: Opening Balance (zeroed debit/credit, excluded from import)
  assert.equal(res.rows[0].rowRole, 'opening_balance');
  assert.equal(isNonTransactionRole(res.rows[0].rowRole), true);
  assert.equal(res.rows[0].debit, 0);
  assert.equal(res.rows[0].credit, 0);
  assert.equal(res.rows[0].balance, 50000);
  assert.equal(res.rows[0].selected, false);

  // Row 1: Real bank fee kept as normal selected debit transaction
  assert.equal(res.rows[1].rowRole, 'transaction');
  assert.equal(res.rows[1].debit, 295);
  assert.equal(res.rows[1].needsManualReview, false);
  assert.equal(res.rows[1].selected, true);

  // Row 2: Uncertain "BALANCE ADJUSTMENT" flagged for manual review & deselected by default
  assert.equal(res.rows[2].rowRole, 'transaction');
  assert.equal(res.rows[2].needsManualReview, true);
  assert.equal(res.rows[2].selected, false);

  // Row 3: Normal expense transaction
  assert.equal(res.rows[3].debit, 405);
  assert.equal(res.rows[3].selected, true);

  // Row 4: Closing balance excluded
  assert.equal(res.rows[4].rowRole, 'closing_balance');
  assert.equal(res.rows[4].debit, 0);
  assert.equal(res.rows[4].credit, 0);
  assert.equal(res.rows[4].selected, false);

  // Opening balance acted as reconciliation anchor so all transactions reconcile cleanly
  assert.equal(res.diagnostics.balanceReconciliation.status, 'matched');
  assert.equal(res.diagnostics.balanceReconciliation.openingBalance, 50000);
  assert.equal(res.diagnostics.balanceReconciliation.openingBalanceSource, 'row_marked');
  assert.equal(res.diagnostics.balanceReconciliation.discrepancy, 0);
});

// ---------------------------------------------------------------------------
// 21. Row-by-Row Balance Reconciliation (Ascending & Descending) & Live Correction
// ---------------------------------------------------------------------------
test('Row-by-row reconciliation flags debit/credit inversion with swapFixesBalance and clears after manual correction', () => {
  // Ascending statement where Row 2 has Debit/Credit swapped (should be Debit 1,500, recorded as Credit 1,500)
  const ascCsv = [
    'Date,Narration,Debit,Credit,Balance',
    '01/11/2026,OPENING BALANCE,,,10000.00',
    '02/11/2026,UPI-COFFEE SHOP,500.00,,9500.00',
    '04/11/2026,UPI-ELECTRICITY BILL,,1500.00,8000.00',
    '06/11/2026,NEFT-CLIENT PAY,,4000.00,12000.00',
  ].join('\n');

  const ascTab = parseCsvText(ascCsv);
  const ascMap = inferColumnMapping(ascTab.headers, 'GENERIC');
  const ascRes = buildPreviewRowsFromTabularWithDiagnostics({
    rows: ascTab.rows,
    mapping: ascMap,
    accountId: 'acc_recon_asc',
    existingHashes: new Set(),
    fileType: 'csv',
    bankPreset: 'GENERIC',
  });

  // Row 1 matches (10000 - 500 = 9500)
  assert.equal(ascRes.rows[1].reconciliation?.status, 'matched');
  // Row 2 mismatches (9500 + 1500 = 11000 != 8000, delta = -3000) and detects swapFixesBalance = true!
  assert.equal(ascRes.rows[2].reconciliation?.status, 'mismatch');
  assert.equal(ascRes.rows[2].reconciliation?.expectedBalance, 11000);
  assert.equal(ascRes.rows[2].reconciliation?.delta, -3000);
  assert.equal(ascRes.rows[2].reconciliation?.swapFixesBalance, true);
  // Row 3 recovers from Row 2's actual balance (8000 + 4000 = 12000)
  assert.equal(ascRes.rows[3].reconciliation?.status, 'matched');
  assert.equal(ascRes.diagnostics.balanceReconciliation.status, 'mismatch');
  assert.equal(ascRes.diagnostics.balanceReconciliation.rowLevelMismatches, 1);

  // Simulate user clicking "Flip Dr/Cr" on Row 2 and re-running reconcilePreviewRows live
  const correctedRows = ascRes.rows.map((r, idx) =>
    idx === 2 ? { ...r, debit: r.credit, credit: r.debit } : r
  );
  const rechecked = reconcilePreviewRows({ rows: correctedRows });
  assert.equal(rechecked.summary.status, 'matched');
  assert.equal(rechecked.summary.rowLevelMismatches, 0);
  assert.equal(rechecked.rows[2].reconciliation?.status, 'matched');

  // Descending (reverse-chronological) statement with swapped Dr/Cr on newest row
  const descCsv = [
    'Date,Narration,Debit,Credit,Balance',
    '10/11/2026,UPI-RENT PAYMENT,,5000.00,15000.00',
    '05/11/2026,NEFT-INCOME,,10000.00,20000.00',
    '01/11/2026,OPENING BALANCE,,,10000.00',
  ].join('\n');

  const descTab = parseCsvText(descCsv);
  const descMap = inferColumnMapping(descTab.headers, 'GENERIC');
  const descRes = buildPreviewRowsFromTabularWithDiagnostics({
    rows: descTab.rows,
    mapping: descMap,
    accountId: 'acc_recon_desc',
    existingHashes: new Set(),
    fileType: 'csv',
    bankPreset: 'GENERIC',
  });

  assert.equal(descRes.diagnostics.balanceReconciliation.chronologicalOrder, 'descending');
  assert.equal(descRes.rows[0].reconciliation?.status, 'mismatch');
  assert.equal(descRes.rows[0].reconciliation?.swapFixesBalance, true);
  assert.equal(descRes.rows[0].selected, false);
  assert.equal(descRes.rows[0].needsManualReview, true);
  assert.equal(descRes.rows[0].fieldConfidence?.balance, 'low');
  assert.equal(descRes.rows[1].reconciliation?.status, 'matched');
  assert.equal(descRes.rows[1].fieldConfidence?.balance, 'high');
});

// ---------------------------------------------------------------------------
// 22. Exact PDF Field Bounding Boxes (Auto Strategy + Manual Config)
// ---------------------------------------------------------------------------
test('PDF extraction records exact per-field bounding boxes (date, narration, ref, debit, credit, balance) for visual overlay', () => {
  const lines: PdfPositionedLine[] = [
    makeLine(1, 760, [{ x: 30, str: 'GENERIC SYNTHETIC BANK' }]),
    makeLine(1, 730, [
      { x: 28, str: 'Date', width: 45 },
      { x: 92, str: 'Description', width: 170 },
      { x: 285, str: 'Ref No', width: 70 },
      { x: 375, str: 'Debit', width: 55 },
      { x: 448, str: 'Credit', width: 55 },
      { x: 520, str: 'Balance', width: 65 },
    ]),
    makeLine(1, 705, [
      { x: 28, str: '01/11/2026', width: 48 },
      { x: 92, str: 'UPI-DEBIT-GROCERY STORE', width: 140 },
      { x: 285, str: 'REF99887766', width: 64 },
      { x: 378, str: '1,200.00', width: 45 },
      { x: 520, str: '48,800.00', width: 55 },
    ]),
    makeLine(1, 693, [
      { x: 92, str: 'ORDER #4421 BENGALURU', width: 135 },
    ]),
    makeLine(1, 672, [
      { x: 28, str: '04/11/2026', width: 48 },
      { x: 92, str: 'NEFT-CR-ACME PAYROLL', width: 130 },
      { x: 285, str: 'UTR26308001', width: 64 },
      { x: 450, str: '50,000.00', width: 52 },
      { x: 520, str: '98,800.00', width: 55 },
    ]),
  ];

  // Auto strategy check
  const autoRes = parsePdfPositionedLines(lines, 'acc_box_auto', new Set(), undefined, 1);
  assert.equal(autoRes.rows.length, 2);
  const r0 = autoRes.rows[0];
  assert.equal(r0.fieldBoxes?.date?.x, 28);
  assert.equal(r0.fieldBoxes?.date?.y, 705);
  assert.equal(r0.fieldBoxes?.narration?.length, 2);
  assert.equal(r0.fieldBoxes?.reference?.x, 285);
  assert.equal(r0.fieldBoxes?.debit?.x, 378);
  assert.equal(r0.fieldBoxes?.credit, undefined);
  assert.equal(r0.fieldBoxes?.balance?.x, 520);
  assert.equal(r0.fieldConfidence?.date, 'high');
  assert.equal(r0.fieldConfidence?.description, 'high');
  assert.equal(r0.fieldConfidence?.debit, 'high');

  const r1 = autoRes.rows[1];
  assert.equal(r1.fieldBoxes?.credit?.x, 450);
  assert.equal(r1.fieldBoxes?.debit, undefined);
  assert.equal(r1.fieldConfidence?.balance, 'high');
  assert.equal(r1.selected, true);

  // Manual column config check
  const manualRes = parsePdfWithManualConfig({
    lines,
    accountId: 'acc_box_manual',
    existingHashes: new Set(),
    pageCount: 1,
    config: {
      id: 'cfg_box',
      name: 'Synthetic Template',
      bankCode: 'GENERIC',
      columns: {
        date: { xMin: 20, xMax: 80 },
        description: { xMin: 85, xMax: 270 },
        reference: { xMin: 275, xMax: 365 },
        debit: { xMin: 370, xMax: 435 },
        credit: { xMin: 440, xMax: 508 },
        balance: { xMin: 512, xMax: 590 },
      },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
  });
  assert.equal(manualRes.rows.length, 2);
  assert.equal(manualRes.rows[0].fieldBoxes?.date?.x, 28);
  assert.equal(manualRes.rows[0].fieldBoxes?.narration?.length, 2);
  assert.equal(manualRes.rows[0].fieldBoxes?.debit?.x, 378);
  assert.equal(manualRes.rows[1].fieldBoxes?.credit?.x, 450);
  assert.equal(manualRes.rows[1].fieldConfidence?.balance, 'high');
});

// ---------------------------------------------------------------------------
// 23. Per-Field Confidence Gating (Uncertain Debit/Credit Deselected by Default)
// ---------------------------------------------------------------------------
test('Rows with unverified debit/credit direction are flagged low-confidence and deselected by default', () => {
  // Plain unpositioned single-amount line with neutral narration (no sign, no geometry, no balance, no Dr/Cr keyword)
  const lines: PdfPositionedLine[] = [
    {
      pageNum: 1,
      y: 700,
      text: '05/11/2026 RAHUL SHARMA 2,500.00',
      items: [],
    },
  ];
  const res = parsePdfPositionedLines(lines, 'acc_uncertain', new Set(), 'GENERIC', 1);
  assert.equal(res.rows.length, 1);
  assert.equal(res.rows[0].fieldConfidence?.date, 'high');
  assert.equal(res.rows[0].fieldConfidence?.debit, 'low');
  assert.equal(res.rows[0].fieldConfidence?.credit, 'low');
  assert.equal(res.rows[0].fieldConfidence?.balance, 'missing');
  assert.equal(res.rows[0].needsManualReview, true);
  assert.equal(res.rows[0].selected, false);
});

// ---------------------------------------------------------------------------
// 24. Reconstructor Keeps Complete Month-Name Dates Separate From Adjacent Narration
// ---------------------------------------------------------------------------
test('reconstructPdfPositionedLines does not fuse complete month-name dates into adjacent narration tokens', () => {
  const reconstructed = reconstructPdfPositionedLines([
    {
      pageNum: 1,
      items: [
        { x: 30, y: 700, width: 12, height: 9, str: '01' },
        { x: 45, y: 700, width: 18, height: 9, str: 'Sep' },
        { x: 66, y: 700, width: 14, height: 9, str: "'26" },
        // Small gap (3.5pt <= 9*0.55) right after complete date: must stay separate item!
        { x: 83.5, y: 700, width: 120, height: 9, str: 'UPI-Debit-Shop' },
        // Gap right before standalone amount: must stay separate item!
        { x: 207.5, y: 700, width: 42, height: 9, str: '-₹500.00' },
      ],
    },
  ]);

  assert.equal(reconstructed.length, 1);
  assert.equal(reconstructed[0].items.length, 3);
  assert.equal(reconstructed[0].items[0].str, "01 Sep '26");
  assert.equal(reconstructed[0].items[1].str, 'UPI-Debit-Shop');
  assert.equal(reconstructed[0].items[2].str, '-₹500.00');
});

// ---------------------------------------------------------------------------
// 25. Opening, Closing, Available & Summary Balance Exclusion + Skipped-Row Reasons
// ---------------------------------------------------------------------------
test('Excludes Opening, Closing, Available, Ledger, MOD & Total summary rows while preserving real bank fees', () => {
  // Verify marker classifier directly
  assert.equal(detectBalanceMarkerRole('Opening Balance B/F').role, 'opening_balance');
  assert.equal(detectBalanceMarkerRole('Closing Balance C/F').role, 'closing_balance');
  assert.equal(detectBalanceMarkerRole('Effective Available Balance').role, 'excluded_header_footer');
  assert.equal(detectBalanceMarkerRole('Available Balance').role, 'excluded_header_footer');
  assert.equal(detectBalanceMarkerRole('Ledger Balance').role, 'excluded_header_footer');
  assert.equal(detectBalanceMarkerRole('MOD Balance').role, 'excluded_header_footer');
  assert.equal(detectBalanceMarkerRole('Transaction Total').role, 'excluded_header_footer');
  assert.equal(isNonTransactionRole(detectBalanceMarkerRole('Available Balance').role), true);
  // Genuine bank fee containing "Balance" must remain an ordinary transaction!
  assert.equal(detectBalanceMarkerRole('Minimum Balance Charge Q3').role, 'transaction');

  const lines: PdfPositionedLine[] = [
    makeLine(1, 780, [{ x: 30, str: 'HDFC BANK LTD - ACCOUNT STATEMENT' }]),
    makeLine(1, 750, [
      { x: 30, str: 'Date' },
      { x: 100, str: 'Narration' },
      { x: 360, str: 'Withdrawal Amt.' },
      { x: 440, str: 'Deposit Amt.' },
      { x: 520, str: 'Closing Balance' },
    ]),
    makeLine(1, 720, [
      { x: 30, str: '01/10/2026' },
      { x: 100, str: 'Opening Balance' },
      { x: 520, str: '25,000.00' },
    ]),
    makeLine(1, 695, [
      { x: 30, str: '02/10/2026' },
      { x: 100, str: 'UPI-SWIGGY-ORDER-8811' },
      { x: 360, str: '450.00' },
      { x: 520, str: '24,550.00' },
    ]),
    makeLine(1, 670, [
      { x: 30, str: '03/10/2026' },
      { x: 100, str: 'Minimum Balance Charge' },
      { x: 360, str: '150.00' },
      { x: 520, str: '24,400.00' },
    ]),
    makeLine(1, 645, [
      { x: 30, str: '04/10/2026' },
      { x: 100, str: 'NEFT CR SALARY ACME CORP' },
      { x: 440, str: '50,000.00' },
      { x: 520, str: '74,400.00' },
    ]),
    makeLine(1, 615, [
      { x: 30, str: 'Available Balance' },
      { x: 520, str: '74,400.00' },
    ]),
    makeLine(1, 595, [
      { x: 30, str: 'Ledger Balance' },
      { x: 520, str: '74,400.00' },
    ]),
    makeLine(1, 575, [
      { x: 30, str: 'Closing Balance' },
      { x: 520, str: '74,400.00' },
    ]),
    makeLine(1, 555, [
      { x: 30, str: 'Total Debits 600.00 Total Credits 50,000.00' },
    ]),
  ];

  const res = parsePdfPositionedLines(lines, 'acc_hdfc_summary', new Set(), undefined, 1);
  const ordinaryTx = res.rows.filter((r) => !isNonTransactionRole(r.rowRole));

  assert.equal(ordinaryTx.length, 3);
  assert.equal(ordinaryTx[0].debit, 450);
  assert.equal(ordinaryTx[1].originalNarration.includes('Minimum Balance Charge'), true);
  assert.equal(ordinaryTx[1].debit, 150);
  assert.equal(ordinaryTx[2].credit, 50000);

  // Opening / closing / available / ledger / total must NOT be selected as ordinary transactions
  const nonTxRows = res.rows.filter((r) => isNonTransactionRole(r.rowRole));
  for (const r of nonTxRows) {
    assert.equal(r.selected, false);
    assert.equal(r.debit, 0);
    assert.equal(r.credit, 0);
  }

  // Reconciliation & skipped-row reason diagnostics must be populated
  assert.equal(res.openingBalance, 25000);
  assert.equal(res.closingBalance, 74400);
  assert.equal(res.diagnostics.balanceReconciliation.status, 'matched');
  assert.ok((res.diagnostics.skippedRowDetails?.length || 0) > 0);
  assert.ok(res.diagnostics.skippedReasonCounts);
});

// ---------------------------------------------------------------------------
// 26. Incorrect Bank Strategy Selection Warning & Unknown Generic Layout Guidance
// ---------------------------------------------------------------------------
test('Flags strategyMismatchWarning when manual bank strategy conflicts with detected statement content', () => {
  const sliceLines: PdfPositionedLine[] = [
    makeLine(1, 790, [{ x: 30, str: 'slice small finance bank (NESFB) Account Statement' }]),
    makeLine(1, 760, [
      { x: 30, str: 'Date' },
      { x: 100, str: 'Description' },
      { x: 320, str: 'Ref No.' },
      { x: 430, str: 'Amount' },
      { x: 510, str: 'Balance' },
    ]),
    makeLine(1, 730, [
      { x: 30, str: "01 Sep '26" },
      { x: 100, str: 'UPI-Debit-Mayank' },
      { x: 320, str: '624454175813' },
      { x: 430, str: '-₹1,200.00' },
      { x: 510, str: '₹8,800.00' },
    ]),
  ];

  // Auto-detection must identify SLICE with high confidence
  const evidence = detectBankWithEvidence(sliceLines);
  assert.equal(evidence.detectedBank, 'SLICE');
  assert.equal(evidence.confidence, 'high');

  // Forcing HDFC on a Slice statement must emit strategyMismatchWarning
  const forcedRes = parsePdfPositionedLines(sliceLines, 'acc_mismatch', new Set(), 'HDFC', 1, {
    forceBankStrategy: true,
  });
  assert.equal(forcedRes.diagnostics.detectedBank, 'HDFC');
  assert.ok(forcedRes.diagnostics.strategyMismatchWarning);
  assert.ok(forcedRes.diagnostics.strategyMismatchWarning.includes('SLICE'));
  assert.ok(
    forcedRes.diagnostics.parsingErrors.some(
      (e) => e.includes('conflicts with detected statement header') && e.includes('SLICE')
    )
  );

  // Unknown GENERIC layout with balance mismatch recommends Visual PDF Debugger / Manual Column Mapping
  const unknownLines: PdfPositionedLine[] = [
    makeLine(1, 780, [{ x: 30, str: 'REGIONAL CO-OP CREDIT SOCIETY STATEMENT' }]),
    makeLine(1, 740, [
      { x: 30, str: '01/10/2026' },
      { x: 100, str: 'CASH DEPOSIT COUNTER' },
      { x: 400, str: '5,000.00' },
      { x: 500, str: '15,000.00' },
    ]),
    makeLine(1, 710, [
      { x: 30, str: '02/10/2026' },
      { x: 100, str: 'UNKNOWN FEE ADJUSTMENT' },
      { x: 400, str: '500.00' },
      { x: 500, str: '12,000.00' }, // Deliberate running balance mismatch
    ]),
  ];
  const genericRes = parsePdfPositionedLines(unknownLines, 'acc_generic', new Set(), undefined, 1);
  assert.equal(genericRes.diagnostics.detectedBank, 'GENERIC');
  assert.ok(
    genericRes.diagnostics.parsingErrors.some(
      (e) => e.includes('Visual PDF Debugger') || e.includes('Manual Column Mapping')
    )
  );
});

// ---------------------------------------------------------------------------
// 27. Synthetic Multi-Page Axis Bank (Combined Amount + DR|CR + Branch Name)
// ---------------------------------------------------------------------------
test('Synthetic Axis Bank multi-page statement with Amount(INR), DR|CR indicator, and Branch Name column', () => {
  const lines: PdfPositionedLine[] = [
    // Page 1
    makeLine(1, 800, [{ x: 30, str: 'AXIS BANK LIMITED - STATEMENT OF ACCOUNT' }]),
    makeLine(1, 770, [
      { x: 30, str: 'Tran Date' },
      { x: 95, str: 'Chq No' },
      { x: 145, str: 'Particulars' },
      { x: 345, str: 'Amount(INR)' },
      { x: 415, str: 'DR|CR' },
      { x: 460, str: 'Balance(INR)' },
      { x: 535, str: 'Branch Name' },
    ]),
    makeLine(1, 740, [
      { x: 30, str: '01-10-2026' },
      { x: 145, str: 'OPENING BALANCE' },
      { x: 460, str: '40,000.00' },
    ]),
    makeLine(1, 715, [
      { x: 30, str: '03-10-2026' },
      { x: 145, str: 'UPI/P2M/627610011223/ZOMATO MEDIA' },
      { x: 345, str: '620.00' },
      { x: 415, str: 'DR' },
      { x: 460, str: '39,380.00' },
      { x: 535, str: 'MUMBAI MAIN' },
    ]),
    makeLine(1, 690, [
      { x: 30, str: '05-10-2026' },
      { x: 145, str: 'IMPS/P2A/627800991122/CLIENT RETAINER' },
      { x: 345, str: '12,000.00' },
      { x: 415, str: 'CR' },
      { x: 460, str: '51,380.00' },
      { x: 535, str: 'MUMBAI MAIN' },
    ]),
    // Page 2 repeated header
    makeLine(2, 770, [
      { x: 30, str: 'Tran Date' },
      { x: 95, str: 'Chq No' },
      { x: 145, str: 'Particulars' },
      { x: 345, str: 'Amount(INR)' },
      { x: 415, str: 'DR|CR' },
      { x: 460, str: 'Balance(INR)' },
      { x: 535, str: 'Branch Name' },
    ]),
    makeLine(2, 740, [
      { x: 30, str: '12-10-2026' },
      { x: 145, str: 'NEFT/DR/AXIS00998877/LANDLORD RENT' },
      { x: 345, str: '15,000.00' },
      { x: 415, str: 'DR' },
      { x: 460, str: '36,380.00' },
      { x: 535, str: 'MUMBAI MAIN' },
    ]),
    makeLine(2, 700, [
      { x: 30, str: 'CLOSING BALANCE' },
      { x: 460, str: '36,380.00' },
    ]),
  ];

  const res = parsePdfPositionedLines(lines, 'acc_axis_syn', new Set(), undefined, 2);
  const tx = res.rows.filter((r) => !isNonTransactionRole(r.rowRole));

  assert.equal(res.diagnostics.detectedBank, 'AXIS');
  assert.equal(res.diagnostics.totalPages, 2);
  assert.equal(tx.length, 3);
  assert.equal(tx[0].debit, 620);
  assert.equal(tx[0].credit, 0);
  assert.equal(tx[0].balance, 39380);
  assert.equal(tx[1].credit, 12000);
  assert.equal(tx[1].debit, 0);
  assert.equal(tx[1].balance, 51380);
  assert.equal(tx[2].debit, 15000);
  assert.equal(tx[2].balance, 36380);
  assert.equal(res.diagnostics.balanceReconciliation.status, 'matched');
});

// ---------------------------------------------------------------------------
// 28. Synthetic Multi-Page Bank of India (TO TRF / BY TRF / B/F / C/F & Reversed Columns)
// ---------------------------------------------------------------------------
test('Synthetic Bank of India multi-page statement with B/F, C/F and separate Debit/Credit columns', () => {
  const lines: PdfPositionedLine[] = [
    makeLine(1, 800, [{ x: 30, str: 'BANK OF INDIA - STAR CONNECT ACCOUNT STATEMENT' }]),
    makeLine(1, 770, [
      { x: 30, str: 'Txn Date' },
      { x: 100, str: 'Description' },
      { x: 360, str: 'Debit' },
      { x: 435, str: 'Credit' },
      { x: 510, str: 'Balance' },
    ]),
    makeLine(1, 740, [
      { x: 30, str: '01/10/2026' },
      { x: 100, str: 'B/F' },
      { x: 510, str: '18,000.00' },
    ]),
    makeLine(1, 715, [
      { x: 30, str: '04/10/2026' },
      { x: 100, str: 'BY TRF NEFT SALARY DEPOSIT' },
      { x: 360, str: '0.00' },
      { x: 435, str: '32,000.00' },
      { x: 510, str: '50,000.00' },
    ]),
    makeLine(1, 690, [
      { x: 30, str: '06/10/2026' },
      { x: 100, str: 'TO TRF UPI/627900112233/ELECTRICITY BILL' },
      { x: 360, str: '2,400.00' },
      { x: 435, str: '0.00' },
      { x: 510, str: '47,600.00' },
    ]),
    makeLine(2, 770, [
      { x: 30, str: 'Txn Date' },
      { x: 100, str: 'Description' },
      { x: 360, str: 'Debit' },
      { x: 435, str: 'Credit' },
      { x: 510, str: 'Balance' },
    ]),
    makeLine(2, 740, [
      { x: 30, str: '10/10/2026' },
      { x: 100, str: 'TO TRF IMPS/628344556677/RAHUL KUMAR' },
      { x: 360, str: '7,600.00' },
      { x: 435, str: '0.00' },
      { x: 510, str: '40,000.00' },
    ]),
    makeLine(2, 710, [
      { x: 30, str: '31/10/2026' },
      { x: 100, str: 'C/F' },
      { x: 510, str: '40,000.00' },
    ]),
  ];

  const res = parsePdfPositionedLines(lines, 'acc_boi_syn', new Set(), undefined, 2);
  const tx = res.rows.filter((r) => !isNonTransactionRole(r.rowRole));

  assert.equal(res.diagnostics.detectedBank, 'BOI');
  assert.equal(tx.length, 3);
  assert.equal(tx[0].credit, 32000);
  assert.equal(tx[1].debit, 2400);
  assert.equal(tx[2].debit, 7600);
  assert.equal(res.openingBalance, 18000);
  assert.equal(res.closingBalance, 40000);
  assert.equal(res.diagnostics.balanceReconciliation.status, 'matched');
});

// ---------------------------------------------------------------------------
// 29. Reversed Credit-Before-Debit Columns & Negative Amount Formats
// ---------------------------------------------------------------------------
test('Handles Credit-before-Debit column order and negative amount notations across PDF and CSV', () => {
  // PDF with Credit column LEFT of Debit column
  const pdfLines: PdfPositionedLine[] = [
    makeLine(1, 780, [{ x: 30, str: 'GENERIC BANK STATEMENT' }]),
    makeLine(1, 750, [
      { x: 30, str: 'Date' },
      { x: 100, str: 'Narration' },
      { x: 350, str: 'Credit' },
      { x: 430, str: 'Debit' },
      { x: 510, str: 'Balance' },
    ]),
    makeLine(1, 720, [
      { x: 30, str: '01/10/2026' },
      { x: 100, str: 'BONUS PAYOUT' },
      { x: 350, str: '10,000.00' },
      { x: 430, str: '0.00' },
      { x: 510, str: '20,000.00' },
    ]),
    makeLine(1, 695, [
      { x: 30, str: '02/10/2026' },
      { x: 100, str: 'ONLINE SHOPPING' },
      { x: 350, str: '0.00' },
      { x: 430, str: '2,500.00' },
      { x: 510, str: '17,500.00' },
    ]),
  ];

  const pdfRes = parsePdfPositionedLines(pdfLines, 'acc_rev_cols', new Set(), undefined, 1);
  assert.equal(pdfRes.rows.length, 2);
  assert.equal(pdfRes.rows[0].credit, 10000);
  assert.equal(pdfRes.rows[0].debit, 0);
  assert.equal(pdfRes.rows[1].debit, 2500);
  assert.equal(pdfRes.rows[1].credit, 0);
  assert.equal(pdfRes.diagnostics.balanceReconciliation.status, 'matched');

  // CSV with mixed negative formats: -₹2,000, (1,550.00), 500.00-, - ₹ 750.25, ₹ (320.00)
  const negCsv = [
    'Date,Narration,Amount,Balance',
    '01/10/2026,Opening Balance,,20000.00',
    '02/10/2026,UPI AMAZON,"-₹2,000.00",18000.00',
    '03/10/2026,RENT PARTIAL,"(1,550.00)",16450.00',
    '04/10/2026,CAFE BILL,500.00-,15950.00',
    '05/10/2026,FUEL STATION,"- ₹ 750.25",15199.75',
    '06/10/2026,PHARMACY,"₹ (320.00)",14879.75',
    '07/10/2026,INTEREST CREDIT,+120.25,15000.00',
    '31/10/2026,Available Balance,,15000.00',
  ].join('\n');

  const tabular = parseCsvText(negCsv);
  const mapping = inferColumnMapping(tabular.headers, 'GENERIC');
  const res = buildPreviewRowsFromTabularWithDiagnostics({
    rows: tabular.rows,
    mapping,
    accountId: 'acc_neg_csv',
    existingHashes: new Set(),
    fileType: 'csv',
    bankPreset: 'GENERIC',
  });

  const tx = res.rows.filter((r) => !isNonTransactionRole(r.rowRole));
  assert.equal(tx.length, 6);
  assert.equal(tx[0].debit, 2000);
  assert.equal(tx[1].debit, 1550);
  assert.equal(tx[2].debit, 500);
  assert.equal(tx[3].debit, 750.25);
  assert.equal(tx[4].debit, 320);
  assert.equal(tx[5].credit, 120.25);
  assert.equal(res.diagnostics.balanceReconciliation.status, 'matched');
  assert.ok(
    (res.diagnostics.skippedRowDetails || []).some((s) => s.category === 'available_balance')
  );
});

// ---------------------------------------------------------------------------
// 30. Running Balance Continuity Break & Missing / Unrecognized Row Capture
// ---------------------------------------------------------------------------
test('Detects missing transaction via running balance break and surfaces unrecognized rows without dropping silently', () => {
  const lines: PdfPositionedLine[] = [
    makeLine(1, 780, [{ x: 30, str: 'ICICI BANK STATEMENT' }]),
    makeLine(1, 750, [
      { x: 30, str: 'Date' },
      { x: 100, str: 'Transaction Remarks' },
      { x: 360, str: 'Withdrawal Amount' },
      { x: 440, str: 'Deposit Amount' },
      { x: 520, str: 'Balance' },
    ]),
    makeLine(1, 720, [
      { x: 30, str: '01/10/2026' },
      { x: 100, str: 'Opening Balance' },
      { x: 520, str: '50,000.00' },
    ]),
    makeLine(1, 695, [
      { x: 30, str: '02/10/2026' },
      { x: 100, str: 'UPI/DR/111122223333/BLINKIT' },
      { x: 360, str: '1,000.00' },
      { x: 520, str: '49,000.00' },
    ]),
    // Corrupted / unparseable row (missing amount column due to PDF glitch) — must be surfaced in unrecognizedRows!
    makeLine(1, 670, [
      { x: 30, str: '03/10/2026' },
      { x: 100, str: 'CORRUPTED ROW WITHOUT AMOUNT TOKEN' },
    ]),
    // Next row reflects a ₹4,000 debit that was missed on 03/10 -> running balance continuity breaks!
    makeLine(1, 645, [
      { x: 30, str: '04/10/2026' },
      { x: 100, str: 'UPI/DR/444455556666/UBER' },
      { x: 360, str: '500.00' },
      { x: 520, str: '44,500.00' },
    ]),
    makeLine(1, 615, [
      { x: 30, str: 'Closing Balance' },
      { x: 520, str: '44,500.00' },
    ]),
  ];

  const res = parsePdfPositionedLines(lines, 'acc_missing_row', new Set(), undefined, 1);

  assert.equal(res.diagnostics.balanceReconciliation.status, 'mismatch');
  assert.ok(res.diagnostics.balanceReconciliation.rowLevelMismatches >= 1);
  assert.equal(Math.abs(res.diagnostics.balanceReconciliation.discrepancy || 0), 4000);
  // Corrupted dated row must be captured in unrecognizedRows
  assert.ok(
    res.diagnostics.unrecognizedRows.some((u) =>
      u.rawText.includes('CORRUPTED ROW WITHOUT AMOUNT TOKEN')
    )
  );
});

// ---------------------------------------------------------------------------
// 31. OCR Fallback: Hybrid Merge, Blank OCR Rejection & Digital Baseline Preservation
// ---------------------------------------------------------------------------
test('evaluateOcrFallbackResult merges hybrid OCR, rejects blank OCR, and preserves digital diagnostics on OCR failure', () => {
  const digitalPage1Lines: PdfPositionedLine[] = [
    makeLine(1, 780, [{ x: 30, str: 'STATE BANK OF INDIA STATEMENT' }]),
    makeLine(1, 750, [
      { x: 30, str: 'Txn Date' },
      { x: 100, str: 'Description' },
      { x: 360, str: 'Debit' },
      { x: 440, str: 'Credit' },
      { x: 520, str: 'Balance' },
    ]),
    makeLine(1, 720, [
      { x: 30, str: '01/10/2026' },
      { x: 100, str: 'BY TRANSFER SALARY' },
      { x: 440, str: '20,000.00' },
      { x: 520, str: '20,000.00' },
    ]),
  ];
  const digitalBaseline = parsePdfPositionedLines(
    digitalPage1Lines,
    'acc_ocr_test',
    new Set(),
    'SBI',
    2
  );
  assert.equal(digitalBaseline.rows.length, 1);

  // Case A: Blank OCR on a fully scanned PDF (no digital lines) must NOT be treated as a valid empty statement
  const blankScanned = evaluateOcrFallbackResult({
    digitalLines: [],
    ocrLines: [
      { pageNum: 1, y: 700, text: '   ', items: [], ocrConfidence: 0 },
      { pageNum: 1, y: 680, text: '...', items: [], ocrConfidence: 10 },
    ],
    ocrPagesProcessed: 1,
    ocrAverageConfidence: 5,
    totalPages: 1,
    accountId: 'acc_ocr_test',
    existingHashes: new Set(),
  });
  assert.equal(blankScanned.status, 'blank_output');
  assert.equal(blankScanned.parsed.diagnostics.ocrStatus, 'blank_output');
  assert.ok(blankScanned.warning.includes('never treated as a valid empty statement'));
  assert.ok(blankScanned.parsed.diagnostics.ocrFallbackError);

  // Case B: OCR engine failure on a hybrid PDF preserves original digital baseline rows & diagnostics
  const failedHybrid = evaluateOcrFallbackResult({
    digitalBaseline,
    digitalLines: digitalPage1Lines,
    ocrLines: [],
    ocrPagesProcessed: 1,
    ocrError: 'WASM worker out of memory',
    totalPages: 2,
    accountId: 'acc_ocr_test',
    existingHashes: new Set(),
    bankHint: 'SBI',
  });
  assert.equal(failedHybrid.status, 'failed');
  assert.equal(failedHybrid.preservedDigitalDiagnostics, true);
  assert.equal(failedHybrid.parsed.rows.length, 1);
  assert.equal(failedHybrid.parsed.rows[0].credit, 20000);
  assert.equal(failedHybrid.parsed.diagnostics.ocrStatus, 'failed');
  assert.equal(failedHybrid.parsed.diagnostics.ocrFallbackError, 'WASM worker out of memory');

  // Case C: Blank OCR output on a hybrid PDF preserves original digital baseline rows & diagnostics
  const blankHybrid = evaluateOcrFallbackResult({
    digitalBaseline,
    digitalLines: digitalPage1Lines,
    ocrLines: [],
    ocrPagesProcessed: 1,
    ocrAverageConfidence: 0,
    totalPages: 2,
    accountId: 'acc_ocr_test',
    existingHashes: new Set(),
    bankHint: 'SBI',
  });
  assert.equal(blankHybrid.status, 'blank_output');
  assert.equal(blankHybrid.preservedDigitalDiagnostics, true);
  assert.equal(blankHybrid.parsed.rows.length, 1);
  assert.equal(blankHybrid.parsed.diagnostics.ocrStatus, 'blank_output');

  // Case D: Valid OCR on page 2 merges cleanly with digital page 1 in hybrid_ocr mode
  const ocrPage2Lines: PdfPositionedLine[] = [
    {
      pageNum: 2,
      y: 720,
      text: '02/10/2026 TO TRANSFER UPI SWIGGY 1,500.00 18,500.00',
      items: [
        { x: 30, width: 52, height: 9, str: '02/10/2026' },
        { x: 100, width: 140, height: 9, str: 'TO TRANSFER UPI SWIGGY' },
        { x: 360, width: 42, height: 9, str: '1,500.00' },
        { x: 520, width: 46, height: 9, str: '18,500.00' },
      ],
      ocrConfidence: 88,
    },
  ];
  const mergedHybrid = evaluateOcrFallbackResult({
    digitalBaseline,
    digitalLines: digitalPage1Lines,
    ocrLines: ocrPage2Lines,
    ocrPagesProcessed: 1,
    ocrAverageConfidence: 88,
    totalPages: 2,
    accountId: 'acc_ocr_test',
    existingHashes: new Set(),
    bankHint: 'SBI',
  });
  assert.equal(mergedHybrid.status, 'succeeded');
  assert.equal(mergedHybrid.parsed.diagnostics.extractionMethod, 'hybrid_ocr');
  assert.equal(mergedHybrid.parsed.diagnostics.ocrStatus, 'succeeded');
  assert.equal(mergedHybrid.parsed.rows.length, 2);
  assert.equal(mergedHybrid.parsed.rows[0].credit, 20000);
  assert.equal(mergedHybrid.parsed.rows[1].debit, 1500);
  assert.equal(mergedHybrid.parsed.diagnostics.balanceReconciliation.status, 'matched');
});

// ---------------------------------------------------------------------------
// 32. Excel (.xlsx) Import with Preamble Metadata, Summary Exclusion & Reconciliation
// ---------------------------------------------------------------------------
test('Synthetic Excel (.xlsx) statement parses header below preamble, reconciles balances, and logs skipped summary rows', () => {
  const sheetRows = [
    ['HDFC BANK LTD', '', '', '', '', ''],
    ['Account Number: XXXXXXXX5544', '', '', '', '', ''],
    ['Opening Balance: 10,000.00', '', '', '', '', ''],
    ['Date', 'Narration', 'Chq./Ref.No.', 'Withdrawal Amt.', 'Deposit Amt.', 'Closing Balance'],
    ['01/10/2026', 'NEFT CR FREELANCE INVOICE', 'NEFT990011', '', '25,000.00', '35,000.00'],
    ['05/10/2026', 'UPI-BLINKIT GROCERIES', '627811223344', '1,250.00', '', '33,750.00'],
    ['', 'Available Balance', '', '', '', '33,750.00'],
    ['', 'Statement Summary Total', '', '1,250.00', '25,000.00', '33,750.00'],
  ];
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet(sheetRows);
  XLSX.utils.book_append_sheet(wb, ws, 'Statement');
  const buf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;

  const tabular = parseExcelBuffer(buf);
  assert.equal(tabular.headerRowIndex, 3);
  const mapping = inferColumnMapping(tabular.headers, 'HDFC');
  const result = buildPreviewRowsFromTabularWithDiagnostics({
    rows: tabular.rows,
    mapping,
    accountId: 'acc_xlsx_test',
    existingHashes: new Set(),
    fileType: 'xlsx',
    bankPreset: 'HDFC',
    printedOpeningBalance: 10000,
    printedClosingBalance: 33750,
  });

  const tx = result.rows.filter((r) => !isNonTransactionRole(r.rowRole));
  assert.equal(tx.length, 2);
  assert.equal(tx[0].credit, 25000);
  assert.equal(tx[0].referenceNo, 'NEFT990011');
  assert.equal(tx[1].debit, 1250);
  assert.equal(result.diagnostics.balanceReconciliation.status, 'matched');
  assert.ok(
    (result.diagnostics.skippedRowDetails || []).some((s) => s.category === 'available_balance')
  );
  assert.ok(
    (result.diagnostics.skippedRowDetails || []).some((s) => s.category === 'summary')
  );
  assert.equal(result.diagnostics.detectedBank, 'HDFC');
});

async function run() {
  let passed = 0;
  let failed = 0;

  for (const tc of tests) {
    try {
      await tc.fn();
      passed++;
      console.log(`PASS: ${tc.name}`);
    } catch (err) {
      failed++;
      console.error(`FAIL: ${tc.name}`);
      console.error(err);
    }
  }

  console.log(`\nParser Test Summary: ${passed}/${tests.length} passed, ${failed} failed.`);
  if (failed > 0) process.exit(1);
}

run();
