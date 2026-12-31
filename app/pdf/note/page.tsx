"use client";

import { useSyncExternalStore } from "react";
import { NoteEditor } from "@/components/note";
import {
  getPdfNoteNavigation,
  subscribePdfNote,
} from "@/lib/pdf/note-state";
import { isNoteSaveKind, persistNoteMarkdown } from "@/lib/pdf/note";

export default function PdfNotePage() {
  const note = useSyncExternalStore(
    subscribePdfNote,
    getPdfNoteNavigation,
    () => null,
  );
  const word = (note?.word ?? "").trim();
  const body = note?.body ?? "";
  const kind = note?.kind;
  const id = note?.id;
  const target =
    kind && isNoteSaveKind(kind) && typeof id === "number" && Number.isFinite(id) && id >= 1
      ? { kind, id: Math.floor(id) }
      : null;
  const initialValue = target
    ? body
    : [word ? `# ${word}` : "", body].filter(Boolean).join("\n\n");

  return (
    <NoteEditor
      key={note?.nonce ?? "empty"}
      initialValue={initialValue}
      closeHref="/pdf"
      onSave={
        target
          ? (markdown) => persistNoteMarkdown(target.kind, target.id, markdown)
          : undefined
      }
    />
  );
}
