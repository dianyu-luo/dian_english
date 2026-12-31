"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { PdfFileLink } from "@/components/file-nav-links";
import { SiteHeader } from "@/components/site-header";
import type { DwellSliceWithPage } from "@/lib/activity/aggregate-dwell";
import {
  getActivityDetailFile,
  subscribeActivityDetailFile,
} from "@/lib/activity/detail-state";
import type { PageMarksMap } from "@/lib/activity/page-marks-types";
import { ActivityDetailClient } from "./activity-detail-client";
import type { RecentEditListItem } from "../recent-edits-section";

type DetailData = {
  ok: true;
  fileName: string;
  year: number;
  month: number;
  fileSessions: DwellSliceWithPage[];
  monthAllSessions: DwellSliceWithPage[];
  recentEdits: RecentEditListItem[];
  pdfMeta: { totalPages: number; recentPage: number };
  pageMarks: PageMarksMap;
};

export function ActivityDetailPageClient() {
  const fileName =
    useSyncExternalStore(
      subscribeActivityDetailFile,
      getActivityDetailFile,
      () => null,
    ) ?? "";
  const [data, setData] = useState<DetailData | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!fileName) {
      setData(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    fetch(`/api/activity/detail?fileName=${encodeURIComponent(fileName)}`)
      .then((res) => res.json())
      .then((json: DetailData & { ok?: boolean; error?: string }) => {
        if (cancelled) return;
        if (json.ok) setData(json);
      })
      .catch(() => {
        // ignore
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [fileName]);

  const current = data && data.fileName === fileName ? data : null;
  const pdfMeta = current?.pdfMeta ?? { totalPages: 0, recentPage: 0 };
  const now = new Date();
  const year = current?.year ?? now.getFullYear();
  const month = current?.month ?? now.getMonth() + 1;

  return (
    <div className="min-h-screen bg-[#f6f4ef] text-[#1c1917]">
      <SiteHeader />

      <main className="mx-auto w-full max-w-6xl px-6 pt-10 pb-[50vh]">
        <section className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0 space-y-2">
            <h1 className="text-3xl font-semibold tracking-tight">详细数据</h1>
            {fileName ? (
              <p className="max-w-3xl text-base leading-7 text-[#57534e]">
                {fileName}
                {pdfMeta.recentPage >= 1 ? (
                  <span className="text-[#a8a29e]">
                    {" "}
                    · 第 {pdfMeta.recentPage} 页
                  </span>
                ) : null}
              </p>
            ) : (
              <p className="text-sm leading-6 text-[#78716c]">
                未指定文件。请从「浏览数据」中点击「查看」进入。
              </p>
            )}
          </div>
          {fileName ? (
            <PdfFileLink
              fileName={fileName}
              pageNumber={Math.max(1, pdfMeta.recentPage)}
              className="inline-flex shrink-0 items-center bg-[#1c1917] px-4 py-2 text-sm font-medium text-[#faf8f4] transition-[transform,background-color] duration-200 hover:bg-[#292524] active:scale-[0.98]"
            >
              回到 PDF 继续阅读
            </PdfFileLink>
          ) : null}
        </section>

        {fileName && loading && !current ? (
          <p className="mt-8 text-sm text-[#78716c]">加载中…</p>
        ) : null}

        {fileName && current ? (
          <ActivityDetailClient
            key={fileName}
            fileName={fileName}
            fileSessions={current.fileSessions}
            monthAllSessions={current.monthAllSessions}
            totalPages={pdfMeta.totalPages}
            recentPage={pdfMeta.recentPage}
            pageMarks={current.pageMarks}
            recentEdits={current.recentEdits}
            initialYear={year}
            initialMonth={month}
          />
        ) : null}
      </main>
    </div>
  );
}
