import type { PDFDocumentProxy } from "pdfjs-dist";
import {
  layoutPageTextItems,
  sliceLaidOutTextRect,
  type PdfNormRect,
} from "./text-hit-test";

export type PdfFindMatch = {
  pageNumber: number;
  text: string;
  rects: PdfNormRect[];
};

const pageTextCache = new WeakMap<PDFDocumentProxy, Map<number, Awaited<ReturnType<typeof layoutPageTextItems>>>>();

function haystackOf(text: string, caseSensitive: boolean) {
  return caseSensitive ? text : text.toLowerCase();
}

async function getPageItems(pdf: PDFDocumentProxy, pageNumber: number) {
  let byPage = pageTextCache.get(pdf);
  if (!byPage) {
    byPage = new Map();
    pageTextCache.set(pdf, byPage);
  }
  const cached = byPage.get(pageNumber);
  if (cached) return cached;
  const page = await pdf.getPage(pageNumber);
  const items = await layoutPageTextItems(page);
  byPage.set(pageNumber, items);
  return items;
}

function collectMatchRects(
  items: Awaited<ReturnType<typeof layoutPageTextItems>>,
  offsets: Array<{ start: number; end: number }>,
  matchStart: number,
  matchEnd: number,
): PdfNormRect[] {
  const rects: PdfNormRect[] = [];
  for (let i = 0; i < items.length; i++) {
    const span = offsets[i]!;
    if (span.end <= matchStart || span.start >= matchEnd) continue;
    const item = items[i]!;
    const localStart = Math.max(0, matchStart - span.start);
    const localEnd = Math.min(item.str.length, matchEnd - span.start);
    if (localEnd <= localStart) continue;
    rects.push(sliceLaidOutTextRect(item.rect, item.str, localStart, localEnd));
  }
  return rects;
}

function findInPage(
  pageNumber: number,
  items: Awaited<ReturnType<typeof layoutPageTextItems>>,
  query: string,
  caseSensitive: boolean,
): PdfFindMatch[] {
  if (items.length === 0 || !query) return [];

  const offsets: Array<{ start: number; end: number }> = [];
  let full = "";
  for (const item of items) {
    const start = full.length;
    full += item.str;
    offsets.push({ start, end: full.length });
  }

  const haystack = haystackOf(full, caseSensitive);
  const needle = haystackOf(query, caseSensitive);
  if (!needle) return [];

  const matches: PdfFindMatch[] = [];
  let from = 0;
  while (from <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, from);
    if (idx < 0) break;
    const end = idx + needle.length;
    const rects = collectMatchRects(items, offsets, idx, end);
    if (rects.length > 0) {
      matches.push({
        pageNumber,
        text: full.slice(idx, end),
        rects,
      });
    }
    from = idx + needle.length;
  }
  return matches;
}

function pageScanOrder(total: number, fromPage: number) {
  const start = Math.min(Math.max(1, fromPage), Math.max(1, total));
  const order: number[] = [];
  for (let pageNumber = start; pageNumber <= total; pageNumber++) order.push(pageNumber);
  for (let pageNumber = 1; pageNumber < start; pageNumber++) order.push(pageNumber);
  return order;
}

/** 从指定页开始往下查找，到底后再从头补齐；结果仍按页码与文内顺序排列 */
export async function findPdfTextMatches(
  pdf: PDFDocumentProxy,
  query: string,
  options?: {
    caseSensitive?: boolean;
    signal?: AbortSignal;
    fromPage?: number;
    onFirstMatch?: (match: PdfFindMatch) => void;
  },
): Promise<PdfFindMatch[]> {
  const needle = query.trim();
  if (!needle) return [];

  const caseSensitive = Boolean(options?.caseSensitive);
  const total = pdf.numPages;
  const byPage = new Map<number, PdfFindMatch[]>();
  let notified = false;

  for (const pageNumber of pageScanOrder(total, options?.fromPage ?? 1)) {
    if (options?.signal?.aborted) break;
    const items = await getPageItems(pdf, pageNumber);
    const pageMatches = findInPage(pageNumber, items, needle, caseSensitive);
    byPage.set(pageNumber, pageMatches);
    if (!notified && pageMatches.length > 0) {
      notified = true;
      options?.onFirstMatch?.(pageMatches[0]!);
    }
  }

  const matches: PdfFindMatch[] = [];
  for (let pageNumber = 1; pageNumber <= total; pageNumber++) {
    matches.push(...(byPage.get(pageNumber) ?? []));
  }
  return matches;
}
