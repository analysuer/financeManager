import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import {
  buildPreviewRowsFromTabular,
  buildTabularDataAtHeaderRow,
  detectHeaderRowIndex,
  generateSampleBankCsv,
  inferColumnMapping,
  parseCsvText,
  parseExcelBuffer,
  parseFlexibleDate,
  parseLinesToPreviewRows,
  parsePdfPositionedLines,
  recomputePreviewDuplicates,
  type ColumnMapping,
  type PdfExtractionResult,
  type PdfPositionedLine,
  type RawTabularData,
} from './statementCore';

// Use Vite-resolved static worker asset URL so PDF.js works reliably offline in dev and production builds
pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export {
  buildPreviewRowsFromTabular,
  buildTabularDataAtHeaderRow,
  detectHeaderRowIndex,
  generateSampleBankCsv,
  inferColumnMapping,
  parseCsvText,
  parseExcelBuffer,
  parseFlexibleDate,
  parseLinesToPreviewRows,
  parsePdfPositionedLines,
  recomputePreviewDuplicates,
};
export type { ColumnMapping, PdfExtractionResult, PdfPositionedLine, RawTabularData };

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

  const allLines: PdfPositionedLine[] = [];
  let totalChars = 0;

  for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
    const page = await pdf.getPage(pageNum);
    const textContent = await page.getTextContent();

    const lineBuckets: Array<{ y: number; items: Array<{ x: number; width: number; str: string }> }> = [];

    for (const item of textContent.items) {
      if (!('str' in item)) continue;
      const str = item.str.trim();
      if (!str) continue;
      totalChars += str.length;
      const tx = item.transform;
      const x = tx[4];
      const y = tx[5];
      const width = typeof item.width === 'number' ? item.width : str.length * 5;

      let bucket = lineBuckets.find((b) => Math.abs(b.y - y) <= 3.5);
      if (!bucket) {
        bucket = { y, items: [] };
        lineBuckets.push(bucket);
      }
      bucket.items.push({ x, width, str });
    }

    // Sort top-to-bottom (higher Y first in PDF space)
    lineBuckets.sort((a, b) => b.y - a.y);

    for (const bucket of lineBuckets) {
      bucket.items.sort((a, b) => a.x - b.x);
      const lineText = bucket.items.map((i) => i.str).join(' ').trim();
      if (lineText) {
        allLines.push({
          y: bucket.y,
          pageNum,
          text: lineText,
          items: bucket.items,
        });
      }
    }
  }

  return { pageCount: pdf.numPages, totalChars, lines: allLines };
}

export async function parsePdfFile(
  file: File,
  accountId: string,
  existingHashes: Set<string>,
  password?: string
): Promise<PdfExtractionResult> {
  const arrayBuffer = await file.arrayBuffer();

  try {
    const { pageCount, totalChars, lines } = await extractPdfPositionedLinesFromBuffer(
      new Uint8Array(arrayBuffer),
      password
    );

    const avgCharsPerPage = pageCount > 0 ? totalChars / pageCount : 0;
    const isScannedLikely = avgCharsPerPage < 45;
    const rawLines = lines.map((l) => l.text);

    if (isScannedLikely) {
      return {
        fileType: 'pdf',
        pageCount,
        extractedTextChars: totalChars,
        isScannedLikely: true,
        rawLines,
        parsedRows: [],
        warning:
          'This PDF appears to be a scanned image or contains no selectable text layer. BankLens never fabricates transactions. You can run local browser OCR below or export a CSV/Excel statement from your bank.',
      };
    }

    const { rows, detectedColumns, openingBalance } = parsePdfPositionedLines(
      lines,
      accountId,
      existingHashes
    );

    return {
      fileType: 'pdf',
      pageCount,
      extractedTextChars: totalChars,
      isScannedLikely: false,
      rawLines,
      parsedRows: rows,
      detectedColumns,
      openingBalance,
      warning:
        rows.length === 0
          ? 'Selectable text was extracted locally from this PDF, but no rows matched a date-and-amount bank transaction format. Inspect the extracted text below or export CSV/Excel from netbanking.'
          : undefined,
    };
  } catch (err: unknown) {
    const errName = (err as { name?: string })?.name || '';
    const errMsg = (err as { message?: string })?.message || '';
    if (
      errName === 'PasswordException' ||
      /password/i.test(errMsg)
    ) {
      return {
        fileType: 'pdf',
        pageCount: 0,
        extractedTextChars: 0,
        isScannedLikely: false,
        isPasswordProtected: true,
        rawLines: [],
        parsedRows: [],
        warning: password
          ? 'Incorrect PDF password. Please check your bank statement password (usually DOB, PAN, or Customer ID) and try again.'
          : 'This PDF statement is password-protected. Enter the statement password below to unlock it locally in your browser.',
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
  password?: string
): Promise<PdfExtractionResult> {
  const Tesseract = await import('tesseract.js');
  const arrayBuffer = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({
    data: new Uint8Array(arrayBuffer),
    password: password || undefined,
  }).promise;

  const maxPages = Math.min(pdf.numPages, 12);
  const allLines: string[] = [];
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
    allLines.push(...lines);
  }

  onProgress?.('Parsing extracted OCR rows...', 98);
  const parsedRows = parseLinesToPreviewRows(allLines, accountId, existingHashes);

  return {
    fileType: 'pdf',
    pageCount: pdf.numPages,
    extractedTextChars: totalChars,
    isScannedLikely: false,
    rawLines: allLines,
    parsedRows,
    warning:
      parsedRows.length === 0
        ? 'Local OCR completed, but no valid date-and-amount transaction rows could be reliably recognized. Inspect the OCR text below or use a CSV/Excel statement.'
        : 'OCR-extracted transactions should be carefully reviewed and edited before importing.',
  };
}
