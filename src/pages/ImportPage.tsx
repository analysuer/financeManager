import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import {
  AlertTriangle,
  ArrowLeftRight,
  Ban,
  BookmarkCheck,
  Bug,
  CheckCircle2,
  Columns3,
  Download,
  Eye,
  FileSpreadsheet,
  FileText,
  FileUp,
  Lock,
  Plus,
  RotateCcw,
  ScanLine,
  ShieldCheck,
  ChevronDown,
  ChevronUp,
} from 'lucide-react';
import { toast } from 'sonner';
import { clearDemoDataOnly, db, hasDemoRecords, setAppMode } from '../db/database';
import type {
  BankAccount,
  BankCode,
  CategorizationRule,
  Category,
  Entity,
  ExtractionDiagnostics,
  FinancialClassification,
  NavPage,
  ParsedRowPreview,
  PdfParserConfig,
  Transaction,
  UnrecognizedRow,
} from '../types/finance';
import {
  buildPreviewRowsFromTabularWithDiagnostics,
  buildTabularDataAtHeaderRow,
  generateSampleBankCsv,
  inferColumnMapping,
  isNonTransactionRole,
  parseCsvFile,
  parseExcelFile,
  parsePdfFile,
  parsePdfWithManualConfig,
  recomputePreviewDuplicates,
  reconcilePreviewRows,
  runLocalPdfOcr,
  type ColumnMapping,
  type PdfExtractionResult,
  type RawTabularData,
} from '../lib/parser/statementParser';
import { computeDedupeHash, parseNarration } from '../lib/parser/narrationParser';
import {
  classifyAndCategorizeTransaction,
  evaluateRulesForTransaction,
} from '../lib/engine/categorizationEngine';
import { doesTransactionMatchEntity } from '../lib/engine/entityEngine';
import { detectInternalTransfers } from '../lib/engine/transferDetector';
import { FINANCIAL_CLASSIFICATIONS } from '../lib/engine/accountingEngine';
import { downloadBlob, formatINR, generateId } from '../lib/utils';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Button } from '../components/ui/button';
import { Input, Label, SelectNative } from '../components/ui/input';
import { PdfDebugPanel } from '../components/PdfDebugPanel';
import { PdfManualColumnMapper } from '../components/PdfManualColumnMapper';
import { VisualPdfDebugger } from '../components/VisualPdfDebugger';
import { BulkStatementImporter } from '../components/BulkStatementImporter';
import { StatementValidationAudit } from '../components/StatementValidationAudit';
import type {
  LoanRecord,
  LoanRepayment,
  TransactionFilterState,
} from '../types/finance';

interface ImportPageProps {
  accounts: BankAccount[];
  transactions?: Transaction[];
  categories: Category[];
  rules: CategorizationRule[];
  entities: Entity[];
  loans?: LoanRecord[];
  loanRepayments?: LoanRepayment[];
  isDemoMode: boolean;
  initialMode?: 'bulk' | 'audit' | 'single' | null;
  onConsumedInitialMode?: () => void;
  onNavigate: (page: NavPage) => void;
  onDrillDown?: (partialFilter: Partial<TransactionFilterState>) => void;
}

type BankSelection = 'AUTO' | BankCode | `CUSTOM:${string}`;
type PreviewFilterMode =
  | 'all'
  | 'valid'
  | 'mismatches'
  | 'review'
  | 'excluded'
  | 'duplicates'
  | 'errors';

const BANK_PRESETS: Array<{ code: BankCode; label: string; color: string }> = [
  { code: 'SLICE', label: 'Slice Bank (Slice SFB)', color: '#7c3aed' },
  { code: 'BOI', label: 'Bank of India (BOI)', color: '#1d4ed8' },
  { code: 'HDFC', label: 'HDFC Bank', color: '#004c8f' },
  { code: 'SBI', label: 'State Bank of India (SBI)', color: '#2563eb' },
  { code: 'ICICI', label: 'ICICI Bank', color: '#ea580c' },
  { code: 'AXIS', label: 'Axis Bank', color: '#9f1239' },
  { code: 'KOTAK', label: 'Kotak Mahindra Bank', color: '#dc2626' },
  { code: 'PNB', label: 'Punjab National Bank (PNB)', color: '#b45309' },
  { code: 'GENERIC', label: 'Generic / Other Bank (Fallback)', color: '#059669' },
];

function guessBankFromFilename(fileName: string): BankCode | undefined {
  const upper = fileName.toUpperCase();
  if (/\bSLICE\b|NESFB/.test(upper)) return 'SLICE';
  if (/BANK[\s_-]*OF[\s_-]*INDIA|\bBOI\b|BKID/.test(upper)) return 'BOI';
  if (/\bHDFC\b/.test(upper)) return 'HDFC';
  if (/\bSBI\b|STATE[\s_-]*BANK/.test(upper)) return 'SBI';
  if (/\bICICI\b/.test(upper)) return 'ICICI';
  if (/\bAXIS\b/.test(upper)) return 'AXIS';
  if (/\bKOTAK\b/.test(upper)) return 'KOTAK';
  if (/\bPNB\b|PUNJAB[\s_-]*NATIONAL/.test(upper)) return 'PNB';
  return undefined;
}

export function ImportPage({
  accounts,
  transactions = [],
  categories,
  rules,
  entities,
  loans = [],
  loanRepayments = [],
  isDemoMode,
  initialMode,
  onConsumedInitialMode,
  onNavigate,
  onDrillDown,
}: ImportPageProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);

  const realAccounts = useMemo(
    () => accounts.filter((a) => !a.isDemo),
    [accounts]
  );

  const [importMode, setImportMode] = useState<'bulk' | 'audit' | 'single'>(
    initialMode || 'bulk'
  );

  useEffect(() => {
    if (initialMode) {
      setImportMode(initialMode);
      onConsumedInitialMode?.();
    }
  }, [initialMode, onConsumedInitialMode]);
  const [pendingBulkFiles, setPendingBulkFiles] = useState<File[]>([]);
  const [step, setStep] = useState<'upload' | 'map' | 'preview' | 'done'>('upload');
  const [file, setFile] = useState<File | null>(null);
  const [fileType, setFileType] = useState<'csv' | 'xlsx' | 'xls' | 'pdf'>('csv');
  const [bankPreset, setBankPreset] = useState<BankSelection>('AUTO');
  const [selectedAccountId, setSelectedAccountId] = useState<string>(
    () => realAccounts[0]?.id || 'new'
  );
  const [newAccountName, setNewAccountName] = useState('');
  const [newAccountMasked, setNewAccountMasked] = useState('');

  const [tabularData, setTabularData] = useState<RawTabularData | null>(null);
  const [mapping, setMapping] = useState<ColumnMapping>({
    dateCol: 0,
    narrationCol: 1,
    refCol: -1,
    debitCol: -1,
    creditCol: -1,
    amountCol: -1,
    typeCol: -1,
    balanceCol: -1,
  });

  const [pdfResult, setPdfResult] = useState<PdfExtractionResult | null>(null);
  const [extractionDiagnostics, setExtractionDiagnostics] =
    useState<ExtractionDiagnostics | null>(null);
  const [showDiagnosticsDetails, setShowDiagnosticsDetails] = useState(false);
  const [pdfPassword, setPdfPassword] = useState('');
  const [showRawPdfText, setShowRawPdfText] = useState(false);
  const [showPdfDebug, setShowPdfDebug] = useState(false);
  const [showVisualPdfDebugger, setShowVisualPdfDebugger] = useState(false);
  const [showManualPdfMapper, setShowManualPdfMapper] = useState(false);
  const [activeCustomConfigId, setActiveCustomConfigId] = useState<string | null>(null);
  const [ocrProgress, setOcrProgress] = useState<{ active: boolean; status: string; pct: number }>({
    active: false,
    status: '',
    pct: 0,
  });

  const savedPdfConfigs =
    useLiveQuery(() => db.pdfParserConfigs.orderBy('createdAt').reverse().toArray(), []) ?? [];

  const [previewRows, setPreviewRows] = useState<ParsedRowPreview[]>([]);
  const [previewFilter, setPreviewFilter] = useState<PreviewFilterMode>('all');
  const [isProcessing, setIsProcessing] = useState(false);
  const [importSummary, setImportSummary] = useState<{
    imported: number;
    duplicatesSkipped: number;
    autoCategorized: number;
    reviewQueued: number;
    transferMatchesFound: number;
  } | null>(null);

  const categoryMap = useMemo(() => new Map(categories.map((c) => [c.id, c])), [categories]);

  const resolveSelectedCustomConfig = (sel: BankSelection): PdfParserConfig | undefined => {
    if (!sel.startsWith('CUSTOM:')) return undefined;
    const id = sel.slice('CUSTOM:'.length);
    return savedPdfConfigs.find((c) => c.id === id);
  };

  const resolveBankCodeFromSelection = (
    sel: BankSelection,
    fallback?: BankCode
  ): BankCode | undefined => {
    if (sel === 'AUTO') return fallback;
    if (sel.startsWith('CUSTOM:')) {
      return resolveSelectedCustomConfig(sel)?.bankCode || fallback;
    }
    return sel as BankCode;
  };

  // Keep selectedAccountId strictly synced to real accounts (never pointing at a hidden demo account!)
  useEffect(() => {
    if (selectedAccountId !== 'new' && !realAccounts.some((a) => a.id === selectedAccountId)) {
      setSelectedAccountId(realAccounts[0]?.id || 'new');
    }
  }, [realAccounts, selectedAccountId]);

  const getExistingHashesForAccount = async (accId: string): Promise<Set<string>> => {
    if (!accId || accId === 'new') return new Set();
    const existing = await db.transactions
      .where('accountId')
      .equals(accId)
      .filter((t) => !t.isDemo)
      .toArray();
    return new Set(existing.map((t) => t.dedupeHash));
  };

  const liveRules = useMemo(
    () => rules.filter((r) => !r.id.startsWith('rule_demo_')),
    [rules]
  );

  const enrichPreviewWithRules = (rows: ParsedRowPreview[]): ParsedRowPreview[] => {
    return rows.map((row) => {
      const parsed = parseNarration(row.originalNarration);
      const evalRes = evaluateRulesForTransaction(
        {
          beneficiary: row.beneficiary,
          upiId: row.upiId,
          normalizedNarration: parsed.normalizedNarration,
          originalNarration: row.originalNarration,
          referenceNo: row.referenceNo,
          debit: row.debit,
          credit: row.credit,
        },
        liveRules
      );

      if (evalRes.confidence === 'high' && evalRes.categoryId) {
        return {
          ...row,
          categoryId: evalRes.categoryId,
          categoryConfidence: 'high',
          confidenceScore: evalRes.confidenceScore,
          matchReason: evalRes.matchReason,
          suggestedRuleId: evalRes.matchedRule?.id,
        };
      }
      if (evalRes.confidence === 'review' && evalRes.categoryId) {
        return {
          ...row,
          suggestedCategoryId: evalRes.categoryId,
          categoryConfidence: 'review',
          confidenceScore: evalRes.confidenceScore,
          matchReason: evalRes.matchReason,
          suggestedRuleId: evalRes.matchedRule?.id,
        };
      }
      return row;
    });
  };

  const handleFileSelected = async (selectedFile: File) => {
    const ext = selectedFile.name.split('.').pop()?.toLowerCase();
    if (!ext || !['csv', 'xlsx', 'xls', 'pdf'].includes(ext)) {
      toast.error('Unsupported file format. Please upload PDF, Excel (.xlsx/.xls), or CSV.');
      return;
    }

    setFile(selectedFile);
    setFileType(ext as 'csv' | 'xlsx' | 'xls' | 'pdf');
    setPdfResult(null);
    setExtractionDiagnostics(null);
    setShowDiagnosticsDetails(false);
    setShowPdfDebug(false);
    setShowManualPdfMapper(false);
    setActiveCustomConfigId(null);
    setPdfPassword('');
    setShowRawPdfText(false);
    setTabularData(null);
    setPreviewRows([]);
    setPreviewFilter('all');

    // Use manual bank override or saved custom PDF parser config if selected
    const customConfig = resolveSelectedCustomConfig(bankPreset);
    const filenameGuess = guessBankFromFilename(selectedFile.name);
    const forceBankStrategy = bankPreset !== 'AUTO' && !customConfig;
    const pdfBankHint: BankCode | undefined = customConfig
      ? customConfig.bankCode
      : resolveBankCodeFromSelection(bankPreset, filenameGuess);
    const tabularBankHint: BankCode =
      resolveBankCodeFromSelection(bankPreset, filenameGuess) || 'GENERIC';

    setIsProcessing(true);
    try {
      const existingHashes = await getExistingHashesForAccount(selectedAccountId);

      if (ext === 'csv') {
        const data = await parseCsvFile(selectedFile);
        if (data.rawMatrix.length === 0) {
          toast.error('The uploaded CSV file is empty.');
          return;
        }
        setTabularData(data);
        setMapping(inferColumnMapping(data.headers, tabularBankHint));
        setStep('map');
      } else if (ext === 'xlsx' || ext === 'xls') {
        const data = await parseExcelFile(selectedFile);
        if (data.rawMatrix.length === 0) {
          toast.error('The uploaded Excel file contains no rows.');
          return;
        }
        setTabularData(data);
        setMapping(inferColumnMapping(data.headers, tabularBankHint));
        setStep('map');
      } else if (ext === 'pdf') {
        const res = await parsePdfFile(
          selectedFile,
          selectedAccountId,
          existingHashes,
          undefined,
          pdfBankHint,
          forceBankStrategy
        );
        if (customConfig && res.positionedLines && res.positionedLines.length > 0 && !res.isPasswordProtected) {
          const manualRes = parsePdfWithManualConfig({
            lines: res.positionedLines,
            config: customConfig,
            accountId: selectedAccountId,
            existingHashes,
            pageCount: res.pageCount,
          });
          const mergedRes: PdfExtractionResult = {
            ...res,
            parsedRows: manualRes.rows,
            detectedColumns: manualRes.detectedColumns,
            openingBalance: manualRes.openingBalance,
            closingBalance: manualRes.closingBalance,
            diagnostics: manualRes.diagnostics,
            warning:
              manualRes.rows.length === 0
                ? `Custom parser "${customConfig.name}" extracted 0 rows. Open Manual Column Mapping or PDF Debug Mode to adjust X-ranges.`
                : undefined,
          };
          setPdfResult(mergedRes);
          setExtractionDiagnostics(manualRes.diagnostics);
          setActiveCustomConfigId(customConfig.id);
          if (manualRes.rows.length > 0) {
            setPreviewRows(enrichPreviewWithRules(manualRes.rows));
            setStep('preview');
          } else {
            setShowManualPdfMapper(true);
            setStep('map');
          }
        } else {
          setPdfResult(res);
          setExtractionDiagnostics(res.diagnostics);
          if (res.parsedRows.length > 0) {
            setPreviewRows(enrichPreviewWithRules(res.parsedRows));
            setStep('preview');
          } else {
            setStep('map');
          }
        }
      }
    } catch (err) {
      toast.error(
        err instanceof Error
          ? `Could not parse statement: ${err.message}`
          : 'Failed to read file. Ensure it is not corrupted or unsupported.'
      );
    } finally {
      setIsProcessing(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleApplyManualPdfConfig = async (config: PdfParserConfig) => {
    if (!pdfResult || !pdfResult.positionedLines || pdfResult.positionedLines.length === 0) {
      toast.error('No extracted PDF lines available to reprocess.');
      return;
    }
    const existingHashes = await getExistingHashesForAccount(selectedAccountId);
    const manualRes = parsePdfWithManualConfig({
      lines: pdfResult.positionedLines,
      config,
      accountId: selectedAccountId,
      existingHashes,
      pageCount: pdfResult.pageCount,
    });

    const updatedPdfResult: PdfExtractionResult = {
      ...pdfResult,
      parsedRows: manualRes.rows,
      detectedColumns: manualRes.detectedColumns,
      openingBalance: manualRes.openingBalance,
      closingBalance: manualRes.closingBalance,
      diagnostics: manualRes.diagnostics,
      warning:
        manualRes.rows.length === 0
          ? `Custom column mapping "${config.name}" matched 0 rows. Inspect X-coordinates in PDF Debug Mode and widen/adjust column ranges.`
          : manualRes.diagnostics.balanceReconciliation.status === 'mismatch' &&
              manualRes.diagnostics.balanceReconciliation.discrepancy !== undefined
            ? `Reprocessed with "${config.name}". Balance reconciliation flagged a ₹${Math.abs(
                manualRes.diagnostics.balanceReconciliation.discrepancy
              ).toFixed(2)} discrepancy across ${
                manualRes.diagnostics.balanceReconciliation.rowLevelMismatches
              } row(s).`
            : undefined,
    };

    setPdfResult(updatedPdfResult);
    setExtractionDiagnostics(manualRes.diagnostics);
    setActiveCustomConfigId(config.id);
    if (savedPdfConfigs.some((c) => c.id === config.id)) {
      setBankPreset(`CUSTOM:${config.id}`);
    }

    if (manualRes.rows.length > 0) {
      setPreviewRows(enrichPreviewWithRules(manualRes.rows));
      setPreviewFilter('all');
      setShowManualPdfMapper(false);
      setStep('preview');
      toast.success(
        `Reprocessed PDF with "${config.name}": ${manualRes.diagnostics.validCount} valid row${
          manualRes.diagnostics.validCount === 1 ? '' : 's'
        } extracted.`
      );
    } else {
      setPreviewRows([]);
      toast.warning(`"${config.name}" extracted 0 rows — adjust X-ranges using PDF Debug Mode.`);
    }
  };

  const handleSavePdfConfig = async (config: PdfParserConfig) => {
    await db.pdfParserConfigs.put(config);
    setBankPreset(`CUSTOM:${config.id}`);
    toast.success(`Saved reusable PDF parser config "${config.name}" locally.`);
  };

  const handleDeletePdfConfig = async (id: string) => {
    await db.pdfParserConfigs.delete(id);
    if (activeCustomConfigId === id) setActiveCustomConfigId(null);
    if (bankPreset === `CUSTOM:${id}`) setBankPreset('AUTO');
    toast.info('Deleted saved PDF parser configuration.');
  };

  const handleReparsePdfWithBank = async (nextSelection: BankSelection) => {
    setBankPreset(nextSelection);
    if (!file || fileType !== 'pdf') return;

    const customConfig = resolveSelectedCustomConfig(nextSelection);
    if (customConfig && pdfResult?.positionedLines && pdfResult.positionedLines.length > 0) {
      await handleApplyManualPdfConfig(customConfig);
      return;
    }

    setActiveCustomConfigId(null);
    const forceBankStrategy = nextSelection !== 'AUTO' && !nextSelection.startsWith('CUSTOM:');
    const pdfBankHint: BankCode | undefined = resolveBankCodeFromSelection(
      nextSelection,
      guessBankFromFilename(file.name)
    );

    setIsProcessing(true);
    try {
      const existingHashes = await getExistingHashesForAccount(selectedAccountId);
      const res = await parsePdfFile(
        file,
        selectedAccountId,
        existingHashes,
        pdfPassword.trim() || undefined,
        pdfBankHint,
        forceBankStrategy
      );
      setPdfResult(res);
      setExtractionDiagnostics(res.diagnostics);
      if (res.parsedRows.length > 0) {
        setPreviewRows(enrichPreviewWithRules(res.parsedRows));
        setPreviewFilter('all');
        setStep('preview');
        toast.success(
          `Re-parsed PDF using ${res.diagnostics.detectedBank} strategy: ${res.diagnostics.validCount} valid transaction${
            res.diagnostics.validCount === 1 ? '' : 's'
          } extracted.`
        );
      } else {
        setPreviewRows([]);
        setStep('map');
        toast.info(
          `Re-parsed with ${
            nextSelection === 'AUTO' ? 'Auto-Detect' : nextSelection
          }: 0 structured transactions found.`
        );
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to re-parse PDF.');
    } finally {
      setIsProcessing(false);
    }
  };

  const handleUnlockPdfWithPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!file || !pdfPassword.trim()) return;
    const customConfig = resolveSelectedCustomConfig(bankPreset);
    const forceBankStrategy = bankPreset !== 'AUTO' && !customConfig;
    const pdfBankHint: BankCode | undefined = resolveBankCodeFromSelection(
      bankPreset,
      guessBankFromFilename(file.name)
    );

    setIsProcessing(true);
    try {
      const existingHashes = await getExistingHashesForAccount(selectedAccountId);
      const res = await parsePdfFile(
        file,
        selectedAccountId,
        existingHashes,
        pdfPassword.trim(),
        pdfBankHint,
        forceBankStrategy
      );
      setPdfResult(res);
      setExtractionDiagnostics(res.diagnostics);
      if (res.parsedRows.length > 0) {
        setPreviewRows(enrichPreviewWithRules(res.parsedRows));
        setStep('preview');
        if (res.diagnostics.validCount > 0) {
          toast.success(
            `Unlocked PDF locally and extracted ${res.diagnostics.validCount} valid transaction${
              res.diagnostics.validCount === 1 ? '' : 's'
            } across ${res.pageCount} page${res.pageCount === 1 ? '' : 's'}.`
          );
        } else {
          toast.warning(
            'PDF unlocked, but extracted rows have validation issues that require review before importing.'
          );
        }
      } else if (res.isPasswordProtected) {
        toast.error(res.warning || 'Incorrect PDF password.');
      } else {
        toast.warning(res.warning || 'PDF unlocked, but no structured transaction rows were found.');
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to unlock PDF.');
    } finally {
      setIsProcessing(false);
    }
  };

  const handleSheetChange = async (newSheet: string) => {
    if (!file) return;
    const tabularHint: BankCode =
      resolveBankCodeFromSelection(bankPreset, guessBankFromFilename(file.name)) || 'GENERIC';
    setIsProcessing(true);
    try {
      const data = await parseExcelFile(file, newSheet);
      setTabularData(data);
      setMapping(inferColumnMapping(data.headers, tabularHint));
    } catch {
      toast.error('Failed to read selected Excel sheet.');
    } finally {
      setIsProcessing(false);
    }
  };

  const handleHeaderRowChange = (newHeaderIdx: number) => {
    if (!tabularData) return;
    const tabularHint: BankCode =
      resolveBankCodeFromSelection(bankPreset, file ? guessBankFromFilename(file.name) : undefined) ||
      'GENERIC';
    const rebuilt = buildTabularDataAtHeaderRow(
      tabularData.rawMatrix,
      newHeaderIdx,
      tabularData.sheetNames,
      tabularData.selectedSheet
    );
    setTabularData(rebuilt);
    setMapping(inferColumnMapping(rebuilt.headers, tabularHint));
  };

  const handleTargetAccountChangeInFlow = async (newAccId: string) => {
    setSelectedAccountId(newAccId);
    if (previewRows.length > 0) {
      const existingHashes = await getExistingHashesForAccount(newAccId);
      setPreviewRows((prev) => recomputePreviewDuplicates(prev, newAccId, existingHashes));
    }
  };

  const handleGeneratePreviewFromMapping = async () => {
    if (!tabularData) return;
    if (mapping.dateCol < 0 || mapping.narrationCol < 0) {
      toast.error('Please map at least the Date and Narration/Description columns.');
      return;
    }
    if (mapping.debitCol < 0 && mapping.creditCol < 0 && mapping.amountCol < 0) {
      toast.error('Please map either Debit/Credit columns or a single Amount column.');
      return;
    }

    const tabularBankCode: BankCode =
      resolveBankCodeFromSelection(bankPreset, file ? guessBankFromFilename(file.name) : undefined) ||
      'GENERIC';

    const existingHashes = await getExistingHashesForAccount(selectedAccountId);
    const { rows: built, diagnostics } = buildPreviewRowsFromTabularWithDiagnostics({
      rows: tabularData.rows,
      mapping,
      accountId: selectedAccountId,
      existingHashes,
      fileType: fileType === 'pdf' ? 'csv' : fileType,
      bankPreset: tabularBankCode,
    });

    setExtractionDiagnostics(diagnostics);

    if (built.length === 0) {
      toast.warning(
        'No transaction rows could be extracted with the current column mapping. Try adjusting the Header Row or column selections.'
      );
      return;
    }

    setPreviewRows(enrichPreviewWithRules(built));
    setPreviewFilter('all');
    setStep('preview');
  };

  const handleRunLocalOcr = async () => {
    if (!file) return;
    const customConfig = resolveSelectedCustomConfig(bankPreset);
    const forceBankStrategy = bankPreset !== 'AUTO' && !customConfig;
    const pdfBankHint: BankCode | undefined = resolveBankCodeFromSelection(
      bankPreset,
      guessBankFromFilename(file.name)
    );

    setOcrProgress({ active: true, status: 'Inspecting pages for OCR...', pct: 5 });
    try {
      const existingHashes = await getExistingHashesForAccount(selectedAccountId);
      const res = await runLocalPdfOcr(
        file,
        selectedAccountId,
        existingHashes,
        (status, pct) => {
          setOcrProgress({ active: true, status, pct });
        },
        pdfPassword.trim() || undefined,
        pdfBankHint,
        forceBankStrategy
      );
      setPdfResult(res);
      setExtractionDiagnostics(res.diagnostics);
      const ocrFailedOrBlank =
        res.diagnostics.ocrStatus === 'failed' || res.diagnostics.ocrStatus === 'blank_output';
      if (res.parsedRows.length > 0) {
        setPreviewRows(enrichPreviewWithRules(res.parsedRows));
        setStep('preview');
        if (ocrFailedOrBlank) {
          toast.error(
            res.warning ||
              'Local OCR did not extract usable text; preserved previously extracted digital rows.'
          );
        } else if (res.diagnostics.validCount > 0) {
          toast.success(
            `Local OCR extracted ${res.diagnostics.validCount} valid row${
              res.diagnostics.validCount === 1 ? '' : 's'
            }. Please verify before importing.`
          );
        } else {
          toast.warning(
            'Local OCR found candidate rows, but all require manual review to fix validation issues.'
          );
        }
      } else if (ocrFailedOrBlank) {
        toast.error(res.warning || 'Local OCR returned blank output or failed.');
      } else {
        toast.warning(res.warning || 'OCR could not find structured transaction rows.');
      }
    } catch (err) {
      toast.error(err instanceof Error ? `Local OCR error: ${err.message}` : 'Local OCR failed.');
    } finally {
      setOcrProgress({ active: false, status: '', pct: 0 });
    }
  };

  const handlePromoteUnrecognizedRow = async (unrec: UnrecognizedRow) => {
    const existingHashes = await getExistingHashesForAccount(selectedAccountId);
    const parsed = parseNarration(unrec.rawText);
    const draftRow: ParsedRowPreview = {
      tempId: generateId('manualrow'),
      date: '',
      originalNarration: unrec.rawText,
      description: parsed.description,
      beneficiary: parsed.beneficiary,
      upiId: parsed.upiId,
      referenceNo: parsed.referenceNo,
      debit: 0,
      credit: 0,
      transactionType: parsed.transactionType,
      dedupeHash: '',
      isDuplicate: false,
      selected: false,
      validationErrors: ['Invalid date (YYYY-MM-DD)', 'Amount is zero'],
      categoryConfidence: 'uncategorized',
      pageNum: unrec.pageNum,
      rawRowText: unrec.rawText,
    };

    setPreviewRows((prev) =>
      recomputePreviewDuplicates([draftRow, ...prev], selectedAccountId, existingHashes)
    );
    setExtractionDiagnostics((prev) =>
      prev
        ? {
            ...prev,
            unrecognizedRows: prev.unrecognizedRows.filter(
              (u) => !(u.rowIndex === unrec.rowIndex && u.rawText === unrec.rawText)
            ),
          }
        : prev
    );
    setPreviewFilter('errors');
    setStep('preview');
    toast.info('Moved unrecognized row to the top of the preview table for inline editing.');
  };

  const reconcileRowsWithDiagnostics = (rows: ParsedRowPreview[]): ParsedRowPreview[] => {
    const printedOpening =
      extractionDiagnostics?.balanceReconciliation.openingBalanceSource === 'printed'
        ? extractionDiagnostics.balanceReconciliation.openingBalance
        : undefined;
    const printedClosing =
      extractionDiagnostics?.balanceReconciliation.closingBalanceSource === 'printed'
        ? extractionDiagnostics.balanceReconciliation.closingBalance
        : undefined;
    return reconcilePreviewRows({
      rows,
      printedOpeningBalance: printedOpening,
      printedClosingBalance: printedClosing,
      chronologicalOrder: extractionDiagnostics?.balanceReconciliation.chronologicalOrder,
    }).rows;
  };

  const updatePreviewRow = async (tempId: string, patch: Partial<ParsedRowPreview>) => {
    const existingHashes = await getExistingHashesForAccount(selectedAccountId);
    setPreviewRows((prev) => {
      const updated = prev.map((row) => (row.tempId === tempId ? { ...row, ...patch } : row));
      // If editing selection or category only, skip full duplicate + balance recomputation
      if (
        patch.date === undefined &&
        patch.debit === undefined &&
        patch.credit === undefined &&
        patch.balance === undefined &&
        patch.rowRole === undefined &&
        patch.originalNarration === undefined
      ) {
        return updated;
      }
      const deduped = recomputePreviewDuplicates(updated, selectedAccountId, existingHashes);
      return reconcileRowsWithDiagnostics(deduped);
    });
  };

  const handleSwapRowDebitCredit = async (tempId: string) => {
    const row = previewRows.find((r) => r.tempId === tempId);
    if (!row || isNonTransactionRole(row.rowRole)) return;
    await updatePreviewRow(tempId, { debit: row.credit, credit: row.debit });
  };

  const handleToggleOpeningBalanceRow = async (tempId: string) => {
    const row = previewRows.find((r) => r.tempId === tempId);
    if (!row) return;
    if (row.rowRole === 'opening_balance') {
      await updatePreviewRow(tempId, {
        rowRole: 'transaction',
        needsManualReview: true,
        reviewReason: 'Restored from Opening Balance — verify debit/credit before selecting',
        selected: false,
      });
      toast.info('Restored row back to transaction role.');
    } else {
      const anchorBalance =
        row.balance !== undefined
          ? row.balance
          : row.credit > 0
            ? row.credit
            : row.debit > 0
              ? row.debit
              : 0;
      await updatePreviewRow(tempId, {
        rowRole: 'opening_balance',
        debit: 0,
        credit: 0,
        balance: anchorBalance,
        selected: false,
        needsManualReview: false,
        reviewReason: 'Marked as Opening Balance (excluded from income & expenses)',
      });
      toast.success(
        `Marked row as Opening Balance (${formatINR(anchorBalance)}) and recalculated reconciliation.`
      );
    }
  };

  const handleToggleExcludeRow = async (tempId: string) => {
    const row = previewRows.find((r) => r.tempId === tempId);
    if (!row) return;
    if (row.rowRole === 'excluded_header_footer') {
      await updatePreviewRow(tempId, {
        rowRole: 'transaction',
        selected: !row.isDuplicate && row.validationErrors.length === 0,
      });
      toast.info('Restored excluded row.');
    } else {
      await updatePreviewRow(tempId, {
        rowRole: 'excluded_header_footer',
        selected: false,
      });
      toast.info('Excluded row as header/footer (removed from import & balance reconciliation).');
    }
  };

  const handleSwapAllDebitCredit = async () => {
    const existingHashes = await getExistingHashesForAccount(selectedAccountId);
    const swapped = previewRows.map((r) =>
      isNonTransactionRole(r.rowRole) ? r : { ...r, debit: r.credit, credit: r.debit }
    );
    const deduped = recomputePreviewDuplicates(swapped, selectedAccountId, existingHashes);
    setPreviewRows(reconcileRowsWithDiagnostics(deduped));
    toast.info('Swapped Debit and Credit values across all transaction rows and re-reconciled.');
  };

  const liveReconciliationBundle = useMemo(() => {
    if (previewRows.length === 0) {
      return {
        rows: previewRows,
        summary: extractionDiagnostics?.balanceReconciliation ?? null,
      };
    }
    const printedOpening =
      extractionDiagnostics?.balanceReconciliation.openingBalanceSource === 'printed'
        ? extractionDiagnostics.balanceReconciliation.openingBalance
        : undefined;
    const printedClosing =
      extractionDiagnostics?.balanceReconciliation.closingBalanceSource === 'printed'
        ? extractionDiagnostics.balanceReconciliation.closingBalance
        : undefined;
    const res = reconcilePreviewRows({
      rows: previewRows,
      printedOpeningBalance: printedOpening,
      printedClosingBalance: printedClosing,
      chronologicalOrder: extractionDiagnostics?.balanceReconciliation.chronologicalOrder,
    });
    return { rows: res.rows, summary: res.summary };
  }, [previewRows, extractionDiagnostics]);

  const reconciledPreviewRows = liveReconciliationBundle.rows;
  const liveReconciliation = liveReconciliationBundle.summary;

  const previewStats = useMemo(() => {
    let selected = 0;
    let duplicates = 0;
    let invalid = 0;
    let validCount = 0;
    let mismatches = 0;
    let reviewCount = 0;
    let excludedCount = 0;
    let totalDebit = 0;
    let totalCredit = 0;

    for (const r of reconciledPreviewRows) {
      if (isNonTransactionRole(r.rowRole)) {
        excludedCount++;
        continue;
      }
      if (r.isDuplicate) duplicates++;
      if (r.validationErrors.length > 0) invalid++;
      if (r.reconciliation?.status === 'mismatch') mismatches++;
      if (r.needsManualReview || r.isUncertainOcr) reviewCount++;
      if (!r.isDuplicate && r.validationErrors.length === 0) validCount++;
      if (r.selected && r.validationErrors.length === 0) {
        selected++;
        totalDebit += r.debit;
        totalCredit += r.credit;
      }
    }
    return {
      selected,
      duplicates,
      invalid,
      validCount,
      mismatches,
      reviewCount,
      excludedCount,
      totalDebit,
      totalCredit,
    };
  }, [reconciledPreviewRows]);

  const displayedPreviewRows = useMemo(() => {
    switch (previewFilter) {
      case 'valid':
        return reconciledPreviewRows.filter(
          (r) => !isNonTransactionRole(r.rowRole) && !r.isDuplicate && r.validationErrors.length === 0
        );
      case 'mismatches':
        return reconciledPreviewRows.filter((r) => r.reconciliation?.status === 'mismatch');
      case 'review':
        return reconciledPreviewRows.filter(
          (r) => !isNonTransactionRole(r.rowRole) && (r.needsManualReview || r.isUncertainOcr)
        );
      case 'excluded':
        return reconciledPreviewRows.filter((r) => isNonTransactionRole(r.rowRole));
      case 'duplicates':
        return reconciledPreviewRows.filter((r) => r.isDuplicate);
      case 'errors':
        return reconciledPreviewRows.filter(
          (r) => !isNonTransactionRole(r.rowRole) && r.validationErrors.length > 0
        );
      default:
        return reconciledPreviewRows;
    }
  }, [reconciledPreviewRows, previewFilter]);

  const handleConfirmImport = async () => {
    // Strictly never import opening_balance, closing_balance, carried_forward, or excluded_header_footer rows!
    const validSelected = reconciledPreviewRows.filter(
      (r) => r.selected && !isNonTransactionRole(r.rowRole) && r.validationErrors.length === 0
    );
    if (validSelected.length === 0) {
      toast.error('No valid transaction rows selected for import.');
      return;
    }

    setIsProcessing(true);
    try {
      // Strictly never mix demo data with actual imported transactions!
      if (isDemoMode || (await hasDemoRecords())) {
        await clearDemoDataOnly();
      }

      let workingAccountId = selectedAccountId;
      let targetAccount: BankAccount | undefined = realAccounts.find(
        (a) => a.id === workingAccountId
      );

      const resolvedBankCode: BankCode =
        resolveBankCodeFromSelection(bankPreset, extractionDiagnostics?.detectedBank) || 'GENERIC';
      const presetObj =
        BANK_PRESETS.find((b) => b.code === resolvedBankCode) ||
        BANK_PRESETS.find((b) => b.code === 'GENERIC')!;

      const detectedOpeningBal =
        liveReconciliation?.openingBalance ?? pdfResult?.openingBalance ?? 0;

      if (workingAccountId === 'new' || !targetAccount) {
        const createdAcc: BankAccount = {
          id: generateId('acc'),
          bankCode: resolvedBankCode,
          bankName:
            presetObj.code === 'GENERIC'
              ? 'Custom Bank'
              : presetObj.label.replace(/\s*\(.*\)/, ''),
          customName:
            newAccountName.trim() ||
            `${presetObj.code === 'GENERIC' ? 'Primary' : presetObj.code} Account`,
          accountNumberMasked:
            newAccountMasked.trim().toUpperCase() ||
            `XXXX${Math.floor(1000 + Math.random() * 9000)}`,
          accountType: 'savings',
          openingBalance: detectedOpeningBal,
          color: presetObj.color,
          isDemo: false,
          createdAt: new Date().toISOString(),
        };
        await db.accounts.put(createdAcc);
        targetAccount = createdAcc;
        workingAccountId = createdAcc.id;
      }

      // Final dedupe verification against IndexedDB for the resolved targetAccountId
      const existingHashes = await getExistingHashesForAccount(workingAccountId);
      const existingHistoryTxs = await db.transactions.filter((t) => !t.isDemo).toArray();
      const occurrenceCounts = new Map<string, number>();
      const batchId = generateId('batch');
      const nowIso = new Date().toISOString();
      const nonDemoEntities = entities.filter((e) => !e.isDemo);

      const txsToInsert: Transaction[] = [];
      let duplicatesSkipped = previewRows.filter((r) => r.isDuplicate && !r.selected).length;
      let autoCategorized = 0;
      let reviewQueued = 0;
      const ruleHitIncrements = new Map<string, number>();

      const isDescendingSingle =
        extractionDiagnostics?.balanceReconciliation?.chronologicalOrder === 'descending';
      const baseCommitTimeMs = Date.now();

      for (let rowIdx = 0; rowIdx < validSelected.length; rowIdx++) {
        const row = validSelected[rowIdx];
        const chronologicalOffsetMs = isDescendingSingle
          ? validSelected.length - 1 - rowIdx
          : rowIdx;
        const rowCreatedAt = new Date(baseCommitTimeMs + chronologicalOffsetMs).toISOString();
        const parsed = parseNarration(row.originalNarration);
        const baseSig = `${row.date}|${row.debit.toFixed(2)}|${row.credit.toFixed(2)}|${
          row.referenceNo || row.originalNarration.toLowerCase()
        }|${row.balance !== undefined ? row.balance.toFixed(2) : ''}`;
        const occ = (occurrenceCounts.get(baseSig) || 0) + 1;
        occurrenceCounts.set(baseSig, occ);

        const dedupeHash = computeDedupeHash({
          accountId: workingAccountId,
          date: row.date,
          debit: row.debit,
          credit: row.credit,
          originalNarration: row.originalNarration,
          referenceNo: row.referenceNo,
          balance: row.balance,
          occurrenceIndex: occ,
        });

        if (existingHashes.has(dedupeHash)) {
          duplicatesSkipped++;
          continue;
        }
        existingHashes.add(dedupeHash);

        const resolvedConfidence: Transaction['categoryConfidence'] = row.categoryId
          ? row.categoryConfidence === 'manual'
            ? 'manual'
            : 'high'
          : row.suggestedCategoryId
            ? 'review'
            : 'uncategorized';

        const tx: Transaction = {
          id: generateId('tx'),
          accountId: workingAccountId,
          bankName: targetAccount.bankName,
          date: row.date,
          originalNarration: row.originalNarration,
          description: row.description,
          normalizedNarration: parsed.normalizedNarration,
          beneficiary: row.beneficiary,
          upiId: row.upiId,
          referenceNo: row.referenceNo,
          debit: row.debit,
          credit: row.credit,
          balance: row.balance,
          transactionType: row.transactionType,
          categoryId: row.categoryId,
          suggestedCategoryId: row.suggestedCategoryId,
          suggestedRuleId: row.suggestedRuleId,
          categoryConfidence: resolvedConfidence,
          confidenceScore:
            resolvedConfidence === 'manual'
              ? 100
              : row.confidenceScore,
          matchReason:
            resolvedConfidence === 'manual'
              ? 'Assigned during import preview'
              : row.matchReason,
          isInternalTransfer: false,
          dedupeHash,
          importBatchId: batchId,
          isDemo: false,
          createdAt: rowCreatedAt,
        };

        const matchedEntity = nonDemoEntities.find((ent) => doesTransactionMatchEntity(tx, ent));
        if (matchedEntity) {
          tx.entityId = matchedEntity.id;
          if (!tx.categoryId && matchedEntity.defaultCategoryId) {
            tx.categoryId = matchedEntity.defaultCategoryId;
            tx.categoryConfidence = 'high';
            tx.confidenceScore = 95;
            tx.matchReason = `Matched tracked entity "${matchedEntity.name}"`;
          }
        }

        // Apply manual classification chosen during import preview/debugger first,
        // else evaluate unified Phase 2 engine (alias-aware rules, manual history, recurring cadence, calibrated inference)
        if (row.classificationEdited && row.classification) {
          tx.classification = row.classification;
          tx.classificationStatus = 'manual';
          tx.isInternalTransfer = row.classification === 'internal_transfer';
          tx.classificationReason = 'Assigned manually during import review';
        } else {
          const decision = classifyAndCategorizeTransaction(tx, {
            rules: liveRules,
            entities: nonDemoEntities,
            historyTxs: existingHistoryTxs,
          });
          tx.classification = decision.classification;
          tx.classificationStatus = decision.classificationStatus;
          tx.suggestedClassification = decision.suggestedClassification;
          tx.classificationReason = decision.reason;
          tx.isInternalTransfer = decision.classification === 'internal_transfer';

          if (tx.categoryConfidence !== 'manual') {
            if (decision.categoryId) {
              tx.categoryId = decision.categoryId;
              tx.categoryConfidence = 'high';
              tx.confidenceScore = decision.confidenceScore;
              tx.matchReason = decision.reason;
              tx.suggestedCategoryId = undefined;
            } else if (decision.suggestedCategoryId && !tx.categoryId) {
              tx.suggestedCategoryId = decision.suggestedCategoryId;
              tx.categoryConfidence = 'review';
              tx.confidenceScore = decision.confidenceScore;
              tx.matchReason = decision.reason;
            }
          }
          if (decision.matchedRuleId && !tx.suggestedRuleId) {
            tx.suggestedRuleId = decision.matchedRuleId;
          }
        }

        const effectiveRuleId = tx.suggestedRuleId || row.suggestedRuleId;
        if (effectiveRuleId && (tx.categoryConfidence === 'high' || tx.categoryConfidence === 'review' || tx.classificationStatus === 'auto')) {
          ruleHitIncrements.set(
            effectiveRuleId,
            (ruleHitIncrements.get(effectiveRuleId) || 0) + 1
          );
        }

        if (tx.categoryConfidence === 'high') autoCategorized++;
        if (tx.categoryConfidence === 'review') reviewQueued++;

        txsToInsert.push(tx);
      }

      await db.transaction('rw', [db.transactions, db.importBatches, db.rules], async () => {
        if (txsToInsert.length > 0) {
          await db.transactions.bulkPut(txsToInsert);
        }
        for (const [ruleId, inc] of ruleHitIncrements.entries()) {
          const existingRule = await db.rules.get(ruleId);
          if (existingRule) {
            await db.rules.update(ruleId, { hitCount: (existingRule.hitCount || 0) + inc });
          }
        }
        await db.importBatches.put({
          id: batchId,
          fileName: file?.name || 'statement',
          fileType,
          accountId: workingAccountId,
          bankPreset: resolvedBankCode,
          totalRows: previewRows.length,
          importedRows: txsToInsert.length,
          duplicateRows: duplicatesSkipped,
          importedAt: nowIso,
        });
      });

      await setAppMode('live');

      const transferRes = await detectInternalTransfers();

      setImportSummary({
        imported: txsToInsert.length,
        duplicatesSkipped,
        autoCategorized,
        reviewQueued,
        transferMatchesFound: transferRes.newSuggestions,
      });
      setStep('done');
      toast.success(`Imported ${txsToInsert.length} transactions into ${targetAccount.customName}.`);
    } catch (err) {
      toast.error(err instanceof Error ? `Import failed: ${err.message}` : 'Failed to import rows.');
    } finally {
      setIsProcessing(false);
    }
  };

  const handleDownloadSample = (bank: BankCode) => {
    const csv = generateSampleBankCsv(bank);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    downloadBlob(blob, `${bank.toLowerCase()}-sample-statement.csv`);
    toast.success(`Downloaded ${bank} sample statement CSV.`);
  };

  const resetWizard = () => {
    setStep('upload');
    setFile(null);
    setTabularData(null);
    setPdfResult(null);
    setExtractionDiagnostics(null);
    setShowDiagnosticsDetails(false);
    setShowPdfDebug(false);
    setShowVisualPdfDebugger(false);
    setShowManualPdfMapper(false);
    setActiveCustomConfigId(null);
    setPdfPassword('');
    setShowRawPdfText(false);
    setPreviewRows([]);
    setPreviewFilter('all');
    setImportSummary(null);
  };

  return (
    <div className="space-y-5">
      {/* Clean Mode Switcher: Guided Import | Validation & Accuracy Audit | PDF Diagnostics */}
      <div
        className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-3"
        role="tablist"
        aria-label="Statement import and validation modes"
      >
        <div className="inline-flex items-center gap-1 rounded-lg border border-border bg-secondary/40 p-1 text-xs">
          <button
            type="button"
            role="tab"
            aria-selected={importMode === 'bulk'}
            onClick={() => setImportMode('bulk')}
            className={`rounded-md px-3.5 py-1.5 font-medium transition-colors cursor-pointer whitespace-nowrap ${
              importMode === 'bulk'
                ? 'bg-card text-foreground shadow-xs'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            Guided Import
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={importMode === 'audit'}
            onClick={() => setImportMode('audit')}
            className={`rounded-md px-3.5 py-1.5 font-medium transition-colors cursor-pointer whitespace-nowrap ${
              importMode === 'audit'
                ? 'bg-card text-foreground shadow-xs'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            Validation &amp; Accuracy Audit
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={importMode === 'single'}
            onClick={() => setImportMode('single')}
            className={`rounded-md px-3.5 py-1.5 font-medium transition-colors cursor-pointer whitespace-nowrap ${
              importMode === 'single'
                ? 'bg-card text-foreground shadow-xs'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            PDF Diagnostics
          </button>
        </div>
      </div>

      {importMode === 'bulk' ? (
        <BulkStatementImporter
          accounts={accounts}
          rules={rules}
          entities={entities}
          pdfParserConfigs={savedPdfConfigs}
          isDemoMode={isDemoMode}
          initialFiles={pendingBulkFiles}
          onConsumedInitialFiles={() => setPendingBulkFiles([])}
          onOpenAdvancedDiagnostics={() => setImportMode('single')}
          onOpenInSingleDebugger={(pdfFile) => {
            setImportMode('single');
            void handleFileSelected(pdfFile);
          }}
          onNavigate={onNavigate}
        />
      ) : importMode === 'audit' ? (
        <StatementValidationAudit
          accounts={accounts}
          transactions={transactions}
          categories={categories}
          rules={rules}
          entities={entities}
          loans={loans}
          loanRepayments={loanRepayments}
          pdfParserConfigs={savedPdfConfigs}
          onDrillDown={onDrillDown}
        />
      ) : (
        <>
          {/* Advanced Diagnostics Section Header */}
          <div className="flex flex-col gap-3 rounded-lg border border-border bg-card px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex flex-wrap items-center gap-3 text-xs">
              <Button
                variant="outline"
                size="sm"
                className="h-7 px-2.5 text-xs"
                onClick={() => setImportMode('bulk')}
              >
                ← Back to Guided Import
              </Button>
              <span className="font-semibold text-foreground">
                Advanced PDF Diagnostics &amp; Manual Column Mapping
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-3 text-xs">
              {[
                { id: 'upload', num: '1', label: 'File & Account' },
                { id: 'map', num: '2', label: 'Map / Extract' },
                { id: 'preview', num: '3', label: 'Inspect & Fix' },
                { id: 'done', num: '4', label: 'Imported' },
              ].map((s, idx) => {
                const active = step === s.id;
                return (
                  <React.Fragment key={s.id}>
                    {idx > 0 && <span className="text-muted-foreground/40">/</span>}
                    <span
                      className={
                        active ? 'font-semibold text-primary' : 'font-medium text-muted-foreground'
                      }
                    >
                      {s.num}. {s.label}
                    </span>
                  </React.Fragment>
                );
              })}
            </div>
          </div>

      {/* Demo Data Separation Notice */}
      {isDemoMode && step !== 'done' && (
        <div className="flex items-start gap-3 rounded-lg border border-amber-300/70 bg-amber-50/70 p-4 text-sm text-amber-950 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-100">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
          <div>
            <div className="font-medium">Demo data will be cleared automatically on import</div>
            <div className="mt-0.5 text-xs opacity-90">
              finTrack strictly separates demo data from real uploaded statements. Confirming an import removes all sample demo records first so zero mock transactions are ever mixed with your financial data.
            </div>
          </div>
        </div>
      )}

      {/* STEP 1: Upload + Bank & Account Selection */}
      {step === 'upload' && (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
          <Card className="lg:col-span-5">
            <CardHeader>
              <CardTitle>1. Bank &amp; Target Account</CardTitle>
              <CardDescription>Choose the bank statement format and destination account</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="space-y-1.5">
                <Label htmlFor="import-bank-preset">Bank / Parser Strategy</Label>
                <SelectNative
                  id="import-bank-preset"
                  value={bankPreset}
                  onChange={(e) => setBankPreset(e.target.value as BankSelection)}
                >
                  <option value="AUTO">Auto-Detect Bank (Recommended)</option>
                  {savedPdfConfigs.length > 0 && (
                    <optgroup label="Saved Custom PDF Parser Configs">
                      {savedPdfConfigs.map((cfg) => (
                        <option key={cfg.id} value={`CUSTOM:${cfg.id}`}>
                          Custom: {cfg.name} ({cfg.bankCode})
                        </option>
                      ))}
                    </optgroup>
                  )}
                  <optgroup label="Built-In Bank Strategies">
                    {BANK_PRESETS.map((b) => (
                      <option key={b.code} value={b.code}>
                        {b.label}
                      </option>
                    ))}
                  </optgroup>
                </SelectNative>
                <p className="text-[11px] text-muted-foreground">
                  Auto-Detect inspects statement headers &amp; structure. After uploading any PDF, you can open Debug Mode or Manual Column Mapping to save a reusable config for your bank.
                </p>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="import-target-account">Destination Account</Label>
                <SelectNative
                  id="import-target-account"
                  value={selectedAccountId}
                  onChange={(e) => setSelectedAccountId(e.target.value)}
                >
                  <option value="new">+ Create New Account on Import</option>
                  {realAccounts.map((acc) => (
                    <option key={acc.id} value={acc.id}>
                      {acc.customName} ({acc.bankName} · {acc.accountNumberMasked})
                    </option>
                  ))}
                </SelectNative>
              </div>

              {selectedAccountId === 'new' && (
                <div className="grid grid-cols-1 gap-3 border-t border-border pt-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="new-acc-name">New Account Name</Label>
                    <Input
                      id="new-acc-name"
                      value={newAccountName}
                      onChange={(e) => setNewAccountName(e.target.value)}
                      placeholder="e.g. HDFC Salary"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="new-acc-mask">Last 4 Digits</Label>
                    <Input
                      id="new-acc-mask"
                      value={newAccountMasked}
                      onChange={(e) => setNewAccountMasked(e.target.value)}
                      placeholder="e.g. XXXX4821"
                    />
                  </div>
                </div>
              )}

              <div className="border-t border-border pt-3 text-xs text-muted-foreground">
                <div className="flex items-center gap-1.5 font-medium text-foreground">
                  <ShieldCheck className="h-3.5 w-3.5 text-primary" />
                  100% Local Browser Processing
                </div>
                <p className="mt-1 leading-relaxed">
                  PDFs (including password-protected &amp; scanned PDFs via local OCR), Excel (.xlsx/.xls), and CSV files are parsed strictly in-browser. Nothing is ever uploaded.
                </p>
              </div>
            </CardContent>
          </Card>

          <Card className="lg:col-span-7">
            <CardHeader>
              <CardTitle>2. Upload Statement File</CardTitle>
              <CardDescription>Supports PDF, Excel (.xlsx, .xls), and CSV statements</CardDescription>
            </CardHeader>
            <CardContent className="space-y-5">
              <div
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  const dropped = Array.from(e.dataTransfer.files || []);
                  if (dropped.length > 1) {
                    setPendingBulkFiles(dropped);
                    setImportMode('bulk');
                    return;
                  }
                  const f = dropped[0];
                  if (f) handleFileSelected(f);
                }}
                onClick={() => fileInputRef.current?.click()}
                className="flex cursor-pointer flex-col items-center justify-center rounded-lg border-2 border-dashed border-border bg-secondary/30 px-6 py-12 text-center transition-colors hover:border-primary/60 hover:bg-secondary/50"
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  accept=".csv,.xlsx,.xls,.pdf"
                  className="hidden"
                  onChange={(e) => {
                    const selected = Array.from(e.target.files || []);
                    e.target.value = '';
                    if (selected.length > 1) {
                      setPendingBulkFiles(selected);
                      setImportMode('bulk');
                      return;
                    }
                    const f = selected[0];
                    if (f) handleFileSelected(f);
                  }}
                />
                <FileUp className="h-9 w-9 text-primary" />
                <div className="mt-3 font-display text-base font-semibold text-foreground">
                  {isProcessing ? 'Reading statement locally...' : 'Drop your bank statement here'}
                </div>
                <p className="mt-1 text-xs text-muted-foreground">
                  or click to browse · Accepts .pdf, .xlsx, .xls, and .csv files
                </p>
                <div className="mt-4 flex items-center gap-4 text-xs text-muted-foreground">
                  <span className="inline-flex items-center gap-1">
                    <FileSpreadsheet className="h-3.5 w-3.5" /> CSV / Excel (.xlsx, .xls)
                  </span>
                  <span>·</span>
                  <span className="inline-flex items-center gap-1">
                    <FileText className="h-3.5 w-3.5" /> Digital, Locked &amp; Scanned PDF
                  </span>
                </div>
              </div>

              {/* Optional Sample Templates for verifying import workflow */}
              <div className="flex flex-col gap-2 border-t border-border pt-4 sm:flex-row sm:items-center sm:justify-between">
                <div className="text-xs text-muted-foreground">
                  Optional test templates to verify CSV parsing before uploading your own statement:
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => handleDownloadSample('HDFC')}
                  >
                    <Download className="h-3.5 w-3.5" />
                    HDFC CSV
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => handleDownloadSample('SBI')}
                  >
                    <Download className="h-3.5 w-3.5" />
                    SBI CSV
                  </Button>
                </div>
              </div>
            </CardContent>
          </Card>
        </div>
      )}

      {/* STEP 2A: CSV / Excel Column Mapping & Header Row Selector */}
      {step === 'map' && tabularData && (
        <Card>
          <CardHeader className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <CardTitle>Column Mapping · {file?.name}</CardTitle>
              <CardDescription>
                Header row {tabularData.headerRowIndex + 1} · {tabularData.rows.length} candidate
                data rows detected. Verify column mappings below before extraction.
              </CardDescription>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {tabularData.sheetNames && tabularData.sheetNames.length > 1 && (
                <SelectNative
                  value={tabularData.selectedSheet}
                  onChange={(e) => handleSheetChange(e.target.value)}
                  className="h-8 w-40 text-xs"
                  aria-label="Select Excel worksheet"
                >
                  {tabularData.sheetNames.map((sn) => (
                    <option key={sn} value={sn}>
                      Sheet: {sn}
                    </option>
                  ))}
                </SelectNative>
              )}

              <SelectNative
                value={tabularData.headerRowIndex}
                onChange={(e) => handleHeaderRowChange(Number(e.target.value))}
                className="h-8 w-44 text-xs"
                aria-label="Select header row"
              >
                {tabularData.rawMatrix.slice(0, 35).map((r, idx) => (
                  <option key={idx} value={idx}>
                    Header: Row {idx + 1} ({(r.filter(Boolean)[0] || 'Blank').slice(0, 18)})
                  </option>
                ))}
              </SelectNative>

              <Button variant="outline" size="sm" onClick={resetWizard}>
                Change File
              </Button>
            </div>
          </CardHeader>
          <CardContent className="space-y-6">
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
              {[
                { key: 'dateCol', label: 'Transaction Date *' },
                { key: 'narrationCol', label: 'Narration / Description *' },
                { key: 'debitCol', label: 'Debit / Withdrawal Amt' },
                { key: 'creditCol', label: 'Credit / Deposit Amt' },
                { key: 'amountCol', label: 'Single Amount Col (If Combined)' },
                { key: 'typeCol', label: 'Dr/Cr Indicator Col (If Combined)' },
                { key: 'refCol', label: 'Ref / Cheque No. (Optional)' },
                { key: 'balanceCol', label: 'Closing Balance (Optional)' },
              ].map((field) => (
                <div key={field.key} className="space-y-1.5">
                  <Label>{field.label}</Label>
                  <SelectNative
                    value={mapping[field.key as keyof ColumnMapping]}
                    onChange={(e) => {
                      const val = Number(e.target.value);
                      setMapping((prev) => {
                        const next = { ...prev, [field.key]: val };
                        // Prevent ambiguity: selecting Debit/Credit clears single Amount col, and vice versa
                        if ((field.key === 'debitCol' || field.key === 'creditCol') && val >= 0) {
                          next.amountCol = -1;
                        }
                        if (field.key === 'amountCol' && val >= 0) {
                          next.debitCol = -1;
                          next.creditCol = -1;
                        }
                        return next;
                      });
                    }}
                  >
                    <option value={-1}>— Not Mapped —</option>
                    {tabularData.headers.map((h, idx) => (
                      <option key={idx} value={idx}>
                        Col {idx + 1}: {h || `(Empty ${idx + 1})`}
                      </option>
                    ))}
                  </SelectNative>
                </div>
              ))}
            </div>

            {/* Raw Sample Rows */}
            <div className="space-y-2">
              <div className="text-xs font-medium text-muted-foreground">
                First 5 data rows below header row {tabularData.headerRowIndex + 1}
              </div>
              <div className="overflow-x-auto rounded-md border border-border">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-border bg-secondary/50 text-muted-foreground">
                    <tr>
                      {tabularData.headers.map((h, i) => (
                        <th key={i} className="whitespace-nowrap px-3 py-2 font-medium">
                          {h || `Col ${i + 1}`}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {tabularData.rows.slice(0, 5).map((r, rIdx) => (
                      <tr key={rIdx}>
                        {tabularData.headers.map((_, cIdx) => (
                          <td
                            key={cIdx}
                            className="max-w-xs truncate px-3 py-2 font-mono text-[11px] text-foreground"
                          >
                            {r[cIdx] ?? ''}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={resetWizard}>
                Back
              </Button>
              <Button onClick={handleGeneratePreviewFromMapping}>
                Extract &amp; Preview Transactions
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {/* STEP 2B: Password-Protected, Scanned, or Unrecognized PDF Diagnostics & Local OCR */}
      {step === 'map' && pdfResult && (
        <Card>
          <CardHeader>
            <CardTitle>PDF Extraction Review · {file?.name}</CardTitle>
            <CardDescription>
              {pdfResult.isPasswordProtected
                ? 'Encrypted bank statement PDF — unlock locally in browser'
                : `${pdfResult.pageCount} page${pdfResult.pageCount === 1 ? '' : 's'} analyzed · ${pdfResult.extractedTextChars} selectable text characters extracted`}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-5">
            <div className="flex items-start gap-3 rounded-md border border-amber-300 bg-amber-50/70 p-4 text-sm text-amber-950 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-100">
              {pdfResult.isPasswordProtected ? (
                <Lock className="mt-0.5 h-5 w-5 shrink-0 text-amber-600 dark:text-amber-400" />
              ) : (
                <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-600 dark:text-amber-400" />
              )}
              <div className="space-y-1">
                <div className="font-semibold">
                  {pdfResult.isPasswordProtected
                    ? 'Password-Protected PDF Statement'
                    : pdfResult.isScannedLikely
                      ? 'Scanned or Image-Only PDF Detected'
                      : 'No Structured Transaction Table Detected'}
                </div>
                <p className="text-xs leading-relaxed opacity-90">{pdfResult.warning}</p>
              </div>
            </div>

            {/* Local Password Unlock Form */}
            {pdfResult.isPasswordProtected && (
              <form
                onSubmit={handleUnlockPdfWithPassword}
                className="flex flex-col gap-3 rounded-md border border-border p-4 sm:flex-row sm:items-end"
              >
                <div className="flex-1 space-y-1.5">
                  <Label htmlFor="pdf-password-input">
                    PDF Statement Password (processed locally, never stored or sent)
                  </Label>
                  <Input
                    id="pdf-password-input"
                    type="password"
                    value={pdfPassword}
                    onChange={(e) => setPdfPassword(e.target.value)}
                    placeholder="Enter bank PDF password..."
                    autoFocus
                  />
                </div>
                <Button type="submit" disabled={isProcessing || !pdfPassword.trim()}>
                  <Lock className="h-4 w-4" />
                  {isProcessing ? 'Unlocking...' : 'Unlock & Extract'}
                </Button>
              </form>
            )}

            {/* OCR Progress */}
            {ocrProgress.active && (
              <div className="space-y-2 rounded-md border border-border p-4">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-medium text-foreground">{ocrProgress.status}</span>
                  <span className="font-mono tabular-nums text-muted-foreground">
                    {ocrProgress.pct}%
                  </span>
                </div>
                <div className="h-2 w-full overflow-hidden rounded-full bg-secondary">
                  <div
                    className="h-full bg-primary transition-all duration-200"
                    style={{ width: `${ocrProgress.pct}%` }}
                  />
                </div>
              </div>
            )}

            {/* Manual Parser Strategy Override + Debug Mode & Column Mapper Toolbar on Step 2B */}
            {!pdfResult.isPasswordProtected && (
              <div className="flex flex-col gap-3 rounded-md border border-border bg-secondary/20 p-3.5 lg:flex-row lg:items-end lg:justify-between">
                <div className="flex-1 space-y-1">
                  <Label htmlFor="step2-parser-strategy" className="text-xs">
                    Manual Bank / Saved PDF Parser Configuration
                  </Label>
                  <SelectNative
                    id="step2-parser-strategy"
                    value={bankPreset}
                    onChange={(e) => handleReparsePdfWithBank(e.target.value as BankSelection)}
                    disabled={isProcessing || ocrProgress.active}
                    className="h-8 text-xs sm:max-w-xs"
                  >
                    <option value="AUTO">Auto-Detect Bank</option>
                    {savedPdfConfigs.length > 0 && (
                      <optgroup label="Saved Custom PDF Parser Configs">
                        {savedPdfConfigs.map((cfg) => (
                          <option key={cfg.id} value={`CUSTOM:${cfg.id}`}>
                            Custom: {cfg.name} ({cfg.bankCode})
                          </option>
                        ))}
                      </optgroup>
                    )}
                    <optgroup label="Built-In Bank Strategies">
                      {BANK_PRESETS.map((b) => (
                        <option key={b.code} value={b.code}>
                          {b.label}
                        </option>
                      ))}
                    </optgroup>
                  </SelectNative>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {file && (
                    <Button
                      type="button"
                      variant={showVisualPdfDebugger ? 'default' : 'outline'}
                      size="sm"
                      className="h-8 whitespace-nowrap"
                      onClick={() => setShowVisualPdfDebugger((v) => !v)}
                    >
                      <Eye className="h-3.5 w-3.5" />
                      Visual PDF Debugger
                    </Button>
                  )}
                  {pdfResult.positionedLines && pdfResult.positionedLines.length > 0 && (
                    <Button
                      type="button"
                      variant={showManualPdfMapper ? 'default' : 'outline'}
                      size="sm"
                      className="h-8 whitespace-nowrap"
                      onClick={() => setShowManualPdfMapper((v) => !v)}
                    >
                      <Columns3 className="h-3.5 w-3.5" />
                      Manual Column Mapping
                    </Button>
                  )}
                  <Button
                    type="button"
                    variant={showPdfDebug ? 'default' : 'outline'}
                    size="sm"
                    className="h-8 whitespace-nowrap"
                    onClick={() => setShowPdfDebug((v) => !v)}
                  >
                    <Bug className="h-3.5 w-3.5" />
                    Raw Text Debug
                  </Button>
                </div>
              </div>
            )}

            {/* Visual Side-by-Side PDF Debugger on Step 2B */}
            {showVisualPdfDebugger && !pdfResult.isPasswordProtected && file && (
              <VisualPdfDebugger
                file={file}
                pdfPassword={pdfPassword || undefined}
                pdfResult={pdfResult}
                diagnostics={pdfResult.diagnostics}
                previewRows={reconciledPreviewRows}
                onUpdateRow={updatePreviewRow}
                onSwapRowDebitCredit={handleSwapRowDebitCredit}
                onToggleOpeningBalanceRow={handleToggleOpeningBalanceRow}
                onToggleExcludeRow={handleToggleExcludeRow}
                onPromoteUnrecognizedRow={handlePromoteUnrecognizedRow}
                onOpenManualMapper={() => setShowManualPdfMapper(true)}
                onClose={() => setShowVisualPdfDebugger(false)}
              />
            )}

            {/* Inline Manual Column Mapper on Step 2B */}
            {showManualPdfMapper &&
              !pdfResult.isPasswordProtected &&
              pdfResult.positionedLines &&
              pdfResult.positionedLines.length > 0 && (
                <PdfManualColumnMapper
                  positionedLines={pdfResult.positionedLines}
                  visualColumns={pdfResult.visualColumns || []}
                  detectedBank={pdfResult.diagnostics.detectedBank}
                  pageCount={pdfResult.pageCount}
                  accountId={selectedAccountId}
                  savedConfigs={savedPdfConfigs}
                  activeConfigId={activeCustomConfigId}
                  onApplyConfig={handleApplyManualPdfConfig}
                  onSaveConfig={handleSavePdfConfig}
                  onDeleteConfig={handleDeletePdfConfig}
                  onClose={() => setShowManualPdfMapper(false)}
                />
              )}

            {/* Inline PDF Extraction Debug Mode on Step 2B */}
            {showPdfDebug && !pdfResult.isPasswordProtected && (
              <PdfDebugPanel
                pdfResult={pdfResult}
                diagnostics={pdfResult.diagnostics}
                previewRows={reconciledPreviewRows}
                onPromoteUnrecognizedRow={handlePromoteUnrecognizedRow}
                onOpenManualMapper={() => setShowManualPdfMapper(true)}
              />
            )}

            {/* Extraction Diagnostics Summary on 0-row PDF */}
            {pdfResult.diagnostics && !pdfResult.isPasswordProtected && (
              <div className="grid grid-cols-2 divide-x divide-y divide-border rounded-md border border-border bg-secondary/20 text-xs sm:grid-cols-3 lg:grid-cols-6 lg:divide-y-0">
                <div className="px-3 py-2">
                  <div className="text-[11px] text-muted-foreground">Pages Processed</div>
                  <div className="font-mono font-semibold tabular-nums text-foreground">
                    {pdfResult.diagnostics.pagesProcessed} / {pdfResult.diagnostics.totalPages}
                  </div>
                </div>
                <div className="px-3 py-2">
                  <div className="text-[11px] text-muted-foreground">Raw Lines</div>
                  <div className="font-mono font-semibold tabular-nums text-foreground">
                    {pdfResult.diagnostics.rawLinesExtracted}
                  </div>
                </div>
                <div className="px-3 py-2">
                  <div className="text-[11px] text-muted-foreground">Detected Bank</div>
                  <div className="truncate font-medium text-foreground" title={pdfResult.diagnostics.strategyUsed}>
                    {pdfResult.diagnostics.detectedBank}
                  </div>
                </div>
                <div className="px-3 py-2">
                  <div className="text-[11px] text-muted-foreground">Candidate / Parsed</div>
                  <div className="font-mono font-semibold tabular-nums text-foreground">
                    {pdfResult.diagnostics.totalRowsDetected} / {pdfResult.diagnostics.successfullyParsed}
                  </div>
                </div>
                <div className="px-3 py-2">
                  <div className="text-[11px] text-muted-foreground">Skipped Headers</div>
                  <div className="font-mono font-semibold tabular-nums text-muted-foreground">
                    {pdfResult.diagnostics.skippedRows}
                  </div>
                </div>
                <div className="px-3 py-2">
                  <div className="text-[11px] text-muted-foreground">Unrecognized Rows</div>
                  <div className="font-mono font-semibold tabular-nums text-amber-600 dark:text-amber-400">
                    {pdfResult.diagnostics.unrecognizedRows.length}
                  </div>
                </div>
              </div>
            )}

            {/* Unrecognized rows captured when 0 transactions parsed */}
            {pdfResult.diagnostics && pdfResult.diagnostics.unrecognizedRows.length > 0 && (
              <div className="rounded-md border border-border">
                <div className="border-b border-border bg-secondary/40 px-3.5 py-2 text-xs font-medium text-foreground">
                  Unrecognized Candidate Rows ({pdfResult.diagnostics.unrecognizedRows.length})
                </div>
                <div className="max-h-48 divide-y divide-border overflow-auto text-xs">
                  {pdfResult.diagnostics.unrecognizedRows.slice(0, 25).map((u, idx) => (
                    <div key={idx} className="flex items-start justify-between gap-3 px-3.5 py-2">
                      <div className="min-w-0">
                        <div className="font-mono text-[11px] text-foreground break-all">
                          {u.pageNum ? `[P${u.pageNum}] ` : ''}
                          {u.rawText}
                        </div>
                        <div className="text-[11px] text-amber-700 dark:text-amber-400">{u.reason}</div>
                      </div>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-7 shrink-0 px-2 text-[11px]"
                        onClick={() => handlePromoteUnrecognizedRow(u)}
                      >
                        + Add to Fix
                      </Button>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Raw Extracted Text Inspector (for transparency on unsupported PDFs) */}
            {pdfResult.rawLines.length > 0 && (
              <div className="rounded-md border border-border">
                <button
                  type="button"
                  onClick={() => setShowRawPdfText((v) => !v)}
                  className="flex w-full items-center justify-between px-3.5 py-2.5 text-xs font-medium text-foreground hover:bg-secondary/40 cursor-pointer"
                >
                  <span>Inspect Raw Extracted PDF Lines ({pdfResult.rawLines.length} lines)</span>
                  {showRawPdfText ? (
                    <ChevronUp className="h-4 w-4 text-muted-foreground" />
                  ) : (
                    <ChevronDown className="h-4 w-4 text-muted-foreground" />
                  )}
                </button>
                {showRawPdfText && (
                  <pre className="max-h-56 overflow-auto border-t border-border bg-secondary/20 p-3 font-mono text-[11px] leading-relaxed text-muted-foreground">
                    {pdfResult.rawLines.slice(0, 120).join('\n')}
                  </pre>
                )}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-3">
              <Button variant="outline" onClick={resetWizard} disabled={ocrProgress.active}>
                Upload Another File (CSV / Excel Recommended)
              </Button>
              {!pdfResult.isPasswordProtected &&
                (pdfResult.isScannedLikely || pdfResult.hasScannedPages) && (
                  <Button onClick={handleRunLocalOcr} disabled={ocrProgress.active}>
                    <ScanLine className="h-4 w-4" />
                    {ocrProgress.active
                      ? 'Running Local OCR...'
                      : pdfResult.isScannedLikely
                        ? 'Run Local Browser OCR (Scanned Pages)'
                        : 'Run Hybrid OCR on Scanned Pages Only'}
                  </Button>
                )}
              {!pdfResult.isPasswordProtected &&
                !pdfResult.isScannedLikely &&
                !pdfResult.hasScannedPages && (
                  <div className="text-xs text-muted-foreground">
                    Digital text already extracted ({pdfResult.extractedTextChars} chars) — OCR is skipped on readable PDFs to preserve accuracy.
                  </div>
                )}
            </div>
          </CardContent>
        </Card>
      )}

      {/* STEP 3: Preview, Inline Edit, Validate & Deduplicate */}
      {step === 'preview' && (
        <Card>
          <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <CardTitle>Preview &amp; Validate Extracted Transactions</CardTitle>
              <CardDescription>
                {file?.name} · {previewRows.length} extracted · {previewStats.selected} selected to
                import · {previewStats.duplicates} duplicates · {previewStats.invalid} validation
                issues
              </CardDescription>
            </div>
            <div className="flex flex-wrap shrink-0 items-center gap-2">
              {fileType === 'pdf' && (
                <>
                  <SelectNative
                    value={bankPreset}
                    onChange={(e) => handleReparsePdfWithBank(e.target.value as BankSelection)}
                    className="h-8 w-44 text-xs"
                    aria-label="PDF bank parser strategy"
                    disabled={isProcessing || ocrProgress.active}
                  >
                    <option value="AUTO">
                      Parser: Auto ({extractionDiagnostics?.detectedBank || 'Detect'})
                    </option>
                    {savedPdfConfigs.length > 0 && (
                      <optgroup label="Saved Custom Configs">
                        {savedPdfConfigs.map((cfg) => (
                          <option key={cfg.id} value={`CUSTOM:${cfg.id}`}>
                            Custom: {cfg.name}
                          </option>
                        ))}
                      </optgroup>
                    )}
                    <optgroup label="Built-In Strategies">
                      {BANK_PRESETS.map((b) => (
                        <option key={b.code} value={b.code}>
                          Parser: {b.code}
                        </option>
                      ))}
                    </optgroup>
                  </SelectNative>
                  {file && pdfResult && (
                    <Button
                      type="button"
                      variant={showVisualPdfDebugger ? 'default' : 'outline'}
                      size="sm"
                      className="whitespace-nowrap"
                      onClick={() => setShowVisualPdfDebugger((v) => !v)}
                    >
                      <Eye className="h-3.5 w-3.5" />
                      Visual PDF Debugger
                    </Button>
                  )}
                  {pdfResult?.positionedLines && pdfResult.positionedLines.length > 0 && (
                    <Button
                      type="button"
                      variant={showManualPdfMapper ? 'default' : 'outline'}
                      size="sm"
                      className="whitespace-nowrap"
                      onClick={() => setShowManualPdfMapper((v) => !v)}
                    >
                      <Columns3 className="h-3.5 w-3.5" />
                      Map Columns
                    </Button>
                  )}
                  {pdfResult && (
                    <Button
                      type="button"
                      variant={showPdfDebug ? 'default' : 'outline'}
                      size="sm"
                      className="whitespace-nowrap"
                      onClick={() => setShowPdfDebug((v) => !v)}
                    >
                      <Bug className="h-3.5 w-3.5" />
                      Raw Debug
                    </Button>
                  )}
                </>
              )}
              {realAccounts.length > 0 && (
                <SelectNative
                  value={selectedAccountId}
                  onChange={(e) => handleTargetAccountChangeInFlow(e.target.value)}
                  className="h-8 w-44 text-xs"
                  aria-label="Target bank account"
                >
                  <option value="new">+ New Account</option>
                  {realAccounts.map((acc) => (
                    <option key={acc.id} value={acc.id}>
                      {acc.customName}
                    </option>
                  ))}
                </SelectNative>
              )}
              <Button
                variant="outline"
                size="sm"
                className="whitespace-nowrap"
                onClick={handleSwapAllDebitCredit}
                title="Swap Debit and Credit columns on all rows if bank signs were inverted"
              >
                <ArrowLeftRight className="h-3.5 w-3.5" />
                Swap Dr/Cr
              </Button>
              <Button variant="outline" size="sm" onClick={resetWizard}>
                Cancel
              </Button>
              <Button
                size="sm"
                className="whitespace-nowrap"
                onClick={handleConfirmImport}
                disabled={isProcessing || previewStats.selected === 0}
              >
                <Plus className="h-4 w-4" />
                {isProcessing
                  ? 'Importing...'
                  : `Import ${previewStats.selected} Transaction${previewStats.selected === 1 ? '' : 's'}`}
              </Button>
            </div>
          </CardHeader>

          <CardContent className="space-y-4">
            {/* Visual Side-by-Side PDF Debugger on Step 3 */}
            {showVisualPdfDebugger && fileType === 'pdf' && file && pdfResult && (
              <VisualPdfDebugger
                file={file}
                pdfPassword={pdfPassword || undefined}
                pdfResult={pdfResult}
                diagnostics={extractionDiagnostics}
                previewRows={reconciledPreviewRows}
                onUpdateRow={updatePreviewRow}
                onSwapRowDebitCredit={handleSwapRowDebitCredit}
                onToggleOpeningBalanceRow={handleToggleOpeningBalanceRow}
                onToggleExcludeRow={handleToggleExcludeRow}
                onPromoteUnrecognizedRow={handlePromoteUnrecognizedRow}
                onOpenManualMapper={() => setShowManualPdfMapper(true)}
                onClose={() => setShowVisualPdfDebugger(false)}
              />
            )}

            {/* Inline Manual Column Mapper on Step 3 */}
            {showManualPdfMapper &&
              fileType === 'pdf' &&
              pdfResult?.positionedLines &&
              pdfResult.positionedLines.length > 0 && (
                <PdfManualColumnMapper
                  positionedLines={pdfResult.positionedLines}
                  visualColumns={pdfResult.visualColumns || []}
                  detectedBank={extractionDiagnostics?.detectedBank || 'GENERIC'}
                  pageCount={pdfResult.pageCount}
                  accountId={selectedAccountId}
                  savedConfigs={savedPdfConfigs}
                  activeConfigId={activeCustomConfigId}
                  onApplyConfig={handleApplyManualPdfConfig}
                  onSaveConfig={handleSavePdfConfig}
                  onDeleteConfig={handleDeletePdfConfig}
                  onClose={() => setShowManualPdfMapper(false)}
                />
              )}

            {/* Inline PDF Debug Mode Panel on Step 3 */}
            {showPdfDebug && fileType === 'pdf' && pdfResult && (
              <PdfDebugPanel
                pdfResult={pdfResult}
                diagnostics={extractionDiagnostics}
                previewRows={reconciledPreviewRows}
                onPromoteUnrecognizedRow={handlePromoteUnrecognizedRow}
                onOpenManualMapper={() => setShowManualPdfMapper(true)}
              />
            )}

            {pdfResult?.warning && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-300/70 bg-amber-50/60 px-3.5 py-2.5 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-200">
                <span>{pdfResult.warning}</span>
                {pdfResult.hasScannedPages && !ocrProgress.active && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-7 px-2.5 text-[11px]"
                    onClick={handleRunLocalOcr}
                  >
                    <ScanLine className="h-3.5 w-3.5" />
                    OCR Scanned Pages Only
                  </Button>
                )}
              </div>
            )}

            {/* Extraction Diagnostics & Balance Reconciliation Strip */}
            {extractionDiagnostics && (
              <div className="rounded-md border border-border bg-secondary/20">
                <div className="grid grid-cols-2 divide-x divide-y divide-border text-xs sm:grid-cols-3 lg:grid-cols-7 lg:divide-y-0">
                  <div className="px-3 py-2">
                    <div className="text-[11px] text-muted-foreground">Strategy &amp; Method</div>
                    <div
                      className="truncate font-medium text-foreground"
                      title={`${extractionDiagnostics.strategyUsed}${
                        extractionDiagnostics.bankDetectionReason
                          ? ` — ${extractionDiagnostics.bankDetectionReason}`
                          : ''
                      }`}
                    >
                      {extractionDiagnostics.detectedBank} ·{' '}
                      {extractionDiagnostics.extractionMethod === 'hybrid_ocr'
                        ? `Hybrid OCR${
                            extractionDiagnostics.ocrAverageConfidence !== undefined
                              ? ` ${extractionDiagnostics.ocrAverageConfidence}%`
                              : ''
                          }`
                        : extractionDiagnostics.extractionMethod === 'ocr'
                          ? `OCR${
                              extractionDiagnostics.ocrAverageConfidence !== undefined
                                ? ` ${extractionDiagnostics.ocrAverageConfidence}%`
                                : ''
                            }`
                          : extractionDiagnostics.extractionMethod === 'tabular'
                            ? extractionDiagnostics.fileType.toUpperCase()
                            : 'Digital Text'}
                    </div>
                  </div>
                  <div className="px-3 py-2">
                    <div className="text-[11px] text-muted-foreground">Pages / Confidence</div>
                    <div className="font-mono font-semibold tabular-nums text-foreground">
                      {extractionDiagnostics.pagesProcessed}/{extractionDiagnostics.totalPages}p
                      {extractionDiagnostics.parsingConfidence !== undefined &&
                      extractionDiagnostics.parsingConfidence > 0
                        ? ` · ${extractionDiagnostics.parsingConfidence}%`
                        : ` · ${extractionDiagnostics.rawLinesExtracted}L`}
                    </div>
                  </div>
                  <div className="px-3 py-2">
                    <div className="text-[11px] text-muted-foreground">Detected / Parsed</div>
                    <div className="font-mono font-semibold tabular-nums text-foreground">
                      {previewRows.length + extractionDiagnostics.unrecognizedRows.length} /{' '}
                      {previewRows.length}
                    </div>
                  </div>
                  <div className="px-3 py-2">
                    <div className="text-[11px] text-muted-foreground">Valid / Uncertain</div>
                    <div className="font-mono font-semibold tabular-nums text-foreground">
                      <span className="text-emerald-600 dark:text-emerald-400">
                        {previewStats.validCount}
                      </span>
                      {' / '}
                      <span
                        className={
                          previewStats.reviewCount + previewStats.mismatches > 0
                            ? 'text-amber-600 dark:text-amber-400'
                            : 'text-muted-foreground'
                        }
                      >
                        {previewStats.reviewCount + previewStats.mismatches}
                      </span>
                    </div>
                  </div>
                  <div className="px-3 py-2">
                    <div className="text-[11px] text-muted-foreground">Skipped / Unrecognized</div>
                    <div className="font-mono font-semibold tabular-nums text-foreground">
                      <span className="text-muted-foreground">
                        {extractionDiagnostics.skippedRows}
                      </span>
                      {' / '}
                      <span
                        className={
                          extractionDiagnostics.unrecognizedRows.length > 0
                            ? 'text-amber-600 dark:text-amber-400'
                            : 'text-muted-foreground'
                        }
                      >
                        {extractionDiagnostics.unrecognizedRows.length}
                      </span>
                    </div>
                  </div>
                  <div className="px-3 py-2 sm:col-span-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] text-muted-foreground">
                        Balance Validation (Open + Cr − Dr = Close)
                      </span>
                      {liveReconciliation && liveReconciliation.status === 'matched' && (
                        <span className="text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
                          Matched
                        </span>
                      )}
                      {liveReconciliation && liveReconciliation.status === 'mismatch' && (
                        <span className="text-[11px] font-medium text-amber-600 dark:text-amber-400">
                          Diff {formatINR(Math.abs(liveReconciliation.discrepancy ?? 0))}
                        </span>
                      )}
                      {(!liveReconciliation || liveReconciliation.status === 'unavailable') && (
                        <span className="text-[11px] text-muted-foreground">No balance col</span>
                      )}
                    </div>
                    {liveReconciliation &&
                    liveReconciliation.openingBalance !== undefined &&
                    liveReconciliation.closingBalance !== undefined ? (
                      <div
                        className="truncate font-mono text-[11px] tabular-nums text-foreground"
                        title={`Opening ${formatINR(liveReconciliation.openingBalance)} + Credits ${formatINR(liveReconciliation.totalCredits)} - Debits ${formatINR(liveReconciliation.totalDebits)} = Expected ${formatINR(liveReconciliation.expectedClosingBalance ?? 0)} vs Actual ${formatINR(liveReconciliation.closingBalance)}`}
                      >
                        {formatINR(liveReconciliation.openingBalance)} +{' '}
                        {formatINR(liveReconciliation.totalCredits)} −{' '}
                        {formatINR(liveReconciliation.totalDebits)} →{' '}
                        {formatINR(liveReconciliation.closingBalance)}
                      </div>
                    ) : (
                      <div className="text-[11px] text-muted-foreground">
                        Opening &amp; closing balance not present in statement
                      </div>
                    )}
                  </div>
                </div>

                {(extractionDiagnostics.unrecognizedRows.length > 0 ||
                  extractionDiagnostics.parsingErrors.length > 0 ||
                  (extractionDiagnostics.skippedReasonCounts &&
                    Object.keys(extractionDiagnostics.skippedReasonCounts).length > 0)) && (
                  <div className="border-t border-border">
                    <button
                      type="button"
                      onClick={() => setShowDiagnosticsDetails((v) => !v)}
                      className="flex w-full items-center justify-between px-3 py-2 text-xs font-medium text-foreground hover:bg-secondary/40 cursor-pointer"
                    >
                      <span>
                        Extraction Validation Report · {extractionDiagnostics.skippedRows} skipped ·{' '}
                        {extractionDiagnostics.unrecognizedRows.length} unrecognized row
                        {extractionDiagnostics.unrecognizedRows.length === 1 ? '' : 's'}
                        {extractionDiagnostics.parsingErrors.length > 0
                          ? ` · ${extractionDiagnostics.parsingErrors.length} alert${
                              extractionDiagnostics.parsingErrors.length === 1 ? '' : 's'
                            }`
                          : ''}
                      </span>
                      {showDiagnosticsDetails ? (
                        <ChevronUp className="h-3.5 w-3.5 text-muted-foreground" />
                      ) : (
                        <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" />
                      )}
                    </button>

                    {showDiagnosticsDetails && (
                      <div className="space-y-3 border-t border-border bg-background/60 p-3 text-xs">
                        {extractionDiagnostics.skippedReasonCounts &&
                          Object.keys(extractionDiagnostics.skippedReasonCounts).length > 0 && (
                            <div className="space-y-1">
                              <div className="font-medium text-muted-foreground">
                                Skipped Row Reasons ({extractionDiagnostics.skippedRows} non-transaction lines excluded)
                              </div>
                              <div className="flex flex-wrap gap-1.5">
                                {Object.entries(extractionDiagnostics.skippedReasonCounts)
                                  .sort((a, b) => b[1] - a[1])
                                  .map(([reason, count]) => (
                                    <span
                                      key={reason}
                                      className="rounded border border-border bg-card px-2 py-0.5 text-[11px] text-foreground"
                                    >
                                      {reason}{' '}
                                      <span className="font-mono font-semibold tabular-nums text-muted-foreground">
                                        ({count})
                                      </span>
                                    </span>
                                  ))}
                              </div>
                            </div>
                          )}

                        {extractionDiagnostics.parsingErrors.length > 0 && (
                          <div className="space-y-1">
                            <div className="font-medium text-muted-foreground">
                              Validation &amp; Parser Notes
                            </div>
                            <ul className="list-disc space-y-0.5 pl-4 text-amber-800 dark:text-amber-300">
                              {extractionDiagnostics.parsingErrors.map((err, idx) => (
                                <li key={idx}>{err}</li>
                              ))}
                            </ul>
                          </div>
                        )}

                        {extractionDiagnostics.unrecognizedRows.length > 0 && (
                          <div className="space-y-1.5">
                            <div className="font-medium text-muted-foreground">
                              Unrecognized Rows (never silently discarded — review or add inline)
                            </div>
                            <div className="max-h-44 divide-y divide-border overflow-auto rounded border border-border bg-card">
                              {extractionDiagnostics.unrecognizedRows.map((u, idx) => (
                                <div
                                  key={`${u.rowIndex}-${idx}`}
                                  className="flex items-start justify-between gap-3 px-3 py-2"
                                >
                                  <div className="min-w-0">
                                    <div className="font-mono text-[11px] text-foreground break-all">
                                      {u.pageNum ? `[Page ${u.pageNum} · Row ${u.rowIndex}] ` : `[Row ${u.rowIndex}] `}
                                      {u.rawText}
                                    </div>
                                    <div className="text-[11px] text-amber-700 dark:text-amber-400">
                                      {u.reason}
                                    </div>
                                  </div>
                                  <Button
                                    type="button"
                                    variant="outline"
                                    size="sm"
                                    className="h-7 shrink-0 px-2 text-[11px]"
                                    onClick={() => handlePromoteUnrecognizedRow(u)}
                                  >
                                    + Add to Fix
                                  </Button>
                                </div>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* Totals & Filter Strip */}
            <div className="flex flex-wrap items-center justify-between gap-4 border-y border-border py-2.5 text-xs">
              <div className="flex flex-wrap items-center gap-1">
                {[
                  { id: 'all' as const, label: `All (${reconciledPreviewRows.length})` },
                  { id: 'valid' as const, label: `Valid (${previewStats.validCount})` },
                  ...(previewStats.mismatches > 0
                    ? [{ id: 'mismatches' as const, label: `Bal Mismatches (${previewStats.mismatches})` }]
                    : []),
                  ...(previewStats.reviewCount > 0
                    ? [{ id: 'review' as const, label: `Needs Review (${previewStats.reviewCount})` }]
                    : []),
                  ...(previewStats.excludedCount > 0
                    ? [{ id: 'excluded' as const, label: `Opening / Excluded (${previewStats.excludedCount})` }]
                    : []),
                  { id: 'duplicates' as const, label: `Duplicates (${previewStats.duplicates})` },
                  { id: 'errors' as const, label: `Errors (${previewStats.invalid})` },
                ].map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    onClick={() => setPreviewFilter(f.id)}
                    className={`rounded px-2.5 py-1 text-xs font-medium cursor-pointer transition-colors ${
                      previewFilter === f.id
                        ? 'bg-primary text-primary-foreground'
                        : 'text-muted-foreground hover:bg-secondary hover:text-foreground'
                    }`}
                  >
                    {f.label}
                  </button>
                ))}
              </div>

              <div className="flex flex-wrap items-center gap-5">
                <div>
                  <span className="text-muted-foreground">Selected Debits: </span>
                  <span className="font-mono font-semibold tabular-nums text-foreground">
                    {formatINR(previewStats.totalDebit)}
                  </span>
                </div>
                <div>
                  <span className="text-muted-foreground">Selected Credits: </span>
                  <span className="font-mono font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
                    {formatINR(previewStats.totalCredit)}
                  </span>
                </div>
                <button
                  type="button"
                  className="font-medium text-primary hover:underline cursor-pointer"
                  onClick={() =>
                    setPreviewRows((prev) =>
                      prev.map((r) => ({
                        ...r,
                        userConfirmed: undefined,
                        selected:
                          !isNonTransactionRole(r.rowRole) &&
                          !r.isDuplicate &&
                          r.validationErrors.length === 0 &&
                          !r.isUncertainOcr &&
                          !r.needsManualReview &&
                          r.reconciliation?.status !== 'mismatch',
                      }))
                    )
                  }
                >
                  Reset Selection
                </button>
              </div>
            </div>

            {/* Editable Preview Grid with Running Balance, Reconciliation, Classification & Field Confidence */}
            <div className="max-h-[540px] overflow-auto rounded-md border border-border">
              <table className="w-full text-left text-xs">
                <thead className="sticky top-0 z-10 border-b border-border bg-secondary text-muted-foreground">
                  <tr>
                    <th className="w-9 px-3 py-2.5">
                      <input
                        type="checkbox"
                        aria-label="Toggle visible rows"
                        checked={
                          displayedPreviewRows.filter((r) => !isNonTransactionRole(r.rowRole)).length > 0 &&
                          displayedPreviewRows
                            .filter((r) => !isNonTransactionRole(r.rowRole))
                            .every((r) => r.selected || r.validationErrors.length > 0)
                        }
                        onChange={(e) => {
                          const checked = e.target.checked;
                          const visibleSet = new Set(displayedPreviewRows.map((r) => r.tempId));
                          setPreviewRows((prev) =>
                            prev.map((r) =>
                              visibleSet.has(r.tempId)
                                ? {
                                    ...r,
                                    userConfirmed: checked ? true : undefined,
                                    selected:
                                      checked &&
                                      !isNonTransactionRole(r.rowRole) &&
                                      r.validationErrors.length === 0,
                                  }
                                : r
                            )
                          );
                        }}
                        className="accent-primary"
                      />
                    </th>
                    <th className="px-2.5 py-2.5 font-medium">Date</th>
                    <th className="px-2.5 py-2.5 font-medium">Description, Beneficiary &amp; Original PDF Narration</th>
                    <th className="px-2.5 py-2.5 font-medium">Debit (₹)</th>
                    <th className="px-2.5 py-2.5 font-medium">Credit (₹)</th>
                    <th className="px-2.5 py-2.5 font-medium">Balance (₹)</th>
                    <th className="px-2 py-2.5 text-center font-medium">Row Actions</th>
                    <th className="px-2.5 py-2.5 font-medium">Classification &amp; Category</th>
                    <th className="px-2.5 py-2.5 font-medium">Field Confidence &amp; Reconciliation</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {displayedPreviewRows.length === 0 ? (
                    <tr>
                      <td colSpan={9} className="px-4 py-10 text-center text-muted-foreground">
                        No rows match this preview filter.
                      </td>
                    </tr>
                  ) : (
                    displayedPreviewRows.map((row) => {
                      const nonTx = isNonTransactionRole(row.rowRole);
                      const rec = row.reconciliation;
                      const isMismatch = !nonTx && rec?.status === 'mismatch';
                      return (
                        <tr
                          key={row.tempId}
                          className={
                            nonTx
                              ? 'bg-secondary/35 opacity-75'
                              : row.validationErrors.length > 0
                                ? 'bg-red-50/40 dark:bg-red-950/20'
                                : isMismatch
                                  ? 'bg-amber-50/60 dark:bg-amber-950/25'
                                  : row.isDuplicate
                                    ? 'bg-amber-50/35 dark:bg-amber-950/15 opacity-80'
                                    : 'hover:bg-secondary/30'
                          }
                        >
                          <td className="px-3 py-2 align-top">
                            <input
                              type="checkbox"
                              checked={row.selected}
                              disabled={nonTx}
                              onChange={(e) =>
                                updatePreviewRow(row.tempId, {
                                  selected: e.target.checked,
                                  userConfirmed: e.target.checked ? true : undefined,
                                })
                              }
                              className="mt-1 accent-primary disabled:opacity-40"
                            />
                          </td>
                          <td className="px-2.5 py-2 align-top">
                            <Input
                              value={row.date}
                              onChange={(e) => updatePreviewRow(row.tempId, { date: e.target.value })}
                              className="h-7 w-28 px-2 font-mono text-xs"
                              placeholder="YYYY-MM-DD"
                            />
                            {row.pageNum !== undefined && (
                              <div className="mt-1 font-mono text-[10px] tabular-nums text-muted-foreground">
                                Page {row.pageNum}
                              </div>
                            )}
                          </td>
                          <td className="px-2.5 py-2 align-top">
                            <div className="flex flex-col gap-1">
                              <Input
                                value={row.description}
                                disabled={nonTx}
                                onChange={(e) =>
                                  updatePreviewRow(row.tempId, { description: e.target.value })
                                }
                                placeholder="Corrected narration / description"
                                className="h-7 min-w-48 px-2 text-xs font-medium"
                              />
                              <Input
                                value={row.beneficiary}
                                disabled={nonTx}
                                onChange={(e) =>
                                  updatePreviewRow(row.tempId, { beneficiary: e.target.value })
                                }
                                placeholder="Beneficiary / Merchant"
                                className="h-6 min-w-48 px-2 text-[11px] text-muted-foreground"
                              />
                            </div>
                            <div
                              className="mt-1 max-w-sm truncate font-mono text-[10px] text-muted-foreground"
                              title={`Original statement narration (preserved verbatim): ${row.originalNarration}`}
                            >
                              Orig: {row.originalNarration}
                            </div>
                            {row.referenceNo && (
                              <div className="mt-0.5 font-mono text-[10px] text-muted-foreground">
                                Ref: {row.referenceNo}
                              </div>
                            )}
                          </td>
                          <td className="px-2.5 py-2 align-top">
                            <Input
                              type="number"
                              step="0.01"
                              disabled={nonTx}
                              value={row.debit || ''}
                              onChange={(e) =>
                                updatePreviewRow(row.tempId, {
                                  debit: Math.max(0, Number(e.target.value) || 0),
                                })
                              }
                              className="h-7 w-24 px-2 text-right font-mono text-xs tabular-nums"
                            />
                          </td>
                          <td className="px-2.5 py-2 align-top">
                            <Input
                              type="number"
                              step="0.01"
                              disabled={nonTx}
                              value={row.credit || ''}
                              onChange={(e) =>
                                updatePreviewRow(row.tempId, {
                                  credit: Math.max(0, Number(e.target.value) || 0),
                                })
                              }
                              className="h-7 w-24 px-2 text-right font-mono text-xs tabular-nums"
                            />
                          </td>
                          <td className="px-2.5 py-2 align-top">
                            <Input
                              type="number"
                              step="0.01"
                              value={row.balance !== undefined ? row.balance : ''}
                              onChange={(e) => {
                                const raw = e.target.value.trim();
                                updatePreviewRow(row.tempId, {
                                  balance: raw === '' ? undefined : Number(raw),
                                });
                              }}
                              placeholder="—"
                              className="h-7 w-24 px-2 text-right font-mono text-xs tabular-nums"
                            />
                          </td>
                          <td className="px-2 py-2 align-top">
                            <div className="flex items-center justify-center gap-1">
                              {!nonTx && (
                                <button
                                  type="button"
                                  onClick={() => handleSwapRowDebitCredit(row.tempId)}
                                  className={`rounded p-1 cursor-pointer ${
                                    rec?.swapFixesBalance
                                      ? 'bg-amber-100 text-amber-800 hover:bg-amber-200 dark:bg-amber-900/50 dark:text-amber-300'
                                      : 'text-muted-foreground hover:bg-secondary hover:text-foreground'
                                  }`}
                                  title={
                                    rec?.swapFixesBalance
                                      ? 'Swapping Debit & Credit resolves this balance mismatch!'
                                      : 'Flip Debit / Credit direction'
                                  }
                                  aria-label="Swap debit and credit"
                                >
                                  <ArrowLeftRight className="h-3.5 w-3.5" />
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => handleToggleOpeningBalanceRow(row.tempId)}
                                className={`rounded p-1 cursor-pointer ${
                                  row.rowRole === 'opening_balance'
                                    ? 'bg-primary/15 text-primary'
                                    : 'text-muted-foreground hover:bg-secondary hover:text-foreground'
                                }`}
                                title={
                                  row.rowRole === 'opening_balance'
                                    ? 'Restore row back to regular transaction'
                                    : 'Mark row as Opening Balance (excludes from income/expenses & sets reconciliation anchor)'
                                }
                                aria-label="Mark as opening balance"
                              >
                                <BookmarkCheck className="h-3.5 w-3.5" />
                              </button>
                              <button
                                type="button"
                                onClick={() => handleToggleExcludeRow(row.tempId)}
                                className={`rounded p-1 cursor-pointer ${
                                  row.rowRole === 'excluded_header_footer'
                                    ? 'bg-secondary text-foreground'
                                    : 'text-muted-foreground hover:bg-secondary hover:text-red-600'
                                }`}
                                title={
                                  row.rowRole === 'excluded_header_footer'
                                    ? 'Restore excluded row'
                                    : 'Exclude as header / footer / summary row'
                                }
                                aria-label="Exclude header or footer row"
                              >
                                {row.rowRole === 'excluded_header_footer' ? (
                                  <RotateCcw className="h-3.5 w-3.5" />
                                ) : (
                                  <Ban className="h-3.5 w-3.5" />
                                )}
                              </button>
                            </div>
                          </td>
                          <td className="px-2.5 py-2 align-top">
                            {nonTx ? (
                              <span className="text-[11px] text-muted-foreground">Not imported</span>
                            ) : (
                              <div className="flex flex-col gap-1">
                                <SelectNative
                                  value={row.classification || ''}
                                  onChange={(e) =>
                                    updatePreviewRow(row.tempId, {
                                      classification: (e.target.value || undefined) as
                                        | FinancialClassification
                                        | undefined,
                                      classificationEdited: Boolean(e.target.value),
                                    })
                                  }
                                  className="h-7 w-40 px-2 text-[11px]"
                                  aria-label="Financial classification"
                                >
                                  <option value="">Treatment: Auto</option>
                                  {FINANCIAL_CLASSIFICATIONS.map((c) => (
                                    <option key={c.id} value={c.id}>
                                      {c.shortLabel}
                                    </option>
                                  ))}
                                </SelectNative>
                                <SelectNative
                                  value={row.categoryId || ''}
                                  onChange={(e) =>
                                    updatePreviewRow(row.tempId, {
                                      categoryId: e.target.value || undefined,
                                      categoryConfidence: e.target.value ? 'manual' : 'uncategorized',
                                    })
                                  }
                                  className="h-7 w-40 px-2 text-[11px]"
                                  aria-label="Transaction category"
                                >
                                  <option value="">
                                    {row.suggestedCategoryId
                                      ? `Review: ${categoryMap.get(row.suggestedCategoryId)?.name || 'Suggested'}`
                                      : 'Category: Uncategorized'}
                                  </option>
                                  {categories.map((c) => (
                                    <option key={c.id} value={c.id}>
                                      {c.name}
                                    </option>
                                  ))}
                                </SelectNative>
                              </div>
                            )}
                          </td>
                          <td className="whitespace-nowrap px-2.5 py-2 align-top text-[11px]">
                            {row.rowRole === 'opening_balance' ? (
                              <div>
                                <span className="font-medium text-primary">
                                  Opening Balance (Anchor)
                                </span>
                                <div className="text-[10px] text-muted-foreground">
                                  Excluded from income/expense
                                </div>
                              </div>
                            ) : row.rowRole === 'closing_balance' ||
                              row.rowRole === 'carried_forward' ? (
                              <div>
                                <span className="font-medium text-muted-foreground">
                                  {row.rowRole === 'closing_balance'
                                    ? 'Closing Balance'
                                    : 'Carried Forward'}
                                </span>
                                <div className="text-[10px] text-muted-foreground">
                                  Excluded from transactions
                                </div>
                              </div>
                            ) : row.rowRole === 'excluded_header_footer' ? (
                              <span className="text-muted-foreground">Excluded Header/Footer</span>
                            ) : row.validationErrors.length > 0 ? (
                              <span className="font-medium text-red-600 dark:text-red-400">
                                {row.validationErrors[0]}
                              </span>
                            ) : row.isDuplicate ? (
                              <span className="font-medium text-amber-600 dark:text-amber-400">
                                Duplicate (Skipped)
                              </span>
                            ) : isMismatch ? (
                              <div>
                                <span
                                  className="font-mono font-medium tabular-nums text-amber-600 dark:text-amber-400"
                                  title={`Prev ${formatINR(rec?.previousBalance ?? 0)} + Cr ${formatINR(row.credit)} - Dr ${formatINR(row.debit)} = Exp ${formatINR(rec?.expectedBalance ?? 0)}, but Actual ${formatINR(rec?.actualBalance ?? 0)}`}
                                >
                                  Bal Mismatch Δ {formatINR(Math.abs(rec?.delta ?? 0))}
                                </span>
                                <div className="font-mono text-[10px] tabular-nums text-muted-foreground">
                                  Exp {formatINR(rec?.expectedBalance ?? 0)}
                                  {rec?.swapFixesBalance ? ' · Click ⇄ to fix' : ''}
                                </div>
                              </div>
                            ) : row.needsManualReview || row.isUncertainOcr ? (
                              <span
                                className="font-medium text-amber-600 dark:text-amber-400"
                                title={row.reviewReason}
                              >
                                {row.isUncertainOcr
                                  ? `OCR ${row.ocrConfidence ?? 0}% · Review`
                                  : 'Manual Review Required'}
                              </span>
                            ) : (
                              <div>
                                <span className="text-emerald-600 dark:text-emerald-400">
                                  {rec?.status === 'matched'
                                    ? 'Reconciled'
                                    : rec?.status === 'opening_anchor'
                                      ? 'Valid · Anchor'
                                      : 'Valid'}
                                </span>
                                {row.categoryConfidence === 'high' && (
                                  <span className="font-mono tabular-nums text-muted-foreground">
                                    {' '}
                                    · Auto {row.confidenceScore ?? 90}%
                                  </span>
                                )}
                                {row.categoryConfidence === 'review' && (
                                  <span className="font-mono tabular-nums text-amber-600 dark:text-amber-400">
                                    {' '}
                                    · Cat {row.confidenceScore ?? 62}%
                                  </span>
                                )}
                              </div>
                            )}
                            {!nonTx && row.fieldConfidence && (
                              <div className="mt-1 flex flex-wrap gap-1 font-mono text-[9px]">
                                {(
                                  [
                                    ['Dt', row.fieldConfidence.date, row.fieldConfidence.reasons?.date],
                                    ['Ds', row.fieldConfidence.description, row.fieldConfidence.reasons?.description],
                                    ['Dr', row.fieldConfidence.debit, row.fieldConfidence.reasons?.debit],
                                    ['Cr', row.fieldConfidence.credit, row.fieldConfidence.reasons?.credit],
                                    ['Bl', row.fieldConfidence.balance, row.fieldConfidence.reasons?.balance],
                                  ] as const
                                ).map(([lbl, lvl, reason]) => (
                                  <span
                                    key={lbl}
                                    title={`${lbl}: ${lvl.toUpperCase()}${reason ? ` — ${reason}` : ''}`}
                                    className={`rounded border px-1 py-0.5 leading-none ${
                                      lvl === 'high'
                                        ? 'border-emerald-300/70 text-emerald-700 dark:border-emerald-800 dark:text-emerald-400'
                                        : lvl === 'medium'
                                          ? 'border-amber-300/70 text-amber-700 dark:border-amber-800 dark:text-amber-400'
                                          : lvl === 'low'
                                            ? 'border-red-300/80 bg-red-50/70 font-semibold text-red-700 dark:border-red-800 dark:bg-red-950/30 dark:text-red-300'
                                            : 'border-border text-muted-foreground'
                                    }`}
                                  >
                                    {lbl}:{lvl === 'high' ? '✓' : lvl === 'medium' ? '~' : lvl === 'low' ? '!' : '—'}
                                  </span>
                                ))}
                              </div>
                            )}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </CardContent>
        </Card>
      )}

      {/* STEP 4: Import Complete */}
      {step === 'done' && importSummary && (
        <Card className="mx-auto max-w-xl">
          <CardContent className="flex flex-col items-center py-10 text-center">
            <CheckCircle2 className="h-11 w-11 text-primary" />
            <h2 className="mt-4 font-display text-xl font-semibold text-foreground">
              Statement Imported Successfully
            </h2>
            <p className="mt-1 text-sm text-muted-foreground">
              Saved locally to your browser IndexedDB storage. Original narrations preserved.
            </p>

            <div className="mt-6 grid w-full grid-cols-2 divide-x divide-border rounded-md border border-border bg-secondary/30 py-3 text-center sm:grid-cols-4">
              <div className="px-2">
                <div className="font-mono text-lg font-semibold tabular-nums text-foreground">
                  {importSummary.imported}
                </div>
                <div className="text-[11px] text-muted-foreground">Imported</div>
              </div>
              <div className="px-2">
                <div className="font-mono text-lg font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
                  {importSummary.autoCategorized}
                </div>
                <div className="text-[11px] text-muted-foreground">Auto-Categorized</div>
              </div>
              <div className="px-2">
                <div className="font-mono text-lg font-semibold tabular-nums text-amber-600 dark:text-amber-400">
                  {importSummary.reviewQueued}
                </div>
                <div className="text-[11px] text-muted-foreground">Review Queue</div>
              </div>
              <div className="px-2">
                <div className="font-mono text-lg font-semibold tabular-nums text-muted-foreground">
                  {importSummary.duplicatesSkipped}
                </div>
                <div className="text-[11px] text-muted-foreground">Duplicates Skipped</div>
              </div>
            </div>

            {importSummary.transferMatchesFound > 0 && (
              <p className="mt-3 text-xs text-muted-foreground">
                Detected {importSummary.transferMatchesFound} potential internal transfer match
                {importSummary.transferMatchesFound === 1 ? '' : 'es'} between your bank accounts.
              </p>
            )}

            <div className="mt-7 flex flex-wrap items-center justify-center gap-3">
              <Button onClick={() => onNavigate('transactions')}>View Transactions</Button>
              {importSummary.reviewQueued > 0 && (
                <Button variant="outline" onClick={() => onNavigate('categories')}>
                  Review Queue ({importSummary.reviewQueued})
                </Button>
              )}
              <Button variant="outline" onClick={() => onNavigate('dashboard')}>
                Open Dashboard
              </Button>
              <Button variant="ghost" onClick={resetWizard}>
                Import Another Statement
              </Button>
            </div>
          </CardContent>
        </Card>
      )}
        </>
      )}
    </div>
  );
}
