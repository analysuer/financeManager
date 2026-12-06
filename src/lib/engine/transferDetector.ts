import { db } from '../../db/database';
import type { Transaction, TransferSuggestion } from '../../types/finance';
import { daysBetweenIso, generateId } from '../utils';

export interface TransferDetectionResult {
  newSuggestions: number;
  totalPending: number;
}

/**
 * Detects potential internal transfers across the user's own bank accounts using:
 * - Different accounts (source !== destination)
 * - Opposite direction (debit in Account A, credit in Account B)
 * - Exact amount match
 * - Date proximity (within 3 days)
 * - UTR / Reference number match
 * - Narration self-transfer hints
 */
export async function detectInternalTransfers(): Promise<TransferDetectionResult> {
  const [transactions, existingSuggestions] = await Promise.all([
    db.transactions.toArray(),
    db.transferSuggestions.toArray(),
  ]);

  const existingPairKeys = new Set(
    existingSuggestions.map((s) => `${s.debitTxId}::${s.creditTxId}`)
  );

  // Legs already covered by an active pending or confirmed suggestion should not be double-suggested
  const usedDebits = new Set<string>(
    existingSuggestions
      .filter((s) => s.status === 'pending' || s.status === 'confirmed')
      .map((s) => s.debitTxId)
  );
  const usedCredits = new Set<string>(
    existingSuggestions
      .filter((s) => s.status === 'pending' || s.status === 'confirmed')
      .map((s) => s.creditTxId)
  );

  // Exclude already confirmed internal transfer transactions
  const debits = transactions.filter(
    (t) => t.debit > 0 && !t.isInternalTransfer && !usedDebits.has(t.id)
  );
  const credits = transactions.filter(
    (t) => t.credit > 0 && !t.isInternalTransfer && !usedCredits.has(t.id)
  );

  const newSuggestions: TransferSuggestion[] = [];

  for (const dTx of debits) {
    let bestCandidate: { cTx: Transaction; score: number; reasons: string[]; dayDiff: number } | null = null;

    for (const cTx of credits) {
      if (usedCredits.has(cTx.id)) continue;
      if (Boolean(dTx.isDemo) !== Boolean(cTx.isDemo)) continue; // Never pair demo with real transactions
      if (dTx.accountId === cTx.accountId) continue; // Must be between different own accounts
      if (Math.abs(dTx.debit - cTx.credit) > 0.01) continue; // Must match exact amount

      const dayDiff = daysBetweenIso(dTx.date, cTx.date);
      if (dayDiff > 3) continue;

      const pairKey = `${dTx.id}::${cTx.id}`;
      if (existingPairKeys.has(pairKey)) continue;

      let score = 40; // Exact amount across own accounts
      const reasons: string[] = ['Exact amount match across own accounts'];

      if (dayDiff === 0) {
        score += 25;
        reasons.push('Same transaction date');
      } else {
        score += dayDiff === 1 ? 15 : 8;
        reasons.push(`Within ${dayDiff} day${dayDiff > 1 ? 's' : ''}`);
      }

      if (dTx.referenceNo && cTx.referenceNo && dTx.referenceNo === cTx.referenceNo) {
        score += 35;
        reasons.push(`Matching UTR / Ref (${dTx.referenceNo})`);
      }

      const combinedNarr = `${dTx.originalNarration} ${cTx.originalNarration}`.toUpperCase();
      if (/\b(SELF|OWN A\/C|OWN ACCOUNT|INTERNAL|SAVINGS TRANSFER|SWEEP)\b/.test(combinedNarr)) {
        score += 15;
        reasons.push('Self-transfer keywords in narration');
      }

      const bankHintMatch =
        dTx.originalNarration.toUpperCase().includes(cTx.bankName.split(' ')[0].toUpperCase()) ||
        cTx.originalNarration.toUpperCase().includes(dTx.bankName.split(' ')[0].toUpperCase());
      if (bankHintMatch) {
        score += 10;
        reasons.push('Counterparty bank name matches destination/source account');
      }

      const cappedScore = Math.min(100, score);
      if (!bestCandidate || cappedScore > bestCandidate.score) {
        bestCandidate = { cTx, score: cappedScore, reasons, dayDiff };
      }
    }

    if (bestCandidate && bestCandidate.score >= 55) {
      usedCredits.add(bestCandidate.cTx.id);
      usedDebits.add(dTx.id);
      newSuggestions.push({
        id: generateId('xfer'),
        debitTxId: dTx.id,
        creditTxId: bestCandidate.cTx.id,
        amount: dTx.debit,
        dateDiffDays: bestCandidate.dayDiff,
        matchScore: bestCandidate.score,
        matchReasons: bestCandidate.reasons,
        status: 'pending',
        createdAt: new Date().toISOString(),
      });
    }
  }

  if (newSuggestions.length > 0) {
    await db.transferSuggestions.bulkPut(newSuggestions);
  }

  const totalPending = await db.transferSuggestions.where('status').equals('pending').count();
  return { newSuggestions: newSuggestions.length, totalPending };
}

export async function confirmInternalTransfer(suggestionId: string): Promise<void> {
  const suggestion = await db.transferSuggestions.get(suggestionId);
  if (!suggestion) return;

  const pairId = generateId('pair');
  await db.transaction('rw', [db.transferSuggestions, db.transactions], async () => {
    await db.transferSuggestions.update(suggestionId, { status: 'confirmed' });
    await db.transactions.update(suggestion.debitTxId, {
      isInternalTransfer: true,
      transferPairId: pairId,
      classification: 'internal_transfer',
      classificationStatus: 'manual',
      suggestedClassification: undefined,
      classificationReason: 'Confirmed internal transfer between own accounts',
      categoryId: 'cat_transfer',
      subcategory: 'Self Account Transfer',
      categoryConfidence: 'manual',
      confidenceScore: 100,
      matchReason: 'Confirmed internal self-transfer',
      suggestedCategoryId: undefined,
      suggestedRuleId: undefined,
    });
    await db.transactions.update(suggestion.creditTxId, {
      isInternalTransfer: true,
      transferPairId: pairId,
      classification: 'internal_transfer',
      classificationStatus: 'manual',
      suggestedClassification: undefined,
      classificationReason: 'Confirmed internal transfer between own accounts',
      categoryId: 'cat_transfer',
      subcategory: 'Self Account Transfer',
      categoryConfidence: 'manual',
      confidenceScore: 100,
      matchReason: 'Confirmed internal self-transfer',
      suggestedCategoryId: undefined,
      suggestedRuleId: undefined,
    });
  });
}

export async function rejectInternalTransfer(suggestionId: string): Promise<void> {
  await db.transferSuggestions.update(suggestionId, { status: 'rejected' });
}

export async function undoConfirmedTransfer(suggestionId: string): Promise<void> {
  const suggestion = await db.transferSuggestions.get(suggestionId);
  if (!suggestion) return;

  await db.transaction('rw', [db.transferSuggestions, db.transactions], async () => {
    await db.transferSuggestions.update(suggestionId, { status: 'pending' });
    const resetPatch = {
      isInternalTransfer: false,
      transferPairId: undefined,
      classification: 'unclassified' as const,
      classificationStatus: 'review' as const,
      suggestedClassification: undefined,
      classificationReason: 'Reverted from internal transfer — review classification',
      categoryId: undefined,
      subcategory: undefined,
      categoryConfidence: 'uncategorized' as const,
      confidenceScore: undefined,
      matchReason: undefined,
      suggestedCategoryId: undefined,
      suggestedRuleId: undefined,
    };
    await db.transactions.update(suggestion.debitTxId, resetPatch);
    await db.transactions.update(suggestion.creditTxId, resetPatch);
  });
}
