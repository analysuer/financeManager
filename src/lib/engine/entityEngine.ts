import { db } from '../../db/database';
import type { BankAccount, Entity, Transaction } from '../../types/finance';
import { generateId } from '../utils';

export interface EntityMetrics {
  entity: Entity;
  totalPaid: number;
  totalReceived: number;
  netFlow: number;
  transactionCount: number;
  lastTransactionDate: string;
  bankBreakdown: Array<{
    accountId: string;
    bankName: string;
    accountName: string;
    paid: number;
    received: number;
    count: number;
  }>;
  monthlyTrend: Array<{ month: string; paid: number; received: number }>;
  transactions: Transaction[];
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchesAliasSafely(text: string, alias: string, strictBoundary: boolean): boolean {
  if (!text || !alias) return false;
  if (!strictBoundary) return text.includes(alias);
  // Require token boundaries (non-alphanumeric boundaries) so e.g. "ram" never matches "instagram"
  const re = new RegExp(`(^|[^a-z0-9])${escapeRegExp(alias)}([^a-z0-9]|$)`, 'i');
  return re.test(text);
}

export function doesTransactionMatchEntity(tx: Transaction, entity: Entity): boolean {
  if (tx.entityId === entity.id) return true;
  if (Boolean(tx.isDemo) !== Boolean(entity.isDemo)) return false;

  // Match exact UPI ID
  if (tx.upiId && entity.upiIds.some((u) => u.toLowerCase() === tx.upiId!.toLowerCase())) {
    return true;
  }

  // Match explicit aliases (word-boundary guarded for person profiles or short aliases < 5 chars)
  const txBenef = tx.beneficiary.trim().toLowerCase();
  const txOrig = tx.originalNarration.toLowerCase();
  const txDesc = tx.description.toLowerCase();

  for (const rawAlias of entity.aliases) {
    const alias = rawAlias.trim().toLowerCase();
    if (!alias) continue;
    const strictBoundary = entity.entityType === 'person' || alias.length < 5;
    if (
      txBenef === alias ||
      matchesAliasSafely(txOrig, alias, strictBoundary) ||
      matchesAliasSafely(txDesc, alias, strictBoundary)
    ) {
      return true;
    }
  }

  return false;
}

export async function linkTransactionsToEntity(entity: Entity): Promise<number> {
  const allTxs = await db.transactions.toArray();
  let linkedCount = 0;

  await db.transaction('rw', [db.transactions], async () => {
    for (const tx of allTxs) {
      if (tx.entityId === entity.id) continue;
      if (Boolean(tx.isDemo) !== Boolean(entity.isDemo)) continue;
      if (doesTransactionMatchEntity(tx, entity)) {
        await db.transactions.update(tx.id, { entityId: entity.id });
        linkedCount++;
      }
    }
  });

  return linkedCount;
}

export async function createOrUpdateEntity(params: {
  id?: string;
  name: string;
  entityType: 'person' | 'merchant' | 'institution';
  aliases: string[];
  upiIds: string[];
  defaultCategoryId?: string;
  notes?: string;
  isDemo?: boolean;
}): Promise<{ entity: Entity; linkedCount: number }> {
  const cleanAliases = Array.from(
    new Set(params.aliases.map((a) => a.trim()).filter(Boolean))
  );
  const cleanUpiIds = Array.from(
    new Set(params.upiIds.map((u) => u.trim().toLowerCase()).filter(Boolean))
  );

  const entity: Entity = {
    id: params.id || generateId('ent'),
    name: params.name.trim(),
    entityType: params.entityType,
    aliases: cleanAliases.length > 0 ? cleanAliases : [params.name.trim()],
    upiIds: cleanUpiIds,
    defaultCategoryId: params.defaultCategoryId,
    notes: params.notes?.trim() || undefined,
    isDemo: params.isDemo ?? false,
    createdAt: new Date().toISOString(),
  };

  await db.entities.put(entity);
  const linkedCount = await linkTransactionsToEntity(entity);
  return { entity, linkedCount };
}

export async function mergeEntities(targetEntityId: string, sourceEntityIds: string[]): Promise<number> {
  const target = await db.entities.get(targetEntityId);
  if (!target) return 0;

  const sources = (await db.entities.bulkGet(sourceEntityIds)).filter(
    (e): e is Entity => Boolean(e && e.id !== targetEntityId)
  );
  if (sources.length === 0) return 0;

  const mergedAliases = new Set<string>([target.name, ...target.aliases]);
  const mergedUpis = new Set<string>(target.upiIds);

  for (const src of sources) {
    mergedAliases.add(src.name);
    src.aliases.forEach((a) => mergedAliases.add(a));
    src.upiIds.forEach((u) => mergedUpis.add(u));
  }

  const updatedTarget: Entity = {
    ...target,
    aliases: Array.from(mergedAliases),
    upiIds: Array.from(mergedUpis),
  };

  let relinked = 0;
  const sourceIdSet = new Set(sources.map((s) => s.id));

  await db.transaction('rw', [db.entities, db.transactions], async () => {
    await db.entities.put(updatedTarget);
    const allTxs = await db.transactions.toArray();
    for (const tx of allTxs) {
      if (tx.entityId && sourceIdSet.has(tx.entityId)) {
        await db.transactions.update(tx.id, { entityId: targetEntityId });
        relinked++;
      } else if (!tx.entityId && doesTransactionMatchEntity(tx, updatedTarget)) {
        await db.transactions.update(tx.id, { entityId: targetEntityId });
        relinked++;
      }
    }
    await db.entities.bulkDelete(sources.map((s) => s.id));
  });

  return relinked;
}

export function computeEntityMetrics(
  entity: Entity,
  transactions: Transaction[],
  accounts: BankAccount[]
): EntityMetrics {
  const accountMap = new Map(accounts.map((a) => [a.id, a]));
  const matching = transactions
    .filter((tx) => !tx.isInternalTransfer && doesTransactionMatchEntity(tx, entity))
    .sort((a, b) => b.date.localeCompare(a.date));

  let totalPaid = 0;
  let totalReceived = 0;
  const bankAgg = new Map<
    string,
    { accountId: string; bankName: string; accountName: string; paid: number; received: number; count: number }
  >();
  const monthAgg = new Map<string, { month: string; paid: number; received: number }>();

  for (const tx of matching) {
    totalPaid += tx.debit;
    totalReceived += tx.credit;

    const acc = accountMap.get(tx.accountId);
    const bankKey = tx.accountId;
    const existingBank = bankAgg.get(bankKey) || {
      accountId: tx.accountId,
      bankName: tx.bankName,
      accountName: acc?.customName || tx.bankName,
      paid: 0,
      received: 0,
      count: 0,
    };
    existingBank.paid += tx.debit;
    existingBank.received += tx.credit;
    existingBank.count += 1;
    bankAgg.set(bankKey, existingBank);

    const monthKey = tx.date.slice(0, 7);
    const existingMonth = monthAgg.get(monthKey) || { month: monthKey, paid: 0, received: 0 };
    existingMonth.paid += tx.debit;
    existingMonth.received += tx.credit;
    monthAgg.set(monthKey, existingMonth);
  }

  return {
    entity,
    totalPaid,
    totalReceived,
    netFlow: totalReceived - totalPaid,
    transactionCount: matching.length,
    lastTransactionDate: matching[0]?.date || '',
    bankBreakdown: Array.from(bankAgg.values()).sort((a, b) => b.paid + b.received - (a.paid + a.received)),
    monthlyTrend: Array.from(monthAgg.values()).sort((a, b) => a.month.localeCompare(b.month)),
    transactions: matching,
  };
}

/**
 * Extracts unlinked beneficiaries/aliases from transactions so the user can quickly
 * promote or merge them into People & Merchants profiles.
 */
export function getUnlinkedCounterparties(
  transactions: Transaction[],
  entities: Entity[]
): Array<{
  beneficiary: string;
  upiIds: string[];
  sampleNarration: string;
  totalPaid: number;
  totalReceived: number;
  count: number;
}> {
  const map = new Map<
    string,
    {
      beneficiary: string;
      upiIds: Set<string>;
      sampleNarration: string;
      totalPaid: number;
      totalReceived: number;
      count: number;
    }
  >();

  for (const tx of transactions) {
    if (tx.isInternalTransfer) continue;
    const isLinked = entities.some((e) => doesTransactionMatchEntity(tx, e));
    if (isLinked) continue;

    const key = tx.beneficiary.trim().toLowerCase();
    if (!key || key === 'unknown') continue;

    const entry = map.get(key) || {
      beneficiary: tx.beneficiary.trim(),
      upiIds: new Set<string>(),
      sampleNarration: tx.originalNarration,
      totalPaid: 0,
      totalReceived: 0,
      count: 0,
    };
    if (tx.upiId) entry.upiIds.add(tx.upiId);
    entry.totalPaid += tx.debit;
    entry.totalReceived += tx.credit;
    entry.count += 1;
    map.set(key, entry);
  }

  return Array.from(map.values())
    .map((v) => ({
      beneficiary: v.beneficiary,
      upiIds: Array.from(v.upiIds),
      sampleNarration: v.sampleNarration,
      totalPaid: v.totalPaid,
      totalReceived: v.totalReceived,
      count: v.count,
    }))
    .sort((a, b) => b.totalPaid + b.totalReceived - (a.totalPaid + a.totalReceived));
}
