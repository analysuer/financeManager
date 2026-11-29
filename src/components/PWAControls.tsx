import React from 'react';
import { Download, WifiOff } from 'lucide-react';
import { toast } from 'sonner';
import { usePWAInstall } from '../hooks/usePWAInstall';
import { useOnlineStatus } from '../hooks/useOnlineStatus';
import { Button } from './ui/button';

export function PWAInstallButton({ compact = false }: { compact?: boolean }) {
  const { canInstall, promptInstall } = usePWAInstall();

  if (!canInstall) return null;

  const handleInstall = async () => {
    const accepted = await promptInstall();
    if (accepted) {
      toast.success('BankLens installed for direct offline desktop/mobile access.');
    }
  };

  return (
    <Button
      variant="outline"
      size="sm"
      onClick={handleInstall}
      className={compact ? 'h-9 px-2.5' : undefined}
      title="Install BankLens for offline access"
    >
      <Download className="h-3.5 w-3.5" />
      <span className={compact ? 'hidden md:inline' : undefined}>Install App</span>
    </Button>
  );
}

export function OfflineNoticeBanner() {
  const isOnline = useOnlineStatus();

  if (isOnline) return null;

  return (
    <div
      role="status"
      className="border-b border-border bg-secondary/70 px-4 py-2 text-xs text-foreground sm:px-6"
    >
      <div className="mx-auto flex max-w-[1440px] items-center gap-2">
        <WifiOff className="h-3.5 w-3.5 shrink-0 text-primary" />
        <span>
          <strong>Offline Mode</strong> — BankLens is running locally from browser cache &amp; IndexedDB. All statement imports (CSV, Excel, digital PDF), categorization, analytics, and backups work fully offline.
        </span>
      </div>
    </div>
  );
}
