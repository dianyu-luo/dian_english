import { NextResponse } from "next/server";
import {
  getFileDwellSessions,
  getFilePdfMeta,
  getMonthAllDwellSlices,
} from "@/lib/activity/file-dwell";
import { getFilePageMarks } from "@/lib/activity/page-marks";
import { getRecentEdits } from "@/lib/activity/recent-edits";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const fileName = searchParams.get("fileName")?.trim() || "";
  if (!fileName) {
    return NextResponse.json({ ok: false, error: "缺少文件名" }, { status: 400 });
  }

  const now = new Date();
  const year = now.getFullYear();
  const month = now.getMonth() + 1;

  const [fileSessions, monthAllSessions, recentEdits, pdfMeta, pageMarks] =
    await Promise.all([
      getFileDwellSessions(fileName),
      getMonthAllDwellSlices(year, month),
      getRecentEdits({ limit: 500, fileName }),
      getFilePdfMeta(fileName),
      getFilePageMarks(fileName),
    ]);

  return NextResponse.json({
    ok: true,
    fileName,
    year,
    month,
    fileSessions: fileSessions.map((s) => ({
      startedAt: s.startedAt,
      durationMs: s.durationMs,
      pageNumber: s.pageNumber,
    })),
    monthAllSessions,
    recentEdits: recentEdits.map((item) => ({
      key: item.key,
      kind: item.kind,
      kindLabel: item.kindLabel,
      type: item.type,
      typeLabel: item.typeLabel,
      title: item.title,
      fileName: item.fileName,
      pageNumber: item.pageNumber,
      updatedAt: item.updatedAt.toISOString(),
      jump: item.jump,
    })),
    pdfMeta,
    pageMarks,
  });
}
