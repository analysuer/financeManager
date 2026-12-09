import React from 'react';
import {
  BarChart3,
  Building2,
  GitBranch,
  LayoutDashboard,
  ListOrdered,
  Settings,
  ShieldCheck,
  Users,
  X,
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

interface PrimaryNavSection {
  id: NavPage;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  matches: NavPage[];
}

const PRIMARY_SECTIONS: PrimaryNavSection[] = [
  {
    id: 'dashboard',
    label: 'Overview',
    icon: LayoutDashboard,
    matches: ['dashboard'],
  },
  {
    id: 'accounts',
    label: 'Accounts & Statements',
    icon: Building2,
    matches: ['accounts', 'import', 'transfers'],
  },
  {
    id: 'transactions',
    label: 'Transactions',
    icon: ListOrdered,
    matches: ['transactions', 'categories'],
  },
  {
    id: 'people',
    label: 'People & Merchants',
    icon: Users,
    matches: ['people'],
  },
  {
    id: 'loans',
    label: 'Loans & Money Flow',
    icon: GitBranch,
    matches: ['loans', 'money_flow'],
  },
  {
    id: 'analytics',
    label: 'Analytics',
    icon: BarChart3,
    matches: ['analytics'],
  },
];

export function Sidebar({
  activePage,
  onNavigate,
  counts,
  mobileOpen,
  onCloseMobile,
}: SidebarProps) {
  const getCountForSection = (sectionId: NavPage): number | undefined => {
    if (sectionId === 'accounts' && counts.pendingTransfers > 0) {
      return counts.pendingTransfers;
    }
    if (sectionId === 'transactions') {
      const pending = (counts.classificationReview || 0) || counts.reviewQueue || counts.uncategorized;
      return pending > 0 ? pending : undefined;
    }
    if (sectionId === 'loans' && counts.activeLoans && counts.activeLoans > 0) {
      return counts.activeLoans;
    }
    return undefined;
  };

  const settingsActive = activePage === 'settings';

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

      {/* Six Primary Navigation Sections */}
      <nav className="flex-1 space-y-1 overflow-y-auto px-3 py-5" aria-label="Primary Navigation">
        {PRIMARY_SECTIONS.map((section) => {
          const Icon = section.icon;
          const active = section.matches.includes(activePage);
          const count = getCountForSection(section.id);

          return (
            <button
              key={section.id}
              type="button"
              onClick={() => {
                onNavigate(section.id);
                onCloseMobile();
              }}
              className={cn(
                'flex w-full items-center justify-between rounded-md px-3 py-2.5 text-sm font-medium transition-colors duration-150 cursor-pointer whitespace-nowrap',
                active
                  ? 'bg-accent text-accent-foreground'
                  : 'text-muted-foreground hover:bg-secondary/70 hover:text-foreground'
              )}
            >
              <span className="flex items-center gap-2.5 truncate">
                <Icon
                  className={cn(
                    'h-4 w-4 shrink-0',
                    active ? 'text-primary' : 'text-muted-foreground'
                  )}
                />
                <span className="truncate">{section.label}</span>
              </span>
              {count !== undefined && (
                <span
                  className={cn(
                    'font-mono text-xs tabular-nums',
                    active ? 'font-semibold text-accent-foreground' : 'text-muted-foreground'
                  )}
                >
                  {count}
                </span>
              )}
            </button>
          );
        })}
      </nav>

      {/* Separate Settings & Backup Entry + Quiet Local Privacy Note */}
      <div className="space-y-3 border-t border-border p-3">
        <button
          type="button"
          onClick={() => {
            onNavigate('settings');
            onCloseMobile();
          }}
          className={cn(
            'flex w-full items-center gap-2.5 rounded-md px-3 py-2 text-sm font-medium transition-colors duration-150 cursor-pointer whitespace-nowrap',
            settingsActive
              ? 'bg-accent text-accent-foreground'
              : 'text-muted-foreground hover:bg-secondary/70 hover:text-foreground'
          )}
        >
          <Settings
            className={cn(
              'h-4 w-4 shrink-0',
              settingsActive ? 'text-primary' : 'text-muted-foreground'
            )}
          />
          <span className="truncate">Settings &amp; Backup</span>
        </button>

        <div className="flex items-center gap-2 px-3 pb-1 text-[11px] text-muted-foreground">
          <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-primary" />
          <span>Offline local IndexedDB storage</span>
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
