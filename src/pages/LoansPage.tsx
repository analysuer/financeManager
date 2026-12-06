import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowUpRight,
  CheckCircle2,
  Edit3,
  HandCoins,
  Link2,
  Plus,
  Search,
  Trash2,
  Users,
} from 'lucide-react';
import { toast } from 'sonner';
import type {
  BankAccount,
  Entity,
  LoanRecord,
  LoanRepayment,
  LoanStatus,
  Transaction,
  TransactionFilterState,
} from '../types/finance';
import {
  computeBorrowerConsolidatedLoans,
  computeLoanSummary,
  getEffectiveClassification,
  type EnrichedLoanSummary,
} from '../lib/engine/accountingEngine';
import {
  createOrUpdateLoan,
  deleteLoan,
  deleteLoanRepayment,
  recordLoanRepayment,
  updateLoanStatus,
} from '../lib/engine/loanEngine';
import { resolveTransactionEntity } from '../lib/engine/beneficiaryCore';
import { formatCompactINR, formatDateDisplay, formatINR, toIsoDate } from '../lib/utils';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Button } from '../components/ui/button';
import { Input, Label, SelectNative, Textarea } from '../components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../components/ui/dialog';

interface LoansPageProps {
  accounts: BankAccount[];
  transactions: Transaction[];
  entities: Entity[];
  loans: LoanRecord[];
  loanRepayments: LoanRepayment[];
  isDemoMode: boolean;
  onDrillDown: (partialFilter: Partial<TransactionFilterState>) => void;
}

type LoansTab = 'all' | 'borrowers' | 'unlinked';
type StatusFilter = 'all' | 'open' | 'settled' | 'written_off';

const STATUS_LABELS: Record<LoanStatus, string> = {
  active: 'Active',
  partially_repaid: 'Partially Repaid',
  settled: 'Settled',
  written_off: 'Written Off',
};

function statusTextClass(status: LoanStatus): string {
  switch (status) {
    case 'settled':
      return 'text-emerald-600 dark:text-emerald-400';
    case 'partially_repaid':
      return 'text-primary';
    case 'written_off':
      return 'text-muted-foreground';
    case 'active':
    default:
      return 'text-amber-600 dark:text-amber-400';
  }
}

export function LoansPage({
  accounts,
  transactions,
  entities,
  loans,
  loanRepayments,
  isDemoMode,
  onDrillDown,
}: LoansPageProps) {
  const [activeTab, setActiveTab] = useState<LoansTab>('all');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [search, setSearch] = useState('');
  const [selectedLoanId, setSelectedLoanId] = useState<string>(loans[0]?.id || '');

  // Loan Create / Edit Modal state
  const [loanModalOpen, setLoanModalOpen] = useState(false);
  const [editingLoan, setEditingLoan] = useState<LoanRecord | null>(null);
  const [formBorrowerName, setFormBorrowerName] = useState('');
  const [formEntityId, setFormEntityId] = useState('');
  const [formPrincipal, setFormPrincipal] = useState('');
  const [formDateLent, setFormDateLent] = useState(() => toIsoDate(new Date()));
  const [formSourceAccountId, setFormSourceAccountId] = useState('');
  const [formDisbursementTxId, setFormDisbursementTxId] = useState('');
  const [formReferenceNo, setFormReferenceNo] = useState('');
  const [formInterestRate, setFormInterestRate] = useState('');
  const [formNotes, setFormNotes] = useState('');

  // Record Repayment Modal state
  const [repayModalOpen, setRepayModalOpen] = useState(false);
  const [repayLoanId, setRepayLoanId] = useState('');
  const [repayTxId, setRepayTxId] = useState('');
  const [repayDate, setRepayDate] = useState(() => toIsoDate(new Date()));
  const [repayPrincipal, setRepayPrincipal] = useState('');
  const [repayInterest, setRepayInterest] = useState('0');
  const [repayAccountId, setRepayAccountId] = useState('');
  const [repayReferenceNo, setRepayReferenceNo] = useState('');
  const [repayNotes, setRepayNotes] = useState('');

  // Delete confirmation modal
  const [deleteTarget, setDeleteTarget] = useState<EnrichedLoanSummary | null>(null);
  const [busy, setBusy] = useState(false);

  const accountMap = useMemo(() => new Map(accounts.map((a) => [a.id, a])), [accounts]);
  const txMap = useMemo(() => new Map(transactions.map((t) => [t.id, t])), [transactions]);
  const entityMap = useMemo(() => new Map(entities.map((e) => [e.id, e])), [entities]);

  const enrichedLoans = useMemo(
    () =>
      loans
        .map((l) => computeLoanSummary(l, loanRepayments, txMap))
        .sort(
          (a, b) =>
            b.outstandingPrincipal - a.outstandingPrincipal ||
            b.loan.dateLent.localeCompare(a.loan.dateLent)
        ),
    [loans, loanRepayments, txMap]
  );

  const consolidatedBorrowers = useMemo(
    () => computeBorrowerConsolidatedLoans(loans, loanRepayments, transactions, entities),
    [loans, loanRepayments, transactions, entities]
  );

  // Transactions classified as loan flows that aren't linked to any LoanRecord yet
  const unlinkedLoanTxs = useMemo(() => {
    const linkedDisbIds = new Set(loans.map((l) => l.disbursementTxId).filter(Boolean));
    const linkedRepayIds = new Set(loanRepayments.map((r) => r.transactionId).filter(Boolean));
    return transactions
      .filter((tx) => {
        if (tx.loanId || linkedDisbIds.has(tx.id) || linkedRepayIds.has(tx.id)) return false;
        const cls = getEffectiveClassification(tx);
        return (
          cls === 'money_lent' ||
          cls === 'loan_principal_recovered' ||
          cls === 'loan_interest_received'
        );
      })
      .sort((a, b) => b.date.localeCompare(a.date));
  }, [transactions, loans, loanRepayments]);

  // Eligible debit transactions for linking as loan disbursements
  const eligibleDebitTxs = useMemo(() => {
    const linkedDisbIds = new Set(
      loans
        .filter((l) => !editingLoan || l.id !== editingLoan.id)
        .map((l) => l.disbursementTxId)
        .filter(Boolean)
    );
    return transactions
      .filter((tx) => tx.debit > 0 && !tx.isInternalTransfer && !linkedDisbIds.has(tx.id))
      .sort((a, b) => b.date.localeCompare(a.date))
      .slice(0, 120);
  }, [transactions, loans, editingLoan]);

  // Eligible credit transactions for linking as loan repayments
  const eligibleCreditTxs = useMemo(() => {
    const linkedRepayIds = new Set(loanRepayments.map((r) => r.transactionId).filter(Boolean));
    return transactions
      .filter((tx) => tx.credit > 0 && !tx.isInternalTransfer && !linkedRepayIds.has(tx.id))
      .sort((a, b) => b.date.localeCompare(a.date))
      .slice(0, 120);
  }, [transactions, loanRepayments]);

  const filteredLoans = useMemo(() => {
    const q = search.trim().toLowerCase();
    return enrichedLoans.filter((s) => {
      if (statusFilter === 'open') {
        if (s.effectiveStatus !== 'active' && s.effectiveStatus !== 'partially_repaid') return false;
      } else if (statusFilter !== 'all' && s.effectiveStatus !== statusFilter) {
        return false;
      }
      if (!q) return true;
      return (
        s.loan.borrowerName.toLowerCase().includes(q) ||
        (s.loan.notes || '').toLowerCase().includes(q) ||
        (s.loan.sourceBankName || '').toLowerCase().includes(q) ||
        (s.loan.referenceNo || '').toLowerCase().includes(q)
      );
    });
  }, [enrichedLoans, statusFilter, search]);

  useEffect(() => {
    if (selectedLoanId && !loans.some((l) => l.id === selectedLoanId)) {
      setSelectedLoanId(loans[0]?.id || '');
    } else if (!selectedLoanId && loans.length > 0) {
      setSelectedLoanId(loans[0].id);
    }
  }, [loans, selectedLoanId]);

  const selectedSummary = useMemo(
    () => enrichedLoans.find((s) => s.loan.id === selectedLoanId) || filteredLoans[0] || null,
    [enrichedLoans, filteredLoans, selectedLoanId]
  );

  // Portfolio KPI totals across all tracked loans
  const portfolioStats = useMemo(() => {
    let totalLent = 0;
    let principalRecovered = 0;
    let outstanding = 0;
    let interestReceived = 0;
    let activeCount = 0;

    for (const s of enrichedLoans) {
      totalLent += s.principalLent;
      principalRecovered += s.principalRecovered;
      if (s.effectiveStatus !== 'written_off') {
        outstanding += s.outstandingPrincipal;
      }
      interestReceived += s.interestReceived;
      if (s.effectiveStatus === 'active' || s.effectiveStatus === 'partially_repaid') {
        activeCount++;
      }
    }

    return {
      totalLent,
      principalRecovered,
      outstanding,
      interestReceived,
      activeCount,
      totalCount: enrichedLoans.length,
    };
  }, [enrichedLoans]);

  // --- Modal Helpers ---
  const openCreateLoanModal = (prefillTx?: Transaction) => {
    setEditingLoan(null);
    if (prefillTx) {
      const ent = resolveTransactionEntity(prefillTx, entities, entityMap);
      setFormBorrowerName(ent?.name || prefillTx.beneficiary);
      setFormEntityId(ent?.id || '');
      setFormPrincipal(String(prefillTx.debit));
      setFormDateLent(prefillTx.date);
      setFormSourceAccountId(prefillTx.accountId);
      setFormDisbursementTxId(prefillTx.id);
      setFormReferenceNo(prefillTx.referenceNo || '');
      setFormInterestRate('');
      setFormNotes(prefillTx.notes || '');
    } else {
      setFormBorrowerName('');
      setFormEntityId('');
      setFormPrincipal('');
      setFormDateLent(toIsoDate(new Date()));
      setFormSourceAccountId(accounts[0]?.id || '');
      setFormDisbursementTxId('');
      setFormReferenceNo('');
      setFormInterestRate('');
      setFormNotes('');
    }
    setLoanModalOpen(true);
  };

  const openEditLoanModal = (loan: LoanRecord) => {
    setEditingLoan(loan);
    setFormBorrowerName(loan.borrowerName);
    setFormEntityId(loan.entityId || '');
    setFormPrincipal(String(loan.principalAmount));
    setFormDateLent(loan.dateLent);
    setFormSourceAccountId(loan.sourceAccountId || '');
    setFormDisbursementTxId(loan.disbursementTxId || '');
    setFormReferenceNo(loan.referenceNo || '');
    setFormInterestRate(loan.interestRatePct !== undefined ? String(loan.interestRatePct) : '');
    setFormNotes(loan.notes || '');
    setLoanModalOpen(true);
  };

  const handleSelectDisbursementTx = (txId: string) => {
    setFormDisbursementTxId(txId);
    if (!txId) return;
    const tx = txMap.get(txId);
    if (!tx) return;
    const ent = resolveTransactionEntity(tx, entities, entityMap);
    if (!formBorrowerName.trim()) setFormBorrowerName(ent?.name || tx.beneficiary);
    if (!formEntityId && ent) setFormEntityId(ent.id);
    setFormPrincipal(String(tx.debit));
    setFormDateLent(tx.date);
    setFormSourceAccountId(tx.accountId);
    if (tx.referenceNo) setFormReferenceNo(tx.referenceNo);
  };

  const handleSaveLoan = async (e: React.FormEvent) => {
    e.preventDefault();
    const principalNum = Number(formPrincipal);
    if (!formBorrowerName.trim()) {
      toast.error('Please enter the borrower name.');
      return;
    }
    if (!Number.isFinite(principalNum) || principalNum <= 0) {
      toast.error('Please enter a valid principal amount greater than ₹0.');
      return;
    }

    setBusy(true);
    try {
      const srcAcc = formSourceAccountId ? accountMap.get(formSourceAccountId) : undefined;
      const saved = await createOrUpdateLoan({
        id: editingLoan?.id,
        borrowerName: formBorrowerName.trim(),
        entityId: formEntityId || undefined,
        principalAmount: principalNum,
        dateLent: formDateLent || toIsoDate(new Date()),
        sourceAccountId: formSourceAccountId || undefined,
        sourceBankName: srcAcc?.bankName || editingLoan?.sourceBankName,
        disbursementTxId: formDisbursementTxId || undefined,
        referenceNo: formReferenceNo.trim() || undefined,
        interestRatePct: formInterestRate ? Number(formInterestRate) : undefined,
        notes: formNotes.trim() || undefined,
        isDemo: editingLoan ? editingLoan.isDemo : isDemoMode,
      });
      setSelectedLoanId(saved.id);
      setLoanModalOpen(false);
      toast.success(
        editingLoan
          ? `Updated loan record for ${saved.borrowerName}.`
          : `Recorded loan of ${formatINR(saved.principalAmount)} to ${saved.borrowerName}.`
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save loan record.');
    } finally {
      setBusy(false);
    }
  };

  const openRepaymentModal = (loanId: string, prefillTx?: Transaction) => {
    const targetSummary = enrichedLoans.find((s) => s.loan.id === loanId) || enrichedLoans[0];
    setRepayLoanId(targetSummary?.loan.id || '');
    if (prefillTx) {
      const cls = getEffectiveClassification(prefillTx);
      setRepayTxId(prefillTx.id);
      setRepayDate(prefillTx.date);
      if (cls === 'loan_interest_received') {
        setRepayPrincipal('0');
        setRepayInterest(String(prefillTx.credit));
      } else {
        setRepayPrincipal(String(prefillTx.credit));
        setRepayInterest('0');
      }
      setRepayAccountId(prefillTx.accountId);
      setRepayReferenceNo(prefillTx.referenceNo || '');
      setRepayNotes(prefillTx.notes || '');
    } else {
      setRepayTxId('');
      setRepayDate(toIsoDate(new Date()));
      setRepayPrincipal(targetSummary ? String(targetSummary.outstandingPrincipal) : '');
      setRepayInterest('0');
      setRepayAccountId(targetSummary?.loan.sourceAccountId || accounts[0]?.id || '');
      setRepayReferenceNo('');
      setRepayNotes('');
    }
    setRepayModalOpen(true);
  };

  const handleSelectRepaymentTx = (txId: string) => {
    setRepayTxId(txId);
    if (!txId) return;
    const tx = txMap.get(txId);
    if (!tx) return;
    const cls = getEffectiveClassification(tx);
    setRepayDate(tx.date);
    setRepayAccountId(tx.accountId);
    if (tx.referenceNo) setRepayReferenceNo(tx.referenceNo);
    if (cls === 'loan_interest_received') {
      setRepayPrincipal('0');
      setRepayInterest(String(tx.credit));
    } else {
      const activeLoan = enrichedLoans.find((s) => s.loan.id === repayLoanId);
      if (activeLoan && tx.credit > activeLoan.outstandingPrincipal && activeLoan.outstandingPrincipal > 0) {
        setRepayPrincipal(String(activeLoan.outstandingPrincipal));
        setRepayInterest(String(Math.round((tx.credit - activeLoan.outstandingPrincipal) * 100) / 100));
      } else {
        setRepayPrincipal(String(tx.credit));
        setRepayInterest('0');
      }
    }
  };

  const handleSaveRepayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!repayLoanId) {
      toast.error('Please select a loan to apply this repayment.');
      return;
    }
    setBusy(true);
    try {
      await recordLoanRepayment({
        loanId: repayLoanId,
        date: repayDate || toIsoDate(new Date()),
        principalAmount: Number(repayPrincipal) || 0,
        interestAmount: Number(repayInterest) || 0,
        transactionId: repayTxId || undefined,
        accountId: repayAccountId || undefined,
        referenceNo: repayReferenceNo.trim() || undefined,
        notes: repayNotes.trim() || undefined,
      });
      setSelectedLoanId(repayLoanId);
      setRepayModalOpen(false);
      toast.success('Repayment recorded. Outstanding principal and interest income updated.');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to record repayment.');
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteRepayment = async (rep: LoanRepayment) => {
    await deleteLoanRepayment(rep.id);
    toast.success('Repayment entry removed. Linked bank transaction remains intact.');
  };

  const handleToggleWriteOff = async (summary: EnrichedLoanSummary) => {
    const nextStatus: LoanStatus =
      summary.effectiveStatus === 'written_off'
        ? summary.outstandingPrincipal <= 0.01
          ? 'settled'
          : summary.principalRecovered > 0
            ? 'partially_repaid'
            : 'active'
        : 'written_off';
    await updateLoanStatus(summary.loan.id, nextStatus);
    toast.success(
      nextStatus === 'written_off'
        ? `Marked loan to ${summary.loan.borrowerName} as Written Off.`
        : `Reopened loan to ${summary.loan.borrowerName}.`
    );
  };

  const handleConfirmDeleteLoan = async () => {
    if (!deleteTarget) return;
    setBusy(true);
    try {
      await deleteLoan(deleteTarget.loan.id);
      toast.success(
        `Deleted loan record for ${deleteTarget.loan.borrowerName}. Original bank transactions preserved.`
      );
      setDeleteTarget(null);
    } finally {
      setBusy(false);
    }
  };

  const repayLoanSummary = useMemo(
    () => enrichedLoans.find((s) => s.loan.id === repayLoanId) || null,
    [enrichedLoans, repayLoanId]
  );

  const projectedRemaining = repayLoanSummary
    ? Math.max(0, repayLoanSummary.outstandingPrincipal - (Number(repayPrincipal) || 0))
    : 0;

  return (
    <div className="space-y-6">
      {/* Top 5-Metric Hairline KPI Strip */}
      <div className="grid grid-cols-2 divide-y divide-border overflow-hidden rounded-lg border border-border bg-card sm:grid-cols-3 lg:grid-cols-5 lg:divide-x lg:divide-y-0">
        <div className="p-4">
          <div className="text-xs font-medium text-muted-foreground">Total Money Lent</div>
          <div className="mt-1.5 font-mono text-lg font-semibold tabular-nums text-foreground">
            {formatINR(portfolioStats.totalLent, false)}
          </div>
          <div className="mt-1 text-[11px] text-muted-foreground">
            Principal disbursed · Not expense
          </div>
        </div>
        <div className="p-4">
          <div className="text-xs font-medium text-muted-foreground">Principal Recovered</div>
          <div className="mt-1.5 font-mono text-lg font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
            {formatINR(portfolioStats.principalRecovered, false)}
          </div>
          <div className="mt-1 text-[11px] text-muted-foreground">
            Capital returned · Not income
          </div>
        </div>
        <div className="p-4">
          <div className="text-xs font-medium text-muted-foreground">Outstanding Receivables</div>
          <div className="mt-1.5 font-mono text-lg font-semibold tabular-nums text-primary">
            {formatINR(portfolioStats.outstanding, false)}
          </div>
          <div className="mt-1 text-[11px] text-muted-foreground">
            Active receivable asset
          </div>
        </div>
        <div className="p-4">
          <div className="text-xs font-medium text-muted-foreground">Loan Interest Received</div>
          <div className="mt-1.5 font-mono text-lg font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
            {formatINR(portfolioStats.interestReceived, false)}
          </div>
          <div className="mt-1 text-[11px] text-muted-foreground">
            Counts as Actual Income
          </div>
        </div>
        <div className="p-4">
          <div className="text-xs font-medium text-muted-foreground">Active Loans</div>
          <div className="mt-1.5 font-mono text-lg font-semibold tabular-nums text-foreground">
            {portfolioStats.activeCount}{' '}
            <span className="text-xs font-normal text-muted-foreground">
              / {portfolioStats.totalCount} total
            </span>
          </div>
          <div className="mt-1 text-[11px] text-muted-foreground">
            {consolidatedBorrowers.length} borrower{consolidatedBorrowers.length === 1 ? '' : 's'}
          </div>
        </div>
      </div>

      {/* Navigation Tabs + Primary Actions */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-1 rounded-md border border-border bg-card p-1">
          <button
            type="button"
            onClick={() => setActiveTab('all')}
            className={`rounded px-3 py-1.5 text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
              activeTab === 'all'
                ? 'bg-primary text-primary-foreground'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            All Loans ({enrichedLoans.length})
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('borrowers')}
            className={`rounded px-3 py-1.5 text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
              activeTab === 'borrowers'
                ? 'bg-primary text-primary-foreground'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            By Borrower ({consolidatedBorrowers.length})
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('unlinked')}
            className={`rounded px-3 py-1.5 text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
              activeTab === 'unlinked'
                ? 'bg-primary text-primary-foreground'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            Unlinked Loan Transactions ({unlinkedLoanTxs.length})
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {enrichedLoans.length > 0 && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => openRepaymentModal(selectedSummary?.loan.id || enrichedLoans[0].loan.id)}
              className="whitespace-nowrap shrink-0"
            >
              <CheckCircle2 className="h-3.5 w-3.5" />
              Record Repayment
            </Button>
          )}
          <Button
            size="sm"
            onClick={() => openCreateLoanModal()}
            className="whitespace-nowrap shrink-0"
          >
            <Plus className="h-3.5 w-3.5" />
            Record New Loan
          </Button>
        </div>
      </div>

      {/* TAB 1: ALL LOANS + DETAIL WORKSPACE */}
      {activeTab === 'all' && (
        <>
          {enrichedLoans.length === 0 ? (
            <Card>
              <CardContent className="flex flex-col items-center py-14 text-center">
                <HandCoins className="h-10 w-10 text-muted-foreground" />
                <h3 className="mt-3 font-display text-base font-semibold text-foreground">
                  No personal loans tracked yet
                </h3>
                <p className="mt-1 max-w-md text-sm text-muted-foreground">
                  Track money lent to individuals, link bank debit disbursements and partial credit repayments, and keep loan principal strictly separate from expenses and income.
                </p>
                <Button className="mt-5" onClick={() => openCreateLoanModal()}>
                  <Plus className="h-4 w-4" />
                  Record First Loan
                </Button>
              </CardContent>
            </Card>
          ) : (
            <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
              {/* Left Rail: Loan List */}
              <Card className="overflow-hidden lg:col-span-4">
                <div className="space-y-2.5 border-b border-border p-3">
                  <div className="relative">
                    <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-muted-foreground" />
                    <Input
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                      placeholder="Search borrower, bank, notes..."
                      className="pl-9 text-xs"
                    />
                  </div>
                  <div className="flex flex-wrap items-center gap-1">
                    {(
                      [
                        { id: 'all', label: 'All' },
                        { id: 'open', label: 'Open' },
                        { id: 'settled', label: 'Settled' },
                        { id: 'written_off', label: 'Written Off' },
                      ] as Array<{ id: StatusFilter; label: string }>
                    ).map((f) => (
                      <button
                        key={f.id}
                        type="button"
                        onClick={() => setStatusFilter(f.id)}
                        className={`rounded px-2 py-1 text-[11px] font-medium cursor-pointer transition-colors ${
                          statusFilter === f.id
                            ? 'bg-secondary text-foreground'
                            : 'text-muted-foreground hover:text-foreground'
                        }`}
                      >
                        {f.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="max-h-[620px] divide-y divide-border overflow-y-auto">
                  {filteredLoans.length === 0 ? (
                    <div className="p-8 text-center text-xs text-muted-foreground">
                      No loans match the selected filter.
                    </div>
                  ) : (
                    filteredLoans.map((s) => {
                      const active = selectedSummary?.loan.id === s.loan.id;
                      return (
                        <button
                          key={s.loan.id}
                          type="button"
                          onClick={() => setSelectedLoanId(s.loan.id)}
                          className={`flex w-full items-start justify-between gap-2 px-3.5 py-3 text-left transition-colors cursor-pointer ${
                            active ? 'bg-accent/60' : 'hover:bg-secondary/35'
                          }`}
                        >
                          <div className="min-w-0">
                            <div className="truncate text-sm font-medium text-foreground">
                              {s.loan.borrowerName}
                            </div>
                            <div className="mt-0.5 text-[11px] text-muted-foreground">
                              {formatDateDisplay(s.loan.dateLent)}
                              {' · '}
                              <span className={statusTextClass(s.effectiveStatus)}>
                                {STATUS_LABELS[s.effectiveStatus]}
                              </span>
                            </div>
                            <div className="mt-1.5 h-1.5 w-32 overflow-hidden rounded-full bg-secondary">
                              <div
                                className="h-full bg-primary transition-all"
                                style={{ width: `${s.recoveryPct}%` }}
                              />
                            </div>
                          </div>
                          <div className="shrink-0 text-right font-mono text-xs tabular-nums">
                            <div className="font-semibold text-foreground">
                              {formatCompactINR(s.outstandingPrincipal)}
                            </div>
                            <div className="text-[11px] text-muted-foreground">
                              of {formatCompactINR(s.principalLent)}
                            </div>
                          </div>
                        </button>
                      );
                    })
                  )}
                </div>
              </Card>

              {/* Right Workspace: Selected Loan Profile & Repayment History */}
              <div className="space-y-5 lg:col-span-8">
                {selectedSummary && (
                  <>
                    <Card>
                      <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <CardTitle className="text-lg">
                              {selectedSummary.loan.borrowerName}
                            </CardTitle>
                            <span
                              className={`text-xs font-medium ${statusTextClass(
                                selectedSummary.effectiveStatus
                              )}`}
                            >
                              · {STATUS_LABELS[selectedSummary.effectiveStatus]}
                            </span>
                            {selectedSummary.loan.interestRatePct !== undefined && (
                              <span className="font-mono text-xs tabular-nums text-muted-foreground">
                                · {selectedSummary.loan.interestRatePct}% p.a.
                              </span>
                            )}
                          </div>
                          <CardDescription className="mt-1 text-xs">
                            Lent on {formatDateDisplay(selectedSummary.loan.dateLent)}
                            {selectedSummary.loan.sourceBankName
                              ? ` · Source: ${selectedSummary.loan.sourceBankName}`
                              : ''}
                            {selectedSummary.loan.referenceNo
                              ? ` · Ref: ${selectedSummary.loan.referenceNo}`
                              : ''}
                          </CardDescription>
                          {selectedSummary.loan.notes && (
                            <p className="mt-1.5 text-xs text-muted-foreground">
                              {selectedSummary.loan.notes}
                            </p>
                          )}
                        </div>

                        <div className="flex flex-wrap shrink-0 items-center gap-1.5">
                          <Button
                            size="sm"
                            onClick={() => openRepaymentModal(selectedSummary.loan.id)}
                            className="h-8 text-xs whitespace-nowrap"
                          >
                            <Plus className="h-3.5 w-3.5" />
                            Add Repayment
                          </Button>
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => openEditLoanModal(selectedSummary.loan)}
                            className="h-8 text-xs whitespace-nowrap"
                          >
                            <Edit3 className="h-3.5 w-3.5" />
                            Edit
                          </Button>
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => handleToggleWriteOff(selectedSummary)}
                            className="h-8 text-xs whitespace-nowrap"
                          >
                            {selectedSummary.effectiveStatus === 'written_off'
                              ? 'Reopen'
                              : 'Write Off'}
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-8 w-8 text-muted-foreground hover:text-destructive"
                            onClick={() => setDeleteTarget(selectedSummary)}
                            aria-label="Delete loan record"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        </div>
                      </CardHeader>

                      {/* 4-Metric Loan Breakdown Strip */}
                      <div className="grid grid-cols-2 divide-y divide-border border-t border-border sm:grid-cols-4 sm:divide-x sm:divide-y-0">
                        <div className="p-4">
                          <div className="text-[11px] font-medium text-muted-foreground">
                            Principal Lent
                          </div>
                          <div className="mt-1 font-mono text-base font-semibold tabular-nums text-foreground">
                            {formatINR(selectedSummary.principalLent)}
                          </div>
                        </div>
                        <div className="p-4">
                          <div className="text-[11px] font-medium text-muted-foreground">
                            Principal Recovered ({selectedSummary.recoveryPct}%)
                          </div>
                          <div className="mt-1 font-mono text-base font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
                            {formatINR(selectedSummary.principalRecovered)}
                          </div>
                        </div>
                        <div className="p-4">
                          <div className="text-[11px] font-medium text-muted-foreground">
                            Outstanding Principal
                          </div>
                          <div className="mt-1 font-mono text-base font-semibold tabular-nums text-primary">
                            {formatINR(selectedSummary.outstandingPrincipal)}
                          </div>
                        </div>
                        <div className="p-4">
                          <div className="text-[11px] font-medium text-muted-foreground">
                            Interest Received
                          </div>
                          <div className="mt-1 font-mono text-base font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
                            {formatINR(selectedSummary.interestReceived)}
                          </div>
                        </div>
                      </div>

                      {/* Linked Disbursement Transaction Info */}
                      {selectedSummary.disbursementTx && (
                        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-secondary/25 px-5 py-2.5 text-xs">
                          <div className="min-w-0 truncate text-muted-foreground">
                            <span className="font-medium text-foreground">
                              Linked Bank Disbursement:
                            </span>{' '}
                            <span className="font-mono">
                              {selectedSummary.disbursementTx.originalNarration}
                            </span>
                          </div>
                          <button
                            type="button"
                            onClick={() =>
                              onDrillDown({
                                search:
                                  selectedSummary.disbursementTx?.referenceNo ||
                                  selectedSummary.loan.borrowerName,
                              })
                            }
                            className="inline-flex shrink-0 items-center gap-1 font-medium text-primary hover:underline cursor-pointer"
                          >
                            Open in Ledger
                            <ArrowUpRight className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      )}
                    </Card>

                    {/* Repayment Schedule / History Table */}
                    <Card className="overflow-hidden">
                      <CardHeader className="flex flex-row items-center justify-between pb-3">
                        <div>
                          <CardTitle className="text-sm">
                            Repayment History ({selectedSummary.repayments.length})
                          </CardTitle>
                          <CardDescription className="text-xs">
                            Partial principal repayments reduce outstanding receivables; interest counts as Actual Income
                          </CardDescription>
                        </div>
                      </CardHeader>
                      <div className="overflow-x-auto border-t border-border">
                        {selectedSummary.repayments.length === 0 ? (
                          <div className="p-8 text-center text-xs text-muted-foreground">
                            No repayments recorded yet for this loan. Click &quot;Add Repayment&quot; to log or link a bank credit transaction.
                          </div>
                        ) : (
                          <table className="w-full text-left text-xs">
                            <thead className="border-b border-border bg-secondary/40 text-muted-foreground">
                              <tr>
                                <th className="px-4 py-2.5 font-medium">Date</th>
                                <th className="px-4 py-2.5 font-medium">Account / Reference</th>
                                <th className="px-4 py-2.5 text-right font-medium">
                                  Principal Recovered
                                </th>
                                <th className="px-4 py-2.5 text-right font-medium">
                                  Interest (Income)
                                </th>
                                <th className="px-4 py-2.5 text-right font-medium">Total Credit</th>
                                <th className="w-10 px-3 py-2.5 text-right font-medium">Remove</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-border">
                              {selectedSummary.repayments.map((rep) => {
                                const acc = rep.accountId ? accountMap.get(rep.accountId) : undefined;
                                return (
                                  <tr key={rep.id} className="hover:bg-secondary/25">
                                    <td className="whitespace-nowrap px-4 py-2.5 font-mono tabular-nums text-foreground">
                                      {formatDateDisplay(rep.date)}
                                    </td>
                                    <td className="px-4 py-2.5">
                                      <div className="font-medium text-foreground">
                                        {acc ? acc.customName : 'Manual / Cash Entry'}
                                        {rep.transactionId ? ' · Bank Linked' : ''}
                                      </div>
                                      <div className="text-[11px] text-muted-foreground">
                                        {rep.referenceNo ? `Ref: ${rep.referenceNo}` : ''}
                                        {rep.referenceNo && rep.notes ? ' · ' : ''}
                                        {rep.notes || ''}
                                      </div>
                                    </td>
                                    <td className="whitespace-nowrap px-4 py-2.5 text-right font-mono font-medium tabular-nums text-foreground">
                                      {formatINR(rep.principalAmount)}
                                    </td>
                                    <td className="whitespace-nowrap px-4 py-2.5 text-right font-mono font-medium tabular-nums text-emerald-600 dark:text-emerald-400">
                                      {rep.interestAmount > 0 ? formatINR(rep.interestAmount) : '—'}
                                    </td>
                                    <td className="whitespace-nowrap px-4 py-2.5 text-right font-mono font-semibold tabular-nums text-foreground">
                                      {formatINR(rep.principalAmount + rep.interestAmount)}
                                    </td>
                                    <td className="px-3 py-2.5 text-right">
                                      <Button
                                        variant="ghost"
                                        size="icon"
                                        className="h-7 w-7 text-muted-foreground hover:text-destructive"
                                        onClick={() => handleDeleteRepayment(rep)}
                                        aria-label="Remove repayment"
                                      >
                                        <Trash2 className="h-3.5 w-3.5" />
                                      </Button>
                                    </td>
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                        )}
                      </div>
                    </Card>
                  </>
                )}
              </div>
            </div>
          )}
        </>
      )}

      {/* TAB 2: CONSOLIDATED BY BORROWER */}
      {activeTab === 'borrowers' && (
        <Card className="overflow-hidden">
          <CardHeader>
            <div className="flex items-center gap-2">
              <Users className="h-4 w-4 text-primary" />
              <CardTitle>Consolidated Receivables by Borrower</CardTitle>
            </div>
            <CardDescription>
              Multiple loans to the same person are combined automatically to show total principal lent, recovered, outstanding balance, and interest earned
            </CardDescription>
          </CardHeader>
          <div className="overflow-x-auto border-t border-border">
            {consolidatedBorrowers.length === 0 ? (
              <div className="p-10 text-center text-sm text-muted-foreground">
                No borrower loan portfolios recorded yet.
              </div>
            ) : (
              <table className="w-full text-left text-xs">
                <thead className="border-b border-border bg-secondary/40 text-muted-foreground">
                  <tr>
                    <th className="px-4 py-3 font-medium">Borrower</th>
                    <th className="px-4 py-3 text-right font-medium">Loans</th>
                    <th className="px-4 py-3 text-right font-medium">Total Lent</th>
                    <th className="px-4 py-3 text-right font-medium">Principal Recovered</th>
                    <th className="px-4 py-3 text-right font-medium">Outstanding Receivable</th>
                    <th className="px-4 py-3 text-right font-medium">Interest Earned</th>
                    <th className="px-4 py-3 text-right font-medium">Inspect</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {consolidatedBorrowers.map((b) => (
                    <tr key={b.key} className="hover:bg-secondary/25">
                      <td className="px-4 py-3">
                        <div className="font-medium text-foreground">{b.borrowerName}</div>
                        <div className="mt-0.5 text-[11px] text-muted-foreground">
                          {b.loans
                            .map(
                              (ls) =>
                                `${formatDateDisplay(ls.loan.dateLent)} (${formatCompactINR(
                                  ls.principalLent
                                )})`
                            )
                            .join(' · ')}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-right font-mono tabular-nums text-foreground">
                        {b.activeLoanCount} active / {b.loanCount}
                      </td>
                      <td className="px-4 py-3 text-right font-mono tabular-nums text-foreground">
                        {formatINR(b.totalLent)}
                      </td>
                      <td className="px-4 py-3 text-right font-mono tabular-nums text-emerald-600 dark:text-emerald-400">
                        {formatINR(b.totalPrincipalRecovered)}
                      </td>
                      <td className="px-4 py-3 text-right font-mono font-semibold tabular-nums text-primary">
                        {formatINR(b.totalOutstandingPrincipal)}
                      </td>
                      <td className="px-4 py-3 text-right font-mono tabular-nums text-emerald-600 dark:text-emerald-400">
                        {b.totalInterestReceived > 0 ? formatINR(b.totalInterestReceived) : '—'}
                      </td>
                      <td className="px-4 py-3 text-right">
                        <Button
                          variant="outline"
                          size="sm"
                          className="h-7 px-2.5 text-xs whitespace-nowrap"
                          onClick={() => {
                            if (b.loans[0]) {
                              setSelectedLoanId(b.loans[0].loan.id);
                              setActiveTab('all');
                            }
                          }}
                        >
                          View Loans
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </Card>
      )}

      {/* TAB 3: UNLINKED LOAN TRANSACTIONS */}
      {activeTab === 'unlinked' && (
        <Card className="overflow-hidden">
          <CardHeader>
            <div className="flex items-center gap-2">
              <Link2 className="h-4 w-4 text-primary" />
              <CardTitle>Unlinked Loan Transactions</CardTitle>
            </div>
            <CardDescription>
              Bank transactions classified as Money Lent, Loan Principal Recovered, or Loan Interest Received that are not yet attached to a loan record
            </CardDescription>
          </CardHeader>
          <div className="overflow-x-auto border-t border-border">
            {unlinkedLoanTxs.length === 0 ? (
              <div className="p-10 text-center text-sm text-muted-foreground">
                Every loan-classified bank transaction is cleanly linked to a loan record.
              </div>
            ) : (
              <table className="w-full text-left text-xs">
                <thead className="border-b border-border bg-secondary/40 text-muted-foreground">
                  <tr>
                    <th className="px-4 py-3 font-medium">Date</th>
                    <th className="px-4 py-3 font-medium">Beneficiary &amp; Narration</th>
                    <th className="px-4 py-3 font-medium">Classification</th>
                    <th className="px-4 py-3 text-right font-medium">Amount</th>
                    <th className="px-4 py-3 text-right font-medium">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {unlinkedLoanTxs.map((tx) => {
                    const cls = getEffectiveClassification(tx);
                    const isDisbursement = cls === 'money_lent';
                    return (
                      <tr key={tx.id} className="hover:bg-secondary/25">
                        <td className="whitespace-nowrap px-4 py-3 font-mono tabular-nums text-foreground">
                          {formatDateDisplay(tx.date)}
                        </td>
                        <td className="max-w-sm px-4 py-3">
                          <div className="font-medium text-foreground">{tx.beneficiary}</div>
                          <div className="truncate font-mono text-[11px] text-muted-foreground">
                            {tx.originalNarration}
                          </div>
                        </td>
                        <td className="whitespace-nowrap px-4 py-3 text-muted-foreground">
                          {cls === 'money_lent'
                            ? 'Money Lent'
                            : cls === 'loan_interest_received'
                              ? 'Loan Interest Received'
                              : 'Loan Principal Recovered'}
                        </td>
                        <td className="whitespace-nowrap px-4 py-3 text-right font-mono font-semibold tabular-nums text-foreground">
                          {tx.debit > 0 ? formatINR(tx.debit) : `+${formatINR(tx.credit)}`}
                        </td>
                        <td className="whitespace-nowrap px-4 py-3 text-right">
                          {isDisbursement ? (
                            <Button
                              size="sm"
                              className="h-7 px-2.5 text-xs whitespace-nowrap"
                              onClick={() => openCreateLoanModal(tx)}
                            >
                              Create Loan from Tx
                            </Button>
                          ) : (
                            <Button
                              variant="outline"
                              size="sm"
                              className="h-7 px-2.5 text-xs whitespace-nowrap"
                              disabled={enrichedLoans.length === 0}
                              onClick={() =>
                                openRepaymentModal(enrichedLoans[0]?.loan.id || '', tx)
                              }
                            >
                              Link Repayment
                            </Button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        </Card>
      )}

      {/* CREATE / EDIT LOAN MODAL */}
      <Dialog open={loanModalOpen} onOpenChange={setLoanModalOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{editingLoan ? 'Edit Loan Record' : 'Record New Loan Lent'}</DialogTitle>
            <DialogDescription>
              Link an existing bank debit transaction or log a loan manually. Linked disbursements are automatically classified as Money Lent (Loan Receivable), never as expenses.
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleSaveLoan} className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="loan-disb-tx">Link Bank Debit Transaction (Optional)</Label>
              <SelectNative
                id="loan-disb-tx"
                value={formDisbursementTxId}
                onChange={(e) => handleSelectDisbursementTx(e.target.value)}
                className="text-xs"
              >
                <option value="">— Standalone / Manual Loan (No linked bank debit) —</option>
                {eligibleDebitTxs.map((tx) => (
                  <option key={tx.id} value={tx.id}>
                    {formatDateDisplay(tx.date)} · {tx.beneficiary} · {formatINR(tx.debit)} ({tx.bankName})
                  </option>
                ))}
              </SelectNative>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="loan-entity">Tracked Person (Optional)</Label>
                <SelectNative
                  id="loan-entity"
                  value={formEntityId}
                  onChange={(e) => {
                    const id = e.target.value;
                    setFormEntityId(id);
                    const ent = entityMap.get(id);
                    if (ent) setFormBorrowerName(ent.name);
                  }}
                  className="text-xs"
                >
                  <option value="">Select existing person...</option>
                  {entities
                    .filter((ent) => ent.entityType === 'person')
                    .map((ent) => (
                      <option key={ent.id} value={ent.id}>
                        {ent.name}
                      </option>
                    ))}
                </SelectNative>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="loan-borrower">Borrower Name *</Label>
                <Input
                  id="loan-borrower"
                  value={formBorrowerName}
                  onChange={(e) => setFormBorrowerName(e.target.value)}
                  placeholder="e.g. Rahul Sharma"
                  required
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="loan-principal">Principal Amount Lent (₹) *</Label>
                <Input
                  id="loan-principal"
                  type="number"
                  step="0.01"
                  min="0.01"
                  value={formPrincipal}
                  onChange={(e) => setFormPrincipal(e.target.value)}
                  placeholder="50000"
                  className="font-mono"
                  required
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="loan-date">Date Lent *</Label>
                <Input
                  id="loan-date"
                  type="date"
                  value={formDateLent}
                  onChange={(e) => setFormDateLent(e.target.value)}
                  required
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="loan-account">Source Bank Account</Label>
                <SelectNative
                  id="loan-account"
                  value={formSourceAccountId}
                  onChange={(e) => setFormSourceAccountId(e.target.value)}
                  className="text-xs"
                >
                  <option value="">Not specified</option>
                  {accounts.map((acc) => (
                    <option key={acc.id} value={acc.id}>
                      {acc.customName} ({acc.bankName})
                    </option>
                  ))}
                </SelectNative>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="loan-rate">Interest Rate % p.a. (Optional)</Label>
                <Input
                  id="loan-rate"
                  type="number"
                  step="0.1"
                  min="0"
                  value={formInterestRate}
                  onChange={(e) => setFormInterestRate(e.target.value)}
                  placeholder="e.g. 12"
                  className="font-mono"
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="loan-ref">Reference / UTR (Optional)</Label>
              <Input
                id="loan-ref"
                value={formReferenceNo}
                onChange={(e) => setFormReferenceNo(e.target.value)}
                placeholder="IMPS / NEFT / UPI reference"
                className="font-mono text-xs"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="loan-notes">Notes</Label>
              <Textarea
                id="loan-notes"
                value={formNotes}
                onChange={(e) => setFormNotes(e.target.value)}
                placeholder="Repayment terms, expected date, or memo..."
              />
            </div>

            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setLoanModalOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={busy}>
                {editingLoan ? 'Save Loan Changes' : 'Save Loan Record'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* RECORD / LINK REPAYMENT MODAL */}
      <Dialog open={repayModalOpen} onOpenChange={setRepayModalOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Record Loan Repayment</DialogTitle>
            <DialogDescription>
              Split partial or full repayments between Principal Recovered (reduces receivable) and Interest Received (counts as Actual Income).
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleSaveRepayment} className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="repay-loan">Loan *</Label>
              <SelectNative
                id="repay-loan"
                value={repayLoanId}
                onChange={(e) => setRepayLoanId(e.target.value)}
                className="text-xs"
                required
              >
                {enrichedLoans.map((s) => (
                  <option key={s.loan.id} value={s.loan.id}>
                    {s.loan.borrowerName} · Lent {formatINR(s.principalLent, false)} · Outstanding{' '}
                    {formatINR(s.outstandingPrincipal, false)}
                  </option>
                ))}
              </SelectNative>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="repay-tx">Link Bank Credit Transaction (Optional)</Label>
              <SelectNative
                id="repay-tx"
                value={repayTxId}
                onChange={(e) => handleSelectRepaymentTx(e.target.value)}
                className="text-xs"
              >
                <option value="">— Standalone / Cash Repayment (No linked bank credit) —</option>
                {eligibleCreditTxs.map((tx) => (
                  <option key={tx.id} value={tx.id}>
                    {formatDateDisplay(tx.date)} · {tx.beneficiary} · +{formatINR(tx.credit)} ({tx.bankName})
                  </option>
                ))}
              </SelectNative>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="repay-principal">Principal Recovered (₹)</Label>
                <Input
                  id="repay-principal"
                  type="number"
                  step="0.01"
                  min="0"
                  value={repayPrincipal}
                  onChange={(e) => setRepayPrincipal(e.target.value)}
                  className="font-mono"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="repay-interest">Interest Received (₹ — Income)</Label>
                <Input
                  id="repay-interest"
                  type="number"
                  step="0.01"
                  min="0"
                  value={repayInterest}
                  onChange={(e) => setRepayInterest(e.target.value)}
                  className="font-mono"
                />
              </div>
            </div>

            {repayLoanSummary && (
              <div className="flex items-center justify-between rounded-md border border-border bg-secondary/30 px-3.5 py-2 text-xs">
                <span className="text-muted-foreground">Remaining Principal After Repayment</span>
                <span className="font-mono font-semibold tabular-nums text-foreground">
                  {formatINR(projectedRemaining)}
                </span>
              </div>
            )}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="repay-date">Repayment Date *</Label>
                <Input
                  id="repay-date"
                  type="date"
                  value={repayDate}
                  onChange={(e) => setRepayDate(e.target.value)}
                  required
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="repay-account">Receiving Bank Account</Label>
                <SelectNative
                  id="repay-account"
                  value={repayAccountId}
                  onChange={(e) => setRepayAccountId(e.target.value)}
                  className="text-xs"
                >
                  <option value="">Not specified</option>
                  {accounts.map((acc) => (
                    <option key={acc.id} value={acc.id}>
                      {acc.customName} ({acc.bankName})
                    </option>
                  ))}
                </SelectNative>
              </div>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="repay-notes">Reference / Notes</Label>
              <Input
                id="repay-notes"
                value={repayNotes}
                onChange={(e) => setRepayNotes(e.target.value)}
                placeholder="e.g. Partial repayment #2 via UPI"
              />
            </div>

            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setRepayModalOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={busy}>
                Save Repayment
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* DELETE LOAN CONFIRMATION */}
      <Dialog open={Boolean(deleteTarget)} onOpenChange={(o) => !o && setDeleteTarget(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete Loan Record?</DialogTitle>
            <DialogDescription>
              This removes the loan tracking record for{' '}
              <strong>{deleteTarget?.loan.borrowerName}</strong> and unlinks its repayments. Original bank transactions in your ledger are never deleted.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeleteTarget(null)}>
              Cancel
            </Button>
            <Button variant="destructive" onClick={handleConfirmDeleteLoan} disabled={busy}>
              Delete Loan Record
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
