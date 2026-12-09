import type {
  BalanceReconciliation,
  ExtractionDiagnostics,
  ExtractionFieldConfidence,
  FieldConfidenceLevel,
  ParsedRowPreview,
  ParsedRowRole,
  PdfColumnPositions,
  PdfColumnRange,
  PdfFieldBoundingBox,
  PdfParserConfig,
  PdfRowFieldBoxes,
  PdfVisualColumnCluster,
  RowReconciliationResult,
  SkippedRowCategory,
  SkippedRowDetail,
  UnrecognizedRow,
} from '../../types/finance';
import { computeDedupeHash, parseNarration } from './narrationParser';
import { generateId } from '../utils';
import type { PdfColumnGeometry, PdfPositionedItem, PdfPositionedLine } from './pdfStrategies';

function round2(n: number): number {
  return Math.round(n * 100) / 100;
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

export function parseManualDateToken(rawInput: string): string | null {
  const raw = rawInput
    .trim()
    .replace(/[’‘`]/g, "'")
    .replace(/^['"]+|['"]+$/g, '')
    .trim();
  if (!raw) return null;

  let m = raw.match(/(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (m) return formatYmd(Number(m[1]), Number(m[2]), Number(m[3]));

  m = raw.match(/(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})/);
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

  m = raw.match(/(\d{1,2})[\s,/-]*([A-Za-z]{3,9}),?[\s/'-]*(\d{2,4})/i);
  if (m) {
    const d = Number(m[1]);
    const mo = MONTHS_MAP[m[2].toLowerCase()];
    let y = Number(m[3]);
    if (y < 100) y += y >= 70 ? 1900 : 2000;
    if (mo) return formatYmd(y, mo, d);
  }

  m = raw.match(/([A-Za-z]{3,9})[\s-]+(\d{1,2}),?[\s'-]+(\d{2,4})/i);
  if (m) {
    const mo = MONTHS_MAP[m[1].toLowerCase()];
    const d = Number(m[2]);
    let y = Number(m[3]);
    if (y < 100) y += y >= 70 ? 1900 : 2000;
    if (mo) return formatYmd(y, mo, d);
  }

  return null;
}

function parseCellAmount(raw: string): {
  val: number;
  hasNumber: boolean;
  isCr: boolean;
  isDr: boolean;
  isNegative: boolean;
  isPositive: boolean;
} {
  const t = raw.trim().replace(/[−–—]/g, '-');
  if (!t || /^[-]+$/.test(t) || /^(nil|na|n\/a)$/i.test(t)) {
    return { val: 0, hasNumber: false, isCr: false, isDr: false, isNegative: false, isPositive: false };
  }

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

  const cleaned = t
    .replace(/(?:^|\b)(?:INR\.?|RS\.?|USD)\s*/gi, '')
    .replace(/[₹$,\s()]/g, '')
    .replace(/^(?:CR\.?|DR\.?)/i, '')
    .replace(/(?:CR\.?|DR\.?)$/i, '')
    .replace(/^[+-]/, '')
    .replace(/[+-]$/, '')
    .trim();

  if (!cleaned || !/^\d+(?:\.\d{1,2})?$/.test(cleaned)) {
    // Try extracting the last numeric token from cell if mixed text
    const m = t.match(/[+-]?\(?[₹$]?\s*[+-]?(?:\d{1,3}(?:,\d{2,3})+|\d+)(?:\.\d{1,2})?\)?/g);
    if (!m || m.length === 0) {
      return { val: 0, hasNumber: false, isCr, isDr, isNegative, isPositive };
    }
    const last = m[m.length - 1];
    const fallbackClean = last.replace(/[₹$,\s()+-]/g, '');
    const num = Number(fallbackClean);
    if (!Number.isFinite(num)) {
      return { val: 0, hasNumber: false, isCr, isDr, isNegative, isPositive };
    }
    return { val: round2(Math.abs(num)), hasNumber: true, isCr, isDr, isNegative, isPositive };
  }

  const num = Number(cleaned);
  if (!Number.isFinite(num)) {
    return { val: 0, hasNumber: false, isCr, isDr, isNegative, isPositive };
  }
  return { val: round2(Math.abs(num)), hasNumber: true, isCr, isDr, isNegative, isPositive };
}

export interface BalanceMarkerDetection {
  role: ParsedRowRole;
  isUncertain: boolean;
  reason?: string;
}

/**
 * Classifies whether a row narration represents an Opening Balance, Brought-Forward (B/F),
 * Carried-Forward (C/F), Closing Balance, or an ambiguous balance line that requires manual review.
 * Ensures opening/brought-forward/closing balance lines are NEVER treated as income or expenses.
 */
export function detectBalanceMarkerRole(narration: string): BalanceMarkerDetection {
  const clean = narration.replace(/\s+/g, ' ').trim();
  if (!clean) return { role: 'transaction', isUncertain: false };

  // Never misclassify real bank charges like "Minimum Balance Fee" or "AMB Charge"
  if (/\b(charge|charges|fee|fees|penalty|gst|fine|non[\s-]*maintenance|min(?:imum)?\s+bal(?:ance)?\s+(?:chg|charge|fee|pen))\b/i.test(clean)) {
    return { role: 'transaction', isUncertain: false };
  }

  // Clear Opening / Brought-Forward markers
  if (
    /^(?:to\s+|by\s+)?(?:opening\s+bal(?:ance)?|op\.?\s*bal(?:ance)?|bal(?:ance)?\s*b\/?f|bal(?:ance)?\s*b\/fwd|brought\s+forward|b\/f\b|b\/fwd\b|bal(?:ance)?\s+brought\s+forward|balance\s+forward)\b/i.test(
      clean
    ) ||
    /\b(?:opening\s+balance|balance\s+b\/f|bal\s+b\/f|brought\s+forward|b\/fwd)\b/i.test(clean)
  ) {
    // If narration ALSO contains strong transaction mode markers (UPI/NEFT/IMPS/RTGS/POS/ATM),
    // treat as uncertain so the user reviews it manually instead of guessing.
    if (/\b(UPI|NEFT|IMPS|RTGS|POS|ATM|ATW|CHQ|CHEQUE)\b/i.test(clean)) {
      return {
        role: 'transaction',
        isUncertain: true,
        reason: 'Contains both balance/brought-forward keywords and payment mode markers — verify role manually',
      };
    }
    return {
      role: 'opening_balance',
      isUncertain: false,
      reason: 'Detected opening / brought-forward balance row (excluded from income & expenses)',
    };
  }

  // Clear Closing Balance markers
  if (
    /^(?:to\s+|by\s+)?(?:closing\s+bal(?:ance)?|cl\.?\s*bal(?:ance)?)\b/i.test(clean) ||
    /\b(?:closing\s+balance)\b/i.test(clean)
  ) {
    if (/\b(UPI|NEFT|IMPS|RTGS|POS|ATM|ATW|CHQ|CHEQUE)\b/i.test(clean)) {
      return {
        role: 'transaction',
        isUncertain: true,
        reason: 'Contains closing balance keywords alongside payment markers — verify manually',
      };
    }
    return {
      role: 'closing_balance',
      isUncertain: false,
      reason: 'Detected closing balance row (excluded from income & expenses)',
    };
  }

  // Clear Available / Ledger / MOD / Summary Balance rows (never ordinary transactions)
  if (
    /^(?:effective\s+)?(?:available|avail\.?|ledger|clear(?:ed)?|unclear(?:ed)?|mod|hold|lien|net|total)\s+(?:bal(?:ance)?|amt|amount)\b/i.test(
      clean
    ) ||
    /\b(?:available\s+balance|effective\s+available\s+balance|ledger\s+balance|mod\s+balance|uncleared\s+balance|average\s+quarterly\s+balance|statement\s+summary|summary\s+of\s+balances|transaction\s+total|grand\s+total|total\s+debits?|total\s+credits?|total\s+withdrawals?|total\s+deposits?)\b/i.test(
      clean
    )
  ) {
    if (/\b(UPI|NEFT|IMPS|RTGS|POS|ATM|ATW|CHQ|CHEQUE)\b/i.test(clean)) {
      return {
        role: 'transaction',
        isUncertain: true,
        reason: 'Contains available/summary balance wording alongside payment markers — verify manually',
      };
    }
    return {
      role: 'excluded_header_footer',
      isUncertain: false,
      reason: 'Detected available/summary balance figure (excluded from transactions)',
    };
  }

  // Clear Carried Forward / Page Total markers
  if (
    /^(?:to\s+|by\s+)?(?:bal(?:ance)?\s*c\/?f|bal(?:ance)?\s*c\/fwd|carried\s+forward|c\/f\b|c\/fwd\b|page\s+total|sub[\s-]*total|total\s+carried)\b/i.test(
      clean
    ) ||
    /\b(?:carried\s+forward|bal\s+c\/f|balance\s+c\/f|c\/fwd)\b/i.test(clean)
  ) {
    return {
      role: 'carried_forward',
      isUncertain: false,
      reason: 'Detected carried-forward / subtotal row (excluded from income & expenses)',
    };
  }

  // Ambiguous balance-related phrasing without payment mode -> send to manual review
  if (
    /^(?:balance|bal\.?|opening|closing|available|b\s*\/\s*f|c\s*\/\s*f|forward)\b/i.test(clean) &&
    !/\b(UPI|NEFT|IMPS|RTGS|POS|ATM|CHQ|CHEQUE|SALARY|TRANSFER)\b/i.test(clean)
  ) {
    return {
      role: 'transaction',
      isUncertain: true,
      reason: 'Possible balance/summary row — parser is uncertain; please verify before importing',
    };
  }

  return { role: 'transaction', isUncertain: false };
}

export function isNonTransactionRole(role?: ParsedRowRole): boolean {
  return (
    role === 'opening_balance' ||
    role === 'closing_balance' ||
    role === 'carried_forward' ||
    role === 'excluded_header_footer'
  );
}

/**
 * Pure row-by-row running balance reconciliation engine.
 * Validates: Previous Balance + Credit - Debit = Current Balance
 * Supports ascending & descending chronological order, opening-balance anchor rows,
 * excluded header/footer rows, and flags whether swapping Debit/Credit resolves a mismatch.
 */
export function reconcilePreviewRows(params: {
  rows: ParsedRowPreview[];
  printedOpeningBalance?: number;
  printedClosingBalance?: number;
  chronologicalOrder?: 'ascending' | 'descending' | 'unknown';
}): {
  rows: ParsedRowPreview[];
  summary: BalanceReconciliation;
  effectiveOpeningBalance?: number;
} {
  const { rows, printedOpeningBalance, printedClosingBalance } = params;

  // Check if any row is explicitly marked as opening_balance
  const openingMarkerRow = rows.find((r) => r.rowRole === 'opening_balance');
  const markerOpeningVal =
    openingMarkerRow !== undefined
      ? openingMarkerRow.balance !== undefined
        ? openingMarkerRow.balance
        : openingMarkerRow.credit > 0
          ? openingMarkerRow.credit
          : openingMarkerRow.debit > 0
            ? openingMarkerRow.debit
            : undefined
      : undefined;

  // Active transaction rows (exclude header/footer, opening/closing/carried-forward markers, and invalid-date/amount rows)
  const activeIndices: number[] = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (isNonTransactionRole(r.rowRole)) continue;
    if (r.validationErrors.length > 0) continue;
    activeIndices.push(i);
  }

  // Detect chronological order from active rows if not provided
  let detectedOrder: 'ascending' | 'descending' | 'unknown' =
    params.chronologicalOrder && params.chronologicalOrder !== 'unknown'
      ? params.chronologicalOrder
      : 'ascending';

  if ((!params.chronologicalOrder || params.chronologicalOrder === 'unknown') && activeIndices.length >= 2) {
    let ascDates = 0;
    let descDates = 0;
    let forwardBal = 0;
    let reverseBal = 0;

    for (let k = 1; k < activeIndices.length; k++) {
      const prev = rows[activeIndices[k - 1]];
      const curr = rows[activeIndices[k]];
      if (prev.date && curr.date && prev.date !== curr.date) {
        if (curr.date > prev.date) ascDates++;
        else descDates++;
      }
      if (prev.balance !== undefined && curr.balance !== undefined) {
        const currAmt = curr.credit > 0 ? curr.credit : curr.debit;
        const prevAmt = prev.credit > 0 ? prev.credit : prev.debit;
        if (
          currAmt > 0 &&
          (Math.abs(prev.balance + currAmt - curr.balance) <= 0.05 ||
            Math.abs(prev.balance - currAmt - curr.balance) <= 0.05)
        ) {
          forwardBal++;
        }
        if (
          prevAmt > 0 &&
          (Math.abs(curr.balance + prevAmt - prev.balance) <= 0.05 ||
            Math.abs(curr.balance - prevAmt - prev.balance) <= 0.05)
        ) {
          reverseBal++;
        }
      }
    }

    if (descDates > ascDates) detectedOrder = 'descending';
    else if (ascDates > descDates) detectedOrder = 'ascending';
    else if (reverseBal > forwardBal) detectedOrder = 'descending';
    else detectedOrder = 'ascending';
  }

  const orderedActiveIndices =
    detectedOrder === 'descending' ? [...activeIndices].reverse() : [...activeIndices];

  let openingBalance: number | undefined =
    markerOpeningVal !== undefined ? markerOpeningVal : printedOpeningBalance;
  let openingBalanceSource: 'printed' | 'inferred' | 'row_marked' | undefined =
    markerOpeningVal !== undefined
      ? 'row_marked'
      : printedOpeningBalance !== undefined
        ? 'printed'
        : undefined;

  if (openingBalance === undefined && orderedActiveIndices.length > 0) {
    const first = rows[orderedActiveIndices[0]];
    if (first.balance !== undefined) {
      openingBalance = round2(first.balance - first.credit + first.debit);
      openingBalanceSource = 'inferred';
    }
  }

  let totalDebits = 0;
  let totalCredits = 0;
  let rowLevelMismatches = 0;
  const rowReconciliations = new Map<number, RowReconciliationResult>();

  // Mark opening anchor row
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].rowRole === 'opening_balance') {
      rowReconciliations.set(i, {
        status: 'opening_anchor',
        actualBalance: rows[i].balance ?? markerOpeningVal,
      });
    } else if (isNonTransactionRole(rows[i].rowRole)) {
      rowReconciliations.set(i, { status: 'unavailable' });
    }
  }

  let runningPrevBalance: number | undefined = openingBalance;
  let hasPriorAnchor =
    openingBalanceSource === 'printed' || openingBalanceSource === 'row_marked';

  for (let k = 0; k < orderedActiveIndices.length; k++) {
    const idx = orderedActiveIndices[k];
    const curr = rows[idx];
    totalDebits += curr.debit;
    totalCredits += curr.credit;

    if (curr.balance === undefined) {
      rowReconciliations.set(idx, { status: 'unavailable' });
      runningPrevBalance = undefined;
      hasPriorAnchor = false;
      continue;
    }

    // For the very first row, if opening balance was purely inferred from this row itself,
    // treat it as the starting anchor (don't falsely claim it was independently verified unless printed/row_marked)
    if (k === 0 && !hasPriorAnchor) {
      rowReconciliations.set(idx, {
        status: 'opening_anchor',
        previousBalance: runningPrevBalance,
        expectedBalance: curr.balance,
        actualBalance: curr.balance,
        delta: 0,
      });
      runningPrevBalance = curr.balance;
      hasPriorAnchor = true;
      continue;
    }

    if (runningPrevBalance !== undefined) {
      const expected = round2(runningPrevBalance + curr.credit - curr.debit);
      const delta = round2(curr.balance - expected);
      if (Math.abs(delta) <= 0.05) {
        rowReconciliations.set(idx, {
          status: 'matched',
          previousBalance: runningPrevBalance,
          expectedBalance: expected,
          actualBalance: curr.balance,
          delta: 0,
          swapFixesBalance: false,
        });
      } else {
        rowLevelMismatches++;
        const swappedExpected = round2(runningPrevBalance + curr.debit - curr.credit);
        const swapFixesBalance =
          curr.debit !== curr.credit && Math.abs(curr.balance - swappedExpected) <= 0.05;
        rowReconciliations.set(idx, {
          status: 'mismatch',
          previousBalance: runningPrevBalance,
          expectedBalance: expected,
          actualBalance: curr.balance,
          delta,
          swapFixesBalance,
        });
      }
      runningPrevBalance = curr.balance;
    } else {
      rowReconciliations.set(idx, {
        status: 'unavailable',
        actualBalance: curr.balance,
      });
      runningPrevBalance = curr.balance;
    }
  }

  totalDebits = round2(totalDebits);
  totalCredits = round2(totalCredits);

  let closingBalance: number | undefined = printedClosingBalance;
  let closingBalanceSource: 'printed' | 'last_row' | undefined =
    printedClosingBalance !== undefined ? 'printed' : undefined;

  if (closingBalance === undefined && orderedActiveIndices.length > 0) {
    for (let k = orderedActiveIndices.length - 1; k >= 0; k--) {
      const b = rows[orderedActiveIndices[k]].balance;
      if (b !== undefined) {
        closingBalance = b;
        closingBalanceSource = 'last_row';
        break;
      }
    }
  }

  const hasIndependentCheck =
    openingBalance !== undefined &&
    closingBalance !== undefined &&
    (orderedActiveIndices.length >= 2 ||
      openingBalanceSource === 'printed' ||
      openingBalanceSource === 'row_marked' ||
      closingBalanceSource === 'printed');

  let summary: BalanceReconciliation;
  if (!hasIndependentCheck || openingBalance === undefined || closingBalance === undefined) {
    summary = {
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
  } else {
    const expectedClosingBalance = round2(openingBalance + totalCredits - totalDebits);
    const discrepancy = round2(closingBalance - expectedClosingBalance);
    const status: BalanceReconciliation['status'] =
      Math.abs(discrepancy) <= 0.05 && rowLevelMismatches === 0 ? 'matched' : 'mismatch';
    summary = {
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

  const enrichedRows = rows.map((row, idx) => {
    const rec = rowReconciliations.get(idx) ?? { status: 'unavailable' as const };
    const nonTx = isNonTransactionRole(row.rowRole);

    const existingFc: ExtractionFieldConfidence = row.fieldConfidence
      ? {
          ...row.fieldConfidence,
          reasons: { ...(row.fieldConfidence.reasons || {}) },
        }
      : {
          date: row.date ? 'high' : 'low',
          description:
            row.originalNarration && row.originalNarration !== 'Bank Transaction' ? 'high' : 'low',
          debit: row.debit > 0 || row.credit > 0 ? 'high' : 'low',
          credit: row.debit > 0 || row.credit > 0 ? 'high' : 'low',
          balance: row.balance !== undefined ? 'medium' : 'missing',
          reasons: {},
        };

    // Adjust extractionConfidence & per-field balance confidence honestly
    let nextConf = row.extractionConfidence;
    let nextNeedsReview = row.needsManualReview ?? false;
    let nextReviewReason = row.reviewReason;
    let nextSelected = row.selected;

    if (!nonTx && rec.status === 'mismatch') {
      if (nextConf !== undefined) nextConf = Math.min(nextConf, 45);
      existingFc.balance = 'low';
      const mismatchReason = `Balance mismatch: expected ₹${(rec.expectedBalance ?? 0).toFixed(2)}, found ₹${(rec.actualBalance ?? 0).toFixed(2)} (Δ ₹${Math.abs(rec.delta ?? 0).toFixed(2)})${rec.swapFixesBalance ? ' — flipping Dr/Cr fixes this' : ''}`;
      existingFc.reasons = {
        ...existingFc.reasons,
        balance: mismatchReason,
      };
      nextNeedsReview = true;
      nextReviewReason =
        nextReviewReason && !nextReviewReason.startsWith('Balance mismatch:')
          ? nextReviewReason
          : mismatchReason;
      // Never auto-select balance-mismatched rows unless the user explicitly confirmed them
      if (!row.userConfirmed) {
        nextSelected = false;
      }
    } else if (rec.status === 'matched') {
      if (nextConf !== undefined && !row.isUncertainOcr) {
        nextConf = Math.max(nextConf, 92);
      }
      existingFc.balance = 'high';
      existingFc.reasons = {
        ...existingFc.reasons,
        balance: 'Verified by Previous Balance + Credit - Debit = Current Balance',
      };
      // If debit/credit was previously low/medium only because of ambiguity, math confirmation upgrades it
      if (existingFc.debit === 'medium') existingFc.debit = 'high';
      if (existingFc.credit === 'medium') existingFc.credit = 'high';

      if (nextReviewReason && nextReviewReason.startsWith('Balance mismatch:')) {
        const hasOtherLowField =
          existingFc.date === 'low' ||
          existingFc.debit === 'low' ||
          existingFc.credit === 'low';
        if (!hasOtherLowField && !row.isUncertainOcr) {
          nextNeedsReview = false;
          nextReviewReason = undefined;
        }
      }
    } else if (rec.status === 'opening_anchor') {
      existingFc.balance = 'high';
      existingFc.reasons = {
        ...existingFc.reasons,
        balance: 'Opening balance anchor for reconciliation',
      };
    } else {
      existingFc.balance = row.balance !== undefined ? 'medium' : 'missing';
      if (row.balance === undefined) {
        existingFc.reasons = {
          ...existingFc.reasons,
          balance: 'Running balance not present on this row',
        };
      }
    }

    return {
      ...row,
      reconciliation: rec,
      extractionConfidence: nextConf,
      fieldConfidence: existingFc,
      needsManualReview: nextNeedsReview,
      reviewReason: nextReviewReason,
      selected: nextSelected,
    };
  });

  return {
    rows: enrichedRows,
    summary,
    effectiveOpeningBalance: openingBalance,
  };
}

/**
 * Clusters positioned PDF text items horizontally into visual column bands
 * so users can inspect exact X-coordinate columns and map them manually without guessing.
 */
export function detectPdfVisualColumns(
  lines: PdfPositionedLine[],
  primaryGeometry?: PdfColumnGeometry
): PdfVisualColumnCluster[] {
  // Prefer lines with >= 3 items (table rows & headers) so page titles don't distort column bands
  const tableLines = lines.filter((l) => l.items && l.items.length >= 3);
  const sourceLines = tableLines.length >= 2 ? tableLines : lines.filter((l) => l.items && l.items.length > 0);
  if (sourceLines.length === 0) return [];

  // Collect all item left-x anchors & intervals
  interface RawCluster {
    xMin: number;
    xMax: number;
    centers: number[];
    samples: string[];
    headerGuess?: string;
    itemCount: number;
  }

  const allItems: Array<{ item: PdfPositionedItem; isLikelyHeader: boolean }> = [];
  const headerIdxSet = new Set(primaryGeometry?.headerLineIndices || []);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.items || line.items.length < (tableLines.length >= 2 ? 3 : 1)) continue;
    const isLikelyHeader =
      headerIdxSet.has(i) ||
      (/\b(date|narration|particulars|description|debit|credit|withdrawal|deposit|amount|balance)\b/i.test(
        line.text
      ) &&
        !parseManualDateToken(line.items[0]?.str || ''));
    for (const item of line.items) {
      const trimmed = item.str.trim();
      if (!trimmed) continue;
      allItems.push({ item, isLikelyHeader });
    }
  }

  if (allItems.length === 0) return [];

  // Sort items by left edge X and cluster items whose horizontal spans overlap or sit within 14pt
  const sorted = [...allItems].sort((a, b) => a.item.x - b.item.x);
  const clusters: RawCluster[] = [];

  for (const entry of sorted) {
    const { item, isLikelyHeader } = entry;
    const xLeft = Math.round(item.x);
    const xRight = Math.round(item.x + Math.max(8, item.width));
    const center = item.x + item.width / 2;

    // Find best matching existing cluster by X-start proximity or span overlap
    let bestCluster: RawCluster | null = null;
    let bestScore = Infinity;

    for (const c of clusters) {
      const overlap = Math.min(c.xMax, xRight) - Math.max(c.xMin, xLeft);
      const startDist = Math.abs(c.xMin - xLeft);
      const centerAvg = c.centers.reduce((s, v) => s + v, 0) / c.centers.length;
      const centerDist = Math.abs(centerAvg - center);

      // Avoid merging two distinct narrow numeric columns that sit right next to each other
      const withinBand = startDist <= 22 || (overlap > 6 && centerDist <= 34);
      if (withinBand) {
        const dist = Math.min(startDist, centerDist);
        if (dist < bestScore) {
          bestScore = dist;
          bestCluster = c;
        }
      }
    }

    if (!bestCluster) {
      clusters.push({
        xMin: xLeft,
        xMax: xRight,
        centers: [center],
        samples: isLikelyHeader ? [] : [item.str.trim()],
        headerGuess: isLikelyHeader ? item.str.trim() : undefined,
        itemCount: 1,
      });
    } else {
      bestCluster.xMin = Math.min(bestCluster.xMin, xLeft);
      bestCluster.xMax = Math.max(bestCluster.xMax, xRight);
      bestCluster.centers.push(center);
      bestCluster.itemCount++;
      if (isLikelyHeader && !bestCluster.headerGuess) {
        bestCluster.headerGuess = item.str.trim();
      } else if (
        !isLikelyHeader &&
        bestCluster.samples.length < 4 &&
        !bestCluster.samples.includes(item.str.trim())
      ) {
        bestCluster.samples.push(item.str.trim());
      }
    }
  }

  // Filter out 1-item noise bands if there are >= 4 real multi-row clusters
  const significant =
    clusters.filter((c) => c.itemCount >= 2).length >= 3
      ? clusters.filter((c) => c.itemCount >= 2)
      : clusters;

  significant.sort((a, b) => a.xMin - b.xMin);

  return significant.map((c, idx) => ({
    index: idx,
    xMin: Math.max(0, Math.floor(c.xMin) - 4),
    xMax: Math.ceil(c.xMax) + 4,
    xCenter: Math.round(c.centers.reduce((s, v) => s + v, 0) / c.centers.length),
    sampleValues: c.samples.slice(0, 4),
    headerGuess: c.headerGuess,
    itemCount: c.itemCount,
  }));
}

function itemMatchesRange(item: PdfPositionedItem, range?: PdfColumnRange): boolean {
  if (!range) return false;
  const center = item.x + item.width / 2;
  // Primary: item center sits within [xMin, xMax]; Secondary: item left edge sits inside with tolerance
  return (
    (center >= range.xMin - 2 && center <= range.xMax + 2) ||
    (item.x >= range.xMin - 2 && item.x <= range.xMax - 2)
  );
}

function extractTextInRange(
  items: PdfPositionedItem[],
  range?: PdfColumnRange,
  pageNum = 1,
  lineY = 0
): {
  text: string;
  xCenter?: number;
  box?: PdfFieldBoundingBox;
} {
  if (!range || items.length === 0) return { text: '' };
  const matched = items.filter((it) => itemMatchesRange(it, range));
  if (matched.length === 0) return { text: '' };
  const text = matched
    .map((m) => m.str.trim())
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  const avgX = Math.round(
    matched.reduce((sum, m) => sum + m.x + m.width / 2, 0) / matched.length
  );
  const minX = Math.min(...matched.map((m) => m.x));
  const maxX = Math.max(...matched.map((m) => m.x + Math.max(6, m.width)));
  const maxH = Math.max(...matched.map((m) => m.height || 10));
  return {
    text,
    xCenter: avgX,
    box: text
      ? {
          pageNum,
          x: round2(minX),
          y: round2(lineY),
          width: round2(Math.max(8, maxX - minX)),
          height: round2(maxH),
          text,
        }
      : undefined,
  };
}

function classifyDrCrText(raw: string): 'debit' | 'credit' | null {
  const u = raw.toUpperCase().replace(/[^A-Z]/g, '');
  if (!u) return null;
  if (u === 'CR' || u === 'C' || u === 'CREDIT' || u === 'DEP' || u === 'DEPOSIT') return 'credit';
  if (u === 'DR' || u === 'D' || u === 'DEBIT' || u === 'WDL' || u === 'WITHDRAWAL') return 'debit';
  return null;
}

function isGenericHeaderOrFooterLine(clean: string, customSkipPatterns?: string[]): boolean {
  if (!clean) return true;
  if (/^[\s*\-=_.,:;|/\\~]+$/.test(clean)) return true;
  if (
    /^(page\s*(no\.?\s*:?\s*)?\d+(\s*(of|\/)\s*\d+)?|continued\s+(on|from)\s+(next|previous)\s+page|statement\s+of\s+account|this\s+is\s+a\s+computer|end\s+of\s+statement|generated\s+on|printed\s+on)/i.test(
      clean
    )
  ) {
    return true;
  }
  if (customSkipPatterns && customSkipPatterns.length > 0) {
    const lower = clean.toLowerCase();
    for (const pat of customSkipPatterns) {
      const trimmed = pat.trim().toLowerCase();
      if (trimmed && lower.includes(trimmed)) return true;
    }
  }
  return false;
}

export interface ManualPdfParseResult {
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
 * Parses positioned PDF lines strictly according to a user-defined manual column mapping
 * configuration (Date, Description, Reference, Debit, Credit, Amount, Dr/Cr, Balance).
 * Supports multi-line continuation descriptions, opening/closing balance detection,
 * row-by-row balance reconciliation, and zero silent row drops.
 */
export function parsePdfWithManualConfig(params: {
  lines: PdfPositionedLine[];
  config: PdfParserConfig;
  accountId: string;
  existingHashes: Set<string>;
  pageCount?: number;
}): ManualPdfParseResult {
  const { lines, config, accountId, existingHashes } = params;
  const cols = config.columns;
  const distinctPages = new Set(lines.map((l) => l.pageNum));
  const totalPages =
    params.pageCount ?? (lines.length > 0 ? Math.max(...lines.map((l) => l.pageNum)) : 0);

  interface ManualRecord {
    pageNum: number;
    rowIndex: number;
    date: string;
    descParts: string[];
    refParts: string[];
    debitText: string;
    creditText: string;
    amountText: string;
    drCrText: string;
    balanceText: string;
    rawLines: string[];
    colPos: PdfColumnPositions;
    fieldBoxes: PdfRowFieldBoxes;
    amountBox?: PdfFieldBoundingBox;
    rowRole: ParsedRowRole;
    needsManualReview: boolean;
    reviewReason?: string;
  }

  const records: ManualRecord[] = [];
  const unrecognizedRows: UnrecognizedRow[] = [];
  const skippedRowDetails: SkippedRowDetail[] = [];
  const skippedReasonCounts: Record<string, number> = {};
  const parsingErrors: string[] = [];
  let skippedRows = 0;
  let printedOpeningBalance: number | undefined;
  let printedClosingBalance: number | undefined;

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

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const clean = line.text.replace(/\s+/g, ' ').trim();
    if (!clean) continue;

    if (isGenericHeaderOrFooterLine(clean, config.skipPatterns)) {
      recordSkipped(
        line.pageNum,
        i + 1,
        clean,
        'footer_metadata',
        'Statement header, footer, or custom skip pattern'
      );
      continue;
    }

    const items = line.items || [];
    const dateCell = extractTextInRange(items, cols.date, line.pageNum, line.y);
    const descCell = extractTextInRange(items, cols.description, line.pageNum, line.y);
    const refCell = extractTextInRange(items, cols.reference, line.pageNum, line.y);
    const debitCell = extractTextInRange(items, cols.debit, line.pageNum, line.y);
    const creditCell = extractTextInRange(items, cols.credit, line.pageNum, line.y);
    const amountCell = extractTextInRange(items, cols.amount, line.pageNum, line.y);
    const drCrCell = extractTextInRange(items, cols.drCr, line.pageNum, line.y);
    const balanceCell = extractTextInRange(items, cols.balance, line.pageNum, line.y);

    // Skip repeated table header row (contains column header text in mapped columns and no valid date)
    const parsedDate = parseManualDateToken(dateCell.text);
    const looksLikeHeaderRow =
      !parsedDate &&
      /\b(date|narration|particulars|description|debit|credit|withdrawal|deposit|amount|balance)\b/i.test(
        clean
      ) &&
      !parseCellAmount(debitCell.text).hasNumber &&
      !parseCellAmount(creditCell.text).hasNumber &&
      !parseCellAmount(amountCell.text).hasNumber &&
      !parseCellAmount(balanceCell.text).hasNumber;

    if (looksLikeHeaderRow) {
      recordSkipped(line.pageNum, i + 1, clean, 'header', 'Repeated table column header row');
      continue;
    }

    // Check if undated opening/closing/available balance summary line
    const markerCheck = detectBalanceMarkerRole(descCell.text || clean);
    if (!parsedDate && isNonTransactionRole(markerCheck.role)) {
      const balAmt =
        parseCellAmount(balanceCell.text).hasNumber
          ? parseCellAmount(balanceCell.text)
          : parseCellAmount(creditCell.text).hasNumber
            ? parseCellAmount(creditCell.text)
            : parseCellAmount(debitCell.text).hasNumber
              ? parseCellAmount(debitCell.text)
              : parseCellAmount(clean);

      if (balAmt.hasNumber) {
        const signed = balAmt.isDr || balAmt.isNegative ? -balAmt.val : balAmt.val;
        if (markerCheck.role === 'opening_balance' && printedOpeningBalance === undefined) {
          printedOpeningBalance = signed;
        } else if (markerCheck.role === 'closing_balance') {
          printedClosingBalance = signed;
        }
      }
      const skipCat: SkippedRowCategory =
        markerCheck.role === 'opening_balance'
          ? 'opening_balance'
          : markerCheck.role === 'closing_balance'
            ? 'closing_balance'
            : markerCheck.role === 'carried_forward'
              ? 'carried_forward'
              : 'available_balance';
      recordSkipped(
        line.pageNum,
        i + 1,
        clean,
        skipCat,
        markerCheck.reason || 'Non-transaction balance or summary row'
      );
      continue;
    }

    if (parsedDate) {
      records.push({
        pageNum: line.pageNum,
        rowIndex: i + 1,
        date: parsedDate,
        descParts: descCell.text ? [descCell.text] : [],
        refParts: refCell.text && !/^[-–—]+$/.test(refCell.text) ? [refCell.text] : [],
        debitText: debitCell.text,
        creditText: creditCell.text,
        amountText: amountCell.text,
        drCrText: drCrCell.text,
        balanceText: balanceCell.text,
        rawLines: [clean],
        colPos: {
          dateX: dateCell.xCenter,
          descX: descCell.xCenter,
          refX: refCell.xCenter,
          debitX: debitCell.xCenter,
          creditX: creditCell.xCenter,
          amountX: amountCell.xCenter,
          balanceX: balanceCell.xCenter,
        },
        fieldBoxes: {
          date: dateCell.box,
          narration: descCell.box ? [descCell.box] : [],
          reference: refCell.box && !/^[-–—]+$/.test(refCell.text) ? refCell.box : undefined,
          debit: debitCell.box,
          credit: creditCell.box,
          balance: balanceCell.box,
        },
        amountBox: amountCell.box,
        rowRole: markerCheck.role,
        needsManualReview: markerCheck.isUncertain,
        reviewReason: markerCheck.reason,
      });
      continue;
    }

    // Continuation line for multi-line description / reference / wrapped amounts
    const hasNumericValues =
      parseCellAmount(debitCell.text).hasNumber ||
      parseCellAmount(creditCell.text).hasNumber ||
      parseCellAmount(amountCell.text).hasNumber ||
      parseCellAmount(balanceCell.text).hasNumber;

    if (records.length > 0) {
      const current = records[records.length - 1];
      const currentHasAmount =
        parseCellAmount(current.debitText).hasNumber ||
        parseCellAmount(current.creditText).hasNumber ||
        parseCellAmount(current.amountText).hasNumber;

      if (!hasNumericValues && (descCell.text || refCell.text)) {
        if (descCell.text) {
          current.descParts.push(descCell.text);
          if (descCell.box) {
            current.fieldBoxes.narration = [...(current.fieldBoxes.narration || []), descCell.box];
          }
        }
        if (refCell.text && !/^[-–—]+$/.test(refCell.text)) {
          current.refParts.push(refCell.text);
          if (!current.fieldBoxes.reference && refCell.box) current.fieldBoxes.reference = refCell.box;
        }
        current.rawLines.push(clean);
        continue;
      }

      if (!currentHasAmount && hasNumericValues) {
        if (descCell.text) {
          current.descParts.push(descCell.text);
          if (descCell.box) {
            current.fieldBoxes.narration = [...(current.fieldBoxes.narration || []), descCell.box];
          }
        }
        if (refCell.text && !/^[-–—]+$/.test(refCell.text)) {
          current.refParts.push(refCell.text);
          if (!current.fieldBoxes.reference && refCell.box) current.fieldBoxes.reference = refCell.box;
        }
        if (debitCell.text && !current.debitText) {
          current.debitText = debitCell.text;
          current.colPos.debitX = debitCell.xCenter;
          current.fieldBoxes.debit = debitCell.box;
        }
        if (creditCell.text && !current.creditText) {
          current.creditText = creditCell.text;
          current.colPos.creditX = creditCell.xCenter;
          current.fieldBoxes.credit = creditCell.box;
        }
        if (amountCell.text && !current.amountText) {
          current.amountText = amountCell.text;
          current.colPos.amountX = amountCell.xCenter;
          current.amountBox = amountCell.box;
        }
        if (drCrCell.text && !current.drCrText) current.drCrText = drCrCell.text;
        if (balanceCell.text && !current.balanceText) {
          current.balanceText = balanceCell.text;
          current.colPos.balanceX = balanceCell.xCenter;
          current.fieldBoxes.balance = balanceCell.box;
        }
        current.rawLines.push(clean);
        continue;
      }
    }

    if (hasNumericValues) {
      unrecognizedRows.push({
        pageNum: line.pageNum,
        rowIndex: i + 1,
        rawText: clean,
        reason: 'Contains numeric values in mapped columns but no valid date in the mapped Date X-range',
      });
    } else {
      recordSkipped(
        line.pageNum,
        i + 1,
        clean,
        'footer_metadata',
        'Non-transaction metadata or unmapped text outside transaction rows'
      );
    }
  }

  const occurrenceCounts = new Map<string, number>();
  const rawPreviews: ParsedRowPreview[] = [];
  const strategyLabel = `Custom Config: ${config.name}`;

  for (const rec of records) {
    const originalNarration =
      rec.descParts.join(' ').replace(/\s+/g, ' ').trim() ||
      rec.refParts.join(' ').trim() ||
      'Bank Transaction';
    const parsedNarr = parseNarration(originalNarration);
    const explicitRef = rec.refParts.join(' ').trim();
    const referenceNo =
      explicitRef && !/^0+$/.test(explicitRef) ? explicitRef : parsedNarr.referenceNo;

    // Re-evaluate marker role with full stitched narration
    const roleEval = detectBalanceMarkerRole(originalNarration);
    const rowRole: ParsedRowRole =
      rec.rowRole !== 'transaction' ? rec.rowRole : roleEval.role;
    let needsManualReview = rec.needsManualReview || roleEval.isUncertain;
    let reviewReason = rec.reviewReason || roleEval.reason;

    const debitParsed = parseCellAmount(rec.debitText);
    const creditParsed = parseCellAmount(rec.creditText);
    const amountParsed = parseCellAmount(rec.amountText);
    const balParsed = parseCellAmount(rec.balanceText);

    let balance: number | undefined = balParsed.hasNumber
      ? balParsed.isDr || balParsed.isNegative
        ? -balParsed.val
        : balParsed.val
      : undefined;

    let debit = 0;
    let credit = 0;

    let debitConf: FieldConfidenceLevel = 'high';
    let creditConf: FieldConfidenceLevel = 'high';
    const fcReasons: ExtractionFieldConfidence['reasons'] = {};
    const finalFieldBoxes: PdfRowFieldBoxes = {
      ...rec.fieldBoxes,
      narration: rec.fieldBoxes.narration?.length ? rec.fieldBoxes.narration : undefined,
    };

    if (isNonTransactionRole(rowRole)) {
      // Never treat Opening/Closing/Carried-Forward Balance as income or expense!
      if (balance === undefined) {
        const fallbackBal = creditParsed.hasNumber
          ? creditParsed
          : debitParsed.hasNumber
            ? debitParsed
            : amountParsed;
        if (fallbackBal.hasNumber) {
          balance =
            fallbackBal.isDr || fallbackBal.isNegative ? -fallbackBal.val : fallbackBal.val;
        }
      }
      if (rowRole === 'opening_balance' && balance !== undefined && printedOpeningBalance === undefined) {
        printedOpeningBalance = balance;
      }
      if (rowRole === 'closing_balance' && balance !== undefined) {
        printedClosingBalance = balance;
      }
      debitConf = 'high';
      creditConf = 'high';
    } else if (cols.debit || cols.credit) {
      debit = debitParsed.hasNumber ? debitParsed.val : 0;
      credit = creditParsed.hasNumber ? creditParsed.val : 0;
      if (debit === 0 && credit === 0) {
        debitConf = 'low';
        creditConf = 'low';
        fcReasons.debit = 'No amount found in mapped Debit/Credit column';
        fcReasons.credit = 'No amount found in mapped Debit/Credit column';
      } else if (debit > 0 && credit > 0) {
        debitConf = 'low';
        creditConf = 'low';
        fcReasons.debit = 'Both Debit and Credit columns populated on same row';
        fcReasons.credit = 'Both Debit and Credit columns populated on same row';
      } else {
        fcReasons.debit = debit > 0 ? 'Extracted from mapped Debit column' : 'Empty mapped Debit column';
        fcReasons.credit = credit > 0 ? 'Extracted from mapped Credit column' : 'Empty mapped Credit column';
      }
    } else if (cols.amount && amountParsed.hasNumber) {
      const explicitDir = classifyDrCrText(rec.drCrText);
      if (explicitDir === 'credit' || amountParsed.isCr || amountParsed.isPositive) {
        credit = amountParsed.val;
        finalFieldBoxes.credit = rec.amountBox;
        fcReasons.credit = 'Confirmed by mapped Amount + Cr/+ indicator';
      } else if (explicitDir === 'debit' || amountParsed.isDr || amountParsed.isNegative) {
        debit = amountParsed.val;
        finalFieldBoxes.debit = rec.amountBox;
        fcReasons.debit = 'Confirmed by mapped Amount + Dr/- indicator';
      } else {
        // Uncertain direction when combined amount has neither sign nor Dr/Cr marker
        debit = amountParsed.val;
        finalFieldBoxes.debit = rec.amountBox;
        debitConf = 'low';
        creditConf = 'low';
        fcReasons.debit = 'Combined amount had no Dr/Cr indicator — direction uncertain';
        fcReasons.credit = 'Combined amount had no Dr/Cr indicator — direction uncertain';
        needsManualReview = true;
        reviewReason =
          reviewReason || 'Combined amount had no Dr/Cr indicator — verify Debit/Credit direction';
      }
    } else {
      debitConf = 'low';
      creditConf = 'low';
      fcReasons.debit = 'No amount extracted in mapped columns';
      fcReasons.credit = 'No amount extracted in mapped columns';
    }

    if (config.invertDebitCredit && !isNonTransactionRole(rowRole)) {
      const tmp = debit;
      debit = credit;
      credit = tmp;
      const tmpBox = finalFieldBoxes.debit;
      finalFieldBoxes.debit = finalFieldBoxes.credit;
      finalFieldBoxes.credit = tmpBox;
    }

    const validationErrors: string[] = [];
    const dateValid = Boolean(parseManualDateToken(rec.date));
    if (!dateValid) validationErrors.push('Invalid transaction date');
    if (!isNonTransactionRole(rowRole)) {
      if (debit === 0 && credit === 0) validationErrors.push('Amount is zero');
      if (debit > 0 && credit > 0) validationErrors.push('Both debit and credit populated');
    }

    const descConf: FieldConfidenceLevel =
      rec.descParts.length > 0 ? 'high' : rec.refParts.length > 0 ? 'medium' : 'low';
    if (descConf === 'low') {
      fcReasons.description = 'Description column empty — defaulted to placeholder';
    }
    const dateConf: FieldConfidenceLevel = dateValid ? 'high' : 'low';
    if (!dateValid) fcReasons.date = 'Invalid date in mapped Date column';

    const fieldConfidence: ExtractionFieldConfidence = {
      date: dateConf,
      description: descConf,
      debit: debitConf,
      credit: creditConf,
      balance: balance !== undefined ? 'medium' : 'missing',
      reasons: fcReasons,
    };

    if (!isNonTransactionRole(rowRole) && (dateConf === 'low' || debitConf === 'low' || creditConf === 'low')) {
      needsManualReview = true;
    }

    const baseSig = `${rec.date}|${debit.toFixed(2)}|${credit.toFixed(2)}|${
      referenceNo || originalNarration.toLowerCase()
    }|${balance !== undefined ? balance.toFixed(2) : ''}`;
    const occ = (occurrenceCounts.get(baseSig) || 0) + 1;
    occurrenceCounts.set(baseSig, occ);

    const dedupeHash = computeDedupeHash({
      accountId,
      date: rec.date,
      debit,
      credit,
      originalNarration,
      referenceNo,
      balance,
      occurrenceIndex: occ,
    });
    const isDuplicate = existingHashes.has(dedupeHash);

    const extractionConfidence =
      validationErrors.length > 0
        ? 30
        : needsManualReview
          ? 60
          : isNonTransactionRole(rowRole)
            ? 95
            : 88;

    rawPreviews.push({
      tempId: generateId('manrow'),
      date: rec.date,
      originalNarration,
      description: parsedNarr.description,
      beneficiary: isNonTransactionRole(rowRole)
        ? rowRole === 'opening_balance'
          ? 'Opening Balance (Excluded)'
          : rowRole === 'closing_balance'
            ? 'Closing Balance (Excluded)'
            : 'Carried Forward (Excluded)'
        : parsedNarr.beneficiary,
      upiId: parsedNarr.upiId,
      referenceNo,
      debit,
      credit,
      balance,
      transactionType: parsedNarr.transactionType,
      dedupeHash,
      isDuplicate,
      selected:
        !isDuplicate &&
        validationErrors.length === 0 &&
        !isNonTransactionRole(rowRole) &&
        !needsManualReview,
      validationErrors,
      categoryConfidence: 'uncategorized',
      pageNum: rec.pageNum,
      rawRowText: rec.rawLines.join(' '),
      rowRole,
      needsManualReview,
      reviewReason,
      extractionConfidence,
      fieldConfidence,
      fieldBoxes: finalFieldBoxes,
      parserStrategy: strategyLabel,
      columnPositions: rec.colPos,
    });
  }

  const reconciled = reconcilePreviewRows({
    rows: rawPreviews,
    printedOpeningBalance,
    printedClosingBalance,
  });

  const previews = reconciled.rows;
  const balanceReconciliation = reconciled.summary;
  const validCount = previews.filter(
    (r) => !isNonTransactionRole(r.rowRole) && r.validationErrors.length === 0
  ).length;
  const invalidCount = previews.filter(
    (r) => !isNonTransactionRole(r.rowRole) && r.validationErrors.length > 0
  ).length;
  const duplicateCount = previews.filter((r) => r.isDuplicate).length;

  if (previews.length === 0) {
    parsingErrors.push(
      `No rows matched custom column mapping "${config.name}". Inspect Raw Extracted Text X-coordinates in Debug Mode and adjust X-ranges.`
    );
  }
  if (invalidCount > 0) {
    parsingErrors.push(`${invalidCount} row${invalidCount === 1 ? '' : 's'} failed validation.`);
  }
  if (unrecognizedRows.length > 0) {
    parsingErrors.push(
      `${unrecognizedRows.length} unrecognized row${unrecognizedRows.length === 1 ? '' : 's'} had numeric data outside the mapped Date X-range.`
    );
  }
  if (balanceReconciliation.status === 'mismatch' && balanceReconciliation.discrepancy !== undefined) {
    parsingErrors.push(
      `Balance reconciliation mismatch of ₹${Math.abs(balanceReconciliation.discrepancy).toFixed(2)} (${balanceReconciliation.rowLevelMismatches} row mismatch${balanceReconciliation.rowLevelMismatches === 1 ? '' : 'es'}).`
    );
  }

  const rangeCenter = (r?: PdfColumnRange) =>
    r ? Math.round((r.xMin + r.xMax) / 2) : undefined;

  const uncertainRowCount = previews.filter(
    (r) =>
      !isNonTransactionRole(r.rowRole) &&
      (r.needsManualReview || r.isUncertainOcr || r.reconciliation?.status === 'mismatch')
  ).length;
  const activeForConf = previews.filter((r) => !isNonTransactionRole(r.rowRole));
  const parsingConfidence =
    activeForConf.length > 0
      ? Math.round(
          activeForConf.reduce((sum, r) => sum + (r.extractionConfidence ?? 80), 0) /
            activeForConf.length
        )
      : 0;

  const diagnostics: ExtractionDiagnostics = {
    fileType: 'pdf',
    detectedBank: config.bankCode,
    strategyUsed: strategyLabel,
    statementFormat:
      config.columns.amount
        ? 'Manual Column Mapping (Combined Amount + Dr/Cr)'
        : 'Manual Column Mapping (Separate Debit / Credit)',
    bankDetectionConfidence: 'high',
    bankDetectionReason: `User-configured manual parser template "${config.name}"`,
    extractionMethod: 'digital_text',
    totalPages,
    pagesProcessed: distinctPages.size,
    rawLinesExtracted: lines.length,
    totalRowsDetected: previews.length + unrecognizedRows.length,
    successfullyParsed: previews.length,
    validCount,
    invalidCount,
    uncertainRowCount,
    skippedRows,
    skippedRowDetails,
    skippedReasonCounts,
    duplicateCount,
    parsingConfidence,
    parsingErrors,
    unrecognizedRows,
    balanceReconciliation,
  };

  return {
    rows: previews,
    detectedColumns: {
      debitX: rangeCenter(cols.debit),
      creditX: rangeCenter(cols.credit),
      amountX: rangeCenter(cols.amount),
      balanceX: rangeCenter(cols.balance),
    },
    openingBalance: reconciled.effectiveOpeningBalance,
    closingBalance: balanceReconciliation.closingBalance,
    diagnostics,
  };
}
