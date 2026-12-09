import type { Entity, Transaction } from '../../types/finance';
import { getTransactionActualExpense, isInternalTransferTx } from './accountingEngine';
import { resolveTransactionEntity } from './beneficiaryCore';
import { isLikelyMerchantName } from '../parser/narrationParser';

export interface SplitExpenseItem {
  key: string;
  name: string;
  entityId?: string;
  entityType: 'person' | 'merchant';
  isDirectoryConfirmed: boolean;
  amount: number;
  count: number;
  aliasCount: number;
  sampleUpiIds: string[];
  monthlyTotals: Record<string, number>;
  yearlyTotals: Record<string, number>;
}

export interface SplitActualExpenseResult {
  topMerchants: SplitExpenseItem[];
  topPersons: SplitExpenseItem[];
  allMerchantPeriods: { months: string[]; years: string[] };
  allPersonPeriods: { months: string[]; years: string[] };
}

/**
 * Pure deterministic classifier for separating confirmed Actual Expense transactions
 * into Merchants (businesses/shops/service providers) vs Persons (individuals).
 *
 * Strict classification rules:
 * 1. Confirmed Actual Expense transactions ONLY (`getTransactionActualExpense(tx) > 0`),
 *    strictly excluding internal transfers, loan disbursements, loan principal repayments,
 *    investments, and unclassified transactions.
 * 2. Consolidates aliases via `resolveTransactionEntity` BEFORE computing totals.
 * 3. Respects the existing beneficiary directory's `entityType` first (`person` vs `merchant`/`institution`).
 * 4. For unlinked beneficiaries, inspects ONLY the cleaned `beneficiary` name (NEVER narration keywords
 *    so a person like "Ramesh" with narration "shop rent" is never misclassified as a merchant).
 */
export function computeSplitActualExpenseRankings(
  transactions: Transaction[],
  entities: Entity[],
  options?: {
    dateFrom?: string;
    dateTo?: string;
    bankName?: string;
    accountId?: string;
    limit?: number;
  }
): SplitActualExpenseResult {
  const { dateFrom, dateTo, bankName = 'all', accountId = 'all', limit = 10 } = options || {};
  const entityMap = new Map(entities.map((e) => [e.id, e]));

  const merchantMap = new Map<string, SplitExpenseItem>();
  const personMap = new Map<string, SplitExpenseItem>();
  const merchantMonthSet = new Set<string>();
  const merchantYearSet = new Set<string>();
  const personMonthSet = new Set<string>();
  const personYearSet = new Set<string>();

  for (const tx of transactions) {
    if (isInternalTransferTx(tx)) continue;
    if (accountId !== 'all' && tx.accountId !== accountId) continue;
    if (bankName !== 'all' && tx.bankName !== bankName) continue;
    if (dateFrom && tx.date < dateFrom) continue;
    if (dateTo && tx.date > dateTo) continue;

    // Confirmed Actual Expense ONLY (actual_expense + bank_charges; excludes loans, investments, transfers, unclassified)
    const expenseAmt = getTransactionActualExpense(tx);
    if (expenseAmt <= 0) continue;

    const ent = resolveTransactionEntity(tx, entities, entityMap);
    const label = (ent?.name || tx.beneficiary || 'Unknown').trim();
    const key = ent ? `ent:${ent.id}` : `unlinked:${label.toLowerCase()}`;

    // Strictly respect directory entityType first; when unlinked, check ONLY beneficiary name (never raw narration!)
    const resolvedKind: 'person' | 'merchant' = ent
      ? ent.entityType === 'person'
        ? 'person'
        : 'merchant'
      : isLikelyMerchantName(label)
        ? 'merchant'
        : 'person';

    const targetMap = resolvedKind === 'merchant' ? merchantMap : personMap;
    let item = targetMap.get(key);
    if (!item) {
      item = {
        key,
        name: label,
        entityId: ent?.id,
        entityType: resolvedKind,
        isDirectoryConfirmed: Boolean(ent),
        amount: 0,
        count: 0,
        aliasCount: ent ? ent.aliases.length : 0,
        sampleUpiIds: [],
        monthlyTotals: {},
        yearlyTotals: {},
      };
      targetMap.set(key, item);
    }

    item.amount += expenseAmt;
    item.count += 1;
    if (tx.upiId && !item.sampleUpiIds.includes(tx.upiId)) {
      item.sampleUpiIds.push(tx.upiId);
    }

    const ym = tx.date.slice(0, 7);
    const yr = tx.date.slice(0, 4);
    if (ym.length === 7) {
      item.monthlyTotals[ym] = (item.monthlyTotals[ym] || 0) + expenseAmt;
      if (resolvedKind === 'merchant') merchantMonthSet.add(ym);
      else personMonthSet.add(ym);
    }
    if (yr.length === 4) {
      item.yearlyTotals[yr] = (item.yearlyTotals[yr] || 0) + expenseAmt;
      if (resolvedKind === 'merchant') merchantYearSet.add(yr);
      else personYearSet.add(yr);
    }
  }

  const topMerchants = Array.from(merchantMap.values())
    .sort((a, b) => b.amount - a.amount)
    .slice(0, limit);

  const topPersons = Array.from(personMap.values())
    .sort((a, b) => b.amount - a.amount)
    .slice(0, limit);

  return {
    topMerchants,
    topPersons,
    allMerchantPeriods: {
      months: Array.from(merchantMonthSet).sort(),
      years: Array.from(merchantYearSet).sort(),
    },
    allPersonPeriods: {
      months: Array.from(personMonthSet).sort(),
      years: Array.from(personYearSet).sort(),
    },
  };
}
