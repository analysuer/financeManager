import React, { useMemo, useState } from 'react';
import { Building2, Edit3, Plus, Trash2, ArrowUpRight, Layers } from 'lucide-react';
import { toast } from 'sonner';
import { clearDemoDataOnly, db, hasDemoRecords } from '../db/database';
import type { AccountType, BankAccount, BankCode, Transaction } from '../types/finance';
import { computeFinancialLedgerMetrics } from '../lib/engine/accountingEngine';
import { formatDateDisplay, formatINR, generateId } from '../lib/utils';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Button } from '../components/ui/button';
import { Input, Label, SelectNative } from '../components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../components/ui/dialog';

interface AccountsPageProps {
  accounts: BankAccount[];
  transactions: Transaction[];
  isDemoMode: boolean;
  onViewAccountTransactions: (accountId: string) => void;
}

const INDIAN_BANKS: Array<{ code: BankCode; name: string; color: string }> = [
  { code: 'HDFC', name: 'HDFC Bank', color: '#004c8f' },
  { code: 'SBI', name: 'State Bank of India', color: '#2563eb' },
  { code: 'ICICI', name: 'ICICI Bank', color: '#ea580c' },
  { code: 'AXIS', name: 'Axis Bank', color: '#9f1239' },
  { code: 'KOTAK', name: 'Kotak Mahindra Bank', color: '#dc2626' },
  { code: 'PNB', name: 'Punjab National Bank', color: '#b45309' },
  { code: 'SLICE', name: 'Slice Small Finance Bank', color: '#7c3aed' },
  { code: 'BOI', name: 'Bank of India (BOI)', color: '#0284c7' },
  { code: 'GENERIC', name: 'Other Bank', color: '#059669' },
];

export function AccountsPage({
  accounts,
  transactions,
  isDemoMode,
  onViewAccountTransactions,
}: AccountsPageProps) {
  const [modalOpen, setModalOpen] = useState(false);
  const [editingAccount, setEditingAccount] = useState<BankAccount | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<BankAccount | null>(null);

  const [bankCode, setBankCode] = useState<BankCode>('HDFC');
  const [bankName, setBankName] = useState('HDFC Bank');
  const [customName, setCustomName] = useState('');
  const [accountNumberMasked, setAccountNumberMasked] = useState('');
  const [accountType, setAccountType] = useState<AccountType>('savings');
  const [openingBalance, setOpeningBalance] = useState('0');
  const [color, setColor] = useState('#004c8f');

  const accountStats = useMemo(() => {
    const ledger = computeFinancialLedgerMetrics({ accounts, transactions });
    const balanceMap = new Map(ledger.accountBalances.map((b) => [b.accountId, b]));
    const lastDateMap = new Map<string, string>();
    for (const tx of transactions) {
      const cur = lastDateMap.get(tx.accountId) || '';
      if (tx.date > cur) lastDateMap.set(tx.accountId, tx.date);
    }
    return { balanceMap, lastDateMap };
  }, [accounts, transactions]);

  const openAddModal = () => {
    setEditingAccount(null);
    setBankCode('HDFC');
    setBankName('HDFC Bank');
    setCustomName('');
    setAccountNumberMasked('');
    setAccountType('savings');
    setOpeningBalance('0');
    setColor('#004c8f');
    setModalOpen(true);
  };

  const openEditModal = (acc: BankAccount) => {
    setEditingAccount(acc);
    setBankCode(acc.bankCode);
    setBankName(acc.bankName);
    setCustomName(acc.customName);
    setAccountNumberMasked(acc.accountNumberMasked);
    setAccountType(acc.accountType);
    setOpeningBalance(String(acc.openingBalance || 0));
    setColor(acc.color || '#004c8f');
    setModalOpen(true);
  };

  const handleBankPresetChange = (code: BankCode) => {
    setBankCode(code);
    const preset = INDIAN_BANKS.find((b) => b.code === code);
    if (preset) {
      if (code !== 'GENERIC') setBankName(preset.name);
      else setBankName('');
      setColor(preset.color);
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!bankName.trim() || !customName.trim()) {
      toast.error('Please enter both Bank Name and Account Name.');
      return;
    }

    const cleanMasked = accountNumberMasked.trim()
      ? accountNumberMasked.trim().toUpperCase()
      : `XXXX${Math.floor(1000 + Math.random() * 9000)}`;

    const payload: BankAccount = {
      id: editingAccount ? editingAccount.id : generateId('acc'),
      bankCode,
      bankName: bankName.trim(),
      customName: customName.trim(),
      accountNumberMasked: cleanMasked,
      accountType,
      openingBalance: Number(openingBalance) || 0,
      color,
      isDemo: editingAccount ? editingAccount.isDemo : false,
      createdAt: editingAccount ? editingAccount.createdAt : new Date().toISOString(),
    };

    try {
      let clearedDemo = false;
      if (!editingAccount && (isDemoMode || (await hasDemoRecords()))) {
        await clearDemoDataOnly();
        clearedDemo = true;
      }
      await db.transaction('rw', [db.accounts, db.transactions], async () => {
        await db.accounts.put(payload);
        // If bankName changed on edit, update bankName on existing transactions for consistency
        if (editingAccount && editingAccount.bankName !== payload.bankName) {
          await db.transactions
            .where('accountId')
            .equals(payload.id)
            .modify({ bankName: payload.bankName });
        }
      });
      toast.success(
        editingAccount
          ? 'Account updated.'
          : clearedDemo
            ? 'Sample demo data cleared and your bank account was added.'
            : 'Bank account added.'
      );
      setModalOpen(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save account.');
    }
  };

  const handleDeleteAccount = async () => {
    if (!deleteTarget) return;
    try {
      await db.transaction('rw', [db.accounts, db.transactions, db.transferSuggestions], async () => {
        const txIds = await db.transactions
          .where('accountId')
          .equals(deleteTarget.id)
          .primaryKeys();
        const txSet = new Set(txIds);
        await db.transactions.bulkDelete(txIds);
        const staleXfers = await db.transferSuggestions
          .filter((s) => txSet.has(s.debitTxId) || txSet.has(s.creditTxId))
          .primaryKeys();
        await db.transferSuggestions.bulkDelete(staleXfers);
        await db.accounts.delete(deleteTarget.id);
      });
      toast.success(`Deleted ${deleteTarget.customName} and its associated transactions.`);
      setDeleteTarget(null);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to delete account.');
    }
  };

  return (
    <div className="space-y-6">
      {/* Header Row */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="font-display text-lg font-semibold text-foreground">
            Connected Bank Accounts ({accounts.length})
          </h2>
          <p className="text-sm text-muted-foreground">
            Organize multiple bank accounts and view combined or individual transaction ledgers.
          </p>
        </div>
        <div className="flex items-center gap-2.5">
          <Button variant="outline" onClick={() => onViewAccountTransactions('all')}>
            <Layers className="h-4 w-4" />
            View All Combined
          </Button>
          <Button onClick={openAddModal}>
            <Plus className="h-4 w-4" />
            Add Account
          </Button>
        </div>
      </div>

      {/* Empty State */}
      {accounts.length === 0 ? (
        <Card>
          <CardContent className="flex flex-col items-center py-14 text-center">
            <Building2 className="h-10 w-10 text-muted-foreground" />
            <h3 className="mt-3 font-display text-base font-semibold text-foreground">
              No bank accounts added yet
            </h3>
            <p className="mt-1 max-w-sm text-sm text-muted-foreground">
              Add your HDFC, SBI, ICICI, Axis, Kotak, PNB, or other accounts before importing statements.
            </p>
            <Button className="mt-5" onClick={openAddModal}>
              <Plus className="h-4 w-4" />
              Add First Account
            </Button>
          </CardContent>
        </Card>
      ) : (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
          {accounts.map((acc) => {
            const bal = accountStats.balanceMap.get(acc.id);
            const lastDate = accountStats.lastDateMap.get(acc.id) || '';
            const closingBalance = bal ? bal.closingBalance : acc.openingBalance;
            const actualIncome = bal?.actualIncome || 0;
            const actualExpenses = bal?.actualExpenses || 0;
            const txCount = bal?.transactionCount || 0;

            return (
              <Card key={acc.id} className="flex flex-col justify-between">
                <CardHeader className="pb-3">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 text-xs text-muted-foreground">
                        <span
                          className="h-2.5 w-2.5 shrink-0 rounded-xs"
                          style={{ backgroundColor: acc.color }}
                        />
                        <span className="truncate">{acc.bankName}</span>
                        <span>·</span>
                        <span className="capitalize">{acc.accountType}</span>
                      </div>
                      <CardTitle className="mt-1 truncate text-base">{acc.customName}</CardTitle>
                      <CardDescription className="mt-0.5 font-mono text-xs">
                        {acc.accountNumberMasked}
                        {acc.isDemo ? ' · Demo Account' : ''}
                      </CardDescription>
                    </div>

                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-8 w-8"
                        onClick={() => openEditModal(acc)}
                        title="Edit account"
                        aria-label={`Edit ${acc.customName}`}
                      >
                        <Edit3 className="h-3.5 w-3.5" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-8 w-8 text-muted-foreground hover:text-destructive"
                        onClick={() => setDeleteTarget(acc)}
                        title="Delete account"
                        aria-label={`Delete ${acc.customName}`}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  </div>
                </CardHeader>

                <CardContent className="space-y-4">
                  <div className="grid grid-cols-2 gap-3 border-t border-border pt-3 text-xs">
                    <div>
                      <div className="text-muted-foreground">Closing Bank Balance</div>
                      <div className="mt-0.5 font-mono text-sm font-semibold tabular-nums text-foreground">
                        {formatINR(closingBalance, false)}
                      </div>
                      <div className="text-[10px] text-muted-foreground">
                        Opening: {formatINR(acc.openingBalance || 0, false)} (capital)
                      </div>
                    </div>
                    <div>
                      <div className="text-muted-foreground">Transactions</div>
                      <div className="mt-0.5 font-mono text-sm font-semibold tabular-nums text-foreground">
                        {txCount.toLocaleString('en-IN')}
                      </div>
                      {bal && (bal.internalTransfersOut > 0 || bal.internalTransfersIn > 0) && (
                        <div className="text-[10px] text-muted-foreground">
                          Xfers: {formatINR(Math.max(bal.internalTransfersOut, bal.internalTransfersIn), false)}
                        </div>
                      )}
                    </div>
                    <div>
                      <div className="text-muted-foreground">Actual Income</div>
                      <div className="mt-0.5 font-mono text-sm font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
                        {formatINR(actualIncome, false)}
                      </div>
                    </div>
                    <div>
                      <div className="text-muted-foreground">Actual Expenses</div>
                      <div className="mt-0.5 font-mono text-sm font-semibold tabular-nums text-foreground">
                        {formatINR(actualExpenses, false)}
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center justify-between border-t border-border pt-3 text-xs">
                    <span className="text-muted-foreground">
                      {lastDate ? `Latest: ${formatDateDisplay(lastDate)}` : 'No statements yet'}
                    </span>
                    <button
                      type="button"
                      onClick={() => onViewAccountTransactions(acc.id)}
                      className="inline-flex items-center gap-1 font-medium text-primary hover:underline cursor-pointer"
                    >
                      View Transactions
                      <ArrowUpRight className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      {/* Add / Edit Account Modal */}
      <Dialog open={modalOpen} onOpenChange={setModalOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{editingAccount ? 'Edit Bank Account' : 'Add Bank Account'}</DialogTitle>
            <DialogDescription>
              {!editingAccount && isDemoMode
                ? 'Adding your own real bank account will automatically clear sample demo data so your records stay completely separate.'
                : 'Assign a custom label so you can distinguish salary, savings, and everyday accounts.'}
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleSave} className="space-y-4">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="bank-preset">Bank</Label>
                <SelectNative
                  id="bank-preset"
                  value={bankCode}
                  onChange={(e) => handleBankPresetChange(e.target.value as BankCode)}
                >
                  {INDIAN_BANKS.map((b) => (
                    <option key={b.code} value={b.code}>
                      {b.name}
                    </option>
                  ))}
                </SelectNative>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="account-type">Account Type</Label>
                <SelectNative
                  id="account-type"
                  value={accountType}
                  onChange={(e) => setAccountType(e.target.value as AccountType)}
                >
                  <option value="savings">Savings Account</option>
                  <option value="current">Current Account</option>
                  <option value="credit">Credit Card / OD</option>
                  <option value="other">Other</option>
                </SelectNative>
              </div>
            </div>

            {bankCode === 'GENERIC' && (
              <div className="space-y-1.5">
                <Label htmlFor="custom-bank-name">Custom Bank Name</Label>
                <Input
                  id="custom-bank-name"
                  value={bankName}
                  onChange={(e) => setBankName(e.target.value)}
                  placeholder="e.g. Federal Bank, IDFC First Bank"
                  required
                />
              </div>
            )}

            <div className="space-y-1.5">
              <Label htmlFor="custom-account-name">Custom Account Name</Label>
              <Input
                id="custom-account-name"
                value={customName}
                onChange={(e) => setCustomName(e.target.value)}
                placeholder="e.g. HDFC Salary, SBI Home Savings"
                required
              />
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="masked-number">Last 4 Digits / Masked No.</Label>
                <Input
                  id="masked-number"
                  value={accountNumberMasked}
                  onChange={(e) => setAccountNumberMasked(e.target.value)}
                  placeholder="e.g. XXXX4821"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="opening-balance">Opening Balance (₹)</Label>
                <Input
                  id="opening-balance"
                  type="number"
                  step="0.01"
                  value={openingBalance}
                  onChange={(e) => setOpeningBalance(e.target.value)}
                />
              </div>
            </div>

            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setModalOpen(false)}>
                Cancel
              </Button>
              <Button type="submit">{editingAccount ? 'Save Changes' : 'Create Account'}</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Delete Confirmation Modal */}
      <Dialog open={Boolean(deleteTarget)} onOpenChange={(o) => !o && setDeleteTarget(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete Bank Account?</DialogTitle>
            <DialogDescription>
              This will permanently remove <strong>{deleteTarget?.customName}</strong> and all{' '}
              <strong>
                {deleteTarget ? accountStats.balanceMap.get(deleteTarget.id)?.transactionCount || 0 : 0}
              </strong>{' '}
              transactions stored under it from local IndexedDB storage.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeleteTarget(null)}>
              Cancel
            </Button>
            <Button variant="destructive" onClick={handleDeleteAccount}>
              Delete Account
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
