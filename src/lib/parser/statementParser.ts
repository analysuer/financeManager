import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type { BankCode, ExtractionDiagnostics } from '../../types/finance';
import {
  buildPreviewRowsFromTabular,
  buildPreviewRowsFromTabularWithDiagnostics,
  buildTabularDataAtHeaderRow,
  computeBalanceReconciliation,
  detectBankFromPdfLines,
  detectHeaderRowIndex,
  detectPerPageColumnGeometry,
  generateSampleBankCsv,
  inferColumnMapping,
  parseCsvText,
  parseExcelBuffer,
  parseFlexibleDate,
  parseLinesToPreviewRows,
  parsePdfPositionedLines,
  recomputePreviewDuplicates,
  reconstructPdfPositionedLines,
  type ColumnMapping,
  type PdfExtractionResult,
  type PdfPositionedLine,
  type RawPdfTextItem,
  type RawTabularData,
  type TabularExtractionResult,
} from './statementCore';

// Use Vite-resolved static worker asset URL so PDF.js works reliably offline in dev and production builds
pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export {
  buildPreviewRowsFromTabular,
  buildPreviewRowsFromTabularWithDiagnostics,
  buildTabularDataAtHeaderRow,
  computeBalanceReconciliation,
  detectBankFromPdfLines,
  detectHeaderRowIndex,
  detectPerPageColumnGeometry,
  generateSampleBankCsv,
  inferColumnMapping,
  parseCsvText,
  parseExcelBuffer,
  parseFlexibleDate,
  parseLinesToPreviewRows,
  parsePdfPositionedLines,
  recomputePreviewDuplicates,
  reconstructPdfPositionedLines,
};
export type {
  ColumnMapping,
  PdfExtractionResult,
  PdfPositionedLine,
  RawPdfTextItem,
  RawTabularData,
  TabularExtractionResult,
};

function createEmptyPdfDiagnostics(
  bankHint: BankCode,
  pageCount: number,
  reason: string
): ExtractionDiagnostics {
  return {
    fileType: 'pdf',
    detectedBank: bankHint,
    strategyUsed: 'None (Extraction Stopped)',
    totalPages: pageCount,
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

export async function extractPdfPositionedLinesFromBuffer(
  data: Uint8Array,
  password?: string
): Promise<{ pageCount: number; totalChars: number; lines: PdfPositionedLine[] }> {
  const loadingTask = pdfjsLib.getDocument({
    data,
    password: password || undefined,
  });
  const pdf = await loadingTask.promise;

  const rawPages: Array<{ pageNum: number; items: RawPdfTextItem[] }> = [];
  let totalChars = 0;

  for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
    const page = await pdf.getPage(pageNum);
    const textContent = await page.getTextContent();
    const pageItems: RawPdfTextItem[] = [];

    for (const item of textContent.items) {
      if (!('str' in item)) continue;
      const str = item.str;
      if (!str || !str.trim()) continue;
      totalChars += str.trim().length;

      const tx = item.transform;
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

    rawPages.push({ pageNum, items: pageItems });
  }

  const lines = reconstructPdfPositionedLines(rawPages);
  return { pageCount: pdf.numPages, totalChars, lines };
}

export async function parsePdfFile(
  file: File,
  accountId: string,
  existingHashes: Set<string>,
  password?: string,
  bankPresetHint?: BankCode
): Promise<PdfExtractionResult> {
  const arrayBuffer = await file.arrayBuffer();
  const safeHint: BankCode = bankPresetHint || 'GENERIC';

  try {
    const { pageCount, totalChars, lines } = await extractPdfPositionedLinesFromBuffer(
      new Uint8Array(arrayBuffer),
      password
    );

    const avgCharsPerPage = pageCount > 0 ? totalChars / pageCount : 0;
    const isScannedLikely = avgCharsPerPage < 45;
    const rawLines = lines.map((l) => l.text);

    if (isScannedLikely) {
      const warning =
        'This PDF appears to be a scanned image or contains no selectable text layer. BankLens never fabricates transactions. You can run local browser OCR below or export a CSV/Excel statement from your bank.';
      return {
        fileType: 'pdf',
        pageCount,
        extractedTextChars: totalChars,
        isScannedLikely: true,
        rawLines,
        parsedRows: [],
        diagnostics: createEmptyPdfDiagnostics(safeHint, pageCount, warning),
        warning,
      };
    }

    const { rows, detectedColumns, openingBalance, closingBalance, diagnostics } =
      parsePdfPositionedLines(lines, accountId, existingHashes, bankPresetHint, pageCount);

    let warning: string | undefined;
    if (rows.length === 0) {
      warning =
        'Selectable text was extracted locally from this PDF, but no rows matched a valid date-and-amount bank transaction format. Inspect the extraction diagnostics and raw lines below, or export CSV/Excel from netbanking.';
    } else if (diagnostics.validCount === 0) {
      warning =
        'Rows were detected, but none passed validation. Review and fix the highlighted validation issues below before importing.';
    } else if (
      diagnostics.balanceReconciliation.status === 'mismatch' &&
      diagnostics.balanceReconciliation.discrepancy !== undefined
    ) {
      warning = `Opening/closing balance reconciliation detected a ₹${Math.abs(
        diagnostics.balanceReconciliation.discrepancy
      ).toFixed(2)} discrepancy. Inspect unrecognized rows or verify debit/credit signs before importing.`;
    } else if (diagnostics.unrecognizedRows.length > 0) {
      warning = `${diagnostics.unrecognizedRows.length} unrecognized row${
        diagnostics.unrecognizedRows.length === 1 ? '' : 's'
      } were captured for review — inspect the Diagnostics panel below to ensure no transactions were missed.`;
    }

    return {
      fileType: 'pdf',
      pageCount,
      extractedTextChars: totalChars,
      isScannedLikely: false,
      rawLines,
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
 * Local in-browser OCR fallback for scanned PDFs using Tesseract.js.
 * Renders each PDF page to an offscreen canvas and extracts text locally without uploading anything.
 */
export async function runLocalPdfOcr(
  file: File,
  accountId: string,
  existingHashes: Set<string>,
  onProgress?: (status: string, progressPct: number) => void,
  password?: string,
  bankPresetHint?: BankCode
): Promise<PdfExtractionResult> {
  const Tesseract = await import('tesseract.js');
  const arrayBuffer = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({
    data: new Uint8Array(arrayBuffer),
    password: password || undefined,
  }).promise;

  const maxPages = Math.min(pdf.numPages, 12);
  const allRawLines: string[] = [];
  const positionedOcrLines: PdfPositionedLine[] = [];
  let totalChars = 0;

  onProgress?.('Initializing local OCR engine...', 5);

  for (let p = 1; p <= maxPages; p++) {
    onProgress?.(
      `Rendering page ${p} of ${maxPages}...`,
      Math.round(((p - 1) / maxPages) * 90) + 5
    );
    const page = await pdf.getPage(p);
    const viewport = page.getViewport({ scale: 2.0 });
    const canvas = document.createElement('canvas');
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) continue;

    await page.render({ canvasContext: ctx, viewport, canvas }).promise;

    onProgress?.(
      `Running local OCR on page ${p} of ${maxPages}...`,
      Math.round(((p - 0.5) / maxPages) * 90) + 5
    );
    let text = '';
    try {
      const result = await Tesseract.recognize(canvas, 'eng');
      text = result.data.text || '';
    } catch (ocrErr) {
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        throw new Error(
          'Browser is offline and the OCR language pack has not been cached yet. Digital PDF, Excel (.xlsx/.xls), and CSV imports work 100% offline—or reconnect once to cache the OCR engine.'
        );
      }
      throw ocrErr;
    }
    totalChars += text.length;
    const lines = text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    allRawLines.push(...lines);
    lines.forEach((lineText, idx) => {
      positionedOcrLines.push({
        y: 1000 - idx * 14,
        pageNum: p,
        text: lineText,
        items: [],
      });
    });
  }

  onProgress?.('Parsing extracted OCR rows...', 98);
  const { rows: parsedRows, detectedColumns, openingBalance, closingBalance, diagnostics } =
    parsePdfPositionedLines(
      positionedOcrLines,
      accountId,
      existingHashes,
      bankPresetHint,
      maxPages
    );

  return {
    fileType: 'pdf',
    pageCount: pdf.numPages,
    extractedTextChars: totalChars,
    isScannedLikely: false,
    rawLines: allRawLines,
    parsedRows,
    detectedColumns,
    openingBalance,
    closingBalance,
    diagnostics,
    warning:
      parsedRows.length === 0
        ? 'Local OCR completed, but no valid date-and-amount transaction rows could be reliably recognized. Inspect the OCR text below or use a CSV/Excel statement.'
        : 'OCR-extracted transactions should be carefully reviewed and edited before importing.',
  };
}
