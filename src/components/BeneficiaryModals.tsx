import React, { useEffect, useMemo, useState } from 'react';
import { GitMerge, Plus, Search, Split, Users, X } from 'lucide-react';
import { toast } from 'sonner';
import type {
  ContactGroup,
  ContactGroupType,
  Entity,
  Transaction,
} from '../types/finance';
import {
  consolidateBeneficiaries,
  createOrUpdateContactGroup,
  doesTransactionMatchEntity,
  splitAliasesFromEntity,
  type DuplicateCandidateItem,
  type UnlinkedCounterparty,
} from '../lib/engine/entityEngine';
import { formatINR } from '../lib/utils';
import { Button } from './ui/button';
import { Input, Label, SelectNative, Textarea } from './ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from './ui/dialog';

export interface MergeInitialSelection {
  suggestedName?: string;
  suggestedEntityType?: 'person' | 'merchant' | 'institution';
  selectedCandidateIds: string[]; // 'ent:<id>' or 'unlinked:<key>'
}

interface MergeBeneficiariesModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  entities: Entity[];
  unlinkedList: UnlinkedCounterparty[];
  contactGroups: ContactGroup[];
  initialSelection?: MergeInitialSelection | null;
  isDemoMode: boolean;
  onMerged: (targetEntityId: string) => void;
}

export function MergeBeneficiariesModal({
  open,
  onOpenChange,
  entities,
  unlinkedList,
  contactGroups,
  initialSelection,
  isDemoMode,
  onMerged,
}: MergeBeneficiariesModalProps) {
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [pickerSearch, setPickerSearch] = useState('');
  const [canonicalName, setCanonicalName] = useState('');
  const [entityType, setEntityType] = useState<'person' | 'merchant' | 'institution'>('person');
  const [groupId, setGroupId] = useState('');
  const [aliases, setAliases] = useState<string[]>([]);
  const [upiIds, setUpiIds] = useState<string[]>([]);
  const [accountIds, setAccountIds] = useState<string[]>([]);
  const [newAliasInput, setNewAliasInput] = useState('');
  const [newUpiInput, setNewUpiInput] = useState('');
  const [newAccInput, setNewAccInput] = useState('');
  const [notes, setNotes] = useState('');
  const [saving, setSaving] = useState(false);

  // Build unified candidate catalog from tracked entities + unlinked counterparties
  const allCandidates = useMemo<DuplicateCandidateItem[]>(() => {
    const tracked: DuplicateCandidateItem[] = entities.map((e) => ({
      id: `ent:${e.id}`,
      kind: 'entity',
      entityId: e.id,
      label: e.name,
      entityType: e.entityType,
      aliases: e.aliases,
      upiIds: e.upiIds,
      accountIdentifiers: e.accountIdentifiers || [],
      sampleNarrations: [],
      txCount: 0,
      totalPaid: 0,
      totalReceived: 0,
      isDemo: Boolean(e.isDemo),
    }));
    const unlinked: DuplicateCandidateItem[] = unlinkedList.map((u) => ({
      id: `unlinked:${u.key}`,
      kind: 'unlinked',
      unlinkedKey: u.key,
      label: u.beneficiary,
      entityType: u.suggestedEntityType,
      aliases: [u.beneficiary],
      upiIds: u.upiIds,
      accountIdentifiers: u.accountIdentifiers,
      sampleNarrations: [u.sampleNarration],
      txCount: u.count,
      totalPaid: u.totalPaid,
      totalReceived: u.totalReceived,
      isDemo: isDemoMode,
    }));
    return [...tracked, ...unlinked];
  }, [entities, unlinkedList, isDemoMode]);

  const candidateMap = useMemo(
    () => new Map(allCandidates.map((c) => [c.id, c])),
    [allCandidates]
  );

  // Sync combined aliases/UPIs/account IDs whenever selection changes
  const recomputeCombinedFields = (nextIds: Set<string>, keepCurrentName: boolean) => {
    const chosen = Array.from(nextIds)
      .map((id) => candidateMap.get(id))
      .filter((c): c is DuplicateCandidateItem => Boolean(c));

    const aliasMap = new Map<string, string>();
    const upiSet = new Set<string>();
    const accSet = new Set<string>();

    for (const c of chosen) {
      for (const a of [c.label, ...c.aliases]) {
        const t = a.trim();
        if (t && !aliasMap.has(t.toLowerCase())) aliasMap.set(t.toLowerCase(), t);
      }
      for (const u of c.upiIds) {
        const t = u.trim().toLowerCase();
        if (t) upiSet.add(t);
      }
      for (const acc of c.accountIdentifiers) {
        const t = acc.trim().toUpperCase();
        if (t) accSet.add(t);
      }
    }

    setAliases(Array.from(aliasMap.values()));
    setUpiIds(Array.from(upiSet));
    setAccountIds(Array.from(accSet));

    if (!keepCurrentName && chosen.length > 0) {
      const trackedFirst = chosen.find((c) => c.kind === 'entity');
      const fallback = trackedFirst?.label || chosen[0].label;
      setCanonicalName(fallback);
      setEntityType(trackedFirst?.entityType || chosen[0].entityType);
      const existingEnt = trackedFirst?.entityId
        ? entities.find((e) => e.id === trackedFirst.entityId)
        : undefined;
      if (existingEnt?.groupId) setGroupId(existingEnt.groupId);
    }
  };

  useEffect(() => {
    if (!open) return;
    const initIds = new Set(initialSelection?.selectedCandidateIds || []);
    setSelectedIds(initIds);
    setPickerSearch('');
    setNewAliasInput('');
    setNewUpiInput('');
    setNewAccInput('');
    setNotes('');
    setGroupId('');

    const chosen = Array.from(initIds)
      .map((id) => candidateMap.get(id))
      .filter((c): c is DuplicateCandidateItem => Boolean(c));

    recomputeCombinedFields(initIds, false);

    if (initialSelection?.suggestedName) {
      setCanonicalName(initialSelection.suggestedName);
    }
    if (initialSelection?.suggestedEntityType) {
      setEntityType(initialSelection.suggestedEntityType);
    }
    const existingGroup = chosen
      .map((c) => (c.entityId ? entities.find((e) => e.id === c.entityId)?.groupId : undefined))
      .find(Boolean);
    if (existingGroup) setGroupId(existingGroup);
  }, [open, initialSelection]);

  const toggleCandidate = (id: string) => {
    const next = new Set(selectedIds);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setSelectedIds(next);
    recomputeCombinedFields(next, Boolean(canonicalName.trim()));
  };

  const selectedCandidates = useMemo(
    () =>
      Array.from(selectedIds)
        .map((id) => candidateMap.get(id))
        .filter((c): c is DuplicateCandidateItem => Boolean(c)),
    [selectedIds, candidateMap]
  );

  const filteredPickerCandidates = useMemo(() => {
    const q = pickerSearch.trim().toLowerCase();
    return allCandidates
      .filter((c) => {
        if (!q) return true;
        return (
          c.label.toLowerCase().includes(q) ||
          c.aliases.some((a) => a.toLowerCase().includes(q)) ||
          c.upiIds.some((u) => u.toLowerCase().includes(q))
        );
      })
      .sort((a, b) => {
        const aSel = selectedIds.has(a.id) ? 1 : 0;
        const bSel = selectedIds.has(b.id) ? 1 : 0;
        if (aSel !== bSel) return bSel - aSel;
        return a.label.localeCompare(b.label);
      });
  }, [allCandidates, pickerSearch, selectedIds]);

  const handleAddAlias = () => {
    const val = newAliasInput.trim();
    if (!val) return;
    if (!aliases.some((a) => a.toLowerCase() === val.toLowerCase())) {
      setAliases((prev) => [...prev, val]);
    }
    setNewAliasInput('');
  };

  const handleAddUpi = () => {
    const val = newUpiInput.trim().toLowerCase();
    if (!val) return;
    if (!upiIds.includes(val)) setUpiIds((prev) => [...prev, val]);
    setNewUpiInput('');
  };

  const handleAddAcc = () => {
    const val = newAccInput.trim().toUpperCase();
    if (!val) return;
    if (!accountIds.includes(val)) setAccountIds((prev) => [...prev, val]);
    setNewAccInput('');
  };

  const handleConfirmMerge = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canonicalName.trim()) {
      toast.error('Please enter a primary display name.');
      return;
    }
    if (selectedCandidates.length < 1) {
      toast.error('Select at least one beneficiary to consolidate.');
      return;
    }

    setSaving(true);
    try {
      const trackedIds = selectedCandidates
        .filter((c) => c.kind === 'entity' && c.entityId)
        .map((c) => c.entityId!);
      const unlinkedLabels = selectedCandidates
        .filter((c) => c.kind === 'unlinked')
        .map((c) => c.label);

      // Prefer keeping the first tracked entity whose name matches canonicalName, or the first tracked entity
      const preferredTargetId =
        trackedIds.find((id) => {
          const ent = entities.find((e) => e.id === id);
          return ent && ent.name.toLowerCase() === canonicalName.trim().toLowerCase();
        }) || trackedIds[0];

      const sourceEntityIds = trackedIds.filter((id) => id !== preferredTargetId);

      const { entity, relinkedCount } = await consolidateBeneficiaries({
        canonicalName: canonicalName.trim(),
        entityType,
        targetEntityId: preferredTargetId,
        sourceEntityIds,
        unlinkedLabels,
        aliases,
        upiIds,
        accountIdentifiers: accountIds,
        groupId: groupId || undefined,
        notes: notes.trim() || undefined,
        isDemo: isDemoMode,
      });

      toast.success(
        `Consolidated into "${entity.name}" (${entity.aliases.length} aliases · ${relinkedCount} transactions linked). You can undo anytime in Merge History.`
      );
      onOpenChange(false);
      onMerged(entity.id);
    } catch {
      toast.error('Failed to merge beneficiaries.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <GitMerge className="h-4 w-4 text-primary" />
            Consolidate &amp; Merge Beneficiaries
          </DialogTitle>
          <DialogDescription>
            Combine multiple names, UPI IDs, and account identifiers into one canonical identity. Original bank transactions and narrations are never modified or deleted, and any merge can be undone.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleConfirmMerge} className="space-y-4">
          {/* Step 1: Select Identities to Merge */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <Label>1. Identities to Merge ({selectedCandidates.length} selected)</Label>
              <div className="relative w-52">
                <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-muted-foreground" />
                <Input
                  value={pickerSearch}
                  onChange={(e) => setPickerSearch(e.target.value)}
                  placeholder="Filter list..."
                  className="h-7 pl-8 text-xs"
                />
              </div>
            </div>
            <div className="max-h-36 divide-y divide-border overflow-y-auto rounded-md border border-border bg-secondary/20">
              {filteredPickerCandidates.length === 0 ? (
                <div className="p-4 text-center text-xs text-muted-foreground">
                  No matching beneficiaries found.
                </div>
              ) : (
                filteredPickerCandidates.map((c) => {
                  const checked = selectedIds.has(c.id);
                  return (
                    <label
                      key={c.id}
                      className={`flex cursor-pointer items-center justify-between gap-2 px-3 py-2 text-xs transition-colors ${
                        checked ? 'bg-accent/50' : 'hover:bg-secondary/40'
                      }`}
                    >
                      <div className="flex min-w-0 items-center gap-2.5">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleCandidate(c.id)}
                          className="accent-primary"
                        />
                        <div className="min-w-0">
                          <span className="font-medium text-foreground">{c.label}</span>
                          <span className="ml-2 text-[11px] text-muted-foreground">
                            {c.kind === 'entity' ? 'Tracked profile' : 'Unlinked'}
                            {c.upiIds.length > 0 ? ` · ${c.upiIds[0]}` : ''}
                          </span>
                        </div>
                      </div>
                      {c.totalPaid + c.totalReceived > 0 && (
                        <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
                          {formatINR(c.totalPaid + c.totalReceived, false)}
                        </span>
                      )}
                    </label>
                  );
                })
              )}
            </div>
          </div>

          {/* Step 2: Canonical Display Name, Type & Group */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor="merge-primary-name">2. Primary Display Name</Label>
              <Input
                id="merge-primary-name"
                value={canonicalName}
                onChange={(e) => setCanonicalName(e.target.value)}
                placeholder="e.g. Mayank Jain"
                required
              />
              {selectedCandidates.length > 0 && (
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 pt-0.5 text-[11px] text-muted-foreground">
                  <span>Pick:</span>
                  {selectedCandidates.slice(0, 5).map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      onClick={() => setCanonicalName(c.label)}
                      className="text-primary hover:underline cursor-pointer"
                    >
                      {c.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="merge-type">Type</Label>
              <SelectNative
                id="merge-type"
                value={entityType}
                onChange={(e) => setEntityType(e.target.value as Entity['entityType'])}
              >
                <option value="person">Person</option>
                <option value="merchant">Merchant</option>
                <option value="institution">Institution</option>
              </SelectNative>
            </div>
          </div>

          {contactGroups.length > 0 && (
            <div className="space-y-1.5">
              <Label htmlFor="merge-group">Family / Contact Group (Optional)</Label>
              <SelectNative
                id="merge-group"
                value={groupId}
                onChange={(e) => setGroupId(e.target.value)}
              >
                <option value="">No Group</option>
                {contactGroups.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.name}
                  </option>
                ))}
              </SelectNative>
            </div>
          )}

          {/* Step 3: Review Aliases, UPI IDs & Account Identifiers */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {/* Aliases Review */}
            <div className="space-y-1.5 rounded-md border border-border p-3">
              <Label>3. Linked Name Aliases ({aliases.length})</Label>
              <div className="max-h-28 divide-y divide-border overflow-y-auto text-xs">
                {aliases.map((a) => (
                  <div key={a} className="flex items-center justify-between py-1.5">
                    <span className="truncate font-mono text-foreground">{a}</span>
                    <button
                      type="button"
                      onClick={() => setAliases((prev) => prev.filter((x) => x !== a))}
                      className="ml-2 text-muted-foreground hover:text-destructive cursor-pointer"
                      aria-label={`Remove alias ${a}`}
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
                {aliases.length === 0 && (
                  <div className="py-2 text-muted-foreground">No aliases added yet.</div>
                )}
              </div>
              <div className="flex items-center gap-1.5 pt-1">
                <Input
                  value={newAliasInput}
                  onChange={(e) => setNewAliasInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleAddAlias();
                    }
                  }}
                  placeholder="Add alias..."
                  className="h-7 text-xs"
                />
                <Button type="button" variant="outline" size="sm" className="h-7 px-2" onClick={handleAddAlias}>
                  <Plus className="h-3.5 w-3.5" />
                </Button>
              </div>
            </div>

            {/* UPI IDs & Account Identifiers Review */}
            <div className="space-y-3 rounded-md border border-border p-3">
              <div className="space-y-1.5">
                <Label>Linked UPI IDs ({upiIds.length})</Label>
                <div className="max-h-16 divide-y divide-border overflow-y-auto text-xs">
                  {upiIds.map((u) => (
                    <div key={u} className="flex items-center justify-between py-1">
                      <span className="truncate font-mono text-foreground">{u}</span>
                      <button
                        type="button"
                        onClick={() => setUpiIds((prev) => prev.filter((x) => x !== u))}
                        className="ml-2 text-muted-foreground hover:text-destructive cursor-pointer"
                        aria-label={`Remove UPI ${u}`}
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))}
                  {upiIds.length === 0 && (
                    <div className="py-1 text-muted-foreground">None linked</div>
                  )}
                </div>
                <div className="flex items-center gap-1.5">
                  <Input
                    value={newUpiInput}
                    onChange={(e) => setNewUpiInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleAddUpi();
                      }
                    }}
                    placeholder="Add UPI ID (name@bank)..."
                    className="h-7 text-xs font-mono"
                  />
                  <Button type="button" variant="outline" size="sm" className="h-7 px-2" onClick={handleAddUpi}>
                    <Plus className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </div>

              <div className="space-y-1.5 border-t border-border pt-2">
                <Label>Account Identifiers ({accountIds.length})</Label>
                <div className="max-h-16 divide-y divide-border overflow-y-auto text-xs">
                  {accountIds.map((acc) => (
                    <div key={acc} className="flex items-center justify-between py-1">
                      <span className="truncate font-mono text-foreground">{acc}</span>
                      <button
                        type="button"
                        onClick={() => setAccountIds((prev) => prev.filter((x) => x !== acc))}
                        className="ml-2 text-muted-foreground hover:text-destructive cursor-pointer"
                        aria-label={`Remove account ${acc}`}
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))}
                  {accountIds.length === 0 && (
                    <div className="py-1 text-muted-foreground">None linked</div>
                  )}
                </div>
                <div className="flex items-center gap-1.5">
                  <Input
                    value={newAccInput}
                    onChange={(e) => setNewAccInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleAddAcc();
                      }
                    }}
                    placeholder="Account / IFSC identifier..."
                    className="h-7 text-xs font-mono"
                  />
                  <Button type="button" variant="outline" size="sm" className="h-7 px-2" onClick={handleAddAcc}>
                    <Plus className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </div>
            </div>
          </div>

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button
              type="submit"
              disabled={saving || selectedCandidates.length < 1 || !canonicalName.trim()}
            >
              <GitMerge className="h-4 w-4" />
              {saving ? 'Consolidating...' : 'Confirm Consolidation'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Split Previously Merged Identity Modal
// ---------------------------------------------------------------------------

interface SplitIdentityModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  entity: Entity | null;
  entityTransactions: Transaction[];
  onSplitComplete: (newEntityId: string) => void;
}

export function SplitIdentityModal({
  open,
  onOpenChange,
  entity,
  entityTransactions,
  onSplitComplete,
}: SplitIdentityModalProps) {
  const [selectedAliases, setSelectedAliases] = useState<Set<string>>(new Set());
  const [selectedUpis, setSelectedUpis] = useState<Set<string>>(new Set());
  const [selectedAccs, setSelectedAccs] = useState<Set<string>>(new Set());
  const [newName, setNewName] = useState('');
  const [newType, setNewType] = useState<'person' | 'merchant' | 'institution'>('person');
  const [keepInSameGroup, setKeepInSameGroup] = useState(true);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open || !entity) return;
    setSelectedAliases(new Set());
    setSelectedUpis(new Set());
    setSelectedAccs(new Set());
    setNewName('');
    setNewType(entity.entityType);
    setKeepInSameGroup(Boolean(entity.groupId));
  }, [open, entity]);

  // Live preview of how many transactions will move to the new split identity
  const previewMoveCount = useMemo(() => {
    if (!entity) return 0;
    if (selectedAliases.size === 0 && selectedUpis.size === 0 && selectedAccs.size === 0) return 0;
    const tempEntity: Entity = {
      id: '__split_preview__',
      name: newName.trim() || 'Split Beneficiary',
      entityType: newType,
      aliases: Array.from(selectedAliases),
      upiIds: Array.from(selectedUpis),
      accountIdentifiers: Array.from(selectedAccs),
      isDemo: entity.isDemo,
      createdAt: '',
    };
    return entityTransactions.filter((tx) =>
      doesTransactionMatchEntity({ ...tx, entityId: undefined }, tempEntity)
    ).length;
  }, [entity, entityTransactions, selectedAliases, selectedUpis, selectedAccs, newName, newType]);

  const toggleSet = (setter: React.Dispatch<React.SetStateAction<Set<string>>>, val: string) => {
    setter((prev) => {
      const next = new Set(prev);
      if (next.has(val)) next.delete(val);
      else next.add(val);
      return next;
    });
    if (!newName.trim() && !val.includes('@')) {
      setNewName(val);
    }
  };

  const handleConfirmSplit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!entity) return;
    if (selectedAliases.size === 0 && selectedUpis.size === 0 && selectedAccs.size === 0) {
      toast.error('Select at least one alias, UPI ID, or account identifier to split out.');
      return;
    }
    if (!newName.trim()) {
      toast.error('Enter a name for the split beneficiary.');
      return;
    }

    setSaving(true);
    try {
      const result = await splitAliasesFromEntity({
        sourceEntityId: entity.id,
        newName: newName.trim(),
        newEntityType: newType,
        aliasesToSplit: Array.from(selectedAliases),
        upiIdsToSplit: Array.from(selectedUpis),
        accountIdentifiersToSplit: Array.from(selectedAccs),
        keepInSameGroup,
      });
      if (result) {
        toast.success(
          `Split "${result.newEntity.name}" out of "${entity.name}" (${result.movedTransactions} transactions reassigned).`
        );
        onOpenChange(false);
        onSplitComplete(result.newEntity.id);
      }
    } catch {
      toast.error('Failed to split beneficiary.');
    } finally {
      setSaving(false);
    }
  };

  if (!entity) return null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Split className="h-4 w-4 text-primary" />
            Split Identity from {entity.name}
          </DialogTitle>
          <DialogDescription>
            Choose the aliases, UPI IDs, or account identifiers to separate into a new beneficiary profile. Matching historical transactions will automatically move without altering original records.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleConfirmSplit} className="space-y-4">
          <div className="space-y-2">
            <Label>Select Name Aliases to Split Out</Label>
            <div className="max-h-32 divide-y divide-border overflow-y-auto rounded-md border border-border">
              {entity.aliases.map((a) => (
                <label
                  key={a}
                  className="flex cursor-pointer items-center gap-2.5 px-3 py-2 text-xs hover:bg-secondary/40"
                >
                  <input
                    type="checkbox"
                    checked={selectedAliases.has(a)}
                    onChange={() => toggleSet(setSelectedAliases, a)}
                    className="accent-primary"
                  />
                  <span className="font-mono text-foreground">{a}</span>
                </label>
              ))}
            </div>
          </div>

          {entity.upiIds.length > 0 && (
            <div className="space-y-2">
              <Label>Select UPI IDs to Split Out</Label>
              <div className="max-h-24 divide-y divide-border overflow-y-auto rounded-md border border-border">
                {entity.upiIds.map((u) => (
                  <label
                    key={u}
                    className="flex cursor-pointer items-center gap-2.5 px-3 py-2 text-xs hover:bg-secondary/40"
                  >
                    <input
                      type="checkbox"
                      checked={selectedUpis.has(u)}
                      onChange={() => toggleSet(setSelectedUpis, u)}
                      className="accent-primary"
                    />
                    <span className="font-mono text-foreground">{u}</span>
                  </label>
                ))}
              </div>
            </div>
          )}

          {(entity.accountIdentifiers || []).length > 0 && (
            <div className="space-y-2">
              <Label>Select Account Identifiers to Split Out</Label>
              <div className="max-h-24 divide-y divide-border overflow-y-auto rounded-md border border-border">
                {(entity.accountIdentifiers || []).map((acc) => (
                  <label
                    key={acc}
                    className="flex cursor-pointer items-center gap-2.5 px-3 py-2 text-xs hover:bg-secondary/40"
                  >
                    <input
                      type="checkbox"
                      checked={selectedAccs.has(acc)}
                      onChange={() => toggleSet(setSelectedAccs, acc)}
                      className="accent-primary"
                    />
                    <span className="font-mono text-foreground">{acc}</span>
                  </label>
                ))}
              </div>
            </div>
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor="split-name">New Beneficiary Display Name</Label>
              <Input
                id="split-name"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="e.g. Mayank's Brother"
                required
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="split-type">Type</Label>
              <SelectNative
                id="split-type"
                value={newType}
                onChange={(e) => setNewType(e.target.value as Entity['entityType'])}
              >
                <option value="person">Person</option>
                <option value="merchant">Merchant</option>
                <option value="institution">Institution</option>
              </SelectNative>
            </div>
          </div>

          {entity.groupId && (
            <label className="flex cursor-pointer items-center gap-2 text-xs text-foreground">
              <input
                type="checkbox"
                checked={keepInSameGroup}
                onChange={(e) => setKeepInSameGroup(e.target.checked)}
                className="accent-primary"
              />
              <span>Keep new beneficiary inside the same Family / Contact Group</span>
            </label>
          )}

          <div className="rounded-md border border-border bg-secondary/30 px-3 py-2 text-xs text-muted-foreground">
            Estimated historical transactions moving to the new profile:{' '}
            <strong className="font-mono tabular-nums text-foreground">{previewMoveCount}</strong>
          </div>

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button
              type="submit"
              disabled={
                saving ||
                !newName.trim() ||
                (selectedAliases.size === 0 && selectedUpis.size === 0 && selectedAccs.size === 0)
              }
            >
              <Split className="h-4 w-4" />
              {saving ? 'Splitting...' : 'Confirm Split'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Create / Edit Family & Contact Group Modal
// ---------------------------------------------------------------------------

interface ContactGroupModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  editingGroup: ContactGroup | null;
  entities: Entity[];
  contactGroups: ContactGroup[];
  isDemoMode: boolean;
  onSaved: (groupId: string) => void;
}

export function ContactGroupModal({
  open,
  onOpenChange,
  editingGroup,
  entities,
  contactGroups,
  isDemoMode,
  onSaved,
}: ContactGroupModalProps) {
  const [name, setName] = useState('');
  const [groupType, setGroupType] = useState<ContactGroupType>('family');
  const [notes, setNotes] = useState('');
  const [memberIds, setMemberIds] = useState<Set<string>>(new Set());
  const [memberSearch, setMemberSearch] = useState('');
  const [saving, setSaving] = useState(false);

  const groupMap = useMemo(() => new Map(contactGroups.map((g) => [g.id, g])), [contactGroups]);

  useEffect(() => {
    if (!open) return;
    if (editingGroup) {
      setName(editingGroup.name);
      setGroupType(editingGroup.groupType);
      setNotes(editingGroup.notes || '');
      setMemberIds(
        new Set(entities.filter((e) => e.groupId === editingGroup.id).map((e) => e.id))
      );
    } else {
      setName('');
      setGroupType('family');
      setNotes('');
      setMemberIds(new Set());
    }
    setMemberSearch('');
  }, [open, editingGroup, entities]);

  const filteredEntities = useMemo(() => {
    const q = memberSearch.trim().toLowerCase();
    return entities
      .filter((e) => !q || e.name.toLowerCase().includes(q) || e.aliases.some((a) => a.toLowerCase().includes(q)))
      .sort((a, b) => {
        const aIn = memberIds.has(a.id) ? 1 : 0;
        const bIn = memberIds.has(b.id) ? 1 : 0;
        if (aIn !== bIn) return bIn - aIn;
        return a.name.localeCompare(b.name);
      });
  }, [entities, memberSearch, memberIds]);

  const toggleMember = (id: string) => {
    setMemberIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    setSaving(true);
    try {
      const group = await createOrUpdateContactGroup({
        id: editingGroup?.id,
        name: name.trim(),
        groupType,
        notes: notes.trim() || undefined,
        memberEntityIds: Array.from(memberIds),
        isDemo: isDemoMode,
      });
      toast.success(
        editingGroup
          ? `Updated group "${group.name}" (${memberIds.size} members).`
          : `Created group "${group.name}" with ${memberIds.size} members.`
      );
      onOpenChange(false);
      onSaved(group.id);
    } catch {
      toast.error('Failed to save contact group.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Users className="h-4 w-4 text-primary" />
            {editingGroup ? `Edit Group: ${editingGroup.name}` : 'Create Family / Contact Group'}
          </DialogTitle>
          <DialogDescription>
            Group related people under one parent umbrella (e.g. &quot;Mayank Jain Family&quot;) while keeping each member&apos;s individual transaction history separate.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSave} className="space-y-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor="grp-name">Group Name</Label>
              <Input
                id="grp-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Mayank Jain Family"
                required
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="grp-type">Group Type</Label>
              <SelectNative
                id="grp-type"
                value={groupType}
                onChange={(e) => setGroupType(e.target.value as ContactGroupType)}
              >
                <option value="family">Family</option>
                <option value="household">Household</option>
                <option value="business">Business</option>
                <option value="custom">Custom</option>
              </SelectNative>
            </div>
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <Label>Group Members ({memberIds.size} selected)</Label>
              <div className="relative w-44">
                <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-muted-foreground" />
                <Input
                  value={memberSearch}
                  onChange={(e) => setMemberSearch(e.target.value)}
                  placeholder="Search people..."
                  className="h-7 pl-8 text-xs"
                />
              </div>
            </div>
            {entities.length === 0 ? (
              <div className="rounded-md border border-border p-4 text-center text-xs text-muted-foreground">
                Create or consolidate beneficiary profiles first to add them as group members.
              </div>
            ) : (
              <div className="max-h-44 divide-y divide-border overflow-y-auto rounded-md border border-border">
                {filteredEntities.map((ent) => {
                  const checked = memberIds.has(ent.id);
                  const otherGroup =
                    ent.groupId && ent.groupId !== editingGroup?.id
                      ? groupMap.get(ent.groupId)?.name
                      : undefined;
                  return (
                    <label
                      key={ent.id}
                      className={`flex cursor-pointer items-center justify-between gap-2 px-3 py-2 text-xs ${
                        checked ? 'bg-accent/50' : 'hover:bg-secondary/40'
                      }`}
                    >
                      <div className="flex min-w-0 items-center gap-2.5">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleMember(ent.id)}
                          className="accent-primary"
                        />
                        <span className="truncate font-medium text-foreground">{ent.name}</span>
                        <span className="text-[11px] capitalize text-muted-foreground">
                          {ent.entityType}
                        </span>
                      </div>
                      {otherGroup && (
                        <span className="shrink-0 text-[11px] text-amber-600 dark:text-amber-400">
                          In: {otherGroup}
                        </span>
                      )}
                    </label>
                  );
                })}
              </div>
            )}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="grp-notes">Notes (Optional)</Label>
            <Textarea
              id="grp-notes"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="e.g. Shared family expenses, parents & siblings..."
              className="min-h-[60px]"
            />
          </div>

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={saving || !name.trim()}>
              {saving ? 'Saving...' : editingGroup ? 'Update Group' : 'Create Group'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
