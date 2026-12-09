import type {
  AmountRangeDefinition,
  AmountRangeValidationIssue,
  AmountRangeValidationResult,
  AmountSegmentationConfig,
  Category,
  SupportedCurrencyCode,
  Transaction,
} from '../../types/finance';
import { formatCurrencyAmount, generateId } from '../utils';

export const AMOUNT_SEGMENTATION_STORAGE_KEY = 'banklens-amount-ranges-v1';
export const AMOUNT_SEGMENTATION_META_KEY = 'amountSegmentationConfig';
export const UNASSIGNED_AMOUNT_RANGE_ID = 'unassigned';

export const RANGE_COLOR_PALETTE = [
  '#0ea5e9', // Sky Blue
  '#6366f1', // Indigo
  '#f59e0b', // Amber
  '#e11d48', // Rose
  '#10b981', // Emerald
  '#8b5cf6', // Violet
  '#14b8a6', // Teal
  '#ec4899', // Pink
  '#64748b', // Slate
];

export function createDefaultAmountRanges(
  currencyCode: SupportedCurrencyCode = 'INR'
): AmountRangeDefinition[] {
  return [
    {
      id: 'range_small',
      name: 'Small Transactions',
      minAmount: 1,
      maxAmount: 1000,
      color: '#0ea5e9',
      currencyCode,
    },
    {
      id: 'range_medium',
      name: 'Medium Transactions',
      minAmount: 1001,
      maxAmount: 10000,
      color: '#6366f1',
      currencyCode,
    },
    {
      id: 'range_large',
      name: 'Large Transactions',
      minAmount: 10001,
      maxAmount: 50000,
      color: '#f59e0b',
      currencyCode,
    },
    {
      id: 'range_very_large',
      name: 'Very Large Transactions',
      minAmount: 50001,
      maxAmount: null,
      color: '#e11d48',
      currencyCode,
    },
  ];
}

export function createDefaultAmountSegmentationConfig(
  currencyCode: SupportedCurrencyCode = 'INR'
): AmountSegmentationConfig {
  return {
    currencyCode,
    ranges: createDefaultAmountRanges(currencyCode),
    updatedAt: new Date().toISOString(),
  };
}

export function sortAmountRanges(ranges: AmountRangeDefinition[]): AmountRangeDefinition[] {
  return [...ranges].sort((a, b) => {
    if (a.minAmount !== b.minAmount) return a.minAmount - b.minAmount;
    if (a.maxAmount === null && b.maxAmount !== null) return 1;
    if (a.maxAmount !== null && b.maxAmount === null) return -1;
    return (a.maxAmount ?? Infinity) - (b.maxAmount ?? Infinity);
  });
}

function isValidCurrencyCode(code: unknown): code is SupportedCurrencyCode {
  return (
    code === 'INR' ||
    code === 'USD' ||
    code === 'EUR' ||
    code === 'GBP' ||
    code === 'AED' ||
    code === 'SGD'
  );
}

export function sanitizeAmountSegmentationConfig(raw: unknown): AmountSegmentationConfig {
  if (!raw || typeof raw !== 'object') {
    return createDefaultAmountSegmentationConfig('INR');
  }

  const obj = raw as Partial<AmountSegmentationConfig>;
  const currencyCode: SupportedCurrencyCode = isValidCurrencyCode(obj.currencyCode)
    ? obj.currencyCode
    : 'INR';

  if (!Array.isArray(obj.ranges) || obj.ranges.length === 0) {
    return createDefaultAmountSegmentationConfig(currencyCode);
  }

  const cleaned: AmountRangeDefinition[] = obj.ranges
    .filter((r): r is AmountRangeDefinition => Boolean(r && typeof r === 'object'))
    .map((r, idx) => {
      const minNum = Number(r.minAmount);
      const maxNum = r.maxAmount === null || r.maxAmount === undefined ? null : Number(r.maxAmount);
      return {
        id: typeof r.id === 'string' && r.id.trim() ? r.id.trim() : generateId('range'),
        name: typeof r.name === 'string' && r.name.trim() ? r.name.trim() : `Range ${idx + 1}`,
        minAmount: Number.isFinite(minNum) && minNum >= 0 ? minNum : 0,
        maxAmount: maxNum !== null && Number.isFinite(maxNum) ? maxNum : null,
        color:
          typeof r.color === 'string' && r.color.trim()
            ? r.color.trim()
            : RANGE_COLOR_PALETTE[idx % RANGE_COLOR_PALETTE.length],
        currencyCode: isValidCurrencyCode(r.currencyCode) ? r.currencyCode : currencyCode,
      };
    });

  if (cleaned.length === 0) {
    return createDefaultAmountSegmentationConfig(currencyCode);
  }

  return {
    currencyCode,
    ranges: sortAmountRanges(cleaned),
    updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : new Date().toISOString(),
  };
}

export function loadAmountSegmentationConfig(): AmountSegmentationConfig {
  if (typeof window === 'undefined' || !window.localStorage) {
    return createDefaultAmountSegmentationConfig('INR');
  }
  try {
    const raw = window.localStorage.getItem(AMOUNT_SEGMENTATION_STORAGE_KEY);
    if (!raw) return createDefaultAmountSegmentationConfig('INR');
    return sanitizeAmountSegmentationConfig(JSON.parse(raw));
  } catch {
    return createDefaultAmountSegmentationConfig('INR');
  }
}

export function saveAmountSegmentationConfigToLocalStorage(
  config: AmountSegmentationConfig
): AmountSegmentationConfig {
  const normalized: AmountSegmentationConfig = {
    currencyCode: config.currencyCode,
    ranges: sortAmountRanges(
      config.ranges.map((r) => ({
        ...r,
        name: r.name.trim(),
        currencyCode: config.currencyCode,
      }))
    ),
    updatedAt: new Date().toISOString(),
  };

  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      window.localStorage.setItem(AMOUNT_SEGMENTATION_STORAGE_KEY, JSON.stringify(normalized));
    } catch {
      // Ignore storage quota issues safely
    }
  }
  return normalized;
}

/**
 * Always returns the absolute numeric transaction value without mutating original debit/credit fields.
 */
export function getTransactionAbsoluteAmount(
  tx: Pick<Transaction, 'debit' | 'credit'>
): number {
  const debitAbs = Number.isFinite(tx.debit) ? Math.abs(tx.debit) : 0;
  const creditAbs = Number.isFinite(tx.credit) ? Math.abs(tx.credit) : 0;
  if (debitAbs > 0 && creditAbs === 0) return debitAbs;
  if (creditAbs > 0 && debitAbs === 0) return creditAbs;
  return Math.max(debitAbs, creditAbs);
}

/**
 * Validates custom amount ranges for overlaps, inverted bounds, duplicate/blank names,
 * multiple unlimited upper bounds, and coverage gaps.
 */
export function validateAmountRanges(
  ranges: AmountRangeDefinition[],
  currencyCode: SupportedCurrencyCode = 'INR'
): AmountRangeValidationResult {
  const errors: AmountRangeValidationIssue[] = [];
  const warnings: AmountRangeValidationIssue[] = [];

  if (!ranges || ranges.length === 0) {
    errors.push({
      severity: 'error',
      code: 'empty_ranges',
      message: 'Create at least one amount range.',
    });
    return { isValid: false, errors, warnings };
  }

  const seenNames = new Map<string, string>();
  const unlimitedRanges: AmountRangeDefinition[] = [];

  for (const r of ranges) {
    const trimmed = r.name.trim();
    if (!trimmed) {
      errors.push({
        severity: 'error',
        code: 'empty_name',
        message: 'Every amount range must have a name.',
        rangeIds: [r.id],
      });
    } else {
      const key = trimmed.toLowerCase();
      if (seenNames.has(key)) {
        errors.push({
          severity: 'error',
          code: 'duplicate_name',
          message: `Duplicate range name "${trimmed}". Give each range a unique name.`,
          rangeIds: [seenNames.get(key)!, r.id],
        });
      } else {
        seenNames.set(key, r.id);
      }
    }

    if (!Number.isFinite(r.minAmount) || r.minAmount < 0) {
      errors.push({
        severity: 'error',
        code: 'negative_min',
        message: `"${trimmed || 'Range'}" has an invalid minimum amount (must be 0 or greater).`,
        rangeIds: [r.id],
      });
    }

    if (r.maxAmount !== null) {
      if (!Number.isFinite(r.maxAmount) || r.maxAmount < r.minAmount) {
        errors.push({
          severity: 'error',
          code: 'max_below_min',
          message: `"${trimmed || 'Range'}" maximum amount cannot be less than its minimum amount.`,
          rangeIds: [r.id],
        });
      }
    } else {
      unlimitedRanges.push(r);
    }
  }

  if (unlimitedRanges.length > 1) {
    errors.push({
      severity: 'error',
      code: 'multiple_unlimited',
      message: `Only the highest range can have an unlimited upper limit (found ${unlimitedRanges.length}).`,
      rangeIds: unlimitedRanges.map((r) => r.id),
    });
  }

  const sorted = sortAmountRanges(ranges);

  for (let i = 0; i < sorted.length - 1; i++) {
    const curr = sorted[i];
    const next = sorted[i + 1];

    if (curr.maxAmount === null) {
      errors.push({
        severity: 'error',
        code: 'unlimited_not_highest',
        message: `"${curr.name || 'Range'}" has no upper limit, so it overlaps with "${next.name || 'Next Range'}". Only the highest range can be unlimited.`,
        rangeIds: [curr.id, next.id],
      });
      continue;
    }

    // Overlap check: inclusive [min, max] overlaps if next.minAmount <= curr.maxAmount
    if (next.minAmount <= curr.maxAmount) {
      errors.push({
        severity: 'error',
        code: 'overlap',
        message: `Overlapping ranges: "${curr.name}" (up to ${formatCurrencyAmount(curr.maxAmount, currencyCode, false)}) overlaps with "${next.name}" (starts at ${formatCurrencyAmount(next.minAmount, currencyCode, false)}).`,
        rangeIds: [curr.id, next.id],
      });
      continue;
    }

    // Contiguity check:
    // Adjacent integer ranges like [1..1000] and [1001..10000] have diff === 1 (no gap).
    // Adjacent decimal ranges like [0..1000.99] and [1001..10000] have diff <= 0.01 (no gap).
    // Any diff > 1 is a true missing gap between ranges.
    const diff = next.minAmount - curr.maxAmount;
    if (diff > 1.0001) {
      const gapStart = Number.isInteger(curr.maxAmount) ? curr.maxAmount + 1 : Number((curr.maxAmount + 0.01).toFixed(2));
      const gapEnd = Number.isInteger(next.minAmount) ? next.minAmount - 1 : Number((next.minAmount - 0.01).toFixed(2));
      warnings.push({
        severity: 'warning',
        code: 'gap',
        message: `Missing gap between "${curr.name}" and "${next.name}": amounts from ${formatCurrencyAmount(gapStart, currencyCode, false)} to ${formatCurrencyAmount(gapEnd, currencyCode, false)} are not covered.`,
        rangeIds: [curr.id, next.id],
        gapStart,
        gapEnd,
      });
    }
  }

  // Informational warning if the lowest range starts above 1 (or > 0 for fractional interest credits)
  if (sorted.length > 0 && sorted[0].minAmount > 1) {
    warnings.push({
      severity: 'warning',
      code: 'min_above_zero',
      message: `Amounts below ${formatCurrencyAmount(sorted[0].minAmount, currencyCode, false)} will appear under "Outside Ranges".`,
      rangeIds: [sorted[0].id],
    });
  }

  return {
    isValid: errors.length === 0,
    errors,
    warnings,
  };
}

/**
 * Automatically closes coverage gaps between sorted consecutive ranges by extending each
 * lower range's maxAmount to meet the next range's minAmount - 1 (for integer thresholds)
 * or minAmount - 0.01 (for decimal thresholds).
 */
export function autoFixRangeGaps(ranges: AmountRangeDefinition[]): AmountRangeDefinition[] {
  const sorted = sortAmountRanges(ranges).map((r) => ({ ...r }));
  for (let i = 0; i < sorted.length - 1; i++) {
    const curr = sorted[i];
    const next = sorted[i + 1];
    if (curr.maxAmount === null) continue;
    const diff = next.minAmount - curr.maxAmount;
    if (diff > 1.0001) {
      curr.maxAmount = Number.isInteger(next.minAmount)
        ? Math.max(curr.minAmount, next.minAmount - 1)
        : Number(Math.max(curr.minAmount, next.minAmount - 0.01).toFixed(2));
    }
  }
  return sorted;
}

/**
 * Matches an absolute numeric amount against user-defined ranges.
 * Adjacent integer bounds like [1..1000] and [1001..10000] seamlessly include fractional
 * amounts like 1000.50 in the lower range [1..1000] so no rupee-paise value falls through a crack,
 * while genuine gaps (e.g., [1..1000] and [2000..10000]) return null (Unassigned).
 */
export function matchAmountToRange(
  absAmount: number,
  ranges: AmountRangeDefinition[]
): AmountRangeDefinition | null {
  if (!Number.isFinite(absAmount) || absAmount < 0 || ranges.length === 0) {
    return null;
  }

  const sorted = sortAmountRanges(ranges);

  for (let i = 0; i < sorted.length; i++) {
    const range = sorted[i];
    const next = sorted[i + 1];

    if (absAmount < range.minAmount) {
      return null;
    }

    if (range.maxAmount === null) {
      return range;
    }

    if (absAmount <= range.maxAmount) {
      return range;
    }

    // Handle fractional paise/cents between contiguous integer thresholds (e.g. 1000.50 between 1000 and 1001)
    if (next && next.minAmount - range.maxAmount <= 1.0001 && absAmount < next.minAmount) {
      return range;
    }
  }

  return null;
}

export function classifyTransactionAmountRange(
  tx: Pick<Transaction, 'debit' | 'credit'>,
  ranges: AmountRangeDefinition[]
): AmountRangeDefinition | null {
  const absAmount = getTransactionAbsoluteAmount(tx);
  return matchAmountToRange(absAmount, ranges);
}

export function formatRangeBounds(
  range: Pick<AmountRangeDefinition, 'minAmount' | 'maxAmount'>,
  currencyCode: SupportedCurrencyCode = 'INR'
): string {
  const showDecimalsMin = !Number.isInteger(range.minAmount);
  const minStr = formatCurrencyAmount(range.minAmount, currencyCode, showDecimalsMin);
  if (range.maxAmount === null) {
    return `${minStr} onwards`;
  }
  const showDecimalsMax = !Number.isInteger(range.maxAmount);
  const maxStr = formatCurrencyAmount(range.maxAmount, currencyCode, showDecimalsMax);
  return `${minStr} – ${maxStr}`;
}

export function getShortRangeName(name: string): string {
  const trimmed = name.trim();
  if (/^(.+)\s+transactions?$/i.test(trimmed)) {
    return trimmed.replace(/\s+transactions?$/i, '').trim();
  }
  return trimmed;
}

// ---------------------------------------------------------------------------
// Analytics Engine (Strictly separates Debits and Credits!)
// ---------------------------------------------------------------------------

export interface AmountRangeBucketStats {
  rangeId: string;
  rangeName: string;
  shortName: string;
  boundsLabel: string;
  color: string;
  minAmount: number;
  maxAmount: number | null;
  isUnassigned: boolean;

  totalCount: number;
  totalAmount: number;
  averageAmount: number;
  shareOfCountPct: number;

  // Strictly separated Debit metrics
  debitCount: number;
  debitTotal: number;
  debitAverage: number;

  // Strictly separated Credit metrics
  creditCount: number;
  creditTotal: number;
  creditAverage: number;

  transactions: Transaction[];
}

export interface BankRangeCellStats {
  rangeId: string;
  rangeName: string;
  color: string;
  totalCount: number;
  totalAmount: number;
  debitCount: number;
  debitTotal: number;
  creditCount: number;
  creditTotal: number;
}

export interface BankAmountSegmentationRow {
  bankName: string;
  totalCount: number;
  totalDebit: number;
  totalCredit: number;
  byRange: Record<string, BankRangeCellStats>;
}

export interface MonthlyRangeCellStats {
  rangeId: string;
  totalCount: number;
  totalAmount: number;
  debitCount: number;
  debitTotal: number;
  creditCount: number;
  creditTotal: number;
}

export interface MonthlyAmountSegmentationRow {
  month: string; // YYYY-MM
  totalCount: number;
  totalDebit: number;
  totalCredit: number;
  byRange: Record<string, MonthlyRangeCellStats>;
}

export interface CategoryRangeCellStats {
  rangeId: string;
  rangeName: string;
  color: string;
  totalCount: number;
  totalAmount: number;
  debitCount: number;
  debitTotal: number;
  creditCount: number;
  creditTotal: number;
}

export interface CategoryAmountSegmentationRow {
  categoryId: string;
  categoryName: string;
  color: string;
  totalCount: number;
  totalDebit: number;
  totalCredit: number;
  byRange: Record<string, CategoryRangeCellStats>;
}

export interface AmountSegmentationAnalytics {
  buckets: AmountRangeBucketStats[];
  bankBreakdown: BankAmountSegmentationRow[];
  monthlyBreakdown: MonthlyAmountSegmentationRow[];
  categoryBreakdown: CategoryAmountSegmentationRow[];
  totalTransactions: number;
  totalDebitCount: number;
  totalDebitAmount: number;
  totalCreditCount: number;
  totalCreditAmount: number;
  unassignedCount: number;
}

export interface AmountAnalyticsOptions {
  includeInternalTransfers?: boolean;
  currencyCode?: SupportedCurrencyCode;
  categories?: Category[];
}

export function computeAmountSegmentationAnalytics(
  transactions: Transaction[],
  ranges: AmountRangeDefinition[],
  options: AmountAnalyticsOptions = {}
): AmountSegmentationAnalytics {
  const { includeInternalTransfers = false, currencyCode = 'INR', categories = [] } = options;
  const sortedRanges = sortAmountRanges(ranges);
  const categoryLookup = new Map(categories.map((c) => [c.id, c]));

  const filteredTxs = includeInternalTransfers
    ? transactions
    : transactions.filter((tx) => !tx.isInternalTransfer && tx.classification !== 'internal_transfer');

  const bucketMap = new Map<string, AmountRangeBucketStats>();

  for (const r of sortedRanges) {
    bucketMap.set(r.id, {
      rangeId: r.id,
      rangeName: r.name,
      shortName: getShortRangeName(r.name),
      boundsLabel: formatRangeBounds(r, currencyCode),
      color: r.color,
      minAmount: r.minAmount,
      maxAmount: r.maxAmount,
      isUnassigned: false,
      totalCount: 0,
      totalAmount: 0,
      averageAmount: 0,
      shareOfCountPct: 0,
      debitCount: 0,
      debitTotal: 0,
      debitAverage: 0,
      creditCount: 0,
      creditTotal: 0,
      creditAverage: 0,
      transactions: [],
    });
  }

  const unassignedBucket: AmountRangeBucketStats = {
    rangeId: UNASSIGNED_AMOUNT_RANGE_ID,
    rangeName: 'Outside Configured Ranges',
    shortName: 'Outside Ranges',
    boundsLabel: 'Unmatched / Gap',
    color: '#94a3b8',
    minAmount: 0,
    maxAmount: null,
    isUnassigned: true,
    totalCount: 0,
    totalAmount: 0,
    averageAmount: 0,
    shareOfCountPct: 0,
    debitCount: 0,
    debitTotal: 0,
    debitAverage: 0,
    creditCount: 0,
    creditTotal: 0,
    creditAverage: 0,
    transactions: [],
  };

  const bankMap = new Map<string, BankAmountSegmentationRow>();
  const monthMap = new Map<string, MonthlyAmountSegmentationRow>();
  const categoryMap = new Map<string, CategoryAmountSegmentationRow>();

  let totalDebitCount = 0;
  let totalDebitAmount = 0;
  let totalCreditCount = 0;
  let totalCreditAmount = 0;

  for (const tx of filteredTxs) {
    const absAmount = getTransactionAbsoluteAmount(tx);
    const matched = matchAmountToRange(absAmount, sortedRanges);
    const bucket = matched ? bucketMap.get(matched.id)! : unassignedBucket;

    const debitAmt = Number.isFinite(tx.debit) && tx.debit > 0 ? Math.abs(tx.debit) : 0;
    const creditAmt = Number.isFinite(tx.credit) && tx.credit > 0 ? Math.abs(tx.credit) : 0;

    bucket.totalCount += 1;
    bucket.totalAmount += absAmount;
    if (debitAmt > 0) {
      bucket.debitCount += 1;
      bucket.debitTotal += debitAmt;
      totalDebitCount += 1;
      totalDebitAmount += debitAmt;
    }
    if (creditAmt > 0) {
      bucket.creditCount += 1;
      bucket.creditTotal += creditAmt;
      totalCreditCount += 1;
      totalCreditAmount += creditAmt;
    }
    bucket.transactions.push(tx);

    // Bank-wise accumulation
    const bankKey = tx.bankName || 'Other Bank';
    let bankRow = bankMap.get(bankKey);
    if (!bankRow) {
      bankRow = {
        bankName: bankKey,
        totalCount: 0,
        totalDebit: 0,
        totalCredit: 0,
        byRange: {},
      };
      bankMap.set(bankKey, bankRow);
    }
    bankRow.totalCount += 1;
    bankRow.totalDebit += debitAmt;
    bankRow.totalCredit += creditAmt;

    let bankCell = bankRow.byRange[bucket.rangeId];
    if (!bankCell) {
      bankCell = {
        rangeId: bucket.rangeId,
        rangeName: bucket.rangeName,
        color: bucket.color,
        totalCount: 0,
        totalAmount: 0,
        debitCount: 0,
        debitTotal: 0,
        creditCount: 0,
        creditTotal: 0,
      };
      bankRow.byRange[bucket.rangeId] = bankCell;
    }
    bankCell.totalCount += 1;
    bankCell.totalAmount += absAmount;
    if (debitAmt > 0) {
      bankCell.debitCount += 1;
      bankCell.debitTotal += debitAmt;
    }
    if (creditAmt > 0) {
      bankCell.creditCount += 1;
      bankCell.creditTotal += creditAmt;
    }

    // Monthly accumulation
    const monthKey = (tx.date || '').slice(0, 7);
    if (monthKey.length === 7) {
      let monthRow = monthMap.get(monthKey);
      if (!monthRow) {
        monthRow = {
          month: monthKey,
          totalCount: 0,
          totalDebit: 0,
          totalCredit: 0,
          byRange: {},
        };
        monthMap.set(monthKey, monthRow);
      }
      monthRow.totalCount += 1;
      monthRow.totalDebit += debitAmt;
      monthRow.totalCredit += creditAmt;

      let monthCell = monthRow.byRange[bucket.rangeId];
      if (!monthCell) {
        monthCell = {
          rangeId: bucket.rangeId,
          totalCount: 0,
          totalAmount: 0,
          debitCount: 0,
          debitTotal: 0,
          creditCount: 0,
          creditTotal: 0,
        };
        monthRow.byRange[bucket.rangeId] = monthCell;
      }
      monthCell.totalCount += 1;
      monthCell.totalAmount += absAmount;
      if (debitAmt > 0) {
        monthCell.debitCount += 1;
        monthCell.debitTotal += debitAmt;
      }
      if (creditAmt > 0) {
        monthCell.creditCount += 1;
        monthCell.creditTotal += creditAmt;
      }
    }

    // Category-wise accumulation (strictly independent of financial classification)
    const catKey = tx.categoryId || 'uncategorized';
    const catMeta = categoryLookup.get(catKey);
    let catRow = categoryMap.get(catKey);
    if (!catRow) {
      catRow = {
        categoryId: catKey,
        categoryName: catMeta?.name || (catKey === 'uncategorized' ? 'Uncategorized' : catKey),
        color: catMeta?.color || '#64748b',
        totalCount: 0,
        totalDebit: 0,
        totalCredit: 0,
        byRange: {},
      };
      categoryMap.set(catKey, catRow);
    }
    catRow.totalCount += 1;
    catRow.totalDebit += debitAmt;
    catRow.totalCredit += creditAmt;

    let catCell = catRow.byRange[bucket.rangeId];
    if (!catCell) {
      catCell = {
        rangeId: bucket.rangeId,
        rangeName: bucket.rangeName,
        color: bucket.color,
        totalCount: 0,
        totalAmount: 0,
        debitCount: 0,
        debitTotal: 0,
        creditCount: 0,
        creditTotal: 0,
      };
      catRow.byRange[bucket.rangeId] = catCell;
    }
    catCell.totalCount += 1;
    catCell.totalAmount += absAmount;
    if (debitAmt > 0) {
      catCell.debitCount += 1;
      catCell.debitTotal += debitAmt;
    }
    if (creditAmt > 0) {
      catCell.creditCount += 1;
      catCell.creditTotal += creditAmt;
    }
  }

  const allBuckets: AmountRangeBucketStats[] = Array.from(bucketMap.values());
  if (unassignedBucket.totalCount > 0) {
    allBuckets.push(unassignedBucket);
  }

  const totalTxCount = filteredTxs.length;
  for (const b of allBuckets) {
    b.averageAmount = b.totalCount > 0 ? b.totalAmount / b.totalCount : 0;
    b.debitAverage = b.debitCount > 0 ? b.debitTotal / b.debitCount : 0;
    b.creditAverage = b.creditCount > 0 ? b.creditTotal / b.creditCount : 0;
    b.shareOfCountPct = totalTxCount > 0 ? (b.totalCount / totalTxCount) * 100 : 0;
    b.transactions.sort((a, c) => c.date.localeCompare(a.date));
  }

  const bankBreakdown = Array.from(bankMap.values()).sort(
    (a, b) => b.totalDebit + b.totalCredit - (a.totalDebit + a.totalCredit)
  );

  const monthlyBreakdown = Array.from(monthMap.values()).sort((a, b) =>
    a.month.localeCompare(b.month)
  );

  const categoryBreakdown = Array.from(categoryMap.values()).sort(
    (a, b) => b.totalDebit + b.totalCredit - (a.totalDebit + a.totalCredit)
  );

  return {
    buckets: allBuckets,
    bankBreakdown,
    monthlyBreakdown,
    categoryBreakdown,
    totalTransactions: totalTxCount,
    totalDebitCount,
    totalDebitAmount,
    totalCreditCount,
    totalCreditAmount,
    unassignedCount: unassignedBucket.totalCount,
  };
}
