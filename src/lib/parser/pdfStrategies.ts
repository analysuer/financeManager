import type {
  BalanceReconciliation,
  BankCode,
  ExtractionDiagnostics,
  ExtractionFieldConfidence,
  FieldConfidenceLevel,
  ParsedRowPreview,
  ParsedRowRole,
  PdfColumnPositions,
  PdfFieldBoundingBox,
  PdfRowFieldBoxes,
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
  reconcilePreviewRows,
} from './pdfManualParser';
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
  ocrConfidence?: number;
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
  signedCurrencyAmountMode?: boolean;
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
  SLICE: {
    bankCode: 'SLICE',
    name: 'Slice Bank (Signed ₹ Amount & Apostrophe Date Strategy)',
    allowLeadingSerialOrId: false,
    hasTrailingBranchColumn: false,
    defaultCombinedAmount: true,
    signedCurrencyAmountMode: true,
  },
  BOI: {
    bankCode: 'BOI',
    name: 'Bank of India (BOI Multi-Layout Strategy)',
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
  const raw = rawInput
    .trim()
    .replace(/[’‘`]/g, "'")
    .replace(/^['"]+|['"]+$/g, '')
    .trim();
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

  // 3. DD MMM YYYY, DD-MMM-YY, DDMMMYYYY, DD MMM, YYYY, DD MMM '26 (Slice Bank)
  m = raw.match(/^(\d{1,2})[\s,/-]*([A-Za-z]{3,9}),?[\s/'-]*(\d{2,4})(?:\s+\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AP]M)?)?$/i);
  if (m) {
    const d = Number(m[1]);
    const mo = MONTHS_MAP[m[2].toLowerCase()];
    let y = Number(m[3]);
    if (y < 100) y += y >= 70 ? 1900 : 2000;
    if (mo) return formatYmd(y, mo, d);
  }

  // 4. MMM DD, YYYY or MMMM DD YYYY or MMM DD '26
  m = raw.match(/^([A-Za-z]{3,9})[\s-]+(\d{1,2}),?[\s'-]+(\d{2,4})(?:\s+\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AP]M)?)?$/i);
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
        const prevEndsWithCurrencyAmount = /[₹$]\s*(?:\d{1,3}(?:,\d{2,3})+|\d+)(?:\.\d{1,2})?$/i.test(prev.str);
        const nextStartsWithNumber = /^[₹$+-]?\(?\d/.test(pieceStr) || /^[+-]\s*[₹$]/.test(pieceStr);
        const areAdjacentDistinctAmounts =
          (prevEndsWithDecimalAmount || prevEndsWithCurrencyAmount) && nextStartsWithNumber;

        // Avoid fusing a standalone complete date (numeric OR month-name like "01 Nov 2026" / "01 Sep '26")
        // into adjacent narration or reference text (except a time suffix like "14:30" or "PM")
        const isTimeContinuation = /^(?:\d{1,2}:\d{2}(?::\d{2})?|[AP]M)$/i.test(pieceStr);
        const prevIsCompleteDate =
          !isTimeContinuation &&
          parseDateToken(prev.str) !== null &&
          prev.str.length >= 6 &&
          !/^\d{4}$/.test(prev.str);

        // Avoid fusing narration/text into a standalone numeric/currency column when separated by a column gap
        const nextIsStandaloneAmount =
          /^(?:[+-]?\s*[₹$]\s*\d|(?:CR|DR)?\s*[+-]?\(?(?:\d{1,3}(?:,\d{2,3})+|\d+)\.\d{1,2}\)?)/i.test(
            pieceStr
          );
        const prevIsTextAndNextIsAmount =
          nextIsStandaloneAmount &&
          /[A-Za-z]{2,}/.test(prev.str) &&
          !/^(?:INR|RS|CR|DR)\.?$/i.test(prev.str) &&
          gap > prevH * 0.35;

        // Glue split currency/numeric fragments (e.g. "-" + "₹" + "2,000", "12," + "345.00", "450" + ".00")
        const isSplitNumericFragment =
          !areAdjacentDistinctAmounts &&
          !prevIsCompleteDate &&
          gap <= prevH * 0.65 &&
          ((/^[+-]$/.test(prev.str) && /^[₹$\d]/.test(pieceStr)) ||
            (/[₹$,.]$/.test(prev.str) && /^\d/.test(pieceStr)) ||
            (/\d$/.test(prev.str) && /^[.,]\d/.test(pieceStr)));

        // Tiny kerning / split-token gap: concatenate directly without space
        if (
          (isSplitNumericFragment || gap <= prevH * 0.24) &&
          !areAdjacentDistinctAmounts &&
          !prevIsCompleteDate &&
          !prevIsTextAndNextIsAmount
        ) {
          prev.str = `${prev.str}${pieceStr}`;
          prev.width = Math.max(prev.width, raw.x + w - prev.x);
        } else if (
          gap <= prevH * 0.55 &&
          !areAdjacentDistinctAmounts &&
          !prevIsCompleteDate &&
          !prevIsTextAndNextIsAmount
        ) {
          // Normal single space within the same table cell (e.g. "01 Sep '26", "1,250.00 Cr", "Withdrawal Amt.")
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

const MONTH_NAME_ALT =
  '(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)';

const DATE_CORE_SRC =
  `(?:\\d{4}[-/.]\\d{1,2}[-/.]\\d{1,2}|\\d{1,2}[-/.]\\d{1,2}[-/.]\\d{2,4}|\\d{1,2}[\\s,/-]*${MONTH_NAME_ALT},?[\\s/'’‘-]*\\d{2,4}|${MONTH_NAME_ALT}[\\s-]+\\d{1,2},?[\\s'’‘-]+\\d{2,4})`;

const TIME_SUFFIX_SRC = `(?:\\s+\\d{1,2}:\\d{2}(?::\\d{2})?(?:\\s*[AP]M)?)?`;

const DATE_AT_START_REGEX = new RegExp(`^(${DATE_CORE_SRC}${TIME_SUFFIX_SRC})(?=$|\\s|[,;|])`, 'i');

const SERIAL_AND_DATE_START_REGEX = new RegExp(
  `^(?:(#?\\d{1,5}\\.?|[A-Z]{1,4}\\d{2,12}|TRF|CSH|CLG)\\s+)(${DATE_CORE_SRC}${TIME_SUFFIX_SRC})(?=$|\\s|[,;|])`,
  'i'
);

// Partial date wrapped across 2 lines: e.g. "05 Nov" or "05/11/" on line 1 and "2026" on line 2
const PARTIAL_DATE_PREFIX_REGEX = new RegExp(
  `^(?:(\\d{1,5}\\.?)\\s+)?(\\d{1,2}[\\s/-]+${MONTH_NAME_ALT}|\\d{1,2}[-/.]\\d{1,2}[-/.])(?=\\s|$)`,
  'i'
);
const YEAR_ONLY_PREFIX_REGEX = /^(['’‘]?(?:19|20)?\d{2})(?=\s|$)/;

const SLICE_SIGNATURE_LINE_REGEX = new RegExp(
  `^\\d{1,2}\\s+${MONTH_NAME_ALT}\\s+['’‘]\\d{2}\\b.*₹`,
  'i'
);

export interface BankDetectionResult {
  strategy: BankPdfStrategy;
  detectedBank: BankCode;
  confidence: 'high' | 'medium' | 'low';
  reason: string;
  mismatchWarning?: string;
}

/**
 * Detects which bank issued a PDF statement strictly from document header/footer/metadata lines
 * (excluding transaction narration lines so beneficiary bank names/IFSCs like "Abhigyan Gupta-SBI"
 * or "RAJAT SONI-BKID0" or "HDFC0000240" never misclassify the issuing bank), plus structural
 * statement signatures. Also reports confidence, evidence reason, and warns if a manual override
 * conflicts with strong document header evidence.
 */
export function detectBankWithEvidence(
  lines: PdfPositionedLine[],
  hint?: BankCode,
  forceBankStrategy = false
): BankDetectionResult {
  // Collect ONLY non-transaction metadata/header/footer lines so counterparty IFSCs inside
  // transaction narrations never pollute bank detection.
  const firstTxIdx = lines.findIndex((l) => {
    const t = l.text.trim();
    return DATE_AT_START_REGEX.test(t) || SERIAL_AND_DATE_START_REGEX.test(t);
  });

  const headerLines = (
    firstTxIdx > 0
      ? lines.slice(0, Math.min(firstTxIdx, 45))
      : lines.slice(0, 35)
  ).filter((l) => {
    const t = l.text.trim();
    return !DATE_AT_START_REGEX.test(t) && !SERIAL_AND_DATE_START_REGEX.test(t);
  });

  const perPageTopLines: PdfPositionedLine[] = [];
  const seenPerPage = new Map<number, number>();
  for (const line of lines) {
    const count = seenPerPage.get(line.pageNum) || 0;
    if (count < 5) {
      seenPerPage.set(line.pageNum, count + 1);
      const t = line.text.trim();
      if (!DATE_AT_START_REGEX.test(t) && !SERIAL_AND_DATE_START_REGEX.test(t)) {
        perPageTopLines.push(line);
      }
    }
  }

  const tailLines = lines
    .slice(-25)
    .filter((l) => {
      const t = l.text.trim();
      return !DATE_AT_START_REGEX.test(t) && !SERIAL_AND_DATE_START_REGEX.test(t);
    });

  const metaText = [...headerLines, ...perPageTopLines, ...tailLines]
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
    SLICE: 0,
    BOI: 0,
    GENERIC: 0,
  };
  const reasons: Record<BankCode, string[]> = {
    HDFC: [],
    SBI: [],
    ICICI: [],
    AXIS: [],
    KOTAK: [],
    PNB: [],
    SLICE: [],
    BOI: [],
    GENERIC: [],
  };

  // Strong bank identity matches (strictly in document header/footer/metadata)
  if (/SLICE\s+SMALL\s+FINANCE|NORTH\s+EAST\s+SMALL\s+FINANCE|NESFB|SLICE\s+ACCOUNT|SLICE\s+SAVINGS|SLICE\s+BANK|SLICEPAY|NESF0\d{6}|GARAGEPRENEURS|SLICEIT\.COM/.test(metaText)) {
    scores.SLICE += 6;
    reasons.SLICE.push('Header/footer matched Slice Small Finance Bank / NESFB identifier');
  }
  if (/(?<!STATE\s+)(?<!UNION\s+)(?<!CENTRAL\s+)(?<!RESERVE\s+)(?<!UNITED\s+)BANK\s+OF\s+INDIA|BKID0\d{6}|STAR\s+CONNECT|BOI\s+MOBILE|BOI\s+STAR|BANKOFINDIA\.CO\.IN/.test(metaText)) {
    scores.BOI += 6;
    reasons.BOI.push('Header/footer matched Bank of India / BKID IFSC / Star Connect');
  }
  if (/HDFC\s+BANK|HDFC0\d{6}|HDFCBANK\.COM|WITHDRAWAL\s+AMT\.?.*DEPOSIT\s+AMT\.?.*CLOSING\s+BALANCE/.test(metaText)) {
    scores.HDFC += 6;
    reasons.HDFC.push('Header/footer matched HDFC Bank / HDFC IFSC / column signature');
  }
  if (/STATE\s+BANK\s+OF\s+INDIA|SBIN0\d{6}|ONLINESBI|TXN\s+DATE.*VALUE\s+DATE.*DESCRIPTION.*REF\s+NO/.test(metaText)) {
    scores.SBI += 6;
    reasons.SBI.push('Header/footer matched State Bank of India / SBIN IFSC / column signature');
  }
  if (/ICICI\s+BANK|ICIC0\d{6}|ICICIBANK\.COM|S\.?\s*NO\.?.*VALUE\s+DATE.*TRANSACTION\s+DATE.*TRANSACTION\s+REMARKS/.test(metaText)) {
    scores.ICICI += 6;
    reasons.ICICI.push('Header/footer matched ICICI Bank / ICIC IFSC / column signature');
  }
  if (/AXIS\s+BANK|UTIB0\d{6}|AXISBANK\.COM|TRAN\s+DATE.*CHQ\s*NO.*PARTICULARS.*(?:INIT\.?\s*BR|BRANCH\s+NAME)|TRAN\s+DATE.*PARTICULARS.*DR\|CR/.test(metaText)) {
    scores.AXIS += 6;
    reasons.AXIS.push('Header/footer matched Axis Bank / UTIB IFSC / column signature');
  }
  if (/KOTAK\s+MAHINDRA|KKBK0\d{6}|KOTAK\.COM|WITHDRAWAL\s*\(DR\)\s*\/\s*DEPOSIT\s*\(CR\)/.test(metaText)) {
    scores.KOTAK += 6;
    reasons.KOTAK.push('Header/footer matched Kotak Mahindra Bank / KKBK IFSC / column signature');
  }
  if (/PUNJAB\s+NATIONAL\s+BANK|PUNB0\d{6}|PNBINDIA|INSTRUMENT\s+ID.*PARTICULARS/.test(metaText)) {
    scores.PNB += 6;
    reasons.PNB.push('Header/footer matched Punjab National Bank / PUNB IFSC');
  }

  // Structural Slice Bank signature: lines like "01 Sep '26 ... ₹..." or "-₹2,000 ₹9.12"
  const sliceLineMatches = lines.slice(0, 120).filter((l) => SLICE_SIGNATURE_LINE_REGEX.test(l.text.trim())).length;
  if (sliceLineMatches >= 2) {
    scores.SLICE += 6;
    reasons.SLICE.push(`Matched ${sliceLineMatches} Slice signed-₹ apostrophe-date rows`);
  } else if (sliceLineMatches === 1) {
    scores.SLICE += 3;
    reasons.SLICE.push('Matched Slice signed-₹ apostrophe-date row signature');
  }

  // Secondary softer signals (still strictly in metadata/headers, never transaction rows)
  if (/\bSLICE\b/.test(metaText)) {
    scores.SLICE += 2;
    if (reasons.SLICE.length === 0) reasons.SLICE.push('Header metadata contained SLICE');
  }
  if (/\bBOI\b/.test(metaText)) {
    scores.BOI += 2;
    if (reasons.BOI.length === 0) reasons.BOI.push('Header metadata contained BOI');
  }
  if (/\bHDFC\b/.test(metaText)) {
    scores.HDFC += 1;
    if (reasons.HDFC.length === 0) reasons.HDFC.push('Header metadata mentioned HDFC');
  }
  if (/\bSBI\b/.test(metaText)) {
    scores.SBI += 1;
    if (reasons.SBI.length === 0) reasons.SBI.push('Header metadata mentioned SBI');
  }
  if (/\bICICI\b/.test(metaText)) {
    scores.ICICI += 1;
    if (reasons.ICICI.length === 0) reasons.ICICI.push('Header metadata mentioned ICICI');
  }
  if (/\bAXIS\b/.test(metaText)) {
    scores.AXIS += 1;
    if (reasons.AXIS.length === 0) reasons.AXIS.push('Header metadata mentioned AXIS');
  }
  if (/\bKOTAK\b/.test(metaText)) {
    scores.KOTAK += 1;
    if (reasons.KOTAK.length === 0) reasons.KOTAK.push('Header metadata mentioned KOTAK');
  }
  if (/\bPNB\b/.test(metaText)) {
    scores.PNB += 1;
    if (reasons.PNB.length === 0) reasons.PNB.push('Header metadata mentioned PNB');
  }

  let bestBank: BankCode = 'GENERIC';
  let bestScore = 0;
  for (const code of ['SLICE', 'BOI', 'HDFC', 'SBI', 'ICICI', 'AXIS', 'KOTAK', 'PNB'] as BankCode[]) {
    if (scores[code] > bestScore) {
      bestScore = scores[code];
      bestBank = code;
    }
  }

  if (forceBankStrategy && hint && BANK_STRATEGIES[hint]) {
    const hasStrongConflict = bestBank !== 'GENERIC' && bestScore >= 4 && bestBank !== hint;
    const mismatchWarning = hasStrongConflict
      ? `Selected bank strategy (${hint}) conflicts with detected statement header (${bestBank}: ${
          reasons[bestBank][0] || 'header signature'
        }). Verify Debit/Credit mapping or switch to Auto-Detect / Manual Column Mapping.`
      : undefined;
    return {
      strategy: BANK_STRATEGIES[hint],
      detectedBank: hint,
      confidence: hasStrongConflict ? 'low' : 'high',
      reason: hasStrongConflict
        ? `Manual override (${hint}) — document header strongly matched ${bestBank}`
        : `Manual bank strategy selected (${hint})`,
      mismatchWarning,
    };
  }

  if (bestScore >= 6) {
    return {
      strategy: BANK_STRATEGIES[bestBank],
      detectedBank: bestBank,
      confidence: 'high',
      reason: reasons[bestBank].join('; ') || `Matched ${bestBank} statement signature`,
    };
  }

  if (bestScore >= 2) {
    return {
      strategy: BANK_STRATEGIES[bestBank],
      detectedBank: bestBank,
      confidence: 'medium',
      reason: reasons[bestBank].join('; ') || `Soft header match for ${bestBank}`,
    };
  }

  if (hint && hint !== 'GENERIC' && BANK_STRATEGIES[hint]) {
    return {
      strategy: BANK_STRATEGIES[hint],
      detectedBank: hint,
      confidence: 'medium',
      reason: `Used filename/account bank hint (${hint}); no bank brand found in PDF header`,
    };
  }

  return {
    strategy: BANK_STRATEGIES.GENERIC,
    detectedBank: 'GENERIC',
    confidence: 'low',
    reason: 'Unknown bank layout — using Generic Multi-Layout parser (use Visual Debugger or Manual Column Mapping if rows need adjustment)',
  };
}

export function detectBankFromPdfLines(
  lines: PdfPositionedLine[],
  hint?: BankCode,
  forceBankStrategy = false
): BankPdfStrategy {
  return detectBankWithEvidence(lines, hint, forceBankStrategy).strategy;
}

// Matches EITHER:
// 1. Explicit currency-prefixed amounts with optional decimals: -₹2,000, ₹1,400, ₹0.29, ₹1,67,410.80, +₹500, Rs. 1,200, INR 5,000
// 2. Standard decimal amounts: 1,23,456.78, 450.00, -450.00, (1,550.00), 1,250.00(Dr), 54,050.00 Cr.
const CURRENCY_AMOUNT_ALT =
  `[+-]?\\s*\\(?(?:(?:INR\\.?|RS\\.?)\\s*|[₹$]\\s*)[+-]?(?:\\d{1,3}(?:,\\d{2,3})+|\\d+)(?:\\.\\d{1,2})?\\)?(?:\\s*(?:\\(?CR\\.?\\)?|\\(?DR\\.?\\)?|[+-]))?`;
const DECIMAL_AMOUNT_ALT =
  `(?:(?:CR\\.?|DR\\.?)\\s*)?[+-]?\\(?(?:\\d{1,3}(?:,\\d{2,3})+|\\d+)\\.\\d{1,2}\\)?(?:\\s*(?:\\(?CR\\.?\\)?|\\(?DR\\.?\\)?|[+-]))?`;

const AMOUNT_REGEX_SRC =
  `(?:^|[\\s|/:])((?:${CURRENCY_AMOUNT_ALT})|(?:${DECIMAL_AMOUNT_ALT}))(?=$|[\\s,;:|/])`;

export interface ExtractedAmountToken {
  raw: string;
  val: number;
  index: number;
  xCenter?: number;
  xLeft?: number;
  xRight?: number;
  box?: PdfFieldBoundingBox;
  isCr: boolean;
  isDr: boolean;
  isNegative: boolean;
  isPositive: boolean;
  hasExplicitCurrency?: boolean;
}

function classifyTokenDirection(token: string): {
  isCr: boolean;
  isDr: boolean;
  isNegative: boolean;
  isPositive: boolean;
  hasExplicitCurrency: boolean;
} {
  const t = token.trim();
  const isCr = /(?:^|\s|\d|\()CR\.?\)?$/i.test(t) || /^CR\.?(?:\s|\d)/i.test(t);
  const isDr = /(?:^|\s|\d|\()DR\.?\)?$/i.test(t) || /^DR\.?(?:\s|\d)/i.test(t);
  const isNegative =
    /^-/.test(t) ||
    /^(?:(?:INR\.?|RS\.?)\s*)?[₹$]\s*-/.test(t) ||
    /-$/.test(t) ||
    (/^\(.*\)$/.test(t) && !isCr && !isDr);
  const isPositive =
    /^\+/.test(t) ||
    /^(?:(?:INR\.?|RS\.?)\s*)?[₹$]\s*\+/.test(t) ||
    /\+$/.test(t);
  const hasExplicitCurrency = /(?:₹|\$|\bINR\.?|\bRS\.?)/i.test(t);
  return { isCr, isDr, isNegative, isPositive, hasExplicitCurrency };
}

export function extractAmountMatchesFromText(text: string): ExtractedAmountToken[] {
  const results: ExtractedAmountToken[] = [];
  const regex = new RegExp(AMOUNT_REGEX_SRC, 'gi');
  let m: RegExpExecArray | null;

  while ((m = regex.exec(text)) !== null) {
    const token = m[1].trim();
    // Skip things like dotted dates mistakenly caught (ensure at most 1 decimal point beyond "Rs."/"Cr."/"Dr.")
    const numericPart = token.replace(/(?:INR\.?|RS\.?|CR\.?|DR\.?)/gi, '');
    if ((numericPart.match(/\./g) || []).length > 1) continue;
    const val = parseAbsoluteAmount(token);
    const { isCr, isDr, isNegative, isPositive, hasExplicitCurrency } = classifyTokenDirection(token);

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
      hasExplicitCurrency,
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

  if (/^(s\.?\s*no\.?|sr\.?\s*no\.?|sl\.?\s*no\.?|srl\.?|sno)$/.test(t)) return 'serial';
  if (/value\s*(date|dt)|val\.?\s*(date|dt)/.test(t)) return 'valueDate';
  if (
    /^(txn\.?|tran\.?|trans\.?|transaction|post(?:ing)?\.?|entry|book)?\s*(date|dt\.?)$/.test(t) ||
    /\b(txn\.?|tran\.?|trans\.?|transaction|post(?:ing)?)\s*date\b/.test(t)
  ) {
    return 'date';
  }
  if (/(narration|particulars|description|transaction\s*remarks?|transaction\s*details?|remarks?|details)/.test(t)) {
    return 'narration';
  }
  if (
    /(chq\.?\s*\/?\s*ref|cheque|chq\.?\s*no|ref\.?\s*no|reference|instrument|inst\.?\s*no|utr|transaction\s*id|txn\.?\s*id|tran\.?\s*id|order\s*id)/.test(t) &&
    !/date/.test(t)
  ) {
    return 'ref';
  }
  if (/(init\.?\s*br|branch\s*code|branch\s*name|sol\s*id|^branch$)/.test(t)) return 'trailing';

  if (isCombinedTypeHeaderText(t)) {
    if (/(withdrawal|deposit|amount|amt)/.test(t)) return 'amount';
    return 'type';
  }

  if (/(closing\s*bal|running\s*bal|available\s*bal|\bbalance\b|^bal\.?(?:\s*\(.*\))?$)/.test(t) && !/opening/.test(t)) {
    return 'balance';
  }
  if (/(withdrawal|withdrawals|\bdebit\b|dr\.?\s*(amt|amount)|^dr\.?$)/.test(t) && !/count/.test(t)) {
    return 'debit';
  }
  if (/(deposit|deposits|\bcredit\b|cr\.?\s*(amt|amount)|^cr\.?$)/.test(t) && !/count/.test(t)) {
    return 'credit';
  }
  if (/^(txn\.?|tran\.?|transaction)?\s*(amount|amt\.?)(\s*\(.*\))?$/.test(t) || /\bamount\b/.test(t)) {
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
    /^(page\s*(no\.?\s*:?\s*)?\d+(\s*(of|\/)\s*\d+)?|continued\s+(on|from)\s+(next|previous)\s+page|statement\s+of\s+account|account\s+(number|no\.?|holder|name|type|status|statement|branch|open\s+date|summary)|cust(?:omer)?\s*(id|no\.?|name|care)|cif\s*(no\.?|number|id)|branch\s*(name|code|address)?\s*:|ifsc(\s*code)?\s*:|micr(\s*code)?\s*:|cin\s*:|gstin\s*:|nominee\s*:|joint\s+holder|currency\s*:|email\s*:|phone\s*:|mobile\s*:|address\s*:|statement\s+(period|from|date|summary)|period\s*:|from\s+date\s*:|to\s+date\s*:|date\s+of\s+(issue|statement)|generated\s+on|printed\s+on|this\s+is\s+a\s+computer|requires?\s+no\s+signature|end\s+of\s+statement|legends?\s*:|abbreviations?\s*:|important\s+notes?\s*:|registered\s+office|corporate\s+office|toll\s*free|hdfc\s+bank\s+limited|state\s+bank\s+of\s+india|icici\s+bank\s+limited|axis\s+bank\s+limited|kotak\s+mahindra\s+bank|punjab\s+national\s+bank|bank\s+of\s+india|slice\s+small\s+finance\s+bank|north\s+east\s+small\s+finance\s+bank|slice\s+savings\s+account|star\s+connect)/i.test(
      clean
    )
  ) {
    return true;
  }

  // Repeated table headers that weren't caught by positioned geometry
  if (
    /^(s\.?\s*no\.?\s+|sr\.?\s*no\.?\s+|sl\.?\s*no\.?\s+|srl\.?\s+)?(txn\.?\s+date|tran\.?\s+date|trans\.?\s+date|transaction\s+date|value\s+date|date|post\.?\s+date)\s+(value\s+date|tran(?:saction)?\s+date|narration|particulars|description|details|chq|cheque|mode)/i.test(
      clean
    )
  ) {
    return true;
  }

  // Secondary wrapped table header fragments
  if (
    /^(amt\.?\s+amt\.?|withdrawal\s+deposit|dr\s+cr|\(inr\)\s+\(inr\)|\(rs\.?\)\s+\(rs\.?\)|cheque\s+no\.?\s+particulars)/i.test(
      clean
    )
  ) {
    return true;
  }

  return false;
}

function isSummaryOrBalanceMarkerLine(clean: string): boolean {
  return /^(opening\s+bal(?:ance)?|closing\s+bal(?:ance)?|(?:effective\s+)?available\s+bal(?:ance)?|avail\.?\s*bal(?:ance)?|ledger\s+bal(?:ance)?|mod\s+bal(?:ance)?|uncleared\s+bal(?:ance)?|lien\s+(?:amt|amount|bal(?:ance)?)|hold\s+bal(?:ance)?|average\s+quarterly\s+bal(?:ance)?|aqb\b|net\s+bal(?:ance)?|total\s+bal(?:ance)?|balance\s+b\/f|balance\s+c\/f|brought\s+forward|carried\s+forward|b\/f\b|c\/f\b|op\.?\s*bal|cl\.?\s*bal|statement\s+summary|summary\s+of\s+(?:account|balances)|transaction\s+total|total\s*(debit|credit|withdrawal|deposit|amount|dr|cr)?s?\b|dr\s+count|cr\s+count|grand\s+total)/i.test(
    clean
  );
}

/**
 * Extracts Opening Balance and printed Closing Balance across all pages,
 * including HDFC's 2-line tabular Statement Summary block, Available/Ledger summary rows,
 * and BOI's per-page Carried Forward / Brought Forward lines (never confusing intermediate
 * C/F with final closing balance or importing balance summaries as transactions).
 */
function extractSummaryBalances(
  lines: PdfPositionedLine[],
  totalPages: number
): {
  openingBalance?: number;
  closingBalance?: number;
  summaryLineIndices: Set<number>;
  summaryLineReasons: Map<number, { category: SkippedRowCategory; reason: string }>;
} {
  let openingBalance: number | undefined;
  let closingBalance: number | undefined;
  const summaryLineIndices = new Set<number>();
  const summaryLineReasons = new Map<number, { category: SkippedRowCategory; reason: string }>();

  const markSummary = (idx: number, category: SkippedRowCategory, reason: string) => {
    summaryLineIndices.add(idx);
    summaryLineReasons.set(idx, { category, reason });
  };

  for (let i = 0; i < lines.length; i++) {
    const clean = lines[i].text.replace(/\s+/g, ' ').trim();
    const lower = clean.toLowerCase();

    // Never treat real fee/charge lines (e.g. "Minimum Balance Charge") as summary markers
    if (/\b(charge|charges|fee|fees|penalty|gst|fine|non[\s-]*maintenance)\b/i.test(clean)) {
      continue;
    }

    // Case 1: HDFC-style 2-line summary table
    if (
      /opening\s*bal/.test(lower) &&
      /closing\s*bal/.test(lower) &&
      extractAmountMatchesFromText(clean).length === 0 &&
      i + 1 < lines.length
    ) {
      markSummary(i, 'summary', 'Statement summary header row');
      const nextAmounts = extractAmountMatchesFromText(lines[i + 1].text);
      if (nextAmounts.length >= 2) {
        markSummary(i + 1, 'summary', 'Statement summary balance figures');
        if (openingBalance === undefined) openingBalance = nextAmounts[0].val;
        closingBalance = nextAmounts[nextAmounts.length - 1].val;
      }
      continue;
    }

    // Case 2: Opening Balance / Balance B/F / Brought Forward
    if (
      /(?:^|\b)(opening\s+bal(?:ance)?|balance\s+b\/f|brought\s+forward|op\.?\s*bal)(?:\b|:)/i.test(
        clean
      ) &&
      !/(closing\s+bal)/i.test(clean) &&
      !/\b(UPI|NEFT|IMPS|RTGS|POS|ATM|ATW)\b/i.test(clean)
    ) {
      const amounts = extractAmountMatchesFromText(clean);
      if (amounts.length > 0) {
        const tok = amounts[amounts.length - 1];
        const signed = tok.isDr || tok.isNegative ? -tok.val : tok.val;
        if (openingBalance === undefined) openingBalance = signed;
        markSummary(i, 'opening_balance', 'Opening / brought-forward balance excluded from transactions');
      } else if (isSummaryOrBalanceMarkerLine(clean)) {
        markSummary(i, 'opening_balance', 'Opening balance label row');
      }
      continue;
    }

    // Case 3: Closing Balance / Balance C/F / Carried Forward
    if (
      /(?:^|\b)(closing\s+bal(?:ance)?|balance\s+c\/f|carried\s+forward|cl\.?\s*bal)(?:\b|:)/i.test(
        clean
      ) &&
      !/(opening\s+bal)/i.test(clean) &&
      !/\b(UPI|NEFT|IMPS|RTGS|POS|ATM|ATW)\b/i.test(clean)
    ) {
      const amounts = extractAmountMatchesFromText(clean);
      const isExplicitClosing = /closing\s+bal|cl\.?\s*bal/i.test(clean);
      const isLastPage = lines[i].pageNum >= totalPages;
      if (amounts.length > 0) {
        const tok = amounts[amounts.length - 1];
        const signed = tok.isDr || tok.isNegative ? -tok.val : tok.val;
        // Only treat intermediate Carried Forward as page subtotal, not statement closing balance
        if (isExplicitClosing || isLastPage) {
          closingBalance = signed;
        }
        markSummary(
          i,
          isExplicitClosing ? 'closing_balance' : 'carried_forward',
          isExplicitClosing
            ? 'Closing balance summary excluded from transactions'
            : 'Carried-forward page subtotal excluded from transactions'
        );
      } else if (isSummaryOrBalanceMarkerLine(clean)) {
        markSummary(
          i,
          isExplicitClosing ? 'closing_balance' : 'carried_forward',
          isExplicitClosing ? 'Closing balance label row' : 'Carried-forward label row'
        );
      }
      continue;
    }

    // Case 4: Available / Effective / Ledger / MOD / Uncleared Balance rows (never transactions)
    if (
      /(?:^|\b)((?:effective\s+)?available\s+bal(?:ance)?|avail\.?\s*bal(?:ance)?|ledger\s+bal(?:ance)?|mod\s+bal(?:ance)?|uncleared\s+bal(?:ance)?|lien\s+(?:amt|amount|bal(?:ance)?)|hold\s+bal(?:ance)?|average\s+quarterly\s+bal(?:ance)?)(?:\b|:)/i.test(
        clean
      ) &&
      !/\b(UPI|NEFT|IMPS|RTGS|POS|ATM|ATW)\b/i.test(clean)
    ) {
      markSummary(i, 'available_balance', 'Available/ledger balance figure excluded from transactions');
      continue;
    }

    if (isSummaryOrBalanceMarkerLine(clean)) {
      markSummary(i, 'summary', 'Statement summary or total row excluded from transactions');
    }
  }

  return { openingBalance, closingBalance, summaryLineIndices, summaryLineReasons };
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
const WHOLE_NUMBER_COL_REGEX =
  /^[+-]?\(?[₹$]?\s*[+-]?(?:\d{1,3}(?:,\d{2,3})+|\d{1,10})\)?(?:\s*(?:\(?CR\.?\)?|\(?DR\.?\)?))?$/i;

/**
 * Normalizes raw OCR text lines carefully without mutating numeric transaction amounts:
 * strips box-drawing/table border glyphs, normalizes Unicode quotes/dashes, and drops
 * blank or pure-noise OCR output so invalid rows are never fabricated as transactions.
 */
export function normalizeOcrLineText(raw: string): string {
  if (!raw) return '';
  return raw
    .replace(/[\u00A0\u2000-\u200B\uFEFF]/g, ' ')
    .replace(/[│┃┆║─━═┌┐└┘├┤┬┴┼¦|]/g, ' ')
    .replace(/[’‘`]/g, "'")
    .replace(/[−–—]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isUsableOcrLine(normalized: string, confidence?: number): boolean {
  if (!normalized || normalized.length < 3) return false;
  // Require at least 2 alphanumeric characters
  const alphaNumCount = (normalized.match(/[A-Za-z0-9]/g) || []).length;
  if (alphaNumCount < 2) return false;
  // Reject very low confidence noise unless it still contains a recognizable date or monetary amount
  if (confidence !== undefined && confidence < 25) {
    const hasDate = DATE_AT_START_REGEX.test(normalized) || SERIAL_AND_DATE_START_REGEX.test(normalized);
    const hasAmount = extractAmountMatchesFromText(normalized).length > 0;
    if (!hasDate && !hasAmount) return false;
  }
  return true;
}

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
            box: {
              pageNum: line.pageNum,
              x: round2(itemLeft),
              y: round2(line.y),
              width: round2(Math.max(8, item.width)),
              height: round2(item.height || 10),
              text: trimmed,
            },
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
            box: {
              pageNum: line.pageNum,
              x: round2(itemLeft),
              y: round2(line.y),
              width: round2(Math.max(8, item.width)),
              height: round2(item.height || 10),
              text: trimmed,
            },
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

function detectExplicitNarrationDirection(text: string): 'debit' | 'credit' | null {
  const u = text.toUpperCase();
  if (
    /\b(BY\s+TRANSFER|BY\s+TRF|BY\s+CASH|BY\s+NEFT|BY\s+IMPS|BY\s+RTGS|BY\s+UPI|NEFT\s+CR|NEFT\/CR|IMPS\s+CR|IMPS\/CR|RTGS\s+CR|RTGS\/CR|UPI\/CR|UPI-CR|UPI-CREDIT|UPIIN|CREDIT|SALARY|REFUND|INT\.PD|INTEREST\s*CR\.?|INTEREST\s+PAID|SB\s+INT|DIVIDEND|DEPOSIT|CASHBACK|REVERSAL|BY\s+CLG|OW\s+CLG)\b/.test(
      u
    )
  ) {
    return 'credit';
  }
  if (
    /\b(TO\s+TRANSFER|TO\s+TRF|TO\s+CASH|TO\s+NEFT|TO\s+IMPS|TO\s+RTGS|TO\s+UPI|UPI\/DR|UPI-DR|UPI-DEBIT|UPIOUT|NEFT\s+DR|NEFT\/DR|IMPS\s+DR|IMPS\/DR|RTGS\s+DR|RTGS\/DR|WITHDRAWAL|WDL|ATM|ATW|NWD|POS|ECOM|CARD|ACH\s+D|NACH\s+DR|DEBIT|CHARGES|FEE|PENALTY|EMI|BILL\s*PAY|TO\s+CLG|IW\s+CLG)\b/.test(
      u
    )
  ) {
    return 'debit';
  }
  return null;
}

function buildUnionBox(
  items: PdfPositionedItem[],
  pageNum: number,
  y: number
): PdfFieldBoundingBox | undefined {
  if (items.length === 0) return undefined;
  const minX = Math.min(...items.map((it) => it.x));
  const maxX = Math.max(...items.map((it) => it.x + Math.max(6, it.width)));
  const maxH = Math.max(...items.map((it) => it.height || 10));
  const text = items
    .map((it) => it.str.trim())
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return undefined;
  return {
    pageNum,
    x: round2(minX),
    y: round2(y),
    width: round2(Math.max(8, maxX - minX)),
    height: round2(maxH),
    text,
  };
}

function extractLineDateAndNarrationBoxes(
  line: PdfPositionedLine,
  geometry: PdfColumnGeometry,
  isFirstLine: boolean
): { dateBox?: PdfFieldBoundingBox; narrationBox?: PdfFieldBoundingBox } {
  if (!line.items || line.items.length === 0) return {};

  let dateItem: PdfPositionedItem | undefined;
  if (isFirstLine) {
    dateItem = line.items.find((it) => {
      const t = it.str.trim();
      if (!t) return false;
      if (geometry.dateX !== undefined) {
        const center = it.x + it.width / 2;
        if (Math.abs(center - geometry.dateX) <= 44 && parseDateToken(t)) return true;
      }
      return Boolean(parseDateToken(t));
    });
  }

  const narrItems: PdfPositionedItem[] = [];
  for (const it of line.items) {
    const trimmed = it.str.trim();
    if (!trimmed) continue;
    if (it === dateItem) continue;
    const center = it.x + it.width / 2;
    const right = it.x + it.width;

    if (geometry.numericZoneStartX !== undefined && right >= geometry.numericZoneStartX) {
      const narrationIsRightOfBalance =
        geometry.narrationX !== undefined &&
        geometry.balanceX !== undefined &&
        geometry.narrationX > geometry.balanceX &&
        geometry.balanceRightLimitX !== undefined &&
        it.x >= geometry.balanceRightLimitX;
      if (!narrationIsRightOfBalance) continue;
    } else if (geometry.numericZoneStartX === undefined) {
      // Without detected numeric zone, exclude pure amount / standalone Dr-Cr items
      if (STANDALONE_TYPE_REGEX.test(trimmed)) continue;
      if (extractAmountMatchesFromText(trimmed).length > 0 && !/[A-Za-z]{3,}/.test(trimmed.replace(/(?:INR|RS|CR|DR)/gi, ''))) {
        continue;
      }
    }

    if (isFirstLine) {
      if (geometry.serialX !== undefined && Math.abs(center - geometry.serialX) <= 22 && /^\d{1,5}$/.test(trimmed)) {
        continue;
      }
      if (geometry.valueDateX !== undefined && Math.abs(center - geometry.valueDateX) <= 38 && parseDateToken(trimmed)) {
        continue;
      }
    }
    if (geometry.refX !== undefined && Math.abs(center - geometry.refX) <= 28 && /^[-–—]+$/.test(trimmed)) {
      continue;
    }
    narrItems.push(it);
  }

  return {
    dateBox: dateItem ? buildUnionBox([dateItem], line.pageNum, line.y) : undefined,
    narrationBox: buildUnionBox(narrItems, line.pageNum, line.y),
  };
}

const STRONG_TX_START_PREFIX =
  /^(?:TO\s+TRANSFER|BY\s+TRANSFER|TO\s+CASH|BY\s+CASH|UPI[-/]|NEFT[-/\s]|IMPS[-/\s]|RTGS[-/\s]|POS[\s/-]|ATM[-/\s]|ATW[-/\s]|NWD[-/\s]|ACH\s+|NACH[-/\s]|CHQ[-/\s]|CHEQUE[-/\s]|CLG[-/\s]|IW\s+CLG|OW\s+CLG|MMT\/|MB\/|IB\/|INTEREST\s+CR)/i;

interface GroupedPdfRecord {
  pageNum: number;
  rowIndex: number;
  dateStr: string;
  parsedDate: string;
  valueDate?: string;
  explicitRefNo?: string;
  narrationParts: string[];
  rawLines: string[];
  amountTokens: ExtractedAmountToken[];
  geometry: PdfColumnGeometry;
  ocrConfidences: number[];
  dateBox?: PdfFieldBoundingBox;
  narrationBoxes: PdfFieldBoundingBox[];
  refBox?: PdfFieldBoundingBox;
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
  return reconcilePreviewRows(params).summary;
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
  positionedLines: PdfPositionedLine[];
  visualColumns: PdfVisualColumnCluster[];
  perPageGeometry: Array<{ pageNum: number; geometry: PdfColumnGeometry }>;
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
  forceBankStrategy?: boolean;
  pageCount?: number;
  pagesProcessed?: number;
  extractionMethod?: 'digital_text' | 'hybrid_ocr' | 'ocr';
  ocrPagesProcessed?: number;
  ocrAverageConfidence?: number;
}): PdfParseDetailedResult {
  const {
    lines,
    accountId,
    existingHashes,
    bankHint,
    forceBankStrategy = false,
    extractionMethod = 'digital_text',
    ocrPagesProcessed,
    ocrAverageConfidence,
  } = params;
  const distinctPages = new Set(lines.map((l) => l.pageNum));
  const totalPages =
    params.pageCount ??
    (lines.length > 0 ? Math.max(...lines.map((l) => l.pageNum)) : 0);
  const pagesProcessed = params.pagesProcessed ?? distinctPages.size;

  const bankDetection = detectBankWithEvidence(lines, bankHint, forceBankStrategy);
  const strategy = bankDetection.strategy;
  const { byPage, primary, headerLineIndexSet } = detectPerPageColumnGeometry(lines);
  const {
    openingBalance,
    closingBalance: printedClosingBalance,
    summaryLineIndices,
    summaryLineReasons,
  } = extractSummaryBalances(lines, totalPages);

  const grouped: GroupedPdfRecord[] = [];
  const unrecognizedRows: UnrecognizedRow[] = [];
  const skippedRowDetails: SkippedRowDetail[] = [];
  const skippedReasonCounts: Record<string, number> = {};
  const parsingErrors: string[] = [];
  let skippedRows = 0;
  let pendingPreDateNarration: string[] = [];

  const recordSkipped = (
    pageNum: number | undefined,
    rowIndex: number,
    rawText: string,
    category: SkippedRowCategory,
    reason: string
  ) => {
    skippedRows++;
    skippedReasonCounts[reason] = (skippedReasonCounts[reason] || 0) + 1;
    if (skippedRowDetails.length < 300) {
      skippedRowDetails.push({ pageNum, rowIndex, rawText, category, reason });
    }
  };

  if (bankDetection.mismatchWarning) {
    parsingErrors.push(bankDetection.mismatchWarning);
  }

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
      if (headerLineIndexSet.has(i)) {
        recordSkipped(line.pageNum, i + 1, clean, 'header', 'Detected table column header row');
      } else if (summaryLineIndices.has(i)) {
        const info = summaryLineReasons.get(i);
        recordSkipped(
          line.pageNum,
          i + 1,
          clean,
          info?.category ?? 'summary',
          info?.reason ?? 'Statement summary or balance marker row'
        );
      } else if (/^[\s*\-=_.,:;|/\\~]+$/.test(clean)) {
        recordSkipped(line.pageNum, i + 1, clean, 'separator', 'Visual separator / border line');
      } else {
        recordSkipped(
          line.pageNum,
          i + 1,
          clean,
          'footer_metadata',
          'Bank statement header, account metadata, or page footer'
        );
      }
      if (pendingPreDateNarration.length > 0 && grouped.length > 0) {
        grouped[grouped.length - 1].narrationParts.push(...pendingPreDateNarration);
        pendingPreDateNarration = [];
      }
      continue;
    }

    const pageGeom = byPage.get(line.pageNum) || primary;
    const rowStart = matchTransactionRowStart(lines, i, pageGeom, strategy);

    if (rowStart) {
      const mergedLine: PdfPositionedLine = rowStart.consumedNextLine
        ? {
            y: line.y,
            pageNum: line.pageNum,
            text: `${clean} ${lines[i + 1].text.trim()}`.trim(),
            items: [...line.items, ...lines[i + 1].items],
            ocrConfidence: line.ocrConfidence,
          }
        : line;

      const amountTokens = extractAmountTokensFromPositionedLine(
        mergedLine,
        pageGeom,
        rowStart.restText
      );
      const narrPart = extractNarrationPartFromLine(mergedLine, rowStart.restText, pageGeom, true);
      const valueDate = extractValueDateFromLine(mergedLine, rowStart.restText, pageGeom);

      // Extract explicit reference number & bounding box if positioned in refX column
      let explicitRefNo: string | undefined;
      let refBox: PdfFieldBoundingBox | undefined;
      if (pageGeom.refX !== undefined && mergedLine.items.length > 0) {
        const refItem = mergedLine.items.find((it) => {
          const center = it.x + it.width / 2;
          return (
            Math.abs(center - pageGeom.refX!) <= 42 &&
            !/^[-–—]+$/.test(it.str.trim()) &&
            /[A-Z0-9]{5,}/i.test(it.str.trim())
          );
        });
        if (refItem) {
          explicitRefNo = refItem.str.trim();
          refBox = buildUnionBox([refItem], mergedLine.pageNum, mergedLine.y);
        }
      }

      const { dateBox, narrationBox } = extractLineDateAndNarrationBoxes(mergedLine, pageGeom, true);

      const narrationParts: string[] = [];
      if (pendingPreDateNarration.length > 0) {
        narrationParts.push(...pendingPreDateNarration);
        pendingPreDateNarration = [];
      }
      if (narrPart) narrationParts.push(narrPart);

      const ocrConfidences: number[] = [];
      if (line.ocrConfidence !== undefined) ocrConfidences.push(line.ocrConfidence);

      grouped.push({
        pageNum: line.pageNum,
        rowIndex: i + 1,
        dateStr: rowStart.dateStr,
        parsedDate: rowStart.parsedDate,
        valueDate,
        explicitRefNo,
        narrationParts,
        rawLines: rowStart.consumedNextLine ? [clean, lines[i + 1].text.trim()] : [clean],
        amountTokens,
        geometry: pageGeom,
        ocrConfidences,
        dateBox,
        narrationBoxes: narrationBox ? [narrationBox] : [],
        refBox,
      });

      if (rowStart.consumedNextLine) {
        i++;
      }
      continue;
    }

    // Non-date line: check if it looks like a vertically-centered pre-date narration prefix for the NEXT row
    // Only steal as pre-date prefix when it starts with a strong transaction prefix AND is clearly
    // vertically attached to the upcoming row (first row on page or closer to next row than previous line).
    if (
      (grouped.length === 0 || grouped[grouped.length - 1].amountTokens.length > 0) &&
      i + 1 < lines.length &&
      lines[i + 1].pageNum === line.pageNum &&
      STRONG_TX_START_PREFIX.test(clean) &&
      extractAmountTokensFromPositionedLine(line, pageGeom, clean).length === 0
    ) {
      const nextGap = Math.abs(line.y - lines[i + 1].y);
      const prevLine = i > 0 ? lines[i - 1] : undefined;
      const isNewPageOrSeparated =
        grouped.length === 0 ||
        !prevLine ||
        prevLine.pageNum !== line.pageNum ||
        Math.abs(prevLine.y - line.y) > nextGap + 2;

      if (nextGap <= 18 && isNewPageOrSeparated) {
        const nextPageGeom = byPage.get(lines[i + 1].pageNum) || primary;
        const nextStartsRow = matchTransactionRowStart(lines, i + 1, nextPageGeom, strategy);
        if (nextStartsRow) {
          pendingPreDateNarration.push(clean);
          continue;
        }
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
        if (line.ocrConfidence !== undefined) current.ocrConfidences.push(line.ocrConfidence);
        const narrPart = extractNarrationPartFromLine(line, clean, pageGeom, false);
        if (narrPart) {
          current.narrationParts.push(narrPart);
          const { narrationBox: contBox } = extractLineDateAndNarrationBoxes(line, pageGeom, false);
          if (contBox) current.narrationBoxes.push(contBox);
        }
        continue;
      }

      // Balance wrapped onto line 2 while transaction amount was on line 1
      if (
        current.amountTokens.length === 1 &&
        lineAmounts.length === 1 &&
        pageGeom.balanceX !== undefined &&
        lineAmounts[0].xCenter !== undefined &&
        Math.abs(lineAmounts[0].xCenter - pageGeom.balanceX) <= 38 &&
        (current.amountTokens[0].xCenter === undefined ||
          Math.abs(current.amountTokens[0].xCenter - pageGeom.balanceX) > 38)
      ) {
        current.amountTokens.push(lineAmounts[0]);
        current.rawLines.push(clean);
        const narrPart = extractNarrationPartFromLine(line, clean, pageGeom, false);
        if (narrPart) {
          current.narrationParts.push(narrPart);
          const { narrationBox: contBox } = extractLineDateAndNarrationBoxes(line, pageGeom, false);
          if (contBox) current.narrationBoxes.push(contBox);
        }
        continue;
      }

      if (lineAmounts.length === 0) {
        if (!/^(note:|disclaimer:|please\s+note|for\s+any\s+query|customer\s+service)/i.test(clean)) {
          current.narrationParts.push(clean);
          current.rawLines.push(clean);
          if (line.ocrConfidence !== undefined) current.ocrConfidences.push(line.ocrConfidence);
          const { narrationBox: contBox } = extractLineDateAndNarrationBoxes(line, pageGeom, false);
          if (contBox) current.narrationBoxes.push(contBox);
        } else {
          recordSkipped(
            line.pageNum,
            i + 1,
            clean,
            'footer_metadata',
            'Statement footnote or customer-service disclaimer'
          );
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

    // Line appeared before any transaction started and wasn't recognized as header/metadata
    const orphanAmounts = extractAmountMatchesFromText(clean);
    const hasDateLike = /\b\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}\b|\b\d{1,2}\s+[A-Za-z]{3}\s+['’‘]?\d{2,4}\b/.test(clean);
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
      recordSkipped(
        line.pageNum,
        i + 1,
        clean,
        'footer_metadata',
        'Preamble or non-transaction text before first statement row'
      );
    }
  }

  // First pass: detect chronological order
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

  // Determine if this statement has explicit Separate Debit/Credit columns WITHOUT a Balance column
  const explicitTwoColNoBalance =
    primary.balanceX === undefined &&
    primary.debitX !== undefined &&
    primary.creditX !== undefined &&
    primary.headerLineIndices.length > 0;

  const recordBalances: Array<number | undefined> = grouped.map((rec) => {
    if (explicitTwoColNoBalance && rec.amountTokens.length === 2) {
      return undefined;
    }
    if (rec.amountTokens.length >= 2) {
      const lastTok = rec.amountTokens[rec.amountTokens.length - 1];
      return lastTok.isDr || lastTok.isNegative ? -lastTok.val : lastTok.val;
    }
    return undefined;
  });

  // Determine if this statement normally carries a running balance column
  const multiTokenRowCount = grouped.filter((g) => g.amountTokens.length >= 2).length;
  const statementHasBalanceCol =
    !explicitTwoColNoBalance &&
    (primary.balanceX !== undefined ||
      (grouped.length >= 3 && multiTokenRowCount >= Math.ceil(grouped.length * 0.6)));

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

    const geom = rec.geometry;

    // Guard against confusing a running balance for a transaction amount when only 1 token
    // was extracted and it clearly sits in the Balance column!
    if (rec.amountTokens.length === 1 && statementHasBalanceCol && geom.balanceX !== undefined) {
      const onlyTok = rec.amountTokens[0];
      if (onlyTok.xCenter !== undefined) {
        const distBal = Math.abs(onlyTok.xCenter - geom.balanceX);
        const amtCols = [geom.debitX, geom.creditX, geom.amountX].filter(
          (v): v is number => v !== undefined
        );
        const minAmtDist =
          amtCols.length > 0
            ? Math.min(...amtCols.map((cx) => Math.abs(onlyTok.xCenter! - cx)))
            : Infinity;
        if (distBal <= 35 && distBal + 12 < minAmtDist) {
          unrecognizedRows.push({
            pageNum: rec.pageNum,
            rowIndex: rec.rowIndex,
            rawText: rec.rawLines.join(' '),
            reason: 'Only running balance detected; transaction amount column was missing or unreadable',
          });
          continue;
        }
      }
    }

    let debit = 0;
    let credit = 0;
    let balance: number | undefined;
    let debitBox: PdfFieldBoundingBox | undefined;
    let creditBox: PdfFieldBoundingBox | undefined;
    let balanceBox: PdfFieldBoundingBox | undefined;

    type DirectionSource =
      | 'explicit_sign'
      | 'balance_math'
      | 'column_geometry'
      | 'signed_currency_mode'
      | 'explicit_narration'
      | 'default_fallback';
    const dirState: { source: DirectionSource } = { source: 'default_fallback' };

    let balanceBeforeTx: number | undefined;
    if (chronologicalOrder === 'descending') {
      balanceBeforeTx = idx + 1 < grouped.length ? recordBalances[idx + 1] : openingBalance;
    } else {
      balanceBeforeTx = idx > 0 ? recordBalances[idx - 1] : openingBalance;
    }

    const assignBySingleToken = (txTok: ExtractedAmountToken) => {
      const amt = txTok.val;
      if (txTok.isCr || txTok.isPositive) {
        credit = amt;
        creditBox = txTok.box;
        dirState.source = 'explicit_sign';
      } else if (txTok.isDr || txTok.isNegative) {
        debit = amt;
        debitBox = txTok.box;
        dirState.source = 'explicit_sign';
      } else if (balanceBeforeTx !== undefined && balance !== undefined) {
        // 1st priority: exact mathematical running-balance transition!
        if (Math.abs(balanceBeforeTx + amt - balance) <= 0.05) {
          credit = amt;
          creditBox = txTok.box;
          dirState.source = 'balance_math';
        } else if (Math.abs(balanceBeforeTx - amt - balance) <= 0.05) {
          debit = amt;
          debitBox = txTok.box;
          dirState.source = 'balance_math';
        } else if (strategy.signedCurrencyAmountMode && txTok.hasExplicitCurrency) {
          credit = amt;
          creditBox = txTok.box;
          dirState.source = 'signed_currency_mode';
        } else {
          const geomDir = classifySingleAmountDirectionByGeometry(txTok, geom);
          if (geomDir) {
            if (geomDir === 'credit') {
              credit = amt;
              creditBox = txTok.box;
            } else {
              debit = amt;
              debitBox = txTok.box;
            }
            dirState.source = 'column_geometry';
          } else {
            const explicitNarrDir = detectExplicitNarrationDirection(originalNarration);
            if (explicitNarrDir) {
              if (explicitNarrDir === 'credit') {
                credit = amt;
                creditBox = txTok.box;
              } else {
                debit = amt;
                debitBox = txTok.box;
              }
              dirState.source = 'explicit_narration';
            } else {
              debit = amt;
              debitBox = txTok.box;
              dirState.source = 'default_fallback';
            }
          }
        }
      } else if (strategy.signedCurrencyAmountMode && txTok.hasExplicitCurrency) {
        // Row #1 of Slice statement: unsigned positive ₹0.29 / ₹1,400 is credit (debits always have -₹)
        credit = amt;
        creditBox = txTok.box;
        dirState.source = 'signed_currency_mode';
      } else {
        const geomDir = classifySingleAmountDirectionByGeometry(txTok, geom);
        if (geomDir) {
          if (geomDir === 'credit') {
            credit = amt;
            creditBox = txTok.box;
          } else {
            debit = amt;
            debitBox = txTok.box;
          }
          dirState.source = 'column_geometry';
        } else {
          const explicitNarrDir = detectExplicitNarrationDirection(originalNarration);
          if (explicitNarrDir) {
            if (explicitNarrDir === 'credit') {
              credit = amt;
              creditBox = txTok.box;
            } else {
              debit = amt;
              debitBox = txTok.box;
            }
            dirState.source = 'explicit_narration';
          } else {
            debit = amt;
            debitBox = txTok.box;
            dirState.source = 'default_fallback';
          }
        }
      }
    };

    if (rec.amountTokens.length >= 3) {
      const balTok = rec.amountTokens[rec.amountTokens.length - 1];
      const tokA = rec.amountTokens[rec.amountTokens.length - 3];
      const tokB = rec.amountTokens[rec.amountTokens.length - 2];
      balance = balTok.isDr || balTok.isNegative ? -balTok.val : balTok.val;
      balanceBox = balTok.box;

      const isUnpositionedNarrationNumber =
        tokA.xCenter === undefined &&
        tokA.val > 0 &&
        tokB.val > 0 &&
        ((tokB.isCr || tokB.isDr || tokB.isNegative || tokB.isPositive || tokB.hasExplicitCurrency) ||
          (balanceBeforeTx !== undefined &&
            balance !== undefined &&
            (Math.abs(balanceBeforeTx + tokB.val - balance) <= 0.05 ||
              Math.abs(balanceBeforeTx - tokB.val - balance) <= 0.05)));

      if (isUnpositionedNarrationNumber) {
        assignBySingleToken(tokB);
      } else {
        const creditIsLeftOfDebit =
          geom.debitX !== undefined && geom.creditX !== undefined && geom.creditX < geom.debitX;
        const debitTok = creditIsLeftOfDebit ? tokB : tokA;
        const creditTok = creditIsLeftOfDebit ? tokA : tokB;
        const candDebit = debitTok.val;
        const candCredit = creditTok.val;

        if (candDebit > 0 && candCredit === 0) {
          debit = candDebit;
          debitBox = debitTok.box;
          dirState.source = 'column_geometry';
        } else if (candCredit > 0 && candDebit === 0) {
          credit = candCredit;
          creditBox = creditTok.box;
          dirState.source = 'column_geometry';
        } else {
          debit = candDebit;
          credit = candCredit;
          debitBox = debitTok.box;
          creditBox = creditTok.box;
          dirState.source = 'default_fallback';
        }
      }
    } else if (rec.amountTokens.length === 2 && explicitTwoColNoBalance) {
      // Explicit 2-column Debit / Credit statement with no Balance column
      const tokA = rec.amountTokens[0];
      const tokB = rec.amountTokens[1];
      const creditIsLeftOfDebit =
        geom.debitX !== undefined && geom.creditX !== undefined && geom.creditX < geom.debitX;
      const debitTok = creditIsLeftOfDebit ? tokB : tokA;
      const creditTok = creditIsLeftOfDebit ? tokA : tokB;
      debit = debitTok.val;
      credit = creditTok.val;
      if (debit > 0) debitBox = debitTok.box;
      if (credit > 0) creditBox = creditTok.box;
      dirState.source = debit > 0 && credit > 0 ? 'default_fallback' : 'column_geometry';
    } else if (rec.amountTokens.length === 2) {
      // Standard 2-token row: [Transaction Amount, Running Balance]
      const txTok = rec.amountTokens[0];
      const balTok = rec.amountTokens[1];
      balance = balTok.isDr || balTok.isNegative ? -balTok.val : balTok.val;
      balanceBox = balTok.box;
      assignBySingleToken(txTok);
    } else {
      // Single numeric token on row (statement without balance column)
      const txTok = rec.amountTokens[0];
      assignBySingleToken(txTok);
    }

    const finalNarration = originalNarration || 'Bank Transaction';
    const parsed = parseNarration(finalNarration);
    const resolvedRef =
      rec.explicitRefNo && !/^0+$/.test(rec.explicitRefNo)
        ? rec.explicitRefNo
        : parsed.referenceNo;

    // Opening / Brought-Forward / Closing / Carried-Forward Balance Detection:
    // Never treat opening or closing balance rows as income or expenses!
    const markerEval = detectBalanceMarkerRole(finalNarration);
    const rowRole: ParsedRowRole = markerEval.role;
    let needsManualReview = markerEval.isUncertain;
    let reviewReason = markerEval.reason;

    if (isNonTransactionRole(rowRole)) {
      if (balance === undefined) {
        balance = credit > 0 ? credit : debit > 0 ? debit : undefined;
        balanceBox = balanceBox || creditBox || debitBox;
      }
      debit = 0;
      credit = 0;
      debitBox = undefined;
      creditBox = undefined;
    }

    const avgRowOcrConf =
      rec.ocrConfidences.length > 0
        ? Math.round(
            rec.ocrConfidences.reduce((sum, c) => sum + c, 0) / rec.ocrConfidences.length
          )
        : undefined;
    const isUncertainOcr = avgRowOcrConf !== undefined && avgRowOcrConf < 75;
    if (isUncertainOcr) {
      needsManualReview = true;
      reviewReason = reviewReason || `Low OCR confidence (${avgRowOcrConf}%) — verify fields manually`;
    }

    const validationErrors: string[] = [];
    const dateValid = Boolean(parseDateToken(rec.parsedDate));
    if (!dateValid) validationErrors.push('Invalid transaction date');
    if (!isNonTransactionRole(rowRole)) {
      if (!Number.isFinite(debit) || !Number.isFinite(credit) || debit < 0 || credit < 0) {
        validationErrors.push('Invalid transaction amount');
      }
      if (debit === 0 && credit === 0) validationErrors.push('Amount is zero');
      if (debit > 0 && credit > 0) validationErrors.push('Both debit and credit populated');
    }

    // Per-field extraction confidence (Date, Description, Debit, Credit, Balance)
    const fcReasons: ExtractionFieldConfidence['reasons'] = {};
    const dateConf: FieldConfidenceLevel = !dateValid
      ? 'low'
      : isUncertainOcr
        ? 'low'
        : avgRowOcrConf !== undefined && avgRowOcrConf < 85
          ? 'medium'
          : 'high';
    if (dateConf === 'low') fcReasons.date = dateValid ? `Low OCR confidence (${avgRowOcrConf}%)` : 'Invalid date';

    const descConf: FieldConfidenceLevel =
      !originalNarration || finalNarration === 'Bank Transaction'
        ? 'low'
        : isUncertainOcr
          ? 'low'
          : 'high';
    if (descConf === 'low') {
      fcReasons.description =
        !originalNarration || finalNarration === 'Bank Transaction'
          ? 'No narration text extracted for this row'
          : `Low OCR confidence (${avgRowOcrConf}%)`;
    }

    let debitConf: FieldConfidenceLevel = 'high';
    let creditConf: FieldConfidenceLevel = 'high';
    if (!isNonTransactionRole(rowRole)) {
      if (validationErrors.some((e) => e.includes('amount') || e.includes('zero') || e.includes('Both'))) {
        debitConf = 'low';
        creditConf = 'low';
        fcReasons.debit = 'Amount validation failed';
        fcReasons.credit = 'Amount validation failed';
      } else if (isUncertainOcr) {
        debitConf = 'low';
        creditConf = 'low';
        fcReasons.debit = `Low OCR confidence (${avgRowOcrConf}%)`;
        fcReasons.credit = `Low OCR confidence (${avgRowOcrConf}%)`;
      } else if (dirState.source === 'default_fallback') {
        debitConf = 'low';
        creditConf = 'low';
        fcReasons.debit = 'Debit/Credit direction could not be confirmed by column position, sign, balance math, or narration';
        fcReasons.credit = 'Debit/Credit direction could not be confirmed by column position, sign, balance math, or narration';
        needsManualReview = true;
        reviewReason =
          reviewReason ||
          'Uncertain Debit/Credit direction — no column position, Dr/Cr sign, or balance transition confirmed it';
      } else if (dirState.source === 'explicit_narration') {
        debitConf = 'medium';
        creditConf = 'medium';
        fcReasons.debit = 'Direction inferred from narration keyword';
        fcReasons.credit = 'Direction inferred from narration keyword';
      } else {
        const verifiedNote =
          dirState.source === 'balance_math'
            ? 'Verified by running balance transition'
            : dirState.source === 'column_geometry'
              ? 'Matched PDF column X-position'
              : dirState.source === 'explicit_sign'
                ? 'Explicit Dr/Cr or +/- sign'
                : 'Signed currency format (-₹ debit / ₹ credit)';
        fcReasons.debit = verifiedNote;
        fcReasons.credit = verifiedNote;
      }
    }

    const fieldConfidence: ExtractionFieldConfidence = {
      date: dateConf,
      description: descConf,
      debit: debitConf,
      credit: creditConf,
      balance: balance !== undefined ? 'medium' : 'missing',
      reasons: fcReasons,
    };

    const fieldBoxes: PdfRowFieldBoxes = {
      date: rec.dateBox,
      narration: rec.narrationBoxes.length > 0 ? rec.narrationBoxes : undefined,
      reference: rec.refBox,
      debit: debitBox,
      credit: creditBox,
      balance: balanceBox,
    };

    const baseSig = `${rec.parsedDate}|${debit.toFixed(2)}|${credit.toFixed(2)}|${
      resolvedRef || finalNarration.toLowerCase()
    }|${balance !== undefined ? balance.toFixed(2) : ''}`;
    const occ = (occurrenceCounts.get(baseSig) || 0) + 1;
    occurrenceCounts.set(baseSig, occ);

    const dedupeHash = computeDedupeHash({
      accountId,
      date: rec.parsedDate,
      debit,
      credit,
      originalNarration: finalNarration,
      referenceNo: resolvedRef,
      balance,
      occurrenceIndex: occ,
    });

    const isDuplicate = existingHashes.has(dedupeHash);

    const lastAmtTok =
      rec.amountTokens.length >= 2 ? rec.amountTokens[rec.amountTokens.length - 1] : undefined;
    const txAmtTok =
      rec.amountTokens.length >= 2 ? rec.amountTokens[rec.amountTokens.length - 2] : rec.amountTokens[0];
    const columnPositions: PdfColumnPositions = {
      dateX: geom.dateX !== undefined ? Math.round(geom.dateX) : undefined,
      descX: geom.narrationX !== undefined ? Math.round(geom.narrationX) : undefined,
      refX: geom.refX !== undefined ? Math.round(geom.refX) : undefined,
      debitX:
        debit > 0 && txAmtTok?.xCenter !== undefined
          ? Math.round(txAmtTok.xCenter)
          : geom.debitX !== undefined
            ? Math.round(geom.debitX)
            : undefined,
      creditX:
        credit > 0 && txAmtTok?.xCenter !== undefined
          ? Math.round(txAmtTok.xCenter)
          : geom.creditX !== undefined
            ? Math.round(geom.creditX)
            : undefined,
      amountX:
        txAmtTok?.xCenter !== undefined
          ? Math.round(txAmtTok.xCenter)
          : geom.amountX !== undefined
            ? Math.round(geom.amountX)
            : undefined,
      balanceX:
        lastAmtTok?.xCenter !== undefined
          ? Math.round(lastAmtTok.xCenter)
          : geom.balanceX !== undefined
            ? Math.round(geom.balanceX)
            : undefined,
    };

    const extractionConfidence =
      avgRowOcrConf !== undefined
        ? avgRowOcrConf
        : validationErrors.length > 0
          ? 35
          : needsManualReview
            ? 58
            : geom.amountMode !== 'unknown'
              ? 92
              : 82;

    const strategyLabel = forceBankStrategy ? `${strategy.name} (Manual Override)` : strategy.name;

    previews.push({
      tempId: generateId('pdfrow'),
      date: rec.parsedDate,
      valueDate: rec.valueDate,
      originalNarration: finalNarration,
      description: parsed.description,
      beneficiary: isNonTransactionRole(rowRole)
        ? rowRole === 'opening_balance'
          ? 'Opening Balance (Excluded)'
          : rowRole === 'closing_balance'
            ? 'Closing Balance (Excluded)'
            : 'Carried Forward (Excluded)'
        : parsed.beneficiary,
      upiId: parsed.upiId,
      referenceNo: resolvedRef,
      debit,
      credit,
      balance,
      transactionType: parsed.transactionType,
      dedupeHash,
      isDuplicate,
      // Do not auto-select non-transaction markers, low-confidence OCR, or uncertain rows
      selected:
        !isDuplicate &&
        validationErrors.length === 0 &&
        !isUncertainOcr &&
        !isNonTransactionRole(rowRole) &&
        !needsManualReview,
      validationErrors,
      categoryConfidence: 'uncategorized',
      pageNum: rec.pageNum,
      rawRowText: rec.rawLines.join(' '),
      ocrConfidence: avgRowOcrConf,
      isUncertainOcr,
      rowRole,
      needsManualReview,
      reviewReason,
      extractionConfidence,
      fieldConfidence,
      fieldBoxes,
      parserStrategy: strategyLabel,
      columnPositions,
    });
  }

  const reconciled = reconcilePreviewRows({
    rows: previews,
    printedOpeningBalance: openingBalance,
    printedClosingBalance,
    chronologicalOrder,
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
  const uncertainOcrCount = reconciledRows.filter((r) => r.isUncertainOcr).length;
  if (uncertainOcrCount > 0) {
    parsingErrors.push(
      `${uncertainOcrCount} OCR-extracted row${uncertainOcrCount === 1 ? '' : 's'} had low confidence (<75%) and were deselected for manual verification.`
    );
  }
  if (balanceReconciliation.status === 'mismatch' && balanceReconciliation.discrepancy !== undefined) {
    parsingErrors.push(
      `Balance reconciliation mismatch of ₹${Math.abs(balanceReconciliation.discrepancy).toFixed(2)} (${balanceReconciliation.rowLevelMismatches} row transition mismatch${balanceReconciliation.rowLevelMismatches === 1 ? '' : 'es'}). Check for missing rows or inverted Dr/Cr.`
    );
  }

  const uncertainRowCount = reconciledRows.filter(
    (r) =>
      !isNonTransactionRole(r.rowRole) &&
      (r.needsManualReview || r.isUncertainOcr || r.reconciliation?.status === 'mismatch')
  ).length;
  const activeForConf = reconciledRows.filter((r) => !isNonTransactionRole(r.rowRole));
  const parsingConfidence =
    activeForConf.length > 0
      ? Math.round(
          activeForConf.reduce((sum, r) => sum + (r.extractionConfidence ?? 80), 0) /
            activeForConf.length
        )
      : 0;

  const statementFormat =
    primary.amountMode === 'separate'
      ? primary.balanceX !== undefined
        ? 'Separate Debit / Credit + Running Balance'
        : 'Separate Debit / Credit (No Balance Column)'
      : primary.amountMode === 'combined'
        ? primary.typeX !== undefined
          ? 'Combined Amount + Dr/Cr Indicator + Balance'
          : 'Combined Signed Amount + Balance'
        : strategy.signedCurrencyAmountMode
          ? 'Signed ₹ Amount + Running Balance'
          : 'Unstructured / Generic Layout';

  if (
    strategy.bankCode === 'GENERIC' &&
    primary.headerLineIndices.length === 0 &&
    (unrecognizedRows.length > 0 ||
      balanceReconciliation.status === 'mismatch' ||
      uncertainRowCount > 0)
  ) {
    parsingErrors.push(
      'Unknown PDF table header layout — open Visual PDF Debugger or Manual Column Mapping to verify column boundaries.'
    );
  }

  // Strictly consistent diagnostic counters:
  // totalRowsDetected === successfullyParsed + unrecognizedRows.length
  // successfullyParsed === validCount + invalidCount (plus any non-transaction marker rows)
  const diagnostics: ExtractionDiagnostics = {
    fileType: 'pdf',
    detectedBank: strategy.bankCode,
    strategyUsed: forceBankStrategy ? `${strategy.name} (Manual Override)` : strategy.name,
    statementFormat,
    bankDetectionConfidence: bankDetection.confidence,
    bankDetectionReason: bankDetection.reason,
    strategyMismatchWarning: bankDetection.mismatchWarning,
    extractionMethod,
    totalPages,
    pagesProcessed,
    rawLinesExtracted: lines.length,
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
    ocrPagesProcessed,
    ocrAverageConfidence,
    ocrStatus:
      extractionMethod === 'ocr' || extractionMethod === 'hybrid_ocr' ? 'succeeded' : 'not_needed',
    parsingErrors,
    unrecognizedRows,
    balanceReconciliation,
  };

  const visualColumns = detectPdfVisualColumns(lines, primary);
  const perPageGeometry = Array.from(byPage.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([pageNum, geometry]) => ({ pageNum, geometry }));

  return {
    rows: reconciledRows,
    detectedColumns: {
      debitX: primary.debitX,
      creditX: primary.creditX,
      amountX: primary.amountX,
      balanceX: primary.balanceX,
    },
    openingBalance: reconciled.effectiveOpeningBalance,
    closingBalance: balanceReconciliation.closingBalance,
    diagnostics,
    positionedLines: lines,
    visualColumns,
    perPageGeometry,
  };
}

export interface OcrFallbackEvaluationResult {
  status: 'succeeded' | 'blank_output' | 'failed';
  parsed: PdfParseDetailedResult;
  warning: string;
  preservedDigitalDiagnostics: boolean;
}

/**
 * Pure, deterministic OCR fallback evaluator used by browser OCR and automated regression tests.
 * Rules:
 * 1. Never treat blank OCR output as a valid empty statement.
 * 2. If OCR fails or produces blank output on a hybrid PDF, preserve the original digital-text
 *    rows and diagnostics while attaching clear error context and recovery guidance.
 * 3. When OCR succeeds, combine digital-text pages + OCR pages cleanly without overwriting digital pages.
 */
export function evaluateOcrFallbackResult(params: {
  digitalBaseline?: PdfParseDetailedResult;
  digitalLines: PdfPositionedLine[];
  ocrLines: PdfPositionedLine[];
  ocrPagesProcessed: number;
  ocrAverageConfidence?: number;
  ocrError?: string;
  totalPages: number;
  accountId: string;
  existingHashes: Set<string>;
  bankHint?: BankCode;
  forceBankStrategy?: boolean;
}): OcrFallbackEvaluationResult {
  const {
    digitalBaseline,
    digitalLines,
    ocrLines,
    ocrPagesProcessed,
    ocrAverageConfidence,
    ocrError,
    totalPages,
    accountId,
    existingHashes,
    bankHint,
    forceBankStrategy,
  } = params;

  const usableOcrLines = ocrLines.filter((l) => isUsableOcrLine(normalizeOcrLineText(l.text), l.ocrConfidence));

  const buildPreservedFailure = (
    status: 'blank_output' | 'failed',
    errorMessage: string,
    recoveryWarning: string
  ): OcrFallbackEvaluationResult => {
    if (digitalBaseline) {
      const preservedDiag: ExtractionDiagnostics = {
        ...digitalBaseline.diagnostics,
        ocrPagesProcessed,
        ocrAverageConfidence,
        ocrStatus: status,
        ocrFallbackError: errorMessage,
        parsingErrors: [
          ...digitalBaseline.diagnostics.parsingErrors,
          recoveryWarning,
        ],
      };
      return {
        status,
        parsed: {
          ...digitalBaseline,
          diagnostics: preservedDiag,
        },
        warning: recoveryWarning,
        preservedDigitalDiagnostics: true,
      };
    }

    const emptyParsed = parsePdfStatementWithStrategies({
      lines: digitalLines,
      accountId,
      existingHashes,
      bankHint,
      forceBankStrategy,
      pageCount: totalPages,
      pagesProcessed: totalPages,
      extractionMethod: digitalLines.length > 0 ? 'hybrid_ocr' : 'ocr',
      ocrPagesProcessed,
      ocrAverageConfidence,
    });
    emptyParsed.diagnostics.ocrStatus = status;
    emptyParsed.diagnostics.ocrFallbackError = errorMessage;
    emptyParsed.diagnostics.parsingErrors = [
      ...emptyParsed.diagnostics.parsingErrors.filter(
        (e) => e !== 'No valid transaction rows could be extracted from this PDF statement.'
      ),
      recoveryWarning,
    ];
    return {
      status,
      parsed: emptyParsed,
      warning: recoveryWarning,
      preservedDigitalDiagnostics: digitalLines.length > 0,
    };
  };

  if (ocrError) {
    const recoveryWarning =
      digitalBaseline && digitalBaseline.rows.length > 0
        ? `Local OCR failed (${ocrError}). Preserved ${digitalBaseline.rows.length} digitally extracted row${
            digitalBaseline.rows.length === 1 ? '' : 's'
          } and original diagnostics. Recovery: retry OCR, export CSV/Excel from your bank portal, or inspect in Visual PDF Debugger.`
        : `Local OCR failed (${ocrError}). Original PDF extraction diagnostics were preserved. Recovery: retry OCR, download a digital PDF/CSV/Excel statement from your bank portal, or open Visual PDF Debugger.`;
    return buildPreservedFailure('failed', ocrError, recoveryWarning);
  }

  if (usableOcrLines.length === 0) {
    const blankReason = `Local OCR returned blank/unreadable text across ${ocrPagesProcessed || totalPages} scanned page${
      (ocrPagesProcessed || totalPages) === 1 ? '' : 's'
    } — blank OCR output is never treated as a valid empty statement.`;
    const recoveryWarning =
      digitalBaseline && digitalBaseline.rows.length > 0
        ? `${blankReason} Preserved ${digitalBaseline.rows.length} digitally extracted row${
            digitalBaseline.rows.length === 1 ? '' : 's'
          } and original diagnostics. Recovery: export CSV/Excel or upload a higher-resolution statement.`
        : `${blankReason} Recovery: download the digital statement (PDF, CSV, or Excel) from netbanking/mobile app, or rescan at >=300 DPI.`;
    return buildPreservedFailure('blank_output', blankReason, recoveryWarning);
  }

  const combinedLines = [...digitalLines, ...usableOcrLines].sort(
    (a, b) => a.pageNum - b.pageNum || b.y - a.y
  );
  const extractionMethod: 'hybrid_ocr' | 'ocr' = digitalLines.length > 0 ? 'hybrid_ocr' : 'ocr';

  const parsed = parsePdfStatementWithStrategies({
    lines: combinedLines,
    accountId,
    existingHashes,
    bankHint,
    forceBankStrategy,
    pageCount: totalPages,
    pagesProcessed: totalPages,
    extractionMethod,
    ocrPagesProcessed,
    ocrAverageConfidence,
  });
  parsed.diagnostics.ocrStatus = 'succeeded';

  const warning =
    parsed.rows.length > 0
      ? `Local ${extractionMethod === 'hybrid_ocr' ? 'Hybrid OCR' : 'OCR'} extracted ${
          parsed.rows.length
        } row${parsed.rows.length === 1 ? '' : 's'} across ${ocrPagesProcessed} scanned page${
          ocrPagesProcessed === 1 ? '' : 's'
        }${ocrAverageConfidence !== undefined ? ` (avg confidence ${ocrAverageConfidence}%)` : ''}. Please verify flagged rows before importing.`
      : `Local OCR read ${usableOcrLines.length} text line${
          usableOcrLines.length === 1 ? '' : 's'
        }, but no structured transaction rows matched. Open Visual PDF Debugger, Raw Text Debug, or upload CSV/Excel instead.`;

  return {
    status: 'succeeded',
    parsed,
    warning,
    preservedDigitalDiagnostics: digitalLines.length > 0,
  };
}
