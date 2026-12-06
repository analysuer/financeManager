import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type { BankCode, ExtractionDiagnostics } from '../../types/finance';
import {
  buildPreviewRowsFromTabular,
  buildPreviewRowsFromTabularWithDiagnostics,
  buildTabularDataAtHeaderRow,
  computeBalanceReconciliation,
  detectBalanceMarkerRole,
  detectBankFromPdfLines,
  detectHeaderRowIndex,
  detectPdfVisualColumns,
  detectPerPageColumnGeometry,
  generateSampleBankCsv,
  inferColumnMapping,
  isNonTransactionRole,
  isUsableOcrLine,
  normalizeOcrLineText,
  parseCsvText,
  parseExcelBuffer,
  parseFlexibleDate,
  parseLinesToPreviewRows,
  parsePdfPositionedLines,
  parsePdfWithManualConfig,
  recomputePreviewDuplicates,
  reconcilePreviewRows,
  reconstructPdfPositionedLines,
  type ColumnMapping,
  type ManualPdfParseResult,
  type PdfColumnGeometry,
  type PdfExtractionResult,
  type PdfPositionedLine,
  type RawPdfTextItem,
  type RawTabularData,
  type TabularExtractionResult,
} from './statementCore';

// Use Vite-resolved static worker asset URL so PDF.js works reliably offline in dev and production builds
pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export { pdfjsLib };

const MIN_DIGITAL_CHARS_PER_PAGE = 45;
const MAX_OCR_SCANNED_PAGES = 25;

export {
  buildPreviewRowsFromTabular,
  buildPreviewRowsFromTabularWithDiagnostics,
  buildTabularDataAtHeaderRow,
  computeBalanceReconciliation,
  detectBalanceMarkerRole,
  detectBankFromPdfLines,
  detectHeaderRowIndex,
  detectPdfVisualColumns,
  detectPerPageColumnGeometry,
  generateSampleBankCsv,
  inferColumnMapping,
  isNonTransactionRole,
  isUsableOcrLine,
  normalizeOcrLineText,
  parseCsvText,
  parseExcelBuffer,
  parseFlexibleDate,
  parseLinesToPreviewRows,
  parsePdfPositionedLines,
  parsePdfWithManualConfig,
  recomputePreviewDuplicates,
  reconcilePreviewRows,
  reconstructPdfPositionedLines,
};
export type {
  ColumnMapping,
  ManualPdfParseResult,
  PdfColumnGeometry,
  PdfExtractionResult,
  PdfPositionedLine,
  RawPdfTextItem,
  RawTabularData,
  TabularExtractionResult,
};

function createEmptyPdfDiagnostics(
  bankHint: BankCode,
  pageCount: number,
  reason: string,
  options?: {
    extractionMethod?: 'digital_text' | 'hybrid_ocr' | 'ocr';
    pagesProcessed?: number;
    rawLinesExtracted?: number;
    ocrPagesProcessed?: number;
    ocrAverageConfidence?: number;
  }
): ExtractionDiagnostics {
  return {
    fileType: 'pdf',
    extractionMethod: options?.extractionMethod ?? 'digital_text',
    detectedBank: bankHint,
    strategyUsed: 'None (Extraction Stopped)',
    totalPages: pageCount,
    pagesProcessed: options?.pagesProcessed ?? 0,
    rawLinesExtracted: options?.rawLinesExtracted ?? 0,
    totalRowsDetected: 0,
    successfullyParsed: 0,
    validCount: 0,
    invalidCount: 0,
    skippedRows: 0,
    duplicateCount: 0,
    parsingErrors: [reason],
    unrecognizedRows: [],
    balanceReconciliation: {
      status: 'unavailable',
      totalDebits: 0,
      totalCredits: 0,
      rowLevelMismatches: 0,
      chronologicalOrder: 'unknown',
    },
    ocrPagesProcessed: options?.ocrPagesProcessed,
    ocrAverageConfidence: options?.ocrAverageConfidence,
  };
}

export async function parseCsvFile(file: File): Promise<RawTabularData> {
  const text = await file.text();
  return parseCsvText(text);
}

export async function parseExcelFile(file: File, sheetName?: string): Promise<RawTabularData> {
  const buffer = await file.arrayBuffer();
  return parseExcelBuffer(buffer, sheetName);
}

function extractRawItemsFromTextContent(
  textContent: { items: Array<unknown> }
): { items: RawPdfTextItem[]; pageChars: number } {
  const pageItems: RawPdfTextItem[] = [];
  let pageChars = 0;

  for (const rawItem of textContent.items) {
    const item = rawItem as {
      str?: string;
      transform?: number[];
      width?: number;
      height?: number;
    };
    if (!item || typeof item.str !== 'string') continue;
    const str = item.str;
    if (!str || !str.trim()) continue;
    pageChars += str.trim().length;

    const tx = item.transform || [1, 0, 0, 9, 0, 0];
    const x = tx[4];
    const y = tx[5];
    const height =
      (typeof item.height === 'number' && item.height > 1 ? item.height : 0) ||
      Math.hypot(tx[2], tx[3]) ||
      Math.abs(tx[3]) ||
      Math.abs(tx[0]) ||
      9;
    const width =
      typeof item.width === 'number' && item.width > 0
        ? item.width
        : str.trim().length * (height * 0.52);

    pageItems.push({ x, y, width, height, str });
  }

  return { items: pageItems, pageChars };
}

export async function extractPdfPositionedLinesFromBuffer(
  data: Uint8Array,
  password?: string
): Promise<{
  pageCount: number;
  pageDimensions: Record<number, { width: number; height: number }>;
  pagesProcessed: number;
  totalChars: number;
  scannedPageNumbers: number[];
  lines: PdfPositionedLine[];
}> {
  const loadingTask = pdfjsLib.getDocument({
    data,
    password: password || undefined,
  });
  const pdf = await loadingTask.promise;

  const rawPages: Array<{ pageNum: number; items: RawPdfTextItem[] }> = [];
  const pageDimensions: Record<number, { width: number; height: number }> = {};
  const scannedPageNumbers: number[] = [];
  let totalChars = 0;
  let readablePages = 0;

  for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
    const page = await pdf.getPage(pageNum);
    const viewport = page.getViewport({ scale: 1 });
    pageDimensions[pageNum] = {
      width: Math.round(viewport.width * 100) / 100,
      height: Math.round(viewport.height * 100) / 100,
    };
    const textContent = await page.getTextContent();
    const { items: pageItems, pageChars } = extractRawItemsFromTextContent(textContent);

    totalChars += pageChars;
    if (pageChars < MIN_DIGITAL_CHARS_PER_PAGE) {
      scannedPageNumbers.push(pageNum);
    } else {
      readablePages++;
    }
    rawPages.push({ pageNum, items: pageItems });
  }

  const lines = reconstructPdfPositionedLines(rawPages);
  return {
    pageCount: pdf.numPages,
    pageDimensions,
    pagesProcessed: readablePages,
    totalChars,
    scannedPageNumbers,
    lines,
  };
}

export async function parsePdfFile(
  file: File,
  accountId: string,
  existingHashes: Set<string>,
  password?: string,
  bankPresetHint?: BankCode,
  forceBankStrategy = false
): Promise<PdfExtractionResult> {
  const arrayBuffer = await file.arrayBuffer();
  const safeHint: BankCode = bankPresetHint || 'GENERIC';

  try {
    const { pageCount, pageDimensions, pagesProcessed, totalChars, scannedPageNumbers, lines } =
      await extractPdfPositionedLinesFromBuffer(new Uint8Array(arrayBuffer), password);

    const isScannedLikely = pageCount > 0 && pagesProcessed === 0;
    const hasScannedPages = scannedPageNumbers.length > 0;
    const rawLines = lines.map((l) => l.text);

    if (isScannedLikely) {
      const warning =
        'This PDF appears to be a scanned image with no selectable text layer. BankLens never fabricates transactions. Run Local Browser OCR below or export a CSV/Excel statement from your bank.';
      return {
        fileType: 'pdf',
        pageCount,
        pageDimensions,
        extractedTextChars: totalChars,
        isScannedLikely: true,
        hasScannedPages: true,
        scannedPageNumbers,
        rawLines,
        parsedRows: [],
        diagnostics: createEmptyPdfDiagnostics(safeHint, pageCount, warning, {
          extractionMethod: 'digital_text',
          pagesProcessed: 0,
          rawLinesExtracted: rawLines.length,
        }),
        warning,
      };
    }

    const {
      rows,
      detectedColumns,
      openingBalance,
      closingBalance,
      diagnostics,
      positionedLines,
      visualColumns,
      perPageGeometry,
    } = parsePdfPositionedLines(lines, accountId, existingHashes, bankPresetHint, pageCount, {
      forceBankStrategy,
      pagesProcessed,
      extractionMethod: 'digital_text',
    });

    if (hasScannedPages) {
      diagnostics.parsingErrors.push(
        `Scanned/image-only pages detected without selectable text: page${
          scannedPageNumbers.length === 1 ? '' : 's'
        } ${scannedPageNumbers.join(', ')}. Run Hybrid OCR to extract those pages only.`
      );
    }

    let warning: string | undefined;
    if (rows.length === 0) {
      warning =
        'Selectable digital text was extracted locally from this PDF, but no rows matched the selected bank parser strategy. Open PDF Debug Mode or Manual Column Mapping below to map columns and reprocess locally.';
    } else if (diagnostics.validCount === 0) {
      warning =
        'Rows were detected, but none passed validation. Review and fix the highlighted validation issues below before importing.';
    } else if (hasScannedPages) {
      warning = `Digital text was extracted from ${pagesProcessed} of ${pageCount} pages, while page${
        scannedPageNumbers.length === 1 ? '' : 's'
      } ${scannedPageNumbers.join(', ')} appear scanned. You can run Hybrid OCR to process only the scanned page${
        scannedPageNumbers.length === 1 ? '' : 's'
      }.`;
    } else if (
      diagnostics.balanceReconciliation.status === 'mismatch' &&
      diagnostics.balanceReconciliation.discrepancy !== undefined
    ) {
      warning = `Opening/closing balance reconciliation detected a ₹${Math.abs(
        diagnostics.balanceReconciliation.discrepancy
      ).toFixed(2)} discrepancy. Inspect flagged rows, flip debit/credit, or adjust manual column mapping before importing.`;
    } else if (diagnostics.unrecognizedRows.length > 0) {
      warning = `${diagnostics.unrecognizedRows.length} unrecognized row${
        diagnostics.unrecognizedRows.length === 1 ? '' : 's'
      } were captured for review — inspect PDF Debug Mode or Diagnostics below to ensure no transactions were missed.`;
    }

    return {
      fileType: 'pdf',
      pageCount,
      pageDimensions,
      extractedTextChars: totalChars,
      isScannedLikely: false,
      hasScannedPages,
      scannedPageNumbers,
      rawLines,
      positionedLines,
      visualColumns,
      perPageGeometry,
      parsedRows: rows,
      detectedColumns,
      openingBalance,
      closingBalance,
      diagnostics,
      warning,
    };
  } catch (err: unknown) {
    const errName = (err as { name?: string })?.name || '';
    const errMsg = (err as { message?: string })?.message || '';
    if (errName === 'PasswordException' || /password/i.test(errMsg)) {
      const warning = password
        ? 'Incorrect PDF password. Please check your bank statement password (usually DOB, PAN, or Customer ID) and try again.'
        : 'This PDF statement is password-protected. Enter the statement password below to unlock it locally in your browser.';
      return {
        fileType: 'pdf',
        pageCount: 0,
        extractedTextChars: 0,
        isScannedLikely: false,
        isPasswordProtected: true,
        rawLines: [],
        parsedRows: [],
        diagnostics: createEmptyPdfDiagnostics(safeHint, 0, warning),
        warning,
      };
    }
    throw err;
  }
}

/**
 * Applies lightweight grayscale + linear contrast stretch to an offscreen OCR canvas
 * so scanned bank statement tables have crisp dark text on a clean white background.
 */
function preprocessCanvasForOcr(ctx: CanvasRenderingContext2D, width: number, height: number): void {
  try {
    const imageData = ctx.getImageData(0, 0, width, height);
    const data = imageData.data;
    const contrast = 1.35;
    const intercept = 128 * (1 - contrast);

    for (let i = 0; i < data.length; i += 4) {
      const gray = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      let stretched = gray * contrast + intercept;
      if (stretched > 235) stretched = 255;
      else if (stretched < 25) stretched = 0;
      else stretched = Math.max(0, Math.min(255, stretched));
      data[i] = stretched;
      data[i + 1] = stretched;
      data[i + 2] = stretched;
      data[i + 3] = 255;
    }

    ctx.putImageData(imageData, 0, 0);
  } catch {
    // Ignore if canvas pixel access fails in restricted browser environments
  }
}

/**
 * Hybrid digital-first local in-browser OCR for scanned PDFs using Tesseract.js.
 * Inspects every page for selectable text first — NEVER degrades already-readable
 * digital pages with OCR. Runs OCR only on scanned pages lacking usable text,
 * renders onto a solid white background with contrast enhancement, normalizes table
 * borders without mutating amounts, and flags low-confidence OCR rows for manual review.
 */
export async function runLocalPdfOcr(
  file: File,
  accountId: string,
  existingHashes: Set<string>,
  onProgress?: (status: string, progressPct: number) => void,
  password?: string,
  bankPresetHint?: BankCode,
  forceBankStrategy = false
): Promise<PdfExtractionResult> {
  const arrayBuffer = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({
    data: new Uint8Array(arrayBuffer),
    password: password || undefined,
  }).promise;

  onProgress?.('Inspecting PDF pages for selectable digital text...', 5);

  const digitalRawPages: Array<{ pageNum: number; items: RawPdfTextItem[] }> = [];
  const scannedPageNums: number[] = [];
  let totalChars = 0;

  for (let p = 1; p <= pdf.numPages; p++) {
    const page = await pdf.getPage(p);
    const textContent = await page.getTextContent();
    const { items, pageChars } = extractRawItemsFromTextContent(textContent);

    if (pageChars >= MIN_DIGITAL_CHARS_PER_PAGE) {
      totalChars += pageChars;
      digitalRawPages.push({ pageNum: p, items });
    } else {
      scannedPageNums.push(p);
    }
  }

  // If every page already has selectable digital text, skip OCR completely!
  if (scannedPageNums.length === 0) {
    onProgress?.('All pages have selectable digital text — skipping unnecessary OCR...', 92);
    const digitalLines = reconstructPdfPositionedLines(digitalRawPages);
    const {
      rows,
      detectedColumns,
      openingBalance,
      closingBalance,
      diagnostics,
      positionedLines,
      visualColumns,
      perPageGeometry,
    } = parsePdfPositionedLines(
      digitalLines,
      accountId,
      existingHashes,
      bankPresetHint,
      pdf.numPages,
      {
        forceBankStrategy,
        pagesProcessed: pdf.numPages,
        extractionMethod: 'digital_text',
      }
    );

    return {
      fileType: 'pdf',
      pageCount: pdf.numPages,
      extractedTextChars: totalChars,
      isScannedLikely: false,
      hasScannedPages: false,
      scannedPageNumbers: [],
      rawLines: digitalLines.map((l) => l.text),
      positionedLines,
      visualColumns,
      perPageGeometry,
      parsedRows: rows,
      detectedColumns,
      openingBalance,
      closingBalance,
      diagnostics,
      warning:
        rows.length === 0
          ? 'All pages already contain selectable digital text (OCR skipped). Use Manual Column Mapping or switch the Bank / Parser Strategy to reprocess.'
          : 'All pages already contained selectable digital text, so OCR was skipped to preserve 100% text accuracy.',
    };
  }

  const pagesToOcr = scannedPageNums.slice(0, MAX_OCR_SCANNED_PAGES);
  const skippedScannedCount = scannedPageNums.length - pagesToOcr.length;

  onProgress?.(
    `Initializing local OCR engine for ${pagesToOcr.length} scanned page${
      pagesToOcr.length === 1 ? '' : 's'
    }...`,
    12
  );

  const Tesseract = await import('tesseract.js');
  let worker: Awaited<ReturnType<typeof Tesseract.createWorker>> | null = null;
  const ocrPositionedLines: PdfPositionedLine[] = [];
  const lineConfidences: number[] = [];
  let ocrPagesProcessed = 0;

  try {
    try {
      worker = await Tesseract.createWorker('eng');
      await worker.setParameters({
        preserve_interword_spaces: '1',
      });
    } catch (initErr) {
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        throw new Error(
          'Browser is offline and the OCR language pack has not been cached yet. Digital PDF, Excel (.xlsx/.xls), and CSV imports work 100% offline—or reconnect once to cache the OCR engine.'
        );
      }
      throw initErr;
    }

    for (let idx = 0; idx < pagesToOcr.length; idx++) {
      const pageNum = pagesToOcr[idx];
      const basePct = 15 + Math.round((idx / pagesToOcr.length) * 75);
      onProgress?.(
        `Rendering scanned page ${pageNum} (${idx + 1} of ${pagesToOcr.length})...`,
        basePct
      );

      const page = await pdf.getPage(pageNum);
      const baseViewport = page.getViewport({ scale: 1.0 });
      const targetScale = Math.min(2.5, Math.max(1.8, 2200 / Math.max(baseViewport.width, 400)));
      const viewport = page.getViewport({ scale: targetScale });

      const canvas = document.createElement('canvas');
      canvas.width = Math.round(viewport.width);
      canvas.height = Math.round(viewport.height);
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) continue;

      // Solid white background before PDF.js rendering (PDF.js renders onto transparency!)
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      await page.render({ canvasContext: ctx, viewport, canvas }).promise;
      preprocessCanvasForOcr(ctx, canvas.width, canvas.height);

      onProgress?.(
        `Running local OCR on page ${pageNum} (${idx + 1} of ${pagesToOcr.length})...`,
        Math.min(92, basePct + Math.round(37 / pagesToOcr.length))
      );

      const result = await worker.recognize(canvas);
      ocrPagesProcessed++;

      const dataObj = result.data as {
        text?: string;
        confidence?: number;
        lines?: Array<{ text?: string; confidence?: number; bbox?: { y0?: number } }>;
      };

      const rawPageLines: Array<{ text: string; confidence?: number; yPos?: number }> = [];
      if (Array.isArray(dataObj.lines) && dataObj.lines.length > 0) {
        for (const ln of dataObj.lines) {
          if (!ln?.text) continue;
          rawPageLines.push({
            text: ln.text,
            confidence: typeof ln.confidence === 'number' ? ln.confidence : dataObj.confidence,
            yPos: typeof ln.bbox?.y0 === 'number' ? Math.max(0, canvas.height - ln.bbox.y0) : undefined,
          });
        }
      } else if (dataObj.text) {
        for (const ln of dataObj.text.split(/\r?\n/)) {
          rawPageLines.push({
            text: ln,
            confidence: typeof dataObj.confidence === 'number' ? dataObj.confidence : undefined,
          });
        }
      }

      rawPageLines.forEach((entry, lineIdx) => {
        const normalized = normalizeOcrLineText(entry.text);
        if (!isUsableOcrLine(normalized, entry.confidence)) return;

        totalChars += normalized.length;
        const roundedConf =
          typeof entry.confidence === 'number' ? Math.round(entry.confidence) : undefined;
        if (roundedConf !== undefined) {
          lineConfidences.push(roundedConf);
        }

        ocrPositionedLines.push({
          y: entry.yPos !== undefined ? entry.yPos : 10000 - lineIdx * 16,
          pageNum,
          text: normalized,
          items: [],
          ocrConfidence: roundedConf,
        });
      });

      // Release canvas buffer immediately
      canvas.width = 0;
      canvas.height = 0;
    }
  } finally {
    if (worker) {
      try {
        await worker.terminate();
      } catch {
        // Ignore worker termination errors
      }
    }
  }

  onProgress?.('Parsing extracted statement rows...', 96);

  const digitalLines = reconstructPdfPositionedLines(digitalRawPages);
  const combinedLines = [...digitalLines, ...ocrPositionedLines].sort((a, b) => {
    if (a.pageNum !== b.pageNum) return a.pageNum - b.pageNum;
    return b.y - a.y;
  });

  const extractionMethod: 'hybrid_ocr' | 'ocr' =
    digitalRawPages.length > 0 ? 'hybrid_ocr' : 'ocr';
  const totalPagesProcessed = digitalRawPages.length + ocrPagesProcessed;
  const ocrAverageConfidence =
    lineConfidences.length > 0
      ? Math.round(lineConfidences.reduce((s, c) => s + c, 0) / lineConfidences.length)
      : undefined;

  if (combinedLines.length === 0) {
    const emptyReason =
      'Local OCR produced no usable text from the scanned PDF pages. Verify scan legibility or export a digital PDF, Excel, or CSV statement from your bank.';
    return {
      fileType: 'pdf',
      pageCount: pdf.numPages,
      extractedTextChars: 0,
      isScannedLikely: true,
      hasScannedPages: true,
      scannedPageNumbers: scannedPageNums,
      rawLines: [],
      parsedRows: [],
      diagnostics: createEmptyPdfDiagnostics(bankPresetHint || 'GENERIC', pdf.numPages, emptyReason, {
        extractionMethod,
        pagesProcessed: totalPagesProcessed,
        rawLinesExtracted: 0,
        ocrPagesProcessed,
        ocrAverageConfidence,
      }),
      warning: emptyReason,
    };
  }

  const {
    rows: parsedRows,
    detectedColumns,
    openingBalance,
    closingBalance,
    diagnostics,
    positionedLines,
    visualColumns,
    perPageGeometry,
  } = parsePdfPositionedLines(
    combinedLines,
    accountId,
    existingHashes,
    bankPresetHint,
    pdf.numPages,
    {
      forceBankStrategy,
      pagesProcessed: totalPagesProcessed,
      extractionMethod,
      ocrPagesProcessed,
      ocrAverageConfidence,
    }
  );

  if (skippedScannedCount > 0) {
    diagnostics.parsingErrors.push(
      `OCR processed the first ${MAX_OCR_SCANNED_PAGES} scanned pages; ${skippedScannedCount} additional scanned page${
        skippedScannedCount === 1 ? '' : 's'
      } were not OCR-processed.`
    );
  }

  const uncertainCount = parsedRows.filter((r) => r.isUncertainOcr).length;
  let warning: string | undefined;
  if (parsedRows.length === 0) {
    warning =
      'Local OCR completed, but no valid date-and-amount transaction rows could be reliably recognized. Inspect PDF Debug Mode below, try selecting your bank parser manually, or upload a CSV/Excel statement.';
  } else if (uncertainCount > 0) {
    warning = `OCR extracted ${parsedRows.length} row${
      parsedRows.length === 1 ? '' : 's'
    } (avg confidence ${ocrAverageConfidence ?? 0}%). ${uncertainCount} low-confidence row${
      uncertainCount === 1 ? ' was' : 's were'
    } deselected for manual review before importing.`;
  } else {
    warning = `Local ${
      extractionMethod === 'hybrid_ocr' ? 'Hybrid OCR' : 'OCR'
    } completed across ${totalPagesProcessed} page${
      totalPagesProcessed === 1 ? '' : 's'
    } (OCR avg confidence ${ocrAverageConfidence ?? 0}%). Verify amounts and dates before importing.`;
  }

  return {
    fileType: 'pdf',
    pageCount: pdf.numPages,
    extractedTextChars: totalChars,
    isScannedLikely: false,
    hasScannedPages: skippedScannedCount > 0,
    scannedPageNumbers: skippedScannedCount > 0 ? scannedPageNums.slice(MAX_OCR_SCANNED_PAGES) : [],
    rawLines: combinedLines.map((l) => l.text),
    positionedLines,
    visualColumns,
    perPageGeometry,
    parsedRows,
    detectedColumns,
    openingBalance,
    closingBalance,
    diagnostics,
    warning,
  };
}

