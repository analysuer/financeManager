import { db } from '../../db/database';
import type { Category, FinancialClassification } from '../../types/finance';
import { generateId } from '../utils';

export interface SmartCategorySuggestion {
  label: string;
  /** Matched existing Category ID in IndexedDB, if one already exists */
  existingCategoryId?: string;
  /** Color to display or assign if created as a new custom category */
  color: string;
  /** Category type to assign if created as a new custom category */
  categoryType: Category['type'];
}

interface ClassificationCategoryBlueprint {
  /** Whether a category is typically optional (not needed for accounting breakdown) */
  categoryOptional: boolean;
  /** Short plain-language guidance shown next to the optional category field */
  helperText: string;
  /** Ordered smart category suggestions for this Financial Treatment */
  suggestions: Array<{
    label: string;
    matchNames: string[];
    matchIds?: string[];
    color: string;
    categoryType: Category['type'];
  }>;
}

const BLUEPRINTS: Record<FinancialClassification, ClassificationCategoryBlueprint> = {
  actual_expense: {
    categoryOptional: false,
    helperText: 'Optional — choose a spending category to track where your money goes.',
    suggestions: [
      { label: 'Water', matchNames: ['water'], matchIds: ['cat_water'], color: '#0284c7', categoryType: 'expense' },
      { label: 'Breakfast', matchNames: ['breakfast'], matchIds: ['cat_breakfast'], color: '#f59e0b', categoryType: 'expense' },
      { label: 'Food', matchNames: ['food', 'dining', 'groceries'], matchIds: ['cat_food'], color: '#ea580c', categoryType: 'expense' },
      { label: 'Clothes', matchNames: ['clothes', 'apparel'], matchIds: ['cat_clothes'], color: '#8b5cf6', categoryType: 'expense' },
      { label: 'Rent + Electricity', matchNames: ['rent + electricity', 'rent', 'electricity'], matchIds: ['cat_rent_electricity', 'cat_rent'], color: '#b45309', categoryType: 'expense' },
      { label: 'Entertainment', matchNames: ['entertainment'], matchIds: ['cat_entertainment'], color: '#9333ea', categoryType: 'expense' },
      { label: 'Bike Service', matchNames: ['bike service', 'vehicle service'], matchIds: ['cat_bike_service'], color: '#475569', categoryType: 'expense' },
      { label: 'Fuel', matchNames: ['fuel'], matchIds: ['cat_fuel'], color: '#ca8a04', categoryType: 'expense' },
      { label: 'Miscellaneous', matchNames: ['miscellaneous', 'others'], matchIds: ['cat_miscellaneous', 'cat_others'], color: '#64748b', categoryType: 'expense' },
      { label: 'Shopping', matchNames: ['shopping'], matchIds: ['cat_shopping'], color: '#7c3aed', categoryType: 'expense' },
      { label: 'Travel', matchNames: ['travel', 'transport'], matchIds: ['cat_travel'], color: '#0369a1', categoryType: 'expense' },
      { label: 'Bills', matchNames: ['bills', 'utilities'], matchIds: ['cat_bills'], color: '#0d9488', categoryType: 'expense' },
    ],
  },
  actual_income: {
    categoryOptional: false,
    helperText: 'Optional — tag the income source (Salary, Business Income, Interest, etc.).',
    suggestions: [
      { label: 'Salary', matchNames: ['salary', 'payroll'], matchIds: ['cat_salary'], color: '#16a34a', categoryType: 'income' },
      { label: 'Business Income', matchNames: ['business income', 'business', 'freelance'], matchIds: ['cat_business'], color: '#15803d', categoryType: 'income' },
      { label: 'Interest', matchNames: ['interest', 'bank interest', 'savings interest'], color: '#059669', categoryType: 'income' },
      { label: 'Dividends', matchNames: ['dividends', 'dividend'], color: '#10b981', categoryType: 'income' },
      { label: 'Rental Income', matchNames: ['rental income'], color: '#0d9488', categoryType: 'income' },
    ],
  },
  money_lent: {
    categoryOptional: true,
    helperText: 'Optional — tracked as a receivable asset (not a personal expense).',
    suggestions: [
      { label: 'Lending', matchNames: ['lending'], matchIds: ['cat_lending'], color: '#2563eb', categoryType: 'both' },
      { label: 'Personal Loan', matchNames: ['personal loan'], matchIds: ['cat_personal_loan'], color: '#1d4ed8', categoryType: 'both' },
      { label: 'Family Loan', matchNames: ['family loan'], color: '#0891b2', categoryType: 'both' },
      { label: 'Friend Loan', matchNames: ['friend loan'], color: '#4f46e5', categoryType: 'both' },
    ],
  },
  loan_principal_recovered: {
    categoryOptional: true,
    helperText: 'Optional — excluded from income automatically; add a category only if you want sub-grouping.',
    suggestions: [
      { label: 'Lending', matchNames: ['lending'], matchIds: ['cat_lending'], color: '#2563eb', categoryType: 'both' },
      { label: 'Loan Recovery', matchNames: ['loan recovery', 'loan principal recovery'], color: '#0284c7', categoryType: 'both' },
      { label: 'Family Loan Recovery', matchNames: ['family loan recovery'], color: '#0891b2', categoryType: 'both' },
      { label: 'Friend Loan Recovery', matchNames: ['friend loan recovery'], color: '#4f46e5', categoryType: 'both' },
    ],
  },
  loan_interest_received: {
    categoryOptional: true,
    helperText: 'Optional — tracked separately from principal recovery and counted as interest income.',
    suggestions: [
      { label: 'Loan Interest', matchNames: ['loan interest'], color: '#16a34a', categoryType: 'income' },
      { label: 'Interest', matchNames: ['interest'], color: '#059669', categoryType: 'income' },
    ],
  },
  internal_transfer: {
    categoryOptional: true,
    helperText: 'Optional — excluded from income and expenses automatically.',
    suggestions: [
      { label: 'Own Account Transfer', matchNames: ['own account transfer', 'internal transfer', 'self transfer'], matchIds: ['cat_transfer'], color: '#475569', categoryType: 'transfer' },
      { label: 'Savings Sweep', matchNames: ['savings sweep'], color: '#64748b', categoryType: 'transfer' },
    ],
  },
  cash_withdrawal: {
    categoryOptional: true,
    helperText: 'Optional — ATM / cash withdrawals are cash movements, not personal expenses.',
    suggestions: [
      { label: 'Miscellaneous', matchNames: ['miscellaneous', 'others'], matchIds: ['cat_miscellaneous', 'cat_others'], color: '#64748b', categoryType: 'both' },
    ],
  },
  capital_introduced: {
    categoryOptional: true,
    helperText: 'Optional — tracked as owner capital, excluded from income.',
    suggestions: [
      { label: 'Owner Capital', matchNames: ['owner capital', 'capital introduced'], color: '#0f766e', categoryType: 'both' },
      { label: 'Existing Savings', matchNames: ['existing savings'], color: '#0d9488', categoryType: 'both' },
    ],
  },
  family_contribution: {
    categoryOptional: true,
    helperText: 'Optional — tracked separately from salary/business income.',
    suggestions: [
      { label: 'Family', matchNames: ['family', 'family contribution'], matchIds: ['cat_family'], color: '#0891b2', categoryType: 'both' },
      { label: 'Household Support', matchNames: ['household support'], color: '#0e7490', categoryType: 'both' },
    ],
  },
  credit_card_bill_payment: {
    categoryOptional: true,
    helperText: 'Optional — counted ONCE as a personal expense (underlying Credit Card EMIs are excluded from double-counting).',
    suggestions: [
      { label: 'Credit Card Bills', matchNames: ['credit card bills', 'credit card bill'], matchIds: ['cat_credit_card_bills'], color: '#e11d48', categoryType: 'expense' },
    ],
  },
  credit_card_emi: {
    categoryOptional: true,
    helperText: 'Optional — tracked separately so it is NOT double-counted when Credit Card Bill Payment is counted.',
    suggestions: [
      { label: 'Credit Card EMI', matchNames: ['credit card emi'], matchIds: ['cat_credit_card_emi'], color: '#be123c', categoryType: 'both' },
      { label: 'EMI', matchNames: ['emi'], matchIds: ['cat_emi'], color: '#dc2626', categoryType: 'both' },
    ],
  },
  money_borrowed: {
    categoryOptional: true,
    helperText: 'Optional — tracked as a borrowing/liability, never as income.',
    suggestions: [
      { label: 'Borrowing', matchNames: ['borrowing'], matchIds: ['cat_borrowing'], color: '#d97706', categoryType: 'both' },
      { label: 'Personal Loan', matchNames: ['personal loan'], matchIds: ['cat_personal_loan'], color: '#dc2626', categoryType: 'both' },
      { label: 'Family Borrowing', matchNames: ['family borrowing'], color: '#b45309', categoryType: 'both' },
    ],
  },
  personal_loan_emi: {
    categoryOptional: true,
    helperText: 'Optional — tracked separately from ordinary personal expenses and linked to loan liabilities.',
    suggestions: [
      { label: 'EMI', matchNames: ['emi'], matchIds: ['cat_emi'], color: '#dc2626', categoryType: 'both' },
      { label: 'Personal Loan', matchNames: ['personal loan'], matchIds: ['cat_personal_loan'], color: '#b91c1c', categoryType: 'both' },
    ],
  },
  loan_principal_repaid: {
    categoryOptional: true,
    helperText: 'Optional — reduces your liability, excluded from ordinary expenses.',
    suggestions: [
      { label: 'Borrowing', matchNames: ['borrowing'], matchIds: ['cat_borrowing'], color: '#d97706', categoryType: 'both' },
      { label: 'Loan Repayment', matchNames: ['loan repayment'], color: '#dc2626', categoryType: 'both' },
      { label: 'EMI', matchNames: ['emi'], matchIds: ['cat_emi'], color: '#b91c1c', categoryType: 'both' },
    ],
  },
  investment: {
    categoryOptional: true,
    helperText: 'Optional — tracked as an asset allocation, not an expense.',
    suggestions: [
      { label: 'Investment', matchNames: ['investment'], matchIds: ['cat_investment'], color: '#059669', categoryType: 'both' },
      { label: 'Mutual Funds / SIP', matchNames: ['mutual funds / sip', 'sip', 'mutual funds'], color: '#10b981', categoryType: 'both' },
      { label: 'Stocks', matchNames: ['stocks', 'equity'], color: '#0d9488', categoryType: 'both' },
      { label: 'Fixed Deposit', matchNames: ['fixed deposit', 'fd'], color: '#0284c7', categoryType: 'both' },
    ],
  },
  investment_redemption: {
    categoryOptional: true,
    helperText: 'Optional — tracked as investment redemption, not earned income.',
    suggestions: [
      { label: 'Investment Redemption', matchNames: ['investment redemption'], color: '#059669', categoryType: 'both' },
      { label: 'Investment', matchNames: ['investment'], matchIds: ['cat_investment'], color: '#10b981', categoryType: 'both' },
      { label: 'FD Maturity', matchNames: ['fd maturity'], color: '#0284c7', categoryType: 'both' },
    ],
  },
  bank_charges: {
    categoryOptional: true,
    helperText: 'Optional — automatically included in Actual Expenses.',
    suggestions: [
      { label: 'Bank Charges', matchNames: ['bank charges', 'charges'], matchIds: ['cat_charges'], color: '#64748b', categoryType: 'expense' },
    ],
  },
  unclassified: {
    categoryOptional: true,
    helperText: 'Optional — confirm Financial Treatment first to see tailored category suggestions.',
    suggestions: [
      { label: 'Miscellaneous', matchNames: ['miscellaneous', 'others'], matchIds: ['cat_miscellaneous', 'cat_others'], color: '#94a3b8', categoryType: 'both' },
      { label: 'Personal', matchNames: ['personal'], matchIds: ['cat_personal'], color: '#db2777', categoryType: 'both' },
      { label: 'Family', matchNames: ['family'], matchIds: ['cat_family'], color: '#0891b2', categoryType: 'both' },
    ],
  },
};

export function isCategoryOptionalForClassification(cls: FinancialClassification): boolean {
  return BLUEPRINTS[cls]?.categoryOptional ?? true;
}

export function getCategoryHelperForClassification(cls: FinancialClassification): string {
  return BLUEPRINTS[cls]?.helperText || 'Optional — categorize for detailed tracking.';
}

/**
 * Returns smart category suggestions tailored to the chosen Financial Treatment (classification),
 * linking any suggestion that already exists in IndexedDB and preserving custom categories cleanly.
 */
export function getSuggestedCategoriesForClassification(
  cls: FinancialClassification,
  existingCategories: Category[]
): SmartCategorySuggestion[] {
  const blueprint = BLUEPRINTS[cls] || BLUEPRINTS.unclassified;
  const byLowerName = new Map<string, Category>();
  const byId = new Map<string, Category>();
  for (const cat of existingCategories) {
    byLowerName.set(cat.name.trim().toLowerCase(), cat);
    byId.set(cat.id, cat);
  }

  return blueprint.suggestions.map((s) => {
    let matched: Category | undefined;
    if (s.matchIds) {
      for (const id of s.matchIds) {
        if (byId.has(id)) {
          matched = byId.get(id);
          break;
        }
      }
    }
    if (!matched) {
      for (const name of s.matchNames) {
        const hit = byLowerName.get(name.toLowerCase());
        if (hit) {
          matched = hit;
          break;
        }
      }
    }
    if (!matched) {
      matched = byLowerName.get(s.label.toLowerCase());
    }

    return {
      label: s.label,
      existingCategoryId: matched?.id,
      color: matched?.color || s.color,
      categoryType: matched?.type || s.categoryType,
    };
  });
}

/**
 * Groups existing categories into Recommended (relevant for the chosen classification)
 * and Other categories so dropdown pickers stay uncluttered and intuitive.
 */
export function partitionCategoriesForClassification(
  cls: FinancialClassification,
  existingCategories: Category[]
): { recommended: Category[]; others: Category[] } {
  const suggestions = getSuggestedCategoriesForClassification(cls, existingCategories);
  const recommendedIds = new Set(
    suggestions.map((s) => s.existingCategoryId).filter((id): id is string => Boolean(id))
  );

  // Also include user-created custom categories that match the classification's natural type
  for (const cat of existingCategories) {
    if (!cat.isDefault) {
      if (cls === 'actual_expense' && cat.type === 'expense') recommendedIds.add(cat.id);
      else if ((cls === 'actual_income' || cls === 'loan_interest_received') && cat.type === 'income') {
        recommendedIds.add(cat.id);
      } else if (cls === 'internal_transfer' && cat.type === 'transfer') {
        recommendedIds.add(cat.id);
      }
    }
  }

  const recommended: Category[] = [];
  const others: Category[] = [];
  for (const cat of existingCategories) {
    if (recommendedIds.has(cat.id)) recommended.push(cat);
    else others.push(cat);
  }

  return { recommended, others };
}

export function inferCategoryTypeForClassification(cls: FinancialClassification): Category['type'] {
  if (cls === 'actual_expense' || cls === 'bank_charges' || cls === 'credit_card_bill_payment') return 'expense';
  if (cls === 'actual_income' || cls === 'loan_interest_received') return 'income';
  if (cls === 'internal_transfer') return 'transfer';
  return 'both';
}

const CUSTOM_CATEGORY_PALETTE = [
  '#0f766e',
  '#2563eb',
  '#7c3aed',
  '#0891b2',
  '#ea580c',
  '#16a34a',
  '#db2777',
  '#b45309',
];

/**
 * Finds an existing category by name (case-insensitive) or creates a new custom Category
 * persisted in IndexedDB, returning the resulting Category record.
 */
export async function ensureCategoryByName(params: {
  name: string;
  classification: FinancialClassification;
  existingCategories: Category[];
  color?: string;
  type?: Category['type'];
}): Promise<Category> {
  const trimmed = params.name.trim();
  if (!trimmed) {
    throw new Error('Category name cannot be empty.');
  }

  const lower = trimmed.toLowerCase();
  const existing = params.existingCategories.find((c) => c.name.trim().toLowerCase() === lower);
  if (existing) return existing;

  // Double-check IndexedDB directly in case categories state is slightly behind
  const fromDb = await db.categories.filter((c) => c.name.trim().toLowerCase() === lower).first();
  if (fromDb) return fromDb;

  const color =
    params.color ||
    CUSTOM_CATEGORY_PALETTE[params.existingCategories.length % CUSTOM_CATEGORY_PALETTE.length];

  const created: Category = {
    id: generateId('cat'),
    name: trimmed,
    subcategories: [],
    type: params.type || inferCategoryTypeForClassification(params.classification),
    color,
    isDefault: false,
  };

  await db.categories.put(created);
  return created;
}
