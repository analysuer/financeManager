import { db } from '../../db/database';
import type {
  ContactGroup,
  ContactGroupType,
  Entity,
  EntityMergeRecord,
} from '../../types/finance';
import { generateId } from '../utils';
import { doesTransactionMatchEntity } from './beneficiaryCore';

export * from './beneficiaryCore';

const DISMISSED_DUPLICATES_META_KEY = 'dismissedDuplicatePairs';

function dedupeTrimmed(values: string[], transform?: (s: string) => string): string[] {
  const seen = new Map<string, string>();
  for (const raw of values) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const val = transform ? transform(trimmed) : trimmed;
    const key = val.toLowerCase();
    if (!seen.has(key)) seen.set(key, val);
  }
  return Array.from(seen.values());
}

/**
 * Links matching transactions to an entity AND cleanly unlinks any transactions
 * previously tied to this entity that no longer match after alias/UPI/account removal.
 * Strictly preserves original transaction records and narrations.
 */
export async function reconcileEntityTransactionLinks(entity: Entity): Promise<{
  linkedCount: number;
  unlinkedCount: number;
}> {
  const allTxs = await db.transactions.toArray();
  const allEntities = await db.entities.toArray();
  const otherEntities = allEntities.filter((e) => e.id !== entity.id);

  let linkedCount = 0;
  let unlinkedCount = 0;

  await db.transaction('rw', [db.transactions], async () => {
    for (const tx of allTxs) {
      if (Boolean(tx.isDemo) !== Boolean(entity.isDemo)) continue;

      const syntheticCheckTx = { ...tx, entityId: undefined };
      const matchesNow = doesTransactionMatchEntity(syntheticCheckTx, entity);

      if (tx.entityId === entity.id && !matchesNow) {
        // Re-check if another entity matches; otherwise unlink cleanly
        const fallback = otherEntities.find((other) =>
          doesTransactionMatchEntity(syntheticCheckTx, other)
        );
        await db.transactions.update(tx.id, { entityId: fallback?.id });
        unlinkedCount++;
      } else if (tx.entityId !== entity.id && !tx.entityId && matchesNow) {
        await db.transactions.update(tx.id, { entityId: entity.id });
        linkedCount++;
      }
    }
  });

  return { linkedCount, unlinkedCount };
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
  accountIdentifiers?: string[];
  groupId?: string;
  defaultCategoryId?: string;
  notes?: string;
  isDemo?: boolean;
}): Promise<{ entity: Entity; linkedCount: number; unlinkedCount: number }> {
  const existing = params.id ? await db.entities.get(params.id) : undefined;
  const cleanName = params.name.trim();
  const cleanAliases = dedupeTrimmed(params.aliases);
  const cleanUpiIds = dedupeTrimmed(params.upiIds, (u) => u.toLowerCase());
  const cleanAccountIds = dedupeTrimmed(params.accountIdentifiers || [], (a) => a.toUpperCase());
  const nowIso = new Date().toISOString();

  const entity: Entity = {
    id: params.id || generateId('ent'),
    name: cleanName,
    entityType: params.entityType,
    aliases: cleanAliases.length > 0 ? cleanAliases : [cleanName],
    upiIds: cleanUpiIds,
    accountIdentifiers: cleanAccountIds,
    groupId: params.groupId || undefined,
    defaultCategoryId: params.defaultCategoryId || undefined,
    notes: params.notes?.trim() || undefined,
    isDemo: existing ? existing.isDemo : (params.isDemo ?? false),
    createdAt: existing?.createdAt || nowIso,
    updatedAt: nowIso,
  };

  await db.entities.put(entity);
  const { linkedCount, unlinkedCount } = await reconcileEntityTransactionLinks(entity);
  return { entity, linkedCount, unlinkedCount };
}

export async function updateEntityIdentifiers(
  entityId: string,
  patch: {
    name?: string;
    entityType?: 'person' | 'merchant' | 'institution';
    aliases?: string[];
    upiIds?: string[];
    accountIdentifiers?: string[];
    groupId?: string | null;
    defaultCategoryId?: string | null;
    notes?: string;
  }
): Promise<{ entity: Entity; linkedCount: number; unlinkedCount: number } | null> {
  const existing = await db.entities.get(entityId);
  if (!existing) return null;

  const updated: Entity = {
    ...existing,
    name: patch.name !== undefined ? patch.name.trim() || existing.name : existing.name,
    entityType: patch.entityType ?? existing.entityType,
    aliases:
      patch.aliases !== undefined
        ? dedupeTrimmed(patch.aliases)
        : existing.aliases,
    upiIds:
      patch.upiIds !== undefined
        ? dedupeTrimmed(patch.upiIds, (u) => u.toLowerCase())
        : existing.upiIds,
    accountIdentifiers:
      patch.accountIdentifiers !== undefined
        ? dedupeTrimmed(patch.accountIdentifiers, (a) => a.toUpperCase())
        : existing.accountIdentifiers || [],
    groupId:
      patch.groupId === null
        ? undefined
        : patch.groupId !== undefined
          ? patch.groupId || undefined
          : existing.groupId,
    defaultCategoryId:
      patch.defaultCategoryId === null
        ? undefined
        : patch.defaultCategoryId !== undefined
          ? patch.defaultCategoryId || undefined
          : existing.defaultCategoryId,
    notes: patch.notes !== undefined ? patch.notes.trim() || undefined : existing.notes,
    updatedAt: new Date().toISOString(),
  };

  await db.entities.put(updated);
  const { linkedCount, unlinkedCount } = await reconcileEntityTransactionLinks(updated);
  return { entity: updated, linkedCount, unlinkedCount };
}

/**
 * Consolidates any combination of tracked Entity records and/or unlinked beneficiary labels
 * into ONE canonical beneficiary, saving a full reversible EntityMergeRecord snapshot so
 * the user can undo the merge cleanly at any time.
 */
export async function consolidateBeneficiaries(params: {
  canonicalName: string;
  entityType: 'person' | 'merchant' | 'institution';
  targetEntityId?: string;
  sourceEntityIds: string[];
  unlinkedLabels: string[];
  aliases: string[];
  upiIds: string[];
  accountIdentifiers: string[];
  groupId?: string;
  defaultCategoryId?: string;
  notes?: string;
  isDemo: boolean;
}): Promise<{ entity: Entity; mergeRecord: EntityMergeRecord; relinkedCount: number }> {
  const nowIso = new Date().toISOString();
  const cleanName = params.canonicalName.trim();

  // Determine target entity (if merging into an existing tracked entity)
  const existingTarget = params.targetEntityId
    ? await db.entities.get(params.targetEntityId)
    : undefined;

  const uniqueSourceIds = Array.from(
    new Set(params.sourceEntityIds.filter((id) => id && id !== existingTarget?.id))
  );
  const removedSources = (await db.entities.bulkGet(uniqueSourceIds)).filter(
    (e): e is Entity => Boolean(e)
  );

  const mergedAliases = dedupeTrimmed([
    cleanName,
    ...params.aliases,
    ...params.unlinkedLabels,
  ]);
  const mergedUpis = dedupeTrimmed(params.upiIds, (u) => u.toLowerCase());
  const mergedAccs = dedupeTrimmed(params.accountIdentifiers, (a) => a.toUpperCase());

  const targetId = existingTarget?.id || generateId('ent');
  const createdNewTarget = !existingTarget;

  const resolvedGroupId =
    params.groupId ||
    existingTarget?.groupId ||
    removedSources.find((s) => s.groupId)?.groupId;

  const resolvedCategoryId =
    params.defaultCategoryId ||
    existingTarget?.defaultCategoryId ||
    removedSources.find((s) => s.defaultCategoryId)?.defaultCategoryId;

  const mergedNotes =
    params.notes?.trim() ||
    existingTarget?.notes ||
    removedSources
      .map((s) => s.notes)
      .filter(Boolean)
      .join(' · ') ||
    undefined;

  const updatedTarget: Entity = {
    id: targetId,
    name: cleanName,
    entityType: params.entityType,
    aliases: mergedAliases.length > 0 ? mergedAliases : [cleanName],
    upiIds: mergedUpis,
    accountIdentifiers: mergedAccs,
    groupId: resolvedGroupId,
    defaultCategoryId: resolvedCategoryId,
    notes: mergedNotes,
    isDemo: existingTarget ? existingTarget.isDemo : params.isDemo,
    createdAt: existingTarget?.createdAt || nowIso,
    updatedAt: nowIso,
  };

  const prevAliasesLower = new Set((existingTarget?.aliases || []).map((a) => a.toLowerCase()));
  const prevUpisLower = new Set((existingTarget?.upiIds || []).map((u) => u.toLowerCase()));
  const prevAccsUpper = new Set(
    (existingTarget?.accountIdentifiers || []).map((a) => a.toUpperCase())
  );

  const addedAliases = updatedTarget.aliases.filter((a) => !prevAliasesLower.has(a.toLowerCase()));
  const addedUpiIds = updatedTarget.upiIds.filter((u) => !prevUpisLower.has(u.toLowerCase()));
  const addedAccountIdentifiers = (updatedTarget.accountIdentifiers || []).filter(
    (a) => !prevAccsUpper.has(a.toUpperCase())
  );

  const sourceIdSet = new Set(removedSources.map((s) => s.id));
  const affectedTransactions: Array<{ txId: string; previousEntityId?: string }> = [];

  const mergeRecord: EntityMergeRecord = {
    id: generateId('merge'),
    targetEntityId: targetId,
    targetNameBefore: existingTarget?.name || cleanName,
    targetNameAfter: cleanName,
    createdNewTarget,
    previousTargetSnapshot: existingTarget ? { ...existingTarget } : undefined,
    removedSourceEntities: removedSources.map((s) => ({ ...s })),
    mergedUnlinkedLabels: dedupeTrimmed(params.unlinkedLabels),
    addedAliases,
    addedUpiIds,
    addedAccountIdentifiers,
    affectedTransactions,
    mergedAt: nowIso,
    isDemo: updatedTarget.isDemo,
  };

  await db.transaction(
    'rw',
    [db.entities, db.transactions, db.entityMergeHistory],
    async () => {
      await db.entities.put(updatedTarget);

      const allTxs = await db.transactions.toArray();
      for (const tx of allTxs) {
        if (Boolean(tx.isDemo) !== Boolean(updatedTarget.isDemo)) continue;

        const fromRemovedSource = Boolean(tx.entityId && sourceIdSet.has(tx.entityId));
        const newlyMatched = !tx.entityId && doesTransactionMatchEntity(tx, updatedTarget);

        if (fromRemovedSource || newlyMatched) {
          affectedTransactions.push({
            txId: tx.id,
            previousEntityId: tx.entityId,
          });
          await db.transactions.update(tx.id, { entityId: targetId });
        }
      }

      if (removedSources.length > 0) {
        await db.entities.bulkDelete(removedSources.map((s) => s.id));
      }

      mergeRecord.affectedTransactions = affectedTransactions;
      await db.entityMergeHistory.put(mergeRecord);
    }
  );

  return {
    entity: updatedTarget,
    mergeRecord,
    relinkedCount: affectedTransactions.length,
  };
}

/**
 * Legacy-compatible wrapper that delegates to consolidateBeneficiaries so all
 * merges are recorded in Merge History and can be undone.
 */
export async function mergeEntities(
  targetEntityId: string,
  sourceEntityIds: string[]
): Promise<number> {
  const target = await db.entities.get(targetEntityId);
  if (!target) return 0;

  const sources = (await db.entities.bulkGet(sourceEntityIds)).filter(
    (e): e is Entity => Boolean(e && e.id !== targetEntityId)
  );
  if (sources.length === 0) return 0;

  const aliases = [
    target.name,
    ...target.aliases,
    ...sources.flatMap((s) => [s.name, ...s.aliases]),
  ];
  const upiIds = [...target.upiIds, ...sources.flatMap((s) => s.upiIds)];
  const accountIdentifiers = [
    ...(target.accountIdentifiers || []),
    ...sources.flatMap((s) => s.accountIdentifiers || []),
  ];

  const { relinkedCount } = await consolidateBeneficiaries({
    canonicalName: target.name,
    entityType: target.entityType,
    targetEntityId: target.id,
    sourceEntityIds: sources.map((s) => s.id),
    unlinkedLabels: [],
    aliases,
    upiIds,
    accountIdentifiers,
    groupId: target.groupId,
    defaultCategoryId: target.defaultCategoryId,
    notes: target.notes,
    isDemo: target.isDemo,
  });

  return relinkedCount;
}

/**
 * Reverses a previous beneficiary merge atomically:
 * - Restores target entity to its pre-merge snapshot (or deletes it if it was created by the merge).
 * - Restores all previously merged source entities.
 * - Restores exact pre-merge entityId on every affected transaction.
 */
export async function undoEntityMerge(mergeRecordId: string): Promise<{
  restoredEntities: number;
  revertedTransactions: number;
}> {
  const record = await db.entityMergeHistory.get(mergeRecordId);
  if (!record || record.undoneAt) {
    return { restoredEntities: 0, revertedTransactions: 0 };
  }

  let restoredEntities = 0;
  let revertedTransactions = 0;

  await db.transaction(
    'rw',
    [db.entities, db.transactions, db.entityMergeHistory],
    async () => {
      if (record.createdNewTarget) {
        await db.entities.delete(record.targetEntityId);
      } else if (record.previousTargetSnapshot) {
        await db.entities.put(record.previousTargetSnapshot);
        restoredEntities++;
      }

      if (record.removedSourceEntities.length > 0) {
        await db.entities.bulkPut(record.removedSourceEntities);
        restoredEntities += record.removedSourceEntities.length;
      }

      for (const item of record.affectedTransactions) {
        const tx = await db.transactions.get(item.txId);
        if (!tx) continue;
        await db.transactions.update(item.txId, {
          entityId: item.previousEntityId,
        });
        revertedTransactions++;
      }

      await db.entityMergeHistory.update(record.id, {
        undoneAt: new Date().toISOString(),
      });
    }
  );

  return { restoredEntities, revertedTransactions };
}

/**
 * Splits chosen aliases, UPI IDs, and/or account identifiers out of an existing
 * consolidated beneficiary into a brand-new separate beneficiary profile,
 * automatically reassigning matching historical transactions without deleting or
 * altering original transactions.
 */
export async function splitAliasesFromEntity(params: {
  sourceEntityId: string;
  newName: string;
  newEntityType: 'person' | 'merchant' | 'institution';
  aliasesToSplit: string[];
  upiIdsToSplit: string[];
  accountIdentifiersToSplit: string[];
  keepInSameGroup?: boolean;
}): Promise<{ sourceEntity: Entity; newEntity: Entity; movedTransactions: number } | null> {
  const source = await db.entities.get(params.sourceEntityId);
  if (!source) return null;

  const splitAliasLower = new Set(params.aliasesToSplit.map((a) => a.trim().toLowerCase()).filter(Boolean));
  const splitUpiLower = new Set(params.upiIdsToSplit.map((u) => u.trim().toLowerCase()).filter(Boolean));
  const splitAccUpper = new Set(
    params.accountIdentifiersToSplit.map((a) => a.trim().toUpperCase()).filter(Boolean)
  );

  const remainingAliases = source.aliases.filter(
    (a) => !splitAliasLower.has(a.trim().toLowerCase())
  );
  const remainingUpis = source.upiIds.filter(
    (u) => !splitUpiLower.has(u.trim().toLowerCase())
  );
  const remainingAccs = (source.accountIdentifiers || []).filter(
    (a) => !splitAccUpper.has(a.trim().toUpperCase())
  );

  const nowIso = new Date().toISOString();
  const cleanNewName = params.newName.trim();

  const updatedSource: Entity = {
    ...source,
    aliases: remainingAliases.length > 0 ? remainingAliases : [source.name],
    upiIds: remainingUpis,
    accountIdentifiers: remainingAccs,
    updatedAt: nowIso,
  };

  const newEntityAliases = dedupeTrimmed([
    cleanNewName,
    ...params.aliasesToSplit,
  ]);

  const newEntity: Entity = {
    id: generateId('ent'),
    name: cleanNewName,
    entityType: params.newEntityType,
    aliases: newEntityAliases.length > 0 ? newEntityAliases : [cleanNewName],
    upiIds: dedupeTrimmed(params.upiIdsToSplit, (u) => u.toLowerCase()),
    accountIdentifiers: dedupeTrimmed(params.accountIdentifiersToSplit, (a) => a.toUpperCase()),
    groupId: params.keepInSameGroup ? source.groupId : undefined,
    defaultCategoryId: source.defaultCategoryId,
    isDemo: source.isDemo,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  let movedTransactions = 0;

  await db.transaction('rw', [db.entities, db.transactions], async () => {
    await db.entities.put(updatedSource);
    await db.entities.put(newEntity);

    const allTxs = await db.transactions.toArray();
    for (const tx of allTxs) {
      if (Boolean(tx.isDemo) !== Boolean(source.isDemo)) continue;

      const syntheticTx = { ...tx, entityId: undefined };
      const matchesNew = doesTransactionMatchEntity(syntheticTx, newEntity);
      const matchesSource = doesTransactionMatchEntity(syntheticTx, updatedSource);

      if (tx.entityId === source.id) {
        if (matchesNew && !matchesSource) {
          await db.transactions.update(tx.id, { entityId: newEntity.id });
          movedTransactions++;
        } else if (matchesNew && matchesSource) {
          // If both match (e.g. split specific UPI ID that still has generic name), prefer the newly split identity when UPI/account/exact beneficiary matches
          const txBenef = tx.beneficiary.trim().toLowerCase();
          const txUpi = (tx.upiId || '').trim().toLowerCase();
          if (
            (txUpi && splitUpiLower.has(txUpi)) ||
            splitAliasLower.has(txBenef)
          ) {
            await db.transactions.update(tx.id, { entityId: newEntity.id });
            movedTransactions++;
          }
        }
      } else if (!tx.entityId && matchesNew) {
        await db.transactions.update(tx.id, { entityId: newEntity.id });
        movedTransactions++;
      }
    }
  });

  return {
    sourceEntity: updatedSource,
    newEntity,
    movedTransactions,
  };
}

// ---------------------------------------------------------------------------
// Family & Contact Groups CRUD
// ---------------------------------------------------------------------------

export async function createOrUpdateContactGroup(params: {
  id?: string;
  name: string;
  groupType: ContactGroupType;
  notes?: string;
  memberEntityIds?: string[];
  isDemo: boolean;
}): Promise<ContactGroup> {
  const existing = params.id ? await db.contactGroups.get(params.id) : undefined;
  const nowIso = new Date().toISOString();

  const group: ContactGroup = {
    id: params.id || generateId('grp'),
    name: params.name.trim(),
    groupType: params.groupType,
    notes: params.notes?.trim() || undefined,
    isDemo: existing ? existing.isDemo : params.isDemo,
    createdAt: existing?.createdAt || nowIso,
    updatedAt: nowIso,
  };

  await db.transaction('rw', [db.contactGroups, db.entities], async () => {
    await db.contactGroups.put(group);

    if (params.memberEntityIds !== undefined) {
      const targetMemberSet = new Set(params.memberEntityIds);
      const allEntities = await db.entities.toArray();
      for (const ent of allEntities) {
        if (targetMemberSet.has(ent.id) && ent.groupId !== group.id) {
          await db.entities.update(ent.id, { groupId: group.id, updatedAt: nowIso });
        } else if (!targetMemberSet.has(ent.id) && ent.groupId === group.id) {
          await db.entities.update(ent.id, { groupId: undefined, updatedAt: nowIso });
        }
      }
    }
  });

  return group;
}

export async function deleteContactGroup(groupId: string): Promise<void> {
  const nowIso = new Date().toISOString();
  await db.transaction('rw', [db.contactGroups, db.entities], async () => {
    const members = await db.entities.where('groupId').equals(groupId).toArray();
    for (const m of members) {
      await db.entities.update(m.id, { groupId: undefined, updatedAt: nowIso });
    }
    await db.contactGroups.delete(groupId);
  });
}

export async function assignEntityToGroup(
  entityId: string,
  groupId: string | undefined
): Promise<void> {
  await db.entities.update(entityId, {
    groupId: groupId || undefined,
    updatedAt: new Date().toISOString(),
  });
}

// ---------------------------------------------------------------------------
// Dismissed Duplicate Suggestion Pairs Persistence
// ---------------------------------------------------------------------------

export async function getDismissedDuplicateKeys(): Promise<string[]> {
  const record = await db.appMeta.get(DISMISSED_DUPLICATES_META_KEY);
  return Array.isArray(record?.value) ? (record.value as string[]) : [];
}

export async function dismissDuplicatePairs(pairKeys: string[]): Promise<void> {
  const existing = await getDismissedDuplicateKeys();
  const next = Array.from(new Set([...existing, ...pairKeys]));
  await db.appMeta.put({ key: DISMISSED_DUPLICATES_META_KEY, value: next });
}

export async function clearDismissedDuplicatePairs(): Promise<void> {
  await db.appMeta.put({ key: DISMISSED_DUPLICATES_META_KEY, value: [] });
}
