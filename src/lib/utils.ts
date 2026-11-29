import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';
import type { DateRangePreset } from '../types/finance';

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function generateId(prefix = 'id'): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

const inrFormatter = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

const inrWholeFormatter = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  minimumFractionDigits: 0,
  maximumFractionDigits: 0,
});

export function formatINR(amount: number, showDecimals = true): string {
  const safe = Number.isFinite(amount) ? amount : 0;
  return showDecimals ? inrFormatter.format(safe) : inrWholeFormatter.format(safe);
}

export function formatCompactINR(amount: number): string {
  const safe = Number.isFinite(amount) ? amount : 0;
  const abs = Math.abs(safe);
  const sign = safe < 0 ? '-' : '';
  if (abs >= 10000000) {
    return `${sign}₹${(abs / 10000000).toFixed(2)}Cr`;
  }
  if (abs >= 100000) {
    return `${sign}₹${(abs / 100000).toFixed(2)}L`;
  }
  if (abs >= 1000) {
    return `${sign}₹${(abs / 1000).toFixed(1)}K`;
  }
  return `${sign}₹${abs.toFixed(0)}`;
}

export function formatDateDisplay(isoDate: string): string {
  if (!isoDate) return '—';
  const parts = isoDate.split('-');
  if (parts.length !== 3) return isoDate;
  const year = Number(parts[0]);
  const month = Number(parts[1]) - 1;
  const day = Number(parts[2]);
  const d = new Date(year, month, day);
  if (Number.isNaN(d.getTime())) return isoDate;
  return d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
}

export function formatMonthLabel(yearMonth: string): string {
  const [y, m] = yearMonth.split('-');
  const d = new Date(Number(y), Number(m) - 1, 1);
  if (Number.isNaN(d.getTime())) return yearMonth;
  return d.toLocaleDateString('en-IN', { month: 'short', year: '2-digit' });
}

export function toIsoDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function getDateRangeFromPreset(
  preset: DateRangePreset,
  customFrom?: string,
  customTo?: string,
  referenceDate?: Date
): { from: string; to: string } {
  const now = referenceDate ? new Date(referenceDate) : new Date();
  const todayIso = toIsoDate(now);

  switch (preset) {
    case 'this_month': {
      const start = new Date(now.getFullYear(), now.getMonth(), 1);
      return { from: toIsoDate(start), to: todayIso };
    }
    case 'last_month': {
      const start = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      const end = new Date(now.getFullYear(), now.getMonth(), 0);
      return { from: toIsoDate(start), to: toIsoDate(end) };
    }
    case '3_months': {
      const start = new Date(now.getFullYear(), now.getMonth() - 2, 1);
      return { from: toIsoDate(start), to: todayIso };
    }
    case '6_months': {
      const start = new Date(now.getFullYear(), now.getMonth() - 5, 1);
      return { from: toIsoDate(start), to: todayIso };
    }
    case 'this_year': {
      const start = new Date(now.getFullYear(), 0, 1);
      return { from: toIsoDate(start), to: todayIso };
    }
    case 'all_time': {
      return { from: '2000-01-01', to: '2099-12-31' };
    }
    case 'custom': {
      const resolvedFrom = customFrom || '2000-01-01';
      const resolvedTo = customTo || todayIso;
      return resolvedFrom <= resolvedTo
        ? { from: resolvedFrom, to: resolvedTo }
        : { from: resolvedTo, to: resolvedFrom };
    }
  }
}

export function isReviewQueueTx(tx: {
  isInternalTransfer?: boolean;
  categoryConfidence?: string;
}): boolean {
  return !tx.isInternalTransfer && tx.categoryConfidence === 'review';
}

export function isUncategorizedTx(tx: {
  isInternalTransfer?: boolean;
  categoryId?: string;
  categoryConfidence?: string;
}): boolean {
  if (tx.isInternalTransfer) return false;
  if (tx.categoryConfidence === 'review') return false;
  return !tx.categoryId || tx.categoryConfidence === 'uncategorized';
}

export function daysBetweenIso(dateA: string, dateB: string): number {
  const a = new Date(`${dateA}T00:00:00Z`).getTime();
  const b = new Date(`${dateB}T00:00:00Z`).getTime();
  if (Number.isNaN(a) || Number.isNaN(b)) return 999;
  return Math.round(Math.abs(a - b) / (1000 * 60 * 60 * 24));
}

export function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
