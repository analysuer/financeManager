import { db } from '../../db/database';
import type {
  FinancialClassification,
  LoanRecord,
  LoanRepayment,
  LoanStatus,
  Transaction,
} from '../../types/finance';
import { generateId } from '../utils';
import {
  computeLoanSummary,
  inferTransactionClassification,
} from './accountingEngine';

/**
 * Safely migrates existing transactions in IndexedDB that lack a FinancialClassification.
 * Strictly preserves all user-approved ('manual') classifications and never alters
 * original bank narrations, amounts, or dates.
 */
export async function migrateExistingTransactionClassifications(): Promise<number> {
  const allTxs = await db.transactions.toArray();
  const updates: Array<{ id: string; patch: Partial<Transaction> }> = [];

  for (const tx of allTxs) {
    if (tx.classification && tx.classificationStatus === 'manual') continue;
    if (tx.classification && tx.classificationStatus) continue;

    const inferred = inferTransactionClassification(tx);
    updates.push({
      id: tx.id,
      patch: {
        classification: tx.classification || inferred.classification,
        classificationStatus: tx.classificationStatus || inferred.classificationStatus,
        suggestedClassification: inferred.suggestedClassification,
        classificationReason: tx.classificationReason || inferred.classificationReason,
      },
    });
  }

  if (updates.length === 0) return 0;

  await db.transaction('rw', [db.transactions], async () => {
    for (const u of updates) {
      await db.transactions.update(u.id, u.patch);
    }
  });

  return updates.length;
}

/**
 * Reclassifies a single transaction as a user-approved ('manual') financial classification.
 */
export async function updateTransactionClassification(
  txId: string,
  classification: FinancialClassification,
  options?: {
    loanId?: string | null;
    loanRepaymentPrincipal?: number;
    loanRepaymentInterest?: number;
    categoryId?: string | null;
    reason?: string;
  }
): Promise<void> {
  const tx = await db.transactions.get(txId);
  if (!tx) return;

  const isTransfer = classification === 'internal_transfer';
  const patch: Partial<Transaction> = {
    classification,
    classificationStatus: 'manual',
    suggestedClassification: undefined,
    classificationReason: options?.reason || 'Manually classified by user',
    isInternalTransfer: isTransfer,
  };

  if (options?.loanId !== undefined) {
    patch.loanId = options.loanId || undefined;
  }
  if (options?.loanRepaymentPrincipal !== undefined) {
    patch.loanRepaymentPrincipal = options.loanRepaymentPrincipal;
  }
  if (options?.loanRepaymentInterest !== undefined) {
    patch.loanRepaymentInterest = options.loanRepaymentInterest;
  }
  if (options?.categoryId !== undefined) {
    if (options.categoryId) {
      patch.categoryId = options.categoryId;
      patch.categoryConfidence = 'manual';
      patch.confidenceScore = 100;
      patch.matchReason = 'Assigned with financial treatment';
      patch.suggestedCategoryId = undefined;
      patch.suggestedRuleId = undefined;
    } else {
      patch.categoryId = undefined;
      patch.subcategory = undefined;
      patch.categoryConfidence = 'uncategorized';
      patch.confidenceScore = undefined;
      patch.suggestedCategoryId = undefined;
      patch.suggestedRuleId = undefined;
    }
  } else {
    if (classification === 'internal_transfer' && !tx.categoryId) {
      patch.categoryId = 'cat_transfer';
    }
    if (classification === 'bank_charges' && !tx.categoryId) {
      patch.categoryId = 'cat_charges';
    }
  }

  await db.transactions.update(txId, patch);
}

/**
 * Bulk reclassifies multiple transactions as user-approved ('manual').
 * Optionally applies a category if explicitly provided by the user (never required).
 */
export async function bulkUpdateTransactionClassification(
  txIds: string[],
  classification: FinancialClassification,
  options?: { categoryId?: string; reason?: string }
): Promise<number> {
  if (txIds.length === 0) return 0;
  const isTransfer = classification === 'internal_transfer';

  await db.transaction('rw', [db.transactions], async () => {
    for (const id of txIds) {
      const patch: Partial<Transaction> = {
        classification,
        classificationStatus: 'manual',
        suggestedClassification: undefined,
        classificationReason: options?.reason || 'Bulk classified by user',
        isInternalTransfer: isTransfer,
      };
      if (options?.categoryId) {
        patch.categoryId = options.categoryId;
        patch.categoryConfidence = 'manual';
        patch.confidenceScore = 100;
        patch.matchReason = 'Bulk assigned with financial treatment';
        patch.suggestedCategoryId = undefined;
        patch.suggestedRuleId = undefined;
      }
      await db.transactions.update(id, patch);
    }
  });

  return txIds.length;
}

/**
 * Approves a pending classification suggestion from the review queue.
 */
export async function approveSuggestedClassification(tx: Transaction): Promise<boolean> {
  const target = tx.suggestedClassification || tx.classification;
  if (!target || target === 'unclassified') return false;

  await updateTransactionClassification(tx.id, target, {
    reason: 'Approved from classification review queue',
  });
  return true;
}

// ---------------------------------------------------------------------------
// Loan Management CRUD & Repayment Linking
// ---------------------------------------------------------------------------

async function syncLoanStatusInDb(loanId: string): Promise<LoanStatus | undefined> {
  const loan = await db.loans.get(loanId);
  if (!loan) return undefined;
  if (loan.status === 'written_off') return 'written_off';

  const repayments = await db.loanRepayments.where('loanId').equals(loanId).toArray();
  const summary = computeLoanSummary(loan, repayments);

  if (summary.effectiveStatus !== loan.status) {
    await db.loans.update(loanId, {
      status: summary.effectiveStatus,
      updatedAt: new Date().toISOString(),
    });
  }
  return summary.effectiveStatus;
}

export async function createOrUpdateLoan(params: {
  id?: string;
  borrowerName: string;
  entityId?: string;
  principalAmount: number;
  dateLent: string;
  sourceAccountId?: string;
  sourceBankName?: string;
  disbursementTxId?: string;
  referenceNo?: string;
  interestRatePct?: number;
  status?: LoanStatus;
  notes?: string;
  isDemo: boolean;
}): Promise<LoanRecord> {
  const existing = params.id ? await db.loans.get(params.id) : undefined;
  const nowIso = new Date().toISOString();

  const loan: LoanRecord = {
    id: params.id || generateId('loan'),
    borrowerName: params.borrowerName.trim(),
    entityId: params.entityId || undefined,
    principalAmount: Math.max(0, Number(params.principalAmount) || 0),
    dateLent: params.dateLent,
    sourceAccountId: params.sourceAccountId || undefined,
    sourceBankName: params.sourceBankName || undefined,
    disbursementTxId: params.disbursementTxId || undefined,
    referenceNo: params.referenceNo?.trim() || undefined,
    interestRatePct:
      params.interestRatePct !== undefined && Number.isFinite(params.interestRatePct)
        ? params.interestRatePct
        : undefined,
    status: params.status || existing?.status || 'active',
    notes: params.notes?.trim() || undefined,
    isDemo: existing ? existing.isDemo : params.isDemo,
    createdAt: existing?.createdAt || nowIso,
    updatedAt: nowIso,
  };

  await db.transaction('rw', [db.loans, db.loanRepayments, db.transactions], async () => {
    // If previous disbursementTxId changed, unlink old transaction cleanly
    if (existing?.disbursementTxId && existing.disbursementTxId !== loan.disbursementTxId) {
      await db.transactions.update(existing.disbursementTxId, { loanId: undefined });
    }

    await db.loans.put(loan);

    // If linked to an existing bank debit transaction, classify it as money_lent (manual) & attach loanId
    if (loan.disbursementTxId) {
      const tx = await db.transactions.get(loan.disbursementTxId);
      if (tx) {
        await db.transactions.update(tx.id, {
          classification: 'money_lent',
          classificationStatus: 'manual',
          suggestedClassification: undefined,
          classificationReason: `Linked as disbursement for loan to ${loan.borrowerName}`,
          isInternalTransfer: false,
          loanId: loan.id,
        });
      }
    }

    await syncLoanStatusInDb(loan.id);
  });

  return (await db.loans.get(loan.id)) || loan;
}

export async function recordLoanRepayment(params: {
  loanId: string;
  date: string;
  principalAmount: number;
  interestAmount: number;
  transactionId?: string;
  accountId?: string;
  referenceNo?: string;
  notes?: string;
}): Promise<LoanRepayment> {
  const loan = await db.loans.get(params.loanId);
  if (!loan) {
    throw new Error('Loan record not found.');
  }

  const principal = Math.max(0, Number(params.principalAmount) || 0);
  const interest = Math.max(0, Number(params.interestAmount) || 0);
  if (principal <= 0 && interest <= 0) {
    throw new Error('Enter a principal and/or interest repayment amount greater than ₹0.');
  }

  const nowIso = new Date().toISOString();
  const repayment: LoanRepayment = {
    id: generateId('repay'),
    loanId: loan.id,
    transactionId: params.transactionId || undefined,
    date: params.date,
    principalAmount: principal,
    interestAmount: interest,
    accountId: params.accountId || undefined,
    referenceNo: params.referenceNo?.trim() || undefined,
    notes: params.notes?.trim() || undefined,
    isDemo: loan.isDemo,
    createdAt: nowIso,
  };

  await db.transaction('rw', [db.loans, db.loanRepayments, db.transactions], async () => {
    // Prevent linking the same transaction twice to the same loan
    if (repayment.transactionId) {
      const dup = await db.loanRepayments
        .where('transactionId')
        .equals(repayment.transactionId)
        .first();
      if (dup) {
        await db.loanRepayments.delete(dup.id);
      }
    }

    await db.loanRepayments.put(repayment);

    // Sync linked bank transaction classification cleanly
    if (repayment.transactionId) {
      const primaryClassification: FinancialClassification =
        principal > 0 ? 'loan_principal_recovered' : 'loan_interest_received';
      const reason =
        principal > 0 && interest > 0
          ? `Linked to ${loan.borrowerName} loan (Principal ₹${principal.toLocaleString('en-IN')} + Interest ₹${interest.toLocaleString('en-IN')})`
          : principal > 0
            ? `Linked principal recovery for ${loan.borrowerName} loan`
            : `Linked interest received for ${loan.borrowerName} loan`;

      await db.transactions.update(repayment.transactionId, {
        classification: primaryClassification,
        classificationStatus: 'manual',
        suggestedClassification: undefined,
        classificationReason: reason,
        isInternalTransfer: false,
        loanId: loan.id,
        loanRepaymentPrincipal: principal,
        loanRepaymentInterest: interest,
      });
    }

    await syncLoanStatusInDb(loan.id);
  });

  return repayment;
}

export async function deleteLoanRepayment(repaymentId: string): Promise<void> {
  const rep = await db.loanRepayments.get(repaymentId);
  if (!rep) return;

  await db.transaction('rw', [db.loans, db.loanRepayments, db.transactions], async () => {
    if (rep.transactionId) {
      await db.transactions.update(rep.transactionId, {
        loanId: undefined,
        loanRepaymentPrincipal: undefined,
        loanRepaymentInterest: undefined,
      });
    }
    await db.loanRepayments.delete(repaymentId);
    await syncLoanStatusInDb(rep.loanId);
  });
}

export async function updateLoanStatus(loanId: string, status: LoanStatus): Promise<void> {
  await db.loans.update(loanId, {
    status,
    updatedAt: new Date().toISOString(),
  });
}

/**
 * Deletes a LoanRecord and its repayment links without deleting any bank transactions.
 */
export async function deleteLoan(loanId: string): Promise<void> {
  const loan = await db.loans.get(loanId);
  if (!loan) return;

  await db.transaction('rw', [db.loans, db.loanRepayments, db.transactions], async () => {
    const repayments = await db.loanRepayments.where('loanId').equals(loanId).toArray();
    for (const r of repayments) {
      if (r.transactionId) {
        await db.transactions.update(r.transactionId, {
          loanId: undefined,
          loanRepaymentPrincipal: undefined,
          loanRepaymentInterest: undefined,
        });
      }
    }
    if (loan.disbursementTxId) {
      await db.transactions.update(loan.disbursementTxId, { loanId: undefined });
    }
    await db.loanRepayments.bulkDelete(repayments.map((r) => r.id));
    await db.loans.delete(loanId);
  });
}
