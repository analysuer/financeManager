import React, { useMemo } from 'react';
import { ArrowRight, CreditCard, Info } from 'lucide-react';
import type {
  BankAccount,
  Entity,
  NavPage,
  Transaction,
  TransactionFilterState,
} from '../types/finance';
import {
  computeFinancialLedgerMetrics,
  getClassificationMeta,
  getEffectiveClassification,
} from '../lib/engine/accountingEngine';
import { resolveTransactionEntity } from '../lib/engine/beneficiaryCore';
import { formatDateDisplay, formatINR } from '../lib/utils';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Button } from '../components/ui/button';

interface LoansEmisPageProps {
  accounts: BankAccount[];
  transactions: Transaction[];
  entities: Entity[];
  selectedAccountId: string;
  onNavigate: (page: NavPage) => void;
  onDrillDown: (partialFilter: Partial<TransactionFilterState>) => void;
}

export function LoansEmisPage({
  accounts,
  transactions,
  entities,
  selectedAccountId,
  onNavigate,
  onDrillDown,
}: LoansEmisPageProps) {
  const accountMap = useMemo(() => new Map(accounts.map((a) => [a.id, a])), [accounts]);
  const entityMap = useMemo(() => new Map(entities.map((e) => [e.id, e])), [entities]);

  const ledger = useMemo(
    () =>
      computeFinancialLedgerMetrics({
        accounts,
        transactions,
        selectedAccountId,
      }),
    [accounts, transactions, selectedAccountId]
  );

  const scopedTxs = useMemo(
    () =>
      transactions.filter(
        (tx) => selectedAccountId === 'all' || tx.accountId === selectedAccountId
      ),
    [transactions, selectedAccountId]
  );

  const borrowingTxs = useMemo(() => {
    return scopedTxs
      .filter((tx) => {
        const cls = getEffectiveClassification(tx);
        return (
          cls === 'money_borrowed' ||
          cls === 'loan_principal_repaid' ||
          cls === 'personal_loan_emi'
        );
      })
      .sort((a, b) => b.date.localeCompare(a.date));
  }, [scopedTxs]);

  const emiAndAutoDebitTxs = useMemo(() => {
    return scopedTxs
      .filter((tx) => {
        if (tx.debit <= 0) return false;
        const cls = getEffectiveClassification(tx);
        if (
          cls === 'personal_loan_emi' ||
          cls === 'credit_card_emi' ||
          cls === 'loan_principal_repaid'
        ) {
          return true;
        }
        if (tx.transactionType === 'AUTO_DEBIT') return true;
        return /\b(emi|ecs|nach|loan\s*repay|auto\s*debit)\b/i.test(
          `${tx.description} ${tx.originalNarration}`
        );
      })
      .sort((a, b) => b.date.localeCompare(a.date));
  }, [scopedTxs]);

  const hasBorrowingRecords = borrowingTxs.length > 0;
  const totalBorrowed = useMemo(
    () =>
      borrowingTxs
        .filter((tx) => getEffectiveClassification(tx) === 'money_borrowed')
        .reduce((sum, tx) => sum + tx.credit, 0),
    [borrowingTxs]
  );
  const totalPrincipalRepaid = useMemo(
    () =>
      borrowingTxs
        .filter((tx) => {
          const cls = getEffectiveClassification(tx);
          return cls === 'loan_principal_repaid' || cls === 'personal_loan_emi';
        })
        .reduce((sum, tx) => sum + tx.debit, 0),
    [borrowingTxs]
  );
  const totalEmiAutoDebit = useMemo(
    () => emiAndAutoDebitTxs.reduce((sum, tx) => sum + tx.debit, 0),
    [emiAndAutoDebitTxs]
  );

  return (
    <div className="space-y-6">
      {/* Header Row */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="font-display text-lg font-semibold text-foreground">
            Loans &amp; EMIs (Borrowings)
          </h2>
          <p className="text-xs text-muted-foreground">
            Track money borrowed, loan principal repayments, and recurring EMI or auto-debit outflows from your statements.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => onNavigate('loans')}>
            View Money Lent
            <ArrowRight className="h-3.5 w-3.5" />
          </Button>
          <Button
            size="sm"
            onClick={() =>
              onDrillDown({
                classification: 'money_borrowed',
                accountId: selectedAccountId,
              })
            }
          >
            Inspect Borrowings
          </Button>
        </div>
      </div>

      {/* KPI Strip */}
      <div className="grid grid-cols-2 divide-y divide-border overflow-hidden rounded-lg border border-border bg-card lg:grid-cols-4 lg:divide-x lg:divide-y-0">
        <div className="p-4">
          <div className="text-xs font-medium text-muted-foreground">Outstanding Borrowings</div>
          <div
            className={`mt-1.5 font-mono text-lg font-semibold tabular-nums ${
              hasBorrowingRecords && ledger.totalLiabilities > 0
                ? 'text-red-600 dark:text-red-400'
                : 'text-foreground'
            }`}
          >
            {hasBorrowingRecords ? formatINR(ledger.totalLiabilities, false) : 'Unavailable'}
          </div>
          <div className="mt-1 text-[11px] text-muted-foreground">
            {hasBorrowingRecords
              ? 'Borrowed minus principal repaid'
              : 'No borrowing entries classified yet'}
          </div>
        </div>

        <button
          type="button"
          onClick={() =>
            onDrillDown({
              classification: 'money_borrowed',
              accountId: selectedAccountId,
            })
          }
          className="p-4 text-left transition-colors hover:bg-secondary/40 cursor-pointer"
        >
          <div className="text-xs font-medium text-muted-foreground">Total Borrowed</div>
          <div className="mt-1.5 font-mono text-lg font-semibold tabular-nums text-foreground">
            {formatINR(totalBorrowed, false)}
          </div>
          <div className="mt-1 text-[11px] text-muted-foreground">
            Classified as Money Borrowed
          </div>
        </button>

        <button
          type="button"
          onClick={() =>
            onDrillDown({
              classification: 'loan_principal_repaid',
              accountId: selectedAccountId,
            })
          }
          className="p-4 text-left transition-colors hover:bg-secondary/40 cursor-pointer"
        >
          <div className="text-xs font-medium text-muted-foreground">Principal Repaid</div>
          <div className="mt-1.5 font-mono text-lg font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
            {formatINR(totalPrincipalRepaid, false)}
          </div>
          <div className="mt-1 text-[11px] text-muted-foreground">
            Classified as Loan Principal Repaid
          </div>
        </button>

        <div className="p-4">
          <div className="text-xs font-medium text-muted-foreground">EMI / Auto-Debit Outflows</div>
          <div className="mt-1.5 font-mono text-lg font-semibold tabular-nums text-foreground">
            {formatINR(totalEmiAutoDebit, false)}
          </div>
          <div className="mt-1 text-[11px] text-muted-foreground">
            {emiAndAutoDebitTxs.length} matching transaction
            {emiAndAutoDebitTxs.length === 1 ? '' : 's'}
          </div>
        </div>
      </div>

      {/* Honest Scope Note */}
      <div className="flex items-start gap-2.5 rounded-lg border border-border bg-secondary/30 px-4 py-3 text-xs text-muted-foreground">
        <Info className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
        <span>
          Totals above reflect actual bank statement transactions classified as{' '}
          <strong className="font-medium text-foreground">Money Borrowed</strong>,{' '}
          <strong className="font-medium text-foreground">Personal Loan EMI</strong>, or{' '}
          <strong className="font-medium text-foreground">Loan Repayment</strong>, plus detected{' '}
          <strong className="font-medium text-foreground">Credit Card EMI</strong> and auto-debit entries. Credit Card EMIs are tracked separately from Credit Card Bill Payments so expenses are never double-counted.
        </span>
      </div>

      {/* Borrowing & Repayment Ledger */}
      <Card className="overflow-hidden">
        <CardHeader className="border-b border-border pb-3">
          <CardTitle>Borrowing &amp; Loan Repayment Entries</CardTitle>
          <CardDescription>
            Transactions classified under Money Borrowed or Loan Principal Repaid
          </CardDescription>
        </CardHeader>
        <CardContent className="p-0">
          {borrowingTxs.length === 0 ? (
            <div className="flex flex-col items-center px-6 py-12 text-center">
              <CreditCard className="h-8 w-8 text-muted-foreground/60" />
              <p className="mt-3 text-sm font-medium text-foreground">
                No borrowing or loan repayment transactions classified yet
              </p>
              <p className="mt-1 max-w-md text-xs text-muted-foreground">
                Open Transactions and classify loan disbursements as Money Borrowed or repayments as Loan Principal Repaid to track outstanding liabilities here.
              </p>
              <Button
                variant="outline"
                size="sm"
                className="mt-4"
                onClick={() => onNavigate('transactions')}
              >
                Open Transactions
              </Button>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-border bg-secondary/40 text-muted-foreground">
                  <tr>
                    <th className="px-4 py-3 font-medium">Date</th>
                    <th className="px-4 py-3 font-medium">Description</th>
                    <th className="px-4 py-3 font-medium">Lender / Counterparty</th>
                    <th className="px-4 py-3 font-medium">Account</th>
                    <th className="px-4 py-3 font-medium">Classification</th>
                    <th className="px-4 py-3 text-right font-medium">Amount</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {borrowingTxs.slice(0, 50).map((tx) => {
                    const acc = accountMap.get(tx.accountId);
                    const ent = resolveTransactionEntity(tx, entities, entityMap);
                    const cls = getEffectiveClassification(tx);
                    const clsMeta = getClassificationMeta(cls);
                    const isCredit = tx.credit > 0;

                    return (
                      <tr key={tx.id} className="transition-colors hover:bg-secondary/25">
                        <td className="whitespace-nowrap px-4 py-2.5 font-mono tabular-nums text-foreground">
                          {formatDateDisplay(tx.date)}
                        </td>
                        <td className="max-w-xs truncate px-4 py-2.5 font-medium text-foreground">
                          {tx.description}
                        </td>
                        <td className="max-w-[180px] truncate px-4 py-2.5 text-muted-foreground">
                          {ent?.name || tx.beneficiary}
                        </td>
                        <td className="whitespace-nowrap px-4 py-2.5 text-muted-foreground">
                          {acc?.customName || tx.bankName}
                        </td>
                        <td className="whitespace-nowrap px-4 py-2.5 text-foreground">
                          {clsMeta.label}
                        </td>
                        <td
                          className={`whitespace-nowrap px-4 py-2.5 text-right font-mono font-medium tabular-nums ${
                            isCredit
                              ? 'text-emerald-600 dark:text-emerald-400'
                              : 'text-red-600 dark:text-red-400'
                          }`}
                        >
                          {isCredit ? `+${formatINR(tx.credit)}` : `−${formatINR(tx.debit)}`}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Auto-Debit & EMI Outflows */}
      {emiAndAutoDebitTxs.length > 0 && (
        <Card className="overflow-hidden">
          <CardHeader className="flex flex-row items-center justify-between border-b border-border pb-3">
            <div>
              <CardTitle>Detected EMI &amp; Auto-Debit Outflows</CardTitle>
              <CardDescription>
                Recurring auto-debits, ECS/NACH mandates, and EMI-related statement debits
              </CardDescription>
            </div>
            <Button
              variant="ghost"
              size="sm"
              onClick={() =>
                onDrillDown({
                  transactionType: 'AUTO_DEBIT',
                  accountId: selectedAccountId,
                })
              }
            >
              View All
              <ArrowRight className="h-3.5 w-3.5" />
            </Button>
          </CardHeader>
          <CardContent className="p-0">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-border bg-secondary/40 text-muted-foreground">
                  <tr>
                    <th className="px-4 py-3 font-medium">Date</th>
                    <th className="px-4 py-3 font-medium">Description</th>
                    <th className="px-4 py-3 font-medium">Account</th>
                    <th className="px-4 py-3 font-medium">Type</th>
                    <th className="px-4 py-3 text-right font-medium">Amount</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {emiAndAutoDebitTxs.slice(0, 25).map((tx) => {
                    const acc = accountMap.get(tx.accountId);
                    return (
                      <tr key={tx.id} className="transition-colors hover:bg-secondary/25">
                        <td className="whitespace-nowrap px-4 py-2.5 font-mono tabular-nums text-foreground">
                          {formatDateDisplay(tx.date)}
                        </td>
                        <td className="max-w-xs truncate px-4 py-2.5 font-medium text-foreground">
                          {tx.description}
                        </td>
                        <td className="whitespace-nowrap px-4 py-2.5 text-muted-foreground">
                          {acc?.customName || tx.bankName}
                        </td>
                        <td className="whitespace-nowrap px-4 py-2.5 text-muted-foreground">
                          {tx.transactionType}
                        </td>
                        <td className="whitespace-nowrap px-4 py-2.5 text-right font-mono font-medium tabular-nums text-red-600 dark:text-red-400">
                          −{formatINR(tx.debit)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
