import type {
  BankAccount,
  BankCode,
  ParsedRowPreview,
  Transaction,
} from '../../types/finance';
import {
  detectBankFromPdfLines,
  isNonTransactionRole,
  parseAmountValue,
  parseFlexibleDate,
} from './statementCore';
import { computeDedupeHash } from './narrationParser';

export type SupportedStatementFormat = 'pdf' | 'xlsx' | 'xls' | 'csv';

export interface BankCatalogEntry {
  code: BankCode;
  bankName: string;
  shortLabel: string;
  color: string;
}

export const BANK_CATALOG: Record<BankCode, BankCatalogEntry> = {
  SBI: { code: 'SBI', bankName: 'State Bank of India', shortLabel: 'SBI', color: '#1d4ed8' },
  HDFC: { code: 'HDFC', bankName: 'HDFC Bank', shortLabel: 'HDFC', color: '#004c8f' },
  ICICI: { code: 'ICICI', bankName: 'ICICI Bank', shortLabel: 'ICICI', color: '#ea580c' },
  AXIS: { code: 'AXIS', bankName: 'Axis Bank', shortLabel: 'Axis', color: '#97144d' },
  BOI: { code: 'BOI', bankName: 'Bank of India', shortLabel: 'BOI', color: '#0369a1' },
  KOTAK: { code: 'KOTAK', bankName: 'Kotak Mahindra Bank', shortLabel: 'Kotak', color: '#dc2626' },
  SLICE: { code: 'SLICE', bankName: 'Slice Small Finance Bank', shortLabel: 'Slice', color: '#7c3aed' },
  PNB: { code: 'PNB', bankName: 'Punjab National Bank', shortLabel: 'PNB', color: '#a16207' },
  GENERIC: { code: 'GENERIC', bankName: 'Other Bank', shortLabel: 'Generic', color: '#475569' },
};

export interface StatementFileMetadata {
  detectedBank: BankCode;
  bankName: string;
  bankConfidence: 'high' | 'medium' | 'low';
  accountNumberMasked?: string;
  accountLast4?: string;
  accountHolderName?: string;
  statementPeriodFrom?: string;
  statementPeriodTo?: string;
  openingBalance?: number;
  closingBalance?: number;
  fileFormat: SupportedStatementFormat;
}

export interface AccountMatchResult {
  matchedAccountId?: string;
  confidence: 'exact_last4' | 'bank_only' | 'none';
  suggestedNewAccountName: string;
  suggestedMaskedNumber: string;
}

export type DuplicateStatus = 'none' | 'exact' | 'uncertain';
export type DuplicateScope = 'within_file' | 'across_files' | 'existing_db';

export interface BulkDuplicateCandidate {
  rowKey: string;
  statementId: string;
  fileName: string;
  targetAccountKey: string; // resolved existing accountId OR logical new-account key
  resolvedAccountId?: string; // existing DB accountId when matched
  row: ParsedRowPreview;
}

export interface BulkDuplicateAssessment {
  duplicateStatus: DuplicateStatus;
  duplicateScope?: DuplicateScope;
  duplicateReason?: string;
  matchedSourceLabel?: string;
  dedupeHash: string;
}

export function detectFileFormatFromName(fileName: string): SupportedStatementFormat | null {
  const lower = fileName.toLowerCase().trim();
  if (lower.endsWith('.pdf')) return 'pdf';
  if (lower.endsWith('.xlsx')) return 'xlsx';
  if (lower.endsWith('.xls')) return 'xls';
  if (lower.endsWith('.csv')) return 'csv';
  return null;
}

export function detectBankFromFilename(fileName: string): BankCode | undefined {
  const n = fileName.toLowerCase();
  if (n.includes('slice')) return 'SLICE';
  if (n.includes('bankofindia') || n.includes('bank_of_india') || /\bboi\b/.test(n) || n.includes('bkid')) {
    return 'BOI';
  }
  if (n.includes('hdfc')) return 'HDFC';
  if (n.includes('icici')) return 'ICICI';
  if (n.includes('axis')) return 'AXIS';
  if (n.includes('kotak')) return 'KOTAK';
  if (n.includes('pnb') || n.includes('punjab')) return 'PNB';
  if (n.includes('sbi') || n.includes('statebank') || n.includes('state_bank')) return 'SBI';
  return undefined;
}

export function extractLast4Digits(maskedOrRaw?: string): string | undefined {
  if (!maskedOrRaw) return undefined;
  const digits = maskedOrRaw.replace(/\D/g, '');
  if (digits.length < 4) return undefined;
  return digits.slice(-4);
}

export function maskAccountNumber(raw: string): { masked: string; last4: string } | null {
  const cleaned = raw.trim().replace(/\s+/g, '');
  const digits = cleaned.replace(/\D/g, '');
  if (digits.length < 4) return null;
  const last4 = digits.slice(-4);
  return {
    masked: `XXXX${last4}`,
    last4,
  };
}

function extractAccountNumberFromLines(lines: string[]): { masked: string; last4: string } | null {
  const headerSlice = lines.slice(0, 60);
  const patterns: RegExp[] = [
    /(?:account\s*(?:number|no\.?|#)|a\/c\s*(?:no\.?|number|#)?|acct\.?\s*(?:no\.?|number|#)?)\s*[:\-–]?\s*([X*\d][\dX*\-\s]{3,22}\d{4})\b/i,
    /(?:savings|current)\s+(?:account|a\/c)\s*[:\-–]?\s*([X*\d][\dX*\-\s]{3,22}\d{4})\b/i,
    /\b([X*]{4,14}\d{4})\b/i,
  ];

  for (const line of headerSlice) {
    // Skip IFSC / MICR / Phone / Customer ID / GST lines
    if (/(?:ifsc|micr|cif|customer\s*id|cust\s*id|pan\b|gstin|mobile|phone|toll\s*free)/i.test(line)) {
      // Unless the line ALSO explicitly has Account No
      if (!/(?:account\s*(?:no|number)|a\/c\s*no)/i.test(line)) continue;
    }
    for (const pat of patterns) {
      const m = line.match(pat);
      if (m && m[1]) {
        const res = maskAccountNumber(m[1]);
        if (res) return res;
      }
    }
  }
  return null;
}

function cleanHolderNameCandidate(raw: string): string | undefined {
  const cleaned = raw
    .replace(/\s+(?:account|a\/c|statement|branch|ifsc|address|customer|cust\s*id|cif|email|mobile|phone|currency|period|from|nominee).*$/i, '')
    .replace(/^(?:mr\.?|mrs\.?|ms\.?|shri\.?|smt\.?|dr\.?)\s+/i, '')
    .replace(/[^A-Za-z.\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (cleaned.length < 3 || cleaned.length > 56) return undefined;
  const words = cleaned.split(' ').filter(Boolean);
  if (words.length === 0 || words.length > 5) return undefined;
  if (
    /^(?:bank|statement|savings|current|account|hdfc|sbi|icici|axis|kotak|slice|pnb|boi|india|branch|date|narration|particulars|description|summary|opening|closing|balance|total|page)$/i.test(
      cleaned
    )
  ) {
    return undefined;
  }
  return cleaned
    .split(' ')
    .map((w) => (w.length <= 2 ? w.toUpperCase() : w[0].toUpperCase() + w.slice(1).toLowerCase()))
    .join(' ');
}

function extractAccountHolderFromLines(lines: string[]): string | undefined {
  const headerSlice = lines.slice(0, 45);
  const labelPatterns: RegExp[] = [
    /(?:account\s*holder(?:'s)?\s*name|customer\s*name|account\s*name|holder\s*name|primary\s*holder)\s*[:\-–]\s*([A-Za-z][A-Za-z.\s]{2,55})/i,
    /^\s*name\s*[:\-–]\s*([A-Za-z][A-Za-z.\s]{2,55})/i,
    /^\s*(?:mr\.?|mrs\.?|ms\.?|shri\.?|smt\.?)\s+([A-Za-z][A-Za-z.\s]{2,48})$/i,
  ];

  for (const line of headerSlice) {
    for (const pat of labelPatterns) {
      const m = line.match(pat);
      if (m && m[1]) {
        const candidate = cleanHolderNameCandidate(m[1]);
        if (candidate) return candidate;
      }
    }
  }
  return undefined;
}

const DATE_TOKEN_RE =
  /(?:\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}|\d{1,2}[\s/-]+[A-Za-z]{3,9}[\s,'’/-]+\d{2,4})/gi;

function extractStatementPeriodFromLines(
  lines: string[],
  parsedRows?: ParsedRowPreview[]
): { from?: string; to?: string } {
  const headerSlice = lines.slice(0, 50);

  for (const line of headerSlice) {
    if (
      !/(?:period|from|statement\s*date|between|duration|for\s+the\s+period)/i.test(line) &&
      !/\bto\b/i.test(line)
    ) {
      continue;
    }
    const matches = line.match(DATE_TOKEN_RE);
    if (matches && matches.length >= 2) {
      const d1 = parseFlexibleDate(matches[0]);
      const d2 = parseFlexibleDate(matches[1]);
      if (d1 && d2) {
        return d1 <= d2 ? { from: d1, to: d2 } : { from: d2, to: d1 };
      }
    }
  }

  // Fallback to min/max valid transaction dates
  if (parsedRows && parsedRows.length > 0) {
    const validDates = parsedRows
      .filter((r) => !isNonTransactionRole(r.rowRole) && /^\d{4}-\d{2}-\d{2}$/.test(r.date))
      .map((r) => r.date)
      .sort();
    if (validDates.length > 0) {
      return { from: validDates[0], to: validDates[validDates.length - 1] };
    }
  }

  return {};
}

function extractOpeningClosingFromLines(lines: string[]): {
  openingBalance?: number;
  closingBalance?: number;
} {
  let openingBalance: number | undefined;
  let closingBalance: number | undefined;

  const amountTailRe = /(?:₹|rs\.?|inr)?\s*([-+]?\d[\d,]*(?:\.\d{1,2})?)\s*(?:cr|dr)?\s*$/i;

  for (const line of lines) {
    const lower = line.toLowerCase();
    if (
      openingBalance === undefined &&
      /(?:opening\s*balance|brought\s*forward|balance\s*b\/f|b\/f\s*balance)/i.test(lower)
    ) {
      const m = line.match(amountTailRe);
      if (m && m[1]) {
        const val = parseAmountValue(m[1]);
        if (Number.isFinite(val)) openingBalance = val;
      }
    }
    if (
      /(?:closing\s*balance|ending\s*balance|carried\s*forward|balance\s*c\/f|closing\s*bal)/i.test(
        lower
      )
    ) {
      const m = line.match(amountTailRe);
      if (m && m[1]) {
        const val = parseAmountValue(m[1]);
        if (Number.isFinite(val)) closingBalance = val;
      }
    }
  }

  return { openingBalance, closingBalance };
}

/**
 * Independent bank and statement metadata detector for PDF, Excel, and CSV files.
 * Works on PDF text lines OR flattened CSV/Excel preamble rows.
 */
export function extractStatementMetadataFromLines(params: {
  lines: string[];
  fileName: string;
  fileFormat: SupportedStatementFormat;
  parsedRows?: ParsedRowPreview[];
  detectedBankOverride?: BankCode;
  knownOpeningBalance?: number;
  knownClosingBalance?: number;
}): StatementFileMetadata {
  const {
    lines,
    fileName,
    fileFormat,
    parsedRows,
    detectedBankOverride,
    knownOpeningBalance,
    knownClosingBalance,
  } = params;

  const positionedLines = lines.map((text, idx) => ({
    pageNum: 1,
    y: Math.max(0, 800 - idx * 12),
    text,
    items: [],
  }));
  const contentDetected: BankCode = detectBankFromPdfLines(positionedLines).bankCode;
  const filenameDetected = detectBankFromFilename(fileName);

  let detectedBank: BankCode = 'GENERIC';
  let bankConfidence: 'high' | 'medium' | 'low' = 'low';

  if (detectedBankOverride && detectedBankOverride !== 'GENERIC') {
    detectedBank = detectedBankOverride;
    bankConfidence = 'high';
  } else if (contentDetected !== 'GENERIC') {
    detectedBank = contentDetected;
    bankConfidence = 'high';
  } else if (filenameDetected) {
    detectedBank = filenameDetected;
    bankConfidence = 'medium';
  } else {
    detectedBank = 'GENERIC';
    bankConfidence = 'low';
  }

  const accInfo = extractAccountNumberFromLines(lines);
  const holderName = extractAccountHolderFromLines(lines);
  const period = extractStatementPeriodFromLines(lines, parsedRows);
  const textBalances = extractOpeningClosingFromLines(lines);

  const catalogEntry = BANK_CATALOG[detectedBank] || BANK_CATALOG.GENERIC;

  return {
    detectedBank,
    bankName: catalogEntry.bankName,
    bankConfidence,
    accountNumberMasked: accInfo?.masked,
    accountLast4: accInfo?.last4,
    accountHolderName: holderName,
    statementPeriodFrom: period.from,
    statementPeriodTo: period.to,
    openingBalance: knownOpeningBalance ?? textBalances.openingBalance,
    closingBalance: knownClosingBalance ?? textBalances.closingBalance,
    fileFormat,
  };
}

/**
 * Matches a detected statement to an existing non-demo BankAccount while strictly
 * preserving per-account separation (never mixes different accounts).
 */
export function matchDetectedAccount(
  meta: StatementFileMetadata,
  existingAccounts: BankAccount[]
): AccountMatchResult {
  const liveAccounts = existingAccounts.filter((a) => !a.isDemo);
  const catalog = BANK_CATALOG[meta.detectedBank] || BANK_CATALOG.GENERIC;

  const suggestedMaskedNumber = meta.accountNumberMasked || 'XXXX0000';
  const suggestedNewAccountName = meta.accountLast4
    ? `${catalog.shortLabel === 'Generic' ? 'Bank' : catalog.shortLabel} Savings (${meta.accountLast4})`
    : `${catalog.bankName} Account`;

  // 1. Exact bankCode + last4 match (highest confidence)
  if (meta.accountLast4) {
    const exactBankAndLast4 = liveAccounts.find(
      (a) =>
        a.bankCode === meta.detectedBank &&
        extractLast4Digits(a.accountNumberMasked) === meta.accountLast4
    );
    if (exactBankAndLast4) {
      return {
        matchedAccountId: exactBankAndLast4.id,
        confidence: 'exact_last4',
        suggestedNewAccountName,
        suggestedMaskedNumber,
      };
    }

    // 2. If bank is GENERIC (uncertain), allow unique last4 match across accounts
    if (meta.detectedBank === 'GENERIC') {
      const byLast4 = liveAccounts.filter(
        (a) => extractLast4Digits(a.accountNumberMasked) === meta.accountLast4
      );
      if (byLast4.length === 1) {
        return {
          matchedAccountId: byLast4[0].id,
          confidence: 'exact_last4',
          suggestedNewAccountName,
          suggestedMaskedNumber,
        };
      }
    }

    // If last4 was detected AND did not match any existing account, DO NOT force-merge into a different account of the same bank!
    return {
      matchedAccountId: undefined,
      confidence: 'none',
      suggestedNewAccountName,
      suggestedMaskedNumber,
    };
  }

  // 3. No last4 detected: only match if there is exactly ONE existing account for this specific bank
  if (meta.detectedBank !== 'GENERIC') {
    const sameBank = liveAccounts.filter((a) => a.bankCode === meta.detectedBank);
    if (sameBank.length === 1) {
      return {
        matchedAccountId: sameBank[0].id,
        confidence: 'bank_only',
        suggestedNewAccountName,
        suggestedMaskedNumber,
      };
    }
  }

  return {
    matchedAccountId: undefined,
    confidence: 'none',
    suggestedNewAccountName,
    suggestedMaskedNumber,
  };
}

/**
 * Generates a stable logical key for auto-created accounts so consecutive monthly
 * statements for the SAME bank + SAME last4 map to one newly created account,
 * while statements with different accounts stay strictly separated.
 */
export function buildAutoNewAccountGroupKey(
  bankCode: BankCode,
  maskedOrLast4?: string,
  fallbackStatementId?: string
): string {
  const last4 = extractLast4Digits(maskedOrLast4);
  if (last4) {
    return `auto_new::${bankCode}::${last4}`;
  }
  if (bankCode !== 'GENERIC') {
    return `auto_new::${bankCode}::${fallbackStatementId || 'single'}`;
  }
  return `auto_new::GENERIC::${fallbackStatementId || 'single'}`;
}

function normalizeRefToken(ref?: string): string {
  if (!ref) return '';
  const cleaned = ref.toLowerCase().replace(/[^a-z0-9]/g, '');
  // Ignore trivial placeholders like "0", "na", "nil"
  if (cleaned.length < 5 || /^0+$/.test(cleaned)) return '';
  return cleaned;
}

function normalizeNarrationForDedupe(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function buildAmountDateKey(
  targetAccountKey: string,
  date: string,
  debit: number,
  credit: number
): string {
  return `${targetAccountKey}|${date}|${debit.toFixed(2)}|${credit.toFixed(2)}`;
}

interface IndexedTxRecord {
  sourceScope: 'existing_db' | 'batch';
  statementId?: string;
  fileName: string;
  targetAccountKey: string;
  date: string;
  debit: number;
  credit: number;
  balance?: number;
  refNorm: string;
  narrNorm: string;
  dedupeHash: string;
}

/**
 * 3-Level Duplicate Detection Engine:
 *   1. Within the same uploaded file (`within_file`)
 *   2. Across multiple uploaded files in the same batch (`across_files`)
 *   3. Against previously imported transactions in IndexedDB (`existing_db`)
 *
 * Strict financial safety rules:
 * - Never marks two transactions with DIFFERENT non-empty reference/UTR numbers as duplicates
 *   even when account, date, and amount match (e.g. two ₹500 UPI payments on the same day).
 * - Never auto-deletes ambiguous same-account + same-date + same-amount matches: flags them
 *   as `uncertain` so the user can inspect and decide whether to include or skip them.
 */
export function analyzeBulkDuplicates(
  candidates: BulkDuplicateCandidate[],
  existingDbTxs: Transaction[]
): Map<string, BulkDuplicateAssessment> {
  const results = new Map<string, BulkDuplicateAssessment>();

  // Index existing non-demo DB transactions by accountId
  const existingByHash = new Map<string, IndexedTxRecord>();
  const existingByRef = new Map<string, IndexedTxRecord>();
  const existingByDateAmount = new Map<string, IndexedTxRecord[]>();

  for (const tx of existingDbTxs) {
    if (tx.isDemo) continue;
    const rec: IndexedTxRecord = {
      sourceScope: 'existing_db',
      fileName: tx.sourceFileName || 'Previously imported',
      targetAccountKey: tx.accountId,
      date: tx.date,
      debit: tx.debit,
      credit: tx.credit,
      balance: tx.balance,
      refNorm: normalizeRefToken(tx.referenceNo),
      narrNorm: normalizeNarrationForDedupe(tx.originalNarration),
      dedupeHash: tx.dedupeHash,
    };
    if (rec.dedupeHash) existingByHash.set(rec.dedupeHash, rec);
    if (rec.refNorm) {
      existingByRef.set(
        `${rec.targetAccountKey}|${rec.date}|${rec.debit.toFixed(2)}|${rec.credit.toFixed(2)}|${rec.refNorm}`,
        rec
      );
    }
    const daKey = buildAmountDateKey(rec.targetAccountKey, rec.date, rec.debit, rec.credit);
    const list = existingByDateAmount.get(daKey) || [];
    list.push(rec);
    existingByDateAmount.set(daKey, list);
  }

  // Track seen batch records across statements and within each statement
  const batchByHash = new Map<string, IndexedTxRecord>();
  const batchByRef = new Map<string, IndexedTxRecord>();
  const batchByDateAmount = new Map<string, IndexedTxRecord[]>();
  const withinFileOccurrenceMap = new Map<string, number>();

  for (const cand of candidates) {
    const { row, statementId, fileName, targetAccountKey } = cand;
    const hashAccountScope = cand.resolvedAccountId || targetAccountKey;
    const refNorm = normalizeRefToken(row.referenceNo);
    const narrNorm = normalizeNarrationForDedupe(row.originalNarration);

    // Non-transaction balance markers are never checked as duplicates
    if (isNonTransactionRole(row.rowRole)) {
      results.set(cand.rowKey, {
        duplicateStatus: 'none',
        dedupeHash: '',
      });
      continue;
    }

    // Track per-file occurrence index for dedupeHash computation
    const withinSig = `${statementId}|${row.date}|${row.debit.toFixed(2)}|${row.credit.toFixed(2)}|${
      refNorm || narrNorm
    }|${row.balance !== undefined ? row.balance.toFixed(2) : ''}`;
    const occ = (withinFileOccurrenceMap.get(withinSig) || 0) + 1;
    withinFileOccurrenceMap.set(withinSig, occ);

    const dedupeHash = computeDedupeHash({
      accountId: hashAccountScope,
      date: row.date,
      debit: row.debit,
      credit: row.credit,
      originalNarration: row.originalNarration,
      referenceNo: row.referenceNo,
      balance: row.balance,
      occurrenceIndex: occ,
    });

    const daKey = buildAmountDateKey(targetAccountKey, row.date, row.debit, row.credit);
    const refCompositeKey = refNorm ? `${daKey}|${refNorm}` : '';

    let assessment: BulkDuplicateAssessment = {
      duplicateStatus: 'none',
      dedupeHash,
    };

    // --- LEVEL 3: Check against Existing Imported DB first ---
    const dbHashHit = existingByHash.get(dedupeHash);
    const dbRefHit = refCompositeKey ? existingByRef.get(refCompositeKey) : undefined;
    if (dbHashHit || dbRefHit) {
      const hit = dbHashHit || dbRefHit!;
      assessment = {
        duplicateStatus: 'exact',
        duplicateScope: 'existing_db',
        duplicateReason: dbRefHit
          ? `Exact match with previously imported transaction (same UTR/Ref ${row.referenceNo}, date & amount)`
          : `Exact match with previously imported transaction in this account`,
        matchedSourceLabel: hit.fileName,
        dedupeHash,
      };
    } else {
      const dbDateAmtHits = existingByDateAmount.get(daKey) || [];
      for (const hit of dbDateAmtHits) {
        // Different non-empty references prove two distinct transactions on the same day
        if (refNorm && hit.refNorm && refNorm !== hit.refNorm) continue;

        const sameNarration = Boolean(narrNorm && hit.narrNorm && narrNorm === hit.narrNorm);
        const sameBalance =
          row.balance !== undefined &&
          hit.balance !== undefined &&
          Math.abs(row.balance - hit.balance) < 0.01;
        const bothHaveDifferentBalances =
          row.balance !== undefined &&
          hit.balance !== undefined &&
          Math.abs(row.balance - hit.balance) >= 0.01;

        // Two distinct running balances AND distinct narrations on the same day prove two legitimate separate transactions
        if (bothHaveDifferentBalances && !sameNarration) {
          continue;
        }

        if (sameNarration && sameBalance) {
          assessment = {
            duplicateStatus: 'exact',
            duplicateScope: 'existing_db',
            duplicateReason: `Exact match with previously imported transaction (same date, amount, narration & balance)`,
            matchedSourceLabel: hit.fileName,
            dedupeHash,
          };
          break;
        }
        // Ambiguous same account + same date + same amount -> flag as UNCERTAIN for manual review!
        assessment = {
          duplicateStatus: 'uncertain',
          duplicateScope: 'existing_db',
          duplicateReason:
            'Same account, date, and amount as a previously imported entry, but reference/narration differs — review before skipping',
          matchedSourceLabel: hit.fileName,
          dedupeHash,
        };
      }
    }

    // --- LEVEL 1 & LEVEL 2: Check against earlier rows in THIS batch (same file OR another file) ---
    if (assessment.duplicateStatus === 'none') {
      const batchRefHit = refCompositeKey ? batchByRef.get(refCompositeKey) : undefined;
      const batchHashHit = batchByHash.get(dedupeHash);

      if (batchRefHit) {
        const scope: DuplicateScope =
          batchRefHit.statementId === statementId ? 'within_file' : 'across_files';
        assessment = {
          duplicateStatus: 'exact',
          duplicateScope: scope,
          duplicateReason:
            scope === 'within_file'
              ? `Duplicate reference (${row.referenceNo}) repeated inside "${fileName}"`
              : `Exact overlap with "${batchRefHit.fileName}" (same UTR/Ref ${row.referenceNo}, date & amount)`,
          matchedSourceLabel: batchRefHit.fileName,
          dedupeHash,
        };
      } else if (batchHashHit && batchHashHit.statementId !== statementId) {
        assessment = {
          duplicateStatus: 'exact',
          duplicateScope: 'across_files',
          duplicateReason: `Exact statement overlap with "${batchHashHit.fileName}" (same date, amount, narration & balance)`,
          matchedSourceLabel: batchHashHit.fileName,
          dedupeHash,
        };
      } else {
        const batchDateAmtHits = batchByDateAmount.get(daKey) || [];
        for (const hit of batchDateAmtHits) {
          // Different non-empty references prove two distinct legitimate transactions!
          if (refNorm && hit.refNorm && refNorm !== hit.refNorm) continue;

          const scope: DuplicateScope =
            hit.statementId === statementId ? 'within_file' : 'across_files';
          const sameNarration = Boolean(narrNorm && hit.narrNorm && narrNorm === hit.narrNorm);
          const sameBalance =
            row.balance !== undefined &&
            hit.balance !== undefined &&
            Math.abs(row.balance - hit.balance) < 0.01;
          const bothHaveDifferentBalances =
            row.balance !== undefined &&
            hit.balance !== undefined &&
            Math.abs(row.balance - hit.balance) >= 0.01;

          // Within the same file, if running balances strictly differ, two consecutive equal payments are separate transactions!
          if (scope === 'within_file' && bothHaveDifferentBalances) {
            continue;
          }
          if (scope === 'across_files' && bothHaveDifferentBalances && !sameNarration) {
            continue;
          }

          if (scope === 'across_files' && sameNarration && sameBalance) {
            assessment = {
              duplicateStatus: 'exact',
              duplicateScope: 'across_files',
              duplicateReason: `Exact statement overlap with "${hit.fileName}" (same date, amount, narration & running balance)`,
              matchedSourceLabel: hit.fileName,
              dedupeHash,
            };
            break;
          }

          if (scope === 'within_file' && sameNarration && sameBalance) {
            assessment = {
              duplicateStatus: 'exact',
              duplicateScope: 'within_file',
              duplicateReason: `Identical row repeated inside "${fileName}" with the same running balance`,
              matchedSourceLabel: hit.fileName,
              dedupeHash,
            };
            break;
          }

          // Ambiguous match (same account + date + amount, without proving exact identity)
          assessment = {
            duplicateStatus: 'uncertain',
            duplicateScope: scope,
            duplicateReason:
              scope === 'within_file'
                ? `Same date and amount appears again in "${fileName}" without distinct UTR — verify if separate payment`
                : `Same account, date, and amount appears in "${hit.fileName}" without matching UTR — review before skipping`,
            matchedSourceLabel: hit.fileName,
            dedupeHash,
          };
        }
      }
    }

    results.set(cand.rowKey, assessment);

    // Register this row in batch indexes for subsequent rows
    const currentRec: IndexedTxRecord = {
      sourceScope: 'batch',
      statementId,
      fileName,
      targetAccountKey,
      date: row.date,
      debit: row.debit,
      credit: row.credit,
      balance: row.balance,
      refNorm,
      narrNorm,
      dedupeHash,
    };
    if (!batchByHash.has(dedupeHash)) {
      batchByHash.set(dedupeHash, currentRec);
    }
    if (refCompositeKey && !batchByRef.has(refCompositeKey)) {
      batchByRef.set(refCompositeKey, currentRec);
    }
    const list = batchByDateAmount.get(daKey) || [];
    list.push(currentRec);
    batchByDateAmount.set(daKey, list);
  }

  return results;
}

/**
 * Pure bounded-concurrency batch runner with strict per-item failure isolation.
 * Guarantees that a thrown error or rejection in one file NEVER aborts or discards
 * valid results from sibling files in the same batch.
 */
export async function runIsolatedBulkBatch<TItem, TResult>(
  items: TItem[],
  workerFn: (item: TItem, index: number) => Promise<TResult>,
  onError: (item: TItem, error: unknown, index: number) => TResult,
  options?: {
    concurrency?: number;
    onItemComplete?: (result: TResult, index: number) => void;
    yieldBetweenItems?: boolean;
  }
): Promise<TResult[]> {
  if (items.length === 0) return [];
  const concurrency = Math.max(1, Math.min(options?.concurrency ?? 2, 4, items.length));
  const results = new Array<TResult>(items.length);
  let cursor = 0;

  const runWorker = async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      const current = items[idx];
      let outcome: TResult;
      try {
        outcome = await workerFn(current, idx);
      } catch (err) {
        outcome = onError(current, err, idx);
      }
      results[idx] = outcome;
      options?.onItemComplete?.(outcome, idx);
      if (options?.yieldBetweenItems) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => runWorker()));
  return results;
}

