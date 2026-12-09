import React, { useMemo } from 'react';
import { ArrowRight, Info, TrendingUp } from 'lucide-react';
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

interface InvestmentsPageProps {
  accounts: BankAccount[];
  transactions: Transaction[];
  entities: Entity[];
  selectedAccountId: string;
  onNavigate: (page: NavPage) => void;
  onDrillDown: (partialFilter: Partial<TransactionFilterState>) => void;
}

export function InvestmentsPage({
  accounts,
  transactions,
  entities,
  selectedAccountId,
  onNavigate,
  onDrillDown,
}: InvestmentsPageProps) {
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

  const investmentTxs = useMemo(() => {
    return transactions
      .filter((tx) => {
        if (selectedAccountId !== 'all' && tx.accountId !== selectedAccountId) return false;
        const cls = getEffectiveClassification(tx);
        return cls === 'investment' || cls === 'investment_redemption';
      })
      .sort((a, b) => b.date.localeCompare(a.date));
  }, [transactions, selectedAccountId]);

  const { totalInvested, totalRedeemed, platformSummary } = useMemo(() => {
    let invested = 0;
    let redeemed = 0;
    const byPlatform = new Map<
      string,
      {
        key: string;
        name: string;
        entityId?: string;
        invested: number;
        redeemed: number;
        count: number;
      }
    >();

    for (const tx of investmentTxs) {
      const cls = getEffectiveClassification(tx);
      const ent = resolveTransactionEntity(tx, entities, entityMap);
      const name = ent?.name || tx.beneficiary || 'Unassigned Platform';
      const key = ent?.id || name.toLowerCase();

      const entry = byPlatform.get(key) || {
        key,
        name,
        entityId: ent?.id,
        invested: 0,
        redeemed: 0,
        count: 0,
      };

      if (cls === 'investment') {
        invested += tx.debit;
        entry.invested += tx.debit;
      } else if (cls === 'investment_redemption') {
        redeemed += tx.credit;
        entry.redeemed += tx.credit;
      }
      entry.count += 1;
      byPlatform.set(key, entry);
    }

    const platforms = Array.from(byPlatform.values()).sort(
      (a, b) => b.invested - b.redeemed - (a.invested - a.redeemed)
    );

    return {
      totalInvested: invested,
      totalRedeemed: redeemed,
      platformSummary: platforms,
    };
  }, [investmentTxs, entities, entityMap]);

  return (
    <div className="space-y-6">
      {/* Header Row */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="font-display text-lg font-semibold text-foreground">
            Investments
          </h2>
          <p className="text-xs text-muted-foreground">
            Net capital deployed into mutual funds, equities, fixed deposits, and redemptions recorded in your bank statements.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() =>
              onDrillDown({
                classification: 'investment',
                accountId: selectedAccountId,
              })
            }
          >
            Inspect Investment Entries
            <ArrowRight className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>

      {/* KPI Strip */}
      <div className="grid grid-cols-2 divide-y divide-border overflow-hidden rounded-lg border border-border bg-card lg:grid-cols-4 lg:divide-x lg:divide-y-0">
        <div className="p-4">
          <div className="text-xs font-medium text-muted-foreground">Net Invested Capital</div>
          <div className="mt-1.5 font-mono text-lg font-semibold tabular-nums text-foreground">
            {formatINR(ledger.otherAssetsInvestments, false)}
          </div>
          <div className="mt-1 text-[11px] text-muted-foreground">
            Investments minus redemptions
          </div>
        </div>

        <button
          type="button"
          onClick={() =>
            onDrillDown({
              classification: 'investment',
              accountId: selectedAccountId,
            })
          }
          className="p-4 text-left transition-colors hover:bg-secondary/40 cursor-pointer"
        >
          <div className="text-xs font-medium text-muted-foreground">Total Invested</div>
          <div className="mt-1.5 font-mono text-lg font-semibold tabular-nums text-foreground">
            {formatINR(totalInvested, false)}
          </div>
          <div className="mt-1 text-[11px] text-muted-foreground">
            All-time statement outflows
          </div>
        </button>

        <button
          type="button"
          onClick={() =>
            onDrillDown({
              classification: 'investment_redemption',
              accountId: selectedAccountId,
            })
          }
          className="p-4 text-left transition-colors hover:bg-secondary/40 cursor-pointer"
        >
          <div className="text-xs font-medium text-muted-foreground">Total Redemptions</div>
          <div className="mt-1.5 font-mono text-lg font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
            {formatINR(totalRedeemed, false)}
          </div>
          <div className="mt-1 text-[11px] text-muted-foreground">
            Returned to bank accounts
          </div>
        </button>

        <div className="p-4">
          <div className="text-xs font-medium text-muted-foreground">Current Market Value</div>
          <div className="mt-1.5 font-mono text-lg font-semibold tabular-nums text-muted-foreground">
            Unavailable
          </div>
          <div className="mt-1 text-[11px] text-muted-foreground">
            Statement cost basis only
          </div>
        </div>
      </div>

      {/* Honest Scope Note */}
      <div className="flex items-start gap-2.5 rounded-lg border border-border bg-secondary/30 px-4 py-3 text-xs text-muted-foreground">
        <Info className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
        <span>
          Investments are calculated strictly from bank statement transactions classified as{' '}
          <strong className="font-medium text-foreground">Investment</strong> and{' '}
          <strong className="font-medium text-foreground">Investment Redemption</strong>. They are excluded from personal expenses so your spending stays accurate.
        </span>
      </div>

      {/* Platform / Broker Breakdown */}
      {platformSummary.length > 0 && (
        <Card className="overflow-hidden">
          <CardHeader className="border-b border-border pb-3">
            <CardTitle>Allocation by Platform / Beneficiary</CardTitle>
            <CardDescription>
              Grouped by consolidated beneficiary or broker name from your statements
            </CardDescription>
          </CardHeader>
          <CardContent className="p-0">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-border bg-secondary/40 text-muted-foreground">
                  <tr>
                    <th className="px-4 py-3 font-medium">Platform / Counterparty</th>
                    <th className="px-4 py-3 text-right font-medium">Entries</th>
                    <th className="px-4 py-3 text-right font-medium">Invested</th>
                    <th className="px-4 py-3 text-right font-medium">Redeemed</th>
                    <th className="px-4 py-3 text-right font-medium">Net Deployed</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {platformSummary.map((row) => {
                    const net = row.invested - row.redeemed;
                    return (
                      <tr key={row.key} className="transition-colors hover:bg-secondary/25">
                        <td className="px-4 py-2.5 font-medium text-foreground">
                          {row.entityId ? (
                            <button
                              type="button"
                              onClick={() =>
                                onDrillDown({
                                  entityId: row.entityId,
                                  accountId: selectedAccountId,
                                })
                              }
                              className="hover:text-primary hover:underline cursor-pointer"
                            >
                              {row.name}
                            </button>
                          ) : (
                            row.name
                          )}
                        </td>
                        <td className="px-4 py-2.5 text-right font-mono tabular-nums text-muted-foreground">
                          {row.count}
                        </td>
                        <td className="px-4 py-2.5 text-right font-mono tabular-nums text-foreground">
                          {formatINR(row.invested, false)}
                        </td>
                        <td className="px-4 py-2.5 text-right font-mono tabular-nums text-emerald-600 dark:text-emerald-400">
                          {row.redeemed > 0 ? formatINR(row.redeemed, false) : '—'}
                        </td>
                        <td className="px-4 py-2.5 text-right font-mono font-semibold tabular-nums text-foreground">
                          {formatINR(net, false)}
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

      {/* Investment Transactions Table */}
      <Card className="overflow-hidden">
        <CardHeader className="border-b border-border pb-3">
          <CardTitle>Investment Transactions</CardTitle>
          <CardDescription>
            Latest investment deposits, SIPs, and redemptions across connected accounts
          </CardDescription>
        </CardHeader>
        <CardContent className="p-0">
          {investmentTxs.length === 0 ? (
            <div className="flex flex-col items-center px-6 py-12 text-center">
              <TrendingUp className="h-8 w-8 text-muted-foreground/60" />
              <p className="mt-3 text-sm font-medium text-foreground">
                No investment transactions recorded yet
              </p>
              <p className="mt-1 max-w-md text-xs text-muted-foreground">
                Classify SIPs, broker transfers, or FD deposits as Investment in Transactions to track deployed capital separately from expenses.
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
                    <th className="px-4 py-3 font-medium">Platform</th>
                    <th className="px-4 py-3 font-medium">Account</th>
                    <th className="px-4 py-3 font-medium">Classification</th>
                    <th className="px-4 py-3 text-right font-medium">Amount</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {investmentTxs.slice(0, 50).map((tx) => {
                    const acc = accountMap.get(tx.accountId);
                    const ent = resolveTransactionEntity(tx, entities, entityMap);
                    const cls = getEffectiveClassification(tx);
                    const clsMeta = getClassificationMeta(cls);
                    const isRedemption = cls === 'investment_redemption' || tx.credit > 0;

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
                            isRedemption
                              ? 'text-emerald-600 dark:text-emerald-400'
                              : 'text-foreground'
                          }`}
                        >
                          {isRedemption ? `+${formatINR(tx.credit)}` : formatINR(tx.debit)}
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
    </div>
  );
}
