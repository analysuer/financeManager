import { db, DEFAULT_CATEGORIES } from './database';
import type {
  BankAccount,
  CategorizationRule,
  ClassificationStatus,
  Entity,
  FinancialClassification,
  LoanRecord,
  LoanRepayment,
  Transaction,
  TransferSuggestion,
} from '../types/finance';
import { computeDedupeHash, parseNarration } from '../lib/parser/narrationParser';
import { inferTransactionClassification } from '../lib/engine/accountingEngine';

function dateOffset(monthsAgo: number, dayOfMonth: number): string {
  const now = new Date();
  const d = new Date(now.getFullYear(), now.getMonth() - monthsAgo, Math.min(dayOfMonth, 28));
  // Never create future dates beyond today
  const safe = d.getTime() > now.getTime() ? now : d;
  const y = safe.getFullYear();
  const m = String(safe.getMonth() + 1).padStart(2, '0');
  const day = String(safe.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export async function seedDemoDatasetIfFresh(): Promise<void> {
  const initialized = await db.appMeta.get('initialized');
  if (initialized?.value) {
    // Ensure default categories always exist
    const catCount = await db.categories.count();
    if (catCount === 0) await db.categories.bulkPut(DEFAULT_CATEGORIES);
    return;
  }

  await loadDemoDataset();
}

export async function loadDemoDataset(): Promise<void> {
  const nowIso = new Date().toISOString();

  const accounts: BankAccount[] = [
    {
      id: 'acc_demo_hdfc',
      bankName: 'HDFC Bank',
      bankCode: 'HDFC',
      customName: 'HDFC Salary Account',
      accountNumberMasked: 'XXXX4821',
      accountType: 'savings',
      openingBalance: 145000,
      color: '#004c8f',
      isDemo: true,
      createdAt: nowIso,
    },
    {
      id: 'acc_demo_sbi',
      bankName: 'State Bank of India',
      bankCode: 'SBI',
      customName: 'SBI Primary Savings',
      accountNumberMasked: 'XXXX7304',
      accountType: 'savings',
      openingBalance: 82500,
      color: '#2563eb',
      isDemo: true,
      createdAt: nowIso,
    },
    {
      id: 'acc_demo_icici',
      bankName: 'ICICI Bank',
      bankCode: 'ICICI',
      customName: 'ICICI Everyday Account',
      accountNumberMasked: 'XXXX1956',
      accountType: 'savings',
      openingBalance: 41200,
      color: '#ea580c',
      isDemo: true,
      createdAt: nowIso,
    },
  ];

  const entities: Entity[] = [
    {
      id: 'ent_demo_rahul',
      name: 'Rahul Sharma',
      entityType: 'person',
      aliases: ['RAHUL SHARMA', 'UPI/RAHUL123', 'TRANSFER TO RAHUL'],
      upiIds: ['rahul123@okaxis'],
      defaultCategoryId: 'cat_personal',
      notes: 'Flatmate — shared utilities & weekend splits',
      isDemo: true,
      createdAt: nowIso,
    },
    {
      id: 'ent_demo_swiggy',
      name: 'Swiggy',
      entityType: 'merchant',
      aliases: ['SWIGGY', 'SWIGGY INSTAMART', 'BUNDL TECHNOLOGIES'],
      upiIds: ['swiggy@icici'],
      defaultCategoryId: 'cat_food',
      isDemo: true,
      createdAt: nowIso,
    },
    {
      id: 'ent_demo_amazon',
      name: 'Amazon India',
      entityType: 'merchant',
      aliases: ['AMAZON', 'AMAZON SELLER SERVICES', 'AMAZON PAY'],
      upiIds: ['amazonpay@apl'],
      defaultCategoryId: 'cat_shopping',
      isDemo: true,
      createdAt: nowIso,
    },
    {
      id: 'ent_demo_groww',
      name: 'Groww Mutual Funds',
      entityType: 'institution',
      aliases: ['GROWW', 'ICCL GROWW SIP', 'NEXTBILLION TECH'],
      upiIds: ['groww@hdfcbank'],
      defaultCategoryId: 'cat_investment',
      isDemo: true,
      createdAt: nowIso,
    },
    {
      id: 'ent_demo_priya',
      name: 'Priya Verma',
      entityType: 'person',
      aliases: ['PRIYA VERMA', 'UPI/PRIYA.V'],
      upiIds: ['priyaverma@okhdfcbank'],
      defaultCategoryId: 'cat_family',
      notes: 'Sister — family expenses & reimbursements',
      isDemo: true,
      createdAt: nowIso,
    },
  ];

  const rules: CategorizationRule[] = [
    {
      id: 'rule_demo_swiggy',
      name: 'Swiggy UPI Exact',
      matchField: 'upiId',
      matchType: 'exact',
      pattern: 'swiggy@icici',
      transactionDirection: 'debit',
      categoryId: 'cat_food',
      subcategory: 'Food Delivery',
      confidence: 'high',
      isPersonRule: false,
      enabled: true,
      hitCount: 14,
      createdAt: nowIso,
    },
    {
      id: 'rule_demo_swiggy_brand',
      name: 'Swiggy Multi-Bank (POS & Corporate Alias)',
      matchField: 'any',
      matchType: 'contains',
      pattern: 'swiggy',
      transactionDirection: 'debit',
      categoryId: 'cat_food',
      subcategory: 'Food Delivery',
      confidence: 'high',
      isPersonRule: false,
      enabled: true,
      hitCount: 5,
      createdAt: nowIso,
    },
    {
      id: 'rule_demo_zomato',
      name: 'Zomato Orders',
      matchField: 'beneficiary',
      matchType: 'contains',
      pattern: 'zomato',
      transactionDirection: 'debit',
      categoryId: 'cat_food',
      subcategory: 'Food Delivery',
      confidence: 'high',
      isPersonRule: false,
      enabled: true,
      hitCount: 9,
      createdAt: nowIso,
    },
    {
      id: 'rule_demo_amazon',
      name: 'Amazon Shopping',
      matchField: 'beneficiary',
      matchType: 'contains',
      pattern: 'amazon',
      transactionDirection: 'debit',
      categoryId: 'cat_shopping',
      subcategory: 'Online Retail',
      confidence: 'high',
      isPersonRule: false,
      enabled: true,
      hitCount: 8,
      createdAt: nowIso,
    },
    {
      id: 'rule_demo_groww',
      name: 'Groww SIP Investments',
      matchField: 'normalizedNarration',
      matchType: 'contains',
      pattern: 'groww',
      transactionDirection: 'debit',
      categoryId: 'cat_investment',
      subcategory: 'Mutual Funds / SIP',
      confidence: 'high',
      isPersonRule: false,
      enabled: true,
      hitCount: 6,
      createdAt: nowIso,
    },
    {
      id: 'rule_demo_uber',
      name: 'Uber Commutes',
      matchField: 'beneficiary',
      matchType: 'contains',
      pattern: 'uber',
      transactionDirection: 'debit',
      categoryId: 'cat_travel',
      subcategory: 'Cabs & Auto',
      confidence: 'high',
      isPersonRule: false,
      enabled: true,
      hitCount: 11,
      createdAt: nowIso,
    },
    {
      id: 'rule_demo_salary',
      name: 'Monthly Salary Credit',
      matchField: 'normalizedNarration',
      matchType: 'contains',
      pattern: 'veridian systems',
      transactionDirection: 'credit',
      categoryId: 'cat_salary',
      subcategory: 'Monthly Salary',
      confidence: 'high',
      isPersonRule: false,
      enabled: true,
      hitCount: 6,
      createdAt: nowIso,
    },
    {
      id: 'rule_demo_rahul_review',
      name: 'Rahul Transfers (Verify Person)',
      matchField: 'beneficiary',
      matchType: 'contains',
      pattern: 'rahul',
      transactionDirection: 'all',
      categoryId: 'cat_personal',
      subcategory: 'Peer Transfers',
      confidence: 'review',
      isPersonRule: true,
      enabled: true,
      hitCount: 4,
      createdAt: nowIso,
    },
  ];

  const transactions: Transaction[] = [];
  const transferSuggestions: TransferSuggestion[] = [];
  const demoLoans: LoanRecord[] = [];
  const demoRepayments: LoanRepayment[] = [];

  let txSeq = 1;
  const pushTx = (cfg: {
    id?: string;
    accountId: string;
    bankName: string;
    date: string;
    originalNarration: string;
    debit?: number;
    credit?: number;
    categoryId?: string;
    subcategory?: string;
    categoryConfidence?: Transaction['categoryConfidence'];
    confidenceScore?: number;
    matchReason?: string;
    suggestedCategoryId?: string;
    suggestedRuleId?: string;
    entityId?: string;
    isInternalTransfer?: boolean;
    transferPairId?: string;
    classification?: FinancialClassification;
    classificationStatus?: ClassificationStatus;
    classificationReason?: string;
    loanId?: string;
    loanRepaymentPrincipal?: number;
    loanRepaymentInterest?: number;
    notes?: string;
  }) => {
    const parsed = parseNarration(cfg.originalNarration);
    const debit = cfg.debit || 0;
    const credit = cfg.credit || 0;
    const id = cfg.id || `tx_demo_${String(txSeq++).padStart(4, '0')}`;
    const dedupeHash = computeDedupeHash({
      accountId: cfg.accountId,
      date: cfg.date,
      debit,
      credit,
      originalNarration: cfg.originalNarration,
      referenceNo: parsed.referenceNo,
    });

    const resolvedConfidence = cfg.categoryConfidence ?? (cfg.categoryId ? 'high' : 'uncategorized');

    const baseTx: Transaction = {
      id,
      accountId: cfg.accountId,
      bankName: cfg.bankName,
      date: cfg.date,
      originalNarration: cfg.originalNarration,
      description: parsed.description,
      normalizedNarration: parsed.normalizedNarration,
      beneficiary: parsed.beneficiary,
      upiId: parsed.upiId,
      referenceNo: parsed.referenceNo,
      entityId: cfg.entityId,
      debit,
      credit,
      transactionType: parsed.transactionType,
      categoryId: cfg.categoryId,
      subcategory: cfg.subcategory,
      categoryConfidence: resolvedConfidence,
      confidenceScore:
        cfg.confidenceScore ??
        (resolvedConfidence === 'manual' ? 100 : resolvedConfidence === 'high' ? 94 : undefined),
      matchReason: cfg.matchReason,
      suggestedCategoryId: cfg.suggestedCategoryId,
      suggestedRuleId: cfg.suggestedRuleId,
      isInternalTransfer: cfg.isInternalTransfer ?? false,
      transferPairId: cfg.transferPairId,
      loanId: cfg.loanId,
      loanRepaymentPrincipal: cfg.loanRepaymentPrincipal,
      loanRepaymentInterest: cfg.loanRepaymentInterest,
      notes: cfg.notes,
      dedupeHash,
      isDemo: true,
      createdAt: nowIso,
    };

    if (cfg.classification) {
      baseTx.classification = cfg.classification;
      baseTx.classificationStatus = cfg.classificationStatus ?? 'manual';
      baseTx.classificationReason = cfg.classificationReason ?? 'Sample ledger classification';
    } else {
      const inferred = inferTransactionClassification(baseTx);
      baseTx.classification = inferred.classification;
      baseTx.classificationStatus = inferred.classificationStatus;
      baseTx.suggestedClassification = inferred.suggestedClassification;
      baseTx.classificationReason = inferred.classificationReason;
    }

    transactions.push(baseTx);
  };

  // Generate 6 months of realistic Indian multi-bank transactions
  for (let m = 5; m >= 0; m--) {
    const refBase = `${620 + (5 - m)}`;

    // 1. Monthly Salary into HDFC
    pushTx({
      accountId: 'acc_demo_hdfc',
      bankName: 'HDFC Bank',
      date: dateOffset(m, 1),
      originalNarration: `NEFT CR-VERIDIAN SYSTEMS PVT LTD-SALARY-HDFCN26${refBase}00192`,
      credit: m === 0 ? 142000 : 138000,
      categoryId: 'cat_salary',
      subcategory: 'Monthly Salary',
      categoryConfidence: 'high',
    });

    // 2. Rent from HDFC
    pushTx({
      accountId: 'acc_demo_hdfc',
      bankName: 'HDFC Bank',
      date: dateOffset(m, 3),
      originalNarration: `NEFT DR-SURESH NAIR LANDLORD-HOUSE RENT-HDFCN26${refBase}00481`,
      debit: 28000,
      categoryId: 'cat_rent',
      subcategory: 'House Rent',
      categoryConfidence: 'manual',
    });

    // 3. Groww Mutual Fund SIP from HDFC
    pushTx({
      accountId: 'acc_demo_hdfc',
      bankName: 'HDFC Bank',
      date: dateOffset(m, 5),
      originalNarration: `ACH D-ICCL GROWW MUTUAL FUND SIP-groww@hdfcbank-${refBase}900112233`,
      debit: 20000,
      categoryId: 'cat_investment',
      subcategory: 'Mutual Funds / SIP',
      entityId: 'ent_demo_groww',
      categoryConfidence: 'high',
    });

    // 4. Car Loan EMI from HDFC
    pushTx({
      accountId: 'acc_demo_hdfc',
      bankName: 'HDFC Bank',
      date: dateOffset(m, 7),
      originalNarration: `ACH D-HDFC BANK AUTO LOAN EMI-NACH${refBase}442100`,
      debit: 14850,
      categoryId: 'cat_emi',
      subcategory: 'Car Loan',
      categoryConfidence: 'high',
    });

    // 5. Internal Transfer: HDFC -> SBI Savings (m >= 2 confirmed, m <= 1 pending detection!)
    const xferRef = `${refBase}881122334`;
    const xferAmt = m % 2 === 0 ? 25000 : 20000;
    const isConfirmedDemo = m >= 2;
    const debitId = `tx_demo_xfer_d_${m}`;
    const creditId = `tx_demo_xfer_c_${m}`;
    const pairId = isConfirmedDemo ? `pair_demo_${m}` : undefined;

    pushTx({
      id: debitId,
      accountId: 'acc_demo_hdfc',
      bankName: 'HDFC Bank',
      date: dateOffset(m, 6),
      originalNarration: `IMPS-${xferRef}-SELF SBI SAVINGS TRANSFER-SBIN0004321`,
      debit: xferAmt,
      isInternalTransfer: isConfirmedDemo,
      transferPairId: pairId,
      categoryId: isConfirmedDemo ? 'cat_transfer' : undefined,
      subcategory: isConfirmedDemo ? 'Self Account Transfer' : undefined,
      categoryConfidence: isConfirmedDemo ? 'manual' : 'uncategorized',
    });

    pushTx({
      id: creditId,
      accountId: 'acc_demo_sbi',
      bankName: 'State Bank of India',
      date: dateOffset(m, 6),
      originalNarration: `BY TRANSFER-IMPS/${xferRef}/SELF HDFC TRANSFER/HDFC0000240`,
      credit: xferAmt,
      isInternalTransfer: isConfirmedDemo,
      transferPairId: pairId,
      categoryId: isConfirmedDemo ? 'cat_transfer' : undefined,
      subcategory: isConfirmedDemo ? 'Self Account Transfer' : undefined,
      categoryConfidence: isConfirmedDemo ? 'manual' : 'uncategorized',
    });

    transferSuggestions.push({
      id: `xfer_demo_${m}`,
      debitTxId: debitId,
      creditTxId: creditId,
      amount: xferAmt,
      dateDiffDays: 0,
      matchScore: 98,
      matchReasons: [
        'Exact amount match across own accounts',
        'Same transaction date',
        `Matching UTR / Ref (${xferRef})`,
        'Self-transfer keywords in narration',
      ],
      status: isConfirmedDemo ? 'confirmed' : 'pending',
      createdAt: nowIso,
    });

    // 6. Food & Groceries across SBI and ICICI
    pushTx({
      accountId: 'acc_demo_sbi',
      bankName: 'State Bank of India',
      date: dateOffset(m, 4),
      originalNarration: `TO TRANSFER-UPI/DR/${refBase}112233445/SWIGGY/ICIC/swiggy@icici/Dinner`,
      debit: 620 + m * 55,
      categoryId: 'cat_food',
      subcategory: 'Food Delivery',
      entityId: 'ent_demo_swiggy',
    });

    pushTx({
      accountId: 'acc_demo_icici',
      bankName: 'ICICI Bank',
      date: dateOffset(m, 11),
      originalNarration: `UPI/${refBase}223344556/ZOMATO MEDIA/zomato@hdfcbank/Lunch`,
      debit: 540 + m * 40,
      categoryId: 'cat_food',
      subcategory: 'Food Delivery',
    });

    pushTx({
      accountId: 'acc_demo_sbi',
      bankName: 'State Bank of India',
      date: dateOffset(m, 14),
      originalNarration: `TO TRANSFER-UPI/DR/${refBase}334455667/BLINKIT GROCERIES/HDFC/blinkit@hdfcbank/Groceries`,
      debit: 1840 + m * 120,
      categoryId: 'cat_food',
      subcategory: 'Groceries',
    });

    pushTx({
      accountId: 'acc_demo_icici',
      bankName: 'ICICI Bank',
      date: dateOffset(m, 21),
      originalNarration: `UPI/${refBase}445566778/SWIGGY INSTAMART/swiggy@icici/Weekly Essentials`,
      debit: 1120 + m * 90,
      categoryId: 'cat_food',
      subcategory: 'Groceries',
      entityId: 'ent_demo_swiggy',
    });

    // 7. Utility Bills (Electricity & Broadband) from SBI
    pushTx({
      accountId: 'acc_demo_sbi',
      bankName: 'State Bank of India',
      date: dateOffset(m, 9),
      originalNarration: `TO TRANSFER-UPI/DR/${refBase}556677889/BESCOM ELECTRICITY/HDFC/bescom@hdfcbank/Power Bill`,
      debit: 2350 + (m % 3) * 320,
      categoryId: 'cat_bills',
      subcategory: 'Electricity',
    });

    pushTx({
      accountId: 'acc_demo_hdfc',
      bankName: 'HDFC Bank',
      date: dateOffset(m, 12),
      originalNarration: `UPI-AIRTEL FIBER-airtel@axisbank-UTIB0000100-${refBase}667788990-Broadband`,
      debit: 1179,
      categoryId: 'cat_bills',
      subcategory: 'Broadband & Wi-Fi',
    });

    // 8. Shopping on ICICI & HDFC
    pushTx({
      accountId: 'acc_demo_icici',
      bankName: 'ICICI Bank',
      date: dateOffset(m, 15),
      originalNarration: `UPI/${refBase}778899001/AMAZON SELLER SERVICES/amazonpay@apl/Order`,
      debit: m === 1 ? 8499 : 2450 + m * 380,
      categoryId: 'cat_shopping',
      subcategory: 'Online Retail',
      entityId: 'ent_demo_amazon',
    });

    // 9. Travel & Fuel
    pushTx({
      accountId: 'acc_demo_icici',
      bankName: 'ICICI Bank',
      date: dateOffset(m, 16),
      originalNarration: `UPI/${refBase}889900112/UBER INDIA/uber@axisbank/Airport Cab`,
      debit: 780 + m * 65,
      categoryId: 'cat_travel',
      subcategory: 'Cabs & Auto',
    });

    pushTx({
      accountId: 'acc_demo_sbi',
      bankName: 'State Bank of India',
      date: dateOffset(m, 18),
      originalNarration: `POS/CARD/INDIAN OIL PETROL PUMP KORAMANGALA/${refBase}990011223`,
      debit: 2600 + (m % 2) * 450,
      categoryId: 'cat_fuel',
      subcategory: 'Petrol',
    });

    // 10. People transfers — Rahul Sharma across 3 different aliases!
    const rahulNarrations = [
      `TO TRANSFER-UPI/DR/${refBase}101010101/RAHUL SHARMA/OKAXIS/rahul123@okaxis/Dinner Split`,
      `UPI/RAHUL123/rahul123@okaxis/${refBase}202020202/WiFi Share`,
      `TRANSFER TO RAHUL/${refBase}303030303/Weekend Trip`,
    ];
    pushTx({
      accountId: m % 2 === 0 ? 'acc_demo_sbi' : 'acc_demo_icici',
      bankName: m % 2 === 0 ? 'State Bank of India' : 'ICICI Bank',
      date: dateOffset(m, 19),
      originalNarration: rahulNarrations[m % 3],
      debit: 1450 + m * 250,
      categoryId: 'cat_personal',
      subcategory: 'Peer Transfers',
      entityId: 'ent_demo_rahul',
    });

    // Rahul paying back every alternate month
    if (m % 2 === 1) {
      pushTx({
        accountId: 'acc_demo_sbi',
        bankName: 'State Bank of India',
        date: dateOffset(m, 23),
        originalNarration: `BY TRANSFER-UPI/CR/${refBase}404040404/RAHUL SHARMA/OKAXIS/rahul123@okaxis/Electricity Share`,
        credit: 1200 + m * 150,
        categoryId: 'cat_personal',
        subcategory: 'Peer Transfers',
        entityId: 'ent_demo_rahul',
      });
    }

    // Family transfer with Priya Verma
    pushTx({
      accountId: 'acc_demo_hdfc',
      bankName: 'HDFC Bank',
      date: dateOffset(m, 10),
      originalNarration: `UPI-PRIYA VERMA-priyaverma@okhdfcbank-HDFC0000102-${refBase}505050505-Family Support`,
      debit: 5000,
      categoryId: 'cat_family',
      subcategory: 'Family Transfers',
      entityId: 'ent_demo_priya',
    });

    // Healthcare / Entertainment / Freelance income variety
    if (m % 2 === 0) {
      pushTx({
        accountId: 'acc_demo_icici',
        bankName: 'ICICI Bank',
        date: dateOffset(m, 20),
        originalNarration: `UPI/${refBase}606060606/APOLLO PHARMACY/apollo@icici/Medicines`,
        debit: 960 + m * 110,
        categoryId: 'cat_healthcare',
        subcategory: 'Pharmacy',
      });

      pushTx({
        accountId: 'acc_demo_hdfc',
        bankName: 'HDFC Bank',
        date: dateOffset(m, 22),
        originalNarration: `NEFT CR-PIXELCRAFT DESIGN STUDIO-CONSULTING INVOICE-HDFCN26${refBase}7712`,
        credit: 18500,
        categoryId: 'cat_business',
        subcategory: 'Consulting',
      });
    }

    pushTx({
      accountId: 'acc_demo_icici',
      bankName: 'ICICI Bank',
      date: dateOffset(m, 24),
      originalNarration: `POS/NETFLIX INDIA SUBSCRIPTION/${refBase}707070707`,
      debit: 649,
      categoryId: 'cat_entertainment',
      subcategory: 'Streaming',
    });

    if (m === 3 || m === 0) {
      pushTx({
        accountId: 'acc_demo_sbi',
        bankName: 'State Bank of India',
        date: dateOffset(m, 25),
        originalNarration: `DEBIT CARD AMC + SMS ALERT CHARGES GST/${refBase}808080808`,
        debit: 177,
        categoryId: 'cat_charges',
        subcategory: 'SMS & Debit Card Fee',
      });
    }
  }

  // Add recent multi-bank uncategorized & review-queue transactions so Smart Categorization is immediately testable!
  pushTx({
    accountId: 'acc_demo_icici',
    bankName: 'ICICI Bank',
    date: dateOffset(0, 17),
    originalNarration: 'UPI/631900112233/THIRD WAVE COFFEE/thirdwave@icici/Latte',
    debit: 420,
    categoryConfidence: 'uncategorized',
  });
  pushTx({
    accountId: 'acc_demo_hdfc',
    bankName: 'HDFC Bank',
    date: dateOffset(0, 18),
    originalNarration: 'UPI-THIRD WAVE COFFEE ROASTERS-thirdwave@icici-ICIC0000104-632011223344-Cold Brew',
    debit: 380,
    categoryConfidence: 'uncategorized',
  });
  pushTx({
    accountId: 'acc_demo_sbi',
    bankName: 'State Bank of India',
    date: dateOffset(0, 15),
    originalNarration: 'TO TRANSFER-UPI/DR/631500998877/DECATHLON SPORTS/HDFC/decathlon@hdfcbank/Running Shoes',
    debit: 3499,
    categoryConfidence: 'uncategorized',
  });
  pushTx({
    accountId: 'acc_demo_hdfc',
    bankName: 'HDFC Bank',
    date: dateOffset(0, 16),
    originalNarration: 'POS 432198XXXXXX1122 DECATHLON SPORTS INDIA BANGALORE',
    debit: 1299,
    categoryConfidence: 'uncategorized',
  });
  pushTx({
    accountId: 'acc_demo_hdfc',
    bankName: 'HDFC Bank',
    date: dateOffset(0, 13),
    originalNarration: 'UPI-UDEMY COURSES-udemy@razorpay-ICIC0000104-631377889900-TypeScript Course',
    debit: 549,
    categoryConfidence: 'uncategorized',
  });
  // Uncertain person match placed in Review Queue (NOT auto-merged with Rahul Sharma!)
  pushTx({
    accountId: 'acc_demo_sbi',
    bankName: 'State Bank of India',
    date: dateOffset(0, 20),
    originalNarration: 'TO TRANSFER-UPI/DR/632188990011/RAHUL VERMA/YBL/rahul.verma99@ybl/Cricket Turf',
    debit: 850,
    categoryConfidence: 'review',
    confidenceScore: 62,
    matchReason: 'Rule "Rahul Transfers (Verify Person)" matched beneficiary (contains "rahul") — confirm identity',
    suggestedCategoryId: 'cat_personal',
    suggestedRuleId: 'rule_demo_rahul_review',
  });
  pushTx({
    accountId: 'acc_demo_hdfc',
    bankName: 'HDFC Bank',
    date: dateOffset(0, 21),
    originalNarration: 'UPI-VIKRAM MEHTA-vikram.m@okicici-ICIC0000201-632277665544-Concert Ticket',
    debit: 2200,
    categoryConfidence: 'uncategorized',
  });

  // --- Personal Ledger Demo: Capital Introduced & Tracked Personal Loans ---
  // 1. Existing Personal Capital Introduced (NEVER counted as income)
  pushTx({
    id: 'tx_demo_capital_01',
    accountId: 'acc_demo_hdfc',
    bankName: 'HDFC Bank',
    date: dateOffset(5, 2),
    originalNarration: 'NEFT CR-SELF PERSONAL CORPUS-CAPITAL INTRODUCED-HDFCN260001122',
    credit: 250000,
    classification: 'capital_introduced',
    classificationStatus: 'manual',
    classificationReason: 'Personal capital introduced (excluded from Actual Income)',
    notes: 'Existing personal savings moved into HDFC account',
  });

  // 2. Loan 1: ₹50,000 lent to Rahul Sharma -> Partial repayments ₹10,000 + ₹15,000 principal + ₹1,500 interest -> ₹25,000 outstanding
  const loanRahulId = 'loan_demo_rahul_1';
  pushTx({
    id: 'tx_demo_loan_rahul_disb',
    accountId: 'acc_demo_hdfc',
    bankName: 'HDFC Bank',
    date: dateOffset(4, 8),
    originalNarration: 'IMPS-624110022334-RAHUL SHARMA-PERSONAL LOAN GIVEN-UTIB0000102',
    debit: 50000,
    entityId: 'ent_demo_rahul',
    classification: 'money_lent',
    classificationStatus: 'manual',
    classificationReason: 'Linked loan disbursement to Rahul Sharma',
    loanId: loanRahulId,
    notes: 'Short-term loan to Rahul Sharma (receivable asset)',
  });

  pushTx({
    id: 'tx_demo_loan_rahul_rep1',
    accountId: 'acc_demo_hdfc',
    bankName: 'HDFC Bank',
    date: dateOffset(2, 12),
    originalNarration: 'IMPS-624310055667-RAHUL SHARMA-LOAN PRINCIPAL REPAYMENT 1',
    credit: 10000,
    entityId: 'ent_demo_rahul',
    classification: 'loan_principal_recovered',
    classificationStatus: 'manual',
    classificationReason: 'Partial principal repayment #1 for Rahul Sharma loan',
    loanId: loanRahulId,
    loanRepaymentPrincipal: 10000,
    loanRepaymentInterest: 0,
  });

  pushTx({
    id: 'tx_demo_loan_rahul_rep2',
    accountId: 'acc_demo_sbi',
    bankName: 'State Bank of India',
    date: dateOffset(1, 14),
    originalNarration: 'BY TRANSFER-UPI/CR/624410088990/RAHUL SHARMA/OKAXIS/rahul123@okaxis/Loan Return + Interest',
    credit: 16500,
    entityId: 'ent_demo_rahul',
    classification: 'loan_principal_recovered',
    classificationStatus: 'manual',
    classificationReason: 'Partial repayment #2 (₹15,000 principal + ₹1,500 interest)',
    loanId: loanRahulId,
    loanRepaymentPrincipal: 15000,
    loanRepaymentInterest: 1500,
  });

  demoLoans.push({
    id: loanRahulId,
    borrowerName: 'Rahul Sharma',
    entityId: 'ent_demo_rahul',
    principalAmount: 50000,
    dateLent: dateOffset(4, 8),
    sourceAccountId: 'acc_demo_hdfc',
    sourceBankName: 'HDFC Bank',
    disbursementTxId: 'tx_demo_loan_rahul_disb',
    referenceNo: '624110022334',
    interestRatePct: 12,
    status: 'partially_repaid',
    notes: 'Two partial repayments received; ₹25,000 principal remaining',
    isDemo: true,
    createdAt: nowIso,
    updatedAt: nowIso,
  });

  demoRepayments.push(
    {
      id: 'repay_demo_rahul_1',
      loanId: loanRahulId,
      transactionId: 'tx_demo_loan_rahul_rep1',
      date: dateOffset(2, 12),
      principalAmount: 10000,
      interestAmount: 0,
      accountId: 'acc_demo_hdfc',
      referenceNo: '624310055667',
      notes: 'First partial repayment',
      isDemo: true,
      createdAt: nowIso,
    },
    {
      id: 'repay_demo_rahul_2',
      loanId: loanRahulId,
      transactionId: 'tx_demo_loan_rahul_rep2',
      date: dateOffset(1, 14),
      principalAmount: 15000,
      interestAmount: 1500,
      accountId: 'acc_demo_sbi',
      referenceNo: '624410088990',
      notes: 'Second partial repayment with ₹1,500 interest',
      isDemo: true,
      createdAt: nowIso,
    }
  );

  // 3. Loan 2: ₹35,000 lent to Vikram Mehta (active, ₹0 repaid so far)
  const loanVikramId = 'loan_demo_vikram_1';
  pushTx({
    id: 'tx_demo_loan_vikram_disb',
    accountId: 'acc_demo_sbi',
    bankName: 'State Bank of India',
    date: dateOffset(1, 5),
    originalNarration: 'TO TRANSFER-IMPS/624511223344/VIKRAM MEHTA/HAND LOAN/ICIC0000201',
    debit: 35000,
    classification: 'money_lent',
    classificationStatus: 'manual',
    classificationReason: 'Linked loan disbursement to Vikram Mehta',
    loanId: loanVikramId,
    notes: 'Medical emergency bridge loan to Vikram Mehta',
  });

  demoLoans.push({
    id: loanVikramId,
    borrowerName: 'Vikram Mehta',
    principalAmount: 35000,
    dateLent: dateOffset(1, 5),
    sourceAccountId: 'acc_demo_sbi',
    sourceBankName: 'State Bank of India',
    disbursementTxId: 'tx_demo_loan_vikram_disb',
    referenceNo: '624511223344',
    status: 'active',
    notes: 'Expected repayment next quarter',
    isDemo: true,
    createdAt: nowIso,
    updatedAt: nowIso,
  });

  await db.transaction(
    'rw',
    [
      db.accounts,
      db.transactions,
      db.categories,
      db.rules,
      db.entities,
      db.loans,
      db.loanRepayments,
      db.transferSuggestions,
      db.appMeta,
    ],
    async () => {
      await db.categories.bulkPut(DEFAULT_CATEGORIES);
      await db.accounts.bulkPut(accounts);
      await db.entities.bulkPut(entities);
      await db.rules.bulkPut(rules);
      await db.transactions.bulkPut(transactions);
      await db.loans.bulkPut(demoLoans);
      await db.loanRepayments.bulkPut(demoRepayments);
      await db.transferSuggestions.bulkPut(transferSuggestions);
      await db.appMeta.put({ key: 'mode', value: 'demo' });
      await db.appMeta.put({ key: 'initialized', value: true });
    }
  );
}
