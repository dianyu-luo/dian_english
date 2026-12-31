"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type MouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import { useRouter } from "next/navigation";
import { Document, Page, pdfjs } from "react-pdf";
import type { PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist";
import "react-pdf/dist/Page/AnnotationLayer.css";
import "react-pdf/dist/Page/TextLayer.css";
import {
  createWordSelectInfo,
  getSelectedWordInfo,
  isEnglishWord,
  resolveHighlightRects,
  type OnPdfWordSelect,
  type PdfWordSelectInfo,
} from "./get-selected-word";
import { findWordAtPagePoint } from "@/lib/pdf/text-hit-test";
import { findPdfTextMatches, type PdfFindMatch } from "@/lib/pdf/find-text";
import {
  clearPdfJump,
  getPdfJumpRequest,
  subscribePdfJump,
} from "@/lib/pdf/jump-state";
import { Markdown } from "@/components/markdown";
import {
  PIN_KIND_META,
  buildNoteHref,
  isPinKind,
  isTodoKind,
  pinKindLabel,
  pinMarkerClass,
  type PinKind,
  type TodoKind,
} from "@/lib/pdf/note";
import { PdfOutlinePanel } from "./pdf-outline-panel";
import {
  PINS_API,
  PinEditorPanel,
  usePinEditor,
  type PdfPin,
} from "./pin-editor";
import {
  PdfMarkerMenu,
  PdfPageContextMenu,
  TodoKindIcon,
  usePdfContextMenus,
  type AnnotateToolId,
} from "./context-menu";

pdfjs.GlobalWorkerOptions.workerSrc = new URL(
  "pdfjs-dist/build/pdf.worker.min.mjs",
  import.meta.url,
).toString();

/** 中文 Windows 下 generic serif 会落到宋体，文本层量宽与 canvas 字形错位 */
function patchPdfjsTextLayerFonts() {
  try {
    const TextLayer = (
      pdfjs as typeof pdfjs & {
        TextLayer?: { fontFamilyMap: Map<string, string> };
      }
    ).TextLayer;
    if (!TextLayer?.fontFamilyMap) return;
    const map = TextLayer.fontFamilyMap;
    if (!map.has("serif")) {
      map.set("serif", "Times New Roman, Times, serif");
    }
    const sans = map.get("sans-serif") ?? "sans-serif";
    if (!sans.includes("Arial")) {
      map.set("sans-serif", `Arial, Helvetica, ${sans}`);
    }
  } catch {
    // ignore
  }
}

type PdfSource = File | string | null;

type RecentItem = {
  fileName: string;
  pageNumber: number;
  scale: number;
  url: string;
  updatedAt?: string | number | Date;
};

export type PdfHighlightRect = {
  left: number;
  top: number;
  width: number;
  height: number;
};

/** 点击标记后跳转目标 */
export type PdfJumpRequest = {
  nonce: number;
  fileName: string;
  pageNumber: number;
  word: string;
  rect: PdfHighlightRect;
  /** 按行高亮；缺省时退回单个 rect */
  rects?: PdfHighlightRect[];
};

type PdfViewerProps = {
  onWordSelect?: OnPdfWordSelect;
  onRecentChange?: (item: RecentItem | null) => void;
  onWordMarksChange?: () => void;
  jumpRequest?: PdfJumpRequest | null;
  /** 填满父容器高度（侧栏布局用） */
  fillHeight?: boolean;
  /** 笔记页盖住阅读器时暂停，返回后刷新标记 */
  paused?: boolean;
};

type SelectionMenuState = {
  x: number;
  y: number;
  info: PdfWordSelectInfo;
};

type PdfWordMark = {
  id: number;
  fileName: string;
  word: string;
  type: string;
  note: string;
  pageNumber: number;
  rectLeft: number;
  rectTop: number;
  rectWidth: number;
  rectHeight: number;
  contextBefore: string;
  contextAfter: string;
  locator: string;
  queryCount: number;
};

type PdfAnnotation = {
  id: number;
  fileName: string;
  pageNumber: number;
  type: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  color: string;
  strokeWidth: number;
};

type DrawTool = "arrow" | null;

type NormPoint = { x: number; y: number };

const QUESTION_MARKER_PX = 28;
const PIN_DOUBLE_CLICK_MS = 400;
const ARROW_COLOR = "#dc2626";
const ARROW_STROKE_WIDTH = 2.5;
const MIN_ARROW_DRAG_PX = 6;
const PDF_VIEW_MODE_KEY = "pdf-view-mode";
const CONTINUOUS_PAGE_BUFFER = 4;
const CONTINUOUS_MOUNT_ALL_LIMIT = 30;
const A4_ASPECT = 297 / 210;

type PdfViewMode = "paged" | "continuous";

function round4(n: number) {
  return Math.round(n * 10000) / 10000;
}

function clamp01(n: number) {
  return Math.min(1, Math.max(0, n));
}

/** 固定像素边长，避免用页面百分比宽高在竖版 PDF 上变成椭圆 */
function pinMarkerStyle(pin: { rectLeft: number; rectTop: number }) {
  return {
    left: `${pin.rectLeft * 100}%`,
    top: `${pin.rectTop * 100}%`,
    width: QUESTION_MARKER_PX,
    height: QUESTION_MARKER_PX,
  };
}

function readPdfViewMode(): PdfViewMode {
  try {
    const value = localStorage.getItem(PDF_VIEW_MODE_KEY);
    if (value === "continuous" || value === "paged") return value;
  } catch {
    // ignore
  }
  return "paged";
}

function writePdfViewMode(mode: PdfViewMode) {
  try {
    localStorage.setItem(PDF_VIEW_MODE_KEY, mode);
  } catch {
    // ignore
  }
}

function pageFrameFromTarget(target: EventTarget | null): HTMLElement | null {
  const el = target instanceof Element ? target : null;
  return (el?.closest("[data-pdf-page-frame]") as HTMLElement | null) ?? null;
}

function pageElFromFrame(frame: Element | null): HTMLElement | null {
  return (frame?.querySelector(".react-pdf__Page") as HTMLElement | null) ?? null;
}

function pageNumberFromFrame(frame: Element | null): number | null {
  if (!frame) return null;
  const n = Number((frame as HTMLElement).dataset.pdfPageFrame);
  return Number.isFinite(n) && n >= 1 ? n : null;
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (target.isContentEditable) return true;
  return Boolean(target.closest('[contenteditable="true"], [contenteditable=""]'));
}

function NoteMarkerIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path
        d="M3 1.75h7.25L13 4.5v9.75H3V1.75Z"
        stroke="currentColor"
        strokeWidth="1.25"
        strokeLinejoin="round"
        fill="currentColor"
        fillOpacity="0.12"
      />
      <path d="M10.25 1.75V4.5H13" stroke="currentColor" strokeWidth="1.25" strokeLinejoin="round" />
      <path
        d="M5.25 7h5.5M5.25 9.5h5.5M5.25 12h3.5"
        stroke="currentColor"
        strokeWidth="1.25"
        strokeLinecap="round"
      />
    </svg>
  );
}

function BookmarkMarkerIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path
        d="M4 2.25h8v11.5L8 11.25 4 13.75V2.25Z"
        stroke="currentColor"
        strokeWidth="1.25"
        strokeLinejoin="round"
        fill="currentColor"
        fillOpacity="0.18"
      />
    </svg>
  );
}

function PinMarkerContent({ kind }: { kind: PinKind }) {
  const content = PIN_KIND_META[kind].marker.content;
  if (content.type === "text") {
    return (
      <span className="text-sm font-semibold leading-none">{content.text}</span>
    );
  }
  if (content.name === "note") return <NoteMarkerIcon />;
  if (content.name === "bookmark") return <BookmarkMarkerIcon />;
  if (content.name === "todo" && isTodoKind(kind)) {
    return <TodoKindIcon kind={kind} />;
  }
  return null;
}

function PinMarkdownPreview({
  pin,
  onPointerEnter,
  onPointerLeave,
}: {
  pin: PdfPin;
  onPointerEnter?: () => void;
  onPointerLeave?: () => void;
}) {
  const content = pin.content.trim();
  if (!content) return null;
  const flipLeft = pin.rectLeft + pin.rectWidth > 0.65;
  const flipUp = pin.rectTop > 0.58;
  return (
    <div
      className="absolute z-[35]"
      style={{
        left: flipLeft ? `${pin.rectLeft * 100}%` : `${(pin.rectLeft + pin.rectWidth) * 100}%`,
        top: `${pin.rectTop * 100}%`,
        transform: [
          flipLeft ? "translateX(-100%)" : "",
          flipUp ? "translateY(calc(-100% + 8px))" : "",
        ]
          .filter(Boolean)
          .join(" "),
      }}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      onPointerDown={(e) => {
        e.stopPropagation();
      }}
    >
      <div className={flipLeft ? "pr-2" : "pl-2"}>
        <div className="max-h-72 w-72 overflow-y-auto border border-[#d6d3d1] bg-[#faf8f4] px-3 py-2 shadow-md">
          <Markdown content={content} fontSize={13} />
        </div>
      </div>
    </div>
  );
}

function ArrowMarkup({
  x1,
  y1,
  x2,
  y2,
  color,
  strokeWidth,
  markerId,
  selected = false,
  interactive = false,
  onSelect,
  onMenu,
}: {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  color: string;
  strokeWidth: number;
  markerId: string;
  selected?: boolean;
  interactive?: boolean;
  onSelect?: () => void;
  onMenu?: (e: MouseEvent) => void;
}) {
  const x1p = `${x1 * 100}%`;
  const y1p = `${y1 * 100}%`;
  const x2p = `${x2 * 100}%`;
  const y2p = `${y2 * 100}%`;

  return (
    <g>
      {interactive ? (
        <line
          x1={x1p}
          y1={y1p}
          x2={x2p}
          y2={y2p}
          stroke="transparent"
          strokeWidth={Math.max(14, strokeWidth + 10)}
          strokeLinecap="round"
          className="cursor-pointer"
          data-arrow-hit=""
          style={{ pointerEvents: "stroke" }}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            onSelect?.();
          }}
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
            onSelect?.();
            onMenu?.(e);
          }}
        />
      ) : null}
      {selected ? (
        <line
          x1={x1p}
          y1={y1p}
          x2={x2p}
          y2={y2p}
          stroke="#fecaca"
          strokeWidth={strokeWidth + 5}
          strokeLinecap="round"
          style={{ pointerEvents: "none" }}
        />
      ) : null}
      <line
        x1={x1p}
        y1={y1p}
        x2={x2p}
        y2={y2p}
        stroke={selected ? "#b91c1c" : color}
        strokeWidth={selected ? strokeWidth + 0.5 : strokeWidth}
        strokeLinecap="round"
        markerEnd={`url(#${markerId})`}
        style={{ pointerEvents: "none" }}
      />
    </g>
  );
}

function clampScale(value: number) {
  if (!Number.isFinite(value)) return 1;
  return Math.min(2.5, Math.max(0.5, Math.round(value * 100) / 100));
}

async function saveRecentProgress(
  fileName: string,
  pageNumber: number,
  scale: number,
  totalNumber?: number,
) {
  await fetch("/api/pdf/recent", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      fileName,
      pageNumber,
      scale: clampScale(scale),
      ...(typeof totalNumber === "number" && totalNumber >= 1
        ? { totalNumber: Math.floor(totalNumber) }
        : {}),
    }),
  });
}

async function fetchRecentByFileName(fileName: string): Promise<RecentItem | null> {
  const res = await fetch(`/api/pdf/recent?fileName=${encodeURIComponent(fileName)}`);
  const data = await res.json();
  if (!res.ok || !data.ok || !data.item) return null;
  return data.item as RecentItem;
}

async function fetchRecentList(limit = 20): Promise<RecentItem[]> {
  const res = await fetch(`/api/pdf/recent?limit=${limit}`);
  const data = await res.json();
  if (!res.ok || !data.ok || !Array.isArray(data.items)) return [];
  return data.items as RecentItem[];
}

async function deleteRecentByFileName(fileName: string): Promise<void> {
  const res = await fetch(`/api/pdf/recent?fileName=${encodeURIComponent(fileName)}`, {
    method: "DELETE",
  });
  const data = await res.json();
  if (!res.ok || !data.ok) {
    throw new Error(data.error ?? "删除失败");
  }
}

function formatRecentTime(value: string | number | Date | undefined): string {
  if (value == null) return "";
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  const now = Date.now();
  const diff = now - d.getTime();
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`;
  return d.toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" });
}

export default function PdfViewer({
  onWordSelect,
  onRecentChange,
  onWordMarksChange,
  jumpRequest,
  fillHeight = false,
  paused = false,
}: PdfViewerProps) {
  const router = useRouter();
  const externalJump = useSyncExternalStore(
    subscribePdfJump,
    getPdfJumpRequest,
    () => null,
  );
  const [file, setFile] = useState<PdfSource>(null);
  const [fileName, setFileName] = useState("");
  const [numPages, setNumPages] = useState(0);
  const [pageNumber, setPageNumber] = useState(1);
  const [scale, setScale] = useState(1);
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [booting, setBooting] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [recentMenuOpen, setRecentMenuOpen] = useState(false);
  const [recentItems, setRecentItems] = useState<RecentItem[]>([]);
  const [recentLoading, setRecentLoading] = useState(false);
  const [recentDeleting, setRecentDeleting] = useState<string | null>(null);
  const [containerWidth, setContainerWidth] = useState(0);
  const [highlight, setHighlight] = useState<{
    word: string;
    pageNumber: number;
    rects: PdfHighlightRect[];
  } | null>(null);
  const [pageInput, setPageInput] = useState("1");
  const [findQuery, setFindQuery] = useState("");
  const [findCaseSensitive, setFindCaseSensitive] = useState(false);
  const [findMatches, setFindMatches] = useState<PdfFindMatch[]>([]);
  const [findIndex, setFindIndex] = useState(-1);
  const [selectionMenu, setSelectionMenu] = useState<SelectionMenuState | null>(null);
  const [pins, setPins] = useState<PdfPin[]>([]);
  const [wordMarks, setWordMarks] = useState<PdfWordMark[]>([]);
  const [activeWordMarkId, setActiveWordMarkId] = useState<number | null>(null);
  const [wordMarkDraft, setWordMarkDraft] = useState("");
  const [wordMarkSaving, setWordMarkSaving] = useState(false);
  const [draggingPin, setDraggingPin] = useState<{ kind: PinKind; id: number } | null>(null);
  const [hoveredPin, setHoveredPin] = useState<{ kind: PinKind; id: number } | null>(null);
  const [annotations, setAnnotations] = useState<PdfAnnotation[]>([]);
  const [drawTool, setDrawTool] = useState<DrawTool>(null);
  const [selectedAnnotationId, setSelectedAnnotationId] = useState<number | null>(null);
  const [viewMode, setViewMode] = useState<PdfViewMode>(readPdfViewMode);
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [pdfDoc, setPdfDoc] = useState<PDFDocumentProxy | null>(null);
  const [pageAspect, setPageAspect] = useState(A4_ASPECT);
  const [draftArrow, setDraftArrow] = useState<{
    pageNumber: number;
    x1: number;
    y1: number;
    x2: number;
    y2: number;
  } | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const viewerPaneRef = useRef<HTMLDivElement>(null);
  const lastPointerPosRef = useRef<{ x: number; y: number } | null>(null);
  const pageProxyRef = useRef<Map<number, PDFPageProxy>>(new Map());
  const scrollAreaRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const highlightRef = useRef<HTMLDivElement>(null);
  const highlightStateRef = useRef(highlight);
  highlightStateRef.current = highlight;
  // 当前高亮只自动居中一次；后续其他页渲染完成时不能再把视口拉回查找结果所在页
  const centeredHighlightRef = useRef<typeof highlight>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const findInputRef = useRef<HTMLInputElement>(null);
  const findGenRef = useRef(0);
  const findHadQueryRef = useRef(false);
  const findMatchesRef = useRef(findMatches);
  const findIndexRef = useRef(findIndex);
  findMatchesRef.current = findMatches;
  findIndexRef.current = findIndex;
  const recentMenuRef = useRef<HTMLDivElement>(null);
  const selectionMenuRef = useRef<HTMLDivElement>(null);
  const wordMarkEditorRef = useRef<HTMLDivElement>(null);
  const closePinEditorRef = useRef<() => void>(() => {});
  const arrowStrokeRef = useRef<{
    x1: number;
    y1: number;
    pointerId: number;
    pageNumber: number;
  } | null>(null);
  const pinDragRef = useRef<{
    kind: PinKind;
    id: number;
    startClientX: number;
    startClientY: number;
    originLeft: number;
    originTop: number;
    width: number;
    height: number;
    currentLeft: number;
    currentTop: number;
    moved: boolean;
  } | null>(null);
  const lastPinClickRef = useRef<{ key: string; time: number } | null>(null);
  const hoverPinTimerRef = useRef<number | null>(null);
  const hoveredPinRef = useRef(hoveredPin);
  hoveredPinRef.current = hoveredPin;
  const onWordSelectRef = useRef(onWordSelect);
  const onRecentChangeRef = useRef(onRecentChange);
  const onWordMarksChangeRef = useRef(onWordMarksChange);
  const pageNumberRef = useRef(pageNumber);
  const numPagesRef = useRef(numPages);
  const fileNameRef = useRef(fileName);
  const restorePageRef = useRef<number | null>(null);
  const pendingJumpRef = useRef<{
    word: string;
    pageNumber: number;
    rects: PdfHighlightRect[];
  } | null>(null);
  const skipResumeReloadRef = useRef(false);
  const skipPersistRef = useRef(true);
  const highlightTimerRef = useRef<number | null>(null);
  const viewModeRef = useRef(viewMode);
  const pendingScrollPageRef = useRef<number | null>(null);
  const skipScrollSyncRef = useRef(false);

  const {
    contextMenu,
    markerMenu,
    contextMenuRef,
    markerMenuRef,
    closeContextMenu,
    closeMarkerMenu,
    openPageContextMenu,
    openMarkerMenu: showMarkerMenu,
    lastAnnotateTool,
    lastTodoKind,
    rememberAnnotateTool,
    rememberTodoKind,
  } = usePdfContextMenus<PdfAnnotation>();

  const centerHighlight = useCallback(() => {
    const el = highlightRef.current;
    if (!el) return false;
    el.scrollIntoView({
      behavior: "smooth",
      block: "center",
      inline: "center",
    });
    return true;
  }, []);

  useEffect(() => {
    onWordSelectRef.current = onWordSelect;
  }, [onWordSelect]);

  useEffect(() => {
    onRecentChangeRef.current = onRecentChange;
  }, [onRecentChange]);

  useEffect(() => {
    onWordMarksChangeRef.current = onWordMarksChange;
  }, [onWordMarksChange]);

  useEffect(() => {
    pageNumberRef.current = pageNumber;
    setPageInput(String(pageNumber));
  }, [pageNumber]);

  useEffect(() => {
    numPagesRef.current = numPages;
  }, [numPages]);

  useEffect(() => {
    fileNameRef.current = fileName;
  }, [fileName]);

  useEffect(() => {
    viewModeRef.current = viewMode;
  }, [viewMode]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const update = () => setContainerWidth(el.clientWidth);
    update();

    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Ctrl/⌘ + 滚轮：缩放 PDF，避免浏览器整页缩放
  useEffect(() => {
    if (!file) return;
    const el = containerRef.current;
    if (!el) return;

    const onWheel = (e: WheelEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      if (paused) return;

      let delta = e.deltaY;
      if (e.deltaMode === 1) delta *= 16;
      else if (e.deltaMode === 2) delta *= 100;
      if (delta === 0) return;

      if (viewModeRef.current === "continuous") {
        pendingScrollPageRef.current = pageNumberRef.current;
      }
      setScale((s) => clampScale(s * Math.exp(-delta * 0.0018)));
    };

    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [file, paused]);

  const showHighlight = useCallback(
    (rects: PdfHighlightRect[], word: string, page: number, options?: { persist?: boolean }) => {
      const next = rects.filter((r) => r.width > 0 && r.height > 0);
      if (next.length === 0) return;
      if (highlightTimerRef.current != null) {
        window.clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = null;
      }
      setHighlight({ rects: next, word, pageNumber: page });
      if (options?.persist) return;
      highlightTimerRef.current = window.setTimeout(() => {
        setHighlight(null);
        highlightTimerRef.current = null;
      }, 3500);
    },
    [],
  );

  // 进入页面：恢复最近阅读；支持 ?fileName= 打开指定文件
  useEffect(() => {
    if (getPdfJumpRequest()) return;
    let cancelled = false;

    (async () => {
      try {
        const wanted =
          new URLSearchParams(window.location.search).get("fileName")?.trim() ||
          null;
        const res = await fetch(
          wanted
            ? `/api/pdf/recent?fileName=${encodeURIComponent(wanted)}`
            : "/api/pdf/recent",
        );
        const data = await res.json();
        if (!res.ok || !data.ok || !data.item || cancelled) {
          if (wanted && !cancelled) {
            setError(`找不到文件「${wanted}」，请先重新打开该 PDF`);
          }
          onRecentChangeRef.current?.(null);
          return;
        }

        const item = data.item as RecentItem;
        const targetPage = item.pageNumber;
        restorePageRef.current = targetPage;
        skipPersistRef.current = true;
        setFile(item.url);
        setFileName(item.fileName);
        setPageNumber(targetPage);
        setScale(clampScale(item.scale ?? 1));
        onRecentChangeRef.current?.({
          ...item,
          pageNumber: targetPage,
        });
      } catch {
        onRecentChangeRef.current?.(null);
      } finally {
        if (!cancelled) setBooting(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  // 翻页 / 缩放时写入最近阅读
  useEffect(() => {
    if (!fileName || !file || skipPersistRef.current) {
      skipPersistRef.current = false;
      return;
    }

    const timer = window.setTimeout(() => {
      void saveRecentProgress(fileName, pageNumber, scale, numPagesRef.current).then(() => {
        onRecentChangeRef.current?.({
          fileName,
          pageNumber,
          scale: clampScale(scale),
          url: typeof file === "string" ? file : "",
        });
      });
    }, 300);

    return () => window.clearTimeout(timer);
  }, [fileName, pageNumber, scale, file]);

  // 点击已保存标记：跳页并高亮（高亮后居中，不滚到页面顶部）
  useEffect(() => {
    if (!jumpRequest) return;

    let cancelled = false;

    (async () => {
      try {
        if (jumpRequest.fileName !== fileNameRef.current) {
          const item = await fetchRecentByFileName(jumpRequest.fileName);
          if (cancelled) return;
          if (!item) {
            setError(`找不到文件「${jumpRequest.fileName}」，请先重新打开该 PDF`);
            return;
          }
          restorePageRef.current = jumpRequest.pageNumber;
          skipPersistRef.current = true;
          setFile(item.url);
          setFileName(item.fileName);
          setPageNumber(jumpRequest.pageNumber);
          setNumPages(0);
          setScale(clampScale(item.scale ?? 1));
          setError(null);
          onRecentChangeRef.current?.({
            ...item,
            pageNumber: jumpRequest.pageNumber,
          });
        } else {
          skipPersistRef.current = true;
          setPageNumber(jumpRequest.pageNumber);
          if (viewModeRef.current === "continuous") {
            pendingScrollPageRef.current = jumpRequest.pageNumber;
          }
          setError(null);
          onRecentChangeRef.current?.({
            fileName: fileNameRef.current,
            pageNumber: jumpRequest.pageNumber,
            scale: clampScale(scale),
            url: typeof file === "string" ? file : "",
          });
        }

        const rects =
          jumpRequest.rects && jumpRequest.rects.length > 0
            ? jumpRequest.rects
            : [jumpRequest.rect];
        showHighlight(rects, jumpRequest.word, jumpRequest.pageNumber);
      } catch {
        if (!cancelled) setError("跳转失败");
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [jumpRequest, showHighlight]);

  // 最近编辑等页面通过客户端导航状态发起 PDF 定位（不使用 URL 查询参数）
  useEffect(() => {
    if (!externalJump) return;
    const request = externalJump;
    let cancelled = false;
    skipResumeReloadRef.current = true;

    (async () => {
      try {
        const sameFile =
          Boolean(file) && request.fileName === fileNameRef.current;
        if (!sameFile) {
          const item = await fetchRecentByFileName(request.fileName);
          if (cancelled) return;
          if (!item) {
            setError(`找不到文件「${request.fileName}」，请先重新打开该 PDF`);
            return;
          }
          restorePageRef.current = request.pageNumber;
          skipPersistRef.current = true;
          setFile(item.url);
          setFileName(item.fileName);
          setPageNumber(request.pageNumber);
          setNumPages(0);
          setScale(clampScale(item.scale ?? 1));
          setError(null);
          onRecentChangeRef.current?.({
            ...item,
            pageNumber: request.pageNumber,
          });
        } else {
          skipPersistRef.current = true;
          setPageNumber(request.pageNumber);
          if (viewModeRef.current === "continuous") {
            pendingScrollPageRef.current = request.pageNumber;
          }
          setError(null);
          onRecentChangeRef.current?.({
            fileName: fileNameRef.current,
            pageNumber: request.pageNumber,
            scale: clampScale(scale),
            url: typeof file === "string" ? file : "",
          });
        }

        const rects = request.rects ?? [];
        if (rects.length > 0) {
          if (sameFile && pageNumberRef.current === request.pageNumber) {
            showHighlight(rects, request.word ?? "", request.pageNumber, {
              persist: true,
            });
          } else {
            pendingJumpRef.current = {
              word: request.word ?? "",
              pageNumber: request.pageNumber,
              rects,
            };
          }
        }
      } catch {
        if (!cancelled) setError("跳转失败");
      } finally {
        if (!cancelled) {
          setBooting(false);
          clearPdfJump(request.nonce);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [externalJump, file, scale, showHighlight]);

  const processWordSelectInfo = useCallback((info: PdfWordSelectInfo, e: globalThis.MouseEvent) => {
    onWordSelectRef.current?.(info);

    // 英文单词选中后自动入库（中文不算单词；不覆盖已有 note）
    if (info.type === "word" && info.fileName && isEnglishWord(info.word)) {
      void (async () => {
        try {
          const res = await fetch("/api/pdf/words", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              fileName: info.fileName,
              word: info.word,
              type: "word",
              pageNumber: info.pageNumber,
              rect: info.rect,
              contextBefore: info.contextBefore,
              contextAfter: info.contextAfter,
              locator: info.locator,
            }),
          });
          const data = await res.json();
          if (!res.ok || !data.ok) return;
          const item = data.item as PdfWordMark;
          setWordMarks((prev) => [item, ...prev.filter((m) => m.id !== item.id)]);
          onWordMarksChangeRef.current?.();
        } catch {
          // 自动入库失败时不打断选区菜单
        }
      })();
    }

    const menuW = 88;
    const menuH = 72;
    const preferX = e.clientX + 8;
    const preferY = e.clientY + 18;
    const x = Math.min(Math.max(8, preferX), window.innerWidth - menuW - 8);
    const y = Math.min(Math.max(8, preferY), window.innerHeight - menuH - 8);

    closeContextMenu();
    closeMarkerMenu();
    closePinEditorRef.current();
    setActiveWordMarkId(null);
    setWordMarkDraft("");
    setSelectionMenu({ x, y, info });
  }, [closeContextMenu, closeMarkerMenu]);

  const handleTextSelect = useCallback((e: globalThis.MouseEvent) => {
    if (e.button !== 0) return;
    // 双击选词由 dblclick 按 PDF 坐标处理，避免 mouseup 先选中错位单词
    if (e.detail >= 2) return;
    const el = containerRef.current;
    const sel = window.getSelection();
    if (!el || !sel || sel.rangeCount === 0) return;

    const anchor = sel.anchorNode;
    if (!anchor || !el.contains(anchor)) return;

    const info = getSelectedWordInfo({
      selection: sel,
      pageNumber: pageNumberRef.current,
      fileName: fileNameRef.current,
    });
    if (!info) return;

    processWordSelectInfo(info, e);
  }, [processWordSelectInfo]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    el.addEventListener("mouseup", handleTextSelect);
    return () => el.removeEventListener("mouseup", handleTextSelect);
  }, [handleTextSelect, file]);

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current != null) {
        window.clearTimeout(highlightTimerRef.current);
      }
    };
  }, []);

  const openFile = useCallback(async (next: File | null) => {
    if (!next) return;
    if (next.type !== "application/pdf" && !next.name.toLowerCase().endsWith(".pdf")) {
      setError("请选择 PDF 文件");
      return;
    }

    setUploading(true);
    setError(null);
    setHighlight(null);
    pageProxyRef.current.clear();
    try {
      const form = new FormData();
      form.append("file", next);
      const res = await fetch("/api/pdf/recent", { method: "POST", body: form });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error ?? "上传失败");
      }

      const item = data.item as RecentItem;
      restorePageRef.current = item.pageNumber;
      skipPersistRef.current = true;
      setFile(item.url);
      setFileName(item.fileName);
      setPageNumber(item.pageNumber);
      setNumPages(0);
      setScale(clampScale(item.scale ?? 1));
      onRecentChangeRef.current?.(item);
    } catch (err) {
      setError(err instanceof Error ? err.message : "上传失败");
    } finally {
      setUploading(false);
    }
  }, []);

  const openRecentItem = useCallback(
    (item: RecentItem) => {
      setRecentMenuOpen(false);
      router.replace(`/pdf?fileName=${encodeURIComponent(item.fileName)}`);
      if (item.fileName === fileNameRef.current && file) {
        setPageNumber((p) => {
          if (p !== item.pageNumber) skipPersistRef.current = true;
          return item.pageNumber;
        });
        if (viewModeRef.current === "continuous") {
          pendingScrollPageRef.current = item.pageNumber;
        }
        setScale((s) => {
          const next = clampScale(item.scale ?? 1);
          if (s !== next) skipPersistRef.current = true;
          return next;
        });
        setError(null);
        onRecentChangeRef.current?.(item);
        return;
      }
      restorePageRef.current = item.pageNumber;
      skipPersistRef.current = true;
      setFile(item.url);
      setFileName(item.fileName);
      setPageNumber(item.pageNumber);
      setNumPages(0);
      setScale(clampScale(item.scale ?? 1));
      setHighlight(null);
      pageProxyRef.current.clear();
      setError(null);
      onRecentChangeRef.current?.(item);
    },
    [file, router],
  );

  const toggleRecentMenu = useCallback(() => {
    setRecentMenuOpen((open) => {
      const next = !open;
      if (next) {
        setRecentLoading(true);
        void fetchRecentList().then((items) => {
          setRecentItems(items);
          setRecentLoading(false);
        });
      }
      return next;
    });
  }, []);

  const closeCurrentFile = useCallback(() => {
    skipPersistRef.current = true;
    setFile(null);
    setFileName("");
    setPageNumber(1);
    setNumPages(0);
    setScale(1);
    setHighlight(null);
    pageProxyRef.current.clear();
    setError(null);
    setOutlineOpen(false);
    setPdfDoc(null);
    onRecentChangeRef.current?.(null);
    onWordMarksChangeRef.current?.();
  }, []);

  const deleteRecentItem = useCallback(
    async (item: RecentItem) => {
      const ok = window.confirm(
        `确定删除「${item.fileName}」吗？相关笔记和标记也会一并删除。`,
      );
      if (!ok) return;

      setRecentDeleting(item.fileName);
      try {
        await deleteRecentByFileName(item.fileName);
        setRecentItems((prev) => prev.filter((row) => row.fileName !== item.fileName));
        if (item.fileName === fileNameRef.current) {
          closeCurrentFile();
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : "删除失败");
        setRecentMenuOpen(false);
      } finally {
        setRecentDeleting(null);
      }
    },
    [closeCurrentFile],
  );

  const onDocumentLoadSuccess = useCallback((pdf: PDFDocumentProxy) => {
    patchPdfjsTextLayerFonts();
    setPdfDoc(pdf);
    const total = pdf.numPages;
    setNumPages(total);
    const restore = restorePageRef.current;
    restorePageRef.current = null;
    if (restore != null) {
      const next = Math.min(Math.max(1, restore), total);
      if (next !== pageNumberRef.current) {
        skipPersistRef.current = true;
        setPageNumber(next);
      }
      if (viewModeRef.current === "continuous") {
        pendingScrollPageRef.current = next;
      }
      if (pendingJumpRef.current) {
        pendingJumpRef.current = { ...pendingJumpRef.current, pageNumber: next };
      }
    }
    setError(null);
  }, []);

  const goToFindMatch = useCallback(
    (match: PdfFindMatch) => {
      const page = match.pageNumber;
      if (page !== pageNumberRef.current) {
        setPageNumber(page);
        setPageInput(String(page));
        if (viewModeRef.current === "continuous") {
          pendingScrollPageRef.current = page;
        } else {
          scrollAreaRef.current?.scrollTo({ top: 0 });
        }
      }
      showHighlight(match.rects, match.text, page, { persist: true });
    },
    [showHighlight],
  );

  const stepFindMatch = useCallback(
    (direction: 1 | -1) => {
      const matches = findMatchesRef.current;
      if (matches.length === 0) return;
      const current = findIndexRef.current;
      let next: number;
      if (current < 0) {
        if (direction > 0) {
          const start = matches.findIndex((m) => m.pageNumber >= pageNumberRef.current);
          next = start >= 0 ? start : 0;
        } else {
          next = matches.length - 1;
        }
      } else {
        next = (current + direction + matches.length) % matches.length;
      }
      setFindIndex(next);
      goToFindMatch(matches[next]!);
    },
    [goToFindMatch],
  );

  useEffect(() => {
    if (!file || paused) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.key.toLowerCase() !== "f") return;
      e.preventDefault();
      findInputRef.current?.focus();
      findInputRef.current?.select();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [file, paused]);

  useEffect(() => {
    const query = findQuery.trim();
    if (!pdfDoc || !query) {
      findGenRef.current += 1;
      setFindMatches([]);
      setFindIndex(-1);
      if (!query && findHadQueryRef.current) setHighlight(null);
      if (!query) findHadQueryRef.current = false;
      return;
    }
    findHadQueryRef.current = true;

    const gen = ++findGenRef.current;
    const ac = new AbortController();
    const fromPage = pageNumberRef.current;
    const timer = window.setTimeout(() => {
      let jumped = false;
      void findPdfTextMatches(pdfDoc, query, {
        caseSensitive: findCaseSensitive,
        signal: ac.signal,
        fromPage,
        onFirstMatch: (match) => {
          if (gen !== findGenRef.current) return;
          jumped = true;
          goToFindMatch(match);
        },
      }).then((matches) => {
        if (gen !== findGenRef.current) return;
        setFindMatches(matches);
        if (matches.length === 0) {
          setFindIndex(-1);
          setHighlight(null);
          return;
        }
        const start = matches.findIndex((m) => m.pageNumber >= fromPage);
        const index = start >= 0 ? start : 0;
        setFindIndex(index);
        if (!jumped) goToFindMatch(matches[index]!);
      });
    }, 220);

    return () => {
      ac.abort();
      window.clearTimeout(timer);
    };
  }, [findQuery, findCaseSensitive, pdfDoc, goToFindMatch]);

  const jumpToPage = useCallback(() => {
    if (!file || !numPages) return;
    const n = Number.parseInt(pageInput, 10);
    if (!Number.isFinite(n)) {
      setPageInput(String(pageNumber));
      return;
    }
    const next = Math.min(Math.max(1, n), numPages);
    setHighlight(null);
    setPageNumber(next);
    setPageInput(String(next));
    if (viewModeRef.current === "continuous") {
      pendingScrollPageRef.current = next;
    } else {
      scrollAreaRef.current?.scrollTo({ top: 0 });
    }
  }, [file, numPages, pageInput, pageNumber]);

  const goPrevPage = useCallback(() => {
    setHighlight(null);
    setPageNumber((p) => {
      const next = Math.max(1, p - 1);
      if (viewModeRef.current === "continuous") {
        pendingScrollPageRef.current = next;
      }
      return next;
    });
  }, []);

  const goNextPage = useCallback(() => {
    setHighlight(null);
    setPageNumber((p) => {
      const next = Math.min(numPages, p + 1);
      if (viewModeRef.current === "continuous") {
        pendingScrollPageRef.current = next;
      }
      return next;
    });
    if (viewModeRef.current !== "continuous") {
      scrollAreaRef.current?.scrollTo({ top: 0 });
    }
  }, [numPages]);

  // react-pdf 把 onItemClick 封进 useRef，只会拿到首次回调；必须用稳定函数 + ref 读最新页数
  const onItemClick = useCallback(({ pageNumber: target }: { pageNumber: number }) => {
    if (!Number.isFinite(target)) return;
    const total = numPagesRef.current;
    const next = total > 0 ? Math.min(Math.max(1, target), total) : Math.max(1, target);
    setHighlight(null);
    setPageNumber(next);
    if (viewModeRef.current === "continuous") {
      pendingScrollPageRef.current = next;
    } else {
      scrollAreaRef.current?.scrollTo({ top: 0 });
    }
  }, []);

  const toggleOutline = useCallback(() => {
    setOutlineOpen((open) => !open);
  }, []);

  const changeViewMode = useCallback((mode: PdfViewMode) => {
    if (mode === viewModeRef.current) return;
    setViewMode(mode);
    writePdfViewMode(mode);
    if (mode === "continuous") {
      pendingScrollPageRef.current = pageNumberRef.current;
    } else {
      scrollAreaRef.current?.scrollTo({ top: 0 });
    }
  }, []);

  const pageWidth = useMemo(() => {
    if (!containerWidth) return undefined;
    const gutter = viewMode === "continuous" ? 32 : 96;
    return Math.min(containerWidth - gutter, 900) * scale;
  }, [containerWidth, scale, viewMode]);

  const estimatedPageHeight = useMemo(() => {
    const width = pageWidth ?? Math.max(0, containerWidth - (viewMode === "continuous" ? 32 : 96));
    return Math.max(120, width * pageAspect);
  }, [pageWidth, containerWidth, viewMode, pageAspect]);

  const continuousWindow = useMemo(() => {
    if (viewMode !== "continuous" || numPages < 1) {
      return { start: pageNumber, end: pageNumber };
    }
    return {
      start: Math.max(1, pageNumber - CONTINUOUS_PAGE_BUFFER),
      end: Math.min(numPages, pageNumber + CONTINUOUS_PAGE_BUFFER),
    };
  }, [viewMode, numPages, pageNumber]);

  const fitToWidth = useCallback(() => {
    if (!containerWidth || !fileName) return;
    const gutter = viewModeRef.current === "continuous" ? 32 : 96;
    const available = containerWidth - gutter;
    if (available <= 0) return;
    const base = Math.min(available, 900);
    const next = clampScale(Math.round((available / base) * 100) / 100);
    setScale((prev) => {
      if (prev !== next) skipPersistRef.current = true;
      return next;
    });
    if (viewModeRef.current === "continuous") {
      pendingScrollPageRef.current = pageNumberRef.current;
    }
    void saveRecentProgress(fileName, pageNumber, next, numPagesRef.current).then(() => {
      onRecentChangeRef.current?.({
        fileName,
        pageNumber,
        scale: next,
        url: typeof file === "string" ? file : "",
      });
    });
  }, [containerWidth, fileName, pageNumber, file]);

  // 高亮出现且页面已是目标页时，把单词滚到视口中央（不是滚到阅读器顶部）
  useEffect(() => {
    if (paused) return;
    if (!highlight || highlight.pageNumber !== pageNumber) return;
    if (centeredHighlightRef.current === highlight) return;

    const tryCenter = () => {
      if (centerHighlight()) centeredHighlightRef.current = highlight;
    };
    const timers = [
      window.setTimeout(tryCenter, 50),
      window.setTimeout(tryCenter, 280),
      window.setTimeout(tryCenter, 650),
    ];
    return () => timers.forEach((id) => window.clearTimeout(id));
  }, [highlight, pageNumber, pageWidth, centerHighlight, paused]);

  const onPageLoadSuccess = useCallback(
    (page: PDFPageProxy & { originalWidth: number; originalHeight: number }) => {
      pageProxyRef.current.set(page.pageNumber, page);
      if (page.originalWidth <= 0) return;
      const aspect = page.originalHeight / page.originalWidth;
      setPageAspect((prev) => (Math.abs(prev - aspect) < 0.002 ? prev : aspect));
    },
    [],
  );

  const onPageRenderSuccess = useCallback(
    (renderedPage?: number) => {
      const page = renderedPage ?? pageNumberRef.current;
      const pending = pendingJumpRef.current;
      if (pending && pending.pageNumber === page) {
        pendingJumpRef.current = null;
        pendingScrollPageRef.current = null;
        showHighlight(pending.rects, pending.word, pending.pageNumber, {
          persist: true,
        });
        return;
      }
      const currentHighlight = highlightStateRef.current;
      if (
        !paused &&
        highlightRef.current &&
        currentHighlight &&
        currentHighlight.pageNumber === page &&
        centeredHighlightRef.current !== currentHighlight
      ) {
        if (centerHighlight()) centeredHighlightRef.current = currentHighlight;
      }
    },
    [centerHighlight, showHighlight, paused],
  );

  const closeSelectionMenu = useCallback(() => setSelectionMenu(null), []);

  const closeWordMarkEditor = useCallback(() => {
    setActiveWordMarkId(null);
    setWordMarkDraft("");
  }, []);

  const updatePins = useCallback((updater: (prev: PdfPin[]) => PdfPin[]) => {
    setPins(updater);
  }, []);

  const onBeforeOpenPinEditor = useCallback(() => {
    closeWordMarkEditor();
    closeSelectionMenu();
  }, [closeWordMarkEditor, closeSelectionMenu]);

  const onPinEditorError = useCallback((message: string) => {
    setError(message);
  }, []);

  const {
    activePin,
    activePinItem,
    pinDraft,
    setPinDraft,
    pinSaving,
    pinEditorRef,
    closePinEditor,
    openPinEditor,
    openPinMarkdownEditor,
    savePinContent,
    deletePin,
    retargetActivePin,
  } = usePinEditor({
    pins,
    updatePins,
    onError: onPinEditorError,
    onBeforeOpen: onBeforeOpenPinEditor,
    onBeforeOpenMarkdown: closeMarkerMenu,
  });
  closePinEditorRef.current = closePinEditor;

  const clearHoverPinTimer = useCallback(() => {
    if (hoverPinTimerRef.current != null) {
      window.clearTimeout(hoverPinTimerRef.current);
      hoverPinTimerRef.current = null;
    }
  }, []);

  const onPinHoverStart = useCallback(
    (kind: PinKind, pin: PdfPin) => {
      if (!pin.content.trim()) {
        clearHoverPinTimer();
        setHoveredPin(null);
        return;
      }
      clearHoverPinTimer();
      const current = hoveredPinRef.current;
      if (current?.kind === kind && current.id === pin.id) return;
      hoverPinTimerRef.current = window.setTimeout(() => {
        setHoveredPin({ kind, id: pin.id });
      }, 160);
    },
    [clearHoverPinTimer],
  );

  const onPinHoverEnd = useCallback(() => {
    clearHoverPinTimer();
    hoverPinTimerRef.current = window.setTimeout(() => {
      setHoveredPin(null);
    }, 200);
  }, [clearHoverPinTimer]);

  useEffect(() => () => clearHoverPinTimer(), [clearHoverPinTimer]);

  const loadPins = useCallback(async (name: string) => {
    if (!name) {
      setPins([]);
      return;
    }
    try {
      const res = await fetch(`${PINS_API}?fileName=${encodeURIComponent(name)}`);
      const data = await res.json();
      if (res.ok && data.ok) {
        setPins(data.items as PdfPin[]);
      }
    } catch {
      // 加载失败时保留现有列表
    }
  }, []);

  const loadAnnotations = useCallback(async (name: string) => {
    if (!name) {
      setAnnotations([]);
      return;
    }
    try {
      const res = await fetch(`/api/pdf/annotations?fileName=${encodeURIComponent(name)}`);
      const data = await res.json();
      if (res.ok && data.ok) {
        setAnnotations(data.items as PdfAnnotation[]);
      }
    } catch {
      // 加载失败时保留现有列表
    }
  }, []);

  const loadWordMarks = useCallback(async (name: string) => {
    if (!name) {
      setWordMarks([]);
      return;
    }
    try {
      const res = await fetch("/api/pdf/words/query", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fileName: name }),
      });
      const data = await res.json();
      if (res.ok && data.ok) {
        setWordMarks(data.items as PdfWordMark[]);
      }
    } catch {
      // 加载失败时保留现有列表
    }
  }, []);

  useEffect(() => {
    void loadPins(fileName);
    void loadAnnotations(fileName);
    void loadWordMarks(fileName);
    closePinEditor();
    closeWordMarkEditor();
    closeSelectionMenu();
    setOutlineOpen(false);
    setDrawTool(null);
    setDraftArrow(null);
    setSelectedAnnotationId(null);
    arrowStrokeRef.current = null;
  }, [
    fileName,
    loadPins,
    loadAnnotations,
    loadWordMarks,
    closePinEditor,
    closeWordMarkEditor,
    closeSelectionMenu,
  ]);

  const pausedRef = useRef(paused);
  // 从活动等页返回时阅读器仍挂载：重新读 recent（活动页会先写入目标页），再跳页
  useEffect(() => {
    const wasPaused = pausedRef.current;
    pausedRef.current = paused;
    if (!wasPaused || paused) {
      if (!paused) skipResumeReloadRef.current = false;
      return;
    }
    if (skipResumeReloadRef.current) {
      skipResumeReloadRef.current = false;
      return;
    }

    let cancelled = false;

    (async () => {
      try {
        const wanted =
          new URLSearchParams(window.location.search).get("fileName")?.trim() ||
          fileNameRef.current;
        if (!wanted) return;

        const item = await fetchRecentByFileName(wanted);
        if (cancelled) return;
        if (!item) {
          if (fileNameRef.current) {
            void loadPins(fileNameRef.current);
            void loadWordMarks(fileNameRef.current);
            onWordMarksChangeRef.current?.();
          }
          return;
        }

        const targetPage =
          Number.isFinite(item.pageNumber) && item.pageNumber >= 1
            ? Math.floor(item.pageNumber)
            : 1;

        skipPersistRef.current = true;

        if (item.fileName !== fileNameRef.current) {
          restorePageRef.current = targetPage;
          setFile(item.url);
          setFileName(item.fileName);
          setPageNumber(targetPage);
          setNumPages(0);
          setScale(clampScale(item.scale ?? 1));
          setError(null);
        } else if (targetPage !== pageNumberRef.current) {
          setPageNumber(targetPage);
          if (viewModeRef.current === "continuous") {
            pendingScrollPageRef.current = targetPage;
          } else {
            scrollAreaRef.current?.scrollTo({ top: 0 });
          }
          setError(null);
        }

        onRecentChangeRef.current?.({
          ...item,
          pageNumber: targetPage,
        });
        void loadPins(item.fileName);
        void loadWordMarks(item.fileName);
        onWordMarksChangeRef.current?.();
      } catch {
        if (fileNameRef.current) {
          void loadPins(fileNameRef.current);
          void loadWordMarks(fileNameRef.current);
          onWordMarksChangeRef.current?.();
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [paused, loadPins, loadWordMarks]);

  const getPageHit = useCallback(
    (
      clientX: number,
      clientY: number,
      target?: EventTarget | null,
    ): { pageEl: HTMLElement; pageNumber: number; box: DOMRect } | null => {
      const hinted = pageFrameFromTarget(target ?? null);
      let frame: Element | null = hinted;
      if (!frame) {
        const root = containerRef.current;
        if (!root) return null;
        for (const node of root.querySelectorAll("[data-pdf-page-frame]")) {
          const pageEl = pageElFromFrame(node);
          if (!pageEl) continue;
          const box = pageEl.getBoundingClientRect();
          if (
            clientX >= box.left &&
            clientX <= box.right &&
            clientY >= box.top &&
            clientY <= box.bottom
          ) {
            frame = node;
            break;
          }
        }
      }
      const pageEl = pageElFromFrame(frame);
      const page = pageNumberFromFrame(frame);
      if (!pageEl || page == null) return null;
      const box = pageEl.getBoundingClientRect();
      if (box.width <= 0 || box.height <= 0) return null;
      return { pageEl, pageNumber: page, box };
    },
    [],
  );

  const handleDoubleClickSelect = useCallback(
    (e: globalThis.MouseEvent) => {
      if (e.button !== 0) return;
      const pageHit = getPageHit(e.clientX, e.clientY, e.target);
      if (!pageHit) return;

      const page = pageProxyRef.current.get(pageHit.pageNumber);
      if (!page) return;

      const clickX = (e.clientX - pageHit.box.left) / pageHit.box.width;
      const clickY = (e.clientY - pageHit.box.top) / pageHit.box.height;
      void (async () => {
        const wordHit = await findWordAtPagePoint({ page, clickX, clickY });
        if (!wordHit) return;
        const info = createWordSelectInfo({
          word: wordHit.word,
          rects: wordHit.rects,
          pageNumber: pageHit.pageNumber,
          fileName: fileNameRef.current,
          contextBefore: wordHit.contextBefore,
          contextAfter: wordHit.contextAfter,
          pageBox: { width: pageHit.box.width, height: pageHit.box.height },
        });
        if (!info) return;
        processWordSelectInfo(info, e);
      })();
    },
    [getPageHit, processWordSelectInfo],
  );

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    el.addEventListener("dblclick", handleDoubleClickSelect);
    return () => el.removeEventListener("dblclick", handleDoubleClickSelect);
  }, [handleDoubleClickSelect, file]);

  const getPageNormPoint = useCallback(
    (clientX: number, clientY: number, target?: EventTarget | null): (NormPoint & { pageNumber: number }) | null => {
      const hit = getPageHit(clientX, clientY, target);
      if (!hit) return null;
      return {
        x: round4(clamp01((clientX - hit.box.left) / hit.box.width)),
        y: round4(clamp01((clientY - hit.box.top) / hit.box.height)),
        pageNumber: hit.pageNumber,
      };
    },
    [getPageHit],
  );

  const getPageNormRect = useCallback(
    (clientX: number, clientY: number, target?: EventTarget | null): (PdfHighlightRect & { pageNumber: number }) | null => {
      const hit = getPageHit(clientX, clientY, target);
      if (!hit) return null;

      const width = QUESTION_MARKER_PX / hit.box.width;
      const height = QUESTION_MARKER_PX / hit.box.height;
      const left = (clientX - hit.box.left) / hit.box.width - width / 2;
      const top = (clientY - hit.box.top) / hit.box.height - height / 2;

      return {
        left: round4(Math.min(Math.max(0, left), Math.max(0, 1 - width))),
        top: round4(Math.min(Math.max(0, top), Math.max(0, 1 - height))),
        width: round4(width),
        height: round4(height),
        pageNumber: hit.pageNumber,
      };
    },
    [getPageHit],
  );

  const startArrowTool = useCallback(() => {
    closeContextMenu();
    closePinEditor();
    closeWordMarkEditor();
    closeMarkerMenu();
    closeSelectionMenu();
    setSelectedAnnotationId(null);
    setDraftArrow(null);
    arrowStrokeRef.current = null;
    setDrawTool("arrow");
  }, [closeContextMenu, closePinEditor, closeWordMarkEditor, closeMarkerMenu, closeSelectionMenu]);

  const selectAnnotateTool = useCallback(
    (tool: AnnotateToolId) => {
      rememberAnnotateTool(tool);
      if (tool === "arrow") {
        startArrowTool();
        return;
      }
      // 圆形 / 矩形绘制后续接入
      closeContextMenu();
    },
    [rememberAnnotateTool, startArrowTool, closeContextMenu],
  );

  const cancelDrawTool = useCallback(() => {
    setDrawTool(null);
    setDraftArrow(null);
    arrowStrokeRef.current = null;
  }, []);

  const saveArrowAnnotation = useCallback(
    async (stroke: { pageNumber: number; x1: number; y1: number; x2: number; y2: number }) => {
      if (!fileName) return;
      try {
        const res = await fetch("/api/pdf/annotations", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            fileName,
            pageNumber: stroke.pageNumber,
            type: "arrow",
            x1: stroke.x1,
            y1: stroke.y1,
            x2: stroke.x2,
            y2: stroke.y2,
            color: ARROW_COLOR,
            strokeWidth: ARROW_STROKE_WIDTH,
          }),
        });
        const data = await res.json();
        if (!res.ok || !data.ok) {
          throw new Error(data.error ?? "保存箭头失败");
        }
        const item = data.item as PdfAnnotation;
        setAnnotations((prev) => [item, ...prev.filter((a) => a.id !== item.id)]);
      } catch (err) {
        setError(err instanceof Error ? err.message : "保存箭头失败");
      }
    },
    [fileName],
  );

  const onArrowPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (e.button !== 0 || drawTool !== "arrow") return;
      const point = getPageNormPoint(e.clientX, e.clientY, e.currentTarget);
      if (!point) return;
      e.preventDefault();
      e.stopPropagation();
      arrowStrokeRef.current = {
        x1: point.x,
        y1: point.y,
        pointerId: e.pointerId,
        pageNumber: point.pageNumber,
      };
      setDraftArrow({
        pageNumber: point.pageNumber,
        x1: point.x,
        y1: point.y,
        x2: point.x,
        y2: point.y,
      });
      e.currentTarget.setPointerCapture(e.pointerId);
    },
    [drawTool, getPageNormPoint],
  );

  const onArrowPointerMove = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      const stroke = arrowStrokeRef.current;
      if (!stroke || stroke.pointerId !== e.pointerId) return;
      const point = getPageNormPoint(e.clientX, e.clientY, e.currentTarget);
      if (!point) return;
      setDraftArrow({
        pageNumber: stroke.pageNumber,
        x1: stroke.x1,
        y1: stroke.y1,
        x2: point.x,
        y2: point.y,
      });
    },
    [getPageNormPoint],
  );

  const onArrowPointerUp = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      const stroke = arrowStrokeRef.current;
      if (!stroke || stroke.pointerId !== e.pointerId) return;

      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }

      const point = getPageNormPoint(e.clientX, e.clientY, e.currentTarget) ?? {
        x: draftArrow?.x2 ?? stroke.x1,
        y: draftArrow?.y2 ?? stroke.y1,
        pageNumber: stroke.pageNumber,
      };
      arrowStrokeRef.current = null;
      setDraftArrow(null);

      const hit = getPageHit(e.clientX, e.clientY, e.currentTarget);
      const box = hit?.box;
      const dxPx = box ? Math.abs(point.x - stroke.x1) * box.width : 0;
      const dyPx = box ? Math.abs(point.y - stroke.y1) * box.height : 0;
      if (Math.hypot(dxPx, dyPx) < MIN_ARROW_DRAG_PX) return;

      void saveArrowAnnotation({
        pageNumber: stroke.pageNumber,
        x1: stroke.x1,
        y1: stroke.y1,
        x2: point.x,
        y2: point.y,
      });
    },
    [getPageNormPoint, getPageHit, draftArrow, saveArrowAnnotation],
  );
  const onPdfContextMenu = useCallback(
    (e: MouseEvent) => {
      if (!file || booting) return;
      const rect = getPageNormRect(e.clientX, e.clientY, e.target);
      if (!rect) return;
      const { pageNumber: targetPage, left, top, width, height } = rect;
      closeSelectionMenu();
      openPageContextMenu(e, {
        pageNumber: targetPage,
        rect: { left, top, width, height },
      });
    },
    [file, booting, getPageNormRect, closeSelectionMenu, openPageContextMenu],
  );

  const openMarkerMenu = useCallback(
    (
      e: MouseEvent,
      target:
        | { kind: PinKind; pin: PdfPin }
        | { kind: "arrow"; annotation: PdfAnnotation },
    ) => {
      closeSelectionMenu();
      closePinEditor();
      closeWordMarkEditor();
      showMarkerMenu(e, target);
    },
    [closeSelectionMenu, closePinEditor, closeWordMarkEditor, showMarkerMenu],
  );

  const deleteAnnotation = useCallback(async (a: PdfAnnotation) => {
    closeMarkerMenu();
    try {
      const res = await fetch(`/api/pdf/annotations?id=${a.id}`, { method: "DELETE" });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error ?? "删除失败");
      }
      setAnnotations((prev) => prev.filter((row) => row.id !== a.id));
      setSelectedAnnotationId((id) => (id === a.id ? null : id));
    } catch (err) {
      setError(err instanceof Error ? err.message : "删除失败");
    }
  }, [closeMarkerMenu]);

  const handleAddPin = useCallback(
    async (kind: PinKind) => {
      if (!contextMenu || !fileName) {
        closeContextMenu();
        return;
      }
      const { pageNumber: targetPage, rect } = contextMenu;
      closeContextMenu();
      closeWordMarkEditor();
      closeSelectionMenu();
      const label = pinKindLabel(kind);
      try {
        const res = await fetch(PINS_API, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            fileName,
            type: kind,
            pageNumber: targetPage,
            rect,
            content: kind === "bookmark" ? `第 ${targetPage} 页` : "",
          }),
        });
        const data = await res.json();
        if (!res.ok || !data.ok) {
          throw new Error(data.error ?? `创建${label}失败`);
        }
        const item = data.item as PdfPin;
        updatePins((prev) => [item, ...prev.filter((p) => p.id !== item.id)]);
        if (kind !== "bookmark") {
          openPinEditor(kind, item);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : `创建${label}失败`);
      }
    },
    [contextMenu, fileName, closeContextMenu, closeWordMarkEditor, closeSelectionMenu, updatePins, openPinEditor],
  );

  const selectTodoKind = useCallback(
    (kind: TodoKind) => {
      rememberTodoKind(kind);
      void handleAddPin(kind);
    },
    [rememberTodoKind, handleAddPin],
  );

  const openWordMarkEditor = useCallback(
    (mark: PdfWordMark) => {
      closePinEditor();
      closeSelectionMenu();
      closeContextMenu();
      closeMarkerMenu();
      setActiveWordMarkId(mark.id);
      setWordMarkDraft(mark.note ?? "");
    },
    [closePinEditor, closeSelectionMenu, closeContextMenu, closeMarkerMenu],
  );

  const handleCreateWordNote = useCallback(async () => {
    if (!selectionMenu) {
      closeSelectionMenu();
      return;
    }
    const { info } = selectionMenu;
    closeSelectionMenu();
    try {
      const res = await fetch("/api/pdf/words", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          fileName: info.fileName,
          word: info.word,
          type: info.type,
          pageNumber: info.pageNumber,
          rect: info.rect,
          contextBefore: info.contextBefore,
          contextAfter: info.contextAfter,
          locator: info.locator,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error ?? "创建笔记失败");
      }
      const item = data.item as PdfWordMark;
      setWordMarks((prev) => [item, ...prev.filter((m) => m.id !== item.id)]);
      openWordMarkEditor(item);
      onWordMarksChangeRef.current?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "创建笔记失败");
    }
  }, [selectionMenu, closeSelectionMenu, openWordMarkEditor]);

  const handleCreateWordMark = useCallback(async () => {
    if (!selectionMenu) {
      closeSelectionMenu();
      return;
    }
    const { info } = selectionMenu;
    closeSelectionMenu();
    window.getSelection()?.removeAllRanges();
    const selectedText = (info.raw || info.word).trim();
    try {
      const res = await fetch("/api/pdf/words", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          fileName: info.fileName,
          word: info.word,
          type: info.type,
          pageNumber: info.pageNumber,
          rect: info.rect,
          contextBefore: info.contextBefore,
          contextAfter: info.contextAfter,
          locator: info.locator,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error ?? "创建标注失败");
      }
      let item = data.item as PdfWordMark;
      const existingNote = item.note.trim();
      if (selectedText && (!existingNote || existingNote === "?")) {
        const patchRes = await fetch("/api/pdf/words", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: item.id, note: selectedText }),
        });
        const patchData = await patchRes.json();
        if (!patchRes.ok || !patchData.ok) {
          throw new Error(patchData.error ?? "创建标注失败");
        }
        item = patchData.item as PdfWordMark;
      }
      setWordMarks((prev) => [item, ...prev.filter((m) => m.id !== item.id)]);
      onWordMarksChangeRef.current?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "创建标注失败");
    }
  }, [selectionMenu, closeSelectionMenu]);

  const saveWordMarkNote = useCallback(async () => {
    if (activeWordMarkId == null) return;
    setWordMarkSaving(true);
    try {
      const res = await fetch("/api/pdf/words", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: activeWordMarkId,
          note: wordMarkDraft,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error ?? "保存失败");
      }
      const item = data.item as PdfWordMark;
      setWordMarks((prev) => prev.map((m) => (m.id === item.id ? item : m)));
      closeWordMarkEditor();
      onWordMarksChangeRef.current?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存失败");
    } finally {
      setWordMarkSaving(false);
    }
  }, [activeWordMarkId, wordMarkDraft, closeWordMarkEditor]);

  const deleteWordMark = useCallback(
    async (mark: PdfWordMark) => {
      const preview = mark.note.trim()
        ? `\n「${mark.note.trim().slice(0, 40)}」`
        : mark.word
          ? `\n「${mark.word.slice(0, 40)}」`
          : "";
      const ok = window.confirm(`确定删除这条选区笔记吗？${preview}`);
      if (!ok) return;

      closeWordMarkEditor();
      try {
        const res = await fetch(`/api/pdf/words?id=${mark.id}`, { method: "DELETE" });
        const data = await res.json();
        if (!res.ok || !data.ok) {
          throw new Error(data.error ?? "删除失败");
        }
        setWordMarks((prev) => prev.filter((row) => row.id !== mark.id));
        onWordMarksChangeRef.current?.();
      } catch (err) {
        setError(err instanceof Error ? err.message : "删除失败");
      }
    },
    [closeWordMarkEditor],
  );

  const persistPinRect = useCallback(
    async (kind: PinKind, pin: PdfPin) => {
      try {
        const res = await fetch(PINS_API, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            id: pin.id,
            type: kind,
            rect: {
              left: pin.rectLeft,
              top: pin.rectTop,
              width: pin.rectWidth,
              height: pin.rectHeight,
            },
            pageNumber: pin.pageNumber,
          }),
        });
        const data = await res.json();
        if (!res.ok || !data.ok) {
          throw new Error(data.error ?? "更新位置失败");
        }
        const item = data.item as PdfPin;
        updatePins((prev) => prev.map((row) => (row.id === item.id ? item : row)));
      } catch (err) {
        setError(err instanceof Error ? err.message : "更新位置失败");
        if (fileName) void loadPins(fileName);
      }
    },
    [fileName, loadPins, updatePins],
  );

  const changePinType = useCallback(
    async (pin: PdfPin, nextType: PinKind) => {
      if (pin.type === nextType) {
        closeMarkerMenu();
        return;
      }
      closeMarkerMenu();
      try {
        const res = await fetch(PINS_API, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: pin.id, type: nextType }),
        });
        const data = await res.json();
        if (!res.ok || !data.ok) {
          throw new Error(data.error ?? "修改类型失败");
        }
        const item = data.item as PdfPin;
        updatePins((prev) => prev.map((row) => (row.id === item.id ? item : row)));
        retargetActivePin(item.id, nextType);
        if (isTodoKind(nextType)) rememberTodoKind(nextType);
        setHoveredPin((prev) =>
          prev?.id === item.id ? { kind: nextType, id: item.id } : prev,
        );
      } catch (err) {
        setError(err instanceof Error ? err.message : "修改类型失败");
        if (fileName) void loadPins(fileName);
      }
    },
    [closeMarkerMenu, updatePins, fileName, loadPins, retargetActivePin, rememberTodoKind],
  );

  const onPinPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLButtonElement>, kind: PinKind, pin: PdfPin) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      closeContextMenu();
      closeMarkerMenu();
      closeSelectionMenu();
      closePinEditor();
      closeWordMarkEditor();
      clearHoverPinTimer();
      pinDragRef.current = {
        kind,
        id: pin.id,
        startClientX: e.clientX,
        startClientY: e.clientY,
        originLeft: pin.rectLeft,
        originTop: pin.rectTop,
        width: pin.rectWidth,
        height: pin.rectHeight,
        currentLeft: pin.rectLeft,
        currentTop: pin.rectTop,
        moved: false,
      };
      setDraggingPin({ kind, id: pin.id });
      e.currentTarget.setPointerCapture(e.pointerId);
    },
    [closeContextMenu, closeMarkerMenu, closeSelectionMenu, closePinEditor, closeWordMarkEditor, clearHoverPinTimer],
  );

  const onPinPointerMove = useCallback(
    (e: ReactPointerEvent<HTMLButtonElement>, kind: PinKind) => {
      const drag = pinDragRef.current;
      if (!drag || drag.kind !== kind || drag.id !== Number(e.currentTarget.dataset.pinId)) return;

      const pageEl = pageElFromFrame(pageFrameFromTarget(e.currentTarget));
      if (!pageEl) return;
      const box = pageEl.getBoundingClientRect();
      if (box.width <= 0 || box.height <= 0) return;

      const dx = (e.clientX - drag.startClientX) / box.width;
      const dy = (e.clientY - drag.startClientY) / box.height;
      if (Math.abs(e.clientX - drag.startClientX) > 3 || Math.abs(e.clientY - drag.startClientY) > 3) {
        drag.moved = true;
      }

      const left = round4(Math.min(Math.max(0, drag.originLeft + dx), Math.max(0, 1 - drag.width)));
      const top = round4(Math.min(Math.max(0, drag.originTop + dy), Math.max(0, 1 - drag.height)));
      drag.currentLeft = left;
      drag.currentTop = top;

      updatePins((prev) =>
        prev.map((row) =>
          row.id === drag.id ? { ...row, rectLeft: left, rectTop: top } : row,
        ),
      );
    },
    [updatePins],
  );

  const onPinPointerUp = useCallback(
    (e: ReactPointerEvent<HTMLButtonElement>, kind: PinKind, pin: PdfPin, openOnClick = true) => {
      const drag = pinDragRef.current;
      if (!drag || drag.kind !== kind || drag.id !== pin.id) return;

      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }

      const moved = drag.moved;
      const next: PdfPin = {
        ...pin,
        rectLeft: drag.currentLeft,
        rectTop: drag.currentTop,
      };
      pinDragRef.current = null;
      setDraggingPin(null);

      if (moved) {
        lastPinClickRef.current = null;
        updatePins((prev) =>
          prev.map((row) =>
            row.id === next.id ? { ...row, rectLeft: next.rectLeft, rectTop: next.rectTop } : row,
          ),
        );
        void persistPinRect(kind, next);
        return;
      }

      if (e.type !== "pointerup") return;

      const now = performance.now();
      const key = `${kind}:${pin.id}`;
      const last = lastPinClickRef.current;
      const isDouble = Boolean(last && last.key === key && now - last.time < PIN_DOUBLE_CLICK_MS);
      lastPinClickRef.current = { key, time: now };

      if (isDouble) {
        lastPinClickRef.current = null;
        openPinMarkdownEditor(kind, pin);
        return;
      }

      if (openOnClick) openPinEditor(kind, pin);
    },
    [openPinEditor, openPinMarkdownEditor, persistPinRect, updatePins],
  );
  useEffect(() => {
    if (!selectionMenu) return;

    const onPointerDown = (e: PointerEvent) => {
      if (selectionMenuRef.current?.contains(e.target as Node)) return;
      closeSelectionMenu();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeSelectionMenu();
    };
    const onScroll = () => closeSelectionMenu();

    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [selectionMenu, closeSelectionMenu]);

  useEffect(() => {
    if (!recentMenuOpen) return;

    const onPointerDown = (e: PointerEvent) => {
      if (recentMenuRef.current?.contains(e.target as Node)) return;
      setRecentMenuOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setRecentMenuOpen(false);
    };

    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [recentMenuOpen]);

  useEffect(() => {
    if (activeWordMarkId == null) return;

    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (wordMarkEditorRef.current?.contains(target)) return;
      if ((target as Element).closest?.("[data-word-mark]")) return;
      closeWordMarkEditor();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeWordMarkEditor();
    };

    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [activeWordMarkId, closeWordMarkEditor]);

  useEffect(() => {
    if (viewMode === "continuous") return;
    closeContextMenu();
    closeMarkerMenu();
    closeSelectionMenu();
    closePinEditor();
    closeWordMarkEditor();
    setDraftArrow(null);
    setSelectedAnnotationId(null);
    arrowStrokeRef.current = null;
  }, [
    pageNumber,
    viewMode,
    closeContextMenu,
    closeMarkerMenu,
    closeSelectionMenu,
    closePinEditor,
    closeWordMarkEditor,
  ]);

  useEffect(() => {
    if (viewMode !== "continuous") return;
    const root = scrollAreaRef.current;
    if (!root) return;

    let frame = 0;
    const onScroll = () => {
      if (frame) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        if (skipScrollSyncRef.current) return;
        const mid = root.scrollTop + root.clientHeight / 2;
        let best = pageNumberRef.current;
        let bestDist = Infinity;
        root.querySelectorAll("[data-pdf-page-slot]").forEach((node) => {
          const el = node as HTMLElement;
          const n = Number(el.dataset.pdfPageSlot);
          if (!Number.isFinite(n)) return;
          const center = el.offsetTop + el.offsetHeight / 2;
          const dist = Math.abs(center - mid);
          if (dist < bestDist) {
            bestDist = dist;
            best = n;
          }
        });
        if (best !== pageNumberRef.current) setPageNumber(best);
      });
    };

    root.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      root.removeEventListener("scroll", onScroll);
      if (frame) window.cancelAnimationFrame(frame);
    };
  }, [viewMode, file, numPages]);

  useEffect(() => {
    if (viewMode !== "continuous") return;
    const target = pendingScrollPageRef.current;
    if (target == null) return;
    const el = scrollAreaRef.current?.querySelector(
      `[data-pdf-page-slot="${target}"]`,
    ) as HTMLElement | null;
    if (!el) return;
    skipScrollSyncRef.current = true;
    el.scrollIntoView({ block: "start" });
    pendingScrollPageRef.current = null;
    const timer = window.setTimeout(() => {
      skipScrollSyncRef.current = false;
    }, 120);
    return () => window.clearTimeout(timer);
  }, [viewMode, pageNumber, numPages, pageWidth, continuousWindow.start, continuousWindow.end]);

  useEffect(() => {
    if (!drawTool) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") cancelDrawTool();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [drawTool, cancelDrawTool]);

  useEffect(() => {
    if (selectedAnnotationId == null || drawTool) return;

    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Element | null;
      if (!target) return;
      if (markerMenuRef.current?.contains(target)) return;
      if (target.closest?.("[data-arrow-hit]")) return;
      setSelectedAnnotationId(null);
    };

    window.addEventListener("pointerdown", onPointerDown);
    return () => window.removeEventListener("pointerdown", onPointerDown);
  }, [selectedAnnotationId, drawTool]);

  useEffect(() => {
    if (selectedAnnotationId == null || drawTool) return;

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setSelectedAnnotationId(null);
        return;
      }
      if (e.key !== "Delete" && e.key !== "Backspace") return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) {
        return;
      }
      e.preventDefault();
      const annotation = annotations.find((a) => a.id === selectedAnnotationId);
      if (annotation) void deleteAnnotation(annotation);
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selectedAnnotationId, drawTool, annotations, deleteAnnotation]);

  // 鼠标位于 PDF 阅读面板内时，按空格向下翻半页（Shift + 空格向上翻半页）
  useEffect(() => {
    const updatePointerPos = (e: PointerEvent) => {
      lastPointerPosRef.current = { x: e.clientX, y: e.clientY };
    };
    const clearPointerPos = () => {
      lastPointerPosRef.current = null;
    };

    window.addEventListener("pointermove", updatePointerPos, { passive: true });
    window.addEventListener("pointerdown", updatePointerPos, { passive: true });
    document.addEventListener("mouseleave", clearPointerPos);
    return () => {
      window.removeEventListener("pointermove", updatePointerPos);
      window.removeEventListener("pointerdown", updatePointerPos);
      document.removeEventListener("mouseleave", clearPointerPos);
    };
  }, []);

  useEffect(() => {
    if (!file || booting || paused) return;

    const isPointerInsidePane = (pane: HTMLElement) => {
      if (pane.matches(":hover")) return true;
      const pos = lastPointerPosRef.current;
      if (!pos) return false;
      const hit = document.elementFromPoint(pos.x, pos.y);
      return Boolean(hit && pane.contains(hit));
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code !== "Space" && e.key !== " ") return;
      if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;

      const pane = viewerPaneRef.current;
      const scrollArea = scrollAreaRef.current;
      if (!pane || !scrollArea || !isPointerInsidePane(pane)) return;
      if (isEditableElement(e.target) || isEditableElement(document.activeElement)) return;

      e.preventDefault();
      if (document.activeElement instanceof HTMLButtonElement) {
        document.activeElement.blur();
      }

      const direction = e.shiftKey ? -1 : 1;
      const step = Math.max(1, Math.round(scrollArea.clientHeight * 0.8));
      const behavior: ScrollBehavior = e.repeat ? "auto" : "smooth";

      if (viewModeRef.current === "continuous") {
        scrollArea.scrollBy({ top: direction * step, behavior });
        return;
      }

      if (direction > 0) {
        const atBottom =
          scrollArea.scrollTop + scrollArea.clientHeight >= scrollArea.scrollHeight - 2;
        if (atBottom) {
          if (pageNumberRef.current < numPagesRef.current) goNextPage();
        } else {
          scrollArea.scrollBy({ top: step, behavior });
        }
      } else {
        const atTop = scrollArea.scrollTop <= 2;
        if (atTop) {
          if (pageNumberRef.current > 1) goPrevPage();
        } else {
          scrollArea.scrollBy({ top: -step, behavior });
        }
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [file, booting, paused, goNextPage, goPrevPage]);

  // 单页模式：↑↓ 按视口高度 10% 滚动；滚到顶/底不换页
  useEffect(() => {
    if (!file || booting || paused) return;

    const isPointerInsidePane = (pane: HTMLElement) => {
      if (pane.matches(":hover")) return true;
      const pos = lastPointerPosRef.current;
      if (!pos) return false;
      const hit = document.elementFromPoint(pos.x, pos.y);
      return Boolean(hit && pane.contains(hit));
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
      if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || e.isComposing) return;
      if (viewModeRef.current !== "paged") return;

      const pane = viewerPaneRef.current;
      const scrollArea = scrollAreaRef.current;
      if (!pane || !scrollArea || !isPointerInsidePane(pane)) return;
      if (isEditableElement(e.target) || isEditableElement(document.activeElement)) return;

      e.preventDefault();
      if (document.activeElement instanceof HTMLButtonElement) {
        document.activeElement.blur();
      }

      const direction = e.key === "ArrowDown" ? 1 : -1;
      const step = Math.max(1, Math.round(scrollArea.clientHeight * 0.5));
      const behavior: ScrollBehavior = e.repeat ? "auto" : "smooth";
      scrollArea.scrollBy({ top: direction * step, behavior });
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [file, booting, paused]);

  const hoveredPinItem = useMemo(() => {
    if (!hoveredPin || draggingPin || activePin || markerMenu) return null;
    const pin = pins.find((p) => p.id === hoveredPin.id && p.type === hoveredPin.kind);
    if (!pin || !pin.content.trim()) return null;
    return pin;
  }, [hoveredPin, draggingPin, activePin, markerMenu, pins]);

  const activeWordMarkItem = useMemo(() => {
    if (activeWordMarkId == null) return null;
    return wordMarks.find((m) => m.id === activeWordMarkId) ?? null;
  }, [activeWordMarkId, wordMarks]);

  const wordMarkEditorDirty =
    activeWordMarkItem != null && wordMarkDraft !== (activeWordMarkItem.note ?? "");
  const wordMarkEditorFlipLeft =
    activeWordMarkItem != null &&
    activeWordMarkItem.rectLeft + activeWordMarkItem.rectWidth > 0.68;

  return (
    <div ref={rootRef} className={fillHeight ? "flex h-full min-h-0 flex-col gap-3" : "space-y-4"}>
      <div className="flex shrink-0 flex-wrap items-center gap-2 border border-[#e7e2d9] bg-[#faf8f4] px-3 py-2">
        <div ref={recentMenuRef} className="relative">
          <button
            type="button"
            onClick={toggleRecentMenu}
            disabled={uploading || booting}
            aria-haspopup="menu"
            aria-expanded={recentMenuOpen}
            className="border border-[#d6d3d1] bg-white px-3 py-1.5 text-sm font-medium hover:bg-[#f0ebe3] disabled:opacity-50"
          >
            最近打开
          </button>
          {recentMenuOpen ? (
            <div
              role="menu"
              className="absolute top-full left-0 z-50 mt-1 max-h-72 w-72 overflow-auto border border-[#d6d3d1] bg-[#faf8f4] py-1 shadow-md"
            >
              {recentLoading ? (
                <p className="px-3 py-2 text-sm text-[#78716c]">加载中…</p>
              ) : recentItems.length === 0 ? (
                <p className="px-3 py-2 text-sm text-[#78716c]">暂无最近打开的文件</p>
              ) : (
                recentItems.map((item) => {
                  const active = item.fileName === fileName;
                  const time = formatRecentTime(item.updatedAt);
                  const deleting = recentDeleting === item.fileName;
                  return (
                    <div
                      key={item.fileName}
                      role="menuitem"
                      className={`flex items-stretch hover:bg-[#f0ebe3] ${
                        active ? "bg-[#efebe4]" : ""
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => openRecentItem(item)}
                        disabled={Boolean(recentDeleting)}
                        className="flex min-w-0 flex-1 flex-col gap-0.5 px-3 py-2 text-left disabled:opacity-50"
                      >
                        <span className="truncate text-sm font-medium text-[#1c1917]">
                          {item.fileName}
                        </span>
                        <span className="text-xs text-[#a8a29e]">
                          第 {item.pageNumber} 页
                          {time ? ` · ${time}` : ""}
                        </span>
                      </button>
                      <button
                        type="button"
                        title="删除"
                        aria-label={`删除 ${item.fileName}`}
                        disabled={Boolean(recentDeleting)}
                        onPointerDown={(e) => e.stopPropagation()}
                        onClick={() => void deleteRecentItem(item)}
                        className="shrink-0 px-2.5 text-sm text-[#a8a29e] hover:text-[#1c1917] disabled:opacity-50"
                      >
                        {deleting ? "…" : "×"}
                      </button>
                    </div>
                  );
                })
              )}
            </div>
          ) : null}
        </div>
        <button
          type="button"
          onClick={() => inputRef.current?.click()}
          disabled={uploading}
          className="border border-[#d6d3d1] bg-white px-3 py-1.5 text-sm font-medium hover:bg-[#f0ebe3] disabled:opacity-50"
        >
          {uploading ? "上传中…" : "打开 PDF"}
        </button>
        <input
          ref={inputRef}
          type="file"
          accept="application/pdf,.pdf"
          className="hidden"
          onChange={(e) => {
            void openFile(e.target.files?.[0] ?? null);
            e.target.value = "";
          }}
        />

        <span className="min-w-0 flex-1 truncate text-sm text-[#78716c]">
          {fileName || (booting ? "恢复最近阅读…" : "未选择文件")}
        </span>

        <div className="flex items-center gap-1">
          <label className="flex items-center gap-1 text-sm text-[#57534e]">
            <span>查找:</span>
            <input
              ref={findInputRef}
              type="text"
              value={findQuery}
              disabled={!file}
              onChange={(e) => setFindQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  stepFindMatch(e.shiftKey ? -1 : 1);
                }
              }}
              className="w-28 border border-[#d6d3d1] bg-white px-1.5 py-1 text-sm disabled:opacity-40"
              aria-label="快速查找"
              autoComplete="off"
              spellCheck={false}
            />
          </label>
          <button
            type="button"
            disabled={!file || findMatches.length === 0}
            onClick={() => stepFindMatch(-1)}
            className="border border-[#d6d3d1] bg-white px-2 py-1.5 text-sm disabled:opacity-40"
            aria-label="上一个匹配"
            title="上一个"
          >
            &lt;
          </button>
          <button
            type="button"
            disabled={!file || findMatches.length === 0}
            onClick={() => stepFindMatch(1)}
            className="border border-[#d6d3d1] bg-white px-2 py-1.5 text-sm disabled:opacity-40"
            aria-label="下一个匹配"
            title="下一个"
          >
            &gt;
          </button>
          <button
            type="button"
            disabled={!file}
            aria-pressed={findCaseSensitive}
            onClick={() => setFindCaseSensitive((v) => !v)}
            className={`border px-2 py-1.5 text-sm disabled:opacity-40 ${
              findCaseSensitive
                ? "border-[#a8a29e] bg-[#efebe4] font-medium text-[#1c1917]"
                : "border-[#d6d3d1] bg-white text-[#57534e] hover:bg-[#f0ebe3]"
            }`}
            aria-label="区分大小写"
            title="区分大小写"
          >
            Aa
          </button>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            disabled={!file || pageNumber <= 1}
            onClick={goPrevPage}
            className="border border-[#d6d3d1] bg-white px-2.5 py-1.5 text-sm disabled:opacity-40"
            aria-label="上一页"
          >
            ‹
          </button>
          <label className="flex items-center gap-1 text-sm tabular-nums text-[#57534e]">
            <input
              type="number"
              min={1}
              max={numPages || undefined}
              value={pageInput}
              disabled={!file || !numPages}
              onChange={(e) => setPageInput(e.target.value)}
              onBlur={jumpToPage}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  jumpToPage();
                  (e.target as HTMLInputElement).blur();
                }
              }}
              className="w-14 border border-[#d6d3d1] bg-white px-1.5 py-1 text-center disabled:opacity-40"
              aria-label="跳转到页码"
            />
            <span>/ {numPages || "—"}</span>
          </label>
          <button
            type="button"
            disabled={!file || pageNumber >= numPages}
            onClick={goNextPage}
            className="border border-[#d6d3d1] bg-white px-2.5 py-1.5 text-sm disabled:opacity-40"
            aria-label="下一页"
          >
            ›
          </button>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            disabled={!file || scale <= 0.5}
            onClick={() => {
              if (viewModeRef.current === "continuous") {
                pendingScrollPageRef.current = pageNumberRef.current;
              }
              setScale((s) => Math.max(0.5, Math.round((s - 0.1) * 10) / 10));
            }}
            className="border border-[#d6d3d1] bg-white px-2.5 py-1.5 text-sm disabled:opacity-40"
            aria-label="缩小"
          >
            −
          </button>
          <span className="min-w-12 text-center text-sm tabular-nums text-[#57534e]">
            {Math.round(scale * 100)}%
          </span>
          <button
            type="button"
            disabled={!file || scale >= 2.5}
            onClick={() => {
              if (viewModeRef.current === "continuous") {
                pendingScrollPageRef.current = pageNumberRef.current;
              }
              setScale((s) => Math.min(2.5, Math.round((s + 0.1) * 10) / 10));
            }}
            className="border border-[#d6d3d1] bg-white px-2.5 py-1.5 text-sm disabled:opacity-40"
            aria-label="放大"
          >
            +
          </button>
          <button
            type="button"
            disabled={!file || !containerWidth}
            onClick={fitToWidth}
            className="border border-[#d6d3d1] bg-white px-2.5 py-1.5 text-sm disabled:opacity-40"
            aria-label="适应宽度"
            title="适应宽度"
          >
            适应宽度
          </button>
        </div>

        <div className="flex items-center">
          <button
            type="button"
            disabled={!file}
            aria-pressed={viewMode === "paged"}
            onClick={() => changeViewMode("paged")}
            className={`border px-2.5 py-1.5 text-sm disabled:opacity-40 ${
              viewMode === "paged"
                ? "border-[#a8a29e] bg-[#efebe4] font-medium text-[#1c1917]"
                : "border-[#d6d3d1] bg-white text-[#57534e] hover:bg-[#f0ebe3]"
            }`}
            title="单页左右翻页"
          >
            单页
          </button>
          <button
            type="button"
            disabled={!file}
            aria-pressed={viewMode === "continuous"}
            onClick={() => changeViewMode("continuous")}
            className={`-ml-px border px-2.5 py-1.5 text-sm disabled:opacity-40 ${
              viewMode === "continuous"
                ? "border-[#a8a29e] bg-[#efebe4] font-medium text-[#1c1917]"
                : "border-[#d6d3d1] bg-white text-[#57534e] hover:bg-[#f0ebe3]"
            }`}
            title="连续滚动阅读"
          >
            连续
          </button>
        </div>

        <button
          type="button"
          disabled={!file}
          aria-pressed={outlineOpen}
          onClick={toggleOutline}
          className={`border px-2.5 py-1.5 text-sm disabled:opacity-40 ${
            outlineOpen
              ? "border-[#a8a29e] bg-[#efebe4] font-medium text-[#1c1917]"
              : "border-[#d6d3d1] bg-white text-[#57534e] hover:bg-[#f0ebe3]"
          }`}
          title="查看 PDF 目录"
        >
          目录
        </button>
      </div>

      <div
        ref={containerRef}
        onContextMenu={onPdfContextMenu}
        onDragEnter={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragOver={(e) => e.preventDefault()}
        onDragLeave={(e) => {
          e.preventDefault();
          setDragging(false);
        }}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          void openFile(e.dataTransfer.files?.[0] ?? null);
        }}
        className={`relative flex flex-col border border-[#e7e2d9] bg-[#efebe4] ${
          fillHeight ? "min-h-0 flex-1" : "min-h-[70vh]"
        } ${
          dragging ? "outline outline-2 outline-[#a8a29e]" : ""
        } ${drawTool === "arrow" ? "outline outline-2 outline-[#dc2626]/60" : ""}`}
      >
        {drawTool === "arrow" ? (
          <div className="absolute top-2 left-1/2 z-40 -translate-x-1/2 border border-[#fecaca] bg-[#fef2f2] px-3 py-1 text-xs text-[#b91c1c] shadow-sm">
            绘制箭头：按住拖动 · Esc 取消
          </div>
        ) : selectedAnnotationId != null ? (
          <div className="absolute top-2 left-1/2 z-40 -translate-x-1/2 border border-[#fecaca] bg-[#fef2f2] px-3 py-1 text-xs text-[#b91c1c] shadow-sm">
            已选中箭头 · 右键删除 / Delete · Esc 取消选中
          </div>
        ) : null}

        {booting ? (
          <div className={`flex items-center justify-center ${fillHeight ? "h-full" : "min-h-[70vh]"}`}>
            <p className="text-sm text-[#78716c]">正在恢复上次阅读…</p>
          </div>
        ) : !file ? (
          <button
            type="button"
            onClick={() => inputRef.current?.click()}
            className={`flex w-full flex-col items-center justify-center gap-2 px-6 text-center ${
              fillHeight ? "h-full" : "min-h-[70vh]"
            }`}
          >
            <p className="text-base font-medium text-[#1c1917]">拖入或选择 PDF</p>
            <p className="text-sm text-[#78716c]">打开后会记住文件与页码，下次自动续读</p>
          </button>
        ) : (
          <Document
            file={file}
            className={`flex min-h-0 flex-1 flex-col ${fillHeight ? "" : "min-h-[70vh]"}`}
            onLoadSuccess={onDocumentLoadSuccess}
            onLoadError={() => setError("无法加载该 PDF，请换一个文件试试")}
            onItemClick={onItemClick}
            loading={
              <p className="flex flex-1 items-center justify-center py-16 text-sm text-[#78716c]">
                正在加载 PDF…
              </p>
            }
            error={
              <p className="flex flex-1 items-center justify-center py-16 text-sm text-[#b91c1c]">
                加载失败
              </p>
            }
          >
            <div className="relative flex min-h-0 w-full flex-1">
              {outlineOpen && pdfDoc ? (
                <PdfOutlinePanel
                  pdf={pdfDoc}
                  currentPage={pageNumber}
                  onNavigate={(target) => onItemClick({ pageNumber: target })}
                  onClose={() => setOutlineOpen(false)}
                />
              ) : null}

              <div ref={viewerPaneRef} className="relative min-h-0 min-w-0 flex-1">
                {file && !booting && viewMode === "paged" ? (
                  <>
                    <button
                      type="button"
                      disabled={pageNumber <= 1}
                      onClick={goPrevPage}
                      className="absolute top-0 bottom-0 left-0 z-20 w-10 border-r border-[#e7e2d9] bg-[#faf8f4]/90 text-2xl text-[#57534e] transition-colors hover:bg-[#f0ebe3] disabled:cursor-default disabled:opacity-30"
                      aria-label="上一页"
                    >
                      ‹
                    </button>
                    <button
                      type="button"
                      disabled={pageNumber >= numPages}
                      onClick={goNextPage}
                      className="absolute top-0 bottom-0 right-0 z-20 w-10 border-l border-[#e7e2d9] bg-[#faf8f4]/90 text-2xl text-[#57534e] transition-colors hover:bg-[#f0ebe3] disabled:cursor-default disabled:opacity-30"
                      aria-label="下一页"
                    >
                      ›
                    </button>
                  </>
                ) : null}
                <div
                  ref={scrollAreaRef}
                  className={`overflow-auto py-4 ${
                    viewMode === "continuous" ? "px-4" : "px-12"
                  } ${fillHeight ? "h-full" : ""}`}
                >
                  <div
                    className={
                      viewMode === "continuous"
                        ? "flex min-w-fit flex-col items-center"
                        : undefined
                    }
                  >
              {(viewMode === "continuous" && numPages > 0
                ? Array.from({ length: numPages }, (_, i) => i + 1)
                : [pageNumber]
              ).map((sheetPage) => {
                const mounted =
                  viewMode !== "continuous" ||
                  numPages <= CONTINUOUS_MOUNT_ALL_LIMIT ||
                  (sheetPage >= continuousWindow.start && sheetPage <= continuousWindow.end);
                const arrowHeadId = `pdf-arrow-head-${sheetPage}`;
                const arrowHeadSelectedId = `pdf-arrow-head-selected-${sheetPage}`;
                const pagePins = pins.filter((p) => p.pageNumber === sheetPage);
                const pageArrows = annotations.filter(
                  (a) => a.pageNumber === sheetPage && a.type === "arrow",
                );
                const pageWordMarks = wordMarks.filter(
                  (m) => m.pageNumber === sheetPage && m.note.trim().length > 0,
                );
                return (
                <div
                  key={sheetPage}
                  data-pdf-page-slot={sheetPage}
                  className={
                    viewMode === "continuous"
                      ? "mb-3 flex min-w-fit justify-center last:mb-0"
                      : "mx-auto w-fit"
                  }
                  style={
                    viewMode === "continuous" && !mounted
                      ? { height: estimatedPageHeight }
                      : undefined
                  }
                >
                  {mounted ? (
              <div data-pdf-page-frame={sheetPage} className="relative inline-block shadow-sm">
                <Page
                  pageNumber={sheetPage}
                  width={pageWidth}
                  renderTextLayer
                  renderAnnotationLayer
                  onLoadSuccess={onPageLoadSuccess}
                  onRenderSuccess={() => onPageRenderSuccess(sheetPage)}
                  loading={<p className="py-16 text-sm text-[#78716c]">渲染中…</p>}
                />
                <svg
                  className="pointer-events-none absolute inset-0 z-[25] h-full w-full overflow-visible"
                >
                  <defs>
                    <marker
                      id={arrowHeadId}
                      markerWidth="8"
                      markerHeight="8"
                      refX="7"
                      refY="4"
                      orient="auto"
                      markerUnits="strokeWidth"
                    >
                      <path d="M0,0 L8,4 L0,8 Z" fill={ARROW_COLOR} />
                    </marker>
                    <marker
                      id={arrowHeadSelectedId}
                      markerWidth="8"
                      markerHeight="8"
                      refX="7"
                      refY="4"
                      orient="auto"
                      markerUnits="strokeWidth"
                    >
                      <path d="M0,0 L8,4 L0,8 Z" fill="#b91c1c" />
                    </marker>
                  </defs>
                  {pageArrows.map((a) => (
                    <ArrowMarkup
                      key={a.id}
                      x1={a.x1}
                      y1={a.y1}
                      x2={a.x2}
                      y2={a.y2}
                      color={a.color || ARROW_COLOR}
                      strokeWidth={a.strokeWidth || ARROW_STROKE_WIDTH}
                      markerId={
                        selectedAnnotationId === a.id ? arrowHeadSelectedId : arrowHeadId
                      }
                      selected={selectedAnnotationId === a.id}
                      interactive={!drawTool}
                      onSelect={() => setSelectedAnnotationId(a.id)}
                      onMenu={(e) =>
                        openMarkerMenu(e, { kind: "arrow", annotation: a })
                      }
                    />
                  ))}
                  {draftArrow && draftArrow.pageNumber === sheetPage ? (
                    <ArrowMarkup
                      x1={draftArrow.x1}
                      y1={draftArrow.y1}
                      x2={draftArrow.x2}
                      y2={draftArrow.y2}
                      color={ARROW_COLOR}
                      strokeWidth={ARROW_STROKE_WIDTH}
                      markerId={arrowHeadId}
                    />
                  ) : null}
                </svg>
                {drawTool === "arrow" ? (
                  <div
                    className="absolute inset-0 z-[26] cursor-crosshair touch-none"
                    onPointerDown={onArrowPointerDown}
                    onPointerMove={onArrowPointerMove}
                    onPointerUp={onArrowPointerUp}
                    onPointerCancel={onArrowPointerUp}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      cancelDrawTool();
                    }}
                  />
                ) : null}
                {highlight && highlight.pageNumber === sheetPage
                  ? highlight.rects.map((r, i) => (
                      <div
                        key={`hl-${i}`}
                        ref={i === 0 ? highlightRef : undefined}
                        aria-label={i === 0 ? `高亮 ${highlight.word}` : undefined}
                        aria-hidden={i === 0 ? undefined : true}
                        className="pointer-events-none absolute z-10 bg-[#fbbf24]/55 ring-1 ring-[#d97706] transition-opacity"
                        style={{
                          left: `${r.left * 100}%`,
                          top: `${r.top * 100}%`,
                          width: `${Math.max(r.width, 0.01) * 100}%`,
                          height: `${Math.max(r.height, 0.008) * 100}%`,
                        }}
                      />
                    ))
                  : null}
                {pageWordMarks.flatMap((m) => {
                  const isActive = activeWordMarkId === m.id;
                  const strips = resolveHighlightRects({
                    locator: m.locator,
                    rect: {
                      left: m.rectLeft,
                      top: m.rectTop,
                      width: m.rectWidth,
                      height: m.rectHeight,
                    },
                  });
                  return strips.map((r, i) => (
                    <button
                      key={`wm-${m.id}-${i}`}
                      type="button"
                      data-word-mark
                      data-word-mark-id={m.id}
                      aria-label={
                        i === 0
                          ? m.note
                            ? `选区笔记：${m.note}`
                            : `选区笔记：${m.word}`
                          : undefined
                      }
                      aria-hidden={i === 0 ? undefined : true}
                      title={i === 0 ? m.note || m.word : undefined}
                      tabIndex={i === 0 ? 0 : -1}
                      className={`absolute z-[15] cursor-pointer border-0 p-0 ${
                        isActive
                          ? "bg-[#fbbf24]/70 ring-2 ring-[#d97706]"
                          : "bg-[#fbbf24]/55 ring-1 ring-[#d97706]/80 hover:bg-[#fbbf24]/70"
                      }`}
                      style={{
                        left: `${r.left * 100}%`,
                        top: `${r.top * 100}%`,
                        width: `${Math.max(r.width, 0.01) * 100}%`,
                        height: `${Math.max(r.height, 0.008) * 100}%`,
                      }}
                      onClick={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        openWordMarkEditor(m);
                      }}
                    />
                  ));
                })}
                {pagePins.map((pin) => {
                  if (!isPinKind(pin.type)) return null;
                  const kind = pin.type;
                  const meta = PIN_KIND_META[kind];
                  const label = pinKindLabel(kind);
                  const isDragging =
                    draggingPin?.kind === kind && draggingPin.id === pin.id;
                  const isActive =
                    activePin?.kind === kind && activePin.id === pin.id;
                  const isHovered =
                    hoveredPin?.kind === kind && hoveredPin.id === pin.id;
                  const visual =
                    isDragging || isActive
                      ? "hot"
                      : pin.content || !meta.clickOpensEditor
                        ? "filled"
                        : "empty";
                  const emptyTitle = meta.clickOpensEditor
                    ? "拖动移动 · 点击编辑 · 双击进入编辑界面 · 右键菜单"
                    : "拖动移动 · 双击进入编辑界面 · 右键删除";
                  return (
                    <button
                      key={`pin-${kind}-${pin.id}`}
                      type="button"
                      data-pin-marker
                      data-pin-kind={kind}
                      data-pin-id={pin.id}
                      aria-label={
                        pin.content ? `${label}：${pin.content}` : `${label}标记`
                      }
                      title={pin.content.trim() ? undefined : emptyTitle}
                      className={`absolute z-30 flex touch-none items-center justify-center rounded-full border shadow-sm select-none ${
                        isDragging ? "cursor-grabbing" : "cursor-grab"
                      } ${pinMarkerClass(kind, visual)} ${
                        isDragging || isActive || isHovered
                          ? "opacity-100"
                          : "opacity-40 hover:opacity-100"
                      }`}
                      style={pinMarkerStyle(pin)}
                      onPointerDown={(e) => onPinPointerDown(e, kind, pin)}
                      onPointerMove={(e) => onPinPointerMove(e, kind)}
                      onPointerUp={(e) =>
                        onPinPointerUp(e, kind, pin, meta.clickOpensEditor)
                      }
                      onPointerCancel={(e) =>
                        onPinPointerUp(e, kind, pin, false)
                      }
                      onPointerEnter={() => onPinHoverStart(kind, pin)}
                      onPointerLeave={onPinHoverEnd}
                      onClick={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                      }}
                      onContextMenu={(e) =>
                        openMarkerMenu(e, { kind, pin })
                      }
                    >
                      <PinMarkerContent kind={kind} />
                    </button>
                  );
                })}
                {hoveredPinItem && hoveredPinItem.pageNumber === sheetPage ? (
                  <PinMarkdownPreview
                    pin={hoveredPinItem}
                    onPointerEnter={() => onPinHoverStart(hoveredPinItem.type, hoveredPinItem)}
                    onPointerLeave={onPinHoverEnd}
                  />
                ) : null}
                {activePin && activePinItem && activePinItem.pageNumber === sheetPage ? (
                  <PinEditorPanel
                    kind={activePin.kind}
                    pin={activePinItem}
                    draft={pinDraft}
                    saving={pinSaving}
                    editorRef={pinEditorRef}
                    onDraftChange={setPinDraft}
                    onClose={closePinEditor}
                    onSave={() => void savePinContent()}
                    onDelete={() => void deletePin(activePin.kind, activePinItem)}
                    onExpand={() =>
                      openPinMarkdownEditor(activePin.kind, activePinItem, pinDraft)
                    }
                  />
                ) : null}
                {activeWordMarkItem && activeWordMarkItem.pageNumber === sheetPage ? (
                  <div
                    ref={wordMarkEditorRef}
                    className="absolute z-40 w-[18.5rem] overflow-hidden rounded-lg border border-[#e4dfd6] bg-[#faf8f4] shadow-[0_12px_36px_rgba(28,25,23,0.14),0_2px_6px_rgba(28,25,23,0.06)]"
                    style={{
                      left: wordMarkEditorFlipLeft
                        ? `${activeWordMarkItem.rectLeft * 100}%`
                        : `${Math.min(
                            (activeWordMarkItem.rectLeft + activeWordMarkItem.rectWidth) * 100,
                            68,
                          )}%`,
                      top: `${activeWordMarkItem.rectTop * 100}%`,
                      transform: wordMarkEditorFlipLeft
                        ? "translateX(calc(-100% - 8px))"
                        : "translateX(8px)",
                    }}
                    onMouseDown={(e) => e.stopPropagation()}
                  >
                    <div className="h-0.5 w-full bg-[#ca8a04]" aria-hidden />
                    <div className="flex items-center gap-2 border-b border-[#ebe6dc] bg-[#f7f4ee]/90 px-3 py-2 backdrop-blur-[2px]">
                      <span className="inline-flex items-center rounded-md bg-[#fefce8] px-1.5 py-0.5 text-[11px] font-medium tracking-wide text-[#854d0e] ring-1 ring-inset ring-[#fde047]/90">
                        {activeWordMarkItem.type === "sentence" ? "句子" : "单词"}
                      </span>
                      <span
                        className="min-w-0 flex-1 truncate text-[11px] text-[#78716c]"
                        title={activeWordMarkItem.word}
                      >
                        {activeWordMarkItem.word}
                      </span>
                      <span className="shrink-0 text-[11px] tabular-nums text-[#a8a29e]">
                        第 {activeWordMarkItem.pageNumber} 页
                      </span>
                      <button
                        type="button"
                        onClick={closeWordMarkEditor}
                        aria-label="关闭"
                        className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[#a8a29e] transition-colors hover:bg-[#efebe4] hover:text-[#1c1917]"
                      >
                        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden>
                          <path
                            d="M3 3l6 6M9 3l-6 6"
                            stroke="currentColor"
                            strokeWidth="1.4"
                            strokeLinecap="round"
                          />
                        </svg>
                      </button>
                    </div>
                    <div className="px-3 pt-3">
                      <textarea
                        value={wordMarkDraft}
                        onChange={(e) => setWordMarkDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                            e.preventDefault();
                            if (!wordMarkSaving) void saveWordMarkNote();
                          }
                        }}
                        rows={4}
                        spellCheck={false}
                        placeholder="输入笔记…"
                        className="min-h-[6rem] w-full resize-none rounded-md border border-[#e7e2d9] bg-white px-3 py-2.5 text-sm leading-relaxed text-[#1c1917] shadow-[inset_0_1px_2px_rgba(28,25,23,0.03)] outline-none transition-[border-color,box-shadow] placeholder:text-[#c4bfb8] focus:border-[#ca8a04]/70 focus:ring-2 focus:ring-[#ca8a04]/15"
                        autoFocus
                      />
                    </div>
                    <div className="flex items-center gap-1 px-2.5 pt-2 pb-2.5">
                      <button
                        type="button"
                        disabled={wordMarkSaving}
                        onClick={() => void deleteWordMark(activeWordMarkItem)}
                        className="rounded-md px-2 py-1.5 text-xs text-[#b91c1c]/80 transition-colors hover:bg-[#fef2f2] hover:text-[#b91c1c] disabled:opacity-50"
                      >
                        删除
                      </button>
                      <div className="ml-auto flex items-center gap-1">
                        {wordMarkEditorDirty ? (
                          <span
                            className="mr-1 h-1.5 w-1.5 rounded-full bg-[#ca8a04]/80"
                            title="未保存"
                            aria-label="未保存"
                          />
                        ) : null}
                        <kbd
                          className="mr-0.5 hidden rounded border border-[#e7e2d9] bg-[#f3efe8] px-1 py-0.5 font-sans text-[10px] text-[#a8a29e] sm:inline"
                          title="Ctrl+Enter 保存"
                        >
                          ⌃↵
                        </kbd>
                        <button
                          type="button"
                          onClick={() => {
                            const href = buildNoteHref({
                              kind: "word",
                              id: activeWordMarkItem.id,
                              word: activeWordMarkItem.word,
                              body: wordMarkDraft,
                            });
                            closeWordMarkEditor();
                            router.push(href);
                          }}
                          title="在 Markdown 编辑器中打开"
                          className="inline-flex items-center gap-1 rounded-md px-2 py-1.5 text-xs text-[#78716c] transition-colors hover:bg-[#efebe4] hover:text-[#1c1917]"
                        >
                          <svg width="11" height="11" viewBox="0 0 12 12" fill="none" aria-hidden>
                            <path
                              d="M4.5 2H2.5A.5.5 0 0 0 2 2.5v7a.5.5 0 0 0 .5.5h7a.5.5 0 0 0 .5-.5V7.5M7 2h3v3M5.5 6.5 10 2"
                              stroke="currentColor"
                              strokeWidth="1.2"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            />
                          </svg>
                          展开
                        </button>
                        <button
                          type="button"
                          disabled={wordMarkSaving}
                          title="Ctrl+Enter"
                          onClick={() => void saveWordMarkNote()}
                          className="rounded-md bg-[#854d0e] px-2.5 py-1.5 text-xs font-medium text-[#faf8f4] shadow-sm transition-colors hover:bg-[#713f12] disabled:opacity-50"
                        >
                          {wordMarkSaving ? "保存中…" : "保存"}
                        </button>
                      </div>
                    </div>
                  </div>
                ) : null}
              </div>
                  ) : null}
                </div>
                );
              })}
                  </div>
                </div>
              </div>
            </div>
          </Document>
        )}
      </div>

      {selectionMenu ? (
        <div
          ref={selectionMenuRef}
          role="menu"
          className="fixed z-50 min-w-[5.5rem] border border-[#d6d3d1] bg-[#faf8f4] py-1 shadow-md"
          style={{ left: selectionMenu.x, top: selectionMenu.y }}
        >
          <button
            type="button"
            role="menuitem"
            className="block w-full px-3 py-1.5 text-left text-sm text-[#1c1917] hover:bg-[#efebe4]"
            onClick={() => void handleCreateWordNote()}
          >
            添加笔记
          </button>
          <button
            type="button"
            role="menuitem"
            className="block w-full px-3 py-1.5 text-left text-sm text-[#1c1917] hover:bg-[#efebe4]"
            onClick={() => void handleCreateWordMark()}
          >
            添加标注
          </button>
        </div>
      ) : null}

      {contextMenu ? (
        <PdfPageContextMenu
          menu={contextMenu}
          menuRef={contextMenuRef}
          lastAnnotateTool={lastAnnotateTool}
          lastTodoKind={lastTodoKind}
          onAddPin={(kind) => void handleAddPin(kind)}
          onSelectAnnotateTool={selectAnnotateTool}
          onSelectTodoKind={selectTodoKind}
          onClose={closeContextMenu}
        />
      ) : null}

      {markerMenu ? (
        <PdfMarkerMenu
          menu={markerMenu}
          menuRef={markerMenuRef}
          onChangePinType={(pin, next) => void changePinType(pin, next)}
          onDelete={() => {
            if (markerMenu.kind !== "arrow") {
              const { kind, pin } = markerMenu;
              closeMarkerMenu();
              void deletePin(kind, pin);
              return;
            }
            const a = markerMenu.annotation;
            closeMarkerMenu();
            void deleteAnnotation(a);
          }}
        />
      ) : null}

      {error ? <p className="text-sm text-[#b91c1c]">{error}</p> : null}
    </div>
  );
}
