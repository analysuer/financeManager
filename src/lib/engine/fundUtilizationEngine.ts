import type {
  BankAccount,
  Entity,
  FinancialClassification,
  FundAllocationMethod,
  Transaction,
} from '../../types/finance';
import {
  getClassificationLabel,
  getClassificationMeta,
  getEffectiveClassification,
  isInternalTransferTx,
} from './accountingEngine';
import { resolveTransactionEntity } from './beneficiaryCore';
import { daysBetweenIso } from '../utils';

export const FUND_ALLOCATION_METHOD_STORAGE_KEY = 'banklens-fund-allocation-method-v1';

export function loadFundAllocationMethod(): FundAllocationMethod {
  if (typeof window === 'undefined' || !window.localStorage) return 'fifo';
  try {
    const saved = window.localStorage.getItem(FUND_ALLOCATION_METHOD_STORAGE_KEY);
    if (saved === 'proportional' || saved === 'fifo') return saved;
  } catch {
    // Ignore storage read errors
  }
  return 'fifo';
}

export function saveFundAllocationMethod(method: FundAllocationMethod): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.setItem(FUND_ALLOCATION_METHOD_STORAGE_KEY, method);
  } catch {
    // Ignore storage write errors
  }
}

function roundMoney(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

export type FundOriginKind = 'old' | 'new';

export interface FundBatchAllocationUsage {
  txId: string;
  date: string;
  accountId: string;
  accountName: string;
  bankName: string;
  beneficiary: string;
  description: string;
  classification: FinancialClassification;
  classificationLabel: string;
  amountAllocated: number;
  eventKind: 'external_outflow' | 'internal_transfer_out';
}

export interface FundBatch {
  id: string;
  sequence: number; // 0 for opening/pre-existing old funds, 1+ for incoming new batches
  origin: FundOriginKind;
  label: string;
  date: string;
  sourceTxId?: string;
  originAccountId: string;
  originAccountName: string;
  originBankName: string;
  sourceClassification: FinancialClassification | 'opening_balance' | 'internal_transfer_in';
  sourceClassificationLabel: string;
  senderOrDescription: string;
  originalAmount: number;
  utilizedAmount: number; // Allocated to external outflows (or outflows leaving selected single account)
  transferredInternallyAmount: number; // Volume moved across own accounts (not consumed twice)
  remainingAmount: number; // Strictly >= 0
  remainingByAccount: Record<string, number>;
  usages: FundBatchAllocationUsage[];
}

export interface AllocationSlice {
  batchId: string;
  batchLabel: string;
  origin: FundOriginKind;
  sourceClassificationLabel: string;
  amount: number;
}

export interface OutflowAllocationRecord {
  txId: string;
  date: string;
  accountId: string;
  accountName: string;
  bankName: string;
  beneficiary: string;
  entityId?: string;
  description: string;
  originalNarration: string;
  classification: FinancialClassification;
  classificationLabel: string;
  categoryId?: string;
  totalAmount: number;
  fromOldFunds: number;
  fromNewFunds: number;
  unfundedShortfall: number;
  isInternalTransferLeavingScope: boolean;
  slices: AllocationSlice[];
}

export interface BeneficiaryFundSourceSummary {
  key: string;
  entityId?: string;
  beneficiaryName: string;
  transactionCount: number;
  totalPaid: number;
  fromOldFunds: number;
  fromNewFunds: number;
  unfundedShortfall: number;
  sourceBreakdown: Array<{
    batchId: string;
    batchLabel: string;
    origin: FundOriginKind;
    amount: number;
  }>;
}

export interface InternalTransferCarryRecord {
  id: string;
  date: string;
  debitTxId: string;
  creditTxId?: string;
  fromAccountId: string;
  fromAccountName: string;
  toAccountId?: string;
  toAccountName: string;
  amount: number;
  fromOldFunds: number;
  fromNewFunds: number;
  destinationInScope: boolean;
  slices: AllocationSlice[];
}

export interface FundTimelineEvent {
  id: string;
  date: string;
  eventType:
    | 'opening_pool'
    | 'new_credit_batch'
    | 'outgoing_payment'
    | 'internal_transfer'
    | 'internal_transfer_in';
  txId?: string;
  batchId?: string;
  accountId: string;
  accountName: string;
  bankName: string;
  counterpartyOrTitle: string;
  description: string;
  classificationLabel: string;
  amount: number;
  fromOldFunds: number;
  fromNewFunds: number;
  unfundedShortfall: number;
  slices: AllocationSlice[];
  oldFundsRemainingAfter: number;
  newFundsRemainingAfter: number;
  totalBalanceAfter: number;
}

export interface AccountReconciliationRow {
  accountId: string;
  bankName: string;
  customName: string;
  previouslyAvailable: number;
  newExternalCredits: number;
  internalTransfersIn: number;
  internalTransfersOut: number;
  externalOutflows: number;
  oldFundsRemaining: number;
  newFundsRemaining: number;
  calculatedRemainingFunds: number;
  actualLedgerBalance: number;
  latestStatementBalance?: number;
  latestStatementBalanceDate?: string;
  unfundedShortfall: number;
  variance: number; // calculatedRemainingFunds - actualLedgerBalance
  isReconciled: boolean;
}

export interface FundUtilizationMetrics {
  previouslyAvailableFunds: number; // Opening + pre-cutoff balance (Old Funds)
  newFundsReceived: number; // External incoming credit batches in analysis window
  totalAvailablePool: number; // previouslyAvailableFunds + newFundsReceived
  oldFundsUtilized: number;
  newFundsUtilized: number;
  totalFundsUtilized: number;
  oldFundsRemaining: number;
  newFundsRemaining: number;
  totalUnallocatedFunds: number; // oldFundsRemaining + newFundsRemaining
  totalCurrentBankBalance: number; // Actual bank balance across scoped accounts
  internalTransfersMoved: number;
  internalTransfersLeavingScope: number;
  unfundedShortfall: number;
  reconciliationVariance: number;
  isFullyReconciled: boolean;
}

export interface FundUtilizationAnalysis {
  method: FundAllocationMethod;
  scopeAccountId: string;
  isMultiAccountScope: boolean;
  cutoffDate?: string;
  anchorTxId?: string;
  metrics: FundUtilizationMetrics;
  batches: FundBatch[];
  outflows: OutflowAllocationRecord[];
  beneficiarySummaries: BeneficiaryFundSourceSummary[];
  internalTransfers: InternalTransferCarryRecord[];
  timeline: FundTimelineEvent[];
  reconciliation: AccountReconciliationRow[];
}

export interface ComputeFundUtilizationParams {
  accounts: BankAccount[];
  transactions: Transaction[];
  entities?: Entity[];
  method: FundAllocationMethod;
  selectedAccountId?: string; // 'all' or specific accountId
  cutoffDate?: string; // Optional YYYY-MM-DD: balance before this date is treated as Old Funds
  anchorTxId?: string; // Optional incoming credit txId: everything before this tx is Old Funds; this tx & later credits are New Funds
}

interface InternalBatchState {
  batch: FundBatch;
  balancesByAccount: Map<string, number>;
}

/**
 * Matches paired internal transfer legs (debit leg -> credit leg) across accounts using
 * explicit `transferPairId` first, then conservative amount + date proximity fallback.
 */
function buildInternalTransferPairs(
  allTransactions: Transaction[]
): {
  debitToCredit: Map<string, Transaction>;
  creditToDebit: Map<string, Transaction>;
} {
  const debitToCredit = new Map<string, Transaction>();
  const creditToDebit = new Map<string, Transaction>();

  const txById = new Map(allTransactions.map((t) => [t.id, t]));
  const transferTxs = allTransactions.filter((t) => isInternalTransferTx(t));

  // Pass 1: Explicit transferPairId links
  for (const tx of transferTxs) {
    if (!tx.transferPairId) continue;
    const partner = txById.get(tx.transferPairId);
    if (!partner || partner.accountId === tx.accountId) continue;
    if (tx.debit > 0 && partner.credit > 0) {
      debitToCredit.set(tx.id, partner);
      creditToDebit.set(partner.id, tx);
    } else if (tx.credit > 0 && partner.debit > 0) {
      debitToCredit.set(partner.id, tx);
      creditToDebit.set(tx.id, partner);
    }
  }

  // Pass 2: Fallback pairing for confirmed internal transfers missing explicit transferPairId
  const unpairedDebits = transferTxs
    .filter((t) => t.debit > 0 && !debitToCredit.has(t.id))
    .sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  const unpairedCredits = transferTxs
    .filter((t) => t.credit > 0 && !creditToDebit.has(t.id))
    .sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));

  for (const d of unpairedDebits) {
    let bestCredit: Transaction | null = null;
    let bestDays = Infinity;
    for (const c of unpairedCredits) {
      if (creditToDebit.has(c.id)) continue;
      if (c.accountId === d.accountId) continue;
      if (Math.abs(d.debit - c.credit) > 0.01) continue;
      const diff = daysBetweenIso(d.date, c.date);
      if (diff <= 3 && diff < bestDays) {
        bestDays = diff;
        bestCredit = c;
      }
    }
    if (bestCredit) {
      debitToCredit.set(d.id, bestCredit);
      creditToDebit.set(bestCredit.id, d);
    }
  }

  return { debitToCredit, creditToDebit };
}

/**
 * Deterministic chronological ordering for fund flow:
 * 1. Date ascending
 * 2. On the same date:
 *    - External credits (priority 0) become available first
 *    - Internal transfer debit legs (priority 1) execute before their paired credit legs (priority 2)
 *    - External debits (priority 3) spend after same-day credits & transfers settle
 * 3. Stable tie-break on createdAt then id (and anchorTxId comes before other credits on same date if anchored)
 */
function sortTransactionsChronologically(
  txs: Transaction[],
  anchorTxId?: string
): Transaction[] {
  const priorityOf = (tx: Transaction): number => {
    const isTransfer = isInternalTransferTx(tx);
    if (!isTransfer && tx.credit > 0) return 0;
    if (isTransfer && tx.debit > 0) return 1;
    if (isTransfer && tx.credit > 0) return 2;
    return 3;
  };

  return [...txs].sort((a, b) => {
    if (a.date !== b.date) return a.date.localeCompare(b.date);
    // If anchored to a specific credit on this date, put anchor at start of credits
    if (anchorTxId) {
      if (a.id === anchorTxId && b.id !== anchorTxId) return -1;
      if (b.id === anchorTxId && a.id !== anchorTxId) return 1;
    }
    const pa = priorityOf(a);
    const pb = priorityOf(b);
    if (pa !== pb) return pa - pb;
    const ca = a.createdAt || '';
    const cb = b.createdAt || '';
    if (ca !== cb) return ca.localeCompare(cb);
    return a.id.localeCompare(b.id);
  });
}

function getBatchAccountBalance(state: InternalBatchState, accountId: string): number {
  return roundMoney(Math.max(0, state.balancesByAccount.get(accountId) || 0));
}

function setBatchAccountBalance(state: InternalBatchState, accountId: string, amount: number): void {
  const clamped = roundMoney(Math.max(0, amount));
  if (clamped <= 0.0001) {
    state.balancesByAccount.delete(accountId);
  } else {
    state.balancesByAccount.set(accountId, clamped);
  }
}

function getBatchTotalRemaining(state: InternalBatchState): number {
  let sum = 0;
  for (const val of state.balancesByAccount.values()) {
    sum += Math.max(0, val);
  }
  return roundMoney(sum);
}

/**
 * Draws an amount from available batches sitting inside `accountId` using FIFO or Proportional method.
 * Guarantees NO batch balance ever goes negative and returns exact allocation slices + any unfunded shortfall.
 */
function drawFromAccountBatches(
  batchStates: InternalBatchState[],
  accountId: string,
  requestedAmount: number,
  method: FundAllocationMethod
): {
  slices: AllocationSlice[];
  drawnByState: Array<{ state: InternalBatchState; amount: number }>;
  totalDrawn: number;
  unfundedShortfall: number;
} {
  const amount = roundMoney(Math.max(0, requestedAmount));
  if (amount <= 0) {
    return { slices: [], drawnByState: [], totalDrawn: 0, unfundedShortfall: 0 };
  }

  const eligible = batchStates
    .filter((s) => getBatchAccountBalance(s, accountId) > 0.0001)
    .sort((a, b) => a.batch.sequence - b.batch.sequence);

  const totalAvailable = roundMoney(
    eligible.reduce((sum, s) => sum + getBatchAccountBalance(s, accountId), 0)
  );

  if (totalAvailable <= 0.0001) {
    return {
      slices: [],
      drawnByState: [],
      totalDrawn: 0,
      unfundedShortfall: amount,
    };
  }

  const targetDraw = roundMoney(Math.min(amount, totalAvailable));
  const unfundedShortfall = roundMoney(Math.max(0, amount - targetDraw));
  const drawnByState: Array<{ state: InternalBatchState; amount: number }> = [];

  if (method === 'fifo') {
    let remainingNeed = targetDraw;
    for (const state of eligible) {
      if (remainingNeed <= 0.0001) break;
      const avail = getBatchAccountBalance(state, accountId);
      const take = roundMoney(Math.min(avail, remainingNeed));
      if (take > 0) {
        setBatchAccountBalance(state, accountId, avail - take);
        drawnByState.push({ state, amount: take });
        remainingNeed = roundMoney(remainingNeed - take);
      }
    }
  } else {
    // Proportional allocation across all positive batches currently in this account
    const rawShares = eligible.map((state) => {
      const avail = getBatchAccountBalance(state, accountId);
      const exact = (targetDraw * avail) / totalAvailable;
      const rounded = roundMoney(Math.min(avail, exact));
      return { state, avail, take: rounded };
    });

    // Reconcile any +/- 0.01 rounding delta cleanly onto the largest eligible batch with capacity
    let sumRounded = roundMoney(rawShares.reduce((s, r) => s + r.take, 0));
    let residual = roundMoney(targetDraw - sumRounded);

    if (Math.abs(residual) >= 0.005) {
      const byCapacity = [...rawShares].sort((a, b) => b.avail - a.avail);
      for (const item of byCapacity) {
        if (Math.abs(residual) < 0.005) break;
        if (residual > 0) {
          const room = roundMoney(item.avail - item.take);
          const add = roundMoney(Math.min(room, residual));
          if (add > 0) {
            item.take = roundMoney(item.take + add);
            residual = roundMoney(residual - add);
          }
        } else {
          const sub = roundMoney(Math.min(item.take, Math.abs(residual)));
          if (sub > 0) {
            item.take = roundMoney(item.take - sub);
            residual = roundMoney(residual + sub);
          }
        }
      }
    }

    for (const item of rawShares) {
      if (item.take > 0.0001) {
        setBatchAccountBalance(item.state, accountId, item.avail - item.take);
        drawnByState.push({ state: item.state, amount: item.take });
      }
    }
  }

  const slices: AllocationSlice[] = drawnByState.map(({ state, amount: sliceAmt }) => ({
    batchId: state.batch.id,
    batchLabel: state.batch.label,
    origin: state.batch.origin,
    sourceClassificationLabel: state.batch.sourceClassificationLabel,
    amount: sliceAmt,
  }));

  const totalDrawn = roundMoney(drawnByState.reduce((s, d) => s + d.amount, 0));
  return { slices, drawnByState, totalDrawn, unfundedShortfall };
}

function summarizePoolTotals(batchStates: InternalBatchState[]): {
  oldRemaining: number;
  newRemaining: number;
  totalRemaining: number;
} {
  let oldRemaining = 0;
  let newRemaining = 0;
  for (const s of batchStates) {
    const rem = getBatchTotalRemaining(s);
    if (s.batch.origin === 'old') oldRemaining += rem;
    else newRemaining += rem;
  }
  oldRemaining = roundMoney(oldRemaining);
  newRemaining = roundMoney(newRemaining);
  return {
    oldRemaining,
    newRemaining,
    totalRemaining: roundMoney(oldRemaining + newRemaining),
  };
}

/**
 * Authoritative Old Funds vs New Funds Allocation & Money Flow Engine.
 *
 * Accounting guarantees:
 * - Opening / pre-existing balance is NEVER counted as income.
 * - New incoming credits retain their original financial classification (Salary, Loan Recovery, Capital, etc.).
 * - Internal transfers between in-scope own accounts carry exact batch slices to the destination account
 *   without duplicating money or counting as expenses.
 * - No fund batch balance can ever become negative.
 * - Reconciles calculated remaining funds against actual ledger bank balances per account.
 */
export function computeFundUtilization(
  params: ComputeFundUtilizationParams
): FundUtilizationAnalysis {
  const {
    accounts,
    transactions,
    entities = [],
    method,
    selectedAccountId = 'all',
    cutoffDate,
    anchorTxId,
  } = params;

  const isMultiAccountScope = selectedAccountId === 'all';
  const scopedAccounts = isMultiAccountScope
    ? accounts
    : accounts.filter((a) => a.id === selectedAccountId);
  const scopedAccountIds = new Set(scopedAccounts.map((a) => a.id));
  const accountMap = new Map(accounts.map((a) => [a.id, a]));
  const entityMap = new Map(entities.map((e) => [e.id, e]));

  const scopedTxsAll = transactions.filter((tx) => scopedAccountIds.has(tx.accountId));
  const sortedScopedTxs = sortTransactionsChronologically(scopedTxsAll, anchorTxId);

  // Build internal transfer pairs across ALL transactions so we know the real counterparty account
  const { debitToCredit, creditToDebit } = buildInternalTransferPairs(transactions);

  // Determine which transactions occur BEFORE the analysis window (folded into "Previously Available Old Funds")
  // vs IN the analysis window (tracked batch-by-batch).
  let preWindowTxs: Transaction[] = [];
  let windowTxs: Transaction[] = sortedScopedTxs;
  let effectiveCutoffDate = cutoffDate;

  if (anchorTxId) {
    const anchorIdx = sortedScopedTxs.findIndex((t) => t.id === anchorTxId);
    if (anchorIdx >= 0) {
      preWindowTxs = sortedScopedTxs.slice(0, anchorIdx);
      windowTxs = sortedScopedTxs.slice(anchorIdx);
      effectiveCutoffDate = sortedScopedTxs[anchorIdx].date;
    }
  } else if (cutoffDate) {
    preWindowTxs = sortedScopedTxs.filter((t) => t.date < cutoffDate);
    windowTxs = sortedScopedTxs.filter((t) => t.date >= cutoffDate);
  }

  // Step 1: Compute exact per-account starting balance (Previously Available / Old Funds)
  const startingBalanceByAccount = new Map<string, number>();
  const actualLedgerBalanceByAccount = new Map<string, number>();
  const accountFlowStats = new Map<
    string,
    {
      previouslyAvailable: number;
      newExternalCredits: number;
      internalTransfersIn: number;
      internalTransfersOut: number;
      externalOutflows: number;
      unfundedShortfall: number;
      latestStatementBalance?: number;
      latestStatementBalanceDate?: string;
    }
  >();

  for (const acc of scopedAccounts) {
    const opening = roundMoney(Number(acc.openingBalance) || 0);
    startingBalanceByAccount.set(acc.id, opening);
    actualLedgerBalanceByAccount.set(acc.id, opening);
    accountFlowStats.set(acc.id, {
      previouslyAvailable: opening,
      newExternalCredits: 0,
      internalTransfersIn: 0,
      internalTransfersOut: 0,
      externalOutflows: 0,
      unfundedShortfall: 0,
    });
  }

  // Fold pre-window transactions into each account's Previously Available Balance
  for (const tx of preWindowTxs) {
    const prev = startingBalanceByAccount.get(tx.accountId) || 0;
    const next = roundMoney(prev + (tx.credit || 0) - (tx.debit || 0));
    startingBalanceByAccount.set(tx.accountId, next);
    actualLedgerBalanceByAccount.set(tx.accountId, next);
    const stat = accountFlowStats.get(tx.accountId);
    if (stat) {
      stat.previouslyAvailable = next;
      if (tx.balance !== undefined && Number.isFinite(tx.balance)) {
        stat.latestStatementBalance = tx.balance;
        stat.latestStatementBalanceDate = tx.date;
      }
    }
  }

  // Create initial Old Funds batches (one per account with positive starting balance, so opening balance stays clearly identifiable)
  const batchStates: InternalBatchState[] = [];
  const timeline: FundTimelineEvent[] = [];
  const earliestWindowDate = windowTxs[0]?.date || effectiveCutoffDate || '';

  let previouslyAvailableFunds = 0;
  for (const acc of scopedAccounts) {
    const rawStart = startingBalanceByAccount.get(acc.id) || 0;
    // Never allow a negative fund batch; if starting balance is positive, create Old Funds batch
    const positiveStart = roundMoney(Math.max(0, rawStart));
    previouslyAvailableFunds = roundMoney(previouslyAvailableFunds + positiveStart);

    if (positiveStart > 0) {
      const batchId = `old_opening_${acc.id}`;
      const label =
        preWindowTxs.length > 0
          ? `Previously Available (${acc.customName})`
          : `Opening Balance (${acc.customName})`;
      const batch: FundBatch = {
        id: batchId,
        sequence: 0,
        origin: 'old',
        label,
        date: effectiveCutoffDate || earliestWindowDate || 'Opening',
        originAccountId: acc.id,
        originAccountName: acc.customName,
        originBankName: acc.bankName,
        sourceClassification: 'opening_balance',
        sourceClassificationLabel: 'Opening Balance (Not Income)',
        senderOrDescription:
          preWindowTxs.length > 0
            ? `Balance available in ${acc.customName} prior to ${effectiveCutoffDate}`
            : `Opening bank balance in ${acc.customName}`,
        originalAmount: positiveStart,
        utilizedAmount: 0,
        transferredInternallyAmount: 0,
        remainingAmount: positiveStart,
        remainingByAccount: { [acc.id]: positiveStart },
        usages: [],
      };
      const balMap = new Map<string, number>([[acc.id, positiveStart]]);
      batchStates.push({ batch, balancesByAccount: balMap });
    }
  }

  if (previouslyAvailableFunds > 0) {
    timeline.push({
      id: 'timeline_opening_pool',
      date: effectiveCutoffDate || earliestWindowDate || 'Opening',
      eventType: 'opening_pool',
      accountId: isMultiAccountScope ? 'all' : scopedAccounts[0]?.id || 'all',
      accountName: isMultiAccountScope
        ? `${scopedAccounts.length} Bank Account${scopedAccounts.length === 1 ? '' : 's'}`
        : scopedAccounts[0]?.customName || 'Account',
      bankName: isMultiAccountScope ? 'Combined' : scopedAccounts[0]?.bankName || 'Bank',
      counterpartyOrTitle:
        preWindowTxs.length > 0 ? 'Previously Available Funds' : 'Opening Bank Balance',
      description: 'Pre-existing funds available before new incoming receipts (not income)',
      classificationLabel: 'Opening Balance (Not Income)',
      amount: previouslyAvailableFunds,
      fromOldFunds: previouslyAvailableFunds,
      fromNewFunds: 0,
      unfundedShortfall: 0,
      slices: [],
      oldFundsRemainingAfter: previouslyAvailableFunds,
      newFundsRemainingAfter: 0,
      totalBalanceAfter: previouslyAvailableFunds,
    });
  }

  // Step 2: Process window transactions chronologically
  const outflows: OutflowAllocationRecord[] = [];
  const internalTransfers: InternalTransferCarryRecord[] = [];
  const windowTxIdSet = new Set(windowTxs.map((t) => t.id));
  const inScopePairedCreditIds = new Set<string>();
  for (const tx of windowTxs) {
    if (isInternalTransferTx(tx) && tx.debit > 0) {
      const pairedCredit = debitToCredit.get(tx.id);
      if (
        pairedCredit &&
        scopedAccountIds.has(pairedCredit.accountId) &&
        windowTxIdSet.has(pairedCredit.id)
      ) {
        inScopePairedCreditIds.add(pairedCredit.id);
      }
    }
  }
  const passedPairedCreditIds = new Set<string>();
  const inTransitByCreditTxId = new Map<
    string,
    {
      transferRecord: InternalTransferCarryRecord;
      carried: Array<{ state: InternalBatchState; amount: number }>;
    }
  >();

  let nextBatchSeq = 1;
  let newFundsReceived = 0;
  let oldFundsUtilized = 0;
  let newFundsUtilized = 0;
  let internalTransfersMoved = 0;
  let internalTransfersLeavingScope = 0;
  let totalUnfundedShortfall = 0;

  for (const tx of windowTxs) {
    const acc = accountMap.get(tx.accountId);
    const accName = acc?.customName || tx.bankName;
    const accStat = accountFlowStats.get(tx.accountId);
    const cls = getEffectiveClassification(tx);
    const clsMeta = getClassificationMeta(cls);
    const isTransfer = isInternalTransferTx(tx);
    const resolvedEnt = resolveTransactionEntity(tx, entities, entityMap);
    const beneficiaryName = resolvedEnt?.name || tx.beneficiary || 'Counterparty';

    // Always keep actual ledger balance synced with raw transaction credits/debits
    const prevActual = actualLedgerBalanceByAccount.get(tx.accountId) || 0;
    actualLedgerBalanceByAccount.set(
      tx.accountId,
      roundMoney(prevActual + (tx.credit || 0) - (tx.debit || 0))
    );
    if (accStat && tx.balance !== undefined && Number.isFinite(tx.balance)) {
      accStat.latestStatementBalance = tx.balance;
      accStat.latestStatementBalanceDate = tx.date;
    }

    // --- CASE A: EXTERNAL INCOMING CREDIT (Creates a new trackable Fund Batch) ---
    if (!isTransfer && tx.credit > 0) {
      const creditAmt = roundMoney(tx.credit);
      newFundsReceived = roundMoney(newFundsReceived + creditAmt);
      if (accStat) accStat.newExternalCredits = roundMoney(accStat.newExternalCredits + creditAmt);

      const seq = nextBatchSeq++;
      const batchId = `new_batch_${tx.id}`;
      const batchLabel = `Batch #${seq} · ${beneficiaryName}`;

      const batch: FundBatch = {
        id: batchId,
        sequence: seq,
        origin: 'new',
        label: batchLabel,
        date: tx.date,
        sourceTxId: tx.id,
        originAccountId: tx.accountId,
        originAccountName: accName,
        originBankName: tx.bankName,
        sourceClassification: cls,
        sourceClassificationLabel: clsMeta.label,
        senderOrDescription: tx.description || tx.originalNarration,
        originalAmount: creditAmt,
        utilizedAmount: 0,
        transferredInternallyAmount: 0,
        remainingAmount: creditAmt,
        remainingByAccount: { [tx.accountId]: creditAmt },
        usages: [],
      };

      const state: InternalBatchState = {
        batch,
        balancesByAccount: new Map([[tx.accountId, creditAmt]]),
      };
      batchStates.push(state);

      const pool = summarizePoolTotals(batchStates);
      timeline.push({
        id: `tl_${tx.id}`,
        date: tx.date,
        eventType: 'new_credit_batch',
        txId: tx.id,
        batchId,
        accountId: tx.accountId,
        accountName: accName,
        bankName: tx.bankName,
        counterpartyOrTitle: beneficiaryName,
        description: tx.description || tx.originalNarration,
        classificationLabel: clsMeta.label,
        amount: creditAmt,
        fromOldFunds: 0,
        fromNewFunds: creditAmt,
        unfundedShortfall: 0,
        slices: [
          {
            batchId,
            batchLabel,
            origin: 'new',
            sourceClassificationLabel: clsMeta.label,
            amount: creditAmt,
          },
        ],
        oldFundsRemainingAfter: pool.oldRemaining,
        newFundsRemainingAfter: pool.newRemaining,
        totalBalanceAfter: pool.totalRemaining,
      });
      continue;
    }

    // --- CASE B: INTERNAL TRANSFER DEBIT LEG ---
    if (isTransfer && tx.debit > 0) {
      const transferAmt = roundMoney(tx.debit);
      if (accStat) accStat.internalTransfersOut = roundMoney(accStat.internalTransfersOut + transferAmt);

      const pairedCredit = debitToCredit.get(tx.id);
      const destinationInScope = Boolean(
        pairedCredit &&
          scopedAccountIds.has(pairedCredit.accountId) &&
          windowTxs.some((w) => w.id === pairedCredit.id)
      );
      const destAcc = pairedCredit ? accountMap.get(pairedCredit.accountId) : undefined;
      const destName = destAcc?.customName || pairedCredit?.bankName || 'Own Account (Outside Scope)';

      const draw = drawFromAccountBatches(batchStates, tx.accountId, transferAmt, method);

      let sliceOld = 0;
      let sliceNew = 0;
      for (const s of draw.slices) {
        if (s.origin === 'old') sliceOld = roundMoney(sliceOld + s.amount);
        else sliceNew = roundMoney(sliceNew + s.amount);
      }

      if (draw.unfundedShortfall > 0) {
        totalUnfundedShortfall = roundMoney(totalUnfundedShortfall + draw.unfundedShortfall);
        if (accStat) {
          accStat.unfundedShortfall = roundMoney(accStat.unfundedShortfall + draw.unfundedShortfall);
        }
      }

      const transferRec: InternalTransferCarryRecord = {
        id: `xfer_${tx.id}`,
        date: tx.date,
        debitTxId: tx.id,
        creditTxId: pairedCredit?.id,
        fromAccountId: tx.accountId,
        fromAccountName: accName,
        toAccountId: pairedCredit?.accountId,
        toAccountName: destName,
        amount: transferAmt,
        fromOldFunds: sliceOld,
        fromNewFunds: sliceNew,
        destinationInScope,
        slices: draw.slices,
      };
      internalTransfers.push(transferRec);

      if (destinationInScope && pairedCredit) {
        // Carry exact source slices to destination account WITHOUT counting as utilized/expense!
        internalTransfersMoved = roundMoney(internalTransfersMoved + transferAmt);
        for (const item of draw.drawnByState) {
          item.state.batch.transferredInternallyAmount = roundMoney(
            item.state.batch.transferredInternallyAmount + item.amount
          );
          item.state.batch.usages.push({
            txId: tx.id,
            date: tx.date,
            accountId: tx.accountId,
            accountName: accName,
            bankName: tx.bankName,
            beneficiary: `Own Account → ${destName}`,
            description: tx.description || tx.originalNarration,
            classification: 'internal_transfer',
            classificationLabel: 'Internal Transfer (Carried)',
            amountAllocated: item.amount,
            eventKind: 'internal_transfer_out',
          });
        }
        if (passedPairedCreditIds.has(pairedCredit.id)) {
          // Paired credit leg already appeared earlier in date order; deposit carried slices immediately
          for (const item of draw.drawnByState) {
            const existingInDest = getBatchAccountBalance(item.state, pairedCredit.accountId);
            setBatchAccountBalance(item.state, pairedCredit.accountId, existingInDest + item.amount);
          }
          passedPairedCreditIds.delete(pairedCredit.id);
        } else {
          inTransitByCreditTxId.set(pairedCredit.id, {
            transferRecord: transferRec,
            carried: draw.drawnByState,
          });
        }

        // Add to timeline on transfer execution (if paired credit is same date, credit leg will immediately deposit into dest account)
        // Note: While in transit across multi-day transfers, temporarily include in-transit value in running totals on the credit step.
        // Better: deposit immediately if same date, or wait for credit leg so per-account balance stays chronological.
        // We compute running pool including any in-transit slices so total combined funds NEVER dip artificially during a transfer!
        let inTransitOld = 0;
        let inTransitNew = 0;
        for (const pending of inTransitByCreditTxId.values()) {
          for (const c of pending.carried) {
            if (c.state.batch.origin === 'old') inTransitOld += c.amount;
            else inTransitNew += c.amount;
          }
        }
        const pool = summarizePoolTotals(batchStates);
        timeline.push({
          id: `tl_${tx.id}`,
          date: tx.date,
          eventType: 'internal_transfer',
          txId: tx.id,
          accountId: tx.accountId,
          accountName: `${accName} → ${destName}`,
          bankName: tx.bankName,
          counterpartyOrTitle: `Own Account Transfer → ${destName}`,
          description: `Carried source allocations without duplicating funds (${tx.description || tx.originalNarration})`,
          classificationLabel: 'Internal Transfer (Carried)',
          amount: transferAmt,
          fromOldFunds: sliceOld,
          fromNewFunds: sliceNew,
          unfundedShortfall: draw.unfundedShortfall,
          slices: draw.slices,
          oldFundsRemainingAfter: roundMoney(pool.oldRemaining + inTransitOld),
          newFundsRemainingAfter: roundMoney(pool.newRemaining + inTransitNew),
          totalBalanceAfter: roundMoney(pool.totalRemaining + inTransitOld + inTransitNew),
        });
      } else {
        // Destination account is NOT in the current view (e.g., single-account view or untracked own account).
        // Funds leave this account's balance — allocate from Old/New so remaining balance reconciles 100%,
        // while keeping classification explicitly labeled "Own Account Transfer" (NOT expense).
        internalTransfersLeavingScope = roundMoney(internalTransfersLeavingScope + transferAmt);
        oldFundsUtilized = roundMoney(oldFundsUtilized + sliceOld);
        newFundsUtilized = roundMoney(newFundsUtilized + sliceNew);

        for (const item of draw.drawnByState) {
          item.state.batch.utilizedAmount = roundMoney(item.state.batch.utilizedAmount + item.amount);
          item.state.batch.transferredInternallyAmount = roundMoney(
            item.state.batch.transferredInternallyAmount + item.amount
          );
          item.state.batch.usages.push({
            txId: tx.id,
            date: tx.date,
            accountId: tx.accountId,
            accountName: accName,
            bankName: tx.bankName,
            beneficiary: `Own Account Transfer (${destName})`,
            description: tx.description || tx.originalNarration,
            classification: 'internal_transfer',
            classificationLabel: 'Internal Transfer',
            amountAllocated: item.amount,
            eventKind: 'internal_transfer_out',
          });
        }

        outflows.push({
          txId: tx.id,
          date: tx.date,
          accountId: tx.accountId,
          accountName: accName,
          bankName: tx.bankName,
          beneficiary: `Own Account Transfer (${destName})`,
          entityId: resolvedEnt?.id,
          description: tx.description || tx.originalNarration,
          originalNarration: tx.originalNarration,
          classification: 'internal_transfer',
          classificationLabel: 'Internal Transfer',
          categoryId: tx.categoryId,
          totalAmount: transferAmt,
          fromOldFunds: sliceOld,
          fromNewFunds: sliceNew,
          unfundedShortfall: draw.unfundedShortfall,
          isInternalTransferLeavingScope: true,
          slices: draw.slices,
        });

        const pool = summarizePoolTotals(batchStates);
        timeline.push({
          id: `tl_${tx.id}`,
          date: tx.date,
          eventType: 'internal_transfer',
          txId: tx.id,
          accountId: tx.accountId,
          accountName: accName,
          bankName: tx.bankName,
          counterpartyOrTitle: `Own Account Transfer → ${destName}`,
          description: tx.description || tx.originalNarration,
          classificationLabel: 'Internal Transfer (Left Selected Account)',
          amount: transferAmt,
          fromOldFunds: sliceOld,
          fromNewFunds: sliceNew,
          unfundedShortfall: draw.unfundedShortfall,
          slices: draw.slices,
          oldFundsRemainingAfter: pool.oldRemaining,
          newFundsRemainingAfter: pool.newRemaining,
          totalBalanceAfter: pool.totalRemaining,
        });
      }
      continue;
    }

    // --- CASE C: INTERNAL TRANSFER CREDIT LEG ---
    if (isTransfer && tx.credit > 0) {
      const creditAmt = roundMoney(tx.credit);
      if (accStat) accStat.internalTransfersIn = roundMoney(accStat.internalTransfersIn + creditAmt);

      const inTransit = inTransitByCreditTxId.get(tx.id);
      if (inTransit) {
        // Deposit the exact carried batch slices into the destination account (zero duplication!)
        for (const item of inTransit.carried) {
          const existingInDest = getBatchAccountBalance(item.state, tx.accountId);
          setBatchAccountBalance(item.state, tx.accountId, existingInDest + item.amount);
        }
        inTransitByCreditTxId.delete(tx.id);
        continue;
      }

      if (inScopePairedCreditIds.has(tx.id)) {
        // Debit leg is later in the same analysis window; defer slice deposit until debit leg runs
        passedPairedCreditIds.add(tx.id);
        continue;
      }

      // Transfer arrived from an own account outside the current scope (e.g., single-account view of destination)
      const pairedDebit = creditToDebit.get(tx.id);
      const srcAcc = pairedDebit ? accountMap.get(pairedDebit.accountId) : undefined;
      const srcLabel = srcAcc?.customName || pairedDebit?.bankName || 'Own Account';

      const seq = nextBatchSeq++;
      const batchId = `xfer_in_${tx.id}`;
      const batchLabel = `Transfer In #${seq} · From ${srcLabel}`;
      const batch: FundBatch = {
        id: batchId,
        sequence: seq,
        origin: 'new',
        label: batchLabel,
        date: tx.date,
        sourceTxId: tx.id,
        originAccountId: tx.accountId,
        originAccountName: accName,
        originBankName: tx.bankName,
        sourceClassification: 'internal_transfer_in',
        sourceClassificationLabel: 'Internal Transfer In (Not Income)',
        senderOrDescription: tx.description || `Transferred from ${srcLabel}`,
        originalAmount: creditAmt,
        utilizedAmount: 0,
        transferredInternallyAmount: creditAmt,
        remainingAmount: creditAmt,
        remainingByAccount: { [tx.accountId]: creditAmt },
        usages: [],
      };
      batchStates.push({
        batch,
        balancesByAccount: new Map([[tx.accountId, creditAmt]]),
      });
      newFundsReceived = roundMoney(newFundsReceived + creditAmt);

      const pool = summarizePoolTotals(batchStates);
      timeline.push({
        id: `tl_${tx.id}`,
        date: tx.date,
        eventType: 'internal_transfer_in',
        txId: tx.id,
        batchId,
        accountId: tx.accountId,
        accountName: accName,
        bankName: tx.bankName,
        counterpartyOrTitle: `Transfer In ← ${srcLabel}`,
        description: tx.description || tx.originalNarration,
        classificationLabel: 'Internal Transfer In (Not Income)',
        amount: creditAmt,
        fromOldFunds: 0,
        fromNewFunds: creditAmt,
        unfundedShortfall: 0,
        slices: [
          {
            batchId,
            batchLabel,
            origin: 'new',
            sourceClassificationLabel: 'Internal Transfer In (Not Income)',
            amount: creditAmt,
          },
        ],
        oldFundsRemainingAfter: pool.oldRemaining,
        newFundsRemainingAfter: pool.newRemaining,
        totalBalanceAfter: pool.totalRemaining,
      });
      continue;
    }

    // --- CASE D: EXTERNAL OUTGOING PAYMENT (Debit) ---
    if (!isTransfer && tx.debit > 0) {
      const debitAmt = roundMoney(tx.debit);
      if (accStat) accStat.externalOutflows = roundMoney(accStat.externalOutflows + debitAmt);

      const draw = drawFromAccountBatches(batchStates, tx.accountId, debitAmt, method);

      let sliceOld = 0;
      let sliceNew = 0;
      for (const s of draw.slices) {
        if (s.origin === 'old') sliceOld = roundMoney(sliceOld + s.amount);
        else sliceNew = roundMoney(sliceNew + s.amount);
      }

      oldFundsUtilized = roundMoney(oldFundsUtilized + sliceOld);
      newFundsUtilized = roundMoney(newFundsUtilized + sliceNew);

      if (draw.unfundedShortfall > 0) {
        totalUnfundedShortfall = roundMoney(totalUnfundedShortfall + draw.unfundedShortfall);
        if (accStat) {
          accStat.unfundedShortfall = roundMoney(accStat.unfundedShortfall + draw.unfundedShortfall);
        }
      }

      for (const item of draw.drawnByState) {
        item.state.batch.utilizedAmount = roundMoney(item.state.batch.utilizedAmount + item.amount);
        item.state.batch.usages.push({
          txId: tx.id,
          date: tx.date,
          accountId: tx.accountId,
          accountName: accName,
          bankName: tx.bankName,
          beneficiary: beneficiaryName,
          description: tx.description || tx.originalNarration,
          classification: cls,
          classificationLabel: getClassificationLabel(cls),
          amountAllocated: item.amount,
          eventKind: 'external_outflow',
        });
      }

      outflows.push({
        txId: tx.id,
        date: tx.date,
        accountId: tx.accountId,
        accountName: accName,
        bankName: tx.bankName,
        beneficiary: beneficiaryName,
        entityId: resolvedEnt?.id,
        description: tx.description || tx.originalNarration,
        originalNarration: tx.originalNarration,
        classification: cls,
        classificationLabel: clsMeta.label,
        categoryId: tx.categoryId,
        totalAmount: debitAmt,
        fromOldFunds: sliceOld,
        fromNewFunds: sliceNew,
        unfundedShortfall: draw.unfundedShortfall,
        isInternalTransferLeavingScope: false,
        slices: draw.slices,
      });

      const pool = summarizePoolTotals(batchStates);
      timeline.push({
        id: `tl_${tx.id}`,
        date: tx.date,
        eventType: 'outgoing_payment',
        txId: tx.id,
        accountId: tx.accountId,
        accountName: accName,
        bankName: tx.bankName,
        counterpartyOrTitle: beneficiaryName,
        description: tx.description || tx.originalNarration,
        classificationLabel: clsMeta.label,
        amount: debitAmt,
        fromOldFunds: sliceOld,
        fromNewFunds: sliceNew,
        unfundedShortfall: draw.unfundedShortfall,
        slices: draw.slices,
        oldFundsRemainingAfter: pool.oldRemaining,
        newFundsRemainingAfter: pool.newRemaining,
        totalBalanceAfter: pool.totalRemaining,
      });
    }
  }

  // Finalize batch remaining amounts & per-account map (strictly >= 0)
  const batches: FundBatch[] = batchStates.map((s) => {
    const remainingByAccount: Record<string, number> = {};
    let remTotal = 0;
    for (const [accId, val] of s.balancesByAccount.entries()) {
      const clamped = roundMoney(Math.max(0, val));
      if (clamped > 0.0001) {
        remainingByAccount[accId] = clamped;
        remTotal = roundMoney(remTotal + clamped);
      }
    }
    return {
      ...s.batch,
      remainingAmount: remTotal,
      remainingByAccount,
    };
  });

  // Aggregate beneficiary / merchant payments with allocated source amounts
  const beneficiaryMap = new Map<
    string,
    {
      key: string;
      entityId?: string;
      beneficiaryName: string;
      transactionCount: number;
      totalPaid: number;
      fromOldFunds: number;
      fromNewFunds: number;
      unfundedShortfall: number;
      sourceMap: Map<string, { batchId: string; batchLabel: string; origin: FundOriginKind; amount: number }>;
    }
  >();

  for (const out of outflows) {
    // Keep external beneficiaries/merchants separate from internal transfers leaving scope
    if (out.isInternalTransferLeavingScope) continue;
    const key = out.entityId ? `ent:${out.entityId}` : `name:${out.beneficiary.trim().toLowerCase()}`;
    let entry = beneficiaryMap.get(key);
    if (!entry) {
      entry = {
        key,
        entityId: out.entityId,
        beneficiaryName: out.beneficiary,
        transactionCount: 0,
        totalPaid: 0,
        fromOldFunds: 0,
        fromNewFunds: 0,
        unfundedShortfall: 0,
        sourceMap: new Map(),
      };
      beneficiaryMap.set(key, entry);
    }
    entry.transactionCount += 1;
    entry.totalPaid = roundMoney(entry.totalPaid + out.totalAmount);
    entry.fromOldFunds = roundMoney(entry.fromOldFunds + out.fromOldFunds);
    entry.fromNewFunds = roundMoney(entry.fromNewFunds + out.fromNewFunds);
    entry.unfundedShortfall = roundMoney(entry.unfundedShortfall + out.unfundedShortfall);
    for (const slice of out.slices) {
      const existing = entry.sourceMap.get(slice.batchId);
      if (existing) {
        existing.amount = roundMoney(existing.amount + slice.amount);
      } else {
        entry.sourceMap.set(slice.batchId, {
          batchId: slice.batchId,
          batchLabel: slice.batchLabel,
          origin: slice.origin,
          amount: slice.amount,
        });
      }
    }
  }

  const beneficiarySummaries: BeneficiaryFundSourceSummary[] = Array.from(beneficiaryMap.values())
    .map((e) => ({
      key: e.key,
      entityId: e.entityId,
      beneficiaryName: e.beneficiaryName,
      transactionCount: e.transactionCount,
      totalPaid: e.totalPaid,
      fromOldFunds: e.fromOldFunds,
      fromNewFunds: e.fromNewFunds,
      unfundedShortfall: e.unfundedShortfall,
      sourceBreakdown: Array.from(e.sourceMap.values()).sort((a, b) => b.amount - a.amount),
    }))
    .sort((a, b) => b.totalPaid - a.totalPaid);

  // Per-account reconciliation against actual ledger bank balances
  const reconciliation: AccountReconciliationRow[] = scopedAccounts.map((acc) => {
    const stat = accountFlowStats.get(acc.id)!;
    let accOldRem = 0;
    let accNewRem = 0;
    for (const b of batches) {
      const val = b.remainingByAccount[acc.id] || 0;
      if (b.origin === 'old') accOldRem = roundMoney(accOldRem + val);
      else accNewRem = roundMoney(accNewRem + val);
    }
    const calculatedRemainingFunds = roundMoney(accOldRem + accNewRem);
    const actualLedgerBalance = roundMoney(actualLedgerBalanceByAccount.get(acc.id) || 0);
    const variance = roundMoney(calculatedRemainingFunds - actualLedgerBalance);
    return {
      accountId: acc.id,
      bankName: acc.bankName,
      customName: acc.customName,
      previouslyAvailable: stat.previouslyAvailable,
      newExternalCredits: stat.newExternalCredits,
      internalTransfersIn: stat.internalTransfersIn,
      internalTransfersOut: stat.internalTransfersOut,
      externalOutflows: stat.externalOutflows,
      oldFundsRemaining: accOldRem,
      newFundsRemaining: accNewRem,
      calculatedRemainingFunds,
      actualLedgerBalance,
      latestStatementBalance: stat.latestStatementBalance,
      latestStatementBalanceDate: stat.latestStatementBalanceDate,
      unfundedShortfall: stat.unfundedShortfall,
      variance,
      isReconciled: Math.abs(variance) <= 0.01 && stat.unfundedShortfall <= 0.01,
    };
  });

  const finalPool = summarizePoolTotals(batchStates);
  const totalCurrentBankBalance = roundMoney(
    reconciliation.reduce((s, r) => s + r.actualLedgerBalance, 0)
  );
  const reconciliationVariance = roundMoney(finalPool.totalRemaining - totalCurrentBankBalance);
  const isFullyReconciled =
    Math.abs(reconciliationVariance) <= 0.01 && totalUnfundedShortfall <= 0.01;

  return {
    method,
    scopeAccountId: selectedAccountId,
    isMultiAccountScope,
    cutoffDate: effectiveCutoffDate,
    anchorTxId,
    metrics: {
      previouslyAvailableFunds,
      newFundsReceived,
      totalAvailablePool: roundMoney(previouslyAvailableFunds + newFundsReceived),
      oldFundsUtilized,
      newFundsUtilized,
      totalFundsUtilized: roundMoney(oldFundsUtilized + newFundsUtilized),
      oldFundsRemaining: finalPool.oldRemaining,
      newFundsRemaining: finalPool.newRemaining,
      totalUnallocatedFunds: finalPool.totalRemaining,
      totalCurrentBankBalance,
      internalTransfersMoved,
      internalTransfersLeavingScope,
      unfundedShortfall: totalUnfundedShortfall,
      reconciliationVariance,
      isFullyReconciled,
    },
    batches,
    outflows,
    beneficiarySummaries,
    internalTransfers,
    timeline,
    reconciliation,
  };
}
