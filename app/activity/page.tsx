import { SiteHeader } from "@/components/site-header";
import { ActivityDetailClient } from "./detail/activity-detail-client";
import { RecentEditsSection } from "./recent-edits-section";
import { RecentFilesSection } from "./recent-files-section";
import { formatDurationMs } from "@/lib/activity/format-duration";
import {
  getAllDwellSessions,
  getMonthAllDwellSlices,
} from "@/lib/activity/file-dwell";
import { getRecentEdits } from "@/lib/activity/recent-edits";
import { getRecentFiles } from "@/lib/activity/recent-files";
import { getActivitySummary } from "@/lib/activity/summary";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "浏览数据",
  description: "页面使用时间、最近访问与编辑",
};

export default async function ActivityPage() {
  const now = new Date();
  const year = now.getFullYear();
  const month = now.getMonth() + 1;

  const [summary, recentFiles, recentEdits, allSessions, monthAllSessions] =
    await Promise.all([
      getActivitySummary(),
      getRecentFiles(50),
      getRecentEdits(500),
      getAllDwellSessions(),
      getMonthAllDwellSlices(year, month),
    ]);

  const fileSessions = allSessions.map((s) => ({
    startedAt: s.startedAt,
    durationMs: s.durationMs,
  }));

  return (
    <div className="min-h-screen bg-[#f6f4ef] text-[#1c1917]">
      <SiteHeader />

      <main className="mx-auto w-full max-w-6xl px-6 py-10">
        <section className="space-y-2">
          <h1 className="text-3xl font-semibold tracking-tight">浏览数据</h1>
          <p className="max-w-xl text-base leading-7 text-[#57534e]">
            查看页面使用时间、最近访问的文件，以及最近的编辑内容。
          </p>
        </section>

        <section className="mt-10 grid gap-6 sm:grid-cols-3">
          <div className="border-t border-[#d6d3d1] pt-4">
            <p className="text-sm text-[#78716c]">今日使用时长</p>
            <p className="mt-2 text-2xl font-medium">{formatDurationMs(summary.todayMs)}</p>
          </div>
          <div className="border-t border-[#d6d3d1] pt-4">
            <p className="text-sm text-[#78716c]">本周使用时长</p>
            <p className="mt-2 text-2xl font-medium">{formatDurationMs(summary.weekMs)}</p>
          </div>
          <div className="border-t border-[#d6d3d1] pt-4">
            <p className="text-sm text-[#78716c]">访问文件数</p>
            <p className="mt-2 text-2xl font-medium">{summary.fileCount}</p>
          </div>
        </section>

        <ActivityDetailClient
          fileSessions={fileSessions}
          monthAllSessions={monthAllSessions}
          initialYear={year}
          initialMonth={month}
        />

        <RecentFilesSection
          items={recentFiles.map((item) => ({
            id: item.id,
            fileName: item.fileName,
            pageNumber: item.pageNumber,
            updatedAt: item.updatedAt.toISOString(),
            todayDwellMs: item.todayDwellMs,
            dwellMs: item.dwellMs,
          }))}
        />

        <RecentEditsSection
          pageSize={20}
          items={recentEdits.map((item) => ({
            ...item,
            updatedAt: item.updatedAt.toISOString(),
          }))}
        />
      </main>
    </div>
  );
}
