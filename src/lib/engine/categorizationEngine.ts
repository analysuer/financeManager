import { db } from '../../db/database';
import type {
  CategorizationRule,
  ClassificationStatus,
  Entity,
  FinancialClassification,
  RuleMatchField,
  RuleMatchType,
  Transaction,
} from '../../types/finance';
import { isLikelyMerchantName } from '../parser/narrationParser';
import { daysBetweenIso, generateId } from '../utils';
import { inferTransactionClassification } from './accountingEngine';
import { resolveTransactionEntity } from './beneficiaryCore';

export const HIGH_CONFIDENCE_THRESHOLD = 85;
export const REVIEW_CONFIDENCE_THRESHOLD = 50;

export interface SimilarTransactionMatch {
  transaction: Transaction;
  confidence: 'high' | 'review';
  confidenceScore: number; // 0-100
  reason: string;
  matchSignals: string[];
  matchField: RuleMatchField;
}

export interface RuleEvaluationResult {
  matchedRule?: CategorizationRule;
  classification?: FinancialClassification;
  categoryId?: string;
  subcategory?: string;
  confidence: 'high' | 'review' | 'uncategorized';
  confidenceScore: number; // 0-100
  matchReason?: string;
}

type MatchableTx = Pick<
  Transaction,
  'beneficiary' | 'upiId' | 'normalizedNarration' | 'originalNarration' | 'referenceNo' | 'debit' | 'credit'
> & { entityId?: string };

/**
 * Canonical merchant brand map so different bank narrations for the same merchant
 * (e.g. HDFC "UPI-SWIGGY", Axis "BUNDL TECHNOLOGIES", Kotak "POS SWIGGY INSTAMART")
 * resolve cleanly across banks without false-merging unrelated people.
 */
const MERCHANT_BRAND_ALIASES: Array<{ brand: string; patterns: RegExp[] }> = [
  { brand: 'swiggy', patterns: [/\bswiggy\b/i, /\bbundl\s*tech/i, /\binstamart\b/i] },
  { brand: 'zomato', patterns: [/\bzomato\b/i, /\beternal\s*ltd\b/i] },
  { brand: 'amazon', patterns: [/\bamazon\b/i, /\bamzn\b/i] },
  { brand: 'flipkart', patterns: [/\bflipkart\b/i, /\bekart\b/i] },
  { brand: 'blinkit', patterns: [/\bblinkit\b/i, /\bgrofers\b/i] },
  { brand: 'zepto', patterns: [/\bzepto\b/i, /\bkiranakart\b/i] },
  { brand: 'bigbasket', patterns: [/\bbigbasket\b/i, /\bsupermarket\s*grocery\b/i] },
  { brand: 'uber', patterns: [/\buber\b/i] },
  { brand: 'ola', patterns: [/\bola\s*(cabs|money|electric|india)?\b/i, /\bani\s*tech/i] },
  { brand: 'groww', patterns: [/\bgroww\b/i, /\bnextbillion\b/i] },
  { brand: 'zerodha', patterns: [/\bzerodha\b/i, /\bcoin\s*zerodha\b/i] },
  { brand: 'airtel', patterns: [/\bairtel\b/i, /\bbharti\s*airtel\b/i] },
  { brand: 'jio', patterns: [/\bjio\b/i, /\breliance\s*jio\b/i] },
  { brand: 'bescom', patterns: [/\bbescom\b/i] },
  { brand: 'tata_power', patterns: [/\btata\s*power\b/i] },
  { brand: 'indian_oil', patterns: [/\bindian\s*oil\b/i, /\biocl\b/i] },
  { brand: 'hpcl', patterns: [/\bhindustan\s*petro/i, /\bhpcl\b/i] },
  { brand: 'bpcl', patterns: [/\bbharat\s*petro/i, /\bbpcl\b/i] },
  { brand: 'apollo_pharmacy', patterns: [/\bapollo\s*(pharm|hosp|health|247)/i] },
  { brand: 'netflix', patterns: [/\bnetflix\b/i] },
  { brand: 'spotify', patterns: [/\bspotify\b/i] },
  { brand: 'irctc', patterns: [/\birctc\b/i, /\bindian\s*rail/i] },
  { brand: 'indigo', patterns: [/\bindigo\b/i, /\binterglobe\s*aviation\b/i] },
  { brand: 'myntra', patterns: [/\bmyntra\b/i] },
  { brand: 'decathlon', patterns: [/\bdecathlon\b/i] },
  { brand: 'third_wave_coffee', patterns: [/\bthird\s*wave\b/i] },
  { brand: 'starbucks', patterns: [/\bstarbucks\b/i, /\btata\s*starbucks\b/i] },
  { brand: 'udemy', patterns: [/\budemy\b/i] },
  { brand: 'bookmyshow', patterns: [/\bbookmyshow\b/i, /\bbigtree\s*ent/i] },
  { brand: 'cred', patterns: [/\bcred\s*(club|pay|bill)?\b/i, /\bdreamplug\b/i] },
  { brand: 'urban_company', patterns: [/\burban\s*company\b/i, /\burbanclap\b/i] },
];

const NOISE_TOKENS = new Set([
  'upi', 'dr', 'cr', 'neft', 'imps', 'rtgs', 'pos', 'atm', 'ach', 'nach', 'ecs',
  'to', 'by', 'from', 'via', 'for', 'the', 'and', 'transfer', 'payment', 'pay',
  'order', 'india', 'pvt', 'ltd', 'private', 'limited', 'services', 'service',
  'solutions', 'technologies', 'tech', 'retail', 'online', 'store', 'stores',
  'bangalore', 'bengaluru', 'mumbai', 'delhi', 'hyderabad', 'pune', 'chennai',
  'kolkata', 'gurgaon', 'gurugram', 'noida', 'hdfc', 'sbin', 'sbi', 'icic',
  'icici', 'utib', 'axis', 'kkbk', 'kotak', 'punb', 'pnb', 'okaxis', 'okhdfcbank',
  'okicici', 'oksbi', 'ybl', 'ibl', 'axl', 'paytm', 'apl', 'p2m', 'p2a', 'ref',
  'utr', 'txn', 'bill', 'card', 'debit', 'credit', 'bank', 'account', 'self',
]);

export function detectCanonicalMerchantBrand(tx: Pick<Transaction, 'beneficiary' | 'originalNarration' | 'upiId'>): string | undefined {
  const combined = `${tx.beneficiary} ${tx.originalNarration} ${tx.upiId || ''}`;
  for (const entry of MERCHANT_BRAND_ALIASES) {
    if (entry.patterns.some((p) => p.test(combined))) {
      return entry.brand;
    }
  }
  return undefined;
}

export function detectCanonicalBrandFromPattern(pattern: string): string | undefined {
  const cleaned = pattern.trim();
  if (!cleaned) return undefined;
  for (const entry of MERCHANT_BRAND_ALIASES) {
    if (
      entry.brand.replace(/_/g, ' ') === cleaned.toLowerCase() ||
      entry.patterns.some((p) => p.test(cleaned))
    ) {
      return entry.brand;
    }
  }
  return undefined;
}

export function extractMeaningfulTokens(text: string): string[] {
  return Array.from(
    new Set(
      text
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter((tok) => tok.length >= 3 && !/^\d+$/.test(tok) && !NOISE_TOKENS.has(tok))
    )
  );
}

export function extractUpiUsername(upiId?: string): string | undefined {
  if (!upiId || !upiId.includes('@')) return undefined;
  const user = upiId.split('@')[0].toLowerCase().replace(/[^a-z0-9]/g, '');
  return user.length >= 3 ? user : undefined;
}

export function extractMandateOrIdentifierPrefix(tx: Pick<Transaction, 'originalNarration' | 'referenceNo'>): string | undefined {
  // Capture recurring NACH/ACH mandate identifiers or corporate prefixes (e.g. "ACH D-HDFC BANK AUTO LOAN", "NACH/DR/HDFC BANK AUTO LOAN")
  const m = tx.originalNarration.match(
    /\b(?:ACH|NACH|ECS|SI)[-\s/]+(?:(?:DEBIT|CREDIT|DR|CR|D|C)[-\s/]+)?([A-Z0-9 ]{5,32})/i
  );
  if (m && m[1]) {
    const cleaned = m[1].replace(/\b\d{5,}\b/g, '').trim().toLowerCase();
    if (cleaned.length >= 5) return cleaned;
  }
  return undefined;
}

function getTxDirection(tx: Pick<Transaction, 'debit' | 'credit'>): 'debit' | 'credit' | 'none' {
  if (tx.debit > 0 && tx.credit === 0) return 'debit';
  if (tx.credit > 0 && tx.debit === 0) return 'credit';
  return 'none';
}

export function doesRuleMatchTransaction(
  rule: Pick<CategorizationRule, 'enabled' | 'transactionDirection' | 'matchField' | 'matchType' | 'pattern'> & {
    isPersonRule?: boolean;
  },
  tx: MatchableTx
): boolean {
  if (!rule.enabled) return false;
  if (rule.transactionDirection === 'debit' && tx.debit <= 0) return false;
  if (rule.transactionDirection === 'credit' && tx.credit <= 0) return false;

  const pattern = rule.pattern.trim().toLowerCase();
  if (!pattern) return false;

  const testValue = (val: string | undefined): boolean => {
    if (!val) return false;
    const target = val.trim().toLowerCase();
    switch (rule.matchType) {
      case 'exact':
        return target === pattern;
      case 'startsWith':
        return target.startsWith(pattern);
      case 'regex':
        try {
          return new RegExp(rule.pattern, 'i').test(val);
        } catch {
          return false;
        }
      case 'contains':
      default: {
        // Guard short patterns (< 5 chars) and person rules with token boundaries
        // so e.g. "ram" never matches "instagram" and "ola" never matches "chocolate"
        if (rule.isPersonRule || pattern.length < 5) {
          const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          return new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, 'i').test(target);
        }
        return target.includes(pattern);
      }
    }
  };

  let directMatch = false;
  switch (rule.matchField) {
    case 'upiId':
      directMatch = testValue(tx.upiId);
      break;
    case 'beneficiary':
      directMatch = testValue(tx.beneficiary);
      break;
    case 'normalizedNarration':
      directMatch = testValue(tx.normalizedNarration) || testValue(tx.originalNarration);
      break;
    case 'referenceNo':
      directMatch = testValue(tx.referenceNo);
      break;
    case 'any':
      directMatch =
        testValue(tx.upiId) ||
        testValue(tx.beneficiary) ||
        testValue(tx.normalizedNarration) ||
        testValue(tx.originalNarration) ||
        testValue(tx.referenceNo);
      break;
  }

  if (directMatch) return true;

  // Cross-bank canonical merchant brand matching for non-person 'contains' rules
  // (e.g., rule "swiggy" also catches Axis "BUNDL TECHNOLOGIES PVT LTD" and ICICI "INSTAMART")
  if (
    !rule.isPersonRule &&
    rule.matchType === 'contains' &&
    (rule.matchField === 'any' ||
      rule.matchField === 'beneficiary' ||
      rule.matchField === 'normalizedNarration')
  ) {
    const ruleBrand = detectCanonicalBrandFromPattern(pattern);
    if (ruleBrand) {
      const txBrand = detectCanonicalMerchantBrand(tx);
      if (txBrand && txBrand === ruleBrand) {
        return true;
      }
    }
  }

  return false;
}

export function computeRuleConfidenceScore(
  rule: Pick<CategorizationRule, 'matchField' | 'matchType' | 'confidence' | 'isPersonRule' | 'pattern'>
): { score: number; effectiveConfidence: 'high' | 'review' } {
  const trimmedLen = rule.pattern.trim().length;
  const isKnownBrand = !rule.isPersonRule && Boolean(detectCanonicalBrandFromPattern(rule.pattern));

  // Base score by signal precision
  let score = 80;

  if (rule.matchField === 'upiId') {
    score = rule.matchType === 'exact' ? 98 : 90;
  } else if (rule.matchField === 'beneficiary') {
    score = rule.matchType === 'exact' ? 94 : isKnownBrand ? 90 : rule.matchType === 'startsWith' ? 88 : 86;
  } else if (rule.matchField === 'referenceNo') {
    score = rule.matchType === 'exact' ? 95 : 87;
  } else if (rule.matchField === 'normalizedNarration') {
    score = rule.matchType === 'exact' ? 92 : isKnownBrand ? 90 : trimmedLen >= 5 ? 87 : 76;
  } else {
    // 'any' field
    score = isKnownBrand ? 90 : trimmedLen >= 5 ? 86 : 74;
  }

  // Strict person-identity safety invariant:
  // Never automatically assign high-confidence match on fuzzy/partial person name rules!
  const isFuzzyPerson =
    rule.isPersonRule && rule.matchField !== 'upiId' && rule.matchType !== 'exact';

  if (isFuzzyPerson) {
    return {
      score: Math.min(score, 62),
      effectiveConfidence: 'review',
    };
  }

  if (rule.confidence === 'review') {
    return {
      score: Math.min(score, 74),
      effectiveConfidence: 'review',
    };
  }

  const effectiveConfidence = score >= HIGH_CONFIDENCE_THRESHOLD ? 'high' : 'review';
  return { score, effectiveConfidence };
}

export function evaluateRulesForTransaction(
  tx: MatchableTx,
  rules: CategorizationRule[],
  entities?: Entity[]
): RuleEvaluationResult {
  // Resolve canonical beneficiary entity if directory is provided so rules match across ALL aliases & UPI IDs
  const resolvedEntity =
    entities && entities.length > 0 ? resolveTransactionEntity(tx, entities) : undefined;

  const doesRuleMatchViaEntityAlias = (rule: CategorizationRule): boolean => {
    if (!resolvedEntity) return false;
    if (!rule.enabled) return false;
    if (rule.transactionDirection === 'debit' && tx.debit <= 0) return false;
    if (rule.transactionDirection === 'credit' && tx.credit <= 0) return false;

    const pattern = rule.pattern.trim().toLowerCase();
    if (!pattern) return false;

    const candidateUpiIds = resolvedEntity.upiIds.map((u) => u.trim().toLowerCase());
    const candidateNames = [resolvedEntity.name, ...resolvedEntity.aliases].map((n) =>
      n.trim().toLowerCase()
    );

    if (rule.matchField === 'upiId') {
      return candidateUpiIds.some((u) =>
        rule.matchType === 'exact' ? u === pattern : u.includes(pattern)
      );
    }
    if (rule.matchField === 'beneficiary' || rule.matchField === 'any') {
      if (candidateUpiIds.some((u) => u === pattern)) return true;
      return candidateNames.some((n) => {
        if (rule.matchType === 'exact') return n === pattern;
        if (rule.matchType === 'startsWith') return n.startsWith(pattern);
        if (rule.isPersonRule || pattern.length < 5) {
          const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          return new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, 'i').test(n);
        }
        return n.includes(pattern);
      });
    }
    return false;
  };

  // Evaluate all matching rules and pick the highest-scoring calibrated match
  let best: RuleEvaluationResult | null = null;

  for (const rule of rules) {
    const directMatch = doesRuleMatchTransaction(rule, tx);
    const aliasMatch = !directMatch && doesRuleMatchViaEntityAlias(rule);
    if (!directMatch && !aliasMatch) continue;

    const { score, effectiveConfidence } = computeRuleConfidenceScore(rule);
    const ruleBrand = !rule.isPersonRule ? detectCanonicalBrandFromPattern(rule.pattern) : undefined;
    const txLower = `${tx.beneficiary} ${tx.originalNarration} ${tx.upiId || ''}`.toLowerCase();
    const matchedViaBrandAlias =
      directMatch && Boolean(ruleBrand) && !txLower.includes(rule.pattern.trim().toLowerCase());

    const aliasAdjustedScore = aliasMatch
      ? resolvedEntity?.entityType === 'person' && rule.matchField !== 'upiId' && rule.matchType !== 'exact'
        ? Math.min(score, 76)
        : Math.max(score, 90)
      : matchedViaBrandAlias
        ? Math.max(score, 90)
        : score;
    const finalConfidence: 'high' | 'review' =
      rule.confidence === 'review' || aliasAdjustedScore < HIGH_CONFIDENCE_THRESHOLD
        ? 'review'
        : effectiveConfidence;

    const candidate: RuleEvaluationResult = {
      matchedRule: rule,
      classification: rule.classification,
      categoryId: rule.categoryId || undefined,
      subcategory: rule.subcategory,
      confidence: finalConfidence,
      confidenceScore: aliasAdjustedScore,
      matchReason: aliasMatch
        ? `Rule "${rule.name}" matched via beneficiary alias "${resolvedEntity?.name}"`
        : matchedViaBrandAlias
          ? `Rule "${rule.name}" matched cross-bank merchant alias for "${ruleBrand?.replace(/_/g, ' ')}"`
          : `Rule "${rule.name}" matched ${rule.matchField} (${rule.matchType} "${rule.pattern}")`,
    };

    if (
      !best ||
      candidate.confidenceScore > best.confidenceScore ||
      (candidate.confidenceScore === best.confidenceScore &&
        candidate.confidence === 'high' &&
        best.confidence !== 'high')
    ) {
      best = candidate;
    }
  }

  if (best) return best;
  return { confidence: 'uncategorized', confidenceScore: 0 };
}

export interface RecurringPatternDetection {
  isRecurring: boolean;
  occurrences: number;
  averageIntervalDays?: number;
  matchedClassification?: FinancialClassification;
  matchedCategoryId?: string;
  reason?: string;
}

/**
 * Detects recurring transaction patterns (e.g., monthly rent, EMI, SIP, broadband, utility)
 * based on same canonical entity / UPI ID / mandate / beneficiary, same direction, and
 * consistent amount cadence across historical transactions.
 */
export function detectRecurringTransactionPattern(
  tx: Pick<
    Transaction,
    | 'id'
    | 'accountId'
    | 'date'
    | 'debit'
    | 'credit'
    | 'beneficiary'
    | 'upiId'
    | 'entityId'
    | 'originalNarration'
    | 'normalizedNarration'
    | 'referenceNo'
  >,
  historyTxs: Transaction[],
  entities?: Entity[]
): RecurringPatternDetection {
  const txDir = getTxDirection(tx);
  const txAmt = tx.debit > 0 ? tx.debit : tx.credit;
  if (txDir === 'none' || txAmt <= 0 || historyTxs.length === 0) {
    return { isRecurring: false, occurrences: 0 };
  }

  const entityMap = entities ? new Map(entities.map((e) => [e.id, e])) : undefined;
  const txEnt = entities ? resolveTransactionEntity(tx, entities, entityMap) : undefined;
  const txUpi = tx.upiId?.trim().toLowerCase();
  const txMandate = extractMandateOrIdentifierPrefix(tx);
  const txBrand = detectCanonicalMerchantBrand(tx);
  const txBenef = tx.beneficiary.trim().toLowerCase();

  const peers = historyTxs.filter((h) => {
    if (h.id === tx.id || h.isInternalTransfer) return false;
    if (getTxDirection(h) !== txDir) return false;

    const hAmt = h.debit > 0 ? h.debit : h.credit;
    const tol = Math.max(50, txAmt * 0.05);
    if (Math.abs(hAmt - txAmt) > tol) return false;

    const hEnt = entities ? resolveTransactionEntity(h, entities, entityMap) : undefined;
    if (txEnt && hEnt && txEnt.id === hEnt.id) return true;
    if (txUpi && h.upiId && txUpi === h.upiId.trim().toLowerCase()) return true;
    const hMandate = extractMandateOrIdentifierPrefix(h);
    if (txMandate && hMandate && (txMandate === hMandate || txMandate.includes(hMandate) || hMandate.includes(txMandate))) {
      return true;
    }
    const hBrand = detectCanonicalMerchantBrand(h);
    if (txBrand && hBrand && txBrand === hBrand) return true;
    if (txBenef && txBenef !== 'unknown' && txBenef === h.beneficiary.trim().toLowerCase()) {
      return true;
    }
    return false;
  });

  if (peers.length === 0) {
    return { isRecurring: false, occurrences: 0 };
  }

  const dates = Array.from(new Set([...peers.map((p) => p.date), tx.date])).sort();
  if (dates.length < 2) {
    return { isRecurring: false, occurrences: peers.length };
  }

  const intervals: number[] = [];
  for (let i = 1; i < dates.length; i++) {
    intervals.push(daysBetweenIso(dates[i - 1], dates[i]));
  }
  const avgInterval = Math.round(intervals.reduce((s, d) => s + d, 0) / intervals.length);
  const isRegularCadence =
    (avgInterval >= 24 && avgInterval <= 38) || // monthly
    (avgInterval >= 6 && avgInterval <= 8) || // weekly
    (avgInterval >= 82 && avgInterval <= 98); // quarterly

  const isRecurring = peers.length >= 2 || (peers.length >= 1 && isRegularCadence);
  if (!isRecurring) {
    return { isRecurring: false, occurrences: peers.length };
  }

  // Check if confirmed manual history agrees on classification/category
  const confirmed = peers.filter(
    (p) => p.classificationStatus === 'manual' && p.classification && p.classification !== 'unclassified'
  );
  const clsVotes = new Map<FinancialClassification, number>();
  const catVotes = new Map<string, number>();
  for (const c of confirmed) {
    if (c.classification) clsVotes.set(c.classification, (clsVotes.get(c.classification) || 0) + 1);
    if (c.categoryId) catVotes.set(c.categoryId, (catVotes.get(c.categoryId) || 0) + 1);
  }
  const topCls = Array.from(clsVotes.entries()).sort((a, b) => b[1] - a[1])[0]?.[0];
  const topCat = Array.from(catVotes.entries()).sort((a, b) => b[1] - a[1])[0]?.[0];

  return {
    isRecurring: true,
    occurrences: peers.length + 1,
    averageIntervalDays: avgInterval,
    matchedClassification: topCls,
    matchedCategoryId: topCat,
    reason: `Recurring pattern (${peers.length + 1} occurrences, ~every ${avgInterval} days, ~₹${Math.round(txAmt).toLocaleString('en-IN')})`,
  };
}

export interface AutoClassificationDecision {
  classification: FinancialClassification;
  classificationStatus: ClassificationStatus;
  suggestedClassification?: FinancialClassification;
  categoryId?: string;
  suggestedCategoryId?: string;
  categoryConfidence: 'high' | 'review' | 'uncategorized';
  confidenceScore: number; // 0-100 calibrated
  reason: string;
  matchedSource: 'rule' | 'history' | 'recurring' | 'inference';
  matchedRuleId?: string;
  entityType: 'person' | 'merchant';
  isRecurring: boolean;
}

/**
 * Unified Phase 2 automatic classification & categorization engine.
 * Combines:
 * 1. User-approved rules (with beneficiary alias resolution)
 * 2. Previously classified merchants & beneficiaries (manual history + account/amount signals)
 * 3. Recurring transaction detection
 * 4. Conservative fallback to `inferTransactionClassification`
 *
 * Strict invariant: NEVER auto-confirms when confidenceScore < HIGH_CONFIDENCE_THRESHOLD (85).
 */
export function classifyAndCategorizeTransaction(
  tx: Transaction,
  context: {
    rules: CategorizationRule[];
    entities?: Entity[];
    historyTxs?: Transaction[];
  }
): AutoClassificationDecision {
  const { rules, entities = [], historyTxs = [] } = context;
  const entityMap = new Map(entities.map((e) => [e.id, e]));
  const resolvedEntity = resolveTransactionEntity(tx, entities, entityMap);
  const txBrand = detectCanonicalMerchantBrand(tx);
  const entityType: 'person' | 'merchant' = resolvedEntity
    ? resolvedEntity.entityType === 'person'
      ? 'person'
      : 'merchant'
    : txBrand || isLikelyMerchantName(tx.beneficiary)
      ? 'merchant'
      : 'person';

  const recurring = detectRecurringTransactionPattern(tx, historyTxs, entities);

  // 1. User-approved rules (including beneficiary alias resolution)
  const ruleEval = evaluateRulesForTransaction(tx, rules, entities);
  if (ruleEval.matchedRule) {
    const score = ruleEval.confidenceScore;
    const isHigh = ruleEval.confidence === 'high' && score >= HIGH_CONFIDENCE_THRESHOLD;
    const fallbackInf = !ruleEval.classification ? inferTransactionClassification(tx) : undefined;

    const classification: FinancialClassification = isHigh
      ? ruleEval.classification || fallbackInf?.classification || 'unclassified'
      : 'unclassified';
    const classificationStatus: ClassificationStatus =
      isHigh && classification !== 'unclassified' ? 'auto' : 'review';
    const suggestedClassification =
      classificationStatus === 'review'
        ? ruleEval.classification || fallbackInf?.suggestedClassification || fallbackInf?.classification
        : undefined;

    return {
      classification,
      classificationStatus,
      suggestedClassification,
      categoryId: isHigh ? ruleEval.categoryId : undefined,
      suggestedCategoryId: !isHigh ? ruleEval.categoryId : undefined,
      categoryConfidence: ruleEval.categoryId ? (isHigh ? 'high' : 'review') : 'uncategorized',
      confidenceScore: score,
      reason: recurring.isRecurring
        ? `${ruleEval.matchReason} · ${recurring.reason}`
        : ruleEval.matchReason || 'Matched user classification rule',
      matchedSource: 'rule',
      matchedRuleId: ruleEval.matchedRule.id,
      entityType,
      isRecurring: recurring.isRecurring,
    };
  }

  // 2. Previously classified manual history for same merchant/beneficiary/entity/UPI
  const txDir = getTxDirection(tx);
  const txUpi = tx.upiId?.trim().toLowerCase();
  const txBenef = tx.beneficiary.trim().toLowerCase();

  const manualHistory = historyTxs.filter(
    (h) =>
      h.id !== tx.id &&
      !h.isInternalTransfer &&
      h.classificationStatus === 'manual' &&
      h.classification &&
      h.classification !== 'unclassified' &&
      getTxDirection(h) === txDir
  );

  const matchingHistory = manualHistory.filter((h) => {
    const hEnt = resolveTransactionEntity(h, entities, entityMap);
    if (resolvedEntity && hEnt && resolvedEntity.id === hEnt.id) return true;
    if (txUpi && h.upiId && txUpi === h.upiId.trim().toLowerCase()) return true;
    const hBrand = detectCanonicalMerchantBrand(h);
    if (txBrand && hBrand && txBrand === hBrand) return true;
    if (entityType === 'merchant' && txBenef && txBenef !== 'unknown' && txBenef === h.beneficiary.trim().toLowerCase()) {
      return true;
    }
    return false;
  });

  if (matchingHistory.length > 0) {
    const clsCounts = new Map<FinancialClassification, number>();
    const catCounts = new Map<string, number>();
    let sameAccountCount = 0;
    for (const h of matchingHistory) {
      if (h.classification) {
        clsCounts.set(h.classification, (clsCounts.get(h.classification) || 0) + 1);
      }
      if (h.categoryId) {
        catCounts.set(h.categoryId, (catCounts.get(h.categoryId) || 0) + 1);
      }
      if (h.accountId === tx.accountId) sameAccountCount++;
    }

    const sortedCls = Array.from(clsCounts.entries()).sort((a, b) => b[1] - a[1]);
    const [topCls, topClsCount] = sortedCls[0];
    const agreementRatio = topClsCount / matchingHistory.length;
    const topCatEntry = Array.from(catCounts.entries()).sort((a, b) => b[1] - a[1])[0];
    const topCat = topCatEntry && topCatEntry[1] / matchingHistory.length >= 0.7 ? topCatEntry[0] : undefined;

    let score = 70;
    if (agreementRatio === 1) {
      if (entityType === 'merchant') {
        score = matchingHistory.length >= 2 ? 93 : 88;
      } else {
        // Person: require strong identity (entity/UPI) + either ≥2 consistent matches or recurring pattern to reach >=85
        const strongPersonId = Boolean(resolvedEntity || txUpi);
        if (strongPersonId && (matchingHistory.length >= 2 || recurring.isRecurring)) {
          score = recurring.isRecurring ? 90 : 87;
        } else {
          score = 72; // Conservative review for single-occurrence or weak-ID person match
        }
      }
      if (sameAccountCount > 0) score = Math.min(96, score + 2);
    } else if (agreementRatio >= 0.75) {
      score = 74; // Mixed history -> always review!
    } else {
      score = 58; // Conflicting history -> always review!
    }

    const isHigh = score >= HIGH_CONFIDENCE_THRESHOLD;
    const subjectLabel = resolvedEntity?.name || tx.beneficiary;
    const reason = recurring.isRecurring
      ? `Previously classified ${entityType} "${subjectLabel}" (${topClsCount}/${matchingHistory.length} manual matches) · ${recurring.reason}`
      : `Previously classified ${entityType} "${subjectLabel}" (${topClsCount}/${matchingHistory.length} manual matches)`;

    return {
      classification: isHigh ? topCls : 'unclassified',
      classificationStatus: isHigh ? 'auto' : 'review',
      suggestedClassification: isHigh ? undefined : topCls,
      categoryId: isHigh ? topCat : undefined,
      suggestedCategoryId: !isHigh ? topCat : undefined,
      categoryConfidence: topCat ? (isHigh ? 'high' : 'review') : 'uncategorized',
      confidenceScore: score,
      reason,
      matchedSource: recurring.isRecurring ? 'recurring' : 'history',
      entityType,
      isRecurring: recurring.isRecurring,
    };
  }

  // 3. Conservative inference fallback (never auto-confirms when confidenceScore < 85)
  const inferred = inferTransactionClassification(tx);
  const isHigh =
    inferred.classificationStatus === 'auto' &&
    inferred.confidenceScore >= HIGH_CONFIDENCE_THRESHOLD;

  return {
    classification: isHigh ? inferred.classification : 'unclassified',
    classificationStatus: isHigh ? 'auto' : 'review',
    suggestedClassification: isHigh
      ? undefined
      : inferred.suggestedClassification ||
        (inferred.classification !== 'unclassified' ? inferred.classification : undefined),
    categoryId: undefined,
    suggestedCategoryId: undefined,
    categoryConfidence: 'uncategorized',
    confidenceScore: inferred.confidenceScore,
    reason: recurring.isRecurring
      ? `${inferred.classificationReason} · ${recurring.reason}`
      : inferred.classificationReason,
    matchedSource: 'inference',
    entityType,
    isRecurring: recurring.isRecurring,
  };
}

/**
 * Multi-bank similarity finder with calibrated 0-100 confidence scores.
 * Finds matching historical transactions across ALL banks (HDFC, SBI, ICICI, Axis, Kotak, PNB, etc.)
 * even when narration formats differ completely across banks.
 *
 * Strict person-name guard:
 *  - Exact UPI ID match -> 98% (High)
 *  - Same person full name with DIFFERENT UPI IDs -> 58% (Review only, warning shown!)
 *  - Partial/similar person name (e.g., "Rahul Sharma" vs "Rahul Verma") -> 55% (Review only!)
 *  - Canonical merchant brand across banks (e.g., HDFC "UPI-SWIGGY" vs Axis "BUNDL TECHNOLOGIES") -> 92-94% (High)
 */
export function findSimilarTransactions(
  sourceTx: Transaction,
  allTransactions: Transaction[]
): SimilarTransactionMatch[] {
  const matches: SimilarTransactionMatch[] = [];
  const srcUpi = sourceTx.upiId?.trim().toLowerCase();
  const srcUpiUser = extractUpiUsername(srcUpi);
  const srcBenef = sourceTx.beneficiary.trim().toLowerCase();
  const srcBrand = detectCanonicalMerchantBrand(sourceTx);
  const srcIsMerchant = Boolean(srcBrand) || isLikelyMerchantName(sourceTx.beneficiary);
  const srcTokens = extractMeaningfulTokens(`${sourceTx.beneficiary} ${sourceTx.normalizedNarration}`);
  const srcTokenSet = new Set(srcTokens);
  const srcMandate = extractMandateOrIdentifierPrefix(sourceTx);
  const srcDir = getTxDirection(sourceTx);
  const srcNameParts = srcBenef.split(/\s+/).filter((p) => p.length >= 2);
  const srcFirstToken = srcNameParts[0] || '';

  for (const tx of allTransactions) {
    if (tx.id === sourceTx.id) continue;
    if (tx.isInternalTransfer) continue;

    const txUpi = tx.upiId?.trim().toLowerCase();
    const txUpiUser = extractUpiUsername(txUpi);
    const txBenef = tx.beneficiary.trim().toLowerCase();
    const txBrand = detectCanonicalMerchantBrand(tx);
    const txTokens = extractMeaningfulTokens(`${tx.beneficiary} ${tx.normalizedNarration}`);
    const txMandate = extractMandateOrIdentifierPrefix(tx);
    const txDir = getTxDirection(tx);
    const sameDirection = srcDir === 'none' || txDir === 'none' || srcDir === txDir;
    const crossBankNote = tx.bankName !== sourceTx.bankName ? ` across ${tx.bankName}` : '';

    let score = 0;
    let matchField: RuleMatchField = 'normalizedNarration';
    const signals: string[] = [];
    let forceReview = false;

    // Signal 1: Exact UPI ID match (strongest identifier across all Indian banks)
    if (srcUpi && txUpi && srcUpi === txUpi) {
      score = 98;
      matchField = 'upiId';
      signals.push(`Exact UPI ID (${srcUpi})${crossBankNote}`);
    }
    // Person conflict guard: BOTH have different UPI IDs and it's a person -> NEVER auto-match!
    else if (srcUpi && txUpi && srcUpi !== txUpi && !srcIsMerchant) {
      if (srcBenef && txBenef === srcBenef) {
        score = 58;
        matchField = 'beneficiary';
        forceReview = true;
        signals.push(`Same name "${tx.beneficiary}" but different UPI ID (${txUpi}) — verify identity`);
      } else if (srcFirstToken.length >= 4 && txBenef.startsWith(srcFirstToken)) {
        score = 52;
        matchField = 'beneficiary';
        forceReview = true;
        signals.push(`Similar person name "${tx.beneficiary}" with different UPI ID — verify identity`);
      } else {
        continue;
      }
    }
    // Signal 2: Canonical Merchant Brand match across different bank narration formats!
    else if (srcBrand && txBrand && srcBrand === txBrand) {
      score = 94;
      matchField = 'beneficiary';
      signals.push(`Same merchant brand "${srcBrand.replace(/_/g, ' ')}"${crossBankNote}`);
      if (srcUpiUser && txUpiUser && (srcUpiUser === txUpiUser || txUpiUser.includes(srcUpiUser) || srcUpiUser.includes(txUpiUser))) {
        score = 96;
        signals.push(`Related UPI handle (${txUpi})`);
      }
    }
    // Signal 3: Exact beneficiary match
    else if (srcBenef && srcBenef !== 'unknown' && txBenef === srcBenef) {
      matchField = 'beneficiary';
      if (srcIsMerchant) {
        score = 93;
        signals.push(`Exact merchant match (${tx.beneficiary})${crossBankNote}`);
      } else if (srcUpi || txUpi) {
        // Exact person full name, but one transaction is missing a UPI ID (e.g. NEFT vs UPI) -> careful review!
        score = 72;
        forceReview = true;
        signals.push(`Exact person name "${tx.beneficiary}" without matching UPI ID — confirm same person`);
      } else {
        // Exact person full name on both without UPI IDs (e.g. monthly NEFT rent to landlord)
        score = 86;
        signals.push(`Exact beneficiary match (${tx.beneficiary})${crossBankNote}`);
      }
    }
    // Signal 4: Recurring ACH/NACH Mandate or Transaction Identifier prefix match
    else if (srcMandate && txMandate && (srcMandate === txMandate || srcMandate.includes(txMandate) || txMandate.includes(srcMandate))) {
      score = 91;
      matchField = 'normalizedNarration';
      signals.push(`Matching mandate identifier (${txMandate})${crossBankNote}`);
    }
    // Signal 5: Merchant substring / UPI handle match (strictly merchants only!)
    else if (
      srcIsMerchant &&
      ((srcBenef.length >= 4 && (txBenef.includes(srcBenef) || srcBenef.includes(txBenef))) ||
        (srcUpiUser && txUpiUser && srcUpiUser.length >= 4 && (txUpiUser.includes(srcUpiUser) || srcUpiUser.includes(txUpiUser))))
    ) {
      score = 88;
      matchField = srcUpiUser && txUpiUser ? 'upiId' : 'beneficiary';
      signals.push(`Merchant variation match (${tx.beneficiary})${crossBankNote}`);
    }
    // Signal 6: Normalized narration meaningful token overlap (Dice coefficient)
    else if (srcTokenSet.size >= 1 && txTokens.length >= 1) {
      const overlap = txTokens.filter((t) => srcTokenSet.has(t));
      if (overlap.length > 0) {
        const dice = (2 * overlap.length) / (srcTokenSet.size + txTokens.length);
        if (srcIsMerchant && overlap.length >= 2 && dice >= 0.65) {
          score = Math.min(89, Math.round(70 + dice * 22));
          matchField = 'normalizedNarration';
          signals.push(`Strong narration match (${overlap.slice(0, 3).join(', ')})${crossBankNote}`);
        } else if (overlap.length >= 2 && dice >= 0.45) {
          score = Math.min(78, Math.round(52 + dice * 28));
          matchField = 'normalizedNarration';
          forceReview = true;
          signals.push(`Partial narration overlap (${overlap.slice(0, 3).join(', ')})`);
        } else if (!srcIsMerchant && srcFirstToken.length >= 4 && txBenef.startsWith(srcFirstToken) && txBenef !== srcBenef) {
          score = 55;
          matchField = 'beneficiary';
          forceReview = true;
          signals.push(`Similar person first name ("${tx.beneficiary}") — manual verification required`);
        }
      }
    }

    // Fallback check for similar person first name when token overlap didn't fire
    if (
      score === 0 &&
      !srcIsMerchant &&
      srcFirstToken.length >= 4 &&
      txBenef.startsWith(srcFirstToken) &&
      txBenef !== srcBenef
    ) {
      score = 55;
      matchField = 'beneficiary';
      forceReview = true;
      signals.push(`Similar person name ("${tx.beneficiary}") — confirm it is the same person`);
    }

    if (score < REVIEW_CONFIDENCE_THRESHOLD) continue;

    // Opposite debit/credit direction guard (e.g., purchase debit vs refund/reimbursement credit)
    if (!sameDirection) {
      score = Math.min(score - 18, 76);
      forceReview = true;
      signals.push('Opposite direction (Debit vs Credit) — confirm category');
    }

    if (score < REVIEW_CONFIDENCE_THRESHOLD) continue;

    const confidence: 'high' | 'review' =
      !forceReview && score >= HIGH_CONFIDENCE_THRESHOLD ? 'high' : 'review';

    matches.push({
      transaction: tx,
      confidence,
      confidenceScore: Math.max(REVIEW_CONFIDENCE_THRESHOLD, Math.min(99, score)),
      reason: signals[0] || 'Similar transaction pattern',
      matchSignals: signals,
      matchField,
    });
  }

  return matches.sort((a, b) => {
    if (a.confidence !== b.confidence) return a.confidence === 'high' ? -1 : 1;
    if (b.confidenceScore !== a.confidenceScore) return b.confidenceScore - a.confidenceScore;
    return b.transaction.date.localeCompare(a.transaction.date);
  });
}

export function previewRuleMatches(
  draftRule: Pick<
    CategorizationRule,
    'enabled' | 'transactionDirection' | 'matchField' | 'matchType' | 'pattern' | 'confidence' | 'isPersonRule'
  >,
  allTransactions: Transaction[]
): {
  matches: Array<{ transaction: Transaction; confidenceScore: number; effectiveConfidence: 'high' | 'review' }>;
  banksMatched: string[];
} {
  const { score, effectiveConfidence } = computeRuleConfidenceScore(draftRule);
  const matches: Array<{
    transaction: Transaction;
    confidenceScore: number;
    effectiveConfidence: 'high' | 'review';
  }> = [];
  const bankSet = new Set<string>();

  for (const tx of allTransactions) {
    if (tx.isInternalTransfer) continue;
    if (doesRuleMatchTransaction(draftRule, tx)) {
      matches.push({ transaction: tx, confidenceScore: score, effectiveConfidence });
      bankSet.add(tx.bankName);
    }
  }

  return {
    matches,
    banksMatched: Array.from(bankSet).sort(),
  };
}

export function suggestRuleDraftFromTransaction(
  tx: Transaction,
  categoryId: string,
  subcategory?: string,
  classification?: FinancialClassification
): Omit<CategorizationRule, 'id' | 'hitCount' | 'createdAt'> {
  const brand = detectCanonicalMerchantBrand(tx);
  const isMerchant = Boolean(brand) || isLikelyMerchantName(tx.beneficiary);
  const direction: 'all' | 'debit' | 'credit' =
    tx.debit > 0 && tx.credit === 0 ? 'debit' : tx.credit > 0 && tx.debit === 0 ? 'credit' : 'all';

  // For known cross-bank merchant brands, a narration/any rule on the brand keyword catches ALL banks!
  if (brand) {
    const cleanBrandPattern = brand.replace(/_/g, ' ');
    return {
      name: `${tx.beneficiary} (${cleanBrandPattern})`,
      matchField: 'any',
      matchType: 'contains',
      pattern: cleanBrandPattern,
      transactionDirection: direction,
      classification,
      categoryId,
      subcategory,
      confidence: 'high',
      isPersonRule: false,
      enabled: true,
    };
  }

  // Exact UPI ID is the cleanest cross-bank identifier for both people and merchants
  if (tx.upiId) {
    return {
      name: `${tx.beneficiary} (${tx.upiId})`,
      matchField: 'upiId',
      matchType: 'exact',
      pattern: tx.upiId,
      transactionDirection: direction,
      classification,
      categoryId,
      subcategory,
      confidence: 'high',
      isPersonRule: !isMerchant,
      enabled: true,
    };
  }

  return {
    name: tx.beneficiary || tx.description.slice(0, 32),
    matchField: 'beneficiary',
    matchType: isMerchant ? 'contains' : 'exact',
    pattern: tx.beneficiary || tx.normalizedNarration,
    transactionDirection: direction,
    classification,
    categoryId,
    subcategory,
    confidence: isMerchant ? 'high' : 'review',
    isPersonRule: !isMerchant,
    enabled: true,
  };
}

export async function createOrUpdateCategorizationRule(
  draft: Omit<CategorizationRule, 'id' | 'hitCount' | 'createdAt'>,
  options?: { id?: string; initialHitIncrement?: number }
): Promise<CategorizationRule> {
  const normPattern = draft.pattern.trim().toLowerCase();
  const inc = options?.initialHitIncrement || 0;

  if (options?.id) {
    const existingById = await db.rules.get(options.id);
    if (existingById) {
      const updated: CategorizationRule = {
        ...existingById,
        ...draft,
        pattern: draft.pattern.trim(),
        hitCount: (existingById.hitCount || 0) + inc,
      };
      await db.rules.put(updated);
      return updated;
    }
  }

  const existing = await db.rules
    .filter(
      (r) =>
        r.matchField === draft.matchField &&
        r.matchType === draft.matchType &&
        r.transactionDirection === draft.transactionDirection &&
        r.pattern.trim().toLowerCase() === normPattern
    )
    .first();

  if (existing) {
    const updated: CategorizationRule = {
      ...existing,
      ...draft,
      pattern: draft.pattern.trim(),
      hitCount: (existing.hitCount || 0) + inc,
    };
    await db.rules.put(updated);
    return updated;
  }

  const rule: CategorizationRule = {
    ...draft,
    enabled: draft.enabled ?? true,
    pattern: draft.pattern.trim(),
    id: generateId('rule'),
    hitCount: inc,
    createdAt: new Date().toISOString(),
  };
  await db.rules.put(rule);
  return rule;
}

// Keep alias export for backwards compatibility
export const createCategorizationRule = createOrUpdateCategorizationRule;

/**
 * Builds a reusable CategorizationRule draft from a user correction on a transaction,
 * respecting entity type (person vs merchant) and preserving both financial classification
 * and optional category.
 */
export function buildRuleDraftFromUserCorrection(
  tx: Transaction,
  correction: {
    classification: FinancialClassification;
    categoryId?: string;
    subcategory?: string;
  },
  entities?: Entity[]
): Omit<CategorizationRule, 'id' | 'hitCount' | 'createdAt'> {
  const resolvedEntity =
    entities && entities.length > 0 ? resolveTransactionEntity(tx, entities) : undefined;
  const baseDraft = suggestRuleDraftFromTransaction(
    tx,
    correction.categoryId || '',
    correction.subcategory,
    correction.classification
  );

  if (resolvedEntity) {
    const isPerson = resolvedEntity.entityType === 'person';
    if (isPerson) {
      if (tx.upiId) {
        return {
          ...baseDraft,
          name: `${resolvedEntity.name} (${tx.upiId})`,
          matchField: 'upiId',
          matchType: 'exact',
          pattern: tx.upiId,
          isPersonRule: true,
          confidence: 'high',
        };
      }
      return {
        ...baseDraft,
        name: resolvedEntity.name,
        matchField: 'beneficiary',
        matchType: 'exact',
        pattern: resolvedEntity.name,
        isPersonRule: true,
        confidence: 'review',
      };
    } else {
      return {
        ...baseDraft,
        isPersonRule: false,
        confidence: 'high',
      };
    }
  }

  return baseDraft;
}

/**
 * Persists or updates a reusable rule directly from a user classification/category correction.
 */
export async function learnRuleFromUserCorrection(
  tx: Transaction,
  correction: {
    classification: FinancialClassification;
    categoryId?: string;
    subcategory?: string;
  },
  entities?: Entity[]
): Promise<CategorizationRule | null> {
  if (correction.classification === 'unclassified' && !correction.categoryId) {
    return null;
  }
  const allEntities = entities ?? (await db.entities.toArray());
  const draft = buildRuleDraftFromUserCorrection(tx, correction, allEntities);
  if (!draft.pattern.trim()) return null;
  return createOrUpdateCategorizationRule(draft, { initialHitIncrement: 1 });
}

export interface SafeRuleApplicationResult {
  patches: Array<{ txId: string; patch: Partial<Transaction>; appliedAs: 'high' | 'review'; ruleId: string }>;
  autoCategorized: number;
  queuedForReview: number;
  hitIncrements: Map<string, number>;
}

/**
 * Pure, safe rule evaluator for batch rule application.
 * Guarantees previously confirmed transactions (`manual` OR already-classified `auto`)
 * are NEVER silently overwritten or downgraded when new/updated rules are run.
 * Only genuinely `unclassified` or `review`-status transactions can receive classification updates.
 */
export function computeSafeRuleApplicationPatches(
  transactions: Transaction[],
  rules: CategorizationRule[],
  entities: Entity[] = []
): SafeRuleApplicationResult {
  const activeRules = rules.filter((r) => r.enabled);
  const patches: SafeRuleApplicationResult['patches'] = [];
  const hitIncrements = new Map<string, number>();
  let autoCategorized = 0;
  let queuedForReview = 0;

  for (const tx of transactions) {
    if (tx.isInternalTransfer) continue;

    const canUpdateCategory =
      tx.categoryConfidence !== 'manual' &&
      !(tx.categoryId && tx.categoryConfidence === 'high');

    // Only unclassified or pending-review transactions may have their classification updated.
    // Never mutate manual or already-confirmed auto classifications.
    const canUpdateClassification =
      tx.classificationStatus !== 'manual' &&
      (tx.classificationStatus === 'review' ||
        !tx.classification ||
        tx.classification === 'unclassified');

    if (!canUpdateCategory && !canUpdateClassification) continue;

    const evalResult = evaluateRulesForTransaction(tx, activeRules, entities);
    if (!evalResult.matchedRule) continue;
    if (!evalResult.categoryId && !evalResult.classification) continue;

    const patch: Partial<Transaction> = {};
    let appliedHigh = false;
    let appliedReview = false;

    if (canUpdateCategory && evalResult.categoryId) {
      if (evalResult.confidence === 'high') {
        patch.categoryId = evalResult.categoryId;
        patch.subcategory = evalResult.subcategory;
        patch.categoryConfidence = 'high';
        patch.confidenceScore = evalResult.confidenceScore;
        patch.matchReason = evalResult.matchReason;
        patch.suggestedCategoryId = undefined;
        patch.suggestedRuleId = evalResult.matchedRule.id;
        appliedHigh = true;
      } else if (!tx.categoryId) {
        patch.categoryConfidence = 'review';
        patch.confidenceScore = evalResult.confidenceScore;
        patch.matchReason = evalResult.matchReason;
        patch.suggestedCategoryId = evalResult.categoryId;
        patch.suggestedRuleId = evalResult.matchedRule.id;
        appliedReview = true;
      }
    }

    if (canUpdateClassification && evalResult.classification) {
      if (evalResult.confidence === 'high') {
        patch.classification = evalResult.classification;
        patch.classificationStatus = 'auto';
        patch.suggestedClassification = undefined;
        patch.classificationReason = evalResult.matchReason;
        patch.isInternalTransfer = evalResult.classification === 'internal_transfer';
        appliedHigh = true;
      } else {
        patch.classification = 'unclassified';
        patch.classificationStatus = 'review';
        patch.suggestedClassification = evalResult.classification;
        patch.classificationReason = evalResult.matchReason;
        appliedReview = true;
      }
    }

    if (Object.keys(patch).length === 0) continue;

    hitIncrements.set(
      evalResult.matchedRule.id,
      (hitIncrements.get(evalResult.matchedRule.id) || 0) + 1
    );

    patches.push({
      txId: tx.id,
      patch,
      appliedAs: appliedHigh ? 'high' : 'review',
      ruleId: evalResult.matchedRule.id,
    });

    if (appliedHigh) autoCategorized++;
    else if (appliedReview) queuedForReview++;
  }

  return { patches, autoCategorized, queuedForReview, hitIncrements };
}

export async function runAllRulesOnUncategorized(): Promise<{
  autoCategorized: number;
  queuedForReview: number;
}> {
  const [rules, transactions, entities] = await Promise.all([
    db.rules.filter((r) => r.enabled).toArray(),
    db.transactions.toArray(),
    db.entities.toArray(),
  ]);

  const result = computeSafeRuleApplicationPatches(transactions, rules, entities);

  await db.transaction('rw', [db.transactions, db.rules], async () => {
    for (const item of result.patches) {
      await db.transactions.update(item.txId, item.patch);
    }

    for (const [ruleId, inc] of result.hitIncrements.entries()) {
      const rule = rules.find((r) => r.id === ruleId);
      if (rule) {
        await db.rules.update(ruleId, { hitCount: (rule.hitCount || 0) + inc });
      }
    }
  });

  return {
    autoCategorized: result.autoCategorized,
    queuedForReview: result.queuedForReview,
  };
}

export async function approveReviewTransaction(
  tx: Transaction,
  options?: { createExactRule?: boolean }
): Promise<{ additionalAutoCategorized: number; additionalReviewQueued: number }> {
  if (!tx.suggestedCategoryId) {
    return { additionalAutoCategorized: 0, additionalReviewQueued: 0 };
  }

  await db.transactions.update(tx.id, {
    categoryId: tx.suggestedCategoryId,
    categoryConfidence: 'manual',
    confidenceScore: 100,
    matchReason: 'Manually approved from review queue',
    suggestedCategoryId: undefined,
    suggestedRuleId: undefined,
  });

  if (options?.createExactRule) {
    const draft = suggestRuleDraftFromTransaction(tx, tx.suggestedCategoryId, tx.subcategory);
    // When approving a person specifically via their exact UPI ID, trust exact UPI match
    if (tx.upiId) {
      await createOrUpdateCategorizationRule(
        {
          ...draft,
          matchField: 'upiId',
          matchType: 'exact',
          pattern: tx.upiId,
          confidence: 'high',
        },
        { initialHitIncrement: 1 }
      );
    } else {
      await createOrUpdateCategorizationRule(draft, { initialHitIncrement: 1 });
    }
    const res = await runAllRulesOnUncategorized();
    return {
      additionalAutoCategorized: res.autoCategorized,
      additionalReviewQueued: res.queuedForReview,
    };
  }

  return { additionalAutoCategorized: 0, additionalReviewQueued: 0 };
}

export async function bulkApproveReviewTransactions(txs: Transaction[]): Promise<number> {
  const valid = txs.filter((t) => Boolean(t.suggestedCategoryId));
  if (valid.length === 0) return 0;

  await db.transaction('rw', [db.transactions], async () => {
    for (const tx of valid) {
      await db.transactions.update(tx.id, {
        categoryId: tx.suggestedCategoryId,
        categoryConfidence: 'manual',
        confidenceScore: 100,
        matchReason: 'Manually approved from review queue',
        suggestedCategoryId: undefined,
        suggestedRuleId: undefined,
      });
    }
  });

  return valid.length;
}
