import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeftRight,
  Ban,
  BookmarkCheck,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Columns3,
  Eye,
  Plus,
  RotateCcw,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { Button } from './ui/button';
import { Input, SelectNative } from './ui/input';
import { FINANCIAL_CLASSIFICATIONS } from '../lib/engine/accountingEngine';
import { isNonTransactionRole, pdfjsLib } from '../lib/parser/statementParser';
import type { PdfExtractionResult } from '../lib/parser/statementCore';
import type {
  ExtractionDiagnostics,
  FieldConfidenceLevel,
  FinancialClassification,
  ParsedRowPreview,
  PdfFieldBoundingBox,
  UnrecognizedRow,
} from '../types/finance';
import { formatINR } from '../lib/utils';

type HighlightFieldKey = 'date' | 'narration' | 'reference' | 'debit' | 'credit' | 'balance';

interface FieldStyleMeta {
  key: HighlightFieldKey;
  label: string;
  shortTag: string;
  stroke: string;
  fill: string;
  swatchClass: string;
}

const FIELD_STYLES: FieldStyleMeta[] = [
  {
    key: 'date',
    label: 'Date',
    shortTag: 'DATE',
    stroke: '#0284c7',
    fill: 'rgba(2, 132, 199, 0.16)',
    swatchClass: 'bg-sky-600',
  },
  {
    key: 'narration',
    label: 'Narration',
    shortTag: 'NARR',
    stroke: '#4f46e5',
    fill: 'rgba(79, 70, 229, 0.13)',
    swatchClass: 'bg-indigo-600',
  },
  {
    key: 'reference',
    label: 'Ref No.',
    shortTag: 'REF',
    stroke: '#7c3aed',
    fill: 'rgba(124, 58, 237, 0.15)',
    swatchClass: 'bg-violet-600',
  },
  {
    key: 'debit',
    label: 'Debit',
    shortTag: 'DR',
    stroke: '#e11d48',
    fill: 'rgba(225, 29, 72, 0.16)',
    swatchClass: 'bg-rose-600',
  },
  {
    key: 'credit',
    label: 'Credit',
    shortTag: 'CR',
    stroke: '#059669',
    fill: 'rgba(5, 150, 105, 0.16)',
    swatchClass: 'bg-emerald-600',
  },
  {
    key: 'balance',
    label: 'Balance',
    shortTag: 'BAL',
    stroke: '#d97706',
    fill: 'rgba(217, 119, 6, 0.16)',
    swatchClass: 'bg-amber-600',
  },
];

const FIELD_STYLE_MAP = new Map<HighlightFieldKey, FieldStyleMeta>(
  FIELD_STYLES.map((f) => [f.key, f])
);

interface VisualPdfDebuggerProps {
  file: File;
  pdfPassword?: string;
  pdfResult: PdfExtractionResult;
  diagnostics: ExtractionDiagnostics | null;
  previewRows: ParsedRowPreview[];
  onUpdateRow: (tempId: string, patch: Partial<ParsedRowPreview>) => void;
  onSwapRowDebitCredit: (tempId: string) => void;
  onToggleOpeningBalanceRow: (tempId: string) => void;
  onToggleExcludeRow: (tempId: string) => void;
  onPromoteUnrecognizedRow?: (row: UnrecognizedRow) => void;
  onOpenManualMapper?: () => void;
  onClose?: () => void;
}

interface ProjectedBox {
  rowTempId: string;
  field: HighlightFieldKey;
  left: number;
  top: number;
  width: number;
  height: number;
  text: string;
  pdfX: number;
  pdfY: number;
}

function ConfidenceChip({
  label,
  level,
  reason,
}: {
  label: string;
  level?: FieldConfidenceLevel;
  reason?: string;
}) {
  const safeLevel: FieldConfidenceLevel = level || 'missing';
  const styleClass =
    safeLevel === 'high'
      ? 'border-emerald-300/80 bg-emerald-50/70 text-emerald-800 dark:border-emerald-800/70 dark:bg-emerald-950/40 dark:text-emerald-300'
      : safeLevel === 'medium'
        ? 'border-amber-300/80 bg-amber-50/70 text-amber-800 dark:border-amber-800/70 dark:bg-amber-950/40 dark:text-amber-300'
        : safeLevel === 'low'
          ? 'border-red-300/90 bg-red-50/80 text-red-800 dark:border-red-800/70 dark:bg-red-950/40 dark:text-red-300 font-semibold'
          : 'border-border bg-secondary/50 text-muted-foreground';

  const symbol =
    safeLevel === 'high' ? '✓' : safeLevel === 'medium' ? '~' : safeLevel === 'low' ? '!' : '—';

  return (
    <span
      className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[10px] leading-none ${styleClass}`}
      title={`${label}: ${safeLevel.toUpperCase()}${reason ? ` — ${reason}` : ''}`}
    >
      <span>{label}</span>
      <span>{symbol}</span>
    </span>
  );
}

export const VisualPdfDebugger: React.FC<VisualPdfDebuggerProps> = ({
  file,
  pdfPassword,
  pdfResult,
  diagnostics,
  previewRows,
  onUpdateRow,
  onSwapRowDebitCredit,
  onToggleOpeningBalanceRow,
  onToggleExcludeRow,
  onPromoteUnrecognizedRow,
  onOpenManualMapper,
  onClose,
}) => {
  const totalPages = Math.max(1, pdfResult.pageCount || 1);
  const [currentPage, setCurrentPage] = useState<number>(1);
  const [zoom, setZoom] = useState<number>(1.05);
  const [rowScope, setRowScope] = useState<'page' | 'all' | 'flagged'>('page');
  const [selectedRowId, setSelectedRowId] = useState<string | null>(
    () => previewRows[0]?.tempId ?? null
  );
  const [hoveredRowId, setHoveredRowId] = useState<string | null>(null);
  const [showColumnBands, setShowColumnBands] = useState<boolean>(true);
  const [enabledFields, setEnabledFields] = useState<Record<HighlightFieldKey, boolean>>({
    date: true,
    narration: true,
    reference: true,
    debit: true,
    credit: true,
    balance: true,
  });

  // PDF.js rendering state
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const pdfDocRef = useRef<Awaited<ReturnType<typeof pdfjsLib.getDocument>['promise']> | null>(null);
  const renderTaskRef = useRef<{ cancel: () => void } | null>(null);
  const [pdfReadyVersion, setPdfReadyVersion] = useState<number>(0);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [isRenderingPage, setIsRenderingPage] = useState<boolean>(false);
  const [viewportMetrics, setViewportMetrics] = useState<{
    width: number;
    height: number;
    convertRect: ((rect: [number, number, number, number]) => number[]) | null;
  }>({ width: 595, height: 842, convertRect: null });

  // Load PDF document proxy once per uploaded file + password
  useEffect(() => {
    let cancelled = false;
    setRenderError(null);
    let activeLoadingTask: ReturnType<typeof pdfjsLib.getDocument> | null = null;

    const loadDoc = async () => {
      try {
        const buffer = await file.arrayBuffer();
        const loadingTask = pdfjsLib.getDocument({
          data: new Uint8Array(buffer),
          password: pdfPassword || undefined,
        });
        activeLoadingTask = loadingTask;
        const doc = await loadingTask.promise;
        if (cancelled) {
          loadingTask.destroy().catch(() => {});
          return;
        }
        pdfDocRef.current = doc;
        setPdfReadyVersion((v) => v + 1);
      } catch (err) {
        if (!cancelled) {
          setRenderError(
            err instanceof Error
              ? `Could not render original PDF page: ${err.message}`
              : 'Could not render original PDF page.'
          );
        }
      }
    };

    loadDoc();

    return () => {
      cancelled = true;
      if (renderTaskRef.current) {
        try {
          renderTaskRef.current.cancel();
        } catch {
          // ignore
        }
      }
      pdfDocRef.current = null;
      if (activeLoadingTask) {
        activeLoadingTask.destroy().catch(() => {});
      }
    };
  }, [file, pdfPassword]);

  // Render active PDF page onto canvas whenever page, zoom, or doc changes
  useEffect(() => {
    const doc = pdfDocRef.current;
    const canvas = canvasRef.current;
    if (!doc || !canvas) return;

    let cancelled = false;
    setIsRenderingPage(true);
    setRenderError(null);

    const renderPage = async () => {
      try {
        const safePage = Math.max(1, Math.min(currentPage, doc.numPages));
        const page = await doc.getPage(safePage);
        if (cancelled) return;

        const cssViewport = page.getViewport({ scale: zoom });
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const renderViewport = page.getViewport({ scale: zoom * dpr });

        canvas.width = Math.floor(renderViewport.width);
        canvas.height = Math.floor(renderViewport.height);
        canvas.style.width = `${Math.floor(cssViewport.width)}px`;
        canvas.style.height = `${Math.floor(cssViewport.height)}px`;

        const ctx = canvas.getContext('2d');
        if (!ctx) return;

        if (renderTaskRef.current) {
          try {
            renderTaskRef.current.cancel();
          } catch {
            // ignore
          }
        }

        const task = page.render({
          canvasContext: ctx,
          viewport: renderViewport,
          canvas,
        });
        renderTaskRef.current = task;
        await task.promise;

        if (!cancelled) {
          const [a, b, c, d, e, f] = cssViewport.transform;
          setViewportMetrics({
            width: Math.floor(cssViewport.width),
            height: Math.floor(cssViewport.height),
            convertRect: ([x1, y1, x2, y2]: [number, number, number, number]) => [
              a * x1 + c * y1 + e,
              b * x1 + d * y1 + f,
              a * x2 + c * y2 + e,
              b * x2 + d * y2 + f,
            ],
          });
        }
      } catch (err: unknown) {
        const name = (err as { name?: string })?.name;
        if (!cancelled && name !== 'RenderingCancelledException') {
          setRenderError(
            err instanceof Error ? err.message : 'Failed to render PDF page preview.'
          );
        }
      } finally {
        if (!cancelled) setIsRenderingPage(false);
      }
    };

    renderPage();

    return () => {
      cancelled = true;
      if (renderTaskRef.current) {
        try {
          renderTaskRef.current.cancel();
        } catch {
          // ignore
        }
      }
    };
  }, [currentPage, zoom, pdfReadyVersion]);

  // Keep selectedRowId valid when previewRows change
  useEffect(() => {
    if (selectedRowId && previewRows.some((r) => r.tempId === selectedRowId)) return;
    const firstOnPage = previewRows.find((r) => (r.pageNum || 1) === currentPage);
    setSelectedRowId(firstOnPage?.tempId ?? previewRows[0]?.tempId ?? null);
  }, [previewRows, currentPage, selectedRowId]);

  const activeRowId = hoveredRowId || selectedRowId;
  const activeRow = useMemo(
    () => previewRows.find((r) => r.tempId === activeRowId) || null,
    [previewRows, activeRowId]
  );

  const pageRows = useMemo(
    () => previewRows.filter((r) => (r.pageNum || 1) === currentPage),
    [previewRows, currentPage]
  );

  const flaggedRows = useMemo(
    () =>
      previewRows.filter(
        (r) =>
          !isNonTransactionRole(r.rowRole) &&
          (r.reconciliation?.status === 'mismatch' ||
            r.needsManualReview ||
            r.validationErrors.length > 0 ||
            r.fieldConfidence?.date === 'low' ||
            r.fieldConfidence?.debit === 'low' ||
            r.fieldConfidence?.credit === 'low' ||
            r.fieldConfidence?.balance === 'low')
      ),
    [previewRows]
  );

  const visibleRightRows = useMemo(() => {
    if (rowScope === 'all') return previewRows;
    if (rowScope === 'flagged') return flaggedRows;
    return pageRows;
  }, [rowScope, previewRows, flaggedRows, pageRows]);

  const pageUnrecognized = useMemo(
    () =>
      (diagnostics?.unrecognizedRows || []).filter(
        (u) => u.pageNum === undefined || u.pageNum === currentPage
      ),
    [diagnostics, currentPage]
  );

  // Convert PDF coordinate fieldBoxes on the current page into viewport CSS pixel boxes
  const projectedBoxes = useMemo<ProjectedBox[]>(() => {
    const convert = viewportMetrics.convertRect;
    if (!convert) return [];

    const out: ProjectedBox[] = [];
    const pushBox = (rowTempId: string, field: HighlightFieldKey, box?: PdfFieldBoundingBox) => {
      if (!box || box.pageNum !== currentPage || !enabledFields[field]) return;
      const rect = convert([
        Math.max(0, box.x - 1.5),
        box.y - 2,
        box.x + box.width + 1.5,
        box.y + Math.max(8, box.height) + 2,
      ]);
      const left = Math.min(rect[0], rect[2]);
      const top = Math.min(rect[1], rect[3]);
      const width = Math.max(4, Math.abs(rect[2] - rect[0]));
      const height = Math.max(8, Math.abs(rect[3] - rect[1]));
      out.push({
        rowTempId,
        field,
        left,
        top,
        width,
        height,
        text: box.text,
        pdfX: box.x,
        pdfY: box.y,
      });
    };

    for (const row of previewRows) {
      const fb = row.fieldBoxes;
      if (!fb) continue;
      pushBox(row.tempId, 'date', fb.date);
      if (fb.narration) {
        for (const nb of fb.narration) {
          pushBox(row.tempId, 'narration', nb);
        }
      }
      pushBox(row.tempId, 'reference', fb.reference);
      pushBox(row.tempId, 'debit', fb.debit);
      pushBox(row.tempId, 'credit', fb.credit);
      pushBox(row.tempId, 'balance', fb.balance);
    }
    return out;
  }, [previewRows, currentPage, enabledFields, viewportMetrics]);

  // Project detected column X guides onto current page
  const columnGuides = useMemo(() => {
    const convert = viewportMetrics.convertRect;
    if (!convert || !showColumnBands) return [];
    const pageGeom =
      pdfResult.perPageGeometry?.find((g) => g.pageNum === currentPage)?.geometry ||
      pdfResult.perPageGeometry?.[0]?.geometry;
    if (!pageGeom) return [];

    const guides: Array<{ label: string; xPx: number; color: string }> = [];
    const addGuide = (label: string, pdfX: number | undefined, color: string) => {
      if (pdfX === undefined) return;
      const rect = convert([pdfX, 0, pdfX + 1, 10]);
      guides.push({ label, xPx: Math.min(rect[0], rect[2]), color });
    };

    addGuide('Date', pageGeom.dateX, '#0284c7');
    addGuide('Narration', pageGeom.narrationX, '#4f46e5');
    addGuide('Ref', pageGeom.refX, '#7c3aed');
    addGuide('Debit', pageGeom.debitX, '#e11d48');
    addGuide('Credit', pageGeom.creditX, '#059669');
    if (pageGeom.amountX !== undefined && pageGeom.debitX === undefined) {
      addGuide('Amount', pageGeom.amountX, '#e11d48');
    }
    addGuide('Balance', pageGeom.balanceX, '#d97706');
    return guides;
  }, [pdfResult.perPageGeometry, currentPage, showColumnBands, viewportMetrics]);

  const handleFocusRow = (row: ParsedRowPreview) => {
    setSelectedRowId(row.tempId);
    if (row.pageNum && row.pageNum !== currentPage) {
      setCurrentPage(row.pageNum);
    }
  };

  const toggleField = (field: HighlightFieldKey) => {
    setEnabledFields((prev) => ({ ...prev, [field]: !prev[field] }));
  };

  const pageOptions = Array.from({ length: totalPages }, (_, idx) => idx + 1);

  return (
    <div className="rounded-lg border border-border bg-card">
      {/* Top Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border bg-secondary/30 px-4 py-3">
        <div className="flex items-center gap-2.5">
          <Eye className="h-4 w-4 text-primary" />
          <div>
            <div className="text-sm font-semibold text-foreground">
              Visual Side-by-Side PDF Extraction Debugger
            </div>
            <div className="text-[11px] text-muted-foreground">
              Compare the original PDF page (left) against extracted transactions (right). Hover or click any row to inspect exact PDF coordinates and edit inline.
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {onOpenManualMapper && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 text-xs"
              onClick={onOpenManualMapper}
            >
              <Columns3 className="h-3.5 w-3.5" />
              Map &amp; Save Columns
            </Button>
          )}
          {onClose && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-8 px-2 text-xs"
              onClick={onClose}
              aria-label="Close visual PDF debugger"
            >
              <X className="h-4 w-4" />
            </Button>
          )}
        </div>
      </div>

      {/* Controls & Color Legend Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-2 text-xs">
        {/* Page & Zoom Controls */}
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center rounded-md border border-border bg-background">
            <button
              type="button"
              onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
              disabled={currentPage <= 1}
              className="p-1.5 text-muted-foreground hover:bg-secondary hover:text-foreground disabled:opacity-35 cursor-pointer"
              aria-label="Previous PDF page"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
            </button>
            <SelectNative
              value={String(currentPage)}
              onChange={(e) => setCurrentPage(Number(e.target.value))}
              className="h-7 border-0 bg-transparent px-2 font-mono text-xs focus-visible:ring-0"
              aria-label="Select PDF page"
            >
              {pageOptions.map((p) => (
                <option key={p} value={p}>
                  Page {p} / {totalPages}
                </option>
              ))}
            </SelectNative>
            <button
              type="button"
              onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
              disabled={currentPage >= totalPages}
              className="p-1.5 text-muted-foreground hover:bg-secondary hover:text-foreground disabled:opacity-35 cursor-pointer"
              aria-label="Next PDF page"
            >
              <ChevronRight className="h-3.5 w-3.5" />
            </button>
          </div>

          <div className="flex items-center rounded-md border border-border bg-background">
            <button
              type="button"
              onClick={() => setZoom((z) => Math.max(0.65, Math.round((z - 0.15) * 100) / 100))}
              className="p-1.5 text-muted-foreground hover:bg-secondary hover:text-foreground cursor-pointer"
              aria-label="Zoom out"
            >
              <ZoomOut className="h-3.5 w-3.5" />
            </button>
            <span className="px-2 font-mono text-[11px] tabular-nums text-foreground">
              {Math.round(zoom * 100)}%
            </span>
            <button
              type="button"
              onClick={() => setZoom((z) => Math.min(2.0, Math.round((z + 0.15) * 100) / 100))}
              className="p-1.5 text-muted-foreground hover:bg-secondary hover:text-foreground cursor-pointer"
              aria-label="Zoom in"
            >
              <ZoomIn className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        {/* Highlight Field Layer Toggles */}
        <div className="flex flex-wrap items-center gap-1.5">
          {FIELD_STYLES.map((fs) => {
            const active = enabledFields[fs.key];
            return (
              <button
                key={fs.key}
                type="button"
                onClick={() => toggleField(fs.key)}
                className={`inline-flex items-center gap-1.5 rounded border px-2 py-1 text-[11px] font-medium transition-colors cursor-pointer ${
                  active
                    ? 'border-border bg-background text-foreground'
                    : 'border-transparent bg-secondary/40 text-muted-foreground opacity-60'
                }`}
              >
                <span className={`h-2 w-2 rounded-xs ${fs.swatchClass}`} />
                {fs.label}
              </button>
            );
          })}
          <button
            type="button"
            onClick={() => setShowColumnBands((v) => !v)}
            className={`rounded border px-2 py-1 text-[11px] font-medium cursor-pointer ${
              showColumnBands
                ? 'border-primary/40 bg-primary/10 text-primary'
                : 'border-border bg-background text-muted-foreground'
            }`}
          >
            Column Guides
          </button>
        </div>
      </div>

      {/* Main Split View: LEFT Original PDF Canvas | RIGHT Synchronized Editable Table */}
      <div className="grid grid-cols-1 divide-y divide-border xl:grid-cols-12 xl:divide-x xl:divide-y-0">
        {/* LEFT PANE: Rendered PDF Page + Bounding-Box Overlay */}
        <div className="flex flex-col bg-secondary/20 xl:col-span-6">
          <div className="flex items-center justify-between border-b border-border bg-secondary/35 px-3 py-1.5 text-[11px] text-muted-foreground">
            <span className="font-medium text-foreground">
              Original PDF — Page {currentPage}
              {isRenderingPage ? ' (Rendering...)' : ''}
            </span>
            <span className="font-mono tabular-nums">
              {pageRows.length} extracted row{pageRows.length === 1 ? '' : 's'} on page ·{' '}
              {projectedBoxes.length} field box{projectedBoxes.length === 1 ? '' : 'es'}
            </span>
          </div>

          <div className="relative max-h-[640px] min-h-[420px] flex-1 overflow-auto p-3">
            {renderError ? (
              <div className="rounded-md border border-red-300/70 bg-red-50/70 p-4 text-xs text-red-800 dark:border-red-900 dark:bg-red-950/30 dark:text-red-300">
                {renderError}
              </div>
            ) : (
              <div
                className="relative mx-auto inline-block border border-border bg-white shadow-xs"
                style={{
                  width: viewportMetrics.width,
                  height: viewportMetrics.height,
                }}
              >
                <canvas ref={canvasRef} className="block" />

                {/* SVG Overlay for Column Guides & Exact Field Bounding Boxes */}
                <svg
                  className="pointer-events-auto absolute inset-0"
                  width={viewportMetrics.width}
                  height={viewportMetrics.height}
                  viewBox={`0 0 ${viewportMetrics.width} ${viewportMetrics.height}`}
                >
                  {/* Vertical column center guides */}
                  {columnGuides.map((g, idx) => (
                    <g key={`${g.label}-${idx}`} className="pointer-events-none">
                      <line
                        x1={g.xPx}
                        y1={0}
                        x2={g.xPx}
                        y2={viewportMetrics.height}
                        stroke={g.color}
                        strokeWidth={1}
                        strokeDasharray="3 3"
                        opacity={0.45}
                      />
                      <rect
                        x={Math.max(2, g.xPx - 20)}
                        y={2}
                        width={40}
                        height={13}
                        rx={2}
                        fill={g.color}
                        opacity={0.85}
                      />
                      <text
                        x={Math.max(22, g.xPx)}
                        y={11}
                        textAnchor="middle"
                        fill="#ffffff"
                        fontSize={8}
                        fontWeight={600}
                        fontFamily="ui-monospace, monospace"
                      >
                        {g.label}
                      </text>
                    </g>
                  ))}

                  {/* Inactive row boxes first (subtle, clickable to jump to row) */}
                  {projectedBoxes
                    .filter((b) => b.rowTempId !== activeRowId)
                    .map((b, idx) => {
                      const st = FIELD_STYLE_MAP.get(b.field)!;
                      return (
                        <rect
                          key={`bg-${b.rowTempId}-${b.field}-${idx}`}
                          x={b.left}
                          y={b.top}
                          width={b.width}
                          height={b.height}
                          fill={st.fill}
                          fillOpacity={0.35}
                          stroke={st.stroke}
                          strokeWidth={0.75}
                          strokeOpacity={0.45}
                          className="cursor-pointer transition-opacity hover:fill-opacity-75"
                          onClick={() => setSelectedRowId(b.rowTempId)}
                        >
                          <title>{`${st.label}: ${b.text} (PDF x=${b.pdfX}, y=${b.pdfY})`}</title>
                        </rect>
                      );
                    })}

                  {/* Active / Hovered row boxes on top (high-contrast + field labels) */}
                  {projectedBoxes
                    .filter((b) => b.rowTempId === activeRowId)
                    .map((b, idx) => {
                      const st = FIELD_STYLE_MAP.get(b.field)!;
                      return (
                        <g key={`fg-${b.rowTempId}-${b.field}-${idx}`}>
                          <rect
                            x={b.left - 1}
                            y={b.top - 1}
                            width={b.width + 2}
                            height={b.height + 2}
                            fill={st.fill}
                            fillOpacity={0.95}
                            stroke={st.stroke}
                            strokeWidth={2}
                            rx={2}
                          >
                            <title>{`${st.label}: ${b.text} (PDF x=${b.pdfX}, y=${b.pdfY})`}</title>
                          </rect>
                          <rect
                            x={b.left - 1}
                            y={Math.max(0, b.top - 12)}
                            width={st.shortTag.length * 6 + 6}
                            height={11}
                            rx={1.5}
                            fill={st.stroke}
                          />
                          <text
                            x={b.left + 2}
                            y={Math.max(8, b.top - 4)}
                            fill="#ffffff"
                            fontSize={7.5}
                            fontWeight={700}
                            fontFamily="ui-monospace, monospace"
                          >
                            {st.shortTag}
                          </text>
                        </g>
                      );
                    })}
                </svg>
              </div>
            )}
          </div>

          {/* Active Row PDF Coordinate Inspector Strip */}
          <div className="border-t border-border bg-card px-3 py-2 text-[11px]">
            {activeRow ? (
              <div className="space-y-1">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium text-foreground">
                    Selected Row Coordinates (Page {activeRow.pageNum || 1})
                  </span>
                  <span className="font-mono text-[10px] text-muted-foreground">
                    Strategy: {activeRow.parserStrategy || diagnostics?.strategyUsed || 'Auto'}
                  </span>
                </div>
                <div className="flex flex-wrap gap-x-3 gap-y-1 font-mono text-[10px] text-muted-foreground">
                  <span>
                    Date:{' '}
                    <strong className="text-foreground">
                      {activeRow.fieldBoxes?.date
                        ? `x=${activeRow.fieldBoxes.date.x} y=${activeRow.fieldBoxes.date.y}`
                        : activeRow.columnPositions?.dateX !== undefined
                          ? `x≈${activeRow.columnPositions.dateX}`
                          : '—'}
                    </strong>
                  </span>
                  <span>
                    Narr:{' '}
                    <strong className="text-foreground">
                      {activeRow.fieldBoxes?.narration?.length
                        ? `${activeRow.fieldBoxes.narration.length} box(es) @ x=${activeRow.fieldBoxes.narration[0].x}`
                        : 'text'}
                    </strong>
                  </span>
                  <span>
                    Ref:{' '}
                    <strong className="text-foreground">
                      {activeRow.fieldBoxes?.reference
                        ? `x=${activeRow.fieldBoxes.reference.x}`
                        : activeRow.referenceNo || '—'}
                    </strong>
                  </span>
                  <span>
                    Debit:{' '}
                    <strong className="text-foreground">
                      {activeRow.fieldBoxes?.debit
                        ? `x=${activeRow.fieldBoxes.debit.x} ("${activeRow.fieldBoxes.debit.text}")`
                        : '—'}
                    </strong>
                  </span>
                  <span>
                    Credit:{' '}
                    <strong className="text-foreground">
                      {activeRow.fieldBoxes?.credit
                        ? `x=${activeRow.fieldBoxes.credit.x} ("${activeRow.fieldBoxes.credit.text}")`
                        : '—'}
                    </strong>
                  </span>
                  <span>
                    Bal:{' '}
                    <strong className="text-foreground">
                      {activeRow.fieldBoxes?.balance
                        ? `x=${activeRow.fieldBoxes.balance.x} ("${activeRow.fieldBoxes.balance.text}")`
                        : '—'}
                    </strong>
                  </span>
                </div>
              </div>
            ) : (
              <div className="text-muted-foreground">
                Select or hover a row on the right to highlight its exact PDF coordinates on the page.
              </div>
            )}
          </div>
        </div>

        {/* RIGHT PANE: Synchronized Extracted Transaction Table with Inline Editing */}
        <div className="flex flex-col xl:col-span-6">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-secondary/35 px-3 py-1.5 text-xs">
            <div className="flex items-center gap-1">
              {[
                { id: 'page' as const, label: `Page ${currentPage} (${pageRows.length})` },
                { id: 'all' as const, label: `All Pages (${previewRows.length})` },
                { id: 'flagged' as const, label: `Flagged (${flaggedRows.length})` },
              ].map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setRowScope(tab.id)}
                  className={`rounded px-2 py-1 text-[11px] font-medium cursor-pointer transition-colors ${
                    rowScope === tab.id
                      ? 'bg-primary text-primary-foreground'
                      : 'text-muted-foreground hover:bg-secondary hover:text-foreground'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
            <span className="text-[11px] text-muted-foreground">
              Edits re-run balance reconciliation live
            </span>
          </div>

          <div className="max-h-[680px] flex-1 divide-y divide-border overflow-auto">
            {visibleRightRows.length === 0 ? (
              <div className="px-4 py-10 text-center text-xs text-muted-foreground">
                {rowScope === 'page'
                  ? `No transactions extracted on Page ${currentPage}. Check Unrecognized Rows below or open Manual Column Mapping.`
                  : rowScope === 'flagged'
                    ? 'No flagged or mismatched rows remain.'
                    : 'No transactions extracted yet.'}
              </div>
            ) : (
              visibleRightRows.map((row) => {
                const nonTx = isNonTransactionRole(row.rowRole);
                const rec = row.reconciliation;
                const isSelected = row.tempId === selectedRowId;
                const isMismatch = !nonTx && rec?.status === 'mismatch';
                const fc = row.fieldConfidence;
                const hasLowField =
                  !nonTx &&
                  (fc?.date === 'low' ||
                    fc?.debit === 'low' ||
                    fc?.credit === 'low' ||
                    fc?.balance === 'low');

                return (
                  <div
                    key={row.tempId}
                    onClick={() => handleFocusRow(row)}
                    onMouseEnter={() => setHoveredRowId(row.tempId)}
                    onMouseLeave={() => setHoveredRowId((prev) => (prev === row.tempId ? null : prev))}
                    className={`space-y-2 px-3 py-2.5 text-xs transition-colors cursor-pointer ${
                      isSelected
                        ? 'bg-primary/[0.06] ring-1 ring-inset ring-primary/40'
                        : isMismatch
                          ? 'bg-amber-50/55 dark:bg-amber-950/25'
                          : nonTx
                            ? 'bg-secondary/35 opacity-80'
                            : 'hover:bg-secondary/25'
                    }`}
                  >
                    {/* Row Header: Checkbox + Date + Quick Role/Flip Actions + Page */}
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          checked={row.selected}
                          disabled={nonTx}
                          onClick={(e) => e.stopPropagation()}
                          onChange={(e) =>
                            onUpdateRow(row.tempId, {
                              selected: e.target.checked,
                              userConfirmed: e.target.checked ? true : undefined,
                            })
                          }
                          aria-label="Include row in import"
                          className="accent-primary disabled:opacity-40"
                        />
                        <Input
                          value={row.date}
                          onClick={(e) => e.stopPropagation()}
                          onChange={(e) => onUpdateRow(row.tempId, { date: e.target.value })}
                          className="h-7 w-28 px-2 font-mono text-xs"
                          placeholder="YYYY-MM-DD"
                          aria-label="Transaction date"
                        />
                        {row.pageNum !== undefined && (
                          <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
                            P{row.pageNum}
                          </span>
                        )}
                        {nonTx && (
                          <span className="font-medium text-primary">
                            {row.rowRole === 'opening_balance'
                              ? 'Opening Balance (Excluded)'
                              : row.rowRole === 'closing_balance'
                                ? 'Closing Balance (Excluded)'
                                : 'Excluded Row'}
                          </span>
                        )}
                      </div>

                      <div className="flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
                        {!nonTx && (
                          <button
                            type="button"
                            onClick={() => onSwapRowDebitCredit(row.tempId)}
                            className={`inline-flex items-center gap-1 rounded border px-1.5 py-1 text-[10px] font-medium cursor-pointer ${
                              rec?.swapFixesBalance
                                ? 'border-amber-400 bg-amber-100 text-amber-900 dark:border-amber-700 dark:bg-amber-900/50 dark:text-amber-200'
                                : 'border-border bg-background text-muted-foreground hover:text-foreground'
                            }`}
                            title={
                              rec?.swapFixesBalance
                                ? 'Swapping Debit & Credit fixes the balance mismatch!'
                                : 'Flip Debit / Credit'
                            }
                          >
                            <ArrowLeftRight className="h-3 w-3" />
                            Flip Dr/Cr
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => onToggleOpeningBalanceRow(row.tempId)}
                          className={`rounded border p-1 cursor-pointer ${
                            row.rowRole === 'opening_balance'
                              ? 'border-primary/40 bg-primary/15 text-primary'
                              : 'border-border bg-background text-muted-foreground hover:text-foreground'
                          }`}
                          title={
                            row.rowRole === 'opening_balance'
                              ? 'Restore as transaction'
                              : 'Mark as Opening Balance (excluded from income/expenses)'
                          }
                          aria-label="Toggle opening balance role"
                        >
                          <BookmarkCheck className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => onToggleExcludeRow(row.tempId)}
                          className={`rounded border p-1 cursor-pointer ${
                            row.rowRole === 'excluded_header_footer'
                              ? 'border-border bg-secondary text-foreground'
                              : 'border-border bg-background text-muted-foreground hover:text-red-600'
                          }`}
                          title={
                            row.rowRole === 'excluded_header_footer'
                              ? 'Restore row'
                              : 'Exclude row as header/footer'
                          }
                          aria-label="Toggle exclude row"
                        >
                          {row.rowRole === 'excluded_header_footer' ? (
                            <RotateCcw className="h-3.5 w-3.5" />
                          ) : (
                            <Ban className="h-3.5 w-3.5" />
                          )}
                        </button>
                      </div>
                    </div>

                    {/* Editable Corrected Narration / Description + Immutable Original PDF Narration */}
                    <div className="space-y-1" onClick={(e) => e.stopPropagation()}>
                      <Input
                        value={row.description}
                        disabled={nonTx}
                        onChange={(e) => onUpdateRow(row.tempId, { description: e.target.value })}
                        className="h-7 px-2 text-xs font-medium"
                        placeholder="Corrected description / narration"
                        aria-label="Transaction description"
                      />
                      <div
                        className="truncate font-mono text-[10px] text-muted-foreground"
                        title={`Original PDF narration (preserved verbatim): ${row.originalNarration}`}
                      >
                        PDF: {row.originalNarration}
                        {row.referenceNo ? ` · Ref: ${row.referenceNo}` : ''}
                      </div>
                    </div>

                    {/* Numeric Fields Grid: Debit | Credit | Running Balance | Financial Classification */}
                    <div
                      className="grid grid-cols-2 gap-2 sm:grid-cols-4"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <div>
                        <label className="mb-0.5 block text-[10px] text-muted-foreground">
                          Debit (₹)
                        </label>
                        <Input
                          type="number"
                          step="0.01"
                          disabled={nonTx}
                          value={row.debit || ''}
                          onChange={(e) =>
                            onUpdateRow(row.tempId, {
                              debit: Math.max(0, Number(e.target.value) || 0),
                            })
                          }
                          className="h-7 px-2 text-right font-mono text-xs tabular-nums"
                          placeholder="0.00"
                        />
                      </div>
                      <div>
                        <label className="mb-0.5 block text-[10px] text-muted-foreground">
                          Credit (₹)
                        </label>
                        <Input
                          type="number"
                          step="0.01"
                          disabled={nonTx}
                          value={row.credit || ''}
                          onChange={(e) =>
                            onUpdateRow(row.tempId, {
                              credit: Math.max(0, Number(e.target.value) || 0),
                            })
                          }
                          className="h-7 px-2 text-right font-mono text-xs tabular-nums"
                          placeholder="0.00"
                        />
                      </div>
                      <div>
                        <label className="mb-0.5 block text-[10px] text-muted-foreground">
                          Balance (₹)
                        </label>
                        <Input
                          type="number"
                          step="0.01"
                          value={row.balance !== undefined ? row.balance : ''}
                          onChange={(e) => {
                            const raw = e.target.value.trim();
                            onUpdateRow(row.tempId, {
                              balance: raw === '' ? undefined : Number(raw),
                            });
                          }}
                          className="h-7 px-2 text-right font-mono text-xs tabular-nums"
                          placeholder="—"
                        />
                      </div>
                      <div>
                        <label className="mb-0.5 block text-[10px] text-muted-foreground">
                          Classification
                        </label>
                        <SelectNative
                          disabled={nonTx}
                          value={row.classification || ''}
                          onChange={(e) =>
                            onUpdateRow(row.tempId, {
                              classification: (e.target.value || undefined) as
                                | FinancialClassification
                                | undefined,
                              classificationEdited: Boolean(e.target.value),
                            })
                          }
                          className="h-7 px-1.5 text-[11px]"
                          aria-label="Financial classification"
                        >
                          <option value="">Auto on import</option>
                          {FINANCIAL_CLASSIFICATIONS.map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.shortLabel}
                            </option>
                          ))}
                        </SelectNative>
                      </div>
                    </div>

                    {/* Per-Field Confidence Strip + Reconciliation Status */}
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                      <div className="flex flex-wrap items-center gap-1">
                        <ConfidenceChip
                          label="Date"
                          level={fc?.date}
                          reason={fc?.reasons?.date}
                        />
                        <ConfidenceChip
                          label="Desc"
                          level={fc?.description}
                          reason={fc?.reasons?.description}
                        />
                        <ConfidenceChip
                          label="Dr"
                          level={fc?.debit}
                          reason={fc?.reasons?.debit}
                        />
                        <ConfidenceChip
                          label="Cr"
                          level={fc?.credit}
                          reason={fc?.reasons?.credit}
                        />
                        <ConfidenceChip
                          label="Bal"
                          level={fc?.balance}
                          reason={fc?.reasons?.balance}
                        />
                      </div>

                      <div className="text-[11px]">
                        {nonTx ? (
                          <span className="text-muted-foreground">Excluded from ledger</span>
                        ) : rec?.status === 'matched' ? (
                          <span className="inline-flex items-center gap-1 font-medium text-emerald-700 dark:text-emerald-400">
                            <CheckCircle2 className="h-3 w-3" />
                            Balance matched
                          </span>
                        ) : rec?.status === 'mismatch' ? (
                          <span className="inline-flex items-center gap-1 font-medium text-amber-800 dark:text-amber-300">
                            <AlertTriangle className="h-3 w-3" />
                            Exp {formatINR(rec.expectedBalance ?? 0)} (Δ{' '}
                            {formatINR(Math.abs(rec.delta ?? 0))})
                          </span>
                        ) : row.validationErrors.length > 0 ? (
                          <span className="font-medium text-red-700 dark:text-red-400">
                            {row.validationErrors[0]}
                          </span>
                        ) : hasLowField ? (
                          <span className="font-medium text-amber-700 dark:text-amber-400">
                            Deselected — review uncertain field
                          </span>
                        ) : (
                          <span className="text-muted-foreground">Ready</span>
                        )}
                      </div>
                    </div>

                    {row.reviewReason && !nonTx && (
                      <div className="rounded border border-amber-300/70 bg-amber-50/60 px-2 py-1 text-[11px] text-amber-900 dark:border-amber-800/60 dark:bg-amber-950/30 dark:text-amber-200">
                        {row.reviewReason}
                      </div>
                    )}
                  </div>
                );
              })
            )}

            {/* Unrecognized rows on the active page */}
            {pageUnrecognized.length > 0 && (
              <div className="bg-amber-50/40 p-3 dark:bg-amber-950/20">
                <div className="mb-2 text-[11px] font-semibold text-amber-900 dark:text-amber-200">
                  Unrecognized Lines on Page {currentPage} ({pageUnrecognized.length}) — Never Silently Skipped
                </div>
                <div className="space-y-1.5">
                  {pageUnrecognized.slice(0, 15).map((u, idx) => (
                    <div
                      key={`unrec-${u.rowIndex}-${idx}`}
                      className="flex items-start justify-between gap-2 rounded border border-border bg-card px-2.5 py-1.5 text-[11px]"
                    >
                      <div className="min-w-0">
                        <div className="break-all font-mono text-[10px] text-foreground">
                          [Row {u.rowIndex}] {u.rawText}
                        </div>
                        <div className="text-[10px] text-amber-700 dark:text-amber-400">
                          {u.reason}
                        </div>
                      </div>
                      {onPromoteUnrecognizedRow && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="h-6 shrink-0 px-2 text-[10px]"
                          onClick={() => onPromoteUnrecognizedRow(u)}
                        >
                          <Plus className="h-3 w-3" />
                          Add to Fix
                        </Button>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
