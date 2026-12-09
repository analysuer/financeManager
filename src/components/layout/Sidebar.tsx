import React from 'react';
import {
  ArrowLeftRight,
  BarChart3,
  Building2,
  Database,
  FileUp,
  GitBranch,
  HandCoins,
  LayoutDashboard,
  ListOrdered,
  Tags,
  Users,
  X,
  ShieldCheck,
} from 'lucide-react';
import type { NavPage } from '../../types/finance';
import { cn } from '../../lib/utils';

interface SidebarProps {
  activePage: NavPage;
  onNavigate: (page: NavPage) => void;
  counts: {
    uncategorized: number;
    reviewQueue: number;
    pendingTransfers: number;
    accounts: number;
    activeLoans?: number;
    classificationReview?: number;
  };
  mobileOpen: boolean;
  onCloseMobile: () => void;
}

const NAV_ITEMS: Array<{
  id: NavPage;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  group: 'overview' | 'manage' | 'insights';
}> = [
  { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard, group: 'overview' },
  { id: 'transactions', label: 'All Transactions', icon: ListOrdered, group: 'overview' },
  { id: 'import', label: 'Import Statements', icon: FileUp, group: 'overview' },
  { id: 'loans', label: 'Loans & Receivables', icon: HandCoins, group: 'manage' },
  { id: 'accounts', label: 'Bank Accounts', icon: Building2, group: 'manage' },
  { id: 'categories', label: 'Categories & Rules', icon: Tags, group: 'manage' },
  { id: 'people', label: 'People & Merchants', icon: Users, group: 'manage' },
  { id: 'transfers', label: 'Internal Transfers', icon: ArrowLeftRight, group: 'manage' },
  { id: 'money_flow', label: 'Money Flow', icon: GitBranch, group: 'insights' },
  { id: 'analytics', label: 'Analytics', icon: BarChart3, group: 'insights' },
  { id: 'settings', label: 'Backup & Settings', icon: Database, group: 'insights' },
];

export function Sidebar({
  activePage,
  onNavigate,
  counts,
  mobileOpen,
  onCloseMobile,
}: SidebarProps) {
  const getCountForItem = (id: NavPage): number | undefined => {
    if (id === 'transactions') {
      const pending = (counts.classificationReview || 0) || counts.uncategorized;
      return pending > 0 ? pending : undefined;
    }
    if (id === 'loans' && counts.activeLoans && counts.activeLoans > 0) return counts.activeLoans;
    if (id === 'categories' && counts.reviewQueue > 0) return counts.reviewQueue;
    if (id === 'transfers' && counts.pendingTransfers > 0) return counts.pendingTransfers;
    return undefined;
  };

  const renderGroup = (title: string, group: 'overview' | 'manage' | 'insights') => {
    const items = NAV_ITEMS.filter((i) => i.group === group);
    return (
      <div className="space-y-1">
        <div className="px-3 pb-1 text-xs font-medium text-muted-foreground">{title}</div>
        {items.map((item) => {
          const Icon = item.icon;
          const active = activePage === item.id;
          const count = getCountForItem(item.id);
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => {
                onNavigate(item.id);
                onCloseMobile();
              }}
              className={cn(
                'flex w-full items-center justify-between rounded-md px-3 py-2 text-sm font-medium transition-colors duration-150 cursor-pointer whitespace-nowrap',
                active
                  ? 'bg-accent text-accent-foreground'
                  : 'text-muted-foreground hover:bg-secondary hover:text-foreground'
              )}
            >
              <span className="flex items-center gap-2.5 truncate">
                <Icon
                  className={cn(
                    'h-4 w-4 shrink-0',
                    active ? 'text-primary' : 'text-muted-foreground'
                  )}
                />
                <span className="truncate">{item.label}</span>
              </span>
              {count !== undefined && (
                <span
                  className={cn(
                    'font-mono text-xs tabular-nums',
                    active ? 'text-accent-foreground font-semibold' : 'text-muted-foreground'
                  )}
                >
                  {count}
                </span>
              )}
            </button>
          );
        })}
      </div>
    );
  };

  const sidebarContent = (
    <div className="flex h-full flex-col border-r border-border bg-card">
      {/* Brand Lockup */}
      <div className="flex h-15 items-center justify-between border-b border-border px-5">
        <button
          type="button"
          onClick={() => {
            onNavigate('dashboard');
            onCloseMobile();
          }}
          className="flex items-center gap-2.5 text-left cursor-pointer"
        >
          <svg
            width="28"
            height="28"
            viewBox="0 0 28 28"
            fill="none"
            xmlns="http://www.w3.org/2000/svg"
            className="shrink-0"
            aria-hidden="true"
          >
            <rect width="28" height="28" rx="6" className="fill-primary" />
            <path
              d="M7 18.5L11.5 13.5L15 16.5L21 9.5"
              stroke="white"
              strokeWidth="2.2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <circle cx="21" cy="9.5" r="1.75" fill="white" />
          </svg>
          <span className="font-display text-lg font-bold tracking-tight text-foreground whitespace-nowrap">
            BankLens
          </span>
        </button>

        <button
          type="button"
          onClick={onCloseMobile}
          className="rounded-md p-1.5 text-muted-foreground hover:bg-secondary lg:hidden cursor-pointer"
          aria-label="Close navigation menu"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Navigation Groups */}
      <nav className="flex-1 space-y-6 overflow-y-auto px-3 py-5" aria-label="Primary Navigation">
        {renderGroup('Workspace', 'overview')}
        {renderGroup('Organization', 'manage')}
        {renderGroup('Intelligence & Data', 'insights')}
      </nav>

      {/* Quiet Local-First Footer */}
      <div className="border-t border-border p-4">
        <div className="flex items-start gap-2.5 text-xs text-muted-foreground">
          <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
          <div className="leading-relaxed">
            <div className="font-medium text-foreground">Offline Local Storage</div>
            <div>Data stays in browser IndexedDB. Zero cloud uploads.</div>
          </div>
        </div>
      </div>
    </div>
  );

  return (
    <>
      {/* Desktop Fixed Sidebar */}
      <aside className="hidden w-64 shrink-0 lg:block">{sidebarContent}</aside>

      {/* Mobile Drawer */}
      {mobileOpen && (
        <div className="fixed inset-0 z-50 flex lg:hidden">
          <div
            className="fixed inset-0 bg-slate-950/50 backdrop-blur-[1px]"
            onClick={onCloseMobile}
            aria-hidden="true"
          />
          <aside className="relative z-10 w-64 max-w-[82vw]">{sidebarContent}</aside>
        </div>
      )}
    </>
  );
}
