import Papa from 'papaparse';
import * as XLSX from 'xlsx';
import type {
  BankCode,
  ExtractionDiagnostics,
  ParsedRowPreview,
  PdfVisualColumnCluster,
  SkippedRowCategory,
  SkippedRowDetail,
  UnrecognizedRow,
} from '../../types/finance';
import { computeDedupeHash, parseNarration } from './narrationParser';
import {
  detectBalanceMarkerRole,
  detectPdfVisualColumns,
  isNonTransactionRole,
  parsePdfWithManualConfig,
  reconcilePreviewRows,
  type ManualPdfParseResult,
} from './pdfManualParser';
import {
  computeBalanceReconciliation,
  detectBankFromPdfLines,
  detectBankWithEvidence,
  detectChronologicalOrder,
  detectPerPageColumnGeometry,
  evaluateOcrFallbackResult,
  extractAmountMatchesFromText,
  isUsableOcrLine,
  normalizeOcrLineText,
  parsePdfStatementWithStrategies,
  reconstructPdfPositionedLines,
  type BankDetectionResult,
  type BankPdfStrategy,
  type OcrFallbackEvaluationResult,
  type PdfColumnGeometry,
  type PdfParseDetailedResult,
  type PdfPositionedItem,
  type PdfPositionedLine,
  type RawPdfTextItem,
} from './pdfStrategies';
import { generateId } from '../utils';

export {
  computeBalanceReconciliation,
  detectBalanceMarkerRole,
  detectBankFromPdfLines,
  detectBankWithEvidence,
  detectChronologicalOrder,
  detectPdfVisualColumns,
  detectPerPageColumnGeometry,
  evaluateOcrFallbackResult,
  extractAmountMatchesFromText,
  isNonTransactionRole,
  isUsableOcrLine,
  normalizeOcrLineText,
  parsePdfStatementWithStrategies,
  parsePdfWithManualConfig,
  reconcilePreviewRows,
  reconstructPdfPositionedLines,
};
export type {
  BankDetectionResult,
  BankPdfStrategy,
  ManualPdfParseResult,
  OcrFallbackEvaluationResult,
  PdfColumnGeometry,
  PdfParseDetailedResult,
  PdfPositionedItem,
  PdfPositionedLine,
  RawPdfTextItem,
};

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

export interface PdfExtractionResult {
  fileType: 'pdf';
  pageCount: number;
  pageDimensions?: Record<number, { width: number; height: number }>;
  extractedTextChars: number;
  isScannedLikely: boolean;
  hasScannedPages?: boolean;
  scannedPageNumbers?: number[];
  isPasswordProtected?: boolean;
  rawLines: string[];
  positionedLines?: PdfPositionedLine[];
  visualColumns?: PdfVisualColumnCluster[];
  perPageGeometry?: Array<{ pageNum: number; geometry: PdfColumnGeometry }>;
  parsedRows: ParsedRowPreview[];
  detectedColumns?: {
    debitX?: number;
    creditX?: number;
    amountX?: number;
    balanceX?: number;
  };
  openingBalance?: number;
  closingBalance?: number;
  diagnostics: ExtractionDiagnostics;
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

  // 3. DD MMM YYYY, DD-MMM-YY, DD MMM '26, DD MMMM YYYY, DDMMMYYYY (e.g. 01 Sep '26, 01 Nov 2026, 14-October-2026, 05Nov26)
  m = raw.match(/^(\d{1,2})[\s,/-]*([A-Za-z]{3,9})[\s,/-]*(?:['’]\s*)?(\d{2,4})(?:\s+.*)?$/);
  if (m) {
    const d = Number(m[1]);
    const mo = MONTHS_MAP[m[2].toLowerCase()];
    let y = Number(m[3]);
    if (y < 100) y += y >= 70 ? 1900 : 2000;
    if (mo) return formatYmd(y, mo, d);
  }

  // 4. MMM DD, YYYY or MMMM DD '26 (e.g. Nov 14, 2026)
  m = raw.match(/^([A-Za-z]{3,9})[\s-]+(\d{1,2}),?[\s-]+(?:['’]\s*)?(\d{2,4})(?:\s+.*)?$/);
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
    .replace(/[−]/g, '-')
    .replace(/(?:^|\b)(?:INR\.?|RS\.?|USD)\s*/gi, '')
    .replace(/[₹$,\s()]/g, '')
    .replace(/^(?:CR|DR)/i, '')
    .replace(/(?:CR|DR)$/i, '')
    .replace(/^[+-]+/, '')
    .replace(/[+-]+$/, '')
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
  const raw = String(input).trim().replace(/[−]/g, '-');
  if (!raw || /^[-–—]+$/.test(raw)) return 0;

  const isNegative =
    raw.startsWith('-') ||
    /^-?\s*[₹$]\s*-/.test(raw) ||
    /^-\s*[₹$]/.test(raw) ||
    /^(?:INR|RS)\.?\s*-/i.test(raw) ||
    /^\(.*\)$/.test(raw) ||
    /^[₹$]\s*\(.*\)$/.test(raw) ||
    /\d\s*-$/.test(raw) ||
    /(?:^|\s|\d)DR$/i.test(raw) ||
    /^DR(?:\s|\d)/i.test(raw);
  const isPositive =
    raw.startsWith('+') ||
    /^\+\s*[₹$]/.test(raw) ||
    /^[₹$]\s*\+/.test(raw) ||
    /^(?:INR|RS)\.?\s*\+/i.test(raw) ||
    /\d\s*\+$/.test(raw) ||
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

const TABULAR_SUMMARY_CELL_REGEX =
  /^(opening\s*bal(?:ance)?|closing\s*bal(?:ance)?|(?:effective\s+)?available\s*bal(?:ance)?|ledger\s*bal(?:ance)?|mod\s*bal(?:ance)?|uncleared\s*bal(?:ance)?|statement\s*summary|summary\s+of\s+(?:account|balances)|transaction\s+total|grand\s+total|total\s*(debit|credit|withdrawal|deposit|amount|balance)?s?:?|page\s+\d+|generated\s+on|end\s+of\s+statement|brought\s+forward|carried\s+forward|b\/f|c\/f|this\s+is\s+a\s+computer\s+generated|dr\s*count|cr\s*count)/i;

export function isNoiseOrSeparatorRow(cells: string[]): boolean {
  const nonEmpty = cells.map((c) => String(c ?? '').trim()).filter(Boolean);
  if (nonEmpty.length === 0) return true;

  const joined = nonEmpty.join(' ');
  // Pure separator rows like "******** ********" or "--------"
  if (/^[\s*\-=_.,:;|/\\]+$/.test(joined)) return true;

  // Statement footers / summary rows (HDFC, SBI, ICICI, Axis, Kotak, PNB, BOI, Slice)
  if (TABULAR_SUMMARY_CELL_REGEX.test(nonEmpty[0])) {
    return true;
  }

  // Summary label in 2nd cell when 1st cell is not a date (e.g. blank col0 or "Total" in col1)
  if (
    nonEmpty.length >= 2 &&
    !parseFlexibleDate(nonEmpty[0]) &&
    TABULAR_SUMMARY_CELL_REGEX.test(nonEmpty[1]) &&
    !/\b(charge|charges|fee|fees|penalty|upi|neft|imps|rtgs)\b/i.test(joined)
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
    .filter((r) => r.some((c) => String(c ?? '').trim().length > 0));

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

export interface TabularExtractionResult {
  rows: ParsedRowPreview[];
  diagnostics: ExtractionDiagnostics;
}

export function buildPreviewRowsFromTabularWithDiagnostics(params: {
  rows: string[][];
  mapping: ColumnMapping;
  accountId: string;
  existingHashes: Set<string>;
  fileType?: 'csv' | 'xlsx' | 'xls';
  bankPreset?: BankCode;
  printedOpeningBalance?: number;
  printedClosingBalance?: number;
}): TabularExtractionResult {
  const {
    rows,
    mapping,
    accountId,
    existingHashes,
    fileType = 'csv',
    bankPreset = 'GENERIC',
  } = params;
  const occurrenceCounts = new Map<string, number>();
  const previews: ParsedRowPreview[] = [];
  const unrecognizedRows: UnrecognizedRow[] = [];
  const skippedRowDetails: SkippedRowDetail[] = [];
  const skippedReasonCounts: Record<string, number> = {};
  const parsingErrors: string[] = [];
  let skippedRows = 0;
  let printedOpeningBalance: number | undefined = params.printedOpeningBalance;
  let printedClosingBalance: number | undefined = params.printedClosingBalance;

  const recordSkipped = (
    rowIndex: number,
    rawText: string,
    category: SkippedRowCategory,
    reason: string
  ) => {
    skippedRows++;
    skippedReasonCounts[reason] = (skippedReasonCounts[reason] || 0) + 1;
    if (skippedRowDetails.length < 300) {
      skippedRowDetails.push({ pageNum: 1, rowIndex, rawText, category, reason });
    }
  };

  for (let rowIdx = 0; rowIdx < rows.length; rowIdx++) {
    const row = rows[rowIdx];
    const joinedRow = row.map((c) => String(c ?? '').trim()).filter(Boolean).join(' | ');
    if (isNoiseOrSeparatorRow(row)) {
      if (!joinedRow) {
        skippedRows++;
        continue;
      }
      // Still capture opening/closing balance if present on a summary row
      if (/(opening\s*bal|brought\s*forward|b\/f)/i.test(joinedRow)) {
        const amts = extractAmountMatchesFromText(joinedRow);
        if (amts.length > 0 && printedOpeningBalance === undefined) {
          printedOpeningBalance = amts[amts.length - 1].val;
        }
        recordSkipped(
          rowIdx + 1,
          joinedRow,
          'opening_balance',
          'Opening / brought-forward balance excluded from transactions'
        );
      } else if (/(closing\s*bal|carried\s*forward|c\/f)/i.test(joinedRow)) {
        const amts = extractAmountMatchesFromText(joinedRow);
        if (amts.length > 0) {
          printedClosingBalance = amts[amts.length - 1].val;
        }
        const isClosing = /closing\s*bal/i.test(joinedRow);
        recordSkipped(
          rowIdx + 1,
          joinedRow,
          isClosing ? 'closing_balance' : 'carried_forward',
          isClosing
            ? 'Closing balance summary excluded from transactions'
            : 'Carried-forward subtotal excluded from transactions'
        );
      } else if (/available\s*bal|ledger\s*bal|mod\s*bal|uncleared\s*bal/i.test(joinedRow)) {
        recordSkipped(
          rowIdx + 1,
          joinedRow,
          'available_balance',
          'Available/ledger balance figure excluded from transactions'
        );
      } else if (/^[\s*\-=_.,:;|/\\]+$/.test(joinedRow.replace(/\s*\|\s*/g, ''))) {
        recordSkipped(rowIdx + 1, joinedRow, 'separator', 'Visual separator row');
      } else {
        recordSkipped(
          rowIdx + 1,
          joinedRow,
          'summary',
          'Statement summary, total, or footer row excluded from transactions'
        );
      }
      continue;
    }

    const rawDate = mapping.dateCol >= 0 ? String(row[mapping.dateCol] ?? '').trim() : '';
    const rawNarr = mapping.narrationCol >= 0 ? String(row[mapping.narrationCol] ?? '').trim() : '';
    const rawRef = mapping.refCol >= 0 ? String(row[mapping.refCol] ?? '').trim() : '';
    const rawBal = mapping.balanceCol >= 0 ? String(row[mapping.balanceCol] ?? '').trim() : '';

    // Skip trailing summary / balance blocks (capturing opening/closing balances),
    // while allowing dated Opening / Closing Balance rows to flow to detectBalanceMarkerRole
    // so they become marked non-transaction anchor rows (rowRole: opening_balance | closing_balance).
    const parsedDateEarly = parseFlexibleDate(rawDate);
    const isDatedOpeningOrClosing =
      Boolean(parsedDateEarly) &&
      /^(opening\s*bal(?:ance)?|closing\s*bal(?:ance)?|balance\s*(?:b\/f|c\/f|brought\s*forward|carried\s*forward)|brought\s*forward|carried\s*forward|b\/f|c\/f)\b/i.test(
        rawNarr
      );
    const summaryLabelTarget =
      TABULAR_SUMMARY_CELL_REGEX.test(rawDate)
        ? rawDate
        : !isDatedOpeningOrClosing &&
            TABULAR_SUMMARY_CELL_REGEX.test(rawNarr) &&
            !/\b(charge|charges|fee|fees|penalty|upi|neft|imps|rtgs)\b/i.test(rawNarr)
          ? rawNarr
          : '';
    if (summaryLabelTarget) {
      if (/opening\s*bal|brought\s*forward|b\/f/i.test(summaryLabelTarget)) {
        if (rawBal && printedOpeningBalance === undefined) {
          printedOpeningBalance = parseSignedAmount(rawBal);
        }
        recordSkipped(
          rowIdx + 1,
          joinedRow,
          'opening_balance',
          'Opening balance row excluded from transactions'
        );
      } else if (/closing\s*bal/i.test(summaryLabelTarget)) {
        if (rawBal) {
          printedClosingBalance = parseSignedAmount(rawBal);
        }
        recordSkipped(
          rowIdx + 1,
          joinedRow,
          'closing_balance',
          'Closing balance row excluded from transactions'
        );
      } else if (/available\s*bal|ledger\s*bal|mod\s*bal|uncleared\s*bal/i.test(summaryLabelTarget)) {
        recordSkipped(
          rowIdx + 1,
          joinedRow,
          'available_balance',
          'Available/ledger balance row excluded from transactions'
        );
      } else {
        recordSkipped(
          rowIdx + 1,
          joinedRow,
          'summary',
          'Statement summary or total row excluded from transactions'
        );
      }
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

    // Summary rows with no date that mention totals/balances
    if (!parsedDate && /\b(total|summary|balance|opening|closing|available)\b/i.test(rawNarr || joinedRow)) {
      recordSkipped(
        rowIdx + 1,
        joinedRow,
        'summary',
        'Undated summary or balance total row excluded from transactions'
      );
      continue;
    }

    // Do NOT silently discard non-empty unrecognized rows!
    if (!parsedDate && debit === 0 && credit === 0) {
      if (joinedRow.length > 0) {
        unrecognizedRows.push({
          rowIndex: rowIdx + 1,
          rawText: joinedRow,
          reason: 'Neither a valid date nor a non-zero transaction amount was found in mapped columns',
        });
      } else {
        skippedRows++;
      }
      continue;
    }

    // Preserve original transaction narration verbatim as extracted from the statement
    const originalNarration = rawNarr || rawRef || 'Bank Transaction';

    const parsed = parseNarration(originalNarration);
    const refNo = rawRef && !/^0+$/.test(rawRef) ? rawRef : parsed.referenceNo;
    let balance = rawBal ? parseSignedAmount(rawBal) : undefined;

    const markerEval = detectBalanceMarkerRole(originalNarration);
    const rowRole = markerEval.role;
    const needsManualReview = markerEval.isUncertain;
    const reviewReason = markerEval.reason;

    if (isNonTransactionRole(rowRole)) {
      if (balance === undefined) {
        balance = credit > 0 ? credit : debit > 0 ? debit : undefined;
      }
      debit = 0;
      credit = 0;
    }

    const validationErrors: string[] = [];
    if (!parsedDate) validationErrors.push('Invalid or missing date');
    if (!isNonTransactionRole(rowRole)) {
      if (!Number.isFinite(debit) || !Number.isFinite(credit) || debit < 0 || credit < 0) {
        validationErrors.push('Invalid transaction amount');
      }
      if (debit === 0 && credit === 0) validationErrors.push('Amount is zero');
      if (debit > 0 && credit > 0) validationErrors.push('Both debit and credit populated');
    }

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
      beneficiary: isNonTransactionRole(rowRole)
        ? rowRole === 'opening_balance'
          ? 'Opening Balance (Excluded)'
          : rowRole === 'closing_balance'
            ? 'Closing Balance (Excluded)'
            : 'Carried Forward (Excluded)'
        : parsed.beneficiary,
      upiId: parsed.upiId,
      referenceNo: refNo,
      debit,
      credit,
      balance,
      transactionType: parsed.transactionType,
      dedupeHash,
      isDuplicate,
      selected:
        !isDuplicate &&
        validationErrors.length === 0 &&
        !isNonTransactionRole(rowRole) &&
        !needsManualReview,
      validationErrors,
      categoryConfidence: 'uncategorized',
      rawRowText: joinedRow,
      rowRole,
      needsManualReview,
      reviewReason,
      extractionConfidence: validationErrors.length > 0 ? 40 : needsManualReview ? 65 : 95,
      parserStrategy: `${fileType.toUpperCase()} Column Mapping`,
    });
  }

  const reconciled = reconcilePreviewRows({
    rows: previews,
    printedOpeningBalance,
    printedClosingBalance,
  });
  const reconciledRows = reconciled.rows;
  const balanceReconciliation = reconciled.summary;

  const validCount = reconciledRows.filter(
    (r) => !isNonTransactionRole(r.rowRole) && r.validationErrors.length === 0
  ).length;
  const invalidCount = reconciledRows.filter(
    (r) => !isNonTransactionRole(r.rowRole) && r.validationErrors.length > 0
  ).length;
  const duplicateCount = reconciledRows.filter((r) => r.isDuplicate).length;

  if (reconciledRows.length === 0) {
    parsingErrors.push('No transaction rows matched the selected column mapping.');
  }
  if (invalidCount > 0) {
    parsingErrors.push(`${invalidCount} row${invalidCount === 1 ? '' : 's'} failed validation.`);
  }
  if (unrecognizedRows.length > 0) {
    parsingErrors.push(
      `${unrecognizedRows.length} unrecognized row${unrecognizedRows.length === 1 ? '' : 's'} could not be parsed.`
    );
  }
  if (balanceReconciliation.status === 'mismatch' && balanceReconciliation.discrepancy !== undefined) {
    parsingErrors.push(
      `Balance reconciliation mismatch of ₹${Math.abs(balanceReconciliation.discrepancy).toFixed(2)}.`
    );
  }

  const uncertainRowCount = reconciledRows.filter(
    (r) =>
      !isNonTransactionRole(r.rowRole) &&
      (r.needsManualReview || r.reconciliation?.status === 'mismatch')
  ).length;
  const activeForConf = reconciledRows.filter((r) => !isNonTransactionRole(r.rowRole));
  const parsingConfidence =
    activeForConf.length > 0
      ? Math.round(
          activeForConf.reduce((sum, r) => sum + (r.extractionConfidence ?? 90), 0) /
            activeForConf.length
        )
      : 0;
  const statementFormat =
    mapping.amountCol >= 0
      ? mapping.typeCol >= 0
        ? `${fileType.toUpperCase()} Combined Amount + Dr/Cr`
        : `${fileType.toUpperCase()} Signed Single Amount`
      : `${fileType.toUpperCase()} Separate Debit / Credit`;

  const diagnostics: ExtractionDiagnostics = {
    fileType,
    extractionMethod: 'tabular',
    detectedBank: bankPreset,
    strategyUsed: `${fileType.toUpperCase()} Column Mapping (${
      mapping.amountCol >= 0 ? 'Combined Amount' : 'Separate Debit/Credit'
    })`,
    statementFormat,
    bankDetectionConfidence: bankPreset !== 'GENERIC' ? 'medium' : 'low',
    bankDetectionReason:
      bankPreset !== 'GENERIC'
        ? `Identified ${bankPreset} from statement metadata or headers`
        : 'Generic tabular column mapping',
    totalPages: 1,
    pagesProcessed: 1,
    rawLinesExtracted: rows.length,
    totalRowsDetected: reconciledRows.length + unrecognizedRows.length,
    successfullyParsed: reconciledRows.length,
    validCount,
    invalidCount,
    uncertainRowCount,
    skippedRows,
    skippedRowDetails,
    skippedReasonCounts,
    duplicateCount,
    parsingConfidence,
    ocrStatus: 'not_needed',
    parsingErrors,
    unrecognizedRows,
    balanceReconciliation,
  };

  return { rows: reconciledRows, diagnostics };
}

export function buildPreviewRowsFromTabular(params: {
  rows: string[][];
  mapping: ColumnMapping;
  accountId: string;
  existingHashes: Set<string>;
}): ParsedRowPreview[] {
  return buildPreviewRowsFromTabularWithDiagnostics(params).rows;
}

/**
 * Parses PDF lines using bank-specific strategies + generic fallback, per-page X-coordinate
 * column geometry, reverse-chronological detection, multi-line narration stitching,
 * unrecognized row capture, and full balance reconciliation diagnostics.
 */
export function parsePdfPositionedLines(
  lines: PdfPositionedLine[],
  accountId: string,
  existingHashes: Set<string>,
  bankHint?: BankCode,
  pageCount?: number,
  options?: {
    forceBankStrategy?: boolean;
    pagesProcessed?: number;
    extractionMethod?: 'digital_text' | 'hybrid_ocr' | 'ocr';
    ocrPagesProcessed?: number;
    ocrAverageConfidence?: number;
  }
): PdfParseDetailedResult {
  return parsePdfStatementWithStrategies({
    lines,
    accountId,
    existingHashes,
    bankHint,
    forceBankStrategy: options?.forceBankStrategy,
    pageCount,
    pagesProcessed: options?.pagesProcessed,
    extractionMethod: options?.extractionMethod,
    ocrPagesProcessed: options?.ocrPagesProcessed,
    ocrAverageConfidence: options?.ocrAverageConfidence,
  });
}

export function parseLinesToPreviewRows(
  lines: string[],
  accountId: string,
  existingHashes: Set<string>,
  bankHint?: BankCode
): ParsedRowPreview[] {
  const positioned: PdfPositionedLine[] = lines.map((text, idx) => ({
    y: 1000 - idx * 12,
    pageNum: 1,
    text,
    items: [],
  }));
  return parsePdfPositionedLines(positioned, accountId, existingHashes, bankHint, 1).rows;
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
    const nonTx = isNonTransactionRole(row.rowRole);
    const errors: string[] = [];
    const validDate = parseFlexibleDate(row.date);
    if (!nonTx) {
      if (!validDate) errors.push('Invalid date (YYYY-MM-DD)');
      if (!Number.isFinite(row.debit) || !Number.isFinite(row.credit) || row.debit < 0 || row.credit < 0) {
        errors.push('Invalid transaction amount');
      }
      if (row.debit === 0 && row.credit === 0) errors.push('Amount is zero');
      if (row.debit > 0 && row.credit > 0) errors.push('Both debit and credit populated');
    }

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

    const nextFieldConfidence = row.fieldConfidence
      ? {
          ...row.fieldConfidence,
          date: validDate ? ('high' as const) : ('low' as const),
          description:
            (row.description || row.originalNarration) &&
            row.originalNarration !== 'Bank Transaction'
              ? ('high' as const)
              : ('low' as const),
          debit:
            !nonTx && (row.debit === 0 && row.credit === 0 || (row.debit > 0 && row.credit > 0))
              ? ('low' as const)
              : row.fieldConfidence.debit,
          credit:
            !nonTx && (row.debit === 0 && row.credit === 0 || (row.debit > 0 && row.credit > 0))
              ? ('low' as const)
              : row.fieldConfidence.credit,
        }
      : undefined;

    return {
      ...row,
      date: normalizedDate,
      dedupeHash,
      isDuplicate,
      validationErrors: errors,
      fieldConfidence: nextFieldConfidence,
      selected: nonTx || isDuplicate || errors.length > 0 ? false : row.selected,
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
