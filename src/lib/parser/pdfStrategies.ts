import type {
  BalanceReconciliation,
  BankCode,
  ExtractionDiagnostics,
  ParsedRowPreview,
  UnrecognizedRow,
} from '../../types/finance';
import { computeDedupeHash, parseNarration } from './narrationParser';
import { generateId } from '../utils';

export interface RawPdfTextItem {
  x: number;
  y: number;
  width: number;
  height: number;
  str: string;
}

export interface PdfPositionedItem {
  x: number;
  width: number;
  height?: number;
  str: string;
}

export interface PdfPositionedLine {
  y: number;
  pageNum: number;
  text: string;
  items: PdfPositionedItem[];
}

export interface PdfColumnGeometry {
  serialX?: number;
  dateX?: number;
  valueDateX?: number;
  narrationX?: number;
  refX?: number;
  debitX?: number;
  creditX?: number;
  amountX?: number;
  typeX?: number;
  balanceX?: number;
  trailingX?: number;
  numericZoneStartX?: number;
  balanceRightLimitX?: number;
  amountMode: 'separate' | 'combined' | 'unknown';
  headerLineIndices: number[];
}

export interface BankPdfStrategy {
  bankCode: BankCode;
  name: string;
  allowLeadingSerialOrId: boolean;
  hasTrailingBranchColumn: boolean;
  defaultCombinedAmount: boolean;
}

const BANK_STRATEGIES: Record<BankCode, BankPdfStrategy> = {
  HDFC: {
    bankCode: 'HDFC',
    name: 'HDFC Bank (Multi-line Withdrawal/Deposit Strategy)',
    allowLeadingSerialOrId: false,
    hasTrailingBranchColumn: false,
    defaultCombinedAmount: false,
  },
  SBI: {
    bankCode: 'SBI',
    name: 'SBI (Txn/Value Date Separate Debit/Credit Strategy)',
    allowLeadingSerialOrId: false,
    hasTrailingBranchColumn: false,
    defaultCombinedAmount: false,
  },
  ICICI: {
    bankCode: 'ICICI',
    name: 'ICICI Bank (Serial-Prefixed & Dual-Date Strategy)',
    allowLeadingSerialOrId: true,
    hasTrailingBranchColumn: false,
    defaultCombinedAmount: false,
  },
  AXIS: {
    bankCode: 'AXIS',
    name: 'Axis Bank (Trailing Branch & Separate/Combined Strategy)',
    allowLeadingSerialOrId: true,
    hasTrailingBranchColumn: true,
    defaultCombinedAmount: false,
  },
  KOTAK: {
    bankCode: 'KOTAK',
    name: 'Kotak Mahindra Bank (Combined Dr/Cr Amount Strategy)',
    allowLeadingSerialOrId: true,
    hasTrailingBranchColumn: false,
    defaultCombinedAmount: true,
  },
  PNB: {
    bankCode: 'PNB',
    name: 'PNB (Instrument/Particulars Dr/Cr Strategy)',
    allowLeadingSerialOrId: true,
    hasTrailingBranchColumn: false,
    defaultCombinedAmount: false,
  },
  GENERIC: {
    bankCode: 'GENERIC',
    name: 'Generic Multi-Layout Fallback Strategy',
    allowLeadingSerialOrId: true,
    hasTrailingBranchColumn: false,
    defaultCombinedAmount: false,
  },
};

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

function parseDateToken(rawInput: string): string | null {
  const raw = rawInput.trim().replace(/^['"]+|['"]+$/g, '').trim();
  if (!raw) return null;

  // 1. ISO YYYY-MM-DD or YYYY/MM/DD or YYYY.MM.DD (with optional time)
  let m = raw.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[\sT].*)?$/);
  if (m) {
    return formatYmd(Number(m[1]), Number(m[2]), Number(m[3]));
  }

  // 2. DD/MM/YYYY, DD-MM-YYYY, DD.MM.YYYY, DD/MM/YY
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
      return formatYmd(y, first, second);
    }
    return null;
  }

  // 3. DD MMM YYYY, DD-MMM-YY, DDMMMYYYY, DD MMM, YYYY
  m = raw.match(/^(\d{1,2})[\s,/-]*([A-Za-z]{3,9}),?[\s/-]*(\d{2,4})(?:\s+\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AP]M)?)?$/i);
  if (m) {
    const d = Number(m[1]);
    const mo = MONTHS_MAP[m[2].toLowerCase()];
    let y = Number(m[3]);
    if (y < 100) y += y >= 70 ? 1900 : 2000;
    if (mo) return formatYmd(y, mo, d);
  }

  // 4. MMM DD, YYYY or MMMM DD YYYY
  m = raw.match(/^([A-Za-z]{3,9})[\s-]+(\d{1,2}),?[\s-]+(\d{2,4})(?:\s+\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AP]M)?)?$/i);
  if (m) {
    const mo = MONTHS_MAP[m[1].toLowerCase()];
    const d = Number(m[2]);
    let y = Number(m[3]);
    if (y < 100) y += y >= 70 ? 1900 : 2000;
    if (mo) return formatYmd(y, mo, d);
  }

  return null;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function parseAbsoluteAmount(raw: string): number {
  const cleaned = raw
    .replace(/(?:^|\b)(?:INR\.?|RS\.?|USD)\s*/gi, '')
    .replace(/[₹$,\s()]/g, '')
    .replace(/^(?:CR\.?|DR\.?)/i, '')
    .replace(/(?:CR\.?|DR\.?)$/i, '')
    .replace(/^[+-]/, '')
    .replace(/[+-]$/, '')
    .trim();
  if (!cleaned) return 0;
  const num = Number(cleaned);
  return Number.isFinite(num) ? round2(Math.abs(num)) : 0;
}

function isCombinedTypeHeaderText(h: string): boolean {
  return (
    /debit\s*[/|&,-]\s*credit/i.test(h) ||
    /credit\s*[/|&,-]\s*debit/i.test(h) ||
    /withdrawal\s*\(dr\)\s*[/|&,-]\s*deposit\s*\(cr\)/i.test(h) ||
    /withdrawal\s*[/|&,-]\s*deposit/i.test(h) ||
    /\bdr\.?\s*[/|&,-]\s*cr\.?\b/i.test(h) ||
    /\bcr\.?\s*[/|&,-]\s*dr\.?\b/i.test(h) ||
    /\bd\s*[/|&]\s*c\b/i.test(h) ||
    /\bc\s*[/|&]\s*d\b/i.test(h)
  );
}

/**
 * Reconstructs visual lines from raw PDF.js text items using adaptive Y-tolerance
 * (derived from page median font height) and X-gap merging so split number/date
 * fragments like `"1,"` + `"234"` + `".50"` or `"05/"` + `"11/"` + `"2026"`
 * are seamlessly rejoined without corrupting adjacent table columns.
 */
export function reconstructPdfPositionedLines(
  pages: Array<{ pageNum: number; items: RawPdfTextItem[] }>
): PdfPositionedLine[] {
  const allLines: PdfPositionedLine[] = [];

  for (const page of pages) {
    const cleanItems = page.items.filter((i) => i.str && i.str.trim().length > 0);
    if (cleanItems.length === 0) continue;

    // Estimate median font height for adaptive Y-clustering
    const heights = cleanItems
      .map((i) => (Number.isFinite(i.height) && i.height > 1 ? i.height : 9))
      .sort((a, b) => a - b);
    const rawMedian = heights[Math.floor(heights.length / 2)] || 9;
    const medianFontHeight = Math.max(5, Math.min(18, rawMedian));
    const yTolerance = Math.max(1.6, Math.min(4.2, medianFontHeight * 0.38));

    // Sort top-to-bottom first so bucket anchors are stable and order-independent
    const sortedByY = [...cleanItems].sort((a, b) => b.y - a.y || a.x - b.x);

    const buckets: Array<{ y: number; items: RawPdfTextItem[] }> = [];
    for (const item of sortedByY) {
      let bestBucket: { y: number; items: RawPdfTextItem[] } | null = null;
      let bestDist = Infinity;
      for (const b of buckets) {
        const dist = Math.abs(b.y - item.y);
        if (dist <= yTolerance && dist < bestDist) {
          bestDist = dist;
          bestBucket = b;
        }
      }
      if (!bestBucket) {
        bestBucket = { y: item.y, items: [item] };
        buckets.push(bestBucket);
      } else {
        bestBucket.items.push(item);
      }
    }

    buckets.sort((a, b) => b.y - a.y);

    for (const bucket of buckets) {
      bucket.items.sort((a, b) => a.x - b.x);

      const merged: PdfPositionedItem[] = [];
      for (const raw of bucket.items) {
        const pieceStr = raw.str.trim();
        if (!pieceStr) continue;
        const h = raw.height > 1 ? raw.height : medianFontHeight;
        const w = Number.isFinite(raw.width) && raw.width > 0 ? raw.width : pieceStr.length * (h * 0.52);

        if (merged.length === 0) {
          merged.push({ x: raw.x, width: w, height: h, str: pieceStr });
          continue;
        }

        const prev = merged[merged.length - 1];
        const prevH = prev.height || medianFontHeight;
        const gap = raw.x - (prev.x + prev.width);

        const prevEndsWithDecimalAmount = /\d\.\d{1,2}(?:\s*(?:CR|DR))?$/i.test(prev.str);
        const nextStartsWithNumber = /^[₹$+-]?\(?\d/.test(pieceStr);
        const areAdjacentDistinctAmounts = prevEndsWithDecimalAmount && nextStartsWithNumber;

        // Tiny kerning / split-token gap: concatenate directly without space
        if (gap <= prevH * 0.24 && !areAdjacentDistinctAmounts) {
          prev.str = `${prev.str}${pieceStr}`;
          prev.width = Math.max(prev.width, raw.x + w - prev.x);
        } else if (gap <= prevH * 0.55 && !areAdjacentDistinctAmounts) {
          // Normal single space within the same table cell (e.g. "05 Nov 2026", "1,250.00 Cr", "Withdrawal Amt.")
          prev.str = `${prev.str} ${pieceStr}`;
          prev.width = Math.max(prev.width, raw.x + w - prev.x);
        } else {
          merged.push({ x: raw.x, width: w, height: h, str: pieceStr });
        }
      }

      const lineText = merged
        .map((i) => i.str)
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();

      if (lineText) {
        allLines.push({
          y: bucket.y,
          pageNum: page.pageNum,
          text: lineText,
          items: merged,
        });
      }
    }
  }

  return allLines;
}

/**
 * Detects which bank issued a PDF statement by inspecting headers, footers, IFSC prefixes,
 * and distinctive table header patterns across the document.
 */
export function detectBankFromPdfLines(
  lines: PdfPositionedLine[],
  hint?: BankCode
): BankPdfStrategy {
  const sampleText = lines
    .slice(0, 120)
    .concat(lines.slice(-40))
    .map((l) => l.text)
    .join('\n')
    .toUpperCase();

  const scores: Record<BankCode, number> = {
    HDFC: 0,
    SBI: 0,
    ICICI: 0,
    AXIS: 0,
    KOTAK: 0,
    PNB: 0,
    GENERIC: 0,
  };

  if (/HDFC\s+BANK|HDFC0\d{6}|WITHDRAWAL\s+AMT\.?.*DEPOSIT\s+AMT\.?.*CLOSING\s+BALANCE/.test(sampleText)) {
    scores.HDFC += 5;
  }
  if (/STATE\s+BANK\s+OF\s+INDIA|SBIN0\d{6}|TXN\s+DATE.*VALUE\s+DATE.*DESCRIPTION.*REF\s+NO/.test(sampleText)) {
    scores.SBI += 5;
  }
  if (/ICICI\s+BANK|ICIC0\d{6}|S\.?\s*NO\.?.*VALUE\s+DATE.*TRANSACTION\s+DATE.*TRANSACTION\s+REMARKS/.test(sampleText)) {
    scores.ICICI += 5;
  }
  if (/AXIS\s+BANK|UTIB0\d{6}|TRAN\s+DATE.*CHQ\s*NO.*PARTICULARS.*INIT\.?\s*BR/.test(sampleText)) {
    scores.AXIS += 5;
  }
  if (/KOTAK\s+MAHINDRA|KKBK0\d{6}|WITHDRAWAL\s*\(DR\)\s*\/\s*DEPOSIT\s*\(CR\)/.test(sampleText)) {
    scores.KOTAK += 5;
  }
  if (/PUNJAB\s+NATIONAL\s+BANK|PUNB0\d{6}|INSTRUMENT\s+ID.*PARTICULARS/.test(sampleText)) {
    scores.PNB += 5;
  }

  // Secondary softer signals
  if (/\bHDFC\b/.test(sampleText)) scores.HDFC += 1;
  if (/\bSBI\b/.test(sampleText)) scores.SBI += 1;
  if (/\bICICI\b/.test(sampleText)) scores.ICICI += 1;
  if (/\bAXIS\b/.test(sampleText)) scores.AXIS += 1;
  if (/\bKOTAK\b/.test(sampleText)) scores.KOTAK += 1;
  if (/\bPNB\b/.test(sampleText)) scores.PNB += 1;

  let bestBank: BankCode = 'GENERIC';
  let bestScore = 0;
  for (const code of ['HDFC', 'SBI', 'ICICI', 'AXIS', 'KOTAK', 'PNB'] as BankCode[]) {
    if (scores[code] > bestScore) {
      bestScore = scores[code];
      bestBank = code;
    }
  }

  if (bestScore >= 2) {
    return BANK_STRATEGIES[bestBank];
  }

  if (hint && hint !== 'GENERIC') {
    return BANK_STRATEGIES[hint];
  }

  return BANK_STRATEGIES.GENERIC;
}

const MONTH_NAME_ALT =
  '(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)';

const DATE_CORE_SRC =
  `(?:\\d{4}[-/.]\\d{1,2}[-/.]\\d{1,2}|\\d{1,2}[-/.]\\d{1,2}[-/.]\\d{2,4}|\\d{1,2}[\\s,/-]*${MONTH_NAME_ALT},?[\\s/-]*\\d{2,4}|${MONTH_NAME_ALT}[\\s-]+\\d{1,2},?[\\s-]+\\d{2,4})`;

const TIME_SUFFIX_SRC = `(?:\\s+\\d{1,2}:\\d{2}(?::\\d{2})?(?:\\s*[AP]M)?)?`;

const DATE_AT_START_REGEX = new RegExp(`^(${DATE_CORE_SRC}${TIME_SUFFIX_SRC})(?=$|\\s|[,;|])`, 'i');

const SERIAL_AND_DATE_START_REGEX = new RegExp(
  `^(?:(\\d{1,5}|[A-Z]{1,4}\\d{3,12})\\s+)(${DATE_CORE_SRC}${TIME_SUFFIX_SRC})(?=$|\\s|[,;|])`,
  'i'
);

// Partial date wrapped across 2 lines: e.g. "05 Nov" or "05/11/" on line 1 and "2026" on line 2
const PARTIAL_DATE_PREFIX_REGEX = new RegExp(
  `^(?:(\\d{1,5})\\s+)?(\\d{1,2}[\\s/-]+${MONTH_NAME_ALT}|\\d{1,2}[-/.]\\d{1,2}[-/.])(?=\\s|$)`,
  'i'
);
const YEAR_ONLY_PREFIX_REGEX = /^((?:19|20)\d{2})(?=\s|$)/;

const AMOUNT_REGEX_SRC =
  `(?:^|[\\s|/:])((?:(?:INR\\.?|RS\\.?)\\s*)?(?:(?:CR\\.?|DR\\.?)\\s*)?[₹$]?[+-]?\\(?(?:\\d{1,3}(?:,\\d{2,3})+|\\d+)\\.\\d{1,2}\\)?(?:\\s*(?:\\(?CR\\.?\\)?|\\(?DR\\.?\\)?|[+-]))?)(?=$|[\\s,;:|/])`;

export interface ExtractedAmountToken {
  raw: string;
  val: number;
  index: number;
  xCenter?: number;
  xLeft?: number;
  xRight?: number;
  isCr: boolean;
  isDr: boolean;
  isNegative: boolean;
  isPositive: boolean;
}

function classifyTokenDirection(token: string): {
  isCr: boolean;
  isDr: boolean;
  isNegative: boolean;
  isPositive: boolean;
} {
  const t = token.trim();
  const isCr = /(?:^|\s|\d|\()CR\.?\)?$/i.test(t) || /^CR\.?(?:\s|\d)/i.test(t);
  const isDr = /(?:^|\s|\d|\()DR\.?\)?$/i.test(t) || /^DR\.?(?:\s|\d)/i.test(t);
  const isNegative =
    /^(?:(?:INR\.?|RS\.?)\s*)?[₹$]?-/.test(t) ||
    /-$/.test(t) ||
    (/^\(.*\)$/.test(t) && !isCr && !isDr);
  const isPositive = /^(?:(?:INR\.?|RS\.?)\s*)?[₹$]?\+/.test(t) || /\+$/.test(t);
  return { isCr, isDr, isNegative, isPositive };
}

export function extractAmountMatchesFromText(text: string): ExtractedAmountToken[] {
  const results: ExtractedAmountToken[] = [];
  const regex = new RegExp(AMOUNT_REGEX_SRC, 'gi');
  let m: RegExpExecArray | null;

  while ((m = regex.exec(text)) !== null) {
    const token = m[1].trim();
    // Skip things like version numbers or dates mistakenly caught (e.g. 05.11.2026 won't match because of trailing boundary,
    // and ensure there is no second decimal point)
    if ((token.match(/\./g) || []).length > 2) continue;
    const val = parseAbsoluteAmount(token);
    const { isCr, isDr, isNegative, isPositive } = classifyTokenDirection(token);

    // Check if immediately followed in text by a standalone DR / CR / (Dr) / (Cr) marker
    const afterStart = m.index + m[0].length;
    const afterSlice = text.slice(afterStart, afterStart + 10);
    const trailingMarker = afterSlice.match(/^\s*(\(?CR\.?\)?|\(?DR\.?\)?)(?=$|\s|[,;|])/i);

    let finalCr = isCr;
    let finalDr = isDr;
    if (!finalCr && !finalDr && trailingMarker) {
      if (/CR/i.test(trailingMarker[1])) finalCr = true;
      else if (/DR/i.test(trailingMarker[1])) finalDr = true;
    }

    results.push({
      raw: token,
      val,
      index: m.index + (m[0].length - m[1].length),
      isCr: finalCr,
      isDr: finalDr,
      isNegative,
      isPositive,
    });
  }

  return results;
}

function classifyColumnHeaderItem(
  rawText: string
):
  | 'serial'
  | 'date'
  | 'valueDate'
  | 'narration'
  | 'ref'
  | 'debit'
  | 'credit'
  | 'amount'
  | 'type'
  | 'balance'
  | 'trailing'
  | null {
  const t = rawText.toLowerCase().replace(/\s+/g, ' ').trim();
  if (!t || t.length > 48) return null;

  if (/^(s\.?\s*no\.?|sr\.?\s*no\.?|sl\.?\s*no\.?|sno)$/.test(t)) return 'serial';
  if (/value\s*(date|dt)|val\.?\s*(date|dt)/.test(t)) return 'valueDate';
  if (/^(txn|tran|transaction|post(?:ing)?|book)?\s*(date|dt\.?)$/.test(t) || /\b(txn|tran|transaction)\s*date\b/.test(t)) {
    return 'date';
  }
  if (/(narration|particulars|description|transaction\s*remarks?|remarks?|details)/.test(t)) {
    return 'narration';
  }
  if (/(chq\.?\s*\/?\s*ref|cheque|chq\.?\s*no|ref\.?\s*no|instrument|utr)/.test(t) && !/date/.test(t)) {
    return 'ref';
  }
  if (/(init\.?\s*br|branch\s*code|sol\s*id|^branch$)/.test(t)) return 'trailing';

  if (isCombinedTypeHeaderText(t)) {
    if (/(withdrawal|deposit|amount|amt)/.test(t)) return 'amount';
    return 'type';
  }

  if (/(closing\s*bal|running\s*bal|available\s*bal|\bbalance\b|^bal\.?$)/.test(t) && !/opening/.test(t)) {
    return 'balance';
  }
  if (/(withdrawal|withdrawals|\bdebit\b|dr\.?\s*(amt|amount)|^dr\.?$)/.test(t) && !/count/.test(t)) {
    return 'debit';
  }
  if (/(deposit|deposits|\bcredit\b|cr\.?\s*(amt|amount)|^cr\.?$)/.test(t) && !/count/.test(t)) {
    return 'credit';
  }
  if (/^(txn|tran|transaction)?\s*(amount|amt\.?)(\s*\(.*\))?$/.test(t) || /\bamount\b/.test(t)) {
    return 'amount';
  }
  if (/^(dr\/cr|cr\/dr|d\/c|c\/d|type|txn\s*type|indicator)$/.test(t)) {
    return 'type';
  }

  return null;
}

function tryBuildGeometryFromItems(
  items: PdfPositionedItem[],
  headerLineIndices: number[]
): { score: number; geometry: PdfColumnGeometry } | null {
  const geom: PdfColumnGeometry = {
    amountMode: 'unknown',
    headerLineIndices,
  };
  let score = 0;

  for (const item of items) {
    const kind = classifyColumnHeaderItem(item.str);
    if (!kind) continue;
    const center = item.x + item.width / 2;

    switch (kind) {
      case 'serial':
        if (geom.serialX === undefined) {
          geom.serialX = center;
          score += 1;
        }
        break;
      case 'date':
        if (geom.dateX === undefined) {
          geom.dateX = center;
          score += 2;
        }
        break;
      case 'valueDate':
        if (geom.valueDateX === undefined) {
          geom.valueDateX = center;
          score += 1;
        }
        break;
      case 'narration':
        if (geom.narrationX === undefined) {
          geom.narrationX = item.x;
          score += 2;
        }
        break;
      case 'ref':
        if (geom.refX === undefined) {
          geom.refX = center;
          score += 1;
        }
        break;
      case 'debit':
        if (geom.debitX === undefined) {
          geom.debitX = center;
          score += 3;
        }
        break;
      case 'credit':
        if (geom.creditX === undefined) {
          geom.creditX = center;
          score += 3;
        }
        break;
      case 'amount':
        if (geom.amountX === undefined) {
          geom.amountX = center;
          score += 3;
        }
        break;
      case 'type':
        if (geom.typeX === undefined) {
          geom.typeX = center;
          score += 2;
        }
        break;
      case 'balance':
        if (geom.balanceX === undefined) {
          geom.balanceX = center;
          score += 2;
        }
        break;
      case 'trailing':
        if (geom.trailingX === undefined) {
          geom.trailingX = center;
          score += 1;
        }
        break;
    }
  }

  // Require at least date/narration AND an amount/debit/credit/balance column to count as a real table header
  const hasLeftAnchor = geom.dateX !== undefined || geom.narrationX !== undefined;
  const hasNumericAnchor =
    (geom.debitX !== undefined && geom.creditX !== undefined) ||
    geom.amountX !== undefined ||
    (geom.balanceX !== undefined && (geom.debitX !== undefined || geom.creditX !== undefined || geom.typeX !== undefined));

  if (!hasLeftAnchor || !hasNumericAnchor || score < 6) {
    return null;
  }

  if (geom.debitX !== undefined && geom.creditX !== undefined) {
    geom.amountMode = 'separate';
  } else if (geom.amountX !== undefined || geom.typeX !== undefined) {
    geom.amountMode = 'combined';
  }

  const numericXs = [geom.debitX, geom.creditX, geom.amountX, geom.typeX, geom.balanceX].filter(
    (v): v is number => v !== undefined
  );
  if (numericXs.length > 0) {
    const minNumX = Math.min(...numericXs);
    // Keep a safe left buffer for right-aligned amount columns
    const leftTextCandidates = [geom.narrationX, geom.refX, geom.valueDateX].filter(
      (v): v is number => v !== undefined && v < minNumX - 20
    );
    if (leftTextCandidates.length > 0) {
      const rightmostTextX = Math.max(...leftTextCandidates);
      geom.numericZoneStartX = Math.max(rightmostTextX + 18, minNumX - 48);
    } else {
      geom.numericZoneStartX = Math.max(0, minNumX - 45);
    }
  }

  if (geom.balanceX !== undefined && geom.trailingX !== undefined && geom.trailingX > geom.balanceX) {
    geom.balanceRightLimitX = (geom.balanceX + geom.trailingX) / 2;
  } else if (
    geom.balanceX !== undefined &&
    geom.narrationX !== undefined &&
    geom.narrationX > geom.balanceX
  ) {
    geom.balanceRightLimitX = (geom.balanceX + geom.narrationX) / 2;
  }

  return { score, geometry: geom };
}

/**
 * Detects table column geometry across ALL pages (handling single-line AND 2-line wrapped headers,
 * separate debit/credit columns, combined amount+Dr/Cr columns, and shifted margins on later pages).
 */
export function detectPerPageColumnGeometry(lines: PdfPositionedLine[]): {
  byPage: Map<number, PdfColumnGeometry>;
  primary: PdfColumnGeometry;
  headerLineIndexSet: Set<number>;
} {
  const byPage = new Map<number, PdfColumnGeometry>();
  const headerLineIndexSet = new Set<number>();
  let primary: PdfColumnGeometry = { amountMode: 'unknown', headerLineIndices: [] };
  let primaryScore = -1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.items || line.items.length < 3) {
      // Also detect plain-text (non-positioned) header lines so we still mark them as skipped headers
      const lower = line.text.toLowerCase();
      if (
        /(date|txn\s*date|tran\s*date)/.test(lower) &&
        /(narration|particulars|description|remarks)/.test(lower) &&
        /(withdrawal|debit|deposit|credit|amount|balance)/.test(lower) &&
        !DATE_AT_START_REGEX.test(line.text)
      ) {
        headerLineIndexSet.add(i);
      }
      continue;
    }

    // Do not treat an actual transaction line starting with a date as a table header
    if (DATE_AT_START_REGEX.test(line.text.trim())) continue;

    // Candidate 1: Single-line header
    const singleCand = tryBuildGeometryFromItems(line.items, [i]);

    // Candidate 2: 2-line wrapped header on same page (e.g. "Withdrawal / Amt." on lines i & i+1)
    let wrappedCand: { score: number; geometry: PdfColumnGeometry } | null = null;
    if (i + 1 < lines.length && lines[i + 1].pageNum === line.pageNum) {
      const nextLine = lines[i + 1];
      const yDiff = Math.abs(line.y - nextLine.y);
      if (
        yDiff <= 24 &&
        nextLine.items.length > 0 &&
        !DATE_AT_START_REGEX.test(nextLine.text.trim()) &&
        !SERIAL_AND_DATE_START_REGEX.test(nextLine.text.trim())
      ) {
        // Check if nextLine looks like a header continuation (contains Amt/Balance/(INR)/No./Date/Dr/Cr/Remarks)
        if (/(amt\.?|amount|balance|bal\.?|\(inr\)|\(dr\)|\(cr\)|remarks|date|no\.?|br\.?|dr\/cr)/i.test(nextLine.text)) {
          // Merge vertically aligned items from line i and line i+1
          const combinedItems: PdfPositionedItem[] = line.items.map((it) => ({ ...it }));
          for (const ni of nextLine.items) {
            const niCenter = ni.x + ni.width / 2;
            const matchAbove = combinedItems.find(
              (ci) => Math.abs(ci.x + ci.width / 2 - niCenter) <= 32
            );
            if (matchAbove) {
              matchAbove.str = `${matchAbove.str} ${ni.str}`.trim();
              matchAbove.width = Math.max(matchAbove.width, ni.width);
            } else {
              combinedItems.push({ ...ni });
            }
          }
          wrappedCand = tryBuildGeometryFromItems(combinedItems, [i, i + 1]);
        }
      }
    }

    const best =
      wrappedCand && (!singleCand || wrappedCand.score > singleCand.score)
        ? wrappedCand
        : singleCand;

    if (best) {
      for (const idx of best.geometry.headerLineIndices) {
        headerLineIndexSet.add(idx);
      }
      if (!byPage.has(line.pageNum)) {
        byPage.set(line.pageNum, best.geometry);
      }
      if (best.score > primaryScore) {
        primaryScore = best.score;
        primary = best.geometry;
      }
    }
  }

  // Propagate primary / previous page geometry to pages that didn't repeat the column header
  const allPageNums = Array.from(new Set(lines.map((l) => l.pageNum))).sort((a, b) => a - b);
  let lastSeenGeom: PdfColumnGeometry = primary;
  for (const p of allPageNums) {
    const found = byPage.get(p);
    if (found) {
      lastSeenGeom = found;
    } else if (lastSeenGeom.amountMode !== 'unknown' || lastSeenGeom.dateX !== undefined) {
      byPage.set(p, lastSeenGeom);
    }
  }

  return { byPage, primary, headerLineIndexSet };
}

function isPdfMetadataOrFooterLine(clean: string): boolean {
  if (!clean) return true;
  // Pure separator lines
  if (/^[\s*\-=_.,:;|/\\~]+$/.test(clean)) return true;

  // Common Indian bank statement headers, metadata, page footers, legal notices
  if (
    /^(page\s*(no\.?\s*:?\s*)?\d+(\s*(of|\/)\s*\d+)?|continued\s+(on|from)\s+(next|previous)\s+page|statement\s+of\s+account|account\s+(number|no\.?|holder|name|type|status|statement|branch|open\s+date|summary)|cust(?:omer)?\s*(id|no\.?|name|care)|cif\s*(no\.?|number|id)|branch\s*(name|code|address)?\s*:|ifsc(\s*code)?\s*:|micr(\s*code)?\s*:|cin\s*:|gstin\s*:|nominee\s*:|joint\s+holder|currency\s*:|email\s*:|phone\s*:|mobile\s*:|address\s*:|statement\s+(period|from|date|summary)|period\s*:|from\s+date\s*:|to\s+date\s*:|date\s+of\s+(issue|statement)|generated\s+on|printed\s+on|this\s+is\s+a\s+computer|requires?\s+no\s+signature|end\s+of\s+statement|legends?\s*:|abbreviations?\s*:|important\s+notes?\s*:|registered\s+office|corporate\s+office|toll\s*free|hdfc\s+bank\s+limited|state\s+bank\s+of\s+india|icici\s+bank\s+limited|axis\s+bank\s+limited|kotak\s+mahindra\s+bank|punjab\s+national\s+bank)/i.test(
      clean
    )
  ) {
    return true;
  }

  // Repeated table headers that weren't caught by positioned geometry
  if (
    /^(s\.?\s*no\.?\s+|sr\.?\s*no\.?\s+)?(txn\s+date|tran\s+date|transaction\s+date|value\s+date|date|post\s+date)\s+(value\s+date|tran(?:saction)?\s+date|narration|particulars|description|chq|cheque|mode)/i.test(
      clean
    )
  ) {
    return true;
  }

  // Secondary wrapped table header fragments
  if (
    /^(amt\.?\s+amt\.?|withdrawal\s+deposit|dr\s+cr|\(inr\)\s+\(inr\)|cheque\s+no\.?\s+particulars)/i.test(
      clean
    )
  ) {
    return true;
  }

  return false;
}

function isSummaryOrBalanceMarkerLine(clean: string): boolean {
  return /^(opening\s+bal(?:ance)?|closing\s+bal(?:ance)?|balance\s+b\/f|balance\s+c\/f|brought\s+forward|carried\s+forward|b\/f\b|c\/f\b|op\.?\s*bal|cl\.?\s*bal|statement\s+summary|total\s*(debit|credit|withdrawal|deposit|amount|dr|cr)?s?\b|dr\s+count|cr\s+count|grand\s+total|summary\s+of\s+account)/i.test(
    clean
  );
}

/**
 * Extracts Opening Balance and printed Closing Balance across all pages,
 * including HDFC's 2-line tabular Statement Summary block at the end of the PDF.
 */
function extractSummaryBalances(lines: PdfPositionedLine[]): {
  openingBalance?: number;
  closingBalance?: number;
  summaryLineIndices: Set<number>;
} {
  let openingBalance: number | undefined;
  let closingBalance: number | undefined;
  const summaryLineIndices = new Set<number>();

  for (let i = 0; i < lines.length; i++) {
    const clean = lines[i].text.replace(/\s+/g, ' ').trim();
    const lower = clean.toLowerCase();

    // Case 1: HDFC-style 2-line summary table:
    // Line i:   "Opening Balance   Dr Count   Cr Count   Debits   Credits   Closing Bal"
    // Line i+1: "1,83,450.00       12         3          58,200.00 1,65,000.00 2,90,250.00"
    if (
      /opening\s*bal/.test(lower) &&
      /closing\s*bal/.test(lower) &&
      extractAmountMatchesFromText(clean).length === 0 &&
      i + 1 < lines.length
    ) {
      summaryLineIndices.add(i);
      const nextAmounts = extractAmountMatchesFromText(lines[i + 1].text);
      if (nextAmounts.length >= 2) {
        summaryLineIndices.add(i + 1);
        if (openingBalance === undefined) openingBalance = nextAmounts[0].val;
        closingBalance = nextAmounts[nextAmounts.length - 1].val;
      }
      continue;
    }

    // Case 2: Single-line Opening Balance / Balance B/F / Brought Forward
    if (
      /(?:^|\b)(opening\s+bal(?:ance)?|balance\s+b\/f|brought\s+forward|op\.?\s*bal)(?:\b|:)/i.test(
        clean
      ) &&
      !/(closing\s+bal)/i.test(clean)
    ) {
      const amounts = extractAmountMatchesFromText(clean);
      if (amounts.length > 0) {
        const tok = amounts[amounts.length - 1];
        const signed = tok.isDr || tok.isNegative ? -tok.val : tok.val;
        if (openingBalance === undefined) openingBalance = signed;
        summaryLineIndices.add(i);
      } else if (isSummaryOrBalanceMarkerLine(clean)) {
        summaryLineIndices.add(i);
      }
      continue;
    }

    // Case 3: Single-line Closing Balance / Balance C/F / Carried Forward
    if (
      /(?:^|\b)(closing\s+bal(?:ance)?|balance\s+c\/f|carried\s+forward|cl\.?\s*bal)(?:\b|:)/i.test(
        clean
      ) &&
      !/(opening\s+bal)/i.test(clean)
    ) {
      const amounts = extractAmountMatchesFromText(clean);
      if (amounts.length > 0) {
        const tok = amounts[amounts.length - 1];
        const signed = tok.isDr || tok.isNegative ? -tok.val : tok.val;
        closingBalance = signed;
        summaryLineIndices.add(i);
      } else if (isSummaryOrBalanceMarkerLine(clean)) {
        summaryLineIndices.add(i);
      }
      continue;
    }

    if (isSummaryOrBalanceMarkerLine(clean)) {
      summaryLineIndices.add(i);
    }
  }

  return { openingBalance, closingBalance, summaryLineIndices };
}

interface RowStartMatch {
  dateStr: string;
  parsedDate: string;
  valueDate?: string;
  leadingSerial?: string;
  restText: string;
  consumedNextLine: boolean;
}

function matchTransactionRowStart(
  lines: PdfPositionedLine[],
  index: number,
  geometry: PdfColumnGeometry,
  strategy: BankPdfStrategy
): RowStartMatch | null {
  const line = lines[index];
  const clean = line.text.replace(/\s+/g, ' ').trim();
  if (!clean) return null;

  // 1. Direct date at start of line
  let m = clean.match(DATE_AT_START_REGEX);
  if (m) {
    const parsedDate = parseDateToken(m[1]);
    if (parsedDate) {
      return {
        dateStr: m[1],
        parsedDate,
        restText: clean.slice(m[0].length).trim(),
        consumedNextLine: false,
      };
    }
  }

  // 2. Leading Serial Number / Tran ID / Branch Sol ID before Date (ICICI, Axis, Kotak, PNB, Generic)
  if (strategy.allowLeadingSerialOrId || geometry.serialX !== undefined) {
    m = clean.match(SERIAL_AND_DATE_START_REGEX);
    if (m) {
      const parsedDate = parseDateToken(m[2]);
      if (parsedDate) {
        return {
          dateStr: m[2],
          parsedDate,
          leadingSerial: m[1],
          restText: clean.slice(m[0].length).trim(),
          consumedNextLine: false,
        };
      }
    }
  }

  // 3. Positioned date located inside the detected dateX column (when a leading mode/code precedes it)
  if (geometry.dateX !== undefined && line.items.length >= 2) {
    for (let idx = 0; idx < Math.min(3, line.items.length); idx++) {
      const item = line.items[idx];
      const itemCenter = item.x + item.width / 2;
      if (Math.abs(itemCenter - geometry.dateX) <= 45) {
        const dm = item.str.trim().match(DATE_AT_START_REGEX);
        if (dm) {
          const parsedDate = parseDateToken(dm[1]);
          if (parsedDate) {
            const restItems = line.items
              .filter((_, j) => j !== idx && !(geometry.serialX !== undefined && j < idx))
              .map((it) => it.str);
            return {
              dateStr: dm[1],
              parsedDate,
              restText: restItems.join(' ').trim(),
              consumedNextLine: false,
            };
          }
        }
      }
    }
  }

  // 4. Two-line wrapped date (e.g. "05 Nov" or "05/11/" on line i, and "2026" on line i+1)
  const pm = clean.match(PARTIAL_DATE_PREFIX_REGEX);
  if (pm && index + 1 < lines.length && lines[index + 1].pageNum === line.pageNum) {
    const nextLine = lines[index + 1];
    const nextClean = nextLine.text.replace(/\s+/g, ' ').trim();
    const ym = nextClean.match(YEAR_ONLY_PREFIX_REGEX);
    if (ym && Math.abs(line.y - nextLine.y) <= 18) {
      const combinedDate = `${pm[2].trim()}${/[-/.]$/.test(pm[2].trim()) ? '' : ' '}${ym[1]}`;
      const parsedDate = parseDateToken(combinedDate);
      if (parsedDate) {
        const rest1 = clean.slice(pm[0].length).trim();
        const rest2 = nextClean.slice(ym[0].length).trim();
        return {
          dateStr: combinedDate,
          parsedDate,
          leadingSerial: pm[1],
          restText: [rest1, rest2].filter(Boolean).join(' ').trim(),
          consumedNextLine: true,
        };
      }
    }
  }

  return null;
}

const STANDALONE_TYPE_REGEX = /^\(?((?:CR|DR|C|D))\.?\)?$/i;
const WHOLE_NUMBER_COL_REGEX = /^[₹$]?[+-]?\(?(?:\d{1,3}(?:,\d{2,3})+|\d{1,7})\)?(?:\s*(?:\(?CR\.?\)?|\(?DR\.?\)?))?$/i;

function extractAmountTokensFromPositionedLine(
  line: PdfPositionedLine,
  geometry: PdfColumnGeometry,
  textToScan: string
): ExtractedAmountToken[] {
  if (line.items && line.items.length > 0) {
    const tokens: ExtractedAmountToken[] = [];
    const hasNumericZone = geometry.numericZoneStartX !== undefined;
    let pendingDir: 'debit' | 'credit' | null = null;

    for (let i = 0; i < line.items.length; i++) {
      const item = line.items[i];
      const itemLeft = item.x;
      const itemRight = item.x + item.width;
      const itemCenter = item.x + item.width / 2;

      // Ignore items strictly to the right of Balance (e.g. Axis "Init. Br" or right-side Particulars)
      if (geometry.balanceRightLimitX !== undefined && itemLeft > geometry.balanceRightLimitX) {
        continue;
      }

      // If column geometry is known, ignore narration/ref numbers to the left of the numeric zone
      if (hasNumericZone && itemRight < geometry.numericZoneStartX!) {
        continue;
      }

      const trimmed = item.str.trim();
      if (!trimmed || /^[-–—]+$/.test(trimmed)) continue;

      // Standalone DR/CR type token: supports BOTH "Dr/Cr BEFORE Amount" (PNB/Canara)
      // AND "Amount BEFORE Dr/Cr" (Kotak/Axis)
      const typeMatch = trimmed.match(STANDALONE_TYPE_REGEX);
      if (typeMatch) {
        const code = typeMatch[1].toUpperCase();
        const dir: 'debit' | 'credit' = code === 'CR' || code === 'C' ? 'credit' : 'debit';
        const typeIsBeforeAmount =
          geometry.typeX !== undefined &&
          geometry.amountX !== undefined &&
          geometry.typeX < geometry.amountX;

        if (tokens.length === 0 || typeIsBeforeAmount) {
          pendingDir = dir;
        } else {
          const prevTok = tokens[tokens.length - 1];
          if (!prevTok.isCr && !prevTok.isDr) {
            if (dir === 'credit') prevTok.isCr = true;
            else prevTok.isDr = true;
          }
        }
        continue;
      }

      // Standard decimal amounts inside this item
      const ms = extractAmountMatchesFromText(trimmed);
      if (ms.length > 0) {
        for (const m of ms) {
          const tok: ExtractedAmountToken = {
            ...m,
            xCenter: itemCenter,
            xLeft: itemLeft,
            xRight: itemRight,
          };
          if (pendingDir && !tok.isCr && !tok.isDr) {
            if (pendingDir === 'credit') tok.isCr = true;
            else tok.isDr = true;
            pendingDir = null;
          }
          tokens.push(tok);
        }
        continue;
      }

      // Whole-number amounts ONLY when strictly centered inside a known numeric column
      if (hasNumericZone && WHOLE_NUMBER_COL_REGEX.test(trimmed)) {
        const knownCols = [geometry.debitX, geometry.creditX, geometry.amountX, geometry.balanceX].filter(
          (v): v is number => v !== undefined
        );
        const nearKnownCol = knownCols.some((cx) => Math.abs(itemCenter - cx) <= 38);
        if (nearKnownCol) {
          const val = parseAbsoluteAmount(trimmed);
          const dir = classifyTokenDirection(trimmed);
          const tok: ExtractedAmountToken = {
            raw: trimmed,
            val,
            index: 0,
            xCenter: itemCenter,
            xLeft: itemLeft,
            xRight: itemRight,
            ...dir,
          };
          if (pendingDir && !tok.isCr && !tok.isDr) {
            if (pendingDir === 'credit') tok.isCr = true;
            else tok.isDr = true;
            pendingDir = null;
          }
          tokens.push(tok);
        }
      }
    }

    if (tokens.length > 0) {
      return tokens;
    }
  }

  // Fallback: plain-text regex extraction (used for OCR / non-positioned lines or shifted page margins)
  return extractAmountMatchesFromText(textToScan);
}

/**
 * Extracts the verbatim narration text for a line while stripping ONLY other table columns
 * (leading serial/date, value date, numeric amount/type/balance columns, and trailing branch code).
 */
function extractNarrationPartFromLine(
  line: PdfPositionedLine,
  restText: string,
  geometry: PdfColumnGeometry,
  isFirstLine: boolean
): string {
  // When column geometry is positioned cleanly, extract items strictly within the narration/ref zone
  if (line.items.length > 0 && geometry.numericZoneStartX !== undefined) {
    const narrationIsRightOfBalance =
      geometry.narrationX !== undefined &&
      geometry.balanceX !== undefined &&
      geometry.narrationX > geometry.balanceX &&
      geometry.balanceRightLimitX !== undefined;

    if (narrationIsRightOfBalance) {
      const rightParts = line.items
        .filter((it) => it.x >= geometry.balanceRightLimitX!)
        .map((it) => it.str.trim())
        .filter(Boolean);
      const joinedRight = rightParts.join(' ').replace(/\s+/g, ' ').trim();
      if (joinedRight) return joinedRight;
    }

    const leftCutoff =
      geometry.narrationX !== undefined
        ? geometry.narrationX - 18
        : geometry.dateX !== undefined
          ? geometry.dateX + 32
          : 0;

    const parts: string[] = [];
    for (const item of line.items) {
      const itemCenter = item.x + item.width / 2;
      const itemRight = item.x + item.width;
      const trimmed = item.str.trim();
      if (!trimmed) continue;

      // Skip items in the numeric zone (debit/credit/amount/type/balance) or trailing branch column
      if (itemRight >= geometry.numericZoneStartX) continue;
      if (geometry.balanceRightLimitX !== undefined && item.x > geometry.balanceRightLimitX) continue;

      // Skip serial, date, and value date columns on the first line of a transaction
      if (isFirstLine) {
        if (geometry.serialX !== undefined && Math.abs(itemCenter - geometry.serialX) <= 22 && /^\d{1,5}$/.test(trimmed)) {
          continue;
        }
        if (geometry.dateX !== undefined && Math.abs(itemCenter - geometry.dateX) <= 38 && parseDateToken(trimmed)) {
          continue;
        }
        if (geometry.valueDateX !== undefined && Math.abs(itemCenter - geometry.valueDateX) <= 38 && parseDateToken(trimmed)) {
          continue;
        }
        // Skip pure leading date even if slightly shifted
        if (item.x < leftCutoff && (parseDateToken(trimmed) || /^\d{1,5}$/.test(trimmed))) {
          continue;
        }
      }

      // Skip standalone dashes in empty Chq/Ref columns
      if (geometry.refX !== undefined && Math.abs(itemCenter - geometry.refX) <= 25 && /^[-–—]+$/.test(trimmed)) {
        continue;
      }

      parts.push(trimmed);
    }

    const joined = parts.join(' ').replace(/\s+/g, ' ').trim();
    if (joined) return joined;
  }

  // Fallback for plain text / OCR / unaligned PDFs
  let text = restText;
  if (isFirstLine) {
    // Strip optional second Value Date right after Txn Date
    const valDateMatch = text.match(DATE_AT_START_REGEX);
    if (valDateMatch && parseDateToken(valDateMatch[1])) {
      text = text.slice(valDateMatch[0].length).trim();
    }
  }

  const amounts = extractAmountMatchesFromText(text);
  if (amounts.length > 0) {
    // Keep everything before the numeric-column tokens at the right end of the line.
    // Only treat the 3rd-from-last token as a separate Debit/Credit column if one of the two
    // pre-balance tokens is 0.00 (standard 3-col zero-padded row); otherwise keep it inside narration
    // so numbers like "INV 12.50" in the narration are preserved verbatim!
    let sliceTok = amounts[0];
    if (amounts.length >= 3) {
      const tokA = amounts[amounts.length - 3];
      const tokB = amounts[amounts.length - 2];
      sliceTok = tokA.val === 0 || tokB.val === 0 ? tokA : tokB;
    } else if (amounts.length === 2) {
      sliceTok = amounts[amounts.length - 2];
    }
    text = text.slice(0, sliceTok.index).trim();
  }

  // Strip a trailing Value Date that sits just before the amounts (HDFC layout: Narration | Ref | Value Dt | Amt | Bal)
  const trailingDateRegex = new RegExp(`\\s+${DATE_CORE_SRC}$`, 'i');
  text = text.replace(trailingDateRegex, '').trim();

  // Strip standalone trailing DR/CR markers if leftover
  text = text.replace(/\s+\(?(?:DR|CR)\.?\)?$/i, '').trim();

  return text;
}

function extractValueDateFromLine(
  line: PdfPositionedLine,
  restText: string,
  geometry: PdfColumnGeometry
): string | undefined {
  if (geometry.valueDateX !== undefined && line.items.length > 0) {
    for (const item of line.items) {
      const center = item.x + item.width / 2;
      if (Math.abs(center - geometry.valueDateX) <= 38) {
        const parsed = parseDateToken(item.str);
        if (parsed) return parsed;
      }
    }
  }

  const leadVal = restText.match(DATE_AT_START_REGEX);
  if (leadVal) {
    return parseDateToken(leadVal[1]) || undefined;
  }
  return undefined;
}

function inferDirectionFromNarration(text: string): 'debit' | 'credit' {
  const u = text.toUpperCase();
  if (
    /\b(BY\s+TRANSFER|NEFT\s+CR|NEFT\/CR|IMPS\s+CR|IMPS\/CR|RTGS\s+CR|RTGS\/CR|UPI\/CR|UPI-CR|UPIIN|CREDIT|SALARY|REFUND|INT\.PD|INTEREST\s+PAID|SB\s+INT|DIVIDEND|DEPOSIT|CASHBACK|REVERSAL|BY\s+CLG|OW\s+CLG)\b/.test(
      u
    )
  ) {
    return 'credit';
  }
  return 'debit';
}

const STRONG_TX_START_PREFIX =
  /^(?:TO\s+TRANSFER|BY\s+TRANSFER|UPI[-/]|NEFT[-/\s]|IMPS[-/\s]|RTGS[-/\s]|POS\s+|ATM[-/\s]|ATW[-/\s]|NWD[-/\s]|ACH\s+|NACH[-/\s]|CHQ[-/\s]|CHEQUE[-/\s]|CLG[-/\s]|IW\s+CLG|OW\s+CLG|MMT\/)/i;

interface GroupedPdfRecord {
  pageNum: number;
  rowIndex: number;
  dateStr: string;
  parsedDate: string;
  valueDate?: string;
  narrationParts: string[];
  rawLines: string[];
  amountTokens: ExtractedAmountToken[];
  geometry: PdfColumnGeometry;
}

/**
 * Determines whether statement rows are in ascending (oldest-first) or descending (newest-first) order
 * by combining date progression with running-balance transition checks.
 */
export function detectChronologicalOrder(
  records: Array<{ date: string; amount?: number; balance?: number }>
): 'ascending' | 'descending' | 'unknown' {
  if (records.length < 2) return 'ascending';

  let ascDates = 0;
  let descDates = 0;
  for (let i = 1; i < records.length; i++) {
    const prev = records[i - 1].date;
    const curr = records[i].date;
    if (!prev || !curr || prev === curr) continue;
    if (curr > prev) ascDates++;
    else if (curr < prev) descDates++;
  }

  let forwardBalMatches = 0;
  let reverseBalMatches = 0;
  for (let i = 1; i < records.length; i++) {
    const prevBal = records[i - 1].balance;
    const currBal = records[i].balance;
    const prevAmt = records[i - 1].amount;
    const currAmt = records[i].amount;

    if (prevBal !== undefined && currBal !== undefined) {
      if (currAmt !== undefined && currAmt > 0) {
        if (
          Math.abs(prevBal + currAmt - currBal) <= 0.05 ||
          Math.abs(prevBal - currAmt - currBal) <= 0.05
        ) {
          forwardBalMatches++;
        }
      }
      if (prevAmt !== undefined && prevAmt > 0) {
        if (
          Math.abs(currBal + prevAmt - prevBal) <= 0.05 ||
          Math.abs(currBal - prevAmt - prevBal) <= 0.05
        ) {
          reverseBalMatches++;
        }
      }
    }
  }

  if (descDates > ascDates) return 'descending';
  if (ascDates > descDates) return 'ascending';
  if (reverseBalMatches > forwardBalMatches) return 'descending';
  if (forwardBalMatches > reverseBalMatches) return 'ascending';
  return 'ascending';
}

/**
 * Computes opening/closing balance reconciliation and per-row running-balance consistency
 * across both ascending and descending statements (shared by PDF, CSV, and Excel parsers).
 */
export function computeBalanceReconciliation(params: {
  rows: ParsedRowPreview[];
  printedOpeningBalance?: number;
  printedClosingBalance?: number;
  chronologicalOrder?: 'ascending' | 'descending' | 'unknown';
}): BalanceReconciliation {
  const { rows, printedOpeningBalance, printedClosingBalance } = params;
  const validRows = rows.filter((r) => r.validationErrors.length === 0);

  const detectedOrder =
    params.chronologicalOrder && params.chronologicalOrder !== 'unknown'
      ? params.chronologicalOrder
      : detectChronologicalOrder(
          validRows.map((r) => ({
            date: r.date,
            amount: r.debit > 0 ? r.debit : r.credit,
            balance: r.balance,
          }))
        );

  const ordered = detectedOrder === 'descending' ? [...validRows].reverse() : [...validRows];

  let totalDebits = 0;
  let totalCredits = 0;
  for (const r of ordered) {
    totalDebits += r.debit;
    totalCredits += r.credit;
  }
  totalDebits = round2(totalDebits);
  totalCredits = round2(totalCredits);

  let rowLevelMismatches = 0;
  for (let i = 1; i < ordered.length; i++) {
    const prev = ordered[i - 1];
    const curr = ordered[i];
    if (prev.balance !== undefined && curr.balance !== undefined) {
      const expected = round2(prev.balance + curr.credit - curr.debit);
      if (Math.abs(expected - curr.balance) > 0.05) {
        rowLevelMismatches++;
      }
    }
  }

  let openingBalance: number | undefined = printedOpeningBalance;
  let openingBalanceSource: 'printed' | 'inferred' | undefined =
    printedOpeningBalance !== undefined ? 'printed' : undefined;

  if (openingBalance === undefined && ordered.length > 0) {
    const first = ordered[0];
    if (first.balance !== undefined) {
      openingBalance = round2(first.balance - first.credit + first.debit);
      openingBalanceSource = 'inferred';
    }
  }

  let closingBalance: number | undefined = printedClosingBalance;
  let closingBalanceSource: 'printed' | 'last_row' | undefined =
    printedClosingBalance !== undefined ? 'printed' : undefined;

  if (closingBalance === undefined && ordered.length > 0) {
    for (let i = ordered.length - 1; i >= 0; i--) {
      if (ordered[i].balance !== undefined) {
        closingBalance = ordered[i].balance;
        closingBalanceSource = 'last_row';
        break;
      }
    }
  }

  // If we only have 1 row and both opening & closing were inferred from that same row, reconciliation isn't an independent check
  const hasIndependentCheck =
    openingBalance !== undefined &&
    closingBalance !== undefined &&
    (ordered.length >= 2 || openingBalanceSource === 'printed' || closingBalanceSource === 'printed');

  if (!hasIndependentCheck || openingBalance === undefined || closingBalance === undefined) {
    return {
      status: 'unavailable',
      openingBalance,
      closingBalance,
      openingBalanceSource,
      closingBalanceSource,
      totalDebits,
      totalCredits,
      rowLevelMismatches,
      chronologicalOrder: detectedOrder,
    };
  }

  const expectedClosingBalance = round2(openingBalance + totalCredits - totalDebits);
  const discrepancy = round2(closingBalance - expectedClosingBalance);
  const status: BalanceReconciliation['status'] =
    Math.abs(discrepancy) <= 0.05 && rowLevelMismatches === 0 ? 'matched' : 'mismatch';

  return {
    status,
    openingBalance,
    closingBalance,
    expectedClosingBalance,
    openingBalanceSource,
    closingBalanceSource,
    totalDebits,
    totalCredits,
    discrepancy,
    rowLevelMismatches,
    chronologicalOrder: detectedOrder,
  };
}

function classifySingleAmountDirectionByGeometry(
  tok: ExtractedAmountToken,
  geometry: PdfColumnGeometry
): 'debit' | 'credit' | null {
  if (
    geometry.amountMode === 'separate' &&
    tok.xCenter !== undefined &&
    geometry.debitX !== undefined &&
    geometry.creditX !== undefined
  ) {
    const distDebit = Math.abs(tok.xCenter - geometry.debitX);
    const distCredit = Math.abs(tok.xCenter - geometry.creditX);
    // Only trust geometry when clearly closer to one column than the other
    if (Math.abs(distDebit - distCredit) >= 8) {
      return distCredit < distDebit ? 'credit' : 'debit';
    }
  }
  return null;
}

export interface PdfParseDetailedResult {
  rows: ParsedRowPreview[];
  detectedColumns: {
    debitX?: number;
    creditX?: number;
    amountX?: number;
    balanceX?: number;
  };
  openingBalance?: number;
  closingBalance?: number;
  diagnostics: ExtractionDiagnostics;
}

/**
 * Multi-strategy PDF bank statement parser supporting HDFC, SBI, ICICI, Axis, Kotak, PNB,
 * and a generic fallback layout. Handles multi-page statements, variable row heights,
 * multi-line narrations, separate & combined Debit/Credit columns, reverse-chronological
 * order, full diagnostics, unrecognized row capture, and balance reconciliation.
 */
export function parsePdfStatementWithStrategies(params: {
  lines: PdfPositionedLine[];
  accountId: string;
  existingHashes: Set<string>;
  bankHint?: BankCode;
  pageCount?: number;
}): PdfParseDetailedResult {
  const { lines, accountId, existingHashes, bankHint } = params;
  const totalPages =
    params.pageCount ??
    (lines.length > 0 ? Math.max(...lines.map((l) => l.pageNum)) : 0);

  const strategy = detectBankFromPdfLines(lines, bankHint);
  const { byPage, primary, headerLineIndexSet } = detectPerPageColumnGeometry(lines);
  const {
    openingBalance,
    closingBalance: printedClosingBalance,
    summaryLineIndices,
  } = extractSummaryBalances(lines);

  const grouped: GroupedPdfRecord[] = [];
  const unrecognizedRows: UnrecognizedRow[] = [];
  const parsingErrors: string[] = [];
  let skippedRows = 0;
  let pendingPreDateNarration: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const clean = line.text.replace(/\s+/g, ' ').trim();
    if (!clean) continue;

    // Skip detected column headers, summary lines, and bank metadata/footers
    if (
      headerLineIndexSet.has(i) ||
      summaryLineIndices.has(i) ||
      isPdfMetadataOrFooterLine(clean)
    ) {
      skippedRows++;
      // Flush any orphaned pre-date buffer when hitting page header/footer
      if (pendingPreDateNarration.length > 0 && grouped.length > 0) {
        grouped[grouped.length - 1].narrationParts.push(...pendingPreDateNarration);
        pendingPreDateNarration = [];
      }
      continue;
    }

    const pageGeom = byPage.get(line.pageNum) || primary;
    const rowStart = matchTransactionRowStart(lines, i, pageGeom, strategy);

    if (rowStart) {
      // Combine line i and line i+1 if a 2-line wrapped date was stitched
      const mergedLine: PdfPositionedLine = rowStart.consumedNextLine
        ? {
            y: line.y,
            pageNum: line.pageNum,
            text: `${clean} ${lines[i + 1].text.trim()}`.trim(),
            items: [...line.items, ...lines[i + 1].items],
          }
        : line;

      const amountTokens = extractAmountTokensFromPositionedLine(
        mergedLine,
        pageGeom,
        rowStart.restText
      );
      const narrPart = extractNarrationPartFromLine(mergedLine, rowStart.restText, pageGeom, true);
      const valueDate = extractValueDateFromLine(mergedLine, rowStart.restText, pageGeom);

      const narrationParts: string[] = [];
      if (pendingPreDateNarration.length > 0) {
        narrationParts.push(...pendingPreDateNarration);
        pendingPreDateNarration = [];
      }
      if (narrPart) narrationParts.push(narrPart);

      grouped.push({
        pageNum: line.pageNum,
        rowIndex: i + 1,
        dateStr: rowStart.dateStr,
        parsedDate: rowStart.parsedDate,
        valueDate,
        narrationParts,
        rawLines: rowStart.consumedNextLine ? [clean, lines[i + 1].text.trim()] : [clean],
        amountTokens,
        geometry: pageGeom,
      });

      if (rowStart.consumedNextLine) {
        i++; // Advance past the consumed year continuation line
      }
      continue;
    }

    // Non-date line: check if it looks like a vertically-centered pre-date narration prefix for the NEXT row
    if (
      grouped.length > 0 &&
      grouped[grouped.length - 1].amountTokens.length > 0 &&
      STRONG_TX_START_PREFIX.test(clean) &&
      i + 1 < lines.length &&
      lines[i + 1].pageNum === line.pageNum
    ) {
      const nextPageGeom = byPage.get(lines[i + 1].pageNum) || primary;
      const nextStartsRow = matchTransactionRowStart(lines, i + 1, nextPageGeom, strategy);
      if (nextStartsRow) {
        pendingPreDateNarration.push(clean);
        continue;
      }
    }

    // Continuation line of the active transaction (handles variable row heights & multi-line descriptions)
    if (grouped.length > 0) {
      const current = grouped[grouped.length - 1];
      const lineAmounts = extractAmountTokensFromPositionedLine(line, pageGeom, clean);

      if (current.amountTokens.length === 0 && lineAmounts.length > 0) {
        // Amounts appeared on line 2/3 of this transaction
        current.amountTokens.push(...lineAmounts);
        current.rawLines.push(clean);
        const narrPart = extractNarrationPartFromLine(line, clean, pageGeom, false);
        if (narrPart) current.narrationParts.push(narrPart);
        continue;
      }

      if (lineAmounts.length === 0) {
        // Pure wrapped narration line (UPI handle, merchant address, NEFT remarks, cheque details)
        // Guard against stray page-bottom boilerplate that slipped past metadata regex
        if (!/^(note:|disclaimer:|please\s+note|for\s+any\s+query|customer\s+service)/i.test(clean)) {
          current.narrationParts.push(clean);
          current.rawLines.push(clean);
        } else {
          skippedRows++;
        }
        continue;
      }

      // Line has monetary amounts AND current transaction already has its own amounts,
      // yet this line had NO valid date -> DO NOT silently discard! Record as unrecognized row!
      unrecognizedRows.push({
        pageNum: line.pageNum,
        rowIndex: i + 1,
        rawText: clean,
        reason: 'Contains monetary amounts without a recognizable transaction date',
      });
      continue;
    }

    // Line appeared before any transaction started and wasn't recognized as header/metadata:
    // If it contains a monetary amount or date-like token, record as unrecognized row (never silently drop!)
    const orphanAmounts = extractAmountMatchesFromText(clean);
    const hasDateLike = /\b\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}\b/.test(clean);
    if (orphanAmounts.length > 0 || hasDateLike) {
      unrecognizedRows.push({
        pageNum: line.pageNum,
        rowIndex: i + 1,
        rawText: clean,
        reason: hasDateLike
          ? 'Contains date-like text that could not be parsed as a valid transaction row'
          : 'Contains monetary value outside any detected transaction row',
      });
    } else {
      skippedRows++;
    }
  }

  // First pass: extract candidate running balance & primary transaction amount for chronological order detection
  const orderProbe = grouped
    .filter((rec) => rec.amountTokens.length > 0)
    .map((rec) => {
      const toks = rec.amountTokens;
      if (toks.length >= 3) {
        const bal = toks[toks.length - 1].val;
        const a1 = toks[toks.length - 3].val;
        const a2 = toks[toks.length - 2].val;
        return { date: rec.parsedDate, amount: a1 > 0 ? a1 : a2, balance: bal };
      }
      if (toks.length === 2) {
        return { date: rec.parsedDate, amount: toks[0].val, balance: toks[1].val };
      }
      return { date: rec.parsedDate, amount: toks[0].val, balance: undefined };
    });

  const chronologicalOrder = detectChronologicalOrder(orderProbe);

  // Build provisional balance array per grouped record so reverse-chronological rows can check neighbor balance
  const recordBalances: Array<number | undefined> = grouped.map((rec) => {
    if (rec.amountTokens.length >= 2) {
      const lastTok = rec.amountTokens[rec.amountTokens.length - 1];
      return lastTok.isDr || lastTok.isNegative ? -lastTok.val : lastTok.val;
    }
    return undefined;
  });

  const occurrenceCounts = new Map<string, number>();
  const previews: ParsedRowPreview[] = [];

  for (let idx = 0; idx < grouped.length; idx++) {
    const rec = grouped[idx];
    const originalNarration = rec.narrationParts
      .filter(Boolean)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();

    // Never silently drop a date-matched row that had zero extractable amounts!
    if (rec.amountTokens.length === 0) {
      unrecognizedRows.push({
        pageNum: rec.pageNum,
        rowIndex: rec.rowIndex,
        rawText: rec.rawLines.join(' '),
        reason: 'Transaction date detected, but no valid transaction amount was found',
      });
      continue;
    }

    let debit = 0;
    let credit = 0;
    let balance: number | undefined;
    const geom = rec.geometry;

    // Neighbor reference balance in chronological order:
    // Ascending: balance BEFORE this transaction is previous row's balance (or openingBalance for idx=0)
    // Descending: balance BEFORE this transaction is NEXT row's balance (or openingBalance for idx=last)
    let balanceBeforeTx: number | undefined;
    if (chronologicalOrder === 'descending') {
      balanceBeforeTx = idx + 1 < grouped.length ? recordBalances[idx + 1] : openingBalance;
    } else {
      balanceBeforeTx = idx > 0 ? recordBalances[idx - 1] : openingBalance;
    }

    if (rec.amountTokens.length >= 3) {
      // Three numeric tokens: could be [Debit, Credit, Balance] OR (in unpositioned plain text)
      // [NarrationNumber, TxAmount, Balance] where narration contained something like "INV 12.50".
      const balTok = rec.amountTokens[rec.amountTokens.length - 1];
      const tokA = rec.amountTokens[rec.amountTokens.length - 3];
      const tokB = rec.amountTokens[rec.amountTokens.length - 2];
      balance = balTok.isDr || balTok.isNegative ? -balTok.val : balTok.val;

      const isUnpositionedNarrationNumber =
        tokA.xCenter === undefined &&
        tokA.val > 0 &&
        tokB.val > 0 &&
        ((tokB.isCr || tokB.isDr || tokB.isNegative || tokB.isPositive) ||
          (balanceBeforeTx !== undefined &&
            balance !== undefined &&
            (Math.abs(balanceBeforeTx + tokB.val - balance) <= 0.05 ||
              Math.abs(balanceBeforeTx - tokB.val - balance) <= 0.05)));

      if (isUnpositionedNarrationNumber) {
        const amt = tokB.val;
        if (tokB.isCr || tokB.isPositive) credit = amt;
        else if (tokB.isDr || tokB.isNegative) debit = amt;
        else if (balanceBeforeTx !== undefined && balance !== undefined) {
          if (Math.abs(balanceBeforeTx + amt - balance) <= 0.05) credit = amt;
          else if (Math.abs(balanceBeforeTx - amt - balance) <= 0.05) debit = amt;
          else if (inferDirectionFromNarration(originalNarration) === 'credit') credit = amt;
          else debit = amt;
        } else if (inferDirectionFromNarration(originalNarration) === 'credit') {
          credit = amt;
        } else {
          debit = amt;
        }
      } else {
        // Respect bank column order (standard Debit|Credit vs ICICI Deposit|Withdrawal)
        const creditIsLeftOfDebit =
          geom.debitX !== undefined && geom.creditX !== undefined && geom.creditX < geom.debitX;
        const candDebit = creditIsLeftOfDebit ? tokB.val : tokA.val;
        const candCredit = creditIsLeftOfDebit ? tokA.val : tokB.val;

        if (candDebit > 0 && candCredit === 0) {
          debit = candDebit;
        } else if (candCredit > 0 && candDebit === 0) {
          credit = candCredit;
        } else {
          // Both > 0 or both 0 — preserve both so validation flags "Both debit and credit populated"
          debit = candDebit;
          credit = candCredit;
        }
      }
    } else if (rec.amountTokens.length === 2) {
      // Two numeric columns: [Transaction Amount, Running Balance]
      const txTok = rec.amountTokens[0];
      const balTok = rec.amountTokens[1];
      balance = balTok.isDr || balTok.isNegative ? -balTok.val : balTok.val;
      const amt = txTok.val;

      if (txTok.isCr || txTok.isPositive) {
        credit = amt;
      } else if (txTok.isDr || txTok.isNegative) {
        debit = amt;
      } else if (balanceBeforeTx !== undefined && balance !== undefined) {
        // 1st priority: exact mathematical running-balance transition!
        if (Math.abs(balanceBeforeTx + amt - balance) <= 0.05) {
          credit = amt;
        } else if (Math.abs(balanceBeforeTx - amt - balance) <= 0.05) {
          debit = amt;
        } else {
          // Fallback to column X-geometry, then narration keywords
          const geomDir = classifySingleAmountDirectionByGeometry(txTok, geom);
          const dir = geomDir || inferDirectionFromNarration(originalNarration);
          if (dir === 'credit') credit = amt;
          else debit = amt;
        }
      } else {
        // First/boundary row without printed opening balance: use column X-geometry first, then narration
        const geomDir = classifySingleAmountDirectionByGeometry(txTok, geom);
        const dir = geomDir || inferDirectionFromNarration(originalNarration);
        if (dir === 'credit') credit = amt;
        else debit = amt;
      }
    } else {
      // Single numeric token on row (statement has no balance column)
      const txTok = rec.amountTokens[0];
      const amt = txTok.val;
      if (txTok.isCr || txTok.isPositive) {
        credit = amt;
      } else if (txTok.isDr || txTok.isNegative) {
        debit = amt;
      } else {
        const geomDir = classifySingleAmountDirectionByGeometry(txTok, geom);
        const dir = geomDir || inferDirectionFromNarration(originalNarration);
        if (dir === 'credit') credit = amt;
        else debit = amt;
      }
    }

    const finalNarration = originalNarration || 'Bank Transaction';
    const parsed = parseNarration(finalNarration);

    const validationErrors: string[] = [];
    if (!parseDateToken(rec.parsedDate)) validationErrors.push('Invalid transaction date');
    if (!Number.isFinite(debit) || !Number.isFinite(credit) || debit < 0 || credit < 0) {
      validationErrors.push('Invalid transaction amount');
    }
    if (debit === 0 && credit === 0) validationErrors.push('Amount is zero');
    if (debit > 0 && credit > 0) validationErrors.push('Both debit and credit populated');

    const baseSig = `${rec.parsedDate}|${debit.toFixed(2)}|${credit.toFixed(2)}|${
      parsed.referenceNo || finalNarration.toLowerCase()
    }|${balance !== undefined ? balance.toFixed(2) : ''}`;
    const occ = (occurrenceCounts.get(baseSig) || 0) + 1;
    occurrenceCounts.set(baseSig, occ);

    const dedupeHash = computeDedupeHash({
      accountId,
      date: rec.parsedDate,
      debit,
      credit,
      originalNarration: finalNarration,
      referenceNo: parsed.referenceNo,
      balance,
      occurrenceIndex: occ,
    });

    const isDuplicate = existingHashes.has(dedupeHash);

    previews.push({
      tempId: generateId('pdfrow'),
      date: rec.parsedDate,
      valueDate: rec.valueDate,
      originalNarration: finalNarration,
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
      pageNum: rec.pageNum,
      rawRowText: rec.rawLines.join(' '),
    });
  }

  const validCount = previews.filter((r) => r.validationErrors.length === 0).length;
  const invalidCount = previews.length - validCount;
  const duplicateCount = previews.filter((r) => r.isDuplicate).length;

  const balanceReconciliation = computeBalanceReconciliation({
    rows: previews,
    printedOpeningBalance: openingBalance,
    printedClosingBalance,
    chronologicalOrder,
  });

  if (previews.length === 0) {
    parsingErrors.push(
      'No valid transaction rows could be extracted from this PDF statement.'
    );
  }
  if (invalidCount > 0) {
    parsingErrors.push(
      `${invalidCount} extracted row${invalidCount === 1 ? '' : 's'} failed validation and require inline review before import.`
    );
  }
  if (unrecognizedRows.length > 0) {
    parsingErrors.push(
      `${unrecognizedRows.length} unrecognized row${unrecognizedRows.length === 1 ? '' : 's'} could not be matched cleanly — inspect below to ensure no transactions were missed.`
    );
  }
  if (balanceReconciliation.status === 'mismatch' && balanceReconciliation.discrepancy !== undefined) {
    parsingErrors.push(
      `Balance reconciliation mismatch of ₹${Math.abs(balanceReconciliation.discrepancy).toFixed(2)} (${balanceReconciliation.rowLevelMismatches} row transition mismatch${balanceReconciliation.rowLevelMismatches === 1 ? '' : 'es'}). Check for missing rows or inverted Dr/Cr.`
    );
  }

  const diagnostics: ExtractionDiagnostics = {
    fileType: 'pdf',
    detectedBank: strategy.bankCode,
    strategyUsed: strategy.name,
    totalPages,
    totalRowsDetected: grouped.length + unrecognizedRows.length,
    successfullyParsed: previews.length,
    validCount,
    invalidCount,
    skippedRows,
    duplicateCount,
    parsingErrors,
    unrecognizedRows,
    balanceReconciliation,
  };

  return {
    rows: previews,
    detectedColumns: {
      debitX: primary.debitX,
      creditX: primary.creditX,
      amountX: primary.amountX,
      balanceX: primary.balanceX,
    },
    openingBalance: balanceReconciliation.openingBalance,
    closingBalance: balanceReconciliation.closingBalance,
    diagnostics,
  };
}
