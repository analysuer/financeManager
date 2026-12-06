import Papa from 'papaparse';
import * as XLSX from 'xlsx';
import type { BankAccount, Category, Entity, Transaction } from '../../types/finance';
import { exportFullBackup } from '../../db/database';
import { resolveTransactionEntity } from '../engine/beneficiaryCore';
import { getClassificationLabel, getEffectiveClassification } from '../engine/accountingEngine';
import { downloadBlob } from '../utils';

function buildExportRows(
  transactions: Transaction[],
  accounts: BankAccount[],
  categories: Category[],
  entities: Entity[]
) {
  const accountMap = new Map(accounts.map((a) => [a.id, a]));
  const categoryMap = new Map(categories.map((c) => [c.id, c]));
  const entityMap = new Map(entities.map((e) => [e.id, e]));

  return transactions.map((tx) => {
    const acc = accountMap.get(tx.accountId);
    const cat = tx.categoryId ? categoryMap.get(tx.categoryId) : undefined;
    const ent = resolveTransactionEntity(tx, entities, entityMap);
    return {
      Date: tx.date,
      Bank: tx.bankName,
      Account: acc?.customName || tx.bankName,
      Description: tx.description,
      'Original Narration': tx.originalNarration,
      'Beneficiary / Merchant': ent?.name || tx.beneficiary,
      'UPI ID': tx.upiId || '',
      'Reference / UTR': tx.referenceNo || '',
      Debit: tx.debit || 0,
      Credit: tx.credit || 0,
      Balance: tx.balance ?? '',
      'Financial Classification': getClassificationLabel(getEffectiveClassification(tx)),
      Category: cat?.name || 'Uncategorized',
      Subcategory: tx.subcategory || '',
      'Transaction Type': tx.transactionType,
      'Internal Transfer': tx.isInternalTransfer ? 'Yes' : 'No',
      Notes: tx.notes || '',
    };
  });
}

export function exportTransactionsToCsv(
  transactions: Transaction[],
  accounts: BankAccount[],
  categories: Category[],
  entities: Entity[],
  filename = `banklens-transactions-${new Date().toISOString().slice(0, 10)}.csv`
) {
  const rows = buildExportRows(transactions, accounts, categories, entities);
  const csv = Papa.unparse(rows);
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  downloadBlob(blob, filename);
}

export function exportTransactionsToExcel(
  transactions: Transaction[],
  accounts: BankAccount[],
  categories: Category[],
  entities: Entity[],
  filename = `banklens-transactions-${new Date().toISOString().slice(0, 10)}.xlsx`
) {
  const rows = buildExportRows(transactions, accounts, categories, entities);
  const worksheet = XLSX.utils.json_to_sheet(rows);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, 'Transactions');
  const wbout = XLSX.write(workbook, { bookType: 'xlsx', type: 'array' });
  const blob = new Blob([wbout], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  downloadBlob(blob, filename);
}

export async function exportFullBackupJson() {
  const backup = await exportFullBackup();
  const json = JSON.stringify(backup, null, 2);
  const blob = new Blob([json], { type: 'application/json;charset=utf-8;' });
  downloadBlob(blob, `banklens-backup-${new Date().toISOString().slice(0, 10)}.json`);
}
