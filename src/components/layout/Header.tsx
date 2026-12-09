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

const SECTION_BREADCRUMBS: Record<NavPage, { section: string; sub?: string }> = {
  dashboard: { section: 'Overview' },
  accounts: { section: 'Bank Accounts' },
  transfers: { section: 'Bank Accounts', sub: 'Internal Transfers' },
  transactions: { section: 'Transactions' },
  categories: { section: 'Transactions', sub: 'Categories & Rules' },
  import: { section: 'Import Statements' },
  people: { section: 'People & Lending', sub: 'People & Merchants' },
  loans: { section: 'People & Lending', sub: 'Lending & Receivables' },
  loans_emis: { section: 'Loans & EMIs' },
  investments: { section: 'Investments' },
  money_flow: { section: 'Money Flow' },
  analytics: { section: 'Analytics' },
  settings: { section: 'Settings' },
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
  const crumb = SECTION_BREADCRUMBS[activePage];

  return (
    <header className="sticky top-0 z-30 flex h-15 items-center justify-between gap-4 border-b border-border bg-card/95 px-4 backdrop-blur-xs sm:px-6">
      {/* Left Zone: Clean Section Breadcrumb */}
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
          <h1 className="truncate font-display text-base font-semibold tracking-tight text-foreground">
            {crumb.section}
          </h1>
          {crumb.sub && (
            <>
              <span className="hidden text-muted-foreground/50 sm:inline">/</span>
              <span className="hidden truncate text-sm text-muted-foreground sm:inline">
                {crumb.sub}
              </span>
            </>
          )}
        </div>
      </div>

      {/* Right Zone: Account Scope + Theme + Primary Import Action */}
      <div className="flex shrink-0 items-center gap-2.5">
        <div className="hidden sm:block">
          <SelectNative
            aria-label="Filter workspace by bank account"
            value={selectedAccountId}
            onChange={(e) => onSelectAccount(e.target.value)}
            className="h-9 w-52 text-xs font-medium"
          >
            <option value="all">All Accounts ({accounts.length})</option>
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
          <Button size="sm" onClick={onOpenImport} className="h-9 px-3.5 whitespace-nowrap">
            <FileUp className="h-4 w-4" />
            <span className="hidden sm:inline">Import Statements</span>
            <span className="sm:hidden">Import</span>
          </Button>
        )}
      </div>
    </header>
  );
}
