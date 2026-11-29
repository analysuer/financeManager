import type { TransactionType } from '../../types/finance';

export interface ParsedNarrationDetails {
  description: string;
  normalizedNarration: string;
  beneficiary: string;
  upiId?: string;
  referenceNo?: string;
  transactionType: TransactionType;
}

const KNOWN_MERCHANT_KEYWORDS = [
  'SWIGGY',
  'ZOMATO',
  'AMAZON',
  'FLIPKART',
  'UBER',
  'OLA',
  'BLINKIT',
  'ZEPTO',
  'BIGBASKET',
  'INSTAMART',
  'DMART',
  'MYNTRA',
  'AJIO',
  'NYKAA',
  'AIRTEL',
  'JIO',
  'VI ',
  'BESCOM',
  'TATA POWER',
  'ADANI',
  'MAHAVITARAN',
  'NETFLIX',
  'SPOTIFY',
  'YOUTUBE',
  'HOTSTAR',
  'PRIME',
  'IRCTC',
  'INDIGO',
  'MAKEMYTRIP',
  'GOIBIBO',
  'BOOKMYSHOW',
  'GROWW',
  'ZERODHA',
  'KUVERA',
  'COIN',
  'ICCL',
  'NSE',
  'BSE',
  'INDIAN OIL',
  'IOCL',
  'HPCL',
  'BPCL',
  'BHARAT PETROLEUM',
  'SHELL',
  'APOLLO',
  '1MG',
  'PHARMEASY',
  'PRACTO',
  'CULTFIT',
  'URBAN COMPANY',
  'CRED',
  'PAYTM',
  'PHONEPE',
  'GPAY',
  'RAZORPAY',
  'BILLDESK',
  'STARBUCKS',
  'THIRD WAVE',
  'BLUE TOKAI',
  'MCDONALDS',
  'DOMINOS',
  'KFC',
  'DECATHLON',
  'IKEA',
  'CROMA',
  'RELIANCE',
  'PVTLTD',
  'PRIVATE LIMITED',
  'PVT LTD',
  'ENTERPRISES',
  'SUPERMARKET',
  'PHARMACY',
  'HOSPITAL',
  'CLINIC',
  'TRADERS',
  'STORES',
  'RESTAURANT',
  'CAFE',
  'HOTEL',
  'AIRLINES',
  'TELECOM',
  'BROADBAND',
  'FIBER',
];

export function isLikelyMerchantName(name: string): boolean {
  const upper = name.toUpperCase();
  if (KNOWN_MERCHANT_KEYWORDS.some((kw) => upper.includes(kw))) {
    return true;
  }
  if (/\b(LTD|LLP|INC|CORP|CO\.|MART|STORE|TECH|SYSTEMS|SOLUTIONS|SERVICES|FINANCE|BANK|MUTUAL|FUND)\b/i.test(upper)) {
    return true;
  }
  return false;
}

export function normalizeNarration(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/\b\d{6,}\b/g, ' ')
    .replace(/[^a-z0-9@\s]/g, ' ')
    .replace(/\b(upi|dr|cr|neft|imps|rtgs|pos|atm|ach|nach|to|transfer|from|via|ref|utr|in|p2a|p2m|wdl|tfr|by|mb|ib)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function detectTransactionType(raw: string): TransactionType {
  const u = raw.toUpperCase();
  if (/\bUPI(?:AR|AB|OUT|IN)?\b|UPI\/|UPI-/.test(u)) return 'UPI';
  if (/\bIMPS\b|IMPS\/|IMPS-|MMT\/IMPS/.test(u)) return 'IMPS';
  if (/\bNEFT\b|NEFT\/|NEFT-/.test(u)) return 'NEFT';
  if (/\bRTGS\b|RTGS\/|RTGS-/.test(u)) return 'RTGS';
  if (/\b(ACH|NACH|ECS|SI-|AUTODEBIT|AUTO DEBIT|MANDATE)\b/.test(u)) return 'AUTO_DEBIT';
  if (/\b(ATM|ATW|NWD|EAW|CASH\s+WDL|NFS\/CASH|ATM[-/])\b|(?:^|[\s/])(?:ATW|NWD|EAW)-/.test(u)) return 'ATM';
  if (/\b(POS|ECOM|CARD|VISA|MASTERCARD|RUPAY|DEBIT\s+CARD|VPS|IPS|ME\s+DC)\b|(?:^|[\s/])(?:POS|VPS|IPS)[-/]/.test(u)) return 'CARD';
  if (/\b(CHQ|CHEQUE|CLG|IW\s+CLG|OW\s+CLG|CTS\s+CLG|BY\s+CLG|TO\s+CLG)\b|CHQ[-/]|CLG[-/]/.test(u)) return 'CHEQUE';
  if (/\b(INT\.PD|INTEREST|SB INT|CREDIT INTEREST)\b/.test(u)) return 'INTEREST';
  if (/\b(CHG|CHARGES|SMS FEE|AMC|MIN BAL|PENALTY|GST ON|SERVICE CHARGE)\b/.test(u)) return 'CHARGES';
  if (/\b(CASH DEP|CASH DEPOSIT)\b/.test(u)) return 'CASH';
  return 'OTHER';
}

export function extractUpiId(raw: string): string | undefined {
  // NPCI UPI handles are alphanumeric (e.g. okhdfcbank, icici, ybl, apl, sbi, axisbank)
  // Avoid greedy '-' matching so HDFC hyphen-delimited narrations like "UPI-SWIGGY-swiggy@icici-630719283746" extract cleanly.
  const match = raw.match(/(?:^|[\s/,;:-])([a-zA-Z0-9._]{2,64}@[a-zA-Z0-9]{2,24})(?=$|[\s/,;:-])/);
  if (!match) return undefined;
  const candidate = match[1].toLowerCase();
  if (candidate.endsWith('.com') || candidate.endsWith('.in') || candidate.endsWith('.org')) {
    return undefined;
  }
  return candidate;
}

export function extractReferenceNo(raw: string): string | undefined {
  const patterns = [
    /\b(?:UTR|RRN|REF(?:\s*NO\.?)?)[:\s/-]*([A-Z0-9]{8,22})\b/i,
    /\b([A-Z]{4}[A-Z0-9]{12,18})\b/,
    /\b(\d{12,22})\b/,
    /\b(?:CHQ|CHEQUE)(?:\s*NO\.?)?[:\s/#-]*(\d{5,9})\b/i,
  ];
  for (const regex of patterns) {
    const m = raw.match(regex);
    if (m && m[1]) {
      const val = m[1].toUpperCase();
      if (/^\d{8}$/.test(val)) continue;
      return val;
    }
  }
  return undefined;
}

function titleCaseClean(text: string): string {
  const trimmed = text.replace(/\s+/g, ' ').trim();
  if (!trimmed) return '';
  return trimmed
    .split(' ')
    .map((word) => {
      if (word.length <= 3 && /^[A-Z0-9]+$/.test(word)) return word;
      return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
    })
    .join(' ');
}

export function extractBeneficiary(raw: string): string {
  const cleaned = raw.trim();
  if (!cleaned) return 'Unknown';

  if (/^UPI-/i.test(cleaned)) {
    const parts = cleaned.split('-').map((p) => p.trim()).filter(Boolean);
    const upiIgnore = new Set([
      'UPI', 'DEBIT', 'CREDIT', 'DR', 'CR', 'P2A', 'P2M', 'IN', 'OUT',
      'HDFC', 'SBI', 'SBIN', 'ICIC', 'ICICI', 'UTIB', 'AXIS', 'KKBK', 'KOTAK',
      'PUNB', 'PNB', 'BKID', 'BKID0', 'BOI', 'BARB', 'CNRB', 'YESB', 'IDFB',
      'NESF', 'SLICE', 'AIRP', 'PYTM',
    ]);
    for (let i = 1; i < parts.length; i++) {
      const candidate = parts[i];
      if (!candidate) continue;
      if (upiIgnore.has(candidate.toUpperCase())) continue;
      if (/^\d{6,}$/.test(candidate)) continue;
      if (/^[A-Z]{4}0[A-Z0-9]{0,6}$/i.test(candidate)) continue;
      if (candidate.includes('@')) continue;
      return titleCaseClean(candidate);
    }
  }

  if (/^INTEREST\s+(?:CR\.?|CREDIT|PAID)/i.test(cleaned)) {
    return 'Interest Credit';
  }

  if (cleaned.includes('/')) {
    const slashParts = cleaned
      .replace(/^(TO|BY)\s+TRANSFER[-:\s]*/i, '')
      .split('/')
      .map((p) => p.trim())
      .filter(Boolean);

    const ignoreTokens = new Set([
      'UPI', 'DR', 'CR', 'P2A', 'P2M', 'IMPS', 'NEFT', 'RTGS', 'MB', 'IB',
      'IN', 'NACH', 'ACH', 'POS', 'ATM', 'ECOM', 'MMT', 'BIL', 'INF', 'INFT',
      'HDFC', 'SBIN', 'ICIC', 'UTIB', 'KKBK', 'PUNB', 'BARB', 'CNRB', 'YESB', 'IDFB', 'AIRP', 'PYTM',
    ]);

    for (const part of slashParts) {
      if (ignoreTokens.has(part.toUpperCase())) continue;
      if (/^\d{6,}$/.test(part)) continue;
      if (/^[A-Z]{4}0[A-Z0-9]{6}$/i.test(part)) continue;
      if (part.includes('@')) continue;
      if (/^X{2,}\d+$/i.test(part)) continue;
      if (part.length >= 2) {
        return titleCaseClean(part);
      }
    }
  }

  if (/^(NEFT|IMPS|RTGS|ACH|NACH)/i.test(cleaned)) {
    const parts = cleaned.split(/[-/]/).map((p) => p.trim()).filter(Boolean);
    for (const part of parts) {
      if (
        /^(?:(?:NEFT|IMPS|RTGS|ACH|NACH)(?:\s+(?:CR|DR|C|D|DEBIT|CREDIT|INWARD|OUTWARD))?|CR|DR|C|D|INWARD|OUTWARD|SALARY|PAYMENT|TRANSFER)$/i.test(
          part
        )
      ) {
        continue;
      }
      if (/^\d{6,}$/.test(part)) continue;
      if (/^[A-Z]{4}0[A-Z0-9]{6}$/i.test(part)) continue;
      if (/^[A-Z]{4}[A-Z0-9]{10,}$/.test(part)) continue;
      if (part.length >= 3) {
        return titleCaseClean(part);
      }
    }
  }

  const transferMatch = cleaned.match(/TRANSFER\s+(?:TO|FROM)\s+([A-Z0-9 ._-]{2,40})/i);
  if (transferMatch && transferMatch[1]) {
    return titleCaseClean(transferMatch[1]);
  }

  const fallback = cleaned
    .replace(/\b\d{6,}\b/g, '')
    .replace(/[/*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return titleCaseClean(fallback.slice(0, 42)) || 'Unknown';
}

export function parseNarration(rawNarration: string): ParsedNarrationDetails {
  const original = rawNarration.replace(/\s+/g, ' ').trim();
  const transactionType = detectTransactionType(original);
  const upiId = extractUpiId(original);
  const referenceNo = extractReferenceNo(original);
  const beneficiary = extractBeneficiary(original);
  const normalizedNarration = normalizeNarration(original);

  let description = beneficiary !== 'Unknown' ? `${transactionType} · ${beneficiary}` : original.slice(0, 64);
  if (transactionType === 'OTHER') {
    description = beneficiary !== 'Unknown' ? beneficiary : original.slice(0, 64);
  }

  return {
    description,
    normalizedNarration,
    beneficiary,
    upiId,
    referenceNo,
    transactionType,
  };
}

export function computeDedupeHash(params: {
  accountId: string;
  date: string;
  debit: number;
  credit: number;
  originalNarration: string;
  referenceNo?: string;
  balance?: number;
  occurrenceIndex?: number;
}): string {
  const normNarr = params.originalNarration.trim().toLowerCase().replace(/\s+/g, ' ');
  const normRef = params.referenceNo ? params.referenceNo.trim().toUpperCase().replace(/^0+/, '') : '';
  const keyParts = [
    params.accountId,
    params.date,
    params.debit.toFixed(2),
    params.credit.toFixed(2),
    normRef || normNarr.slice(0, 96),
    params.balance !== undefined && Number.isFinite(params.balance) ? params.balance.toFixed(2) : '',
  ];

  // Add intra-day occurrence index when a statement legitimately has >1 identical row on the same day
  // so re-importing the same file catches all of them while importing once keeps both legitimate rows.
  if (params.occurrenceIndex && params.occurrenceIndex > 1) {
    keyParts.push(`occ:${params.occurrenceIndex}`);
  }

  const key = keyParts.join('|');

  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < key.length; i++) {
    const ch = key.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `txh_${(h1 >>> 0).toString(16)}_${(h2 >>> 0).toString(16)}`;
}
