import Papa from 'papaparse';
import * as XLSX from 'xlsx';
import type { BankCode, ParsedRowPreview } from '../../types/finance';
import { computeDedupeHash, parseNarration } from './narrationParser';
import { generateId } from '../utils';

export interface RawTabularData {
  rawMatrix: string[][];
  headers: string[];
  rows: string[][];
  headerRowIndex: number;
  sheetNames?: string[];
  selectedSheet?: string;
}

export interface ColumnMapping {
  dateCol: number;
  narrationCol: number;
  refCol: number; // -1 if none
  debitCol: number; // -1 if using single amountCol
  creditCol: number; // -1 if using single amountCol
  amountCol: number; // -1 if separate debit/credit cols
  typeCol: number; // -1 if none (CR/DR indicator column)
  balanceCol: number; // -1 if none
}

export interface PdfPositionedItem {
  x: number;
  width: number;
  str: string;
}

export interface PdfPositionedLine {
  y: number;
  pageNum: number;
  text: string;
  items: PdfPositionedItem[];
}

export interface PdfExtractionResult {
  fileType: 'pdf';
  pageCount: number;
  extractedTextChars: number;
  isScannedLikely: boolean;
  isPasswordProtected?: boolean;
  rawLines: string[];
  parsedRows: ParsedRowPreview[];
  detectedColumns?: {
    debitX?: number;
    creditX?: number;
    balanceX?: number;
  };
  openingBalance?: number;
  warning?: string;
}

const MONTHS_MAP: Record<string, number> = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
};

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (year < 1970 || year > 2100) return false;
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

function formatYmd(year: number, month: number, day: number): string | null {
  if (!isValidCalendarDate(year, month, day)) return null;
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function parseFlexibleDate(input: unknown): string | null {
  if (input === null || input === undefined) return null;

  // Native JS Date (from SheetJS cellDates: true)
  if (input instanceof Date) {
    if (Number.isNaN(input.getTime())) return null;
    // SheetJS creates UTC-aligned dates when reading Excel cells; add small rounding tolerance for leap/ms drift
    const rounded = new Date(input.getTime() + 43200000); // shift +12h before reading UTC date only if near midnight? Better: check local vs UTC cleanly:
    const y = input.getUTCFullYear();
    const m = input.getUTCMonth() + 1;
    const d = input.getUTCDate();
    if (input.getUTCHours() === 23 && input.getUTCMinutes() >= 59) {
      return formatYmd(rounded.getUTCFullYear(), rounded.getUTCMonth() + 1, rounded.getUTCDate());
    }
    return formatYmd(y, m, d);
  }

  // Excel serial date number (integer or float with fractional day timestamp)
  if (typeof input === 'number' && Number.isFinite(input) && input > 25000 && input < 65000) {
    const excelEpochMs = Date.UTC(1899, 11, 30);
    const wholeDays = Math.floor(input + 1e-6);
    const date = new Date(excelEpochMs + wholeDays * 86400000);
    if (!Number.isNaN(date.getTime())) {
      return formatYmd(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate());
    }
  }

  const raw = String(input).trim().replace(/^['"]+|['"]+$/g, '').trim();
  if (!raw) return null;

  // Numeric string Excel serial date (e.g. "46320" or "46320.54166")
  if (/^\d{5}(?:\.\d+)?$/.test(raw)) {
    const serial = Number(raw);
    if (serial > 25000 && serial < 65000) {
      return parseFlexibleDate(serial);
    }
  }

  // 1. ISO YYYY-MM-DD or YYYY/MM/DD (with optional time suffix)
  let m = raw.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[\sT].*)?$/);
  if (m) {
    return formatYmd(Number(m[1]), Number(m[2]), Number(m[3]));
  }

  // 2. DD/MM/YYYY, DD-MM-YYYY, DD.MM.YYYY, DD/MM/YY (Indian bank standard; falls back to MM/DD/YYYY if 2nd > 12)
  m = raw.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})(?:\s+\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AP]M)?)?$/i);
  if (m) {
    const first = Number(m[1]);
    const second = Number(m[2]);
    let y = Number(m[3]);
    if (y < 100) y += y >= 70 ? 1900 : 2000;

    if (second >= 1 && second <= 12 && first >= 1 && first <= 31) {
      return formatYmd(y, second, first);
    }
    if (first >= 1 && first <= 12 && second > 12 && second <= 31) {
      // Unambiguous US MM/DD/YYYY date like 11/28/2026
      return formatYmd(y, first, second);
    }
    return null;
  }

  // 3. DD MMM YYYY, DD-MMM-YY, DD MMMM YYYY, DDMMMYYYY (e.g. 01 Nov 2026, 14-October-2026, 05Nov26)
  m = raw.match(/^(\d{1,2})[\s,/-]*([A-Za-z]{3,9})[\s,/-]*(\d{2,4})(?:\s+.*)?$/);
  if (m) {
    const d = Number(m[1]);
    const mo = MONTHS_MAP[m[2].toLowerCase()];
    let y = Number(m[3]);
    if (y < 100) y += y >= 70 ? 1900 : 2000;
    if (mo) return formatYmd(y, mo, d);
  }

  // 4. MMM DD, YYYY or MMMM DD YYYY (e.g. Nov 14, 2026)
  m = raw.match(/^([A-Za-z]{3,9})[\s-]+(\d{1,2}),?[\s-]+(\d{2,4})(?:\s+.*)?$/);
  if (m) {
    const mo = MONTHS_MAP[m[1].toLowerCase()];
    const d = Number(m[2]);
    let y = Number(m[3]);
    if (y < 100) y += y >= 70 ? 1900 : 2000;
    if (mo) return formatYmd(y, mo, d);
  }

  return null;
}

export function parseAmountValue(input: unknown): number {
  if (typeof input === 'number') {
    return Number.isFinite(input) ? Math.round(Math.abs(input) * 100) / 100 : 0;
  }
  if (input === null || input === undefined) return 0;
  const raw = String(input).trim();
  if (!raw || /^[-–—]+$/.test(raw) || raw.toLowerCase() === 'nil' || raw.toLowerCase() === 'na') {
    return 0;
  }

  const cleaned = raw
    .replace(/(?:^|\b)(?:INR\.?|RS\.?|USD)\s*/gi, '')
    .replace(/[₹$,\s()]/g, '')
    .replace(/^(?:CR|DR)/i, '')
    .replace(/(?:CR|DR)$/i, '')
    .replace(/^[+-]/, '')
    .trim();

  if (!cleaned) return 0;
  const num = Number(cleaned);
  return Number.isFinite(num) ? Math.round(Math.abs(num) * 100) / 100 : 0;
}

export function parseSignedAmount(input: unknown): number {
  if (typeof input === 'number') {
    return Number.isFinite(input) ? Math.round(input * 100) / 100 : 0;
  }
  if (input === null || input === undefined) return 0;
  const raw = String(input).trim();
  if (!raw || /^[-–—]+$/.test(raw)) return 0;

  const isNegative =
    raw.startsWith('-') ||
    /^\(.*\)$/.test(raw) ||
    /(?:^|\s|\d)DR$/i.test(raw) ||
    /^DR(?:\s|\d)/i.test(raw);
  const isPositive =
    raw.startsWith('+') ||
    /(?:^|\s|\d)CR$/i.test(raw) ||
    /^CR(?:\s|\d)/i.test(raw);

  const abs = parseAmountValue(raw);
  if (abs === 0) return 0;
  if (isNegative && !isPositive) return -abs;
  return abs;
}

function isCombinedTypeHeader(h: string): boolean {
  return (
    /debit\s*[/|&,-]\s*credit/i.test(h) ||
    /credit\s*[/|&,-]\s*debit/i.test(h) ||
    /\bdr\s*[/|&,-]\s*cr\b/i.test(h) ||
    /\bcr\s*[/|&,-]\s*dr\b/i.test(h) ||
    /\bd\s*[/|&]\s*c\b/i.test(h) ||
    /\bc\s*[/|&]\s*d\b/i.test(h)
  );
}

export function isNoiseOrSeparatorRow(cells: string[]): boolean {
  const nonEmpty = cells.map((c) => String(c ?? '').trim()).filter(Boolean);
  if (nonEmpty.length === 0) return true;

  const joined = nonEmpty.join(' ');
  // Pure separator rows like "******** ********" or "--------"
  if (/^[\s*\-=_.,:;|/\\]+$/.test(joined)) return true;

  // Statement footers / summary rows (HDFC, SBI, ICICI, Axis, Kotak, PNB)
  if (
    /^(opening\s*balance|closing\s*balance|statement\s*summary|total\s*(debit|credit|withdrawal|deposit|amount)?s?:?|page\s+\d+|generated\s+on|end\s+of\s+statement|brought\s+forward|carried\s+forward|b\/f|c\/f|this\s+is\s+a\s+computer\s+generated|dr\s*count|cr\s*count)/i.test(
      nonEmpty[0]
    )
  ) {
    return true;
  }

  return false;
}

/**
 * Automatically finds the header row inside messy Indian bank CSV/Excel sheets
 * (which often have 5-25 lines of account metadata before the table header).
 */
export function detectHeaderRowIndex(matrix: string[][]): number {
  const strongKeywords = [
    'date', 'txn date', 'tran date', 'transaction date', 'value date', 'value dt',
    'narration', 'description', 'particulars', 'transaction remarks', 'remarks',
    'withdrawal', 'debit', 'deposit', 'credit', 'closing balance', 'balance',
    'chq', 'cheque', 'ref no', 'amount', 'dr/cr', 'cr/dr',
  ];

  let bestIndex = 0;
  let bestScore = -1;
  const maxScan = Math.min(matrix.length, 50);

  for (let i = 0; i < maxScan; i++) {
    const row = matrix[i];
    if (!row || row.length < 3) continue;
    const nonEmptyCells = row.map((c) => String(c ?? '').trim()).filter(Boolean);
    if (nonEmptyCells.length < 3) continue;
    if (isNoiseOrSeparatorRow(nonEmptyCells)) continue;

    // A header row shouldn't start with an actual transaction date value
    if (parseFlexibleDate(nonEmptyCells[0])) continue;

    let score = 0;
    let hasDateHeader = false;
    let hasDescOrAmtHeader = false;

    for (const cell of nonEmptyCells) {
      const lower = cell.toLowerCase().replace(/\s+/g, ' ');
      if (lower.length > 48) continue; // long sentence = disclaimer/note, not a column header
      if (strongKeywords.some((kw) => lower === kw || lower.includes(kw))) {
        score += 2;
        if (lower.includes('date') || lower.includes('dt')) hasDateHeader = true;
        if (
          lower.includes('narration') ||
          lower.includes('description') ||
          lower.includes('particulars') ||
          lower.includes('remarks') ||
          lower.includes('withdrawal') ||
          lower.includes('debit') ||
          lower.includes('amount')
        ) {
          hasDescOrAmtHeader = true;
        }
      }
    }

    if (hasDateHeader && hasDescOrAmtHeader) score += 3;
    if (score > bestScore) {
      bestScore = score;
      bestIndex = i;
    }
  }

  return bestScore >= 4 ? bestIndex : 0;
}

export function inferColumnMapping(headers: string[], bankPreset: BankCode): ColumnMapping {
  const lower = headers.map((h) => String(h ?? '').toLowerCase().replace(/\s+/g, ' ').trim());

  const findCol = (patterns: RegExp[], exclude?: (h: string, idx: number) => boolean): number => {
    for (const pat of patterns) {
      const idx = lower.findIndex((h, i) => pat.test(h) && (!exclude || !exclude(h, i)));
      if (idx !== -1) return idx;
    }
    return -1;
  };

  // Prefer Transaction Date over Value Date
  const dateCol = findCol(
    [
      /^(txn|tran|transaction|posting|post|book)?\s*date\b/,
      /^date\b/,
      /\bdate\b/,
    ],
    (h) => /value\s*(date|dt)/.test(h)
  );
  const fallbackDateCol =
    dateCol !== -1 ? dateCol : findCol([/value\s*(date|dt)/, /\bdt\b/]);

  const narrationCol = findCol([
    /\bnarration\b/,
    /\bparticulars\b/,
    /transaction\s*remarks?/,
    /\bdescription\b/,
    /\bremarks?\b/,
    /\bdetails?\b/,
    /\bmerchant\b/,
  ]);

  const refCol = findCol(
    [
      /chq\.?\s*\/?\s*ref/,
      /ref\.?\s*no/,
      /\breference\b/,
      /\butr\b/,
      /chq|cheque/,
    ],
    (h) => /\bdate\b/.test(h)
  );

  // CRITICAL: Never map combined "Debit / Credit" or "Dr / Cr" indicator column to debitCol or creditCol!
  const debitCol = findCol(
    [
      /withdrawal/,
      /\bdebit\b/,
      /\bdr\.?\s*(amt|amount)\b/,
      /^dr\.?$/,
      /\(dr\)/,
    ],
    (h) => isCombinedTypeHeader(h) || /\bcount\b/.test(h)
  );

  const creditCol = findCol(
    [
      /deposit/,
      /\bcredit\b/,
      /\bcr\.?\s*(amt|amount)\b/,
      /^cr\.?$/,
      /\(cr\)/,
    ],
    (h) => isCombinedTypeHeader(h) || /\bcount\b/.test(h)
  );

  const amountCol =
    debitCol === -1 && creditCol === -1
      ? findCol(
          [/^(txn|tran|transaction)?\s*amount/, /\bamount\b/, /\bamt\.?\b/],
          (h) => /balance|closing/.test(h)
        )
      : -1;

  // For single-amount statements (Kotak, Axis, generic), find the FIRST Dr/Cr indicator column
  // (Kotak has two Dr/Cr columns: one for Amount and one for Balance; findIndex picks the first!)
  const typeCol = findCol(
    [
      /^dr\s*[/|&,-]\s*cr$/,
      /^cr\s*[/|&,-]\s*dr$/,
      /debit\s*[/|&,-]\s*credit/,
      /credit\s*[/|&,-]\s*debit/,
      /\bdr\s*[/|&,-]\s*cr\b/,
      /\bcr\s*[/|&,-]\s*dr\b/,
      /^(d\/c|c\/d|type|txn\s*type|transaction\s*type|indicator)$/,
    ],
    (_h, idx) => idx === debitCol || idx === creditCol || idx === amountCol
  );

  const balanceCol = findCol(
    [/closing\s*bal/, /running\s*bal/, /\bbalance\b/, /\bbal\.?$/],
    (h) => isCombinedTypeHeader(h) || /opening/.test(h)
  );

  // Preset fallbacks ONLY if header text was completely unrecognizable (e.g. headerless export)
  if (fallbackDateCol === -1 && narrationCol === -1 && headers.length >= 6) {
    if (bankPreset === 'HDFC') {
      return { dateCol: 0, narrationCol: 1, refCol: 2, debitCol: 4, creditCol: 5, amountCol: -1, typeCol: -1, balanceCol: 6 };
    }
    if (bankPreset === 'SBI') {
      return { dateCol: 0, narrationCol: 2, refCol: 3, debitCol: 4, creditCol: 5, amountCol: -1, typeCol: -1, balanceCol: 6 };
    }
  }

  return {
    dateCol: fallbackDateCol !== -1 ? fallbackDateCol : 0,
    narrationCol: narrationCol !== -1 ? narrationCol : Math.min(1, Math.max(0, headers.length - 1)),
    refCol,
    debitCol,
    creditCol,
    amountCol,
    typeCol,
    balanceCol,
  };
}

export function buildTabularDataAtHeaderRow(
  rawMatrix: string[][],
  headerRowIndex: number,
  sheetNames?: string[],
  selectedSheet?: string
): RawTabularData {
  const safeIdx = Math.max(0, Math.min(headerRowIndex, Math.max(0, rawMatrix.length - 1)));
  const headers = (rawMatrix[safeIdx] || []).map((c) => String(c ?? '').trim());
  const rows = rawMatrix
    .slice(safeIdx + 1)
    .filter((r) => !isNoiseOrSeparatorRow(r));

  return {
    rawMatrix,
    headers,
    rows,
    headerRowIndex: safeIdx,
    sheetNames,
    selectedSheet,
  };
}

export function parseCsvText(rawText: string): RawTabularData {
  // Strip UTF-8 BOM frequently present in HDFC / SBI / ICICI CSV downloads
  const text = rawText.replace(/^\uFEFF/, '');

  // Explicitly detect TSV (common in SBI .xls/.txt exports) so commas inside Indian amounts
  // like "1,63,025.00" never trick PapaParse into guessing ',' as the delimiter!
  const sampleLines = text.split(/\r?\n/).filter((l) => l.trim().length > 0).slice(0, 60);
  const tabbedLines = sampleLines.filter((l) => (l.match(/\t/g) || []).length >= 3).length;
  const explicitDelimiter = tabbedLines >= 2 ? '\t' : undefined;

  const parsed = Papa.parse<string[]>(text, {
    skipEmptyLines: true,
    delimiter: explicitDelimiter,
    delimitersToGuess: [',', '\t', ';', '|'],
  });

  const rawMatrix = (parsed.data || []).map((row) =>
    Array.isArray(row) ? row.map((c) => String(c ?? '').trim()) : []
  );

  const headerRowIndex = detectHeaderRowIndex(rawMatrix);
  return buildTabularDataAtHeaderRow(rawMatrix, headerRowIndex);
}

function formatExcelCellValue(cell: unknown): string {
  if (cell === null || cell === undefined) return '';
  if (cell instanceof Date) {
    const iso = parseFlexibleDate(cell);
    return iso || '';
  }
  if (typeof cell === 'number') {
    return Number.isFinite(cell) ? String(cell) : '';
  }
  return String(cell).trim();
}

export function parseExcelBuffer(buffer: ArrayBuffer, sheetName?: string): RawTabularData {
  // Some Indian banks (e.g. SBI) export plain TSV/CSV text saved with a `.xls` extension!
  // Detect plain text cleanly if it doesn't start with ZIP (PK\x03\x04), OLE2 (\xD0\xCF), or HTML (<).
  const headBytes = new Uint8Array(buffer.slice(0, 16));
  const isZip = headBytes[0] === 0x50 && headBytes[1] === 0x4b;
  const isOle2 = headBytes[0] === 0xd0 && headBytes[1] === 0xcf && headBytes[2] === 0x11 && headBytes[3] === 0xe0;

  if (!isZip && !isOle2) {
    const textPreview = new TextDecoder('utf-8', { fatal: false }).decode(buffer.slice(0, 512)).trim();
    const looksLikeHtml = /^<(!doctype|html|table|meta|head)/i.test(textPreview);
    if (!looksLikeHtml && (textPreview.includes('\t') || textPreview.includes(','))) {
      const fullText = new TextDecoder('utf-8', { fatal: false }).decode(buffer);
      return parseCsvText(fullText);
    }
  }

  const workbook = XLSX.read(buffer, { type: 'array', cellDates: true, raw: true });
  const sheetNames = workbook.SheetNames;
  if (!sheetNames || sheetNames.length === 0) {
    throw new Error('The Excel workbook contains no readable sheets.');
  }

  const selectedSheet = sheetName && sheetNames.includes(sheetName) ? sheetName : sheetNames[0];
  const sheet = workbook.Sheets[selectedSheet];

  const matrixRaw = XLSX.utils.sheet_to_json<unknown[]>(sheet, {
    header: 1,
    defval: '',
    raw: true,
  });

  const rawMatrix: string[][] = matrixRaw.map((row) =>
    (Array.isArray(row) ? row : []).map(formatExcelCellValue)
  );

  const headerRowIndex = detectHeaderRowIndex(rawMatrix);
  return buildTabularDataAtHeaderRow(rawMatrix, headerRowIndex, sheetNames, selectedSheet);
}

function classifyDirectionFromTypeCell(rawType: string): 'debit' | 'credit' | null {
  const t = rawType.toUpperCase().replace(/[^A-Z]/g, '');
  if (!t) return null;
  if (t === 'CR' || t === 'C' || t === 'CREDIT' || t === 'DEPOSIT' || t === 'DEP') return 'credit';
  if (t === 'DR' || t === 'D' || t === 'DEBIT' || t === 'WITHDRAWAL' || t === 'WDL') return 'debit';
  return null;
}

export function buildPreviewRowsFromTabular(params: {
  rows: string[][];
  mapping: ColumnMapping;
  accountId: string;
  existingHashes: Set<string>;
}): ParsedRowPreview[] {
  const { rows, mapping, accountId, existingHashes } = params;
  const occurrenceCounts = new Map<string, number>();
  const previews: ParsedRowPreview[] = [];

  for (const row of rows) {
    if (isNoiseOrSeparatorRow(row)) continue;

    const rawDate = mapping.dateCol >= 0 ? String(row[mapping.dateCol] ?? '').trim() : '';
    const rawNarr = mapping.narrationCol >= 0 ? String(row[mapping.narrationCol] ?? '').trim() : '';
    const rawRef = mapping.refCol >= 0 ? String(row[mapping.refCol] ?? '').trim() : '';
    const rawBal = mapping.balanceCol >= 0 ? String(row[mapping.balanceCol] ?? '').trim() : '';

    // Stop or skip HDFC/SBI trailing summary blocks embedded after transactions
    if (
      /^(statement\s*summary|opening\s*balance|closing\s*balance|total\s*debit|total\s*credit|dr\s*count|cr\s*count)/i.test(
        rawDate || rawNarr
      )
    ) {
      continue;
    }

    const parsedDate = parseFlexibleDate(rawDate);

    let debit = 0;
    let credit = 0;

    if (mapping.debitCol >= 0 || mapping.creditCol >= 0) {
      debit = mapping.debitCol >= 0 ? parseAmountValue(row[mapping.debitCol]) : 0;
      credit = mapping.creditCol >= 0 ? parseAmountValue(row[mapping.creditCol]) : 0;
    } else if (mapping.amountCol >= 0) {
      const rawAmt = row[mapping.amountCol];
      const rawType = mapping.typeCol >= 0 ? String(row[mapping.typeCol] ?? '').trim() : '';
      const dirFromType = classifyDirectionFromTypeCell(rawType);

      if (dirFromType === 'credit') {
        credit = parseAmountValue(rawAmt);
      } else if (dirFromType === 'debit') {
        debit = parseAmountValue(rawAmt);
      } else {
        const signed = parseSignedAmount(rawAmt);
        if (signed < 0) debit = Math.abs(signed);
        else if (signed > 0) credit = signed;
      }
    }

    // Skip blank metadata/continuation rows that have neither a date nor any monetary value
    if (!parsedDate && debit === 0 && credit === 0) {
      continue;
    }

    // Ignore summary rows that have no date and mention totals
    if (!parsedDate && /\b(total|summary|balance|opening|closing)\b/i.test(rawNarr)) {
      continue;
    }

    const originalNarration =
      [rawNarr, rawRef && !rawNarr.includes(rawRef) ? rawRef : '']
        .filter(Boolean)
        .join(' ')
        .trim() || 'Bank Transaction';

    const parsed = parseNarration(originalNarration);
    const refNo = rawRef && !/^0+$/.test(rawRef) ? rawRef : parsed.referenceNo;
    const balance = rawBal ? parseSignedAmount(rawBal) : undefined;

    const validationErrors: string[] = [];
    if (!parsedDate) validationErrors.push('Invalid or missing date');
    if (debit === 0 && credit === 0) validationErrors.push('Amount is zero');
    if (debit > 0 && credit > 0) validationErrors.push('Both debit and credit populated');

    const baseSig = `${parsedDate || rawDate}|${debit.toFixed(2)}|${credit.toFixed(2)}|${
      refNo || originalNarration.toLowerCase()
    }|${balance !== undefined ? balance.toFixed(2) : ''}`;
    const occ = (occurrenceCounts.get(baseSig) || 0) + 1;
    occurrenceCounts.set(baseSig, occ);

    const dedupeHash = computeDedupeHash({
      accountId,
      date: parsedDate || rawDate || '',
      debit,
      credit,
      originalNarration,
      referenceNo: refNo,
      balance,
      occurrenceIndex: occ,
    });

    const isDuplicate = existingHashes.has(dedupeHash);

    previews.push({
      tempId: generateId('row'),
      date: parsedDate || '',
      originalNarration,
      description: parsed.description,
      beneficiary: parsed.beneficiary,
      upiId: parsed.upiId,
      referenceNo: refNo,
      debit,
      credit,
      balance,
      transactionType: parsed.transactionType,
      dedupeHash,
      isDuplicate,
      selected: !isDuplicate && validationErrors.length === 0,
      validationErrors,
      categoryConfidence: 'uncategorized',
    });
  }

  return previews;
}

const DATE_PREFIX_REGEX =
  /^(\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}|\d{1,2}[\s-/][A-Za-z]{3,9}[\s-/]\d{2,4}|\d{4}[-/.]\d{1,2}[-/.]\d{1,2})\b/;

const AMOUNT_TOKEN_GLOBAL =
  /(?:^|[\s₹])((?:\d{1,3}(?:,\d{2,3})+|\d+)\.\d{2}(?:\s*(?:CR|DR))?)(?=$|\s|[,;])/gi;

function extractAmountMatchesFromText(text: string): Array<{
  raw: string;
  val: number;
  index: number;
  isCr: boolean;
  isDr: boolean;
}> {
  const results: Array<{
    raw: string;
    val: number;
    index: number;
    isCr: boolean;
    isDr: boolean;
  }> = [];

  // Create fresh RegExp instance every call so global lastIndex NEVER leaks across calls
  const regex = new RegExp(AMOUNT_TOKEN_GLOBAL.source, 'gi');
  let m: RegExpExecArray | null;
  while ((m = regex.exec(text)) !== null) {
    const token = m[1].trim();
    const val = parseAmountValue(token);
    results.push({
      raw: token,
      val,
      index: m.index + (m[0].length - m[1].length),
      isCr: /CR$/i.test(token),
      isDr: /DR$/i.test(token),
    });
  }
  return results;
}

function detectOpeningBalanceFromLines(lines: string[]): number | undefined {
  for (const line of lines.slice(0, 40)) {
    if (/(opening\s*balance|balance\s*b\/f|brought\s*forward)/i.test(line)) {
      const amounts = extractAmountMatchesFromText(line);
      if (amounts.length > 0) {
        return amounts[amounts.length - 1].val;
      }
    }
  }
  return undefined;
}

function detectPdfColumnGeometry(lines: PdfPositionedLine[]): {
  debitX?: number;
  creditX?: number;
  balanceX?: number;
} {
  for (const line of lines.slice(0, 50)) {
    const lower = line.text.toLowerCase();
    const hasDebitWord = /(withdrawal|debit|\bdr\b)/.test(lower);
    const hasCreditWord = /(deposit|credit|\bcr\b)/.test(lower);
    if (!hasDebitWord || !hasCreditWord) continue;

    let debitX: number | undefined;
    let creditX: number | undefined;
    let balanceX: number | undefined;

    for (const item of line.items) {
      const t = item.str.toLowerCase().trim();
      if (!t || isCombinedTypeHeader(t)) continue;
      const center = item.x + item.width / 2;
      if (debitX === undefined && /(withdrawal|debit|^dr\.?$)/.test(t)) {
        debitX = center;
      } else if (creditX === undefined && /(deposit|credit|^cr\.?$)/.test(t)) {
        creditX = center;
      } else if (balanceX === undefined && /(balance|bal\.?$)/.test(t)) {
        balanceX = center;
      }
    }

    if (debitX !== undefined && creditX !== undefined) {
      return { debitX, creditX, balanceX };
    }
  }
  return {};
}

function inferDirectionFromNarration(text: string): 'debit' | 'credit' {
  const u = text.toUpperCase();
  if (
    /\b(BY\s+TRANSFER|NEFT\s+CR|IMPS\s+CR|UPI\/CR|UPI-CR|CREDIT|SALARY|REFUND|INT\.PD|INTEREST\s+PAID|DIVIDEND|DEPOSIT|CASHBACK|REVERSAL)\b/.test(
      u
    )
  ) {
    return 'credit';
  }
  return 'debit';
}

interface GroupedPdfRecord {
  dateStr: string;
  parsedDate: string;
  firstLineRest: string;
  continuationText: string[];
  amountTokens: Array<{
    raw: string;
    val: number;
    xCenter?: number;
    isCr: boolean;
    isDr: boolean;
  }>;
  hasExplicitAmountsOnFirstLine: boolean;
}

function isPdfHeaderOrFooterLine(line: string): boolean {
  return /^(page\s+\d+|statement\s+of\s+account|account\s+(number|no|holder|statement)|branch\s*:|ifsc\s*:|micr\s*:|opening\s+balance|closing\s+balance|statement\s+summary|date\s+narration|txn\s+date|tran\s+date|transaction\s+date|generated\s+on|this\s+is\s+a\s+computer|end\s+of\s+statement|\*{4,}|-{4,}|={4,})/i.test(
    line.trim()
  );
}

/**
 * Parses PDF lines with X-coordinate column geometry, opening/running balance verification,
 * and safe multi-line narration stitching.
 */
export function parsePdfPositionedLines(
  lines: PdfPositionedLine[],
  accountId: string,
  existingHashes: Set<string>
): {
  rows: ParsedRowPreview[];
  detectedColumns: { debitX?: number; creditX?: number; balanceX?: number };
  openingBalance?: number;
} {
  const rawTexts = lines.map((l) => l.text);
  const openingBalance = detectOpeningBalanceFromLines(rawTexts);
  const detectedColumns = detectPdfColumnGeometry(lines);

  const grouped: GroupedPdfRecord[] = [];

  for (const line of lines) {
    const clean = line.text.replace(/\s+/g, ' ').trim();
    if (!clean || isPdfHeaderOrFooterLine(clean)) continue;

    const dateMatch = clean.match(DATE_PREFIX_REGEX);
    if (dateMatch) {
      const parsedDate = parseFlexibleDate(dateMatch[1]);
      if (parsedDate) {
        const rest = clean.slice(dateMatch[0].length).trim();

        // Extract positioned amount tokens directly from PDF items if available
        const positionedAmounts: GroupedPdfRecord['amountTokens'] = [];
        for (const item of line.items) {
          const matches = extractAmountMatchesFromText(item.str);
          for (const m of matches) {
            positionedAmounts.push({
              raw: m.raw,
              val: m.val,
              xCenter: item.x + item.width / 2,
              isCr: m.isCr,
              isDr: m.isDr,
            });
          }
        }

        // Fallback to full line text regex if tokens were split across PDF text chunks
        const finalAmounts =
          positionedAmounts.length > 0
            ? positionedAmounts
            : extractAmountMatchesFromText(rest).map((m) => ({
                raw: m.raw,
                val: m.val,
                isCr: m.isCr,
                isDr: m.isDr,
              }));

        grouped.push({
          dateStr: dateMatch[1],
          parsedDate,
          firstLineRest: rest,
          continuationText: [],
          amountTokens: finalAmounts,
          hasExplicitAmountsOnFirstLine: finalAmounts.length > 0,
        });
        continue;
      }
    }

    // Continuation line of a wrapped multi-line transaction
    if (grouped.length > 0 && clean.length <= 180) {
      const current = grouped[grouped.length - 1];
      const lineAmounts = extractAmountMatchesFromText(clean);

      if (!current.hasExplicitAmountsOnFirstLine && lineAmounts.length > 0) {
        // Amounts appeared on the second line of this transaction
        for (const item of line.items) {
          const ms = extractAmountMatchesFromText(item.str);
          for (const m of ms) {
            current.amountTokens.push({
              raw: m.raw,
              val: m.val,
              xCenter: item.x + item.width / 2,
              isCr: m.isCr,
              isDr: m.isDr,
            });
          }
        }
        if (current.amountTokens.length === 0) {
          current.amountTokens.push(
            ...lineAmounts.map((m) => ({
              raw: m.raw,
              val: m.val,
              isCr: m.isCr,
              isDr: m.isDr,
            }))
          );
        }
        current.hasExplicitAmountsOnFirstLine = true;
        // Keep text before first amount on this continuation line
        const narrPart = clean.slice(0, lineAmounts[0].index).trim();
        if (narrPart) current.continuationText.push(narrPart);
      } else if (lineAmounts.length === 0) {
        // Pure wrapped narration text (e.g., UPI handle or remarks on line 2)
        current.continuationText.push(clean);
      }
    }
  }

  const occurrenceCounts = new Map<string, number>();
  const previews: ParsedRowPreview[] = [];
  let prevBalance: number | undefined = openingBalance;

  for (const rec of grouped) {
    if (rec.amountTokens.length === 0) continue;

    let debit = 0;
    let credit = 0;
    let balance: number | undefined;

    // Extract clean narration from firstLineRest (stripping trailing amount tokens & optional value date)
    const firstLineMatches = extractAmountMatchesFromText(rec.firstLineRest);
    const firstNarrPart =
      firstLineMatches.length > 0
        ? rec.firstLineRest.slice(0, firstLineMatches[0].index).trim()
        : rec.firstLineRest;

    const cleanFirstNarr = firstNarrPart
      .replace(DATE_PREFIX_REGEX, '') // strip optional second Value Date column
      .trim();

    const originalNarration = [cleanFirstNarr, ...rec.continuationText]
      .filter(Boolean)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim() || 'Bank Transaction';

    // Determine Debit / Credit / Balance cleanly:
    // Case A: 3+ amount tokens on one row (e.g., Debit = 0.00, Credit = 5000.00, Balance = 145000.00)
    if (rec.amountTokens.length >= 3) {
      balance = rec.amountTokens[rec.amountTokens.length - 1].val;
      const candCredit = rec.amountTokens[rec.amountTokens.length - 2].val;
      const candDebit = rec.amountTokens[rec.amountTokens.length - 3].val;
      if (candDebit > 0 && candCredit === 0) {
        debit = candDebit;
      } else if (candCredit > 0 && candDebit === 0) {
        credit = candCredit;
      } else {
        debit = candDebit;
        credit = candCredit;
      }
      prevBalance = balance;
    } else if (rec.amountTokens.length === 2) {
      // Standard Indian bank PDF row: [Transaction Amount, Closing Balance]
      const txTok = rec.amountTokens[0];
      const balTok = rec.amountTokens[1];
      balance = balTok.val;
      const amt = txTok.val;

      if (txTok.isCr) {
        credit = amt;
      } else if (txTok.isDr) {
        debit = amt;
      } else if (prevBalance !== undefined) {
        // 1st priority: exact mathematical running-balance check!
        if (Math.abs(prevBalance + amt - balance) <= 0.05) {
          credit = amt;
        } else if (Math.abs(prevBalance - amt - balance) <= 0.05) {
          debit = amt;
        } else if (
          txTok.xCenter !== undefined &&
          detectedColumns.debitX !== undefined &&
          detectedColumns.creditX !== undefined
        ) {
          // 2nd priority: PDF column X-coordinate geometry!
          const distDebit = Math.abs(txTok.xCenter - detectedColumns.debitX);
          const distCredit = Math.abs(txTok.xCenter - detectedColumns.creditX);
          if (distCredit < distDebit) credit = amt;
          else debit = amt;
        } else {
          const dir = inferDirectionFromNarration(originalNarration);
          if (dir === 'credit') credit = amt;
          else debit = amt;
        }
      } else if (
        txTok.xCenter !== undefined &&
        detectedColumns.debitX !== undefined &&
        detectedColumns.creditX !== undefined
      ) {
        // Row #1 when no opening balance printed: use exact PDF X-coordinate column geometry!
        const distDebit = Math.abs(txTok.xCenter - detectedColumns.debitX);
        const distCredit = Math.abs(txTok.xCenter - detectedColumns.creditX);
        if (distCredit < distDebit) credit = amt;
        else debit = amt;
      } else {
        const dir = inferDirectionFromNarration(originalNarration);
        if (dir === 'credit') credit = amt;
        else debit = amt;
      }
      prevBalance = balance;
    } else {
      // Single amount token on row (no balance column)
      const txTok = rec.amountTokens[0];
      const amt = txTok.val;
      if (txTok.isCr) credit = amt;
      else if (txTok.isDr) debit = amt;
      else if (
        txTok.xCenter !== undefined &&
        detectedColumns.debitX !== undefined &&
        detectedColumns.creditX !== undefined
      ) {
        const distDebit = Math.abs(txTok.xCenter - detectedColumns.debitX);
        const distCredit = Math.abs(txTok.xCenter - detectedColumns.creditX);
        if (distCredit < distDebit) credit = amt;
        else debit = amt;
      } else {
        const dir = inferDirectionFromNarration(originalNarration);
        if (dir === 'credit') credit = amt;
        else debit = amt;
      }
    }

    const parsed = parseNarration(originalNarration);
    const validationErrors: string[] = [];
    if (debit === 0 && credit === 0) validationErrors.push('Could not extract transaction amount');
    if (debit > 0 && credit > 0) validationErrors.push('Both debit and credit populated');

    const baseSig = `${rec.parsedDate}|${debit.toFixed(2)}|${credit.toFixed(2)}|${
      parsed.referenceNo || originalNarration.toLowerCase()
    }|${balance !== undefined ? balance.toFixed(2) : ''}`;
    const occ = (occurrenceCounts.get(baseSig) || 0) + 1;
    occurrenceCounts.set(baseSig, occ);

    const dedupeHash = computeDedupeHash({
      accountId,
      date: rec.parsedDate,
      debit,
      credit,
      originalNarration,
      referenceNo: parsed.referenceNo,
      balance,
      occurrenceIndex: occ,
    });

    const isDuplicate = existingHashes.has(dedupeHash);

    previews.push({
      tempId: generateId('pdfrow'),
      date: rec.parsedDate,
      originalNarration,
      description: parsed.description,
      beneficiary: parsed.beneficiary,
      upiId: parsed.upiId,
      referenceNo: parsed.referenceNo,
      debit,
      credit,
      balance,
      transactionType: parsed.transactionType,
      dedupeHash,
      isDuplicate,
      selected: !isDuplicate && validationErrors.length === 0,
      validationErrors,
      categoryConfidence: 'uncategorized',
    });
  }

  return { rows: previews, detectedColumns, openingBalance };
}

export function parseLinesToPreviewRows(
  lines: string[],
  accountId: string,
  existingHashes: Set<string>
): ParsedRowPreview[] {
  const positioned: PdfPositionedLine[] = lines.map((text, idx) => ({
    y: 1000 - idx * 12,
    pageNum: 1,
    text,
    items: [],
  }));
  return parsePdfPositionedLines(positioned, accountId, existingHashes).rows;
}

/**
 * Recomputes dedupe hashes, duplicate flags, and validation errors after inline edits
 * or target account switches on the Import Preview step.
 */
export function recomputePreviewDuplicates(
  rows: ParsedRowPreview[],
  accountId: string,
  existingHashes: Set<string>
): ParsedRowPreview[] {
  const occurrenceCounts = new Map<string, number>();

  return rows.map((row) => {
    const errors: string[] = [];
    const validDate = parseFlexibleDate(row.date);
    if (!validDate) errors.push('Invalid date (YYYY-MM-DD)');
    if (row.debit === 0 && row.credit === 0) errors.push('Amount is zero');
    if (row.debit > 0 && row.credit > 0) errors.push('Both debit and credit populated');

    const normalizedDate = validDate || row.date;
    const baseSig = `${normalizedDate}|${row.debit.toFixed(2)}|${row.credit.toFixed(2)}|${
      row.referenceNo || row.originalNarration.toLowerCase()
    }|${row.balance !== undefined ? row.balance.toFixed(2) : ''}`;
    const occ = (occurrenceCounts.get(baseSig) || 0) + 1;
    occurrenceCounts.set(baseSig, occ);

    const dedupeHash = computeDedupeHash({
      accountId,
      date: normalizedDate,
      debit: row.debit,
      credit: row.credit,
      originalNarration: row.originalNarration,
      referenceNo: row.referenceNo,
      balance: row.balance,
      occurrenceIndex: occ,
    });

    const isDuplicate = existingHashes.has(dedupeHash);

    return {
      ...row,
      date: normalizedDate,
      dedupeHash,
      isDuplicate,
      validationErrors: errors,
      selected: isDuplicate || errors.length > 0 ? false : row.selected,
    };
  });
}

export function generateSampleBankCsv(bank: BankCode = 'HDFC'): string {
  if (bank === 'SBI') {
    return [
      'Account Name,Savings Account',
      'Account Number,00000038491027304',
      'Branch,KORAMANGALA BENGALURU',
      '',
      'Txn Date,Value Date,Description,Ref No./Cheque No.,Debit,Credit,Balance',
      '01 Nov 2026,01 Nov 2026,TO TRANSFER-UPI/DR/630519284011/SWIGGY/ICIC/swiggy@icici/Dinner,630519284011,645.00,,142355.00',
      '03 Nov 2026,03 Nov 2026,TO TRANSFER-UPI/DR/630784129304/BESCOM ELECTRICITY/HDFC/bescom@hdfcbank/Bill,630784129304,2480.00,,139875.00',
      '05 Nov 2026,05 Nov 2026,BY TRANSFER-IMPS/630911223344/SELF HDFC TRANSFER/HDFC0000123,630911223344,,25000.00,164875.00',
      '08 Nov 2026,08 Nov 2026,TO TRANSFER-UPI/DR/631255443322/INDIAN OIL PETROL/SBIN/ioclfuel@sbi/Petrol,631255443322,1850.00,,163025.00',
      '12 Nov 2026,12 Nov 2026,TO TRANSFER-UPI/DR/631699887766/RAHUL SHARMA/OKAXIS/rahul123@okaxis/Split Dinner,631699887766,1200.00,,161825.00',
    ].join('\n');
  }

  return [
    'Date,Narration,Chq./Ref.No.,Value Dt,Withdrawal Amt.,Deposit Amt.,Closing Balance',
    '02/11/2026,NEFT CR-INFOSYS TECHNOLOGIES LTD-SALARY NOV 2026,HDFCN26306019284,02/11/2026,,135000.00,318450.00',
    '03/11/2026,UPI-ZOMATO-zomato@hdfcbank-HDFC0000240-630719283746-Lunch Order,630719283746,03/11/2026,540.00,,317910.00',
    '05/11/2026,IMPS-630911223344-SELF SBI TRANSFER-SBIN0004321-Savings,630911223344,05/11/2026,25000.00,,292910.00',
    '07/11/2026,ACH D- GROWW MUTUAL FUND SIP-NACH2631100912,NACH2631100912,07/11/2026,15000.00,,277910.00',
    '10/11/2026,UPI-AMAZON SELLER SERVICES-amazonpay@apl-UTIB0000100-631488776655-Headphones,631488776655,10/11/2026,3499.00,,274411.00',
    '14/11/2026,UPI-APOLLO PHARMACY-apollo@icici-ICIC0000042-631811229900-Medicines,631811229900,14/11/2026,890.00,,273521.00',
  ].join('\n');
}
