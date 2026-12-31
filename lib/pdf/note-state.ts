import type { NoteSaveKind } from "./note/save";

export type PdfNoteNavigation = {
  nonce: number;
  kind?: NoteSaveKind;
  id?: number;
  word?: string;
  body?: string;
};

const STORAGE_KEY = "ne-pdf-note-navigation";

let currentNote: PdfNoteNavigation | null | undefined;
const listeners = new Set<() => void>();

function emit() {
  listeners.forEach((listener) => listener());
}

function readStored(): PdfNoteNavigation | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PdfNoteNavigation;
    if (!parsed || typeof parsed !== "object" || typeof parsed.nonce !== "number") {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/** 通过客户端导航状态打开笔记页（不写入 URL） */
export function requestPdfNote(
  target: Omit<PdfNoteNavigation, "nonce"> = {},
) {
  currentNote = { ...target, nonce: Date.now() + Math.random() };
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(currentNote));
  } catch {
    // ignore
  }
  emit();
}

export function getPdfNoteNavigation(): PdfNoteNavigation | null {
  if (currentNote === undefined) currentNote = readStored();
  return currentNote;
}

export function subscribePdfNote(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
