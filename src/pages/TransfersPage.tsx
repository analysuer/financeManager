import React, { useMemo, useState } from 'react';
import {
  ArrowRight,
  Check,
  RefreshCw,
  RotateCcw,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import type { BankAccount, Transaction, TransferSuggestion } from '../types/finance';
import {
  confirmInternalTransfer,
  detectInternalTransfers,
  rejectInternalTransfer,
  undoConfirmedTransfer,
} from '../lib/engine/transferDetector';
import { formatDateDisplay, formatINR } from '../lib/utils';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Button } from '../components/ui/button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../components/ui/tabs';

interface TransfersPageProps {
  accounts: BankAccount[];
  transactions: Transaction[];
  suggestions: TransferSuggestion[];
}

export function TransfersPage({ accounts, transactions, suggestions }: TransfersPageProps) {
  const [scanning, setScanning] = useState(false);

  const txMap = useMemo(() => new Map(transactions.map((t) => [t.id, t])), [transactions]);
  const accMap = useMemo(() => new Map(accounts.map((a) => [a.id, a])), [accounts]);

  const enriched = useMemo(() => {
    return suggestions
      .map((s) => ({
        suggestion: s,
        debitTx: txMap.get(s.debitTxId),
        creditTx: txMap.get(s.creditTxId),
      }))
      .filter((item) => item.debitTx && item.creditTx);
  }, [suggestions, txMap]);

  const pending = enriched.filter((e) => e.suggestion.status === 'pending');
  const confirmed = enriched.filter((e) => e.suggestion.status === 'confirmed');
  const rejected = enriched.filter((e) => e.suggestion.status === 'rejected');

  const confirmedVolume = confirmed.reduce((sum, item) => sum + item.suggestion.amount, 0);

  const handleScan = async () => {
    setScanning(true);
    try {
      const res = await detectInternalTransfers();
      if (res.newSuggestions > 0) {
        toast.success(`Detected ${res.newSuggestions} new potential internal transfer match(es).`);
      } else {
        toast.info('Scan complete. No new unmatched internal transfers found.');
      }
    } catch {
      toast.error('Failed to scan for internal transfers.');
    } finally {
      setScanning(false);
    }
  };

  const handleConfirm = async (id: string) => {
    await confirmInternalTransfer(id);
    toast.success('Confirmed internal transfer. Excluded from external income & expenses.');
  };

  const handleReject = async (id: string) => {
    await rejectInternalTransfer(id);
    toast.info('Match rejected and kept as external transactions.');
  };

  const handleUndo = async (id: string) => {
    await undoConfirmedTransfer(id);
    toast.info('Reverted transfer pair back to pending review.');
  };

  const renderPairCard = (item: (typeof enriched)[number], mode: 'pending' | 'confirmed' | 'rejected') => {
    const { suggestion, debitTx, creditTx } = item;
    if (!debitTx || !creditTx) return null;
    const fromAcc = accMap.get(debitTx.accountId);
    const toAcc = accMap.get(creditTx.accountId);

    return (
      <div
        key={suggestion.id}
        className="flex flex-col gap-4 p-4 lg:flex-row lg:items-center lg:justify-between"
      >
        <div className="min-w-0 flex-1 space-y-2.5">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="font-mono text-sm font-semibold tabular-nums text-foreground">
              {formatINR(suggestion.amount)}
            </span>
            <span className="text-muted-foreground">·</span>
            <span className="font-medium text-primary">
              {suggestion.matchScore}% match confidence
            </span>
            <span className="text-muted-foreground">·</span>
            <span className="text-muted-foreground">
              {suggestion.dateDiffDays === 0
                ? 'Same day'
                : `${suggestion.dateDiffDays} day difference`}
            </span>
          </div>

          {/* Source -> Destination visual pairing */}
          <div className="grid grid-cols-1 items-center gap-3 md:grid-cols-[1fr_auto_1fr]">
            <div className="rounded-md border border-border bg-secondary/25 p-3 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-foreground">
                  {fromAcc?.customName || debitTx.bankName}
                </span>
                <span className="font-mono text-red-600 dark:text-red-400">
                  -{formatINR(debitTx.debit)}
                </span>
              </div>
              <div className="mt-0.5 text-[11px] text-muted-foreground">
                {debitTx.bankName} · {formatDateDisplay(debitTx.date)}
              </div>
              <div className="mt-1 truncate font-mono text-[11px] text-muted-foreground" title={debitTx.originalNarration}>
                {debitTx.originalNarration}
              </div>
            </div>

            <div className="flex justify-center text-muted-foreground">
              <ArrowRight className="h-4 w-4" />
            </div>

            <div className="rounded-md border border-border bg-secondary/25 p-3 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-foreground">
                  {toAcc?.customName || creditTx.bankName}
                </span>
                <span className="font-mono text-emerald-600 dark:text-emerald-400">
                  +{formatINR(creditTx.credit)}
                </span>
              </div>
              <div className="mt-0.5 text-[11px] text-muted-foreground">
                {creditTx.bankName} · {formatDateDisplay(creditTx.date)}
              </div>
              <div className="mt-1 truncate font-mono text-[11px] text-muted-foreground" title={creditTx.originalNarration}>
                {creditTx.originalNarration}
              </div>
            </div>
          </div>

          {/* Match Reasons */}
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted-foreground">
            {suggestion.matchReasons.map((reason, idx) => (
              <React.Fragment key={reason}>
                {idx > 0 && <span>·</span>}
                <span>{reason}</span>
              </React.Fragment>
            ))}
          </div>
        </div>

        {/* Actions */}
        <div className="flex shrink-0 items-center gap-2 lg:flex-col lg:items-stretch">
          {mode === 'pending' && (
            <>
              <Button size="sm" onClick={() => handleConfirm(suggestion.id)}>
                <Check className="h-3.5 w-3.5" />
                Confirm Transfer
              </Button>
              <Button size="sm" variant="outline" onClick={() => handleReject(suggestion.id)}>
                <X className="h-3.5 w-3.5" />
                Not a Transfer
              </Button>
            </>
          )}
          {mode === 'confirmed' && (
            <Button size="sm" variant="outline" onClick={() => handleUndo(suggestion.id)}>
              <RotateCcw className="h-3.5 w-3.5" />
              Undo Match
            </Button>
          )}
          {mode === 'rejected' && (
            <Button size="sm" variant="outline" onClick={() => handleConfirm(suggestion.id)}>
              <Check className="h-3.5 w-3.5" />
              Confirm Instead
            </Button>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="font-display text-lg font-semibold text-foreground">
            Internal Transfer Detection
          </h2>
          <p className="text-sm text-muted-foreground">
            Match transfers between your own bank accounts so they are never double-counted as income or spending.
          </p>
        </div>
        <Button onClick={handleScan} disabled={scanning}>
          <RefreshCw className={`h-4 w-4 ${scanning ? 'animate-spin' : ''}`} />
          {scanning ? 'Scanning Accounts...' : 'Scan for Transfers'}
        </Button>
      </div>

      {/* Summary Strip */}
      <div className="grid grid-cols-1 divide-y divide-border rounded-lg border border-border bg-card sm:grid-cols-3 sm:divide-x sm:divide-y-0">
        <div className="p-4">
          <div className="text-xs text-muted-foreground">Pending Suggestions</div>
          <div className="mt-1 font-mono text-lg font-semibold tabular-nums text-amber-600 dark:text-amber-400">
            {pending.length}
          </div>
          <div className="mt-0.5 text-[11px] text-muted-foreground">Awaiting your confirmation</div>
        </div>
        <div className="p-4">
          <div className="text-xs text-muted-foreground">Confirmed Pairs</div>
          <div className="mt-1 font-mono text-lg font-semibold tabular-nums text-foreground">
            {confirmed.length}
          </div>
          <div className="mt-0.5 text-[11px] text-muted-foreground">
            Excluded from income &amp; expense totals
          </div>
        </div>
        <div className="p-4">
          <div className="text-xs text-muted-foreground">Excluded Self-Transfer Volume</div>
          <div className="mt-1 font-mono text-lg font-semibold tabular-nums text-primary">
            {formatINR(confirmedVolume, false)}
          </div>
          <div className="mt-0.5 text-[11px] text-muted-foreground">
            Prevented from inflating cash flow
          </div>
        </div>
      </div>

      <Tabs defaultValue={pending.length > 0 ? 'pending' : 'confirmed'}>
        <TabsList>
          <TabsTrigger value="pending">Pending Review ({pending.length})</TabsTrigger>
          <TabsTrigger value="confirmed">Confirmed ({confirmed.length})</TabsTrigger>
          <TabsTrigger value="rejected">Rejected ({rejected.length})</TabsTrigger>
        </TabsList>

        <TabsContent value="pending">
          <Card>
            <CardHeader>
              <CardTitle>Suggested Internal Transfers</CardTitle>
              <CardDescription>
                Matched by exact amount, opposite direction across different accounts, date proximity, and UTR/reference numbers.
              </CardDescription>
            </CardHeader>
            <CardContent className="p-0">
              {pending.length === 0 ? (
                <div className="p-10 text-center text-sm text-muted-foreground">
                  No pending transfer matches right now. Click &ldquo;Scan for Transfers&rdquo; after importing additional bank statements.
                </div>
              ) : (
                <div className="divide-y divide-border border-t border-border">
                  {pending.map((item) => renderPairCard(item, 'pending'))}
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="confirmed">
          <Card>
            <CardHeader>
              <CardTitle>Confirmed Internal Transfers</CardTitle>
              <CardDescription>
                These paired debit and credit transactions are automatically excluded from Dashboard &amp; Analytics spending and income.
              </CardDescription>
            </CardHeader>
            <CardContent className="p-0">
              {confirmed.length === 0 ? (
                <div className="p-10 text-center text-sm text-muted-foreground">
                  No confirmed internal transfers yet.
                </div>
              ) : (
                <div className="divide-y divide-border border-t border-border">
                  {confirmed.map((item) => renderPairCard(item, 'confirmed'))}
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="rejected">
          <Card>
            <CardHeader>
              <CardTitle>Rejected Suggestions</CardTitle>
              <CardDescription>
                Pairs you marked as unrelated external transactions.
              </CardDescription>
            </CardHeader>
            <CardContent className="p-0">
              {rejected.length === 0 ? (
                <div className="p-10 text-center text-sm text-muted-foreground">
                  No rejected suggestions.
                </div>
              ) : (
                <div className="divide-y divide-border border-t border-border">
                  {rejected.map((item) => renderPairCard(item, 'rejected'))}
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>
    </div>
  );
}
