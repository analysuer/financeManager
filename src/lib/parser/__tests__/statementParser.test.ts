import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';
import {
  buildPreviewRowsFromTabularWithDiagnostics,
  inferColumnMapping,
  parseCsvText,
  parseExcelBuffer,
  parseFlexibleDate,
  parsePdfPositionedLines,
  recomputePreviewDuplicates,
  reconstructPdfPositionedLines,
  type PdfPositionedItem,
  type PdfPositionedLine,
  type RawPdfTextItem,
} from '../statementCore';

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
