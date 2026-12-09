import React, { useEffect, useMemo, useState } from 'react';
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
  Building2,
  Check,
  Edit3,
  FolderPlus,
  GitMerge,
  History,
  Plus,
  RotateCcw,
  Search,
  Sparkles,
  Split,
  Trash2,
  Undo2,
  User,
  Users,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { db } from '../db/database';
import type {
  BankAccount,
  Category,
  ContactGroup,
  Entity,
  EntityMergeRecord,
  LoanRecord,
  LoanRepayment,
  Transaction,
  TransactionFilterState,
} from '../types/finance';
import {
  computeBorrowerConsolidatedLoans,
  getTransactionActualExpense,
  getTransactionActualIncome,
} from '../lib/engine/accountingEngine';
import {
  assignEntityToGroup,
  clearDismissedDuplicatePairs,
  computeContactGroupMetrics,
  computeEntityMetrics,
  createOrUpdateEntity,
  deleteContactGroup,
  dismissDuplicatePairs,
  findDuplicateBeneficiarySuggestions,
  getUnlinkedCounterparties,
  undoEntityMerge,
  updateEntityIdentifiers,
  type DuplicateSuggestionCluster,
  type UnlinkedCounterparty,
} from '../lib/engine/entityEngine';
import { formatCompactINR, formatDateDisplay, formatINR, formatMonthLabel } from '../lib/utils';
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
import {
  ContactGroupModal,
  MergeBeneficiariesModal,
  SplitIdentityModal,
  type MergeInitialSelection,
} from '../components/BeneficiaryModals';

interface PeopleMerchantsPageProps {
  accounts: BankAccount[];
  transactions: Transaction[];
  categories: Category[];
  entities: Entity[];
  contactGroups: ContactGroup[];
  mergeHistory: EntityMergeRecord[];
  dismissedDuplicatePairs: Set<string>;
  loans?: LoanRecord[];
  loanRepayments?: LoanRepayment[];
  isDemoMode: boolean;
  onDrillDown: (partialFilter: Partial<TransactionFilterState>) => void;
}

type MainTab = 'directory' | 'duplicates' | 'groups' | 'history';
type DirectoryFilter = 'all' | 'tracked' | 'unlinked' | 'person' | 'merchant';

export function PeopleMerchantsPage({
  accounts,
  transactions,
  categories,
  entities,
  contactGroups,
  mergeHistory,
  dismissedDuplicatePairs,
  loans = [],
  loanRepayments = [],
  isDemoMode,
  onDrillDown,
}: PeopleMerchantsPageProps) {
  const [activeTab, setActiveTab] = useState<MainTab>('directory');
  const [search, setSearch] = useState('');
  const [dirFilter, setDirFilter] = useState<DirectoryFilter>('all');

  // Selection in Directory tab: either a tracked Entity ID or an unlinked key
  const [selectedEntityId, setSelectedEntityId] = useState<string>(entities[0]?.id || '');
  const [selectedUnlinkedKey, setSelectedUnlinkedKey] = useState<string>('');
  const [selectedGroupId, setSelectedGroupId] = useState<string>(contactGroups[0]?.id || '');

  // Multi-select checkboxes for manual merge across tracked + unlinked
  const [checkedMergeIds, setCheckedMergeIds] = useState<Set<string>>(new Set());

  // Trend granularity & history search inside profiles
  const [trendMode, setTrendMode] = useState<'monthly' | 'yearly'>('monthly');
  const [groupTrendMode, setGroupTrendMode] = useState<'monthly' | 'yearly'>('monthly');
  const [profileTxSearch, setProfileTxSearch] = useState('');

  // Inline identifier add inputs inside Beneficiary Profile
  const [inlineAlias, setInlineAlias] = useState('');
  const [inlineUpi, setInlineUpi] = useState('');
  const [inlineAccount, setInlineAccount] = useState('');

  // Modals state
  const [editModalOpen, setEditModalOpen] = useState(false);
  const [editingEntity, setEditingEntity] = useState<Entity | null>(null);
  const [formName, setFormName] = useState('');
  const [formType, setFormType] = useState<Entity['entityType']>('person');
  const [formAliases, setFormAliases] = useState('');
  const [formUpis, setFormUpis] = useState('');
  const [formAccountIds, setFormAccountIds] = useState('');
  const [formGroupId, setFormGroupId] = useState('');
  const [formCategoryId, setFormCategoryId] = useState('');
  const [formNotes, setFormNotes] = useState('');

  const [mergeModalOpen, setMergeModalOpen] = useState(false);
  const [mergeInitialSelection, setMergeInitialSelection] = useState<MergeInitialSelection | null>(null);
  const [splitModalOpen, setSplitModalOpen] = useState(false);
  const [groupModalOpen, setGroupModalOpen] = useState(false);
  const [editingGroup, setEditingGroup] = useState<ContactGroup | null>(null);
  const [undoBusyId, setUndoBusyId] = useState<string | null>(null);

  const groupMap = useMemo(() => new Map(contactGroups.map((g) => [g.id, g])), [contactGroups]);
  const entityMap = useMemo(() => new Map(entities.map((e) => [e.id, e])), [entities]);

  // Metrics for all tracked entities
  const entityMetricsList = useMemo(
    () =>
      entities
        .map((ent) => computeEntityMetrics(ent, transactions, accounts))
        .sort((a, b) => b.totalPaid + b.totalReceived - (a.totalPaid + a.totalReceived)),
    [entities, transactions, accounts]
  );

  // Unlinked counterparties
  const unlinkedList = useMemo(
    () => getUnlinkedCounterparties(transactions, entities),
    [transactions, entities]
  );

  // Smart duplicate suggestions (confirmation strictly required; never auto-merged)
  const duplicateSuggestions = useMemo(
    () => findDuplicateBeneficiarySuggestions(transactions, entities, dismissedDuplicatePairs),
    [transactions, entities, dismissedDuplicatePairs]
  );

  // Contact Group metrics
  const groupMetricsList = useMemo(
    () =>
      contactGroups
        .map((g) => computeContactGroupMetrics(g, entities, transactions, accounts))
        .sort((a, b) => b.totalPaid + b.totalReceived - (a.totalPaid + a.totalReceived)),
    [contactGroups, entities, transactions, accounts]
  );

  // Keep selections valid as entities/groups change
  useEffect(() => {
    if (selectedEntityId && !entities.some((e) => e.id === selectedEntityId)) {
      setSelectedEntityId(entities[0]?.id || '');
    } else if (!selectedEntityId && !selectedUnlinkedKey && entities.length > 0) {
      setSelectedEntityId(entities[0].id);
    }
  }, [entities, selectedEntityId, selectedUnlinkedKey]);

  useEffect(() => {
    if (selectedGroupId && !contactGroups.some((g) => g.id === selectedGroupId)) {
      setSelectedGroupId(contactGroups[0]?.id || '');
    } else if (!selectedGroupId && contactGroups.length > 0) {
      setSelectedGroupId(contactGroups[0].id);
    }
  }, [contactGroups, selectedGroupId]);

  useEffect(() => {
    setProfileTxSearch('');
    setInlineAlias('');
    setInlineUpi('');
    setInlineAccount('');
  }, [selectedEntityId, selectedUnlinkedKey]);

  // Prune stale merge checkboxes
  useEffect(() => {
    const validIds = new Set([
      ...entities.map((e) => `ent:${e.id}`),
      ...unlinkedList.map((u) => `unlinked:${u.key}`),
    ]);
    setCheckedMergeIds((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (validIds.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [entities, unlinkedList]);

  // Unified filtered directory entries (Tracked + Unlinked)
  const directoryItems = useMemo(() => {
    const q = search.trim().toLowerCase();

    const trackedEntries = entityMetricsList
      .filter((m) => {
        if (dirFilter === 'unlinked') return false;
        if (dirFilter === 'person' && m.entity.entityType !== 'person') return false;
        if (dirFilter === 'merchant' && m.entity.entityType === 'person') return false;
        if (!q) return true;
        const grpName = m.entity.groupId ? groupMap.get(m.entity.groupId)?.name.toLowerCase() || '' : '';
        return (
          m.entity.name.toLowerCase().includes(q) ||
          m.entity.aliases.some((a) => a.toLowerCase().includes(q)) ||
          m.entity.upiIds.some((u) => u.toLowerCase().includes(q)) ||
          (m.entity.accountIdentifiers || []).some((a) => a.toLowerCase().includes(q)) ||
          grpName.includes(q)
        );
      })
      .map((m) => ({
        candidateId: `ent:${m.entity.id}`,
        kind: 'entity' as const,
        metrics: m,
        sortVolume: m.totalPaid + m.totalReceived,
      }));

    const unlinkedEntries = unlinkedList
      .filter((u) => {
        if (dirFilter === 'tracked') return false;
        if (dirFilter === 'person' && u.suggestedEntityType !== 'person') return false;
        if (dirFilter === 'merchant' && u.suggestedEntityType === 'person') return false;
        if (!q) return true;
        return (
          u.beneficiary.toLowerCase().includes(q) ||
          u.upiIds.some((id) => id.toLowerCase().includes(q)) ||
          u.sampleNarration.toLowerCase().includes(q)
        );
      })
      .map((u) => ({
        candidateId: `unlinked:${u.key}`,
        kind: 'unlinked' as const,
        unlinked: u,
        sortVolume: u.totalPaid + u.totalReceived,
      }));

    return [...trackedEntries, ...unlinkedEntries].sort((a, b) => b.sortVolume - a.sortVolume);
  }, [entityMetricsList, unlinkedList, search, dirFilter, groupMap]);

  const selectedMetrics = useMemo(
    () => entityMetricsList.find((m) => m.entity.id === selectedEntityId) || null,
    [entityMetricsList, selectedEntityId]
  );

  const selectedEntityAccounting = useMemo(() => {
    if (!selectedMetrics) return null;
    let actualExpense = 0;
    let actualIncome = 0;
    for (const tx of selectedMetrics.transactions) {
      actualExpense += getTransactionActualExpense(tx);
      actualIncome += getTransactionActualIncome(tx);
    }
    const borrowerGroups = computeBorrowerConsolidatedLoans(
      loans,
      loanRepayments,
      transactions,
      entities
    );
    const matchingBorrower = borrowerGroups.find(
      (b) =>
        b.entityId === selectedMetrics.entity.id ||
        b.borrowerName.toLowerCase() === selectedMetrics.entity.name.toLowerCase()
    );

    // Also include unlinked lending/recovery/interest txs on this entity not covered by LoanRecords
    const linkedLoanTxIds = new Set(loans.map((l) => l.disbursementTxId).filter(Boolean));
    const linkedRepTxIds = new Set(loanRepayments.map((r) => r.transactionId).filter(Boolean));
    let unlinkedLent = 0;
    let unlinkedPrincipal = 0;
    let unlinkedInterest = 0;
    for (const tx of selectedMetrics.transactions) {
      if (tx.classification === 'money_lent' && !linkedLoanTxIds.has(tx.id)) {
        unlinkedLent += tx.debit;
      } else if (
        (tx.loanRepaymentPrincipal !== undefined || tx.loanRepaymentInterest !== undefined) &&
        !linkedRepTxIds.has(tx.id)
      ) {
        unlinkedPrincipal += Math.max(0, tx.loanRepaymentPrincipal || 0);
        unlinkedInterest += Math.max(0, tx.loanRepaymentInterest || 0);
      } else if (tx.classification === 'loan_principal_recovered' && !linkedRepTxIds.has(tx.id)) {
        unlinkedPrincipal += tx.credit;
      } else if (tx.classification === 'loan_interest_received' && !linkedRepTxIds.has(tx.id)) {
        unlinkedInterest += tx.credit;
      }
    }

    const totalLent = (matchingBorrower?.totalLent || 0) + unlinkedLent;
    const principalRecovered =
      (matchingBorrower?.totalPrincipalRecovered || 0) + unlinkedPrincipal;
    const outstandingLoan = Math.max(0, totalLent - principalRecovered);
    const loanInterestEarned =
      (matchingBorrower?.totalInterestReceived || 0) + unlinkedInterest;

    return {
      actualExpense,
      actualIncome,
      totalLent,
      principalRecovered,
      outstandingLoan,
      loanInterestEarned,
    };
  }, [selectedMetrics, loans, loanRepayments, transactions, entities]);

  const selectedUnlinked = useMemo(
    () =>
      !selectedEntityId && selectedUnlinkedKey
        ? unlinkedList.find((u) => u.key === selectedUnlinkedKey) || null
        : null,
    [selectedEntityId, selectedUnlinkedKey, unlinkedList]
  );

  const selectedUnlinkedTransactions = useMemo(() => {
    if (!selectedUnlinked) return [];
    return transactions
      .filter(
        (tx) =>
          !tx.isInternalTransfer &&
          tx.beneficiary.trim().toLowerCase() === selectedUnlinked.key
      )
      .sort((a, b) => b.date.localeCompare(a.date));
  }, [selectedUnlinked, transactions]);

  const selectedGroupMetrics = useMemo(
    () => groupMetricsList.find((g) => g.group.id === selectedGroupId) || groupMetricsList[0] || null,
    [groupMetricsList, selectedGroupId]
  );

  const sortedMergeHistory = useMemo(
    () => [...mergeHistory].sort((a, b) => b.mergedAt.localeCompare(a.mergedAt)),
    [mergeHistory]
  );

  const activeMergeCount = useMemo(
    () => mergeHistory.filter((m) => !m.undoneAt).length,
    [mergeHistory]
  );

  // Filtered transaction history inside selected profile
  const filteredProfileTxs = useMemo(() => {
    if (!selectedMetrics) return [];
    const q = profileTxSearch.trim().toLowerCase();
    if (!q) return selectedMetrics.transactions;
    return selectedMetrics.transactions.filter((tx) =>
      [tx.description, tx.originalNarration, tx.beneficiary, tx.bankName, tx.upiId || '', tx.date]
        .join(' ')
        .toLowerCase()
        .includes(q)
    );
  }, [selectedMetrics, profileTxSearch]);

  // Handlers
  const toggleMergeCheck = (candidateId: string) => {
    setCheckedMergeIds((prev) => {
      const next = new Set(prev);
      if (next.has(candidateId)) next.delete(candidateId);
      else next.add(candidateId);
      return next;
    });
  };

  const openMergeWithIds = (
    ids: string[],
    suggestedName?: string,
    suggestedEntityType?: Entity['entityType']
  ) => {
    setMergeInitialSelection({
      selectedCandidateIds: ids,
      suggestedName,
      suggestedEntityType,
    });
    setMergeModalOpen(true);
  };

  const openMergeFromCluster = (cluster: DuplicateSuggestionCluster) => {
    openMergeWithIds(
      cluster.items.map((i) => i.id),
      cluster.suggestedName,
      cluster.suggestedEntityType
    );
  };

  const openCreateEntityModal = (prefill?: UnlinkedCounterparty) => {
    setEditingEntity(null);
    setFormName(prefill?.beneficiary || '');
    setFormType(prefill?.suggestedEntityType || 'person');
    setFormAliases(prefill?.beneficiary || '');
    setFormUpis(prefill?.upiIds.join(', ') || '');
    setFormAccountIds(prefill?.accountIdentifiers.join(', ') || '');
    setFormGroupId('');
    setFormCategoryId('');
    setFormNotes('');
    setEditModalOpen(true);
  };

  const openEditEntityModal = (ent: Entity) => {
    setEditingEntity(ent);
    setFormName(ent.name);
    setFormType(ent.entityType);
    setFormAliases(ent.aliases.join(', '));
    setFormUpis(ent.upiIds.join(', '));
    setFormAccountIds((ent.accountIdentifiers || []).join(', '));
    setFormGroupId(ent.groupId || '');
    setFormCategoryId(ent.defaultCategoryId || '');
    setFormNotes(ent.notes || '');
    setEditModalOpen(true);
  };

  const handleSaveEntity = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!formName.trim()) return;
    try {
      const aliases = formAliases
        .split(/[\n,]/)
        .map((s) => s.trim())
        .filter(Boolean);
      const upis = formUpis
        .split(/[\n,]/)
        .map((s) => s.trim())
        .filter(Boolean);
      const accs = formAccountIds
        .split(/[\n,]/)
        .map((s) => s.trim())
        .filter(Boolean);

      const { entity, linkedCount } = await createOrUpdateEntity({
        id: editingEntity?.id,
        name: formName.trim(),
        entityType: formType,
        aliases: aliases.length > 0 ? aliases : [formName.trim()],
        upiIds: upis,
        accountIdentifiers: accs,
        groupId: formGroupId || undefined,
        defaultCategoryId: formCategoryId || undefined,
        notes: formNotes.trim() || undefined,
        isDemo: editingEntity ? editingEntity.isDemo : isDemoMode,
      });

      toast.success(
        editingEntity
          ? `Updated "${entity.name}" (${linkedCount} newly linked transactions).`
          : `Created "${entity.name}" and linked ${linkedCount} historical transactions.`
      );
      setSelectedEntityId(entity.id);
      setSelectedUnlinkedKey('');
      setEditModalOpen(false);
    } catch {
      toast.error('Failed to save beneficiary profile.');
    }
  };

  const handleDeleteEntity = async (ent: Entity) => {
    await db.transaction('rw', [db.entities, db.transactions], async () => {
      const linked = await db.transactions.where('entityId').equals(ent.id).toArray();
      for (const tx of linked) {
        await db.transactions.update(tx.id, { entityId: undefined });
      }
      await db.entities.delete(ent.id);
    });
    toast.success(`Removed profile "${ent.name}". Original transactions preserved untouched.`);
    if (selectedEntityId === ent.id) setSelectedEntityId('');
  };

  // Inline Identifier Handlers
  const handleAddInlineAlias = async () => {
    if (!selectedMetrics || !inlineAlias.trim()) return;
    const ent = selectedMetrics.entity;
    const next = [...ent.aliases, inlineAlias.trim()];
    const res = await updateEntityIdentifiers(ent.id, { aliases: next });
    if (res) {
      toast.success(
        `Added alias "${inlineAlias.trim()}"${res.linkedCount > 0 ? ` · ${res.linkedCount} transactions linked` : ''}.`
      );
      setInlineAlias('');
    }
  };

  const handleRemoveInlineAlias = async (aliasToRemove: string) => {
    if (!selectedMetrics) return;
    const ent = selectedMetrics.entity;
    const next = ent.aliases.filter((a) => a.toLowerCase() !== aliasToRemove.toLowerCase());
    if (next.length === 0 && ent.upiIds.length === 0 && (ent.accountIdentifiers || []).length === 0) {
      toast.error('Keep at least one alias, UPI ID, or account identifier on the profile.');
      return;
    }
    const res = await updateEntityIdentifiers(ent.id, { aliases: next });
    if (res) {
      toast.success(
        `Removed alias "${aliasToRemove}"${res.unlinkedCount > 0 ? ` · ${res.unlinkedCount} transactions unlinked` : ''}.`
      );
    }
  };

  const handleAddInlineUpi = async (upiValue?: string) => {
    const val = (upiValue ?? inlineUpi).trim().toLowerCase();
    if (!selectedMetrics || !val) return;
    const ent = selectedMetrics.entity;
    const res = await updateEntityIdentifiers(ent.id, { upiIds: [...ent.upiIds, val] });
    if (res) {
      toast.success(
        `Linked UPI ID "${val}"${res.linkedCount > 0 ? ` · ${res.linkedCount} transactions linked` : ''}.`
      );
      if (!upiValue) setInlineUpi('');
    }
  };

  const handleRemoveInlineUpi = async (upiToRemove: string) => {
    if (!selectedMetrics) return;
    const ent = selectedMetrics.entity;
    const next = ent.upiIds.filter((u) => u.toLowerCase() !== upiToRemove.toLowerCase());
    const res = await updateEntityIdentifiers(ent.id, { upiIds: next });
    if (res) {
      toast.success(
        `Removed UPI ID "${upiToRemove}"${res.unlinkedCount > 0 ? ` · ${res.unlinkedCount} transactions unlinked` : ''}.`
      );
    }
  };

  const handleAddInlineAccount = async (accValue?: string) => {
    const val = (accValue ?? inlineAccount).trim().toUpperCase();
    if (!selectedMetrics || !val) return;
    const ent = selectedMetrics.entity;
    const res = await updateEntityIdentifiers(ent.id, {
      accountIdentifiers: [...(ent.accountIdentifiers || []), val],
    });
    if (res) {
      toast.success(
        `Linked account identifier "${val}"${res.linkedCount > 0 ? ` · ${res.linkedCount} transactions linked` : ''}.`
      );
      if (!accValue) setInlineAccount('');
    }
  };

  const handleRemoveInlineAccount = async (accToRemove: string) => {
    if (!selectedMetrics) return;
    const ent = selectedMetrics.entity;
    const next = (ent.accountIdentifiers || []).filter(
      (a) => a.toUpperCase() !== accToRemove.toUpperCase()
    );
    const res = await updateEntityIdentifiers(ent.id, { accountIdentifiers: next });
    if (res) {
      toast.success(`Removed account identifier "${accToRemove}".`);
    }
  };

  const handleInlineGroupChange = async (entId: string, nextGroupId: string) => {
    await assignEntityToGroup(entId, nextGroupId || undefined);
    const grpName = nextGroupId ? groupMap.get(nextGroupId)?.name : undefined;
    toast.success(grpName ? `Assigned to "${grpName}".` : 'Removed from Contact Group.');
  };

  const handleDismissCluster = async (cluster: DuplicateSuggestionCluster) => {
    await dismissDuplicatePairs(cluster.pairKeys);
    toast.success(`Dismissed duplicate suggestion for "${cluster.suggestedName}".`);
  };

  const handleRestoreDismissed = async () => {
    await clearDismissedDuplicatePairs();
    toast.success('Restored all previously dismissed duplicate suggestions.');
  };

  const handleUndoMerge = async (record: EntityMergeRecord) => {
    setUndoBusyId(record.id);
    try {
      const { restoredEntities, revertedTransactions } = await undoEntityMerge(record.id);
      toast.success(
        `Undid merge "${record.targetNameAfter}" (${restoredEntities} profiles restored · ${revertedTransactions} transactions reverted).`
      );
    } catch {
      toast.error('Failed to undo merge.');
    } finally {
      setUndoBusyId(null);
    }
  };

  const handleDeleteGroup = async (group: ContactGroup) => {
    await deleteContactGroup(group.id);
    toast.success(
      `Deleted group "${group.name}". All member profiles and transactions remain intact.`
    );
  };

  const renderTrendChart = (
    monthly: Array<{ month: string; paid: number; received: number }>,
    yearly: Array<{ year: string; paid: number; received: number }>,
    mode: 'monthly' | 'yearly',
    onModeChange: (m: 'monthly' | 'yearly') => void
  ) => {
    const data =
      mode === 'monthly'
        ? monthly.map((m) => ({ label: formatMonthLabel(m.month), paid: m.paid, received: m.received }))
        : yearly.map((y) => ({ label: y.year, paid: y.paid, received: y.received }));

    return (
      <Card>
        <CardHeader className="flex flex-row items-center justify-between gap-2 pb-2">
          <div>
            <CardTitle className="text-sm">
              {mode === 'monthly' ? 'Monthly' : 'Yearly'} Payment Trend
            </CardTitle>
            <CardDescription className="text-xs">
              Combined inflows and outflows across all linked bank accounts
            </CardDescription>
          </div>
          <div className="inline-flex shrink-0 rounded-md border border-border bg-secondary/40 p-0.5 text-xs">
            <button
              type="button"
              onClick={() => onModeChange('monthly')}
              className={`rounded px-2.5 py-1 font-medium whitespace-nowrap cursor-pointer transition-colors ${
                mode === 'monthly'
                  ? 'bg-card text-foreground shadow-2xs'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              Monthly
            </button>
            <button
              type="button"
              onClick={() => onModeChange('yearly')}
              className={`rounded px-2.5 py-1 font-medium whitespace-nowrap cursor-pointer transition-colors ${
                mode === 'yearly'
                  ? 'bg-card text-foreground shadow-2xs'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              Yearly
            </button>
          </div>
        </CardHeader>
        <CardContent>
          {data.length === 0 ? (
            <div className="py-10 text-center text-xs text-muted-foreground">
              No payment trend data available yet.
            </div>
          ) : (
            <div className="h-52 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={data} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" vertical={false} />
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
                    width={58}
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
                  <Bar dataKey="paid" fill="#475569" radius={[3, 3, 0, 0]} maxBarSize={26} />
                  <Bar dataKey="received" fill="#00a878" radius={[3, 3, 0, 0]} maxBarSize={26} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}
        </CardContent>
      </Card>
    );
  };

  return (
    <div className="space-y-5">
      {/* Top Action Header & Navigation Tabs */}
      <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex flex-wrap items-center gap-1 rounded-md border border-border bg-card p-1">
          <button
            type="button"
            onClick={() => setActiveTab('directory')}
            className={`rounded px-3 py-1.5 text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
              activeTab === 'directory'
                ? 'bg-primary text-primary-foreground'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            All Beneficiaries ({entities.length + unlinkedList.length})
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('duplicates')}
            className={`rounded px-3 py-1.5 text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
              activeTab === 'duplicates'
                ? 'bg-primary text-primary-foreground'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            Suggested Duplicates ({duplicateSuggestions.length})
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('groups')}
            className={`rounded px-3 py-1.5 text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
              activeTab === 'groups'
                ? 'bg-primary text-primary-foreground'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            Family &amp; Groups ({contactGroups.length})
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('history')}
            className={`rounded px-3 py-1.5 text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
              activeTab === 'history'
                ? 'bg-primary text-primary-foreground'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            Merge History ({activeMergeCount})
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => openMergeWithIds(Array.from(checkedMergeIds))}
            className="whitespace-nowrap shrink-0"
          >
            <GitMerge className="h-3.5 w-3.5" />
            {checkedMergeIds.size >= 2
              ? `Merge Selected (${checkedMergeIds.size})`
              : 'Merge Beneficiaries'}
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              setEditingGroup(null);
              setGroupModalOpen(true);
            }}
            className="whitespace-nowrap shrink-0"
          >
            <FolderPlus className="h-3.5 w-3.5" />
            New Group
          </Button>
          <Button
            size="sm"
            onClick={() => openCreateEntityModal()}
            className="whitespace-nowrap shrink-0"
          >
            <Plus className="h-3.5 w-3.5" />
            Add Beneficiary
          </Button>
        </div>
      </div>

      {/* Contextual Smart Duplicate Notification Strip on Directory Tab */}
      {activeTab === 'directory' && duplicateSuggestions.length > 0 && (
        <div className="flex flex-col gap-2 rounded-lg border border-border bg-card px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-start gap-2.5 text-xs">
            <Sparkles className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
            <div>
              <span className="font-semibold text-foreground">
                {duplicateSuggestions.length} potential duplicate{' '}
                {duplicateSuggestions.length === 1 ? 'identity' : 'identities'} detected
              </span>
              <span className="ml-1.5 text-muted-foreground">
                (e.g.{' '}
                {duplicateSuggestions
                  .slice(0, 2)
                  .map((c) => `${c.suggestedName}: ${c.items.map((i) => i.label).join(', ')}`)
                  .join(' · ')}
                ). Review and confirm before merging.
              </span>
            </div>
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={() => setActiveTab('duplicates')}
            className="h-7 shrink-0 whitespace-nowrap text-xs"
          >
            Review Suggestions
          </Button>
        </div>
      )}

      {/* =================================================================== */}
      {/* TAB 1: ALL BENEFICIARIES (UNIFIED DIRECTORY + CONSOLIDATED PROFILE) */}
      {/* =================================================================== */}
      {activeTab === 'directory' && (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
          {/* Left Rail: Unified Beneficiary Directory with Multi-Select Checkboxes */}
          <Card className="overflow-hidden lg:col-span-4">
            <div className="space-y-2.5 border-b border-border p-3">
              <div className="relative">
                <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-muted-foreground" />
                <Input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search name, alias, UPI ID, group..."
                  className="pl-9 text-xs"
                />
              </div>
              <div className="flex flex-wrap items-center gap-1">
                {(
                  [
                    { id: 'all', label: 'All' },
                    { id: 'tracked', label: 'Tracked' },
                    { id: 'unlinked', label: 'Unlinked' },
                    { id: 'person', label: 'People' },
                    { id: 'merchant', label: 'Merchants' },
                  ] as Array<{ id: DirectoryFilter; label: string }>
                ).map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    onClick={() => setDirFilter(f.id)}
                    className={`rounded px-2 py-1 text-[11px] font-medium cursor-pointer transition-colors ${
                      dirFilter === f.id
                        ? 'bg-secondary text-foreground'
                        : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    {f.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Sticky Multi-Select Merge Action Bar */}
            {checkedMergeIds.size > 0 && (
              <div className="flex items-center justify-between gap-2 border-b border-border bg-accent/50 px-3 py-2 text-xs">
                <span className="font-medium text-foreground">
                  {checkedMergeIds.size} selected for merge
                </span>
                <div className="flex items-center gap-1.5">
                  <Button
                    size="sm"
                    className="h-7 px-2.5 text-xs whitespace-nowrap"
                    onClick={() => openMergeWithIds(Array.from(checkedMergeIds))}
                  >
                    <GitMerge className="h-3 w-3" />
                    Merge
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-7 px-2 text-xs"
                    onClick={() => setCheckedMergeIds(new Set())}
                  >
                    Clear
                  </Button>
                </div>
              </div>
            )}

            <div className="max-h-[680px] divide-y divide-border overflow-y-auto">
              {directoryItems.length === 0 ? (
                <div className="p-8 text-center text-xs text-muted-foreground">
                  No beneficiaries match your filter.
                </div>
              ) : (
                directoryItems.map((entry) => {
                  const isChecked = checkedMergeIds.has(entry.candidateId);

                  if (entry.kind === 'entity') {
                    const m = entry.metrics;
                    const active = selectedEntityId === m.entity.id;
                    const grp = m.entity.groupId ? groupMap.get(m.entity.groupId) : undefined;
                    return (
                      <div
                        key={entry.candidateId}
                        className={`flex items-start gap-2.5 px-3 py-3 transition-colors ${
                          active ? 'bg-accent/60' : 'hover:bg-secondary/35'
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={isChecked}
                          onChange={() => toggleMergeCheck(entry.candidateId)}
                          aria-label={`Select ${m.entity.name} for merge`}
                          className="mt-1 shrink-0 accent-primary cursor-pointer"
                        />
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedEntityId(m.entity.id);
                            setSelectedUnlinkedKey('');
                          }}
                          className="min-w-0 flex-1 text-left cursor-pointer"
                        >
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5">
                                {m.entity.entityType === 'person' ? (
                                  <User className="h-3.5 w-3.5 shrink-0 text-primary" />
                                ) : (
                                  <Building2 className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                                )}
                                <span className="truncate text-sm font-medium text-foreground">
                                  {m.entity.name}
                                </span>
                              </div>
                              <div className="mt-0.5 truncate text-[11px] text-muted-foreground">
                                {m.entity.aliases.length} alias
                                {m.entity.aliases.length === 1 ? '' : 'es'} · {m.transactionCount} txns
                                {grp ? ` · ${grp.name}` : ''}
                              </div>
                            </div>
                            <div className="shrink-0 text-right font-mono text-xs tabular-nums">
                              {m.totalPaid > 0 && (
                                <div className="font-medium text-foreground">
                                  {formatCompactINR(m.totalPaid)}
                                </div>
                              )}
                              {m.totalReceived > 0 && (
                                <div className="text-[11px] text-emerald-600 dark:text-emerald-400">
                                  +{formatCompactINR(m.totalReceived)}
                                </div>
                              )}
                            </div>
                          </div>
                        </button>
                      </div>
                    );
                  }

                  const u = entry.unlinked;
                  const active = !selectedEntityId && selectedUnlinkedKey === u.key;
                  return (
                    <div
                      key={entry.candidateId}
                      className={`flex items-start gap-2.5 px-3 py-3 transition-colors ${
                        active ? 'bg-accent/60' : 'hover:bg-secondary/35'
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={isChecked}
                        onChange={() => toggleMergeCheck(entry.candidateId)}
                        aria-label={`Select ${u.beneficiary} for merge`}
                        className="mt-1 shrink-0 accent-primary cursor-pointer"
                      />
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedEntityId('');
                          setSelectedUnlinkedKey(u.key);
                        }}
                        className="min-w-0 flex-1 text-left cursor-pointer"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="truncate text-sm font-medium text-foreground">
                              {u.beneficiary}
                            </div>
                            <div className="mt-0.5 truncate text-[11px] text-muted-foreground">
                              Unlinked · {u.count} txns
                              {u.upiIds[0] ? ` · ${u.upiIds[0]}` : ''}
                            </div>
                          </div>
                          <div className="shrink-0 text-right font-mono text-xs tabular-nums">
                            {u.totalPaid > 0 && (
                              <div className="font-medium text-foreground">
                                {formatCompactINR(u.totalPaid)}
                              </div>
                            )}
                            {u.totalReceived > 0 && (
                              <div className="text-[11px] text-emerald-600 dark:text-emerald-400">
                                +{formatCompactINR(u.totalReceived)}
                              </div>
                            )}
                          </div>
                        </div>
                      </button>
                    </div>
                  );
                })
              )}
            </div>
          </Card>

          {/* Right Workspace: Consolidated Beneficiary Profile OR Unlinked Preview */}
          <div className="space-y-5 lg:col-span-8">
            {selectedMetrics ? (
              <>
                {/* Profile Header & Actions */}
                <Card>
                  <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <CardTitle className="text-lg">{selectedMetrics.entity.name}</CardTitle>
                        <span className="text-xs capitalize text-muted-foreground">
                          · {selectedMetrics.entity.entityType}
                        </span>
                        {selectedMetrics.entity.groupId &&
                          groupMap.get(selectedMetrics.entity.groupId) && (
                            <button
                              type="button"
                              onClick={() => {
                                setSelectedGroupId(selectedMetrics.entity.groupId!);
                                setActiveTab('groups');
                              }}
                              className="text-xs font-medium text-primary hover:underline cursor-pointer"
                            >
                              · {groupMap.get(selectedMetrics.entity.groupId)?.name}
                            </button>
                          )}
                      </div>
                      {selectedMetrics.entity.notes && (
                        <CardDescription className="mt-1">
                          {selectedMetrics.entity.notes}
                        </CardDescription>
                      )}
                      <div className="mt-2.5 flex flex-wrap items-center gap-2 text-xs">
                        <label
                          htmlFor="profile-group-select"
                          className="text-muted-foreground"
                        >
                          Contact Group:
                        </label>
                        <SelectNative
                          id="profile-group-select"
                          value={selectedMetrics.entity.groupId || ''}
                          onChange={(e) =>
                            handleInlineGroupChange(selectedMetrics.entity.id, e.target.value)
                          }
                          className="h-7 w-48 text-xs"
                        >
                          <option value="">None (Individual)</option>
                          {contactGroups.map((g) => (
                            <option key={g.id} value={g.id}>
                              {g.name}
                            </option>
                          ))}
                        </SelectNative>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => openEditEntityModal(selectedMetrics.entity)}
                        className="h-8 text-xs whitespace-nowrap"
                      >
                        <Edit3 className="h-3.5 w-3.5" />
                        Edit
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => openMergeWithIds([`ent:${selectedMetrics.entity.id}`])}
                        className="h-8 text-xs whitespace-nowrap"
                      >
                        <GitMerge className="h-3.5 w-3.5" />
                        Merge
                      </Button>
                      {(selectedMetrics.entity.aliases.length > 1 ||
                        selectedMetrics.entity.upiIds.length > 0 ||
                        (selectedMetrics.entity.accountIdentifiers || []).length > 0) && (
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => setSplitModalOpen(true)}
                          className="h-8 text-xs whitespace-nowrap"
                        >
                          <Split className="h-3.5 w-3.5" />
                          Split
                        </Button>
                      )}
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-8 w-8 text-muted-foreground hover:text-destructive"
                        onClick={() => handleDeleteEntity(selectedMetrics.entity)}
                        aria-label="Delete profile"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  </CardHeader>

                  {/* 4-Metric Hairline KPI Strip */}
                  <div className="grid grid-cols-2 divide-y divide-border border-t border-border sm:grid-cols-4 sm:divide-x sm:divide-y-0">
                    <div className="p-4">
                      <div className="text-[11px] font-medium text-muted-foreground">
                        Total Sent (All Banks)
                      </div>
                      <div className="mt-1 font-mono text-base font-semibold tabular-nums text-foreground">
                        {formatINR(selectedMetrics.totalPaid)}
                      </div>
                    </div>
                    <div className="p-4">
                      <div className="text-[11px] font-medium text-muted-foreground">
                        Total Received
                      </div>
                      <div className="mt-1 font-mono text-base font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
                        {formatINR(selectedMetrics.totalReceived)}
                      </div>
                    </div>
                    <div className="p-4">
                      <div className="text-[11px] font-medium text-muted-foreground">
                        Net Position
                      </div>
                      <div
                        className={`mt-1 font-mono text-base font-semibold tabular-nums ${
                          selectedMetrics.netFlow >= 0
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : 'text-foreground'
                        }`}
                      >
                        {selectedMetrics.netFlow >= 0 ? '+' : ''}
                        {formatINR(selectedMetrics.netFlow)}
                      </div>
                    </div>
                    <div className="p-4">
                      <div className="text-[11px] font-medium text-muted-foreground">
                        Transactions
                      </div>
                      <div className="mt-1 font-mono text-base font-semibold tabular-nums text-foreground">
                        {selectedMetrics.transactionCount}
                      </div>
                      {selectedMetrics.lastTransactionDate && (
                        <div className="text-[11px] text-muted-foreground">
                          Last: {formatDateDisplay(selectedMetrics.lastTransactionDate)}
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Personal Ledger Classification Breakdown (Actual Expense, Income, Loan Receivables) */}
                  {selectedEntityAccounting && (
                    <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 border-t border-border bg-secondary/25 px-4 py-2.5 text-xs">
                      <span className="text-muted-foreground">
                        Actual Expense:{' '}
                        <strong className="font-mono tabular-nums text-foreground">
                          {formatINR(selectedEntityAccounting.actualExpense)}
                        </strong>
                      </span>
                      <span className="text-muted-foreground">
                        Actual Income:{' '}
                        <strong className="font-mono tabular-nums text-emerald-600 dark:text-emerald-400">
                          {formatINR(selectedEntityAccounting.actualIncome)}
                        </strong>
                      </span>
                      {(selectedEntityAccounting.totalLent > 0 ||
                        selectedEntityAccounting.principalRecovered > 0 ||
                        selectedEntityAccounting.loanInterestEarned > 0) && (
                        <>
                          <span className="text-muted-foreground">
                            Money Lent:{' '}
                            <strong className="font-mono tabular-nums text-foreground">
                              {formatINR(selectedEntityAccounting.totalLent)}
                            </strong>
                          </span>
                          <span className="text-muted-foreground">
                            Principal Recovered:{' '}
                            <strong className="font-mono tabular-nums text-emerald-600 dark:text-emerald-400">
                              {formatINR(selectedEntityAccounting.principalRecovered)}
                            </strong>
                          </span>
                          <span className="text-muted-foreground">
                            Interest Received:{' '}
                            <strong className="font-mono tabular-nums text-emerald-600 dark:text-emerald-400">
                              {formatINR(selectedEntityAccounting.loanInterestEarned)}
                            </strong>
                          </span>
                          <span className="text-muted-foreground">
                            Outstanding Receivable:{' '}
                            <strong className="font-mono tabular-nums text-primary">
                              {formatINR(selectedEntityAccounting.outstandingLoan)}
                            </strong>
                          </span>
                        </>
                      )}
                    </div>
                  )}
                </Card>

                {/* Monthly / Yearly Payment Trend Chart */}
                {renderTrendChart(
                  selectedMetrics.monthlyTrend,
                  selectedMetrics.yearlyTrend,
                  trendMode,
                  setTrendMode
                )}

                {/* Bank-wise Payment Breakdown */}
                <Card>
                  <CardHeader className="pb-2">
                    <CardTitle className="text-sm">Bank-wise Payment Breakdown</CardTitle>
                    <CardDescription className="text-xs">
                      Consolidated totals split by each of your bank accounts
                    </CardDescription>
                  </CardHeader>
                  <CardContent className="p-0">
                    {selectedMetrics.bankBreakdown.length === 0 ? (
                      <div className="border-t border-border p-6 text-center text-xs text-muted-foreground">
                        No matched transactions yet. Add aliases or UPI IDs below to link historical transfers.
                      </div>
                    ) : (
                      <div className="overflow-x-auto border-t border-border">
                        <table className="w-full text-left text-xs">
                          <thead className="border-b border-border bg-secondary/40 text-muted-foreground">
                            <tr>
                              <th className="px-4 py-2.5 font-medium">Bank Account</th>
                              <th className="px-4 py-2.5 text-right font-medium">Txns</th>
                              <th className="px-4 py-2.5 text-right font-medium">Total Sent</th>
                              <th className="px-4 py-2.5 text-right font-medium">Total Received</th>
                              <th className="px-4 py-2.5 text-right font-medium">Net</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-border">
                            {selectedMetrics.bankBreakdown.map((b) => {
                              const net = b.received - b.paid;
                              return (
                                <tr key={b.accountId}>
                                  <td className="px-4 py-2.5">
                                    <div className="font-medium text-foreground">{b.accountName}</div>
                                    <div className="text-[11px] text-muted-foreground">{b.bankName}</div>
                                  </td>
                                  <td className="px-4 py-2.5 text-right font-mono tabular-nums text-muted-foreground">
                                    {b.count}
                                  </td>
                                  <td className="px-4 py-2.5 text-right font-mono tabular-nums text-foreground">
                                    {formatINR(b.paid)}
                                  </td>
                                  <td className="px-4 py-2.5 text-right font-mono tabular-nums text-emerald-600 dark:text-emerald-400">
                                    {formatINR(b.received)}
                                  </td>
                                  <td className="px-4 py-2.5 text-right font-mono tabular-nums text-foreground">
                                    {net >= 0 ? '+' : ''}
                                    {formatINR(net)}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </CardContent>
                </Card>

                {/* Inline Alias, UPI ID & Bank Account Identifier Management */}
                <Card>
                  <CardHeader className="pb-2">
                    <CardTitle className="text-sm">
                      Linked Aliases, UPI IDs &amp; Account Identifiers
                    </CardTitle>
                    <CardDescription className="text-xs">
                      Add or remove identifiers anytime — matching historical transactions automatically update without altering original narrations.
                    </CardDescription>
                  </CardHeader>
                  <CardContent>
                    <div className="grid grid-cols-1 gap-5 md:grid-cols-3">
                      {/* Column 1: Aliases */}
                      <div className="space-y-2">
                        <div className="text-xs font-medium text-foreground">
                          Name Aliases ({selectedMetrics.entity.aliases.length})
                        </div>
                        <div className="divide-y divide-border rounded-md border border-border text-xs">
                          {selectedMetrics.entity.aliases.map((a) => (
                            <div key={a} className="flex items-center justify-between gap-2 px-2.5 py-1.5">
                              <span className="truncate font-mono text-foreground" title={a}>
                                {a}
                              </span>
                              <button
                                type="button"
                                onClick={() => handleRemoveInlineAlias(a)}
                                className="shrink-0 text-muted-foreground hover:text-destructive cursor-pointer"
                                aria-label={`Remove alias ${a}`}
                              >
                                <X className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          ))}
                        </div>
                        <div className="flex items-center gap-1.5">
                          <Input
                            value={inlineAlias}
                            onChange={(e) => setInlineAlias(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                handleAddInlineAlias();
                              }
                            }}
                            placeholder="Add alias (e.g. Maya Nk)"
                            className="h-7 text-xs"
                          />
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="h-7 px-2"
                            onClick={handleAddInlineAlias}
                            disabled={!inlineAlias.trim()}
                          >
                            <Plus className="h-3.5 w-3.5" />
                          </Button>
                        </div>
                      </div>

                      {/* Column 2: UPI IDs */}
                      <div className="space-y-2">
                        <div className="text-xs font-medium text-foreground">
                          UPI IDs ({selectedMetrics.entity.upiIds.length})
                        </div>
                        <div className="divide-y divide-border rounded-md border border-border text-xs">
                          {selectedMetrics.entity.upiIds.length === 0 ? (
                            <div className="px-2.5 py-2 text-muted-foreground">None linked</div>
                          ) : (
                            selectedMetrics.entity.upiIds.map((u) => (
                              <div key={u} className="flex items-center justify-between gap-2 px-2.5 py-1.5">
                                <span className="truncate font-mono text-foreground" title={u}>
                                  {u}
                                </span>
                                <button
                                  type="button"
                                  onClick={() => handleRemoveInlineUpi(u)}
                                  className="shrink-0 text-muted-foreground hover:text-destructive cursor-pointer"
                                  aria-label={`Remove UPI ${u}`}
                                >
                                  <X className="h-3.5 w-3.5" />
                                </button>
                              </div>
                            ))
                          )}
                        </div>
                        {/* Auto-discovered UPI IDs from linked transactions not yet saved explicitly */}
                        {selectedMetrics.discoveredUpiIds
                          .filter(
                            (u) =>
                              !selectedMetrics.entity.upiIds.some(
                                (saved) => saved.toLowerCase() === u.toLowerCase()
                              )
                          )
                          .map((u) => (
                            <div
                              key={u}
                              className="flex items-center justify-between gap-1 text-[11px] text-muted-foreground"
                            >
                              <span className="truncate font-mono">Found: {u}</span>
                              <button
                                type="button"
                                onClick={() => handleAddInlineUpi(u)}
                                className="shrink-0 font-medium text-primary hover:underline cursor-pointer"
                              >
                                + Link
                              </button>
                            </div>
                          ))}
                        <div className="flex items-center gap-1.5">
                          <Input
                            value={inlineUpi}
                            onChange={(e) => setInlineUpi(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                handleAddInlineUpi();
                              }
                            }}
                            placeholder="Add UPI ID"
                            className="h-7 font-mono text-xs"
                          />
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="h-7 px-2"
                            onClick={() => handleAddInlineUpi()}
                            disabled={!inlineUpi.trim()}
                          >
                            <Plus className="h-3.5 w-3.5" />
                          </Button>
                        </div>
                      </div>

                      {/* Column 3: Bank Account Identifiers */}
                      <div className="space-y-2">
                        <div className="text-xs font-medium text-foreground">
                          Account Identifiers ({(selectedMetrics.entity.accountIdentifiers || []).length})
                        </div>
                        <div className="divide-y divide-border rounded-md border border-border text-xs">
                          {(selectedMetrics.entity.accountIdentifiers || []).length === 0 ? (
                            <div className="px-2.5 py-2 text-muted-foreground">None linked</div>
                          ) : (
                            (selectedMetrics.entity.accountIdentifiers || []).map((acc) => (
                              <div key={acc} className="flex items-center justify-between gap-2 px-2.5 py-1.5">
                                <span className="truncate font-mono text-foreground" title={acc}>
                                  {acc}
                                </span>
                                <button
                                  type="button"
                                  onClick={() => handleRemoveInlineAccount(acc)}
                                  className="shrink-0 text-muted-foreground hover:text-destructive cursor-pointer"
                                  aria-label={`Remove account ${acc}`}
                                >
                                  <X className="h-3.5 w-3.5" />
                                </button>
                              </div>
                            ))
                          )}
                        </div>
                        {selectedMetrics.discoveredAccountIdentifiers
                          .filter(
                            (acc) =>
                              !(selectedMetrics.entity.accountIdentifiers || []).some(
                                (saved) => saved.toUpperCase() === acc.toUpperCase()
                              )
                          )
                          .map((acc) => (
                            <div
                              key={acc}
                              className="flex items-center justify-between gap-1 text-[11px] text-muted-foreground"
                            >
                              <span className="truncate font-mono">Found: {acc}</span>
                              <button
                                type="button"
                                onClick={() => handleAddInlineAccount(acc)}
                                className="shrink-0 font-medium text-primary hover:underline cursor-pointer"
                              >
                                + Link
                              </button>
                            </div>
                          ))}
                        <div className="flex items-center gap-1.5">
                          <Input
                            value={inlineAccount}
                            onChange={(e) => setInlineAccount(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                handleAddInlineAccount();
                              }
                            }}
                            placeholder="Add A/C or IFSC/Acct"
                            className="h-7 font-mono text-xs"
                          />
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="h-7 px-2"
                            onClick={() => handleAddInlineAccount()}
                            disabled={!inlineAccount.trim()}
                          >
                            <Plus className="h-3.5 w-3.5" />
                          </Button>
                        </div>
                      </div>
                    </div>
                  </CardContent>
                </Card>

                {/* Complete Consolidated Transaction History */}
                <Card>
                  <CardHeader className="flex flex-col gap-2 pb-2 sm:flex-row sm:items-center sm:justify-between">
                    <div>
                      <CardTitle className="text-sm">
                        Complete Transaction History ({filteredProfileTxs.length})
                      </CardTitle>
                      <CardDescription className="text-xs">
                        Original bank narrations and UPI IDs preserved verbatim
                      </CardDescription>
                    </div>
                    <div className="flex items-center gap-2">
                      <div className="relative w-44">
                        <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-muted-foreground" />
                        <Input
                          value={profileTxSearch}
                          onChange={(e) => setProfileTxSearch(e.target.value)}
                          placeholder="Search history..."
                          className="h-7 pl-8 text-xs"
                        />
                      </div>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-7 text-xs whitespace-nowrap"
                        onClick={() => onDrillDown({ entityId: selectedMetrics.entity.id })}
                      >
                        Open in Ledger
                        <ArrowUpRight className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  </CardHeader>
                  <CardContent className="p-0">
                    {filteredProfileTxs.length === 0 ? (
                      <div className="border-t border-border p-8 text-center text-xs text-muted-foreground">
                        No matching transactions found.
                      </div>
                    ) : (
                      <div className="max-h-96 divide-y divide-border overflow-y-auto border-t border-border text-xs">
                        {filteredProfileTxs.map((tx) => (
                          <div
                            key={tx.id}
                            className="flex items-start justify-between gap-4 px-5 py-2.5"
                          >
                            <div className="min-w-0">
                              <div className="truncate font-medium text-foreground">
                                {tx.description}
                              </div>
                              <div className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">
                                {formatDateDisplay(tx.date)} · {tx.bankName} · Raw: {tx.beneficiary}
                                {tx.upiId ? ` · ${tx.upiId}` : ''}
                              </div>
                              <div
                                className="mt-0.5 truncate font-mono text-[10px] text-muted-foreground/80"
                                title={tx.originalNarration}
                              >
                                {tx.originalNarration}
                              </div>
                            </div>
                            <div
                              className={`shrink-0 font-mono font-medium tabular-nums ${
                                tx.credit > 0
                                  ? 'text-emerald-600 dark:text-emerald-400'
                                  : 'text-foreground'
                              }`}
                            >
                              {tx.credit > 0 ? `+${formatINR(tx.credit)}` : `-${formatINR(tx.debit)}`}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </CardContent>
                </Card>
              </>
            ) : selectedUnlinked ? (
              /* Unlinked Beneficiary Quick Inspection Panel */
              <Card>
                <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                  <div>
                    <CardTitle className="text-lg">{selectedUnlinked.beneficiary}</CardTitle>
                    <CardDescription className="mt-1">
                      Unlinked beneficiary extracted from statements · Promote to a canonical profile or merge with other aliases
                    </CardDescription>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      size="sm"
                      onClick={() => openCreateEntityModal(selectedUnlinked)}
                      className="whitespace-nowrap"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      Create Profile
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => openMergeWithIds([`unlinked:${selectedUnlinked.key}`])}
                      className="whitespace-nowrap"
                    >
                      <GitMerge className="h-3.5 w-3.5" />
                      Merge With Others
                    </Button>
                  </div>
                </CardHeader>

                <div className="grid grid-cols-3 divide-x divide-border border-y border-border">
                  <div className="p-4">
                    <div className="text-[11px] text-muted-foreground">Total Sent</div>
                    <div className="mt-1 font-mono text-base font-semibold tabular-nums text-foreground">
                      {formatINR(selectedUnlinked.totalPaid)}
                    </div>
                  </div>
                  <div className="p-4">
                    <div className="text-[11px] text-muted-foreground">Total Received</div>
                    <div className="mt-1 font-mono text-base font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
                      {formatINR(selectedUnlinked.totalReceived)}
                    </div>
                  </div>
                  <div className="p-4">
                    <div className="text-[11px] text-muted-foreground">Transactions</div>
                    <div className="mt-1 font-mono text-base font-semibold tabular-nums text-foreground">
                      {selectedUnlinked.count}
                    </div>
                  </div>
                </div>

                <CardContent className="space-y-4 pt-4">
                  {(selectedUnlinked.upiIds.length > 0 ||
                    selectedUnlinked.accountIdentifiers.length > 0) && (
                    <div className="text-xs text-muted-foreground space-y-1">
                      {selectedUnlinked.upiIds.length > 0 && (
                        <div>
                          UPI IDs:{' '}
                          <span className="font-mono text-foreground">
                            {selectedUnlinked.upiIds.join(' · ')}
                          </span>
                        </div>
                      )}
                      {selectedUnlinked.accountIdentifiers.length > 0 && (
                        <div>
                          Account Identifiers:{' '}
                          <span className="font-mono text-foreground">
                            {selectedUnlinked.accountIdentifiers.join(' · ')}
                          </span>
                        </div>
                      )}
                    </div>
                  )}

                  <div className="max-h-96 divide-y divide-border overflow-y-auto rounded-md border border-border text-xs">
                    {selectedUnlinkedTransactions.map((tx) => (
                      <div key={tx.id} className="flex items-start justify-between gap-4 px-4 py-2.5">
                        <div className="min-w-0">
                          <div className="truncate font-medium text-foreground">{tx.description}</div>
                          <div className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">
                            {formatDateDisplay(tx.date)} · {tx.bankName}
                            {tx.upiId ? ` · ${tx.upiId}` : ''}
                          </div>
                        </div>
                        <div
                          className={`shrink-0 font-mono font-medium tabular-nums ${
                            tx.credit > 0
                              ? 'text-emerald-600 dark:text-emerald-400'
                              : 'text-foreground'
                          }`}
                        >
                          {tx.credit > 0 ? `+${formatINR(tx.credit)}` : `-${formatINR(tx.debit)}`}
                        </div>
                      </div>
                    ))}
                  </div>
                </CardContent>
              </Card>
            ) : (
              <Card>
                <CardContent className="py-16 text-center text-sm text-muted-foreground">
                  Select a beneficiary on the left to inspect their consolidated history, or check multiple names to merge them.
                </CardContent>
              </Card>
            )}
          </div>
        </div>
      )}

      {/* =================================================================== */}
      {/* TAB 2: SMART SUGGESTED DUPLICATES (USER CONFIRMATION REQUIRED)      */}
      {/* =================================================================== */}
      {activeTab === 'duplicates' && (
        <div className="space-y-4">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <h2 className="font-display text-base font-semibold text-foreground">
                Suggested Duplicate Identities
              </h2>
              <p className="text-xs text-muted-foreground">
                Detected across similar names, space/prefix variations, UPI IDs, and account numbers. finTrack never auto-merges without your confirmation.
              </p>
            </div>
            {dismissedDuplicatePairs.size > 0 && (
              <Button
                variant="outline"
                size="sm"
                onClick={handleRestoreDismissed}
                className="h-8 text-xs whitespace-nowrap"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                Restore Dismissed ({dismissedDuplicatePairs.size})
              </Button>
            )}
          </div>

          {duplicateSuggestions.length === 0 ? (
            <Card>
              <CardContent className="flex flex-col items-center py-14 text-center">
                <Check className="h-8 w-8 text-primary" />
                <div className="mt-3 text-sm font-semibold text-foreground">
                  No unreviewed duplicate identities found
                </div>
                <p className="mt-1 max-w-md text-xs text-muted-foreground">
                  All closely matching beneficiary names, UPI IDs, and account identifiers are either consolidated or reviewed. You can still select and merge any beneficiaries manually anytime.
                </p>
                <Button
                  variant="outline"
                  size="sm"
                  className="mt-4"
                  onClick={() => openMergeWithIds([])}
                >
                  <GitMerge className="h-3.5 w-3.5" />
                  Open Manual Merge Tool
                </Button>
              </CardContent>
            </Card>
          ) : (
            <div className="space-y-4">
              {duplicateSuggestions.map((cluster) => (
                <Card key={cluster.clusterId} className="overflow-hidden">
                  <CardHeader className="flex flex-col gap-3 pb-3 sm:flex-row sm:items-start sm:justify-between">
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <CardTitle className="text-base">{cluster.suggestedName}</CardTitle>
                        <span className="font-mono text-xs font-medium text-primary tabular-nums">
                          {cluster.confidenceScore}% match
                        </span>
                        <span className="text-xs text-muted-foreground">
                          · {cluster.items.length} identities · {cluster.combinedTxCount} txns ·{' '}
                          <span className="font-mono tabular-nums text-foreground">
                            {formatINR(cluster.combinedPaid + cluster.combinedReceived, false)}
                          </span>{' '}
                          volume
                        </span>
                      </div>
                      <div className="mt-1.5 text-xs text-muted-foreground">
                        {cluster.matchReasons.join(' · ')}
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-2">
                      <Button
                        size="sm"
                        onClick={() => openMergeFromCluster(cluster)}
                        className="h-8 text-xs whitespace-nowrap"
                      >
                        <GitMerge className="h-3.5 w-3.5" />
                        Review &amp; Merge
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => handleDismissCluster(cluster)}
                        className="h-8 text-xs whitespace-nowrap"
                      >
                        Dismiss
                      </Button>
                    </div>
                  </CardHeader>

                  <div className="overflow-x-auto border-t border-border">
                    <table className="w-full text-left text-xs">
                      <thead className="border-b border-border bg-secondary/40 text-muted-foreground">
                        <tr>
                          <th className="px-4 py-2 font-medium">Detected Identity</th>
                          <th className="px-4 py-2 font-medium">Status</th>
                          <th className="px-4 py-2 font-medium">UPI / Account Identifiers</th>
                          <th className="px-4 py-2 text-right font-medium">Txns</th>
                          <th className="px-4 py-2 text-right font-medium">Sent</th>
                          <th className="px-4 py-2 text-right font-medium">Received</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-border">
                        {cluster.items.map((item) => (
                          <tr key={item.id}>
                            <td className="px-4 py-2 font-medium text-foreground">{item.label}</td>
                            <td className="px-4 py-2 text-muted-foreground">
                              {item.kind === 'entity' ? 'Tracked Profile' : 'Unlinked Name'}
                            </td>
                            <td className="px-4 py-2 font-mono text-[11px] text-muted-foreground">
                              {[...item.upiIds, ...item.accountIdentifiers].join(', ') || '—'}
                            </td>
                            <td className="px-4 py-2 text-right font-mono tabular-nums text-muted-foreground">
                              {item.txCount}
                            </td>
                            <td className="px-4 py-2 text-right font-mono tabular-nums text-foreground">
                              {item.totalPaid > 0 ? formatINR(item.totalPaid) : '—'}
                            </td>
                            <td className="px-4 py-2 text-right font-mono tabular-nums text-emerald-600 dark:text-emerald-400">
                              {item.totalReceived > 0 ? formatINR(item.totalReceived) : '—'}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </Card>
              ))}
            </div>
          )}
        </div>
      )}

      {/* =================================================================== */}
      {/* TAB 3: FAMILY & CONTACT GROUPS (COMBINED + MEMBER BREAKDOWN)        */}
      {/* =================================================================== */}
      {activeTab === 'groups' && (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
          {/* Left Rail: Group List */}
          <Card className="overflow-hidden lg:col-span-4">
            <div className="flex items-center justify-between border-b border-border px-4 py-3">
              <div className="text-xs font-semibold text-foreground">
                Contact Groups ({contactGroups.length})
              </div>
              <Button
                variant="outline"
                size="sm"
                className="h-7 text-xs"
                onClick={() => {
                  setEditingGroup(null);
                  setGroupModalOpen(true);
                }}
              >
                <Plus className="h-3.5 w-3.5" />
                Create
              </Button>
            </div>
            <div className="divide-y divide-border">
              {groupMetricsList.length === 0 ? (
                <div className="p-8 text-center text-xs text-muted-foreground">
                  No family or contact groups yet. Create a group (e.g. &quot;Mayank Jain Family&quot;) to view combined spending while preserving individual member records.
                </div>
              ) : (
                groupMetricsList.map((gm) => {
                  const active = selectedGroupMetrics?.group.id === gm.group.id;
                  return (
                    <button
                      key={gm.group.id}
                      type="button"
                      onClick={() => setSelectedGroupId(gm.group.id)}
                      className={`flex w-full items-start justify-between gap-2 px-4 py-3 text-left transition-colors cursor-pointer ${
                        active ? 'bg-accent/60' : 'hover:bg-secondary/35'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <Users className="h-3.5 w-3.5 shrink-0 text-primary" />
                          <span className="truncate text-sm font-medium text-foreground">
                            {gm.group.name}
                          </span>
                        </div>
                        <div className="mt-0.5 text-[11px] capitalize text-muted-foreground">
                          {gm.group.groupType} · {gm.members.length} member
                          {gm.members.length === 1 ? '' : 's'} · {gm.transactionCount} txns
                        </div>
                      </div>
                      <div className="shrink-0 text-right font-mono text-xs tabular-nums">
                        <div className="font-medium text-foreground">
                          {formatCompactINR(gm.totalPaid)}
                        </div>
                        {gm.totalReceived > 0 && (
                          <div className="text-[11px] text-emerald-600 dark:text-emerald-400">
                            +{formatCompactINR(gm.totalReceived)}
                          </div>
                        )}
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </Card>

          {/* Right Workspace: Consolidated Group Profile */}
          <div className="space-y-5 lg:col-span-8">
            {selectedGroupMetrics ? (
              <>
                <Card>
                  <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                    <div>
                      <div className="flex items-center gap-2">
                        <CardTitle className="text-lg">{selectedGroupMetrics.group.name}</CardTitle>
                        <span className="text-xs capitalize text-muted-foreground">
                          · {selectedGroupMetrics.group.groupType} Group
                        </span>
                      </div>
                      {selectedGroupMetrics.group.notes && (
                        <CardDescription className="mt-1">
                          {selectedGroupMetrics.group.notes}
                        </CardDescription>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button
                        variant="outline"
                        size="sm"
                        className="h-8 text-xs whitespace-nowrap"
                        onClick={() => {
                          setEditingGroup(selectedGroupMetrics.group);
                          setGroupModalOpen(true);
                        }}
                      >
                        <Edit3 className="h-3.5 w-3.5" />
                        Manage Members
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        className="h-8 text-xs whitespace-nowrap"
                        onClick={() => onDrillDown({ groupId: selectedGroupMetrics.group.id })}
                      >
                        Open in Ledger
                        <ArrowUpRight className="h-3.5 w-3.5" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-8 w-8 text-muted-foreground hover:text-destructive"
                        onClick={() => handleDeleteGroup(selectedGroupMetrics.group)}
                        aria-label="Delete group"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  </CardHeader>

                  {/* 4-Metric Group KPI Strip */}
                  <div className="grid grid-cols-2 divide-y divide-border border-t border-border sm:grid-cols-4 sm:divide-x sm:divide-y-0">
                    <div className="p-4">
                      <div className="text-[11px] text-muted-foreground">Combined Sent</div>
                      <div className="mt-1 font-mono text-base font-semibold tabular-nums text-foreground">
                        {formatINR(selectedGroupMetrics.totalPaid)}
                      </div>
                    </div>
                    <div className="p-4">
                      <div className="text-[11px] text-muted-foreground">Combined Received</div>
                      <div className="mt-1 font-mono text-base font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
                        {formatINR(selectedGroupMetrics.totalReceived)}
                      </div>
                    </div>
                    <div className="p-4">
                      <div className="text-[11px] text-muted-foreground">Combined Net</div>
                      <div
                        className={`mt-1 font-mono text-base font-semibold tabular-nums ${
                          selectedGroupMetrics.netFlow >= 0
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : 'text-foreground'
                        }`}
                      >
                        {selectedGroupMetrics.netFlow >= 0 ? '+' : ''}
                        {formatINR(selectedGroupMetrics.netFlow)}
                      </div>
                    </div>
                    <div className="p-4">
                      <div className="text-[11px] text-muted-foreground">Members / Txns</div>
                      <div className="mt-1 font-mono text-base font-semibold tabular-nums text-foreground">
                        {selectedGroupMetrics.members.length} · {selectedGroupMetrics.transactionCount}
                      </div>
                    </div>
                  </div>
                </Card>

                {/* Individual Member Breakdown (Preserves separate member history!) */}
                <Card>
                  <CardHeader className="pb-2">
                    <CardTitle className="text-sm">Individual Member Breakdown</CardTitle>
                    <CardDescription className="text-xs">
                      Separate financial records preserved per member — click any member to open their individual profile
                    </CardDescription>
                  </CardHeader>
                  <CardContent className="space-y-4">
                    {selectedGroupMetrics.memberBreakdown.length === 0 ? (
                      <div className="py-6 text-center text-xs text-muted-foreground">
                        No members assigned yet. Click &quot;Manage Members&quot; above to add people to this group.
                      </div>
                    ) : (
                      <>
                        <div className="overflow-x-auto rounded-md border border-border">
                          <table className="w-full text-left text-xs">
                            <thead className="border-b border-border bg-secondary/40 text-muted-foreground">
                              <tr>
                                <th className="px-4 py-2.5 font-medium">Member</th>
                                <th className="px-4 py-2.5 text-right font-medium">Txns</th>
                                <th className="px-4 py-2.5 text-right font-medium">Sent</th>
                                <th className="px-4 py-2.5 text-right font-medium">Received</th>
                                <th className="px-4 py-2.5 text-right font-medium">Net</th>
                                <th className="px-4 py-2.5 text-right font-medium">Share of Sent</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-border">
                              {selectedGroupMetrics.memberBreakdown.map((mb) => {
                                const share =
                                  selectedGroupMetrics.totalPaid > 0
                                    ? Math.round((mb.totalPaid / selectedGroupMetrics.totalPaid) * 100)
                                    : 0;
                                return (
                                  <tr
                                    key={mb.entity.id}
                                    className="transition-colors hover:bg-secondary/35"
                                  >
                                    <td className="px-4 py-2.5">
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setSelectedEntityId(mb.entity.id);
                                          setSelectedUnlinkedKey('');
                                          setActiveTab('directory');
                                        }}
                                        className="font-medium text-primary hover:underline cursor-pointer"
                                      >
                                        {mb.entity.name}
                                      </button>
                                      <div className="text-[11px] text-muted-foreground">
                                        {mb.entity.aliases.length} alias
                                        {mb.entity.aliases.length === 1 ? '' : 'es'}
                                      </div>
                                    </td>
                                    <td className="px-4 py-2.5 text-right font-mono tabular-nums text-muted-foreground">
                                      {mb.transactionCount}
                                    </td>
                                    <td className="px-4 py-2.5 text-right font-mono tabular-nums text-foreground">
                                      {formatINR(mb.totalPaid)}
                                    </td>
                                    <td className="px-4 py-2.5 text-right font-mono tabular-nums text-emerald-600 dark:text-emerald-400">
                                      {formatINR(mb.totalReceived)}
                                    </td>
                                    <td className="px-4 py-2.5 text-right font-mono tabular-nums text-foreground">
                                      {mb.netFlow >= 0 ? '+' : ''}
                                      {formatINR(mb.netFlow)}
                                    </td>
                                    <td className="px-4 py-2.5 text-right font-mono tabular-nums text-muted-foreground">
                                      {share}%
                                    </td>
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                        </div>

                        {selectedGroupMetrics.memberBreakdown.length > 1 && (
                          <div className="h-44 w-full">
                            <ResponsiveContainer width="100%" height="100%">
                              <BarChart
                                data={selectedGroupMetrics.memberBreakdown.map((mb) => ({
                                  name: mb.entity.name,
                                  paid: mb.totalPaid,
                                  received: mb.totalReceived,
                                }))}
                                layout="vertical"
                                margin={{ top: 4, right: 16, left: 10, bottom: 4 }}
                              >
                                <CartesianGrid
                                  strokeDasharray="3 3"
                                  stroke="var(--border)"
                                  horizontal={false}
                                />
                                <XAxis
                                  type="number"
                                  tickFormatter={(v) => formatCompactINR(v)}
                                  tick={{ fontSize: 11, fill: 'var(--muted-foreground)' }}
                                  axisLine={false}
                                  tickLine={false}
                                />
                                <YAxis
                                  type="category"
                                  dataKey="name"
                                  width={130}
                                  tick={{ fontSize: 12, fill: 'var(--foreground)' }}
                                  axisLine={false}
                                  tickLine={false}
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
                                    String(name) === 'paid' ? 'Sent' : 'Received',
                                  ]}
                                />
                                <Bar dataKey="paid" fill="#475569" radius={[0, 3, 3, 0]} maxBarSize={16} />
                                <Bar
                                  dataKey="received"
                                  fill="#00a878"
                                  radius={[0, 3, 3, 0]}
                                  maxBarSize={16}
                                />
                              </BarChart>
                            </ResponsiveContainer>
                          </div>
                        )}
                      </>
                    )}
                  </CardContent>
                </Card>

                {/* Group Monthly / Yearly Trend */}
                {renderTrendChart(
                  selectedGroupMetrics.monthlyTrend,
                  selectedGroupMetrics.yearlyTrend,
                  groupTrendMode,
                  setGroupTrendMode
                )}

                {/* Combined Group Transactions */}
                <Card>
                  <CardHeader className="pb-2">
                    <CardTitle className="text-sm">
                      Combined Group Transaction History ({selectedGroupMetrics.transactions.length})
                    </CardTitle>
                  </CardHeader>
                  <CardContent className="p-0">
                    {selectedGroupMetrics.transactions.length === 0 ? (
                      <div className="border-t border-border p-8 text-center text-xs text-muted-foreground">
                        No transactions recorded across group members yet.
                      </div>
                    ) : (
                      <div className="max-h-80 divide-y divide-border overflow-y-auto border-t border-border text-xs">
                        {selectedGroupMetrics.transactions.map((tx) => {
                          const member = tx.entityId ? entityMap.get(tx.entityId) : undefined;
                          return (
                            <div
                              key={tx.id}
                              className="flex items-start justify-between gap-4 px-5 py-2.5"
                            >
                              <div className="min-w-0">
                                <div className="truncate font-medium text-foreground">
                                  {member?.name || tx.beneficiary}{' '}
                                  <span className="font-normal text-muted-foreground">
                                    · {tx.description}
                                  </span>
                                </div>
                                <div className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">
                                  {formatDateDisplay(tx.date)} · {tx.bankName}
                                  {tx.upiId ? ` · ${tx.upiId}` : ''}
                                </div>
                              </div>
                              <div
                                className={`shrink-0 font-mono font-medium tabular-nums ${
                                  tx.credit > 0
                                    ? 'text-emerald-600 dark:text-emerald-400'
                                    : 'text-foreground'
                                }`}
                              >
                                {tx.credit > 0
                                  ? `+${formatINR(tx.credit)}`
                                  : `-${formatINR(tx.debit)}`}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </CardContent>
                </Card>
              </>
            ) : (
              <Card>
                <CardContent className="flex flex-col items-center py-16 text-center">
                  <Users className="h-8 w-8 text-muted-foreground" />
                  <div className="mt-3 text-sm font-semibold text-foreground">
                    Organize Related People into Family or Contact Groups
                  </div>
                  <p className="mt-1 max-w-md text-xs text-muted-foreground">
                    Create a parent group such as &quot;Mayank Jain Family&quot; and assign individual members to see combined cash flow alongside separate member-wise breakdowns.
                  </p>
                  <Button
                    size="sm"
                    className="mt-4"
                    onClick={() => {
                      setEditingGroup(null);
                      setGroupModalOpen(true);
                    }}
                  >
                    <FolderPlus className="h-3.5 w-3.5" />
                    Create First Group
                  </Button>
                </CardContent>
              </Card>
            )}
          </div>
        </div>
      )}

      {/* =================================================================== */}
      {/* TAB 4: MERGE HISTORY & UNDO                                         */}
      {/* =================================================================== */}
      {activeTab === 'history' && (
        <Card>
          <CardHeader>
            <div className="flex items-center gap-2">
              <History className="h-4 w-4 text-primary" />
              <CardTitle className="text-base">Merge Audit Log &amp; Undo</CardTitle>
            </div>
            <CardDescription className="text-xs">
              Every consolidation stores a complete pre-merge snapshot locally in IndexedDB. Undo any merge to restore prior identities and transaction links cleanly.
            </CardDescription>
          </CardHeader>
          <CardContent className="p-0">
            {sortedMergeHistory.length === 0 ? (
              <div className="border-t border-border py-12 text-center text-xs text-muted-foreground">
                No merges performed yet. When you consolidate duplicate identities, reversible merge records will appear here.
              </div>
            ) : (
              <div className="divide-y divide-border border-t border-border text-xs">
                {sortedMergeHistory.map((rec) => {
                  const isUndone = Boolean(rec.undoneAt);
                  const mergedNames = [
                    ...rec.removedSourceEntities.map((s) => s.name),
                    ...rec.mergedUnlinkedLabels,
                  ];
                  return (
                    <div
                      key={rec.id}
                      className="flex flex-col gap-3 px-5 py-3.5 sm:flex-row sm:items-center sm:justify-between"
                    >
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-semibold text-foreground">
                            {rec.targetNameAfter}
                          </span>
                          <span className="text-muted-foreground">
                            · {rec.affectedTransactions.length} transactions linked
                          </span>
                          {isUndone && (
                            <span className="font-medium text-amber-600 dark:text-amber-400">
                              · Undone
                            </span>
                          )}
                        </div>
                        <div className="mt-1 text-muted-foreground">
                          Merged:{' '}
                          <span className="font-mono text-foreground">
                            {mergedNames.length > 0
                              ? mergedNames.join(', ')
                              : rec.addedAliases.join(', ') || rec.targetNameBefore}
                          </span>
                        </div>
                        <div className="mt-0.5 font-mono text-[11px] text-muted-foreground">
                          Merged on {formatDateDisplay(rec.mergedAt.slice(0, 10))}
                          {rec.undoneAt
                            ? ` · Reverted on ${formatDateDisplay(rec.undoneAt.slice(0, 10))}`
                            : ''}
                        </div>
                      </div>

                      <div className="shrink-0">
                        {isUndone ? (
                          <span className="text-[11px] text-muted-foreground">Reverted</span>
                        ) : (
                          <Button
                            variant="outline"
                            size="sm"
                            className="h-8 text-xs whitespace-nowrap"
                            disabled={undoBusyId === rec.id}
                            onClick={() => handleUndoMerge(rec)}
                          >
                            <Undo2 className="h-3.5 w-3.5" />
                            {undoBusyId === rec.id ? 'Undoing...' : 'Undo Merge'}
                          </Button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {/* =================================================================== */}
      {/* MODALS                                                              */}
      {/* =================================================================== */}

      {/* Add / Edit Beneficiary Profile Modal */}
      <Dialog open={editModalOpen} onOpenChange={setEditModalOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>
              {editingEntity ? `Edit ${editingEntity.name}` : 'Create Beneficiary Profile'}
            </DialogTitle>
            <DialogDescription>
              Link multiple bank aliases, UPI IDs, and account numbers to one canonical person or merchant.
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleSaveEntity} className="space-y-4">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div className="space-y-1.5 sm:col-span-2">
                <Label htmlFor="ent-name">Canonical Display Name</Label>
                <Input
                  id="ent-name"
                  value={formName}
                  onChange={(e) => setFormName(e.target.value)}
                  placeholder="e.g. Mayank Jain"
                  required
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="ent-type">Type</Label>
                <SelectNative
                  id="ent-type"
                  value={formType}
                  onChange={(e) => setFormType(e.target.value as Entity['entityType'])}
                >
                  <option value="person">Person</option>
                  <option value="merchant">Merchant</option>
                  <option value="institution">Institution</option>
                </SelectNative>
              </div>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="ent-aliases">Linked Name Aliases (comma or line separated)</Label>
              <Textarea
                id="ent-aliases"
                value={formAliases}
                onChange={(e) => setFormAliases(e.target.value)}
                placeholder="mayank jain, Mayank, Maya Nk"
                className="min-h-[68px] font-mono text-xs"
              />
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="ent-upis">UPI IDs (comma separated)</Label>
                <Input
                  id="ent-upis"
                  value={formUpis}
                  onChange={(e) => setFormUpis(e.target.value)}
                  placeholder="mayank@okaxis, mayank.j@ybl"
                  className="font-mono text-xs"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="ent-accs">Account Identifiers (comma separated)</Label>
                <Input
                  id="ent-accs"
                  value={formAccountIds}
                  onChange={(e) => setFormAccountIds(e.target.value)}
                  placeholder="SBIN0004321/001234567890"
                  className="font-mono text-xs"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="ent-group">Family / Contact Group</Label>
                <SelectNative
                  id="ent-group"
                  value={formGroupId}
                  onChange={(e) => setFormGroupId(e.target.value)}
                >
                  <option value="">None</option>
                  {contactGroups.map((g) => (
                    <option key={g.id} value={g.id}>
                      {g.name}
                    </option>
                  ))}
                </SelectNative>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="ent-cat">Default Category</Label>
                <SelectNative
                  id="ent-cat"
                  value={formCategoryId}
                  onChange={(e) => setFormCategoryId(e.target.value)}
                >
                  <option value="">None</option>
                  {categories.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </SelectNative>
              </div>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="ent-notes">Notes (Optional)</Label>
              <Input
                id="ent-notes"
                value={formNotes}
                onChange={(e) => setFormNotes(e.target.value)}
                placeholder="e.g. Friend, landlord, family member..."
              />
            </div>

            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setEditModalOpen(false)}>
                Cancel
              </Button>
              <Button type="submit">
                {editingEntity ? 'Update & Re-link' : 'Save & Link Transactions'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Merge Beneficiaries Modal */}
      <MergeBeneficiariesModal
        open={mergeModalOpen}
        onOpenChange={setMergeModalOpen}
        entities={entities}
        unlinkedList={unlinkedList}
        contactGroups={contactGroups}
        initialSelection={mergeInitialSelection}
        isDemoMode={isDemoMode}
        onMerged={(targetId) => {
          setCheckedMergeIds(new Set());
          setSelectedEntityId(targetId);
          setSelectedUnlinkedKey('');
          setActiveTab('directory');
        }}
      />

      {/* Split Identity Modal */}
      <SplitIdentityModal
        open={splitModalOpen}
        onOpenChange={setSplitModalOpen}
        entity={selectedMetrics?.entity || null}
        entityTransactions={selectedMetrics?.transactions || []}
        onSplitComplete={(newId) => {
          setSelectedEntityId(newId);
          setSelectedUnlinkedKey('');
        }}
      />

      {/* Family & Contact Group Modal */}
      <ContactGroupModal
        open={groupModalOpen}
        onOpenChange={setGroupModalOpen}
        editingGroup={editingGroup}
        entities={entities}
        contactGroups={contactGroups}
        isDemoMode={isDemoMode}
        onSaved={(grpId) => {
          setSelectedGroupId(grpId);
          setActiveTab('groups');
        }}
      />
    </div>
  );
}
