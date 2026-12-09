import Dexie, { type Table } from 'dexie';
import type {
  AmountSegmentationConfig,
  AppMetaRecord,
  BankAccount,
  BankLensBackup,
  CategorizationRule,
  Category,
  ContactGroup,
  Entity,
  EntityMergeRecord,
  ImportBatch,
  LoanRecord,
  LoanRepayment,
  PdfParserConfig,
  Transaction,
  TransferSuggestion,
} from '../types/finance';
import {
  AMOUNT_SEGMENTATION_META_KEY,
  loadAmountSegmentationConfig,
  sanitizeAmountSegmentationConfig,
  saveAmountSegmentationConfigToLocalStorage,
} from '../lib/engine/amountSegmentationEngine';

export const FINTRACK_CORE_CATEGORIES: Category[] = [
  { id: 'cat_water', name: 'Water', subcategories: ['Drinking Water', 'Water Can / Delivery'], type: 'expense', color: '#0284c7', isDefault: true },
  { id: 'cat_breakfast', name: 'Breakfast', subcategories: ['Morning Snacks', 'Tea & Coffee', 'Tiffin'], type: 'expense', color: '#f59e0b', isDefault: true },
  { id: 'cat_food', name: 'Food', subcategories: ['Dining Out', 'Food Delivery', 'Groceries', 'Coffee & Snacks'], type: 'expense', color: '#ea580c', isDefault: true },
  { id: 'cat_lending', name: 'Lending', subcategories: ['Personal Loan Given', 'Friend Loan', 'Family Loan'], type: 'both', color: '#2563eb', isDefault: true },
  { id: 'cat_borrowing', name: 'Borrowing', subcategories: ['Personal Borrowing', 'Family Borrowing', 'Loan Repayment'], type: 'both', color: '#d97706', isDefault: true },
  { id: 'cat_credit_card_bills', name: 'Credit Card Bills', subcategories: ['Credit Card Bill Payment', 'Auto Pay'], type: 'expense', color: '#e11d48', isDefault: true },
  { id: 'cat_emi', name: 'EMI', subcategories: ['Personal Loan EMI', 'Home Loan', 'Vehicle Loan'], type: 'both', color: '#dc2626', isDefault: true },
  { id: 'cat_credit_card_emi', name: 'Credit Card EMI', subcategories: ['Merchant EMI', 'Smart EMI'], type: 'both', color: '#be123c', isDefault: true },
  { id: 'cat_personal_loan', name: 'Personal Loan', subcategories: ['Disbursement', 'Installment', 'Prepayment'], type: 'both', color: '#b91c1c', isDefault: true },
  { id: 'cat_clothes', name: 'Clothes', subcategories: ['Apparel', 'Footwear', 'Accessories'], type: 'expense', color: '#8b5cf6', isDefault: true },
  { id: 'cat_rent_electricity', name: 'Rent + Electricity', subcategories: ['House Rent', 'Electricity Bill', 'Maintenance'], type: 'expense', color: '#b45309', isDefault: true },
  { id: 'cat_entertainment', name: 'Entertainment', subcategories: ['Movies', 'Streaming', 'Events', 'Gaming'], type: 'expense', color: '#9333ea', isDefault: true },
  { id: 'cat_bike_service', name: 'Bike Service', subcategories: ['Maintenance', 'Repairs', 'Spares'], type: 'expense', color: '#475569', isDefault: true },
  { id: 'cat_fuel', name: 'Fuel', subcategories: ['Petrol', 'Diesel', 'EV Charging', 'FASTag'], type: 'expense', color: '#ca8a04', isDefault: true },
  { id: 'cat_miscellaneous', name: 'Miscellaneous', subcategories: ['General', 'One-off Expenses'], type: 'expense', color: '#64748b', isDefault: true },
];

export const DEFAULT_CATEGORIES: Category[] = [
  ...FINTRACK_CORE_CATEGORIES,
  { id: 'cat_shopping', name: 'Shopping', subcategories: ['Online Retail', 'Electronics', 'Home Goods'], type: 'expense', color: '#7c3aed', isDefault: true },
  { id: 'cat_travel', name: 'Travel', subcategories: ['Cabs & Auto', 'Flights', 'Trains & Metro', 'Hotels'], type: 'expense', color: '#0369a1', isDefault: true },
  { id: 'cat_bills', name: 'Bills', subcategories: ['Broadband & Wi-Fi', 'Mobile Recharge', 'Gas', 'DTH & Subscriptions'], type: 'expense', color: '#0d9488', isDefault: true },
  { id: 'cat_rent', name: 'Rent', subcategories: ['House Rent', 'Maintenance', 'Security Deposit'], type: 'expense', color: '#a16207', isDefault: true },
  { id: 'cat_healthcare', name: 'Healthcare', subcategories: ['Pharmacy', 'Doctor Consultation', 'Diagnostics', 'Health Insurance'], type: 'expense', color: '#f43f5e', isDefault: true },
  { id: 'cat_education', name: 'Education', subcategories: ['Courses', 'Books', 'Tuition Fees', 'Certifications'], type: 'expense', color: '#4f46e5', isDefault: true },
  { id: 'cat_personal', name: 'Personal', subcategories: ['Grooming', 'Fitness', 'Gifts', 'Peer Transfers'], type: 'both', color: '#db2777', isDefault: true },
  { id: 'cat_family', name: 'Family', subcategories: ['Parents Support', 'Household', 'Family Transfers'], type: 'both', color: '#0891b2', isDefault: true },
  { id: 'cat_investment', name: 'Investment', subcategories: ['Mutual Funds / SIP', 'Stocks', 'Fixed Deposit', 'PPF / NPS', 'Gold'], type: 'both', color: '#059669', isDefault: true },
  { id: 'cat_salary', name: 'Salary', subcategories: ['Monthly Salary', 'Bonus', 'Reimbursement'], type: 'income', color: '#16a34a', isDefault: true },
  { id: 'cat_business', name: 'Business Income', subcategories: ['Freelance', 'Consulting', 'Client Invoice', 'Dividends & Interest'], type: 'income', color: '#15803d', isDefault: true },
  { id: 'cat_charges', name: 'Bank Charges', subcategories: ['SMS & Debit Card Fee', 'Minimum Balance Fee', 'GST / Service Charge', 'Forex Markup'], type: 'expense', color: '#64748b', isDefault: true },
  { id: 'cat_transfer', name: 'Internal Transfer', subcategories: ['Self Account Transfer', 'Savings Sweep'], type: 'transfer', color: '#475569', isDefault: true },
  { id: 'cat_others', name: 'Others', subcategories: ['Miscellaneous', 'Refunds', 'Cash Withdrawal'], type: 'both', color: '#94a3b8', isDefault: true },
];

export class BankLensDB extends Dexie {
  accounts!: Table<BankAccount, string>;
  transactions!: Table<Transaction, string>;
  categories!: Table<Category, string>;
  rules!: Table<CategorizationRule, string>;
  entities!: Table<Entity, string>;
  contactGroups!: Table<ContactGroup, string>;
  entityMergeHistory!: Table<EntityMergeRecord, string>;
  loans!: Table<LoanRecord, string>;
  loanRepayments!: Table<LoanRepayment, string>;
  pdfParserConfigs!: Table<PdfParserConfig, string>;
  transferSuggestions!: Table<TransferSuggestion, string>;
  importBatches!: Table<ImportBatch, string>;
  appMeta!: Table<AppMetaRecord, string>;

  constructor() {
    super('BankLensLocalDB');
    this.version(1).stores({
      accounts: 'id, bankName, bankCode, customName, isDemo',
      transactions:
        'id, accountId, bankName, date, categoryId, entityId, isInternalTransfer, dedupeHash, importBatchId, isDemo, categoryConfidence',
      categories: 'id, name, type, isDefault',
      rules: 'id, matchField, categoryId, enabled, confidence',
      entities: 'id, name, entityType, isDemo',
      transferSuggestions: 'id, debitTxId, creditTxId, status',
      importBatches: 'id, accountId, importedAt',
      appMeta: 'key',
    });
    this.version(2).stores({
      accounts: 'id, bankName, bankCode, customName, isDemo',
      transactions:
        'id, accountId, bankName, date, categoryId, entityId, isInternalTransfer, dedupeHash, importBatchId, isDemo, categoryConfidence',
      categories: 'id, name, type, isDefault',
      rules: 'id, matchField, categoryId, enabled, confidence',
      entities: 'id, name, entityType, groupId, isDemo',
      contactGroups: 'id, name, isDemo',
      entityMergeHistory: 'id, targetEntityId, mergedAt, undoneAt',
      transferSuggestions: 'id, debitTxId, creditTxId, status',
      importBatches: 'id, accountId, importedAt',
      appMeta: 'key',
    });
    this.version(3).stores({
      accounts: 'id, bankName, bankCode, customName, isDemo',
      transactions:
        'id, accountId, bankName, date, categoryId, entityId, isInternalTransfer, dedupeHash, importBatchId, isDemo, categoryConfidence, classification, classificationStatus, loanId',
      categories: 'id, name, type, isDefault',
      rules: 'id, matchField, categoryId, enabled, confidence',
      entities: 'id, name, entityType, groupId, isDemo',
      contactGroups: 'id, name, isDemo',
      entityMergeHistory: 'id, targetEntityId, mergedAt, undoneAt',
      loans: 'id, borrowerName, entityId, sourceAccountId, status, dateLent, isDemo',
      loanRepayments: 'id, loanId, transactionId, date, isDemo',
      transferSuggestions: 'id, debitTxId, creditTxId, status',
      importBatches: 'id, accountId, importedAt',
      appMeta: 'key',
    });
    this.version(4).stores({
      accounts: 'id, bankName, bankCode, customName, isDemo',
      transactions:
        'id, accountId, bankName, date, categoryId, entityId, isInternalTransfer, dedupeHash, importBatchId, isDemo, categoryConfidence, classification, classificationStatus, loanId',
      categories: 'id, name, type, isDefault',
      rules: 'id, matchField, categoryId, enabled, confidence',
      entities: 'id, name, entityType, groupId, isDemo',
      contactGroups: 'id, name, isDemo',
      entityMergeHistory: 'id, targetEntityId, mergedAt, undoneAt',
      loans: 'id, borrowerName, entityId, sourceAccountId, status, dateLent, isDemo',
      loanRepayments: 'id, loanId, transactionId, date, isDemo',
      pdfParserConfigs: 'id, name, bankCode, createdAt',
      transferSuggestions: 'id, debitTxId, creditTxId, status',
      importBatches: 'id, accountId, importedAt',
      appMeta: 'key',
    });
  }
}

export const db = new BankLensDB();

export async function ensureDefaultCategories(): Promise<void> {
  const existingCount = await db.categories.count();
  if (existingCount === 0) {
    await db.categories.bulkPut(DEFAULT_CATEGORIES);
    await db.appMeta.put({ key: 'finTrackCoreCategoriesSeeded', value: true });
    return;
  }
  await ensureFinTrackCategories();
}

/**
 * Safely adds any missing finTrack core personal categories on existing IndexedDB
 * installations without overwriting, resetting, or deleting user categories.
 * Runs once (tracked via appMeta) so user edits or deletions are preserved afterwards.
 */
export async function ensureFinTrackCategories(): Promise<number> {
  const alreadySeeded = await db.appMeta.get('finTrackCoreCategoriesSeeded');
  if (alreadySeeded?.value === true) return 0;

  const existing = await db.categories.toArray();
  const existingIds = new Set(existing.map((c) => c.id));
  const existingNames = new Set(existing.map((c) => c.name.trim().toLowerCase()));

  const toAdd = FINTRACK_CORE_CATEGORIES.filter(
    (cat) => !existingIds.has(cat.id) && !existingNames.has(cat.name.trim().toLowerCase())
  );

  await db.transaction('rw', [db.categories, db.appMeta], async () => {
    if (toAdd.length > 0) {
      await db.categories.bulkPut(toAdd);
    }
    await db.appMeta.put({ key: 'finTrackCoreCategoriesSeeded', value: true });
  });

  return toAdd.length;
}

export async function getAppMode(): Promise<'demo' | 'live'> {
  const record = await db.appMeta.get('mode');
  return record?.value === 'live' ? 'live' : 'demo';
}

export async function setAppMode(mode: 'demo' | 'live'): Promise<void> {
  await db.appMeta.put({ key: 'mode', value: mode });
}

export async function hasDemoRecords(): Promise<boolean> {
  const [demoAcc, demoTx, demoEnt, demoGroups, demoLoans, demoRule] = await Promise.all([
    db.accounts.filter((a) => Boolean(a.isDemo)).count(),
    db.transactions.filter((t) => Boolean(t.isDemo)).count(),
    db.entities.filter((e) => Boolean(e.isDemo)).count(),
    db.contactGroups.filter((g) => Boolean(g.isDemo)).count(),
    db.loans.filter((l) => Boolean(l.isDemo)).count(),
    db.rules.filter((r) => r.id.startsWith('rule_demo_')).count(),
  ]);
  return demoAcc > 0 || demoTx > 0 || demoEnt > 0 || demoGroups > 0 || demoLoans > 0 || demoRule > 0;
}

export async function clearDemoDataOnly(): Promise<void> {
  await db.transaction(
    'rw',
    [
      db.accounts,
      db.transactions,
      db.entities,
      db.contactGroups,
      db.entityMergeHistory,
      db.loans,
      db.loanRepayments,
      db.rules,
      db.transferSuggestions,
      db.importBatches,
      db.appMeta,
    ],
    async () => {
      const demoAccounts = await db.accounts.filter((a) => Boolean(a.isDemo)).primaryKeys();
      const demoTxs = await db.transactions.filter((t) => Boolean(t.isDemo)).primaryKeys();
      const demoEntities = await db.entities.filter((e) => Boolean(e.isDemo)).primaryKeys();
      const demoGroups = await db.contactGroups.filter((g) => Boolean(g.isDemo)).primaryKeys();
      const demoMerges = await db.entityMergeHistory.filter((m) => Boolean(m.isDemo)).primaryKeys();
      const demoLoans = await db.loans.filter((l) => Boolean(l.isDemo)).primaryKeys();
      const demoRepayments = await db.loanRepayments.filter((r) => Boolean(r.isDemo)).primaryKeys();
      const demoRules = await db.rules.filter((r) => r.id.startsWith('rule_demo_')).primaryKeys();

      await db.accounts.bulkDelete(demoAccounts);
      await db.transactions.bulkDelete(demoTxs);
      await db.entities.bulkDelete(demoEntities);
      await db.contactGroups.bulkDelete(demoGroups);
      await db.entityMergeHistory.bulkDelete(demoMerges);
      await db.loans.bulkDelete(demoLoans);
      await db.loanRepayments.bulkDelete(demoRepayments);
      await db.rules.bulkDelete(demoRules);

      // Remove transfer suggestions pointing to deleted demo transactions or missing transactions
      const remainingTxIds = new Set(await db.transactions.toCollection().primaryKeys());
      const staleSuggestions = await db.transferSuggestions
        .filter((s) => !remainingTxIds.has(s.debitTxId) || !remainingTxIds.has(s.creditTxId))
        .primaryKeys();
      await db.transferSuggestions.bulkDelete(staleSuggestions);

      await db.appMeta.put({ key: 'mode', value: 'live' });
      await db.appMeta.put({ key: 'initialized', value: true });
    }
  );
}

export async function resetAllData(): Promise<void> {
  await db.transaction(
    'rw',
    [
      db.accounts,
      db.transactions,
      db.categories,
      db.rules,
      db.entities,
      db.contactGroups,
      db.entityMergeHistory,
      db.loans,
      db.loanRepayments,
      db.pdfParserConfigs,
      db.transferSuggestions,
      db.importBatches,
      db.appMeta,
    ],
    async () => {
      await db.accounts.clear();
      await db.transactions.clear();
      await db.categories.clear();
      await db.rules.clear();
      await db.entities.clear();
      await db.contactGroups.clear();
      await db.entityMergeHistory.clear();
      await db.loans.clear();
      await db.loanRepayments.clear();
      await db.pdfParserConfigs.clear();
      await db.transferSuggestions.clear();
      await db.importBatches.clear();
      await db.categories.bulkPut(DEFAULT_CATEGORIES);
      await db.appMeta.delete('dismissedDuplicatePairs');
      await db.appMeta.put({ key: 'mode', value: 'live' });
      await db.appMeta.put({ key: 'initialized', value: true });
    }
  );
}

export async function saveAmountSegmentationConfigToDb(
  config: AmountSegmentationConfig
): Promise<AmountSegmentationConfig> {
  const saved = saveAmountSegmentationConfigToLocalStorage(config);
  await db.appMeta.put({ key: AMOUNT_SEGMENTATION_META_KEY, value: saved });
  return saved;
}

export async function exportFullBackup(): Promise<BankLensBackup> {
  const [
    accounts,
    transactions,
    categories,
    rules,
    entities,
    contactGroups,
    entityMergeHistory,
    loans,
    loanRepayments,
    pdfParserConfigs,
    transferSuggestions,
    importBatches,
    mode,
    amountRangeMeta,
  ] = await Promise.all([
    db.accounts.toArray(),
    db.transactions.toArray(),
    db.categories.toArray(),
    db.rules.toArray(),
    db.entities.toArray(),
    db.contactGroups.toArray(),
    db.entityMergeHistory.toArray(),
    db.loans.toArray(),
    db.loanRepayments.toArray(),
    db.pdfParserConfigs.toArray(),
    db.transferSuggestions.toArray(),
    db.importBatches.toArray(),
    getAppMode(),
    db.appMeta.get(AMOUNT_SEGMENTATION_META_KEY),
  ]);

  const amountSegmentationConfig = amountRangeMeta?.value
    ? sanitizeAmountSegmentationConfig(amountRangeMeta.value)
    : loadAmountSegmentationConfig();

  return {
    app: 'BankLens',
    version: 4,
    exportedAt: new Date().toISOString(),
    mode,
    data: {
      accounts,
      transactions,
      categories,
      rules,
      entities,
      contactGroups,
      entityMergeHistory,
      loans,
      loanRepayments,
      pdfParserConfigs,
      amountSegmentationConfig,
      transferSuggestions,
      importBatches,
    },
  };
}

export async function restoreFullBackup(backup: BankLensBackup): Promise<void> {
  if (!backup || typeof backup !== 'object' || backup.app !== 'BankLens' || !backup.data || typeof backup.data !== 'object') {
    throw new Error('Invalid BankLens backup file format.');
  }

  const rawData = backup.data as Partial<BankLensBackup['data']>;
  const safeArray = <T>(val: unknown, name: string): T[] => {
    if (val === undefined || val === null) return [];
    if (!Array.isArray(val)) {
      throw new Error(`Corrupted backup file: "${name}" must be a list.`);
    }
    return val as T[];
  };

  let accounts = safeArray<BankAccount>(rawData.accounts, 'accounts').filter(
    (a) => a && typeof a.id === 'string' && typeof a.customName === 'string'
  );
  let transactions = safeArray<Transaction>(rawData.transactions, 'transactions')
    .filter(
      (t) =>
        t &&
        typeof t.id === 'string' &&
        typeof t.accountId === 'string' &&
        typeof t.date === 'string' &&
        typeof t.originalNarration === 'string'
    )
    .map((t) => ({
      ...t,
      debit: Number.isFinite(Number(t.debit)) ? Math.max(0, Number(t.debit)) : 0,
      credit: Number.isFinite(Number(t.credit)) ? Math.max(0, Number(t.credit)) : 0,
      isInternalTransfer: Boolean(t.isInternalTransfer),
      isDemo: Boolean(t.isDemo),
    }));
  const categories = safeArray<Category>(rawData.categories, 'categories').filter(
    (c) => c && typeof c.id === 'string' && typeof c.name === 'string'
  );
  let rules = safeArray<CategorizationRule>(rawData.rules, 'rules')
    .filter(
      (r) =>
        r &&
        typeof r.id === 'string' &&
        typeof r.pattern === 'string' &&
        (typeof r.categoryId === 'string' || typeof r.classification === 'string')
    )
    .map((r) => ({ ...r, categoryId: typeof r.categoryId === 'string' ? r.categoryId : '' }));
  let entities = safeArray<Entity>(rawData.entities, 'entities').filter(
    (e) => e && typeof e.id === 'string' && typeof e.name === 'string'
  );
  let contactGroups = safeArray<ContactGroup>(rawData.contactGroups, 'contactGroups').filter(
    (g) => g && typeof g.id === 'string' && typeof g.name === 'string'
  );
  let entityMergeHistory = safeArray<EntityMergeRecord>(
    rawData.entityMergeHistory,
    'entityMergeHistory'
  ).filter((m) => m && typeof m.id === 'string' && typeof m.targetEntityId === 'string');
  let loans = safeArray<LoanRecord>(rawData.loans, 'loans').filter(
    (l) => l && typeof l.id === 'string' && typeof l.borrowerName === 'string'
  );
  let loanRepayments = safeArray<LoanRepayment>(rawData.loanRepayments, 'loanRepayments').filter(
    (r) => r && typeof r.id === 'string' && typeof r.loanId === 'string'
  );
  const pdfParserConfigs = safeArray<PdfParserConfig>(
    rawData.pdfParserConfigs,
    'pdfParserConfigs'
  ).filter((c) => c && typeof c.id === 'string' && typeof c.name === 'string' && c.columns);
  let transferSuggestions = safeArray<TransferSuggestion>(
    rawData.transferSuggestions,
    'transferSuggestions'
  ).filter((s) => s && typeof s.id === 'string' && typeof s.debitTxId === 'string' && typeof s.creditTxId === 'string');
  const importBatches = safeArray<ImportBatch>(rawData.importBatches, 'importBatches').filter(
    (b) => b && typeof b.id === 'string'
  );

  // Enforce strict demo-vs-live data separation on restore
  const hasRealRecords =
    transactions.some((t) => !t.isDemo) || accounts.some((a) => !a.isDemo) || importBatches.length > 0;
  const resolvedMode: 'demo' | 'live' =
    backup.mode === 'demo' && !hasRealRecords ? 'demo' : 'live';

  if (resolvedMode === 'live') {
    accounts = accounts.filter((a) => !a.isDemo);
    transactions = transactions.filter((t) => !t.isDemo);
    entities = entities.filter((e) => !e.isDemo);
    contactGroups = contactGroups.filter((g) => !g.isDemo);
    entityMergeHistory = entityMergeHistory.filter((m) => !m.isDemo);
    loans = loans.filter((l) => !l.isDemo);
    loanRepayments = loanRepayments.filter((r) => !r.isDemo);
    rules = rules.filter((r) => !r.id.startsWith('rule_demo_'));
    const validTxIds = new Set(transactions.map((t) => t.id));
    transferSuggestions = transferSuggestions.filter(
      (s) => validTxIds.has(s.debitTxId) && validTxIds.has(s.creditTxId)
    );
  }

  await db.transaction(
    'rw',
    [
      db.accounts,
      db.transactions,
      db.categories,
      db.rules,
      db.entities,
      db.contactGroups,
      db.entityMergeHistory,
      db.loans,
      db.loanRepayments,
      db.pdfParserConfigs,
      db.transferSuggestions,
      db.importBatches,
      db.appMeta,
    ],
    async () => {
      await db.accounts.clear();
      await db.transactions.clear();
      await db.categories.clear();
      await db.rules.clear();
      await db.entities.clear();
      await db.contactGroups.clear();
      await db.entityMergeHistory.clear();
      await db.loans.clear();
      await db.loanRepayments.clear();
      await db.pdfParserConfigs.clear();
      await db.transferSuggestions.clear();
      await db.importBatches.clear();

      if (categories.length > 0) {
        await db.categories.bulkPut(categories);
      } else {
        await db.categories.bulkPut(DEFAULT_CATEGORIES);
      }
      if (accounts.length > 0) await db.accounts.bulkPut(accounts);
      if (transactions.length > 0) await db.transactions.bulkPut(transactions);
      if (rules.length > 0) await db.rules.bulkPut(rules);
      if (entities.length > 0) await db.entities.bulkPut(entities);
      if (contactGroups.length > 0) await db.contactGroups.bulkPut(contactGroups);
      if (entityMergeHistory.length > 0) await db.entityMergeHistory.bulkPut(entityMergeHistory);
      if (loans.length > 0) await db.loans.bulkPut(loans);
      if (loanRepayments.length > 0) await db.loanRepayments.bulkPut(loanRepayments);
      if (pdfParserConfigs.length > 0) await db.pdfParserConfigs.bulkPut(pdfParserConfigs);
      if (transferSuggestions.length > 0) {
        await db.transferSuggestions.bulkPut(transferSuggestions);
      }
      if (importBatches.length > 0) {
        await db.importBatches.bulkPut(importBatches);
      }
      if (rawData.amountSegmentationConfig) {
        const restoredConfig = sanitizeAmountSegmentationConfig(rawData.amountSegmentationConfig);
        saveAmountSegmentationConfigToLocalStorage(restoredConfig);
        await db.appMeta.put({ key: AMOUNT_SEGMENTATION_META_KEY, value: restoredConfig });
      }
      await db.appMeta.put({ key: 'mode', value: resolvedMode });
      await db.appMeta.put({ key: 'initialized', value: true });
    }
  );
}
