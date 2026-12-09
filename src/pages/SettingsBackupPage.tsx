import React, { useRef, useState } from 'react';
import {
  Database,
  Download,
  FileSpreadsheet,
  RotateCcw,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  Upload,
} from 'lucide-react';
import { toast } from 'sonner';
import {
  clearDemoDataOnly,
  resetAllData,
  restoreFullBackup,
} from '../db/database';
import { loadDemoDataset } from '../db/demoData';
import type {
  AmountSegmentationConfig,
  BankAccount,
  BankLensBackup,
  CategorizationRule,
  Category,
  ContactGroup,
  Entity,
  ImportBatch,
  LoanRecord,
  Transaction,
} from '../types/finance';
import {
  exportFullBackupJson,
  exportTransactionsToCsv,
  exportTransactionsToExcel,
} from '../lib/export/exporters';
import { formatDateDisplay } from '../lib/utils';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Button } from '../components/ui/button';
import { PWAInstallButton } from '../components/PWAControls';
import { AmountRangeManager } from '../components/AmountRangeManager';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../components/ui/dialog';

interface SettingsBackupPageProps {
  accounts: BankAccount[];
  transactions: Transaction[];
  categories: Category[];
  rules: CategorizationRule[];
  entities: Entity[];
  contactGroups?: ContactGroup[];
  loans?: LoanRecord[];
  importBatches: ImportBatch[];
  isDemoMode: boolean;
  amountConfig: AmountSegmentationConfig;
  onSaveAmountConfig: (nextConfig: AmountSegmentationConfig) => void;
}

export function SettingsBackupPage({
  accounts,
  transactions,
  categories,
  rules,
  entities,
  contactGroups = [],
  loans = [],
  importBatches,
  isDemoMode,
  amountConfig,
  onSaveAmountConfig,
}: SettingsBackupPageProps) {
  const restoreInputRef = useRef<HTMLInputElement>(null);
  const [confirmWipeOpen, setConfirmWipeOpen] = useState(false);
  const [confirmLoadDemoOpen, setConfirmLoadDemoOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  const handleExportBackup = async () => {
    try {
      await exportFullBackupJson();
      toast.success('Full finTrack JSON backup downloaded.');
    } catch {
      toast.error('Failed to export backup.');
    }
  };

  const handleRestoreFile = async (file: File) => {
    setBusy(true);
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as BankLensBackup;
      await restoreFullBackup(parsed);
      toast.success('Backup restored cleanly into local IndexedDB.');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Invalid backup JSON file.');
    } finally {
      setBusy(false);
      if (restoreInputRef.current) restoreInputRef.current.value = '';
    }
  };

  const handleClearDemo = async () => {
    setBusy(true);
    try {
      await clearDemoDataOnly();
      toast.success('Demo data cleared. Ready for your real bank statements.');
    } finally {
      setBusy(false);
    }
  };

  const handleReloadDemo = async () => {
    setBusy(true);
    try {
      await resetAllData();
      await loadDemoDataset();
      toast.success('Demo dataset loaded cleanly.');
      setConfirmLoadDemoOpen(false);
    } finally {
      setBusy(false);
    }
  };

  const handleCompleteWipe = async () => {
    setBusy(true);
    try {
      await resetAllData();
      toast.success('All local financial records erased. Default categories preserved.');
      setConfirmWipeOpen(false);
    } finally {
      setBusy(false);
    }
  };

  const accountMap = new Map(accounts.map((a) => [a.id, a]));

  return (
    <div className="space-y-6">
      {/* Privacy & Storage Overview */}
      <Card>
        <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div>
            <div className="flex items-center gap-2">
              <ShieldCheck className="h-5 w-5 text-primary" />
              <CardTitle>Local-First IndexedDB &amp; Offline Cache</CardTitle>
            </div>
            <CardDescription className="mt-1">
              All statements, transactions, rules, and profiles reside exclusively inside your browser&apos;s IndexedDB (Dexie.js), with app assets cached locally via Service Worker for full offline use.
            </CardDescription>
          </div>
          <PWAInstallButton />
        </CardHeader>
        <CardContent>
          <div className="grid grid-cols-2 divide-y divide-border rounded-md border border-border bg-secondary/20 sm:grid-cols-4 lg:grid-cols-8 lg:divide-x lg:divide-y-0">
            {[
              { label: 'Accounts', val: accounts.length },
              { label: 'Transactions', val: transactions.length },
              { label: 'Loans', val: loans.length },
              { label: 'Categories', val: categories.length },
              { label: 'Rules', val: rules.length },
              { label: 'Beneficiaries', val: entities.length },
              { label: 'Groups', val: contactGroups.length },
              { label: 'Imports', val: importBatches.length },
            ].map((stat) => (
              <div key={stat.label} className="p-3.5 text-center">
                <div className="font-mono text-lg font-semibold tabular-nums text-foreground">
                  {stat.val.toLocaleString('en-IN')}
                </div>
                <div className="mt-0.5 text-[11px] text-muted-foreground">{stat.label}</div>
              </div>
            ))}
          </div>
        </CardContent>
      </Card>

      {/* Configurable Amount-Based Transaction Segmentation Ranges */}
      <Card>
        <CardHeader>
          <div className="flex items-center gap-2">
            <SlidersHorizontal className="h-4 w-4 text-primary" />
            <CardTitle>Custom Transaction Amount Ranges</CardTitle>
          </div>
          <CardDescription>
            Configure unlimited amount ranges for automatic transaction size segmentation across All Transactions and Amount Analytics. Saved permanently in local storage and included in JSON backups.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <AmountRangeManager config={amountConfig} onSave={onSaveAmountConfig} />
        </CardContent>
      </Card>

      {/* Backup & Export Grid */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Full Application Backup &amp; Restore</CardTitle>
            <CardDescription>
              Export or restore your entire finTrack workspace (accounts, transactions, classifications, loans, repayments, rules, categories, beneficiary aliases, family groups, and merge history) as a portable JSON file.
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-wrap items-center gap-3">
            <Button onClick={handleExportBackup} disabled={busy}>
              <Download className="h-4 w-4" />
              Export Full Backup (.json)
            </Button>

            <input
              ref={restoreInputRef}
              type="file"
              accept=".json"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) handleRestoreFile(f);
              }}
            />
            <Button
              variant="outline"
              onClick={() => restoreInputRef.current?.click()}
              disabled={busy}
            >
              <Upload className="h-4 w-4" />
              Restore Backup (.json)
            </Button>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Export Transactions Ledger</CardTitle>
            <CardDescription>
              Download all stored transactions with categories, UPI IDs, original narrations, and notes for spreadsheet analysis or tax filing.
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-wrap items-center gap-3">
            <Button
              variant="outline"
              onClick={() =>
                exportTransactionsToCsv(transactions, accounts, categories, entities)
              }
              disabled={transactions.length === 0}
            >
              <Download className="h-4 w-4" />
              Export All as CSV
            </Button>
            <Button
              variant="outline"
              onClick={() =>
                exportTransactionsToExcel(transactions, accounts, categories, entities)
              }
              disabled={transactions.length === 0}
            >
              <FileSpreadsheet className="h-4 w-4" />
              Export All as Excel (.xlsx)
            </Button>
          </CardContent>
        </Card>
      </div>

      {/* Import History */}
      <Card>
        <CardHeader>
          <CardTitle>Statement Import History</CardTitle>
          <CardDescription>Log of real bank statement files imported into this browser</CardDescription>
        </CardHeader>
        <CardContent>
          {importBatches.length === 0 ? (
            <div className="py-8 text-center text-sm text-muted-foreground">
              No statements imported yet.
            </div>
          ) : (
            <div className="overflow-x-auto rounded-md border border-border">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-border bg-secondary/50 text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2.5 font-medium">File Name</th>
                    <th className="px-3 py-2.5 font-medium">Format</th>
                    <th className="px-3 py-2.5 font-medium">Account</th>
                    <th className="px-3 py-2.5 text-right font-medium">Imported</th>
                    <th className="px-3 py-2.5 text-right font-medium">Duplicates Skipped</th>
                    <th className="px-3 py-2.5 text-right font-medium">Date</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {importBatches
                    .slice()
                    .sort((a, b) => b.importedAt.localeCompare(a.importedAt))
                    .map((b) => (
                      <tr key={b.id}>
                        <td className="px-3 py-2.5 font-medium text-foreground">{b.fileName}</td>
                        <td className="px-3 py-2.5 uppercase text-muted-foreground">{b.fileType}</td>
                        <td className="px-3 py-2.5 text-foreground">
                          {accountMap.get(b.accountId)?.customName || b.bankPreset}
                        </td>
                        <td className="px-3 py-2.5 text-right font-mono tabular-nums text-emerald-600 dark:text-emerald-400">
                          {b.importedRows}
                        </td>
                        <td className="px-3 py-2.5 text-right font-mono tabular-nums text-muted-foreground">
                          {b.duplicateRows}
                        </td>
                        <td className="px-3 py-2.5 text-right font-mono tabular-nums text-muted-foreground">
                          {formatDateDisplay(b.importedAt.slice(0, 10))}
                        </td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Workspace Mode & Danger Zone */}
      <Card>
        <CardHeader>
          <div className="flex items-center gap-2">
            <Database className="h-4 w-4 text-muted-foreground" />
            <CardTitle>Workspace Data Controls</CardTitle>
          </div>
          <CardDescription>
            Current mode: <strong>{isDemoMode ? 'Sample Demo Dataset' : 'Personal Live Workspace'}</strong>. Demo data is never mixed with imported statements.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-wrap items-center gap-3">
          {isDemoMode ? (
            <Button variant="outline" onClick={handleClearDemo} disabled={busy}>
              <RotateCcw className="h-4 w-4" />
              Clear Demo Data &amp; Start Empty
            </Button>
          ) : (
            <Button
              variant="outline"
              onClick={() => setConfirmLoadDemoOpen(true)}
              disabled={busy}
            >
              <RotateCcw className="h-4 w-4" />
              Switch to Demo Dataset
            </Button>
          )}

          <Button
            variant="destructive"
            onClick={() => setConfirmWipeOpen(true)}
            disabled={busy}
          >
            <Trash2 className="h-4 w-4" />
            Erase All Local Data
          </Button>
        </CardContent>
      </Card>

      {/* Confirm Load Demo */}
      <Dialog open={confirmLoadDemoOpen} onOpenChange={setConfirmLoadDemoOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Replace current workspace with Demo Data?</DialogTitle>
            <DialogDescription>
              To guarantee demo data is never mixed with real statements, switching to Demo Mode will replace your current local records. Export a JSON backup first if you want to keep your imported data.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmLoadDemoOpen(false)}>
              Cancel
            </Button>
            <Button onClick={handleReloadDemo} disabled={busy}>
              Load Demo Dataset
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Confirm Wipe All */}
      <Dialog open={confirmWipeOpen} onOpenChange={setConfirmWipeOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Erase all finTrack data on this device?</DialogTitle>
            <DialogDescription>
              This permanently clears all accounts, transactions, rules, people aliases, and transfer records from your browser&apos;s IndexedDB. Default categories will remain available.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmWipeOpen(false)}>
              Cancel
            </Button>
            <Button variant="destructive" onClick={handleCompleteWipe} disabled={busy}>
              Yes, Erase Everything
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
