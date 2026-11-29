import React, { useMemo, useState } from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import {
  ArrowUpRight,
  Edit3,
  GitMerge,
  Plus,
  Search,
  Trash2,
  UserPlus,
  Users,
} from 'lucide-react';
import { toast } from 'sonner';
import { db } from '../db/database';
import type {
  BankAccount,
  Category,
  Entity,
  Transaction,
  TransactionFilterState,
} from '../types/finance';
import {
  computeEntityMetrics,
  createOrUpdateEntity,
  getUnlinkedCounterparties,
  mergeEntities,
} from '../lib/engine/entityEngine';
import { formatCompactINR, formatDateDisplay, formatINR, formatMonthLabel } from '../lib/utils';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Button } from '../components/ui/button';
import { Input, Label, SelectNative, Textarea } from '../components/ui/input';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../components/ui/tabs';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../components/ui/dialog';

interface PeopleMerchantsPageProps {
  accounts: BankAccount[];
  transactions: Transaction[];
  categories: Category[];
  entities: Entity[];
  isDemoMode: boolean;
  onDrillDown: (partialFilter: Partial<TransactionFilterState>) => void;
}

export function PeopleMerchantsPage({
  accounts,
  transactions,
  categories,
  entities,
  isDemoMode,
  onDrillDown,
}: PeopleMerchantsPageProps) {
  const [search, setSearch] = useState('');
  const [typeFilter, setTypeFilter] = useState<'all' | 'person' | 'merchant' | 'institution'>('all');
  const [selectedEntityId, setSelectedEntityId] = useState<string>(entities[0]?.id || '');
  const [mergeSelectedIds, setMergeSelectedIds] = useState<Set<string>>(new Set());

  const [modalOpen, setModalOpen] = useState(false);
  const [editingEntity, setEditingEntity] = useState<Entity | null>(null);
  const [fName, setFName] = useState('');
  const [fType, setFType] = useState<Entity['entityType']>('person');
  const [fAliases, setFAliases] = useState('');
  const [fUpiIds, setFUpiIds] = useState('');
  const [fCategoryId, setFCategoryId] = useState('');
  const [fNotes, setFNotes] = useState('');

  // Quick attach unlinked beneficiary into an existing entity
  const [attachModalTarget, setAttachModalTarget] = useState<{
    beneficiary: string;
    upiIds: string[];
  } | null>(null);
  const [attachEntityId, setAttachEntityId] = useState<string>('');

  const metricsList = useMemo(() => {
    return entities
      .map((ent) => computeEntityMetrics(ent, transactions, accounts))
      .filter((m) => {
        if (typeFilter !== 'all' && m.entity.entityType !== typeFilter) return false;
        if (search.trim()) {
          const q = search.toLowerCase();
          const hay = [m.entity.name, ...m.entity.aliases, ...m.entity.upiIds]
            .join(' ')
            .toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .sort((a, b) => b.totalPaid + b.totalReceived - (a.totalPaid + a.totalReceived));
  }, [entities, transactions, accounts, typeFilter, search]);

  const activeMetrics = useMemo(() => {
    const found = metricsList.find((m) => m.entity.id === selectedEntityId);
    return found || metricsList[0] || null;
  }, [metricsList, selectedEntityId]);

  const unlinkedCounterparties = useMemo(
    () => getUnlinkedCounterparties(transactions, entities),
    [transactions, entities]
  );

  const openCreateModal = (prefill?: {
    name?: string;
    aliases?: string[];
    upiIds?: string[];
    type?: Entity['entityType'];
  }) => {
    setEditingEntity(null);
    setFName(prefill?.name || '');
    setFType(prefill?.type || 'person');
    setFAliases(prefill?.aliases?.join(', ') || '');
    setFUpiIds(prefill?.upiIds?.join(', ') || '');
    setFCategoryId('');
    setFNotes('');
    setModalOpen(true);
  };

  const openEditModal = (ent: Entity) => {
    setEditingEntity(ent);
    setFName(ent.name);
    setFType(ent.entityType);
    setFAliases(ent.aliases.join(', '));
    setFUpiIds(ent.upiIds.join(', '));
    setFCategoryId(ent.defaultCategoryId || '');
    setFNotes(ent.notes || '');
    setModalOpen(true);
  };

  const handleSaveEntity = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!fName.trim()) {
      toast.error('Name is required.');
      return;
    }
    const aliases = fAliases
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const upiIds = fUpiIds
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    try {
      const { entity, linkedCount } = await createOrUpdateEntity({
        id: editingEntity?.id,
        name: fName.trim(),
        entityType: fType,
        aliases: aliases.length > 0 ? aliases : [fName.trim()],
        upiIds,
        defaultCategoryId: fCategoryId || undefined,
        notes: fNotes,
        isDemo: editingEntity ? editingEntity.isDemo : isDemoMode,
      });
      setSelectedEntityId(entity.id);
      toast.success(
        `Saved "${entity.name}" (${linkedCount} newly linked transaction${linkedCount === 1 ? '' : 's'}).`
      );
      setModalOpen(false);
    } catch {
      toast.error('Failed to save profile.');
    }
  };

  const handleDeleteEntity = async (ent: Entity) => {
    await db.transaction('rw', [db.entities, db.transactions], async () => {
      await db.transactions.where('entityId').equals(ent.id).modify({ entityId: undefined });
      await db.entities.delete(ent.id);
    });
    setMergeSelectedIds((prev) => {
      if (!prev.has(ent.id)) return prev;
      const next = new Set(prev);
      next.delete(ent.id);
      return next;
    });
    if (selectedEntityId === ent.id) {
      setSelectedEntityId('');
    }
    toast.success(`Removed "${ent.name}". Original transactions remain untouched.`);
  };

  const handleMergeSelected = async () => {
    const ids = Array.from(mergeSelectedIds);
    if (ids.length < 2) return;
    const [targetId, ...sourceIds] = ids;
    const targetName = entities.find((e) => e.id === targetId)?.name || 'profile';
    const relinked = await mergeEntities(targetId, sourceIds);
    setMergeSelectedIds(new Set());
    setSelectedEntityId(targetId);
    toast.success(`Merged ${sourceIds.length + 1} profiles into "${targetName}" (${relinked} transactions linked).`);
  };

  const handleAttachAliasToExisting = async () => {
    if (!attachModalTarget || !attachEntityId) return;
    const target = entities.find((e) => e.id === attachEntityId);
    if (!target) return;
    const { linkedCount } = await createOrUpdateEntity({
      ...target,
      aliases: [...target.aliases, attachModalTarget.beneficiary],
      upiIds: [...target.upiIds, ...attachModalTarget.upiIds],
    });
    toast.success(
      `Merged alias "${attachModalTarget.beneficiary}" into "${target.name}" (${linkedCount} transactions linked).`
    );
    setAttachModalTarget(null);
    setAttachEntityId('');
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="font-display text-lg font-semibold text-foreground">
            People &amp; Merchants ({entities.length})
          </h2>
          <p className="text-sm text-muted-foreground">
            Merge multiple narrations, UPI IDs, and aliases under one person or merchant without altering original records.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {mergeSelectedIds.size >= 2 && (
            <Button variant="outline" onClick={handleMergeSelected}>
              <GitMerge className="h-4 w-4" />
              Merge {mergeSelectedIds.size} Selected
            </Button>
          )}
          <Button onClick={() => openCreateModal()}>
            <Plus className="h-4 w-4" />
            Add Person / Merchant
          </Button>
        </div>
      </div>

      <Tabs defaultValue="tracked">
        <TabsList>
          <TabsTrigger value="tracked">Tracked Profiles ({entities.length})</TabsTrigger>
          <TabsTrigger value="unlinked">
            Unlinked Beneficiaries ({unlinkedCounterparties.length})
          </TabsTrigger>
        </TabsList>

        {/* TAB 1: TRACKED PROFILES + DETAIL ANALYTICS */}
        <TabsContent value="tracked">
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
            {/* Left Directory */}
            <div className="space-y-3 lg:col-span-5">
              <div className="flex items-center gap-2">
                <div className="relative flex-1">
                  <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-muted-foreground" />
                  <Input
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Filter by name, alias, or UPI ID..."
                    className="pl-9"
                  />
                </div>
                <SelectNative
                  value={typeFilter}
                  onChange={(e) =>
                    setTypeFilter(e.target.value as 'all' | 'person' | 'merchant' | 'institution')
                  }
                  className="w-32 text-xs"
                >
                  <option value="all">All Types</option>
                  <option value="person">People</option>
                  <option value="merchant">Merchants</option>
                  <option value="institution">Institutions</option>
                </SelectNative>
              </div>

              <Card className="divide-y divide-border overflow-hidden">
                {metricsList.length === 0 ? (
                  <div className="flex flex-col items-center py-12 text-center text-sm text-muted-foreground">
                    <Users className="h-8 w-8 opacity-50" />
                    <div className="mt-2">No tracked profiles match your search.</div>
                  </div>
                ) : (
                  metricsList.map((m) => {
                    const isActive = activeMetrics?.entity.id === m.entity.id;
                    const checked = mergeSelectedIds.has(m.entity.id);
                    return (
                      <div
                        key={m.entity.id}
                        className={`flex items-start gap-3 p-3.5 transition-colors cursor-pointer ${
                          isActive ? 'bg-accent/60' : 'hover:bg-secondary/40'
                        }`}
                        onClick={() => setSelectedEntityId(m.entity.id)}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onClick={(e) => e.stopPropagation()}
                          onChange={() => {
                            setMergeSelectedIds((prev) => {
                              const next = new Set(prev);
                              if (next.has(m.entity.id)) next.delete(m.entity.id);
                              else next.add(m.entity.id);
                              return next;
                            });
                          }}
                          className="mt-1 accent-primary"
                          aria-label={`Select ${m.entity.name} for merge`}
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center justify-between gap-2">
                            <span className="truncate text-sm font-semibold text-foreground">
                              {m.entity.name}
                            </span>
                            <span className="shrink-0 font-mono text-xs font-semibold tabular-nums text-foreground">
                              {formatINR(m.totalPaid, false)}
                            </span>
                          </div>
                          <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                            <span className="capitalize">{m.entity.entityType}</span>
                            <span>·</span>
                            <span>{m.transactionCount} txns</span>
                            <span>·</span>
                            <span>{m.entity.aliases.length} aliases</span>
                          </div>
                          {m.totalReceived > 0 && (
                            <div className="mt-0.5 text-[11px] text-emerald-600 dark:text-emerald-400">
                              Received: {formatINR(m.totalReceived, false)}
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })
                )}
              </Card>
            </div>

            {/* Right Detail Inspector */}
            <div className="lg:col-span-7">
              {!activeMetrics ? (
                <Card>
                  <CardContent className="py-16 text-center text-sm text-muted-foreground">
                    Select a person or merchant to view payment trends, bank breakdown, and history.
                  </CardContent>
                </Card>
              ) : (
                <div className="space-y-5">
                  <Card>
                    <CardHeader className="flex flex-row items-start justify-between gap-4">
                      <div>
                        <div className="text-xs capitalize text-muted-foreground">
                          {activeMetrics.entity.entityType}
                          {activeMetrics.lastTransactionDate &&
                            ` · Last active ${formatDateDisplay(activeMetrics.lastTransactionDate)}`}
                        </div>
                        <CardTitle className="mt-1 text-xl">{activeMetrics.entity.name}</CardTitle>
                        <div className="mt-1.5 text-xs text-muted-foreground">
                          Aliases:{' '}
                          <span className="font-mono text-foreground">
                            {activeMetrics.entity.aliases.join(' / ')}
                          </span>
                        </div>
                        {activeMetrics.entity.upiIds.length > 0 && (
                          <div className="mt-0.5 text-xs text-muted-foreground">
                            UPI IDs:{' '}
                            <span className="font-mono text-foreground">
                              {activeMetrics.entity.upiIds.join(' · ')}
                            </span>
                          </div>
                        )}
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => openEditModal(activeMetrics.entity)}
                        >
                          <Edit3 className="h-3.5 w-3.5" />
                          Edit Aliases
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-8 w-8 text-muted-foreground hover:text-destructive"
                          onClick={() => handleDeleteEntity(activeMetrics.entity)}
                          aria-label={`Delete ${activeMetrics.entity.name}`}
                        >
                          <Trash2 className="h-4 w-4" />
                        </Button>
                      </div>
                    </CardHeader>

                    <CardContent className="space-y-5">
                      {/* 4 Summary Metrics */}
                      <div className="grid grid-cols-2 divide-x divide-border rounded-md border border-border bg-secondary/25 py-3 text-center sm:grid-cols-4">
                        <div className="px-2">
                          <div className="text-[11px] text-muted-foreground">Total Paid</div>
                          <div className="mt-1 font-mono text-sm font-semibold tabular-nums text-foreground">
                            {formatINR(activeMetrics.totalPaid, false)}
                          </div>
                        </div>
                        <div className="px-2">
                          <div className="text-[11px] text-muted-foreground">Total Received</div>
                          <div className="mt-1 font-mono text-sm font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
                            {formatINR(activeMetrics.totalReceived, false)}
                          </div>
                        </div>
                        <div className="px-2">
                          <div className="text-[11px] text-muted-foreground">Net Position</div>
                          <div className="mt-1 font-mono text-sm font-semibold tabular-nums text-foreground">
                            {activeMetrics.netFlow >= 0 ? '+' : ''}
                            {formatINR(activeMetrics.netFlow, false)}
                          </div>
                        </div>
                        <div className="px-2">
                          <div className="text-[11px] text-muted-foreground">Transactions</div>
                          <div className="mt-1 font-mono text-sm font-semibold tabular-nums text-foreground">
                            {activeMetrics.transactionCount}
                          </div>
                        </div>
                      </div>

                      {/* Monthly Payment Trend Chart */}
                      {activeMetrics.monthlyTrend.length > 0 && (
                        <div>
                          <div className="mb-2 text-xs font-semibold text-foreground">
                            Monthly Payment Trend
                          </div>
                          <div className="h-48 w-full">
                            <ResponsiveContainer width="100%" height="100%">
                              <BarChart
                                data={activeMetrics.monthlyTrend.map((pt) => ({
                                  ...pt,
                                  label: formatMonthLabel(pt.month),
                                }))}
                              >
                                <CartesianGrid
                                  strokeDasharray="3 3"
                                  stroke="var(--border)"
                                  vertical={false}
                                />
                                <XAxis
                                  dataKey="label"
                                  tick={{ fontSize: 11, fill: 'var(--muted-foreground)' }}
                                  axisLine={false}
                                  tickLine={false}
                                />
                                <YAxis
                                  tickFormatter={(v) => formatCompactINR(v)}
                                  tick={{ fontSize: 11, fill: 'var(--muted-foreground)' }}
                                  axisLine={false}
                                  tickLine={false}
                                  width={56}
                                />
                                <Tooltip
                                  contentStyle={{
                                    backgroundColor: 'var(--card)',
                                    borderColor: 'var(--border)',
                                    borderRadius: '6px',
                                    fontSize: '12px',
                                    color: 'var(--foreground)',
                                  }}
                                  formatter={(val: unknown, name: unknown) => [
                                    formatINR(Number(val)),
                                    String(name) === 'paid' ? 'Paid' : 'Received',
                                  ]}
                                />
                                <Bar dataKey="paid" fill="#0f172a" radius={[3, 3, 0, 0]} maxBarSize={24} className="dark:fill-slate-300" />
                                <Bar dataKey="received" fill="#00a878" radius={[3, 3, 0, 0]} maxBarSize={24} />
                              </BarChart>
                            </ResponsiveContainer>
                          </div>
                        </div>
                      )}

                      {/* Bank-wise Breakdown */}
                      {activeMetrics.bankBreakdown.length > 0 && (
                        <div>
                          <div className="mb-2 text-xs font-semibold text-foreground">
                            Bank-wise Breakdown
                          </div>
                          <div className="divide-y divide-border rounded-md border border-border text-xs">
                            {activeMetrics.bankBreakdown.map((b) => (
                              <div
                                key={b.accountId}
                                className="flex items-center justify-between px-3 py-2"
                              >
                                <div>
                                  <span className="font-medium text-foreground">{b.accountName}</span>
                                  <span className="ml-2 text-muted-foreground">
                                    · {b.bankName} · {b.count} txns
                                  </span>
                                </div>
                                <div className="flex items-center gap-4 font-mono tabular-nums">
                                  <span>Paid {formatINR(b.paid, false)}</span>
                                  {b.received > 0 && (
                                    <span className="text-emerald-600 dark:text-emerald-400">
                                      Rec {formatINR(b.received, false)}
                                    </span>
                                  )}
                                </div>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}

                      {/* Recent Transactions History */}
                      <div>
                        <div className="mb-2 flex items-center justify-between">
                          <span className="text-xs font-semibold text-foreground">
                            Transaction History ({activeMetrics.transactions.length})
                          </span>
                          <button
                            type="button"
                            onClick={() =>
                              onDrillDown({ entityId: activeMetrics.entity.id })
                            }
                            className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline cursor-pointer"
                          >
                            Open in Full Ledger
                            <ArrowUpRight className="h-3.5 w-3.5" />
                          </button>
                        </div>
                        <div className="max-h-64 divide-y divide-border overflow-y-auto rounded-md border border-border text-xs">
                          {activeMetrics.transactions.length === 0 ? (
                            <div className="p-4 text-center text-muted-foreground">
                              No transactions linked yet.
                            </div>
                          ) : (
                            activeMetrics.transactions.slice(0, 20).map((tx) => (
                              <div
                                key={tx.id}
                                className="flex items-center justify-between gap-3 px-3 py-2"
                              >
                                <div className="min-w-0">
                                  <div className="font-medium text-foreground">
                                    {formatDateDisplay(tx.date)} · {tx.bankName}
                                  </div>
                                  <div className="truncate font-mono text-[11px] text-muted-foreground">
                                    {tx.originalNarration}
                                  </div>
                                </div>
                                <div className="shrink-0 font-mono font-medium tabular-nums">
                                  {tx.debit > 0 ? (
                                    <span className="text-foreground">-{formatINR(tx.debit)}</span>
                                  ) : (
                                    <span className="text-emerald-600 dark:text-emerald-400">
                                      +{formatINR(tx.credit)}
                                    </span>
                                  )}
                                </div>
                              </div>
                            ))
                          )}
                        </div>
                      </div>
                    </CardContent>
                  </Card>
                </div>
              )}
            </div>
          </div>
        </TabsContent>

        {/* TAB 2: UNLINKED BENEFICIARIES */}
        <TabsContent value="unlinked">
          <Card>
            <CardHeader>
              <CardTitle>Unlinked Beneficiaries &amp; Descriptions</CardTitle>
              <CardDescription>
                Create a new profile or merge an alias directly into an existing Person or Merchant.
              </CardDescription>
            </CardHeader>
            <CardContent>
              {unlinkedCounterparties.length === 0 ? (
                <div className="py-10 text-center text-sm text-muted-foreground">
                  All recurring beneficiaries are already linked to tracked profiles.
                </div>
              ) : (
                <div className="overflow-x-auto rounded-md border border-border">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-border bg-secondary/50 text-muted-foreground">
                      <tr>
                        <th className="px-3 py-2.5 font-medium">Extracted Beneficiary</th>
                        <th className="px-3 py-2.5 font-medium">UPI IDs</th>
                        <th className="px-3 py-2.5 text-right font-medium">Total Paid</th>
                        <th className="px-3 py-2.5 text-right font-medium">Total Received</th>
                        <th className="px-3 py-2.5 text-right font-medium">Txns</th>
                        <th className="px-3 py-2.5 text-right font-medium">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                      {unlinkedCounterparties.map((item) => (
                        <tr key={item.beneficiary} className="hover:bg-secondary/30">
                          <td className="px-3 py-2.5">
                            <div className="font-medium text-foreground">{item.beneficiary}</div>
                            <div className="max-w-xs truncate font-mono text-[11px] text-muted-foreground">
                              {item.sampleNarration}
                            </div>
                          </td>
                          <td className="px-3 py-2.5 font-mono text-[11px] text-muted-foreground">
                            {item.upiIds.join(', ') || '—'}
                          </td>
                          <td className="px-3 py-2.5 text-right font-mono tabular-nums text-foreground">
                            {item.totalPaid > 0 ? formatINR(item.totalPaid, false) : '—'}
                          </td>
                          <td className="px-3 py-2.5 text-right font-mono tabular-nums text-emerald-600 dark:text-emerald-400">
                            {item.totalReceived > 0 ? formatINR(item.totalReceived, false) : '—'}
                          </td>
                          <td className="px-3 py-2.5 text-right font-mono tabular-nums text-foreground">
                            {item.count}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2.5 text-right">
                            <div className="inline-flex items-center gap-2">
                              <Button
                                size="sm"
                                variant="outline"
                                className="h-7 px-2 text-xs"
                                onClick={() =>
                                  openCreateModal({
                                    name: item.beneficiary,
                                    aliases: [item.beneficiary],
                                    upiIds: item.upiIds,
                                  })
                                }
                              >
                                <UserPlus className="h-3 w-3" />
                                Track New
                              </Button>
                              {entities.length > 0 && (
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  className="h-7 px-2 text-xs"
                                  onClick={() => {
                                    setAttachModalTarget({
                                      beneficiary: item.beneficiary,
                                      upiIds: item.upiIds,
                                    });
                                    setAttachEntityId(entities[0].id);
                                  }}
                                >
                                  <GitMerge className="h-3 w-3" />
                                  Merge Into
                                </Button>
                              )}
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>

      {/* Create / Edit Profile Modal */}
      <Dialog open={modalOpen} onOpenChange={setModalOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {editingEntity ? 'Edit Person / Merchant Profile' : 'Add Person or Merchant'}
            </DialogTitle>
            <DialogDescription>
              Group multiple narrations, aliases, and UPI handles under one canonical name.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleSaveEntity} className="space-y-4">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="ent-name">Canonical Name</Label>
                <Input
                  id="ent-name"
                  value={fName}
                  onChange={(e) => setFName(e.target.value)}
                  placeholder="e.g. Rahul Sharma"
                  required
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="ent-type">Profile Type</Label>
                <SelectNative
                  id="ent-type"
                  value={fType}
                  onChange={(e) => setFType(e.target.value as Entity['entityType'])}
                >
                  <option value="person">Person</option>
                  <option value="merchant">Merchant</option>
                  <option value="institution">Institution / Employer</option>
                </SelectNative>
              </div>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="ent-aliases">Matching Aliases (comma separated)</Label>
              <Input
                id="ent-aliases"
                value={fAliases}
                onChange={(e) => setFAliases(e.target.value)}
                placeholder="RAHUL SHARMA, UPI/RAHUL123, TRANSFER TO RAHUL"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="ent-upis">Known UPI IDs (comma separated)</Label>
              <Input
                id="ent-upis"
                value={fUpiIds}
                onChange={(e) => setFUpiIds(e.target.value)}
                placeholder="rahul123@okaxis, rahulsharma@hdfcbank"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="ent-cat">Default Category (Optional)</Label>
              <SelectNative
                id="ent-cat"
                value={fCategoryId}
                onChange={(e) => setFCategoryId(e.target.value)}
              >
                <option value="">None</option>
                {categories.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </SelectNative>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="ent-notes">Notes</Label>
              <Textarea
                id="ent-notes"
                value={fNotes}
                onChange={(e) => setFNotes(e.target.value)}
                placeholder="Optional note..."
              />
            </div>

            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setModalOpen(false)}>
                Cancel
              </Button>
              <Button type="submit">Save &amp; Link Transactions</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Attach Unlinked Alias Modal */}
      <Dialog open={Boolean(attachModalTarget)} onOpenChange={(o) => !o && setAttachModalTarget(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Merge Alias into Existing Profile</DialogTitle>
            <DialogDescription>
              Add <strong>{attachModalTarget?.beneficiary}</strong> as an alias under an existing person or merchant.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <Label htmlFor="attach-target">Target Profile</Label>
            <SelectNative
              id="attach-target"
              value={attachEntityId}
              onChange={(e) => setAttachEntityId(e.target.value)}
            >
              {entities.map((e) => (
                <option key={e.id} value={e.id}>
                  {e.name} ({e.entityType})
                </option>
              ))}
            </SelectNative>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setAttachModalTarget(null)}>
              Cancel
            </Button>
            <Button onClick={handleAttachAliasToExisting}>Merge Alias</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
