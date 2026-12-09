import React from 'react';
import { FileUp, Menu, Moon, Sun } from 'lucide-react';
import type { BankAccount, NavPage } from '../../types/finance';
import { Button } from '../ui/button';
import { SelectNative } from '../ui/input';
import { PWAInstallButton } from '../PWAControls';

interface HeaderProps {
  activePage: NavPage;
  accounts: BankAccount[];
  selectedAccountId: string;
  onSelectAccount: (accountId: string) => void;
  onOpenImport: () => void;
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
  onOpenMobileMenu: () => void;
}

const PAGE_TITLES: Record<NavPage, string> = {
  dashboard: 'Dashboard',
  transactions: 'All Transactions',
  loans: 'Loans & Receivables',
  import: 'Import Statements',
  accounts: 'Bank Accounts',
  categories: 'Categories & Rules',
  people: 'People & Merchants',
  transfers: 'Internal Transfers',
  money_flow: 'Money Flow & Fund Utilization',
  analytics: 'Analytics',
  settings: 'Backup & Settings',
};

export function Header({
  activePage,
  accounts,
  selectedAccountId,
  onSelectAccount,
  onOpenImport,
  theme,
  onToggleTheme,
  onOpenMobileMenu,
}: HeaderProps) {
  return (
    <header className="sticky top-0 z-30 flex h-15 items-center justify-between gap-4 border-b border-border bg-card/95 px-4 backdrop-blur-xs sm:px-6">
      {/* Left Zone: Breadcrumb / Title */}
      <div className="flex min-w-0 items-center gap-3">
        <button
          type="button"
          onClick={onOpenMobileMenu}
          className="rounded-md p-2 text-muted-foreground hover:bg-secondary hover:text-foreground lg:hidden cursor-pointer"
          aria-label="Open navigation menu"
        >
          <Menu className="h-5 w-5" />
        </button>
        <div className="flex min-w-0 items-center gap-2 text-sm">
          <span className="hidden text-muted-foreground sm:inline">BankLens</span>
          <span className="hidden text-muted-foreground/50 sm:inline">/</span>
          <h1 className="truncate font-display text-base font-semibold tracking-tight text-foreground">
            {PAGE_TITLES[activePage]}
          </h1>
        </div>
      </div>

      {/* Right Zone: Account Scope + Theme + Primary Action */}
      <div className="flex shrink-0 items-center gap-2.5">
        <div className="hidden sm:block">
          <SelectNative
            aria-label="Filter workspace by bank account"
            value={selectedAccountId}
            onChange={(e) => onSelectAccount(e.target.value)}
            className="h-9 w-52 text-xs font-medium"
          >
            <option value="all">All Bank Accounts ({accounts.length})</option>
            {accounts.map((acc) => (
              <option key={acc.id} value={acc.id}>
                {acc.customName} ({acc.accountNumberMasked})
              </option>
            ))}
          </SelectNative>
        </div>

        <PWAInstallButton compact />

        <Button
          variant="outline"
          size="icon"
          onClick={onToggleTheme}
          title={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
          aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
        >
          {theme === 'dark' ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
        </Button>

        {activePage !== 'import' && (
          <Button size="sm" onClick={onOpenImport} className="h-9 px-3.5">
            <FileUp className="h-4 w-4" />
            <span className="hidden sm:inline">Import Statement</span>
            <span className="sm:hidden">Import</span>
          </Button>
        )}
      </div>
    </header>
  );
}
