import type {
  BankAccount,
  ContactGroup,
  Entity,
  Transaction,
} from '../../types/finance';
import { isLikelyMerchantName } from '../parser/narrationParser';

export interface BankBreakdownItem {
  accountId: string;
  bankName: string;
  accountName: string;
  paid: number;
  received: number;
  count: number;
}

export interface PeriodTrendItem {
  period: string; // YYYY-MM or YYYY
  paid: number;
  received: number;
}

export interface EntityMetrics {
  entity: Entity;
  totalPaid: number;
  totalReceived: number;
  netFlow: number;
  transactionCount: number;
  lastTransactionDate: string;
  bankBreakdown: BankBreakdownItem[];
  monthlyTrend: Array<{ month: string; paid: number; received: number }>;
  yearlyTrend: Array<{ year: string; paid: number; received: number }>;
  discoveredUpiIds: string[];
  discoveredAccountIdentifiers: string[];
  transactions: Transaction[];
}

export interface ContactGroupMemberSummary {
  entity: Entity;
  totalPaid: number;
  totalReceived: number;
  netFlow: number;
  transactionCount: number;
  lastTransactionDate: string;
}

export interface ContactGroupMetrics {
  group: ContactGroup;
  members: Entity[];
  memberBreakdown: ContactGroupMemberSummary[];
  totalPaid: number;
  totalReceived: number;
  netFlow: number;
  transactionCount: number;
  lastTransactionDate: string;
  bankBreakdown: BankBreakdownItem[];
  monthlyTrend: Array<{ month: string; paid: number; received: number }>;
  yearlyTrend: Array<{ year: string; paid: number; received: number }>;
  transactions: Transaction[];
}

export interface UnlinkedCounterparty {
  key: string;
  beneficiary: string;
  upiIds: string[];
  accountIdentifiers: string[];
  sampleNarration: string;
  totalPaid: number;
  totalReceived: number;
  count: number;
  lastTransactionDate: string;
  suggestedEntityType: 'person' | 'merchant' | 'institution';
}

export interface DuplicateCandidateItem {
  id: string; // 'ent:<id>' or 'unlinked:<key>'
  kind: 'entity' | 'unlinked';
  entityId?: string;
  unlinkedKey?: string;
  label: string;
  entityType: 'person' | 'merchant' | 'institution';
  aliases: string[];
  upiIds: string[];
  accountIdentifiers: string[];
  sampleNarrations: string[];
  txCount: number;
  totalPaid: number;
  totalReceived: number;
  isDemo: boolean;
}

export interface DuplicateSuggestionCluster {
  clusterId: string;
  pairKeys: string[];
  suggestedName: string;
  suggestedEntityType: 'person' | 'merchant' | 'institution';
  confidenceScore: number; // 0-100
  matchReasons: string[];
  items: DuplicateCandidateItem[];
  combinedAliases: string[];
  combinedUpiIds: string[];
  combinedAccountIdentifiers: string[];
  combinedTxCount: number;
  combinedPaid: number;
  combinedReceived: number;
}

export interface ConsolidatedBeneficiaryTotal {
  key: string;
  name: string;
  entityId?: string;
  entityType: 'person' | 'merchant' | 'institution';
  groupId?: string;
  aliasCount: number;
  paid: number;
  received: number;
  count: number;
}

const GENERIC_TOKENS = new Set([
  'upi',
  'imps',
  'neft',
  'rtgs',
  'transfer',
  'payment',
  'pay',
  'paid',
  'bank',
  'sbi',
  'sbin',
  'hdfc',
  'icici',
  'icic',
  'axis',
  'utib',
  'kotak',
  'kkbk',
  'pnb',
  'punb',
  'boi',
  'bkid',
  'slice',
  'debit',
  'credit',
  'dr',
  'cr',
  'self',
  'cash',
  'atm',
  'pos',
  'card',
  'bill',
  'india',
  'pvt',
  'ltd',
  'private',
  'limited',
  'services',
  'service',
  'solutions',
  'technologies',
  'store',
  'shop',
  'mart',
  'online',
  'unknown',
  'other',
  'others',
  'interest',
  'charges',
  'charge',
  'fee',
  'gst',
  'salary',
  'rent',
  'to',
  'from',
  'by',
  'for',
  'the',
  'and',
  'mr',
  'mrs',
  'ms',
  'shri',
  'smt',
  'dr',
  'ach',
  'nach',
  'ecs',
  'auto',
  'chq',
  'cheque',
]);

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function normalizeBeneficiaryName(name: string): string {
  if (!name) return '';
  let cleaned = name
    .toLowerCase()
    .replace(/^(to\s+transfer|by\s+transfer|transfer\s+to|transfer\s+from|paid\s+to|received\s+from)\b[:\s/-]*/i, '')
    .replace(/^(upi|imps|neft|rtgs)\b[\s/-]*/i, '')
    .replace(/^(mr|mrs|ms|shri|smt)\.?\s+/i, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // Strip trailing bank codes if stuck at end
  cleaned = cleaned.replace(/\b(sbi|hdfc|icici|axis|kotak|pnb|boi|okaxis|okhdfcbank|okicici|oksbi|ybl|ibl|axl)\b$/i, '').trim();
  return cleaned;
}

export function compactBeneficiaryKey(name: string): string {
  return normalizeBeneficiaryName(name).replace(/\s+/g, '');
}

export function extractUpiHandle(upiId: string): string {
  const trimmed = (upiId || '').trim().toLowerCase();
  const atIdx = trimmed.indexOf('@');
  if (atIdx <= 0) return '';
  return trimmed.slice(0, atIdx).replace(/[^a-z0-9]/g, '');
}

/**
 * Extracts beneficiary account numbers or IFSC+account tokens from narrations
 * while carefully avoiding UPI RRNs (12-digit refs right after UPI/DR/...) and dates.
 */
export function extractAccountIdentifiersFromText(text: string): string[] {
  if (!text) return [];
  const results = new Set<string>();

  // 1. Explicit A/C, AC NO, ACCT, ACCOUNT markers: e.g. "A/C 004123456789", "ACCT: XXXX4821"
  const explicitRegex = /\b(?:A\/C|AC\s*NO\.?|ACCT|ACCOUNT|ACC)\s*[:#-]?\s*([X*]{2,8}\d{3,6}|\d{9,18})\b/gi;
  let match: RegExpExecArray | null;
  while ((match = explicitRegex.exec(text)) !== null) {
    const val = match[1].toUpperCase();
    if (val.length >= 6) results.add(val);
  }

  // 2. IFSC + Account number pair: e.g., "SBIN0004321/001234567890" or "HDFC0000123-912345678901"
  const ifscAcctRegex = /\b([A-Z]{4}0[A-Z0-9]{6})[\s/-]+(\d{9,18})\b/g;
  while ((match = ifscAcctRegex.exec(text.toUpperCase())) !== null) {
    const ifsc = match[1];
    const num = match[2];
    // Skip if num is clearly a 12-digit UPI RRN starting with 202x/4xx/5xx/6xx immediately in a UPI string
    if (/\bUPI\b/i.test(text) && num.length === 12) continue;
    results.add(`${ifsc}/${num}`);
  }

  return Array.from(results);
}

function matchesAliasSafely(text: string, alias: string, strictBoundary: boolean): boolean {
  if (!text || !alias) return false;
  if (!strictBoundary) return text.includes(alias);
  // Require non-alphanumeric token boundaries so e.g. "ram" never matches "instagram"
  const re = new RegExp(`(^|[^a-z0-9])${escapeRegExp(alias)}([^a-z0-9]|$)`, 'i');
  return re.test(text);
}

export type EntityMatchableTx = Pick<
  Transaction,
  'beneficiary' | 'originalNarration'
> & {
  entityId?: string;
  isDemo?: boolean;
  upiId?: string;
  referenceNo?: string;
  description?: string;
};

export function doesTransactionMatchEntity(tx: EntityMatchableTx, entity: Entity): boolean {
  if (tx.entityId === entity.id) return true;
  if (tx.isDemo !== undefined && Boolean(tx.isDemo) !== Boolean(entity.isDemo)) return false;

  // 1. Exact UPI ID match
  if (tx.upiId && entity.upiIds.some((u) => u.trim().toLowerCase() === tx.upiId!.trim().toLowerCase())) {
    return true;
  }

  // 2. Beneficiary account identifier match
  const accountIds = entity.accountIdentifiers || [];
  if (accountIds.length > 0) {
    const txUpper = `${tx.originalNarration} ${tx.referenceNo || ''}`.toUpperCase();
    for (const rawAccId of accountIds) {
      const accId = rawAccId.trim().toUpperCase();
      if (!accId || accId.length < 4) continue;
      if (txUpper.includes(accId)) return true;
      // Also check just the account number suffix if IFSC/acct format
      const slashIdx = accId.indexOf('/');
      if (slashIdx > 0) {
        const acctPart = accId.slice(slashIdx + 1);
        if (acctPart.length >= 8 && txUpper.includes(acctPart)) return true;
      }
    }
  }

  // 3. Explicit aliases (word-boundary guarded for person profiles or short aliases < 5 chars)
  const txBenef = tx.beneficiary.trim().toLowerCase();
  const txOrig = tx.originalNarration.toLowerCase();
  const txDesc = (tx.description || tx.originalNarration).toLowerCase();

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

/**
 * Single source of truth for resolving a transaction to its canonical beneficiary entity.
 * Checks direct entityId first, then falls back to alias/UPI/account-identifier matching.
 */
export function resolveTransactionEntity(
  tx: EntityMatchableTx,
  entities: Entity[],
  entityMap?: Map<string, Entity>
): Entity | undefined {
  if (tx.entityId) {
    const direct = entityMap ? entityMap.get(tx.entityId) : entities.find((e) => e.id === tx.entityId);
    if (direct) return direct;
  }
  return entities.find((e) => doesTransactionMatchEntity(tx, e));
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
  const bankAgg = new Map<string, BankBreakdownItem>();
  const monthAgg = new Map<string, { month: string; paid: number; received: number }>();
  const yearAgg = new Map<string, { year: string; paid: number; received: number }>();
  const discoveredUpiSet = new Set<string>(entity.upiIds.map((u) => u.trim().toLowerCase()).filter(Boolean));
  const discoveredAccSet = new Set<string>((entity.accountIdentifiers || []).map((a) => a.trim().toUpperCase()).filter(Boolean));

  for (const tx of matching) {
    totalPaid += tx.debit;
    totalReceived += tx.credit;

    if (tx.upiId) discoveredUpiSet.add(tx.upiId.trim().toLowerCase());
    for (const accId of extractAccountIdentifiersFromText(tx.originalNarration)) {
      discoveredAccSet.add(accId);
    }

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

    const yearKey = tx.date.slice(0, 4);
    const existingYear = yearAgg.get(yearKey) || { year: yearKey, paid: 0, received: 0 };
    existingYear.paid += tx.debit;
    existingYear.received += tx.credit;
    yearAgg.set(yearKey, existingYear);
  }

  return {
    entity,
    totalPaid,
    totalReceived,
    netFlow: totalReceived - totalPaid,
    transactionCount: matching.length,
    lastTransactionDate: matching[0]?.date || '',
    bankBreakdown: Array.from(bankAgg.values()).sort(
      (a, b) => b.paid + b.received - (a.paid + a.received)
    ),
    monthlyTrend: Array.from(monthAgg.values()).sort((a, b) => a.month.localeCompare(b.month)),
    yearlyTrend: Array.from(yearAgg.values()).sort((a, b) => a.year.localeCompare(b.year)),
    discoveredUpiIds: Array.from(discoveredUpiSet),
    discoveredAccountIdentifiers: Array.from(discoveredAccSet),
    transactions: matching,
  };
}

export function computeContactGroupMetrics(
  group: ContactGroup,
  entities: Entity[],
  transactions: Transaction[],
  accounts: BankAccount[]
): ContactGroupMetrics {
  const accountMap = new Map(accounts.map((a) => [a.id, a]));
  const members = entities.filter((e) => e.groupId === group.id);
  const memberBreakdown: ContactGroupMemberSummary[] = [];

  const combinedTxMap = new Map<string, Transaction>();

  for (const member of members) {
    const metrics = computeEntityMetrics(member, transactions, accounts);
    memberBreakdown.push({
      entity: member,
      totalPaid: metrics.totalPaid,
      totalReceived: metrics.totalReceived,
      netFlow: metrics.netFlow,
      transactionCount: metrics.transactionCount,
      lastTransactionDate: metrics.lastTransactionDate,
    });
    for (const tx of metrics.transactions) {
      combinedTxMap.set(tx.id, tx);
    }
  }

  memberBreakdown.sort(
    (a, b) => b.totalPaid + b.totalReceived - (a.totalPaid + a.totalReceived)
  );

  const combinedTxs = Array.from(combinedTxMap.values()).sort((a, b) =>
    b.date.localeCompare(a.date)
  );

  let totalPaid = 0;
  let totalReceived = 0;
  const bankAgg = new Map<string, BankBreakdownItem>();
  const monthAgg = new Map<string, { month: string; paid: number; received: number }>();
  const yearAgg = new Map<string, { year: string; paid: number; received: number }>();

  for (const tx of combinedTxs) {
    totalPaid += tx.debit;
    totalReceived += tx.credit;

    const acc = accountMap.get(tx.accountId);
    const existingBank = bankAgg.get(tx.accountId) || {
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
    bankAgg.set(tx.accountId, existingBank);

    const monthKey = tx.date.slice(0, 7);
    const existingMonth = monthAgg.get(monthKey) || { month: monthKey, paid: 0, received: 0 };
    existingMonth.paid += tx.debit;
    existingMonth.received += tx.credit;
    monthAgg.set(monthKey, existingMonth);

    const yearKey = tx.date.slice(0, 4);
    const existingYear = yearAgg.get(yearKey) || { year: yearKey, paid: 0, received: 0 };
    existingYear.paid += tx.debit;
    existingYear.received += tx.credit;
    yearAgg.set(yearKey, existingYear);
  }

  return {
    group,
    members,
    memberBreakdown,
    totalPaid,
    totalReceived,
    netFlow: totalReceived - totalPaid,
    transactionCount: combinedTxs.length,
    lastTransactionDate: combinedTxs[0]?.date || '',
    bankBreakdown: Array.from(bankAgg.values()).sort(
      (a, b) => b.paid + b.received - (a.paid + a.received)
    ),
    monthlyTrend: Array.from(monthAgg.values()).sort((a, b) => a.month.localeCompare(b.month)),
    yearlyTrend: Array.from(yearAgg.values()).sort((a, b) => a.year.localeCompare(b.year)),
    transactions: combinedTxs,
  };
}

/**
 * Extracts unlinked beneficiaries/aliases from transactions so the user can
 * promote, multi-select merge, or review smart duplicate suggestions.
 */
export function getUnlinkedCounterparties(
  transactions: Transaction[],
  entities: Entity[]
): UnlinkedCounterparty[] {
  const entityMap = new Map(entities.map((e) => [e.id, e]));
  const map = new Map<
    string,
    {
      key: string;
      beneficiary: string;
      upiIds: Set<string>;
      accountIdentifiers: Set<string>;
      sampleNarration: string;
      totalPaid: number;
      totalReceived: number;
      count: number;
      lastTransactionDate: string;
    }
  >();

  for (const tx of transactions) {
    if (tx.isInternalTransfer) continue;
    const resolved = resolveTransactionEntity(tx, entities, entityMap);
    if (resolved) continue;

    const cleanName = tx.beneficiary.trim();
    const key = cleanName.toLowerCase();
    if (!key || key === 'unknown') continue;

    const entry = map.get(key) || {
      key,
      beneficiary: cleanName,
      upiIds: new Set<string>(),
      accountIdentifiers: new Set<string>(),
      sampleNarration: tx.originalNarration,
      totalPaid: 0,
      totalReceived: 0,
      count: 0,
      lastTransactionDate: tx.date,
    };

    if (tx.upiId) entry.upiIds.add(tx.upiId.trim().toLowerCase());
    for (const accId of extractAccountIdentifiersFromText(tx.originalNarration)) {
      entry.accountIdentifiers.add(accId);
    }
    entry.totalPaid += tx.debit;
    entry.totalReceived += tx.credit;
    entry.count += 1;
    if (tx.date > entry.lastTransactionDate) {
      entry.lastTransactionDate = tx.date;
      entry.sampleNarration = tx.originalNarration;
    }
    map.set(key, entry);
  }

  return Array.from(map.values())
    .map((v) => ({
      key: v.key,
      beneficiary: v.beneficiary,
      upiIds: Array.from(v.upiIds),
      accountIdentifiers: Array.from(v.accountIdentifiers),
      sampleNarration: v.sampleNarration,
      totalPaid: v.totalPaid,
      totalReceived: v.totalReceived,
      count: v.count,
      lastTransactionDate: v.lastTransactionDate,
      suggestedEntityType: isLikelyMerchantName(v.beneficiary)
        ? ('merchant' as const)
        : ('person' as const),
    }))
    .sort((a, b) => b.totalPaid + b.totalReceived - (a.totalPaid + a.totalReceived));
}

/**
 * Shared consolidated beneficiary aggregation for Dashboard Top 10 & Analytics.
 */
export function computeConsolidatedTopBeneficiaries(
  transactions: Transaction[],
  entities: Entity[],
  options?: {
    direction?: 'debit' | 'credit' | 'all';
    entityTypeFilter?: 'person' | 'merchant' | 'all';
    limit?: number;
  }
): ConsolidatedBeneficiaryTotal[] {
  const direction = options?.direction ?? 'debit';
  const entityTypeFilter = options?.entityTypeFilter ?? 'all';
  const limit = options?.limit ?? 10;

  const entityMap = new Map(entities.map((e) => [e.id, e]));
  const agg = new Map<string, ConsolidatedBeneficiaryTotal>();

  for (const tx of transactions) {
    if (tx.isInternalTransfer) continue;
    if (direction === 'debit' && tx.debit <= 0) continue;
    if (direction === 'credit' && tx.credit <= 0) continue;

    const ent = resolveTransactionEntity(tx, entities, entityMap);
    const resolvedType: 'person' | 'merchant' | 'institution' = ent
      ? ent.entityType
      : isLikelyMerchantName(tx.beneficiary)
        ? 'merchant'
        : 'person';

    if (entityTypeFilter === 'person' && resolvedType !== 'person') continue;
    if (entityTypeFilter === 'merchant' && resolvedType === 'person') continue;

    const key = ent ? `ent:${ent.id}` : `ben:${(tx.beneficiary || 'unknown').trim().toLowerCase()}`;
    const label = ent?.name || tx.beneficiary || 'Unknown';

    const cur = agg.get(key) || {
      key,
      name: label,
      entityId: ent?.id,
      entityType: resolvedType,
      groupId: ent?.groupId,
      aliasCount: ent ? ent.aliases.length : 1,
      paid: 0,
      received: 0,
      count: 0,
    };

    cur.paid += tx.debit;
    cur.received += tx.credit;
    cur.count += 1;
    agg.set(key, cur);
  }

  return Array.from(agg.values())
    .sort((a, b) => {
      if (direction === 'credit') return b.received - a.received;
      if (direction === 'debit') return b.paid - a.paid;
      return b.paid + b.received - (a.paid + a.received);
    })
    .slice(0, limit);
}

// ---------------------------------------------------------------------------
// Smart Duplicate Identity Detection (Never Auto-Merges — Suggestion Only)
// ---------------------------------------------------------------------------

function levenshteinDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const dp: number[] = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const temp = dp[j];
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + cost);
      prev = temp;
    }
  }
  return dp[n];
}

function longestCommonPrefixLength(a: string, b: string): number {
  const minLen = Math.min(a.length, b.length);
  let i = 0;
  while (i < minLen && a[i] === b[i]) i++;
  return i;
}

function getSignificantTokens(name: string): string[] {
  return normalizeBeneficiaryName(name)
    .split(' ')
    .filter((t) => t.length >= 2 && !GENERIC_TOKENS.has(t));
}

function getNarrationSignificantTokens(narrations: string[]): Set<string> {
  const set = new Set<string>();
  for (const n of narrations) {
    const tokens = n
      .toLowerCase()
      .replace(/[^a-z\s]/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length >= 4 && !GENERIC_TOKENS.has(t));
    for (const t of tokens) set.add(t);
  }
  return set;
}

/**
 * Checks if two multi-word person names clearly have different surnames
 * (e.g. "Rahul Sharma" vs "Rahul Verma") so we never mistakenly merge different people.
 */
function haveConflictingPersonSurnames(namesA: string[], namesB: string[]): boolean {
  for (const rawA of namesA) {
    const tokA = getSignificantTokens(rawA);
    if (tokA.length < 2) continue;
    for (const rawB of namesB) {
      const tokB = getSignificantTokens(rawB);
      if (tokB.length < 2) continue;
      // Same first name, different last name (and neither last name is an initial/prefix of the other)
      const firstMatch = tokA[0] === tokB[0];
      const lastA = tokA[tokA.length - 1];
      const lastB = tokB[tokB.length - 1];
      if (
        firstMatch &&
        lastA !== lastB &&
        !lastA.startsWith(lastB) &&
        !lastB.startsWith(lastA) &&
        levenshteinDistance(lastA, lastB) > 1
      ) {
        return true;
      }
    }
  }
  return false;
}

export function makeCanonicalPairKey(idA: string, idB: string): string {
  return idA < idB ? `${idA}||${idB}` : `${idB}||${idA}`;
}

interface PairScoreResult {
  score: number;
  reasons: string[];
  strongIdentifierMatch: boolean;
}

export function scoreBeneficiaryPair(
  a: DuplicateCandidateItem,
  b: DuplicateCandidateItem
): PairScoreResult {
  if (a.id === b.id) return { score: 0, reasons: [], strongIdentifierMatch: false };
  if (a.isDemo !== b.isDemo) return { score: 0, reasons: [], strongIdentifierMatch: false };

  let bestScore = 0;
  const reasons: string[] = [];
  let strongIdentifierMatch = false;

  // 1. Exact shared UPI ID
  const upiSetA = new Set(a.upiIds.map((u) => u.toLowerCase()));
  for (const u of b.upiIds) {
    const low = u.toLowerCase();
    if (upiSetA.has(low)) {
      bestScore = Math.max(bestScore, 97);
      strongIdentifierMatch = true;
      reasons.push(`Shared UPI ID (${low})`);
      break;
    }
  }

  // 2. Shared Beneficiary Account Identifier
  const accSetA = new Set(a.accountIdentifiers.map((x) => x.toUpperCase()));
  for (const acc of b.accountIdentifiers) {
    const up = acc.toUpperCase();
    if (accSetA.has(up)) {
      bestScore = Math.max(bestScore, 96);
      strongIdentifierMatch = true;
      reasons.push(`Shared account identifier (${up})`);
      break;
    }
  }

  // 3. Shared UPI handle before '@' (e.g., mayank.jain@okaxis & mayank.jain@ybl)
  const handlesA = new Set(
    a.upiIds.map(extractUpiHandle).filter((h) => h.length >= 4 && !GENERIC_TOKENS.has(h))
  );
  const handlesB = new Set(
    b.upiIds.map(extractUpiHandle).filter((h) => h.length >= 4 && !GENERIC_TOKENS.has(h))
  );
  for (const h of handlesB) {
    if (handlesA.has(h)) {
      bestScore = Math.max(bestScore, 91);
      strongIdentifierMatch = true;
      reasons.push(`Matching UPI handle "${h}" across providers`);
      break;
    }
  }

  const namesA = Array.from(new Set([a.label, ...a.aliases].map((s) => s.trim()).filter(Boolean)));
  const namesB = Array.from(new Set([b.label, ...b.aliases].map((s) => s.trim()).filter(Boolean)));

  // Guard: If no strong identifier match (UPI/Account) and person names have conflicting surnames
  // (like "Rahul Sharma" vs "Rahul Verma"), reject!
  if (
    !strongIdentifierMatch &&
    a.entityType === 'person' &&
    b.entityType === 'person' &&
    haveConflictingPersonSurnames(namesA, namesB)
  ) {
    return { score: 0, reasons: [], strongIdentifierMatch: false };
  }

  // 4. Name & Handle Matching across all aliases
  let nameScore = 0;
  let bestNameReason = '';

  for (const rawA of namesA) {
    const normA = normalizeBeneficiaryName(rawA);
    const compactA = normA.replace(/\s+/g, '');
    const tokensA = getSignificantTokens(rawA);
    if (compactA.length < 3 || GENERIC_TOKENS.has(compactA)) continue;

    for (const rawB of namesB) {
      const normB = normalizeBeneficiaryName(rawB);
      const compactB = normB.replace(/\s+/g, '');
      const tokensB = getSignificantTokens(rawB);
      if (compactB.length < 3 || GENERIC_TOKENS.has(compactB)) continue;

      // 4a. Exact or Space-Collapsed Name Match ("Maya Nk" === "Mayank" -> "mayank")
      if (compactA === compactB && compactA.length >= 4) {
        const s = normA === normB ? 95 : 93;
        if (s > nameScore) {
          nameScore = s;
          bestNameReason =
            normA === normB
              ? `Exact normalized name match ("${rawA}" ↔ "${rawB}")`
              : `Exact match when spaces ignored ("${rawA}" ↔ "${rawB}")`;
        }
        continue;
      }

      // 4b. Single-token vs multi-token first-name / full-name match ("Mayank" ↔ "Mayank Jain", or "Maya Nk" ↔ "Mayank Jain")
      const isSingleCompactA = tokensA.length === 1 || compactA.length <= 8;
      const isSingleCompactB = tokensB.length === 1 || compactB.length <= 8;

      if (tokensA.length === 1 && tokensB.length >= 2) {
        const t = tokensA[0];
        if (t.length >= 4 && !GENERIC_TOKENS.has(t) && tokensB.includes(t)) {
          const s = tokensB[0] === t ? 86 : 80;
          if (s > nameScore) {
            nameScore = s;
            bestNameReason = `Short name "${rawA}" matches full name "${rawB}"`;
          }
          continue;
        }
      }
      if (tokensB.length === 1 && tokensA.length >= 2) {
        const t = tokensB[0];
        if (t.length >= 4 && !GENERIC_TOKENS.has(t) && tokensA.includes(t)) {
          const s = tokensA[0] === t ? 86 : 80;
          if (s > nameScore) {
            nameScore = s;
            bestNameReason = `Short name "${rawB}" matches full name "${rawA}"`;
          }
          continue;
        }
      }

      // 4c. Space-split first name matching full name ("Maya Nk" -> "mayank" matches first token "mayank" of "Mayank Jain")
      if (tokensB.length >= 2 && compactA === tokensB[0] && compactA.length >= 4) {
        if (85 > nameScore) {
          nameScore = 85;
          bestNameReason = `Collapsed name "${rawA}" matches first name of "${rawB}"`;
        }
        continue;
      }
      if (tokensA.length >= 2 && compactB === tokensA[0] && compactB.length >= 4) {
        if (85 > nameScore) {
          nameScore = 85;
          bestNameReason = `Collapsed name "${rawB}" matches first name of "${rawA}"`;
        }
        continue;
      }

      // 4d. Compact prefix / handle concatenation match ("kavya" ↔ "kavykirar", "mayank" ↔ "mayankjain")
      const [shortC, longC, shortRaw, longRaw, longNorm] =
        compactA.length <= compactB.length
          ? [compactA, compactB, rawA, rawB, normB]
          : [compactB, compactA, rawB, rawA, normA];

      if (shortC.length >= 4 && !GENERIC_TOKENS.has(shortC)) {
        // Exact prefix on compact key (e.g. "mayank" -> "mayankjain" or "kavya" -> "kavyakirar")
        if (longC.startsWith(shortC) && longC.length <= shortC.length + 9) {
          const s = longNorm.includes(' ') ? 84 : 85;
          if (s > nameScore) {
            nameScore = s;
            bestNameReason = `Name/handle prefix match ("${shortRaw}" ↔ "${longRaw}")`;
          }
          continue;
        }

        // Single-word handle with close prefix (e.g. "kavya" (5) vs "kavykirar" (9) -> LCP "kavy" = 4, 4/5 = 80%)
        if (
          !longNorm.includes(' ') &&
          (isSingleCompactA || isSingleCompactB) &&
          longC.length <= shortC.length + 8
        ) {
          const lcp = longestCommonPrefixLength(shortC, longC);
          const minLcp = shortC.length >= 5 ? shortC.length - 1 : shortC.length;
          if (lcp >= 4 && lcp >= minLcp && lcp / shortC.length >= 0.78) {
            const s = 81;
            if (s > nameScore) {
              nameScore = s;
              bestNameReason = `Close handle/name prefix match ("${shortRaw}" ↔ "${longRaw}")`;
            }
            continue;
          }
        }
      }

      // 4e. Fuzzy spelling similarity (Levenshtein on compact names of similar length)
      if (compactA.length >= 5 && compactB.length >= 5) {
        const maxLen = Math.max(compactA.length, compactB.length);
        const lenDiff = Math.abs(compactA.length - compactB.length);
        if (lenDiff <= 2) {
          const dist = levenshteinDistance(compactA, compactB);
          const sim = 1 - dist / maxLen;
          if ((maxLen <= 7 && dist <= 1) || (maxLen >= 8 && dist <= 2 && sim >= 0.8)) {
            const s = Math.round(74 + sim * 14);
            if (s > nameScore) {
              nameScore = s;
              bestNameReason = `Similar spelling ("${rawA}" ↔ "${rawB}")`;
            }
          }
        }
      }
    }
  }

  if (nameScore > 0 && bestNameReason) {
    bestScore = Math.max(bestScore, nameScore);
    reasons.push(bestNameReason);
  }

  // 5. Cross-check UPI handle against the other candidate's name
  if (bestScore < 88) {
    const checkHandleVsNames = (handles: Set<string>, otherNames: string[], ownerUpis: string[]) => {
      for (const h of handles) {
        const cleanHandle = h.replace(/\d+$/g, '');
        if (cleanHandle.length < 4 || GENERIC_TOKENS.has(cleanHandle)) continue;
        for (const raw of otherNames) {
          const compact = compactBeneficiaryKey(raw);
          if (compact.length < 4 || GENERIC_TOKENS.has(compact)) continue;
          const lcp = longestCommonPrefixLength(cleanHandle, compact);
          if (
            cleanHandle === compact ||
            cleanHandle.startsWith(compact) ||
            compact.startsWith(cleanHandle) ||
            (lcp >= 4 && lcp >= Math.min(cleanHandle.length, compact.length) - 1 && lcp / Math.min(cleanHandle.length, compact.length) >= 0.8)
          ) {
            const matchedUpi = ownerUpis.find((u) => extractUpiHandle(u) === h) || h;
            bestScore = Math.max(bestScore, 87);
            reasons.push(`UPI handle (${matchedUpi}) matches "${raw}"`);
            return true;
          }
        }
      }
      return false;
    };

    checkHandleVsNames(handlesA, namesB, a.upiIds) || checkHandleVsNames(handlesB, namesA, b.upiIds);
  }

  // 6. Transaction description context boost (only when there is already a name/handle signal)
  if (bestScore >= 72) {
    const narrTokensA = getNarrationSignificantTokens(a.sampleNarrations);
    const narrTokensB = getNarrationSignificantTokens(b.sampleNarrations);
    let sharedDescCount = 0;
    for (const tok of narrTokensA) {
      if (narrTokensB.has(tok)) sharedDescCount++;
    }
    if (sharedDescCount >= 1) {
      bestScore = Math.min(98, bestScore + 3);
      if (!reasons.some((r) => r.includes('description'))) {
        reasons.push('Similar transaction descriptions');
      }
    }
  }

  return {
    score: Math.min(99, bestScore),
    reasons: Array.from(new Set(reasons)),
    strongIdentifierMatch,
  };
}

/**
 * Picks the cleanest human-readable canonical name from a duplicate cluster.
 * Prefers existing tracked Entity name, or the longest clean Title-Cased multi-word name.
 */
function chooseSuggestedCanonicalName(items: DuplicateCandidateItem[]): string {
  const tracked = items.filter((i) => i.kind === 'entity');
  if (tracked.length > 0) {
    // Prefer tracked entity with the most transactions or cleanest full name
    return [...tracked].sort((a, b) => b.txCount - a.txCount || b.label.length - a.label.length)[0].label;
  }

  // Among unlinked items, prefer multi-word spaced names (e.g. "mayank jain" over "Maya Nk" or "Mayank")
  const scored = items.map((item) => {
    const trimmed = item.label.trim();
    const words = trimmed.split(/\s+/).filter(Boolean);
    const hasSpace = words.length >= 2;
    const looksLikeSplitWord = words.length === 2 && words[1].length <= 2; // e.g., "Maya Nk"
    let rank = trimmed.length;
    if (hasSpace && !looksLikeSplitWord) rank += 25;
    if (looksLikeSplitWord) rank -= 15;
    if (/[a-z]/.test(trimmed) && /[A-Z]/.test(trimmed)) rank += 4;
    return { item, rank };
  });

  scored.sort((a, b) => b.rank - a.rank || b.item.txCount - a.item.txCount);
  const raw = scored[0]?.item.label || items[0]?.label || 'Beneficiary';

  // Convert all-lowercase or all-uppercase to clean Title Case
  if (raw === raw.toLowerCase() || raw === raw.toUpperCase()) {
    return raw
      .toLowerCase()
      .split(/\s+/)
      .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : ''))
      .join(' ');
  }
  return raw;
}

/**
 * Scans all tracked entities and unlinked counterparties to suggest possible
 * duplicate beneficiary clusters. Never auto-merges; returns structured suggestions
 * for explicit user review and confirmation.
 */
export function findDuplicateBeneficiarySuggestions(
  transactions: Transaction[],
  entities: Entity[],
  dismissedPairKeys: Set<string> = new Set()
): DuplicateSuggestionCluster[] {
  const candidates: DuplicateCandidateItem[] = [];
  const entityMap = new Map(entities.map((e) => [e.id, e]));

  // Pre-aggregate metrics per tracked entity
  const entityTxStats = new Map<
    string,
    { txCount: number; paid: number; received: number; upis: Set<string>; accs: Set<string>; narrs: string[] }
  >();

  for (const tx of transactions) {
    if (tx.isInternalTransfer) continue;
    const ent = resolveTransactionEntity(tx, entities, entityMap);
    if (!ent) continue;
    const stat = entityTxStats.get(ent.id) || {
      txCount: 0,
      paid: 0,
      received: 0,
      upis: new Set<string>(),
      accs: new Set<string>(),
      narrs: [],
    };
    stat.txCount += 1;
    stat.paid += tx.debit;
    stat.received += tx.credit;
    if (tx.upiId) stat.upis.add(tx.upiId.trim().toLowerCase());
    for (const accId of extractAccountIdentifiersFromText(tx.originalNarration)) {
      stat.accs.add(accId);
    }
    if (stat.narrs.length < 5) stat.narrs.push(tx.originalNarration);
    entityTxStats.set(ent.id, stat);
  }

  for (const ent of entities) {
    const stat = entityTxStats.get(ent.id);
    candidates.push({
      id: `ent:${ent.id}`,
      kind: 'entity',
      entityId: ent.id,
      label: ent.name,
      entityType: ent.entityType,
      aliases: ent.aliases,
      upiIds: Array.from(new Set([...ent.upiIds, ...(stat ? Array.from(stat.upis) : [])])),
      accountIdentifiers: Array.from(
        new Set([...(ent.accountIdentifiers || []), ...(stat ? Array.from(stat.accs) : [])])
      ),
      sampleNarrations: stat?.narrs || [],
      txCount: stat?.txCount || 0,
      totalPaid: stat?.paid || 0,
      totalReceived: stat?.received || 0,
      isDemo: Boolean(ent.isDemo),
    });
  }

  // Add unlinked counterparties
  const unlinkedList = getUnlinkedCounterparties(transactions, entities);
  const unlinkedNarrations = new Map<string, { narrs: string[]; isDemo: boolean }>();
  for (const tx of transactions) {
    if (tx.isInternalTransfer) continue;
    const key = tx.beneficiary.trim().toLowerCase();
    if (!key || key === 'unknown') continue;
    const entry = unlinkedNarrations.get(key) || { narrs: [], isDemo: Boolean(tx.isDemo) };
    if (entry.narrs.length < 5) entry.narrs.push(tx.originalNarration);
    unlinkedNarrations.set(key, entry);
  }

  for (const u of unlinkedList) {
    const extra = unlinkedNarrations.get(u.key);
    candidates.push({
      id: `unlinked:${u.key}`,
      kind: 'unlinked',
      unlinkedKey: u.key,
      label: u.beneficiary,
      entityType: u.suggestedEntityType,
      aliases: [u.beneficiary],
      upiIds: u.upiIds,
      accountIdentifiers: u.accountIdentifiers,
      sampleNarrations: extra?.narrs || [u.sampleNarration],
      txCount: u.count,
      totalPaid: u.totalPaid,
      totalReceived: u.totalReceived,
      isDemo: extra?.isDemo ?? false,
    });
  }

  // Cap pairwise scan for extreme edge cases (top 250 by volume) to stay instantaneous in browser
  const pool =
    candidates.length > 250
      ? [...candidates]
          .sort((a, b) => b.totalPaid + b.totalReceived - (a.totalPaid + a.totalReceived))
          .slice(0, 250)
      : candidates;

  // Score all qualifying pairs
  interface Edge {
    idxA: number;
    idxB: number;
    pairKey: string;
    score: number;
    reasons: string[];
    strongIdentifierMatch: boolean;
  }

  const edges: Edge[] = [];
  for (let i = 0; i < pool.length; i++) {
    for (let j = i + 1; j < pool.length; j++) {
      const pairKey = makeCanonicalPairKey(pool[i].id, pool[j].id);
      if (dismissedPairKeys.has(pairKey)) continue;
      const res = scoreBeneficiaryPair(pool[i], pool[j]);
      if (res.score >= 76) {
        edges.push({
          idxA: i,
          idxB: j,
          pairKey,
          score: res.score,
          reasons: res.reasons,
          strongIdentifierMatch: res.strongIdentifierMatch,
        });
      }
    }
  }

  // Sort edges highest score first for clean greedy Union-Find clustering
  edges.sort((a, b) => b.score - a.score);

  const parent = pool.map((_, idx) => idx);
  const find = (x: number): number => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  };

  const clusterMembers = new Map<number, number[]>();
  pool.forEach((_, idx) => clusterMembers.set(idx, [idx]));

  const acceptedEdges: Edge[] = [];

  for (const edge of edges) {
    const rootA = find(edge.idxA);
    const rootB = find(edge.idxB);
    if (rootA === rootB) {
      acceptedEdges.push(edge);
      continue;
    }

    const memA = clusterMembers.get(rootA) || [rootA];
    const memB = clusterMembers.get(rootB) || [rootB];
    if (memA.length + memB.length > 6) continue;

    // Prevent transitive bridging between conflicting person surnames (e.g. Rahul Sharma + Rahul + Rahul Verma)
    if (!edge.strongIdentifierMatch) {
      const namesA = memA.flatMap((idx) => [pool[idx].label, ...pool[idx].aliases]);
      const namesB = memB.flatMap((idx) => [pool[idx].label, ...pool[idx].aliases]);
      const allPeople =
        memA.every((idx) => pool[idx].entityType === 'person') &&
        memB.every((idx) => pool[idx].entityType === 'person');
      if (allPeople && haveConflictingPersonSurnames(namesA, namesB)) {
        continue;
      }
    }

    parent[rootB] = rootA;
    clusterMembers.set(rootA, [...memA, ...memB]);
    clusterMembers.delete(rootB);
    acceptedEdges.push(edge);
  }

  // Build output clusters for groups with >= 2 members
  const suggestions: DuplicateSuggestionCluster[] = [];

  for (const [, memberIndices] of clusterMembers.entries()) {
    if (memberIndices.length < 2) continue;

    const indexSet = new Set(memberIndices);
    const items = memberIndices
      .map((idx) => pool[idx])
      .sort((a, b) => b.totalPaid + b.totalReceived - (a.totalPaid + a.totalReceived));

    const clusterEdges = acceptedEdges.filter(
      (e) => indexSet.has(e.idxA) && indexSet.has(e.idxB)
    );
    if (clusterEdges.length === 0) continue;

    const maxScore = Math.max(...clusterEdges.map((e) => e.score));
    const reasons = Array.from(new Set(clusterEdges.flatMap((e) => e.reasons))).slice(0, 4);
    const pairKeys: string[] = [];
    for (let i = 0; i < items.length; i++) {
      for (let j = i + 1; j < items.length; j++) {
        pairKeys.push(makeCanonicalPairKey(items[i].id, items[j].id));
      }
    }

    const combinedAliases = Array.from(
      new Set(items.flatMap((it) => [it.label, ...it.aliases]).map((s) => s.trim()).filter(Boolean))
    );
    const combinedUpiIds = Array.from(
      new Set(items.flatMap((it) => it.upiIds).map((u) => u.trim().toLowerCase()).filter(Boolean))
    );
    const combinedAccountIdentifiers = Array.from(
      new Set(
        items
          .flatMap((it) => it.accountIdentifiers)
          .map((x) => x.trim().toUpperCase())
          .filter(Boolean)
      )
    );

    const suggestedEntityType =
      items.find((i) => i.kind === 'entity')?.entityType ||
      (items.some((i) => i.entityType === 'merchant') ? 'merchant' : 'person');

    suggestions.push({
      clusterId: items.map((i) => i.id).sort().join('__'),
      pairKeys,
      suggestedName: chooseSuggestedCanonicalName(items),
      suggestedEntityType,
      confidenceScore: maxScore,
      matchReasons: reasons,
      items,
      combinedAliases,
      combinedUpiIds,
      combinedAccountIdentifiers,
      combinedTxCount: items.reduce((s, it) => s + it.txCount, 0),
      combinedPaid: items.reduce((s, it) => s + it.totalPaid, 0),
      combinedReceived: items.reduce((s, it) => s + it.totalReceived, 0),
    });
  }

  return suggestions.sort(
    (a, b) => b.confidenceScore - a.confidenceScore || b.combinedPaid + b.combinedReceived - (a.combinedPaid + a.combinedReceived)
  );
}
